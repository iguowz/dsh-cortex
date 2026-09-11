/**
 * 自优化闭环（观测 → 评估 → 优化）：把观测证据（KPI 报表 + 路由样本 + 队列统计 +
 * attempts/usage 派生统计 + 当前配置）转成**有界、带证据**的调参建议；仅在授权时（apply 模式
 * + 置信度门槛）才落到新配置对象上。
 *
 * 设计约束（与 engine 其它模块同风格）：
 *  - 纯函数 / 确定性 / **零 IO / 零模型调用**；除 `tuneLedgerRow` 的时间戳外无任何隐式状态；
 *  - **绝不改全局状态**：applyTunings 返回**新 config**，输入对象只读（无原地写入）；
 *  - **绝不臆测**：规则缺少所需证据（字段缺失/非有限数）时保持沉默——宁可不建议也不猜；
 *  - 有界：所有建议值经 TUNE_BOUNDS + step 吸附，越界即拒（apply 侧再钳制一次，双保险）；
 *  - 人机分工：默认为 **suggest**（只报不改，等 A/用户决定），apply 必须显式传 mode。
 * @module dsh-cortex/self-tune
 */

import { clamp01, round4 } from './util.js'

/**
 * 可调参数的数值边界。每个参数 `{ min, max, step }`：
 * 建议值一律吸附到 step 网格（浮点以 1e6 放大取整比对），超界直接拒绝——
 * 自优化是"慢旋钮"，单次只走一格（step），避免一次观测把系统推到极端。
 */
export const TUNE_BOUNDS = Object.freeze({
  maxParallel: Object.freeze({ min: 1, max: 8, step: 1 }),
  sensibleVotes: Object.freeze({ min: 2, max: 5, step: 1 }),
  cacheL2Threshold: Object.freeze({ min: 0.8, max: 0.95, step: 0.01 }),
  gate2AutoMinQuality: Object.freeze({ min: 0.7, max: 0.95, step: 0.05 }),
  maxSoftDelegations: Object.freeze({ min: 1, max: 5, step: 1 }),
  mqcThreshold: Object.freeze({ min: 0.05, max: 0.3, step: 0.01 }),
  driftPenaltyWeight: Object.freeze({ min: 0, max: 3, step: 0.5 }),
  probeBudgetDefaultShare: Object.freeze({ min: 0.3, max: 0.8, step: 0.05 })
})

/** 可调参数名（集合语义：命中即视为已知参数）。 */
export const TUNE_PARAMS = Object.freeze(Object.keys(TUNE_BOUNDS))

/**
 * 样本量门槛（导出以便 service/测试引用统一口径）：
 * 样本不足 = 噪声主导，此时规则**沉默**——比给出一个高置信度的错误建议更便宜。
 */
export const MIN_VOTE_SAMPLES = 20 // repeat 投票一致性样本（agreementRate）
export const MIN_CACHE_LOOKUPS = 50 // L2 语义查表次数（hitRate）
export const MIN_GATE2_MEASURES = 10 // Gate2 质量增量实测次数
export const MIN_SOFT_SAMPLES = 10 // 软缺陷纠偏样本（softSuccessRate）
export const MIN_PROBE_EXHAUSTIONS = 3 // 探针预算耗尽事件数

/** 规则判定阈值（集中声明，便于审计"凭什么这么调"）。 */
export const TUNE_THRESHOLDS = Object.freeze({
  queueUtilHigh: 0.85, // maxParallel 上调：队列利用率高
  queueWaitHighMs: 2000, // maxParallel 下调：平均等待
  execFailRateHigh: 0.15, // maxParallel 下调：执行失败率
  voteAgreeHigh: 0.9, // sensibleVotes 下调：弱模型已一致
  voteAgreeLow: 0.6, // sensibleVotes 上调：分歧大
  cacheHitLow: 0.1, // L2 阈值放宽（下调）
  cacheHitHigh: 0.5, // L2 阈值收紧（上调）
  cacheSuccessMin: 0.95, // 收紧 L2 前的成功率底线（避免回放陈旧内容）
  gate2SpendHigh: 0.2, // Gate2 花费占比高
  gate2DeltaMax: 0.05, // Gate2 质量增量小（花得多、买得少）
  successLow: 0.8, // 成功率低
  successHigh: 0.95, // 成功率高
  sShareHigh: 0.5, // S 档成本占比高
  sShareLow: 0.1, // S 档成本占比低
  softRecoveryHigh: 0.6, // 软纠偏成功率高
  softRecoveryLow: 0.2, // 软纠偏成功率低
  driftStartHigh: 0.15, // 漂移起始幅度大（未起跳，避免把噪声当漂移）
  driftMinLow: 0.05, // 漂移幅度 < 该值视为已平息（可回收惩罚系数）
  driftStartLow: 0.05, // 漂移起点小（惩罚系数太钝，没吃住漂移）
  driftQualityDrop: 0.85 // 漂移期间质量下限（低于此值才算"确实受影响"）
})

/**
 * 规则声明表（frozen）。每条规则：`{ id, param, label, requires, direction, why }`
 *  - `requires`：本规则消耗的证据字段名（顶层扁平键）——缺任一（或非有限数）即沉默；
 *  - `direction`：建议方向（'either' = 同一参数有上下两条独立规则，由 id 区分）；
 *  - `why`：人类可读的理由模板（可含 `{field}` 占位，由 buildProposal 填充真实观测值）。
 * 规则 id 稳定且语义化（含方向后缀）：既作 proposal.id，也作治理账本行的键，可跨版本追溯。
 */
export const TUNE_RULES = Object.freeze([
  {
    id: 'maxParallel-up',
    param: 'maxParallel',
    label: '并发上限上调',
    requires: ['queue.utilization', 'queue.avgWaitMs', 'exec.avgLatencyMs'],
    direction: 'up',
    why: '队列利用率 ≥{queue.utilization} 且平均等待/延迟仍可接受——并发上限是瓶颈，可抬一格'
  },
  {
    id: 'maxParallel-down',
    param: 'maxParallel',
    label: '并发上限下调',
    requires: ['queue.avgWaitMs', 'exec.failureRate'],
    direction: 'down',
    why: '平均等待 ≥{queue.avgWaitMs}ms 或执行失败率 ≥{exec.failureRate}——并发过高，回落一格更稳'
  },
  {
    id: 'sensibleVotes-down',
    param: 'sensibleVotes',
    label: '敏感投票轮次下调',
    requires: ['kpi.voting.agreementRate', 'samples.total'],
    direction: 'down',
    why: '重复投票一致率 ≥{kpi.voting.agreementRate}——弱模型彼此一致，投票是白花的钱'
  },
  {
    id: 'sensibleVotes-up',
    param: 'sensibleVotes',
    label: '敏感投票轮次上调',
    requires: ['kpi.voting.agreementRate', 'samples.total'],
    direction: 'up',
    why: '重复投票一致率 ≤{kpi.voting.agreementRate}——分歧大，多一轮投票买确定性'
  },
  {
    id: 'cacheL2Threshold-down',
    param: 'cacheL2Threshold',
    label: 'L2 语义缓存放宽',
    requires: ['kpi.cache.hitRate', 'samples.lookups'],
    direction: 'down',
    why: 'L2 命中率 ≤{kpi.cache.hitRate}——近重复判定过严，放宽一档提高复用'
  },
  {
    id: 'cacheL2Threshold-up',
    param: 'cacheL2Threshold',
    label: 'L2 语义缓存收紧',
    requires: ['kpi.cache.hitRate', 'kpi.taskSuccessRate', 'samples.lookups'],
    direction: 'up',
    why: 'L2 命中率 ≥{kpi.cache.hitRate} 且成功率 ≥{kpi.taskSuccessRate}——命中充足，收紧以防回放陈旧'
  },
  {
    id: 'gate2AutoMinQuality-up',
    param: 'gate2AutoMinQuality',
    label: 'Gate2 自动抽查门槛上调',
    requires: ['kpi.gate2.spendShare', 'kpi.gate2.qualityDelta', 'samples.gate2'],
    direction: 'up',
    why: 'Gate2 花费占比 ≥{kpi.gate2.spendShare} 而质量增量仅 {kpi.gate2.qualityDelta}——抽查买不到质量，少抽'
  },
  {
    id: 'mqcThreshold-up',
    param: 'mqcThreshold',
    label: 'MQC 升级门槛上调',
    requires: ['kpi.taskSuccessRate', 'kpi.costShare.s'],
    direction: 'up',
    why: '成功率 ≤{kpi.taskSuccessRate} 而 S 档成本占比 ≥{kpi.costShare.s}——升级不转化，抬高门槛止损'
  },
  {
    id: 'mqcThreshold-down',
    param: 'mqcThreshold',
    label: 'MQC 升级门槛下调',
    requires: ['kpi.taskSuccessRate', 'kpi.costShare.s', 'exec.failureRate'],
    direction: 'down',
    why: '成功率 ≥{kpi.taskSuccessRate}、S 档占比 ≤{kpi.costShare.s} 且失败率非极小——尚有廉价升级空间'
  },
  {
    id: 'maxSoftDelegations-up',
    param: 'maxSoftDelegations',
    label: '软纠偏委派上限上调',
    requires: ['exec.softSuccessRate', 'samples.soft'],
    direction: 'up',
    why: '软缺陷纠偏成功率 ≥{exec.softSuccessRate}——多给一次委派机会（纠偏在赚钱）'
  },
  {
    id: 'maxSoftDelegations-down',
    param: 'maxSoftDelegations',
    label: '软纠偏委派上限下调',
    requires: ['exec.softSuccessRate', 'samples.soft'],
    direction: 'down',
    why: '软缺陷纠偏成功率 ≤{exec.softSuccessRate}——纠偏在烧钱不收敛，收回一格'
  },
  {
    id: 'probeBudgetDefaultShare-up',
    param: 'probeBudgetDefaultShare',
    label: '探针默认预算份额上调',
    requires: ['probe.budgetExhausted', 'kpi.taskSuccessRate'],
    direction: 'up',
    why: '探针预算耗尽 {probe.budgetExhausted} 次且成功率 ≥{kpi.taskSuccessRate}——配额是瓶颈而非质量'
  },
  {
    id: 'driftPenaltyWeight-up',
    param: 'driftPenaltyWeight',
    label: '漂移惩罚系数上调',
    requires: ['kpi.drift.qualityDelta', 'kpi.drift.magnitude', 'kpi.drift.persistent'],
    direction: 'up',
    why: '质量漂移 {kpi.drift.qualityDelta}（幅度 {kpi.drift.magnitude}）且反复持续——漂移惩罚系数太软，抬一档让路由避让'
  },
  {
    id: 'driftPenaltyWeight-down',
    param: 'driftPenaltyWeight',
    label: '漂移惩罚系数回收',
    requires: ['kpi.drift.magnitude', 'kpi.taskSuccessRate'],
    direction: 'down',
    why: '漂移幅度 {kpi.drift.magnitude} 已平息且成功率 ≥{kpi.taskSuccessRate}——惩罚系数过重会误伤可用模型，回收一档'
  }
])

/** 证据字段取值器：把"散落的观测源"（kpi 报表 / queue 统计 / exec 统计 / 计数器）平铺成规则可读的扁平键。 */
const EVIDENCE_READERS = Object.freeze({
  'kpi.taskSuccessRate': (i) => num(i?.kpi?.quality?.taskSuccessRate ?? i?.kpi?.taskSuccessRate),
  'kpi.costShare.s': (i) => num(i?.kpi?.cost?.sShare),
  'kpi.cache.hitRate': (i) => num(i?.kpi?.cache?.hitRate),
  // 投票一致率：kpi.voting.agreementRate 优先，回退 kpi.voting.agreement（历史/别名口径）
  'kpi.voting.agreementRate': (i) => num(i?.kpi?.voting?.agreementRate ?? i?.kpi?.voting?.agreement),
  'kpi.gate2.spendShare': (i) => num(i?.kpi?.gate2?.spendShare),
  // 质量增量取**绝对值**：|ΔQ| 小（无论正负）都说明 Gate2 没区分度 → 该少抽
  'kpi.gate2.qualityDelta': (i) => {
    const d = num(i?.kpi?.gate2?.qualityDelta)
    return d === null ? null : Math.abs(d)
  },
  'queue.utilization': (i) => num(i?.queue?.utilization ?? i?.queue?.utilisation),
  'queue.avgWaitMs': (i) => num(i?.queue?.avgWaitMs),
  'exec.avgLatencyMs': (i) => num(i?.exec?.avgLatencyMs),
  'exec.failureRate': (i) => num(i?.exec?.failureRate),
  'exec.softSuccessRate': (i) => num(i?.exec?.softSuccessRate ?? i?.kpi?.recovery?.softSuccessRate),
  'samples.total': (i) => num(i?.samples?.total),
  'samples.lookups': (i) => num(i?.samples?.lookups),
  'samples.gate2': (i) => num(i?.samples?.gate2),
  'samples.soft': (i) => num(i?.samples?.soft),
  'probe.budgetExhausted': (i) => num(i?.probe?.budgetExhausted),
  'kpi.drift.qualityDelta': (i) => num(i?.kpi?.drift?.qualityDelta),
  'kpi.drift.magnitude': (i) => num(i?.kpi?.drift?.magnitude),
  // 持久化标志：显式布尔才成立（缺字段 → null = 证据缺失，规则沉默——不把"没测"当"不持续"）
  'kpi.drift.persistent': (i) => {
    const v = i?.kpi?.drift?.persistent
    return typeof v === 'boolean' ? (v ? 1 : 0) : null
  }
})

/**
 * 规则判定表：每条规则给出「触发条件 + 证据行 + 证据强度 evidenceStrength（0..1）」。
 * 返回 null = **不触发**（条件不满足 / 所需证据缺失 / 方向越界）——调用方据此沉默。
 * 表按 TUNE_RULES 同序排列（索引对齐），规则与判定分离：声明表只描述"是什么"，此处只描述"何时/多强"。
 * @param {object} e 证据行（EVIDENCE_READERS 解析结果）
 * @param {object} cfg 当前配置（用于读"从哪调"）
 * @returns {null | {evidence: object, strength: number, why: string}}
 */
const RULE_CHECKS = Object.freeze({
  // ① 并发上调：队列吃紧（利用率高）+ 等待与延迟都还可接受 → 并发是瓶颈
  //    evidenceStrength = 利用率超出量（0.85→0，1.0→1）
  'maxParallel-up': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['queue.utilization'] < T.queueUtilHigh) return null
    if (e['queue.avgWaitMs'] >= T.queueWaitHighMs) return null // 已在排队积压 → 交给下调规则，不在此抬并发
    if (e['exec.avgLatencyMs'] > T.queueWaitHighMs) return null // 单次延迟过高：抬并发只会放大积压
    return {
      evidence: { 'queue.utilization': e['queue.utilization'], 'queue.avgWaitMs': e['queue.avgWaitMs'], 'exec.avgLatencyMs': e['exec.avgLatencyMs'] },
      strength: clamp01((e['queue.utilization'] - T.queueUtilHigh) / (1 - T.queueUtilHigh)),
      why: `队列利用率 ${pct(e['queue.utilization'])}（≥${pct(T.queueUtilHigh)}）且平均等待 ${Math.round(e['queue.avgWaitMs'])}ms / 平均延迟 ${Math.round(e['exec.avgLatencyMs'])}ms 仍在可接受区间——并发上限是吞吐瓶颈，抬一格`
    }
  },
  // ② 并发下调：等待积压 或 失败率高（两种独立信号，任一成立即回落）——取较大强度
  'maxParallel-down': (e) => {
    const T = TUNE_THRESHOLDS
    const waitStrength = e['queue.avgWaitMs'] >= T.queueWaitHighMs ? clamp01((e['queue.avgWaitMs'] - T.queueWaitHighMs) / T.queueWaitHighMs) : 0
    const failStrength = e['exec.failureRate'] >= T.execFailRateHigh ? clamp01((e['exec.failureRate'] - T.execFailRateHigh) / T.execFailRateHigh) : 0
    const strength = Math.max(waitStrength, failStrength)
    if (strength <= 0) return null
    const reason = waitStrength >= failStrength
      ? `平均等待 ${Math.round(e['queue.avgWaitMs'])}ms ≥ ${T.queueWaitHighMs}ms——排队积压，并发回落一格`
      : `执行失败率 ${pct(e['exec.failureRate'])} ≥ ${pct(T.execFailRateHigh)}——高并发下失败率上升，回落一格`
    return { evidence: { 'queue.avgWaitMs': e['queue.avgWaitMs'], 'exec.failureRate': e['exec.failureRate'] }, strength, why: reason }
  },
  // ③/④ 投票轮次：一致率高 → 投票冗余（下调）；一致率低 → 需更多轮（上调）；样本不足一律沉默
  'sensibleVotes-down': (e) => {
    const s = sampleStrength(e['samples.total'], MIN_VOTE_SAMPLES)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['kpi.voting.agreementRate'] < T.voteAgreeHigh) return null
    return {
      evidence: { 'kpi.voting.agreementRate': e['kpi.voting.agreementRate'], 'samples.total': e['samples.total'] },
      strength: Math.max(clamp01((e['kpi.voting.agreementRate'] - T.voteAgreeHigh) / (1 - T.voteAgreeHigh)), s * 0.3),
      why: `重复投票一致率 ${pct(e['kpi.voting.agreementRate'])}（≥${pct(T.voteAgreeHigh)}，样本 ${e['samples.total']}）——弱模型彼此一致，投票轮次下调 1 省成本`
    }
  },
  'sensibleVotes-up': (e) => {
    const s = sampleStrength(e['samples.total'], MIN_VOTE_SAMPLES)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['kpi.voting.agreementRate'] > T.voteAgreeLow) return null
    return {
      evidence: { 'kpi.voting.agreementRate': e['kpi.voting.agreementRate'], 'samples.total': e['samples.total'] },
      strength: Math.max(clamp01((T.voteAgreeLow - e['kpi.voting.agreementRate']) / T.voteAgreeLow), s * 0.3),
      why: `重复投票一致率 ${pct(e['kpi.voting.agreementRate'])}（≤${pct(T.voteAgreeLow)}，样本 ${e['samples.total']}）——分歧大，投票轮次上调 1 买确定性`
    }
  },
  // ⑤/⑥ L2 语义缓存：命中过低 → 放宽（下调阈值）；命中很高且成功率高 → 收紧（防回放陈旧）
  'cacheL2Threshold-down': (e) => {
    const s = sampleStrength(e['samples.lookups'], MIN_CACHE_LOOKUPS)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['kpi.cache.hitRate'] > T.cacheHitLow) return null
    return {
      evidence: { 'kpi.cache.hitRate': e['kpi.cache.hitRate'], 'samples.lookups': e['samples.lookups'] },
      strength: Math.max(clamp01((T.cacheHitLow - e['kpi.cache.hitRate']) / T.cacheHitLow), s * 0.3),
      why: `L2 命中率 ${pct(e['kpi.cache.hitRate'])}（≤${pct(T.cacheHitLow)}，查表 ${e['samples.lookups']} 次）——近重复判定过严，阈值降一档提高复用`
    }
  },
  'cacheL2Threshold-up': (e) => {
    const s = sampleStrength(e['samples.lookups'], MIN_CACHE_LOOKUPS)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['kpi.cache.hitRate'] < T.cacheHitHigh) return null
    if (e['kpi.taskSuccessRate'] < T.cacheSuccessMin) return null // 无成功率背书绝不收紧（可能已在回放陈旧内容）
    return {
      evidence: { 'kpi.cache.hitRate': e['kpi.cache.hitRate'], 'kpi.taskSuccessRate': e['kpi.taskSuccessRate'], 'samples.lookups': e['samples.lookups'] },
      strength: Math.max(clamp01((e['kpi.taskSuccessRate'] - T.cacheSuccessMin) / (1 - T.cacheSuccessMin)), s * 0.3),
      why: `L2 命中率 ${pct(e['kpi.cache.hitRate'])}（≥${pct(T.cacheHitHigh)}）且成功率 ${pct(e['kpi.taskSuccessRate'])}——命中充足，阈值升一档防回放陈旧`
    }
  },
  // ⑦ Gate2：花得多（spendShare 高）而质量增量小（|ΔQ| ≤ 0.05）→ 少抽查（抬高自动抽查门槛）
  'gate2AutoMinQuality-up': (e) => {
    const s = sampleStrength(e['samples.gate2'], MIN_GATE2_MEASURES)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['kpi.gate2.spendShare'] < T.gate2SpendHigh) return null
    if (e['kpi.gate2.qualityDelta'] > T.gate2DeltaMax) return null
    return {
      evidence: { 'kpi.gate2.spendShare': e['kpi.gate2.spendShare'], 'kpi.gate2.qualityDelta': e['kpi.gate2.qualityDelta'], 'samples.gate2': e['samples.gate2'] },
      // 强度 = 花费超出量与增量贴合度均值（花得越多、增量越小 → 越确信该少抽）
      strength: clamp01(((e['kpi.gate2.spendShare'] - T.gate2SpendHigh) / (1 - T.gate2SpendHigh) + (1 - e['kpi.gate2.qualityDelta'] / T.gate2DeltaMax)) / 2),
      why: `Gate2 花费占比 ${pct(e['kpi.gate2.spendShare'])}（≥${pct(T.gate2SpendHigh)}）而质量增量仅 ${round4(e['kpi.gate2.qualityDelta'])}（≤${T.gate2DeltaMax}，实测 ${e['samples.gate2']} 次）——抽查买不到质量，自动抽查门槛抬一档`
    }
  },
  // ⑧/⑨ MQC 升级门槛：成功率低 + S 档占比高 → 升级不转化（抬高止损）；反之（成功率高、S 便宜）→ 放下门槛薅廉价升级
  'mqcThreshold-up': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['kpi.taskSuccessRate'] > T.successLow) return null
    if (e['kpi.costShare.s'] < T.sShareHigh) return null
    return {
      evidence: { 'kpi.taskSuccessRate': e['kpi.taskSuccessRate'], 'kpi.costShare.s': e['kpi.costShare.s'] },
      strength: clamp01(((T.successLow - e['kpi.taskSuccessRate']) / T.successLow + (e['kpi.costShare.s'] - T.sShareHigh) / (1 - T.sShareHigh)) / 2),
      why: `成功率 ${pct(e['kpi.taskSuccessRate'])}（≤${pct(T.successLow)}）而 S 档成本占比 ${pct(e['kpi.costShare.s'])}（≥${pct(T.sShareHigh)}）——升级没转化成质量，MQC 门槛抬一档止损`
    }
  },
  'mqcThreshold-down': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['kpi.taskSuccessRate'] < T.successHigh) return null
    if (e['kpi.costShare.s'] > T.sShareLow) return null
    if (!(e['exec.failureRate'] > 0)) return null // 失败率**极小/为零**→无可救；要求确有可修失败
    return {
      evidence: { 'kpi.taskSuccessRate': e['kpi.taskSuccessRate'], 'kpi.costShare.s': e['kpi.costShare.s'], 'exec.failureRate': e['exec.failureRate'] },
      strength: clamp01(((e['kpi.taskSuccessRate'] - T.successHigh) / (1 - T.successHigh) + (T.sShareLow - e['kpi.costShare.s']) / T.sShareLow) / 2),
      why: `成功率 ${pct(e['kpi.taskSuccessRate'])}（≥${pct(T.successHigh)}）、S 档占比 ${pct(e['kpi.costShare.s'])}（≤${pct(T.sShareLow)}）且仍有 ${pct(e['exec.failureRate'])} 失败可修——MQC 门槛降一档，允许廉价升级`
    }
  },
  // ⑩/⑪ 软缺陷纠偏上限：纠偏成功率高 → 多给一次（在赚钱）；成功率低 → 收回一格（烧钱不收敛）
  'maxSoftDelegations-up': (e) => {
    const s = sampleStrength(e['samples.soft'], MIN_SOFT_SAMPLES)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['exec.softSuccessRate'] < T.softRecoveryHigh) return null
    return {
      evidence: { 'exec.softSuccessRate': e['exec.softSuccessRate'], 'samples.soft': e['samples.soft'] },
      strength: Math.max(clamp01((e['exec.softSuccessRate'] - T.softRecoveryHigh) / (1 - T.softRecoveryHigh)), s * 0.3),
      why: `软缺陷纠偏成功率 ${pct(e['exec.softSuccessRate'])}（≥${pct(T.softRecoveryHigh)}，样本 ${e['samples.soft']}）——纠偏在赚钱，委派上限加 1`
    }
  },
  'maxSoftDelegations-down': (e) => {
    const s = sampleStrength(e['samples.soft'], MIN_SOFT_SAMPLES)
    if (s <= 0) return null
    const T = TUNE_THRESHOLDS
    if (e['exec.softSuccessRate'] > T.softRecoveryLow) return null
    return {
      evidence: { 'exec.softSuccessRate': e['exec.softSuccessRate'], 'samples.soft': e['samples.soft'] },
      strength: Math.max(clamp01((T.softRecoveryLow - e['exec.softSuccessRate']) / T.softRecoveryLow), s * 0.3),
      why: `软缺陷纠偏成功率 ${pct(e['exec.softSuccessRate'])}（≤${pct(T.softRecoveryLow)}，样本 ${e['samples.soft']}）——纠偏烧钱不收敛，委派上限收回 1`
    }
  },
  // ⑫ 探针默认预算份额：耗尽事件多次发生且成功率仍高 → 配额是瓶颈（不是质量问题），上调份额
  'probeBudgetDefaultShare-up': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['probe.budgetExhausted'] < MIN_PROBE_EXHAUSTIONS) return null
    if (e['kpi.taskSuccessRate'] < T.voteAgreeHigh) return null // 0.9：成功率高才敢把预算挪给探针
    return {
      evidence: { 'probe.budgetExhausted': e['probe.budgetExhausted'], 'kpi.taskSuccessRate': e['kpi.taskSuccessRate'] },
      strength: clamp01((e['probe.budgetExhausted'] - MIN_PROBE_EXHAUSTIONS) / (MIN_PROBE_EXHAUSTIONS * 2)),
      why: `探针预算耗尽 ${e['probe.budgetExhausted']} 次（≥${MIN_PROBE_EXHAUSTIONS}）且任务成功率 ${pct(e['kpi.taskSuccessRate'])}——探针配额是瓶颈而非质量问题，默认份额抬一档`
    }
  },
  // ⑬/⑭ 漂移惩罚系数（router 评分吸收项 quality×(1+delta×w)）：
  // 漂移**持续**（persistent=true）且起点幅度大（|ΔQ| ≥ 0.15）→ 系数太软，抬高让路由避让；
  // 漂移已平息（幅度 < 0.05）且成功率仍高 → 系数过重会误伤可用模型，回收一档
  'driftPenaltyWeight-up': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['kpi.drift.qualityDelta'] > -T.driftStartHigh) return null // 漂移起点太小：可能只是噪声
    if (e['kpi.drift.magnitude'] < T.driftStartHigh) return null
    if (e['kpi.drift.persistent'] !== 1) return null // 非持续漂移 → 沉默（不惩罚一次性波动）
    return {
      evidence: { 'kpi.drift.qualityDelta': e['kpi.drift.qualityDelta'], 'kpi.drift.magnitude': e['kpi.drift.magnitude'], 'kpi.drift.persistent': true },
      // 强度 = 漂移幅度超出起点量的比例（越深越确信该加大惩罚）
      strength: clamp01((e['kpi.drift.magnitude'] - T.driftStartHigh) / T.driftStartHigh),
      why: `质量漂移 ΔQ=${round4(e['kpi.drift.qualityDelta'])}（幅度 ${round4(e['kpi.drift.magnitude'])}，持续存在）——漂移惩罚系数偏软，抬一档让路由主动避让退化模型`
    }
  },
  'driftPenaltyWeight-down': (e) => {
    const T = TUNE_THRESHOLDS
    if (e['kpi.drift.magnitude'] >= T.driftMinLow) return null
    if (e['kpi.taskSuccessRate'] < T.voteAgreeHigh) return null // 0.9：成功率高才敢回收惩罚（否则可能只是没测出来）
    return {
      evidence: { 'kpi.drift.magnitude': e['kpi.drift.magnitude'], 'kpi.taskSuccessRate': e['kpi.taskSuccessRate'] },
      // 强度 = 漂移平息程度（幅度越接近 0 越确信惩罚已无必要）
      strength: clamp01(1 - e['kpi.drift.magnitude'] / T.driftMinLow),
      why: `漂移幅度 ${round4(e['kpi.drift.magnitude'])}（<${T.driftMinLow}）且任务成功率 ${pct(e['kpi.taskSuccessRate'])}——惩罚系数过重会误伤可用模型，回收一档`
    }
  }
})

/**
 * 收集可调建议（**只建议，不改任何状态**）。
 *
 * 置信度公式（确定性、可审计，落在 [0,1]）：
 *   confidence = clamp01(0.4 + 0.4 × evidenceStrength + 0.2 × sampleFactor)
 *   - evidenceStrength：规则自定义的"离阈值多远"（0..1，越远越确信）；
 *   - sampleFactor：样本量因子 `clamp01((n − nMin) / (2·nMin))`，n<nMin 的规则直接沉默；
 *     规则若不消费样本证据 → sampleFactor = 1（不因"无样本"而平白降置信度）。
 *   基线 0.4 表示"有证据但没到强证据"；两项各占 0.4/0.2 权重，故无样本规则上限 0.8、
 *   有样本且样本充足时可达 1.0——apply 默认门槛 0.7 因此要求"证据中等以上"。
 *
 * 排序：confidence 降序 → param 升序（同置信度按参数名，保证跨进程/跨运行完全确定）。
 * @param {object} input 观测证据：`{kpi, queue, exec, samples, probe}`（缺项=该证据不可用）
 * @param {object} [cfg] 当前配置（读 from 值；仅读不写）
 * @returns {Array<object>} proposals
 */
export function proposeTunings(input, cfg = {}) {
  const evidence = readEvidence(input)
  const config = cfg && typeof cfg === 'object' ? cfg : {}
  const proposals = []
  for (const rule of TUNE_RULES) {
    if (!hasEvidence(rule.requires, evidence)) continue // 证据不全 → 沉默（绝不猜）
    const hit = RULE_CHECKS[rule.id]?.(evidence)
    if (!hit) continue // 条件不满足 → 沉默
    const from = num(config[rule.param]) // 配置里没有当前值 → 无法计算"从哪调"，跳过（不臆造 from）
    if (from === null) continue
    const to = snapToBounds(from, rule.direction === 'up' ? 1 : -1, rule.param)
    if (to === null || to === from) continue // 已到边界 / 越界 → 无建议（边界本身是"该参数不该再动"的证据）
    const sampleFactor = sampleFactorOf(rule, evidence)
    proposals.push(buildProposal({
      id: rule.id,
      param: rule.param,
      from,
      to,
      direction: rule.direction,
      confidence: confidenceOf(hit.strength, sampleFactor),
      evidence: hit.evidence,
      why: hit.why
    }))
  }
  return sortProposals(proposals)
}

/**
 * 应用建议（**返回新配置，绝不修改输入**）。
 *  - mode 'suggest'（默认）：全部进 skipped（reason='suggest-mode'）——建议不动配置，等人工/A 决定；
 *  - mode 'apply'：仅应用 confidence ≥ minConfidence 的建议，逐条按 TUNE_BOUNDS 钳制（保留 step 对齐），
 *    最多改 maxChangesPerRun 条；未知参数/越界/未达门槛/超限分别记录 reason。
 * @param {object} config 当前配置（只读）
 * @param {Array} proposals proposeTunings 结果（或手工构造的同形对象）
 * @param {object} [opts] { mode, minConfidence, maxChangesPerRun }
 * @returns {{config: object, applied: Array, skipped: Array, mode: string}}
 */
export function applyTunings(config, proposals, opts = {}) {
  const mode = opts.mode === 'apply' ? 'apply' : 'suggest'
  const base = config && typeof config === 'object' ? config : {}
  const list = Array.isArray(proposals) ? proposals.filter(Boolean) : []
  const applied = []
  const skipped = []
  // 建议模式：一个都不落——"观测-评估"与"优化"必须显式分开（这是整个模块的安全阀）
  if (mode !== 'apply') {
    for (const p of list) skipped.push({ id: p.id ?? null, param: p.param ?? null, from: p.from ?? null, to: p.to ?? null, confidence: num(p.confidence) ?? 0, reason: 'suggest-mode' })
    // 浅拷贝：即使 suggest 也返回新对象（调用方拿到的永远是"未变的新配置"，杜绝误用它做原地修改）
    return { config: { ...base }, applied, skipped, mode }
  }
  const minConfidence = Number.isFinite(Number(opts.minConfidence)) ? Number(opts.minConfidence) : 0.7
  const maxChangesPerRun = Number.isFinite(Number(opts.maxChangesPerRun)) ? Math.max(0, Math.floor(Number(opts.maxChangesPerRun))) : 3
  const next = { ...base }
  for (const p of list) {
    const confidence = num(p.confidence) ?? 0
    const id = p.id ?? null
    const param = p.param ?? null
    const from = num(base[param])
    // ① 未知参数：config 里没有该数值键（或非数值）→ 无从应用（保护：绝不写入配置里不存在的键）
    if (!param || from === null) {
      skipped.push({ id, param, from: p.from ?? null, to: p.to ?? null, confidence, reason: 'unknown-param' })
      continue
    }
    // ② 置信度门槛：未达门槛的建议只记录不改（默认 0.7＝证据中等以上）
    if (confidence < minConfidence) {
      skipped.push({ id, param, from, to: p.to ?? null, confidence, reason: 'low-confidence' })
      continue
    }
    // ③ 单轮改动条数上限：防止一次自优化同时动多个旋钮（无法归因，出事难回滚）
    if (applied.length >= maxChangesPerRun) {
      skipped.push({ id, param, from, to: p.to ?? null, confidence, reason: 'limit' })
      continue
    }
    // ④ 边界钳制（第二道保险：propose 已吸附，外部直接构造/手改的 proposal 也要被钳住）
    const target = clampToBounds(p.to, param)
    if (target === null) {
      skipped.push({ id, param, from, to: p.to ?? null, confidence, reason: 'out-of-bounds' })
      continue
    }
    // ⑤ 钳制后与现值相等（含"已是边界值"）→ 无实际变化，不记账（avoid 空变更污染账本）
    if (target === from) {
      skipped.push({ id, param, from, to: target, confidence, reason: 'no-change' })
      continue
    }
    next[param] = target
    applied.push({ param, from, to: target, confidence, why: p.why ?? '' })
  }
  return { config: next, applied, skipped, mode }
}

/**
 * 治理/自优化账本行（service 负责持久化，这里只造行）。
 * @param {object} proposal 建议（proposeTunings 的元素）
 * @param {object} [outcome] applyTunings 对该建议的处置 {applied?, reason?}——service 侧决定
 * @returns {object} 账本行（含 ISO 时间戳；字段与 governance ledger 行同风格）
 */
export function tuneLedgerRow(proposal, outcome) {
  const p = proposal && typeof proposal === 'object' ? proposal : {}
  return {
    id: p.id ?? null,
    param: p.param ?? null,
    from: p.from ?? null,
    to: p.to ?? null,
    direction: p.direction ?? null,
    confidence: num(p.confidence) ?? 0,
    evidence: p.evidence && typeof p.evidence === 'object' ? { ...p.evidence } : {},
    why: p.why ?? '',
    applied: outcome?.applied === true,
    reason: outcome?.reason ?? null,
    at: new Date().toISOString()
  }
}

/**
 * CLI/控制台渲染载荷。
 * @param {Array} proposals 建议列表
 * @param {object} [cfg] { minConfidence }
 * @returns {{count, byParam, top, threshold, note}}
 */
export function selfTuneReport(proposals, cfg = {}) {
  const list = sortProposals(Array.isArray(proposals) ? proposals.filter(Boolean) : [])
  const counts = new Map()
  for (const p of list) {
    if (p?.param) counts.set(p.param, (counts.get(p.param) ?? 0) + 1)
  }
  const byParam = Object.fromEntries([...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
  return {
    count: list.length,
    byParam,
    top: list.slice(0, 5),
    threshold: Number.isFinite(Number(cfg?.minConfidence)) ? Number(cfg.minConfidence) : 0.7,
    note: '自优化默认为 suggest（只报不改）：以上建议均不修改任何配置，须显式 apply 模式且置信度达阈值（threshold）才落到新配置对象；单轮最多改动数受限，越界值按边界钳制。'
  }
}

// ─────────────────────── 内部工具（纯函数） ───────────────────────

/** 可调建议对象（统一形状；bounded 恒为 true——所有建议都经边界吸附，不存在无界建议）。 */
function buildProposal({ id, param, from, to, direction, confidence, evidence, why }) {
  return {
    id,
    param,
    from,
    to,
    direction,
    confidence: clamp01(confidence),
    evidence: evidence && typeof evidence === 'object' ? { ...evidence } : {},
    why: why ?? '',
    bounded: true
  }
}

/** 证据行解析：全部字段经 num 归一（缺失/非有限 → null，规则据此沉默）。 */
function readEvidence(input) {
  const out = {}
  for (const key of Object.keys(EVIDENCE_READERS)) out[key] = EVIDENCE_READERS[key](input)
  return out
}

/** requires 全命中（全部为有限数）才算证据齐备。 */
function hasEvidence(requires, evidence) {
  for (const key of requires ?? []) {
    if (num(evidence[key]) === null) return false
  }
  return true
}

/**
 * 样本因子：`clamp01((n − nMin) / (2·nMin))`，n ≤ nMin → 0（该规则整体沉默）。
 * 不消费样本证据的规则 → 1（有观测即视为样本充分，不因缺少计数而降低置信度）。
 */
function sampleFactorOf(rule, evidence) {
  const keys = (rule.requires ?? []).filter((k) => String(k).startsWith('samples.'))
  if (keys.length === 0) return 1
  let min = null
  for (const k of keys) {
    const v = num(evidence[k])
    if (v === null) return 0
    min = min === null ? v : Math.min(min, v)
  }
  const nMin = sampleMinOf(keys)
  if (nMin === null || min <= nMin) return 0
  return clamp01((min - nMin) / (2 * nMin))
}

/** 规则内联用的样本充分性（0=不足，1=远超最小样本）——与 sampleFactorOf 同一公式，保证口径一致。 */
function sampleStrength(n, nMin) {
  const v = num(n)
  if (v === null || !Number.isFinite(nMin) || nMin <= 0 || v <= nMin) return 0
  return clamp01((v - nMin) / (2 * nMin))
}

/** 样本字段 → 最小样本数（samples.total 复用 MIN_VOTE_SAMPLES 口径）。 */
function sampleMinOf(keys) {
  const map = {
    'samples.total': MIN_VOTE_SAMPLES,
    'samples.lookups': MIN_CACHE_LOOKUPS,
    'samples.gate2': MIN_GATE2_MEASURES,
    'samples.soft': MIN_SOFT_SAMPLES
  }
  let min = null
  for (const k of keys) {
    const v = map[k] ?? null
    if (v === null) return null
    min = min === null ? v : Math.max(min, v)
  }
  return min
}

/**
 * 置信度公式（见 proposeTunings 文档）：
 *   clamp01(0.4 + 0.4 × strength + 0.2 × sampleFactor)
 * 两项权重固定：证据强度主导（0.4），样本充分性辅助（0.2），基线 0.4 表示"有证据但未强"。
 */
function confidenceOf(strength, sampleFactor) {
  const s = clamp01(strength)
  const f = clamp01(sampleFactor)
  return clamp01(0.4 + 0.4 * s + 0.2 * f)
}

/**
 * 从 from 按方向走一格 step，并吸附到 step 网格；越界（或吸附后越界）→ null。
 * 走格而非"按强度跳多格"：自优化是慢旋钮，单次观测最多动一格——便于归因与回滚。
 */
function snapToBounds(from, sign, param) {
  const b = TUNE_BOUNDS[param]
  if (!b || !Number.isFinite(from)) return null
  // 按方向走一格后吸附到 step 网格：越界（已到边界）→ null，调用方据此不产建议
  const snapped = snapStep(from + sign * b.step, b.min, b.step)
  if (!Number.isFinite(snapped) || snapped < b.min - 1e-9 || snapped > b.max + 1e-9) return null
  return roundTo(snapped, decimalsOf(b.step))
}

/** 任意数值 → 吸附到 [min, min+step, …] 网格（step 缺失 → 原值）。 */
function snapStep(value, min, step) {
  if (!Number.isFinite(value)) return null
  if (!Number.isFinite(step) || step <= 0) return value
  const steps = Math.round((value - min) / step)
  return min + steps * step
}

/** 完全钳制：吸附 step 后夹到 [min, max]（apply 侧第二道保险）。 */
function clampToBounds(value, param) {
  const b = TUNE_BOUNDS[param]
  const v = num(value)
  if (!b || v === null) return null
  const snapped = snapStep(v, b.min, b.step)
  const clamped = Math.min(b.max, Math.max(b.min, snapped))
  return roundTo(snapStep(clamped, b.min, b.step), decimalsOf(b.step))
}

/**
 * 边界对齐校验（供测试与调用方复用）：值是否在 TUNE_BOUNDS 内且落在 step 网格上。
 * @returns {boolean}
 */
export function withinBounds(param, value) {
  const b = TUNE_BOUNDS[param]
  const v = num(value)
  if (!b || v === null) return false
  if (v < b.min - 1e-9 || v > b.max + 1e-9) return false
  const steps = (v - b.min) / b.step
  return Math.abs(steps - Math.round(steps)) < 1e-6
}

/** 排序：confidence 降序 → param 升序（同分同参按 id 升序，彻底确定）。 */
function sortProposals(list) {
  return [...list].sort((a, b) => {
    const dc = (num(b?.confidence) ?? 0) - (num(a?.confidence) ?? 0)
    if (dc !== 0) return dc
    const pa = String(a?.param ?? '')
    const pb = String(b?.param ?? '')
    if (pa !== pb) return pa < pb ? -1 : 1
    const ia = String(a?.id ?? '')
    const ib = String(b?.id ?? '')
    return ia < ib ? -1 : ia > ib ? 1 : 0
  })
}

/** 有限数取值（null/undefined/NaN/Infinity/非数值字符串 → null）。 */
function num(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
/** step 的小数位数（0.01 → 2，1 → 0）——吸附后按此取整，消除浮点尾巴。 */
function decimalsOf(v) {
  const s = String(v)
  const i = s.indexOf('.')
  return i < 0 ? 0 : s.length - i - 1
}

function roundTo(v, decimals) {
  const f = Math.pow(10, decimals)
  return Math.round(v * f) / f
}
function pct(v) {
  return Math.round((Number.isFinite(v) ? v : 0) * 1000) / 10 + '%'
}
