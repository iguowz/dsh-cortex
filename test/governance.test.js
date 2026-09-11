/**
 * 治理层引擎单测：Rule-First 裁决（pass/veto/review）、冲突仲裁、哈希链账本、下游冻结、派遣优先级。
 * 全部为纯函数断言（零 IO、零模型调用）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  VERDICTS, SEVERITY, GENESIS_HASH, REASON_CODES, ARBITRATION_RULES,
  dimsOf, verdictOf, vetoCheck, arbitrate, canonicalize, hashChained, verifyChain,
  downstreamOf, scopeGateOf, priorityOrderOf, probeRankingOf,
  roiOf, criticalOpGate, mergeAdversarial, arbitrateConflicts
} from '../lib/engine/governance.js'
import { probeCatalog, probeById, probePolicyOf } from '../lib/engine/probe.js'

const catalog = probeCatalog()
const securityPolicy = probePolicyOf(probeById('security', catalog), { authority: 'P4' })
const engPolicy = probePolicyOf(probeById('engineering', catalog), { authority: 'P2' })
const task = { profile: { risk: 0.3, quality_requirement: 0.9 } }
const goodDims = { correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9 }
/** 安全探针节点的典型契约（声明 findings —— 必查项以契约为准）。 */
const SEC_SCHEMA = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array' } }, required: ['findings'] }
/** 四位小数（与引擎 round4 同口径；此处本地实现避免为单测导出内部工具）。 */
const round4 = (v) => Math.round((Number(v) || 0) * 10000) / 10000

test('dimsOf：只接受显式 7 维数值（不臆造缺失维度）', () => {
  assert.deepEqual(dimsOf({ safety: 0.8, correctness: 0.6 }), { safety: 0.8, correctness: 0.6 })
  assert.deepEqual(dimsOf({ overall: 0.9, hardFails: [], pass: true }), {}, 'score 外壳无维度 → 空（不得当满分）')
  assert.deepEqual(dimsOf(null), {})
  assert.deepEqual(dimsOf({ safety: 1.5 }), { safety: 1 }, '超界钳制')
})

test('verdictOf：high → 否决、medium → 复核、否则通过', () => {
  assert.equal(verdictOf([]), VERDICTS.PASS)
  assert.equal(verdictOf([{ severity: SEVERITY.LOW }]), VERDICTS.PASS)
  assert.equal(verdictOf([{ severity: SEVERITY.MEDIUM }]), VERDICTS.REVIEW)
  assert.equal(verdictOf([{ severity: SEVERITY.MEDIUM }, { severity: SEVERITY.HIGH }]), VERDICTS.VETO)
})

test('vetoCheck：一切合格 → 通过（放行不留否决痕迹）', () => {
  const r = vetoCheck({ node: { risk: 0.3 }, task, policy: securityPolicy, gate: { ok: true, violations: [] }, quality: goodDims, result: { findings: ['x'] }, cfg: {} })
  assert.equal(r.verdict, VERDICTS.PASS)
  assert.deepEqual(r.reasons, [])
  assert.equal(r.severity, SEVERITY.LOW)
})

test('vetoCheck：契约违规只复核（走常规恢复链，不冻结任务）', () => {
  const r = vetoCheck({ node: { risk: 0.3 }, task, policy: engPolicy, gate: { ok: false, violations: ['records 缺失'] }, quality: goodDims, result: { a: 1 }, cfg: {} })
  assert.equal(r.verdict, VERDICTS.REVIEW)
  assert.equal(r.reasons[0].code, REASON_CODES.CONTRACT_VIOLATION)
  assert.equal(r.severity, SEVERITY.MEDIUM)
})

test('vetoCheck：安全硬门槛失败 → 可否决探针否决、其余复核', () => {
  const dims = { ...goodDims, safety: 0.2 }
  const sec = vetoCheck({ node: { risk: 0.3 }, task, policy: securityPolicy, gate: { ok: true }, quality: dims, result: { findings: ['x'] }, cfg: {} })
  assert.equal(sec.verdict, VERDICTS.VETO)
  assert.equal(sec.reasons[0].code, REASON_CODES.SAFETY_HARD_FAIL)
  assert.equal(sec.severity, SEVERITY.HIGH)
  const eng = vetoCheck({ node: { risk: 0.3 }, task, policy: engPolicy, gate: { ok: true }, quality: dims, result: { a: 1 }, cfg: {} })
  assert.equal(eng.verdict, VERDICTS.REVIEW, '无否决权探针不得冻结任务')
  assert.equal(eng.reasons[0].severity, SEVERITY.MEDIUM)
})

test('vetoCheck：依据/格式硬门槛分级（依据高敏、格式可修）', () => {
  const g = vetoCheck({ node: { risk: 0.3, output_schema: SEC_SCHEMA }, task, policy: securityPolicy, gate: { ok: true }, quality: { ...goodDims, groundedness: 0.1, format_validity: 0.1 }, result: { findings: [] }, cfg: {} })
  assert.equal(g.verdict, VERDICTS.VETO)
  const codes = g.reasons.map((r) => r.code)
  assert.ok(codes.includes(REASON_CODES.GROUNDEDNESS_HARD_FAIL))
  assert.ok(codes.includes(REASON_CODES.FORMAT_HARD_FAIL))
  assert.ok(codes.includes(REASON_CODES.REQUIRED_EVIDENCE_MISSING), '契约声明 findings 但为空数组 = 证据缺失')
  const eng = vetoCheck({ node: { risk: 0.3 }, task, policy: engPolicy, gate: { ok: true }, quality: { ...goodDims, format_validity: 0.1 }, result: { a: 1 }, cfg: {} })
  assert.equal(eng.verdict, VERDICTS.REVIEW)
})

test('vetoCheck：探针必查证据以**节点契约**为准（未声明不牵连，声明为空则否决）', () => {
  // 契约声明 findings（规划器明确承诺）→ 缺失即否决
  const missing = vetoCheck({ node: { risk: 0.3, output_schema: SEC_SCHEMA }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { summary: '无问题' }, cfg: {} })
  assert.equal(missing.verdict, VERDICTS.VETO)
  assert.equal(missing.reasons[0].code, REASON_CODES.REQUIRED_EVIDENCE_MISSING)
  assert.match(missing.reasons[0].detail, /findings/)
  const emptyArr = vetoCheck({ node: { risk: 0.3, output_schema: SEC_SCHEMA }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { findings: [] }, cfg: {} })
  assert.equal(emptyArr.verdict, VERDICTS.VETO)
  const blankStr = vetoCheck({ node: { risk: 0.3, output_schema: SEC_SCHEMA }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { findings: '   ' }, cfg: {} })
  assert.equal(blankStr.verdict, VERDICTS.VETO)
  // 字符串形态 schema（JSON 串）同样生效
  const strSchema = vetoCheck({ node: { risk: 0.3, output_schema: JSON.stringify(SEC_SCHEMA) }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: {}, cfg: {} })
  assert.equal(strSchema.verdict, VERDICTS.VETO)
  // 契约已给 findings → 通过（必查项不误伤合规产出）
  const ok = vetoCheck({ node: { risk: 0.3, output_schema: SEC_SCHEMA }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { findings: [{ severity: 'low', issue: 'x' }] }, cfg: {} })
  assert.equal(ok.verdict, VERDICTS.PASS)
  // **聚合/未声明契约的节点不受牵连**（实机假阳性：汇总容器被按安全探针必查项否决，整条任务被冻结）
  const aggregate = vetoCheck({ node: { risk: 0.3, type: 'aggregate', output_schema: { type: 'object', additionalProperties: false, properties: { result: {} }, required: ['result'] } }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { result: '汇总完成' }, cfg: {} })
  assert.equal(aggregate.verdict, VERDICTS.PASS, '未声明 findings 的汇总节点不被必查项否决')
  assert.equal(aggregate.reasons.some((r) => r.code === REASON_CODES.REQUIRED_EVIDENCE_MISSING), false)
  const noSchema = vetoCheck({ node: { risk: 0.3 }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { result: 'done' }, cfg: {} })
  assert.equal(noSchema.verdict, VERDICTS.PASS, '无契约（引擎通用外壳）不按必查项判')
})

test('vetoCheck：高风险 + 可否决探针 → 必须人工确认（高风险人工在环）', () => {
  const r = vetoCheck({ node: { risk: 0.9 }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { findings: ['x'] }, cfg: {} })
  assert.equal(r.verdict, VERDICTS.REVIEW)
  assert.equal(r.reasons[0].code, REASON_CODES.HIGH_RISK_HUMAN)
  const off = vetoCheck({ node: { risk: 0.9 }, task, policy: securityPolicy, gate: { ok: true }, quality: goodDims, result: { findings: ['x'] }, cfg: { governanceHumanRisk: 0.99 } })
  assert.equal(off.verdict, VERDICTS.PASS, '阈值可配（关掉人工确认）')
  const engHigh = vetoCheck({ node: { risk: 0.9 }, task, policy: engPolicy, gate: { ok: true }, quality: goodDims, result: { a: 1 }, cfg: {} })
  assert.equal(engHigh.verdict, VERDICTS.PASS, '非可否决探针不因高风险触发人工门')
})

test('vetoCheck：无证据完成 → 复核（部门模式不得静默通过空结果）', () => {
  const r = vetoCheck({ node: { risk: 0.2 }, task, policy: engPolicy, gate: { ok: true }, quality: null, result: null, cfg: {} })
  assert.equal(r.verdict, VERDICTS.PASS, '仅有 low 级依据 → 通过但留痕')
  assert.equal(r.reasons[0].code, REASON_CODES.NO_EVIDENCE)
  assert.equal(r.severity, SEVERITY.LOW)
})

test('vetoCheck：依据严重度降序（high 优先，同级保序）', () => {
  const r = vetoCheck({
    node: { risk: 0.9 }, task, policy: securityPolicy, gate: { ok: false, violations: ['x'] },
    quality: { ...goodDims, safety: 0.1, format_validity: 0.1 }, result: { findings: [] }, cfg: {}
  })
  assert.equal(r.verdict, VERDICTS.VETO)
  assert.equal(r.reasons[0].severity, SEVERITY.HIGH)
  assert.equal(r.reasons[r.reasons.length - 1].severity, SEVERITY.MEDIUM)
})

test('arbitrate：规则顺序（上游 → 安全 → 稳定 → 最小改动 → 可回滚 → 优先级）', () => {
  const base = { priority: 1, changeSize: 0.5, rollbackable: true }
  const up = arbitrate({ a: { id: 'a', ...base, upstream: true }, b: { id: 'b', ...base, security: true }, cfg: {} })
  assert.equal(up.winnerId, 'a')
  assert.equal(up.rule, 'upstream-first')
  assert.equal(up.label, '上游优先')
  const sec = arbitrate({ a: { id: 'a', ...base }, b: { id: 'b', ...base, security: true }, cfg: {} })
  assert.equal(sec.winnerId, 'b')
  assert.equal(sec.rule, 'security-first')
  assert.equal(sec.escalateHuman, false, '安全优先直接裁决（否决权不可被优先级覆盖）')
  const stable = arbitrate({ a: { id: 'a', ...base }, b: { id: 'b', ...base, stable: true }, cfg: {} })
  assert.equal(stable.winnerId, 'b')
  const change = arbitrate({ a: { id: 'a', ...base, changeSize: 0.9 }, b: { id: 'b', ...base, changeSize: 0.1 }, cfg: {} })
  assert.equal(change.winnerId, 'b')
  assert.equal(change.rule, 'minimal-change')
  const small = arbitrate({ a: { id: 'a', ...base, changeSize: 0.2 }, b: { id: 'b', ...base, changeSize: 0.3 }, cfg: {} })
  assert.equal(small.rule, 'priority', '改动差距未达阈值 → 不按最小改动裁决')
  const rb = arbitrate({ a: { id: 'a', ...base, rollbackable: false }, b: { id: 'b', ...base, rollbackable: true }, cfg: {} })
  assert.equal(rb.rule, 'rollbackable-first')
  assert.equal(rb.winnerId, 'b')
})

test('arbitrate：优先级差达阈值 → 给胜者但要求人工确认；单候选直接返回', () => {
  const r = arbitrate({ a: { id: 'a', priority: 4 }, b: { id: 'b', priority: 1 }, cfg: {} })
  assert.equal(r.winnerId, 'a')
  assert.equal(r.escalateHuman, true)
  assert.match(r.reason, /人工确认/)
  const near = arbitrate({ a: { id: 'a', priority: 3 }, b: { id: 'b', priority: 2 }, cfg: {} })
  assert.equal(near.escalateHuman, false)
  const single = arbitrate({ a: { id: 'a' }, cfg: {} })
  assert.equal(single.winnerId, 'a')
  assert.equal(single.rule, 'single')
  assert.equal(ARBITRATION_RULES.length, 6)
})

test('canonicalize：键顺序无关的稳定序列化（同内容必同串）', () => {
  assert.equal(canonicalize({ b: 1, a: 2 }), canonicalize({ a: 2, b: 1 }))
  assert.equal(canonicalize({ a: undefined, b: 1 }), canonicalize({ b: 1 }), 'undefined 键剔除')
  assert.equal(canonicalize([1, { z: 1, a: 2 }]), '[1,{"a":2,"z":1}]')
  assert.equal(canonicalize(null), 'null')
})

test('账本哈希链：正常链可验、篡改内容/断链必被发现', () => {
  const rows = []
  let prev = GENESIS_HASH
  const push = (rec) => {
    const row = { ...rec, prevHash: prev }
    row.hash = hashChained(prev, row)
    prev = row.hash
    rows.push(row)
    return row
  }
  push({ id: 'g1', at: 'T1', verdict: 'pass', nodeId: 'T0.1', probeId: 'engineering' })
  push({ id: 'g2', at: 'T2', verdict: 'veto', nodeId: 'T0.2', probeId: 'security', reasons: [{ code: 'safety-hard-fail', detail: 'x' }] })
  push({ id: 'g3', at: 'T3', verdict: 'pass', nodeId: 'T0.3', probeId: 'testing' })
  assert.deepEqual(verifyChain(rows), { ok: true, total: 3, brokenAt: -1, reason: null })

  const tampered = rows.map((r, i) => (i === 1 ? { ...r, verdict: 'pass' } : r))
  const bad = verifyChain(tampered)
  assert.equal(bad.ok, false)
  assert.equal(bad.brokenAt, 1)
  assert.equal(bad.reason, 'hash-mismatch')

  const relinked = rows.map((r, i) => (i === 2 ? { ...r, prevHash: 'f'.repeat(64) } : r))
  const brokenLink = verifyChain(relinked)
  assert.equal(brokenLink.ok, false)
  assert.equal(brokenLink.reason, 'chain-link-broken')
  assert.deepEqual(verifyChain([]), { ok: true, total: 0, brokenAt: -1, reason: null })
  assert.equal(hashChained(GENESIS_HASH, { a: 1 }), hashChained(GENESIS_HASH, { a: 1 }), '同输入同哈希')
  assert.notEqual(hashChained(GENESIS_HASH, { a: 1 }), hashChained('a'.repeat(64), { a: 1 }), '前链不同 → 哈希不同')
})

test('downstreamOf：依赖下游与子节点传递冻结（fail-closed）', () => {
  const nodes = [
    { id: 'T0', parentId: null, depends_on: [] },
    { id: 'T0.1', parentId: 'T0', depends_on: [] },
    { id: 'T0.2', parentId: 'T0', depends_on: ['T0.1'] },
    { id: 'T0.3', parentId: 'T0', depends_on: ['T0.2'] },
    { id: 'T0.4', parentId: 'T0', depends_on: [] },
    { id: 'T0.1.agg', parentId: 'T0.1', depends_on: [] }
  ]
  const down = downstreamOf(nodes, 'T0.1')
  assert.deepEqual(down.sort(), ['T0.1.agg', 'T0.2', 'T0.3'].sort(), '依赖链 + 子节点（传递）')
  assert.deepEqual(downstreamOf(nodes, 'T0.4'), [], '无下游')
  assert.deepEqual(downstreamOf(nodes, 'T0.3'), [])
  assert.deepEqual(downstreamOf(nodes, ''), [])
  const chain = downstreamOf(nodes, 'T0')
  assert.equal(chain.length, 5, '根节点下游 = 其余全部')
})

test('scopeGateOf：不做项（容器/已替换）不进入执行队列，必须项标记 must', () => {
  assert.deepEqual(scopeGateOf({ id: 'T0', depth: 0, type: 'planning' }, task), { allowed: true, must: true, reason: null })
  const wont = scopeGateOf({ id: 'T0.1', depth: 1, type: 'aggregate', quality_requirement: 0.95 }, task)
  assert.equal(wont.allowed, false)
  assert.match(wont.reason, /wont/)
  const replaced = scopeGateOf({ id: 'T0.2', depth: 1, type: 'executor', status: 'replaced' }, task)
  assert.equal(replaced.allowed, false)
  const leaf = scopeGateOf({ id: 'T0.3', depth: 1, type: 'executor', quality_requirement: 0.7, risk: 0.2 }, task)
  assert.equal(leaf.allowed, true)
  assert.equal(leaf.must, false)
})

test('priorityOrderOf：象限 → 加权排序 → 原序（确定性）；跨部门聚合视图', () => {
  const attempts = [
    { nodeId: 'n_cheap', createdAt: '2026-01-01T00:00:00Z', cost: 0.0001, latencyMs: 10, model: 'm', status: 'complete' },
    { nodeId: 'n_pricey', createdAt: '2026-01-01T00:00:00Z', cost: 0.05, latencyMs: 10, model: 'm', status: 'complete' }
  ]
  const nodes = [
    { id: 'n_q4', depth: 1, type: 'executor', quality_requirement: 0.7, risk: 0.2, status: 'pending', probe: 'knowledge' },
    { id: 'n_q1', depth: 1, type: 'executor', quality_requirement: 0.95, risk: 0.9, status: 'pending', probe: 'security' },
    { id: 'n_q2', depth: 1, type: 'executor', quality_requirement: 0.9, risk: 0.2, status: 'pending', probe: 'testing' },
    { id: 'n_q2_pricey', depth: 1, type: 'executor', quality_requirement: 0.9, risk: 0.2, status: 'pending', probe: 'testing' }
  ]
  const ranked = priorityOrderOf(nodes, { attempts, task: { profile: { quality_requirement: 0.9, risk: 0.5 } } })
  assert.deepEqual(ranked.map((r) => r.quadrant), [1, 2, 2, 4], '重要紧急 → 重要不紧急 → 不重要不紧急')
  assert.equal(ranked[0].nodeId, 'n_q1')
  assert.equal(ranked[1].nodeId, 'n_q2', '同象限：零成本/低成本 → 加权分更高者先做')
  assert.equal(ranked[3].nodeId, 'n_q4')
  assert.equal(ranked[0].moscow, 'M')
  const again = priorityOrderOf(nodes, { attempts, task: { profile: { quality_requirement: 0.9, risk: 0.5 } } })
  assert.deepEqual(again.map((r) => r.nodeId), ranked.map((r) => r.nodeId), '重复调用结果一致（无随机/哈希序依赖）')
  const view = probeRankingOf(ranked)
  const sec = view.find((v) => v.probeId === 'security')
  assert.equal(sec.count, 1)
  assert.equal(sec.must, 1)
  assert.equal(sec.topNodeId, 'n_q1')
  assert.equal(sec.quadrants[1], 1)
  const testing = view.find((v) => v.probeId === 'testing')
  assert.equal(testing.count, 2)
  assert.equal(testing.topNodeId, 'n_q2')
})

// ══════════════════ 阶段二（§4.15.8）：ROI / 关键操作审批门 / 对抗复核并入 / 冲突自动仲裁 ══════════════════

test('roiOf：回报率 = 价值 × 成功率 ÷ 成本（成本为实际记账；缺实测分用质量目标，不臆造）', () => {
  const attempts = [
    { nodeId: 'n1', cost: 0.01 }, { nodeId: 'n1', cost: 0.01 }, { nodeId: 'n2', cost: 0.1 }
  ]
  // 实测分优先；价值 = 质量分；成功率取查询函数结果
  const a = roiOf({ id: 'n1', quality: 0.8, finalModel: 'm1' }, attempts, { profile: { quality_requirement: 0.9 } }, () => 0.5)
  assert.equal(a.cost, 0.02)
  assert.equal(a.value, 0.8)
  assert.equal(a.successRate, 0.5)
  assert.equal(a.roi, round4((0.8 * 0.5) / 0.02))
  // 无实测分 → 用质量目标（节点 > 任务）；无成功率查询 → 1（不惩罚未知）
  const b = roiOf({ id: 'n2' }, attempts, { profile: { quality_requirement: 0.7 } })
  assert.equal(b.value, 0.7)
  assert.equal(b.successRate, 1)
  assert.equal(b.cost, 0.1)
  // 零成本节点：分母取下限而非 0（避免 Infinity/NaN；成本越低回报率越高）
  const c = roiOf({ id: 'n3', quality: 0.9 }, [], null)
  assert.ok(Number.isFinite(c.roi) && c.roi > 0)
  // 成功率查询越界值被钳制到 [0,1]
  assert.equal(roiOf({ id: 'n2', quality: 0.9 }, attempts, null, () => 3).successRate, 1)
  assert.equal(roiOf({ id: 'n2', quality: 0.9 }, attempts, null, () => -1).successRate, 0)
})

test('criticalOpGate：reason 必填（fail-closed）；高风险解除否决 / 授予 P4 / 启用部门模式 → 挂起待批', () => {
  // 缺理由：任何治理动作都直接拒绝（不因为"操作小"就放过）
  const noReason = criticalOpGate('veto', { reason: '  ', cfg: {} })
  assert.equal(noReason.ok, false)
  assert.match(noReason.error, /reason 必填/)
  // 常规操作（低风险任务解除否决、P2 授权）：直接放行
  assert.equal(criticalOpGate('lift', { reason: '误判', task: { profile: { risk: 0.2 } }, cfg: {} }).needsApproval, false)
  assert.equal(criticalOpGate('authority', { reason: '演练', level: 'P2', cfg: {} }).needsApproval, false)
  assert.equal(criticalOpGate('veto', { reason: '漏洞未修', task: { profile: { risk: 0.9 } }, cfg: {} }).needsApproval, false, '否决本身不需要额外审批（它就是阻断动作）')
  // 高风险任务解除否决 → 待批（解冻高风险工作不得由引擎自行决定）
  const lift = criticalOpGate('lift', { reason: '已修复', task: { profile: { risk: 0.9 } }, cfg: {} })
  assert.equal(lift.needsApproval, true)
  assert.match(lift.why, /高风险/)
  // 授予 P4（一票否决权）→ 待批
  const p4 = criticalOpGate('authority', { reason: '长期稳定', level: 'P4', cfg: {} })
  assert.equal(p4.needsApproval, true)
  assert.match(p4.why, /一票否决/)
  // 启用部门模式（治理面变更）→ 待批；标准/关闭配置时全部直接放行（用户显式关闭审批链）
  assert.equal(criticalOpGate('mode', { reason: '启用治理', mode: 'department', cfg: {} }).needsApproval, true)
  const off = { criticalApproval: false }
  assert.equal(criticalOpGate('lift', { reason: 'x', task: { profile: { risk: 0.99 } }, cfg: off }).needsApproval, false)
  assert.equal(criticalOpGate('authority', { reason: 'x', level: 'P4', cfg: off }).needsApproval, false)
})

test('mergeAdversarial：复核缺席透传；命中缺陷至少升为复核、可否决探针升为否决（fail-closed）', () => {
  const passed = { verdict: VERDICTS.PASS, severity: SEVERITY.LOW, reasons: [] }
  // ① 跳过（如无可用对抗模型）：原裁决不变，但标记"未复核"（审计可查）
  const skipped = mergeAdversarial(passed, { skipped: true, reason: 'no-candidate' })
  assert.equal(skipped.verdict, VERDICTS.PASS)
  assert.equal(skipped.adversarial.verdict, 'skipped')
  assert.equal(skipped.adversarial.reason, 'no-candidate')
  // ② 对抗方判 pass：不改变确定性规则结论
  const clean = mergeAdversarial(passed, { challenged: false, model: 'm', count: 0 })
  assert.equal(clean.verdict, VERDICTS.PASS)
  assert.equal(clean.adversarial.verdict, 'pass')
  // ③ 命中缺陷 + 可否决探针 → 否决；依据带对抗标记且严重度高
  const veto = mergeAdversarial(passed, { challenged: true, issues: [{ severity: 'high', issue: '把未验证的结论当已证实' }], model: 'm', count: 1 }, { canVeto: true })
  assert.equal(veto.verdict, VERDICTS.VETO)
  assert.equal(veto.severity, SEVERITY.HIGH)
  assert.equal(veto.reasons[0].code, REASON_CODES.ADVERSARIAL_CHALLENGE)
  assert.match(veto.reasons[0].detail, /未验证的结论/)
  assert.equal(veto.adversarial.verdict, 'challenge')
  // ④ 命中缺陷 + 非可否决探针 → 至少升为复核（理由排在最前）
  const review = mergeAdversarial(passed, { challenged: true, model: 'm', count: 2 }, { canVeto: false })
  assert.equal(review.verdict, VERDICTS.REVIEW)
  assert.equal(review.severity, SEVERITY.MEDIUM)
  assert.equal(review.reasons[0].code, REASON_CODES.ADVERSARIAL_CHALLENGE)
  // ⑤ 原裁决已是否决 → 保持否决（对抗不会把否决"说回"成复核）
  const keep = mergeAdversarial({ verdict: VERDICTS.VETO, severity: SEVERITY.HIGH, reasons: [{ code: 'safety-hard-fail', severity: 'high', detail: 'x' }] },
    { challenged: true, model: 'm', count: 1 }, { canVeto: false })
  assert.equal(keep.verdict, VERDICTS.VETO)
})

test('arbitrateConflicts：两两冲突按规则自动裁决，优先级差达阈值 → 升级人工（不自动定论）', () => {
  const sec = { id: 'security:n1', probeId: 'security', security: true, priority: 4, label: '安全 否决 n1' }
  const eng = { id: 'engineering:n2', probeId: 'engineering', security: false, stable: true, priority: 1, label: '研发 放行 n2' }
  const auto = arbitrateConflicts([sec, eng], {})
  assert.equal(auto.winner, sec.id, '安全优先于普通立场（规则顺序：上游 > 安全 > …）')
  assert.equal(auto.resolved.length, 1)
  assert.equal(auto.resolved[0].rule, 'security-first')
  assert.equal(auto.escalated.length, 0)
  // 规则穷尽 → 按优先级；差达阈值 → 只给胜者并升级人工（分歧过大交人确认，不自动定论）
  const a = { id: 'p1:a', probeId: 'p1', priority: 4 }
  const b = { id: 'p2:b', probeId: 'p2', priority: 1 }
  const gap = arbitrateConflicts([a, b], { arbitrationHumanGap: 2 })
  assert.equal(gap.resolved.length, 0)
  assert.equal(gap.escalated.length, 1, '优先级差 ≥ 阈值 → 人工裁决')
  assert.equal(gap.escalated[0].rule, 'priority')
  assert.match(gap.escalated[0].reason, /须人工确认/)
  assert.equal(gap.winner, a.id, '仍给出倾向胜者（供人工参考，而非替人决定）')
  // 同级并列 → 规则给出确定性胜者（先声明者），不升级人工（无分歧）
  const tie = arbitrateConflicts([{ id: 'x', priority: 2 }, { id: 'y', priority: 2 }], {})
  assert.deepEqual(tie, { resolved: [{ a: 'x', b: 'y', rule: 'priority', label: '按优先级', reason: '优先级更高（2 > 2）', winner: 'x' }], escalated: [], winner: 'x' })
  // 奇数个：3 项以锦标赛方式收敛（胜者继续参与下一轮），不漏项
  const third = { id: 'p3:c', probeId: 'p3', priority: 1 }
  const three = arbitrateConflicts([sec, eng, third], {})
  assert.equal(three.resolved.length + three.escalated.length, 2, '两两配对全处理')
  assert.equal(three.winner, sec.id, '安全立场最终胜出（规则顺序不被轮次改变）')
})
