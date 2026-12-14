/**
 * 动态预算池与四类停止条件。
 * 与需求文档一致：
 *   - 总预算划分：规划 10% / 执行 70% / 质量 10% / 应急 10%（可配）
 *   - STOP-1 质量达标停止升级；STOP-2 MQC 低于阈值停止优化；
 *     STOP-3 剩余预算不足进入降级模式（仅 L0/L1/缓存）；STOP-4 剩余时间不足停启高延迟任务
 *   - 使用达 90% 后禁止新的高成本模型调用（只允许 L0/L1/缓存/已生成结果）
 * 纯函数 + 显式状态对象，便于测试与持久化（快照可写入 tasks 记录）。
 * @module dsh-cortex/budget
 */

/** 默认预算划分（100%）。 */
export const DEFAULT_SPLIT = Object.freeze({ plan: 0.1, exec: 0.7, quality: 0.1, emergency: 0.1 })

/** 进入降级模式的剩余阈值（剩余 < 10% 总预算）。 */
export const DEGRADE_THRESHOLD = 0.1

/** 禁止新高成本模型调用的使用阈值（使用达 90%）。 */
export const HIGH_COST_LOCK_THRESHOLD = 0.9

/**
 * 创建预算池。
 * @param {number} limit 总预算（美元）
 * @param {object} [split] 划分比例（默认 DEFAULT_SPLIT）
 * @returns {{limit, split, pools: {plan,exec,quality,emergency, guarded}, used: {plan,exec,quality,emergency}, currency}}
 */
export function createBudget(limit, split = DEFAULT_SPLIT) {
  return {
    limit,
    split: { ...DEFAULT_SPLIT, ...split },
    pools: {
      plan: limit * (split.plan ?? DEFAULT_SPLIT.plan),
      exec: limit * (split.exec ?? DEFAULT_SPLIT.exec),
      quality: limit * (split.quality ?? DEFAULT_SPLIT.quality),
      emergency: limit * (split.emergency ?? DEFAULT_SPLIT.emergency)
    },
    used: { plan: 0, exec: 0, quality: 0, emergency: 0 },
    currency: 'USD'
  }
}

/**
 * 从指定池支出；不足则回退并返回 false（调用方决定是否动应急池/降级）。
 * @param {object} budget createBudget 结果
 * @param {'plan'|'exec'|'quality'|'emergency'} pool 池名
 * @param {number} amount 金额
 * @returns {boolean} 是否支出成功
 */
export function spend(budget, pool, amount) {
  // NaN/Infinity 会让 used 变 NaN：availableOf/isDegraded/highCostLocked 全部比较为 false（预算锁 fail-open）
  if (!(pool in budget.pools) || !Number.isFinite(amount) || amount < 0) return false
  if (budget.pools[pool] - budget.used[pool] < amount) return false
  budget.used[pool] += amount
  return true
}

// ─────────────────────── 动态回收与再分配（需求文档 4.11） ───────────────────────
// 语义：transfer/reclaim 只改池**容量**、不动 used——90% 高成本锁按 usage 判定不受影响；
// S 档配额以已记账 usage 为据同样不受影响；STOP 语义由调用方门控（降级/STOP-2 禁转）。

/** 池剩余可用额（容量 − 已用）。 */
export function availableOf(budget, pool) {
  return Math.max(0, (budget.pools[pool] ?? 0) - (budget.used[pool] ?? 0))
}

/**
 * 池间转移（再平衡）：把 from 池的未用容量划给 to 池（容量调整，used 不动）。
 * @returns {boolean} 是否转移成功
 */
export function transfer(budget, from, to, amount) {
  if (!(from in budget.pools) || !(to in budget.pools) || !Number.isFinite(amount) || amount < 0) return false
  if (availableOf(budget, from) < amount) return false
  budget.pools[from] -= amount
  budget.pools[to] += amount
  return true
}

/**
 * 终态回收：把池内**未用剩余**按 (1-keepRatio) 比例划出（调给共享池；keepRatio=1 保留全部，0 全回收）。
 * @returns {number} 划出金额（无可回收为 0）
 */
export function reclaim(budget, pool, { keepRatio = 0.5 } = {}) {
  const ratio = Math.max(0, Math.min(1, Number(keepRatio) || 0))
  const amount = Math.round(availableOf(budget, pool) * (1 - ratio) * 1e6) / 1e6
  if (amount <= 0) return 0
  budget.pools[pool] -= amount
  return amount
}

/** 已用总额。 */
export function usedTotal(budget) {
  return Object.values(budget.used).reduce((sum, v) => sum + v, 0)
}

/** 剩余总额。 */
export function remaining(budget) {
  return Math.max(0, budget.limit - usedTotal(budget))
}

/** 使用率（0..1）。 */
export function usageRatio(budget) {
  return budget.limit > 0 ? usedTotal(budget) / budget.limit : 0
}

/** 是否处于降级模式（剩余 < 阈值）。 */
export function isDegraded(budget) {
  return remaining(budget) < DEGRADE_THRESHOLD * budget.limit
}

/** 是否已锁定高成本调用（使用达阈值；浮点容差避免 0.7+0.1+0.1 边界误判）。 */
export function highCostLocked(budget) {
  return usageRatio(budget) >= HIGH_COST_LOCK_THRESHOLD - 1e-9
}

/**
 * 四类停止条件检查（引擎每次记账后调用）。
 * @param {object} budget
 * @param {object} ctx {qualityMet?, mqcMet?, timeUsedMs?, latencyBudgetMs?}
 * @returns {null | {code: 'STOP-1'|'STOP-2'|'STOP-3'|'STOP-4', reason: string}}
 */
export function checkStop(budget, ctx = {}) {
  if (ctx.qualityMet) return { code: 'STOP-1', reason: '质量达标，停止升级' }
  if (ctx.mqcMet) return { code: 'STOP-2', reason: '边际质量成本 MQC 低于阈值，停止优化' }
  if (isDegraded(budget)) return { code: 'STOP-3', reason: '剩余预算不足，进入降级模式（仅 L0/L1/缓存）' }
  const latencyBudgetMs = ctx.latencyBudgetMs
  if (latencyBudgetMs !== undefined && (ctx.timeUsedMs ?? 0) >= latencyBudgetMs) {
    return { code: 'STOP-4', reason: '剩余时间不足，停止启动高延迟任务' }
  }
  return null
}
/**
 * ─────────────────────── S 档配额（V8.0 §8.2 硬控制） ───────────────────────
 * 验收指标 §14：S 档成本占比 ≤30%；§8.2：max_calls_per_node=2 / max_cost_per_task=0.02 / max_cost_ratio=0.30。
 * 语义：S 档 = 当前最强（tier L3 或 strongestOf 选定模型）；配额以**已记账**的 S 调用为据
 * （plan-agent/review-agent/fix-agent/l0-generate 等 usage 行，含真实 tokens/cost），
 * 门控发生在**委托 strongest 之前**（超限 → 回退次强模型 / 跳过子 Agent / 明确报错，绝不放行无预算调用）。
 * 纯函数（usage/attempts 为入参）——可测、可持久化（quota 快照随 usage 重建）。
 */
export const DEFAULT_S_TIER_QUOTA = Object.freeze({ maxCallsPerNode: 2, maxCostPerTask: 0.02, maxCostRatio: 0.3 })

/** S 档判定：tier L3 或 给定 strongestId 命中（其它来源如 deepseek 系列均以 tier 为准）。 */
export function isSTier(model, strongestId = null) {
  if (!model) return false
  return model.tier === 'L3' || (strongestId ? String(model.id) === String(strongestId) : false)
}

/**
 * 任务级 S 档已用量（usage 行聚合）：{calls, cost, byKind}——S 调用全程可观测的前提。
 * @param {Array} usage 任务内的 usage 行（role!=A 的执行/子 Agent 流水）
 * @param {string|null} strongestId 当前最强模型 id（S 判定基准；缺省仅 tier L3）
 */
export function sTierUsageOf(usage, strongestId = null) {
  const sRows = (Array.isArray(usage) ? usage : []).filter((u) => (u.tier === 'L3' || (strongestId && u.model === strongestId)) && u.role !== 'A')
  return {
    calls: sRows.length,
    cost: Math.round(sRows.reduce((s, u) => s + (u.cost ?? 0), 0) * 1e6) / 1e6,
    byKind: sRows.reduce((acc, u) => {
      const k = u.kind ?? 's-tier'
      acc[k] = { calls: (acc[k]?.calls ?? 0) + 1, cost: Math.round(((acc[k]?.cost ?? 0) + (u.cost ?? 0)) * 1e6) / 1e6 }
      return acc
    }, {})
  }
}

/**
 * 节点级 S 调用已达上限？（attempts 按 nodeId 统计 tier L3）
 * @param {Array} attempts 任务内 attempts 行
 * @param {string} nodeId 目标节点
 * @param {number} maxPerNode 每节点上限（缺省 2）
 */
export function sTierNodeCalls(attempts, nodeId, maxPerNode = 2, strongestId = null) {
  const rows = (Array.isArray(attempts) ? attempts : []).filter((a) => a.nodeId === nodeId && (a.tier === 'L3' || (strongestId && a.model === strongestId)))
  return { calls: rows.length, exceeded: rows.length >= maxPerNode }
}

/**
 * S 档配额校验（委托最强之前调用）：
 * ① 每节点 S 调用 ≤ maxCallsPerNode；② 任务 S 成本 ≤ maxCostPerTask；③ S 成本占比 ≤ maxCostRatio（总成本>0 时）。
 * @returns {{ok: boolean, reason?: string, used: object}}
 */
export function sTierCheck(quota, usage, attempts, nodeId, totalCost = null, strongestId = null) {
  const q = { ...DEFAULT_S_TIER_QUOTA, ...(quota ?? {}) }
  // strongestId：S 档判定以 tier L3 **或** 配置的最强模型 id 为准（否则最强模型非 L3 时其调用/成本漏计、配额可被绕过）
  const used = sTierUsageOf(usage, strongestId)
  const node = nodeId ? sTierNodeCalls(attempts, nodeId, q.maxCallsPerNode, strongestId) : { calls: 0, exceeded: false }
  if (node.exceeded) return { ok: false, reason: `S 档每节点调用超限（${node.calls}/${q.maxCallsPerNode}）`, used }
  if (used.cost >= q.maxCostPerTask) return { ok: false, reason: `S 档任务成本超限（$${used.cost.toFixed(4)} ≥ $${q.maxCostPerTask}）`, used }
  // 占比以总成本为分母；未知总成本（纯估算场景）→ 占比不拦截（调用/成本上限已覆盖）——避免误伤
  const ratio = Number.isFinite(totalCost) && totalCost > 0 ? used.cost / totalCost : 0
  if (ratio >= q.maxCostRatio) return { ok: false, reason: `S 档成本占比超限（${Math.round(ratio * 1000) / 10}% ≥ ${Math.round(q.maxCostRatio * 1000) / 10}%）`, used }
  return { ok: true, used }
}
