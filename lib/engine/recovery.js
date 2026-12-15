/**
 * 恢复引擎：失败原因标准化分类 → 恢复决策树 → 失败模式学习。
 * 与需求文档 4.7 一致：
 *   失败 → 瞬时错误？→ 重试
 *        → 模型能力不足？→ 切换同级模型
 *        → Prompt/上下文问题？→ 修正后重试
 *        → 任务粒度过粗？→ 继续拆分（递归）
 *        → 达到递归上限仍失败 → 升级 A
 *        → 高风险或多次失败 → 人工审核
 *
 * 失败原因标准化：TRANSIENT / MODEL_FAILURE / INPUT_FAILURE / PROMPT_FAILURE /
 * CONTEXT_FAILURE / TOOL_FAILURE / QUALITY_FAILURE / TASK_DECOMPOSITION_FAILURE / UNKNOWN_FAILURE
 *
 * 失败模式学习：每次恢复完成后更新 failure_patterns（次数/恢复成功数/最佳动作），
 * 后续同类失败优先采用历史最佳路径（置信度 = 成功数/次数）。
 * @module dsh-cortex/recovery
 */

/** 失败原因标准分类。 */
export const FAILURE_TYPES = Object.freeze({
  TRANSIENT: 'TRANSIENT',
  MODEL_FAILURE: 'MODEL_FAILURE',
  INPUT_FAILURE: 'INPUT_FAILURE',
  PROMPT_FAILURE: 'PROMPT_FAILURE',
  CONTEXT_FAILURE: 'CONTEXT_FAILURE',
  TOOL_FAILURE: 'TOOL_FAILURE',
  QUALITY_FAILURE: 'QUALITY_FAILURE',
  TASK_DECOMPOSITION_FAILURE: 'TASK_DECOMPOSITION_FAILURE',
  UNKNOWN_FAILURE: 'UNKNOWN_FAILURE'
})

/** 恢复动作。 */
export const RECOVERY_ACTIONS = Object.freeze({
  RETRY: 'retry',           // 同模型重试（瞬时错误）
  RETRY_PROMPT: 'retry_prompt', // 修正提示词后重试
  SWITCH: 'switch',         // 切换同级/其它模型
  DECOMPOSE: 'decompose',   // 继续拆分（粒度问题，需 A）
  ESCALATE: 'escalate',     // 升级强模型（A 介入）
  ATTEMPT_UPGRADE: 'attempt_upgrade', // 在本节点用更高 tier 重新执行
  HUMAN: 'human'            // 人工审核
})

/** 单节点默认上限（与需求文档递归安全边界一致）。 */
export const DEFAULT_RECOVERY_LIMITS = Object.freeze({
  maxRetryPerNode: 2,
  maxUpgrade: 2,
  maxReplan: 3,
  maxDepth: 6,
  humanFailCount: 3
})

/** 层级顺序（升级决策的合法档位；未知/缺失 tier 视为 L1，避免把 L0 当升级目标或原地 L3 升级）。 */
const TIER_ORDER = ['L0', 'L1', 'L2', 'L3']

/** 失败模式重放的最小样本/置信度门槛（防 1/1 噪声固化、旧模式无限重放）。 */
export const MIN_PATTERN_FAILURES = 3
export const MIN_PATTERN_CONFIDENCE = 0.5

/**
 * 媒体输入模态缺口：模型无图像等输入能力（selfCheck/evidence/诊断诚实声明），
 * 恢复应直接切换视觉候选（不绕拆解/升级——模型缺的是模态能力，不是任务粒度/质量）。
 */
export function mediaModalityGap(attempt) {
  if (!attempt || typeof attempt !== 'object') return false
  const text = [
    ...(Array.isArray(attempt.selfCheck?.missing) ? attempt.selfCheck.missing : []),
    attempt.selfCheck?.evidence ?? '', attempt.reason ?? '', attempt.diagnostic ?? '', attempt.error ?? ''
  ].join(' ').toLowerCase()
  return /不支持图像|无视觉|image-capable|image capability|lacks image|no vision|does not accept image|not accept image input/i.test(text)
}

/** 模型失败是否"能力不足"胜率：失败原因 + stopReason 综合判断。 */
function classifyFailure(attempt, gate) {
  const stopReason = attempt.stopReason
  const reason = attempt.reason ?? ''
  if (attempt.aborted || attempt.timedOut || activeTransientReason(attempt.error)) return FAILURE_TYPES.TRANSIENT
  if (stopReason === 'max-tokens') return FAILURE_TYPES.CONTEXT_FAILURE
  if (stopReason === 'refusal') return FAILURE_TYPES.MODEL_FAILURE
  if (stopReason === 'error') return reason ? FAILURE_TYPES.MODEL_FAILURE : FAILURE_TYPES.UNKNOWN_FAILURE
  // 语义缓存（cached-l2）回放的 complete 结果**未经本任务真实执行**——自检低置信/缺项
  // （confidence<0.9 或 missing 非空）意味着旧低质输出被回放（实机 mt5z2m6e：cached-l2 stopReason 被旧树判
  // UNKNOWN_FAILURE → 恢复环反复 decompose 打转、从未质量升级——终态诊断"升级轮次用尽"实为假象）。
  // 判定为质量风险 → 恢复决策走 ATTEMPT_UPGRADE（真升级链）而非按"正常完成"改走拆解/换模型。
  if (stopReason === 'cached-l2' && (
    (typeof attempt.selfCheck?.confidence === 'number' && attempt.selfCheck.confidence < 0.9)
    || (Array.isArray(attempt.selfCheck?.missing) && attempt.selfCheck.missing.length > 0))) {
    return FAILURE_TYPES.QUALITY_FAILURE
  }
  // gate0/gate2 门控失败以 attempt.gate0 为准（service 记录口径），不再只依赖 reason 正则
  if (gate === 'gate0' || gate === 'gate2' || attempt.gate0?.ok === false || /format|schema|validate|violation/i.test(reason)) return FAILURE_TYPES.QUALITY_FAILURE
  if (/prompt|instruction|declin/i.test(reason)) return FAILURE_TYPES.PROMPT_FAILURE
  if (/input|parse|file|source/i.test(reason)) return FAILURE_TYPES.INPUT_FAILURE
  if (/tool|command|exec/i.test(reason)) return FAILURE_TYPES.TOOL_FAILURE
  if (/decompos|granular|split/i.test(reason)) return FAILURE_TYPES.TASK_DECOMPOSITION_FAILURE
  return FAILURE_TYPES.UNKNOWN_FAILURE
}

function activeTransientReason(error) {
  if (typeof error !== 'string') return false
  return /timeout|abort|rate.?limit|429|5\d\d|overload|connexion|connection|retry/i.test(error)
}

/**
 * 恢复决策。
 * @param {object} args
 * @param {object} args.node 节点 {nodeId, depth, taskType, capabilities, risk, attemptCount}
 * @param {object} args.attempt 本次失败尝试 {stopReason, reason, error, aborted, timedOut, gate, modelTier, cost}
 * @param {object} args.snapshot 任务级状态 {upgrades, replans, depth}
 * @param {object} args.limits 上限（默认 DEFAULT_RECOVERY_LIMITS）
 * @param {object} args.patterns 失败模式表（数组，可空）——历史最佳路径优先
 * @param {object} args.models 模型注册表（switch/attempt_upgrade 的候选）
 * @param {object} args.risk 任务风险（高风险直接走 HUMAN 快车道）
 * @returns {{action, failureType, reason, targetTier?, candidateModels?, patternUsed?}}
 */
export function decideRecovery(args) {
  const {
    node, attempt, snapshot = {}, limits = DEFAULT_RECOVERY_LIMITS,
    patterns = [], models = [], risk = 0
  } = args
  // 节点级 failureType（Gate2 拒绝等"执行干净但被门控拒"的场合由 executeOneNode 写入）优先——
  // 此前仅凭 attempt（stopReason=completed+reason=null → UNKNOWN）会把质量失败误判为 UNKNOWN → DECOMPOSE，
  // 与 4.7 质量失败升级链相悖；attempt 无分类而 node 有分类时以 node 为准
  // 本次 attempt 的新分类优先：① service 在 attempt 上已落库的 failureType（最权威）→ ② 按本次 attempt
  // 现场分类 → ③ 只有仍为 UNKNOWN（信息不足）时才回退节点历史 failureType。
  // 旧实现无条件用 node.failureType：节点曾被标 QUALITY_FAILURE 后，后续 TRANSIENT/MODEL 等新失败都被吞掉；
  // 本次修改同时避免忽略 attempt 自己已记录的确定性分类（mock/实机瞬时故障仍走 retry）。
  const knownFailure = Object.values(FAILURE_TYPES).includes(attempt?.failureType) ? attempt.failureType : null
  const attemptFailure = knownFailure ?? classifyFailure(attempt, attempt.gate)
  const failureType = attemptFailure && attemptFailure !== FAILURE_TYPES.UNKNOWN_FAILURE
    ? attemptFailure
    : (node?.failureType ?? attemptFailure)
  const attemptCount = node.attemptCount ?? 0

  // 高风险 + 已失败 2 次以上 → 直接人工审核（快车道，避免高风险任务无限重试）
  if (risk >= 0.8 && attemptCount >= 2) {
    return { action: RECOVERY_ACTIONS.HUMAN, failureType, reason: 'high-risk repeated failure' }
  }
  // 多次失败 → 人工审核
  if (attemptCount >= limits.humanFailCount) {
    return { action: RECOVERY_ACTIONS.HUMAN, failureType, reason: `fail count ${attemptCount} >= ${limits.humanFailCount}` }
  }

  // 媒体/模态能力缺口：偏好/路由把任务派给了能力不足的模型（如文本模型接图）——
  // 明确错误：直接切换到视觉候选（不拆解/不升级；candidateModels 供 applyRecovery 精确选择）
  if (mediaModalityGap(attempt)) {
    const vision = models.filter((m) => m.status === 'active' && m.id !== attempt.model && (m.capabilities ?? []).some((c) => /vision|image|document_analysis/i.test(String(c))))
    return {
      action: RECOVERY_ACTIONS.SWITCH,
      failureType: FAILURE_TYPES.MODEL_FAILURE,
      reason: 'model lacks input modality (image): switch to a vision-capable model',
      ...(vision.length > 0 ? { candidateModels: vision.map((m) => m.id) } : {})
    }
  }

  // 3：**硬事实高于学习模式**——模型不可用/禁用（确定性事实），任何被学习的 pattern 都不得
  // 覆盖（此前批次学习把旧 decompose 锁定为 MODEL_FAILURE 首选路径，不可用模型被继续拆细）
  if (failureType === FAILURE_TYPES.MODEL_FAILURE && /已禁用|not active|不可调用|unavailable|not found/i.test(String(attempt.reason ?? attempt.diagnostic ?? ''))) {
    return upgradeOrSwitch(attempt, snapshot, limits, models, 'model disabled/unavailable (hard fact)')
  }

  // 输出 token 上限是硬事实：旧实现默认 RETRY_PROMPT（shrink and retry），且会被学习到的旧 pattern 覆盖——
  // 截断的结构化结果用同一粒度重试几乎必然再次触顶。可拆时直接 DECOMPOSE，并由 service 自动执行子任务；
  // 到深度/人工阈值上限后交回 ESCALATE/HUMAN，不进入无意义的提示词重试。
  if (failureType === FAILURE_TYPES.CONTEXT_FAILURE) {
    if ((node?.depth ?? 0) < limits.maxDepth) {
      return {
        action: RECOVERY_ACTIONS.DECOMPOSE, failureType, autoExecute: true, splitCause: 'max-tokens',
        reason: 'output token limit: split into smaller subtasks and execute'
      }
    }
    return { action: RECOVERY_ACTIONS.ESCALATE, failureType, reason: 'output token limit at depth limit: escalate for manual replan' }
  }

  // 失败模式表：同类（nodeType + failureType）历史最佳动作优先
  const pattern = bestPattern(patterns, node, failureType)
  const effective = pattern ? { action: pattern.best_recovery_action } : null

  // 决策树主体：历史模式命中 → 采用；否则按失败类型走默认树
  if (pattern) {
    const action = pattern.best_recovery_action
    // 模式重放必须重新过限额门：旧实现命中即返回，绕过 maxRetryPerNode / maxUpgrade / maxDepth，可无限 retry/decompose
    let withinLimits = action === RECOVERY_ACTIONS.RETRY ? attemptCount < limits.maxRetryPerNode
      : action === RECOVERY_ACTIONS.ATTEMPT_UPGRADE ? (snapshot.upgrades ?? 0) < limits.maxUpgrade
        : action === RECOVERY_ACTIONS.DECOMPOSE ? ((node?.depth ?? 0) < limits.maxDepth)
          : true
    // 分支：模式重放也必须遵守“L3/已达顶档不原地升级”——旧实现只查 upgrades 次数，
    // 返回的 attempt_upgrade 又缺 targetTier，service 回退到第一个 L3（通常同一模型）造成重复 S 档调用。
    let patternTargetTier = null
    if (action === RECOVERY_ACTIONS.ATTEMPT_UPGRADE && withinLimits) {
      const rankIdx = TIER_ORDER.indexOf(attempt.modelTier ?? 'L1')
      const currentRank = rankIdx < 0 ? 1 : rankIdx
      if (currentRank >= TIER_ORDER.length - 1) withinLimits = false
      else patternTargetTier = TIER_ORDER[currentRank + 1]
    }
    if (withinLimits) {
      return {
        ...effective,
        failureType,
        ...(patternTargetTier ? { targetTier: patternTargetTier } : {}),
        reason: `pattern-replay (${failureType} → ${pattern.best_recovery_action})`,
        patternUsed: pattern.id
      }
    }
    // 限额内不可用 → 丢弃该历史模式，继续走下面的失败类型默认树
  }

  switch (failureType) {
    case FAILURE_TYPES.TRANSIENT:
      if (attemptCount < limits.maxRetryPerNode) return { action: RECOVERY_ACTIONS.RETRY, failureType, reason: 'transient error, retry same model' }
      return { action: RECOVERY_ACTIONS.SWITCH, failureType, reason: `transient repeated (${attemptCount}): switch model` }
    case FAILURE_TYPES.MODEL_FAILURE:
      // 模型**可用性**硬缺口（force 禁用/不可调用）——拆细对不可用模型无意义：直接同级切换/升级
      if (/已禁用|not active|不可调用|unavailable/i.test(String(attempt.reason ?? attempt.diagnostic ?? ''))) {
        return upgradeOrSwitch(attempt, snapshot, limits, models, 'model disabled/unavailable')
      }
      // 能力不足：先尝试同级切换/升级；仍失败且节点可拆 → 先拆细再执行（细粒度子任务常常比换模型更有效——
      // "任务粒度过粗 → 继续拆分" 需求 4.7；子级失败仍可再拆，直至深度上限）
      if (attemptCount >= 1 && node.depth < limits.maxDepth) {
        return { action: RECOVERY_ACTIONS.DECOMPOSE, failureType, reason: 'model insufficiency after retry: decompose for finer granularity' }
      }
      return upgradeOrSwitch(attempt, snapshot, limits, models, 'model capability insufficient')
    case FAILURE_TYPES.QUALITY_FAILURE:
      // 质量不达标：优先尝试升级；已达升级上限 → 让 A 决定继续拆分还是放弃
      {
        const rankIdx = TIER_ORDER.indexOf(attempt.modelTier ?? 'L1')
        const currentRank = rankIdx < 0 ? 1 : rankIdx
        // 分支：L3 已是最强档 → 不原地“升级”到 L3；未知 tier 归一到 L1（防止 L0 被当升级目标）
        if ((snapshot.upgrades ?? 0) < limits.maxUpgrade && currentRank < TIER_ORDER.length - 1) {
          return { action: RECOVERY_ACTIONS.ATTEMPT_UPGRADE, failureType, targetTier: TIER_ORDER[currentRank + 1], reason: 'quality below target, attempt upgrade' }
        }
      }
      if (node.depth < limits.maxDepth) return { action: RECOVERY_ACTIONS.DECOMPOSE, failureType, reason: 'quality below target and upgrades exhausted: decompose' }
      return { action: RECOVERY_ACTIONS.ESCALATE, failureType, reason: 'quality below target at depth limit' }
    case FAILURE_TYPES.PROMPT_FAILURE:
      return { action: RECOVERY_ACTIONS.RETRY_PROMPT, failureType, reason: 'prompt/instruction issue: fix and retry' }
    case FAILURE_TYPES.INPUT_FAILURE:
      return { action: RECOVERY_ACTIONS.ESCALATE, failureType, reason: 'input issue: replan input by A' }
    case FAILURE_TYPES.TASK_DECOMPOSITION_FAILURE:
      if (node.depth < limits.maxDepth) return { action: RECOVERY_ACTIONS.DECOMPOSE, failureType, reason: 'decomposition granularity issue' }
      return { action: RECOVERY_ACTIONS.ESCALATE, failureType, reason: 'decomposition issue at depth limit' }
    case FAILURE_TYPES.CONTEXT_FAILURE:
      // 防御性兜底：正常路径已在上方硬事实分支返回（不受 pattern 覆盖）
      return (node?.depth ?? 0) < limits.maxDepth
        ? { action: RECOVERY_ACTIONS.DECOMPOSE, failureType, autoExecute: true, splitCause: 'max-tokens', reason: 'output token limit: split into smaller subtasks and execute' }
        : { action: RECOVERY_ACTIONS.ESCALATE, failureType, reason: 'output token limit at depth limit: escalate for manual replan' }
    case FAILURE_TYPES.TOOL_FAILURE:
      return { action: RECOVERY_ACTIONS.SWITCH, failureType, reason: 'tool failure: retry with fresh routing' }
    default:
      // UNKNOWN_FAILURE：同粒度换模型收益有限——先尝试拆细（递归拆分直至深度上限），再换模型
      if (attemptCount >= 1 && node.depth < limits.maxDepth) {
        return { action: RECOVERY_ACTIONS.DECOMPOSE, failureType, reason: 'unknown repeated failure: decompose before switch' }
      }
      return { action: RECOVERY_ACTIONS.SWITCH, failureType, reason: 'unknown failure: try sibling model' }
  }
}

/** 模型能力不足：优先同级切换；同级不可选则升级。 */
function upgradeOrSwitch(attempt, snapshot, limits, models, baseReason) {
  const allowedTiers = TIER_ORDER
  // 缺失/非法 tier 不能算出 -1（会让 currentRank<3 成立并把 L0 当升级目标）；统一按 L1 处理
  const rankIdx = allowedTiers.indexOf(attempt.modelTier ?? 'L1')
  const currentRank = rankIdx < 0 ? 1 : rankIdx
  // 同级候选（非当前模型、相同 tier、active）
  const siblings = models.filter((m) => m.tier === attempt.modelTier && m.id !== attempt.model && m.status === 'active')
  if (siblings.length > 0) return { action: RECOVERY_ACTIONS.SWITCH, failureType: FAILURE_TYPES.MODEL_FAILURE, candidateModels: siblings.map((m) => m.id), reason: `${baseReason}: sibling switch` }
  // 无同级 → 升级
  if ((snapshot.upgrades ?? 0) < limits.maxUpgrade && currentRank < 3) {
    return { action: RECOVERY_ACTIONS.ATTEMPT_UPGRADE, failureType: FAILURE_TYPES.MODEL_FAILURE, targetTier: allowedTiers[currentRank + 1], reason: `${baseReason}: no sibling, upgrade tier` }
  }
  return { action: RECOVERY_ACTIONS.ESCALATE, failureType: FAILURE_TYPES.MODEL_FAILURE, reason: `${baseReason}: exhausted` }
}

/** 下一个 tier。 */
export function nextTier(tier) {
  const order = ['L0', 'L1', 'L2', 'L3']
  const i = order.indexOf(tier)
  return i >= 0 && i < order.length - 1 ? order[i + 1] : 'L3'
}

/**
 * 从失败模式表选历史最佳路径。
 * @param {Array} patterns [{id, node_type, failure_type, failure_count, recovery_success_count, best_recovery_action}]
 * @param {object} node
 * @param {string} failureType
 * @returns {object|null}
 */
export function bestPattern(patterns, node, failureType) {
  const candidates = (Array.isArray(patterns) ? patterns : []).filter((p) => {
    if (p.node_type !== node.taskType || p.failure_type !== failureType) return false
    if (!(Number(p.failure_count) >= MIN_PATTERN_FAILURES)) return false
    // confidence 为 null/空串是“缺字段”，不是 0 分（Number(null)===0 是有限数，会把高成功率老条目误过滤）
    const rawConf = p.confidence
    const conf = rawConf != null && rawConf !== '' && Number.isFinite(Number(rawConf))
      ? Number(rawConf)
      : (Number(p.failure_count) > 0 ? Number(p.recovery_success_count ?? 0) / Number(p.failure_count) : 0)
    return conf >= MIN_PATTERN_CONFIDENCE
  })
  if (candidates.length === 0) return null
  candidates.sort((a, b) => (b.recovery_success_count / b.failure_count) - (a.recovery_success_count / a.failure_count))
  return candidates[0]
}

/**
 * 失败模式学习：恢复成功/失败后更新统计记录。
 * 注意：被更新/新建的模式条目会以 {id, updated: true} 标记；
 * 调用方应将其持久化（last-write-wins）。
 * @param {Array} patterns 现有模式表（原地更新并返回）
 * @param {object} record {node_type, failure_type, recovery_action, successCount?}
 * @param {boolean} succeeded 本次恢复是否成功
 * @returns {object|null} 被更新的模式条目（含 id），无则 null
 */
export function learnFromFailure(patterns, record, succeeded) {
  const { node_type, failure_type, recovery_action } = record
  let item = patterns.find((p) => p.node_type === node_type && p.failure_type === failure_type && p.best_recovery_action === recovery_action)
  if (!item) {
    // 唯一 id：旧实现用 patterns.length+1，删除/非连续序列会与现有 id 撞车（持久化按 id 覆盖他条）
    let maxN = 0
    for (const p of patterns) {
      const m = /^fp-(\d+)$/.exec(String(p.id))
      if (m) maxN = Math.max(maxN, Number(m[1]))
    }
    let nextN = maxN + 1
    while (patterns.some((p) => p.id === `fp-${nextN}`)) nextN += 1
    item = {
      id: `fp-${nextN}`,
      node_type,
      failure_type,
      failure_count: 0,
      recovery_success_count: 0,
      best_recovery_action: recovery_action,
      confidence: 0
    }
    patterns.push(item)
  }
  item.failure_count += 1
  if (succeeded) item.recovery_success_count += 1
  item.confidence = item.failure_count > 0 ? item.recovery_success_count / item.failure_count : 0
  return item
}
