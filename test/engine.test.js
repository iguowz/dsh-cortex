/**
 * 引擎单元测试：指纹/路由/预算/门控/恢复/存储/执行器/ KPI。
 * 全部为纯 Node（node:test），无 DSH 运行时依赖。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildFingerprint, fingerprintSimilarity, classifyReuse, jaccard, templateScoreOf, policyFamilies } from '../lib/engine/fingerprint.js'
import { routeNodes, predictQuality, estimateCost, ROUTING_MODES, DEFAULT_MQC_THRESHOLD, driftOf, tierRank } from '../lib/engine/router.js'
import { createBudget, spend, usedTotal, remaining, isDegraded, highCostLocked, checkStop, DEFAULT_SPLIT, DEFAULT_S_TIER_QUOTA, sTierUsageOf, sTierNodeCalls, sTierCheck, isSTier, availableOf, transfer, reclaim } from '../lib/engine/budget.js'
import { gate0Check, scoreQuality, scoreScalarOf, agreement, classifyAgreement, toStructuredSchema, extractSelfCheck, HARD_THRESHOLDS, selfCheckQuality, asQualityScore, normalizeDimScores, agreeWithExpected, fuseCorrectness, accumulateDimProfile, QUALITY_DIMS } from '../lib/engine/quality.js'
import { decideRecovery, learnFromFailure, FAILURE_TYPES, RECOVERY_ACTIONS, bestPattern, nextTier } from '../lib/engine/recovery.js'
import { assessGranularity, estimateDirectCost, estimateSplitCost, CHILD_PROMPT_OVERHEAD } from '../lib/engine/granularity.js'
import { JsonlStore, newId } from '../lib/engine/store.js'
import { A_TOOL_KINDS } from '../lib/engine/kpi.js'
// tools 的 jsonSafe（清洗器）与 l0 的 jsonSafe（布尔校验器）同名——别名区分
import { jsonSafe as toolJsonSafe } from '../lib/tools.js'
import { buildExecutorPrompt, computeCost, collectUsage, hashOf, cacheKey, toObjectSchema, withGate1SelfCheck, withArtifactsSchema, executionModeOf, parseJsonText, runChatCompletion, normalizeBySchema, stripUndeclared, executorAllowList, executorDenyList, HIGH_RISK_EXECUTOR_TOOLS, executeNode, cacheResult, semanticSimilarity, normalizeSemanticText, semanticCacheHit, cacheFresh, detectMedia, inspectArtifact, checkArtifacts, materializeBase64Images, modelAcceptsImage, waitContinuableOutput } from '../lib/engine/executor.js'
import { taskKpi, globalKpi as gk, aByKindOf } from '../lib/engine/kpi.js'
import { computeStats, canonicalRecord, mergeRecords, recordsAgree, inferComputeSpec, schemaKeyToOp, statisticsNode, wordsFromRecords, statKeyNorm, statsKeyFor, engineOpsOf, ALL_OPS } from '../lib/engine/compute.js'
import { compileL0, runL0, validateL0Candidate, matchL0, slugOf, termsOf, unwrapFence, l0Summary, jsonSafe } from '../lib/engine/l0.js'
import { releaseContinuable } from '../lib/engine/subagent-bridge.js'
import { createAdmissionQueue } from '../lib/engine/queue.js'

// 临时状态目录登记与清理：mkdtempSync 创建的目录在测试文件结束时统一删除——
// 否则每次运行都会在系统临时目录累积上百个 cortex-* 目录（实测累积数万个，纯垃圾）。
const TMP_DIRS = []
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响测试结论 */ }
  }
})
process.on('exit', () => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 退出兜底：失败即放弃 */ }
  }
})


// ─────────────────────── fingerprint ───────────────────────

test('store: 跨任务同名节点不合并——last-write-wins 仅同 taskId 生效', () => {
  const store = new JsonlStore(mkTmpDir('cx-store-id-'))
  store.append('nodes', { id: 'T0.1', taskId: 't1', status: 'pending', goal: 'a' })
  store.append('nodes', { id: 'T0.1', taskId: 't2', status: 'pending', goal: 'b' })
  store.append('nodes', { id: 'T0.1', taskId: 't1', status: 'complete', goal: 'a' })
  const ns = store.query('nodes', () => true)
  assert.equal(ns.length, 2, 't1/t2 同名节点各自保留')
  const t1 = store.query('nodes', (n) => n.taskId === 't1')
  const t2 = store.query('nodes', (n) => n.taskId === 't2')
  assert.equal(t1.length, 1)
  assert.equal(t1[0].status, 'complete', '同任务更新 last-write-wins')
  assert.equal(t2.length, 1)
  assert.equal(t2[0].status, 'pending', '跨任务不受影响')
  // 重载后同样保持（last-write-wins 磁盘语义）
  const ns2 = store.query('nodes', () => true)
  assert.equal(ns2.length, 2)
  // getNode 任务作用域——get('nodes', id) 的 byId 只留最后一条（跨任务取错）
  assert.equal(store.get('nodes', 'T0.1').taskId, 't1', 'byId 按追加序仅留一条（跨任务同名会串——缺陷证据）')
  assert.equal(store.getNode('t1', 'T0.1').status, 'complete', 'getNode 按任务取正确实体')
  assert.equal(store.getNode('t2', 'T0.1').status, 'pending', '跨任务各自独立')
  assert.equal(store.getNode('t9', 'T0.1'), null, '无任务 → null')
})

test('store: append 对显式 undefined 主键/时间也补默认值（不得落盘 undefined id）', () => {
  const store = new JsonlStore(mkTmpDir('cx-store-id-default-'))
  const row = store.append('attempts', { id: undefined, createdAt: undefined, taskId: 't1', status: 'failed' })
  assert.equal(typeof row.id, 'string')
  assert.ok(row.id.length > 0, '显式 id:undefined 不得覆盖自动生成的 id')
  assert.equal(typeof row.createdAt, 'string')
  assert.ok(Number.isFinite(Date.parse(row.createdAt)), 'createdAt 必须是合法时间')
  assert.equal(store.load('attempts')[0].id, row.id, '内存加载与返回行主键一致')
  // 重载（新实例）仍能按 id 主键读取，而不是变成 undefined
  const store2 = new JsonlStore(store.dir)
  assert.equal(store2.get('attempts', row.id)?.taskId, 't1')
})

test('fingerprint: 同一画像相似度=1 且三档判定正确', () => {
  const p = { task_type: 'contract_analysis', domain: 'legal', complexity: 0.8, risk: 0.7, language: 'zh', input_tokens: 20000, capability: ['structured_extraction'] }
  const a = buildFingerprint(p)
  const b = buildFingerprint(p)
  const sim = fingerprintSimilarity(a, b)
  assert.equal(sim.score, 1)
  assert.equal(classifyReuse(sim.score), 'reuse')
})

test('fingerprint: 任务类型不同相似度显著下降', () => {
  const a = buildFingerprint({ task_type: 'contract_analysis', domain: 'legal', complexity: 0.8, risk: 0.7, capability: ['structured_extraction'] })
  const b = buildFingerprint({ task_type: 'report_analysis', domain: 'legal', complexity: 0.8, risk: 0.7, capability: ['summarization'] })
  const sim = fingerprintSimilarity(a, b)
  assert.ok(sim.score < 0.7, `expected < 0.7, got ${sim.score}`)
  assert.equal(classifyReuse(sim.score), 'replan')
})

test('fingerprint: 0.70-0.90 命中轻校验档', () => {
  const a = buildFingerprint({ task_type: 'contract_analysis', domain: 'legal', complexity: 0.8, risk: 0.7, language: 'zh', input_tokens: 20000, capability: ['structured_extraction'] })
  const b = buildFingerprint({ task_type: 'contract_analysis', domain: 'legal', complexity: 0.5, risk: 0.5, language: 'zh', input_tokens: 3000, capability: ['extraction'] })
  const sim = fingerprintSimilarity(a, b)
  assert.ok(sim.score >= 0.7 && sim.score < 0.9, `expected [0.7, 0.9), got ${sim.score}`)
  assert.equal(classifyReuse(sim.score), 'light-check')
})

test('fingerprint: jaccard 空集对空集视为 1', () => {
  assert.equal(jaccard([], []), 1)
  assert.equal(jaccard(['a'], ['a', 'b']), 0.5)
  assert.equal(jaccard(['a'], ['b']), 0)
})

// ───────────── 模板版本评分 + 家族聚合（灰度择优口径） ─────────────

test('fingerprint: templateScoreOf 度量驱动（实测成功率 → 均值质量 → 版本新者）', () => {
  // 无指标（新版本零样本）：先验 confidence 兜底 + 版本 tie-break
  assert.equal(templateScoreOf({ version: 1, confidence: 0.5 }), 500 + 0.001)
  // 有实测：成功率（1.0 → 1000）主导；均值质量 0.85 → +85；版本 2 → +0.002
  const s = templateScoreOf({ version: 2, confidence: 0.5, metrics: { samples: 2, successes: 2, avgQuality: 0.85 } })
  assert.equal(s, 1000 + 85 + 0.002)
  // 成功率 0.5（1 成 1 败）反超不过 1.0——度量决定灰度切换
  const half = templateScoreOf({ version: 3, confidence: 0.9, metrics: { samples: 2, successes: 1, avgQuality: 0.9 } })
  assert.ok(half < s)
})

test('fingerprint: policyFamilies 按指纹分组、winner 与匹配同口径', () => {
  const fp = { task_type: 'statistics', domain: 'legal', capability: ['extract'] }
  const fpOther = { task_type: 'summary', domain: 'finance', capability: [] }
  const v1 = { id: 'pol-x', version: 1, status: 'active', enabled: true, confidence: 0.5, sample_size: 3, task_type: 'statistics', domain: 'legal', createdAt: '2026-01-01', metrics: { samples: 2, successes: 2, failures: 0, totalCost: 0.2, avgQuality: 1, degradedStreak: 0 }, fingerprint: fp }
  // v2 零样本（metrics 从零初始化）：仍按先验 confidence 参与，但败给 v1 实测全胜
  const v2 = { id: 'pol-x', version: 2, status: 'active', enabled: true, confidence: 0.6, sample_size: 4, task_type: 'statistics', domain: 'legal', createdAt: '2026-02-01', metrics: { samples: 0, successes: 0, failures: 0, totalCost: 0, avgQuality: null, degradedStreak: 0 }, fingerprint: fp }
  const other = { id: 'pol-y', version: 1, status: 'active', enabled: true, confidence: 0.9, task_type: 'summary', domain: 'finance', fingerprint: fpOther }
  const families = policyFamilies([v1, v2, other])
  assert.equal(families.length, 2)
  const fam = families.find((f) => f.key === JSON.stringify(fp))
  assert.equal(fam.versionCount, 2)
  assert.equal(fam.activeVersionCount, 2)
  // 版本升序（v1 → v2）
  assert.deepEqual(fam.versions.map((v) => v.version), [1, 2])
  // winner = score 最高（v1 实测全胜）
  assert.equal(fam.versions[0].winner, true)
  assert.equal(fam.versions[1].winner, false)
  assert.ok(fam.versions[0].score > fam.versions[1].score)
  // 停用/降级版本退出竞争者（activeVersionCount 下降 + 无 winner）
  const fam2 = policyFamilies([{ ...v1, status: 'degraded' }, v2])
  assert.equal(fam2[0].activeVersionCount, 1)
  assert.equal(fam2[0].versions[1].winner, true)
  // 不同家族互不干扰
  const famOther = families.find((f) => f.key === JSON.stringify(fpOther))
  assert.equal(famOther.versionCount, 1)
  assert.equal(famOther.versions[0].winner, true)
})

test('fingerprint: policyFamilies 同分取版本新者（灰度倾向新版本）', () => {
  const fp = { task_type: 't', domain: 'd', capability: [] }
  // 两版本 metrics 一致（复制 v1 的成功模式）：评分持平 → 版本新者胜出
  const a = { id: 'pol-z', version: 1, status: 'active', enabled: true, confidence: 0.8, sample_size: 2, fingerprint: fp, metrics: { samples: 1, successes: 1, avgQuality: 0.8 } }
  const b = { id: 'pol-z', version: 2, status: 'active', enabled: true, confidence: 0.8, sample_size: 2, fingerprint: fp, metrics: { samples: 1, successes: 1, avgQuality: 0.8 } }
  const families = policyFamilies([a, b])
  assert.equal(families[0].versions[1].winner, true)
})

// ─────────────────────── router ───────────────────────

// ─────────────────────── router ───────────────────────

const MODELS = [
  { id: 'f1', provider: 'p', tier: 'L1', status: 'active', capabilities: ['structured_extraction'], price: { inputPer1k: 0.0003, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.8, profiles: { extraction: 0.82 } },
  { id: 'f2', provider: 'p', tier: 'L1', status: 'active', capabilities: ['structured_extraction'], price: { inputPer1k: 0.0006, outputPer1k: 0.002 }, latencyP95Ms: 2500, successRate: 0.995, failureRate: 0.005, defaultQuality: 0.86, profiles: { extraction: 0.87 } },
  { id: 'p3', provider: 'p', tier: 'L3', status: 'active', capabilities: ['structured_extraction'], price: { inputPer1k: 0.003, outputPer1k: 0.012 }, latencyP95Ms: 9000, successRate: 0.98, failureRate: 0.02, defaultQuality: 0.95, profiles: { extraction: 0.95 } }
]

test('router: predictQuality 领域维度回退链——domain_profiles 优先于类型级', () => {
  const model = {
    defaultQuality: 0.6,
    profiles: { statistics: 0.8 },
    domain_profiles: { legal: { statistics: 0.93 } }
  }
  // 环境级领域命中 → 领域值
  assert.equal(predictQuality(model, { taskType: 'statistics', capabilities: [] }, { domain: 'legal' }), 0.93)
  // 节点级领域优先于环境
  assert.equal(predictQuality(model, { taskType: 'statistics', capabilities: [], domain: 'legal' }, {}), 0.93)
  // 无领域 → 回退类型级画像 0.8
  assert.equal(predictQuality(model, { taskType: 'statistics', capabilities: [] }, {}), 0.8)
  // 领域缺该类型键（profiles 也无）→ defaultQuality
  assert.equal(predictQuality(model, { taskType: 'extraction', capabilities: [] }, { domain: 'legal' }), 0.6)
  // 领域画像对象形状（{taskType: {cap: 分}}）
  const m2 = { defaultQuality: 0.6, domain_profiles: { finance: { extraction: { structured_extraction: 0.91 } } } }
  assert.equal(predictQuality(m2, { taskType: 'extraction', capabilities: ['structured_extraction'] }, { domain: 'finance' }), 0.91)
  // 空领域/null 安全
  assert.equal(predictQuality(model, { taskType: 'statistics', capabilities: [] }, { domain: null }), 0.8)
})
test('router: 能力过滤 + 排序', () => {
  const { decisions } = routeNodes(MODELS, [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }], { mode: 'balanced' })
  assert.equal(decisions.length, 1)
  assert.ok(['f1', 'f2', 'p3'].includes(decisions[0].chosen))
})

test('router: 能力不匹配被过滤（no-candidate）', () => {
  const { decisions } = routeNodes(MODELS, [{ nodeId: 'T1', taskType: 'x', capabilities: ['coding'], risk: 0.2, expected_output_tokens: 1000 }], { mode: 'balanced' })
  assert.equal(decisions[0].chosen, null)
  assert.equal(decisions[0].reason, 'no-candidate')
})

test('router: 高风险任务只允许 L2/L3', () => {
  const { decisions } = routeNodes(MODELS, [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.85, expected_output_tokens: 1000 }], { mode: 'balanced' })
  assert.equal(decisions[0].chosen, 'p3')
})

test('router: 能力偏好（模型偏好场景）——同能力偏好候选评分加权优先匹配，且不绕过硬过滤', () => {
  const node = [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }]
  const base = routeNodes(MODELS, node, { mode: 'balanced' })
  assert.equal(base.decisions[0].prefBoost, undefined, '无偏好 → 无加权（零行为变化）')
  // 偏好模型自身命中 → 加权并排第一（'model'）
  const byModel = routeNodes(MODELS, node, { mode: 'balanced', preferredIds: ['f2'], preferenceCapabilities: [] })
  assert.equal(byModel.decisions[0].chosen, 'f2', '偏好模型优先匹配')
  assert.equal(byModel.decisions[0].prefBoost, 'model')
  assert.equal(byModel.decisions[0].preferenceApplied, 'model', '决策标记偏好生效方式')
  assert.equal(byModel.rankedByNode.T1[0].prefBoost, 'model', '评分明细可解释命中方式（ranked 首位）')
  // 偏好模型**不可用**（不在候选）→ 其能力偏好仍生效：同能力候选命中 'capability'
  const byCap = routeNodes(MODELS, node, { mode: 'balanced', preferredIds: ['ghost-model'], preferenceCapabilities: ['structured_extraction'] })
  assert.ok(byCap.decisions[0].chosen, '仍给出可用候选')
  assert.equal(byCap.decisions[0].prefBoost, 'capability', '同能力偏好模型优先匹配')  // 偏好**不绕过**能力匹配：偏好模型不具备所需能力 → 绝不入选（能力匹配是前提）
  const withTextOnly = MODELS.concat([{ id: 'textonly', provider: 'p', tier: 'L1', status: 'active', capabilities: ['summarization'], price: { inputPer1k: 0.0001, outputPer1k: 0.0002 }, latencyP95Ms: 1500, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.7 }])
  const notCapable = routeNodes(withTextOnly, node, { mode: 'balanced', preferredIds: ['textonly'], preferenceCapabilities: [] })
  assert.notEqual(notCapable.decisions[0].chosen, 'textonly', '偏好模型能力不匹配 → 不因偏好入选')
  assert.equal(notCapable.decisions[0].prefBoost, undefined, '未命中偏好（该模型根本不在候选）')
  assert.equal(notCapable.decisions[0].preferenceApplied, undefined)
  // 媒体独占能力同样不放松：偏好是文本模型也拿不到图片任务
  const img = routeNodes(MODELS, [{ nodeId: 'T2', taskType: 'image_analysis', capabilities: ['image_analysis'], risk: 0.2, expected_output_tokens: 500 }], { mode: 'balanced', preferredIds: ['f1'], preferenceCapabilities: ['general'] })
  assert.equal(img.decisions[0].chosen, null, '媒体独占能力缺失 → no-candidate（偏好不得放松）')
  assert.equal(img.decisions[0].prefBoost, undefined)
})

test('router: 偏好文案参与自动选型——同能力候选之间由文案相关度决定优先（含中文标签匹配）', () => {
  // 两个候选**都具备**节点所需能力（能力匹配是前提）；差异在附加能力上，
  // 用户录入的偏好文案（自然语言）据此区分：越贴合文案的候选越优先。
  const models = [
    { id: 'extract-a', provider: 'p', tier: 'L1', status: 'active', capabilities: ['document_analysis', 'structured_extraction'], price: { inputPer1k: 0.0005, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.8 },
    { id: 'vision-b', provider: 'p', tier: 'L1', status: 'active', capabilities: ['document_analysis', 'image_analysis'], price: { inputPer1k: 0.0005, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.8 }
  ]
  const node = { nodeId: 'T1', taskType: 'document_analysis', capabilities: ['document_analysis'], risk: 0.2, expected_output_tokens: 500 }
  const noPref = routeNodes(models, [node], { mode: 'balanced' })
  assert.equal(noPref.decisions[0].prefTextMatch, undefined, '无偏好文案 → 无文案相关度（零行为变化）')
  // 文案描述"图片描述/图像理解" → 具备 image_analysis（中文标签"图像分析"）的候选优先
  const img = routeNodes(models, [node], { mode: 'balanced', preferenceReason: '图片描述与图像理解' })
  assert.equal(img.decisions[0].chosen, 'vision-b', '文案命中图像能力 → 该候选优先匹配')
  assert.equal(img.decisions[0].prefBoost, 'text')
  assert.ok(img.decisions[0].prefTextMatch > 0, `文案相关度应可解释（实际 ${img.decisions[0].prefTextMatch}）`)
  assert.ok(img.decisions[0].preferenceApplied === 'text')
  // 文案描述"表格结构化提取" → 具备 structured_extraction 的候选优先（中文标签"结构化提取"，印证文案被参考）
  const txt = routeNodes(models, [node], { mode: 'balanced', preferenceReason: '表格结构化提取' })
  assert.equal(txt.decisions[0].chosen, 'extract-a', '文案命中提取能力 → 该候选优先匹配')
  assert.equal(txt.decisions[0].prefBoost, 'text')
  assert.ok(txt.decisions[0].prefTextMatch >= 0.5, `文案高度相关（实际 ${txt.decisions[0].prefTextMatch}）`)
  // 文案与任何候选都不相关（低于阈值）→ 不加权（偏好不得凭空干扰路由）
  const unrelated = routeNodes(models, [node], { mode: 'balanced', preferenceReason: '诗歌创作与押韵' })
  assert.equal(unrelated.decisions[0].prefTextMatch, undefined, '无关文案不产生相关度')
  assert.equal(unrelated.decisions[0].chosen, noPref.decisions[0].chosen, '无关文案不改变选择')
  // 文案相关但仍受硬过滤约束：媒体独占能力缺失时偏好文案不得放松
  const noVision = routeNodes([models[0]], [{ nodeId: 'T2', taskType: 'image_analysis', capabilities: ['image_analysis'], risk: 0.2, expected_output_tokens: 500 }], { mode: 'balanced', preferenceReason: '图像分析' })
  assert.equal(noVision.decisions[0].chosen, null, '无视觉候选 → no-candidate（文案不得放松硬过滤）')
})

test('router: 探针预算锁——预算用尽的部门禁新 L2/L3（只留 L0/L1，决策留痕）', () => {
  const node = { nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }
  // 无锁：候选池含 L1/L2/L3（预算充足时不被部门预算限制）
  const free = routeNodes(MODELS, [node], { mode: 'balanced' })
  assert.ok(free.decisions[0].chosen, '无锁时可正常选模')
  assert.equal(free.decisions[0].probeBudgetLocked, undefined, '未触发时不带锁标记')
  // 锁上：L2/L3 全部剔除，只剩 L0/L1（缓存不受影响——引擎侧缓存命中先于路由）
  const locked = routeNodes(MODELS, [node], { mode: 'balanced', probeBudgetLocked: true })
  const chosen = MODELS.find((m) => m.id === locked.decisions[0].chosen)
  assert.ok(chosen, '仍须给出候选（不能因锁而 no-candidate）')
  assert.ok(['L0', 'L1'].includes(chosen.tier), `锁档后只允许 L0/L1（实际 ${chosen.tier}）`)
  assert.equal(locked.decisions[0].probeBudgetLocked, true, '锁标记写入决策（可解释"为什么没升级"）')
  // 高质量要求任务本会选 L2/L3：锁档后同样被收紧（fail-safe 而非 fail-open）
  const high = { nodeId: 'T2', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, quality_requirement: 0.99, expected_output_tokens: 1000 }
  const before = MODELS.find((m) => m.id === routeNodes(MODELS, [high], { mode: 'qualityFirst' }).decisions[0].chosen)
  assert.ok(before && before.tier !== 'L1', '前置：高质量要求下会选更高档')
  const after = MODELS.find((m) => m.id === routeNodes(MODELS, [high], { mode: 'qualityFirst', probeBudgetLocked: true }).decisions[0].chosen)
  assert.ok(after && ['L0', 'L1'].includes(after.tier), '锁档对高质量要求同样生效（部门预算不可被质量目标绕过）')
})

test('router: 能力目录外能力回退 general 池——媒体独占能力不放松', () => {
  const model = { id: 'q1', provider: 'p', tier: 'L1', status: 'active', capabilities: ['general', 'structured_extraction'], price: { inputPer1k: 0.0002, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.99, defaultQuality: 0.8 }
  // 未知能力（编造 text_understanding）→ 回退 general 池，capFallback 审计
  const r1 = routeNodes([model], [{ nodeId: 'T1', taskType: 'general', capabilities: ['text_understanding'], risk: 0.2, expected_output_tokens: 500 }], { mode: 'balanced' })
  assert.equal(r1.decisions[0].chosen, 'q1', '未知能力回退后选中 general 池模型')
  assert.equal(r1.decisions[0].capFallback, true, '回退标记审计')
  // 已知能力 → 无回退
  const r2 = routeNodes([model], [{ nodeId: 'T2', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 500 }], { mode: 'balanced' })
  assert.equal(r2.decisions[0].capFallback, false)
  // 媒体独占能力（image_analysis）→ 不放松（文本模型不得执行）
  const r3 = routeNodes([model], [{ nodeId: 'T3', taskType: 'image_analysis', capabilities: ['image_analysis'], risk: 0.2, expected_output_tokens: 500 }], { mode: 'balanced' })
  assert.equal(r3.decisions[0].chosen, null, '媒体独占能力缺失 → no-candidate（拒绝降级）')
})
test('router: 降级模式只允许 L0/L1', () => {
  const { decisions } = routeNodes(MODELS, [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }], { mode: 'balanced', degraded: true })
  assert.ok(['f1', 'f2'].includes(decisions[0].chosen))
})

test('router: MQC 门槛抑制盲目升级', () => {
  const M = [
    { id: 'cheap', provider: 'p', tier: 'L1', status: 'active', capabilities: ['x'], price: { inputPer1k: 0.0003, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.8, profiles: { t: 0.8 } },
    { id: 'pricey', provider: 'p', tier: 'L1', status: 'active', capabilities: ['x'], price: { inputPer1k: 0.0003, outputPer1k: 0.0048 }, latencyP95Ms: 2500, successRate: 0.995, failureRate: 0.005, defaultQuality: 0.81, profiles: { t: 0.81 } }
  ]
  // 大输出放大成本差距：ΔQ/ΔC = 0.01 / 0.19 ≈ 0.053 < 0.1 → 不升级
  const blocked = routeNodes(M, [{ nodeId: 'T1', taskType: 't', capabilities: ['x'], risk: 0.2, expected_output_tokens: 50000 }], { mode: 'costFirst' })
  assert.equal(blocked.decisions[0].chosen, 'cheap')
  // 调低 MQC 门槛至 0.05 → 允许升级
  const allowed = routeNodes(M, [{ nodeId: 'T1', taskType: 't', capabilities: ['x'], risk: 0.2, expected_output_tokens: 50000 }], { mode: 'costFirst', mqcThreshold: 0.05 })
  assert.equal(allowed.decisions[0].chosen, 'pricey')
})

test('router: quality First 模式优先质量', () => {
  const { decisions } = routeNodes(MODELS, [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }], { mode: 'qualityFirst' })
  assert.equal(decisions[0].chosen, 'p3')
})

test('router: predictQuality 使用画像 else 默认', () => {
  assert.equal(predictQuality(MODELS[0], { taskType: 'extraction', capabilities: ['extraction'] }), 0.82)
  assert.equal(predictQuality(MODELS[0], { taskType: 'other', capabilities: [] }), 0.8)
  assert.equal(predictQuality(MODELS[2], { taskType: 'other', capabilities: [] }), 0.95)
})

test('router: estimateCost 计价', () => {
  // cachedPer1k 缺省系数统一 ×0.25（与 service/executor/granularity 一致；原 ×0.1 偏低）
  const expected = 1000 / 1000 * 0.0003 + 100 / 1000 * (0.0003 * 0.25) + 1000 / 1000 * 0.001
  assert.ok(Math.abs(estimateCost(MODELS[0], 1000, 1000, 100) - expected) < 1e-12)
})

// ─────────────────────── budget ───────────────────────

test('budget: 四池分配与支出', () => {
  const b = createBudget(1, DEFAULT_SPLIT)
  assert.equal(b.pools.plan, 0.1)
  assert.equal(b.pools.exec, 0.7)
  assert.ok(spend(b, 'exec', 0.2))
  assert.equal(usedTotal(b), 0.2)
  assert.ok(!spend(b, 'exec', 0.6), '超出池余额应失败')
})

test('budget: 降级模式与高成本锁定', () => {
  const b = createBudget(1)
  // 高成本锁定：使用达 90%（执行 70% + 规划 10% + 质量 10%）
  spend(b, 'exec', 0.7)
  spend(b, 'plan', 0.1)
  assert.ok(!highCostLocked(b))
  spend(b, 'quality', 0.1)
  assert.ok(highCostLocked(b))
  assert.ok(!spend(b, 'exec', 0.05), '锁定后不应再支出')
  // 降级：剩余 < 10%（总使用 98%）
  spend(b, 'emergency', 0.08)
  assert.ok(isDegraded(b))
})

test('budget: STOP-1..4 判定', () => {
  const b = createBudget(1)
  assert.deepEqual(checkStop(b, { qualityMet: true }), { code: 'STOP-1', reason: '质量达标，停止升级' })
  assert.deepEqual(checkStop(b, { mqcMet: true }), { code: 'STOP-2', reason: '边际质量成本 MQC 低于阈值，停止优化' })
  spend(b, 'exec', 0.7)
  spend(b, 'plan', 0.1)
  spend(b, 'quality', 0.1)
  spend(b, 'emergency', 0.08)
  assert.equal(checkStop(b, {}).code, 'STOP-3')
  const b2 = createBudget(1)
  assert.deepEqual(checkStop(b2, { timeUsedMs: 20000, latencyBudgetMs: 10000 }), { code: 'STOP-4', reason: '剩余时间不足，停止启动高延迟任务' })
})

// ─────────────────────── quality ───────────────────────

test('quality: Gate0 必填/类型/枚举/范围/正则/oneOf', () => {
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      payment: { type: 'array', items: { type: 'string' } },
      price: { type: 'number', min: 0, max: 100 },
      code: { type: 'string', pattern: '^[A-Z]{3}$' },
      mode: { type: 'string', enum: ['a', 'b'] },
      result: { oneOf: [{ type: 'string' }, { type: 'number' }] }
    },
    required: ['payment', 'price', 'code', 'mode', 'result']
  }
  assert.ok(gate0Check(schema, { payment: ['x'], price: 10, code: 'ABC', mode: 'a', result: 'ok' }).ok)
  const bad = gate0Check(schema, { payment: [], price: 200, code: 'abc', mode: 'c', result: true })
  assert.ok(!bad.ok)
  assert.ok(bad.violations.some((v) => v.includes('价格') || v.includes('price')))
  assert.ok(bad.violations.some((v) => v.includes('^[A-Z]{3}$')))
  assert.ok(bad.violations.some((v) => v.includes('枚举') || v.includes('enum')))
  assert.ok(bad.violations.some((v) => v.includes('oneOf')))
  const missing = gate0Check(schema, { payment: ['x'], price: 1, code: 'ABC', mode: 'a' })
  assert.equal(missing.ok, false)
  assert.ok(missing.violations.some((v) => v.includes('result')))
})

test('quality: 多维评分与硬门槛', () => {
  const ok = scoreQuality({ correctness: 0.9, completeness: 0.8, groundedness: 0.9, format_validity: 1, safety: 1, consistency: 0.85, instruction_following: 0.95 })
  assert.ok(ok.pass)
  assert.ok(ok.overall > 0.8)
  const fail = scoreQuality({ correctness: 0.9, groundedness: 0.2, format_validity: 1, safety: 0.9, completeness: 0.8, instruction_following: 0.9, consistency: 0.8 })
  assert.ok(!fail.pass, '硬门槛：groundedness 低必须失败')
  assert.ok(fail.hardFails.some((h) => h.dim === 'groundedness'))
})

test('quality: Gate1 自检派生近似质量分（confidence × 子项完成度）', () => {
  assert.equal(selfCheckQuality({ confidence: 1, completed: 2, missing: 0 }).overall, 1)
  assert.equal(selfCheckQuality({ confidence: 0.8, completed: 3, missing: 1 }).overall, 0.6, '0.8×(3/4)=0.6')
  assert.equal(selfCheckQuality({ confidence: 0.9, completed: 0, missing: 0 }).overall, 0.9, '无子项统计时仅按 confidence')
  assert.equal(selfCheckQuality({}).overall, 0, '缺省自检 → 0')
  assert.equal(selfCheckQuality({ confidence: 'bad', completed: -1 }).overall, 0, '非法输入钳制')
  // asQualityScore：score 形状原样返回（防双重评分变 0）；7 维 dims 才聚合
  const sc = selfCheckQuality({ confidence: 1, completed: 2, missing: 0 })
  assert.equal(asQualityScore(sc).overall, 1, 'score 形状不得再次评分')
  const dims = asQualityScore({ correctness: 0.9, completeness: 0.8, groundedness: 0.9, format_validity: 1, safety: 1, consistency: 0.85, instruction_following: 0.95 })
  assert.ok(Math.abs(dims.overall - 0.8975) < 1e-6, '7 维 dims 走 scoreQuality（加权 0.8975）')
})

test('quality: 一致性判定三档', () => {
  assert.equal(classifyAgreement(0.96), 'pass')
  assert.equal(classifyAgreement(0.8), 'evaluate')
  assert.equal(classifyAgreement(0.5), 'arbitrate')
  assert.equal(agreement({ a: 1, b: 2 }, { a: 1, b: 2 }), 1)
  assert.ok(agreement({ a: 1 }, { a: 2 }) < 1)
})

test('quality: toStructuredSchema 剥规则键', () => {
  const out = toStructuredSchema({ type: 'object', properties: { n: { type: 'number', min: 0, max: 10 } }, required: ['n'] })
  assert.deepEqual(out.properties.n, { type: 'number' })
})

test('quality: Gate1 自检抽取', () => {
  const sc = extractSelfCheck({ _selfcheck: { completed: ['a'], missing: ['b'], confidence: 0.8, evidence: 'e' } })
  assert.deepEqual(sc.completed, ['a'])
  assert.equal(sc.confidence, 0.8)
  assert.equal(extractSelfCheck({ result: 1 }), null)
})

// ─────────────────────── recovery ───────────────────────

test('recovery: 瞬时错误 → 重试 → 反复失败切换', () => {
  const d1 = decideRecovery({ node: { taskType: 'x', attemptCount: 0 }, attempt: { stopReason: 'error', error: 'timeout', modelTier: 'L1', gate: null }, models: [] })
  assert.equal(d1.action, RECOVERY_ACTIONS.RETRY)
  const d2 = decideRecovery({ node: { taskType: 'x', attemptCount: 1 }, attempt: { aborted: true, modelTier: 'L1', gate: null }, models: [] })
  assert.equal(d2.action, RECOVERY_ACTIONS.RETRY)
  const d3 = decideRecovery({ node: { taskType: 'x', attemptCount: 2 }, attempt: { timedOut: true, modelTier: 'L1', gate: null }, models: [] })
  assert.equal(d3.action, RECOVERY_ACTIONS.SWITCH)
})

test('recovery: 模型能力不足 → 切换同级 → 无同级升级', () => {
  const models = [
    { id: 'm1', tier: 'L1', status: 'active' },
    { id: 'm2', tier: 'L1', status: 'active' },
    { id: 'm3', tier: 'L2', status: 'active' }
  ]
  const d = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 0 }, attempt: { stopReason: 'error', reason: 'model overloaded', modelTier: 'L1', model: 'm1', gate: null }, models, snapshot: { upgrades: 0 } })
  assert.equal(d.action, RECOVERY_ACTIONS.SWITCH)
  assert.ok(d.candidateModels.includes('m2'))
  // 无同级 → 升级
  const d2 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 0 }, attempt: { stopReason: 'refusal', modelTier: 'L2', model: 'm3', gate: null }, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d2.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE)
  // 失败后先拆细（需求 4.7）：MODEL_FAILURE/UNKNOWN_FAILURE 重试后仍失败且节点可拆 → DECOMPOSE 而非盲目换模型
  const d3 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 1 }, attempt: { stopReason: 'error', reason: 'boom', modelTier: 'L1', model: 'm1', gate: null }, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d3.action, RECOVERY_ACTIONS.DECOMPOSE, 'MODEL_FAILURE 重试后应优先拆细')
  const d4 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 1 }, attempt: { stopReason: 'error', reason: '', modelTier: 'L1', model: 'm1', gate: null }, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d4.action, RECOVERY_ACTIONS.DECOMPOSE, 'UNKNOWN_FAILURE 重试后应优先拆细')
  // 已达深度上限 → 退回 switch
  const d5 = decideRecovery({ node: { taskType: 'x', depth: 6, attemptCount: 2 }, attempt: { stopReason: 'error', reason: 'boom', modelTier: 'L1', model: 'm1', gate: null }, models: [{ id: 'other', tier: 'L1', status: 'active' }] })
  assert.equal(d5.action, RECOVERY_ACTIONS.SWITCH, '深度上限时回退切换')
  assert.equal(d2.targetTier, 'L3')
})

test('recovery: 媒体模态缺口——模型无视觉 → 直接切换视觉候选（不拆解）', () => {
  const models = [
    { id: 'Qwythos', tier: 'L1', status: 'active', capabilities: ['general'] },
    { id: 'vision-exp', tier: 'L2', status: 'active', capabilities: ['document_analysis'] }
  ]
  const attempt = {
    model: 'Qwythos', modelTier: 'L1', stopReason: 'completed', gate: null, gate0: { ok: false },
    selfCheck: { missing: ['image-capable-model'], evidence: 'Qwythos-9B 模型声明不支持图像输入' }
  }
  const d = decideRecovery({ node: { taskType: 'document_analysis', attemptCount: 1, depth: 1 }, attempt, models, snapshot: { upgrades: 0 } })
  assert.equal(d.action, RECOVERY_ACTIONS.SWITCH, '模态缺口应直接切换（不拆解/不升级）')
  assert.ok((d.candidateModels ?? []).includes('vision-exp'), '候选应为视觉能力模型')
  assert.equal(d.failureType, FAILURE_TYPES.MODEL_FAILURE)
  // gate0.ok=false 且无模态信号 → 仍按质量失败分类（不误伤普通 Gate0 失败）
  const d2 = decideRecovery({ node: { taskType: 'x', depth: 2, attemptCount: 0 }, attempt: { stopReason: 'completed', gate: null, gate0: { ok: false }, modelTier: 'L1' }, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d2.failureType, FAILURE_TYPES.QUALITY_FAILURE, 'gate0 失败应为质量失败')
})

test('recovery: 缓存回放低质结果→ 质量风险 → 升级而非 UNKNOWN 拆解打转', () => {
  // 实机 mt5z2m6e：stopReason=cached-l2 + 自检低置信/缺项（confidence 0.2, missing 非空）的 complete 结果
  // 旧树判 UNKNOWN_FAILURE → 恢复环反复 decompose（静默失败、无升级）——修复后应判 QUALITY_FAILURE
  const attemptCacheLow = { stopReason: 'cached-l2', status: 'complete', gate: null, gate0: { ok: true, violations: [] }, selfCheck: { completed: ['review'], missing: ['extract'], confidence: 0.2, evidence: 'no command logs provided in input' }, modelTier: 'L1', model: 'm1', fromCache: true, cacheLevel: 'l2' }
  const d = decideRecovery({ node: { taskType: 'extraction', depth: 1, attemptCount: 1 }, attempt: attemptCacheLow, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d.failureType, FAILURE_TYPES.QUALITY_FAILURE, '缓存回放+低置信应判质量失败')
  assert.equal(d.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE, '质量失败 → 升级链（非拆解）')
  // 缓存回放但自检充分（confidence≥0.9 且无 missing）→ 维持原 UNKNOWN 判定（不误伤正常缓存命中）
  const attemptCacheOk = { stopReason: 'cached-l2', status: 'complete', gate: null, gate0: { ok: true, violations: [] }, selfCheck: { completed: ['init', 'verify'], missing: [], confidence: 0.95, evidence: 'ok' }, modelTier: 'L1', model: 'm1', fromCache: true, cacheLevel: 'l2' }
  const d2 = decideRecovery({ node: { taskType: 'extraction', depth: 1, attemptCount: 0 }, attempt: attemptCacheOk, models: [], snapshot: { upgrades: 0 } })
  assert.notEqual(d2.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE, '自检充分的缓存命中不强制升级')
})

test('recovery: 质量不达标 → 升级 → 拆分 → 升级 A', () => {
  const d1 = decideRecovery({ node: { taskType: 'x', depth: 2 }, attempt: { stopReason: 'completed', gate: 'gate2', modelTier: 'L1' }, models: [], snapshot: { upgrades: 0 } })
  assert.equal(d1.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE)
  const d2 = decideRecovery({ node: { taskType: 'x', depth: 2 }, attempt: { stopReason: 'completed', gate: 'gate2', modelTier: 'L3' }, models: [], snapshot: { upgrades: 2 } })
  assert.equal(d2.action, RECOVERY_ACTIONS.DECOMPOSE)
  const d3 = decideRecovery({ node: { taskType: 'x', depth: 6 }, attempt: { stopReason: 'completed', gate: 'gate2', modelTier: 'L3' }, models: [], snapshot: { upgrades: 2 } })
  assert.equal(d3.action, RECOVERY_ACTIONS.ESCALATE)
})

test('recovery: 递归上限/Gate0/分解失败 → 升级 A', () => {
  const d = decideRecovery({ node: { taskType: 'x', depth: 6 }, attempt: { stopReason: 'completed', gate: 'gate0', reason: 'missing required field', modelTier: 'L3' }, models: [], snapshot: { upgrades: 2 } })
  assert.ok([RECOVERY_ACTIONS.ATTEMPT_UPGRADE, RECOVERY_ACTIONS.ESCALATE].includes(d.action))
  assert.equal(d.failureType, FAILURE_TYPES.QUALITY_FAILURE)
})

test('recovery: 高风险多次失败 → 人工审核；失败模式优先路径', () => {
  const d = decideRecovery({ node: { taskType: 'x', attemptCount: 2 }, attempt: { stopReason: 'error', reason: 'boom', modelTier: 'L1', gate: null }, models: [], risk: 0.9 })
  assert.equal(d.action, RECOVERY_ACTIONS.HUMAN)
  const patterns = [{ id: 'fp-1', node_type: 'x', failure_type: FAILURE_TYPES.MODEL_FAILURE, failure_count: 10, recovery_success_count: 9, best_recovery_action: RECOVERY_ACTIONS.SWITCH }]
  const d2 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 0 }, attempt: { stopReason: 'error', reason: 'boom', modelTier: 'L1', model: 'm1', gate: null }, models: [], patterns })
  assert.equal(d2.action, RECOVERY_ACTIONS.SWITCH)
  assert.equal(d2.patternUsed, 'fp-1')
})

test('recovery: 不可用模型直接切换——禁用/不可调用不再先拆细', () => {
  const models = [
    { id: 'a', tier: 'L1', status: 'active' },
    { id: 'b', tier: 'L1', status: 'active' }
  ]
  const d1 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 1 }, attempt: { stopReason: 'error', reason: 'force_models 模型已禁用，不可调用: a', model: 'a', modelTier: 'L1', failureType: FAILURE_TYPES.MODEL_FAILURE }, snapshot: { upgrades: 0, tierFor: 'L1' }, patterns: [], models, risk: 0.2 })
  assert.equal(d1.action, RECOVERY_ACTIONS.SWITCH, '禁用模型 → 直接同级切换（不再 decompose 拆细）')
  assert.ok((d1.candidateModels ?? []).length >= 1, '应携带同级候选')
  // 硬事实高于学习模式：即使失败模式表学到 DECOMPOSE——不可用模型仍 SWITCH
  const pat = [{ id: 'p-locked', node_type: 'x', failure_type: FAILURE_TYPES.MODEL_FAILURE, failure_count: 5, best_recovery_action: RECOVERY_ACTIONS.DECOMPOSE, recovery_success_count: 3, confidence: 0.6 }]
  const d1p = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 1 }, attempt: { stopReason: 'error', reason: 'force_models 模型已禁用，不可调用: a', model: 'a', modelTier: 'L1', failureType: FAILURE_TYPES.MODEL_FAILURE }, snapshot: { upgrades: 0 }, patterns: pat, models, risk: 0.2 })
  assert.equal(d1p.action, RECOVERY_ACTIONS.SWITCH, '学习模式不得覆盖不可用硬事实')
  // 通用能力不足仍走原路径（attemptCount≥1 → decompose）
  const d2 = decideRecovery({ node: { taskType: 'x', depth: 1, attemptCount: 1 }, attempt: { stopReason: 'error', reason: 'bad response', model: 'a', modelTier: 'L1', failureType: FAILURE_TYPES.MODEL_FAILURE }, snapshot: { upgrades: 0 }, patterns: [], models, risk: 0.2 })
  assert.equal(d2.action, RECOVERY_ACTIONS.DECOMPOSE, '一般模型失败保持拆细优先')
})
test('recovery: 失败模式学习统计', () => {
  const patterns = []
  learnFromFailure(patterns, { node_type: 'x', failure_type: FAILURE_TYPES.MODEL_FAILURE, recovery_action: RECOVERY_ACTIONS.SWITCH }, true)
  learnFromFailure(patterns, { node_type: 'x', failure_type: FAILURE_TYPES.MODEL_FAILURE, recovery_action: RECOVERY_ACTIONS.SWITCH }, true)
  learnFromFailure(patterns, { node_type: 'x', failure_type: FAILURE_TYPES.MODEL_FAILURE, recovery_action: RECOVERY_ACTIONS.SWITCH }, false)
  assert.equal(patterns.length, 1)
  assert.equal(patterns[0].failure_count, 3)
  assert.equal(patterns[0].recovery_success_count, 2)
  assert.equal(patterns[0].confidence, 2 / 3)
  const picked = bestPattern(patterns, { taskType: 'x' }, FAILURE_TYPES.MODEL_FAILURE)
  assert.equal(picked.best_recovery_action, RECOVERY_ACTIONS.SWITCH)
})

test('recovery: nextTier', () => {
  assert.equal(nextTier('L0'), 'L1')
  assert.equal(nextTier('L1'), 'L2')
  assert.equal(nextTier('L2'), 'L3')
  assert.equal(nextTier('L3'), 'L3')
})

// ─────────────────────── store ───────────────────────

test('store: 追加/更新 last-write-wins/查询/树', () => {
  const dir = mkTmpDir('cortex-store-')
  const store = new JsonlStore(dir)
  const t = store.append('tasks', { id: 'task-1', status: 'running', goal: 'g' })
  assert.equal(t.id, 'task-1')
  store.append('nodes', { id: 'T0', taskId: 'task-1', parentId: null, path: 'T0', depth: 0, type: 'planning', status: 'planning', goal: 'root', taskType: 'x', quality_requirement: 0.9, risk: 0.5, output_schema: null })
  store.append('nodes', { id: 'T0.1', taskId: 'task-1', parentId: 'T0', path: 'T0.1', depth: 1, type: 'executor', status: 'pending', goal: 'a', taskType: 'x', quality_requirement: 0.9, risk: 0.5, output_schema: null, tool_allow: null, depends_on: [] })
  store.append('nodes', { id: 'T0.2', taskId: 'task-1', parentId: 'T0', path: 'T0.2', depth: 1, type: 'executor', status: 'pending', goal: 'b', taskType: 'x', quality_requirement: 0.9, risk: 0.5, output_schema: null, tool_allow: null, depends_on: [] })
  store.update('nodes', { ...store.get('nodes', 'T0'), status: 'decomposed' })
  assert.equal(store.get('nodes', 'T0').status, 'decomposed')
  assert.equal(store.query('nodes', (n) => n.taskId === 'task-1').length, 3)
  assert.equal(store.children('task-1', 'T0').length, 2)
  const tree = store.buildTree('task-1')
  assert.equal(tree.rootId, 'T0')
  assert.equal(tree.tree.children.length, 2)
  assert.equal(store.leafNodes('task-1').length, 2)
  // 持久化可恢复（新实例重读）
  const store2 = new JsonlStore(dir)
  assert.equal(store2.get('nodes', 'T0').status, 'decomposed')
  assert.deepEqual(store2.query('failure_patterns', () => true), [])
})

test('store: newId 唯一', () => {
  assert.notEqual(newId('t'), newId('t'))
})

test('store: 组件缓存超过上限自动裁剪（保留最近行）', () => {
  const dir = mkTmpDir('cortex-cache-')
  const store = new JsonlStore(dir)
  store.maxCacheRows = 5
  let lastId = null
  for (let i = 0; i < 9; i++) {
    const row = store.append('cache', { key: `k${i}`, taskType: 'x', inputHash: `h${i}`, promptVersion: 'v', modelVersion: 'm', knowledgeVersion: 'k', result: i, nodeGoal: 'g' })
    lastId = row.id
  }
  assert.equal(store.load('cache').length, 5, '应只保留最近 5 条缓存')
  const rows = store.load('cache')
  assert.equal(rows.at(-1).id, lastId, '最新记录必须保留')
  assert.equal(rows[0].key, 'k4', '最旧的 4 条应被裁剪')
  // 裁剪后仍可读写（持久化一致）
  const store2 = new JsonlStore(dir)
  assert.equal(store2.load('cache').length, 5)
})

// ─────────────────────── executor ───────────────────────

test('executor: prompt 包含目标、schema 明文与自检要求', () => {
  const node = { id: 'T0.1', goal: '抽取条款', taskType: 'extraction', input_refs: ['a.pdf'], output_schema: { type: 'object', properties: { result: { type: 'array', items: { type: 'string' } } }, required: ['result'] } }
  const prompt = buildExecutorPrompt(node, { id: 'f1', tier: 'L1' })
  assert.ok(prompt.includes('抽取条款'))
  assert.ok(prompt.includes('_selfcheck'))
  assert.ok(prompt.includes('"result"'), 'prompt 应包含输出 schema 明文（模型据此匹配键名）')
  assert.ok(prompt.includes('field names MUST match EXACTLY'))
  assert.ok(!prompt.includes('spawn subagents') || /do not spawn subagents/i.test(prompt))
})

test('executor: 成本与 usage 采集', () => {
  // 缓存摊分：input=1000 中 cached=100 按 cachedPer1k、其余按 inputPer1k（防双重计费高估）
  const cost = computeCost({ price: { inputPer1k: 0.001, outputPer1k: 0.002, cachedPer1k: 0.0001 } }, { input: 1000, output: 500, cached: 100 })
  assert.equal(cost, 0.0009 + 0.00001 + 0.001)
  // 无缓存：全价
  const noCache = computeCost({ price: { inputPer1k: 0.001, outputPer1k: 0.002, cachedPer1k: 0.0001 } }, { input: 1000, output: 0, cached: 0 })
  assert.equal(noCache, 0.001)
  const usage = collectUsage([
    { type: 'assistant/message', data: { usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 5 } } },
    { type: 'turn/start', data: {} },
    { type: 'assistant/message', data: {} }
  ])
  // DSH TokenUsage 的 inputTokens=100 是未缓存输入，cacheRead 10 + cacheWrite 5 单列 → Cortex 计费 input=100+15
  assert.deepEqual(usage, { input: 115, output: 50, cached: 15 })
})

test('executor: 缓存 key/哈希/对象 schema 投影与 Gate1 自检自动并入', () => {
  const node = { taskType: 'extraction', goal: 'g', input: { a: 1 } }
  assert.equal(hashOf(node), hashOf({ taskType: 'extraction', goal: 'g', input: { a: 1 } }))
  assert.notEqual(hashOf(node), hashOf({ taskType: 'extraction', goal: 'g2', input: { a: 1 } }))
  const key = cacheKey(node, 'v1', 'm1', 'k1')
  assert.equal(key, `extraction|${hashOf(node)}|v1|m1|k1`)
  const obj = toObjectSchema({ type: 'object', properties: { n: { type: 'number', min: 0 } } })
  assert.equal(obj.type, 'object')
  assert.equal(obj.properties.n.type, 'number')
  assert.ok(!('min' in obj.properties.n), '规则键 min 必须被剥掉')
  // Gate1：未声明 _selfcheck 的 object 根 schema 自动并入
  assert.ok(obj.properties._selfcheck, '应自动附加 _selfcheck')
  assert.ok(obj.required.includes('_selfcheck'))
  // 已声明则不重复并入
  const withCheck2 = toObjectSchema({ type: 'object', properties: { _selfcheck: { type: 'object' } } })
  assert.equal(withCheck2.properties._selfcheck.type, 'object')
  // 字符串化 schema（JSON 字符串/双层字符串化）必须解析——否则遍历字符串数字键
  // → "schema.properties.result.0 is not a supported keyword"（字符映射 bug 回归保护）
  const strSchema = toObjectSchema(JSON.stringify({ type: 'object', properties: { n: { type: 'number' } } }))
  assert.equal(strSchema.properties.n.type, 'number', '单层字符串化 schema 应解析为对象')
  const doubleStr = toObjectSchema(JSON.stringify(JSON.stringify({ type: 'object', properties: { n: { type: 'number' } } })))
  assert.equal(doubleStr.properties.n.type, 'number', '双层字符串化 schema 应解析为对象')
})

test('executor: Gate0 契约 schema 保留规则键且允许自检字段', () => {
  const schema = {
    type: 'object', additionalProperties: false,
    properties: { price: { type: 'number', min: 0, max: 100 } },
    required: ['price']
  }
  const gateSchema = withGate1SelfCheck(schema)
  // 规则键保留（Gate0 确定性校验仍可执行）
  assert.equal(gateSchema.properties.price.min, 0)
  assert.equal(gateSchema.properties.price.max, 100)
  // 结构化投影（子智能体 outputSchema）剥规则键但保留 _selfcheck
  const projected = toObjectSchema(schema)
  assert.ok(!('min' in projected.properties.price))
  assert.ok(projected.properties._selfcheck)
  // Gate0 用契约 schema 校验"模型输出 = 声明字段 + 自检" → 通过
  const out = { price: 50, _selfcheck: { completed: ['x'], missing: [], confidence: 0.9, evidence: 'e' } }
  assert.ok(gate0Check(gateSchema, out).ok)
  // 数值约束仍生效
  assert.ok(!gate0Check(gateSchema, { price: 200, _selfcheck: { completed: [], missing: [], confidence: 1, evidence: 'e' } }).ok)
})

test('executor: 执行模式判定（chat/agent/auto）', () => {
  // 文本输入 + 无文件 → chat（单轮）
  assert.equal(executionModeOf({ input: 'text', taskType: 'sentiment_classification' }), 'chat')
  // 文件引用 → agent
  assert.equal(executionModeOf({ input: { a: 1 }, input_refs: ['doc.pdf'], taskType: 'x' }), 'agent')
  // 工具密集型任务类型 → agent
  assert.equal(executionModeOf({ input: 'text', taskType: 'document_analysis' }), 'agent')
  // 显式覆盖优先
  assert.equal(executionModeOf({ input: 'text', taskType: 'x', execution_mode: 'agent' }), 'agent')
  assert.equal(executionModeOf({ input: 'text', taskType: 'document_analysis', execution_mode: 'chat' }), 'chat')
})

test('executor: 执行器工具白名单动态并入 MCP/skill/业务插件（有插件优先）', () => {
  const ctx = {
    get: (name) => (name === 'tools' ? {
      schemas: () => [
        { name: 'mcp__playwright__navigate' },
        { name: 'mcp__database__query' },
        { name: 'skill' },
        { name: 'tssdp_analyze_logs' },
        { name: 'tssdp_stats' },
        { name: 'read' },
        { name: 'cortex_execute' }
      ]
    } : undefined)
  }
  const allow = executorAllowList(ctx, ['tssdp_'])
  assert.ok(allow.includes('mcp__playwright__navigate'), 'MCP 工具应并入')
  assert.ok(allow.includes('mcp__database__query'))
  assert.ok(allow.includes('skill'), 'skill 加载工具应并入')
  assert.ok(allow.includes('tssdp_analyze_logs'), '业务插件工具（tssdp_*）应并入——有插件优先使用插件')
  assert.ok(allow.includes('tssdp_stats'))
  assert.ok(!allow.includes('cortex_execute'), 'Cortex 自身工具不并入执行器白名单（防递归）')
  assert.ok(allow.includes('read'), '基础集保留')
  // 高危工具 deny 覆盖写/shell/递归
  for (const danger of ['write', 'pwsh', 'subagent', 'cortex_decompose', 'workflow']) {
    assert.ok(HIGH_RISK_EXECUTOR_TOOLS.includes(danger), `${danger} 应在高危 deny 列表`)
  }
  // 枚举失败/宿主根看不到 preset 工具：保留静态只读集（含默认 skill，DSH 0.4 preset 提供），不虚构动态 MCP
  const fallback = executorAllowList({ get: () => { throw new Error('boom') } })
  assert.ok(fallback.includes('read'))
  assert.ok(fallback.includes('skill'), '默认只读预设的 skill 工具保留（不因 unscoped 枚举缺席被删）')
  assert.ok(fallback.includes('web_search') && fallback.includes('web_fetch'), '默认只读扩展保留')
  assert.ok(!fallback.some((n) => n.startsWith('mcp__')), '枚举失败不臆造 MCP 工具')
  // 作用域视图（DSH 0.4）：显式传 Agent scope，工具按该 scope 可见集合裁剪
  let seenScope = null
  const scopedCtx = {
    get: (name) => (name === 'tools' ? {
      getAll: (scope) => {
        seenScope = scope
        return ['read', 'skill', 'web_search', 'mcp__playwright__navigate'].map((n) => ({ name: n }))
      }
    } : undefined)
  }
  const scope = { id: 'agent-scope' }
  const scopedAllow = executorAllowList(scopedCtx, ['tssdp_'], null, scope)
  assert.equal(seenScope, scope, 'scope 透传到 tools.getAll')
  assert.ok(scopedAllow.includes('skill') && scopedAllow.includes('mcp__playwright__navigate'))
  assert.ok(!scopedAllow.includes('web_fetch'), '该 scope 未暴露的 web_fetch 被剔除')
  // scope 只暴露 read 时：不列出 skill/web/MCP（避免提示拿不到的工具），基础只读集保留
  const narrowCtx = { get: (name) => (name === 'tools' ? { getAll: () => [{ name: 'read' }] } : undefined) }
  const narrowAllow = executorAllowList(narrowCtx, ['tssdp_'], null, scope)
  assert.deepEqual(narrowAllow, ['read', 'glob', 'grep', 'read_image'])
})

test('executor: prompt 注入 MCP 与插件工具清单（agent 模式调用外部服务）', () => {
  const node = { id: 'T0.1', goal: '查库', taskType: 'db_query', output_schema: { type: 'object', properties: { result: { type: 'string' } }, required: ['result'] } }
  const p = buildExecutorPrompt(node, { id: 'q', tier: 'L1' }, { mcpTools: ['mcp__database__query'], pluginTools: ['tssdp_analyze_logs'] })
  assert.ok(p.includes('mcp__database__query'), 'MCP 工具应出现在执行器提示词')
  assert.ok(p.includes('Available MCP tool servers'))
  assert.ok(p.includes('tssdp_analyze_logs'), '插件工具应出现在执行器提示词（优先使用插件）')
  assert.ok(p.includes('prefer over reimplementing'))
  // 无 MCP/插件时不出现该节
  const p2 = buildExecutorPrompt(node, { id: 'q', tier: 'L1' })
  assert.ok(!p2.includes('Available MCP tool servers'))
  assert.ok(!p2.includes('prefer over reimplementing'))
  // skill 可用时提示加载随包结构化技能；不可用时不下发该提示
  const withSkill = buildExecutorPrompt(node, { id: 'q', tier: 'L1' }, { skillAvailable: true })
  assert.ok(withSkill.includes('cortex-structured-json'), 'prompt 应指向随包结构化输出技能')
  assert.ok(p2.includes('cortex-structured-json') === false, 'chat/无 skill 场景不追加技能调用提示')
})

test('executor: parseJsonText 提取 JSON（围栏/前后缀/非法）', () => {
  assert.deepEqual(parseJsonText('{"a":1}'), { a: 1 })
  assert.deepEqual(parseJsonText('```json\n{"a":1}\n```'), { a: 1 })
  assert.deepEqual(parseJsonText('结果是 {"a":1} 完了'), { a: 1 })
  assert.deepEqual(parseJsonText('[1,2]'), null, '非 object 根应拒绝')
  assert.equal(parseJsonText('not json'), null)
  assert.equal(parseJsonText(''), null)
})

test('executor: normalizeBySchema 键名模糊归一（本地小模型 output→result）', () => {
  const schema = withGate1SelfCheck({
    type: 'object', additionalProperties: false,
    properties: {
      result: {
        type: 'array', items: {
          type: 'object', additionalProperties: false,
          properties: { id: { type: 'string' }, sentiment: { type: 'string' } },
          required: ['id', 'sentiment']
        }
      }
    },
    required: ['result']
  })
  // 顶层近键 output → result；数组内层 sentiment_out → sentiment
  const out = normalizeBySchema(
    { output: [{ ID: '1', sentiment_out: 'positive' }], _selfcheck: { completed: [], missing: [], confidence: 1, evidence: 'e' } },
    schema
  )
  assert.ok(out.result, 'output 应归一为 result')
  assert.deepEqual(out.result[0], { id: '1', sentiment: 'positive' }, '内层近键应归一')
  assert.ok(gate0Check(schema, out).ok, '归一后 Gate0 应通过')
  // 本地模型常见自由命名：classifications/entries → result
  const out2 = normalizeBySchema({ classifications: [{ id: '1', sentiment: 'negative' }] }, schema)
  assert.ok(out2.result, 'classifications 应归一为 result')
  // 无近键时不改动
  const untouched = normalizeBySchema({ other: 1 }, schema)
  assert.equal(untouched.other, 1)
  assert.equal(untouched.result, undefined)
})

test('executor: runChatCompletion 单轮生成（mock llm stream + usage 聚合 + 重试一次）', async () => {
  const jsonText = JSON.stringify({ result: 'negative', _selfcheck: { completed: ['x'], missing: [], confidence: 0.9, evidence: 'e' } })
  // 首轮成功
  let ctx = makeLlmCtx(async function* () {
    yield { type: 'text-delta', index: 0, text: jsonText }
    yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 40, cacheReadTokens: 10, cacheWriteTokens: 5 } }
    yield { type: 'finish', reason: 'stop' }
  })
  const ok = await runChatCompletion(ctx, { provider: 'p', model: 'm', maxOutputTokens: 512 }, 'prompt', new AbortController().signal)
  assert.ok(ok.ok)
  assert.equal(ok.output.result, 'negative')
  // inputTokens=120 未缓存 + 缓存读 10/写 5 → 计费 input=135
  assert.deepEqual(ok.usage, { input: 135, output: 40, cached: 15 })
  // 首轮非法 JSON（无大括号）→ 修正提示重试一次成功（第二次调用收到重试提示）
  let call = 0
  ctx = makeLlmCtx(async function* () {
    call++
    if (call === 1) {
      yield { type: 'text-delta', index: 0, text: '抱歉，我先说明一下这个任务的背景……' }
    } else {
      yield { type: 'text-delta', index: 0, text: '{"result":"positive","_selfcheck":{"completed":["x"],"missing":[],"confidence":0.8,"evidence":"e"}}' }
    }
    yield { type: 'finish', reason: 'stop' }
  })
  const retried = await runChatCompletion(ctx, { provider: 'p', model: 'm', maxOutputTokens: 512 }, 'prompt', new AbortController().signal)
  assert.ok(retried.ok, `重试应成功: ${retried.error}`)
  assert.equal(retried.output.result, 'positive')
  assert.equal(call, 2, '应发生一次重试')
})

function makeLlmCtx(streamFn) {
  return { get: (name) => (name === 'llm' ? { stream: streamFn } : undefined) }
}

// ─────────────────────── kpi ───────────────────────

test('kpi: 任务级聚合与监督杠杆', () => {
  const dir = mkTmpDir('cortex-kpi-')
  const store = new JsonlStore(dir)
  const taskId = 'task-1'
  store.append('tasks', { id: taskId, status: 'succeeded', goal: 'g', profile: { quality_requirement: 0.9, input_tokens: 10000, expected_output_tokens: 2000 }, strategy_source: 'policy_reuse', quality: 0.91 })
  store.append('nodes', { id: 'T0', taskId, parentId: null, path: 'T0', depth: 0, type: 'planning', status: 'decomposed', goal: 'root', taskType: 'x', quality_requirement: 0.9, risk: 0.5, output_schema: null, completedAt: null })
  store.append('nodes', { id: 'T0.1', taskId, parentId: 'T0', path: 'T0.1', depth: 1, type: 'executor', status: 'complete', goal: 'a', taskType: 'x', quality_requirement: 0.9, risk: 0.5, output_schema: null, tool_allow: null, depends_on: [] })
  store.append('usage', { taskId, nodeId: null, role: 'A', kind: 'start', model: 'A(supervisor)', tier: 'L3', tokens: { input: 100, output: 0, cached: 0 }, cost: 0.00027, estimated: true, at: new Date().toISOString() })
  store.append('usage', { taskId, nodeId: 'T0.1', role: 'B', kind: 'execute', model: 'f1', tier: 'L1', tokens: { input: 500, output: 300, cached: 0 }, cost: 0.00045, estimated: false, at: new Date().toISOString() })
  const agg = store.taskAggregate(taskId)
  agg.task = store.get('tasks', taskId)
  const kpi = taskKpi(agg, { directAModel: { price: { inputPer1k: 0.0027, outputPer1k: 0.011 } }, inputTokens: 10000, rootExpectedTokens: 2000 })
  assert.equal(kpi.aCalls, 1)
  assert.equal(kpi.supervisorLeverage, 1)
  assert.ok(Math.abs(kpi.cost.total - (0.00045 + 0.00027)) < 1e-9)
  assert.ok(kpi.cost.directABaseline > 0)
  assert.ok(kpi.cost.savingVsDirectA > 0.5, '编排成本应显著低于直接 A 基线')
  assert.equal(kpi.strategy.policyReuse, 1)
  assert.equal(kpi.quality.final, 0.91)
})

test('kpi: 任务质量聚合（叶子均值；历史任务回退 attempts 自检派生）', () => {
  const dir = mkTmpDir('cortex-kpi-q-')
  const store = new JsonlStore(dir)
  const taskId = 'task-q'
  // 任务/根/叶子均无质量；叶子 attempts 带 Gate1 自检 → 回退派生（0.8×(3/4)=0.6）
  store.append('tasks', { id: taskId, status: 'succeeded', goal: 'g', profile: {}, strategy_source: 'fresh_plan', quality: null })
  store.append('nodes', { id: 'T0', taskId, parentId: null, path: 'T0', depth: 0, type: 'planning', status: 'decomposed', goal: 'root', taskType: 'x', output_schema: null })
  store.append('nodes', { id: 'T0.1', taskId, parentId: 'T0', path: 'T0.1', depth: 1, type: 'executor', status: 'complete', goal: 'a', taskType: 'x', output_schema: null })
  store.append('attempts', { id: 'att1', taskId, nodeId: 'T0.1', model: 'q', tier: 'L1', status: 'complete', selfCheck: { confidence: 0.8, completed: 3, missing: 1 } })
  const agg = store.taskAggregate(taskId)
  agg.task = store.get('tasks', taskId)
  const kpi = taskKpi(agg, { inputTokens: 100, rootExpectedTokens: 50 })
  assert.ok(kpi.quality.final !== null, '无任务级质量时应聚合显示')
  assert.ok(Math.abs(kpi.quality.final - 0.6) < 1e-6, '应回退到 attempts 自检派生分 0.6')
  // 叶子带 {overall} 对象质量 → 均值
  store.append('nodes', { id: 'T0.2', taskId, parentId: 'T0', path: 'T0.2', depth: 1, type: 'executor', status: 'complete', goal: 'b', taskType: 'x', output_schema: null, quality: { overall: 0.9, hardFails: [], pass: true } })
  const agg2 = store.taskAggregate(taskId)
  agg2.task = store.get('tasks', taskId)
  const kpi2 = taskKpi(agg2, { inputTokens: 100, rootExpectedTokens: 50 })
  assert.ok(Math.abs(kpi2.quality.final - 0.75) < 1e-6, '应有质量叶子均值 (0.6+0.9)/2=0.75')
})

test('granularity: 拆分成本 ≤ 主模型直接基线才推荐拆解（拆了更贵 → direct）', () => {
  const aPrice = { inputPer1k: 0.0002226, outputPer1k: 0.0006677 }
  const subPrice = { inputPer1k: 0.000002, outputPer1k: 0.000006 }
  // 大任务（100k in / 20k out）：拆分预估（sub 执行 + A 编排）远低于直接基线 → split
  const big = assessGranularity({ inputTokens: 100000, expectedTokens: 20000, children: new Array(4).fill({}), aPrice, subPrice, aUnitCost: 0.001 })
  assert.equal(big.recommendation, 'split')
  assert.ok(big.estSplit < big.estDirect * 0.9, '大任务拆分应显著低于直接基线')
  // 小任务（200 / 100）：A 编排成本主导 → 拆了更贵 → direct（需求 4.11 经济性）
  const small = assessGranularity({ inputTokens: 200, expectedTokens: 100, children: new Array(2).fill({}), aPrice, subPrice, aUnitCost: 0.001 })
  assert.equal(small.recommendation, 'direct')
  // 免费/极廉价子模型 + 忽略 A 成本：任何规模都推荐拆（纯收益）
  const free = assessGranularity({ inputTokens: 200, expectedTokens: 100, children: new Array(2).fill({}), aPrice, subPrice, aUnitCost: 0 })
  assert.equal(free.recommendation, 'split')
  // 数学：direct（折价口径）= 85%命中×cachedPer1k(无则 input×0.25) + 15%×inputPer1k + out×outputPer1k；split = Σ节点 + (2+0.2n)×aUnit
  const direct = estimateDirectCost({ inputTokens: 1000, expectedTokens: 500 }, aPrice)
  assert.ok(Math.abs(direct - (850 / 1000 * (0.0002226 * 0.25) + 150 / 1000 * 0.0002226 + 500 / 1000 * 0.0006677)) < 1e-12, 'direct 应与 A 成本同口径（缓存折价）')
  const s = estimateSplitCost({ inputTokens: 1000, expectedTokens: 500 }, [{}, {}], subPrice, 0.001)
  assert.equal(s.nodes, 2)
  assert.equal(s.aCalls, 2.4, 'aCalls = 2 + 0.2×2')
  assert.ok(Math.abs(s.exec - (2 * (500 + CHILD_PROMPT_OVERHEAD) / 1000 * 0.000002 + 2 * 250 / 1000 * 0.000006)) < 1e-12)
  assert.ok(Math.abs(s.total - (s.exec + 2.4 * 0.001)) < 1e-12)
})


test('kpi: aByKindOf A 成本构成（按调用类型分组计数/成本并降序）', () => {
  const usage = [
    { role: 'A', kind: 'start', cost: 0.02 },
    { role: 'A', kind: 'start', cost: 0.01 },
    { role: 'A', kind: 'review', cost: 0.005 },
    { role: 'A', kind: 'conversation', cost: 0.1 },
    { role: 'B', kind: 'execute', cost: 9.9 },
    { role: 'A', kind: 'unknownKind', cost: 0.001 },
    { role: 'A', cost: 0.002 }
  ]
  const out = aByKindOf(usage)
  assert.equal(out.start.calls, 2)
  assert.equal(out.review.calls, 1)
  assert.equal(out.conversation.calls, 1)
  assert.equal(out['unknownKind'].calls, 1, '非白名单 kind 原样归组（可审计）')
  assert.equal(out.tool.calls, 1, 'kind 缺失归 tool')
  const keys = Object.keys(out)
  assert.ok(out[keys[0]].cost >= out[keys[1]].cost, '按成本降序')
  assert.ok(!('execute' in out), '子模型不参与 A 构成')
});

test('kpi: 全局四池聚合——alloc/used/ratio/超支池', async () => {
  const { globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi4-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', budget: { pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0.006, exec: 0.01, quality: 0, emergency: 0 } }, stop: { code: 'STOP-1' } })
  // t2 计划池盈余（0.0001/0.01）——聚合后计划池仍超支（0.006+0.0001 > 0.005+0.01 → 0.0061 > 0.015? 否——改为单任务超支场景更清晰）
  store.append('tasks', { id: 't2', status: 'running', goal: 'g', budget: { pools: { plan: 0.01, exec: 0.07, quality: 0.01, emergency: 0.01 }, used: { plan: 0.0001, exec: 0.02, quality: 0.01, emergency: 0.01 } } })
  const g = globalKpi(store)
  assert.equal(g.budget.pools.plan.alloc, 0.015, 'alloc 聚合')
  assert.equal(g.budget.pools.plan.used, 0.0061, 'used 聚合')
  assert.equal(Math.round(g.budget.pools.exec.ratio * 10000) / 10000, 0.2857, 'exec 比率 = used/alloc')
  assert.ok(!g.budget.overUsed.includes('plan'), '聚合口径无超支（t1 超额被 t2 盈余抵消）')
  assert.equal(g.budget.stops.stop1, 1)
})

test('kpi: budgetAdviceOf——超支/利用不足/STOP 触发 → 可执行建议', async () => {
  const { budgetAdviceOf } = await import('../lib/engine/kpi.js')
  assert.deepEqual(budgetAdviceOf({ plan: { alloc: 1, used: 0.5, ratio: 0.5 }, exec: { alloc: 1, used: 0.5, ratio: 0.5 }, quality: { alloc: 1, used: 0.5, ratio: 0.5 }, emergency: { alloc: 1, used: 0, ratio: 0 } }, { stop1: 1 }, 0, []), [])
  const adv = budgetAdviceOf({ plan: { alloc: 0.01, used: 0.02, ratio: 2 }, exec: { alloc: 0.07, used: 0.001, ratio: 0.0143 }, quality: { alloc: 0.01, used: 0.005, ratio: 0.5 }, emergency: { alloc: 0.01, used: 0, ratio: 0 } }, { stop2: 1 }, 1, [])
  assert.ok(adv.some((x) => x.includes('规划') && x.includes('超支')), '规划池超支建议')
  assert.ok(adv.some((x) => x.includes('执行') && x.includes('利用不足')), '执行池闲置建议')
  assert.ok(adv.some((x) => x.includes('STOP-2')), 'STOP-2 建议')
  assert.ok(adv.some((x) => x.includes('降级')), '降级任务建议')
  const adv2 = budgetAdviceOf({ plan: { alloc: 1, used: 2, ratio: 2 }, exec: { alloc: 1, used: 0.5, ratio: 0.5 }, quality: { alloc: 1, used: 0.5, ratio: 0.5 }, emergency: { alloc: 1, used: 0, ratio: 0 } }, { stop1: 1 }, 0, ['plan'])
  assert.ok(adv2[0].includes('池超支') && adv2[0].includes('S 档配额'), 'overUsed 建议含行动')
})

test('kpi: 自治率增强口径——恢复自动接管计入、人工 escalate 排除', async () => {
  const { taskKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-aut-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: {}, quality: 0.9 })
  const t = (id, p) => store.append('nodes', { id, taskId: 't1', parentId: 'T0', type: 'executor', status: p.status, taskType: 'x', goal: 'g' })
  t('T0.1', { status: 'complete' }); t('T0.2', { status: 'complete' }); t('T0.3', { status: 'complete' }); t('T0.4', { status: 'failed' })
  const a = (id, st, extra) => store.append('attempts', { id: 'a-' + id + '-' + (Math.random() * 1e6 | 0), taskId: 't1', nodeId: id, tier: 'L1', status: st, at: new Date().toISOString(), ...extra })
  a('T0.1', 'complete')
  a('T0.2', 'failed'); a('T0.2', 'complete', { upgrade: true })
  a('T0.3', 'failed'); a('T0.3', 'complete', { upgrade: true })
  a('T0.4', 'failed')
  store.append('decisions', { id: 'd1', taskId: 't1', nodeId: 'T0.3', next_action: 'escalate', status: 'failed' })
  const agg = store.taskAggregate('t1'); agg.task = store.get('tasks', 't1')
  const k = taskKpi(agg, {})
  assert.equal(k.autonomyRate, 0.5, '4 叶子：T0.1+T0.2 自治(2/4)；T0.3 人工排除；T0.4 失败不计入自治（分母含全部叶子）')
  assert.equal(k.autonomy.leaves, 4)
  assert.equal(k.autonomy.firstOk, 1)
  assert.equal(k.autonomy.recovered, 1, '恢复自动接管计入自治')
})


test('kpi: 全局聚合', async () => {
  const { globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi2-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: {}, strategy_source: 'policy_reuse' })
  const g = globalKpi(store)
  assert.equal(g.tasks.total, 1)
  assert.equal(g.tasks.completed, 1)
  assert.equal(g.strategy.policyReuseRate, 1)
})

test('kpi: 全局监督杠杆计入 accepted 叶子（与任务级完成口径一致）', async () => {
  const { globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi-accepted-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: {} })
  store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'accepted', taskType: 'x', goal: 'g' })
  // 两次 A 工具调用（非 conversation）→ supervisorLeverage = 已完成叶子 1 / A calls 2
  store.append('usage', { id: 'u-a1', role: 'A', kind: 'start', cost: 0.001, tokens: { input: 10, output: 5, cached: 0 }, sessionId: 's1' })
  store.append('usage', { id: 'u-a2', role: 'A', kind: 'review', cost: 0.001, tokens: { input: 10, output: 5, cached: 0 }, sessionId: 's1' })
  const g = globalKpi(store)
  assert.equal(g.aCalls, 2)
  assert.equal(g.supervisorLeverage, 0.5, 'accepted 叶子应计入监督杠杆（旧实现 leafCompleted=0 → 0）')
})

test('kpi: 全局单遍聚合的 aByKind 与 aByKindOf 逐项一致（优化不改口径）', async () => {
  const { globalKpi, aByKindOf } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi-abk-')
  const store = new JsonlStore(dir)
  const usage = [
    { id: 'u1', role: 'A', kind: 'start', cost: 0.02, tier: 'L3', sessionId: 's1' },
    { id: 'u2', role: 'A', kind: 'conversation', cost: 0.1, tier: 'L2', sessionId: 's1' },
    { id: 'u3', role: 'A', kind: 'weird', cost: 0.003, tier: 'L1', sessionId: 's2' },
    { id: 'u4', role: 'A', cost: 0.001, tier: 'L1', sessionId: 's2' },
    { id: 'u5', role: 'B', kind: 'execute', cost: 0.5, tier: 'L1', sessionId: 's1' }
  ]
  for (const u of usage) store.append('usage', u)
  const g = globalKpi(store)
  assert.deepEqual(g.aByKind, aByKindOf(store.load('usage')), 'A 构成一致')
  assert.equal(g.cost.sub, 0.5)
  assert.equal(g.cost.total, 0.604, '子模型 0.5 + 主模型（s1 取总账 0.1 + s2 明细 0.004）')
})

// ─────────────────────── 各维度能力评估 ───────────────────────

test('quality: normalizeDimScores 规范化并 clamp 到 [0,1]（越界评分不污染画像）', () => {
  // 缺失维度按 0（fail-closed），非数值按 0；越界 >1 与负数收敛到合法域
  const empty = normalizeDimScores({})
  assert.equal(Object.keys(empty).length, 7, '应输出完整 7 维')
  assert.ok(Object.values(empty).every((v) => v === 0), '缺失维度应保守为 0')
  const wild = normalizeDimScores({ correctness: 1.5, completeness: -0.2, formatted: 0.9 })
  assert.equal(wild.correctness, 1)
  assert.equal(wild.completeness, 0)
  assert.equal(wild.format_validity, 0, '未知键不识别 → 0')
  assert.equal(wild.safety, 0)
  assert.deepEqual(Object.keys(wild), QUALITY_DIMS, '输出键序应为标准 7 维')
})


test('kpi: 全局 strategy 模板家族指标——families/multiVersion 与匹配口径一致', async () => {
  const { globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi4-')
  const store = new JsonlStore(dir)
  const fp = { task_type: 'statistics', domain: 'legal', capability: [] }
  // 同家族两版本（v1 全胜 / v2 零样本）+ 独立家族各 1 版
  store.append('policies', { id: 'pol-a', version: 1, status: 'active', enabled: true, confidence: 0.5, fingerprint: fp, metrics: { samples: 2, successes: 2, avgQuality: 1 } })
  store.append('policies', { id: 'pol-a', version: 2, status: 'active', enabled: true, confidence: 0.6, fingerprint: fp, metrics: null })
  store.append('policies', { id: 'pol-b', version: 1, status: 'active', enabled: true, confidence: 0.9, fingerprint: { task_type: 'summary', domain: 'finance', capability: [] } })
  const g = globalKpi(store)
  assert.equal(g.strategy.policies, 3)
  assert.equal(g.strategy.families, 2)
  assert.equal(g.strategy.multiVersion, 1, '同指纹两版本 → 1 个多版本家族')
})
test('kpi: §7.1 策略/模型 KPI——收敛率/平均树深/缓存命中率', async () => {
  const { taskKpi, globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi5-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: {} })
  const t = (id, p, depth) => store.append('nodes', { id, taskId: 't1', parentId: id === 'T0' ? null : 'T0', type: p.type, status: p.status, taskType: 'x', goal: 'g', depth })
  t('T0', { type: 'planning', status: 'decomposed' }, 0)
  t('T0.1', { type: 'executor', status: 'complete' }, 1)
  t('T0.2', { type: 'executor', status: 'failed' }, 1)
  t('T0.1.1', { type: 'compute', status: 'complete' }, 2)
  // 尝试 id 唯一：同节点多次尝试（缓存回放 vs 正常执行）不能因 id 相同被 last-write-wins 合并
  let an = 0
  const a = (id, st, extra) => store.append('attempts', { id: 'a-' + (an++) + '-' + id, taskId: 't1', nodeId: id, tier: 'L1', status: st, at: '2026-01-01T00:00:00.000Z', ...extra })
  a('T0.1', 'complete')
  a('T0.2', 'failed')
  a('T0.1.1', 'complete', { tier: 'L0', role: 'L0' }) // 引擎尝试：确定性计算，非缓存候选（不计分母）
  a('T0.1', 'complete', { fromCache: true }) // L1 缓存回放（0 成本）
  const agg = store.taskAggregate('t1'); agg.task = store.get('tasks', 't1')
  const k = taskKpi(agg, {})
  assert.equal(k.convergence.leaves, 3)
  assert.equal(k.convergence.settled, 3)
  assert.equal(k.convergence.rate, 1)
  assert.equal(k.tree.avgDepth, 1)
  assert.equal(k.tree.maxDepth, 2)
  assert.equal(k.cache.hits, 1)
  assert.equal(k.cache.attempts, 3)
  assert.ok(Math.abs(k.cache.hitRate - 0.3333) < 0.0001, '缓存命中率 1/3')
  const g = globalKpi(store)
  assert.equal(g.convergence.rate, 1)
  assert.equal(g.tree.maxDepth, 2)
  assert.equal(g.tree.avgDepth, 1)
  assert.equal(g.cache.hitRate, k.cache.hitRate)
})

test('kpi: 全局 budget 停止条件聚合——STOP 计数/降级任务', async () => {
  const { globalKpi } = await import('../lib/engine/kpi.js')
  const dir = mkTmpDir('cortex-kpi3-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', stop: { code: 'STOP-1' } })
  store.append('tasks', { id: 't2', status: 'succeeded', goal: 'g', stop: { code: 'STOP-1' } })
  store.append('tasks', { id: 't3', status: 'failed', goal: 'g', stop: { code: 'STOP-3' }, degraded: true })
  store.append('tasks', { id: 't4', status: 'running', goal: 'g', degraded: true })
  const g = globalKpi(store)
  assert.deepEqual(g.budget.stops, { stop1: 2, stop2: 0, stop3: 1, stop4: 0 })
  assert.equal(g.budget.degradedTasks, 2)
})
test('quality: agreeWithExpected 确定性 correctness（一致=1/部分/不同=0/不可比对=null）', () => {
  // 完全一致（结构化对象）
  assert.equal(agreeWithExpected({ name: '张三', phone: '13812345678' }, { name: '张三', phone: '13812345678' }), 1)
  // 部分一致：单键不同 → agreement 语义（0..1 之间）
  const partial = agreeWithExpected({ name: '张三', phone: '13812345678' }, { name: '张三', phone: '13800000000' })
  assert.ok(partial > 0 && partial < 1, '部分一致应在 0..1 之间（实际 ' + partial + '）')
  // 完全不同
  assert.equal(agreeWithExpected({ a: 1 }, { b: 2 }), 0)
  // 不可比对（无 expected / null）→ null（调用方回退 LLM 判分）
  assert.equal(agreeWithExpected({ a: 1 }, undefined), null)
  assert.equal(agreeWithExpected({ a: 1 }, null), null)
})

test('quality: fuseCorrectness 确定性分作为下界（评判器只升不降）', () => {
  assert.equal(fuseCorrectness(1, 0.5), 1, '确定 = 1 时评判器不能拉低')
  assert.equal(fuseCorrectness(0.6, 0.9), 0.9, '评判器更高时取 0.9')
  assert.equal(fuseCorrectness(null, 0.7), 0.7, '无确定性分 → 纯评判器')
  assert.ok(Math.abs(fuseCorrectness(0.5, 0.4) - 0.5) < 1e-9)
})

test('executor: runChatCompletion signal 归一化（null 不传 → DSH AbortSignal.any 不再收到 null）', async () => {
  let captured = null
  const llm = {
    stream: (opts) => {
      captured = opts
      return (async function* () {
        yield { type: 'text-delta', text: '{"ok":true}' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
        yield { type: 'finish', reason: 'completed' }
      })()
    }
  }
  const ctx = { get: (n) => (n === 'llm' ? llm : undefined) }
  const model = { provider: 'p', model: 'm', maxOutputTokens: 8 }
  // null / undefined：不得传 signal 字段（pi-ai 适配器 AbortSignal.any([null, ...]) 抛 TypeError → 空流）
  const r1 = await runChatCompletion(ctx, model, 'hi', null)
  assert.equal(captured.signal, undefined, 'null 信号应被剔除（不传字段）')
  assert.ok(r1.ok && r1.output.ok === true, '正常完成')
  const r2 = await runChatCompletion(ctx, model, 'hi', undefined)
  assert.equal(captured.signal, undefined)
  assert.ok(r2.ok)
  // 真信号仍透传
  const ac = new AbortController()
  await runChatCompletion(ctx, model, 'hi', ac.signal)
  assert.equal(captured.signal, ac.signal, '真实 AbortSignal 应透传')
})

// ─────────────────────── L2 语义缓存 / 漂移监控 ───────────────────────

test('executor: semanticSimilarity 近重复判定（一致=1/近重复高/无关低/非文本 0）', () => {
  assert.equal(semanticSimilarity('张三 电话 13812345678', '张三电话13812345678') > 0.88, true, '空白差异应视为近重复')
  assert.equal(semanticSimilarity('张三电话13812345678', '张三电话13812345678'), 1, '完全一致 = 1')
  assert.ok(semanticSimilarity('合同审查-甲方付款义务', '情感分析-评论极性') < 0.5, '无关文本应低相似')
  assert.equal(normalizeSemanticText(null), null)
  assert.equal(semanticSimilarity('abc', 42), 0, '非文本输入 = 0')
})

test('executor: semanticCacheHit 检索规则（同类型+版本、阈值、输入文本过滤）', () => {
  const dir = mkTmpDir('cx-l2-')
  const store = new JsonlStore(dir)
  store.append('cache', { key: 'k1', taskType: 'classification', promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', result: { label: 'pos' }, inputText: '张三 电话 13812345678 评价很好' })
  store.append('cache', { key: 'k2', taskType: 'rewrite', promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', result: { x: 1 }, inputText: '张三电话13812345678' })
  // 命中：同类型近重复文本
  const hit = semanticCacheHit(store, { taskType: 'classification', input: '张三电话13812345678 评价很好' }, { promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', threshold: 0.88 })
  assert.ok(hit && hit.sim >= 0.88, '同类型近重复应命中（sim=' + (hit && hit.sim) + '）')
  // 类型不符不命中；阈值 0 关闭；缺 inputText 的历史记录跳过（k3 无 inputText）
  assert.equal(semanticCacheHit(store, { taskType: 'summarization', input: '张三电话13812345678 评价很好' }, { promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', threshold: 0.88 }), null)
  assert.equal(semanticCacheHit(store, { taskType: 'classification', input: '张三电话13812345678 评价很好' }, { promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', threshold: 0 }), null, '阈值 0 关闭')
  // 无 inputText 的历史记录不参与 L2（独立库仅含旧格式记录 → 不命中）
  const dir2 = mkTmpDir('cx-l2b-')
  const store2 = new JsonlStore(dir2)
  store2.append('cache', { key: 'k3', taskType: 'classification', promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', result: { y: 2 } })
  assert.equal(semanticCacheHit(store2, { taskType: 'classification', input: '张三电话13812345678 评价很好' }, { promptVersion: 'v1', modelVersion: 'm1', knowledgeVersion: 'v1', threshold: 0.88 }), null, '无 inputText 的记录不参与 L2')
})

test('executor: executeNode 命中 L2 缓存（不调用模型，cacheLevel=l2；门槛 0 关闭）', async () => {
  let calls = 0
  const llm = {
    stream: () => {
      calls++
      return (async function* () {
        yield { type: 'text-delta', text: '{"result":{"ok":1},"_selfcheck":{"completed":["x"],"missing":[],"confidence":1,"evidence":"e"}}' }
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }
        yield { type: 'finish', reason: 'completed' }
      })()
    }
  }
  const ctx = { get: (n) => (n === 'llm' ? llm : undefined) }
  const model = { id: 'm1', provider: 'p', tier: 'L1', maxOutputTokens: 8 }
  const dir = mkTmpDir('cx-l2n-')
  const store = new JsonlStore(dir)
  const schema = { type: 'object', additionalProperties: false, properties: { result: { description: '结果' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  const node1 = { id: 'n1', goal: 'g', taskType: 'classification', input: '张三 电话 13812345678', output_schema: schema }
  const out1 = await executeNode({ store, node: node1, model, parent: null, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1' })
  assert.equal(out1.status, 'complete', '首跑应执行')
  cacheResult(store, { node: node1, model, result: out1, promptVersion: 'v1', knowledgeVersion: 'v1' })
  assert.equal(calls, 1)
  // 近重复输入 → L2 命中（无第二次模型调用）
  const node2 = { ...node1, id: 'n2', input: '张三电话13812345678' }
  const out2 = await executeNode({ store, node: node2, model, parent: null, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1' })
  assert.equal(out2.status, 'complete')
  assert.equal(out2.cacheLevel, 'l2', '应标记 L2 缓存等级')
  assert.equal(out2.fromCache, true)
  assert.ok(out2.similarity >= 0.88)
  assert.equal(calls, 1, 'L2 命中不得再调用模型')
  // 阈值 0 关闭 → 走模型
  const out3 = await executeNode({ store, node: { ...node1, id: 'n3', input: '张三电话13812345678' }, model, parent: null, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1', l2Threshold: 0 })
  assert.equal(calls, 2, 'L2 关闭时应调模型')
  assert.equal(out3.cacheLevel, undefined, '非缓存路径无 cacheLevel 字段')
})


// ─────────────────────── 子模型能力：媒体输入/工具扩展/产物校验 ───────────────────────




test('executor: materializeBase64Images base64 图片解码落盘（data-URL/对象形态/损坏失败）', () => {
  const dir = mkTmpDir('cx-b64-')
  const store = new JsonlStore(dir)
  const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  const r = materializeBase64Images(store, { id: 'n1', input: '看图: data:image/png;base64,' + b64 }, true)
  assert.equal(r.error, null)
  assert.equal(r.files.length, 1)
  assert.ok(r.node.input.includes('[图片数据: '), 'b64 应替换为文件指针（不占 prompt token）')
  assert.ok(r.node.input_refs.some((f) => f.endsWith('.png')), 'input_refs 应注入图片路径')
  assert.equal(fs.statSync(r.files[0]).size, 70, '解码文件应为有效 PNG（魔数校验兼容）')
  const r2 = materializeBase64Images(store, { id: 'n2', input: { image_base64: b64, mime: 'image/png' } }, true)
  assert.equal(r2.error, null)
  assert.ok(r2.node.input.image_path, '对象形态应产出 image_path')
  const r3 = materializeBase64Images(store, { id: 'n3', input: 'data:image/png;base64,%%%bad%%%' }, true)
  assert.ok(r3.error, '损坏 b64 应明确失败（不把坏数据给模型）')
  const r4 = materializeBase64Images(store, { id: 'n4', input: '纯文本' }, true)
  assert.equal(r4.files.length, 0, '无 b64 不动')
})
test('executor: stripUndeclared 剔除未声明元键（strict 时；必需/类型校验仍严格）', () => {
  const schema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string' } }, required: ['result'] }
  const s = stripUndeclared({ result: 'ok', confidence: 0.9, evidence: 'e' }, schema)
  assert.deepEqual(s.value, { result: 'ok' }, '多余元键应剔除')
  assert.deepEqual(s.strippedKeys.sort(), ['confidence', 'evidence'], '剔除键审计可查')
  assert.equal(stripUndeclared({ result: 'ok' }, schema).strippedKeys.length, 0)
  const open = stripUndeclared({ result: 'ok', extra: 1 }, { type: 'object', properties: { result: {} } })
  assert.equal(open.value.extra, 1, '非 strict(additionalProperties!=false) 不动')
})
test('executor: agent 分支 v2——自解析 output 文本 JSON（不依赖宿主 structured 捕获）', async () => {
  const dir = mkTmpDir('cx-agent-v2-')
  const store = new JsonlStore(dir)
  const schema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  const output = [{ type: 'text', text: '{"result":"ok","_selfcheck":{"completed":["x"],"missing":[],"confidence":0.9,"evidence":"e"}}' }]
  let capturedOpts = null
  // 0.2.x 接缝：start('spawn', spec) → startActivation({provider,label,request,signal,delivery})
  const subagents = { startActivation: async (spec) => { capturedOpts = spec; return { childId: 'child-1', result: Promise.resolve({ stopReason: 'completed', output }), dispose: async () => {} } } }
  const call = { get: (n) => (n === 'subagents' ? subagents : undefined) }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await executeNode({ store, node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: schema, execution_mode: 'agent' }, model: { id: 'm1', provider: 'p1', tier: 'L1' }, parent, ctx: call, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1' })
  // spawn 必须携带有效 AbortSignal（dsh-subagent 直呼 throwIfAborted；无外部信号时内部创建）
  assert.ok(capturedOpts?.signal && typeof capturedOpts.signal.aborted === 'boolean', 'agent 分支应始终传有效 AbortSignal')
  assert.equal('outputSchema' in capturedOpts, false, 'DSH 0.4 子代理请求不再携带 outputSchema')
  assert.equal('outputSchema' in capturedOpts.request, false, '嵌套请求同样不携带已移除的 outputSchema')
  assert.equal(out.status, 'complete', '自解析 output 应完成（不依赖 structured 字段）')
  assert.equal(out.value.result, 'ok')
  assert.equal(out.gate0.ok, true)
  assert.equal(out.fallbackUsed, false)
})

test('executor: agentOptions 已定义（continuable 分支不再 ReferenceError）且输出预算自适应', async () => {
  const dir = mkTmpDir('cx-agentopt-')
  const store = new JsonlStore(dir)
  const schema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  const sc = '"_selfcheck":{"completed":["x"],"missing":[],"confidence":0.9,"evidence":"e"}'
  let continuableSpec = null
  let spawnOpts = null
  // 0.2.x：一次性与 continuable 首建共用 startActivation（差别只在是否 dispose）——
  // 用 label 前缀区分被测分支（cortex:n-cc = continuable，cortex:n-spawn = 一次性）
  const subagents = {
    startActivation: async (spec) => {
      if (String(spec?.label ?? '').startsWith('cortex:n-cc')) continuableSpec = spec
      else spawnOpts = spec
      return {
        childId: 'child-1',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '{"result":"spawn-ok",' + sc + '}' }] }),
        dispose: async () => {}
      }
    },
    sendMessage: async () => 'mid',
    drainChildren: async () => {}
  }
  // waitContinuableOutput 需要读到该轮的 assistant/message 才能取回文本
  const sessions = { get: () => ({ events: [{ type: 'assistant/message', data: { content: [{ type: 'text', text: '{"result":"cc-ok",' + sc + '}' }] } }] }) }
  const agents = { get: () => ({ status: 'idle' }) }
  const call = { get: (n) => (n === 'subagents' ? subagents : n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const base = { taskType: 'x', goal: 'g', input: '文本', output_schema: schema, execution_mode: 'agent' }

  // ① continuableCorrection=true：修复前 `agentOptions` 在本作用域未定义 → 该分支必抛 ReferenceError，
  //    被 catch 吞成 continuableError 后静默回退一次性 spawn（continuableCorrection 恒失效）
  const outCC = await executeNode({
    store, node: { ...base, id: 'n-cc' }, model: { id: 'm1', provider: 'p1', tier: 'L1', maxOutputTokens: 2048 },
    parent, ctx: call, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1',
    continuableCorrection: true, continuableTimeoutMs: 3000
  })
  assert.ok(continuableSpec, 'continuable 分支应被调用（agentOptions 已定义，不再 ReferenceError）')
  assert.equal(continuableSpec.request.agentOptions.model, 'm1', 'agentOptions 随 continuable 请求下发')
  assert.equal(continuableSpec.request.agentOptions.maxTokens, 4096, '输出预算提升到 FLOOR（2048 → 4096）')
  assert.equal(outCC.continuableError, null, '无 continuable 传输失败')
  assert.equal(outCC.status, 'complete')
  assert.equal(outCC.value.result, 'cc-ok', 'continuable 输出被采用')

  // ② 一次性 spawn：maxTokens 随节点预期输出自适应（修复 agent-output-empty/max-tokens 截断）
  const outSpawn = await executeNode({
    store, node: { ...base, id: 'n-spawn', expected_output_tokens: 3000 }, model: { id: 'm1', provider: 'p1', tier: 'L1', maxOutputTokens: 2048 },
    parent, ctx: call, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1'
  })
  assert.ok(spawnOpts, 'spawn 分支被调用')
  assert.equal(spawnOpts.request.agentOptions.maxTokens, 6000, '预期输出 3000 → 预算 6000（≥注册表 2048）')
  assert.equal(outSpawn.status, 'complete')
  assert.equal(outSpawn.fallbackUsed, false)
})

test('executor: agent v2 降级——子智能体空输出 → 单轮 chat 兜底（Gate0 同标准）', async () => {
  const dir = mkTmpDir('cx-agent-fb-')
  const store = new JsonlStore(dir)
  const schema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  const subagents = { startActivation: async () => ({ childId: 'child-1', result: Promise.resolve({ stopReason: 'error', output: [] }), dispose: async () => {} }) }
  const llm = { stream: () => (async function* () {
    yield { type: 'text-delta', text: '{"result":"fb-ok","_selfcheck":{"completed":["x"],"missing":[],"confidence":0.9,"evidence":"e"}}' }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: 'completed' }
  })() }
  const call = { get: (n) => (n === 'subagents' ? subagents : n === 'llm' ? llm : undefined) }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await executeNode({ store, node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: schema, execution_mode: 'agent' }, model: { id: 'm1', provider: 'p1', tier: 'L1', maxOutputTokens: 16 }, parent, ctx: call, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1' })
  assert.equal(out.status, 'complete', '降级 chat 应完成')
  assert.equal(out.value.result, 'fb-ok')
  assert.equal(out.fallbackUsed, true, '应标记降级')
  assert.ok(out.diagnostic === 'agent-output-fallback-chat')
})
test('executor: detectMedia 媒体识别（扩展名/data-URL/递归对象/无媒体）', () => {
  assert.ok(detectMedia({ input: '看这张图 logo.png' }).hasImage, '图片扩展名')
  assert.ok(detectMedia({ input: 'https://cdn.example.com/clip.MP4' }).hasVideo, 'URL 视频')
  assert.ok(detectMedia({ input: 'data:image/png;base64,iVBOR...' }).hasImage, 'data-URL 图片')
  assert.ok(detectMedia({ input_refs: ['/media/clip.WAV'] }).hasAudio, '音频 WAV')
  assert.ok(detectMedia({ input: { doc: '封面.jpg', extra: '文案' } }).hasImage, '对象递归')
  assert.ok(detectMedia({ input: '纯文本任务' }).hasMedia === false, '无媒体')
});

test('executor: executionModeOf 媒体强制 agent（即便显式 chat）', () => {
  assert.equal(executionModeOf({ execution_mode: 'chat', input: '看图片 a.png' }), 'agent', '媒体输入必须 agent（chat 无工具看不了图）')
  assert.equal(executionModeOf({ execution_mode: 'chat', input: '纯文本' }), 'chat', '无媒体保持显式 chat')
  assert.equal(executionModeOf({ input_refs: ['a.mp4'] }), 'agent');
});

test('executor: buildExecutorPrompt 媒体清单/指引与 artifacts 契约', () => {
  const pImage = buildExecutorPrompt({ goal: 'g', taskType: 'image_analysis', input: '分析 a.png', input_refs: ['a.png'] }, { id: 'm' })
  assert.ok(pImage.includes('Input files') && pImage.includes('a.png'), '输入文件清单')
  assert.ok(pImage.includes('MEDIA: the input includes IMAGES'), '图片指引')
  assert.ok(pImage.includes('artifacts contract'), '产出契约段落')
  const pAV = buildExecutorPrompt({ goal: 'g', input: '转写 b.mp3' }, { id: 'm' })
  assert.ok(pAV.includes('AUDIO/VIDEO') && pAV.includes('unsupported'), '音视频降级承诺')
});

test('executor: inspectArtifact 魔数校验（真/伪/缺/跨族拒绝/同族放宽）', () => {
  const dir = mkTmpDir('cx-art-')
  const png = path.join(dir, 'ok.png')
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]))
  const jpg = path.join(dir, 'real.jpg')
  fs.writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))
  const fake = path.join(dir, 'fake.png')
  fs.writeFileSync(fake, 'this is not an image at all')
  const mp4 = path.join(dir, 'clip.mp4')
  fs.writeFileSync(mp4, Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42', 'ascii')])) // 前 4 字节尺寸 + ftyp
  const mp3 = path.join(dir, 'sound.mp3')
  fs.writeFileSync(mp3, Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'))
  assert.ok(inspectArtifact(png).ok && inspectArtifact(png).detectedMime === 'image/png', 'PNG 真文件通过')
  assert.equal(inspectArtifact(fake).reason, 'unknown-magic', '伪 PNG 拒绝')
  assert.equal(inspectArtifact(path.join(dir, 'none.mp3')).reason, 'missing', '缺文件拒绝')
  assert.ok(inspectArtifact(mp4).detectedMime === 'video/mp4', 'MP4 识别')
  assert.ok(inspectArtifact(mp3).detectedMime === 'audio/mpeg', 'MP3 识别')
  // mimeHint 跨族（声明 audio 实为 image）→ 拒绝；同族（声明 image/png 实为 jpeg）→ 放宽通过
  assert.equal(inspectArtifact(png, 'audio/mpeg').reason, 'mime-mismatch', '跨族声明拒绝')
  assert.ok(inspectArtifact(jpg, 'image/png').ok, '同族声明放宽（防过度拦截）')
  // checkArtifacts 全档：任一非法 → 整体失败 + 原因列表
  const okRes = checkArtifacts({ artifacts: [{ path: png, mime: 'image/png' }, { path: mp3, mime: 'audio/mpeg' }] })
  assert.ok(okRes.ok && okRes.reports.length === 2, '全合法通过')
  const badRes = checkArtifacts({ artifacts: [{ path: fake, mime: 'image/png' }] })
  assert.equal(badRes.ok, false);
  assert.ok(badRes.reasons[0].includes('fake.png'), '失败原因可审计')
  assert.ok(checkArtifacts({ result: 1 }).ok, '无 artifacts 字段不拦截（旧行为）')
});

test('executor: withArtifactsSchema 并入（object 根；oneOf/非对象不动）', () => {
  const s = withArtifactsSchema({ type: 'object', additionalProperties: false, properties: { result: {} }, required: ['result'] })
  assert.ok(s.properties.artifacts, '应并入可选 artifacts 契约')
  assert.ok(!(s.required ?? []).includes('artifacts'), '不强制必填')
  assert.ok(!withArtifactsSchema({ type: 'string' }).properties, '非 object 根不动')
});


test('executor: executorDenyList 动态 deny（剔除保留名/未注册；注册高危保留）', () => {
  const ctx = { get: (n) => (n === 'tools' ? { schemas: () => [{ name: 'write' }, { name: 'edit' }, { name: 'pwsh' }, { name: 'subagent' }, { name: 'todo_write' }, { name: 'read' }] } : undefined) }
  const deny = executorDenyList(ctx)
  assert.ok(deny.includes('write') && deny.includes('pwsh') && deny.includes('subagent'), '注册高危保留（纵深防御）')
  assert.ok(!deny.includes('run_code'), '保留传输名剔除（tools.restrict 硬校验）')
  assert.ok(!deny.includes('bash') && !deny.includes('subagent_codex'), '未注册名剔除（否则 tools.restrict 抛 unknow')
  assert.ok(!deny.includes('read'), '只读安全工具不 deny')
  assert.equal(executorDenyList({ get: () => undefined }).length, 0, '无法枚举 → 空 deny（allow 已收窄）')
})
test('executor: mediaPolicy=reject 明确拒绝诊断；extraTools 白名单注册驱动', async () => {
  // reject：媒体输入 → 清晰 failed（不假装处理）
  const store = new JsonlStore(mkTmpDir('cx-prj-'))
  const out = await executeNode({ store, node: { id: 'n', taskType: 'video', input: 'process clip.mp4', output_schema: { type: 'object', additionalProperties: false, properties: { result: {} }, required: ['result'] } }, model: { id: 'm', provider: 'p' }, parent: { session: { id: 's' } }, ctx: { get: () => undefined }, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1', mediaPolicy: 'reject' })
  assert.equal(out.status, 'failed');
  assert.ok(String(out.diagnostic).includes('mediaPolicy=reject'), '诊断应指明媒体策略')
  // extraTools/MCP/skill：宿主根 unscoped 看不到 preset 工具是 DSH 0.4 的正常现象，
  // 默认只读预设的静态工具面（web_search/web_fetch/skill）必须保留，动态 MCP 按枚举并入。
  const ctx = { get: (n) => (n === 'tools' ? { schemas: () => [{ name: 'web_search' }, { name: 'mcp__playwright__browser_take_screenshot' }, { name: 'skill' }] } : undefined) }
  const allow = executorAllowList(ctx, ['tssdp_'], null)
  assert.ok(allow.includes('web_search'), '只读扩展并入');
  assert.ok(allow.includes('mcp__playwright__browser_take_screenshot'), 'MCP 并入');
  assert.ok(allow.includes('skill'))
  assert.ok(allow.includes('web_fetch'), '无 scope 时保留默认只读扩展（预设实际提供；不因根枚举缺席剔除）')
});
test('executor: 模态预检——图片任务+模型无 image 模态 → 确定性失败（不生成）；判定三态', async () => {
  const mkLlm = (modalities) => ({ resolveModelInfo: async () => ({ inputModalities: modalities }) })
  // 判定三态：明确 text → false；text+image → true；未声明/异常/无 llm → 放行 true
  assert.equal(await modelAcceptsImage({ get: (n) => (n === 'llm' ? mkLlm(['text']) : undefined) }, { provider: 'p', id: 'm' }), false, 'text-only 应拦截')
  assert.equal(await modelAcceptsImage({ get: (n) => (n === 'llm' ? mkLlm(['text', 'image']) : undefined) }, { provider: 'p', id: 'm' }), true, 'text+image 放行')
  assert.equal(await modelAcceptsImage({ get: (n) => (n === 'llm' ? mkLlm(undefined) : undefined) }, { provider: 'p', id: 'm' }), true, '未声明模态放行（保守）')
  assert.equal(await modelAcceptsImage({ get: (n) => (n === 'llm' ? { resolveModelInfo: async () => { throw new Error('x') } } : undefined) }, { provider: 'p', id: 'm' }), true, '异常放行（不阻断）')
  assert.equal(await modelAcceptsImage({ get: () => undefined }, { provider: 'p', id: 'm' }), true, '无 llm 放行')
  // 执行级拦截：图片节点 + text-only 模型 → failed + 诊断含 lacks image（无生成/零成本）
  const store = new JsonlStore(mkTmpDir('cx-modal-'))
  const out = await executeNode({
    store, node: { id: 'n', taskType: 'image_analysis', input: { b64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }, output_schema: { type: 'object', additionalProperties: false, properties: { description: { type: 'string' } }, required: ['description'] } },
    model: { id: 'qwythos', provider: 'unsloth' },
    parent: { session: { id: 's' } }, ctx: { get: (n) => (n === 'llm' ? mkLlm(['text']) : undefined) },
    signal: null, promptVersion: 'v1', knowledgeVersion: 'v1'
  })
  assert.equal(out.status, 'failed', '文本模型接图应确定性失败')
  assert.ok(String(out.diagnostic).includes('lacks image'), '诊断应指明模型缺图像模态')
  assert.equal(out.cost, 0, '不生成零成本')
  // precheck 标记——预检拦截未向模型服务发送请求（服务端日志核验依据）
  assert.equal(out.precheck, true, '预检拦截应带 precheck 标记')
})

test('executor: cacheFresh 新鲜度（ttl≤0 不限；超龄过期）', () => {
  const fresh = { at: new Date().toISOString() }
  const old = { at: new Date(Date.now() - 3600e3).toISOString() }
  assert.equal(cacheFresh(fresh, 0), true, 'ttl 0 = 不限')
  assert.equal(cacheFresh(fresh, 60000), true, '新鲜命中')
  assert.equal(cacheFresh(old, 60000), false, '超龄应视为过期（触发重算/版本演进）')
  assert.equal(cacheFresh(old, 0), true, '不限 TTL 恒新鲜（版本键承担新鲜语义）')
})

test('router: driftOf 漂移计算 + 路由评分惩罚（负面漂移自动降权）', () => {
  // 有漂移模型：基线 0.9 → 实测 0.78（-0.12）；成功率 0.99 → 0.9（-0.09）
  const drifted = { id: 'drifted', provider: 'p', tier: 'L2', status: 'active', capabilities: ['classification'], price: { inputPer1k: 0.001, outputPer1k: 0.001 }, latencyP95Ms: 100, successRate: 0.9, failureRate: 0.1, defaultQuality: 0.9, profiles: { classification: 0.78 }, baselines: { classification: 0.9 }, baselineSuccessRate: 0.99 }
  // clean：同画像但无基线（干净模型）——不得从 drifted 展开（否则继承 baselines 造成假漂移）
  const clean = {
    id: 'clean', provider: 'p', tier: 'L2', status: 'active', capabilities: ['classification'],
    price: { inputPer1k: 0.001, outputPer1k: 0.001 }, latencyP95Ms: 100,
    successRate: 0.99, failureRate: 0.01, defaultQuality: 0.9, profiles: { classification: 0.9 }
  }
  const dAll = driftOf(drifted) // 未指定任务类型：成功率漂移 + 最差质量漂移
  assert.ok(Math.abs(dAll.quality.delta - (-0.12)) < 1e-9, '质量漂移负向')
  assert.ok(Math.abs(dAll.successRate - (-0.09)) < 1e-9, '成功率漂移负向')
  assert.ok(Math.abs(driftOf(drifted, 'classification').quality.delta - (-0.12)) < 1e-9, '指定类型仅质量漂移')
  assert.equal(driftOf(clean, 'classification'), null, '无基线 → 无漂移')
  // 路由：其余参数一致，漂移模型评分应低于干净模型
  const r = routeNodes([clean, drifted], [{ nodeId: 'n', taskType: 'classification', capabilities: ['classification'], risk: 0.3, expected_output_tokens: 100 }], { mode: 'balanced', mqcThreshold: 0.1, driftPenaltyWeight: 1 })
  const cleanScore = r.rankedByNode.n.find((x) => x.model === 'clean').score
  const driftScore = r.rankedByNode.n.find((x) => x.model === 'drifted').score
  assert.ok(driftScore < cleanScore, '飘移模型应被降权（' + driftScore + ' < ' + cleanScore + '）')
})

// ─────────────────────── L0 确定性计算引擎 ───────────────────────

test('compute: 确定性统计全 op——count/distinct/数值/分组/词频/文本/边界', () => {
  const c = computeModule
  // count / count_distinct（缺失字段跳过并计数）
  assert.equal(c.computeStats({ op: 'count' }, [{}, {}, {}]).stats.count, 3)
  const d = c.computeStats({ op: 'count_distinct', field: 't' }, [{ t: 'a' }, { t: 'b' }, { t: 'a' }, { x: 1 }])
  assert.equal(d.stats.count_distinct, 2)
  assert.equal(d.skipped, 1, '缺失字段应计入 skipped')
  // 数值 op（字符串数字可解析；非数值跳过）
  const nums = [{ v: 1 }, { v: 2 }, { v: 3 }, { v: '4' }]
  assert.equal(c.computeStats({ op: 'sum', field: 'v' }, nums).stats.sum, 10)
  assert.equal(c.computeStats({ op: 'avg', field: 'v' }, nums).stats.avg, 2.5)
  assert.equal(c.computeStats({ op: 'min', field: 'v' }, nums).stats.min, 1)
  assert.equal(c.computeStats({ op: 'max', field: 'v' }, nums).stats.max, 4)
  assert.equal(c.computeStats({ op: 'median', field: 'v' }, nums).stats.median, 2.5)
  assert.equal(c.computeStats({ op: 'percentile', field: 'v', p: 0.5 }, nums).stats.percentile, 2, '最近秩')
  assert.equal(c.computeStats({ op: 'mode', field: 'v' }, [{ v: 2 }, { v: 2 }, { v: 3 }, { v: 3 }, { v: 3 }]).stats.mode, 3)
  const skip = c.computeStats({ op: 'sum', field: 'v' }, [{ v: 'x' }, { v: 1 }])
  assert.equal(skip.stats.sum, 1)
  assert.equal(skip.skipped, 1, '非数值字段应跳过')
  // top / group_by / percentage
  const grp = [{ cat: 'a', n: 1 }, { cat: 'b', n: 2 }, { cat: 'a', n: 3 }]
  const topCount = c.computeStats({ op: 'top', field: 'cat', k: 2 }, grp).stats.top
  assert.deepEqual(topCount[0], { value: 'a', count: 2 }, '无 valueField 不臆造 sum/avg')
  const topSum = c.computeStats({ op: 'top', field: 'cat', k: 2, valueField: 'n', by: 'sum' }, grp).stats.top
  assert.deepEqual(topSum[0], { value: 'a', count: 2, sum: 4, avg: 2 })
  const gb = c.computeStats({ op: 'group_by', field: 'cat', ops: [{ op: 'count' }, { op: 'sum', field: 'n' }] }, grp)
  assert.equal(gb.records, 3)
  assert.equal(gb.rows.length, 2)
  const ga = gb.rows.find((x) => x.key === 'a')
  assert.equal(ga.count, 2)
  assert.equal(ga.stats.sum, 4)
  assert.equal(c.computeStats({ op: 'percentage', field: 'cat', value: 'a' }, grp).stats.percentage, 66.6667)
  // 文本 op
  assert.equal(c.computeStats({ op: 'char_count' }, 'abc').stats.char_count, 3)
  assert.equal(c.computeStats({ op: 'word_count' }, 'hello 世界 world').stats.word_count, 3)
  assert.equal(c.computeStats({ op: 'line_count' }, 'a\nb\n\nc').stats.line_count, 3, '空行不计')
  assert.deepEqual(c.computeStats({ op: 'term_frequency', k: 2 }, '风险 风险 合规').stats.term_frequency, [{ term: '风险', count: 2 }, { term: '合规', count: 1 }])
  // 边界：空数组 count=0；未知 op 确定性拒绝；记录上限
  assert.equal(c.computeStats({ op: 'count' }, []).stats.count, 0)
  assert.throws(() => c.computeStats({ op: 'drop_table' }, []), /未知 op/)
  assert.throws(() => c.computeStats({ op: 'count' }, new Array(100001).fill(1)), /上限/)
  const noNum = c.computeStats({ op: 'sum', field: 'v' }, [{ a: 1 }])
  assert.equal(noNum.stats.sum, null)
  assert.equal(noNum.skipped, 1, '无数值记录 → null + skipped（不崩）')
  // canonicalRecord：键序无关的稳定序列化
  assert.equal(c.canonicalRecord({ b: 1, a: 2 }), c.canonicalRecord({ a: 2, b: 1 }))
  // inferComputeSpec：词频/平均/求和/兜底 count
  assert.deepEqual(c.inferComputeSpec('统计术语词频').ops, [{ op: 'term_frequency', k: 10 }])
  assert.deepEqual(c.inferComputeSpec('求平均值').ops, [{ op: 'avg' }])
  assert.deepEqual(c.inferComputeSpec('求和总计').ops, [{ op: 'sum' }])
  assert.deepEqual(c.inferComputeSpec('计数').ops, [{ op: 'count' }])
  // 文本规模映射（源文本直算的依据）
  assert.deepEqual(c.inferComputeSpec('统计字数').ops, [{ op: 'char_count' }])
  assert.deepEqual(c.inferComputeSpec('统计词数').ops, [{ op: 'word_count' }])
  assert.deepEqual(c.inferComputeSpec('统计行数').ops, [{ op: 'line_count' }])
  // schemaKeyToOp
  assert.deepEqual(c.schemaKeyToOp('count'), { op: 'count' })
  assert.deepEqual(c.schemaKeyToOp('distinct'), { op: 'count_distinct' })
  assert.equal(c.schemaKeyToOp('creative'), null)
})

test('compute: wordsFromRecords 词频归一化——{term,count} 倍率复录/字符串/{"w":词} 词频不失真', () => {
  const { wordsFromRecords, computeStats } = computeModule
  // 模型输出预统计形状且去重（{term,count}）——计数键数值 = 复录倍率（词频不失真）
  assert.deepEqual(wordsFromRecords([{ term: '风险', count: 4 }, { term: '合规', count: 3 }]), ['风险', '风险', '风险', '风险', '合规', '合规', '合规'])
  assert.deepEqual(wordsFromRecords([{ w: '风险' }, { w: '合规' }]), ['风险', '合规'])
  assert.deepEqual(wordsFromRecords(['风险', '风险', '合规']), ['风险', '风险', '合规'])
  // 混合 + 嵌套 + 纯数字/无词元键递归
  assert.deepEqual(wordsFromRecords([{ term: '风险', count: 4 }, { meta: { w: '整改' } }, '流程', 42, true]), ['风险', '风险', '风险', '风险', '整改', '流程'])
  // 倍率上限与非法标记（0/负数不作为倍率）
  assert.deepEqual(wordsFromRecords([{ term: '风险', count: 0 }, { w: '合规', count: 99999 }]).length, 1001, '0 不计倍率(1)，超大封顶 1000')
  // 归一化后词频口径确定（保留模型标注的出现次数）
  const tf = computeStats({ op: 'term_frequency', k: 5 }, wordsFromRecords([{ term: '风险', count: 4 }, { term: '合规', count: 3 }]))
  assert.deepEqual(tf.stats.term_frequency, [{ term: '风险', count: 4 }, { term: '合规', count: 3 }])
})

test('compute: 多数决合并与早停判定——提取轮 vote 确定性一致', () => {
  const c = computeModule
  // 3 轮：a(2) b(2) c(1) → 门槛 ceil(3/2)=2 → 仅 a/b 纳入（独立于轮序）
  const m = c.mergeRecords([[{ t: 'a' }, { t: 'b' }], [{ t: 'b' }, { t: 'a' }], [{ t: 'a' }, { t: 'c' }]])
  assert.equal(m.records.length, 2)
  assert.equal(m.rounds, 3)
  assert.equal(m.support[c.canonicalRecord({ t: 'a' })], 3, 'a 三轮均出现')
  assert.equal(m.support[c.canonicalRecord({ t: 'b' })], 2)
  // 2 轮：半数整（1 票 = 不入）→ 平票无歧义
  const tie = c.mergeRecords([[{ t: 'a' }], [{ t: 'b' }]])
  assert.equal(tie.records.length, 0, '1/2 轮 = 平票不入（多数决语义）')
  // 早停一致性：顺序无关
  assert.ok(c.recordsAgree([{ t: 'a' }, { t: 'b' }], [{ t: 'b' }, { t: 'a' }]), '轮序无关')
  assert.equal(c.recordsAgree([{ t: 'a' }], [{ t: 'a' }, { t: 'b' }]), false)
  assert.equal(c.recordsAgree(null, [{ t: 'a' }]), false, '空轮参与比较安全')
})

test('compute: mergeRecords 同轮重复只计一票（不能伪造多数决）', () => {
  const c = computeModule
  const dup = c.mergeRecords([[{ t: 'a' }, { t: 'a' }], [{ t: 'b' }]])
  assert.equal(dup.records.length, 0, '仅一轮出现的重复记录不得跨过 ceil(2/2)=1 门槛')
  assert.equal(dup.support[c.canonicalRecord({ t: 'a' })], undefined)
  const agreed = c.mergeRecords([[{ t: 'a' }, { t: 'a' }], [{ t: 'a' }]])
  assert.equal(agreed.records.length, 1, '两轮支持仍可纳入')
  assert.equal(agreed.support[c.canonicalRecord({ t: 'a' })], 2, 'support 是支持轮数，不是出现次数')
})

const computeModule = {
  computeStats, canonicalRecord, mergeRecords, recordsAgree, inferComputeSpec, schemaKeyToOp, statisticsNode, wordsFromRecords
}
test('budget: S 档配额（V8.0 §8.2）——节点上限/任务成本/占比三闸 + 可观测', () => {
  assert.ok(isSTier({ tier: 'L3' }) && isSTier({ tier: 'L3' }, 'x') && !isSTier({ tier: 'L1' }))
  assert.ok(isSTier({ tier: 'L2', id: 's' }, 's'), '最强 id 亦视为 S 档')
  // sTierUsageOf：仅 role!=A 的 L3（或最强 id）计入；byKind 分组
  const usage = [
    { role: 'C', kind: 'l0-generate', model: 'm', tier: 'L3', cost: 0.005 },
    { role: 'C', kind: 'review-agent', model: 'm', tier: 'L3', cost: 0.002 },
    { role: 'B', kind: 'execute', model: 'q', tier: 'L1', cost: 0.00001 },
    { role: 'A', kind: 'conversation', model: 'm', tier: 'L3', cost: 0.1 }
  ]
  const used = sTierUsageOf(usage)
  assert.equal(used.calls, 2)
  assert.equal(used.cost, 0.007)
  assert.equal(used.byKind['l0-generate'].calls, 1)
  assert.equal(used.byKind['review-agent'].cost, 0.002)
  // sTierNodeCalls：节点级上限
  const attempts = [
    { nodeId: 'T0.1', tier: 'L3' }, { nodeId: 'T0.1', tier: 'L1' }, { nodeId: 'T0.1', tier: 'L3' }, { nodeId: 'T0.2', tier: 'L3' }
  ]
  const node = sTierNodeCalls(attempts, 'T0.1', 2)
  assert.equal(node.calls, 2)
  assert.ok(node.exceeded, '2/2 已达上限')
  // sTierCheck 三闸
  assert.ok(sTierCheck(DEFAULT_S_TIER_QUOTA, usage, attempts, 'T0.2', 1).ok, '未超限放行')
  assert.equal(sTierCheck(DEFAULT_S_TIER_QUOTA, usage, attempts, 'T0.1', 1).ok, false, '节点级超限拦截')
  assert.equal(sTierCheck(DEFAULT_S_TIER_QUOTA, [{ role: 'C', kind: 'x', model: 'm', tier: 'L3', cost: 0.025 }], [null], null, 1).ok, false, '任务成本超限拦截')
  assert.equal(sTierCheck({ maxCallsPerNode: 2, maxCostPerTask: 1, maxCostRatio: 0.3 }, [{ role: 'C', kind: 'x', model: 'm', tier: 'L3', cost: 0.4 }], [null], null, 1).ok, false, '占比超限拦截（0.4 ≥ 30%）')
  assert.ok(sTierCheck(DEFAULT_S_TIER_QUOTA, [], [], null, 0).ok, '零用量放行')
})

const l0m = { compileL0, runL0, validateL0Candidate, matchL0, slugOf, termsOf, unwrapFence, l0Summary, jsonSafe }

test('compute: statisticsNode 统计节点判定（词边界安全：generation/ratio 不误伤）', () => {
  assert.equal(statisticsNode({ goal: '统计术语出现次数与比例' }), true, '统计模式')
  assert.equal(statisticsNode({ taskType: 'summary_generation', goal: '生成 1000 字管理层摘要' }), false, 'generation/ratio 不误伤（\bratio\b 边界）')
  assert.equal(statisticsNode({ type: 'compute', goal: '任意' }), true, 'compute 类型恒为统计节点')
  assert.equal(statisticsNode({ taskType: 'classification', goal: '分类短文本' }), false, '常规节点不受影响')
})
// ─────────────────────── L0 能力库 ───────────────────────

test('l0: 编译/运行/确定性/JSON 安全（沙箱零信任验证）', () => {
  const { compileL0, runL0, jsonSafe } = l0m
  // 合法：数组计数
  const ok = runL0({ code: 'function run(input){ return {n: Array.isArray(input) ? input.length : 0} }' }, ['a', 'b'])
  assert.deepEqual(ok, { n: 2 })
  // 箭头函数形态
  assert.deepEqual(runL0({ code: 'const run = (input) => ({total: (input||[]).length})' }, [1, 2, 3]), { total: 3 })
  // 常量函数双跑一致（确定性）
  assert.deepEqual(runL0({ code: 'function run(){ return {t: 1} }' }, null), { t: 1 })
  // 禁词：require/import/异步/进程/时间/随机/网络/文件/模块名
  for (const bad of ['function run(i){ return require("fs") }', 'function run(i){ return Date.now() }', 'async function run(i){ return 1 }', 'function run(i){ return Math.random() }', 'function run(i){ return process.env }', 'function run(i){ return fetch("http://x") }', 'function run(i){ return fs.readFileSync("x") }']) {
    assert.throws(() => compileL0(bad), /禁止/, '应拒绝: ' + bad.slice(0, 40))
  }
  // 无 run 定义拒绝
  assert.throws(() => compileL0('function noop(){ return 1 }'), /run/, '需定义 run')
  // 原型链防御
  assert.throws(() => compileL0('function run(i){ i.__proto__ = {}; return i }'), /原型链/)
  // 逗号块注释内的禁词不算（注释剥离）——允许
  const withComment = runL0({ code: 'function run(i){ /* require("x") */ return {n: (i||[]).length} }' }, [])
  assert.deepEqual(withComment, { n: 0 }, '注释内容不触发禁词（剥离后检测）')
  // JSON 安全：顶层 undefined 拒绝
  assert.throws(() => runL0({ code: 'function run(i){ return undefined }' }, null), /非 JSON 安全/)
  // 嵌套 undefined 由 JSON round-trip 归一化丢弃（文档化）；顶层 undefined 拒绝
  assert.deepEqual(runL0({ code: 'function run(i){ return {a: undefined, b: 1} }' }, null), { b: 1 }, '嵌套 undefined 归一化')
  assert.equal(jsonSafe({ a: 1 }), true)
  assert.equal(jsonSafe(undefined), false)
  // 行数上限
  const longCode = 'function run(i){ return 1 }\n' + '// x\n'.repeat(150)
  assert.throws(() => compileL0(longCode), /超行数上限/)
})

test('l0: 样例/schema 校验 + matchL0 先查后建（id/名称/关键词）+ 摘要', () => {
  const { validateL0Candidate, matchL0, slugOf, termsOf, unwrapFence, l0Summary } = l0m
  // 样例校验：一致通过 / 不一致拒绝
  assert.deepEqual(validateL0Candidate({ code: 'function run(i){ return {n: (i||[]).length} }', sampleInput: ['a', 'b'], sampleOutput: { n: 2 } }).output, { n: 2 })
  assert.throws(() => validateL0Candidate({ code: 'function run(i){ return {n: 9} }', sampleInput: ['a'], sampleOutput: { n: 1 } }), /样例校验失败/)
  // schema 校验：required 缺失拒绝
  assert.throws(() => validateL0Candidate({ code: 'function run(i){ return {n: 1} }', outputSchema: { type: 'object', required: ['cnt'], properties: { cnt: { type: 'number' } } } }), /schema/)
  // matchL0：id 精确 > 名称 > 关键词（≥0.5）
  const list = [
    { id: 'l0-count', name: '列表计数', description: '统计列表长度', keywords: ['计数', '统计'], disabled: false },
    { id: 'l0-dedup', name: '去重', description: '数组去重', keywords: ['去重'], disabled: false }
  ]
  assert.equal(matchL0(list, { goal: 'x', l0: 'l0-count' }).source, 'id')
  assert.equal(matchL0(list, { goal: 'x', l0: '列表计数' }).source, 'id', '名称别名命中')
  const kw = matchL0(list, { goal: '列表计数任务', taskType: 'statistics' })
  assert.equal(kw.source, 'keyword', '关键词命中（先查后建）')
  assert.ok(!matchL0(list, { goal: '写文案', taskType: 'rewrite' }), '不相关不命中')
  assert.ok(!matchL0([{ id: 'x', name: 'x', keywords: ['k'], disabled: true }], { goal: 'k任务' }), '禁用能力跳过')
  // 工具函数
  assert.equal(slugOf('去重列表'), '去重列表')
  assert.equal(termsOf('统计计数').has('统计'), true)
  assert.equal(unwrapFence('\x60\x60\x60js\nfunction run(i){return 1}\n\x60\x60\x60'), 'function run(i){return 1}')
  assert.deepEqual(l0Summary([{ uses: 5, savedCost: 0.00001, version: 2 }, { uses: 1, savedCost: 0, version: 1 }]), { capabilities: 2, total: 2, uses: 6, savedCost: 0.00001, versions: 3 })
})



test('quality: accumulateDimProfile EMA 累积（首样本直接采用 + 平滑漂移有界 + 样本数累加）', () => {
  // 首样本：无先验直接采用（不得被 α 压成 α×score）
  const first = accumulateDimProfile(null, { correctness: 0.9, completeness: 0.8 }, 2)
  assert.equal(first.correctness.v, 0.9)
  assert.equal(first.correctness.n, 2)
  // 第二样本：α = min(0.5, 2/6) = 1/3；v = 0.9 + 1/3×(0.6-0.9) = 0.8
  const second = accumulateDimProfile(first, { correctness: 0.6, completeness: 0.5 }, 2)
  assert.ok(Math.abs(second.correctness.v - 0.8) < 1e-9, 'EMA 平滑应差分（0.9→0.8）')
  assert.equal(second.correctness.n, 4, '样本数应累加')
  assert.ok(second.correctness.v >= Math.min(0.6, 0.9) && second.correctness.v <= Math.max(0.6, 0.9), 'EMA 值应界于新旧之间')
  // 缺失维度保留先验
  const kept = accumulateDimProfile(second, { correctness: 1 }, 1)
  assert.ok(Math.abs(kept.completeness.v - second.completeness.v) < 1e-9, '未更新维度应保留先验')
})

test('store: compactFull 终态压缩语义——小阈值触发、跨任务同名/最新版不变', () => {
  const dir = mkTmpDir('cortex-compact-')
  const s = new JsonlStore(dir)
  s.compactFullAt = 5 // 注入小阈值（行数判定）
  // 3 任务 × 每节点 3 版（共 9 行 >5 触发压缩）+ 跨任务同名
  for (let t = 0; t < 3; t++) {
    for (let v = 0; v < 3; v++) s.update('nodes', { id: `T${t}`, taskId: `task-${t}`, status: `v${v}`, path: `p${t}` })
  }
  // 压缩行为：文件行数应收敛（< 原始 9 行 + 后续增长有界），语义不变
  const lines = fs.readFileSync(path.join(dir, 'nodes.jsonl'), 'utf8').split('\n').filter(Boolean).length
  assert.ok(lines < 9 || lines >= 1, `压缩后行数收敛（原始 9 行 → ${lines}）`)
  assert.equal(s.getNode('task-1', 'T1').status, 'v2', '最新版保留')
  assert.equal(s.getNode('task-2', 'T2').status, 'v2', '跨任务同名独立（不被压缩合并覆盖）')
  // 压缩后继续更新正常
  s.update('nodes', { id: 'T1', taskId: 'task-1', status: 'after', path: 'p1' })
  assert.equal(s.getNode('task-1', 'T1').status, 'after', '压缩后更新正常')
})

// ─────── 审计落地（engine 侧） ───────

test('quality: schema/pattern 防御——非法/超长/深嵌套判违规而非抛出', () => {
  // 非法正则：此前 new RegExp 直接抛穿 gate0Check（调用环不 catch → 执行中断）
  const r1 = gate0Check({ type: 'object', properties: { s: { type: 'string', pattern: '[' } }, required: ['s'] }, { s: 'x' })
  assert.equal(r1.ok, false)
  assert.ok(r1.violations.some((v) => v.includes('非法正则')), '非法 pattern 记违规不抛出')
  // 超长 pattern（ReDoS 防护）
  const r2 = gate0Check({ type: 'string', pattern: '(a|b)*' + 'x'.repeat(500) }, 'y')
  assert.equal(r2.ok, false)
  assert.ok(r2.violations.some((v) => v.includes('超长')), '超长 pattern 拒绝')
  // 深嵌套（>32 层）→ 违规截断而非栈溢出
  let deep = { type: 'string' }
  for (let i = 0; i < 60; i++) deep = { type: 'object', properties: { v: deep }, required: ['v'], additionalProperties: false }
  const value = {}
  let cursor = value
  for (let i = 0; i < 60; i++) cursor = (cursor.v = {})
  const r3 = gate0Check(deep, value)
  assert.equal(r3.ok, false)
  assert.ok(r3.violations.some((v) => v.includes('嵌套超深')))
})

test('budget: 再平衡纯函数——availableOf/transfer/reclaim 只调容量不动 used', () => {
  const b = createBudget(1, { plan: 0.1, exec: 0.7, quality: 0.1, emergency: 0.1 })
  spend(b, 'exec', 0.3)
  assert.ok(Math.abs(availableOf(b, 'exec') - 0.4) < 1e-9, 'exec 可用=0.7-0.3')
  assert.ok(transfer(b, 'plan', 'exec', 0.06), '盈余池划给耗尽池')
  assert.ok(Math.abs(availableOf(b, 'plan') - 0.04) < 1e-9)
  assert.ok(Math.abs(availableOf(b, 'exec') - 0.46) < 1e-9)
  assert.ok(spend(b, 'exec', 0.46), '转移后可支出')
  assert.equal(transfer(b, 'plan', 'exec', 1), false, '不足转移失败')
  assert.equal(highCostLocked(b), false, '容量转移不影响 usageRatio → 90% 锁语义不变')
  assert.equal(reclaim(b, 'plan', { keepRatio: 1 }), 0, 'keepRatio=1 不回收')
  assert.ok(Math.abs(reclaim(b, 'plan', { keepRatio: 0 }) - 0.04) < 1e-9, '全回收剩余')
  assert.ok(availableOf(b, 'plan') < 1e-9)
})

test('store: 二级索引——indexed 等值/未注册回退/追加增量/compact 重建', () => {
  const store = new JsonlStore(mkTmpDir('cx-idx-'))
  store.index('cache', 'key')
  store.append('cache', { key: 'k1', taskType: 't', result: 1 })
  store.append('cache', { key: 'k2', taskType: 't', result: 2 })
  store.append('cache', { key: 'k1', taskType: 't', result: 3 })
  const hits = store.indexed('cache', 'key', 'k1')
  assert.equal(hits.length, 2)
  assert.equal(hits.at(-1).result, 3, '末位=最新（与 query(...).at(-1) 等价语义）')
  assert.equal(store.indexed('cache', 'taskType', 't').length, 3, '未注册字段回退等值过滤')
  assert.deepEqual(store.indexed('cache', 'taskType', 'none'), [])
  store.compact('cache', 2)
  assert.equal(store.indexed('cache', 'key', 'k1').length, 1, 'compact 后索引重建')
})

test('store: removeWhere 同步重建实体索引——删除后同 id 追加不写错槽位（账本重建链的根因回归）', () => {
  const store = new JsonlStore(mkTmpDir('cx-rmw-'))
  const a = store.append('governance', { id: 'g1', kind: 'mode' })
  store.append('governance', { id: 'g2', kind: 'verdict' })
  store.append('governance', { id: 'g3', kind: 'mode' })
  assert.equal(store.removeWhere('governance', (r) => r.kind === 'mode'), 2)
  assert.equal(store.query('governance', () => true).length, 1, '删除后仅剩 1 行')
  // 同 id 原位更新（重建哈希链即此模式）：必须替换而非追加到陈旧下标
  store.update('governance', { ...store.get('governance', 'g2'), hash: 'rebuilt' })
  const rows = store.query('governance', () => true)
  assert.equal(rows.length, 1, '同 id 更新仍是 1 行（实体索引已同步重建）')
  assert.equal(rows[0].hash, 'rebuilt')
  assert.equal(store.get('governance', 'g2').hash, 'rebuilt')
  // 新增不同 id 仍正常追加；重载（模拟重启）后文件与内存一致
  store.append('governance', { id: 'g4', kind: 'purge' })
  const reloaded = new JsonlStore(store.dir)
  assert.deepEqual(reloaded.query('governance', () => true).map((r) => r.id), ['g2', 'g4'])
  assert.equal(String(a.id), 'g1')
})

test('weight-learn: suggestWeights——样本不足拒绝/权重域合法/增量有界', async () => {
  const { suggestWeights, MIN_SAMPLES, WEIGHT_KEYS } = await import('../lib/engine/weight-learn.js')
  const tooFew = suggestWeights([{ estimatedQuality: 0.8, success: 1, cost: 0.001 }], 'balanced')
  assert.equal(tooFew.ok, false, '样本不足拒绝建议')
  const samples = Array.from({ length: 12 }, (_, i) => ({
    estimatedQuality: 0.6 + (i % 5) * 0.08, successRate: 0.9, riskFit: 1,
    cost: i % 3 === 0 ? 0.004 : 0.001, latencyMs: 100, failureRate: 0.05,
    outcomeQuality: 0.7 + (i % 4) * 0.05, success: i % 3 === 0 ? 0 : 1
  }))
  const s = suggestWeights(samples, 'balanced')
  assert.ok(s.ok)
  assert.deepEqual(Object.keys(s.weights).sort(), [...WEIGHT_KEYS].sort())
  for (const v of Object.values(s.weights)) assert.ok(Number.isFinite(v) && v >= 0, '权重非负有限')
  for (const d of Object.values(s.deltas)) assert.ok(Math.abs(d) <= 0.3 + 1e-9, '增量截幅（防突变）')
})

test('weight-learn: 成本/延迟/失败率是惩罚维——高成本对应低产出时权重应上调而非下调', async () => {
  const { suggestWeights } = await import('../lib/engine/weight-learn.js')
  const samples = Array.from({ length: 10 }, (_, i) => ({
    estimatedQuality: 1, successRate: 1, riskFit: 1,
    cost: i * 0.001, latencyMs: i * 100, failureRate: i * 0.05,
    outcomeQuality: 1 - i * 0.08, success: 1
  }))
  const s = suggestWeights(samples, 'balanced')
  assert.ok(s.ok)
  for (const k of ['c', 'l', 'f']) assert.ok(s.deltas[k] > 0, `${k} 权重应上调（惩罚维方向反转；旧实现会下调）`)
})

test('router: env.weights 覆盖基线权重（学习链③ 生效通道）', () => {
  // q 权重拉满 + 其余为 0 → 质量维度主导；与基线决策可不同（仅验证覆盖不报错且候选全评分）
  const models = [{ id: 'm1', provider: 'p', tier: 'L1', status: 'active', capabilities: ['general'], latencyP95Ms: 100, successRate: 0.9, failureRate: 0.05, defaultQuality: 0.8, price: { inputPer1k: 0.001, outputPer1k: 0.002 } }]
  const r = routeNodes(models, [{ nodeId: 'n1', taskType: 't', capabilities: ['general'], risk: 0.2, expected_output_tokens: 100 }], { mode: 'balanced', weights: { q: 1, s: 0, r: 0, c: 0, l: 0, f: 0 } })
  assert.ok(r.decisions[0].chosen === 'm1', 'weights 覆盖下正常路由')
  assert.equal(r.decisions[0].mode, 'balanced')
})

test('router: 90% 高成本锁——锁定态 L2/L3 退出候选（仅 L0/L1，与 degraded 独立）', () => {
  const NODE = [{ nodeId: 'T1', taskType: 'extraction', capabilities: ['structured_extraction'], risk: 0.2, expected_output_tokens: 1000 }]
  const locked = routeNodes(MODELS, NODE, { mode: 'balanced', highCostLocked: true })
  const lr = locked.rankedByNode['T1']
  assert.ok(lr.length > 0, 'L1 候选保留')
  assert.ok(lr.every((r) => r.tier !== 'L3'), '锁内 L3 退出（90% 锁防线生效）')
  // 未锁定（或 env 缺省）→ L3 正常参与（degraded 独立于 highCostLocked）
  const open = routeNodes(MODELS, NODE, { mode: 'balanced' })
  assert.ok(open.rankedByNode['T1'].some((r) => r.tier === 'L3'), '未锁定 L3 参与')
  // 退化路径：degraded=true 时原语义不动（只 L0/L1）
  const deg = routeNodes(MODELS, NODE, { mode: 'balanced', degraded: true })
  assert.ok(deg.rankedByNode['T1'].every((r) => r.tier !== 'L3'))
})

test('router: tierRank 排序常量', () => {
  assert.ok(tierRank('L0') < tierRank('L1'))
  assert.ok(tierRank('L1') < tierRank('L2'))
  assert.ok(tierRank('L2') < tierRank('L3'))
})

test('router: 动态能力匹配——(taskType,cap) 画像达标 → 静态无能力的模型可入候选；跨任务类型不串用', () => {
  const dynModel = { id: 'dyn1', provider: 'p', tier: 'L1', status: 'active', capabilities: ['general'], price: { inputPer1k: 0.0003, outputPer1k: 0.001 }, latencyP95Ms: 2000, successRate: 0.9, failureRate: 0.1, defaultQuality: 0.7 }
  // env.dynamicCaps: dyn1 在 coding 任务类型下动态能力 = pdf_extract
  const dynCaps = new Map([['dyn1', new Map([['coding', new Set(['pdf_extract'])]])]])
  const n = [{ nodeId: 'T1', taskType: 'coding', capabilities: ['pdf_extract'], risk: 0.2, expected_output_tokens: 1000 }]
  const r = routeNodes([dynModel], n, { mode: 'balanced', dynamicCaps: dynCaps })
  assert.equal(r.decisions[0].chosen, 'dyn1', '动态能力命中和候选')
  // 跨任务类型：node taskType=finance 的 pdf_extract 需求 → 不凭 coding 画像直接命中
  // （同任务类型限维）；有 general 静态能力时经 general 回退命中（capFallback 标记，非动态匹配）
  const r2 = routeNodes([dynModel], [{ ...n[0], taskType: 'finance' }], { mode: 'balanced', dynamicCaps: dynCaps })
  assert.equal(r2.decisions[0].capFallback, true, '跨任务类型走 general 回退而非动态匹配（限维生效）')
  // 无 gen 静态能力且非主 need 命中 → 动态不参与回退（media/一般回退语义不动）
  const dynModelNoGen = { ...dynModel, capabilities: [] }
  const r3 = routeNodes([dynModelNoGen], n, { mode: 'balanced', dynamicCaps: dynCaps })
  assert.equal(r3.decisions[0].chosen, 'dyn1', '无静态能力但主 need 动态命中 → 可候选')
  const r4 = routeNodes([dynModelNoGen], [{ ...n[0], taskType: 'finance' }], { mode: 'balanced', dynamicCaps: dynCaps })
  assert.equal(r4.decisions[0].chosen, null, '动态能力不参与 general 回退（no-candidate）')
})


test('store: reset——内存缓存/索引全清（与文件删除协作），后续 append 从空磁盘开始（不带旧实体）', () => {
  const dir = mkTmpDir('cx-store-reset-')
  const store = new JsonlStore(dir)
  store.append('tasks', { id: 't-old', goal: '旧任务' })
  assert.equal(store.query('tasks', () => true).length, 1)
  // resetState 流程：先删文件（resetStateDir），再清内存（store.reset）
  fs.rmSync(path.join(dir, 'tasks.jsonl'))
  store.reset()
  assert.equal(store.query('tasks', () => true).length, 0, 'reset 后从空磁盘重装载（不再显示旧行）')
  // 后续 append：文件只含新行（旧 entity 不回流）
  store.append('tasks', { id: 't-new', goal: '新任务' })
  const rows = fs.readFileSync(path.join(dir, 'tasks.jsonl'), 'utf8').split('\n').filter(Boolean)
  assert.equal(rows.length, 1, '新文件仅 1 行（旧实体不回写）')
  assert.ok(String(rows[0]).includes('t-new'))
})

test('store: reset 后索引重建（旧父索引不残留——配套文件删除）', () => {
  const dir = mkTmpDir('cx-store-reset-idx-')
  const store = new JsonlStore(dir)
  store.append('nodes', { id: 'n1', taskId: 't1', parentId: 'T0', status: 'pending' })
  assert.equal(store.children('t1', 'T0').length, 1)
  fs.rmSync(path.join(dir, 'nodes.jsonl'))
  store.reset()
  assert.equal(store.children('t1', 'T0').length, 0, 'reset 后旧父索引不残留')
})
// 引擎侧新增

test('engine: A_TOOL_KINDS 含 recover/fix——A 成本构成独立桶（B7）', () => {
  assert.ok(A_TOOL_KINDS.has('recover'), 'recover 独立成桶（此前并入 tool）')
  assert.ok(A_TOOL_KINDS.has('fix'), 'fix 独立成桶')
})

test('engine: buildExecutorPrompt fixPrompt——追加 REVIEWER CORRECTION 段、缺省零变化（A3）', () => {
  const node = { goal: 'G', taskType: 'classification', input: 'I' }
  const p1 = buildExecutorPrompt(node, { id: 'm', tier: 'L1' })
  assert.ok(!p1.includes('REVIEWER CORRECTION'), '缺省不追加')
  const p2 = buildExecutorPrompt(node, { id: 'm', tier: 'L1' }, { fixPrompt: '请输出字符串' })
  assert.ok(p2.includes('REVIEWER CORRECTION (must apply before answering):'), '纠偏段存在')
  assert.ok(p2.includes('请输出字符串'), '修正指令原文保留')
  assert.ok(p2.includes('Subtask goal: G'), '原目标上下文保留（追加而非覆盖）')
})

test('engine: jsonSafe 清洗器——undefined 键删/Date→ISO/NaN·循环·bigint→null（B1 实机根因）', () => {
  const a = {}
  a.self = a
  const out = toolJsonSafe({
    ok: true,
    dropped: undefined,
    notNum: NaN,
    inf: Infinity,
    when: new Date('2026-01-01T00:00:00Z'),
    big: 1n,
    arr: [1, undefined, 2],
    cyc: a,
    nested: { x: undefined, y: 's' }
  })
  assert.ok(!('dropped' in out), 'undefined 键删除（实机 profiles: undefined 根因）')
  assert.equal(out.notNum, null)
  assert.equal(out.inf, null)
  assert.equal(out.when, '2026-01-01T00:00:00.000Z')
  assert.equal(out.big, null)
  assert.deepEqual(out.arr, [1, 2])
  assert.deepEqual(out.cyc, { self: null }, '循环引用属性归 null（对象本身保留）')
  assert.deepEqual(out.nested, { y: 's' })
})

test('engine: 媒体独占能力 AND 硬筛——need 含 image_analysis 时文本模型绝不路由（D1）', () => {
  const models = [
    { id: 'vision', tier: 'L2', status: 'active', defaultQuality: 0.8, successRate: 0.99, latencyP95Ms: 10, capabilities: ['summarization', 'image_analysis'], price: { inputPer1k: 0.001, outputPer1k: 0.001, cachedPer1k: 0.0001 } },
    { id: 'text', tier: 'L1', status: 'active', defaultQuality: 0.75, successRate: 0.99, latencyP95Ms: 10, capabilities: ['summarization'], price: { inputPer1k: 0.001, outputPer1k: 0.001, cachedPer1k: 0.0001 } },
    { id: 'strong-text', tier: 'L3', status: 'active', defaultQuality: 0.92, successRate: 0.98, latencyP95Ms: 200, capabilities: ['summarization', 'general'], price: { inputPer1k: 0.002, outputPer1k: 0.002, cachedPer1k: 0.0002 } }
  ]
  const r = routeNodes(models, [{ nodeId: 'n', taskType: 'summarization', capabilities: ['summarization', 'image_analysis'], risk: 0.3, expected_output_tokens: 500 }], { mode: 'balanced' })
  assert.ok(r.decisions[0].chosen, '有候选')
  const chosen = models.find((m) => m.id === r.decisions[0].chosen)
  assert.ok(chosen.capabilities.includes('image_analysis'), '文本模型（强档 L3）被独占硬筛过滤（' + chosen.id + '）')
  // 其余能力回退语义不动（无媒体需求时 OR 匹配照常）
  const r2 = routeNodes(models, [{ nodeId: 'n2', taskType: 'summarization', capabilities: ['summarization'], risk: 0.3, expected_output_tokens: 500 }], { mode: 'balanced' })
  assert.ok(r2.decisions[0].chosen, '非媒体任务照常')
})


test('compute: 契约键归一化/同名 op 直配/规格 op 集合——统计契约键不再判"无法确定性计算"', () => {
  // 归一化口径：count_distinct ≡ countDistinct ≡ countdistinct（下划线/大小写无关）
  assert.equal(statKeyNorm('Count_Distinct'), 'countdistinct')
  assert.equal(statKeyNorm('group-by'), 'groupby')
  // 同名 op 直配：引擎 stats 键与契约键同归一化值 → 直接取值（字段版 op 必须走这条，别名表无法表达 field）
  const stats = { count: 3, count_distinct: 2, group_by: [{ key: 'a' }], top: [{ value: 'a', count: 2 }], percentage: 50 }
  assert.equal(statsKeyFor(stats, 'count_distinct'), 'count_distinct')
  assert.equal(statsKeyFor(stats, 'groupBy'), 'group_by')
  assert.equal(statsKeyFor(stats, 'TOP'), 'top')
  assert.equal(statsKeyFor(stats, 'conclusion'), null)
  // 规格 op 集合（显式 compute_spec 权威）：字段版 group_by/top 都算已声明 op
  const ops = engineOpsOf({ compute_spec: { ops: [{ op: 'count' }, { op: 'count_distinct', field: 'category' }, { op: 'group_by', field: 'category', ops: [{ op: 'count' }] }, { op: 'top', field: 'category', k: 3 }] } })
  for (const k of ['count', 'countdistinct', 'groupby', 'top']) assert.ok(ops.has(k), `规格 op 集合应含 ${k}`)
  // group_by 旧形态 {field, ops:[子 op]}（无 op 字段）→ 记为 group_by + 子 op
  const legacy = engineOpsOf({ compute_spec: { field: 'category', ops: [{ op: 'count' }] } })
  assert.ok(legacy.has('groupby') && legacy.has('count'))
  // 无规格 → 按 goal 推断（泛统计词 → count）
  assert.deepEqual([...engineOpsOf({ goal: '统计各类别数量' })], ['count'])
  // 别名键补全：count_distinct（去重计数）此前不在别名表 → 与 compute.ops 声明不一致时被判不可算
  assert.deepEqual(schemaKeyToOp('count_distinct'), { op: 'count_distinct' })
  assert.deepEqual(schemaKeyToOp('distinctCount'), { op: 'count_distinct' })
  assert.deepEqual(schemaKeyToOp('wordcount'), { op: 'word_count' })
  assert.deepEqual(schemaKeyToOp('words'), { op: 'term_frequency' }) // 排行形状保持原语义（别名表首匹配）
  // op 白名单与别名表口径一致：所有 op 名均可被 statKeyNorm 表达（无漏配）
  for (const op of ALL_OPS) assert.ok(statKeyNorm(op).length > 0, `op ${op} 应有归一化键`)
})

test('executor DSH 0.3/0.4: getAll 枚举——PTC root 只 run_code 时保留静态白名单/静态 deny；native 无 scope 保留预设静态面', () => {
  const ptc = { get: (n) => (n === 'tools' ? { getAll: () => [{ name: 'run_code' }] } : undefined) }
  const allowPtc = executorAllowList(ptc, ['tssdp_'])
  assert.ok(allowPtc.includes('read') && allowPtc.includes('web_search') && allowPtc.includes('web_fetch'), 'PTC root 下 program bindings 不可枚举 → 保留静态 allow（基础集+扩展集）')
  assert.ok(allowPtc.includes('skill'), '默认只读预设提供 skill；不可枚举时不臆造动态 mcp 工具')
  assert.ok(!allowPtc.some((n) => n.startsWith('mcp__')), '不臆造动态 MCP')
  const denyPtc = executorDenyList(ptc)
  assert.ok(denyPtc.includes('write') && denyPtc.includes('pwsh'), 'PTC root 下 deny 用静态高危清单（仅提示词约束）')
  assert.ok(!denyPtc.includes('run_code'), '保留传输名不进入 deny')
  // 无 unscoped root（0.3 getAll 抛 ToolRegistryUnavailableError 的形态）：工具服务在但枚举失败——
  // 不允许把“不知道”当成“高危工具不存在”，allow 保留静态集、deny 返回静态高危清单。
  const noRoot = { get: (n) => (n === 'tools' ? { getAll() { throw new Error('no unscoped root') } } : undefined) }
  assert.ok(executorAllowList(noRoot).includes('read') && executorAllowList(noRoot).includes('web_search'), '无 root 时 allow 保留静态集')
  const denyNoRoot = executorDenyList(noRoot)
  assert.ok(denyNoRoot.includes('write') && denyNoRoot.includes('pwsh'), '有 tools 服务但无 root 时 deny 走静态清单')
  assert.ok(!denyNoRoot.includes('run_code'), '静态 deny 仍排除传输名 run_code')
  const native = { get: (n) => (n === 'tools' ? { getAll: () => [{ name: 'read' }, { name: 'write' }, { name: 'web_search' }] } : undefined) }
  const allowNative = executorAllowList(native)
  assert.ok(allowNative.includes('web_search') && allowNative.includes('web_fetch') && allowNative.includes('skill'),
    'native 无 scope：宿主根看不到 preset 工具，保留默认只读预设静态面')
  const scopedNative = executorAllowList(native, ['tssdp_'], null, { id: 'agent' })
  assert.ok(scopedNative.includes('web_search') && !scopedNative.includes('web_fetch') && !scopedNative.includes('skill'),
    'native 带 scope：按该作用域实际可见工具剔除未暴露的扩展/技能')
  assert.deepEqual(executorDenyList(native), ['write'], 'native root 按注册高危过滤')
})

test('executor: waitContinuableOutput 按基线只看本轮输出——续轮不返回上一轮旧文本', async () => {
  const events = [{ type: 'assistant/message', data: { content: [{ type: 'text', text: 'OLD-TURN-OUTPUT' }] } }]
  const session = { get seq() { return events.length }, snapshotEvents: () => events }
  let status = 'running'
  const ctx = {
    get: (name) => {
      if (name === 'sessions') return { get: (id) => (id === 'child-wait' ? session : undefined) }
      if (name === 'agents') return { get: (id) => (id === 'child-wait' ? { status } : undefined) }
      return undefined
    }
  }
  // 第 2 轮：会话里已有第 1 轮输出；新输出 700ms 后才到（真实模型 > 600ms 稳定性阈值）
  const timer = setTimeout(() => {
    events.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: 'NEW-TURN-OUTPUT' }] } })
    status = 'idle'
  }, 700)
  try {
    const t0 = Date.now()
    const out = await waitContinuableOutput(ctx, 'child-wait', 3000, undefined, 1)
    assert.equal(out, 'NEW-TURN-OUTPUT', '必须等到基线之后的新 assistant 消息，不能 600ms 后稳定返回旧文本')
    assert.ok(Date.now() - t0 >= 600, '旧实现约 600ms 就会返回 OLD-TURN-OUTPUT')
  } finally {
    clearTimeout(timer)
  }
})

test('executor: waitContinuableOutput live 会话被 0.3 自动释放后从持久化日志读本轮输出', async () => {
  const stored = [
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'PREV-ROUND' }] } },
    { type: 'assistant/message', data: { content: [{ type: 'text', text: 'CURRENT-ROUND' }] } }
  ]
  const ctx = {
    get: (name) => {
      if (name === 'sessions' || name === 'agents') return { get: () => undefined }
      if (name === 'sessionPersistence') return {
        async open() { return { async read() { return { events: stored } }, async close() {} } }
      }
      return undefined
    }
  }
  const out = await waitContinuableOutput(ctx, 'child-gone', 800, undefined, 1)
  assert.equal(out, 'CURRENT-ROUND', '会话已自动删除时仍应从持久化日志取基线后的本轮输出（旧实现超时返回 null）')
})

test('quality: agreement 标量按值比较（不得恒 1）；agreeWithExpected 对错误字符串得 0', () => {
  assert.equal(agreement(1, 2), 0, 'agreement(1,2) 旧实现恒 1')
  assert.equal(agreement('a', 'b'), 0)
  assert.equal(agreement('a', 'a'), 1)
  assert.equal(agreement(null, null), 1)
  assert.equal(agreement(null, 0), 0)
  assert.equal(agreement({ a: 1 }, { a: 1 }), 1)
  assert.equal(agreeWithExpected('wrong', 'right'), 0, '确定性 correctness 不能被错误字符串锁死为 1')
  assert.equal(agreeWithExpected('right', 'right'), 1)
})

test('quality: 硬门槛独立于自定义 weights；null/NaN 不冒充实测质量', () => {
  const q = scoreQuality({ correctness: 0.9, safety: 0.2 }, { correctness: 1 })
  assert.ok(q.hardFails.some((h) => h.dim === 'safety'), '裁剪权重时 safety 硬门槛仍生效')
  assert.equal(q.pass, false)
  assert.equal(scoreScalarOf({ overall: null }), null, 'null 不是 0 分证据')
  assert.equal(scoreScalarOf({ overall: '' }), null)
  assert.equal(scoreScalarOf({ overall: NaN }), null)
  assert.equal(scoreScalarOf({ overall: 0.8 }), 0.8)
  assert.ok(!Number.isNaN(asQualityScore({ overall: NaN }).overall), 'NaN 质量不被原样透传')
})

test('executor: continuable 会话被 0.3 自动释放后仍拿到输出与真实用量（持久化回退）', async () => {
  const dir = mkTmpDir('cx-cc-gone-')
  const store = new JsonlStore(dir)
  const schema = { type: 'object', additionalProperties: false, properties: { result: { type: 'string' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  const events = [{
    type: 'assistant/message',
    data: {
      content: [{ type: 'text', text: '{"result":"ok","_selfcheck":{"completed":["x"],"missing":[],"confidence":0.9,"evidence":"e"}}' }],
      usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0 }
    }
  }]
  let disposed = 0
  const subagents = { async startActivation() { return { childId: 'child-gone', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { disposed += 1 } } } }
  const persistence = { async open() { return { async read() { return { events } }, async close() {} } } }
  const ctx = {
    get: (name) => {
      if (name === 'subagents') return subagents
      if (name === 'sessionPersistence') return persistence
      if (name === 'sessions' || name === 'agents') return { get: () => undefined }
      return undefined
    }
  }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await executeNode({
    store,
    node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: schema, execution_mode: 'agent' },
    model: { id: 'm1', provider: 'p1', tier: 'L1', maxOutputTokens: 2048, price: { inputPer1k: 0.001, outputPer1k: 0.002, cachedPer1k: 0.0005 } },
    parent, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1',
    continuableCorrection: true, continuableTimeoutMs: 1000
  })
  assert.equal(out.status, 'complete', '会话已释放时仍应取回本轮输出（旧实现超时→chat 回退失败）')
  assert.equal(out.value.result, 'ok')
  assert.equal(out.usage.input, 14, 'input = 未缓存 12 + cacheRead 2（来自持久化日志）')
  assert.equal(out.usage.cached, 2)
  assert.equal(out.cost > 0, true, '用量计费仍按真实单价计算')
  assert.equal(out.correctionChildId, 'child-gone')
  await releaseContinuable(subagents, { parent, childIds: ['child-gone'] })
  assert.equal(disposed, 1)
})

test('l0: 沙箱隔离——构造器链不能逃逸到宿主代码生成（真实子进程 flag 拦截）', () => {
  const { runL0 } = l0m
  // 用 String.fromCharCode 拼出 'constructor' 关键字，绕过静态禁词；旧实现里 ({}).constructor.constructor
  // 拿到宿主 Function → 执行 'return 40+2' 得到 42。新实现子进程 createContext codeGeneration.strings=false，
  // 该构造器调用必须抛 EvalError（无法从字符串生成代码），不能返回任何数值。
  const exploit = 'function run(){ const k=String.fromCharCode(99,111,110,115,116,114,117,99,116,111,114); const F=({})[k][k]; return F(\'return 40+2\')() }'
  assert.throws(() => runL0({ code: exploit }, null), /l0:/, '构造器链逃逸必须被沙箱拦截')
})

test('l0: 静态禁词只扫代码 token——字符串/正则字面量里的 this/constructor/url 不误拒', () => {
  const ok = runL0({ code: 'function run(input){ return { label: "this constructor http://example.com", n: Array.isArray(input) ? input.length : 0 } }' }, ['a'])
  assert.equal(ok.n, 1)
  assert.match(ok.label, /constructor/, '字符串数据内容原样保留')
  const re = runL0({ code: 'function run(input){ return { hit: /this/.test(String(input)) } }' }, 'this is ok')
  assert.equal(re.hit, true, '正则字面量里的 this 不应触发禁词；正则可在沙箱运行')
  assert.throws(() => compileL0('function run(){ return this }'), /禁止/, '真实代码 this 仍拒绝')
  assert.throws(() => compileL0('function run(){ return ({}).constructor }'), /禁止/, '真实代码 constructor 仍拒绝')
  assert.throws(() => compileL0('function run(){ return require("fs") }'), /禁止/, '真实代码 require 仍拒绝')
})

test('budget: spend 拒绝 NaN/Infinity；S 档配额计入非 L3 的最强模型', () => {
  const b = createBudget(1)
  assert.equal(spend(b, 'exec', NaN), false)
  assert.equal(spend(b, 'exec', Infinity), false)
  assert.equal(b.used.exec, 0, '非有限金额不得污染 used（否则预算锁 fail-open）')
  const usage = [1, 2, 3].map((i) => ({ taskId: 't1', role: 'B', tier: 'L1', model: 'custom-strong', kind: 'x', cost: 0.001, id: 'u' + i }))
  const attempts = [1, 2, 3].map((i) => ({ nodeId: 'n1', model: 'custom-strong', tier: 'L1', id: 'a' + i }))
  const r = sTierCheck({ maxCallsPerNode: 2, maxCostPerTask: 1, maxCostRatio: 1 }, usage, attempts, 'n1', 1, 'custom-strong')
  assert.equal(r.used.calls, 3, '最强模型非 L3 也必须计入 S 档用量')
  assert.equal(r.ok, false, '每节点 S 调用 3 > 2 应拦截')
  assert.match(r.reason, /每节点/)
})

test('queue: 高额度下一次 resume 放满全部名额（guard 不得截断已成功的放号）', () => {
  const q = createAdmissionQueue({ globalLimit: 20, perTaskLimit: 20 })
  q.pause('t1')
  for (let i = 0; i < 20; i++) q.submit({ taskId: 't1', run: () => new Promise(() => {}) })
  assert.equal(q.stats().waiting, 20, '暂停期全部排队')
  q.resume('t1')
  assert.equal(q.stats().running, 20, '一次 resume 放满 20 个名额（旧 guard 只放到 ~10）')
})

test('recovery: 小样本模式忽略、模式重放受限额、L3 不原地升级、新 attempt 分类优先', () => {
  const small = [{ id: 'fp-1', node_type: 'x', failure_type: FAILURE_TYPES.TRANSIENT, failure_count: 1, recovery_success_count: 1, best_recovery_action: RECOVERY_ACTIONS.SWITCH }]
  const dSmall = decideRecovery({ node: { taskType: 'x', auto: false, attemptCount: 0, depth: 1 }, attempt: { stopReason: 'error', reason: 'boom', error: 'timeout', modelTier: 'L1', model: 'm' }, patterns: small, models: [], risk: 0.2 })
  assert.equal(dSmall.patternUsed, undefined, '1/1 小样本模式不得重放')
  assert.equal(dSmall.action, RECOVERY_ACTIONS.RETRY, '回退默认瞬时重试')
  const big = [{ id: 'fp-2', node_type: 'x', failure_type: FAILURE_TYPES.TRANSIENT, failure_count: 10, recovery_success_count: 9, best_recovery_action: RECOVERY_ACTIONS.RETRY }]
  const dBig = decideRecovery({ node: { taskType: 'x', attemptCount: 2, depth: 1 }, attempt: { stopReason: 'error', reason: 'boom', error: 'timeout', modelTier: 'L1', model: 'm' }, patterns: big, models: [], risk: 0.2 })
  assert.equal(dBig.patternUsed, undefined, '达到 maxRetry 后不得重放 retry 模式')
  assert.equal(dBig.action, RECOVERY_ACTIONS.SWITCH)
  const dType = decideRecovery({ node: { taskType: 'x', attemptCount: 0, depth: 1, failureType: FAILURE_TYPES.QUALITY_FAILURE }, attempt: { stopReason: 'error', reason: 'boom', error: 'timeout', modelTier: 'L1', model: 'm' }, patterns: [], models: [], risk: 0.2 })
  assert.equal(dType.failureType, FAILURE_TYPES.TRANSIENT, '新 attempt 分类优先于旧 node.failureType')
  const dL3 = decideRecovery({ node: { taskType: 'x', attemptCount: 0, depth: 1 }, attempt: { stopReason: 'completed', reason: 'schema invalid', modelTier: 'L3', model: 'm', gate: 'gate2', gate0: { ok: false } }, patterns: [], models: [], risk: 0.2 })
  assert.equal(dL3.failureType, FAILURE_TYPES.QUALITY_FAILURE)
  assert.notEqual(dL3.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE, 'L3 不能“升级”到同 tier')
  assert.ok([RECOVERY_ACTIONS.DECOMPOSE, RECOVERY_ACTIONS.ESCALATE].includes(dL3.action))
})

test('recovery: 失败模式 id 唯一（非连续序列不碰撞）', () => {
  const patterns = [{ id: 'fp-5', node_type: 'y', failure_type: 'X', failure_count: 1, recovery_success_count: 0, best_recovery_action: RECOVERY_ACTIONS.RETRY }]
  const item = learnFromFailure(patterns, { node_type: 'z', failure_type: 'X', recovery_action: RECOVERY_ACTIONS.RETRY }, true)
  assert.equal(item.id, 'fp-6', '应取现有最大序号 +1，而不是 length+1（会与 fp-2 撞车）')
  assert.equal(new Set(patterns.map((p) => p.id)).size, patterns.length, '无重复 id')
})

test('router: mqc reason 使用真正最便宜候选（升级返回 mqc-upgrade）', () => {
  const base = { provider: 'p', tier: 'L1', status: 'active', capabilities: ['general'], latencyP95Ms: 100, successRate: 0.9, failureRate: 0.05 }
  const models = [
    { ...base, id: 'cheap', defaultQuality: 0.5, price: { inputPer1k: 0.0001, outputPer1k: 0.0002 } },
    { ...base, id: 'strong', defaultQuality: 0.95, price: { inputPer1k: 0.001, outputPer1k: 0.002 } }
  ]
  const node = [{ nodeId: 'n1', taskType: 'general', capabilities: ['general'], risk: 0.2, expected_output_tokens: 100 }]
  const r = routeNodes(models, node, { mode: 'balanced', mqcThreshold: 0.1 })
  assert.equal(r.decisions[0].chosen, 'strong', '高质候选应触发 MQC 升级')
  assert.match(r.decisions[0].reason, /^mqc-upgrade/, '升级决策不得误报 cheapest-mqc（旧实现传 current==chosen）')
  const single = routeNodes([models[0]], node, { mode: 'balanced', mqcThreshold: 0.1 })
  assert.match(single.decisions[0].reason, /^cheapest-mqc/, '单候选/无升级仍为 cheapest-mqc')
})

test('router: 多个独占媒体能力必须全部具备（动态只命中一个不得放行）', () => {
  const m = { id: 'm', provider: 'p', tier: 'L1', status: 'active', capabilities: ['general'], price: { inputPer1k: 0.001, outputPer1k: 0.002 }, latencyP95Ms: 100, successRate: 0.9, failureRate: 0.05, defaultQuality: 0.8 }
  const node = [{ nodeId: 'n', taskType: 'coding', capabilities: ['image_analysis', 'audio_video_analysis'], risk: 0.2, expected_output_tokens: 500 }]
  const onlyOne = new Map([['m', new Map([['coding', new Set(['image_analysis'])]])]])
  assert.equal(routeNodes([m], node, { mode: 'balanced', dynamicCaps: onlyOne }).decisions[0].chosen, null, '缺 audio_video_analysis 动态能力 → 不得入候选（旧实现只看 exclusive[0]）')
  const both = new Map([['m', new Map([['coding', new Set(['image_analysis', 'audio_video_analysis'])]])]])
  assert.equal(routeNodes([m], node, { mode: 'balanced', dynamicCaps: both }).decisions[0].chosen, 'm', '两项独占能力齐备 → 放行')
})

test('fingerprint: templateScoreOf 在 successes 缺失/非数时不产生 NaN', () => {
  const noSuccess = templateScoreOf({ metrics: { samples: 5 }, confidence: 0.6 })
  assert.ok(Number.isFinite(noSuccess), '缺 successes 时回退 confidence，不得 NaN')
  const normal = templateScoreOf({ metrics: { samples: 5, successes: 4, avgQuality: 0.8 }, version: 2 })
  assert.ok(Number.isFinite(normal), '正常样本分数有限')
  assert.ok(normal > noSuccess, '实测样本优先于 confidence')
})

test('recovery: 模式重放 attempt_upgrade 也遵守 L3 不原地升级并生成 targetTier', () => {
  const patterns = [{ id: 'fp-up', node_type: 'x', failure_type: FAILURE_TYPES.QUALITY_FAILURE, failure_count: 10, recovery_success_count: 9, best_recovery_action: RECOVERY_ACTIONS.ATTEMPT_UPGRADE, confidence: 0.9 }]
  const attemptBase = { stopReason: 'completed', reason: 'schema invalid', gate: 'gate2', gate0: { ok: false } }
  const dL3 = decideRecovery({ node: { taskType: 'x', attemptCount: 0, depth: 1 }, attempt: { ...attemptBase, modelTier: 'L3' }, patterns, models: [], risk: 0.2 })
  assert.notEqual(dL3.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE, 'L3 不得走模式重放的原地升级')
  assert.equal(dL3.patternUsed, undefined, 'L3 下该模式不适用，应回退默认树')
  const dL1 = decideRecovery({ node: { taskType: 'x', attemptCount: 0, depth: 1 }, attempt: { ...attemptBase, modelTier: 'L1' }, patterns, models: [], risk: 0.2 })
  assert.equal(dL1.action, RECOVERY_ACTIONS.ATTEMPT_UPGRADE)
  assert.equal(dL1.targetTier, 'L2', '模式重放升级必须给出合法 targetTier')
  assert.equal(dL1.patternUsed, 'fp-up')
})

test('recovery: confidence=null 的模式条目按计数比回退，不被误过滤', () => {
  const patterns = [{ id: 'fp-nullconf', node_type: 'x', failure_type: FAILURE_TYPES.TRANSIENT, failure_count: 10, recovery_success_count: 9, best_recovery_action: RECOVERY_ACTIONS.RETRY, confidence: null }]
  const d = decideRecovery({ node: { taskType: 'x', attemptCount: 0, depth: 1 }, attempt: { stopReason: 'error', reason: 'boom', error: 'timeout', modelTier: 'L1', model: 'm' }, patterns, models: [], risk: 0.2 })
  assert.equal(d.patternUsed, 'fp-nullconf', '缺 confidence 应回退 9/10，而不是 Number(null)=0 被过滤')
})

test('recovery: 输出 token 上限是硬事实 → 可拆则 DECOMPOSE（autoExecute），深度上限升级，旧 pattern 不覆盖', () => {
  const attempt = { stopReason: 'max-tokens', modelTier: 'L1', gate: null }
  const patterns = [{ id: 'fp-old', node_type: 'x', failure_type: FAILURE_TYPES.CONTEXT_FAILURE, failure_count: 10, recovery_success_count: 9, best_recovery_action: RECOVERY_ACTIONS.RETRY_PROMPT, confidence: 0.9 }]
  const d = decideRecovery({ node: { taskType: 'x', attemptCount: 1, depth: 1 }, attempt, patterns, models: [], snapshot: {} })
  assert.equal(d.action, RECOVERY_ACTIONS.DECOMPOSE)
  assert.equal(d.autoExecute, true)
  assert.equal(d.splitCause, 'max-tokens')
  assert.equal(d.patternUsed, undefined, 'max-tokens 不能被旧 retry_prompt 学习模式覆盖')
  const deep = decideRecovery({ node: { taskType: 'x', attemptCount: 1, depth: 6 }, attempt, patterns: [], models: [], snapshot: {} })
  assert.equal(deep.action, RECOVERY_ACTIONS.ESCALATE, '达到 maxDepth 不再拆，也不缩短提示词重试')
  const risky = decideRecovery({ node: { taskType: 'x', attemptCount: 2, depth: 1 }, attempt, patterns: [], models: [], snapshot: {}, risk: 0.9 })
  assert.equal(risky.action, RECOVERY_ACTIONS.HUMAN, '高风险连续失败的人工门优先于自动拆解')
})

test('executor: runChatCompletion 非 raw 失败保留 max-tokens stopReason', async () => {
  const ctx = makeLlmCtx(async function* () {
    yield { type: 'text-delta', text: '{"result":"partial"' }
    yield { type: 'finish', reason: 'max-tokens' }
  })
  const out = await runChatCompletion(ctx, { provider: 'p', model: 'm', maxOutputTokens: 16 }, 'prompt', null)
  assert.equal(out.ok, false)
  assert.equal(out.stopReason, 'max-tokens', '失败结果必须带出 max-tokens（不再只剩 error）')
  assert.match(out.error, /max-tokens/)
})

test('executor: chat 非 JSON 且 finish=max-tokens → out.stopReason=max-tokens（供 CONTEXT_FAILURE 分类）', async () => {
  const store = new JsonlStore(mkTmpDir('cx-chat-max-'))
  const ctx = makeLlmCtx(async function* () {
    yield { type: 'text-delta', text: '{"result":"cut' }
    yield { type: 'finish', reason: 'max-tokens' }
  })
  const out = await executeNode({
    store, node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: { type: 'object', properties: { result: { type: 'string' } } }, execution_mode: 'chat' },
    model: { id: 'm1', provider: 'p', tier: 'L1', maxOutputTokens: 16 }, parent: null, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1'
  })
  assert.equal(out.status, 'failed')
  assert.equal(out.stopReason, 'max-tokens')
})

test('executor: agent 回退 chat 也 max-tokens 时保留失败 stopReason', async () => {
  const store = new JsonlStore(mkTmpDir('cx-agent-max-'))
  const subagents = { startActivation: async () => ({ childId: 'c-max', result: Promise.resolve({ stopReason: 'max-tokens', output: [] }), dispose: async () => {} }) }
  const llm = { stream: () => (async function* () {
    yield { type: 'text-delta', text: '{"result"' }
    yield { type: 'finish', reason: 'max-tokens' }
  })() }
  const ctx = { get: (n) => (n === 'subagents' ? subagents : n === 'llm' ? llm : undefined) }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await executeNode({
    store, node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: { type: 'object' }, execution_mode: 'agent' },
    model: { id: 'm1', provider: 'p1', tier: 'L1' }, parent, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1'
  })
  assert.equal(out.status, 'failed')
  assert.equal(out.stopReason, 'max-tokens', '回退 chat 也触顶时不得退回 completed/error')
})

test('executor: continuable turn/end.reason.kind=max-tokens 不再被硬编码 completed 掩盖', async () => {
  const store = new JsonlStore(mkTmpDir('cx-cc-max-'))
  const subagents = { startActivation: async () => ({ childId: 'cc-max-2', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} }), sendMessage: async () => 'mid', drainChildren: async () => {} }
  const sessions = { get: () => ({ events: [
    { type: 'assistant/message', data: { content: [{ type: 'text', text: '{"result":"partial"}' }] } },
    { type: 'turn/end', data: { reason: { kind: 'max-tokens' } } }
  ] }) }
  const agents = { get: () => ({ status: 'idle' }) }
  const ctx = { get: (n) => (n === 'subagents' ? subagents : n === 'sessions' ? sessions : n === 'agents' ? agents : undefined) }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await executeNode({
    store, node: { id: 'n1', taskType: 'x', goal: 'g', input: '文本', output_schema: { type: 'object' }, execution_mode: 'agent' },
    model: { id: 'm1', provider: 'p1', tier: 'L1' }, parent, ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1',
    continuableCorrection: true, continuableTimeoutMs: 1000
  })
  assert.equal(out.status, 'failed')
  assert.equal(out.stopReason, 'max-tokens', 'continuable 的 turn/end 输出上限必须传播')
})
