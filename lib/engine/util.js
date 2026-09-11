/**
 * 引擎共享小工具（纯函数，无状态、无依赖）。
 *
 * 为什么单独成模块：`clamp01` 曾在 6 个文件里各写一份（兜底值已悄悄分叉成 0 / 0.5 / 无兜底），
 * `round4` 在 9 个文件里各写一份，`round6` 3 份，`isBlank` 2 份逐字相同，`tokensTotal` 3 份——
 * 同一口径散落多处时，改一处忘一处就会让不同模块对"同一个数"给出不同结果（且很难被发现）。
 * 收敛到一处后：口径只有一份实现，调用方用参数表达差异（如 clamp01 的兜底值）。
 *
 * 边界语义（与既有实现保持一致，避免"顺手改行为"）：
 *  - clamp01：非有限数 → fallback（调用方各自传入原兜底值：指纹 0.5、治理/探针/协议 0…）；
 *  - round4/round6：非有限数 → 0（比旧实现更稳：旧版 Math.round(NaN) 会产生 NaN 并向下游扩散）；
 *  - tokensTotal：结构缺失按 0 计（不再抛 TypeError）。
 * @module dsh-cortex/engine/util
 */

/** 数值化并夹到 [0,1]；非有限数 → fallback（默认 0）。 */
export function clamp01(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback
}

/** 保留 4 位小数（金额/评分的统一收敛口径）；非有限数 → 0。 */
export function round4(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 10000) / 10000 : 0
}

/** 保留 6 位小数（小额成本的最细展示口径）；非有限数 → 0。 */
export function round6(value) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.round(n * 1e6) / 1e6 : 0
}

/**
 * 空值判定：null/undefined、空串（含纯空白）、空数组、空对象一律视为"缺"。
 * 用于探针必查项与协议声明——"给了个空壳"不算给了。
 * @param {unknown} v
 * @returns {boolean}
 */
export function isBlank(v) {
  if (v == null) return true
  if (typeof v === 'string') return v.trim() === ''
  if (Array.isArray(v)) return v.length === 0
  if (typeof v === 'object') return Object.keys(v).length === 0
  return false
}

/** 用量记录 → 总 token（结构缺失按 0；入参为 usage 行或 {tokens:{input,output}}）。 */
export function tokensTotal(usage) {
  const t = usage && usage.tokens ? usage.tokens : null
  return (t && Number(t.input) || 0) + (t && Number(t.output) || 0)
}
