/**
 * 路由权重学习（需求文档 4.13 学习链③：路由优化——更新效用函数权重）。
 *
 * 方法：**归因回归**（诚实可审计版，不做黑盒自动突变）——
 * 对每条路由样本，记录路由时的特征向量（预估质量/成功率/风险适配/成本/延迟/失败率）
 * 与真实产出（完成 × 质量 − λ·成本）。对样本集做逐维度中心化回归：
 *   slopeDim = Σ(x−x̄)(y−ȳ) / Σ(x−x̄)²
 * slope 是该维度特征对"真实产出"的**因果度符号与强度**；建议增量 = clamp(slope × learnRate)。
 * 结果权重 = 基线权重 + 增量（每维上限 ±maxDelta 且非负）——即"按观察修正"而非自由优化：
 * 对产出有正贡献的维度加权重、无贡献/负相关维度减权重；绝对下限避免退化到单一维度。
 * 仅给出"建议"（默认模式），一键应用走 setRoutingWeights（人工确认 / 开关 routingLearn）。
 *
 * 样本来源（service 侧 settlePolicy 接线）：decisions×attempts×usage×注册表 按 nodeId 连接，
 * 剔除 degraded 任务与缓存命中样本（候选受限/无真实调用 → 归因失真）。
 * @module dsh-cortex/weight-learn
 */

import { ROUTING_MODES } from './router.js'

/** 最小样本数（不足不给建议——噪声主导）。 */
export const MIN_SAMPLES = 8

/** 产出效用中的成本惩罚系数（质量/成功率 vs 归一化成本的权衡）。 */
const COST_PENALTY = 0.5

/** 各维建议增量的经验学习率（slope 映射到权重增量）。 */
const LEARN_RATE = 0.25

/** 单维建议增量的绝对上限（防一次学习把权重推到极端）。 */
const MAX_DELTA = 0.3

/** 权重最小下界（不出现负权重）。 */
const MIN_WEIGHT = 0

/** 权重最大上界（[0, 1.4]——与基线同数量级）。 */
const MAX_WEIGHT = 1.4

export const WEIGHT_KEYS = ['q', 's', 'r', 'c', 'l', 'f']

/**
 * 逐维中心化回归（单变量：x 与 y 的标准化协方差/方差商）。
 * @returns {number} slope（特征对产出的线性归因；方差为 0 时该维无信号）
 */
function slopeOf(xs, ys) {
  const xBar = xs.reduce((s, v) => s + v, 0) / xs.length
  const yBar = ys.reduce((s, v) => s + v, 0) / ys.length
  let num = 0
  let den = 0
  for (let i = 0; i < xs.length; i++) {
    const dx = xs[i] - xBar
    num += dx * (ys[i] - yBar)
    den += dx * dx
  }
  return den > 0 ? num / den : 0
}

/**
 * 产出效用（样本的真实回报）：success × quality − λ × costNorm。
 * @param {object} s 样本行
 * @param {number} [maxCost] 样本集最大成本（归一化分母）
 */
function outcomeOf(s, maxCost) {
  const q = Number.isFinite(Number(s.outcomeQuality)) ? Number(s.outcomeQuality) : Number(s.estimatedQuality ?? 0)
  const success = Number(s.success) === 1 ? 1 : 0
  const costNorm = maxCost > 0 ? Math.min(1, (Number(s.cost) || 0) / maxCost) : 0
  return success * q - COST_PENALTY * costNorm
}

/**
 * 生成建议权重。
 * @param {Array} samples 样本行（estimatedQuality/successRate/riskFit/cost/latencyMs/failureRate/estimatedQuality…）
 * @param {string} [mode] 路由模式（costFirst/balanced/qualityFirst）
 * @returns {{ok: boolean, reason?: string, weights?: object, deltas?: object, stats?: object}}
 */
export function suggestWeights(samples, mode = 'balanced', opts = {}) {
  const base = ROUTING_MODES[mode]?.weights ?? ROUTING_MODES.balanced.weights
  const list = (Array.isArray(samples) ? samples : []).filter(Boolean)
  if (list.length < MIN_SAMPLES) return { ok: false, reason: `样本不足（${list.length} < ${MIN_SAMPLES}）——跳过权重建议` }
  const maxCost = Math.max(0, ...list.map((s) => Number(s.cost) || 0))
  const maxLatency = Math.max(0, ...list.map((s) => Number(s.latencyMs) || 0))
  const ys = list.map((s) => outcomeOf(s, maxCost))
  // 特征向量与 router.pick 的评分分量同构（预估质量/成功率/风险适配/归一化成本/归一化延迟/失败率）
  const featureValues = (key) => list.map((s) => {
    switch (key) {
      case 'q': return Number(s.estimatedQuality ?? 0.6)
      case 's': return Number(s.successRate ?? 0.95)
      case 'r': return Number(s.riskFit ?? 1)
      // 与 router 的 costNorm/latencyNorm 及 outcomeOf 的成本上限统一为 [0,1]；旧实现上限 2 会放大 slope/截幅
      case 'c': return maxCost > 0 ? Math.min(1, (Number(s.cost) ?? 0) / maxCost) : 0
      case 'l': return maxLatency > 0 ? Math.min(1, (Number(s.latencyMs) ?? 0) / maxLatency) : 0
      case 'f': return Number(s.failureRate ?? 0)
    }
  })
  const deltas = {}
  for (const key of WEIGHT_KEYS) {
    const slope = slopeOf(featureValues(key), ys)
    // 分支：router 评分里 c/l/f 是**惩罚项**（score = ... - wc·C - wl·L - wf·F），其权重越大表示"越严格要求低成本/低延迟/低失败"。
    // 对这些维度，slope 为负（成本↑ → 产出↓）恰好说明应**提高**惩罚权重；直接沿用 slope 会把权重调小、
    // 自优化后系统性偏向贵/慢/高失败模型（审计反例）。因此惩罚维取方向反转，正贡献维保持原方向。
    const direction = key === 'c' || key === 'l' || key === 'f' ? -1 : 1
    deltas[key] = Math.round(Math.max(-MAX_DELTA, Math.min(MAX_DELTA, slope * direction * LEARN_RATE)) * 100) / 100
  }
  const weights = {}
  for (const key of WEIGHT_KEYS) {
    weights[key] = Math.round(Math.max(MIN_WEIGHT, Math.min(MAX_WEIGHT, (base[key] ?? 0) + deltas[key])) * 100) / 100
  }
  return {
    ok: true,
    weights,
    deltas,
    stats: { samples: list.length, mode, base, meanOutcome: Math.round(ys.reduce((s, v) => s + v, 0) / ys.length * 1000) / 1000 }
  }
}
