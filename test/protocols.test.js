/**
 * 协议层引擎单测：评审协议表（内部一致性）、契约声明解析、必查证据缺口、模板匹配与版本化。
 * 全部为纯函数断言（零 IO、零模型调用、零随机）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  REVIEW_PROTOCOLS, PROMPT_TEMPLATES, CHECK_SEVERITY,
  declaredKeysOf, protocolForProbe, protocolsAll, checklistForNode, missingEvidenceForNode,
  templateKeyOf, templateFor, upsertTemplate, templateLibrary, protocolView, validateProtocolTable
} from '../lib/engine/protocols.js'
import { probeCatalog } from '../lib/engine/probe.js'

const catalog = probeCatalog([])
const builtinIds = catalog.map((p) => p.id)
/** 安全节点契约样例（声明 findings/evidence）。 */
const SEC_SCHEMA = {
  type: 'object', additionalProperties: false,
  properties: { findings: { type: 'array' }, evidence: { type: 'string' } },
  required: ['findings', 'evidence']
}

// ══════════════════ 内置协议表：覆盖与内部一致性 ══════════════════

test('每个内置探针（8 个）都有一份评审协议，且不多不少', () => {
  assert.equal(builtinIds.length, 8)
  for (const id of builtinIds) {
    const p = protocolForProbe(id)
    assert.ok(p, `探针 ${id} 缺评审协议（没有协议的部门等于无人评审）`)
    assert.equal(p.probeId, id)
    assert.ok(p.name && p.aspect, `${id} 协议须有可读名称与职责说明`)
    assert.equal(p.checklist.length >= 3, true, `${id} 检查表过少（评审退化为走过场）`)
  }
  assert.deepEqual(REVIEW_PROTOCOLS.map((p) => p.probeId), builtinIds, '内置协议顺序 = 探针目录顺序（稳定序）')
})

test('协议表内部一致性：requiredEvidence ⊆ evidenceKey、severity/reviewer/minQuality 合法', () => {
  for (const p of REVIEW_PROTOCOLS) {
    const keys = new Set(p.checklist.map((c) => c.evidenceKey).filter(Boolean))
    for (const req of p.requiredEvidence) {
      assert.ok(keys.has(req), `${p.probeId} 的必查证据 ${req} 没有任何检查项落到该键（承诺无人负责）`)
    }
    for (const c of p.checklist) {
      assert.ok(['high', 'medium', 'low'].includes(c.severity), `${p.probeId}/${c.id} 严重度非法`)
      assert.ok(c.evidenceKey === null || typeof c.evidenceKey === 'string', `${p.probeId}/${c.id} evidenceKey 须为串或 null`)
      assert.equal(c.check.trim().length > 0, true, `${p.probeId}/${c.id} 检查描述为空`)
    }
    assert.ok(['probe', 'supervisor'].includes(p.reviewer), `${p.probeId} reviewer 非法`)
    assert.ok(p.minQuality >= 0 && p.minQuality <= 1, `${p.probeId} minQuality 越界`)
  }
  // 高敏部门的质量下限必须严格高于普通部门（否则"可否决"的底气不足）
  assert.equal(protocolForProbe('security').minQuality, 0.9)
  assert.equal(protocolForProbe('compliance').minQuality, 0.9)
  assert.ok(protocolForProbe('testing').minQuality >= 0.85)
  assert.ok(protocolForProbe('knowledge').minQuality < protocolForProbe('security').minQuality)
  // 校验器对合法表返回空违规列表（自检与测试同源）
  assert.deepEqual(validateProtocolTable(), [])
})

test('协议表业务可读性：安全/合规/测试等关键检查确实存在（不是占位文案）', () => {
  const secIds = protocolForProbe('security').checklist.map((c) => c.id)
  for (const id of ['sec-injection', 'sec-authz', 'sec-sensitive-data', 'sec-dependency', 'sec-findings', 'sec-evidence']) {
    assert.ok(secIds.includes(id), `安全协议缺关键检查 ${id}`)
  }
  const cmpIds = protocolForProbe('compliance').checklist.map((c) => c.id)
  for (const id of ['cmp-retention', 'cmp-disclosure', 'cmp-authorization', 'cmp-audit-trail']) {
    assert.ok(cmpIds.includes(id), `合规协议缺关键检查 ${id}`)
  }
  assert.equal(protocolForProbe('testing').requiredEvidence.includes('tests'), true)
  assert.equal(protocolForProbe('release').requiredEvidence.includes('rollback_plan'), true)
  assert.equal(protocolForProbe('operations').requiredEvidence.includes('alerts'), true)
  assert.equal(protocolForProbe('requirements').requiredEvidence.includes('acceptance_criteria'), true)
  assert.equal(protocolForProbe('engineering').requiredEvidence.includes('plan'), true)
  assert.equal(protocolForProbe('knowledge').requiredEvidence.includes('summary'), true)
  // 事实陈述类部门不得自评自签（有硬门槛的领域才由探针自评）
  assert.equal(protocolForProbe('security').reviewer, 'probe')
  assert.equal(protocolForProbe('compliance').reviewer, 'probe')
  assert.equal(protocolForProbe('knowledge').reviewer, 'supervisor')
})

// ══════════════════ declaredKeysOf：契约声明解析 ══════════════════

test('declaredKeysOf：对象 schema / JSON 字符串 schema / 缺失 schema 三种形态', () => {
  assert.deepEqual([...declaredKeysOf({ type: 'object', properties: { a: {}, b: {} } })], ['a', 'b'])
  assert.deepEqual([...declaredKeysOf(JSON.stringify({ type: 'object', properties: { x: {} } }))], ['x'], 'JSON 串 schema 须能解析')
  // 双层序列化（调用方把 schema 存成字符串又存了一次）也要兼容
  assert.deepEqual([...declaredKeysOf(JSON.stringify(JSON.stringify({ properties: { y: {} } })))], ['y'])
  assert.equal(declaredKeysOf(null).size, 0, '无 schema → 空承诺集（不得当已声明）')
  assert.equal(declaredKeysOf(undefined).size, 0)
  assert.equal(declaredKeysOf('{ 坏 JSON').size, 0, '解析失败 → 空集（不抛错，治理链不得因脏数据中断）')
  assert.equal(declaredKeysOf({ type: 'object' }).size, 0, '无 properties → 空集')
  assert.equal(declaredKeysOf({ properties: ['a'] }).size, 0, 'properties 非对象 → 空集')
  assert.equal(declaredKeysOf('[]').size, 0, '顶层数组不是契约 → 空集')
})

// ══════════════════ checklistForNode：declared 标记 ══════════════════

test('checklistForNode：按节点契约标记 declared（含 null 证据键的评审结论项）', () => {
  const full = checklistForNode({ output_schema: SEC_SCHEMA }, { probeId: 'security' })
  assert.equal(full.probeId, 'security')
  assert.equal(full.protocol.probeId, 'security')
  const byKey = Object.fromEntries(full.items.map((it) => [it.id, it]))
  assert.equal(byKey['sec-findings'].declared, true, '契约声明 findings → 已声明')
  assert.equal(byKey['sec-evidence'].declared, true, '契约声明 evidence → 已声明')
  // 无 evidenceKey 的检查是"评审结论"类：不依赖产出字段，恒视为已声明（否则评审面板全是假红）
  assert.equal(byKey['sec-injection'].evidenceKey, null)
  assert.equal(byKey['sec-injection'].declared, true)

  const partial = checklistForNode({ output_schema: { properties: { findings: {} } } }, { probeId: 'security' })
  const p = Object.fromEntries(partial.items.map((it) => [it.id, it]))
  assert.equal(p['sec-findings'].declared, true)
  assert.equal(p['sec-evidence'].declared, false, '未声明 evidence → 未声明')

  const none = checklistForNode({}, { probeId: 'security' })
  assert.equal(none.items.every((it) => it.evidenceKey === null || it.declared === false), true, '无契约 → 所有证据键均未声明')

  const strSchema = checklistForNode({ output_schema: JSON.stringify(SEC_SCHEMA) }, { probeId: 'security' })
  assert.equal(strSchema.items.find((it) => it.id === 'sec-evidence').declared, true, '字符串 schema 同样生效')

  // 未知探针 → 不发明检查表
  const unknown = checklistForNode({ output_schema: SEC_SCHEMA }, { probeId: 'no-such-probe' })
  assert.equal(unknown.protocol, null)
  assert.equal(unknown.probeId, null)
  assert.deepEqual(unknown.items, [])
})

// ══════════════════ missingEvidenceForNode：必查证据缺口 ══════════════════

test('missingEvidenceForNode：契约齐备 → 无缺口；缺键 → 按最严检查报缺口', () => {
  assert.deepEqual(missingEvidenceForNode({ output_schema: SEC_SCHEMA }, [], 'security'), [], 'findings/evidence 齐备 → 无缺口')
  const missing = missingEvidenceForNode({ output_schema: { properties: { findings: {} } } }, [], 'security')
  assert.deepEqual(missing.map((m) => m.key), ['evidence'], '缺 evidence')
  assert.equal(missing[0].severity, CHECK_SEVERITY.HIGH, '严重度取为该键背书的最严检查')
  assert.match(missing[0].check, /证据完整/)
  const none = missingEvidenceForNode({}, [], 'compliance')
  assert.deepEqual(none.map((m) => m.key), ['compliance', 'audit'], '无契约 → 全部必查项缺失')
  // 无要求 / 无协议 / 无探针 → 空数组（不报假缺口）
  assert.deepEqual(missingEvidenceForNode({}, [], 'knowledge').map((m) => m.key), ['summary'], 'knowledge 无契约 → 缺 summary')
  assert.deepEqual(missingEvidenceForNode({ output_schema: { properties: { summary: {}, acceptance_criteria: {}, plan: {} } } }, [], 'engineering'), [])
  assert.deepEqual(missingEvidenceForNode({}, [], null), [], '无探针 → 不按任何协议判')
  assert.deepEqual(missingEvidenceForNode({}, [], 'custom-unknown'), [], '未知探针 → 无协议可判（不发明要求）')
})

// ══════════════════ protocolForProbe / protocolsAll：覆盖与顺序 ══════════════════

test('protocolForProbe：磁盘记录覆盖内置（按字段 last-write-wins），未知探针 → null', () => {
  const rows = [
    { probeId: 'security', minQuality: 0.95, requiredEvidence: ['findings'] },
    { probeId: 'security', minQuality: 0.97 } // 后写行权威：它未涉及的字段沿用内置（不是沿用上一行的收窄结果）
  ]
  const p = protocolForProbe('security', rows)
  assert.equal(p.minQuality, 0.97, '同 probeId 取最后一行（last-write-wins）')
  assert.deepEqual(p.requiredEvidence, ['findings', 'evidence'], '后写行未声明必查项 → 该字段回归内置（覆盖行是"完整声明"而非补丁）')
  assert.equal(p.checklist.length, REVIEW_PROTOCOLS.find((x) => x.probeId === 'security').checklist.length, '未覆盖的字段仍用内置检查表')
  // 收窄必查项：单行显式给出非空子集即生效（记录优先）
  assert.deepEqual(protocolForProbe('security', [{ probeId: 'security', requiredEvidence: ['findings'] }]).requiredEvidence, ['findings'])
  assert.equal(protocolForProbe('security').minQuality, 0.9, '无记录 → 纯内置（入参不被污染）')
  // 只改 minQuality 的配置行**不得顺手清空必查证据**（否则一条配置就把安全门禁掏空）
  const onlyMin = protocolForProbe('security', [{ probeId: 'security', minQuality: 0.91 }])
  assert.deepEqual(onlyMin.requiredEvidence, ['findings', 'evidence'], '记录未声明 requiredEvidence → 沿用内置')
  assert.deepEqual(protocolForProbe('security', [{ probeId: 'security', minQuality: 0.91, requiredEvidence: [] }]).requiredEvidence,
    ['findings', 'evidence'], '空数组视为"无意修改"，不回退为无要求')
  assert.equal(protocolForProbe('nope'), null, '未知探针 → null（绝不发明协议）')
  assert.equal(protocolForProbe(''), null)
  assert.equal(protocolForProbe(null), null)
  // 自定义探针：只有显式声明检查表才成立
  assert.equal(protocolForProbe('audit-x', [{ probeId: 'audit-x', name: 'X' }]), null, '仅有名字不算协议')
  const custom = protocolForProbe('audit-x', [{
    probeId: 'audit-x', name: '外部审计', reviewer: 'probe', minQuality: 0.75,
    requiredEvidence: ['log'],
    checklist: [{ id: 'x1', check: '日志留痕完整', evidenceKey: 'log', severity: 'high' }]
  }])
  assert.equal(custom.probeId, 'audit-x')
  assert.equal(custom.reviewer, 'probe')
  assert.equal(custom.minQuality, 0.75)
  assert.deepEqual(custom.checklist[0], { id: 'x1', check: '日志留痕完整', evidenceKey: 'log', severity: 'high' })
  // 非法枚举/越界数值被归一（记录不得把协议改成非法形态）
  const dirty = protocolForProbe('audit-x', [{
    probeId: 'audit-x', reviewer: 'hacker', minQuality: 5,
    checklist: [{ id: 'x1', check: 'c', evidenceKey: '', severity: 'catastrophic' }]
  }])
  assert.equal(dirty.reviewer, 'supervisor', '非法 reviewer → 保守回退监督者')
  assert.equal(dirty.minQuality, 1, '越界 minQuality 被钳制')
  assert.equal(dirty.checklist[0].severity, 'medium', '非法 severity → medium（不得静默升级/降级）')
  assert.equal(dirty.checklist[0].evidenceKey, null, '空 evidenceKey → null')
})

test('protocolsAll：内置序在前、自定义探针按首见序追加（确定性）', () => {
  const rows = [
    { probeId: 'audit-x', name: '外部审计', checklist: [{ id: 'x1', check: 'c1', evidenceKey: null, severity: 'low' }] },
    { probeId: 'security', minQuality: 0.93 },
    { probeId: 'audit-y', name: 'Y 审计', checklist: [{ id: 'y1', check: 'c2', evidenceKey: null, severity: 'low' }] }
  ]
  const all = protocolsAll(rows)
  assert.deepEqual(all.slice(0, 8).map((p) => p.probeId), builtinIds, '内置序在前')
  assert.deepEqual(all.slice(8).map((p) => p.probeId), ['audit-x', 'audit-y'], '自定义按首见序')
  assert.equal(all.find((p) => p.probeId === 'security').minQuality, 0.93)
  const again = protocolsAll(rows)
  assert.deepEqual(again.map((p) => p.probeId), all.map((p) => p.probeId), '重复调用一致（无哈希序依赖）')
  assert.equal(protocolsAll([]).length, 8, '无记录 → 仅内置')
  // 未声明检查表的自定义记录不产生半成品协议行
  assert.equal(protocolsAll([{ probeId: 'ghost' }]).some((p) => p.probeId === 'ghost'), false)
})

// ══════════════════ 模板：键、匹配、确定性 ══════════════════

test('PROMPT_TEMPLATES：至少 10 个版本化模板，覆盖各任务类型，且不承诺执行器没有的工具', () => {
  assert.ok(PROMPT_TEMPLATES.length >= 10, '模板数量不足')
  const covered = new Set(PROMPT_TEMPLATES.flatMap((t) => t.taskTypes))
  for (const need of ['structured_extraction', 'classification', 'summarization', 'rewrite', 'document_analysis', 'planning', 'evaluation', 'code_change', 'statistics', 'general']) {
    assert.ok(covered.has(need), `缺 ${need} 的任务类型覆盖`)
  }
  for (const t of PROMPT_TEMPLATES) {
    assert.equal(t.version, 1, `${t.id} 内置模板版本须为 1（学习出的新版本写磁盘）`)
    assert.ok(t.system && t.instruction && t.outputHint, `${t.id} 三要素齐备`)
    assert.ok(Array.isArray(t.expectations) && t.expectations.length >= 3, `${t.id} 期望项过少`)
    assert.equal(t.probeId === null || typeof t.probeId === 'string', true)
  }
  // 只读四件套以外的工具名一律不得出现在模板里（承诺了执行器没有的能力 = 必然违约）
  const onlyReadTools = ['read', 'glob', 'grep', 'read_image']
  const text = PROMPT_TEMPLATES.map((t) => [t.system, t.instruction, t.outputHint, ...t.expectations].join(' ')).join(' ')
  for (const m of text.matchAll(/\b(web_search|web_fetch|bash|shell|exec|write_file|mcp__[a-z_]*)\b/g)) {
    // 只允许显式否定的提及（当前无此类文案，命中即失败）
    assert.fail(`模板承诺了不可用工具：${m[0]}`)
  }
  assert.ok(onlyReadTools.length === 4)
})

test('templateKeyOf：任务类型排序后拼接（声明顺序不影响键）', () => {
  assert.equal(templateKeyOf({ probeId: 'engineering', taskTypes: ['b', 'a'] }), 'engineering|a,b')
  assert.equal(templateKeyOf({ probeId: null, taskTypes: ['general'] }), '*|general')
  assert.equal(templateKeyOf({}), '*|')
  assert.equal(templateKeyOf({ probeId: 'x', taskTypes: ['a'] }), templateKeyOf({ probeId: 'x', taskTypes: ['a'] }))
})

test('templateFor：四级特异性 + version/id 决胜 + 全不命中 → null', () => {
  const probeTpl = { id: 't-probe-task', version: 1, taskTypes: ['code_change'], probeId: 'engineering' }
  const genericTask = { id: 't-generic-task', version: 1, taskTypes: ['code_change'], probeId: null }
  const probeGeneral = { id: 't-probe-general', version: 1, taskTypes: ['general'], probeId: 'engineering' }
  const genericGeneral = { id: 't-generic-general', version: 1, taskTypes: ['general'], probeId: null }
  const pool = [genericGeneral, probeGeneral, genericTask, probeTpl]
  // ① probe 专属 + 任务类型
  const a = templateFor({ taskType: 'code_change', probeId: 'engineering' }, pool)
  assert.equal(a.id, 't-probe-task')
  assert.equal(a.matchedBy, 'probe+taskType')
  // ② 通用 + 任务类型（探针不匹配时降到普通任务类型模板）
  const b = templateFor({ taskType: 'code_change', probeId: 'testing' }, pool)
  assert.equal(b.id, 't-generic-task')
  assert.equal(b.matchedBy, 'taskType')
  // ③ probe 专属 + general（任务类型无匹配 → 用该探针的通用模板）
  const c = templateFor({ taskType: 'unknown_type', probeId: 'engineering' }, pool)
  assert.equal(c.id, 't-probe-general')
  assert.equal(c.matchedBy, 'probe+general')
  // ④ 通用 general 兜底
  const d = templateFor({ taskType: 'unknown_type', probeId: 'nope' }, pool)
  assert.equal(d.id, 't-generic-general')
  assert.equal(d.matchedBy, 'general')
  // 全不命中 → null（不发明模板）
  assert.equal(templateFor({ taskType: 'x', probeId: 'y' }, [probeTpl]), null)
  assert.equal(templateFor({ taskType: 'x' }, []), null)
})

test('templateFor：内置库命中真实模板（含 probe 专属与 general 兜底），且结果稳定', () => {
  const stats = templateFor({ taskType: 'statistics', probeId: null })
  assert.equal(stats.id, 'stats-extract-records')
  assert.match(stats.instruction, /records/)
  const code = templateFor({ taskType: 'bug_fix', probeId: 'engineering' })
  assert.equal(code.id, 'code-change-minimal', 'engineering 专属模板优先于通用')
  assert.equal(code.matchedBy, 'probe+taskType')
  const fallback = templateFor({ taskType: '从未见过的任务类型', probeId: 'release' })
  assert.equal(fallback.id, 'general-fallback', 'release 无专属模板 → 落到通用兜底')
  assert.equal(fallback.matchedBy, 'general')
  // 幂等：重复调用同结果（同 pool 同输入 → 必同输出）
  assert.deepEqual(templateFor({ taskType: 'summarization', probeId: null }), templateFor({ taskType: 'summarization', probeId: null }))
  // 内置模板自身带 matchedBy，不改动原表（返回新对象）
  assert.equal(PROMPT_TEMPLATES.some((t) => 'matchedBy' in t), false)
})

test('templateFor：同级并列 → version 高者胜，仍并列 → id 升序（确定性）', () => {
  const v1 = { id: 'aaa', version: 1, taskTypes: ['classification'], probeId: null }
  const v2 = { id: 'bbb', version: 2, taskTypes: ['classification'], probeId: null }
  assert.equal(templateFor({ taskType: 'classification' }, [v1, v2]).id, 'bbb', 'version 高者优先')
  const same1 = { id: 'zzz', version: 1, taskTypes: ['classification'], probeId: null }
  const same2 = { id: 'yyy', version: 1, taskTypes: ['classification'], probeId: null }
  assert.equal(templateFor({ taskType: 'classification' }, [same1, same2]).id, 'yyy', '同版本 → id 升序')
  assert.equal(templateFor({ taskType: 'classification' }, [same2, same1]).id, 'yyy', '与入参顺序无关')
})

// ══════════════════ upsertTemplate / templateLibrary：版本化 ══════════════════

test('upsertTemplate：新 id 从 version 1 起、已有 id 版本 +1、samples 累加、追加不改历史', () => {
  const first = upsertTemplate([], { id: 't1', name: 'A', taskTypes: ['rewrite'], system: 's', instruction: 'i', outputHint: 'o', expectations: ['e'], at: 'T1' })
  assert.equal(first.record.version, 1)
  assert.equal(first.record.samples, 0, '未标记 sample → 不计样本')
  assert.equal(first.rows.length, 1)
  assert.equal(first.record.updatedAt, 'T1', 'at 可注入（确定性）')

  const sampled = upsertTemplate(first.rows, { id: 't1', instruction: 'i2', sample: true, at: 'T2' })
  assert.equal(sampled.record.version, 2, '已有 id 版本递增')
  assert.equal(sampled.record.samples, 1, 'sample=true → 样本 +1')
  assert.equal(sampled.record.instruction, 'i2', '新版本覆盖正文')
  assert.equal(sampled.record.name, 'A', '未提供的字段沿用当前版本（不丢上下文）')
  assert.equal(sampled.rows.length, 1, '同 id 只保留最新版本（追加式语义落在版本号与 samples，不堆积同 id 旧行）')
  assert.equal(sampled.rows[0].version, 2)
  assert.equal(first.rows[0].version, 1, '纯函数：入参数组与入参行均未被改写（可回滚）')
  assert.equal(upsertTemplate(sampled.rows, { id: 't1', sample: true, at: 'T3' }).record.version, 3)

  const fresh = upsertTemplate(sampled.rows, { id: 't2', name: 'B', taskTypes: ['general'], sample: true, at: 'T3' })
  assert.equal(fresh.record.version, 1, '新 id 从 1 起')
  assert.equal(fresh.record.samples, 1, '新 id + sample=true → 1')
  assert.equal(fresh.rows.length, 2, '新 id 追加在末尾')
  assert.equal(fresh.rows[1].id, 't2')
  // 无 id → 拒绝入库（不产生匿名记录），入参不被修改
  const noId = upsertTemplate(fresh.rows, { name: 'X' })
  assert.equal(noId.record, null)
  assert.equal(noId.rows.length, 2)
  assert.equal(fresh.rows.length, 2, '纯函数：入参数组不被改动')
})

test('templateLibrary：同 id 最新版本胜；学习行与内置并列展示', () => {
  const rows = [
    { id: 'summarize-condense', version: 1, instruction: '旧', samples: 2 },
    { id: 'summarize-condense', version: 3, instruction: '新', samples: 5 }
  ]
  const lib = templateLibrary(rows)
  const sum = lib.builtin.find((t) => t.id === 'summarize-condense')
  assert.equal(sum.version, 3, '同 id 取最新版本')
  assert.equal(sum.instruction, '新')
  assert.equal(sum.samples, 5)
  assert.equal(sum.probeId, null, '覆盖行未给 probeId → 沿用内置值')
  assert.equal(lib.total, PROMPT_TEMPLATES.length, '覆盖内置不增加总条目数')
  // 学习出的新 id 进 learned；内置 id 归 builtin（按 id 升序，确定性）
  const lib2 = templateLibrary([{ id: 'learned-x', version: 1, taskTypes: ['general'], name: '学习模板' }])
  assert.deepEqual(lib2.learned.map((t) => t.id), ['learned-x'])
  assert.equal(lib2.total, PROMPT_TEMPLATES.length + 1)
  assert.deepEqual(lib2.builtin.map((t) => t.id), PROMPT_TEMPLATES.map((t) => t.id).slice().sort())
  // 乱序/低版本行不会把新版本顶掉
  const lib3 = templateLibrary([{ id: 'summarize-condense', version: 3, instruction: '新' }, { id: 'summarize-condense', version: 1, instruction: '旧' }])
  assert.equal(lib3.builtin.find((t) => t.id === 'summarize-condense').instruction, '新')
  assert.deepEqual(templateLibrary([]).learned, [])
})

// ══════════════════ protocolView：CLI/控制台视图 ══════════════════

test('protocolView：形状正确（探针摘要 + 模板总数）', () => {
  const view = protocolView()
  assert.equal(view.probes.length, 8)
  assert.equal(view.templates, PROMPT_TEMPLATES.length)
  const sec = view.probes.find((p) => p.probeId === 'security')
  assert.deepEqual(Object.keys(sec).sort(), ['checklistCount', 'minQuality', 'name', 'probeId', 'requiredEvidence', 'reviewer'])
  assert.equal(sec.reviewer, 'probe')
  assert.equal(sec.minQuality, 0.9)
  assert.deepEqual(sec.requiredEvidence, ['findings', 'evidence'])
  assert.equal(sec.checklistCount, protocolForProbe('security').checklist.length)
  // 磁盘覆盖反映到视图；自定义协议（即使探针目录里没有）也列出——磁盘有据却看不见才是治理盲区
  const over = protocolView([
    { probeId: 'security', minQuality: 0.94 },
    { probeId: 'audit-x', name: '外部审计', checklist: [{ id: 'x1', check: 'c', evidenceKey: null, severity: 'low' }] }
  ])
  assert.equal(over.probes.find((p) => p.probeId === 'security').minQuality, 0.94)
  assert.equal(over.probes.some((p) => p.probeId === 'audit-x'), true)
  assert.deepEqual(over.probes.map((p) => p.probeId).slice(0, 8), builtinIds, '内置序稳定')
})

test('validateProtocolTable：识别违规表（必查无检查、非法枚举、空检查表）', () => {
  const problems = validateProtocolTable([
    { probeId: 'p1', reviewer: 'nobody', minQuality: 2, requiredEvidence: ['a'], checklist: [{ id: 'c1', check: 'x', evidenceKey: null, severity: 'fatal' }] },
    { probeId: 'p2', reviewer: 'probe', minQuality: 0.5, requiredEvidence: [], checklist: [] },
    { probeId: '', reviewer: 'probe', minQuality: 0.5, requiredEvidence: [], checklist: [{ id: 'c', check: '', evidenceKey: null, severity: 'low' }] }
  ])
  const codes = problems.map((p) => p.code)
  for (const need of ['invalid-reviewer', 'invalid-min-quality', 'required-evidence-without-check', 'invalid-severity', 'empty-checklist', 'missing-probe-id', 'empty-check-text']) {
    assert.ok(codes.includes(need), `校验器未识别 ${need}`)
  }
  assert.deepEqual(validateProtocolTable([]), [])
})
