/**
 * 部门探针 × 治理（需求 4.15）**场景矩阵**（离线可复跑，零模型调用）：
 * 每个场景独立断言，末尾输出 PASS/FAIL 汇总表；任一失败 → 退出码 1。
 *
 * 覆盖：标准模式零介入 / 归属优先级链 / 策略只收紧 / 必查项契约驱动 / conflict 受裁决 /
 * 一次事故一级 / 冻结传播与逐个解除 / 范围门与跨部门派遣 / 授权档挣得自主权 /
 * 账本哈希链与篡改检测 / 维护动作（purge、authority-reset）/ 模式往返与持久化 / 探针注册表 /
 * 阶段二：事件派生待办与去重认领完成 / 关键操作审批链 / 对抗复核 / 预算硬配额 / 冲突自动仲裁与 ROI。
 *
 * 用法：node scripts/org-scenario.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { verifyChain } from '../lib/engine/governance.js'
import { probeCatalog, probeById, probePolicyOf } from '../lib/engine/probe.js'

const results = []
const SCEN_DIRS = [] // 场景状态目录：跑完统一清理（否则每次运行都在系统临时目录留 11 个残目录）
const log = { info() {}, warn() {}, error() {}, debug() {} }
const dims = (over = {}) => ({ correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9, ...over })
const PARENT = { session: { id: 'scenario', header: {} }, options: {} }
const FINDINGS_SCHEMA = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
const SUMMARY_SCHEMA = { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] }

/** 场景运行器：捕获异常并登记结果（单个场景失败不中断整轮）。 */
async function scenario(name, fn) {
  try {
    const detail = await fn()
    results.push({ name, ok: true, detail: detail ?? '' })
  } catch (error) {
    results.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error) })
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg) }

function makeService() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-scen-'))
  SCEN_DIRS.push(dir)
  return { svc: new CortexService({ logger: log, get: () => undefined }, { stateDir: dir, modelsFile: null }), dir }
}
async function start(svc, goal, profile = {}, input = { text: 'x' }, organizationMode = undefined) {
  return svc.startTask({
    goal, input, organization_mode: organizationMode,
    profile: { task_type: 'general', domain: 'engineering', complexity: 0.4, risk: 0.3, quality_requirement: 0.9, budget_limit: 0.5, capability: ['general'], ...profile }
  }, PARENT)
}
function addAttempt(svc, taskId, nodeId, extra = {}) {
  return svc.store.append('attempts', {
    id: 'att-' + Math.random().toString(36).slice(2), taskId, nodeId, model: 'm1', tier: 'L2', role: 'B',
    stopReason: 'completed', status: 'complete', usage: { input: 100, output: 50, cached: 0 }, cost: 0.001, latencyMs: 100,
    gate0: { ok: true, violations: [] }, selfCheck: { confidence: 0.9, completed: ['x'], missing: [] }, gate: null,
    artifacts: null, fromCache: false, cacheLevel: null, failureType: null, reason: null,
    upgrade: false, fallback: false, critical: false, multi: false, repeat: false, voteIndex: 0, createdAt: new Date().toISOString(),
    ...extra
  })
}
function setNode(svc, taskId, nodeId, patch) {
  svc.store.update('nodes', { ...svc.store.getNode(taskId, nodeId), ...patch })
}

// ── 场景 1：标准模式零介入（既有行为不变） ──
await scenario('标准模式零介入', async () => {
  const { svc } = makeService()
  assert(svc.organizationMode() === 'standard', '缺省标准模式')
  const s = await start(svc, '普通任务', { task_type: 'test_plan', domain: 'testing' })
  assert(s.organization === null, 'startTask 不写归属')
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: 'a', task_type: 'test_case', capability: ['evaluation'], quality_target: 0.8, tool_allow: ['read', 'write'] }] })
  assert(dec.organization === null, 'decompose 不写归属')
  const n = dec.created[0]
  assert(n.probe === undefined && n.authority === undefined && n.force_gate2 === undefined, '节点无探针/授权/强制复核')
  assert(n.tool_allow.join(',') === 'read,write', '工具白名单不被收紧')
  assert(n.quality_requirement === 0.8, '质量目标不被抬高')
  const g = svc.applyGovernance(s.taskId)
  assert(g.applied === 0 && g.vetoes.length === 0, '治理短路')
  return '归属/策略/治理全部不介入'
})

// ── 场景 2：归属优先级链（显式 > 类型 > 领域 > 能力 > 关键词 > 兜底） ──
await scenario('归属优先级链', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const cases = [
    [{ task_type: 'code_change', domain: 'legal', capability: ['evaluation'], goal: '安全漏洞' }, 'engineering', 'taskType'],
    [{ task_type: 'unmapped_type', domain: 'legal', capability: ['evaluation'] }, 'compliance', 'domain'],
    [{ task_type: 'unmapped_type', domain: 'unmapped_domain', capability: ['evaluation'] }, 'testing', 'capability'],
    [{ task_type: 'unmapped_type', domain: 'unmapped_domain', capability: ['unmapped_cap'], goal: '请做一次故障复盘' }, 'operations', 'keyword'],
    [{ task_type: 'unmapped_type', domain: 'unmapped_domain', capability: ['unmapped_cap'], goal: '无信号目标' }, 'engineering', 'fallback']
  ]
  for (const [profile, want, by] of cases) {
    const s = await start(svc, profile.goal ?? '归属用例', profile)
    assert(s.organization.probe === want, `期望 ${want}，实际 ${s.organization.probe}`)
    assert(s.organization.matchedBy === by, `期望命中方式 ${by}，实际 ${s.organization.matchedBy}`)
  }
  const s2 = await start(svc, '显式归属', { task_type: 'code_change' })
  const dec = svc.decompose({ task_id: s2.taskId, parent_id: 'T0', children: [{ goal: 'x', task_type: 'code_change', capability: ['general'], probe: 'knowledge' }] })
  assert(dec.created[0].probe === 'knowledge', '显式 probe 优先于管辖范围')
  return '五级命中 + 显式优先'
})

// ── 场景 3：探针策略只收紧 ──
await scenario('探针策略只收紧', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security', quality_requirement: 0.7 })
  const dec = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '安全发现', task_type: 'security_review', capability: ['evaluation'], quality_target: 0.7, tool_allow: ['read', 'write', 'mcp__github__search'], output_schema: FINDINGS_SCHEMA },
      { goal: '申请越权档', task_type: 'knowledge_base', capability: ['synthesis'], authority: 'P4' }
    ]
  })
  const sec = svc.store.getNode(s.taskId, dec.created[0].id)
  assert(sec.probe === 'security', '类型命中安全探针')
  assert(!sec.tool_allow.includes('write'), '越出探针上限的工具被剔除')
  assert(sec.tool_allow.includes('read'), '只读工具保留')
  assert(Number(sec.quality_requirement) >= 0.9, '质量下限取高（0.7 → ≥0.9）')
  assert(sec.force_gate2 === true, '安全探针强制评估器复核')
  const kn = svc.store.getNode(s.taskId, dec.created[1].id)
  assert(kn.authority === 'P2', '授权档被探针上限压回 P2')
  const a = dec.organization.assignments.find((x) => x.nodeId === kn.id)
  assert(a.authorityRaised === true && a.canVeto === false, '越权申请留痕且无否决权')
  const cat = probeCatalog(svc.store.query('probes', () => true))
  assert(probePolicyOf(probeById('security', cat), { authority: 'P1' }).allowSelfAccept === false, 'P1 禁自动验收')
  assert(probePolicyOf(probeById('security', cat), { authority: 'P4' }).canVeto === true, 'P4 + 许可探针可否决')
  return '工具交集 / 质量取高 / 授权钳制 / P0-P1 禁自过'
})

// ── 场景 4：必查项契约驱动 ──
await scenario('必查项以契约为准', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '声明 findings 但缺失', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA },
      { goal: '未声明 findings', task_type: 'security_review', capability: ['evaluation'], output_schema: SUMMARY_SCHEMA }
    ]
  })
  const [a, b] = dec.created
  addAttempt(svc, s.taskId, a.id, { gate: dims() })
  setNode(svc, s.taskId, a.id, { status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
  addAttempt(svc, s.taskId, b.id, { gate: dims() })
  setNode(svc, s.taskId, b.id, { status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
  const g = svc.applyGovernance(s.taskId)
  assert(g.vetoes.length === 1 && g.vetoes[0].nodeId === a.id, '仅契约声明 findings 的节点被否决')
  assert(svc.store.getNode(s.taskId, a.id).status === 'blocked_by_veto', '声明缺失 → 冻结')
  assert(svc.store.getNode(s.taskId, b.id).status === 'complete', '未声明 → 不冻结')
  return '声明缺失否决 / 未声明不牵连'
})

// ── 场景 5：conflict 受裁决 + 一次事故只降一级 ──
await scenario('conflict 受裁决 / 一次事故一级', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: 'A（多投票不一致）', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA },
      { goal: 'B（同样缺证据）', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }
    ]
  })
  const [a, b] = dec.created
  addAttempt(svc, s.taskId, a.id, { gate: dims() })
  setNode(svc, s.taskId, a.id, { status: 'conflict', finalModel: 'm1', resultValue: { summary: '无发现' } })
  addAttempt(svc, s.taskId, b.id, { gate: dims() })
  setNode(svc, s.taskId, b.id, { status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
  const g = svc.applyGovernance(s.taskId)
  assert(g.vetoes.length === 2, 'conflict 与 complete 都被裁决')
  const auth = svc.authorityList().find((x) => x.probeId === 'security' && x.modelId === 'm1')
  assert(auth.level === 'P1', `两节点被否决仍只降一级，实际 ${auth.level}`)
  assert(svc.authorityRows().filter((r) => r.direction === 'down').length === 1, '降级记录仅一条')
  return 'conflict 不绕过治理 / 降级去重'
})

// ── 场景 6：冻结传播与逐个解除 ──
await scenario('冻结传播 / 逐个解除', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全流程', { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '发现', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA },
      { goal: '下游汇总', task_type: 'knowledge_base', capability: ['synthesis'], depends_on: ['T0.1'] }
    ]
  })
  const [a, b] = dec.created
  addAttempt(svc, s.taskId, a.id, { gate: dims({ safety: 0.1 }) })
  setNode(svc, s.taskId, a.id, { status: 'complete', finalModel: 'm1', resultValue: { findings: ['x'] } })
  const g = svc.applyGovernance(s.taskId)
  assert(g.vetoes.length === 1 && g.vetoes[0].frozen.includes(b.id), '下游被传递冻结')
  assert(svc.store.getNode(s.taskId, b.id).blockedBy === a.id, '冻结来源可追溯')
  const lift = svc.liftVeto(s.taskId, a.id, { by: 'human', reason: '复核通过' })
  assert(lift.ok && lift.unfrozen.includes(b.id), '解除后下游解冻')
  assert(svc.store.getNode(s.taskId, a.id).status === 'failed', '被否决节点回 failed（诚实状态机）')
  assert(svc.store.getNode(s.taskId, b.id).status === 'pending', '下游回 pending')
  return '传播冻结 + 解除恢复'
})

// ── 场景 7：范围门与跨部门派遣 ──
await scenario('范围门 / 跨部门派遣', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '多部门任务', { task_type: 'release_plan', domain: 'release' })
  svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '安全复核', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA },
      { goal: '长期低优', task_type: 'documentation', capability: ['summarization'], quality_target: 0.6, risk: 0.1 }
    ]
  })
  const plan = svc.dispatchPlan(s.taskId)
  assert(plan.order.length >= 2, '就绪节点进入派遣')
  assert(plan.order[0].quadrant <= plan.order[plan.order.length - 1].quadrant, '按象限升序（重要紧急优先）')
  assert(plan.ranking.length >= 1, '跨部门聚合视图可用')
  const { scopeGateOf } = await import('../lib/engine/governance.js')
  assert(scopeGateOf({ id: 'T9', depth: 1, type: 'aggregate' }, {}).allowed === false, '聚合容器不算可执行项')
  return `派遣 ${plan.order.length} 节点 / 部门 ${plan.ranking.length} 个`
})

// ── 场景 8：授权档挣得自主权 ──
await scenario('授权档挣得自主权', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '回归验证', { task_type: 'test_plan', domain: 'testing' })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '用例', task_type: 'test_case', capability: ['evaluation'] }] })
  const id = dec.created[0].id
  addAttempt(svc, s.taskId, id)
  setNode(svc, s.taskId, id, { status: 'accepted', finalModel: 'm1', quality: 0.95 })
  svc.store.append('decisions', { id: 'd1', taskId: s.taskId, nodeId: id, status: 'complete', next_action: 'accept', createdAt: new Date().toISOString() })
  const fresh = svc.store.getNode(s.taskId, id)
  const task = svc.store.get('tasks', s.taskId)
  const r1 = svc.recordAuthorityOutcome(task, fresh, { violated: false })
  assert(r1.arf >= 0.9, `一致率应达标，实际 ${r1.arf}`)
  svc.recordAuthorityOutcome(task, fresh, { violated: false })
  const r3 = svc.recordAuthorityOutcome(task, fresh, { violated: false })
  assert(r3.level === 'P3' && r3.direction === 'up', '连续 3 次达标 → 升一级')
  const r4 = svc.recordAuthorityOutcome(task, fresh, { violated: false })
  assert(r4.level === 'P3' && r4.reason === 'ceiling-reached', '到探针上限不再升')
  const r5 = svc.recordAuthorityOutcome(task, fresh, { violated: true })
  assert(r5.level === 'P2' && r5.direction === 'down', '违规立即降一级')
  const set = svc.probeApi('authority', { action2: 'set', probe_id: 'knowledge', model_id: 'm1', level: 'P4' })
  assert(set.level === 'P2' && set.clamped === true, '手工设定被探针上限钳制')
  return '达标升级 / 上限封顶 / 违规降级 / 手工钳制'
})

// ── 场景 9：账本哈希链、篡改检测与维护动作 ──
await scenario('账本链 / 篡改检测 / 维护动作', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security' })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '发现', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
  addAttempt(svc, s.taskId, dec.created[0].id, { gate: dims({ safety: 0.1 }) })
  setNode(svc, s.taskId, dec.created[0].id, { status: 'complete', finalModel: 'm1', resultValue: { findings: ['x'] } })
  svc.applyGovernance(s.taskId)
  const rows = svc.ledgerRows()
  assert(rows.length >= 3 && svc.ledgerVerify().ok, '账本写入且链完整')
  assert(verifyChain(rows.map((r, i) => (i === 0 ? { ...r, detail: 'tampered' } : r))).reason === 'hash-mismatch', '篡改被检出')
  const purge = svc.purgeLedger({ kinds: ['mode'], by: 'scenario', reason: '清场' })
  assert(purge.ok && purge.removed >= 1 && purge.chain.ok, '按类别清理并重建链')
  assert(svc.ledgerRows().some((r) => r.kind === 'purge'), '维护动作入账')
  assert(svc.ledgerRows().some((r) => r.kind === 'verdict'), '真实裁决保留')
  const wipe = svc.purgeLedger({ kinds: '*', by: 'scenario' })
  assert(wipe.ok && svc.ledgerVerify().ok, '全量清空后链仍完整')
  assert(svc.ledgerRows().every((r) => r.kind === 'purge'), '清空后仅维护行')
  const reset = svc.resetAuthority({ by: 'scenario' })
  assert(reset.ok && svc.authorityRecord('security|m1').level === 'P2', '授权档重置回默认')
  return '链校验 / 篡改检测 / purge / reset'
})

// ── 场景 10：模式往返、持久化与 reset 回落 ──
await scenario('模式往返 / 持久化 / reset 回落', async () => {
  const { svc, dir } = makeService()
  assert(svc.organizationMode() === 'standard', '初始标准')
  svc.setOrganizationMode('department', 'scenario')
  assert(svc.organizationMode() === 'department', '切换即时生效')
  assert(fs.existsSync(path.join(dir, 'organization.json')), '模式落盘')
  const reopened = new CortexService({ logger: log, get: () => undefined }, { stateDir: dir, modelsFile: null })
  assert(reopened.organizationMode() === 'department', '跨实例（重启）恢复')
  assert(reopened.ledgerVerify().ok, '账本跨重启链完整')
  await reopened.resetState()
  assert(reopened.organizationMode() === 'standard', 'reset 回落标准')
  assert(reopened.ledgerRows().length === 0, 'reset 清空账本')
  assert(reopened.probeApi('list', {}).probeCount === 8, '内置探针定义不随 reset 消失')
  return '往返 / 跨重启 / reset 全覆盖'
})

// ── 场景 11：探针注册表与启停/policy 覆盖 ──
await scenario('探针注册表 / 启停 / policy 覆盖', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  assert(svc.probeApi('list', {}).probeCount === 8, '内置 8 探针')
  assert(svc.probeApi('add', { name: '无范围' }).ok === false, '管辖范围必填')
  const added = svc.probeApi('add', { name: '审计', aspect: '独立审计方面', task_types: ['audit'] })
  assert(added.ok && svc.probeApi('add', { name: '审计', task_types: ['audit'] }).existing === true, '新增 + 幂等')
  const s = await start(svc, '审计任务', { task_type: 'audit' })
  assert(s.organization.probe === added.probeId, '自定义探针按管辖范围生效')
  assert(svc.probeApi('disable', { probe_id: added.probeId }).status === 'paused', '可停用')
  const s2 = await start(svc, '审计任务 2', { task_type: 'audit' })
  assert(s2.organization.probe !== added.probeId, '停用探针不参与归属')
  assert(svc.probeApi('enable', { probe_id: added.probeId }).status === 'active', '可再启用')
  const pol = svc.probeApi('policy', { probe_id: added.probeId, policy: { qualityFloor: 0.95, maxAuthority: 'P3' } })
  assert(pol.policy.qualityFloor === 0.95 && pol.policy.maxAuthority === 'P3', 'policy 运行期覆盖')
  svc.store.append('probes', { id: 'testing', name: '被改名', aspect: '被改职责', status: 'paused' })
  const t = svc.probeApi('show', { probe_id: 'testing' }).probe
  assert(t.name === '测试' && t.status === 'paused', '身份不可改、运行期状态可改')
  return '注册表 / 启停生效 / policy 覆盖 / 身份不可改'
})

// ── 场景 12：事件 → 订阅 → 待办意图（跨部门派生、去重、认领/完成、标准模式零意图） ──
await scenario('事件派生待办 / 去重 / 认领完成', async () => {
  const { svc } = makeService()
  const off = svc.publishEvent('node.failed', { detail: 'x' })
  assert(off.event === null && off.intents.length === 0, '标准模式零事件零意图')
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '测试任务', { task_type: 'test_plan', domain: 'testing' })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '跑用例', task_type: 'test_plan', capability: ['evaluation'] }] })
  const nodeId = dec.created[0].id
  const pub = svc.publishEvent('node.failed', { taskId: s.taskId, nodeId, probeId: 'testing', detail: '断言失败' })
  const probes = pub.intents.map((i) => i.probeId)
  assert(pub.intents.length >= 2, '跨部门派生多条待办（协同非互斥）')
  assert(probes.includes('testing') && probes.includes('operations'), '测试/运营各自拿到处置待办')
  const testing = pub.intents.find((i) => i.probeId === 'testing')
  assert(testing.action === 'open-regression-case' && testing.priority === 'P1', '动作真值表 + 高严重度 → P1')
  assert(svc.publishEvent('node.failed', { taskId: s.taskId, nodeId, probeId: 'testing' }).intents.length === 0, '同事实窗口内去重')
  const list = svc.probeApi('intents', {})
  const view = list.views.find((v) => v.id === testing.id)
  assert(view.actionLabel === '开回归用例' && view.line.includes('开回归用例'), '面板投影为中文措辞')
  assert(!view.line.includes('open-regression-case'), '面向人的一句话不含机器 id')
  const openBefore = list.open
  assert(svc.probeApi('intent-ack', { id: testing.id, by: 'human' }).intent.status === 'acked', '可认领')
  assert(svc.probeApi('intent-resolve', { id: testing.id, by: 'human' }).intent.status === 'resolved', '可完成')
  assert(svc.probeApi('intents', {}).open === openBefore - 1, '完成后不再挂待办')
  assert(svc.probeApi('subscriptions', {}).subscriptions.length === svc.probeApi('list', {}).probeCount, '订阅矩阵覆盖全部探针')
  assert(svc.ledgerVerify().ok, '派发与处理均入哈希链账本')
  return `派生 ${pub.intents.length} 条 / 去重生效 / 认领完成闭环 / 订阅矩阵 ${svc.probeApi('list', {}).probeCount} 行`
})

// ── 场景 13：关键操作审批链（理由必填 → 挂起待批 → 批准后才执行；低风险不打扰人工） ──
await scenario('关键操作审批链（fail-closed）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '高风险安全评审', { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
  const nodeId = dec.created[0].id
  assert(svc.probeApi('veto', { task_id: s.taskId, node_id: nodeId }).ok === false, 'reason 必填（无理由直接拒绝）')
  assert(svc.probeApi('veto', { task_id: s.taskId, node_id: nodeId, reason: '漏洞未修' }).ok === true, '带理由可否决')
  assert(svc.store.getNode(s.taskId, nodeId).status === 'blocked_by_veto', '否决冻结节点')
  const lift = svc.probeApi('lift', { task_id: s.taskId, node_id: nodeId, reason: '已修复' })
  assert(lift.needsApproval === true && lift.requestId, '高风险任务解除否决 → 挂起待批')
  assert(svc.store.getNode(s.taskId, nodeId).status === 'blocked_by_veto', '未批准前绝不生效')
  const req = svc.probeApi('intents', {}).views.find((v) => v.id === lift.requestId)
  assert(req.needsApproval === true && req.actionLabel === '批准解除否决', '待批以"须批准"呈现')
  const approved = await svc.probeApi('approve', { request_id: lift.requestId, by: 'human', note: '回归通过' })
  assert(approved.ok === true && approved.op === 'lift', '批准后真正执行')
  assert(svc.store.getNode(s.taskId, nodeId).status !== 'blocked_by_veto', '解冻生效')
  assert(svc.ledgerRows().some((g) => g.kind === 'approval-requested') && svc.ledgerRows().some((g) => g.kind === 'approval'), '挂起与批准各留一行账本')
  assert((await svc.probeApi('approve', { request_id: lift.requestId })).ok === false, '重复批准明确报错')
  const low = await start(svc, '低风险任务', { task_type: 'general', risk: 0.1 })
  const lowDec = svc.decompose({ task_id: low.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  assert(svc.probeApi('veto', { task_id: low.taskId, node_id: lowDec.created[0].id, reason: '范围越界' }).ok === true, '低风险可否决')
  assert(svc.probeApi('lift', { task_id: low.taskId, node_id: lowDec.created[0].id, reason: '已澄清' }).ok === true, '低风险解除无需审批')
  return '理由必填 / 挂起不生效 / 批准后执行 / 两次留痕 / 低风险直通'
})

// ── 场景 14：对抗模型治理复核（高影响节点、可否决探针升否决、幂等、不改画像） ──
await scenario('对抗复核（升否决 / 幂等 / 敏感筛选）', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '高风险安全评审', { task_type: 'security_review', domain: 'security', risk: 0.9 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
  const nodeId = dec.created[0].id
  addAttempt(svc, s.taskId, nodeId, { gate: dims() })
  setNode(svc, s.taskId, nodeId, { status: 'complete', finalModel: 'm1', resultValue: { findings: ['low'] } })
  assert(svc.applyGovernance(s.taskId).vetoes.length === 0, '前置：确定性规则放行')
  svc.redTeamChallenge = async () => ({ challenged: true, issues: [{ severity: 'high', issue: '把未验证结论当已证实' }], model: 'adversary', count: 1 })
  const out = await svc.applyAdversarial(s.taskId)
  assert(out.checked === 1 && out.vetoes === 1, '安全探针可否决 → 命中缺陷即否决')
  assert(svc.store.getNode(s.taskId, nodeId).status === 'blocked_by_veto', '对抗命中触发冻结')
  assert(svc.store.getNode(s.taskId, nodeId).finalModel === 'm1', '不改模型归属/画像')
  assert((await svc.applyAdversarial(s.taskId)).checked === 0, '按节点幂等（不重复质证）')
  const plain = await start(svc, '低风险任务', { task_type: 'general', risk: 0.1 })
  const pd = svc.decompose({ task_id: plain.taskId, parent_id: 'T0', children: [{ goal: 'A', task_type: 'general', capability: ['general'] }] })
  addAttempt(svc, plain.taskId, pd.created[0].id, { gate: dims() })
  setNode(svc, plain.taskId, pd.created[0].id, { status: 'complete', finalModel: 'm1', resultValue: { ok: 1 } })
  svc.applyGovernance(plain.taskId)
  assert((await svc.applyAdversarial(plain.taskId)).checked === 0, '敏感模式只打高影响节点（控成本）')
  assert(svc.ledgerRows().some((g) => g.kind === 'adversarial' && g.verdict === 'veto'), '对抗裁决入账本')
  assert(svc.ledgerVerify().ok, '链保持可校验')
  return '升否决 / 冻结 / 幂等 / 敏感筛选 / 入账本'
})

// ── 场景 15：探针预算硬配额（份额上限、超限锁新 L2/L3、发事件与待办、开关可退场） ──
await scenario('探针预算硬配额', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审', { task_type: 'security_review', domain: 'security', risk: 0.5, budget_limit: 0.02 })
  const dec = svc.decompose({ task_id: s.taskId, parent_id: 'T0', children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }] })
  const node = svc.store.getNode(s.taskId, dec.created[0].id)
  const task = svc.store.get('tasks', s.taskId)
  const st0 = svc.probeBudgetState(task, node.probe)
  assert(st0.limit === 0.01, `上限 = 预算 × 默认份额（实际 ${st0.limit}）`)
  assert(svc.probeBudgetLockedFor(node, task) === false, '未超份额不锁')
  svc.store.append('usage', { id: 'u1', taskId: s.taskId, nodeId: node.id, model: 'm1', role: 'B', cost: 0.02, tokens: { input: 1, output: 1 }, at: new Date().toISOString() })
  assert(svc.probeBudgetState(task, node.probe).exhausted === true, '用量达上限即视为用尽')
  assert(svc.probeBudgetLockedFor(node, task) === true, '用尽 → 锁新 L2/L3')
  assert(svc.eventLog(50).some((e) => e.kind === 'budget.exhausted'), '发预算耗尽事件')
  assert(svc.eventLog(50).length > 0 && svc.store.query('intents', () => true).length > 0, '运营探针据此收到待办')
  const metrics = svc.probeApi('list', { task_id: s.taskId })
  assert(metrics.probes.find((p) => p.probeId === 'security').budget.exhausted === true, '指标面呈现预算用量')
  assert(metrics.totals.intentsOpen >= 1 && typeof metrics.totals.approvalsPending === 'number', '汇总含待办与待批计数')
  svc.config.probeBudgetEnforce = false
  assert(svc.probeBudgetLockedFor(node, task) === false, '开关关闭即不拦（可退场）')
  svc.config.probeBudgetEnforce = true
  // 任务级模式（模式是任务属性）：改全局默认不影响既有任务；改该任务才生效
  svc.setOrganizationMode('standard', 'scenario')
  assert(svc.probeBudgetLockedFor(node, task) === true, '全局默认变更不影响既有任务（任务自持模式）')
  svc.setTaskOrganizationMode(s.taskId, 'standard', { by: 'human', reason: '场景退场' })
  assert(svc.probeBudgetLockedFor(node, task) === false, '任务切回标准模式 → 零介入')
  return '份额上限 / 用尽锁档 / 事件与待办 / 指标面 / 可退场（任务级模式）'
})

// ── 场景 16：跨探针冲突自动仲裁 + ROI 口径（同源纯函数） ──
await scenario('冲突自动仲裁 / ROI 口径', async () => {
  const { svc } = makeService()
  svc.setOrganizationMode('department', 'scenario')
  const s = await start(svc, '安全评审与修复', { task_type: 'security_review', domain: 'security', risk: 0.5 })
  const dec = svc.decompose({
    task_id: s.taskId, parent_id: 'T0',
    children: [
      { goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA },
      { goal: '实现修复', task_type: 'code_change', capability: ['code'], output_schema: { type: 'object', additionalProperties: false, properties: { patch: { type: 'string' } }, required: ['patch'] } }
    ]
  })
  const [secId, engId] = dec.created.map((c) => c.id)
  addAttempt(svc, s.taskId, secId, { gate: dims({ safety: 0.1 }), cost: 0.001 })
  setNode(svc, s.taskId, secId, { status: 'complete', finalModel: 'm1', resultValue: { findings: ['high'] } })
  addAttempt(svc, s.taskId, engId, { gate: dims(), cost: 0.02 })
  setNode(svc, s.taskId, engId, { status: 'complete', finalModel: 'm1', resultValue: { patch: 'x' } })
  svc.applyGovernance(s.taskId)
  assert(svc.store.getNode(s.taskId, secId).governance.verdict === 'veto', '安全探针否决')
  assert(svc.store.getNode(s.taskId, engId).governance.verdict === 'pass', '研发探针放行')
  const arb = svc.resolveArbitration(s.taskId)
  assert(arb.resolved.length === 1 && arb.resolved[0].rule === 'security-first', '立场冲突按规则裁决（安全优先）')
  assert(svc.ledgerRows().some((g) => g.kind === 'arbitration'), '仲裁结论入账本')
  const roi = svc.roiView(s.taskId)
  const cheap = roi.order.find((r) => r.nodeId === secId)
  const pricey = roi.order.find((r) => r.nodeId === engId)
  assert(cheap.roi > pricey.roi, '同质量下低成本回报率更高')
  assert(roi.order[0].nodeId === secId, '按回报率降序排名')
  const metrics = svc.probeApi('list', { task_id: s.taskId })
  assert(metrics.probes.find((p) => p.probeId === 'security').roi > 0, '探针均值 ROI 与派遣同源口径')
  assert(metrics.totals.arbitrations >= 1, '汇总含仲裁计数')
  assert(svc.ledgerVerify().ok, '链保持可校验')
  svc.setTaskOrganizationMode(s.taskId, 'standard', { by: 'human', reason: '场景退场' })
  assert(svc.resolveArbitration(s.taskId).resolved.length === 0, '任务切回标准模式 → 不仲裁（零介入）')
  return '安全优先裁决 / 入账本 / ROI 排序与聚合 / 任务级标准模式零介入'
})

// ── 场景 17：任务级组织模式（模式是任务属性；控制台无开关；同服务内两任务互不影响） ──
await scenario('任务级组织模式（模型选择 / 互不影响 / 改判）', async () => {
  const { svc } = makeService() // 全局默认 standard
  // 主模型显式选择：A=部门（安全），B=标准（常规）——同一服务/同一默认下并存
  const a = await start(svc, '安全评审（部门）', { task_type: 'security_review', domain: 'security', risk: 0.4 }, { text: 'x' }, 'department')
  const b = await start(svc, '月度总结（标准）', { task_type: 'report_analysis', domain: 'finance', risk: 0.2 }, { text: 'x' }, 'standard')
  assert(a.organizationMode.mode === 'department' && a.organizationMode.source === 'model', 'A 由主模型选 department')
  assert(b.organizationMode.mode === 'standard' && b.organization === null, 'B 由主模型选 standard（零归属）')
  assert(svc.organizationModeOf(a.taskId) === 'department' && svc.organizationModeOf(b.taskId) === 'standard', '两任务模式各自成立')
  assert(svc.organizationMode() === 'standard', '全局默认未被改动（并发任务无全局副作用）')
  // 治理只对部门任务生效
  const mk = (taskId, mode) => {
    const dec = svc.decompose({ task_id: taskId, parent_id: 'T0', children: [{ goal: '检查', task_type: mode === 'department' ? 'security_review' : 'report_analysis', capability: ['evaluation'], output_schema: FINDINGS_SCHEMA }] })
    const nid = dec.created[0].id
    addAttempt(svc, taskId, nid, { gate: dims() })
    setNode(svc, taskId, nid, { status: 'complete', finalModel: 'm1', resultValue: { summary: '无发现' } })
    return nid
  }
  const na = mk(a.taskId, 'department')
  const nb = mk(b.taskId, 'standard')
  const ga = svc.applyGovernance(a.taskId)
  const gb = svc.applyGovernance(b.taskId)
  assert(ga.vetoes.length === 1 && svc.store.getNode(a.taskId, na).status === 'blocked_by_veto', '部门任务：必查证据缺失 → 否决冻结')
  assert(gb.applied === 0 && svc.store.getNode(b.taskId, nb).status === 'complete', '标准任务：治理不介入')
  // auto：按**难度**判定（复杂度 / 规模 / 风险取大 → 难则部门；简单任务即便属安全领域也走标准；
  // 领域相关的治理诉求由主模型显式声明 department，不当难度的替身）
  const autoHard = await start(svc, '复杂重构', { complexity: 0.9, risk: 0.2 }, { text: 'x' }, 'auto')
  const autoBig = await start(svc, '大文档分析', { complexity: 0.3, risk: 0.1, input_tokens: 60000 }, { text: 'x' }, 'auto')
  const autoRisk = await start(svc, '高风险复核', { complexity: 0.2, risk: 0.9 }, { text: 'x' }, 'auto')
  const autoSimple = await start(svc, '简单安全检查', { task_type: 'security_review', domain: 'security', complexity: 0.3, risk: 0.3 }, { text: 'x' }, 'auto')
  assert(autoHard.organizationMode.mode === 'department' && /复杂度高/.test(autoHard.organizationMode.reason), 'auto：复杂度 0.9 → 难 → 部门')
  assert(autoBig.organizationMode.mode === 'department' && /规模大/.test(autoBig.organizationMode.reason), 'auto：输入 6 万 tokens → 规模大 → 部门')
  assert(autoRisk.organizationMode.mode === 'department' && /风险高/.test(autoRisk.organizationMode.reason), 'auto：风险 0.9 → 部门')
  assert(autoSimple.organizationMode.mode === 'standard', 'auto：简单任务 → 标准（领域不构成难度信号）')
  assert(typeof autoHard.organizationMode.difficulty === 'number', 'auto 回执带难度数值（可审计）')
  // 显式声明优先于 auto
  const forced = await start(svc, '难任务但显式标准', { complexity: 0.95, risk: 0.9 }, { text: 'x' }, 'standard')
  assert(forced.organizationMode.mode === 'standard' && /显式声明/.test(forced.organizationMode.reason), '显式声明优先于 auto 判定')
  // 改判：进行中把 B 改为部门（关键操作审批链：先挂起，批准后生效并补齐归属 + 账本），再切回标准
  const onPending = svc.probeApi('mode', { task_id: b.taskId, mode: 'department', by: 'supervisor', reason: '需要治理' })
  assert(onPending.ok === false && onPending.needsApproval === true && Boolean(onPending.requestId), '改判 department 先挂起待批（fail-closed）')
  assert(svc.organizationModeOf(b.taskId) === 'standard' && !svc.store.getNode(b.taskId, nb).probe, '未批准前不改判、不补归属')
  const onApproved = await svc.approveCritical(onPending.requestId, { by: 'supervisor', note: '批准启用治理' })
  const on = onApproved.result
  assert(onApproved.ok && on?.ok && svc.store.getNode(b.taskId, nb).probe, '批准后改判并补齐未归属节点归属')
  assert(svc.ledgerRows().some((g) => g.kind === 'mode' && g.taskId === b.taskId), '任务级模式变更入账本')
  const off = svc.probeApi('mode', { task_id: b.taskId, mode: 'standard', by: 'supervisor' })
  assert(off.mode === 'standard' && svc.applyGovernance(b.taskId).applied === 0, '切回标准：治理停止介入（历史归属保留）')
  // 标准任务上做归属 → 明确拒绝（不静默改字段）；auto 无 task_id → 明确报错
  assert(svc.probeApi('assign', { task_id: b.taskId, node_id: nb }).ok === false, 'standard 任务归属明确拒绝')
  assert(svc.probeApi('mode', { mode: 'auto' }).ok === false, 'auto 缺 task_id 明确报错')
  assert(svc.ledgerVerify().ok, '链保持可校验')
  return `模型选择 2 任务并存 / 治理只作用于部门任务 / auto 按难度四档判定（复杂度·规模·风险·简单）/ 显式优先 / 改判留痕 / 全局默认不变（${svc.organizationMode()}）`
})

// ── 汇总（并清理场景状态目录） ──
for (const dir of SCEN_DIRS) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响结论 */ }
}
const pass = results.filter((r) => r.ok).length
console.log('\n部门探针 × 治理 场景矩阵：')
for (const r of results) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` —— ${r.detail}` : ''}`)
console.log(`\n合计：${pass}/${results.length} 通过`)
if (pass !== results.length) process.exitCode = 1
