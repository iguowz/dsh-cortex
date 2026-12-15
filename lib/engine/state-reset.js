/**
 * 状态重置文件清单与删除逻辑（/cortex reset 与 service.resetState 共用——中立模块，
 * 避免 cli→service / service→cli 循环依赖）。
 * @module dsh-cortex/state-reset
 */

import fs from 'node:fs'
import path from 'node:path'

/** 状态目录中可删除的数据文件（任务/节点/轨迹/策略/缓存/评估/画像回写/模型启停/汇率/心跳/组织模式）。 */
// l0_capabilities.json 属状态数据（reset 一并清除——L0 能力库随重置归零）
// organization.json 属状态数据（reset 后组织模式回落"标准"——避免重置后仍带旧模式的策略约束）
// executor_fallback.json 属状态数据（reset 后兜底模型回落"不启用"——避免重置后仍带旧开关）
// price_overrides.json 属状态数据（此前漏列：reset 清了内存值，重启后却从文件复活 → 重置不彻底）
export const STATE_FILES = ['*.jsonl', 'fx_rate.json', 'model_states.json', 'profile_overrides.json', 'mounted.json', 'model_preference.json', 'l0_capabilities.json', 'organization.json', 'executor_fallback.json', 'price_overrides.json', 'routing_weights.json']

const isStateFile = (name) => name.endsWith('.jsonl') || STATE_FILES.slice(1).includes(name)

/** 删除状态数据文件（保留目录）；返回删除的文件名清单。 */
export function resetStateDir(stateDir) {
  const removed = []
  let names = []
  try {
    names = fs.readdirSync(stateDir)
  } catch {
    return removed // 目录不存在：无文件可删（全新状态）
  }
  for (const name of names) {
    if (!isStateFile(name)) continue
    try {
      fs.rmSync(path.join(stateDir, name))
      removed.push(name)
    } catch { /* 单文件失败不阻断整体重置 */ }
  }
  return removed
}
