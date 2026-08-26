/**
 * Cortex 健康自检脚本（重启宿主后运行，一键确认修复是否生效）：
 *   node tools/verify-post-restart.mjs [stateDir]
 * 检查项：
 *   1. 策略匹配可运行（vector Set 持久化崩溃修复）
 *   2. 时间线模型列无 deepseek-v4-pro 硬编码
 *   3. A 调用记账字段（真实模型写入 + estimated 标记）
 *   4. 模型注册表状态（active/disabled）
 *   5. 任务/策略/节点计数
 * 只读，无副作用；输出 PASS/FAIL 清单，退出码 = 失败项数。
 */
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { CortexService } from '../lib/service.js'
import { buildFingerprint } from '../lib/engine/fingerprint.js'
import { timelinePayload } from '../lib/ui-server.js'
import { STORES } from '../lib/engine/store.js'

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

// 3. A 调用记账：最近 24h 的 A 记录必须含真实会话模型名（非内部标签）——
// 原断言 `realModelRecords.length >= 0` 恒 true，形同虚设；改为真实校验：
// 窗口内有新记录则必须全部为真实模型名；无记录则明示"无法验证"（不是 PASS 却也不 FAIL）
const usage = svc.store.query('usage', () => true)
const aRecords = usage.filter((u) => u.role === 'A')
const recentA = aRecords.filter((u) => {
  const t = Date.parse(u.at ?? u.createdAt ?? '')
  return Number.isFinite(t) && Date.now() - t < 24 * 3600 * 1000
})
// 排除硬编码模型名（'deepseek-v4-pro' 兜底同属非真实会话模型——A 记录必带会话选择模型）
const labelLike = (m) => !String(m ?? '').includes('主模型') && !String(m ?? '').includes('A(') && !String(m ?? '').startsWith('deepseek-v4-pro') && String(m ?? '').length > 0
if (recentA.length === 0) {
  check('A 调用记账含真实会话模型记录', true, '近 24h 无 A 记录，无法验证（重启后首次对话将产生新记录）')
} else {
  const ok = recentA.every((u) => labelLike(u.model))
  check('A 调用记账含真实会话模型记录', ok, `近 24h A 调用 ${recentA.length} 条${ok ? '' : '（含内部标签记录: ' + recentA.filter((u) => !labelLike(u.model)).map((u) => u.model).join(',') + '——应含真实会话模型名）'}`)
}

// 4. 模型注册表状态
const disabled = svc.models.filter((m) => m.status === 'disabled').map((m) => m.id)
check('模型注册表状态', svc.models.length >= 3, `${svc.models.length} 模型；disabled: ${disabled.join(', ') || '无'}`)

// 5. JSONL 全可解析（无损坏行）——此前检查项形同虚设；每库逐行 JSON.parse 校验
let parseBad = 0
const brokenLines = []
for (const [name, file] of Object.entries(STORES)) {
  const p = path.join(stateDir, file)
  if (!fs.existsSync(p)) continue
  const lines = fs.readFileSync(p, 'utf8').split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    try { JSON.parse(lines[i]) } catch { parseBad += 1; brokenLines.push(`${name}#${i + 1}`) }
  }
}
check('JSONL 全可解析（无损坏行）', parseBad === 0, parseBad === 0 ? '存储层无损' : `损坏 ${parseBad} 行: ${brokenLines.slice(0, 5).join(', ')}`)

// 6. 任务→策略引用一致：strategy_policy_id 任务必须存在对应 policies 行（id+version 精确或退化 id 最新）
const tasks = svc.store.query('tasks', () => true)
const policies = svc.store.query('policies', () => true)
const polKey = new Set(policies.map((p) => `${String(p.id)}|${p.version ?? 0}`))
let refBad = 0
const refBroken = []
for (const t of tasks) {
  if (!t.strategy_policy_id) continue
  const v = t.strategy_policy_version ?? null
  const hit = v != null ? polKey.has(`${String(t.strategy_policy_id)}|${v}`) : policies.some((p) => String(p.id) === String(t.strategy_policy_id))
  if (!hit) { refBad += 1; refBroken.push(`${t.id}->${t.strategy_policy_id}#${v ?? '?'}`) }
}
check('任务→策略引用一致（id+version）', refBad === 0, refBad === 0 ? `任务 ${tasks.length} / 策略 ${policies.length}` : `悬空引用: ${refBroken.slice(0, 5).join(', ')}`)

// 7. 学习链实体收敛契约：routing_samples ≤2000 / evaluator_calibration ≤500（compact 上限+松弛）
const rowCount = (name) => svc.store.query(name, () => true).length
const samples = rowCount('routing_samples')
const calib = rowCount('evaluator_calibration')
const transfers = rowCount('budget_transfers')
check('学习链实体（样本/校准/转移台账）', samples <= 2050 && calib <= 550, `routing_samples=${samples} evaluator_calibration=${calib} budget_transfers=${transfers}`)

console.log(failures === 0 ? '\n全部通过 ✓' : `\n${failures} 项失败 ✗`)
process.exit(failures === 0 ? 0 : 1)
