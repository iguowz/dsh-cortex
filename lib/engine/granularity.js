/**
 * 粒度经济性评估：拆分预估总成本 vs 主模型直接完成基线。
 * 依据需求文档 4.11 预算控制与 §8 目标（"高杠杆监督"：保证质量不降前提下降低顶级模型调用成本）——
 * **拆分后的总成本不能比主模型直接做还高**；另与 STOP-2（边际质量成本）配套：拆分收益不足时停止细化。
 * 纯函数，便于测试。
 * @module dsh-cortex/granularity
 */

/** 每子节点的固定开销 tokens（执行器 prompt + schema + 工具清单 + 自检外壳）。 */
export const CHILD_PROMPT_OVERHEAD = 600
/** A（主模型）编排调用的基础次数：start(1) + decompose(1)。 */
export const A_CALL_BASE = 2
/** 每子节点摊派的 A 调用次数（review + 恢复摊销）。 */
export const A_CALL_PER_CHILD = 0.2
/** 缓存命中率（与 estimateACost 一致的保守假设；provider 上报 cached 时用真实值，此处仅估算口径）。 */
// 双定义同步点——与 lib/service.js 同名常量保持一致（独立导出避免循环依赖）
export const A_CACHE_HIT_RATIO = 0.85
/** 安全余量：拆分预估需 ≤ 直接基线的 90%（留出估算误差与失败重试空间）。 */
export const SPLIT_MARGIN = 0.9
/** A 单位成本缺失时的会话上下文开销估算（每调用）。 */
export const A_CTX_OVERHEAD = 15000

/** 主模型直接完成基线（与 estimateACost 同口径：85% 缓存命中按 cachedPer1k、未命中按 inputPer1k、输出按 outputPer1k）。 */
export function estimateDirectCost({ inputTokens = 0, expectedTokens = 0 }, aPrice = {}) {
  const inputPer1k = aPrice.inputPer1k ?? 0
  const outputPer1k = aPrice.outputPer1k ?? 0
  const cachedPer1k = aPrice.cachedPer1k ?? inputPer1k * 0.25
  const hit = Math.round(inputTokens * A_CACHE_HIT_RATIO)
  const miss = Math.max(0, inputTokens - hit)
  return (hit / 1000) * cachedPer1k + (miss / 1000) * inputPer1k + (expectedTokens / 1000) * outputPer1k
}

/**
 * 拆分预估总成本 = 子模型执行（Σ 每节点 input+output × 子模型单价，节点平均分摊 + 固定开销）
 *             + A 编排成本（start/decompose/review 等 A 调用 × A 单位成本）。
 * @param {{inputTokens?:number, expectedTokens?:number}} task 任务规模
 * @param {Array<{inputTokens?:number, outputTokens?:number, subModel?:object}>} children 子节点（可用子模型覆盖）
 * @param {object} subPrice 子模型单价
 * @param {number} aUnitCost A 单次调用成本（历史均值或官方价估算；0 表示忽略 A 成本）
 * @returns {{nodes, aCalls, exec, aCost, total}}
 */
export function estimateSplitCost(task, children = [], subPrice = {}, aUnitCost = 0) {
  const n = Math.max(1, children.length)
  const inputTokens = task.inputTokens ?? 0
  const expectedTokens = task.expectedTokens ?? 0
  const perIn = inputTokens / n + CHILD_PROMPT_OVERHEAD
  const perOut = expectedTokens / n
  let exec = 0
  for (const c of children) {
    const p = c.subModel?.price ?? subPrice
    const ci = c.inputTokens ?? perIn
    const co = c.outputTokens ?? perOut
    exec += (ci / 1000) * (p.inputPer1k ?? 0) + (co / 1000) * (p.outputPer1k ?? 0)
  }
  const aCalls = A_CALL_BASE + n * A_CALL_PER_CHILD
  const aCost = aCalls * aUnitCost
  return { nodes: n, aCalls: Math.round(aCalls * 10) / 10, exec, aCost, total: exec + aCost }
}

/**
 * 粒度判定：
 * - 拆分预估 ≤ 直接基线 × SPLIT_MARGIN → recommendation 'split'（可拆且有收益）
 * - 否则 → 'direct'（拆了更贵：建议主模型直接完成或降低粒度）
 * - 子模型单价为零（本地免费）且 A 成本忽略时 → 'split'（纯收益）
 * @param {object} args `directInputTokens`（可选）：**直接基线专用**输入规模，缺省 = inputTokens。
 *   调用方可传入"任务输入 + A 会话上下文开销"，与拆分侧使用的真实 A 单位成本口径对齐；
 *   只影响直接基线，不影响分片子模型输入量（分片输入仍按 inputTokens/n 计）。
 * @returns {{recommendation:'split'|'direct', estDirect:number, estSplit:number, note:string}}
 */
export function assessGranularity(args) {
  const { inputTokens = 0, expectedTokens = 0, children = [], aPrice = {}, subPrice = {}, aUnitCost = 0, directInputTokens = null } = args
  const estDirect = estimateDirectCost({ inputTokens: directInputTokens ?? inputTokens, expectedTokens }, aPrice)
  const s = estimateSplitCost({ inputTokens, expectedTokens }, children, subPrice, aUnitCost)
  if (estDirect <= 0) {
    return { recommendation: 'split', estDirect, estSplit: s.total, note: '直接基线未知（无 A 单价）：默认可拆' }
  }
  if (s.total > 0 && s.total >= estDirect * SPLIT_MARGIN) {
    return {
      recommendation: 'direct',
      estDirect,
      estSplit: s.total,
      note: `拆分预估 $${s.total.toFixed(4)} ≥ 主模型直接 $${estDirect.toFixed(4)}×${SPLIT_MARGIN}——拆了更贵，建议主模型直接完成或减少粒度`
    }
  }
  return {
    recommendation: 'split',
    estDirect,
    estSplit: s.total,
    note: `拆分预估 $${s.total.toFixed(4)} < 直接基线 $${estDirect.toFixed(4)}（A 编排 $${s.aCost.toFixed(4)} + 子模型 $${s.exec.toFixed(4)}）`
  }
}
