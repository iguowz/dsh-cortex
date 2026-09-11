/**
 * 探针（部门）引擎单测：目录/归属推导/策略只收紧/工具白名单/授权档与 ARF/责任矩阵/健康度。
 * 全部为纯函数断言（零 IO、零模型调用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  AUTHORITY_LEVELS, AUTHORITY_ORDER, DEFAULT_PROBE_ID, PROBE_UNASSIGNED, SUPERVISOR_ACTOR,
  BUILTIN_PROBES, PROBE_DEFAULTS, RESPONSIBILITY_ACTIVITIES,
  probeCatalog, probeById, activeProbes, fallbackProbe, normalizeProbe, matchProbeScope,
  probeForTask, probeForNode, probePolicyOf, resolveToolAllow, authorityRank, authorityLabel,
  clampAuthority, authorityCeilingOf, responsibilityMatrix, assertSingleAccountable, roleOf,
  responsibilityCoverage, outcomeSignalsOf, arfOf, nextAuthority, probeHealthOf, matchName
} from '../lib/engine/probe.js'

const catalog = probeCatalog()

test('探针目录：内置 8 探针齐备，身份/职责/策略完整（否决权仅安全与合规）', () => {
  assert.equal(BUILTIN_PROBES.length, 8)
  assert.deepEqual(catalog.map((p) => p.id), ['requirements', 'engineering', 'testing', 'security', 'compliance', 'release', 'operations', 'knowledge'])
  for (const p of catalog) {
    assert.ok(p.name && p.aspect, `${p.id} 需有名称与职责`)
    assert.ok(p.scope.taskTypes.length > 0 && p.scope.capabilities.length > 0 && p.scope.keywords.length > 0, `${p.id} 管辖范围不得为空`)
    assert.ok(p.policy.toolAllowCeiling.length > 0 && p.policy.toolAllowFloor.length > 0, `${p.id} 工具白名单不得为空`)
    assert.ok(AUTHORITY_ORDER.includes(p.policy.maxAuthority), `${p.id} 授权上限合法`)
  }
  const vetoers = catalog.filter((p) => p.policy.canVeto).map((p) => p.id).sort()
  assert.deepEqual(vetoers, ['compliance', 'security'], '否决权仅安全/合规（三权分立：执行/监督/仲裁分离）')
  for (const id of vetoers) assert.equal(probeById(id, catalog).policy.maxAuthority, 'P4', '可否决探针授权上限必须 P4')
  assert.equal(probeById('testing', catalog).policy.forceGate2, true, '测试探针强制评估器复核（产出即证据，不自证）')
  assert.equal(probeById('knowledge', catalog).policy.maxAuthority, 'P2', '知识沉淀不参与决策（避免沉淀环节反向改结论）')
})

test('探针目录：运行期覆盖生效（启停/策略），但身份字段不可被记录改写', () => {
  const rows = [
    { id: 'testing', status: 'paused', policy: { qualityFloor: 0.95 }, name: '被篡改名', aspect: '被篡改职责' },
    { id: 'security', policy: { requireKeys: ['findings', 'cwe'] } },
    { id: 'audit', name: '审计', aspect: '独立审计方面', scope: { taskTypes: ['audit'] }, policy: {} }
  ]
  const list = probeCatalog(rows)
  const testing = probeById('testing', list)
  assert.equal(testing.status, 'paused', '启停状态可被运行期记录覆盖')
  assert.equal(testing.policy.qualityFloor, 0.95, '策略可被运行期记录覆盖')
  assert.equal(testing.name, '测试', '内置身份不可被记录改名（只增不改不删）')
  assert.equal(testing.aspect.startsWith('验证'), true, '内置职责不可被记录改写')
  assert.deepEqual(probeById('security', list).policy.requireKeys, ['findings', 'cwe'])
  const audit = probeById('audit', list)
  assert.equal(audit.builtin, false)
  assert.equal(audit.policy.maxAuthority, 'P2', '自定义探针取保守默认（不可否决/不可自决）')
  assert.equal(audit.policy.canVeto, false)
  assert.equal(activeProbes(list).some((p) => p.id === 'testing'), false, '停用探针不参与归属')
})

test('探针目录：非法记录跳过；同 id 取最后一行（与 store last-write-wins 同口径）', () => {
  const list = probeCatalog([{ name: '无 id' }, { id: 'release', status: 'paused' }, { id: 'release', status: 'active' }])
  assert.equal(list.length, 8, '非法记录不产生探针')
  assert.equal(probeById('release', list).status, 'active', '同 id 最后一行生效')
  assert.equal(normalizeProbe({}), null, '无 id → null')
})

test('fallbackProbe：配置指定优先，否则研发兜底', () => {
  assert.equal(fallbackProbe(catalog).id, DEFAULT_PROBE_ID)
  assert.equal(fallbackProbe(catalog, { probeDefault: 'knowledge' }).id, 'knowledge')
  assert.equal(fallbackProbe(probeCatalog([{ id: 'knowledge', status: 'paused' }]), { probeDefault: 'knowledge' }).id, 'knowledge')
  const onlyCustom = probeCatalog([{ id: 'solo', name: '独立方面' }]).filter((p) => p.id === 'solo')
  assert.equal(fallbackProbe(onlyCustom).id, 'solo', '目录内无内置时回退首个探针')
  assert.equal(fallbackProbe([]), null)
})

test('管辖范围匹配：任务类型 > 领域 > 能力 > 关键词（specificity 4/3/2/1）', () => {
  const eng = probeById('engineering', catalog)
  assert.deepEqual(matchProbeScope(eng, { taskType: 'code_change' }), { hit: true, by: 'taskType', specificity: 4 })
  assert.deepEqual(matchProbeScope(eng, { domain: 'Engineering' }), { hit: true, by: 'domain', specificity: 3 })
  assert.deepEqual(matchProbeScope(eng, { capabilities: ['complex_reasoning'] }), { hit: true, by: 'capability', specificity: 2 })
  assert.deepEqual(matchProbeScope(eng, { text: '需要修复这个 BUG' }), { hit: true, by: 'keyword', specificity: 1 })
  assert.deepEqual(matchProbeScope(eng, { taskType: 'unknown', text: '无关内容' }), { hit: false, by: null, specificity: 0 })
  assert.equal(matchName('mcp__*', 'mcp__github__search'), true, '前缀通配')
  assert.equal(matchName('*', 'anything'), true)
  assert.equal(matchName('read', 'write'), false)
})

test('归属推导：显式 > 类型 > 领域 > 能力 > 关键词 > 兜底（含 matchedBy 审计与候选）', () => {
  const explicit = probeForTask({ organization: { probe: 'security' }, profile: { task_type: 'code_change' } }, catalog)
  assert.equal(explicit.probeId, 'security')
  assert.equal(explicit.matchedBy, 'explicit')
  const byType = probeForTask({ profile: { task_type: 'test_plan', domain: 'engineering' } }, catalog)
  assert.equal(byType.probeId, 'testing', '任务类型比领域更具体')
  assert.equal(byType.matchedBy, 'taskType')
  const byDomain = probeForTask({ profile: { task_type: 'custom_x', domain: 'legal' } }, catalog)
  assert.equal(byDomain.probeId, 'compliance')
  assert.equal(byDomain.matchedBy, 'domain')
  const byCap = probeForTask({ profile: { task_type: 'custom_x', domain: 'custom_y', capability: ['evaluation'] } }, catalog)
  assert.ok(['testing', 'security', 'compliance', 'knowledge'].includes(byCap.probeId), '能力命中（并列取声明序：测试）')
  assert.equal(byCap.matchedBy, 'capability')
  const byKeyword = probeForTask({ profile: {}, goal: '请把这次故障的日志做一次复盘' }, catalog)
  assert.equal(byKeyword.matchedBy, 'keyword')
  assert.equal(byKeyword.probeId, 'operations')
  const fallback = probeForTask({ profile: { task_type: 'zzz', domain: 'zzz' }, goal: '无关键词' }, catalog)
  assert.equal(fallback.probeId, DEFAULT_PROBE_ID, '未命中 → 兜底研发（绝不阻断执行）')
  assert.equal(fallback.matchedBy, 'fallback')
  assert.ok(Array.isArray(byType.candidates), '候选列表可审计')
  const pausedCatalog = probeCatalog([{ id: 'testing', status: 'paused' }])
  assert.notEqual(probeForTask({ profile: { task_type: 'test_plan' } }, pausedCatalog).probeId, 'testing', '停用探针不参与归属')
  assert.equal(probeForTask({ organization: { probe: 'security' } }, probeCatalog([{ id: 'security', status: 'paused' }])).probeId, DEFAULT_PROBE_ID, '显式指向停用探针 → 兜底')
})

test('节点归属：显式 > 节点自身命中 > 继承任务（inherited 标记）', () => {
  const task = { profile: { task_type: 'test_plan', domain: 'testing' } }
  const inherit = probeForNode({ id: 'T0.1', goal: '无关键词的步骤' }, task, catalog)
  assert.equal(inherit.probeId, 'testing')
  assert.equal(inherit.inherited, true, '继承任务归属')
  const own = probeForNode({ id: 'T0.1', goal: '检查安全漏洞', taskType: 'custom' }, task, catalog)
  assert.equal(own.probeId, 'security', '节点自身关键词命中优先于继承')
  assert.equal(own.inherited, false)
  const explicit = probeForNode({ id: 'T0.1', probe: 'knowledge' }, task, catalog)
  assert.equal(explicit.probeId, 'knowledge')
  assert.equal(explicit.matchedBy, 'explicit')
})

test('探针策略：授权档只降不升越界；P0/P1 禁自验收；否决权仅 P4+探针许可', () => {
  const security = probeById('security', catalog)
  const knowledge = probeById('knowledge', catalog)
  const high = probePolicyOf(knowledge, { authority: 'P4' })
  assert.equal(high.authority, 'P2', '申请 P4 被探针上限压回 P2')
  assert.equal(high.authorityRaised, true, '越权申请留痕（authorityRaised）')
  assert.equal(high.canVeto, false, '非许可探针无否决权')
  const vetoer = probePolicyOf(security, { authority: 'P4' })
  assert.equal(vetoer.canVeto, true)
  assert.equal(vetoer.forceGate2, true, '探针强制评估器复核透传')
  assert.deepEqual(vetoer.requireKeys, ['findings'])
  for (const level of ['P0', 'P1']) {
    assert.equal(probePolicyOf(security, { authority: level }).allowSelfAccept, false, `${level} 禁止自动验收`)
  }
  assert.equal(probePolicyOf(security, { authority: 'P2' }).allowSelfAccept, true)
  assert.equal(authorityRank('P4'), 4)
  assert.equal(authorityRank('X9'), -1, '非法档位 -1（不得静默当 P0）')
  assert.equal(authorityLabel('P3'), '决策')
  assert.equal(authorityLabel('X9'), '')
  assert.equal(clampAuthority('P4', 'P3'), 'P3')
  assert.equal(clampAuthority('bad', 'P3'), 'P2', '非法输入回退默认档（保守）')
  assert.equal(authorityCeilingOf(security, { authorityGlobalCeiling: 'P2' }), 'P2', '全局上限收紧探针上限')
  assert.equal(authorityCeilingOf(security, { authorityGlobalCeiling: 'bad' }), 'P4', '非法全局上限 → 不额外收紧')
  assert.equal(AUTHORITY_LEVELS.P4.label, '否决')
})

test('工具白名单：探针上限 ∩ 节点声明 ∩ 已注册（只收紧、绝不产出未注册名）', () => {
  const eng = probeById('engineering', catalog)
  const registered = ['read', 'glob', 'grep', 'read_image', 'web_search', 'web_fetch', 'skill', 'mcp__github__search', 'tssdp_analyze']
  const fallback = ['read', 'glob', 'grep', 'read_image', 'web_search', 'web_fetch', 'skill', 'mcp__github__search', 'tssdp_analyze']
  const r1 = resolveToolAllow({ probe: eng, node: {}, registered, fallbackAllow: fallback })
  assert.deepEqual(r1.toolAllow.sort(), ['mcp__github__search', 'read', 'read_image', 'glob', 'grep', 'skill', 'web_fetch', 'web_search'].sort(), '通配上限展开到实际注册工具')
  assert.equal(r1.floored, false)
  const r2 = resolveToolAllow({ probe: eng, node: { tool_allow: ['read', 'write', 'pwsh'] }, registered, fallbackAllow: fallback })
  assert.deepEqual(r2.toolAllow, ['read'], '越出上限的工具被剔除（write/pwsh 不在探针上限）')
  assert.deepEqual(r2.dropped.sort(), ['pwsh', 'write'])
  const knowledge = probeById('knowledge', catalog)
  const r3 = resolveToolAllow({ probe: knowledge, node: { tool_allow: ['mcp__github__search'] }, registered, fallbackAllow: fallback })
  assert.deepEqual(r3.toolAllow, ['read', 'glob', 'grep'], '交集为空 → 退回探针只读地板（不得空白名单）')
  assert.equal(r3.floored, true)
  const r4 = resolveToolAllow({ probe: eng, node: { tool_allow: ['write'] }, registered: [], fallbackAllow: null })
  assert.deepEqual(r4.toolAllow, ['read', 'glob', 'grep'], '未注册名剔除后为空 → 地板')
})

test('责任矩阵：每个活动有且仅有一个主责（多主责必须被拒绝）', () => {
  const matrix = responsibilityMatrix(catalog)
  assert.equal(matrix.length, RESPONSIBILITY_ACTIVITIES.length)
  assert.equal(assertSingleAccountable(matrix).ok, true, '真值矩阵唯一主责')
  assert.equal(roleOf('test_gate', 'testing'), 'A/R')
  assert.equal(roleOf('security_disclosure', SUPERVISOR_ACTOR), 'A/R', '安全披露主责在监督者（对外披露属治理职责）')
  assert.equal(roleOf('cross_probe_arbitration', SUPERVISOR_ACTOR), 'A/R')
  const bad = matrix.map((row) => (row.activity === 'test_gate' ? { ...row, roles: { ...row.roles, engineering: 'A' } } : row))
  const res = assertSingleAccountable(bad)
  assert.equal(res.ok, false)
  assert.equal(res.activity, 'test_gate')
  assert.deepEqual(res.owners.sort(), ['engineering', 'testing'])
  const custom = responsibilityMatrix(probeCatalog([{ id: 'audit', name: '审计' }]))
  assert.equal(custom[0].roles.audit, undefined, '自定义探针无矩阵真值 → 不臆造责任')
  const cov = responsibilityCoverage([
    { id: 'n1', probe: 'testing', status: 'complete' },
    { id: 'n2', probe: 'testing', status: 'failed' },
    { id: 'n3', probe: 'security', status: 'blocked_by_veto' }
  ], catalog)
  assert.deepEqual(cov.find((c) => c.probeId === 'testing'), { probeId: 'testing', name: '测试', nodes: 2, completed: 1, failed: 1, blocked: 0 })
  assert.equal(cov.find((c) => c.probeId === 'security').blocked, 1)
  assert.equal(cov.find((c) => c.probeId === 'knowledge').nodes, 0, '无节点探针显示 0（界面标注"未落"）')
})

test('决策一致率信号：首轮通过 / 缓存回放不计重执行 / 验收一致 / 校准偏差', () => {
  const node = { id: 'T0.1', status: 'complete', quality: 0.8 }
  const a = (status, extra = {}) => ({ id: 'a' + Math.random(), nodeId: 'T0.1', status, createdAt: new Date(Date.now() + Math.random()).toISOString(), ...extra })
  const s1 = outcomeSignalsOf(node, [a('complete')], [])
  assert.equal(s1.firstPass, true)
  assert.equal(s1.reviewAligned, null, '无验收决策 → 该信号缺失（不得臆造）')
  const s2 = outcomeSignalsOf(node, [a('complete'), a('complete', { fromCache: true })], [])
  assert.equal(s2.firstPass, true, '缓存回放不算重执行')
  const s3 = outcomeSignalsOf(node, [a('failed'), a('complete')], [])
  assert.equal(s3.firstPass, false)
  const acc = { nodeId: 'T0.1', status: 'complete', next_action: 'accept', createdAt: new Date().toISOString() }
  assert.equal(outcomeSignalsOf(node, [a('complete')], [acc]).reviewAligned, true)
  const rej = { nodeId: 'T0.1', status: 'failed', next_action: 'escalate', createdAt: new Date().toISOString() }
  assert.equal(outcomeSignalsOf(node, [a('complete')], [rej]).reviewAligned, false, '决策与终态矛盾')
  const failNode = { id: 'T0.1', status: 'failed' }
  assert.equal(outcomeSignalsOf(failNode, [a('failed')], [rej]).reviewAligned, true, '拒绝且失败 → 一致')
  const cal = outcomeSignalsOf({ id: 'T0.1', status: 'complete', quality: 0.5 }, [a('complete', { selfCheck: { confidence: 0.9 } })], [])
  assert.equal(cal.calibrationGap, 0.4)
  assert.deepEqual(outcomeSignalsOf({ id: '' }, [], []), { firstPass: null, reviewAligned: null, calibrationGap: null })
})

test('ARF 聚合与授权档演进：证据加分、缺失重归一、全缺 null、违规立即降级、连续达标升级且封顶', () => {
  assert.equal(arfOf({ firstPass: true, reviewAligned: true, calibrationGap: 0 }), 1)
  assert.equal(arfOf({ firstPass: false, reviewAligned: false, calibrationGap: 1 }), 0)
  assert.equal(arfOf({ firstPass: true }), 1, '仅单信号 → 该信号独立成率（重归一）')
  assert.equal(arfOf({}), null, '全缺 → null（不得用 0/1 冒充）')
  assert.equal(arfOf({ calibrationGap: 0.25 }, { arfCalibrationTolerance: 0.5 }), 0.5)
  const cfg = { authorityElevateStreak: 3, authorityArfThreshold: 0.9 }
  assert.deepEqual(nextAuthority({ level: 'P2', arf: 0.95, streak: 0, ceiling: 'P3', cfg }), { level: 'P2', streak: 1, direction: 'hold', reason: 'accumulating' })
  assert.deepEqual(nextAuthority({ level: 'P2', arf: 0.95, streak: 2, ceiling: 'P3', cfg }), { level: 'P3', streak: 0, direction: 'up', reason: 'earned' })
  assert.equal(nextAuthority({ level: 'P3', arf: 0.99, streak: 5, ceiling: 'P3', cfg }).direction, 'hold', '到上限不再升')
  assert.equal(nextAuthority({ level: 'P3', arf: 0.99, streak: 5, ceiling: 'P3', cfg }).reason, 'ceiling-reached')
  assert.deepEqual(nextAuthority({ level: 'P3', arf: 0.2, streak: 2, ceiling: 'P3', cfg }), { level: 'P3', streak: 0, direction: 'hold', reason: 'below-threshold' }, '低于阈值只清计数不降级（避免振荡）')
  assert.deepEqual(nextAuthority({ level: 'P3', violated: true, arf: 0.99, streak: 9, ceiling: 'P4', cfg }), { level: 'P2', streak: 0, direction: 'down', reason: 'violation' }, '违规立即降级')
  assert.equal(nextAuthority({ level: 'P0', violated: true, cfg }).level, 'P0', 'P0 到底不再降')
  assert.equal(nextAuthority({ level: 'P2', arf: null, streak: 1, cfg }).reason, 'insufficient-evidence')
  assert.deepEqual(nextAuthority({ level: 'P1', arf: 0.99, streak: 5, ceiling: 'P4', cfg: { ...cfg, authorityAutoElevate: false } }), { level: 'P1', streak: 6, direction: 'hold', reason: 'auto-elevate-disabled' })
  assert.equal(nextAuthority({ level: 'P3', violated: true, cfg: { ...cfg, authorityAutoElevate: false } }).direction, 'down', '关闭自动升级不影响安全方向降级')
})

test('探针健康度：负载/质量/成本/否决/授权分布聚合，无样本不臆造', () => {
  const rows = {
    nodes: [
      { id: 'n1', probe: 'security', status: 'complete', authority: 'P4', finalModel: 'm1', quality: 0.85 },
      {
        id: 'n2', probe: 'security', status: 'blocked_by_veto', authority: 'P3', finalModel: 'm2',
        // 7 维对象（Gate2 原始输出形态）：折算必须标量化（否则界面 NaN）
        quality: { correctness: 0.5, completeness: 0.5, instruction_following: 0.5, consistency: 0.5, groundedness: 0.5, format_validity: 0.5, safety: 0.5 }
      },
      { id: 'n3', probe: 'testing', status: 'complete', qualityScore: 0.7 }
    ],
    attempts: [
      { nodeId: 'n1', latencyMs: 100, fromCache: false },
      { nodeId: 'n2', latencyMs: 300, fromCache: true }
    ],
    usage: [
      { nodeId: 'n1', cost: 0.002, tokens: { input: 10, output: 5, cached: 1 } },
      { nodeId: 'n3', cost: 9, tokens: { input: 1, output: 1, cached: 0 } }
    ],
    ledger: [
      { probeId: 'security', verdict: 'veto' },
      { probeId: 'security', verdict: 'pass' },
      { probeId: 'testing', verdict: 'review' }
    ]
  }
  const h = probeHealthOf('security', rows)
  assert.equal(h.nodes, 2)
  assert.equal(h.completed, 1)
  assert.equal(h.blocked, 1)
  assert.equal(h.cost, 0.002, '只统计本探针节点成本')
  assert.deepEqual(h.tokens, { input: 10, output: 5, cached: 1 })
  assert.equal(h.quality, 0.675, '质量取本探针节点均值；7 维对象折算为标量（不出现 NaN）')
  assert.equal(h.scoreSamples, 2)
  assert.equal(h.latencyAvgMs, 200)
  assert.equal(h.cacheHits, 1)
  assert.equal(h.vetoes, 1)
  assert.deepEqual(h.authority, { P0: 0, P1: 0, P2: 0, P3: 1, P4: 1 })
  assert.deepEqual(h.models.sort(), ['m1', 'm2'])
  const empty = probeHealthOf('knowledge', rows)
  assert.equal(empty.nodes, 0)
  assert.equal(empty.quality, null, '无样本 → null（不冒充实测 0 分）')
  assert.equal(empty.lastAt, null)
})

test('常量与默认：未归属占位、监督者主体、默认策略保守', () => {
  assert.equal(PROBE_UNASSIGNED, 'unassigned')
  assert.equal(SUPERVISOR_ACTOR, 'supervisor')
  assert.equal(PROBE_DEFAULTS.policy.canVeto, false)
  assert.equal(PROBE_DEFAULTS.policy.maxAuthority, 'P2')
  assert.deepEqual(PROBE_DEFAULTS.policy.toolAllowCeiling, ['read', 'glob', 'grep', 'read_image'])
  assert.equal(probeById('nope', catalog), null)
})
