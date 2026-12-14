/**
 * 人工介入需求（Human-in-the-loop）：纯函数、零 IO、零模型调用。
 *
 * 「介入请求（interaction）」是引擎对**人**（用户）提出的一个待答问题：引擎按规则确定性地判定
 * "这件事不能由引擎/子代理自行决定"，于是产出一条带**问题 + 选项 + 建议动作**的记录，并要求在
 * 对话里向用户弹出交互（见 service.requireInteraction）。
 *
 * 为什么独立成模块，而不是复用 intent / 账本：
 *  1. 意图（intent）是「事件 × 订阅探针 → 部门待办」，只在部门模式生效；而"需要人回答"跨模式存在
 *     （恢复链判定人工审核、关键操作待批在标准模式同样可能发生）——挂在部门模式开关下会漏。
 *  2. 意图面向**部门**（谁该做什么），介入面向**人**（问什么、可选项是什么、答完该调哪个工具）——
 *     语义不同，展示与交互方式也不同（需要能直接喂给对话侧提问工具）。
 *  3. 纯函数化后可离线断言"该弹窗时必须弹窗、不该弹时零噪声"（场景矩阵零模型调用）。
 *
 * 与既有的关系：
 *  - 触发点仍由 service 在**既有判定处**产生（关键操作门 criticalGate、否决冻结、仲裁升级、
 *    恢复链 HUMAN/ESCALATE、探针预算用尽）——不新增判定逻辑，只把"结果需要人"如实登记并唤起会话；
 *  - 待批关键操作本身仍写 `intents`（`approve:<op>`）——介入记录只携带 `requestId` 指向它，
 *    批准动作仍走 `approveCritical`（审批链与账本语义不变）。
 * @module dsh-cortex/interaction
 */

import { newId } from './store.js'
import { actionLabelOf } from './bus.js'

/** 介入类别（稳定枚举：面板/提示词按类别分流，不依赖自然语言）。 */
export const INTERACTION_KINDS = Object.freeze({
  APPROVAL: 'approval',           // 关键操作待批（否决解除 / 决策档授权 / 治理模式启用）
  VETO_CONFIRM: 'veto-confirm',   // 探针否决：解除还是维持冻结（fail-closed，必须有人确认）
  ARBITRATION: 'arbitration',     // 跨部门结论冲突且分歧过大：需人工裁决
  HUMAN_REVIEW: 'human-review',   // 恢复链判定需人工审核（高风险重复失败 / 失败次数超限）
  ESCALATION: 'escalation',       // 恢复链需主模型深挖（纠偏次数用尽）——需 A 介入
  BUDGET: 'budget'                // 探针预算用尽：提额、改派还是中止
})

/**
 * 类别 → 中文措辞（**单一词汇表**）：注入提示词、CLI、工具输出共用。
 * 控制台不再展示人工介入面板（用户口径：问题在对话侧问，不做第二处待办入口），
 * 因此没有第二套词条需要对齐——测试断言的是"提示词按本表显示类别中文名"。
 */
export const INTERACTION_LABELS_ZH = Object.freeze({
  [INTERACTION_KINDS.APPROVAL]: '关键操作待批',
  [INTERACTION_KINDS.VETO_CONFIRM]: '否决待确认',
  [INTERACTION_KINDS.ARBITRATION]: '冲突待裁决',
  [INTERACTION_KINDS.HUMAN_REVIEW]: '需人工审核',
  [INTERACTION_KINDS.ESCALATION]: '需主模型介入',
  [INTERACTION_KINDS.BUDGET]: '部门预算用尽'
})

/** 各类别的默认优先级/严重度：需要人立刻拍板的两类（待批/否决确认）为 P1，其余 P2。 */
export const INTERACTION_DEFAULTS = Object.freeze({
  [INTERACTION_KINDS.APPROVAL]: { priority: 'P1', severity: 'high' },
  [INTERACTION_KINDS.VETO_CONFIRM]: { priority: 'P1', severity: 'high' },
  [INTERACTION_KINDS.ARBITRATION]: { priority: 'P2', severity: 'medium' },
  [INTERACTION_KINDS.HUMAN_REVIEW]: { priority: 'P2', severity: 'high' },
  [INTERACTION_KINDS.ESCALATION]: { priority: 'P2', severity: 'medium' },
  [INTERACTION_KINDS.BUDGET]: { priority: 'P2', severity: 'medium' }
})

/** 各类别的默认选项（调用方可显式覆盖）：id 稳定（机器可分支），label 面向人。 */
export const INTERACTION_OPTIONS = Object.freeze({
  [INTERACTION_KINDS.APPROVAL]: Object.freeze([
    Object.freeze({ id: 'approve', label: '批准并执行' }),
    Object.freeze({ id: 'reject', label: '驳回（维持现状）' })
  ]),
  [INTERACTION_KINDS.VETO_CONFIRM]: Object.freeze([
    Object.freeze({ id: 'lift', label: '解除否决并继续' }),
    Object.freeze({ id: 'keep', label: '维持冻结（返工后重来）' })
  ]),
  [INTERACTION_KINDS.ARBITRATION]: Object.freeze([
    Object.freeze({ id: 'follow-safety', label: '按安全优先裁决' }),
    Object.freeze({ id: 'follow-upstream', label: '按上游优先裁决' }),
    Object.freeze({ id: 'keep-both', label: '各自保留（人工另行定夺）' })
  ]),
  [INTERACTION_KINDS.HUMAN_REVIEW]: Object.freeze([
    Object.freeze({ id: 'fix-and-retry', label: '人工修正后重跑' }),
    Object.freeze({ id: 'decompose', label: '继续拆细再试' }),
    Object.freeze({ id: 'abandon', label: '放弃该节点' })
  ]),
  [INTERACTION_KINDS.ESCALATION]: Object.freeze([
    Object.freeze({ id: 'deep-dive', label: '主模型深挖后重规划' }),
    Object.freeze({ id: 'abandon', label: '放弃该节点' })
  ]),
  [INTERACTION_KINDS.BUDGET]: Object.freeze([
    Object.freeze({ id: 'raise-budget', label: '提高该部门预算' }),
    Object.freeze({ id: 'reassign', label: '改派其它部门/模型' }),
    Object.freeze({ id: 'abort', label: '中止该部门后续节点' })
  ])
})

/** 各类别的建议动作（得到用户答复后，主模型该调用的工具与参数形态）。 */
export const INTERACTION_ACTIONS = Object.freeze({
  [INTERACTION_KINDS.APPROVAL]: 'cortex_probe action:"approve" request_id:"<待批请求 id>"',
  [INTERACTION_KINDS.VETO_CONFIRM]: 'cortex_probe action:"lift"（解除）或 action:"veto"（维持）',
  [INTERACTION_KINDS.ARBITRATION]: '按裁决结果对相关节点执行 cortex_probe action:"veto"/"lift"，或调整验收决策',
  [INTERACTION_KINDS.HUMAN_REVIEW]: '人工修正后用 cortex_recover（或 cortex_execute 重跑）',
  [INTERACTION_KINDS.ESCALATION]: 'cortex_recover 深挖根因后 cortex_decompose 重规划',
  [INTERACTION_KINDS.BUDGET]: 'cortex_probe action:"policy" 调整预算份额，或改派其它部门'
})

/** 介入状态（open → acked/resolved；超时未答可 expired）。 */
export const INTERACTION_STATUS = Object.freeze({
  OPEN: 'open',
  ACKED: 'acked',
  RESOLVED: 'resolved',
  EXPIRED: 'expired'
})

/** 默认提醒窗口：同一条介入在窗口内已提醒过就不再重复唤起会话（防一次事故刷屏/刷成本）。 */
export const DEFAULT_INTERACTION_WINDOW_MS = 10 * 60 * 1000

/** 类别 → 中文措辞（未知回退原 id：宁可显示 id 也不编造语义）。 */
export function interactionLabelOf(kind) {
  return INTERACTION_LABELS_ZH[String(kind ?? '')] ?? String(kind ?? '-')
}

/** 截断辅助：提示词/视图里的自由文本一律截断，避免长诊断把提示撑爆。 */
function clip(value, n = 160) {
  const s = value == null ? '' : String(value)
  return s.length > n ? s.slice(0, n) + '…' : s
}

/**
 * 默认提问文案（按类别给出"人话"问题；调用方可用 payload.question 覆盖）。
 * 原则：问题必须是**可回答的**（带上回答所需的全部事实：谁否决了什么、为什么、代价是什么）。
 */
function defaultQuestion(kind, p) {
  const where = [p.taskId, p.nodeId].filter(Boolean).join(' / ')
  const who = p.probeName || p.probeId || null
  // 待批动作的中文措辞：action 已是 `approve:<op>` 形态（如 approve:lift）；只给 pendingOp（lift）时补前缀——
  // 待办动作词表按 `approve:<op>` 建键，不补前缀会退化成原 id（"是否批准「lift」" 用户看不懂）
  const opLabel = actionLabelOf(
    String(p.action ?? '').startsWith('approve:')
      ? p.action
      : (p.pendingOp ? `approve:${p.pendingOp}` : p.action)
  )
  switch (kind) {
    case INTERACTION_KINDS.APPROVAL: {
      // 动作词表里的待批措辞自带"批准"前缀（如"批准解除否决"）——放进"是否批准「…」"会重复，
      // 去掉前缀后读作"是否批准「解除否决」"（面向人的问题必须读得顺）
      const clean = opLabel.replace(/^批准/, '')
      return `是否批准「${clean}」${where ? `（${where}）` : ''}？${p.detail ? `原因：${clip(p.detail, 120)}` : ''}`
    }
    case INTERACTION_KINDS.VETO_CONFIRM:
      return `${who ? `部门「${who}」` : '治理'}否决了${p.nodeId ? `节点 ${p.nodeId}` : '该产出'}${p.detail ? `（${clip(p.detail, 120)}）` : ''}——解除否决继续，还是维持冻结返工？`
    case INTERACTION_KINDS.ARBITRATION:
      return `跨部门结论冲突${p.detail ? `（${clip(p.detail, 160)}）` : ''}——请裁决以哪一方为准？`
    case INTERACTION_KINDS.HUMAN_REVIEW:
      return `节点 ${p.nodeId ?? '(未指定)'} 需要人工审核${p.detail ? `（${clip(p.detail, 120)}）` : ''}——修正后重跑、继续拆细，还是放弃？`
    case INTERACTION_KINDS.ESCALATION:
      return `节点 ${p.nodeId ?? '(未指定)'} 自动纠偏已用尽${p.detail ? `（${clip(p.detail, 120)}）` : ''}——是否由主模型深挖后重规划？`
    case INTERACTION_KINDS.BUDGET:
      return `${who ? `部门「${who}」` : '探针'}预算已用尽${p.detail ? `（${clip(p.detail, 120)}）` : ''}——提高预算、改派，还是中止？`
    default:
      return `${p.detail ? clip(p.detail, 160) : '需要人工确认'}`
  }
}

/**
 * 构造一条介入记录（不落库、不通知——纯数据）。
 * @param {string} kind INTERACTION_KINDS
 * @param {object} payload {taskId?, nodeId?, probeId?, probeName?, requestId?, question?, detail?,
 *   options?, priority?, severity?, facts?, action?, pendingOp?, sessionId?, source?}
 * @returns {object} 介入记录（含 dedupeKey/raisedAt；id 可显式给定便于测试与幂等重放）
 */
export function interactionOf(kind, payload = {}) {
  const k = String(kind)
  const spec = INTERACTION_DEFAULTS[k] ?? INTERACTION_DEFAULTS[INTERACTION_KINDS.HUMAN_REVIEW]
  const at = payload.at ?? new Date().toISOString()
  const taskId = payload.taskId ?? null
  const nodeId = payload.nodeId ?? null
  const requestId = payload.requestId ?? null
  return {
    id: payload.id ?? newId('itx'),
    kind: k,
    kindLabel: interactionLabelOf(k),
    status: INTERACTION_STATUS.OPEN,
    priority: payload.priority ?? spec.priority,
    severity: payload.severity ?? spec.severity,
    taskId,
    nodeId,
    probeId: payload.probeId ?? null,
    probeName: payload.probeName ?? null,
    // 待批请求 id（指向 intents 中 approve:<op> 那条）——批准动作仍走既有审批链
    requestId,
    question: clip(payload.question ?? defaultQuestion(k, payload), 400),
    detail: payload.detail != null ? clip(payload.detail, 300) : null,
    options: Array.isArray(payload.options) && payload.options.length > 0 ? payload.options : (INTERACTION_OPTIONS[k] ?? []),
    suggestedAction: payload.suggestedAction ?? INTERACTION_ACTIONS[k] ?? null,
    // 去重键：同一件事（同任务/节点/请求/类别）只应有一条未结介入——一次事故会连发多个触发点
    // probeId 必须进键：不同部门对同一节点/请求的同类介入不能合并成一条（后到者详情/facts 会丢失）
    dedupeKey: payload.dedupeKey ?? [k, taskId ?? '-', nodeId ?? '-', requestId ?? '-', payload.probeId ?? '-'].join('|'),
    // 是否需要主动唤起会话（由 service 依"当前是否有主模型在环"决定；记录字段供审计）
    notifyWanted: payload.notify !== false,
    facts: payload.facts && typeof payload.facts === 'object' ? payload.facts : null,
    source: payload.source ?? 'engine',
    sessionId: payload.sessionId ?? null,
    hits: 1,
    raisedAt: at,
    seenAt: at,
    handledBy: null,
    handledAt: null,
    note: null,
    // 通知结果（投递失败如实记录——面板据此区分"已唤起"与"未送达"）
    notified: null
  }
}

/**
 * 去重：同 dedupeKey 已有未结介入 → 不新建（避免一次事故多条待办）。
 * 与 intents 的去重语义一致，但**额外返回是否需要再次提醒**：同一条介入长时间没人答时，
 * 窗口外允许重新唤起会话（否则一次通知失败就永久静默——"需要人"的事不能因为投递失败而消失）。
 * @param {Array<object>} open 未结介入
 * @param {object} candidate 候选介入
 * @param {number} windowMs 重复提醒窗口（缺省 10 分钟）
 * @returns {{existing: object|null, renudge: boolean}}
 */
export function dedupeInteraction(open = [], candidate, windowMs = DEFAULT_INTERACTION_WINDOW_MS) {
  // 候选时间损坏时回退现在（与 bus 去重一致）：否则 now=NaN 让 stale 恒 false，陈旧未结介入永不重新提醒
  const parsedNow = Date.parse(candidate?.raisedAt ?? new Date().toISOString())
  const now = Number.isFinite(parsedNow) ? parsedNow : Date.now()
  for (const row of open) {
    if (row.status !== INTERACTION_STATUS.OPEN) continue
    if (String(row.dedupeKey ?? '') !== String(candidate?.dedupeKey ?? '')) continue
    const seen = Date.parse(row.seenAt ?? row.raisedAt ?? '')
    const stale = !Number.isFinite(seen) || (now - seen > Number(windowMs))
    return { existing: row, renudge: stale }
  }
  return { existing: null, renudge: false }
}

/** 介入排序：优先级（P1>P2>P3）→ 提出时间（旧者先）。稳定、可测。 */
export function sortInteractions(list = []) {
  const rank = { P1: 0, P2: 1, P3: 2 }
  return [...list].sort((a, b) => (rank[a.priority] ?? 3) - (rank[b.priority] ?? 3) || String(a.raisedAt).localeCompare(String(b.raisedAt)))
}

/** 介入状态统计（面板/工具/CLI 用）：未结数（待答）+ 已问过/已处理/已过期，以及未送达告警。 */
export function interactionStats(rows = []) {
  const byKind = {}
  const byPriority = { P1: 0, P2: 0, P3: 0 }
  let open = 0
  let acked = 0
  let resolved = 0
  let expired = 0
  for (const r of rows) {
    if (r.status === INTERACTION_STATUS.OPEN) {
      open += 1
      byPriority[r.priority] = (byPriority[r.priority] ?? 0) + 1
      byKind[r.kind] = (byKind[r.kind] ?? 0) + 1
    } else if (r.status === INTERACTION_STATUS.ACKED) acked += 1
    else if (r.status === INTERACTION_STATUS.RESOLVED) resolved += 1
    else if (r.status === INTERACTION_STATUS.EXPIRED) expired += 1
  }
  return {
    open,
    acked,
    resolved,
    expired,
    total: rows.length,
    byKind,
    byPriority,
    needsUser: open > 0,
    undelivered: rows.filter((r) => r.status === INTERACTION_STATUS.OPEN && r.notified && r.notified.ok === false).length
  }
}

/**
 * 介入面板投影（无原始 JSON）：一行一句人话 + 可选项 + 建议动作，供工具/控制台/会话直接渲染。
 * @param {object} row 介入记录
 * @param {number} [nowMs] 当前时刻（注入便于测试；缺省取系统时钟）
 */
export function interactionView(row, nowMs = Date.now()) {
  const where = [row.taskId, row.nodeId].filter(Boolean).join(' / ')
  const at = Date.parse(row.raisedAt ?? '')
  // 一行描述：问题文案里已含"（任务/节点）"定位时先剥掉，避免"line 与 question 各自重复一遍定位"
  const raw = String(row.question ?? '')
  const q = where && raw.includes(`（${where}）`) ? raw.split(`（${where}）`).join('').replace(/（）/g, '') : raw
  return {
    id: row.id,
    kind: row.kind,
    kindLabel: interactionLabelOf(row.kind),
    status: row.status,
    priority: row.priority,
    severity: row.severity,
    question: row.question,
    detail: row.detail ?? null,
    options: (row.options ?? []).map((o) => ({ id: o.id, label: o.label })),
    suggestedAction: row.suggestedAction ?? null,
    line: `${interactionLabelOf(row.kind)}${where ? ` · ${where}` : ''} — ${clip(q, 120)}`,
    taskId: row.taskId ?? null,
    nodeId: row.nodeId ?? null,
    probeId: row.probeId ?? null,
    probeName: row.probeName ?? null,
    requestId: row.requestId ?? null,
    raisedAt: row.raisedAt,
    ageMs: Number.isFinite(at) ? Math.max(0, nowMs - at) : null,
    hits: row.hits ?? 1,
    handledBy: row.handledBy ?? null,
    handledAt: row.handledAt ?? null,
    // 用户答复（选项 id）：面板/审计可回答"当时人选了什么"
    answer: row.answer ?? null,
    note: row.note ?? null,
    notified: row.notified ?? null
  }
}

/**
 * 生成注入对话的提示词（唤醒会话后由主模型向用户提问）。
 *
 * 为什么由引擎生成而不是让主模型自由发挥：待答问题与选项是**确定性事实**（哪个待批请求、哪些选项、
 * 答完调哪个工具），由引擎一次性给全，主模型只负责"用提问工具问人 + 拿到答复后照做"，
 * 减少模型自行编造选项/漏掉待办的空间。
 * @param {Array<object>} rows 介入记录（未结）
 * @param {{maxItems?:number, reason?:string}} [opts] maxItems 提示词里列出的上限（其余只计数，避免超长）
 * @returns {string} 注入文本（空列表 → 空串，调用方据此跳过注入）
 */
export function interactionPrompt(rows = [], opts = {}) {
  const list = sortInteractions(rows.filter((r) => r.status === INTERACTION_STATUS.OPEN))
  if (list.length === 0) return ''
  const max = Math.max(1, Number(opts.maxItems) || 5)
  const shown = list.slice(0, max)
  const lines = [
    `【Cortex 需人工确认】${list.length} 项待你确认${opts.reason ? `（${opts.reason}）` : ''}：`,
    ...shown.flatMap((r, i) => {
      const v = interactionView(r)
      const where = [v.taskId, v.nodeId].filter(Boolean).join(' / ')
      return [
        `${i + 1}. [${v.priority}] ${v.kindLabel}${where ? `（${where}）` : ''}：${v.question}`,
        v.options.length > 0 ? `   选项：${v.options.map((o) => o.label).join(' / ')}` : '',
        `   编号：${v.id}${v.requestId ? `（待批请求 ${v.requestId}）` : ''}`
      ].filter(Boolean)
    }),
    list.length > shown.length ? `（其余 ${list.length - shown.length} 项见 cortex_probe action:"interactions"）` : '',
    '',
    '请这样处理：',
    '1. 用 ask_user_question 把上面的问题与选项一次问清（合并成一次提问，不要逐条追问，也不要自问自答）。',
    '2. 拿到答复后按对应工具执行：' + (shown[0].suggestedAction ?? 'cortex_probe action:"interactions" 查看建议动作'),
    '3. 处理完用 cortex_probe action:"interaction-resolve" id:"<编号>" note:"用户答复" 关闭该项。',
    '4. 不要替用户决策；用户未答复时保持未结状态。'
  ]
  return lines.filter((l) => l !== '').join('\n')
}
