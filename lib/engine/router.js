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

import { round4 } from './util.js'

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

/** 偏好文案命中候选画像文本的最低相关度（低于此值不算"文案相关"，不参与偏好加权）。 */
export const PREF_TEXT_MIN = 0.34

/**
 * 能力的中文标签（**偏好文案匹配用**）：用户录入的偏好文案是自然语言（如"文档分析与图片描述"），
 * 而候选画像里的能力 id 是英文标识（document_analysis）——只比对 id 永远匹配不到。
 * 故在此维护内置能力的中英对照（纯词表，零依赖），供"文案 → 候选能力"匹配。
 * 与需求 4.5 的"模型偏好=能力偏好场景"一致：文案描述的能力，路由时优先匹配具备该能力的模型。
 * 控制台 `cap.*` 词条与此表由测试断言保持一致（防两处漂移）。
 */
export const CAPABILITY_LABELS_ZH = Object.freeze({
  classification: '分类',
  structured_extraction: '结构化提取',
  extraction: '提取',
  rewrite: '改写',
  summarization: '摘要',
  evaluation: '评估',
  general: '通用',
  document_analysis: '文档分析',
  image_analysis: '图像分析',
  audio_video_analysis: '音视频理解',
  planning: '规划',
  complex_reasoning: '复杂推理',
  conflict_arbitration: '冲突仲裁',
  final_review: '终审',
  synthesis: '综合',
  all: '全部'
})

/** 文案词元化：英文/数字 2+ 字符成词；中文按 2-gram（与偏好覆盖度同口径，跨模块单一实现）。 */
export function textTermsOf(text) {
  const s = String(text ?? '').toLowerCase()
  const terms = new Set()
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) terms.add(m[0])
  for (const seg of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const t = seg[0]
    if (t.length === 1) { terms.add(t); continue }
    for (let i = 0; i + 1 < t.length; i++) terms.add(t.slice(i, i + 2))
  }
  return terms
}

/** 词元对文本的覆盖率（recall，0..1）：词元被文本命中的比例。 */
export function coverageOfTerms(terms, text) {
  const set = terms instanceof Set ? terms : textTermsOf(terms)
  if (set.size === 0) return 0
  const hay = textTermsOf(text)
  let hit = 0
  for (const t of set) if (hay.has(t)) hit++
  return Math.round((hit / set.size) * 10000) / 10000
}

/**
 * 候选的"能力画像文本"（偏好文案匹配对象）：模型 id + 能力 id + 能力中文标签 +
 * 已测画像键（任务类型/领域，模型实际被评测/执行过的场景）。
 * @param {object} model 模型条目
 * @returns {string}
 */
export function modelProfileText(model) {
  const caps = (model?.capabilities ?? []).map(String)
  const labels = caps.map((c) => CAPABILITY_LABELS_ZH[c] ?? '')
  const profileKeys = [
    ...Object.keys(model?.profiles ?? {}),
    ...Object.values(model?.domain_profiles ?? {}).flatMap((v) => Object.keys(v ?? {})),
    ...Object.keys(model?.dims_profile ?? {})
  ]
  return [model?.id ?? '', ...caps, ...labels, ...profileKeys].filter(Boolean).join(' ')
}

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
      // 动态独占能力也必须**全部**具备（旧实现只看 exclusive[0]，缺第二项仍可放行）
      const dynSet = env.dynamicCaps?.get?.(model.id)?.get(node.taskType ?? null)
      const dynOk = exclusive.every((c) => dynSet?.has?.(c) === true)
      if (!staticOk && !dynOk) return false
    }
    // 高风险任务：只允许强模型
    if ((node.risk ?? 0) >= HIGH_RISK_FACTOR && tierRank(model.tier) < tierRank(HIGH_RISK_LOWER_TIER)) {
      return false
    }
    // 降级模式：仅 L0/L1（L0 为工具/确定性方案，非模型）
    if (degraded && tierRank(model.tier) > tierRank('L1')) return false
    // 探针预算硬配额（需求 4.15 阶段二）：该探针在本任务内的预算已用尽 → 禁新 L2/L3（只留 L0/L1/缓存）。
    // 与 degraded 同构但**按部门**触发：单一部门不得吃掉整个任务预算（安全/合规审查动辄多次升级重做）。
    if (env.probeBudgetLocked === true && tierRank(model.tier) > tierRank('L1')) return false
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

  /**
   * 模型偏好 = **能力偏好的一种场景**（需求 4.5）：偏好不绕过能力匹配，而是在**已过硬过滤的候选**上加权，
   * 使"偏好模型本身"、"具备同一能力偏好的模型"、以及**与用户录入偏好文案最相关的模型**优先被匹配
   * （`prefBoost` 记录命中方式，`prefTextMatch` 记录文案相关度，供审计/页面解释）。
   * 偏好缺席 → 权重 1（零行为变化）。
   */
  const prefIds = new Set((env.preferredIds ?? []).map(String))
  const prefCaps = new Set((env.preferenceCapabilities ?? []).map(String))
  const prefBoost = Number.isFinite(Number(env.preferenceBoost)) && Number(env.preferenceBoost) > 0
    ? Number(env.preferenceBoost)
    : 1.25
  // 用户录入的偏好文案（该模型适用哪些任务）：**自动选型时必须参考**——
  // 与候选"能力画像文本"（模型 id + 能力 id + 能力中文标签 + 已测画像键）做词元覆盖度，
  // 越贴合文案的候选越优先。文案与候选画像词表粒度不同（自然语言 vs 能力标签），
  // 故用**相对相关度**（该候选 / 本次最相关候选）× **文案可信度**（最相关覆盖度 / 阈值）：
  // 文案与谁都无关 → maxRel=0 → 零影响（偏好不得凭空干扰路由）。
  const prefTerms = textTermsOf(env.preferenceReason)
  const rawRel = new Map(candidates.map((m) => [m.id, prefTerms.size === 0 ? 0 : coverageOfTerms(prefTerms, modelProfileText(m))]))
  const maxRel = Math.max(0, ...rawRel.values())
  const textStrength = maxRel > 0 ? Math.min(1, maxRel / PREF_TEXT_MIN) : 0
  const textRelOf = (model) => {
    const raw = rawRel.get(model.id) ?? 0
    return { raw, norm: maxRel > 0 ? raw / maxRel : 0 }
  }
  /** 偏好命中方式：'model'（偏好模型自身）| 'capability'（同能力偏好）| 'text'（文案最相关）| null。 */
  const prefHitOf = (model, rel) => {
    if (prefIds.has(model.id)) return 'model'
    if (prefCaps.size > 0 && (model.capabilities ?? []).some((c) => prefCaps.has(c))) return 'capability'
    if (textStrength > 0 && rel.norm >= 0.999 && rel.raw > 0) return 'text'
    return null
  }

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
    const base = weights.q * qEff + weights.s * successEff + weights.r * riskFit - weights.c * costNorm - weights.l * latencyNorm - weights.f * (model.failureRate ?? 0)
    const textRel = textRelOf(model)
    const prefHit = prefHitOf(model, textRel)
    // 偏好相关度：偏好模型自身 1.0；同能力偏好 ≥0.6（文案更贴合者可升至 1.0）；仅文案相关 = 相对相关度。
    // 文案可信度（最相关覆盖度 / 阈值）用于**缩放加权幅度**：文案与谁都不太相关时不至于大幅改动排序。
    const rel = prefHit === 'model' ? 1
      : prefHit === 'capability' ? Math.max(0.6, textRel.norm * textStrength)
        : textRel.norm
    const score = rel > 0 ? base * (1 + (prefBoost - 1) * rel * (prefHit === 'text' ? textStrength : 1)) : base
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
      // 能力偏好命中（模型偏好场景）+ 文案相关度：评分明细里可解释"为什么它排在前面"
      ...(prefHit ? { prefBoost: prefHit } : {}),
      ...(rel > 0 && prefTerms.size > 0 ? { prefRel: round4(rel) } : {}),
      ...(prefTerms.size > 0 && textRel.raw > 0 ? { prefTextMatch: round4(textRel.raw), prefTextRel: round4(textRel.norm * textStrength) } : {}),
      parts: { q: round4(weights.q * qEff), s: round4(weights.s * successEff), r: round4(weights.r * riskFit), c: round4(-weights.c * costNorm), l: round4(-weights.l * latencyNorm), f: round4(-weights.f * (model.failureRate ?? 0)) }
    }
  })
  // 评分降序；同分时低成本优先（稳定性）
  scored.sort((a, b) => b.score - a.score || a.costPerCall - b.costPerCall)

  /**
   * 能力偏好优先匹配（需求 4.5，模型偏好=能力匹配的一种场景）：候选里存在"偏好命中"者时，
   * **在偏好命中者之间**做边际质量成本升级选择（它们已过硬过滤=能力匹配，故不会把任务派给能力不符的模型）；
   * 无命中 → 全候选照常（零行为变化）。`preferenceApplied` 记录命中方式，供审计/页面解释。
   */
  const prefHits = scored.filter((s) => s.prefBoost)
  const pool = prefHits.length > 0 ? prefHits : scored
  /** MQC 升级门槛：从最便宜候选出发，允许升级仅当边际质量收益达标。 */
  let chosen = pool[0]
  const byTier = [...pool].sort((a, b) => a.costPerCall - b.costPerCall)
  let current = byTier[0]
  for (let i = 1; i < byTier.length; i++) {
    const next = byTier[i]
    // 偏好优先（用户显式录入的偏好模型 / 偏好文案）：相关度更高者直接胜出——
    // 偏好只在**已过硬过滤**的候选之间排序，绝不放宽能力/风险/预算约束；无偏好时该项恒等（零行为变化）。
    if ((next.prefRel ?? 0) > (current.prefRel ?? 0) + 1e-9) {
      current = next
      continue
    }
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
      // 能力偏好生效（偏好命中者优先于其它候选）：'model' 偏好模型自身 / 'capability' 同能力偏好 / 'text' 文案最相关
      ...(prefHits.length > 0 ? { preferenceApplied: chosen.prefBoost ?? prefHits[0].prefBoost } : {}),
      // 偏好需要主模型仲裁（需求口径：词元近似"未选到"或"有多个"→ 交主模型按文案+能力自行选择）：
      //   unresolved = 偏好适用但**无候选命中**（文案/能力都没匹配上任何候选）；
      //   ambiguous  = 命中**多个**（并列无法定论）——但**偏好模型自身在候选内**时不算并列：
      //                用户显式选定该模型即已定论，无需再问主模型（避免覆盖用户意图 + 省一次调用）。
      ...(prefTerms.size > 0 || prefIds.size > 0 || prefCaps.size > 0
        ? {
            ...(prefHits.length === 0 ? { preferenceUnresolved: true } : {}),
            ...(prefHits.length > 1 && !prefHits.some((s) => s.prefBoost === 'model')
              ? { preferenceAmbiguous: true, preferenceCandidates: prefHits.map((s) => s.model) }
              : {})
          }
        : {}),
      // 偏好文案相关度（决策可解释：用户录入的文案如何影响了本次选型）
      ...(chosen.prefTextMatch != null ? { prefTextMatch: chosen.prefTextMatch, prefTextRel: chosen.prefTextRel } : {}),
      score: chosen.score,
      quality: chosen.quality,
      costPerCall: chosen.costPerCall,
      // current 就是 chosen（上一行已按 current 找到 chosen）；“最便宜候选”必须传 byTier[0]，否则理由恒为 cheapest-mqc
      reason: mqcReason(chosen, byTier[0], mqcThreshold),
      degraded,
      // 探针预算锁（阶段二硬配额）：该候选池已被按部门预算收紧（审计可解释"为什么没升级"）
      ...(env.probeBudgetLocked === true ? { probeBudgetLocked: true } : {}),
      // 能力偏好命中方式（模型偏好场景）：'model' 偏好模型自身 / 'capability' 同能力偏好模型
      ...(chosen.prefBoost ? { prefBoost: chosen.prefBoost } : {})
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
