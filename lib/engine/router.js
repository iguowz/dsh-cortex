/**
 * 动态路由器：候选过滤 → 效用评分 → MQC 升级门槛 → 路由决策。
 * 纯函数、零依赖，模型注册表由外部注入（config/models.yaml 或运行反馈更新）。
 *
 * 效用函数（与需求文档一致）：
 *   Score(m) = wq·Q + ws·S + wr·R − wc·C̅ − wl·L̅ − wf·F
 * 其中 C̅ = cost/maxCost、L̅ = p95/maxP95 为归一化成本与延迟。
 *
 * MQC（边际质量成本）：候选按质量降序、成本升序遍历；只有当
 *   ΔQ/ΔC ≥ mqcThreshold 时才允许升级到更贵模型（STOP-2 的引擎侧依据）。
 * @module dsh-cortex/router
 */

/** 三种路由模式：cost-first（批处理）/ balanced（默认）/ quality-first（高价值任务）。 */
export const ROUTING_MODES = Object.freeze({
  costFirst: Object.freeze({ label: '性价比优先（批处理）', weights: { q: 0.35, s: 0.25, r: 0, c: 0.5, l: 0.25, f: 0.1 } }),
  balanced: Object.freeze({ label: '平衡（默认）', weights: { q: 0.55, s: 0.4, r: 0.15, c: 0.35, l: 0.3, f: 0.1 } }),
  qualityFirst: Object.freeze({ label: '质量优先（高价值）', weights: { q: 0.8, s: 0.55, r: 0.35, c: 0.15, l: 0.2, f: 0.1 } })
})

/** 默认 MQC 门槛：每多花 1 单位成本至少换回 0.1 单位质量，否则不升级。 */
export const DEFAULT_MQC_THRESHOLD = 0.1

/** 风险 ≥ 该值时只允许 L2/L3（强模型 on demand）。 */
export const HIGH_RISK_LOWER_TIER = 'L2'

/** 候选过滤后的候选，携评分中间值（决策可解释性）。 */
function pick(models, node, env) {
  const { mode = 'balanced', mqcThreshold = DEFAULT_MQC_THRESHOLD, degraded = false, multiVote = 1 } = env
  // env.weights 优先（学习链③：已应用的拟合权重）——不变量 ROUTING_MODES 常量与 degraded 硬过滤保持
  const weights = env.weights ?? ROUTING_MODES[mode]?.weights ?? ROUTING_MODES.balanced.weights
  const maxOutputTokens = finitePositive(node.expected_output_tokens, 2000)
  const budgetPerCall = finitePositive(env.budgetPerCall, Infinity)
  const latencyBudgetMs = finitePositive(env.latencyBudgetMs, Infinity)

  /** 候选过滤：能力交集、active 状态、风险/降级/预算/延迟硬约束。 */
  // 能力圈闭为闭包——严格过滤失败时用同一套硬约束做 general 回退
  const need = node.capabilities ?? []
  const hardOk = (model, useNeed) => {
    if (model.status !== 'active') return false
    // 静态能力交集 ∪ 动态能力（(taskType,cap) 分维画像达标——自适应新增能力；仅主 need 匹配，
    // 同任务类型限维；general 回退（useNeed=['general']）不参与，媒体独占不放松语义不动）
    if (useNeed.length > 0 && !model.capabilities?.some((cap) => useNeed.includes(cap))) {
      const dyn = env.dynamicCaps?.get?.(model.id)
      const needTaskType = node.taskType ?? null
      const dynOk = useNeed === need && needTaskType && dyn?.get(needTaskType)
        && useNeed.some((cap) => dyn.get(needTaskType).has(cap))
      if (!dynOk) return false
    }
    // 媒体独占需求 AND 硬筛（图片路由闭环 D1）：need 含 image_analysis/audio_video_analysis 时
    // 模型**必须**完整具备该能力——OR 语义下文本模型可因其名下其他能力蒙混过关（图片任务路由到
    // 文本模型→执行器预检事后拒绝→恢复链兜底）；动态能力同任务类型放行，general 回退不参与
    const exclusive = useNeed.filter((c) => MEDIA_EXCLUSIVE.has(c))
    if (exclusive.length > 0) {
      const staticOk = exclusive.every((c) => (model.capabilities ?? []).includes(c))
      const dynOk = env.dynamicCaps?.get?.(model.id)?.get(node.taskType ?? null)?.has(exclusive[0])
      if (!staticOk && !dynOk) return false
    }
    // 高风险任务：只允许强模型
    if ((node.risk ?? 0) >= HIGH_RISK_FACTOR && tierRank(model.tier) < tierRank(HIGH_RISK_LOWER_TIER)) {
      return false
    }
    // 降级模式：仅 L0/L1（L0 为工具/确定性方案，非模型）
    if (degraded && tierRank(model.tier) > tierRank('L1')) return false
    // 90% 高成本锁（与 degraded 独立判定：剩余≥10% 但使用已≥90% → 禁新 L2/L3；L0/L1/缓存不受影响）
    // —— 此前 budget.js:110 highCostLocked 无调用点（死代码），README「仅允许 L0/L1」防线未生效
    if (env.highCostLocked === true && tierRank(model.tier) > tierRank('L1')) return false
    // 延迟硬约束
    if ((model.latencyP95Ms ?? 0) > latencyBudgetMs) return false
    // 单次预算硬约束（按最大输出估算）
    const est = estimateCost(model, maxOutputTokens, 0, 0)
    if (est > budgetPerCall) return false
    return true
  }
  // 媒体独占能力（视觉/音视频）：候选过滤与 general 回退门禁共用——须先于 hardOk 定义（TDZ）
  const MEDIA_EXCLUSIVE = new Set(['image_analysis', 'audio_video_analysis'])
  let candidates = models.filter((m) => hardOk(m, need))
  let capFallback = false
  // 能力目录外/未声明能力（如模型编造 text_understanding）→ 零候选：媒体独占能力（视觉/音视频）不放松——
  // 文本模型绝不可执行读图/音视频；其余能力回退 general 池（可执行性优先；decision.capFallback 审计）
  if (candidates.length === 0 && need.length > 0 && !need.some((c) => MEDIA_EXCLUSIVE.has(c))) {
    candidates = models.filter((m) => hardOk(m, ['general']))
    capFallback = true
  }

  if (candidates.length === 0) {
    return { decision: { nodeId: node.nodeId, chosen: null, mode, reason: 'no-candidate' }, ranked: [], considered: models.length }
  }

  const maxCost = Math.max(...candidates.map((m) => estimateCost(m, maxOutputTokens, 0, 0)))
  const maxLatency = Math.max(...candidates.map((m) => m.latencyP95Ms ?? 0))

  /** 对单个候选评分（含归一化与各分量，用于决策解释）。 */
  const driftWeight = Number.isFinite(Number(env.driftPenaltyWeight)) ? Number(env.driftPenaltyWeight) : 1
  const scored = candidates.map((model) => {
    const q = predictQuality(model, node, env) // env.domain 参与领域画像回退链
    const success = model.successRate ?? 1
    const riskFit = model.riskFit ?? 1
    // 模型漂移监控（需求 4.12）：评测反馈显示质量/成功率较基线下滑 → 自动降低路由权重
    //（连续惩罚 quality×(1+δ×w)、successRate+δ；δ<0 生效，不拔高、不硬剔除——供重新评测触发）
    const drift = driftOf(model, node.taskType)
    const driftQ = drift?.quality?.delta < 0 ? drift.quality.delta : 0
    const driftS = drift?.successRate < 0 ? drift.successRate : 0
    const qEff = Math.max(0, q * (1 + driftQ * driftWeight))
    const successEff = Math.max(0, success * (1 + driftS * driftWeight))
    const costNorm = maxCost > 0 ? estimateCost(model, maxOutputTokens, 0, 0) / maxCost : 0
    const latencyNorm = maxLatency > 0 ? (model.latencyP95Ms ?? 1) / maxLatency : 0
    const score = weights.q * qEff + weights.s * successEff + weights.r * riskFit - weights.c * costNorm - weights.l * latencyNorm - weights.f * (model.failureRate ?? 0)
    return {
      model: model.id,
      provider: model.provider,
      tier: model.tier,
      quality: round4(q),
      successRate: success,
      riskFit,
      costPerCall: round4(estimateCost(model, maxOutputTokens, 0, 0)),
      latencyP95Ms: model.latencyP95Ms ?? null,
      score: round4(score),
      drift: drift, // 漂移快照（评分明细/审计）
      parts: { q: round4(weights.q * qEff), s: round4(weights.s * successEff), r: round4(weights.r * riskFit), c: round4(-weights.c * costNorm), l: round4(-weights.l * latencyNorm), f: round4(-weights.f * (model.failureRate ?? 0)) }
    }
  })
  // 评分降序；同分时低成本优先（稳定性）
  scored.sort((a, b) => b.score - a.score || a.costPerCall - b.costPerCall)

  /** MQC 升级门槛：从最便宜候选出发，允许升级仅当边际质量收益达标。 */
  let chosen = scored[0]
  const byTier = [...scored].sort((a, b) => a.costPerCall - b.costPerCall)
  let current = byTier[0]
  for (let i = 1; i < byTier.length; i++) {
    const next = byTier[i]
    const dQ = next.quality - current.quality
    const dC = next.costPerCall - current.costPerCall
    if (dC <= 0 || dQ <= 0) {
      // 更贵且质量不增 → 无需升级；更便宜且质量不降 → 换过去
      if (dC <= 0 && dQ >= 0) current = next
      continue
    }
    if (dQ / dC >= mqcThreshold) current = next
    else break // 边际质量成本不达标 → 后续更贵的更不可能达标（按成本升序）
  }
  chosen = scored.find((s) => s.model === current.model) ?? chosen

  return {
    decision: {
      nodeId: node.nodeId,
      chosen: chosen.model,
      provider: chosen.provider,
      tier: chosen.tier,
      mode,
      multiVote,
      capFallback, // 能力目录外能力回退 general 池（审计：何时发生了降级）
      score: chosen.score,
      quality: chosen.quality,
      costPerCall: chosen.costPerCall,
      reason: mqcReason(chosen, current, mqcThreshold),
      degraded
    },
    ranked: scored,
    considered: models.length
  }
}

/**
 * 从单层画像抽取质量分（扁平 {taskType: 分数} 或 {taskType: {capability: 分数}}；两者兼答）。
 * @param {object} profile 画像层（profiles / domain_profiles[domain] 等）
 * @param {object} node {taskType, capabilities[]}
 * @returns {number|null} 无命中 → null（交上层回退）
 */
export function profileQuality(profile, node) {
  if (!profile || typeof profile !== 'object') return null
  const direct = profile[node.taskType]
  if (typeof direct === 'number') return direct
  if (direct && typeof direct === 'object') {
    const caps = node.capabilities ?? ['general']
    const scores = caps.map((cap) => direct[cap]).filter((v) => typeof v === 'number')
    if (scores.length > 0) return Math.max(...scores)
  }
  return null
}

/**
 * 质量预测：模型 × 任务类型画像 + **领域维度**（需求文档 4.12：模型×版本×任务类型×领域×语言×输入长度×输出类型）。
 * 回退链：domain_profiles[domain]（同领域实测，最准）→ profiles（能力/类型级）→ dims_profile 7 维均值 → 静态 defaultQuality。
 * @param {object} model 注册表条目
 * @param {object} node {taskType, capabilities[], domain?}
 * @param {object} [env] {domain?} 环境级领域（节点未携带时继承任务领域）
 * @returns {number} 预测质量
 */
export function predictQuality(model, node, env = {}) {
  // 领域维度优先——同领域实测画像（若节点/环境带领域）
  const domain = node.domain ?? env.domain ?? null
  if (domain) {
    const domainQ = profileQuality(model.domain_profiles?.[domain], node)
    if (domainQ != null) return domainQ
  }
  const baseQ = profileQuality(model.profiles, node)
  if (baseQ != null) return baseQ
  // 各维度实测画像回退：{taskType: {cap: {dim: {v, n}}}}——取命中能力的 7 维均值
  const dimsProfile = model.dims_profile?.[node.taskType]
  if (dimsProfile && typeof dimsProfile === 'object') {
    const caps = node.capabilities?.length ? node.capabilities : ['general']
    const avgScores = caps.map((cap) => {
      const per = dimsProfile[cap]
      if (!per || typeof per !== 'object') return null
      const values = Object.values(per)
        .map((rec) => (rec && typeof rec === 'object' && Number.isFinite(Number(rec.v)) ? Number(rec.v) : null))
        .filter((v) => v != null)
      return values.length > 0 ? values.reduce((s, v) => s + v, 0) / values.length : null
    }).filter((v) => v != null)
    if (avgScores.length > 0) return Math.max(...avgScores)
  }
  return model.defaultQuality ?? model.default_quality ?? 0.6
}

/**
 * 模型漂移（需求 4.12：质量/成功率较基线下降检测）：
 * 评测首测时把"静态基准"锚定为 baseline（baselines[taskType] / baselineSuccessRate），
 * 之后 EMA 实测相对基线计算 delta；delta<0 即漂移（负面信号 ≥0.05 会实质压低路由评分）。
 * @param {object} model 注册表条目（含 baselines/baselineSuccessRate）
 * @param {string} [taskType] 指定任务类型 → 仅该类型质量漂移；缺省 → 成功率漂移 + 最差质量漂移
 * @returns {{quality?: {taskType, delta, at}, successRate?: number, at?: string} | null}
 */
export function driftOf(model, taskType) {
  const out = { at: model.driftedAt ?? null }
  let has = false
  if (typeof taskType === 'string') {
    const base = model.baselines?.[taskType]
    const cur = model.profiles?.[taskType]
    if (typeof base === 'number' && typeof cur === 'number') {
      has = true
      out.quality = { taskType, delta: round4(cur - base) }
    }
  } else {
    if (typeof model.baselineSuccessRate === 'number' && typeof model.successRate === 'number') {
      has = true
      out.successRate = round4(model.successRate - model.baselineSuccessRate)
    }
    let worst = null
    for (const [t, base] of Object.entries(model.baselines ?? {})) {
      const cur = model.profiles?.[t]
      if (typeof cur !== 'number') continue
      const delta = round4(cur - base)
      if (!worst || delta < worst.delta) worst = { taskType: t, delta }
    }
    if (worst) {
      has = true
      out.quality = worst
    }
  }
  return has ? out : null
}

/** 单次调用成本估算（美元）：输入 0（上下文未知）按输出上限计价。 */
export function estimateCost(model, outputTokens, inputTokens = 0, cachedTokens = 0) {
  const inPrice = model.price?.inputPer1k ?? model.prices?.input ?? 0
  const outPrice = model.price?.outputPer1k ?? model.prices?.output ?? 0
  // 缺省系数统一 ×0.25（与 service/executor/granularity 四处一致——原 ×0.1 估算偏低）
  const cachedPrice = model.price?.cachedPer1k ?? inPrice * 0.25
  return (inputTokens / 1000) * inPrice + (cachedTokens / 1000) * cachedPrice + (outputTokens / 1000) * outPrice
}

/** tier 排序（数字越大能力越强）。 */
export function tierRank(tier) {
  const order = { L0: 0, L1: 1, L2: 2, L3: 3 }
  return (order[tier] ?? 0) + (tier === 'tool' ? 0 : 0)
}

/** 高风险因子：任务风险 >= 0.8 即触发强模型约束（与需求文档一致）。 */
const HIGH_RISK_FACTOR = 0.8

/** 决策理由文本（可解释性）。 */
function mqcReason(chosen, cheapest, mqcThreshold) {
  if (chosen.model === cheapest.model) return `cheapest-mqc: 最便宜候选满足 MQC（ΔQ/ΔC ≥ ${mqcThreshold}）或无需升级`
  return `mqc-upgrade: 升级到 ${chosen.model} 满足边际质量成本门槛（ΔQ/ΔC ≥ ${mqcThreshold}）`
}

/** 非负有限数字，缺省回退。 */
function finitePositive(value, fallback) {
  return Number.isFinite(value) && value > 0 ? value : fallback
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

/**
 * 路由入口：对一组节点各做一次决策。
 * @param {Array} models 模型注册表
 * @param {Array} nodes 节点列表（{nodeId, taskType, capabilities, risk, expected_output_tokens}）
 * @param {object} env {mode?, mqcThreshold?, degraded?, budgetPerCall?, latencyBudgetMs?, multiVote?}
 * @returns {{decisions: Array, rankedByNode: object}}
 */
export function routeNodes(models, nodes, env = {}) {
  const decisions = []
  const rankedByNode = {}
  for (const node of nodes) {
    const r = pick(models, node, env)
    decisions.push(r.decision)
    rankedByNode[node.nodeId] = r.ranked
  }
  return { decisions, rankedByNode }
}
