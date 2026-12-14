/**
 * 事件总线与意图广播（需求 4.15.7 阶段二）纯函数单测：
 * 事件归一化 / 事件严重度 / 订阅表（探针职责决定关心什么）/ 动作真值表（含通配回退）/
 * 事件 × 订阅 → 意图派生 / 同事实去重 / 稳定排序 / 面板投影（无原始 JSON、动作与事件均为中文措辞）/
 * 待批识别（approve: 前缀）/ 订阅矩阵。
 * 另含**界面词典一致性**断言：引擎动作/事件枚举必须都有控制台中文词条（防"新增动作只在引擎侧出现"）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EVENT_KINDS, EVENT_SEVERITY, DEFAULT_SUBSCRIPTIONS, INTENT_ACTIONS, INTENT_PRIORITY,
  INTENT_ACTION_LABELS, INTENT_EVENT_LABELS, APPROVAL_ACTION_PREFIX,
  subscriptionOf, actionOf, severityOf, normalizeEvent, subscribersOf, intentFrom,
  dedupeIntents, sortIntents, intentView, subscriptionMatrix, actionLabelOf, eventLabelOf, isApprovalIntent
} from '../lib/engine/bus.js'
import { probeCatalog } from '../lib/engine/probe.js'

const catalog = probeCatalog([])

test('bus：事件类别与严重度——每类都有明确严重度（决定待办优先级）', () => {
  const kinds = Object.values(EVENT_KINDS)
  assert.ok(kinds.length >= 11, '事件类别齐备（节点/裁决/否决/解除/授权/归属/终态/预算/漂移/上报）')
  for (const k of kinds) {
    assert.ok(['high', 'medium', 'low'].includes(EVENT_SEVERITY[k]), `事件 ${k} 应有严重度`)
  }
  assert.equal(severityOf(EVENT_KINDS.VETO), 'high', '否决 = 高')
  assert.equal(severityOf('unknown.kind'), 'low', '未知类别按 low（不臆造严重度）')
  assert.deepEqual(INTENT_PRIORITY, { high: 'P1', medium: 'P2', low: 'P3' })
})

test('bus：订阅表——内置探针各自关心什么（安全/合规只关心否决类，测试关心完成与失败）', () => {
  assert.deepEqual(DEFAULT_SUBSCRIPTIONS.security, [EVENT_KINDS.VETO, EVENT_KINDS.NODE_FAILED, EVENT_KINDS.BUDGET_EXHAUSTED])
  assert.deepEqual(DEFAULT_SUBSCRIPTIONS.testing, [EVENT_KINDS.NODE_COMPLETED, EVENT_KINDS.NODE_FAILED, EVENT_KINDS.VERDICT])
  // 显式 subscribe 优先于默认表（运行期覆盖）
  const custom = { id: 'security', subscribe: [EVENT_KINDS.DRIFT_DETECTED] }
  assert.deepEqual(subscriptionOf(custom), [EVENT_KINDS.DRIFT_DETECTED])
  // 自定义探针（无默认表、未声明）→ 空（它自己声明关心什么，不替它假设）
  assert.deepEqual(subscriptionOf({ id: 'brand-new' }), [])
})

test('bus：动作真值表——命中用具体动作，未命中回退通配（确定性，不编造）', () => {
  assert.equal(actionOf('security', EVENT_KINDS.VETO), 'confirm-veto-scope')
  assert.equal(actionOf('testing', EVENT_KINDS.NODE_FAILED), 'open-regression-case')
  assert.equal(actionOf('unknown-probe', EVENT_KINDS.VETO), 'review-event', '未列出 → 通配回退')
  assert.equal(actionOf('security', 'brand.new.event'), 'review-event', '未列出事件 → 通配回退')
})

test('bus：normalizeEvent——补齐稳定字段、截断冗长细节、不携带原始产出', () => {
  const e = normalizeEvent(EVENT_KINDS.NODE_FAILED, { taskId: 't1', nodeId: 'n1', detail: 'x'.repeat(500), facts: { a: 1 } })
  assert.ok(e.id && e.at && e.kind === EVENT_KINDS.NODE_FAILED)
  assert.equal(e.severity, 'high', '严重度按类别补齐')
  assert.equal(e.detail.length, 300, '细节截断（账本/面板不膨胀）')
  assert.deepEqual(e.facts, { a: 1 })
  assert.equal(e.verdict, null, '缺省字段显式置空')
})

test('bus：subscribersOf——按订阅选中探针，事件自带探针排在最前（跨部门协同不互斥）', () => {
  const event = normalizeEvent(EVENT_KINDS.VETO, { taskId: 't1', nodeId: 'n1', probeId: 'release' })
  const subs = subscribersOf(event, catalog)
  const ids = subs.map((s) => s.probeId)
  assert.ok(ids.includes('security') && ids.includes('compliance') && ids.includes('release'), '三个订阅否决事件的探针都在')
  assert.equal(ids[0], 'release', '事件所属探针优先（先给自己）')
  assert.ok(!ids.includes('knowledge'), '未订阅该事件类别的探针不被打扰')
  assert.equal(subs[0].priority, 'P1', '否决 = P1')
  // 停用探针不接收
  const paused = probeCatalog([{ id: 'security', status: 'paused' }])
  assert.ok(!subscribersOf(event, paused).some((s) => s.probeId === 'security'), '停用探针不再订阅')
})

test('bus：intentFrom——意图 = 待办契约（谁/对什么/做什么/为什么/优先级）', () => {
  const event = normalizeEvent(EVENT_KINDS.NODE_FAILED, { taskId: 't1', nodeId: 'n1', probeId: 'engineering', detail: '超时' })
  const sub = subscribersOf(event, catalog).find((s) => s.probeId === 'engineering')
  const it = intentFrom(event, sub, {})
  assert.equal(it.kind, 'intent')
  assert.equal(it.status, 'open')
  assert.equal(it.eventId, event.id)
  assert.equal(it.probeId, 'engineering')
  assert.equal(it.action, 'root-cause-fix-plan')
  assert.equal(it.priority, 'P1')
  assert.equal(it.taskId, 't1')
  assert.equal(it.nodeId, 'n1')
  assert.equal(it.reason, '超时')
  assert.equal(it.auto, true, '缺省自动意图（模型可认领）')
})

test('bus：dedupeIntents——同 (探针,动作,任务,节点) 在窗口内不重复建单；窗口外或异构则新建', () => {
  const cand = { probeId: 'security', action: 'confirm-veto-scope', taskId: 't1', nodeId: 'n1', status: 'open', createdAt: new Date().toISOString() }
  assert.ok(dedupeIntents([cand], cand) === cand, '同事实命中已存在意图')
  // 已处理（非 open）不算重复 → 允许再次建单
  assert.equal(dedupeIntents([{ ...cand, status: 'resolved' }], cand), null)
  // 窗口外（旧单已过期）→ 允许新建
  const old = { ...cand, createdAt: new Date(Date.now() - 3600_000).toISOString() }
  assert.equal(dedupeIntents([old], cand, 600000), null)
  // 不同节点 → 不同事实（不得合并）
  assert.equal(dedupeIntents([cand], { ...cand, nodeId: 'n2' }), null)
  // 既有意图时间损坏（非法/缺失）→ 无法证明已过窗口，保守视为仍在窗口内（原实现跳过→重复建单）
  const broken = { ...cand, createdAt: 'not-a-date' }
  assert.equal(dedupeIntents([broken], cand, 600000), broken, '损坏时间应保守去重')
})

test('bus：sortIntents——优先级优先、同级按时间（稳定可测）', () => {
  const mk = (priority, createdAt) => ({ priority, createdAt })
  const sorted = sortIntents([mk('P3', '2024-01-01'), mk('P1', '2024-01-03'), mk('P2', '2024-01-02'), mk('P1', '2024-01-01')])
  assert.deepEqual(sorted.map((x) => x.priority + ':' + x.createdAt), ['P1:2024-01-01', 'P1:2024-01-03', 'P2:2024-01-02', 'P3:2024-01-01'])
})

test('bus：intentView——一行一句话（中文措辞）、无原始 JSON、机器字段另附', () => {
  const v = intentView({
    id: 'int1', priority: 'P1', status: 'open', probeId: 'security', probeName: '安全',
    action: 'confirm-veto-scope', eventKind: EVENT_KINDS.VETO, taskId: 't1', nodeId: 'n1', reason: '冻结范围待确认'
  })
  assert.match(v.line, /^安全 · 确认冻结范围是否足够 · t1 \/ n1/)
  assert.equal(v.actionLabel, '确认冻结范围是否足够')
  assert.equal(v.eventLabel, '否决')
  assert.equal(v.needsApproval, false)
  assert.ok(!v.line.includes('confirm-veto-scope'), '面向人的一句话不出现机器 id')
  assert.equal(actionLabelOf('brand-new-action'), 'brand-new-action', '未知动作回退原 id（不编造语义）')
  assert.equal(eventLabelOf('brand.new'), 'brand.new', '未知事件回退原枚举')
})

test('bus：待批识别——approve: 前缀即"须人工批准后才执行"（fail-closed）', () => {
  assert.equal(APPROVAL_ACTION_PREFIX, 'approve:')
  assert.equal(isApprovalIntent({ action: 'approve:veto' }), true)
  assert.equal(isApprovalIntent({ action: 'approve:authority' }), true)
  assert.equal(isApprovalIntent({ action: 'hold-release' }), false)
  const v = intentView({ id: 'i', action: 'approve:lift', priority: 'P1', probeId: 'security', status: 'open' })
  assert.equal(v.needsApproval, true, '面板据此给"批准"按钮')
  assert.equal(v.actionLabel, '批准解除否决')
})

test('bus：subscriptionMatrix——每探针一行：关心什么事件、派生什么动作（面板/工具展示用）', () => {
  const m = subscriptionMatrix(catalog)
  assert.equal(m.length, catalog.length)
  const security = m.find((x) => x.probeId === 'security')
  assert.ok(security.kinds.includes(EVENT_KINDS.VETO))
  assert.deepEqual(security.actions.find((a) => a.eventKind === EVENT_KINDS.VETO), { eventKind: EVENT_KINDS.VETO, action: 'confirm-veto-scope' })
})

test('bus：词典一致性——引擎动作/事件枚举在控制台都有中文词条（防界面显示英文 id）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  // ① 动作真值表里出现的每个动作（含通配回退）都应有中文措辞
  for (const action of new Set(Object.values(INTENT_ACTIONS))) {
    assert.ok(INTENT_ACTION_LABELS[action], `引擎动作 ${action} 缺少中文措辞（INTENT_ACTION_LABELS）`)
    assert.ok(html.includes(`'org.act.${action}'`), `控制台缺少动作词条 org.act.${action}（中英切换会回退成 id）`)
  }
  // ② 待批关键操作（approve:*，与 criticalOpGate 的 op 一一对应）词条齐备
  for (const op of ['veto', 'lift', 'authority', 'mode']) {
    assert.ok(INTENT_ACTION_LABELS[`approve:${op}`], `待批动作 approve:${op} 缺中文措辞`)
    assert.ok(html.includes(`'org.act.approve:${op}'`), `控制台缺少词条 org.act.approve:${op}`)
  }
  // ③ 事件类别词条齐备（含审批请求事件）
  for (const kind of Object.values(EVENT_KINDS)) {
    assert.ok(INTENT_EVENT_LABELS[kind], `事件 ${kind} 缺少中文措辞（INTENT_EVENT_LABELS）`)
    assert.ok(html.includes(`'org.ev.${kind}'`), `控制台缺少事件词条 org.ev.${kind}`)
  }
  assert.ok(INTENT_EVENT_LABELS['approval.requested'], '待批事件（非 EVENT_KINDS）也应有措辞')
  assert.ok(html.includes("'org.ev.approval.requested'"), '控制台缺少待批事件词条')
})
