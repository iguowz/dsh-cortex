/**
 * **完整流程 Mock 场景套件**：以确定性脚本替代真实模型与子智能体，把
 * start → decompose（人工 / 规划子 Agent）→ execute（chat / agent / 引擎计算）→ 治理 → review
 * → recover → policy → report 整条链跑通，并逐场景断言"该成功的成功、该失败的失败"。
 *
 * 为什么需要它（而非只靠真实端到端）：
 *  - 真实子模型有随机性/成本/延迟，无法断言"这一轮必然失败、下一轮必然恢复"；
 *  - 契约链（节点 output_schema → 提示词 → 子模型产出 → 键名归一 → Gate0 → 自检/产物 → attempts/KPI）
 *    必须能被离线验证：本套件由一个"按契约合成合法产出"的 mock 驱动，契约一旦漂移即失败；
 *  - 部门模式是**标准模式的上层构建**：本套件用同一 mock 分别跑两种模式，断言拆解与子 Agent 执行
 *    结构逐项一致（部门模式只多出归属/授权/治理记录），防止"部门模式把任务合并给单个 agent 执行"。
 *
 * 零模型调用、零网络、零真实文件依赖（临时 stateDir 跑完即清）。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
// Mock 宿主（确定性 llm + 子智能体 + 契约合成）——与场景脚本 scripts/mock-flow-scenario.mjs 共用同一实现
import { makeMockHost, synthesizeForSchema, extractSchemaFromPrompt } from '../scripts/mock-host.mjs'

/** app-pkg 入口（工具面驱动的场景用；与 load.test.js 同一入口）。 */
const PLUGIN_URL = new URL('../app-pkg/index.js', import.meta.url).href

const log = { info() {}, warn() {}, error() {}, debug() {} }
const TMP = []
function mkStateDir(prefix = 'cortex-mock-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP.push(dir)
  return dir
}
after(() => {
  for (const dir of TMP) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 清理失败不影响结论 */ } }
})

// ───────────────────────── Mock 宿主（scripts/mock-host.mjs，测试与场景脚本共用） ─────────────────────────

const PARENT = { session: { id: 'sess-mock', header: {} }, options: {} }
function makeService(host, config = {}) {
  return new CortexService(host.ctx, { stateDir: mkStateDir(), modelsFile: null, interactionDebounceMs: 0, ...config })
}
async function start(svc, goal, profile = {}, parent = PARENT) {
  return svc.startTask({ goal, input: { text: '输入文本 x' }, profile: { task_type: 'general', domain: 'engineering', complexity: 0.5, risk: 0.3, quality_requirement: 0.9, budget_limit: 1, capability: ['general'], ...profile } }, parent)
}
const nodeOf = (svc, taskId, id) => svc.store.getNode(taskId, id)
const attemptsOf = (svc, taskId, id) => svc.store.query('attempts', (a) => a.taskId === taskId && a.nodeId === id)
/** 直接读落库的节点末行（工具面驱动时没有 service 句柄——顺带验证"状态确实持久化"）。 */
const lastNodeRow = (stateDir, nodeId) => fs.readFileSync(path.join(stateDir, 'nodes.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((n) => n.id === nodeId).at(-1)

// ───────────────────────── 场景 1：全链路成功（经工具面驱动 = 含 A 侧记账/渲染） ─────────────────────────

test('mock 全流程: 标准模式 start→decompose→execute→review→policy→report 按预期成功', async () => {
  const host = makeMockHost({ pluginSurface: true })
  const stateDir = mkStateDir('cortex-mock-plugin-')
  const mod = await import(PLUGIN_URL)
  await mod.apply(host.ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  const tool = (name) => host.ctx._tools.find((t) => t.name === name)
  const exec = () => ({ agent: PARENT, signal: new AbortController().signal })
  const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
  const SUMMARY = { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] }

  const s = await tool('cortex_start').execute({
    goal: '分析报告并给出结论',
    profile: { task_type: 'report_analysis', domain: 'finance', complexity: 0.5, risk: 0.3, quality_requirement: 0.9, budget_limit: 1, input_tokens: 20000, expected_output_tokens: 1000, capability: ['summarization', 'structured_extraction'] }
  }, exec())
  assert.equal(s.strategy.source, 'fresh_plan')
  const dec = await tool('cortex_decompose').execute({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '抽取关键事实', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS, quality_target: 0.85 },
      { goal: '写出结论摘要', task_type: 'summary_generation', capability: ['summarization'], output_schema: SUMMARY, quality_target: 0.85 }
    ]
  }, exec())
  assert.equal(dec.count, 2)
  const [a, b] = dec.created.map((n) => n.id)

  const out = await tool('cortex_execute').execute({ task_id: s.taskId, node_ids: [a, b] }, exec())
  assert.equal(out.results.length, 2)
  assert.ok(out.results.every((r) => r.status === 'complete'), `两个叶子都应成功（实际 ${out.results.map((r) => r.status + ':' + (r.reason ?? '')).join(', ')}）`)
  assert.ok(out.results.every((r) => r.decision?.chosen), '每个节点都有路由决策（子模型按能力自动匹配）')
  assert.ok(out.results.every((r) => r.cost > 0), '成本按真实 usage 记账（非零）')
  assert.deepEqual(lastNodeRow(stateDir, a).resultValue.findings, ['mock'], '产出经契约校验后落库')
  // 工具渲染：人可读、无原始 JSON 转义垃圾；成功路径不出现"需与用户交互"打扰
  const rendered = tool('cortex_execute').output.render({ task_id: s.taskId }, out)
  assert.ok(rendered && rendered[0] && rendered[0].text.includes('complete'), '执行工具渲染节点状态')
  assert.ok(!rendered[0].text.includes('需与用户交互'), '无待人工确认时不提示交互')
  // 契约链路可观测：attempts 记录模型/tier/Gate0/自检/交付模板（经工具面驱动 → 直接读落库）
  const att = fs.readFileSync(path.join(stateDir, 'attempts.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.nodeId === a)
  assert.equal(att.length, 1)
  assert.equal(att[0].status, 'complete')
  assert.equal(att[0].gate0.ok, true)
  assert.ok(att[0].selfCheck && att[0].selfCheck.confidence > 0, 'Gate1 自检随产出落库')
  assert.ok(Object.prototype.hasOwnProperty.call(att[0], 'promptTemplate'), '交付要求模板可观测（本次用了哪个模板）')
  assert.equal(host.calls.llm.filter((c) => c.prompt.includes('抽取关键事实')).length, 1, '每个叶子恰好一次模型调用（无隐形重试）')

  // 验收 + 沉淀 + KPI（A 侧调用经工具面真实记账）
  const review = await tool('cortex_review').execute({
    task_id: s.taskId,
    decisions: [{ node_id: a, status: 'complete', next_action: 'accept', confidence: 0.95 }, { node_id: b, status: 'complete', next_action: 'accept', confidence: 0.95 }]
  }, exec())
  assert.equal(review.recorded, 2)
  const policy = await tool('cortex_policy').execute({ task_id: s.taskId }, exec())
  assert.ok(policy.policyId && policy.sampleSize >= 1, '成功任务可沉淀策略模板')
  const rep = await tool('cortex_report').execute({ task_id: s.taskId }, exec())
  assert.ok(rep.task.aCalls >= 1, 'A 工具调用被统计（监督杠杆分子）')
  assert.ok(rep.task.cost.directABaseline > 0, 'KPI 与"直接 A"基线可比')
  assert.equal(rep.task.interactions.open, 0, '成功路径零待人工确认项')
  const status = await host.ctx._commands[0].handler({ rawInput: 'status' })
  assert.equal(status.kind, 'success')
  assert.ok(status.text.includes('Cortex'))
})

// ───────────────────────── 场景 1b：缓存回放（同节点重复执行零成本） ─────────────────────────

test('mock 全流程: 同节点重复执行命中缓存（零成本、零模型调用、attempt 可观测）', async () => {
  const host = makeMockHost()
  const svc = makeService(host)
  const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
  const s = await start(svc, '缓存验证任务')
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '缓存验证子任务', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const a = dec.created[0].id
  const first = await svc.execute({ task_id: s.taskId, node_ids: [a] }, PARENT)
  assert.equal(first.results[0].status, 'complete')
  const llmBefore = host.calls.llm.length
  const again = await svc.execute({ task_id: s.taskId, node_ids: [a] }, PARENT)
  assert.equal(again.results[0].fromCache, true, '第二次执行命中缓存')
  assert.equal(again.results[0].cost, 0, '缓存回放零成本')
  assert.equal(host.calls.llm.length, llmBefore, '缓存回放不再调用模型')
  assert.ok(attemptsOf(svc, s.taskId, a).some((x) => x.fromCache === true && x.cacheLevel), '缓存命中入 attempts（可观测）')
})

// ───────────────────────── 场景 2：规划子 Agent 拆解（两种模式同构，item 3 的一半） ─────────────────────────

test('mock 全流程: 自动拆解（规划子 Agent）在标准/部门模式下产出同一任务树', async () => {
  const host = makeMockHost()
  const svcStd = makeService(host)
  const planStd = await svcStd.decompose({ task_id: (await start(svcStd, '季度经营分析')).taskId, parent_id: 'T0', auto: true, parent: PARENT })
  assert.equal(planStd.source, 'plan-agent')
  assert.equal(planStd.count, 3)

  const hostDept = makeMockHost()
  const svcDept = makeService(hostDept, { organizationMode: 'department' })
  const planDept = await svcDept.decompose({ task_id: (await start(svcDept, '季度经营分析')).taskId, parent_id: 'T0', auto: true, parent: PARENT })
  assert.equal(planDept.count, 3)
  // 结构逐项一致：id/目标/类型/能力/契约/依赖/深度（部门模式不得改变拆解语义）
  const pick = (n) => ({ id: n.id, goal: n.goal, taskType: n.taskType, type: n.type, depth: n.depth, capabilities: n.capabilities, dependsOn: [...(n.depends_on ?? [])] })
  assert.deepEqual(planDept.created.map(pick), planStd.created.map(pick), '拆解结构逐项一致（id/目标/类型/深度/能力/依赖）')
  // 唯一差异是"探针策略只收紧"：质量下限被抬高（部门模式的上层约束），结构不受影响
  assert.ok(planDept.created.every((n, i) => Number(n.quality_requirement) >= Number(planStd.created[i].quality_requirement)), '质量下限只抬高（不放松）')
  // 差异只在"归属/授权"这一层（上层构建）：部门模式多写 probe/authority，标准模式为空
  assert.ok(planStd.created.every((n) => n.probe === undefined), '标准模式不写归属')
  assert.ok(planDept.created.every((n) => typeof n.probe === 'string' && n.probe.length > 0), '部门模式写入归属探针')
  assert.ok(planDept.organization.assignments.length === 3, '归属留痕（可审计谁负责）')
})

// ───────────────────────── 场景 3：失败按预期失败（非法 JSON / Gate0 违规 / 未声明字段） ─────────────────────────

test('mock 全流程: 无效产出 → 节点失败并留诊断；键名错 → 自动修正重试后成功', async () => {
  const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
  // (a) 永远返回非 JSON → 节点失败（含一次修正重试），失败原因可定位
  const hostA = makeMockHost({ inject: { '总是失败': { mode: 'invalid-json' } } })
  const svcA = makeService(hostA)
  const sA = await start(svcA, '总是失败的任务')
  const dA = svcA.decompose({ task_id: sA.taskId, parent_id: 'T0', children: [{ goal: '总是失败的节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const nA = dA.created[0].id
  const outA = await svcA.execute({ task_id: sA.taskId, node_ids: [nA] }, PARENT)
  assert.equal(outA.results[0].status, 'failed', '非法产出必须失败（不假装成功）')
  assert.ok(String(outA.results[0].reason ?? outA.results[0].diagnostic ?? '').length > 0, '失败带诊断')
  assert.equal(nodeOf(svcA, sA.taskId, nA).status, 'failed')
  const attA = attemptsOf(svcA, sA.taskId, nA)
  assert.equal(attA.length, 1)
  assert.equal(attA[0].status, 'failed')
  assert.ok(attA[0].failureType, '失败分类落库（恢复链据此决策）')
  assert.equal(hostA.calls.llm.filter((c) => c.prompt.includes('总是失败')).length, 2, '首次 + runChatCompletion 内部一次提醒重试（同一条提醒不重复发；不无限重试）')

  // (b) 首次键名错、第二次正确 → 引擎的"键名修正重试"把节点救回来
  const hostB = makeMockHost({ inject: { '键名易错': { mode: 'wrong-keys', times: 1 } } })
  const svcB = makeService(hostB)
  const sB = await start(svcB, '键名易错的任务')
  const dB = svcB.decompose({ task_id: sB.taskId, parent_id: 'T0', children: [{ goal: '键名易错的节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const nB = dB.created[0].id
  const outB = await svcB.execute({ task_id: sB.taskId, node_ids: [nB] }, PARENT)
  assert.equal(outB.results[0].status, 'complete', '键名修正后成功（本地小模型常见错法不再直接判死）')
  assert.deepEqual(nodeOf(svcB, sB.taskId, nB).resultValue.findings, ['mock'])
  assert.equal(hostB.calls.llm.filter((c) => c.prompt.includes('键名易错')).length, 2, '首次键名错 + 一次键名修正重试（合法 JSON 才值得再试）')

  // (c) 漏必填字段 → Gate0 违规失败
  const hostC = makeMockHost({ inject: { '漏字段': { mode: 'missing-required' } } })
  const svcC = makeService(hostC)
  const sC = await start(svcC, '漏字段的任务')
  const dC = svcC.decompose({ task_id: sC.taskId, parent_id: 'T0', children: [{ goal: '漏字段的节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const nC = dC.created[0].id
  const outC = await svcC.execute({ task_id: sC.taskId, node_ids: [nC] }, PARENT)
  assert.equal(outC.results[0].status, 'failed', 'Gate0 必填缺失 → 失败')
  const attC = attemptsOf(svcC, sC.taskId, nC)
  assert.equal(attC[0].gate0.ok, false, 'Gate0 违规详情落库（可审计到底缺了什么）')
  assert.ok((attC[0].gate0.violations ?? []).length > 0)
})

// ───────────────────────── 场景 4：恢复链闭环（失败 → recover → 成功） ─────────────────────────

test('mock 全流程: 失败 → 恢复决策 → 自动重跑成功（attempts/升级标记/失败模式学习闭环）', async () => {
  const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
  // 瞬时故障（超时类）：两次内部尝试都失败 → 节点失败（分类为瞬时）→ 恢复链走"同模型重试"快路径
  const host = makeMockHost({ inject: { '脆弱节点': { mode: 'transient', times: 2 } } })
  const svc = makeService(host)
  const s = await start(svc, '脆弱任务')
  const d = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '脆弱节点', task_type: 'fact_extraction', capability: ['structured_extraction'], output_schema: FINDINGS }] })
  const nodeId = d.created[0].id
  const first = await svc.execute({ task_id: s.taskId, node_ids: [nodeId] }, PARENT)
  assert.equal(first.results[0].status, 'failed', '首次注入传输失败 → 节点失败（预期）')
  assert.equal(nodeOf(svc, s.taskId, nodeId).status, 'failed')

  const rec = await svc.recover({ task_id: s.taskId, node_id: nodeId }, PARENT)
  assert.ok(rec.action, '恢复决策给出动作')
  assert.ok(['retry', 'switch', 'attempt_upgrade', 'decompose', 'escalate', 'human'].includes(rec.action))
  assert.equal(rec.action, 'retry', '瞬时故障 → 同模型重试（快路径，不拆解不升级）')
  // 注入已用尽 → 本轮真实产出通过契约 → 节点回到 complete
  assert.equal(rec.succeeded, true, `恢复应成功（action=${rec.action}）`)
  assert.equal(nodeOf(svc, svc.store.get('tasks', s.taskId).id, nodeId).status, 'complete')
  const att = attemptsOf(svc, s.taskId, nodeId)
  assert.ok(att.length >= 2, '失败与恢复重跑各自留痕')
  assert.ok(att.some((a) => a.upgrade === true), '自动恢复重跑的 attempt 标 upgrade（升级率 KPI 依据）')
  assert.ok(svc.store.query('failure_patterns', () => true).length > 0, '失败模式学习落库（下次同类更快选路）')
  assert.equal(svc.interactionsApi('list', { task_id: s.taskId }).open, 0, '恢复成功 → 无需人工介入（不打扰人）')
})

// ───────────────────────── 场景 5：agent 路径（子智能体）+ 引擎计算节点 ─────────────────────────

test('mock 全流程: agent 模式经子智能体执行（工具白名单/模型/深度）与 compute 节点零模型调用', async () => {
  const host = makeMockHost()
  const svc = makeService(host)
  const s = await start(svc, '读文件并统计')
  const d = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      // input_refs → 强制 agent（子智能体：可读文件）
      { goal: '读取报告文件并抽取事实', task_type: 'document_analysis', capability: ['document_analysis'], input_refs: ['docs/report.md'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] } },
      // compute：L0 确定性引擎节点（不路由、不调用模型）；输入用显式数组（记录由引擎计数）
      { goal: '统计记录条数', task_type: 'statistics', type: 'compute', capability: ['evaluation'], compute: { ops: [{ op: 'count' }] }, compute_input: ['a', 'b', 'c'], output_schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number' } }, required: ['count'] } }
    ]
  })
  const [agentNode, computeNode] = d.created.map((n) => n.id)
  const out = await svc.execute({ task_id: s.taskId, node_ids: [agentNode, computeNode] }, PARENT)
  const byNode = Object.fromEntries(out.results.map((r) => [r.nodeId, r]))
  assert.equal(byNode[agentNode].status, 'complete', 'agent 路径经子智能体成功')
  assert.equal(host.calls.spawn.length, 1, '该节点恰好一次子智能体派生')
  const spawn = host.calls.spawn[0]
  assert.equal(spawn.label, `cortex:${agentNode}`, '子智能体标签可追溯节点（0.2.x：label 在激活层）')
  assert.ok(spawn.spec.agentOptions?.model, '子智能体继承路由选定的模型（子模型 = 按能力匹配）')
  // 0.2.x 接缝不再接受 toolFilter（子代理工具面由宿主 preset 决定）：执行器把白/黑名单转成
  // 提示词约束下发——断言“允许集仍进提示词 + 高危集进禁用清单”，越权防护的意图不静默丢失
  assert.ok(/可用工具（仅限）：/.test(spawn.prompt), '白名单以提示词明文下发（0.2.x 无 toolFilter 参数）')
  const allowLine = String(spawn.prompt).split('可用工具（仅限）：')[1].split('\n')[0]
  assert.ok(allowLine.includes('read') && allowLine.includes('glob'), '只读工具集放行')
  assert.ok(!/\b(write|pwsh)\b/.test(allowLine), '写/shell 类工具不在白名单（执行器不越权）')
  assert.ok(spawn.spec.maxDepth >= 1, '派生深度受限（执行器不能再派生子智能体）')
  assert.ok(spawn.prompt.includes('docs/report.md'), '输入文件清单进入提示词（子智能体知道读什么）')
  assert.equal(byNode[computeNode].status, 'complete', 'compute 节点由引擎确定性执行')
  assert.equal(byNode[computeNode].cost, 0, 'compute 节点零成本')
  assert.equal(byNode[computeNode].decision?.chosen ?? 'engine', 'engine', 'compute 不经模型路由')
  assert.equal(nodeOf(svc, s.taskId, computeNode).resultValue.count, 3, '计数由引擎确定性算出（零漂移）')
  assert.equal(host.calls.llm.filter((c) => c.prompt.includes('统计记录条数')).length, 0, 'compute 节点不调用模型')
})

// ───────────────────────── 场景 6：部门模式治理闭环（否决 → 人工介入 → 解除 → 重跑成功） ─────────────────────────

test('mock 全流程: 部门模式治理闭环——必查证据缺失 → 否决冻结 → 介入唤起 → 解除 → 重跑验收成功', async () => {
  // 无 parent 调用 execute（等价看门狗/后台自动链）→ 介入必须**注入唤起对话**（item 2 的核心断言）。
  // 敏感节点（安全）自动多轮投票 ×3：三轮都缺证据（一致）→ 治理否决；解除后第 4 次调用补齐证据。
  const host = makeMockHost({ inject: { '安全检查': { mode: 'drop-evidence', times: 3 } } })
  const svc = makeService(host, { organizationMode: 'department' })
  const injected = []
  svc.setEventInjector(async (sessionId, text, meta) => { injected.push({ sessionId, text, meta }); return { ok: true } })
  // security 探针要求 findings；契约声明 findings 但**不设为必填**（Gate0 通过、治理必查项缺失）
  const SEC = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } } }
  const s = await start(svc, '安全检查流程', { task_type: 'security_review', domain: 'security', risk: 0.4 })
  const d = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '安全检查（先缺证据）', task_type: 'security_review', capability: ['evaluation'], output_schema: SEC },
      { goal: '汇总下游', task_type: 'knowledge_base', capability: ['synthesis'], depends_on: ['T0.1'], output_schema: { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] } }
    ]
  })
  const [sec, downstream] = d.created.map((n) => n.id)
  assert.equal(nodeOf(svc, s.taskId, sec).probe, 'security', '安全任务归属安全探针')

  const out = await svc.execute({ task_id: s.taskId, node_ids: [sec] }, null)
  assert.equal(out.results[0].status, 'complete', '执行本身成功（Gate0 通过）')
  assert.equal(out.governance.vetoes.length, 1, '治理按必查证据否决（Rule First）')
  assert.equal(nodeOf(svc, s.taskId, sec).status, 'blocked_by_veto', 'fail-closed：否决即冻结')
  assert.equal(nodeOf(svc, s.taskId, downstream).status, 'blocked_by_veto', '下游一并冻结（不得悄悄继续）')
  assert.equal(nodeOf(svc, s.taskId, downstream).blockedBy, sec, '冻结来源可追溯')
  // item 2：无人值守路径必须已经**唤起对话**（注入内容含问题、选项与提问指令）
  assert.equal(injected.length, 1, '需人工确认 → 会话被唤起一次')
  assert.equal(injected[0].sessionId, 'sess-mock')
  assert.equal(injected[0].meta.label, 'Cortex')
  assert.ok(injected[0].text.includes('否决') && injected[0].text.includes('ask_user_question'), '注入文本要求主模型向用户提问')
  const itx = svc.interactionsApi('list', { task_id: s.taskId })
  assert.equal(itx.open, 1)
  assert.equal(itx.interactions[0].kind, 'veto-confirm')
  assert.ok(itx.interactions[0].options.some((o) => o.id === 'lift'), '选项可直接回答"解除并继续"')
  // 冻结节点拒绝执行（显式报错，不静默跳过）
  await assert.rejects(() => svc.execute({ task_id: s.taskId, node_ids: [sec] }, PARENT), /冻结|否决/)
  // 人工解除（低风险无需审批）→ 节点回失败交恢复链、下游解冻
  const lift = svc.probeApi('lift', { task_id: s.taskId, node_id: sec, reason: '补齐发现项' })
  assert.equal(lift.ok, true)
  assert.notEqual(nodeOf(svc, s.taskId, sec).status, 'blocked_by_veto')
  assert.equal(nodeOf(svc, s.taskId, downstream).status, 'pending', '下游解冻回待执行')
  assert.equal(svc.interactionsApi('resolve', { id: itx.interactions[0].id, by: 'human', answer: 'lift' }).interaction.status, 'resolved')
  // 重跑（注入已用尽 → 产出带 findings）→ 治理放行 → 下游执行 → 验收
  const again = await svc.execute({ task_id: s.taskId, node_ids: [sec] }, PARENT)
  assert.equal(again.results[0].status, 'complete')
  assert.equal(again.governance.vetoes.length, 0, '补齐证据后不再否决')
  const down = await svc.execute({ task_id: s.taskId, node_ids: [downstream] }, PARENT)
  assert.equal(down.results[0].status, 'complete', '下游恢复执行成功')
  const review = await svc.review({ task_id: s.taskId, decisions: [{ node_id: sec, status: 'complete', next_action: 'accept', confidence: 0.95 }, { node_id: downstream, status: 'complete', next_action: 'accept', confidence: 0.95 }] })
  assert.equal(review.recorded, 2)
  assert.equal(svc.store.get('tasks', s.taskId).status, 'succeeded', '治理闭环后任务成功')
  assert.ok(svc.ledgerVerify().ok, '治理账本哈希链完整')
  assert.ok(svc.ledgerRows().some((g) => g.kind === 'verdict' && g.verdict === 'veto') && svc.ledgerRows().some((g) => g.kind === 'veto-lift'), '否决与解除均入账本')
})

// ───────────────────────── 场景 7（item 3）：部门模式 = 标准模式上层构建，执行结构一致 ─────────────────────────

test('mock 全流程: 部门模式下仍按标准模式拆分子 Agent 任务，逐叶子执行（不合并给单个 agent）', async () => {
  const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
  /** 同一任务分别以两种模式跑完整流程，回传可比对的执行指纹。 */
  const run = async (organizationMode) => {
    const host = makeMockHost()
    const svc = makeService(host, { organizationMode })
    const s = await start(svc, '部门模式与标准模式同构验证', { task_type: 'code_change', domain: 'engineering' })
    const dec = svc.decompose({
      task_id: s.taskId, parent_id: 'T0',
      children: [
        { goal: '子任务甲', task_type: 'code_change', capability: ['rewrite'], output_schema: FINDINGS, depends_on: [] },
        { goal: '子任务乙', task_type: 'code_change', capability: ['rewrite'], output_schema: FINDINGS },
        { goal: '子任务丙', task_type: 'evaluation', capability: ['evaluation'], output_schema: FINDINGS }
      ]
    })
    const tree = await svc.executeTree(s.taskId, PARENT, { max_parallel: 2 })
    const nodes = svc.store.taskNodes(s.taskId).map((n) => ({ id: n.id, goal: n.goal, type: n.type, depth: n.depth, parentId: n.parentId, dependsOn: [...(n.depends_on ?? [])], status: n.status }))
    // 叶子执行指纹：**执行器提示词**（chat 单轮 或 子智能体派生）里带的 Subtask goal——
    // 一个执行器调用只服务一个叶子；用于证明"每叶子各自派生"，且"没有单个 agent 把整棵树干完"
    const executorPrompts = [...host.calls.llm.map((c) => c.prompt), ...host.calls.spawn.map((c) => c.prompt)]
      .filter((p) => p.includes('You are a focused task executor running ONE subtask'))
    const goalsPerPrompt = executorPrompts.map((p) => /Subtask goal: ([^\n]+)/.exec(p)?.[1] ?? '?')
    return {
      svc, host, s, dec, tree,
      fingerprint: {
        children: dec.created.map((n) => ({ id: n.id, goal: n.goal, type: n.type, depth: n.depth, dependsOn: [...(n.depends_on ?? [])] })),
        nodes,
        executorCalls: executorPrompts.length,
        goalsPerPrompt: [...goalsPerPrompt].sort(),
        spawnCount: host.calls.spawn.length,
        results: tree.results.map((r) => ({ nodeId: r.nodeId, status: r.status })).sort((x, y) => String(x.nodeId).localeCompare(String(y.nodeId)))
      }
    }
  }
  const std = await run('standard')
  const dept = await run('department')
  // ① 任务树结构与执行指纹逐项一致
  assert.deepEqual(dept.fingerprint.children, std.fingerprint.children, '拆解结果与标准模式一致（未合并/未改写）')
  assert.deepEqual(dept.fingerprint.nodes, std.fingerprint.nodes, '节点树（类型/深度/依赖/状态）一致')
  assert.deepEqual(dept.fingerprint.results, std.fingerprint.results, '每叶子的执行结果状态一致')
  assert.deepEqual(dept.fingerprint.goalsPerPrompt, std.fingerprint.goalsPerPrompt, '每个叶子各自的执行器调用集合一致')
  assert.equal(dept.fingerprint.executorCalls, std.fingerprint.executorCalls, '执行器调用次数一致（部门模式不改变执行结构）')
  assert.equal(dept.fingerprint.spawnCount, std.fingerprint.spawnCount, '子智能体派生次数一致')
  // ② 明确"没有合并给单个 agent"：三个叶子都被执行过，且没有任何一次执行覆盖多个叶子
  assert.deepEqual([...new Set(std.fingerprint.goalsPerPrompt)].sort(), ['子任务丙', '子任务乙', '子任务甲'], '三个叶子都被执行')
  assert.equal(std.fingerprint.executorCalls, 5, '3 个叶子中 2 个走子智能体、1 个（敏感档）多轮执行——无人"一把干完"')
  assert.ok(std.fingerprint.spawnCount >= 2, '有子智能体被真实派生（子任务按标准模式交给子 Agent）')
  // ③ 部门模式只多出"归属/授权 + 治理记录"这一层（上层构建）
  assert.equal(std.svc.ledgerRows().length, 0, '标准模式零治理记录')
  assert.ok(dept.svc.ledgerRows().some((g) => g.kind === 'verdict'), '部门模式每轮治理裁决入账本')
  assert.ok(dept.svc.store.taskNodes(dept.s.taskId).every((n) => typeof n.probe === 'string'), '部门模式每个节点都有归属（探针 ≠ 能力：能力仍来自任务）')
  assert.ok(dept.svc.store.taskNodes(dept.s.taskId).every((n) => (n.capabilities ?? []).length > 0), '能力标签不受探针影响')
  assert.equal(dept.svc.interactionsApi('list', { task_id: dept.s.taskId }).open, dept.svc.store.query('interactions', () => true).length, '待人工项与实际登记一致')
  assert.equal(dept.svc.store.get('tasks', dept.s.taskId).status, std.svc.store.get('tasks', std.s.taskId).status, '任务终态一致（部门模式不改变成功判定）')
})

// ───────────────────────── 场景 8：评审子 Agent 与红队（auto 验收链） ─────────────────────────

test('mock 全流程: auto 验收走评审子 Agent，红队复核放行，任务收口成功', async () => {
  const host = makeMockHost()
  // S 档配额按默认口径会把"全 S 成本占比 100%"判超限 → 评审子 Agent 被正确弃用（交 A）。
  // 本场景要验证"评审子 Agent 真链路"，故放宽配额（配额语义另由 budget/rate 测试覆盖）。
  const svc = makeService(host, { sTierQuota: { maxCallsPerNode: 20, maxCostPerTask: 10, maxCostRatio: 1 } })
  const s = await start(svc, '自动验收任务')
  const d = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [{ goal: '自动验收子任务', task_type: 'complex_reasoning', capability: ['complex_reasoning'], output_schema: { type: 'object', additionalProperties: false, properties: { answer: { type: 'string' } }, required: ['answer'] } }]
  })
  const nodeId = d.created[0].id
  const exec = await svc.execute({ task_id: s.taskId, node_ids: [nodeId] }, PARENT)
  assert.equal(exec.results[0].status, 'complete')
  // 复合推理属高敏感档 → 不自动放行 → 由评审子 Agent 判定（mock 全 accept）
  const review = await svc.review({ task_id: s.taskId, auto: true, parent: PARENT })
  assert.ok(review.recorded >= 1, '评审子 Agent 给出决策')
  assert.equal(svc.store.get('tasks', s.taskId).status, 'succeeded')
  assert.ok(host.calls.prompts.some((p) => p.includes('acceptance review sub-agent')), '评审子 Agent 被真实调用（走真链路）')
  assert.ok(host.calls.prompts.some((p) => p.includes('red-team / devil')), '红队复核被调用（高影响节点对抗性质证）')
  assert.ok(svc.store.getNode(s.taskId, nodeId).redTeamCount >= 1, '红队复核次数留痕')
})
