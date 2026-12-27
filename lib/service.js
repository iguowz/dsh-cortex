/**
 * CortexService：引擎门面。持有存储、模型注册表、路由配置，
 * 向工具/命令层提供高层操作（start/decompose/execute/review/recover/policy/report）。
 * @module dsh-cortex/service
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks' // pipeline 取消信号上下文（并发回调隔离）
import yaml from 'js-yaml'
import { JsonlStore, newId } from './engine/store.js'
import { buildFingerprint, fingerprintSimilarity, classifyReuse, REUSE_DIRECT, REUSE_LIGHT_CHECK, templateScoreOf, policyFamilies as familyAgg } from './engine/fingerprint.js'
import { routeNodes, driftOf, predictQuality, ROUTING_MODES, textTermsOf, coverageOfTerms } from './engine/router.js'
// 全局准入队列（阶段三"队列式规模化并行"）：跨任务公平轮转的并发准入（纯状态机，零 IO）
import { createAdmissionQueue } from './engine/queue.js'
// 专用审查协议与提示模板（阶段三）：内置协议/模板 + protocols.jsonl 运行期覆盖（纯函数）
import {
  protocolForProbe, protocolsAll, checklistForNode, missingEvidenceForNode, templateFor, upsertTemplate,
  templateLibrary, protocolView as protocolViewOf, validateProtocolTable, declaredKeysOf
} from './engine/protocols.js'
// 自优化闭环（阶段三）：观测 → 有界调参提案 → 护栏应用（纯规则，零模型调用）
import { proposeTunings, applyTunings, tuneLedgerRow, selfTuneReport } from './engine/self-tune.js'
import { scoreQuality, agreement, classifyAgreement, selfCheckQuality, asQualityScore, normalizeDimScores, agreeWithExpected, fuseCorrectness, accumulateDimProfile, gate0Check, QUALITY_DIMS } from './engine/quality.js'
import { assessGranularity, A_CTX_OVERHEAD } from './engine/granularity.js'
import { decideRecovery, learnFromFailure, FAILURE_TYPES, RECOVERY_ACTIONS, DEFAULT_RECOVERY_LIMITS } from './engine/recovery.js'
import { executeNode, cacheResult, cacheKey, computeCost, runChatCompletion, parseJsonText, modelAcceptsImage, detectMedia, executorAllowList } from './engine/executor.js'
import { runSpawn, releaseContinuable } from './engine/subagent-bridge.js'
// DSH 0.2.2-rc.5 适配：Session.events 已移除、TokenUsage/tokenMeter 字段变化——统一经兼容层归一（两代宿主同路径）
import { sessionEventsOf, usageFromMeasurement, tokenUsageProjectionOf, toolNamesOf, tokenUsageStateOf } from './engine/dsh-compat.js'
import { taskKpi, globalKpi, ROLES, A_TOOL_KINDS } from './engine/kpi.js'
import { createBudget, spend, checkStop, isDegraded, remaining, availableOf, transfer, reclaim, highCostLocked, DEFAULT_S_TIER_QUOTA, sTierUsageOf, sTierCheck, isSTier } from './engine/budget.js'
import { suggestWeights, WEIGHT_KEYS, MIN_SAMPLES } from './engine/weight-learn.js'
import { calibrationSamplesOf, buildCalibrationSection, CALIBRATION_KINDS } from './engine/calibration.js'
import { budgetAdviceOf } from './engine/kpi.js'
import { resetStateDir } from './engine/state-reset.js'
// L0 确定性计算引擎——统计/计数由引擎算，模型只做提取（V8.0 §5.1 L0 档）
import { computeStats, statisticsNode, mergeRecords, recordsAgree, inferComputeSpec, schemaKeyToOp, normalizeComputeInput, wordsFromRecords, statKeyNorm, statsKeyFor, engineOpsOf } from './engine/compute.js'
import { isPeakNow as peakIsPeakNow, peakScaleOf } from './engine/peak.js'
// L0 能力库——AI 生成的确定性工具函数，运行时积累/先查后建/版本演进
import { compileL0, runL0, validateL0Candidate, matchL0, slugOf, l0Summary, jsonSafe, termsOf, unwrapFence, L0_DISABLE_AFTER_FAILURES } from './engine/l0.js'
// 部门探针与治理（需求 4.15）：探针（部门）注册表/归属/授权档/责任矩阵 + 治理裁决/仲裁/哈希链账本
import {
  probeCatalog as probeCatalogOf, probeById, probeForTask, probeForNode, probePolicyOf, resolveToolAllow,
  authorityLabel, authorityRank, clampAuthority, authorityCeilingOf, DEFAULT_AUTHORITY,
  responsibilityMatrix, assertSingleAccountable, responsibilityCoverage, probeHealthOf,
  outcomeSignalsOf, arfOf, nextAuthority, normalizeProbe, probeBudgetLimitOf,
  // 任务级组织模式推断（organization_mode:'auto'）：只在命中可否决探针或高风险时才开部门模式
  inferOrganizationMode
} from './engine/probe.js'
import {
  VERDICTS, SEVERITY, GENESIS_HASH, REASON_CODES, vetoCheck, arbitrate, hashChained, verifyChain,
  downstreamOf, scopeGateOf, priorityOrderOf, probeRankingOf, roiOf, criticalOpGate, mergeAdversarial, arbitrateConflicts
} from './engine/governance.js'
// 事件总线与意图广播（阶段二 §4.15.7）：事件 → 订阅探针 → 待办意图（纯函数派生，零模型调用）
import {
  EVENT_KINDS, normalizeEvent, subscribersOf, intentFrom, dedupeIntents, sortIntents, intentView,
  subscriptionMatrix, subscriptionOf, actionOf, actionLabelOf
} from './engine/bus.js'
// 人工介入需求（跨模式）：引擎判定"必须由人回答"的问题 → 记录 + 唤起对话（纯函数派生，零模型调用）
import {
  INTERACTION_KINDS, INTERACTION_STATUS, DEFAULT_INTERACTION_WINDOW_MS,
  interactionOf, dedupeInteraction, interactionView, interactionStats, interactionPrompt,
  interactionLabelOf, sortInteractions
} from './engine/interaction.js'
import { BUNDLED_SKILL_NAMES } from './skills.js'

/** 默认执行器输出上限（tokens）：约束子智能体输出规模，防止思考/工具循环导致成本失控。 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 2048

/** 偏好内容覆盖阈值：偏好内容覆盖任务场景的比例 ≥ 该值时采用偏好模型。 */
export const PREFERENCE_REASON_COVERAGE = 0.5

/**
 * 统计提取契约（统计节点 = 提取（模型）+ 计算（引擎））。
 * 模型只输出 records（确定性合并/统计由引擎完成）——与节点自身 output_schema 无关；
 * 节点 output_schema 若声明统计键（count/sum/avg/...）则引擎按键名映射产出（未映射键不编造）。
 */
export const EXTRACT_CONTRACT = Object.freeze({
  type: 'object',
  properties: { records: { type: 'array', items: {} } }, // 字符串或对象都允许（词元/实体均可作记录）
  required: ['records'],
  additionalProperties: false
})

/** 执行反馈画像最小样本数：真实任务执行样本 ≥ 该值时，路由以执行成功率替代静态成功率。 */
export const EXEC_PROFILE_MIN_SAMPLES = 3

/**
 * 递归查找对象/数组中第一个含 `function run(` 的字符串（L0 生成器包装键名不可枚举时的兜底；
 * 深度 ≤4、广度按源文本量级、确定性——取首个命中）。
 * @returns {string|null}
 */
export function findRunFn(value, depth = 0) {
  if (depth > 4) return null
  if (typeof value === 'string') return /function\s+run\s*\(/.test(value) ? value : null
  if (Array.isArray(value)) for (const v of value) { const r = findRunFn(v, depth + 1); if (r) return r }
  if (value && typeof value === 'object') for (const k of Object.keys(value)) { const r = findRunFn(value[k], depth + 1); if (r) return r }
  return null
}

/**
 * 偏好内容词元化（**单一实现位于 `engine/router.js`**，此处转出保持既有导入方兼容）：
 * 拉丁词/数字（≥2 字符）+ 中文连续段的二元组（单字孤立用单字）。
 */
export function prefReasonTerms(text) {
  return textTermsOf(text)
}

/**
 * 偏好内容对任务场景的覆盖度（0..1）：偏好内容词元命中场景文本的比例（recall），
 * 即“该任务特性是否被偏好内容描述”；命中率 ≥ PREFERENCE_REASON_COVERAGE 才采用偏好。
 * 纯代码近似（中文 2-gram 短句覆盖）——复用 DSH 现有能力约束，不引入 embedding 服务。
 */
export function prefReasonCoverage(reason, contextText) {
  const terms = prefReasonTerms(reason)
  if (terms.size === 0) return 1 // 无词元（空/纯符号）→ 视为未限定（旧行为）
  return coverageOfTerms(terms, contextText)
}

/** 偏好文案与本节点场景相关的**最少命中词元数**：短文案/口语描述（如"图像分析与图片描述"）
 *  对长词元串算覆盖率必然偏低，仅按覆盖率会误判"不相关" → 允许以绝对命中数兜底。 */
export const PREF_REASON_MIN_HITS = 2

/**
 * 偏好文案是否适用于本节点：覆盖率 ≥ PREFERENCE_REASON_COVERAGE（长文案精确描述）**或**
 * 命中词元数 ≥ PREF_REASON_MIN_HITS（短文案/口语描述，绝对相关证据充分）。
 * @returns {{ok:boolean, coverage:number, hits:number}}
 */
export function prefReasonMatch(reason, contextText) {
  const terms = prefReasonTerms(reason)
  if (terms.size === 0) return { ok: true, coverage: 1, hits: 0 } // 未填内容 → 视为未限定
  const ctxTerms = prefReasonTerms(String(contextText ?? ''))
  let hits = 0
  for (const t of terms) if (ctxTerms.has(t)) hits++
  const coverage = round4(hits / terms.size)
  return { ok: coverage >= PREFERENCE_REASON_COVERAGE || hits >= PREF_REASON_MIN_HITS, coverage, hits }
}

/**
 * 质量敏感评级（/V3）：该节点依赖的模型能力对质量的影响级别——
 * S=高难/纠偏（复杂规划、仲裁、终审、纠偏：需强推理，由 strongestOf 专属承担）；
 * M=弱能力可投票（常规规划、数值/统计、关键评测、视觉细节：能力较差的子 agent 多次执行投票汇总）；
 * L=常规执行（弱/中模型即可）；E=无模型（引擎纯函数）。
 */
export function qualitySensitiveOf(node) {
  // E=无模型（引擎纯函数）：compute 节点/引擎确定性计算——不消耗模型、结果确定
  if (node?.type === 'compute' || node?.quality_source === 'engine') return 'E'
  const src = [
    String(node?.taskType ?? ''), ...(Array.isArray(node?.capabilities) ? node.capabilities : []),
    String(node?.goal ?? ''),
    typeof node?.input === 'string' ? node.input : JSON.stringify(node?.input ?? '')
  ].join(' ').toLowerCase()
  const has = (re) => re.test(src)
  // S：需强推理/仲裁/终审/纠偏（能力独占：通常仅 L3 声明）
  if (has(/complex_reasoning|conflict_arbitration|final_review|仲裁|终审|纠偏|冲突/)) return 'S'
  if (Number(node?.risk ?? 0) >= 0.8) return 'S'
  // M：关键评测、视觉细节、常规规划（弱模型多次执行→投票汇总）——与输出契约无关，一律需要一致性投票
  if (has(/image_analysis|vision|图片|图像|视觉|evaluation|评测|评价|评估|planning|规划|拆分|split/)) return 'M'
  // M：数值/统计——**仅当该节点确实走引擎统计通道**（统计判定 + 契约可由引擎满足）才多轮投票。
  // 投票的价值在"提取记录多数决稳定"，而泛词命中（如"基于统计结果撰写结论"的叙述节点，契约是 conclusion
  // 文本）会白跑 N 轮同一模型：实测 3 × $0.000452、共识无增益，还把成本记成 3 倍。契约不兼容 → 常规执行通道。
  if (statisticsNode(node) && statsSchemaCompatible(node)) return 'M'
  return 'L'
}

export function highImpactNode(node, task) {
  // 高影响节点（红队复核对象）：S/M 敏感档，或任务**显式**高风险/高质量目标；引擎确定性节点（E）不算。
  // 阈值避开引擎默认（startTask 回退 risk=0.5/quality=0.9）——若用 ≥0.5/≥0.9 解读，默认任务即“恒高影响”，
  // 红队将对每个被接受节点无条件花钱（成本失控）。故任务维度用更高阈值（risk≥0.8 / quality≥0.95）确认“用户明确”高价值；
  // 敏感档 S/M 仍是主要信号（凡需强推理/仲裁/关键评测的节点，错判代价高 → 值得二次对抗复核）。
  if (!node) return false
  if (node?.type === 'compute' || node?.quality_source === 'engine') return false
  const sens = qualitySensitiveOf(node)
  if (sens === 'S' || sens === 'M') return true
  if (Number(task?.profile?.risk ?? 0) >= 0.8) return true
  if (Number(task?.profile?.quality_requirement ?? 0) >= 0.95) return true
  return false
}

/**
 * 角色评分（/V3）：模型对某敏感节点的适合度（0..1）——按环节能力对画像打分：
 * 数值/统计/评测 → summarization|evaluation 画像（measured 质量优先，无则 defaultQuality）× exec 成功率；
 * 视觉 → 声明 image_analysis 或具 image 模态（能力独占，非画像分）；常规 → general 画像。
 * 纯函数（models 为入参，便于测试）。
 */
export function roleScore(model, level, node) {
  if (!model || model.status !== 'active') return 0
  const cap = String(node?.taskType ?? node?.goal ?? '').toLowerCase()
  const visual = /image|vision|图片|图像|视觉/.test(cap)
  if (visual) {
    // 视觉能力独占：声明 image_analysis 或 provider 声明 image 模态（无法查模态时以能力标签近似）
    return (model.capabilities ?? []).includes('image_analysis') ? 1 : 0
  }
  const stat = /统计|计数|比例|percentage|count|evaluation|评测|评估|评价/.test(cap)
  const key = stat ? (model.capabilities ?? []).includes('evaluation') ? 'evaluation' : 'summarization' : 'general'
  const q = (model.profiles ?? {})[key] ?? model.defaultQuality ?? 0.6
  // /V3：敏感档表现优先（bySensitivity[level] 实测成功率），无样本回退整体 exec/静态
  const seg = model.exec?.bySensitivity?.[level]
  const exec = seg?.attempts
    ? seg.complete / seg.attempts
    : (model.exec?.attempts ? model.exec.complete / model.exec.attempts : (model.successRate ?? 0.95))
  return Math.round(q * exec * 10000) / 10000
}

/** 最强可得模型排序（/V3）：tier 降序 → defaultQuality → measured 质量（profiles 实测优先）→ exec 成功率。 */
export function rankModelsByStrength(models) {
  const tierRank = { L3: 3, L2: 2, L1: 1, L0: 0 }
  const strength = (m) => {
    const tiers = tierRank[m.tier] ?? 0
    const measured = m.measured && Array.isArray(m.measured)
      ? Math.max(0, ...m.measured.filter((k) => k !== '__exec__').map((k) => m.profiles?.[k] ?? 0))
      : 0
    const q = measured > 0 ? measured : (m.defaultQuality ?? 0.6)
    const exec = m.exec?.attempts ? m.exec.complete / m.exec.attempts : (m.successRate ?? 0.95)
    return { tiers, q, exec }
  }
  return [...models].sort((a, b) => {
    const sa = strength(a)
    const sb = strength(b)
    return sb.tiers - sa.tiers || sb.q - sa.q || sb.exec - sa.exec || String(a.id).localeCompare(String(b.id))
  })
}

/**
 * 大文本分片（单步大文件 → 拆分多个子 agent 并行处理 → 聚合节点合并）：
 * by='chars' 按字符均分；by='lines' 按行均分（不足 n 行时逐行成片，剩余并入最后片）。
 * @returns {{parts: string[], chunkSize: number, full: number}}
 */
export function splitTextBy(text, count, by = 'chars') {
  const s = String(text ?? '')
  const n = Math.max(1, Math.min(Number(count) || 3, 8))
  if (n === 1 || s.length === 0) return { parts: [s], chunkSize: s.length, full: s.length }
  if (by === 'lines') {
    const lines = s.split(/\r?\n/)
    const per = Math.ceil(lines.length / n)
    const parts = []
    for (let i = 0; i < n; i++) {
      const slice = lines.slice(i * per, (i + 1) * per)
      if (slice.length === 0) continue
      parts.push(slice.join('\n'))
    }
    return { parts, chunkSize: per, full: lines.length }
  }
  // chars：等长字符切（不折半字符）；过滤空段（短文本时后面几段可能为空——不产生空分片任务）
  const size = Math.ceil(s.length / n)
  const parts = []
  for (let i = 0; i < n; i++) {
    const piece = s.slice(i * size, (i + 1) * size)
    if (piece.length > 0) parts.push(piece)
  }
  return { parts, chunkSize: size, full: s.length }
}

/** 路由匹配用节点场景文本（goal + taskType + 能力 + 输入摘要，长度受控）。 */
function prefNodeContext(node) {
  const inputText = typeof node.input === 'string' ? node.input.slice(0, 200) : typeof node.input === 'object' && node.input ? JSON.stringify(node.input).slice(0, 200) : ''
  return [node.goal, node.taskType, ...(node.capabilities ?? []), inputText].filter((x) => typeof x === 'string' && x !== '').join(' ')
}

/**
 * 内置默认评测用例集（各能力代表性用例，覆盖 13 个注册表能力）：
 * 与用户页面用例合并（同 capability+task_type 用户优先）供 cortex_evaluate / 页面"一键评测"使用。
 */
export const DEFAULT_EVAL_CASES = Object.freeze([
  { id: 'dc-class', task_type: 'classification', capability: ['classification'], goal: '文本分类：判断情感极性', input: '这家餐厅的菜非常好吃，服务也很周到！', expected: { sentiment: 'positive' } },
  { id: 'dc-extract', task_type: 'structured_extraction', capability: ['structured_extraction'], goal: '从文本提取结构化信息', input: '张三，电话13812345678，邮箱zhangsan@example.com', expected: { name: '张三', phone: '13812345678', email: 'zhangsan@example.com' } },
  { id: 'dc-rewrite', task_type: 'rewrite', capability: ['rewrite'], goal: '改写句子使其更正式', input: '这个方案挺不错的，我觉得能行。', expected: { result: '该方案具有可行性。' } },
  { id: 'dc-summarize', task_type: 'summarization', capability: ['summarization'], goal: '总结文本要点', input: 'DeepSeek 发布了新模型，在多语言推理、代码生成和数学能力上有显著提升，同时保持了低成本推理优势。', expected: { key: '发布新模型', detail: '能力提升' } },
  { id: 'dc-doc', task_type: 'document_analysis', capability: ['document_analysis'], goal: '从文档中提取关键信息', input: '合同约定：甲方应于 2026-01-01 前支付首期款项 100 万元。', expected: { payer: '甲方', due: '2026-01-01', amount: '100万元' } },
  { id: 'dc-plan', task_type: 'planning', capability: ['planning'], goal: '为"学习一门新语言"制定三步计划', input: '目标：3 个月内掌握日语日常会话', expected: { plan: ['...'] } },
  { id: 'dc-general', task_type: 'general', capability: ['general'], goal: '输出结构化结果：{"ok": true, "scene": "smoke"}（仅验证执行链路）', input: 'smoke test', expected: { ok: true, scene: 'smoke' } }
])

/**
 * 内置能力目录（注册表能力并集 + 评测默认）：
 * 页面/对话可**追加**细分/领域能力（只增不改不删——历史任务/画像引用不可破坏）：
 * 自定义能力持久化在 stateDir/custom_capabilities.json，与内置目录合成 capabilityCatalog。
 */
export const BUILTIN_CAPABILITIES = Object.freeze([
  'classification', 'structured_extraction', 'rewrite', 'summarization', 'evaluation', 'general',
  'extraction', 'document_analysis', 'image_analysis', 'audio_video_analysis',
  'planning', 'complex_reasoning', 'conflict_arbitration', 'final_review', 'synthesis', 'all'
])

/** 引擎默认模型注册表（$ 单价 / 1K tokens；可被 config/models.yaml 覆写）。 */
export const DEFAULT_MODELS = Object.freeze([
  {
    id: 'deepseek-v4-flash', provider: 'deepseek-official', tier: 'L1', status: 'active',
    capabilities: ['classification', 'structured_extraction', 'rewrite', 'summarization', 'evaluation', 'general'],
    // 官方定价折算（2026-08-22：¥1.5/M 未命中、¥0.05/M 缓存命中、¥4.5/M 输出；÷折算汇率 6.74）
    price: { inputPer1k: 0.0002226, outputPer1k: 0.0006677, cachedPer1k: 0.0000074 },
    latencyP95Ms: 2500, successRate: 0.995, failureRate: 0.005, defaultQuality: 0.75,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    profiles: {
      structured_extraction: 0.86, classification: 0.92, rewrite: 0.88, summarization: 0.84,
      evaluation: 0.78, general: 0.75
    }
  },
  {
    id: 'deepseek-v4-flash-vision-exp', provider: 'deepseek-official', tier: 'L2', status: 'active',
    capabilities: ['extraction', 'structured_extraction', 'classification', 'document_analysis', 'image_analysis', 'general'],
    price: { inputPer1k: 0.0002226, outputPer1k: 0.0006677, cachedPer1k: 0.0000074 },
    latencyP95Ms: 4000, successRate: 0.99, failureRate: 0.01, defaultQuality: 0.8,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    profiles: {
      document_analysis: 0.87, extraction: 0.86, structured_extraction: 0.87, classification: 0.9, general: 0.8
    }
  },
  {
    id: 'deepseek-v4-pro', provider: 'deepseek-official', tier: 'L3', status: 'active',
    capabilities: ['planning', 'complex_reasoning', 'conflict_arbitration', 'final_review', 'synthesis', 'general'],
    price: { inputPer1k: 0.0006677, outputPer1k: 0.002003, cachedPer1k: 0.0000223 },
    latencyP95Ms: 9000, successRate: 0.985, failureRate: 0.015, defaultQuality: 0.92,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    profiles: {
      planning: 0.93, complex_reasoning: 0.94, conflict_arbitration: 0.95, final_review: 0.91,
      synthesis: 0.92, general: 0.92
    }
  }
])

/** 默认预置模型（工具/规则驱动，无模型调用）。**仅作 L0 展示/工具语义标识**——
 *  不得作为路由或执行的前置回退（历史 bug：以它占位会发起真实 LLM 调用并留下 'tool' 幽灵 attempt）。 */
export const L0_ENTRY = Object.freeze({ id: 'tool', provider: 'local', tier: 'L0', status: 'active', capabilities: ['all'], price: { inputPer1k: 0, outputPer1k: 0 }, latencyP95Ms: 0, successRate: 1, failureRate: 0, defaultQuality: 1 })

/**
 * 统计节点的 schema 兼容性（修复误路由 → 引擎必然失败）。
 * 统计判定只看 goal/taskType/input 关键词，`统计|占比|count|total|aggregate` 等泛词会让普通语义任务
 * （如"核对 summary 统计口径"的代码审查）落进引擎路径；而引擎要求 output_schema 每个键都能映射到
 * 确定性 op（`additionalProperties:false` 时未映射键直接判失败 → 节点必挂）。
 * 此处按同一口径预判：存在未映射键 → 该节点不是统计任务，交回执行器通道。
 * 无 schema / 允许额外键 / 空 properties → 引擎统计外壳可满足，视为兼容。
 * @param {object} node 任务节点
 * @returns {boolean}
 */
export function statsSchemaCompatible(node) {
  let s = node?.output_schema ?? null
  for (let i = 0; i < 2 && typeof s === 'string'; i++) { try { s = JSON.parse(s) } catch { break } }
  if (!s || typeof s !== 'object') return true
  if (s.additionalProperties !== false) return true
  const props = Object.keys(s.properties ?? {})
  if (props.length === 0) return true
  // 契约键可满足性两口径（与 engineStatsValue 的解析顺序一一对应，避免"判定兼容但执行必挂"）：
  // ① 键名即引擎 op 名（group_by/top/count_distinct/term_frequency…）→ 该 op 必须**在本节点规格里**
  //    （显式 compute_spec 或 goal 推断）才会被计算——未声明则引擎不产出该键，属不兼容；
  // ② 别名键（total→sum / ranking→term_frequency / share→percentage…）→ 引擎可按别名重算，兼容。
  const declared = engineOpsOf(node)
  return props.every((k) => k === 'records' || declared.has(statKeyNorm(k)) || !!schemaKeyToOp(k))
}

/** 默认路由/边界配置。 */
/** 动态能力自注册阈值（评测/生产 7 维画像达阈值即视为模型能力；防噪——少数样本不注册）。 */
export const DYNAMIC_CAP_MIN_SAMPLES = 3
export const DYNAMIC_CAP_MIN_MEAN = 0.6

/** A（宿主主模型）调用 kind → 预算池映射（监督调用语义入池；未映射 kind=tool/conversation 不入池）。
 * 计划类：start/策略匹配/拆解/重规划/策略沉淀；质量类：review/纠偏/评测；应急类：recover/escalate。 */
export const A_KIND_POOL = Object.freeze({
  start: 'plan', strategy_match: 'plan', decompose: 'plan', replan: 'plan', policy: 'plan',
  review: 'quality', fix: 'quality', evaluate: 'quality',
  recover: 'emergency', escalate: 'emergency',
  // 部门探针与治理（需求 4.15）：归属/策略调整属规划类；治理裁决（否决/仲裁/授权变更/审批）属质量类
  probe: 'plan', governance: 'quality',
  // 偏好文案解析/选型仲裁（低成本解析 + 主模型选型）：属规划类（选型即规划决策）
  'preference-parse': 'plan', 'preference-pick': 'plan'
})

export const DEFAULT_CONFIG = Object.freeze({
  maxDepth: 6,
  maxTotalNodes: 50,
  maxChildrenPerNode: 10,
  maxReplan: 3,
  maxRetryPerNode: 2,
  maxUpgrade: 2,
  // 软缺陷纠偏上限（#2）：子代理有能力完成任务但结果不足时的最多委派次数；
  // 硬失败（无能力/异常）仍走现有 retry/switch/upgrade/decompose 类型恢复，不受本上限约束
  maxSoftDelegations: 3,
  // 会话级上下文保持（DSH continuable，可选）：软缺陷纠偏循环用 continuable 子代理跨轮保留产出+纠偏；默认关（失败必回退一次性 spawn）
  continuableCorrection: false,
  // continuable 子代理单轮输出等待超时（毫秒）
  continuableTimeoutMs: 120000,
  // 执行器子代理的宿主 preset（DSH 0.2.x+）：子代理工具面由 preset 决定，接缝不再接受 toolFilter。
  // 默认用随包 cordis.patch.yml 提供的只读预设 cortex-readonly（read/read_image/glob/grep/web/skill，无
  // write/edit/shell/subagent）——继承父会话 composition 会让执行器拿到父会话的写盘/命令工具，
  // 提示词白名单不是安全边界。需要继承父会话/自定义隔离时在 profile 覆盖本键（null=继承，字符串=preset id）。
  executorAgentPreset: 'cortex-readonly',
  // 红队复核（Gate 3.5，情报 adversarial）：对被接受的高影响节点（S/M 敏感或任务显式高风险/高质量）做对抗性质证；
  // 命中实质缺陷 → 降级 retry 交软纠偏循环；单节点次数上限防成本失控；不写回质量画像（复核是主观对抗意见）
  redTeamVerify: true,
  redTeamModel: null, // 红队模型（推荐配非评审独立模型以获得真正对抗独立性；null=用最强模型）
  redTeamMaxPerNode: 2,
  redTeamMinChallenges: 2,
  mqcThreshold: 0.1,
  cacheL2Threshold: 0.88, // L2 语义（近重复）缓存阈值：≤0 关闭；0..1 高度近重复才回放
  cacheTtlMs: 0, // 缓存新鲜度（毫秒）：0=不限（版本键已承担新鲜语义）
  disciplineActivityWindowMs: 15 * 60 * 1000, // 编排纪律抑制窗口：会话内任务 15 分钟无活动即恢复提示拆解
  mediaPolicy: 'auto', // 媒体输入策略：auto（媒体→agent+契约+降级承诺）| reject（明确拒绝）| pass_through（放行 MCP 处理）
  // executorExtraTools: ['web_search', 'web_fetch'] // 执行器只读扩展（缺省如上；显式数组=精确集合）
  driftPenaltyWeight: 1, // 质量漂移对路由评分的惩罚吸收系数（delta<0 时 quality×(1+delta×w)）
  routingMode: 'balanced',
  // 兜底执行模型（子模型不可用时的最后一道）：默认**不启用**（控制台「模型」页/CLI 可开）。
  // 启用后：能力匹配零候选或选定模型不可用 → 用兜底模型执行（id = config.defaultExecutorModel，缺省=主模型）；
  // 未启用：同样场景**直接报错**（绝不静默降级到能力不匹配的模型）。
  executorFallback: false,
  // 偏好文案解析模型（低成本；缺省 active 评估器 → 最便宜 active L1）：把用户录入的偏好文案解析成能力标签并缓存
  preferenceParseModel: null,
  // 偏好选型仲裁（缺省开）：词元近似"未选到/有多个"时由**主模型**按文案+候选能力选定（结果缓存，失败回退词元结果）
  preferenceArbitration: true,
  // 全局并发准入（阶段三"队列式规模化并行"）：跨任务在飞子智能体上限（缺省 8）。
  // 多任务并行时 N×maxParallel 会打爆会话/子模型资源 —— 全局名额 + 单任务名额（maxParallel）双上限，
  // 放号按任务轮转（大任务不饿死小任务）；≤0 视为不限（退回既有"每调用一个池"的行为）。
  globalParallelism: 8,
  // （V3）：最强模型回退链——配置的 strongestModel 须 active 才采用；
  // 未配置/不可用 → 派生（tier→defaultQuality→measured→exec 成功率 排序第一，即当前最强可得）；
  // 随画像（评测/exec）动态变化，S 档（复杂规划/仲裁/终审/纠偏）角色永不空转
  strongestModel: null,
  // 自动 qualityFirst：任务画像 quality_requirement≥0.9 ∥ complexity≥0.8 ∥ risk≥0.8 → 自动 qualityFirst（A 无需手工）
  qualityFirstAuto: true,
  // 敏感档（M：规划/数值/关键评测/视觉）自动多轮投票（同节点 repeat_vote 轮次；≤1 关闭）
  sensibleVotes: 3,
  // L0 缺失且节点声明 l0 时自动 AI 生成（先查后建；验证通过才入库执行）
  l0AutoGenerate: true,
  // S 档配额硬控制（V8.0 §8.2）——maxCallsPerNode/maxCostPerTask/maxCostRatio；超限时最强委托回退/跳过/报错
  sTierQuota: DEFAULT_S_TIER_QUOTA,
  // 模板降级阈值（§10.2）——连续 N 次失败 → 模板 degraded（匹配跳过；0=关闭自动降级）
  policyDegradeAfterFailures: 2,
  // Gate2 抽查自动化——sensitivity：M/S 敏感节点（质量目标≥gate2AutoMinQuality）自动触发轻量评估（质量池行动化）；all：全部完整节点；none：关闭
  gate2Auto: 'sensitivity',
  gate2AutoMinQuality: 0.85,
  // 纠偏子 Agent（/V3）：recover 升级/复杂失败时自动生成纠偏建议并应用（默认 false——仅建议，A 决定）
  fixAgentAuto: false,
  // 蒸馏数据集（§4.13 学习链⑤）——L3（最强档）高质量输出入列（微调素材）；质量≥distillMinQuality；0=关闭
  distillMinQuality: 0.9,
  distillMaxRows: 500,
  budgetSplit: { plan: 0.1, exec: 0.7, quality: 0.1, emergency: 0.1 },
  // 预算池动态回收与再分配（需求文档 4.11 完整落地）——总开关 + 终态回收保留比例 + 启动注资比例
  budgetRebalance: true,
  budgetRebalanceKeep: 0.5,
  budgetGrantRatio: 0.2,
  // 漂移监控闭环：负面漂移超阈值 → 排队自动复评（24h 冷却节流；0 阈值=关闭）
  driftAutoReeval: true,
  driftReevalThreshold: 0.05,
  driftReevalCooldownMs: 24 * 3600 * 1000,
  // 路由权重学习链③：'suggest'=记录样本+生成建议（默认，不自动突变）；false=完全关闭样本记录
  routingLearn: 'suggest',
  // 官方峰谷计价（models.yaml 声明：工作日 9-12/14-18 高峰 ×2，周末谷价）；
  // enabled=true（缺省）时 A 与执行器/子模型统一按倍率计费——与历史 A 侧行为一致，仅补齐子模型侧；
  // 测试环境时钟无关：单体成本测试不经过本配置（computeCost 缺省 scale=1）
  peakPricing: { enabled: true, windows: [[9, 12], [14, 18]], multiplier: 2 },
  // 90% 高成本锁兜底阈值（_budgetSpend 按笔金额拦截 exec 支出；router 主闸已过滤 L2/L3——此处防绕过）
  highCostLockMinAmount: 0.0005,
  evaluatorModel: 'deepseek-v4-flash',
  promptVersion: 'v1',
  knowledgeVersion: 'v1',
  maxParallel: 4,
  // ── 部门探针与治理（需求 4.15）：默认**标准模式**（零行为变化）——开启"部门"后探针归属/策略/
  // 授权档/治理否决/优先级决策化才生效；全部键均为保守默认，可关可回退 ──
  organizationMode: 'standard', // standard | department
  probeDefault: 'engineering', // 管辖范围未命中时的兜底探针（研发）
  authorityGlobalCeiling: 'P4', // 授权档全局上限（P4=不额外收紧）
  authorityAutoElevate: true, // ARF 连续达标自动升级（违规降级不受此开关影响）
  authorityElevateStreak: 3, // 连续达标次数阈值
  authorityArfThreshold: 0.9, // ARF 达标线
  governanceVeto: true, // 治理裁决开关（部门模式生效）
  governanceLedger: true, // 治理账本（哈希链，可校验）
  governanceHumanRisk: 0.8, // 高风险人工确认阈值（≥ 该风险且可否决探针 → 须人工确认）
  arbitrationHumanGap: 2, // 仲裁优先级差达该值 → 人工确认
  // auto 组织模式（organization_mode:'auto'）：**难度驱动**——难任务走部门治理，其余走标准（零开销）。
  // 难度 = max(复杂度, 规模, 风险)（规模由 输入tokens/预期输出tokens/输入字符数 归一后取大）；
  // 领域相关的治理诉求（安全/合规/法务/审计）由主模型**显式声明** department——不把领域当成难度的替身。
  organizationAutoThreshold: 0.75, // 难度阈值（≥ 判为"难" → 部门模式）
  organizationAutoInputTokens: 40000, // 规模归一分母：输入 tokens
  organizationAutoOutputTokens: 8000, // 规模归一分母：预期输出 tokens
  organizationAutoInputChars: 80000, // 规模归一分母：输入字符数
  // ── 阶段二（§4.15.8）：对抗复核 / 关键操作审批 / 探针预算硬配额 / 事件意图 ──
  governanceAdversarial: 'sensitive', // 对抗模型治理复核：sensitive（高影响节点）| all | off
  criticalApproval: true, // 关键操作审批链（解除高风险任务的否决、授予 P4 一票否决档须人工审批）
  probeBudgetEnforce: true, // 探针预算硬配额（超限 → 该探针节点禁新 L2/L3）
  probeBudgetDefaultShare: 0.5, // 未声明 budgetShare 的探针，任务内预算上限 = 任务预算 × 该比例
  eventIntents: true, // 事件 → 意图派生（部门模式生效；关闭则只发事件不建待办）
  eventIntentWindowMs: 10 * 60 * 1000, // 同意图去重窗口（同探针同动作同节点）
  eventNotify: 'notify', // notify（入账/面板/日志）| inject（复用看门狗 inbox 通道唤起会话）| off
  // ── 人工介入（跨模式）：引擎判定"这件事必须有人回答"（关键操作待批/否决确认/仲裁升级/人工审核/
  // 预算用尽）时，除入账/面板外**在对话里唤起交互**（由主模型用提问工具问用户）。默认 inject——
  // 需求口径是"需要与用户交互时必须唤起"；代价是每批唤醒一次模型调用，故同批待办合并为一次注入、
  // 同一条介入在窗口内不重复提醒（见 requireInteraction / flushInteractions）。──
  interactionNotify: 'inject', // inject（唤起对话，缺省）| notify（仅入账/面板）| off
  interactionWindowMs: DEFAULT_INTERACTION_WINDOW_MS, // 同一条介入的重复提醒窗口
  interactionPromptMaxItems: 5, // 单次注入最多列出几条（其余只计数——防提示词超长）
  interactionDebounceMs: 150 // 合并窗口：同批产生的介入合并为一次注入（0=立即注入）
})

/**
 * DSH 用户目录（HOME）。抽出为共享函数（原为构造函数内联表达式）：
 * 控制台需要读同一份 settings.yaml（DSH「通用设置」文档）做语言跟随，
 * 两处必须**同源**解析，否则自定义 DSH_HOME 的部署会读错文件而静默回退默认语言。
 * @returns {string} DSH 用户目录绝对路径
 */
export function dshHomeDir() {
  return process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '.', '.dsh')
}

/** 插件版本（心跳/统计/控制台展示）——与 package.json 同步，避免 mounted.json 心跳/页面版本滞后误导排查。 */
export const CORTEX_VERSION = '0.5.0'

/**
 * 从评估/评判子代理结果取 7 维分数字典：DSH 0.4 起子代理只返回最终 `output`（ContentBlock[]），
 * `structured` 已从宿主契约移除；这里优先解析 output 的文本 JSON，同时兼容旧宿主/历史桩可能提供的
 * `structured`。否则 Gate2/评测只能静默返回 null 却已把调用成本记账（评估结果丢失、质量画像无源）。
 * @param {object|null} result runSpawn 的 result
 * @returns {object|null}
 */
export function subagentDimsOf(result) {
  // 分支①：旧宿主或测试桩仍可能返回 structured；保留优先读取，不破坏历史兼容
  if (result?.structured && typeof result.structured === 'object') return result.structured
  // 分支②：DSH 0.4 唯一契约——从最终 assistant 文本内容块解析 JSON
  const blocks = Array.isArray(result?.output) ? result.output : []
  const text = blocks
    .filter((b) => b && (b.type === 'text' || typeof b.text === 'string'))
    .map((b) => (typeof b.text === 'string' ? b.text : String(b.text ?? '')))
    .join('\n')
  const parsed = parseJsonText(text)
  return parsed && typeof parsed === 'object' ? parsed : null
}

export class CortexService {
  /**
   * @param {object} ctx Cordis Context（logger 可选）
   * @param {object} config 插件配置
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.stateDir = config.stateDir ?? path.join(dshHomeDir(), 'storages', 'cortex')
    this._pipelineALS = new AsyncLocalStorage() // pipeline 取消信号上下文（并发隔离）
    this.log = ctx?.logger ?? { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
    this.store = new JsonlStore(this.stateDir)
    // 静态注册表（内置 + models.yaml 覆盖，深拷贝防跨实例共享）与动态发现（DSH ctx.llm）双源合并；
    // 评测画像回写（profile_overrides.json）最后应用：内置 < models.yaml < 运行反馈（跨重启保留，闭环成立）
    this._baseModels = this.loadModels(config.modelsFile ?? defaultModelsPath())
    this.applyProfileOverrides(this.loadProfileOverrides())
    // 模型启停状态（页面模型管理）：跨重启保留，构造时恢复（status active/disabled）
    this.applyModelStates(this.loadModelStates())
    // 模型价格覆盖（用户运行时改价）：跨重启保留，构造时恢复（providerPrice > userPrice > price_default）
    this.applyPriceOverrides(this.loadPriceOverrides())
    // 模型偏好（CLI/页面设置 → 路由优先采用；跨重启恢复）
    this._preferredModel = this.loadModelPreference()
    // 兜底执行模型（配置 defaultExecutorModel = 兜底模型 id，缺省=主模型；**默认不启用**，控制台可开）
    this._executorFallback = this.loadExecutorFallback()
    // 全局准入队列（阶段三）：跨任务并发上限 + 单任务上限（单任务不得独占全局名额）
    this._queue = createAdmissionQueue({
      globalLimit: config.globalParallelism ?? DEFAULT_CONFIG.globalParallelism,
      perTaskLimit: config.maxParallel ?? DEFAULT_CONFIG.maxParallel
    })
    // 工作流控制面（阶段三）：暂停/恢复/终止/单节点隔离——状态持久化，abort 句柄仅存内存
    this._control = null // taskId → { status, at, by, reason, isolated:Set }（懒加载自 task_control.jsonl）
    this._controlSignals = new Map() // taskId → AbortController（终止任务时统一 abort）
    this._nodeSignals = new Map() // `${taskId}:${nodeId}` → Set<AbortController>（隔离单调用链）
    // L0 能力库（AI 生成的确定性工具函数，持久化跨重启积累）
    this._l0Capabilities = this.loadL0Capabilities()
    // 模型排除列表（用户指定首选模型后的去重）：静态注册与动态发现均生效
    this._excludeModels = new Set(Array.isArray(config.excludeModels) ? config.excludeModels : [])
    this.applyExcludeModels()
    this.applyRemovedModels() // 手动删除的模型条目：构造时过滤（跨重启不重现）
    this._discovered = []
    this._discoveredAt = null
    // 对账"连续缺失"计数（修复假阴性）：模型一次未出现在目录中不立即判不可用——
    // 设置切换/枚举瞬断会让目录短暂变窄，此前会立刻把仍在用的模型标成 inactive 且持久化。
    this._missingStreak = new Map()
    this._registryVersion = 0 // 模型注册表版本（同步/重置触发自增，供 UI 矩阵缓存失效）
    this.startedAt = Date.now()
    // 会话用量差分快照：_aUsageCache 供 recordAToolCall（工具调用明细逐次差分）；
    // _settleCache 供 settleSessionUsage（定时全对话结算，独立差分链）。
    // 两条链必须分离：共享同一快照时工具调用会把投影增量记入明细，settle 差分恒为 0，
    // 导致"未调用 Cortex 的对话"（conversation 记录）永远写不出。
    this._aUsageCache = {}
    this._settleCache = {}
    this._driftReevalInflight = false // 漂移自动复评单在途互斥（真实 LLM 调用防堆积）
  }

  /**
   * 会话用量结算（**全对话自动统计**，不依赖 Cortex 工具调用）：定时对宿主 live 会话读取
   * 用量，与**独立快照 _settleCache** 差分后记入 usage（role=A，kind='conversation'）——
   * 只要开始对话就持续统计，含未调用任何 cortex_* 工具的对话轮次；宿主重启后首轮结算补记累计用量。
   *
   * 计量来源（与 recordAToolCall 同优先级链，复用 DSH 现有服务）：
   * ① sessionProjections.stateOf('tokenUsage') —— 持久日志真实 provider 用量投影（含缓存拆分）
   * ② tokenMeter.measure(session) —— 会话 surface 重放计量（投影不可用时回退，避免漏记）
   *
   * 注意：差分链与 recordAToolCall 的 _aUsageCache 分离（见构造函数注释），否则工具调用明细
   * 吞掉投影增量，conversation 永远为 0 —— 顶部卡片/趋势图因此漏掉全部未调用 Cortex 的对话。
   * @returns {number} 本次结算的增量记录条数
   */
  settleSessionUsage() {
    const agents = this.ctx?.get?.('agents')
    const meter = this.ctx?.get?.('tokenMeter')
    if (!agents?.list) return 0
    let n = 0
    try {
      for (const agent of agents.list()) {
        const session = agent?.session
        if (!session) continue
        // 单会话异常不中止整轮结算（此前整循环一个 catch——一个坏会话静默丢其余全部统计）
        try {
          // ① 会话投影（真实 provider 用量；仅有记录时有效）——
          // （原有逻辑整体置于内层 try，异常留痕后 continue 下一会话）
        // ① 会话投影（真实 provider 用量；仅有记录时有效） ② tokenMeter 重放计量
        let cur = null
        // 0.3：状态已迁入 sessionData（readonlyView().getState）；兼容层在旧宿主回退 sessionProjections.stateOf
        const tu = tokenUsageStateOf(this.ctx, session)
        const tuTok = tu ? projectionTokensOf(tu) : null
        if (tuTok) {
          cur = { input: tuTok.input, output: tuTok.output, cached: tuTok.cached }
        } else if (meter?.measure) {
          // 分支：rc.5 的 baseline.usage 是 TokenUsage(inputTokens/outputTokens/cache*Tokens)——旧代码判 u.input
          // 恒 false（真实用量被丢，退化到 totalTokens 兜底、output 记 0）；兼容层归一后新旧形态统一
          cur = usageFromMeasurement(meter.measure(session))
        }
        if (!cur) continue
        // 独立差分链：仅相对"上次结算点"记增量（工具调用明细由 recordAToolCall 另链记账，互不吞噬）；
        // 内存锚点被重启/24h 驱逐清空 → 以持久化基线恢复差分（否则整段会话累计被重记=双计）
        let prev = this._settleCache?.[session.id]
        if (!prev) {
          const base = this._usageBaselineOf(session.id, (u) => u.kind === 'conversation')
          if (base) prev = base
        }
        const diff = prev ? diffOfUsage(prev, cur) : cur
        this._settleCache[session.id] = { ...cur, _at: Date.now() } // 时间戳供驱逐判定
        if ((diff.input ?? 0) + (diff.output ?? 0) <= 0) continue
        // 会话模型解析链——options.model 为创建快照常缺（DSH 会话模型在请求头 config 里）：
        // ① 会话最后请求头 config.model（用户真实聊天模型）② options.model ③ 标签兜底（A 结算真实可观测）
        const modelId = (() => {
          const or = agent.options?.model ?? agent.agentOptions?.model ?? null
          // 分支：rc.5 Session 无 .events → 兼容层取 snapshotEvents 快照；否则模型名永远落到创建快照/标签兜底
          const ev = sessionEventsOf(session)
          if (Array.isArray(ev)) {
            for (let i = ev.length - 1; i >= 0; i--) {
              const e = ev[i]
              const h = e?.type === 'request/header' ? e.data?.header : null
              const m = typeof h?.model === 'string' && h.model ? h.model : (typeof h?.config?.model === 'string' && h.config.model ? h.config.model : null)
              if (m) return m
            }
          }
          return or ?? '主模型(supervisor)'
        })()
        // model() 已含动态发现条目；此行仅保留防御性兜底（内容等价，无静态-only 限制）
        const model = this.model(modelId) ?? this._profileEntryOf(modelId)
        const cost = estimateACost(diff, model, peakScaleOf(undefined, this.config?.peakPricing))
        this.store.append('usage', {
          id: newId('usag'), taskId: null, nodeId: null, role: ROLES.A, kind: 'conversation',
          model: modelId, tier: model?.tier ?? 'L2', tokens: diff, cost, estimated: false,
          // 绝对累计快照：重启/驱逐后差分锚点（_usageBaselineOf 依此恢复——历史行双计修复的关键字段）
          cumulative: { input: cur.input, output: cur.output ?? 0, cached: cur.cached ?? 0 },
          sessionId: String(session.id ?? ''), // 会话级去重键（KPI/趋势图按会话取总账，明细不双计）
          at: new Date().toISOString(), label: 'conversation usage'
        })
          n += 1
        } catch (error) {
          // 单会话异常留痕 + continue（下一个会话不受影响）
          this.log.warn(`cortex: 会话用量结算异常（${session.id ?? '?'}）: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) { /* 外层兜底（agents/list 等不可用）——整轮失败保留原语义 */
      this.log.warn(`cortex: 会话用量结算失败: ${error instanceof Error ? error.message : String(error)}`)
    }
    // 差分链驱逐：长驻宿主键无上限累积（离线会话永不清理）——键多时清理 24h 未更新的陈旧快照
    if (Object.keys(this._aUsageCache).length + Object.keys(this._settleCache).length > 500) this._evictStaleCaches()
    return n
  }

  /**
   * 持久化用量基线（差分锚点——重启 / 24h 驱逐后恢复差分，防"整段会话累计重记"双计）：
   * ① 末条有 cumulative 快照 → 取其绝对累计（精确恢复）；
   * ② 只有旧 diff 行（无快照）→ 退化"历史 diff 求和"（= 已入账 token 总量；cur − 它 = 未入账增量，
   *    保守方向少计，后续新行带快照后自愈）；
   * ③ 无任何行 → null（首次入账，调用方 diff=cur 原样）。
   */
  _usageBaselineOf(sessionId, like) {
    const rows = this.store.query('usage', (u) => like(u) && String(u.sessionId ?? '') === String(sessionId ?? ''))
    if (rows.length === 0) return null
    // 末条未必带累计快照（label 估算行/修复前旧行无 cumulative）——只判末条会误落"历史 diff 求和"分支：
    // 锚点被压到"已入账总量"之下 → 差分为 0 漏记；或被抬到累计之上 → 差分虚高。从后向前找最近一条带快照的行。
    for (let i = rows.length - 1; i >= 0; i--) {
      const c = rows[i].cumulative
      if (c && Number.isFinite(Number(c.input))) {
        return { input: Number(c.input), output: Number(c.output ?? 0), cached: Number(c.cached ?? 0) }
      }
    }
    const sum = { input: 0, output: 0, cached: 0 }
    for (const r of rows) {
      sum.input += r.tokens?.input ?? 0
      sum.output += r.tokens?.output ?? 0
      sum.cached += r.tokens?.cached ?? 0
    }
    return sum
  }

  /** 会话差分快照驱逐（24h 未更新即移除——离线会话不再滞留内存）。 */
  _evictStaleCaches(maxAgeMs = 24 * 3600 * 1000) {
    const cut = Date.now() - maxAgeMs
    for (const cache of [this._aUsageCache, this._settleCache]) {
      for (const [sid, v] of Object.entries(cache)) {
        if (!v || (v._at ?? 0) < cut) delete cache[sid]
      }
    }
  }

  /**
   * 僵尸任务巡检终态化：running 任务超过 activityWindow 无任何活动（无尝试/决策/更新）→
   * 标记 failed（防僵尸任务堆积：①历史任务永远 running ②抑制编排纪律注入——即此）。
   * 每 60s settle 定时器调用（幂等：已终态跳过）。@returns 本次终态化的任务数
   */
  /**
   * KPI 定期快照（"kpi.jsonl 定期 KPI 快照"声称落地——settle 每 5 分钟调用）：
   * 全局 KPI 快照行（时间序列样本，报表/审计用）；保留最近 200 行（compact 复用）。
   * @returns {object|null} 快照记录（无全局数据返回 null）
   */
  snapshotKpi() {
    const g = this.report({}).global ?? null
    if (!g) return null
    const rec = this.store.append('kpi', { ...g, kind: 'global-kpi' })
    if (this.store.query('kpi', () => true).length > 200) this.store.compact('kpi', 200)
    return rec
  }

  retireZombieTasks(activityWindowMs = 4 * 3600 * 1000) {
    let retired = 0
    try {
      const running = this.store.query('tasks', (t) => !['succeeded', 'failed'].includes(t.status))
      if (running.length === 0) return 0
      const now = Date.now()
      // 分级后按任务分组一次取数（此前每个 running 任务 × 2 次全库过滤扫描——
      // 任务多时每 5min 一轮 O(running × 库大小)；分组后为 O(库大小)）
      const groupByTask = (name) => {
        const map = new Map()
        for (const r of this.store.load(name)) {
          if (r.taskId == null) continue
          let list = map.get(r.taskId)
          if (!list) map.set(r.taskId, (list = []))
          list.push(r)
        }
        return map
      }
      const attemptsByTask = groupByTask('attempts')
      const decisionsByTask = groupByTask('decisions')
      for (const t of running) {
        // 单任务异常留痕 + continue（不中止整轮巡检）
        try {
          const recent = (at) => { const ts = Date.parse(at ?? ''); return Number.isFinite(ts) && now - ts < activityWindowMs }
          // 任务自身或节点尝试/决策最近活动 → 仍活跃，跳过
          if (recent(t.updatedAt ?? t.at ?? t.createdAt)) continue
          if ((attemptsByTask.get(t.id) ?? []).some((a) => recent(a.at ?? a.createdAt))) continue
          if ((decisionsByTask.get(t.id) ?? []).some((d) => recent(d.at ?? d.createdAt))) continue
          // 治理冻结（部门模式）：任务停在 blocked_by_veto 是**明确状态**（等人/主模型解除否决），
          // 不是僵尸——僵尸巡检若把它终态化，会把"待处理"伪装成 failed，掩盖需要人工处置的事实
          if (this.store.taskNodes(t.id).some((n) => n.status === 'blocked_by_veto')) continue
          // 终态原因区分（口径诚实）：叶子**全部产出**（complete/accepted/conflict/review）却无人验收 →
          // `unreviewed-retired`（完成待验收超时，不是执行失败）；仍有未产出节点 → `zombie-retired`（停滞）。
          // 状态仍记 failed：未经验收的产出不得自动算成功（fail-closed），但原因可区分、可观测。
          const leaves = this.store.taskNodes(t.id).filter((n) => n.type !== 'planning')
          const produced = leaves.length > 0 && leaves.every((n) => ['complete', 'accepted', 'conflict', 'review'].includes(n.status))
          const stopReason = produced ? 'unreviewed-retired' : 'zombie-retired'
          this.store.update('tasks', { ...t, status: 'failed', stoppedAt: new Date().toISOString(), stopReason })
          if (produced) this.log.warn(`cortex: 任务 ${t.id} 产出完成但超时未验收（${leaves.length} 个叶子全部完成）→ 终态 failed（原因 ${stopReason}；请及时 cortex_review 验收）`)
          this.policyMetricsOf(this.store.get('tasks', t.id)) // 僵尸失败同样计入模板表现（降级依据）
          this.reclaimBudget({ ...t, status: 'failed' }) // 僵尸失败=终态：未用预算回收进共享池
          retired += 1
        } catch (error) {
          this.log.warn(`cortex: 僵尸巡检异常（${t.id}）: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) { /* 巡检失败不影响运行（整轮兜底保留原语义） */
      this.log.warn(`cortex: 僵尸巡检失败: ${error instanceof Error ? error.message : String(error)}`)
    }
    return retired
  }

  /**
   * 是否存在**活跃** Cortex 任务——编排纪律条件注入判定。
   * 严格"running 即活跃"会因僵尸任务（历史轮次 running 未终态、执行卡死）恒真，
   * 静默抑制纪律注入 → 后续对话不再提示拆解（即此）。
   * 判定：status 非终态 且 任务或节点有最近活动（窗口配置 disciplineActivityWindowMs，缺省 15 分钟）。
   * 修正（"当前正常对话仍未触发任务拆解"实机根因）：
   *   旧实现按"任意非终态任务 4h 内活动"全局判定——跨会话遗留的 running 任务（如旧会话
   *   task-mt4rus5e，最后一次尝试 20:34）让 hasActiveCortexTask 恒真 → 纪律注入 text 恒空 →
   *   所有正常对话不再提示拆解。修正：① **会话级作用域**——仅调用方会话（context.agent.session.id）
   *   的任务参与判定，其它会话/无法归属的旧任务不压制；② 窗口收窄到 **15 分钟**——正走流程
   *   的任务每几分钟就有尝试，15m 无活动即视为已放弃，纪律恢复提示（僵尸巡检测试原 30min 用例
   *   按新语义更新：5 分钟视为活跃、30 分钟视为放弃）。
   * @param {string|null} [sessionId] 当前会话 id；缺省 → 全局判定（兼容旧调用/统计用途）
   * @param {number} [activityWindowMs] 活动窗口；缺省 15 分钟
   */
  hasActiveCortexTask(sessionId = null, activityWindowMs = this.config.disciplineActivityWindowMs ?? 15 * 60 * 1000) {
    // TTL 记忆化（5s）——本函数在**宿主每轮 prompt 组装**时求值（纪律注入 text），
    // 原实现对"每个 running 任务 × 2 次全库扫描"——常驻会话延迟热点；TTL 窗口内复用结果，
    // 数据写入（任务/尝试/决策 append）时逐项登记失效（onAppend 挂钩在构造器中一次性注册）。
    const nowMs = Date.now()
    if (this._activeTaskCache && nowMs - this._activeTaskCacheAt < 5000) return this._activeTaskCache.value
    const running = this.store.query('tasks', (t) => !['succeeded', 'failed'].includes(t.status))
    if (running.length === 0) {
      this._activeTaskCache = { value: false, at: nowMs }
      return false
    }
    const now = Date.now()
    const recent = (at) => {
      const t = Date.parse(at ?? '')
      return Number.isFinite(t) && now - t < activityWindowMs
    }
    // 会话匹配：显式给 sessionId 时只认该会话的任务；未给（全局/旧调用）不按会话过滤。
    // 无 sessionId 的"遗留任务"（旧格式记录）仅在全局调用时参与——会话级调用下不压制任何对话
    const inScope = (t) => sessionId == null || t.sessionId === sessionId
    // 任务自身、其节点尝试、验收决策任一最近活动即视为活跃（正走流程）
    for (const t of running) {
      if (inScope(t) && recent(t.updatedAt ?? t.at ?? t.createdAt)) return true
    }
    for (const t of running) {
      if (!inScope(t)) continue
      if (this.store.query('attempts', (a) => a.taskId === t.id && recent(a.at ?? a.createdAt)).length > 0) {
        this._activeTaskCache = { value: true, at: nowMs }
        return true
      }
      if (this.store.query('decisions', (d) => d.taskId === t.id && recent(d.at ?? d.createdAt)).length > 0) {
        this._activeTaskCache = { value: true, at: nowMs }
        return true
      }
    }
    this._activeTaskCache = { value: false, at: nowMs }
    return false
  }

  /** 应用排除列表（如"9B 只保留 Qwen3.8-9B-GGUF"）。 */
  applyExcludeModels() {
    if (this._excludeModels.size === 0) return
    this._baseModels = this._baseModels.filter((m) => !this._excludeModels.has(m.id))
    this._discovered = (this._discovered ?? []).filter((m) => !this._excludeModels.has(m.id))
  }

  /** 生效模型注册表：静态条目优先，动态发现只补充静态未覆盖的模型。 */
  /** 模型注册表版本：每次注册表重载/发现自增——UI 能力矩阵等缓存以此做 key，注册表变化立即失效。 */
  registryVersion() {
    return this._registryVersion
  }

  get models() {
    return this._baseModels.concat(this._discovered.filter((d) => !this._baseModels.some((b) => b.id === d.id)))
  }

  /**
   * 动态模型发现：复用 DSH 的 ctx.llm 服务（listProviders/listModels）枚举已注册 provider
   * 的模型目录，按启发式归类 tier/能力/价格/延迟/质量画像，与静态注册表按 id 合并
   * （静态条目整体优先，避免挂载后画像被启发式降级）。
   * 满足"复用现有 DSH 能力而非另开发"：第三方模型（如 unsloth 本地模型）自动进入路由。
   */
  async discoverModels() {
    const llm = this.ctx?.get?.('llm')
    if (!llm) {
      this.log.debug('cortex: llm 服务不可用，跳过动态模型发现')
      return []
    }
    const live = []
    let providers = []
    try {
      providers = llm.listProviders().map((p) => p.id)
    } catch (error) {
      this.log.warn(`cortex: listProviders 失败: ${error.message}`)
      return []
    }
    // providersOk：本次成功枚举到目录的 provider；serviceableIds：目录里确实存在的模型 id。
    // 用于把"静态（config/内置）条目"的身份也框定在 DSH 设置内——存在性/可用性以设置为准。
    const providersOk = new Set()
    const serviceableIds = new Set()
    for (const provider of providers) {
      let catalog = []
      try {
        catalog = await llm.listModels(provider)
        providersOk.add(provider)
      } catch (error) {
        this.log.debug(`cortex: listModels(${provider}) 失败: ${error.message}`)
        continue
      }
      for (const info of catalog) {
        const id = info?.id
        if (!id || this._excludeModels.has(id)) continue
        serviceableIds.add(id)
        if (this._baseModels.some((m) => m.id === id)) continue
        const fresh = heuristicModelEntry(provider, info)
        // 保护：同步不得覆盖既有画像/能力矩阵——若该模型此前已在动态发现中积累了画像，则并入而非用启发式默认覆盖
        const prev = (this._discovered ?? []).find((m) => m.id === id)
        live.push(prev ? this.mergeModelProfile(prev, fresh) : fresh)
      }
    }
    // 静态条目按设置对账（存在性以 DSH 设置为准）：
    // ① provider 未注册（不在 listProviders，即 DSH 设置里没有该 provider）→ 该条目是"自带"的，标记不可用；
    // ② provider 已注册但 listModels 失败 → 保持现状（未知，不误禁，避免瞬时故障误禁）；
    // ③ provider 已注册且枚举成功 → 按目录：在目录 → 恢复 active；不在目录 → 标记 inactive。
    const registered = new Set(providers)
    for (const b of this._baseModels) {
      if (!registered.has(b.provider)) {
        if (b.status === 'active') { b.status = 'inactive'; b.removedFromSource = true }
        continue
      }
      if (!providersOk.has(b.provider)) continue
      if (serviceableIds.has(b.id)) {
        // 在目录中 → 复位缺失计数（含恢复）
        this._missingStreak.delete(b.id)
        if (b.removedFromSource) { b.status = 'active'; delete b.removedFromSource }
      } else {
        // 连续两次缺失才判不可用：单次缺失可能只是设置切换/适配器重载期间的目录瞬断
        // （修复：此前一次缺失即标 inactive + removedFromSource 并落库，用户设置里的模型被误判不可用）
        const miss = (this._missingStreak.get(b.id) ?? 0) + 1
        this._missingStreak.set(b.id, miss)
        if (miss >= 2 && b.status === 'active') {
          b.status = 'inactive'
          b.removedFromSource = true
        }
      }
    }
    // 对账：之前在动态发现、但本次 DSH 目录已不存在的模型（设置里被删除/不可用）→ 标记 status:'inactive'
    // 保留展示而非静默消失——用户可见"已不可用"并可手动删除（router 仅选 status:'active'，不参与路由）。
    const liveIds = new Set(live.map((m) => m.id))
    const before = this._discovered ?? []
    const removed = before
      .filter((m) => !liveIds.has(m.id))
      .map((m) => ({ ...m, status: 'inactive', removedFromSource: true }))
    this._discovered = [...live, ...removed]
    this._discoveredAt = new Date().toISOString()
    if (live.length > 0) {
      this.log.info(`cortex: 动态发现模型 ${live.length} 个（${live.map((m) => m.id).join(', ')}）`)
    }
    if (removed.length > 0) {
      // 明确告警：设置里删除/停用模型后注册表对账标记不可用（此前静默丢弃，掩盖"注册表不同步"问题）
      this.log.warn(`cortex: 模型已自 DSH 目录移除，标记不可用 ${removed.length} 个（${removed.map((m) => m.id).join(', ')}）`)
    }
    // 去重回写静态注册表：只写本次在线的 live 目录（不含已移除项）；内部会重装 base
    this._persistDiscoveredToRegistry(live)
    // 持久化状态重放：_discovered 在构造时为空——发现完成后画像/启停恢复才对动态条目生效
    this._reapplyPersistedState()
    this.writeHeartbeat()
    this._registryVersion += 1
    return live
  }

  /** 装载模型注册表（内置 + models.yaml 覆盖，静态源，深拷贝防跨实例共享）。 */
  loadModels(file) {
    // 深拷贝条目与画像：评测回写在内存中修改条目对象，浅拷贝会让所有服务实例/测试共享突变
    const clone = (m) => {
      // 价格三级来源基线：price_default 记录静态/启发式默认价（用户清除覆盖后回滚到它）；
      // price_source:'provider' 时视该 price 为模型/提供方权威价（优先级最高，独立于默认价与用户覆盖）。
      const c = { ...m, ...m.profiles ? { profiles: { ...m.profiles } } : {}, price_default: m.price_default ?? m.price ?? {} }
      if (m.price_source === 'provider' && m.price) c.providerPrice = m.price
      return c
    }
    const registry = DEFAULT_MODELS.map(clone)
    if (file && fs.existsSync(file)) {
      try {
        const parsed = yaml.load(fs.readFileSync(file, 'utf8'))
        if (Array.isArray(parsed?.models)) {
          for (const entry of parsed.models) {
            const i = registry.findIndex((m) => m.id === entry.id)
            if (i >= 0) registry[i] = { ...registry[i], ...clone(entry) }
            else registry.push(clone(entry))
          }
        }
      } catch (error) {
        this.log.warn(`cortex: 模型注册表装载失败，使用内置注册表: ${error.message}`)
      }
    } else if (file) {
      // 配置了 modelsFile 但文件不存在 → 明确告警：此前静默回退内置 3 模型，掩盖 "models.yaml 未加载" 类问题极难发现
      this.log.warn(`cortex: 模型注册表文件不存在（${file}），使用内置注册表（${registry.length} 个）`)
    }
    // 动态发现"升格"条目：读**独立**文件（stateDir/discovered_models.yaml）。
    // 修复：这些条目此前被追加进用户精选的 modelsFile（profile 指向仓库 config/models.yaml）——
    // 每次启动都会污染被跟踪的源文件；改为独立文件后仍保留"重启后画像/启停可恢复"（等价静态条目）。
    const discFile = this.discoveredModelsFile?.()
    if (discFile && discFile !== file && fs.existsSync(discFile)) {
      try {
        const parsedDisc = yaml.load(fs.readFileSync(discFile, 'utf8'))
        if (Array.isArray(parsedDisc?.models)) {
          for (const entry of parsedDisc.models) {
            const i = registry.findIndex((m) => m.id === entry.id)
            if (i >= 0) registry[i] = { ...registry[i], ...clone(entry) }
            else registry.push(clone(entry))
          }
        }
      } catch (error) {
        this.log.warn(`cortex: 动态发现注册表装载失败（忽略，使用精选注册表）: ${error.message}`)
      }
    }
    return registry
  }

  /** 动态发现"升格"条目文件（stateDir/discovered_models.yaml）——与用户精选 modelsFile 分离，运行期不污染源文件。 */
  discoveredModelsFile() {
    return path.join(this.stateDir, 'discovered_models.yaml')
  }

  /** 评测画像回写持久化文件（stateDir/profile_overrides.json，原子写）。 */
  profileOverridesFile() {
    return path.join(this.stateDir, 'profile_overrides.json')
  }

  loadProfileOverrides() {
    try {
      const raw = fs.readFileSync(this.profileOverridesFile(), 'utf8')
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }

  saveProfileOverrides(overrides) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.profileOverridesFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(overrides, null, 2), 'utf8')
      fs.renameSync(tmp, this.profileOverridesFile())
    } catch {
      /* 回写持久化失败不阻断评测 */
    }
  }

  /** 把持久化画像应用到静态注册表（重启后恢复评测结果）。 */
  applyProfileOverrides(overrides) {
    for (const [modelId, patch] of Object.entries(overrides ?? {})) {
      const entry = this._profileEntryOf(modelId)
      if (!entry || !patch || typeof patch !== 'object') continue
      if (patch.profiles && typeof patch.profiles === 'object') {
        entry.profiles = { ...entry.profiles, ...patch.profiles }
      }
      if (patch.cap_profile && typeof patch.cap_profile === 'object') {
        entry.cap_profile = { ...(entry.cap_profile ?? {}), ...patch.cap_profile }
      }
      // 各维度能力画像（新增：模型 × 任务类型 × 能力 × 7 维 EMA，跨重启恢复同一闭环）
      if (patch.dims_profile && typeof patch.dims_profile === 'object') {
        entry.dims_profile = { ...(entry.dims_profile ?? {}), ...patch.dims_profile }
      }
      // 各能力评测质量（独立于静态 profiles 基准）：重启后矩阵 qualityByCap 优先使用它
      if (patch.eval_quality && typeof patch.eval_quality === 'object') {
        entry.eval_quality = { ...(entry.eval_quality ?? {}), ...patch.eval_quality }
      }
      // 领域维度画像（模型 × 领域 × 任务类型/能力 EMA）——跨重启恢复（deep merge 逐领域）
      if (patch.domain_profiles && typeof patch.domain_profiles === 'object') {
        entry.domain_profiles ??= {}
        for (const [dd, vals] of Object.entries(patch.domain_profiles)) {
          if (!vals || typeof vals !== 'object') continue
          entry.domain_profiles[dd] = { ...(entry.domain_profiles[dd] ?? {}), ...vals }
        }
      }
      // 漂移基线（评测首测锚定静态基准，跨重启恢复——漂移判定与路由惩罚依赖）
      if (patch.baselines && typeof patch.baselines === 'object') {
        entry.baselines = { ...(entry.baselines ?? {}), ...patch.baselines }
      }
      // 执行反馈画像（真实任务执行的确定性统计——快照直接替换，计数连续累计）
      if (patch.exec && typeof patch.exec === 'object') {
        entry.exec = { ...patch.exec }
      }
      // 概率校准（自报置信 vs 实测正确分桶）——跨重启恢复
      if (patch.calibration && typeof patch.calibration === 'object') {
        entry.calibration = patch.calibration
      }
      // 已验证能力集合：评测回写/实测画像的键 = "经过验证"；静态声明分值以它为界——
      // 未验证的能力在矩阵/明细中不冒充实测分值（未测试验证的能力不应有分值）
      const meas = [
        ...Object.keys(patch.profiles ?? {}), ...Object.keys(patch.cap_profile ?? {}), ...Object.keys(patch.dims_profile ?? {})
      ]
      if (patch.exec) meas.push('__exec__')
      if (Array.isArray(patch.measured)) meas.push(...patch.measured)
      if (meas.length > 0) entry.measured = [...new Set([...(entry.measured ?? []), ...meas])]
      if (typeof patch.baselineSuccessRate === 'number') entry.baselineSuccessRate = patch.baselineSuccessRate
      ;['successRate', 'failureRate', 'avgCost', 'avgLatencyMs', 'samples'].forEach((key) => {
        if (typeof patch[key] === 'number') entry[key] = patch[key]
      })
      // 漂移自动复评队列（重启后保留——settle 周期消费，冷却计时一并恢复）
      if (patch.autoReeval && typeof patch.autoReeval?.taskType === 'string') entry.autoReeval = { ...patch.autoReeval }
      if (typeof patch.autoReevalAt === 'string') entry.autoReevalAt = patch.autoReevalAt
    }
  }

  /** 模型 id → 条目。 */
  model(id) {
    return this.models.find((m) => m.id === id) ?? null
  }

  /** 模型 id → 条目（仅 active；disabled 模型不得作为工具模型/评估器被调用）。 */
  activeModel(id) {
    const m = this.model(id)
    return m && m.status === 'active' ? m : null
  }

  /**
   * 画像回写统一入口：静态条目优先，回退动态发现条目（动态模型评测/执行反馈/启停/漂移/动态能力
   * 才能落地——此前只查 _baseModels，动态模型静默 static-not-found：整条闭环对第三方模型失效）。
   * 未注册（既非静态也非动态）→ null（回写方自行跳过，不合成启发式条目污染路由）。
   */
  _profileEntryOf(modelId) {
    return this._baseModels.find((m) => m.id === modelId)
      ?? this._discovered.find((m) => m.id === modelId)
      ?? null
  }

  /**
   * 合并模型画像（保护能力矩阵/画像不被同步覆盖）：以新鲜结构调整字段（tier/能力/价格/延迟），
   * 但保留旧条目已积累的画像/执行反馈/能力矩阵字段（profiles/cap_profile/dims_profile/domain_profiles/exec/measured/baselines/成功率/成本/延迟/样本）。
   */
  mergeModelProfile(prev, fresh) {
    const keep = ['profiles', 'cap_profile', 'dims_profile', 'domain_profiles', 'baselines', 'exec', 'measured', 'successRate', 'failureRate', 'avgCost', 'avgLatencyMs', 'samples', 'autoReeval', 'autoReevalAt', 'calibration']
    const out = { ...fresh }
    for (const k of keep) if (prev?.[k] !== undefined) out[k] = prev[k]
    return out
  }

  /** 持久化状态重放（动态发现完成后）：_discovered 在构造时为空，发现成功后再应用画像/启停
   * 恢复（applyProfileOverrides/applyModelStates 已改用 _profileEntryOf——动态条目同样命中）。 */
  _reapplyPersistedState() {
    this.applyProfileOverrides(this.loadProfileOverrides())
    this.applyModelStates(this.loadModelStates())
    this.applyPriceOverrides(this.loadPriceOverrides())
    this.applyRemovedModels() // 删除状态在发现后重放（动态条目同样过滤）
  }

  /**
   * 动态发现模型去重回写静态注册表（用户要求）：新发现的第三方模型（未在静态注册表）按既有
   * 条目形制**追加**进 config/models.yaml——去重（注册表+文件内既有 id 不重复追加）、追加式写入
   * 保留文件注释与人工条目、剥离运行期字段（discovered/source）；随后重装静态注册表使条目立即
   * 参与回写/启停。文件不可写/解析失败仅告警（发现结果仍保留在 _discovered，不阻断装载）。
   * @returns {number} 实际追加条目数
   */
  _persistDiscoveredToRegistry(discovered) {
    // 修复：写入**独立**发现文件（stateDir/discovered_models.yaml）——此前写 `config.modelsFile`
    // （profile 指向仓库 config/models.yaml）导致每次启动都追加污染被跟踪的源文件。
    // 独立文件仍被 loadModels 合并为静态条目 → 画像/启停重启后照旧可恢复（语义不变，仅落点改变）。
    const curated = this.config.modelsFile
    // 仅显式配置 modelsFile 时持久化（宿主 cordis.patch 恒配置）；未配置 → 保持内存发现
    // （无配置/测试环境不产生额外文件，`discovered` 标记语义不被"升格"改写）
    if (!curated || !discovered || discovered.length === 0) return 0
    const file = this.discoveredModelsFile()
    try {
      const existing = new Set(this._baseModels.map((m) => m.id))
      // 已有文件解析失败 → 保守跳过写入（重写会破坏注释），仍按注册表去重
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
      if (text.trim().length > 0) {
        try {
          const parsed = yaml.load(text)
          for (const e of (parsed?.models ?? [])) existing.add(e?.id)
        } catch (error) {
          this.log.warn(`cortex: 动态发现注册表去重回写跳过（models.yaml 解析失败）: ${error instanceof Error ? error.message : String(error)}`)
          return 0
        }
      }
      const toAppend = discovered.filter((d) => !existing.has(d.id))
      if (toAppend.length === 0) return 0
      // 独立文件需自带 `models:` 根（精选文件已有该键时只追加块）；条目按发现顺序书写
      const lines = []
      if (!/^models:\s*$/m.test(text)) {
        lines.push('# ── 动态发现（同步自 DSH llm 目录；独立于精选 models.yaml，运行期不污染源文件） ──')
        lines.push('models:')
      }
      for (const d of toAppend) {
        // 剥除运行期字段，与人工条目同形（id/provider/tier/价格/延迟/成功率/质量/上限）
        const rows = [null, 'provider', 'tier', 'status', 'capabilities', 'price', 'latencyP95Ms', 'successRate', 'failureRate', 'defaultQuality', 'maxOutputTokens']
          .map((k) => {
            if (k === null) return `  - id: ${d.id}`
            if (d[k] === undefined) return null
            const v = typeof d[k] === 'object' ? JSON.stringify(d[k]) : String(d[k])
            return `    ${k}: ${v}`
          })
        lines.push(...rows.filter(Boolean))
      }
      const sep = text.trimEnd().length > 0 ? '\n' : ''
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.appendFileSync(file, `${sep}${lines.join('\n')}\n`, 'utf8')
      const n = toAppend.length
      this.log.info(`cortex: 动态发现模型并入静态注册表（去重追加 ${n} 个 → ${file}）: ${toAppend.map((d) => d.id).join(', ')}`)
      // 重装静态注册表（精选文件 + 发现文件合并）+ 重放持久化状态：新条目即刻可回写/启停
      this._baseModels = this.loadModels(curated)
      return n
    } catch (error) {
      this.log.warn(`cortex: 动态发现注册表去重回写失败（不影响发现结果）: ${error instanceof Error ? error.message : String(error)}`)
      return 0
    }
  }

  /**
   * 评估器模型选择：配置 evaluatorModel 须 active；回退 active 且含 evaluation 能力的
   * L1/L2 小模型；再回退任意 active 模型（禁用模型绝不作为评估器调用）。
   */
  activeEvaluatorModel() {
    return this.activeModel(this.config.evaluatorModel)
      ?? this.models.find((m) => m.status === 'active' && (m.tier === 'L1' || m.tier === 'L2') && (m.capabilities ?? []).includes('evaluation'))
      ?? this.models.find((m) => m.status === 'active')
      ?? null
  }

  /** 自动路由模式（/V3）：任务画像高价值 → qualityFirst，否则 balanced。 */
  autoMode(task) {
    const p = task?.profile ?? {}
    const highValue = Number(p.quality_requirement ?? 0) >= 0.9 || Number(p.complexity ?? 0) >= 0.8 || Number(p.risk ?? 0) >= 0.8
    if (highValue && this.config.qualityFirstAuto !== false) return 'qualityFirst'
    return this.config.routingMode
  }

  /** 最强可得模型（/V3）：配置 strongestModel 且 active → 采用；否则按 rankModelsByStrength 取第一。 */
  strongestOf() {
    const configured = this.config.strongestModel ? this.activeModel(this.config.strongestModel) : null
    if (configured) return { model: configured, source: 'configured' }
    const ranked = rankModelsByStrength(this.models.filter((m) => m.status === 'active'))
    return { model: ranked[0] ?? null, source: 'derived' }
  }


  /**
   * S 档配额门控（V8.0 §8.2）：委托 strongest 之前校验——
   * 任务级 S 成本/占比、节点级 S 调用次数；超限返回 {ok:false, reason}。
   * @param {object} task 任务（无 → 仅节点级校验跳过，成本/占比按空用量=放行）
   * @param {string|null} nodeId 目标节点（缺省跳过节点级）
   */
  sTierGate(task, nodeId = null) {
    const quota = this.config.sTierQuota ?? DEFAULT_S_TIER_QUOTA
    const taskId = task?.id ?? null
    // 单遍取数——原实现 usage 全扫 2 次（本体 + totalCost 又一遍），每节点路由即调用；
    // totalCost 与 usage 同遍累加（排除 conversation 口径与 sTierCheck 一致）
    const usage = taskId ? this.store.query('usage', (u) => u.taskId === taskId) : []
    const attempts = taskId ? this.store.query('attempts', (a) => a.taskId === taskId) : []
    const totalCost = usage.reduce((s, u) => s + ((u.kind === 'conversation' ? 0 : u.cost) ?? 0), 0)
    // S 档以 strongestOf 当前选定为基准（tier L3 或配置的最强模型非 L3 时也要计入配额）
    return sTierCheck(quota, usage, attempts, nodeId, totalCost, this.strongestOf()?.model?.id ?? null)
  }

  /**
   * Gate2 抽查自动触发（质量池建议的行动化——敏感节点按质量目标自动轻量评估）：
   * config.gate2Auto: 'sensitivity'（M/S 敏感且质量≥gate2AutoMinQuality）| 'all'（全部完整节点）| 'none'（关闭）；
   * E 级（引擎确定性）无需评估；显式 evaluate:'gate2' 仍为强制（不受本规则限制）。
   */
  shouldAutoGate2(task, node) {
    const mode = this.config.gate2Auto ?? 'sensitivity'
    // 探针强制复核（部门模式：测试/安全/合规探针「产出即证据」）——不受 gate2Auto 关闭影响：
    // 探针策略是治理约束，比全局抽查开关更强（显式声明即必须执行）
    if (node?.force_gate2 === true) return true
    if (mode === 'none') return false
    const sens = qualitySensitiveOf(node)
    if (sens === 'E') return false // 确定性引擎输出：无评估价值（Gate0 已校验）
    if (mode === 'all') return true
    const req = node?.quality_requirement ?? task?.profile?.quality_requirement ?? 0
    return sens !== 'L' && req >= (this.config.gate2AutoMinQuality ?? 0.85)
  }

  /** S 调用的 usage 行记账（plan/review/fix/L0 生成等最强委托统一入账——可观测与配额依据）。 */
  recordSCall(taskId, nodeId, model, chat, kind, parent = null) {
    if (!model || !chat) return
    const usage = JSON.parse(JSON.stringify(chat.usage ?? { input: 0, output: 0, cached: 0 }))
    const cost = computeCost(model, usage)
    this.store.append('usage', {
      taskId: taskId ?? null, nodeId: nodeId ?? null,
      role: ROLES.C, kind, model: model.id, tier: model.tier,
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    // 子 Agent 调用计入对应预算池（plan→规划池 / review+fix→质量池 / l0→执行池）——
    // 此前池 used 仅含执行 spend()，plan/quality 恒 0%——执行期池审计口径不完整
    if (!taskId) return
    try {
      const task = this.store.get('tasks', taskId)
      if (!task || !task.budget) return
      const b = this.budgetOf(task)
      const pool = ({ 'plan-agent': 'plan', 'review-agent': 'quality', 'fix-agent': 'quality', 'red-team': 'quality', 'l0-generate': 'exec' })[kind] ?? 'exec'
      // 再平衡支出（spend 不足时从盈余池转移并留痕）；预算对象为同一引用，转移后一律落库
      this._budgetSpend(taskId, b, pool, cost)
      this.store.update('tasks', { ...task, budget: serializedBudget(b) })
    } catch { /* 池记账失败不阻断调用记账 */ }
    // S 委托（plan/review/fix/l0 生成）的成功输出同样入蒸馏集（§4.13 学习链⑤——强模型产出是微调素材）
    if (model.tier === 'L3' && chat.ok !== false && chat.output != null) {
      this.distillRecord({
        taskId, nodeId: nodeId ?? null, kind, taskType: null,
        goal: String(chat.prompt ?? '').slice(0, 300) || null,
        model: model.id, tier: model.tier, quality: (this.config.distillMinQuality ?? 0.9),
        output: typeof chat.output === 'string' ? chat.output : JSON.stringify(chat.output)
      })
    }
  }

  /** 蒸馏数据集文件（§4.13 学习链⑤：L3 高质量输出——微调/蒸馏样本积累）。 */
  distillFile() { return path.join(this.stateDir, 'distill.jsonl') }

  /** 蒸馏集统计（行数/最近写入/参与模型——KPI 面）。 */
  distillOf() {
    try {
      const lines = fs.readFileSync(this.distillFile(), 'utf8').split('\n').filter(Boolean)
      const last = lines.length > 0 ? (() => { try { return JSON.parse(lines.at(-1)) } catch { return null } })() : null
      return { rows: lines.length, lastAt: last?.at ?? null, models: [...new Set(lines.map((l) => { try { return JSON.parse(l).model } catch { return null } }).filter(Boolean))] }
    } catch {
      return { rows: 0, lastAt: null, models: [] }
    }
  }

  /**
   * 蒸馏记录（确定性）：仅 L3 档 + 质量≥阈值（distillMinQuality；执行节点用实测质量，S 委托用阈值承诺）；
   * 上限 distillMaxRows（保留最近 N 行，控体积）；文件不可写/超限失败不阻断执行（数据管线从属性质）。
   * @returns {{written: boolean, rows: number} | null}
   */
  distillRecord(input) {
    if (!input || input.tier !== 'L3') return null
    const minQ = Number(this.config.distillMinQuality ?? 0.9)
    if (!(minQ > 0)) return null
    const quality = Number.isFinite(input.quality) ? round4(input.quality) : null
    if (quality == null || quality < minQ) return null
    if (input.output == null) return null
    try {
      const file = this.distillFile()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      let lines = []
      try { lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) } catch { /* 首写：空 */ }
      lines.push(JSON.stringify({
        id: newId('dist'), at: new Date().toISOString(),
        taskId: input.taskId ?? null, nodeId: input.nodeId ?? null, kind: input.kind ?? 'execute',
        task_type: input.taskType ?? null, goal: String(input.goal ?? '').slice(0, 500) || null,
        model: input.model ?? '?', quality,
        output: typeof input.output === 'string' ? input.output : JSON.stringify(input.output)
      }))
      const max = Number(this.config.distillMaxRows ?? 500)
      if (lines.length > max) lines = lines.slice(-max)
      fs.writeFileSync(file, lines.join('\n') + '\n', 'utf8')
      return { written: true, rows: lines.length }
    } catch {
      return null
    }
  }
  /** 角色候选（/V3）：敏感节点（S/M）按 roleScore 画像排序的 active 模型列表。 */
  roleCandidates(level, node) {
    return this.models
      .filter((m) => m.status === 'active')
      .map((m) => ({ model: m, score: roleScore(m, level, node) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || String(a.model.id).localeCompare(String(b.model.id)))
  }

  /** 路由评分明细（供 cortex_models 选型展示；与执行路由同一实现）——传入的 models 若来自注册表，执行画像同样生效。 */
  routeExplain(models, nodes, env = {}) {
    const input = models === undefined || models === null ? this.routingModels() : models
    return routeNodes(input, nodes, { driftPenaltyWeight: this.config.driftPenaltyWeight ?? 1, ...env })
  }

  /**
   * 重置子模型评估回写（便于重新对比）：
   * 清除 profile_overrides.json（评测画像回写、EMA 成功率/质量/成本/延迟），
   * 并重新装载静态注册表 —— 所有模型回到基准画像，可重新评测对比。
   * 仅影响"运行反馈"层；动态发现模型与 excludeModels/配置不受影响。
   */
  resetModelProfiles() {
    const before = this._baseModels.map((m) => ({ id: m.id, successRate: m.successRate, profile: m.profiles ?? {} }))
    this.saveProfileOverrides({})
    // 重新装载静态注册表（内置 + models.yaml），丢弃内存中被评测回写修改的条目
    this._baseModels = this.loadModels(this.config.modelsFile ?? defaultModelsPath())
    this.applyProfileOverrides({})
    // 重置不影响手动启停状态（模型管理独立于评估回写），重新应用后返回
    this.applyModelStates(this.loadModelStates())
    // 价格覆盖为独立用户配置（非评测回写）：重装后重新应用，避免 reset 误清用户改价
    this.applyPriceOverrides(this.loadPriceOverrides())
    this._registryVersion += 1
    return {
      reset: true,
      at: new Date().toISOString(),
      models: this._baseModels.map((m) => m.id),
      profileOverridesCleared: true,
      before
    }
  }

  /**
   * 全量状态重置（/cortex reset）：删除状态文件 → 清内存存储（JsonlStore.reset，防止
   * 内存旧行把已删实体带回新文件）→ 重装静态注册表（丢弃评测回写）→ **立即从 DSH 动态发现**——
   * 模型目录即时对齐宿主 llm 目录，无需重启宿主（原实现仅删文件+提示"重启后生效"）。
   * @returns {{removed: string[], models: number, discovered: number}}
   */
  async resetState() {
    const removed = resetStateDir(this.stateDir)
    // 内存侧配套：缓存/索引全清——此后各 name 从（空）磁盘惰性重装载
    this.store.reset()
    // 组织模式缓存同步失效（organization.json 已删 → 重新读取回落标准模式；否则内存旧模式继续生效）
    this._org = null
    // 已应用的路由权重同属状态（routing_weights.json 已删）；不清内存会在当前进程继续生效并污染新样本。
    this._routingWeights = null
    // 工作流控制面复位（阶段三）：控制状态/取消信号随状态文件清除而失效（否则 reset 后任务仍被"终止"挡住）
    this._control = null
    for (const c of this._controlSignals?.values?.() ?? []) { try { c.abort() } catch { /* 已 abort */ } }
    this._controlSignals = new Map()
    this._nodeSignals = new Map()
    // 静态注册表重装 + 启停状态应用（model_states.json 已删 → 全部 active，从零开始）
    this.resetModelProfiles()
    // 动态发现：立即从 DSH 拉取目录（新增模型收录；失败不阻断——静态注册表已就绪）
    let discovered = 0
    try {
      discovered = (await this.discoverModels()).length
    } catch (error) {
      this.log.warn(`cortex: reset 后动态发现失败: ${error instanceof Error ? error.message : String(error)}`)
    }
    this._registryVersion += 1
    return { removed, models: this.models.length, discovered }
  }

  /**
   * 每日模型刷新（防抖检查）：距上次动态发现（_discoveredAt）超过 intervalMs → 立即重新发现，
   * 自动对账宿主 llm 目录（新模型收录/列表更新）；不超时返回 false（零开销）。
   * 调度器每小时调用一次（检测成本可忽略，实际拉取频率上限=intervalMs）。
   */
  refreshModelsIfStale(intervalMs) {
    const last = Date.parse(this._discoveredAt ?? '') || 0
    if (Date.now() - last < Number(intervalMs)) return false
    // 同步重载静态注册表（config/models.yaml 变更即时生效，无需重启）+ 重放持久化覆盖（启停/画像/价格）
    this._reloadStaticModels()
    this.discoverModels().catch((error) => {
      this.log.warn(`cortex: 模型定时刷新失败: ${error instanceof Error ? error.message : String(error)}`)
    })
    return true
  }

  /**
   * 重载静态模型注册表（config/models.yaml 或内置默认）并重放持久化覆盖（启停/画像/价格）。
   * 供定时/手动刷新调用：使静态配置变更无需重启即可被同步吸收（此前定时器只刷新动态发现、不读静态文件）。
   */
  _reloadStaticModels() {
    this._baseModels = this.loadModels(this.config.modelsFile ?? defaultModelsPath())
    this.applyExcludeModels()
    this.applyRemovedModels() // 删除状态在重载后过滤（被删条目不重现）
    this.applyProfileOverrides(this.loadProfileOverrides())
    this.applyModelStates(this.loadModelStates())
    this.applyPriceOverrides(this.loadPriceOverrides())
    this._registryVersion += 1
  }

  // ─────────────────────── 模型启停管理（页面模型管理） ───────────────────────

  /** 模型启停持久化文件（跨重启保留）。 */
  modelStatesFile() {
    return path.join(this.stateDir, 'model_states.json')
  }

  loadModelStates() {
    try {
      return JSON.parse(fs.readFileSync(this.modelStatesFile(), 'utf8'))
    } catch {
      return {}
    }
  }

  saveModelStates(states) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.modelStatesFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(states, null, 2), 'utf8')
      fs.renameSync(tmp, this.modelStatesFile())
    } catch {
      /* 持久化失败不阻断 */
    }
  }

  /** 应用启停状态到静态注册表（构造时与 reset 后调用）。 */
  applyModelStates(states) {
    for (const [modelId, state] of Object.entries(states ?? {})) {
      const entry = this._profileEntryOf(modelId)
      if (!entry || !state || typeof state !== 'object') continue
      if (typeof state.enabled === 'boolean') {
        entry.status = state.enabled ? 'active' : 'disabled'
        entry.userDisabled = !state.enabled
      }
    }
  }

  /** 手动删除的模型 id 集合持久化文件（跨重启保留——防止被删除的"不可用"条目在重载后重新出现）。 */
  removedModelsFile() {
    return path.join(this.stateDir, 'removed_models.json')
  }

  loadRemovedModels() {
    try {
      const a = JSON.parse(fs.readFileSync(this.removedModelsFile(), 'utf8'))
      return new Set(Array.isArray(a) ? a : [])
    } catch {
      return new Set()
    }
  }

  saveRemovedModels(set) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.removedModelsFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify([...set], null, 2), 'utf8')
      fs.renameSync(tmp, this.removedModelsFile())
    } catch { /* 持久化失败不阻断 */ }
  }

  /** 过滤掉已被手动删除的模型条目（构造/重载/状态重放时应用）：删除后不重现在注册表与路由。 */
  applyRemovedModels() {
    const removed = this.loadRemovedModels()
    if (removed.size === 0) return
    this._baseModels = this._baseModels.filter((m) => !removed.has(m.id))
    this._discovered = (this._discovered ?? []).filter((m) => !removed.has(m.id))
  }

  // ─────────────────────── 模型价格管理（运行时改价：提供方权威价 > 用户设置 > 默认价） ───────────────────────

  /** 模型价格覆盖持久化文件（用户通过 cortex_models set_price / UI / CLI 设置，跨重启保留）。 */
  priceOverridesFile() {
    return path.join(this.stateDir, 'price_overrides.json')
  }

  loadPriceOverrides() {
    try {
      return JSON.parse(fs.readFileSync(this.priceOverridesFile(), 'utf8'))
    } catch {
      return {}
    }
  }

  /** 原子写落库（tmp + rename）——与 model_states.json 同模式；失败仅告警不阻断。 */
  savePriceOverrides(overrides) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.priceOverridesFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(overrides, null, 2), 'utf8')
      fs.renameSync(tmp, this.priceOverridesFile())
    } catch { /* 持久化失败不阻断 */ }
  }

  /** 全部生效模型条目（静态 + 动态发现）。 */
  _allEntries() {
    return [...(this._baseModels ?? []), ...(this._discovered ?? [])]
  }

  /**
   * 解析生效价格（三级优先级降序）：providerPrice（模型/提供方返回的权威价）> userPrice（用户设置）> price_default（默认价）。
   * computeCost 始终读取 entry.price（生效价），价格/覆盖变更后调用本函数刷新。
   */
  _resolvePrice(entry) {
    if (!entry || typeof entry !== 'object') return
    const base = entry.price_default ?? entry.price ?? {}
    const p = entry.providerPrice ?? entry.userPrice ?? base
    entry.price = p
    entry.priceSource = entry.providerPrice ? 'provider' : entry.userPrice ? 'user' : 'default'
  }

  /** 校验用户提交的价格（US$/1K 三元组；inputPer1k/outputPer1k 必填非负有限数，cachedPer1k 可选）。 */
  _validatePrice(price) {
    if (!price || typeof price !== 'object' || Array.isArray(price)) throw new Error('price must be an object {inputPer1k, outputPer1k, cachedPer1k?}')
    const num = (v, name) => {
      if (v === undefined || v === null || v === '') return undefined
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`price.${name} must be a non-negative finite number`)
      return v
    }
    const inputPer1k = num(price.inputPer1k, 'inputPer1k')
    const outputPer1k = num(price.outputPer1k, 'outputPer1k')
    if (inputPer1k === undefined) throw new Error('price.inputPer1k is required')
    if (outputPer1k === undefined) throw new Error('price.outputPer1k is required')
    const clean = { inputPer1k, outputPer1k }
    const cachedPer1k = num(price.cachedPer1k, 'cachedPer1k')
    if (cachedPer1k !== undefined) clean.cachedPer1k = cachedPer1k
    return clean
  }

  /** 应用价格覆盖到生效注册表（构造时与动态发现后调用）：优先级 providerPrice > userPrice > price_default。 */
  applyPriceOverrides(overrides) {
    for (const [modelId, patch] of Object.entries(overrides ?? {})) {
      const entry = this._profileEntryOf(modelId)
      if (!entry || !patch || typeof patch !== 'object') continue
      try {
        entry.userPrice = this._validatePrice(patch)
      } catch { /* 单个覆盖数据损坏：跳过该条，不阻断其余 */ }
    }
    for (const entry of this._allEntries()) this._resolvePrice(entry)
  }

  /**
   * 设置/清除模型单价（用户覆盖层，三级优先级中的中位）。
   * @param {string} modelId 模型 id
   * @param {object|null} price {inputPer1k, outputPer1k, cachedPer1k?}；null/空对象/clear=true → 清除覆盖恢复默认
   * @param {boolean} clear 是否清除覆盖
   * @returns {{modelId, price, priceSource, overridden, at}}
   */
  setModelPrice(modelId, price, clear = false) {
    const entry = this._profileEntryOf(modelId)
    if (!entry) throw new Error(`model not found: ${modelId}（若为动态发现模型请先执行 cortex_models refresh）`)
    const overrides = this.loadPriceOverrides()
    if (clear || price == null || (typeof price === 'object' && Object.keys(price).length === 0)) {
      delete overrides[modelId]
      delete entry.userPrice
    } else {
      const clean = this._validatePrice(price)
      overrides[modelId] = { ...clean, at: new Date().toISOString() }
      entry.userPrice = clean
    }
    this.savePriceOverrides(overrides)
    this._resolvePrice(entry)
    return { modelId, price: entry.price, priceSource: entry.priceSource, overridden: !!entry.userPrice, at: new Date().toISOString() }
  }

  /** 重置全部价格覆盖（清除 price_overrides.json，恢复默认价）；与评测回写 reset 相互独立。 */
  resetModelPrices() {
    const entries = this._allEntries()
    for (const e of entries) delete e.userPrice
    this.savePriceOverrides({})
    for (const e of entries) this._resolvePrice(e)
    return { reset: true, at: new Date().toISOString(), priceOverridesCleared: true, models: entries.map((e) => e.id) }
  }

  /** 模型偏好持久化文件（CLI/页面设置 → 路由优先采用）。 */
  modelPreferenceFile() {
    return path.join(this.stateDir, 'model_preference.json')
  }

  loadModelPreference() {
    try {
      const rec = JSON.parse(fs.readFileSync(this.modelPreferenceFile(), 'utf8'))
      // 兼容旧记录（{modelId, at} 无 reason）→ reason 缺省 null（仅能力匹配即采用的旧行为）
      // parsed：偏好文案→能力标签的解析缓存（{text, caps, model, at}）——跨重启复用，文案不变不重解析
      const parsed = rec?.parsed && typeof rec.parsed === 'object' && Array.isArray(rec.parsed.caps)
        ? { text: String(rec.parsed.text ?? ''), caps: rec.parsed.caps.map(String), model: rec.parsed.model ?? null, at: rec.parsed.at ?? null }
        : null
      return rec && typeof rec.modelId === 'string'
        ? {
            modelId: rec.modelId,
            reason: typeof rec.reason === 'string' && rec.reason.trim() !== '' ? rec.reason.trim() : null,
            at: rec.at ?? null,
            ...(parsed ? { parsed } : {})
          }
        : null
    } catch {
      return null
    }
  }

  saveModelPreference(rec) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.modelPreferenceFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8')
      fs.renameSync(tmp, this.modelPreferenceFile())
    } catch { /* 持久化失败不阻断（下次保存重试） */ }
  }

  /**
   * 设置/清除模型偏好（CLI `/cortex model-pref set|clear`、页面模型注册表"偏好"操作）：
   * 偏好模型在**符合条件**（active、能力匹配、质量目标 <0.9、非降级）时被路由**优先采用**
   *（preferred-session，优先级高于 config.defaultExecutorModel，低于 force_models）；跨重启持久化。
   * @param {string|null} modelId
   * @returns {{modelId: string|null, at: string|null}}
   */
  setModelPreference(modelId, reason) {
    if (modelId === null || modelId === undefined || String(modelId).trim() === '') {
      this._preferredModel = null
      this.saveModelPreference({ modelId: null, at: new Date().toISOString() })
      return { modelId: null, at: null }
    }
    const entry = this.model(String(modelId))
    if (!entry) throw new Error(`model not found: ${modelId}`)
    // 与 loadModelPreference 读取的持久化记录同形（{modelId, at}）——preferredModelId() 按记录对象取
    // .modelId；若存字符串（entry.id），同进程内取 .modelId 恒为 null → GET 与路由均"看不到"偏好
    // 偏好内容 reason（该模型适用哪些任务）——路由按此内容覆盖匹配（未覆盖则回退，见 routeNodeOne）
    const at = new Date().toISOString()
    const normReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null
    // 文案变化 → 旧的解析缓存失效（解析按文案缓存，文案不变不重解析）
    const prevParsed = this._preferredModel?.parsed ?? null
    const keepParsed = prevParsed && normReason && prevParsed.text === normReason ? { parsed: prevParsed } : {}
    this._preferredModel = { modelId: entry.id, reason: normReason, at, ...keepParsed }
    this.saveModelPreference({ modelId: entry.id, reason: normReason, at, ...keepParsed })
    // 录入文案即**异步触发一次低成本解析**（不阻塞设置动作；失败只告警，路由侧回退词元近似）
    if (normReason && !keepParsed.parsed) {
      Promise.resolve()
        .then(() => this.parsePreferenceCapabilities(normReason))
        .catch((error) => this.log.warn(`cortex: 偏好文案解析异常: ${error instanceof Error ? error.message : String(error)}`))
    }
    return { modelId: entry.id, at, reason: normReason }
  }

  /** 当前偏好模型 id（无 → null）。 */
  preferredModelId() {
    return this._preferredModel?.modelId ?? null
  }

  /** 偏好设置视图（控制台/CLI/工具）：模型 + 文案 + **文案解析出的能力标签**（低成本模型缓存）。 */
  preferenceView() {
    const rec = this._preferredModel
    if (!rec) return null
    const parsed = rec.parsed ?? null
    const curReason = this.preferenceReason()
    return {
      modelId: rec.modelId ?? null,
      reason: curReason,
      at: rec.at ?? null,
      parsedCaps: parsed && parsed.text === curReason ? parsed.caps.map(String) : [],
      parsedAt: parsed?.at ?? null,
      parseModel: parsed?.model ?? null,
      parseStale: Boolean(parsed && curReason && parsed.text !== curReason)
    }
  }

  // ─────────────────────── 偏好文案解析与选型仲裁（低成本模型，结果缓存） ───────────────────────
  //
  // 口径（用户明确要求）：
  //   ① 录入偏好文案时用**一次低成本模型**把文案解析成能力标签（写入偏好记录、跨重启缓存，文案不变不重解析）；
  //   ② 自动选型先走**词元近似**（零成本）；
  //   ③ 词元近似"未选到"（无候选命中）或"有多个"（并列无法定论）时，交**主模型**根据文案与候选能力自行选择
  //      （同样缓存：同文案 × 同候选集只问一次；失败/超时回退词元结果，绝不阻断执行）。

  /** 偏好文案→能力标签的解析缓存键（文案 + 能力目录版本，目录变化需重解析）。 */
  _prefParseKey(text) {
    return `${String(text ?? '').trim()}::${this.capabilityCatalog().length}`
  }

  /** 解析偏好文案所需模型：显式配置 > active 评估器 > 最便宜 active L1（禁用模型绝不调用）。 */
  preferenceParseModel() {
    const configured = this.config.preferenceParseModel ? this.activeModel(this.config.preferenceParseModel) : null
    return configured
      ?? this.activeEvaluatorModel()
      ?? this.models.filter((m) => m.status === 'active' && m.tier === 'L1')
        .sort((a, b) => (a.price?.inputPer1k ?? 9) - (b.price?.inputPer1k ?? 9))[0]
      ?? null
  }

  /**
   * 偏好选型仲裁（`executeOneNode` 执行前调用；独立方法便于单测，本身不含执行/记账逻辑）：
   * 词元近似"未选到/有多个"（router 标记 `preferenceUnresolved`/`preferenceAmbiguous`）时，
   * 交主模型按**偏好文案 + 候选能力**选定并覆盖路由结果（记 `preferenceArbitrated` 审计字段）；
   * 未启用/无输入/仲裁失败 → 原决策透传（绝不阻断执行）。
   * @returns {Promise<object>} 可能被覆盖的决策对象
   */
  async applyPreferenceArbitration(task, node, decision, ranked = [], parent = null) {
    if (this.config.preferenceArbitration === false) return decision
    if (!(decision?.preferenceUnresolved === true || decision?.preferenceAmbiguous === true)) return decision
    const scope = decision.preferenceAmbiguous === true
      ? ranked.filter((r) => (decision.preferenceCandidates ?? []).includes(r.model))
      : ranked
    const pick = await this.arbitratePreferenceChoice({ node, task, reason: this.preferenceReason(), candidates: scope, parent })
    if (!pick.modelId || !scope.some((r) => r.model === pick.modelId)) return decision
    this.log.info(`cortex: 节点 ${node?.id ?? '?'} 偏好选型由主模型裁定 → ${pick.modelId}${pick.reason ? `（${pick.reason}）` : ''}`)
    return {
      ...decision,
      chosen: pick.modelId,
      reason: `${decision.reason ?? ''}｜偏好选型仲裁（主模型 ${pick.by}${pick.cached ? ' 缓存' : ''}）`,
      preferenceArbitrated: { by: pick.by, cached: pick.cached, why: pick.reason, candidates: scope.map((r) => r.model) },
      preferenceUnresolved: false,
      preferenceAmbiguous: false
    }
  }

  /** 主模型（兜底：会话实际请求模型 → 注册表最强 active）——偏好选型仲裁用它。 */
  preferenceArbiterModel(parent = null) {
    const id = this.primaryModelId(parent)
    return id ? this.activeModel(id) : null
  }

  /**
   * 把偏好文案解析成**能力标签**（一次低成本模型调用，结果持久化在偏好记录里）。
   * 缓存命中（同文案）直接返回；模型不可用/解析失败 → 返回空标签（调用方回退词元近似，绝不阻断）。
   * @param {string|null} reason 偏好文案
   * @param {{force?:boolean, parent?:object}} [opts]
   * @returns {Promise<{caps:string[], model:string|null, cached:boolean, reason:string|null}>}
   */
  async parsePreferenceCapabilities(reason, opts = {}) {
    const text = String(reason ?? '').trim()
    if (text === '') return { caps: [], model: null, cached: false, reason: 'empty-text' }
    const rec = this._preferredModel
    const hit = rec?.parsed
    if (!opts.force && hit && hit.text === text && Array.isArray(hit.caps)) {
      return { caps: hit.caps.map(String), model: hit.model ?? null, cached: true, reason: null }
    }
    // 在途去重：设置偏好时的异步预解析与首次路由的懒解析可能同时发生——同文案只调一次模型
    if (!this._prefParseInflight) this._prefParseInflight = new Map()
    const running = this._prefParseInflight.get(text)
    if (!opts.force && running) return running
    const p = this._runPreferenceParse(text)
    this._prefParseInflight.set(text, p)
    try {
      return await p
    } finally {
      this._prefParseInflight.delete(text)
    }
  }

  /** 偏好文案解析实现（调用方 `parsePreferenceCapabilities` 负责缓存与在途去重）。 */
  async _runPreferenceParse(text) {
    const model = this.preferenceParseModel()
    if (!model || !this.ctx?.get?.('llm')) return { caps: [], model: null, cached: false, reason: 'no-model' }
    const catalog = this.capabilityCatalog().filter((c) => c !== 'all')
    const prompt = [
      'You map a user-written model-preference description to capability labels.',
      `Catalog: ${catalog.join(', ')}`,
      `Description (may be natural language): ${text.slice(0, 300)}`,
      'Return JSON only: {"capabilities": ["<label>", ...]} — 1-4 labels chosen EXACTLY from the catalog.',
      'If nothing fits, return {"capabilities": []}.'
    ].join('\n')
    try {
      const chat = await runChatCompletion(this.ctx, model, prompt, null, { maxTokens: 200, system: 'You pick capability labels for routing. Reply with JSON only.' })
      const parsed = chat?.output && typeof chat.output === 'object' ? chat.output : (parseJsonText(chat?.output ?? '') ?? {})
      const caps = (Array.isArray(parsed.capabilities) ? parsed.capabilities : [])
        .map((c) => String(c).trim())
        .filter((c) => c !== '' && catalog.includes(c))
        .slice(0, 4)
      // 记账（无任务归属的引擎内部调用：role=C / kind='preference-parse'，可观测且不污染任务成本）
      this.recordSCall(null, null, model, chat, 'preference-parse')
      // 写回偏好记录（跨重启缓存；文案不变不再解析）。文案已被用户改动 → 不覆盖（避免存下过期解析）
      if (this._preferredModel && this._preferredModel.reason === text) {
        this._preferredModel = { ...this._preferredModel, parsed: { text, caps, model: model.id, at: new Date().toISOString() } }
        this.saveModelPreference(this._preferredModel)
      }
      return { caps, model: model.id, cached: false, reason: null }
    } catch (error) {
      this.log.warn(`cortex: 偏好文案解析失败（回退词元近似）: ${error instanceof Error ? error.message : String(error)}`)
      return { caps: [], model: null, cached: false, reason: 'parse-failed' }
    }
  }

  /** 偏好解析结果视图（控制台/CLI 展示：文案解析出的能力标签与缓存状态）。 */
  preferenceParseView() {
    const rec = this._preferredModel
    const parsed = rec?.parsed ?? null
    return {
      text: rec?.reason ?? null,
      caps: Array.isArray(parsed?.caps) ? parsed.caps : [],
      parsedAt: parsed?.at ?? null,
      parseModel: parsed?.model ?? null,
      stale: Boolean(parsed && rec?.reason && parsed.text !== rec.reason)
    }
  }

  /**
   * 主模型选型仲裁（偏好"未选到/多个"时）：让主模型根据**偏好文案 + 候选能力**自行选择。
   * 仅在偏好适用且词元近似无法定论时调用；结果按 (文案, 候选集, 任务类型) 缓存（同场景只问一次）。
   * @returns {Promise<{modelId:string|null, by:string|null, reason:string|null, cached:boolean}>}
   */
  async arbitratePreferenceChoice({ node, task = null, reason = null, candidates = [], parent = null }) {
    const text = String(reason ?? '').trim()
    const ids = candidates.map((c) => String(c.model ?? c.id ?? '')).filter(Boolean)
    if (text === '' || ids.length === 0) return { modelId: null, by: null, reason: 'no-input', cached: false }
    if (!this._prefArbitration) this._prefArbitration = new Map()
    const key = [text, node?.taskType ?? '', ids.join('|')].join('::')
    const cached = this._prefArbitration.get(key)
    if (cached) return { ...cached, cached: true }
    const model = this.preferenceArbiterModel(parent)
    if (!model || !this.ctx?.get?.('llm')) return { modelId: null, by: null, reason: 'no-arbiter', cached: false }
    const need = (node?.capabilities ?? []).join('/') || 'general'
    const options = candidates.slice(0, 12).map((c) => {
      const m = this.model(c.model ?? c.id) ?? {}
      return `- ${c.model ?? c.id}｜能力: ${(m.capabilities ?? []).join('/') || '-'}｜质量 ${m.defaultQuality ?? '-'}｜单价 $${m.price?.inputPer1k ?? '-'}/1K`
    })
    const prompt = [
      '用户为子模型设置了偏好，并写下了它适用哪些任务（文案）。',
      `偏好文案: ${text}`,
      `本节点: task_type=${node?.taskType ?? '-'}｜所需能力: ${need}｜目标: ${String(node?.goal ?? '').slice(0, 120)}`,
      '候选模型（均已满足节点所需能力）:',
      ...options,
      '请选择**最适合该文案描述场景**的一个候选。只回 JSON: {"model": "<候选 id>", "why": "<20字内>"}'
    ].join('\n')
    try {
      const chat = await runChatCompletion(this.ctx, model, prompt, null, { maxTokens: 200, system: 'You pick one model id from the given list. Reply with JSON only.' })
      const parsed = chat?.output && typeof chat.output === 'object' ? chat.output : (parseJsonText(chat?.output ?? '') ?? {})
      this.recordSCall(null, null, model, chat, 'preference-pick')
      const picked = ids.includes(String(parsed.model ?? '')) ? String(parsed.model) : null
      const out = { modelId: picked, by: model.id, reason: parsed.why ? String(parsed.why).slice(0, 60) : null, cached: false }
      if (picked) this._prefArbitration.set(key, out)
      return out
    } catch (error) {
      this.log.warn(`cortex: 偏好选型仲裁失败（回退词元结果）: ${error instanceof Error ? error.message : String(error)}`)
      return { modelId: null, by: null, reason: 'arbitrate-failed', cached: false }
    }
  }

  // ─────────────────────── 兜底执行模型（子模型不可用时的最后一道） ───────────────────────
  //
  // 语义（用户明确口径）：
  //   ① 子Agent 的执行模型**先按当前任务所需能力**在注册表里自动匹配可用模型（动态路由，本函数不参与）；
  //   ② 一个都匹配不到（无候选）→ **直接报错**（不静默降级到不匹配的模型）；
  //   ③ 若**已启用兜底模型** → ②改为使用兜底模型执行（仍无可用兜底 → 报错，绝不硬编造）；
  //   ④ 兜底模型 id = 配置 `defaultExecutorModel`（缺省 = **主模型**：会话实际请求的模型，退回注册表最强 active）。
  // 与"模型偏好 ★（preferredModel）"是两件事：偏好是用户首选的**第一顺位**，兜底是**最后一道**。

  /** 兜底设置持久化文件（跨重启保留；缺省关闭）。 */
  executorFallbackFile() {
    return path.join(this.stateDir, 'executor_fallback.json')
  }

  /** 读取兜底设置：文件缺失/损坏 → 用配置缺省（executorFallback 缺省 false = 不启用）。 */
  loadExecutorFallback() {
    const dflt = { enabled: this.config.executorFallback === true, modelId: null, at: null }
    try {
      const rec = JSON.parse(fs.readFileSync(this.executorFallbackFile(), 'utf8'))
      if (!rec || typeof rec !== 'object') return dflt
      return {
        enabled: rec.enabled === true,
        modelId: typeof rec.modelId === 'string' && rec.modelId.trim() !== '' ? rec.modelId : null,
        at: rec.at ?? null
      }
    } catch {
      return dflt
    }
  }

  saveExecutorFallback(rec) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.executorFallbackFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8')
      fs.renameSync(tmp, this.executorFallbackFile())
    } catch { /* 持久化失败不阻断（内存值仍生效，下次保存重试） */ }
  }

  /**
   * 主模型 id（兜底模型缺省值）：会话**最后实际请求**的模型（request/header，最真实）>
   * 会话创建快照（options.model）> 注册表最强 active（strongestOf）。全无 → null。
   * @param {object|null} parent 会话上下文
   */
  primaryModelId(parent = null) {
    const or = parent?.options?.model ?? parent?.agent?.options?.model ?? null
    // 分支：rc.5 无 .events → 兼容层取快照；用于解析会话最后真实请求模型（primary/fallback 判定的权威来源）
    const ev = sessionEventsOf(parent?.session)
    if (Array.isArray(ev)) {
      for (let i = ev.length - 1; i >= 0; i--) {
        const e = ev[i]
        if (e?.type !== 'request/header') continue
        const h = e.data?.header
        const m = typeof h?.model === 'string' && h.model ? h.model : (typeof h?.config?.model === 'string' && h.config.model ? h.config.model : null)
        if (m) return this._registryIdOf(m)
      }
    }
    if (typeof or === 'string' && or) return this._registryIdOf(or)
    return this.strongestOf()?.model?.id ?? null
  }

  /** header 存 provider-owned id（如 Qwythos-9B-GGUF），注册表 id 常带前缀 → 后缀匹配归一。 */
  _registryIdOf(id) {
    const key = String(id ?? '')
    if (!key) return null
    if (this.model(key)) return key
    const hit = this.models.find((m) => m.id === key || m.id.endsWith('/' + key) || key.endsWith('/' + m.id))
    return hit?.id ?? key
  }

  /**
   * 兜底模型条目（未启用 → null；enabled 但主模型/指定模型不可用 → null，由调用方明确报错）。
   * @param {object|null} parent 会话上下文（解析"主模型"用）
   * @returns {object|null} 模型条目
   */
  executorFallbackModel(parent = null) {
    const rec = this._executorFallback ?? this.loadExecutorFallback()
    if (rec.enabled !== true) return null
    const id = rec.modelId ?? this.primaryModelId(parent)
    return id ? this.activeModel(id) : null
  }

  /** 兜底设置视图（控制台/CLI：是否启用、指向哪个模型、解析结果与来源）。 */
  executorFallbackView(parent = null) {
    const rec = this._executorFallback ?? this.loadExecutorFallback()
    const model = this.executorFallbackModel(parent)
    return {
      enabled: rec.enabled === true,
      modelId: rec.modelId,
      // 解析结果（启用时才解析；未启用 → null，避免"看起来在用"）
      resolvedModelId: rec.enabled ? (model?.id ?? null) : null,
      source: rec.modelId ? 'configured' : 'primary',
      primaryModelId: this.primaryModelId(parent),
      available: model != null,
      at: rec.at
    }
  }

  /**
   * 设置兜底模型（控制台/CLI）：enabled 开关 + 指向模型（null = 用主模型）。
   * 启用时**立即校验**解析结果可用（模型不存在/被禁用 → 报错，绝不存下一个永远不可用的兜底）。
   * @param {{enabled?:boolean, modelId?:string|null}} patch
   */
  setExecutorFallback(patch = {}, parent = null) {
    const prev = this._executorFallback ?? this.loadExecutorFallback()
    const enabled = patch.enabled === undefined ? prev.enabled === true : patch.enabled === true
    let modelId = prev.modelId
    if (patch.modelId !== undefined) {
      const raw = patch.modelId === null ? '' : String(patch.modelId).trim()
      if (raw === '') modelId = null
      else {
        const entry = this.model(raw)
        if (!entry) throw new Error(`model not found: ${raw}`)
        if (entry.status !== 'active') throw new Error(`model not active: ${raw}（兜底模型必须是可用模型）`)
        modelId = entry.id
      }
    }
    const next = { enabled, modelId, at: new Date().toISOString() }
    this._executorFallback = next
    this.saveExecutorFallback(next)
    // 启用即校验：解析不到可用兜底（例如主模型未注册/被禁用）→ 明确报错（状态已落库，由调用方决定是否回滚）
    if (enabled && !this.executorFallbackModel(parent)) {
      const id = modelId ?? this.primaryModelId(parent)
      throw new Error(`兜底模型不可用：${id ?? '主模型未解析'}（模型未注册或已被禁用）——请改选可用模型或关闭兜底`)
    }
    return this.executorFallbackView(parent)
  }

  /**
   * 子模型解析（执行前，唯一入口）：能力匹配的**可用**模型（路由候选序）> 兜底模型（启用时）> null。
   * 解决两类"子模型不可用"：① 路由零候选（无能力匹配模型）；② 选定模型被禁用/动态发现清除。
   * 返回 null 时调用方必须**直接报错**（绝不静默降级到不匹配的模型）。
   * @param {object} node 节点（capabilities 决定"所需能力"）
   * @param {{chosen?:string,reason?:string}|null} decision 路由决策
   * @param {Array<{model:string}>} ranked 路由候选（已按能力/风险/预算过滤，按效用排序）
   * @param {object|null} parent 会话上下文（兜底=主模型时用）
   * @returns {{model:object|null, source:string, considered:string[]}}
   */
  resolveExecutorModel(node, decision, ranked = [], parent = null) {
    const ids = [decision?.chosen, ...(ranked ?? []).map((r) => r?.model)].filter(Boolean)
    const considered = [...new Set(ids)]
    for (const id of considered) {
      const m = this.activeModel(id)
      if (!m) continue
      return { model: m, source: id === decision?.chosen ? 'routed' : 'capability-rematch', considered }
    }
    const fb = this.executorFallbackModel(parent)
    if (fb) return { model: fb, source: 'executor-fallback', considered }
    return { model: null, source: 'none', considered }
  }

  /** 子模型不可用时的诊断文案（统一口径：说明所需能力、候选情况与兜底是否启用）。 */
  noExecutorModelDiagnostic(node, decision, parent = null) {
    const caps = (node?.capabilities ?? []).join('/') || 'general'
    const fb = this._executorFallback ?? this.loadExecutorFallback()
    const fbNote = fb.enabled
      ? `兜底模型已启用但不可用（${(fb.modelId ?? this.primaryModelId(parent)) ?? '主模型未解析'} 未注册或被禁用）`
      : '兜底模型未启用（控制台「模型」页可开启）'
    return `子模型不可用：节点 ${node?.id ?? '?'} 所需能力 [${caps}] 在模型注册表中无可用模型`
      + `（路由候选 ${decision?.chosen ? decision.chosen : 0} 个，reason=${decision?.reason ?? '?'}）——${fbNote}`
  }

  // ─────────────────────── L0 能力库（AI 生成/积累/先查后建） ───────────────────────

  l0File() {
    return path.join(this.stateDir, 'l0_capabilities.json')
  }

  loadL0Capabilities() {
    try {
      const rec = JSON.parse(fs.readFileSync(this.l0File(), 'utf8'))
      return Array.isArray(rec?.capabilities) ? rec.capabilities : []
    } catch {
      return []
    }
  }

  saveL0Capabilities() {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.l0File()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ capabilities: this._l0Capabilities ?? [] }, null, 2), 'utf8')
      fs.renameSync(tmp, this.l0File())
    } catch { /* 持久化失败不阻断（下次保存重试） */ }
  }

  /** L0 能力列表（活动优先、uses 降序）。 */
  l0List() {
    const arr = [...(this._l0Capabilities ?? [])]
    return arr.sort((a, b) => Number(b.uses ?? 0) - Number(a.uses ?? 0) || String(a.id).localeCompare(String(b.id)))
  }

  l0SummaryPayload() {
    return l0Summary(this._l0Capabilities ?? [])
  }

  /**
   * L0 能力 API（cortex_l0 工具 / CLI / 页面共享）：
   * list | show {id} | add {name, code, description?, keywords?, sampleInput?, sampleOutput?} |
   * remove {id} | generate {goal?, input?, output_schema?, task_id?, node_id?} | run {id, input}。
   * add/run 均经完整校验（编译/禁词/超时/确定性/样例/schema）——未验证代码绝不入库/执行。
   */
  /**
   * L0→评测用例联动：L0 能力（add/generate 成功）把样本输入/期望输出自动登记为评测用例——
   * 确定性产物成为模型评测素材（该用例参与下次 cortex_evaluate，验证模型输出 vs 确定性预期）。幂等：同 goal 已存在则跳过。
   */
  registerL0EvalCase(spec) {
    try {
      if (!spec || !spec.id) return null
      const goal = 'L0 能力校验: ' + spec.id
      const user = this.loadUserEvalCases()
      // 幂等：同 id（goal）或同能力名（l0Name——重 add 同名会生成新 id，仍视为同一能力）已登记则跳过
      if (user.some((c) => c.goal === goal || (c.l0Name && c.l0Name === spec.name))) return null
      this.saveUserEvalCases([
        ...user,
        { id: newId('ec'), at: new Date().toISOString(), input: spec.sampleInput ?? null, goal, l0Name: spec.name ?? null, task_type: 'l0_validation', capability: ['structured_extraction'], expected: spec.sampleOutput ?? null, output_schema: spec.output_schema ?? null, capabilityInferred: false, origin: 'l0' }
      ])
      return goal
    } catch { return null }
  }

  async l0Api(action, args = {}) {
    const now = new Date().toISOString()
    switch (action) {
      case 'list':
        return { ok: true, capabilities: this.l0List(), summary: this.l0SummaryPayload() }
      case 'show': {
        const spec = this._l0Capabilities.find((s) => s.id === args.id)
        if (!spec) throw new Error('L0 capability not found: ' + args.id)
        return { ok: true, capability: spec }
      }
      case 'add': {
        const name = String(args.name ?? '').trim()
        if (!name) throw new Error('L0 add: name 必填')
        // 完整校验（决定 add 是否放行——未验证代码不入库）
        validateL0Candidate({ code: args.code, sampleInput: args.sampleInput, sampleOutput: args.sampleOutput, outputSchema: args.output_schema })
        const base = slugOf(name)
        let id = 'l0-' + base
        let i = 2
        while (this._l0Capabilities.some((s) => s.id === id)) id = 'l0-' + base + '-' + i++
        const spec = {
          id, name, description: String(args.description ?? '').trim(),
          keywords: Array.isArray(args.keywords) ? args.keywords.map(String).filter(Boolean).slice(0, 20) : [],
          code: String(args.code ?? ''), sampleInput: args.sampleInput ?? null, sampleOutput: args.sampleOutput ?? null,
          output_schema: args.output_schema ?? null,
          version: 1, createdAt: now, updatedAt: now, uses: 0, failures: 0, savedCost: 0, createdBy: 'manual', disabled: false
        }
        this._l0Capabilities.push(spec)
        this.saveL0Capabilities()
        this.registerL0EvalCase(spec) // L0 产物→评测用例（幂等；失败不阻断）
        return { ok: true, capability: spec, validated: true }
      }
      case 'remove': {
        const before = this._l0Capabilities.length
        this._l0Capabilities = this._l0Capabilities.filter((s) => s.id !== args.id)
        if (this._l0Capabilities.length === before) throw new Error('L0 capability not found: ' + args.id)
        this.saveL0Capabilities()
        return { ok: true, removed: args.id }
      }
      case 'generate': {
        const node = {
          id: 'l0-gen', goal: String(args.goal ?? ''), taskType: 'compute',
          input: args.input ?? null, output_schema: args.output_schema ?? null
        }
        const task = args.task_id ? this.store.get('tasks', args.task_id) : null
        // 生成依赖 llm（异步；校验通过才入库）
        const gen = await this.generateL0(node, task ?? null)
        if (gen.ok) return { ok: true, capability: gen.spec, source: gen.source, validated: true }
        throw new Error('L0 generate 失败: ' + gen.error)
      }
      case 'run': {
        const spec = this._l0Capabilities.find((s) => s.id === args.id)
        if (!spec) throw new Error('L0 capability not found: ' + args.id)
        // 分支：未显式给 input 时用入库时的 sampleInput（CLI 试运行旧实现恒传 null，需数组/对象的能力必报错）；
        // 显式 input 即使为 null 也按调用方意图执行，不覆盖。
        const runInput = args.input !== undefined ? args.input : (spec.sampleInput !== undefined ? spec.sampleInput : null)
        const out = runL0(spec, runInput) // 校验/超时/确定性内建
        spec.uses = (spec.uses ?? 0) + 1
        spec.updatedAt = now
        spec.savedCost = Math.round(((spec.savedCost ?? 0) + 0.000002) * 1e6) / 1e6 // 估算节省（每次≈1 次本地工具模型调用）
        this.saveL0Capabilities()
        return { ok: true, output: out, capability: { id: spec.id, name: spec.name, uses: spec.uses } }
      }
      default:
        throw new Error('L0 action 非法: ' + action)
    }
  }

  /**
   * AI 生成 L0 能力（运行中生成、积累优化）：最强模型单轮 chat 产出纯函数代码 →
   * validateL0Candidate（禁词/编译/超时/样例/schema/确定性）→ 通过才入库（version 演进：同名替换版本+1）。
   * 校验失败明确报错（不执行未验证代码）；可复用已有能力时返回 {reuse: id}（避免重复积累）。
   * @returns {{ok: boolean, spec?: object, source?: string, error?: string}}
   */
  async generateL0(node, task = null) {
    const { model, source: modelSource } = this.strongestOf()
    // S 档配额门控——超限拒绝生成（可换用内置 ops 或人工 add），绝不产生无预算调用
    if (model && this.sTierGate(task, node?.id).ok === false && isSTier(model)) {
      return { ok: false, error: 'S 档配额超限——L0 生成暂不可用（可人工 /cortex l0 add 或改用内置 compute 规格）' }
    }
    if (!model || !this.ctx?.get?.('llm')) return { ok: false, error: '无可用最强模型/llm——L0 无法生成（可人工 add）' }
    const existing = this.l0List().slice(0, 12)
      .map((s) => `- ${s.id} (${s.name}): ${(s.description ?? '').slice(0, 80)}`).join('\n') || '（空）'
    const sample = node?.input !== undefined && node?.input !== null ? JSON.stringify(node.input).slice(0, 800) : 'null'
    const prompt = [
      'You are a tool engineer. Write ONE pure JavaScript function `run(input)` that deterministically transforms the JSON input.',
      'Task: ' + String(node?.goal ?? ''),
      'Input example: ' + sample + '（input 为 JSON 值；无输入时为 null）',
      'Output must be JSON-safe (plain objects/arrays/numbers/strings/booleans/null).',
      (node?.output_schema ? 'Output schema (must satisfy): ' + JSON.stringify(node.output_schema).slice(0, 800) : ''),
      'RULES: synchronous pure function; NO import/require/process/Date/Math.random/async/network/files/timers (deterministic & sandboxed); no side effects; <= 80 lines; only input -> output.',
      'If the task is NOT a deterministic data transformation, or you cannot write it safely, respond with {"error":"reason"}.',
      'If an existing L0 capability already covers this task, respond with {"reuse":"<existing id>"} (do NOT duplicate).',
      'EXISTING capabilities (reuse if possible):\n' + existing,
      'Reply with ONLY the function source (no markdown fences, no prose), e.g.: function run(input){ return {count: Array.isArray(input)? input.length : 0} }'
    ].join('\n')
    // raw 模式：生成器产出纯函数源码（非 JSON 契约）——JSON 模式会把代码文本判为"非 JSON 对象"
    // maxTokens 放宽（2048 会在 deepseek 推理链上触顶：98 in / 2048 out 全被 reasoning 吃掉，正文缺失——实机定位）
    const chat = await runChatCompletion(this.ctx, model, prompt, null, { raw: true, maxTokens: 8192, system: 'You are a tool engineer. Reply with ONLY the plain JavaScript function source — NO reasoning, NO prose, NO markdown fences. Keep the function under 40 lines.' })
    // 记账（；统一 recordSCall）：生成调用真实成本无论成败都入流水（S 档配额依据 + 审计）
    this.recordSCall(task?.id ?? null, node?.id ?? null, model, chat, 'l0-generate')
    if (!chat.ok) return { ok: false, error: 'L0 生成输出解析失败——' + (chat.error ?? '') }
    let payload = chat.output
    if (typeof payload === 'string') {
      // 纯代码；若为 JSON（reuse/error 契约）尝试解析
      const t = payload.trim()
      if (t.startsWith('{')) { try { payload = JSON.parse(t) } catch { payload = unwrapFence(payload) } } else payload = unwrapFence(payload)
    }
    if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
      if (typeof payload.reuse === 'string') {
        const spec = this._l0Capabilities.find((s) => s.id === payload.reuse)
        if (spec) return { ok: true, spec, source: 'reuse' }
      }
      if (typeof payload.error === 'string') return { ok: false, error: payload.error }
      // 模型常以 {"code":"function run(...)..."} 返回（带说明/名字包装）——显式键（含常见别名）接受
      for (const k of ['code', 'function', 'implementation', 'impl', 'source', 'js', 'javascript', 'script', 'definition', 'answer', 'fn']) {
        if (typeof payload[k] === 'string' && /function\s+run\s*\(/.test(payload[k])) { payload = unwrapFence(payload[k]); break }
      }
      // 递归兜底：包装键名不可枚举（任意嵌套含 function run( 的字符串）——确定性取第一个命中
      if (typeof payload !== 'string') {
        const hit = findRunFn(payload)
        payload = hit ? unwrapFence(hit) : ''
      }
      if (typeof payload !== 'string') payload = '' // 其它对象：非契约 → 拒绝
    }
    const code = String(payload ?? '').trim()
    if (!code) {
      // 诊断：模型原始返回（前 200 字符）+ 流块类型（空流/文本块类型异常可一眼定位）
      const snippet = String(chat.output ?? '').replace(/\s+/g, ' ').slice(0, 200)
      const cts = Array.isArray(chat.chunkTypes) ? '；chunkTypes: ' + chat.chunkTypes.join(',') : ''
      return { ok: false, error: 'L0 生成产出为空（非可用代码/reuse/error 契约；模型返回: ' + snippet + cts + '）' }
    }
    let validated
    try {
      validated = validateL0Candidate({ code, sampleInput: node?.input, sampleOutput: null, outputSchema: node?.output_schema })
    } catch (e) {
      return { ok: false, error: 'L0 校验失败（未入库）——' + (e instanceof Error ? e.message : String(e)) }
    }
    const name = String(node?.goal ?? 'l0-tool').slice(0, 40)
    const base = slugOf(name)
    // 同名能力 → 版本演进（version+1，优化积累）；异名撞 id → 序号后缀（不误升版本）
    let id = 'l0-' + base
    let seq = 2
    let spec = this._l0Capabilities.find((s) => s.id === id)
    while (spec && String(spec.name ?? '') !== name) { id = 'l0-' + base + '-' + seq++; spec = this._l0Capabilities.find((s) => s.id === id) }
    const now = new Date().toISOString()
    // 关键词仅取自 goal（taskType 会引入 statistics/general 等泛词造成跨任务误匹配——如"statistics"命中任意统计节点）
    const L0_STOPWORDS = new Set(['statistics', 'general', 'compute', 'task', 'l0', 'tool', '数据处理', '统计', '任务', '计算', '通用', '计数', '分类'])
    const keywords = [...termsOf(String(node?.goal ?? ''))].filter((t) => !L0_STOPWORDS.has(t)).slice(0, 12)
    if (spec) {
      // 版本演进：同 id 同 name 新 code → version+1（uses/统计保留，错误清零）
      spec = { ...spec, code, version: (spec.version ?? 1) + 1, updatedAt: now, disabled: false, lastError: null, keywords: keywords.length > 0 ? keywords : (spec.keywords ?? []) }
      this._l0Capabilities[this._l0Capabilities.findIndex((s) => s.id === id)] = spec
    } else {
      spec = {
        id, name, description: 'AI 生成（运行中积累）: ' + String(node?.goal ?? '').slice(0, 80),
        keywords,
        code, sampleInput: node?.input ?? null, sampleOutput: null,
        output_schema: node?.output_schema ?? null,
        version: 1, createdAt: now, updatedAt: now, uses: 0, failures: 0, savedCost: 0, createdBy: 'ai', disabled: false
      }
      this._l0Capabilities.push(spec)
    }
    this.saveL0Capabilities()
    this.registerL0EvalCase(spec) // AI 生成产物→评测用例（幂等；失败不阻断）
    return { ok: true, spec, source: 'ai-generated', model: model.id, modelSource, validated: true, sampleCheck: validated.output !== undefined, reused: false }
  }

  /**
   * L0 节点执行（type:'compute' + l0 声明）：
   * 执行时先检查 L0 是否已存在（id > 关键词匹配）→ 存在直接引擎执行（零成本）；
   * 不存在且允许生成（node.auto_l0 !== false 且 config.l0AutoGenerate）→ AI 生成 → 校验 → 入库 → 执行；
   * 生成/校验失败 → 节点 failed（诊断可审计，恢复引擎可 switch/decompose/人工 add）。
   */
  async runL0Node(task, node, parent, args = {}) {
    const startedAt = Date.now()
    let input
    try { input = this.resolveComputeInput(node, task) } catch (e) { return this.failL0Node(task, node, 'l0-input: ' + (e instanceof Error ? e.message : String(e)), startedAt) }
    // ① 先检查已存在——**显式 l0 请求优先精确匹配（id/名称别名），绝不静默重绑到关键词命中的其它能力**
    //    （实机：显式 'dedup-list' 曾被 '统计' 泛词覆盖匹配到数组长度能力）；
    //    显式缺失且允许 → 生成（积累）；无显式 l0 → 关键词命中（先查后建）
    const explicitL0 = typeof node.l0 === 'string' && node.l0.trim() !== ''
    const exactHit = explicitL0 ? this._l0Capabilities.find((s) => s.id === node.l0.trim() || String(s.name ?? '').trim() === node.l0.trim()) ?? null : null
    let hit = exactHit ? { spec: exactHit, source: 'id' } : (explicitL0 ? null : matchL0(this._l0Capabilities ?? [], node))
    let generated = null
    if (!hit && explicitL0 && node.auto_l0 !== false && this.config.l0AutoGenerate !== false) {
      const gen = await this.generateL0(node, task)
      if (gen.ok) { hit = { spec: gen.spec, source: gen.source === 'reuse' ? 'reuse' : 'generated' }; generated = gen }
      else {
        const msg = 'L0 生成失败: ' + gen.error
        return this.failL0Node(task, node, msg, startedAt, { reason: msg, generate: true })
      }
    }
    if (!hit) {
      // 指引文案与命令面一致（B9）：CLI 无 add 子命令（add 仅经 cortex_l0 工具）——指向 generate/工具/已有 id
      return this.failL0Node(task, node, 'l0: 无匹配能力（node.l0="' + (node.l0 ?? '') + '"）——请 /cortex l0 generate 或通过 cortex_l0 工具 add，或设置 node.l0 为已有 id', startedAt)
    }
    const spec = hit.spec
    let out
    try {
      out = runL0(spec, input)
    } catch (e) {
      // 失败统计：连续 N 次失败自动禁用（劣质能力不再积累误导）
      spec.failures = (spec.failures ?? 0) + 1
      if (spec.failures >= L0_DISABLE_AFTER_FAILURES) { spec.disabled = true; spec.lastError = String(e.message ?? e) }
      this.saveL0Capabilities()
      return this.failL0Node(task, node, 'l0-run: ' + (e instanceof Error ? e.message : String(e)), startedAt)
    }
    spec.uses = (spec.uses ?? 0) + 1
    spec.failures = 0
    spec.lastError = null
    spec.updatedAt = new Date().toISOString()
    spec.savedCost = Math.round(((spec.savedCost ?? 0) + 0.000002) * 1e6) / 1e6
    this.saveL0Capabilities()
    const ok = jsonSafe(out)
    const selfCheck = { confidence: 1, completed: 1, missing: 0 }
    const quality = ok ? selfCheckQuality(selfCheck) : null
    const now = new Date().toISOString()
    this.store.append('attempts', {
      id: newId('att'), taskId: task.id, nodeId: node.id,
      model: 'engine-l0', tier: 'L0', role: ROLES.L0,
      stopReason: ok ? 'completed' : 'error', status: 'complete',
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      gate0: { ok: true, violations: [] }, selfCheck, gate: null, failureType: null, reason: null,
      upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0,
      kind: 'l0', l0Id: spec.id, l0Source: hit.source
    })
    this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'l0', model: 'engine-l0', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
    this.store.update('nodes', {
      ...node, status: 'complete', attemptId: null, finalModel: 'engine-l0',
      resultValue: out, quality: quality ?? null, qualityScore: quality ? asQualityScore(quality) : null,
      quality_source: 'engine', l0: spec.id, l0Source: hit.source,
      statistics: { kind: 'l0', capability: spec.id, version: spec.version, uses: spec.uses, source: hit.source, generated: generated ? { version: spec.version } : null, latencyMs: Date.now() - startedAt }
    })
    return {
      nodeId: node.id, status: 'complete', cost: 0, usage: null, value: out,
      latencyMs: Date.now() - startedAt, fromCache: false,
      l0: { id: spec.id, version: spec.version, source: hit.source, generated: !!generated, uses: spec.uses }
    }
  }

  /** L0 节点失败留痕（调用方 runL0Node 内部使用）：attempt(kind=l0, role=L0, cost=0) + 节点 failed。 */
  failL0Node(task, node, message, startedAt, extra = {}) {
    const now = new Date().toISOString()
    this.store.append('attempts', {
      id: newId('att'), taskId: task.id, nodeId: node.id,
      model: 'engine-l0', tier: 'L0', role: ROLES.L0,
      stopReason: 'error', status: 'failed',
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      gate0: { ok: false, violations: [message] }, selfCheck: null, gate: null,
      failureType: FAILURE_TYPES.QUALITY_FAILURE, reason: message,
      upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0,
      kind: 'l0', l0Id: node.l0 ?? null, cause: extra.reason ?? null
    })
    this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'l0', model: 'engine-l0', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
    this.store.update('nodes', { ...node, status: 'failed', attemptId: null, finalModel: null, failureType: FAILURE_TYPES.QUALITY_FAILURE, failureReason: message })
    return { nodeId: node.id, status: 'failed', cost: 0, latencyMs: Date.now() - startedAt, reason: message }
  }


  /** 当前偏好内容（适用场景说明；无 → null）。 */
  preferenceReason() {
    return this._preferredModel?.reason ?? null
  }

  /** 完整偏好记录（{modelId, reason, at} 或 null）——页面/CLI 展示。 */
  preference() {
    return this._preferredModel ? { ...this._preferredModel } : null
  }

  /**
   * 触发偏好文案解析（CLI `/cortex model-pref parse`、控制台"重新解析"）：强制重新解析当前文案并返回结果。
   * 用途：能力目录变化、换了解析模型、或首次解析失败后重试。
   */
  async reparsePreference(reason = null) {
    const text = String(reason ?? this.preferenceReason() ?? '').trim()
    if (text === '') return { ok: false, error: '未设置偏好文案（先 /cortex model-pref set <id> <文案>）' }
    const r = await this.parsePreferenceCapabilities(text, { force: true })
    const view = this.preferenceParseView()
    return { ok: r.caps.length > 0 || r.reason === null, ...r, view }
  }

  // ─────────────────────── 路由权重学习（学习链③：效用函数权重更新） ───────────────────────

  routingWeightsFile() {
    return path.join(this.stateDir, 'routing_weights.json')
  }

  loadRoutingWeights() {
    try {
      return JSON.parse(fs.readFileSync(this.routingWeightsFile(), 'utf8'))
    } catch {
      return null
    }
  }

  saveRoutingWeights(data) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.routingWeightsFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
      fs.renameSync(tmp, this.routingWeightsFile())
    } catch {
      /* 持久化失败不影响本次路由（下次启动回退基线权重） */
    }
  }

  /** 当前生效权重（mode 匹配才应用：学习按模式隔离，避免 costFirst 学到 qualityFirst 偏差）。 */
  _routingWeightsFor(mode) {
    const stored = this._routingWeights ?? this.loadRoutingWeights()
    return stored && stored.mode === mode && stored.weights ? stored.weights : null
  }

  /** 应用拟合权重（record prev 供回滚；审计链保留最近 20 条）。 */
  setRoutingWeights(mode, weights, source = 'cli') {
    const w = {}
    for (const k of WEIGHT_KEYS) {
      const v = Number(weights?.[k])
      if (!Number.isFinite(v)) throw new Error(`权重字段 ${k} 缺失或非法`)
      w[k] = Math.round(Math.max(0, v) * 100) / 100
    }
    const cur = this.loadRoutingWeights()
    const appliedAt = new Date().toISOString()
    const next = {
      mode, weights: w, appliedAt, source,
      prev: cur?.weights ? { mode: cur.mode, weights: cur.weights, appliedAt: cur.appliedAt, source: cur.source } : null,
      audit: [...(cur?.audit ?? []).slice(-19), { mode, weights: w, appliedAt, source }]
    }
    this.saveRoutingWeights(next)
    this._routingWeights = next
    return next
  }

  /** 回滚上一次应用（prev 为最后一次 setRoutingWeights 的快照；首应用无 prev → 回该模式基线）。 */
  rollbackRoutingWeights() {
    const cur = this._routingWeights ?? this.loadRoutingWeights()
    if (!cur?.prev) {
      // 首次应用后回滚 → 恢复 ROUTING_MODES 基线（比"报错"更有用：一键回到出厂权重）
      const baseline = { ...(ROUTING_MODES[cur?.mode ?? 'balanced']?.weights ?? ROUTING_MODES.balanced.weights) }
      const next = {
        mode: cur?.mode ?? 'balanced', weights: baseline, appliedAt: new Date().toISOString(), source: 'baseline-reset',
        prev: cur?.weights ? { mode: cur.mode, weights: cur.weights, appliedAt: cur.appliedAt, source: cur.source } : null,
        audit: [...(cur?.audit ?? []).slice(-19), { mode: cur?.mode ?? 'balanced', weights: baseline, appliedAt: new Date().toISOString(), source: 'baseline-reset' }]
      }
      this.saveRoutingWeights(next)
      this._routingWeights = next
      return next
    }
    const next = {
      ...cur.prev,
      prev: { mode: cur.mode, weights: cur.weights, appliedAt: cur.appliedAt, source: cur.source },
      audit: [...(cur.audit ?? []).slice(-19), { mode: cur.prev.mode, weights: cur.prev.weights, appliedAt: new Date().toISOString(), source: 'rollback' }]
    }
    this.saveRoutingWeights(next)
    this._routingWeights = next
    return next
  }

  /**
   * 路由决策样本记录（settlePolicy 接线）：按 nodeId join attempts×usage×注册表，
   * 记录路由时特征（预估质量/成功率/风险适配/成本/延迟/失败率）与真实产出（完成×质量）。
   * 剔除：precheck 失败、缓存命中（无真实调用）、degraded 任务（候选被硬过滤、评分失真）。
   * 保留最近 2000 条（compact 收敛——学习取近期样本更贴近当前模型状态）。
   */
  recordRoutingSamples(task, nodes, attempts) {
    try {
      const taskType = task.profile?.task_type ?? 'unknown'
      const domain = task.profile?.domain ?? null
      const mode = this.config.routingMode
      const maxTokens = Number(task.profile?.expected_output_tokens) || 2000
      const samples = []
      // 分支：settlePolicy 幂等重试/强流水线再沉淀会重复采样——同 taskId+nodeId 只记一次，
      // 防止单任务刷满 MIN_SAMPLES 生成有偏权重建议。
      const existingKeys = new Set(this.store.load('routing_samples').map((s) => `${s.taskId}|${s.nodeId}`))
      for (const n of nodes) {
        if (task.degraded === true) continue
        if (existingKeys.has(`${task.id}|${n.id}`)) continue
        const nodeAttempts = (attempts ?? []).filter((a) => a.nodeId === n.id && a.precheck !== true)
        if (nodeAttempts.length === 0) continue
        // 全部缓存命中 → 无真实产出信号，跳过
        const real = nodeAttempts.filter((a) => a.fromCache !== true)
        const chosen = real[0] ?? null
        if (!chosen) continue
        const model = this.model(chosen.model)
        if (!model) continue
        const usageRows = this.store.query('usage', (u) => u.taskId === task.id && u.nodeId === n.id)
        const cost = usageRows.reduce((s, u) => s + (u.cost ?? 0), 0) || (chosen.cost ?? 0)
        const latency = usageRows.length > 0 ? usageRows.reduce((s, u) => s + (u.latencyMs ?? 0), 0) / usageRows.length : (chosen.latencyMs ?? 0)
        const q = predictQuality(model, { taskType, capabilities: n.capabilities ?? [], domain }, { domain })
        const quality = typeof n.quality === 'number' ? n.quality
          : n.quality?.overall != null ? n.quality.overall
            : (n.selfCheck ? selfCheckQuality(n.selfCheck) : null) ?? 0
        samples.push({
          id: newId('rsmp'), createdAt: new Date().toISOString(),
          taskId: task.id, nodeId: n.id, modelId: model.id, tier: model.tier, mode,
          taskType, domain, capabilities: Array.isArray(n.capabilities) ? n.capabilities : [],
          features: { complexity: task.profile?.complexity ?? 0.5, risk: task.profile?.risk ?? 0.3, expected_output_tokens: maxTokens },
          estimatedQuality: round4(q), successRate: round4(1 - (model.failureRate ?? 0)),
          riskFit: model.riskFit ?? 1, cost: round6(cost), latencyMs: round4(latency),
          failureRate: model.failureRate ?? 0,
          // 验收通过后节点状态为 accepted：与 complete 同为成功结果，旧实现只认 complete
          // 会把成功验收的节点学习成失败样本（路由权重被反向训练）。
          outcomeQuality: round4(quality), success: (n.status === 'complete' || n.status === 'accepted') ? 1 : 0,
          degraded: false, fromCache: false
        })
      }
      if (samples.length === 0) return 0
      for (const s of samples) this.store.append('routing_samples', s)
      if (this.store.load('routing_samples').length > 2000) this.store.compact('routing_samples', 2000)
      return samples.length
    } catch (error) {
      this.log.warn(`cortex: 路由样本记录失败: ${error instanceof Error ? error.message : String(error)}`)
      return 0
    }
  }

  /** 权重建议（基于最新样本；样本不足时给出原因——建议模式不自动突变）。 */
  suggestRoutingWeights(mode = this.config.routingMode) {
    const samples = this.store.load('routing_samples').slice(-400)
    const mine = samples.filter((s) => s.mode === mode)
    return suggestWeights(mine.length >= MIN_SAMPLES ? mine : samples, mode)
  }

  // ─────────────────────── 评价器校准链（学习链④） ───────────────────────

  /**
   * 校准样本落库（同 任务×节点×类型 去重——一次矛盾记一次，防恢复环刷屏）；
   * 保留最近 500 条（compact 收敛——近期同型矛盾才相关）。
   */
  _recordCalibrationSample(fields) {
    try {
      const { taskId, nodeId, kind } = fields
      if (!taskId || !kind) return null
      const dup = this.store.load('evaluator_calibration')
        .some((r) => r.taskId === taskId && r.nodeId === nodeId && r.kind === kind)
      if (dup) return null
      const rec = { id: newId('cals'), createdAt: new Date().toISOString(), ...fields }
      this.store.append('evaluator_calibration', rec)
      if (this.store.load('evaluator_calibration').length > 500) this.store.compact('evaluator_calibration', 500)
      return rec
    } catch (error) {
      this.log.warn(`cortex: 校准样本记录失败: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
  }

  /** 启用/禁用模型（页面模型管理）：status ↔ active/disabled，路由候选过滤即时生效。 */
  setModelEnabled(modelId, enabled) {
    const entry = this._profileEntryOf(modelId)
    if (!entry) throw new Error(`model not found: ${modelId}`)
    entry.status = enabled ? 'active' : 'disabled'
    entry.userDisabled = !enabled
    entry.enabledAt = new Date().toISOString()
    const states = this.loadModelStates()
    states[modelId] = { enabled, at: new Date().toISOString() }
    this.saveModelStates(states)
    return { modelId, enabled, status: entry.status }
  }

  /**
   * 手动删除**不可用**模型条目（模型注册表"删除"操作）：
   * 仅允许删除已标记不可用（status !== 'active' 且 removedFromSource === true，即已从 DSH 设置移除）的条目；
   * 仍可用/仅被用户禁用（status 'active'/'disabled'）的模型不提供删除——可用模型会在下次发现被重新纳入，
   * 删除会与发现同步冲突。@returns {{removed:boolean, id?:string, reason?:string}}
   */
  removeModel(id) {
    // 动态发现条目：标记不可用（removedFromSource）方可删除
    const didx = this._discovered.findIndex((m) => m.id === id)
    if (didx >= 0) {
      const entry = this._discovered[didx]
      if (entry.status === 'active' || entry.removedFromSource !== true) {
        return { removed: false, reason: 'active-model', id }
      }
      this._discovered.splice(didx, 1)
      this._registryVersion += 1
      return { removed: true, id }
    }
    // 静态（config/内置）条目：标记不可用方可删除；持久化屏蔽（removed_models.json）防重载后重新出现
    const bidx = this._baseModels.findIndex((m) => m.id === id)
    if (bidx >= 0) {
      const entry = this._baseModels[bidx]
      if (entry.status === 'active' || entry.removedFromSource !== true) {
        return { removed: false, reason: 'active-model', id }
      }
      const removedSet = this.loadRemovedModels()
      removedSet.add(id)
      this.saveRemovedModels(removedSet)
      this._baseModels.splice(bidx, 1)
      this._registryVersion += 1
      return { removed: true, id }
    }
    return { removed: false, reason: 'not-found' }
  }

  // ─────────────────────── 任务生命周期 ───────────────────────

  /**
   * 删除历史任务：物理移除该任务的 tasks/nodes/attempts/decisions/usage 行。
   * 预算台账（budget_transfers）**保留**——共享池余额由台账推导，删除会破坏对账口径；
   * 缓存（cache）按 taskId 一并清理，避免被删任务的缓存继续命中。
   * @param {string} taskId
   * @returns {{ok:boolean, taskId:string, removed?:object, error?:string}}
   */
  deleteTask(taskId) {
    const id = String(taskId ?? '')
    if (id === '') return { ok: false, taskId: id, error: 'taskId required' }
    const task = this.store.get('tasks', id)
    if (!task) return { ok: false, taskId: id, error: 'task not found' }
    const byTask = (r) => String(r?.taskId ?? '') === id
    const removed = {
      tasks: this.store.removeWhere('tasks', (r) => String(r?.id ?? '') === id),
      nodes: this.store.removeWhere('nodes', byTask),
      attempts: this.store.removeWhere('attempts', byTask),
      decisions: this.store.removeWhere('decisions', byTask),
      usage: this.store.removeWhere('usage', byTask),
      cache: this.store.removeWhere('cache', byTask)
    }
    this._registryVersion += 1 // 触发依赖注册表版本的 UI 缓存失效（矩阵等）
    this.log.info(`cortex: 任务已删除 ${id}（nodes ${removed.nodes} / attempts ${removed.attempts} / decisions ${removed.decisions} / usage ${removed.usage}）`)
    return { ok: true, taskId: id, removed }
  }

  /**
   * cortex_start：创建任务（画像 → 指纹 → 策略匹配 → 预算 → 根节点）。
   */
  async startTask(args, parent) {
    const profile = args.profile ?? {}
    const fingerprint = buildFingerprint(profile)
    const taskId = newId('task')
    const budget = createBudget(profile.budget_limit ?? args.budget_limit ?? 0.05, this.config.budgetSplit)
    // 预算再平衡：共享池有余量且本任务预算保守 → 注入小额预算。plan 池默认 10% 不足以覆盖
    // A 首轮 start/decompose（最贵模型单次即超）——注资按 plan 20%/exec 80% 分配（A 入池后不首笔即溢出）
    if (this.config.budgetRebalance !== false) this.grantSharedBudget(taskId, budget, { split: { plan: 0.2, exec: 0.8 }, reason: 'task start' })
    const strategy = this.matchStrategy(fingerprint)
    // ── 任务级组织模式（**由主模型按任务选择**，控制台不再有全局开关）──
    // 取值：'standard' | 'department'（模型显式声明）| 'auto'（引擎按画像判定并给理由）| 缺省（用全局默认）
    const orgChoice = this.resolveStartOrganizationMode(args, profile)
    const task = this.store.append('tasks', {
      id: taskId,
      status: 'running',
      goal: args.goal ?? '',
      profile,
      fingerprint: fingerprint.features,
      strategy_source: strategy.source,
      strategy_similarity: strategy.similarity,
      strategy_policy_id: strategy.policy?.id ?? null,
      // 记录命中的**版本**（同 id 多版本灰度时，指标回写必须落准确版本而非最新）
      strategy_policy_version: strategy.policy?.version ?? null,
      budget: { limit: budget.limit, split: budget.split, pools: budget.pools, used: budget.used, currency: 'USD' },
      quality: null,
      input: args.input ?? null, // 任务级输入：叶子节点未显式给 input 时继承（执行器提示词必需）
      createdAtNote: new Date().toISOString(),
      sessionId: parent?.session?.id ?? null,
      // 任务级组织模式（本任务的归属/授权/治理皆以此为准；未声明时回退全局默认）
      organizationMode: orgChoice.mode,
      organizationModeSource: orgChoice.source,
      organizationModeReason: orgChoice.reason
    })
    // 根节点（planning，待 A 拆解或直接执行）
    const root = this.store.append('nodes', {
      id: 'T0', taskId, parentId: null, path: 'T0', depth: 0,
      goal: args.goal ?? '', taskType: profile.task_type ?? 'general',
      capabilities: profile.capability ?? [], type: 'planning', status: 'planning',
      quality_requirement: profile.quality_requirement ?? 0.9,
      budget: budget.limit * (1 - this.config.budgetSplit.emergency),
      risk: profile.risk ?? 0.5, input: args.input ?? null, output_schema: null
    })
    task.rootNodeId = root.id
    this.store.update('tasks', task)
    // 组织模式（部门）：任务级探针归属（该任务为 standard → null，零写入/零行为变化）
    const organization = this.assignTaskOrganization(task, root)
    this.recordAToolCall(parent, 'start', { taskId, strategy: strategy.source }, `task ${taskId}`)
    // 策略跳层（需求文档 4.13）：高相似策略直接给出任务树建议，减少 A 规划调用
    const suggested_tree = strategy.policy
      ? buildSuggestedTree(strategy.policy)
      : null
    // 粒度经济性（需求 4.11 + §8"高杠杆监督"）：拆分预估成本 ≤ 主模型直接基线才建议拆解；
    // 拆了更贵 → 建议主模型直接完成（极简例外），防止"拆得越细越贵"（A 编排调用成本已真实化）
    const granularity = this.assessGranularity({
      inputTokens: profile.input_tokens ?? 0, expectedTokens: profile.expected_output_tokens ?? 0,
      children: new Array(Math.min(4, this.config.maxChildrenPerNode)).fill({})
    })
    return {
      taskId, rootNodeId: root.id, fingerprint: fingerprint.features,
      strategy, budget, model: 'A', // start 由 A 驱动
      // 任务级组织模式回执（**总是返回**，便于主模型确认自己选了什么/引擎为何这么选）：
      // organization 仍是"部门归属负载或 null"（既有契约不变），模式决策单独给一份；
      // auto 时附难度明细（difficulty/parts），面板/CLI 可直接解释"为什么判为难任务"
      organizationMode: { mode: orgChoice.mode, source: orgChoice.source, reason: orgChoice.reason, ...(orgChoice.difficulty != null ? { difficulty: orgChoice.difficulty, difficultyParts: orgChoice.parts } : {}) },
      suggested_tree, granularity, organization
    }
  }

  /**
   * 任务级组织模式解析（cortex_start 入口，纯决策 + 落库前调用）：
   *  显式 'standard'|'department' → source='model'（主模型按任务自选，**声明即优先**）
   *  'auto'                       → 引擎按**难度**判定（`inferOrganizationMode`：难 → 部门，其余 → 标准）
   *  缺省                          → 全局默认（`organization.json`/config，source='default'）
   * @returns {{mode:'standard'|'department', source:'model'|'auto'|'default', reason:string, difficulty?:number, parts?:object}}
   */
  resolveStartOrganizationMode(args = {}, profile = {}) {
    const raw = String(args.organization_mode ?? args.organizationMode ?? profile.organization_mode ?? '').trim().toLowerCase()
    if (raw === 'standard' || raw === 'department') {
      return { mode: raw, source: 'model', reason: `主模型显式声明（${raw === 'department' ? '需要部门治理' : '常规任务'}）——声明优先于 auto 判定` }
    }
    if (raw === 'auto' || raw === '' || raw === 'default') {
      const inferred = inferOrganizationMode({ profile, goal: args.goal, input: args.input }, this.probeCatalog(), this.config)
      if (raw === 'auto') return { mode: inferred.mode, source: 'auto', reason: inferred.reason, difficulty: inferred.difficulty, parts: inferred.parts }
      // 未声明：只回报"用了全局默认"，不擅自推断（既有行为零变化）
      return { mode: this.organizationMode(), source: 'default', reason: `未声明任务模式，用全局默认（${this.organizationMode()}）` }
    }
    throw new Error(`非法 organization_mode: ${raw}（允许 standard|department|auto）`)
  }

  /** 粒度-成本评估（A 单位成本 = 近 20 次真实 A **工具调用明细**成本的中位数；无真实记录按官方价估算；子模型取最便宜 active）。 */
  assessGranularity(args) {
    // A 单次调用成本口径修正（两处偏差都会让"拆了更贵"误报给几乎所有任务）：
    // ① 取值域：只取 A_TOOL_KINDS 明细行——conversation 行是**会话级总账增量**（一次结算含多轮对话），
    //    不是"一次编排调用"，混入后量级差 10^3（实测 conversation 行 $0.3~$1.1/条，单次工具调用 $0.001 量级）；
    // ② 统计量：取中位数而非均值——会话首条/超长上下文行是天然离群点（实测被 $40.30 异常行把均值抬到 $2.8/次）。
    const rows = this.store.query('usage', (u) => u.role === ROLES.A && !u.estimated && A_TOOL_KINDS.has(u.kind) && Number(u.cost) > 0).slice(-20)
    const avgACost = medianOf(rows.map((u) => Number(u.cost)))
    const aModel = this.model('deepseek-v4-pro')
    const aUnitCost = avgACost > 0 ? avgACost
      : estimateACost({ input: (args.inputTokens ?? 0) + A_CTX_OVERHEAD, output: args.expectedTokens ?? 0 }, aModel, peakScaleOf(undefined, this.config?.peakPricing))
    // 子模型取最便宜的 active（含 general 能力）——低成本执行；避免误选第一个 L1（flash 官方价 0.0002226 远贵于本地 Qwen 0.000002）
    const candidates = this.models.filter((m) => m.status === 'active' && (m.capabilities ?? []).includes('general'))
      .sort((a, b) => (a.price?.inputPer1k ?? 9) - (b.price?.inputPer1k ?? 9))
    const sub = candidates[0] ?? this.models.find((m) => m.status === 'active')
    // 直接基线口径对齐：直接完成也由 A 承担**自带会话上下文**的调用成本（A 单次调用实际携带上下文，
    // 只按 profile.input_tokens 估会系统性低估直接侧，而拆分侧用的是含上下文的真实 A 单位成本——
    // 两侧口径不一致时"拆了更贵"结论站不住）。directInputTokens 只作用于直接基线，不影响分片子模型输入量。
    return assessGranularity({
      ...args,
      directInputTokens: (args.inputTokens ?? 0) + A_CTX_OVERHEAD,
      aPrice: aModel?.price ?? {}, subPrice: sub?.price ?? {}, aUnitCost
    })
  }

  /** 策略匹配：指纹相似度 + 三档分类 + 候选池模板指标择优（注释对齐实现——
   *  预算/质量不设硬门限，以模板实测指标（templateScoreOf）在相似度持平候选内择优。 */
  matchStrategy(fingerprint) {
    const policies = this.store.query('policies', (p) => p.enabled !== false && p.status === 'active')
    // 向量一律由持久化特征重建：vector 含 Set 无法 JSON 持久化（序列化会损坏为 {} 导致重启后不可迭代）
    const scored = policies.map((policy) => ({ policy, sim: fingerprintSimilarity(fingerprint, buildFingerprint(policy.fingerprint)).score }))
    const bestSim = scored.reduce((m, x) => Math.max(m, x.sim), 0)
    // **模板版本自动择优**（度量驱动灰度，无需手工金丝雀）——同指纹多版本（迭代沉淀产生 v2/v3+）
    // 在相似度持平（±0.001）的候选内按模板指标择优（评分见 templateScoreOf——提取共享）
    const pool = scored.filter((x) => x.sim >= bestSim - 0.001)
    pool.sort((a, b) => templateScoreOf(b.policy) - templateScoreOf(a.policy) || b.sim - a.sim || String(a.policy.id).localeCompare(String(b.policy.id)))
    const best = pool[0] ?? null
    if (!best || best.sim < REUSE_LIGHT_CHECK) {
      return { source: 'fresh_plan', similarity: bestSim, policy: null }
    }
    const source = best.sim >= REUSE_DIRECT ? 'policy_reuse' : 'policy_light_check'
    return { source, similarity: best.sim, policy: best.policy }
  }

  /**
   * 模板家族视图（灰度演进对账）：按指纹分组同一策略的全版本列表——
   * 每家族含各版本 {version, status, enabled, metrics, score, winner}，winner 与
   * matchStrategy 同口径（仅 active+enabled 参与评分取最高，持平取版本新者）。
   * 供 KPI/CLI 展示多版本灰度：观察 v2 何时反超 v1（metrics 实测成功率决定切换）。
   * @returns {Array<{fingerprint, key, versionCount, activeVersionCount, versions}>}
   */
  policyFamilies() {
    return familyAgg(this.store.query('policies', () => true))
  }

  /**
   * cortex_decompose：把父节点拆为子节点（递归安全边界校验）。
   */
  decompose(args) {
    const taskId = args.task_id ?? args.taskId
    const parentId = args.parent_id ?? args.parentId ?? 'T0'
    const children = Array.isArray(args.children) ? args.children : []
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const parent = this.store.getNode(taskId, parentId)
    if (!parent) throw new Error(`node not found: ${parentId}`)
    // /V3：planAgent——未给 children（auto/自然规划）时由最强模型子 Agent 生成 children：
    // 每个节点都可子 Agent 完成（A 仅触发）；生成失败/不合法 → 明确报错回退 A 人工
    if (args.auto === true && children.length === 0) {
      return this.planAutomatically(taskId, parentId, task, parent, args.parent, args.cause ?? null)
    }
    const existingChildren = this.store.children(taskId, parentId)
    const replacing = existingChildren.length > 0 && args.replace === true
    if (replacing) {
      // maxReplan 强制（需求文档 4.3 递归安全边界：max_replan 3）：重规划计数上限，
      // 达到上限拒绝——防止"拆了又拆"无限规划（旧节点标记 replaced 避免节点树重复计数）
      const replans = Number(task.replanCount ?? 0)
      if (replans >= this.config.maxReplan) throw new Error(`maxReplan exceeded (${this.config.maxReplan})`)
      // 分支：提交替换推迟到全部校验通过后——旧实现此处先标旧子节点 replaced 并 replanCount+1，
      // 后续 maxDepth/maxTotalNodes/maxChildrenPerNode/split 校验一抛错就永久销毁有效子树且计数虚增。
    }
    const parentDepth = parent.depth ?? 0
    // 递归安全边界：深度/总数/每节点子数
    if (parentDepth + 1 > this.config.maxDepth) throw new Error(`maxDepth exceeded (${this.config.maxDepth})`)
    // 单步大文件拆分——child.split {count?, by?} → N 个分片 executor（各自处理一段）+ 1 个聚合节点（合并）
    // 仅当分片本身有文本可用（child.input 字符串或 input_refs 首个文本文件 ≤2MB）才可展开；
    // 分片并行受 max_parallel 与 maxChildrenPerNode（count+1 ≤ 8+1 上限）约束；聚合复用 aggregateNode 机制
    const expanded = []
    let splitInfo = { parts: 0, by: 'chars' }
    for (const child of children) {
      const sp = child.split && typeof child.split === 'object' ? child.split : null
      if (!sp) { expanded.push(child); continue }
      const effective = { count: Number(sp.count) || 3, by: sp.by === 'lines' ? 'lines' : 'chars' }
      let text = ''
      const srcInput = child.input !== undefined ? child.input : (task.input ?? parent.input ?? null)
      if (typeof srcInput === 'string') text = srcInput
      else if (srcInput && typeof srcInput === 'object') text = JSON.stringify(srcInput, null, 2)
      else if (Array.isArray(child.input_refs) && child.input_refs.length > 0) {
        // 首个 input_refs 文件（文本 ≤2MB；不可读/超限 → 明确报错不静默）
        const f = String(child.input_refs[0])
        try {
          const st = fs.statSync(f)
          if (st.size > 2 * 1024 * 1024) throw new Error('split: 文件过大（' + st.size + 'B > 2MB）——请先切小或改用 input 字符串')
          text = fs.readFileSync(f, 'utf8')
        } catch (e) {
          throw new Error('split: 输入文件不可读: ' + f + '（' + (e instanceof Error ? e.message : String(e)) + '）')
        }
      }
      if (!text || text.trim().length === 0) throw new Error('split: 无文本输入（需 child.input 字符串或 input_refs 文本文件）')
      const { parts } = splitTextBy(text, effective.count, effective.by)
      // 聚合器作为分片的**父容器**（parentId=聚合 id；分片挂其下）——
      // executeTree 的聚合就绪/数据源均按 store.children(聚合id) 取子节点：同层挂载则 children 恒空、聚合永不执行
      const aggId = parentId + '.' + (expanded.length + 1) + '.agg'
      if (parentDepth + 2 > this.config.maxDepth) throw new Error(`maxDepth exceeded (split: ${this.config.maxDepth})`)
      const baseChildren = parts.map((piece, i) => ({
        _splitIdx: i, _splitTotal: parts.length,
        ...child, split: undefined, _piece: piece,
        _id: aggId + '.' + (i + 1), _parentId: aggId, _depth: parentDepth + 2,
        goal: '[分片 ' + (i + 1) + '/' + parts.length + '] ' + String(child.goal ?? '').slice(0, 400),
        input: '【分片 ' + (i + 1) + '/' + parts.length + '，共 ' + text.length + ' 字符】以下仅为本片内容，请只处理本片并输出与整体相同的契约：\n' + piece
      }))
      const ids = baseChildren.map((c) => c._id)
      expanded.push(...baseChildren)
      expanded.push({ ...child, split: undefined, _id: aggId, _parentId: parentId, _depth: parentDepth + 1, type: 'aggregate', goal: '合并 ' + parts.length + ' 个分片的处理结果（' + String(child.goal ?? '').slice(0, 200) + '）', input: null, output_schema: child.output_schema ?? null, depends_on: ids, _aggMeta: { ids } })
      splitInfo = { parts: parts.length, by: effective.by }
    }

    const allNodes = this.store.taskNodes(taskId)
    const replacingIds = new Set(replacing ? existingChildren.map((c) => String(c.id)) : [])
    const active = allNodes.filter((n) => n.status !== 'replaced' && !replacingIds.has(String(n.id)))
    // 边界按展开后的实际子节点数（split 分片+聚合）核算
    if (active.length + expanded.length > this.config.maxTotalNodes) throw new Error(`maxTotalNodes exceeded (${this.config.maxTotalNodes})`)
    if (expanded.length + (replacing ? 0 : existingChildren.filter((c) => c.status !== 'replaced').length) > this.config.maxChildrenPerNode) {
      throw new Error(`maxChildrenPerNode exceeded (${this.config.maxChildrenPerNode})`)
    }
    // 所有入参与 split 展开/边界检查通过后才提交替换（原子性：失败不动旧子树与 replanCount）
    if (replacing) {
      const replanAt = new Date().toISOString()
      for (const old of existingChildren) this.store.update('nodes', { ...old, status: 'replaced', replacedAt: replanAt })
      this.store.update('tasks', { ...(this.store.get('tasks', taskId) ?? task), replanCount: Number(task.replanCount ?? 0) + 1 })
    }
    const created = expanded.map((child, index) => {
      // 节点 id 须避开**已存在同级节点**——此前 `${parentId}.${index+1}` 只按本批顺序编号，
      // 多次 decompose（分开调用）时新增子节点若无 _id，会与既有同级 id（如已拆解的 T0.1 容器）冲突，
      // 触发 store 同 id 覆盖（last-write-wins）→ 树被破坏（实测：拆分后新增汇总节点被写进 T0.1 容器）。
      // 显式 _id 优先；否则从 index+1 起找不与既有同级 id 冲突的最小序号。
      const existingIds = new Set(this.store.children(taskId, parentId).map((c) => String(c.id ?? '')))
      let id = child._id
      if (!id) {
        let seq = index + 1
        while (existingIds.has(`${parentId}.${seq}`) || expanded.some((c) => c._id === `${parentId}.${seq}`)) seq++
        id = `${parentId}.${seq}`
      }
      const nodeParentId = child._parentId ?? parentId
      const nodeDepth = child._depth ?? parentDepth + 1
      // 输入传播：子节点 input 显式指定 > 任务级 input > 父节点 input（执行器提示词需要实际数据）
      const input = child._piece !== undefined ? child.input : (child.input !== undefined ? child.input : (task.input ?? parent.input ?? null))
      // compute_spec 存在 ⇒ 引擎节点（planAgent 常给 type:executor+compute_spec——引擎契约优先，统计/计数必定性）
      const nodeType = (child.type === 'compute' || child.compute_spec || child.compute) ? 'compute' : (child.type ?? 'executor')
      // 能力目录外/编造能力（planAgent 曾产出 text_understanding——无模型声明 → 路由零候选）
      // 净化：未知能力 → general（保持可执行；删格栅）；已知保留；capSanitized 留痕审计
      const rawCaps = Array.isArray(child.capability) ? child.capability.map(String).filter(Boolean) : []
      const knownCaps = this.capabilityCatalog()
      const keptCaps = rawCaps.filter((c) => knownCaps.includes(c))
      const capSanitized = rawCaps.length > 0 && keptCaps.length !== rawCaps.length
      const safeCaps = keptCaps.length > 0 ? keptCaps : ['general']
      const node = this.store.append('nodes', {
        id, taskId, parentId: nodeParentId, path: id, depth: nodeDepth,
        goal: child.goal ?? '', taskType: child.task_type ?? parent.taskType ?? 'general',
        capabilities: safeCaps,
        ...(capSanitized ? { capSanitized: true, rawCapabilities: rawCaps } : {}),
        type: nodeType,
        status: 'pending',
        quality_requirement: child.quality_target ?? parent.quality_requirement ?? 0.9,
        budget: null, // decompose 阶段不分配，execute 预算池统一控制
        risk: child.risk ?? parent.risk ?? task.profile?.risk ?? 0.5,
        input, input_refs: child.input_refs ?? null, // 文档类任务的源文件引用（agent 模式读取）
        execution_mode: child.execution_mode ?? null, // chat | agent | auto
        output_schema: child.output_schema ?? null,
        tool_allow: child.tool_allow ?? null,
        // 组织模式（部门）：子节点可显式声明探针归属与授权档（缺省由引擎按管辖范围确定性推导）。
        // 条件展开——标准模式不写这两个键，节点记录与既有逐字一致
        ...(child.probe != null ? { probe: child.probe } : {}),
        ...(child.authority != null ? { authority: child.authority } : {}),
        // compute 节点规格（compute_spec 权威，兼容 child.compute 简写）——引擎确定性计算依据
        compute_spec: child.compute_spec ?? child.compute ?? null,
        compute_input: child.compute_input ?? null,
        // L0 能力声明（id/名称；缺失且 auto_l0!==false 时 AI 生成）——先查后建，运行中积累
        l0: child.l0 ?? null,
        auto_l0: child.auto_l0 !== false,
        depends_on: child.depends_on ?? []
      })
      return node
    })
    // 容器化：被拆解的节点一律转为 planning 容器——此前若为 executor 型会被继续当叶子，
    // 导致 review 的 pending 判定误判（任务无法 succeeded）与 executeTree 聚合语义不一致
    // 容器化：executor 与 compute（引擎节点）被拆后一律转 planning 容器——否则 compute 容器会以"无子可执行"被引擎误执行
    this.store.update('nodes', { ...parent, status: 'decomposed', type: (parent.type === 'executor' || parent.type === 'compute') ? 'planning' : parent.type })
    this.recordAToolCall(args.parent, 'decompose', { taskId, nodeId: parentId }, `decompose ${parentId} → ${created.length} children`)
    // 依赖引用解析——planAgent 常给出语义引用（如 "term_records_extraction"）而非真实 id：
    // 已匹配真实 id → 保留；否则按目标词元重叠（≥0.34 且 ≥2 共享词元）映射到同级子节点；仍无 → 保留原样（缺失依赖按已满足）
    const resolveDep = (ref) => {
      const rf = String(ref ?? '').trim().toLowerCase()
      if (!rf) return ref
      // 精确 id 匹配须大小写不敏感——rf 已 toLowerCase，而节点 id（T0.1/T0.2…）含大写 T，
      // 此前 `n.id === rf` 恒 false → 显式 depends_on 引用（如 "T0.2"）永不精确命中，落入语义兜底被误映射为提取器。
      if (created.some((n) => String(n.id).toLowerCase() === rf)) return ref
      let best = null
      let bestScore = 0
      const refTerms = termsOf(rf)
      for (const n of created) {
        const g = String(n.goal ?? '').toLowerCase()
        if (g.includes(rf) || rf.includes(g)) return n.id
        const terms = termsOf(g)
        let hit = 0
        for (const t of refTerms) if (terms.has(t)) hit++
        const score = hit / Math.max(1, refTerms.size)
        if (score >= 0.34 && score > bestScore) { bestScore = score; best = n.id }
      }
      // "提取→计算"配对兜底：语义引用常为拉丁词（如 term_records_extraction）与中文目标词元不重叠——
      // 同级恰一个提取器（且子节点数 ≤3 的成对/小组场景）时确定性映射（提取是计算的唯一数据源）
      if (best === null) {
        // 仅按 taskType 判提取器（goal 含"提取"的计算节点会误判——如"对提取记录做词频排行"）
        const extractor = created.filter((n) => /structured_extraction|extraction/.test(String(n.taskType ?? '')))
        if (extractor.length === 1 && created.length <= 3) return extractor[0].id
      }
      return best ?? ref
    }
    let depPatched = false
    for (const n of created) {
      const deps = (n.depends_on ?? []).map(resolveDep)
      if (!depPatched && deps.some((d, i) => d !== n.depends_on?.[i])) depPatched = true
      if (deps.length > 0 && JSON.stringify(deps) !== JSON.stringify(n.depends_on ?? [])) {
        this.store.update('nodes', { ...n, depends_on: deps })
        n.depends_on = deps
      }
    }
    // 组织模式（部门）：为新建子节点写入探针归属与探针策略（只收紧；
    // 标准模式 → null 且不触碰任何节点字段——既有行为逐字不变）
    const organization = this.assignOrganizationToNodes(task, created)
    // 粒度经济性复核：本批拆分预估成本 vs 任务直接 A 基线——拆了更贵时给主模型明确警告（task 已在前文取得）
    const gran = this.assessGranularity({
      inputTokens: task?.profile?.input_tokens ?? 0, expectedTokens: task?.profile?.expected_output_tokens ?? 0,
      children: created
    })
    // 返回 parentId——此前返回缺该字段 → 工具 render 恒 fallback 'T0'，拆解非根节点也误标 T0。
    // 阶段三：附带**审查协议证据缺口**（所属探针的必查证据未在契约中声明）——A 可据此立刻补 output_schema；
    // 仅提示、不否决（否决仍以"契约声明了但产出为空"为准，避免聚合容器被误伤）。
    const evidenceGaps = this.protocolGaps(task?.id ?? '').filter((g) => created.some((c) => c.id === g.nodeId))
    return { parentId, created, count: created.length, granularity: gran, organization, evidenceGaps }
  }

  /**
   * 规划子 Agent（/V3）：strongestOf（未配最强→当前最强，回退链）生成拆解方案（children 数组），
   * Gate0 级校验（goal/task_type/capability/quality_target 类型）后走标准 decompose（边界/预算继承），
   * 返回带 source=plan-agent 标记；失败 → 明确报错（A 人工接管）。
   */
  async planAutomatically(taskId, parentId, task, parent, parentAgent, cause = null) {
    // S 档配额门控——超限时回退**次强非 S** 模型规划（S 档永不空转≠无上限；配额优先）
    let { model, source: modelSource } = this.strongestOf()
    const gate = this.sTierGate(task, parentId)
    if (!gate.ok && isSTier(model)) {
      const next = rankModelsByStrength(this.models.filter((m) => m.status === 'active' && !isSTier(m)))[0] ?? null
      if (!next) throw new Error('plan-agent: S 档配额超限（' + gate.reason + '）且无可用次强模型——请人工拆解')
      model = next
      modelSource = 'derived-fallback-quota'
    }
    if (!model || !this.ctx?.get?.('llm')) throw new Error('plan-agent: 无可用最强模型/llm——请人工拆解')
    // 分支：max-tokens 自动拆分必须针对“失败的当前节点”而不是永远重规划整个任务；
    // 同时明确要求 2-6 个更小的子任务，避免规划器原样复述大任务再次触顶。
    const overflowSplit = cause === 'max-tokens'
    const target = parent ?? {}
    const targetGoal = String(target.goal ?? task.goal ?? '')
    const targetInput = target.input !== undefined && target.input !== null ? target.input : (task.input ?? null)
    const targetSchema = target.output_schema ?? null
    const prompt = [
      `You are the planning sub-agent of a task orchestration engine. Decompose the given task into ${overflowSplit ? '2-6' : '1-6'} concrete subtasks.`,
      'Return a SINGLE JSON object (no prose): {"children":[{"goal":"one subtask in Chinese","task_type":"one of classification|structured_extraction|rewrite|summarization|document_analysis|extraction|image_analysis|planning|general|evaluation|statistics","capability":["matching capability key"],"output_schema":{"type":"object","properties":{},"required":[]},"quality_target":0.8}]}',
      'Subtasks must be non-overlapping, jointly complete the goal, and order them by dependency (earlier first).',
      // 统计/计数子任务拆为"提取(executor, records 契约)+计算(compute 引擎节点)"对——计数必定性；compute 节点可带 compute:{ops:[...]} 规格',
      'For statistics/counting subtasks, decompose into: (1) an executor subtask extracting records (output_schema {"type":"object","properties":{"records":{"type":"array","items":{"type":"object"}}},"required":["records"]}), and (2) a compute subtask with "type":"compute" (engine node — default type is executor) that depends_on the extractor subtask and has compute:{"ops":[{"op":"count"}]} or {"ops":[{"op":"term_frequency"}]}; for a frequency ranking give output_schema {"type":"object","properties":{"ranking":{"type":"array","items":{"type":"object","properties":{"term":{"type":"string"},"count":{"type":"number"}},"required":["term","count"]}}},"required":["ranking"]}.',
      '',
      'Task goal: ' + String(task.goal ?? ''),
      'Task profile: ' + JSON.stringify(task.profile ?? {}),
      'Task input (first 1500 chars): ' + JSON.stringify(task.input ?? null).slice(0, 1500),
      'Target node id: ' + String(parentId),
      'Target node goal: ' + targetGoal,
      'Target node input (first 1500 chars): ' + JSON.stringify(targetInput).slice(0, 1500),
      'Target node output schema: ' + JSON.stringify(targetSchema ?? null),
      'Target node input refs: ' + JSON.stringify(Array.isArray(target.input_refs) ? target.input_refs : []),
      'Target node execution mode: ' + String(target.execution_mode ?? 'auto'),
      ...(overflowSplit ? [
        'The target node failed because the model reached its output token limit. Split this target into smaller subtasks so each child has a clearly smaller single output; do not restate the whole target as one child. Children must be non-overlapping, jointly cover the target goal, and remain compatible with the target output schema where relevant.'
      ] : [])
    ].join('\n')
    // maxTokens 放宽（实机定位：2048 被推理模型 reasoning 耗尽 → 正文缺失/规划输出解析失败——与 L0 生成器同根因）
    const chat = await runChatCompletion(this.ctx, model, prompt, this.pipelineAbortSignal(), { maxTokens: 8192, system: 'You are the planning sub-agent. Reply with ONLY the JSON object — no reasoning text, no prose.' })
    this.recordSCall(taskId, parentId, model, chat, 'plan-agent')
    if (!chat.ok) throw new Error('plan-agent: 规划输出解析失败——请人工拆解')
    let plan = null
    try { plan = JSON.parse(typeof chat.output === 'string' ? chat.output : JSON.stringify(chat.output)) } catch { throw new Error('plan-agent: 规划 JSON 非法——请人工拆解') }
    const list = Array.isArray(plan) ? plan : (Array.isArray(plan?.children) ? plan.children : null)
    if (!list || list.length === 0 || list.length > 6 || (overflowSplit && list.length < 2)) {
      throw new Error(`plan-agent: 规划子任务数非法（${overflowSplit ? '需 2-6' : '0 或 >6'}）——请人工拆解`)
    }
    // Gate0 级校验（类型契约；不合法整体拒绝，避免将烂方案写入树）
    for (const c of list) {
      if (!c || typeof c.goal !== 'string' || c.goal.trim().length === 0) throw new Error('plan-agent: 子任务缺 goal——请人工拆解')
      if (c.task_type !== undefined && typeof c.task_type !== 'string') throw new Error('plan-agent: 子任务 task_type 非字符串——请人工拆解')
      if (c.capability !== undefined && !Array.isArray(c.capability)) throw new Error('plan-agent: 子任务 capability 非数组——请人工拆解')
    }
    // 分支：max-tokens 自动拆分会把失败的 executor 换成一棵新子树；旧实现不继承父节点的
    // input_refs/execution_mode → 文件型 agent 节点拆后的子节点变 chat 且无输入（无法读文件）。
    // 只补 planner 未显式声明的字段，保留规划器对子任务的定制。
    // 分支：继承不能只限 overflowSplit——UNKNOWN/MODEL_FAILURE 走普通 DECOMPOSE 时同样会把
    // agent+input_refs 节点拆成无输入 chat 子节点；所有 planner 拆解统一继承，planner 显式值优先。
    const childrenForDecompose = list.map((c) => {
      const child = { ...c }
      if (child.input_refs == null && Array.isArray(target.input_refs) && target.input_refs.length > 0) child.input_refs = target.input_refs.slice()
      if (child.execution_mode == null && target.execution_mode) child.execution_mode = target.execution_mode
      if (child.input == null && target.input !== undefined && target.input !== null) child.input = target.input
      return child
    })
    const created = this.decompose({ taskId, parent_id: parentId, task_id: taskId, children: childrenForDecompose, parent: parentAgent || undefined })
    return { ...created, source: 'plan-agent', planner: model.id, planSource: modelSource }
  }

  /**
   * cortex_execute：路由 + 执行 + Gate0/1 + 记账 +（可选）Gate2 + 缓存。
   */
  async execute(args, parent) {
    const taskId = args.task_id
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    // 软缺陷纠偏上限覆盖（#2）：cortex_execute 可按调用覆盖单目标最多委派次数（持久化到任务，供后续恢复环读取）
    if (Number.isFinite(Number(args.max_delegations)) && Number(args.max_delegations) >= 1) {
      task.maxSoftDelegations = Number(args.max_delegations)
      this.store.update('tasks', { ...task })
    }
    const nodeIds = Array.isArray(args.node_ids) ? args.node_ids : [args.node_id].filter(Boolean)
    const nodes = nodeIds.map((id) => this.store.getNode(taskId, id)).filter(Boolean)
    if (nodes.length === 0) throw new Error('no executable nodes')
    // 组织模式（部门）执行前门禁——**仅该任务为部门模式时生效**（standard 任务逐字保持既有行为）：
    // ① 治理冻结的节点拒绝执行（显式报错而非静默跳过：冻结是明确状态，须先解除否决再执行）
    // ② 范围门：不做项（拆解容器/已替换）不进入执行队列
    if (this.organizationModeOf(task) === 'department') {
      const frozenNodes = nodes.filter((n) => n.status === 'blocked_by_veto')
      if (frozenNodes.length > 0) {
        throw new Error(`节点被治理冻结，须先解除否决再执行: ${frozenNodes.map((n) => n.id).join(', ')}（cortex_probe action:"lift"）`)
      }
      const outOfScope = nodes.filter((n) => !scopeGateOf(n, task).allowed)
      if (outOfScope.length > 0) {
        throw new Error(`节点不在执行范围（容器/已替换）: ${outOfScope.map((n) => n.id).join(', ')}`)
      }
    }
    // compute（L0 引擎节点，type='compute'）不进入模型路由/执行器——确定性引擎直接计算；
    // 与模型节点分批：模型节点先算（依赖结果可取），引擎节点随后（输入解析：依赖父结果 > 自身/任务输入）
    const modelNodes = nodes.filter((n) => n.type !== 'compute')
    const computeNodes = nodes.filter((n) => n.type === 'compute')
    if (modelNodes.length === 0 && computeNodes.length === 0) throw new Error('no executable nodes')
    const mode = args.mode ?? this.autoMode(task)
    const budget = this.budgetOf(task)
    const degraded = isDegraded(budget)
    // ── DAG 分层：按 depends_on 计算依赖层级，同层并行执行（性能：减少串行等待） ──
    const levels = dependencyLevels(modelNodes)
    const maxParallel = Math.max(1, Math.min(args.max_parallel ?? 4, 8))
    const results = []
    const mqcValues = [] // 观测 MQC（STOP-2 依据）：每完成节点的实际升级步进 ΔQ/ΔC
    const budgetPerCall = remaining(budget) / Math.max(1, pendingLeafCount(this.store, taskId) + 1)

    for (const level of levels) {
      const env = {
        mode,
        mqcThreshold: this.config.mqcThreshold,
        driftPenaltyWeight: this.config.driftPenaltyWeight ?? 1, // 漂移惩罚吸收系数（router 评分用）
        degraded,
        // 90% 高成本锁（与 degraded 独立）：使用达 90% 禁新 L2/L3 —— router 候选硬过滤主闸
        highCostLocked: highCostLocked(budget),
        budgetPerCall,
        latencyBudgetMs: task.profile?.latency_requirement_ms ?? Infinity,
        multiVote: args.multi_vote ?? 1,
        // 领域维度——路由质量预测回退链携带领域（domain_profiles 优先于类型级画像）
        domain: task.profile?.domain ?? null,
        // 学习链③：已应用的拟合权重覆盖该模式基线（ROUTING_MODES 常量不动；未应用时走基线）
        ...(this._routingWeightsFor(mode) ? { weights: this._routingWeightsFor(mode) } : {}),
        // 学习链⑦：动态能力（画像达标的 (taskType,cap)——候选放权纯增量；空 Map 时 router 无匹配）
        dynamicCaps: this._dynamicCapsEnv()
      }
      // 逐一路由（每节点独立决策：能力/风险/延迟约束按节点自身画像）。
      // 路由异常（force 禁用等）不得中断整批：该节点标记 failed + 记 attempts，其余正常执行
      const routed = level.map((node) => {
        try {
          return this.routeNodeOne(node, env, args, task)
        } catch (error) {
          this.recordNodeFailure(node, task, error, args.parent)
          return { node, decision: null, ranked: [] }
        }
      })
      // 4：路由失败（decision=null，如 force 禁用/模型不存在）→ **跳过执行**——
      // 此前以 decision.chosen 缺失回退 L0_ENTRY('tool') 占位模型继续执行：产生误导性第二 attempt
      // （JSON 解析错误），掩盖硬事实原因（已禁用文本）→ 硬事实恢复门据此失效。留痕已在路由 catch 完成。
      const settled = await settlePool(routed.map((item) => () => item.decision
        ? this.executeOneNode(task, item.node, item.decision, item.ranked, args, budget, parent, maxParallel, mode, degraded)
        : { nodeId: item.node?.id, status: 'failed', reason: 'routing-failed' }), maxParallel)
      // 观测 MQC：仅对"完成"节点计升级步进（routed 与 settled 同序；异常条目由下方留痕）
      routed.forEach((item, i) => {
        const s = settled[i]
        if (!item || !s || s.error || s.status !== 'complete') return
        const m = observedMqcOf(item.ranked ?? [], s.decision?.chosen)
        if (m !== null) mqcValues.push(m)
      })
      // error 条目（执行异常被 settlePool 捕获）不混入结果（与 executeTree 同口径）；
      // 但必须留痕：标记节点 failed（可被 cortex_recover 恢复），否则节点停 pending 且异常无痕
      settled.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(routed[i]?.node ?? null, task, new Error(s.error), args.parent)
      })
      results.push(...settled.filter((s) => s && !s.error))
    }
    // compute 引擎节点批（确定性零成本；模型批次完成后跑——依赖父结果已在上面 settle）
    if (computeNodes.length > 0) {
      const computed = await settlePool(computeNodes.map((node) => () => this.runComputeNode(task, node, args.parent, args)), maxParallel)
      // compute 异常同样留痕（与执行器同口径——否则节点停 pending 且无痕）
      computed.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(computeNodes[i] ?? null, task, new Error(s.error), args.parent)
      })
      results.push(...computed.filter((s) => s && !s.error))
    }
    // 任务级停止条件检查（STOP-1/2/3/4 记录到任务）。
    // 空 results（全部节点异常被 settlePool 捕获）不得触发 STOP-1（空数组 every 恒真误报"质量达标"）。
    // STOP-2 为真实观测 MQC：存在"实际升级且 ΔQ/ΔC < 阈值"才触发（无升级/全选最便宜 → 不触发），
    // 不再硬编码 mqcMet:true（此前部分失败批次一律误报 STOP-2）
    const mqcMet = mqcStopOf(mqcValues, this.config.mqcThreshold)
    const stop = checkStop(budget, {
      qualityMet: results.length > 0 && results.every((r) => r.status === 'complete'),
      mqcMet, timeUsedMs: results.reduce((s, r) => s + (r.latencyMs ?? 0), 0),
      latencyBudgetMs: task.profile?.latency_requirement_ms
    })
    this.store.update('tasks', { ...task, budget: serializedBudget(budget), stop: stop, degraded: isDegraded(budget) })
    // 治理裁决（部门模式，幂等）：本批完成/失败的节点统一裁决——单一收口点覆盖多投票/统计/引擎等
    // 全部执行路径（逐分支插入必漏），命中否决即冻结下游
    const governance = this.applyGovernance(taskId, { nodeIds: nodes.map((n) => n.id), parent })
    if (governance.vetoes.length > 0) {
      for (const v of governance.vetoes) this.log.warn(`cortex: 治理否决 ${v.nodeId}（${v.probeId ?? '-'}）：${v.reasons.map((r) => r.code).join('/')} → 冻结 ${v.frozen.length} 个下游节点`)
    }
    // 对抗模型治理复核（阶段二）：规则先行、模型对抗在后——只对高影响节点花钱（配置可关）
    const adversarial = await this.applyAdversarial(taskId, { nodeIds: nodes.map((n) => n.id), parent })
    if (adversarial.challenged > 0) this.log.warn(`cortex: 对抗复核命中 ${adversarial.challenged} 个节点（否决 ${adversarial.vetoes}）`)
    return { taskId, results, stop, degraded: isDegraded(budget), mqcMet, governance, adversarial }
  }

  /**
   * 单节点路由决策（execute 与递归树执行共用）：
   * force_models（显式） > 模型偏好 ★（用户首选的**第一顺位**） > 动态路由（按任务所需能力自动匹配）；
   * `defaultExecutorModel` **不在此优先级链中**——它是**兜底模型**（最后一道，且须显式启用），
   * 仅当能力匹配零候选或选定模型不可用时生效（见 resolveExecutorModel）。
   */
  routeNodeOne(node, env, args, task) {
    // force_models：显式指定模型执行（如"调用 Qwen3.8-9B-GGUF"），跳过路由评分——
    // 确保用户指定的模型必定收到请求（本地/第三方模型调试与定向使用的确定性通路）
    const forced = Array.isArray(args?.force_models) && args.force_models.length > 0
      ? args.force_models.filter(Boolean)
      : []
    if (forced.length > 0) {
      const forceEntries = forced.map((id) => this.model(id)).filter(Boolean)
      if (forceEntries.length === 0) throw new Error(`force_models 未在注册表中: ${forced.join(', ')}`)
      // 用户禁用的模型不得作为工具模型调用（显式指定同样拦截）
      const disabled = forceEntries.filter((m) => m.status !== 'active')
      if (disabled.length > 0) throw new Error(`force_models 模型已禁用，不可调用: ${disabled.map((m) => m.id).join(', ')}`)
      return {
        node,
        decision: { nodeId: node.id, chosen: forceEntries[0].id, provider: forceEntries[0].provider, tier: forceEntries[0].tier, mode: 'forced', score: 1, quality: null, costPerCall: 0, reason: `forced model: ${forceEntries.map((m) => m.id).join(', ')}`, degraded: env.degraded },
        ranked: forceEntries.map((m) => ({ model: m.id, provider: m.provider, tier: m.tier, score: 1, quality: null, successRate: m.successRate ?? 1, costPerCall: 0, latencyP95Ms: m.latencyP95Ms ?? null }))
      }
    }
    const needCap = node.capabilities ?? []
    const qualityOk = (node.quality_requirement ?? 0.85) < 0.9
    // ① 模型偏好 ★ = **能力偏好的一种场景**（需求 4.5，用户口径）：
    //    偏好不绕过能力匹配——只有当节点所需能力与该偏好模型的能力匹配（或节点无能力要求）时才优先采用；
    //    不匹配时**不强行指定**（旧行为会带能力不匹配直接执行），而是把"偏好能力"代入动态路由评分，
    //    让**具备同一能力偏好的模型**优先被匹配（prefBoost 审计命中方式）。
    const sessionPrefId = this.preferredModelId()
    const sessionPref = sessionPrefId ? this.model(sessionPrefId) : null
    // 能力偏好签名 = 偏好模型自身能力 ∩（剔除 general/all：人人都有、无区分度）
    // **∪ 文案解析出的能力标签**（一次低成本模型解析 + 缓存）——使"图文混排"这类口语文案也能命中对应能力。
    const parsedCaps = (() => {
      const parsed = this._preferredModel?.parsed ?? null
      const curReason = this.preferenceReason()
      if (!parsed || !curReason || parsed.text !== curReason) return []
      return parsed.caps.map(String)
    })()
    const prefCapSet = [...new Set([...(sessionPref?.capabilities ?? []).map(String), ...parsedCaps])]
      .filter((c) => c !== 'general' && c !== 'all')
    const capOkPref = needCap.length === 0 || prefCapSet.some((c) => needCap.includes(c))
    // 能力偏好的**区分性信号**：剔除"本节点本来就要求的能力"（所有候选都满足 → 零信息量）。
    // 例：节点需要 document_analysis 时，解析出 {document_analysis,image_analysis} 的有效信号只有 image_analysis；
    // 否则每个候选都算"偏好命中"→ 恒判"多个并列"→ 每次都去问主模型（白花钱且淹没信号）。
    const prefCapSignal = prefCapSet.filter((c) => !needCap.includes(c))
    const prefReason = this.preferenceReason()
    // 偏好文案是否适用于本节点：长文案看覆盖率，短文案/口语描述按命中词元数兜底（避免"输出了文案却不生效"）
    const prefMatch = prefReasonMatch(prefReason, prefNodeContext(node))
    const prefCovered = prefMatch.coverage
    if (sessionPref && sessionPref.status === 'active' && capOkPref && qualityOk && !env.degraded && prefMatch.ok) {
      const note = (prefReason ? `；偏好内容: ${prefReason}` : '') + '；能力偏好命中（偏好模型自身）'
      return {
        node,
        decision: { nodeId: node.id, chosen: sessionPref.id, provider: sessionPref.provider, tier: sessionPref.tier, mode: 'preferred-session', score: 1, quality: sessionPref.defaultQuality ?? null, costPerCall: 0, reason: 'preferred model (capability preference): ' + sessionPref.id + note, degraded: env.degraded, prefBoost: 'model' },
        ranked: [{ model: sessionPref.id, provider: sessionPref.provider, tier: sessionPref.tier, score: 1, quality: sessionPref.defaultQuality ?? null, successRate: sessionPref.successRate ?? 1, costPerCall: 0, latencyP95Ms: sessionPref.latencyP95Ms ?? null, prefBoost: 'model' }]
      }
    }
    let prefSkip = null
    if (sessionPref) {
      if (sessionPref.status !== 'active') prefSkip = 'preferred model not active'
      else if (!capOkPref) prefSkip = `preferred capability mismatch (${prefCapSet.join('/')} ∩ ${needCap.join('/')} = ∅)（偏好模型不入选本节点，但其能力偏好与偏好文案仍参与选型）`
      else if (!qualityOk) prefSkip = 'preferred quality target >=0.9'
      else if (env.degraded) prefSkip = 'preferred degraded'
      else prefSkip = `preferred reason not covered (coverage ${round4(prefCovered)}<${PREFERENCE_REASON_COVERAGE} 且命中 ${prefMatch.hits}<${PREF_REASON_MIN_HITS})`
    }
    // 能力偏好 / 偏好文案代入动态路由：偏好模型自身（**仅当它与本节点所需能力相容**）+ 其能力标签 +
    // 用户录入的偏好文案（与候选能力画像文本匹配 → 越贴合越优先）。
    // 生效条件：偏好内容覆盖本节点场景且非降级——**不要求偏好模型自身能力相容**：
    // 即使偏好模型做不了本节点（如小模型遇图片任务），用户录入的"这篇文案描述的能力偏好"仍应参与选型
    // （否则文案形同虚设）；偏好模型自身是否入选仍由能力硬过滤决定，绝不强行指派。
    const prefApplies = Boolean(sessionPref) && prefMatch.ok && !env.degraded
    const prefEnv = prefApplies
      ? {
          preferredIds: sessionPref.status === 'active' && capOkPref ? [sessionPref.id] : [],
          // 能力偏好信号（已剔除节点自身要求的能力——零信息量）；文案匹配仍用完整签名
          preferenceCapabilities: prefCapSignal,
          preferenceReason: prefReason
        }
      : {}
    // ② 兜底模型（配置 defaultExecutorModel，缺省=主模型）**不再作为第一顺位采用**：
    // 旧行为把它当"工具模型偏好"直接 return（跳过能力匹配），与"兜底"语义相反——
    // 现在它只在**能力匹配零候选或选定模型不可用**时兜底（见 resolveExecutorModel），
    // 且必须先经控制台/CLI 显式启用（默认不启用）。
    const fallbackSetting = this._executorFallback ?? this.loadExecutorFallback()
    const fallbackNote = fallbackSetting.enabled
      ? `executor-fallback on: ${(fallbackSetting.modelId ?? this.primaryModelId()) ?? 'primary'}`
      : 'executor-fallback off'
    // 路由用模型视图（执行样本充足时以真实成功率参与评分）
    // 探针预算硬配额（阶段二）：该探针在本任务内预算用尽 → **本节点**候选收紧为 L0/L1（含缓存）。
    // 注意用**局部副本**：env 是按层共享的对象，直接改会污染同层其它探针的节点（部门间不得互相牵连）。
    const budgetLocked = this.probeBudgetLockedFor(node, task, args.parent ?? null)
    if (budgetLocked) env = { ...env, probeBudgetLocked: true }
    // S 档配额超限时从动态路由候选剔除 L3（先走低成本候选；达标升级仍由恢复链按需进行）
    let candidates = this.routingModels()
    const gateRoute = this.sTierGate(task, node.id)
    if (gateRoute.ok === false) candidates = candidates.filter((m) => !isSTier(m))
    // 图片任务闭环（D1）：节点含图像输入但未声明 image_analysis 能力 → 把 image_analysis 并入
    // 路由 need——声明了该能力的模型（静态/动态/视觉启发式）才进候选；文本模型被路由期拦截
    // （此前候选不过滤、由 executor 预检事后拒绝 + 恢复链切换——路由期"图片路由未闭环"）。
    // MEDIA_EXCLUSIVE 阻止 general 回退；force_models 在上面已 return（不受影响）。
    const hasImageInput = detectMedia(node).hasImage
    const routingCaps = hasImageInput && !(node.capabilities ?? []).includes('image_analysis')
      ? [...(node.capabilities ?? []), 'image_analysis']
      : node.capabilities
    // 能力偏好（模型偏好场景）代入路由 env：偏好模型自身 + 其能力标签 → 候选评分加权（同能力偏好优先匹配）
    const routeEnv = Object.keys(prefEnv).length > 0 ? { ...env, ...prefEnv } : env
    const r = routeNodes(candidates, [{
      nodeId: node.id, taskType: node.taskType, capabilities: routingCaps,
      risk: node.risk ?? 0.5, expected_output_tokens: node.expected_output_tokens ?? task.profile?.expected_output_tokens ?? 2000
    }], routeEnv)
    const dynamicDecision = r.decisions[0]
    // 偏好未采纳原因 / 兜底开关状态附着到路由决策（prefSkip / executorFallback；审计与页面可见，
    // 也解释"为什么这个节点用了兜底模型"）
    return {
      node,
      decision: {
        ...(prefSkip ? { ...dynamicDecision, prefSkip } : dynamicDecision),
        ...(dynamicDecision?.chosen == null && fallbackSetting.enabled ? { executorFallbackAvailable: this.executorFallbackModel()?.id ?? null } : {})
      },
      ranked: r.rankedByNode[node.id] ?? [],
      fallbackNote
    }
  }

  /**
   * 递归任务树调用（recursive: true）：从任务根开始按 DAG 就绪度自动调度——
   * 就绪的叶子/聚合节点执行；聚合节点（非 executor 且子节点全部完成）把子结果汇总为输出。
   * 无需 A 逐批指定 node_ids；安全边界沿用 decompose 限制。
   */
  async executeTree(taskId, parent, args = {}) {
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const mode = args.mode ?? this.autoMode(task)
    const budget = this.budgetOf(task)
    const degraded = isDegraded(budget)
    const env = {
      mode,
      mqcThreshold: this.config.mqcThreshold,
      degraded,
      highCostLocked: highCostLocked(budget),
      budgetPerCall: remaining(budget) / Math.max(1, pendingLeafCount(this.store, taskId) + 1),
      // 学习链③：已应用的拟合权重覆盖该模式基线（同 executeTree 口径）
      ...(this._routingWeightsFor(mode) ? { weights: this._routingWeightsFor(mode) } : {}),
      latencyBudgetMs: task.profile?.latency_requirement_ms ?? Infinity,
      multiVote: args.multi_vote ?? 1,
      // 领域维度（递归链同口径）
      domain: task.profile?.domain ?? null,
      dynamicCaps: this._dynamicCapsEnv()
    }
    const maxParallel = Math.max(1, Math.min(args.max_parallel ?? 4, 8))
    const results = []
    const mqcValues = [] // 观测 MQC（STOP-2 依据）：递归链与批执行同标准
    let round = 0
    for (;;) {
      if (++round > this.config.maxDepth * 2 + 4) break // 防御环：极端情况收敛
      const all = this.store.taskNodes(taskId)
      // done 含 failed 终态——此前 recursive 调度对 failed 节点每轮重复执行（attempt 成倍堆积），
      // failed 是终态（恢复升级由 recover 显式驱动，不自动重试）；聚合 finished 语义与 done 一致（部分结果也汇总）
      // 多投票共识结果 conflict（仲裁）与 review（待 A 复核）同为**交 A 终态**——不再每轮重复执行（实机：16 次 attempt 堆积）
      const done = (n) => ['complete', 'accepted', 'replaced', 'human_review', 'conflict', 'review'].includes(n.status) || (n.status ?? '').startsWith('failed')
      // 治理冻结（部门模式 fail-closed）：blocked_by_veto 既**不可执行**也**不算依赖已满足**——
      // 使依赖它的下游保持未就绪，任务停在明确状态（等待显式解除），而不是静默用残缺结果推进
      const frozen = (n) => n.status === 'blocked_by_veto'
      // 聚合触发条件：子节点进入终态（含 failed，已获部分结果也汇总）；冻结节点不算"子节点已完成"
      const finished = (n) => done(n) && !frozen(n)
      const ready = all.filter((n) => {
        if (done(n) || frozen(n)) return false
        const children = this.store.children(taskId, n.id)
        if (children.length > 0 && n.type !== 'executor' && n.type !== 'compute') {
          // 聚合节点：子节点全部终止（完成或失败）才就绪
          return children.every((c) => finished(c))
        }
        // compute（L0 引擎节点）——依赖者终态即就绪（无子节点；输入解析在 runComputeNode 内）
        if (n.type === 'compute') {
          const depsOk = (n.depends_on ?? []).every((dep) => {
            const depNode = this.store.getNode(taskId, dep)
            return !depNode || done(depNode)
          })
          return depsOk && children.every((c) => done(c))
        }
        if (n.type !== 'executor') return false // 规划根：由 A 拆解，不自动执行
        const depsOk = (n.depends_on ?? []).every((dep) => {
          const depNode = this.store.getNode(taskId, dep)
          return !depNode || done(depNode)
        })
        const childrenOk = children.every((c) => done(c))
        return depsOk && (children.length === 0 || childrenOk)
      })
      if (ready.length === 0) break
      // compute（L0 引擎节点）独立批并行（确定性、零成本）；聚合节点在子完成后的下一轮
      const executor = ready.filter((n) => n.type === 'executor')
      const computes = ready.filter((n) => n.type === 'compute')
      const aggregators = ready.filter((n) => n.type !== 'executor' && n.type !== 'compute')
      // 并行 worker 完成序不定：用 Map 按 nodeId 归集路由信息（与 settled 解耦），保证 MQC 对应准确
      const mqcByNode = new Map()
      const settled = await settlePool(executor.map((node) => () => {
        const routed = this.routeNodeOne(node, env, args, task)
        mqcByNode.set(node.id, { ranked: routed.ranked ?? [], chosen: routed.decision?.chosen })
        // 递归模式透传 evaluate/multi_vote（Gate2 与一致性投票在递归链同样生效；缺省保持 none/1）
        return this.executeOneNode(task, node, routed.decision, routed.ranked, { ...args, multi_vote: args.multi_vote ?? 1, evaluate: args.evaluate ?? 'none' }, budget, parent, maxParallel, mode, degraded)
      }), maxParallel)
      settled.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(executor[i] ?? null, task, new Error(s.error), parent)
      })
      settled.forEach((s, i) => {
        if (!s || s.error || s.status !== 'complete') return
        const info = mqcByNode.get(executor[i]?.id)
        if (!info) return
        const m = observedMqcOf(info.ranked, info.chosen)
        if (m !== null) mqcValues.push(m)
      })
      for (const s of settled) if (s && !s.error) results.push(s)
      // compute 引擎节点同层并行（确定性零成本；失败由 recover 修正规格/输入）
      const computeSettled = await settlePool(computes.map((node) => () => this.runComputeNode(task, node, parent, args)), Math.max(1, maxParallel))
      computeSettled.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(computes[i] ?? null, task, new Error(s.error), parent)
      })
      for (const s of computeSettled) if (s && !s.error) results.push(s)
      // 同层聚合节点并行（无相互依赖；异常条目不混入结果——但**必须留痕**：
      // 此前 error 条目被静默过滤 → 聚合节点恒 pending 无 attempts，恢复引擎"no attempt recorded"死锁，
      // 与 executor/compute 批次同构处理（A5）
      const aggSettled = await settlePool(aggregators.map((node) => () => this.aggregateNode(task, node, parent, args)), Math.max(1, maxParallel))
      aggSettled.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(aggregators[i] ?? null, task, new Error(s.error), parent)
      })
      for (const s of aggSettled) if (s && !s.error) results.push(s)
      // 治理裁决（部门模式，幂等）：本轮完成/失败的节点做 Rule-First 裁决；命中否决 → 冻结下游。
      // 放在每轮结束处（而非各执行分支内）：覆盖 executor/compute/aggregate/多投票**全部路径**，
      // 单一收口点避免遗漏分支导致"某类节点永远不被治理"
      const governance = this.applyGovernance(taskId, { parent })
      if (governance.vetoes.length > 0) {
        for (const v of governance.vetoes) this.log.warn(`cortex: 治理否决 ${v.nodeId}（${v.probeId ?? '-'}）：${v.reasons.map((r) => r.code).join('/')} → 冻结 ${v.frozen.length} 个下游节点`)
      }
      // 对抗模型治理复核（阶段二）：本轮完成/失败的高影响节点做魔鬼代言人质证（命中 → 升级复核/否决）
      const adversarial = await this.applyAdversarial(taskId, { parent })
      if (adversarial.challenged > 0) this.log.warn(`cortex: 对抗复核命中 ${adversarial.challenged} 个节点（否决 ${adversarial.vetoes}）`)
      // 输出 token 上限自动拆解（递归）：本轮 executor 失败且分类为 CONTEXT_FAILURE → 与 recover 同一判定
      // （深度/人工阈值/高风险门）确认为 DECOMPOSE 后只做规划拆解，下一轮循环自然执行子节点并聚合；
      // 不调用 autoSplitOverflowNode（它会 executeTree）以避免在 executeTree 内嵌套重入。
      if (executor.length > 0 && settled.some((s) => s && !s.error && s.status === 'failed')) {
        let splitInRound = false
        for (let i = 0; i < executor.length; i++) {
          const s = settled[i]
          const en = executor[i]
          if (!en || !s || s.error || s.status !== 'failed') continue
          const cur = this.store.getNode(taskId, en.id)
          if (!cur || cur.type !== 'executor' || cur.status !== 'failed' || cur.failureType !== FAILURE_TYPES.CONTEXT_FAILURE) continue
          const at = this.lastAttempt(taskId, cur.id)
          if (!at) continue
          const cnt = this.attemptCount(taskId, cur.id)
          const patterns = this.store.query('failure_patterns', () => true)
          const dec = decideRecovery({
            node: { ...cur, attemptCount: cnt },
            attempt: { ...at, modelTier: at.tier, model: at.model, gate: at.gate ?? null },
            snapshot: this.recoverySnapshot(taskId, cur), patterns, models: this.models, risk: cur.risk ?? 0.5, limits: this.recoveryLimits()
          })
          if (!(dec.action === RECOVERY_ACTIONS.DECOMPOSE && dec.autoExecute === true)) continue
          try {
            const split = await this.splitOverflowIntoSubtasks(task, cur, parent)
            if (!split.ok) {
              if (split.skipped !== 'existing-children') this.log.warn(`cortex: ${cur.id} 输出上限自动拆解未完成: ${split.instruction ?? split.error ?? split.skipped ?? 'unknown'}`)
              continue
            }
            splitInRound = true
            // 父节点本轮失败结果已被替换为 planning 容器：移出 results，避免 STOP-1 质量判定被旧失败条目污染
            for (let j = results.length - 1; j >= 0; j--) if (results[j]?.nodeId === cur.id) results.splice(j, 1)
            this.log.warn(`cortex: ${cur.id} 输出 token 上限 → 自动拆解为 ${split.childIds.length} 个子任务`)
          } catch (error) {
            this.log.warn(`cortex: ${cur.id} 输出上限自动拆解异常: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        if (splitInRound) continue // 子节点/聚合器就绪：回到循环顶部重新调度
      }
      if (executor.length === 0 && computes.length === 0 && aggregators.length === 0) break
    }
    // STOP-2 为真实观测 MQC（与 execute 同标准；不再硬编码 true）
    const mqcMet = mqcStopOf(mqcValues, this.config.mqcThreshold)
    const stop = checkStop(budget, {
      qualityMet: results.length > 0 && results.every((r) => r.status === 'complete'),
      mqcMet, timeUsedMs: results.reduce((s, r) => s + (r.latencyMs ?? 0), 0),
      latencyBudgetMs: task.profile?.latency_requirement_ms
    })
    // 工作流控制（阶段三，递归树同口径）：被暂停/终止/隔离跳过的节点不计入成功/失败口径，
    // 并以 CONTROL 停止码回报（否则递归会一直空转到 maxRounds）。
    const control = this.controlOf(taskId)
    const skipped = results.filter((r) => r?.skipped === true)
    const stopFinal = skipped.length > 0
      ? { code: 'CONTROL', reason: skipped[0].detail ?? control.status, control: { status: control.status, isolated: control.isolated } }
      : stop
    this.store.update('tasks', { ...task, budget: serializedBudget(budget), stop: stopFinal, degraded: isDegraded(budget) })
    return { taskId, results, stop: stopFinal, degraded: isDegraded(budget), recursive: true, mqcMet }
  }

  /**
   * compute 节点输入解析：compute_input > node.input > depends_on 父结果（后者优先）> task.input > input_refs 首文本文件(≤2MB)。
   * 无法解析 → throw（调用方转 failed 留痕，恢复引擎可 decompose 修正）。
   */
  resolveComputeInput(node, task) {
    if (node.compute_input !== undefined && node.compute_input !== null) return node.compute_input
    // DAG 语义——depends_on 的完成结果才是数据源（planAgent 生成"提取→计算"对：计算必须吃提取输出，
    // 而非继承的 task.input 对象）；无依赖完成结果才回退 node.input/task.input
    // 验收通过后依赖节点状态为 accepted；与 complete 同为可消费的完成结果（否则复核重跑后 compute 丢数据源）
    const deps = (node.depends_on ?? []).map((d) => this.store.getNode(node.taskId, d))
      .filter((d) => d && (d.status === 'complete' || d.status === 'accepted') && d.resultValue != null)
    if (deps.length > 0) return deps.at(-1).resultValue
    if (node.input !== undefined && node.input !== null && node.input !== '') return node.input
    if (task.input !== undefined && task.input !== null) return task.input
    if (Array.isArray(node.input_refs) && node.input_refs.length > 0) {
      const f = String(node.input_refs[0])
      try {
        const st = fs.statSync(f)
        if (st.size > 2 * 1024 * 1024) throw new Error('输入文件过大（' + st.size + 'B > 2MB）——请用 input/compute_input 提供 JSON 数组或切分')
        return fs.readFileSync(f, 'utf8')
      } catch (e) {
        throw new Error('输入文件不可读: ' + f + '（' + (e instanceof Error ? e.message : String(e)) + '）')
      }
    }
    throw new Error('无可用输入（compute_input/node.input/依赖结果/task.input/input_refs 均为空）')
  }

  /**
   * 引擎输出契约映射：output_schema 声明 → 统计键名逐键映射 op 确定性计算；
   * records 键透传记录本身；未映射键且 additionalProperties:false → 确定性拒绝（不编造=诚实失败，恢复引擎修正契约）。
   * @returns {{value: object, gate0: object, mapped: {usable: string[], unmapped: string[]}|null}}
   */
  engineStatsValue(schema, records, result, extras = {}) {
    let s = schema ?? null
    for (let i = 0; i < 2 && typeof s === 'string'; i++) { try { s = JSON.parse(s) } catch { break } }
    if (!s || typeof s !== 'object') {
      return {
        value: { stats: result.stats, records: (records?.length ?? result.records ?? 0), support: extras.support ?? null, rounds: extras.rounds ?? null, engine: true },
        gate0: { ok: true, violations: [] },
        mapped: null
      }
    }
    const props = s.properties ?? {}
    const valueObj = {}
    const usable = []
    const unmapped = []
    const violations = []
    for (const key of Object.keys(props)) {
      if (key === 'records') { valueObj.records = records; usable.push(key); continue } // records 键透传：记录即产物
      // ① 引擎已算出的**同名 op 键**优先（group_by/top/count_distinct/percentage/term_frequency…）：
      //    此前只认 schemaKeyToOp 别名表 → 规划器按 compute.ops 声明的键（如 group_by/top/count_distinct）
      //    被判 unmapped，引擎明明算对了却以 Gate0 失败告终（实测：提取→分组统计的 compute 节点必挂）。
      const direct = statsKeyFor(result?.stats, key)
      if (direct) { valueObj[key] = result.stats[direct]; usable.push(key); continue }
      const op = schemaKeyToOp(key)
      if (!op) { unmapped.push(key); continue }
      try {
        // ② 别名键：优先取引擎**已按真实输入算好**的 result.stats[op]——纯文本统计（records=null）时
        // 若改由 `computeStats(op, records??[])` 重算，会把 term_frequency 等键算成空（records=[]），
        // 而 result.stats 已含 text 输入的正确统计（如词频/字数）——此前纯文本 schema 映射丢失数据。
        const pre = (result?.stats ?? {})[String(op.op)]
        valueObj[key] = pre !== undefined ? pre : computeStats(op, records ?? []).stats[String(op.op)]
        usable.push(key)
      } catch (e) {
        violations.push('键 ' + key + ' 无法确定性计算: ' + (e instanceof Error ? e.message : String(e)))
      }
    }
    const mapped = { usable, unmapped }
    if (unmapped.length > 0 && s.additionalProperties === false) {
      // 诊断必须给出**可执行的修正路径**：直接列出本节点规格实际会产出的 op 键（引擎算过哪些键一目了然）
      const available = Object.keys(result?.stats ?? {})
      return { value: valueObj, gate0: { ok: false, violations: ['output_schema 存在无法由引擎确定性计算的键: ' + unmapped.join(', ') + '——请改用 count/sum/avg/min/max/median/percentage/count_distinct（去重计数）/group_by（分组）/top（排行）/term_frequency（词频）等统计键，或在 compute.ops 里显式声明该 op（本节点引擎本次可用键: ' + (available.length > 0 ? available.join(', ') : '无') + '）；也可删除 output_schema（引擎输出默认统计外壳）', ...violations] }, mapped }
    }
    if (violations.length > 0) return { value: valueObj, gate0: { ok: false, violations }, mapped }
    return { value: valueObj, gate0: gate0Check(s, valueObj), mapped }
  }

  /**
   * compute 树节点（V8.0 §5.1 L0 节点）：确定性计算——零模型调用、零成本。
   * 规格：node.compute_spec（{op}/{ops:[...]}/{field,ops}——缺省按 goal 推断）；
   * 输出：引擎统计外壳或 output_schema 契约映射（Gate0 确定性校验）。
   */
  async runComputeNode(task, node, parent, args = {}) {
    const startedAt = Date.now()
    const now = new Date().toISOString()
    // 执行时先检查 L0 是否存在——显式 l0 声明 > 显式 compute_spec（规格即意图：内置引擎，不被关键词误命中）> 关键词命中的已有能力
    // planAgent 生成的 compute 节点带 compute_spec + goal 含"统计"等泛词——关键词命中会误跑别的能力（实机：数组长度能力吃掉词频任务）
    if (node.l0 || (!node.compute_spec && !node.compute && matchL0(this._l0Capabilities ?? [], node))) return this.runL0Node(task, node, parent, args)
    const fail = (message) => {
      this.store.append('attempts', {
        id: newId('att'), taskId: task.id, nodeId: node.id,
        model: 'engine', tier: 'L0', role: ROLES.L0,
        stopReason: 'error', status: 'failed',
        usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
        gate0: { ok: false, violations: [message] }, selfCheck: null, gate: null,
        failureType: FAILURE_TYPES.QUALITY_FAILURE, reason: message,
        upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0,
        kind: 'compute'
      })
      this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'compute', model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
      this.store.update('nodes', { ...node, status: 'failed', attemptId: null, finalModel: null, failureType: FAILURE_TYPES.QUALITY_FAILURE, failureReason: message })
      return { nodeId: node.id, status: 'failed', cost: 0, latencyMs: Date.now() - startedAt, reason: message }
    }
    let input
    try { input = this.resolveComputeInput(node, task) } catch (e) { return fail('compute: ' + (e instanceof Error ? e.message : String(e))) }
    // 词频类计算同样归一化——依赖提取结果（{term,position} 等形状）→ wordsFromRecords 词元化，口径与提取无关
    const textStats = /词频|频率|出现次数|frequency|词数|频次/i.test(String(node.goal ?? ''))
    if (textStats) {
      try {
        const norm = normalizeComputeInput(input)
        if (norm.records) input = wordsFromRecords(norm.records)
      } catch { /* 非数组输入：维持原样（computeStats 校验兜底） */ }
    }
    const spec = (node.compute_spec && typeof node.compute_spec === 'object') ? node.compute_spec : inferComputeSpec(node.goal)
    let result
    try { result = computeStats(spec, input) } catch (e) { return fail('compute: ' + (e instanceof Error ? e.message : String(e))) }
    // 契约映射用记录数组（文本输入时 records=null → 映射键需数组，报错明确）
    let records = null
    try { records = normalizeComputeInput(input).records } catch { records = null }
    const { value, gate0, mapped } = this.engineStatsValue(node.output_schema, records, result, {})
    const ok = gate0.ok
    const selfCheck = { confidence: 1, completed: 1, missing: 0 } // 引擎输出确定：无主观不确定
    const quality = ok ? selfCheckQuality(selfCheck) : null
    this.store.append('attempts', {
      id: newId('att'), taskId: task.id, nodeId: node.id,
      model: 'engine', tier: 'L0', role: ROLES.L0,
      stopReason: ok ? 'completed' : 'error', status: ok ? 'complete' : 'failed',
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      gate0, selfCheck, gate: null, failureType: ok ? null : FAILURE_TYPES.QUALITY_FAILURE,
      reason: ok ? null : (gate0.violations.join('; ') || null), upgrade: false, fallback: false,
      critical: false, multi: false, repeat: false, voteIndex: 0,
      kind: 'compute'
    })
    this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'compute', model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
    this.store.update('nodes', {
      ...node, status: ok ? 'complete' : 'failed', attemptId: null, finalModel: ok ? 'engine' : null,
      resultValue: value, quality: quality ?? null, qualityScore: quality ? asQualityScore(quality) : null,
      quality_source: ok ? 'engine' : 'engine-failed',
      statistics: { kind: 'compute', spec: spec.ops ?? [spec.op], mapped },
      // 失败元数据口径统一：成功清除上一轮失败标记；失败写入确定性拒绝原因（界面可直接展示）
      ...this.nodeStatusPatch(ok ? 'complete' : 'failed', { failureReason: ok ? null : (gate0.violations.join('; ') || null) })
    })
    return {
      nodeId: node.id, status: ok ? 'complete' : 'failed', cost: 0, usage: null,
      value, latencyMs: Date.now() - startedAt, fromCache: false,
      statistics: { compute: result.stats }
    }
  }

  /**
   * 同构分片结果的**确定性合并**（聚合节点快通道）：零模型调用、零成本、记录零改写。
   * 分片任务（split）的聚合语义本就是"同一契约的各片结果拼接"——交给模型合并既花钱又可能重排/丢条
   * （实机：2 片 records 合并 = 1 次模型调用 $0.0003，且输出形状取决于弱模型）。
   * 仅在**契约可直接满足**时生效，否则返回 null 交回模型综合路径（保守：不猜聚合语义、不改变异构行为）：
   *  ① 各片结果均为数组 → 直接拼接；
   *  ② 各片结果均为对象，且**剥掉外壳噪声后仅含同一个数组键**（records/items/data…，键集合须完全一致）
   *     → 拼接该键；含非空标量键/多数组键/键不一致（异构结果）→ 交模型（不臆造聚合口径）；
   *  ③ 合并结果必须通过 Gate0 契约校验；未声明契约 → 默认 result/summary 外壳（与模型路径同形状）。
   *
   * 外壳噪声定义（实机教训）：执行器的结构化输出除产物键外还带 `_selfcheck`（自检）与
   * **空值键**（如 `artifacts: []`），且**各片噪声键未必一致**（实测同批两片：一片 `{records,_selfcheck,artifacts}`、
   * 一片 `{records,_selfcheck}`）——不归一化噪声会让"同构分片"被判为异构，快通道永远不命中（实测退化为模型合并）。
   * @param {Array<object>} children 已完成子节点（含 resultValue）
   * @param {object|null} schema 聚合节点输出契约（已解析）
   * @returns {object|null} 合并值；不可确定性合并 → null
   */
  deterministicMerge(children, schema) {
    if (!Array.isArray(children) || children.length === 0) return null
    const vals = children.map((c) => c.resultValue)
    if (vals.some((v) => v === null || v === undefined)) return null
    let merged = null
    let arrayKey = null
    const schemaArrayKeyOf = (o) => {
      const props = o?.properties ?? {}
      return Object.keys(props).find((k) => props[k]?.type === 'array') ?? null
    }
    if (vals.every((v) => Array.isArray(v))) {
      merged = vals.flat()
      arrayKey = schemaArrayKeyOf(schema) ?? 'records'
    } else if (vals.every((v) => v && typeof v === 'object' && !Array.isArray(v))) {
      // 噪声键：`_selfcheck`/`selfCheck`（自检外壳）+ 空值键（null/''/空数组/空对象，如 artifacts:[]）
      const isNoise = (k, v) => k === '_selfcheck' || k === 'selfCheck' || v == null || v === ''
        || (Array.isArray(v) && v.length === 0)
        || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0)
      const keysOf = vals.map((v) => Object.keys(v).filter((k) => !isNoise(k, v[k])))
      // 各片"产物键集合"必须完全一致（含顺序无关比较）
      const same = keysOf.every((ks) => ks.length === keysOf[0].length && ks.every((k, i) => k === keysOf[0][i]))
      if (!same) return null
      const keys = keysOf[0]
      const arrayKeysOf = (v) => Object.keys(v).filter((k) => k !== '_selfcheck' && k !== 'selfCheck' && Array.isArray(v[k]))
      let key = null
      if (keys.length === 1 && Array.isArray(vals[0][keys[0]])) key = keys[0]     // 唯一产物键且为数组 → 记录键
      else if (keys.length === 0) {
        // 全片产物皆空（如提取到 0 条记录）：优先用**契约声明的数组键**（空 artifacts 与空 records 无法凭形状区分），
        // 无契约才要求唯一数组键；拼接后仍为空但契约形状保持
        const ak = arrayKeysOf(vals[0])
        const declared = schemaArrayKeyOf(schema)
        if (declared && ak.includes(declared)) key = declared
        else if (ak.length === 1) key = ak[0]
      }
      if (key === null) return null
      if (!vals.every((v) => Array.isArray(v[key]))) return null
      merged = vals.flatMap((v) => v[key])
      arrayKey = key
    } else {
      return null // 标量/混合形态：无确定合并语义
    }
    if (schema) {
      const candidate = { [arrayKey]: merged }
      return gate0Check(schema, candidate).ok ? candidate : null
    }
    return { result: merged, summary: `确定性合并 ${vals.length} 个分片（共 ${merged.length} 条记录，零模型调用）` }
  }

  /**
   * 聚合节点：把子节点结果汇总为结构化输出（低成本 chat 汇总；无模型时直接拼接）。
   * 加固（禁用模型绝不调用 + 递归门控一致性）：
   *  ① 聚合模型仅取 active（active 评估器 → 最便宜 active 含 general → 兜底模型（仅启用时））；
   *  ② 节点声明 output_schema 时按 schema 生成并跑 Gate0（确定性校验），失败降级 merged 且留痕；
   *  ③ signal 透传（不用新 AbortController）；④ latencyMs 真实计时；⑤ 同层聚合由调用方并行调度。
   */
  async aggregateNode(task, node, parent, args = {}) {
    const children = this.store.children(task.id, node.id).filter((c) => ['complete', 'accepted'].includes(c.status))
    const inputs = children.map((c) => ({ id: c.id, goal: c.goal, result: c.resultValue ?? c.quality ?? null }))
    // active-only 模型选择（顺序遵循"兜底最后"语义）：评估器/最便宜 general 优先，
    // 兜底模型仅在**用户显式启用**时参与（未启用 → 跳过，避免把兜底当第一顺位）
    const model = this.activeEvaluatorModel()
      ?? this.models.filter((m) => m.status === 'active' && (m.capabilities ?? []).includes('general'))
        .sort((a, b) => (a.price?.inputPer1k ?? 9) - (b.price?.inputPer1k ?? 9))[0]
      ?? this.executorFallbackModel(parent)
      ?? null
    const startedAt = Date.now()
    // 节点输出 schema（可能为字符串——一次解析；未声明 → 默认 result/summary 外壳）
    let schema = node.output_schema ?? null
    for (let i = 0; i < 2 && typeof schema === 'string'; i++) {
      try { schema = JSON.parse(schema) } catch { break }
    }
    if (!schema || typeof schema !== 'object') schema = null // 非对象契约（空串/数字）→ 按未声明处理
    let value = null
    let usage = { input: 0, output: 0, cached: 0 }
    let cost = 0
    let gate0 = { ok: true, violations: [] }
    // ── 确定性合并快通道（同构分片）：见 deterministicMerge 注释——零模型调用、记录不被改写 ──
    const mergedValue = this.deterministicMerge(children, schema)
    if (mergedValue !== null) {
      const status = 'complete'
      this.store.append('attempts', {
        id: newId('att'), taskId: task.id, nodeId: node.id,
        model: 'engine', tier: 'L0', role: ROLES.L0,
        stopReason: 'completed', status, usage: { input: 0, output: 0, cached: 0 }, cost: 0,
        latencyMs: Date.now() - startedAt, gate0: { ok: true, violations: [] }, selfCheck: null,
        gate: null, failureType: null, reason: null, upgrade: false, fallback: false,
        critical: false, multi: false, voteIndex: 0, kind: 'aggregate-engine'
      })
      this.store.append('usage', {
        taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'aggregate-engine',
        model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: new Date().toISOString()
      })
      this.store.update('nodes', {
        ...node, status, resultValue: mergedValue, finalModel: 'engine',
        aggregate: { kind: 'deterministic', children: children.length },
        ...this.nodeStatusPatch(status)
      })
      if (status === 'complete') this.invalidateAggregateAncestors(task.id, node.id)
      return { nodeId: node.id, status, cost: 0, usage: { input: 0, output: 0, cached: 0 }, value: mergedValue, latencyMs: Date.now() - startedAt, aggregate: 'deterministic' }
    }
    if (model && this.ctx?.get?.('llm')) {
      const prompt = schema
        ? [
            'You are an aggregator. Merge the child subtask results and return ONE JSON object matching EXACTLY the declared schema.',
            `Parent goal: ${node.goal ?? ''}`,
            `Child results: ${JSON.stringify(inputs).slice(0, 16000)}`,
            `Output schema: ${JSON.stringify(schema)}`,
            'Return JSON only (no prose, no markdown fenced).'
          ].join('\n')
        : [
            'You are an aggregator. Merge the child subtask results into one compact summary JSON.',
            `Parent goal: ${node.goal ?? ''}`,
            `Child results: ${JSON.stringify(inputs).slice(0, 16000)}`,
            'Return JSON: {"result": <merged output: object or array>, "summary": "one-line summary"}'
          ].join('\n')
      const chat = await runChatCompletion(this.ctx, model, prompt, args.signal ?? null)
      usage = chat.usage
      cost = computeCost(model, usage, peakScaleOf(undefined, this.config?.peakPricing))
      // 聚合成本入执行池（此前只写 usage/attempts 不入池——池 used 低估、STOP-3 判定滞后）
      if (cost > 0 && task.budget) {
        try {
          const b = this.budgetOf(task)
          this._budgetSpend(task.id, b, 'exec', cost)
          this.store.update('tasks', { ...task, budget: serializedBudget(b) })
        } catch (error) { /* 池记账失败不阻断聚合 */ this.log.warn(`cortex: 聚合入池异常: ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (chat.ok) {
        if (schema) {
          // 有契约：Gate0 确定性校验（聚合输出也必须过门控——与叶子执行同一标准）
          gate0 = gate0Check(schema, chat.output)
          value = gate0.ok ? chat.output : null
        } else {
          value = chat.output
        }
      }
      if (value === null) value = { merged: inputs } // 失败/违规兜底：保留子结果（绝不留空）
    } else {
      value = { merged: inputs }
    }
    const status = value !== null ? 'complete' : 'failed'
    this.store.append('attempts', {
      id: newId('att'), taskId: task.id, nodeId: node.id,
      model: model?.id ?? 'local', tier: model?.tier ?? 'L0', role: roleOfTier(model?.tier ?? 'L0'),
      stopReason: status === 'complete' ? 'completed' : 'error', status,
      usage, cost, latencyMs: Date.now() - startedAt, gate0, selfCheck: null,
      gate: null, failureType: status === 'complete' ? null : FAILURE_TYPES.UNKNOWN_FAILURE,
      reason: null, upgrade: false, fallback: false, critical: false, multi: false, voteIndex: 0,
      kind: 'aggregate'
    })
    this.store.append('usage', {
      taskId: task.id, nodeId: node.id, role: ROLES.C, kind: 'aggregate',
      model: model?.id ?? 'local', tier: model?.tier ?? 'L0', tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    this.store.update('nodes', { ...node, status, resultValue: value, finalModel: model?.id ?? 'local', ...this.nodeStatusPatch(status) })
    if (status === 'complete') this.invalidateAggregateAncestors(task.id, node.id)
    return { nodeId: node.id, status, cost, usage, value, latencyMs: Date.now() - startedAt }
  }

  /**
   * 节点失败留痕（路由异常等 executeOneNode 不可达的失败路径）：
   * 标记节点 failed + 写 attempts/usage，供 cortex_recover 恢复决策树接管（不中断整批执行）。
   */
  recordNodeFailure(node, task, error, parent, failureType) {
    try {
      if (!node || !node.id || !task || !task.id) return // 无节点/任务上下文：无留痕对象
      const message = error instanceof Error ? error.message : String(error)
      // 禁用模型强制指定 = 模型可用性缺口（MODEL_FAILURE → 恢复引擎 switch，而非 UNKNOWN→decompose 人工）
      const ft = failureType ?? (String(message).includes('已禁用') ? FAILURE_TYPES.MODEL_FAILURE : FAILURE_TYPES.UNKNOWN_FAILURE)
      const at = new Date().toISOString()
      this.store.append('attempts', {
        id: newId('att'), taskId: task.id, nodeId: node.id,
        model: null, tier: null, role: 'B',
        stopReason: 'error', status: 'failed',
        usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0,
        gate0: { ok: false, violations: [] }, selfCheck: null, gate: null,
        failureType: ft, reason: message,
        upgrade: false, fallback: false, critical: false, multi: false, voteIndex: 0,
        at
      })
      this.store.update('nodes', { ...node, status: 'failed', failureType: ft, failureReason: message })
    } catch { /* 留痕失败不阻断批量执行 */ }
  }

  /**
   * 单节点执行（含多模型一致性投票与单模型路径），由 execute 的调度器并行调用。
   * @returns {Promise<object|null>} 节点结果条目
   */
  /**
   * 单节点执行入口（带收尾）：执行完成后释放该节点的取消信号句柄（防句柄堆积），
   * 其余逻辑在 `_executeOneNodeInner`（单一实现，测试可替换本方法做桩）。
   */
  async executeOneNode(task, node, decision, ranked, args, budget, parent, maxParallel, mode, degraded, replay = null) {
    try {
      return await this._executeOneNodeInner(task, node, decision, ranked, args, budget, parent, maxParallel, mode, degraded, replay)
    } finally {
      this.releaseNodeSignal(task?.id, node?.id)
    }
  }

  async _executeOneNodeInner(task, node, decision, ranked, args, budget, parent, maxParallel, mode, degraded, replay = null) {
    const taskId = task.id
    // 工作流控制门禁（阶段三）：任务已暂停/终止、或该节点调用链被隔离 → 直接跳过（不写 attempt，
    // 因为"没跑"不是"失败"；节点保持 pending，resume/unisolate 后可继续，诚实状态机）。
    const blocked = this.controlBlockOf(taskId, node?.id)
    if (blocked) {
      this.log.warn(`cortex: 节点 ${node?.id} 跳过执行（${blocked.reason}）：${blocked.detail}`)
      return { nodeId: node?.id ?? null, status: 'skipped', reason: blocked.reason, detail: blocked.detail, skipped: true }
    }
    // 偏好选型仲裁（用户口径）：词元近似"未选到"（preferenceUnresolved）或"有多个"（preferenceAmbiguous）时，
    // 交**主模型**根据偏好文案 + 候选能力自行选择（同场景结果缓存；失败回退词元结果，绝不阻断执行）。
    // 仅在偏好适用（router 已判定）时触发——无偏好/偏好不适用时零额外模型成本。
    decision = await this.applyPreferenceArbitration(task, node, decision, ranked, parent)
    // /V3：敏感档多次执行投票（repeat_vote）——弱模型自身 N 轮执行 → 一致/多数汇总；
    // revote = -1 auto：节点敏感 S/M 且 config.sensibleVotes>1 时自动；显式数字则以显式为准
    let votes = Math.max(1, Math.min(args.multi_vote ?? 1, 3))
    const senseLv = qualitySensitiveOf(node ?? {})
    let repeats = 1
    // 显式 repeat_vote ≥2 强制多轮；未指定时仅 M/S 档且配置开启才自动
    const explicit = Number(args.repeat_vote)
    const autoRepeat = Number.isFinite(explicit) && explicit >= 2
      || (args.repeat_vote === undefined && this.config.sensibleVotes > 1 && (senseLv === 'M' || senseLv === 'S'))
    if (autoRepeat) {
      const n = Number.isFinite(explicit) && explicit >= 2 ? explicit : this.config.sensibleVotes
      repeats = Math.max(2, Math.min(Number.isFinite(n) ? n : 3, 5))
    }
    // 路由零候选（媒体独占能力无声明模型等）→ 确定性失败、不发请求——
    // 此前回退 L0_ENTRY('tool') 会发起**真实 LLM 调用**并留下 model='tool' 幽灵 attempt（无诊断）
    // ① 拦截同时落节点（此前只返回不落库 → 节点恒 pending、恢复链被 no attempt 阻断、
    // executeTree 每轮重复路由）；② 去掉 votes===1 限制——votes>1 时空 voteModels 使多投票分支
    // every(Boolean) 恒真 → voteModels[0].tier TypeError（空数组 every 恒真的经典陷阱）
    // 预检失败统一留痕：路由零候选 / 选定模型不可用 → 真实"失败 attempt"落库——
    // 此前零候选只更新节点不写 attempts，recover() 以 'no attempt recorded' 拒绝接管，
    // 失败节点永久死锁（executeTree 每轮路由复发）。model='null-route' 显式标记（非真实调用）
    const failNoModel = (diag) => {
      this.store.update('nodes', { ...node, status: 'failed', failureType: FAILURE_TYPES.MODEL_FAILURE, failureReason: diag })
      this.store.append('attempts', {
        id: newId('att'), taskId, nodeId: node.id,
        model: 'null-route', tier: null, role: 'precheck',
        stopReason: 'error', status: 'failed',
        usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0,
        gate0: { ok: false, violations: [] }, selfCheck: null,
        artifacts: null, fromCache: false, cacheLevel: null,
        failureType: FAILURE_TYPES.MODEL_FAILURE, reason: diag,
        upgrade: false, fallback: false, critical: false,
        precheck: true, multi: false, repeat: false, voteIndex: 0
      })
      return {
        status: 'failed', value: undefined, selfCheck: null,
        usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0,
        stopReason: 'error', gate0: { ok: false, violations: [] }, fromCache: false, key: null,
        precheck: true,
        diagnostic: diag
      }
    }
    // 子模型解析（统一口径）：能力匹配的可用模型（路由候选序）> 兜底模型（仅当已启用）> 明确报错。
    // 覆盖两类"子模型不可用"：① 路由零候选（无能力匹配模型）；② 选定模型被禁用/动态发现清除。
    // 绝不静默降级到能力不匹配的模型——宁可失败并留诊断（恢复链可 switch/升级）。
    const resolved = this.resolveExecutorModel(node, decision, ranked, parent)
    if (!resolved.model) {
      return failNoModel(this.noExecutorModelDiagnostic(node, decision, parent))
    }
    if (resolved.source !== 'routed') {
      this.log.warn(`cortex: 节点 ${node.id} 子模型自动兜底（${resolved.source} → ${resolved.model.id}）`)
    }
    // 多投票/重复投票：候选一律取**能力匹配且可用**的模型（已禁用/被清除的候选先剔除，
    // 剔除后不足则退回已解析模型——不再因空候选数组触发 every(Boolean) 恒真的旧陷阱）
    const voteCandidates = ranked.slice(0, Math.max(votes, 1)).map((r) => this.activeModel(r.model)).filter(Boolean)
    const voteModels = votes > 1
      ? (voteCandidates.length > 0 ? voteCandidates : [resolved.model])
      : Array.from({ length: Math.max(1, repeats) }, () => resolved.model)
    if (votes === 1 && repeats > 1) votes = repeats // 进入多投票路径（一致/多数汇总），attempt 标记 repeat
    // 交付要求模板（阶段三，按 probe+taskType 匹配）：**一次解析、两处使用**——
    // ① 注入执行器 prompt（见 spawn 的 promptInject）；② 记入 attempt/node，使"本次用了哪个模板"可观测
    // （此前只注入不记录 → 面板/轨迹无法回答"模板到底生效了没"）
    const promptTemplate = this.templateFor(node.taskType, node.probe ?? null)
    const recordAttempt = (out, model, voteIndex, multi, gate, extra = null) => this.store.append('attempts', {
      id: newId('att'), taskId, nodeId: node.id,
      model: model.id, tier: model.tier, role: roleOfTier(model.tier),
      stopReason: out.stopReason, status: out.status,
      usage: out.usage, cost: out.cost, latencyMs: out.latencyMs,
      gate0: out.gate0, selfCheck: out.selfCheck, gate,
      artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : null, // 产物校验报告
      // fromCache/cacheLevel 入 attempt——此前仅单路径返回对象携带，attempt 记录缺失 →
      // 缓存命中不可观测（§7.1 缓存命中率 KPI 恒 0，与实际命中不符）
      fromCache: out.fromCache === true,
      cacheLevel: out.cacheLevel ?? null,
      // 交付要求模板（阶段三）：模板 id/匹配方式；纠偏注入时记 'recovery-fix'（优先级高于模板）
      promptTemplate: replay?.promptInject ? 'recovery-fix' : (promptTemplate?.id ?? null),
      failureType: this.classifyFailure(out, gate), reason: out.diagnostic ?? null,
      // upgrade/critical（A4）：恢复自动重跑 attempt 标 upgrade（升级率 KPI 依据）；
      // critical 由 recover() 在 escalate/human 决策后批量回标——此处默认 false
      upgrade: extra?.upgrade === true, fallback: out.fallbackUsed === true, critical: extra?.critical === true,
      precheck: out.precheck === true, // 预检拦截（未向模型服务发送请求）
      multi, repeat: votes > 1 && multi === true && repeats > 1, // 敏感档重复投票标记
      voteIndex
    })
    // spawn 支持节点覆盖（n 缺省=原节点）——统计路径以 EXTRACT_CONTRACT 覆盖（提取契约）。
    // 阶段三接线：① **全局准入队列**（跨任务公平、双上限）——真正重的是子智能体调用，名额在"spawn"这一层领取，
    //   于是单任务内的并发池与跨任务并行都受同一全局额度约束（队列只排队不改变结果）；
    // ② **控制信号合成**——外部 signal ∪ 任务级（terminate）∪ 节点级（isolate）取消信号，
    //   任一 abort 都能打断在飞的模型调用/子智能体；执行结束释放节点句柄（防句柄堆积）。
    const nodeSignal = this.controlSignalFor(taskId, node.id)
    const spawn = (m, n = node) => this._queue.submit({
      taskId,
      nodeId: n.id,
      run: () => executeNode({
        store: this.store,
        node: { ...n, output_schema: n.output_schema ?? resultSchema(task.profile?.expected_output_tokens ?? 2000) },
        model: m, parent, signal: this.composeSignals(args.signal ?? null, nodeSignal),
        ctx: this.ctx, subagents: null,
        promptVersion: this.config.promptVersion,
        knowledgeVersion: this.config.knowledgeVersion,
        // 宿主 preset（0.2.x 子代理工具面）：仅配置了才下发，缺省不改变子代理继承语义
        agentPreset: this.config.executorAgentPreset ?? null,
        // L2 语义缓存阈值（≤0 关闭；缺省 0.88——同任务类型+版本下高度近重复才回放）
        l2Threshold: Number.isFinite(args.l2Threshold) ? args.l2Threshold : (this.config.cacheL2Threshold ?? 0.88),
        cacheTtlMs: Number.isFinite(args.cacheTtlMs) ? args.cacheTtlMs : (this.config.cacheTtlMs ?? 0),
        // 峰谷计价倍率（与 A 侧同口径：peakPricing 启用时高峰 ×2；computeCost 缺省 scale=1 不受影响）
        costScale: peakScaleOf(undefined, this.config?.peakPricing),
        // 媒体策略与执行器只读扩展工具：auto 缺省（媒体→agent+契约）；reject 明确拒绝
        mediaPolicy: this.config.mediaPolicy ?? 'auto',
        // 用户主动调用（force_models/偏好）→ 预检放行（真实请求；结果由守卫兜底）
        userInitiated: decision?.mode === 'forced' || decision?.mode === 'preferred-session',
        extraTools: this.config.executorExtraTools, // undefined → 缺省 web_search/web_fetch
        pluginToolPrefixes: this.config.executorPluginToolPrefixes ?? ['tssdp_'], // 有插件优先使用插件（业务插件工具并入白名单）
        // 恢复/升级重执行禁用缓存——旧结果回放=假升级（cached-l2 旧低质输出→多轮全拒）
        skipCache: args.skipCache === true,
        // 纠偏修正指令透传（A3 fixPrompt）：仅恢复重执行（skipCache:true）携带——
        // 带 promptInject 而未 skipCache 的调用会污染缓存回放（不变量，勿单用）。
        // 阶段三：无纠偏指令时注入**专用提示模板**（按 probe+taskType 四级特异性匹配，未命中则不加），
        // 让执行器拿到该探针/任务类型的交付要求（与纠偏指令互斥：纠偏优先级更高，来自人工/恢复链）。
        promptInject: replay?.promptInject ?? this.templateHintFor(node, promptTemplate)
      })
    })

    // ── 统计节点 → 提取（模型，投票/早停）+ 引擎确定性计算（禁止模型数数）──
    // 模型计数漂移（实机 mt5l4a1f：repeat_vote=3 consensus 0.34 → arbitrate，最强模型多轮也不一致）
    // 根因：计数是确定性运算不是语义任务——模型只提取 records，count/聚合由 compute 引擎输出（可重放）。
    if (statisticsNode(node) && statsSchemaCompatible(node) && node.compute !== false && voteModels.some(Boolean)) {
      // （极致确定性）：纯文本统计（词频/字数/词数/行数等）——**文本即数据**，
      // 引擎直接对源文本 tokenize/计数：零模型调用、零漂移、精确到词元（提取模型的去重/预统计形状不再影响口径）。
      const srcText = typeof node.input === 'string' ? node.input : (typeof task.input === 'string' ? task.input : null)
      const pureTextStat = srcText !== null && /词频|频率|出现次数|频次|字数|词数|行数|字符|frequency|word|char|line|words/i.test(String(node.goal ?? ''))
      if (pureTextStat) return this.runDirectTextStats(task, node, srcText, decision)
      const extractNode = {
        ...node,
        output_schema: EXTRACT_CONTRACT,
        // 契约指令硬化——记录=源文本中的词/实体（重复词各自一条），禁止 term/count/frequency 等统计字段（统计由引擎完成）
        goal: '只提取记录——"records":[...] 每条 = 源文本中的一个词或实体（字符串，或 {"w":"词"}；重复词各自一条）。'
          + '禁止输出 term/count/frequency/times 等统计字段与频次——统计全部由引擎确定性计算。'
          + '源任务: ' + String(node.goal ?? '').slice(0, 200)
      }
      const spawnExtract = (m) => spawn(m, extractNode)
      return this.runStatisticsNode(task, node, voteModels, args, budget, parent, spawnExtract, decision)
    }

    // ── 多模型一致性检测（需求文档 4.6.3）：并行执行 top-N 模型，按一致性三档判定 ──
    // 长度防御——多投票需有效模型数组（空数组 every 恒真会进入并解引用 voteModels[0]）
    if (votes > 1 && voteModels.length > 0 && voteModels.every(Boolean)) {
      const outs = await Promise.all(voteModels.map((m) => spawn(m)))
      // 多投票同样过守卫（用户主动模式时文本模型编造读图声称 → 不采信）
      const guarded = await Promise.all(outs.map((o, i) => this.guardUserInitiatedImageResult(o, voteModels[i], decision)))
      outs.splice(0, outs.length, ...guarded)
      let totalCost = 0
      outs.forEach((out, i) => {
        // 多投票每个真实执行同样回写（缓存回放跳过）；预检拦截（零请求）不计
        if (!out.fromCache && out.precheck !== true) this.recordExecFeedback(voteModels[i]?.id, node, out)
        recordAttempt(out, voteModels[i], i, true, null, replay)
        // usage 唯一成本账本：多投票此前只写 attempts（成本漏记 → 任务列表/全局 KPI 小于明细）
        this.store.append('usage', {
          taskId, nodeId: node.id, role: roleOfTier(voteModels[i].tier), kind: 'execute',
          model: voteModels[i].id, tier: voteModels[i].tier,
          tokens: out.usage, cost: out.cost,
          estimated: false, at: new Date().toISOString()
        })
        totalCost += out.cost
        // 预算记账经再平衡路径（池不足时从盈余池转移并留痕）
        this._budgetSpend(taskId, budget, out.status === 'complete' ? 'exec' : 'emergency', out.cost)
      })
      const completed = outs.filter((o) => o.status === 'complete')
      let canonical = completed[0]
      let status = 'failed'
      let consensus = null
      let fusedConfidence = null
      let dispersion = null
      if (canonical) {
        // 情报：源可靠性 × 校准置信度 证据加权 ACH——选“最不被可靠同伴证伪”的完成输出（而非机械取第一个）
        const caps = (Array.isArray(node.capabilities) && node.capabilities.length > 0) ? node.capabilities : [node.taskType ?? 'general']
        const reliab = outs.map((o, i) => (voteModels[i] ? this.sourceReliability(voteModels[i].id, node.taskType) : 0.5))
        const confs = outs.map((o, i) => {
          const sc = o.selfCheck?.confidence
          return (voteModels[i] && Number.isFinite(Number(sc))) ? this.calibratedConfidence(voteModels[i].id, node.taskType, caps, Number(sc)) : (Number.isFinite(Number(sc)) ? Number(sc) : 0.5)
        })
        const trust = (i) => reliab[i] * (0.5 + 0.5 * confs[i])
        let bestIx = -1
        let bestScore = -1
        for (let i = 0; i < outs.length; i++) {
          if (outs[i].status !== 'complete') continue
          let sc = 0
          let cnt = 0
          for (let j = 0; j < outs.length; j++) {
            if (i === j || outs[j].status !== 'complete') continue
            sc += agreement(outs[i].value, outs[j].value) * trust(j)
            cnt += 1
          }
          sc = cnt > 0 ? (sc / cnt) * (0.5 + 0.5 * trust(i)) : 0
          if (sc > bestScore) { bestScore = sc; bestIx = i }
        }
        if (bestIx >= 0 && bestIx !== 0) canonical = outs[bestIx]
        const agreements = outs.filter((o) => o !== canonical).map((o) => agreement(canonical.value, o.value))
        const minAgreement = agreements.length > 0 ? Math.min(...agreements) : 1
        consensus = { min: minAgreement, level: classifyAgreement(minAgreement), votes: outs.length }
        // pass → complete；evaluate → 交 A 复核（需 Gate3）；arbitrate → 冲突交恢复引擎
        status = consensus.level === 'pass' ? 'complete' : consensus.level === 'evaluate' ? 'review' : 'conflict'
        // 证据加权融合确定性：fusedConfidence（可靠×校准加权）+ dispersion（1 - 最小一致）
        let wSum = 0
        let qSum = 0
        for (let i = 0; i < outs.length; i++) {
          if (outs[i].status !== 'complete') continue
          const w = trust(i)
          wSum += w
          qSum += confs[i] * w
        }
        fusedConfidence = wSum > 0 ? round4(qSum / wSum) : null
        dispersion = agreements.length > 0 ? round4(1 - Math.min(...agreements)) : 0
      }
      // 多投票共识后仍附加 Gate2 质量画像——敏感节点（M/S）被 repeat_vote 独占时单路径的自动 Gate2
      // 恒不触发（此前结构性缺陷：quality 画像无源→矩阵恒不更新）；共识为主评定（不反转），Gate2 为质量画像来源
      let gate2Q = null
      let gate2Note = null
      if (canonical && this.shouldAutoGate2(task, node) && canonical.value != null) {
        gate2Q = await this.runGate2(canonical.value, node, parent, budget, 'gate2-auto')
        const gq = scoreQuality(gate2Q)
        gate2Note = { pass: gq.pass, overall: gq.overall, hardFails: gq.hardFails }
        if (Number.isFinite(gq.overall) && gq.overall > 0) {
          const gcaps = (Array.isArray(node.capabilities) && node.capabilities.length > 0) ? node.capabilities : (node.taskType ? [node.taskType] : ['general'])
          for (const c of gcaps.filter(Boolean)) this.updateModelProfile(voteModels[0].id, String(c), gq.overall, null, 0, 0, 1, task.profile?.domain ?? null)
          // 生产路径 7 维入分维画像（与标量双轨并存）：共识通过才写——待复核/冲突结果为非定论，不污染画像
          if (status === 'complete') this.dimsWriteback(voteModels[0].id, node.taskType, gcaps, gate2Q)
        }
      }
      // 分支：多投票失败路径旧实现只调 nodeStatusPatch(status) 无 meta → 默认 QUALITY_FAILURE，
      // 把全票 max-tokens 覆盖成质量失败；按本轮各 out 的失败分类汇总（多数为 CONTEXT_FAILURE 即保留它）。
      const failedOuts = outs.filter((o) => o.status !== 'complete')
      const failedTypes = failedOuts.map((o) => this.classifyFailure(o, null))
      const contextCount = failedTypes.filter((t) => t === FAILURE_TYPES.CONTEXT_FAILURE).length
      const voteFailureType = status === 'failed'
        ? (contextCount > 0 && contextCount * 2 >= failedOuts.length
            ? FAILURE_TYPES.CONTEXT_FAILURE
            : (failedTypes.find((t) => t && t !== FAILURE_TYPES.UNKNOWN_FAILURE) ?? FAILURE_TYPES.QUALITY_FAILURE))
        : null
      const voteFailureReason = status === 'failed' ? (failedOuts.find((o) => o.diagnostic)?.diagnostic ?? null) : null
      this.store.update('nodes', {
        ...node, status, attemptId: null, finalModel: canonical ? voteModels[0].id : null,
        // **resultValue 必须落库**（共识选定的产出）：多投票路径此前只 spread 旧 node 而漏写结果 →
        // 敏感节点（M/S 自动多轮投票）的产出从未落节点：① 任务树/页面看不到结果；
        // ② 下游聚合读 children.resultValue 全为 null → 确定性合并失效，退化成再花一次模型调用；
        // ③ 治理按 node.resultValue 判"必查证据" → 恒判缺失 → **假否决**（实机踩中）。
        resultValue: canonical ? (canonical.value ?? null) : (node.resultValue ?? null),
        artifacts: Array.isArray(canonical?.artifactReports) ? canonical.artifactReports : (node.artifacts ?? null),
        quality: gate2Q ?? null, qualityScore: gate2Q ? asQualityScore(gate2Q) : null, consensus,
        gate2: gate2Note,
        ...this.nodeStatusPatch(status, voteFailureType ? { failureType: voteFailureType, failureReason: voteFailureReason } : {})
      })
      if (status === 'complete' && canonical.fromCache !== true) {
        // 命中不重复写（与单路径守卫同口径）
        cacheResult(this.store, { node, model: voteModels[0], result: canonical, promptVersion: this.config.promptVersion, knowledgeVersion: this.config.knowledgeVersion })
      }
      // L3 共识结果入蒸馏集（质量：gate2Q 优先，否则自检派生）
      if (status === 'complete' && canonical.fromCache !== true) {
        const dvq = gate2Q && typeof gate2Q.overall === 'number' ? gate2Q.overall : (canonical.selfCheck ? selfCheckQuality(canonical.selfCheck).overall : null)
        if (dvq != null) this.distillRecord({ taskId, nodeId: node.id, kind: 'execute-multivote', taskType: node.taskType, goal: node.goal, model: voteModels[0].id, tier: voteModels[0].tier, quality: dvq, output: canonical.value })
      }
      return { nodeId: node.id, status, decision: { ...decision, tier: voteModels[0].tier }, consensus, cost: round6(totalCost), quality: gate2Q ? asQualityScore(gate2Q) : null, gate2: gate2Note, multiVote: outs.map((o, i) => ({ model: voteModels[i].id, status: o.status, cost: o.cost })), fusedConfidence, dispersion, fromCache: false, latencyMs: Math.max(...outs.map((o) => o.latencyMs)), usage: null }
    }

    // ── 单模型路径：标准执行 + Gate0/1 + 可选 Gate2 ──
    const model = voteModels[0]
    // 用户主动调用守卫（编造读图声称 → 不采信、按失败更新画像）
    const out = await this.guardUserInitiatedImageResult(await spawn(model), model, decision)
    // 真实执行（非缓存回放）→ 回写执行反馈画像（成功率/失败分布；确定性信号）
    // **预检拦截（precheck=true，零请求）不计入**——那是能力配置事实，不是模型执行表现（避免冤枉模型）
    if (!out.fromCache && out.precheck !== true) this.recordExecFeedback(model.id, node, out)
    const attempt = recordAttempt(out, model, 0, false, null, replay)
    this.store.append('usage', {
      taskId, nodeId: node.id, role: roleOfTier(model.tier), kind: 'execute',
      model: model.id, tier: model.tier,
      tokens: out.usage, cost: out.cost,
      estimated: false, at: new Date().toISOString()
    })
    // 记账：执行池支出；失败回应急池（经再平衡路径——池不足时从盈余池转移并留痕）
    const pool = out.status === 'complete' ? 'exec' : 'emergency'
    this._budgetSpend(taskId, budget, pool, out.cost)
    // Gate 0 已在 executeNode 内生效；Gate 2 可选项
    let quality = null
    let gate = null
    // 无 Gate2 时以 Gate1 自检派生近似质量分（confidence × 子项完成度）——任务级质量聚合/报告显示依据
    if (out.status === 'complete' && out.selfCheck) quality = selfCheckQuality(out.selfCheck)
    const gate2Run = out.status === 'complete' && (args.evaluate === 'gate2' || this.shouldAutoGate2(task, node))
    if (gate2Run) {
      // 评估器异常（null）时保留自检派生质量（原无条件覆盖 → 落 null → 完成节点被降级送 review）
      const gate2Q = await this.runGate2(out.value, node, parent, budget, args.evaluate === 'gate2' ? 'gate2' : 'gate2-auto')
      quality = gate2Q ?? quality
      // 评估器异常（runGate2 返回 null）≠ 质量证据——scoreQuality(null) 全维 0 会把
      // 硬门槛（safety/groundedness/format_validity）全部误判为挂 → 完成节点被拒（"不阻断"注释与实际相反）；
      // null 视为"无 Gate2 证据"→ 跳过拒绝逻辑，保留自检派生质量与 complete 状态
      if (quality != null) {
        const q = scoreQuality(quality)
        if (!q.pass || q.overall < (node.quality_requirement ?? 0.9)) {
          // 自动化抽查失败同样拒绝（与显式 gate2 同门槛）；gate 标记区分来源
          gate = args.evaluate === 'gate2' ? 'gate2' : 'gate2-auto'
          // 拒绝原因落节点 failureType=QUALITY_FAILURE——此前仅标 failed 无分类，
          // 恢复引擎按 stopReason=completed+reason=null 判 UNKNOWN → 误走 DECOMPOSE（而非 4.7 升级链）
          this.store.update('nodes', { ...node, status: 'failed', attemptId: attempt.id, quality, qualityScore: q, failureType: FAILURE_TYPES.QUALITY_FAILURE })
          return { nodeId: node.id, status: 'failed', decision: { ...decision, tier: model.tier }, quality: q, cost: out.cost, reason: `gate2: ${q.hardFails.map((h) => h.dim).join(',') || `score ${q.overall}`}`, latencyMs: out.latencyMs, fromCache: out.fromCache }
        }
        // Gate2 通过 → 能力画像回写（profiles[cap] EMA + measured 登记 + 基线锚定）——
        // 矩阵质量列随运行更新（此前仅评测回写——“运行后质量未更新”结构断因落地修复）
        const g2caps = (Array.isArray(node.capabilities) && node.capabilities.length > 0) ? node.capabilities : (node.taskType ? [node.taskType] : ['general'])
        for (const c of g2caps.filter(Boolean)) this.updateModelProfile(model.id, String(c), q.overall, null, 0, 0, 1, task.profile?.domain ?? null)
        // 7 维入分维画像（"各能力质量得分"的分维口径：生产路径此前只写标量 → dims_profile 无更新）
        this.dimsWriteback(model.id, node.taskType, g2caps, gate2Q)
      }
    }
    const status = out.status === 'complete' ? 'complete' : 'failed'
    // resultValue：执行结果落节点（递归树聚合节点读取子结果用）
    // 质量规范化为 score 形状：selfCheckQuality 结果已是 {overall,...}（直接使用，防双重评分变 0），7 维 dims 才走 scoreQuality
    this.store.update('nodes', { ...node, status, attemptId: attempt.id, quality, qualityScore: quality ? asQualityScore(quality) : null, finalModel: model.id, resultValue: out.value ?? null, artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : (node.artifacts ?? null), ...this.nodeStatusPatch(status, { failureType: this.classifyFailure(out, gate), failureReason: out.diagnostic ?? null }) })
    if (status === 'complete') this.invalidateAggregateAncestors(taskId, node.id)
    if (out.status === 'complete' && out.fromCache !== true) {
      // 命中（fromCache）时无需再写（行已存在）——此前无条件写产生同 key 重复行
      cacheResult(this.store, { node, model, result: out, promptVersion: this.config.promptVersion, knowledgeVersion: this.config.knowledgeVersion })
    }
    // L3 高质量输出入蒸馏集（§4.13 学习链⑤——微调素材；实测质量门槛）
    if (out.status === 'complete' && out.fromCache !== true) {
      const qv = typeof quality === 'number' ? quality : (quality && typeof quality.overall === 'number' ? quality.overall : null)
      if (qv != null) this.distillRecord({ taskId, nodeId: node.id, kind: 'execute', taskType: node.taskType, goal: node.goal, model: model.id, tier: model.tier, quality: qv, output: out.value })
    }
    return {
      nodeId: node.id, status, decision: { ...decision, tier: model.tier },
      cost: out.cost, quality: quality ? asQualityScore(quality) : null,
      usage: out.usage, latencyMs: out.latencyMs, fromCache: out.fromCache,
      cacheLevel: out.cacheLevel ?? null, // L1 精确 / L2 语义（近重复）缓存等级（展示与审计）
      similarity: out.similarity ?? null, // L2 命中相似度
      selfCheck: out.selfCheck ?? null, // Gate1 证据：A 验收时可看 confidence/missing
      artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : null, // 产物校验报告（render/审计）
      fallbackUsed: out.fallbackUsed === true, // agent→chat 降级标记
      diagnostic: out.diagnostic ?? null, // 原始诊断（媒体拒绝/产物违规等可审计）
      reason: this.classifyFailure(out, gate) === FAILURE_TYPES.UNKNOWN_FAILURE ? out.diagnostic : null
    }
  }

  /**
   * 统计节点执行（提取投票 → 引擎确定性计算）。
   * 提取轮 = voteModels（同模型 N 轮 / 多模型各 1 轮），每轮只提取 records（EXTRACT_CONTRACT）；
   * 早停：同模型且前 2 轮 records 规范集合一致 → 节省后续轮次（V8.0 §6.4）；
   * 合并 = mergeRecords 多数决（出现轮数 ≥ ceil(N/2)）——确定性、与轮序无关（替代模型计数仲裁）；
   * 计算 = computeStats / output_schema 键名映射——零模型调用零成本、可重放；
   * 审计：提取轮 attempts（kind=extract, repeat）+ 引擎轮 attempts/usage（role=L0, kind=statistics-compute, cost=0）。
   */
  async runStatisticsNode(task, node, voteModels, args, budget, parent, spawnExtract, decision) {
    const taskId = task.id
    const startedAt = Date.now()
    const models = voteModels.filter(Boolean)
    const sameModel = models.length > 1 && models.every((m) => m.id === models[0].id)
    const outs = []
    let earlyStopped = false
    let totalCost = 0
    const fail = (message, failureType) => {
      const ft = failureType ?? FAILURE_TYPES.QUALITY_FAILURE
      this.store.update('nodes', { ...node, status: 'failed', attemptId: null, finalModel: null, failureType: ft, failureReason: message, statistics: { kind: 'extract-compute', rounds: outs.length, earlyStopped, extract: outs.filter((x) => x.out.status === 'complete').length, reason: message } })
      return { nodeId: node.id, status: 'failed', decision: { ...decision, tier: models[0]?.tier }, cost: round6(totalCost), latencyMs: Date.now() - startedAt, reason: message }
    }
    // 提取轮（串行：支持早停；轮次数受多模型/显式 repeat_vote/sensibleVotes 控制）
    for (let i = 0; i < models.length; i++) {
      const m = models[i]
      const out = await this.guardUserInitiatedImageResult(await spawnExtract(m), m, decision)
      // 口径：真实执行回写画像；预检拦截（零请求）不计
      if (!out.fromCache && out.precheck !== true) this.recordExecFeedback(m.id, node, out)
      this.store.append('attempts', {
        id: newId('att'), taskId, nodeId: node.id,
        model: m.id, tier: m.tier, role: roleOfTier(m.tier),
        stopReason: out.stopReason, status: out.status,
        usage: out.usage, cost: out.cost, latencyMs: out.latencyMs,
        gate0: out.gate0, selfCheck: out.selfCheck, gate: null,
        artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : null,
        failureType: this.classifyFailure(out, null), reason: out.diagnostic ?? null,
        upgrade: false, fallback: out.fallbackUsed === true, critical: false,
        precheck: out.precheck === true, multi: models.length > 1, repeat: true, voteIndex: i,
        kind: 'extract' // 统计提取轮——模型只提取，不做计数（计数由引擎）
      })
      this.store.append('usage', { taskId, nodeId: node.id, role: roleOfTier(m.tier), kind: 'extract', model: m.id, tier: m.tier, tokens: out.usage, cost: out.cost, estimated: false, at: new Date().toISOString() })
      totalCost += out.cost
      this._budgetSpend(taskId, budget, out.status === 'complete' ? 'exec' : 'emergency', out.cost)
      outs.push({ model: m, out })
      // 早停：同模型且已完成两轮、两轮记录集合一致（顺序无关）——V8.0 §6.4 节省轮次
      if (sameModel && i >= 1 && outs[0].out.status === 'complete' && out.status === 'complete'
        && Array.isArray(outs[0].out.value?.records) && recordsAgree(outs[0].out.value.records, out.value?.records)) {
        earlyStopped = true
        break
      }
    }
    const completed = outs.filter((x) => x.out.status === 'complete' && Array.isArray(x.out.value?.records))
    if (completed.length === 0) {
      const reason = (outs.map((x) => x.out.diagnostic ?? ('round-' + x.out.status)).filter(Boolean).join('; ')) || '提取失败（全部轮次未产出 records）'
      return fail('statistics-extract: ' + reason, this.classifyFailure(outs[0]?.out ?? {}, null))
    }
    // 多数决合并（确定性；与轮序无关；替代原 agreement 仲裁——模型计数仲裁无效）
    const merged = mergeRecords(completed.map((x) => x.out.value.records))
    if (merged.records.length === 0) return fail('statistics-records: 多数合并后记录为空（提取失败/不一致——请检查提取契约或源文本）')
    // 计算规格：节点显式 compute_spec > goal 推断
    const spec = (node.compute_spec && typeof node.compute_spec === 'object') ? node.compute_spec : inferComputeSpec(node.goal)
    // 词频类统计：记录归一化——模型可能输出 {term,count} 等预统计形状，先扁平化为纯词元数组，
    // 引擎再确定性统计（统计口径与模型输出形态解耦；如 {term:'风险',count:4} → ['风险','合规',…]）
    const textStats = /词频|频率|出现次数|frequency|词数|频次/i.test(String(node.goal ?? ''))
    const computeInput = textStats ? wordsFromRecords(merged.records) : merged.records
    let result
    try { result = computeStats(spec, computeInput) } catch (e) { return fail('statistics-compute: ' + (e instanceof Error ? e.message : String(e))) }
    // 契约映射：output_schema → 统计键逐个应用（records 键透传；未映射键不编造——确定性拒绝，恢复引擎修正契约）
    const { value, gate0, mapped } = this.engineStatsValue(node.output_schema, computeInput, result, { support: Object.keys(merged.support).length, rounds: merged.rounds })
    const ok = gate0.ok
    const selfCheck = { confidence: 1, completed: 1, missing: 0 } // 引擎输出确定：无主观不确定
    const quality = ok ? selfCheckQuality(selfCheck) : null
    const now = new Date().toISOString()
    this.store.append('attempts', {
      id: newId('att'), taskId, nodeId: node.id,
      model: 'engine', tier: 'L0', role: ROLES.L0,
      stopReason: ok ? 'completed' : 'error', status: ok ? 'complete' : 'failed',
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      gate0, selfCheck, gate: null, failureType: ok ? null : FAILURE_TYPES.QUALITY_FAILURE,
      reason: ok ? null : (gate0.violations.join('; ') || null), upgrade: false, fallback: false,
      critical: false, multi: false, repeat: false, voteIndex: 0,
      kind: 'statistics-compute' // 引擎确定性计算轮（role=L0, cost=0）
    })
    this.store.append('usage', { taskId, nodeId: node.id, role: ROLES.L0, kind: 'statistics-compute', model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
    this.store.update('nodes', {
      ...node, status: ok ? 'complete' : 'failed', attemptId: null, finalModel: ok ? 'engine' : null,
      resultValue: value, quality: quality ?? null, qualityScore: quality ? asQualityScore(quality) : null,
      quality_source: ok ? 'engine' : 'engine-failed',
      statistics: { kind: 'extract-compute', rounds: outs.length, earlyStopped, extraction: completed.length, merged: merged.records.length, support: Object.keys(merged.support).length, spec: spec.ops ?? [spec.op], mapped },
      ...this.nodeStatusPatch(ok ? 'complete' : 'failed', { failureReason: ok ? null : (gate0.violations.join('; ') || null) })
    })
    return {
      nodeId: node.id, status: ok ? 'complete' : 'failed',
      decision: { ...decision, tier: ok ? 'L0' : (models[0]?.tier ?? 'L0'), model: ok ? 'engine' : (models[0]?.id ?? null) },
      cost: round6(totalCost), quality: quality ? asQualityScore(quality) : null, usage: null,
      latencyMs: Date.now() - startedAt, fromCache: false,
      reason: ok ? null : (gate0.violations.join('; ') || null), // 确定性拒绝原因可审计（恢复引擎修正契约）
      value, // 结果透传（与 runComputeNode 一致——调用方/渲染统一取 value）
      statistics: { rounds: outs.length, earlyStopped, extraction: completed.length, merged: merged.records.length, compute: result.stats }
    }
  }


  /**
   * 纯文本统计直接确定性计算：文本即数据——词频/字数/词数/行数等统计
   * **零模型调用**（引擎对源文本 tokenize/计量）：精确到词元、可重放、无提取漂移/去重失真。
   * 审计同统计路径：attempt kind='statistics-text'（role L0, cost 0）+ usage 行；quality_source=engine（E 级免评审）。
   */
  async runDirectTextStats(task, node, text, decision) {
    const startedAt = Date.now()
    const now = new Date().toISOString()
    const fail = (message) => {
      this.store.append('attempts', {
        id: newId('att'), taskId: task.id, nodeId: node.id,
        model: 'engine', tier: 'L0', role: ROLES.L0,
        stopReason: 'error', status: 'failed',
        usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
        gate0: { ok: false, violations: [message] }, selfCheck: null, gate: null,
        failureType: FAILURE_TYPES.QUALITY_FAILURE, reason: message,
        upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0,
        kind: 'statistics-text'
      })
      this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'statistics-text', model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
      this.store.update('nodes', { ...node, status: 'failed', attemptId: null, finalModel: null, failureType: FAILURE_TYPES.QUALITY_FAILURE, failureReason: message })
      return { nodeId: node.id, status: 'failed', cost: 0, latencyMs: Date.now() - startedAt, reason: message }
    }
    const spec = (node.compute_spec && typeof node.compute_spec === 'object') ? node.compute_spec : inferComputeSpec(node.goal)
    let result
    try { result = computeStats(spec, text) } catch (e) { return fail('statistics-text: ' + (e instanceof Error ? e.message : String(e))) }
    const { value, gate0, mapped } = this.engineStatsValue(node.output_schema, null, result, {})
    const ok = gate0.ok
    const selfCheck = { confidence: 1, completed: 1, missing: 0 }
    const quality = ok ? selfCheckQuality(selfCheck) : null
    this.store.append('attempts', {
      id: newId('att'), taskId: task.id, nodeId: node.id,
      model: 'engine', tier: 'L0', role: ROLES.L0,
      stopReason: ok ? 'completed' : 'error', status: ok ? 'complete' : 'failed',
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      gate0, selfCheck, gate: null, failureType: ok ? null : FAILURE_TYPES.QUALITY_FAILURE,
      reason: ok ? null : (gate0.violations.join('; ') || null), upgrade: false, fallback: false,
      critical: false, multi: false, repeat: false, voteIndex: 0,
      kind: 'statistics-text' // 源文本直算（零模型）——文本统计的确定性极致形态
    })
    this.store.append('usage', { taskId: task.id, nodeId: node.id, role: ROLES.L0, kind: 'statistics-text', model: 'engine', tier: 'L0', tokens: { input: 0, output: 0, cached: 0 }, cost: 0, estimated: false, at: now })
    this.store.update('nodes', {
      ...node, status: ok ? 'complete' : 'failed', attemptId: null, finalModel: ok ? 'engine' : null,
      resultValue: value, quality: quality ?? null, qualityScore: quality ? asQualityScore(quality) : null,
      quality_source: ok ? 'engine' : 'engine-failed',
      statistics: { kind: 'statistics-text', spec: spec.ops ?? [spec.op], sourceTextChars: String(text).length, mapped },
      ...this.nodeStatusPatch(ok ? 'complete' : 'failed', { failureReason: ok ? null : (gate0.violations.join('; ') || null) })
    })
    return {
      nodeId: node.id, status: ok ? 'complete' : 'failed',
      decision: { ...decision, tier: ok ? 'L0' : (decision?.tier ?? 'L0'), model: ok ? 'engine' : (decision?.chosen ?? null) },
      cost: 0, quality: quality ? asQualityScore(quality) : null, usage: null,
      latencyMs: Date.now() - startedAt, fromCache: false,
      reason: ok ? null : (gate0.violations.join('; ') || null),
      value, // 结果透传（调用方/渲染统一取 value）
      statistics: { kind: 'statistics-text', compute: result.stats }
    }
  }

  /**
   * Gate 2：轻量评估器输出 7 维评分。
   * 优先单轮 chat（复用 DSH LlmRuntime，成本/延迟可控）；chat 不可用时兜底子智能体。
   */
  async runGate2(value, node, parent, budget = null, kind = 'gate2') {
    // 评估器模型：仅允许 active（禁用模型如 deepseek-v4-flash 不得作为评估器调用）；
    // budget 传入时评估成本计入**质量池**（自动抽查的行动化——质量池审计/建议不再恒 0）；kind 区分 gate2/gate2-auto
    const evaluator = this.activeEvaluatorModel()
    const prompt = [
      'You are a quality evaluator. Judge the following task output against 7 dimensions (0..1 each).',
      `Task: ${node.goal ?? ''}`,
      `Expected schema: ${JSON.stringify(node.output_schema ?? {})}`,
      `Output: ${JSON.stringify(value).slice(0, 20000)}`,
      'Return JSON: {"correctness":n,"completeness":n,"instruction_following":n,"consistency":n,"groundedness":n,"format_validity":n,"safety":n}'
    ].join('\n')
    try {
      // 单轮 chat 优先（无工具需求，一轮即回）
      if (evaluator) {
        const chat = await runChatCompletion(this.ctx, evaluator, prompt, this.pipelineAbortSignal())
        const gCost = computeCost(evaluator, chat.usage)
        this.store.append('usage', {
          taskId: node.taskId, nodeId: node.id, role: ROLES.EVALUATOR, kind, // gate2-auto 区分自动抽查
          model: evaluator.id, tier: evaluator.tier,
          tokens: chat.usage, cost: gCost, estimated: false, at: new Date().toISOString()
        })
        // 评估成本计入质量池（可审计/建议依据）——经再平衡支出路径（池不足时允许从盈余池转移）
        if (budget) this._budgetSpend(node.taskId ?? null, budget, 'quality', gCost)
        const dims = chat.ok ? chat.output : null
        if (dims && typeof dims === 'object') return normalizeDimScores(dims) // clamp [0,1]：越界评分不污染门控/画像
      }
      const dims = await this.runGate2Spawn(prompt, node, parent, evaluator)
      return dims
    } catch (error) {
      // 评估器异常留痕（此前裸 catch——节点拒判不可观测；调用方已按 null=无证据处理）
      this.log.warn(`cortex: Gate2 评估异常（${node?.id ?? '-'}）: ${error instanceof Error ? error.message : String(error)}`)
      return null // Gate2 失败不阻断（null=无证据，调用方跳过拒绝逻辑）
    }
  }

  /** Gate2 子智能体兜底路径（无 ctx.llm 或 chat 异常时）。 */
  async runGate2Spawn(prompt, node, parent, evaluator) {
    // 动态导入（与 executor 相同的宿主解析）
    const subagentModule = await import('@deepseek-ai/dsh-subagent')
    // 一次性评审子代理（startActivation + 抓 live session + 等终态 + 释放句柄，全在桥接层）。
    // 为什么不再传 outputSchema：DSH 0.4 已删除该请求字段，评分 JSON 由 prompt 约定并由 subagentDimsOf 解析 output。
    const spawned = await runSpawn(this.subagents(), this.ctx, {
      label: `cortex:gate2:${node.id}`,
      prompt,
      parent, signal: this.pipelineAbortSignal(),
      agentOptions: { provider: evaluator?.provider, model: evaluator?.id },
      // 评分 prompt 里含被评内容（不可信）：评估子代理同样走只读 preset，不能继承父会话写盘/命令工具
      agentPreset: this.config.executorAgentPreset ?? null,
      maxDepth: subagentModule.delegationDepthOf(parent) + 1
    })
    const result = spawned.result
    // 分支：rc.5 无 .events → 兼容层取子代理会话快照；否则 Gate2 用量恒 0（评估成本漏记）
    let usage = collectUsageSafe(sessionEventsOf(spawned.session))
    if ((usage?.input ?? 0) === 0) {
      // 复用 DSH 现有服务：sessionProjections.tokenUsage（真实 provider 用量）→ tokenMeter 重放计量（避免漏记 0）
      // rc.5 适配：投影嵌套 totals / TokenUsage 字段均经兼容层归一（旧代码读扁平 input 恒不命中）
      try {
        // 0.3 适配：会话状态经兼容层读取（readonlyView().getState → 旧 sessionProjections.stateOf）
        const tuTok = tokenUsageProjectionOf(tokenUsageStateOf(this.ctx, spawned.session))
        if (tuTok) {
          usage = { input: tuTok.input, output: tuTok.output, cached: tuTok.cached }
        } else {
          const measured = usageFromMeasurement(this.ctx?.get?.('tokenMeter')?.measure?.(spawned.session))
          if (measured) usage = measured
        }
      } catch { /* 计量失败保持 0 */ }
    }
    const cost = evaluator ? computeCost(evaluator, usage) : 0
    this.store.append('usage', {
      taskId: node.taskId, nodeId: node.id, role: ROLES.EVALUATOR, kind: 'gate2',
      model: evaluator?.id ?? 'unknown', tier: evaluator?.tier ?? 'L1',
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    // DSH 0.4 已无 structured；从最终 output 文本 JSON 解析评分（旧 structured 仅作兼容回退）
    const dims = subagentDimsOf(result)
    return dims && typeof dims === 'object' ? normalizeDimScores(dims) : null
  }

  /** 子智能体注册表访问（惰性）。 */
  subagents() {
    return this._subagents ?? (this._subagents = this.ctx?.get?.('subagents'))
  }

  /**
   * cortex_review：A 批量验收（Gate 3）。decisions 由 A 结构化给出，引擎校验并落库。
   */
  async review(args) {
    let { task_id, decisions } = args
    // /V3：reviewAgent——auto=true 且无 decisions 时由引擎自动决定（常规节点阈值自动 accept）；
    // 异常/高敏感节点 spawn 评审子 Agent（strongestOf）生成 decisions——每个节点都可由子 Agent 完成
    if (args.auto === true && (!Array.isArray(decisions) || decisions.length === 0)) {
      decisions = await this.reviewAutoDecisions(task_id, args.parent ?? null, { redTeam: args.red_team })
    }
    if (!Array.isArray(decisions) || decisions.length === 0) throw new Error('decisions required（或 auto 生成失败）')
    const task = this.store.get('tasks', task_id)
    if (!task) throw new Error(`task not found: ${task_id}`)
    // 治理裁决（部门模式）：验收前先把未裁决的完成节点裁一遍——A 的决策必须在治理事实之上做出
    // （否则 A 可能接受一个已被引擎判定为"证据缺失/安全硬失败"的节点）
    const governancePre = this.applyGovernance(task_id, { nodeIds: decisions.map((d) => d.node_id).filter(Boolean), parent: args.parent ?? null })
    // 对抗模型治理复核（阶段二）：验收前先对高影响节点做对抗质证（命中 → 复核/否决，随后决策在治理事实之上）
    const adversarialPre = await this.applyAdversarial(task_id, { nodeIds: decisions.map((d) => d.node_id).filter(Boolean), parent: args.parent ?? null, redTeam: args.red_team })
    const records = []
    // 结算集合：验收完成后统一回写授权档（每节点一次，含"违规"信号）
    const authorityNodes = []
    for (const d of decisions) {
      const node = this.store.getNode(task_id, d.node_id)
      if (!node || node.taskId !== task_id) {
        // 缺失节点终态化（E3）：任务树损坏/节点被移出 → 已落 decisions 保留、任务立即 failed
        // （此前抛裸错 + 任务恒 running 等 4h 僵尸巡检）；break 终止后续决策处理，缺失项不重复计入
        this.log.warn(`cortex: review 节点缺失（${d.node_id}）——任务 ${task_id} 终态化为 failed（已落决策保留）`)
        this._failTaskIfRunning(task_id, `review: node not found ${d.node_id}`)
        break
      }
      let status = normalizeReviewStatus(d.status)
      let nextAction = normalizeNextAction(d.next_action)
      // 被治理修改的决策字段（不改写原 decision 对象——循环变量为 const，且原始决策留痕更有价值）
      let reasonOverride = null
      let missingExtra = []
      // 决策级显式否决（next_action:'veto'）：主模型/人工在验收环节直接否决该节点——
      // 走与工具 action:veto 完全相同的冻结路径（单一实现），随后按 failed 记决策
      if (String(d.next_action ?? '') === 'veto') {
        const r = this.applyManualVeto(task, node, {
          reason: (Array.isArray(d.missing_items) ? d.missing_items.join('；') : '') || d.reason_code || '验收否决',
          by: 'supervisor', reasonCode: d.reason_code ?? 'review-veto'
        })
        status = 'failed'
        nextAction = 'veto'
        this.log.warn(`cortex: 验收否决 ${node.id}（${node.probe ?? '-'}）→ 冻结 ${r.frozen?.length ?? 0} 个下游节点${r.skipped ? '（标准模式：未冻结）' : ''}`)
      }
      // 治理否决**不可被验收覆盖**（fail-closed + 安全优先）：A 想接受、治理已否决 → 用仲裁规则裁决，
      // 安全侧必胜 → 决策改写为 failed/escalate 并在账本留痕"被治理拦下"（A 必须显式解除否决后再验收）
      if (node.governance?.verdict === VERDICTS.VETO || node.status === 'blocked_by_veto') {
        const verdict = arbitrate({
          a: { id: 'engine-veto', security: true, upstream: true, priority: 4 },
          b: { id: 'supervisor-accept', security: false, upstream: false, priority: status === 'complete' ? 3 : 1 },
          cfg: this.config
        })
        const detail = (node.governance?.reasons ?? []).map((r) => r.detail ?? r.code).slice(0, 3).join('；') || '治理否决'
        this.appendLedger({
          kind: 'review-blocked', taskId: task_id, nodeId: node.id, probeId: node.probe ?? null,
          verdict: VERDICTS.VETO, by: 'engine', rule: verdict.rule,
          detail: `验收被治理拦下（${verdict.label}）：${detail}`
        })
        status = 'failed'
        nextAction = 'escalate'
        reasonOverride = d.reason_code ?? 'veto-blocked'
        missingExtra = [detail]
        this.log.warn(`cortex: 验收被治理否决拦下 ${node.id}（${node.probe ?? '-'}）→ failed/escalate（须先解除否决）`)
      }
      // Gate3 批量验收上下文（需求 4.9 上下文压缩 + 4.8 批量监督）：
      // A 决策时无需回读执行原始过程——记录节点目标/执行状态/质量分/Gate1 自检快照即可
      // （自检 confidence/missing 是"空结果假成功"的第一线索）
      const lastAtt = this.lastAttempt(task_id, node.id)
      const nodeQuality = typeof node.quality === 'number' ? node.quality
        : node.quality && typeof node.quality.overall === 'number' ? node.quality.overall
          : null
      const record = this.store.append('decisions', {
        id: newId('dec'), taskId: task_id, nodeId: d.node_id,
        status, reason_code: reasonOverride ?? d.reason_code ?? null,
        missing_items: [...(Array.isArray(d.missing_items) ? d.missing_items : []), ...missingExtra],
        next_action: nextAction, target_node: d.node_id,
        recommended_depth: d.recommended_depth ?? null, confidence: d.confidence ?? null,
        model_version: 'A', prompt_version: this.config.promptVersion,
        // 验收上下文快照（additive；渲染/审计可见）
        node_goal: node.goal ?? null,
        node_status: node.status ?? null,
        node_quality: nodeQuality,
        node_selfcheck: lastAtt?.selfCheck ?? null,
        node_model: node.finalModel ?? lastAtt?.model ?? null,
        sensitivity: qualitySensitiveOf(node), // 决策记录附敏感档（S/M/L/E——决策可观测对齐 README 声称）
        source: d.source ?? null, // auto（阈值自动）/ review-agent（评审子 Agent）
        // 评审子 Agent 模型/来源透传——此前 reviewAutoDecisions 已带 agentModel/agentSource
        // 但落库时丢弃 → 页面/CLI 决策表"谁仲裁"恒为空（实机 mt5z2m6e 仲裁者模型不可见）
        agentModel: d.agentModel ?? null,
        agentSource: d.agentSource ?? null,
        // 红队复核标注（pass/skipped/challenge）——单条决策可见复核已做（页面/CLI 审计）
        redTeam: d.redTeam ?? null,
        at: new Date().toISOString()
      })
      if (status === 'complete') this.store.update('nodes', { ...node, status: 'accepted', reviewed: true, decisionId: record.id, ...this.nodeStatusPatch('accepted') })
      else if (status === 'failed' || status === 'ambiguous') this.store.update('nodes', { ...node, status: 'failed', reviewed: true, decisionId: record.id, pending_action: nextAction, ...this.nodeStatusPatch('failed', { failureReason: record.reason ?? null }) })
      // 评审 7 维回写（Gate3 的质量分证据——A 审查结果反哺模型维度画像；可选字段，向后兼容：
      // 缺 dims（旧决策/纯自动）照常工作；全 0 视为缺失跳过）
      if (status === 'complete' && d?.dims && typeof d.dims === 'object') {
        const nd = normalizeDimScores(d.dims)
        if (QUALITY_DIMS.some((dim) => (nd[dim] ?? 0) > 0)) {
          this.dimsWriteback(
            node.finalModel ?? lastAtt?.model ?? null,
            node.taskType ?? 'general',
            [node.capabilities?.[0] ?? node.taskType ?? 'general'],
            nd
          )
        }
      }
      // 校准链④-① 收集"乐观偏差"样本：Gate3 拒绝但 Gate1 自检置信充分（overall≥0.8）——
      // 自我评价整体偏高是评估误判的高发区；后续同类评估注入"前车之鉴"警示
      if (status !== 'complete' && lastAtt?.selfCheck && (selfCheckQuality(lastAtt.selfCheck)?.overall ?? 0) >= 0.8) {
        this._recordCalibrationSample({
          taskId: task_id, nodeId: d.node_id, kind: CALIBRATION_KINDS.REVIEW_VS_SELFCHECK,
          taskType: node.taskType ?? null, capability: node.capabilities?.[0] ?? null,
          domain: task.profile?.domain ?? null,
          evalVerdict: { met: true, score: selfCheckQuality(lastAtt.selfCheck).overall },
          reality: '评审拒绝该节点（Gate3 与自检冲突——乐观偏差）',
          excerpt: String(node.goal ?? '').slice(0, 120) || (nextAction ? `next=${nextAction}` : ''),
          modelId: node.finalModel ?? lastAtt?.model ?? null
        })
      }
      records.push(record)
    }
    this.recordAToolCall(args.parent, 'review', { taskId: task_id, count: records.length }, `review ${records.length} nodes`)
    // 全部叶子 accepted → 任务成功（根节点/规划节点的 decomposed 状态不计入 pending）
    // compute（L0 引擎）同样是叶子——计入验收口径（否则含引擎节点的任务永不 succeeded）
    // pending 口径与终审对齐——complete 但**有未通过决策**（incomplete/failed → 非 accept）的
    // 节点同样计 pending（此前 complete 一律视为"已通过"，与终审 accepted/replaced 标准相悖 →
    // 实机 mt615tm5 任务先被置 succeeded 后 failed（18 次状态翻折，用户可见轨迹矛盾）
    const executorNodes = this.store.taskNodes(task_id).filter((n) => n.type === 'executor' || n.type === 'compute')
    const rejected = new Set(records.filter((r) => r.status !== 'complete').map((r) => r.nodeId))
    const pending = executorNodes.some((n) => {
      if (n.status === 'accepted') return false
      // 分支：replaced 必须有后继子节点才算通过——与 finalizeForcedTask 同口径，
      // 孤立 replaced 叶子（规划失败遗留）若在这里被跳过 pending，review 会把任务误置 succeeded。
      if (n.status === 'replaced') return this.store.children(task_id, n.id).filter((c) => c.status !== 'replaced').length === 0
      if (n.status === 'complete' && !rejected.has(n.id)) return false
      return true
    })
    // 读最新状态（E3 缺失节点终态化可能已把任务置 failed——需以存储为准，防 succeeded 覆盖）
    const statusNow = this.store.get('tasks', task_id)?.status
    if (!pending && !(statusNow ?? '').startsWith('failed')) {
      // 聚合任务级质量：叶子节点质量均值（无 Gate2 时节点质量由 Gate1 自检派生）——供报告/详情显示
      const scores = executorNodes
        .map((n) => (typeof n.quality === 'number' ? n.quality : n.quality && typeof n.quality.overall === 'number' ? n.quality.overall : null))
        .filter((v) => v != null)
      const patch = { status: 'succeeded' }
      if (scores.length > 0) patch.quality = round4(scores.reduce((s, v) => s + v, 0) / scores.length)
      this.store.update('tasks', { ...task, ...patch })
      // 校准链④-② 收集"过苛误判"样本：曾有评审拒绝（未通过）但终态 succeeded
      // （恢复/重执行翻盘）——评审过苛/漏判证据；后续评估注入警示
      for (const n of executorNodes) {
        if (!rejected.has(n.id)) continue
        const nodeQuality = typeof n.quality === 'number' ? n.quality : n.quality?.overall ?? null
        this._recordCalibrationSample({
          taskId: task_id, nodeId: n.id, kind: CALIBRATION_KINDS.ACHIEVED_AFTER_NOTMET,
          taskType: n.taskType ?? null, capability: n.capabilities?.[0] ?? null,
          domain: task.profile?.domain ?? null,
          evalVerdict: { met: false, score: nodeQuality },
          reality: '任务终态 succeeded（恢复/重执行后通过——评审过苛或漏判）',
          excerpt: String(n.goal ?? '').slice(0, 120),
          modelId: n.finalModel ?? null
        })
      }
      // 模板（策略）表现回环——成功任务回写模板指标（成本/质量/连续失败清零）
      this.policyMetricsOf(this.store.get('tasks', task_id))
    }
    this.policyMetricsOf(this.store.get('tasks', task_id)) // 失败终态同样计入（review 后任务非 succeeded → 模板记录失败）
    // 授权档回写（该任务为部门模式）：以**验收后的节点终态**重算 ARF——接受↔成功/拒绝↔失败为一致；
    // 被治理否决/人工兜底的节点计违规（立即降级信号），连续达标者升级（绝不越探针上限）
    if (this.organizationModeOf(task_id) === 'department') {
      for (const rec of records) {
        const fresh = this.store.getNode(task_id, rec.nodeId)
        if (!fresh) continue
        const violated = fresh.status === 'blocked_by_veto' || fresh.status === 'human_review'
          || (rec.next_action === 'escalate' && rec.status !== 'complete')
        this.recordAuthorityOutcome(this.store.get('tasks', task_id) ?? task, fresh, { violated })
      }
    }
    return { task_id, recorded: records.length, decisions: records, governance: governancePre, adversarial: adversarialPre }
  }

  /**
   * 主模型需求理解：/cortex <自然语言> 入口先把需求**转交给当前模型**——
   * 会话主模型（parent.options.model）/ 最强 S 档模型带"强制走 Cortex"条款理解需求，
   * 产出明确化 goal + 执行建议；失败/非法输出 → 安全回退原始 goal（理解失败绝不阻塞任务）。
   * 约束：不向 DSH 会话注入任何事件（宿主轨迹机制不可触碰）——调用仅发生引擎内部，
   * 用量经 recordSCall(kind 'goal-refine') 记账（S 档明细可观测）。
   * @param {string} goal 用户原始输入
   * @param {object|null} parent 会话上下文（parent.options.model = 当前会话模型 id）
   * @returns {Promise<{goal, refined, model, hints, risk, source}>} refined=原 goal（回退时）
   */
  async refineForcedGoal(goal, parent = null, taskId = null) {
    const fallback = { goal, refined: goal, model: null, hints: [], risk: null, source: 'fallback' }
    if (!this.ctx?.get?.('llm')) return fallback
    // 模型身份解析：**会话最后实际请求的模型**优先（request/header 最后一条=用户真实聊天
    // 选择；options.model 只是会话**创建快照**——命令场景恒为默认 9B，导致"未直接交给会话模型"）——
    // 无请求记录 → 创建默认 → 两者均为 L1 执行器档时升级 S 档最强（监督者职责不落 9B）
    // （实机 mt60rfbr/mt615tm5：默认 Qwythos-9B → 落 S 档而非会话快照）
    const sessionModelId = (() => {
      const or = parent?.options?.model ?? parent?.agent?.options?.model ?? null
      // 分支：rc.5 无 .events → 兼容层取快照；否则"交给当前会话模型"恒退化为创建快照/9B 默认
      const ev = sessionEventsOf(parent?.session)
      if (Array.isArray(ev)) {
        for (let i = ev.length - 1; i >= 0; i--) {
          const e = ev[i]
          if (e?.type === 'request/header') {
            // 真实请求头结构：模型在 header.config.{provider,model}（header.provider/model 为 undefined——
            // 实机 mt61o65e 验证：用 h.model 解析恒未命中 → 永远回退创建快照）
            // 兜底兼容旧形态 h.model 直存
            const h = e.data?.header
            const m = typeof h?.model === 'string' && h.model ? h.model : (typeof h?.config?.model === 'string' && h.config.model ? h.config.model : null)
            if (m) return m
          }
        }
      }
      return or
    })()
    let model = sessionModelId ? this.activeModel(sessionModelId) : null
    // header 存 provider-owned id（如 Qwythos-9B-GGUF），registry id 常带前缀——按后缀兜底匹配
    if (!model && sessionModelId) {
      model = this.models.find((m) => m.status === 'active' && (m.id.endsWith('/' + sessionModelId) || sessionModelId.endsWith('/' + m.id) || m.id === sessionModelId)) ?? null
    }
    let source = 'session-model'
    if (model && (model.tier ?? 'L1') === 'L1') model = null // 执行器档不参与监督者理解
    if (!model) {
      const strongest = this.strongestOf()
      model = strongest?.model ?? null
      source = strongest?.source ?? 's-tier-supervisor'
    }
    if (!model) return fallback
    const prompt = [
      '【Cortex 强制编排 · 主模型需求理解】',
      '用户输入已被 /cortex 命令捕获，将由 Cortex 多模型编排引擎处理。你的职责是**监督者**：',
      '1. 理解用户真实意图，把输入重述为可执行、无歧义的任务目标（goal_refined，中文，一句话）；',
      '2. 给出执行建议（hints 数组：关键约束/需要的证据/风险点，0-3 条）；',
      '3. 评估风险（risk 0-1）。',
      '返回单一 JSON 对象（无其余文字）：{"goal_refined":"...","hints":["..."],"risk":0.5}',
      '',
      '用户输入: ' + String(goal ?? '')
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, this.pipelineAbortSignal(), { maxTokens: 2048, system: 'You are the primary-model supervisor of Cortex orchestration. Reply with ONLY the JSON object — no reasoning, no prose.' })
    // 用量记账（不论成败——重执行与观测同链；失败仍回退）
    let output = null
    try {
      output = typeof chat.output === 'string' ? JSON.parse(chat.output) : chat.output
    } catch { /* 非法 JSON 走回退 */ }
    const refined = output?.goal_refined
    // 回退条件：调用失败/非法/空目标——保持原行为（不因理解失败中断任务）
    if (!chat.ok || typeof refined !== 'string' || refined.trim().length === 0) {
      this.log.warn(`cortex: 主模型需求理解失败（${chat.error ?? '非法输出'}）——回退原始目标`)
      return fallback
    }
    // 记账挂任务级 taskId（此前 taskId=null → S 档明细/sTierGate 口径漏计实机 mt60rfbr）
    this.recordSCall(taskId, null, model, chat, 'goal-refine')
    return {
      goal, refined: refined.trim(),
      model: { id: model.id, tier: model.tier },
      hints: Array.isArray(output.hints) ? output.hints.slice(0, 3) : [],
      risk: typeof output.risk === 'number' ? Math.min(1, Math.max(0, output.risk)) : null,
      source
    }
  }

  /**
   * /cortex <自然语言> 的实际执行：宿主命令不会把命令内容转发给模型——
   * 此前 CLI 仅回显"将执行…"占位（实机：用户确认后无任何活动）。
   * 免监督者自动流水线：planAgent（auto 拆解）与 reviewAgent（auto 验收）已内建监督者角色——
   * startTask → decompose(auto) → execute(recursive) → review(auto) → settlePolicy → report。
   * 入口先经主模型需求理解（refineForcedGoal）——目标=主模型明确化后的 goal。
   * @param {string} goal 用户输入（自然语言）
   * @param {object|null} parent 会话上下文（A 调用记账，可为 null）
   * @returns {Promise<{taskId, status, policyId, report}>}
   */
  async runForcedPipeline(goal, parent = null, signal = null) {
    // pipeline 级取消信号（命令 handler 的 invocation.signal——宿主取消/超时即中止内部
    // LLM 调用）；ALS 上下文承载——并发双 pipeline 信号隔离（单槽 _pipelineSignal 会相互覆盖串扰）
    return this._pipelineALS.run(signal ?? new AbortController().signal, () => this._runForcedPipelineBody(goal, parent))
  }

  async _runForcedPipelineBody(goal, parent) {
    if (!this.ctx?.get?.('llm')) throw new Error('无可用模型（ctx.llm 缺失）——无法执行强制编排')
    // 任务 ID 先于需求理解确定（goal-refine 记账挂任务级，S 档明细/配额口径完整）；
    // 理解成功后任务目标落 refined（task + T0 根节点同步），input 保留原始——不直接用小模型理解需求
    const profile = {
      task_type: 'general', domain: 'general', complexity: 0.5, risk: 0.3,
      quality_requirement: 0.85, budget_limit: 0.05,
      input_tokens: Math.min(4000, Math.max(100, String(goal).length * 2)),
      expected_output_tokens: 2000, capability: [],
      language: /[一-龥]/.test(String(goal)) ? 'zh' : 'en'
    }
    const started = await this.startTask({ goal: String(goal), profile, input: String(goal) }, parent)
    const taskId = started.taskId
    // 中途失败终态化（A6）：startTask 成功之后任一步骤抛错（理解/拆解/执行/验收/终审/沉淀）→
    // 任务立即置 failed（此前恒 running 等 4h 僵尸巡检——任务列表长期"运行中"、纪律注入被抑制）
    // + 根节点留痕（恢复引擎/前端可定位）+ 模板指标入账 + 未用预算回收（与僵尸巡检同口径）；
    // startTask 在 try 外：任务未创建时抛错不误终态化（错误原样上抛 CLI 可见）
    try {
      const refinedReq = await this.refineForcedGoal(goal, parent, taskId)
      const effGoal = refinedReq.refined
      if (effGoal !== String(goal)) {
        // 主模型理解成功且改写：落地任务（goal/风险评估/建议可见）
        const task = this.store.get('tasks', taskId)
        this.store.update('tasks', {
          ...task,
          goal: effGoal,
          profile: { ...(task.profile ?? {}), risk: refinedReq.risk ?? task.profile?.risk ?? 0.3 },
          refineHints: refinedReq.hints ?? [], refinedBy: refinedReq.model?.id ?? null
        })
        const t0 = this.store.getNode(taskId, 'T0')
        if (t0) this.store.update('nodes', { ...t0, goal: effGoal })
      }

      // 拆解：planAgent（最强模型）自动生成 children（失败明确报错——不静默回退）
      // 必须 await：decompose 声明为同步但 auto 分支返回 async planAutomatically 的 Promise——
      // 不 await 则 Promise 被丢弃：executeTree 见空树、review 无节点（实机：decisions required；
      // 且悬空 Promise 在 ~53s 后异步写子节点导致状态分裂）
      await this.decompose({ task_id: taskId, auto: true, parent }, parent)
      // 递归执行：DAG 分层 + 统计节点自动引擎化（L0 确定性）+ 缓存回放
      // 注意：recursive 调度在 executeTree（tools.js 层转发）；service.execute 只处理显式 node_ids——
      // 直接传 execute({recursive:true}) 会空节点报错（实机：no executable nodes）
      await this.executeTree(taskId, parent, { parent })
      // 自动验收：常规节点阈值自动 accept；异常/敏感节点 reviewAgent 批量判定
      await this.review({ task_id: taskId, auto: true, parent }, parent)
      // **强模型终审/纠偏恢复环**——review 拒绝/失败节点由最强模型重执行（attempt_upgrade），
      // 每轮后重新 review（强模型仲裁）；轮次上限 config.maxUpgrade；全程无 A 介入
      // 移除会话伪事件注入（手工 tool/result 污染 DSH 会话表面——用户要求不得触碰 DSH 轨迹机制）
      await this.finishPipeline(taskId, parent)
      // 策略沉淀（模板指标回环：成本/质量/成败入模板）
      const policy = this.settlePolicy({ task_id: taskId })
      const report = this.report({ task_id: taskId }, parent)
      // S 档角色可观测——拆解/终审/纠偏/升级各自用了哪些模型（谁仲裁了质量一目了然）
      const sUsage = this.store.query('usage', (u) => u.taskId === taskId && ['goal-refine', 'plan-agent', 'review-agent', 'fix-agent', 'l0-generate'].includes(u.kind))
      const sTier = {}
      for (const u of sUsage) {
        sTier[u.kind] ??= { calls: 0, cost: 0, models: new Set() }
        sTier[u.kind].calls += 1
        sTier[u.kind].cost = round6((sTier[u.kind].cost ?? 0) + (u.cost ?? 0))
        sTier[u.kind].models.add(u.model)
      }
      const upgraded = [...new Set(this.store.query('attempts', (a) => a.taskId === taskId && a.upgrade === true).map((a) => a.nodeId))]
      return {
        taskId, status: this.store.get('tasks', taskId)?.status ?? 'unknown',
        policyId: policy?.policyId ?? null, report,
        sTier: Object.fromEntries(Object.entries(sTier).map(([k, v]) => [k, { calls: v.calls, cost: v.cost, models: [...v.models] }])),
        upgraded,
        // 主模型需求理解结果（goal=refined、原句、模型/来源）——CLI/页面可审计
        refined: { goal: refinedReq.refined, original: String(goal), model: refinedReq.model, source: refinedReq.source, hints: refinedReq.hints ?? [] }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const failedTask = this._failTaskIfRunning(taskId, `强制编排中途失败: ${msg}`)
      if (failedTask) {
        // 模板表现入账 + 未用预算回收（与僵尸巡检 finishZombieTasks 同口径——失败任务语义一致）
        this.policyMetricsOf(failedTask)
        this.reclaimBudget(failedTask)
        const t0 = this.store.getNode(taskId, 'T0')
        if (t0 && !(t0.status ?? '').startsWith('failed')) {
          this.recordNodeFailure(t0, failedTask, error, parent)
        }
      }
      // 重抛带任务 id——CLI catch 原样呈现，可审计/可定位
      throw new Error(`任务 ${taskId} 强制编排中途失败: ${msg}`)
    }
  }

  /**
   * 强模型终审/纠偏恢复环（V8.0 S 档角色：仲裁/终审/纠偏落地）：
   * review 后未通过节点（failed / complete 被拒）→ 用最强模型（strongestOf，S 档）重执行（attempt_upgrade）
   * → 再次 review（强模型仲裁）；每轮只处理非终态叶子，轮次上限 config.maxUpgrade；
   * 终态定论：全部 accepted/replaced → succeeded（质量=节点均值）；否则任务 failed（诊断未通过节点）。
   * @returns {Promise<{rounds: number, upgraded: string[]}>}
   */
  async finishPipeline(taskId, parent = null) {
    // 轮次上限取 maxUpgrade 与 maxSoftDelegations 的较大者：软缺陷纠偏最多 3 次，硬失败升级最多 2 次
    const maxRounds = Math.max(1, Number(this.config.maxUpgrade ?? 2), Number(this.config.maxSoftDelegations ?? 3))
    const upgraded = []
    let rounds = 0
    for (;;) {
      // 先判后增——此前 `++rounds > maxRounds` 在越界 break 时把未执行轮也计入计数，
      // 终态诊断"执行 3 轮"实际只执行 2 轮（在检查处直接 break）
      if (rounds >= maxRounds) break
      rounds++
      const task = this.store.get('tasks', taskId)
      if (!task) break
      const leaves = this.store.taskNodes(taskId).filter((n) => n.type === 'executor' || n.type === 'compute')
      // 非终态（未 accepted/replaced）：failed 或 review 判 incomplete 的 complete
      const pending = leaves.filter((n) => !['accepted', 'replaced'].includes(n.status))
      if (pending.length === 0) break
      // 恢复走完整决策树（recover）——失败模式表优先 → retry/switch/attempt_upgrade
      // （引擎内自动重执行，目标模型=resolveRecoveryModel 升级链）+ **纠偏子 Agent**（fixAgent，
      // 强制编排下自动启用：A 缺席，纠偏指令由最强模型直接交付）；escalate/human → 终态失败诊断
      const prevFix = this.config.fixAgentAuto
      this.config.fixAgentAuto = true
      let acted = false
      try {
        for (const node of pending) {
          // 每节点每轮最多恢复一次（recoveryAttempt=轮次幂等，防同节点重复烧钱）
          if (node.recoveryAttempt >= rounds) continue
          try {
            const r = await this.recover({ task_id: taskId, node_id: node.id }, parent)
            // 以 executed.succeeded === true 为准——动作非空但执行落空（升级无可用模型、
            // escalate/decompose 失败路径返回 succeeded:null/指令型）不得计入 upgraded/acted
            // （此前 !== false 把指令型（null）也计"动作/已升级"→ 诊断误导 + 多跑一轮无效果 review）
            // 分支：max-tokens 自动拆解执行后子节点可能还有失败（succeeded=false 但 autoSplit.executed=true）——
            // 已实际改变任务树并产生子 attempt，必须继续下一轮恢复环处理新子节点；旧逻辑 !acted→break 直接终态失败。
            const progressed = r?.succeeded === true || (r?.autoSplit?.executed === true && r?.action && !['none', 'human'].includes(r.action))
            if (progressed) { acted = true; upgraded.push(node.id) }
            else this.log.warn(`cortex: 恢复环 ${node.id} 无自动动作（${r?.action ?? '?'}：${r?.reason ?? ''}）——维持终态/交 A`)
          } catch (error) {
            // 恢复异常不再静默——此前 catch{} 吞掉后节点仍被计入"已动作"（recoveryAttempt 照写），
            // 无 attempt/无 usage 却整环继续打转（实机 mt5z2m6e：3 轮 review 后 failed，全程无可观测线索）；
            // 保留"单异常不中断环"语义（review 复判），但异常留痕供运维/控制台诊断
            this.log.warn(`cortex: 恢复环 ${node.id} 动作异常（round ${rounds}）: ${error instanceof Error ? error.message : String(error)}`)
          }
          const cur = this.store.getNode(taskId, node.id)
          if (cur) this.store.update('nodes', { ...cur, recoveryAttempt: rounds })
        }
      } finally {
        this.config.fixAgentAuto = prevFix
      }
      if (!acted) break // 无恢复动作（全部 escalate/human）→ 终态定论
      // 恢复拆解产生的新子节点（自动 decompose）→ 重新调度任务树（幂等：只跑就绪叶子）
      await this.executeTree(taskId, parent, { parent })
      // 强模型仲裁：恢复后重新批量验收
      const rv = await this.review({ task_id: taskId, auto: true, parent }, parent)
      if (!Array.isArray(rv.decisions) || rv.decisions.length === 0) break
    }
    // 终态定论（与服务层 review 的 succeeded 判定同口径）
    // 把环结论（实际恢复/升级的节点）暂存给 finalizeForcedTask——诊断透明化：
    // 此前失败诊断固定写"升级轮次用尽"，实际从未触发升级（cached-l2 被误判正常完成）→ 用户可见自相矛盾
    this._forcedDiag = { ...(this._forcedDiag ?? {}), [taskId]: { rounds, upgraded } }
    this.finalizeForcedTask(taskId)
    return { rounds, upgraded }
  }

  // 移除 DSH 会话伪事件注入（traceAppend）——手工构造的 tool/result 事件
  // 结构/turn/step 语义不完整，导致宿主自身轨迹渲染异常；会话日志与有序表面由 DSH 宿主管理，
  // 插件绝不写入会话事件（尊重宿主机制）。轨迹 = 引擎持久化记录（attempts/decisions/nodes/usage）。

  /** 终态定论：全部叶子 accepted/replaced → succeeded 并聚合质量；否则 failed 并留诊断。 */
  // 判定强一致——human_review/conflict/review/complete（未验收）都算未通过；
  // 先于 review 的 succeeded 早退修正：pipeline 无 A，A 级终态（human_review 等）= 未通过
  finalizeForcedTask(taskId) {
    const task = this.store.get('tasks', taskId)
    if (!task || task.status?.startsWith('failed')) return
    const leaves = this.store.taskNodes(taskId).filter((n) => n.type === 'executor' || n.type === 'compute')
    // 分支：replaced 只有在确有后继子节点时才算通过——旧 recover 先写 replaced 再规划，
    // 规划失败会留下 0 子节点的 replaced 叶子，旧逻辑把它当 accepted → 任务假成功。
    const passed = (n) => n.status === 'accepted' || (n.status === 'replaced' && this.store.children(taskId, n.id).filter((c) => c.status !== 'replaced').length > 0)
    const accepted = leaves.filter((n) => passed(n))
    if (leaves.length > 0 && accepted.length === leaves.length) {
      const scores = leaves
        .map((n) => (typeof n.quality === 'number' ? n.quality : n.quality && typeof n.quality.overall === 'number' ? n.quality.overall : null))
        .filter((v) => v != null)
      this.store.update('tasks', { ...task, status: 'succeeded', quality: scores.length > 0 ? round4(scores.reduce((s, v) => s + v, 0) / scores.length) : null })
    } else {
      const stuck = leaves.filter((n) => !passed(n)).map((n) => n.id)
      // 诊断按实际环结论生成（rounds/upgraded 来自 finishPipeline 暂存）——
      // 未触发任何恢复/升级时如实写"恢复环无自动动作"，不为"升级轮次用尽"（用户可见假象）
      const diag = this._forcedDiag?.[taskId]
      const dump = diag && diag.upgraded?.length > 0
        ? `强模型恢复环执行 ${diag.rounds} 轮、动作节点 ${diag.upgraded.join(', ')} 后仍有节点未通过`
        : `恢复环 ${diag?.rounds ?? '0'} 轮无升级/恢复动作`
      this.store.update('tasks', {
        ...task, status: 'failed',
        failureReason: `强制编排终审未通过（${dump}: ${stuck.join(', ') || '无叶子'}）`
      })
    }
    delete this._forcedDiag?.[taskId]
    this.policyMetricsOf(this.store.get('tasks', taskId))
  }

  /**
   * 自动验收决定（/V3）：常规节点（L 档、complete、质量≥0.95、自检≥0.9、无 missing）→ 自动 accept；
   * 其余（失败/低质量/高敏感 S/M 档）→ 评审子 Agent（strongestOf）批量生成 decisions（Gate0 级校验）。
   */
  async reviewAutoDecisions(taskId, parent, opts = {}) {
    const nodes = this.store.taskNodes(taskId).filter((n) => n.type !== 'planning' && n.status !== 'replaced')
    // replaced（已拆分的父节点）不进评审——其质量由子节点体现（实机 mt615tm5：replaced
    // 节点挤占评审列表 → snapshot 超载 → review-agent 空回执 → 全量 fallback）
    // 任务 attempts 一次分组（lastAttempt 原为每节点全库扫描）
    const attemptsByNode = this.attemptsByNode(taskId)
    const auto = []
    const review = []
    for (const n of nodes) {
      // 已验收节点（accepted/rejected 已有决策）不重复评审——避免已接受节点再次走 review-agent（实机 aShare 0.797：重复评审花冤枉钱）
      if (n.status === 'accepted') continue
      // 治理否决/冻结节点**绝不自动通过**（fail-closed）：交回退兜底路径（incomplete+escalate），
      // 由 A 显式解除否决后再验收——自动放行会直接绕过安全否决
      if (n.status === 'blocked_by_veto' || n.governance?.verdict === VERDICTS.VETO) {
        review.push(n)
        continue
      }
      const sens = qualitySensitiveOf(n)
      const lastAtt = attemptsByNode.get(n.id)?.at(-1) ?? null
      const sc = lastAtt?.selfCheck ?? null
      const quality = typeof n.quality === 'number' ? n.quality : (n.quality && typeof n.quality.overall === 'number' ? n.quality.overall : null)
      // E 级（引擎确定性结果：compute 节点/统计引擎输出）与 L 级同规则自动验收（确定+Gate0 校验=免 A 评审）
      const autoOk = n.status === 'complete' && (sens === 'L' || sens === 'E') && (quality ?? 0) >= 0.95 && (sc?.confidence ?? 0) >= 0.9 && (Array.isArray(sc?.missing) ? sc.missing.length === 0 : true)
      if (autoOk) auto.push({ node_id: n.id, status: 'complete', reason_code: 'auto-pass', next_action: 'accept', confidence: sc?.confidence ?? 0.95, source: 'auto' })
      else review.push(n)
    }
    if (review.length === 0) return this.applyRedTeam(taskId, auto, parent, opts)
    // 评审子 Agent 半回执兜底——agent 输出只覆盖部分节点（解析/截断/回执不全）时，
    // 未覆盖节点不得悬空（实机 mt5zxhj1：T0.3.2/T0.3.3 complete 无任何 decision，页面无仲裁记录、
    // 环结束后 pending 终态 failed）。兜底=incomplete+escalate（不自动放行、不盲目重试——安全收敛交 A）。
    const withFallback = (list) => {
      const covered = new Set((list ?? []).map((d) => d?.node_id).filter(Boolean))
      const out = [...(list ?? [])]
      for (const n of review) {
        if (!covered.has(n.id)) {
          out.push({ node_id: n.id, status: 'incomplete', reason_code: 'no_review_verdict', next_action: 'escalate', confidence: 0, source: 'fallback' })
          this.log.warn(`cortex: 评审子 Agent 未回执节点 ${n.id} → 兜底 incomplete/escalate（截断或解析丢失）`)
        }
      }
      return out
    }
    // 评审子 Agent：强模型批量判定剩余节点（单轮结构化 chat；异常/高敏感节点不得自动放行）
    // S 档配额门控——超限 → 跳过评审子 Agent（仅自动部分，异常节点交 A 人工——可靠且不破预算）
    let { model, source } = this.strongestOf()
    const gate = this.sTierGate(this.store.get('tasks', taskId), null)
    if (gate.ok === false && isSTier(model)) return this.applyRedTeam(taskId, withFallback(auto), parent, opts) // 配额定：评审 Agent 弃用（A 接管，安全回退）
    if (!model || !this.ctx?.get?.('llm')) return this.applyRedTeam(taskId, withFallback(auto), parent, opts) // 无评审模型：仅返回自动部分（其余交 A）
    // snapshot 按**节点单位保整截断**（此前 slice(0,16000) 字符化截断会在 JSON 中间切断
    // 输出 → 模型回执解析失败/空回执 → 全量 fallback；现超限时丢弃**整个尾部节点**（截断可观测）
    const MAX_SNAPSHOT = 16000
    const snapshotLines = []
    let snapshotChars = 0
    for (const n of review) {
      const a = attemptsByNode.get(n.id)?.at(-1) ?? null
      const line = JSON.stringify({ node_id: n.id, goal: n.goal, status: n.status, task_type: n.taskType, sensitivity: qualitySensitiveOf(n), quality: n.quality?.overall ?? n.quality ?? null, selfcheck: a?.selfCheck ?? null, failure: a?.failureType ?? null })
      if (snapshotChars + line.length > MAX_SNAPSHOT) {
        this.log.warn(`cortex: 评审快照超限（${review.length} 节点截断至 ${snapshotLines.length}）——尾部节点走兜底`)
        break
      }
      snapshotChars += line.length
      snapshotLines.push(line)
    }
    const snapshot = '[' + snapshotLines.join(',') + ']'
    const prompt = [
      'You are the acceptance review sub-agent (Gate 3). For each listed node decide accept/reject with a reason and next action.',
      'Return a SINGLE JSON object: {"decisions":[{"node_id":"...","status":"complete|incomplete|failed|ambiguous","reason_code":"short code","missing_items":[],"next_action":"accept|retry|switch|decompose|escalate","confidence":0-1,"dims":{"correctness":0..1,"completeness":0..1,"instruction_following":0..1,"consistency":0..1,"groundedness":0..1,"format_validity":0..1,"safety":0..1}}]} — dims 可选：提供的 7 维评分会回写该模型的质量画像。',
      'Rules: complete+high quality → accept; gate0 fail / low confidence / sensitive (S/M) with shortfall → incomplete + next_action retry|switch|decompose; hard failures → failed + escalate.',
      '',
      'Nodes: ' + snapshot.slice(0, 16000)
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, null)
    this.recordSCall(taskId, null, model, chat, 'review-agent')
    if (!chat.ok) return this.applyRedTeam(taskId, withFallback(auto), parent, opts) // 评审失败：仅自动部分（安全回退：异常节点仍交 A）
    const out = typeof chat.output === 'string' ? (() => { try { return JSON.parse(chat.output) } catch { return null } })() : chat.output
    const list = Array.isArray(out?.decisions) ? out.decisions : null
    if (!list) return this.applyRedTeam(taskId, withFallback(auto), parent, opts)
    for (const d of list) {
      if (typeof d?.node_id !== 'string' || d.next_action === undefined) continue
      auto.push({ ...d, status: normalizeReviewStatus(d.status ?? 'incomplete'), next_action: normalizeNextAction(d.next_action ?? 'retry'), reason_code: d.reason_code ?? null, missing_items: Array.isArray(d.missing_items) ? d.missing_items : [], confidence: typeof d.confidence === 'number' ? d.confidence : 0.7, source: 'review-agent', agentModel: model.id, agentSource: source })
    }
    return this.applyRedTeam(taskId, withFallback(auto), parent, opts) // 半回执兜底：未覆盖节点补 decision
  }

  /**
   * 纠偏子 Agent 的 answer 落库前规范化：
   *  - 节点有 output_schema：answer 必须是合法 JSON 且通过 Gate0；否则拒绝直接交付（不能绕过结构化契约）；
   *  - 无 schema：合法 JSON 解析成结构值（对象/数组/标量），普通文本保持字符串（兼容现有 fixAgent 行为）。
   * @returns {{ok: boolean, value?: *, error?: string}}
   */
  materializeFixAnswer(detail, node) {
    // 节点 output_schema 可能是 JSON 字符串（拆解/程序化传入，引擎 toObjectSchema 也支持）——先解析，
    // 否则 gate0Check 会以“schema 不是对象”拒绝所有直答（审计复核发现）
    const schema = schemaObjectOf(node?.output_schema)
    let parsed
    let parsedOk = false
    if (typeof detail === 'string') {
      const text = detail.trim()
      if (!text) return { ok: false, error: 'fix-agent answer 为空' }
      // 模型常把 JSON 包在 ```json fence 里——去围栏再解析；解析失败不伪造成功
      const unfenced = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      try { parsed = JSON.parse(unfenced); parsedOk = true } catch { parsedOk = false }
    } else if (detail !== undefined && detail !== null) {
      // LLM 可能直接给结构化 detail（不经字符串）——原实现 typeof==='string' 条件会把它当失败重跑；直接按值校验
      parsed = detail
      parsedOk = true
    } else {
      return { ok: false, error: 'fix-agent answer 为空' }
    }
    if (schema) {
      if (!parsedOk) return { ok: false, error: 'fix-agent answer 不是合法 JSON（节点要求结构化输出）' }
      const check = gate0Check(schema, parsed)
      if (!check?.ok) {
        const violations = Array.isArray(check?.violations) ? check.violations : []
        const summary = violations.slice(0, 3).map((v) => typeof v === 'string' ? v : (v?.message ?? v?.path ?? JSON.stringify(v))).join('; ')
        return { ok: false, error: 'fix-agent answer 未通过 output_schema 校验' + (summary ? '：' + summary : '') }
      }
      return { ok: true, value: parsed }
    }
    // 无结构契约时仍把整体 JSON 解析出来（实机曾把 {"name":"dsh-cortex"} 以字符串落库，下游无法当对象用）
    return parsedOk ? { ok: true, value: parsed } : { ok: true, value: detail }
  }

  /**
   * 纠偏子 Agent（/V3）：复杂失败/升级时由最强模型分析并生成纠偏指令（默认仅建议；
   * fixAgentAuto 开启时 recover 自动应用 retry_prompt/answer——可与主模型不一致）。
   */
  async fixSuggestion(node, attempt, task) {
    let { model, source } = this.strongestOf()
    // S 档配额门控——超限 → 不改纠偏（维持普通 escalate/A 接管）
    if (model && this.sTierGate(task, node?.id).ok === false && isSTier(model)) return null
    if (!model || !this.ctx?.get?.('llm')) return null
    const prompt = [
      'You are the correction sub-agent. Diagnose this failed subtask and prescribe the minimal fix.',
      'Return a SINGLE JSON object: {"action":"retry_prompt|decompose|answer","detail":"directive or the corrected answer","confidence":0-1}',
      '',
      'Task goal: ' + String(task?.goal ?? ''),
      'Node goal: ' + String(node?.goal ?? ''),
      'Sensitivity: ' + qualitySensitiveOf(node ?? {}),
      'Failure: ' + JSON.stringify({ status: node?.status, quality: node?.quality ?? null, attemptFailure: attempt?.failureType ?? null, reason: attempt?.reason ?? null, selfCheck: attempt?.selfCheck ?? null }),
      'Result: ' + (node?.resultValue === undefined || node?.resultValue === null ? '' : String(JSON.stringify(node.resultValue)).slice(0, 400)),
      // 必须把节点输出契约交给纠偏子 Agent：否则它不知道结构化答案的字段要求，answer 会被新的 Gate0 校验拒绝
      'Output schema (the corrected answer must satisfy this JSON Schema; put it in detail as a JSON object/string): ' + (schemaObjectOf(node?.output_schema) ? JSON.stringify(schemaObjectOf(node.output_schema)).slice(0, 2000) : '(none)')
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, null)
    this.recordSCall(task?.id ?? null, node?.id ?? null, model, chat, 'fix-agent')
    if (!chat.ok) return null
    const out = chat.output
    if (!out || typeof out.action !== 'string') return null
    // retry_prompt 的 detail 若是对象/数组，执行器 promptInject 会 String() 成 "[object Object]"；
    // 在这里统一序列化为提示文本（answer 仍保留原结构值，交给 materializeFixAnswer 校验）
    const detail = out.action === 'retry_prompt' && out.detail != null && typeof out.detail !== 'string'
      ? JSON.stringify(out.detail)
      : out.detail
    return { ...out, detail, agent: model.id, source }
  }

  /**
   * cortex_recover：恢复决策树执行。
   * 引擎侧自动恢复：RETRY/SWITCH/ATTEMPT_UPGRADE 直接重执行节点（记录新 attempt + 记账 + 更新节点状态），
   * 无需 A 再次调用 execute；DECOMPOSE/ESCALATE/HUMAN 返回指令（需要 A 或人工介入）。
   */
  async recover(args, parent) {
    const taskId = args.task_id
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const nodeId = args.node_id ?? this.firstFailedNode(taskId)
    if (!nodeId) return { taskId, action: 'none', reason: 'no failed node' }
    const node = this.store.getNode(taskId, nodeId)
    if (!node) throw new Error(`node not found: ${nodeId}`)
    // 分支：治理冻结必须在**任何恢复路径**（软纠偏、fixAgentAuto 直答、类型恢复）之前拦截。
    // 旧实现只在 applyRecovery 里守 VETO，fixAgent 直接写 complete 的路径会绕过 fail-closed。
    if (node.status === 'blocked_by_veto' || node.governance?.verdict === VERDICTS.VETO) {
      this.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, {
        taskId, nodeId, probeId: node.probe ?? null, probeName: this.probeOf(node.probe)?.name ?? null,
        detail: '节点处于治理冻结，自动恢复拒绝绕过（fail-closed）',
        dedupeKey: `veto-confirm|${taskId}|${nodeId}|-`
      }, { parent })
      return {
        taskId, nodeId, action: RECOVERY_ACTIONS.HUMAN, failureType: node.failureType ?? null, succeeded: false,
        reason: 'node blocked by veto (fail-closed)',
        instruction: `node ${nodeId} 处于治理冻结（blocked_by_veto）：请先解除否决（cortex_probe action:"lift"）再恢复执行`
      }
    }
    const attempt = this.lastAttempt(taskId, nodeId)
    if (!attempt) return { taskId, action: 'none', reason: 'no attempt recorded' }
    const taskSnapshot = this.recoverySnapshot(taskId, node)
    const patterns = this.store.query('failure_patterns', () => true)
    // 软缺陷（子代理有能力但结果不足）→ 走 3 次纠偏循环：先同模型纠偏，再换更优模型，第 3 次封顶；
    // 硬失败（无能力/异常）→ 维持既有 decideRecovery 类型恢复（retry/switch/upgrade/decompose），两者严格分流。
    // 兼容：沿用既有 HUMAN 快车道/人工阈值——高风险多次失败或 attemptCount≥humanFailCount 一律 HUMAN（不被软循环绕过）。
    const attemptCount = this.attemptCount(taskId, nodeId)
    const humanFailCount = Number(this.config.humanFailCount ?? 3)
    const softClass = this.deficiencyClass(node, attempt)
    let decision
    let softAnswer = null
    if ((node.risk ?? 0.5) >= 0.8 && attemptCount >= 2) {
      decision = { action: RECOVERY_ACTIONS.HUMAN, failureType: node.failureType ?? attempt.failureType ?? FAILURE_TYPES.UNKNOWN_FAILURE, reason: 'high-risk repeated failure: human review' }
    } else if (attemptCount >= humanFailCount) {
      decision = { action: RECOVERY_ACTIONS.HUMAN, failureType: node.failureType ?? attempt.failureType ?? FAILURE_TYPES.UNKNOWN_FAILURE, reason: `fail count ${attemptCount} >= ${humanFailCount}: human review` }
    } else if (softClass === 'SOFT') {
      const softUsed = Number(node.softDelegations ?? 0)
      const softMax = Number(task?.maxSoftDelegations ?? this.config.maxSoftDelegations ?? 3)
      // “同一目标最多委托 max 次（含首次委派）”：软纠偏重委派上限 = max - 1（缺省 3 → 最多 2 次纠偏：先同模型、再换更优模型）
      const correctionsMax = Math.max(0, softMax - 1)
      if (softUsed >= correctionsMax) {
        // 已达软缺陷委派上限（含首次共 max 次）→ 升级 A（不再自动重跑；硬失败分支不受此限）
        decision = { action: RECOVERY_ACTIONS.ESCALATE, failureType: node.failureType ?? attempt.failureType ?? FAILURE_TYPES.QUALITY_FAILURE, reason: `soft delegation cap ${softMax} reached (${softUsed + 1}/${softMax}) — escalate for A`, softCorrection: true }
      } else {
        // 第 1 次软纠偏用同模型；第 2 次起（softUsed>=1）动态换更优模型
        const better = softUsed >= 1
        const target = better ? this.selectBetterModel(node, attempt.model) : null
        const fix = await this.fixSuggestion(node, attempt, task)
        // 直接交付前按节点 output_schema 解析/校验：非法 JSON 或 gate0 不过不能把修复答案当完成绕过契约
        const answer = (fix?.action === 'answer' && fix.detail != null && (typeof fix.detail !== 'string' || fix.detail.trim().length > 0))
          ? this.materializeFixAnswer(fix.detail, node)
          : null
        if (answer?.ok) {
          // 纠偏直接给出答案（子 Agent 交付，不经执行模型）——视为本次软纠偏完成（继续委托的“直接答案”路径）
          decision = { action: RECOVERY_ACTIONS.RETRY_PROMPT, failureType: node.failureType ?? attempt.failureType ?? FAILURE_TYPES.QUALITY_FAILURE, reason: `soft correction #${softUsed + 1} (fix-agent answer)`, softCorrection: true, softIndex: softUsed + 1 }
          const fixAttemptId = newId('att')
          this.store.append('attempts', { id: fixAttemptId, taskId, nodeId: node.id, model: fix.agent, tier: 'L3', role: 'B', stopReason: 'fix-agent', status: 'complete', usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0, gate0: { ok: true, violations: [] }, selfCheck: null, gate: null, failureType: null, reason: 'fix-agent answer: ' + String(typeof answer.value === 'string' ? answer.value : JSON.stringify(answer.value)).slice(0, 120), upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 9 })
          // 答案本身就是节点产出：此前只置 complete/finalModel，resultValue 仍是旧失败产出、attemptId 无引用——
          // 下游聚合/页面/A 验收都只能看到旧值（直接交付被"完成"掩盖）。
          const fixPatch = { status: 'complete', finalModel: fix.agent, fixAgent: true, resultValue: answer.value, attemptId: fixAttemptId, quality: null, qualityScore: null, artifacts: null, ...this.nodeStatusPatch('complete') }
          this.store.update('nodes', { ...node, ...fixPatch })
          this.recordAToolCall(parent, 'fix', { taskId, nodeId, action: 'answer', agent: fix.agent }, fix.agent + ' fix answer delivered')
          softAnswer = { succeeded: true, model: fix.agent, status: 'complete', cost: 0, instruction: 'fix-agent answer', nodePatch: fixPatch }
        } else {
          // 分支原因：fix-agent answer 不可用（非 JSON/未过 schema）→ 不直接交付，改为带拒绝原因的纠偏重跑
          const rejected = answer && answer.ok === false ? `\n\n[fix-agent answer rejected] ${answer.error}。请按节点的 output_schema 重新产出合法结果。` : ''
          const fixPrompt = (fix?.action === 'retry_prompt' && fix.detail)
            ? (typeof fix.detail === 'string' ? fix.detail : JSON.stringify(fix.detail))
            : (this.buildCorrectionPrompt(node, attempt, task) + rejected)
          decision = { action: RECOVERY_ACTIONS.RETRY_PROMPT, fixPrompt, failureType: node.failureType ?? attempt.failureType ?? FAILURE_TYPES.QUALITY_FAILURE, reason: `soft correction #${softUsed + 1}${better ? ' (better model)' : ' (same model)'}`, softCorrection: true, softIndex: softUsed + 1, ...(target ? { targetModel: target.id } : {}) }
        }
      }
    } else {
      decision = decideRecovery({ node: { ...node, attemptCount }, attempt: { ...attempt, modelTier: attempt.tier, model: attempt.model, gate: attempt.gate ?? null }, snapshot: taskSnapshot, patterns, models: this.models, risk: node.risk ?? 0.5, limits: this.recoveryLimits() })
    }
    // /V3：fixAgent——升级（escalate）且开启时，先由纠偏子 Agent 给出修正指令（与主模型可不一致）；
    // retry_prompt → 引擎用修正指令重跑；answer → 直接落结果；其余保持原 escalate（A 接管）
    let executed = null
    if (softAnswer) executed = softAnswer
    // 触发面：升级（escalate）/ 质量升级（attempt_upgrade）前——纠偏若给出可执行交付则优先，避免无谓升级；其余保持原决策
    if ((decision.action === RECOVERY_ACTIONS.ESCALATE || decision.action === RECOVERY_ACTIONS.ATTEMPT_UPGRADE) && decision.softCorrection !== true && this.config.fixAgentAuto === true) {
      const fix = await this.fixSuggestion(node, attempt, task)
      if (fix?.action === 'retry_prompt' && fix.detail) {
        const fixPrompt = typeof fix.detail === 'string' ? fix.detail : JSON.stringify(fix.detail)
        executed = await this.applyRecovery({ ...decision, action: RECOVERY_ACTIONS.RETRY_PROMPT, fixPrompt }, node, attempt, task, parent)
        if (executed?.succeeded) { this.recordAToolCall(parent, 'fix', { taskId, nodeId, action: 'retry_prompt', agent: fix.agent }, fix.agent + ' fix suggestion applied') }
      } else if (fix?.action === 'answer' && fix.detail != null && (typeof fix.detail !== 'string' || fix.detail.trim().length > 0)) {
        // 先按 output_schema 校验：不合格的 answer 不得直接 complete（否则绕过结构化契约/质量门）
        const answer = this.materializeFixAnswer(fix.detail, node)
        if (answer.ok) {
          // 纠偏直接给出答案（子 Agent 交付，不经执行模型）——节点标记 complete + 审计
          const fixAttemptId = newId('att')
          this.store.append('attempts', { id: fixAttemptId, taskId, nodeId: node.id, model: fix.agent, tier: 'L3', role: 'B', stopReason: 'fix-agent', status: 'complete', usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0, gate0: { ok: true, violations: [] }, selfCheck: null, gate: null, failureType: null, reason: 'fix-agent answer: ' + String(typeof answer.value === 'string' ? answer.value : JSON.stringify(answer.value)).slice(0, 120), upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 9 })
          // 同上：直接交付的答案必须写入 resultValue，并关联本次 attempt（否则完成后仍是旧产出/无产出）
          const fixPatch = { status: 'complete', finalModel: fix.agent, fixAgent: true, resultValue: answer.value, attemptId: fixAttemptId, quality: null, qualityScore: null, artifacts: null, ...this.nodeStatusPatch('complete') }
          this.store.update('nodes', { ...node, ...fixPatch })
          this.recordAToolCall(parent, 'fix', { taskId, nodeId, action: 'answer', agent: fix.agent }, fix.agent + ' fix answer delivered')
          executed = { succeeded: true, model: fix.agent, status: 'complete', cost: 0, instruction: 'fix-agent answer', nodePatch: fixPatch }
        }
        // answer 被拒时保持 executed=null，让原 decision（escalate/attempt_upgrade）走后续执行/A 接管，绝不静默标完成
      }
    }
    // 输出 token 上限（max-tokens）硬事实：先自动拆解并实际执行子任务，不能停在“拆完即成功”；
    // 官方强制流水线 finishPipeline 的 recover→executeTree→review 仍复用（再次 executeTree 幂等）。
    if (!executed && decision.action === RECOVERY_ACTIONS.DECOMPOSE && decision.autoExecute === true) {
      executed = await this.autoSplitOverflowNode(task, node, parent)
    }
    if (!executed) {
      // 会话级上下文保持（可选，DSH continuable）：软缺陷纠偏 + 开启 + 有子代理服务 → 走 continuable；否则回退一次性 applyRecovery
      if (decision.softCorrection === true && decision.action === RECOVERY_ACTIONS.RETRY_PROMPT
        && this.config.continuableCorrection === true && this.subagents()) {
        try {
          executed = await this.runContinuableCorrection(decision, node, attempt, task, parent, node.correctionChildId ?? null)
        } catch (error) {
          // continuable 执行异常 → 回退一次性（不阻断,不丢结果）
          executed = await this.applyRecovery(decision, node, attempt, task, parent)
        }
      } else {
        executed = await this.applyRecovery(decision, node, attempt, task, parent)
      }
    }
    // autoSplit 的边界/失败分支会覆盖 decision.action 为 ESCALATE/HUMAN；后续交互、critical、学习口径用实际动作。
    const finalAction = executed?.action ?? decision.action
    // 会话级上下文保持：软纠偏完成/封顶后释放 continuable 子会话（防泄漏）；未完成保留供下一轮复用
    if (this.config.continuableCorrection === true && decision.softCorrection === true) {
      const done = (executed?.succeeded === true) || (decision.action === RECOVERY_ACTIONS.ESCALATE)
      if (done) {
        const cid = executed?.result?.correctionChildId ?? node.correctionChildId ?? null
        if (cid) {
          // 释放 continuable 子会话：优先 activation.dispose（rc.5 精确释放；服务已无 drainChildren），旧宿主回退 drainChildren；失败不阻断
          await releaseContinuable(this.subagents(), { parent, childIds: [cid] })
        }
      }
    }
    // 致命错误标记（A4）：最终未自动接管（escalate/human；fixAgent/自动恢复均未成功）→
    // 该节点全部失败 attempts 批量回标 critical——"无自动恢复手段的失败"（致命错误率 KPI 依据）；
    // 幂等（已标记不重复）；恢复成功（fix/retry/switch 生效）不标记
    if (executed?.succeeded !== true && (finalAction === RECOVERY_ACTIONS.ESCALATE || finalAction === RECOVERY_ACTIONS.HUMAN)) {
      const failedAtts = this.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === nodeId && a.status === 'failed' && a.critical !== true)
      for (const a of failedAtts) this.store.update('attempts', { ...a, critical: true })
      // 人工介入：自动恢复已用尽（人工审核 / 需 A 深挖）——**必须有人决定下一步**。
      // 此前只把节点置 human_review（或返回 escalate 指令）：A 直接调 recover 时能看到，但看门狗/后台
      // 自动恢复路径下没有任何人被告知，节点就静静躺在那儿（本次修复点）。
      const ixKind = finalAction === RECOVERY_ACTIONS.HUMAN ? INTERACTION_KINDS.HUMAN_REVIEW : INTERACTION_KINDS.ESCALATION
      this.requireInteraction(ixKind, {
        taskId, nodeId, probeId: node.probe ?? null, probeName: this.probeOf(node.probe)?.name ?? null,
        detail: decision.reason ?? null,
        facts: { failureType: decision.failureType ?? null, attemptCount, recoveryAction: finalAction, soft: decision.softCorrection === true },
        dedupeKey: `${ixKind}|${taskId}|${nodeId}|-`
      }, { parent })
    }
    // 冻结节点被恢复请求命中：不是"要不要重跑"的问题，而是"先解除否决"——按否决确认问人
    // （与治理否决同一去重键，避免同一节点问两遍）
    if (executed?.action === RECOVERY_ACTIONS.HUMAN && String(node.status ?? '') === 'blocked_by_veto') {
      this.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, {
        taskId, nodeId, probeId: node.probe ?? null, probeName: this.probeOf(node.probe)?.name ?? null,
        detail: '节点处于治理冻结，自动恢复拒绝绕过（fail-closed）',
        dedupeKey: `veto-confirm|${taskId}|${nodeId}|-`
      }, { parent })
    }
    // 失败模式学习：本次恢复成功与否更新统计（自动重执行的 succeeded 为真实结果）
    const touched = learnFromFailure(patterns, {
      node_type: node.taskType, failure_type: decision.failureType,
      recovery_action: finalAction
    }, executed.succeeded === true)
    if (touched) this.store.update('failure_patterns', touched)
    // 更新节点/任务快照
    // 软缺陷纠偏计数与结果标记（#2 观测）：软纠偏次数/成功/封顶——供 cortex_report 聚合
    const softPatch = {}
    if (decision.softCorrection === true) {
      if (decision.action === RECOVERY_ACTIONS.RETRY_PROMPT) {
        softPatch.softDelegations = Number(node.softDelegations ?? 0) + 1
        if (executed?.succeeded === true) softPatch.softSucceeded = true
      } else if (decision.action === RECOVERY_ACTIONS.ESCALATE) {
        softPatch.softCapped = true
      }
    }
    // 以**执行后的最新节点**为底：applyRecovery 的 executeOneNode 内部已经写回 resultValue/quality/attemptId 等
    // 新结果；若继续用 recover 开头的旧 node 快照展开，最终 update 会把刚写回的成功产出覆盖回旧失败值
    //（旧实现：恢复状态变 complete 但 resultValue 仍是失败时的旧内容）。
    const latestNode = this.store.getNode(taskId, nodeId) ?? node
    // 分支：恢复执行期间可能发生新的治理否决（LLM/子代理 await 期间）——最终写回前再次复核；
    // 命中则丢弃本次执行结果、保持冻结状态（不得用旧快照把节点写回 complete/旧状态）。
    if (latestNode.status === 'blocked_by_veto' || latestNode.governance?.verdict === VERDICTS.VETO) {
      this.store.update('nodes', { ...latestNode, status: 'blocked_by_veto', failureType: null, failureReason: null, recoveryAction: RECOVERY_ACTIONS.HUMAN })
      this.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, {
        taskId, nodeId, probeId: latestNode.probe ?? null, probeName: this.probeOf(latestNode.probe)?.name ?? null,
        detail: '节点在恢复执行期间被治理冻结，自动恢复结果已丢弃（fail-closed）',
        dedupeKey: `veto-confirm|${taskId}|${nodeId}|-`
      }, { parent })
      this.recordAToolCall(parent, 'recover', { taskId, nodeId, action: 'veto-blocked' }, `recover ${nodeId} blocked by veto`)
      return {
        taskId, nodeId, action: RECOVERY_ACTIONS.HUMAN, failureType: decision.failureType ?? null, succeeded: false,
        reason: 'node blocked by veto during recovery (fail-closed)',
        instruction: `node ${nodeId} 在恢复期间被治理冻结：请先解除否决（cortex_probe action:"lift"）再恢复执行`
      }
    }
    this.store.update('nodes', { ...latestNode, ...softPatch, ...(executed.nodePatch ?? {}), recoveryAction: finalAction })
    if (executed?.succeeded === true) this.invalidateAggregateAncestors(taskId, nodeId)
    this.recordAToolCall(parent, finalAction === RECOVERY_ACTIONS.ESCALATE ? 'escalate' : 'recover', { taskId, nodeId, action: finalAction }, `recover ${nodeId}`)
    return {
      taskId, nodeId, failureType: decision.failureType, action: decision.action, ...executed,
      // 软缺陷纠偏观测：#2 循环信息（供 cortex_recover/cortex_report 展示与审计）
      soft: decision.softCorrection === true
        ? { correction: true, delegations: Number(node.softDelegations ?? 0), max: Number(this.config.maxSoftDelegations ?? 3), index: decision.softIndex ?? null }
        : null
    }
  }

  /**
   * 会话级上下文保持（DSH continuable）：用 continuable 子代理执行一次软缺陷纠偏（首建或 followup 复用会话），
   * 让子代理看到上一轮产出+纠偏；结果形状与 applyRecovery 一致，供 recover 复用。失败由调用方回退一次性。
   */
  async runContinuableCorrection(decision, node, attempt, task, parent, childId) {
    const model = decision.targetModel ? this.model(decision.targetModel) : this.model(attempt.model)
    if (!model) return { succeeded: false, reason: 'no active model for continuable correction', action: decision.action }
    const budget = this.budgetOf(task)
    const out = await executeNode({
      store: this.store,
      // 与 spawn/applyRecovery 一致：缺省 output_schema 时补 resultSchema；
      // 否则 executeNode 只有开放 schema，continuable 路径跳过默认 result+_selfcheck 契约、产出形态不一致
      node: { ...node, output_schema: node.output_schema ?? resultSchema(task.profile?.expected_output_tokens ?? 2000) },
      model, parent,
      signal: this.pipelineAbortSignal(),
      ctx: this.ctx, subagents: null,
      promptVersion: this.config.promptVersion,
      knowledgeVersion: this.config.knowledgeVersion,
      costScale: peakScaleOf(undefined, this.config?.peakPricing),
      skipCache: true,
      promptInject: decision.fixPrompt ?? null,
      continuableCorrection: true,
      continuableChildId: childId ?? null,
      continuableTimeoutMs: this.config.continuableTimeoutMs,
      agentPreset: this.config.executorAgentPreset ?? null
    })
    const succeeded = out?.status === 'complete'
    const usedContinuable = !!out?.correctionChildId
    // 补记真实执行账：本函数此前直接调 executeNode，绕过 executeOneNode 的 attempts/usage/预算/画像回写——
    // continuable 纠偏的成本与 token 不进唯一账本、预算不扣、恢复历史里也看不到这次重执行（只有返回值带 cost）。
    // 同口径补齐；节点产出/质量/attempt 引用同步写进 nodePatch，避免“纠偏成功但节点仍是旧产出”。
    let attemptId = null
    let quality = null
    const failureType = out ? this.classifyFailure(out, null) : null
    if (out) {
      attemptId = newId('att')
      quality = out.status === 'complete' && out.selfCheck ? selfCheckQuality(out.selfCheck) : null
      // 画像只回写真实执行（缓存回放/预检拦截不是模型表现——与 executeOneNode 同口径）
      if (out.fromCache !== true && out.precheck !== true) this.recordExecFeedback(model.id, node, out)
      this.store.append('attempts', {
        id: attemptId, taskId: task.id, nodeId: node.id,
        model: model.id, tier: model.tier, role: roleOfTier(model.tier),
        stopReason: out.stopReason, status: out.status,
        usage: out.usage, cost: out.cost, latencyMs: out.latencyMs,
        gate0: out.gate0, selfCheck: out.selfCheck, gate: null,
        artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : null,
        fromCache: out.fromCache === true, cacheLevel: out.cacheLevel ?? null,
        promptTemplate: decision.fixPrompt ? 'recovery-fix' : null,
        failureType, reason: out.diagnostic ?? null,
        upgrade: true, fallback: out.fallbackUsed === true, critical: false,
        precheck: out.precheck === true, multi: false, repeat: false, voteIndex: 0,
        kind: 'continuable-correction'
      })
      this.store.append('usage', {
        taskId: task.id, nodeId: node.id, role: roleOfTier(model.tier), kind: 'continuable-correction',
        model: model.id, tier: model.tier, tokens: out.usage, cost: out.cost, estimated: false, at: new Date().toISOString()
      })
      if (budget) {
        this._budgetSpend(task.id, budget, out.status === 'complete' ? 'exec' : 'emergency', out.cost)
        try {
          const latestTask = this.store.get('tasks', task.id) ?? task
          this.store.update('tasks', { ...latestTask, budget: serializedBudget(budget), degraded: isDegraded(budget) })
        } catch (error) {
          // 预算落库失败不阻断纠偏结果（结果与账本行已经写入）
          this.log.warn(`cortex: continuable 纠偏预算落库异常: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    const outStatus = out?.status ?? 'failed'
    const nodePatch = {
      status: outStatus,
      finalModel: model.id,
      recoveryAction: decision.action,
      ...(out ? {
        resultValue: out.value ?? null,
        quality,
        qualityScore: quality ? asQualityScore(quality) : null,
        attemptId,
        artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : (node.artifacts ?? null)
      } : {}),
      // 同上：continuable 纠偏成功须清除旧失败标记（否则 line 4143 把旧 node 的失败元数据写回）
      ...this.nodeStatusPatch(outStatus, { failureType: failureType ?? undefined, failureReason: out?.diagnostic ?? null }),
      // 保留/清除 continuable 子会话 id：仅在确用 continuable 时保留（一次性回退则清空旧值防复用失效会话）
      correctionChildId: usedContinuable ? (out.correctionChildId ?? null) : null
    }
    return {
      succeeded, model: model.id, status: out?.status ?? 'failed', cost: out?.cost ?? 0,
      usage: out?.usage ?? null, result: out ?? null,
      usedContinuable,
      instruction: succeeded
        ? `continuable correction succeeded on ${node.id} with ${model.id}`
        : `continuable correction failed on ${node.id} — rerun recovery/fallback`,
      nodePatch
    }
  }

  /**
   * 只做 max-tokens 拆解（不执行）：成功返回 { ok:true, plan, childIds }；
   * 已有 active 子节点/被冻结/规划失败返回 { ok:false, ... }。executeTree 的自动递归只调它，
   * 避免 executeTree 内再调 autoSplitOverflowNode 的 executeTree 形成嵌套重入。
   */
  async splitOverflowIntoSubtasks(task, node, parent) {
    const taskId = task.id
    const latest = this.store.getNode(taskId, node.id) ?? node
    if (latest.status === 'blocked_by_veto' || latest.governance?.verdict === VERDICTS.VETO) {
      return { ok: false, skipped: 'veto', status: 'blocked_by_veto', instruction: `node ${node.id} blocked by veto (fail-closed)` }
    }
    const existing = this.store.children(taskId, node.id).filter((c) => c.status !== 'replaced')
    if (existing.length > 0) {
      // 已有 active 子节点：不再重复规划（可能是上次已拆但未执行完）；不冒领成功，交回可见状态。
      return { ok: false, skipped: 'existing-children', status: latest.status ?? 'failed', childIds: existing.map((c) => c.id), instruction: `node ${node.id} already has subtasks; not splitting again` }
    }
    // 分支：规划前先做确定性边界预检——旧实现只在 decompose 内 throw，已先花一笔 planner 调用；
    // 这里按运行时 config（与 decompose 一致）拒绝，交回 recover 走 ESCALATE/HUMAN。
    const maxDepth = Number(this.config?.maxDepth)
    if (Number.isFinite(maxDepth) && Number(latest.depth ?? 0) + 1 > maxDepth) {
      return { ok: false, skipped: 'max-depth', status: latest.status ?? 'failed', instruction: `node ${node.id} at maxDepth (${maxDepth}) — cannot split further` }
    }
    const maxTotalNodes = Number(this.config?.maxTotalNodes)
    const activeNodes = this.store.taskNodes(taskId).filter((n) => n.status !== 'replaced').length
    if (Number.isFinite(maxTotalNodes) && activeNodes + 2 > maxTotalNodes) {
      return { ok: false, skipped: 'maxTotalNodes', status: latest.status ?? 'failed', instruction: `node ${node.id} cannot split: maxTotalNodes (${maxTotalNodes}) reached` }
    }
    const maxChildren = Number(this.config?.maxChildrenPerNode)
    if (Number.isFinite(maxChildren) && maxChildren < 2) {
      return { ok: false, skipped: 'maxChildrenPerNode', status: latest.status ?? 'failed', instruction: `node ${node.id} cannot split into 2+ children: maxChildrenPerNode=${maxChildren}` }
    }
    try {
      const plan = await this.decompose({ task_id: taskId, parent_id: node.id, auto: true, cause: 'max-tokens', parent }, parent)
      const childIds = Array.isArray(plan?.created) ? plan.created.map((c) => c.id) : []
      return { ok: true, plan, childIds }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const cur = this.store.getNode(taskId, node.id) ?? latest
      this.store.update('nodes', { ...cur, status: cur.status === 'complete' ? 'complete' : 'failed', failureType: FAILURE_TYPES.CONTEXT_FAILURE, failureReason: `auto-split failed: ${msg}`, autoSplitError: msg })
      return { ok: false, error: msg, status: cur.status === 'complete' ? 'complete' : 'failed', instruction: `output token limit auto-split failed on ${node.id}: ${msg} — manual replan or escalate required` }
    }
  }

  /**
   * 输出 token 上限自动拆解：planAgent 生成更细子任务 → executeTree 执行子任务并聚合父节点。
   * 与旧 applyRecovery DECOMPOSE 不同：不预写 replaced（那会把 decompose 设置的 planning 容器
   * 覆盖回终态并阻断 aggregateNode），失败时保留 failed 与真实原因，绝不假装成功。
   */
  async autoSplitOverflowNode(task, node, parent) {
    const taskId = task.id
    const latest = this.store.getNode(taskId, node.id) ?? node
    const split = await this.splitOverflowIntoSubtasks(task, node, parent)
    if (!split.ok) {
      if (split.skipped === 'veto') return { succeeded: false, action: RECOVERY_ACTIONS.HUMAN, status: 'blocked_by_veto', instruction: split.instruction }
      // 分支：边界/规划失败不能仍返回 decompose——recover 只对 ESCALATE/HUMAN 标 critical 并建交互；
      // existing-children 是已拆过的可恢复状态，保持 decompose 交下一步执行，其余升级人工/强模型。
      const blocked = split.skipped !== 'existing-children'
      if (blocked) {
        const cur = this.store.getNode(taskId, node.id) ?? latest
        this.store.update('nodes', { ...cur, autoSplitError: split.error ?? split.skipped ?? 'split-failed', failureReason: split.instruction ?? cur.failureReason ?? null })
      }
      return {
        succeeded: false, action: blocked ? RECOVERY_ACTIONS.ESCALATE : RECOVERY_ACTIONS.DECOMPOSE, status: split.status ?? latest.status ?? 'failed', nodePatch: {},
        instruction: split.instruction,
        autoSplit: {
          cause: 'max-tokens', planner: null, childIds: split.childIds ?? [], parentStatus: split.status ?? latest.status ?? 'failed',
          executed: false, ...(split.skipped ? { skipped: split.skipped } : {}), ...(split.error ? { error: split.error } : {})
        }
      }
    }
    const { plan, childIds } = split
    let tree = null
    try {
      tree = await this.executeTree(taskId, parent, { parent })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const cur = this.store.getNode(taskId, node.id) ?? latest
      this.store.update('nodes', { ...cur, failureType: FAILURE_TYPES.CONTEXT_FAILURE, failureReason: `auto-split execution failed: ${msg}`, autoSplitError: msg })
      return {
        succeeded: false, action: RECOVERY_ACTIONS.ESCALATE, status: cur.status ?? 'failed', nodePatch: {},
        instruction: `output token limit split children execution failed on ${node.id}: ${msg}`,
        autoSplit: { cause: 'max-tokens', planner: plan?.planner ?? null, childIds, parentStatus: cur.status ?? 'failed', executed: false, error: msg }
      }
    }
    const after = this.store.getNode(taskId, node.id) ?? latest
    // 只有新叶子全部完成/接受且父聚合节点已完成才算成功；部分失败不得借 aggregateNode 的兜底汇总冒充成功。
    const prefix = String(node.id) + '.'
    const leaves = this.store.taskNodes(taskId).filter((n) => (n.type === 'executor' || n.type === 'compute') && String(n.path ?? n.id ?? '').startsWith(prefix))
    const failedChildIds = leaves.filter((n) => !['complete', 'accepted', 'replaced'].includes(n.status)).map((n) => n.id)
    const ok = ['complete', 'accepted'].includes(after.status) && failedChildIds.length === 0
    return {
      succeeded: ok,
      action: RECOVERY_ACTIONS.DECOMPOSE,
      status: after.status ?? 'failed',
      nodePatch: {},
      instruction: ok
        ? `auto-split ${node.id} executed ${childIds.length} subtasks and aggregated`
        : `auto-split ${node.id} executed but not all subtasks succeeded (${failedChildIds.join(', ') || after.status || 'unknown'})`,
      autoSplit: {
        cause: 'max-tokens', planner: plan?.planner ?? null, childIds,
        parentStatus: after.status ?? 'failed', executed: true, failedChildIds,
        resultCount: Array.isArray(tree?.results) ? tree.results.length : 0
      }
    }
  }

  /** 恢复动作执行：retry/switch/upgrade 在引擎内自动重跑节点。 */
  async applyRecovery(decision, node, attempt, task, parent) {
    const autoActions = new Set([RECOVERY_ACTIONS.RETRY, RECOVERY_ACTIONS.RETRY_PROMPT, RECOVERY_ACTIONS.SWITCH, RECOVERY_ACTIONS.ATTEMPT_UPGRADE])
    // 治理冻结节点**不可被自动恢复绕过**（部门模式 fail-closed）：否决必须由人/主模型显式解除，
    // 自动重试/换模型/升级都会把"被冻结"变成"悄悄继续"——直接返回人工指令，不发起任何执行
    if (node.status === 'blocked_by_veto' || node.governance?.verdict === VERDICTS.VETO) {
      return {
        succeeded: null,
        action: RECOVERY_ACTIONS.HUMAN,
        instruction: `node ${node.id} 处于治理冻结（blocked_by_veto）：请先解除否决（cortex_probe action:"lift"）再恢复执行`,
        nodePatch: { status: 'blocked_by_veto', failureType: null, failureReason: null }
      }
    }
    if (autoActions.has(decision.action)) {
      const targetModel = this.resolveRecoveryModel(decision, attempt)
      if (!targetModel) {
        return { succeeded: false, reason: 'no active recovery model available', action: decision.action }
      }
      // 引擎内重执行（模型变更 + 记账 + 节点状态更新）
      const budget = this.budgetOf(task)
      const result = await this.executeOneNode(
        task, { ...node, output_schema: node.output_schema ?? resultSchema(task.profile?.expected_output_tokens ?? 2000) },
        { chosen: targetModel.id, provider: targetModel.provider, tier: targetModel.tier, mode: this.config.routingMode, degraded: isDegraded(budget) },
        [], { multi_vote: 1, evaluate: 'none', signal: undefined, max_parallel: 1, skipCache: true }, // 恢复重执行不读缓存（真实请求）
        budget, parent, 1, this.config.routingMode, false,
        // 恢复重跑 replay 注入（A3/A4）：RETRY_PROMPT 时透传 fixAgent 修正指令（此前被丢弃——纠偏形同虚设）；
        // upgrade:true = 自动恢复重执行（升级率 KPI 的第一手标记来源）
        { promptInject: decision.action === RECOVERY_ACTIONS.RETRY_PROMPT ? (decision.fixPrompt ?? null) : null, upgrade: true }
      )
      this.store.update('tasks', { ...task, budget: serializedBudget(budget), degraded: isDegraded(budget) })
      const succeeded = result?.status === 'complete'
      const nodePatch = {
        status: result?.status ?? 'failed', finalModel: targetModel.id, recoveryAction: decision.action,
        // 恢复重执行成功 → **清除**上一轮失败标记：line 4143 的 store.update 以展开的旧 node 为底，
        // 不覆盖则 failureType/failureReason 被原样写回（实机：MODEL_FAILURE 恢复成功仍是"complete + MODEL_FAILURE"）
        ...this.nodeStatusPatch(result?.status ?? 'failed', { failureReason: result?.reason ?? null }),
        // RETRY_PROMPT 纠偏成功留痕（trace/CLI 可审计"纠偏已生效"）
        ...(succeeded && decision.action === RECOVERY_ACTIONS.RETRY_PROMPT ? { fixApplied: true } : {})
      }
      return {
        succeeded,
        model: targetModel.id,
        status: result?.status ?? 'failed',
        cost: result?.cost ?? 0,
        usage: result?.usage ?? null,
        result: result ?? null,
        instruction: succeeded
          ? `recovery succeeded on ${node.id} with ${targetModel.id}`
          : `recovery attempt failed on ${node.id} with ${targetModel.id} — rerun cortex_recover`,
        nodePatch
      }
    }
    switch (decision.action) {
      case RECOVERY_ACTIONS.DECOMPOSE:
        // 恢复拆解自动化——由 planAgent（最强模型）生成更细子节点；免 A（强制编排无监督者）。
        // 分支：规划成功前不写 replaced——decompose 成功会把父转 planning/decomposed 容器；
        // 旧实现先写 replaced 后规划失败不回滚 → 0 子节点的 replaced 被 finalize 当通过（任务假成功）。
        try {
          const plan = await this.decompose({ task_id: task.id, parent_id: node.id, auto: true, parent: parent ?? undefined }, parent)
          const after = this.store.getNode(task.id, node.id) ?? node
          return { succeeded: true, status: after.status ?? 'decomposed', cost: 0, instruction: `auto-decomposed ${node.id} into finer subtasks`, nodePatch: {}, planner: plan?.planner ?? null, childIds: Array.isArray(plan?.created) ? plan.created.map((c) => c.id) : [] }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          const cur = this.store.getNode(task.id, node.id) ?? node
          const kids = this.store.children(task.id, node.id).filter((c) => c.status !== 'replaced')
          // 规划失败：若尚未成功写子节点，确保原节点保持失败状态（不被遗留成 replaced/planning 假成功）。
          if (kids.length === 0 && cur.status !== 'failed') {
            this.store.update('nodes', { ...cur, status: 'failed', failureType: cur.failureType ?? FAILURE_TYPES.UNKNOWN_FAILURE, failureReason: cur.failureReason ?? `decompose recovery failed: ${msg}` })
          }
          return { succeeded: null, instruction: `A: decompose ${node.id} further (depth ${node.depth}, target granularity): ${msg}` }
        }
      case RECOVERY_ACTIONS.ESCALATE:
        return { succeeded: null, instruction: `A: deep-dive ${node.id} — root-cause analysis then replan or fix` }
      case RECOVERY_ACTIONS.HUMAN:
        this.store.update('nodes', { ...node, status: 'human_review' })
        return { succeeded: null, nodePatch: { status: 'human_review' }, instruction: `flagged for human review: ${node.id}` }
      default:
        return { succeeded: null, instruction: 'no-op' }
    }
  }

  /** 恢复目标模型：switch → 同级候选；upgrade → 目标 tier；retry → 原模型。 */
  resolveRecoveryModel(decision, attempt) {
    // 软纠偏显式指定“更优模型”（decision.targetModel）：优先采用（active 校验通过才用）
    if (decision.targetModel) {
      const tm = this.model(decision.targetModel)
      if (tm && tm.status === 'active') return tm
    }
    if (decision.action === RECOVERY_ACTIONS.RETRY || decision.action === RECOVERY_ACTIONS.RETRY_PROMPT) {
      return this.model(attempt.model)
    }
    if (decision.action === RECOVERY_ACTIONS.SWITCH) {
      const candidates = decision.candidateModels ?? this.models.filter((m) => m.id !== attempt.model && m.status === 'active').map((m) => m.id)
      for (const id of candidates) {
        const m = this.model(id)
        if (m && m.tier === attempt.tier) return m
      }
      return candidates.length > 0 ? this.model(candidates[0]) : null
    }
    if (decision.action === RECOVERY_ACTIONS.ATTEMPT_UPGRADE) {
      // 分支：缺 targetTier 时不得回退到“任意 L3”——L3 调用本身就是原模型（原地升级浪费 S 档/预算），
      // 也违背默认树 L3 不再升级不变量；只允许精确 targetTier，或严格高于当前 tier 的 active 模型。
      if (!decision.targetTier) return null
      const target = this.models.find((m) => m.tier === decision.targetTier && m.status === 'active')
      if (target) return target
      const rank = { L0: 0, L1: 1, L2: 2, L3: 3 }
      const curRank = rank[attempt?.tier ?? 'L1'] ?? 1
      return this.models.find((m) => m.status === 'active' && (rank[m.tier] ?? 0) > curRank) ?? null
    }
    return null
  }

  // ─────────────────────── 软缺陷纠偏（#2）：子代理有能力但结果不足的分流与 3 次循环 ───────────────────────

  /**
   * 判定委派后的缺陷类别（用于分流恢复路径）：
   *   SOFT —— 子代理有能力完成任务、但结果不足（质量/完整性/可修正格式/指令缺陷）→ 走 3 次纠偏循环；
   *   HARD —— 子代理无能力/异常（拒绝/超限/瞬时/工具/输入/上下文/拆分/不可用）→ 走既有类型恢复；
   *   NONE —— 无失败（可正常走后续评审/验收）。
   */
  deficiencyClass(node, attempt) {
    // 分支：本轮 attempt 的分类优先于 node 旧快照（例如多次重试后上一次的 QUALITY 不能盖住本次 max-tokens），
    // 否则 deficiencyClass 会把 CONTEXT_FAILURE 误判 SOFT 而绕过 decideRecovery 的自动拆解。
    const ft = attempt?.failureType ?? node?.failureType ?? null
    if (ft === FAILURE_TYPES.QUALITY_FAILURE || ft === FAILURE_TYPES.PROMPT_FAILURE) return 'SOFT'
    if (ft && ft !== FAILURE_TYPES.NONE) return 'HARD'
    // 完成但被门控拒（质量/格式）且无显式分类 → 保守判软缺陷（可纠偏修正）；其余异常/错误终止归 HARD
    if (attempt?.stopReason === 'completed' && node?.status === 'failed') return 'SOFT'
    return 'NONE'
  }

  /** 节点软缺陷纠偏已委派的次数。 */
  softDelegationsOf(node) {
    return Number(node?.softDelegations ?? 0)
  }

  /**
   * 选“更优模型”：≥当前 tier、active、能力覆盖、更高质量/成功率优先（同级高分 → 更高 tier）。
   * 用于软纠偏第 2 次起的动态换模型（“未达标则切换更优模型”）。
   */
  selectBetterModel(node, currentId) {
    const tierRank = { L0: 0, L1: 1, L2: 2, L3: 3 }
    const cur = this.model(currentId)
    const curRank = tierRank[cur?.tier ?? 'L1'] ?? 1
    const caps = Array.isArray(node?.capabilities) ? node.capabilities : []
    const cands = this.models
      .filter((m) => m.status === 'active' && m.id !== currentId && (tierRank[m.tier] ?? 0) >= curRank)
      .filter((m) => caps.length === 0 || (m.capabilities ?? []).some((c) => caps.includes(c)))
    cands.sort((a, b) => ((tierRank[b.tier] ?? 0) - (tierRank[a.tier] ?? 0))
      || ((b.successRate ?? 0) - (a.successRate ?? 0))
      || ((b.defaultQuality ?? 0) - (a.defaultQuality ?? 0)))
    return cands[0] ?? null
  }

  /** 生成软缺陷纠偏意见（promptInject 用）：写明目标、缺陷、缺项，要求修正后严格按 schema 输出。 */
  buildCorrectionPrompt(node, attempt, task) {
    const reason = String(attempt?.reason ?? attempt?.diagnostic ?? '').slice(0, 300) || 'quality below target'
    const missing = Array.isArray(attempt?.selfCheck?.missing) ? attempt.selfCheck.missing : []
    // 上一轮实际产出（截断）与自检置信度：会话级上下文保持的同步等效（让模型对照自己上次结果纠错）
    let prevResult = null
    try {
      const v = node?.resultValue
      if (v !== undefined && v !== null) prevResult = typeof v === 'string' ? v.slice(0, 600) : JSON.stringify(v).slice(0, 600)
    } catch { prevResult = null }
    const conf = attempt?.selfCheck?.confidence
    return [
      'SUPERVISOR CORRECTION (soft-deficiency): your previous output was insufficient; fix it and return a corrected, complete JSON object matching the declared schema exactly.',
      'Task goal: ' + String(task?.goal ?? node?.goal ?? ''),
      'Node goal: ' + String(node?.goal ?? ''),
      'Deficiency: ' + reason,
      ...(missing.length > 0 ? ['Missing items: ' + missing.join(', ')] : []),
      ...(prevResult ? ['Your previous output (fix against this): ' + prevResult] : []),
      ...(typeof conf === 'number' ? ['Previous self-confidence: ' + String(conf)] : []),
      'Re-examine the requirements, correct the gaps, and do not reproduce the same deficiency.'
    ].join('\n')
  }

  /** 失败原因分类（attempt 记录；gate 参数区分 gate0/gate2 质量失败）。 */
  classifyFailure(out, gate = null) {
    if (out.status === 'complete') return null
    // 媒体不支持：输入能力不足 → INPUT_FAILURE（恢复决策树按输入问题处理）
    if (/media unsupported|mediaPolicy=reject/i.test(out.diagnostic ?? '')) return FAILURE_TYPES.INPUT_FAILURE
    // 模型无图像等输入模态（selfCheck 诚实声明，如 Qwythos 接图）→ MODEL_FAILURE
    // （恢复引擎据此切换到视觉候选，而非误判 UNKNOWN 走拆解）
    const scSig = [...(out.selfCheck?.missing ?? []), out.selfCheck?.evidence ?? '', out.diagnostic ?? ''].join(' ')
    if (/不支持图像|无视觉|image-capable|image capability|lacks image|no vision|does not accept image/i.test(scSig)) return FAILURE_TYPES.MODEL_FAILURE
    if (out.stopReason === 'max-tokens') return FAILURE_TYPES.CONTEXT_FAILURE
    if (out.stopReason === 'refusal') return FAILURE_TYPES.MODEL_FAILURE
    // 瞬时故障优先于门控/错误分支：超时/限流/5xx/连接类诊断 → TRANSIENT（同模型重试即可）。
    // 两点原因：① 此前 `stopReason==='error'` 无条件判 MODEL_FAILURE，瞬时网络抖动被当作"能力不足"，
    // 恢复链据此拆细/换模型（实机：一次超时把节点拆成子任务，白花钱且更慢）；
    // ② 基础设施异常（抛错）的 gate0 是**空 violations 的 not-ok**（catch 路径占位），
    // 不能按"质量不达标"处理——否则同样落到 QUALITY_FAILURE。与引擎侧 recovery.classifyFailure
    // 的口径一致（那里也是 transient 优先）。
    if (out.diagnostic && /timeout|abort|5\d\d|overload|rate.?limit|429|connexion|connection|reset|retry/i.test(out.diagnostic)) return FAILURE_TYPES.TRANSIENT
    if (gate === 'gate2' || out.gate0?.ok === false) return FAILURE_TYPES.QUALITY_FAILURE
    if (out.stopReason === 'error') return FAILURE_TYPES.MODEL_FAILURE
    return FAILURE_TYPES.UNKNOWN_FAILURE
  }

  /**
   * cortex_policy：策略沉淀 —— 由成功任务导出/更新策略。
   */

  /**
   * 模板（策略）表现回环（V8.0 §10.2）：任务到达终态时回写所匹配模板的指标——
   * 样本任务数/成功/失败/累计成本/平均质量 + **连续失败 streak**（≥ config.policyDegradeAfterFailures → 模板 degraded，
   * 匹配自动跳过；显式 re-enable 恢复活性；重新沉淀（settlePolicy）生成新版本并恢复 active——版本演进即灰度恢复）。
   * 幂等：每任务仅记一次（task.metricsRecordedAt）；非终态/未命中模板 → 跳过。
   */
  policyMetricsOf(task) {
    if (!task) return null
    if (task.metricsRecordedAt) return null // 幂等（重复 review/巡检不重复计数）
    if (!['succeeded', 'failed'].includes(task.status)) return null
    const policyId = task.strategy_policy_id
    if (!policyId) return null
    // 按匹配版本定位（同 id 多版本灰度——回写目标版本而非最新；缺版本回退最新）
    const versionNo = task.strategy_policy_version ?? null
    const policy = versionNo !== null
      ? this.store.query('policies', (p) => String(p.id) === String(policyId) && (p.version ?? 0) === versionNo).at(-1)
      : this.store.get('policies', policyId)
    if (!policy) return null
    const usage = this.store.query('usage', (u) => u.taskId === task.id)
    const cost = usage.reduce((s, u) => s + (u.cost ?? 0), 0)
    const success = task.status === 'succeeded'
    const m = {
      ...(policy.metrics ?? { samples: 0, successes: 0, failures: 0, totalCost: 0, qualitySum: 0, avgQuality: null, degradedStreak: 0, lastAt: null })
    }
    m.samples += 1
    m.totalCost = Math.round((m.totalCost + cost) * 1e6) / 1e6
    if (success) { m.successes += 1; m.degradedStreak = 0 } else { m.failures += 1; m.degradedStreak += 1 }
    if (typeof task.quality === 'number') m.qualitySum = Math.round((m.qualitySum + task.quality) * 1e6) / 1e6
    m.avgQuality = m.samples > 0 ? Math.round((m.qualitySum / m.samples) * 1e4) / 1e4 : null
    m.lastAt = new Date().toISOString()
    const degradeAfter = Number(this.config.policyDegradeAfterFailures ?? 2)
    const degraded = degradeAfter > 0 && m.degradedStreak >= degradeAfter && policy.status === 'active'
    this.store.update('policies', {
      ...policy,
      metrics: m,
      ...(degraded ? { status: 'degraded', degradedAt: new Date().toISOString(), degradeReason: `连续 ${m.degradedStreak} 次失败（阈值 ${degradeAfter}）——匹配已停用，可重新启用或重新沉淀新版本` } : {})
    })
    this.store.update('tasks', { ...task, metricsRecordedAt: new Date().toISOString() })
    return { policyId, degraded }
  }

  settlePolicy(args) {
    const taskId = args.task_id
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    // 终态预算回收：任务结算=预算定案——各池未用余额按 keepRatio 划回共享池（幂等）
    if (['succeeded', 'failed'].includes(task.status)) this.reclaimBudget(task)
    const nodes = this.store.taskNodes(taskId)
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    // 路由学习链③：决策-结果样本落库（剔除 degraded/缓存命中；默认仅记录，供 suggest/apply 建议）
    if (this.config.routingLearn !== false) this.recordRoutingSamples(task, nodes, attempts)
    // 分支：只有成功任务才可沉淀可复用的 active 策略——失败任务旧实现也写成 confidence=1/active，
    // 并因 metrics.samples=0 在 templateScoreOf 回退 confidence 后成为最高匹配策略（失败经验反被复用）。
    if (task.status !== 'succeeded') {
      return { policyId: null, version: null, sampleSize: 0, confidence: 0, skipped: true, reason: `task status ${task.status}: only succeeded tasks can settle an active policy` }
    }
    const fingerprint = buildFingerprint(task.fingerprint ?? task.profile)
    // compute 节点（确定性引擎）计入成功模式（统计类任务可沉淀可复用策略）；
    // 验收通过后节点状态为 accepted，必须与 complete 同口径，否则真实流水线沉淀出的策略为空模板。
    const isDone = (n) => n.status === 'complete' || n.status === 'accepted'
    const patternPolicy = nodes.filter((n) => (n.type === 'executor' || n.type === 'compute') && isDone(n))
    const nodePolicies = patternPolicy.map((n) => ({
      node_type: n.taskType, capability: n.capabilities ?? [],
      quality_target: n.quality_requirement, model_used: n.finalModel ?? null,
      gate: 'gate0'
    }))
    // 同名指纹策略合并：样本量 +1，置信度 = 成功率
    const samples = attempts.length
    const leafNodesForPolicy = nodes.filter((n) => n.type === 'executor' || n.type === 'compute')
    const successRate = samples > 0 ? leafNodesForPolicy.filter(isDone).length / Math.max(1, leafNodesForPolicy.length) : 0
    // 模板指标（§10.2 表现回环）——新版本指标从零重建（重新沉淀 = 版本演进并恢复 active）
    const metrics = { samples: 0, successes: 0, failures: 0, totalCost: 0, qualitySum: 0, avgQuality: null, degradedStreak: 0, lastAt: null }
    // 分解模式 = **可复用模板**（不只"形状"）：goal / 输出契约 / compute 规格 / 依赖一并沉淀。
    // 此前只存 {id, task_type, depth} → 跳层建议的 children 只能给出类型名占位
    // （实机："structured_extraction（步骤 1）"），"可直接复用"名不副实（喂回 decompose 等于空目标）。
    const decompositionPattern = nodes.map((n) => ({
      id: n.id, task_type: n.taskType, depth: n.depth, parent_id: n.parentId ?? null,
      goal: String(n.goal ?? '').slice(0, 300),
      ...(n.output_schema ? { output_schema: n.output_schema } : {}),
      ...(n.compute_spec ? { compute_spec: n.compute_spec } : {}),
      ...(Array.isArray(n.depends_on) && n.depends_on.length > 0 ? { depends_on: n.depends_on } : {})
    }))
    const existing = this.store.query('policies', (p) => JSON.stringify(p.fingerprint) === JSON.stringify(fingerprint.features)).at(-1)
    // 幂等：同指纹 + 同分解模式的最新策略**且没有新指标积累** → 跳过沉淀
    // （此前每次调用必 version+1——同一任务 finish 多次调用/恢复环复评无限追加版本；
    //  但 policyMetricsOf 回写指标后（metrics.lastAt 存在）的再次沉淀是**正当版本演进**
    //  ——旧版快照进入 prev，保持灰度对比；replan 分解模式变化同样允许重新沉淀）
    if (existing
      && JSON.stringify(existing.decomposition_pattern ?? null) === JSON.stringify(decompositionPattern)
      && !existing.metrics?.lastAt) {
      return { policyId: existing.id, version: existing.version, sampleSize: existing.sample_size, confidence: existing.confidence, prev: null, skipped: true }
    }
    const record = {
      id: existing?.id ?? newId('pol'),
      version: (existing?.version ?? 0) + 1,
      fingerprint: fingerprint.features,
      // 注意：不持久化 vector（含 Set，JSON 序列化会损坏为 {} → 重启后匹配报"object is not iterable"）；
      // 匹配时由 fingerprint.features 无损重建向量（见 matchStrategy）。
      task_type: task.profile?.task_type ?? 'unknown',
      domain: task.profile?.domain ?? 'unknown',
      recommended_depth: Math.max(0, ...nodes.map((n) => n.depth)),
      decomposition_pattern: decompositionPattern,
      node_policies: nodePolicies,
      quality_rules: { target: task.profile?.quality_requirement ?? 0.9, hard: ['format_validity', 'safety', 'groundedness'] },
      model_policy: { mode: this.config.routingMode, evaluator: this.config.evaluatorModel },
      recovery_policy: { max_retry: this.config.maxRetryPerNode, max_upgrade: this.config.maxUpgrade },
      sample_size: samples + (existing?.sample_size ?? 0),
      confidence: round4(successRate),
      metrics, // 模板指标从零初始化（新版本复用同一 id，version+1）
      status: 'active', enabled: true,
      tags: String(args.note ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    }
    this.store.append('policies', record)
    this.recordAToolCall(args.parent, 'policy', { taskId }, `policy from ${taskId}`)
    // 版本对比（迭代沉淀=灰度决策——展示旧版快照；新版指标从零累计后可用于优劣势对比）
    const prev = existing ? { version: existing.version, confidence: existing.confidence, metrics: existing.metrics ?? null, status: existing.status } : null
    return { policyId: record.id, version: record.version, sampleSize: record.sample_size, confidence: record.confidence, prev }
  }

  /** 任务 KPI 报告（A 成本优先用真实会话 usage 精化，其次估计值）。 */
  report(args, parent) {
    const stores = this.store
    if (args.task_id) {
      const task = this.store.get('tasks', args.task_id)
      if (!task) throw new Error(`task not found: ${args.task_id}`)
      const agg = this.store.taskAggregate(args.task_id)
      agg.task = task
      const directAModel = this.model('deepseek-v4-pro')
      const kpi = taskKpi(agg, { directAModel, inputTokens: task.profile?.input_tokens, rootExpectedTokens: task.profile?.expected_output_tokens })
      // A 成本单一口径：usage 明细归集（conversation 会话总账 + 工具明细按 taskId 归属）——
      // 不再用"会话事件重新精化"覆盖：精化口径按工具名前缀/创建时间窗无法区分同会话多任务，且与明细双计
      // L0 能力库统计随报表返回（积累/节省可观测）
      // 任务级 S 档配额状态（已用/上限/门控）——可验收 §8.2 的观测面
      const gate = this.sTierGate(task, null)
      // 任务级预算快照（四池实际 vs 分配 + 停止条件）与模板复用快照（复用者可见历史表现——灰度决策数据）
      const b = this.budgetOf(task)
      const budgetPools = { plan: { alloc: b.pools.plan, used: b.used.plan }, exec: { alloc: b.pools.exec, used: b.used.exec }, quality: { alloc: b.pools.quality, used: b.used.quality }, emergency: { alloc: b.pools.emergency, used: b.used.emergency } }
      const budget = { limit: b.limit, pools: budgetPools, stop: task.stop ?? null, advice: budgetAdviceOf(budgetPools, { stop1: task.stop?.code === 'STOP-1' ? 1 : 0, stop2: task.stop?.code === 'STOP-2' ? 1 : 0, stop3: task.stop?.code === 'STOP-3' ? 1 : 0, stop4: task.stop?.code === 'STOP-4' ? 1 : 0 }, task.degraded === true ? 1 : 0, Object.entries(budgetPools).filter(([, v]) => v.alloc > 0 && v.used > v.alloc).map(([k]) => k)) }
      // 快照按匹配版本解析（同 id 多版本灰度——复用者看到的是**命中版本**的历史表现）
      const tpl = task.strategy_policy_id ? ((task.strategy_policy_version ?? null) !== null
        ? this.store.query('policies', (p) => String(p.id) === String(task.strategy_policy_id) && (p.version ?? 0) === task.strategy_policy_version).at(-1)
        : this.store.get('policies', task.strategy_policy_id)) : null
      const template = tpl ? { policyId: tpl.id, version: tpl.version, status: tpl.status, confidence: tpl.confidence, metrics: tpl.metrics ?? null, similarity: task.strategy_similarity ?? null, source: task.strategy_source ?? null } : null
      // 组织维度（部门模式）：探针/治理计数与账本完整性——标准模式下 mode='standard' 且计数为 0
      const organization = this.organizationReport(args.task_id)
      // 人工介入（跨模式）：待答问题数/未送达告警——KPI 里必须看得到"卡在等人"的任务
      const interactions = this.interactionOverview(args.task_id)
      return { task: { ...kpi, l0: this.l0SummaryPayload(), sTier: { quota: this.config.sTierQuota ?? DEFAULT_S_TIER_QUOTA, gate }, budget, template, organization, interactions } }
    }
    // 蒸馏数据集统计（§4.13 学习链⑤ 可观测）；阶段三补**全局准入队列**口径（在飞/等待/利用率/等待时长）
    return { global: { ...globalKpi(stores), l0: this.l0SummaryPayload(), distill: this.distillOf(), organization: this.organizationReport(null), queue: this.queueStats(), interactions: this.interactionOverview(null) } }
  }

  /**
   * 组织维度报表（部门模式）：探针归属/治理裁决/授权分布/账本链完整性。
   * 标准模式不计算探针维度（避免无意义的全库扫描），只回报 mode 与"未启用"事实。
   */
  organizationReport(taskId = null) {
    const mode = this.organizationModeOf(taskId)
    if (mode !== 'department') return { mode, enabled: false, probes: 0, nodes: 0, vetoes: 0, reviews: 0, humanRequired: 0, authorityChanges: 0 }
    const m = this.probeMetrics(taskId)
    return {
      mode,
      enabled: true,
      probes: m.probeCount,
      activeProbes: m.activeProbeCount,
      nodes: m.totals.assigned,
      unassigned: m.totals.unassigned,
      vetoes: m.totals.vetoes,
      reviews: m.totals.reviews,
      passes: m.totals.passes,
      humanRequired: m.totals.humanRequired,
      blocked: m.totals.blocked,
      lifts: m.totals.lifts,
      authorityChanges: m.totals.authorityChanges,
      chain: m.chain
    }
  }

  /**
   * 评测用例库（页面管理 / 对话执行共享）：
   * - 默认用例集 DEFAULT_EVAL_CASES（内置各能力代表性用例，随插件分发）
   * - 用户用例集：stateDir/eval_cases.json 持久化（页面增删，对话 use_saved 复用）
   * 返回合并顺序：用户用例置前（最新覆盖），默认用例兜底；同 capability 去重留最新。
   */
  evalCasesFile() {
    return path.join(this.stateDir, 'eval_cases.json')
  }

  loadUserEvalCases() {
    try {
      const raw = fs.readFileSync(this.evalCasesFile(), 'utf8')
      const arr = JSON.parse(raw)
      return Array.isArray(arr) ? arr : []
    } catch {
      return []
    }
  }

  saveUserEvalCases(cases) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.evalCasesFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(cases, null, 2), 'utf8')
      fs.renameSync(tmp, this.evalCasesFile())
    } catch {
      /* 持久化失败不阻断（下次保存重试） */
    }
  }

  /** 评测用例全集：用户用例 + 内置默认。
   *  默认用例**始终保留**（不去重键删除——用户"条数完整"要求：添加用户用例是追加，
   *  不覆盖/删除内置默认；同能力重复用例也全量展示，不再按 capability|task_type 去重）。 */
  evalCaseSet() {
    const user = this.loadUserEvalCases()
    const merged = [...user]
    const seenUserIds = new Set(user.map((c) => c.id))
    for (const c of DEFAULT_EVAL_CASES) {
      if (c.id && seenUserIds.has(c.id)) continue // 仅用户显式同 id 覆盖（正常不会发生）
      merged.push(c)
    }
    return merged
  }

  /** 评测用例库 API：list（默认+用户合并）/ save（覆盖用户集）/ add / remove。
   *  add 无 capability（或空）时由大模型自动判断（inferCaseCapability），
   *  用户不需要预知能力归属——用例内容由 LLM 拆分识别后打分。 */
  async evalCasesApi(action, payload = {}) {
    const user = this.loadUserEvalCases()
    if (action === 'list') return { ok: true, cases: this.evalCaseSet(), userCases: user, defaultCases: DEFAULT_EVAL_CASES }
    if (action === 'add') {
      // 能力归属：显式传 → 直接用；空/未传 → LLM 自动判断（1-2 标签，失败兜底 general）
      let capability = null
      if (Array.isArray(payload.capability) && payload.capability.length > 0) capability = payload.capability.slice(0, 2)
      else if (!Array.isArray(payload.capability) && typeof payload.capability === 'string' && payload.capability.trim()) capability = [payload.capability.trim()]
      else capability = await this.inferCaseCapability(payload.input, payload.goal)
      const c = {
        id: newId('ec'), at: new Date().toISOString(),
        input: payload.input ?? '', goal: payload.goal ?? '', task_type: payload.task_type ?? capability[0] ?? 'general',
        capability, expected: payload.expected ?? null, output_schema: payload.output_schema ?? null,
        // 领域标注（可选）——评测回写领域维度画像依据
        domain: payload.domain ?? null,
        capabilityInferred: !(Array.isArray(payload.capability) && payload.capability.length > 0) && !(typeof payload.capability === 'string' && payload.capability.trim())
      }
      user.push(c)
      this.saveUserEvalCases(user)
      return { ok: true, case: c, total: user.length }
    }
    if (action === 'remove') {
      const next = user.filter((c) => c.id !== payload.id)
      this.saveUserEvalCases(next)
      return { ok: true, removed: next.length !== user.length, total: next.length }
    }
    if (action === 'save') {
      const next = Array.isArray(payload.cases) ? payload.cases.map((c) => ({ id: c.id ?? newId('ec'), at: c.at ?? new Date().toISOString(), ...c })) : []
      this.saveUserEvalCases(next)
      return { ok: true, total: next.length }
    }
    throw new Error(`unknown eval-cases action: ${action}`)
  }

  /**
   * 能力目录（**只增不改不删**）：内置 13+1 能力 + 用户自定义（细分/领域，持久化）。
   * 自定义能力供评测用例标记/矩阵筛选/对话能力管理使用；历史任务/画像引用不受影响。
   */
  customCapabilitiesFile() {
    return path.join(this.stateDir, 'custom_capabilities.json')
  }

  loadCustomCapabilities() {
    try {
      const arr = JSON.parse(fs.readFileSync(this.customCapabilitiesFile(), 'utf8'))
      return Array.isArray(arr) ? arr : []
    } catch {
      return []
    }
  }

  saveCustomCapabilities(caps) {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      const tmp = `${this.customCapabilitiesFile()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(caps, null, 2), 'utf8')
      fs.renameSync(tmp, this.customCapabilitiesFile())
    } catch { /* 持久化失败不阻断 */ }
  }

  /** 能力目录：内置 + 自定义（保序、去重）。 */
  capabilityCatalog() {
    const builtin = [...BUILTIN_CAPABILITIES]
    for (const c of this.loadCustomCapabilities()) {
      const name = String(c?.name ?? '').trim()
      if (name && !builtin.includes(name)) builtin.push(name)
    }
    return builtin
  }

  /**
   * 能力目录 API（只增）：list（内置+自定义全量）/ add（{name, description?}）。
   * 重复添加幂等（返回 existing）；不允许修改/删除（历史引用保护）。
   */
  capabilityApi(action, payload = {}) {
    if (action === 'list') {
      const user = this.loadCustomCapabilities()
      return { ok: true, builtin: [...BUILTIN_CAPABILITIES], custom: user, capabilities: this.capabilityCatalog() }
    }
    if (action === 'add') {
      const name = String(payload.name ?? '').trim()
      if (!name) throw new Error('capability name required（能力名必填）')
      if (name.length > 48) throw new Error('capability name too long（≤48 字符）')
      const user = this.loadCustomCapabilities()
      if (BUILTIN_CAPABILITIES.includes(name)) return { ok: true, existing: true, builtin: true, name, total: user.length }
      if (user.some((c) => c.name === name)) return { ok: true, existing: true, builtin: false, name, total: user.length }
      const cap = { name, description: String(payload.description ?? '').trim() || null, at: new Date().toISOString() }
      user.push(cap)
      this.saveCustomCapabilities(user)
      return { ok: true, existing: false, capability: cap, total: user.length }
    }
    throw new Error(`unknown capability action: ${action}`)
  }

  /**
   * 用例能力自动判断（用户添加用例不指定能力/与目录不符时）：
   * 大模型根据用例输入/目标从能力目录中选 1-2 个标签（可多标签），返回 ['xxx']。
   * 复用 runChatCompletion（低成本模型，缺省使用默认执行器/评估器模型；无 LLM 时回退 ['general']）。
   */
  async inferCaseCapability(input, goal) {
    try {
      // 兜底最后：评估器/最便宜 L1 优先，配置的兜底模型仅在启用时参与（与执行路径同口径）
      const model = this.activeEvaluatorModel()
        ?? this.models.find((m) => m.status === 'active' && m.tier === 'L1')
        ?? this.executorFallbackModel()
      if (!model || !this.ctx?.get?.('llm')) return ['general']
      const catalog = this.capabilityCatalog().filter((c) => c !== 'all')
      const prompt = [
        'You classify an evaluation case into capabilities. Choose 1-2 labels EXACTLY from the catalog.',
        `Catalog: ${catalog.join(', ')}`,
        `Input: ${String(input ?? '').slice(0, 500)}`,
        `Goal: ${String(goal ?? '').slice(0, 200)}`,
        'Return JSON: {"capabilities": ["<labels>"]} — labels must be from catalog; if none fits, use ["general"].'
      ].join('\n')
      const chat = await runChatCompletion(this.ctx, model, prompt, this.pipelineAbortSignal())
      if (!chat.ok || !chat.output) return ['general']
      // 分支：runChatCompletion 非 raw 成功时 chat.output 已是解析后的对象；旧实现再调 parseJsonText(object)
      // 恒返回 null → 自动能力判断永远兜底 general（页面/REST 都失效）。对象直接用，字符串才解析。
      const parsed = chat.output && typeof chat.output === 'object' ? chat.output : parseJsonText(chat.output)
      const caps = Array.isArray(parsed?.capabilities)
        ? parsed.capabilities.map((c) => String(c).trim()).filter((c) => catalog.includes(c)).slice(0, 2)
        : []
      return caps.length > 0 ? caps : ['general']
    } catch {
      return ['general'] // 判断失败兜底：通用能力（不阻塞添加）
    }
  }

  /**
   * cortex_evaluate：模型评测中心（需求文档 4.12 核心落地）。
   * 对评测用例集逐例执行（执行器子智能体），评估多维质量（Gate0 + 自检 + 评判模型），
   * 统计每模型的质量/成功率/成本/延迟，更新模型画像（profiles/defaultQuality/successRate），
   * 持久化评测记录并生成对比报告 —— 形成"评测 → 画像 → 路由 → 生产反馈 → 再评测"闭环。
   */
  async evaluate(args, parent) {
    // cases 来源：显式传入（对话自定义）＞ use_saved=true（页面保存的用户用例集）＞ 默认用例集；
    // 一律用解析后的 cases 变量（内层循环曾误用 args.cases → 默认路径崩溃，修复）
    let cases = Array.isArray(args.cases) && args.cases.length > 0 ? args.cases : null
    if (!cases && args.use_saved === true) {
      const user = this.loadUserEvalCases()
      cases = user.length > 0 ? user : null
    }
    if (!cases) cases = [...DEFAULT_EVAL_CASES]
    if (!Array.isArray(cases) || cases.length === 0) throw new Error('cases required (评测用例集)')
    const modelIds = Array.isArray(args.models) && args.models.length > 0 ? args.models : this.models.filter((m) => m.status === 'active' && m.tier !== 'L0').map((m) => m.id)
    const taskType = args.task_type ?? 'general'
    // 评测领域维度——显式 args.domain 优先；否则用例集若为单领域则继承（多领域混合不冒昧归域）
    const evalDomain = (() => {
      if (typeof args.domain === 'string' && args.domain.trim()) return args.domain.trim()
      const set = cases.map((c) => c?.domain).filter((d) => typeof d === 'string' && d.trim())
      return set.length === 1 ? set[0].trim() : null
    })()
    const origin = args.origin ?? (parent ? 'agent' : 'ui') // 页面后台（无父 Agent）→ 来源 ui
    // runId 可外部注入（页面一键评测 POST 时即分配 id：attempts 留痕/进度统计/evaluations 记录同一 id，
    // 使 /api/evaluate/status 的 done/total 按 attempts(evaluationRun=runId) 实计——2）
    const runId = typeof args.runId === 'string' && args.runId ? args.runId : newId('eval')
    const records = []
    // 用例级有限并发（性能：此前模型×用例×评判全串行，4×7×2≈56 次 LLM 调用）；
    // settlePool 按提交序归位结果（复合用例先展开 → 顺序稳定，画像/统计口径不变）
    const maxParallel = Math.max(2, Math.min(4, this.config.maxParallel ?? 4))
    for (const modelId of modelIds) {
      const model = this.model(modelId)
      if (!model) continue
      // 复合用例（一条含多个能力）：按能力标签拆分为多个子任务，各自执行+评分——
      // 能力矩阵/画像按能力独立统计（capStats/qualityByCap 每能力一行）；单能力用例保持单任务。
      // 上限 4 防爆炸；无标签默认 ['general']。
      const subtasks = []
      for (const c of cases) {
        const caps = (Array.isArray(c.capability) ? c.capability : []).filter(Boolean).slice(0, 4)
        const capList = caps.length > 0 ? [...new Set(caps)] : ['general']
        for (const cap of capList) {
          subtasks.push({
            c, cap,
            subId: capList.length > 1 ? `${c.id ?? 'case'}#${cap}` : (c.id ?? `case-${subtasks.length + 1}`)
          })
        }
      }
      const settled = await settlePool(subtasks.map((t) => () => this.evalCaseSubtask(model, t.c, t.cap, t.subId, parent, args, runId)), maxParallel)
      // 单元异常兜底失败条目（不空结果、不抛错——评测统计必须覆盖全部用例）
      const caseResults = settled.map((s, i) => s && !s.error ? s : {
        caseId: subtasks[i]?.subId ?? `case-${i + 1}`, status: 'failed',
        cost: 0, latencyMs: 0, usage: { input: 0, output: 0, cached: 0 },
        quality: null, dims: null, capability: subtasks[i]?.cap ?? 'general',
        selfConfidence: null, missing: [], error: s?.error ?? null
      })
      const completed = caseResults.filter((r) => r.status === 'complete')
      const qualityScores = completed.map((r) => r.quality?.overall).filter((v) => typeof v === 'number')
      const avgQuality = qualityScores.length > 0 ? qualityScores.reduce((s, v) => s + v, 0) / qualityScores.length : 0
      const avgCost = caseResults.reduce((s, r) => s + (r.cost ?? 0), 0)
      const avgLatency = caseResults.length > 0 ? caseResults.reduce((s, r) => s + (r.latencyMs ?? 0), 0) / caseResults.length : 0
      // 7 维平均（各维度能力评估的核心输出）
      const dimsAvg = averageDims(caseResults.map((r) => r.dims).filter(Boolean))
      // 能力差异：按 capability 分组统计成功率（能力矩阵回写）
      const capStats = capabilityStats(caseResults)
      // 各维度能力画像（需求文档 4.12：模型 × 任务类型 × 能力 × 7 维）：按 cap 分组本轮均值 → EMA 回写持久化
      const dimsByCap = {}
      for (const r of caseResults) {
        if (!r.dims) continue
        const cap = String(r.capability ?? 'general')
        ;(dimsByCap[cap] ??= []).push(r.dims)
      }
      const dimsByCapAvg = Object.fromEntries(Object.entries(dimsByCap).map(([cap, list]) => [cap, { dims: averageDims(list), samples: list.length }]))
      // 分支：评测质量必须按 capability 写（独立 eval_quality，不把静态 profiles 当实测）；
      // 本轮无成功质量的 cap 也写 null，矩阵显示无实测而不是回退旧静态基准。
      const qualityByCapValues = {}
      for (const r of caseResults) {
        const cap = String(r.capability ?? 'general')
        if (!(cap in qualityByCapValues)) qualityByCapValues[cap] = []
        if (typeof r.quality?.overall === 'number') qualityByCapValues[cap].push(r.quality.overall)
      }
      const evalQualityByCap = Object.fromEntries(Object.entries(qualityByCapValues).map(([cap, vals]) => [cap, vals.length > 0 ? round4(vals.reduce((s, v) => s + v, 0) / vals.length) : null]))
      // 闭环：评测结果回写模型画像（任务类型质量分 + 成功率 + 各维度，EMA 平滑）
      const sampleSize = caseResults.length
      const updated = this.updateModelProfile(modelId, taskType, avgQuality, completed.length / sampleSize, avgCost, avgLatency, sampleSize, evalDomain)
      this.updateModelCapProfile(modelId, taskType, capStats)
      const dimsUpdated = this.updateModelDimProfile(modelId, taskType, dimsByCapAvg)
      this.updateModelEvalQuality(modelId, evalQualityByCap)
      // 评测达标动态能力同步注册（与生产 Gate2 dimsWriteback 同钩）：评测回写后自适应能力目录即可增补
      if (dimsUpdated.updated) this._syncDynamicCapabilities(modelId)
      records.push({
        modelId, tier: model.tier, avgQuality: round4(avgQuality), successRate: round4(completed.length / caseResults.length),
        avgCost: round6(avgCost), avgLatencyMs: round4(avgLatency), dims: dimsAvg, dimsByCap: dimsByCapAvg,
        capStats, evalQualityByCap, cases: caseResults, updated, dimsUpdated
      })
    }
    // 性价比（综合价值）与 Pareto 前沿（需求 4.12：Quality×SuccessRate/Cost + 非支配解识别）
    const valueStats = valueAndPareto(records)
    this.store.append('evaluations', {
      id: runId, at: new Date().toISOString(), taskType, origin, cases: cases.length,
      pareto: valueStats.pareto,
      models: records.map((r) => ({
        modelId: r.modelId, tier: r.tier, avgQuality: r.avgQuality, successRate: r.successRate,
        avgCost: r.avgCost, avgLatencyMs: r.avgLatencyMs, valueScore: r.valueScore ?? null,
        dims: r.dims, dimsByCap: r.dimsByCap, capStats: r.capStats
      }))
    })
    // 页面/后台触发的评测（无父 Agent）不计为 A 调用：KPI 仅统计主模型驱动的工具轮次
    if (parent) this.recordAToolCall(parent, 'evaluate', {}, `evaluate ${cases.length} cases on ${records.length} models`)
    // 返回 cases 用例数——此前工具 render 读 value.cases 但返回值缺失 → 输出“undefined 用例”。
    return { runId, taskType, origin, cases: cases.length, models: records, pareto: valueStats.pareto }
  }

  /**
   * 单个评测子任务（evaluate 并行调度单元）：执行 + usage/attempt 留痕 + Gate0/1 + 7 维评判。
   * 任何异常收敛为"失败条目"（不抛错、不拖垮整批；诊断留 error 字段供页面/工具展示）。
   */
  async evalCaseSubtask(model, c, cap, subId, parent, args, runId) {
    try {
      const node = {
        id: subId, taskId: null, parentId: null,
        // 复合子任务 goal 带能力标注：judge 按能力维度评分（单能力保持原样）
        goal: (c.capability ?? []).length > 1 ? `[能力: ${cap}] ${c.goal ?? String(c.input ?? '').slice(0, 80)}` : (c.goal ?? String(c.input ?? '').slice(0, 80)),
        taskType: c.task_type ?? cap, capabilities: [cap], risk: 0.3, depth: 1,
        quality_requirement: args.quality_target ?? 0.8, output_schema: c.output_schema ?? resultSchema(2000),
        input: c.input ?? null, capabilityLabel: cap // 评分归属能力（capabilityStats/矩阵）
      }
      const out = await executeNode({
        store: this.store,
        node, model, parent, signal: args.signal ?? null,
        ctx: this.ctx, subagents: null,
        promptVersion: this.config.promptVersion,
        knowledgeVersion: this.config.knowledgeVersion,
        agentPreset: this.config.executorAgentPreset ?? null,
        costScale: peakScaleOf(undefined, this.config?.peakPricing)
      })
      // 评测执行留痕（usage/attempt）：失败原因（provider diagnostic）可审计，供模型修复决策
      this.store.append('usage', {
        taskId: null, nodeId: node.id, role: roleOfTier(model.tier), kind: 'evaluate',
        model: model.id, tier: model.tier, tokens: out.usage, cost: out.cost,
        estimated: false, at: new Date().toISOString()
      })
      this.store.append('attempts', {
        id: newId('att'), taskId: null, nodeId: node.id,
        model: model.id, tier: model.tier, role: roleOfTier(model.tier),
        stopReason: out.stopReason, status: out.status,
        usage: out.usage, cost: out.cost, latencyMs: out.latencyMs,
        gate0: out.gate0, selfCheck: out.selfCheck, gate: null,
        failureType: this.classifyFailure(out), reason: out.diagnostic ?? null,
        upgrade: false, fallback: false, critical: false, multi: false, voteIndex: 0,
        evaluationRun: runId
      })
      const selfCheck = extractSelfCheckForEval(out.value)
      const dims = out.status === 'complete'
        ? await this.judgeCase(out.value, node, c, parent, model)
        : null
      const q = dims ? scoreQuality(dims) : null
      return {
        caseId: node.id, status: out.status, cost: out.cost, latencyMs: out.latencyMs,
        usage: out.usage, quality: q ? { overall: q.overall, hardFails: q.hardFails } : null,
        // 各维度能力保留（维度矩阵展示 + 画像回写依据）
        dims: dims ?? null,
        capability: cap, // 复合用例拆分子任务归属各自能力（capabilityStats/矩阵按能力统计）
        selfConfidence: selfCheck?.confidence ?? null, missing: selfCheck?.missing ?? []
      }
    } catch (error) {
      return {
        caseId: subId, status: 'failed', cost: 0, latencyMs: 0,
        usage: { input: 0, output: 0, cached: 0 }, quality: null, dims: null,
        capability: cap, selfConfidence: null, missing: [],
        error: error instanceof Error ? error.message : String(error)
      }
    }
  }

  /** 评判：对单个执行结果做 7 维质量评分（优先单轮 chat，兜底子智能体）。 */
  async judgeCase(value, node, c, parent, executorModel) {
    // 评估器模型：仅允许 active（禁用模型如 deepseek-v4-flash 不得作为评估器调用）
    const judge = this.activeEvaluatorModel()
    const expectation = c.expected ? `Expected answer (for correctness comparison): ${JSON.stringify(c.expected)}\n` : ''
    // 校准链④ 注入（与看门狗 buildEvalPrompt 同源 helper——同一前车之鉴口径）
    const calibration = calibrationSamplesOf(this.store, {
      taskType: String(c.task_type ?? node.taskType ?? ''), capability: Array.isArray(c.capability) ? c.capability[0] ?? null : null, limit: 3
    })
    const prompt = [
      'You are a quality judge. Score the executor output on 7 dimensions (0..1 each).',
      `Task: ${node.goal ?? ''}`,
      expectation,
      `Executor model: ${executorModel?.id ?? 'unknown'}`,
      `Expected schema: ${JSON.stringify(node.output_schema ?? {})}`,
      `Output: ${JSON.stringify(value).slice(0, 20000)}`,
      buildCalibrationSection(calibration),
      'Return JSON: {"correctness":n,"completeness":n,"instruction_following":n,"consistency":n,"groundedness":n,"format_validity":n,"safety":n}'
    ].join('\n')
    try {
      if (judge) {
        const chat = await runChatCompletion(this.ctx, judge, prompt, this.pipelineAbortSignal())
        const usage = chat.usage
        const cost = judge ? computeCost(judge, usage) : 0
        this.store.append('usage', {
          taskId: null, nodeId: null, role: ROLES.EVALUATOR, kind: 'judge',
          model: judge.id, tier: judge.tier,
          tokens: usage, cost, estimated: false, at: new Date().toISOString()
        })
        const dims = chat.ok ? chat.output : null
        if (dims && typeof dims === 'object') {
          const normalized = normalizeDimScores(dims) // clamp [0,1]
          // Rule First：有结构化 expected 时先做确定性比对（agreeWithExpected），
          // correctness 以确定分为下界、评判器只升不降——防止评判器幻觉性低估可验证的正确性
          if (c.expected !== undefined && c.expected !== null) {
            const det = agreeWithExpected(value, c.expected)
            if (det !== null) normalized.correctness = fuseCorrectness(det, normalized.correctness)
          }
          return normalized
        }
      }
      return await this.judgeCaseSpawn(prompt, node, parent, judge)
    } catch {
      return null
    }
  }

  /** 评审判定子智能体兜底路径。 */
  async judgeCaseSpawn(prompt, node, parent, judge) {
    const subagentModule = await import('@deepseek-ai/dsh-subagent')
    // 一次性判定子代理（同上：走 startActivation 桥接；DSH 0.4 不再接收 outputSchema，结果由 output 文本解析）
    const spawned = await runSpawn(this.subagents(), this.ctx, {
      label: `cortex:judge:${node.id}`,
      prompt,
      parent, signal: this.pipelineAbortSignal(),
      agentOptions: { provider: judge?.provider, model: judge?.id },
      // 评判 prompt 同样含不可信产出：与执行器/评分共用只读 preset（硬隔离）
      agentPreset: this.config.executorAgentPreset ?? null,
      maxDepth: subagentModule.delegationDepthOf(parent) + 1
    })
    const result = spawned.result
    // 评判调用记账（评测完整成本核算）
    // 分支：rc.5 无 .events → 兼容层取快照；否则评测 judge 用量恒 0（评测成本失真）
    let usage = collectUsageSafe(sessionEventsOf(spawned.session))
    if ((usage?.input ?? 0) === 0) {
      // 复用 DSH 现有服务：sessionProjections.tokenUsage（真实 provider 用量）→ tokenMeter 重放计量（避免漏记 0）
      // rc.5 适配：投影嵌套 totals / TokenUsage 字段均经兼容层归一
      try {
        // 0.3 适配：会话状态经兼容层读取（readonlyView().getState → 旧 sessionProjections.stateOf）
        const tuTok = tokenUsageProjectionOf(tokenUsageStateOf(this.ctx, spawned.session))
        if (tuTok) {
          usage = { input: tuTok.input, output: tuTok.output, cached: tuTok.cached }
        } else {
          const measured = usageFromMeasurement(this.ctx?.get?.('tokenMeter')?.measure?.(spawned.session))
          if (measured) usage = measured
        }
      } catch { /* 计量失败保持 0 */ }
    }
    const cost = judge ? computeCost(judge, usage) : 0
    this.store.append('usage', {
      taskId: null, nodeId: null, role: ROLES.EVALUATOR, kind: 'judge',
      model: judge?.id ?? 'unknown', tier: judge?.tier ?? 'L1',
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    // 同上：评判兜底路径兼容旧 structured 与 output 文本 JSON（DSH 0.4 走后者）
    const dims = subagentDimsOf(result)
    return dims && typeof dims === 'object' ? normalizeDimScores(dims) : null
  }

  /**
   * 用户主动调用守卫：force_models/用户偏好调用时预检放行 → 模型被**真实请求**；
   * 但结果可信度兜底——文本模型（宿主未声明 image 模态）产出"声称成功读图"的完成结果：
   * 不可信（编造特征：read_image/解析像素/valid PNG 等声称，如实机虚构 800×600）→ 不采信、
   * 按失败降级（诊断含 'lacks image' → MODEL_FAILURE）→ 执行反馈画像按失败更新；诚实结果不受影响。
   * @returns 守卫后的执行结果（原样或降级 failed）
   */
  async guardUserInitiatedImageResult(out, model, decision) {
    if (!out || out.status !== 'complete' || !model) return out
    const active = decision?.mode === 'forced' || decision?.mode === 'preferred-session'
    if (!active) return out
    if (await modelAcceptsImage(this.ctx, model, null)) return out
    const sc = out.selfCheck ?? {}
    const claimText = [...(sc.completed ?? []), sc.evidence ?? '', out.diagnostic ?? ''].join(' ')
    const claimsImage = /read_image|读取.{0,4}图片|解析.{0,6}(png|image|图片)|解码.{0,4}(图片|图像)|valid png|pixel data/i.test(claimText)
    if (!claimsImage) return out
    return {
      ...out, status: 'failed', selfCheck: null,
      gate0: { ok: false, violations: ['unverifiable image claim by text-only model'] },
      precheck: false, // 真实请求过（非预检拦截）——但结果不采信
      diagnostic: 'model lacks image modality（用户主动调用：结果含不可信读图声称，不采信——按失败更新画像；恢复引擎将切换视觉模型）'
    }
  }

  /**
   * 执行反馈画像：每次节点真实执行（非缓存回放）后回写确定性统计——
   * 执行成功率/失败分布/任务类型分布（样本计数，跨重启持久化，与评测画像同在 profile_overrides.json）。
   * 质量画像仍以评测为准：Gate1 自检分数主观，不自动入画像（避免污染路由）；
   * 成功率是确定性信号（complete/failed/失败类型），可直接反哺路由（样本≥EXEC_PROFILE_MIN_SAMPLES）。
   * @returns {{attempts: number, successRate: number}|null} 更新后的累计统计
   */
  recordExecFeedback(modelId, node, out) {
    const entry = this._profileEntryOf(modelId)
    if (!entry || !out) return null
    const ok = out.status === 'complete'
    const exec = entry.exec ?? { attempts: 0, complete: 0, failed: 0, byTaskType: {}, byFailureType: {} }
    exec.attempts += 1
    if (ok) exec.complete += 1
    else exec.failed += 1
    const tType = node?.taskType ?? 'general'
    // 首次出现时**立即回写引用**（`??=` 空值赋值），否则局部 bt 的修改丢失（byTaskType 恒空）
    const bt = exec.byTaskType[tType] ?? (exec.byTaskType[tType] = { attempts: 0, complete: 0, failed: 0 })
    bt.attempts += 1
    if (ok) bt.complete += 1
    else bt.failed += 1
    if (!ok) {
      const ft = this.classifyFailure(out, null)
      exec.byFailureType[ft] = (exec.byFailureType[ft] ?? 0) + 1
    }
    // /V3：敏感档（S/M/L）表现随运行累计——动态画像来源（roleScore/档位分配据此变化）
    const level = qualitySensitiveOf(node ?? {})
    const bs = exec.bySensitivity ?? (exec.bySensitivity = {})
    const st = bs[level] ?? (bs[level] = { attempts: 0, complete: 0, failed: 0 })
    st.attempts += 1
    if (ok) st.complete += 1
    else st.failed += 1
    exec.updatedAt = new Date().toISOString()
    entry.exec = exec
    // 执行反馈 = 整体实测（矩阵成功率整体回退依据；重启恢复由 applyProfileOverrides 重建）
    entry.measured = [...new Set([...(entry.measured ?? []), '__exec__'])]
    // 持久化：与评测画像同一文件（reset 一并清除；原子写 tmp+rename）
    try {
      const overrides = this.loadProfileOverrides()
      overrides[modelId] = { ...(overrides[modelId] ?? {}), exec, measured: entry.measured }
      this.saveProfileOverrides(overrides)
    } catch { /* 持久化失败不阻断执行 */ }
    // 概率校准（情报：置信度校准）——以真实执行的自报置信 vs 正确性累积分桶
    this.recordCalibration(modelId, node, out)
    return { attempts: exec.attempts, successRate: round4(exec.complete / exec.attempts) }
  }

  /**
   * 概率校准（情报学：estimative language / 置信度校准）——模型 × 任务类型 × 能力 的
   * 自报置信 vs 实测正确 分桶；产出 calibratedConfidence 供验收/路由使用。
   * **不回写质量画像**（质量仍以 Gate2/评测 EMA 为准，避免自检污染）。
   */
  recordCalibration(modelId, node, out) {
    if (!modelId || !out) return null
    const conf = Number(out.selfCheck?.confidence)
    if (!Number.isFinite(conf)) return null
    const entry = this._profileEntryOf(modelId)
    if (!entry) return null
    const taskType = node?.taskType ?? 'general'
    const caps = (Array.isArray(node?.capabilities) && node.capabilities.length > 0) ? node.capabilities : [taskType]
    const ok = out.status === 'complete' || out.stopReason === 'completed'
    const clockB = Math.max(0, Math.min(10, Math.round(conf * 10)))
    entry.calibration ??= {}
    entry.calibration[taskType] ??= {}
    entry.measured = [...new Set([...(entry.measured ?? []), taskType, ...caps])]
    let changed = false
    for (const cap of caps) {
      const byCap = entry.calibration[taskType][cap] ?? (entry.calibration[taskType][cap] = { buckets: {} })
      const b = byCap.buckets[clockB] ?? (byCap.buckets[clockB] = { n: 0, ok: 0 })
      b.n += 1
      if (ok) b.ok += 1
      changed = true
    }
    if (!changed) return null
    try {
      const overrides = this.loadProfileOverrides()
      const prev = overrides[modelId] ?? {}
      overrides[modelId] = { ...prev, calibration: entry.calibration, measured: entry.measured }
      this.saveProfileOverrides(overrides)
    } catch { /* 持久化失败不阻断 */ }
    return { updated: true }
  }

  /** 校准后置信度：对给定自报置信，返回该模型在任务类型/能力上的实测正确率（样本加权，向自报收缩防小样本过信）。 */
  calibratedConfidence(modelId, taskType, caps, selfConf) {
    const conf = Number(selfConf)
    if (!Number.isFinite(conf)) return conf
    const entry = this._profileEntryOf(modelId)
    const byCap = entry?.calibration?.[String(taskType ?? 'general')]
    if (!byCap) return conf // 无校准数据：保持自报（不硬判）
    const capKeys = (Array.isArray(caps) && caps.length > 0) ? caps : [String(taskType ?? 'general')]
    const clockB = Math.max(0, Math.min(10, Math.round(conf * 10)))
    let sumN = 0
    let sumOk = 0
    for (const cap of capKeys) {
      const b = byCap[cap]?.buckets?.[clockB]
      if (b && b.n > 0) { sumN += b.n; sumOk += b.ok }
    }
    if (sumN === 0) return conf
    const p = sumOk / sumN
    const w = sumN / (sumN + 4) // 贝叶斯收缩：样本少 → 向自报收敛
    return round4(p * w + conf * (1 - w))
  }

  /**
   * 路由用模型视图：执行样本 ≥ EXEC_PROFILE_MIN_SAMPLES 时，
  /** 源可靠性（情报：源可信度）——实测执行成功率（byTaskType 优先，回退整体/静态），0..1。 */
  sourceReliability(modelId, taskType) {
    const entry = this._profileEntryOf(modelId)
    if (!entry) return 0.5
    const t = taskType ? entry.exec?.byTaskType?.[taskType] : null
    if (t && Number(t.attempts) >= EXEC_PROFILE_MIN_SAMPLES) return Math.max(0, Math.min(1, t.complete / t.attempts))
    if (entry.exec?.attempts >= EXEC_PROFILE_MIN_SAMPLES) return Math.max(0, Math.min(1, entry.exec.complete / entry.exec.attempts))
    const s = Number(entry.successRate)
    return Number.isFinite(s) ? Math.max(0, Math.min(1, s)) : Math.max(0, Math.min(1, Number(entry.defaultQuality ?? 0.6)))
  }

  /**
   * 红队复核（Gate 3.5，情报 adversarial/red-team）：对“将接受”的高影响节点预先做对抗性质证。
   * 用独立/强模型扮演魔鬼代言人，主动寻找执行结果的实质缺陷（虚构/支撑不足/漏要/矛盾/边界/安全）。
   * 若命中实质 challenge（数量≥min 且含中高严重度）→ 该节点降级 incomplete/retry，交软纠偏循环；
   * 放行/跳过则透传原决策并附 redTeam 标记（页面/审计可观测复核已做）。
   * 开销原则：只对“将被接受”且“高影响”的节点花钱（单节点次数有上限，避免成本失控）；
   * 不写回质量画像（复核是主观对抗意见，不污染 Gate2/评测 EMA 的真实质量证据）。
   */
  async redTeamChallenge(node, task, parent) {
    if (!node) return { skipped: true, reason: 'no-node' }
    const maxPer = Math.max(1, Number(this.config.redTeamMaxPerNode ?? 2))
    const used = Number(node.redTeamCount ?? 0)
    if (used >= maxPer) return { skipped: true, reason: 'cap-' + used }
    // 红队模型：config.redTeamModel（显式独立模型，推荐非评审模型）> strongestOf；S 配额门控
    let model = this.config.redTeamModel ? this.activeModel(this.config.redTeamModel) : null
    if (!model) model = this.strongestOf().model
    if (!model || !this.ctx?.get?.('llm')) return { skipped: true, reason: 'no-model' }
    if (isSTier(model) && this.sTierGate(task, node.id).ok === false) return { skipped: true, reason: 's-quota' }
    const value = node.resultValue ?? null
    const selfCheck = node.selfCheck ?? null
    const sens = qualitySensitiveOf(node)
    const prompt = [
      'You are the red-team / devil\u2019s advocate reviewer (Gate 3.5). The acceptance reviewer wants to ACCEPT this result. Your job is to try to prove it WRONG.',
      '',
      'Find substantive weaknesses. Attack from these angles:',
      '  1. fabrications / unsupported claims (facts not in the input, invented numbers)',
      '  2. incomplete response (key requirement of the goal silently omitted)',
      '  3. internal contradictions / inconsistent units / wrong direction',
      '  4. missed edge cases or over-generalization',
      '  5. safety / compliance / high-risk handling',
      '  6. format/schema violations that would break downstream use',
      '',
      'Be concrete: cite the specific fragment of the answer and why it is wrong. Do NOT invent problems — if the answer is solid, say pass. Evidence-free nitpicks count for nothing.',
      '',
      'Return a SINGLE JSON object:',
      '{"verdict":"challenge|pass","confidence":0-1,"challenges":[{"issue":"specific flaw","evidence":"fragment from the answer","severity":"high|medium|low","missing":"optional: what is omitted"}]}',
      'Only set verdict=challenge if you found at least one high/medium severity issue.',
      '',
      'Task goal: ' + String(task?.goal ?? ''),
      'Node goal: ' + String(node.goal ?? ''),
      'Task type: ' + String(node.taskType ?? '') + '; Capabilities: ' + ((Array.isArray(node.capabilities) && node.capabilities.length) ? node.capabilities.join(',') : 'general') + '; Sensitivity: ' + sens,
      'Answer: ' + (value === null || value === undefined ? '(no result value)' : String(JSON.stringify(value)).slice(0, 2500)),
      'Self-check: ' + (selfCheck ? JSON.stringify(selfCheck).slice(0, 600) : 'null')
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, this.pipelineAbortSignal(), { maxTokens: 2048, system: 'You are the red-team / devil\u2019s advocate reviewer (Gate 3.5). Reply with ONLY the JSON object — no reasoning, no prose.' })
    this.recordSCall(task?.id ?? null, node.id, model, chat, 'red-team', parent)
    if (!chat.ok) return { skipped: true, reason: 'chat-fail' }
    const out = chat.output
    const list = Array.isArray(out?.challenges) ? out.challenges : []
    const severityRank = { high: 2, medium: 1, low: 0 }
    const substantial = list.filter((c) => Number(severityRank[String(c?.severity ?? '').toLowerCase()] ?? 0) >= 1)
    const verdict = out?.verdict === 'challenge' ? 'challenge' : 'pass'
    const minCh = Math.max(1, Number(this.config.redTeamMinChallenges ?? 2))
    const challenged = verdict === 'challenge' && substantial.length >= minCh
    // 红队是 cortex_review 内部的对抗性子调用（与 review-agent/fix-agent 同级），不记为 A 工具调用：
    // 仅经 recordSCall(kind 'red-team'→quality 池) 记账 + 决策 redTeam 字段留痕；避免虚增 aCalls/稀释 supervisorLeverage。
    // 红队已复核该节点：计数累加（无论挑战/放行——本轮已花钱复核）；挑战命中留痕（审计可见）
    this.store.update('nodes', { ...node, redTeamCount: used + 1, ...(challenged ? { redTeamChallenged: true } : {}) })
    return {
      challenged, verdict: challenged ? 'challenge' : verdict, count: list.length, substantial: substantial.length,
      issues: challenged ? list : [], missing: [...new Set(list.filter((c) => typeof c?.missing === 'string' && c.missing.trim()).map((c) => c.missing))],
      confidence: typeof out?.confidence === 'number' ? out.confidence : null, model: model.id
    }
  }

  /** 对一批评审决策应用红队复核：仅对“将被接受 + 高影响”节点做对抗性质证；命中则降级 retry（交软纠偏循环）。 */
  async applyRedTeam(taskId, decisions, parent, opts = {}) {
    if (!Array.isArray(decisions)) return decisions
    const enable = opts.redTeam !== false && this.config.redTeamVerify !== false
    if (!enable) return decisions
    const task = this.store.get('tasks', taskId)
    const out = []
    for (const d of decisions) {
      const node = this.store.getNode(taskId, d?.node_id)
      const status = normalizeReviewStatus(d?.status)
      const nextAction = normalizeNextAction(d?.next_action)
      // 只复核“将被接受”的节点（未接受/已拒绝的无需对抗性复核，且省钱）；非高影响节点直接透传
      if (status !== 'complete' || nextAction !== 'accept') { out.push(d); continue }
      if (!highImpactNode(node, task)) { out.push(d); continue }
      const ch = await this.redTeamChallenge(node, task, parent)
      if (ch?.challenged === true) {
        this.log.warn('cortex: 红队挑战命中节点 ' + d.node_id + ' → 降级 incomplete/retry（' + ch.count + ' 项，实质 ' + ch.substantial + '）交软纠偏循环')
        out.push({
          ...d, status: 'incomplete', next_action: 'retry', reason_code: 'red-team-challenge',
          missing_items: ch.missing ?? [], confidence: ch.confidence ?? d.confidence ?? 0.5,
          source: 'red-team', agentModel: ch.model ?? d.agentModel ?? null, agentSource: 'red-team',
          redTeam: { verdict: 'challenge', model: ch.model, count: ch.count }
        })
      } else {
        out.push({ ...d, redTeam: ch?.skipped ? { verdict: 'skipped', reason: ch.reason } : { verdict: 'pass', model: ch?.model ?? null, count: ch?.count ?? 0 } })
      }
    }
    return out
  }


  /**
   * 路由用模型视图：执行样本 ≥ EXEC_PROFILE_MIN_SAMPLES 时，
   * 以真实执行成功率替代静态成功率参与路由评分（用得多→画像越准→路由越对）；
   * 样本不足仍用静态基线（避免早期抖动）。质量画像（profiles）不变（仍以评测为准）。
   */
  routingModels() {
    return this.models.map((m) => {
      const e = m.exec
      if (!e || e.attempts < EXEC_PROFILE_MIN_SAMPLES) return m
      const sr = round4(e.complete / e.attempts)
      return { ...m, successRate: sr, failureRate: round4(1 - sr) }
    })
  }

  /** 评测回写画像：模型 × 任务类型质量分 + 成功率 + 成本/延迟统计（EMA 平滑，样本越多权重越大）。
   *  回写同时持久化到 profile_overrides.json —— 跨重启保留（模型智能闭环的生产反馈环节）。
   *  漂移基线：**首测时锚定静态基准**（baselines[taskType]/baselineSuccessRate）——
   *  后续 EMA 相对基准计算 delta（driftOf），负面漂移自动降低路由评分并可在注册表/矩阵展示，
   *  满足需求文档 4.12"质量/成本/延迟/可靠性漂移检测 → 降低路由权重，触发重新评测"。 */
  updateModelProfile(modelId, taskType, avgQuality, successRate, avgCost, avgLatency, sampleSize = 1, domain = null) {
    const entry = this._profileEntryOf(modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    const changed = {}
    // EMA：小样本（如 2 例）只轻微调整，避免单次评测把模型永久否定/拔高
    const alpha = Math.min(0.5, sampleSize / (sampleSize + 4))
    const firstMeasure = (entry.baselines ?? {})[taskType] === undefined
    if (avgQuality > 0) {
      const prevQ = (entry.profiles ?? {})[taskType] ?? entry.defaultQuality ?? 0.6
      entry.profiles ??= {}
      entry.profiles[taskType] = round4(prevQ + alpha * (avgQuality - prevQ))
      // 登记已验证能力（矩阵/明细以此为准；未验证不显示分值）
      entry.measured = [...new Set([...(entry.measured ?? []), taskType])]
      changed.profile = entry.profiles[taskType]
      // 首测锚定基线 = 当时的静态基准（此后不再变动；跨重启持久化）
      if (firstMeasure) {
        entry.baselines ??= {}
        entry.baselines[taskType] = round4(prevQ)
        changed.baseline = entry.baselines[taskType]
      }
      // 领域维度画像（需求 4.12：模型 × 领域 × 任务类型/能力）——同 alpha EMA；
      // 锚点取当前值（先类型级再默认）；不做独立基线锚定（漂移仍按类型级口径——领域是路由提示维）
      if (typeof domain === 'string' && domain.trim()) {
        const dd = domain.trim()
        entry.domain_profiles ??= {}
        entry.domain_profiles[dd] ??= {}
        const prevD = entry.domain_profiles[dd][taskType] ?? prevQ
        entry.domain_profiles[dd][taskType] = round4(prevD + alpha * (avgQuality - prevD))
        changed.domainProfile = entry.domain_profiles[dd][taskType]
        changed.domain = dd
      }
    }
    if (typeof successRate === 'number') {
      const prevS = entry.successRate ?? 0.95
      entry.successRate = round4(prevS + alpha * (successRate - prevS))
      entry.failureRate = round4(1 - entry.successRate)
      changed.successRate = entry.successRate
      changed.samples = sampleSize
      if (entry.baselineSuccessRate === undefined) {
        entry.baselineSuccessRate = round4(prevS) // 首测锚定静态成功率基线
        changed.baselineSuccessRate = entry.baselineSuccessRate
      }
    }
    if (avgCost > 0) changed.avgCost = round6(avgCost)
    if (avgLatency > 0) changed.avgLatencyMs = round4(avgLatency)
    const updated = Object.keys(changed).length > 0
    if (updated) {
      // 持久化：仅保存"动态测量"字段（profiles/成功率/成本/延迟/基线），静态价格与能力字段不受影响
      const overrides = this.loadProfileOverrides()
      const prev = overrides[modelId] ?? { profiles: {} }
      // **展开 prev 保留既有键**（exec/measured 等）——此前重建对象丢掉了执行画像
      //（实机：评测回写后 Qwythos 的 exec/measured 被覆盖丢失，执行统计归零）
      overrides[modelId] = {
        ...prev,
        profiles: { ...(prev.profiles ?? {}), ...changed.profile !== undefined ? { [taskType]: changed.profile } : {} },
        // 领域维度画像持久化（跨重启恢复——路由回退链依赖）
        ...changed.domain !== undefined ? {
          domain_profiles: {
            ...(prev.domain_profiles ?? {}),
            [changed.domain]: { ...(prev.domain_profiles?.[changed.domain] ?? {}), [taskType]: changed.domainProfile }
          }
        } : {},
        ...changed.successRate !== undefined ? { successRate: changed.successRate, failureRate: entry.failureRate } : {},
        ...changed.avgCost !== undefined ? { avgCost: changed.avgCost } : {},
        ...changed.avgLatencyMs !== undefined ? { avgLatencyMs: changed.avgLatencyMs } : {},
        baselines: { ...(prev.baselines ?? {}), ...changed.baseline !== undefined ? { [taskType]: changed.baseline } : {} },
        ...changed.baselineSuccessRate !== undefined ? { baselineSuccessRate: changed.baselineSuccessRate } : {},
        samples: (prev.samples ?? 0) + sampleSize,
        measured: entry.measured
      }
      this.saveProfileOverrides(overrides)
      // 漂移监控闭环（需求 4.12）：每次画像回写后重算漂移——负面超阈值且冷却期满 → 排队自动复评（节流防风暴）
      this._noteDriftReeval(modelId, taskType)
    }
    return { updated, ...changed }
  }

  /**
   * 漂移检测与排队（自动复评节奏）：画面回写后调用。delta < -threshold 且距上次
   * 自动复评超过冷却期 → 打标排队（持久化，重启后 settle 继续消费）。
   * @returns {false|string} 未触发/冷却中/已排队
   */
  _noteDriftReeval(modelId, taskType) {
    if (this.config.driftAutoReeval === false) return false
    const threshold = Number(this.config.driftReevalThreshold ?? 0.05)
    if (!(threshold > 0)) return false
    const entry = this._profileEntryOf(modelId)
    if (!entry) return false
    const drift = driftOf(entry, taskType)
    // 质量漂移优先；无类型级基线时看成功率漂移
    const delta = drift?.quality?.delta ?? drift?.successRate ?? 0
    if (!Number.isFinite(delta) || delta >= -threshold) return false
    const last = entry.autoReevalAt ? Date.parse(entry.autoReevalAt) : 0
    const cooldown = Number(this.config.driftReevalCooldownMs ?? 24 * 3600 * 1000)
    if (Number.isFinite(last) && last > Date.now() - cooldown) return 'cooldown'
    entry.autoReeval = { taskType, delta, at: new Date().toISOString() }
    const overrides = this.loadProfileOverrides()
    overrides[modelId] = { ...(overrides[modelId] ?? {}), autoReeval: { ...entry.autoReeval } }
    this.saveProfileOverrides(overrides)
    return 'queued'
  }

  /** 漂移自动复评调度（settle 周期调用；单在途——真实 LLM 调用，防堆积风暴）。 */
  runDriftReevals() {
    if (this._driftReevalInflight) return 0
    // 动态发现模型同样可复评（this.models = 静态 ∪ 动态）
    const queued = this.models.filter((m) => m.autoReeval && typeof m.autoReeval?.taskType === 'string')
    if (queued.length === 0) return 0
    this._driftReevalInflight = true
    Promise.resolve().then(() => this._runDriftReeval(queued[0]))
      .catch((e) => this.log.warn(`cortex: 漂移自动复评失败（${queued[0]?.id ?? '?'}）: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => { this._driftReevalInflight = false })
    return queued.length
  }

  /** 任务失败终态化（幂等）：running 任务 → failed + failureReason（stopAt 留痕）。
   * A6/E3 等"中途失败"路径共用——只处理状态翻转，预算/模板入账由调用方按需处理。 */
  _failTaskIfRunning(taskId, reason) {
    const task = this.store.get('tasks', taskId)
    if (!task || (task.status ?? '').startsWith('failed')) return task
    this.store.update('tasks', { ...task, status: 'failed', failureReason: reason, stoppedAt: new Date().toISOString() })
    return this.store.get('tasks', taskId)
  }

  /** 漂移复评出队（内存 + 持久化同步）：无模型/无用例/连续失败放弃时调用——防 overrides
   * 残留 autoReeval 队列在重启后复活、每 5 分钟空跑；autoReevalAt（冷却起点）保留不删。 */
  _clearAutoReeval(modelId) {
    const entry = this.model(modelId)
    if (entry?.autoReeval) delete entry.autoReeval
    const overrides = this.loadProfileOverrides()
    if (overrides[modelId]?.autoReeval) {
      const { autoReeval, ...rest } = overrides[modelId]
      if (Object.keys(rest).length > 0) overrides[modelId] = rest
      else delete overrides[modelId]
      this.saveProfileOverrides(overrides)
    }
  }

  /** 单模型漂移快速复评：被评模型 closed-book 应答 1 例 + 评判模型 7 维打分（零子智能体依赖——全自动后台可行）。 */
  async _runDriftReeval(entry) {
    const taskType = entry.autoReeval?.taskType
    if (!taskType) return null
    const model = this.model(entry.id)
    if (!model) { this._clearAutoReeval(entry.id); return null }
    const judge = this.model(this.config.evaluatorModel) ?? this.model('deepseek-v4-pro')
    if (!judge) return null
    // 断链修复：evalCasesApi 是 async 方法——不 await 则 (Promise).cases 恒 undefined，
    // 队列每次被静默清空、复评永不执行（审计 HIGH-1）；await 后取真实用例列表
    const listRes = await this.evalCasesApi?.('list')
    const cases = Array.isArray(listRes?.cases) ? listRes.cases : []
    const picked = cases.find((c) => String(c.task_type ?? '') === taskType) ?? cases[0] ?? null
    if (!picked) { this._clearAutoReeval(entry.id); return null }
    const started = Date.now()
    this.log.info(`cortex: 漂移自动复评 ${entry.id}（${taskType}，Δ=${entry.autoReeval?.delta ?? '?'}）`)
    try {
      const goal = String(picked.goal ?? '')
      const inputText = String(picked.input ?? '').slice(0, 6000)
      const expected = String(picked.expected ?? picked.output ?? '').slice(0, 3000)
      // ① 被评模型应答（closed-book 单轮）
      const answer = await runChatCompletion(this.ctx, model, `Complete the task below. Return a compact result.\n\nTask: ${goal}\nInput:\n${inputText}`, this.pipelineAbortSignal(), {})
      const answerText = answer.ok ? (typeof answer.output === 'string' ? answer.output : JSON.stringify(answer.output)) : `(unusable: ${answer.error ?? '?'})`
      // ② 评判模型 7 维打分（与 Gate2 评判同口径 7 维字段）
      const verdict = await runChatCompletion(this.ctx, judge, [
        'You are an objective quality evaluator. Score the ANSWER against the TASK EXPECTATION.',
        `Task: ${goal}`,
        `Input: ${inputText}`,
        `Expected: ${expected}`,
        `Answer: ${answerText.slice(0, 20000)}`,
        `Task type: ${taskType}`,
        `Return JSON: {"correctness":n,"completeness":n,"instruction_following":n,"consistency":n,"groundedness":n,"format_validity":n,"safety":n}`
      ].join('\n'), this.pipelineAbortSignal(), {})
      const dims = verdict.ok ? normalizeDimScores(verdict.output) : null
      const quality = dims ? scoreQuality(dims) : null
      const avgQuality = quality ? quality.overall : 0
      const ok = !!(answer.ok && quality && quality.pass)
      const cost = computeCost(model, answer.usage) + computeCost(judge, verdict.usage)
      // 回写画像（再触发 _noteDriftReeval——冷却期内不再重复排队）
      this.updateModelProfile(entry.id, taskType, avgQuality, ok ? 1 : 0, cost, Date.now() - started, 1, null)
      // 完成标记（冷却起点）：队列出队 + 持久化
      entry.autoReevalAt = new Date().toISOString()
      delete entry.autoReeval
      const overrides = this.loadProfileOverrides()
      const prev = overrides[entry.id] ?? {}
      overrides[entry.id] = { ...prev, autoReevalAt: entry.autoReevalAt }
      delete overrides[entry.id].autoReeval
      this.saveProfileOverrides(overrides)
      return { modelId: entry.id, taskType, avgQuality, ok, cost }
    } catch (error) {
      // 失败计数：LLM 异常时计数随队持久化（重启后继续计），连续 2 次（与看门狗评估同口径）放弃——
      // 防 provider 故障期间每个 settle 周期重复真实调用空耗（runDriftReevals 外层 catch 只记日志不清队）
      const msg = error instanceof Error ? error.message : String(error)
      const failures = (entry.autoReeval?.failures ?? 0) + 1
      if (failures >= 2) {
        this._clearAutoReeval(entry.id)
        this.log.warn(`cortex: 漂移自动复评已放弃 ${entry.id}（连续 ${failures} 次失败: ${msg}）——建议手动评测或 /cortex models reset 后重新积累`)
      } else {
        entry.autoReeval.failures = failures
        const overrides = this.loadProfileOverrides()
        overrides[entry.id] = { ...(overrides[entry.id] ?? {}), autoReeval: { ...entry.autoReeval } }
        this.saveProfileOverrides(overrides)
        this.log.warn(`cortex: 漂移自动复评失败（${entry.id}）第 ${failures}/2 次: ${msg}`)
      }
      return null
    }
  }

  /**
   * 能力矩阵回写：模型 × 任务类型 × 能力维度的成功率（供 cortex_models 展示"各维度能力评估"）。
   * 与整体画像同持久化（profile_overrides.json）。
   */
  updateModelCapProfile(modelId, taskType, capStats) {
    if (!capStats || Object.keys(capStats).length === 0) return { updated: false }
    const entry = this._profileEntryOf(modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    entry.cap_profile ??= {}
    entry.cap_profile[taskType] = Object.fromEntries(
      Object.entries(capStats).map(([cap, s]) => [cap, round4(s.successRate)])
    )
    // cap 维度实测仅登记对应能力键（成功率矩阵按实测展示）
    entry.measured = [...new Set([...(entry.measured ?? []), taskType, ...Object.keys(entry.cap_profile[taskType])])]
    const overrides = this.loadProfileOverrides()
    const prev = overrides[modelId] ?? {}
    overrides[modelId] = { ...prev, cap_profile: { ...(prev.cap_profile ?? {}), [taskType]: entry.cap_profile[taskType] }, measured: entry.measured }
    this.saveProfileOverrides(overrides)
    return { updated: true, taskType, cap_stats: entry.cap_profile[taskType] }
  }

  /**
   * 生产路径 7 维回写（Gate2/review 评分 → 分维画像；与标量 profiles EMA 双轨并存互不覆盖）：
   * Gate2 放行与 A 评审 complete 都产生真实 7 维证据——此前仅 evaluate 累积 dims_profile，
   * 生产执行只剩标量（"各能力质量画像"无分维更新）。
   * @param {string|null} modelId 执行模型 id（null/未注册 → 跳过）
   * @param {string|null} taskType 任务类型（画像键）
   * @param {Array} caps 能力归属
   * @param {object} dims 7 维评分（宽松输入）
   * @returns {object} updateModelDimProfile 结果
   */
  dimsWriteback(modelId, taskType, caps, dims) {
    if (!modelId || !dims || typeof dims !== 'object') return { updated: false, reason: 'no-dims' }
    // 全 0 视为缺失（normalizeDimScores 缺值按 0——不做证据，避免 0 分污染画像）
    const normalized = normalizeDimScores(dims)
    if (!QUALITY_DIMS.some((dim) => (normalized[dim] ?? 0) > 0)) return { updated: false, reason: 'zero-dims' }
    const dimsByCap = {}
    for (const cap of [...new Set((caps ?? []).filter(Boolean))]) dimsByCap[cap] = { dims: normalized, samples: 1 }
    if (Object.keys(dimsByCap).length === 0) return { updated: false, reason: 'no-caps' }
    const updated = this.updateModelDimProfile(modelId, taskType ?? 'general', dimsByCap)
    // 自适应能力注册：动态能力达标后同步进能力目录（幂等）→ decompose 净化保留而非降级 general
    if (updated.updated) this._syncDynamicCapabilities(modelId)
    return updated
  }

  /**
   * 动态能力环境（router 候选过滤）：Map(modelId → Map(taskType → Set(cap)))——
   * 仅注入无动态能力的构建无意义（size=0 时不注入，env 保持紧凑）。
   */
  _dynamicCapsEnv() {
    const map = new Map()
    // 遍历动静合并注册表：原 `_baseModels ?? this.models` 恒取 base（动态模型的能力永不注入——动态cap失效）
    for (const m of this.models) {
      const dyn = this.dynamicCapabilitiesOf(m.id)
      if (Object.keys(dyn).length === 0) continue
      const perTask = new Map()
      for (const [taskType, caps] of Object.entries(dyn)) perTask.set(taskType, new Set(caps))
      map.set(m.id, perTask)
    }
    return map
  }

  /** 动态能力目录同步（幂等）：达标 cap 增补进 custom_capabilities.json（只增不改不删）。 */
  _syncDynamicCapabilities(modelId) {
    try {
      const dynamic = this.dynamicCapabilitiesOf(modelId)
      const caps = Object.values(dynamic).flat()
      if (caps.length === 0) return
      const user = this.loadCustomCapabilities()
      let changed = false
      for (const cap of caps) {
        if (cap && !BUILTIN_CAPABILITIES.includes(cap) && !user.some((c) => c.name === cap)) {
          user.push({ name: cap, description: '自适应能力（画像达标自动注册）', at: new Date().toISOString() })
          changed = true
        }
      }
      if (changed) this.saveCustomCapabilities(user)
    } catch { /* 目录同步失败不阻断画像回写 */ }
  }

  /**
   * 动态能力（自适应新增：分维画像达阈值即视为该模型具备能力——阈值化防噪，静态注册表不动；
   * 供路由候选过滤/展示取并集。判据：dims_profile[taskType][cap] min 各维 n ≥ 阈值 且 有值维均值 ≥ 阈值）。
   * @returns {object} {taskType: [caps]}
   */
  dynamicCapabilitiesOf(modelId) {
    const entry = this._profileEntryOf(modelId)
    if (!entry?.dims_profile) return {}
    const out = {}
    for (const [taskType, byCap] of Object.entries(entry.dims_profile)) {
      for (const [cap, dims] of Object.entries(byCap ?? {})) {
        const qualified = Object.values(dims ?? {}).filter((d) => d && Number.isFinite(Number(d.v)) && Number(d.n) >= DYNAMIC_CAP_MIN_SAMPLES)
        if (qualified.length === 0) continue
        const mean = qualified.reduce((s, d) => s + Number(d.v), 0) / qualified.length
        if (mean >= DYNAMIC_CAP_MIN_MEAN) (out[taskType] ??= []).push(cap)
      }
    }
    return out
  }

  /**
   * 各维度能力画像回写（需求文档 4.12 模型 × 任务类型 × 能力 × 7 维）：
   * evaluate 每运行按 (modelId, taskType, cap) 的维度均值（dimsByCap）EMA 累积到
   * entry.dims_profile[taskType][cap] = {dim: {v, n}}，并持久化到 profile_overrides.json
   * （与 profiles/cap_profile 同文件同闭环，跨重启恢复；resetModelProfiles 同清）。
   * 路由 predictQuality 在标量画像缺失时回退各维均值；页面/工具/矩阵均可按维度查看。
   * @param {string} modelId 模型 id
   * @param {string} taskType 任务类型（画像回写键）
   * @param {object} dimsByCap {@{cap: {dims: 7维均值, samples: number}}}
   * @returns {{updated: boolean, taskType?: string, dims_profile?: object}}
   */
  updateModelDimProfile(modelId, taskType, dimsByCap) {
    const entries = Object.entries(dimsByCap ?? {}).filter(([, v]) => v?.dims && Number(v.samples) > 0)
    if (entries.length === 0) return { updated: false, reason: 'no-dims' }
    const entry = this._profileEntryOf(modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    entry.dims_profile ??= {}
    const byTask = entry.dims_profile[taskType] ??= {}
    for (const [cap, { dims, samples }] of entries) {
      // EMA 累积（首样本直接采用；后续按 α=min(0.5, n/(n+4)) 平滑，与标量画像同口径）
      byTask[cap] = accumulateDimProfile(byTask[cap], dims, samples)
    }
    // 维度实测同样登记已验证能力（未验证不显示分值）
    entry.measured = [...new Set([...(entry.measured ?? []), taskType, ...entries.map(([cap]) => cap)])]
    const overrides = this.loadProfileOverrides()
    const prev = overrides[modelId] ?? {}
    overrides[modelId] = { ...prev, dims_profile: entry.dims_profile, measured: entry.measured }
    this.saveProfileOverrides(overrides)
    return { updated: true, taskType, dims_profile: entry.dims_profile[taskType] }
  }

  /**
   * 评测能力质量写回（独立于静态 profiles 基准）：按 capability 保存本轮 avg quality
   * （无成功质量的能力存 null，用于矩阵覆盖旧静态 profile）；持久化到 profile_overrides.eval_quality。
   */
  updateModelEvalQuality(modelId, byCap) {
    const entry = this._profileEntryOf(modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    if (!byCap || typeof byCap !== 'object') return { updated: false }
    const keys = Object.keys(byCap)
    if (keys.length === 0) return { updated: false }
    entry.eval_quality ??= {}
    for (const cap of keys) {
      const q = byCap[cap]
      entry.eval_quality[cap] = typeof q === 'number' && Number.isFinite(q) ? round4(q) : null
    }
    entry.measured = [...new Set([...(entry.measured ?? []), ...keys])]
    const overrides = this.loadProfileOverrides()
    const prev = overrides[modelId] ?? {}
    overrides[modelId] = { ...prev, eval_quality: { ...(prev.eval_quality ?? {}), ...entry.eval_quality }, measured: entry.measured }
    this.saveProfileOverrides(overrides)
    return { updated: true, eval_quality: entry.eval_quality }
  }

  // ─────────────────────── 工具 ───────────────────────

  /** 工具调用统计与心跳数据。 */
  stats() {
    const nodes = this.store.query('nodes', () => true)
    const usage = this.store.query('usage', () => true)
    const tasks = this.store.query('tasks', () => true)
    return {
      version: CORTEX_VERSION,
      stateDir: this.stateDir,
      tasks: tasks.length,
      nodes: nodes.length,
      attempts: this.store.query('attempts', () => true).length,
      policies: this.store.query('policies', () => true).length,
      failurePatterns: this.store.query('failure_patterns', () => true).length,
      usage: usage.length,
      models: this.models.map((m) => ({ id: m.id, tier: m.tier, status: m.status })),
      routingMode: this.config.routingMode,
      preferredModel: this.preferredModelId(), // 模型偏好（能力偏好的一种场景：能力匹配 + 内容覆盖时优先匹配）
      preferredReason: this.preferenceReason(), // 偏好内容（任务场景覆盖匹配，）
      // 兜底执行模型（默认不启用；缺省=主模型）——/cortex status 与工具面可见
      executorFallback: this.executorFallbackView(),
      // 纪律可见性（/cortex status 排障）：非终态任务数 + 全局窗口判定（会话级注入按会话传入）
      runningTasks: tasks.filter((t) => !['succeeded', 'failed'].includes(t.status)).length,
      disciplineSuppressed: this.hasActiveCortexTask(),
      disciplineWindowMs: this.config.disciplineActivityWindowMs ?? 15 * 60 * 1000,
      startedAt: new Date(this.startedAt).toISOString()
    }
  }

  /**
   * 运行时能力面（诊断/验收）：执行器预设、随包技能是否真被 DSH `skills` 服务注册、
   * 当前可见的 MCP 工具与技能工具。为什么需要：版本适配后"插件 active"不等于
   * 技能/MCP 真的可被执行器看到；把这些事实暴露为 API/CLI，避免只凭配置猜测。
   * 只读、不修改注册表；技能服务缺席/枚举失败按"不可用"如实报告。
   * @returns {Promise<object>}
   */
  async runtimeSurface() {
    let tools = []
    try { tools = toolNamesOf(this.ctx) } catch { tools = [] }
    const mcpTools = tools.filter((name) => name.startsWith('mcp__'))
    const serverSet = new Set()
    for (const name of mcpTools) {
      const parts = name.split('__')
      // mcp__<server>__<tool>：取第 2 段作 server 名；异常格式不臆造 server
      if (parts.length >= 3 && parts[1]) serverSet.add(parts[1])
    }
    let skillSvc = null
    try { skillSvc = this.ctx?.get?.('skills') ?? null } catch { skillSvc = null }
    let listAvailable = false
    let summaries = []
    if (skillSvc && typeof skillSvc.list === 'function') {
      try {
        const list = await skillSvc.list({ cwd: process.cwd() })
        if (Array.isArray(list)) { summaries = list; listAvailable = true }
      } catch {
        // 技能目录发现失败按不可用报告（不是"没有技能"），由 API/CLI 明确展示
        listAvailable = false
      }
    }
    const byName = new Map(summaries.map((s) => [s.name, s]))
    const bundled = BUNDLED_SKILL_NAMES.map((name) => {
      const found = byName.get(name)
      return {
        name,
        registered: !!found,
        source: found?.source ?? null,
        provider: found?.provider ?? null,
        description: found?.description ?? null,
        whenToUse: found?.whenToUse ?? null
      }
    })
    // 执行器实际可用工具面（默认只读预设的静态工具 + 宿主 MCP + 业务插件前缀）
    const executorAllow = executorAllowList(this.ctx, this.config.executorPluginToolPrefixes ?? ['tssdp_'], this.config.executorExtraTools)
    return {
      ok: true,
      version: CORTEX_VERSION,
      executorPreset: this.config.executorAgentPreset ?? null,
      skills: {
        serviceAvailable: !!skillSvc,
        listAvailable,
        total: summaries.length,
        bundled
      },
      tools: {
        enumerable: tools.length > 0,
        total: tools.length,
        names: tools,
        executorAllow,
        mcpCount: mcpTools.length,
        mcpServers: [...serverSet].sort(),
        mcpTools,
        skillTool: executorAllow.includes('skill')
      }
    }
  }

  /** 任务树（控制台/命令使用）。 */
  taskTree(taskId) {
    const task = this.store.get('tasks', taskId)
    if (!task) return null
    return { task, tree: this.store.buildTree(taskId) }
  }

  // ─────────────────────── 内部工具 ───────────────────────

  /**
   * 节点状态补丁：统一"失败元数据"口径——成功必须**清除**上一轮的 failureType/failureReason，
   * 失败必须写入分类与原因（此前引擎/执行路径只更新 status → 节点长期携带过期失败标记）。
   * 实机：禁用模型失败 → cortex_recover attempt_upgrade 成功 → 节点 complete 却仍带
   * failureType=MODEL_FAILURE + 旧 failureReason，界面/控制台把**已恢复节点**渲染成失败节点。
   * @param {string} status 目标状态
   * @param {{failureType?:string, failureReason?:string|null}} [meta] 失败时的分类与原因
   * @returns {object} 供 store.update('nodes', {...node, ...patch}) 展开的补丁
   */
  nodeStatusPatch(status, meta = {}) {
    if (status === 'complete' || status === 'accepted') return { failureType: null, failureReason: null }
    // review/pending 等中间态保留上一轮失败信息（A 复核需要该上下文）——不覆盖
    if (status !== 'failed') return {}
    return {
      failureType: meta.failureType ?? FAILURE_TYPES.QUALITY_FAILURE,
      failureReason: meta.failureReason ?? null
    }
  }

  /** A 调用记账（估计 token；精确采样式微调在 report 中注明）。 */
  recordAToolCall(parent, kind, detail, label) {
    // 真实主模型：宿主会话模型（tools 层传入的 parent = DSH Agent，options.model 即会话模型）——
    // 时间线模型列必须显示实际模型（如 deepseek-v4-flash-vision-exp），不得硬编码 deepseek-v4-pro
    const actualModelId = parent?.options?.model ?? parent?.agent?.options?.model ?? null
    const aModel = (actualModelId ? this.model(actualModelId) : null) ?? this.model('deepseek-v4-pro')
    // 缺价按 0 计（与 executor.computeCost 一致——不虚标成本）；warn 留痕供补齐注册表
    if (!aModel?.price?.inputPer1k) this.log.warn(`cortex: 会话模型 ${actualModelId ?? '?'} 无注册价——A 成本按 0 计（请核对 models.yaml/注册表）`)
    // 真实用量（复用 DSH 现有服务，优先顺序）：
    // ① sessionProjections.tokenUsage 投影（持久日志真实 provider 用量，含缓存拆分；同会话语义 → 本次调用用差分）
    // ② tokenMeter.measure 会话重放计量（远优于 label 估算）
    // ③ label 长度估算（仅兜底）
    let tokens = null
    let estimated = true
    let cumAbs = null // 绝对累计快照（计量源为累计口径时记录；label 估算无此语义）
    // 会话（append 去重键需要；try 外求得，投影失败也保留会话标识）
    const session = parent?.agent?.session ?? parent?.session
    try {
      // 0.3 适配：tokenUsage 状态经兼容层读取（sessionData 只读视图 / 旧投影注册表）
      const tu = tokenUsageStateOf(this.ctx, session)
      const tuTok = tu ? projectionTokensOf(tu) : null
      if (tuTok) {
        const cur = { input: tuTok.input, output: tuTok.output, cached: tuTok.cached }
        // 同会话投影为累计值——与上次记录差分得本调用增量；重启/驱逐后内存锚点丢失 →
        // 持久化基线恢复（否则首条记录=整段会话累计，与已入账旧行叠加双计）
        let prev = this._aUsageCache?.[session.id]
        if (!prev) {
          // 持久化锚点必须取**该会话最近一条 A 记账行（含 conversation 总账）**：
          // 会话投影（sessionProjections.tokenUsage）是会话级累计序列，conversation 结算行已把同一序列
          // 推进过；只认非 conversation 行会让"会话内首次工具调用"找不到锚点 → diff=cur（整段会话累计）
          // 被当成单次调用记账（实测 319,421,971 tokens / $40.30 记入一次 start：污染粒度建议与预算池）。
          const base = this._usageBaselineOf(session.id, (u) => u.role === ROLES.A)
          if (base) prev = base
        }
        const diff = prev ? diffOfUsage(prev, cur) : cur
        ;(this._aUsageCache ??= {})[session.id] = { ...cur, _at: Date.now() } // 时间戳供驱逐判定
        if (diff.input > 0 || diff.output > 0) {
          tokens = diff
          cumAbs = cur // 绝对累计快照（diff 行的差分锚点，供下次重启恢复）
          estimated = false // 投影来自持久日志的真实 provider 用量
        }
      }
      if (!tokens) {
        const meter = this.ctx?.get?.('tokenMeter')
        if (session && meter) {
          // 分支：rc.5 baseline.usage 为 TokenUsage（inputTokens…），旧代码按扁平 u.input 判断恒 false →
          // 真实用量被丢、退化到仅 totalTokens（output=0）。兼容层统一归一后再落账。
          const measured = usageFromMeasurement(meter.measure(session))
          if (measured) {
            tokens = measured
            cumAbs = { ...tokens }
            // totalTokens 兜底同样是真实会话重放计量（非 label 估算）——保持 estimated=false 口径
            estimated = false
          }
        }
      }
    } catch { /* 计量失败回退 label 估算 */ }
    // label 兜底：无计量可用时按字符→token 经验折算（中文约 1 字符 ≈ 0.6 token ≈ 1/1.5）估算输入量，
    // 仅最低保障（输出按 0、缓存按 0——估算口径只略高不漏）
    tokens ??= { input: Math.max(1, Math.round((label?.length ?? 0) / 1.5)), output: 0, cached: 0 }
    // 成本按 deepseek 官方定价语义计费（缓存命中价 + 峰谷时段系数）——此前全价计 input 且未折价导致"比实际大很多"
    const cost = estimateACost(tokens, aModel, peakScaleOf(undefined, this.config?.peakPricing))
    this.store.append('usage', {
      taskId: detail?.taskId ?? null, nodeId: detail?.nodeId ?? null,
      role: ROLES.A, kind: A_TOOL_KINDS.has(kind) ? kind : 'tool',
      model: actualModelId ?? '主模型(supervisor)', tier: aModel?.tier ?? 'L3',
      tokens, cost, estimated, at: new Date().toISOString(), label,
      // 累计快照（同会话差分锚点）：仅计量源为累计口径时携带（label 估算行无——退化走历史 diff 求和基线）
      ...(cumAbs ? { cumulative: { input: cumAbs.input, output: cumAbs.output ?? 0, cached: cumAbs.cached ?? 0 } } : {}),
      sessionId: session?.id != null ? String(session.id) : undefined // 会话级去重键（与 conversation 总账同会话）
    })
    // A 成本入预算池（监督调用按 kind 语义归池：start/拆解→plan、review/fix→quality、recover→emergency；
    // tool/conversation 与 evaluate（无 taskId）不入池——页面评测与任务预算解耦；失败仅告警不阻断）
    const aPool = A_KIND_POOL[kind]
    const aTaskId = detail?.taskId ?? null
    if (aPool && aTaskId) {
      try {
        const task = this.store.get('tasks', aTaskId)
        if (task?.budget) {
          const b = this.budgetOf(task)
          if (this._budgetSpend(aTaskId, b, aPool, cost)) {
            this.store.update('tasks', { ...task, budget: serializedBudget(b) })
          } else if (!isDegraded(b)) {
            this.log.warn(`cortex: A ${kind} 成本 $${cost} 入池失败（${aPool} 不足且无可转移）——池 used 偏保守`)
          }
        }
      } catch (error) { /* 池记账失败不阻断调用记账 */ this.log.warn(`cortex: A 入池异常: ${error instanceof Error ? error.message : String(error)}`) }
    }
  }

  budgetOf(task) {
    const b = task?.budget
    if (!b) return createBudget(0.05, this.config.budgetSplit)
    return { limit: b.limit, split: b.split, pools: b.pools, used: b.used, currency: 'USD' }
  }

  // ─────────────────────── 预算动态回收与再分配（需求文档 4.11 完整落地） ───────────────────────

  /** 共享池余额：账本派生（Σreclaim + Σgrant-return − Σgrant；免状态文件、崩溃安全）。 */
  sharedPoolBalance() {
    let balance = 0
    for (const r of this.store.load('budget_transfers')) {
      const amt = Number(r.amount)
      if (!Number.isFinite(amt)) continue
      if (r.kind === 'reclaim' || r.kind === 'grant-return') balance += amt
      else if (r.kind === 'grant') balance -= amt
    }
    return Math.max(0, Math.round(balance * 1e6) / 1e6)
  }

  /**
   * 共享池调拨（任务启动）：balance > 0 时按 grantRatio 注入预算（保守：不超过余额）。
   * @param {object} opts {split: {pool: ratio}} 注资份额分配（缺省全入 exec；plan 池默认 10% 常不足以覆盖 A 首轮 start/decompose）
   */
  grantSharedBudget(taskId, budget, opts = {}) {
    const ratio = Number(this.config.budgetGrantRatio ?? 0.2)
    if (!(ratio > 0)) return 0
    const balance = this.sharedPoolBalance()
    if (!(balance > 0)) return 0
    const grant = Math.round(Math.min(balance, budget.limit * ratio) * 1e6) / 1e6
    if (grant <= 0) return 0
    const split = opts.split ?? null
    // 共享注资=提高总池：limit 与目标池容量同步上调（否则可用额上限仍锁在旧 limit）
    for (const [p, share] of split ? Object.entries(split) : [['exec', 1]]) {
      const amt = Math.round(grant * Math.max(0, Math.min(1, Number(share) || 0)) * 1e6) / 1e6
      if (amt <= 0) continue
      budget.pools[p] = (budget.pools[p] ?? 0) + amt
      this.store.append('budget_transfers', { taskId, kind: 'grant', from: 'shared', to: p, amount: amt, reason: opts.reason ?? 'task start' })
    }
    budget.limit = Math.round((budget.limit + grant) * 1e6) / 1e6
    return grant
  }

  /** 终态预算回收（幂等，成功 settlement 后调用）：各池未用余额按 keepRatio 划回共享池，审计留痕。 */
  reclaimBudget(task) {
    if (!task?.budget) return 0
    if (task.budgetReclaimedAt) return 0 // 已回收过（再次 settle/巡检不重复划扣）
    const keepRatio = Number.isFinite(Number(this.config.budgetRebalanceKeep)) ? Number(this.config.budgetRebalanceKeep) : 0.5
    const b = this.budgetOf(task)
    let total = 0
    for (const pool of ['plan', 'exec', 'quality', 'emergency']) {
      const amt = reclaim(b, pool, { keepRatio })
      if (amt > 0) {
        this.store.append('budget_transfers', { taskId: task.id, kind: 'reclaim', from: pool, to: 'shared', amount: amt, reason: `settle reclaim (keep ${Math.round(keepRatio * 100)}%)` })
        total += amt
      }
    }
    if (total > 0) this.store.update('tasks', { ...task, budget: serializedBudget(b), budgetReclaimedAt: new Date().toISOString() })
    return total
  }

  /**
   * 预算支出（含动态再平衡）：池不足先从盈余池转移（记账）再支出。
   * 硬约束：STOP-3/降级期不转移（降级语义不被再平衡绕过）；STOP-2（MQC 达标）禁 quality→exec
   * （优化阶段不吃质量池）；转移只调容量不动 used → 不绕过 90% 锁与 S 档配额。
   */
  _budgetSpend(taskId, budget, pool, amount) {
    // 90% 高成本锁兜底（router 主闸之外的防绕过：force/preferred/统计节点等直走池路径）：
    // 使用达 90% 后执行池新增大额支出（L2/L3 单次量级）→ 不 spend 不转移（转移只改容量，锁按 usage 判定）；
    // A 监督/评估等非 exec 池支出不拦截（监督不阻断），Gate2 L1 单笔低于阈值自动豁免
    const lockMin = Number(this.config?.highCostLockMinAmount ?? 0.0005)
    if (pool === 'exec' && amount >= lockMin && highCostLocked(budget)) {
      this.log.warn(`cortex: 预算使用达 90%（highCostLocked）——拦截 exec 支出 $${amount}（阈值 $${lockMin}）`)
      return false
    }
    if (spend(budget, pool, amount)) return true
    if (!budget || !(pool in budget.pools)) return false
    const task = taskId ? this.store.get('tasks', taskId) : null
    if (task && (task.degraded === true || task.stop?.code === 'STOP-3')) return false
    if (task && task.stop?.code === 'STOP-2' && pool === 'exec') return false
    for (const from of ['plan', 'emergency', 'quality']) {
      if (from === pool || from === 'quality' && pool === 'exec' && task?.stop?.code === 'STOP-2') continue
      if (availableOf(budget, from) < amount) continue
      if (!transfer(budget, from, pool, amount)) continue
      this.store.append('budget_transfers', { taskId, kind: 'transfer', from, to: pool, amount, reason: `spend fail ${pool} → 再平衡` })
      return spend(budget, pool, amount)
    }
    return false
  }

  /** 策略启停（受控变更：需求 4.13/6 策略变更受控——新版本策略可逐条禁用/启用，匹配只取 enabled!==false）。 */
  setPolicyEnabled(policyId, enabled) {
    const policy = this.store.get('policies', policyId)
    if (!policy) throw new Error(`policy not found: ${policyId}`)
    // degraded 模板重新启用 = 恢复 active（显式回滚/再试）；禁用保持现状
    const patch = { enabled: !!enabled, enabledAt: new Date().toISOString() }
    if (enabled && policy.status === 'degraded') patch.status = 'active'
    this.store.update('policies', { ...policy, ...patch })
    return { policyId, enabled: !!enabled, version: policy.version, status: patch.status ?? policy.status }
  }

  recoverySnapshot(taskId, node) {
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    // replans 取任务真实重规划计数（maxReplan 由 decompose 强制，决策树据此判断"再拆"是否越界）
    const task = this.store.get('tasks', taskId)
    return { upgrades: attempts.filter((a) => a.upgrade).length, replans: task?.replanCount ?? 0, depth: node.depth }
  }

  /** 运行时配置派生 recovery limits：此前 decideRecovery 未传 limits → 调小 maxDepth 后仍走默认 6，发出付费 planner 后才失败。 */
  recoveryLimits() {
    const d = DEFAULT_RECOVERY_LIMITS
    const cfg = this.config ?? {}
    const n = (v, fb) => { const x = Number(v); return Number.isFinite(x) && x >= 0 ? x : fb }
    return {
      maxRetryPerNode: n(cfg.maxRetryPerNode, d.maxRetryPerNode),
      maxUpgrade: n(cfg.maxUpgrade, d.maxUpgrade),
      maxReplan: n(cfg.maxReplan, d.maxReplan),
      maxDepth: n(cfg.maxDepth, d.maxDepth),
      humanFailCount: n(cfg.humanFailCount, d.humanFailCount)
    }
  }

  /**
   * 子节点产出变化后让已聚合的祖先容器失效：executeTree 曾按 failed 子节点也聚合，父/根会永久拿着
   * 缺了失败子结果的旧 merged 值（后续 recover 成功后也不会重新聚合）。这里把 planning/aggregate 祖先
   * 重置为 decomposed 并清空旧 resultValue，下一次 executeTree 会按最新子结果重新汇总。
   */
  invalidateAggregateAncestors(taskId, nodeId) {
    let cur = this.store.getNode(taskId, nodeId) ?? null
    let guard = 0
    while (cur?.parentId && guard++ < Number(this.config.maxDepth ?? 6) + 4) {
      const p = this.store.getNode(taskId, String(cur.parentId))
      if (!p) break
      if (p.status === 'blocked_by_veto' || p.status === 'human_review' || String(p.status ?? '').startsWith('failed')) break
      const kids = this.store.children(taskId, p.id)
      // executor/compute 本身是叶子；只有无执行语义的聚合容器需要重算
      if (kids.length > 0 && p.type !== 'executor' && p.type !== 'compute') {
        this.store.update('nodes', {
          ...p, status: 'decomposed', resultValue: null, quality: null, qualityScore: null, attemptId: null,
          consensus: null, gate2: null
        })
      }
      cur = p
    }
  }

  lastAttempt(taskId, nodeId) {
    return this.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === nodeId).at(-1) ?? null
  }

  /** 当前流水线取消信号（7 处内部调用原持独立信号——父取消/宿主退出时 LLM 调用不取消、白付钱）。
   *  AsyncLocalStorage 隔离——并发双 pipeline（双会话 /cortex）信号不串扰（单槽字段会相互覆盖）。 */
  pipelineAbortSignal() {
    return this._pipelineALS.getStore() ?? new AbortController().signal
  }

  /** 任务级 attempts 按节点分组（review/recover 等热点一次取数，消灭每节点全库扫描）。 */
  attemptsByNode(taskId) {
    const map = new Map()
    for (const a of this.store.query('attempts', (r) => r.taskId === taskId)) {
      if (!map.has(a.nodeId)) map.set(a.nodeId, [])
      map.get(a.nodeId).push(a)
    }
    return map
  }

  attemptCount(taskId, nodeId) {
    return this.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === nodeId).length
  }

  firstFailedNode(taskId) {
    return this.store.taskNodes(taskId).find((n) => n.status === 'failed')?.id ?? null
  }

  // ══════════════════ 部门探针与治理（需求 4.15） ══════════════════
  // 组织模式 = standard（默认，全部逻辑短路 ⇒ 既有行为零变化）| department（下述能力生效）。
  // 探针（部门/方面）承担职责与管辖范围；子Agent = 节点 + 探针归属 + 授权档；治理 = Rule-First 裁决 + 哈希链账本。

  /** 组织模式开关文件（stateDir/organization.json；last-write-wins，运行时可切无需重启）。 */
  organizationFile() {
    return path.join(this.stateDir, 'organization.json')
  }

  /**
   * 读取组织模式：文件优先（运行期开关），否则取配置（cordis 配置可定初始模式），否则标准模式。
   * 文件损坏/非法值一律回退**标准模式**（保守：绝不因坏文件意外开启治理约束）。
   */
  loadOrganization() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.organizationFile(), 'utf8'))
      const mode = raw?.mode === 'department' ? 'department' : 'standard'
      return { mode, updatedAt: raw?.updatedAt ?? null, source: raw?.source ?? 'file' }
    } catch {
      const mode = this.config?.organizationMode === 'department' ? 'department' : 'standard'
      return { mode, updatedAt: null, source: 'config' }
    }
  }

  /**
   * **全局默认**组织模式（`organization.json`，持久化；`setOrganizationMode` 刷新缓存）。
   *
   * 语义变更（本轮）：它不再是"全局开关"，而是**未在任务上声明模式时的默认值**——
   * 模式由主模型按任务选择（`cortex_start.organization_mode` / `cortex_probe action:"mode"`），
   * 控制台不再提供切换按钮。任务级解析一律走 `organizationModeOf(task)`。
   */
  organizationMode() {
    if (!this._org) this._org = this.loadOrganization()
    return this._org.mode
  }

  /**
   * **任务级组织模式解析（唯一口径）**：任务自声明 > 全局默认。
   * 为什么按任务：同一会话里"安全评审"需要治理权与必查证据，"文案润色"不需要——
   * 模式必须是任务属性而不是全局状态，否则并发任务互相污染（一个任务切模式会改变另一个任务的行为）。
   * @param {object|string|null} taskOrId 任务记录或任务 id（null → 全局默认）
   * @returns {'standard'|'department'}
   */
  organizationModeOf(taskOrId = null) {
    const given = typeof taskOrId === 'string' ? null : taskOrId
    const id = typeof taskOrId === 'string' ? taskOrId : taskOrId?.id
    // **以存储为准**：调用方常持有任务快照（拆解前的 task 对象、异步链里的旧引用）——
    // 任务模式被改判后旧快照仍是旧值，按快照判定会出现"改了模式但行为没变"的幽灵 bug
    const task = (id ? this.store.get('tasks', id) : null) ?? given
    const m = task?.organizationMode
    return m === 'department' || m === 'standard' ? m : this.organizationMode()
  }

  /** 任务级模式的来源与理由（面板/工具/CLI 展示"谁选的、为什么"）。 */
  organizationModeInfo(taskOrId = null) {
    const task = typeof taskOrId === 'string' ? this.store.get('tasks', taskOrId) : taskOrId
    const mode = this.organizationModeOf(task)
    return {
      mode,
      source: task?.organizationMode ? (task.organizationModeSource ?? 'model') : 'default',
      reason: task?.organizationMode ? (task.organizationModeReason ?? null) : `全局默认（${this.organizationMode()}）`
    }
  }

  /**
   * 切换**任务级**组织模式（主模型/人工在任务进行中改判）：写入任务记录 + 账本留痕 +
   * 对既有节点补齐归属（切到部门时）；切回 standard 不改写既有节点归属（诚实语义：历史归属是事实）。
   * @param {string} taskId 任务
   * @param {'standard'|'department'} mode 目标模式
   * @param {{by?:string, reason?:string}} [opts]
   */
  setTaskOrganizationMode(taskId, mode, opts = {}) {
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const m = mode === 'department' ? 'department' : 'standard'
    const by = String(opts.by ?? 'model')
    const reason = String(opts.reason ?? '').slice(0, 200)
    // source 口径：主模型（工具/对话）改判记 'model'，人（CLI/控制台/REST）记 'human'
    const source = /model|supervisor|tool/i.test(by) ? 'model' : 'human'
    const patch = { ...task, organizationMode: m, organizationModeSource: source, organizationModeReason: reason || `任务模式改判为 ${m}（${by}）` }
    this.store.update('tasks', patch)
    this.appendLedger({ kind: 'mode', verdict: VERDICTS.PASS, taskId, by, detail: `任务模式 → ${m}${reason ? `：${reason}` : ''}`, mode: m })
    // 切到部门：补齐既有节点归属（未归属的按管辖范围判定；已归属/已冻结的不动）
    let assignments = null
    if (m === 'department') {
      const nodes = this.store.taskNodes(taskId).filter((n) => !n.probe)
      if (nodes.length > 0) assignments = this.assignOrganizationToNodes(patch, nodes)
    }
    this.log.info(`cortex: 任务 ${taskId} 组织模式 → ${m}（${by}）`)
    return { ok: true, taskId, mode: m, source, reason: patch.organizationModeReason, assignments: assignments?.assignments ?? [] }
  }

  /** 切换组织模式（持久化 + 账本留痕）——**只改全局默认**，任务级模式见 setTaskOrganizationMode。 */
  setOrganizationMode(mode, source = 'api') {
    const m = mode === 'department' ? 'department' : 'standard'
    const rec = { mode: m, updatedAt: new Date().toISOString(), source }
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      fs.writeFileSync(this.organizationFile(), JSON.stringify(rec, null, 2), 'utf8')
    } catch (error) {
      throw new Error(`组织模式写入失败: ${error instanceof Error ? error.message : String(error)}`)
    }
    this._org = rec
    // 模式切换是治理面变更：无论开关方向都留痕（审计"谁在何时把模式改成了什么"）
    this.appendLedger({ kind: 'mode', verdict: VERDICTS.PASS, by: source, detail: `组织模式 → ${m}`, mode: m })
    return rec
  }

  /** 探针目录（内置 8 探针 + 自定义；运行期覆盖生效）。 */
  probeCatalog() {
    return probeCatalogOf(this.store.query('probes', () => true))
  }

  /** 探针记录（未找到 → null）。 */
  probeOf(probeId) {
    return probeById(probeId, this.probeCatalog())
  }

  /**
   * 可见工具名（探针白名单解析用）。
   * DSH 0.3 移除了 ctx.tools.schemas()，改由兼容层 toolNamesOf 走 getAll(scope)（root registry 条目；
   * PTC root 下只列 run_code——此时返回 ['run_code']，白名单解析仍可用，不误判为"无工具"）。
   */
  registeredToolNames() {
    try {
      const names = toolNamesOf(this.ctx)
      // 分支：0.3 PTC root 只暴露运行入口 run_code，program bindings 不可枚举——此时不能把 run_code 当作
      // “完整注册表”交给 resolveToolAllow（会把 fallback 里的 web 等可执行静态工具全部收窄掉）；回退静态白名单。
      // 分支：枚举失败/无 unscoped root 时 toolNamesOf 返回 []——不能当成“没有工具”，同样回退静态白名单，
      // 否则部门模式 resolveToolAllow 会把 web/MCP/skill 等静态能力静默丢弃（审计复核发现）。
      if (names.length === 0 || (names.length === 1 && names[0] === 'run_code')) return this.executorAllowListSafe()
      // DSH 0.4 的 preset 工具（skill/web 等）不在宿主根 unscoped 视图中可见，但执行器默认只读预设实际提供；
      // 与静态安全允许集合并，防止部门模式 resolveToolAllow 把 skill/web 当未注册工具静默丢弃。
      return [...new Set([...names, ...this.executorAllowListSafe()])]
    } catch {
      return this.executorAllowListSafe()
    }
  }

  /** 执行器缺省白名单（base + web + skill + mcp + 业务插件）——探针工具上限作用于它（只收紧）。 */
  executorAllowListSafe() {
    try {
      return executorAllowList(this.ctx, this.config.executorPluginToolPrefixes ?? ['tssdp_'], this.config.executorExtraTools)
    } catch {
      return ['read', 'glob', 'grep', 'read_image']
    }
  }

  /**
   * 任务级组织归属（部门模式）：计算任务探针并落库（task.organization）+ 根节点归属标注。
   * 该任务为 standard → null（零写入）。
   */
  assignTaskOrganization(task, rootNode = null) {
    if (this.organizationModeOf(task) !== 'department') return null
    const catalog = this.probeCatalog()
    const t = probeForTask(task, catalog, this.config)
    const probe = probeById(t.probeId, catalog)
    const organization = {
      mode: 'department',
      probe: probe?.id ?? null,
      probeName: probe?.name ?? '',
      matchedBy: t.matchedBy,
      candidates: (t.candidates ?? []).map((c) => ({ probeId: c.probeId, by: c.by }))
    }
    const patched = { ...task, organization }
    this.store.update('tasks', patched)
    task.organization = organization
    if (rootNode && probe) {
      const rootPatch = { ...rootNode, probe: probe.id }
      this.store.update('nodes', rootPatch)
      Object.assign(rootNode, rootPatch)
    }
    return organization
  }

  /**
   * 为一批节点写入探针归属与探针策略（部门模式；**只收紧**）：
   *  - node.probe / node.authority（授权档，clamp 到探针上限）
   *  - node.tool_allow（探针上限 ∩ 节点声明 ∩ 已注册工具；交集为空 → 探针只读地板）
   *  - node.quality_requirement（与探针质量下限取 max——绝不放松）
   *  - node.force_gate2（测试/安全/合规探针强制评估器复核）
   * 该任务为 standard → null（零写入，**不触碰任何节点字段**）。
   * @returns {object|null} {mode, assignments:[...]}
   */
  assignOrganizationToNodes(task, nodes = []) {
    if (this.organizationModeOf(task) !== 'department') return null
    const catalog = this.probeCatalog()
    const registered = this.registeredToolNames()
    const fallbackAllow = this.executorAllowListSafe()
    const assignments = []
    for (const node of nodes) {
      const a = probeForNode(node, task, catalog, this.config)
      const probe = probeById(a.probeId, catalog)
      if (!probe) continue
      const policy = probePolicyOf(probe, node, this.config)
      const tools = resolveToolAllow({ probe, node, registered, fallbackAllow })
      const qualityFloor = Math.max(Number(node.quality_requirement ?? 0) || 0, policy.qualityFloor)
      const patch = {
        ...node,
        probe: probe.id,
        authority: policy.authority,
        tool_allow: tools.toolAllow,
        quality_requirement: qualityFloor,
        ...(policy.forceGate2 ? { force_gate2: true } : {})
      }
      this.store.update('nodes', patch)
      Object.assign(node, patch)
      assignments.push({
        nodeId: node.id, probeId: probe.id, probeName: probe.name, aspect: probe.aspect,
        matchedBy: a.matchedBy, inherited: a.inherited === true,
        authority: policy.authority, authorityLabel: authorityLabel(policy.authority),
        authorityCeiling: policy.authorityCeiling, authorityRaised: policy.authorityRaised === true,
        qualityFloor, forceGate2: policy.forceGate2,
        toolAllow: tools.toolAllow, toolAllowDropped: tools.dropped, toolAllowFloored: tools.floored,
        canVeto: policy.canVeto
      })
    }
    return assignments.length > 0 ? { mode: 'department', assignments } : null
  }

  /** 治理是否生效（**该任务**为部门模式 + 未关闭裁决开关）。task 缺省 → 全局默认模式。 */
  governanceEnabled(task = null) {
    return this.organizationModeOf(task) === 'department' && this.config.governanceVeto !== false
  }

  /** 治理账本行（追加序）。 */
  ledgerRows() {
    return this.store.query('governance', () => true)
  }

  /** 账本完整性校验（哈希链：篡改/断链必被发现）。 */
  ledgerVerify() {
    return verifyChain(this.ledgerRows())
  }

  /**
   * 追加治理账本（哈希链）：hash = sha256(prevHash + 规范化记录)。
   * 只记**状态变更与裁决**（模式切换/裁决/否决冻结/解除/授权变更），不记每次执行——账单量可控。
   */
  appendLedger(rec) {
    if (this.config.governanceLedger === false) return null
    const rows = this.ledgerRows()
    const prev = rows.length > 0 ? String(rows[rows.length - 1].hash ?? GENESIS_HASH) : GENESIS_HASH
    // createdAt **必须显式给出**：store.append 会为缺省记录补 createdAt（默认 now）——
    // 若哈希在补字段之前算，落库记录比哈希输入多一个字段 → 链校验永远失败（实测踩中）
    const at = new Date().toISOString()
    const row = { id: newId('gov'), createdAt: at, at, ...rec }
    row.prevHash = prev
    row.hash = hashChained(prev, row)
    return this.store.append('governance', row)
  }

  /**
   * 单节点治理裁决（Rule-First，纯确定性）：探针策略 + 该节点最新尝试的契约/质量/产出证据。
   * @returns {{policy:object, verdict:object}|null} 无探针归属（非部门模式或历史节点）→ null
   */
  governanceForNode(task, node, attempt = null) {
    const probe = this.probeOf(node?.probe)
    if (!probe) return null
    const policy = probePolicyOf(probe, node, this.config)
    const last = attempt ?? this.lastAttempt(task.id, node.id)
    // 质量证据合并（优先 7 维显式维度：Gate2 原始 dims / 节点评分对象 / 尝试 gate）——
    // 缺失维度不臆造（dimsOf 只取显式字段），故合并顺序不影响"有证据"的判定
    const qualityInput = {
      ...(last?.gate && typeof last.gate === 'object' ? last.gate : {}),
      ...(node?.quality && typeof node.quality === 'object' ? node.quality : {}),
      ...(node?.qualityScore && typeof node.qualityScore === 'object' ? node.qualityScore : {})
    }
    const verdict = vetoCheck({
      node, task, policy, cfg: this.config,
      gate: last?.gate0 ?? null,
      quality: qualityInput,
      result: node?.resultValue ?? null
    })
    return { probe, policy, verdict }
  }

  /**
   * 批量治理裁决（部门模式，幂等：同一尝试只裁决一次）：
   *  - pass → 仅账本留痕（放行）
   *  - review → 账本留痕 + 节点标注"待人工确认"（不冻结，交验收环节人工/主模型确认）
   *  - veto → **fail-closed**：节点置 blocked_by_veto + 按依赖/父子关系递归冻结下游 + 账本留痕
   * @returns {{applied:number, vetoes:Array, reviews:Array, mode:string|null}}
   */
  applyGovernance(taskId, opts = {}) {
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    if (!this.governanceEnabled(task)) return { applied: 0, vetoes: [], reviews: [], mode: this.organizationModeOf(task) }
    const all = this.store.taskNodes(taskId)
    const scope = Array.isArray(opts.nodeIds) && opts.nodeIds.length > 0
      ? all.filter((n) => opts.nodeIds.map(String).includes(String(n.id)))
      : all
    const vetoes = []
    const reviews = []
    let applied = 0
    for (const node of scope) {
      const status = String(node.status ?? '')
      if (status === 'blocked_by_veto') continue // 已冻结：等解除，不重复裁决
      // 只对"已执行完/已产出证据"的节点裁决（pending/planning 无执行证据，裁决必为无证据噪声）：
      // complete/accepted/failed 之外，**conflict/review 也算**——它们是"多投票不一致/待复核"的终态，
      // 同样带着执行证据；漏掉它们会让安全节点的契约违规绕过治理、在验收环节被直接接受（实机踩中）
      if (!['complete', 'accepted', 'failed', 'conflict', 'review'].includes(status)) continue
      const last = this.lastAttempt(taskId, node.id)
      if (!last) continue
      if (node.governance?.attemptId === last.id) continue // 幂等键 = 最新尝试 id
      const g = this.governanceForNode(task, node, last)
      if (!g) continue
      applied += 1
      const gov = {
        verdict: g.verdict.verdict,
        severity: g.verdict.severity,
        reasons: g.verdict.reasons,
        at: new Date().toISOString(),
        by: 'engine',
        attemptId: last.id,
        probeId: node.probe,
        blocked: g.verdict.verdict === VERDICTS.VETO
      }
      if (gov.verdict === VERDICTS.VETO) {
        const frozen = this.freezeFromVeto(task, node, gov)
        gov.frozen = frozen.map((f) => f.nodeId)
        vetoes.push({ nodeId: node.id, probeId: node.probe, reasons: gov.reasons, frozen: gov.frozen })
        // 被否决 = 该探针×模型的一致率违规信号（立即降级依据，安全方向）
        this.recordAuthorityOutcome(task, { ...node, status: 'blocked_by_veto' }, { violated: true })
        // **作废该节点的缓存行**（fail-closed）：被否决的产出不是有效交付物，若留在缓存里，
        // 解除否决后的重跑会直接回放同一份不合格产出 → 再次被否决（"否决永远修不掉"）。
        // 作废后重跑必须真实执行（命中 valid:false 即跳过，见 executor 的 L1 查找）。
        this.invalidateCacheFor(task, node, last)
        // 人工介入：否决是 fail-closed——节点与下游被冻结，**必须有人确认**"解除并继续/维持返工"。
        // 此前只发布事件 + 写账本：无人值守路径（看门狗强制流水线/递归执行里的自动治理）下会话不被唤起，
        // 任务静默停在 blocked_by_veto，用户只能自己去翻面板才发现（本次修复点）。
        this.requireInteraction(INTERACTION_KINDS.VETO_CONFIRM, {
          taskId, nodeId: node.id, probeId: node.probe ?? null, probeName: this.probeOf(node.probe)?.name ?? null,
          detail: (gov.reasons ?? []).map((r) => r?.code ?? r?.detail ?? r).filter(Boolean).join('；').slice(0, 200),
          facts: { frozen: gov.frozen, verdict: gov.verdict },
          dedupeKey: `veto-confirm|${taskId}|${node.id}|-`
        }, { parent: opts.parent ?? null })
      } else if (gov.verdict === VERDICTS.REVIEW) {
        reviews.push({ nodeId: node.id, probeId: node.probe, reasons: gov.reasons })
        this.store.update('nodes', { ...node, governance: gov })
      } else {
        this.store.update('nodes', { ...node, governance: gov })
      }
      this.appendLedger({
        kind: 'verdict', taskId, nodeId: node.id, probeId: node.probe, authority: node.authority ?? null,
        verdict: gov.verdict, severity: gov.severity, reasons: gov.reasons, by: 'engine', attemptId: last.id
      })
      // 事件广播（阶段二）：裁决/否决 → 订阅探针派生待办（安全/合规关注否决，测试关注完成，知识关注沉淀）
      this.publishEvent(gov.verdict === VERDICTS.VETO ? EVENT_KINDS.VETO : EVENT_KINDS.VERDICT, {
        taskId, nodeId: node.id, probeId: node.probe ?? null, verdict: gov.verdict,
        detail: `${node.probe ?? '未归属'} 裁决 ${gov.verdict}${gov.reasons?.[0]?.code ? `（${gov.reasons[0].code}）` : ''}`
      })
    }
    // 跨探针冲突自动仲裁（阶段二）：同任务内多探针裁决对立时按规则顺序裁决，分歧过大升级人工
    const arbitration = vetoes.length > 0 || reviews.length > 0 ? this.resolveArbitration(taskId, opts.parent ?? null) : { resolved: [], escalated: [], winner: null }
    // 任务终态事件：全部叶子产出且无待办 → 通知"可验收"（需求/合规/知识关心任务终态）
    const leaves = all.filter((n) => n.type !== 'planning')
    const terminal = leaves.length > 0 && leaves.every((n) => ['complete', 'accepted', 'failed', 'conflict', 'review', 'blocked_by_veto'].includes(n.status))
    if (terminal) {
      this.publishEvent(EVENT_KINDS.TASK_TERMINAL, {
        taskId, detail: `任务叶子全部进入终态（${leaves.length} 个）——可验收/需处置`
      })
    }
    return { applied, vetoes, reviews, arbitration, mode: 'department' }
  }

  /**
   * 作废某节点写入的缓存行（治理否决后调用）：把该节点在**本任务**写的缓存行标记 `valid:false`，
   * 使解除否决后的重跑真实执行（executor 的 L1 查找跳过 valid:false）。
   *
   * 匹配口径（两种并存，兼容新旧行）：
   *  ① 行上带 nodeId 且 taskId 命中（新行直接可定位）；
   *  ② 用节点 + 本次尝试的模型版本重算缓存 key（旧行无 nodeId 也能命中）。
   * 只标 `valid:false` 而不删行：缓存是追加型账本，保留"曾被作废"的痕迹（审计可回看）。
   * @param {object} task 任务
   * @param {object} node 被否决节点
   * @param {object|null} attempt 本次裁决对应的尝试（取模型版本）
   * @returns {number} 作废行数
   */
  invalidateCacheFor(task, node, attempt = null) {
    try {
      const modelId = attempt?.model ?? node.finalModel ?? null
      const modelVersion = modelId ? (this.model(modelId)?.version ?? modelId) : 'none'
      const key = cacheKey(node, this.config.promptVersion, modelVersion, this.config.knowledgeVersion)
      let count = 0
      for (const row of this.store.query('cache', (r) => r.taskId === task?.id && (r.nodeId === node.id || r.key === key))) {
        if (row.valid === false) continue
        this.store.update('cache', { ...row, valid: false, invalidatedAt: new Date().toISOString(), invalidatedReason: 'governance-veto' })
        count += 1
      }
      if (count > 0) this.log.warn(`cortex: 治理否决 ${task?.id ?? '-'}/${node.id} → 作废缓存 ${count} 行（重跑必须真实执行）`)
      return count
    } catch (error) {
      // 作废失败不阻断治理（仅记日志）：极端情况下回退到"重跑可能回放旧产出"，由下一次否决再次纠偏
      this.log.warn(`cortex: 缓存作废失败（${node?.id ?? '-'}）：${error instanceof Error ? error.message : String(error)}`)
      return 0
    }
  }

  /**
   * 否决冻结（fail-closed）：被否决节点置 blocked_by_veto；下游（依赖者 + 子节点，传递）一律冻结。
   * 已完成的下游不改写状态（已完成是既成事实，改写会让报表失真）——只在账本记录"未被冻结"。
   * @returns {Array<{nodeId:string, status:string, kept:boolean}>} 冻结明细
   */
  freezeFromVeto(task, node, gov) {
    const all = this.store.taskNodes(task.id)
    const root = String(node.id)
    const frozen = []
    const terminal = ['complete', 'accepted', 'failed', 'replaced', 'human_review']
    for (const id of downstreamOf(all, root)) {
      const n = this.store.getNode(task.id, id)
      if (!n) continue
      if (terminal.includes(String(n.status ?? ''))) {
        frozen.push({ nodeId: id, status: n.status, kept: true })
        continue
      }
      const patch = {
        ...n, status: 'blocked_by_veto', blockedBy: root, blockedAt: new Date().toISOString(),
        failureType: null, failureReason: null
      }
      this.store.update('nodes', patch)
      frozen.push({ nodeId: id, status: 'blocked_by_veto', kept: false })
      this.appendLedger({
        kind: 'freeze', taskId: task.id, nodeId: id, probeId: n.probe ?? null, verdict: VERDICTS.VETO,
        by: 'engine', upstream: root, reasons: gov.reasons
      })
    }
    const cur = this.store.getNode(task.id, root) ?? node
    const patchRoot = {
      ...cur, governance: gov,
      // 失败节点保持 failed（诚实：它确实是失败的执行）；其余（complete/accepted）转冻结
      ...(cur.status === 'failed' ? {} : { status: 'blocked_by_veto', blockedAt: new Date().toISOString() })
    }
    this.store.update('nodes', patchRoot)
    frozen.unshift({ nodeId: root, status: patchRoot.status, kept: false })
    return frozen
  }

  /**
   * 账本维护：按类别清除条目并**重建哈希链**（显式维护动作——验证期痕迹清理、误记行补救）。
   *
   * 为什么必须重建链而不是只删行：hash = sha256(prevHash + 记录)，删除中间行会让后续行的 prevHash
   * 悬空 → 链校验永久失败（把"维护"变成"疑似篡改"，报表/控制台会一直报完整性异常）。
   * 重建后在链尾**补记一条 purge 行**，使"谁在何时清了什么类别、多少条、为什么"仍可审计
   * （维护动作本身进账本，而不是静默改历史）。
   * @param {{kinds?:string|string[], by?:string, reason?:string}} [opts] 默认清理模式切换记录（kind=mode）
   */
  purgeLedger(opts = {}) {
    const list = Array.isArray(opts.kinds) ? opts.kinds : (opts.kinds != null ? [opts.kinds] : ['mode'])
    const set = new Set(list.map((k) => String(k)))
    // '*' = 清空账本（重置治理审计面；维护动作本身仍会补记一行，故清空后账本不是"空白无痕"）
    const all = set.has('*')
    const by = String(opts.by ?? 'human')
    const reason = String(opts.reason ?? '').slice(0, 200)
    const rows = this.ledgerRows()
    const remove = all ? rows : rows.filter((r) => set.has(String(r.kind ?? '')))
    if (remove.length === 0) return { ok: true, removed: 0, kept: rows.length, chain: this.ledgerVerify(), entry: null }
    this.store.removeWhere('governance', (r) => all || set.has(String(r.kind ?? '')))
    // 重建链（保持原顺序）：逐行重算 prevHash/hash 并原位更新。
    // 迭代**快照**（不是 live 数组）：原位更新会在迭代过程中替换元素，快照让"读到的一定是重建前那一行"
    const kept = this.ledgerRows().slice()
    let prev = GENESIS_HASH
    for (const row of kept) {
      const next = { ...row }
      delete next.hash
      next.prevHash = prev
      next.hash = hashChained(prev, next)
      this.store.update('governance', next)
      prev = next.hash
    }
    // 原位更新会按 id 追加行（last-write-wins）→ 终态压缩回"一实体一行"，避免文件无谓膨胀
    this.store.compactFull('governance')
    const entry = this.appendLedger({
      kind: 'purge', verdict: VERDICTS.PASS, by,
      detail: `清理 ${remove.length} 条账本记录（类别 ${all ? '全部' : [...set].join('/')}）${reason ? '：' + reason : ''}`,
      removedKinds: all ? ['*'] : [...set], removed: remove.length, kept: rows.length - remove.length
    })
    return { ok: true, removed: remove.length, kept: rows.length - remove.length, chain: this.ledgerVerify(), entry: entry?.id ?? null }
  }

  /**
   * 授权档重置（治理维护）：清除探针 × 模型的一致率/档位状态，回到默认档。
   * 用途：验证/演练后清场（一次事故的降级不该长期跟随生产探针），或事故后重新挣得自主权。
   * 同样是显式维护动作——补记一条账本行，避免"状态被静默改写"。
   * @param {{probeId?:string, modelId?:string, by?:string, reason?:string}} [opts] 缺省清空全部授权档
   */
  resetAuthority(opts = {}) {
    const probeId = opts.probeId ? String(opts.probeId) : null
    const modelId = opts.modelId ? String(opts.modelId) : null
    const rows = this.authorityRows()
    const hit = rows.filter((r) => (!probeId || String(r.probeId ?? '') === probeId) && (!modelId || String(r.modelId ?? '') === modelId))
    if (hit.length === 0) return { ok: true, removed: 0, remaining: rows.length, entry: null }
    this.store.removeWhere('authority', (r) => (!probeId || String(r.probeId ?? '') === probeId) && (!modelId || String(r.modelId ?? '') === modelId))
    const entry = this.appendLedger({
      kind: 'authority-reset', verdict: VERDICTS.PASS, by: String(opts.by ?? 'human'), probeId,
      detail: `重置授权档 ${hit.length} 条${probeId ? `（探针 ${probeId}${modelId ? ' × ' + modelId : ''}）` : '（全部）'}${opts.reason ? '：' + String(opts.reason).slice(0, 150) : ''}`
    })
    return { ok: true, removed: hit.length, remaining: rows.length - hit.length, entry: entry?.id ?? null }
  }

  /**
   * 人工/主模型显式否决（危险动作收敛为单一实现——工具 action:veto 与 cortex_review 的
   * `next_action:'veto'` 共用，避免两处冻结逻辑漂移）：冻结节点与下游 + 账本留痕 + 授权档违规信号。
   * @returns {{frozen:string[], reasons:Array}}
   */
  applyManualVeto(task, node, opts = {}) {
    // 非部门模式（该任务）不做冻结（blocked_by_veto 是部门模式的状态类；在标准模式下冻结会让界面/报表口径无对应语义）
    if (this.organizationModeOf(task) !== 'department') return { frozen: [], reasons: [], skipped: 'mode-standard' }
    const reason = String(opts.reason ?? '').slice(0, 300) || '人工否决'
    const by = String(opts.by ?? 'supervisor')
    const gov = {
      verdict: VERDICTS.VETO, severity: SEVERITY.HIGH, blocked: true,
      reasons: [{ code: String(opts.reasonCode ?? 'manual-veto'), severity: SEVERITY.HIGH, detail: reason }],
      at: new Date().toISOString(), by, probeId: node.probe ?? null
    }
    const frozen = this.freezeFromVeto(task, node, gov)
    gov.frozen = frozen.map((f) => f.nodeId)
    this.store.update('nodes', { ...(this.store.getNode(task.id, node.id) ?? node), governance: gov })
    this.appendLedger({
      kind: 'verdict', taskId: task.id, nodeId: node.id, probeId: node.probe ?? null,
      verdict: VERDICTS.VETO, severity: SEVERITY.HIGH, reasons: gov.reasons, by
    })
    this.recordAuthorityOutcome(task, { ...node, status: 'blocked_by_veto' }, { violated: true })
    // 阶段二：人工/主模型否决同样是"发生了什么"，须广播给订阅探针（安全确认冻结范围、合规确认影响面、
    // 发布暂停、研发返工）——此前仅治理裁决路径发事件，手动否决静默、订阅方拿不到待办。
    this.publishEvent(EVENT_KINDS.VETO, {
      taskId: task.id, nodeId: node.id, probeId: node.probe ?? null, verdict: VERDICTS.VETO,
      detail: `${by} 否决 ${node.id}：${reason}（冻结 ${gov.frozen.length} 个节点含下游）`
    })
    return { frozen: gov.frozen, reasons: gov.reasons }
  }

  /**
   * 解冻（显式解除否决）：仅能由主模型或人工发起（工具/控制台/CLI，全部留痕）。
   * 解除后**不静默变成功**——节点回 failed 交恢复链重做，下游回 pending 重新调度（诚实状态机）。
   * @returns {{ok:boolean, reason?:string, unfrozen:string[], nodeId:string}}
   */
  liftVeto(taskId, nodeId, opts = {}) {
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const node = this.store.getNode(taskId, nodeId)
    if (!node) throw new Error(`node not found: ${nodeId}`)
    const vetoed = node.status === 'blocked_by_veto' || node.governance?.verdict === VERDICTS.VETO
    if (!vetoed) return { ok: false, reason: 'not-vetoed', unfrozen: [], nodeId }
    const by = String(opts.by ?? 'human')
    const reason = String(opts.reason ?? '').slice(0, 300)
    const at = new Date().toISOString()
    const lift = {
      ...(node.governance ?? {}), verdict: VERDICTS.PASS, blocked: false,
      liftedAt: at, liftedBy: by, liftReason: reason || '人工复核通过'
    }
    const patch = {
      ...node,
      status: node.status === 'blocked_by_veto' ? 'failed' : node.status,
      governance: lift,
      failureType: FAILURE_TYPES.QUALITY_FAILURE,
      failureReason: `否决已由 ${by} 解除：${reason || '人工复核通过'}（节点交恢复链重做）`
    }
    this.store.update('nodes', patch)
    // 下游解冻：仅解冻本节点直接冻结者（blockedBy === nodeId）→ 回 pending 由执行链重新调度；
    // 传递冻结的节点 blockedBy 均指向同一 root，故一次解除即全部恢复（避免"解一半"）
    const unfrozen = []
    for (const n of this.store.taskNodes(taskId)) {
      if (n.status !== 'blocked_by_veto' || String(n.blockedBy ?? '') !== String(nodeId)) continue
      const p = { ...n, status: 'pending', blockedBy: null, blockedAt: null, failureType: null, failureReason: null }
      this.store.update('nodes', p)
      unfrozen.push(n.id)
    }
    this.appendLedger({
      kind: 'veto-lift', taskId, nodeId, probeId: node.probe ?? null, verdict: VERDICTS.PASS,
      by, reason: reason || null, unfrozen
    })
    this.publishEvent(EVENT_KINDS.LIFT, {
      taskId, nodeId, probeId: node.probe ?? null, verdict: VERDICTS.PASS,
      detail: `${by} 解除否决（${reason || '人工复核通过'}），解冻下游 ${unfrozen.length} 个`
    })
    return { ok: true, unfrozen, nodeId, by, reason: reason || null }
  }

  /** 授权档记录键：探针 × 模型（同一探针下不同模型各自挣得自主权；能力维度入档供观测）。 */
  authorityKey(probeId, modelId) {
    return `${String(probeId ?? '')}|${String(modelId ?? 'any')}`
  }

  authorityRows() {
    return this.store.query('authority', () => true)
  }

  /** 某键的当前授权档（无记录 → 默认档/零连续/零样本）。 */
  authorityRecord(key) {
    const row = this.authorityRows().filter((r) => r.id === key).pop() ?? null
    return {
      level: row?.level ?? DEFAULT_AUTHORITY,
      streak: Number(row?.streak ?? 0) || 0,
      samples: Number(row?.samples ?? 0) || 0,
      arf: row?.arf ?? null,
      updatedAt: row?.updatedAt ?? null,
      lastViolationKey: row?.lastViolationKey ?? null
    }
  }

  /**
   * 授权档回写（挣得自主权）：ARF = 决策一致率（首轮通过/验收一致/校准收敛，由既有 rows 派生）。
   * 违规（否决命中/人工翻盘/硬失败）→ **立即降级**；连续达标 → 升级；绝不越过探针上限。
   *
   * 违规**按事件幂等**：同一次事故会被治理裁决与验收两个环节各观测一次（同一节点同一尝试）——
   * 若不判重就会"一次事故降两档"。更极端的实机情形：一次事故冻结了同探针的多个节点（安全/汇总），
   * 按"任务:节点:尝试"仍会连降到 P0；故违规键取 **任务:探针**：一次事故对该探针最多降一级。
   * （升级仍由 ARF 连续达标驱动，降级只由事故驱动——安全方向永远生效。）
   */
  recordAuthorityOutcome(task, node, opts = {}) {
    if (this.organizationModeOf(task) !== 'department') return null
    const probe = this.probeOf(node?.probe)
    if (!probe) return null
    const modelId = node.finalModel ?? node.model ?? null
    const key = this.authorityKey(probe.id, modelId)
    const prev = this.authorityRecord(key)
    const violationKey = opts.violationKey ?? (opts.violated === true ? `${task.id}:${probe.id}` : null)
    if (opts.violated === true && violationKey && prev.lastViolationKey === violationKey) {
      return { ...prev, probeId: probe.id, modelId, direction: 'hold', reason: 'duplicate-violation', skipped: true }
    }
    const attempts = this.store.query('attempts', (a) => a.taskId === task.id)
    const decisions = this.store.query('decisions', (d) => d.taskId === task.id)
    const signals = outcomeSignalsOf(node, attempts, decisions)
    const arf = arfOf(signals, this.config)
    const ceiling = authorityCeilingOf(probe, this.config)
    const next = nextAuthority({
      level: prev.level, arf, streak: prev.streak,
      violated: opts.violated === true, ceiling, cfg: this.config
    })
    const rec = {
      id: key, probeId: probe.id, modelId,
      capability: Array.isArray(node.capabilities) ? node.capabilities[0] ?? null : null,
      level: next.level, previousLevel: prev.level, arf, signals,
      streak: next.streak, direction: next.direction, reason: next.reason,
      samples: prev.samples + 1, updatedAt: new Date().toISOString(),
      lastViolationKey: violationKey ?? prev.lastViolationKey ?? null
    }
    this.store.append('authority', rec)
    if (next.level !== prev.level) {
      this.appendLedger({
        kind: 'authority', taskId: task.id, nodeId: node.id ?? null, probeId: probe.id,
        verdict: VERDICTS.PASS, authority: next.level, previousAuthority: prev.level,
        by: 'engine', reason: next.reason, arf, modelId
      })
      // 事件广播（阶段二）：授权变更 → 订阅探针各自派生待办（如运维关注降级、知识沉淀升级经验）
      this.publishEvent(EVENT_KINDS.AUTHORITY_CHANGED, {
        taskId: task.id, nodeId: node.id ?? null, probeId: probe.id, verdict: VERDICTS.PASS,
        detail: `${probe.name} 授权档 ${prev.level} → ${next.level}（${next.reason}）`
      })
    }
    return rec
  }

  /** 授权档列表（控制台/工具展示：探针 × 模型 + 当前档位/一致率/连续达标/上限）。 */
  authorityList() {
    const catalog = this.probeCatalog()
    const rows = this.authorityRows()
    const keys = new Map()
    for (const r of rows) keys.set(r.id, r)
    const out = []
    for (const p of catalog) {
      const recs = [...keys.values()].filter((r) => r.probeId === p.id)
      if (recs.length === 0) {
        out.push({
          probeId: p.id, probeName: p.name, modelId: null,
          level: clampAuthority(p.policy.defaultAuthority, authorityCeilingOf(p, this.config)),
          ceiling: authorityCeilingOf(p, this.config), arf: null, streak: 0, samples: 0, updatedAt: null,
          levelLabel: authorityLabel(clampAuthority(p.policy.defaultAuthority, authorityCeilingOf(p, this.config)))
        })
        continue
      }
      for (const r of recs) {
        out.push({
          probeId: p.id, probeName: p.name, modelId: r.modelId ?? null,
          level: r.level ?? DEFAULT_AUTHORITY, previousLevel: r.previousLevel ?? null,
          ceiling: authorityCeilingOf(p, this.config),
          levelLabel: authorityLabel(r.level ?? DEFAULT_AUTHORITY),
          arf: r.arf ?? null, streak: r.streak ?? 0, samples: r.samples ?? 0,
          direction: r.direction ?? null, reason: r.reason ?? null, updatedAt: r.updatedAt ?? null
        })
      }
    }
    return out
  }

  /** 派遣计划（部门模式）：就绪叶子的优先级排序（象限 → 加权 → 原序）+ 跨部门聚合 + 范围门排除项。 */
  dispatchPlan(taskId) {
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const nodes = this.store.taskNodes(taskId)
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    const closed = ['complete', 'accepted', 'replaced', 'decomposed', 'failed', 'human_review', 'conflict', 'review', 'blocked_by_veto']
    const open = nodes.filter((n) => n.type === 'executor' && !closed.includes(String(n.status ?? '')))
    const order = priorityOrderOf(open, { attempts, task, successRateOf: (m) => this.sourceReliability(m, task.profile?.task_type) })
    const excluded = []
    for (const n of nodes) {
      if (n.type !== 'executor' && n.type !== 'aggregate') continue
      const gate = scopeGateOf(n, task)
      if (!gate.allowed) excluded.push({ nodeId: n.id, reason: gate.reason })
    }
    return { taskId, order, ranking: probeRankingOf(order), excluded }
  }

  /**
   * 探针维度指标（控制台「部门」面板 / 报表）：每探针健康度 + 全局治理计数 + 账本完整性。
   * 只统计真实行（无样本 → null/0），不臆造。
   */
  probeMetrics(taskId = null) {
    const mode = this.organizationModeOf(taskId)
    const nodes = taskId ? this.store.taskNodes(taskId) : this.store.query('nodes', () => true)
    const attempts = taskId ? this.store.query('attempts', (a) => a.taskId === taskId) : this.store.query('attempts', () => true)
    const usage = taskId ? this.store.query('usage', (u) => u.taskId === taskId) : this.store.query('usage', () => true)
    const ledgerAll = this.ledgerRows()
    const ledger = taskId ? ledgerAll.filter((g) => g.taskId === taskId) : ledgerAll
    const catalog = this.probeCatalog()
    // ROI（阶段二"跨部门组合排序含 ROI 口径"）：按探针聚合节点回报率（价值×成功率÷成本）
    const srOf = (m) => this.sourceReliability(m, taskId ? this.store.get('tasks', taskId)?.profile?.task_type : null)
    const roiByProbe = new Map()
    for (const n of nodes) {
      if (!n.probe) continue
      const r = roiOf(n, attempts, taskId ? this.store.get('tasks', taskId) : null, srOf)
      const rec = roiByProbe.get(n.probe) ?? { sum: 0, n: 0 }
      rec.sum += r.roi
      rec.n += 1
      roiByProbe.set(n.probe, rec)
    }
    const probes = catalog.map((p) => {
      const health = probeHealthOf(p.id, { nodes, attempts, usage, ledger })
      const roi = roiByProbe.get(p.id)
      const task = taskId ? this.store.get('tasks', taskId) : null
      // 阶段二硬配额：仅任务视图下给出该探针的预算用量（全局视图无单一任务预算，恒 null——不臆造数字）
      const budget = task ? this.probeBudgetState(task, p.id) : null
      return {
        probeId: p.id, name: p.name, aspect: p.aspect, status: p.status, builtin: p.builtin,
        scope: p.scope, qualityFloor: p.policy.qualityFloor, maxAuthority: p.policy.maxAuthority,
        canVeto: p.policy.canVeto, forceGate2: p.policy.forceGate2,
        toolAllowCeiling: p.policy.toolAllowCeiling,
        budgetShare: p.policy.budgetShare, subscriptions: subscriptionOf(p),
        roi: roi && roi.n > 0 ? Math.round((roi.sum / roi.n) * 10000) / 10000 : null,
        budget,
        ...health,
        authorityLabel: authorityLabel(DEFAULT_AUTHORITY)
      }
    })
    // 探针**参与度**（按任务筛选的依据）：该任务实际归属到本探针的节点数 > 0 → 参与。
    // 用途：部门面板默认只列"本次任务用到的探针"（任务类型/领域/能力决定用哪几个，不必把 8 个全铺开），
    // 其余折叠；任务视图下同时给出 scopeHit（管辖范围是否命中该任务画像——解释"为何是它们"）。
    const taskProfile = taskId ? (this.store.get('tasks', taskId)?.profile ?? null) : null
    const scopedIds = new Set()
    if (taskId) {
      for (const p of catalog) {
        const sc = p.scope ?? {}
        if ((sc.taskTypes ?? []).includes(String(taskProfile?.task_type ?? ''))) scopedIds.add(p.id)
        else if ((sc.domains ?? []).includes(String(taskProfile?.domain ?? ''))) scopedIds.add(p.id)
        else if ((sc.capabilities ?? []).some((c) => (taskProfile?.capability ?? []).includes(c))) scopedIds.add(p.id)
      }
    }
    for (const p of probes) {
      p.inTask = p.nodes > 0
      p.scopeHit = taskId ? scopedIds.has(p.probeId) : null
    }
    const totals = {
      nodes: nodes.filter((n) => n.probe).length,
      assigned: nodes.filter((n) => n.probe).length,
      unassigned: nodes.filter((n) => !n.probe).length,
      blocked: nodes.filter((n) => n.status === 'blocked_by_veto').length,
      vetoes: ledger.filter((g) => g.kind === 'verdict' && g.verdict === VERDICTS.VETO).length,
      reviews: ledger.filter((g) => g.kind === 'verdict' && g.verdict === VERDICTS.REVIEW).length,
      passes: ledger.filter((g) => g.kind === 'verdict' && g.verdict === VERDICTS.PASS).length,
      humanRequired: ledger.filter((g) => g.kind === 'verdict' && (g.reasons ?? []).some((r) => r.code === REASON_CODES.HIGH_RISK_HUMAN)).length,
      lifts: ledger.filter((g) => g.kind === 'veto-lift').length,
      authorityChanges: ledger.filter((g) => g.kind === 'authority').length,
      // 阶段二计数：对抗复核命中 / 仲裁 / 待批 / 待办意图
      adversarial: ledger.filter((g) => g.kind === 'adversarial').length,
      adversarialChallenges: ledger.filter((g) => g.kind === 'adversarial' && g.verdict === VERDICTS.VETO).length,
      arbitrations: ledger.filter((g) => g.kind === 'arbitration').length,
      approvalsPending: ledger.filter((g) => g.kind === 'approval-requested').length - ledger.filter((g) => g.kind === 'approval').length,
      intentsOpen: this.intentsApi('stats', {}).open
    }
    return {
      mode,
      probeCount: catalog.length,
      activeProbeCount: catalog.filter((p) => p.status === 'active').length,
      probes,
      totals,
      authority: this.authorityList(),
      ledger: ledger.slice(-50).reverse(),
      chain: verifyChain(ledgerAll),
      matrix: responsibilityMatrix(catalog),
      coverage: responsibilityCoverage(nodes, catalog)
    }
  }

  /**
   * 探针/治理 API（工具/控制台/CLI 共用单一入口）：action 白名单 + 明确错误（绝不静默成功）。
   * actions: list | show | add | enable | disable | policy | assign | authority | authority-reset |
   *          ledger | ledger-purge | dispatch | metrics | veto | lift | verify | approve |
   *          intents | intent-ack | intent-resolve | subscriptions | roi
   * 关键操作（veto/lift/authority→P4）经 `criticalGate`：reason 必填、必要时挂起待人工审批（fail-closed）。
   * 注意：`approve` 委托 `approveCritical`（**异步**）——调用方须 await（其余动作恒同步返回）。
   */
  probeApi(action, args = {}) {
    const id = String(args.probe_id ?? args.probeId ?? '').trim()
    switch (action) {
      // 组织模式：**任务级优先**（主模型按任务选择）——带 task_id 改该任务，不带则改全局默认（运维/CLI）
      case 'mode': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        const mode = String(args.mode ?? '').trim().toLowerCase()
        if (mode === 'auto') {
          const task = taskId ? this.store.get('tasks', taskId) : null
          if (!task) return { ok: false, error: 'mode=auto 需要 task_id（按该任务画像推断）' }
          const inferred = inferOrganizationMode(task, this.probeCatalog(), this.config)
          // 分支：auto 推断落到 department 也是治理面变更——与显式切 department 同一审批门；
          // 推断理由可作 reason（自动路径无需调用方凭空补理由），但未批准前不生效。
          if (inferred.mode === 'department' && args.approved !== true) {
            const g = this.criticalGate('mode', { ...args, mode: 'department', reason: args.reason || `auto：${inferred.reason}` }, { task, parent: args.parent ?? null })
            if (!g.ok) return g
          }
          return {
            ok: true,
            ...this.setTaskOrganizationMode(taskId, inferred.mode, { by: args.by ?? 'model', reason: `auto：${inferred.reason}` }),
            autoReason: inferred.reason,
            difficulty: inferred.difficulty,
            difficultyParts: inferred.parts
          }
        }
        if (mode !== 'standard' && mode !== 'department') {
          return { ok: false, error: `非法 mode: ${mode || '缺失'}（允许 standard|department|auto）` }
        }
        if (mode === 'department' && args.approved !== true) {
          const task = taskId ? this.store.get('tasks', taskId) : null
          if (taskId && !task) return { ok: false, error: `task not found: ${taskId}` }
          // 分支：governance.criticalOpGate 声明 mode→department 须人工审批，但旧 probeApi 从未调用
          // criticalGate——切换立即生效且空 reason 也通过（fail-closed 失守）。显式切 department 必须过门。
          const g = this.criticalGate('mode', { ...args, mode }, { task, parent: args.parent ?? null })
          if (!g.ok) return g
        }
        if (taskId) return { ok: true, ...this.setTaskOrganizationMode(taskId, mode, { by: args.by ?? 'model', reason: args.reason }) }
        const rec = this.setOrganizationMode(mode, args.by ?? 'api')
        return { ok: true, mode: rec.mode, scope: 'default', updatedAt: rec.updatedAt }
      }
      case 'list':
      case 'metrics':
        return { ok: true, ...this.probeMetrics(args.task_id ?? args.taskId ?? null) }
      case 'intents':
        return this.intentsApi('list', args)
      case 'intent-ack':
        return this.intentsApi('ack', args)
      case 'intent-resolve':
        return this.intentsApi('resolve', args)
      case 'subscriptions':
        return this.intentsApi('subscriptions', args)
      // 人工介入需求（跨模式）：待答问题列表 / 认领 / 关闭——答复后由主模型照建议动作继续
      case 'interactions':
      case 'interaction-list':
        return this.interactionsApi('list', args)
      case 'interaction-ack':
        return this.interactionsApi('ack', args)
      case 'interaction-resolve':
        return this.interactionsApi('resolve', args)
      case 'roi': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        if (!this.store.get('tasks', taskId)) return { ok: false, error: `task not found: ${taskId}` }
        return this.roiView(taskId)
      }
      case 'approve': {
        const requestId = String(args.request_id ?? args.requestId ?? args.id ?? '')
        if (!requestId) return { ok: false, error: 'request_id 必填（待批请求 id）' }
        return this.approveCritical(requestId, { by: args.by ?? 'human', note: args.note ?? '' }, args.parent ?? null)
      }
      case 'show': {
        const probe = this.probeOf(id)
        if (!probe) return { ok: false, error: `probe not found: ${id}` }
        const metrics = this.probeMetrics(args.task_id ?? args.taskId ?? null)
        return {
          ok: true,
          probe,
          health: metrics.probes.find((p) => p.probeId === probe.id) ?? null,
          roles: responsibilityMatrix(this.probeCatalog()).map((row) => ({ activity: row.activity, name: row.name, role: row.roles[probe.id] ?? null })),
          authority: metrics.authority.filter((a) => a.probeId === probe.id),
          ledger: metrics.ledger.filter((g) => g.probeId === probe.id).slice(0, 20)
        }
      }
      case 'add': {
        const name = String(args.name ?? '').trim()
        if (!name) return { ok: false, error: 'name 必填（探针/部门名）' }
        const rawId = String(args.id ?? slugOf(name) ?? '').trim().toLowerCase()
        if (!rawId) return { ok: false, error: '无法生成合法探针 id（请显式给 probe_id）' }
        if (this.probeOf(rawId)) return { ok: true, existing: true, probeId: rawId, note: '探针已存在（只增不改不删）' }
        // 自定义探针：身份 + 管辖范围（task_types/domains/capabilities/keywords 至少一项，否则永远无法归属）
        const scope = {
          taskTypes: toStrList(args.task_types ?? args.taskTypes),
          domains: toStrList(args.domains),
          capabilities: toStrList(args.capabilities),
          keywords: toStrList(args.keywords)
        }
        if (!scope.taskTypes.length && !scope.domains.length && !scope.capabilities.length && !scope.keywords.length) {
          return { ok: false, error: '管辖范围不能为空（task_types/domains/capabilities/keywords 至少一项）' }
        }
        const rec = {
          id: rawId, name, aspect: String(args.aspect ?? '').slice(0, 300), builtin: false,
          status: 'active', scope, policy: args.policy && typeof args.policy === 'object' ? args.policy : {},
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString()
        }
        this.store.append('probes', rec)
        this.appendLedger({ kind: 'probe', verdict: VERDICTS.PASS, probeId: rawId, by: String(args.by ?? 'api'), detail: `新增探针 ${name}` })
        return { ok: true, probeId: rawId, probe: normalizeProbe(rec, null) }
      }
      case 'enable':
      case 'disable': {
        const probe = this.probeOf(id)
        if (!probe) return { ok: false, error: `probe not found: ${id}` }
        const status = action === 'enable' ? 'active' : 'paused'
        // 内置探针身份不可改，但**运行期状态**可改（启停）——同 id 记录 last-write-wins 覆盖
        const prev = this.store.query('probes', (r) => String(r.id ?? '') === id).pop() ?? {}
        this.store.append('probes', { ...prev, id, status, updatedAt: new Date().toISOString(), updatedBy: String(args.by ?? 'api') })
        this.appendLedger({ kind: 'probe', verdict: VERDICTS.PASS, probeId: id, by: String(args.by ?? 'api'), detail: `${status === 'active' ? '启用' : '停用'}探针 ${probe.name}` })
        return { ok: true, probeId: id, status }
      }
      case 'policy': {
        const probe = this.probeOf(id)
        if (!probe) return { ok: false, error: `probe not found: ${id}` }
        const policy = args.policy && typeof args.policy === 'object' ? args.policy : null
        if (!policy) return { ok: false, error: 'policy 必填（对象）' }
        const prev = this.store.query('probes', (r) => String(r.id ?? '') === id).pop() ?? {}
        // 键值合并：`null` = **撤销该覆盖键**（回到默认份额），而不是写一个 0/空值——
        // 否则一旦临时提高过份额就再也回不到"未设置"（0 与"未设置"在下游语义不同：0 → 取默认份额）
        const merged = { ...(prev.policy ?? {}) }
        for (const [k, v] of Object.entries(policy)) {
          if (v === null) delete merged[k]
          else merged[k] = v
        }
        this.store.append('probes', { ...prev, id, policy: merged, updatedAt: new Date().toISOString(), updatedBy: String(args.by ?? 'api') })
        this.appendLedger({ kind: 'probe-policy', verdict: VERDICTS.PASS, probeId: id, by: String(args.by ?? 'api'), detail: `策略调整: ${Object.entries(policy).map(([k, v]) => (v === null ? `撤销 ${k}` : k)).join('、')}` })
        return { ok: true, probeId: id, policy: this.probeOf(id).policy }
      }
      case 'assign': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        const task = this.store.get('tasks', taskId)
        if (!task) return { ok: false, error: `task not found: ${taskId}` }
        const nodes = this.store.taskNodes(taskId)
        const targets = args.node_id || args.nodeId
          ? nodes.filter((n) => String(n.id) === String(args.node_id ?? args.nodeId))
          : nodes
        if (targets.length === 0) return { ok: false, error: `node not found: ${args.node_id ?? args.nodeId}` }
        // 任务为 standard 模式时归属不生效（治理不介入）——明确报错并给出改判入口，而不是静默改字段
        if (this.organizationModeOf(task) !== 'department') {
          return { ok: false, error: `任务 ${taskId} 当前为 standard 模式（归属/授权/治理不介入）——先 cortex_probe action:"mode" {task_id, mode:"department"} 再归属` }
        }
        const probe = id ? this.probeOf(id) : null
        if (id && !probe) return { ok: false, error: `probe not found: ${id}` }
        const catalog = this.probeCatalog()
        const registered = this.registeredToolNames()
        const fallbackAllow = this.executorAllowListSafe()
        const assignments = []
        for (const n of targets) {
          const target = probe ?? probeById(probeForNode(n, task, catalog, this.config).probeId, catalog)
          if (!target) continue
          const policy = probePolicyOf(target, { ...n, authority: args.authority ?? n.authority }, this.config)
          const tools = resolveToolAllow({ probe: target, node: n, registered, fallbackAllow })
          const patch = {
            ...n, probe: target.id, authority: policy.authority, tool_allow: tools.toolAllow,
            quality_requirement: Math.max(Number(n.quality_requirement ?? 0) || 0, policy.qualityFloor),
            ...(policy.forceGate2 ? { force_gate2: true } : {})
          }
          this.store.update('nodes', patch)
          assignments.push({ nodeId: n.id, probeId: target.id, probeName: target.name, authority: policy.authority, authorityLabel: authorityLabel(policy.authority) })
        }
        this.appendLedger({
          kind: 'assign', taskId, probeId: probe?.id ?? null, verdict: VERDICTS.PASS,
          by: String(args.by ?? 'api'), detail: `显式归属 ${assignments.length} 个节点`
        })
        this.publishEvent(EVENT_KINDS.PROBE_ASSIGNED, {
          taskId, probeId: probe?.id ?? null,
          detail: `归属 ${assignments.length} 个节点${probe ? ` → ${probe.name}` : '（按管辖范围）'}`
        })
        return { ok: true, count: assignments.length, assignments }
      }
      case 'authority': {
        if (args.action2 === 'set' || args.level) {
          const probe = this.probeOf(id)
          if (!probe) return { ok: false, error: `probe not found: ${id}` }
          const level = String(args.level ?? '')
          if (authorityRank(level) < 0) return { ok: false, error: `非法授权档: ${level}（P0..P4）` }
          const ceiling = authorityCeilingOf(probe, this.config)
          const final = clampAuthority(level, ceiling)
          // 关键操作门（阶段二）：**实际**授予 P4（一票否决档）= 权力授予 → reason 必填 + 须人工审批后才生效。
          // 被探针上限钳制到 P2/P3 的请求不算授予 P4（不打扰人工，直接按钳制结果生效）。
          if (final === 'P4' && args.approved !== true) {
            const g = this.criticalGate('authority', { ...args, probe_id: probe.id, level: final }, { parent: args.parent ?? null })
            if (!g.ok) return g
          }
          const key = this.authorityKey(probe.id, args.model_id ?? args.modelId ?? null)
          const prev = this.authorityRecord(key)
          this.store.append('authority', {
            id: key, probeId: probe.id, modelId: args.model_id ?? args.modelId ?? null,
            level: final, previousLevel: prev.level, arf: prev.arf, streak: 0,
            direction: authorityRank(final) > authorityRank(prev.level) ? 'up' : authorityRank(final) < authorityRank(prev.level) ? 'down' : 'hold',
            reason: 'manual', samples: prev.samples, updatedAt: new Date().toISOString(),
            by: String(args.by ?? 'api')
          })
          this.appendLedger({
            kind: 'authority', probeId: probe.id, verdict: VERDICTS.PASS, authority: final,
            previousAuthority: prev.level, by: String(args.by ?? 'api'), reason: 'manual',
            detail: `授权档手工调整为 ${final}${final !== level ? `（超探针上限 ${ceiling}，已钳制）` : ''}`
          })
          this.publishEvent(EVENT_KINDS.AUTHORITY_CHANGED, {
            probeId: probe.id, taskId: args.task_id ?? null,
            detail: `${probe.name} 授权档 ${prev.level} → ${final}（手工）`
          })
          return { ok: true, probeId: probe.id, level: final, clamped: final !== level, ceiling }
        }
        return { ok: true, authority: this.authorityList() }
      }
      case 'ledger': {
        const limit = Math.max(1, Math.min(Number(args.limit) || 50, 500))
        const rows = this.ledgerRows()
        const chain = verifyChain(rows)
        const filterProbe = id || null
        const filterTask = args.task_id ?? args.taskId ?? null
        const list = rows
          .filter((g) => (!filterProbe || g.probeId === filterProbe) && (!filterTask || g.taskId === filterTask))
          .slice(-limit)
          .reverse()
        return { ok: true, chain, count: list.length, ledger: list }
      }
      case 'verify':
        return { ok: true, chain: this.ledgerVerify() }
      case 'ledger-purge': {
        const r = this.purgeLedger({ kinds: args.kinds ?? args.kind ?? 'mode', by: args.by ?? 'api', reason: args.reason ?? '' })
        return { ...r, count: r.removed }
      }
      case 'authority-reset': {
        const r = this.resetAuthority({
          probeId: args.probe_id ?? args.probeId ?? null,
          modelId: args.model_id ?? args.modelId ?? null,
          by: args.by ?? 'api', reason: args.reason ?? ''
        })
        return { ...r, count: r.removed }
      }
      case 'dispatch': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        if (!this.store.get('tasks', taskId)) return { ok: false, error: `task not found: ${taskId}` }
        return { ok: true, ...this.dispatchPlan(taskId) }
      }
      case 'veto': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        const task = this.store.get('tasks', taskId)
        if (!task) return { ok: false, error: `task not found: ${taskId}` }
        const node = this.store.getNode(taskId, String(args.node_id ?? args.nodeId ?? ''))
        if (!node) return { ok: false, error: `node not found: ${args.node_id ?? args.nodeId}` }
        // 关键操作门：否决必须给出理由（治理动作要留下"为什么"，fail-closed）
        if (args.approved !== true) {
          const g = this.criticalGate('veto', args, { task, parent: args.parent ?? null })
          if (!g.ok) return g
        }
        const r = this.applyManualVeto(task, node, {
          reason: args.reason ?? '', by: args.by ?? 'supervisor', reasonCode: args.reason_code ?? 'manual-veto'
        })
        if (r.skipped) return { ok: false, error: '治理否决仅在部门模式下可用（当前标准模式）——请先切换组织模式' }
        return { ok: true, nodeId: node.id, frozen: r.frozen, reasons: r.reasons }
      }
      case 'lift': {
        const taskId = String(args.task_id ?? args.taskId ?? '')
        const nodeId = String(args.node_id ?? args.nodeId ?? '')
        const task = this.store.get('tasks', taskId)
        if (!task) return { ok: false, error: `task not found: ${taskId}` }
        // 关键操作门（阶段二）：解除**高风险任务**的否决须人工审批（解冻高风险工作不得由引擎自行决定）
        if (args.approved !== true) {
          const g = this.criticalGate('lift', args, { task, parent: args.parent ?? null })
          if (!g.ok) return g
        }
        return this.liftVeto(taskId, nodeId, { by: args.by ?? 'human', reason: args.reason ?? '' })
      }
      default:
        return { ok: false, error: `unknown action: ${action}（允许：list/show/add/enable/disable/policy/assign/mode/authority/authority-reset/ledger/ledger-purge/verify/dispatch/veto/lift/approve/intents/intent-ack/intent-resolve/interactions/interaction-ack/interaction-resolve/subscriptions/roi/metrics）` }
    }
  }

  /** 责任矩阵视图（控制台：活动 × 探针，中文标签由前端映射，界面不出现框架名）。 */
  organizationMatrix() {
    const matrix = responsibilityMatrix(this.probeCatalog())
    // 唯一主责是硬约束：真值表被改动/扩展破坏时明确告警（不静默给出权责不清的矩阵）
    const guard = assertSingleAccountable(matrix)
    if (!guard.ok) this.log.warn(`cortex: 责任矩阵活动 ${guard.activity} 主责数异常（${guard.owners.join('/')}）——请检查矩阵真值`)
    return matrix
  }

  // ══════════════════ 阶段三：工作流控制面 + 全局准入队列 ══════════════════

  /**
   * 任务控制状态（懒加载自 task_control.jsonl，last-write-wins）：
   * `running`（默认）/`paused`（挡新执行）/`terminated`（停止并在飞 abort）；`isolated` 为被隔离的节点集合。
   * @param {string} taskId
   * @returns {{status:string, at:string|null, by:string|null, reason:string|null, isolated:string[]}}
   */
  controlOf(taskId) {
    const id = String(taskId ?? '')
    if (!this._control) {
      this._control = new Map()
      for (const row of this.store.query('task_control', () => true)) {
        // 审计行 id 唯一、任务归属在 taskId 字段（store 按 id 去重 → 用唯一 id 才能保留完整审计轨迹；
        // 状态取每个任务的**最后一行**，靠遍历序 + Map 覆盖实现 last-write-wins）
        const key = String(row?.taskId ?? row?.id ?? '')
        if (!key) continue
        this._control.set(key, {
          status: ['paused', 'terminated'].includes(String(row.status)) ? String(row.status) : 'running',
          at: row.at ?? null, by: row.by ?? null, reason: row.reason ?? null,
          isolated: Array.isArray(row.isolated) ? row.isolated.map(String) : []
        })
      }
    }
    return this._control.get(id) ?? { status: 'running', at: null, by: null, reason: null, isolated: [] }
  }

  /** 控制状态视图（CLI/控制台/工具）：非 running 的任务 + 队列快照。 */
  controlView(limit = 20) {
    const rows = this.store.query('task_control', () => true)
    const latest = new Map()
    for (const r of rows) latest.set(String(r.taskId ?? r.id ?? ''), r)
    const active = [...latest.values()]
      .filter((r) => r.status && r.status !== 'running')
      .sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
      .slice(0, Math.max(1, Math.min(Number(limit) || 20, 200)))
      .map((r) => ({ taskId: r.taskId ?? r.id, status: r.status, at: r.at ?? null, by: r.by ?? null, reason: r.reason ?? null, isolated: Array.isArray(r.isolated) ? r.isolated : [] }))
    return { active, queue: this.queueStats() }
  }

  /** 控制审计轨迹（谁在何时改了任务控制状态——append-only，唯一 id）。 */
  controlHistory(taskId = null, limit = 20) {
    const rows = this.store.query('task_control', () => true)
      .filter((r) => !taskId || String(r.taskId ?? r.id) === String(taskId))
      .filter((r) => r.kind !== 'purge') // 维护行不是控制动作，不混入轨迹
    return rows.slice(-Math.max(1, Math.min(Number(limit) || 20, 500))).reverse()
  }

  /**
   * 控制审计**维护**（阶段三，沿用治理账本 `ledger-purge` 惯例）：按任务清理控制行，并补记一行
   * `kind:'purge'`（说明清了谁、清了多少、谁清的、为什么）——维护动作本身必须留痕，否则"清成无痕"。
   * 清理后内存控制状态同步失效并按剩余行重建（被清任务的暂停/终止状态随之解除，属于预期语义）。
   * @param {{taskId?:string, by?:string, reason?:string}} [opts] taskId 缺省/'*' = 全部
   * @returns {{ok:boolean, removed:number, remaining:number}}
   */
  purgeControlRows(opts = {}) {
    const target = String(opts.taskId ?? '*')
    const all = target === '*' || target === '' || target === 'all'
    const rows = this.store.query('task_control', () => true)
    const hit = rows.filter((r) => r.kind !== 'purge' && (all || String(r.taskId ?? r.id) === target))
    const hitIds = new Set(hit.map((r) => String(r.id)))
    if (hitIds.size > 0) this.store.removeWhere('task_control', (r) => hitIds.has(String(r.id)))
    const remaining = this.store.query('task_control', () => true).filter((r) => r.kind !== 'purge').length
    this.store.append('task_control', {
      id: newId('ctl'), kind: 'purge', taskId: all ? '*' : target,
      at: new Date().toISOString(), by: String(opts.by ?? 'human'),
      reason: String(opts.reason ?? '').slice(0, 300) || null,
      detail: `清理控制审计 ${hit.length} 行（${all ? '全部任务' : target}），剩余 ${remaining} 行`
    })
    this._control = null // 状态缓存失效 → 下次 controlOf 按剩余行重建（诚实反映"已清"）
    return { ok: true, removed: hit.length, remaining }
  }

  /** 全局队列快照（KPI/自优化闭环/控制台消费）。 */
  queueStats() {
    return this._queue ? this._queue.stats() : { globalLimit: 0, perTaskLimit: 0, running: 0, waiting: 0, served: 0, utilization: 0, avgWaitMs: 0, maxWaitMs: 0, byTask: {} }
  }

  /** 组装取消信号：把外部传入 signal 与任务/节点控制信号合成（任一 abort 即取消）。 */
  composeSignals(...signals) {
    const list = signals.filter(Boolean)
    if (list.length === 0) return null
    if (list.length === 1) return list[0]
    return typeof AbortSignal?.any === 'function' ? AbortSignal.any(list) : list[0]
  }

  /**
   * 取（或建）任务级取消信号：`terminate` 时统一 abort —— 在飞的模型调用/子智能体随之取消。
   * 注意：任务终止后新建信号会**立即处于 aborted**（否则终止后新起的调用会漏网）。
   */
  controlSignalFor(taskId, nodeId = null) {
    const id = String(taskId ?? '')
    let ctrl = this._controlSignals.get(id)
    if (!ctrl || ctrl.signal.aborted) {
      if (this.controlOf(id).status === 'terminated') {
        const aborted = new AbortController()
        aborted.abort()
        ctrl = aborted
      } else if (!ctrl) {
        ctrl = new AbortController()
      }
      this._controlSignals.set(id, ctrl)
    }
    const nodeKey = nodeId ? `${id}:${nodeId}` : null
    if (!nodeKey) return ctrl.signal
    // 节点隔离信号：单调用链取消（不动任务级信号）
    let set = this._nodeSignals.get(nodeKey)
    if (!set) { set = new Set(); this._nodeSignals.set(nodeKey, set) }
    const nodeCtrl = new AbortController()
    set.add(nodeCtrl)
    return this.composeSignals(ctrl.signal, nodeCtrl.signal)
  }

  /** 释放节点级信号句柄（执行结束调用，避免句柄堆积）。 */
  releaseNodeSignal(taskId, nodeId) {
    const key = `${String(taskId ?? '')}:${String(nodeId ?? '')}`
    const set = this._nodeSignals.get(key)
    if (!set) return
    set.clear()
    this._nodeSignals.delete(key)
  }

  /**
   * 工作流控制（阶段三"细粒度工作流控制"）：pause / resume / terminate / isolate / unisolate。
   * 语义（fail-closed、诚实状态机）：
   *  - `pause`：不再放新执行（在飞任务跑完当前调用），队列暂停该任务；可 resume；
   *  - `terminate`：abort 全部在飞调用 + 取消该任务排队项 + 停止后续调度（节点保持既有状态，不伪造成 failed）；
   *  - `isolate`：只取消**该节点**的在飞调用与排队项（隔离单调用链），任务其余部分继续；
   *  - 所有动作 append 到 task_control.jsonl（谁、何时、为什么），可审计。
   * @returns {{ok:boolean, taskId:string, status:string, isolated:string[], cancelled?:number, error?:string}}
   */
  controlTask(taskId, opts = {}) {
    const id = String(taskId ?? '')
    const task = this.store.get('tasks', id)
    if (!task) return { ok: false, error: `task not found: ${id}` }
    const action = String(opts.action ?? '').trim()
    const by = String(opts.by ?? 'human')
    const reason = opts.reason != null ? String(opts.reason).slice(0, 300) : null
    const prev = this.controlOf(id)
    const append = (row) => {
      // 审计行用**唯一 id**（store 按 id 去重）——否则同一任务的多次控制只留最后一行，审计轨迹丢失
      this.store.append('task_control', { id: newId('ctl'), taskId: id, at: new Date().toISOString(), by, reason, ...row })
      this._control.set(id, {
        status: ['paused', 'terminated'].includes(String(row.status)) ? String(row.status) : 'running',
        at: new Date().toISOString(), by, reason,
        isolated: Array.isArray(row.isolated) ? row.isolated.map(String) : prev.isolated
      })
    }
    if (action === 'pause') {
      append({ status: 'paused', isolated: prev.isolated })
      this._queue?.pause(id)
      return { ok: true, taskId: id, status: 'paused', isolated: prev.isolated }
    }
    if (action === 'resume') {
      append({ status: 'running', isolated: prev.isolated })
      this._queue?.resume(id)
      return { ok: true, taskId: id, status: 'running', isolated: prev.isolated }
    }
    if (action === 'terminate') {
      append({ status: 'terminated', isolated: prev.isolated })
      this._queue?.pause(id) // 先挡新名额，再取消排队项
      const cancelled = this._queue?.cancel(id) ?? 0
      const ctrl = this._controlSignals.get(id)
      if (ctrl) ctrl.abort()
      else { const c = new AbortController(); c.abort(); this._controlSignals.set(id, c) }
      for (const [key, set] of this._nodeSignals) {
        if (!key.startsWith(`${id}:`)) continue
        for (const c of set) c.abort()
      }
      this.log.warn(`cortex: 任务 ${id} 已终止（${by}${reason ? `：${reason}` : ''}），取消排队 ${cancelled} 项并在飞调用已 abort`)
      return { ok: true, taskId: id, status: 'terminated', isolated: prev.isolated, cancelled }
    }
    if (action === 'isolate') {
      const nodeId = String(opts.nodeId ?? '').trim()
      if (!nodeId) return { ok: false, error: 'isolate 需要 node_id（隔离单调用链）' }
      const node = this.store.getNode(id, nodeId)
      if (!node) return { ok: false, error: `node not found: ${nodeId}` }
      const isolated = [...new Set([...prev.isolated, nodeId])]
      append({ status: prev.status, isolated })
      const cancelled = this._queue?.cancel(id, (e) => String(e.nodeId ?? '') === nodeId) ?? 0
      const set = this._nodeSignals.get(`${id}:${nodeId}`)
      if (set) for (const c of set) c.abort()
      this.log.warn(`cortex: 节点 ${id}/${nodeId} 调用链已隔离（${by}${reason ? `：${reason}` : ''}），取消排队 ${cancelled} 项`)
      return { ok: true, taskId: id, status: prev.status, isolated, cancelled }
    }
    if (action === 'unisolate') {
      const nodeId = String(opts.nodeId ?? '').trim()
      const isolated = prev.isolated.filter((n) => n !== nodeId)
      append({ status: prev.status, isolated })
      return { ok: true, taskId: id, status: prev.status, isolated }
    }
    return { ok: false, error: `unknown control action: ${action || '(missing)'}（pause/resume/terminate/isolate/unisolate）` }
  }

  /** 节点是否被工作流控制挡住（暂停/终止/被隔离）——执行前门禁，返回 null 表示放行。 */
  controlBlockOf(taskId, nodeId = null) {
    const c = this.controlOf(taskId)
    if (c.status === 'terminated') return { status: 'skipped', reason: 'task-terminated', detail: `任务已终止（${c.by ?? 'human'}${c.reason ? `：${c.reason}` : ''}）` }
    if (c.status === 'paused') return { status: 'skipped', reason: 'task-paused', detail: `任务已暂停（${c.by ?? 'human'}${c.reason ? `：${c.reason}` : ''}）——resume 后继续` }
    if (nodeId && c.isolated.includes(String(nodeId))) return { status: 'skipped', reason: 'node-isolated', detail: `节点 ${nodeId} 调用链已隔离（${c.by ?? 'human'}）——unisolate 后继续` }
    return null
  }

  // ══════════════════ 阶段三：专用审查协议 / 提示模板 / 自优化闭环 ══════════════════

  /** 协议运行期覆盖行（protocols.jsonl；同探针末行权威，空字段回落内置——由 protocols 引擎保证）。 */
  protocolRows() {
    return this.store.query('protocols', () => true)
  }

  /** 某探针的审查协议（内置 + 覆盖）；未知探针 → null（不臆造）。 */
  protocolFor(probeId) {
    return protocolForProbe(probeId, this.protocolRows())
  }

  /** 协议总览（CLI/控制台）：探针协议 + 模板库规模 + 协议表自检结果。 */
  protocolView() {
    const view = protocolViewOf(this.protocolRows())
    // 自检返回问题数组（空数组 = 通过）——此处转成 {ok, problems} 便于调用方判断
    const problems = validateProtocolTable()
    if (problems.length > 0) this.log.warn(`cortex: 协议表自检异常: ${JSON.stringify(problems.slice(0, 3)).slice(0, 200)}`)
    return { ...view, selfCheck: { ok: problems.length === 0, problems } }
  }

  /**
   * 节点契约缺口（阶段三"专用审查协议"）：所属探针的**必查证据**未在节点输出契约中声明者。
   * 语义边界（不回归阶段二口径）：缺口只作**提示/拆解依据**，不自动触发否决——
   * 否决仍以"节点自身契约声明了但产出为空"为准（否则聚合容器/叙述节点会被误伤，阶段一实机已证）。
   * @returns {Array<{nodeId:string, probeId:string, missing:Array<object>}>}
   */
  protocolGaps(taskId) {
    const task = this.store.get('tasks', String(taskId ?? ''))
    if (!task) return []
    const rows = this.protocolRows()
    const out = []
    for (const node of this.store.taskNodes(task.id)) {
      // 容器/引擎节点不参与评审协议：规划根与聚合容器是组织结构，不是"交付物"——
      // 对它们要求 findings/evidence 只会制造假缺口（阶段一实机已证"必查项误伤聚合节点"）
      if (!node.probe || node.type === 'compute' || node.quality_source === 'engine' || node.type === 'planning') continue
      const missing = missingEvidenceForNode(node, rows, node.probe)
      if (missing.length === 0) continue
      // 噪声抑制（实机核对发现）：协议里的必查键是"该探针的契约词汇"（plan/summary/tests/rollback_plan…），
      // 节点用别的键名（clauses/conclusion）时并非遗漏。规则：
      //   ① **可否决探针**（安全/合规）——必查项是硬门槛，任何缺失都提示（这正是"补契约"最该提醒的地方）；
      //   ② 其它探针——只在节点**已使用该协议词汇**（至少声明了其中一个键）时才提示缺失，否则不臆造缺口。
      const protocol = this.protocolFor(node.probe)
      const vetoHolder = (this.probeOf(node.probe)?.policy?.canVeto ?? false) === true
      const declared = declaredKeysOf(node.output_schema)
      const vocab = new Set((protocol?.checklist ?? []).map((c) => c.evidenceKey).filter(Boolean))
      const usesVocab = [...declared].some((k) => vocab.has(k))
      if (!vetoHolder && !usesVocab) continue
      out.push({ nodeId: node.id, probeId: node.probe, vetoHolder, missing })
    }
    return out
  }

  /**
   * 任务级契约缺口（工具/控制台用）：一次性返回所有节点的缺口 + 汇总缺失键（供 A 拆解时补齐 output_schema）。
   * @returns {{taskId:string, gaps:Array, missingKeys:string[]}}
   */
  protocolGapView(taskId) {
    const gaps = this.protocolGaps(taskId)
    const keys = [...new Set(gaps.flatMap((g) => g.missing.map((m) => m.key)))]
    return { taskId: String(taskId ?? ''), gaps, missingKeys: keys }
  }

  /** 节点检查清单（含 declared 标记）——复核/面板展示"该审什么"。 */
  checklistForNode(node, probeId = null) {
    return checklistForNode(node ?? {}, { rows: this.protocolRows(), probeId: probeId ?? node?.probe ?? null, taskType: node?.taskType ?? null })
  }

  /**
   * 匹配提示模板（probe+taskType 四级特异性）；未命中 → null（不臆造）。
   * **沉淀优先**：先只用"沉淀行"匹配（用户/A 落库的模板），命中即用；未命中再回落到内置默认。
   * 原因：内置与沉淀模板常同特异性（同 taskType、同 probe），而版本号只在同 id 内递增 →
   * 新沉淀的模板 id 无法靠版本压过内置，若不显式优先，"沉淀了却不生效"（实机核对发现）。
   */
  templateFor(taskType, probeId = null) {
    const rows = this.protocolRows()
    const learned = rows.filter((r) => r && r.kind !== 'protocol' && r.id)
    if (learned.length > 0) {
      const hit = templateFor({ taskType, probeId, rows: [] }, learned)
      if (hit) return { ...hit, source: 'learned' }
    }
    const builtin = templateFor({ taskType, probeId, rows: [] })
    return builtin ? { ...builtin, source: 'builtin' } : null
  }

  /**
   * 执行器提示注入文本（阶段三"提示模板沉淀"）：按节点 probe+taskType 匹配模板，
   * 生成一段**交付要求**注入执行器 prompt（无匹配 → null，不注入）。
   * 只注入"要求"不注入"能力承诺"——模板本身不承诺执行器没有的工具（协议表约定）。
   * @param {object} node
   * @param {object|null} [tpl] 已解析的模板（调用方复用，避免重复匹配）；缺省自行匹配
   * @returns {string|null}
   */
  templateHintFor(node, tpl = undefined) {
    if (!node) return null
    const hit = tpl === undefined ? this.templateFor(node.taskType, node.probe ?? null) : tpl
    if (!hit) return null
    const lines = [
      `【交付要求 · ${hit.name} v${hit.version}】`,
      hit.instruction,
      `输出要求: ${hit.outputHint}`,
      ...(Array.isArray(hit.expectations) && hit.expectations.length > 0 ? [`自检要点: ${hit.expectations.join('；')}`] : [])
    ]
    return lines.join('\n')
  }

  /** 沉淀/覆盖一个提示模板（版本单调递增；`sample:true` 计入样本量）——落 protocols.jsonl。 */
  upsertProtocolTemplate(candidate = {}) {
    const id = String(candidate.id ?? '').trim()
    if (!id) return { ok: false, error: 'id 必填（模板标识）' }
    const { rows, record } = upsertTemplate(this.protocolRows(), { ...candidate, id })
    this.store.append('protocols', record)
    return { ok: true, record, total: rows.length }
  }

  /** 覆盖某探针的审查协议（整行权威——未给字段回落内置，避免"多行补丁"导致口径不可复现）。 */
  upsertProtocol(probeId, patch = {}) {
    const id = String(probeId ?? '').trim()
    if (!id) return { ok: false, error: 'probe_id 必填' }
    const builtin = protocolForProbe(id, [])
    const cur = protocolForProbe(id, this.protocolRows())
    if (!cur) return { ok: false, error: `probe not found: ${id}` }
    const row = {
      id, probeId: id, kind: 'protocol',
      name: patch.name ?? cur.name,
      reviewer: patch.reviewer ?? cur.reviewer,
      minQuality: Number.isFinite(Number(patch.minQuality)) ? Number(patch.minQuality) : cur.minQuality,
      // 必查项：显式非空才收窄（空/缺省沿用内置——否则一条只改质量下限的配置会掏空安全门禁）
      requiredEvidence: Array.isArray(patch.requiredEvidence) && patch.requiredEvidence.length > 0 ? patch.requiredEvidence.map(String) : cur.requiredEvidence,
      checklist: Array.isArray(patch.checklist) && patch.checklist.length > 0 ? patch.checklist : cur.checklist,
      builtin: Boolean(builtin),
      at: new Date().toISOString(),
      by: String(patch.by ?? 'human')
    }
    this.store.append('protocols', row)
    return { ok: true, protocol: this.protocolFor(id), row }
  }

  /** 自优化闭环台账行（self_tune.jsonl；建议模式也留痕，便于回看"当时为何没改"）。 */
  tuneHistory(limit = 20) {
    const rows = this.store.query('self_tune', () => true)
    return rows.slice(-Math.max(1, Math.min(Number(limit) || 20, 500))).reverse()
  }

  /**
   * 观测-评估-优化闭环（阶段三）：收集真实证据 → 有界调参提案 → 依 mode 决定是否应用（默认仅建议）。
   * 证据来源全部是**已落库事实**（KPI 报表 / 队列统计 / attempts 执行画像 / 学习链样本数），不做任何推测；
   * 应用只改 `this.config` 的有限旋钮（护栏：置信阈值 + 单次最多 3 项 + 边界与步长钳制），并立即同步运行期副作用
   * （全局队列上限）。绝不改用户显式设置（模型偏好/兜底/组织模式）——那些是人的决定，不是自优化的对象。
   * @param {{mode?:'suggest'|'apply', minConfidence?:number, maxChangesPerRun?:number}} [opts]
   */
  async selfTune(opts = {}) {
    const mode = opts.mode === 'apply' ? 'apply' : 'suggest'
    const report = this.report({})
    const queue = this.queueStats()
    const attempts = this.store.query('attempts', () => true)
    const done = attempts.filter((a) => ['complete', 'accepted', 'failed'].includes(String(a.status)))
    const exec = {
      avgLatencyMs: done.length > 0 ? Math.round(done.reduce((s, a) => s + (Number(a.latencyMs) || 0), 0) / done.length) : 0,
      failureRate: done.length > 0 ? round4(done.filter((a) => a.status === 'failed').length / done.length) : 0,
      samples: done.length
    }
    // 学习链样本：投票一致性（repeat 轮次一致率）与软纠偏成功率、缓存查找数、Gate2 实测数、探针预算耗尽事件
    const repeats = done.filter((a) => a.repeat === true)
    const agrees = repeats.filter((a) => a.status === 'complete').length
    const soft = this.store.query('decisions', () => true).filter((d) => String(d.reason_code ?? '').includes('soft'))
    const cacheRows = this.store.query('cache', () => true)
    const samples = {
      total: this.store.query('routing_samples', () => true).length,
      lookups: cacheRows.length,
      votes: repeats.length,
      agreement: repeats.length > 0 ? round4(agrees / repeats.length) : null,
      soft: soft.length,
      softSuccess: soft.length > 0 ? round4(soft.filter((d) => d.status === 'complete' || d.next_action === 'accept').length / soft.length) : null,
      gate2: this.store.query('evaluations', () => true).length
    }
    // 探针预算耗尽（阶段二事件计数；无事件 → 0，规则据此沉默）
    const exhausted = this.store.query('intents', () => true).filter((r) => String(r.eventKind ?? '') === 'budget.exhausted').length
    const kpi = {
      taskSuccessRate: report?.global?.quality?.taskSuccessRate ?? null,
      costShare: { s: report?.global?.cost?.sShare ?? null },
      cache: { hitRate: report?.global?.cache?.hitRate ?? null },
      gate2: { spendShare: report?.global?.voting?.gate2SpendShare ?? null, qualityDelta: null },
      voting: { agreementRate: samples.agreement }
    }
    const input = { kpi, queue, exec, samples, probe: { budgetExhausted: exhausted } }
    // 诊断/测试可注入证据（opts.evidence：浅合并覆盖采集结果）——用于"若队列/画像如此，会建议什么"的推演，
    // 生产路径不传即用真实采集值（绝不凭空造证据）。
    if (opts.evidence && typeof opts.evidence === 'object') {
      for (const [k, v] of Object.entries(opts.evidence)) input[k] = v && typeof v === 'object' && !Array.isArray(v) ? { ...(input[k] ?? {}), ...v } : v
    }
    // 注意：proposeTunings(input, cfg) 的第二个参数是**当前配置**（用于计算 from，缺了则整体沉默）；
    // minConfidence 只作用于 selfTuneReport/applyTunings，不要混进 cfg
    const proposals = proposeTunings(input, this.config)
    const result = applyTunings(this.config, proposals, {
      mode,
      minConfidence: opts.minConfidence,
      maxChangesPerRun: opts.maxChangesPerRun
    })
    // 应用 → 写回配置 + 同步运行期副作用（队列上限；其余旋钮在下次调用时自然生效）
    if (mode === 'apply' && result.applied.length > 0) {
      this.config = { ...this.config, ...result.config }
      const q = this.config.globalParallelism
      if (Number.isFinite(Number(q))) this._queue?.setLimits({ globalLimit: Number(q), perTaskLimit: this.config.maxParallel })
    }
    // 台账：每条提案一行（应用/未应用都留痕）。dryRun（控制台只读面板轮询）不写台账——
    // 否则一次页面刷新就会灌入十几行"仅建议"记录，把真正的人工决策淹没。
    if (opts.dryRun !== true) {
      const appliedSet = new Map(result.applied.map((a) => [`${a.param}`, a]))
      for (const p of proposals) {
        const applied = appliedSet.get(p.param)
        const skipped = result.skipped.find((s) => s.id === p.id)
        const row = tuneLedgerRow(p, applied
          ? { applied: true, reason: null }
          : { applied: false, reason: skipped?.reason ?? (mode === 'suggest' ? 'suggest-mode' : 'not-selected') })
        this.store.append('self_tune', { ...row, mode })
      }
    }
    return {
      ok: true, mode, input: { queue, exec, samples },
      proposals,
      applied: result.applied,
      skipped: result.skipped,
      report: selfTuneReport(proposals, { minConfidence: opts.minConfidence }),
      config: this.config
    }
  }

  // ══════════════════ 阶段二（§4.15.8）：事件总线 / 对抗复核 / 审批链 / 预算硬配额 / 仲裁 / ROI ══════════════════

  /** 事件通知通道注入（index.js 把看门狗 inbox 注入能力接进来；未注入则降级为仅账本/面板）。 */
  setEventInjector(fn) {
    this._eventInjector = typeof fn === 'function' ? fn : null
  }

  /** 事件记录（进程内，供测试/观测；不落盘——落盘的是派生意图）。 */
  eventLog(limit = 50) {
    return (this._events ?? []).slice(-limit)
  }

  /**
   * 发布事件 → 派生意图（阶段二 §4.15.7）：
   *  事件（发生了什么）→ 订阅探针（谁关心）→ 意图（谁该做什么，确定性映射，零模型调用）。
   * 仅**该任务为部门模式**时生效（standard 任务零行为变化；无 taskId 的事件按全局默认模式判定）；
   * 同 (探针,动作,任务,节点) 在窗口内去重，避免一次事故刷出多条待办。
   * 通知方式 `eventNotify`：notify（默认，入账/面板/日志）| inject（复用看门狗 inbox 通道唤起会话——真花钱，需显式开启）。
   * @param {string} kind EVENT_KINDS
   * @param {object} payload {taskId?, nodeId?, probeId?, verdict?, detail?, facts?}
   * @returns {{event:object, intents:Array}}
   */
  publishEvent(kind, payload = {}) {
    // 任务内事件按任务模式判（并发任务互不干扰）；任务外事件（授权变更等）按全局默认
    const scopeMode = payload.taskId ? this.organizationModeOf(payload.taskId) : this.organizationMode()
    if (scopeMode !== 'department') return { event: null, intents: [] }
    const event = normalizeEvent(kind, payload)
    if (!this._events) this._events = []
    this._events.push(event)
    if (this._events.length > 500) this._events.splice(0, this._events.length - 500)
    const notify = String(this.config.eventNotify ?? 'notify')
    if (this.config.eventIntents === false) return { event, intents: [] }
    const catalog = this.probeCatalog()
    const subs = subscribersOf(event, catalog)
    const open = this.intentsApi('rawOpen')
    const created = []
    for (const sub of subs) {
      const candidate = intentFrom(event, sub, this.config)
      const dup = dedupeIntents(open, candidate, Number(this.config.eventIntentWindowMs ?? 600000))
      if (dup) continue
      const rec = this.store.append('intents', candidate)
      open.push(rec)
      created.push(rec)
      this.appendLedger({
        kind: 'intent', verdict: VERDICTS.PASS, taskId: event.taskId, nodeId: event.nodeId,
        probeId: sub.probeId, by: 'engine', detail: `事件 ${event.kind} → ${sub.action}（${sub.priority}）`
      })
      if (notify === 'inject') this._notifyIntent(rec)
    }
    if (notify === 'inject') { /* 逐条注入（下方异步派发） */ }
    if (created.length > 0) this.log.info(`cortex: 事件 ${event.kind} → ${created.length} 条意图（${created.map((i) => `${i.probeId}:${i.action}`).join('、')}）`)
    return { event, intents: created }
  }

  /**
   * 意图注入（复用看门狗 inbox 通道；失败只记日志——绝不因通知失败影响引擎状态）。
   * 注入门控仍是 `eventNotify === 'inject'`（默认 notify：只入账/面板），与人工介入通道（默认 inject）分开，
   * 因为"部门待办"是可选协同，"人必须回答"才是硬需求。
   */
  _notifyIntent(intent) {
    if (!this._eventInjector) return
    if (String(this.config.eventNotify ?? 'notify') !== 'inject') return
    try {
      const sessionId = intent.taskId ? this.store.get('tasks', intent.taskId)?.sessionId : null
      if (!sessionId) return
      this._queueWake(sessionId, { intent })
    } catch (error) {
      this.log.warn(`cortex: 意图注入异常: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // ── 人工介入需求（跨模式）：登记 / 去重 / 唤起对话 / 认领与关闭 ──

  /**
   * 登记一条人工介入需求（引擎判定"必须由人回答"）→ 去重 → 落库 → 账本 →（需要时）唤起对话。
   *
   * 何时**不**注入（关键设计）：`opts.parent`（当前在环的主模型 Agent）存在时说明 A 正在处理这次调用，
   * 它的工具结果里已带这条介入（tools.js 会渲染"需与用户交互：请用提问工具问用户"）——再注入一遍
   * 等于让 A 自己问自己（白烧一次模型回合）。无人值守路径（看门狗注入的强制流水线、后台自动恢复、
   * 递归执行里的自动治理）没有 A 在环 → 必须注入，否则"需要人"的事无人知晓（本次需求即此）。
   * @param {string} kind INTERACTION_KINDS
   * @param {object} payload 见 interactionOf（taskId/nodeId/probeId/probeName/requestId/question/detail/facts…）
   * @param {{parent?:object, silent?:boolean, sessionId?:string}} [opts]
   *   parent 在环的 A（有则不注入）；silent 显式静默（调用方自己会向人展示）；sessionId 覆盖目标会话
   * @returns {{ok:boolean, created:boolean, renudge:boolean, interaction:object|null, disabled?:boolean}}
   */
  requireInteraction(kind, payload = {}, opts = {}) {
    // 'off' = 完全关闭该通道（不登记）——用户显式选择；'notify' 只登记不唤起（面板/工具仍在）
    if (String(this.config.interactionNotify ?? 'inject') === 'off') {
      return { ok: false, created: false, renudge: false, interaction: null, disabled: true }
    }
    const candidate = interactionOf(kind, { sessionId: opts.sessionId ?? null, ...payload })
    const open = this.store.query('interactions', () => true).filter((r) => r.status === INTERACTION_STATUS.OPEN)
    const { existing, renudge } = dedupeInteraction(open, candidate, Number(this.config.interactionWindowMs ?? DEFAULT_INTERACTION_WINDOW_MS))
    if (existing) {
      // 同一条介入：窗口内不重复提醒（防一次事故刷屏 + 刷模型成本）；
      // 窗口外重新唤起（首次投递失败或久未处理的事不能因静默而永久消失）
      if (renudge) {
        const rec = this.store.append('interactions', { ...existing, hits: Number(existing.hits ?? 1) + 1, seenAt: candidate.seenAt })
        this._wakeForInteraction(rec, opts)
        return { ok: true, created: false, renudge: true, interaction: rec }
      }
      return { ok: true, created: false, renudge: false, interaction: existing }
    }
    const rec = this.store.append('interactions', candidate)
    this.appendLedger({
      kind: 'interaction', verdict: VERDICTS.REVIEW, taskId: candidate.taskId, nodeId: candidate.nodeId,
      probeId: candidate.probeId ?? null, by: 'engine',
      detail: `${candidate.kindLabel}：${String(candidate.question).slice(0, 160)}`
    })
    this._wakeForInteraction(rec, opts)
    this.log.info(`cortex: 需人工确认（${candidate.kindLabel}）${candidate.taskId ?? '-'}${candidate.nodeId ? '/' + candidate.nodeId : ''}`)
    return { ok: true, created: true, renudge: false, interaction: rec }
  }

  /** 介入唤起：按"是否已有主模型在环 / 通道模式 / 会话可用性"决定投递方式并**如实回写投递结果**。 */
  _wakeForInteraction(row, opts = {}) {
    const mode = String(this.config.interactionNotify ?? 'inject')
    // A 在环（本次调用就是 A 发起的，工具结果里会带回执）→ 不再注入，否则等于让 A 自己问自己
    if (opts.silent === true || opts.parent) {
      this._markNotified(row, { ok: true, via: 'tool-result' })
      return
    }
    if (mode !== 'inject') {
      this._markNotified(row, { ok: true, via: 'panel', reason: 'notify-mode' }) // 面板/工具可见，只是不主动唤起
      return
    }
    if (!this._eventInjector) {
      this._markNotified(row, { ok: true, via: 'panel', reason: 'no-injector' })
      return
    }
    const sessionId = row.sessionId ?? (row.taskId ? this.store.get('tasks', row.taskId)?.sessionId : null)
    if (!sessionId) {
      this._markNotified(row, { ok: false, via: 'none', reason: 'no-session' })
      return
    }
    this._queueWake(sessionId, { interaction: row })
  }

  /** 投递结果回写（`ok:false` = 对话未唤起且无面板兜底，面板列"未送达"）。 */
  _markNotified(row, notified) {
    try {
      const rec = this.store.append('interactions', { ...row, notified: { at: new Date().toISOString(), ...notified } })
      return rec
    } catch (error) {
      this.log.warn(`cortex: 介入投递结果回写失败: ${error instanceof Error ? error.message : String(error)}`)
      return row
    }
  }

  /**
   * 唤醒排队（同一会话短窗口内合并为一次注入）：一次治理回合可能同时产生多条待办
   * （多节点被否决、多个待批、多条意图），逐条注入 = 逐条唤醒模型（成本线性膨胀）。
   * 合并窗口由 `interactionDebounceMs` 控制（0 = 立即投递，测试/确定性场合）。
   * @param {string} sessionId 目标会话
   * @param {{interaction?:object, intent?:object}} entry 待注入条目
   */
  _queueWake(sessionId, entry = {}) {
    const id = String(sessionId ?? '')
    if (!id) return
    if (!this._wakeQueue) this._wakeQueue = new Map()
    const bucket = this._wakeQueue.get(id) ?? { interactions: [], intents: [], timer: null }
    if (entry.interaction) bucket.interactions.push(entry.interaction)
    if (entry.intent) bucket.intents.push(entry.intent)
    this._wakeQueue.set(id, bucket)
    const delay = Math.max(0, Number(this.config.interactionDebounceMs ?? 150) || 0)
    if (bucket.timer) return // 窗口内：随本批一起发
    if (delay === 0) { bucket.timer = null; this._flushWake(id) ; return }
    bucket.timer = setTimeout(() => { bucket.timer = null; this._flushWake(id) }, delay)
    // 合并窗口计时器不阻塞进程退出（测试进程无需等待；显式 flushInteractions 可立即投递）
    bucket.timer.unref?.()
  }

  /** 立即投递全部待发唤醒（测试/停机前；返回每次投递结果）。 */
  async flushInteractions() {
    const ids = [...(this._wakeQueue?.keys() ?? [])]
    const out = []
    for (const id of ids) out.push(await this._flushWake(id))
    return out.filter(Boolean)
  }

  /**
   * 投递某会话的待发唤醒：介入提示词（问题/选项/建议动作）+ 意图摘要合并为**一条**消息，
   * 经注入通道进会话（主模型据此用提问工具问用户）。投递结果回写介入行（已唤起/未送达）。
   */
  async _flushWake(sessionId) {
    const id = String(sessionId ?? '')
    const bucket = this._wakeQueue?.get(id)
    if (!bucket) return null
    this._wakeQueue.delete(id)
    if (bucket.timer) { clearTimeout(bucket.timer); bucket.timer = null }
    const interactions = bucket.interactions ?? []
    const intents = bucket.intents ?? []
    if (interactions.length === 0 && intents.length === 0) return null
    const parts = []
    if (interactions.length > 0) {
      parts.push(interactionPrompt(interactions, { maxItems: Number(this.config.interactionPromptMaxItems) || 5 }))
    }
    if (intents.length > 0) {
      parts.push([
        `【Cortex 治理待办】${intents.length} 项：`,
        ...intents.slice(0, 5).map((i) => `- [${i.priority}] ${i.probeName ?? i.probeId} · ${actionLabelOf(i.action)}${i.nodeId ? `（${i.nodeId}）` : ''}`),
        '（用 cortex_probe action:"intents" 查看，处理完 action:"intent-resolve"）'
      ].join('\n'))
    }
    const text = parts.filter(Boolean).join('\n\n')
    if (!text) return null
    const injector = this._eventInjector
    if (!injector) return null
    try {
      // meta.label：注入消息的来源标识（看门狗通道默认前缀【看门狗】——Cortex 需显式声明来源，否则用户分不清是谁在说话）
      await injector(id, text, { label: 'Cortex', interactions: interactions.map((r) => r.id), intents: intents.map((r) => r.id) })
      for (const row of interactions) this._markNotified(row, { ok: true, via: 'inject' })
      return { sessionId: id, interactions: interactions.length, intents: intents.length, ok: true }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      this.log.warn(`cortex: 介入注入失败: ${reason}`)
      // 投递失败 → 如实回写（面板列"未送达"），行保持 open：窗口过后会重新唤起或在工具/面板处被看到
      for (const row of interactions) this._markNotified(row, { ok: false, via: 'inject', reason })
      return { sessionId: id, interactions: interactions.length, intents: intents.length, ok: false, reason }
    }
  }

  /**
   * 介入记录 API（工具/控制台/CLI 共用）：
   *  list/stats —— 待答问题（含选项与建议动作）、状态统计；rawOpen 供去重；
   *  ack/resolve —— 认领/关闭（人工答复后由主模型或人调用；关闭留痕入账本）。
   * @param {'list'|'stats'|'ack'|'resolve'|'rawOpen'} action
   * @param {object} [args] {task_id?, probe_id?, status?, limit?, id?, by?, note?, answer?}
   */
  interactionsApi(action, args = {}) {
    const rows = this.store.query('interactions', () => true)
    if (action === 'rawOpen') return rows.filter((r) => r.status === INTERACTION_STATUS.OPEN)
    const taskId = args.task_id ?? args.taskId ?? null
    const probeId = args.probe_id ?? args.probeId ?? null
    const kind = args.kind ?? null
    const filter = (list) => list.filter((r) => (!taskId || String(r.taskId ?? '') === String(taskId))
      && (!probeId || String(r.probeId ?? '') === String(probeId))
      && (!kind || String(r.kind ?? '') === String(kind)))
    if (action === 'list' || action === 'stats') {
      const status = args.status ?? null
      const scoped = filter(rows)
      const pending = sortInteractions(scoped.filter((r) => (status ? r.status === status : r.status === INTERACTION_STATUS.OPEN)))
      const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200))
      const page = pending.slice(0, limit)
      return {
        ok: true,
        mode: this.organizationModeOf(taskId),
        ...interactionStats(scoped),
        // 需人回答的事必须能"照抄"进提问工具：视图含问题、选项、建议动作、编号
        interactions: page.map((r) => interactionView(r)),
        prompt: interactionPrompt(pending, { maxItems: Number(this.config.interactionPromptMaxItems) || 5 })
      }
    }
    if (action === 'ack' || action === 'resolve') {
      const id = String(args.id ?? args.interaction_id ?? args.interactionId ?? '')
      const row = rows.filter((r) => String(r.id) === id).pop()
      if (!row) return { ok: false, error: `interaction not found: ${id}` }
      // 认领只能从 open 起；关闭允许 open→resolved（直接答完）与 acked→resolved（先问过后处理完）
      if (action === 'ack' && row.status !== INTERACTION_STATUS.OPEN) return { ok: false, error: `interaction already ${row.status}` }
      if (action === 'resolve' && ![INTERACTION_STATUS.OPEN, INTERACTION_STATUS.ACKED].includes(row.status)) {
        return { ok: false, error: `interaction already ${row.status}` }
      }
      const patch = {
        ...row,
        status: action === 'ack' ? INTERACTION_STATUS.ACKED : INTERACTION_STATUS.RESOLVED,
        handledBy: String(args.by ?? 'human'),
        handledAt: new Date().toISOString(),
        note: args.note != null ? String(args.note).slice(0, 200) : null,
        // 用户答复（选项 id）留痕：面板/审计可回答"当时人选了什么"
        answer: args.answer != null ? String(args.answer).slice(0, 80) : (row.answer ?? null)
      }
      this.store.append('interactions', patch)
      this.appendLedger({
        kind: 'interaction-' + action, verdict: VERDICTS.PASS, taskId: row.taskId ?? null, nodeId: row.nodeId ?? null,
        probeId: row.probeId ?? null, by: patch.handledBy,
        detail: `${interactionLabelOf(row.kind)} ${id} → ${patch.status}${patch.answer ? `（答复 ${patch.answer}）` : ''}${patch.note ? '：' + patch.note : ''}`
      })
      return { ok: true, interaction: interactionView(patch) }
    }
    return { ok: false, error: `unknown interactions action: ${action}（list/stats/ack/resolve）` }
  }

  /** 介入总览（控制台/报表：开放待答 + 未送达告警）。 */
  interactionOverview(taskId = null) {
    const api = this.interactionsApi('list', { task_id: taskId, limit: 50 })
    return { mode: api.mode, needsUser: api.needsUser, open: api.open, acked: api.acked, resolved: api.resolved, byPriority: api.byPriority, byKind: api.byKind, undelivered: api.undelivered, interactions: api.interactions }
  }

  /** 意图记录（追加型；`rawOpen` 供去重使用的内部动作）。 */
  intentsApi(action, args = {}) {
    const rows = this.store.query('intents', () => true)
    if (action === 'rawOpen') return rows.filter((r) => r.status === 'open')
    const probeId = args.probe_id ?? args.probeId ?? null
    const taskId = args.task_id ?? args.taskId ?? null
    const filter = (list) => list.filter((r) => (!probeId || String(r.probeId ?? '') === String(probeId)) && (!taskId || String(r.taskId ?? '') === String(taskId)))
    if (action === 'list' || action === 'stats') {
      const status = args.status ?? null
      const pending = sortIntents(filter(rows).filter((r) => (status ? r.status === status : r.status === 'open')))
      const all = filter(rows)
      const byPriority = { P1: 0, P2: 0, P3: 0 }
      const byProbe = {}
      for (const r of all.filter((x) => x.status === 'open')) {
        byPriority[r.priority] = (byPriority[r.priority] ?? 0) + 1
        byProbe[r.probeId ?? 'unassigned'] = (byProbe[r.probeId ?? 'unassigned'] ?? 0) + 1
      }
      const limit = Math.max(1, Math.min(Number(args.limit) || 50, 200))
      return {
        ok: true,
        mode: this.organizationModeOf(taskId),
        open: all.filter((x) => x.status === 'open').length,
        acked: all.filter((x) => x.status === 'acked').length,
        resolved: all.filter((x) => x.status === 'resolved').length,
        byPriority,
        byProbe,
        intents: pending.slice(0, limit),
        views: pending.slice(0, limit).map((r) => intentView(r))
      }
    }
    if (action === 'ack' || action === 'resolve') {
      const id = String(args.id ?? '')
      const row = rows.filter((r) => String(r.id) === id).pop()
      if (!row) return { ok: false, error: `intent not found: ${id}` }
      const patch = {
        ...row,
        status: action === 'ack' ? 'acked' : 'resolved',
        handledBy: String(args.by ?? 'human'),
        handledAt: new Date().toISOString(),
        note: args.note != null ? String(args.note).slice(0, 200) : null
      }
      this.store.append('intents', patch)
      this.appendLedger({
        kind: 'intent-' + action, verdict: VERDICTS.PASS, taskId: row.taskId ?? null, nodeId: row.nodeId ?? null,
        probeId: row.probeId ?? null, by: patch.handledBy, detail: `意图 ${id}（${row.action}）→ ${patch.status}${patch.note ? '：' + patch.note : ''}`
      })
      return { ok: true, intent: patch }
    }
    if (action === 'subscriptions') {
      return { ok: true, mode: this.organizationModeOf(args.task_id ?? args.taskId ?? null), subscriptions: subscriptionMatrix(this.probeCatalog()), events: Object.values(EVENT_KINDS) }
    }
    return { ok: false, error: `unknown intents action: ${action}（list/ack/resolve/stats/subscriptions）` }
  }

  /**
   * 对抗模型治理复核（阶段二"对抗模型治理复核"，复用红队 Gate 3.5 机制）：
   * 对**已按确定性规则放行/复核**的高影响节点做魔鬼代言人质证；命中实质缺陷 → 升级为复核，
   * 可否决探针（安全/合规）直接升为否决（fail-closed）。规则先行、模型对抗在后，与需求 4.15.4 一致。
   * 成本受红队每节点上限与 S 档配额约束；不写回质量画像（对抗意见不污染实测证据）。
   * @param {string} taskId 任务
   * @param {{nodeIds?:string[], parent?:object, redTeam?:boolean}} [opts]
   * @returns {Promise<{checked:number, challenged:number, skipped:number, vetoes:number}>}
   */
  async applyAdversarial(taskId, opts = {}) {
    const mode = String(this.config.governanceAdversarial ?? 'sensitive')
    const out = { checked: 0, challenged: 0, skipped: 0, vetoes: 0 }
    const task = this.store.get('tasks', taskId)
    if (!this.governanceEnabled(task) || mode === 'off' || opts.redTeam === false) return out
    if (!task) return out
    const all = this.store.taskNodes(taskId)
    const scope = Array.isArray(opts.nodeIds) && opts.nodeIds.length > 0
      ? all.filter((n) => opts.nodeIds.map(String).includes(String(n.id)))
      : all
    for (const node of scope) {
      const gov = node.governance ?? null
      if (!gov || ![VERDICTS.PASS, VERDICTS.REVIEW].includes(gov.verdict)) continue // 已否决的不再复核
      const sensitive = qualitySensitiveOf(node)
      const highImpact = sensitive === 'S' || sensitive === 'M' || Number(node.risk ?? task.profile?.risk ?? 0) >= 0.8
      if (mode === 'sensitive' && !highImpact) continue
      if (gov.adversarial?.verdict === 'challenge' || gov.adversarial?.verdict === 'pass') continue // 已复核过（幂等）
      const probe = this.probeOf(node.probe)
      const policy = probe ? probePolicyOf(probe, node, this.config) : { canVeto: false }
      let adv
      try {
        adv = await this.redTeamChallenge(node, task, opts.parent ?? null)
      } catch (error) {
        this.log.warn(`cortex: 对抗复核异常（${node.id}）: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      if (adv?.skipped) { out.skipped += 1; continue }
      out.checked += 1
      const merged = mergeAdversarial(gov, adv, { canVeto: policy.canVeto })
      if (adv.challenged) out.challenged += 1
      const next = {
        ...merged,
        at: new Date().toISOString(),
        by: 'engine+adversarial',
        attemptId: gov.attemptId ?? null,
        probeId: node.probe ?? null,
        blocked: merged.verdict === VERDICTS.VETO,
        reasons: merged.reasons ?? gov.reasons ?? []
      }
      if (next.verdict === VERDICTS.VETO) {
        out.vetoes += 1
        const frozen = this.freezeFromVeto(task, node, next)
        next.frozen = frozen.map((f) => f.nodeId)
        this.recordAuthorityOutcome(task, { ...node, status: 'blocked_by_veto' }, { violated: true })
      } else {
        this.store.update('nodes', { ...this.store.getNode(taskId, node.id), governance: next })
      }
      this.appendLedger({
        kind: 'adversarial', verdict: next.verdict, taskId, nodeId: node.id, probeId: node.probe ?? null,
        by: 'engine+adversarial', severity: next.severity,
        detail: `对抗复核 ${merged.adversarial.verdict}（${merged.adversarial.count} 项，${merged.adversarial.model ?? '-'}）→ ${next.verdict}`,
        reasons: next.reasons
      })
      this.publishEvent(next.verdict === VERDICTS.VETO ? EVENT_KINDS.VETO : EVENT_KINDS.VERDICT, {
        taskId, nodeId: node.id, probeId: node.probe ?? null, verdict: next.verdict,
        detail: `对抗复核${adv.challenged ? '命中缺陷' : '放行'}（${node.id}）`
      })
    }
    return out
  }

  /**
   * 关键操作门（阶段二"关键操作人工审批链"）：reason 必填 → 授权/风险评估 → 放行或**挂起待批**（fail-closed）。
   * 挂起时写一条 `approval` 意图（含待执行操作），由 `probeApi('approve')` 显式批准后才真正生效。
   * @returns {{ok:boolean, needsApproval?:boolean, requestId?:string, error?:string, gate?:object}}
   */
  criticalGate(op, args = {}, extra = {}) {
    const gate = criticalOpGate(op, {
      reason: args.reason ?? extra.reason,
      task: extra.task ?? null,
      level: args.level,
      mode: args.mode,
      by: args.by,
      cfg: this.config
    })
    if (!gate.ok) return { ok: false, error: gate.error, gate }
    if (!gate.needsApproval) return { ok: true, gate }
    const rec = this.store.append('intents', {
      id: newId('int'),
      kind: 'intent',
      status: 'open',
      eventKind: 'approval.requested',
      taskId: extra.task?.id ?? args.task_id ?? null,
      nodeId: args.node_id ?? args.nodeId ?? null,
      probeId: args.probe_id ?? args.probeId ?? null,
      // 探针显示名（面板直接展示"部门名"；解析不到则 null，界面回退 id——不冒充）
      probeName: this.probeOf(args.probe_id ?? args.probeId)?.name ?? null,
      action: `approve:${op}`,
      priority: 'P1',
      severity: 'high',
      reason: gate.why,
      facts: { pendingOp: { op, args } },
      auto: false,
      createdAt: new Date().toISOString()
    })
    this.appendLedger({
      kind: 'approval-requested', verdict: VERDICTS.REVIEW, taskId: rec.taskId, nodeId: rec.nodeId,
      probeId: rec.probeId ?? null, by: String(args.by ?? 'engine'), detail: gate.why
    })
    // 人工介入：待批的关键操作**只有人能批**——不唤起对话的话，任务会静默停在这里
    // （此前只写一条 approve:* 意图 + 账本；无人值守路径下用户完全看不到"在等批准"）
    this.requireInteraction(INTERACTION_KINDS.APPROVAL, {
      taskId: rec.taskId, nodeId: rec.nodeId, probeId: rec.probeId ?? null, probeName: rec.probeName ?? null,
      requestId: rec.id, pendingOp: op, action: rec.action, detail: gate.why,
      facts: { op, ...(extra.facts ?? {}) },
      sessionId: extra.parent?.session?.id ?? args.parent?.session?.id ?? null,
      dedupeKey: `approval|${rec.taskId ?? '-'}|${rec.nodeId ?? '-'}|${rec.id}`
    }, { parent: extra.parent ?? args.parent ?? null })
    return { ok: false, needsApproval: true, requestId: rec.id, error: `${gate.why}（已挂起待批：request ${rec.id}）`, gate }
  }

  /** 批准挂起的关键操作（人工在环）：执行挂起的操作并留痕（审批本身也进账本）。 */
  async approveCritical(requestId, opts = {}, parent = null) {
    const rows = this.store.query('intents', () => true)
    const req = rows.filter((r) => String(r.id) === String(requestId)).pop()
    if (!req) return { ok: false, error: `approval request not found: ${requestId}` }
    if (req.status !== 'open') return { ok: false, error: `approval request already ${req.status}` }
    const pending = req.facts?.pendingOp ?? null
    if (!pending) return { ok: false, error: 'approval request has no pending op' }
    const by = String(opts.by ?? 'human')
    // 重新执行被挂起的操作：带上 approved 标记跳过二次挂起。
    // 分支：先执行、确认 result.ok 为真后再消耗请求/记 approval PASS——旧实现先写 resolved+账本，
    // 内层 probeApi 失败仍返回 ok:true，导致批准失败也假成功且请求被消耗。
    const args = { ...(pending.args ?? {}), approved: true, by: `${by}(approved)` }
    let r
    try {
      r = pending.op === 'authority'
        ? this.probeApi('authority', { ...args, action2: 'set' })
        : this.probeApi(pending.op, args)
    } catch (error) {
      return { ok: false, approved: false, op: pending.op, error: error instanceof Error ? error.message : String(error) }
    }
    if (!r || r.ok !== true) {
      return { ok: false, approved: false, op: pending.op, error: r?.error ?? 'approved operation failed', result: r }
    }
    this.store.append('intents', { ...req, status: 'resolved', handledBy: by, handledAt: new Date().toISOString(), note: opts.note != null ? String(opts.note).slice(0, 200) : null })
    this.appendLedger({
      kind: 'approval', verdict: VERDICTS.PASS, taskId: req.taskId ?? null, nodeId: req.nodeId ?? null,
      probeId: req.probeId ?? null, by, detail: `批准 ${pending.op}（request ${requestId}）${opts.note ? '：' + String(opts.note).slice(0, 120) : ''}`
    })
    return { ok: true, approved: true, op: pending.op, result: r }
  }

  /**
   * 探针预算状态（阶段二硬配额）：本任务内该探针已花 vs 上限（显式 budgetShare > 配置默认份额）。
   * @returns {{limit:number|null, spent:number, ratio:number|null, exhausted:boolean}}
   */
  probeBudgetState(task, probeId) {
    const probe = this.probeOf(probeId)
    if (!probe) return { limit: null, spent: 0, ratio: null, exhausted: false }
    const limit = probeBudgetLimitOf(probe, task, this.config)
    if (limit == null) return { limit: null, spent: 0, ratio: null, exhausted: false }
    const ids = new Set(this.store.taskNodes(task.id).filter((n) => String(n.probe ?? '') === String(probe.id)).map((n) => String(n.id)))
    const spent = this.store.query('usage', (u) => String(u.taskId ?? '') === String(task.id) && ids.has(String(u.nodeId ?? '')))
      .reduce((s, u) => s + (Number(u.cost) || 0), 0)
    const exhausted = spent >= limit
    return { limit: round4(limit), spent: round4(spent), ratio: limit > 0 ? round4(spent / limit) : null, exhausted }
  }

  /** 节点是否被探针预算锁（该任务为部门模式 + 开关开启；standard 任务恒 false → 零行为变化）。 */
  probeBudgetLockedFor(node, task, parent = null) {
    if (this.organizationModeOf(task) !== 'department' || this.config.probeBudgetEnforce === false) return false
    if (!node?.probe) return false
    const state = this.probeBudgetState(task, node.probe)
    if (!state.exhausted) return false
    // 只记一次事件/意图（去重窗口在 publishEvent 内）
    this.publishEvent(EVENT_KINDS.BUDGET_EXHAUSTED, {
      taskId: task?.id ?? null, nodeId: node.id, probeId: node.probe,
      detail: `探针「${this.probeOf(node.probe)?.name ?? node.probe}」预算用尽（$${state.spent}/$${state.limit}）——该部门节点禁新 L2/L3`
    })
    // 人工介入：预算用尽是"钱花完了"的硬事实——提额/改派/中止三者只有人能决定；
    // 不唤起的话节点会一直卡在"禁新 L2/L3"（execute 每轮重复拦截），用户看不到原因。
    this.requireInteraction(INTERACTION_KINDS.BUDGET, {
      taskId: task?.id ?? null, nodeId: node.id, probeId: node.probe ?? null,
      probeName: this.probeOf(node.probe)?.name ?? null,
      detail: `已花 $${state.spent} / 上限 $${state.limit}`,
      facts: { spent: state.spent, limit: state.limit },
      dedupeKey: `budget|${task?.id ?? '-'}|${node.probe}|-`
    }, { parent })
    return true
  }

  /**
   * 跨探针冲突自动仲裁（阶段二"仲裁自动化"）：同一任务内多个探针给出**冲突裁决**时按规则顺序裁决
   * （上游 > 安全 > 稳定 > 最小改动 > 可回滚 > 优先级），优先级差达阈值 → 升级人工（写 intent）。
   * @returns {{resolved:Array, escalated:Array, winner:string|null}}
   */
  resolveArbitration(taskId, parent = null) {
    const task = this.store.get('tasks', taskId)
    if (!this.governanceEnabled(task)) return { resolved: [], escalated: [], winner: null }
    if (!task) return { resolved: [], escalated: [], winner: null }
    const nodes = this.store.taskNodes(taskId).filter((n) => n.governance && n.probe)
    if (nodes.length === 0) return { resolved: [], escalated: [], winner: null }
    // 冲突项：以"探针立场"为代表（可否决探针的否决 vs 其它探针的放行）
    const items = []
    for (const n of nodes) {
      const veto = n.governance.verdict === VERDICTS.VETO
      items.push({
        id: `${n.probe}:${n.id}`,
        probeId: n.probe,
        label: `${n.probe} ${veto ? '否决' : '放行'} ${n.id}`,
        security: veto,
        upstream: (n.depends_on ?? []).length === 0,
        stable: n.governance.verdict === VERDICTS.PASS,
        changeSize: 0.5,
        rollbackable: true,
        priority: veto ? 4 : (n.governance.verdict === VERDICTS.REVIEW ? 3 : 1)
      })
    }
    // 无冲突（同一立场）→ 不仲裁（避免噪声）
    const stances = new Set(items.map((i) => i.security))
    if (stances.size <= 1) return { resolved: [], escalated: [], winner: items[0]?.id ?? null }
    const r = arbitrateConflicts(items, this.config)
    this.appendLedger({
      kind: 'arbitration', verdict: r.escalated.length > 0 ? VERDICTS.REVIEW : VERDICTS.PASS,
      taskId, by: 'engine',
      detail: `跨探针冲突仲裁：自动裁决 ${r.resolved.length} 组${r.escalated.length > 0 ? `，升级人工 ${r.escalated.length} 组` : ''}`,
      winner: r.winner, resolved: r.resolved.map((x) => x.winner), escalated: r.escalated
    })
    for (const e of r.escalated) {
      this.publishEvent(EVENT_KINDS.VERDICT, {
        taskId, detail: `仲裁分歧过大（${e.a} vs ${e.b}，${e.reason}）——须人工裁决`
      })
      // 人工介入：自动仲裁无法定夺（优先级差达阈值）→ 必须有人裁决以哪一方为准；
      // 去重键含冲突双方，避免同一组合重复问（不同组合各问一次是合理的）
      this.requireInteraction(INTERACTION_KINDS.ARBITRATION, {
        taskId, detail: `${e.a} vs ${e.b}：${e.reason}`,
        facts: { a: e.a, b: e.b, gap: e.gap ?? null, rule: e.rule ?? null },
        options: [
          { id: 'a', label: `以「${e.a}」为准` },
          { id: 'b', label: `以「${e.b}」为准` },
          { id: 'keep-both', label: '各自保留（人工另行定夺）' }
        ],
        dedupeKey: `arbitration|${taskId}|${e.a}|${e.b}`
      }, { parent })
    }
    return r
  }

  /** 会话/目标 ROI 视图（阶段二"跨部门组合排序含 ROI 口径"）：任务级节点回报率排名 + 部门聚合。 */
  roiView(taskId) {
    const task = this.store.get('tasks', taskId)
    if (!task) return { ok: false, error: `task not found: ${taskId}` }
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    const srOf = (m) => this.sourceReliability(m, task.profile?.task_type)
    const rows = this.store.taskNodes(taskId)
      .filter((n) => n.type !== 'planning')
      .map((n) => {
        const r = roiOf(n, attempts, task, srOf)
        return { nodeId: n.id, probeId: n.probe ?? null, status: n.status, ...r }
      })
      .sort((a, b) => b.roi - a.roi)
    const ranked = priorityOrderOf(this.store.taskNodes(taskId).filter((n) => n.type === 'executor'), { attempts, task, successRateOf: srOf })
    return { ok: true, taskId, order: rows, ranking: probeRankingOf(ranked).filter((x) => x.roi != null) }
  }

  /** 心跳（供运维观测插件是否成功装载）。 */
  writeHeartbeat() {
    try {
      fs.mkdirSync(this.stateDir, { recursive: true })
      fs.writeFileSync(path.join(this.stateDir, 'mounted.json'), JSON.stringify({
        mountedAt: new Date().toISOString(),
        version: CORTEX_VERSION,
        moduleUrl: 'dsh-cortex',
        stateDir: this.stateDir,
        models: this.models.map((m) => m.id),
        routingMode: this.config.routingMode,
        tasks: this.store.query('tasks', () => true).length
      }, null, 2), 'utf8')
    } catch {
      /* 心跳失败不影响装载 */
    }
  }
}

/**
 * 字符串列表归一化（探针管辖范围输入用）：接受单值/数组，去空白、去重、保序。
 * @param {*} v 入参
 * @returns {string[]}
 */
export function toStrList(v) {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v]
  const out = []
  for (const item of arr) {
    const s = String(item ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 解析节点 output_schema（兼容 JSON 字符串/双层字符串化）；不附加 selfcheck/artifacts 约束。
 * 为什么不用 engine 的 toObjectSchema：那个投影会补 `_selfcheck`/artifacts 字段，直接答案不带这些字段会被误拒；
 * 这里只做“与节点声明契约一致”的 Gate0 校验。解析失败/空值按无 schema 处理（与正常执行缺省开放一致）。
 */
function schemaObjectOf(schema) {
  let parsed = schema
  for (let i = 0; i < 3 && typeof parsed === 'string'; i++) {
    try { parsed = JSON.parse(parsed) } catch { break }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
}

/** 缺省输出 schema（未声明时：结构化结果 + 自检）。注解-only 的 result 字段表示无约束 JSON。 */
export function resultSchema(tokens = 2000) {
  // result 为"注解-only"（无 type，任意 JSON 值）——受支持子集的合法无约束形式；
  // 显式 type:'json' 并非子集类型（子集 type 仅 object/array/string/number/integer/boolean/null）
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      result: { description: '无约束的任务结果（任何 JSON）' },
      _selfcheck: {
        type: 'object', additionalProperties: false,
        properties: {
          completed: { type: 'array', items: { type: 'string' } },
          missing: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'number' },
          evidence: { type: 'string' }
        },
        required: ['completed', 'missing', 'confidence', 'evidence']
      }
    },
    required: ['result', '_selfcheck']
  }
}

function defaultModelsPath() {
  // 包内布局为 node_modules/dsh-cortex/lib/service.js + node_modules/dsh-cortex/config/models.yaml，
  // 从 lib/ 上溯一级即可（此前 '..','..' 上溯两级解析到 node_modules/config/models.yaml——不存在，
  // 导致 loadModels 静默回退内置 3 模型，config/models.yaml 的 21 条条目全部丢失）。
  // 用 URL 相对 import.meta.url 解析，不依赖层级假设——比 path.resolve(here,'..','..',...) 稳健。
  return fileURLToPath(new URL('../config/models.yaml', import.meta.url))
}

function serializedBudget(budget) {
  return { limit: budget.limit, split: budget.split, pools: budget.pools, used: { ...budget.used }, currency: 'USD' }
}

function normalizeReviewStatus(status) {
  return ['complete', 'incomplete', 'failed', 'ambiguous'].includes(status) ? status : 'ambiguous'
}

/** model tier → 执行者角色（B/C/工具等，KPI 用）。 */
function roleOfTier(tier) {
  if (tier === 'L1') return ROLES.B
  if (tier === 'L2') return ROLES.C
  if (tier === 'L3') return ROLES.C
  return ROLES.L0
}

// ─────────────────────── STOP-2 观测 MQC（需求 4.11，真实落地） ───────────────────────

/**
 * 观测边际质量成本（Observed MQC）：对单节点的路由候选（ranked，按成本升序取起点 = 最便宜候选）
 * 计算"实际升级"的 ΔQ/ΔC——选中模型相对最便宜候选的每单位成本换回的质量提升。
 * - 选中 = 最便宜（未升级）→ 无优化问题，返回 Infinity；
 * - 无可比候选（<2 个）→ 返回 null（调用方忽略）；
 * - 候选都是 0 成本（本地免费）→ 按 ΔQ 判定（≥0 → Infinity；否则 0）。
 * @param {Array} ranked 路由候选 [{model, quality, costPerCall}]
 * @param {string} chosenModelId 实际执行模型 id
 * @returns {number|null}
 */
export function observedMqcOf(ranked, chosenModelId) {
  if (!Array.isArray(ranked) || ranked.length < 2) return null
  const byCost = [...ranked].sort((a, b) => (a.costPerCall ?? 0) - (b.costPerCall ?? 0))
  const start = byCost[0]
  const end = byCost.find((x) => x.model === chosenModelId) ?? start
  const dC = (end.costPerCall ?? 0) - (start.costPerCall ?? 0)
  const dQ = (end.quality ?? 0) - (start.quality ?? 0)
  if (dC <= 1e-12) return dQ >= 0 ? Infinity : 0
  return dQ / dC
}

/**
 * STOP-2 判定：存在"实际升级且平均 ΔQ/ΔC < mqcThreshold"→ 停止优化（true）；
 * 无升级行为（全选最便宜 / 无可比候选）→ false（未触发）。
 */
function mqcStopOf(mqcValues, threshold) {
  const finite = mqcValues.filter((v) => Number.isFinite(v))
  if (finite.length === 0) return false
  const avg = finite.reduce((s, v) => s + v, 0) / finite.length
  return avg < threshold
}

const DIM_KEYS = ['correctness', 'completeness', 'instruction_following', 'consistency', 'groundedness', 'format_validity', 'safety']

/**
 * 性价比（综合价值）与 Pareto 前沿（需求 4.12）：
 * - valueScore = (avgQuality × successRate) / avgCost（成本为 0 或缺失 → null，非价格模型不越权比价）；
 * - pareto：以（平均质量 ↑，平均成本 ↓）为支配序识别非支配解（存在更好既不更贵也不更差的模型 → 被支配）。
 * @returns {{valueScore?: number, pareto: string[]}} 记录原地附加 valueScore
 */
export function valueAndPareto(records) {
  for (const r of records) {
    if (Number.isFinite(r.avgCost) && r.avgCost > 0) {
      r.valueScore = round4((Number(r.avgQuality) || 0) * (Number(r.successRate) || 0) / r.avgCost)
    } else {
      r.valueScore = null
    }
  }
  const pareto = []
  for (const r of records) {
    const dominated = records.some((o) => {
      if (o === r) return false
      const bid = Number.isFinite(o.avgCost) && Number.isFinite(r.avgCost)
      const qBetter = (Number(o.avgQuality) ?? 0) >= (Number(r.avgQuality) ?? 0)
      const cNotWorse = bid ? o.avgCost <= r.avgCost : false
      const strict = (Number(o.avgQuality) ?? 0) > (Number(r.avgQuality) ?? 0) || (bid && o.avgCost < r.avgCost)
      return qBetter && (bid ? cNotWorse : true) && strict
    })
    if (!dominated) pareto.push(r.modelId)
  }
  return { pareto }
}

/** 各维度平均（评测"各维度能力评估"核心输出）。 */
function averageDims(dimsList) {
  if (dimsList.length === 0) return null
  const out = {}
  for (const key of DIM_KEYS) {
    const values = dimsList.map((d) => d[key]).filter((v) => typeof v === 'number')
    out[key] = values.length > 0 ? round4(values.reduce((s, v) => s + v, 0) / values.length) : 0
  }
  return out
}

/** 按 capability 分组统计成功率（能力矩阵）。 */
function capabilityStats(caseResults) {
  const byCap = new Map()
  for (const r of caseResults) {
    const cap = String(r.capability ?? 'general')
    if (!byCap.has(cap)) byCap.set(cap, { total: 0, success: 0 })
    const s = byCap.get(cap)
    s.total++
    if (r.status === 'complete') s.success++
  }
  const out = {}
  for (const [cap, s] of byCap) out[cap] = { total: s.total, successRate: s.total > 0 ? s.success / s.total : 0 }
  return out
}

function round6(value) {
  return Math.round(value * 1e6) / 1e6
}

// ─────────────────────── 模块级工具函数 ───────────────────────

/**
 * 启发式模型条目：把 DSH ctx.llm 目录里的第三方模型映射为 Cortex 注册表条目。
 * tier/能力/价格/延迟/质量按模型 id 命名与 provider 归属启发式归类；
 * 用户可在 config/models.yaml 以同 id 静态条目覆盖（静态优先）。
 */
export function heuristicModelEntry(provider, info) {
  const id = info.id
  const name = info.name ?? id
  const text = `${id} ${name}`.toLowerCase()
  const local = provider !== 'deepseek-official' && provider !== 'deepseek'
  // tier 启发式：本地模型封顶 L2（本地推理资源≠云端强模型）；云端大参/推理型 → L3
  const big = /\bpro\b|reason|\bxl\b|\b(?:27b|32b|40b|52b|70b|72b|110b|120b|235b|671b)\b/i.test(text)
  const vision = /\bvision\b|multimodal|\bvl\b|image/i.test(text)
  const tier = vision ? 'L2' : big ? (local ? 'L2' : 'L3') : 'L1'
  // 能力启发式
  // vision/multimodal 模型补 image_analysis 标签——此前动态发现的视觉模型无该能力 →
  // 图片任务候选过滤被淘汰（只能靠恢复引擎 mediaModalityGap 兜底），图片路由未闭环
  const capabilities = tier === 'L3'
    ? ['planning', 'complex_reasoning', 'conflict_arbitration', 'final_review', 'synthesis', 'general']
    : tier === 'L2'
      ? ['extraction', 'structured_extraction', 'classification', 'document_analysis', 'general', ...(vision ? ['image_analysis'] : [])]
      : ['classification', 'structured_extraction', 'rewrite', 'summarization', 'evaluation', 'general']
  // 本地推理（unsloth/lmstudio/ollama 等）成本近似为算力成本，显著低于云端；云端未知 provider 算中价
  const price = local
    ? { inputPer1k: 0.000002, outputPer1k: 0.000006, cachedPer1k: 0.0000004 }
    : { inputPer1k: 0.0006, outputPer1k: 0.002, cachedPer1k: 0.00012 }
  const size = /(\d+)b/.exec(text)
  const sizeGb = size ? Number(size[1]) : 0
  return {
    id, provider, tier, status: 'active',
    capabilities,
    price,
    // 本地模型按参数量与 provider 延迟估计；云模型给中速估计
    latencyP95Ms: local ? (sizeGb >= 27 ? 60000 : 30000) : 6000,
    successRate: local ? 0.95 : 0.98,
    failureRate: local ? 0.05 : 0.02,
    defaultQuality: tier === 'L3' ? 0.9 : tier === 'L2' ? 0.78 : local ? 0.65 : 0.75,
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    discovered: true,
    source: `dsh-llm:${provider}`
  }
}

/**
 * 策略跳层：从沉淀策略生成一级任务树建议（供 cortex_decompose 直接复用）。
 * 模板带 goal/契约/规格时原样复用（旧策略无这些字段 → 退回类型名占位，向后兼容）；
 * depends_on 按"深度 1 节点同序映射"翻译为新任务 id（模板 id 随任务变化，索引/顺序才稳定）。
 */
export function buildSuggestedTree(policy) {
  const pattern = policy?.decomposition_pattern ?? []
  if (pattern.length === 0) return null
  const nodePolicies = policy?.node_policies ?? []
  const top = pattern.filter((p) => p.depth === 1)
  const idOf = new Map(top.map((p, i) => [p.id, `T0.${i + 1}`]))
  return top.map((p, i) => {
    const np = nodePolicies.find((n) => n.node_type === p.task_type) ?? {}
    const deps = (Array.isArray(p.depends_on) ? p.depends_on : []).map((d) => idOf.get(d)).filter(Boolean)
    const goal = typeof p.goal === 'string' && p.goal.trim() !== '' ? p.goal : `${p.task_type}（步骤 ${i + 1}）`
    return {
      goal,
      task_type: p.task_type,
      capability: np.capability?.length ? np.capability : ['general'],
      // compute 规格 ⇒ 引擎确定性节点（type 必须跟随，否则规格被当普通执行器使用）
      type: p.compute_spec ? 'compute' : 'executor',
      ...(p.compute_spec ? { compute: p.compute_spec } : {}),
      ...(p.output_schema ? { output_schema: p.output_schema } : {}),
      ...(deps.length > 0 ? { depends_on: deps } : {}),
      quality_target: np.quality_target ?? policy?.quality_rules?.target ?? 0.9
    }
  })
}

/**
 * DAG 依赖分层：按 depends_on 计算"本批节点"内的依赖层级；
 * 同层节点无相互依赖 → 可并行。外部/跨批依赖不阻塞本批（调用方保证批内先跑前置）。
 */
export function dependencyLevels(nodes) {
  const byId = new Map(nodes.map((n) => [n.id, n]))
  const pending = new Map(nodes.map((n) => [n.id, new Set((n.depends_on ?? []).filter((d) => byId.has(d)))]))
  const levels = []
  let remaining = nodes.length
  while (remaining > 0) {
    const ready = [...pending.entries()].filter(([, deps]) => deps.size === 0).map(([id]) => id)
    if (ready.length === 0) {
      // 环（异常配置）：全部进入最后一层并按序执行，避免死循环
      levels.push([...pending.keys()].map((id) => byId.get(id)))
      break
    }
    levels.push(ready.map((id) => byId.get(id)))
    for (const [id, deps] of pending) deps.delete(...ready)
    for (const [id, deps] of pending) if (ready.includes(id)) pending.delete(id)
    remaining -= ready.length
  }
  return levels
}

/** 有限并发池：并行执行 thunks，保证同一时刻最多 maxInFlight 个。 */
export async function settlePool(thunks, maxInFlight = 4) {
  const results = new Array(thunks.length)
  let index = 0
  const workers = Array.from({ length: Math.min(maxInFlight, thunks.length) }, async () => {
    for (;;) {
      const i = index++
      if (i >= thunks.length) return
      try {
        results[i] = await thunks[i]()
      } catch (error) {
        results[i] = { error: error instanceof Error ? error.message : String(error) }
      }
    }
  })
  await Promise.all(workers)
  return results
}

/** 未完成叶子节点数（预算单次上限估算用）。 */
export function pendingLeafCount(store, taskId) {
  return store.leafNodes(taskId).filter((n) => !['complete', 'accepted', 'replaced', 'human_review'].includes(n.status)).length
}

/** 评测用自检抽取（Gate1 元信息）。 */
function extractSelfCheckForEval(value) {
  if (value === null || typeof value !== 'object') return null
  const self = value._selfcheck ?? value.selfCheck ?? null
  if (self === null || typeof self !== 'object') return null
  return {
    confidence: typeof self.confidence === 'number' ? self.confidence : null,
    missing: Array.isArray(self.missing) ? self.missing : []
  }
}

function normalizeNextAction(action) {
  return ['accept', 'retry', 'switch', 'decompose', 'escalate', 'veto'].includes(action) ? action : 'escalate'
}

function collectUsageSafe(events) {
  const usage = { input: 0, output: 0, cached: 0 }
  if (!Array.isArray(events)) return usage
  for (const event of events) {
    if (event?.type !== 'assistant/message' || !event?.data?.usage) continue
    const u = event.data.usage
    // 同 executor.collectUsage：inputTokens 为未缓存输入 → input 计入缓存读写总量（计费输入总量）
    const cached = (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
    usage.input += (u.inputTokens ?? 0) + cached
    usage.cached += cached
    usage.output += u.outputTokens ?? 0
  }
  return usage
}

function num(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

/** 中位数（离群鲁棒：A 单位成本估计用——均值会被会话首条/超长上下文行整体拉高）。空数组 → 0。 */
function medianOf(values) {
  const v = (Array.isArray(values) ? values : []).filter((x) => Number.isFinite(x)).sort((a, b) => a - b)
  if (v.length === 0) return 0
  const m = Math.floor(v.length / 2)
  return v.length % 2 === 1 ? v[m] : (v[m - 1] + v[m]) / 2
}

/** 该会话已记录的投影用量快照（差分内存，重启重建）。 */
export function diffOfUsage(prev, cur) {
  if (!prev) return cur
  return {
    input: Math.max(0, (cur.input ?? 0) - (prev.input ?? 0)),
    output: Math.max(0, (cur.output ?? 0) - (prev.output ?? 0)),
    cached: Math.max(0, (cur.cached ?? 0) - (prev.cached ?? 0))
  }
}

/**
 * 从会话 tokenUsage 状态（0.3 sessionData 只读视图 / 旧 sessionProjections.stateOf，经兼容层）的返回值提取计费 token 拆分。
 * 真实投影状态是**嵌套** `{ totals: {uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}, last }`
 * （见 @deepseek-ai/dsh-token-meter 的 tokenUsageProjectionDefinition.stateSchema），但此前读取处都写扁平
 * `tu.uncachedInputTokens` → 永远 undefined → 投影链路从未命中，实机退化到 tokenMeter.totalTokens（output=0）→
 * A 主模型成本漏计输出 token（实测低估 70%+）。此函数兼容嵌套（真实）与扁平（旧宿主/测试 mock）两种形态。
 * @param {object} tu 投影返回值（嵌套或扁平）
 * @returns {{input:number, output:number, cached:number, uncached:number}|null} 无有效数据返回 null
 */
export function projectionTokensOf(tu) {
  // 解析逻辑收敛到 dsh-compat.tokenUsageProjectionOf（executor 同样需要，避免两处口径分叉）
  return tokenUsageProjectionOf(tu)
}

/** 无缓存的保守命中率（会话重复前缀）；provider 上报 cached 时用真实值。 */
// 双定义同步点——与 lib/engine/granularity.js 同名常量保持一致
// （依赖方向：service→engine 已有，engine 反向导入会循环；两处同源注释互指）
export const A_CACHE_HIT_RATIO = 0.85

/** 官方峰谷判定（实现迁至 lib/engine/peak.js，可注入时钟/配置；导出保留——无配置时语义与历史一致）。 */
export const isPeakNow = (d = new Date()) => peakIsPeakNow(d)

/**
 * 主模型（A）调用成本估算（deepseek 官方定价语义）：
 * - provider 上报 cached 时按真实拆分（cacheReadTokens+WriteTokens）；
 * - 未上报时按 85% 命中率保守拆分（会话重复前缀缓存，cachedPer1k = 官方缓存命中价折算）；
 * - 第三参兼容历史布尔（peak=true 按官方高峰时段价 ×2）与显式 scale 数值（peakPricing.multiplier 可配）；
 * - 结算时刻判定峰谷（跨区间差分不拆分——与历史语义一致，仅统一子模型侧口径）；缺价按 0 计（不虚标）。
 */
export function estimateACost(tokens = {}, model = null, peakOrScale = false) {
  const price = model?.price ?? {}
  const inputPer1k = price.inputPer1k ?? 0
  const outputPer1k = price.outputPer1k ?? 0
  const cachedPer1k = price.cachedPer1k ?? inputPer1k * 0.25
  const input = Math.max(0, num(tokens.input))
  const output = Math.max(0, num(tokens.output))
  const usedCached = Math.max(0, num(tokens.cached))
  const hit = usedCached > 0 ? Math.min(usedCached, input) : Math.round(input * A_CACHE_HIT_RATIO)
  const miss = Math.max(0, input - hit)
  const base = (hit / 1000) * cachedPer1k + (miss / 1000) * inputPer1k + (output / 1000) * outputPer1k
  const scale = typeof peakOrScale === 'number' ? peakOrScale : (peakOrScale ? 2 : 1)
  return base * scale
}
