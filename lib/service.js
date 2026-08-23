/**
 * CortexService：引擎门面。持有存储、模型注册表、路由配置，
 * 向工具/命令层提供高层操作（start/decompose/execute/review/recover/policy/report）。
 * @module dsh-cortex/service
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'
import { JsonlStore, newId } from './engine/store.js'
import { buildFingerprint, fingerprintSimilarity, classifyReuse, REUSE_DIRECT, REUSE_LIGHT_CHECK, templateScoreOf, policyFamilies as familyAgg } from './engine/fingerprint.js'
import { routeNodes, driftOf } from './engine/router.js'
import { scoreQuality, agreement, classifyAgreement, selfCheckQuality, asQualityScore, normalizeDimScores, agreeWithExpected, fuseCorrectness, accumulateDimProfile, gate0Check } from './engine/quality.js'
import { assessGranularity, A_CTX_OVERHEAD } from './engine/granularity.js'
import { decideRecovery, learnFromFailure, FAILURE_TYPES, RECOVERY_ACTIONS, DEFAULT_RECOVERY_LIMITS } from './engine/recovery.js'
import { executeNode, cacheResult, computeCost, runChatCompletion, parseJsonText, modelAcceptsImage } from './engine/executor.js'
import { taskKpi, globalKpi, ROLES, A_TOOL_KINDS } from './engine/kpi.js'
import { createBudget, spend, checkStop, isDegraded, remaining, DEFAULT_S_TIER_QUOTA, sTierUsageOf, sTierCheck, isSTier } from './engine/budget.js'
import { budgetAdviceOf } from './engine/kpi.js'
// 第 88 轮：L0 确定性计算引擎——统计/计数由引擎算，模型只做提取（V8.0 §5.1 L0 档）
import { computeStats, statisticsNode, mergeRecords, recordsAgree, inferComputeSpec, schemaKeyToOp, normalizeComputeInput, wordsFromRecords } from './engine/compute.js'
// 第 89 轮：L0 能力库——AI 生成的确定性工具函数，运行时积累/先查后建/版本演进
import { compileL0, runL0, validateL0Candidate, matchL0, slugOf, l0Summary, jsonSafe, termsOf, unwrapFence, L0_DISABLE_AFTER_FAILURES } from './engine/l0.js'

/** 默认执行器输出上限（tokens）：约束子智能体输出规模，防止思考/工具循环导致成本失控。 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 2048

/** 偏好内容覆盖阈值（第 67 轮）：偏好内容覆盖任务场景的比例 ≥ 该值时采用偏好模型。 */
export const PREFERENCE_REASON_COVERAGE = 0.5

/**
 * 统计提取契约（第 88 轮：统计节点 = 提取（模型）+ 计算（引擎））。
 * 模型只输出 records（确定性合并/统计由引擎完成）——与节点自身 output_schema 无关；
 * 节点 output_schema 若声明统计键（count/sum/avg/...）则引擎按键名映射产出（未映射键不编造）。
 */
export const EXTRACT_CONTRACT = Object.freeze({
  type: 'object',
  properties: { records: { type: 'array', items: {} } }, // 字符串或对象都允许（词元/实体均可作记录）
  required: ['records'],
  additionalProperties: false
})

/** 执行反馈画像最小样本数（第 69 轮）：真实任务执行样本 ≥ 该值时，路由以执行成功率替代静态成功率。 */
export const EXEC_PROFILE_MIN_SAMPLES = 3

/**
 * 递归查找对象/数组中第一个含 `function run(` 的字符串（第 89 轮补：L0 生成器包装键名不可枚举时的兜底；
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
 * 偏好内容词元化：拉丁词/数字（≥2 字符）+ 中文连续段的二元组（单字孤立用单字）。
 * 偏好内容通常短句（如“文档分析与图片描述”），二元组能表达中文短语的叠词特征。
 */
export function prefReasonTerms(text) {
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

/**
 * 偏好内容对任务场景的覆盖度（0..1）：偏好内容词元命中场景文本的比例（recall），
 * 即“该任务特性是否被偏好内容描述”；命中率 ≥ PREFERENCE_REASON_COVERAGE 才采用偏好模型。
 * 纯代码近似（3-gram 短句覆盖）——复用 DSH 现有能力约束，不引入 embedding 服务。
 */
export function prefReasonCoverage(reason, contextText) {
  const terms = prefReasonTerms(reason)
  if (terms.size === 0) return 1 // 无词元（空/纯符号）→ 视为未限定（旧行为）
  const ctx = prefReasonTerms(String(contextText ?? ''))
  let hit = 0
  for (const t of terms) if (ctx.has(t)) hit++
  return round4(hit / terms.size)
}

/**
 * 质量敏感评级（第 87 轮/V3）：该节点依赖的模型能力对质量的影响级别——
 * S=高难/纠偏（复杂规划、仲裁、终审、纠偏：需强推理，由 strongestOf 专属承担）；
 * M=弱能力可投票（常规规划、数值/统计、关键评测、视觉细节：能力较差的子 agent 多次执行投票汇总）；
 * L=常规执行（弱/中模型即可）；E=无模型（引擎纯函数）。
 */
export function qualitySensitiveOf(node) {
  // E=无模型（引擎纯函数）：compute 节点/引擎确定性计算——不消耗模型、结果确定（第 88 轮）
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
  // M：常规规划、数值/统计、关键评测、视觉细节（弱模型多次执行→投票汇总）
  if (has(/image_analysis|vision|图片|图像|视觉|统计|计数|比例|percentage|count|evaluation|评测|评价|评估|planning|规划|拆分|split/)) return 'M'
  return 'L'
}

/**
 * 角色评分（第 87 轮/V3）：模型对某敏感节点的适合度（0..1）——按环节能力对画像打分：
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
  // 第 87 轮/V3：敏感档表现优先（bySensitivity[level] 实测成功率），无样本回退整体 exec/静态
  const seg = model.exec?.bySensitivity?.[level]
  const exec = seg?.attempts
    ? seg.complete / seg.attempts
    : (model.exec?.attempts ? model.exec.complete / model.exec.attempts : (model.successRate ?? 0.95))
  return Math.round(q * exec * 10000) / 10000
}

/** 最强可得模型排序（第 87 轮/V3）：tier 降序 → defaultQuality → measured 质量（profiles 实测优先）→ exec 成功率。 */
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
 * 大文本分片（第 81 轮：单步大文件 → 拆分多个子 agent 并行处理 → 聚合节点合并）：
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

/** 默认预置模型（工具/规则驱动，无模型调用）。 */
export const L0_ENTRY = Object.freeze({ id: 'tool', provider: 'local', tier: 'L0', status: 'active', capabilities: ['all'], price: { inputPer1k: 0, outputPer1k: 0 }, latencyP95Ms: 0, successRate: 1, failureRate: 0, defaultQuality: 1 })

/** 默认路由/边界配置。 */
export const DEFAULT_CONFIG = Object.freeze({
  maxDepth: 6,
  maxTotalNodes: 50,
  maxChildrenPerNode: 10,
  maxReplan: 3,
  maxRetryPerNode: 2,
  maxUpgrade: 2,
  mqcThreshold: 0.1,
  cacheL2Threshold: 0.88, // L2 语义（近重复）缓存阈值：≤0 关闭；0..1 高度近重复才回放
  cacheTtlMs: 0, // 缓存新鲜度（毫秒）：0=不限（版本键已承担新鲜语义）
  disciplineActivityWindowMs: 15 * 60 * 1000, // 编排纪律抑制窗口：会话内任务 15 分钟无活动即恢复提示拆解
  mediaPolicy: 'auto', // 媒体输入策略：auto（媒体→agent+契约+降级承诺）| reject（明确拒绝）| pass_through（放行 MCP 处理）
  // executorExtraTools: ['web_search', 'web_fetch'] // 执行器只读扩展（缺省如上；显式数组=精确集合）
  driftPenaltyWeight: 1, // 质量漂移对路由评分的惩罚吸收系数（delta<0 时 quality×(1+delta×w)）
  routingMode: 'balanced',
  // 第 87 轮（V3）：最强模型回退链——配置的 strongestModel 须 active 才采用；
  // 未配置/不可用 → 派生（tier→defaultQuality→measured→exec 成功率 排序第一，即当前最强可得）；
  // 随画像（评测/exec）动态变化，S 档（复杂规划/仲裁/终审/纠偏）角色永不空转
  strongestModel: null,
  // 自动 qualityFirst：任务画像 quality_requirement≥0.9 ∥ complexity≥0.8 ∥ risk≥0.8 → 自动 qualityFirst（A 无需手工）
  qualityFirstAuto: true,
  // 敏感档（M：规划/数值/关键评测/视觉）自动多轮投票（同节点 repeat_vote 轮次；≤1 关闭）
  sensibleVotes: 3,
  // 第 89 轮：L0 缺失且节点声明 l0 时自动 AI 生成（先查后建；验证通过才入库执行）
  l0AutoGenerate: true,
  // 第 91 轮：S 档配额硬控制（V8.0 §8.2）——maxCallsPerNode/maxCostPerTask/maxCostRatio；超限时最强委托回退/跳过/报错
  sTierQuota: DEFAULT_S_TIER_QUOTA,
  // 第 92 轮：模板降级阈值（§10.2）——连续 N 次失败 → 模板 degraded（匹配跳过；0=关闭自动降级）
  policyDegradeAfterFailures: 2,
  // 第 96 轮：Gate2 抽查自动化——sensitivity：M/S 敏感节点（质量目标≥gate2AutoMinQuality）自动触发轻量评估（质量池行动化）；all：全部完整节点；none：关闭
  gate2Auto: 'sensitivity',
  gate2AutoMinQuality: 0.85,
  // 纠偏子 Agent（第 87 轮/V3）：recover 升级/复杂失败时自动生成纠偏建议并应用（默认 false——仅建议，A 决定）
  fixAgentAuto: false,
  // 第 103 轮：蒸馏数据集（§4.13 学习链⑤）——L3（最强档）高质量输出入列（微调素材）；质量≥distillMinQuality；0=关闭
  distillMinQuality: 0.9,
  distillMaxRows: 500,
  budgetSplit: { plan: 0.1, exec: 0.7, quality: 0.1, emergency: 0.1 },
  evaluatorModel: 'deepseek-v4-flash',
  promptVersion: 'v1',
  knowledgeVersion: 'v1',
  maxParallel: 4
})

/** 插件版本（心跳/统计/控制台展示）。 */
export const CORTEX_VERSION = '0.2.0'

export class CortexService {
  /**
   * @param {object} ctx Cordis Context（logger 可选）
   * @param {object} config 插件配置
   */
  constructor(ctx, config = {}) {
    this.ctx = ctx
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.stateDir = config.stateDir ?? path.join(process.env.DSH_HOME ?? path.join(process.env.USERPROFILE ?? '.', '.dsh'), 'storages', 'cortex')
    this.log = ctx?.logger ?? { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
    this.store = new JsonlStore(this.stateDir)
    // 静态注册表（内置 + models.yaml 覆盖，深拷贝防跨实例共享）与动态发现（DSH ctx.llm）双源合并；
    // 评测画像回写（profile_overrides.json）最后应用：内置 < models.yaml < 运行反馈（跨重启保留，闭环成立）
    this._baseModels = this.loadModels(config.modelsFile ?? defaultModelsPath())
    this.applyProfileOverrides(this.loadProfileOverrides())
    // 模型启停状态（页面模型管理）：跨重启保留，构造时恢复（status active/disabled）
    this.applyModelStates(this.loadModelStates())
    // 模型偏好（第 65 轮：CLI/页面设置 → 路由优先采用；跨重启恢复）
    this._preferredModel = this.loadModelPreference()
    // 第 89 轮：L0 能力库（AI 生成的确定性工具函数，持久化跨重启积累）
    this._l0Capabilities = this.loadL0Capabilities()
    // 模型排除列表（用户指定首选模型后的去重）：静态注册与动态发现均生效
    this._excludeModels = new Set(Array.isArray(config.excludeModels) ? config.excludeModels : [])
    this.applyExcludeModels()
    this._discovered = []
    this._discoveredAt = null
    this.startedAt = Date.now()
    // 会话用量差分快照：_aUsageCache 供 recordAToolCall（工具调用明细逐次差分）；
    // _settleCache 供 settleSessionUsage（定时全对话结算，独立差分链）。
    // 两条链必须分离：共享同一快照时工具调用会把投影增量记入明细，settle 差分恒为 0，
    // 导致"未调用 Cortex 的对话"（conversation 记录）永远写不出。
    this._aUsageCache = {}
    this._settleCache = {}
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
    const proj = this.ctx?.get?.('sessionProjections')
    const meter = this.ctx?.get?.('tokenMeter')
    if (!agents?.list) return 0
    let n = 0
    try {
      for (const agent of agents.list()) {
        const session = agent?.session
        if (!session) continue
        // ① 会话投影（真实 provider 用量；仅有记录时有效） ② tokenMeter 重放计量
        let cur = null
        const tu = proj?.stateOf?.(session, 'tokenUsage')
        if (tu && typeof tu.uncachedInputTokens === 'number') {
          cur = {
            input: (tu.uncachedInputTokens ?? 0) + (tu.cacheReadTokens ?? 0),
            output: tu.outputTokens ?? 0,
            cached: (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0)
          }
        } else if (meter?.measure) {
          const m = meter.measure(session)
          const u = m?.baseline?.kind === 'usage' ? m?.baseline?.usage : null
          if (u && typeof u.input === 'number') {
            cur = { input: u.input, output: u.output ?? 0, cached: u.cached ?? 0 }
          } else if (typeof m?.totalTokens === 'number' && m.totalTokens > 0) {
            cur = { input: m.totalTokens, output: 0, cached: 0 }
          }
        }
        if (!cur) continue
        // 独立差分链：仅相对"上次结算点"记增量（工具调用明细由 recordAToolCall 另链记账，互不吞噬）
        const prev = this._settleCache?.[session.id]
        const diff = prev ? diffOfUsage(prev, cur) : cur
        this._settleCache[session.id] = cur
        if ((diff.input ?? 0) + (diff.output ?? 0) <= 0) continue
        const modelId = agent.options?.model ?? '主模型(supervisor)'
        const model = this.model(modelId)
        const cost = estimateACost(diff, model, isPeakNow())
        this.store.append('usage', {
          id: newId('usag'), taskId: null, nodeId: null, role: ROLES.A, kind: 'conversation',
          model: modelId, tier: model?.tier ?? 'L2', tokens: diff, cost, estimated: false,
          sessionId: String(session.id ?? ''), // 会话级去重键（KPI/趋势图按会话取总账，明细不双计）
          at: new Date().toISOString(), label: 'conversation usage'
        })
        n += 1
      }
    } catch { /* 结算失败不影响会话运行（下一轮重试） */ }
    return n
  }

  /**
   * 僵尸任务巡检终态化：running 任务超过 activityWindow 无任何活动（无尝试/决策/更新）→
   * 标记 failed（防僵尸任务堆积：①历史任务永远 running ②抑制编排纪律注入——第 46-53 轮即此）。
   * 每 60s settle 定时器调用（幂等：已终态跳过）。@returns 本次终态化的任务数
   */
  retireZombieTasks(activityWindowMs = 4 * 3600 * 1000) {
    let retired = 0
    try {
      const running = this.store.query('tasks', (t) => !['succeeded', 'failed'].includes(t.status))
      if (running.length === 0) return 0
      const now = Date.now()
      for (const t of running) {
        const recent = (at) => { const ts = Date.parse(at ?? ''); return Number.isFinite(ts) && now - ts < activityWindowMs }
        // 任务自身或节点尝试/决策最近活动 → 仍活跃，跳过
        if (recent(t.updatedAt ?? t.at ?? t.createdAt)) continue
        if (this.store.query('attempts', (a) => a.taskId === t.id && recent(a.at ?? a.createdAt)).length > 0) continue
        if (this.store.query('decisions', (d) => d.taskId === t.id && recent(d.at ?? d.createdAt)).length > 0) continue
        this.store.update('tasks', { ...t, status: 'failed', stoppedAt: new Date().toISOString(), stopReason: 'zombie-retired' })
        this.policyMetricsOf(this.store.get('tasks', t.id)) // 第 92 轮：僵尸失败同样计入模板表现（降级依据）
        retired += 1
      }
    } catch { /* 巡检失败不影响运行 */ }
    return retired
  }

  /**
   * 是否存在**活跃** Cortex 任务——编排纪律条件注入判定。
   * 严格"running 即活跃"会因僵尸任务（历史轮次 running 未终态、执行卡死）恒真，
   * 静默抑制纪律注入 → 后续对话不再提示拆解（第 46-53 轮即此）。
   * 判定：status 非终态 且 任务或节点有最近活动（窗口配置 disciplineActivityWindowMs，缺省 15 分钟）。
   * 第 57 轮修正（"当前正常对话仍未触发任务拆解"实机根因）：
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
    const running = this.store.query('tasks', (t) => !['succeeded', 'failed'].includes(t.status))
    if (running.length === 0) return false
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
      if (this.store.query('attempts', (a) => a.taskId === t.id && recent(a.at ?? a.createdAt)).length > 0) return true
      if (this.store.query('decisions', (d) => d.taskId === t.id && recent(d.at ?? d.createdAt)).length > 0) return true
    }
    return false
  }

  /** 应用排除列表（如"9B 只保留 Qwen3.8-9B-GGUF"）。 */
  applyExcludeModels() {
    if (this._excludeModels.size === 0) return
    this._baseModels = this._baseModels.filter((m) => !this._excludeModels.has(m.id))
    this._discovered = (this._discovered ?? []).filter((m) => !this._excludeModels.has(m.id))
  }

  /** 生效模型注册表：静态条目优先，动态发现只补充静态未覆盖的模型。 */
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
    const discovered = []
    let providers = []
    try {
      providers = llm.listProviders().map((p) => p.id)
    } catch (error) {
      this.log.warn(`cortex: listProviders 失败: ${error.message}`)
      return []
    }
    for (const provider of providers) {
      let catalog = []
      try {
        catalog = await llm.listModels(provider)
      } catch (error) {
        this.log.debug(`cortex: listModels(${provider}) 失败: ${error.message}`)
        continue
      }
      for (const info of catalog) {
        const id = info?.id
        if (!id || this._baseModels.some((m) => m.id === id) || this._excludeModels.has(id)) continue
        discovered.push(heuristicModelEntry(provider, info))
      }
    }
    this._discovered = discovered
    this._discoveredAt = new Date().toISOString()
    if (discovered.length > 0) {
      this.log.info(`cortex: 动态发现模型 ${discovered.length} 个（${discovered.map((m) => m.id).join(', ')}）`)
    }
    this.writeHeartbeat()
    return discovered
  }

  /** 装载模型注册表（内置 + models.yaml 覆盖，静态源，深拷贝防跨实例共享）。 */
  loadModels(file) {
    // 深拷贝条目与画像：评测回写在内存中修改条目对象，浅拷贝会让所有服务实例/测试共享突变
    const clone = (m) => ({ ...m, ...m.profiles ? { profiles: { ...m.profiles } } : {} })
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
    }
    return registry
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
      const entry = this._baseModels.find((m) => m.id === modelId)
      if (!entry || !patch || typeof patch !== 'object') continue
      if (patch.profiles && typeof patch.profiles === 'object') {
        entry.profiles = { ...entry.profiles, ...patch.profiles }
      }
      if (patch.cap_profile && typeof patch.cap_profile === 'object') {
        entry.cap_profile = { ...(entry.cap_profile ?? {}), ...patch.cap_profile }
      }
      // 各维度能力画像（第 55 轮新增：模型 × 任务类型 × 能力 × 7 维 EMA，跨重启恢复同一闭环）
      if (patch.dims_profile && typeof patch.dims_profile === 'object') {
        entry.dims_profile = { ...(entry.dims_profile ?? {}), ...patch.dims_profile }
      }
      // 第 104 轮：领域维度画像（模型 × 领域 × 任务类型/能力 EMA）——跨重启恢复（deep merge 逐领域）
      if (patch.domain_profiles && typeof patch.domain_profiles === 'object') {
        entry.domain_profiles ??= {}
        for (const [dd, vals] of Object.entries(patch.domain_profiles)) {
          if (!vals || typeof vals !== 'object') continue
          entry.domain_profiles[dd] = { ...(entry.domain_profiles[dd] ?? {}), ...vals }
        }
      }
      // 漂移基线（第 56 轮：评测首测锚定静态基准，跨重启恢复——漂移判定与路由惩罚依赖）
      if (patch.baselines && typeof patch.baselines === 'object') {
        entry.baselines = { ...(entry.baselines ?? {}), ...patch.baselines }
      }
      // 执行反馈画像（第 69 轮：真实任务执行的确定性统计——快照直接替换，计数连续累计）
      if (patch.exec && typeof patch.exec === 'object') {
        entry.exec = { ...patch.exec }
      }
      // 已验证能力集合（第 72 轮）：评测回写/实测画像的键 = "经过验证"；静态声明分值以它为界——
      // 未验证的能力在矩阵/明细中不冒充实测分值（未测试验证的能力不应有分值）
      const meas = [
        ...Object.keys(patch.profiles ?? {}), ...Object.keys(patch.cap_profile ?? {}), ...Object.keys(patch.dims_profile ?? {})
      ]
      if (patch.exec) meas.push('__exec__')
      if (meas.length > 0) entry.measured = [...new Set([...(entry.measured ?? []), ...meas])]
      if (typeof patch.baselineSuccessRate === 'number') entry.baselineSuccessRate = patch.baselineSuccessRate
      ;['successRate', 'failureRate', 'avgCost', 'avgLatencyMs', 'samples'].forEach((key) => {
        if (typeof patch[key] === 'number') entry[key] = patch[key]
      })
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
   * 评估器模型选择：配置 evaluatorModel 须 active；回退 active 且含 evaluation 能力的
   * L1/L2 小模型；再回退任意 active 模型（禁用模型绝不作为评估器调用）。
   */
  activeEvaluatorModel() {
    return this.activeModel(this.config.evaluatorModel)
      ?? this.models.find((m) => m.status === 'active' && (m.tier === 'L1' || m.tier === 'L2') && (m.capabilities ?? []).includes('evaluation'))
      ?? this.models.find((m) => m.status === 'active')
      ?? null
  }

  /** 自动路由模式（第 87 轮/V3）：任务画像高价值 → qualityFirst，否则 balanced。 */
  autoMode(task) {
    const p = task?.profile ?? {}
    const highValue = Number(p.quality_requirement ?? 0) >= 0.9 || Number(p.complexity ?? 0) >= 0.8 || Number(p.risk ?? 0) >= 0.8
    if (highValue && this.config.qualityFirstAuto !== false) return 'qualityFirst'
    return this.config.routingMode
  }

  /** 最强可得模型（第 87 轮/V3）：配置 strongestModel 且 active → 采用；否则按 rankModelsByStrength 取第一。 */
  strongestOf() {
    const configured = this.config.strongestModel ? this.activeModel(this.config.strongestModel) : null
    if (configured) return { model: configured, source: 'configured' }
    const ranked = rankModelsByStrength(this.models.filter((m) => m.status === 'active'))
    return { model: ranked[0] ?? null, source: 'derived' }
  }


  /**
   * S 档配额门控（第 91 轮，V8.0 §8.2）：委托 strongest 之前校验——
   * 任务级 S 成本/占比、节点级 S 调用次数；超限返回 {ok:false, reason}。
   * @param {object} task 任务（无 → 仅节点级校验跳过，成本/占比按空用量=放行）
   * @param {string|null} nodeId 目标节点（缺省跳过节点级）
   */
  sTierGate(task, nodeId = null) {
    const quota = this.config.sTierQuota ?? DEFAULT_S_TIER_QUOTA
    const taskId = task?.id ?? null
    const usage = taskId ? this.store.query('usage', (u) => u.taskId === taskId) : []
    const attempts = taskId ? this.store.query('attempts', (a) => a.taskId === taskId) : []
    const totalCost = taskId ? this.store.query('usage', (u) => u.taskId === taskId && u.kind !== 'conversation').reduce((s, u) => s + (u.cost ?? 0), 0) : 0
    return sTierCheck(quota, usage, attempts, nodeId, totalCost)
  }

  /**
   * Gate2 抽查自动触发（第 96 轮：质量池建议的行动化——敏感节点按质量目标自动轻量评估）：
   * config.gate2Auto: 'sensitivity'（M/S 敏感且质量≥gate2AutoMinQuality）| 'all'（全部完整节点）| 'none'（关闭）；
   * E 级（引擎确定性）无需评估；显式 evaluate:'gate2' 仍为强制（不受本规则限制）。
   */
  shouldAutoGate2(task, node) {
    const mode = this.config.gate2Auto ?? 'sensitivity'
    if (mode === 'none') return false
    const sens = qualitySensitiveOf(node)
    if (sens === 'E') return false // 确定性引擎输出：无评估价值（Gate0 已校验）
    if (mode === 'all') return true
    const req = node?.quality_requirement ?? task?.profile?.quality_requirement ?? 0
    return sens !== 'L' && req >= (this.config.gate2AutoMinQuality ?? 0.85)
  }

  /** S 调用的 usage 行记账（第 91 轮：plan/review/fix/L0 生成等最强委托统一入账——可观测与配额依据）。 */
  recordSCall(taskId, nodeId, model, chat, kind, parent = null) {
    if (!model || !chat) return
    const usage = JSON.parse(JSON.stringify(chat.usage ?? { input: 0, output: 0, cached: 0 }))
    const cost = computeCost(model, usage)
    this.store.append('usage', {
      taskId: taskId ?? null, nodeId: nodeId ?? null,
      role: ROLES.C, kind, model: model.id, tier: model.tier,
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    // 第 94 轮补：子 Agent 调用计入对应预算池（plan→规划池 / review+fix→质量池 / l0→执行池）——
    // 此前池 used 仅含执行 spend()，plan/quality 恒 0%——执行期池审计口径不完整
    if (!taskId) return
    try {
      const task = this.store.get('tasks', taskId)
      if (!task || !task.budget) return
      const b = this.budgetOf(task)
      const pool = ({ 'plan-agent': 'plan', 'review-agent': 'quality', 'fix-agent': 'quality', 'l0-generate': 'exec' })[kind] ?? 'exec'
      if (spend(b, pool, cost)) this.store.update('tasks', { ...task, budget: serializedBudget(b) })
    } catch { /* 池记账失败不阻断调用记账 */ }
    // 第 103 轮：S 委托（plan/review/fix/l0 生成）的成功输出同样入蒸馏集（§4.13 学习链⑤——强模型产出是微调素材）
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
  /** 角色候选（第 87 轮/V3）：敏感节点（S/M）按 roleScore 画像排序的 active 模型列表。 */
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
    return {
      reset: true,
      at: new Date().toISOString(),
      models: this._baseModels.map((m) => m.id),
      profileOverridesCleared: true,
      before
    }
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
      const entry = this._baseModels.find((m) => m.id === modelId)
      if (!entry || !state || typeof state !== 'object') continue
      if (typeof state.enabled === 'boolean') {
        entry.status = state.enabled ? 'active' : 'disabled'
        entry.userDisabled = !state.enabled
      }
    }
  }

  /** 模型偏好持久化文件（第 65 轮：CLI/页面设置 → 路由优先采用）。 */
  modelPreferenceFile() {
    return path.join(this.stateDir, 'model_preference.json')
  }

  loadModelPreference() {
    try {
      const rec = JSON.parse(fs.readFileSync(this.modelPreferenceFile(), 'utf8'))
      // 第 67 轮：兼容旧记录（{modelId, at} 无 reason）→ reason 缺省 null（仅能力匹配即采用的旧行为）
      return rec && typeof rec.modelId === 'string'
        ? { modelId: rec.modelId, reason: typeof rec.reason === 'string' && rec.reason.trim() !== '' ? rec.reason.trim() : null, at: rec.at ?? null }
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
    // 第 67 轮：偏好内容 reason（该模型适用哪些任务）——路由按此内容覆盖匹配（未覆盖则回退，见 routeNodeOne）
    const at = new Date().toISOString()
    const normReason = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : null
    this._preferredModel = { modelId: entry.id, reason: normReason, at }
    this.saveModelPreference({ modelId: entry.id, reason: normReason, at })
    return { modelId: entry.id, at, reason: normReason }
  }

  /** 当前偏好模型 id（无 → null）。 */
  preferredModelId() {
    return this._preferredModel?.modelId ?? null
  }

  // ─────────────────────── 第 89 轮：L0 能力库（AI 生成/积累/先查后建） ───────────────────────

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
   * L0→评测用例联动（第 93 轮）：L0 能力（add/generate 成功）把样本输入/期望输出自动登记为评测用例——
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
        this.registerL0EvalCase(spec) // 第 93 轮：L0 产物→评测用例（幂等；失败不阻断）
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
        const out = runL0(spec, args.input ?? null) // 校验/超时/确定性内建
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
   * AI 生成 L0 能力（第 89 轮：运行中生成、积累优化）：最强模型单轮 chat 产出纯函数代码 →
   * validateL0Candidate（禁词/编译/超时/样例/schema/确定性）→ 通过才入库（version 演进：同名替换版本+1）。
   * 校验失败明确报错（不执行未验证代码）；可复用已有能力时返回 {reuse: id}（避免重复积累）。
   * @returns {{ok: boolean, spec?: object, source?: string, error?: string}}
   */
  async generateL0(node, task = null) {
    const { model, source: modelSource } = this.strongestOf()
    // 第 91 轮：S 档配额门控——超限拒绝生成（可换用内置 ops 或人工 add），绝不产生无预算调用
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
    // 记账（第 89 轮补；第 91 轮统一 recordSCall）：生成调用真实成本无论成败都入流水（S 档配额依据 + 审计）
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
    this.registerL0EvalCase(spec) // 第 93 轮：AI 生成产物→评测用例（幂等；失败不阻断）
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
    //    （第 90 轮实机：显式 'dedup-list' 曾被 '统计' 泛词覆盖匹配到数组长度能力）；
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
        return this.failL0Node(task, node, msg, startedAt - 0, { reason: msg, generate: true })
      }
    }
    if (!hit) {
      return this.failL0Node(task, node, 'l0: 无匹配能力（node.l0="' + (node.l0 ?? '') + '"）——请 /cortex l0 add|generate 或设置 node.l0 为已有 id', startedAt)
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

  /** 启用/禁用模型（页面模型管理）：status ↔ active/disabled，路由候选过滤即时生效。 */
  setModelEnabled(modelId, enabled) {
    const entry = this._baseModels.find((m) => m.id === modelId)
    if (!entry) throw new Error(`model not found: ${modelId}`)
    entry.status = enabled ? 'active' : 'disabled'
    entry.userDisabled = !enabled
    entry.enabledAt = new Date().toISOString()
    const states = this.loadModelStates()
    states[modelId] = { enabled, at: new Date().toISOString() }
    this.saveModelStates(states)
    return { modelId, enabled, status: entry.status }
  }

  // ─────────────────────── 任务生命周期 ───────────────────────

  /**
   * cortex_start：创建任务（画像 → 指纹 → 策略匹配 → 预算 → 根节点）。
   */
  async startTask(args, parent) {
    const profile = args.profile ?? {}
    const fingerprint = buildFingerprint(profile)
    const taskId = newId('task')
    const budget = createBudget(profile.budget_limit ?? args.budget_limit ?? 0.05, this.config.budgetSplit)
    const strategy = this.matchStrategy(fingerprint)
    const task = this.store.append('tasks', {
      id: taskId,
      status: 'running',
      goal: args.goal ?? '',
      profile,
      fingerprint: fingerprint.features,
      strategy_source: strategy.source,
      strategy_similarity: strategy.similarity,
      strategy_policy_id: strategy.policy?.id ?? null,
      // 第 101 轮：记录命中的**版本**（同 id 多版本灰度时，指标回写必须落准确版本而非最新）
      strategy_policy_version: strategy.policy?.version ?? null,
      budget: { limit: budget.limit, split: budget.split, pools: budget.pools, used: budget.used, currency: 'USD' },
      quality: null,
      input: args.input ?? null, // 任务级输入：叶子节点未显式给 input 时继承（执行器提示词必需）
      createdAtNote: new Date().toISOString(),
      sessionId: parent?.session?.id ?? null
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
      suggested_tree, granularity
    }
  }

  /** 粒度-成本评估（A 单位成本 = 近 20 次真实 A 调用均值；无真实记录按官方价估算；子模型取最便宜 active）。 */
  assessGranularity(args) {
    const aUsage = this.store.query('usage', (u) => u.role === 'A' && !u.estimated).slice(-20)
    const avgACost = aUsage.length > 0 ? aUsage.reduce((s, u) => s + (u.cost ?? 0), 0) / aUsage.length : 0
    const aModel = this.model('deepseek-v4-pro')
    const aUnitCost = avgACost > 0 ? avgACost
      : estimateACost({ input: (args.inputTokens ?? 0) + A_CTX_OVERHEAD, output: args.expectedTokens ?? 0 }, aModel)
    // 子模型取最便宜的 active（含 general 能力）——低成本执行；避免误选第一个 L1（flash 官方价 0.0002226 远贵于本地 Qwen 0.000002）
    const candidates = this.models.filter((m) => m.status === 'active' && (m.capabilities ?? []).includes('general'))
      .sort((a, b) => (a.price?.inputPer1k ?? 9) - (b.price?.inputPer1k ?? 9))
    const sub = candidates[0] ?? this.models.find((m) => m.status === 'active')
    return assessGranularity({ ...args, aPrice: aModel?.price ?? {}, subPrice: sub?.price ?? {}, aUnitCost })
  }

  /** 策略匹配：指纹相似度 + 三档分类 + 预算/质量约束复核。 */
  matchStrategy(fingerprint) {
    const policies = this.store.query('policies', (p) => p.enabled !== false && p.status === 'active')
    // 向量一律由持久化特征重建：vector 含 Set 无法 JSON 持久化（序列化会损坏为 {} 导致重启后不可迭代）
    const scored = policies.map((policy) => ({ policy, sim: fingerprintSimilarity(fingerprint, buildFingerprint(policy.fingerprint)).score }))
    const bestSim = scored.reduce((m, x) => Math.max(m, x.sim), 0)
    // 第 95 轮：**模板版本自动择优**（度量驱动灰度，无需手工金丝雀）——同指纹多版本（迭代沉淀产生 v2/v3+）
    // 在相似度持平（±0.001）的候选内按模板指标择优（评分见 templateScoreOf——第 101 轮提取共享）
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
   * 模板家族视图（第 101 轮，灰度演进对账）：按指纹分组同一策略的全版本列表——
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
    // 第 87 轮/V3：planAgent——未给 children（auto/自然规划）时由最强模型子 Agent 生成 children：
    // 每个节点都可子 Agent 完成（A 仅触发）；生成失败/不合法 → 明确报错回退 A 人工
    if (args.auto === true && children.length === 0) {
      return this.planAutomatically(taskId, parentId, task, parent, args.parent)
    }
    const existingChildren = this.store.children(taskId, parentId)
    if (existingChildren.length > 0 && args.replace === true) {
      // maxReplan 强制（需求文档 4.3 递归安全边界：max_replan 3）：重规划计数上限，
      // 达到上限拒绝——防止"拆了又拆"无限规划（旧节点标记 replaced 避免节点树重复计数）
      const replans = Number(task.replanCount ?? 0)
      if (replans >= this.config.maxReplan) throw new Error(`maxReplan exceeded (${this.config.maxReplan})`)
      for (const old of existingChildren) this.store.update('nodes', { ...old, status: 'replaced', replacedAt: new Date().toISOString() })
      this.store.update('tasks', { ...task, replanCount: replans + 1 })
    }
    const parentDepth = parent.depth ?? 0
    // 递归安全边界：深度/总数/每节点子数
    if (parentDepth + 1 > this.config.maxDepth) throw new Error(`maxDepth exceeded (${this.config.maxDepth})`)
    // 第 81 轮：单步大文件拆分——child.split {count?, by?} → N 个分片 executor（各自处理一段）+ 1 个聚合节点（合并）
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
      // 第 84 轮：聚合器作为分片的**父容器**（parentId=聚合 id；分片挂其下）——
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
    const active = allNodes.filter((n) => n.status !== 'replaced')
    // 第 81 轮：边界按展开后的实际子节点数（split 分片+聚合）核算
    if (active.length + expanded.length > this.config.maxTotalNodes) throw new Error(`maxTotalNodes exceeded (${this.config.maxTotalNodes})`)
    if (expanded.length + existingChildren.filter((c) => c.status !== 'replaced').length > this.config.maxChildrenPerNode) {
      throw new Error(`maxChildrenPerNode exceeded (${this.config.maxChildrenPerNode})`)
    }
    const created = expanded.map((child, index) => {
      const id = child._id ?? `${parentId}.${index + 1}`
      const nodeParentId = child._parentId ?? parentId
      const nodeDepth = child._depth ?? parentDepth + 1
      // 输入传播：子节点 input 显式指定 > 任务级 input > 父节点 input（执行器提示词需要实际数据）
      const input = child._piece !== undefined ? child.input : (child.input !== undefined ? child.input : (task.input ?? parent.input ?? null))
      // 第 90 轮：compute_spec 存在 ⇒ 引擎节点（planAgent 常给 type:executor+compute_spec——引擎契约优先，统计/计数必定性）
      const nodeType = (child.type === 'compute' || child.compute_spec || child.compute) ? 'compute' : (child.type ?? 'executor')
      const node = this.store.append('nodes', {
        id, taskId, parentId: nodeParentId, path: id, depth: nodeDepth,
        goal: child.goal ?? '', taskType: child.task_type ?? parent.taskType ?? 'general',
        capabilities: child.capability ?? [],
        type: nodeType,
        status: 'pending',
        quality_requirement: child.quality_target ?? parent.quality_requirement ?? 0.9,
        budget: null, // decompose 阶段不分配，execute 预算池统一控制
        risk: child.risk ?? parent.risk ?? task.profile?.risk ?? 0.5,
        input, input_refs: child.input_refs ?? null, // 文档类任务的源文件引用（agent 模式读取）
        execution_mode: child.execution_mode ?? null, // chat | agent | auto
        output_schema: child.output_schema ?? null,
        tool_allow: child.tool_allow ?? null,
        // 第 88 轮：compute 节点规格（compute_spec 权威，兼容 child.compute 简写）——引擎确定性计算依据
        compute_spec: child.compute_spec ?? child.compute ?? null,
        compute_input: child.compute_input ?? null,
        // 第 89 轮：L0 能力声明（id/名称；缺失且 auto_l0!==false 时 AI 生成）——先查后建，运行中积累
        l0: child.l0 ?? null,
        auto_l0: child.auto_l0 !== false,
        depends_on: child.depends_on ?? []
      })
      return node
    })
    // 容器化（第 61 轮）：被拆解的节点一律转为 planning 容器——此前若为 executor 型会被继续当叶子，
    // 导致 review 的 pending 判定误判（任务无法 succeeded）与 executeTree 聚合语义不一致
    // 容器化：executor 与 compute（引擎节点）被拆后一律转 planning 容器——否则 compute 容器会以"无子可执行"被引擎误执行
    this.store.update('nodes', { ...parent, status: 'decomposed', type: (parent.type === 'executor' || parent.type === 'compute') ? 'planning' : parent.type })
    this.recordAToolCall(args.parent, 'decompose', { taskId, nodeId: parentId }, `decompose ${parentId} → ${created.length} children`)
    // 第 90 轮：依赖引用解析——planAgent 常给出语义引用（如 "term_records_extraction"）而非真实 id：
    // 已匹配真实 id → 保留；否则按目标词元重叠（≥0.34 且 ≥2 共享词元）映射到同级子节点；仍无 → 保留原样（缺失依赖按已满足）
    const resolveDep = (ref) => {
      const rf = String(ref ?? '').trim().toLowerCase()
      if (!rf) return ref
      if (created.some((n) => n.id === rf)) return ref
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
    // 粒度经济性复核：本批拆分预估成本 vs 任务直接 A 基线——拆了更贵时给主模型明确警告（task 已在前文取得）
    const gran = this.assessGranularity({
      inputTokens: task?.profile?.input_tokens ?? 0, expectedTokens: task?.profile?.expected_output_tokens ?? 0,
      children: created
    })
    return { created, count: created.length, granularity: gran }
  }

  /**
   * 规划子 Agent（第 87 轮/V3）：strongestOf（未配最强→当前最强，回退链）生成拆解方案（children 数组），
   * Gate0 级校验（goal/task_type/capability/quality_target 类型）后走标准 decompose（边界/预算继承），
   * 返回带 source=plan-agent 标记；失败 → 明确报错（A 人工接管）。
   */
  async planAutomatically(taskId, parentId, task, parent, parentAgent) {
    // 第 91 轮：S 档配额门控——超限时回退**次强非 S** 模型规划（S 档永不空转≠无上限；配额优先）
    let { model, source: modelSource } = this.strongestOf()
    const gate = this.sTierGate(task, parentId)
    if (!gate.ok && isSTier(model)) {
      const next = rankModelsByStrength(this.models.filter((m) => m.status === 'active' && !isSTier(m)))[0] ?? null
      if (!next) throw new Error('plan-agent: S 档配额超限（' + gate.reason + '）且无可用次强模型——请人工拆解')
      model = next
      modelSource = 'derived-fallback-quota'
    }
    if (!model || !this.ctx?.get?.('llm')) throw new Error('plan-agent: 无可用最强模型/llm——请人工拆解')
    const prompt = [
      'You are the planning sub-agent of a task orchestration engine. Decompose the given task into 1-6 concrete subtasks.',
      'Return a SINGLE JSON object (no prose): {"children":[{"goal":"one subtask in Chinese","task_type":"one of classification|structured_extraction|rewrite|summarization|document_analysis|extraction|image_analysis|planning|general|evaluation|statistics","capability":["matching capability key"],"output_schema":{"type":"object","properties":{},"required":[]},"quality_target":0.8}]}',
      'Subtasks must be non-overlapping, jointly complete the goal, and order them by dependency (earlier first).',
      // 第 88 轮：统计/计数子任务拆为"提取(executor, records 契约)+计算(compute 引擎节点)"对——计数必定性；compute 节点可带 compute:{ops:[...]} 规格',
      'For statistics/counting subtasks, decompose into: (1) an executor subtask extracting records (output_schema {"type":"object","properties":{"records":{"type":"array","items":{"type":"object"}}},"required":["records"]}), and (2) a compute subtask with "type":"compute" (engine node — default type is executor) that depends_on the extractor subtask and has compute:{"ops":[{"op":"count"}]} or {"ops":[{"op":"term_frequency"}]}; for a frequency ranking give output_schema {"type":"object","properties":{"ranking":{"type":"array","items":{"type":"object","properties":{"term":{"type":"string"},"count":{"type":"number"}},"required":["term","count"]}}},"required":["ranking"]}.',
      '',
      'Task goal: ' + String(task.goal ?? ''),
      'Task profile: ' + JSON.stringify(task.profile ?? {}),
      'Task input (first 1500 chars): ' + JSON.stringify(task.input ?? null).slice(0, 1500)
    ].join('\n')
    // maxTokens 放宽（第 89 轮实机定位：2048 被推理模型 reasoning 耗尽 → 正文缺失/规划输出解析失败——与 L0 生成器同根因）
    const chat = await runChatCompletion(this.ctx, model, prompt, new AbortController().signal, { maxTokens: 8192, system: 'You are the planning sub-agent. Reply with ONLY the JSON object — no reasoning text, no prose.' })
    this.recordSCall(taskId, parentId, model, chat, 'plan-agent')
    if (!chat.ok) throw new Error('plan-agent: 规划输出解析失败——请人工拆解')
    let plan = null
    try { plan = JSON.parse(typeof chat.output === 'string' ? chat.output : JSON.stringify(chat.output)) } catch { throw new Error('plan-agent: 规划 JSON 非法——请人工拆解') }
    const list = Array.isArray(plan) ? plan : (Array.isArray(plan?.children) ? plan.children : null)
    if (!list || list.length === 0 || list.length > 6) throw new Error('plan-agent: 规划子任务数非法（0 或 >6）——请人工拆解')
    // Gate0 级校验（类型契约；不合法整体拒绝，避免将烂方案写入树）
    for (const c of list) {
      if (!c || typeof c.goal !== 'string' || c.goal.trim().length === 0) throw new Error('plan-agent: 子任务缺 goal——请人工拆解')
      if (c.task_type !== undefined && typeof c.task_type !== 'string') throw new Error('plan-agent: 子任务 task_type 非字符串——请人工拆解')
      if (c.capability !== undefined && !Array.isArray(c.capability)) throw new Error('plan-agent: 子任务 capability 非数组——请人工拆解')
    }
    const created = this.decompose({ taskId, parent_id: parentId, task_id: taskId, children: list, parent: parentAgent || undefined })
    return { ...created, source: 'plan-agent', planner: model.id, planSource: modelSource }
  }

  /**
   * cortex_execute：路由 + 执行 + Gate0/1 + 记账 +（可选）Gate2 + 缓存。
   */
  async execute(args, parent) {
    const taskId = args.task_id
    const task = this.store.get('tasks', taskId)
    if (!task) throw new Error(`task not found: ${taskId}`)
    const nodeIds = Array.isArray(args.node_ids) ? args.node_ids : [args.node_id].filter(Boolean)
    const nodes = nodeIds.map((id) => this.store.getNode(taskId, id)).filter(Boolean)
    if (nodes.length === 0) throw new Error('no executable nodes')
    // 第 88 轮：compute（L0 引擎节点，type='compute'）不进入模型路由/执行器——确定性引擎直接计算；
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
        budgetPerCall,
        latencyBudgetMs: task.profile?.latency_requirement_ms ?? Infinity,
        multiVote: args.multi_vote ?? 1,
        // 第 104 轮：领域维度——路由质量预测回退链携带领域（domain_profiles 优先于类型级画像）
        domain: task.profile?.domain ?? null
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
      // 第 100 轮补 4：路由失败（decision=null，如 force 禁用/模型不存在）→ **跳过执行**——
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
    // 第 88 轮：compute 引擎节点批（确定性零成本；模型批次完成后跑——依赖父结果已在上面 settle）
    if (computeNodes.length > 0) {
      const computed = await settlePool(computeNodes.map((node) => () => this.runComputeNode(task, node, args.parent, args)), maxParallel)
      // 第 90 轮：compute 异常同样留痕（与执行器同口径——否则节点停 pending 且无痕）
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
    return { taskId, results, stop, degraded: isDegraded(budget), mqcMet }
  }

  /**
   * 单节点路由决策（execute 与递归树执行共用）：
   * force_models（显式） > **模型偏好（CLI/页面设置，运行时持久化）** > defaultExecutorModel（配置） > 动态路由。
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
    // ① 运行时模型偏好（第 65/67/68 轮）——用户显式设置 = 强指令：
    // 内容覆盖（prefReasonCoverage ≥ 阈值）+ active + 质量目标 <0.9 + 非降级 → **优先采用执行**（preferred-session）。
    // 第 68 轮变更：能力标签匹配从硬门槛降级为**建议项**（prefCapabilityMismatch 仅审计+展示）——
    // 用户设置偏好后应实际调用该模型（低成本优先）；执行不达标（无视觉/unsupported/质量失败）由恢复引擎
    // switch/upgrade 自动兜底，符合"用户显式选择 > 自动路由"的语义。
    const sessionPrefId = this.preferredModelId()
    const sessionPref = sessionPrefId ? this.model(sessionPrefId) : null
    const capOkPref = needCap.length === 0 || (sessionPref?.capabilities ?? []).some((c) => needCap.includes(c))
    const prefReason = this.preferenceReason()
    const prefCovered = prefReason ? prefReasonCoverage(prefReason, prefNodeContext(node)) : 1
    if (sessionPref && sessionPref.status === 'active' && qualityOk && !env.degraded && prefCovered >= PREFERENCE_REASON_COVERAGE) {
      const capNote = capOkPref ? '' : `；能力标签不含 ${needCap.join('/')}（建议项——执行失败由恢复升级兜底）`
      const note = (prefReason ? `；偏好内容: ${prefReason}` : '') + capNote
      return {
        node,
        decision: { nodeId: node.id, chosen: sessionPref.id, provider: sessionPref.provider, tier: sessionPref.tier, mode: 'preferred-session', score: 1, quality: sessionPref.defaultQuality ?? null, costPerCall: 0, reason: 'preferred model: ' + sessionPref.id + note, degraded: env.degraded, ...(capOkPref ? {} : { prefCapabilityMismatch: true }) },
        ranked: [{ model: sessionPref.id, provider: sessionPref.provider, tier: sessionPref.tier, score: 1, quality: sessionPref.defaultQuality ?? null, successRate: sessionPref.successRate ?? 1, costPerCall: 0, latencyP95Ms: sessionPref.latencyP95Ms ?? null }]
      }
    }
    let prefSkip = null
    if (sessionPref) {
      if (sessionPref.status !== 'active') prefSkip = 'preferred model not active'
      else if (!qualityOk) prefSkip = 'preferred quality target >=0.9'
      else if (env.degraded) prefSkip = 'preferred degraded'
      else prefSkip = 'preferred reason not covered (' + round4(prefCovered) + '<' + PREFERENCE_REASON_COVERAGE + ')'
    }
    // ② defaultExecutorModel（配置级"工具模型"偏好，如 Qwen3.8-9B-GGUF）：
    // 节点能力与该模型匹配且质量目标非"强制质量优先"（<0.9）时采用，否则回退正常路由
    const pref = this.config.defaultExecutorModel ? this.model(this.config.defaultExecutorModel) : null
    const capOk = needCap.length === 0 || (pref?.capabilities ?? []).some((c) => needCap.includes(c))
    // 工具模型偏好同样要求 active（用户禁用的模型绝不作为工具模型调用）
    if (pref && pref.status === 'active' && capOk && qualityOk && !env.degraded) {
      return {
        node,
        decision: { nodeId: node.id, chosen: pref.id, provider: pref.provider, tier: pref.tier, mode: 'preferred', score: 1, quality: pref.defaultQuality ?? null, costPerCall: 0, reason: 'default executor model: ' + pref.id, degraded: env.degraded, ...(prefSkip ? { prefSkip } : {}) },
        ranked: [{ model: pref.id, provider: pref.provider, tier: pref.tier, score: 1, quality: pref.defaultQuality ?? null, successRate: pref.successRate ?? 1, costPerCall: 0, latencyP95Ms: pref.latencyP95Ms ?? null }]
      }
    }
    // 第 69 轮：路由用模型视图（执行样本充足时以真实成功率参与评分）
    // 第 91 轮：S 档配额超限时从动态路由候选剔除 L3（先走低成本候选；达标升级仍由恢复链按需进行）
    let candidates = this.routingModels()
    const gateRoute = this.sTierGate(task, node.id)
    if (gateRoute.ok === false) candidates = candidates.filter((m) => !isSTier(m))
    const r = routeNodes(candidates, [{
      nodeId: node.id, taskType: node.taskType, capabilities: node.capabilities,
      risk: node.risk ?? 0.5, expected_output_tokens: node.expected_output_tokens ?? task.profile?.expected_output_tokens ?? 2000
    }], env)
    const dynamicDecision = r.decisions[0]
    // 偏好未采纳原因附着到动态路由决策（prefSkip 字段；审计/页面可见）
    return { node, decision: prefSkip ? { ...dynamicDecision, prefSkip } : dynamicDecision, ranked: r.rankedByNode[node.id] ?? [] }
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
      budgetPerCall: remaining(budget) / Math.max(1, pendingLeafCount(this.store, taskId) + 1),
      latencyBudgetMs: task.profile?.latency_requirement_ms ?? Infinity,
      multiVote: args.multi_vote ?? 1,
      // 第 104 轮：领域维度（递归链同口径）
      domain: task.profile?.domain ?? null
    }
    const maxParallel = Math.max(1, Math.min(args.max_parallel ?? 4, 8))
    const results = []
    const mqcValues = [] // 观测 MQC（STOP-2 依据）：递归链与批执行同标准
    let round = 0
    for (;;) {
      if (++round > this.config.maxDepth * 2 + 4) break // 防御环：极端情况收敛
      const all = this.store.taskNodes(taskId)
      // 第 82 轮：done 含 failed 终态——此前 recursive 调度对 failed 节点每轮重复执行（attempt 成倍堆积），
      // failed 是终态（恢复升级由 recover 显式驱动，不自动重试）；聚合 finished 语义与 done 一致（部分结果也汇总）
      // 第 96 轮补：多投票共识结果 conflict（仲裁）与 review（待 A 复核）同为**交 A 终态**——不再每轮重复执行（实机：16 次 attempt 堆积）
      const done = (n) => ['complete', 'accepted', 'replaced', 'human_review', 'conflict', 'review'].includes(n.status) || (n.status ?? '').startsWith('failed')
      // 聚合触发条件：子节点进入终态（含 failed，已获部分结果也汇总）
      const finished = done
      const ready = all.filter((n) => {
        if (done(n)) return false
        const children = this.store.children(taskId, n.id)
        if (children.length > 0 && n.type !== 'executor' && n.type !== 'compute') {
          // 聚合节点：子节点全部终止（完成或失败）才就绪
          return children.every((c) => finished(c))
        }
        // 第 88 轮：compute（L0 引擎节点）——依赖者终态即就绪（无子节点；输入解析在 runComputeNode 内）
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
      // 第 88 轮：compute（L0 引擎节点）独立批并行（确定性、零成本）；聚合节点在子完成后的下一轮
      const executor = ready.filter((n) => n.type === 'executor')
      const computes = ready.filter((n) => n.type === 'compute')
      const aggregators = ready.filter((n) => n.type !== 'executor' && n.type !== 'compute')
      // 并行 worker 完成序不定：用 Map 按 nodeId 归集路由信息（与 settled 解耦），保证 MQC 对应准确
      const mqcByNode = new Map()
      const settled = await settlePool(executor.map((node) => () => {
        const routed = this.routeNodeOne(node, env, args, task)
        mqcByNode.set(node.id, { ranked: routed.ranked ?? [], chosen: routed.decision?.chosen })
        // 递归模式透传 evaluate/multi_vote（第 55 轮：Gate2 与一致性投票在递归链同样生效；缺省保持 none/1）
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
      // 第 88 轮：compute 引擎节点同层并行（确定性零成本；失败由 recover 修正规格/输入）
      const computeSettled = await settlePool(computes.map((node) => () => this.runComputeNode(task, node, parent, args)), Math.max(1, maxParallel))
      computeSettled.forEach((s, i) => {
        if (!s || !s.error) return
        this.recordNodeFailure(computes[i] ?? null, task, new Error(s.error), parent)
      })
      for (const s of computeSettled) if (s && !s.error) results.push(s)
      // 同层聚合节点并行（无相互依赖；异常条目不混入结果）
      const aggSettled = await settlePool(aggregators.map((node) => () => this.aggregateNode(task, node, parent, args)), Math.max(1, maxParallel))
      for (const s of aggSettled) if (s && !s.error) results.push(s)
      if (executor.length === 0 && computes.length === 0 && aggregators.length === 0) break
    }
    // STOP-2 为真实观测 MQC（与 execute 同标准；不再硬编码 true）
    const mqcMet = mqcStopOf(mqcValues, this.config.mqcThreshold)
    const stop = checkStop(budget, {
      qualityMet: results.length > 0 && results.every((r) => r.status === 'complete'),
      mqcMet, timeUsedMs: results.reduce((s, r) => s + (r.latencyMs ?? 0), 0),
      latencyBudgetMs: task.profile?.latency_requirement_ms
    })
    this.store.update('tasks', { ...task, budget: serializedBudget(budget), stop: stop, degraded: isDegraded(budget) })
    return { taskId, results, stop, degraded: isDegraded(budget), recursive: true, mqcMet }
  }

  /**
   * compute 节点输入解析（第 88 轮）：compute_input > node.input > depends_on 父结果（后者优先）> task.input > input_refs 首文本文件(≤2MB)。
   * 无法解析 → throw（调用方转 failed 留痕，恢复引擎可 decompose 修正）。
   */
  resolveComputeInput(node, task) {
    if (node.compute_input !== undefined && node.compute_input !== null) return node.compute_input
    // 第 90 轮：DAG 语义——depends_on 的完成结果才是数据源（planAgent 生成"提取→计算"对：计算必须吃提取输出，
    // 而非继承的 task.input 对象）；无依赖完成结果才回退 node.input/task.input
    const deps = (node.depends_on ?? []).map((d) => this.store.getNode(node.taskId, d)).filter((d) => d && d.status === 'complete' && d.resultValue != null)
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
   * 引擎输出契约映射（第 88 轮）：output_schema 声明 → 统计键名逐键映射 op 确定性计算；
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
      const op = schemaKeyToOp(key)
      if (!op) { unmapped.push(key); continue }
      try {
        valueObj[key] = computeStats(op, records ?? []).stats[String(op.op)]
        usable.push(key)
      } catch (e) {
        violations.push('键 ' + key + ' 无法确定性计算: ' + (e instanceof Error ? e.message : String(e)))
      }
    }
    const mapped = { usable, unmapped }
    if (unmapped.length > 0 && s.additionalProperties === false) {
      return { value: valueObj, gate0: { ok: false, violations: ['output_schema 存在无法由引擎确定性计算的键: ' + unmapped.join(', ') + '——请改用 count/sum/avg/min/max/median/percentage/distinct 等统计键，或删除 output_schema（引擎输出默认统计外壳）', ...violations] }, mapped }
    }
    if (violations.length > 0) return { value: valueObj, gate0: { ok: false, violations }, mapped }
    return { value: valueObj, gate0: gate0Check(s, valueObj), mapped }
  }

  /**
   * compute 树节点（第 88 轮，V8.0 §5.1 L0 节点）：确定性计算——零模型调用、零成本。
   * 规格：node.compute_spec（{op}/{ops:[...]}/{field,ops}——缺省按 goal 推断）；
   * 输出：引擎统计外壳或 output_schema 契约映射（Gate0 确定性校验）。
   */
  async runComputeNode(task, node, parent, args = {}) {
    const startedAt = Date.now()
    const now = new Date().toISOString()
    // 第 89 轮：执行时先检查 L0 是否存在——显式 l0 声明 > 显式 compute_spec（规格即意图：内置引擎，不被关键词误命中）> 关键词命中的已有能力
    // 第 90 轮：planAgent 生成的 compute 节点带 compute_spec + goal 含"统计"等泛词——关键词命中会误跑别的能力（实机：数组长度能力吃掉词频任务）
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
    // 第 90 轮：词频类计算同样归一化——依赖提取结果（{term,position} 等形状）→ wordsFromRecords 词元化，口径与提取无关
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
      statistics: { kind: 'compute', spec: spec.ops ?? [spec.op], mapped }
    })
    return {
      nodeId: node.id, status: ok ? 'complete' : 'failed', cost: 0, usage: null,
      value, latencyMs: Date.now() - startedAt, fromCache: false,
      statistics: { compute: result.stats }
    }
  }

  /**
   * 聚合节点：把子节点结果汇总为结构化输出（低成本 chat 汇总；无模型时直接拼接）。
   * 第 55 轮加固（对齐 33 轮"禁用模型绝不调用"标准 + 递归门控一致性）：
   *  ① 聚合模型仅取 active（defaultExecutorModel → active 评估器 → 最便宜 active 含 general）；
   *  ② 节点声明 output_schema 时按 schema 生成并跑 Gate0（确定性校验），失败降级 merged 且留痕；
   *  ③ signal 透传（不用新 AbortController）；④ latencyMs 真实计时；⑤ 同层聚合由调用方并行调度。
   */
  async aggregateNode(task, node, parent, args = {}) {
    const children = this.store.children(task.id, node.id).filter((c) => ['complete', 'accepted'].includes(c.status))
    const inputs = children.map((c) => ({ id: c.id, goal: c.goal, result: c.resultValue ?? c.quality ?? null }))
    // active-only 模型选择：禁用模型（如用户关闭 flash）绝不充当聚合模型（33 轮标准）
    const model = this.activeModel(this.config.defaultExecutorModel)
      ?? this.activeEvaluatorModel()
      ?? this.models.filter((m) => m.status === 'active' && (m.capabilities ?? []).includes('general'))
        .sort((a, b) => (a.price?.inputPer1k ?? 9) - (b.price?.inputPer1k ?? 9))[0]
      ?? null
    const startedAt = Date.now()
    // 节点输出 schema（可能为字符串——一次解析；未声明 → 默认 result/summary 外壳）
    let schema = node.output_schema ?? null
    for (let i = 0; i < 2 && typeof schema === 'string'; i++) {
      try { schema = JSON.parse(schema) } catch { break }
    }
    let value = null
    let usage = { input: 0, output: 0, cached: 0 }
    let cost = 0
    let gate0 = { ok: true, violations: [] }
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
      cost = computeCost(model, usage)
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
    this.store.update('nodes', { ...node, status, resultValue: value, finalModel: model?.id ?? 'local' })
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
      // 第 100 轮补：禁用模型强制指定 = 模型可用性缺口（MODEL_FAILURE → 恢复引擎 switch，而非 UNKNOWN→decompose 人工）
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
  async executeOneNode(task, node, decision, ranked, args, budget, parent, maxParallel, mode, degraded) {
    const taskId = task.id
    // 第 87 轮/V3：敏感档多次执行投票（repeat_vote）——弱模型自身 N 轮执行 → 一致/多数汇总；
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
    const voteModels = votes > 1
      ? ranked.slice(0, votes).map((r) => this.model(r.model))
      : (repeats > 1 ? Array.from({ length: repeats }, () => (decision?.chosen ? this.model(decision.chosen) : L0_ENTRY)) : [decision?.chosen ? this.model(decision.chosen) : L0_ENTRY])
    if (votes === 1 && repeats > 1) votes = repeats // 进入多投票路径（一致/多数汇总），attempt 标记 repeat
    const recordAttempt = (out, model, voteIndex, multi, gate) => this.store.append('attempts', {
      id: newId('att'), taskId, nodeId: node.id,
      model: model.id, tier: model.tier, role: roleOfTier(model.tier),
      stopReason: out.stopReason, status: out.status,
      usage: out.usage, cost: out.cost, latencyMs: out.latencyMs,
      gate0: out.gate0, selfCheck: out.selfCheck, gate,
      artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : null, // 产物校验报告（第 59 轮）
      // 第 102 轮补：fromCache/cacheLevel 入 attempt——此前仅单路径返回对象携带，attempt 记录缺失 →
      // 缓存命中不可观测（§7.1 缓存命中率 KPI 恒 0，与实际命中不符）
      fromCache: out.fromCache === true,
      cacheLevel: out.cacheLevel ?? null,
      failureType: this.classifyFailure(out, gate), reason: out.diagnostic ?? null,
      upgrade: false, fallback: out.fallbackUsed === true, critical: false,
      precheck: out.precheck === true, // 第 77 轮：预检拦截（未向模型服务发送请求）
      multi, repeat: votes > 1 && multi === true && repeats > 1, // 第 87 轮：敏感档重复投票标记
      voteIndex
    })
    // 第 88 轮：spawn 支持节点覆盖（n 缺省=原节点）——统计路径以 EXTRACT_CONTRACT 覆盖（提取契约）
    const spawn = (m, n = node) => executeNode({
      store: this.store,
      node: { ...n, output_schema: n.output_schema ?? resultSchema(task.profile?.expected_output_tokens ?? 2000) },
      model: m, parent, signal: args.signal ?? null,
      ctx: this.ctx, subagents: null,
      promptVersion: this.config.promptVersion,
      knowledgeVersion: this.config.knowledgeVersion,
      // L2 语义缓存阈值（≤0 关闭；缺省 0.88——同任务类型+版本下高度近重复才回放）
      l2Threshold: Number.isFinite(args.l2Threshold) ? args.l2Threshold : (this.config.cacheL2Threshold ?? 0.88),
      cacheTtlMs: Number.isFinite(args.cacheTtlMs) ? args.cacheTtlMs : (this.config.cacheTtlMs ?? 0),
      // 媒体策略与执行器只读扩展工具（第 59 轮）：auto 缺省（媒体→agent+契约）；reject 明确拒绝
      mediaPolicy: this.config.mediaPolicy ?? 'auto',
      // 第 78 轮：用户主动调用（force_models/偏好）→ 预检放行（真实请求；结果由守卫兜底）
      userInitiated: decision?.mode === 'forced' || decision?.mode === 'preferred-session',
      extraTools: this.config.executorExtraTools, // undefined → 缺省 web_search/web_fetch
      pluginToolPrefixes: this.config.executorPluginToolPrefixes ?? ['tssdp_'] // 有插件优先使用插件（业务插件工具并入白名单）
    })

    // ── 第 88 轮：统计节点 → 提取（模型，投票/早停）+ 引擎确定性计算（禁止模型数数）──
    // 模型计数漂移（实机 mt5l4a1f：repeat_vote=3 consensus 0.34 → arbitrate，最强模型 3 轮也不一致）
    // 根因：计数是确定性运算不是语义任务——模型只提取 records，count/聚合由 compute 引擎输出（可重放）。
    if (statisticsNode(node) && node.compute !== false && voteModels.some(Boolean)) {
      // 第 89 轮补（极致确定性）：纯文本统计（词频/字数/词数/行数等）——**文本即数据**，
      // 引擎直接对源文本 tokenize/计数：零模型调用、零漂移、精确到词元（提取模型的去重/预统计形状不再影响口径）。
      const srcText = typeof node.input === 'string' ? node.input : (typeof task.input === 'string' ? task.input : null)
      const pureTextStat = srcText !== null && /词频|频率|出现次数|频次|字数|词数|行数|字符|frequency|word|char|line|words/i.test(String(node.goal ?? ''))
      if (pureTextStat) return this.runDirectTextStats(task, node, srcText, decision)
      const extractNode = {
        ...node,
        output_schema: EXTRACT_CONTRACT,
        // 第 89 轮补：契约指令硬化——记录=源文本中的词/实体（重复词各自一条），禁止 term/count/frequency 等统计字段（统计由引擎完成）
        goal: '只提取记录——"records":[...] 每条 = 源文本中的一个词或实体（字符串，或 {"w":"词"}；重复词各自一条）。'
          + '禁止输出 term/count/frequency/times 等统计字段与频次——统计全部由引擎确定性计算。'
          + '源任务: ' + String(node.goal ?? '').slice(0, 200)
      }
      const spawnExtract = (m) => spawn(m, extractNode)
      return this.runStatisticsNode(task, node, voteModels, args, budget, parent, spawnExtract, decision)
    }

    // ── 多模型一致性检测（需求文档 4.6.3）：并行执行 top-N 模型，按一致性三档判定 ──
    if (votes > 1 && voteModels.every(Boolean)) {
      const outs = await Promise.all(voteModels.map((m) => spawn(m)))
      // 第 78 轮：多投票同样过守卫（用户主动模式时文本模型编造读图声称 → 不采信）
      const guarded = await Promise.all(outs.map((o, i) => this.guardUserInitiatedImageResult(o, voteModels[i], decision)))
      outs.splice(0, outs.length, ...guarded)
      let totalCost = 0
      outs.forEach((out, i) => {
        // 第 69 轮：多投票每个真实执行同样回写（缓存回放跳过）；第 79 轮：预检拦截（零请求）不计
        if (!out.fromCache && out.precheck !== true) this.recordExecFeedback(voteModels[i]?.id, node, out)
        recordAttempt(out, voteModels[i], i, true, null)
        totalCost += out.cost
        spend(budget, out.status === 'complete' ? 'exec' : 'emergency', out.cost)
      })
      const completed = outs.filter((o) => o.status === 'complete')
      const canonical = completed[0]
      let status = 'failed'
      let consensus = null
      if (canonical) {
        const agreements = outs.filter((o) => o !== canonical).map((o) => agreement(canonical.value, o.value))
        const minAgreement = agreements.length > 0 ? Math.min(...agreements) : 1
        consensus = { min: minAgreement, level: classifyAgreement(minAgreement), votes: outs.length }
        // pass → complete；evaluate → 交 A 复核（需 Gate3）；arbitrate → 冲突交恢复引擎
        status = consensus.level === 'pass' ? 'complete' : consensus.level === 'evaluate' ? 'review' : 'conflict'
      }
      // 第 98 轮：多投票共识后仍附加 Gate2 质量画像——敏感节点（M/S）被 repeat_vote 独占时单路径的自动 Gate2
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
        }
      }
      this.store.update('nodes', {
        ...node, status, attemptId: null, finalModel: canonical ? voteModels[0].id : null,
        quality: gate2Q ?? null, qualityScore: gate2Q ? asQualityScore(gate2Q) : null, consensus,
        gate2: gate2Note
      })
      if (status === 'complete' && canonical.fromCache !== true) {
        // 第 102 轮补：命中不重复写（与单路径守卫同口径）
        cacheResult(this.store, { node, model: voteModels[0], result: canonical, promptVersion: this.config.promptVersion, knowledgeVersion: this.config.knowledgeVersion })
      }
      // 第 103 轮：L3 共识结果入蒸馏集（质量：gate2Q 优先，否则自检派生）
      if (status === 'complete' && canonical.fromCache !== true) {
        const dvq = gate2Q && typeof gate2Q.overall === 'number' ? gate2Q.overall : (canonical.selfCheck ? selfCheckQuality(canonical.selfCheck).overall : null)
        if (dvq != null) this.distillRecord({ taskId, nodeId: node.id, kind: 'execute-multivote', taskType: node.taskType, goal: node.goal, model: voteModels[0].id, tier: voteModels[0].tier, quality: dvq, output: canonical.value })
      }
      return { nodeId: node.id, status, decision: { ...decision, tier: voteModels[0].tier }, consensus, cost: round6(totalCost), quality: gate2Q ? asQualityScore(gate2Q) : null, gate2: gate2Note, multiVote: outs.map((o, i) => ({ model: voteModels[i].id, status: o.status, cost: o.cost })), fromCache: false, latencyMs: Math.max(...outs.map((o) => o.latencyMs)), usage: null }
    }

    // ── 单模型路径：标准执行 + Gate0/1 + 可选 Gate2 ──
    const model = voteModels[0]
    // 第 78 轮：用户主动调用守卫（编造读图声称 → 不采信、按失败更新画像）
    const out = await this.guardUserInitiatedImageResult(await spawn(model), model, decision)
    // 第 69 轮：真实执行（非缓存回放）→ 回写执行反馈画像（成功率/失败分布；确定性信号）
    // 第 79 轮：**预检拦截（precheck=true，零请求）不计入**——那是能力配置事实，不是模型执行表现（避免冤枉模型）
    if (!out.fromCache && out.precheck !== true) this.recordExecFeedback(model.id, node, out)
    const attempt = recordAttempt(out, model, 0, false, null)
    this.store.append('usage', {
      taskId, nodeId: node.id, role: roleOfTier(model.tier), kind: 'execute',
      model: model.id, tier: model.tier,
      tokens: out.usage, cost: out.cost,
      estimated: false, at: new Date().toISOString()
    })
    // 记账：执行池支出；失败回应急池
    const pool = out.status === 'complete' ? 'exec' : 'emergency'
    spend(budget, pool, out.cost)
    // Gate 0 已在 executeNode 内生效；Gate 2 可选项
    let quality = null
    let gate = null
    // 无 Gate2 时以 Gate1 自检派生近似质量分（confidence × 子项完成度）——任务级质量聚合/报告显示依据
    if (out.status === 'complete' && out.selfCheck) quality = selfCheckQuality(out.selfCheck)
    const gate2Run = out.status === 'complete' && (args.evaluate === 'gate2' || this.shouldAutoGate2(task, node))
    if (gate2Run) {
      quality = await this.runGate2(out.value, node, parent, budget, args.evaluate === 'gate2' ? 'gate2' : 'gate2-auto')
      const q = scoreQuality(quality)
      if (!q.pass || q.overall < (node.quality_requirement ?? 0.9)) {
        // 第 96 轮：自动化抽查失败同样拒绝（与显式 gate2 同门槛）；gate 标记区分来源
        gate = args.evaluate === 'gate2' ? 'gate2' : 'gate2-auto'
        this.store.update('nodes', { ...node, status: 'failed', attemptId: attempt.id, quality, qualityScore: q })
        return { nodeId: node.id, status: 'failed', decision: { ...decision, tier: model.tier }, quality: q, cost: out.cost, reason: `gate2: ${q.hardFails.map((h) => h.dim).join(',') || `score ${q.overall}`}`, latencyMs: out.latencyMs, fromCache: out.fromCache }
      }
      // 第 97 轮：Gate2 通过 → 能力画像回写（profiles[cap] EMA + measured 登记 + 基线锚定）——
      // 矩阵质量列随运行更新（此前仅评测回写——“运行后质量未更新”结构断因落地修复）
      const g2caps = (Array.isArray(node.capabilities) && node.capabilities.length > 0) ? node.capabilities : (node.taskType ? [node.taskType] : ['general'])
      for (const c of g2caps.filter(Boolean)) this.updateModelProfile(model.id, String(c), q.overall, null, 0, 0, 1, task.profile?.domain ?? null)
    }
    const status = out.status === 'complete' ? 'complete' : 'failed'
    // resultValue：执行结果落节点（递归树聚合节点读取子结果用）
    // 质量规范化为 score 形状：selfCheckQuality 结果已是 {overall,...}（直接使用，防双重评分变 0），7 维 dims 才走 scoreQuality
    this.store.update('nodes', { ...node, status, attemptId: attempt.id, quality, qualityScore: quality ? asQualityScore(quality) : null, finalModel: model.id, resultValue: out.value ?? null, artifacts: Array.isArray(out.artifactReports) ? out.artifactReports : (node.artifacts ?? null) })
    if (out.status === 'complete' && out.fromCache !== true) {
      // 第 102 轮补：命中（fromCache）时无需再写（行已存在）——此前无条件写产生同 key 重复行
      cacheResult(this.store, { node, model, result: out, promptVersion: this.config.promptVersion, knowledgeVersion: this.config.knowledgeVersion })
    }
    // 第 103 轮：L3 高质量输出入蒸馏集（§4.13 学习链⑤——微调素材；实测质量门槛）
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
      fallbackUsed: out.fallbackUsed === true, // agent→chat 降级标记（第 63 轮）
      diagnostic: out.diagnostic ?? null, // 原始诊断（媒体拒绝/产物违规等可审计）
      reason: this.classifyFailure(out, gate) === FAILURE_TYPES.UNKNOWN_FAILURE ? out.diagnostic : null
    }
  }

  /**
   * 第 88 轮：统计节点执行（提取投票 → 引擎确定性计算）。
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
      // 第 69/79 轮口径：真实执行回写画像；预检拦截（零请求）不计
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
        kind: 'extract' // 第 88 轮：统计提取轮——模型只提取，不做计数（计数由引擎）
      })
      this.store.append('usage', { taskId, nodeId: node.id, role: roleOfTier(m.tier), kind: 'extract', model: m.id, tier: m.tier, tokens: out.usage, cost: out.cost, estimated: false, at: new Date().toISOString() })
      totalCost += out.cost
      spend(budget, out.status === 'complete' ? 'exec' : 'emergency', out.cost)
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
    // 词频类统计（第 89 轮补）：记录归一化——模型可能输出 {term,count} 等预统计形状，先扁平化为纯词元数组，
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
      statistics: { kind: 'extract-compute', rounds: outs.length, earlyStopped, extraction: completed.length, merged: merged.records.length, support: Object.keys(merged.support).length, spec: spec.ops ?? [spec.op], mapped }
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
   * 纯文本统计直接确定性计算（第 89 轮补）：文本即数据——词频/字数/词数/行数等统计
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
      statistics: { kind: 'statistics-text', spec: spec.ops ?? [spec.op], sourceTextChars: String(text).length, mapped }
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
    // 第 96 轮：budget 传入时评估成本计入**质量池**（自动抽查的行动化——质量池审计/建议不再恒 0）；kind 区分 gate2/gate2-auto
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
        const chat = await runChatCompletion(this.ctx, evaluator, prompt, new AbortController().signal)
        const gCost = computeCost(evaluator, chat.usage)
        this.store.append('usage', {
          taskId: node.taskId, nodeId: node.id, role: ROLES.EVALUATOR, kind, // 第 96 轮：gate2-auto 区分自动抽查
          model: evaluator.id, tier: evaluator.tier,
          tokens: chat.usage, cost: gCost, estimated: false, at: new Date().toISOString()
        })
        if (budget) spend(budget, 'quality', gCost) // 评估成本计入质量池（可审计/建议依据）
        const dims = chat.ok ? chat.output : null
        if (dims && typeof dims === 'object') return normalizeDimScores(dims) // clamp [0,1]：越界评分不污染门控/画像
      }
      const dims = await this.runGate2Spawn(prompt, node, parent, evaluator)
      return dims
    } catch {
      return null // Gate2 失败不阻断；A 可在 review 中补 Gate3
    }
  }

  /** Gate2 子智能体兜底路径（无 ctx.llm 或 chat 异常时）。 */
  async runGate2Spawn(prompt, node, parent, evaluator) {
    const schema = {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(['correctness', 'completeness', 'instruction_following', 'consistency', 'groundedness', 'format_validity', 'safety'].map((d) => [d, { type: 'number' }]))
    }
    // 动态导入（与 executor 相同的宿主解析）
    const subagentModule = await import('@deepseek-ai/dsh-subagent')
    const run = await this.subagents().start('spawn', {
      label: `cortex:gate2:${node.id}`,
      prompt: [{ type: 'text', text: prompt }],
      parent, signal: new AbortController().signal,
      agentOptions: { provider: evaluator?.provider, model: evaluator?.id },
      outputSchema: schema,
      toolFilter: { allow: [] },
      maxDepth: subagentModule.delegationDepthOf(parent) + 1
    })
    let result
    try {
      result = await run.result
    } finally {
      await run.dispose().catch(() => {})
    }
    let usage = collectUsageSafe(run.localAgent?.session?.events)
    if ((usage?.input ?? 0) === 0) {
      // 复用 DSH 现有服务：sessionProjections.tokenUsage（真实 provider 用量）→ tokenMeter 重放计量（避免漏记 0）
      try {
        const proj = this.ctx?.get?.('sessionProjections')
        const tu = proj?.stateOf?.(run.localAgent?.session, 'tokenUsage')
        if (tu && typeof tu.uncachedInputTokens === 'number') {
          usage = {
            input: (tu.uncachedInputTokens ?? 0) + (tu.cacheReadTokens ?? 0),
            output: tu.outputTokens ?? 0,
            cached: (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0)
          }
        } else {
          const m = this.ctx?.get?.('tokenMeter')?.measure?.(run.localAgent?.session)
          const u = m?.baseline?.kind === 'usage' ? m?.baseline?.usage : null
          if (u && typeof u.input === 'number') usage = { input: u.input, output: u.output ?? 0, cached: u.cached ?? 0 }
          else if (typeof m?.totalTokens === 'number' && m.totalTokens > 0) usage = { input: m.totalTokens, output: 0, cached: 0 }
        }
      } catch { /* 计量失败保持 0 */ }
    }
    const cost = evaluator ? computeCost(evaluator, usage) : 0
    this.store.append('usage', {
      taskId: node.taskId, nodeId: node.id, role: ROLES.EVALUATOR, kind: 'gate2',
      model: evaluator?.id ?? 'unknown', tier: evaluator?.tier ?? 'L1',
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    const dims = result?.structured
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
    // 第 87 轮/V3：reviewAgent——auto=true 且无 decisions 时由引擎自动决定（常规节点阈值自动 accept）；
    // 异常/高敏感节点 spawn 评审子 Agent（strongestOf）生成 decisions——每个节点都可由子 Agent 完成
    if (args.auto === true && (!Array.isArray(decisions) || decisions.length === 0)) {
      decisions = await this.reviewAutoDecisions(task_id, args.parent ?? null)
    }
    if (!Array.isArray(decisions) || decisions.length === 0) throw new Error('decisions required（或 auto 生成失败）')
    const task = this.store.get('tasks', task_id)
    if (!task) throw new Error(`task not found: ${task_id}`)
    const records = []
    for (const d of decisions) {
      const node = this.store.getNode(task_id, d.node_id)
      if (!node || node.taskId !== task_id) throw new Error(`node not found: ${d.node_id}`)
      const status = normalizeReviewStatus(d.status)
      const nextAction = normalizeNextAction(d.next_action)
      // Gate3 批量验收上下文（需求 4.9 上下文压缩 + 4.8 批量监督）：
      // A 决策时无需回读执行原始过程——记录节点目标/执行状态/质量分/Gate1 自检快照即可
      // （自检 confidence/missing 是"空结果假成功"的第一线索）
      const lastAtt = this.lastAttempt(task_id, node.id)
      const nodeQuality = typeof node.quality === 'number' ? node.quality
        : node.quality && typeof node.quality.overall === 'number' ? node.quality.overall
          : null
      const record = this.store.append('decisions', {
        id: newId('dec'), taskId: task_id, nodeId: d.node_id,
        status, reason_code: d.reason_code ?? null,
        missing_items: Array.isArray(d.missing_items) ? d.missing_items : [],
        next_action: nextAction, target_node: d.node_id,
        recommended_depth: d.recommended_depth ?? null, confidence: d.confidence ?? null,
        model_version: 'A', prompt_version: this.config.promptVersion,
        // 验收上下文快照（additive；渲染/审计可见）
        node_goal: node.goal ?? null,
        node_status: node.status ?? null,
        node_quality: nodeQuality,
        node_selfcheck: lastAtt?.selfCheck ?? null,
        node_model: node.finalModel ?? lastAtt?.model ?? null,
        source: d.source ?? null, // 第 87 轮：auto（阈值自动）/ review-agent（评审子 Agent）
        at: new Date().toISOString()
      })
      if (status === 'complete') this.store.update('nodes', { ...node, status: 'accepted', reviewed: true, decisionId: record.id })
      else if (status === 'failed' || status === 'ambiguous') this.store.update('nodes', { ...node, status: 'failed', reviewed: true, decisionId: record.id, pending_action: nextAction })
      records.push(record)
    }
    this.recordAToolCall(args.parent, 'review', { taskId: task_id, count: records.length }, `review ${records.length} nodes`)
    // 全部叶子 accepted → 任务成功（根节点/规划节点的 decomposed 状态不计入 pending）
    // 第 88 轮：compute（L0 引擎）同样是叶子——计入验收口径（否则含引擎节点的任务永不 succeeded）
    const executorNodes = this.store.taskNodes(task_id).filter((n) => n.type === 'executor' || n.type === 'compute')
    const pending = executorNodes.some((n) => !['accepted', 'complete', 'replaced'].includes(n.status))
    if (!pending && !task.status?.startsWith('failed')) {
      // 聚合任务级质量：叶子节点质量均值（无 Gate2 时节点质量由 Gate1 自检派生）——供报告/详情显示
      const scores = executorNodes
        .map((n) => (typeof n.quality === 'number' ? n.quality : n.quality && typeof n.quality.overall === 'number' ? n.quality.overall : null))
        .filter((v) => v != null)
      const patch = { status: 'succeeded' }
      if (scores.length > 0) patch.quality = round4(scores.reduce((s, v) => s + v, 0) / scores.length)
      this.store.update('tasks', { ...task, ...patch })
      // 第 92 轮：模板（策略）表现回环——成功任务回写模板指标（成本/质量/连续失败清零）
      this.policyMetricsOf(this.store.get('tasks', task_id))
    }
    this.policyMetricsOf(this.store.get('tasks', task_id)) // 失败终态同样计入（review 后任务非 succeeded → 模板记录失败）
    return { task_id, recorded: records.length, decisions: records }
  }

  /**
   * 自动验收决定（第 87 轮/V3）：常规节点（L 档、complete、质量≥0.95、自检≥0.9、无 missing）→ 自动 accept；
   * 其余（失败/低质量/高敏感 S/M 档）→ 评审子 Agent（strongestOf）批量生成 decisions（Gate0 级校验）。
   */
  async reviewAutoDecisions(taskId, parent) {
    const nodes = this.store.taskNodes(taskId).filter((n) => n.type !== 'planning')
    const auto = []
    const review = []
    for (const n of nodes) {
      // 第 89 轮补：已验收节点（accepted/rejected 已有决策）不重复评审——避免已接受节点再次走 review-agent（实机 aShare 0.797：重复评审花冤枉钱）
      if (n.status === 'accepted') continue
      const sens = qualitySensitiveOf(n)
      const lastAtt = this.lastAttempt(taskId, n.id)
      const sc = lastAtt?.selfCheck ?? null
      const quality = typeof n.quality === 'number' ? n.quality : (n.quality && typeof n.quality.overall === 'number' ? n.quality.overall : null)
      // 第 88 轮：E 级（引擎确定性结果：compute 节点/统计引擎输出）与 L 级同规则自动验收（确定+Gate0 校验=免 A 评审）
      const autoOk = n.status === 'complete' && (sens === 'L' || sens === 'E') && (quality ?? 0) >= 0.95 && (sc?.confidence ?? 0) >= 0.9 && (Array.isArray(sc?.missing) ? sc.missing.length === 0 : true)
      if (autoOk) auto.push({ node_id: n.id, status: 'complete', reason_code: 'auto-pass', next_action: 'accept', confidence: sc?.confidence ?? 0.95, source: 'auto' })
      else review.push(n)
    }
    if (review.length === 0) return auto
    // 评审子 Agent：强模型批量判定剩余节点（单轮结构化 chat；异常/高敏感节点不得自动放行）
    // 第 91 轮：S 档配额门控——超限 → 跳过评审子 Agent（仅自动部分，异常节点交 A 人工——可靠且不破预算）
    let { model, source } = this.strongestOf()
    const gate = this.sTierGate(this.store.get('tasks', taskId), null)
    if (gate.ok === false && isSTier(model)) return auto // 配额定：评审 Agent 弃用（A 接管，安全回退）
    if (!model || !this.ctx?.get?.('llm')) return auto // 无评审模型：仅返回自动部分（其余交 A）
    const snapshot = JSON.stringify(review.map((n) => {
      const a = this.lastAttempt(taskId, n.id)
      return { node_id: n.id, goal: n.goal, status: n.status, task_type: n.taskType, sensitivity: qualitySensitiveOf(n), quality: n.quality?.overall ?? n.quality ?? null, selfcheck: a?.selfCheck ?? null, failure: a?.failureType ?? null }
    }))
    const prompt = [
      'You are the acceptance review sub-agent (Gate 3). For each listed node decide accept/reject with a reason and next action.',
      'Return a SINGLE JSON object: {"decisions":[{"node_id":"...","status":"complete|incomplete|failed|ambiguous","reason_code":"short code","missing_items":[],"next_action":"accept|retry|switch|decompose|escalate","confidence":0-1}]}',
      'Rules: complete+high quality → accept; gate0 fail / low confidence / sensitive (S/M) with shortfall → incomplete + next_action retry|switch|decompose; hard failures → failed + escalate.',
      '',
      'Nodes: ' + snapshot.slice(0, 16000)
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, null)
    this.recordSCall(taskId, null, model, chat, 'review-agent')
    if (!chat.ok) return auto // 评审失败：仅自动部分（安全回退：异常节点仍交 A）
    const out = typeof chat.output === 'string' ? (() => { try { return JSON.parse(chat.output) } catch { return null } })() : chat.output
    const list = Array.isArray(out?.decisions) ? out.decisions : null
    if (!list) return auto
    for (const d of list) {
      if (typeof d?.node_id !== 'string' || d.next_action === undefined) continue
      auto.push({ ...d, status: normalizeReviewStatus(d.status ?? 'incomplete'), next_action: normalizeNextAction(d.next_action ?? 'retry'), reason_code: d.reason_code ?? null, missing_items: Array.isArray(d.missing_items) ? d.missing_items : [], confidence: typeof d.confidence === 'number' ? d.confidence : 0.7, source: 'review-agent', agentModel: model.id, agentSource: source })
    }
    return auto
  }

  /**
   * 纠偏子 Agent（第 87 轮/V3）：复杂失败/升级时由最强模型分析并生成纠偏指令（默认仅建议；
   * fixAgentAuto 开启时 recover 自动应用 retry_prompt/answer——可与主模型不一致）。
   */
  async fixSuggestion(node, attempt, task) {
    let { model, source } = this.strongestOf()
    // 第 91 轮：S 档配额门控——超限 → 不改纠偏（维持普通 escalate/A 接管）
    if (model && this.sTierGate(task, node?.id).ok === false && isSTier(model)) return null
    if (!model || !this.ctx?.get?.('llm')) return null
    const prompt = [
      'You are the correction sub-agent. Diagnose this failed subtask and prescribe the minimal fix.',
      'Return a SINGLE JSON object: {"action":"retry_prompt|decompose|answer","detail":"directive or the corrected answer","confidence":0-1}',
      '',
      'Task goal: ' + String(task?.goal ?? ''),
      'Node goal: ' + String(node?.goal ?? ''),
      'Sensitivity: ' + qualitySensitiveOf(node ?? {}),
      'Failure: ' + JSON.stringify({ status: node?.status, quality: node?.quality ?? null, attemptFailure: attempt?.failureType ?? null, reason: attempt?.reason ?? null, selfCheck: attempt?.selfCheck ?? null })
    ].join('\n')
    const chat = await runChatCompletion(this.ctx, model, prompt, null)
    this.recordSCall(task?.id ?? null, node?.id ?? null, model, chat, 'fix-agent')
    if (!chat.ok) return null
    const out = chat.output
    if (!out || typeof out.action !== 'string') return null
    return { ...out, agent: model.id, source }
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
    const attempt = this.lastAttempt(taskId, nodeId)
    if (!attempt) return { taskId, action: 'none', reason: 'no attempt recorded' }
    const taskSnapshot = this.recoverySnapshot(taskId, node)
    const patterns = this.store.query('failure_patterns', () => true)
    const decision = decideRecovery({
      node: { ...node, attemptCount: this.attemptCount(taskId, nodeId) },
      attempt: { ...attempt, modelTier: attempt.tier, model: attempt.model, gate: attempt.gate ?? null },
      snapshot: taskSnapshot,
      patterns, models: this.models, risk: node.risk ?? 0.5
    })
    // 第 87 轮/V3：fixAgent——升级（escalate）且开启时，先由纠偏子 Agent 给出修正指令（与主模型可不一致）；
    // retry_prompt → 引擎用修正指令重跑；answer → 直接落结果；其余保持原 escalate（A 接管）
    let executed = null
    // 触发面：升级（escalate）/ 质量升级（attempt_upgrade）前——纠偏若给出可执行交付则优先，避免无谓升级；其余保持原决策
    if ((decision.action === RECOVERY_ACTIONS.ESCALATE || decision.action === RECOVERY_ACTIONS.ATTEMPT_UPGRADE) && this.config.fixAgentAuto === true) {
      const fix = await this.fixSuggestion(node, attempt, task)
      if (fix?.action === 'retry_prompt' && fix.detail) {
        executed = await this.applyRecovery({ ...decision, action: RECOVERY_ACTIONS.RETRY_PROMPT, fixPrompt: fix.detail }, node, attempt, task, parent)
        if (executed?.succeeded) { this.recordAToolCall(parent, 'fix', { taskId, nodeId, action: 'retry_prompt', agent: fix.agent }, fix.agent + ' fix suggestion applied') }
      } else if (fix?.action === 'answer' && typeof fix.detail === 'string' && fix.detail.length > 0) {
        // 纠偏直接给出答案（子 Agent 交付，不经执行模型）——节点标记 complete + 审计
        this.store.append('attempts', { id: newId('att'), taskId, nodeId: node.id, model: fix.agent, tier: 'L3', role: 'B', stopReason: 'fix-agent', status: 'complete', usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0, gate0: { ok: true, violations: [] }, selfCheck: null, gate: null, failureType: null, reason: 'fix-agent answer: ' + fix.detail.slice(0, 120), upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 9 })
        this.store.update('nodes', { ...node, status: 'complete', finalModel: fix.agent, fixAgent: true })
        this.recordAToolCall(parent, 'fix', { taskId, nodeId, action: 'answer', agent: fix.agent }, fix.agent + ' fix answer delivered')
        executed = { succeeded: true, model: fix.agent, status: 'complete', cost: 0, instruction: 'fix-agent answer', nodePatch: { status: 'complete', finalModel: fix.agent, fixAgent: true } }
      }
    }
    if (!executed) executed = await this.applyRecovery(decision, node, attempt, task, parent)
    // 失败模式学习：本次恢复成功与否更新统计（自动重执行的 succeeded 为真实结果）
    const touched = learnFromFailure(patterns, {
      node_type: node.taskType, failure_type: decision.failureType,
      recovery_action: decision.action
    }, executed.succeeded === true)
    if (touched) this.store.update('failure_patterns', touched)
    // 更新节点/任务快照
    this.store.update('nodes', { ...node, ...(executed.nodePatch ?? {}), recoveryAction: decision.action })
    this.recordAToolCall(parent, decision.action === RECOVERY_ACTIONS.ESCALATE ? 'escalate' : 'recover', { taskId, nodeId, action: decision.action }, `recover ${nodeId}`)
    return { taskId, nodeId, failureType: decision.failureType, action: decision.action, ...executed }
  }

  /** 恢复动作执行：retry/switch/upgrade 在引擎内自动重跑节点。 */
  async applyRecovery(decision, node, attempt, task, parent) {
    const autoActions = new Set([RECOVERY_ACTIONS.RETRY, RECOVERY_ACTIONS.RETRY_PROMPT, RECOVERY_ACTIONS.SWITCH, RECOVERY_ACTIONS.ATTEMPT_UPGRADE])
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
        [], { multi_vote: 1, evaluate: 'none', signal: undefined, max_parallel: 1 },
        budget, parent, 1, this.config.routingMode, false
      )
      this.store.update('tasks', { ...task, budget: serializedBudget(budget), degraded: isDegraded(budget) })
      const succeeded = result?.status === 'complete'
      const nodePatch = { status: result?.status ?? 'failed', finalModel: targetModel.id, recoveryAction: decision.action }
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
        return { succeeded: null, instruction: `A: decompose ${node.id} further (depth ${node.depth}, target granularity)` }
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
      const target = this.models.find((m) => m.tier === decision.targetTier && m.status === 'active')
      return target ?? this.models.find((m) => m.status === 'active' && m.tier === 'L3') ?? null
    }
    return null
  }

  /** 失败原因分类（attempt 记录；gate 参数区分 gate0/gate2 质量失败）。 */
  classifyFailure(out, gate = null) {
    if (out.status === 'complete') return null
    // 媒体不支持（第 59 轮）：输入能力不足 → INPUT_FAILURE（恢复决策树按输入问题处理）
    if (/media unsupported|mediaPolicy=reject/i.test(out.diagnostic ?? '')) return FAILURE_TYPES.INPUT_FAILURE
    // 第 70 轮：模型无图像等输入模态（selfCheck 诚实声明，如 Qwythos 接图）→ MODEL_FAILURE
    // （恢复引擎据此切换到视觉候选，而非误判 UNKNOWN 走拆解）
    const scSig = [...(out.selfCheck?.missing ?? []), out.selfCheck?.evidence ?? '', out.diagnostic ?? ''].join(' ')
    if (/不支持图像|无视觉|image-capable|image capability|lacks image|no vision|does not accept image/i.test(scSig)) return FAILURE_TYPES.MODEL_FAILURE
    if (out.stopReason === 'max-tokens') return FAILURE_TYPES.CONTEXT_FAILURE
    if (out.stopReason === 'refusal' || out.stopReason === 'error') return FAILURE_TYPES.MODEL_FAILURE
    if (gate === 'gate2' || out.gate0?.ok === false) return FAILURE_TYPES.QUALITY_FAILURE
    if (out.diagnostic && /timeout|abort|5\d\d|overload/i.test(out.diagnostic)) return FAILURE_TYPES.TRANSIENT
    return FAILURE_TYPES.UNKNOWN_FAILURE
  }

  /**
   * cortex_policy：策略沉淀 —— 由成功任务导出/更新策略。
   */

  /**
   * 模板（策略）表现回环（第 92 轮，V8.0 §10.2）：任务到达终态时回写所匹配模板的指标——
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
    // 第 101 轮：按匹配版本定位（同 id 多版本灰度——回写目标版本而非最新；缺版本回退最新）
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
    const nodes = this.store.taskNodes(taskId)
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    const fingerprint = buildFingerprint(task.fingerprint ?? task.profile)
    // 第 88 轮：compute 节点（确定性引擎）计入成功模式（统计类任务可沉淀可复用策略）
    const patternPolicy = nodes.filter((n) => (n.type === 'executor' || n.type === 'compute') && n.status === 'complete')
    const nodePolicies = patternPolicy.map((n) => ({
      node_type: n.taskType, capability: n.capabilities ?? [],
      quality_target: n.quality_requirement, model_used: n.finalModel ?? null,
      gate: 'gate0'
    }))
    // 同名指纹策略合并：样本量 +1，置信度 = 成功率
    const samples = attempts.length
    const successRate = samples > 0 ? nodes.filter((n) => n.status === 'complete').length / Math.max(1, nodes.filter((n) => n.type === 'executor' || n.type === 'compute').length) : 0
    // 第 92 轮：模板指标（§10.2 表现回环）——新版本指标从零重建（重新沉淀 = 版本演进并恢复 active）
    const metrics = { samples: 0, successes: 0, failures: 0, totalCost: 0, qualitySum: 0, avgQuality: null, degradedStreak: 0, lastAt: null }
    const existing = this.store.query('policies', (p) => JSON.stringify(p.fingerprint) === JSON.stringify(fingerprint.features)).at(-1)
    const record = {
      id: existing?.id ?? newId('pol'),
      version: (existing?.version ?? 0) + 1,
      fingerprint: fingerprint.features,
      // 注意：不持久化 vector（含 Set，JSON 序列化会损坏为 {} → 重启后匹配报"object is not iterable"）；
      // 匹配时由 fingerprint.features 无损重建向量（见 matchStrategy）。
      task_type: task.profile?.task_type ?? 'unknown',
      domain: task.profile?.domain ?? 'unknown',
      recommended_depth: Math.max(0, ...nodes.map((n) => n.depth)),
      decomposition_pattern: nodes.map((n) => ({ id: n.id, task_type: n.taskType, depth: n.depth })),
      node_policies: nodePolicies,
      quality_rules: { target: task.profile?.quality_requirement ?? 0.9, hard: ['format_validity', 'safety', 'groundedness'] },
      model_policy: { mode: this.config.routingMode, evaluator: this.config.evaluatorModel },
      recovery_policy: { max_retry: this.config.maxRetryPerNode, max_upgrade: this.config.maxUpgrade },
      sample_size: samples + (existing?.sample_size ?? 0),
      confidence: round4(successRate),
      metrics, // 第 92 轮：模板指标从零初始化（新版本复用同一 id，version+1）
      status: 'active', enabled: true,
      tags: String(args.note ?? '').split(',').map((s) => s.trim()).filter(Boolean)
    }
    this.store.append('policies', record)
    this.recordAToolCall(args.parent, 'policy', { taskId }, `policy from ${taskId}`)
    // 第 94 轮：版本对比（迭代沉淀=灰度决策——展示旧版快照；新版指标从零累计后可用于优劣势对比）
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
      // A 成本精化：扫描当前会话真实 usage（任务创建之后的 assistant/message.usage），
      // 按 A 模型单价重算，覆盖估计值（需求文档 7.1 A 成本指标）
      const refined = parent ? refineAUsage(parent, task, this.models, this.log) : null
      if (refined && refined.tokens.input + refined.tokens.output + refined.tokens.cached > 0) {
        kpi.cost.a = refined.cost
        kpi.cost.aShare = kpi.cost.total > 0 ? refined.cost / kpi.cost.total : 0
        kpi.cost.aRefined = true
        kpi.cost.aUsage = refined.tokens
      }
      // 第 89 轮：L0 能力库统计随报表返回（积累/节省可观测）
      // 第 91 轮：任务级 S 档配额状态（已用/上限/门控）——可验收 §8.2 的观测面
      const gate = this.sTierGate(task, null)
      // 第 94 轮：任务级预算快照（四池实际 vs 分配 + 停止条件）与模板复用快照（复用者可见历史表现——灰度决策数据）
      const b = this.budgetOf(task)
      const budgetPools = { plan: { alloc: b.pools.plan, used: b.used.plan }, exec: { alloc: b.pools.exec, used: b.used.exec }, quality: { alloc: b.pools.quality, used: b.used.quality }, emergency: { alloc: b.pools.emergency, used: b.used.emergency } }
      const budget = { limit: b.limit, pools: budgetPools, stop: task.stop ?? null, advice: budgetAdviceOf(budgetPools, { stop1: task.stop?.code === 'STOP-1' ? 1 : 0, stop2: task.stop?.code === 'STOP-2' ? 1 : 0, stop3: task.stop?.code === 'STOP-3' ? 1 : 0, stop4: task.stop?.code === 'STOP-4' ? 1 : 0 }, task.degraded === true ? 1 : 0, Object.entries(budgetPools).filter(([, v]) => v.alloc > 0 && v.used > v.alloc).map(([k]) => k)) }
      // 第 101 轮：快照按匹配版本解析（同 id 多版本灰度——复用者看到的是**命中版本**的历史表现）
      const tpl = task.strategy_policy_id ? ((task.strategy_policy_version ?? null) !== null
        ? this.store.query('policies', (p) => String(p.id) === String(task.strategy_policy_id) && (p.version ?? 0) === task.strategy_policy_version).at(-1)
        : this.store.get('policies', task.strategy_policy_id)) : null
      const template = tpl ? { policyId: tpl.id, version: tpl.version, status: tpl.status, confidence: tpl.confidence, metrics: tpl.metrics ?? null, similarity: task.strategy_similarity ?? null, source: task.strategy_source ?? null } : null
      return { task: { ...kpi, l0: this.l0SummaryPayload(), sTier: { quota: this.config.sTierQuota ?? DEFAULT_S_TIER_QUOTA, gate }, budget, template } }
    }
    // 第 103 轮：蒸馏数据集统计（§4.13 学习链⑤ 可观测）
    return { global: { ...globalKpi(stores), l0: this.l0SummaryPayload(), distill: this.distillOf() } }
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
        // 第 104 轮：领域标注（可选）——评测回写领域维度画像依据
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
      const model = (this.config.defaultExecutorModel ? this.model(this.config.defaultExecutorModel) : null)
        ?? this.activeEvaluatorModel()
        ?? this.models.find((m) => m.status === 'active' && m.tier === 'L1')
      if (!model || !this.ctx?.get?.('llm')) return ['general']
      const catalog = this.capabilityCatalog().filter((c) => c !== 'all')
      const prompt = [
        'You classify an evaluation case into capabilities. Choose 1-2 labels EXACTLY from the catalog.',
        `Catalog: ${catalog.join(', ')}`,
        `Input: ${String(input ?? '').slice(0, 500)}`,
        `Goal: ${String(goal ?? '').slice(0, 200)}`,
        'Return JSON: {"capabilities": ["<labels>"]} — labels must be from catalog; if none fits, use ["general"].'
      ].join('\n')
      const chat = await runChatCompletion(this.ctx, model, prompt, new AbortController().signal)
      if (!chat.ok || !chat.output) return ['general']
      const parsed = parseJsonText(chat.output)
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
    // 一律用解析后的 cases 变量（内层循环曾误用 args.cases → 默认路径崩溃，第 55 轮修复）
    let cases = Array.isArray(args.cases) && args.cases.length > 0 ? args.cases : null
    if (!cases && args.use_saved === true) {
      const user = this.loadUserEvalCases()
      cases = user.length > 0 ? user : null
    }
    if (!cases) cases = [...DEFAULT_EVAL_CASES]
    if (!Array.isArray(cases) || cases.length === 0) throw new Error('cases required (评测用例集)')
    const modelIds = Array.isArray(args.models) && args.models.length > 0 ? args.models : this.models.filter((m) => m.status === 'active' && m.tier !== 'L0').map((m) => m.id)
    const taskType = args.task_type ?? 'general'
    // 第 104 轮：评测领域维度——显式 args.domain 优先；否则用例集若为单领域则继承（多领域混合不冒昧归域）
    const evalDomain = (() => {
      if (typeof args.domain === 'string' && args.domain.trim()) return args.domain.trim()
      const set = cases.map((c) => c?.domain).filter((d) => typeof d === 'string' && d.trim())
      return set.length === 1 ? set[0].trim() : null
    })()
    const origin = args.origin ?? (parent ? 'agent' : 'ui') // 页面后台（无父 Agent）→ 来源 ui
    // runId 可外部注入（页面一键评测 POST 时即分配 id：attempts 留痕/进度统计/evaluations 记录同一 id，
    // 使 /api/evaluate/status 的 done/total 按 attempts(evaluationRun=runId) 实计——第 55 轮补 2）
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
      // 闭环：评测结果回写模型画像（任务类型质量分 + 成功率 + 各维度，EMA 平滑）
      const sampleSize = caseResults.length
      const updated = this.updateModelProfile(modelId, taskType, avgQuality, completed.length / sampleSize, avgCost, avgLatency, sampleSize, evalDomain)
      this.updateModelCapProfile(modelId, taskType, capStats)
      const dimsUpdated = this.updateModelDimProfile(modelId, taskType, dimsByCapAvg)
      records.push({
        modelId, tier: model.tier, avgQuality: round4(avgQuality), successRate: round4(completed.length / caseResults.length),
        avgCost: round6(avgCost), avgLatencyMs: round4(avgLatency), dims: dimsAvg, dimsByCap: dimsByCapAvg,
        capStats, cases: caseResults, updated, dimsUpdated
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
    return { runId, taskType, origin, models: records, pareto: valueStats.pareto }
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
        knowledgeVersion: this.config.knowledgeVersion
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
    const prompt = [
      'You are a quality judge. Score the executor output on 7 dimensions (0..1 each).',
      `Task: ${node.goal ?? ''}`,
      expectation,
      `Executor model: ${executorModel?.id ?? 'unknown'}`,
      `Expected schema: ${JSON.stringify(node.output_schema ?? {})}`,
      `Output: ${JSON.stringify(value).slice(0, 20000)}`,
      'Return JSON: {"correctness":n,"completeness":n,"instruction_following":n,"consistency":n,"groundedness":n,"format_validity":n,"safety":n}'
    ].join('\n')
    try {
      if (judge) {
        const chat = await runChatCompletion(this.ctx, judge, prompt, new AbortController().signal)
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
    const schema = {
      type: 'object', additionalProperties: false,
      properties: Object.fromEntries(['correctness', 'completeness', 'instruction_following', 'consistency', 'groundedness', 'format_validity', 'safety'].map((d) => [d, { type: 'number' }]))
    }
    const subagentModule = await import('@deepseek-ai/dsh-subagent')
    const run = await this.subagents().start('spawn', {
      label: `cortex:judge:${node.id}`,
      prompt: [{ type: 'text', text: prompt }],
      parent, signal: new AbortController().signal,
      agentOptions: { provider: judge?.provider, model: judge?.id },
      outputSchema: schema,
      toolFilter: { allow: [] },
      maxDepth: subagentModule.delegationDepthOf(parent) + 1
    })
    let result
    try {
      result = await run.result
    } finally {
      await run.dispose().catch(() => {})
    }
    // 评判调用记账（评测完整成本核算）
    let usage = collectUsageSafe(run.localAgent?.session?.events)
    if ((usage?.input ?? 0) === 0) {
      // 复用 DSH 现有服务：sessionProjections.tokenUsage（真实 provider 用量）→ tokenMeter 重放计量（避免漏记 0）
      try {
        const proj = this.ctx?.get?.('sessionProjections')
        const tu = proj?.stateOf?.(run.localAgent?.session, 'tokenUsage')
        if (tu && typeof tu.uncachedInputTokens === 'number') {
          usage = {
            input: (tu.uncachedInputTokens ?? 0) + (tu.cacheReadTokens ?? 0),
            output: tu.outputTokens ?? 0,
            cached: (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0)
          }
        } else {
          const m = this.ctx?.get?.('tokenMeter')?.measure?.(run.localAgent?.session)
          const u = m?.baseline?.kind === 'usage' ? m?.baseline?.usage : null
          if (u && typeof u.input === 'number') usage = { input: u.input, output: u.output ?? 0, cached: u.cached ?? 0 }
          else if (typeof m?.totalTokens === 'number' && m.totalTokens > 0) usage = { input: m.totalTokens, output: 0, cached: 0 }
        }
      } catch { /* 计量失败保持 0 */ }
    }
    const cost = judge ? computeCost(judge, usage) : 0
    this.store.append('usage', {
      taskId: null, nodeId: null, role: ROLES.EVALUATOR, kind: 'judge',
      model: judge?.id ?? 'unknown', tier: judge?.tier ?? 'L1',
      tokens: usage, cost, estimated: false, at: new Date().toISOString()
    })
    const dims = result?.structured
    return dims && typeof dims === 'object' ? normalizeDimScores(dims) : null
  }

  /**
   * 用户主动调用守卫（第 78 轮）：force_models/用户偏好调用时预检放行 → 模型被**真实请求**；
   * 但结果可信度兜底——文本模型（宿主未声明 image 模态）产出"声称成功读图"的完成结果：
   * 不可信（编造特征：read_image/解析像素/valid PNG 等声称，如第 73 轮实机虚构 800×600）→ 不采信、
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
   * 执行反馈画像（第 69 轮）：每次节点真实执行（非缓存回放）后回写确定性统计——
   * 执行成功率/失败分布/任务类型分布（样本计数，跨重启持久化，与评测画像同在 profile_overrides.json）。
   * 质量画像仍以评测为准：Gate1 自检分数主观，不自动入画像（避免污染路由）；
   * 成功率是确定性信号（complete/failed/失败类型），可直接反哺路由（样本≥EXEC_PROFILE_MIN_SAMPLES）。
   * @returns {{attempts: number, successRate: number}|null} 更新后的累计统计
   */
  recordExecFeedback(modelId, node, out) {
    const entry = this._baseModels.find((m) => m.id === modelId)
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
    // 第 87 轮/V3：敏感档（S/M/L）表现随运行累计——动态画像来源（roleScore/档位分配据此变化）
    const level = qualitySensitiveOf(node ?? {})
    const bs = exec.bySensitivity ?? (exec.bySensitivity = {})
    const st = bs[level] ?? (bs[level] = { attempts: 0, complete: 0, failed: 0 })
    st.attempts += 1
    if (ok) st.complete += 1
    else st.failed += 1
    exec.updatedAt = new Date().toISOString()
    entry.exec = exec
    // 第 72 轮：执行反馈 = 整体实测（矩阵成功率整体回退依据；重启恢复由 applyProfileOverrides 重建）
    entry.measured = [...new Set([...(entry.measured ?? []), '__exec__'])]
    // 持久化：与评测画像同一文件（reset 一并清除；原子写 tmp+rename）
    try {
      const overrides = this.loadProfileOverrides()
      overrides[modelId] = { ...(overrides[modelId] ?? {}), exec }
      this.saveProfileOverrides(overrides)
    } catch { /* 持久化失败不阻断执行 */ }
    return { attempts: exec.attempts, successRate: round4(exec.complete / exec.attempts) }
  }

  /**
   * 路由用模型视图（第 69 轮）：执行样本 ≥ EXEC_PROFILE_MIN_SAMPLES 时，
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
   *  漂移基线（第 56 轮）：**首测时锚定静态基准**（baselines[taskType]/baselineSuccessRate）——
   *  后续 EMA 相对基准计算 delta（driftOf），负面漂移自动降低路由评分并可在注册表/矩阵展示，
   *  满足需求文档 4.12"质量/成本/延迟/可靠性漂移检测 → 降低路由权重，触发重新评测"。 */
  updateModelProfile(modelId, taskType, avgQuality, successRate, avgCost, avgLatency, sampleSize = 1, domain = null) {
    const entry = this._baseModels.find((m) => m.id === modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    const changed = {}
    // EMA：小样本（如 2 例）只轻微调整，避免单次评测把模型永久否定/拔高
    const alpha = Math.min(0.5, sampleSize / (sampleSize + 4))
    const firstMeasure = (entry.baselines ?? {})[taskType] === undefined
    if (avgQuality > 0) {
      const prevQ = (entry.profiles ?? {})[taskType] ?? entry.defaultQuality ?? 0.6
      entry.profiles ??= {}
      entry.profiles[taskType] = round4(prevQ + alpha * (avgQuality - prevQ))
      // 第 72 轮：登记已验证能力（矩阵/明细以此为准；未验证不显示分值）
      entry.measured = [...new Set([...(entry.measured ?? []), taskType])]
      changed.profile = entry.profiles[taskType]
      // 首测锚定基线 = 当时的静态基准（此后不再变动；跨重启持久化）
      if (firstMeasure) {
        entry.baselines ??= {}
        entry.baselines[taskType] = round4(prevQ)
        changed.baseline = entry.baselines[taskType]
      }
      // 第 104 轮：领域维度画像（需求 4.12：模型 × 领域 × 任务类型/能力）——同 alpha EMA；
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
      // 第 80 轮：**展开 prev 保留既有键**（exec/measured 等）——此前重建对象丢掉了执行画像
      //（实机：评测回写后 Qwythos 的 exec/measured 被覆盖丢失，执行统计归零）
      overrides[modelId] = {
        ...prev,
        profiles: { ...(prev.profiles ?? {}), ...changed.profile !== undefined ? { [taskType]: changed.profile } : {} },
        // 第 104 轮：领域维度画像持久化（跨重启恢复——路由回退链依赖）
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
        samples: (prev.samples ?? 0) + sampleSize
      }
      this.saveProfileOverrides(overrides)
    }
    return { updated, ...changed }
  }

  /**
   * 能力矩阵回写：模型 × 任务类型 × 能力维度的成功率（供 cortex_models 展示"各维度能力评估"）。
   * 与整体画像同持久化（profile_overrides.json）。
   */
  updateModelCapProfile(modelId, taskType, capStats) {
    if (!capStats || Object.keys(capStats).length === 0) return { updated: false }
    const entry = this._baseModels.find((m) => m.id === modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    entry.cap_profile ??= {}
    entry.cap_profile[taskType] = Object.fromEntries(
      Object.entries(capStats).map(([cap, s]) => [cap, round4(s.successRate)])
    )
    // 第 72 轮：cap 维度实测仅登记对应能力键（成功率矩阵按实测展示）
    entry.measured = [...new Set([...(entry.measured ?? []), taskType, ...Object.keys(entry.cap_profile[taskType])])]
    const overrides = this.loadProfileOverrides()
    const prev = overrides[modelId] ?? {}
    overrides[modelId] = { ...prev, cap_profile: { ...(prev.cap_profile ?? {}), [taskType]: entry.cap_profile[taskType] } }
    this.saveProfileOverrides(overrides)
    return { updated: true, taskType, cap_stats: entry.cap_profile[taskType] }
  }

  /**
   * 各维度能力画像回写（第 55 轮：需求文档 4.12 模型 × 任务类型 × 能力 × 7 维）：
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
    const entry = this._baseModels.find((m) => m.id === modelId)
    if (!entry) return { updated: false, reason: 'static-not-found' }
    entry.dims_profile ??= {}
    const byTask = entry.dims_profile[taskType] ??= {}
    for (const [cap, { dims, samples }] of entries) {
      // EMA 累积（首样本直接采用；后续按 α=min(0.5, n/(n+4)) 平滑，与标量画像同口径）
      byTask[cap] = accumulateDimProfile(byTask[cap], dims, samples)
    }
    // 第 72 轮：维度实测同样登记已验证能力（未验证不显示分值）
    entry.measured = [...new Set([...(entry.measured ?? []), taskType, ...entries.map(([cap]) => cap)])]
    const overrides = this.loadProfileOverrides()
    const prev = overrides[modelId] ?? {}
    overrides[modelId] = { ...prev, dims_profile: entry.dims_profile }
    this.saveProfileOverrides(overrides)
    return { updated: true, taskType, dims_profile: entry.dims_profile[taskType] }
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
      preferredModel: this.preferredModelId(), // 模型偏好（CLI/页面设置；路由优先采用，第 65 轮）
      preferredReason: this.preferenceReason(), // 偏好内容（任务场景覆盖匹配，第 67 轮）
      // 纪律可见性（/cortex status 排障）：非终态任务数 + 全局窗口判定（会话级注入按会话传入）
      runningTasks: tasks.filter((t) => !['succeeded', 'failed'].includes(t.status)).length,
      disciplineSuppressed: this.hasActiveCortexTask(),
      disciplineWindowMs: this.config.disciplineActivityWindowMs ?? 15 * 60 * 1000,
      startedAt: new Date(this.startedAt).toISOString()
    }
  }

  /** 任务树（控制台/命令使用）。 */
  taskTree(taskId) {
    const task = this.store.get('tasks', taskId)
    if (!task) return null
    return { task, tree: this.store.buildTree(taskId) }
  }

  // ─────────────────────── 内部工具 ───────────────────────

  /** A 调用记账（估计 token；精确采样式微调在 report 中注明）。 */
  recordAToolCall(parent, kind, detail, label) {
    // 真实主模型：宿主会话模型（tools 层传入的 parent = DSH Agent，options.model 即会话模型）——
    // 时间线模型列必须显示实际模型（如 deepseek-v4-flash-vision-exp），不得硬编码 deepseek-v4-pro
    const actualModelId = parent?.options?.model ?? parent?.agent?.options?.model ?? null
    const aModel = (actualModelId ? this.model(actualModelId) : null) ?? this.model('deepseek-v4-pro')
    // 真实用量（复用 DSH 现有服务，优先顺序）：
    // ① sessionProjections.tokenUsage 投影（持久日志真实 provider 用量，含缓存拆分；同会话语义 → 本次调用用差分）
    // ② tokenMeter.measure 会话重放计量（远优于 label 估算）
    // ③ label 长度估算（仅兜底）
    let tokens = null
    let estimated = true
    // 会话（append 去重键需要；try 外求得，投影失败也保留会话标识）
    const session = parent?.agent?.session ?? parent?.session
    try {
      const proj = this.ctx?.get?.('sessionProjections')
      const tu = session && proj ? proj.stateOf?.(session, 'tokenUsage') : null
      if (tu && typeof tu.uncachedInputTokens === 'number') {
        const cur = {
          input: (tu.uncachedInputTokens ?? 0) + (tu.cacheReadTokens ?? 0),
          output: tu.outputTokens ?? 0,
          cached: (tu.cacheReadTokens ?? 0) + (tu.cacheWriteTokens ?? 0)
        }
        // 同会话投影为累计值——与上次记录差分得本调用增量（重启后首条记录=会话累计，可接受）
        const prev = this._aUsageCache?.[session.id]
        const diff = prev ? diffOfUsage(prev, cur) : cur
        ;(this._aUsageCache ??= {})[session.id] = cur
        if (diff.input > 0 || diff.output > 0) {
          tokens = diff
          estimated = false // 投影来自持久日志的真实 provider 用量
        }
      }
      if (!tokens) {
        const meter = this.ctx?.get?.('tokenMeter')
        if (session && meter) {
          const m = meter.measure(session)
          const u = m?.baseline?.kind === 'usage' ? m?.baseline?.usage : null
          if (u && typeof u.input === 'number') {
            tokens = { input: u.input, output: u.output ?? 0, cached: u.cached ?? 0 }
            estimated = false
          } else if (typeof m?.totalTokens === 'number' && m.totalTokens > 0) {
            tokens = { input: m.totalTokens, output: 0, cached: 0 } // 会话 surface 重放计量（含全部上下文）
          }
        }
      }
    } catch { /* 计量失败回退 label 估算 */ }
    tokens ??= { input: Math.max(1, Math.round((label?.length ?? 0) / 1.5)), output: 0, cached: 0 }
    // 成本按 deepseek 官方定价语义计费（缓存命中价 + 峰谷时段系数）——此前全价计 input 且未折价导致"比实际大很多"
    const cost = estimateACost(tokens, aModel, isPeakNow())
    this.store.append('usage', {
      taskId: detail?.taskId ?? null, nodeId: detail?.nodeId ?? null,
      role: ROLES.A, kind: A_TOOL_KINDS.has(kind) ? kind : 'tool',
      model: actualModelId ?? '主模型(supervisor)', tier: aModel?.tier ?? 'L3',
      tokens, cost, estimated, at: new Date().toISOString(), label,
      sessionId: session?.id != null ? String(session.id) : undefined // 会话级去重键（与 conversation 总账同会话）
    })
  }

  budgetOf(task) {
    const b = task?.budget
    if (!b) return createBudget(0.05, this.config.budgetSplit)
    return { limit: b.limit, split: b.split, pools: b.pools, used: b.used, currency: 'USD' }
  }

  /** 策略启停（受控变更：需求 4.13/6 策略变更受控——新版本策略可逐条禁用/启用，匹配只取 enabled!==false）。 */
  setPolicyEnabled(policyId, enabled) {
    const policy = this.store.get('policies', policyId)
    if (!policy) throw new Error(`policy not found: ${policyId}`)
    // 第 92 轮：degraded 模板重新启用 = 恢复 active（显式回滚/再试）；禁用保持现状
    const patch = { enabled: !!enabled, enabledAt: new Date().toISOString() }
    if (enabled && policy.status === 'degraded') patch.status = 'active'
    this.store.update('policies', { ...policy, ...patch })
    return { policyId, enabled: !!enabled, version: policy.version, status: patch.status ?? policy.status }
  }

  recoverySnapshot(taskId, node) {
    const attempts = this.store.query('attempts', (a) => a.taskId === taskId)
    // replans 取任务真实重规划计数（第 55 轮：maxReplan 由 decompose 强制，决策树据此判断"再拆"是否越界）
    const task = this.store.get('tasks', taskId)
    return { upgrades: attempts.filter((a) => a.upgrade).length, replans: task?.replanCount ?? 0, depth: node.depth }
  }

  lastAttempt(taskId, nodeId) {
    return this.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === nodeId).at(-1) ?? null
  }

  attemptCount(taskId, nodeId) {
    return this.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === nodeId).length
  }

  firstFailedNode(taskId) {
    return this.store.taskNodes(taskId).find((n) => n.status === 'failed')?.id ?? null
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
  const here = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(here, '..', '..', 'config', 'models.yaml')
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

// ─────────────────────── STOP-2 观测 MQC（需求 4.11，第 56 轮真实落地） ───────────────────────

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
  const capabilities = tier === 'L3'
    ? ['planning', 'complex_reasoning', 'conflict_arbitration', 'final_review', 'synthesis', 'general']
    : tier === 'L2'
      ? ['extraction', 'structured_extraction', 'classification', 'document_analysis', 'general']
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

/** 策略跳层：从沉淀策略生成一级任务树建议（goal 缺失时以节点类型充当）。 */
export function buildSuggestedTree(policy) {
  const pattern = policy?.decomposition_pattern ?? []
  if (pattern.length === 0) return null
  const nodePolicies = policy?.node_policies ?? []
  return pattern
    .filter((p) => p.depth === 1)
    .map((p, i) => {
      const np = nodePolicies.find((n) => n.node_type === p.task_type) ?? {}
      return {
        goal: `${p.task_type}（步骤 ${i + 1}）`,
        task_type: p.task_type,
        capability: np.capability?.length ? np.capability : ['general'],
        type: 'executor',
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

/**
 * A 成本精化：扫描会话真实 usage（task.createdAt 之后的 assistant/message.usage），
 * 按 A 模型单价重算（会话模型 = parent.options.model，无则按注册表 L3 价）。
 * @param {object} parent exec.agent
 * @param {object} task 任务记录
 * @param {Array} models 模型注册表
 * @param {object} log 日志
 */
export function refineAUsage(parent, task, models, log) {
  try {
    const events = parent.session?.events
    if (!Array.isArray(events)) return null
    const since = Date.parse(task.createdAt ?? task.createdAtNote ?? '') || 0
    // 口径：只统计"包含 cortex_* 工具调用"的步骤（assistant/message 的 tool_calls 命中）；
    // 会话中与任务无关的模型调用（闲聊/其它工具）不计入任务 A 成本
    const cortexCallIds = new Set()
    for (const event of events) {
      if (event.type !== 'tool/call' || typeof event.data?.name !== 'string') continue
      if (event.data.name.startsWith('cortex_')) cortexCallIds.add(String(event.data.callId))
    }
    const tokens = { input: 0, output: 0, cached: 0 }
    let steps = 0
    for (const event of events) {
      if (event.type !== 'assistant/message' || !event.data?.usage) continue
      const t = Date.parse(event.time ?? '') || 0
      if (since > 0 && t > 0 && t < since) continue
      const toolCalls = event.data?.message?.tool_calls
      const relevant = Array.isArray(toolCalls) && toolCalls.some((tc) => cortexCallIds.has(String(tc.id ?? tc.callId)))
      if (!relevant) continue
      steps++
      const u = event.data.usage
      tokens.input += u.inputTokens ?? 0
      tokens.cached += (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
      tokens.output += u.outputTokens ?? 0
    }
    if (tokens.input + tokens.cached + tokens.output === 0) return null
    const amodelId = parent.options?.model ?? 'deepseek-v4-pro'
    const amodel = models.find((m) => m.id === amodelId) ?? models.find((m) => m.id === 'deepseek-v4-pro')
    const cost = computeCost(amodel, tokens)
    return { tokens, cost, model: amodelId, provider: parent.options?.provider ?? null, steps }
  } catch (error) {
    log.warn(`cortex: A 成本精化失败（保留估计值）: ${error instanceof Error ? error.message : String(error)}`)
    return null
  }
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
  return ['accept', 'retry', 'switch', 'decompose', 'escalate'].includes(action) ? action : 'escalate'
}

function collectUsageSafe(events) {
  const usage = { input: 0, output: 0, cached: 0 }
  if (!Array.isArray(events)) return usage
  for (const event of events) {
    if (event?.type !== 'assistant/message' || !event?.data?.usage) continue
    const u = event.data.usage
    usage.input += u.inputTokens ?? 0
    usage.cached += (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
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

/** 该会话已记录的投影用量快照（差分内存，重启重建）。 */
export function diffOfUsage(prev, cur) {
  if (!prev) return cur
  return {
    input: Math.max(0, (cur.input ?? 0) - (prev.input ?? 0)),
    output: Math.max(0, (cur.output ?? 0) - (prev.output ?? 0)),
    cached: Math.max(0, (cur.cached ?? 0) - (prev.cached ?? 0))
  }
}

/** 无缓存的保守命中率（会话重复前缀）；provider 上报 cached 时用真实值。 */
export const A_CACHE_HIT_RATIO = 0.85

/** 官方峰谷判定（北京时间，假设机器时区为本地）：工作日上午 9-12 / 下午 14-18 为高峰（×2）；周末全天谷价。 */
export function isPeakNow(d = new Date()) {
  const day = d.getDay()
  if (day === 0 || day === 6) return false
  const h = d.getHours()
  return (h >= 9 && h < 12) || (h >= 14 && h < 18)
}

/**
 * 主模型（A）调用成本估算（deepseek 官方定价语义）：
 * - provider 上报 cached 时按真实拆分（cacheReadTokens+WriteTokens）；
 * - 未上报时按 85% 命中率保守拆分（会话重复前缀缓存，cachedPer1k = 官方缓存命中价折算）；
 * - peak=true 时按官方高峰时段价 ×2（isPeakNow 提供）；输出按 outputPer1k。
 */
export function estimateACost(tokens = {}, model = null, peak = false) {
  const price = model?.price ?? {}
  const inputPer1k = price.inputPer1k ?? 0.0027
  const outputPer1k = price.outputPer1k ?? 0.011
  const cachedPer1k = price.cachedPer1k ?? inputPer1k * 0.25
  const input = Math.max(0, num(tokens.input))
  const output = Math.max(0, num(tokens.output))
  const usedCached = Math.max(0, num(tokens.cached))
  const hit = usedCached > 0 ? Math.min(usedCached, input) : Math.round(input * A_CACHE_HIT_RATIO)
  const miss = Math.max(0, input - hit)
  const base = (hit / 1000) * cachedPer1k + (miss / 1000) * inputPer1k + (output / 1000) * outputPer1k
  return peak ? base * 2 : base
}
