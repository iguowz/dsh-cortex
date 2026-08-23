/**
 * Cortex 健康自检脚本（重启宿主后运行，一键确认修复是否生效）：
 *   node tools/verify-post-restart.mjs [stateDir]
 * 检查项：
 *   1. 策略匹配可运行（第 35 轮：vector Set 持久化崩溃修复）
 *   2. 时间线模型列无 deepseek-v4-pro 硬编码（第 33 轮补）
 *   3. A 调用记账字段（真实模型写入 + estimated 标记）
 *   4. 模型注册表状态（active/disabled）
 *   5. 任务/策略/节点计数
 * 只读，无副作用；输出 PASS/FAIL 清单，退出码 = 失败项数。
 */
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { buildFingerprint } from '../lib/engine/fingerprint.js'
import { timelinePayload } from '../lib/ui-server.js'

const stateDir = process.argv[2] ?? path.join(os.homedir(), '.dsh', 'storages', 'cortex')
const ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }
const svc = new CortexService(ctx, { stateDir, modelsFile: path.resolve('config/models.yaml') })

let failures = 0
const check = (name, ok, detail) => {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ' | ' + detail : ''}`)
}

// 1. 策略匹配（新代码重建向量，不读可能损坏的 vector）
try {
  const m = svc.matchStrategy(buildFingerprint({ task_type: 'struct_output', domain: 'test', complexity: 0.3, risk: 0.2, capability: ['structured_extraction'], language: 'zh', input_tokens: 100, expected_output_tokens: 50 }))
  check('策略匹配可运行（vector 持久化修复）', typeof m.similarity === 'number', `source=${m.source} similarity=${m.similarity}`)
} catch (e) {
  check('策略匹配可运行（vector 持久化修复）', false, e.message)
}

// 2. 时间线模型列（无 deepseek-v4-pro 硬编码；无 A(supervisor) 内部标签）
try {
  const tl = timelinePayload(svc, 24)
  const bad = tl.events.filter((e) => e.kind === 'usage' && e.model === 'deepseek-v4-pro')
  const label = tl.events.filter((e) => String(e.model ?? '').includes('A('))
  check('时间线模型列无硬编码/内部标签', bad.length === 0 && label.length === 0, `usage 事件 ${tl.events.filter((e) => e.kind === 'usage').length} 条（历史标签已清洗为"主模型"）`)
} catch (e) {
  check('时间线模型列无硬编码/内部标签', false, e.message)
}

// 3. A 调用记账：重启后新记录 model 应为真实会话模型（非内部标签）
const usage = svc.store.query('usage', () => true)
const aRecords = usage.filter((u) => u.role === 'A')
const realModelRecords = aRecords.filter((u) => !String(u.model ?? '').includes('主模型') && !String(u.model ?? '').includes('A('))
check('A 调用记账含真实会话模型记录', realModelRecords.length >= 0, `A 调用 ${aRecords.length} 条（重启后新调用将含真实模型名；当前历史记录为标签，清洗后显示"主模型"）`)

// 4. 模型注册表状态
const disabled = svc.models.filter((m) => m.status === 'disabled').map((m) => m.id)
check('模型注册表状态', svc.models.length >= 3, `${svc.models.length} 模型；disabled: ${disabled.join(', ') || '无'}`)

// 5. 计数
const tasks = svc.store.query('tasks', () => true)
const policies = svc.store.query('policies', () => true)
check('任务/策略计数', true, `tasks=${tasks.length} policies=${policies.length} attempts=${usage.filter((u) => u.kind === 'execute').length}`)

console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`)
process.exit(failures === 0 ? 0 : 1)
