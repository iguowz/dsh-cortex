/**
 * 服务层单元测试：DAG 分层/并发池/动态模型发现/启发式条目/策略跳层/A 成本精化/评测闭环。
 * 纯 Node（Mock Context），不发起真实模型调用。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import yaml from 'js-yaml'
import { CortexService, DEFAULT_CONFIG, heuristicModelEntry, buildSuggestedTree, dependencyLevels, settlePool, pendingLeafCount, estimateACost, A_CACHE_HIT_RATIO, isPeakNow, diffOfUsage, observedMqcOf, valueAndPareto, prefReasonCoverage, PREFERENCE_REASON_COVERAGE, BUILTIN_CAPABILITIES, splitTextBy, statsSchemaCompatible, subagentDimsOf } from '../lib/service.js'
import { outputBudgetOf, OUTPUT_BUDGET_FLOOR, OUTPUT_BUDGET_CAP } from '../lib/engine/executor.js'
import { createBudget } from '../lib/engine/budget.js'
import { driftOf } from '../lib/engine/router.js'
import { buildFingerprint } from '../lib/engine/fingerprint.js'
import { timelinePayload, createUiServer } from '../lib/ui-server.js'

// 临时状态目录登记与清理：mkdtempSync 创建的目录在测试文件结束时统一删除——
// 否则每次运行都会在系统临时目录累积上百个 cortex-* 目录（实测累积数万个，纯垃圾）。
const TMP_DIRS = []
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响测试结论 */ }
  }
})
process.on('exit', () => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 退出兜底：失败即放弃 */ }
  }
})


function makeContext(extra = {}) {
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: (name) => (name === 'llm' ? undefined : undefined),
    ...extra
  }
}

function makeService() {
  const dir = mkTmpDir('cortex-svc-')
  return new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
}

test('service: 能力矩阵维度——媒体维度标签补全（image_analysis/audio_video_analysis）', async () => {
  // 能力目录：媒体维度独立标签（页面能力管理/矩阵列/评测候选可见）
  assert.ok(BUILTIN_CAPABILITIES.includes('image_analysis'), '能力目录应含图像分析维度')
  assert.ok(BUILTIN_CAPABILITIES.includes('audio_video_analysis'), '能力目录应含音视频理解维度')
  // 模型声明：vision-exp 应含 image_analysis（图片任务按能力精确过滤；Qwythos 无 → 路由/恢复判定更准）
  const svc = makeService()
  const v = svc.model('deepseek-v4-flash-vision-exp')
  assert.ok((v.capabilities ?? []).includes('image_analysis'), 'vision-exp 应声明图像分析能力')
  // 内置文本模型（deepseek-v4-flash）同样不声明图像能力（yaml 中 Qwythos 同理；此处用内置表避免依赖配置文件）
  assert.equal(svc.model('deepseek-v4-flash').capabilities.includes('image_analysis'), false, '文本模型不声明图像能力')
  // 候选过滤：仅 image_analysis 能力 → 只有视觉模型（动态路由候选不含文本模型）
  const { routeNodes } = await import('../lib/engine/router.js')
  const env = { mode: 'balanced', risk: 0.1, available: svc.models }
  const r = routeNodes(svc.models, [{ nodeId: 'n1', taskType: 'image_analysis', capabilities: ['image_analysis'], risk: 0.1, expected_output_tokens: 500 }], env)
  assert.ok(r.decisions[0].chosen === 'deepseek-v4-flash-vision-exp', '图像分析节点应路由到视觉模型')
})

test('service: 大文本分片拆分——splitTextBy 纯函数 + decompose split 展开（分片+聚合）', async () => {
  // 纯函数：chars/lines/单段/空文本
  const { parts, chunkSize } = splitTextBy('abcdefghij', 3, 'chars')
  assert.equal(parts.length, 3)
  assert.equal(parts.join(''), 'abcdefghij', 'chars 切分应完整拼接')
  assert.ok(chunkSize >= 3)
  const lp = splitTextBy('a\nb\nc\nd\ne', 3, 'lines').parts
  assert.equal(lp.length, 3)
  assert.equal(lp.join('\n'), 'a\nb\nc\nd\ne', 'lines 切分应完整拼接')
  assert.deepEqual(splitTextBy('x', 3, 'chars').parts, ['x'], '不足分段应单段')
  assert.deepEqual(splitTextBy('', 3).parts, [''], '空文本单段')
  // decompose split 展开：长文本 → 3 分片 + 1 聚合
  const dir = mkTmpDir('cortex-split-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const long = '段落内容。'.repeat(200)
  const started = await svc.startTask({ goal: '大文本处理', input: { t: 'x' }, profile: { task_type: 'summarization', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['summarization'] } }, parent)
  const r = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '摘要全文', task_type: 'summarization', capability: ['summarization'], input: long, output_schema: { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] }, split: { count: 3 } }
  ] })
  assert.equal(r.count, 4, '3 分片 + 1 聚合')
  // 聚合器为分片父容器（parentId=聚合 id）——executeTree 依赖 store.children(聚合id)
  const agg = r.created.find((n) => n.type === 'aggregate')
  const parts2 = r.created.filter((n) => n.type === 'executor')
  assert.ok(agg && String(agg.id).endsWith('.agg'), '聚合节点 id 为 <父>.<n>.agg')
  assert.equal(parts2.length, 3, '分片节点数')
  for (const p of parts2) {
    assert.equal(p.parentId, agg.id, '分片应挂在聚合节点下')
    assert.ok(String(p.id).startsWith(agg.id + '.'), '分片 id 前缀=聚合 id')
    assert.equal(p.depth, agg.depth + 1, '分片深度=聚合深度+1')
  }
  assert.deepEqual(agg.depends_on, parts2.map((p) => p.id).sort(), '聚合依赖全部分片')
  assert.ok(String(parts2[0].goal).includes('[分片 1/3]'), '分片 goal 标记')
  assert.ok(String(parts2[0].input).includes('【分片 1/3'), '分片 input 带上下文')
  // 分片 input 拼接还原原文本
  const joined = parts2.map((n) => String(n.input).split('\n').slice(1).join('')).join('')
  assert.equal(joined, long, '分片拼接应还原输入')
  // 无文本输入 → 明确报错
  assert.throws(() => svc.decompose({ task_id: started.taskId, parent_id: 'T0', replace: true, children: [{ goal: 'x', capability: ['general'], input: '', split: { count: 2 } }] }), /split: 无文本输入/, '空文本应报错')
})

test('service: 敏感评级/最强回退链/自动模式（/V3）——纯函数 + 服务方法', async () => {
  const { qualitySensitiveOf, rankModelsByStrength, roleScore } = await import('../lib/service.js')
  // ① 敏感评级：S=仲裁/终审/纠偏/高风险；M=统计/视觉/规划/评测；L=常规
  assert.equal(qualitySensitiveOf({ taskType: 'conflict_arbitration' }), 'S')
  assert.equal(qualitySensitiveOf({ goal: '终审结论并纠偏' }), 'S')
  assert.equal(qualitySensitiveOf({ taskType: 'planning', goal: '拆解为三步' }), 'M', '常规规划→M（弱多次投票）')
  assert.equal(qualitySensitiveOf({ taskType: 'image_analysis' }), 'M', '视觉→M')
  assert.equal(qualitySensitiveOf({ taskType: 'summarization', goal: '统计出现次数与比例' }), 'M', '数值统计→M')
  assert.equal(qualitySensitiveOf({ taskType: 'classification' }), 'L')
  assert.equal(qualitySensitiveOf({ risk: 0.85 }), 'S')
  // ② 最强排序：tier 优先 → 实测/dqf 次之；exec 画像影响排序（动态）
  const models = [
    { id: 'a', tier: 'L1', status: 'active', defaultQuality: 0.9, successRate: 0.99, capabilities: ['general'] },
    { id: 'b', tier: 'L2', status: 'active', defaultQuality: 0.8, successRate: 0.95, capabilities: ['general'], measured: ['general'], profiles: { general: 0.85 }, exec: { attempts: 10, complete: 10 } },
    { id: 'c', tier: 'L3', status: 'active', defaultQuality: 0.92, successRate: 0.9, capabilities: ['general'] }
  ]
  const ranked = rankModelsByStrength(models)
  assert.equal(ranked[0].id, 'c', 'tier 优先（L3）')
  // 服务方法：strongestOf 回退派生；roleCandidates 按画像排序（视觉独占）
  const dir = mkTmpDir('cortex-v3-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const so = svc.strongestOf()
  assert.ok(so.model && so.model.tier === 'L3' && so.source === 'derived', '未配置 → 派生最强（L3）')
  svc.config.strongestModel = 'deepseek-v4-flash'
  const configured = svc.strongestOf()
  assert.equal(configured.model.id, 'deepseek-v4-flash', '配置且 active → 采用')
  assert.equal(configured.source, 'configured')
  // 视觉角色候选：只有声明的模型得满分（vision-exp 声明 image_analysis）
  const rc = svc.roleCandidates('M', { taskType: 'image_analysis' })
  assert.ok(rc.length >= 1 && rc[0].model.capabilities.includes('image_analysis'), '视觉角色应独占候选')
  // 自动模式推断：高价值 → qualityFirst；常规 → 配置
  const mkTask = (p) => ({ profile: p })
  assert.equal(svc.autoMode(mkTask({ quality_requirement: 0.95 })), 'qualityFirst')
  assert.equal(svc.autoMode(mkTask({ complexity: 0.85 })), 'qualityFirst')
  assert.equal(svc.autoMode(mkTask({ risk: 0.85 })), 'qualityFirst')
  assert.equal(svc.autoMode(mkTask({ quality_requirement: 0.8 })), svc.config.routingMode)
})

test('service: reviewAgent（/V3）——auto 验收：常规阈值自动 accept；异常节点评审子 Agent 生成决策', async () => {
  const dir = mkTmpDir('cortex-revagent-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  // 两个叶子：T0.1 常规高质量（自动 accept）；T0.2 失败（评审子 Agent）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '短文本分类', task_type: 'classification', capability: ['classification'], quality_target: 0.8 }, { goal: '统计计数', task_type: 'summarization', capability: ['summarization'], quality_target: 0.8 }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'complete', quality: { overall: 0.98, hardFails: [], pass: true }, taskType: 'classification', type: 'executor', goal: '短文本分类' })
  svc.store.update('nodes', { id: 'T0.2', taskId: started.taskId, status: 'failed', taskType: 'summarization', type: 'executor', goal: '统计计数' })
  // T0.1 自检（decision 读取 attempts）
  svc.store.append('attempts', { id: 'att-1', taskId: started.taskId, nodeId: 'T0.1', model: 'm', status: 'complete', selfCheck: { completed: ['x'], missing: [], confidence: 0.95 } })
  // 评审子 Agent（strongestOf 派生 → L3 pro）：mock llm 返回 decisions（评审 T0.2 为 incomplete+switch）
  const llm = fakeLlm([JSON.stringify({ decisions: [{ node_id: 'T0.2', status: 'incomplete', reason_code: 'numeric-drift', next_action: 'switch', confidence: 0.8 }] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const r = await svc.review({ task_id: started.taskId, auto: true, parent })
  assert.equal(r.recorded, 2)
  const dec = r.decisions.map((d) => d.nodeId + ':' + d.status + ':' + d.next_action + ':' + (d.source ?? 'human'))
  assert.ok(dec.some((x) => x.startsWith('T0.1:complete:accept:auto')), '常规节点应自动 accept（source=auto）')
  assert.ok(dec.some((x) => x.startsWith('T0.2:incomplete:switch:review-agent')), '异常节点应由评审子 Agent 决策（source=review-agent）')
})

test('service: fixAgent（/V3）——fixAgentAuto 开启时 escalate→纠偏子 Agent（answer 直接落结果）', async () => {
  const dir = mkTmpDir('cortex-fixagent-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.config.fixAgentAuto = true
  const llm = fakeLlm([JSON.stringify({ action: 'answer', detail: '修正后的正确结果：周报摘要', confidence: 0.9 })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['general'], quality_target: 0.8 }] })
  svc.store.append('attempts', { id: 'att-f', taskId: started.taskId, nodeId: 'T0.1', model: 'm', tier: 'L1', status: 'failed', stopReason: 'completed', gate0: { ok: false, violations: ['x'] }, failureType: 'QUALITY_FAILURE', reason: null })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', type: 'executor' })
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.ok(r.succeeded === true && r.model, '纠偏子 Agent 应直接交付结果')
  assert.equal(svc.store.get('nodes', 'T0.1').status, 'complete', '节点应标记完成（fix-agent）')
  const fixedNode = svc.store.get('nodes', 'T0.1')
  assert.equal(fixedNode.resultValue, '修正后的正确结果：周报摘要', '直接交付的答案必须成为节点产出（不再保留旧/空产出）')
  assert.ok(fixedNode.attemptId, '节点必须关联本次 fix-agent 尝试（轨迹可追溯）')
})

test('service: fix-agent answer 按 output_schema 校验后落结构对象；非法答案拒绝直接完成', async () => {
  const dir = mkTmpDir('cortex-fixagent-schema-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const schema = { type: 'object', required: ['result'], properties: { result: { type: 'string' } } }
  // 直接校验物料化逻辑：围栏 JSON 可解析；非 JSON / 缺 required 被拒绝；无 schema 普通文本保持字符串
  assert.deepEqual(svc.materializeFixAnswer('```json\n{"result":"ok"}\n```', { output_schema: schema }).value, { result: 'ok' })
  assert.equal(svc.materializeFixAnswer('不是 JSON', { output_schema: schema }).ok, false)
  assert.match(svc.materializeFixAnswer(JSON.stringify({}), { output_schema: schema }).error, /output_schema/)
  assert.equal(svc.materializeFixAnswer('周报摘要', { output_schema: null }).value, '周报摘要')
  assert.deepEqual(svc.materializeFixAnswer({ result: '结构化对象答案' }, { output_schema: schema }).value, { result: '结构化对象答案' }, 'LLM 直接给结构化 detail 时也应校验并交付')
  assert.deepEqual(svc.materializeFixAnswer(JSON.stringify({ result: '字符串化 schema 答案' }), { output_schema: JSON.stringify(schema) }).value, { result: '字符串化 schema 答案' }, 'output_schema 为 JSON 字符串时也能校验')
  assert.equal(svc.materializeFixAnswer('', { output_schema: schema }).ok, false, '空字符串答案拒绝')
  // 全流程：schema 匹配的 JSON answer 必须落成对象（旧实现把字符串原样写入 resultValue）
  svc.config.fixAgentAuto = true
  const llm = fakeLlm([JSON.stringify({ action: 'answer', detail: JSON.stringify({ result: '结构化修复结果' }), confidence: 0.9 })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['general'], quality_target: 0.8, output_schema: schema }] })
  svc.store.append('attempts', { id: 'att-f', taskId: started.taskId, nodeId: 'T0.1', model: 'm', tier: 'L1', status: 'failed', stopReason: 'completed', gate0: { ok: false, violations: ['x'] }, failureType: 'QUALITY_FAILURE', reason: null })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', type: 'executor', output_schema: JSON.stringify(schema), quality: { overall: 0.2, hardFails: [], pass: false }, qualityScore: { overall: 0.2, hardFails: [], pass: false } })
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.succeeded, true, 'schema 匹配的 fix-agent answer 可直接交付')
  assert.deepEqual(svc.store.get('nodes', 'T0.1').resultValue, { result: '结构化修复结果' }, 'resultValue 必须是对象而非 JSON 字符串')
  assert.equal(svc.store.get('nodes', 'T0.1').quality, null, '直接交付后必须清除上一轮失败质量（不得挂着旧失败分）')
  assert.equal(svc.store.get('nodes', 'T0.1').qualityScore, null, 'qualityScore 同步清除')
})

test('service: fix-agent retry_prompt 的非字符串 detail 统一序列化（不再 [object Object]）', async () => {
  const dir = mkTmpDir('cortex-fixagent-retry-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const llm = fakeLlm([JSON.stringify({ action: 'retry_prompt', detail: { reason: '重新计算', field: 'x' }, confidence: 0.8 })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['general'], quality_target: 0.8 }] })
  const task = svc.store.get('tasks', started.taskId)
  const node = svc.store.getNode(started.taskId, 'T0.1')
  const fix = await svc.fixSuggestion(node, { failureType: 'QUALITY_FAILURE' }, task)
  assert.equal(fix.action, 'retry_prompt')
  assert.equal(typeof fix.detail, 'string', '对象 detail 必须序列化为提示字符串')
  assert.match(fix.detail, /重新计算/)
  assert.match(fix.detail, /"field"/)
})

test('service: recover 在任何 fixAgent 直答/软纠偏前拦截治理否决（fail-closed）', async () => {
  const dir = mkTmpDir('cortex-recover-veto-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.config.fixAgentAuto = true
  let fixCalls = 0
  svc.fixSuggestion = async () => { fixCalls += 1; return { action: 'answer', detail: '不应被交付', agent: 'm', source: 'test' } }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['general'], quality_target: 0.8 }] })
  svc.store.append('attempts', { id: 'att-v', taskId: started.taskId, nodeId: 'T0.1', model: 'm', tier: 'L1', status: 'failed', stopReason: 'completed', gate0: { ok: false, violations: ['x'] }, failureType: 'QUALITY_FAILURE' })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'blocked_by_veto', type: 'executor', governance: { verdict: 'VETO', reason: 'tests' }, resultValue: { stale: true } })
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.succeeded, false, '治理冻结的恢复请求不得成功')
  assert.equal(r.action, 'human', '应返回人工处理指令（先解除否决）')
  assert.equal(fixCalls, 0, 'fix-agent 不得被调用（避免直答绕过）')
  const n = svc.store.getNode(started.taskId, 'T0.1')
  assert.equal(n.status, 'blocked_by_veto', '节点保持冻结状态')
  assert.deepEqual(n.resultValue, { stale: true }, '旧产出不被 complete 覆盖')
})

test('service: planAgent（/V3）——auto 拆解由最强模型规划生成；非法方案拒绝', async () => {
  const dir = mkTmpDir('cortex-planagent-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const llm = fakeLlm([JSON.stringify({ children: [{ goal: '子目标A', task_type: 'classification', capability: ['classification'], quality_target: 0.8 }, { goal: '子目标B', task_type: 'summarization', capability: ['summarization'], quality_target: 0.8 }] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '规划一个大任务', input: { t: 'x' }, profile: { task_type: 'planning', domain: 'd', complexity: 0.5, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['planning'] } }, parent)
  const plan = await svc.decompose({ task_id: started.taskId, parent_id: 'T0', auto: true, parent })
  assert.equal(plan.source, 'plan-agent', '应标记规划子 Agent 来源')
  assert.ok(plan.planner, '应记录规划模型')
  assert.equal(plan.count, 2, '规划生成 2 个子节点')
  assert.equal(plan.created[0].goal, '子目标A')
  // 非法方案（缺 goal / 非数组）→ 明确拒绝
  const svc2 = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-plan2-'), modelsFile: null })
  svc2.ctx = makeContext({ get: (n) => (n === 'llm' ? fakeLlm(['{"children":"oops"}']) : undefined) })
  const s2 = await svc2.startTask({ goal: 'g2', profile: { task_type: 'planning', complexity: 0.4, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['planning'] } }, parent)
  await assert.rejects(() => svc2.decompose({ task_id: s2.taskId, parent_id: 'T0', auto: true, parent }), /plan-agent/, '非法方案应拒绝')
})

test('service: 评测用例库 evalCasesApi（add/remove 持久化 + 默认集合并优先）', async () => {
  const svc = makeService()
  // list：内置默认全集（无用户用例）
  const list0 = await svc.evalCasesApi('list')
  assert.ok(list0.cases.length >= 5, '应有内置默认用例集')
  assert.equal(list0.userCases.length, 0)
  // add：用户用例持久化（显式 capability 不经 LLM 判断）
  const added = await svc.evalCasesApi('add', { input: '自定义输入', goal: '自定义目标', capability: ['classification'], task_type: 'classification' })
  assert.ok(added.ok && added.case.id)
  assert.equal(added.total, 1)
  assert.equal(added.case.capabilityInferred, false, '显式 capability 不标记 inferred')
  assert.ok(fs.existsSync(path.join(dirPathOf(svc), 'eval_cases.json')), '用户用例应持久化到 eval_cases.json')
  // list：用户用例置前 + 内置默认**条数完整**（不再按 capability|task_type 去重删除默认）
  const list1 = await svc.evalCasesApi('list')
  assert.equal(list1.userCases.length, 1)
  assert.equal(list1.cases[0].goal, '自定义目标')
  // 默认全集全部保留（用户添加是追加非替换——"列表条数展示不全"回归保护）
  const defaultIds = list1.defaultCases.map((c) => c.id)
  assert.equal(defaultIds.filter((id) => list1.cases.some((c) => c.id === id)).length, defaultIds.length, '添加用户用例后内置默认应全部保留（条数完整）')
  const classCases = list1.cases.filter((c) => (c.capability ?? []).includes('classification'))
  assert.equal(classCases.filter((c) => c.id === added.case.id && c.goal === '自定义目标').length, 1, '用户用例应存在（同能力默认并存）')
  // remove：删除用户用例
  const removed = await svc.evalCasesApi('remove', { id: added.case.id })
  assert.ok(removed.removed && removed.total === 0)
  assert.equal((await svc.evalCasesApi('list')).userCases.length, 0)
})

function dirPathOf(svc) {
  return svc.stateDir
}

test('service: 僵尸任务巡检 retireZombieTasks（超时无活动 → failed；活跃保留；纪律不再被抑制）', () => {
  const svc = makeService()
  // 10h 前僵尸 running（无活动）→ 应终态化
  svc.store.append('tasks', { id: 'z1', status: 'running', goal: 'z', at: new Date(Date.now() - 10 * 3600e3).toISOString(), createdAt: new Date(Date.now() - 10 * 3600e3).toISOString() })
  // 5h 前僵尸 running（无活动）→ 应终态化
  svc.store.append('tasks', { id: 'z2', status: 'running', goal: 'z', at: new Date(Date.now() - 5 * 3600e3).toISOString(), createdAt: new Date(Date.now() - 5 * 3600e3).toISOString() })
  // 活跃：2h 前创建 + 5min 前尝试（纪律窗口收窄为 15 分钟）→ 保留 running
  svc.store.append('tasks', { id: 'a1', status: 'running', goal: 'a', at: new Date(Date.now() - 2 * 3600e3).toISOString(), createdAt: new Date(Date.now() - 2 * 3600e3).toISOString() })
  svc.store.append('attempts', { id: 'att1', taskId: 'a1', nodeId: 'T0.1', status: 'complete', at: new Date(Date.now() - 5 * 60000).toISOString() })
  assert.equal(svc.retireZombieTasks(), 2, '应终态化 2 个僵尸任务（z1/z2）')
  assert.equal(svc.store.get('tasks', 'z1').status, 'failed')
  assert.equal(svc.store.get('tasks', 'z2').status, 'failed')
  assert.equal(svc.store.get('tasks', 'a1').status, 'running', '活跃任务应保留')
  // 巡检后：纪律不再被僵尸抑制（活跃 a1 仍在窗口内 → hasActive true；僵尸全部 failed）
  assert.ok(svc.hasActiveCortexTask(), '活跃任务窗口内应 true')
  // 幂等：再跑无新增
  assert.equal(svc.retireZombieTasks(), 0, '幂等（已终态跳过）')
})

test('service: 僵尸巡检区分"完成待验收超时"与"执行停滞"（stopReason 口径）', () => {
  const svc = makeService()
  const old = new Date(Date.now() - 6 * 3600e3).toISOString()
  // ① 产出完成但无人验收（实机场景：cortex_execute 后未调用 cortex_review）→ unreviewed-retired
  svc.store.append('tasks', { id: 'u1', status: 'running', goal: 'u', at: old, createdAt: old })
  svc.store.append('nodes', { id: 'T0', taskId: 'u1', parentId: null, type: 'planning', status: 'complete', goal: 'u', depth: 0 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 'u1', parentId: 'T0', type: 'executor', status: 'complete', goal: 'u', depth: 1 })
  svc.store.append('nodes', { id: 'T0.2', taskId: 'u1', parentId: 'T0', type: 'compute', status: 'complete', goal: 'u', depth: 1 })
  // ② 仍有未产出节点（停滞）→ zombie-retired
  svc.store.append('tasks', { id: 'u2', status: 'running', goal: 'u', at: old, createdAt: old })
  svc.store.append('nodes', { id: 'T0', taskId: 'u2', parentId: null, type: 'planning', status: 'decomposed', goal: 'u', depth: 0 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 'u2', parentId: 'T0', type: 'executor', status: 'pending', goal: 'u', depth: 1 })
  assert.equal(svc.retireZombieTasks(), 2)
  const t1 = svc.store.get('tasks', 'u1')
  const t2 = svc.store.get('tasks', 'u2')
  assert.equal(t1.status, 'failed', '未验收也不自动算成功（fail-closed）')
  assert.equal(t1.stopReason, 'unreviewed-retired', '产出全完成的超时任务原因=未验收')
  assert.equal(t2.stopReason, 'zombie-retired', '仍有无产出节点=执行停滞')
})

test('service: 编排纪律会话级抑制（仅本会话活跃流程压制；跨会话/遗留任务/超窗不压制）', () => {
  const svc = makeService()
  // 本会话任务：running + 5 分钟前尝试 → 会话内压制
  svc.store.append('tasks', { id: 't-same', status: 'running', sessionId: 'sess-x', goal: 'a', at: new Date(Date.now() - 60e3).toISOString(), createdAt: new Date(Date.now() - 60e3).toISOString() })
  svc.store.append('attempts', { id: 'att-x', taskId: 't-same', nodeId: 'T0.1', status: 'complete', at: new Date(Date.now() - 5 * 60000).toISOString() })
  // 其它会话任务：running + 5 分钟前尝试 → 不得压制本会话
  svc.store.append('tasks', { id: 't-other', status: 'running', sessionId: 'sess-y', goal: 'b', at: new Date(Date.now() - 60e3).toISOString(), createdAt: new Date(Date.now() - 60e3).toISOString() })
  svc.store.append('attempts', { id: 'att-y', taskId: 't-other', nodeId: 'T0.1', status: 'complete', at: new Date(Date.now() - 5 * 60000).toISOString() })
  // 无会话归属的遗留任务：running + 30 分钟前尝试 → 会话级不参与、全局窗口也超时
  svc.store.append('tasks', { id: 't-legacy', status: 'running', goal: 'c', at: new Date(Date.now() - 60e3).toISOString(), createdAt: new Date(Date.now() - 60e3).toISOString() })
  svc.store.append('attempts', { id: 'att-l', taskId: 't-legacy', nodeId: 'T0.1', status: 'complete', at: new Date(Date.now() - 30 * 60000).toISOString() })
  assert.equal(svc.hasActiveCortexTask('sess-x'), true, '本会话 5 分钟内活跃 → 压制（流程进行中不重复提示）')
  assert.equal(svc.hasActiveCortexTask('sess-other'), false, '他会话活跃流程不压制本会话（实机根因：旧会话任务致全部对话无提示）')
  assert.equal(svc.hasActiveCortexTask('sess-y'), true, '他会话步骤看自身会话 → 压制')
  assert.equal(svc.hasActiveCortexTask('sess-x', 60 * 1000), false, '窗口 1 分钟时 5 分钟前尝试 → 恢复提示（放弃流程）')
  // 无参全局：仅新数据源内置 15 分钟窗口——遗留任务 30 分钟前 → 不压制；本会话 5 分钟 → 压制
  assert.equal(svc.hasActiveCortexTask(), true, '全局口径：最近活动任务在窗口内')
})

test('service: 能力目录 capabilityApi（只增不改不删：add 幂等 + 持久化 + 目录合成）', () => {
  const svc = makeService()
  const list0 = svc.capabilityApi('list')
  assert.ok(list0.builtin.length >= 13, '应有内置能力目录')
  assert.equal(list0.custom.length, 0)
  // 添加自定义能力（中文/领域名）
  const added = svc.capabilityApi('add', { name: '医学诊断', description: '医学领域病症诊断' })
  assert.ok(added.ok && !added.existing)
  assert.equal(added.total, 1)
  assert.ok(fs.existsSync(path.join(dirPathOf(svc), 'custom_capabilities.json')), '自定义能力应持久化')
  // 重复添加幂等（不重复、不报错）
  const dup = svc.capabilityApi('add', { name: '医学诊断' })
  assert.ok(dup.ok && dup.existing && dup.total === 1, '重复添加应幂等（existing）')
  // 内置能力重复添加幂等
  const builtinDup = svc.capabilityApi('add', { name: 'classification' })
  assert.ok(builtinDup.ok && builtinDup.builtin, '内置能力重复添加应幂等（builtin 标记）')
  // 目录合成：内置 + 自定义
  const list1 = svc.capabilityApi('list')
  assert.ok(list1.capabilities.includes('医学诊断'))
  assert.ok(list1.capabilities.includes('classification'))
  // 非法：空名拒绝；无 remove/update 语义（API 仅 list/add）
  assert.throws(() => svc.capabilityApi('add', { name: '   ' }), /required/)
  assert.throws(() => svc.capabilityApi('remove', { name: 'x' }), /unknown/)
})

test('service: models.yaml 装载与 models getter 合并', () => {
  const svc = makeService()
  assert.ok(svc.models.length >= 3)
  assert.equal(svc.model('deepseek-v4-flash').tier, 'L1')
  // 官方定价折算口径（2026-08-22：flash/vision 未命中 ¥1.5/M ÷ 6.74 ≈ 0.0002226 $/1K）
  const flash = svc.model('deepseek-v4-flash')
  assert.ok(Math.abs(flash.price.inputPer1k - 0.0002226) < 1e-8, '价格应按 deepseek 官方口径折算')
  assert.ok(Math.abs(flash.price.cachedPer1k - 0.0000074) < 1e-8, '缓存命中价应取官方命中价折算')
  const pro = svc.model('deepseek-v4-pro')
  assert.ok(Math.abs(pro.price.inputPer1k - 0.0006677) < 1e-8, 'pro 价格应为官方 4.5¥/M ÷ 6.74')
  assert.ok(pro.price.inputPer1k > flash.price.inputPer1k * 2, 'pro 应显著贵于 flash')
  // 动态发现的模型仅在未静态注册时补充（模型 id 合并规则）——
  // 用非注册合成 id：默认已装载 config/models.yaml，Qwen3.5-9B-GGUF 等已被静态注册，不再走发现补充
  svc._discovered = [heuristicModelEntry('unsloth', { id: 'fresh-9B', name: 'Fresh 9B GGUF' })]
  assert.equal(svc.model('fresh-9B').tier, 'L1')
  assert.ok(svc.model('fresh-9B').discovered)
})

test('service: 策略沉淀后重载（新实例）→ matchStrategy 不抛错（Set 持久化损坏防回归）', async () => {
  const dir = mkTmpDir('cortex-pol-rel-')
  const cfg = path.resolve('config/models.yaml')
  const parent = { session: { id: 's', header: {} }, options: { model: 'deepseek-v4-flash-vision-exp' } }
  // 1) 第一实例：建任务 + 沉淀策略（带能力向量）
  const svc1 = new CortexService(makeContext(), { stateDir: dir, modelsFile: cfg })
  const started = await svc1.startTask({
    goal: '策略重载回归：输出 JSON', input: { t: 1 },
    profile: { task_type: 'struct_output', domain: 'test', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.02, capability: ['structured_extraction'], language: 'zh' }
  }, parent)
  svc1.store.append('nodes', { id: 'T0', taskId: started.taskId, parentId: null, path: 'T0', depth: 0, type: 'planning', status: 'decomposed', taskType: 'struct_output', capabilities: ['structured_extraction'], output_schema: null })
  svc1.store.append('nodes', { id: 'T0.1', taskId: started.taskId, parentId: 'T0', path: 'T0.1', depth: 1, type: 'executor', status: 'complete', taskType: 'struct_output', capabilities: ['structured_extraction'], output_schema: null, finalModel: 'Qwen3.8-9B-GGUF' })
  svc1.store.update('tasks', { ...svc1.store.get('tasks', started.taskId), status: 'succeeded' })
  svc1.settlePolicy({ task_id: started.taskId, parent })
  // 2) 重载（新实例 = 模拟重启）：从磁盘读策略 —— 此前 vector 含 Set 序列化为 {} 导致匹配抛"object is not iterable"
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: cfg })
  const m = svc2.matchStrategy(buildFingerprint({
    task_type: 'struct_output', domain: 'test', complexity: 0.3, risk: 0.2,
    capability: ['structured_extraction'], language: 'zh', input_tokens: 100, expected_output_tokens: 50
  }))
  assert.ok(m && typeof m.similarity === 'number', '重载后策略匹配应正常工作（不抛错）')
  assert.ok(m.similarity > 0.5, '同画像应命中高相似度')
})

test('service: 全对话自动结算（settleSessionUsage 增量记账 kind=conversation，不依赖工具调用）', () => {
  const dir = mkTmpDir('cortex-settle-')
  let tu = { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 }
  const agents = { list: () => [{ session: { id: 'sess-1' }, options: { model: 'deepseek-v4-flash-vision-exp' } }] }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'agents' ? agents : n === 'sessionProjections' ? proj : undefined) }
  // 首轮：会话累计（真实投影 → estimated=false，官方价计费）
  assert.equal(svc.settleSessionUsage(), 1)
  let usages = svc.store.query('usage', (u) => u.kind === 'conversation')
  assert.equal(usages.length, 1)
  assert.equal(usages[0].role, 'A')
  assert.equal(usages[0].estimated, false)
  assert.equal(usages[0].tokens.input, 150, 'input = uncached + cacheRead')
  assert.equal(usages[0].tokens.output, 10)
  assert.equal(usages[0].tokens.cached, 50)
  assert.ok(usages[0].cost > 0, '按官方价计费')
  // 增量：投影推进 → 只记增量（不重复）
  tu = { uncachedInputTokens: 160, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 }
  assert.equal(svc.settleSessionUsage(), 1)
  const last = svc.store.query('usage', (u) => u.kind === 'conversation').at(-1)
  assert.equal(last.tokens.input, 70, '增量 input = (160+60)-(150+50)=70')
  assert.equal(last.tokens.output, 10)
  // 无变化 → 不记
  assert.equal(svc.settleSessionUsage(), 0)
})

test('service: 嵌套投影 {totals}（真实宿主形态）采到 output', () => {
  const dir = mkTmpDir('cortex-proj-')
  // 真实宿主 stateOf('tokenUsage') 返回嵌套 { totals: { uncachedInputTokens, outputTokens, cacheReadTokens, cacheWriteTokens }, last }
  let tu = { totals: { uncachedInputTokens: 100, outputTokens: 40, cacheReadTokens: 50, cacheWriteTokens: 10 }, last: null }
  const agents = { list: () => [{ session: { id: 'sess-proj' }, options: { model: 'deepseek-v4-flash-vision-exp' } }] }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'agents' ? agents : n === 'sessionProjections' ? proj : undefined) }
  assert.equal(svc.settleSessionUsage(), 1)
  const u = svc.store.query('usage', (u) => u.kind === 'conversation').at(-1)
  assert.equal(u.estimated, false, '真实投影应标 estimated=false')
  assert.equal(u.tokens.input, 160, 'input = uncached(100) + cacheRead(50) + cacheWrite(10)（计费输入总量）')
  assert.equal(u.tokens.output, 40, '嵌套投影 outputTokens 应被采集（此前读扁平 tu.uncachedInputTokens 恒 0）')
  assert.equal(u.tokens.cached, 60, 'cached = cacheRead(50) + cacheWrite(10)')
})

test('service: recordAToolCall 嵌套投影采到 output', () => {
  const dir = mkTmpDir('cortex-atcproj-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const tu = { totals: { uncachedInputTokens: 200, outputTokens: 60, cacheReadTokens: 30, cacheWriteTokens: 5 } }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'sessionProjections' ? proj : undefined) }
  svc.recordAToolCall({ session: { id: 's-atc' }, options: {} }, 'start', { taskId: 't' }, 'task t')
  const rec = svc.store.query('usage', () => true).at(-1)
  assert.equal(rec.estimated, false, '投影命中 → estimated=false')
  assert.equal(rec.role, 'A')
  assert.equal(rec.tokens.output, 60, 'recordAToolCall 从嵌套投影采到 output（此前恒 0，A 成本漏计输出）')
  assert.equal(rec.tokens.input, 235, 'input = uncached(200) + cacheRead(30) + cacheWrite(5)（计费输入总量）')
})

test('service: settle 独立链——工具调用明细后 conversation 仍记账（共享链回归保护）', () => {
  const dir = mkTmpDir('cortex-settle2-')
  // 同会话投影推进：先 recordAToolCall（吃掉 A 链增量）→ settle 必须仍能记 conversation
  let tu = { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 }
  const agents = { list: () => [{ session: { id: 'sess-x' }, options: { model: 'deepseek-v4-flash-vision-exp' } }] }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'agents' ? agents : n === 'sessionProjections' ? proj : undefined) }
  // 工具调用记账（recordAToolCall 走 _aUsageCache 链，模拟真实工具轮次）
  svc.recordAToolCall({ options: { model: 'deepseek-v4-flash-vision-exp' }, agent: { session: { id: 'sess-x' }, options: { model: 'deepseek-v4-flash-vision-exp' } } }, 'start', {}, 'task t')
  // 投影推进后 settle：必须记 conversation（独立 _settleCache 不共享）——旧共享链此处 diff=0 丢记录
  tu = { uncachedInputTokens: 200, outputTokens: 20, cacheReadTokens: 80, cacheWriteTokens: 0 }
  assert.equal(svc.settleSessionUsage(), 1, '工具明细后 settle 仍应记账（独立差分链）')
  const conv = svc.store.query('usage', (u) => u.kind === 'conversation')
  assert.equal(conv.length, 1)
  assert.equal(conv[0].sessionId, 'sess-x', 'conversation 应带 sessionId（会话级去重键）')
  assert.ok(conv[0].tokens.input > 0, '应记投影增量')
})

test('kpi: 会话级去重——有 conversation 总账的会话 A 成本不双计（明细仅事件流）', async () => {
  const { globalKpi, aAggregateOf } = await import('../lib/engine/kpi.js')
  const usage = [
    // 会话 1：conversation 总账 $1 + 工具明细 $3（同会话）→ A 成本取总账 $1
    { role: 'A', kind: 'conversation', sessionId: 's1', cost: 1, tokens: { input: 1000, output: 100 } },
    { role: 'A', kind: 'start', sessionId: 's1', cost: 3, tokens: { input: 3000, output: 300 } },
    { role: 'A', kind: 'review', sessionId: 's1', cost: 2, tokens: { input: 2000, output: 200 } },
    // 会话 2：无 conversation（历史）→ 明细 Σ 兜底 $5
    { role: 'A', kind: 'decompose', sessionId: 's2', cost: 5, tokens: { input: 5000, output: 500 } },
    // 子模型：独立计入
    { role: 'B', kind: 'execute', sessionId: 's2', cost: 0.01, tokens: { input: 100, output: 10 } }
  ]
  const agg = aAggregateOf(usage)
  assert.ok(Math.abs(agg.aCost - (1 + 5)) < 1e-9, `A 成本 = 会话1总账 $1 + 会话2明细 $5（实际 ${agg.aCost}）`)
  // B5：aCalls 只计 A 工具调用（conversation 是 settle 记账行非调用——supervisorLeverage 防稀释）
  assert.equal(agg.aCalls, 3, 'A 调用数 = 明细行（start+review+decompose），conversation 总账不计调用')
  assert.ok(Math.abs(agg.aTokens - (1100 + 5500)) < 1e-9, 'token 同口径去重')
})

test('service: A 调用成本按 deepseek 缓存语义折价（85% 命中 cachedPer1k，不再全价高估）', () => {
  assert.equal(A_CACHE_HIT_RATIO, 0.85)
  // 投影累计 → 差分得本次调用增量（无历史=累计）
  assert.deepEqual(diffOfUsage(null, { input: 100, output: 5, cached: 90 }), { input: 100, output: 5, cached: 90 })
  assert.deepEqual(diffOfUsage({ input: 100, output: 5, cached: 90 }, { input: 150, output: 9, cached: 135 }), { input: 50, output: 4, cached: 45 })
  assert.deepEqual(diffOfUsage({ input: 200, output: 5, cached: 90 }, { input: 150, output: 9, cached: 135 }), { input: 0, output: 4, cached: 45 }, '投影回退（压缩等）按 0 计')
  const model = { price: { inputPer1k: 0.0011, outputPer1k: 0.004, cachedPer1k: 0.0002 } }
  const input = 456108
  // 全价（旧口径）：$0.5017；折价后 ≈ 456108×0.85×0.0002/1k + 456108×0.15×0.0011/1k ≈ 0.1527
  const full = (input / 1000) * 0.0011
  const cost = estimateACost({ input, output: 0, cached: 0 }, model)
  assert.ok(cost < full * 0.45, `折价后应显著小于全价（${cost.toFixed(4)} < ${(full * 0.45).toFixed(4)}）`)
  assert.ok(Math.abs(cost - 0.1527) < 0.02, `折价估算应 ≈0.1527（实际 ${cost.toFixed(4)}）`)
  // 真实 cached 上报：按真实值拆分
  const real = estimateACost({ input: 100000, output: 500, cached: 90000 }, model)
  assert.ok(Math.abs(real - ((90000 / 1000) * 0.0002 + (10000 / 1000) * 0.0011 + (500 / 1000) * 0.004)) < 1e-9, '上报 cached 时按真实拆分')
  // 输出计费（单位：元/1K → 注意 /1000）
  const out = estimateACost({ input: 1000, output: 2000, cached: 0 }, model)
  assert.ok(Math.abs(out - ((850 / 1000) * 0.0002 + (150 / 1000) * 0.0011 + (2000 / 1000) * 0.004)) < 1e-9)
  // 官方峰谷：高峰 ×2、周末全天谷价（1 倍）
  assert.equal(estimateACost({ input: 1000, output: 0, cached: 0 }, model, true), estimateACost({ input: 1000, output: 0, cached: 0 }, model, false) * 2, '高峰时段 ×2')
  const wkPeak = new Date('2026-08-21T10:00:00') // 周五 10:00 → 高峰
  const wkOff = new Date('2026-08-21T13:00:00') // 周五 13:00 → 谷
  const wn = new Date('2026-08-22T10:00:00') // 周六 10:00 → 谷价
  assert.equal(isPeakNow(wkPeak), true, '工作日高峰应判定 true')
  assert.equal(isPeakNow(wkOff), false)
  assert.equal(isPeakNow(wn), false, '周末全天谷价')
})

test('service: disabled 模型不得作为工具模型/评估器被调用', () => {
  const cfg = path.resolve('config/models.yaml')
  const svc = makeService()
  const env = { mode: 'balanced', degraded: false }
  // 1) force_models 指定禁用模型 → 拒绝
  svc.setModelEnabled('deepseek-v4-flash', false)
  const node = { id: 'T0.1', taskType: 'x', capabilities: ['general'], risk: 0.5, quality_requirement: 0.7, expected_output_tokens: 100 }
  assert.throws(() => svc.routeNodeOne(node, env, { force_models: ['deepseek-v4-flash'] }, null), /已禁用/, 'force_models 禁用模型应拒绝')
  // 2) defaultExecutorModel 偏好为禁用 → 回退正常路由（不选禁用）
  const svc2 = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-svc2-'), modelsFile: cfg, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  svc2.setModelEnabled('Qwen3.8-9B-GGUF', false)
  const r = svc2.routeNodeOne(node, env, {}, { profile: {} })
  assert.notEqual(r.decision.chosen, 'Qwen3.8-9B-GGUF', '禁用的工具模型偏好不得采用')
  assert.equal(r.decision.mode, 'balanced', '回退到正常路由（balanced）')
  // 3) 评估器选择排除禁用模型（flash 禁用 → 选 active 小模型）
  svc2.setModelEnabled('deepseek-v4-flash', false)
  svc2.setModelEnabled('Qwen3.8-9B-GGUF', true)
  svc2.setModelEnabled('lmstudio-community/Qwen3.8-27B-GGUF', false)
  svc2.setModelEnabled('deepseek-v4-flash-vision-exp', false)
  const evaluator = svc2.activeEvaluatorModel()
  assert.ok(evaluator && evaluator.status === 'active', '评估器必须是 active 模型')
  assert.notEqual(evaluator.id, 'deepseek-v4-flash', '禁用模型不得当选评估器')
  // 4) recordAToolCall 无 meter 时回退 label 估算且不抛错
  const usageBefore = svc2.store.query('usage', () => true).length
  svc2.recordAToolCall({ session: { id: 's', header: {} }, options: {} }, 'start', { taskId: 't' }, 'task t')
  const usage = svc2.store.query('usage', () => true)
  assert.equal(usage.length, usageBefore + 1)
  const rec = usage.at(-1)
  assert.equal(rec.role, 'A')
  assert.equal(rec.estimated, true, '无 tokenMeter 时应标注 estimated')
  assert.ok(rec.tokens.input >= 1)
})

test('service: recordAToolCall tokenMeter.totalTokens 兜底——真实重放计量标 estimated=false', () => {
  const dir = mkTmpDir('cortex-atc-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // 无 sessionProjections；tokenMeter 仅返回 totalTokens（重放计量，无 usage/output 拆分）
  const meter = { measure: () => ({ baseline: { kind: 'replay' }, totalTokens: 12000 }) }
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'tokenMeter' ? meter : undefined) }
  svc.recordAToolCall({ session: { id: 's', header: {} }, options: {} }, 'start', { taskId: 't' }, 'task t')
  const rec = svc.store.query('usage', () => true).at(-1)
  assert.equal(rec.role, 'A')
  assert.equal(rec.estimated, false, 'tokenMeter.totalTokens 是真实会话重放计量（非 label 估算），不得标 estimated')
  assert.equal(rec.tokens.input, 12000, '重放计量 totalTokens 计入 input')
})

test('service: discoverModels 复用 DSH llm 目录（listProviders/listModels）', async () => {
  const dir = mkTmpDir('cortex-disc-')
  // 发现目标用非注册合成 id：默认已装载 config/models.yaml，Qwen3.5-9B-GGUF 等已被静态注册，
  // 不再属于"待发现新模型"（否则 discoverModels 全部跳过、discovered.length 恒 0）
  const llm = {
    listProviders: () => [{ id: 'unsloth' }, { id: 'deepseek-official' }],
    listModels: (provider) => provider === 'unsloth'
      ? [{ id: 'fresh-9B', name: 'Fresh 9B GGUF' }, { id: 'fresh-27B', name: 'Fresh 27B GGUF' }]
      : [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }]
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile: null })
  const discovered = await svc.discoverModels()
  assert.equal(discovered.length, 2, '静态已注册的 deepseek-v4-pro 不应重复发现')
  assert.ok(discovered.some((d) => d.id === 'fresh-9B'))
  assert.ok(svc.models.some((m) => m.id === 'fresh-27B'))
  const q27 = svc.model('fresh-27B')
  assert.ok(q27.discovered, '发现条目应带 discovered 标记')
  assert.equal(q27.tier, 'L2')
})

test('service: heuristicModelEntry 启发式归类', () => {
  const local = heuristicModelEntry('unsloth', { id: 'Qwen3.8-9B-GGUF', name: 'Qwen 9B' })
  assert.equal(local.tier, 'L1')
  assert.ok(local.price.inputPer1k < 0.00001, '本地推理价格应显著低于云')
  const big = heuristicModelEntry('unsloth', { id: 'lmstudio-community/Qwen3.8-27B-GGUF', name: 'Qwen 27B' })
  assert.equal(big.tier, 'L2')
  assert.ok(big.latencyP95Ms >= local.latencyP95Ms, '27B 延迟不低于 9B')
  const pro = heuristicModelEntry('deepseek-official', { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' })
  // 静态注册表优先时该条目不合并；此断言只验证启发式本身
  assert.equal(heuristicModelEntry('deepseek-official', { id: 'custom-reasoning-model', name: 'Custom Reasoning XL' }).tier, 'L3')
  assert.ok(pro.pricing === undefined || pro.price.inputPer1k > 0)
})

test('service: dependencyLevels DAG 分层与环保护', () => {
  const nodes = [
    { id: 'A', depends_on: [] },
    { id: 'B', depends_on: ['A'] },
    { id: 'C', depends_on: ['A'] },
    { id: 'D', depends_on: ['B', 'C'] }
  ]
  const levels = dependencyLevels(nodes)
  assert.deepEqual(levels.map((l) => l.map((n) => n.id)), [['A'], ['B', 'C'], ['D']])
  // 环：不挂死，最后层兜底
  const cyclic = dependencyLevels([{ id: 'X', depends_on: ['Y'] }, { id: 'Y', depends_on: ['X'] }])
  assert.equal(cyclic.length, 1)
  assert.equal(cyclic[0].length, 2)
})

test('service: settlePool 有限并发且全部收集', async () => {
  let active = 0
  let peak = 0
  const thunks = Array.from({ length: 10 }, (_, i) => async () => {
    active++
    peak = Math.max(peak, active)
    await new Promise((r) => setTimeout(r, 10))
    active--
    return i
  })
  const results = await settlePool(thunks, 3)
  assert.equal(results.length, 10)
  assert.ok(peak <= 3, `并发峰值应 ≤3，实际 ${peak}`)
  assert.deepEqual(results.slice(0, 3), [0, 1, 2])
})

test('service: pendingLeafCount 只计未完成叶子', () => {
  const svc = makeService()
  const taskId = 't1'
  svc.store.append('tasks', { id: taskId, status: 'running', goal: 'g', profile: {}, fingerprint: {}, budget: null })
  const addNode = (id, status, type = 'executor') => svc.store.append('nodes', { id, taskId, parentId: id === 'T0' ? null : 'T0', path: id, depth: id === 'T0' ? 0 : 1, goal: id, taskType: 'x', type, status, quality_requirement: 0.9, risk: 0.5, output_schema: null, tool_allow: null, depends_on: [] })
  addNode('T0', 'decomposed', 'planning')
  addNode('T0.1', 'complete')
  addNode('T0.2', 'failed')
  addNode('T0.3', 'pending')
  assert.equal(pendingLeafCount(svc.store, taskId), 2)
})

test('service: buildSuggestedTree 策略跳层建议', () => {
  const policy = {
    decomposition_pattern: [{ id: 'T0.1', task_type: 'split', depth: 1 }, { id: 'T0.1.1', task_type: 'extract', depth: 2 }],
    node_policies: [{ node_type: 'split', capability: ['general'], quality_target: 0.85 }],
    quality_rules: { target: 0.9 }
  }
  const tree = buildSuggestedTree(policy)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].task_type, 'split')
  assert.equal(tree[0].quality_target, 0.85)
  assert.deepEqual(tree[0].capability, ['general'])
  assert.equal(buildSuggestedTree({ decomposition_pattern: [] }), null)
})

test('service: evaluate 评测闭环（mock 失败路径 → 记录 + 无画像回写）', async () => {
  const svc = makeService()
  // mock ctx.get('subagents')：start 立即失败
  let subagents = null
  const ctx = makeContext({ get: (n) => (n === 'subagents' ? subagents : undefined) })
  svc.ctx = ctx
  subagents = {
    start: async () => ({
      result: Promise.resolve({ stopReason: 'error', structured: undefined, output: [], diagnostic: 'mock' }),
      dispose: async () => {},
      localAgent: undefined,
      id: 'm'
    })
  }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await svc.evaluate({
    cases: [{ input: 'text-1', goal: '分类', task_type: 'classification' }, { input: 'text-2', goal: '分类', task_type: 'classification' }],
    models: ['deepseek-v4-flash'],
    task_type: 'classification'
  }, parent)
  assert.equal(out.models.length, 1)
  assert.equal(out.models[0].modelId, 'deepseek-v4-flash')
  assert.equal(out.models[0].cases.length, 2)
  assert.equal(out.models[0].cases[0].status, 'failed')
  assert.equal(out.models[0].successRate, 0)
  // 评测记录持久化
  assert.equal(svc.store.query('evaluations', () => true).length, 1)
})

test('service: evaluate 复合用例按能力拆分（一条含多能力 → 每个能力独立子任务评分）', async () => {
  const svc = makeService()
  let subagents = null
  const ctx = makeContext({ get: (n) => (n === 'subagents' ? subagents : undefined) })
  svc.ctx = ctx
  subagents = {
    start: async () => ({
      result: Promise.resolve({ stopReason: 'error', structured: undefined, output: [], diagnostic: 'mock' }),
      dispose: async () => {},
      localAgent: undefined,
      id: 'm'
    })
  }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 复合用例：capability 含 2 个能力 → 拆 2 个子任务；单能力用例 → 1 个
  const out = await svc.evaluate({
    cases: [
      { id: 'composite', input: '合同分析', capability: ['document_analysis', 'planning'] },
      { id: 'single', input: '分类文本', capability: ['classification'] }
    ],
    models: ['deepseek-v4-flash'],
    task_type: 'contract'
  }, parent)
  assert.equal(out.models.length, 1)
  const results = out.models[0].cases
  // 复合拆 2（document_analysis/planning 各一条）+ 单能力 1 = 3
  assert.equal(results.length, 3, `复合用例应拆分（3=2+1；实际 ${results.length}）`)
  const compCaps = results.filter((r) => r.caseId.startsWith('composite')).map((r) => r.capability).sort()
  assert.deepEqual(compCaps, ['document_analysis', 'planning'], '复合子任务应归属各自能力')
  const single = results.filter((r) => r.caseId === 'single')
  assert.equal(single.length, 1)
  assert.equal(single[0].capability, 'classification')
  // 全部 mock 失败（无 LLM）→ 每条 failed，capStats 按能力分组（total 分别计）
  const capStats = out.models[0].capStats ?? {}
  assert.ok(capStats.document_analysis || capStats.planning, 'capStats 应按能力分组（复合拆分后）')
})

test('service: updateModelProfile 回写画像（EMA 平滑 + 持久化）', () => {
  const svc = makeService()
  // 小样本（1 例）：alpha=0.2；质量 0.92 → 0.912，成功率 0.995 → 0.986（平滑，不一次拔高/否定）
  const updated = svc.updateModelProfile('deepseek-v4-flash', 'classification', 0.88, 0.95, 0.001, 2000, 1)
  assert.ok(updated.updated)
  assert.equal(svc.model('deepseek-v4-flash').profiles.classification, 0.912)
  assert.equal(svc.model('deepseek-v4-flash').successRate, 0.986)
  // 持久化存在（profile_overrides.json）
  const overridesFile = path.join(svc.stateDir, 'profile_overrides.json')
  assert.ok(fs.existsSync(overridesFile), '画像回写应持久化到 profile_overrides.json')
  // 重启恢复：新实例装载持久化画像（模型智能闭环跨重启成立）
  const svc2 = new CortexService(makeContext(), { stateDir: svc.stateDir, modelsFile: null })
  assert.equal(svc2.model('deepseek-v4-flash').profiles.classification, 0.912)
  assert.equal(svc2.model('deepseek-v4-flash').successRate, 0.986)
  // 成功率 0（完全不可用）也应回写：EMA 拉低成功率 → 路由惩罚生效
  const failUpdated = svc2.updateModelProfile('deepseek-v4-flash', 'classification', 0, 0, 0.001, 2000, 2)
  assert.ok(failUpdated.updated)
  assert.ok(svc2.model('deepseek-v4-flash').successRate < 0.986, '成功率应被负面信号拉低')
})

test('service: excludeModels 排除列表（9B 只保留 Qwen3.8-9B-GGUF）', () => {
  const dir = mkTmpDir('cortex-excl-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), {
    stateDir: dir, modelsFile,
    excludeModels: ['empero-ai/Qwythos-9B-GGUF', 'deepseek-v4-pro']
  })
  assert.equal(svc.model('empero-ai/Qwythos-9B-GGUF'), null, '被排除模型不应存在')
  assert.equal(svc.model('deepseek-v4-pro'), null)
  assert.ok(svc.model('Qwen3.8-9B-GGUF'), '首选 9B 保留')
  assert.ok(svc.model('deepseek-v4-flash'))
  // 动态发现同样过滤排除项
  const llm = {
    listProviders: () => [{ id: 'unsloth' }],
    listModels: () => [{ id: 'empero-ai/Qwythos-9B-GGUF' }, { id: 'Qwen3.8-9B-GGUF' }]
  }
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  return svc.discoverModels().then((discovered) => {
    assert.equal(discovered.length, 0, '已静态注册的 Qwen3.8-9B-GGUF 与排除项都不应新增')
  })
})

test('service: 任务输入传播到叶子节点（chat 执行器提示词必需）', async () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { feedback: ['好评', '差评'] }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.02 } }, parent)
  // 子节点未显式给 input → 继承任务输入
  const d = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['classification'] }, { goal: 'b', task_type: 'x', capability: ['structured_extraction'], input: '显式输入' }] })
  assert.equal(d.parentId, 'T0', '返回须携带 parentId（此前工具 render 恒 fallback T0）')
  // 非根父节点：返回 parentId 须反映真实父节点（不落回 T0）——工具拆解非根节点文案准确性
  svc.decompose({ task_id: started.taskId, parent_id: 'T0.1', children: [{ goal: 'c', task_type: 'x', capability: ['classification'] }] })
  assert.equal(svc.store.children(started.taskId, 'T0.1').length, 1, '非根父节点拆解应挂在其下')
  const n1 = svc.store.get('nodes', 'T0.1')
  assert.deepEqual(n1.input, { feedback: ['好评', '差评'] }, '子节点应继承任务输入')
  const n2 = svc.store.get('nodes', 'T0.2')
  assert.equal(n2.input, '显式输入', '子节点显式 input 覆盖任务输入')
})


test('service: 模型偏好 setModelPreference——持久化/重启恢复/路由优先（>config 默认，<force）', async () => {
  const dir = mkTmpDir('cortex-prefm-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  const r = svc.setModelPreference('deepseek-v4-flash-vision-exp')
  assert.equal(r.modelId, 'deepseek-v4-flash-vision-exp')
  // 实测发现的缺陷：_preferredModel 存字符串 → preferredModelId() 取 .modelId 恒 null；
  // 必须与持久化记录同形（{modelId, at}）——同进程内 GET/路由应立即可见
  assert.equal(svc.preferredModelId(), 'deepseek-v4-flash-vision-exp', '设置后同进程应立即可读')
  assert.ok(fs.existsSync(path.join(dir, 'model_preference.json')), '偏好应持久化')
  // 重启恢复
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  assert.equal(svc2.preferredModelId(), 'deepseek-v4-flash-vision-exp', '重启后偏好应恢复')
  // 路由优先：能力匹配 + 质量<0.9 → chosen=偏好模型（高于 config 默认）
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc2.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc2.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['document_analysis'], quality_target: 0.85 }] })
  const res1 = await svc2.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res1.results[0].decision.chosen, 'deepseek-v4-flash-vision-exp', '偏好模型应优先（preferred-session）')
  assert.equal(res1.results[0].decision.mode, 'preferred-session')
  // 清除 → 回退 config 默认（Qwen capability 无 document_analysis → 动态路由）
  svc2.setModelPreference(null)
  assert.equal(svc2.preferredModelId(), null)
  const res2 = await svc2.execute({ task_id: started.taskId, node_ids: ['T0.1'], force_models: ['deepseek-v4-flash'] }, parent)
  assert.equal(res2.results[0].decision.mode, 'forced', 'force 仍最优先')
})
test('service: 偏好文案解析（低成本模型 + 缓存）与主模型选型仲裁（未选到/多个）', async () => {
  const modelsFile = path.resolve('config/models.yaml')
  // ① 解析：一次低成本模型调用 → 能力标签；写回偏好记录（跨重启缓存）、按 kind 记账
  const dir1 = mkTmpDir('cortex-pref-parse-')
  const svc = new CortexService(makeContext(), { stateDir: dir1, modelsFile })
  const llm = fakeLlm([JSON.stringify({ capabilities: ['image_analysis', 'document_analysis'] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  svc.setModelPreference('Qwen3.8-9B-GGUF', '图文混排：图片描述与文档理解')
  const first = await svc.parsePreferenceCapabilities('图文混排：图片描述与文档理解')
  assert.deepEqual(first.caps, ['image_analysis', 'document_analysis'], '文案解析为能力标签')
  assert.equal(first.cached, false)
  assert.equal(llm.calls.length, 1, '解析调用低成本模型一次')
  assert.ok(svc.store.query('usage', (u) => u.kind === 'preference-parse').length === 1, '解析调用应记账（kind=preference-parse）')
  const persisted = JSON.parse(fs.readFileSync(path.join(dir1, 'model_preference.json'), 'utf8'))
  assert.deepEqual(persisted.parsed.caps, ['image_analysis', 'document_analysis'], '解析结果持久化在偏好记录中（跨重启缓存）')
  // ② 缓存命中：同文案不再调用模型
  const second = await svc.parsePreferenceCapabilities('图文混排：图片描述与文档理解')
  assert.equal(second.cached, true)
  assert.equal(llm.calls.length, 1, '同文案不重复解析（缓存命中）')
  // 跨重启：新实例从文件恢复解析缓存
  const svcRestart = new CortexService(makeContext(), { stateDir: dir1, modelsFile })
  assert.deepEqual(svcRestart.preferenceParseView().caps, ['image_analysis', 'document_analysis'], '跨重启恢复解析缓存')
  assert.equal(svcRestart.preferenceParseView().stale, false)
  // ③ 解析出的能力标签进入偏好签名（路由优先匹配具备该能力的候选）
  const started = await svc.startTask({ goal: '图文混排内容整理', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'media', complexity: 0.3, risk: 0.2, quality_requirement: 0.95, budget_limit: 0.1, capability: ['document_analysis'] } }, { session: { id: 's1', header: {} }, options: {} })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '整理图文内容并输出描述', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.95 }] })
  const d = svc.routeNodeOne(svc.store.getNode(started.taskId, 'T0.1'), { mode: 'balanced', mqcThreshold: svc.config.mqcThreshold }, {}, svc.store.get('tasks', started.taskId))
  assert.ok(['model', 'capability', 'text'].includes(d.decision.prefBoost), `解析能力/文案应产生偏好命中（实际 ${d.decision.prefBoost}）`)
  assert.equal(d.decision.chosen, 'deepseek-v4-flash-vision-exp', '具备解析出的图像能力 → 该候选优先')

  // ④ 主模型选型仲裁：词元近似"有多个"（ambiguous）或多个命中之间需定夺 → 主模型按文案+能力选择
  const dir2 = mkTmpDir('cortex-pref-arb-')
  const svc2 = new CortexService(makeContext(), { stateDir: dir2, modelsFile })
  const llm2 = fakeLlm([JSON.stringify({ model: 'deepseek-v4-pro', why: '偏好文案要求强推理' })])
  svc2.ctx = makeContext({ get: (n) => (n === 'llm' ? llm2 : undefined) })
  svc2.config.preferenceArbitration = true
  // 偏好状态直接注入（本用例只验证仲裁路径；setModelPreference 的解析行为已在上面覆盖）
  svc2._preferredModel = { modelId: 'Qwen3.8-9B-GGUF', reason: '按偏好文案选定模型', at: new Date().toISOString() }
  const parent = { session: { id: 's2', header: {} }, options: {} }
  const node = { id: 'T0.1', taskType: 'document_analysis', capabilities: ['document_analysis'], goal: '按偏好文案选定模型', risk: 0.3, quality_requirement: 0.8 }
  const ranked = [
    { model: 'deepseek-v4-pro', score: 0.5, quality: 0.8, costPerCall: 0.01 },
    { model: 'Qwen3.8-9B-GGUF', score: 0.5, quality: 0.8, costPerCall: 0.001 }
  ]
  const decision = { nodeId: 'T0.1', chosen: 'Qwen3.8-9B-GGUF', mode: 'balanced', preferenceAmbiguous: true, preferenceCandidates: ['deepseek-v4-pro', 'Qwen3.8-9B-GGUF'] }
  const out = await svc2.applyPreferenceArbitration({ id: 't-none', profile: {} }, node, decision, ranked, parent)
  assert.equal(out.chosen, 'deepseek-v4-pro', '主模型仲裁结果生效（覆盖词元结果的并列）')
  assert.equal(out.preferenceArbitrated?.by, svc2.preferenceArbiterModel(parent)?.id ?? out.preferenceArbitrated?.by)
  assert.equal(llm2.calls.length, 1, '主模型仲裁调用一次')
  assert.ok(svc2.store.query('usage', (u) => u.kind === 'preference-pick').length === 1, '仲裁调用记账（kind=preference-pick）')
  // 缓存：同文案 × 同候选集不再问主模型
  const reasonText = '按偏好文案选定模型'
  const r1 = await svc2.arbitratePreferenceChoice({ node, reason: reasonText, candidates: ranked, parent })
  const r2 = await svc2.arbitratePreferenceChoice({ node, reason: reasonText, candidates: ranked, parent })
  assert.equal(r1.cached, true, '前面 applyPreferenceArbitration 已缓存该组合')
  assert.equal(r2.cached, true, '同文案 × 同候选集 → 缓存命中（不重复花主模型的钱）')
  assert.equal(llm2.calls.length, 1, '缓存命中不再调用模型')
  // 关闭开关 → 不仲裁（零额外成本）
  svc2.config.preferenceArbitration = false
  const off = await svc2.applyPreferenceArbitration({ id: 't-none', profile: {} }, node, { ...decision }, ranked, parent)
  assert.equal(off.preferenceArbitrated, undefined, '开关关闭 → 不触发仲裁')
  // 未标记（词元近近似唯一命中/生效）→ 不触发（零额外成本）
  svc2.config.preferenceArbitration = true
  const plain = await svc2.applyPreferenceArbitration({ id: 't-none', profile: {} }, node, { nodeId: 'T0.1', chosen: 'Qwen3.8-9B-GGUF' }, ranked, parent)
  assert.equal(plain.preferenceArbitrated, undefined, '无需仲裁时不调用主模型')
  assert.equal(llm2.calls.length, 1, '未触发仲裁不产生模型调用')
})

test('service: 偏好内容——内容覆盖采用/未覆盖回退（prefSkip 审计）/旧格式兼容', async () => {
  const dir = mkTmpDir('cortex-prefreason-')
  const modelsFile = path.resolve('config/models.yaml')
  // 纯函数：覆盖度判定（场景被偏好内容描述 → 高；无关合同 → 低）
  assert.ok(prefReasonCoverage('文档分析与图片描述', '文档分析与图片描述：分析图片内容') >= PREFERENCE_REASON_COVERAGE, '相同场景应覆盖')
  assert.ok(prefReasonCoverage('文档分析与图片描述', '审查合同条款合法性') < PREFERENCE_REASON_COVERAGE, '无关场景不应覆盖')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  const r = svc.setModelPreference('deepseek-v4-flash-vision-exp', '文档分析与图片描述')
  assert.equal(r.reason, '文档分析与图片描述')
  assert.equal(svc.preferredModelId(), 'deepseek-v4-flash-vision-exp', '设置后同进程立即可读')
  assert.equal(svc.preferenceReason(), '文档分析与图片描述', '偏好内容同进程可读')
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'model_preference.json'), 'utf8')).reason, '文档分析与图片描述', '偏好内容应持久化')
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 场景①：任务场景被偏好内容覆盖 → 采用偏好（preferred-session）
  const s1 = await svc.startTask({ goal: '图片分析', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'media', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc.decompose({ task_id: s1.taskId, parent_id: 'T0', children: [{ goal: '文档分析与图片描述：分析图片内容并输出描述', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.8 }] })
  const r1 = await svc.execute({ task_id: s1.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(r1.results[0].decision.mode, 'preferred-session')
  assert.equal(r1.results[0].decision.chosen, 'deepseek-v4-flash-vision-exp')
  // 场景②：任务场景与偏好内容不相关 → 不采用偏好，且决策带未覆盖审计（prefSkip）
  const s2 = await svc.startTask({ goal: '合同审查', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'legal', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: '提取合同条款要点', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.8 }] })
  const r2 = await svc.execute({ task_id: s2.taskId, node_ids: ['T0.1'] }, parent)
  assert.notEqual(r2.results[0].decision.mode, 'preferred-session', '内容未覆盖不应采用偏好')
  assert.ok(String(r2.results[0].decision.prefSkip ?? '').includes('not covered'), '应带未覆盖审计')
  // 场景②'（新口径）：内容覆盖但**能力不匹配** → **不强行采用**偏好模型（模型偏好是"能力匹配的一种场景"，
  // 不绕过能力匹配）；决策带 capability mismatch 审计，改由能力匹配选出可用模型；
  // 且录入文案**仍然参与选型**（把候选里具备"图像分析"能力的模型排在前面）。
  svc.setModelPreference('Qwen3.8-9B-GGUF', '图像分析与图片描述')
  const s2b = await svc.startTask({ goal: '图片分析', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'media', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc.decompose({ task_id: s2b.taskId, parent_id: 'T0', children: [{ goal: '查看图片并描述内容', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.8 }] })
  const r2b = await svc.execute({ task_id: s2b.taskId, node_ids: ['T0.1'] }, parent)
  assert.notEqual(r2b.results[0].decision.mode, 'preferred-session', '能力不匹配不得强行采用偏好模型')
  assert.notEqual(r2b.results[0].decision.chosen, 'Qwen3.8-9B-GGUF', '偏好模型不具备所需能力 → 不派给它')
  assert.ok(String(r2b.results[0].decision.prefSkip ?? '').includes('capability mismatch'), '应带能力不匹配审计')
  assert.ok(r2b.results[0].decision.chosen, '按能力自动匹配出可用模型（不因偏好而空转）')
  assert.ok(r2b.results[0].decision.prefTextMatch > 0, '偏好模型能力不匹配时，录入文案仍参与选型（决策含文案相关度）')
  assert.equal(r2b.results[0].decision.chosen, 'deepseek-v4-flash-vision-exp', '文案命中"图像分析" → 具备该能力的候选优先')
  // 场景②''：能力匹配但质量目标 ≥0.9（qualityFirst）→ 不直接指定，而是**同能力偏好模型优先匹配**（评分加权）
  svc.setModelPreference('deepseek-v4-flash-vision-exp', '文档分析')
  const s2c = await svc.startTask({ goal: '文档分析', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'media', complexity: 0.3, risk: 0.2, quality_requirement: 0.95, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc.decompose({ task_id: s2c.taskId, parent_id: 'T0', children: [{ goal: '文档分析：抽取要点', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.95 }] })
  const r2c = await svc.execute({ task_id: s2c.taskId, node_ids: ['T0.1'] }, parent)
  assert.notEqual(r2c.results[0].decision.mode, 'preferred-session', '质量优先节点不走偏好直选')
  assert.ok(['model', 'capability'].includes(r2c.results[0].decision.prefBoost), '偏好以"能力偏好加权"参与路由（prefBoost 审计）')
  assert.equal(r2c.results[0].decision.chosen, 'deepseek-v4-flash-vision-exp', '同能力偏好模型优先匹配')
  // 用户录入的偏好文案**进入路由并被参考**：决策记录文案相关度（prefTextMatch/prefRel）
  assert.ok(r2c.results[0].decision.prefTextMatch > 0, '决策应记录偏好文案相关度（文案被用于自动选型）')
  // 场景②'''：偏好模型被禁用后，**能力偏好仍然有效**（不再指向该模型，但同类能力模型继续优先匹配）
  svc.setModelEnabled('deepseek-v4-flash-vision-exp', false)
  const s2d = await svc.startTask({ goal: '文档分析 2', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'media', complexity: 0.3, risk: 0.2, quality_requirement: 0.95, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc.decompose({ task_id: s2d.taskId, parent_id: 'T0', children: [{ goal: '文档分析：抽取要点', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.95 }] })
  const r2d = await svc.execute({ task_id: s2d.taskId, node_ids: ['T0.1'] }, parent)
  assert.notEqual(r2d.results[0].decision.chosen, 'deepseek-v4-flash-vision-exp', '被禁用的偏好模型绝不被调用')
  assert.equal(r2d.results[0].decision.prefBoost, 'capability', '能力偏好仍生效（同能力模型优先匹配）')
  svc.setModelEnabled('deepseek-v4-flash-vision-exp', true)
  // 恢复偏好为原设置（后续场景③使用 vision-exp）
  svc.setModelPreference('deepseek-v4-flash-vision-exp', '文档分析与图片描述')
  // 场景③：旧格式记录（无 reason）→ 兼容旧行为（仅能力匹配即采用）
  fs.writeFileSync(path.join(dir, 'model_preference.json'), JSON.stringify({ modelId: 'deepseek-v4-flash-vision-exp', at: new Date().toISOString() }), 'utf8')
  const svc3 = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  assert.equal(svc3.preferenceReason(), null, '旧记录无偏好内容')
  const s3 = await svc3.startTask({ goal: '合同审查', input: { t: 'x' }, profile: { task_type: 'document_analysis', domain: 'legal', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['document_analysis'] } }, parent)
  svc3.decompose({ task_id: s3.taskId, parent_id: 'T0', children: [{ goal: '提取合同条款要点', task_type: 'document_analysis', capability: ['document_analysis'], quality_target: 0.8 }] })
  const r3 = await svc3.execute({ task_id: s3.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(r3.results[0].decision.mode, 'preferred-session', '旧格式（无偏好内容）应保持旧行为')
})

test('service: 执行反馈画像——执行回写/持久化/路由采用/重置清除', () => {
  const dir = mkTmpDir('cortex-execfb-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile })
  const node = { taskType: 'document_analysis' }
  // 2 次完整 + 1 次失败（Gate0 拒绝 → QUALITY_FAILURE）
  svc.recordExecFeedback('deepseek-v4-flash-vision-exp', node, { status: 'complete' })
  svc.recordExecFeedback('deepseek-v4-flash-vision-exp', node, { status: 'complete' })
  svc.recordExecFeedback('deepseek-v4-flash-vision-exp', node, { status: 'failed', stopReason: 'completed', gate0: { ok: false }, diagnostic: 'gate0: value 类型不符' })
  let m = svc.model('deepseek-v4-flash-vision-exp')
  assert.equal(m.exec.attempts, 3, '执行计数累计')
  assert.equal(m.exec.complete, 2)
  assert.equal(m.exec.failed, 1)
  assert.equal(m.exec.byFailureType.QUALITY_FAILURE, 1, '失败类型分布')
  assert.equal(m.exec.byTaskType.document_analysis.attempts, 3, '任务类型分布')
  // 持久化 + 重启恢复
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile })
  assert.equal(svc2.model('deepseek-v4-flash-vision-exp').exec.attempts, 3, '重启后执行统计恢复')
  // 路由采用：样本≥3 → 真实执行成功率（2/3≈0.667）替代静态 0.99；样本不足保持静态
  const rm = svc2.routingModels().find((x) => x.id === 'deepseek-v4-flash-vision-exp')
  assert.ok(Math.abs(rm.successRate - 0.6667) < 0.001, '执行成功率替代静态')
  assert.ok(svc2.routingModels().find((x) => x.id === 'empero-ai/Qwythos-9B-GGUF').successRate === 0.95, '样本不足保持静态')
  // 评测回写不得覆盖丢失执行画像（prev 键保留；实机回归：评测后 exec/measured 被清空）
  svc2.updateModelProfile('deepseek-v4-flash-vision-exp', 'general', 0.8, 0.9, 0, 0, 2)
  const after = JSON.parse(fs.readFileSync(path.join(dir, 'profile_overrides.json'), 'utf8'))
  assert.ok(after['deepseek-v4-flash-vision-exp'].exec, '评测回写后 exec 应保留')
  assert.equal(after['deepseek-v4-flash-vision-exp'].exec.attempts, 3, 'exec 计数不受评测影响')
  // reset 清除执行画像（恢复静态基准）
  svc2.resetModelProfiles()
  assert.equal(svc2.model('deepseek-v4-flash-vision-exp').exec, undefined, 'reset 清除执行画像')
})

test('service: 用户主动调用守卫——文本模型编造读图声称不采信；诚实/视觉模型/非主动不受影响', async () => {
  const dir = mkTmpDir('cortex-guard-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // mock 宿主 llm：文本模型（无 image）与视觉模型（image）两态
  const mkCtx = (modalities) => ({ get: (n) => (n === 'llm' ? { resolveModelInfo: async () => ({ inputModalities: modalities }) } : undefined) })
  const svcT = new CortexService(mkCtx(['text']), { stateDir: dir, modelsFile: null })
  const fake = { status: 'complete', selfCheck: { completed: ['read_image', 'parsed PNG'], evidence: 'read_image returned valid PNG with full opaque pixel data' }, gate0: { ok: true, violations: [] }, diagnostic: null }
  // ① 用户主动（preferred-session）+ 文本模型 + 编造声称 → 降级 failed + 不采信诊断
  const g1 = await svcT.guardUserInitiatedImageResult(fake, { id: 'w', provider: 'u' }, { mode: 'preferred-session' })
  assert.equal(g1.status, 'failed', '编造读图声称应不采信')
  assert.ok(String(g1.diagnostic).includes('lacks image'), '诊断应指明模态缺口（MODEL_FAILURE 分类）')
  assert.equal(g1.precheck, false, '真实请求过（非预检拦截）')
  // ② 同模型但非用户主动（balanced）→ 原样保留
  const g2 = await svcT.guardUserInitiatedImageResult(fake, { id: 'w', provider: 'u' }, { mode: 'balanced' })
  assert.equal(g2.status, 'complete', '非主动路径不由守卫处理（预检层已拦截）')
  // ③ 视觉模型（声明 image）→ 原样
  const svcV = new CortexService(mkCtx(['text', 'image']), { stateDir: dir, modelsFile: null })
  const g3 = await svcV.guardUserInitiatedImageResult(fake, { id: 'v', provider: 'd' }, { mode: 'preferred-session' })
  assert.equal(g3.status, 'complete', '视觉模型结果不受影响')
  // ④ 诚实失败（无 read_image 声称）→ 原样
  const honest = { status: 'complete', selfCheck: { completed: ['attempted_image_read'], missing: ['image-capable-model'], confidence: 0, evidence: 'model declares no image input' }, gate0: { ok: true, violations: [] } }
  const g4 = await svcT.guardUserInitiatedImageResult(honest, { id: 'w', provider: 'u' }, { mode: 'preferred-session' })
  assert.equal(g4.status, 'complete', '诚实声明不受影响')
})

test('service: 兜底执行模型（defaultExecutorModel）——默认不启用，只在无能力匹配模型时兜底', async () => {
  const dir = mkTmpDir('cortex-pref-')
  const modelsFile = path.resolve('config/models.yaml')
  // ① 默认：兜底不启用（配置了 defaultExecutorModel 也不参与路由的第一顺位）
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['classification'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'x', capability: ['classification'], quality_target: 0.85 }
  ] })
  assert.equal(svc.executorFallbackView().enabled, false, '兜底默认不启用')
  const resolved = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  const dec = resolved.results.find((r) => r.nodeId === 'T0.1').decision
  assert.notEqual(dec.chosen, 'Qwen3.8-9B-GGUF', '未启用兜底 → 不把兜底模型当第一顺位（按能力动态路由）')
  assert.notEqual(dec.mode, 'preferred', '不再有"工具模型偏好"路径')
  // force_models 仍是显式强指令（不受兜底语义影响）
  const forced = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'], force_models: ['deepseek-v4-flash'] }, parent)
  assert.equal(forced.results[0].decision.chosen, 'deepseek-v4-flash')
  assert.equal(forced.results[0].decision.mode, 'forced')

  // ② 子模型解析口径：能力匹配的可用模型（路由候选序）> 兜底（启用时）> 明确报错
  const svc2 = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-fb2-'), modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  const node = { id: 'n1', capabilities: ['classification'] }
  const routed = svc2.resolveExecutorModel(node, { chosen: 'deepseek-v4-flash' }, [{ model: 'deepseek-v4-flash' }], parent)
  assert.equal(routed.source, 'routed')
  // 选定模型不可用（禁用/被清除）→ 从候选序重匹配（能力仍匹配），而不是直接失败
  const rematch = svc2.resolveExecutorModel(node, { chosen: 'ghost-model' }, [{ model: 'deepseek-v4-flash' }], parent)
  assert.equal(rematch.source, 'capability-rematch')
  assert.equal(rematch.model.id, 'deepseek-v4-flash')
  // 零候选 + 兜底未启用 → null（调用方据此明确报错）
  const none = svc2.resolveExecutorModel(node, { chosen: null, reason: 'no-candidate' }, [], parent)
  assert.equal(none.model, null)
  assert.equal(none.source, 'none')
  assert.match(svc2.noExecutorModelDiagnostic(node, { chosen: null, reason: 'no-candidate' }, parent), /兜底模型未启用/)
  // 启用兜底（显式指向 Qwen3.8-9B-GGUF）→ 零候选时兜底命中
  svc2.setExecutorFallback({ enabled: true, modelId: 'Qwen3.8-9B-GGUF' }, parent)
  assert.equal(svc2.executorFallbackView(parent).enabled, true)
  const fb = svc2.resolveExecutorModel(node, { chosen: null, reason: 'no-candidate' }, [], parent)
  assert.equal(fb.source, 'executor-fallback')
  assert.equal(fb.model.id, 'Qwen3.8-9B-GGUF')
  // 兜底=主模型（modelId null）：解析会话最后请求的模型（parent.options.model 归一）
  const svc3 = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-fb3-'), modelsFile })
  svc3.setExecutorFallback({ enabled: true, modelId: null }, { options: { model: 'deepseek-v4-flash' } })
  assert.equal(svc3.executorFallbackView({ options: { model: 'deepseek-v4-flash' } }).source, 'primary')
  assert.equal(svc3.resolveExecutorModel(node, { chosen: null }, [], { options: { model: 'deepseek-v4-flash' } }).model.id, 'deepseek-v4-flash')
  // 关闭兜底 → 回到明确报错
  svc3.setExecutorFallback({ enabled: false })
  assert.equal(svc3.executorFallbackView().enabled, false)
  // 指向不存在/被排除的模型 → 明确报错（绝不存下一个永远不可用的兜底）
  assert.throws(() => svc3.setExecutorFallback({ enabled: true, modelId: 'ghost-model' }), /model not found/)
  const svcX = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-fb4-'), modelsFile, excludeModels: ['Qwen3.8-9B-GGUF'] })
  assert.throws(() => svcX.setExecutorFallback({ enabled: true, modelId: 'Qwen3.8-9B-GGUF' }), /model not found/)
  // 已启用但事后被禁用 → 兜底不可用 → 仍是"直接报错"（诊断区分"未启用"与"已启用但不可用"）
  svc3.setExecutorFallback({ enabled: true, modelId: 'Qwen3.8-9B-GGUF' }, parent)
  svc3.setModelEnabled('Qwen3.8-9B-GGUF', false)
  assert.equal(svc3.resolveExecutorModel(node, { chosen: null }, [], parent).model, null, '兜底模型被禁用 → 不静默换别的模型')
  assert.match(svc3.noExecutorModelDiagnostic(node, { chosen: null }, parent), /兜底模型已启用但不可用/)
  svc3.setModelEnabled('Qwen3.8-9B-GGUF', true)
  // 跨重启持久化：设置在文件里，重启后仍生效
  const svc4 = new CortexService(makeContext(), { stateDir: svc2.stateDir, modelsFile })
  assert.equal(svc4.executorFallbackView().enabled, true, '兜底开关跨重启保留')
  assert.equal(svc4.executorFallbackView().modelId, 'Qwen3.8-9B-GGUF')
})

test('service: 静态注册的 Qwythos-9B-GGUF（配置/排除机制）+ 兜底指向它', async () => {
  const dir = mkTmpDir('cortex-qwythos-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'empero-ai/Qwythos-9B-GGUF' })
  const m = svc.model('empero-ai/Qwythos-9B-GGUF')
  assert.ok(m && m.tier === 'L1' && m.status === 'active' && m.provider === 'unsloth', 'config/models.yaml 静态注册（不再依赖动态发现）')
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const node = { id: 'n1', capabilities: ['classification'] }
  // 兜底指向 Qwythos：仅在"零候选"时启用（默认关闭时零候选 → 报错口径）
  assert.equal(svc.resolveExecutorModel(node, { chosen: null }, [], parent).model, null, '默认不启用 → 零候选不兜底')
  svc.setExecutorFallback({ enabled: true, modelId: 'empero-ai/Qwythos-9B-GGUF' }, parent)
  const fb = svc.resolveExecutorModel(node, { chosen: null }, [], parent)
  assert.equal(fb.model.id, 'empero-ai/Qwythos-9B-GGUF', '启用后零候选走兜底模型')
  assert.equal(fb.source, 'executor-fallback')
  // 排除联动：excludeModels 含 Qwythos → 模型不存在（兜底随之不可用 → 调用方明确报错）
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile, excludeModels: ['empero-ai/Qwythos-9B-GGUF'] })
  assert.equal(svc2.model('empero-ai/Qwythos-9B-GGUF'), null, '排除列表依旧生效（当前 profile 已解除该项）')
})

test('service: 执行异常留痕不中断批量 + 空 results 不误报 STOP（回归保护）', async () => {
  const dir = mkTmpDir('cortex-err-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['classification'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'x', capability: ['classification'], quality_target: 0.85 },
    { goal: 'b', task_type: 'x', capability: ['classification'], quality_target: 0.85 }
  ] })
  // 模拟 executeOneNode 抛异常（无 live parent）——settlePool 捕获为 error，recordNodeFailure 留痕
  const orig = svc.executeOneNode.bind(svc)
  let calls = 0
  svc.executeOneNode = async () => { calls++; throw new Error('spawn failed (mock)') }
  try {
    const r = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1', 'T0.2'] }, parent)
    // 空 results 不得触发 STOP-1（空数组 every 恒真误报质量达标）
    assert.ok(!(r.stop?.code === 'STOP-1' && r.results.length === 0), '空 results 不得误报 STOP-1')
    assert.equal(calls, 2, '批量执行应遍历全部节点（异常不中断）')
    // 失败节点留痕：status=failed + attempts（可被 recover 接管）
    const n1 = svc.store.get('nodes', 'T0.1')
    assert.equal(n1.status, 'failed', '异常节点应标记 failed（留痕）')
    const att = svc.store.query('attempts', (a) => a.nodeId === 'T0.1')
    assert.ok(att.length >= 1 && att[0].status === 'failed', '应有失败 attempts 留痕')
  } finally {
    svc.executeOneNode = orig
  }
})

test('service: resetModelProfiles 重置评测回写（恢复静态基准 + 清除持久化）', () => {
  const dir = mkTmpDir('cortex-reset-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile })
  // 先模拟评测回写（EMA 拉低成功率 + 持久化）
  svc.updateModelProfile('Qwen3.8-9B-GGUF', 'sentiment', 0, 0, 0.000001, 3000, 3)
  const before = svc.model('Qwen3.8-9B-GGUF')
  assert.ok(before.successRate < 0.95, '评测回写后成功率应被拉低')
  assert.ok(fs.existsSync(path.join(dir, 'profile_overrides.json')), '回写应已持久化')
  // 重置
  const r = svc.resetModelProfiles()
  assert.ok(r.reset)
  assert.equal(r.profileOverridesCleared, true)
  const after = svc.model('Qwen3.8-9B-GGUF')
  assert.equal(after.successRate, 0.95, '重置后成功率应回到静态基准')
  assert.ok(!('sentiment' in (after.profiles ?? {})), '重置后评测画像应清除')
  assert.equal(fs.readFileSync(path.join(dir, 'profile_overrides.json'), 'utf8').replace(/\s+/g, ''), '{}', '持久化文件应为空对象')
  // 重置后可继续评测（闭环延续）
  svc.updateModelProfile('Qwen3.8-9B-GGUF', 'sentiment', 0.8, 0.9, 0.000001, 3000, 2)
  assert.ok(svc.model('Qwen3.8-9B-GGUF').successRate > 0.9)
  assert.ok(svc.model('Qwen3.8-9B-GGUF').profiles.sentiment > 0.6)
})

test('service: setModelEnabled 启停模型（路由候选即时生效 + 跨重启持久化）', () => {
  const dir = mkTmpDir('cortex-mstate-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(svc.model('deepseek-v4-flash').status, 'active')
  const r = svc.setModelEnabled('deepseek-v4-flash', false)
  assert.equal(r.enabled, false)
  assert.equal(r.status, 'disabled')
  assert.equal(svc.model('deepseek-v4-flash').status, 'disabled', '路由候选应立即排除')
  // 持久化 + 重启恢复
  assert.ok(fs.existsSync(path.join(dir, 'model_states.json')))
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(svc2.model('deepseek-v4-flash').status, 'disabled', '重启后启停状态应恢复')
  // 重新启用
  svc2.setModelEnabled('deepseek-v4-flash', true)
  assert.equal(svc2.model('deepseek-v4-flash').status, 'active')
  // 恢复用 resetModelProfiles 不清除启停状态（管理独立）
  svc2.setModelEnabled('deepseek-v4-flash', false)
  svc2.resetModelProfiles()
  assert.equal(svc2.model('deepseek-v4-flash').status, 'disabled', '重置评估不清除启停状态')
})

test('service: executeTree 递归任务树调度（叶子执行 + 聚合汇总）', async () => {
  const dir = mkTmpDir('cortex-tree-')
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? null : undefined) }), { stateDir: dir, modelsFile: null, defaultExecutorModel: 'deepseek-v4-flash' })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '树任务', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.4, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['classification'] } }, parent)
  // 树：T0 → [T0.1(叶子), T0.2(叶子)]；T0 为聚合父节点（planning/decomposed 后由树调度聚合）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'x', capability: ['classification'], quality_target: 0.85 },
    { goal: 'b', task_type: 'x', capability: ['structured_extraction'], quality_target: 0.85 }
  ] })
  const tree = await svc.executeTree(started.taskId, parent, {})
  assert.equal(tree.recursive, true)
  // 两个叶子被执行（无 llm 子智能体 → 失败也是"执行过"，节点状态 failed；聚合节点在子 done 后执行）
  const nodes = svc.store.taskNodes(started.taskId)
  assert.ok(nodes.filter((n) => n.type === 'executor').every((n) => ['complete', 'failed'].includes(n.status)), '叶子应被调度')
  // 聚合格：T0 无 llm（ctx.get(llm)=null）→ 直接拼接子结果（complete）
  const root = svc.store.get('nodes', 'T0')
  assert.equal(root.status, 'complete', '聚合节点应完成（无 llm 时直接拼接）')
  assert.ok(root.resultValue && root.resultValue.merged, '聚合节点应保留子结果')
  // DAG 顺序：T0.2 依赖 A? 本例无依赖；验证并行批次结果数量 ≥2
  assert.ok(tree.results.length >= 2)
  // 防回归：failed 是终态——每个叶子恰好执行一次（此前 recursive 每轮重复调度成倍堆积）；
  // 聚合节点（T0）的记账 attempt 不计入（聚合执行非叶子调度）
  const atts = svc.store.query('attempts', (a) => a.taskId === started.taskId)
  assert.equal(atts.filter((a) => a.nodeId !== 'T0').length, 2, '叶子各执行一次（failed 不重复调度）')
})

test('service: evaluate 输出各维度能力 + 能力矩阵回写', async () => {
  const dir = mkTmpDir('cortex-dims-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  let subagents = null
  svc.ctx = makeContext({ get: (n) => (n === 'subagents' ? subagents : undefined) })
  subagents = {
    start: async () => ({
      result: Promise.resolve({ stopReason: 'error', structured: undefined, output: [], diagnostic: 'mock' }),
      dispose: async () => {}, localAgent: undefined, id: 'm'
    })
  }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const out = await svc.evaluate({
    cases: [
      { input: 't', goal: '分类', task_type: 'classification', capability: ['classification'] },
      { input: 't2', goal: '抽取', task_type: 'extraction', capability: ['structured_extraction'] }
    ],
    models: ['deepseek-v4-flash'], task_type: 'general'
  }, parent)
  const m = out.models[0]
  assert.equal(m.cases.length, 2)
  assert.ok(m.dims === null || typeof m.dims === 'object', '应输出维度聚合（全失败时为 null）')
  // 能力矩阵在 mock 全失败下也应统计（0%）
  assert.ok(m.capStats && m.capStats.classification && m.capStats.structured_extraction, '应按能力统计成功率')
  assert.equal(m.capStats.classification.successRate, 0)
})

test('ui: 任务展示状态映射——running+全终态→review / 有失败→failed / 未完成→running', async () => {
  const dir = mkTmpDir('cortex-display-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const helper = async (nodeStatuses) => {
    const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
    svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: nodeStatuses.map((s, i) => ({ goal: 's' + i + ':' + s, task_type: 'x', capability: ['general'], quality_target: 0.8 })) })
    for (const [i, s] of nodeStatuses.entries()) {
      svc.store.update('nodes', { id: 'T0.' + (i + 1), status: s, taskId: started.taskId })
    }
    return started.taskId
  }
  const ui = createUiServer(svc, { port: 8795 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const getOverview = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8795, path: '/api/overview' }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  const getTimeline = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8795, path: '/api/timeline?hours=all' }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  try {
    const t1 = await helper(['complete', 'complete'])
    const t2 = await helper(['complete', 'failed'])
    const t3 = await helper(['complete', 'pending'])
    // 缓存 1s TTL（写入已失效；等待过期再取）
    await new Promise((r) => setTimeout(r, 1100))
    const ov = await getOverview()
    const by = (id) => ov.tasks.find((x) => x.id === id)
    assert.equal(by(t1).status, 'review', 'running+全部节点完成（无失败）→ 待验收')
    assert.equal(by(t2).status, 'failed', 'running+存在失败节点 → 失败')
    assert.equal(by(t3).status, 'running', 'running+存在未完成节点 → 运行中')
    const tl = await getTimeline()
    const ev = (id) => tl.events.find((e) => e.kind === 'tasks' && e.taskId === id)
    assert.equal(ev(t1)?.status, 'review', '时间线任务事件状态同步映射')
    assert.equal(ev(t2)?.status, 'failed', '时间线任务事件失败映射')
  } finally {
    ui.stop()
  }
})

test('ui: timelinePayload 时间维度聚合（小时桶 + 事件流）', () => {
  const dir = mkTmpDir('cortex-tl-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
  const now = Date.now()
  // 历史数据为内部标签 'A(supervisor)'（生产旧记录）——模型列清洗为"主模型"
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'A(supervisor)', tier: 'L3', tokens: { input: 200, output: 25, cached: 0 }, cost: 0.001, estimated: true, at: new Date(now - 10 * 60000).toISOString() })
  // 新记录：A 写入真实会话模型（如 deepseek-v4-flash-vision-exp）——模型列必须原样显示实际模型
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'review', model: 'deepseek-v4-flash-vision-exp', tier: 'L2', tokens: { input: 300, output: 10, cached: 0 }, cost: 0.002, estimated: false, at: new Date(now - 8 * 60000).toISOString() })
  svc.store.append('usage', { taskId: 't', role: 'B', kind: 'execute', model: 'q', tier: 'L1', tokens: { input: 100, output: 50, cached: 0 }, cost: 0.00002, estimated: false, at: new Date(now - 30 * 60000).toISOString() })
  svc.store.append('attempts', { id: 'att-1', taskId: 't', nodeId: 'T0.1', model: 'q', tier: 'L1', status: 'complete', cost: 0.00002, at: new Date(now - 5 * 60000).toISOString() })
  svc.store.append('tasks', { id: 't', status: 'succeeded', goal: 'g', profile: {}, strategy_source: 'fresh_plan', at: new Date(now - 60 * 60000).toISOString() })
  const tl = timelinePayload(svc, 24)
  assert.equal(tl.points.length, 24, '应为 24 个小时桶')
  // 全量窗口（hours=0/all）：覆盖最早记录至今（含全部对话成本）
  const tlAll = timelinePayload(svc, 'all')
  assert.ok(tlAll.points.length >= 1 && tlAll.points.length <= 24, '全量窗口应覆盖最早记录（≤24 桶，测试数据仅最近 1 小时）')
  const allCost = tlAll.points.reduce((s, p) => s + p.cost, 0)
  assert.ok(Math.abs(allCost - 0.00302) < 1e-9, '全量窗口成本应等于全部记录成本')
  const totalCost = tl.points.reduce((s, p) => s + p.cost, 0)
  assert.ok(Math.abs(totalCost - 0.00302) < 1e-9, '成本应按小时聚合')
  assert.equal(tl.points.reduce((s, p) => s + p.calls, 0), 3, '调用数应为 3')
  assert.equal(tl.points.reduce((s, p) => s + p.aCalls, 0), 2, '主模型调用应为 2')
  // 桶扩展：主模型 token 与各子模型 token 聚合（input+output 口径）
  assert.equal(tl.points.reduce((s, p) => s + p.aTokens, 0) > 0, true, '应有主模型 token 桶聚合')
  const modelTok = tl.points.reduce((acc, p) => { for (const [m, v] of Object.entries(p.modelTokens ?? {})) acc[m] = (acc[m] ?? 0) + v; return acc }, {})
  assert.ok(Object.keys(modelTok).length >= 1, '应有子模型 token 分组')
  // 事件流：最近 20 条、时间倒序
  assert.ok(tl.events.length >= 3)
  assert.ok(tl.events[0].time >= tl.events[1].time, '事件应按时间倒序')
  assert.ok(tl.events.some((e) => e.kind === 'attempts' && e.nodeId === 'T0.1'))
  // 模型列 = 实际调用模型：新 A 记录显示真实会话模型、仅历史内部标签清洗为"主模型"
  const usageEvents = tl.events.filter((e) => e.kind === 'usage')
  assert.ok(usageEvents.some((e) => e.model === 'deepseek-v4-flash-vision-exp'), 'A 调用应显示真实会话模型（不硬编码 deepseek-v4-pro）')
  assert.ok(usageEvents.some((e) => e.model === '主模型'), '历史内部标签应清洗为"主模型"')
  assert.ok(tl.events.every((e) => !String(e.model ?? '').includes('A(') && !String(e.model ?? '').includes('A(supervisor)')), '模型列不得出现 A(supervisor) 内部标签')
  assert.ok(!tl.events.some((e) => e.kind === 'usage' && e.model === 'deepseek-v4-pro'), '不得硬编码 deepseek-v4-pro')
})

test('ui: timelinePayload 事件流与图表同窗口（时间维度一致）', () => {
  const dir = mkTmpDir('cortex-tl-win-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
  const now = Date.now()
  const hour = 3600 * 1000
  // 窗口内（1h 前）与窗口外（30h 前）各一条 attempt + 一条 usage
  svc.store.append('attempts', { id: 'att-in', taskId: 't', nodeId: 'T0.1', model: 'm', tier: 'L1', status: 'complete', at: new Date(now - 1 * hour).toISOString() })
  svc.store.append('attempts', { id: 'att-out', taskId: 't', nodeId: 'T0.2', model: 'm', tier: 'L1', status: 'complete', at: new Date(now - 30 * hour).toISOString() })
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'm', tier: 'L2', tokens: { input: 10, output: 5, cached: 0 }, cost: 0.001, at: new Date(now - 1 * hour).toISOString() })
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'm', tier: 'L2', tokens: { input: 10, output: 5, cached: 0 }, cost: 0.002, at: new Date(now - 30 * hour).toISOString() })
  const tl24 = timelinePayload(svc, 24)
  assert.ok(tl24.events.some((e) => e.id === 'att-in'), '24h 窗口内事件应保留')
  assert.ok(!tl24.events.some((e) => e.id === 'att-out'), '24h 窗口外事件不得出现在时间线（与图表同口径）')
  assert.ok(!tl24.events.some((e) => e.kind === 'usage' && e.cost === 0.002), '窗口外 usage 同样不出现')
  // 全量窗口（all）从最早记录起：两条都应可见
  const tlAll = timelinePayload(svc, 'all')
  assert.ok(tlAll.events.some((e) => e.id === 'att-out'), '全量窗口应包含 30h 前事件')
})

test('ui: timelinePayload 长跨度自适应天桶（30d）——不被 720 个点压垮且总量不丢', () => {
  const dir = mkTmpDir('cortex-tl-day-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
  const now = Date.now()
  const day = 24 * 3600 * 1000
  // 20 天前 / 10 天前 / 1 天前各一条：跨度 > 7 天 → 应走「天」桶（否则 30d 窗口会出现 720 个点）
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'm', tier: 'L2', tokens: { input: 10, output: 5, cached: 0 }, cost: 0.001, estimated: false, at: new Date(now - 20 * day).toISOString() })
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'm', tier: 'L2', tokens: { input: 20, output: 5, cached: 0 }, cost: 0.002, estimated: false, at: new Date(now - 10 * day).toISOString() })
  svc.store.append('usage', { taskId: 't', role: 'A', kind: 'start', model: 'm', tier: 'L2', tokens: { input: 30, output: 5, cached: 0 }, cost: 0.003, estimated: false, at: new Date(now - 1 * day).toISOString() })
  const tl30 = timelinePayload(svc, 720)
  assert.equal(tl30.bucket, 'day', '30d 窗口应切「天」桶（跨度 > 7 天）')
  assert.ok(tl30.points.length <= 32, `30d 的天桶数应为约 30 个（实际 ${tl30.points.length}）`)
  assert.equal(tl30.points.filter((p) => p.hour.length === 10).length, tl30.points.length, '天桶键应为 YYYY-MM-DD（页面据此显示 MM-DD 轴标签）')
  assert.ok(Math.abs(tl30.points.reduce((s, p) => s + p.cost, 0) - 0.006) < 1e-9, '天桶聚合不得丢成本（20/10/1 天前三条全计入）')
  // 24h/7d 仍走小时桶（细粒度趋势不变）
  assert.equal(timelinePayload(svc, 24).bucket, 'hour')
  assert.equal(timelinePayload(svc, 168).bucket, 'hour')
  assert.equal(timelinePayload(svc, 168).points.length, 168, '7d 窗口仍为 168 个小时桶')
  // 全量窗口跨度 > 7 天（最早记录在 20 天前）→ 同样切天桶，且总量守恒
  const tlAll = timelinePayload(svc, 'all')
  assert.equal(tlAll.bucket, 'day')
  assert.ok(Math.abs(tlAll.points.reduce((s, p) => s + p.cost, 0) - 0.006) < 1e-9)
})

test('ui: /api/matrix 模型×能力矩阵（四维画像聚合）', async () => {
  const dir = mkTmpDir('cortex-mx-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8798 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    const payload = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: 8798, path: '/api/matrix' }, (res) => {
        let b = ''
        res.on('data', (c) => { b += c })
        res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
      }).on('error', reject)
    })
    assert.ok(Array.isArray(payload.capabilities) && payload.capabilities.length > 0, '应返回能力全集（注册表 + 实测键）')
    assert.ok(Array.isArray(payload.models) && payload.models.length > 0, '应返回模型行')
    for (const m of payload.models) {
      assert.ok(m.qualityByCap && typeof m.qualityByCap === 'object', '每模型应有按能力质量画像')
      assert.ok(m.successRateByCap && typeof m.successRateByCap === 'object', '每模型应有按能力成功率')
      assert.ok(m.price && m.price.inputPer1k != null, '每模型应有单价')
      assert.ok(m.latencyP95Ms != null || m.avgLatencyMs != null, '每模型应有延迟')
      assert.equal(typeof m.hasCall, 'boolean', '应有 hasCall 标记（模型是否实际调用成功）')
    }
    // hasCall 语义：attempts 成功/usage 子模型记录者为 true；未调用者为 false
    assert.ok(payload.models.every((m) => !m.hasCall), '空库中无任何模型被调用 → hasCall 全 false')
    // 能力全集应包含注册表声明的能力（如 deepseek-v4-pro 的 planning）
    assert.ok(payload.capabilities.includes('planning'), '应含 planning 能力')
  } finally {
    ui.stop()
  }
})

test('ui: 未验证能力无分值——矩阵仅实测才显示，静态声明/defaultQuality 不冒充实测', async () => {
  const dir = mkTmpDir('cortex-verified-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8796 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const getMatrix = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8796, path: '/api/matrix' }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  try {
    const rowOf = (p) => p.models.find((m) => m.id === 'deepseek-v4-flash-vision-exp')
    const p1 = await getMatrix()
    const r1 = rowOf(p1)
    // 能力全集列出 image_analysis（能力声明），但从未评测/执行 → 无分值
    assert.ok(p1.capabilities.includes('image_analysis'), '能力全集应含 image_analysis 维度')
    assert.equal(r1.qualityByCap['image_analysis'], null, '未验证能力质量应为 null（不冒充实测）')
    assert.equal(r1.qualityByCap['document_analysis'], null, '静态声明（profiles 有值但未评测）同样不显示分值')
    assert.deepEqual(r1.measured ?? [], [], '未验证模型 measured 应为空')
    // 评测回写 image_analysis → 仅该能力出现实测分值
    // 注：/api/matrix 为 1s TTL 微缓存（数据写入失效；updateModelProfile 直改内存不触发）→ 等待缓存过期再取
    svc.updateModelProfile('deepseek-v4-flash-vision-exp', 'image_analysis', 0.9, 1, 0, 0, 1)
    await new Promise((r) => setTimeout(r, 1100))
    const p2 = await getMatrix()
    const r2 = rowOf(p2)
    assert.ok((r2.measured ?? []).includes('image_analysis'), '评测后登记已验证')
    assert.ok(Number.isFinite(r2.qualityByCap['image_analysis']), '验证后显示实测分值')
    assert.equal(r2.qualityByCap['document_analysis'], null, '其它未验证能力仍无分值')
    // 执行反馈（整体实测）→ measured 含 __exec__（前端成功率整体回退依据）
    svc.recordExecFeedback('deepseek-v4-flash-vision-exp', { taskType: 'general' }, { status: 'complete' })
    await new Promise((r) => setTimeout(r, 1100))
    const p3 = await getMatrix()
    assert.ok(rowOf(p3).measured.includes('__exec__'), '执行反馈登记整体实测')
  } finally {
    ui.stop()
  }
})

// ─────────────────────── 各维度能力评估 / 递归调用 / 一键评测 ───────────────────────

/** fake LLM：单次返回给定文本 JSON（可顺序消费 replies），记录调用模型参数。 */
function fakeLlm(replies) {
  const calls = []
  let index = 0
  return {
    calls,
    stream: async function* (opts) {
      calls.push(opts)
      const text = typeof replies === 'function' ? replies(opts, index) : (replies[index++ % replies.length])
      yield { type: 'text-delta', text }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }
      yield { type: 'finish', reason: 'completed' }
    }
  }
}

test('service: evaluate 默认用例路径（不传 cases/use_saved → 内置默认集不崩溃，args.cases 回归）', async () => {
  const svc = makeService()
  svc.ctx = makeContext({ get: (n) => (n === 'subagents' ? { start: async () => ({ result: Promise.resolve({ stopReason: 'error', structured: undefined, output: [], diagnostic: 'mock' }), dispose: async () => {}, localAgent: undefined, id: 'm' }) } : undefined) })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 关键：无 cases 且无 use_saved —— 旧代码内层循环 args.cases=undefined 抛 TypeError（修复）
  const out = await svc.evaluate({}, parent)
  assert.ok(out.models.length >= 3, '默认应评测全部 active 非 L0 模型（实际 ' + out.models.length + '）')
  assert.ok(out.models.every((m) => m.cases.length === 7), '每个模型应跑完内置默认 7 用例（不崩溃）')
  assert.equal(out.cases, 7, '工具 render 读 value.cases——返回须携带用例数（此前缺该字段展示 undefined）')
  assert.equal(out.origin, 'agent')
  // evaluations 记录落库（页面/后续可查）
  const rec = svc.store.query('evaluations', () => true).at(-1)
  assert.ok(rec && rec.cases === 7 && rec.origin === 'agent', 'evaluations 应记录用例数与来源')
})

test('service: evaluate 无父 Agent（页面后台 origin=ui）不记 A 成本 + 结果 dimsByCap 结构', async () => {
  const svc = makeService()
  svc.ctx = makeContext()
  const out = await svc.evaluate({ models: ['deepseek-v4-flash'], use_saved: false }, null)
  assert.equal(out.origin, 'ui')
  assert.deepEqual(out.models[0].dimsByCap, {}, '全失败（无 llm）时维度表为空对象')
  // 无父 Agent：不得记 A 调用（KPI 不被页面操作污染）
  assert.equal(svc.store.query('usage', (u) => u.role === 'A').length, 0, '页面评测不应产生 A 成本记录')
  const rec = svc.store.query('evaluations', () => true).at(-1)
  assert.equal(rec.origin, 'ui')
})

test('service: updateModelDimProfile 各维度画像回写 + 跨重启恢复 + reset 清除', () => {
  const dir = mkTmpDir('cortex-dimprof-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const dims = { correctness: 0.9, completeness: 0.8, instruction_following: 0.95, consistency: 0.85, groundedness: 0.88, format_validity: 1, safety: 1 }
  const r = svc.updateModelDimProfile('deepseek-v4-flash', 'classification', { classification: { dims, samples: 2 } })
  assert.ok(r.updated)
  assert.equal(svc.model('deepseek-v4-flash').dims_profile.classification.classification.correctness.v, 0.9)
  assert.equal(svc.model('deepseek-v4-flash').dims_profile.classification.classification.correctness.n, 2)
  assert.ok(fs.existsSync(path.join(dir, 'profile_overrides.json')), '维度画像应持久化')
  // 重启恢复（新实例）
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(svc2.model('deepseek-v4-flash').dims_profile.classification.classification.completeness.v, 0.8)
  // 二轮 EMA：α = min(0.5, 2/6) = 1/3 → safety 1→1，completeness 0.8+(0.5-0.8)/3=0.7
  svc2.updateModelDimProfile('deepseek-v4-flash', 'classification', { classification: { dims: { ...dims, completeness: 0.5 }, samples: 2 } })
  assert.ok(Math.abs(svc2.model('deepseek-v4-flash').dims_profile.classification.classification.completeness.v - 0.7) < 1e-9, 'EMA 平滑生效')
  // reset 清除（与标量画像同清）
  svc2.resetModelProfiles()
  assert.equal(svc2.model('deepseek-v4-flash').dims_profile, undefined, '重置后维度画像应清除')
  assert.equal(fs.readFileSync(path.join(dir, 'profile_overrides.json'), 'utf8').replace(/\s+/g, ''), '{}')
})

test('service: judgeCase 确定性 correctness 融合（expected 一致 → 评判器低分不被拉低）', async () => {
  const svc = makeService()
  const llm = fakeLlm(['{"correctness":0.5,"completeness":0.6,"instruction_following":0.7,"consistency":0.8,"groundedness":0.9,"format_validity":1,"safety":1}'])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const value = { result: '张三', phone: '13812345678' }
  const c = { expected: { result: '张三', phone: '13812345678' } }
  const node = { id: 'n1', goal: '抽取', output_schema: null }
  const dims = await svc.judgeCase(value, node, c, { session: { id: 's1' }, options: {} }, svc.model('deepseek-v4-flash'))
  assert.equal(dims.correctness, 1, '确定性一致性=1 应覆盖评判器 0.5')
  assert.equal(dims.format_validity, 1)
  assert.ok(dims.safety >= 0 && dims.safety <= 1)
})

test('service: 聚合节点加固——禁用模型不充当聚合 + schema/Gate0 失败降级 merged', async () => {
  const dir = mkTmpDir('cortex-agg-')
  const modelsFile = path.resolve('config/models.yaml')
  const llm = fakeLlm(['{"result":"x","summary":"s"}'])
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile, defaultExecutorModel: 'deepseek-v4-flash' })
  svc.setModelEnabled('deepseek-v4-flash', false) // 禁用默认聚合模型（标准：禁用绝不调用）
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1 } }, parent)
  // 根声明聚合输出 schema（required summary）
  svc.store.update('nodes', { ...svc.store.get('nodes', 'T0'), output_schema: { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] } })
  svc.store.append('nodes', { id: 'T0.1', taskId: started.taskId, parentId: 'T0', path: 'T0.1', type: 'executor', status: 'complete', goal: 'a', resultValue: { ok: 1 } })
  svc.store.append('nodes', { id: 'T0.2', taskId: started.taskId, parentId: 'T0', path: 'T0.2', type: 'executor', status: 'complete', goal: 'b', resultValue: { ok: 2 } })
  const root = svc.store.get('nodes', 'T0')
  const out = await svc.aggregateNode({ ...started, id: started.taskId } && svc.store.get('tasks', started.taskId), root, parent, {})
  assert.equal(out.status, 'complete')
  // 模型必须是 active 回退（flash 被禁用 → 评估器/最便宜 active；绝不能用 flash）
  assert.notEqual(llm.calls[0].model, 'deepseek-v4-flash', '禁用模型不得充当聚合模型')
  // mock 输出违反 schema（多出 result 字段，缺 summary？不：有 summary 但多了 result）→ Gate0 失败降级 merged
  assert.ok(out.value.merged, 'Gate0 违规应降级保留子结果（merged）')
  const att = svc.store.query('attempts', (a) => a.nodeId === 'T0' && a.kind === 'aggregate').at(-1)
  assert.equal(att.gate0.ok, false, '聚合 Gate0 违规应留痕')
  assert.ok(typeof att.latencyMs === 'number', '聚合应有真实延迟记录')
})

test('service: maxReplan 重规划上限（第 4 次 replace 拒绝 + 计数持久化）', async () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1 } }, parent)
  const children = () => [{ goal: 'a', task_type: 'x', capability: ['classification'] }]
  // 第 1 次建树（replace=false 不计数）；随后 4 次重规划：0→1→2→3（第 3 次为上限）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', replace: false, children: children() })
  for (let i = 1; i <= 3; i++) {
    svc.decompose({ task_id: started.taskId, parent_id: 'T0', replace: true, children: children() })
  }
  assert.equal(svc.store.get('tasks', started.taskId).replanCount, 3, '应累计 3 次重规划')
  // 第 4 次重规划（第 5 次 decompose）拒绝（maxReplan=3）
  assert.throws(
    () => svc.decompose({ task_id: started.taskId, parent_id: 'T0', replace: true, children: children() }),
    /maxReplan exceeded \(3\)/,
    '达到 maxReplan 上限应拒绝重规划'
  )
})

test('service: executeTree 递归透传 evaluate=gate2（runGate2 被调用且质量聚合）', async () => {
  const dir = mkTmpDir('cortex-tree-g2-')
  const execReply = '{"result":{"ok":true},"_selfcheck":{"completed":["done"],"missing":[],"confidence":0.95,"evidence":"e"}}'
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? fakeLlm([execReply]) : undefined) }), { stateDir: dir, modelsFile: null, defaultExecutorModel: 'deepseek-v4-flash' })
  let gate2Calls = 0
  svc.runGate2 = async () => { gate2Calls++; return { correctness: 1, completeness: 1, instruction_following: 1, consistency: 1, groundedness: 1, format_validity: 1, safety: 1 } }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: '文本摘要任务', profile: { task_type: 'summarization', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.1, expected_output_tokens: 500 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '摘要', task_type: 'summarization', capability: ['summarization'], quality_target: 0.9 }] })
  const tree = await svc.executeTree(started.taskId, parent, { evaluate: 'gate2' })
  assert.ok(gate2Calls >= 1, '递归模式应透传 evaluate=gate2（缺省 none 不调用）')
  assert.ok(tree.results.some((r) => r.quality && r.quality.overall === 1), 'Gate2 质量应聚合到结果')
})

test('service: executeNode chat 模式无父 Agent 可执行（修复过度限制）', async () => {
  const { executeNode } = await import('../lib/engine/executor.js')
  const dir = mkTmpDir('cortex-noparent-')
  const store = new (await import('../lib/engine/store.js')).JsonlStore(dir)
  const reply = '{"result":{"ok":true},"_selfcheck":{"completed":["x"],"missing":[],"confidence":0.9,"evidence":"e"}}'
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? fakeLlm([reply]) : undefined) }), { stateDir: dir, modelsFile: null })
  const schema = { type: 'object', additionalProperties: false, properties: { result: { description: '结果' }, _selfcheck: { type: 'object', additionalProperties: false, properties: { completed: { type: 'array', items: { type: 'string' } }, missing: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' }, evidence: { type: 'string' } }, required: ['completed', 'missing', 'confidence', 'evidence'] } }, required: ['result', '_selfcheck'] }
  // parent=null（页面后台/headless）：chat 单轮执行应成功（此前全局 parent 校验直接抛错）
  const out = await executeNode({ store, node: { id: 'n1', goal: 'g', taskType: 'classification', input: 'hello', output_schema: schema }, model: svc.model('deepseek-v4-flash'), parent: null, ctx: svc.ctx, signal: null, promptVersion: 'v1', knowledgeVersion: 'v1' })
  assert.equal(out.status, 'complete', 'chat 模式无父 Agent 应执行成功')
  assert.equal(out.value.result.ok, true)
  assert.equal(out.gate0.ok, true)
})

test('ui: 兜底执行模型开关——GET /api/models 视图 + POST /api/executor-fallback（默认不启用、失败 400）', async () => {
  const dir = mkTmpDir('cortex-ui-fb-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
  const ui = createUiServer(svc, { port: 8793 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8793, path: p }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  const post = (p, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port: 8793, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { let j = null; try { j = JSON.parse(b) } catch { /* 非 JSON 保持 null */ } resolve({ status: res.statusCode, json: j }) })
    })
    req.on('error', reject)
    req.write(data)
    req.end()
  })
  try {
    // ① 默认不启用（配置了 defaultExecutorModel 也只是"兜底候选"，不参与第一顺位）
    svc.config.defaultExecutorModel = 'Qwen3.8-9B-GGUF'
    const m0 = await get('/api/models')
    assert.equal(m0.executorFallback.enabled, false, '兜底默认不启用')
    assert.equal(m0.executorFallback.source, 'primary', '缺省指向主模型')
    assert.equal(m0.models.find((m) => m.id === 'Qwen3.8-9B-GGUF').fallback, false, '未指定兜底模型时行内标记为 false')
    // ② 指定某模型为兜底并启用 → 页面字段与视图同步
    const set = await post('/api/executor-fallback', { enabled: true, modelId: 'Qwen3.8-9B-GGUF' })
    assert.equal(set.status, 200)
    assert.equal(set.json.executorFallback.enabled, true)
    assert.equal(set.json.executorFallback.resolvedModelId, 'Qwen3.8-9B-GGUF')
    const m1 = await get('/api/models')
    assert.equal(m1.executorFallback.modelId, 'Qwen3.8-9B-GGUF')
    assert.equal(m1.models.find((m) => m.id === 'Qwen3.8-9B-GGUF').fallback, true, '行内「兜底」标记随设置更新')
    // ③ 清除指定（回到主模型）仍保持启用
    const clear = await post('/api/executor-fallback', { enabled: true, modelId: null })
    assert.equal(clear.json.executorFallback.modelId, null)
    assert.equal(clear.json.executorFallback.enabled, true)
    // ④ 关闭 → 未启用（子模型不可用时直接报错）
    const off = await post('/api/executor-fallback', { enabled: false })
    assert.equal(off.json.executorFallback.enabled, false)
    assert.equal(off.json.executorFallback.resolvedModelId, null)
    // ⑤ 指向不存在的模型 → 400 明确报错（绝不静默落一个不可用兜底）
    const bad = await post('/api/executor-fallback', { enabled: true, modelId: 'ghost-model' })
    assert.equal(bad.status, 400)
    assert.match(bad.json.error, /model not found/)
  } finally {
    ui.stop()
  }
})

test('ui: 生命周期——stop 主动销毁活跃 SSE 连接（插件卸载不挂起）', async () => {
  const dir = mkTmpDir('cortex-sse-stop-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8797 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const closed = new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: 8797, path: '/api/events' }, (res) => {
      res.on('data', (c) => {
        if (!String(c).includes('retry:')) return
        res.on('close', () => resolve('closed'))
        res.on('end', () => resolve('end'))
        res.on('error', () => resolve('error'))
        ui.stop()
      })
    })
    req.on('error', () => resolve('req-error'))
  })
  const outcome = await Promise.race([closed, new Promise((r) => setTimeout(() => r('timeout'), 3000))])
  assert.notEqual(outcome, 'timeout', 'stop 后 SSE 连接应被销毁（否则卸载/宿主退出挂起）')
})

test('ui: 端口被占用——listen 异步错误经 onError 上报，不再以未捕获异常终止宿主', async () => {
  const svc = makeService()
  // 第一个实例占用 OS 分配的端口；第二个实例复用同一端口模拟"旧 dsh web/孤儿控制台仍在监听"。
  const first = createUiServer(svc, { port: 0 })
  first.start()
  await new Promise((r) => setTimeout(r, 250))
  const port = first.status()?.port
  assert.ok(port > 0, '第一个实例应成功监听')
  const errors = []
  const second = createUiServer(svc, { port, onError: (error) => errors.push(error) })
  try {
    // 修复前：server.listen 的 EADDRINUSE 是异步 'error' 事件，start() 的 try/catch 捕获不到，
    // Node 按未捕获异常终止整个进程（dsh 宿主 fatal uncaught exception）。
    second.start()
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(errors.length, 1, '启动失败必须进入 onError 回调')
    assert.equal(errors[0]?.code, 'EADDRINUSE')
    assert.equal(second.status(), null, '失败实例不得报告运行中')
    assert.equal(second.lastError()?.code, 'EADDRINUSE', 'lastError 保留失败原因供命令面诊断')
  } finally {
    second.stop()
    first.stop()
  }
})

test('界面语言：控制台语言跟随 DSH 通用设置（读设置文档/服务、写设置服务、未设置不覆盖回退）', async () => {
  const { LocalePreference, normalizeLang, parseLocalePreference } = await import('../lib/locale.js')
  const dir = mkTmpDir('cortex-lang-')
  const settingsFile = path.join(dir, 'settings.yaml')
  // ① 词表归一化：语言包标识（zh-CN/en-US）归一到控制台两套词表；不支持的返回 null（不硬回退中文）
  assert.equal(normalizeLang('zh-CN'), 'zh', 'zh-CN → zh')
  assert.equal(normalizeLang('en_US'), 'en', 'en_US → en')
  assert.equal(normalizeLang('ja'), null, '未支持语言 → null（界面自行回退，而非冒充中文）')
  assert.equal(normalizeLang(undefined), null, '缺省 → null')
  // ② 文档解析：只认 locale 块内的 preference（其它命名空间的同名字段不得误命中）
  assert.equal(parseLocalePreference('locale:\n  preference: en\nagent-default-model:\n  preference: zh\n'), 'en', '取 locale 块内 preference')
  assert.equal(parseLocalePreference('agent-default-model:\n  preference: zh\n'), null, '其它命名空间的 preference 不算语言')
  assert.equal(parseLocalePreference('locale: {}\n'), null, '空 locale 块 → 未设置')

  fs.writeFileSync(settingsFile, 'locale:\n  preference: en\n')
  const host = { locale: { preference: 'en' }, seen: [] }
  const hostCtx = { get: (n) => (n === 'settings' ? {
    get: (ns) => host[ns],
    update: async (ns, patch) => { host.seen.push(patch); host[ns] = { ...host[ns], ...patch } }
  } : undefined) }
  const reader = new LocalePreference(hostCtx, { settingsFile })
  assert.equal(reader.effective(), 'en', '设置服务优先：读到宿主设置里的英文')
  const port = 8801
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port, locale: reader })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const req = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { let j = null; try { j = JSON.parse(b) } catch { j = b } resolve({ status: res.statusCode, json: j }) })
    })
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
  try {
    // ③ 页面首屏即带语言（避免先按回退渲染再闪烁换语言）
    const page = await req('GET', '/')
    assert.equal(page.status, 200)
    assert.ok(String(page.json).includes('data-cortex-lang="en"'), '首页按 DSH 设置语言渲染')
    // ④ 数据面：GET 给出当前语言 + 可写性（页面据此决定按钮语义）
    const view = await req('GET', '/api/lang')
    assert.equal(view.json.value, 'en', 'GET /api/lang 返回宿主设置语言')
    assert.equal(view.json.writable, true, '设置服务在 → 可经控制台写回宿主设置')
    // ⑤ 写路径：控制台切语言 = 写宿主设置（与 DSH 语言行同一条写链），非法语言 400
    const set = await req('POST', '/api/lang', { lang: 'zh-CN' })
    assert.equal(set.status, 200, '合法语言（含区域后缀）写入成功')
    assert.deepEqual(host.seen, [{ preference: 'zh' }], '写入宿主 locale 命名空间（归一化后的语言）')
    assert.equal((await req('GET', '/api/lang')).json.value, 'zh', '写后立即可见')
    assert.equal((await req('POST', '/api/lang', { lang: 'ja' })).status, 400, '不支持的界面语言拒绝写入')
    // ⑥ 无设置服务（独立控制台）：只读跟随文档，写请求 409 且不伪造成功
    const ro = new LocalePreference({ get: () => undefined }, { settingsFile })
    assert.equal(ro.effective(), 'en', '服务缺席 → 读设置文档');
    assert.equal(ro.writable, false, '服务缺席 → 不可写')
    const roUi = createUiServer(svc, { port: port + 1, locale: ro })
    roUi.start()
    await new Promise((r) => setTimeout(r, 250))
    const roSet = await new Promise((resolve, reject) => {
      const data = JSON.stringify({ lang: 'zh' })
      const r = http.request({ host: '127.0.0.1', port: port + 1, path: '/api/lang', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
        let b = ''
        res.on('data', (c) => { b += c })
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
      })
      r.on('error', reject); r.write(data); r.end()
    })
    assert.equal(roSet.status, 409, '无设置通道 → 409（页面提示去 DSH 设置改，而不是假装改成功）')
    assert.equal(roSet.json.writable, false)
    assert.equal(fs.readFileSync(settingsFile, 'utf8').includes('preference: en'), true, '只读通道不得改写用户设置文档')
    roUi.stop()
  } finally {
    ui.stop()
  }
})

test('界面语言：变更必须真的送达页面——写入回执即广播；宿主设置事件缺席时由存储事件/心跳兜底', async () => {
  const { LocalePreference } = await import('../lib/locale.js')
  const { CortexService } = await import('../lib/service.js')
  const dir = mkTmpDir('cortex-lang2-')
  const settingsFile = path.join(dir, 'settings.yaml')
  fs.writeFileSync(settingsFile, 'locale:\n  preference: zh\n')
  // 事件钩子收集：插件层订阅 settings/document-updated（index.js）后由这里手动触发——
  // 本用例覆盖"宿主事件**不到达**"的真实故障（实机：值已写、事件没来、页面停在旧语言且无任何报错）
  const listeners = []
  const host = { locale: { preference: 'zh' }, seen: [] }
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: (n) => (n === 'settings' ? {
      get: (ns) => host[ns],
      update: async (ns, patch) => { host.seen.push(patch); host[ns] = { ...host[ns], ...patch } }
    } : undefined),
    on: (name, fn) => { listeners.push({ name, fn }); return () => {} }
  }
  const locale = new LocalePreference(ctx, { settingsFile })
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
  const port = 8802
  const ui = createUiServer(svc, { port, locale })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const post = (body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const r = http.request({ host: '127.0.0.1', port, path: '/api/lang', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }))
    })
    r.on('error', reject); r.write(data); r.end()
  })
  // SSE 订阅：像浏览器那样挂着连接，等待 lang 帧
  const frames = []
  const sseReq = http.get({ host: '127.0.0.1', port, path: '/api/events' }, (res) => {
    res.on('data', (c) => {
      for (const line of String(c).split('\n')) {
        if (!line.startsWith('data: ')) continue
        try { const d = JSON.parse(line.slice(6)); if (d.event === 'lang') frames.push(d.value) } catch { /* 分片/忽略 */ }
      }
    })
  })
  sseReq.on('error', () => {})
  await new Promise((r) => setTimeout(r, 300))
  try {
    // ① 写入回执即广播：POST 成功必须把新语言推给已开页面（不依赖宿主事件是否到达）
    const r1 = await post({ lang: 'en' })
    assert.equal(r1.json.ok, true)
    assert.equal(r1.json.pushed, true, 'POST /api/lang 回执自带"已广播"')
    await new Promise((r) => setTimeout(r, 200))
    assert.deepEqual(frames, ['en'], '页面收到 lang=en（SSE 帧）')
    // 语言视图：value 与 pushed 一致（不一致即"值已变但未投递"——实机排查口径）
    const view = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/api/lang' }, (res) => { let b = ''; res.on('data', (c) => { b += c }); res.on('end', () => resolve(JSON.parse(b))) }).on('error', reject)
    })
    assert.equal(view.value, 'en')
    assert.equal(view.pushed, 'en', 'value 与 pushed 一致（无"已变未推"）')
    // ② 宿主事件到达 → 广播（与 ① 去重，不重复推同一值）
    const r2 = await post({ lang: 'zh' })
    assert.equal(r2.json.pushed, true)
    const docListener = listeners.filter((l) => l.name === 'settings/document-updated')
    for (const l of docListener) l.fn('locale', 1)
    assert.equal(ui.broadcastLang(), false, '同一语言重复通知 → 去重不重复推送')
    for (const l of docListener) l.fn('other-ns', 2)
    await new Promise((r) => setTimeout(r, 200))
    assert.deepEqual(frames, ['en', 'zh'], '事件通道同样能送达（且未重复）')
    // ③ **事件通道缺席**（宿主没发事件）：靠存储事件/心跳的兜底投递也能送达
    host.locale = { preference: 'en' } // 模拟"外部改设置后服务已读新值，但事件没到达本插件"
    svc.store.append('tasks', { id: 'x', status: 'running', at: new Date().toISOString() }) // 任意存储写入 → 连接上的兜底投递
    await new Promise((r) => setTimeout(r, 300))
    assert.ok(frames.includes('en'), '存储事件兜底：事件通道缺席时语言仍送达页面（当前 ' + JSON.stringify(frames) + '）')
  } finally {
    sseReq.destroy()
    ui.stop()
  }
})

test('ui: 一键评测真实启动（POST /api/evaluate → status → /api/evaluations 含 origin=ui）', async () => {
  const dir = mkTmpDir('cortex-ui-eval-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8799 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const get = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8799, path }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  const post = (path, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: 8799, path, method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
  try {
    // 启动（无 llm → 后台执行快速失败入 error/done；关键：不再是 queued 占位）
    const start = await post('/api/evaluate', { use_saved: true, models: ['deepseek-v4-flash'] })
    assert.ok(start.ok && start.status === 'running' && start.runId, '应真实启动后台评测（占位已移除）')
    assert.ok(!('queued' in start) && !('note' in start), '响应不再携带 queued/note 占位字段')
    // 轮询至终态（测试环境秒级完成）
    let st = null
    for (let i = 0; i < 60; i++) {
      st = await get('/api/evaluate/status')
      if (st.phase !== 'running') break
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.ok(st && ['done', 'error'].includes(st.phase), '应到达终态（实际 ' + st.phase + '）')
    // 进度按 attempts(evaluationRun=runId) 实计：同源 runId 注入后 done = 子任务数（flash × 7 默认用例）
    assert.equal(st.progress.done, 7, '进度 done 应按留痕 attempts 实计（runId 同源）')
    // evaluations 记录落库且 origin=ui、id 与 POST runId 一致
    const evs = await get('/api/evaluations')
    assert.ok(Array.isArray(evs.runs) && evs.runs.length >= 1, '应有评测运行记录')
    assert.equal(evs.runs[0].origin, 'ui')
    assert.equal(evs.runs[0].id, start.runId, 'evaluations 记录应为同源 runId（进度/留痕/结果一致）')
    // 页面评测不算主模型调用
    assert.equal(svc.store.query('usage', (u) => u.role === 'A').length, 0)
  } finally {
    ui.stop()
  }
})

test('service: updateModelProfile 漂移基线（首测锚定静态基准）→ driftOf 负向 + 持久化 + reset 清除', () => {
  const dir = mkTmpDir('cortex-drift-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.updateModelProfile('deepseek-v4-flash', 'classification', 0.9, 0.95, 0.001, 2000, 2)
  const m0 = svc.model('deepseek-v4-flash')
  assert.equal(m0.baselines.classification, 0.92, '首测应锚定静态质量基线')
  assert.equal(m0.baselineSuccessRate, 0.995, '首测应锚定静态成功率基线')
  const d0 = driftOf(m0, 'classification').quality.delta
  assert.ok(Math.abs(d0) < 0.01, '首测（EMA 首步）漂移应极小（actual=' + d0 + '）')
  svc.updateModelProfile('deepseek-v4-flash', 'classification', 0.3, 0.2, 0.001, 2000, 3)
  const m1 = svc.model('deepseek-v4-flash')
  const d = driftOf(m1, 'classification')
  assert.ok(d && d.quality.delta < -0.05, '质量显著下降应产生负漂移（delta=' + (d && d.quality.delta) + '）')
  assert.equal(m1.baselines.classification, 0.92, '基线首测后不变')
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const m2 = svc2.model('deepseek-v4-flash')
  assert.equal(m2.baselines.classification, 0.92, '重启后基线应恢复')
  assert.ok(driftOf(m2, 'classification').quality.delta < -0.05, '重启后漂移判定保持')
  svc2.resetModelProfiles()
  const m3 = svc2.model('deepseek-v4-flash')
  assert.equal(driftOf(m3, 'classification'), null, '重置后无基线 → 无漂移')
})

test('service: observedMqcOf 边际质量成本（升级达标/不达标/最便宜=Infinity/单候选 null）', () => {
  const ranked = [
    { model: 'pro', quality: 0.9, costPerCall: 0.01 },
    { model: 'flash', quality: 0.5, costPerCall: 0.001 }
  ]
  assert.ok(observedMqcOf(ranked, 'pro') > 10, '升级 ΔQ/ΔC 约 44 → 达标')
  const lowRanked = [{ model: 'pro', quality: 0.5005, costPerCall: 0.01 }, { model: 'flash', quality: 0.5, costPerCall: 0.001 }]
  assert.ok(observedMqcOf(lowRanked, 'pro') < 0.1, '低性价比升级应低于阈值')
  assert.equal(observedMqcOf(ranked, 'flash'), Infinity, '选最便宜（无升级）→ Infinity')
  assert.equal(observedMqcOf([{ model: 'only', quality: 0.8, costPerCall: 0.001 }], 'only'), null, '单候选不可比')
  assert.equal(observedMqcOf([], 'x'), null)
})

test('service: valueAndPareto 性价比与非支配前沿', () => {
  const records = [
    { modelId: 'best', avgQuality: 0.9, successRate: 0.95, avgCost: 0.001 },
    { modelId: 'middle', avgQuality: 0.8, successRate: 0.9, avgCost: 0.002 },
    { modelId: 'dominated2', avgQuality: 0.7, successRate: 0.85, avgCost: 0.002 },
    { modelId: 'free', avgQuality: 0.5, successRate: 0.5, avgCost: 0 }
  ]
  const out = valueAndPareto(records)
  assert.equal(records[0].valueScore, 855, '性价比 = Q×SR/Cost（0.9×0.95/0.001）')
  assert.ok(records[0].valueScore > records[1].valueScore, '性价比排序可区分')
  assert.equal(records[3].valueScore, null, '免费模型（cost 0）不参与比价')
  assert.deepEqual(out.pareto, ['best', 'free'], 'best 支配 middle/dominated2；free 成本低但质量低 → 非支配')
})

test('service: STOP-2 基于真实观测 MQC（低性价比升级触发；全选最便宜不触发）', async () => {
  const dir = mkTmpDir('cortex-stop2-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, mqcThreshold: 0.1 })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.5 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'x', capability: ['classification'], quality_target: 0.85 },
    { goal: 'b', task_type: 'x', capability: ['classification'], quality_target: 0.85 }
  ] })
  const origRoute = svc.routeNodeOne.bind(svc)
  const origExec = svc.executeOneNode.bind(svc)
  try {
    svc.routeNodeOne = (node) => ({
      node,
      decision: { nodeId: node.id, chosen: 'deepseek-v4-pro', provider: 'p', tier: 'L3', mode: 'routed', score: 1, quality: 0.5005, costPerCall: 0.01, reason: 't', degraded: false },
      ranked: [
        { model: 'deepseek-v4-pro', provider: 'p', tier: 'L3', score: 1, quality: 0.5005, successRate: 1, costPerCall: 0.01, latencyP95Ms: 100 },
        { model: 'deepseek-v4-flash', provider: 'p', tier: 'L1', score: 0.9, quality: 0.5, successRate: 1, costPerCall: 0.001, latencyP95Ms: 100 }
      ]
    })
    svc.executeOneNode = async (_task, node, decision) => (node.id === 'T0.1'
      ? { nodeId: node.id, status: 'complete', decision: { ...decision, tier: 'L3' }, cost: 0.01, latencyMs: 5, selfCheck: { confidence: 0.9, completed: ['x'], missing: [] }, quality: null, cacheLevel: null }
      : { nodeId: node.id, status: 'failed', decision: { ...decision, tier: 'L3' }, cost: 0.01, latencyMs: 5, selfCheck: null, quality: null, cacheLevel: null })
    const r1 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1', 'T0.2'] }, parent)
    assert.equal(r1.mqcMet, true, '存在低性价比升级 → 观测 MQC 不达标')
    assert.equal(r1.stop?.code, 'STOP-2', '应触发真实 STOP-2（不再硬编码 true）')
  } finally {
    svc.routeNodeOne = origRoute
    svc.executeOneNode = origExec
  }
})

test('service: 全选最便宜不触发 STOP-2；evaluate 输出 valueScore/pareto', async () => {
  const dir = mkTmpDir('cortex-stop2b-')
  const modelsFile = path.resolve('config/models.yaml')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile, mqcThreshold: 0.1 })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.5 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'x', capability: ['classification'], quality_target: 0.85 },
    { goal: 'b', task_type: 'x', capability: ['classification'], quality_target: 0.85 }
  ] })
  const origRoute = svc.routeNodeOne.bind(svc)
  const origExec = svc.executeOneNode.bind(svc)
  try {
    svc.routeNodeOne = (node) => ({
      node,
      decision: { nodeId: node.id, chosen: 'deepseek-v4-flash', provider: 'p', tier: 'L1', mode: 'routed', score: 1, quality: 0.5, costPerCall: 0.001, reason: 't', degraded: false },
      ranked: [
        { model: 'deepseek-v4-flash', provider: 'p', tier: 'L1', score: 1, quality: 0.5, successRate: 1, costPerCall: 0.001, latencyP95Ms: 100 },
        { model: 'deepseek-v4-pro', provider: 'p', tier: 'L3', score: 0.9, quality: 0.9, successRate: 1, costPerCall: 0.01, latencyP95Ms: 100 }
      ]
    })
    svc.executeOneNode = async (_task, node) => (node.id === 'T0.1'
      ? { nodeId: node.id, status: 'complete', decision: { chosen: 'deepseek-v4-flash', tier: 'L1' }, cost: 0.001, latencyMs: 5, selfCheck: null, quality: null, cacheLevel: null }
      : { nodeId: node.id, status: 'failed', decision: { chosen: 'deepseek-v4-flash', tier: 'L1' }, cost: 0.001, latencyMs: 5, selfCheck: null, quality: null, cacheLevel: null })
    const r2 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1', 'T0.2'] }, parent)
    assert.equal(r2.mqcMet, false, '全选最便宜 → 无 MQC 优化问题')
    assert.notEqual(r2.stop?.code, 'STOP-2', '未升级不得误报 STOP-2')
  } finally {
    svc.routeNodeOne = origRoute
    svc.executeOneNode = origExec
  }
  const out = await svc.evaluate({ models: ['deepseek-v4-flash'], use_saved: false }, null)
  assert.ok(Array.isArray(out.pareto) && out.pareto.includes('deepseek-v4-flash'), '应有 Pareto 前沿输出')
  assert.equal(out.models[0].valueScore, null, '成本 0（无 llm）→ 不参与比价')
})


test('service: 产物落库与媒体策略（artifacts 持久化 + mediaPolicy=reject 集成）', async () => {
  const dir = mkTmpDir('cortex-art-')
  // 真 PNG 文件（产物）
  const png = path.join(dir, 'out.png')
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]))
  const reply = JSON.stringify({
    result: { ok: true },
    artifacts: [{ path: png, mime: 'image/png' }],
    _selfcheck: { completed: ['done'], missing: [], confidence: 0.95, evidence: 'e' }
  })
  const llm = { stream: () => (async function* () {
    yield { type: 'text-delta', text: reply }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: 'completed' }
  })() }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile: null, defaultExecutorModel: 'deepseek-v4-flash' })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: '文本任务', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '产出文件', task_type: 'x', capability: ['general'], quality_target: 0.85 }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete', '合法产物 → 完成')
  assert.equal(res.results[0].artifacts.length, 1, '结果应带产物校验报告')
  const node = svc.store.get('nodes', 'T0.1')
  assert.equal(node.artifacts.length, 1, '节点应落产物报告')
  const att = svc.store.query('attempts', (a) => a.nodeId === 'T0.1').at(-1)
  assert.equal(att.artifacts.length, 1, 'attempts 应落产物报告（审计）')
  // mediaPolicy=reject：媒体输入 → 明确失败诊断（集成口径）
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null, defaultExecutorModel: 'deepseek-v4-flash', mediaPolicy: 'reject' })
  const started2 = await svc2.startTask({ goal: 'g2', input: '处理 clip.mp4', profile: { task_type: 'video', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1 } }, parent)
  svc2.decompose({ task_id: started2.taskId, parent_id: 'T0', children: [{ goal: '处理视频', task_type: 'video', capability: ['general'] }] })
  const res2 = await svc2.execute({ task_id: started2.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res2.results[0].status, 'failed')
  assert.ok(String(res2.results[0].diagnostic ?? '').includes('mediaPolicy=reject'), '拒绝诊断应可审计（diagnostic 字段）')
  assert.equal(svc2.store.query('attempts', (a) => a.nodeId === 'T0.1').at(-1).failureType, 'INPUT_FAILURE', '媒体不支持应按输入问题分类')
})

test('service: decompose 容器化（executor 被拆 → planning，验收 pending 不漏判）', async () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', input: 'x', profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'x', capability: ['general'] }] })
  assert.equal(svc.store.get('nodes', 'T0.1').type, 'executor')
  // 继续拆 T0.1 → 容器化（此前保持 executor 导致任务无法 succeeded）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0.1', replace: true, children: [{ goal: 'a1', task_type: 'x', capability: ['general'] }, { goal: 'a2', task_type: 'x', capability: ['general'] }] })
  assert.equal(svc.store.get('nodes', 'T0.1').type, 'planning', '被拆节点应转容器')
  assert.equal(svc.store.get('nodes', 'T0.1').status, 'decomposed')
  for (const id of ['T0.1.1', 'T0.1.2']) {
    svc.store.update('nodes', { ...svc.store.get('nodes', id), status: 'complete', finalModel: 'x', quality: { overall: 0.9 } })
  }
  await svc.review({ task_id: started.taskId, decisions: [
    { node_id: 'T0.1.1', status: 'complete', next_action: 'accept', confidence: 0.9, missing_items: [] },
    { node_id: 'T0.1.2', status: 'complete', next_action: 'accept', confidence: 0.9, missing_items: [] }
  ] })
  assert.equal(svc.store.get('tasks', started.taskId).status, 'succeeded', '容器化后任务应可成功')
})
test('service: setPolicyEnabled 策略启停（disable 后匹配跳过 → enable 恢复）', () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const finger = buildFingerprint({ task_type: 'structs', domain: 'test', complexity: 0.3, risk: 0.2 })
  svc.store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features })
  svc.store.append('nodes', { id: 'T0', taskId: 't1', parentId: null, type: 'planning', status: 'decomposed', taskType: 'structs' })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'structs', finalModel: 'x' })
  const p = svc.settlePolicy({ task_id: 't1', parent })
  const sameProfile = () => buildFingerprint({ task_type: 'structs', domain: 'test', complexity: 0.3, risk: 0.2 })
  assert.equal(svc.matchStrategy(sameProfile()).source, 'policy_reuse', '沉淀后应命中')
  const off = svc.setPolicyEnabled(p.policyId, false)
  assert.equal(off.enabled, false)
  assert.equal(svc.matchStrategy(sameProfile()).source, 'fresh_plan', '禁用后匹配应跳过（受控变更）')
  svc.setPolicyEnabled(p.policyId, true)
  const back = svc.matchStrategy(sameProfile())
  assert.equal(back.source, 'policy_reuse', '重新启用后恢复命中（回滚路径）')
})

test('service: review 决策附上下文快照（节点质量/Gate1 自检/执行模型）', async () => {
  const svc = makeService()
  svc.store.append('tasks', { id: 't1', status: 'running', goal: 'g', profile: {}, fingerprint: {} })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', goal: '抽取条款', quality: { overall: 0.93 }, finalModel: 'Qwen3.8-9B-GGUF' })
  svc.store.append('attempts', { id: 'att1', taskId: 't1', nodeId: 'T0.1', model: 'Qwen3.8-9B-GGUF', status: 'complete', selfCheck: { confidence: 0.8, completed: ['a'], missing: ['b'], evidence: 'e' } })
  const res = await svc.review({ task_id: 't1', decisions: [{ node_id: 'T0.1', status: 'complete', next_action: 'accept', confidence: 0.9, missing_items: [] }] })
  const rec = res.decisions[0]
  assert.equal(rec.node_goal, '抽取条款')
  assert.equal(rec.node_quality, 0.93, '决策应携带节点质量分')
  assert.equal(rec.node_selfcheck.confidence, 0.8, '决策应携带 Gate1 自检快照')
  assert.equal(rec.node_model, 'Qwen3.8-9B-GGUF')
})

test('ui: SSE 首帧可达 + 客户端断开干净清理（res close 语义防回归）', async () => {
  const dir = mkTmpDir('cortex-sse-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8799 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    // 收到 retry 首帧（此前 req.on(close) 误用 → 0 字节挂断 → 浏览器"一直重连中"）
    const frame = await new Promise((resolve, reject) => {
      const s = http.get({ host: '127.0.0.1', port: 8799, path: '/api/events' }, (res) => {
        let b = ''
        res.on('data', (c) => {
          b += c
          if (b.includes('retry:')) {
            s.destroy()
            resolve(b)
          }
        })
      })
      s.on('error', reject)
      setTimeout(() => { s.destroy(); reject(new Error('sse timeout')) }, 4000)
    })
    assert.ok(frame.includes('retry: 3000'), 'SSE 应收到首帧')
    // 断开后存储事件不再推送（清理生效）：dispose 幂等，无未捕获异常
    svc.store.append('kpi', { id: 'after-close', v: 1 })
    assert.ok(true, '断开后写入不应引发异常')
  } finally {
    ui.stop()
  }
})
// ─────────────────────── 统计确定性 + compute 节点 ───────────────────────

test('service: 统计节点 = 提取投票（早停）+ 引擎确定性计算——模型只提取，计数不入模型', async () => {
  const dir = mkTmpDir('cortex-stat-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计', profile: { task_type: 'statistics', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['summarization'] } }, parent)
  // goal 用"数量"（命中统计但推断 count 兜底——"出现次数"会推断词频，见词频测试）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '统计术语数量', task_type: 'statistics', capability: ['summarization'], input: '风险 风险 合规 风险', quality_target: 0.85 }] })
  const node = svc.store.get('nodes', 'T0.1')
  const task = svc.store.get('tasks', started.taskId)
  const budget = svc.budgetOf(task)
  const m1 = svc.model('deepseek-v4-flash')
  const decision = { nodeId: 'T0.1', chosen: m1.id, provider: m1.provider, tier: m1.tier, mode: 'balanced' }
  let calls = 0
  const mkOut = (records) => ({
    status: 'complete', stopReason: 'completed', usage: { input: 10, output: 5, cached: 0 }, cost: 0.000001,
    latencyMs: 3, gate0: { ok: true, violations: [] }, selfCheck: { confidence: 0.9, completed: 1, missing: 0 },
    artifactReports: null, diagnostic: null, fallbackUsed: false, precheck: false, fromCache: false, value: { records }
  })
  // 轮1/轮2 记录一致（同模型）→ 早停：仅 2 轮提取 + 引擎计算
  const spawnExtract = async () => { calls++; return mkOut([{ t: '风险' }, { t: '合规' }]) }
  const res = await svc.runStatisticsNode(task, node, [m1, m1], {}, budget, parent, spawnExtract, decision)
  assert.equal(res.status, 'complete')
  assert.equal(calls, 2, '两轮一致应早停（节省）')
  assert.equal(res.statistics.earlyStopped, true)
  const done = svc.store.get('nodes', 'T0.1')
  assert.equal(done.status, 'complete')
  assert.equal(done.finalModel, 'engine', '引擎为最终执行者')
  assert.equal(done.quality_source, 'engine', '确定性结果标记 engine')
  assert.equal(done.resultValue.stats.count, 2, '计数由引擎确定')
  assert.equal(done.resultValue.records, 2)
  const attempts = svc.store.query('attempts', (a) => a.nodeId === 'T0.1')
  const extracts = attempts.filter((a) => a.kind === 'extract')
  assert.equal(extracts.length, 2, '提取轮 attempts（kind=extract）')
  assert.ok(extracts.every((a) => a.repeat === true && a.model === m1.id), '提取轮标记 repeat+真实模型')
  const compute = attempts.find((a) => a.kind === 'statistics-compute')
  assert.ok(compute, '应有引擎计算 attempt')
  assert.equal(compute.model, 'engine')
  assert.equal(compute.tier, 'L0')
  assert.equal(compute.role, 'L0')
  assert.equal(compute.cost, 0, '引擎计算零成本')
  assert.equal(compute.selfCheck.confidence, 1, '确定性输出自检满分')
  const usage = svc.store.query('usage', (u) => u.nodeId === 'T0.1')
  assert.ok(usage.some((u) => u.kind === 'statistics-compute' && u.role === 'L0' && u.cost === 0), '引擎 usage 行（role=L0）')
})

test('service: 统计多数决合并——多数票记录纳入、孤票排除；schema 映射与未映射键拒绝', async () => {
  const dir = mkTmpDir('cortex-stat2-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['summarization'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '统计计数', task_type: 'statistics', capability: ['summarization'], input: 'a b c d' }] })
  const task = svc.store.get('tasks', started.taskId)
  const budget = svc.budgetOf(task)
  const m1 = svc.model('deepseek-v4-flash')
  const decision = { nodeId: 'T0.1', chosen: m1.id, provider: m1.provider, tier: m1.tier, mode: 'balanced' }
  const mkOut = (records) => ({ status: 'complete', stopReason: 'completed', usage: { input: 1, output: 1, cached: 0 }, cost: 0.000001, latencyMs: 1, gate0: { ok: true, violations: [] }, selfCheck: { confidence: 0.9, completed: 1, missing: 0 }, artifactReports: null, diagnostic: null, fallbackUsed: false, precheck: false, fromCache: false, value: { records } })
  // 3 轮：少 c（部分），多有 d（孤票）→ 合并后 a/b/c（c 2/3 票；d 1/3 排除）
  const seq = [[{ t: 'a' }, { t: 'b' }, { t: 'c' }], [{ t: 'a' }, { t: 'b' }], [{ t: 'a' }, { t: 'b' }, { t: 'c' }, { t: 'd' }]]
  let i = 0
  const res = await svc.runStatisticsNode(task, svc.store.get('nodes', 'T0.1'), [m1, m1, m1], {}, budget, parent, async () => mkOut(seq[i++]), decision)
  assert.equal(res.status, 'complete')
  assert.equal(res.statistics.rounds, 3, '轮间不一致不早停')
  const done = svc.store.get('nodes', 'T0.1')
  assert.equal(done.resultValue.records, 3, '孤票 d 排除（多数决）')
  assert.equal(done.statistics.merged, 3)
  // schema 映射：count 键 → 引擎精确值
  const node2 = { ...svc.store.get('nodes', 'T0.1'), id: 'T0.2', output_schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number' } }, required: ['count'] } }
  svc.store.append('nodes', { id: 'T0.2', taskId: started.taskId, parentId: 'T0', type: 'executor', status: 'pending', goal: '统计计数', taskType: 'statistics', input: 'a b c d', output_schema: node2.output_schema })
  const res2 = await svc.runStatisticsNode(task, node2, [m1], {}, budget, parent, async () => mkOut([{ t: 'a' }, { t: 'b' }, { t: 'c' }]), decision)
  assert.equal(res2.status, 'complete')
  const done2 = svc.store.get('nodes', 'T0.2')
  assert.deepEqual(done2.resultValue, { count: 3 }, 'output_schema 键名映射')
  assert.equal(done2.quality_source, 'engine')
  // 未映射键（additionalProperties:false）→ 确定性拒绝（不编造）
  const node3 = { ...svc.store.get('nodes', 'T0.1'), id: 'T0.3', output_schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number' }, summary: { type: 'string' } }, required: ['count', 'summary'] } }
  svc.store.append('nodes', { id: 'T0.3', taskId: started.taskId, parentId: 'T0', type: 'executor', status: 'pending', goal: '统计', taskType: 'statistics', input: 'x', output_schema: node3.output_schema })
  const res3 = await svc.runStatisticsNode(task, node3, [m1], {}, budget, parent, async () => mkOut([{ t: 'a' }]), decision)
  assert.equal(res3.status, 'failed', '未映射键应确定性拒绝')
  assert.ok(String(res3.reason).includes('无法由引擎确定性计算'), '拒绝原因可审计')
  // 全部提取失败 → 节点 failed（恢复链兜底）
  const res4 = await svc.runStatisticsNode(task, { ...svc.store.get('nodes', 'T0.1'), id: 'T0.4', input: 'x' }, [m1, m1], {}, budget, parent, async () => ({ status: 'failed', stopReason: 'error', usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 1, gate0: { ok: false, violations: ['x'] }, selfCheck: null, artifactReports: null, diagnostic: 'extract-fail', fallbackUsed: false, precheck: false, fromCache: false, value: null }), decision)
  assert.equal(res4.status, 'failed')
  assert.ok(String(res4.reason).includes('statistics-extract'), '提取全失败 → failed 链')
})

test('service: compute 节点——decompose 透传 + 引擎执行 + 依赖父结果 + 文本统计', async () => {
  const dir = mkTmpDir('cortex-compute-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计风控记录', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.05, capability: ['structured_extraction'] } }, parent)
  // compute 子节点：decompose 透传 type + compute 规格 + 数组输入
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '计数风控记录', task_type: 'statistics', type: 'compute', compute: { ops: [{ op: 'count' }] }, input: [{ k: 'a' }, { k: 'b' }], quality_target: 0.8 }
  ] })
  assert.equal(svc.store.get('nodes', 'T0.1').type, 'compute', 'compute 类型应透传')
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete', '引擎直接执行（零模型）')
  const done = svc.store.get('nodes', 'T0.1')
  assert.equal(done.finalModel, 'engine')
  assert.equal(done.resultValue.stats.count, 2)
  assert.equal(done.quality_source, 'engine')
  const att = svc.store.query('attempts', (a) => a.nodeId === 'T0.1').at(-1)
  assert.equal(att.kind, 'compute')
  assert.equal(att.tier, 'L0')
  assert.equal(att.cost, 0)
  // 依赖父结果：extract → compute（depends_on 取父 resultValue）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0.1', replace: true, children: [
    { goal: '提取记录', task_type: 'structured_extraction', capability: ['structured_extraction'], input: '原文' },
    { goal: '计数', task_type: 'statistics', type: 'compute', compute: { ops: [{ op: 'count' }] }, input: null, depends_on: ['T0.1.1'] }
  ] })
  svc.store.update('nodes', { id: 'T0.1.1', taskId: started.taskId, status: 'complete', finalModel: 'm', resultValue: { records: [{ x: 1 }, { x: 2 }, { x: 3 }] } })
  const res2 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1.2'] }, parent)
  assert.equal(res2.results[0].status, 'complete', '依赖父结果应可用')
  assert.equal(svc.store.get('nodes', 'T0.1.2').resultValue.stats.count, 3)
  // 文本统计：word_count（显式 _id 避免与既有 T0.1 冲突）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { _id: 'T0.3', goal: '统计字数', task_type: 'statistics', type: 'compute', compute: { ops: [{ op: 'word_count' }] }, input: 'hello world 你好' }
  ] })
  const wid = 'T0.3'
  const res3 = await svc.execute({ task_id: started.taskId, node_ids: [wid] }, parent)
  assert.equal(res3.results[0].status, 'complete')
  assert.equal(svc.store.get('nodes', wid).resultValue.stats.word_count, 3)
})

test('service: resolveComputeInput 接受 accepted 依赖结果（验收后重跑不丢数据源）', () => {
  const svc = makeService()
  const task = { id: 't-compute-accepted', input: 'fallback' }
  svc.store.append('nodes', {
    id: 'T0.1', taskId: task.id, type: 'executor', status: 'accepted',
    resultValue: { records: [{ id: 1 }, { id: 2 }] }
  })
  const node = { taskId: task.id, type: 'compute', depends_on: ['T0.1'], input: null }
  assert.deepEqual(svc.resolveComputeInput(node, task), { records: [{ id: 1 }, { id: 2 }] },
    'accepted 与 complete 同为可消费完成结果（旧实现只认 complete → 退回 fallback/空）')
  // 失败依赖不可消费：仍回退 task.input
  svc.store.update('nodes', { ...svc.store.getNode(task.id, 'T0.1'), status: 'failed' })
  assert.equal(svc.resolveComputeInput(node, task), 'fallback', 'failed 依赖不得作为数据源')
})

test('service: E 级引擎结果自动验收——确定性结果免 A 评审', async () => {
  const svc = makeService()
  svc.store.append('tasks', { id: 't1', status: 'running', goal: 'g', profile: {}, fingerprint: {} })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', goal: '统计计数', taskType: 'statistics', quality: { overall: 1, hardFails: [], pass: true }, quality_source: 'engine' })
  svc.store.append('nodes', { id: 'T0.2', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', goal: '分类短文本', taskType: 'classification', quality: { overall: 0.97, hardFails: [], pass: true } })
  svc.store.append('attempts', { id: 'a1', taskId: 't1', nodeId: 'T0.1', model: 'engine', status: 'complete', selfCheck: { confidence: 1, completed: 1, missing: 0 } })
  svc.store.append('attempts', { id: 'a2', taskId: 't1', nodeId: 'T0.2', model: 'm', status: 'complete', selfCheck: { confidence: 0.96, completed: ['x'], missing: [] } })
  const res = await svc.review({ task_id: 't1', auto: true, parent: null })
  assert.equal(res.recorded, 2, '引擎节点（E 级）+ 常规 L 级均自动验收')
  assert.ok(res.decisions.every((d) => d.source === 'auto' && d.next_action === 'accept'), '确定性结果免 A 评审')
  assert.equal(svc.store.get('tasks', 't1').status, 'succeeded', '全部自动接受 → 任务成功')
})
// ─────────────────────── L0 能力库（AI 生成/先查后建/积累） ───────────────────────

test('service: L0 能力库 API——add 校验入库 / run / list / remove / 持久化恢复 / 非法拒绝', async () => {
  const dir = mkTmpDir('cortex-l0api-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // add：完整校验（样例 + 禁词 + 确定性）通过才入库
  const added = await svc.l0Api('add', {
    name: '列表计数', code: 'function run(input){ return {n: Array.isArray(input) ? input.length : 0} }',
    keywords: ['计数', '统计'], sampleInput: ['a'], sampleOutput: { n: 1 }
  })
  assert.equal(added.validated, true, '校验通过应入库')
  const id = added.capability.id
  assert.ok(fs.existsSync(path.join(dir, 'l0_capabilities.json')), '应持久化到 l0_capabilities.json')
  // run：确定性试运行 + uses 累计
  const ran = await svc.l0Api('run', { id, input: ['x', 'y', 'z'] })
  assert.deepEqual(ran.output, { n: 3 })
  assert.equal(ran.capability.uses, 1)
  // list 摘要
  const list = await svc.l0Api('list')
  assert.equal(list.summary.capabilities, 1)
  assert.equal(list.summary.uses, 1)
  // 重启恢复（跨重启积累）
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.ok(svc2.l0List().some((s) => s.id === id), '重启后能力应保留')
  // 非法代码拒绝（禁词：require/Date/异步）——未验证代码绝不入库
  await assert.rejects(() => svc.l0Api('add', { name: 'bad', code: 'function run(i){ return require("fs") }' }), /禁止|编译失败/)
  await assert.rejects(() => svc.l0Api('add', { name: 'bad', code: 'async function run(i){ return 1 }' }), /禁止|编译失败/, 'async 应拒绝')
  await assert.rejects(() => svc.l0Api('add', { name: 'bad', code: 'function run(i){ return Date.now() }' }), /禁止|编译失败/)
  // 样例校验失败拒绝（输出 ≠ 预期）
  await assert.rejects(() => svc.l0Api('add', { name: 'bad2', code: 'function run(i){ return {n: 9} }', sampleInput: ['a'], sampleOutput: { n: 1 } }), /样例校验失败/)
  // remove
  const removed = await svc.l0Api('remove', { id })
  assert.equal(removed.removed, id)
  assert.equal((await svc.l0Api('list')).capabilities.length, 0)
})

test('service: L0 执行路径——先查后建：显式命中直跑 / 缺失 AI 生成 / 校验失败拒绝 / 关键词命中 / 连续失败禁用', async () => {
  const dir = mkTmpDir('cortex-l0run-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // 本场景含多次 L0 生成（S 调用）——放宽配额至覆盖场景（配额本身另测；默认 0.30 占比对小任务会先触发门控）
  svc.config.sTierQuota = { maxCallsPerNode: 2, maxCostPerTask: 1, maxCostRatio: 1.5 }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 预置能力（手工 add，模拟已积累）
  const added = await svc.l0Api('add', {
    name: '列表计数', code: 'function run(input){ return {count: Array.isArray(input) ? input.length : 0} }',
    keywords: ['计数'], sampleInput: ['a'], sampleOutput: { count: 1 }
  })
  const started = await svc.startTask({ goal: '统计风控', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.05, capability: ['general'] } }, parent)
  // ① 显式 l0 id 命中 → 引擎执行（零成本；先查后建）
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.1', goal: '计数', task_type: 'statistics', type: 'compute', l0: added.capability.id, input: ['a', 'b', 'c'], quality_target: 0.8 }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete')
  assert.deepEqual(res.results[0].value, { count: 3 }, 'L0 引擎确定性输出')
  const att = svc.store.query('attempts', (a) => a.nodeId === 'T0.1').at(-1)
  assert.equal(att.kind, 'l0')
  assert.equal(att.role, 'L0')
  assert.equal(att.cost, 0)
  assert.equal(att.l0Source, 'id')
  // ② 缺失 + auto_l0 → AI 生成（mock llm 合法代码）→ 校验入库 → 执行完成
  const llm = fakeLlm(['function run(input){ return {unique: Array.isArray(input) ? [...new Set(input)] : []} }'])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.2', goal: '去重列表', task_type: 'statistics', type: 'compute', l0: 'dedup-list', input: [1, 2, 2, 3], quality_target: 0.8 }] })
  const res2 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.2'] }, parent)
  assert.equal(res2.results[0].status, 'complete', '缺失能力应自动生成后执行')
  assert.deepEqual(res2.results[0].value.unique, [1, 2, 3])
  const gen = svc.l0List().find((s) => String(s.name).includes('去重'))
  assert.ok(gen, '生成的能力应入库（积累）')
  assert.equal(gen.createdBy, 'ai')
  assert.ok(gen.code.includes('Set'), '库中代码为生成器产出')
  // ③ 生成校验失败（非法代码）→ 节点 failed（未验证代码不执行）
  const llm2 = fakeLlm(['function run(i){ return fs.readFileSync("/etc/passwd") }'])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm2 : undefined) })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.3', goal: '安全变换', task_type: 'statistics', type: 'compute', l0: 'bad-cap', input: [1], quality_target: 0.8 }] })
  const res3 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.3'] }, parent)
  assert.equal(res3.results[0].status, 'failed')
  assert.ok(String(res3.results[0].reason).includes('L0 校验失败') || String(res3.results[0].reason).includes('禁止'), '非法生成应拒绝并留痕')
  // ④ 关键词命中已有（节点未声明 l0）→ 直跑已积累能力
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.4', goal: '列表计数任务', task_type: 'statistics', type: 'compute', input: [7, 8], quality_target: 0.8 }] })
  const res4 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.4'] }, parent)
  assert.equal(res4.results[0].status, 'complete')
  assert.equal(res4.results[0].l0?.source, 'keyword', '关键词命中已积累能力')
  assert.deepEqual(res4.results[0].value, { count: 2 })
  // ⑤ 连续失败自动禁用（劣质能力不积累误导）——add 校验用合法样例；执行时输入不满足 → 运行失败
  const bad = await svc.l0Api('add', { name: '空输入触发', code: 'function run(i){ if (!Array.isArray(i)) throw new Error("needs-array"); return {n: i.length} }', keywords: ['独占词'], sampleInput: ['a'], sampleOutput: { n: 1 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.5', goal: '独占词任务', task_type: 'statistics', type: 'compute', l0: bad.capability.id, input: { bad: 1 }, quality_target: 0.8 }] })
  for (let i = 0; i < 3; i++) await svc.execute({ task_id: started.taskId, node_ids: ['T0.5'] }, parent)
  const badSpec = svc.l0List().find((s) => s.id === bad.capability.id)
  assert.equal(badSpec.failures, 3, '失败统计累计')
  assert.equal(badSpec.disabled, true, '连续失败应禁用')
})
test('service: L0 生成器 JSON 包装兼容——{"code":...} 外壳接受', async () => {
  const dir = mkTmpDir('cortex-l0wrap-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 生成器返回未知键 JSON 包装（模型常见：{js/note/…}，键名不可枚举）——应经递归兜底找到 function run 并执行
  const llm = fakeLlm([JSON.stringify({ js: 'function run(i){ return {double: (Number(i)||0)*2} }', note: 'wrapped by model' })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: '数值翻倍', profile: { task_type: 'statistics', complexity: 0.2, risk: 0.1, quality_requirement: 0.8, budget_limit: 0.05, capability: ['general'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.1', goal: '数值翻倍', task_type: 'statistics', type: 'compute', l0: 'double-x', input: 21, quality_target: 0.8 }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete', 'JSON 包装代码应被接受并执行')
  assert.deepEqual(res.results[0].value, { double: 42 })
  const gen = svc.l0List().find((s) => s.id.startsWith('l0-数值翻倍'))
  assert.ok(gen && gen.createdBy === 'ai', '应入库（v' + (gen?.version ?? '?') + '）')
})
test('service: 已验收节点不重复评审——accepted 跳过自动评审', async () => {
  const svc = makeService()
  svc.store.append('tasks', { id: 't1', status: 'running', goal: 'g', profile: {}, fingerprint: {} })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'accepted', goal: '已验收' })
  svc.store.append('nodes', { id: 'T0.2', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', goal: '短文本分类', taskType: 'classification', quality: { overall: 0.98, hardFails: [], pass: true } })
  svc.store.append('attempts', { id: 'a2', taskId: 't1', nodeId: 'T0.2', model: 'm', status: 'complete', selfCheck: { confidence: 0.95, completed: ['x'], missing: [] } })
  // 无 llm → 仅自动部分；已验收节点不再进入任何决策（避免重复 review-agent 花冤枉钱）
  const dec = await svc.reviewAutoDecisions('t1', null)
  assert.equal(dec.length, 1, '只应产生 T0.2 的自动决策')
  assert.equal(dec[0].node_id, 'T0.2')
})
test('service: 词频统计归一化——模型给 {term,count} 偷懒形状仍确定性统计口径一致', async () => {
  const dir = mkTmpDir('cortex-tf-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计词频', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.05, capability: ['summarization'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '统计风险类词频与出现次数', task_type: 'statistics', capability: ['summarization'], input: '风险 风险 合规' }] })
  const task = svc.store.get('tasks', started.taskId)
  const budget = svc.budgetOf(task)
  const m1 = svc.model('deepseek-v4-flash')
  const decision = { nodeId: 'T0.1', chosen: m1.id, provider: m1.provider, tier: m1.tier, mode: 'balanced' }
  const mkOut = (records) => ({ status: 'complete', stopReason: 'completed', usage: { input: 1, output: 1, cached: 0 }, cost: 0.000001, latencyMs: 1, gate0: { ok: true, violations: [] }, selfCheck: { confidence: 0.9, completed: 1, missing: 0 }, artifactReports: null, diagnostic: null, fallbackUsed: false, precheck: false, fromCache: false, value: { records } })
  // 模型偷懒输出预统计形状且去重、自带 count 标注（两轮一致 → 早停）——倍率复录保真频次
  const res = await svc.runStatisticsNode(task, svc.store.get('nodes', 'T0.1'), [m1, m1], {}, budget, parent, async () => mkOut([{ term: '风险', count: 2 }, { term: '合规', count: 1 }]), decision)
  assert.equal(res.status, 'complete')
  const tf = svc.store.get('nodes', 'T0.1').resultValue.stats.term_frequency
  assert.deepEqual(tf, [{ term: '风险', count: 2 }, { term: '合规', count: 1 }], '词元剔除 + 计数倍率复录：词频不失真（风险×2/合规×1）')
  assert.equal(svc.store.get('nodes', 'T0.1').quality_source, 'engine')
})
test('service: 纯文本统计直算——词频/字数零模型精确；重跑逐位一致', async () => {
  const dir = mkTmpDir('cortex-txtstat-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计词频', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.05, capability: ['summarization'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '统计风险词频', task_type: 'statistics', capability: ['summarization'], input: '风险 风险 合规 流程 风险 整改', quality_target: 0.85 }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete')
  assert.equal(res.results[0].statistics.kind, 'statistics-text', '纯文本统计走直算（零模型）')
  const tf = svc.store.get('nodes', 'T0.1').resultValue.stats.term_frequency
  const byTerm = Object.fromEntries(tf.map((x) => [x.term, x.count]))
  assert.equal(byTerm['风险'], 3, '词频精确（源文本直接 tokenize）')
  assert.equal(byTerm['合规'], 1)
  const attempts = svc.store.query('attempts', (a) => a.nodeId === 'T0.1')
  assert.equal(attempts.length, 1, '无提取轮（零模型调用）')
  assert.equal(attempts[0].kind, 'statistics-text')
  assert.equal(attempts[0].role, 'L0')
  assert.equal(attempts[0].cost, 0)
  // 重跑逐位一致（确定性）
  const res2 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(JSON.stringify(res2.results[0].value), JSON.stringify(res.results[0].value) === JSON.stringify(res2.results[0].value) ? JSON.stringify(res.results[0].value) : 'x', '重跑逐位一致')
  // 字数直算
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.2', goal: '统计字数', task_type: 'statistics', type: 'compute', input: 'abcde', quality_target: 0.8 }] })
  const res3 = await svc.execute({ task_id: started.taskId, node_ids: ['T0.2'] }, parent)
  assert.equal(res3.results[0].status, 'complete')
  assert.equal(svc.store.get('nodes', 'T0.2').resultValue.stats.char_count, 5)
})

test('service: 纯文本 compute+output_schema 契约映射——word_count/term_frequency 落地不丢、不判失败', async () => {
  const dir = mkTmpDir('cortex-txtschema-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计文本', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.05, capability: ['structured_extraction'] } }, parent)
  // Bug A：output_schema 声明 word_count——schemaKeyToOp 此前无映射 → unmapped+additionalProperties:false → gate0 fail
  // Bug B：纯文本（input 为字符串，无 records）schema 映射 term_frequency——此前用 records??[] 重算成空，丢真实词频
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.1', goal: '统计风险/合规词频与字数', task_type: 'statistics', type: 'compute', input: '风险 风险 合规 流程 风险', compute: { ops: [{ op: 'term_frequency' }, { op: 'word_count' }] }, output_schema: { type: 'object', additionalProperties: false, properties: { term_frequency: { type: 'array', items: { type: 'object', properties: { term: { type: 'string' }, count: { type: 'number' } } } }, word_count: { type: 'number' } }, required: ['term_frequency', 'word_count'] } }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.equal(res.results[0].status, 'complete', 'schema 声明 word_count 的 compute 节点不得被判无法确定性计算')
  const v = res.results[0].value
  const byTerm = Object.fromEntries((v.term_frequency ?? []).map((x) => [x.term, x.count]))
  assert.equal(byTerm['风险'], 3, '纯文本 term_frequency 落地真实词频（不被 records??[] 算成空）')
  assert.equal(v.word_count, 5, 'word_count 键映射落值（文本 5 词）')
})

test('service: planAgent 契约缝隙修复——compute_spec⇒compute / 语义依赖解析 / 提取结果→词频 ranking', async () => {
  const dir = mkTmpDir('cortex-pair-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计术语词频排行', input: { 合同: '风险 风险 合规' }, profile: { task_type: 'statistics', complexity: 0.4, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.05, capability: ['structured_extraction'] } }, parent)
  // ① compute_spec 存在（无 type）→ 引擎节点（planAgent 常给 type:executor+compute 规格）
  const d1 = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ _id: 'T0.1', goal: '对提取记录做词频排行', task_type: 'statistics', compute: { ops: [{ op: 'term_frequency' }] }, input: null }] })
  assert.equal(d1.created[0].type, 'compute', 'compute 规格 ⇒ 引擎节点')
  // ② 语义依赖引用解析（term_records_extraction → 提取器 id）
  const d2 = svc.decompose({ task_id: started.taskId, parent_id: 'T0.1', replace: true, children: [
    { _id: 'T0.1.1', goal: '提取术语记录', task_type: 'structured_extraction', capability: ['structured_extraction'], input: '原文' },
    { _id: 'T0.1.2', goal: '对提取记录做词频排行', task_type: 'statistics', compute: { ops: [{ op: 'term_frequency' }] }, depends_on: ['term_records_extraction'], input: null, output_schema: { type: 'object', properties: { ranking: { type: 'array', items: { type: 'object', properties: { term: { type: 'string' }, count: { type: 'number' } }, required: ['term', 'count'] } } }, required: ['ranking'] } }
  ] })
  assert.deepEqual(d2.created.find((n) => n.id === 'T0.1.2').depends_on, ['T0.1.1'], '语义引用解析为真实 id')
  // ③ 提取结果 → 词频 ranking（归一化 + 契约映射）
  svc.store.update('nodes', { id: 'T0.1.1', taskId: started.taskId, status: 'complete', finalModel: 'm', resultValue: { records: [{ term: '风险', position: 1 }, { term: '风险', position: 2 }, { term: '合规', position: 3 }] } })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1.2'] }, parent)
  assert.equal(res.results[0].status, 'complete', '提取→引擎词频排行闭环')
  assert.deepEqual(res.results[0].value, { ranking: [{ term: '风险', count: 2 }, { term: '合规', count: 1 }] }, 'ranking 契约映射（词元归一化后精确）')
})

test('service: 依赖引用——显式大写 id 精确命中（防语义兜底误映射）', async () => {
  const dir = mkTmpDir('cortex-depid-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计词频', input: { 合同: '风险 风险' }, profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.05, capability: ['structured_extraction'] } }, parent)
  // 依赖引用用**节点真实 id（含大写 T）**——resolveDep 已 toLowerCase，旧逻辑 `n.id === rf` 恒 false
  // → 语义兜底把显式 'T0.1.1' 误映射为唯一提取器（重复/错配，统计节点丢失真实数据源）。
  const d = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { _id: 'T0.1.1', goal: '提取术语记录', task_type: 'structured_extraction', capability: ['structured_extraction'], input: '原文' },
    { _id: 'T0.1.2', goal: '对提取记录做词频排行', task_type: 'statistics', compute: { ops: [{ op: 'term_frequency' }] }, depends_on: ['T0.1.1'], input: null },
    { _id: 'T0.1.3', goal: '再次对提取记录做词频排行', task_type: 'statistics', compute: { ops: [{ op: 'term_frequency' }] }, depends_on: ['T0.1.1', 'T0.1.2'], input: null }
  ] })
  const n2 = d.created.find((n) => n.id === 'T0.1.2')
  assert.deepEqual(n2.depends_on, ['T0.1.1'], '显式大写 id 依赖精确命中（不被语义解析吞掉）')
  const n3 = d.created.find((n) => n.id === 'T0.1.3')
  assert.deepEqual(n3.depends_on, ['T0.1.1', 'T0.1.2'], '多 id 依赖逐项精确命中，不重复/不掺入非目标节点')
})

test('service: 多次 decompose 节点 id 不碰撞——新增子节点避开既有同级 id，防树破坏', async () => {
  const dir = mkTmpDir('cortex-idcoll-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '分析文档', profile: { task_type: 'document_analysis', complexity: 0.4, risk: 0.3, quality_requirement: 0.8, budget_limit: 0.05, capability: ['structured_extraction'] } }, parent)
  // 第 1 次 decompose：3 个提取器
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '提取 docA', task_type: 'structured_extraction', capability: ['structured_extraction'] },
    { goal: '提取 docB', task_type: 'structured_extraction', capability: ['structured_extraction'] },
    { goal: '提取 docC', task_type: 'structured_extraction', capability: ['structured_extraction'] }
  ] })
  // 第 2 次：嵌套拆解 T0.1（容器化）——新增 T0.1.1/T0.1.2，但 T0.1 本身仍在
  svc.decompose({ task_id: started.taskId, parent_id: 'T0.1', children: [
    { goal: '提取金额', task_type: 'structured_extraction', capability: ['structured_extraction'] },
    { goal: '提取期限', task_type: 'structured_extraction', capability: ['structured_extraction'] }
  ] })
  // 第 3 次：再加一个**汇总节点**（无 _id）——旧逻辑会按 `${parentId}.${index+1}` 生成 T0.1 与既有容器碰撞
  const d3 = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '汇总报告', task_type: 'summarization', capability: ['summarization'], depends_on: ['T0.1', 'T0.2', 'T0.3'] }
  ] })
  const agg = d3.created[0]
  assert.notEqual(agg.id, 'T0.1', '新增节点不得复用既有同级 id（碰撞会覆盖已拆解容器，破坏树）')
  assert.ok(agg.id.startsWith('T0.'), '新节点仍应挂在父级下')
  // 碰撞后既有节点仍在
  assert.ok(svc.store.getNode(started.taskId, 'T0.1'), '碰撞修复后 T0.1 容器保留')
  assert.ok(svc.store.getNode(started.taskId, 'T0.1.1'), 'T0.1.1 子节点保留')
  assert.ok(svc.store.getNode(started.taskId, 'T0.1.2'), 'T0.1.2 子节点保留')
})

test('service: S 档配额门控——planAgent 回退次强 / L0 生成拦截 / 配置可调', async () => {
  const dir = mkTmpDir('cortex-stier-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.config.sTierQuota = { maxCallsPerNode: 1, maxCostPerTask: 1, maxCostRatio: 1.5 }
  const parent = { session: { id: 's1', header: {} }, options: {} }
  // 预置 T0 节点级 S 调用已达上限（attempts tier L3 ×1，maxCallsPerNode=1）
  svc.store.append('nodes', { id: 'T0', taskId: 't1', parentId: null, type: 'planning', status: 'decomposed', taskType: 'statistics' })
  svc.store.append('tasks', { id: 't1', status: 'running', goal: '统计', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.05 }, fingerprint: {} })
  svc.store.append('attempts', { id: 'att-s', taskId: 't1', nodeId: 'T0', model: 'deepseek-v4-pro', tier: 'L3', status: 'complete', kind: 'plan-agent' })
  svc.store.append('usage', { id: 'us-s', taskId: 't1', nodeId: 'T0', role: 'C', kind: 'plan-agent', model: 'deepseek-v4-pro', tier: 'L3', tokens: { input: 10, output: 5, cached: 0 }, cost: 0.001 })
  const strongest = svc.strongestOf()
  // ① planAgent：门控拦截 → 回退次强非 S 模型
  const llm = fakeLlm([JSON.stringify({ children: [{ goal: '子目标A', task_type: 'classification', capability: ['classification'], quality_target: 0.8 }] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const plan = await svc.decompose({ task_id: 't1', parent_id: 'T0', auto: true, parent })
  assert.equal(plan.source, 'plan-agent')
  assert.notEqual(plan.planner, strongest.model.id, '配额超限应回退次强（非 S）')
  assert.ok(plan.planner !== 'deepseek-v4-pro', 'planAgent 不得再调 S')
  // ② L0 生成：配额拦截（节点级已达上限）→ 明确报错（不产生无预算调用）
  const g = await svc.generateL0({ id: 'T0', goal: '生成工具', input: [1] }, svc.store.get('tasks', 't1'))
  assert.equal(g.ok, false)
  assert.ok(String(g.error).includes('S 档配额超限'), 'L0 生成应被配额拦截')
  // ③ 配额量可观测：report 任务级 sTier 状态（含已用/门控，节点级放行时可 ok）
  const rep = await svc.report({ task_id: 't1' }, parent)
  assert.ok(rep.task.sTier && typeof rep.task.sTier.gate.ok === 'boolean' && typeof rep.task.sTier.gate.used.cost === 'number', '任务报表应含 sTier 门控与已用量')
})
test('service: 模板指标回环——成败回写/连续失败降级/重启用回滚/幂等', () => {
  const svc = makeService()
  svc.config.policyDegradeAfterFailures = 2
  const parent = { session: { id: 's', header: {} }, options: {} }
  const finger = buildFingerprint({ task_type: 'stats', domain: 't', complexity: 0.3, risk: 0.2 })
  // 沉淀模板（成功任务 → 模板 metrics 从零初始化）
  svc.store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features, quality: 0.9 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'stats' })
  svc.store.append('attempts', { id: 'a1', taskId: 't1', nodeId: 'T0.1', status: 'complete' })
  const pol = svc.settlePolicy({ task_id: 't1', parent })
  let p = svc.store.get('policies', pol.policyId)
  assert.ok(p.metrics && p.metrics.samples === 0, '新版本模板指标从零初始化')
  assert.equal(p.version, 1)
  // 失败回写（两次 → 连续失败 2 → degraded）
  const mkTask = (id, status) => { svc.store.append('tasks', { id, status, goal: 'g', profile: finger.features, fingerprint: finger.features, strategy_policy_id: pol.policyId }); return svc.store.get('tasks', id) }
  svc.policyMetricsOf(mkTask('t2', 'failed'))
  p = svc.store.get('policies', pol.policyId)
  assert.equal(p.metrics.failures, 1)
  assert.equal(p.metrics.samples, 1)
  svc.policyMetricsOf(mkTask('t3', 'failed'))
  p = svc.store.get('policies', pol.policyId)
  assert.equal(p.metrics.degradedStreak, 2)
  assert.equal(p.status, 'degraded', '连续失败 → 模板降级（匹配跳过）')
  assert.equal(svc.matchStrategy(finger).source, 'fresh_plan', 'degraded 模板不参与匹配')
  // 显式重启用 = 回滚恢复活性
  const re = svc.setPolicyEnabled(pol.policyId, true)
  assert.equal(re.status, 'active', '重启用恢复 active')
  assert.equal(svc.matchStrategy(finger).source, 'policy_reuse', '恢复后重新命中')
  // 幂等：重复回写不重复计数
  svc.policyMetricsOf(svc.store.get('tasks', 't3'))
  p = svc.store.get('policies', pol.policyId)
  assert.equal(p.metrics.failures, 2, '每任务仅计一次（metricsRecordedAt 幂等）')
})

test('service: 验收后的 accepted 节点——策略沉淀与路由样本按成功口径（回归：旧实现只认 complete）', () => {
  const svc = makeService()
  const parent = { session: { id: 's-accepted', header: {} }, options: {} }
  const finger = buildFingerprint({ task_type: 'stats', domain: 'test', complexity: 0.3, risk: 0.2, capability: ['statistics'] })
  svc.store.append('tasks', {
    id: 't-accepted', status: 'succeeded', goal: '统计任务', quality: 0.92,
    profile: finger.features, fingerprint: finger.features
  })
  svc.store.append('nodes', {
    id: 'T0.1', taskId: 't-accepted', parentId: 'T0', type: 'executor', status: 'accepted',
    taskType: 'stats', goal: '执行统计', capabilities: ['statistics'], finalModel: 'deepseek-v4-flash',
    quality: { overall: 0.92 }, quality_requirement: 0.9
  })
  svc.store.append('attempts', {
    id: 'att-accepted', taskId: 't-accepted', nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1',
    status: 'complete', fromCache: false, precheck: false, cost: 0.001, latencyMs: 12
  })
  svc.store.append('usage', {
    id: 'use-accepted', taskId: 't-accepted', nodeId: 'T0.1', role: 'B', kind: 'execute',
    model: 'deepseek-v4-flash', tier: 'L1', cost: 0.001, tokens: { input: 10, output: 5, cached: 0 }
  })
  const settled = svc.settlePolicy({ task_id: 't-accepted', parent })
  assert.ok(settled.policyId, '成功任务应能沉淀策略')
  const policy = svc.store.get('policies', settled.policyId)
  assert.equal(policy.confidence, 1, 'accepted 叶子按成功计，置信度应为 1（旧实现为 0）')
  assert.equal(policy.decomposition_pattern.length, 1, 'accepted 叶子应进入可复用模板（旧实现为空）')
  assert.equal(policy.node_policies.length, 1, 'accepted 节点策略不应丢失')
  const sample = svc.store.load('routing_samples').find((s) => s.taskId === 't-accepted' && s.nodeId === 'T0.1')
  assert.ok(sample, '应为节点记录路由学习样本')
  assert.equal(sample.success, 1, 'accepted 节点应记为成功样本（旧实现记 0）')
})
test('service: L0→评测用例联动——add/generate 自动登记 + 幂等', async () => {
  const dir = mkTmpDir('cortex-l0ev-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // add（带样例）→ 自动登记评测用例
  const added = await svc.l0Api('add', { name: '轴对齐', code: 'function run(i){ return {n: (i||[]).length} }', sampleInput: ['a', 'b'], sampleOutput: { n: 2 } })
  const cases = await svc.evalCasesApi('list')
  const ecs = cases.userCases.filter((c) => String(c.goal).startsWith('L0 能力校验: '))
  assert.equal(ecs.length, 1, 'add 应自动登记评测用例')
  assert.equal(ecs[0].expected.n, 2, '期望输出取自 L0 样例')
  assert.equal(ecs[0].origin, 'l0')
  // 幂等：同 name 重 add（同 id → 同 goal → 不重复登记；不同能力各自独立用例）
  const added2 = await svc.l0Api('add', { name: '轴对齐', code: 'function run(i){ return {n: 1} }', sampleInput: [] })
  const cases2 = await svc.evalCasesApi('list')
  assert.equal(cases2.userCases.filter((c) => String(c.goal).startsWith('L0 能力校验: ')).length, 1, '同一能力不重复登记')
  // generate（mock llm）→ 也登记（goal 前缀 + 样本）
  const llm = fakeLlm(['function run(input){ return {double: (Number(input)||0)*2} }'])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const gen = await svc.l0Api('generate', { goal: '数值翻倍', input: 21 })
  assert.ok(gen.ok)
  const cases3 = await svc.evalCasesApi('list')
  assert.equal(cases3.userCases.filter((c) => String(c.goal).startsWith('L0 能力校验: ')).length, 2, 'AI 生成能力也应登记')
})

test('service: 模板版本对比 + 任务预算/模板快照', async () => {
  const svc = makeService()
  const parent = { session: { id: 's', header: {} }, options: {} }
  const finger = buildFingerprint({ task_type: 'stats', domain: 't', complexity: 0.3, risk: 0.2 })
  svc.store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features, quality: 0.9 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'stats' })
  svc.store.append('attempts', { id: 'a1', taskId: 't1', nodeId: 'T0.1', status: 'complete' })
  const p1 = svc.settlePolicy({ task_id: 't1', parent })
  assert.equal(p1.prev, null, '首次沉淀无旧版')
  // 指标回写（成功样本）+ 再次沉淀 → prev 含旧版快照（版本对比=灰度决策依据）
  svc.policyMetricsOf({ id: 't2', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features, strategy_policy_id: p1.policyId, quality: 0.95 })
  const p2 = svc.settlePolicy({ task_id: 't1', parent })
  assert.ok(p2.prev && p2.prev.version === 1, '第二次沉淀应带旧版快照')
  assert.ok(p2.prev.metrics && p2.prev.metrics.successes === 1, '旧版快照含已积累指标')
  assert.equal(p2.version, 2, '版本演进')
  // 任务报表：预算四池 + 模板快照（复用者可见历史表现）
  const t3 = { id: 't3', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features, strategy_policy_id: p2.policyId, strategy_source: 'policy_reuse', strategy_similarity: 0.9, quality: 0.95, budget: { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0.001, exec: 0.01, quality: 0, emergency: 0 } } }
  svc.store.append('tasks', t3)
  svc.store.append('nodes', { id: 'T0.1', taskId: 't3', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'stats' })
  svc.store.append('attempts', { id: 'a3', taskId: 't3', nodeId: 'T0.1', status: 'complete' })
  const rep = await svc.report({ task_id: 't3' }, parent)
  assert.ok(rep.task.budget && rep.task.budget.pools.plan.alloc === 0.005 && rep.task.budget.pools.exec.used === 0.01, '任务级四池快照')
  assert.ok(rep.task.template && rep.task.template.policyId === p2.policyId && rep.task.template.version === 2, '模板复用快照（版本+指标）')
  assert.ok(rep.task.template.metrics, '快照含模板指标')
})

test('service: recordSCall 池记账——子 Agent 调用计入对应预算池', async () => {
  const svc = makeService()
  const b = { limit: 0.05, split: { plan: 0.1, exec: 0.7, quality: 0.1, emergency: 0.1 }, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0, quality: 0, emergency: 0 } }
  svc.store.append('tasks', { id: 't1', status: 'running', goal: 'g', budget: b, fingerprint: {} })
  const model = svc.model('deepseek-v4-pro')
  const chat = { usage: { input: 100, output: 50, cached: 0 } }
  svc.recordSCall('t1', 'T0', model, chat, 'plan-agent')
  svc.recordSCall('t1', null, model, chat, 'review-agent')
  svc.recordSCall('t1', 'T0.1', model, chat, 'l0-generate')
  const task = svc.store.get('tasks', 't1')
  assert.ok(task.budget.used.plan > 0, 'plan-agent → 规划池')
  assert.ok(task.budget.used.quality > 0, 'review-agent → 质量池')
  assert.ok(task.budget.used.exec > 0, 'l0-generate → 执行池')
  assert.equal(task.budget.used.emergency, 0)
})

test('service: 模板版本自动择优——指标驱动选择且劣质/降级版本出局', () => {
  const svc = makeService()
  const finger = buildFingerprint({ task_type: 'stats', domain: 't', complexity: 0.3, risk: 0.2 })
  const mk = (id, version, metrics, status) => { svc.store.append('policies', { id, version, fingerprint: finger.features, task_type: 'stats', domain: 't', recommended_depth: 1, decomposition_pattern: [], node_policies: [], quality_rules: {}, model_policy: {}, recovery_policy: {}, sample_size: 10, confidence: 0.9, status, enabled: true, metrics, tags: [] }) }
  mk('pol-v1', 1, { samples: 10, successes: 5, failures: 5, totalCost: 1, qualitySum: 8, avgQuality: 0.8, degradedStreak: 2, lastAt: 'x' }, 'active')
  mk('pol-v2', 2, { samples: 10, successes: 9, failures: 1, totalCost: 1, qualitySum: 9.5, avgQuality: 0.95, degradedStreak: 0, lastAt: 'x' }, 'active')
  mk('pol-v3', 3, { samples: 10, successes: 9, failures: 1, totalCost: 1, qualitySum: 9.5, avgQuality: 0.95, degradedStreak: 0, lastAt: 'x' }, 'degraded')
  const m = svc.matchStrategy(finger)
  assert.equal(m.source, 'policy_reuse')
  assert.equal(m.policy.id, 'pol-v2', '指标优胜 v2；v3 降级出局、v1 劣质')
  const m2 = { samples: 10, successes: 9, failures: 1, totalCost: 1, qualitySum: 9.5, avgQuality: 0.95, degradedStreak: 0, lastAt: 'x' }
  svc.store.append('policies', { id: 'pol-v2b', version: 4, fingerprint: finger.features, task_type: 'stats', domain: 't', recommended_depth: 1, decomposition_pattern: [], node_policies: [], quality_rules: {}, model_policy: {}, recovery_policy: {}, sample_size: 10, confidence: 0.9, status: 'active', enabled: true, metrics: m2, tags: [] })
  const m2r = svc.matchStrategy(finger)
  assert.equal(m2r.policy.version, 4, '同指标 → 版本新者（灰度自动前进）')
  // 指标缺失版本：以 confidence 计分回落（新样本未出不可误杀旧版本）
  const m3 = svc.matchStrategy(buildFingerprint({ task_type: 'report', domain: 't', complexity: 0.3, risk: 0.2 }))
  assert.equal(m3.source, 'fresh_plan', '不同指纹不命中')
})

test('service: Gate2 抽查自动化——规则表 + 自动触发接线 + 质量池支出', async () => {
  const dir = mkTmpDir('cortex-g2auto-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const task = { profile: { quality_requirement: 0.9 } }
  // 规则表（shouldAutoGate2 确定性）
  assert.equal(svc.shouldAutoGate2(task, { taskType: 'statistics', goal: '统计' }), true, 'M 敏感+目标0.9 → 自动')
  assert.equal(svc.shouldAutoGate2(task, { taskType: 'classification' }), false, 'L 常规不自动')
  assert.equal(svc.shouldAutoGate2(task, { taskType: 'classification', risk: 0.85 }), true, 'S 高风险自动')
  assert.equal(svc.shouldAutoGate2(task, { type: 'compute', goal: '统计' }), false, 'E 引擎跳过（Gate0 已校验）')
  assert.equal(svc.shouldAutoGate2({ profile: { quality_requirement: 0.8 } }, { taskType: 'statistics' }), false, '质量目标<0.85 不自动')
  svc.config.gate2Auto = 'all'
  assert.equal(svc.shouldAutoGate2(task, { taskType: 'classification' }), true, 'all 模式全触发')
  svc.config.gate2Auto = 'none'
  assert.equal(svc.shouldAutoGate2(task, { taskType: 'statistics' }), false, 'none 关闭')
  // 接线：自动触发（stub runGate2 计数证明条件成立——节点完成时被调用）
  svc.config.gate2Auto = 'sensitivity'
  svc.config.sensibleVotes = 1 // 单轮路径（多投票共识会给 Gate2 接线引入噪声）
  let gate2Calls = 0
  const orig = svc.runGate2.bind(svc)
  svc.runGate2 = async (v, n, p, b, kind) => { gate2Calls++; return orig(v, n, p, b, kind) }
  const execReply = '{"result":{"ok":true},"_selfcheck":{"completed":["done"],"missing":[],"confidence":0.95,"evidence":"e"}}'
  const llm = fakeLlm([execReply, JSON.stringify({ correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9 })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: '统计', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.05, capability: ['summarization'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '评估文本合规性', task_type: 'evaluation', capability: ['evaluation'], input: '文本内容' }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'] }, parent)
  assert.ok(gate2Calls >= 1, 'M 敏感节点完成应自动触发 Gate2（' + res.results[0]?.status + '）')
  const usages = svc.store.query('usage', (u) => u.nodeId === 'T0.1')
  assert.ok(usages.some((u) => u.kind === 'gate2-auto'), '自动评估记账 kind=gate2-auto')
  const taskRec = svc.store.get('tasks', started.taskId)
  assert.ok((taskRec.budget?.used?.quality ?? 0) > 0, '评估成本计入质量池')
})

test('service: 多投票冲突/待复核为终态——executeTree 不重复调度', async () => {
  const dir = mkTmpDir('cortex-conf-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '统计', profile: { task_type: 'statistics', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.05, capability: ['summarization'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '统计计数', task_type: 'statistics', capability: ['summarization'], input: 'a b c' }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'conflict', taskType: 'statistics', type: 'executor', goal: '统计计数' })
  const tree = await svc.executeTree(started.taskId, parent, {})
  assert.equal(tree.results.length, 0, 'conflict 终态 → 不再调度（无新执行）')
  assert.equal(svc.store.get('nodes', 'T0.1').status, 'conflict', '节点保持冲突态（交由 review/recover）')
  const attempts = svc.store.query('attempts', (a) => a.taskId === started.taskId)
  assert.equal(attempts.length, 0, '无新 attempt（此前每轮重复执行堆积）')
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'review', taskType: 'statistics', type: 'executor', goal: '统计计数' })
  const tree2 = await svc.executeTree(started.taskId, parent, {})
  assert.equal(tree2.results.length, 0, 'review 终态 → 不再调度')
})

test('service: Gate2 通过回写能力画像——profiles/measured 随运行更新', async () => {
  const dir = mkTmpDir('cortex-g2w-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const m = svc.model('deepseek-v4-flash')
  // 等效 executeOneNode Gate2 通过分支的 updateModelProfile 调用（q.overall=0.9）
  svc.updateModelProfile(m.id, 'evaluation', 0.9, null, 0, 0, 1)
  const after = svc.model('deepseek-v4-flash')
  const prev = after.profiles?.evaluation
  assert.ok(prev > 0 && prev <= 0.9, 'profiles[cap] 写入（EMA 自静态基准演进：' + prev + '）')
  assert.ok((after.measured ?? []).includes('evaluation'), 'measured 登记（矩阵有分值的前提）')
  assert.ok(fs.existsSync(path.join(dir, 'profile_overrides.json')), '持久化')
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(Math.round((svc2.model('deepseek-v4-flash').profiles?.evaluation ?? 0) * 10000) / 10000, Math.round(prev * 10000) / 10000, '跨重启恢复')
  // EMA 平滑：alpha=min(0.5,1/5)=0.2 → v2 = 0.8*v1 + 0.2*1.0
  svc.updateModelProfile(m.id, 'evaluation', 1.0, null, 0, 0, 1)
  const v2 = svc.model('deepseek-v4-flash').profiles.evaluation
  assert.equal(Math.round(v2 * 10000) / 10000, Math.round((0.8 * prev + 0.2) * 10000) / 10000, 'EMA 平滑（α=0.2）')
})
test('service: 多投票共识附加 Gate2 画像——敏感节点质量画像不再无源', async () => {
  const dir = mkTmpDir('cortex-mvg2-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const execReply = '{"result":{"ok":true},"_selfcheck":{"completed":["done"],"missing":[],"confidence":0.95,"evidence":"e"}}'
  const llm = fakeLlm([execReply])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  let g2Calls = 0
  const orig = svc.runGate2.bind(svc)
  svc.runGate2 = async () => { g2Calls++; return { correctness: 0.95, completeness: 0.95, instruction_following: 0.95, consistency: 0.95, groundedness: 0.95, format_validity: 0.95, safety: 0.95 } }
  const started = await svc.startTask({ goal: '评估', profile: { task_type: 'evaluation', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.05, capability: ['evaluation'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '评估合规评分', task_type: 'evaluation', capability: ['evaluation'], quality_target: 0.9, input: '文本' }] })
  const res = await svc.execute({ task_id: started.taskId, node_ids: ['T0.1'], multi_vote: 2 }, parent)
  assert.ok(['complete', 'review', 'conflict'].includes(res.results[0]?.status))
  assert.ok(g2Calls >= 1, '多投票共识也应自动 Gate2（' + g2Calls + ' 次）')
  // 多投票每条真实执行应有 usage 行（成本唯一账本：此前只写 attempts——任务列表/KPI 漏计）
  const mvUsage = svc.store.query('usage', (u) => u.taskId === started.taskId && u.kind === 'execute')
  assert.ok(mvUsage.length >= 1, '多投票执行应有 usage 行（' + mvUsage.length + '）')
  assert.ok(mvUsage.every((u) => u.nodeId === 'T0.1' && Number.isFinite(u.cost)), 'usage 行带节点与成本')
  const node = svc.store.get('nodes', 'T0.1')
  assert.ok(node.gate2 && Number.isFinite(node.gate2.overall), '节点 gate2 审计留痕')
  const flash = svc.model('deepseek-v4-flash')
  assert.ok((flash.measured ?? []).includes('evaluation'), 'measured 登记（质量画像有源）')
  assert.ok((flash.profiles?.evaluation ?? 0) > 0, '质量画像已写入（矩阵数据源）')
  void orig // 真实记账路径已由测试覆盖（stub 下不重复验证 usage 行）
})

test('service: decompose 能力净化——编造能力回退 general 且留痕', async () => {
  const dir = mkTmpDir('cortex-cap-san-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: '测试', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['text_understanding'] }, { goal: '子2', task_type: 'extraction', capability: ['structured_extraction'] }] })
  const leaf1 = svc.store.getNode(started.taskId, 'T0.1')
  const leaf2 = svc.store.getNode(started.taskId, 'T0.2')
  assert.equal(leaf1.capSanitized, true, '未知能力净化留痕')
  assert.deepEqual(leaf1.capabilities, ['general'], '回退 general 保证路由可执行')
  assert.ok(leaf1.rawCapabilities.includes('text_understanding'), '原始请求保留审计')
  assert.equal(leaf2.capSanitized, undefined, '已知能力不净化')
  assert.deepEqual(leaf2.capabilities, ['structured_extraction'])
})
test('service: finishPipeline 强模型终审环——recover 决策树+纠偏→复评审→终态定论/失败诊断', async () => {
  const dir = mkTmpDir('cortex-final-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? {} : undefined) })
  // 任务 + 一叶子（complete 但未 accepted——模拟 review 拒绝）
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, 'T0.1'), status: 'complete' })
  // 恢复走 recover 决策树（stub 记录调用与 fixAgentAuto 临时开启）
  let recoverCalls = 0
  let reviewCalls = 0
  let fixAutoSeen = null
  svc.recover = async (args) => {
    recoverCalls++
    fixAutoSeen = svc.config.fixAgentAuto
    return { taskId: args.task_id, nodeId: args.node_id, action: 'attempt_upgrade', succeeded: true }
  }
  svc.review = async (args) => {
    reviewCalls++
    const n = svc.store.getNode(args.task_id, 'T0.1')
    svc.store.update('nodes', { ...n, status: 'accepted', reviewed: true })
    return { recorded: 1, decisions: [{ node_id: 'T0.1', status: 'complete' }] }
  }
  const r = await svc.finishPipeline(started.taskId, null)
  assert.ok(r.upgraded.includes('T0.1'), '失败节点走恢复决策树')
  assert.ok(recoverCalls >= 1, 'recover 被调用')
  assert.ok(reviewCalls >= 1, '复评审（强模型仲裁）')
  assert.equal(fixAutoSeen, true, '强制编排下纠偏子 Agent 自动启用（fixAgentAuto 临时开启）')
  assert.equal(svc.config.fixAgentAuto, false, '结束后恢复原配置')
  const task1 = svc.store.get('tasks', started.taskId)
  assert.equal(task1.status, 'succeeded', '全部接受 → 成功终态')
  // 失败路径：恢复 escalate（无恢复动作）→ 终态 failed + 诊断
  const s2 = await svc.startTask({ goal: 'g2', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: '子2', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(s2.taskId, 'T0.1'), status: 'complete' })
  svc.recover = async () => ({ action: 'escalate', succeeded: false })
  svc.review = async () => ({ recorded: 0, decisions: [] })
  await svc.finishPipeline(s2.taskId, null)
  const task2 = svc.store.get('tasks', s2.taskId)
  assert.ok(task2.status === 'failed', 'escalate/无恢复→失败终态')
  assert.ok(String(task2.failureReason ?? '').includes('未通过'), '失败诊断留痕')
})
test('service: 领域维度画像——updateModelProfile 带 domain → EMA + 跨重启持久化 + 路由回退', async () => {
  const dir = mkTmpDir('cortex-domain-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const r1 = svc.updateModelProfile('deepseek-v4-flash', 'summarization', 0.9, 1, 0.001, 100, 4, 'legal')
  assert.equal(r1.domain, 'legal')
  assert.ok(r1.domainProfile > 0, '领域维度 EMA 返回')
  const m = svc.model('deepseek-v4-flash')
  assert.ok(Math.abs((m.domain_profiles?.legal?.summarization ?? 0) - r1.domainProfile) < 1e-9, '领域画像写入内存条目')
  // 二次 EMA 平滑（不同值合并——同 alpha 机制）
  svc.updateModelProfile('deepseek-v4-flash', 'summarization', 0.8, 1, 0.001, 100, 4, 'legal')
  const m1b = svc.model('deepseek-v4-flash')
  assert.ok(m1b.domain_profiles.legal.summarization !== r1.domainProfile, 'EMA 随样本平滑（值变化）')
  // 跨重启恢复（applyProfileOverrides deep merge 领域层）
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const m2 = svc2.model('deepseek-v4-flash')
  assert.ok(Math.abs(m2.domain_profiles.legal.summarization - m1b.domain_profiles.legal.summarization) < 1e-9, '跨重启恢复领域画像')
  // 路由回退：领域画像参与预测（env.domain）
  const { predictQuality } = await import('../lib/engine/router.js')
  const q = predictQuality(m2, { taskType: 'summarization', capabilities: [] }, { domain: 'legal' })
  assert.equal(q, m2.domain_profiles.legal.summarization, '路由质量预测命中领域维度')
  // 无领域 → 类型级（首测同锚点所以值相等——锚定一致；类型级差异场景由引擎单测覆盖）
  const q2 = predictQuality(m2, { taskType: 'summarization', capabilities: [] }, {})
  assert.ok(typeof q2 === 'number' && q2 === q, '无领域回退类型级（首测同锚点一致）')
})
test('service: runForcedPipeline 调用链——recursive 调度走 executeTree 而非 execute', async () => {
  const dir = mkTmpDir('cortex-forced-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? {} : undefined) })
  const trace = []
  svc.startTask = async (args, parent) => { trace.push(['startTask', args.goal]); return { taskId: 'task-f1' } }
  svc.decompose = (args) => { trace.push(['decompose', args.auto === true]) }
  svc.executeTree = async (taskId, parent, args) => { trace.push(['executeTree', taskId, Boolean(args.parent)]) }
  svc.execute = async () => { trace.push(['execute']) }
  svc.review = async (args) => { trace.push(['review', args.auto === true]) }
  svc.settlePolicy = (args) => { trace.push(['settlePolicy']); return { policyId: 'pol-f1' } }
  svc.report = (args) => { trace.push(['report']); return { task: { cost: { total: 0.01 }, quality: { final: 0.9 } } } }
  const r = await svc.runForcedPipeline('测试一下', null)
  assert.equal(r.taskId, 'task-f1')
  assert.deepEqual(trace.map((t) => t[0]), ['startTask', 'decompose', 'executeTree', 'review', 'settlePolicy', 'report'])
  assert.ok(!trace.some((t) => t[0] === 'execute'), 'recursive 执行不应走 service.execute（空节点报错根因）')
  assert.equal(r.status, 'unknown')
  assert.equal(r.policyId, 'pol-f1')
})
test('service: applyRecovery 升级重执行带 skipCache——恢复不读缓存（旧结果回放=假升级）', async () => {
  const dir = mkTmpDir('cortex-skipcache-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  const node = svc.store.getNode(started.taskId, 'T0.1')
  const attempt = { id: 'att-1', taskId: started.taskId, nodeId: 'T0.1', status: 'failed', model: 'deepseek-v4-flash', tier: 'L1', failureType: 'QUALITY_FAILURE', cost: 0.001 }
  let captured = null
  svc.executeOneNode = async (task, n, decision, ranked, args) => { captured = args; return { status: 'complete', cost: 0.001 } }
  svc.resolveRecoveryModel = () => svc.model('deepseek-v4-flash-vision-exp')
  const r = await svc.applyRecovery({ action: 'attempt_upgrade', failureType: 'QUALITY_FAILURE' }, node, attempt, svc.store.get('tasks', started.taskId), null)
  assert.equal(captured.skipCache, true, '升级重执行禁用缓存查找（真实请求）')
  assert.ok(r.succeeded, '真实执行成功')
})
test('service: review 半回执兜底——评审 Agent 未覆盖节点得 incomplete/escalate 决策', async () => {
  const dir = mkTmpDir('cortex-review-fallback-')
  // mock llm：review-agent 输出仅回执 T0.2（模拟解析丢失/回执不全，实机 mt5zxhj1 T0.3.2/T0.3.3 悬空）
  const llm = {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ decisions: [{ node_id: 'T0.2', status: 'incomplete', reason_code: 'missing_input', next_action: 'retry', confidence: 0.5 }] }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '自动过节点', task_type: 'general', capability: ['general'] },
    { goal: 'agent 回执节点', task_type: 'general', capability: ['general'] },
    { goal: '未回执节点', task_type: 'general', capability: ['general'] }
  ] })
  const tid = started.taskId
  // T0.1: complete+高质量+自检充分 → 阈值自动 accept；T0.2/T0.3: complete 但 q=0.4 → 评审列表
  svc.store.append('attempts', { id: 'att-ok', taskId: tid, nodeId: 'T0.1', status: 'complete', model: 'deepseek-v4-flash', tier: 'L1', selfCheck: { confidence: 0.95, missing: [] }, gate0: { ok: true, violations: [] } })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'complete', quality: 0.96 })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.2'), status: 'complete', quality: 0.4 })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.3'), status: 'complete', quality: 0.4 })
  const decisions = await svc.reviewAutoDecisions(tid, null)
  const of = (id) => decisions.find((d) => d.node_id === id)
  assert.equal(of('T0.1')?.source, 'auto', 'T0.1 阈值自动放行')
  assert.equal(of('T0.1')?.next_action, 'accept')
  assert.equal(of('T0.2')?.source, 'review-agent', 'T0.2 由评审子 Agent 回执')
  assert.equal(of('T0.3')?.source, 'fallback', '未回执节点走兜底决策')
  assert.equal(of('T0.3')?.status, 'incomplete')
  assert.equal(of('T0.3')?.next_action, 'escalate', '兜底动作 escalate（安全收敛交 A）')
})
test('service: 主模型需求理解——refineForcedGoal 成功/回退 + 流水线透传 refined goal', async () => {
  // ── ① refine 成功：mock llm 返回明确化目标 ──
  const dir = mkTmpDir('cortex-goal-refine-')
  const llmOk = {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ goal_refined: '排查回顾并验证其他命令是否存在异常', hints: ['需要命令日志证据', '风险在验证覆盖率'], risk: 0.7 }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llmOk : undefined) }), { stateDir: dir, modelsFile: null })
  const parent = { options: { model: 'deepseek-v4-pro' }, session: { id: 's-r', header: {} } }
  const r1 = await svc.refineForcedGoal('检查下其他命令', parent)
  assert.equal(r1.refined, '排查回顾并验证其他命令是否存在异常', '目标被主模型明确化')
  assert.equal(r1.model.id, 'deepseek-v4-pro', '使用会话当前模型')
  assert.equal(r1.risk, 0.7)
  assert.equal(r1.hints.length, 2)
  assert.equal(r1.source, 'session-model')
  assert.equal(svc.store.query('usage', (u) => u.kind === 'goal-refine').length, 1, 'goal-refine 用量记账')
  // ── ② 回退：llm 非法输出 → 原始目标、不记账 ──
  const llmBad = {
    stream: async function* () {
      yield { type: 'text-delta', text: '这不是 JSON' }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc2 = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llmBad : undefined) }), { stateDir: mkTmpDir('cortex-goal-fb-'), modelsFile: null })
  const r2 = await svc2.refineForcedGoal('保持原样', parent)
  assert.equal(r2.refined, '保持原样', '非法输出回退原始目标')
  assert.equal(r2.source, 'fallback')
  assert.equal(svc2.store.query('usage', (u) => u.kind === 'goal-refine').length, 0, '回退不记账')
  // ── ③ 流水线透传：任务 goal 落 refined、input=原始、goal-refine 记账挂任务级 ──
  const svc3 = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llmOk : undefined) }), { stateDir: mkTmpDir('cortex-goal-pipe-'), modelsFile: null })
  svc3.decompose = async () => {}
  svc3.executeTree = async () => {}
  svc3.review = async () => ({ decisions: [] })
  svc3.finishPipeline = async () => ({ rounds: 0, upgraded: [] })
  svc3.settlePolicy = () => ({ policyId: null })
  svc3.report = () => ({ cost: { total: 0 } })
  const r3 = await svc3.runForcedPipeline('检查下其他命令', parent)
  const task3 = svc3.store.get('tasks', r3.taskId)
  assert.equal(task3.goal, '排查回顾并验证其他命令是否存在异常', '任务 goal 用主模型明确化后的目标')
  assert.equal(task3.input, '检查下其他命令', 'input 保留原始文本')
  assert.deepEqual(task3.refineHints, ['需要命令日志证据', '风险在验证覆盖率'], '理解建议落任务可观测')
  const t0g = svc3.store.query('nodes', (n) => n.taskId === r3.taskId && n.id === 'T0')[0]?.goal
  assert.equal(t0g, '排查回顾并验证其他命令是否存在异常', 'T0 根节点目标同步')
  const gr = svc3.store.query('usage', (u) => u.kind === 'goal-refine')
  assert.equal(gr.length, 1, 'goal-refine 用量记账')
  assert.equal(gr[0].taskId, r3.taskId, '记账挂任务级（S 档明细/配额口径完整）')
  assert.equal(r3.refined.original, '检查下其他命令')
})
test('service: L1 执行器档会话模型不参与需求理解——升级 S 档最强', async () => {
  // 实机 mt60rfbr：新会话默认模型=Qwythos-9B（L1）→ 需求理解落到执行器档——监督者职责必须 L2+
  const dir = mkTmpDir('cortex-goal-l1-')
  const llmOk = {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ goal_refined: '明确目标', hints: [], risk: 0.5 }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llmOk : undefined) }), { stateDir: dir, modelsFile: null })
  const parentL1 = { options: { model: 'deepseek-v4-flash' }, session: { id: 's-l1', header: {} } } // flash=L1
  const r = await svc.refineForcedGoal('测试需求', parentL1)
  assert.notEqual(r.model.id, 'deepseek-v4-flash', 'L1 会话模型被排除（执行器档不承担监督者理解）')
  assert.ok(['deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'].includes(r.model.id), '升级到 S 档/次强最强模型')
  assert.notEqual(r.source, 'session-model')
})
test('service: review 口径与终审对齐——incomplete 决策节点不得触发 succeeded 早退', async () => {
  const dir = mkTmpDir('cortex-review-口径-')
  const llm = {
    stream: async function* () {
      // 评审子 Agent：全部判 incomplete → 有未通过决策的任务不得被置 succeeded
      yield { type: 'text-delta', text: JSON.stringify({ decisions: [
        { node_id: 'T0.1', status: 'incomplete', reason_code: 'no_input', next_action: 'retry', confidence: 0.4 },
        { node_id: 'T0.2', status: 'incomplete', reason_code: 'no_data', next_action: 'retry', confidence: 0.3 }
      ] }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '子1', task_type: 'general', capability: ['general'] },
    { goal: '子2', task_type: 'general', capability: ['general'] }
  ] })
  const tid = started.taskId
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'complete', quality: 0.4 })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.2'), status: 'complete', quality: 0.4 })
  const r = await svc.review({ task_id: tid, auto: true }, null)
  assert.equal(r.recorded, 2)
  const task = svc.store.get('tasks', tid)
  assert.notEqual(task.status, 'succeeded', 'incomplete 决策的任务不得早退 succeeded（与终审 accepted 口径一致）')
  // 反向：全部通过（complete accept）→ succeeded
  const llm2 = {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ decisions: [
        { node_id: 'T0.1', status: 'complete', next_action: 'accept', confidence: 0.95 },
        { node_id: 'T0.2', status: 'complete', next_action: 'accept', confidence: 0.95 }
      ] }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc2 = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm2 : undefined) }), { stateDir: mkTmpDir('cortex-review-ok-'), modelsFile: null })
  const st2 = await svc2.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc2.decompose({ task_id: st2.taskId, parent_id: 'T0', children: [
    { goal: '子1', task_type: 'general', capability: ['general'] },
    { goal: '子2', task_type: 'general', capability: ['general'] }
  ] })
  svc2.store.update('nodes', { ...svc2.store.getNode(st2.taskId, 'T0.1'), status: 'complete', quality: 0.4 })
  svc2.store.update('nodes', { ...svc2.store.getNode(st2.taskId, 'T0.2'), status: 'complete', quality: 0.4 })
  // 自动部分（accept 决策来自 review-agent 的 next_action=accept → status normalize 会为 complete）→ succeeded
  await svc2.review({ task_id: st2.taskId, auto: true }, null)
  assert.equal(svc2.store.get('tasks', st2.taskId).status, 'succeeded')
})
test('service: 评审列表排除 replaced + 会话真实模型解析', async () => {
  // ── replaced 不再进评审（其质量由子节点体现） ──
  const llm = {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify({ decisions: [{ node_id: 'T0.2', status: 'incomplete', next_action: 'retry', confidence: 0.4 }] }) }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: mkTmpDir('cortex-repl-'), modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [
    { goal: '子1', task_type: 'general', capability: ['general'] },
    { goal: '子2', task_type: 'general', capability: ['general'] }
  ] })
  const tid = started.taskId
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'replaced', quality: 0.2 })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.2'), status: 'complete', quality: 0.4 })
  const decisions = await svc.reviewAutoDecisions(tid, null)
  assert.ok(!decisions.some((d) => d.node_id === 'T0.1'), 'replaced 节点不进评审')
  assert.ok(decisions.some((d) => d.node_id === 'T0.2'), '活动节点正常评审')
  // ── 会话真实模型解析：request/header 最后一条（真实结构 header.config.model）优先于 options.model 快照 ──
  const llmRefine = {
    stream: async function* (req) {
      const system = req.system ?? ''
      const text = req.messages?.[0]?.content?.[0]?.text ?? ''
      const out = /primary-model supervisor/i.test(system)
        ? JSON.stringify({ goal_refined: '明确目标', hints: ['h1'], risk: 0.5 })
        : JSON.stringify({ decisions: [] })
      yield { type: 'text-delta', text: out }
      yield { type: 'finish', reason: 'completed' }
    }
  }
  const svc2 = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llmRefine : undefined) }), { stateDir: mkTmpDir('cortex-hdr-'), modelsFile: null })
  // options.model=9B（创建快照）但会话已实际使用 deepseek-v4-pro/flash-vision（真实结构 header.config.model）
  const parentHeader = {
    options: { model: 'empero-ai/Qwythos-9B-GGUF' },
    session: { id: 's-h', events: [
      { type: 'request/header', time: 1787400000000, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-pro' } } } },
      { type: 'request/header', time: 1787400001000, data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-v4-flash-vision-exp' } } } }
    ] }
  }
  const r = await svc2.refineForcedGoal('测试', parentHeader)
  assert.equal(r.model.id, 'deepseek-v4-flash-vision-exp', '会话最后实际使用的模型（真实聊天选择）优先')
  // header 只有 9B（config.model 实体同 default）→ L1 仍升级 S 档最强（监督者职责不落执行器档）
  const parentL1 = {
    options: { model: 'empero-ai/Qwythos-9B-GGUF' },
    session: { id: 's-h2', events: [
      { type: 'request/header', time: 1787400002000, data: { header: { config: { provider: 'unsloth', model: 'empero-ai/Qwythos-9B-GGUF' } } } }
    ] }
  }
  const r2 = await svc2.refineForcedGoal('测试', parentL1)
  assert.notEqual(r2.model.id, 'empero-ai/Qwythos-9B-GGUF', 'header L1 模型仍升级 S 档')
  assert.ok(['deepseek-v4-flash-vision-exp', 'deepseek-v4-pro'].includes(r2.model.id))
})
test('service: 蒸馏数据集（§4.13 学习链⑤）——L3 高质量输出入列/门控/限容', async () => {
  const dir = mkTmpDir('cortex-distill-')
  // 小容量门控：maxRows=3（配置可覆盖）
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null, distillMaxRows: 3 })
  assert.equal(svc.config.distillMinQuality, 0.9, '默认质量阈值 0.9')
  // 非 L3：跳过
  const null1 = svc.distillRecord({ tier: 'L1', model: 'm1', quality: 1, output: 'x' })
  assert.equal(null1, null, 'L1 不入蒸馏')
  // L3 但质量不足：跳过
  const null2 = svc.distillRecord({ tier: 'L3', model: 'm2', quality: 0.8, output: 'x' })
  assert.equal(null2, null, '低于阈值不入列')
  // L3 质量达标：入列
  const w1 = svc.distillRecord({ tier: 'L3', model: 'm3', quality: 0.95, taskType: 'summarization', goal: 'g', output: { k: 1 } })
  assert.equal(w1.written, true)
  const stats = svc.distillOf()
  assert.equal(stats.rows, 1)
  assert.deepEqual(stats.models, ['m3'], '模型统计')
  // 限容：3 行封顶（保留最近）
  svc.distillRecord({ tier: 'L3', model: 'm3', quality: 0.97, output: 'b' })
  svc.distillRecord({ tier: 'L3', model: 'm3', quality: 0.98, output: 'c' })
  svc.distillRecord({ tier: 'L3', model: 'm3', quality: 0.99, output: 'd' })
  const stats2 = svc.distillOf()
  assert.equal(stats2.rows, 3, '超过 maxRows 保留最近 N 行')
  const last = JSON.parse(fs.readFileSync(path.join(dir, 'distill.jsonl'), 'utf8').split('\n').filter(Boolean).at(-1))
  assert.equal(last.output, 'd', '最新行保留')
  assert.equal(last.quality, 0.99)
  // 重复幂等性：记录 id 唯一
  svc.distillRecord({ tier: 'L3', model: 'm3', quality: 0.99, output: 'e' })
  const ids = fs.readFileSync(path.join(dir, 'distill.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id)
  assert.equal(new Set(ids).size, ids.length, '行 id 唯一')
})










test('service: KPI 快照——snapshotKpi 落库 + 超 200 裁剪', () => {
  const dir = mkTmpDir('cortex-snapkpi-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const id = (svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })).taskId = 'task-snap-1'
  const rec = svc.snapshotKpi()
  assert.ok(rec, '快照返回记录')
  assert.equal(rec.kind, 'global-kpi')
  assert.ok(rec.tasks && typeof rec.tasks.total === 'number', '快照含全局 KPI 结构')
  // 超过容量 → 裁剪到 200
  for (let i = 0; i < 210; i++) svc.store.append('kpi', { kind: 'global-kpi', seq: i })
  svc.snapshotKpi()
  const rows = svc.store.query('kpi', () => true)
  assert.ok(rows.length <= 200, `裁剪到 200（实际 ${rows.length}）`)
})

test('service: routeExplain 评分明细（覆盖）——候选按效用排序', () => {
  const dir = mkTmpDir('cortex-routeexp-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const env = { mode: 'balanced', mqcThreshold: 0.1, risk: 0.5 }
  const r = svc.routeExplain(svc.models, [{ nodeId: 'n', taskType: 'general', capabilities: ['general'], risk: 0.5, expected_output_tokens: 1000 }], env)
  const rows = r.rankedByNode?.n ?? []
  assert.ok(rows.length >= 2, '候选矩阵有排序（≥2 模型）')
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i - 1].score >= rows[i].score, '按分数降序')
})

test('service: l0Api show 单条展示（覆盖）', async () => {
  const dir = mkTmpDir('cortex-l0show-')
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? {
    stream: async function* () { yield { type: 'text-delta', text: 'function run(input){ return 1 }' }; yield { type: 'finish', reason: 'completed' } }
  } : undefined) }), { stateDir: dir, modelsFile: null })
  // 注入一条（不跑生成：直接调用 add with code）
  const add = await svc.l0Api('add', { name: 'counter', description: 't', keywords: ['count'], code: 'function run(input){ return 42 }', sampleInput: '{}', sampleOutput: 42, output_schema: { type: 'number' } })
  assert.ok(add?.capability?.id, 'add 成功')
  const shown = await svc.l0Api('show', { id: add.capability.id })
  assert.equal(shown?.capability?.name, 'counter', 'show 返回单条')
})

test('service: finishPipeline 恢复环只计真实执行——succeeded:null/escalate 不计 upgraded', async () => {
  const dir = mkTmpDir('cortex-pipeacted-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子', task_type: 'general', capability: ['general'] }] })
  const tid = started.taskId
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'failed', failureType: 'QUALITY_FAILURE' })
  // recover 返回指令型（escalate, succeeded:null）——不得计 acted/upgraded
  svc.recover = async () => ({ action: 'escalate', failureType: 'QUALITY_FAILURE', succeeded: null })
  svc.executeTree = async () => {}
  svc.review = async () => ({ decisions: [] })
  const r = await svc.finishPipeline(tid, null)
  assert.deepEqual(r.upgraded, [], 'escalate（succeeded:null）不计 upgraded')
  const task = svc.store.get('tasks', tid)
  assert.equal(task.status, 'failed', '无真实动作 → 终态 failed（诊断不含伪动作）')
})


// ─────── 审计落地（service 侧：路由样本/权重/预算再平衡/校准链） ───────

test('service: 路由样本记录 + 权重应用/回滚/模式隔离', async () => {
  const svc = makeService()
  const finger = buildFingerprint({ task_type: 'stats', domain: 't', complexity: 0.3, risk: 0.2 })
  svc.store.append('tasks', { id: 't1', status: 'succeeded', goal: 'g', profile: finger.features, fingerprint: finger.features, budget: { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0.002, quality: 0, emergency: 0 } } })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'stats', capabilities: [], quality: 0.9 })
  svc.store.append('attempts', { id: 'a1', taskId: 't1', nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'complete', fromCache: false, precheck: false })
  const n = svc.recordRoutingSamples(svc.store.get('tasks', 't1'), svc.store.taskNodes('t1'), svc.store.query('attempts', (a) => a.taskId === 't1'))
  assert.equal(n, 1, '样本落库')
  const row = svc.store.load('routing_samples')[0]
  assert.equal(row.modelId, 'deepseek-v4-flash')
  assert.equal(row.success, 1)
  assert.ok(row.estimatedQuality > 0, '预估质量随路由特征记录')
  assert.ok(row.cost >= 0)
  // 缓存命中的节点不产生样本（无真实调用）
  svc.store.append('nodes', { id: 'T0.2', taskId: 't1', parentId: 'T0', type: 'executor', status: 'complete', taskType: 'stats' })
  svc.store.append('attempts', { id: 'a2', taskId: 't1', nodeId: 'T0.2', model: 'deepseek-v4-flash', status: 'complete', fromCache: true })
  const n2 = svc.recordRoutingSamples(svc.store.get('tasks', 't1'), svc.store.taskNodes('t1').filter((n) => n.id === 'T0.2'), svc.store.query('attempts', (a) => a.taskId === 't1'))
  assert.equal(n2, 0, '仅真实执行节点产出（缓存节点被剔除）')
  assert.equal(svc.store.load('routing_samples').length, 1, '同 taskId+nodeId 不重复采样')
  // 权重应用/回滚：首次无 prev；再次应用 prev=上一版；rollback 恢复
  assert.throws(() => svc.setRoutingWeights('balanced', { q: 'x' }), /非法/, '非法权重拒绝')
  const app1 = svc.setRoutingWeights('balanced', { q: 0.6, s: 0.4, r: 0.1, c: 0.3, l: 0.2, f: 0.05 }, 'test')
  assert.equal(app1.prev, null, '首次应用无 prev')
  assert.equal(svc._routingWeightsFor('balanced').q, 0.6, '生效权重可读')
  assert.equal(svc._routingWeightsFor('costFirst'), null, '模式隔离')
  const app2 = svc.setRoutingWeights('balanced', { q: 0.5, s: 0.4, r: 0.1, c: 0.3, l: 0.2, f: 0.05 }, 'test')
  assert.equal(app2.prev.weights.q, 0.6, 'prev=上一版')
  const rb = svc.rollbackRoutingWeights()
  assert.equal(rb.weights.q, 0.6, '回滚到上一版')
})

test('service: 预算再平衡接线——终态回收/共享池 grant/支出转移/STOP 禁转', () => {
  const svc = makeService()
  const b = { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0.034, quality: 0, emergency: 0 } }
  svc.store.append('tasks', { id: 't1', status: 'succeeded', budget: b })
  const rec = svc.reclaimBudget(svc.store.get('tasks', 't1'))
  assert.ok(rec > 0, '终态回收>0（exec 剩余 0.001 → 回收 0.0005）')
  assert.ok(Math.abs(svc.sharedPoolBalance() - rec) < 1e-9, '共享池=账本派生')
  assert.equal(svc.reclaimBudget(svc.store.get('tasks', 't1')), 0, '幂等（已回收不再扣）')
  // grant：新任务启动注资 exec 容量 + 账本留痕
  const b2 = { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0, quality: 0, emergency: 0 } }
  const g = svc.grantSharedBudget('t2', b2)
  assert.ok(g > 0 && g <= rec, '注资不超过余额')
  assert.equal(b2.limit, Math.round((0.05 + g) * 1e6) / 1e6, 'limit 同步上调')
  assert.equal(svc.sharedPoolBalance(), Math.round((rec - g) * 1e6) / 1e6, 'grant 扣减余额')
  // _budgetSpend：exec 满 → 从 plan 转移（账本 transfer）
  const b3 = { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0.035, quality: 0, emergency: 0 } }
  svc.store.append('tasks', { id: 't3', status: 'running', budget: b3 })
  assert.ok(svc._budgetSpend('t3', b3, 'exec', 0.002), 'exec 满 → plan 转移后支出成功')
  const ledger = svc.store.query('budget_transfers', (r) => r.taskId === 't3')
  assert.equal(ledger.length, 1)
  assert.equal(ledger[0].kind, 'transfer')
  // 硬约束：degraded（STOP-3 口）禁转移
  const b4 = { limit: 0.05, split: {}, pools: { plan: 0.005, exec: 0.035, quality: 0.005, emergency: 0.005 }, used: { plan: 0, exec: 0.035, quality: 0, emergency: 0 } }
  svc.store.append('tasks', { id: 't4', status: 'running', degraded: true, budget: b4 })
  assert.equal(svc._budgetSpend('t4', b4, 'exec', 0.002), false, 'degraded 期禁转移')
  assert.equal(svc.store.query('budget_transfers', (r) => r.taskId === 't4').length, 0)
})

test('service: 校准链——review 矛盾样本记录/去重/calibrationSamplesOf 注入列表', async () => {
  const svc = makeService()
  const parent = { session: { id: 's', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '拆分', profile: { task_type: 'struct_output', domain: 't', complexity: 0.3, risk: 0.2, quality_requirement: 0.9, budget_limit: 0.1, capability: ['structured_extraction'] } }, parent)
  const taskId = started.taskId
  svc.store.append('nodes', { id: 'T0.1', taskId, parentId: 'T0', type: 'executor', status: 'complete', taskType: 'struct_output', capabilities: ['structured_extraction'], goal: '历史合同审查', selfCheck: {} })
  // 自检置信充分（overall≥0.8）但评审拒绝 → 乐观偏差样本
  svc.store.append('attempts', { id: 'a1', taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', status: 'complete', selfCheck: { completed: 1, missing: 0, confidence: 0.85, evidence: 'e' } })
  const r1 = await svc.review({ task_id: taskId, decisions: [{ node_id: 'T0.1', status: 'incomplete', next_action: 'retry', reason_code: 'miss' }] }, parent)
  assert.equal(r1.recorded, 1)
  const cal = svc.store.load('evaluator_calibration')
  assert.equal(cal.length, 1, '样本落库')
  assert.equal(cal[0].kind, 'review-vs-selfcheck')
  assert.equal(cal[0].evalVerdict.met, true)
  assert.equal(cal[0].taskType, 'struct_output')
  // 去重：同 任务×节点×类型 不重复追加
  await svc.review({ task_id: taskId, decisions: [{ node_id: 'T0.1', status: 'ambiguous', next_action: 'escalate' }] }, parent)
  assert.equal(svc.store.load('evaluator_calibration').length, 1)
  // 注入列表（同 taskType 优先）
  const { calibrationSamplesOf } = await import('../lib/engine/calibration.js')
  const got = calibrationSamplesOf(svc.store, { taskType: 'struct_output', limit: 5 })
  assert.ok(got.length === 1 && got[0].taskType === 'struct_output')
})

test('service: 重启后结算差分以持久化基线恢复——不重记整段会话累计（防双计）', () => {
  const dir = mkTmpDir('cortex-settle-restart-')
  let tu = { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0 }
  const agents = { list: () => [{ session: { id: 'sess-r' }, options: { model: 'deepseek-v4-flash-vision-exp' } }] }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const make = () => {
    const s = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
    s.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'agents' ? agents : n === 'sessionProjections' ? proj : undefined) }
    return s
  }
  // 首轮：内存链为空 → 基线即会话累计
  const svc = make()
  assert.equal(svc.settleSessionUsage(), 1)
  const first = svc.store.query('usage', (u) => u.kind === 'conversation').at(-1)
  assert.equal(first.tokens.input, 150)
  assert.equal(first.cumulative.input, 150, '行应带绝对累计快照（差分锚点）')
  // 模拟重启：新实例（内存差分链为空）→ 沿用持久化 cumulative 基线
  tu = { uncachedInputTokens: 170, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 } // 累计 input=230
  const svc2 = make()
  assert.equal(svc2.settleSessionUsage(), 1, '重启后仍应记账')
  const second = svc2.store.query('usage', (u) => u.kind === 'conversation').at(-1)
  assert.equal(second.tokens.input, 80, '重启后增量 = 新累计 230 − 旧累计 150，而非整段 230（此前双计）')
  assert.equal(second.tokens.output, 10)
  assert.equal(second.cumulative.input, 230)
  const total = svc2.store.query('usage', (u) => u.kind === 'conversation').reduce((s, u) => s + u.tokens.input, 0)
  assert.equal(total, 230, 'Σ diff = 当前累计（无双计）')
})

test('service: 旧行无 cumulative——退化基线=历史 diff 求和（少计不双计，链条自愈）', () => {
  const dir = mkTmpDir('cortex-settle-legacy-')
  // 手工写入一条"修复前"旧行（无 cumulative 字段）
  const legacy = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  legacy.store.append('usage', { id: 'u0', role: 'A', kind: 'conversation', sessionId: 'sess-legacy', tokens: { input: 150, output: 10, cached: 50 }, cost: 0.002, model: 'deepseek-v4-flash-vision-exp', tier: 'L1', estimated: false, at: new Date().toISOString(), label: 'conversation usage' })
  let tu = { uncachedInputTokens: 170, outputTokens: 20, cacheReadTokens: 60, cacheWriteTokens: 0 }
  const agents = { list: () => [{ session: { id: 'sess-legacy' }, options: { model: 'deepseek-v4-flash-vision-exp' } }] }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'agents' ? agents : n === 'sessionProjections' ? proj : undefined) }
  assert.equal(svc.settleSessionUsage(), 1)
  const rows = svc.store.query('usage', (u) => u.kind === 'conversation')
  assert.equal(rows.length, 2)
  assert.equal(rows[1].tokens.input, 80, '旧行退化基线=历史 diff 求和 150 → 增量 80 而非 230（保守少计）')
})

test('service: A 调用入预算池——start 记入 plan 池（kind→pool 映射；此前不入池）', async () => {
  const dir = mkTmpDir('cortex-apool-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's-pool1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'x', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  const task = svc.store.get('tasks', started.taskId)
  assert.ok(task.budget.used.plan > 0, 'A start 成本应入计划池（0.05 预算下 start 单次可达，此前不入池：' + task.budget.used.plan + '）')
  assert.ok(task.budget.used.plan <= task.budget.pools.plan + 0.01, '未超出过转移后值（溢出经再平衡转移，不抛错）')
})

test('service: 90% 锁兜底 guard——锁定态 exec 大额不 spend 不转移；阈值下小额豁免', () => {
  const dir = mkTmpDir('cortex-lockguard-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // usageRatio=0.9 → highCostLocked；exec 池余量 0.05（无 guard 时会走 transfer 链成功）
  const b = createBudget(1, { exec: 0.95, plan: 0.01, quality: 0.02, emergency: 0.02 })
  b.used.exec = 0.9
  assert.equal(svc._budgetSpend('t-lock', b, 'exec', 0.001), false, '锁内 exec 大额拦截')
  assert.equal(svc.store.query('budget_transfers', (r) => r.taskId === 't-lock').length, 0, '锁定态不转移（留盈余池）')
  // 小额（< highCostLockMinAmount 0.0005）→ 免审支出（Gate2 L1 量级）
  assert.equal(svc._budgetSpend('t-lock', b, 'exec', 0.0001), true, '阈值下小额豁免')
  assert.equal(b.used.exec, 0.9 + 0.0001)
  // 非 exec 池不受锁（A 监督/评估不阻断）
  assert.equal(svc._budgetSpend('t-lock', b, 'quality', 0.001), true, 'quality 池不受锁')
})

test('service: A 入池失败不阻断——预算极小且无可转移时 start 照常完成', async () => {
  const dir = mkTmpDir('cortex-apool2-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's-pool2', header: {} }, options: {} }
  // budget_limit 极小：plan 池不足且各池几乎无盈余 → start 入池失败仅告警，任务创建不中断
  const started = await svc.startTask({ goal: 'x', profile: { task_type: 'general', budget_limit: 0.001 } }, parent)
  const task = svc.store.get('tasks', started.taskId)
  assert.equal(task.status, 'running', '任务照常创建（入池失败不阻断）')
})

test('service: Gate2/review 7 维写入分维画像——dims_profile 累积 + 全0跳过 + 零模型安全', () => {
  const svc = makeService()
  const m = svc.model('deepseek-v4-flash')
  svc.dimsWriteback(m.id, 'evaluation', ['evaluation'], { correctness: 0.92, completeness: 0.88, instruction_following: 0.9, consistency: 0.9, groundedness: 0.91, format_validity: 0.95, safety: 0.93 })
  const after = svc.model('deepseek-v4-flash')
  assert.equal(after.dims_profile?.evaluation?.evaluation?.correctness?.n, 1, 'dims_profile 写入（n=1）')
  // 全 0 dims 视为缺失 → 不污染（n 不变）
  svc.dimsWriteback(m.id, 'evaluation', ['evaluation'], { correctness: 0, completeness: 0, instruction_following: 0, consistency: 0, groundedness: 0, format_validity: 0, safety: 0 })
  assert.equal(svc.model('deepseek-v4-flash').dims_profile.evaluation.evaluation.correctness.n, 1, '全 0 跳过')
  // null 模型安全跳过
  assert.equal(svc.dimsWriteback(null, 'evaluation', ['evaluation'], { correctness: 0.9 }).updated, false)
})

test('service: 动态能力自注册——阈值（n≥3 且均值≥0.6）达标才注册，跨任务类型隔离，目录同步' , () => {
  const svc = makeService()
  const m = svc.model('deepseek-v4-flash')
  const dims = { correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9 }
  // 2 次（n=2）未达标
  svc.dimsWriteback(m.id, 'coding', ['pdf_extract'], dims)
  svc.dimsWriteback(m.id, 'coding', ['pdf_extract'], dims)
  assert.deepEqual(svc.dynamicCapabilitiesOf(m.id), {}, 'n<3 不注册（防噪）')
  // 第 3 次达标
  svc.dimsWriteback(m.id, 'coding', ['pdf_extract'], dims)
  const dyn = svc.dynamicCapabilitiesOf(m.id)
  assert.deepEqual(dyn, { coding: ['pdf_extract'] }, 'n≥3 且均值达标 → (taskType,cap) 注册')
  // 目录同步（decompose 净化保留前提）+ 幂等
  assert.ok(svc.capabilityCatalog().includes('pdf_extract'), '达标能力同步进自定义目录')
  svc.dimsWriteback(m.id, 'coding', ['pdf_extract'], dims)
  assert.equal(svc.loadCustomCapabilities().filter((c) => c.name === 'pdf_extract').length, 1, '目录同步幂等')
  // 均值不达标不注册；跨任务类型隔离（finance 画像不影响 coding 清单）
  const weak = { correctness: 0.2, completeness: 0.2, instruction_following: 0.2, consistency: 0.2, groundedness: 0.2, format_validity: 0.2, safety: 0.2 }
  svc.dimsWriteback(m.id, 'finance', ['weak_cap'], weak)
  svc.dimsWriteback(m.id, 'finance', ['weak_cap'], weak)
  svc.dimsWriteback(m.id, 'finance', ['weak_cap'], weak)
  assert.equal(svc.dynamicCapabilitiesOf(m.id).finance, undefined, '均值低不注册')
  assert.deepEqual(svc.dynamicCapabilitiesOf(m.id).coding, ['pdf_extract'], '跨任务类型隔离（原清单不变）')
})

test('service: review dims 回写——complete+有效 dims 写分维画像；缺 dims 照常工作', async () => {
  const dir = mkTmpDir('cortex-revdims-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's-rvd', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '评价', profile: { task_type: 'evaluation', budget_limit: 0.05, capability: ['evaluation'] } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '评价', task_type: 'evaluation', capability: ['evaluation'], input: 'x' }] })
  // 节点 complete + finalModel（模拟执行过）
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'complete', finalModel: 'deepseek-v4-flash', taskType: 'evaluation', capabilities: ['evaluation'] })
  const m = svc.model('deepseek-v4-flash')
  const before = svc.model('deepseek-v4-flash').dims_profile?.evaluation?.evaluation?.correctness?.n ?? 0
  // 带 dims 的决策 → 回写
  await svc.review({ task_id: started.taskId, decisions: [{ node_id: 'T0.1', status: 'complete', next_action: 'accept', confidence: 0.9, dims: { correctness: 0.85, completeness: 0.8, instruction_following: 0.85, consistency: 0.85, groundedness: 0.8, format_validity: 0.9, safety: 0.9 } }] }, parent)
  assert.equal(svc.model('deepseek-v4-flash').dims_profile?.evaluation?.evaluation?.correctness?.n, before + 1, 'review dims 回写（' + (before + 1) + '）')
  // 缺 dims 的决策 → 照常工作（不抛错，另外一节点接受）
  svc.store.update('nodes', { id: 'T0.2', taskId: started.taskId, status: 'complete', finalModel: 'deepseek-v4-flash' })
  await svc.review({ task_id: started.taskId, decisions: [{ node_id: 'T0.2', status: 'complete', next_action: 'accept', confidence: 0.9 }] }, parent)
  assert.equal(svc.store.get('nodes', 'T0.2').status, 'accepted', '缺 dims 照常接受')
})

test('service: resetState——删文件+清内存+重装静态注册表+立即 DSH 动态发现（无需重启）', async () => {
  const dir = mkTmpDir('cortex-resetstate-')
  const llm = {
    listProviders: () => [{ id: 'deepseek-official' }, { id: 'unsloth' }],
    listModels: (provider) => provider === 'unsloth'
      ? [{ id: 'Qwen3.5-9B-GGUF', name: 'Qwen3.5 9B GGUF' }, { id: 'fresh-local-model', name: 'Fresh' }]
      : [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }]
  }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'llm' ? llm : undefined) }
  const parent = { session: { id: 's-rs', header: {} }, options: {} }
  await svc.startTask({ goal: 'old', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  assert.ok(svc.store.query('tasks', () => true).length >= 1, '有任务记录')
  // 全量重置
  const r = await svc.resetState()
  assert.ok(r.removed.includes('tasks.jsonl'), '状态文件已删')
  assert.equal(svc.store.query('tasks', () => true).length, 0, '内存 store 为空（不再显示旧任务）')
  assert.ok(r.discovered >= 1, 'reset 后立即动态发现（' + r.discovered + '）')
  // 新发现模型入列（静态注册表之外的 unsloth 模型）
  const found = svc.models.find((m) => m.id === 'fresh-local-model')
  assert.ok(found, '重置后从 DSH 重新发现模型（fresh-local-model 入列）')
  // 后续 append 不回流旧实体
  await svc.startTask({ goal: 'new', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  assert.equal(svc.store.query('tasks', (t) => t.goal === 'old').length, 0, '旧任务不回流')
})

test('service: refreshModelsIfStale——超 intervalMs 才重发现（防抖），未超时不重复拉', async () => {
  const dir = mkTmpDir('cortex-stale-')
  let listCalls = 0
  const llm = {
    listProviders: () => [{ id: 'p' }],
    listModels: () => { listCalls += 1; return [{ id: `m${listCalls}`, name: 'm' }] }
  }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'llm' ? llm : undefined) }
  // 初始发现（装载时语义）
  await svc.discoverModels()
  const first = listCalls
  assert.ok(first >= 1)
  // 未超 24h → false（不重复拉）
  svc._discoveredAt = new Date().toISOString()
  assert.equal(svc.refreshModelsIfStale(24 * 3600 * 1000), false, '未超时跳过')
  assert.equal(listCalls, first, '未超时不拉取')
  // 拖旧 25h → true（拉取一次）
  svc._discoveredAt = new Date(Date.now() - 25 * 3600 * 1000).toISOString()
  assert.equal(svc.refreshModelsIfStale(24 * 3600 * 1000), true, '过期触发刷新')
  await new Promise((r) => setTimeout(r, 30)) // 等待 fire-and-forget 拉取完成
  assert.ok(listCalls > first, '过期后重新发现')
})
// 断链修复 + 口径修正 + 占位落地

test('service: 漂移自动复评断链修复——await 消费真实用例列表并真实调用 LLM', async () => {
  const dir = mkTmpDir('cortex-drift-see-')
  const llm = fakeLlm(['{"result":"ok","summary":"答案"}', '{"correctness":0.9,"completeness":0.9,"instruction_following":0.9,"consistency":0.9,"groundedness":0.9,"format_validity":0.9,"safety":0.9}'])
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? llm : undefined) }), { stateDir: dir, modelsFile: null, driftAutoReeval: false })
  // 排队：直接挂 autoReeval（漂移检测公式在 updateModelProfile 单测覆盖，此处验复评消费）
  const m = svc.model('deepseek-v4-flash')
  m.autoReeval = { taskType: 'summarization', delta: -0.12, at: new Date().toISOString() }
  svc.evalCasesApi = async () => ({ ok: true, cases: [{ id: 'c1', task_type: 'summarization', goal: 'G1', input: 'I1', expected: 'E1' }], userCases: [], defaultCases: [] })
  const r = await svc._runDriftReeval(m)
  assert.ok(r && typeof r.ok === 'boolean', '返回复评结果（此前恒 null——async 未 await 队列被清空）')
  // 关键断链断言：用例列表被真实消费 → 发起 2 次 LLM 调用（此前 0 次、队列被静默清空）
  assert.equal(llm.calls.length, 2, '被评+评判各一次真实调用')
  assert.match(JSON.stringify(llm.calls[0] ?? {}), /G1/, '提示词使用真实用例 goal')
  assert.equal('autoReeval' in svc.model('deepseek-v4-flash'), false, '出队')
  const ov = svc.loadProfileOverrides()
  assert.equal(ov['deepseek-v4-flash']?.autoReeval, undefined, '队列持久化已删除')
  assert.ok(ov['deepseek-v4-flash']?.autoReevalAt, '冷却起点保留（24h 防重排）')
})

test('service: 漂移复评失败计数——第 1 次计 1 持久化，第 2 次放弃出队', async () => {
  const dir = mkTmpDir('cortex-drift-fail-')
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? {
    stream: async function* () { throw new Error('provider-boom') }
  } : undefined) }), { stateDir: dir, modelsFile: null, driftAutoReeval: false })
  const m = svc.model('deepseek-v4-flash')
  m.autoReeval = { taskType: 'summarization', delta: -0.12, at: new Date().toISOString() }
  svc.evalCasesApi = async () => ({ ok: true, cases: [{ id: 'c1', task_type: 'summarization', goal: 'G', input: 'I', expected: 'E' }], userCases: [], defaultCases: [] })
  // 中途异常路径（回写抛错）触发失败计数——LLM 网络错误在 chat 层已化为 ok:false 结果（走完成路径）
  svc.updateModelProfile = () => { throw new Error('write-boom') }
  // 第 1 次：失败计数 1 随队持久化（重启后继续计）
  const r1 = await svc._runDriftReeval(m)
  assert.equal(r1, null)
  const ov1 = svc.loadProfileOverrides()
  assert.equal(ov1['deepseek-v4-flash']?.autoReeval?.failures, 1, '第 1 次失败计数持久化')
  assert.equal(svc.model('deepseek-v4-flash').autoReeval.failures, 1, '内存同计')
  // 第 2 次：达到阈值 2 → 放弃（出队 + 持久化删除——防每 5 分钟 settle 空耗真实调用）
  const r2 = await svc._runDriftReeval(svc.model('deepseek-v4-flash'))
  assert.equal(r2, null)
  assert.equal(svc.model('deepseek-v4-flash').autoReeval, undefined, '放弃出队')
  assert.equal(svc.loadProfileOverrides()['deepseek-v4-flash']?.autoReeval, undefined, '持久化同步删除')
})

test('service: 动态发现模型——去重回写独立发现文件 + 精选 models.yaml 不被污染 + 画像回写落地（A2/F0）', async () => {
  const dir = mkTmpDir('cortex-dynreg-')
  const yml = path.join(dir, 'models.yaml')
  fs.copyFileSync(path.resolve('config/models.yaml'), yml)
  const llm = { listProviders: () => [{ id: 'unsloth' }], listModels: () => [{ id: 'dyn-reg-9B' }] }
  const ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: yml })
  await svc.discoverModels()
  // F0：新发现条目写入**独立**发现文件（stateDir/discovered_models.yaml，自带 models: 根）+ 即刻并入静态注册表；
  // 精选 modelsFile 保持只读（修复：此前每次启动追加污染被跟踪的源文件）
  const discFile = svc.discoveredModelsFile()
  const disc = yaml.load(fs.readFileSync(discFile, 'utf8')) || {}
  assert.ok((disc.models ?? []).some((e) => e.id === 'dyn-reg-9B'), '已写入独立发现文件')
  assert.equal((disc.models ?? []).filter((e) => e.id === 'dyn-reg-9B').length, 1, '无重复')
  assert.ok(!fs.readFileSync(yml, 'utf8').includes('dyn-reg-9B'), '精选 models.yaml 不被运行期写入')
  assert.ok(svc._baseModels.some((m) => m.id === 'dyn-reg-9B'), '重装 base 后立即静态参与')
  // A2：画像回写落地（此前 _baseModels-only → static-not-found 静默丢失）
  const up = svc.updateModelProfile('dyn-reg-9B', 'summarization', 0.8, 1, 0.001, 100, 1, null)
  assert.ok(up.updated === true, '动态模型评测回写落地（' + JSON.stringify(up) + '）')
  const ov = svc.loadProfileOverrides()
  assert.equal(typeof ov['dyn-reg-9B']?.profiles?.summarization, 'number', '回写持久化')
  // 二次发现幂等（条目已静态 → 不再发现/不重复追加）
  const d2 = await svc.discoverModels()
  assert.equal(d2.length, 0, '已静态注册的条目不再重复发现')
  assert.equal(fs.readFileSync(discFile, 'utf8').split('dyn-reg-9B').length - 1, 1, '发现文件仅出现一次')
})

test('service: 动态模型重启恢复——画像+启停经发现后重放（A2）', async () => {
  const dir = mkTmpDir('cortex-dynrestore-')
  const yml = path.join(dir, 'models.yaml')
  fs.copyFileSync(path.resolve('config/models.yaml'), yml)
  const llm = { listProviders: () => [{ id: 'unsloth' }], listModels: () => [{ id: 'dyn-rst-9B' }] }
  const ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const svc1 = new CortexService(ctx, { stateDir: dir, modelsFile: yml })
  await svc1.discoverModels()
  svc1.updateModelProfile('dyn-rst-9B', 'general', 0.77, 1, 0.001, 120, 1, null)
  const dis = svc1.setModelEnabled('dyn-rst-9B', false)
  assert.equal(dis.status, 'disabled', '动态模型可被禁用（此前 model not found）')
  // 重启（新实例、同 stateDir/yml/llm）：构造时 _discovered 为空 → 发现后重放
  const svc2 = new CortexService(ctx, { stateDir: dir, modelsFile: yml, settleIntervalMs: 0 })
  await svc2.discoverModels()
  const m2 = svc2.model('dyn-rst-9B')
  assert.ok(m2, '重启后模型仍在（已静态化）')
  assert.equal(m2.status, 'disabled', '启停状态重启恢复')
  // EMA（α=0.2，基准 0.65）：0.65×0.8 + 0.77×0.2 = 0.674
  assert.ok(Math.abs((m2.profiles?.general ?? 0) - 0.674) < 1e-3, '画像重启恢复（发现后重放，EMA 口径 ' + m2.profiles?.general + '）')
})

test('service: applyRecovery RETRY_PROMPT 透传 fixPrompt + upgrade（A3）', async () => {
  const dir = mkTmpDir('cortex-fixpt-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', complexity: 0.5, risk: 0.3, quality_requirement: 0.85, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  const node = svc.store.getNode(started.taskId, 'T0.1')
  const attempt = { id: 'att-fp', taskId: started.taskId, nodeId: 'T0.1', status: 'failed', model: 'deepseek-v4-flash', tier: 'L1', cost: 0.001 }
  let captured = null
  svc.executeOneNode = async (task, n, decision, ranked, args, budget, parent, maxParallel, mode, degraded, replay) => {
    captured = replay
    return { status: 'complete', cost: 0.001 }
  }
  svc.resolveRecoveryModel = () => svc.model('deepseek-v4-flash-vision-exp')
  const r = await svc.applyRecovery({ action: 'retry_prompt', fixPrompt: '请输出 JSON 字符串格式', failureType: 'QUALITY_FAILURE' }, node, attempt, svc.store.get('tasks', started.taskId), null)
  assert.equal(captured.promptInject, '请输出 JSON 字符串格式', 'fixPrompt 透传执行器（此前被丢弃）')
  assert.equal(captured.upgrade, true, '恢复重跑 attempt 标升级')
  assert.equal(r.succeeded, true)
  assert.equal(r.nodePatch.fixApplied, true, '纠偏成功留痕')
})

test('service: recover HUMAN 决策后失败 attempts 标 critical（A4）', async () => {
  const dir = mkTmpDir('cortex-crit-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', failureType: 'QUALITY_FAILURE', taskType: 'general', type: 'executor', goal: '子1' })
  for (let i = 0; i < 3; i++) {
    svc.store.append('attempts', { id: 'att-c' + i, taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', failureType: 'QUALITY_FAILURE', cost: 0.001, critical: false, multi: false, repeat: false, voteIndex: 0 })
  }
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, null)
  assert.equal(r.action, 'human', 'attemptCount≥3 → HUMAN 决策')
  const atts = svc.store.query('attempts', (a) => a.taskId === started.taskId)
  assert.ok(atts.length === 3 && atts.every((a) => a.critical === true), '无自动恢复手段的失败全部标 critical（' + JSON.stringify(atts.map((a) => a.critical)) + '）')
})

test('service: recover 成功重执行后保留新 resultValue/quality（旧 node 快照不得覆盖）', async () => {
  const dir = mkTmpDir('cortex-recover-out-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: '恢复产出保留', profile: { task_type: 'general', risk: 0.1, quality_requirement: 0.8, budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  const baseNode = svc.store.getNode(started.taskId, 'T0.1')
  svc.store.update('nodes', { ...baseNode, status: 'failed', resultValue: { result: 'old-bad' }, quality: { overall: 0.2 }, failureType: 'TRANSIENT', failureReason: 'timeout', risk: 0.1, depth: 1 })
  svc.store.append('attempts', { id: 'att-transient', taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'error', reason: 'timeout', failureType: 'TRANSIENT', cost: 0.001 })
  svc.resolveRecoveryModel = () => svc.model('deepseek-v4-flash')
  svc.executeOneNode = async (task, n) => {
    // 真实 executeOneNode 会写回节点（新产出/质量/attemptId）——stub 必须模拟这一点，才能验证 recover 的最终落库不丢数据
    svc.store.update('nodes', { ...n, status: 'complete', finalModel: 'deepseek-v4-flash', resultValue: { result: 'fixed-good' }, quality: { overall: 0.96, hardFails: [], pass: true }, qualityScore: { overall: 0.96, hardFails: [], pass: true }, attemptId: 'att-new', failureType: null, failureReason: null })
    return { status: 'complete', cost: 0.002, usage: { input: 10, output: 5, cached: 0 }, selfCheck: { confidence: 0.96, completed: ['x'], missing: [] }, value: { result: 'fixed-good' }, latencyMs: 10, fromCache: false, diagnostic: null }
  }
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, null)
  assert.equal(r.succeeded, true, '瞬时失败应被自动重试并成功（action=' + r.action + '）')
  const node = svc.store.getNode(started.taskId, 'T0.1')
  assert.equal(node.status, 'complete')
  assert.deepEqual(node.resultValue, { result: 'fixed-good' }, '重执行写回的新产出必须保留')
  assert.equal(node.quality?.overall, 0.96, '重执行写回的质量分必须保留')
  assert.equal(node.attemptId, 'att-new', '新 attempt 引用必须保留')
})

test('service: continuable 纠偏真实记账——attempt/usage/预算/节点产出 + 续轮用量只计增量', async () => {
  // mock 一个 0.3 子代理环境：startActivation 建持久会话；sendMessage 在会话里追加下一轮 assistant 输出
  const events = [{
    type: 'assistant/message',
    data: {
      content: [{ type: 'text', text: JSON.stringify({ result: 'corrected-1', _selfcheck: { completed: ['x'], missing: [], confidence: 0.9, evidence: 'ok' } }) }],
      usage: { inputTokens: 12, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 0 }
    }
  }]
  const session = { id: 'child-1', header: {}, get seq() { return events.length }, snapshotEvents: () => events }
  const childAgent = { id: 'child-1', status: 'idle', session }
  let disposed = 0
  const subagents = {
    async startActivation(spec) {
      return { childId: 'child-1', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { disposed += 1 } }
    },
    async sendMessage() {
      events.push({
        type: 'assistant/message',
        data: {
          content: [{ type: 'text', text: JSON.stringify({ result: 'corrected-2', _selfcheck: { completed: ['x'], missing: [], confidence: 0.9, evidence: 'ok' } }) }],
          usage: { inputTokens: 20, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 }
        }
      })
      return 'inbox-1'
    }
  }
  const services = {
    subagents,
    sessions: { get: (id) => (id === 'child-1' ? session : null) },
    agents: { get: (id) => (id === 'child-1' ? childAgent : null) }
  }
  const ctx = makeContext({ get: (name) => services[name] })
  const svc = new CortexService(ctx, { stateDir: mkTmpDir('cortex-contcorr-'), modelsFile: null })
  svc.config.continuableCorrection = true
  const parent = { id: 'p1', session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'soft correction', profile: { task_type: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.05 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  const node = {
    ...svc.store.getNode(started.taskId, 'T0.1'),
    execution_mode: 'agent',
    output_schema: { type: 'object', additionalProperties: false, properties: { result: { type: 'string' } }, required: ['result'] }
  }
  svc.store.update('nodes', node)
  const model = svc.model('deepseek-v4-flash')
  const attempt = { id: 'att-cc', taskId: started.taskId, nodeId: 'T0.1', model: model.id, tier: model.tier, status: 'failed', failureType: 'QUALITY_FAILURE' }
  const decision = { action: 'retry_prompt', fixPrompt: 'fix it', failureType: 'QUALITY_FAILURE', softCorrection: true, softIndex: 1, targetModel: model.id }
  const task = svc.store.get('tasks', started.taskId)

  const first = await svc.runContinuableCorrection(decision, node, attempt, task, parent, null)
  assert.equal(first.succeeded, true, JSON.stringify(first))
  assert.equal(first.usedContinuable, true)
  const atts1 = svc.store.query('attempts', (a) => a.taskId === started.taskId && a.nodeId === 'T0.1')
  assert.equal(atts1.length, 1, 'continuable 纠偏必须写一条真实 attempt（此前 0）')
  assert.equal(atts1[0].kind, 'continuable-correction')
  assert.equal(atts1[0].usage.input, 14, 'input = 未缓存 12 + cacheRead 2')
  assert.equal(atts1[0].usage.cached, 2)
  assert.ok(atts1[0].cost > 0, '成本进入账本（不再只出现在返回值里）')
  const usage1 = svc.store.query('usage', (u) => u.taskId === started.taskId && u.kind === 'continuable-correction')
  assert.equal(usage1.length, 1, 'usage 唯一成本账本写入 1 行')
  assert.equal(first.nodePatch.resultValue.result, 'corrected-1', '纠偏产出写进节点补丁')
  assert.equal(first.nodePatch.attemptId, atts1[0].id, 'attempt 引用写进节点补丁')

  // 第二轮：同一 continuable 会话续跑。会话事件是累积的，但只应计新增 token（不重复计第一轮）
  const node2 = { ...svc.store.getNode(started.taskId, 'T0.1'), ...first.nodePatch }
  const second = await svc.runContinuableCorrection(decision, node2, attempt, task, parent, 'child-1')
  assert.equal(second.succeeded, true, JSON.stringify(second))
  const atts2 = svc.store.query('attempts', (a) => a.taskId === started.taskId && a.nodeId === 'T0.1')
  assert.equal(atts2.length, 2)
  assert.equal(atts2[1].usage.input, 20, '第二轮只计新增输入 token（基线扣减）')
  assert.equal(atts2[1].usage.cached, 0, '第二轮无缓存命中')
  assert.equal(second.nodePatch.resultValue.result, 'corrected-2')
  // 释放：桥已登记 activation（本用例不触发 done 路径，手动释放并确认精确释放）
  const { releaseContinuable } = await import('../lib/engine/subagent-bridge.js')
  assert.equal(await releaseContinuable(subagents, { parent, childIds: ['child-1'] }), true)
  assert.equal(disposed, 1)
})

test('service: 强制编排中途失败——任务终态化 failed + T0 留痕 + 错误含任务 id（A6）', async () => {
  const dir = mkTmpDir('cortex-forced-fail-')
  const svc = new CortexService(makeContext({ get: (n) => (n === 'llm' ? {} : undefined) }), { stateDir: dir, modelsFile: null })
  svc.refineForcedGoal = async () => { throw new Error('refine-boom') }
  await assert.rejects(() => svc.runForcedPipeline('再检查一次日志', null), /任务 task-.*强制编排中途失败/, '错误消息带任务 id 可审计')
  const tasks = svc.store.query('tasks', () => true)
  assert.equal(tasks.length, 1, '任务存在')
  assert.equal(tasks[0].status, 'failed', '任务终态化（此前恒 running 等 4h 僵尸巡检）')
  assert.match(String(tasks[0].failureReason ?? ''), /refine-boom/, 'failureReason 含根因')
  const t0 = svc.store.getNode(tasks[0].id, 'T0')
  assert.equal(t0.status, 'failed', 'T0 根节点留痕可定位失败点')
  // 幂等：重试不重复终态化（已 failed 不再改写）——新建任务照常
  await assert.rejects(() => svc.runForcedPipeline('再检查一次日志', null))
  const tasks2 = svc.store.query('tasks', () => true)
  assert.equal(tasks2.length, 2, '新任务另行创建')
})

test('service: review 缺失节点——已落决策保留 + 任务 failed 而非僵尸运行（E3）', async () => {
  const dir = mkTmpDir('cortex-rev-ghost-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'complete', taskType: 'general', type: 'executor', goal: '子1' })
  svc.store.append('attempts', { id: 'att-gh', taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'complete', selfCheck: { completed: ['x'], missing: [], confidence: 0.9 } })
  // 决策 1 个合法 + 1 个幽灵节点
  const r = await svc.review({ task_id: started.taskId, decisions: [
    { node_id: 'T0.1', status: 'complete' },
    { node_id: 'ghost-node', status: 'complete' }
  ] }, null)
  const decs = svc.store.query('decisions', () => true)
  assert.equal(decs.length, 1, '合法决策已落库（幽灵项不抛裸错、不使全部回滚）')
  const task = svc.store.get('tasks', started.taskId)
  assert.equal(task.status, 'failed', '任务终态化 failed（此前抛错且恒 running）')
  assert.match(String(task.failureReason ?? ''), /ghost-node/, 'failureReason 含缺失节点')
  assert.ok(r, 'review 正常返回')
})

test('service: 图片任务路由闭环——图像输入未声明能力时路由 need 并入 image_analysis（D1）', async () => {
  const dir = mkTmpDir('cortex-imgroute-')
  // 有 image_analysis 的模型：vision-exp（静态声明）；无：deepseek-v4-flash
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
  const node = { id: 'n-img', taskType: 'summarization', capabilities: ['summarization'], input: 'data:image/png;base64,iVBOR', type: 'executor', taskId: 't1', risk: 0.4, expected_output_tokens: 500, goal: '看图总结' }
  const task = { id: 't1', profile: { expected_output_tokens: 500 } }
  // 动态路由：文本模型被过滤 → 选中模型必须声明 image_analysis
  const r = svc.routeNodeOne(node, {}, {}, task)
  const chosen = svc.model(r.decision.chosen)
  assert.ok(chosen.capabilities.includes('image_analysis'), '选中模型含 image_analysis（' + r.decision.chosen + '）')
  assert.notEqual(r.decision.chosen, 'deepseek-v4-flash', '纯文本模型不得路由')
  // 显式 force_models 不受影响（用户指定优先——过滤前 return）
  const forced = svc.routeNodeOne(node, {}, { force_models: ['deepseek-v4-flash'] }, task)
  assert.equal(forced.decision.mode, 'forced', 'force_models 仍是确定通路')
  assert.equal(forced.decision.chosen, 'deepseek-v4-flash', '显式指定照常发请求（守卫/恢复兜底）')
})

test('service: 模型价格——设置/持久化/回放（用户覆盖 > 默认）', () => {
  const dir = mkTmpDir('cortex-price-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const id = 'deepseek-v4-flash'
  const base = svc.model(id).price
  const r = svc.setModelPrice(id, { inputPer1k: 0.01, outputPer1k: 0.02, cachedPer1k: 0.001 })
  assert.equal(r.priceSource, 'user', '用户设置价应标记 source=user')
  assert.equal(r.price.inputPer1k, 0.01)
  assert.equal(svc.model(id).price.inputPer1k, 0.01, '生效价=用户设置价')
  assert.equal(svc.model(id).priceSource, 'user')
  // 跨重启回放（同一 stateDir 新建服务）——覆盖持久化在 stateDir/price_overrides.json
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(svc2.model(id).price.inputPer1k, 0.01, '重启后价格覆盖生效')
  assert.equal(svc2.model(id).priceSource, 'user')
  // 清除 → 恢复默认价
  const clr = svc2.setModelPrice(id, null, true)
  assert.equal(clr.priceSource, 'default', '清除后来源=default')
  assert.equal(clr.price.inputPer1k, base.inputPer1k, '清除后恢复默认价')
})

test('service: 模型价格——优先级 provider > user > default', () => {
  const dir = mkTmpDir('cortex-price-pre-')
  const mf = path.join(dir, 'models.yaml')
  fs.writeFileSync(mf, [
    'models:',
    '  - id: prov-model',
    '    provider: deepseek-official',
    '    tier: L3',
    '    status: active',
    '    capabilities: [general]',
    '    price: { inputPer1k: 0.001, outputPer1k: 0.002, cachedPer1k: 0.0001 }',
    '    price_source: provider',
    '    latencyP95Ms: 1000',
    '    successRate: 0.9',
    '    failureRate: 0.1',
    '    defaultQuality: 0.8',
    '    maxOutputTokens: 2048',
    '    profiles: { general: 0.8 }',
    ''
  ].join('\n'))
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: mf })
  // 无用户覆盖：provider 权威价生效
  let m = svc.model('prov-model')
  assert.equal(m.priceSource, 'provider', 'price_source:provider 的模型来源=provider')
  assert.equal(m.price.inputPer1k, 0.001, 'provider 权威价生效')
  // 设置用户价：provider 仍优先（provides 权威价 > 用户设置）
  svc.setModelPrice('prov-model', { inputPer1k: 0.01, outputPer1k: 0.02 })
  m = svc.model('prov-model')
  assert.equal(m.priceSource, 'provider', 'provider 权威价 > 用户设置价')
  assert.equal(m.price.inputPer1k, 0.001, 'provider 权威价不被用户覆盖')
  // 无 price_source 的普通模型：用户覆盖 > 默认
  svc.setModelPrice('deepseek-v4-flash', { inputPer1k: 0.05, outputPer1k: 0.06 })
  m = svc.model('deepseek-v4-flash')
  assert.equal(m.priceSource, 'user')
  assert.equal(m.price.inputPer1k, 0.05)
  // 清除普通模型的用户覆盖：恢复默认
  svc.setModelPrice('deepseek-v4-flash', null, true)
  m = svc.model('deepseek-v4-flash')
  assert.equal(m.priceSource, 'default')
})

test('service: 模型价格——resetModelPrices / 非法价 / 未注册拒绝 / 评测重置不影响价格', () => {
  const svc = makeService()
  const id = 'deepseek-v4-flash'
  svc.setModelPrice(id, { inputPer1k: 0.01, outputPer1k: 0.02 })
  const rs = svc.resetModelPrices()
  assert.equal(rs.priceOverridesCleared, true)
  assert.equal(svc.model(id).priceSource, 'default', 'resetModelPrices 后恢复默认')
  // 非法价拒绝
  assert.throws(() => svc.setModelPrice(id, { inputPer1k: -1, outputPer1k: 0.02 }), /non-negative/, '负数拒绝')
  assert.throws(() => svc.setModelPrice(id, { inputPer1k: 0.01 }), /outputPer1k is required/, '缺 output 拒绝')
  assert.throws(() => svc.setModelPrice(id, { inputPer1k: NaN, outputPer1k: 0.02 }), /non-negative/, 'NaN 拒绝')
  // 未注册模型拒绝
  assert.throws(() => svc.setModelPrice('no-such-model', { inputPer1k: 0.01, outputPer1k: 0.02 }), /model not found/, '未注册模型拒绝')
  // 评测回写重置（resetModelProfiles）不清价格覆盖——两者独立
  svc.setModelPrice(id, { inputPer1k: 0.07, outputPer1k: 0.08 })
  svc.resetModelProfiles()
  assert.equal(svc.model(id).priceSource, 'user', 'resetModelProfiles 不清价格覆盖')
  assert.equal(svc.model(id).price.inputPer1k, 0.07)
})

test('service: deficiencyClass 分流——QUALITY/PROMPT=SOFT，能力/瞬时/拆分=HARD，完成被拒=SOFT', () => {
  const svc = makeService()
  assert.equal(svc.deficiencyClass({ failureType: 'QUALITY_FAILURE' }, {}), 'SOFT', '质量不达标=软缺陷')
  assert.equal(svc.deficiencyClass({ failureType: 'PROMPT_FAILURE' }, {}), 'SOFT', '指令可修正=软缺陷')
  assert.equal(svc.deficiencyClass({ failureType: 'MODEL_FAILURE' }, {}), 'HARD', '能力不足=硬失败')
  assert.equal(svc.deficiencyClass({ failureType: 'TRANSIENT' }, {}), 'HARD', '瞬时异常=硬失败')
  assert.equal(svc.deficiencyClass({ failureType: 'TASK_DECOMPOSITION_FAILURE' }, {}), 'HARD', '拆分=硬失败')
  assert.equal(svc.deficiencyClass({ failureType: 'CONTEXT_FAILURE' }, {}), 'HARD', '上下文=硬失败')
  // 完成但被门控拒且无显式分类 → 保守软缺陷
  assert.equal(svc.deficiencyClass({ status: 'failed' }, { stopReason: 'completed' }), 'SOFT')
  assert.equal(svc.deficiencyClass({}, {}), 'NONE', '无失败不受影响')
})

test('service: selectBetterModel——≥当前 tier、active、能力覆盖，更优者优先', () => {
  const svc = makeService()
  const better = svc.selectBetterModel({ capabilities: ['general'] }, 'deepseek-v4-flash')
  assert.ok(better, '应选出更优模型')
  assert.ok(['deepseek-v4-pro', 'deepseek-v4-flash-vision-exp'].includes(better.id), '在同级或更高 tier 选优（' + better.id + '）')
  // 当前已是 L3 顶档 → 无更优同级但仍有其它 active 模型（同级高分）
  // 当前已是 L3 顶档且无其它 L3 同级 → 返回 null（软纠偏回退同模型；更优切换交由硬恢复升级/换模型兜底）
  const top = svc.selectBetterModel({ capabilities: ['general'] }, 'deepseek-v4-pro')
  assert.equal(top, null, '顶档无更优候选 → null')
})

test('service: 软缺陷 3 次委派循环——先同模型、再更优模型、第 3 次封顶；硬失败不占额度', async () => {
  const dir = mkTmpDir('cortex-softloop-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  // 软缺陷失败节点（QUALITY_FAILURE）
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', failureType: 'QUALITY_FAILURE', taskType: 'general', type: 'executor', goal: '子1', capabilities: ['general'] })
  svc.store.append('attempts', { id: 'att-s', taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', failureType: 'QUALITY_FAILURE' })
  const seen = []
  svc.fixSuggestion = async () => ({ action: 'retry_prompt', detail: 'fix x', agent: 'prov', source: 'test' })
  svc.applyRecovery = async (decision, n, attempt, task, p) => { seen.push({ action: decision.action, targetModel: decision.targetModel ?? null, softIndex: decision.softIndex ?? null }); return { succeeded: false, status: 'failed', cost: 0, nodePatch: { status: 'failed' } } }
  // 第 1 次软纠偏：同模型（targetModel 缺省）
  let r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(seen[0].action, 'retry_prompt', '软纠偏走 retry_prompt')
  assert.equal(seen[0].targetModel, null, '第 1 次纠偏用同模型（不换）')
  assert.equal(svc.store.getNode(started.taskId, 'T0.1').softDelegations, 1)
  // 第 2 次软纠偏：切换更优模型
  await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.ok(seen[1].targetModel, '第 2 次纠偏换更优模型（' + seen[1].targetModel + '）')
  assert.equal(svc.store.getNode(started.taskId, 'T0.1').softDelegations, 2)
  // 第 3 次：达封顶 → escalate（不再自动重跑）
  r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.action, 'escalate', '软纠偏达上限 → 升级 A')
})

test('service: 硬失败（瞬时/能力）走类型恢复，不消耗软纠偏额度', async () => {
  const dir = mkTmpDir('cortex-hardsplit-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', failureType: 'TRANSIENT', taskType: 'general', type: 'executor', goal: '子1', capabilities: ['general'], depth: 1 })
  svc.store.append('attempts', { id: 'att-h', taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', failureType: 'TRANSIENT', stopReason: 'timeout' })
  const seen = []
  svc.applyRecovery = async (decision, n, attempt, task, p) => { seen.push({ action: decision.action }); return { succeeded: false, status: 'failed', cost: 0, nodePatch: { status: 'failed' } } }
  const r = await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.action, 'retry', '瞬时错误走既有 retry（类型恢复）')
  assert.ok(seen[0].action === 'retry', '硬失败不进入软纠偏（decision 来自 decideRecovery）')
  assert.equal(svc.store.getNode(started.taskId, 'T0.1').softDelegations, undefined, '硬失败不消耗软纠偏额度')

})

test('service: 定时同步重载静态注册表——refreshModelsIfStale 吸收 config/models.yaml 新增模型且保留持久化覆盖', () => {
  const dir = mkTmpDir('cortex-reload-')
  const mf = path.join(dir, 'models.yaml')
  fs.writeFileSync(mf, [
    'models:',
    '  - id: base-model',
    '    provider: deepseek-official',
    '    tier: L1',
    '    status: active',
    '    capabilities: [general]',
    '    price: { inputPer1k: 0.0002, outputPer1k: 0.0006, cachedPer1k: 0.00005 }',
    '    latencyP95Ms: 2000',
    '    successRate: 0.9',
    '    failureRate: 0.1',
    '    defaultQuality: 0.7',
    '    maxOutputTokens: 2048',
    '    profiles: { general: 0.7 }',
    ''
  ].join('\n'))
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: mf })
  assert.ok(svc.model('base-model'), '装载基础模型')
  assert.equal(svc.model('added-model'), null, '初始不含新增模型')
  // 模拟运行中静态配置变更：追加一个模型到 config/models.yaml
  fs.appendFileSync(mf, '\n  - id: added-model\n    provider: unsloth\n    tier: L1\n    status: active\n    capabilities: [general]\n    price: { inputPer1k: 0.000002, outputPer1k: 0.000006, cachedPer1k: 0.0000004 }\n    latencyP95Ms: 30000\n    successRate: 0.95\n    failureRate: 0.05\n    defaultQuality: 0.65\n    maxOutputTokens: 2048\n    profiles: { general: 0.65 }\n')
  // 价格覆盖（持久化）先设好，验证重载后仍回放生效
  svc.setModelPrice('base-model', { inputPer1k: 0.01, outputPer1k: 0.02 })
  // 定时同步：距上次发现已过期 → 触发重载静态注册表（此前只刷动态发现、不读静态文件）
  svc._discoveredAt = '2000-01-01T00:00:00.000Z'
  const triggered = svc.refreshModelsIfStale(0)
  assert.ok(triggered, '过期即触发同步')
  const added = svc.model('added-model')
  assert.ok(added, '定时同步吸收新增静态模型')
  assert.equal(added.tier, 'L1')
  assert.equal(added.provider, 'unsloth')
  assert.ok(svc.model('base-model'), '同步不丢原有模型')
  assert.equal(svc.model('base-model').price.inputPer1k, 0.01, '价格覆盖在定时重载后仍生效')
})

test('service: 同步模型不覆盖既有画像/能力矩阵——重新发现保留已积累画像/执行反馈/能力矩阵', async () => {
  const dir = mkTmpDir('cortex-preserve-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // 用非注册合成 id：默认已装载 config/models.yaml，Qwen3.5-9B-GGUF 已被静态注册——
  // 若沿用该 id，discoverModels 会因 "已在静态注册表" 跳过，模型落在 base 条目而非 _discovered，画像保留逻辑测不到
  const llm = {
    listProviders: () => ['unsloth'],
    listModels: async () => [{ id: 'fresh-preserved-model', name: 'Fresh Preserved' }]
  }
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  // 预置已积累画像/执行反馈/能力矩阵的动态模型
  const heur = heuristicModelEntry('unsloth', { id: 'fresh-preserved-model', name: 'Fresh Preserved' })
  svc._discovered = [{ ...heur, id: 'fresh-preserved-model', profiles: { general: 0.9, classification: 0.88 }, measured: ['general', 'classification'], dims_profile: { general: { correctness: 0.9 } }, exec: { attempts: 5, complete: 4 }, successRate: 0.9 } ]
  svc._discoveredAt = new Date().toISOString()
  // 再次同步（重新发现）——不得用启发式默认覆盖既有画像/能力矩阵
  await svc.discoverModels()
  const m = svc.model('fresh-preserved-model')
  assert.ok(m, '模型存在')
  assert.equal(m.profiles?.general, 0.9, '保留画像（不被启发式覆盖）')
  assert.ok((m.measured ?? []).includes('general'), '保留能力矩阵已测标记')
  assert.equal(m.exec?.attempts, 5, '保留执行反馈')
  assert.deepEqual(m.dims_profile?.general, { correctness: 0.9 }, '保留维度能力画像')
})

test('service: 注册表版本 registryVersion——同步/重置/发现都会自增（能力矩阵缓存据此失效）', async () => {
  const svc = makeService()
  const v0 = svc.registryVersion()
  // 定时同步（过期触发）：重载静态注册表 → 版本自增
  svc._discoveredAt = '2000-01-01T00:00:00.000Z'
  svc.refreshModelsIfStale(0)
  const v1 = svc.registryVersion()
  assert.ok(v1 > v0, '定时同步触发版本自增（矩阵缓存失效）')
  // 重置模型画像：版本自增
  svc.resetModelProfiles()
  const v2 = svc.registryVersion()
  assert.ok(v2 > v1, '重置模型画像触发版本自增')
  // 动态发现：版本自增（需 llm mock）
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? { listProviders: () => ['unsloth'], listModels: async () => [{ id: 'Qwen3.5-9B-GGUF', name: 'Qwen3.5 9B GGUF' }] } : undefined) })
  await svc.discoverModels()
  const v3 = svc.registryVersion()
  assert.ok(v3 > v2, '动态发现触发版本自增')
})

test('service: 软缺陷纠偏携带上一轮产出/自检（会话级上下文保持的同步等效）', () => {
  const svc = makeService()
  const node = { goal: 'g', resultValue: { result: '旧的错误输出' } }
  const attempt = { reason: 'quality below target', selfCheck: { missing: ['x'], confidence: 0.5 } }
  const p = svc.buildCorrectionPrompt(node, attempt, { goal: 'task' })
  assert.ok(p.includes('旧的错误输出'), '携带上一轮实际产出（纠偏对照）')
  assert.ok(p.includes('Previous self-confidence: 0.5'), '携带自检置信度')
  assert.ok(p.includes('Missing items: x'), '携带缺项')
  assert.ok(p.includes('correct the gaps'), '含纠偏指令')
})

test('service: continuableCorrection 默认关；mock 无续接能力时软纠偏回退一次性 applyRecovery', async () => {
  const svc = makeService()
  assert.equal(svc.config.continuableCorrection, false, '默认关闭（不影响现有行为）')
  svc.config.continuableCorrection = true // 开启（mock 无 subagents → 应回退，不触发 continuable）
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '子1', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'failed', failureType: 'QUALITY_FAILURE', taskType: 'general', type: 'executor', goal: '子1', capabilities: ['general'] })
  svc.store.append('attempts', { id: 'att-c', taskId: started.taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', failureType: 'QUALITY_FAILURE' })
  let ranContinuable = false
  svc.runContinuableCorrection = async () => { ranContinuable = true; return { succeeded: true, model: 'm', status: 'complete', cost: 0, nodePatch: { status: 'complete', finalModel: 'm' } } }
  let ranApply = false
  svc.applyRecovery = async (decision, n, attempt, task, p) => { ranApply = true; return { succeeded: false, status: 'failed', cost: 0, nodePatch: { status: 'failed' } } }
  svc.fixSuggestion = async () => ({ action: 'retry_prompt', detail: 'fix', agent: 'prov', source: 'test' })
  await svc.recover({ task_id: started.taskId, node_id: 'T0.1' }, parent)
  assert.equal(ranContinuable, false, 'mock 无 subagents（续接不可用）→ 不触发 runContinuableCorrection')
  assert.equal(ranApply, true, '软纠偏回退一次性 applyRecovery（不丢执行）')
})

test('service: 红队高影响判定——S/M 敏感档命中；任务显式高风险/高质量命中；引擎/低敏感默认任务不命中', async () => {
  const { highImpactNode } = await import('../lib/service.js')
  // 敏感档：S（仲裁/终审）+ M（统计/视觉/规划/评测）→ 高影响（错判代价高）
  assert.equal(highImpactNode({ taskType: 'conflict_arbitration' }, {}), true, 'S 档 → 高影响')
  assert.equal(highImpactNode({ goal: '终审结论并纠偏' }, {}), true, 'S 档（目标词）→ 高影响')
  assert.equal(highImpactNode({ taskType: 'image_analysis' }, {}), true, 'M 档（视觉）→ 高影响')
  assert.equal(highImpactNode({ taskType: 'classification' }, {}), false, 'L 档且默认任务 → 非高影响')
  // 引擎确定性节点（E）不红队（结果确定，无复核意义）
  assert.equal(highImpactNode({ type: 'compute', taskType: 'x' }, { profile: { risk: 0.95 } }), false, '引擎计算（E）→ 非高影响')
  // 任务显式高价值：默认 risk=0.5/quality=0.9 不触发（避免默认即高影响→红队恒开）；显式 0.8/0.95 触发
  assert.equal(highImpactNode({ taskType: 'classification' }, { profile: { risk: 0.5, quality_requirement: 0.9 } }), false, '默认风险/质量 → 非高影响（防恒开）')
  assert.equal(highImpactNode({ taskType: 'classification' }, { profile: { risk: 0.85 } }), true, '任务显式高风险（≥0.8）→ 高影响')
  assert.equal(highImpactNode({ taskType: 'classification' }, { profile: { risk: 0.1, quality_requirement: 0.97 } }), true, '任务显式高质量目标（≥0.95）→ 高影响')
})

test('service: 红队复核——挑战命中高影响节点降级 retry 交软纠偏循环；非高影响/关闭开关透传', async () => {
  const dir = mkTmpDir('cortex-redteam-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', budget_limit: 0.05 } }, parent)
  // 高影响节点（conflict_arbitration → S）+ 低影响节点（classification → L；默认任务 risk0.5/qual0.9 不触发）
  svc.store.update('nodes', { id: 'T0.1', taskId: started.taskId, status: 'complete', taskType: 'conflict_arbitration', type: 'executor', goal: '仲裁', capabilities: ['conflict_arbitration'], resultValue: { r: 1 }, quality: 0.9 })
  svc.store.update('nodes', { id: 'T0.2', taskId: started.taskId, status: 'complete', taskType: 'classification', type: 'executor', goal: 'classify', capabilities: ['general'], resultValue: { r: 2 }, quality: 0.9 })
  const challengedNodes = []
  svc.redTeamChallenge = async (node, task, p) => {
    challengedNodes.push(node.id)
    if (node.id === 'T0.1') return { challenged: true, count: 2, substantial: 2, missing: ['缺关键条款'], confidence: 0.7, model: 'm1' }
    return { challenged: false, count: 0, model: 'm1' }
  }
  const decisions = [
    { node_id: 'T0.1', status: 'complete', next_action: 'accept', confidence: 0.9 },
    { node_id: 'T0.2', status: 'complete', next_action: 'accept', confidence: 0.9 }
  ]
  const out = await svc.applyRedTeam(started.taskId, decisions, parent)
  const d1 = out.find((d) => d.node_id === 'T0.1')
  assert.equal(d1.status, 'incomplete', '红队命中 → 降级 incomplete')
  assert.equal(d1.next_action, 'retry', '降级 retry（交软纠偏循环）')
  assert.equal(d1.reason_code, 'red-team-challenge', 'reason_code 留痕')
  assert.deepEqual(d1.missing_items, ['缺关键条款'], '携带缺项（纠偏依据）')
  assert.equal(d1.source, 'red-team', 'source 标注红队')
  assert.deepEqual(challengedNodes, ['T0.1'], '仅高影响节点触发红队（低影响不花钱）')
  const d2 = out.find((d) => d.node_id === 'T0.2')
  assert.equal(d2.status, 'complete', '低影响节点保持 accept')
  assert.equal(d2.redTeam, undefined, '低影响透传（未触发则无 redTeam 标记）')
  // 关闭红队开关 → 全部透传（red_team:false）
  const out2 = await svc.applyRedTeam(started.taskId, decisions, parent, { redTeam: false })
  assert.equal(out2.every((d) => d.status === 'complete'), true, 'red_team:false → 不降级')
})

test('service: redTeamChallenge——无 /llm 或达次数上限时跳过（不发起对抗质证，省时省钱）', async () => {
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const svc = makeService() // makeContext 无 llm
  const r1 = await svc.redTeamChallenge({ id: 'n1', taskType: 'conflict_arbitration', resultValue: { r: 1 } }, { goal: 'g' }, parent)
  assert.equal(r1.skipped, true, '无 llm → 跳过')
  assert.equal(r1.reason, 'no-model', '跳过原因 no-model')
  // 达次数上限
  const dir = mkTmpDir('cortex-rt-cap-')
  const svc2 = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const r2 = await svc2.redTeamChallenge({ id: 'n1', taskType: 'conflict_arbitration', resultValue: { r: 1 }, redTeamCount: 5 }, { goal: 'g' }, parent)
  assert.equal(r2.skipped, true, '达上限 → 跳过')
  assert.ok(String(r2.reason).startsWith('cap-'), '上限原因 cap-*' + r2.reason)
})

test('service: 源可靠性/校准置信——实测成功率优先；低可靠+高自报置信被校准拉低（不以高自报放行）', async () => {
  const dir = mkTmpDir('cortex-calib-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const modelId = 'deepseek-v4-flash'
  const entry = svc._profileEntryOf(modelId)
  // 实测低成功率：general 类型 5 次尝试仅 1 次通过（byTaskType）；整体 10 次 2 次通过
  entry.exec = { attempts: 10, complete: 2, byTaskType: { general: { attempts: 5, complete: 1 } } }
  // 校准分桶：self-conf 0.95 对应的 bucket(=10) 实测大多数失败
  entry.calibration = { general: { general: { buckets: { 10: { n: 5, ok: 1 }, 9: { n: 5, ok: 1 } } } } }
  const reliab = svc.sourceReliability(modelId, 'general')
  assert.equal(reliab, 0.2, '源可靠性=byTaskType 实测成功率（5 次中 1 次）')
  const selfConf = 0.95
  const calibrated = svc.calibratedConfidence(modelId, 'general', ['general'], selfConf)
  assert.ok(calibrated < selfConf, '低可靠+高自报 → 校准拉低（' + calibrated + ' < ' + selfConf + '）')
  assert.ok(calibrated > reliab, '贝叶斯收缩向自报收敛（不垮到实测）+，' + calibrated + ' > ' + reliab)
})

// ─────────────────────── 执行/对账缺陷修复回归 ───────────────────────

test('executor: outputBudgetOf——输出预算自适应（修复 max-tokens 截断 → agent-output-empty）', () => {
  // 注册表 2048 在 reasoning 阶段触顶 → 至少放宽到 FLOOR
  assert.equal(outputBudgetOf({}, { maxOutputTokens: 2048 }), OUTPUT_BUDGET_FLOOR, '2048 提升到 FLOOR')
  // 节点声明预期输出 → 按 ×2 放宽
  assert.equal(outputBudgetOf({ expected_output_tokens: 3000 }, { maxOutputTokens: 2048 }), 6000, '预期输出×2')
  // 已很大的注册表值不被压低
  assert.equal(outputBudgetOf({}, { maxOutputTokens: 8192 }), 8192, '较大值保持')
  // 上界封顶（成本有界）
  assert.equal(outputBudgetOf({ expected_output_tokens: 999999 }, { maxOutputTokens: 2048 }), OUTPUT_BUDGET_CAP, '封顶 CAP')
  // 缺模型/缺字段不产生 NaN
  assert.ok(Number.isFinite(outputBudgetOf(null, null)), 'null 入参仍返回有限值')
})

test('service: statsSchemaCompatible——非统计 schema 不再被误判为统计节点（修复引擎必失败）', () => {
  // 非统计键 + additionalProperties:false → 不是统计任务（交回执行器通道）
  const review = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' }, summary: { type: 'string' } } }
  assert.equal(statsSchemaCompatible({ output_schema: review }), false, 'findings/summary 不可确定性计算 → 排除')
  // 统计键 → 兼容
  const stats = { type: 'object', additionalProperties: false, properties: { count: { type: 'number' }, records: { type: 'array' } } }
  assert.equal(statsSchemaCompatible({ output_schema: stats }), true, 'count/records 映射到引擎 op → 兼容')
  // 无 schema / 允许额外键 / 空 properties → 引擎统计外壳可满足
  assert.equal(statsSchemaCompatible({}), true, '无 schema 兼容')
  assert.equal(statsSchemaCompatible({ output_schema: { type: 'object', properties: { findings: {} } } }), true, '允许额外键兼容')
  assert.equal(statsSchemaCompatible({ output_schema: { type: 'object', additionalProperties: false, properties: {} } }), true, '空 properties 兼容')
  // JSON 字符串 schema 同样可解析
  assert.equal(statsSchemaCompatible({ output_schema: JSON.stringify(review) }), false, '字符串 schema 解析后判定')
})

test('service: 对账假阴性修复——单次缺失不判不可用，连续两次才标记', async () => {
  const dir = mkTmpDir('cortex-miss-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const target = svc.model('deepseek-v4-pro')
  assert.ok(target && target.status === 'active', '前置：模型在线')
  // 第一次发现：provider 在线但目录临时变窄（不含该模型）→ 不判不可用
  let catalog = []
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? { listProviders: () => [{ id: 'deepseek-official' }], listModels: async () => catalog } : undefined) })
  await svc.discoverModels()
  assert.equal(svc.model('deepseek-v4-pro').status, 'active', '首次缺失仍 active（防瞬断误判）')
  // 第二次仍缺失 → 判不可用
  await svc.discoverModels()
  assert.equal(svc.model('deepseek-v4-pro').status, 'inactive', '连续两次缺失 → 标记不可用')
  // 目录恢复 → 复位并重新 active
  catalog = [{ id: 'deepseek-v4-pro' }]
  await svc.discoverModels()
  const back = svc.model('deepseek-v4-pro')
  assert.equal(back.status, 'active', '目录恢复 → 复位 active')
  assert.equal(back.removedFromSource, undefined, '复位后清除 removedFromSource')
})




test('service: A 工具调用差分锚点取会话最近一条 A 行（含 conversation 总账）——不把整段会话累计记成单次调用', () => {
  const dir = mkTmpDir('cortex-aprev-')
  // 会话投影为**会话级累计**：conversation 结算行已把同一序列推进过（输入 3.19 亿 tokens 的实机场景）
  let tu = { uncachedInputTokens: 318000000, outputTokens: 600000, cacheReadTokens: 1000000, cacheWriteTokens: 0 }
  const proj = { stateOf: (s, k) => (k === 'tokenUsage' ? tu : undefined) }
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.ctx = { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: (n) => (n === 'sessionProjections' ? proj : undefined) }
  svc.store.append('usage', {
    id: 'u-conv', role: 'A', kind: 'conversation', sessionId: 'sess-a', model: 'deepseek-flash', tier: 'L1',
    tokens: { input: 319000000, output: 600000, cached: 1000000 }, cost: 40,
    cumulative: { input: 319000000, output: 600000, cached: 1000000 }, estimated: false, at: new Date().toISOString(), label: 'conversation usage'
  })
  tu = { uncachedInputTokens: 319000000, outputTokens: 600100, cacheReadTokens: 1000000, cacheWriteTokens: 0 } // 累计 input=3.2 亿
  const parent = { session: { id: 'sess-a' }, options: { model: 'deepseek-v4-flash' } }
  svc.recordAToolCall(parent, 'start', { taskId: null }, 'task x')
  const row = svc.store.query('usage', (u) => u.role === 'A' && u.kind === 'start').at(-1)
  assert.ok(row, 'start 明细行应落库')
  assert.equal(row.tokens.input, 1000000, '增量 = 新累计 3.2 亿 − 会话总账锚点 3.19 亿（此前把整段累计 3.2 亿记成单次调用）')
  assert.ok(row.cost < 2, `单次调用成本应为真实量级（实测异常行 $40.30），实际 ${row.cost}`)
  // 末条无 cumulative（label 估算行）也不能让锚点退化：仍取最近一条带快照的行
  svc.store.append('usage', { id: 'u-est', role: 'A', kind: 'tool', sessionId: 'sess-a', tokens: { input: 5, output: 0, cached: 0 }, cost: 0, estimated: true, at: new Date().toISOString() })
  const base = svc._usageBaselineOf('sess-a', (u) => u.role === 'A')
  assert.equal(base.input, 320000000, '锚点跳过无快照的末条，取最近一条带 cumulative 的行')
})

test('service: 粒度经济性 A 单位成本 = 工具调用明细行中位数（conversation 总账/异常行不抬高）', async () => {
  const dir = mkTmpDir('cortex-agran-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  // 20 条 conversation 总账（$1.0/条，会话级增量——不是"一次调用"）
  for (let i = 0; i < 20; i++) {
    svc.store.append('usage', { id: `c${i}`, role: 'A', kind: 'conversation', sessionId: 's-g', model: 'deepseek-flash', tier: 'L1', tokens: { input: 100000, output: 100, cached: 0 }, cost: 1, estimated: false, at: new Date().toISOString() })
  }
  // 4 条工具调用明细：3 条真实量级 + 1 条异常离群（$40.30 实机异常行）
  for (const [i, cost] of [[0, 0.001], [1, 0.001], [2, 0.002], [3, 40.3035]]) {
    svc.store.append('usage', { id: `t${i}`, role: 'A', kind: 'start', sessionId: 's-g', model: 'deepseek-flash', tier: 'L1', tokens: { input: 1000, output: 100, cached: 0 }, cost, estimated: false, at: new Date().toISOString() })
  }
  const gran = svc.assessGranularity({ inputTokens: 1200, expectedTokens: 1200, children: new Array(4).fill({}) })
  // 明细中位数 = (0.001+0.002)/2 = 0.0015 → A 编排成本 = 2.8 × 0.0015 ≈ $0.0042（另加 4 个子模型固定开销）
  // 旧口径（conversation 总账 $1.0×20 + 异常行 $40.30 的均值 ≈ $2.9/次）→ estSplit ≈ $8，量级错误并误报"拆了更贵"
  assert.ok(gran.estSplit > 0.003 && gran.estSplit < 0.01, `拆分预估应 ≈ $0.0042（实际 ${gran.estSplit}）`)
  // 微型任务即使按真实 A 单价拆解也不经济（3 次编排调用 > 1 次直接完成）——'direct' 是正确结论，非误报
  assert.equal(gran.recommendation, 'direct')
})

test('service: compute 契约键同名 op 直配——group_by/top/count_distinct 不再判"无法确定性计算"', () => {
  const svc = makeService()
  const records = [
    { id: 1, category: '登录' }, { id: 2, category: '支付' }, { id: 3, category: '登录' }
  ]
  const stats = {
    count: 3,
    count_distinct: 2,
    group_by: [{ key: '登录', count: 2, stats: { count: 2 } }, { key: '支付', count: 1, stats: { count: 1 } }],
    top: [{ value: '登录', count: 2 }]
  }
  const schema = {
    type: 'object', additionalProperties: false,
    properties: { count: { type: 'number' }, count_distinct: { type: 'number' }, group_by: { type: 'array' }, top: { type: 'array' } },
    required: ['count', 'count_distinct', 'group_by', 'top']
  }
  const r = svc.engineStatsValue(schema, records, { stats, records: 3, ops: ['count', 'count_distinct', 'group_by', 'top'] }, {})
  assert.equal(r.gate0.ok, true, `同名 op 键应全部映射（violations=${JSON.stringify(r.gate0.violations)}）`)
  assert.equal(r.value.count_distinct, 2)
  assert.equal(r.value.group_by.length, 2)
  assert.equal(r.value.top[0].value, '登录')
  assert.deepEqual(r.mapped.unmapped, [], '无未映射键')
  // 规格未声明的 op 键 → 仍应明确失败（不编造），且诊断列出本节点可用键
  const r2 = svc.engineStatsValue(schema, records, { stats: { count: 3 }, records: 3, ops: ['count'] }, {})
  assert.equal(r2.gate0.ok, false, '规格未声明的 op 键不得凭空产出')
  assert.match(String(r2.gate0.violations[0]), /count_distinct/, '诊断应点名未映射键')
  assert.match(String(r2.gate0.violations[0]), /可用键/, '诊断应列出本节点引擎可用键')
})

test('service: statsSchemaCompatible 与 engineStatsValue 判定一致（分组/排行契约需规格声明）', () => {
  const statsNode = {
    type: 'compute', goal: '按类别分组统计数量',
    compute_spec: { ops: [{ op: 'count' }, { op: 'group_by', field: 'category', ops: [{ op: 'count' }] }, { op: 'top', field: 'category', k: 3 }] },
    output_schema: { type: 'object', additionalProperties: false, properties: { count: { type: 'number' }, group_by: { type: 'array' }, top: { type: 'array' } }, required: ['count'] }
  }
  assert.equal(statsSchemaCompatible(statsNode), true, '规格已声明 group_by/top → 契约可满足')
  const noSpec = { ...statsNode, compute_spec: null }
  assert.equal(statsSchemaCompatible(noSpec), false, '规格未声明 group_by/top → 引擎不产出该键，应判不兼容（走执行器通道）')
  const narrative = {
    type: 'executor', goal: '基于统计结果撰写不超过 120 字的结论',
    output_schema: { type: 'object', additionalProperties: false, properties: { conclusion: { type: 'string' }, top_category: { type: 'string' } }, required: ['conclusion'] }
  }
  assert.equal(statsSchemaCompatible(narrative), false, '叙述型契约不是统计任务')
})

test('service: 统计泛词不误触多轮投票——叙述节点降级 L，真统计节点保 M', async () => {
  const { qualitySensitiveOf } = await import('../lib/service.js')
  const narrative = {
    type: 'executor', taskType: 'summarization', capabilities: ['summarization'],
    goal: '基于统计结果撰写不超过 120 字的结论',
    output_schema: { type: 'object', additionalProperties: false, properties: { conclusion: { type: 'string' } }, required: ['conclusion'] }
  }
  assert.equal(qualitySensitiveOf(narrative), 'L', '契约是叙述文本 → 不做多轮投票（此前 3 轮白跑、成本 ×3）')
  const stats = {
    type: 'executor', taskType: 'data_analysis', capabilities: ['structured_extraction'],
    goal: '统计各类别工单数量',
    output_schema: { type: 'object', additionalProperties: false, properties: { records: { type: 'array' } }, required: ['records'] }
  }
  assert.equal(qualitySensitiveOf(stats), 'M', '真统计节点（records 契约）仍需多轮提取投票')
  const engine = { type: 'compute', goal: '统计数量', compute_spec: { ops: [{ op: 'count' }] } }
  assert.equal(qualitySensitiveOf(engine), 'E', '引擎确定性节点无模型参与')
})


test('service: 恢复重执行成功必须清除上一轮失败标记（节点不得"complete + MODEL_FAILURE"）', async () => {
  const dir = mkTmpDir('cortex-recover-clear-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.config.fixAgentAuto = false // 硬失败走类型恢复，不触发纠偏子 Agent（本用例只验证节点标记口径）
  const parent = { session: { id: 's-rec', header: {} }, options: { model: 'deepseek-v4-flash' } }
  const started = await svc.startTask({ goal: '恢复标记验证', input: 'x', profile: { task_type: 'general', domain: 'g', complexity: 0.1, risk: 0.1, quality_requirement: 0.8, budget_limit: 0.2, capability: ['general'] } }, parent)
  const taskId = started.taskId
  svc.store.append('nodes', {
    id: 'T0.1', taskId, parentId: 'T0', path: 'T0.1', depth: 1, type: 'executor', status: 'failed',
    taskType: 'general', capabilities: ['general'], goal: '输出问候语', risk: 0.1, quality_requirement: 0.8,
    output_schema: { type: 'object', additionalProperties: false, properties: { greeting: { type: 'string' } }, required: ['greeting'] },
    failureType: 'MODEL_FAILURE', failureReason: 'force_models 模型已禁用，不可调用: X'
  })
  svc.store.append('attempts', {
    id: 'a-fail', taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', role: 'B', status: 'failed',
    stopReason: 'error', failureType: 'MODEL_FAILURE', reason: '模型已禁用', upgrade: false, multi: false, voteIndex: 0,
    usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0
  })
  // 恢复重执行（真实模型调用以 Mock 替代：成功完成）
  svc.executeOneNode = async () => ({ nodeId: 'T0.1', status: 'complete', cost: 0, usage: { input: 10, output: 5, cached: 0 }, quality: null, value: { greeting: '你好' }, latencyMs: 1, reason: null, fromCache: false })
  const r = await svc.recover({ task_id: taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.action, 'switch', '模型不可用 → 类型恢复 switch')
  assert.equal(r.succeeded, true)
  const node = svc.store.getNode(taskId, 'T0.1')
  assert.equal(node.status, 'complete')
  assert.equal(node.failureType, null, '恢复成功后节点不得残留 failureType（此前界面把已恢复节点渲染成失败节点）')
  assert.equal(node.failureReason, null, '恢复成功后节点不得残留 failureReason')
  assert.equal(node.recoveryAction, 'switch', '恢复动作留痕保留（审计）')
  // 反面：恢复仍失败 → 失败标记必须写入节点（此前引擎路径只落 attempt，节点无失败原因可显示）
  svc.store.update('nodes', { ...svc.store.getNode(taskId, 'T0.1'), status: 'failed', failureType: 'MODEL_FAILURE', failureReason: 'again' })
  svc.executeOneNode = async () => ({ nodeId: 'T0.1', status: 'failed', cost: 0, usage: null, value: null, latencyMs: 1, reason: 'still failing', fromCache: false })
  const r2 = await svc.recover({ task_id: taskId, node_id: 'T0.1' }, parent)
  assert.equal(r2.succeeded, false)
  const node2 = svc.store.getNode(taskId, 'T0.1')
  assert.equal(node2.status, 'failed')
  assert.ok(node2.failureReason, '失败原因应落到节点（界面展示依据）')
})

test('service: nodeStatusPatch 口径——成功/验收清除失败标记，review 保留上下文', () => {
  const svc = makeService()
  assert.deepEqual(svc.nodeStatusPatch('complete'), { failureType: null, failureReason: null })
  assert.deepEqual(svc.nodeStatusPatch('accepted'), { failureType: null, failureReason: null })
  assert.deepEqual(svc.nodeStatusPatch('failed', { failureType: 'MODEL_FAILURE', failureReason: 'x' }), { failureType: 'MODEL_FAILURE', failureReason: 'x' })
  assert.equal(svc.nodeStatusPatch('failed', {}).failureType, 'QUALITY_FAILURE', '缺省失败分类为质量失败')
  assert.deepEqual(svc.nodeStatusPatch('review'), {}, '中间态不覆盖上一轮失败信息（复核需要上下文）')
})


test('service: 聚合节点确定性合并快通道——同构分片零模型拼接、剥离 _selfcheck、异构回退模型', async () => {
  const svc = makeService()
  const schema = { type: 'object', additionalProperties: false, properties: { records: { type: 'array' } }, required: ['records'] }
  // 纯函数口径：同构 records 分片 → 拼接并剥离 _selfcheck
  const shards = [
    { id: 'T0.1.agg.1', resultValue: { records: [{ id: 1 }, { id: 2 }], _selfcheck: { confidence: 1 } } },
    { id: 'T0.1.agg.2', resultValue: { records: [{ id: 3 }] } }
  ]
  assert.deepEqual(svc.deterministicMerge(shards, schema), { records: [{ id: 1 }, { id: 2 }, { id: 3 }] })
  // 数组形态分片（无对象包装）→ 按契约里的数组键承载
  assert.deepEqual(svc.deterministicMerge([{ resultValue: [1, 2] }, { resultValue: [3] }], schema), { records: [1, 2, 3] })
  // 异构（键集合不一致/含标量键）→ null（交模型综合，不臆造聚合口径）
  assert.equal(svc.deterministicMerge([{ resultValue: { records: [1], summary: 'a' } }, { resultValue: { records: [2] } }], schema), null)
  assert.equal(svc.deterministicMerge([{ resultValue: { records: [1], counts: [2] } }, { resultValue: { records: [3], counts: [4] } }], schema), null, '两个数组键无确定合并语义')
  assert.equal(svc.deterministicMerge([{ resultValue: { ok: true } }, { resultValue: { ok: false } }], schema), null, '标量结果无确定合并语义')
  // 契约不可满足（要求 count）→ null（保守回退模型路径）
  assert.equal(svc.deterministicMerge(shards, { type: 'object', additionalProperties: false, properties: { count: { type: 'number' } }, required: ['count'] }), null)
  // 未声明契约 → 默认 result/summary 外壳（与模型路径同形状）
  const shell = svc.deterministicMerge(shards, null)
  assert.deepEqual(shell.result, [{ id: 1 }, { id: 2 }, { id: 3 }])
  assert.match(shell.summary, /确定性合并 2 个分片/)
  // 端到端：aggregateNode 走快通道（零成本、model=engine、无 LLM 依赖）
  const task = { id: 't-agg', profile: {} }
  svc.store.append('tasks', task)
  svc.store.append('nodes', { id: 'T0.1.agg', taskId: 't-agg', parentId: 'T0', path: 'T0.1.agg', depth: 2, type: 'aggregate', status: 'pending', goal: '合并 2 个分片的处理结果', output_schema: schema })
  svc.store.append('nodes', { id: 'T0.1.agg.1', taskId: 't-agg', parentId: 'T0.1.agg', path: 'T0.1.agg.1', depth: 3, type: 'executor', status: 'complete', resultValue: { records: [{ id: 1 }], _selfcheck: {} } })
  svc.store.append('nodes', { id: 'T0.1.agg.2', taskId: 't-agg', parentId: 'T0.1.agg', path: 'T0.1.agg.2', depth: 3, type: 'executor', status: 'complete', resultValue: { records: [{ id: 2 }] } })
  const agg = svc.store.getNode('t-agg', 'T0.1.agg')
  const r = await svc.aggregateNode(task, agg, null, {})
  assert.equal(r.aggregate, 'deterministic')
  assert.equal(r.cost, 0, '确定性合并零成本（此前每次聚合都是一次模型调用）')
  assert.deepEqual(r.value, { records: [{ id: 1 }, { id: 2 }] })
  const after = svc.store.getNode('t-agg', 'T0.1.agg')
  assert.equal(after.status, 'complete')
  assert.equal(after.finalModel, 'engine')
  assert.equal(svc.store.query('usage', (u) => u.nodeId === 'T0.1.agg').length, 1, '零成本 usage 行落库（KPI 可见）')
})


test('service: 策略跳层建议复用真实 goal/契约/compute 规格/依赖（旧模板仍向后兼容）', () => {
  const policy = {
    decomposition_pattern: [
      { id: 'T0', task_type: 'data_analysis', depth: 0, goal: '根目标' },
      { id: 'T0.1', task_type: 'structured_extraction', depth: 1, goal: '逐条提取评论记录（id/sentiment）', output_schema: { type: 'object', properties: { records: { type: 'array' } }, required: ['records'] } },
      { id: 'T0.2', task_type: 'data_analysis', depth: 1, goal: '统计各情感数量', compute_spec: { ops: [{ op: 'count' }] }, depends_on: ['T0.1'] },
      { id: 'T0.1.1', task_type: 'executor', depth: 2, goal: '分片' }
    ],
    node_policies: [{ node_type: 'structured_extraction', capability: ['structured_extraction'], quality_target: 0.95 }],
    quality_rules: { target: 0.9 }
  }
  const tree = buildSuggestedTree(policy)
  assert.equal(tree.length, 2, '只取深度 1 节点')
  assert.equal(tree[0].goal, '逐条提取评论记录（id/sentiment）', '复用沉淀时的真实目标（此前是类型名占位）')
  assert.deepEqual(tree[0].capability, ['structured_extraction'])
  assert.equal(tree[0].quality_target, 0.95)
  assert.ok(tree[0].output_schema, '输出契约随模板复用（Gate0 契约一致）')
  assert.equal(tree[1].type, 'compute', 'compute 规格 ⇒ 引擎节点（否则规格被当普通执行器）')
  assert.deepEqual(tree[1].compute, { ops: [{ op: 'count' }] })
  assert.deepEqual(tree[1].depends_on, ['T0.1'], '依赖按一级节点顺序翻译为新任务 id')
  // 旧模板（无 goal/契约/规格）→ 占位 goal + executor，行为兼容
  const legacy = buildSuggestedTree({ decomposition_pattern: [{ id: 'T0.1', task_type: 'split', depth: 1 }], node_policies: [], quality_rules: { target: 0.8 } })
  assert.equal(legacy[0].goal, 'split（步骤 1）')
  assert.equal(legacy[0].type, 'executor')
  assert.equal(legacy[0].quality_target, 0.8)
})


test('service: 直接基线口径对齐——直接完成也计 A 会话上下文（directInputTokens），分片侧不受影响', async () => {
  const dir = mkTmpDir('cortex-agran2-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  svc.store.append('usage', { id: 'a1', role: 'A', kind: 'start', sessionId: 's', model: 'deepseek-flash', tier: 'L1', tokens: { input: 1000, output: 100, cached: 0 }, cost: 0.02, estimated: false, at: new Date().toISOString() })
  const gran = svc.assessGranularity({ inputTokens: 1200, expectedTokens: 1200, children: new Array(4).fill({}) })
  // 直接基线按 1200 + A_CTX_OVERHEAD 估（含 A 上下文），必然高于只按任务输入 token 的估算
  const { estimateDirectCost, assessGranularity } = await import('../lib/engine/granularity.js')
  const bare = estimateDirectCost({ inputTokens: 1200, expectedTokens: 1200 }, svc.model('deepseek-v4-pro')?.price ?? {})
  assert.ok(gran.estDirect > bare, `直接基线应含 A 上下文开销（${gran.estDirect} > ${bare}）`)
  // 拆分侧不受影响：estSplit 只含子模型执行 + A 编排（中位数 0.02 → 2.8 次 ≈ 0.056）
  assert.ok(gran.estSplit > 0.05 && gran.estSplit < 0.07, `拆分侧按子模型输入量估算（实际 ${gran.estSplit}）`)
  const aPrice = { inputPer1k: 0.001, outputPer1k: 0.002 }
  const base = assessGranularity({ inputTokens: 1000, expectedTokens: 500, children: [], aPrice, subPrice: aPrice, aUnitCost: 0 })
  const aligned = assessGranularity({ inputTokens: 1000, expectedTokens: 500, children: [], aPrice, subPrice: aPrice, aUnitCost: 0, directInputTokens: 16000 })
  assert.ok(aligned.estDirect > base.estDirect, 'directInputTokens 抬高直接基线')
  assert.equal(aligned.estSplit, base.estSplit, '拆分侧不受 directInputTokens 影响')
})


test('service: 分片聚合快通道须归一化外壳噪声（_selfcheck / 空值 artifacts）——实机同批两片形状不一致', () => {
  const svc = makeService()
  const schema = { type: 'object', additionalProperties: false, properties: { records: { type: 'array' } }, required: ['records'] }
  // 实机形态：第 1 片带 artifacts:[]，第 2 片不带；两片自检外壳内容也不同
  const shards = [
    { id: 'T0.1.agg.1', resultValue: { records: [{ id: 1 }, { id: 2 }, { id: 3 }], _selfcheck: { confidence: 1, completed: ['1', '2', '3'] }, artifacts: [] } },
    { id: 'T0.1.agg.2', resultValue: { records: [{ id: 4 }, { id: 5 }, { id: 6 }], _selfcheck: { confidence: 0.97, completed: ['4', '5', '6'] } } }
  ]
  assert.deepEqual(svc.deterministicMerge(shards, schema), { records: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }, { id: 6 }] },
    '噪声键差异不构成"异构"——空值 artifacts 与自检外壳须被归一化')
  // 非空 artifacts（真实产物报告）→ 不作噪声处理：键集合不一致 → 交模型
  assert.equal(svc.deterministicMerge([
    { resultValue: { records: [1], artifacts: [{ path: 'a.png' }] } },
    { resultValue: { records: [2], artifacts: [{ path: 'b.png' }] } }
  ], schema), null, '非空 artifacts 不是噪声（不得静默丢弃）')
  // 含非空标量键 → 交模型（不臆造聚合口径）
  assert.equal(svc.deterministicMerge([
    { resultValue: { records: [1], summary: 'a' } },
    { resultValue: { records: [2], summary: 'b' } }
  ], schema), null)
  // 全片产物皆空（提取到 0 条）→ 仍按唯一数组键确定性合并为空记录集，保持契约形状
  assert.deepEqual(svc.deterministicMerge([{ resultValue: { records: [], artifacts: [] } }, { resultValue: { records: [] } }], schema), { records: [] })
  // 空值键作为唯一键（全部为空）→ 单数组键规则；无数组键 → 交模型
  assert.deepEqual(svc.deterministicMerge([{ resultValue: { records: [], note: '' } }, { resultValue: { records: [] } }], schema), { records: [] })
  assert.equal(svc.deterministicMerge([{ resultValue: { a: 1 } }, { resultValue: { a: 1 } }], schema), null)
})


test('service: 控制台行内展开在自动刷新后自动恢复（expandedTasks/restoreTaskTrees 接线）', async () => {
  const svc = makeService()
  const ui = createUiServer(svc, { port: 8794 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const html = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: 8794, path: '/' }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => resolve(b))
    }).on('error', reject)
  })
  try {
    // 展开状态集合 + 重渲染后恢复调用（15s 自动刷新会 innerHTML 重建表体，不恢复则用户展开的树被吞掉）
    assert.ok(html.includes('const expandedTasks = new Set()'), '展开状态集合存在')
    assert.ok(html.includes('async function restoreTaskTrees()'), '恢复函数存在')
    assert.ok(/tb\.innerHTML = rows\.map[\s\S]{0,3000}restoreTaskTrees\(\)/.test(html), '表格重渲染后调用恢复（接线正确）')
    assert.ok(html.includes('expandedTasks.delete(id)'), '收起/失效时清理集合（不留死 id）')
    // 按钮文案改走词表（中英跟随）——断言词条接线，而不是中文字面量
    assert.ok(html.includes("b.textContent = t('task.collapse')"), '展开后按钮文案切换为收起（走词表）')
    assert.ok(html.includes("'task.expand': {") && html.includes("'task.collapse': {"), '展开/收起词条存在')
  } finally {
    ui.stop()
  }
})

test('service: 执行器默认只读 preset 与随包 bundle patch 一致（0.3 工具硬隔离）', () => {
  // 0.3 接缝不再接受 toolFilter：安全边界只能由 preset 承担，默认值必须指向随包提供的只读预设
  assert.equal(DEFAULT_CONFIG.executorAgentPreset, 'cortex-readonly')
  assert.equal(makeService().config.executorAgentPreset, 'cortex-readonly')
  const patch = fs.readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(patch, /id: preset-cortex-readonly/, 'bundle patch 必须定义预设行')
  assert.match(patch, /^\s+id: cortex-readonly$/m, '预设公开 id 与默认配置一致')
  assert.match(patch, /name: '@deepseek-ai\/dsh-tool-fs'/, '装配只读文件工具')
  assert.match(patch, /write: false/, '写工具关闭')
  assert.match(patch, /edit: false/, '编辑工具关闭')
  assert.ok(!/dsh-tool-(pwsh|bash|terminal)/.test(patch), '预设不装配 shell/终端工具')
  assert.ok(!/id: tool-subagent|name: '@deepseek-ai\/dsh-tool-subagent'/.test(patch), '预设不装配子代理工具（禁止递归）')
})

test('service: 0.3 PTC-only 工具枚举回退到可执行静态白名单（部门 mode 的 tool_allow 不被收窄）', () => {
  const svc = makeService()
  svc.ctx = makeContext({ get: (name) => (name === 'tools' ? { getAll: () => [{ name: 'run_code' }] } : undefined) })
  const names = svc.registeredToolNames()
  assert.ok(names.includes('read') && names.includes('glob') && names.includes('read_image'), '基础只读集保留')
  assert.ok(names.includes('web_search') && names.includes('web_fetch'), '静态只读扩展保留（不再只剩 run_code）')
  assert.ok(!names.includes('run_code'), '传输名不进入可执行白名单')
  assert.deepEqual(names, svc.executorAllowListSafe(), '与执行器缺省白名单口径一致')
  // 枚举失败/空注册表（无 unscoped root）同样走静态白名单，不得静默收窄部门 tool_allow
  const svcEmpty = makeService()
  svcEmpty.ctx = makeContext({ get: (name) => (name === 'tools' ? { getAll: () => [] } : undefined) })
  assert.deepEqual(svcEmpty.registeredToolNames(), svcEmpty.executorAllowListSafe(), '空枚举结果 → 静态白名单')
  const svcThrow = makeService()
  svcThrow.ctx = makeContext({ get: (name) => (name === 'tools' ? { getAll: () => { throw new Error('no root') } } : undefined) })
  assert.deepEqual(svcThrow.registeredToolNames(), svcThrow.executorAllowListSafe(), '枚举抛错 → 静态白名单')
})

test('service: 评分/评判子代理结果解析——structured 缺失时回退 output 文本 JSON', () => {
  // DSH 0.4 已移除 structured：若只读 result.structured，Gate2/评测已记成本却静默返回 null
  assert.deepEqual(subagentDimsOf({ structured: { correctness: 0.9 } }), { correctness: 0.9 }, 'structured 优先')
  assert.deepEqual(subagentDimsOf({ output: [{ type: 'text', text: '```json\n{"correctness":0.8,"safety":1}\n```' }] }), { correctness: 0.8, safety: 1 }, 'output 文本 JSON 回退')
  assert.equal(subagentDimsOf({ output: [] }), null, '无输出 → null（不伪造分数）')
  assert.equal(subagentDimsOf(null), null)
})

test('service: DSH 0.4 Gate2/评判子代理不再发送 outputSchema，并从 output 文本取评分', async () => {
  const svc = makeService()
  const dims = { correctness: 0.9, completeness: 0.8, instruction_following: 0.9, consistency: 0.85, groundedness: 0.82, format_validity: 0.95, safety: 1 }
  const specs = []
  const subagents = {
    async startActivation(spec) {
      specs.push(spec)
      return {
        childId: `child-${specs.length}`,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '```json\n' + JSON.stringify(dims) + '\n```' }] }),
        dispose: async () => {}
      }
    }
  }
  svc.ctx = makeContext({ get: (name) => (name === 'subagents' ? subagents : undefined) })
  const parent = { id: 'parent-g2', session: { id: 's1', header: {} }, options: {} }
  const node = { id: 'T0.1', taskId: 't-g2', goal: '评分', output_schema: { type: 'object' } }
  const evaluator = { id: 'deepseek-v4-flash', provider: 'p', tier: 'L1' }
  const gate = await svc.runGate2Spawn('evaluate', node, parent, evaluator)
  const judge = await svc.judgeCaseSpawn('judge', node, parent, evaluator)
  assert.equal(specs.length, 2, '两条子代理路径均应发起调用')
  for (const spec of specs) {
    assert.equal('outputSchema' in spec, false, '0.4 契约：顶层无 outputSchema')
    assert.equal('outputSchema' in spec.request, false, '0.4 契约：嵌套 request 无 outputSchema')
  }
  assert.equal(Object.keys(gate).length, 7, 'Gate2 应从 output 文本得到 7 维评分')
  assert.equal(Object.keys(judge).length, 7, '评判兜底应从 output 文本得到 7 维评分')
  assert.equal(gate.correctness, 0.9)
  assert.equal(judge.safety, 1)
})

test('locale: ctx.profileContext.patchPath 优先于 DSH_PROFILE 默认 profile（非 web profile 回退语言不读错）', async () => {
  const { LocalePreference } = await import('../lib/locale.js')
  const dir = mkTmpDir('cortex-locale-profile-')
  const patch = path.join(dir, 'profiles', 'custom', 'cordis.patch.yml')
  fs.mkdirSync(path.dirname(patch), { recursive: true })
  fs.writeFileSync(patch, '- id: locale\n  config:\n    preference: en\n')
  const ctx = { get: (name) => (name === 'profileContext' ? { patchPath: patch } : undefined) }
  const locale = new LocalePreference(ctx, { homeDir: dir })
  assert.equal(locale.settingsFiles[0], patch, '真实 profile patch 排第一')
  assert.equal(locale.effective(), 'en', '读出非 web profile 的语言')
})

test('service: max-tokens 自动拆解子任务并执行聚合（父节点不由 replaced 覆盖聚合结果）', async () => {
  const dir = mkTmpDir('cortex-overflow-split-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '输出上限自动拆分', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  const taskId = started.taskId
  svc.decompose({ task_id: taskId, parent_id: 'T0', children: [{ goal: '大输出子任务', task_type: 'general', capability: ['general'] }] })
  const failing = svc.store.getNode(taskId, 'T0.1')
  svc.store.update('nodes', { ...failing, status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: 'finish: max-tokens' })
  svc.store.append('attempts', { id: 'att-max-1', taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'max-tokens', failureType: 'CONTEXT_FAILURE', reason: 'finish: max-tokens', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  let decomposeArgs = null
  let executeTreeCalls = 0
  const realDecompose = svc.decompose.bind(svc)
  svc.decompose = async (args) => {
    decomposeArgs = args
    // 用真实 decompose 建子树，只替代 planAgent 的模型调用，验证拆解后的父规划容器/子节点真实存在。
    const made = realDecompose({ task_id: args.task_id, parent_id: args.parent_id, children: [{ goal: '更小 A', task_type: 'general', capability: ['general'] }, { goal: '更小 B', task_type: 'general', capability: ['general'] }], parent: args.parent })
    return { ...made, planner: 'stub-planner' }
  }
  svc.executeTree = async (taskId2) => {
    executeTreeCalls += 1
    const kids = svc.store.children(taskId2, 'T0.1')
    for (const k of kids) svc.store.update('nodes', { ...k, status: 'complete', resultValue: { part: k.id } })
    const p = svc.store.getNode(taskId2, 'T0.1')
    svc.store.update('nodes', { ...p, status: 'complete', resultValue: { merged: kids.map((k) => k.id) } })
    return { taskId: taskId2, results: kids.map((k) => ({ nodeId: k.id, status: 'complete' })).concat([{ nodeId: 'T0.1', status: 'complete' }]), stop: { code: 'DONE' }, recursive: true }
  }
  const r = await svc.recover({ task_id: taskId, node_id: 'T0.1' }, parent)
  assert.equal(decomposeArgs?.auto, true, '必须自动走 planAgent 拆解')
  assert.equal(decomposeArgs?.cause, 'max-tokens')
  assert.equal(executeTreeCalls, 1, '拆解后必须自动执行子树')
  assert.equal(r.action, 'decompose')
  assert.equal(r.succeeded, true)
  assert.equal(r.autoSplit?.planner, 'stub-planner')
  assert.deepEqual(r.autoSplit?.childIds, ['T0.1.1', 'T0.1.2'])
  const node = svc.store.getNode(taskId, 'T0.1')
  assert.equal(node.status, 'complete', '执行聚合后父节点为 complete，不得被旧 replaced 覆盖')
  assert.deepEqual(node.resultValue, { merged: ['T0.1.1', 'T0.1.2'] }, '父节点保留聚合结果')
  assert.equal(node.recoveryAction, 'decompose')
})

test('service: max-tokens 拆解失败保持 failed（不写 replaced、不伪造成功）', async () => {
  const dir = mkTmpDir('cortex-overflow-fail-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '输出上限拆解失败', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  const taskId = started.taskId
  svc.decompose({ task_id: taskId, parent_id: 'T0', children: [{ goal: '大输出子任务', task_type: 'general', capability: ['general'] }] })
  const failing = svc.store.getNode(taskId, 'T0.1')
  svc.store.update('nodes', { ...failing, status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: 'finish: max-tokens' })
  svc.store.append('attempts', { id: 'att-max-2', taskId, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'max-tokens', failureType: 'CONTEXT_FAILURE', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  svc.decompose = async () => { throw new Error('plan-agent: 规划输出 token 上限') }
  let executedTree = false
  svc.executeTree = async () => { executedTree = true; return { results: [] } }
  const r = await svc.recover({ task_id: taskId, node_id: 'T0.1' }, parent)
  assert.equal(r.action, 'escalate', 'planner 失败应升级 ESCALATE，不再返回 decompose 静默终结')
  assert.equal(r.succeeded, false, 'planner 失败不能报成功')
  assert.equal(executedTree, false, '没有子任务可执行时不得调用 executeTree')
  assert.ok(svc.store.query('interactions', (i) => i.taskId === taskId).length >= 1, 'planner 失败应建人工/升级交互')
  const node = svc.store.getNode(taskId, 'T0.1')
  assert.equal(node.status, 'failed', '保持 failed（不是 replaced）')
  assert.equal(node.failureType, 'CONTEXT_FAILURE')
  assert.match(node.failureReason, /plan-agent: 规划输出 token 上限/)
})

test('service: executeTree 本轮发现 max-tokens 失败 → 自动拆解后下一轮执行子任务并聚合（递归环）', async () => {
  const dir = mkTmpDir('cortex-overflow-tree-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'executeTree 自动拆解', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, parent)
  const taskId = started.taskId
  svc.decompose({ task_id: taskId, parent_id: 'T0', children: [{ goal: '大输出子任务', task_type: 'general', capability: ['general'] }] })
  const realDecompose = svc.decompose.bind(svc)
  let splitCalls = 0
  svc.splitOverflowIntoSubtasks = async (task, node) => {
    splitCalls += 1
    const made = realDecompose({ task_id: task.id, parent_id: node.id, children: [{ goal: '小 A', task_type: 'general', capability: ['general'] }, { goal: '小 B', task_type: 'general', capability: ['general'] }], parent: null })
    return { ok: true, plan: { planner: 'stub' }, childIds: made.created.map((c) => c.id) }
  }
  svc.routeNodeOne = () => ({ decision: { chosen: 'stub-model' }, ranked: [] })
  const calls = []
  svc.executeOneNode = async (task, node) => {
    calls.push(node.id)
    if (node.id === 'T0.1') {
      const cur = svc.store.getNode(task.id, node.id)
      svc.store.update('nodes', { ...cur, status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: 'finish: max-tokens' })
      svc.store.append('attempts', { id: 'att-tree-max', taskId: task.id, nodeId: node.id, model: 'stub-model', tier: 'L1', status: 'failed', stopReason: 'max-tokens', failureType: 'CONTEXT_FAILURE', cost: 0, multi: false, repeat: false, voteIndex: 0 })
      return { nodeId: node.id, status: 'failed', cost: 0, usage: { input: 0, output: 0, cached: 0 }, latencyMs: 1 }
    }
    const cur = svc.store.getNode(task.id, node.id)
    svc.store.update('nodes', { ...cur, status: 'complete', resultValue: { part: node.id } })
    return { nodeId: node.id, status: 'complete', cost: 0, usage: { input: 0, output: 0, cached: 0 }, latencyMs: 1 }
  }
  const out = await svc.executeTree(taskId, null, {})
  assert.equal(splitCalls, 1, '本轮失败 CONTEXT 节点应自动调用拆解一次')
  assert.ok(calls.includes('T0.1.1') && calls.includes('T0.1.2'), '拆解后下一轮应实际执行新子节点')
  assert.equal(calls.filter((id) => id === 'T0.1').length, 1, '失败父节点不得原地重复执行')
  const p = svc.store.getNode(taskId, 'T0.1')
  assert.equal(p.status, 'complete', '全部子任务成功 → 聚合父节点 complete')
  assert.equal(p.type, 'planning')
  assert.ok(Array.isArray(p.resultValue?.merged) ? p.resultValue.merged.length === 2 : JSON.stringify(p.resultValue).includes('T0.1.1'), '父节点应有聚合结果')
  assert.ok(out.recursive === true)
})

test('service: max-tokens 拆解 planner prompt 带失败节点上下文，且强制 2–6 个更小任务', async () => {
  const dir = mkTmpDir('cortex-overflow-plan-')
  const svc = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  const llm = fakeLlm([JSON.stringify({ children: [
    { goal: '上半部分', task_type: 'general', capability: ['general'] },
    { goal: '下半部分', task_type: 'general', capability: ['general'] }
  ] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: '原任务', input: '原始输入', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const taskId = started.taskId
  const root = svc.store.getNode(taskId, 'T0')
  svc.store.update('nodes', { ...root, goal: '被拆大节点', input: '节点自己的输入', input_refs: ['docs/spec.md'], execution_mode: 'agent' })
  const plan = await svc.planAutomatically(taskId, 'T0', svc.store.get('tasks', taskId), svc.store.getNode(taskId, 'T0'), null, 'max-tokens')
  const prompt = llm.calls[0]?.messages?.[0]?.content?.[0]?.text ?? ''
  assert.match(prompt, /Target node goal: 被拆大节点/, '拆解必须针对失败的当前节点而非只重看 task 级目标')
  assert.match(prompt, /Target node input \(first 1500 chars\): "节点自己的输入"/)
  assert.match(prompt, /reached its output token limit/)
  assert.match(prompt, /2-6 concrete subtasks/, 'max-tokens 拆解要求至少 2 个子任务')
  assert.match(prompt, /Target node input refs: \["docs\/spec.md"\]/)
  assert.match(prompt, /Target node execution mode: agent/)
  assert.equal(plan.created.length, 2)
  assert.deepEqual(plan.created[0].input_refs, ['docs/spec.md'], '拆出的子节点继承 input_refs，文件型 agent 节点不丢输入')
  assert.equal(plan.created[0].execution_mode, 'agent', '拆出的子节点继承 execution_mode')
  assert.equal(plan.created[0].input, '节点自己的输入', '拆出的子节点继承父节点 input')
})

test('CLI routing apply <mode> 用同一 mode 算建议并落盘；非法模式拒绝', async () => {
  const svc = makeService()
  svc.config.routingMode = 'balanced'
  svc.suggestRoutingWeights = (mode) => ({
    ok: true,
    weights: mode === 'qualityFirst'
      ? { q: 0.9, s: 0.55, r: 0.35, c: 0.15, l: 0.2, f: 0.1 }
      : { q: 0.55, s: 0.4, r: 0.15, c: 0.35, l: 0.3, f: 0.1 }
  })
  const { createCommandHandlers } = await import('../lib/cli.js')
  const h = createCommandHandlers(svc, {})
  const res = h.routing('apply qualityFirst')
  assert.equal(res.kind, 'success')
  const app = svc.loadRoutingWeights()
  assert.equal(app.mode, 'qualityFirst', '建议所用 mode 与落盘 mode 必须一致')
  assert.equal(app.weights.q, 0.9, 'qualityFirst 建议不应污染 balanced 的权重')
  assert.equal(svc._routingWeightsFor('qualityFirst')?.q, 0.9)
  const bad = h.routing('apply nope')
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /非法路由模式/)
})

test('service: 普通 planner 拆解也继承 input_refs/execution_mode/input', async () => {
  const svc = makeService()
  const llm = fakeLlm([JSON.stringify({ children: [
    { goal: 'a', task_type: 'general', capability: ['general'] },
    { goal: 'b', task_type: 'general', capability: ['general'] }
  ] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const tid = started.taskId
  const root = svc.store.getNode(tid, 'T0')
  svc.store.update('nodes', { ...root, input_refs: ['README.md'], execution_mode: 'agent', input: 'raw' })
  const plan = await svc.planAutomatically(tid, 'T0', svc.store.get('tasks', tid), svc.store.getNode(tid, 'T0'), null, null)
  assert.equal(plan.created[0].execution_mode, 'agent', '非 overflow 自动拆解也保留 agent 模式')
  assert.deepEqual(plan.created[0].input_refs, ['README.md'])
  assert.equal(plan.created[0].input, 'raw')
})

test('service: decompose replace 校验失败不改旧子树/replanCount（原子替换）', async () => {
  const svc = makeService()
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: '原有效子', task_type: 'general', capability: ['general'] }] })
  const before = JSON.stringify(svc.store.getNode(tid, 'T0.1'))
  const countBefore = Number(svc.store.get('tasks', tid).replanCount ?? 0)
  assert.throws(() => svc.decompose({ task_id: tid, parent_id: 'T0', replace: true, children: Array.from({ length: 11 }, (_, i) => ({ goal: 'c' + i, task_type: 'general', capability: ['general'] })) }), /maxChildrenPerNode/)
  assert.equal(svc.store.getNode(tid, 'T0.1').status, JSON.parse(before).status, '校验失败不得把旧子节点标 replaced')
  assert.equal(JSON.stringify(svc.store.getNode(tid, 'T0.1')), before)
  assert.equal(Number(svc.store.get('tasks', tid).replanCount ?? 0), countBefore, '失败重规划不计 replanCount')
})

test('service: 子节点恢复成功后旧聚合失效并重新聚合最新结果', async () => {
  const svc = makeService()
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [
    { goal: 'a', task_type: 'general', capability: ['general'] },
    { goal: 'b', task_type: 'general', capability: ['general'] }
  ] })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'complete', resultValue: { part: 1 } })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.2'), status: 'failed', failureType: 'TRANSIENT' })
  svc.store.append('attempts', { id: 'att-b-transient', taskId: tid, nodeId: 'T0.2', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'error', reason: 'timeout', failureType: 'TRANSIENT', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  await svc.executeTree(tid, null, {})
  let root = svc.store.getNode(tid, 'T0')
  assert.equal(root.status, 'complete')
  assert.ok(!JSON.stringify(root.resultValue).includes('T0.2'), '初始聚合只有成功子节点 A')
  svc.executeOneNode = async (task, node) => {
    svc.store.update('nodes', { ...svc.store.getNode(task.id, node.id), status: 'complete', resultValue: { part: 2 } })
    return { nodeId: node.id, status: 'complete', cost: 0, usage: { input: 0, output: 0, cached: 0 }, latencyMs: 1 }
  }
  const r = await svc.recover({ task_id: tid, node_id: 'T0.2' }, null)
  assert.equal(r.succeeded, true)
  root = svc.store.getNode(tid, 'T0')
  assert.equal(root.status, 'decomposed', '子节点恢复成功使旧聚合失效')
  assert.equal(root.resultValue, null)
  await svc.executeTree(tid, null, {})
  root = svc.store.getNode(tid, 'T0')
  assert.equal(root.status, 'complete')
  assert.ok(JSON.stringify(root.resultValue).includes('T0.2'), '重新聚合应包含恢复后的 T0.2 产出')
})

test('service: settlePolicy 仅 succeeded；重复不重复采样；reset 清除路由权重', async () => {
  const svc = makeService()
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: 'a', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'complete', quality: { overall: 0.9 }, finalModel: 'deepseek-v4-flash' })
  svc.store.append('attempts', { id: 'att-policy', taskId: tid, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'complete', fromCache: false, precheck: false, cost: 0.001, latencyMs: 5 })
  svc.store.update('tasks', { ...svc.store.get('tasks', tid), status: 'failed' })
  const failed = svc.settlePolicy({ task_id: tid })
  assert.equal(failed.skipped, true)
  assert.equal(failed.policyId, null)
  assert.equal(svc.store.query('policies', () => true).length, 0, '失败任务不得生成 active 策略')
  svc.store.update('tasks', { ...svc.store.get('tasks', tid), status: 'succeeded' })
  const a = svc.settlePolicy({ task_id: tid })
  assert.ok(a.policyId)
  const samplesBefore = svc.store.load('routing_samples').length
  const b = svc.settlePolicy({ task_id: tid })
  assert.equal(b.skipped, true)
  assert.equal(svc.store.load('routing_samples').length, samplesBefore, '重复 settle 不重复采样')
  svc.setRoutingWeights('balanced', { q: 0.6, s: 0.4, r: 0.1, c: 0.3, l: 0.2, f: 0.05 }, 'test')
  assert.ok(fs.existsSync(svc.routingWeightsFile()))
  await svc.resetState()
  assert.equal(svc._routingWeightsFor('balanced'), null)
  assert.equal(fs.existsSync(svc.routingWeightsFile()), false)
})

test('service: max-tokens 拆解被 maxTotalNodes 预检拦下 → ESCALATE 交互（不再 decompose 静默）', async () => {
  const svc = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-split-cap-'), modelsFile: null, maxTotalNodes: 3 })
  let llmCalls = 0
  const llm = { stream: () => { llmCalls += 1; return (async function* () { yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: 'completed' } })() } }
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: 'capped', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.1, capability: ['general'] } }, null)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: 'a', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: 'finish: max-tokens' })
  svc.store.append('attempts', { id: 'att-cap', taskId: tid, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'max-tokens', failureType: 'CONTEXT_FAILURE', reason: 'finish: max-tokens', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  const r = await svc.recover({ task_id: tid, node_id: 'T0.1' }, null)
  assert.equal(r.action, 'escalate')
  assert.notEqual(r.succeeded, true)
  assert.equal(llmCalls, 0, '预检拦下时不应发 planner 调用')
  assert.ok(svc.store.query('interactions', (i) => i.taskId === tid).length >= 1, '应建 ESCALATION 交互')
  assert.match(String(svc.store.getNode(tid, 'T0.1').failureReason), /maxTotalNodes|max-tokens|node T0\.1/)
})

test('service: approveCritical 内层操作失败不消耗请求、不记 approval PASS', async () => {
  const svc = makeService()
  svc.store.append('intents', { id: 'int-bad-approve', kind: 'intent', status: 'open', eventKind: 'approval.requested', action: 'approve:lift', facts: { pendingOp: { op: 'lift', args: { task_id: 'missing-task', node_id: 'x', reason: 'test' } } }, createdAt: new Date().toISOString() })
  const r = await svc.approveCritical('int-bad-approve', { by: 'test' }, null)
  assert.equal(r.ok, false)
  assert.equal(r.approved, false)
  const req = svc.store.query('intents', (i) => i.id === 'int-bad-approve')[0]
  assert.equal(req.status, 'open', '失败不得消耗请求')
  assert.ok(!svc.ledgerRows().some((g) => g.kind === 'approval' && String(g.detail).includes('int-bad-approve')), '失败不记 approval PASS')
  const ui = fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8')
  assert.ok(ui.includes("apiStrict('/api/organization'"), '组织待办/批准 UI 应使用 apiStrict，不能把 400 当成功')
  for (const marker of ["apiStrict('/api/tune'", "apiStrict('/api/executor-fallback'", "apiStrict('/api/models/refresh'", "apiStrict('/api/models/"]) assert.ok(ui.includes(marker), '模型/自优化写请求应使用 apiStrict: ' + marker)
})

test('service: l0Api run 未传 input 回退 sampleInput；CLI l0 run 支持样例与显式 JSON', async () => {
  const svc = makeService()
  const added = await svc.l0Api('add', { name: '样例数组计数', code: 'function run(input){ if(!Array.isArray(input)) throw new Error("needs-array"); return { n: input.length } }', sampleInput: ['a'], sampleOutput: { n: 1 } })
  const id = added.capability.id
  const r = await svc.l0Api('run', { id })
  assert.deepEqual(r.output, { n: 1 }, '未传 input 时使用入库 sampleInput')
  const { createCommandHandlers } = await import('../lib/cli.js')
  const h = createCommandHandlers(svc, {})
  const sample = await h.l0('run ' + id)
  assert.equal(sample.kind, 'success')
  assert.match(sample.text, /"n":1/)
  const explicit = await h.l0('run ' + id + ' ["a","b"]')
  assert.equal(explicit.kind, 'success')
  assert.match(explicit.text, /"n":2/)
  const bad = await h.l0('run ' + id + ' {bad')
  assert.equal(bad.kind, 'error')
})

test('service/ui: 评测质量按能力写 eval_quality，矩阵不把静态 profiles 当实测；measured 重启后保留', async () => {
  const svc = makeService()
  svc.evalCaseSubtask = async (model, c, cap, subId) => ({
    caseId: subId, status: 'complete', cost: 0.001, latencyMs: 1, usage: { input: 1, output: 1, cached: 0 },
    quality: cap === 'classification' ? { overall: 0.575, hardFails: [] } : null,
    dims: null, capability: cap, selfConfidence: 0.9, missing: []
  })
  const out = await svc.evaluate({ cases: [
    { id: 'c1', input: 'x', capability: ['classification'], task_type: 'classification' },
    { id: 'c2', input: 'y', capability: ['document_analysis'], task_type: 'document_analysis' }
  ], models: ['deepseek-v4-flash'], task_type: 'classification' }, null)
  const m = svc.model('deepseek-v4-flash')
  assert.equal(m.eval_quality.classification, 0.575, '按 capability 写真实评测质量，而非只写 task_type')
  assert.equal(m.eval_quality.document_analysis, null, '无成功质量能力记 null，覆盖静态基准')
  assert.ok(m.measured.includes('classification'))
  const port = 18993
  const ui = createUiServer(svc, { port })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    const payload = await (await fetch(`http://127.0.0.1:${port}/api/matrix`)).json()
    const row = payload.models.find((x) => x.id === 'deepseek-v4-flash')
    assert.equal(row.qualityByCap.classification, 0.575, '矩阵能力质量应显示本轮真实评测值，不是静态 0.92')
    assert.equal(row.qualityByCap.document_analysis, null, '成功率/分维登记 measured 不足以把静态 profiles 当质量实测')
  } finally { ui.stop() }
  const svc2 = new CortexService(makeContext(), { stateDir: svc.stateDir, modelsFile: null })
  const m2 = svc2.model('deepseek-v4-flash')
  assert.equal(m2.eval_quality.classification, 0.575, 'eval_quality 跨重启恢复')
  assert.ok(m2.measured.includes('classification'), 'measured 能力集合跨重启恢复')
})

test('service: DECOMPOSE 恢复规划失败不预写 replaced；孤立 replaced 叶子 finalize 不假成功', async () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: 'g', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['general'] } }, parent)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: '子', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'failed', failureType: 'UNKNOWN_FAILURE' })
  svc.store.append('attempts', { id: 'att-dec-fail', taskId: tid, nodeId: 'T0.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'error', failureType: 'UNKNOWN_FAILURE', reason: 'boom', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  // 无 llm → planAgent 抛错；旧实现已先把节点写 replaced → finalize 当通过
  await svc.finishPipeline(tid, null)
  const node = svc.store.getNode(tid, 'T0.1')
  assert.equal(node.status, 'failed', '规划失败保持 failed，不能写 replaced')
  assert.equal(svc.store.children(tid, 'T0.1').length, 0)
  assert.notEqual(svc.store.get('tasks', tid).status, 'succeeded', 'DECOMPOSE 失败不得被 finalize 当通过')
  // 防御性：遗留的孤立 replaced 叶子（0 子节点）不得算通过
  const s2 = await svc.startTask({ goal: 'g2', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['general'] } }, parent)
  svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: '子2', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(s2.taskId, 'T0.1'), status: 'replaced' })
  await svc.review({ task_id: s2.taskId, decisions: [{ node_id: 'T0', status: 'complete', next_action: 'accept', reason_code: 'root', confidence: 0.9 }] }, null)
  assert.notEqual(svc.store.get('tasks', s2.taskId).status, 'succeeded', 'review 同样不能把孤立 replaced 叶子算通过')
  svc.finalizeForcedTask(s2.taskId)
  assert.equal(svc.store.get('tasks', s2.taskId).status, 'failed', '孤立 replaced 叶子不能冒充成功')
})

test('service: finishPipeline 在 autoSplit 部分失败后继续下一轮恢复新子节点', async () => {
  const svc = makeService()
  const parent = { session: { id: 's1', header: {} }, options: {} }
  const started = await svc.startTask({ goal: '部分失败', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['general'] } }, parent)
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: '子', task_type: 'general', capability: ['general'] }] })
  svc.store.update('nodes', { ...svc.store.getNode(tid, 'T0.1'), status: 'failed', failureType: 'CONTEXT_FAILURE' })
  const calls = []
  svc.recover = async (args) => {
    calls.push(args.node_id)
    if (args.node_id === 'T0.1') {
      svc.store.append('nodes', { id: 'T0.1.1', taskId: tid, parentId: 'T0.1', path: 'T0.1.1', depth: 2, type: 'executor', status: 'failed', goal: '小', taskType: 'general', quality_requirement: 0.85, risk: 0.2 })
      const p = svc.store.getNode(tid, 'T0.1')
      svc.store.update('nodes', { ...p, status: 'decomposed', type: 'planning' })
      return { taskId: tid, nodeId: 'T0.1', action: 'decompose', succeeded: false, autoSplit: { executed: true } }
    }
    return { taskId: tid, nodeId: args.node_id, action: 'retry', succeeded: true }
  }
  let executed = 0
  svc.executeTree = async () => { executed += 1 }
  svc.review = async () => ({ decisions: [{ node_id: 'T0.1.1', status: 'complete' }] })
  const out = await svc.finishPipeline(tid, null)
  assert.ok(out.rounds >= 2, 'autoSplit 已实际执行后应进入下一轮，而不是立即 break')
  assert.ok(calls.includes('T0.1.1'), '新失败子节点应被恢复环 recover')
  assert.ok(executed >= 1)
})

test('service: repeat_vote 全部 max-tokens → 节点 failureType=CONTEXT_FAILURE（不是 QUALITY_FAILURE）', async () => {
  const svc = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-multivote-max-'), modelsFile: null })
  const llm = { stream: () => (async function* () { yield { type: 'text-delta', text: '{"result":"cut' }; yield { type: 'finish', reason: 'max-tokens' } })() }
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: '多投票上限', profile: { task_type: 'evaluation', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.2, capability: ['general'] } })
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: '评测子任务', task_type: 'evaluation', capability: ['general'] }] })
  // 直接验证本轮多投票写回的分类；避免额外 planner 调用干扰（无可用规划输出）
  svc.splitOverflowIntoSubtasks = async () => ({ ok: false, skipped: 'test' })
  await svc.executeTree(tid, null, {})
  const n = svc.store.getNode(tid, 'T0.1')
  assert.equal(n.status, 'failed')
  assert.equal(n.failureType, 'CONTEXT_FAILURE', '多投票失败必须保留 CONTEXT_FAILURE，才能走 max-tokens 自动拆解')
  assert.equal(svc.store.children(tid, 'T0.1').length, 0, '测试桩未拆解，节点保持可见失败')
})

test('service: 运行时 maxDepth 生效——深度上限的 CONTEXT_FAILURE 不再发 planner 调用，转 ESCALATE 交互', async () => {
  const svc = new CortexService(makeContext(), { stateDir: mkTmpDir('cortex-depth-limit-'), modelsFile: null, maxDepth: 2 })
  let llmCalls = 0
  const llm = { stream: () => { llmCalls += 1; return (async function* () { yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: 'completed' } })() } }
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const started = await svc.startTask({ goal: '深度边界', profile: { task_type: 'general', domain: 'general', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.1, capability: ['general'] } })
  const tid = started.taskId
  svc.decompose({ task_id: tid, parent_id: 'T0', children: [{ goal: '中层', task_type: 'general', capability: ['general'] }] })
  svc.decompose({ task_id: tid, parent_id: 'T0.1', children: [{ goal: '深度叶子', task_type: 'general', capability: ['general'] }] })
  const leaf = svc.store.getNode(tid, 'T0.1.1')
  svc.store.update('nodes', { ...leaf, status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: 'finish: max-tokens' })
  svc.store.append('attempts', { id: 'att-depth-max', taskId: tid, nodeId: 'T0.1.1', model: 'deepseek-v4-flash', tier: 'L1', status: 'failed', stopReason: 'max-tokens', failureType: 'CONTEXT_FAILURE', reason: 'finish: max-tokens', cost: 0.001, multi: false, repeat: false, voteIndex: 0 })
  const r = await svc.recover({ task_id: tid, node_id: 'T0.1.1' }, null)
  assert.equal(r.action, 'escalate')
  assert.notEqual(r.succeeded, true)
  assert.equal(llmCalls, 0, '深度已满不应先发 planner 调用再失败')
  assert.ok(svc.store.query('interactions', (i) => i.taskId === tid).length >= 1, '应生成人工升级交互')
})

test('service: 评测用例能力自动判断——省略 capability 时调用 infer 并回写 capabilityInferred', async () => {
  const svc = makeService()
  const llm = fakeLlm([JSON.stringify({ capabilities: ['summarization'] })])
  svc.ctx = makeContext({ get: (n) => (n === 'llm' ? llm : undefined) })
  const r = await svc.evalCasesApi('add', { input: '总结一段文章', goal: '输出摘要' })
  assert.deepEqual(r.case.capability, ['summarization'])
  assert.equal(r.case.capabilityInferred, true)
  assert.equal(r.case.task_type, 'summarization')
  const ui = fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8')
  assert.ok(ui.includes('...(cap?{capability:[cap],task_type:caplessType(cap)}:{})'), '页面自动能力选项不得再固定发送 general')
})
