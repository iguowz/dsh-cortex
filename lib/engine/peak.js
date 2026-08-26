/**
 * 官方峰谷计价（纯函数，可注入时钟与配置）：
 * 工作日上午 9-12 / 下午 14-18 为高峰（multiplier 倍），周末全天谷价（scale=1）。
 * 统一 A（宿主主模型）与执行器/子模型计价的峰谷口径——models.yaml 声明与实现一致。
 * 无配置（enabled 非 true）→ scale 恒 1（测试/未启用环境行为不变）。
 * @module dsh-cortex/peak
 */

/** 默认高峰时段（本地时区小时轴，[开始, 结束)）。 */
export const PEAK_DEFAULT_WINDOWS = Object.freeze([[9, 12], [14, 18]])

/** 是否处于高峰时段（cfg.windows 可覆盖；weekendOff=false 关闭周末谷价豁免）。 */
export function isPeakNow(d = new Date(), cfg = {}) {
  const day = d.getDay()
  if (cfg.weekendOff !== false && (day === 0 || day === 6)) return false
  const windows = cfg.windows ?? PEAK_DEFAULT_WINDOWS
  const h = d.getHours()
  return windows.some(([a, b]) => h >= a && h < b)
}

/** 计价倍率：未启用（cfg.enabled !== true）→ 1；高峰 → cfg.multiplier ?? 2；否则 1。 */
export function peakScaleOf(d = new Date(), cfg) {
  if (!cfg || cfg.enabled !== true) return 1
  return isPeakNow(d, cfg) ? (cfg.multiplier ?? 2) : 1
}
