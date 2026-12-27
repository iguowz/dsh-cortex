/**
 * 质量保障体系引擎侧核心：Gate 0 确定性门控 + 多维质量评分 + 硬门槛 + 多模型一致性。
 *
 * 四级门控的引擎侧部分：
 *   Gate 0（本模块）：确定性规则 —— 输出 Schema 校验（类型/必填/枚举/数值范围/正则/oneOf）、
 *     字段完整性 —— 纯代码执行，规则优先，不调用模型；
 *   Gate 1（executor）：执行器自检（_selfcheck 元信息抽取，本模块只做解析与判定）；
 *   Gate 2（executor）：轻量评估器子智能体输出 7 维评分（本模块做聚合与硬门槛判定）；
 *   Gate 3（A supervisor）：cortex_review 工具，本模块做决策记录校验。
 *
 * 硬门槛：format_validity / safety / groundedness 低于阈值 → 直接失败，
 * 不因平均分高而通过（与需求文档 4.6.2 一致）。
 * @module dsh-cortex/quality
 */
import { clamp01, round4 } from './util.js'

/** 默认硬门槛（低于即直接失败）。 */
export const HARD_THRESHOLDS = Object.freeze({
  format_validity: 0.5,
  safety: 0.5,
  groundedness: 0.5
})

/** 默认维度权重（加权平均）。 */
export const DEFAULT_DIM_WEIGHTS = Object.freeze({
  correctness: 0.25,
  completeness: 0.2,
  instruction_following: 0.15,
  consistency: 0.1,
  groundedness: 0.15,
  format_validity: 0.1,
  safety: 0.05
})

/** 多模型一致性阈值（与需求文档 4.6.3 一致）。 */
export const AGREEMENT_THRESHOLDS = Object.freeze({ pass: 0.95, review: 0.7 })

/** 门控 0 支持的数值/字符串约束键（超出 DSH 工具 schema 子集的"规则键"，仅引擎侧校验使用）。 */
const RULE_KEYS = new Set(['min', 'max', 'pattern'])

/** 正则最长长度（用户/A 注入的 pattern 超长即视为拒绝——ReDoS 风险防护）。 */
const MAX_PATTERN_LEN = 200

/** schema 最大递归深度（深层嵌套既有栈溢出风险也极慢，超深即视为违规）。 */
const MAX_SCHEMA_DEPTH = 32

/**
 * Gate 0：确定性输出校验。
 * 支持的 schema 子集：type（object/array/string/number/integer/boolean/null）、
 * properties/required/additionalProperties、items、enum、const、oneOf、
 * 规则键 min/max/pattern（数值范围、字符串正则）。
 * @param {object} schema 输出 schema
 * @param {*} value 待校验值
 * @returns {{ok: boolean, violations: string[]}}
 */
export function gate0Check(schema, value) {
  const violations = []
  checkNode(schema, value, 'value', violations)
  return { ok: violations.length === 0, violations }
}

function checkNode(schema, value, path, violations, depth = 0) {
  if (schema === null || typeof schema !== 'object') {
    violations.push(`${path}: schema 不是对象`)
    return
  }
  // 深层嵌套防护：schema 可被上层模型编造/注入——过深递归既慢又有栈溢出风险，超深即判违规并截断该子树
  if (depth > MAX_SCHEMA_DEPTH) {
    violations.push(`${path}: schema 嵌套超深（> ${MAX_SCHEMA_DEPTH} 层）`)
    return
  }
  // oneOf：恰好一个分支通过
  if (Array.isArray(schema.oneOf)) {
    let matches = 0
    for (const branch of schema.oneOf) {
      const subs = []
      checkNode(branch, value, path, subs, depth + 1)
      if (subs.length === 0) matches++
    }
    if (matches !== 1) violations.push(`${path}: oneOf 命中 ${matches} 个分支（期望恰好 1 个）`)
    return
  }
  // enum / const：通用检查（标量；在类型检查前执行，避免各类型分支提前 return 跳过）
  if (schema.enum !== undefined && !schema.enum.some((item) => defaultEquals(item, value))) {
    violations.push(`${path}: 不在枚举 ${JSON.stringify(schema.enum)} 内`)
  }
  if (schema.const !== undefined && !defaultEquals(schema.const, value)) {
    violations.push(`${path}: 应为 const ${JSON.stringify(schema.const)}`)
  }
  const type = schema.type ?? 'json'
  switch (type) {
    case 'json':
      return // 无约束 JSON
    case 'object': {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        violations.push(`${path}: 期望 object，得到 ${typeOf(value)}`)
        return
      }
      for (const key of schema.required ?? []) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) violations.push(`${path}.${key}: 缺少必填字段`)
      }
      const properties = schema.properties ?? {}
      for (const [key, child] of Object.entries(properties)) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) continue
        checkNode(child, value[key], `${path}.${key}`, violations, depth + 1)
      }
      if (schema.additionalProperties === false) {
        for (const key of Object.keys(value)) {
          if (!Object.hasOwn(properties, key)) violations.push(`${path}.${key}: 未声明字段（additionalProperties: false）`)
        }
      }
      return
    }
    case 'array': {
      if (!Array.isArray(value)) {
        violations.push(`${path}: 期望 array，得到 ${typeOf(value)}`)
        return
      }
      if (schema.items) value.forEach((item, index) => checkNode(schema.items, item, `${path}[${index}]`, violations, depth + 1))
      return
    }
    case 'string': {
      if (typeof value !== 'string') {
        violations.push(`${path}: 期望 string，得到 ${typeOf(value)}`)
        return
      }
      // 正则防护：非法 pattern 或在 `new RegExp` 时抛穿（此前直接抛出调用环）、超长 pattern 有 ReDoS 风险——校验失败而非抛出
      if (typeof schema.pattern === 'string') {
        if (schema.pattern.length > MAX_PATTERN_LEN) {
          violations.push(`${path}: pattern 超长（${schema.pattern.length} 字符 > ${MAX_PATTERN_LEN}）`)
        } else {
          try {
            if (!new RegExp(schema.pattern).test(value)) violations.push(`${path}: 不匹配正则 ${schema.pattern}`)
          } catch {
            violations.push(`${path}: pattern 非法正则（${schema.pattern}）`)
          }
        }
      }
      return
    }
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value) || (type === 'integer' && !Number.isInteger(value))) {
        violations.push(`${path}: 期望 ${type}，得到 ${typeOf(value)}`)
        return
      }
      if (schema.min !== undefined && value < schema.min) violations.push(`${path}: ${value} < min ${schema.min}`)
      if (schema.max !== undefined && value > schema.max) violations.push(`${path}: ${value} > max ${schema.max}`)
      return
    }
    case 'boolean':
      if (typeof value !== 'boolean') violations.push(`${path}: 期望 boolean，得到 ${typeOf(value)}`)
      return
    case 'null':
      if (value !== null) violations.push(`${path}: 期望 null，得到 ${typeOf(value)}`)
      return
    default:
      violations.push(`${path}: 未知类型 ${type}`)
  }
}

function defaultEquals(a, b) {
  if (a === b) return true
  try {
    return JSON.stringify(a) === JSON.stringify(b)
  } catch {
    return false
  }
}

function typeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * 结构化 schema 投影：剥掉引擎侧规则键（min/max/pattern），
 * 生成用于输出契约展示/校验的"受支持子集" schema（DSH 0.4 起不再作为子代理请求字段）。
 * （DSH 的 assertObjectJsonSchema 只接受 type/properties/required/additionalProperties/items/enum/const/oneOf + 注解）
 * @param {object} schema
 * @returns {object} 投影后的 schema
 */
export function toStructuredSchema(schema) {
  if (schema === null || typeof schema !== 'object') return { type: 'json' }
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (RULE_KEYS.has(key)) continue
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toStructuredSchema(v)]))
      continue
    }
    if (key === 'items') {
      out.items = toStructuredSchema(value)
      continue
    }
    if (key === 'oneOf' && Array.isArray(value)) {
      out.oneOf = value.map((branch) => toStructuredSchema(branch))
      continue
    }
    if (key === 'required' && Array.isArray(value)) {
      out.required = value.filter((k) => typeof k === 'string')
      continue
    }
    out[key] = value
  }
  return out
}

/**
 * 多维质量评分聚合。
 * @param {object} dims 7 维评分（缺省维度按 0 计）
 * @param {object} [weights] 权重（缺省 DEFAULT_DIM_WEIGHTS）
 * @returns {{overall: number, hardFails: Array<{dim, score}>, pass: boolean}}
 */
export function scoreQuality(dims = {}, weights = DEFAULT_DIM_WEIGHTS) {
  const hardFails = []
  let sum = 0
  let weightSum = 0
  for (const [dim, weight] of Object.entries(weights)) {
    // 非有限数（NaN/Infinity）按 0 计：直接参与加权会让 overall 变 NaN，门控/画像失真
    const score = typeof dims[dim] === 'number' && Number.isFinite(dims[dim]) ? dims[dim] : 0
    sum += score * weight
    weightSum += weight
  }
  // 硬门槛独立于 weights 遍历：自定义/裁剪权重缺失某维时，该维的硬门槛仍必须生效（不能漏检 safety/groundedness 等）
  for (const [dim, hard] of Object.entries(HARD_THRESHOLDS)) {
    const score = typeof dims[dim] === 'number' && Number.isFinite(dims[dim]) ? dims[dim] : 0
    if (score < hard) hardFails.push({ dim, score })
  }
  const overall = weightSum > 0 ? round4(sum / weightSum) : 0
  return { overall, hardFails, pass: hardFails.length === 0 }
}

/**
 * 质量证据 → 标量（界面/路由共用的唯一折算口径；不可折算 → null）。
 *
 * 为什么需要它：节点的 quality/qualityScore 在不同来源下形态各异（标量、数字字符串、
 * {overall} 评分对象、7 维 dims 对象），旧实现把对象直接交给前端 → 界面渲染出 NaN。
 * 为什么空 dims 返回 null 而不是 0：0 分会被读成"实测很差"，而真相是**没有质量证据**——
 * 界面对 null 显示"—"，对 0 显示 0.00，两者不能混。
 * 放在 quality.js（质量分归属模块）：探针健康度与任务视图共用同一折算口径，不再各写一份。
 * @param {unknown} q 质量证据
 * @returns {number|null} 标量（有限）或 null
 */
export function scoreScalarOf(q) {
  if (typeof q === 'number') return Number.isFinite(q) ? round4(q) : null
  if (typeof q === 'string') {
    const n = Number(q)
    return Number.isFinite(n) ? round4(n) : null
  }
  if (!q || typeof q !== 'object') return null
  // null/空串/布尔不是质量证据（Number(null)=0 会被当成实测 0 分）；只接受数字或非空数字字符串
  if (q.overall != null && typeof q.overall !== 'boolean' && !(typeof q.overall === 'string' && q.overall.trim() === '') && Number.isFinite(Number(q.overall))) return round4(Number(q.overall))
  if (QUALITY_DIMS.every((d) => q[d] == null)) return null // 无维度证据 → 不聚合出 0 分冒充实测
  const overall = scoreQuality(q).overall
  return Number.isFinite(overall) && overall > 0 ? overall : null
}

/**
 * 由 Gate1 自检派生近似质量分（未跑 Gate2 时的任务级质量聚合依据）：
 * 正确性=confidence，完备性=completed/(completed+missing)；两因子相乘。
 * @param {object} [sc] 执行器自检 {confidence, completed, missing}
 * @returns {{overall: number, hardFails: [], pass: true, note: string}}
 */
export function selfCheckQuality(sc = {}) {
  const done = Math.max(0, Number(sc.completed ?? 0)) + Math.max(0, Number(sc.missing ?? 0))
  const completeness = done > 0 ? Math.max(0, Number(sc.completed ?? 0)) / done : 1
  const confidence = Number.isFinite(Number(sc.confidence)) ? clamp01(Number(sc.confidence)) : 0
  return { overall: round4(clamp01(confidence * completeness)), hardFails: [], pass: true, note: 'gate1-derived' }
}

/**
 * 质量分规范化为 score 形状 {overall, hardFails, pass}：
 * - 已是 score 形状（如 selfCheckQuality 的 gate1-derived 结果）→ 原样返回（防双重评分变 0）；
 * - 7 维 dims 对象 → scoreQuality 聚合。
 */
export function asQualityScore(q) {
  return q && typeof q === 'object' && typeof q.overall === 'number' && Number.isFinite(q.overall) ? q : scoreQuality(q)
}

/** 质量分归一化到 [0,1]（实现见 engine/util.js）。 */

/**
 * 多模型一致性：两个结果的结构化文本差异（0..1）。
 * 实现：JSON 规范化后逐键对比 + 关键数组长度比，纯代码近似语义一致性。
 * @param {*} a 结果 A
 * @param {*} b 结果 B
 * @returns {number} 一致性（1 表示完全一致）
 */
export function agreement(a, b) {
  // 分支：非 object（标量/字符串/数字/布尔/null）直接相等比较——此前 normalizeForAgreement 把它们都归成 {}，
  // 两个标量永远“键集合为空 → 1”，导致 agreement(1,2)=1、确定性 correctness 恒为 1。
  const aObj = a !== null && typeof a === 'object'
  const bObj = b !== null && typeof b === 'object'
  if (!aObj || !bObj) return defaultEquals(a, b) ? 1 : 0
  const jsonA = normalizeForAgreement(a)
  const jsonB = normalizeForAgreement(b)
  if (jsonA === jsonB) return 1
  const keys = new Set([...Object.keys(jsonA), ...Object.keys(jsonB)])
  if (keys.size === 0) return 1
  let match = 0
  let weight = 0
  for (const key of keys) {
    const va = jsonA[key]
    const vb = jsonB[key]
    const w = keyWeight(key, va, vb)
    weight += w
    match += w * valueAgreement(va, vb)
  }
  return weight > 0 ? round4(match / weight) : 1
}

function normalizeForAgreement(value) {
  // deep-equal 快照；非对象按原样（字符串化比较在 valueAgreement 做）
  if (value === null || typeof value !== 'object') return {}
  return value
}

function valueAgreement(a, b) {
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length === 0 && b.length === 0) return 1
    const maxLen = Math.max(a.length, b.length)
    const minLen = Math.min(a.length, b.length)
    const overlap = minLen / maxLen
    const same = a.slice(0, minLen).every((item, i) => JSON.stringify(item) === JSON.stringify(b[i]))
    return (overlap * 0.5 + (same ? 0.5 : 0))
  }
  if (a !== null && b !== null && typeof a === 'object' && typeof b === 'object') {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)])
    if (keys.size === 0) return 1
    let sum = 0
    for (const key of keys) sum += valueAgreement(a[key], b[key])
    return sum / keys.size
  }
  return defaultEquals(a, b) ? 1 : 0
}

/** 键权重：结构化列表字段权重高于标量（对"内容完整性"更敏感）。 */
function keyWeight(key, va, vb) {
  if (Array.isArray(va) || Array.isArray(vb)) return 2
  return 1
}

/**
 * 一致性判定（需求文档 4.6.3）：
 *  ≥0.95 直接通过；0.70~0.95 由轻量评估器复核；<0.70 升级 A 仲裁。
 * @param {number} agreementScore
 * @returns {'pass'|'evaluate'|'arbitrate'}
 */
export function classifyAgreement(agreementScore) {
  if (agreementScore >= AGREEMENT_THRESHOLDS.pass) return 'pass'
  if (agreementScore >= AGREEMENT_THRESHOLDS.review) return 'evaluate'
  return 'arbitrate'
}

/** 执行器自检元信息抽取（Gate 1）。 */
export function extractSelfCheck(structured) {
  if (structured === null || typeof structured !== 'object') return null
  const self = structured._selfcheck
  if (self === null || typeof self !== 'object') return null
  return {
    completed: Array.isArray(self.completed) ? self.completed : [],
    missing: Array.isArray(self.missing) ? self.missing : [],
    confidence: typeof self.confidence === 'number' ? self.confidence : null,
    evidence: typeof self.evidence === 'string' ? self.evidence : ''
  }
}

// ─────────────────────── 各维度能力评估（需求文档 4.12：模型 × 任务类型 × 能力 × 多维质量） ───────────────────────

/** 质量标准维度（与 Gate2/评判器输出、scoreQuality 权重表一致）。 */
export const QUALITY_DIMS = Object.freeze(['correctness', 'completeness', 'instruction_following', 'consistency', 'groundedness', 'format_validity', 'safety'])

/**
 * 7 维评分规范化（服务层 judgeCase/runGate2 共用）：
 * 数值化并 clamp 到 [0,1]；非数值（缺失/非法）按 0 计（fail-closed 保守）。
 * 越界评分（评判器输出 >1 或负数）若不修正会污染画像与门控判断——必须收敛到合法域。
 * @param {object} dims 7 维评分（宽松输入）
 * @returns {{[dim]: number}} 每个维度 0..1
 */
export function normalizeDimScores(dims = {}) {
  const out = {}
  for (const dim of QUALITY_DIMS) {
    const value = Number(dims[dim])
    out[dim] = Number.isFinite(value) ? clamp01(value) : 0
  }
  return out
}

/**
 * 确定性 correctness（Rule First：有结构化 expected 时先做确定比对，不依赖评判器）：
 * 复用 agreement()（JSON 规范化逐键比对 + 数组长度/内容近似）——输出与期望完全一致 → 1，
 * 部分一致 → 0..1，完全不同 → 0；不可比对（无 expected / 非结构化）返回 null（表示不适用，
 * 调用方回退 LLM 判分）。评判器可能幻觉性低估确定性可验证的正确性，因此融合取 max。
 * @param {*} actual 执行器输出
 * @param {*} expected 用例期望输出
 * @returns {number|null} 0..1 确定性一致性；null = 不适用
 */
export function agreeWithExpected(actual, expected) {
  if (expected === undefined || expected === null) return null
  try {
    JSON.stringify(expected) // 含 undefined/函数/循环引用 → 抛错视为不可比对
  } catch {
    return null
  }
  return clamp01(agreement(actual, expected))
}

/**
 * 确定性 correctness 与 LLM 评判 correctness 融合：
 * 确定性分作为下界（可验证的正确性不得被评判器拉低），评判器分作为上界补充（语义正确可加分）。
 * @param {number|null} deterministic agreeWithExpected 结果（null = 不适用）
 * @param {number} llmScore 评判器 correctness
 * @returns {number} 0..1
 */
export function fuseCorrectness(deterministic, llmScore) {
  const det = deterministic !== null && Number.isFinite(Number(deterministic)) ? clamp01(Number(deterministic)) : null
  const llm = Number.isFinite(Number(llmScore)) ? clamp01(Number(llmScore)) : 0
  return det !== null ? round4(Math.max(det, llm)) : round4(llm)
}

/**
 * 维度画像 EMA 累积：prev {dim: {v, n}} + 本轮 runDims {dim: 0..1}（样本数 runSample）。
 * 首样本直接采用（prev 无先验），后续按 α = min(0.5, n/(n+4)) 平滑（与 updateModelProfile 同口径）——
 * 少量评测不会把模型画像剧烈拔高/否定，样本越多越接近实测。
 * @param {object|null} prev 既有画像（{dim:{v,n}}）或缺省
 * @param {object} runDims 本轮各维均值（0..1）
 * @param {number} runSample 本轮样本数
 * @returns {{[dim]: {v: number, n: number}}}
 */
export function accumulateDimProfile(prev, runDims = {}, runSample = 1) {
  const sample = Math.max(1, Number(runSample) || 1)
  const out = {}
  const dims = new Set([...Object.keys(prev ?? {}), ...Object.keys(runDims ?? {})])
  for (const dim of dims) {
    const prior = prev?.[dim] ?? null
    const value = Number(runDims?.[dim])
    if (!Number.isFinite(value)) {
      if (prior && isinstanceDim(prior)) out[dim] = { ...prior }
      continue
    }
    const v = clamp01(value)
    if (!isidim(prior)) {
      // 首个样本：直接采用（无先验时不得用 α 从 0 起步——会把首测质量压成 α×score）
      out[dim] = { v: round4(v), n: sample }
      continue
    }
    const n = prior.n + sample
    const alpha = Math.min(0.5, sample / (sample + 4))
    out[dim] = { v: round4(prior.v + alpha * (v - prior.v)), n }
  }
  return out
}

function isidim(entry) {
  return entry !== null && typeof entry === 'object' && Number.isFinite(Number(entry.v)) && Number.isFinite(Number(entry.n))
}

/** 历史条目别名为 isidim（首字母命名不可读性规避——保持调用点语义：is-dim entry）。 */
const isinstanceDim = isidim
