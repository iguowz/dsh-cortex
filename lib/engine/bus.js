/**
 * 事件总线与意图广播（需求 4.15.7/4.15.8 阶段二）：纯函数、零 IO、零模型调用。
 *
 * 设计要点：
 *  - **事件**是"发生了什么"（节点完成/失败、治理裁决、否决/解除、授权变更、预算耗尽、漂移…），
 *    进程内发布，订阅者按**探针**归属；
 *  - **意图**是"谁该做什么"——由「事件 × 订阅探针」确定性派生（无 LLM），持久化后可被主模型/人工
 *    认领（ack/resolve），控制台可见；`notify` 只入账本与面板，`inject` 才复用看门狗通道唤起会话（默认 notify，控成本）；
 *  - 订阅表与动作映射都是**声明式真值表**：探针职责决定它对哪类事件负责，避免"所有事件广播给所有人"的噪声。
 * @module dsh-cortex/bus
 */

import { newId } from './store.js'

/** 事件类别（稳定枚举：账本/面板按类别聚合，不依赖自然语言）。 */
export const EVENT_KINDS = Object.freeze({
  NODE_COMPLETED: 'node.completed',
  NODE_FAILED: 'node.failed',
  VERDICT: 'governance.verdict',
  VETO: 'governance.veto',
  LIFT: 'governance.lift',
  AUTHORITY_CHANGED: 'authority.changed',
  PROBE_ASSIGNED: 'probe.assigned',
  TASK_TERMINAL: 'task.terminal',
  BUDGET_EXHAUSTED: 'budget.exhausted',
  DRIFT_DETECTED: 'drift.detected',
  INTENT_DECLARED: 'intent.declared'
})

/** 事件严重度（决定派生意图的优先级与是否需人工）。 */
export const EVENT_SEVERITY = Object.freeze({
  [EVENT_KINDS.VETO]: 'high',
  [EVENT_KINDS.NODE_FAILED]: 'high',
  [EVENT_KINDS.BUDGET_EXHAUSTED]: 'high',
  [EVENT_KINDS.DRIFT_DETECTED]: 'medium',
  [EVENT_KINDS.LIFT]: 'medium',
  [EVENT_KINDS.VERDICT]: 'low',
  [EVENT_KINDS.NODE_COMPLETED]: 'low',
  [EVENT_KINDS.AUTHORITY_CHANGED]: 'low',
  [EVENT_KINDS.PROBE_ASSIGNED]: 'low',
  [EVENT_KINDS.TASK_TERMINAL]: 'medium',
  [EVENT_KINDS.INTENT_DECLARED]: 'low'
})

/**
 * 内置探针的默认订阅表（探针职责决定它关心哪类事件）：
 * 安全/合规只关心"否决/解除/失败"这类需要出面的事；测试关心完成与失败（验证）；知识只关心沉淀时机。
 */
export const DEFAULT_SUBSCRIPTIONS = Object.freeze({
  requirements: Object.freeze([EVENT_KINDS.TASK_TERMINAL, EVENT_KINDS.VERDICT]),
  engineering: Object.freeze([EVENT_KINDS.NODE_FAILED, EVENT_KINDS.VETO]),
  testing: Object.freeze([EVENT_KINDS.NODE_COMPLETED, EVENT_KINDS.NODE_FAILED, EVENT_KINDS.VERDICT]),
  security: Object.freeze([EVENT_KINDS.VETO, EVENT_KINDS.NODE_FAILED, EVENT_KINDS.BUDGET_EXHAUSTED]),
  compliance: Object.freeze([EVENT_KINDS.VETO, EVENT_KINDS.LIFT, EVENT_KINDS.TASK_TERMINAL]),
  release: Object.freeze([EVENT_KINDS.VETO, EVENT_KINDS.LIFT]),
  operations: Object.freeze([EVENT_KINDS.NODE_FAILED, EVENT_KINDS.BUDGET_EXHAUSTED, EVENT_KINDS.DRIFT_DETECTED]),
  knowledge: Object.freeze([EVENT_KINDS.TASK_TERMINAL, EVENT_KINDS.NODE_COMPLETED])
})

/**
 * 动作映射（事件 × 探针角色 → 该探针该做什么）：确定性真值表，缺省回退 `review-event`。
 * 键形如 `probeId|eventKind`；未列出则用 `*` 通配。
 */
export const INTENT_ACTIONS = Object.freeze({
  'security|governance.veto': 'confirm-veto-scope',
  'security|node.failed': 'assess-exploit-risk',
  'security|budget.exhausted': 'halt-until-authorized',
  'compliance|governance.veto': 'confirm-compliance-scope',
  'compliance|governance.lift': 'recheck-disclosure',
  'compliance|task.terminal': 'record-compliance-evidence',
  'testing|node.completed': 'verify-evidence',
  'testing|node.failed': 'open-regression-case',
  'engineering|node.failed': 'root-cause-fix-plan',
  'engineering|governance.veto': 'rework-required',
  'release|governance.veto': 'hold-release',
  'release|governance.lift': 'resume-rollout',
  'operations|node.failed': 'triage-incident',
  'operations|budget.exhausted': 'throttle-spend',
  'operations|drift.detected': 'investigate-drift',
  'knowledge|task.terminal': 'capture-lessons',
  'knowledge|node.completed': 'candidate-for-docs',
  'requirements|task.terminal': 'record-scope-outcome',
  'requirements|governance.verdict': 'track-scope-change',
  '*': 'review-event'
})

/** 意图优先级：事件严重度映射（high→P1 需尽快、medium→P2、low→P3 可批量）。 */
export const INTENT_PRIORITY = Object.freeze({ high: 'P1', medium: 'P2', low: 'P3' })

/**
 * 待办动作的中文业务措辞（**单一词汇表**）：CLI / 工具 / 控制台 / 会话面板共用，
 * 避免同一动作在四处各写一份文案。控制台英文化另在页面 I18N 中维护（`org.act.*`），
 * 由测试断言两者键集一致（防止新增动作只在引擎侧出现、界面显示英文 id）。
 */
export const INTENT_ACTION_LABELS = Object.freeze({
  'confirm-veto-scope': '确认冻结范围是否足够',
  'assess-exploit-risk': '评估被利用风险',
  'halt-until-authorized': '暂停并等授权',
  'confirm-compliance-scope': '确认合规影响面',
  'recheck-disclosure': '复查披露要求',
  'record-compliance-evidence': '归档合规证据',
  'verify-evidence': '核验验证证据',
  'open-regression-case': '开回归用例',
  'root-cause-fix-plan': '定位根因并给修复方案',
  'rework-required': '安排返工',
  'hold-release': '暂停发布',
  'resume-rollout': '恢复发布',
  'triage-incident': '故障分级处置',
  'throttle-spend': '收紧开支',
  'investigate-drift': '排查漂移',
  'capture-lessons': '沉淀经验',
  'candidate-for-docs': '候选入文档',
  'record-scope-outcome': '记录范围结果',
  'track-scope-change': '跟踪范围变更',
  'review-event': '评估该事件影响',
  'approve:veto': '批准否决（冻结节点与下游）',
  'approve:lift': '批准解除否决',
  'approve:authority': '批准授权档提升',
  'approve:mode': '批准启用部门治理模式'
})

/** 事件类别的中文措辞（面板/账本展示用；未知类别回退原始枚举）。 */
export const INTENT_EVENT_LABELS = Object.freeze({
  'node.completed': '节点完成',
  'node.failed': '节点失败',
  'governance.verdict': '治理裁决',
  'governance.veto': '否决',
  'governance.lift': '解除否决',
  'authority.changed': '授权变更',
  'probe.assigned': '归属变更',
  'task.terminal': '任务终态',
  'budget.exhausted': '预算用尽',
  'drift.detected': '发现漂移',
  'intent.declared': '主动上报',
  'approval.requested': '关键操作待批'
})

/** 动作 id → 中文措辞（未知回退原 id：宁可显示 id 也不编造语义）。 */
export function actionLabelOf(action) {
  return INTENT_ACTION_LABELS[String(action ?? '')] ?? String(action ?? '-')
}

/** 事件类别 → 中文措辞（未知回退原枚举）。 */
export function eventLabelOf(kind) {
  return INTENT_EVENT_LABELS[String(kind ?? '')] ?? String(kind ?? '-')
}

/** 待批关键操作的 action 前缀约定（`approve:<op>`）：控制台/面板据此分流"批准"按钮。 */
export const APPROVAL_ACTION_PREFIX = 'approve:'

/** 是否待批关键操作（fail-closed：须人工批准后才执行）。 */
export function isApprovalIntent(intent) {
  return String(intent?.action ?? '').startsWith(APPROVAL_ACTION_PREFIX)
}

/** 订阅：探针显式 `subscribe` 优先，否则内置默认表（自定义探针默认空——它自己声明关心什么）。 */
export function subscriptionOf(probe) {
  if (Array.isArray(probe?.subscribe) && probe.subscribe.length > 0) return probe.subscribe.map(String)
  return [...(DEFAULT_SUBSCRIPTIONS[probe?.id] ?? [])]
}

/** 该探针在该事件下应做的动作（真值表 → 通配回退）。 */
export function actionOf(probeId, eventKind) {
  return INTENT_ACTIONS[`${probeId}|${eventKind}`] ?? INTENT_ACTIONS['*']
}

/** 事件严重度（未知类别按 low）。 */
export function severityOf(eventKind) {
  return EVENT_SEVERITY[eventKind] ?? 'low'
}

/** 归一化事件（补齐稳定字段；缺 id 时生成）——保证订阅匹配与账本字段一致。 */
export function normalizeEvent(kind, payload = {}) {
  const at = payload.at ?? new Date().toISOString()
  return {
    id: payload.id ?? newId('evt'),
    kind: String(kind),
    at,
    taskId: payload.taskId ?? null,
    nodeId: payload.nodeId ?? null,
    probeId: payload.probeId ?? null,
    verdict: payload.verdict ?? null,
    severity: payload.severity ?? severityOf(kind),
    detail: payload.detail != null ? String(payload.detail).slice(0, 300) : null,
    // 事件只带"判定所需的最小事实"，不带原始产出（避免账本/面板膨胀）
    facts: payload.facts && typeof payload.facts === 'object' ? payload.facts : null
  }
}

/**
 * 订阅者解析：谁关心这个事件。
 * 匹配规则（确定性）：① 显式声明订阅该类别；② 事件带 probeId 时该探针优先（同一部门内的事先给自己）；
 * ③ 其余按探针声明序输出（稳定序，便于测试与审计）。
 * @param {object} event 归一化事件
 * @param {Array<object>} catalog 探针目录
 * @returns {Array<{probeId:string, probeName:string, action:string, priority:string}>}
 */
export function subscribersOf(event, catalog = []) {
  const kind = String(event?.kind ?? '')
  const out = []
  for (const probe of catalog) {
    if (probe?.status !== 'active') continue
    const subs = subscriptionOf(probe)
    if (!subs.includes(kind)) continue
    // 事件自带探针时：该探针排在最前（其余订阅者仍保留——跨部门协同，不是互斥）
    out.push({ probeId: probe.id, probeName: probe.name, action: actionOf(probe.id, kind), priority: INTENT_PRIORITY[severityOf(kind)] })
  }
  const own = String(event?.probeId ?? '')
  if (own) out.sort((a, b) => (a.probeId === own ? -1 : 0) - (b.probeId === own ? -1 : 0))
  return out
}

/**
 * 由「事件 × 订阅探针」派生意图（无模型调用）：`{id, kind:'intent', ...}`。
 * 意图 = 待办契约（谁、对哪个任务/节点、做什么、为什么、什么优先级），供主模型/人工认领。
 */
export function intentFrom(event, subscriber, cfg = {}) {
  const auto = cfg.eventIntentAuto !== false
  return {
    id: newId('int'),
    kind: 'intent',
    status: 'open',
    eventId: event?.id ?? null,
    eventKind: String(event?.kind ?? ''),
    taskId: event?.taskId ?? null,
    nodeId: event?.nodeId ?? null,
    probeId: subscriber?.probeId ?? null,
    probeName: subscriber?.probeName ?? null,
    action: subscriber?.action ?? 'review-event',
    priority: subscriber?.priority ?? 'P3',
    severity: severityOf(event?.kind),
    reason: event?.detail ?? null,
    facts: event?.facts ?? null,
    auto,
    createdAt: new Date().toISOString()
  }
}

/**
 * 去重：同 (probeId, action, taskId, nodeId) 在窗口内已有未结意图 → 不再新建（返回已存在那条）。
 * 目的：一次事故会连发多个事件（裁决/冻结/降级），不得把同一件事变成多条待办。
 * @param {Array<object>} open 未结意图
 * @param {object} candidate 候选意图
 * @param {number} windowMs 去重窗口（缺省 10 分钟）
 * @returns {object|null} 命中的已存在意图（无 → null）
 */
export function dedupeIntents(open = [], candidate, windowMs = 10 * 60 * 1000) {
  const parsedNow = Date.parse(candidate?.createdAt ?? new Date().toISOString())
  const now = Number.isFinite(parsedNow) ? parsedNow : Date.now()
  for (const it of open) {
    if (it.status !== 'open') continue
    if (String(it.probeId ?? '') !== String(candidate?.probeId ?? '')) continue
    if (String(it.action ?? '') !== String(candidate?.action ?? '')) continue
    if (String(it.taskId ?? '') !== String(candidate?.taskId ?? '')) continue
    if (String(it.nodeId ?? '') !== String(candidate?.nodeId ?? '')) continue
    const t = Date.parse(it.createdAt ?? '')
    // 已有意图时间损坏（缺失/非法）→ 无法证明已过窗口，保守视为仍在窗口内（避免重复建单）
    if (!Number.isFinite(t) || now - t <= windowMs) return it
  }
  return null
}

/** 意图排序：优先级（P1>P2>P3）→ 创建时间（旧者先）。稳定、可测。 */
export function sortIntents(list = []) {
  const rank = { P1: 0, P2: 1, P3: 2 }
  return [...list].sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || String(a.createdAt).localeCompare(String(b.createdAt)))
}

/** 意图面板投影（无原始 JSON）：每行一句话，供控制台/工具/会话面板直接渲染。 */
export function intentView(intent) {
  const who = intent.probeName || intent.probeId || '未归属'
  const where = [intent.taskId, intent.nodeId].filter(Boolean).join(' / ')
  const label = actionLabelOf(intent.action)
  return {
    id: intent.id,
    priority: intent.priority,
    status: intent.status,
    // 面向人的一句话（动作/事件均为中文措辞）；原始 id 另附字段供机器分支判断
    line: `${who} · ${label}${where ? ` · ${where}` : ''}${intent.reason ? ` — ${String(intent.reason).slice(0, 80)}` : ''}`,
    action: intent.action ?? null,
    actionLabel: label,
    needsApproval: isApprovalIntent(intent),
    probeId: intent.probeId ?? null,
    probeName: intent.probeName ?? null,
    taskId: intent.taskId ?? null,
    nodeId: intent.nodeId ?? null,
    reason: intent.reason ?? null,
    eventKind: intent.eventKind,
    eventLabel: eventLabelOf(intent.eventKind),
    createdAt: intent.createdAt
  }
}

/** 订阅总览（面板/工具展示：每个探针关心什么、会派生什么动作）。 */
export function subscriptionMatrix(catalog = []) {
  return (catalog ?? []).map((probe) => ({
    probeId: probe.id,
    probeName: probe.name,
    status: probe.status,
    kinds: subscriptionOf(probe),
    actions: subscriptionOf(probe).map((k) => ({ eventKind: k, action: actionOf(probe.id, k) }))
  }))
}
