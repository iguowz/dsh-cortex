/**
 * DSH 宿主接缝兼容层（0.2.2-rc.x 两代差异收敛在此）。
 *
 * 背景（以实机 DSH 0.2.2-rc.5 对照 rc.1 核对的破坏性变化）：
 *  1. Session.events 同步 getter 被移除 → 改用 snapshotEvents() 取快照、seq 取事件数（旧宿主保留 .events 路径）；
 *  2. Session.meta 被 Session.header 取代（cwd 在 header.cwd）；
 *  3. sessionPersistence.inspect 被移除 → 持久会话读取改走 stat/open(id,'read')/read()/close()；
 *  4. agents.resume 返回 AgentHandle{agent,dispose} 而非 Agent；
 *  5. workspaceRegistry.resolveByPath 变为 Promise；
 *  6. goals.complete/block 需要 GoalRef{id,revision}；
 *  7. tokenMeter.measure().baseline.usage 是 dsh-llm TokenUsage
 *     （inputTokens/outputTokens/cacheReadTokens/cacheWriteTokens），不再是扁平 input/output/cached；
 *  8. cordis timer.timeout/interval 返回 disposer 函数而非 {cancel} 对象。
 *  9. DSH 0.4：工作区不再有 `path`（改由 `registry.environments.mainDirectory(defaultEnvironmentId)`），
 *     timer 服务键从 `timer` 迁到 `std:timer`（`ctx.timer` 移除）——分别经 workspaceDirectoryOf/timerOf 收敛。
 *
 * 为什么集中到一处：这些差异散落在 executor/service/watchdog/ui-server 时，任一宿主升级都只能逐点猜；
 * 集中后调用方只表达业务语义，新旧形态用**特征探测**在这里分流（按能力而非版本号，避免版本号一致但服务形态不同）。
 * 兼容不是"忽略差异"：每条分支都保留两代语义，并在读取不到时给出 null/空数组而不是伪造数据。
 *
 * @module dsh-cortex/engine/dsh-compat
 */

/**
 * 读取会话事件日志（同步快照）。
 * 返回真实数组引用（调用方只读）；无法读取时返回空数组。
 * @param {object|null} session DSH Session（新旧两代形态）
 * @returns {readonly object[]}
 */
export function sessionEventsReadOf(session) {
  if (!session) return { ok: true, events: [] }
  // 分支①：旧宿主（rc.1）与测试桩的同步 getter —— 最快且语义不变
  if (Array.isArray(session.events)) return { ok: true, events: session.events }
  // 分支②：rc.5 移除 .events 后的同步快照 API。该 API 在 rc.5 被标记 deprecated 但仍可用，
  // 对插件而言这是唯一同步读全量日志的入口；读取异常（会话已释放/损坏）按"无事件"处理，
  // 不把调用方（用量采集、watchdog 完成判定）打断。
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      return { ok: true, events: Array.isArray(events) ? events : [] }
    } catch (error) {
      // 读取异常与“空事件”必须可区分：watchdog 不能把瞬时会话读取失败当成空对话去评估
      return { ok: false, events: [], error: error instanceof Error ? error.message : String(error) }
    }
  }
  return { ok: true, events: [] }
}

export function sessionEventsOf(session) {
  return sessionEventsReadOf(session).events
}

/**
 * 会话事件条数（进度水位口径）。
 * 为什么优先 seq：rc.5 的 Session.seq 是 O(1) 的日志长度，不必物化整个快照；
 * 旧宿主/测试桩没有 seq 时退回 events.length / snapshotEvents().length。
 * @param {object|null} session
 * @returns {number|null} 无法判定时返回 null（调用方应保持"等待"而不是误判完成）
 */
export function sessionEventCountOf(session) {
  if (!session) return null
  // 分支①：旧宿主/桩的数组长度（同时兼容只提供 snapshotEvents 的对象——见分支③）
  if (Array.isArray(session.events)) return session.events.length
  // 分支②：rc.5 Session.seq（日志长度）
  if (typeof session.seq === 'number' && Number.isFinite(session.seq)) return session.seq
  // 分支③：只剩同步快照 API 的形态
  if (typeof session.snapshotEvents === 'function') {
    try {
      const events = session.snapshotEvents()
      return Array.isArray(events) ? events.length : null
    } catch {
      return null
    }
  }
  return null
}

/**
 * 会话头（rc.5 Session.header / 旧形态 Session.meta）。
 * @param {object|null} session
 * @returns {object|null}
 */
export function sessionHeaderOf(session) {
  if (!session) return null
  // rc.5：header 是只读存储元数据（id/cwd/createdAt/agentPreset…）；旧宿主：meta
  return session.header ?? session.meta ?? null
}

/**
 * 归一化 dsh-llm TokenUsage 为 Cortex 内部计费口径 {input, output, cached}。
 * 语义：DSH TokenUsage 的 inputTokens 是**未缓存输入**（cacheRead/cacheWrite 单列）；Cortex 内部 usage 的
 * input 是**计费输入总量**（executor.computeCost 按 input 中 cached 命中、其余未命中拆分计价）。故：
 *  - 新形态（TokenUsage）：input = inputTokens + cacheReadTokens + cacheWriteTokens；cached = cacheRead + cacheWrite；
 *  - 旧形态（扁平 {input,output,cached}）：原样保留（历史行/测试桩）。
 * 实机 DSH 0.3.0-rc.2 的 qwen4 返回 inputTokens=4 / cacheReadTokens=828：若 input 只记 4，computeCost 的
 * hit=min(cached,input)=4 会把其余缓存输入漏计——因此这里必须加回缓存部分。
 * 无法识别返回 null（调用方走后备计量，不把 0 当成真实用量）。
 * @param {object|null} usage
 * @returns {{input:number,output:number,cached:number}|null}
 */
export function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== 'object') return null
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  // 分支①：dsh-llm 0.2.x TokenUsage（字段名带 Tokens 后缀）
  if (typeof usage.inputTokens === 'number') {
    const cached = n(usage.cacheReadTokens) + n(usage.cacheWriteTokens)
    return { input: n(usage.inputTokens) + cached, output: n(usage.outputTokens), cached }
  }
  // 分支②：旧扁平形态（历史记账/测试 mock）
  if (typeof usage.input === 'number') {
    return { input: n(usage.input), output: n(usage.output), cached: n(usage.cached) }
  }
  return null
}

/**
 * 读取会话的 tokenUsage 状态（计费用量投影）。
 * DSH 0.3 把注册状态迁入 sessionData：首选 session.readonlyView().getState('tokenUsage')?.value；
 * 旧宿主（0.2.x）回退 ctx.sessionProjections.stateOf(session, 'tokenUsage')（0.3 仍保留但已 deprecated）。
 * 读取失败返回 null（调用方退回 tokenMeter/估算，不伪造 0）。
 * @param {object} ctx Cordis Context（旧路径需要 sessionProjections 服务）
 * @param {object|null} session
 * @returns {unknown}
 */
export function tokenUsageStateOf(ctx, session) {
  if (!session) return null
  // 分支①：0.3+ sessionData 读面（只读视图，不依赖已弃用的注册表状态读）
  try {
    if (typeof session.readonlyView === 'function') {
      const view = session.readonlyView()
      if (view && typeof view.getState === 'function') {
        const entry = view.getState('tokenUsage')
        if (entry && typeof entry === 'object' && 'value' in entry) return entry.value ?? null
      }
    }
  } catch { /* 视图不可读：回退旧路径 */ }
  // 分支②：0.2.x 会话投影注册表状态读
  try {
    return ctx?.get?.('sessionProjections')?.stateOf?.(session, 'tokenUsage') ?? null
  } catch {
    return null
  }
}

/**
 * 从 sessionProjections 的 tokenUsage 投影提取计费 token。
 * 投影真实形态为嵌套 { totals: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, last }；
 * 旧宿主/测试 mock 可能是扁平形态（直接把 totals 字段放顶层）——两种都接受。
 * input 口径 = 未缓存输入 + 缓存读 + 缓存写（计费输入总量，供 computeCost 做命中拆分；cached 单列）。
 * 无有效 totals 字段返回 null（调用方退回 tokenMeter/估算，不伪造 0 用量）。
 * @param {object|null} tu stateOf(session,'tokenUsage') 的返回值
 * @returns {{input:number,output:number,cached:number,uncached:number}|null}
 */
export function tokenUsageProjectionOf(tu) {
  if (!tu || typeof tu !== 'object') return null
  const t = tu.totals && typeof tu.totals === 'object' ? tu.totals : tu
  if (typeof t.uncachedInputTokens !== 'number' && typeof t.inputTokens !== 'number') return null
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const uncached = n(t.uncachedInputTokens ?? t.inputTokens)
  const output = n(t.outputTokens)
  const cacheRead = n(t.cacheReadTokens)
  const cacheWrite = n(t.cacheWriteTokens)
  const cached = cacheRead + cacheWrite
  // input 含缓存读写（计费输入总量）；cacheWrite 已计入 cached
  return { input: uncached + cacheRead + cacheWrite, output, cached, uncached }
}

/**
 * 从 tokenMeter.measure(session) 结果提取计费 token；优先真实 provider 用量（baseline.kind='usage'），
 * 其次以 totalTokens 作为 input 的保守兜底（无 output/cached 拆分，与历史口径一致）。
 * @param {object|null} measurement
 * @returns {{input:number,output:number,cached:number}|null}
 */
export function usageFromMeasurement(measurement) {
  if (!measurement || typeof measurement !== 'object') return null
  // 分支①：真实用量锚点（TokenUsage 需归一化，rc.5 字段名与旧版不同）
  if (measurement.baseline?.kind === 'usage') {
    const normalized = normalizeTokenUsage(measurement.baseline.usage)
    if (normalized) return normalized
  }
  // 分支②：重放计量仅给 totalTokens → 全量按 input 计（保守防漏记）
  if (typeof measurement.totalTokens === 'number' && measurement.totalTokens > 0) {
    return { input: measurement.totalTokens, output: 0, cached: 0 }
  }
  return null
}

/**
 * 列出调用作用域可见的工具名（执行器工具白名单/deny 清单用）。
 * DSH 0.2.x：ctx.tools.schemas() 返回 ToolSchema[]；DSH 0.3：schemas() 被移除，改由 ctx.tools.getAll(scope)
 * 返回所选 root registry 的 ToolDefinition[]（字段 name）。
 * 注意 0.3 的 PTC root 只暴露运行入口 run_code——program bindings 不可枚举（宿主也未提供 API），
 * 此时返回 ['run_code']；调用方据此判断"绑定不可枚举"并保留静态白名单，不再误以为没有工具。
 * 无法枚举（无 tools 服务/无 root 选中/抛错）→ 空数组。
 * @param {object} ctx Cordis Context
 * @param {object} [scope] 可选作用域（Agent）；省略为未作用域视图
 * @returns {string[]}
 */
export function toolNamesOf(ctx, scope = undefined) {
  let tools = null
  // 分支：ctx.get 本身可能抛错（服务缺失/测试替身）——枚举失败按"无工具信息"处理，不打断执行
  try { tools = ctx?.get?.('tools') ?? null } catch { return [] }
  if (!tools) return []
  const namesOf = (list) => {
    if (!Array.isArray(list)) return []
    const out = []
    for (const item of list) if (typeof item?.name === 'string' && item.name) out.push(item.name)
    return out
  }
  // 分支①：DSH 0.3+ —— getAll(scope)（root registry 的条目；PTC root 仅 run_code）
  if (typeof tools.getAll === 'function') {
    try {
      const names = namesOf(tools.getAll(scope))
      if (names.length > 0) return names
    } catch { /* 无 root/无作用域：继续尝试旧 API，最终返回空数组 */ }
  }
  // 分支②：DSH 0.2.x —— schemas()（全部已注册工具 schema）
  if (typeof tools.schemas === 'function') {
    try {
      return namesOf(tools.schemas())
    } catch { /* 枚举失败 → 空数组 */ }
  }
  return []
}

/**
 * 工作区路径解析（rc.5 resolveByPath 返回 Promise；旧宿主同步返回对象）。
 * 统一 async：await 同时兼容同步值/Promise。路径不存在（rc.5 realpath 拒绝）或服务缺失 → null，
 * 由调用方转成 workspace-not-found 业务原因，不再把异常当 tick 错误。
 * @param {object|null} registry workspaceRegistry
 * @param {string|null} path
 * @returns {Promise<object|null>}
 */
export async function workspaceByPath(registry, path) {
  if (!registry || typeof path !== 'string' || path === '') return null
  if (typeof registry.resolveByPath !== 'function') return null
  try {
    const found = await registry.resolveByPath(path)
    return found ?? null
  } catch (error) {
    // 分支：ENOENT/不存在是业务“未找到”；其它注册表异常必须上抛，不能被当成 workspace-not-found 静默 skip
    const code = error?.code ?? error?.cause?.code
    const msg = error instanceof Error ? error.message : String(error)
    if (code === 'ENOENT' || code === 'ENOTDIR' || /ENOENT|not found|no such file/i.test(msg)) return null
    throw error
  }
}

/**
 * 读取工作区主目录（DSH 0.4 起不再暴露 Workspace.path）。
 * 分支①：0.4+ 的 registry.environments.mainDirectory(defaultEnvironmentId)；
 * 分支②：旧宿主/测试桩仍带 workspace.path；都不可用时返回 null（界面/CLI 显示空目录而非 undefined）。
 * @param {object|null} registry workspaceRegistry
 * @param {object|null} workspace Workspace 快照
 * @returns {string|null}
 */
export function workspaceDirectoryOf(registry, workspace) {
  if (!workspace) return null
  // 分支①：DSH 0.4 新模型——工作区拥有环境，主目录来自默认环境（新建/复用工作区都走这里）
  try {
    const envs = registry?.environments
    const envId = workspace.defaultEnvironmentId
    if (envs && typeof envs.mainDirectory === 'function' && envId) {
      const dir = envs.mainDirectory(envId)
      if (typeof dir === 'string' && dir !== '') return dir
    }
  } catch {
    // 环境表缺失/记录损坏：回退旧字段，而不是让工作区列表整体失败
  }
  // 分支②：旧宿主（0.2/0.3）或测试桩的 workspace.path
  return typeof workspace.path === 'string' && workspace.path !== '' ? workspace.path : null
}

/**
 * 读取宿主计时器服务：DSH 0.4 把服务键迁到 `std:timer`，旧宿主仍为 `timer`。
 * 为什么返回 null 而不是抛错：测试/裁剪部署没有定时器服务时，调用方回退原生 setTimeout/setInterval。
 * @param {object|null} ctx Cordis Context
 * @returns {object|null}
 */
export function timerOf(ctx) {
  if (!ctx) return null
  // 分支①：通过 ctx.get 读服务键（0.4+ 先 std:timer，旧宿主回退 timer）；服务缺失返回 undefined
  if (typeof ctx.get === 'function') {
    for (const key of ['std:timer', 'timer']) {
      try {
        const svc = ctx.get(key)
        if (svc) return svc
      } catch {
        // 单个键读取失败时继续尝试下一个键，不阻断插件装载
      }
    }
  }
  // 分支②：直接属性访问兼容（0.4 的 ctx.std.timer 或旧 ctx.timer；测试桩可能只提供属性）
  try {
    if (ctx.std?.timer) return ctx.std.timer
  } catch { /* 访问器异常按缺席处理 */ }
  return ctx.timer ?? null
}

/**
 * 归一化 agents.resume 结果。
 *  - rc.5：Promise<AgentHandle> = {agent, dispose}（dispose 是调用方持有的生命周期能力）；
 *  - 旧宿主：直接返回 Agent。
 * @param {any} resumed
 * @returns {{agent: object|null, handle: {dispose?:Function}|null}}
 */
export function unwrapAgentHandle(resumed) {
  if (!resumed) return { agent: null, handle: null }
  // 分支①：rc.5 AgentHandle —— 句柄与 Agent 都要保留（句柄负责生命周期，不能丢）
  if (resumed.agent && typeof resumed.dispose === 'function') return { agent: resumed.agent, handle: resumed }
  // 分支②：旧形态直接是 Agent（有 followup 即可注入）
  if (typeof resumed.followup === 'function') return { agent: resumed, handle: null }
  // 分支③：无法识别的返回形态 → 不猜测，交由调用方按 agent-unavailable 跳过
  return { agent: null, handle: null }
}

/**
 * 从 GoalView 提取 compare-and-set 引用（rc.5 complete/block 必需）。
 * @param {object|null} view
 * @returns {{id:string,revision:number}|null}
 */
export function goalRefOf(view) {
  if (!view || view.id == null || !Number.isFinite(Number(view.revision))) return null
  return { id: String(view.id), revision: Number(view.revision) }
}

/**
 * 取消 cordis timer 返回的 disposer。
 * rc.5 的 timer.timeout/interval 返回函数 () => void；旧版/测试桩返回 {cancel()}。
 * @param {any} disposer
 * @returns {boolean} 是否实际调用了取消
 */
export function cancelTimer(disposer) {
  // 分支①：返回函数（rc.5 cordis-plugin-timer）
  if (typeof disposer === 'function') {
    try { disposer(); return true } catch { return false }
  }
  // 分支②：返回 {cancel}（旧版/原生 setTimeout 包装）
  if (disposer && typeof disposer.cancel === 'function') {
    try { disposer.cancel(); return true } catch { return false }
  }
  return false
}

/**
 * 读取持久化会话事件（离线评估/转录）。
 *  - 旧宿主：sessionPersistence.inspect(id) → {events}；
 *  - rc.5：open(id,'read') → handle.read() → {events}，finally close() 释放读句柄。
 * 读取失败返回 null（调用方保持"无可用对话记录"，不伪造空对话完成）。
 * @param {object|null} persistence
 * @param {string} sessionId
 * @returns {Promise<readonly object[]|null>}
 */
export async function readStoredSessionEvents(persistence, sessionId) {
  if (!persistence || !sessionId) return null
  // 分支①：旧宿主 inspect（rc.1 形态）
  if (typeof persistence.inspect === 'function') {
    try {
      const ins = await persistence.inspect(String(sessionId))
      return Array.isArray(ins?.events) ? ins.events : null
    } catch {
      return null
    }
  }
  // 分支②：rc.5 读句柄（read 访问不抢写所有权）
  if (typeof persistence.open === 'function') {
    let handle = null
    try {
      handle = await persistence.open(String(sessionId), 'read')
      const res = await handle.read()
      return Array.isArray(res?.events) ? res.events : null
    } catch {
      return null
    } finally {
      // close 幂等；释放失败不覆盖已读结果
      try { await handle?.close?.() } catch { /* 句柄已释放 */ }
    }
  }
  return null
}

/**
 * 读取持久化会话事件条数（离线完成判定）。
 * 优先 rc.5 stat().eventCount（O(1)，不读正文）；缺失时退回 readStoredSessionEvents 计数。
 * 旧宿主 inspect 返回 events 时按数组长度；返回 seq 时按 seq。
 * @param {object|null} persistence
 * @param {string} sessionId
 * @returns {Promise<number|null>}
 */
export async function storedSessionEventCountOf(persistence, sessionId) {
  if (!persistence || !sessionId) return null
  // 分支①：旧宿主 inspect（events 数组或 seq/sessionSeq 字段）
  if (typeof persistence.inspect === 'function') {
    try {
      const ins = await persistence.inspect(String(sessionId))
      if (Array.isArray(ins?.events)) return ins.events.length
      if (typeof ins?.seq === 'number') return ins.seq
      if (typeof ins?.sessionSeq === 'number') return ins.sessionSeq
      return null
    } catch {
      return null
    }
  }
  // 分支②：rc.5 stat → eventCount（后端可廉价提供时）
  if (typeof persistence.stat === 'function') {
    try {
      const snap = await persistence.stat(String(sessionId))
      if (!snap) return null
      if (typeof snap.eventCount === 'number' && Number.isFinite(snap.eventCount)) return snap.eventCount
    } catch {
      return null
    }
  }
  // 分支③：stat 未给 eventCount → 读句柄计数
  const events = await readStoredSessionEvents(persistence, sessionId)
  return events ? events.length : null
}

/**
 * 会话标题（rc.5 sessionTitle 服务 / 事件日志兜底）。
 * DSH 0.2.2-rc.5 的标题是日志投影（session/title 事件），Session.header 不带标题；
 * 旧代码读 session.meta.title 在 rc.5 恒为 undefined（看门狗目标下拉标题全空）。
 * @param {object|null} sessionTitle sessionTitle 服务（可缺失）
 * @param {object|null} session
 * @param {readonly object[]|null} [events] 已取到的事件（避免重复快照）
 * @returns {string|null}
 */
export function sessionTitleOf(sessionTitle, session, events = null) {
  // 分支①：宿主的 sessionTitle 服务（仅 live 会话可用；离线/未注册时跳过）
  try {
    const snap = sessionTitle?.get?.(session)
    if (snap && typeof snap.title === 'string' && snap.title) return snap.title
  } catch { /* 会话非 live/服务未就绪：走事件兜底 */ }
  // 分支②：事件日志最后一次 session/title（持久化快照同样携带该事件）
  const list = events ?? sessionEventsOf(session)
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i]
    if (e?.type === 'session/title' && typeof e.data?.title === 'string' && e.data.title) return e.data.title
  }
  return null
}
