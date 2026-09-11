/**
 * 阶段三服务级单测（规模化并行 / 工作流控制 / 审查协议 / 自优化闭环）：
 * 准入队列双上限与公平轮转、pause/resume/terminate/isolate 语义与持久化、协议缺口（只提示不否决）、
 * 模板注入、自优化建议/应用护栏与台账。纯 Node（Mock Context，零真实模型调用）。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'

const TMP_DIRS = []
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
after(() => { for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响结论 */ } } })
process.on('exit', () => { for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 退出兜底 */ } } })

const makeContext = () => ({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined })
const PARENT = { session: { id: 's1', header: {} }, options: {} }
function makeService(config = {}) {
  const dir = mkTmpDir('cortex-p3-')
  return { svc: new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml'), ...config }), dir }
}
async function start(svc, profile = {}, extra = {}) {
  return svc.startTask({
    goal: extra.goal ?? '阶段三任务',
    input: extra.input ?? { text: 'x' },
    profile: { task_type: 'general', domain: 'engineering', complexity: 0.3, risk: 0.3, quality_requirement: 0.8, budget_limit: 0.5, capability: ['general'], ...profile }
  }, PARENT)
}

test('阶段三：全局准入队列——双上限（全局 + 单任务）、快照字段、运行时调整', async () => {
  const { svc } = makeService({ globalParallelism: 2, maxParallel: 1 })
  const q = svc.queueStats()
  assert.equal(q.globalLimit, 2, '全局上限来自配置')
  assert.equal(q.perTaskLimit, 1, '单任务上限来自 maxParallel')
  assert.equal(q.running, 0)
  assert.equal(q.utilization, 0)
  // 直接驱动队列：三个并发项 → 全局 2 放行、1 等待（run 自行在 20ms 后完成，便于观测中间态）
  const done = [1, 2, 3].map((i) => svc._queue.submit({
    taskId: `t${i}`, nodeId: `n${i}`,
    run: () => new Promise((res) => setTimeout(() => res(i), 20))
  }))
  await new Promise((r) => setImmediate(r))
  const mid = svc.queueStats()
  assert.equal(mid.running, 2, '全局上限生效（第 3 项排队）')
  assert.equal(mid.waiting, 1)
  assert.equal(mid.utilization, 1)
  assert.equal(Object.keys(mid.byTask).length, 3, '按任务分布可见')
  assert.deepEqual(await Promise.all(done), [1, 2, 3], '结果按提交序归位')
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(svc.queueStats().running, 0)
  assert.equal(svc.queueStats().waiting, 0)
  assert.equal(svc.queueStats().served, 3)
  // 运行时收紧
  assert.deepEqual(svc._queue.setLimits({ globalLimit: 5 }).globalLimit, 5)
  assert.equal(svc.queueStats().globalLimit, 5)
})

test('阶段三：工作流控制——pause 挡新执行（在飞不打断）、resume 恢复、状态持久化与审计', async () => {
  const { svc } = makeService()
  const started = await start(svc)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  assert.equal(svc.controlOf(started.taskId).status, 'running', '默认运行中')
  const paused = svc.controlTask(started.taskId, { action: 'pause', by: 'test', reason: '人工暂停' })
  assert.equal(paused.ok, true)
  assert.equal(svc.controlOf(started.taskId).status, 'paused')
  assert.equal(svc._queue.isPaused(started.taskId), true, '队列同步暂停（挡新名额）')
  const blocked = svc.controlBlockOf(started.taskId, 'T0.1')
  assert.equal(blocked.status, 'skipped')
  assert.match(blocked.detail, /已暂停/)
  // 暂停时执行 → 跳过（不写 attempt；节点保持 pending —— "没跑"不是"失败"）
  const r = await svc.executeOneNode(svc.store.get('tasks', started.taskId), svc.store.getNode(started.taskId, 'T0.1'), { nodeId: 'T0.1', chosen: null }, [], {}, null, PARENT, 1, 'balanced', false)
  assert.equal(r.status, 'skipped')
  assert.equal(svc.store.getNode(started.taskId, 'T0.1').status, 'pending', '跳过不改节点状态')
  assert.equal(svc.store.query('attempts', (a) => a.taskId === started.taskId).length, 0, '跳过不写 attempt')
  // resume → 恢复执行
  assert.equal(svc.controlTask(started.taskId, { action: 'resume', by: 'test' }).status, 'running')
  assert.equal(svc._queue.isPaused(started.taskId), false)
  assert.equal(svc.controlBlockOf(started.taskId, 'T0.1'), null, '恢复后放行')
  // 审计：控制状态写入 task_control.jsonl（谁/何时/为什么；唯一行 id + taskId 归属 → 轨迹完整）
  const rows = svc.controlHistory(started.taskId, 20)
  assert.equal(rows.length, 2, 'pause + resume 各留一行（实际 ' + rows.length + '）')
  assert.equal(rows[0].by, 'test')
  assert.equal(rows[1].reason, '人工暂停')
  // 跨重启恢复控制状态
  const svc2 = new CortexService(makeContext(), { stateDir: svc.stateDir, modelsFile: path.resolve('config/models.yaml') })
  assert.equal(svc2.controlOf(started.taskId).status, 'running', '重启后读取最后一行状态')
  svc.controlTask(started.taskId, { action: 'pause', by: 'test' })
  const svc3 = new CortexService(makeContext(), { stateDir: svc.stateDir, modelsFile: path.resolve('config/models.yaml') })
  assert.equal(svc3.controlOf(started.taskId).status, 'paused', '暂停状态跨重启保留')
})

test('阶段三：工作流控制——terminate 取消在飞 + 摘排队项；isolate 只隔离单节点调用链', async () => {
  const { svc } = makeService({ globalParallelism: 1, maxParallel: 1 })
  const started = await start(svc)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }, { goal: 'B', task_type: 'general', capability: ['general'] }] })
  // 在飞 1 个 + 排队 2 个（全局额度 1）——在飞项由测试显式放行，排队项应被 terminate 摘除
  let release = null
  const inFlight = svc._queue.submit({ taskId: started.taskId, nodeId: 'T0.1', run: () => new Promise((res) => { release = res }) })
  const queued = [
    svc._queue.submit({ taskId: started.taskId, nodeId: 'T0.2', run: () => 'q2' }),
    svc._queue.submit({ taskId: started.taskId, nodeId: 'T0.3', run: () => 'q3' })
  ]
  await new Promise((r) => setImmediate(r))
  assert.equal(svc.queueStats().waiting, 2)
  // terminate：取消排队 + abort 在飞
  const term = svc.controlTask(started.taskId, { action: 'terminate', by: 'test', reason: '跑飞了' })
  assert.equal(term.ok, true)
  assert.equal(term.cancelled, 2, '排队项被摘除')
  await assert.rejects(() => queued[0], /队列等待项已取消/)
  await assert.rejects(() => queued[1], /队列等待项已取消/)
  assert.equal(svc.controlOf(started.taskId).status, 'terminated')
  assert.equal(svc.controlBlockOf(started.taskId).reason, 'task-terminated')
  // 终止后继续执行 → 跳过（不启动新调用）
  const r = await svc.executeOneNode(svc.store.get('tasks', started.taskId), svc.store.getNode(started.taskId, 'T0.1'), { nodeId: 'T0.1' }, [], {}, null, PARENT, 1, 'balanced', false)
  assert.equal(r.status, 'skipped')
  assert.equal(r.reason, 'task-terminated')
  release()
  await inFlight
  // isolate：新建任务，只隔离一个节点（任务其余部分不受影响）
  const s2 = await start(svc)
  svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }, { goal: 'B', task_type: 'general', capability: ['general'] }] })
  const iso = svc.controlTask(s2.taskId, { action: 'isolate', nodeId: 'T0.1', by: 'test', reason: '单链隔离' })
  assert.equal(iso.ok, true)
  assert.deepEqual(iso.isolated, ['T0.1'])
  assert.equal(svc.controlBlockOf(s2.taskId, 'T0.1').reason, 'node-isolated', '被隔离节点挡住')
  assert.equal(svc.controlBlockOf(s2.taskId, 'T0.2'), null, '其它节点照常执行')
  assert.equal(svc.controlOf(s2.taskId).status, 'running', '任务状态不变（隔离 ≠ 暂停/终止）')
  const un = svc.controlTask(s2.taskId, { action: 'unisolate', nodeId: 'T0.1' })
  assert.deepEqual(un.isolated, [])
  assert.equal(svc.controlBlockOf(s2.taskId, 'T0.1'), null)
  // 参数校验：isolate 缺 node_id / 未知动作 / 任务不存在 → 明确报错（不静默成功）
  assert.equal(svc.controlTask(s2.taskId, { action: 'isolate' }).ok, false)
  assert.match(svc.controlTask(s2.taskId, { action: 'nope' }).error, /unknown control action/)
  assert.equal(svc.controlTask('task-nope', { action: 'pause' }).ok, false)
})

test('阶段三：审查协议——内置协议齐备、契约缺口只提示不否决、模板按特异性匹配', async () => {
  const { svc } = makeService()
  const view = svc.protocolView()
  assert.equal(view.probes.length, 8, '8 个内置探针各有审查协议')
  assert.equal(view.selfCheck.ok, true, '协议表自检通过（必查项都有对应检查）')
  assert.ok(svc.protocolFor('security').requiredEvidence.includes('findings'))
  assert.equal(svc.protocolFor('no-such-probe'), null, '未知探针不臆造协议')
  // 模板：确定性匹配 + 通用兜底 + 未命中不崩
  assert.equal(svc.templateFor('structured_extraction').id, 'extract-records')
  assert.ok(svc.templateFor('no_such_task_type'), '未知任务类型回落到通用模板（而非报错）')
  assert.match(svc.templateHintFor({ taskType: 'structured_extraction' }), /交付要求/)
  // 契约缺口：部门模式下安全节点未声明 findings/evidence → 缺口提示；**不否决**（无 governance 裁决）
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }] })
  assert.equal(dec.created[0].probe, 'security')
  const gaps = svc.protocolGapView(started.taskId)
  assert.deepEqual(gaps.missingKeys.sort(), ['evidence', 'findings'], '缺口 = 必查证据未在契约声明')
  assert.equal(gaps.gaps[0].nodeId, dec.created[0].id)
  assert.equal(dec.evidenceGaps.length, 1, 'decompose 返回缺口（A 可据此补 output_schema）')
  // 检查清单带 declared 标记（评审界面据此显示"该审什么、契约里有没有"）——补齐前 findings 应为未声明
  const itemsBefore = svc.checklistForNode(svc.store.getNode(started.taskId, 'T0.1'))
  assert.ok(itemsBefore.items.length > 0)
  assert.ok(itemsBefore.items.some((i) => i.evidenceKey === 'findings' && i.declared === false), '契约未声明 → declared=false')
  // 补齐契约（模拟 A 按缺口提示在拆解时声明 output_schema）→ 该节点缺口消失、检查项转为已声明
  const firstNode = dec.created[0].id
  svc.store.update('nodes', {
    ...svc.store.getNode(started.taskId, firstNode),
    output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' }, evidence: { type: 'string' } }, required: ['findings', 'evidence'] }
  })
  assert.equal(svc.protocolGaps(started.taskId).some((g) => g.nodeId === firstNode), false, '声明契约的节点不再有缺口')
  const itemsAfter = svc.checklistForNode(svc.store.getNode(started.taskId, 'T0.1'))
  assert.ok(itemsAfter.items.some((i) => i.evidenceKey === 'findings' && i.declared === true), '契约声明 → declared=true')
  // 缺口噪声抑制（实机核对发现）：非否决探针若用完全不同的契约词汇（clauses/conclusion），不得报"缺 plan/summary"
  const s2 = await start(svc, { task_type: 'compliance_check', domain: 'compliance' })
  const d2 = svc.decompose({
    task_id: s2.taskId, parent_id: 'T0',
    children: [
      { goal: '抽取条款', task_type: 'structured_extraction', capability: ['structured_extraction'], output_schema: { type: 'object', additionalProperties: false, properties: { clauses: { type: 'array' } }, required: ['clauses'] } },
      { goal: '合规检查（只声明一半）', task_type: 'compliance_check', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { compliance: { type: 'string' } }, required: ['compliance'] } }
    ]
  })
  const gaps2 = svc.protocolGaps(s2.taskId)
  assert.equal(gaps2.some((g) => g.nodeId === d2.created[0].id), false, '非否决探针 + 契约词汇不符 → 不报缺口（避免噪声）')
  const comp = gaps2.find((g) => g.nodeId === d2.created[1].id)
  assert.ok(comp && comp.vetoHolder === true, '可否决探针始终提示（硬门槛）')
  assert.deepEqual(comp.missing.map((m) => m.key), ['audit'], '只报真正缺的那一项（compliance 已声明）')
  // 运行期覆盖：整行权威（只改质量下限不清空必查项）/ 非法探针报错
  const up = svc.upsertProtocol('security', { minQuality: 0.95, by: 'test' })
  assert.equal(up.ok, true)
  assert.equal(svc.protocolFor('security').minQuality, 0.95)
  assert.deepEqual(svc.protocolFor('security').requiredEvidence, ['findings', 'evidence'], '覆盖未给必查项 → 沿用内置（不清空门禁）')
  assert.equal(svc.upsertProtocol('nope', {}).ok, false)
  // 模板沉淀**优先于内置**（同特异性时新沉淀 id 无法靠版本压过内置 → 必须显式优先，否则"沉淀了却不生效"）
  assert.equal(svc.templateFor('structured_extraction').source, 'builtin', '未沉淀时用内置')
  const tpl = svc.upsertProtocolTemplate({ id: 'tpl-x', name: '表格抽取', taskTypes: ['structured_extraction'], instruction: '只抽取表格行', sample: true, by: 'test' })
  assert.equal(tpl.ok, true)
  const learned = svc.templateFor('structured_extraction')
  assert.equal(learned.id, 'tpl-x')
  assert.equal(learned.source, 'learned', '沉淀模板优先于内置默认')
  assert.match(svc.templateHintFor({ taskType: 'structured_extraction' }), /表格抽取/)
  assert.equal(svc.templateFor('summarization').source, 'builtin', '未被沉淀覆盖的任务类型仍用内置')
  assert.equal(svc.upsertProtocolTemplate({}).ok, false, '缺 id 明确报错')
})

test('阶段三：控制审计维护——purge 清理行并留痕，状态按剩余行重建（清成"有痕"而非"无痕"）', async () => {
  const { svc } = makeService()
  const s1 = await start(svc)
  const s2 = await start(svc)
  svc.controlTask(s1.taskId, { action: 'pause', by: 'test', reason: '验证A' })
  svc.controlTask(s2.taskId, { action: 'terminate', by: 'test', reason: '验证B' })
  assert.equal(svc.controlOf(s1.taskId).status, 'paused')
  assert.equal(svc.controlOf(s2.taskId).status, 'terminated')
  assert.equal(svc.controlHistory(s1.taskId).length, 1)
  // 按任务清理：只清该任务，其它任务不受影响
  const one = svc.purgeControlRows({ taskId: s1.taskId, by: 'test', reason: '清验证痕迹' })
  assert.equal(one.removed, 1)
  assert.equal(svc.controlOf(s1.taskId).status, 'running', '清理后状态按剩余行重建（暂停解除）')
  assert.equal(svc.controlOf(s2.taskId).status, 'terminated', '其它任务不受影响')
  assert.equal(svc.controlHistory(s1.taskId).length, 0)
  // 维护动作本身留痕（purge 行）+ 清理后仍可正常控制
  const rows = svc.store.query('task_control', () => true)
  assert.equal(rows.filter((r) => r.kind === 'purge').length, 1, '清理动作补记一行 purge')
  assert.match(rows.find((r) => r.kind === 'purge').detail, /清理控制审计 1 行/)
  svc.controlTask(s1.taskId, { action: 'pause', by: 'test' })
  assert.equal(svc.controlOf(s1.taskId).status, 'paused', '清理后仍可正常控制')
  // 全量清理
  const all = svc.purgeControlRows({ by: 'test' })
  assert.equal(svc.controlOf(s1.taskId).status, 'running')
  assert.equal(svc.controlOf(s2.taskId).status, 'running')
  assert.equal(all.remaining, 0)
})

test('阶段三：自优化闭环——建议不落配置、应用受置信阈值与单次上限护栏、台账留痕', async () => {
  const { svc } = makeService({ maxParallel: 4, cacheL2Threshold: 0.88 })
  // 无证据 → 无建议（不臆造）
  const empty = await svc.selfTune({ mode: 'suggest', dryRun: true })
  assert.equal(empty.mode, 'suggest')
  assert.equal(empty.report.count, 0, '证据不足时不产生建议')
  // 构造证据（诊断注入：队列高利用+长等待、执行失败率高）→ 触发调参建议；suggest 只报不改
  const evidence = {
    queue: { utilization: 0.95, avgWaitMs: 8000, waiting: 5, running: 8, globalLimit: 8, perTaskLimit: 4, served: 40, maxWaitMs: 12000, byTask: {} },
    exec: { avgLatencyMs: 6000, failureRate: 0.3, samples: 60 },
    samples: { total: 40, lookups: 80, votes: 30, agreement: 0.4, soft: 20, softSuccess: 0.1, gate2: 30 },
    kpi: { taskSuccessRate: 0.85, costShare: { s: 0.5 }, cache: { hitRate: 0.05 }, gate2: { spendShare: 0.3, qualityDelta: 0 } }
  }
  const tuned = await svc.selfTune({ mode: 'suggest', minConfidence: 0, evidence })
  const before = { ...svc.config }
  assert.ok(tuned.report.count > 0, '注入证据后应产生调参建议（实际 ' + tuned.report.count + '）')
  assert.equal(tuned.applied.length, 0, 'suggest 模式不应用任何建议')
  assert.deepEqual({ ...svc.config }, before, 'suggest 模式不改任何配置')
  // apply：仅高置信 + 最多 3 项；且只改旋钮（不动用户显式设置：偏好/兜底/组织模式）
  const applied = await svc.selfTune({ mode: 'apply', minConfidence: 0, maxChangesPerRun: 3, evidence })
  assert.equal(applied.mode, 'apply')
  assert.ok(applied.applied.length <= 3, '单次最多 3 项')
  for (const a of applied.applied) {
    assert.ok(Object.prototype.hasOwnProperty.call(svc.config, a.param), `应用项必须是配置旋钮: ${a.param}`)
    assert.notEqual(a.param, 'defaultExecutorModel', '不得改用户显式设置（兜底模型）')
    assert.notEqual(a.param, 'executorFallback')
  }
  // 台账：suggest 与 apply 均留痕（可回看"当时为何没改"）
  const history = svc.tuneHistory(50)
  assert.ok(history.length > 0, '自优化台账应有记录')
  assert.ok(history.every((r) => r.at && r.param != null && r.evidence !== undefined), '台账行含时间/参数/证据快照')
  // dryRun 不写台账（控制台轮询不污染台账）
  const ledgerBefore = svc.store.query('self_tune', () => true).length
  await svc.selfTune({ mode: 'suggest', dryRun: true })
  assert.equal(svc.store.query('self_tune', () => true).length, ledgerBefore, 'dryRun 不写台账')
})
