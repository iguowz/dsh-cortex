/**
 * 随包 skills 测试：SKILL.md 解析/校验、随包清单、官方 skills 服务注册与隔离失败路径。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BUNDLED_SKILL_NAMES, parseSkillDocument, loadBundledSkill, listBundledSkills, registerCortexSkills
} from '../lib/skills.js'

test('skills: parseSkillDocument 解析 frontmatter 与正文，保留 metadata', () => {
  const md = [
    '---',
    'name: demo-skill',
    'description: 演示技能',
    'whenToUse: 当需要演示时',
    'metadata:',
    '  audience: executor',
    '---',
    '',
    '# 正文',
    '严格输出 JSON。'
  ].join('\n')
  const skill = parseSkillDocument(md, { file: 'C:/demo/SKILL.md' })
  assert.equal(skill.name, 'demo-skill')
  assert.equal(skill.description, '演示技能')
  assert.equal(skill.whenToUse, '当需要演示时')
  assert.equal(skill.content, '# 正文\n严格输出 JSON。')
  assert.equal(skill.source, 'bundled')
  assert.equal(skill.path, 'C:/demo/SKILL.md')
  assert.deepEqual(skill.metadata, { audience: 'executor' })
  // CRLF 与 BOM 归一化（Windows 仓库常见）
  const crlf = parseSkillDocument('\uFEFF---\r\nname: win-skill\r\ndescription: 换行\r\n---\r\n正文\r\n')
  assert.equal(crlf.name, 'win-skill')
  assert.equal(crlf.content, '正文')
  assert.equal(crlf.whenToUse, undefined)
})

test('skills: parseSkillDocument 拒绝缺失/非法 frontmatter、空描述与空正文', () => {
  assert.throws(() => parseSkillDocument('# 无 frontmatter'), /frontmatter/)
  assert.throws(() => parseSkillDocument('---\nname: Bad_Name\ndescription: x\n---\nbody'), /name 非法/)
  assert.throws(() => parseSkillDocument('---\nname: ok-name\ndescription: "  "\n---\nbody'), /description/)
  assert.throws(() => parseSkillDocument('---\nname: ok-name\ndescription: x\n---\n   '), /正文为空/)
  assert.throws(() => parseSkillDocument('---\n- a\n- b\n---\nbody'), /必须是对象/)
  assert.throws(() => parseSkillDocument('---\nname: [\n---\nbody'), /YAML 非法/)
  assert.throws(() => parseSkillDocument(null), /字符串/)
})

test('skills: 随包技能清单完整且内容覆盖 DSH 0.4 契约（无旧 structured_output 依赖）', () => {
  assert.deepEqual([...BUNDLED_SKILL_NAMES], ['cortex-orchestration', 'cortex-structured-json'])
  const skills = listBundledSkills()
  assert.deepEqual(skills.map((s) => s.name), [...BUNDLED_SKILL_NAMES])
  const orchestration = skills.find((s) => s.name === 'cortex-orchestration')
  const structured = skills.find((s) => s.name === 'cortex-structured-json')
  // 监督者技能应列出全部关键工具并说明 MCP/skill 真实边界
  for (const tool of ['cortex_start', 'cortex_decompose', 'cortex_execute', 'cortex_review', 'cortex_recover', 'cortex_probe', 'cortex_eval_cases', 'cortex_l0']) {
    assert.ok(orchestration.content.includes(tool), `监督者技能应包含 ${tool}`)
  }
  assert.ok(orchestration.content.includes('mcp__<server>__<tool>'), '监督者技能说明真实 MCP 工具名')
  assert.ok(orchestration.content.includes('cortex-structured-json'), '监督者技能指向随包结构化技能')
  // 执行器技能明确 0.4 的最终文本契约与禁止编造 MCP
  assert.ok(structured.content.includes('structured_output'), '说明 DSH 0.4 已移除 structured_output 工具')
  assert.ok(structured.content.includes('最终 assistant 文本'), '明确最终文本 JSON 契约')
  assert.ok(structured.content.includes('mcp__<server>__<tool>'), '说明 MCP 工具命名边界')
  // resourceBase 指向技能目录，便于相对资源解析
  assert.equal(orchestration.resourceBase.kind, 'directory')
  assert.ok(orchestration.resourceBase.path.endsWith('skills\\cortex-orchestration') || orchestration.resourceBase.path.endsWith('skills/cortex-orchestration'))
})

test('skills: loadBundledSkill 拒绝未知技能与目录/名称不一致', () => {
  assert.throws(() => loadBundledSkill('not-a-bundled-skill'), /未知的随包技能/)
  // 用临时目录模拟名称错配
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-skills-bad-'))
  try {
    fs.mkdirSync(path.join(root, 'cortex-orchestration'), { recursive: true })
    fs.writeFileSync(path.join(root, 'cortex-orchestration', 'SKILL.md'), '---\nname: other-name\ndescription: x\n---\nbody', 'utf8')
    assert.throws(() => loadBundledSkill('cortex-orchestration', root), /目录名与 frontmatter name 不一致/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('skills: registerCortexSkills 经官方服务注册并返回 disposer；服务缺席不阻断', () => {
  const registered = []
  const disposed = []
  const skillSvc = {
    register(skill) {
      registered.push(skill)
      return () => disposed.push(skill.name)
    }
  }
  const ctx = {
    logger: { warn() {} },
    get: (name) => (name === 'skills' ? skillSvc : undefined)
  }
  const disposers = registerCortexSkills(ctx)
  assert.deepEqual(registered.map((s) => s.name), [...BUNDLED_SKILL_NAMES])
  assert.equal(disposers.length, BUNDLED_SKILL_NAMES.length)
  for (const d of disposers) d()
  assert.deepEqual(disposed, [...BUNDLED_SKILL_NAMES], '插件卸载时回收运行时技能')

  // 无 skills 服务：记录告警但不抛，主插件可继续装载
  const warnings = []
  const noSvc = { logger: { warn: (m) => warnings.push(String(m)) }, get: () => undefined }
  assert.deepEqual(registerCortexSkills(noSvc), [])
  assert.match(warnings[0], /未提供 skills 服务/)

  // 单个注册抛错：继续注册其余项，并记录失败原因
  const again = []
  const warn = []
  const flaky = {
    register(skill) {
      if (skill.name === 'cortex-orchestration') throw new Error('name conflict')
      again.push(skill.name)
      return () => {}
    }
  }
  const ctx2 = { logger: { warn: (m) => warn.push(String(m)) }, get: (n) => (n === 'skills' ? flaky : undefined) }
  const ds = registerCortexSkills(ctx2)
  assert.deepEqual(again, ['cortex-structured-json'], '失败技能不阻断后续技能')
  assert.equal(ds.length, 1)
  assert.match(warn[0], /name conflict/)
})

test('runtime: runtimeSurface 如实报告随包 skills 注册与 MCP 工具可见性', async () => {
  const { CortexService } = await import('../lib/service.js')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-runtime-'))
  try {
    const list = [
      { name: 'cortex-orchestration', description: '监督', whenToUse: '编排', source: 'bundled', provider: 'runtime' },
      { name: 'cortex-structured-json', description: '执行', source: 'bundled', provider: 'runtime' }
    ]
    const skillsSvc = { list: async () => list }
    const toolsSvc = { getAll: () => [{ name: 'read' }, { name: 'skill' }, { name: 'mcp__playwright__navigate' }, { name: 'mcp__comfy__server_info' }, { name: 'write' }] }
    const ctx = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get: (name) => (name === 'skills' ? skillsSvc : name === 'tools' ? toolsSvc : undefined)
    }
    const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
    const r = await svc.runtimeSurface()
    assert.equal(r.ok, true)
    assert.equal(r.executorPreset, 'cortex-readonly')
    assert.equal(r.skills.serviceAvailable, true)
    assert.equal(r.skills.listAvailable, true)
    assert.equal(r.skills.total, 2)
    assert.deepEqual(r.skills.bundled.map((s) => s.name), [...BUNDLED_SKILL_NAMES])
    assert.ok(r.skills.bundled.every((s) => s.registered && s.source === 'bundled'))
    assert.equal(r.tools.mcpCount, 2)
    assert.deepEqual(r.tools.mcpServers, ['comfy', 'playwright'], '按 server 名去重排序，不把工具名当 server')
    assert.equal(r.tools.skillTool, true)
    assert.equal(r.tools.total, 5)

    // 技能服务缺席 + MCP 工具尚未挂载：如实报告，不伪造已注册/已可用
    svc.ctx = { logger: ctx.logger, get: (name) => (name === 'tools' ? { getAll: () => [{ name: 'read' }] } : undefined) }
    const r2 = await svc.runtimeSurface()
    assert.equal(r2.skills.serviceAvailable, false)
    assert.equal(r2.skills.listAvailable, false)
    assert.ok(r2.skills.bundled.every((s) => s.registered === false))
    assert.equal(r2.tools.mcpCount, 0)
    assert.equal(r2.tools.enumerable, true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime: /cortex runtime CLI 格式化随包技能与 MCP 可见性', async () => {
  const { createCommandHandlers } = await import('../lib/cli.js')
  const fake = {
    async runtimeSurface() {
      return {
        executorPreset: 'cortex-readonly',
        skills: {
          serviceAvailable: true, listAvailable: true, total: 7,
          bundled: [
            { name: 'cortex-orchestration', registered: true, source: 'bundled', provider: 'runtime' },
            { name: 'cortex-structured-json', registered: true, source: 'bundled', provider: 'runtime' }
          ]
        },
        tools: {
          enumerable: true, total: 46, mcpCount: 25, mcpServers: ['playwright'],
          mcpTools: ['mcp__playwright__browser_close'], skillTool: true
        }
      }
    }
  }
  const h = createCommandHandlers(fake, {})
  const r = await h.runtime()
  assert.equal(r.kind, 'success')
  assert.match(r.text, /执行器预设: cortex-readonly/)
  assert.match(r.text, /cortex-orchestration/)
  assert.match(r.text, /cortex-structured-json/)
  assert.match(r.text, /MCP 工具: 25 个（playwright）/)
  assert.match(r.text, /技能工具: ✓ skill/)

  const missing = { runtimeSurface: async () => ({ executorPreset: null, skills: { serviceAvailable: false, listAvailable: false, total: 0, bundled: [{ name: 'cortex-orchestration', registered: false }] }, tools: { enumerable: false, total: 0, mcpCount: 0, mcpServers: [], mcpTools: [], skillTool: true } }) }
  const r2 = await createCommandHandlers(missing, {}).runtime()
  assert.match(r2.text, /✗ cortex-orchestration/, '未注册如实标 ✗，不假报成功')
  assert.match(r2.text, /工具目录不可枚举/)
})
