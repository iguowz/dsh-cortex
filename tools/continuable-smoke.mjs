/**
 * continuable-smoke —— 真实 DSH 宿主环境下的 DSH continuable 子代理冒烟验证（会话级上下文保持）。
 *
 * 用途：验证 `continuableCorrection:true` 依赖的 DSH continuable 原语，在 Qwen3.8-9B-GGUF（unsloth）上：
 *   1) startContinuable 建立持久子会话并产出首轮结构化结果；
 *   2) followup 复用同一会话，注入纠偏后子代理看到上一轮产出并纠正（上下文保持）；
 *   3) waitContinuableOutput 以“子代理 idle + 规范提取”取回每轮输出；
 *   4) drainContinuableChildren 释放会话（防泄漏）；usage 计量可用。
 *
 * 必须在 DSH 宿主内运行（提供 ctx.subagents / ctx.agents / ctx.sessions / ctx.llm，且 unsloth 服务在 127.0.0.1:8888）。
 * 用法：在宿主插件加载后调用 runContinuableSmoke(ctx, { parent, modelId, provider })，或按本文件底部 CLI 接入宿主命令。
 *
 * 说明：本脚本不在无宿主环境可运行（依赖真实 continuation/session/agent 服务）；模考单测无法覆盖该路径，
 *       请以本脚本在真实宿主验证，并对照 CHECKLIST 逐项确认。
 */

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
    'Qwen3.8-9B-GGUF 已注册且 active（cortex_models 可查，price=0.000002/0.000006）',
    'ctx.subagents 已挂载且 spawn provider 支持 continuation（prepareContinuable 存在）',
    'startContinuable 返回 {childId, messageId}，childId 为持久会话 id',
    '首轮 waitContinuableOutput 取回非空输出（能按契约 JSON.parse）',
    'followup 后子代理在同一 childId 会话内产生“纠正后”的第二轮输出（对比首轮，内容变化且含纠偏指令）',
    'waitContinuableOutput 在子代理 status===\"idle\" 时立即返回（而非仅靠水位/超时）',
    'ctx.sessions.get(childId) 能读到该会话 events（Usage/token 可聚合出 cost）',
    'drainContinuableChildren(parent,[childId]) 正常释放，无会话/进程泄漏',
    'Cortex 软纠偏循环：continuableCorrection=true 时走 runContinuableCorrection，node.correctionChildId 跨轮复用',
    '回退安全：mock/无 continuation 能力时回退一次性 applyRecovery（不挂起、不丢结果）',
    'cortex_report 能观察到该次纠偏 cost/usage；封顶 3 次后 escalate',
  ]
}

/**
 * 运行冒烟。
 * @param {object} ctx 宿主 Cordis context（提供 subagents/agents/sessions/llm）
 * @param {{parent: object, modelId?: string, provider?: string, timeoutMs?: number}} opts
 *   parent：一个活父 Agent（执行需要；如宿主当前会话的 agent）
 * @returns {Promise<{ok: boolean, results: Array<{name:string, ok:boolean, detail:string}>}>}
 */
export async function runContinuableSmoke(ctx, opts = {}) {
  const { parent, modelId = 'Qwen3.8-9B-GGUF', provider = 'unsloth', timeoutMs = 120000 } = opts
  const out = []
  const record = (name, ok, detail) => out.push({ name, ok, detail })
  const subagents = ctx?.get?.('subagents')
  const need = (cond, name) => { if (!cond) { record(name, false, 'SKIP: 宿主缺少该服务/能力（无法在本环境验证）') } return !!cond }

  if (!(need(subagents, 'ctx.subagents') && need(parent, 'live parent Agent') && need(ctx?.get?.('llm'), 'ctx.llm'))) {
    return { ok: false, results: out }
  }

  const spawn = subagents.getProvider('spawn')
  const hasContinuable = typeof spawn?.prepareContinuable === 'function'
  record('spawn provider 支持 continuation', hasContinuable, hasContinuable ? 'prepareContinuable 存在' : '缺失（continuableCorrection 将回退一次性）')
  if (!hasContinuable) return { ok: false, results: out }

  const { waitContinuableOutput } = await import('../lib/engine/executor.js')
  const sessionStore = ctx?.get?.('sessions')

  let childId = null
  // ① 建立 continuable 子会话并给出首轮产出（要求子代理可 JSON 结构化输出）
  try {
    const started = await subagents.startContinuable({
      provider: 'spawn',
      label: 'cortex:continuable-smoke',
      request: {
        prompt: [{ type: 'text', text: '任务：核对并按下述契约返回 JSON {"ok":true,"answer":"<一句话>"}。' }],
        parent,
        agentOptions: { provider, model: modelId, maxTokens: 512 },
        maxDepth: 2
      },
      signal: new AbortController().signal
    })
    childId = started?.childId
    record('startContinuable 返回 childId', !!childId, String(childId))
    if (!childId) return { ok: false, results: out }
  } catch (e) {
    record('startContinuable', false, String(e)); return { ok: false, results: out }
  }

  // ② 首轮输出
  let firstText = null
  try {
    firstText = await waitContinuableOutput(ctx, childId, timeoutMs)
    record('首轮输出（waitContinuableOutput）', typeof firstText === 'string' && firstText.length > 0, String(firstText).slice(0, 200))
  } catch (e) {
    record('首轮输出', false, String(e))
  }

  // ③ followup 复用同一会话（注入纠偏，子代理应看到上一轮产出并纠正）
  let secondText = null
  try {
    await subagents.followup(parent, childId, [{ type: 'text', text: '上一轮结果不够；请重新核对并给出修正后的 JSON。' }], {
      source: { kind: 'coordinator', form: 'relay', senderSessionId: parent?.session?.id },
      signal: new AbortController().signal
    })
    secondText = await waitContinuableOutput(ctx, childId, timeoutMs)
    record('followup 复用会话 + 次轮输出', typeof secondText === 'string' && secondText.length > 0, String(secondText).slice(0, 200))
    record('上下文保持：次轮输出变化', firstText !== secondText, firstText === secondText ? '输出与首轮相同（未见上下文保持）' : '次轮输出已变化（见上方）')
  } catch (e) {
    record('followup/次轮', false, String(e))
  }

  // ④ 会话读取（usage/事件）
  try {
    const sess = sessionStore?.get?.(childId)
    record('ctx.sessions 可读子会话 events', !!sess && Array.isArray(sess?.events), String(sess?.events?.length) + ' events')
  } catch (e) {
    record('会话读取', false, String(e))
  }

  // ⑤ 释放（防泄漏）
  try {
    await subagents.drainContinuableChildren?.(parent, [childId])
    record('drainContinuableChildren 释放', true, 'childId=' + childId)
  } catch (e) {
    record('释放', false, String(e))
  }

  const ok = out.every((r) => r.ok)
  return { ok, results: out }
}

// CLI：真实宿主内可直接 import 本函数接入；此处仅导出，不在无宿主环境盲目执行。
export const _meta = { name: 'continuable-smoke', whenToUse: 'host-loopback' }
