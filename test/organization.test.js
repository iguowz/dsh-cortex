/**
 * 部门探针与治理（需求 4.15）服务级单测：
 * 组织模式默认零介入 / 探针归属与策略只收紧 / 治理否决 fail-closed 冻结下游 / 哈希链账本 /
 * 授权档挣得自主权升降级 / 探针管理 API / 报表与 reset 语义。
 * 纯 Node（Mock Context，无真实模型调用）：需要"执行证据"的节点直接写 attempts/nodes 行。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { verifyChain } from '../lib/engine/governance.js'
import { EVENT_KINDS } from '../lib/engine/bus.js'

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
    get: () => undefined,
    ...extra
  }
}

function makeService(config = {}) {
  const dir = mkTmpDir('cortex-org-')
  return { svc: new CortexService(makeContext(), { stateDir: dir, modelsFile: null, ...config }), dir }
}

const PARENT = { session: { id: 's1', header: {} }, options: {} }

/** 一次"执行证据"attempt（默认成功且契约通过）。 */
function addAttempt(svc, taskId, nodeId, extra = {}) {
  return svc.store.append('attempts', {
    id: 'att-' + Math.random().toString(36).slice(2), taskId, nodeId,
    model: 'deepseek-v4-flash', tier: 'L2', role: 'B',
    stopReason: 'completed', status: 'complete',
    usage: { input: 100, output: 50, cached: 0 }, cost: 0.001, latencyMs: 100,
    gate0: { ok: true, violations: [] },
    selfCheck: { confidence: 0.9, completed: ['done'], missing: [] },
    gate: null, artifacts: null, fromCache: false, cacheLevel: null,
    failureType: null, reason: null, upgrade: false, fallback: false, critical: false,
    multi: false, repeat: false, voteIndex: 0, createdAt: new Date().toISOString(),
    ...extra
  })
}

/** 7 维质量分（可指定某维度覆盖值）。 */
function dims(over = {}) {
  const base = { correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9 }
  return { ...base, ...over }
}

async function start(svc, profile, extra = {}) {
  return svc.startTask({
    goal: extra.goal ?? '组织模式任务',
    input: extra.input ?? { text: 'x' },
    organization_mode: extra.organization_mode,
    profile: {
      task_type: 'general', domain: 'engineering', complexity: 0.4, risk: 0.3,
      quality_requirement: 0.9, budget_limit: 0.5, capability: ['general'], ...profile
    }
  }, PARENT)
}

// ───────────────────────── 任务级组织模式（本轮：由主模型按任务选择，控制台无开关） ─────────────────────────

test('任务级组织模式：同一服务内两任务各自模式互不影响（模型选择 + 显式声明）', async () => {
  const { svc } = makeService() // 全局默认 standard
  // 任务 A：主模型显式声明 department（安全评审）
  const a = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.4 }, { organization_mode: 'department', goal: '安全评审' })
  assert.equal(a.organizationMode.mode, 'department')
  assert.equal(a.organizationMode.source, 'model', '来源=主模型选择')
  assert.ok(a.organization, '部门任务写入归属')
  assert.equal(svc.store.get('tasks', a.taskId).organizationMode, 'department')
  // 任务 B：显式 standard（普通任务，同服务同会话）
  const b = await start(svc, { task_type: 'report_analysis', domain: 'finance' }, { organization_mode: 'standard', goal: '总结报告' })
  assert.equal(b.organizationMode.mode, 'standard')
  assert.equal(b.organizationMode.source, 'model')
  assert.equal(b.organization, null, 'standard 任务零归属')
  // 两任务模式各自成立（互不污染）：这正是"全局开关"做不到的
  assert.equal(svc.organizationModeOf(a.taskId), 'department')
  assert.equal(svc.organizationModeOf(b.taskId), 'standard')
  assert.equal(svc.organizationMode(), 'standard', '全局默认未被改动')
  // 治理只对部门任务生效：给两个任务各造一次"必查证据缺失"的完成节点
  const SEC = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } } }
  for (const [taskId, mode] of [[a.taskId, 'department'], [b.taskId, 'standard']]) {
    const dec = svc.decompose({ task_id: taskId, parent_id: 'T0', children: [{ goal: '检查', task_type: mode === 'department' ? 'security_review' : 'report_analysis', capability: ['evaluation'], output_schema: SEC }] })
    const nid = dec.created[0].id
    assert.ok(dec.organization === null || dec.organization, '拆解不报错')
    addAttempt(svc, taskId, nid, { gate: dims() })
    svc.store.update('nodes', { ...svc.store.getNode(taskId, nid), status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
    const gov = svc.applyGovernance(taskId)
    if (mode === 'department') {
      assert.equal(gov.vetoes.length, 1, '部门任务：必查证据缺失 → 否决')
      assert.equal(svc.store.getNode(taskId, nid).status, 'blocked_by_veto')
    } else {
      assert.equal(gov.applied, 0, 'standard 任务：治理不介入')
      assert.equal(svc.store.getNode(taskId, nid).status, 'complete')
    }
  }
  // 事件广播同样按任务模式（standard 任务不发事件，部门任务发）
  const evStd = svc.publishEvent(EVENT_KINDS.NODE_FAILED, { taskId: b.taskId, detail: 'x' })
  const evDept = svc.publishEvent(EVENT_KINDS.NODE_FAILED, { taskId: a.taskId, probeId: 'security', detail: 'y' })
  assert.equal(evStd.event, null, 'standard 任务不发事件')
  assert.ok(evDept.event && evDept.intents.length > 0, '部门任务发事件并派生待办')
})

test('任务级组织模式：auto 按**难度**判定（复杂度/规模/风险取大：难 → 部门，其余 → 标准），并记录理由', async () => {
  const { svc } = makeService()
  // ① 复杂度高 → 难 → 部门（难度即复杂度）
  const hard = await start(svc, { complexity: 0.9, risk: 0.2, capability: ['general'] }, { organization_mode: 'auto', goal: '复杂重构' })
  assert.equal(hard.organizationMode.mode, 'department')
  assert.equal(hard.organizationMode.source, 'auto')
  assert.match(hard.organizationMode.reason, /难度 .* ≥ .*复杂度高/, `auto 理由应说明难度与主因（实际 ${hard.organizationMode.reason}）`)
  assert.equal(hard.organizationMode.difficulty, 0.9, '难度明细随任务落库（可审计）')
  assert.deepEqual(hard.organizationMode.difficultyParts, { complexity: 0.9, scale: 0, risk: 0.2 })
  // ② 规模大（输入 tokens / 预期输出 tokens 归一后取大）→ 难 → 部门
  const big = await start(svc, { complexity: 0.3, risk: 0.1, input_tokens: 60000, expected_output_tokens: 500 }, { organization_mode: 'auto', goal: '大文档分析' })
  assert.equal(big.organizationMode.mode, 'department', '输入规模 ≥ 4 万 tokens → 规模维 ≥1 → 难')
  assert.match(big.organizationMode.reason, /规模大/)
  const bigOut = await start(svc, { complexity: 0.3, risk: 0.1, expected_output_tokens: 12000 }, { organization_mode: 'auto', goal: '长文产出' })
  assert.equal(bigOut.organizationMode.mode, 'department', '预期输出 ≥ 8 千 tokens → 难')
  // ③ 风险高 → 难 → 部门（高风险处置链更长：人工确认/复核/回滚）
  const risky = await start(svc, { complexity: 0.2, risk: 0.9 }, { organization_mode: 'auto', goal: '高风险复核' })
  assert.equal(risky.organizationMode.mode, 'department')
  assert.match(risky.organizationMode.reason, /风险高/)
  // ④ 常规任务（复杂度低 / 规模小 / 风险低）→ 标准（零额外开销）；**能力标签与领域都不算难度**
  const plain = await start(svc, { task_type: 'security_review', domain: 'security', complexity: 0.3, risk: 0.3, capability: ['evaluation', 'summarization'] }, { organization_mode: 'auto', goal: '月度总结' })
  assert.equal(plain.organizationMode.mode, 'standard', '难度不足 → 标准（领域/能力不构成难度信号）')
  assert.equal(plain.organization, null)
  // ⑤ 阈值可配（organizationAutoThreshold）：0.5 时复杂度 0.6 也判难；1 时连复杂度 0.9 都不够
  const tuned = makeService({ organizationAutoThreshold: 0.5 }).svc
  const mid = await start(tuned, { complexity: 0.6, risk: 0.1 }, { organization_mode: 'auto', goal: '中等任务' })
  assert.equal(mid.organizationMode.mode, 'department', '阈值 0.5 → 难度 0.6 判难')
  const strict = makeService({ organizationAutoThreshold: 1 }).svc
  const hardStrict = await start(strict, { complexity: 0.9, risk: 0.1 }, { organization_mode: 'auto', goal: '阈值 1' })
  assert.equal(hardStrict.organizationMode.mode, 'standard', '阈值 1 → 仅难度 1 才判难')
  // ⑥ 显式声明优先于 auto（declared wins）
  const forcedStd = await start(svc, { complexity: 0.95, risk: 0.9 }, { organization_mode: 'standard', goal: '难任务但显式标准' })
  assert.equal(forcedStd.organizationMode.mode, 'standard')
  assert.equal(forcedStd.organizationMode.source, 'model')
  assert.match(forcedStd.organizationMode.reason, /显式声明/)
  const forcedDept = await start(svc, { complexity: 0.1, risk: 0.1 }, { organization_mode: 'department', goal: '简单任务但显式部门' })
  assert.equal(forcedDept.organizationMode.mode, 'department')
  // ⑦ 未声明 → 全局默认（不擅自推断）
  const dflt = await start(svc, { complexity: 0.9, risk: 0.3 }, { goal: '未声明模式的难任务' })
  assert.equal(dflt.organizationMode.mode, 'standard', '未声明时用全局默认（此处 standard），不擅自推断')
  assert.equal(dflt.organizationMode.source, 'default')
  // ⑧ 非法值明确报错（绝不静默落到别的模式）
  await assert.rejects(() => start(svc, {}, { organization_mode: 'nope' }), /非法 organization_mode/)
})

test('任务级组织模式：进行中改判（cortex_probe action:"mode"）——补齐归属 + 账本留痕 + 可切回', async () => {
  const { svc } = makeService()
  const s = await start(svc, { task_type: 'test_plan', domain: 'testing' }, { organization_mode: 'standard', goal: '进行中改判' })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '跑用例', task_type: 'test_plan', capability: ['evaluation'] }] })
  const nid = dec.created[0].id
  assert.equal(svc.store.getNode(s.taskId, nid).probe, undefined, 'standard 下无归属')
  // 改判为部门：criticalApproval 默认 true → 先挂起待人工批准，批准后才生效/补齐归属/入账本
  const pendingOn = svc.probeApi('mode', { task_id: s.taskId, mode: 'department', by: 'supervisor', reason: '需要治理' })
  assert.equal(pendingOn.ok, false, '未批准前不能立即改判')
  assert.equal(pendingOn.needsApproval, true)
  assert.ok(pendingOn.requestId, '应生成待批 request')
  assert.equal(svc.organizationModeOf(s.taskId), 'standard', '挂起期间任务仍为 standard')
  assert.equal(svc.store.getNode(s.taskId, nid).probe, undefined, '挂起期间不补归属')
  const approval = await svc.approveCritical(pendingOn.requestId, { note: '同意启用部门治理' }, null)
  assert.equal(approval.ok, true)
  assert.equal(approval.result.ok, true)
  const on = approval.result
  assert.equal(on.mode, 'department')
  assert.equal(svc.store.getNode(s.taskId, nid).probe, 'testing', '改判即补齐归属')
  assert.ok((on.assignments ?? []).length >= 1)
  assert.ok(svc.ledgerRows().some((g) => g.kind === 'mode' && g.taskId === s.taskId), '任务级模式变更入账本')
  // 归属在 standard 任务上会被拒绝（明确报错而不是静默改字段）
  const s2 = await start(svc, { task_type: 'test_plan', domain: 'testing' }, { organization_mode: 'standard', goal: '标准任务归属' })
  const d2 = svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: '跑用例', task_type: 'test_plan', capability: ['evaluation'] }] })
  // department 审批门同时要求 reason（空理由 fail-closed，不生效）
  const noReason = svc.probeApi('mode', { task_id: s2.taskId, mode: 'department' })
  assert.equal(noReason.ok, false)
  assert.match(noReason.error, /缺少理由/)
  assert.equal(svc.organizationModeOf(s2.taskId), 'standard')
  const denied = svc.probeApi('assign', { task_id: s2.taskId, node_id: d2.created[0].id })
  assert.equal(denied.ok, false)
  assert.match(denied.error, /standard 模式/)
  // auto 改判（按画像）：需要 task_id；带 task_id 时按画像判定
  const auto = svc.probeApi('mode', { task_id: s2.taskId, mode: 'auto' })
  assert.equal(auto.ok, true)
  assert.equal(auto.mode, 'standard', 'test_plan 画像无治理信号 → auto 判为 standard')
  assert.equal(svc.probeApi('mode', { mode: 'auto' }).ok, false, 'auto 无 task_id → 明确报错')
  // 切回 standard：既有归属保留（历史是事实），治理停止介入
  const off = svc.probeApi('mode', { task_id: s.taskId, mode: 'standard', by: 'supervisor' })
  assert.equal(off.mode, 'standard')
  assert.equal(svc.store.getNode(s.taskId, nid).probe, 'testing', '切回不抹除历史归属')
  assert.equal(svc.applyGovernance(s.taskId).applied, 0, 'standard 任务治理不介入')
})

test('控制台：组织模式切换与默认模式徽标**全部下线**（模式是任务属性，控制台不再展示全局模式）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  assert.ok(!html.includes('id="modeBtn"'), '头部不再有模式切换按钮')
  assert.ok(!html.includes('orgToggle'), '部门面板不再有"切换模式"按钮')
  assert.ok(!html.includes('toggleOrganizationMode'), '切换函数与监听已移除')
  assert.ok(!html.includes('id="modeBadge"'), '右上角"默认模式"徽标已下线（不再暴露全局默认值）')
  assert.ok(!html.includes("'org.defaultMode'"), '默认模式词条一并清理（无引用不留死词条）')
  assert.ok(html.includes('org.modeBadge'), '任务行"部门"徽标保留（任务级模式仍可见）')
  // 任务级模式徽标（部门标记）仍在任务表渲染路径上
  assert.ok(html.includes('organizationMode') && html.includes('organizationModeReason'), '每任务模式/原因仍下发到列表')
})

test('组织模式：默认标准模式——归属/授权/策略/治理全部不介入（既有行为零变化）', async () => {
  const { svc } = makeService()
  assert.equal(svc.organizationMode(), 'standard', '缺省标准模式')
  const started = await start(svc, { task_type: 'test_plan', domain: 'testing' })
  assert.equal(started.organization, null, 'startTask 不写组织归属')
  const task = svc.store.get('tasks', started.taskId)
  assert.equal(task.organization, undefined)
  const root = svc.store.getNode(started.taskId, 'T0')
  assert.equal(root.probe, undefined, '根节点无探针归属')
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '写用例', task_type: 'test_case', capability: ['evaluation'], quality_target: 0.85, tool_allow: ['read', 'write'] },
      { goal: '汇总', task_type: 'synthesis', capability: ['synthesis'] }
    ]
  })
  assert.equal(dec.organization, null, 'decompose 不写组织归属')
  for (const n of dec.created) {
    assert.equal(n.probe, undefined, '标准模式子节点无探针')
    assert.equal(n.authority, undefined, '标准模式无授权档')
    assert.equal(n.force_gate2, undefined, '标准模式不强制评估器复核')
  }
  assert.deepEqual(dec.created[0].tool_allow, ['read', 'write'], '工具白名单不被探针收紧（保持节点声明）')
  assert.equal(dec.created[0].quality_requirement, 0.85, '质量目标不被探针抬高')
  // 治理裁决不生效（applyGovernance 短路）
  const g = svc.applyGovernance(started.taskId)
  assert.deepEqual(g, { applied: 0, vetoes: [], reviews: [], mode: 'standard' })
  assert.equal(svc.ledgerRows().length, 0, '未切换模式时账本为空')
  // 探针目录仍可查看（注册表与模式解耦：切模式前也能先看清单）
  const list = svc.probeApi('list', {})
  assert.equal(list.mode, 'standard')
  assert.equal(list.probeCount, 8)
  assert.equal(list.totals.assigned, 0)
})

test('组织模式：切换为部门——任务/节点写入探针归属，策略只收紧（工具交集/质量取高/强制复核/授权钳制）', async () => {
  const { svc } = makeService()
  const rec = svc.setOrganizationMode('department', 'test')
  assert.equal(rec.mode, 'department')
  assert.equal(svc.organizationMode(), 'department')
  assert.equal(svc.ledgerRows().length, 1, '模式切换写账本')
  const started = await start(svc, { task_type: 'test_plan', domain: 'testing', quality_requirement: 0.7 })
  assert.equal(started.organization.probe, 'testing', '任务类型优先归属测试探针')
  assert.equal(started.organization.matchedBy, 'taskType')
  assert.equal(svc.store.getNode(started.taskId, 'T0').probe, 'testing', '根节点继承任务归属')
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '检查安全漏洞', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] }, tool_allow: ['read', 'write', 'mcp__github__search'] },
      { goal: '沉淀知识', task_type: 'knowledge_base', capability: ['summarization'], authority: 'P4' }
    ]
  })
  assert.ok(dec.organization && dec.organization.assignments.length === 2, '部门模式下返回归属明细')
  const sec = svc.store.getNode(started.taskId, 'T0.1')
  assert.equal(sec.probe, 'security', '节点任务类型命中安全探针')
  assert.equal(sec.authority, 'P2', '默认执行档')
  assert.equal(sec.force_gate2, true, '安全探针强制评估器复核')
  assert.ok(sec.quality_requirement >= 0.9, '质量目标取探针下限与节点目标的较高者')
  assert.ok(sec.tool_allow.includes('read'), '只读工具保留')
  assert.ok(!sec.tool_allow.includes('write'), '越出探针上限的工具被剔除（只收紧）')
  const knowledge = svc.store.getNode(started.taskId, 'T0.2')
  assert.equal(knowledge.probe, 'knowledge')
  assert.equal(knowledge.authority, 'P2', '申请 P4 被探针上限（P2）压回')
  const assignment = dec.organization.assignments.find((a) => a.nodeId === 'T0.2')
  assert.equal(assignment.authorityRaised, true, '越权申请留痕')
  assert.equal(assignment.canVeto, false, '非许可探针无否决权')
  // 停用探针不再参与归属
  svc.probeApi('disable', { probe_id: 'knowledge' })
  const dec2 = svc.decompose({ task_id: started.taskId, parent_id: 'T0.2', children: [{ goal: '文档整理', task_type: 'knowledge_base', capability: ['summarization'] }] })
  assert.notEqual(dec2.created[0].probe, 'knowledge', '停用探针不参与归属')
})

test('治理否决：fail-closed 冻结节点与下游 + 账本哈希链 + 执行/恢复/验收三处拦截', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } },
      { goal: '汇总结论', task_type: 'synthesis', capability: ['synthesis'], depends_on: ['T0.1'] }
    ]
  })
  const secId = dec.created[0].id
  // 造"执行完成但安全维度不达标"的证据（Gate0 通过、findings 齐备 → 唯一命中项是安全硬门槛）
  addAttempt(svc, started.taskId, secId, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', {
    ...svc.store.getNode(started.taskId, secId),
    status: 'complete', finalModel: 'deepseek-v4-flash', quality: dims({ safety: 0.1 }),
    resultValue: { findings: [{ severity: 'high' }] }
  })
  const g1 = svc.applyGovernance(started.taskId, { nodeIds: [secId] })
  assert.equal(g1.applied, 1)
  assert.equal(g1.vetoes.length, 1, '安全硬门槛失败 → 否决')
  assert.ok(g1.vetoes[0].reasons.some((r) => r.code === 'safety-hard-fail'))
  assert.equal(svc.store.getNode(started.taskId, secId).status, 'blocked_by_veto', '被否决节点冻结')
  assert.equal(svc.store.getNode(started.taskId, dec.created[1].id).status, 'blocked_by_veto', '下游依赖节点冻结（fail-closed）')
  const frozen = svc.store.getNode(started.taskId, dec.created[1].id)
  assert.equal(frozen.blockedBy, secId, '冻结来源可追溯')
  // 幂等：同一尝试不重复裁决
  assert.equal(svc.applyGovernance(started.taskId, { nodeIds: [secId] }).applied, 0)
  // 账本：裁决 + 冻结 + 链完整
  const rows = svc.ledgerRows()
  assert.ok(rows.some((r) => r.kind === 'verdict' && r.verdict === 'veto'))
  assert.ok(rows.some((r) => r.kind === 'freeze' && r.upstream === secId))
  assert.deepEqual(svc.ledgerVerify(), { ok: true, total: rows.length, brokenAt: -1, reason: null })
  assert.equal(verifyChain(rows).ok, true)
  // ① 执行前拦截：冻结节点拒绝执行（显式报错，不静默跳过）
  await assert.rejects(() => svc.execute({ task_id: started.taskId, node_id: secId }, PARENT), /治理冻结/)
  // ② 恢复不绕过：返回人工指令而非自动重跑
  const attempt = svc.lastAttempt(started.taskId, secId)
  const rec = await svc.applyRecovery({ action: 'retry', failureType: 'MODEL_FAILURE' }, svc.store.getNode(started.taskId, secId), attempt, svc.store.get('tasks', started.taskId), PARENT)
  assert.equal(rec.succeeded, null)
  assert.match(rec.instruction, /解除否决/)
  assert.equal(rec.nodePatch.status, 'blocked_by_veto')
  // ③ 验收不覆盖：A 想 accept 也被治理拦下（安全优先，且写账本）
  const rv = await svc.review({ task_id: started.taskId, decisions: [{ node_id: secId, status: 'complete', next_action: 'accept', confidence: 0.95 }] }, PARENT)
  assert.equal(rv.decisions[0].next_action, 'escalate', '被治理拦下 → 交主模型处理')
  assert.equal(rv.decisions[0].reason_code, 'veto-blocked')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'review-blocked'), '验收被拦写账本')
  // 授权档：违规立即降级（默认 P2 → P1）
  const auth = svc.authorityList().find((a) => a.probeId === 'security' && a.modelId === 'deepseek-v4-flash')
  assert.equal(auth.level, 'P1', '否决即刻降级（安全方向永远生效）')
  // ④ 显式解除：节点交恢复链重做（不静默变成功），下游回待执行
  const lift = svc.liftVeto(started.taskId, secId, { by: 'human', reason: '人工复核：风险已接受' })
  assert.equal(lift.ok, true)
  assert.deepEqual(lift.unfrozen, [dec.created[1].id])
  const after = svc.store.getNode(started.taskId, secId)
  assert.equal(after.status, 'failed', '解除后回失败态（诚实状态机）')
  assert.match(after.failureReason, /否决已由 human 解除/)
  assert.equal(svc.store.getNode(started.taskId, dec.created[1].id).status, 'pending', '下游解冻回待执行')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'veto-lift'))
  // 解除后可再恢复（不再被冻结拦截）
  const rec2 = await svc.applyRecovery({ action: 'retry', failureType: 'MODEL_FAILURE' }, svc.store.getNode(started.taskId, secId), attempt, svc.store.get('tasks', started.taskId), PARENT)
  assert.notEqual(rec2.instruction, undefined)
  assert.ok(!/解除否决/.test(String(rec2.instruction)), '解除后不再走冻结分支')
})

test('治理裁决：探针必查证据缺失 → 否决；无证据完成 → 仅留痕（low）；标准模式不裁决', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'compliance_check', domain: 'legal', risk: 0.3 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '条款合规核对', task_type: 'compliance_check', capability: ['document_analysis'], output_schema: { type: 'object', additionalProperties: false, properties: { compliance: { type: 'array' } }, required: ['compliance'] } }]
  })
  const id = dec.created[0].id
  addAttempt(svc, started.taskId, id, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, id), status: 'complete', resultValue: { summary: '未发现问题' } })
  const g = svc.applyGovernance(started.taskId, { nodeIds: [id] })
  assert.equal(g.vetoes.length, 1, '必查项缺失 → 否决（空结论不得蒙混）')
  assert.ok(g.vetoes[0].reasons.some((r) => r.code === 'required-evidence-missing'))
  // 补上必查证据 + 降风险 → 放行
  svc.liftVeto(started.taskId, id, { by: 'human' })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, id), status: 'complete', resultValue: { compliance: ['已核对'] } })
  addAttempt(svc, started.taskId, id, { gate: dims() })
  const g2 = svc.applyGovernance(started.taskId, { nodeIds: [id] })
  assert.equal(g2.vetoes.length, 0)
  assert.equal(g2.reviews.length, 0)
  const node = svc.store.getNode(started.taskId, id)
  assert.equal(node.governance.verdict, 'pass')
  assert.equal(node.status, 'complete', '放行不改变执行状态')
  // 高风险 + 可否决探针 → 人工确认（复核级）
  const high = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const d2 = svc.decompose({ task_id: high.taskId, parent_id: 'T0', children: [{ goal: '安全评审', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }] })
  addAttempt(svc, high.taskId, d2.created[0].id, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(high.taskId, d2.created[0].id), status: 'complete', resultValue: { findings: [{ severity: 'low' }] } })
  const g3 = svc.applyGovernance(high.taskId, { nodeIds: [d2.created[0].id] })
  assert.equal(g3.reviews.length, 1, '高风险可否决探针 → 待人工确认')
  assert.equal(svc.store.getNode(high.taskId, d2.created[0].id).status, 'complete', '复核级不冻结（交验收环节确认）')
})

test('授权档：连续达标升级（不越上限）、违规立即降级、手工设定被钳制', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'test_plan', domain: 'testing' })
  const dec = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '回归验证', task_type: 'test_case', capability: ['evaluation'] }] })
  const node = svc.store.getNode(started.taskId, dec.created[0].id)
  assert.equal(node.probe, 'testing')
  // 一致的执行+验收证据（首轮通过 + 验收接受 ↔ 终态成功）
  addAttempt(svc, started.taskId, node.id)
  svc.store.update('nodes', { ...node, status: 'accepted', finalModel: 'deepseek-v4-flash', quality: 0.95 })
  svc.store.append('decisions', { id: 'dec-1', taskId: started.taskId, nodeId: node.id, status: 'complete', next_action: 'accept', createdAt: new Date().toISOString() })
  const fresh = svc.store.getNode(started.taskId, node.id)
  const r1 = svc.recordAuthorityOutcome(svc.store.get('tasks', started.taskId), fresh, { violated: false })
  assert.equal(r1.arf, 0.98, '三类信号一致（置信度 0.9 vs 实测 0.95 → 校准项 0.9）')
  assert.equal(r1.level, 'P2')
  assert.equal(r1.direction, 'hold')
  svc.recordAuthorityOutcome(svc.store.get('tasks', started.taskId), fresh, { violated: false })
  const r3 = svc.recordAuthorityOutcome(svc.store.get('tasks', started.taskId), fresh, { violated: false })
  assert.equal(r3.level, 'P3', '连续 3 次达标 → 升一级')
  assert.equal(r3.direction, 'up')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'authority' && r.authority === 'P3'))
  const r4 = svc.recordAuthorityOutcome(svc.store.get('tasks', started.taskId), fresh, { violated: false })
  assert.equal(r4.level, 'P3', '到达探针上限（测试=P3）不再升')
  assert.equal(r4.reason, 'ceiling-reached')
  const r5 = svc.recordAuthorityOutcome(svc.store.get('tasks', started.taskId), fresh, { violated: true })
  assert.equal(r5.level, 'P2', '违规立即降一级')
  assert.equal(r5.direction, 'down')
  // 手工设定：超上限被钳制并留痕
  const set = svc.probeApi('authority', { action2: 'set', probe_id: 'knowledge', model_id: 'm1', level: 'P4' })
  assert.equal(set.ok, true)
  assert.equal(set.level, 'P2', '知识探针上限 P2')
  assert.equal(set.clamped, true)
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'authority' && r.reason === 'manual'))
  // 授权档列表：未产生记录的探针也有默认行
  const list = svc.probeApi('authority', {})
  assert.equal(list.authority.length >= 8, true)
  assert.ok(list.authority.some((a) => a.probeId === 'operations' && a.level === 'P2' && a.samples === 0))
})

test('探针管理 API：list/show/add/enable/disable/policy/assign/dispatch/ledger/verify + 杜绝脏动作', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const list = svc.probeApi('list', {})
  assert.equal(list.ok, true)
  assert.equal(list.probes.length, 8)
  assert.equal(list.chain.ok, true)
  assert.equal(list.matrix.length, 12, '责任矩阵 12 项活动')
  const show = svc.probeApi('show', { probe_id: 'security' })
  assert.equal(show.ok, true)
  assert.equal(show.probe.policy.canVeto, true)
  assert.ok(show.roles.some((r) => r.activity === 'security_review' && r.role === 'A/R'), '安全评审主责在安全探针')
  assert.equal(svc.probeApi('show', { probe_id: 'nope' }).ok, false)
  // 自定义探针：管辖范围至少一项（否则永远无法归属 → 拒绝）
  assert.equal(svc.probeApi('add', { name: '无范围' }).ok, false)
  const added = svc.probeApi('add', { name: '审计', aspect: '独立审计方面', task_types: ['audit'] })
  assert.equal(added.ok, true)
  assert.ok(svc.probeCatalog().some((p) => p.id === added.probeId))
  assert.equal(svc.probeApi('add', { name: '审计', task_types: ['audit'] }).existing, true, '重复添加幂等')
  // 自定义探针归属生效 + 策略只收紧
  const started = await start(svc, { task_type: 'audit', domain: 'engineering' })
  assert.equal(started.organization.probe, added.probeId, '自定义探针按管辖范围生效')
  // 策略调整（运行期覆盖，可回退）
  // 策略设置 → 撤销（null = 删除覆盖键：budgetShare 的"未设置"与 0 在下游语义不同——0 走默认份额）
  const pol = svc.probeApi('policy', { probe_id: added.probeId, policy: { qualityFloor: 0.95, maxAuthority: 'P3', budgetShare: 0.9 } })
  assert.equal(pol.ok, true)
  assert.equal(pol.policy.qualityFloor, 0.95)
  assert.equal(pol.policy.maxAuthority, 'P3')
  assert.equal(pol.policy.budgetShare, 0.9)
  const undo = svc.probeApi('policy', { probe_id: added.probeId, policy: { budgetShare: null } })
  assert.equal(undo.policy.budgetShare, 0, 'null = 撤销该覆盖键（回到未设置）')
  assert.equal(undo.policy.qualityFloor, 0.95, '其余键保留')
  assert.equal(undo.policy.maxAuthority, 'P3', '其余键保留')
  const rawProbe = svc.store.query('probes', (r) => String(r.id ?? '') === added.probeId).pop()
  assert.ok(!('budgetShare' in (rawProbe.policy ?? {})), '落库的覆盖里确实没有该键（不是写 0/空值）')
  // 启停
  assert.equal(svc.probeApi('disable', { probe_id: added.probeId }).status, 'paused')
  assert.equal(svc.probeApi('enable', { probe_id: added.probeId }).status, 'active')
  // 显式归属 + 授权档
  const dec = svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '审计底稿', task_type: 'audit', capability: ['general'] }] })
  const assign = svc.probeApi('assign', { task_id: started.taskId, node_id: dec.created[0].id, probe_id: 'knowledge', authority: 'P1' })
  assert.equal(assign.ok, true)
  assert.equal(assign.assignments[0].probeId, 'knowledge')
  assert.equal(assign.assignments[0].authority, 'P1')
  assert.equal(svc.store.getNode(started.taskId, dec.created[0].id).authority, 'P1')
  // 派遣计划（就绪节点排序；节点仍为 pending）
  const dispatch = svc.probeApi('dispatch', { task_id: started.taskId })
  assert.equal(dispatch.ok, true)
  assert.ok(dispatch.order.length >= 1)
  assert.ok(dispatch.order[0].quadrant >= 1 && dispatch.order[0].quadrant <= 4)
  assert.ok(Array.isArray(dispatch.ranking))
  // 账本查询 + 校验
  const ledger = svc.probeApi('ledger', { limit: 10 })
  assert.equal(ledger.ok, true)
  assert.ok(ledger.count >= 3)
  assert.equal(svc.probeApi('verify', {}).chain.ok, true)
  // 非法动作/未知探针：明确失败（不静默成功）
  assert.equal(svc.probeApi('boom', {}).ok, false)
  assert.match(svc.probeApi('boom', {}).error, /unknown action/)
  assert.equal(svc.probeApi('enable', { probe_id: 'ghost' }).ok, false)
  assert.equal(svc.probeApi('assign', { task_id: 't-x', node_id: 'n' }).ok, false)
})

test('报表与重置：组织维度只报事实；reset 清组织模式与探针/治理/授权数据', async () => {
  const { svc, dir } = makeService()
  // 标准模式：报表只回报 mode 与"未启用"（不计算探针维度）
  const before = svc.report({})
  assert.equal(before.global.organization.mode, 'standard')
  assert.equal(before.global.organization.enabled, false)
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'test_plan', domain: 'testing' })
  svc.decompose({ task_id: started.taskId, parent_id: 'T0', children: [{ goal: '用例', task_type: 'test_case', capability: ['evaluation'] }] })
  const taskReport = svc.report({ task_id: started.taskId })
  assert.equal(taskReport.task.organization.enabled, true)
  assert.equal(taskReport.task.organization.probes, 8)
  assert.equal(taskReport.task.organization.nodes, 2, '任务内已归属节点（根 + 子）')
  assert.equal(taskReport.task.organization.chain.ok, true)
  const global = svc.report({})
  assert.equal(global.global.organization.enabled, true)
  assert.ok(fs.existsSync(path.join(dir, 'organization.json')), '模式文件已落盘')
  // reset：模式回落标准 + 组织数据清除
  await svc.resetState()
  assert.equal(svc.organizationMode(), 'standard', 'reset 后组织模式回落标准')
  assert.equal(fs.existsSync(path.join(dir, 'organization.json')), false, 'organization.json 被清除')
  assert.equal(svc.ledgerRows().length, 0, '账本清空')
  assert.equal(svc.authorityRows().length, 0, '授权档清空')
  assert.equal(svc.store.query('probes', () => true).length, 0, '探针运行期覆盖清空')
  assert.equal(svc.probeApi('list', {}).probeCount, 8, '内置探针定义不随状态重置消失')
})

test('部门模式：跨重启恢复（探针覆盖/授权档/账本/模式）', async () => {
  const { svc, dir } = makeService()
  svc.setOrganizationMode('department', 'test')
  const audit = svc.probeApi('add', { name: '审计', task_types: ['audit'] })
  assert.equal(audit.ok, true)
  svc.probeApi('policy', { probe_id: 'testing', policy: { qualityFloor: 0.97 } })
  svc.probeApi('authority', { action2: 'set', probe_id: 'testing', model_id: 'm1', level: 'P1' })
  const reopened = new CortexService(makeContext(), { stateDir: dir, modelsFile: null })
  assert.equal(reopened.organizationMode(), 'department', '组织模式跨重启恢复')
  assert.equal(reopened.probeOf('testing').policy.qualityFloor, 0.97, '探针策略覆盖恢复')
  assert.ok(reopened.probeCatalog().some((p) => p.id === audit.probeId), '自定义探针恢复')
  assert.equal(reopened.authorityRecord('testing|m1').level, 'P1', '授权档恢复')
  assert.equal(reopened.ledgerVerify().ok, true, '账本链跨重启仍完整')
})

test('部门模式：conflict 节点同样受治理裁决；一次事故对该探针只降一级（多节点冻结不连降）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const schema = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] }
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '漏洞检查 A', task_type: 'security_review', capability: ['evaluation'], output_schema: schema },
      { goal: '漏洞检查 B', task_type: 'security_review', capability: ['evaluation'], output_schema: schema }
    ]
  })
  const [a, b] = dec.created
  // A：多投票不一致（conflict）——同样带执行证据，必须被治理裁决（此前被状态白名单漏掉 → 可绕过否决被接受）
  addAttempt(svc, started.taskId, a.id, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, a.id), status: 'conflict', finalModel: 'm1', resultValue: { summary: '无发现' } })
  // B：正常完成但契约承诺的 findings 缺失
  addAttempt(svc, started.taskId, b.id, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, b.id), status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
  const g = svc.applyGovernance(started.taskId)
  assert.equal(g.vetoes.length, 2, 'conflict 与 complete 两个契约违规节点都被否决')
  assert.ok(g.vetoes.every((v) => v.reasons.some((r) => r.code === 'required-evidence-missing')))
  assert.equal(svc.store.getNode(started.taskId, a.id).status, 'blocked_by_veto', 'conflict 节点被冻结（不再可能被直接接受）')
  assert.equal(svc.store.getNode(started.taskId, b.id).status, 'blocked_by_veto')
  // 一次事故（同任务同探针）只降一级：P2 → P1（不是 P0）
  const auth = svc.authorityList().find((x) => x.probeId === 'security' && x.modelId === 'm1')
  assert.equal(auth.level, 'P1', '多节点冻结仍只降一级')
  assert.equal(svc.authorityRows().filter((r) => r.direction === 'down').length, 1, '降级记录仅一条')
})

test('账本维护：按类别清理验证痕迹并重建哈希链（维护动作本身留痕，链保持可校验）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }]
  })
  const id = dec.created[0].id
  addAttempt(svc, started.taskId, id, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, id), status: 'complete', resultValue: { findings: [{ severity: 'high' }] } })
  svc.applyGovernance(started.taskId, { nodeIds: [id] })
  svc.setOrganizationMode('standard', 'test') // 再产生一条 mode 记录（模拟验证期痕迹）
  const before = svc.ledgerRows()
  assert.ok(before.filter((r) => r.kind === 'mode').length >= 2, '前置：存在模式切换记录')
  assert.ok(before.some((r) => r.kind === 'verdict' && r.verdict === 'veto'), '前置：存在真实业务裁决')
  const r = svc.purgeLedger({ kinds: ['mode'], by: 'test', reason: '清理验证期模式切换痕迹' })
  assert.equal(r.ok, true)
  assert.equal(r.removed, before.filter((x) => x.kind === 'mode').length)
  assert.equal(r.chain.ok, true, '重建后链可校验')
  const after = svc.ledgerRows()
  assert.equal(after.some((x) => x.kind === 'mode'), false, '模式记录已清除')
  assert.ok(after.some((x) => x.kind === 'verdict' && x.verdict === 'veto'), '真实裁决保留')
  const purge = after.find((x) => x.kind === 'purge')
  assert.ok(purge, '维护动作本身入账（可审计）')
  assert.equal(purge.removed, r.removed)
  assert.match(purge.detail, /清理 \d+ 条账本记录/)
  // 链仍可追加（prevHash 指向重建后的链尾，而不是被删行的哈希）
  svc.appendLedger({ kind: 'verdict', verdict: 'pass', nodeId: 'T0.x', by: 'test' })
  assert.equal(svc.ledgerVerify().ok, true, '重建后追加仍保持链完整')
  // 空清理：幂等且不改动
  const again = svc.purgeLedger({ kinds: ['mode'] })
  assert.equal(again.removed, 0)
  assert.equal(again.ok, true)
  // probeApi 通路（工具/控制台同名动作）
  const api = svc.probeApi('ledger-purge', { kinds: 'purge', by: 'test' })
  assert.equal(api.ok, true)
  assert.equal(api.count, 1, '可清理 purge 记录本身（按类别精确指定）')
  assert.equal(svc.ledgerVerify().ok, true)
  assert.equal(svc.probeApi('ledger-purge', { kinds: 'nope' }).removed, 0)
  // '*'：清空账本（重置治理审计面），维护动作本身仍补记一行
  const wipe = svc.probeApi('ledger-purge', { kinds: '*', by: 'test', reason: '清空重置' })
  assert.ok(wipe.removed >= 2)
  assert.equal(svc.ledgerVerify().ok, true, '清空并补记维护行后链仍完整')
  assert.equal(svc.ledgerRows().every((x) => x.kind === 'purge'), true, '清空后仅剩维护记录（不清成"无痕"）')
  assert.equal(svc.ledgerRows().length >= 1, true)
})

test('治理维护：授权档重置（探针 × 模型状态回到默认档，动作补记账本）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }]
  })
  const id = dec.created[0].id
  addAttempt(svc, started.taskId, id, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, id), status: 'complete', finalModel: 'm1', resultValue: { findings: [{ severity: 'high' }] } })
  svc.applyGovernance(started.taskId, { nodeIds: [id] })
  assert.equal(svc.authorityRecord('security|m1').level, 'P1', '前置：事故已降级')
  const r = svc.probeApi('authority-reset', { probe_id: 'security', model_id: 'm1', by: 'test' })
  assert.equal(r.ok, true)
  assert.equal(r.count, 1)
  assert.equal(svc.authorityRecord('security|m1').level, 'P2', '重置后回到默认档')
  assert.ok(svc.ledgerRows().some((x) => x.kind === 'authority-reset'), '维护动作入账')
  assert.equal(svc.ledgerVerify().ok, true)
  assert.equal(svc.probeApi('authority-reset', { probe_id: 'security', model_id: 'm1' }).count, 0, '幂等：无记录时清理 0 条')
  assert.equal(svc.probeApi('authority-reset', {}).ok, true, '全量重置可用（无记录→0）')
})

test('部门模式：冻结任务不被僵尸巡检终态化（等待人工解除≠僵尸）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }]
  })
  const id = dec.created[0].id
  addAttempt(svc, started.taskId, id, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, id), status: 'complete', resultValue: { findings: [{ severity: 'high' }] } })
  assert.equal(svc.applyGovernance(started.taskId).vetoes.length, 1)
  assert.equal(svc.store.getNode(started.taskId, id).status, 'blocked_by_veto')
  // window=0 → 任何历史活动都算过期；但存在冻结节点 → 必须跳过（否则"待处理"被伪装成 failed）
  const retired = svc.retireZombieTasks(0)
  assert.equal(retired, 0, '冻结任务不被僵尸巡检终态化')
  assert.equal(svc.store.get('tasks', started.taskId).status, 'running', '任务保持运行中（等待解除否决）')
  // 解除后（节点回 failed）→ 僵尸巡检恢复常规语义
  svc.liftVeto(started.taskId, id, { by: 'human', reason: '复核通过' })
  const retired2 = svc.retireZombieTasks(0)
  assert.equal(retired2, 1, '解除后可被常规巡检终态化')
  assert.equal(svc.store.get('tasks', started.taskId).status, 'failed')
})

// ══════════════════ 阶段二（§4.15.8）：事件 → 待办 / 对抗复核 / 审批链 / 预算硬配额 / 仲裁 / ROI ══════════════════

test('部门模式：任务模型与标准模式一致（部门模式是标准模式的上层构建，不改变模型池/选择口径）', async () => {
  const { svc } = makeService()
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.4 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }]
  })
  const task = svc.store.get('tasks', started.taskId)
  const node = svc.store.getNode(started.taskId, dec.created[0].id)
  const env = { mode: 'balanced', mqcThreshold: svc.config.mqcThreshold }
  const poolStandard = svc.routingModels().map((m) => m.id).sort()
  const std = svc.routeNodeOne(node, { ...env }, {}, task)
  assert.ok(std.decision.chosen, '标准模式给出模型选择')
  // 改**全局默认**为部门：既有任务自持模式，不受影响（不回溯改写既有节点归属）
  svc.setOrganizationMode('department', 'test')
  assert.equal(svc.store.getNode(started.taskId, dec.created[0].id).probe, undefined, '全局默认变更不回溯改写既有节点归属')
  // 改**该任务**为部门：显式改判 → 未归属节点补齐归属（归属/授权/治理就此生效）
  const switched = svc.setTaskOrganizationMode(started.taskId, 'department', { by: 'model', reason: '安全任务需要治理' })
  assert.equal(switched.ok, true)
  const assigned = svc.probeApi('assign', { task_id: started.taskId, node_id: dec.created[0].id })
  assert.equal(assigned.ok, true)
  const deptNode = svc.store.getNode(started.taskId, dec.created[0].id)
  assert.equal(deptNode.probe, 'security', '显式追溯归属 → 安全探针')
  assert.deepEqual(svc.routingModels().map((m) => m.id).sort(), poolStandard, '模型池不因组织模式变化（部门模式不引入自己的模型集）')
  const dept = svc.routeNodeOne(deptNode, { ...env }, {}, task)
  assert.equal(dept.decision.chosen, std.decision.chosen, '同一节点在两种模式下选中同一模型')
  // 授权档不参与模型选择（P0 只收紧工具/自验收，不改变模型池）
  svc.store.update('nodes', { ...deptNode, authority: 'P0' })
  const p0 = svc.routeNodeOne(svc.store.getNode(started.taskId, dec.created[0].id), { ...env }, {}, task)
  assert.equal(p0.decision.chosen, std.decision.chosen, '授权档不进模型选择（部门模式是上层策略层）')
  // 唯一的部门专属收紧是"探针预算硬配额"（用尽 → 禁新 L2/L3），且必须显式开启
  svc.store.append('usage', { id: 'u-fb', taskId: started.taskId, nodeId: dec.created[0].id, model: 'm1', role: 'B', cost: 99, tokens: { input: 1, output: 1 }, at: new Date().toISOString() })
  const locked = svc.routeNodeOne(svc.store.getNode(started.taskId, dec.created[0].id), { ...env }, {}, task)
  assert.equal(locked.decision.probeBudgetLocked, true, '预算用尽才收紧（并留痕）')
  assert.ok(['L0', 'L1'].includes(svc.model(locked.decision.chosen)?.tier), '预算锁只留 L0/L1')
  // 任务切回 standard（任务级模式，本轮语义）→ 立即恢复既有选择（零残留）
  svc.setTaskOrganizationMode(started.taskId, 'standard', { by: 'human', reason: '验证零残留' })
  assert.equal(svc.routeNodeOne(svc.store.getNode(started.taskId, dec.created[0].id), { ...env }, {}, task).decision.chosen, std.decision.chosen, '任务回到 standard 立即恢复既有选择（零残留）')
})

test('阶段二：事件 × 订阅 → 待办意图（去重、认领/完成留痕；标准模式零意图）', async () => {
  const { svc } = makeService()
  // 标准模式：事件发布不产生任何意图（零行为变化）
  const plain = svc.publishEvent(EVENT_KINDS.NODE_FAILED, { detail: 'x' })
  assert.deepEqual(plain, { event: null, intents: [] })
  assert.equal(svc.store.query('intents', () => true).length, 0)

  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'test_plan', domain: 'testing' })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '跑用例', task_type: 'test_plan', capability: ['evaluation'] }]
  })
  const nodeId = dec.created[0].id
  const pub = svc.publishEvent(EVENT_KINDS.NODE_FAILED, {
    taskId: started.taskId, nodeId, probeId: 'testing', detail: '断言失败'
  })
  assert.ok(pub.intents.length >= 1, '事件派生出待办')
  // 跨部门协同（非互斥）：同一事件按各探针订阅派生各自的处置待办——一次事故不必人为分派
  const subProbes = pub.intents.map((i) => i.probeId)
  assert.ok(subProbes.includes('engineering') && subProbes.includes('operations'), `研发/运营各自收到处置待办（实际 ${subProbes.join('、')}）`)
  const testing = pub.intents.find((i) => i.probeId === 'testing')
  assert.equal(testing.action, 'open-regression-case', '测试探针遇失败 → 开回归用例（真值表）')
  assert.equal(testing.priority, 'P1', '节点失败 = 高 → P1')
  assert.equal(testing.reason, '断言失败')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'intent'), '派生意图入账本（可审计）')
  // 去重：同一事实在窗口内不刷单
  const again = svc.publishEvent(EVENT_KINDS.NODE_FAILED, { taskId: started.taskId, nodeId, probeId: 'testing', detail: '断言失败' })
  assert.equal(again.intents.length, 0, '同 (探针,动作,任务,节点) 不重复建单')
  // 待办视图：中文措辞 + 机器字段；认领 → 完成
  const list = svc.probeApi('intents', {})
  assert.equal(list.open >= 1, true)
  const view = list.views.find((v) => v.id === testing.id)
  assert.equal(view.actionLabel, '开回归用例')
  assert.equal(view.needsApproval, false)
  assert.ok(!view.line.includes('open-regression-case'))
  const openBefore = svc.probeApi('intents', {}).open
  const acked = svc.probeApi('intent-ack', { id: testing.id, by: 'supervisor', note: '已建单' })
  assert.equal(acked.intent.status, 'acked')
  const done = svc.probeApi('intent-resolve', { id: testing.id, by: 'supervisor' })
  assert.equal(done.intent.status, 'resolved')
  assert.equal(svc.probeApi('intents', {}).open, openBefore - 1, '处理完该条不再挂待办（其余部门待办仍在）')
  assert.ok(!svc.probeApi('intents', {}).views.some((v) => v.id === testing.id), '已完成的不再出现在待办列表')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'intent-resolve'), '处理动作入账本')
  assert.equal(svc.probeApi('intent-resolve', { id: 'nope' }).ok, false, '不存在的待办明确报错（不静默成功）')
  assert.equal(svc.ledgerVerify().ok, true)
})

test('阶段二：关键操作审批链——理由必填、高风险解除否决挂起待批、批准后才真正执行（fail-closed）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }]
  })
  const nodeId = dec.created[0].id
  addAttempt(svc, started.taskId, nodeId, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, nodeId), status: 'complete', finalModel: 'm1', resultValue: { findings: [{ severity: 'high' }] } })
  assert.equal(svc.applyGovernance(started.taskId).vetoes.length, 1)
  assert.equal(svc.store.getNode(started.taskId, nodeId).status, 'blocked_by_veto')
  // ① 理由必填：无理由的治理动作直接拒绝（fail-closed）
  const noReason = svc.probeApi('veto', { task_id: started.taskId, node_id: nodeId })
  assert.equal(noReason.ok, false)
  assert.match(noReason.error, /reason 必填/)
  // ①b 人工/主模型否决同样广播给订阅探针（安全确认冻结范围、合规影响面、发布暂停）——不得静默
  assert.equal(svc.eventLog(100).filter((e) => e.kind === EVENT_KINDS.VETO).length, 1, '确定性裁决否决已发事件')
  const manualVeto = svc.probeApi('veto', { task_id: started.taskId, node_id: nodeId, reason: '人工复核不通过' })
  assert.equal(manualVeto.ok, true)
  assert.equal(svc.eventLog(100).filter((e) => e.kind === EVENT_KINDS.VETO).length, 2, '手动否决也发 VETO 事件')
  assert.ok(svc.probeApi('intents', {}).views.some((v) => v.eventLabel === '否决'), '订阅探针据此拿到待办')
  // ② 高风险任务解除否决 → 挂起待批（不生效，节点仍冻结）
  const lift = svc.probeApi('lift', { task_id: started.taskId, node_id: nodeId, reason: '已修复并回归' })
  assert.equal(lift.ok, false)
  assert.equal(lift.needsApproval, true)
  assert.ok(lift.requestId)
  assert.match(lift.error, /挂起待批/)
  assert.equal(svc.store.getNode(started.taskId, nodeId).status, 'blocked_by_veto', '未批准前绝不生效')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'approval-requested'), '挂起动作入账本')
  // 待批在待办列表里以"须批准"呈现（面板据此给批准按钮）
  const pending = svc.probeApi('intents', {})
  const req = pending.views.find((v) => v.id === lift.requestId)
  assert.equal(req.needsApproval, true)
  assert.equal(req.actionLabel, '批准解除否决')
  // ③ 批准 → 真正执行被挂起的操作（解冻），且批准本身留痕
  const approved = await svc.probeApi('approve', { request_id: lift.requestId, by: 'human', note: '回归通过' })
  assert.equal(approved.ok, true)
  assert.equal(approved.op, 'lift')
  assert.notEqual(svc.store.getNode(started.taskId, nodeId).status, 'blocked_by_veto', '批准后解冻生效')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'approval' && r.verdict === 'pass'))
  assert.equal((await svc.probeApi('approve', { request_id: lift.requestId })).ok, false, '重复批准明确报错')
  assert.equal((await svc.probeApi('approve', { request_id: 'nope' })).ok, false)
  // ④ 低风险任务解除否决无需审批（审批链只在高影响面介入，不打扰常规）
  const low = await start(svc, { task_type: 'general', domain: 'engineering', risk: 0.1 })
  const lowDec = svc.decompose({ task_id: low.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  const lowNode = lowDec.created[0].id
  assert.equal(svc.probeApi('veto', { task_id: low.taskId, node_id: lowNode, reason: '范围越界' }).ok, true)
  const lowLift = svc.probeApi('lift', { task_id: low.taskId, node_id: lowNode, reason: '已澄清' })
  assert.equal(lowLift.ok, true, '低风险直接放行')
  assert.notEqual(svc.store.getNode(low.taskId, lowNode).status, 'blocked_by_veto')
  assert.equal(svc.ledgerVerify().ok, true)
})

test('阶段二：探针预算硬配额——超份额后该部门节点禁新 L2/L3（标准模式/无预算不拦）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5, budget_limit: 0.02 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }]
  })
  const node = svc.store.getNode(started.taskId, dec.created[0].id)
  const task = svc.store.get('tasks', started.taskId)
  const state0 = svc.probeBudgetState(task, node.probe)
  assert.equal(state0.limit, 0.01, '上限 = 任务预算 × 默认份额（0.02 × 0.5）')
  assert.equal(state0.exhausted, false)
  assert.equal(svc.probeBudgetLockedFor(node, task), false)
  // 造该探针节点已花 > 上限的记账
  svc.store.append('usage', { id: 'u1', taskId: started.taskId, nodeId: node.id, model: 'm1', role: 'B', cost: 0.02, tokens: { input: 1, output: 1 }, at: new Date().toISOString() })
  const state1 = svc.probeBudgetState(task, node.probe)
  assert.equal(state1.exhausted, true)
  assert.equal(state1.spent, 0.02)
  assert.equal(svc.probeBudgetLockedFor(node, task), true, '预算用尽 → 锁新 L2/L3')
  assert.ok(svc.eventLog(50).some((e) => e.kind === EVENT_KINDS.BUDGET_EXHAUSTED), '预算耗尽发事件')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'intent'), '运营/安全探针据此收到待办')
  // 指标面：任务视图下每探针带预算用量（面板列不臆造）
  const m = svc.probeApi('list', { task_id: started.taskId })
  const security = m.probes.find((p) => p.probeId === 'security')
  assert.equal(security.budget.exhausted, true)
  assert.equal(security.budget.spent, 0.02)
  assert.equal(m.probes.find((p) => p.probeId === 'knowledge').budget.spent, 0)
  // 关闭开关 / 该任务切回 standard → 不拦（配置与任务级模式都可退场）
  svc.config.probeBudgetEnforce = false
  assert.equal(svc.probeBudgetLockedFor(node, task), false)
  svc.config.probeBudgetEnforce = true
  // 任务级模式（本轮语义）：模式是**任务属性**，改全局默认不影响既有任务；改该任务才生效
  svc.setOrganizationMode('standard', 'test')
  assert.equal(svc.probeBudgetLockedFor(node, task), true, '全局默认变更不影响既有任务（任务自持模式）')
  svc.setTaskOrganizationMode(started.taskId, 'standard', { by: 'human', reason: '验证退场' })
  assert.equal(svc.probeBudgetLockedFor(node, task), false, '任务切回 standard → 零介入')
})

test('阶段二：对抗模型治理复核——命中实质缺陷升级裁决，可否决探针直接否决（幂等、不污染质量画像）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } }]
  })
  const nodeId = dec.created[0].id
  addAttempt(svc, started.taskId, nodeId, { gate: dims({ safety: 0.9 }) })
  svc.store.update('nodes', {
    ...svc.store.getNode(started.taskId, nodeId), status: 'complete', finalModel: 'm1',
    resultValue: { findings: [{ severity: 'low' }] }
  })
  assert.equal(svc.applyGovernance(started.taskId).vetoes.length, 0, '前置：确定性规则放行')
  // 对抗方命中实质缺陷（复用红队机制，测试桩替掉模型调用）
  const before = svc.store.getNode(started.taskId, nodeId).finalModel
  svc.redTeamChallenge = async () => ({ challenged: true, issues: [{ severity: 'high', issue: '把未验证结论当已证实' }], model: 'adversary', count: 1 })
  const out = await svc.applyAdversarial(started.taskId)
  assert.equal(out.checked, 1)
  assert.equal(out.challenged, 1)
  assert.equal(out.vetoes, 1, '安全探针可否决 → 命中缺陷即否决（fail-closed）')
  const node = svc.store.getNode(started.taskId, nodeId)
  assert.equal(node.status, 'blocked_by_veto')
  assert.equal(node.governance.verdict, 'veto')
  assert.equal(node.governance.adversarial.verdict, 'challenge')
  assert.equal(node.finalModel, before, '对抗复核不改模型归属/画像（只改裁决）')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'adversarial' && r.verdict === 'veto'))
  // 幂等：已复核过的节点不重复质证（不重复花钱、不重复升级）
  const again = await svc.applyAdversarial(started.taskId)
  assert.equal(again.checked, 0)
  // 非敏感节点（低风险任务）在 sensitive 模式下不打扰对抗方
  const plain = await start(svc, { task_type: 'general', domain: 'engineering', risk: 0.1 })
  const pd = svc.decompose({ task_id: plain.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  addAttempt(svc, plain.taskId, pd.created[0].id, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(plain.taskId, pd.created[0].id), status: 'complete', finalModel: 'm1', resultValue: { ok: 1 } })
  svc.applyGovernance(plain.taskId)
  const skip = await svc.applyAdversarial(plain.taskId)
  assert.equal(skip.checked, 0, '敏感模式只复核高影响节点（控成本）')
  // 开关关闭 → 完全不介入
  svc.config.governanceAdversarial = 'off'
  assert.equal((await svc.applyAdversarial(started.taskId)).checked, 0)
  assert.equal(svc.ledgerVerify().ok, true)
})

test('阶段二：跨探针冲突自动仲裁——立场冲突按规则裁决并留痕；标准模式不仲裁', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] } },
      { goal: '实现修复', task_type: 'code_change', capability: ['code'], output_schema: { type: 'object', additionalProperties: false, properties: { patch: { type: 'string' } }, required: ['patch'] } }
    ]
  })
  const [secId, engId] = dec.created.map((c) => c.id)
  // 安全探针否决 + 研发探针放行 → 立场冲突
  addAttempt(svc, started.taskId, secId, { gate: dims({ safety: 0.1 }) })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, secId), status: 'complete', finalModel: 'm1', resultValue: { findings: [{ severity: 'high' }] } })
  addAttempt(svc, started.taskId, engId, { gate: dims() })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, engId), status: 'complete', finalModel: 'm1', resultValue: { patch: 'x' } })
  svc.applyGovernance(started.taskId)
  const sec = svc.store.getNode(started.taskId, secId)
  const eng = svc.store.getNode(started.taskId, engId)
  assert.equal(sec.governance.verdict, 'veto')
  assert.equal(eng.governance.verdict, 'pass')
  const arb = svc.resolveArbitration(started.taskId)
  assert.equal(arb.resolved.length, 1, '安全立场胜出（规则顺序）')
  assert.equal(arb.resolved[0].rule, 'security-first')
  assert.ok(svc.ledgerRows().some((r) => r.kind === 'arbitration'), '仲裁结论入账本')
  assert.equal(svc.ledgerVerify().ok, true)
  // 任务切回 standard（任务级模式）：仲裁不介入（零行为变化）
  svc.setTaskOrganizationMode(started.taskId, 'standard', { by: 'human', reason: '验证不介入' })
  assert.deepEqual(svc.resolveArbitration(started.taskId), { resolved: [], escalated: [], winner: null })
})

test('阶段二：ROI 视图——节点回报率排名与部门聚合（成本为实测，回报率为 ≈ 估算）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'test')
  const started = await start(svc, { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] },
      { goal: '实现修复', task_type: 'code_change', capability: ['code'] }
    ]
  })
  const [cheapId, priceyId] = dec.created.map((c) => c.id)
  addAttempt(svc, started.taskId, cheapId, { cost: 0.001 })
  addAttempt(svc, started.taskId, priceyId, { cost: 0.02 })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, cheapId), status: 'complete', finalModel: 'm1', quality: 0.9 })
  svc.store.update('nodes', { ...svc.store.getNode(started.taskId, priceyId), status: 'complete', finalModel: 'm1', quality: 0.9 })
  const roi = svc.roiView(started.taskId)
  assert.equal(roi.ok, true)
  const cheap = roi.order.find((r) => r.nodeId === cheapId)
  const pricey = roi.order.find((r) => r.nodeId === priceyId)
  assert.equal(cheap.cost, 0.001)
  assert.equal(pricey.cost, 0.02)
  assert.ok(cheap.roi > pricey.roi, '同质量下低成本回报率更高')
  assert.equal(roi.order[0].nodeId, cheapId, '排名按回报率降序')
  assert.ok(roi.ranking.length >= 1, '部门聚合有回报率口径')
  assert.equal(svc.roiView('nope').ok, false, '任务不存在明确报错')
  // 指标面：探针均值 ROI 与预算口径一致（同一纯函数）
  const m = svc.probeApi('list', { task_id: started.taskId })
  assert.ok(m.probes.find((p) => p.probeId === 'security').roi > 0)
  assert.equal(m.totals.arbitrations >= 0, true)
  assert.equal(typeof m.totals.intentsOpen, 'number')
  assert.equal(typeof m.totals.approvalsPending, 'number')
})

test('工具层：探针调用透传在环主模型（不重复注入提问）+ 回执按动作渲染（策略更新不误报启停）', async () => {
  const { svc } = makeService()
  const { buildAgentTools } = await import('../lib/tools.js')
  const tools = buildAgentTools(svc)
  const probeTool = tools.find((t) => t.name === 'cortex_probe')
  assert.ok(probeTool, 'cortex_probe 已注册')
  const render = (args, value) => probeTool.output.render(args, value).map((b) => b.text).join('\n')

  // ① 在环标记透传：探针侧动作（approve 族）会经 criticalGate → requireInteraction 决定是否注入提问，
  //    只有拿到 parent 才知道"A 正在处理这次调用"；此前未透传 → 提问被注入回同一会话（自问自答重复打扰）
  const seen = []
  const realProbeApi = svc.probeApi.bind(svc)
  svc.probeApi = (action, a = {}) => { seen.push({ action, hasParent: !!a.parent }); return realProbeApi(action, a) }
  await probeTool.execute({ action: 'list' }, { agent: PARENT })
  await probeTool.execute({ action: 'approve', request_id: 'r-x' }, { agent: PARENT })
  assert.equal(seen[0].action, 'list')
  assert.equal(seen[0].hasParent, true, '工具必须把在环主模型透传给引擎（parent）')

  // ② 归因到探针的提问：A 在环 → 不再向会话注入（回执留在工具结果里），无 A 在环才注入（真唤起会话）
  const s = await start(svc, {}, { organization_mode: 'department' })
  const injected = []
  svc.setEventInjector(async (sessionId, payload) => { injected.push({ sessionId, payload }) })
  const raise = svc.requireInteraction('approval', {
    taskId: s.taskId, question: '是否批准「关键操作」？', options: [{ label: '批准' }, { label: '拒绝' }]
  }, { parent: PARENT })
  assert.ok(raise?.interaction?.id, '提问已归因到探针')
  const row = svc.store.query('interactions', (r) => r.id === raise.interaction.id).pop()
  assert.equal(row.notified?.via, 'tool-result', '主模型在环时不注入提问（否则一次动作两条提问）')
  assert.equal(injected.length, 0, '在环调用不产生注入（不白烧一次模型回合）')
  // 无 parent（页面后台/无 Agent 通道）→ 按会话注入送达（换 kind 以避开同题去重窗口）
  svc.store.update('tasks', { ...svc.store.get('tasks', s.taskId), sessionId: 'sess-page' })
  const viaPage = svc.requireInteraction('human-review', { taskId: s.taskId, question: '页面后台提问？' }, {})
  await svc.flushInteractions()
  const pageRow = svc.store.query('interactions', (r) => r.id === viaPage.interaction.id).pop()
  assert.equal(injected.length, 1, '无在环主模型时注入通道照常工作')
  assert.equal(injected[0].sessionId, 'sess-page', '注入到该任务的会话')
  assert.equal(pageRow.notified?.via, 'inject')

  // ③ 回执按动作渲染：policy 负载同样带 probeId/status，但不得渲染成"探针已停用"（实机踩中：与真实状态相反）
  const pol = render({ action: 'policy', probe_id: 'security', policy: { budgetShare: 0.5 } }, { action: 'policy', ok: true, probeId: 'security', status: 'active', policy: { budgetShare: 0.5 } })
  assert.ok(pol.includes('策略已更新'), 'policy 动作渲染策略回执')
  assert.ok(pol.includes('budgetShare=0.5'), '回执展示真正改动的键')
  assert.ok(!pol.includes('停用'), '策略更新不得被渲染成停用（动作门必须显式）')
  // 撤销覆盖键（null）：回执要能看出"撤销了什么"，而不是只列剩余键
  const revoke = render({ action: 'policy', probe_id: 'security', policy: { budgetShare: null } }, { action: 'policy', ok: true, probeId: 'security', policy: { qualityFloor: 0.9 } })
  assert.ok(revoke.includes('撤销 budgetShare'), '撤销语义上屏（不是静默省略）')
  const dis = render({ action: 'disable', probe_id: 'security' }, { action: 'disable', ok: true, probeId: 'security', status: 'paused' })
  assert.ok(dis.includes('已停用'), 'disable 动作仍渲染启停回执')
  const en = render({ action: 'enable', probe_id: 'security' }, { action: 'enable', ok: true, probeId: 'security', status: 'active' })
  assert.ok(en.includes('已启用'), 'enable 动作仍渲染启停回执')
  // mode 负载带 mode 字段（未被启停分支吞掉，仍走模式回执行）
  const modeLine = render({ action: 'mode', mode: 'department', task_id: s.taskId }, { action: 'mode', ok: true, mode: 'department', taskId: s.taskId })
  assert.ok(modeLine.includes('组织模式'), 'mode 动作渲染模式回执')
  assert.ok(!modeLine.includes('停用'), 'mode 动作不得渲染启停回执')
})
