/**
 * 任务指纹与相似度（策略匹配核心）。
 * 纯函数、零依赖：输入任务画像 profile，输出稳定指纹与两两相似度。
 * 相似度用于策略中心的三档复用判定：
 *   ≥0.90 直接复用；0.70~0.90 复用+轻校验；<0.70 视为新任务重新规划。
 *
 * 字段权重设计原则：任务类型（0.40）与领域（0.20）是"同类任务"的主轴；
 * 能力需求（0.15）决定路由与执行方式；复杂度/风险/语言/输入规模是次要微调项。
 * @module dsh-cortex/fingerprint
 */

import { clamp01, round4 } from './util.js'

/** 参与相似度计算的字段权重（和为 1）。 */
export const FIELD_WEIGHTS = Object.freeze({
  task_type: 0.4,
  domain: 0.2,
  capability: 0.15,
  complexity: 0.1,
  risk: 0.05,
  language: 0.05,
  input_scale: 0.05
})

export const REUSE_DIRECT = 0.9
export const REUSE_LIGHT_CHECK = 0.7

/**
 * 由画像产出特征向量（规范化可复用键）。
 * 未提供的可选字段以中性值参与计算，保证输出结构稳定。
 * @param {object} profile 任务画像 {task_type, domain, complexity, risk, language, input_tokens, expected_output_tokens, capability[]}
 * @returns {{features: object, vector: object}} 指纹（特征 + 相似度向量）
 */
export function buildFingerprint(profile = {}) {
  const features = {
    task_type: String(profile.task_type ?? 'unknown'),
    domain: String(profile.domain ?? 'unknown'),
    // 能力需求：主能力 + 候选能力，参与 Jaccard 重叠
    capability: Array.isArray(profile.capability) ? [...new Set(profile.capability.map(String))] : [],
    complexity: clamp01(Number(profile.complexity ?? 0.5)),
    risk: clamp01(Number(profile.risk ?? 0.5)),
    language: String(profile.language ?? 'unknown'),
    input_tokens: finiteNonNegative(profile.input_tokens),
    expected_output_tokens: finiteNonNegative(profile.expected_output_tokens)
  }
  return { features, vector: featureVector(features) }
}

/** 非负有限数字，非法输入回退 0。 */
function finiteNonNegative(value) {
  return Number.isFinite(value) && value >= 0 ? value : 0
}

/** 输入规模对数刻度桶（token 相差一个数量级 → 差异加 0.125）。 */
function inputScale(value) {
  if (value <= 0) return 0
  return Math.log10(value + 1)
}

/** 由特征构造相似度向量。 */
function featureVector(f) {
  return {
    task_type: f.task_type,
    domain: f.domain,
    capability: new Set(f.capability),
    complexity: f.complexity,
    risk: f.risk,
    language: f.language,
    input_scale: inputScale(f.input_tokens)
  }
}

/**
 * 两指纹的相似度（0..1）。
 * - 离散字段：等值得 1，否则 0（类型/领域/语言）；
 * - 能力需求：Jaccard 重叠（空集合取 1，避免"双方都未声明能力"被误判为完全无关）；
 * - 连续字段：1 − |Δ|（复杂度/风险）；输入规模：1 − min(1, |Δlog10| / 2)。
 * @param {{vector: object}} a 指纹 A
 * @param {{vector: object}} b 指纹 B
 * @returns {{score: number, matched: string[]}}
 */
export function fingerprintSimilarity(a, b) {
  const va = a.vector
  const vb = b.vector
  let score = 0
  const matched = []
  const add = (name, value) => {
    // 中性值（unknown / 空）参与但不加分——避免未知字段互相"匹配"
    if (value > 0.05 && value < 0.95) matched.push(`${name}:${value.toFixed(2)}`)
    score += FIELD_WEIGHTS[name] * value
  }
  add('task_type', va.task_type === vb.task_type ? 1 : 0)
  add('domain', va.domain === vb.domain ? 1 : 0)
  const cap = jaccard(va.capability, vb.capability)
  add('capability', cap)
  add('complexity', 1 - Math.abs(va.complexity - vb.complexity))
  add('risk', 1 - Math.abs(va.risk - vb.risk))
  add('language', va.language === vb.language ? 1 : 0)
  const scaleDelta = Math.abs(va.input_scale - vb.input_scale)
  add('input_scale', 1 - Math.min(1, scaleDelta / 2))
  return { score: round4(score), matched }
}

/** 两个集合的 Jaccard 系数；双方都为空时视为 1。非可迭代输入按空集处理（防御持久化损坏的 Set→{}）。 */
export function jaccard(aSet, bSet) {
  const coerce = (v) => (v instanceof Set ? v : Array.isArray(v) ? new Set(v) : new Set())
  const a = coerce(aSet)
  const b = coerce(bSet)
  if (a.size === 0 && b.size === 0) return 1
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const item of a) if (b.has(item)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 1 : inter / union
}

/** 四舍五入到 4 位小数（输出稳定，便于测试与持久化；实现见 engine/util.js）。 */

/**
 * 策略匹配三档判定。
 * @param {number} similarity
 * @returns {'reuse'|'light-check'|'replan'}
 */
export function classifyReuse(similarity) {
  if (similarity >= REUSE_DIRECT) return 'reuse'
  if (similarity >= REUSE_LIGHT_CHECK) return 'light-check'
  return 'replan'
}

/**
 * 模板（策略）版本评分（灰度择优 → 提取共享）。
 * 同指纹多版本候选内的确定性排序键：实测成功率（样本≥1 用实测，否则先验 confidence）
 * → 均值质量 → 版本新者（指标未见时偏好新版本；0.001 仅作稳定 tie-break，不超标量）。
 * @param {object} policy 策略记录 {version, confidence, metrics?}
 * @returns {number} 评分
 */
export function templateScoreOf(policy = {}) {
  const m = policy.metrics ?? {}
  const samples = Number(m.samples ?? 0)
  const successes = Number(m.successes)
  // 实测样本存在但 successes 缺失/非法时不能让成功率变 NaN（否则 score/winner 排序不确定）
  const sr = Number.isFinite(samples) && samples > 0 && Number.isFinite(successes)
    ? Math.max(0, successes / samples)
    : (Number.isFinite(Number(policy.confidence)) ? Number(policy.confidence) : 0)
  const avgQuality = Number.isFinite(Number(m.avgQuality)) ? Number(m.avgQuality) : 0
  const version = Number.isFinite(Number(policy.version)) ? Number(policy.version) : 0
  return (sr * 1000) + (avgQuality * 100) + (version * 0.001)
}

/** 策略 → 家族键：指纹特征 JSON（同指纹=同家族=同一策略的版本演进链）。 */
export function fingerprintKey(policy = {}) {
  return JSON.stringify(policy.fingerprint ?? null)
}

/**
 * 模板家族聚合（灰度视图中枢）：按指纹分组同一策略的全版本。
 * 每版本携带 {id, version, status, enabled, metrics, score, winner}；winner 与
 * matchStrategy 完全同口径——仅 active+enabled 参与评分，得分最高者胜（持平取版本新者）。
 * @param {Array<object>} policies 策略记录数组（store.load 已按 id 去重：同 id=同一策略同版本，仅保留最新）
 * @returns {Array<{fingerprint, key, versionCount, activeVersionCount, versions: Array}>}
 */
export function policyFamilies(policies = []) {
  const byKey = new Map()
  for (const p of policies) {
    const key = fingerprintKey(p)
    if (!byKey.has(key)) byKey.set(key, [])
    byKey.get(key).push(p)
  }
  const families = []
  for (const [key, versions] of byKey) {
    // 版本演进按 version 升序展示（v1 → v2 → …）
    versions.sort((a, b) => (a.version ?? 0) - (b.version ?? 0))
    // 与 matchStrategy 同口径的竞争者：仅 active+enabled；得分相同取版本新者（灰度倾向新版本）
    const scored = versions
      .filter((p) => p.enabled !== false && p.status === 'active')
      .map((p) => ({ p, score: templateScoreOf(p) }))
      .sort((a, b) => b.score - a.score || (b.p.version ?? 0) - (a.p.version ?? 0))
    const winnerKey = scored[0] ? `${scored[0].p.id}@v${scored[0].p.version ?? 0}` : null
    families.push({
      fingerprint: versions[0].fingerprint ?? null,
      key,
      versionCount: versions.length,
      activeVersionCount: scored.length, // 可命中竞争者数（0 → 全家族停用/降级）
      versions: versions.map((p) => {
        const m = p.metrics ?? {}
        return {
          id: p.id,
          version: p.version ?? 0,
          status: p.status ?? 'active',
          enabled: p.enabled !== false,
          task_type: p.task_type,
          domain: p.domain,
          sample_size: p.sample_size ?? 0,
          confidence: p.confidence ?? 0,
          metrics: m,
          createdAt: p.createdAt ?? null,
          score: templateScoreOf(p),
          winner: winnerKey === `${p.id}@v${p.version ?? 0}`
        }
      })
    })
  }
  // 多版本家族优先（灰度活跃区），其余按家族键稳定排序
  families.sort((a, b) => b.versionCount - a.versionCount || String(a.key).localeCompare(String(b.key)))
  return families
}
