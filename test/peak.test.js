/**
 * 峰谷计价单测：isPeakNow/peakScaleOf 判定窗口、可配置倍率、computeCost/estimateACost 倍率一致性。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isPeakNow, peakScaleOf, PEAK_DEFAULT_WINDOWS } from '../lib/engine/peak.js'
import { computeCost } from '../lib/engine/executor.js'
import { estimateACost } from '../lib/service.js'

const wedPeak = () => new Date('2026-08-19T10:00:00')   // 周三 10:00（工作日高峰）
const wedNoon = () => new Date('2026-08-19T12:30:00')   // 周三 12:30（午休）
const sat = () => new Date('2026-08-22T10:00:00')       // 周六 10:00（谷价）
const cfg = { enabled: true, windows: PEAK_DEFAULT_WINDOWS, multiplier: 2 }

test('peak: isPeakNow 默认窗口（工作日 9-12/14-18，周末谷价）', () => {
  assert.equal(isPeakNow(wedPeak()), true, '工作日上午 10 点高峰')
  assert.equal(isPeakNow(new Date('2026-08-19T15:00:00')), true, '工作日 15 点仍高峰')
  assert.equal(isPeakNow(wedNoon()), false, '午休非高峰')
  assert.equal(isPeakNow(new Date('2026-08-19T08:59:00')), false, '9 点前非高峰')
  assert.equal(isPeakNow(sat()), false, '周末全天津谷价')
  assert.equal(isPeakNow(new Date('2026-08-23T15:00:00')), false, '周日谷价')
})

test('peak: peakScaleOf 配置语义（未启用=1；启用后高峰×multiplier）', () => {
  assert.equal(peakScaleOf(wedPeak(), undefined), 1, '无配置恒 1')
  assert.equal(peakScaleOf(wedPeak(), {}), 1, 'enabled 非 true 恒 1')
  assert.equal(peakScaleOf(wedPeak(), cfg), 2, '高峰 ×2')
  assert.equal(peakScaleOf(wedNoon(), cfg), 1, '非高峰 ×1')
  assert.equal(peakScaleOf(sat(), cfg), 1, '周末谷价')
  assert.equal(peakScaleOf(wedPeak(), { ...cfg, multiplier: 1.5 }), 1.5, '倍率可配')
  assert.equal(peakScaleOf(wedPeak(), { ...cfg, windows: [[0, 24]] }), 2, '窗口可配')
  assert.equal(peakScaleOf(sat(), { ...cfg, weekendOff: false }), 2, 'weekendOff=false 关闭周末豁免')
})

test('peak: computeCost scale——缓存价同样按倍率（与 A 侧口径一致）', () => {
  const model = { price: { inputPer1k: 0.0003, outputPer1k: 0.0009, cachedPer1k: 0.00005 } }
  const tokens = { input: 1000, output: 500, cached: 600 }
  const base = computeCost(model, tokens)
  assert.equal(computeCost(model, tokens, 1), base, 'scale=1 平价')
  assert.ok(Math.abs(computeCost(model, tokens, 2) - base * 2) < 1e-9, 'scale=2 精确 ×2')
})

test('peak: estimateACost 布尔兼容保留 + scale 数值路径', () => {
  const model = { price: { inputPer1k: 0.0027, outputPer1k: 0.011, cachedPer1k: 0.0005 } }
  const tokens = { input: 1000, output: 0, cached: 0 }
  const base = estimateACost(tokens, model, false)
  assert.equal(estimateACost(tokens, model, true), base * 2, '历史布尔 true=×2')
  assert.equal(isPeakNow(wedPeak()), true, 're-export 默认窗口语义保留')
})
