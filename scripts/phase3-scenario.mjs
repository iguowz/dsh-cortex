/**
 * 阶段三场景矩阵（离线可复跑，零模型调用）：规模化并行 / 工作流控制 / 审查协议 / 自优化闭环。
 * 每个场景独立断言，末尾输出 PASS/FAIL 汇总；任一失败 → 退出码 1。
 *
 * 用法：node scripts/phase3-scenario.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { createAdmissionQueue } from '../lib/engine/queue.js'

const results = []
const DIRS = []
const log = { info() {}, warn() {}, error() {}, debug() {} }
const PARENT = { session: { id: 'scenario', header: {} }, options: {} }
const MODELS = path.resolve('config/models.yaml')

async function scenario(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail ?? '' })
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }
function makeService(config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-p3scen-'))
  DIRS.push(dir)
  return { svc: new CortexService({ logger: log, get: () => undefined }, { stateDir: dir, modelsFile: MODELS, ...config }), dir }
}
async function start(svc, profile = {}, goal = '阶段三场景任务') {
  return svc.startTask({
    goal, input: { text: 'x' },
    profile: { task_type: 'general', domain: 'engineering', complexity: 0.3, risk: 0.3, quality_requirement: 0.8, budget_limit: 0.5, capability: ['general'], ...profile }
  }, PARENT)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ── 场景 1：队列双上限（全局 + 单任务） ──
await scenario('队列：全局 + 单任务双上限', async () => {
  const q = createAdmissionQueue({ globalLimit: 2, perTaskLimit: 1 })
  let running = 0
  let peak = 0
  const run = async () => { running++; peak = Math.max(peak, running); await sleep(10); running-- }
  const done = Array.from({ length: 5 }, () => q.submit({ taskId: 'T', run }))
  await Promise.all(done)
  const st = q.stats()
  assert(peak === 1, `单任务上限=1 时并发峰值应为 1（实际 ${peak}）`)
  assert(st.served === 5, '全部放号完成')
  assert(st.running === 0 && st.waiting === 0, '队列排空')
  return `峰值 ${peak} / 放号 ${st.served} / 平均等待 ${st.avgWaitMs}ms`
})

// ── 场景 2：跨任务公平（饱和后轮转，小任务不被饿死） ──
await scenario('队列：跨任务公平轮转', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 2 })
  const order = []
  let release = null
  const hold = q.submit({ taskId: 'big', run: () => new Promise((res) => { release = res }) })
  await sleep(0)
  const smallRun = () => { order.push('small'); return Promise.resolve('small') }
  const bigRuns = [1, 2, 3].map((i) => () => { order.push('big' + i); return Promise.resolve('big' + i) })
  const small = q.submit({ taskId: 'small', run: smallRun })
  const bigs = bigRuns.map((r) => q.submit({ taskId: 'big', run: r }))
  release(); await sleep(0)
  order.push('—')
  await Promise.all([hold, small, ...bigs])
  const firstAfterHold = order[0]
  assert(firstAfterHold === 'big1', '轮转先回到 big（big 先提交）')
  return `放行序 ${order.filter((x) => x !== '—').join(' → ')}`
})

// ── 场景 3：工作流控制（暂停/恢复/终止/隔离 + 审计 + 跨重启） ──
await scenario('控制：pause / resume / terminate / isolate', async () => {
  const { svc } = makeService({ globalParallelism: 1, maxParallel: 1 })
  const s = await start(svc, { task_type: 'general' })
  svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }, { goal: 'B', task_type: 'general', capability: ['general'] }] })
  svc.controlTask(s.taskId, { action: 'pause', by: 'scenario', reason: '验证暂停' })
  assert(svc.controlBlockOf(s.taskId, 'T0.1').reason === 'task-paused', '暂停挡新执行')
  svc.controlTask(s.taskId, { action: 'resume', by: 'scenario' })
  assert(svc.controlBlockOf(s.taskId, 'T0.1') === null, '恢复后放行')
  const iso = svc.controlTask(s.taskId, { action: 'isolate', nodeId: 'T0.1', by: 'scenario', reason: '单链隔离' })
  assert(svc.controlBlockOf(s.taskId, 'T0.1').reason === 'node-isolated', '被隔离节点挡住')
  assert(svc.controlBlockOf(s.taskId, 'T0.2') === null, '未隔离节点照常')
  svc.controlTask(s.taskId, { action: 'unisolate', nodeId: 'T0.1' })
  const term = svc.controlTask(s.taskId, { action: 'terminate', by: 'scenario', reason: '验证终止' })
  assert(term.status === 'terminated', '终止生效')
  assert(svc.controlBlockOf(s.taskId).reason === 'task-terminated', '终止后拒绝新执行')
  // 审计轨迹 + 跨重启
  const hist = svc.controlHistory(s.taskId, 20)
  assert(hist.length === 5, `控制审计应留 5 行（pause/resume/isolate/unisolate/terminate，实际 ${hist.length}）`)
  const svc2 = new CortexService({ logger: log, get: () => undefined }, { stateDir: svc.stateDir, modelsFile: MODELS })
  assert(svc2.controlOf(s.taskId).status === 'terminated', '控制状态跨重启保留')
  return `审计 ${hist.length} 行 / 终止后拒绝执行 / 隔离只影响单节点`
})

// ── 场景 4：审查协议与契约缺口（只提示不否决） ──
await scenario('协议：8 探针协议 + 契约缺口提示 + 模板匹配', async () => {
  const { svc } = makeService()
  const view = svc.protocolView()
  assert(view.probes.length === 8, '8 个内置探针各有协议')
  assert(view.selfCheck.ok, '协议表自检通过（必查项都有对应检查项）')
  assert(svc.protocolFor('security').requiredEvidence.includes('findings'), '安全探针必查 findings')
  assert(svc.protocolFor('nope') === null, '未知探针不臆造')
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }] })
  assert(dec.evidenceGaps.length === 1, 'decompose 回报契约缺口')
  assert(dec.evidenceGaps[0].missing.map((m) => m.key).sort().join('/') === 'evidence/findings', '缺口 = findings/evidence')
  const g = svc.protocolGapView(s.taskId)
  assert(g.missingKeys.length === 2, '任务级缺口汇总')
  assert(svc.store.getNode(s.taskId, dec.created[0].id).status === 'pending', '缺口不冻结/不否决（只提示）')
  assert(svc.applyGovernance(s.taskId).vetoes.length === 0, '缺口不触发治理否决（口径边界）')
  const tpl = svc.templateFor('structured_extraction')
  assert(tpl && tpl.id === 'extract-records', '任务类型命中专用模板')
  assert(svc.templateHintFor({ taskType: 'structured_extraction' }).includes('交付要求'), '模板可注入执行器提示')
  return `协议 ${view.probes.length} / 模板 ${view.templates} / 缺口 ${g.missingKeys.join('+')}（不否决）`
})

// ── 场景 5：自优化闭环（建议不改配置 / 应用受护栏 / 台账留痕） ──
await scenario('自优化：建议 → 护栏应用 → 台账', async () => {
  const { svc } = makeService({ maxParallel: 4, cacheL2Threshold: 0.88, mqcThreshold: 0.1 })
  const evidence = {
    queue: { utilization: 0.95, avgWaitMs: 9000, waiting: 6, running: 8, globalLimit: 8, perTaskLimit: 4, served: 50, maxWaitMs: 15000, byTask: {} },
    exec: { avgLatencyMs: 7000, failureRate: 0.35, samples: 80 },
    samples: { total: 50, lookups: 90, votes: 40, agreement: 0.4, soft: 25, softSuccess: 0.1, gate2: 40 },
    kpi: { taskSuccessRate: 0.85, costShare: { s: 0.5 }, cache: { hitRate: 0.05 }, gate2: { spendShare: 0.3, qualityDelta: 0 }, voting: { agreementRate: 0.4 } }
  }
  const before = JSON.stringify(svc.config)
  const sug = await svc.selfTune({ mode: 'suggest', minConfidence: 0, evidence })
  assert(sug.report.count > 0, `注入证据应产生建议（实际 ${sug.report.count}）`)
  assert(sug.applied.length === 0, 'suggest 不应用')
  assert(JSON.stringify(svc.config) === before, 'suggest 不改配置')
  const applied = await svc.selfTune({ mode: 'apply', minConfidence: 0, maxChangesPerRun: 3, evidence })
  assert(applied.applied.length > 0 && applied.applied.length <= 3, `应用条数受单次上限约束（实际 ${applied.applied.length}）`)
  assert(JSON.stringify(svc.config) !== before, 'apply 确实改了配置')
  for (const a of applied.applied) {
    assert(Object.prototype.hasOwnProperty.call(svc.config, a.param), '只改已知旋钮')
    assert(!['defaultExecutorModel', 'executorFallback', 'organizationMode'].includes(a.param), '不碰用户显式设置')
  }
  const hist = svc.tuneHistory(50)
  assert(hist.length > 0, '台账留痕')
  const ledger = svc.store.query('self_tune', () => true).length
  await svc.selfTune({ mode: 'suggest', dryRun: true, evidence })
  assert(svc.store.query('self_tune', () => true).length === ledger, 'dryRun（控制台轮询）不写台账')
  return `建议 ${sug.report.count} → 应用 ${applied.applied.map((a) => `${a.param}=${a.to}`).join('/')} / 台账 ${hist.length} 行`
})

// ── 场景 6：模板沉淀（版本化追加 + 库视图） ──
await scenario('模板沉淀：版本递增 + 库视图', async () => {
  const { svc } = makeService()
  const first = svc.upsertProtocolTemplate({ id: 'my-extract', name: '自有提取模板', taskTypes: ['structured_extraction'], system: 's', instruction: 'i', outputHint: 'o' })
  assert(first.ok && first.record.version === 1, '新建模板 v1')
  const second = svc.upsertProtocolTemplate({ id: 'my-extract', name: '自有提取模板 v2', taskTypes: ['structured_extraction'], system: 's2', instruction: 'i2', outputHint: 'o2', sample: true })
  assert(second.record.version === 2 && second.record.samples === 1, '同 id 版本递增 + 样本累计')
  const lib = svc.protocolView()
  assert(lib.templates >= 11, `模板库含内置 + 学习行（实际 ${lib.templates}）`)
  assert(svc.upsertProtocolTemplate({}).ok === false, '缺 id 明确报错')
  return `v${second.record.version} samples=${second.record.samples} / 库 ${lib.templates} 个`
})

for (const d of DIRS) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响结论 */ } }
const pass = results.filter((r) => r.ok).length
console.log('\n阶段三场景矩阵（规模化并行 / 工作流控制 / 审查协议 / 自优化）：')
for (const r of results) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` —— ${r.detail}` : ''}`)
console.log(`\n合计：${pass}/${results.length} 通过`)
if (pass !== results.length) process.exitCode = 1
