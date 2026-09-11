/**
 * 自优化闭环单元测试（观测 → 评估 → 优化）。
 *
 * 覆盖目标（与 lib/engine/self-tune.js 的契约逐条对应）：
 *  1. 每条规则在**构造的触发证据**下必定出建议，在证据缺失/健康时必定沉默（绝不臆测）；
 *  2. 置信度恒在 [0,1]，且样本越大越高（单调）；
 *  3. 建议排序确定（confidence 降序 → param 升序）；
 *  4. 边界：maxParallel ≤ 8、cacheL2Threshold ∈ [0.80, 0.95]、值吸附 step 网格；
 *  5. suggest 模式不改配置且全部记 skipped；apply 模式守 minConfidence / maxChangesPerRun / 未知参数；
 *  6. applyTunings 不修改输入配置对象（浅拷贝语义，含嵌套引用不变）；
 *  7. tuneLedgerRow / selfTuneReport 形状与排序。
 * 全部纯 Node（node:test），无 IO / 无模型调用 / 无随机。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  TUNE_BOUNDS,
  TUNE_RULES,
  TUNE_PARAMS,
  proposeTunings,
  applyTunings,
  tuneLedgerRow,
  selfTuneReport,
  withinBounds
} from '../lib/engine/self-tune.js'

// ─────────────────────── 测试夹具（纯构造，便于逐规则喂证据） ───────────────────────

/** 默认配置：与 lib/service.js DEFAULT_CONFIG 中可调键同值（不自优化时保持不动）。 */
function cfgOf(over = {}) {
  return {
    maxParallel: 4,
    sensibleVotes: 3,
    cacheL2Threshold: 0.88,
    gate2AutoMinQuality: 0.85,
    maxSoftDelegations: 3,
    mqcThreshold: 0.1,
    driftPenaltyWeight: 1,
    probeBudgetDefaultShare: 0.5,
    ...over
  }
}

/**
 * 证据构造器：只填显式传入的字段——未传的字段保持缺失，
 * 用于验证"证据缺失即沉默"（healthy/缺失两种沉默都必须成立）。
 */
function ev(o = {}) {
  const {
    taskSuccessRate = 0.9,
    sShare = 0.1,
    hitRate = 0.2,
    agreement,
    cacheExtra = {},
    votingExtra = {},
    gate2,
    queue = {},
    exec = {},
    samples = {},
    probe = {}
  } = o
  const kpi = { quality: { taskSuccessRate }, cost: { sShare }, cache: { ...cacheExtra, hitRate } }
  if (agreement !== undefined) kpi.voting = { agreementRate: agreement, ...votingExtra }
  if (gate2) kpi.gate2 = gate2
  return { kpi, queue, exec, samples, probe }
}

const idOf = (list) => list.map((p) => p.id)
const byId = (list, id) => list.find((p) => p.id === id) ?? null

/** 强触发证据集：一次性点亮多条规则（用于排序/边界/apply 测试）。 */
function strongEvidence() {
  return {
    kpi: {
      quality: { taskSuccessRate: 0.7 },
      cost: { sShare: 0.6 },
      cache: { hitRate: 0.62 },
      voting: { agreementRate: 0.97 }
    },
    queue: { utilization: 0.96, avgWaitMs: 400 },
    exec: { avgLatencyMs: 300, failureRate: 0.05, softSuccessRate: 0.8 },
    samples: { total: 200, lookups: 400, gate2: 100, soft: 100 },
    probe: { budgetExhausted: 10 }
  }
}

// ─────────────────────── 规则触发 / 沉默 ───────────────────────

test('self-tune: maxParallel-up 在队列吃紧且延迟可接受时触发，队列健康或证据缺失时沉默', () => {
  const cfg = cfgOf()
  // 触发：利用率 0.95 + 等待/延迟都在可接受区间
  const fired = proposeTunings(ev({ queue: { utilization: 0.95, avgWaitMs: 500 }, exec: { avgLatencyMs: 400 } }), cfg)
  const up = byId(fired, 'maxParallel-up')
  assert.ok(up, '利用率高且等待低应触发 maxParallel-up')
  assert.equal(up.param, 'maxParallel')
  assert.equal(up.from, 4)
  assert.equal(up.to, 5)
  assert.equal(up.direction, 'up')
  assert.deepEqual(up.evidence, { 'queue.utilization': 0.95, 'queue.avgWaitMs': 500, 'exec.avgLatencyMs': 400 })
  // 健康：利用率低（无瓶颈）
  assert.equal(idOf(proposeTunings(ev({ queue: { utilization: 0.4, avgWaitMs: 100 }, exec: { avgLatencyMs: 100 } }), cfg)).includes('maxParallel-up'), false, '利用率低应沉默')
  // 证据缺失：没有 queue 统计 → 规则不得猜测
  assert.deepEqual(proposeTunings(ev({ exec: { avgLatencyMs: 100 } }), cfg), [], '缺 queue.utilization 必须完全沉默')
})

test('self-tune: maxParallel-down 在等待积压或失败率高时触发，两项证据都缺时沉默', () => {
  const cfg = cfgOf()
  const waited = proposeTunings(ev({ queue: { avgWaitMs: 6000 }, exec: { failureRate: 0.01 } }), cfg)
  assert.equal(byId(waited, 'maxParallel-down')?.to, 3, '平均等待 6000ms ≥2000ms → 下调一格')
  const failing = proposeTunings(ev({ queue: { avgWaitMs: 100 }, exec: { failureRate: 0.4 } }), cfg)
  assert.equal(byId(failing, 'maxParallel-down')?.to, 3, '失败率 0.4 ≥0.15 → 下调一格')
  // 缺 queue.avgWaitMs（只有 failureRate 健康）+ 缺 exec.failureRate → 无声
  assert.deepEqual(proposeTunings(ev({ exec: { avgLatencyMs: 100 } }), cfg), [], '等待/失败率证据皆缺 → 沉默')
})

test('self-tune: sensibleVotes 双向规则按一致率分流，样本不足时沉默', () => {
  const cfg = cfgOf()
  // 一致率高（弱模型都同意）→ 下调（省投票钱）
  const agree = proposeTunings(ev({ agreement: 0.95, samples: { total: 60 } }), cfg)
  const down = byId(agree, 'sensibleVotes-down')
  assert.ok(down, '一致率 0.95 应触发下调')
  assert.equal(down.from, 3)
  assert.equal(down.to, 2)
  assert.equal(down.direction, 'down')
  assert.equal(idOf(agree).includes('sensibleVotes-up'), false, '同一证据不得双向同时建议')
  // 一致率低（分歧大）→ 上调（多买一轮确定性）
  const split = proposeTunings(ev({ agreement: 0.4, samples: { total: 60 } }), cfg)
  assert.equal(byId(split, 'sensibleVotes-up')?.to, 4)
  assert.equal(idOf(split).includes('sensibleVotes-down'), false)
  // 样本不足（<20）：无论一致率多极端都不建议
  assert.deepEqual(proposeTunings(ev({ agreement: 0.99, samples: { total: 5 } }), cfg), [], '样本不足必须沉默')
  // 一致率健康（0.75 落在 [0.6,0.9) 灰区）→ 双向都沉默
  assert.deepEqual(proposeTunings(ev({ agreement: 0.75, samples: { total: 200 } }), cfg), [], '灰区一致率不得建议')
})

test('self-tune: L2 缓存阈值双向规则——命中低则放宽，命中高且成功率高才收紧', () => {
  const cfg = cfgOf()
  const miss = proposeTunings(ev({ hitRate: 0.02, samples: { lookups: 200 } }), cfg)
  const down = byId(miss, 'cacheL2Threshold-down')
  assert.ok(down, '命中率 0.02 应触发放宽')
  assert.equal(down.from, 0.88)
  assert.equal(down.to, 0.87)
  assert.equal(down.direction, 'down')
  // 命中高 + 成功率高 → 收紧（防回放陈旧）
  const hit = proposeTunings(ev({ hitRate: 0.6, taskSuccessRate: 0.98, samples: { lookups: 200 } }), cfg)
  assert.equal(byId(hit, 'cacheL2Threshold-up')?.to, 0.89)
  // 命中高但无成功率背书 → 绝不收紧
  assert.equal(idOf(proposeTunings(ev({ hitRate: 0.6, taskSuccessRate: 0.9, samples: { lookups: 200 } }), cfg)).includes('cacheL2Threshold-up'), false, '成功率不足 0.95 不得收紧 L2')
  // 查表样本不足 → 双向沉默
  assert.deepEqual(proposeTunings(ev({ hitRate: 0.02, samples: { lookups: 10 } }), cfg), [], 'lookups 不足 50 必须沉默')
})

test('self-tune: Gate2 门槛在"花得多、质量增量小"时上调，增量显著或样本不足时沉默', () => {
  const cfg = cfgOf()
  const fired = proposeTunings(ev({ gate2: { spendShare: 0.4, qualityDelta: 0.01 }, samples: { gate2: 40 } }), cfg)
  const up = byId(fired, 'gate2AutoMinQuality-up')
  assert.ok(up, 'spendShare 0.4 + |ΔQ| 0.01 应触发上调')
  assert.equal(up.from, 0.85)
  assert.equal(up.to, 0.9, 'step 0.05 → 0.90')
  assert.equal(up.direction, 'up')
  // 负增量同样按 |ΔQ| 处理（Gate2 反而拉低评分 → 更该少抽）
  assert.ok(byId(proposeTunings(ev({ gate2: { spendShare: 0.4, qualityDelta: -0.02 }, samples: { gate2: 40 } }), cfg), 'gate2AutoMinQuality-up'), '负增量应取绝对值判定')
  // 增量显著（0.2 > 0.05）→ Gate2 有区分度，保持沉默
  assert.deepEqual(proposeTunings(ev({ gate2: { spendShare: 0.4, qualityDelta: 0.2 }, samples: { gate2: 40 } }), cfg), [], '质量增量显著 → 沉默')
  // 实测样本不足 → 沉默
  assert.deepEqual(proposeTunings(ev({ gate2: { spendShare: 0.4, qualityDelta: 0.01 }, samples: { gate2: 3 } }), cfg), [], 'Gate2 实测不足必须沉默')
})

test('self-tune: MQC 门槛按"升级是否转化"双向调整，失败率证据缺失时下调规则沉默', () => {
  const cfg = cfgOf()
  // 成功率低 + S 档占比高 → 升级没转化，抬高门槛止损
  const up = byId(proposeTunings(ev({ taskSuccessRate: 0.7, sShare: 0.6 }), cfg), 'mqcThreshold-up')
  assert.ok(up, '低成功率 + 高 S 档占比应触发上调')
  assert.equal(up.from, 0.1)
  assert.equal(up.to, 0.11, 'step 0.01 → 0.11')
  // 成功率高 + S 档便宜 + 尚有失败可修 → 放下门槛薅廉价升级
  const down = byId(proposeTunings(ev({ taskSuccessRate: 0.98, sShare: 0.02, exec: { failureRate: 0.05 } }), cfg), 'mqcThreshold-down')
  assert.ok(down, '高成功率 + 低 S 档占比 + 非零失败率应触发下调')
  assert.equal(down.to, 0.09)
  // 失败率证据缺失 → 下调规则沉默（无法证明"还有可修的失败"）
  assert.equal(idOf(proposeTunings(ev({ taskSuccessRate: 0.98, sShare: 0.02 }), cfg)).includes('mqcThreshold-down'), false, '缺 exec.failureRate 不得下调 MQC')
  // 失败率为 0 → 无可救，不得下调
  assert.equal(idOf(proposeTunings(ev({ taskSuccessRate: 0.98, sShare: 0.02, exec: { failureRate: 0 } }), cfg)).includes('mqcThreshold-down'), false, '零失败率不得下调 MQC')
})

test('self-tune: 软纠偏委派上限按纠偏成功率双向调整，样本不足时沉默', () => {
  const cfg = cfgOf()
  const win = byId(proposeTunings(ev({ exec: { softSuccessRate: 0.8 }, samples: { soft: 40 } }), cfg), 'maxSoftDelegations-up')
  assert.ok(win, '纠偏成功率 0.8 应触发上调')
  assert.equal(win.from, 3)
  assert.equal(win.to, 4)
  const lose = byId(proposeTunings(ev({ exec: { softSuccessRate: 0.05 }, samples: { soft: 40 } }), cfg), 'maxSoftDelegations-down')
  assert.ok(lose, '纠偏成功率 0.05 应触发下调')
  assert.equal(lose.to, 2)
  // 样本不足（<10）→ 双向沉默
  assert.deepEqual(proposeTunings(ev({ exec: { softSuccessRate: 0.9 }, samples: { soft: 4 } }), cfg), [], '软纠偏样本不足必须沉默')
})

test('self-tune: 探针预算份额仅在耗尽事件足够多且成功率仍高时上调', () => {
  const cfg = cfgOf()
  const up = byId(proposeTunings(ev({ probe: { budgetExhausted: 9 }, taskSuccessRate: 0.95 }), cfg), 'probeBudgetDefaultShare-up')
  assert.ok(up, '耗尽 9 次 + 成功率 0.95 应触发上调')
  assert.equal(up.from, 0.5)
  assert.equal(up.to, 0.55, 'step 0.05 → 0.55')
  // 耗尽事件不足
  assert.deepEqual(proposeTunings(ev({ probe: { budgetExhausted: 2 }, taskSuccessRate: 0.95 }), cfg), [], '耗尽 <3 次必须沉默')
  // 成功率不高（配额紧张可能本身就是质量问题）→ 沉默
  assert.deepEqual(proposeTunings(ev({ probe: { budgetExhausted: 9 }, taskSuccessRate: 0.6 }), cfg), [], '成功率不足必须沉默')
})

test('self-tune: 漂移惩罚系数按"持续退化 vs 已平息"双向调整，非持续或证据缺失时沉默', () => {
  const cfg = cfgOf()
  // 漂移夹具：质量/成本/缓存取健康值，只让 drift 证据变化
  const drift = (d) => ({
    kpi: { quality: { taskSuccessRate: 0.95 }, cost: { sShare: 0.05 }, cache: { hitRate: 0.2 }, drift: d },
    queue: {},
    exec: {},
    samples: {},
    probe: {}
  })
  // 持续且幅度大 → 抬高惩罚（让路由避让退化模型）
  const up = byId(proposeTunings(drift({ qualityDelta: -0.4, magnitude: 0.4, persistent: true }), cfg), 'driftPenaltyWeight-up')
  assert.ok(up, '持续大漂移应触发上调')
  assert.equal(up.from, 1)
  assert.equal(up.to, 1.5, 'step 0.5 → 1.5')
  // 非持续（一次性波动）→ 沉默
  assert.deepEqual(proposeTunings(drift({ qualityDelta: -0.4, magnitude: 0.4, persistent: false }), cfg), [], '非持续漂移不得建议')
  // 漂移已平息 + 成功率高 → 回收惩罚系数
  const down = byId(proposeTunings(drift({ magnitude: 0.01, persistent: false }), cfg), 'driftPenaltyWeight-down')
  assert.ok(down, '漂移平息应触发回收')
  assert.equal(down.to, 0.5)
  // 幅度证据缺失 → 双向沉默（不把"没测"当成"没漂移"）
  assert.deepEqual(proposeTunings(drift({ persistent: true }), cfg), [], '漂移幅度缺失必须沉默')
})

test('self-tune: 缺证据的输入产出空建议（绝不臆测），且声明表 requires 与判定表一一对应', () => {
  const cfg = cfgOf()
  assert.deepEqual(proposeTunings({}, cfg), [], '空输入 → 无建议')
  assert.deepEqual(proposeTunings(null, cfg), [], 'null 输入 → 无建议')
  assert.deepEqual(proposeTunings(ev({}), cfg), [], '只有健康默认证据 → 无建议')
  // 声明表结构完整性：id 唯一、param 属于可调参数集、direction 合法、requires 非空
  const ids = TUNE_RULES.map((r) => r.id)
  assert.equal(new Set(ids).size, ids.length, 'id 必须唯一')
  for (const r of TUNE_RULES) {
    assert.ok(TUNE_PARAMS.includes(r.param), `${r.id} 的 param 必须在 TUNE_BOUNDS 中`)
    assert.ok(['up', 'down', 'either'].includes(r.direction), `${r.id} 的 direction 非法`)
    assert.ok(Array.isArray(r.requires) && r.requires.length > 0, `${r.id} 必须声明 requires`)
    assert.ok(typeof r.why === 'string' && r.why.length > 0, `${r.id} 必须有 why`)
    assert.ok(typeof r.label === 'string' && r.label.length > 0, `${r.id} 必须有 label`)
  }
  // 每个可调参数至少有一条规则覆盖（否则该旋钮永远无法自优化）
  for (const param of TUNE_PARAMS) {
    assert.ok(TUNE_RULES.some((r) => r.param === param), `${param} 缺少对应规则`)
  }
})

// ─────────────────────── 置信度 / 排序 / 边界 ───────────────────────

test('self-tune: 置信度恒在 [0,1] 且随样本量单调不减', () => {
  const cfg = cfgOf()
  const confAt = (total) => byId(proposeTunings(ev({ agreement: 0.95, samples: { total } }), cfg), 'sensibleVotes-down')?.confidence ?? 0
  const c21 = confAt(21)
  const c30 = confAt(30)
  const c60 = confAt(60)
  const c500 = confAt(500)
  assert.ok(c21 < c30, `样本 21 < 30 置信度应上升（${c21} vs ${c30}）`)
  assert.ok(c30 < c60, `样本 30 < 60 置信度应上升（${c30} vs ${c60}）`)
  assert.ok(c60 <= c500 + 1e-12, '样本远超门槛后置信度封顶（不得越过 1）')
  // 全量规则扫一遍：任何建议的置信度都必须是 [0,1] 有限数
  for (const p of proposeTunings(strongEvidence(), cfg)) {
    assert.ok(Number.isFinite(p.confidence), `${p.id} 置信度必须有限`)
    assert.ok(p.confidence >= 0 && p.confidence <= 1, `${p.id} 置信度 ${p.confidence} 越界`)
    assert.equal(p.bounded, true)
  }
})

test('self-tune: 建议排序确定为 confidence 降序 → param 升序，重复调用结果完全一致', () => {
  const cfg = cfgOf()
  const input = strongEvidence()
  const list = proposeTunings(input, cfg)
  assert.ok(list.length >= 3, `强证据应点亮多条规则（实际 ${list.length}）`)
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1]
    const cur = list[i]
    assert.ok(prev.confidence >= cur.confidence, '必须按置信度降序')
    if (prev.confidence === cur.confidence) assert.ok(prev.param <= cur.param, '同置信度必须按 param 升序')
  }
  // 确定性：同输入两次调用逐字节相同（纯函数、无隐藏状态）
  assert.deepEqual(proposeTunings(input, cfg), list)
  assert.equal(JSON.stringify(proposeTunings(input, cfg)), JSON.stringify(list))
})

test('self-tune: 边界——maxParallel 不超过 8、cacheL2Threshold 不越 0.80..0.95，且值吸附 step 网格', () => {
  const up = byId(proposeTunings(ev({ queue: { utilization: 0.99, avgWaitMs: 100 }, exec: { avgLatencyMs: 100 } }), cfgOf({ maxParallel: 7 })), 'maxParallel-up')
  assert.equal(up.to, 8, '7 → 8 达上界')
  assert.ok(withinBounds('maxParallel', up.to))
  assert.deepEqual(proposeTunings(ev({ queue: { utilization: 0.99, avgWaitMs: 100 }, exec: { avgLatencyMs: 100 } }), cfgOf({ maxParallel: 8 })), [], '已在边界值 → 不再建议（边界本身即"不该再动"的证据）')
  // L2 下界：0.80 触底即沉默；从上界向下走不越界
  assert.deepEqual(proposeTunings(ev({ hitRate: 0.01, samples: { lookups: 999 } }), cfgOf({ cacheL2Threshold: 0.8 })), [], 'L2 触底 → 沉默')
  const l2 = byId(proposeTunings(ev({ hitRate: 0.01, samples: { lookups: 999 } }), cfgOf({ cacheL2Threshold: 0.81 })), 'cacheL2Threshold-down')
  assert.equal(l2.to, 0.8)
  assert.ok(withinBounds('cacheL2Threshold', l2.to))
  // 所有建议的目标值与起点值都必须落在各自 step 网格上
  for (const p of proposeTunings(strongEvidence(), cfgOf())) {
    assert.ok(withinBounds(p.param, p.to), `${p.id} 目标值 ${p.to} 未吸附 step/越界`)
    assert.ok(withinBounds(p.param, p.from), `${p.id} 起点值 ${p.from} 非法`)
  }
})

// ─────────────────────── applyTunings 语义 ───────────────────────

test('self-tune: suggest 模式（默认）不改配置，全部建议记 skipped/suggest-mode', () => {
  const cfg = cfgOf()
  const before = JSON.stringify(cfg)
  const list = proposeTunings(strongEvidence(), cfg)
  const r = applyTunings(cfg, list, { mode: 'suggest' })
  assert.equal(r.mode, 'suggest')
  assert.equal(r.applied.length, 0, 'suggest 模式不得应用任何建议')
  assert.equal(r.skipped.length, list.length, '每条建议都要出现在 skipped（不漏报）')
  for (const s of r.skipped) assert.equal(s.reason, 'suggest-mode')
  assert.deepEqual(r.config, cfg, '返回配置与输入等值')
  assert.notEqual(r.config, cfg, '返回的必须是新对象（即使内容相同）')
  assert.equal(JSON.stringify(cfg), before, 'suggest 模式绝不可改动输入配置')
  // 缺省 opts 等价于 suggest
  assert.equal(applyTunings(cfg, list).mode, 'suggest')
})

test('self-tune: apply 模式遵守 minConfidence，未达门槛记 low-confidence', () => {
  const cfg = cfgOf()
  // 低成功率 + 高 S 档占比 → mqcThreshold-up 置信度 0.665（< 默认 0.7）
  const low = proposeTunings(ev({ taskSuccessRate: 0.7, sShare: 0.6 }), cfg)
  const proposal = byId(low, 'mqcThreshold-up')
  assert.ok(proposal.confidence < 0.7, `夹具置信度应低于默认门槛（${proposal.confidence}）`)
  const strict = applyTunings(cfg, low, { mode: 'apply' })
  assert.equal(strict.applied.length, 0, '默认门槛 0.7 应拦下 0.665 的建议')
  assert.equal(strict.skipped[0].reason, 'low-confidence')
  assert.equal(strict.config.mqcThreshold, 0.1, '未达标不得改配置')
  // 显式放低门槛 → 应用
  const loose = applyTunings(cfg, low, { mode: 'apply', minConfidence: 0.6 })
  assert.equal(loose.applied.length, 1)
  assert.equal(loose.config.mqcThreshold, 0.11)
  assert.deepEqual(loose.applied[0], { param: 'mqcThreshold', from: 0.1, to: 0.11, confidence: proposal.confidence, why: proposal.why })
})

test('self-tune: apply 模式遵守 maxChangesPerRun，超出部分记 limit', () => {
  const cfg = cfgOf()
  const list = proposeTunings(strongEvidence(), cfg)
  assert.ok(list.length >= 3, `夹具应至少产出 3 条建议（实际 ${list.length}）`)
  const r = applyTunings(cfg, list, { mode: 'apply', minConfidence: 0.5, maxChangesPerRun: 2 })
  assert.equal(r.applied.length, 2, '单轮最多改 2 条')
  assert.equal(r.skipped.filter((s) => s.reason === 'limit').length, list.length - 2)
  assert.equal(r.skipped.filter((s) => s.reason === 'limit')[0].to, list[2].to, 'limit 记录保留被拦下的目标值')
  // maxChangesPerRun=0 → 只报不改
  const zero = applyTunings(cfg, list, { mode: 'apply', minConfidence: 0.5, maxChangesPerRun: 0 })
  assert.equal(zero.applied.length, 0)
  assert.ok(zero.skipped.every((s) => s.reason === 'limit'))
})

test('self-tune: apply 模式拒绝未知参数（config 中无数值键），并钳制越界目标值', () => {
  const cfg = cfgOf()
  const unknown = [{ id: 'x', param: 'noSuchParam', from: 1, to: 2, direction: 'up', confidence: 0.99, why: 'x' }]
  const r = applyTunings(cfg, unknown, { mode: 'apply' })
  assert.equal(r.applied.length, 0)
  assert.equal(r.skipped[0].reason, 'unknown-param')
  assert.equal('noSuchParam' in r.config, false, '绝不写入配置里不存在的键')
  // 越界目标值被钳制回边界（含 step 吸附），而不是原样写入
  const over = [{ id: 'y', param: 'maxParallel', from: 4, to: 50, direction: 'up', confidence: 0.99, why: 'y' }]
  const capped = applyTunings(cfg, over, { mode: 'apply' })
  assert.equal(capped.applied.length, 1)
  assert.equal(capped.config.maxParallel, 8, '钳制到上界 8')
  assert.ok(withinBounds('maxParallel', capped.config.maxParallel))
  const under = [{ id: 'z', param: 'cacheL2Threshold', from: 0.88, to: 0.1, direction: 'down', confidence: 0.99, why: 'z' }]
  const floored = applyTunings(cfg, under, { mode: 'apply' })
  assert.equal(floored.config.cacheL2Threshold, 0.8, '钳制到下界 0.80')
  // 钳制后与现值相等（已是边界）→ 记 no-change，不算一次改动
  const noop = applyTunings(cfgOf({ maxParallel: 8 }), [{ id: 'w', param: 'maxParallel', from: 8, to: 99, direction: 'up', confidence: 0.99, why: 'w' }], { mode: 'apply' })
  assert.equal(noop.applied.length, 0)
  assert.equal(noop.skipped[0].reason, 'no-change')
})

test('self-tune: applyTunings 不修改输入配置对象（浅拷贝 + 嵌套引用保持）', () => {
  const cfg = cfgOf({ nested: { keep: true }, custom: 'untouched' })
  const snapshot = JSON.stringify(cfg)
  const nestedRef = cfg.nested
  const list = proposeTunings(ev({ agreement: 0.95, samples: { total: 60 } }), cfg)
  const r = applyTunings(cfg, list, { mode: 'apply' })
  assert.equal(r.config.sensibleVotes, 2, '新配置承载改动')
  assert.equal(cfg.sensibleVotes, 3, '输入配置必须原封不动')
  assert.equal(JSON.stringify(cfg), snapshot)
  assert.equal(r.config.nested, nestedRef, '未改动的嵌套值是引用透传（浅拷贝语义）')
  assert.equal(r.config.custom, 'untouched')
  assert.notEqual(r.config, cfg)
  // suggest 模式同样返回新对象
  assert.notEqual(applyTunings(cfg, list).config, cfg)
})

// ─────────────────────── 账本行 / 报表 ───────────────────────

test('self-tune: tuneLedgerRow 形状固定（含 evidence 快照与 ISO 时间戳，不共享证据引用）', () => {
  const cfg = cfgOf()
  const p = byId(proposeTunings(ev({ queue: { utilization: 0.9, avgWaitMs: 300 }, exec: { avgLatencyMs: 200 } }), cfg), 'maxParallel-up')
  const row = tuneLedgerRow(p, { applied: true, reason: null })
  assert.deepEqual(Object.keys(row).sort(), ['applied', 'at', 'confidence', 'direction', 'evidence', 'from', 'id', 'param', 'reason', 'to', 'why'].sort())
  assert.equal(row.id, 'maxParallel-up')
  assert.equal(row.param, 'maxParallel')
  assert.equal(row.from, 4)
  assert.equal(row.to, 5)
  assert.equal(row.direction, 'up')
  assert.equal(row.applied, true)
  assert.equal(row.reason, null)
  assert.deepEqual(row.evidence, p.evidence)
  assert.notEqual(row.evidence, p.evidence, '账本行必须自带证据快照（后续建议变化不污染历史）')
  assert.equal(new Date(row.at).toISOString(), row.at, 'at 必须是合法 ISO 时间戳')
  // 缺省 outcome → applied=false / reason=null；空建议也不炸
  const idle = tuneLedgerRow(p)
  assert.equal(idle.applied, false)
  assert.equal(idle.reason, null)
  assert.equal(tuneLedgerRow(undefined, { reason: 'low-confidence' }).reason, 'low-confidence')
})

test('self-tune: selfTuneReport 形状/排序正确（count、byParam、top≤5、threshold、note 为中文说明）', () => {
  const cfg = cfgOf()
  const list = proposeTunings(strongEvidence(), cfg)
  const rep = selfTuneReport(list, { minConfidence: 0.8 })
  assert.equal(rep.count, list.length)
  assert.equal(rep.threshold, 0.8)
  assert.ok(rep.top.length <= 5, 'top 最多 5 条')
  assert.deepEqual(rep.top, list.slice(0, 5), 'top 保持 proposeTunings 的确定排序')
  assert.equal(Object.values(rep.byParam).reduce((s, v) => s + v, 0), list.length, 'byParam 计数之和 = count')
  assert.deepEqual(Object.keys(rep.byParam), [...Object.keys(rep.byParam)].sort(), 'byParam 键升序')
  assert.match(rep.note, /suggest/, 'note 必须说明默认为 suggest（只报不改）')
  assert.match(rep.note, /[\u4e00-\u9fa5]/, 'note 为中文说明')
  // 缺省门槛 = 0.7；空建议集不炸
  assert.equal(selfTuneReport(list, undefined).threshold, 0.7)
  const empty = selfTuneReport([], {})
  assert.deepEqual(empty, { count: 0, byParam: {}, top: [], threshold: 0.7, note: empty.note })
})

test('self-tune: TUNE_BOUNDS/TUNE_RULES 为冻结常量（配置契约不可被运行时篡改）', () => {
  assert.ok(Object.isFrozen(TUNE_BOUNDS))
  assert.ok(Object.isFrozen(TUNE_RULES))
  for (const param of Object.keys(TUNE_BOUNDS)) {
    const b = TUNE_BOUNDS[param]
    assert.ok(Object.isFrozen(b), `${param} 边界须冻结`)
    assert.ok(b.min < b.max && b.step > 0, `${param} 边界非法`)
    assert.equal(withinBounds(param, b.min), true, `${param} 下界必须自洽于 step`)
    assert.equal(withinBounds(param, b.max), true, `${param} 上界必须自洽于 step`)
  }
})
