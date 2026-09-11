/**
 * **Mock 完整流程场景矩阵**（离线、零模型调用）：把"按预期成功 / 按预期失败 / 恢复闭环 /
 * 部门治理闭环 / 需要人时是否唤起对话 / 部门模式与标准模式结构一致"逐条跑出来并打印结论表。
 *
 * 与 test/mock-flow.test.js 共用同一 Mock 宿主（scripts/mock-host.mjs）——测试是门槛，本脚本是证据：
 * 每条场景输出"期望 vs 实际 + 关键事实"，任一不符 → 退出码 1。
 *
 * 用法：node scripts/mock-flow-scenario.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { makeMockHost } from './mock-host.mjs'

const results = []
const DIRS = []
const log = { info() {}, warn() {}, error() {}, debug() {} }
const PARENT = { session: { id: 'sess-scenario', header: {} }, options: {} }
const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
const SUMMARY = { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] }

function newService(host, config = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-mockscen-'))
  DIRS.push(dir)
  return new CortexService(host.ctx, { stateDir: dir, modelsFile: null, interactionDebounceMs: 0, ...config })
}
async function start(svc, goal, profile = {}) {
  return svc.startTask({ goal, input: { text: '输入文本 x' }, profile: { task_type: 'general', domain: 'engineering', complexity: 0.5, risk: 0.3, quality_requirement: 0.9, budget_limit: 1, capability: ['general'], ...profile } }, PARENT)
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }
async function scenario(name, expect, fn) {
  try {
    const detail = await fn()
    results.push({ name, expect, ok: true, detail: detail ?? '' })
  } catch (error) {
    results.push({ name, expect, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}
const nodeOf = (svc, taskId, id) => svc.store.getNode(taskId, id)
const attemptsOf = (svc, taskId, id) => svc.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === id)

// ── 1：成功路径（两叶子全部 complete → 验收 → 任务 succeeded） ──
await scenario('成功路径：契约产出 → 全部完成 → 验收成功', '成功', async () => {
  const host = makeMockHost()
  const svc = newService(host)
  const s = await start(svc, '正常任务')
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [
    { goal: '抽取事实', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS },
    { goal: '写摘要', task_type: 'summary_generation', capability: ['summarization'], output_schema: SUMMARY }
  ] })
  const ids = d.created.map((n) => n.id)
  const out = await svc.execute({ task_id: s.taskId, node_ids: ids }, PARENT)
  assert(out.results.every((r) => r.status === 'complete'), `期望全部完成，实际 ${out.results.map((r) => r.status).join('/')}`)
  assert(host.calls.llm.length === 2, `期望每个叶子一次模型调用，实际 ${host.calls.llm.length}`)
  assert(out.results.every((r) => r.cost > 0), '成本未记账')
  await svc.review({ task_id: s.taskId, decisions: ids.map((id) => ({ node_id: id, status: 'complete', next_action: 'accept', confidence: 0.95 })) })
  assert(svc.store.get('tasks', s.taskId).status === 'succeeded', '任务未成功')
  return `2 叶子完成｜模型调用 ${host.calls.llm.length}｜成本 $${out.results.reduce((a, r) => a + r.cost, 0).toFixed(6)}｜零人工介入`
})

// ── 2：失败路径（非法 JSON → 失败留痕；不改判成功） ──
await scenario('失败路径：非法产出 → 节点失败（带诊断）', '失败', async () => {
  const host = makeMockHost({ inject: { '坏产出': { mode: 'invalid-json' } } })
  const svc = newService(host)
  const s = await start(svc, '坏产出任务')
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '坏产出节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const n = d.created[0].id
  const out = await svc.execute({ task_id: s.taskId, node_ids: [n] }, PARENT)
  assert(out.results[0].status === 'failed', '非法产出被当成成功')
  const att = attemptsOf(svc, s.taskId, n)
  assert(att[0].status === 'failed' && att[0].failureType, '失败未留痕')
  assert(host.calls.llm.length === 2, `期望 2 次调用（首次+提醒重试），实际 ${host.calls.llm.length}`)
  return `失败判定正确｜分类 ${att[0].failureType}｜模型调用 ${host.calls.llm.length}（含一次提醒重试）`
})

// ── 3：键名错 → 修正重试救回 ──
await scenario('修正路径：键名不符 → 一次修正重试后成功', '成功', async () => {
  const host = makeMockHost({ inject: { '键名易错': { mode: 'wrong-keys', times: 1 } } })
  const svc = newService(host)
  const s = await start(svc, '键名易错任务')
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '键名易错节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const n = d.created[0].id
  const out = await svc.execute({ task_id: s.taskId, node_ids: [n] }, PARENT)
  assert(out.results[0].status === 'complete', '修正重试未救回')
  assert(nodeOf(svc, s.taskId, n).resultValue.findings.length > 0, '修正后产出未落库')
  return `首次键名错 → 修正重试成功｜调用 ${host.calls.llm.length} 次`
})

// ── 4：恢复闭环（瞬时失败 → 重试成功） ──
await scenario('恢复闭环：瞬时失败 → 同模型重试成功', '恢复成功', async () => {
  const host = makeMockHost({ inject: { '抖动节点': { mode: 'transient', times: 2 } } })
  const svc = newService(host)
  const s = await start(svc, '抖动任务')
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '抖动节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const n = d.created[0].id
  const first = await svc.execute({ task_id: s.taskId, node_ids: [n] }, PARENT)
  assert(first.results[0].status === 'failed', '首次应失败')
  assert(nodeOf(svc, s.taskId, n).failureType === 'TRANSIENT', `期望瞬时分类，实际 ${nodeOf(svc, s.taskId, n).failureType}`)
  const rec = await svc.recover({ task_id: s.taskId, node_id: n }, PARENT)
  assert(rec.action === 'retry', `期望同模型重试，实际 ${rec.action}`)
  assert(rec.succeeded === true && nodeOf(svc, s.taskId, n).status === 'complete', '恢复未成功')
  assert(attemptsOf(svc, s.taskId, n).some((a) => a.upgrade === true), '恢复重跑未标 upgrade')
  return `失败→重试→完成｜分类 transient｜attempts ${attemptsOf(svc, s.taskId, n).length}｜失败模式学习 ${svc.store.query('failure_patterns', () => true).length} 条`
})

// ── 5：部门治理闭环（证据缺失 → 否决冻结 → 唤起对话 → 解除 → 重跑成功） ──
await scenario('部门治理：否决冻结 + 唤起对话 + 解除重跑成功', '冻结→人工介入→恢复', async () => {
  const host = makeMockHost({ inject: { '安全检查': { mode: 'drop-evidence', times: 3 } } })
  const svc = newService(host, { organizationMode: 'department' })
  const injected = []
  svc.setEventInjector(async (sessionId, text, meta) => { injected.push({ sessionId, text, meta }); return { ok: true } })
  const SEC = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } } }
  const s = await start(svc, '安全检查流程', { task_type: 'security_review', domain: 'security', risk: 0.4 })
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [
    { goal: '安全检查（先缺证据）', task_type: 'security_review', capability: ['evaluation'], output_schema: SEC },
    { goal: '汇总下游', task_type: 'knowledge_base', capability: ['synthesis'], depends_on: ['T0.1'], output_schema: SUMMARY }
  ] })
  const [sec, down] = d.created.map((n) => n.id)
  const out = await svc.execute({ task_id: s.taskId, node_ids: [sec] }, null) // 无 parent = 无人值守（看门狗/后台链）
  assert(out.governance.vetoes.length === 1, '未按必查证据否决')
  assert(nodeOf(svc, s.taskId, sec).status === 'blocked_by_veto' && nodeOf(svc, s.taskId, down).status === 'blocked_by_veto', '冻结未传播')
  assert(injected.length === 1, `需人工时未唤起对话（注入 ${injected.length} 次）`)
  assert(injected[0].meta.label === 'Cortex' && injected[0].text.includes('ask_user_question'), '注入未要求主模型提问')
  const itx = svc.interactionsApi('list', { task_id: s.taskId })
  assert(itx.open === 1 && itx.interactions[0].kind === 'veto-confirm', '未登记"否决待确认"')
  svc.probeApi('lift', { task_id: s.taskId, node_id: sec, reason: '补齐发现项' })
  svc.interactionsApi('resolve', { id: itx.interactions[0].id, by: 'human', answer: 'lift' })
  const again = await svc.execute({ task_id: s.taskId, node_ids: [sec] }, PARENT)
  assert(again.governance.vetoes.length === 0, '补齐证据后仍被否决')
  const downOut = await svc.execute({ task_id: s.taskId, node_ids: [down] }, PARENT)
  assert(downOut.results[0].status === 'complete', '下游未恢复')
  await svc.review({ task_id: s.taskId, decisions: [{ node_id: sec, status: 'complete', next_action: 'accept', confidence: 0.95 }, { node_id: down, status: 'complete', next_action: 'accept', confidence: 0.95 }] })
  assert(svc.store.get('tasks', s.taskId).status === 'succeeded', '闭环后任务未成功')
  assert(svc.ledgerVerify().ok, '治理账本链损坏')
  return `否决→冻结 2 节点→唤起会话 1 次→解除→重跑成功｜账本 ${svc.ledgerRows().length} 行链校验通过`
})

// ── 6：主模型在环时不重复唤起（避免"自己问自己"） ──
await scenario('在环抑制：A 在环时只回执、不重复唤起对话', '零注入', async () => {
  const host = makeMockHost()
  const svc = newService(host)
  const injected = []
  svc.setEventInjector(async (t) => { injected.push(t); return { ok: true } })
  const s = await start(svc, '在环任务')
  svc.requireInteraction('human-review', { taskId: s.taskId, nodeId: 'T0.1' }, { parent: PARENT })
  await svc.flushInteractions()
  assert(injected.length === 0, `A 在环仍注入了 ${injected.length} 次`)
  const row = svc.interactionsApi('list', { task_id: s.taskId }).interactions[0]
  assert(row.notified.via === 'tool-result', `投递方式应为 tool-result，实际 ${row.notified.via}`)
  return `登记 1 条待答问题｜注入 0 次｜投递方式 ${row.notified.via}（随工具结果回执）`
})

// ── 7：部门模式与标准模式结构一致（每叶子各自派生，不合并给单个 agent） ──
await scenario('部门×标准结构一致：逐叶子派生子 Agent（不合并）', '结构一致', async () => {
  const run = async (organizationMode) => {
    const host = makeMockHost()
    const svc = newService(host, { organizationMode })
    const s = await start(svc, '同构验证', { task_type: 'code_change', domain: 'engineering' })
    const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [
      { goal: '子任务甲', task_type: 'code_change', capability: ['rewrite'], output_schema: FINDINGS },
      { goal: '子任务乙', task_type: 'code_change', capability: ['rewrite'], output_schema: FINDINGS },
      { goal: '子任务丙', task_type: 'evaluation', capability: ['evaluation'], output_schema: FINDINGS }
    ] })
    const tree = await svc.executeTree(s.taskId, PARENT, { max_parallel: 2 })
    const executorPrompts = [...host.calls.llm.map((c) => c.prompt), ...host.calls.spawn.map((c) => c.prompt)]
      .filter((p) => p.includes('You are a focused task executor running ONE subtask'))
    return {
      children: dec.created.map((n) => `${n.id}:${n.goal}:${n.taskType}:${n.type}:${n.depth}`),
      nodes: svc.store.taskNodes(s.taskId).map((n) => `${n.id}:${n.type}:${n.status}`),
      goals: [...new Set(executorPrompts.map((p) => /Subtask goal: ([^\n]+)/.exec(p)?.[1]))].sort(),
      calls: executorPrompts.length,
      spawns: host.calls.spawn.length,
      results: tree.results.map((r) => `${r.nodeId}:${r.status}`).sort(),
      ledger: svc.ledgerRows().length,
      probes: svc.store.taskNodes(s.taskId).filter((n) => typeof n.probe === 'string').length,
      nodesAll: svc.store.taskNodes(s.taskId).length
    }
  }
  const std = await run('standard')
  const dept = await run('department')
  const same = (a, b, label) => assert(JSON.stringify(a) === JSON.stringify(b), `${label} 不一致：\n  标准 ${JSON.stringify(a)}\n  部门 ${JSON.stringify(b)}`)
  same(std.children, dept.children, '拆解结果')
  same(std.nodes, dept.nodes, '节点树')
  same(std.goals, dept.goals, '叶子执行集合')
  same(std.results, dept.results, '执行结果')
  assert(std.calls === dept.calls, `执行器调用次数不一致（标准 ${std.calls} / 部门 ${dept.calls}）`)
  assert(std.spawns === dept.spawns, '子智能体派生次数不一致')
  assert(std.goals.length === 3 && std.calls === 5, `叶子未各自执行（叶子 ${std.goals.length} / 调用 ${std.calls}）`)
  assert(std.ledger === 0 && dept.ledger > 0, '治理记录应只在部门模式出现')
  assert(dept.probes === dept.nodesAll, `部门模式归属不全（${dept.probes}/${dept.nodesAll}）`)
  return `标准＝部门（拆解/节点树/叶子执行/结果逐项一致）｜叶子 ${std.goals.length} 各自执行、子智能体派生 ${std.spawns} 次｜治理记录 标准 ${std.ledger} / 部门 ${dept.ledger}`
})

// ── 8：自动拆解（规划子 Agent）两模式同构 ──
await scenario('自动拆解：规划子 Agent 在两种模式下产出同一任务树', '结构一致', async () => {
  const plan = async (organizationMode) => {
    const host = makeMockHost()
    const svc = newService(host, { organizationMode })
    const s = await start(svc, '季度经营分析')
    const p = await svc.decompose({ task_id: s.taskId, parent_id: 'T0', auto: true, parent: PARENT })
    return { count: p.count, source: p.source, shape: p.created.map((n) => `${n.id}:${n.goal}:${n.taskType}:${n.type}:${(n.depends_on ?? []).join('+')}`) }
  }
  const std = await plan('standard')
  const dept = await plan('department')
  assert(std.source === 'plan-agent' && dept.source === 'plan-agent', '未走规划子 Agent')
  assert(JSON.stringify(std.shape) === JSON.stringify(dept.shape), '两模式拆解结构不一致')
  return `规划子 Agent 拆出 ${std.count} 个子任务｜两模式结构逐项一致`
})

// ── 9：缓存不作废会反复否决（治理否决 → 作废缓存 → 重跑真实执行） ──
await scenario('否决作废缓存：重跑必须真实执行（不得回放被否决产出）', '真实重跑', async () => {
  const host = makeMockHost({ inject: { '证据缺失': { mode: 'drop-evidence', times: 3 } } })
  const svc = newService(host, { organizationMode: 'department' })
  const SEC = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } } }
  const s = await start(svc, '证据缺失流程', { task_type: 'security_review', domain: 'security', risk: 0.4 })
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '证据缺失节点', task_type: 'security_review', capability: ['evaluation'], output_schema: SEC }] })
  const n = d.created[0].id
  const out = await svc.execute({ task_id: s.taskId, node_ids: [n] }, PARENT)
  assert(out.governance.vetoes.length === 1, '未否决')
  const cacheRows = svc.store.query('cache', (r) => r.taskId === s.taskId && r.nodeId === n)
  assert(cacheRows.length > 0 && cacheRows.every((r) => r.valid === false), '被否决的缓存行未作废')
  svc.probeApi('lift', { task_id: s.taskId, node_id: n, reason: '返工' })
  const again = await svc.execute({ task_id: s.taskId, node_ids: [n] }, PARENT)
  assert(again.results[0].fromCache !== true, '重跑回放了被否决的产出')
  assert(again.governance.vetoes.length === 0, '重跑仍被否决')
  return `否决 → 缓存 ${cacheRows.length} 行作废 → 重跑真实执行 → 治理放行`
})

// ── 汇总 ──
console.log('\nMock 完整流程场景矩阵（零模型调用）\n' + '─'.repeat(96))
for (const r of results) {
  console.log(`${r.ok ? '✓ PASS' : '✗ FAIL'}  ${r.name}  [期望: ${r.expect}]`)
  console.log(`        ${r.detail}`)
}
const failed = results.filter((r) => !r.ok).length
console.log('─'.repeat(96))
console.log(`${results.length - failed}/${results.length} 场景符合预期${failed > 0 ? `（${failed} 个不符）` : ''}`)
for (const dir of DIRS) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 清理失败不影响结论 */ } }
process.exit(failed > 0 ? 1 : 0)
