/**
 * 评价器校准链（学习链④：利用边界样本、失败样本提升评价器准确性）。
 *
 * 样本=「评价者判断」被「后来事实」挑战的实例：
 *  - review-vs-selfcheck：自检置信高（overall≥0.8）但 Gate3 评审拒绝——"自我评价乐观偏差"证据；
 *  - achieved-after-notmet：评审曾未通过但任务终态 succeeded（恢复/重执行翻盘）——"过苛误判"证据。
 * 下一次同类评估把 Top-K 样本注入提示（前车之鉴），警示评估者避免同型误判。
 * 证据链路：样本只记录"判断 vs 事实"两行，不含原始 prompt（防污染评估立场）。
 * @module dsh-cortex/calibration
 */

export const CALIBRATION_KINDS = Object.freeze({
  REVIEW_VS_SELFCHECK: 'review-vs-selfcheck',
  ACHIEVED_AFTER_NOTMET: 'achieved-after-notmet'
})

/** 取校准样本：优先同 taskType/capability/domain，其次新近（limit=0 返回空）。 */
export function calibrationSamplesOf(store, { taskType = null, capability = null, domain = null, limit = 5 } = {}) {
  const rows = store ? (store.load?.('evaluator_calibration') ?? []) : []
  if (!Array.isArray(rows) || rows.length === 0 || limit === 0) return []
  const relevance = (r) => {
    let w = 0
    if (taskType != null && r.taskType != null && r.taskType === taskType) w += 2
    if (capability != null && r.capability != null && r.capability === capability) w += 1
    if (domain != null && r.domain != null && r.domain === domain) w += 1
    return w
  }
  return rows
    .filter((r) => !r.deleted)
    .map((r) => ({ r, w: relevance(r) }))
    .sort((a, b) => (b.w - a.w) || String(b.r.createdAt ?? '').localeCompare(String(a.r.createdAt ?? '')))
    .slice(0, limit)
    .map((x) => x.r)
}

/** 评估提示的「前车之鉴」注入段（空样本返回空串——提示不额外增体积）。 */
export function buildCalibrationSection(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return ''
  const lines = ['', '【前车之鉴（历史矛盾样本——警惕同型误判）】']
  for (const s of samples) {
    const verdictScore = Number(s.evalVerdict?.score)
    const verdictText = s.evalVerdict
      ? `${s.evalVerdict.met ? '曾判为达成' : '曾判为未达成'}(score ${Number.isFinite(verdictScore) ? verdictScore : '?'})`
      : '有过判断'
    const excerpt = String(s.excerpt ?? '').slice(0, 180)
    lines.push(`- ${verdictText}，实际：${String(s.reality ?? '')}${excerpt ? `｜样本：${excerpt}` : ''}（${s.kind}）`)
  }
  lines.push('以上是历史真实矛盾案例；若本次情形相似，请以证据为准，不要机械套用结论。')
  return lines.join('\n')
}
