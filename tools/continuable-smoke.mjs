/**
 * continuable-smoke —— 真实 DSH 宿主环境下的 continuable 子代理冒烟验证（会话级上下文保持）。
 *
 * 用途：验证 continuableCorrection 依赖的当前宿主子代理接缝：
 *   1) startContinuable（startActivation + delivery:caller）建立持久子会话并产出首轮结果；
 *   2) continueContinuable（sendMessage）复用同一会话注入纠偏；
 *   3) waitContinuableOutput 以"子代理 idle + 会话水位"取回每轮输出；
 *   4) releaseContinuable 精确释放（activation.dispose）防名额泄漏；
 *   5) ctx.sessions 可读子会话事件（用量/成本可聚合）。
 *
 * 为什么不再直接调 subagents.startContinuable/followup/drainContinuableChildren：
 * DSH 0.2.x 已移除这些旧 API（改用 startActivation/sendMessage），旧脚本在真实宿主会直接报
 * "not a function"；两代差异只允许存在于 lib/engine/subagent-bridge.js，这里复用同一套桥。
 *
 * 必须在 DSH 宿主内运行（ctx 需提供 subagents/agents/sessions/llm 服务）。
 * 用法：在宿主插件加载后调用 runContinuableSmoke(ctx, { parent, modelId, provider, timeoutMs })。
 *       本模块只导出函数，不提供独立 CLI（无法在无宿主环境运行）。
 */
import { supportsModern, startContinuable, continueContinuable, releaseContinuable } from '../lib/engine/subagent-bridge.js'
import { waitContinuableOutput, parseJsonText } from '../lib/engine/executor.js'
import { sessionEventsOf, readStoredSessionEvents } from '../lib/engine/dsh-compat.js'

/** 本冒烟的结构化输出契约（子代理每轮按此返回）。 */
export const SMOKE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: { ok: { type: 'boolean' }, answer: { type: 'string' } },
  required: ['ok', 'answer']
}

/**
 * 校验清单（真实宿主逐项确认）。
 * @returns {string[]}
 */
export function checklist() {
  return [
    '调试子模型 qwen4 已注册且 active（cortex_models 可查）',
    'ctx.subagents 已挂载且支持 startActivation 接缝',
    'startContinuable 经桥返回 childId，childId 为持久会话 id',
    '首轮 waitContinuableOutput 取回非空输出（能按契约 JSON.parse）',
    'continueContinuable 后同一 childId 会话产生“纠正后”的第二轮输出（内容变化）',
    'waitContinuableOutput 在子代理 status==="idle" 时立即返回',
    'ctx.sessions 可读子会话事件（兼容层 snapshotEvents 可取用量）',
    'releaseContinuable 精确释放 activation，无会话/进程泄漏',
    'Cortex 软纠偏循环：continuableCorrection=true 时 node.correctionChildId 跨轮复用',
    '回退安全：无 continuation 能力/输出为空时回退一次性 spawn，不挂起',
    'cortex_report 能观察到该次纠偏 cost/usage；封顶 3 次后 escalate',
  ]
}

/**
 * 运行冒烟。
 * @param {object} ctx 宿主 Cordis context（提供 subagents/agents/sessions/llm）
 * @param {{parent: object, modelId?: string, provider?: string, timeoutMs?: number, signal?: AbortSignal}} opts
 *   parent：一个活父 Agent（执行需要；如宿主当前会话的 agent）
 * @returns {Promise<{ok: boolean, results: Array<{name:string, ok:boolean, detail:string}>}>}
 */
export async function runContinuableSmoke(ctx, opts = {}) {
  // 默认模型改为 qwen4（当前宿主可用调试子模型）；调用方仍可显式覆盖 provider/modelId
  const { parent, modelId = 'qwen4', provider = 'basalt', timeoutMs = 120000 } = opts
  const signal = opts.signal ?? new AbortController().signal
  const out = []
  const record = (name, ok, detail) => out.push({ name, ok, detail })
  const subagents = ctx?.get?.('subagents')
  const need = (cond, name) => {
    // 服务/父 Agent 缺席：记录 SKIP 并整体失败，不在无宿主环境伪造成功
    if (!cond) record(name, false, 'SKIP: 宿主缺少该服务/能力（无法在本环境验证）')
    return !!cond
  }
  if (!(need(subagents, 'ctx.subagents') && need(parent, 'live parent Agent') && need(ctx?.get?.('llm'), 'ctx.llm'))) {
    return { ok: false, results: out }
  }

  // 0.2.x 形态断言：不再探测旧 provider.prepareContinuable（该 API 已移除）
  const modern = supportsModern(subagents)
  record('ctx.subagents 支持 startActivation 接缝', modern, modern ? 'startActivation 存在' : '缺失（需 DSH 0.2.x 子代理接缝）')
  if (!modern) return { ok: false, results: out }

  let childId = null
  // ① 建立 continuable 子会话并给出首轮产出（会话保留在注册表，由 ⑤ 释放）
  try {
    const started = await startContinuable(subagents, {
      label: 'cortex:continuable-smoke',
      prompt: '任务：核对并按下述契约返回 JSON {"ok":true,"answer":"<一句话>"}。',
      parent,
      agentOptions: { provider, model: modelId, maxTokens: 512 },
      maxDepth: 2,
      signal
    })
    childId = started?.childId
    record('startContinuable 返回 childId', !!childId, String(childId))
    if (!childId) return { ok: false, results: out }
  } catch (e) {
    record('startContinuable', false, e instanceof Error ? e.message : String(e))
    return { ok: false, results: out }
  }

  // ② 首轮输出
  let firstText = null
  try {
    firstText = await waitContinuableOutput(ctx, childId, timeoutMs, signal)
    record('首轮输出（waitContinuableOutput）', typeof firstText === 'string' && firstText.length > 0, String(firstText).slice(0, 200))
    // 契约校验：不仅能取回文本，还要能按 SMOKE_SCHEMA 解析（子代理实际遵从 JSON 契约）
    const parsed = typeof firstText === 'string' ? parseJsonText(firstText) : null
    const schemaOk = parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean' && typeof parsed.answer === 'string'
    record('首轮输出符合 SMOKE_SCHEMA', !!schemaOk, schemaOk ? 'ok/answer 字段齐备' : '输出不可解析或缺少 ok/answer')
  } catch (e) {
    record('首轮输出', false, e instanceof Error ? e.message : String(e))
  }

  // ③ 续轮复用同一会话（sendMessage 不返回结果；产出仍由 waitContinuableOutput 判定）
  if (typeof firstText === 'string' && firstText.length > 0) {
    try {
      // 续轮前记录事件水位：waitContinuableOutput 只看基线后的 assistant 消息，否则会读到首轮旧输出
      let baselineCount = 0
      try {
        const live = ctx?.get?.('sessions')?.get?.(childId)
        if (live) baselineCount = sessionEventsOf(live).length
        else {
          const stored = await readStoredSessionEvents(ctx?.get?.('sessionPersistence'), childId)
          baselineCount = Array.isArray(stored) ? stored.length : 0
        }
      } catch { /* 基线读不到 → 0（首轮会话通常仍 live） */ }
      await continueContinuable(subagents, {
        parent,
        childId,
        text: '上一轮结果不够；请重新核对并给出修正后的 JSON。',
        signal
      })
      const secondText = await waitContinuableOutput(ctx, childId, timeoutMs, signal, baselineCount)
      record('续轮输出（sendMessage + wait）', typeof secondText === 'string' && secondText.length > 0, String(secondText).slice(0, 200))
      // 第二轮同样按契约解析：确认续轮产出仍受控（不是只验证“有文本”）
      const secondParsed = typeof secondText === 'string' ? parseJsonText(secondText) : null
      const secondSchemaOk = secondParsed && typeof secondParsed === 'object' && typeof secondParsed.ok === 'boolean' && typeof secondParsed.answer === 'string'
      record('续轮输出符合 SMOKE_SCHEMA', !!secondSchemaOk, secondSchemaOk ? 'ok/answer 字段齐备' : '输出不可解析或缺少 ok/answer')
      record('上下文保持：次轮输出变化', typeof secondText === 'string' && secondText.length > 0 && firstText !== secondText, firstText === secondText ? '输出与首轮相同（未见上下文保持）' : '次轮输出已变化（见上方）')
    } catch (e) {
      record('续轮', false, e instanceof Error ? e.message : String(e))
    }
  } else {
    // 首轮无输出：跳过续轮但继续走 ④⑤（仍要读取会话并释放，避免名额泄漏）
    record('续轮输出（sendMessage + wait）', false, '首轮无输出，跳过续轮')
  }

  // ④ 会话读取（事件/用量）：0.3 Session 无 .events → 兼容层快照，避免误判为空
  try {
    const sess = ctx?.get?.('sessions')?.get?.(childId)
    let events = sessionEventsOf(sess)
    // 0.3 本地子代理 idle 后会自动释放：live 读不到时回退持久化日志，仍能验证会话事件可读
    if (!Array.isArray(events) || events.length === 0) {
      const stored = await readStoredSessionEvents(ctx?.get?.('sessionPersistence'), childId)
      if (Array.isArray(stored) && stored.length > 0) events = stored
    }
    record('子会话事件可读（live 或持久化）', Array.isArray(events) && events.length > 0, String(events?.length ?? 0) + ' events')
  } catch (e) {
    record('会话读取', false, e instanceof Error ? e.message : String(e))
  }

  // ⑤ 精确释放（activation.dispose）；未登记/失败的明确报告，绝不按父整树 drainDescendants
  try {
    const released = await releaseContinuable(subagents, { parent, childIds: [childId] })
    record('releaseContinuable 精确释放', released, released ? 'childId=' + childId : '未登记 activation 或释放失败')
  } catch (e) {
    record('释放', false, e instanceof Error ? e.message : String(e))
  }

  const ok = out.every((r) => r.ok)
  return { ok, results: out }
}

// CLI：真实宿主内可直接 import 本函数接入；此处仅导出，不在无宿主环境盲目执行。
export const _meta = { name: 'continuable-smoke', whenToUse: 'host-loopback' }
