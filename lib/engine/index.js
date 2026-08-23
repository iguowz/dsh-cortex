/**
 * 引擎模块汇总导出（零 DSH 依赖，纯 Node 可测/可复用）。
 * @module dsh-cortex/engine
 */
export * as fingerprint from './fingerprint.js'
export * as router from './router.js'
export * as budget from './budget.js'
export * as quality from './quality.js'
export * as recovery from './recovery.js'
export * as store from './store.js'
export * as executor from './executor.js'
export * as kpi from './kpi.js'
export * as compute from './compute.js' // 第 88 轮：L0 确定性计算引擎（纯函数，可独立复用/测试）
