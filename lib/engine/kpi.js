/**
 * KPI 聚合（需求文档 §7 核心指标）。
 * 输入：store 的任务级聚合数据；输出：可展示的 KPI 对象。
 *
 * 指标：
 *  - A 成本：A Calls/Task、A Cost/Task、A Cost Share
 *  - 监督杠杆：Completed Leaf Subtasks / A Calls
 *  - 成本：Cost/Task、Cost/Successful Task、Cost Saving vs Direct A
 *  - 策略：Policy Reuse Rate、Zero Exploration Rate
 *  - 质量：Task Success Rate、Final Quality、Critical Error Rate
 *  - 模型：Tier 使用分布、Upgrade Rate、Fallback Rate
 *
 * A 调用计数口径：任何由 A（监督者）驱动的 Cortex 工具调用（start/strategy_match/
 * decompose/review/recover-escalate/policy）记为 1 次 A call；
 * 工具执行时向 usage.jsonl 写入 role='A' 的调用流水，此处聚合。
 * @module dsh-cortex/kpi
 */

/** 各角色标签。 */
import { selfCheckQuality } from './quality.js'
import { round4, round6, tokensTotal } from './util.js'
import { policyFamilies } from './fingerprint.js'
import { estimateDirectCost } from './granularity.js'
export const ROLES = Object.freeze({ A: 'A', B: 'B', C: 'C', EVALUATOR: 'evaluator', L0: 'L0' })
/** 标记哪些工具调用属于 A（监督性调用）。 */
// B7：A 成本构成桶补 recover/fix（恢复/纠偏调用此前归入 'tool' 桶——监督开销分类失真；
// A_KIND_POOL 入池语义已有 recover→emergency/fix→quality，此处仅成本构成分解补全）
export const A_TOOL_KINDS = new Set(['start', 'strategy_match', 'decompose', 'review', 'escalate', 'policy', 'replan', 'recover', 'fix', 'probe', 'governance', 'preference-parse', 'preference-pick'])
/**
 * 池失衡自动建议（先测量→可执行建议——不输出不可行动的观察）：
 * 规则（确定性、可测）：池超支/利用过低/应急池动用/STOP-2/3 触发 → 对应可执行动作；
 * @param {object} pools {plan/exec/quality/emergency:{alloc,used,ratio}}
 * @param {object} stops {stop1..4}
 * @param {number} degradedTasks
 * @param {Array} overUsed
 * @returns {string[]} 建议（空=无需行动）
 */
export function budgetAdviceOf(pools, stops, degradedTasks, overUsed) {
  const advice = []
  const pct = (v) => Math.round((v ?? 0) * 1000) / 10 + '%'
  const poolName = { plan: '规划', exec: '执行', quality: '质量', emergency: '应急' }
  const poolAction = {
    plan: '降强模型回调频次（S 档配额已硬控）或增大规划池分配',
    exec: '检查拆分粒度/缓存命中（执行池闲置通常=任务简单或命中缓存）',
    quality: '提升质量目标或增加 Gate2 抽查（质量池按分配应被用于升级验证）',
    emergency: '失败重试/恢复开销——检查失败模式库与恢复策略'
  }
  if (Array.isArray(overUsed) && overUsed.length > 0) advice.push('池超支: ' + overUsed.join('/') + '——' + overUsed.map((k) => poolAction[k] ?? '检查开支').join('；'))
  for (const k of Object.keys(pools ?? {})) {
    const p = pools[k]
    if (!p || p.alloc <= 0 || p.ratio === null) continue
    if (p.ratio > 1 && !(overUsed ?? []).includes(k)) advice.push(poolName[k] + '池超支（' + pct(p.ratio) + '）——' + poolAction[k])
    else if (p.ratio < 0.1 && (k === 'exec' || k === 'quality')) advice.push(poolName[k] + '池利用不足（' + pct(p.ratio) + '）——' + poolAction[k])
  }
  if ((stops?.stop2 ?? 0) > 0) advice.push('STOP-2（MQC 低性价比升级）触发 ' + stops.stop2 + ' 次——升级成本偏高，检查模型档位分配')
  if ((stops?.stop3 ?? 0) > 0) advice.push('STOP-3（降级模式）触发 ' + stops.stop3 + ' 次——预算或剩余不足，调大 budget_limit 或减小拆分')
  if (degradedTasks > 0) advice.push(degradedTasks + ' 个任务进入降级——系统层面预算压力信号')
  return advice
}


/**
 * A 成本按调用构成分解（需求 7.1 可观测性）：usage(role=A) 按 kind 分组
 * （start/strategy_match/decompose/review/recover/escalate/policy/evaluate/conversation/tool/other），
 * 输出 {kind: {calls, cost}}（按 cost 降序）——报表/页面可见"监督开销花在哪"。
 * @param {Array} usage usage 记录
 * @returns {object}
 */
export function aByKindOf(usage) {
  const out = {}
  for (const u of usage) {
    if (u.role !== ROLES.A) continue
    const kind = A_TOOL_KINDS.has(u.kind) ? u.kind : (u.kind === 'conversation' ? 'conversation' : (u.kind ?? 'tool'))
    const cur = out[kind] ?? { calls: 0, cost: 0 }
    cur.calls += 1
    cur.cost = round6((cur.cost ?? 0) + (u.cost ?? 0))
    out[kind] = cur
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => (b[1].cost ?? 0) - (a[1].cost ?? 0)))
}

/** 质量分取值（兼容数字/scoreQuality 对象）。 */
export function qualityScoreOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (v && typeof v === 'object' && typeof v.overall === 'number') return Number.isFinite(v.overall) ? v.overall : null
  return null
}

/**
 * 计算任务级 KPI。
 * @param {object} agg store.taskAggregate 结果 {taskId, nodes, attempts, decisions, usage, policies, patterns}
 * @param {object} opts {directAModel?, rootExpectedTokens?, inputTokens?} —— 计算"vs 直接 A"基线
 * @returns {object} KPI 对象
 */
export function taskKpi(agg, opts = {}) {
  const { nodes, attempts, usage, decisions } = agg
  const task = agg.task ?? null

  const aCalls = usage.filter((u) => u.role === ROLES.A).length
  const aCost = sum(usage.filter((u) => u.role === ROLES.A).map((u) => u.cost ?? 0))
  const aByKind = aByKindOf(usage) // A 调用构成（可观测）
  const totalCost = sum(usage.map((u) => u.cost ?? 0))
  const aCostShare = totalCost > 0 ? aCost / totalCost : 0

  // 完成口径：complete/accepted（A 验收通过）与 console 化合并计；replaced/human_review 不计失败
  const isDone = (n) => ['complete', 'accepted'].includes(n.status)
  // compute（L0 引擎节点）计入叶子统计（确定性计算节点：自治/成功率口径一致）
  const isLeaf = (n) => n.type === 'executor' || n.type === 'compute'
  const leafNodes = nodes.filter((n) => isLeaf(n) && isDone(n))
  const leafTotal = nodes.filter((n) => isLeaf(n)).length
  const leverage = aCalls > 0 ? leafNodes.length / aCalls : (leafTotal > 0 ? leafTotal : 0)

  const completed = nodes.filter((n) => isDone(n)).length
  const failed = nodes.filter((n) => (n.status ?? '').startsWith('failed')).length
  const taskSuccessRate = leafNodes.length > 0
    ? leafNodes.length / Math.max(1, leafTotal)
    : completed > 0 ? completed / Math.max(1, completed + failed) : 0

  const costPerTask = totalCost
  // Cost/Successful Task 口径：按**成功任务**摊（此前误用完成节点数——多节点任务被摊薄，与命名不符）。
  // B6：非成功任务 → null（显示 '-'——此前返回 0 给"失败任务每成功成本 $0"的误导）；无任务时回退节点口径
  const costPerSuccessfulTask = task?.status === 'succeeded'
    ? totalCost
    : (task ? null : (completed > 0 ? totalCost / completed : null))

  // 策略效率
  const policyReuseRate = task ? (task.strategy_source === 'policy_reuse' ? 1 : 0) : 0
  const zeroExplorationRate = task ? (task.strategy_source === 'policy_reuse' ? 1 : 0) : 0

  // 模型使用分布（tier）
  const tierUsage = {}
  for (const u of usage) {
    const tier = u.tier ?? 'unknown'
    tierUsage[tier] = (tierUsage[tier] ?? 0) + 1
  }
  const upgrades = attempts.filter((a) => a.upgrade === true).length
  const fallbacks = attempts.filter((a) => a.fallback === true).length
  const upgradeRate = attempts.length > 0 ? upgrades / attempts.length : 0
  const fallbackRate = attempts.length > 0 ? fallbacks / attempts.length : 0

  // ── §7.1 策略/模型 KPI 补齐（收敛率/平均树深/缓存命中率——确定性可测纯聚合） ──
  // 收敛率：叶子节点达到终态（complete/accepted/failed/replaced）占比——任务树不"悬停"（pending 无限）比例
  const convergedLeaves = nodes.filter((n) => isLeaf(n) && ['complete', 'accepted', 'failed', 'replaced'].includes(n.status)).length
  const convergenceRate = leafTotal > 0 ? round4(convergedLeaves / leafTotal) : 0
  // 树深：全部节点 depth（root=0）均/最大——规划粒度观测（建议 3-4 层，安全边界 6 层）
  const depths = nodes.map((n) => Number(n.depth ?? 0))
  const avgTreeDepth = depths.length > 0 ? round4(depths.reduce((s, v) => s + v, 0) / depths.length) : 0
  const maxTreeDepth = depths.length > 0 ? Math.max(...depths) : 0
  // 缓存命中率：模型层尝试（tier≠L0/role≠L0——L0 引擎是确定性计算而非缓存候选）中 fromCache 占比（L1/L2 回放 0 成本 0 延迟）
  const modelAttempts = attempts.filter((a) => a.tier !== 'L0' && a.role !== ROLES.L0)
  const cacheHits = modelAttempts.filter((a) => a.fromCache === true).length
  const cacheHitRate = modelAttempts.length > 0 ? round4(cacheHits / modelAttempts.length) : 0

  const criticalErrors = attempts.filter((a) => a.critical === true).length
  const criticalErrorRate = attempts.length > 0 ? criticalErrors / Math.max(1, attempts.length) : 0

  // 最终质量：任务级记录 → 根节点质量 → 叶子节点质量均值（无 Gate2 时由 Gate1 自检派生）
  const leafQuality = () => {
    const scores = nodes
      .filter((n) => n.parentId)
      .map((n) => qualityScoreOf(n.quality) ?? (() => {
        // 历史任务节点无质量：回退到该节点最近一次尝试的 Gate1 自检派生分（幂等只读，不改数据）
        const att = attempts.filter((a) => a.nodeId === n.id).at(-1)
        return att?.selfCheck ? selfCheckQuality(att.selfCheck).overall : null
      })())
      .filter((v) => v != null)
    return scores.length > 0 ? scores.reduce((s, v) => s + v, 0) / scores.length : null
  }
  const finalQuality = qualityScoreOf(task?.quality) ?? qualityScoreOf(nodes.find((n) => !n.parentId)?.quality) ?? leafQuality()

  // 直接 A 基线估算（同任务输入 + 预期输出，用强模型价格）
  const directACost = estimateDirectACost(opts.directAModel, task, opts)

  // ── V8.0 §13 指标补齐 ──
  // 节点自治率（口径增强）：叶子终态 complete 且**无人工干预**——① 首个 attempt 即 complete；
  // ② recover 自动接管成功（存在后续自动 attempts（switch/retry/upgrade）且无 escalate/human 决策）同样计入自治——
  // 此前仅算①：恢复引擎自动闭环被排斥在自治外（低估；§14 ≥80% 验收口径失真）
  const byNode = new Map()
  for (const a of attempts) {
    if (!a?.nodeId) continue
    if (!byNode.has(a.nodeId)) byNode.set(a.nodeId, [])
    byNode.get(a.nodeId).push(a)
  }
  const byDec = new Map()
  for (const d of decisions) {
    if (!d?.nodeId) continue
    if (!byDec.has(d.nodeId)) byDec.set(d.nodeId, [])
    byDec.get(d.nodeId).push(d)
  }
  let autonomous = 0
  let firstOk = 0
  for (const n of nodes.filter((x) => isLeaf(x))) {
    if (n.status !== 'complete' && n.status !== 'accepted') continue
    const list = byNode.get(n.id) ?? []
    // 修复：首轮判定仅按 at 稳定排序（同毫秒保持写入序=真实时序；id 随机字符串字典序会翻转首轮判定）
    const first = [...list].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))[0]
    // **人工决策先行**：存在 escalate/human/failed 决策的节点绝不判自治——即使首轮恰好 success
    // （原修复旁路：首轮成功 fast-path 在人工检查之前 → 随机 id 翻转时 T0.3 被误计自治）
    const manual = (byDec.get(n.id) ?? []).some((d) => ['escalate', 'human'].includes(d.next_action) || d.status === 'failed')
    if (manual) continue
    if (first?.status === 'complete') { autonomous++; firstOk++; continue }
    // 恢复痕迹通用判据（attempts 无动作标记）——存在**非首轮、非多投票**的重执行尝试；
    // multi=true/repeat=true 属投票/重复不算恢复；recover 自动重跑/切换产生的 attempt 即普通单路径执行
    const autoRecovered = list.some((a) => a !== first && a.multi !== true)
    if (autoRecovered) autonomous++
  }
  const autonomyRate = leafTotal > 0 ? round4(autonomous / leafTotal) : 0
  const autonomousLeaves = autonomous
  // S 档成本占比（V8.0 §13 SCostShare ≤30% 验收依据；S=最强档，本注册表 tier=L3）
  const sCost = sum(usage.filter((u) => u.tier === 'L3').map((u) => u.cost ?? 0))
  const sShare = totalCost > 0 ? round4(sCost / totalCost) : 0
  // 投票与引擎计算（V8.0 §13 VotingEfficiency 支持数据：repeat 轮次/成本/引擎计算替代）
  const repeatAttempts = attempts.filter((a) => a.repeat === true)
  const repeatCost = sum(repeatAttempts.map((a) => a.cost ?? 0))
  const engineComputes = attempts.filter((a) => a.kind === 'statistics-compute' || a.kind === 'compute').length
  const paidSub = attempts.filter((a) => (a.cost ?? 0) > 0)
  const avgSubCost = paidSub.length > 0 ? sum(paidSub.map((a) => a.cost ?? 0)) / paidSub.length : 0
  const engineCostSaving = round6(avgSubCost * engineComputes) // 估算：每次引擎计算替代 1 次模型计数调用
  // 软缺陷纠偏（#2）：软纠偏次数/成功/封顶 + 硬恢复升级次数——观测恢复环成本与收敛
  const softCorrections = nodes.reduce((s, n) => s + Number(n.softDelegations ?? 0), 0)
  const softSucceeded = nodes.filter((n) => n.softSucceeded === true).length
  const softCapped = nodes.filter((n) => n.softCapped === true).length

  return {
    taskId: task?.id ?? agg.taskId,
    status: task?.status ?? 'unknown',
    cost: {
      total: round6(costPerTask),
      a: round6(aCost),
      aShare: round4(aCostShare),
      s: round6(sCost),
      sShare,
      perSuccessful: round6(costPerSuccessfulTask),
      directABaseline: round6(directACost),
      savingVsDirectA: round4(directACost > 0 ? 1 - totalCost / directACost : 0)
    },
    aCalls,
    aByKind, // A 成本构成（监督开销分解，）
    supervisorLeverage: round4(leverage),
    autonomyRate, // 节点自治率（口径；增强：含恢复自动接管成功、剔除人工 escalate 节点）
    autonomy: { leaves: leafTotal, firstOk, recovered: Math.max(0, autonomous - firstOk), autonomous },
    quality: { final: finalQuality ?? null, taskSuccessRate: round4(taskSuccessRate) },
    strategy: { policyReuse: policyReuseRate, zeroExploration: zeroExplorationRate },
    models: { tierUsage, upgradeRate: round4(upgradeRate), fallbackRate: round4(fallbackRate), sTierCost: round6(sCost) },
    voting: { repeatAttempts: repeatAttempts.length, repeatCost: round6(repeatCost), engineComputes, engineCostSaving },
    errors: { critical: criticalErrors, rate: round4(criticalErrorRate) },
    // §7.1 策略/模型 KPI（任务级）——收敛率/平均树深/缓存命中率
    convergence: { leaves: leafTotal, settled: convergedLeaves, rate: convergenceRate },
    tree: { avgDepth: avgTreeDepth, maxDepth: maxTreeDepth },
    cache: { hits: cacheHits, attempts: modelAttempts.length, hitRate: cacheHitRate },
    nodes: { total: nodes.length, leaf: leafTotal, completed: completed, failed: failed },
    recovery: { softCorrections, softSucceeded, softCapped, upgrades }
  }
}

/** 全量 KPI（跨任务汇总）。 */
export function globalKpi(stores) {
  const tasks = stores.query('tasks', () => true)
  const usage = stores.query('usage', () => true)
  const attempts = stores.query('attempts', () => true)
  const decisions = stores.query('decisions', () => true)
  const policies = stores.query('policies', () => true)
  // 模板家族聚合（纯函数，与 service.policyFamilies 同源，避免 KPI 与匹配口径漂移）
  const familyAgg = policyFamilies(policies)
  // ── 单遍聚合节点（收敛率/树深/缓存/监督杠杆）──
  // 原实现先多次 filter 叶子/收敛/完成/深度，再全量查 nodes；这里一次遍历产出一致口径。
  const gNodes = stores.query('nodes', () => true)
  const gLeaf = []
  let gLeafCount = 0
  let gSettled = 0
  let leafCompleted = 0
  let depthSum = 0
  let gMaxDepth = 0
  for (const n of gNodes) {
    const depth = Number(n.depth ?? 0)
    depthSum += depth
    if (depth > gMaxDepth) gMaxDepth = depth
    if (n.type === 'executor' || n.type === 'compute') {
      gLeaf.push(n)
      gLeafCount += 1
      if (['complete', 'accepted', 'failed', 'replaced'].includes(n.status)) gSettled += 1
      // 完成口径与 taskKpi 对齐：验收通过的 accepted 与执行完成的 complete 都算已完成叶子；
      // 旧实现只数 complete，导致经过 Gate3 验收的任务在全局监督杠杆里被算成 0 产出。
      if (n.status === 'complete' || n.status === 'accepted') leafCompleted += 1
    }
  }
  const gAvgDepth = gNodes.length > 0 ? round4(depthSum / gNodes.length) : 0
  // ── 单遍聚合 attempts（tier 分布/升级回退/缓存/投票/引擎计算/付费子调用/节点索引）──
  const gTier = {}
  let gUpgrades = 0
  let gFallbacks = 0
  let gModelAttempts = 0
  let gCacheHits = 0
  let repeatCount = 0
  let repeatCost = 0
  let engineComputes = 0
  let paidSubCount = 0
  let paidSubCost = 0
  const byNode = new Map()
  const finiteCost = (v) => (Number.isFinite(v) ? v : 0)
  for (const a of attempts) {
    const tier = a.tier ?? 'unknown'
    gTier[tier] = (gTier[tier] ?? 0) + 1
    if (a.upgrade === true) gUpgrades += 1
    if (a.fallback === true) gFallbacks += 1
    if (a.tier !== 'L0' && a.role !== ROLES.L0) {
      gModelAttempts += 1
      if (a.fromCache === true) gCacheHits += 1
    }
    if (a.repeat === true) {
      repeatCount += 1
      repeatCost += finiteCost(a.cost)
    }
    if (a.kind === 'statistics-compute' || a.kind === 'compute') engineComputes += 1
    if ((a.cost ?? 0) > 0) {
      paidSubCount += 1
      paidSubCost += finiteCost(a.cost)
    }
    if (a?.nodeId) {
      let list = byNode.get(a.nodeId)
      if (!list) byNode.set(a.nodeId, (list = []))
      list.push(a)
    }
  }
  // 主模型成本去重口径（全对话自动统计后）：有 conversation 总账的会话取总账，否则明细 Σ。
  const { aCost, aTokens, aCalls } = aAggregateOf(usage)
  // ── 单遍聚合 usage：子模型成本/token、S 档成本、A 构成（与 aByKindOf 同口径）──
  let subCost = 0
  let subTokens = 0
  let sCost = 0
  const aByKind = {}
  for (const u of usage) {
    if (u.role === ROLES.A) {
      const kind = A_TOOL_KINDS.has(u.kind) ? u.kind : (u.kind === 'conversation' ? 'conversation' : (u.kind ?? 'tool'))
      const cur = aByKind[kind] ?? { calls: 0, cost: 0 }
      cur.calls += 1
      cur.cost = round6((cur.cost ?? 0) + (u.cost ?? 0))
      aByKind[kind] = cur
    } else {
      subCost += finiteCost(u.cost)
      subTokens += tokensTotal(u)
    }
    if (u.tier === 'L3') sCost += finiteCost(u.cost)
  }
  const aByKindSorted = Object.fromEntries(Object.entries(aByKind).sort((a, b) => (b[1].cost ?? 0) - (a[1].cost ?? 0)))
  const totalCost = subCost + aCost
  const avgSubCost = paidSubCount > 0 ? paidSubCost / paidSubCount : 0
  // ── 单遍聚合任务（成功数/策略复用/STOP/降级/四池预算）──
  let tasksCompleted = 0
  let policyReuseTasks = 0
  const stops = { stop1: 0, stop2: 0, stop3: 0, stop4: 0 }
  const poolAgg = { plan: { alloc: 0, used: 0 }, exec: { alloc: 0, used: 0 }, quality: { alloc: 0, used: 0 }, emergency: { alloc: 0, used: 0 } }
  let degradedTasks = 0
  for (const t of tasks) {
    if (t.status === 'succeeded') tasksCompleted += 1
    if (t.strategy_source === 'policy_reuse') policyReuseTasks += 1
    if (t.degraded === true) degradedTasks++
    const code = t.stop?.code ?? null
    if (code === 'STOP-1') stops.stop1++
    else if (code === 'STOP-2') stops.stop2++
    else if (code === 'STOP-3') stops.stop3++
    else if (code === 'STOP-4') stops.stop4++
    // 四池实际 vs 分配（任务预算快照聚合——执行期池审计）
    for (const k of ['plan', 'exec', 'quality', 'emergency']) {
      poolAgg[k].alloc += t.budget?.pools?.[k] ?? 0
      poolAgg[k].used += t.budget?.used?.[k] ?? 0
    }
  }
  const pools = Object.fromEntries(Object.entries(poolAgg).map(([k, v]) => [k, { alloc: round6(v.alloc), used: round6(v.used), ratio: v.alloc > 0 ? round4(v.used / v.alloc) : null }]))
  const overUsed = Object.entries(pools).filter(([, v]) => v.ratio !== null && v.ratio > 1).map(([k]) => k)
  // 决策索引（自治率：人工 escalate/human/failed 决策排除）——只建一次，替代旧 autonomy 段再扫 nodes/attempts
  const byDec = new Map()
  for (const d of decisions) {
    if (!d?.nodeId) continue
    let list = byDec.get(d.nodeId)
    if (!list) byDec.set(d.nodeId, (list = []))
    list.push(d)
  }
  let autonomous = 0
  let firstOk = 0
  for (const n of gLeaf) {
    if (n.status !== 'complete' && n.status !== 'accepted') continue
    const list = byNode.get(n.id) ?? []
    const first = [...list].sort((a, b) => String(a.at ?? '').localeCompare(String(b.at ?? '')))[0]
    const manual = (byDec.get(n.id) ?? []).some((d) => ['escalate', 'human'].includes(d.next_action) || d.status === 'failed')
    if (manual) continue
    if (first?.status === 'complete') { autonomous += 1; firstOk += 1; continue }
    const autoRecovered = list.some((a) => a !== first && a.multi !== true)
    if (autoRecovered) autonomous += 1
  }
  const autonomyRate = gLeafCount > 0 ? round4(autonomous / gLeafCount) : 0

  return {
    tasks: { total: tasks.length, completed: tasksCompleted },
    cost: {
      total: round6(totalCost),
      a: round6(aCost),
      sub: round6(subCost),
      aShare: totalCost > 0 ? round4(aCost / totalCost) : 0,
      s: round6(sCost),
      sShare: totalCost > 0 ? round4(sCost / totalCost) : 0,
      // Cost/Successful Task（全局）：按成功任务摊（tasksCompleted）
      // B6：分母 0（无成功任务）→ null（此前 0——"每成功任务成本 $0"误导）
      perSuccessful: tasksCompleted > 0 ? round6(totalCost / tasksCompleted) : null
    },
    tokens: {
      a: Math.round(aTokens),
      sub: Math.round(subTokens)
    },
    aCalls,
    aByKind: aByKindSorted, // 全局 A 成本构成（单遍聚合，与 aByKindOf 同口径）
    supervisorLeverage: aCalls > 0 ? round4(leafCompleted / aCalls) : 0,
    strategy: {
      policyReuseRate: tasks.length > 0 ? round4(policyReuseTasks / tasks.length) : 0,
      zeroExplorationRate: tasks.length > 0 ? round4(policyReuseTasks / tasks.length) : 0,
      policies: policies.length,
      // 模板家族指标——同指纹多版本（灰度演进）家族数/版本数/当前最优（与 matchStrategy 同口径）
      families: familyAgg.length,
      multiVersion: familyAgg.filter((f) => f.versionCount > 1).length,
      failurePatterns: stores.query('failure_patterns', () => true).length
    },
    models: {
      attempts: attempts.length,
      decisions: decisions.length,
      // §7.1 全局模型使用分布（L0/B/C/L3）与升级/回退率
      tierUsage: gTier,
      upgradeRate: attempts.length > 0 ? round4(gUpgrades / attempts.length) : 0,
      fallbackRate: attempts.length > 0 ? round4(gFallbacks / attempts.length) : 0
    },
    // §7.1 全局口径——收敛率/平均树深/缓存命中率
    convergence: { leaves: gLeafCount, settled: gSettled, rate: gLeafCount > 0 ? round4(gSettled / gLeafCount) : 0 },
    tree: { avgDepth: gAvgDepth, maxDepth: gMaxDepth },
    cache: { hits: gCacheHits, attempts: gModelAttempts, hitRate: gModelAttempts > 0 ? round4(gCacheHits / gModelAttempts) : 0 },
    // V8.0 §13 指标补齐（全局口径，与 taskKpi 同定义）
    autonomyRate,
    voting: {
      repeatAttempts: repeatCount,
      repeatCost: round6(repeatCost),
      engineComputes,
      engineCostSaving: round6(avgSubCost * engineComputes) // 估算：每次引擎计算替代 1 次模型计数调用
    },
    // 预算审计（STOP-1~4 触发率 + 降级任务数 + 四池实际 vs 分配/超支池）
    // 池失衡可执行建议（先测量→可行动）
    budget: { stops, degradedTasks, pools, overUsed, advice: budgetAdviceOf(pools, stops, degradedTasks, overUsed) }
  }
}

/**
 * 主模型（A）聚合（会话级去重）：有 conversation 总账的会话取总账（否则双计），
 * 无 conversation 的记录取明细兜底；返回 { aCost, aTokens, aCalls }。
 * 供 globalKpi 与 timelinePayload 共用，确保顶部卡片与趋势图口径一致。
 */
export function aAggregateOf(usage) {
  const tokensTotal = (u) => ((u.tokens?.input ?? 0) + (u.tokens?.output ?? 0))
  // 会话聚合（无 sessionId 的历史记录按 model+kind 兜底分组，避免误去重）。
  // 不创建中间数组：大 usage 日志（全对话累计）下旧实现 filter + 每组 push + 多次 sum 会产生大量短命对象；
  // 这里单遍累计 conversation 总账与 detail 明细，语义与旧实现逐项一致。
  const groups = new Map()
  const finite = (v) => (Number.isFinite(v) ? v : 0)
  for (const u of usage) {
    if (u.role !== ROLES.A) continue
    const key = u.sessionId ?? 'hist:' + (u.model ?? '') + ':' + (u.kind ?? '')
    let g = groups.get(key)
    if (!g) {
      g = { convN: 0, convCost: 0, convTokens: 0, detN: 0, detCost: 0, detTokens: 0 }
      groups.set(key, g)
    }
    if (u.kind === 'conversation') {
      g.convN += 1
      g.convCost += finite(u.cost)
      g.convTokens += tokensTotal(u)
    } else {
      g.detN += 1
      g.detCost += finite(u.cost)
      g.detTokens += tokensTotal(u)
    }
  }
  let aCost = 0, aTokens = 0, aCalls = 0
  for (const g of groups.values()) {
    if (g.convN > 0) {
      // 总账优先：conversation Σ 为该会话真实 A 成本；明细不计（避免双计）
      aCost += g.convCost
      aTokens += g.convTokens
    } else {
      aCost += g.detCost
      aTokens += g.detTokens
    }
    // B5：aCalls = A 工具调用数（明细行）——conversation 是 settle 记账行不是"调用"，
    // 此前长驻会话被每 60s 结算行虚增 → supervisorLeverage 被稀释失真；成本去重分支不影响调用计数
    aCalls += g.detN
  }
  return { aCost, aTokens, aCalls }
}

/** 子模型（role ≠ A）成本合计。 */
export function subCostTotal(usage) {
  return sum(usage.filter((u) => u.role !== ROLES.A).map((u) => u.cost ?? 0))
}

/** 直接 A 基线成本估算：直接让 A 模型完成整任务（输入一次 + 预期输出）。
 * 委托 granularity.estimateDirectCost：85% 缓存命中折价（与 estimateACost 同口径）——
 * 此前按全价 input 计算，基线偏高 → savingVsDirectA 虚高。 */
function estimateDirectACost(model, task, opts) {
  if (!model) return 0
  const inputTokens = toNumber(task?.input_tokens) ?? toNumber(task?.profile?.input_tokens) ?? toNumber(opts.inputTokens) ?? 0
  const outputTokens = toNumber(task?.expected_output_tokens) ?? toNumber(task?.profile?.expected_output_tokens) ?? toNumber(opts.rootExpectedTokens) ?? 0
  return estimateDirectCost({ inputTokens, expectedTokens: outputTokens }, model.price ?? {})
}

function sum(values) {
  return values.reduce((acc, v) => acc + (Number.isFinite(v) ? v : 0), 0)
}

function toNumber(value) {
  return value !== undefined && value !== null && Number.isFinite(Number(value)) ? Number(value) : undefined
}
