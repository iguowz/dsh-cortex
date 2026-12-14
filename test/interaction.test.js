/**
 * 人工介入需求（跨模式）测试：纯函数派生/去重/视图/提示词 + 服务集成（登记、去重提醒、
 * 注入唤起、认领关闭、触发点接线）。
 *
 * 设计要点（与需求一致）：
 *  - **需要与用户交互时必须唤起对话**：默认 interactionNotify='inject'，注入文本要求主模型用提问工具问用户；
 *  - **不打扰时零噪声**：A 在环（工具结果已带回执）不注入；通道置 notify 只入面板；同一条介入窗口内不重复提醒；
 *  - 同批多条待办合并为**一次**会话唤醒（成本有界）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import {
  INTERACTION_KINDS, INTERACTION_LABELS_ZH, INTERACTION_STATUS, DEFAULT_INTERACTION_WINDOW_MS,
  interactionOf, dedupeInteraction, sortInteractions, interactionStats, interactionView, interactionPrompt,
  interactionLabelOf
} from '../lib/engine/interaction.js'

const log = { info() {}, warn() {}, error() {}, debug() {} }
const TMP = []
function mkService(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-itx-'))
  TMP.push(dir)
  return new CortexService({ logger: log, get: () => undefined }, { stateDir: dir, modelsFile: null, interactionDebounceMs: 0, ...config })
}
test.after(() => {
  for (const dir of TMP) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* 清理失败不影响结论 */ } }
})
const PARENT = { session: { id: 'sess-1', header: {} }, options: {} }
const FINDINGS_SCHEMA = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
async function start(svc, goal, profile = {}) {
  return svc.startTask({ goal, input: { text: 'x' }, profile: { task_type: 'general', domain: 'engineering', complexity: 0.4, risk: 0.3, quality_requirement: 0.9, budget_limit: 0.5, capability: ['general'], ...profile } }, PARENT)
}
const openRows = (svc) => svc.store.query('interactions', () => true).filter((r) => r.status === INTERACTION_STATUS.OPEN)

// ─────────────────────────── 纯函数 ───────────────────────────

test('interaction: 派生字段/默认优先级/选项/建议动作（六类）', () => {
  const approval = interactionOf(INTERACTION_KINDS.APPROVAL, { taskId: 't1', nodeId: 'T0.1', requestId: 'int-1', pendingOp: 'lift', detail: '高风险任务解除否决' })
  assert.equal(approval.priority, 'P1')
  assert.equal(approval.status, 'open')
  assert.equal(approval.kindLabel, '关键操作待批')
  assert.ok(approval.question.includes('是否批准「解除否决」'), `问题应含动作中文措辞且不重复"批准"（实际 ${approval.question}）`)
  assert.deepEqual(approval.options.map((o) => o.id), ['approve', 'reject'])
  assert.ok(approval.suggestedAction.includes('approve'))
  assert.equal(approval.dedupeKey, 'approval|t1|T0.1|int-1|-', 'probeId 缺省仍占位（键结构稳定）')
  // 否决确认：P1 + 解除/维持两选项；问题带部门名与节点
  const veto = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.2', probeId: 'security', probeName: '安全', detail: '必查证据缺失' })
  assert.equal(veto.priority, 'P1')
  assert.ok(veto.question.includes('安全') && veto.question.includes('T0.2') && veto.question.includes('必查证据缺失'))
  assert.deepEqual(veto.options.map((o) => o.id), ['lift', 'keep'])
  assert.equal(veto.dedupeKey, 'veto-confirm|t1|T0.2|-|security', 'probeId 进键：不同探针同类介入不合并')
  // 其余四类默认 P2，且都有选项与建议动作（人必须能"照抄"回答）
  for (const kind of [INTERACTION_KINDS.ARBITRATION, INTERACTION_KINDS.HUMAN_REVIEW, INTERACTION_KINDS.ESCALATION, INTERACTION_KINDS.BUDGET]) {
    const row = interactionOf(kind, { taskId: 't1', nodeId: 'T0.3', probeId: 'security', probeName: '安全', detail: 'd' })
    assert.equal(row.priority, 'P2', `${kind} 默认 P2`)
    assert.ok(row.options.length > 0, `${kind} 应有选项`)
    assert.ok(typeof row.suggestedAction === 'string' && row.suggestedAction.length > 0, `${kind} 应有建议动作`)
    assert.ok(row.question.length > 0, `${kind} 应有问题文案`)
  }
  // 自定义选项/问题优先（调用方掌握更准确的事实）
  const custom = interactionOf(INTERACTION_KINDS.ARBITRATION, { question: '以哪方为准？', options: [{ id: 'a', label: 'A' }] })
  assert.equal(custom.question, '以哪方为准？')
  assert.deepEqual(custom.options.map((o) => o.id), ['a'])
  assert.equal(interactionLabelOf('unknown-kind'), 'unknown-kind', '未知类别回退原 id（不编造语义）')
})

test('interaction: 去重（窗口内静默 / 窗口外重新提醒 / 异键不干扰）', () => {
  const base = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', at: '2026-01-01T00:00:00.000Z' })
  const again = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', at: '2026-01-01T00:01:00.000Z' })
  const dup = dedupeInteraction([base], again, DEFAULT_INTERACTION_WINDOW_MS)
  assert.equal(dup.existing.id, base.id, '同键命中已存在介入')
  assert.equal(dup.renudge, false, '窗口内不重复提醒')
  // 窗口外（seenAt 久远）→ 需要重新唤起（首次投递失败/久未处理不能永久静默）
  const far = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', at: '2026-01-01T01:00:00.000Z' })
  assert.equal(dedupeInteraction([base], far, 10 * 60 * 1000).renudge, true, '窗口外需重新提醒')
  // 异键（不同节点/任务/类别）不干扰
  const other = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.2' })
  assert.equal(dedupeInteraction([base], other, DEFAULT_INTERACTION_WINDOW_MS).existing, null)
  // 已关闭的行不参与去重（同一节点二次否决应能再次问人）
  assert.equal(dedupeInteraction([{ ...base, status: 'resolved' }], again, DEFAULT_INTERACTION_WINDOW_MS).existing, null)
  // 不同探针对同一节点/请求的同类介入必须分开（旧 dedupeKey 缺 probeId 会合并丢事实）
  const sec = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', probeId: 'security', at: '2026-01-01T00:00:00.000Z' })
  const qual = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', probeId: 'quality', at: '2026-01-01T00:00:00.000Z' })
  assert.notEqual(sec.dedupeKey, qual.dedupeKey, 'probeId 必须进去重键')
  assert.equal(dedupeInteraction([sec], qual, DEFAULT_INTERACTION_WINDOW_MS).existing, null, '不同探针不合并')
  // 候选 raisedAt 损坏时回退当前时间（旧实现 now=NaN → stale 恒 false，陈旧未结永不再提醒）
  const badNow = interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.1', at: 'not-a-date' })
  assert.equal(dedupeInteraction([base], badNow, 10 * 60 * 1000).renudge, true, '损坏时间仍应识别出陈旧提醒')
})

test('interaction: 视图与统计（一行人话 / 选项投影 / 未送达计数）', () => {
  const rows = [
    interactionOf(INTERACTION_KINDS.BUDGET, { taskId: 't1', probeName: '安全', detail: '$0.02/0.01', at: '2026-01-01T00:00:00.000Z' }),
    interactionOf(INTERACTION_KINDS.APPROVAL, { taskId: 't1', nodeId: 'T0.1', requestId: 'int-9', pendingOp: 'lift', at: '2026-01-01T00:05:00.000Z' }),
    { ...interactionOf(INTERACTION_KINDS.ARBITRATION, { taskId: 't2' }), status: 'resolved', handledBy: 'human' }
  ]
  const sorted = sortInteractions(rows)
  assert.equal(sorted[0].kind, INTERACTION_KINDS.APPROVAL, 'P1 排前（与待办同口径）')
  const view = interactionView(rows[1], Date.parse('2026-01-01T00:15:00.000Z'))
  assert.ok(view.line.includes('关键操作待批') && view.line.includes('t1') && view.line.includes('T0.1'), `一行含类别与定位（实际 ${view.line}）`)
  assert.equal(view.ageMs, 10 * 60 * 1000, '年龄按 raisedAt 计算')
  assert.deepEqual(view.options, [{ id: 'approve', label: '批准并执行' }, { id: 'reject', label: '驳回（维持现状）' }], '选项投影只留 id/label')
  assert.ok(!view.line.includes('{'), '面向人的一行不含原始 JSON')
  const stats = interactionStats(rows)
  assert.equal(stats.open, 2)
  assert.equal(stats.needsUser, true)
  assert.equal(stats.byPriority.P1, 1)
  assert.equal(stats.byKind[INTERACTION_KINDS.BUDGET], 1)
  // 状态计数齐备（CLI/工具/自检脚本都读它们：缺字段会显示 undefined）
  assert.equal(stats.resolved, 1, '已处理计数')
  assert.equal(stats.acked, 0)
  assert.equal(stats.expired, 0)
  assert.equal(stats.total, 3)
  // 投递失败计入"未送达"（面板据此提示用户仍是唯一可见处）
  const withFail = interactionStats([{ ...rows[0], notified: { ok: false, via: 'none', reason: 'no-session' } }])
  assert.equal(withFail.undelivered, 1)
})

test('interaction: 提示词（问题+选项+编号+提问指令；同批合并；上限截断）', () => {
  assert.equal(interactionPrompt([]), '', '无待答问题 → 空串（调用方据此跳过注入）')
  const rows = [
    interactionOf(INTERACTION_KINDS.APPROVAL, { taskId: 't1', nodeId: 'T0.1', requestId: 'int-1', pendingOp: 'lift' }),
    interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.2', probeName: '安全', detail: '缺证据' })
  ]
  const text = interactionPrompt(rows, { maxItems: 5 })
  assert.ok(text.includes('需人工确认') && text.includes('2 项'), '标题含待答数量')
  assert.ok(text.includes(rows[0].id) && text.includes(rows[1].id), '每条都带编号（关闭时用）')
  assert.ok(text.includes('int-1'), '待批请求 id 一并给出')
  assert.ok(text.includes('ask_user_question'), '明确要求用提问工具问用户')
  assert.ok(text.includes('interaction-resolve'), '明确要求处理完关闭该项')
  assert.ok(text.includes('不要逐条追问') && text.includes('不要替用户决策'), '禁止自问自答/替用户决策')
  assert.ok(text.includes('批准并执行'), '选项原样列出（用户可直接选）')
  // 上限截断：仍报告总数，避免"只看到 1 条以为只有 1 条"
  const truncated = interactionPrompt(rows.concat([interactionOf(INTERACTION_KINDS.BUDGET, { taskId: 't1' })]), { maxItems: 1 })
  assert.ok(truncated.includes('其余 2 项'), '超出上限的条数明确告知')
})

test('interaction: 面向人的措辞单一来源在引擎（提示词/工具渲染）；控制台不再有人工介入面板', async () => {
  // 措辞单一来源：注入提示词里出现的就是引擎词表的中文类别名（不另维护一套控制台词条）
  const rows = [
    interactionOf(INTERACTION_KINDS.APPROVAL, { taskId: 't1', nodeId: 'T0.1', requestId: 'int-1', pendingOp: 'lift' }),
    interactionOf(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 't1', nodeId: 'T0.2', probeName: '安全' }),
    interactionOf(INTERACTION_KINDS.ARBITRATION, { taskId: 't1' }),
    interactionOf(INTERACTION_KINDS.HUMAN_REVIEW, { taskId: 't1', nodeId: 'T0.3' }),
    interactionOf(INTERACTION_KINDS.ESCALATION, { taskId: 't1', nodeId: 'T0.4' }),
    interactionOf(INTERACTION_KINDS.BUDGET, { taskId: 't1', probeName: '安全' })
  ]
  const prompt = interactionPrompt(rows, { maxItems: 6 })
  for (const [kind, zh] of Object.entries(INTERACTION_LABELS_ZH)) {
    assert.ok(prompt.includes(zh), `提示词应按引擎词表显示类别中文名（${kind} → ${zh}）`)
  }
  // 状态/类别词表无第二套维护点：控制台已按用户口径移除"需你操作"面板
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  assert.ok(!html.includes('itxList') && !html.includes("'itx."), '控制台不再保留人工介入词条与面板容器')
  assert.ok(!html.includes('需你操作'), '控制台不再出现"需你操作"入口（对话侧提问）')
})

// ─────────────────────────── 服务集成 ───────────────────────────

test('interaction: 登记 → 去重 → 注入唤起 → 认领/关闭（含账本与投递回执）', async () => {
  const svc = mkService()
  const injected = []
  svc.setEventInjector(async (sessionId, text, meta) => { injected.push({ sessionId, text, meta }); return { ok: true } })
  const s = await start(svc, '高风险安全评审', { task_type: 'security_review', domain: 'security', risk: 0.9 })

  const r1 = svc.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s.taskId, nodeId: 'T0.1', probeId: 'security', probeName: '安全', detail: '必查证据缺失' })
  assert.equal(r1.created, true)
  assert.equal(openRows(svc).length, 1)
  await svc.flushInteractions()
  assert.equal(injected.length, 1, '无人值守路径（无 parent）→ 注入唤起会话')
  assert.equal(injected[0].sessionId, 'sess-1', '注入到任务所属会话')
  assert.equal(injected[0].meta.label, 'Cortex', '注入来源标识为 Cortex（不冒充看门狗）')
  assert.ok(injected[0].text.includes('ask_user_question'), '注入文本要求主模型提问')
  const stored = openRows(svc)[0]
  assert.equal(stored.notified.via, 'inject')
  assert.equal(stored.notified.ok, true, '投递结果如实回写（面板可见"已唤起"）')

  // 去重：同一事实再次登记不新建、窗口内不重复注入（防一次事故刷屏 + 刷模型成本）
  const r2 = svc.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s.taskId, nodeId: 'T0.1', probeId: 'security', probeName: '安全' })
  assert.equal(r2.created, false)
  assert.equal(r2.renudge, false)
  await svc.flushInteractions()
  assert.equal(injected.length, 1, '窗口内不重复唤起')
  assert.equal(openRows(svc).length, 1)

  // 窗口外（把 seenAt 推到过去）→ 允许重新提醒，hits 累加（久未处理/首次投递失败不永久静默）
  svc.store.append('interactions', { ...stored, seenAt: new Date(Date.now() - 3600 * 1000).toISOString() })
  const r3 = svc.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s.taskId, nodeId: 'T0.1', probeId: 'security', probeName: '安全' })
  assert.equal(r3.renudge, true)
  assert.equal(r3.interaction.hits, 2)
  await svc.flushInteractions()
  assert.equal(injected.length, 2, '窗口外重新唤起')

  // 列表面：问题/选项/建议动作齐备（可直接照抄问用户）
  const list = svc.interactionsApi('list', { task_id: s.taskId })
  assert.equal(list.open, 1)
  assert.equal(list.needsUser, true)
  assert.equal(list.interactions[0].kindLabel, '否决待确认')
  assert.ok(list.interactions[0].options.some((o) => o.id === 'lift'))
  assert.ok(list.prompt.includes('ask_user_question'))
  // 关闭：答复留痕 + 账本两行（登记与处理）
  const id = list.interactions[0].id
  const resolved = svc.interactionsApi('resolve', { id, by: 'supervisor', answer: 'lift', note: '已返工并复核' })
  assert.equal(resolved.interaction.status, 'resolved')
  assert.equal(resolved.interaction.answer, 'lift')
  const after = svc.interactionsApi('list', {})
  assert.equal(after.open, 0, '关闭后不再挂待答')
  assert.equal(after.resolved, 1, '已处理计数随状态流转')
  assert.equal(svc.interactionsApi('resolve', { id }).ok, false, '重复关闭明确报错')
  assert.equal(svc.interactionsApi('resolve', { id: 'itx-nope' }).ok, false, '不存在的编号明确报错')
  assert.ok(svc.ledgerRows().some((g) => g.kind === 'interaction') && svc.ledgerRows().some((g) => g.kind === 'interaction-resolve'), '登记与处理均入账本')
  assert.ok(svc.ledgerVerify().ok, '账本链保持可校验')
})

test('interaction: 主模型在环不注入（工具结果已带回执）；通道 notify/off 可退场', async () => {
  const svc = mkService()
  const injected = []
  svc.setEventInjector(async (sessionId, text) => { injected.push(text); return { ok: true } })
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  // parent 在环：A 自己会看到工具结果里的回执 → 不再注入（避免"自己问自己"白烧一次模型回合）
  const r = svc.requireInteraction(INTERACTION_KINDS.HUMAN_REVIEW, { taskId: s.taskId, nodeId: 'T0.1' }, { parent: PARENT })
  assert.equal(r.created, true)
  await svc.flushInteractions()
  assert.equal(injected.length, 0, 'A 在环不注入')
  assert.equal(openRows(svc)[0].notified.via, 'tool-result', '投递方式如实记为"随工具结果"')
  // notify：只入账/面板（显式选择不主动唤起）
  const svc2 = mkService({ interactionNotify: 'notify' })
  const injected2 = []
  svc2.setEventInjector(async (t) => { injected2.push(t); return { ok: true } })
  const s2 = await start(svc2, '安全评审', { task_type: 'security_review', domain: 'security' })
  svc2.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s2.taskId, nodeId: 'T0.1' })
  await svc2.flushInteractions()
  assert.equal(injected2.length, 0)
  assert.equal(svc2.interactionsApi('list', {}).open, 1, 'notify 仍登记（面板/工具可见）')
  assert.equal(svc2.interactionsApi('list', {}).interactions[0].notified.via, 'panel')
  // off：完全关闭该通道（不登记）
  const svc3 = mkService({ interactionNotify: 'off' })
  const off = svc3.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: 'any', nodeId: 'T0.1' })
  assert.equal(off.disabled, true)
  assert.equal(svc3.store.query('interactions', () => true).length, 0, 'off 不落任何记录')
})

test('interaction: 无会话可用时如实记"未送达"（不谎报已唤起）', async () => {
  const svc = mkService()
  const injected = []
  svc.setEventInjector(async (t) => { injected.push(t); return { ok: true } })
  // 任务无 parent → sessionId 为 null
  const s = await svc.startTask({ goal: '无会话任务', input: { text: 'x' }, profile: { task_type: 'general', domain: 'engineering', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.2 } }, null)
  svc.requireInteraction(INTERACTION_KINDS.HUMAN_REVIEW, { taskId: s.taskId, nodeId: 'T0.1' })
  await svc.flushInteractions()
  assert.equal(injected.length, 0)
  const row = openRows(svc)[0]
  assert.equal(row.notified.ok, false)
  assert.equal(row.notified.reason, 'no-session')
  assert.equal(svc.interactionsApi('list', {}).undelivered, 1, '面板统计"未送达"')
})

test('interaction: 同批多条待办合并为一次注入（成本有界）', async () => {
  const svc = mkService({ interactionDebounceMs: 50 })
  const injected = []
  svc.setEventInjector(async (sessionId, text) => { injected.push(text); return { ok: true } })
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  for (const nodeId of ['T0.1', 'T0.2', 'T0.3']) {
    svc.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s.taskId, nodeId, probeName: '安全' })
  }
  assert.equal(injected.length, 0, '合并窗口内不立刻投递')
  const flushed = await svc.flushInteractions()
  assert.equal(injected.length, 1, '三条待办合并为一次注入')
  assert.ok(injected[0].includes('3 项'), '一次注入里列出全部待办')
  assert.equal(flushed[0].interactions, 3)
  assert.equal(svc.interactionsApi('list', {}).open, 3, '三条各自独立可关闭')
})

test('interaction: 注入失败不阻断引擎，且如实记为未送达（窗口过后可重新唤起）', async () => {
  const svc = mkService()
  svc.setEventInjector(async () => { throw new Error('inbox unavailable') })
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  const r = svc.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, { taskId: s.taskId, nodeId: 'T0.1' })
  assert.equal(r.created, true, '投递失败不影响登记（引擎状态不受通知影响）')
  await svc.flushInteractions()
  const row = openRows(svc)[0]
  assert.equal(row.notified.ok, false)
  assert.equal(row.notified.reason, 'inbox unavailable')
  assert.equal(svc.interactionsApi('list', {}).undelivered, 1)
})

// ─────────────────────────── 触发点接线 ───────────────────────────

test('interaction: 关键操作待批 → 自动登记（approve 可关闭）', async () => {
  const svc = mkService()
  svc.setOrganizationMode('department', 'test')
  const s = await start(svc, '高风险安全评审', { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
  const nodeId = dec.created[0].id
  svc.probeApi('veto', { task_id: s.taskId, node_id: nodeId, reason: '漏洞未修' })
  const lift = svc.probeApi('lift', { task_id: s.taskId, node_id: nodeId, reason: '已修复' })
  assert.equal(lift.needsApproval, true)
  const list = svc.interactionsApi('list', { task_id: s.taskId })
  const approval = list.interactions.find((v) => v.kind === INTERACTION_KINDS.APPROVAL)
  assert.ok(approval, '待批关键操作必须登记为"需人工回答"')
  assert.equal(approval.requestId, lift.requestId, '介入携带待批请求 id（批准动作据此执行）')
  assert.ok(approval.question.includes('是否批准「解除否决」'))
  // 批准 → 操作真正生效；介入由人/主模型显式关闭（不自动关，避免"批准了但没告诉用户"）
  const ok = await svc.probeApi('approve', { request_id: lift.requestId, by: 'human' })
  assert.equal(ok.ok, true)
  assert.equal(svc.interactionsApi('resolve', { id: approval.id, by: 'human', answer: 'approve' }).interaction.status, 'resolved')
  assert.equal(svc.interactionsApi('list', { task_id: s.taskId }).open, 0)
})

test('interaction: 治理否决 → 否决确认；预算用尽 → 预算介入', async () => {
  const svc = mkService()
  svc.setOrganizationMode('department', 'test')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security', budget_limit: 0.02 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
  const nodeId = dec.created[0].id
  // 契约声明 findings 但结果缺失 → 否决（Rule First）
  svc.store.append('attempts', {
    id: 'att-x', taskId: s.taskId, nodeId, model: 'm1', tier: 'L2', role: 'B', stopReason: 'completed', status: 'complete',
    usage: { input: 10, output: 5, cached: 0 }, cost: 0.001, latencyMs: 10, gate0: { ok: true, violations: [] },
    selfCheck: { confidence: 0.9, completed: ['x'], missing: [] }, gate: { correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9 },
    artifacts: null, fromCache: false, cacheLevel: null, failureType: null, reason: null, upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0
  })
  svc.store.update('nodes', { ...svc.store.getNode(s.taskId, nodeId), status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
  const gov = svc.applyGovernance(s.taskId)
  assert.equal(gov.vetoes.length, 1)
  const vetoItx = svc.interactionsApi('list', { task_id: s.taskId }).interactions.find((v) => v.kind === INTERACTION_KINDS.VETO_CONFIRM)
  assert.ok(vetoItx, '否决必须问人（解除还是维持冻结）')
  assert.ok(vetoItx.options.some((o) => o.id === 'lift') && vetoItx.options.some((o) => o.id === 'keep'))
  // 预算用尽（部门模式硬配额）→ 预算介入（提额/改派/中止只有人能决定）
  const node = svc.store.getNode(s.taskId, nodeId)
  const task = svc.store.get('tasks', s.taskId)
  svc.store.append('usage', { id: 'u1', taskId: s.taskId, nodeId, model: 'm1', role: 'B', cost: 0.02, tokens: { input: 1, output: 1 }, at: new Date().toISOString() })
  assert.equal(svc.probeBudgetLockedFor(node, task), true)
  assert.ok(svc.interactionsApi('list', { task_id: s.taskId }).interactions.some((v) => v.kind === INTERACTION_KINDS.BUDGET), '预算用尽登记介入')
})

test('interaction: 恢复链人工/升级 → 登记（标准模式同样生效，不被部门模式开关挡住）', async () => {
  const svc = mkService()
  assert.equal(svc.organizationMode(), 'standard', '标准模式')
  const s = await start(svc, '普通任务', { task_type: 'general', domain: 'engineering', risk: 0.9 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  const nodeId = dec.created[0].id
  // 三次失败 → humanFailCount 阈值 → HUMAN（恢复链判定需人）
  for (let i = 0; i < 3; i++) {
    svc.store.append('attempts', {
      id: 'att-' + i, taskId: s.taskId, nodeId, model: 'deepseek-v4-flash', tier: 'L1', role: 'B', stopReason: 'error', status: 'failed',
      usage: { input: 10, output: 0, cached: 0 }, cost: 0.0001, latencyMs: 5, gate0: { ok: false, violations: [] }, selfCheck: null,
      artifacts: null, fromCache: false, cacheLevel: null, failureType: 'model_failure', reason: 'boom', upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0
    })
  }
  svc.store.update('nodes', { ...svc.store.getNode(s.taskId, nodeId), status: 'failed', failureType: 'model_failure', failureReason: 'boom' })
  const out = await svc.recover({ task_id: s.taskId, node_id: nodeId }, PARENT)
  assert.equal(out.action, 'human')
  const itx = svc.interactionsApi('list', { task_id: s.taskId }).interactions
  assert.equal(itx.length, 1)
  assert.equal(itx[0].kind, INTERACTION_KINDS.HUMAN_REVIEW)
  assert.equal(svc.store.getNode(s.taskId, nodeId).status, 'human_review', '节点状态诚实标记（等人工）')
  assert.ok(svc.ledgerRows().some((g) => g.kind === 'interaction'), '介入入账本')
})

test('interaction: 工具面（cortex_probe interactions/interaction-resolve）与 CLI 均可读可关', async () => {
  const svc = mkService()
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  svc.requireInteraction(INTERACTION_KINDS.ESCALATION, { taskId: s.taskId, nodeId: 'T0.1', detail: '纠偏次数用尽' })
  const viaProbe = svc.probeApi('interactions', { task_id: s.taskId })
  assert.equal(viaProbe.ok, true)
  assert.equal(viaProbe.needsUser, true)
  assert.equal(viaProbe.interactions[0].kindLabel, '需主模型介入')
  const id = viaProbe.interactions[0].id
  assert.equal(svc.probeApi('interaction-ack', { id, by: 'cli' }).interaction.status, 'acked')
  assert.equal(svc.probeApi('interaction-resolve', { id, by: 'cli', answer: 'deep-dive' }).interaction.status, 'resolved')
  // 报表面：任务/全局 KPI 含介入口径（"卡在等人"必须看得见）
  const rep = svc.report({ task_id: s.taskId })
  assert.ok(rep.task.interactions && typeof rep.task.interactions.open === 'number')
  const global = svc.report({})
  assert.ok(global.global.interactions && typeof global.global.interactions.open === 'number')
  // 默认等待窗口常量与视图年龄口径一致（防止"改了一处漏一处"）
  assert.equal(DEFAULT_INTERACTION_WINDOW_MS, 10 * 60 * 1000)
})
