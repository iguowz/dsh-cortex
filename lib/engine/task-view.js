/**
 * 任务视图派生（纯函数，便于单测）：把 Cortex 任务树/节点的既有字段，确定性推导为
 * 会话「任务界面」所需的展示分类与计时。四套框架均为**零 LLM 调用**的字段映射：
 *  - RASCI（R=执行模型 / A=监督者规划·验收 / S=评判 / C=依赖协作）
 *  - Eisenhower（重要 × 紧急 → 四象限）
 *  - MoSCoW（Must/Should/Could/Won't 优先级）
 *  - WSJF（加权最短作业优先 = (价值+时间紧迫+风险削减+机会)/工作量）
 * 字段缺省一律给合理默认值（不抛错、不产出 NaN），保证前端任意任务形态都能渲染。
 * @module dsh-cortex/task-view
 */

import { scoreScalarOf } from './quality.js'
import { authorityLabel } from './probe.js'

// 评分标量化实现已迁至 quality.js（质量分归属模块，探针健康度与任务视图共用同一折算口径）；
// 此处**再导出**保持既有公开 API（ui-server/测试按 task-view 导入）。
export { scoreScalarOf }

/** 安全数值：非法/缺失回退 default。 */
function num(v, d = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : d
}

/** 安全字符串。 */
function str(v) {
  return v == null ? '' : String(v)
}

/**
 * 失败/人工兜底态集合（紧急度高、必须处理）。 */
const URGENT_STATUS = ['failed', 'running', 'human_review']
/** 必须优先级态集合（MoSCoW 的 M）。 */
const MUST_STATUS = ['failed', 'human_review']
/** 不直接执行（容器/被替换）态集合（MoSCoW 的 W）。 */
const WONT_STATUS = ['replaced', 'decomposed']

/**
 * 节点执行尝试（attempts）中该节点的记录（按时间升序）。
 * @param {object} node 节点
 * @param {Array<object>} attempts 全任务 attempts（按 nodeId 过滤）
 * @returns {Array<object>} 该节点 attempts（时间升序）
 */
function nodeAttempts(node, attempts) {
  const id = String(node.id ?? '')
  return (attempts ?? [])
    .filter((a) => String(a.nodeId ?? '') === id)
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
}

/**
 * RASCI 角色推导：返回该节点的角色集合（展示时映射到具体行为者）。
 *  - A（Accountable 监督者）：planning/aggregate 节点或根节点——主模型规划、汇总、验收
 *  - R（Responsible 执行者）：有 finalModel 或有非 A 执行尝试——执行子模型
 *  - S（Support 支持）：Gate2 评估器 / 多投票 / fix-agent 纠偏尝试——评判方
 *  - C（Consulted 协作）：存在 depends_on 依赖——上游被咨询节点
 * @returns {string[]} ['A','R','S','C'] 的子集
 */
export function rasciOf(node, attempts) {
  const list = nodeAttempts(node, attempts)
  const depth = num(node.depth, 0)
  const out = []
  if (depth === 0 || node.type === 'planning' || node.type === 'aggregate') out.push('A')
  if (node.finalModel || list.some((a) => a.model && a.role !== 'A')) out.push('R')
  // 评判证据：fix-agent 纠偏（stopReason）、Gate2 复评（gate）、多投票（multi/voteIndex≥0 且非执行模型自身）
  if (list.some((a) => a.stopReason === 'fix-agent' || (a.gate && a.gate.gate2) || a.multi === true)) out.push('S')
  if (Array.isArray(node.depends_on) && node.depends_on.length > 0) out.push('C')
  // 去重保序（A/R/S/C 语义序）
  return ['A', 'R', 'S', 'C'].filter((r) => out.includes(r))
}

/**
 * Eisenhower 四象限：重要 × 紧急（两轴独立——风险只影响"紧急"，不影响"重要"，否则高风险的
 * 不重要任务会错误落入"重要紧急"，使 Q3 永不可达）。
 *  - important：质量要求 ≥0.85，或根节点（目标本身），或失败·人工兜底（必须修）
 *  - urgent：失败/运行中/人工兜底态，或风险 ≥0.7
 * 象限 1=重要紧急 / 2=重要不紧急 / 3=不重要紧急 / 4=不重要不紧急。
 * @returns {{urgent:boolean, important:boolean, quadrant:1|2|3|4}}
 */
export function eisenhowerOf(node, task) {
  const qr = num(node.quality_requirement, num(task?.profile?.quality_requirement, 0.9))
  const risk = num(node.risk, num(task?.profile?.risk, 0.5))
  const depth = num(node.depth, 0)
  const status = str(node.status)
  const important = qr >= 0.85 || depth === 0 || MUST_STATUS.includes(status)
  const urgent = URGENT_STATUS.includes(status) || risk >= 0.7
  const quadrant = important ? (urgent ? 1 : 2) : (urgent ? 3 : 4)
  return { urgent, important, quadrant }
}

/**
 * MoSCoW 优先级。
 *  - W（Won't 不直接做）：非根的 planning/aggregate 容器或 replaced/decomposed——容器不直接执行，
 *    与质量要求无关，故**先于 M 判定**（否则拆解后的 planning 容器会因继承 qr≥0.9 被误判为 M）
 *  - M（Must 必须有）：根目标 / 质量要求 ≥0.9 / 失败·人工兜底
 *  - S（Should 应该有）：质量要求 ≥0.8 / 有依赖 / 风险 ≥0.5
 *  - C（Could 可以有）：其余低风险叶子
 * @returns {'M'|'S'|'C'|'W'}
 */
export function moscowOf(node, task) {
  const qr = num(node.quality_requirement, num(task?.profile?.quality_requirement, 0.9))
  const risk = num(node.risk, num(task?.profile?.risk, 0.5))
  const depth = num(node.depth, 0)
  const status = str(node.status)
  if (depth > 0 && (node.type === 'planning' || node.type === 'aggregate' || WONT_STATUS.includes(status))) return 'W'
  if (depth === 0 || qr >= 0.9 || MUST_STATUS.includes(status)) return 'M'
  if (qr >= 0.8 || (Array.isArray(node.depends_on) && node.depends_on.length > 0) || risk >= 0.5) return 'S'
  return 'C'
}

/**
 * 传递下游解锁数（WSJF 机会分量的真实信号）：有多少节点**传递地**依赖该节点。
 * 为什么单独成函数：机会分量原先写死常量，落地成真实信号时需要一个可单测、环安全的纯函数；
 * 用邻接表 + BFS 求传递闭包（visited 去重，即使 depends_on 存在环也不会死循环）。
 * @param {string} nodeId 目标节点 id
 * @param {Array<object>} nodes 同任务全部节点
 * @returns {number} 传递依赖该节点的节点数（不含自身）
 */
export function downstreamCountOf(nodeId, nodes) {
  const id = String(nodeId ?? '')
  if (!id || !Array.isArray(nodes) || nodes.length === 0) return 0
  const dependents = new Map() // 被依赖 id -> 依赖它的节点 id 列表
  for (const n of nodes) {
    if (!n || n.id == null) continue
    for (const dep of (Array.isArray(n.depends_on) ? n.depends_on : [])) {
      const key = String(dep)
      if (!dependents.has(key)) dependents.set(key, [])
      dependents.get(key).push(String(n.id))
    }
  }
  const seen = new Set()
  const stack = [...(dependents.get(id) ?? [])]
  while (stack.length > 0) {
    const next = stack.pop()
    if (next == null || next === id || seen.has(next)) continue
    seen.add(next)
    for (const deeper of (dependents.get(next) ?? [])) stack.push(deeper)
  }
  return seen.size
}

/**
 * WSJF = (价值 + 时间紧迫 + 风险削减 + 机会) / 工作量。
 *  - 价值 = 节点实测质量分（qualityScore）优先，否则质量要求
 *  - 时间紧迫 = 风险（越高越该早做）
 *  - 风险削减 = 风险（早做降低不确定性）
 *  - 机会 = 下游解锁量（真实信号）：无下游依赖 → 0.5（与旧占位值一致，行为兼容），
 *    每多解锁一个下游节点机会分上升，上限 1.0（有界，不压过价值/风险项）。
 *    为什么必须落地：旧实现把机会写成 **常量 0.5**——"关键路径节点"与"孤立叶子"机会分相同，
 *    排序与展示都看不出"做这个能解锁多少后续工作"，属占位实现。改为按 DAG 传递依赖计数。
 *    nodes 未传（旧调用/单测）时恒 0.5，保证向后兼容且不臆造信号。
 *  - 工作量 = 节点累计成本（越便宜越小 → WSJF 越高）；零成本取极小下界防除零
 * 返回 { wsjf(原始可比分数，用于排序), score(0-100 展示，经 wsjf/(wsjf+1) 有界映射) }。
 * @param {Array<object>} [nodes] 同任务全部节点（可选：提供才计算下游解锁量）
 * @returns {{wsjf:number, score:number}}
 */
export function wsjfOf(node, attempts, task, nodes = []) {
  const value = num(node.qualityScore, num(node.quality_requirement, num(task?.profile?.quality_requirement, 0.9)))
  const risk = num(node.risk, num(task?.profile?.risk, 0.5))
  const list = nodeAttempts(node, attempts)
  const cost = list.reduce((s, a) => s + num(a.cost, 0), 0)
  const jobSize = Math.max(cost, 1e-6) // 零成本节点（L0/免费本地模型）取下界防除零
  // 机会分量：下游解锁占比 = 传递依赖该节点的节点数 ÷ 其余节点数（0..1），映射到 [0.5, 1.0]
  const total = Array.isArray(nodes) ? nodes.length : 0
  const peers = Math.max(0, total - 1)
  const downstream = total > 0 ? downstreamCountOf(node?.id, nodes) : 0
  const opportunity = peers > 0 ? 0.5 + 0.5 * Math.min(1, downstream / peers) : 0.5
  const raw = (value + risk + risk + opportunity) / jobSize
  // 展示分：对数归一而非 raw/(raw+1)。为什么改：零成本节点（jobSize 取 1e-6 下界）raw 动辄上千，
  // 旧线性映射让**所有节点都顶到 100**（实机 T0/T0.1 均 100），分数字段失去区分度；
  // log1p 压缩量级后仍保持 [0,100) 有界且严格单调（raw 越大分越高），便宜/昂贵节点都能拉开差距。
  const score = Math.round((100 * Math.log1p(raw)) / (1 + Math.log1p(raw)))
  return { wsjf: raw, score }
}

/**
 * 节点计时：由 attempts 反推（attempts 仅记录 latencyMs 与完成时 createdAt，无显式 startedAt）。
 *  - startedAt ≈ 最早 attempt.createdAt − 该 attempt.latencyMs（执行开始近似）
 *  - finishedAt = 最晚 attempt.createdAt（完成记录时刻）
 *  - 无 attempt：返回点标记（node.createdAt），duration 为 null
 * @returns {{startedAt:string|null, finishedAt:string|null, durationMs:number|null, point:string|null}}
 */
export function nodeTiming(node, attempts) {
  const list = nodeAttempts(node, attempts)
  if (list.length === 0) {
    const p = node.createdAt ?? null
    return { startedAt: null, finishedAt: null, durationMs: null, point: p ? new Date(p).toISOString() : null }
  }
  const first = list[0]
  const last = list[list.length - 1]
  const firstAt = first.createdAt ? Date.parse(first.createdAt) : null
  const lastAt = last.createdAt ? Date.parse(last.createdAt) : null
  const start = Number.isFinite(firstAt) ? firstAt - num(first.latencyMs, 0) : null
  const finish = Number.isFinite(lastAt) ? lastAt : null
  return {
    startedAt: Number.isFinite(start) ? new Date(start).toISOString() : null,
    finishedAt: Number.isFinite(finish) ? new Date(finish).toISOString() : null,
    durationMs: Number.isFinite(start) && Number.isFinite(finish) && finish >= start ? finish - start : null,
    point: null
  }
}

/**
 * 任务级计时：创建时间 → 最近一次 attempt 完成（任务未终态则 finishedAt 为 null）。
 * @returns {{startedAt:string|null, finishedAt:string|null, durationMs:number|null}}
 */
export function taskTiming(task, attempts) {
  const start = task.createdAt ? Date.parse(task.createdAt) : null
  let finish = null
  for (const a of attempts ?? []) {
    const t = a.createdAt ? Date.parse(a.createdAt) : null
    if (Number.isFinite(t) && (finish == null || t > finish)) finish = t
  }
  return {
    startedAt: Number.isFinite(start) ? new Date(start).toISOString() : null,
    finishedAt: Number.isFinite(finish) ? new Date(finish).toISOString() : null,
    durationMs: Number.isFinite(start) && Number.isFinite(finish) && finish >= start ? finish - start : null
  }
}

/** 任务终态判定（复用 overviewPayload 的节点实际映射口径：running + 全叶子终态 → review/failed）。 */
export function displayTaskStatus(task, nodes) {
  if (task.status !== 'running') return task.status
  const leaves = (nodes ?? []).filter((n) => n.type !== 'planning')
  if (leaves.length === 0) return 'running'
  const done = leaves.filter((n) => ['complete', 'accepted'].includes(n.status)).length
  const failed = leaves.filter((n) => str(n.status).startsWith('failed')).length
  if (done + failed === leaves.length) return failed > 0 ? 'failed' : 'review'
  return 'running'
}

/**
 * 输入摘要（"任务背景"素材）：字符串直接截断、对象 JSON 截断；空值/空对象返回 null。
 * 任务界面需展示"任务背景"——输入本身就是最直接的背景，但可能很长，故统一收敛长度。
 * @param {*} input 任务/节点 input
 * @param {number} cut 截断长度
 * @returns {string|null}
 */
export function inputSummary(input, cut = 400) {
  if (input == null) return null
  let s
  if (typeof input === 'string') s = input
  else {
    try { s = JSON.stringify(input) } catch { s = String(input) }
  }
  s = String(s).trim()
  if (s === '' || s === 'null' || s === '{}' || s === '[]') return null
  return s.length > cut ? `${s.slice(0, cut)}…` : s
}

/**
 * 结果摘要：resultValue 优先（字符串截断/对象 JSON 摘要），无值回退产物计数。
 * 仅做摘要与长度收敛，HTML 转义交给前端渲染层。
 * @returns {string|null}
 */
export function resultSummary(node) {
  const v = node.resultValue
  const CUT = 400
  if (v == null) {
    const n = Array.isArray(node.artifacts) ? node.artifacts.length : 0
    return n > 0 ? `产物×${n}` : null
  }
  if (typeof v === 'string') return v.length > CUT ? `${v.slice(0, CUT)}…` : v
  let s
  try { s = JSON.stringify(v) } catch { s = String(v) }
  return s.length > CUT ? `${s.slice(0, CUT)}…` : s
}

/**
 * 产出**可读摘要**（服务端生成，供卡片/看板直接渲染）：把 resultValue 折算为
 * `{pairs:[{k,v}]}`（对象）或 `{text}`（数组/标量/文本），并在服务端截断。
 *
 * 为什么在服务端做：`resultSummary` 为控体积把 JSON 截断（尾部 `…`），前端再 `JSON.parse` 必然失败 →
 * 回落到原样输出截断 JSON 串（实机看板"产出 {"records":[{"id":1,…"）；这里用**完整** resultValue 生成
 * 有界摘要，前端零解析、零 JSON 泄漏。
 * @param {*} value 节点 resultValue
 * @param {{maxPairs?:number, valueCut?:number}} [opts]
 * @returns {{pairs?:Array<{k:string,v:string}>, text?:string, more?:number}|null}
 */
export function resultViewOf(value, opts = {}) {
  const maxPairs = opts.maxPairs ?? 8
  const valueCut = opts.valueCut ?? 120
  const trim = (s, cut) => (s.length > cut ? `${s.slice(0, cut)}…` : s)
  const brief = (v, depth = 0) => {
    if (v == null) return '—'
    if (typeof v === 'string') return trim(v, valueCut)
    if (typeof v === 'number' || typeof v === 'boolean') return String(v)
    if (Array.isArray(v)) {
      if (v.length === 0) return '空'
      const head = v[0] !== null && typeof v[0] === 'object' ? '' : `：${v.slice(0, 4).map((x) => trim(String(x), 20)).join('、')}`
      return `${v.length} 项${head}`
    }
    const ks = Object.keys(v)
    if (ks.length === 0) return '空'
    if (depth >= 1) return `${ks.length} 字段`
    return ks.slice(0, 4).map((k) => `${k} ${brief(v[k], depth + 1)}`).join(' · ')
  }
  if (value == null) return null
  if (typeof value === 'string') {
    const t = value.trim()
    return t === '' ? null : { text: trim(t, valueCut * 4) }
  }
  if (typeof value === 'number' || typeof value === 'boolean') return { text: String(value) }
  if (Array.isArray(value)) {
    return { text: `共 ${value.length} 项${value.length > 0 ? ` · ${brief(value[0])}` : ''}` }
  }
  // 空值键（null/空串/空数组/空对象）在**存在非空键**时略去——"简洁明了"：不展示 "artifacts 空" 这类噪声；
  // 若整份结果都是空值 → 保留键位并展示"空"（诚实反映"确无产出"，不伪装成有内容）
  const isBlank = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0)
    || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)
  let keys = Object.keys(value).filter((k) => k !== '_selfcheck' && k !== 'selfCheck')
  const nonBlank = keys.filter((k) => !isBlank(value[k]))
  if (nonBlank.length > 0) keys = nonBlank
  if (keys.length === 0) return { text: '—' }
  return {
    pairs: keys.slice(0, maxPairs).map((k) => ({ k, v: brief(value[k]) })),
    ...(keys.length > maxPairs ? { more: keys.length - maxPairs } : {})
  }
}

/**
 * 单个节点的完整展示投影（卡片/看板/甘特共用的扁平字段）。
 * @param {object} node 节点
 * @param {Array<object>} attempts 全任务 attempts
 * @param {object} task 所属任务
 * @param {Array<object>} [nodes] 同任务全部节点（用于 WSJF 机会分量：下游解锁量）
 * @returns {object} 节点视图摘要
 */
export function nodeView(node, attempts, task, nodes = []) {
  const rasci = rasciOf(node, attempts)
  const eis = eisenhowerOf(node, task)
  const moscow = moscowOf(node, task)
  const wsjf = wsjfOf(node, attempts, task, nodes)
  const timing = nodeTiming(node, attempts)
  const list = nodeAttempts(node, attempts)
  // 评分与置信度（界面"产出 + 评分 + 置信度"）：
  // 评分 = 节点实测质量分 → 回退最后一次执行的 Gate2 综合分（仍无 → null，由上层按模型基线补"预估"）；
  // 置信度 = 最后一次执行的自检置信度。
  // **必须显式判 null**：`Number.isFinite(Number(null)) === true`（Number(null)=0）——
  // 只判 isFinite 会把"没有 Gate2 结果"误算成 0 分（实测 T0/容器节点被显示成 评分 0.00）。
  const last = list.length > 0 ? list[list.length - 1] : null
  const rawConf = last?.selfCheck?.confidence
  const confidence = rawConf != null && Number.isFinite(Number(rawConf)) ? Number(rawConf) : null
  const rawGateQ = last?.gate?.overall
  const gateScore = rawGateQ != null && Number.isFinite(Number(rawGateQ)) ? Number(rawGateQ) : null
  // 评分**必须标量化**（7 维 dims 对象直接透出会让前端算出 NaN——实机看板"评分 NaN"）
  const score = scoreScalarOf(node.quality) ?? scoreScalarOf(node.qualityScore) ?? gateScore
  // token 消耗（与成本并列的第二口径）：按 attempts 的 usage 汇总
  const tokens = list.reduce((acc, a) => ({
    input: acc.input + num(a?.usage?.input, 0),
    output: acc.output + num(a?.usage?.output, 0),
    cached: acc.cached + num(a?.usage?.cached, 0)
  }), { input: 0, output: 0, cached: 0 })
  return {
    id: node.id,
    path: node.path ?? node.id,
    depth: num(node.depth, 0),
    parentId: node.parentId ?? null,
    type: node.type ?? 'executor',
    goal: str(node.goal),
    taskType: node.taskType ?? 'general',
    capabilities: Array.isArray(node.capabilities) ? node.capabilities : [],
    status: str(node.status),
    model: node.finalModel ?? null,
    quality: node.quality ?? null,
    qualityScore: node.qualityScore ?? null,
    score,
    scoreMeasured: score != null,
    confidence,
    result: resultSummary(node),
    // 可读产出（服务端生成：前端直接渲染，不再自行解析被截断的 JSON 串）
    resultView: resultViewOf(node.resultValue),
    failureType: node.failureType ?? null,
    failureReason: node.failureReason ?? null,
    outputSchema: node.output_schema ?? null,
    dependsOn: Array.isArray(node.depends_on) ? node.depends_on : [],
    // 任务背景素材：节点输入（无则回退任务输入，由前端组装"背景"行）
    inputSummary: inputSummary(node.input) ?? inputSummary(task?.input),
    time: timing,
    cost: list.reduce((s, a) => s + num(a.cost, 0), 0),
    tokens,
    rasci,
    eisenhower: eis,
    moscow,
    wsjf,
    // ── 组织模式（部门）投影：标准模式下这些字段恒为 null/空，界面渲染与既有完全一致 ──
    // 探针归属（部门）、授权档（子Agent 权限边界）、治理裁决（否决/复核）、派遣优先级排名
    probe: node.probe ?? null,
    authority: node.authority ?? null,
    authorityLabel: authorityLabel(node.authority),
    governance: governanceViewOf(node.governance),
    priorityRank: Number.isFinite(Number(node.priorityRank)) ? Number(node.priorityRank) : null
  }
}

/**
 * 右侧会话卡片（官方 Session 悬停卡片）的子任务概要投影。
 * 只输出标题/进度/子任务轻量字段，不携带产出正文与诊断细节；根节点（depth=0 且无 parentId）不计入子任务。
 * 分支：progress.done 仅统计 complete/accepted（与任务验收口径一致）；其余状态保留为子任务行状态，
 * 由界面映射为结构化状态标签，避免把内部状态串直接暴露给用户。
 * @param {object} task 任务记录
 * @param {Array<object>} nodes 同任务全部节点
 * @returns {{id:string|null,status:string,goal:string,createdAt:string|null,progress:{done:number,total:number},nodes:Array<object>}}
 */
export function subtaskSummaryOf(task, nodes) {
  const list = Array.isArray(nodes) ? nodes : []
  const subtasks = list.filter((n) => n != null && (Number(n.depth ?? 0) > 0 || n.parentId != null))
  const done = subtasks.filter((n) => n.status === 'complete' || n.status === 'accepted').length
  return {
    id: task?.id ?? null,
    status: String(task?.status ?? ''),
    goal: String(task?.goal ?? ''),
    createdAt: task?.createdAt ?? null,
    progress: { done, total: subtasks.length },
    nodes: subtasks.map((n) => ({
      id: n.id ?? null,
      path: n.path ?? n.id ?? '',
      depth: Number(n.depth ?? 0),
      parentId: n.parentId ?? null,
      goal: String(n.goal ?? ''),
      status: String(n.status ?? ''),
      type: n.type ?? 'executor',
      model: n.finalModel ?? null
    }))
  }
}

/**
 * 治理裁决投影（界面用）：把账本/节点上的裁决折算为一句可读依据 + 状态标记。
 * 只保留结论与首条依据（账本完整细节在控制台治理面板），避免界面出现原始 JSON 与堆栈式文本。
 * @param {object|null} g node.governance
 * @returns {{verdict:string, label:string, detail:string|null, at:string|null, by:string|null, blocked:boolean}|null}
 */
export function governanceViewOf(g) {
  if (!g || typeof g !== 'object') return null
  const verdict = String(g.verdict ?? '')
  const label = verdict === 'veto' ? '已否决' : verdict === 'review' ? '待人工确认' : verdict === 'pass' ? '已放行' : ''
  const reasons = Array.isArray(g.reasons) ? g.reasons : []
  const first = reasons[0]
  const detail = first ? String(first.detail ?? first.code ?? '') : null
  const more = reasons.length > 1 ? `（另 ${reasons.length - 1} 项）` : ''
  return {
    verdict,
    label: label + (verdict === 'veto' && reasons.length > 1 ? more : ''),
    detail: detail ? detail + (verdict === 'review' ? more : '') : null,
    at: g.at ?? null,
    by: g.by ?? null,
    blocked: verdict === 'veto' || g.blocked === true
  }
}
