/**
 * 子代理接缝适配层（DSH 0.2.x–0.4.x）。
 *
 * 为什么单独一层：Cortex 的执行器（agent 模式叶子）、Gate2 评审、评测判定三条路径都需要
 * "spawn 一个子智能体 → 拿它的终态产出"；软缺陷纠偏额外需要"首建会话 → 跨轮 followup →
 * 用完释放"的 continuable 语义。DSH 0.2.x 把 `@deepseek-ai/dsh-subagent` 重做为
 * `startActivation/sendMessage/drainChildren`（一次性 `start('spawn')`、
 * `startContinuable`、`followup`、`drainContinuableChildren` 全部移除，`toolFilter`
 * 也不再是 start 参数），两代 API 的差异只允许出现在本文件——调用方依赖这里的不变量：
 *   ① 一次性执行返回 `{ result: {output, stopReason, diagnostic?}, childId, session }`，
 *      且句柄必然被释放（`maxActiveSubagents` 名额不漏）；
 *   ② continuable 首建返回 `{ childId, activation }`，后续用 `continueContinuable` 复用同一会话；
 *   ③ 释放走 `releaseContinuable`：优先 startContinuable 登记的 activation.dispose()（rc.5 精确释放），
 *      旧宿主回退 drainChildren；绝不使用 drainDescendants（按父整树会误杀其它子代理）。失败不抛给调用方。
 *   ④ DSH 0.4 移除了子代理 `outputSchema` 与 `result.structured`：请求一律不携带 `outputSchema`，
 *      调用方从 `result.output` 的最终文本 JSON 取结构化结果；旧宿主遗留的 `structured` 仍可被读取。
 *
 * @module dsh-cortex/engine/subagent-bridge
 */


/**
 * rc.5+ SubagentStartRequest 平铺字段（host 直接读取，不能只放嵌套 request）。
 * 为什么不再写入 outputSchema：DSH 0.4 已把它从 SubagentStartRequest/SubagentCapabilities
 * 中删除，子代理只返回最终 assistant 文本。调用方统一解析 result.output，避免新宿主收到
 * 已不属于契约的字段，也避免旧宿主把结构化捕获责任转移给不可用的宿主通道。
 */
function flatStartRequest(opts) {
  return {
    parent: opts.parent,
    prompt: [{ type: 'text', text: String(opts.prompt ?? '') }],
    ...(opts.agentOptions ? { agentOptions: opts.agentOptions } : {}),
    ...(opts.agentPreset ? { agentPreset: opts.agentPreset } : {}),
    ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {})
  }
}

/** 旧宿主（rc.1）request 嵌套形态（rc.5 忽略多余字段；两代调用方同一组包）。 */
function nestedStartRequest(opts) {
  return flatStartRequest(opts)
}

/** 取宿主子代理服务（惰性；缺失返回 null——调用方按"无子代理能力"降级）。 */
export function subagentsOf(ctx) {
  return ctx?.get?.('subagents') ?? null
}

/**
 * 新版接缝判定：0.2.x–0.4.x 的服务暴露 startActivation。
 * 为什么用特性探测而不是版本号：宿主版本号有多处（dsh/app-boot/各包独立版本），
 * 而能力就长在服务实例上——探测实例最可靠，避免"版本号对但装的是旧服务"的误判。
 */
export function supportsModern(svc) {
  return typeof svc?.startActivation === 'function'
}

/**
 * 一次性子代理执行（等价旧 `start('spawn', …)` + `run.result` + `run.dispose()`）。
 *
 * 分支说明：
 *  - 服务缺失：抛错（调用方按"子代理不可用"走 chat 兜底，不静默返回空结果）。
 *  - 服务不是 0.2.x 形态：抛错并指明期望的 API——旧 API 已不存在，猜测式回退只会
 *    在别处炸得更晚（且 engines.dsh 已把 <0.2.2 的宿主的装载拦在门外）。
 *  - 正常路径：startActivation 后**先取 live Agent 再等 result**——result 在 teardown 后
 *    才 resolve（服务契约），此时注册表里已拿不到 Agent，而用量统计（session events /
 *    tokenUsage 投影 / tokenMeter）都要 session；故在激活返回时立刻抓住引用。
 *  - finally 释放：dispose 幂等；释放失败只吞掉释放错（结果已经拿到，不该因释放失败判失败）。
 *
 * @returns {Promise<{result: object, childId: string, session: object|null}>}
 */
export async function runSpawn(svc, ctx, opts) {
  assertModern(svc)
  // rc.5+：SubagentStartRequest 字段平铺在 spec 顶层（startActivation 直接读 spec.parent.id / spec.prompt / spec.maxDepth…；
  // 只给嵌套 request 时 spec.parent 为 undefined → 实机报 "Cannot read properties of undefined (reading 'id')"）。
  // 旧宿主（rc.1）从 request 读——保留 request 并同步平铺字段，两代同一组包。
  const spec = {
    provider: opts.provider ?? 'spawn',
    label: String(opts.label ?? 'cortex:subagent').slice(0, 200),
    ...flatStartRequest(opts),
    request: nestedStartRequest(opts),
    signal: opts.signal ?? new AbortController().signal,
    delivery: opts.delivery === 'parent' ? 'parent' : 'caller'
  }
  const activation = await svc.startActivation(spec)
  // 激活返回即取 live Agent：result resolve 时子代理已 teardown，注册表只剩空
  const agent = activationAgent(ctx, activation.childId)
  const session = agent?.session ?? null
  try {
    const result = await activation.result
    return { result, childId: activation.childId, session }
  } finally {
    await Promise.resolve(activation.dispose?.()).catch(() => {})
  }
}

/**
 * continuable 首建（等价旧 `startContinuable`）：会话留在子代理注册表里供后续 followup 复用。
 * 与 runSpawn 的差别只有一点：**不 dispose**——句柄由调用方在纠偏结束/封顶时经
 * releaseContinuable 释放，否则名额泄漏会在 maxActiveSubagents 处堵死后续委派。
 */
export async function startContinuable(svc, opts) {
  assertModern(svc)
  const activation = await svc.startActivation({
    provider: opts.provider ?? 'spawn',
    label: String(opts.label ?? 'cortex:continuable').slice(0, 200),
    // rc.5：请求字段平铺 + 旧宿主 request 嵌套同时给出（见 flatStartRequest 注释）
    ...flatStartRequest(opts),
    request: nestedStartRequest(opts),
    signal: opts.signal ?? new AbortController().signal,
    delivery: 'caller'
  })
  // rc.5：精确释放依赖 activation.dispose()（服务没有 drainChildren）；登记后由 releaseContinuable 取用。
  // 必须保存真实 activation 对象——只存 childId 会迫使释放退化为 drainDescendants（按父整树误杀）。
  continuableActivations.set(String(activation.childId), activation)
  // 0.3 本地激活在 idle 后自动 settle/dispose，并 resolve/reject activation.result；continuable 路径
  // 不 await 该 Promise（输出从会话日志读），若不挂接拒绝处理，teardown 失败会变成 unhandledRejection
  //（Node 默认终止进程）。这里只兜底拒绝，不改变任何成功路径的语义/顺序。
  if (activation.result && typeof activation.result.catch === 'function') {
    try { activation.result.catch(() => {}) } catch { /* 非标准 thenable：忽略，不影响首建 */ }
  }
  return { childId: activation.childId, activation }
}

/**
 * 复用 continuable 会话追加一轮（等价旧 `followup(parent, childId, blocks)`）。
 * 0.2.x 只提供 `sendMessage`（返回 inbox 消息 id，不返回结果）——产出由调用方的
 * waitContinuableOutput 以会话水位/空闲状态判定，语义与旧 followup 一致。
 */
export async function continueContinuable(svc, opts) {
  assertModern(svc)
  if (typeof svc.sendMessage !== 'function') throw new Error('subagents.sendMessage unavailable (DSH 0.2.x continuable required)')
  return svc.sendMessage(
    opts.parent,
    String(opts.childId),
    [{ type: 'text', text: String(opts.text ?? '') }],
    { signal: opts.signal ?? new AbortController().signal }
  )
}

// rc.5 精确释放依据：childId → activation（startContinuable 登记；releaseContinuable 消费）。
// 为什么需要：DSH 0.2.2-rc.5 的 subagents 服务只有 drainDescendants（按父整树释放），没有 drainChildren；
// 按父释放会连带销毁同一父会话下所有其它子代理（包括用户正在跑的子代理）——范围失控。
// activation.dispose() 的契约正是"只停并释放这一个激活"，故以它为首选释放通道。
const continuableActivations = new Map()

/**
 * 释放 continuable 子会话（等价旧 `drainContinuableChildren`）。
 * 失败只吞掉：释放是清理动作，不能把已经成功的纠偏结果改判为失败。
 */
export async function releaseContinuable(svc, opts) {
  const ids = (Array.isArray(opts.childIds) ? opts.childIds : []).filter(Boolean)
  if (ids.length === 0) return false
  let released = false
  const leftover = []
  // 分支①：首选精确释放 startContinuable 保存的 activation（rc.5；dispose 只作用于该激活）
  for (const id of ids) {
    const activation = continuableActivations.get(String(id))
    if (!activation || typeof activation.dispose !== 'function') { leftover.push(id); continue }
    let disposed = false
    try {
      await activation.dispose()
      released = true
      disposed = true
    } catch {
      // 释放失败不抛：结果已经拿到；继续尝试其余 id / 旧宿主路径
    }
    // 分支：dispose 失败必须保留登记，供下次 releaseContinuable 重试精确释放；
    // 旧实现 finally 无条件 delete → 失败后 Map 丢失 activation，永远无法重试（3.0 又无 drainChildren）。
    if (disposed) {
      continuableActivations.delete(String(id))
    }
  }
  if (leftover.length === 0) return released
  // 分支②：旧宿主（rc.1）按子会话精确释放 API（drainChildren(parent, ids)）
  if (typeof svc?.drainChildren === 'function') {
    try {
      await svc.drainChildren(opts.parent, leftover)
      return true
    } catch {
      return released
    }
  }
  // 分支③：只有 drainDescendants（按父整树）——故意不使用：
  // 宁可让未登记的旧会话留到宿主回收，也不能误杀同父的其它子代理；返回 false 供调用方知悉未释放。
  return released
}

/** 从注册表取 live Agent（agents 服务优先；agent 旧式访问器兜底）。 */
export function activationAgent(ctx, childId) {
  if (!childId) return null
  try {
    const agents = ctx?.get?.('agents')
    return agents?.get?.(String(childId)) ?? ctx?.get?.('agent')?.(String(childId)) ?? null
  } catch {
    return null
  }
}

/** 新版接缝断言：把"宿主装了旧子代理服务"翻译成一条可执行的诊断。 */
function assertModern(svc) {
  if (!svc) throw new Error('subagents service unavailable (load @deepseek-ai/dsh-subagent 0.2.x)')
  if (!supportsModern(svc)) {
    throw new Error('subagents service lacks startActivation: dsh-cortex requires the DSH 0.2.x–0.4.x subagent seam')
  }
}
