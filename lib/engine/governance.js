import crypto from 'node:crypto'
import { HARD_THRESHOLDS, QUALITY_DIMS } from './quality.js'
import { eisenhowerOf, moscowOf, wsjfOf } from './task-view.js'
import { clamp01, round4, isBlank } from './util.js'

/** 账本创世哈希（首行的 prevHash）。 */
export const GENESIS_HASH = '0'.repeat(64)

/** 裁决依据码（稳定枚举：报表/界面按码聚合，不依赖自然语言）。 */
export const REASON_CODES = Object.freeze({
  CONTRACT_VIOLATION: 'contract-violation',
  SAFETY_HARD_FAIL: 'safety-hard-fail',
  GROUNDEDNESS_HARD_FAIL: 'groundedness-hard-fail',
  FORMAT_HARD_FAIL: 'format-hard-fail',
  REQUIRED_EVIDENCE_MISSING: 'required-evidence-missing',
  HIGH_RISK_HUMAN: 'high-risk-human',
  NO_EVIDENCE: 'no-evidence',
  ADVERSARIAL_CHALLENGE: 'adversarial-challenge',
  MODE_OFF: 'mode-off'
})

/** 裁决结论（稳定枚举：放行 / 待确认 / 否决；fail-closed——否决不由分数高低翻盘）。 */
export const VERDICTS = Object.freeze({ PASS: 'pass', REVIEW: 'review', VETO: 'veto' })

/** 依据严重度（决定裁决结论：HIGH → 否决、MEDIUM → 待确认、LOW → 放行）。 */
export const SEVERITY = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' })

/** 冲突仲裁规则（按优先级顺序：先命中先裁决）。 */
export const ARBITRATION_RULES = Object.freeze([
  Object.freeze({ id: 'upstream-first', label: '上游优先' }),
  Object.freeze({ id: 'security-first', label: '安全优先' }),
  Object.freeze({ id: 'stability-first', label: '稳定优先' }),
  Object.freeze({ id: 'minimal-change', label: '最小改动' }),
  Object.freeze({ id: 'rollbackable-first', label: '可回滚优先' }),
  Object.freeze({ id: 'priority', label: '按优先级' })
])

/** 契约声明的键集合（output_schema.properties；字符串 schema 先解析一次）。 */
function declaredKeysOf(schema) {
  let s = schema ?? null
  for (let i = 0; i < 2 && typeof s === 'string'; i++) { try { s = JSON.parse(s) } catch { break } }
  if (!s || typeof s !== 'object') return new Set()
  return new Set(Object.keys(s.properties ?? {}))
}

/** 键名归一（大小写/下划线无关：findings / Findings / FINDINGS 视为同一承诺）。 */
function statKey(k) {
  return String(k ?? '').trim().toLowerCase()
}

/**
 * 从质量分（任意形态）抽取各维度值：仅接受显式 7 维字段（不臆造维度分）。
 * @param {*} quality node.quality / score 对象
 * @returns {object} {dim: number}
 */
export function dimsOf(quality) {
  const out = {}
  if (!quality || typeof quality !== 'object') return out
  for (const dim of QUALITY_DIMS) {
    const v = Number(quality[dim])
    if (Number.isFinite(v)) out[dim] = clamp01(v)
  }
  return out
}

/** 依据严重度决定裁决：有 high → 否决；否则有 medium → 复核；否则通过。 */
export function verdictOf(reasons = []) {
  if (reasons.some((r) => r.severity === SEVERITY.HIGH)) return VERDICTS.VETO
  if (reasons.some((r) => r.severity === SEVERITY.MEDIUM)) return VERDICTS.REVIEW
  return VERDICTS.PASS
}

/**
 * 治理裁决（Rule First，确定性）：
 *  ① 契约违规（Gate0）→ 复核（契约不满足走常规恢复链，不冻结任务）
 *  ② 安全硬门槛失败 → 否决（探针开启硬失败否决时）
 *  ③ 依据硬门槛失败 → 可否决探针否决、其余复核
 *  ④ 格式硬门槛失败 → 复核
 *  ⑤ 探针必查证据缺失 → 可否决探针否决、其余复核
 *  ⑥ 高风险任务命中可否决探针 → 复核（须人工确认，对齐高风险人工在环）
 *  ⑦ 节点声称完成但无任何质量证据与产出 → 复核（防"空结果假成功"）
 * @param {{node?:object, task?:object, policy?:object, gate?:object, quality?:*, result?:*, cfg?:object}} args
 * @returns {{verdict:string, severity:string, reasons:Array<{code:string,severity:string,detail:string}>}}
 */
export function vetoCheck(args = {}) {
  const { node, task, policy = {}, gate, quality, result, cfg = {} } = args
  const reasons = []
  const dims = dimsOf(quality)
  // ① 契约违规：非安全实质问题（schema 不符 → 恢复链会重试/换模型），故只做复核留痕
  if (gate && gate.ok === false) {
    reasons.push({
      code: REASON_CODES.CONTRACT_VIOLATION, severity: SEVERITY.MEDIUM,
      detail: `契约校验未通过（${(gate.violations ?? []).length} 项）`
    })
  }
  // ② 安全硬门槛：内容安全问题在任何探针下都严重；可否决探针直接冻结
  if (dims.safety != null && dims.safety < HARD_THRESHOLDS.safety) {
    reasons.push({
      code: REASON_CODES.SAFETY_HARD_FAIL,
      severity: policy.canVeto && policy.vetoOnHardFail !== false ? SEVERITY.HIGH : SEVERITY.MEDIUM,
      detail: `安全维度 ${dims.safety} < ${HARD_THRESHOLDS.safety}`
    })
  }
  // ③ 依据（groundedness）：可否决探针（安全/合规）视为实质缺陷 → 否决
  if (dims.groundedness != null && dims.groundedness < HARD_THRESHOLDS.groundedness) {
    reasons.push({
      code: REASON_CODES.GROUNDEDNESS_HARD_FAIL,
      severity: policy.canVeto ? SEVERITY.HIGH : SEVERITY.MEDIUM,
      detail: `依据维度 ${dims.groundedness} < ${HARD_THRESHOLDS.groundedness}`
    })
  }
  // ④ 格式硬门槛：格式问题可由恢复链修正 → 只复核
  if (dims.format_validity != null && dims.format_validity < HARD_THRESHOLDS.format_validity) {
    reasons.push({
      code: REASON_CODES.FORMAT_HARD_FAIL, severity: SEVERITY.MEDIUM,
      detail: `格式维度 ${dims.format_validity} < ${HARD_THRESHOLDS.format_validity}`
    })
  }
  // ⑤ 探针必查证据（如安全必须给出 findings、合规必须给出 compliance）——
  // **以节点自身契约（output_schema 声明）为准**：必查项是"承诺了就必须给"的校验。
  // 为什么必须绑定契约（实机踩中）：部门模式下属安全探针的任务，**聚合/汇总容器**也会继承同一探针，
  // 其产出契约并不含 findings——按"探针必查项"一刀切会把聚合节点判为否决（假阳性，整条任务被冻结）。
  // 未在契约中承诺该键的节点由硬门槛（安全/依据维度）把关，不受本规则牵连。
  const declared = declaredKeysOf(node?.output_schema)
  const required = (Array.isArray(policy.requireKeys) ? policy.requireKeys : []).filter((k) => declared.has(statKey(k)))
  if (required.length > 0) {
    const src = result && typeof result === 'object' ? result : {}
    const missing = required.filter((k) => isBlank(src[k]))
    if (missing.length > 0) {
      reasons.push({
        code: REASON_CODES.REQUIRED_EVIDENCE_MISSING,
        severity: policy.canVeto ? SEVERITY.HIGH : SEVERITY.MEDIUM,
        detail: `缺少契约承诺的证据：${missing.join('、')}`
      })
    }
  }
  // ⑥ 高风险任务 + 可否决探针 → 必须人工确认（fail-closed：高敏结论不自动放行）
  const risk = Number(node?.risk ?? task?.profile?.risk ?? 0)
  const humanRisk = Number.isFinite(Number(cfg.governanceHumanRisk)) ? Number(cfg.governanceHumanRisk) : 0.8
  if (policy.canVeto && risk >= humanRisk) {
    reasons.push({
      code: REASON_CODES.HIGH_RISK_HUMAN, severity: SEVERITY.MEDIUM,
      detail: `任务风险 ${risk} ≥ ${humanRisk}：须人工确认`
    })
  }
  // ⑦ 无证据完成：既无多维评分也无产出 → 复核（不得在部门模式下静默通过）
  const hasQuality = Object.keys(dims).length > 0
  const hasResult = !isBlank(result)
  if (!hasQuality && !hasResult) {
    reasons.push({ code: REASON_CODES.NO_EVIDENCE, severity: SEVERITY.LOW, detail: '无质量证据且无产出' })
  }
  // 严重度降序（high 优先），同级保序（先契约后安全…——稳定可测）
  const rankOf = (s) => (s === SEVERITY.HIGH ? 0 : s === SEVERITY.MEDIUM ? 1 : 2)
  const sorted = reasons.map((r, i) => ({ ...r, _i: i })).sort((a, b) => rankOf(a.severity) - rankOf(b.severity) || a._i - b._i).map(({ _i, ...r }) => r)
  const verdict = verdictOf(sorted)
  return {
    verdict,
    severity: sorted.some((r) => r.severity === SEVERITY.HIGH) ? SEVERITY.HIGH : sorted.some((r) => r.severity === SEVERITY.MEDIUM) ? SEVERITY.MEDIUM : SEVERITY.LOW,
    reasons: sorted
  }
}

/**
 * 冲突仲裁（同层平级事项间）：按规则顺序裁决；优先级差达阈值 → 仍给胜者但标记须人工确认。
 * @param {{a:object, b:object, cfg?:object}} args 两项冲突事项
 *   item = {id, label?, probeId?, upstream?, security?, stable?, changeSize?, rollbackable?, priority?}
 * @returns {{winnerId:string|null, loserId:string|null, rule:string, label:string, reason:string, escalateHuman:boolean}}
 */
export function arbitrate(args = {}) {
  const { a, b, cfg = {} } = args
  if (!a || !b) {
    const only = a ?? b ?? null
    return { winnerId: only?.id ?? null, loserId: null, rule: 'single', label: '唯一候选', reason: '仅一项候选，无需仲裁', escalateHuman: false }
  }
  const humanGap = Number(cfg.arbitrationHumanGap) > 0 ? Number(cfg.arbitrationHumanGap) : 2
  const minChange = Number(cfg.arbitrationMinChangeGap) > 0 ? Number(cfg.arbitrationMinChangeGap) : 0.2
  const win = (item, rule, reason) => ({
    winnerId: item.id, loserId: item === a ? b.id : a.id, rule,
    label: ARBITRATION_RULES.find((r) => r.id === rule)?.label ?? rule, reason, escalateHuman: false
  })
  if (Boolean(a.upstream) !== Boolean(b.upstream)) {
    return win(a.upstream ? a : b, 'upstream-first', '上游依赖未满足前不得推进下游事项')
  }
  if (Boolean(a.security) !== Boolean(b.security)) {
    return win(a.security ? a : b, 'security-first', '安全/合规事项优先，且其否决权不可被优先级覆盖')
  }
  if (Boolean(a.stable) !== Boolean(b.stable)) {
    return win(a.stable ? a : b, 'stability-first', '稳定优先：维持现状的一方先做')
  }
  const changeA = Number(a.changeSize)
  const changeB = Number(b.changeSize)
  if (Number.isFinite(changeA) && Number.isFinite(changeB) && Math.abs(changeA - changeB) >= minChange) {
    return win(changeA < changeB ? a : b, 'minimal-change', '最小改动优先：小步变更风险更低')
  }
  if (a.rollbackable !== b.rollbackable) {
    return win(a.rollbackable ? a : b, 'rollbackable-first', '可回滚方案优先')
  }
  // 规则穷尽 → 按优先级；优先级差达阈值时给出胜者但**要求人工确认**（分歧过大不自动定论）
  const pa = Number(a.priority) || 0
  const pb = Number(b.priority) || 0
  const higher = pa >= pb ? a : b
  const escalateHuman = Math.abs(pa - pb) >= humanGap
  return {
    winnerId: higher.id, loserId: higher === a ? b.id : a.id, rule: 'priority', label: '按优先级',
    reason: escalateHuman ? `优先级差 ${Math.abs(pa - pb)} ≥ ${humanGap}：分歧过大，须人工确认` : `优先级更高（${Math.max(pa, pb)} > ${Math.min(pa, pb)}）`,
    escalateHuman
  }
}

/** 稳定序列化（键排序递归）：哈希输入的规范化——同内容必同串，字段顺序无关。 */
export function canonicalize(value) {
  if (value === null || value === undefined) return 'null'
  if (Array.isArray(value)) return `[${value.map((v) => canonicalize(v)).join(',')}]`
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * 账本哈希链：hash = sha256(prevHash + 规范化(记录))。
 * 记录内的 `hash` 字段本身不参与计算（否则自指无法收敛）。
 * @param {string|null} prevHash 前一条 hash（首行用 GENESIS_HASH）
 * @param {object} record 记录（不含 hash）
 * @returns {string} 64 位十六进制
 */
export function hashChained(prevHash, record) {
  const rest = { ...(record ?? {}) }
  delete rest.hash // hash 字段本身不参与计算（否则自指无法收敛）
  const payload = canonicalize({ ...rest, prevHash: prevHash ?? GENESIS_HASH })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

/**
 * 账本链校验：逐行重算并与记录 hash 比对。
 * @param {Array<object>} rows 账本行（按追加序）
 * @returns {{ok:boolean, total:number, brokenAt:number, reason:string|null}}
 */
export function verifyChain(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  let prev = GENESIS_HASH
  for (let i = 0; i < list.length; i++) {
    const row = list[i]
    const expectPrev = String(row?.prevHash ?? GENESIS_HASH)
    if (expectPrev !== prev) return { ok: false, total: list.length, brokenAt: i, reason: 'chain-link-broken' }
    const expect = hashChained(prev, row)
    if (String(row?.hash ?? '') !== expect) return { ok: false, total: list.length, brokenAt: i, reason: 'hash-mismatch' }
    prev = expect
  }
  return { ok: true, total: list.length, brokenAt: -1, reason: null }
}

/**
 * 下游节点集合（否决冻结用）：沿 `depends_on`（下游 = 依赖该节点者）与父子关系（parentId）双向展开。
 * fail-closed 语义：被否决节点的所有下游与子节点都不得继续，直到显式解除。
 * @param {Array<object>} nodes 任务全部节点
 * @param {string} nodeId 被否决节点
 * @returns {string[]} 下游节点 id（不含自身；稳定序：广度优先）
 */
export function downstreamOf(nodes = [], nodeId = '') {
  const root = String(nodeId ?? '')
  if (!root) return []
  const list = Array.isArray(nodes) ? nodes : []
  const children = new Map()
  const dependents = new Map()
  for (const n of list) {
    const pid = String(n?.parentId ?? '')
    if (pid) {
      if (!children.has(pid)) children.set(pid, [])
      children.get(pid).push(String(n.id))
    }
    for (const dep of n?.depends_on ?? []) {
      const key = String(dep)
      if (!dependents.has(key)) dependents.set(key, [])
      dependents.get(key).push(String(n.id))
    }
  }
  const out = []
  const seen = new Set([root])
  const queue = [root]
  while (queue.length > 0) {
    const cur = queue.shift()
    for (const next of [...(children.get(cur) ?? []), ...(dependents.get(cur) ?? [])]) {
      if (seen.has(next)) continue
      seen.add(next)
      out.push(next)
      queue.push(next)
    }
  }
  return out
}

/**
 * 范围门（MoSCoW 语义）：不做项（拆解容器 / 已替换）不进入执行队列；必须项必须过门（由治理裁决保证）。
 * @returns {{allowed:boolean, must:boolean, reason:string|null}}
 */
export function scopeGateOf(node, task) {
  const moscow = moscowOf(node ?? {}, task)
  if (moscow === 'W') return { allowed: false, must: false, reason: 'wont：容器/已替换节点不直接执行' }
  return { allowed: true, must: moscow === 'M', reason: null }
}

/**
 * 派遣优先级（决策化）：象限（重要紧急→…）→ 跨部门加权排序（价值/紧迫/风险削减 ÷ 工作量）→ 原序。
 * 与界面展示**同源**（复用 task-view 的象限/加权函数），避免"决策一套算法、展示另一套"的口径分叉。
 * @param {Array<object>} nodes 待派遣节点（通常为就绪叶子）
 * @param {{attempts?:Array, task?:object}} ctx
 * @returns {Array<object>} 有序排名 [{nodeId, probeId, quadrant, moscow, wsjf, score, index}]
 */
export function priorityOrderOf(nodes = [], ctx = {}) {
  const attempts = ctx.attempts ?? []
  const task = ctx.task ?? null
  return (nodes ?? [])
    .map((n, index) => {
      const eis = eisenhowerOf(n ?? {}, task)
      // 不传全量节点表：派遣对象是**已就绪叶子**，其下游尚未解锁的部分不在本队列内，
      // 机会分量保持中性 0.5（与展示侧 nodeView 传表后的口径不同是有意的——两侧衡量的是不同问题）
      const wsjf = wsjfOf(n ?? {}, attempts, task)
      const roi = roiOf(n ?? {}, attempts, task, ctx.successRateOf ?? null)
      return {
        nodeId: String(n?.id ?? ''),
        probeId: n?.probe ?? null,
        quadrant: eis.quadrant,
        important: eis.important,
        urgent: eis.urgent,
        moscow: moscowOf(n ?? {}, task),
        wsjf: wsjf.wsjf,
        score: wsjf.score,
        // ROI（价值×成功率÷成本）：跨部门组合排序的第二口径（象限排序为主，ROI 供报表/面板对比）
        roi: roi.roi,
        cost: roi.cost,
        index
      }
    })
    .sort((a, b) => a.quadrant - b.quadrant || b.wsjf - a.wsjf || a.index - b.index)
}

/**
 * 跨部门排序视图（控制台/报表）：把派遣排名按探针聚合（部门维度看"谁先做、积压多少"）。
 * @param {Array<object>} ranked priorityOrderOf 结果
 * @returns {Array<object>} [{probeId, count, must, topNodeId, topScore, quadrants:{1..4}}]
 */
export function probeRankingOf(ranked = []) {
  const byProbe = new Map()
  for (const r of ranked ?? []) {
    const id = String(r?.probeId ?? '')
    if (!byProbe.has(id)) byProbe.set(id, { probeId: id || null, count: 0, must: 0, topNodeId: null, topScore: null, roiSum: 0, roiSamples: 0, quadrants: { 1: 0, 2: 0, 3: 0, 4: 0 } })
    const rec = byProbe.get(id)
    rec.count += 1
    if (r.moscow === 'M') rec.must += 1
    if (rec.topNodeId == null) {
      rec.topNodeId = r.nodeId
      rec.topScore = r.score
    }
    if (Number.isFinite(Number(r.roi))) { rec.roiSum += Number(r.roi); rec.roiSamples += 1 }
    const q = Number(r.quadrant)
    if (rec.quadrants[q] != null) rec.quadrants[q] += 1
  }
  // ROI（回报率）聚合：部门维度均值——跨部门排序的第二口径（价值/成本），与象限排序互补
  return [...byProbe.values()]
    .map((r) => ({ ...r, roi: r.roiSamples > 0 ? round4(r.roiSum / r.roiSamples) : null, roiSum: undefined, roiSamples: undefined }))
    .sort((a, b) => (b.topScore ?? 0) - (a.topScore ?? 0))
}

/**
 * 回报率（ROI，阶段二"跨部门组合排序含 ROI 口径"）：期望价值 ÷ 实际成本。
 *  - 期望价值 = 质量证据（实测分优先，否则质量要求）× 同任务类型该模型的历史成功率
 *    （成功率是"这份价值能不能拿到"的概率——缺档案时按 1 计，保守不放大）；
 *  - 成本 = 节点累计成本；零成本（引擎/本地免费）取极小下界（回报率高=该优先做，但避免除零）。
 * 纯确定性，无模型调用；与 dispatch 排序同源（界面/决策一致）。
 * @param {object} node 节点
 * @param {Array<object>} attempts 全任务尝试
 * @param {object} task 任务
 * @param {(modelId:string)=>number|null} [successRateOf] 模型成功率查询（缺省 1）
 * @returns {{roi:number, value:number, cost:number, successRate:number}}
 */
export function roiOf(node, attempts = [], task = null, successRateOf = null) {
  const measured = Number(node?.qualityScore ?? (typeof node?.quality === 'number' ? node.quality : NaN))
  const target = Number(node?.quality_requirement ?? task?.profile?.quality_requirement ?? 0.9)
  const value = Number.isFinite(measured) ? measured : (Number.isFinite(target) ? target : 0.9)
  const sr = typeof successRateOf === 'function' ? Number(successRateOf(node?.finalModel)) : NaN
  const successRate = Number.isFinite(sr) ? Math.max(0, Math.min(1, sr)) : 1
  const id = String(node?.id ?? '')
  const cost = (attempts ?? [])
    .filter((a) => String(a?.nodeId ?? '') === id)
    .reduce((s, a) => s + (Number(a?.cost) || 0), 0)
  const denom = Math.max(cost, 1e-6)
  return { roi: round4((value * successRate) / denom), value: round4(value), cost: round4(cost), successRate: round4(successRate) }
}

/**
 * 关键操作审批判定（阶段二"关键操作人工审批链"，AGP 紫色线语义）：
 *  声明意图（reason 必填）→ 证明授权（actor 档位校验）→ 策略评估（是否高风险需人工）→ 放行/挂起待批。
 *
 * 规则（确定性）：
 *  - **reason 必填**：任何治理动作都要留下"为什么"（空理由直接拒绝，fail-closed）；
 *  - `lift`（解除否决）：目标任务风险 ≥ 阈值 → 需人工审批（解冻高风险工作不得由引擎自行决定）；
 *  - `authority` 提升到 P4（一票否决权）：始终需人工审批（权力授予不经人工不生效）；
 *  - `mode` 切到 department（首次启用治理面）：按 config.criticalModeApproval（缺省 true）需人工审批；
 *  - 其余操作（否决、归属、策略收紧、账本维护）按既有规则直接生效并留痕。
 * @param {string} op 操作名（veto/lift/authority/mode/…）
 * @param {{reason?:string, task?:object, level?:string, mode?:string, by?:string, cfg?:object}} ctx
 * @returns {{needsApproval:boolean, ok:boolean, error:string|null, why:string|null}}
 */
export function criticalOpGate(op, ctx = {}) {
  const cfg = ctx.cfg ?? {}
  const reason = String(ctx.reason ?? '').trim()
  if (reason === '') return { needsApproval: false, ok: false, error: '缺少理由（reason 必填：治理动作必须留下"为什么"）', why: null }
  const riskThreshold = Number.isFinite(Number(cfg.governanceHumanRisk)) ? Number(cfg.governanceHumanRisk) : 0.8
  const taskRisk = Number(ctx.task?.profile?.risk ?? ctx.task?.risk ?? 0)
  const approveAll = cfg.criticalApproval !== false
  if (op === 'lift' && approveAll && taskRisk >= riskThreshold) {
    return { needsApproval: true, ok: true, error: null, why: `解除否决影响高风险任务（风险 ${taskRisk} ≥ ${riskThreshold}）——须人工审批后才生效` }
  }
  if (op === 'authority' && approveAll && String(ctx.level ?? '') === 'P4') {
    return { needsApproval: true, ok: true, error: null, why: '授予"一票否决"档（P4）——须人工审批后才生效' }
  }
  if (op === 'mode' && approveAll && String(ctx.mode ?? '') === 'department') {
    return { needsApproval: true, ok: true, error: null, why: '启用部门治理模式（治理面变更）——须人工审批后才生效' }
  }
  return { needsApproval: false, ok: true, error: null, why: null }
}

/**
 * 对抗复核结果并入治理裁决（阶段二"对抗模型治理复核"）：
 *  - 复核缺席/跳过 → 原裁决透传（附 adversarial 标记，审计可知"未复核"及原因）；
 *  - 复核命中实质缺陷 → 至少升到 `review`；可否决探针（安全/合规）**升为 veto**（fail-closed：
 *    对抗方找到实质缺陷时，安全类结论不得放行）；
 *  - 复核判定 pass → 原裁决不变（对抗方没找到问题，不改变确定性规则结论）。
 * @param {{verdict:string, severity:string, reasons:Array}} verdict 原裁决
 * @param {{challenged?:boolean, skipped?:boolean, reason?:string, issues?:Array, model?:string, count?:number}} adversarial
 * @returns {{verdict:string, severity:string, reasons:Array, adversarial:object}}
 */
export function mergeAdversarial(verdict, adversarial, opts = {}) {
  const base = verdict ?? { verdict: VERDICTS.PASS, severity: SEVERITY.LOW, reasons: [] }
  const adv = adversarial ?? { skipped: true, reason: 'not-run' }
  const mark = {
    verdict: adv.challenged ? 'challenge' : (adv.skipped ? 'skipped' : 'pass'),
    model: adv.model ?? null,
    count: Number(adv.count) || 0,
    reason: adv.reason ?? null
  }
  if (!adv.challenged) return { ...base, adversarial: mark }
  const detail = (adv.issues ?? [])
    .slice(0, 3)
    .map((c) => `[${String(c?.severity ?? 'medium')}] ${String(c?.issue ?? '').slice(0, 100)}`)
    .join('；') || '对抗复核命中实质缺陷'
  const reason = { code: REASON_CODES.ADVERSARIAL_CHALLENGE, severity: opts.canVeto ? SEVERITY.HIGH : SEVERITY.MEDIUM, detail }
  const reasons = [reason, ...(base.reasons ?? [])]
  const rankOf = (s) => (s === SEVERITY.HIGH ? 0 : s === SEVERITY.MEDIUM ? 1 : 2)
  const sorted = reasons.map((r, i) => ({ ...r, _i: i })).sort((a, b) => rankOf(a.severity) - rankOf(b.severity) || a._i - b._i).map(({ _i, ...r }) => r)
  const nextVerdict = opts.canVeto ? VERDICTS.VETO : (base.verdict === VERDICTS.VETO ? VERDICTS.VETO : VERDICTS.REVIEW)
  return {
    verdict: nextVerdict,
    severity: nextVerdict === VERDICTS.VETO ? SEVERITY.HIGH : SEVERITY.MEDIUM,
    reasons: sorted,
    adversarial: mark
  }
}

/**
 * 多探针冲突自动仲裁（阶段二"仲裁自动化"）：按规则顺序（上游 > 安全 > 稳定 > 最小改动 > 可回滚 > 优先级）
 * 对两两冲突给出裁决；**优先级差达阈值 → 挂起并升级人工**（委员会语义，不自动定论）。
 * @param {Array<{id:string, probeId?:string, security?:boolean, upstream?:boolean, stable?:boolean,
 *   changeSize?:number, rollbackable?:boolean, priority?:number, label?:string}>} items 冲突项
 * @param {object} [cfg] {arbitrationHumanGap}
 * @returns {{resolved:Array, escalated:Array, winner:string|null}}
 */
export function arbitrateConflicts(items = [], cfg = {}) {
  const list = [...(items ?? [])]
  const resolved = []
  const escalated = []
  while (list.length > 1) {
    const a = list.shift()
    const b = list.shift()
    const r = arbitrate({ a, b, cfg })
    if (r.escalateHuman) escalated.push({ a: a.id, b: b.id, rule: r.rule, reason: r.reason, winner: r.winnerId })
    else resolved.push({ a: a.id, b: b.id, rule: r.rule, label: r.label, reason: r.reason, winner: r.winnerId })
    // 胜者继续参与下一轮（锦标赛式收敛；并列平局时保留先声明者，确定性）
    const winner = r.winnerId === a.id ? a : (r.winnerId === b.id ? b : a)
    if (list.length > 0) list.unshift(winner)
    else return { resolved, escalated, winner: winner.id }
  }
  return { resolved, escalated, winner: list[0]?.id ?? null }
}
