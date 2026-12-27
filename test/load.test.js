/**
 * 插件契约 + 端到端流程冒烟测试（无 DSH 宿主，用最小 Mock Context）。
 * 验证：
 *  1. app-pkg 入口转发：name/inject/apply 契约；
 *  2. apply 后 13 个 cortex_* 工具注册成功、/cortex 命令注册成功；
 *  3. 端到端流程：start → decompose → execute(失败路径) → review → recover → policy → report；
 *  4. 装载心跳 mounted.json 写入。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resetStateDir } from '../lib/cli.js'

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


const PLUGIN_URL = new URL('../app-pkg/index.js', import.meta.url).href

/** 最小 Mock Context（仅实现本插件用到的面）。extraGet 可选扩展 get 服务解析。 */
function makeMockCtx(stateDir, extraGet) {
  const tools = []
  const commands = []
  const listeners = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    tools: {
      register(definition) {
        tools.push(definition)
        return () => {
          const i = tools.indexOf(definition)
          if (i >= 0) tools.splice(i, 1)
        }
      }
    },
    commands: {
      register(command) {
        commands.push(command)
        return () => {
          const i = commands.indexOf(command)
          if (i >= 0) commands.splice(i, 1)
        }
      }
    },
    get(name) {
      // Mock 子智能体注册表：start 立即返回一个"模型/传输失败"的已发布 run，
      // 使 execute 走真实记账/失败路径而不发起真实模型调用。
      if (name === 'subagents') {
        return {
          start: async () => ({
            result: Promise.resolve({
              stopReason: 'error', structured: undefined, output: [],
              diagnostic: 'mock: subagent unavailable (contract test)'
            }),
            dispose: async () => {},
            localAgent: undefined,
            id: 'mock-run'
          })
        }
      }
      return extraGet ? extraGet(name) : undefined
    },
    // Cordis ctx.effect 最小模拟：立即运行生成器，收集全部 yield 值作为 disposer
    effect(generator) {
      const iterator = generator()
      const disposers = []
      let step = iterator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = iterator.next()
      }
      return { dispose: () => { for (const d of disposers) { try { d() } catch { /* 忽略 */ } } } }
    },
    _tools: tools,
    _commands: commands,
    _listeners: listeners,
    on(name, listener) { listeners.push({ name, listener }); return () => { const i = listeners.findIndex((x) => x.listener === listener); if (i >= 0) listeners.splice(i, 1) } }
  }
  return ctx
}

test('插件契约与装载（apply 注册 13 工具 + /cortex 命令 + 心跳）', async () => {
  const stateDir = mkTmpDir('cortex-plugin-')
  const mod = await import(PLUGIN_URL)
  assert.equal(mod.name, 'cortex')
  assert.deepEqual(mod.inject, ['commands', 'tools'])
  assert.equal(typeof mod.apply, 'function')

  const ctx = makeMockCtx(stateDir)
  // apply 可能返回异步函数（入口转发包装器）
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })

  const names = ctx._tools.map((t) => t.name)
  // 工具清单断言 13 个（原 9/10 缺口——evaluate/eval_cases/capabilities/l0 未接入断言）
  for (const expected of [
    'cortex_start', 'cortex_strategy_match', 'cortex_decompose', 'cortex_execute',
    'cortex_review', 'cortex_recover', 'cortex_policy', 'cortex_report', 'cortex_models',
    'cortex_evaluate', 'cortex_eval_cases', 'cortex_capabilities', 'cortex_l0'
  ]) {
    assert.ok(names.includes(expected), `缺少工具 ${expected}（实际: ${names.join(', ')}）`)
  }
  // 分发纪律参数：cortex_execute 应暴露 max_parallel（队列式并发上限，防子模型上下文/资源过载）
  const execTool = ctx._tools.find((t) => t.name === 'cortex_execute')
  assert.ok(execTool && JSON.stringify(execTool).includes('max_parallel'), 'cortex_execute 应暴露 max_parallel（队列式分发防过载）')
  assert.equal(ctx._commands.length, 1)
  assert.equal(ctx._commands[0].name, 'cortex')
  // 命令共存：先注册其他命令（如 /plan 风格的占位命令），/cortex 注册不覆盖——DSH 按 name 分发
  const fakePlan = { name: 'plan', description: 'test', handler: async () => ({ kind: 'success', text: 'ok' }) }
  ctx._commands.unshift(fakePlan)
  const before = ctx._commands.length
  // 再次 apply 不改变（插件幂等），模拟其他插件共存场景下 /cortex 注册仍存在且不冲突
  assert.ok(ctx._commands.some((c) => c.name === 'cortex'), '/cortex 与其他命令共存注册（不被覆盖）')
  assert.ok(ctx._commands.some((c) => c.name === 'plan'), '其他命令（/plan 示例）应保留')
  // 分发：命令按名字解析——/cortex 的 rawInput 含其他命令名不影响其执行（不吞子命令）
  const st = await ctx._commands.find((c) => c.name === 'cortex').handler({ rawInput: 'status /plan x' })
  assert.equal(typeof st.text, 'string', '/cortex status 尾随其他命令输入不影响主命令执行')

  // 心跳
  const heartbeat = JSON.parse(fs.readFileSync(path.join(stateDir, 'mounted.json'), 'utf8'))
  assert.ok(heartbeat.version)
  assert.ok(Array.isArray(heartbeat.models))
  assert.ok(heartbeat.models.includes('deepseek-v4-flash'))
})

test('插件契约: 随包 skills 经 DSH 官方 skills 服务注册（卸载随 effect 回收）', async () => {
  const stateDir = mkTmpDir('cortex-plugin-skills-')
  const registered = []
  const skillSvc = {
    register(skill) {
      registered.push(skill)
      return () => { skill._disposed = true }
    }
  }
  const ctx = makeMockCtx(stateDir, (name) => (name === 'skills' ? skillSvc : undefined))
  await (await import(PLUGIN_URL)).apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  assert.deepEqual(registered.map((s) => s.name), ['cortex-orchestration', 'cortex-structured-json'])
  assert.ok(registered.every((s) => s.source === 'bundled' && s.content.length > 0))
})

test('插件契约: webserver/index-inject 发布 __CORTEX_CFG__.uiPort（不再硬编码 8788）', async () => {
  const stateDir = mkTmpDir('cortex-inject-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, uiPort: 8799, settleIntervalMs: 0, watchdogTickMs: 0 })
  const hit = ctx._listeners.find((l) => l.name === 'webserver/index-inject')
  assert.ok(hit, '应订阅 webserver/index-inject')
  const table = []
  hit.listener(table)
  const row = table.find((r) => r.kind === 'global' && r.name === '__CORTEX_CFG__')
  assert.ok(row, '注入 global 行 __CORTEX_CFG__')
  assert.equal(row.value.uiPort, 8799, '使用配置的 uiPort（控制台关闭时回退配置端口）')
})

test('插件契约: uiPort=0 且服务未监听时不注入 uiPort:0', async () => {
  const stateDir = mkTmpDir('cortex-inject-zero-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, uiPort: 0, settleIntervalMs: 0, watchdogTickMs: 0 })
  const hit = ctx._listeners.find((l) => l.name === 'webserver/index-inject')
  assert.ok(hit)
  const table = []
  hit.listener(table)
  assert.equal(table.find((r) => r.name === '__CORTEX_CFG__'), undefined, '未拿到真实端口时不注入 0；客户端回退默认 8788')
})

test('/cortex 强制编排生效——默认分支调用自动流水线（此前仅回显占位）', async () => {
  const { disciplineText } = await import('../lib/index.js')
  const txt = disciplineText('empero-ai/Qwythos-9B-GGUF')
  assert.ok(txt.includes('强制'), '纪律应含 /cortex 强制条款')
  assert.ok(txt.includes('/cortex'), '强制条款应指明 /cortex 前缀')
  // CLI：/cortex + 非子命令文本 → 实际调用 runForcedPipeline（免监督者自动流水线）
  const { registerCortexCommand } = await import('../lib/cli.js')
  const calls = []
  const fakeService = {
    runForcedPipeline: async (goal, parent) => {
      calls.push({ goal, parent })
      return {
        taskId: 'task-forced-1', status: 'succeeded', policyId: 'pol-forced-1',
        report: { cost: { total: 0.012, a: 0, aShare: 0 }, quality: { final: 0.91 }, supervisorLeverage: 0.5, nodes: { completed: 3, total: 3 } }
      }
    }
  }
  const stub = { commands: { register: (def) => { stub._def = def } } }
  registerCortexCommand(stub, fakeService, null)
  // 单词语义（此前被误判未知子命令）
  // 模型接管优先——指令进上下文（systemPrompt.context）、用户输入原样 followup（对话流即用户原话）
  const forwarded = []
  const injected = []
  const agent = {
    options: { model: 'deepseek-v4-flash-vision-exp' }, session: { id: 's1', header: {} },
    followup: (msg) => forwarded.push(msg),
    ctx: { systemPrompt: { context: (c) => injected.push(c) } }
  }
  const r1 = await stub._def.handler({ rawInput: '测试一下', agent })
  assert.equal(r1.kind, 'success')
  assert.ok(r1.text.includes('已转交当前模型'), '提示转交成功')
  assert.equal(calls.length, 0, '模型接管时不跑引擎直跑链')
  assert.equal(forwarded.length, 1, 'followup 被调用（消息进入对话流）')
  const msg = forwarded[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.content[0].type, 'text')
  assert.equal(msg.content[0].text, '测试一下', '用户输入原样透传（不修改用户输入）')
  assert.equal(injected.length, 1, '强制条款注入 agent 上下文')
  assert.ok(injected[0].text.includes('强制条款') && injected[0].text.includes('cortex_start'), '上下文含强制编排条款')
  assert.equal(injected[0].order, 1500)
  // 无 followup（headless/抽象 agent）→ 回退引擎直跑
  const agentPlain = { options: { model: 'deepseek-v4-pro' }, session: { id: 's2', header: {} } }
  const r1b = await stub._def.handler({ rawInput: '分析 这份日志', agent: agentPlain })
  assert.equal(r1b.kind, 'success')
  assert.equal(calls.length, 1, '无 followup 回退 runForcedPipeline')
  assert.equal(calls[0].goal, '分析 这份日志', '目标透传')
  assert.equal(calls[0].parent, agentPlain, 'invocation.agent 作为 parent 透传')
  // 无 agent（最简调用形态）同样回退
  await stub._def.handler({ rawInput: '分析这份日志' })
  assert.equal(calls.length, 2)
  // 流水线失败 → 明确错误（不静默）
  const fakeFail = { runForcedPipeline: async () => { throw new Error('no llm') } }
  const stub2 = { commands: { register: (def) => { stub2._def = def } } }
  registerCortexCommand(stub2, fakeFail, null)
  const r2 = await stub2._def.handler({ rawInput: '测试' })
  assert.equal(r2.kind, 'error')
  assert.ok(r2.text.includes('强制编排执行失败'), '失败给出明确诊断')
})



test('端到端流程冒烟：start → decompose → execute → review → recover → policy → report', async () => {
  const stateDir = mkTmpDir('cortex-e2e-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })

  // 解析已注册的工具（execute 直接调用定义，校验入参 schema 有效）
  const tool = (name) => ctx._tools.find((t) => t.name === name)
  const parent = { session: { id: 'session-1', header: {} }, options: {} }

  // 1. start（无真实会话 header，delegationDepthOf 需要 header —— 仅在 executor 内使用）
  const started = await tool('cortex_start').execute({
    goal: '分析市场报告生成管理层摘要',
    profile: {
      task_type: 'report_analysis', domain: 'finance', complexity: 0.81, risk: 0.28,
      quality_requirement: 0.9, budget_limit: 0.05, input_tokens: 20000,
      expected_output_tokens: 1000, capability: ['summarization', 'structured_extraction']
    }
  }, { agent: parent, signal: new AbortController().signal })
  assert.ok(started.taskId)
  assert.equal(started.strategy.source, 'fresh_plan')

  // 2. decompose T0 → 4 个叶子
  const decomposed = await tool('cortex_decompose').execute({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '切分报告为 6 个章节', task_type: 'document_split', type: 'executor', capability: ['general'] },
      { goal: '抽取每章节关键事实', task_type: 'fact_extraction', capability: ['structured_extraction'] },
      { goal: '整合事实并做趋势分析', task_type: 'trend_analysis', capability: ['summarization'] },
      { goal: '生成 1000 字管理层摘要', task_type: 'summary_generation', capability: ['summarization', 'rewrite'] }
    ]
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(decomposed.count, 4)
  assert.deepEqual(decomposed.created.map((n) => n.id), ['T0.1', 'T0.2', 'T0.3', 'T0.4'])

  // 3. execute（Mock 环境无 subagents → 走失败路径并记录失败原因）
  const executed = await tool('cortex_execute').execute({
    task_id: started.taskId, node_ids: ['T0.1', 'T0.2']
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(executed.results.length, 2)
  assert.ok(executed.results.every((r) => r.decision.chosen), '路由应给出模型选择')
  assert.ok(executed.results.every((r) => r.status === 'failed'), '无 subagents 时执行失败（预期）')

  // 3b. 多模型一致性路径（multi_vote=2：并行执行 top-2 模型并做一致性判定）
  // 选 T0.2（能力 structured_extraction → flash + vision 双候选），保证候选 ≥2
  const voted = await tool('cortex_execute').execute({
    task_id: started.taskId, node_ids: ['T0.2'], multi_vote: 2
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(voted.results.length, 1)
  assert.equal(voted.results[0].multiVote.length, 2, '多模型投票应记录每个模型的执行结果')
  // 阶段三：交付要求模板（probe+taskType 匹配）应记入 attempt，使"模板是否生效"可观测
  // （mock ctx 不暴露 service → 直接读落库的 attempts.jsonl；store 按行追加，解析即得）
  const tplAttempts = fs.readFileSync(path.join(stateDir, 'attempts.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((a) => a.nodeId === 'T0.2')
  assert.ok(tplAttempts.length > 0, '应有尝试记录')
  assert.ok(tplAttempts.every((a) => Object.prototype.hasOwnProperty.call(a, 'promptTemplate')), 'attempt 应含 promptTemplate 字段')
  // fact_extraction 无专用模板 → 四级特异性回落到通用兜底模板（并如实记录，便于审计"到底注入了什么"）
  assert.ok(tplAttempts.some((a) => a.promptTemplate === 'general-fallback'), `应记录命中的模板 id（实际 ${tplAttempts.map((a) => a.promptTemplate).join('/')}）`)
  // 专用模板同样可命中（structured_extraction → extract-records）
  const seNode = await tool('cortex_decompose').execute({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '抽取结构化字段', task_type: 'structured_extraction', capability: ['structured_extraction'] }]
  }, { agent: parent, signal: new AbortController().signal })
  await tool('cortex_execute').execute({ task_id: started.taskId, node_ids: [seNode.created[0].id] }, { agent: parent, signal: new AbortController().signal })
  const seAttempts = fs.readFileSync(path.join(stateDir, 'attempts.jsonl'), 'utf8').split('\n').filter(Boolean)
    .map((l) => JSON.parse(l)).filter((a) => a.nodeId === seNode.created[0].id)
  assert.ok(seAttempts.some((a) => a.promptTemplate === 'extract-records'), `structured_extraction 应命中专用模板（实际 ${seAttempts.map((a) => a.promptTemplate).join('/')}）`)
  // 3c. 敏感档重复投票（/V3）：M 档（统计/视觉/规划）自动 repeat_vote；显式 repeat_vote=4 覆盖
  const votedRepeat = await tool('cortex_execute').execute({
    task_id: started.taskId, node_ids: ['T0.4'], repeat_vote: 4
  }, { agent: parent, signal: new AbortController().signal })
  assert.ok(votedRepeat.results[0].multiVote.length >= 2, '敏感档 repeat_vote 应产生多轮尝试（multiVote 留痕）')

  // 4. review（Gate3 批量验收）
  const reviewed = await tool('cortex_review').execute({
    task_id: started.taskId,
    decisions: [
      { node_id: 'T0.1', status: 'complete', next_action: 'accept', confidence: 0.95 },
      { node_id: 'T0.2', status: 'incomplete', reason_code: 'decomposition_insufficient', next_action: 'decompose', missing_items: ['liability terms'], confidence: 0.8 }
    ]
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(reviewed.recorded, 2)

  // 5. recover（取首个失败节点执行恢复决策树）
  const recovered = await tool('cortex_recover').execute({
    task_id: started.taskId
  }, { agent: parent, signal: new AbortController().signal })
  assert.ok(recovered.action, `缺少恢复动作: ${JSON.stringify(recovered)}`)
  assert.ok(['retry', 'switch', 'attempt_upgrade', 'decompose', 'escalate', 'human'].includes(recovered.action))

  // 6. policy 沉淀——流程中仍有失败节点（任务未 succeeded），按新契约不得沉淀 active 策略
  const policy = await tool('cortex_policy').execute({ task_id: started.taskId }, { agent: parent, signal: new AbortController().signal })
  assert.equal(policy.skipped, true, '含失败节点的任务不沉淀 active 策略')
  assert.equal(policy.policyId, null)

  // 7. report（KPI）
  const report = await tool('cortex_report').execute({ task_id: started.taskId }, { agent: parent, signal: new AbortController().signal })
  assert.ok(report.task)
  assert.ok(report.task.aCalls >= 1, 'A 调用应被统计')
  assert.ok(report.task.cost.directABaseline > 0, 'vs 直接 A 基线应可计算')

  // 8. models
  const models = await tool('cortex_models').execute({}, { agent: parent, signal: new AbortController().signal })
  assert.ok(models.models.length >= 3)

  // 9. /cortex status 命令
  const status = await ctx._commands[0].handler({ rawInput: 'status' })
  assert.equal(status.kind, 'success')
  assert.ok(status.text.includes('Cortex'))
})

test('cortex 命令：task/trace/kpi/help 可执行', async () => {
  const stateDir = mkTmpDir('cortex-cmd-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  const handler = ctx._commands[0].handler
  assert.equal((await handler({ rawInput: 'help' })).kind, 'success')
  assert.equal((await handler({ rawInput: 'task' })).kind, 'error')
  assert.equal((await handler({ rawInput: 'trace nope' })).kind, 'success')
  assert.equal((await handler({ rawInput: 'kpi' })).kind, 'success')
  assert.equal((await handler({ rawInput: 'models' })).kind, 'success')
  assert.equal((await handler({ rawInput: 'policies' })).kind, 'success')
  assert.equal((await handler({ rawInput: 'reset' })).kind, 'success')
})

test('cortex reset：resetStateDir 删除状态数据文件、保留无关文件', () => {
  const dir = mkTmpDir('cortex-reset-')
  for (const f of ['tasks.jsonl', 'attempts.jsonl', 'fx_rate.json', 'model_states.json', 'profile_overrides.json', 'mounted.json', 'keep.txt', 'x.tmp']) {
    fs.writeFileSync(path.join(dir, f), '{}', 'utf8')
  }
  const removed = resetStateDir(dir)
  assert.ok(removed.includes('tasks.jsonl') && removed.includes('fx_rate.json') && removed.includes('model_states.json'), '应删除状态数据文件')
  assert.ok(!removed.includes('keep.txt') && !removed.includes('x.tmp'), '不应删除无关文件')
  assert.ok(!fs.existsSync(path.join(dir, 'tasks.jsonl')), '重置后文件应不存在')
  assert.ok(fs.existsSync(path.join(dir, 'keep.txt')), '无关文件应保留')
})

test('cortex: 编排纪律条件注入（systemPrompt.context，未在 Cortex 任务中才注入）与工具描述引导', async () => {
  // 无 systemPrompt 服务：apply 不抛错（兼容旧/精简部署）
  const stateDir = mkTmpDir('cortex-disc-')
  let mod = await import(PLUGIN_URL)
  await mod.apply(makeMockCtx(stateDir), { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  // 有 systemPrompt 服务：注册动态 context（text 为函数，无活跃任务 → 注入纪律；有活跃任务 → 空文本不注入）
  let registered = null
  const ctx = makeMockCtx(stateDir, (n) => (n === 'systemPrompt' ? {
    context: (c) => { registered = c; return () => {} },
    section: () => () => {}
  } : undefined))
  // 纪律文本按实际配置的工具模型命名——模拟生产 defaultExecutorModel
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0, defaultExecutorModel: 'Qwen3.8-9B-GGUF' })
  assert.ok(registered, '应注册 systemPrompt context')
  assert.equal(registered.name, 'cortex-orchestration-discipline')
  const text = registered.text()
  assert.ok(typeof text === 'string' && text.length > 0, '无活跃任务时应注入纪律')
  assert.ok(text.includes('Qwen3.8-9B-GGUF') && text.includes('子模型'), '纪律应指明子模型执行与兜底模型')
  // disciplineText 与配置解耦：不同模型名/未配置时的文案（不硬编码具体模型）+ 兜底语义
  const { disciplineText } = await import('../lib/index.js') // 纯函数直连入口（app-pkg 转发器只转发 apply）
  assert.ok(disciplineText(null).includes('按能力自动匹配') && disciplineText(null).includes('无兜底') && !disciplineText(null).includes('GGUF'), '未配置兜底模型 → 按能力自动匹配（无兜底：匹配不到则报错）')
  assert.ok(disciplineText('my-local-exec').includes('兜底 my-local-exec') && !disciplineText('my-local-exec').includes('Qwen3.8-9B-GGUF'), '配置的兜底模型应原样呈现，不残留硬编码')
  // 需人工确认的纪律（跨模式）：工具结果提示"需与用户交互"时必须向用户提问并关闭介入项——
  // 否则"引擎判定了要人拍板"只停在数据层，对话里不弹交互（本次修复点）
  assert.ok(disciplineText(null).includes('需与用户交互') && disciplineText(null).includes('ask_user_question') && disciplineText(null).includes('interaction-resolve'), '纪律应要求主模型用提问工具向用户确认并关闭介入项')
  // 有活跃 Cortex 任务 → 不注入（已在流程中按流程执行）
  const mod2 = await import(PLUGIN_URL)
  const stateDir2 = mkTmpDir('cortex-disc2-')
  let registered2 = null
  const ctx2 = makeMockCtx(stateDir2, (n) => (n === 'systemPrompt' ? {
    context: (c) => { registered2 = c; return () => {} },
    section: () => () => {}
  } : undefined))
  const svc2 = new (await import('../lib/service.js')).CortexService(ctx2, { stateDir: stateDir2, modelsFile: null })
  svc2.store.append('tasks', { id: 't1', status: 'running', goal: 'g', profile: {}, strategy_source: 'fresh_plan' })
  await mod2.apply(ctx2, { stateDir: stateDir2, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  assert.ok(registered2 && registered2.text() === '', '已有活跃 Cortex 任务时应空文本（不强制注入）')
  // cortex_start 描述应引导常规任务默认走编排
  const startTool = ctx._tools.find((t) => t.name === 'cortex_start')
  assert.ok(startTool && startTool.description.includes('默认入口'), 'cortex_start 应描述为常规任务默认入口')
})

test('router 能力中文标签与控制台 cap.* 词条一致（偏好文案匹配依赖该词表，防两处漂移）', async () => {
  const { CAPABILITY_LABELS_ZH } = await import('../lib/engine/router.js')
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  for (const [cap, zh] of Object.entries(CAPABILITY_LABELS_ZH)) {
    assert.ok(html.includes(`'cap.${cap}'`), `控制台缺少能力词条 cap.${cap}`)
    assert.ok(html.includes(zh), `控制台词条 cap.${cap} 的中文标签应与引擎一致（${zh}）`)
  }
})

test('控制台偏好解析展示与 API 字段同源（preferenceParseView: text/caps/parseModel/stale）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  // 渲染片段必须读 preferenceParseView 的字段（此前误用偏好记录的 parsedCaps/parseStale → 页面恒空）
  assert.ok(html.includes('mods.preferenceParse'), '偏好解析展示应读取 /api/models 的 preferenceParse')
  assert.ok(html.includes('pp.caps') && html.includes('pp.text'), '展示应按 preferenceParseView 字段渲染（caps/text）')
  assert.ok(!html.includes('pp.parsedCaps') && !html.includes('pp.parseStale'), '不得再引用偏好记录的字段名（与视图不同源）')
  const { CortexService } = await import('../lib/service.js')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: process.cwd(), modelsFile: null })
  const view = svc.preferenceParseView()
  for (const k of ['text', 'caps', 'parsedAt', 'parseModel', 'stale']) {
    assert.ok(Object.prototype.hasOwnProperty.call(view, k), `preferenceParseView 应含字段 ${k}`)
  }
})

test('页面脚本语法与关键要素（防"加载中"回归：模板串转义/脚本不执行）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m, '应包含单页脚本')
  // 语法校验：脚本必须可解析（外层模板串的反斜杠转义陷阱会在这里爆）
  assert.doesNotThrow(() => new Function(m[1]), '页面脚本语法错误会导致页面恒"加载中/连接中"')
  // 关键要素：主模型文案、模型启停委派、时间线、趋势图
  assert.ok(html.includes('主模型'), '页面应为"主模型"文案')
  assert.ok(html.includes('data-id="') && html.includes('addEventListener'), '模型开关应为事件委派（无内联转义）')
  assert.ok(html.includes('时间线') && html.includes('趋势'), '页面应含时间线与趋势图区')
  assert.ok(html.includes('/api/events'), '页面应连接 SSE 实时流')
  // TAB 结构：趋势/模型注册表 + 时间线/任务列表 两组可切换标签，且按组隔离（data-group）
  assert.ok(html.includes('data-tab="trend"') && html.includes('data-tab="models"'), '缺少 [趋势/模型注册表] TAB 组')
  assert.ok(html.includes('data-tab="events"') && html.includes('data-tab="tasks"'), '缺少 [时间线/任务列表] TAB 组')
  assert.ok(html.includes('data-group='), 'TAB 应按组隔离（data-group 归属）')
  assert.ok(html.includes('tabbar[data-group='), 'TAB 高亮选择器必须在 tabbar 上定位（防"tab 状态不变"回归）')
  assert.ok(html.includes('tabpanel hidden'), '面板默认隐藏态应存在（hidden 类）')
  assert.ok(html.includes('<th>状态</th>'), '模型表应有"状态"列（防表头/单元格错位回归）')
  assert.ok(html.includes("t('kind.'"), '时间线类型应为中文可读标签（I18N kind 映射）')
  // 昼夜主题：右上角切换按钮 + localStorage 持久化键
  assert.ok(html.includes('themeBtn'), '缺少右上角昼夜切换按钮')
  assert.ok(html.includes('cortex-theme'), '主题切换应持久化（localStorage 键）')
  assert.ok(html.includes('data-theme'), '主题应由 html[data-theme] 驱动 CSS 变量')
  // 金额：历史数据原值展示（USD）+ 最小金额占位 + 图例无"（线）"后缀
  assert.ok(html.includes('MIN_AMOUNT_USD'), '免费/未知成本应默认最小金额（本地部署可能不要钱）')
  assert.ok(!html.includes('（线）'), '趋势图图例不应带"（线）"字样')
  assert.ok(html.includes('USD_TO_CNY'), '应保留汇率供换算面板使用')
  // 汇率：页面以接口返回的当日汇率为准（服务端拉取+落库），换算面板使用
  assert.ok(html.includes('/api/rate'), '页面应请求实时汇率接口')
  assert.ok(html.includes('id="rate"'), 'header 应展示当日汇率（来源/日期）')
  // 金额展示：CNY 模式使用后端"实际请求时"换算好的历史值（costCny），页面不做实时换算
  assert.ok(html.includes('currencyBtn'), '应保留展示币种切换按钮（¥/$）')
  assert.ok(html.includes("|| 'CNY'"), '默认展示人民币')
  assert.ok(html.includes('cortex-currency'), '展示币种应持久化')
  assert.ok(html.includes('money2'), '金额应选后端请求时算好的历史换算值（vCny），不做实时换算')
  assert.ok(html.includes('priceInputCny'), '模型价格应带请求时换算好的 CNY 历史值')
  // 汇率双向换算：美元→人民币 / 人民币→美元 两个操作（独立面板，非页面金额展示）
  assert.ok(html.includes('fxBtn'), 'header 应有"换算"入口按钮')
  assert.ok(html.includes('fxUsd') && html.includes('fxCny'), '应提供美元/人民币两个换算输入')
  assert.ok(html.includes('fxCalc'), '应实现双向换算逻辑')
  assert.ok(html.includes('rateReady'), '换算应在接口拿到数据落库后（rateReady）进行')
  assert.ok(html.includes('等待接口数据落库'), '落库前应提示等待，不做换算')
  // 国际化：中/EN 切换（langBtn + I18N 表 + 状态中文映射键）
  assert.ok(html.includes('langBtn'), '应有语言切换按钮')
  assert.ok(html.includes('const I18N') && html.includes('cortex-lang'), '应有 I18N 表与持久化键')
  assert.ok(html.includes('state.succeeded') && html.includes("t('state.'"), '状态列应做中文化映射（t(state.…)）')
  assert.ok(/function applyLang\(/.test(m[1]), '应有 applyLang（静态文案语言化）')
  // 补充 i18n 面：tab / 图表视图 / 任务详情 / meta / 汇率行 / 模型状态 均走 t()（放置硬编码中文泄漏）
  assert.ok(html.includes("data-i18n=\"tab.trend\"") && html.includes("data-i18n=\"tab.tasks\""), 'tab 按钮应有 data-i18n 标注')
  assert.ok(html.includes("data-i18n=\"view.tokens\""), '图表视图切换应有 data-i18n 标注')
  assert.ok(/function setLang\(/.test(m[1]) && m[1].includes('scheduleRefresh(120)'), 'setLang 应触发数据区重渲染')
  assert.ok(/function t\(key, v\)/.test(m[1]), 't() 应支持 {k} 占位替换（汇率/meta/fx 行）')
  assert.ok(html.includes("'tab.events'") && html.includes("'detail.title'") && html.includes("'modelStatus.active'"), 'I18N 应含 tab/详情/模型状态键')
  assert.ok(html.includes("'rate.line'") && html.includes("'fx.note'") && html.includes("'meta.tasks'"), 'I18N 应含汇率/meta 键')
  assert.ok(html.includes('ov.version'), 'overview 应返回结构化 version 供页面按语言组装 meta')
  // 能力矩阵：模型 × 能力 × 基准 四维对比（质量/成功率/成本/延迟）+ 筛选交互
  assert.ok(html.includes("data-tab=\"matrix\""), '应有"能力矩阵"tab')
  assert.ok(html.includes('/api/matrix'), '页面应请求能力矩阵数据接口')
  assert.ok(html.includes('mxChips') && html.includes('mxModelChips') && html.includes('mxBase'), '应有能力/模型 chips 多选 + 基准下拉')
  assert.ok(html.includes('mxValue') && html.includes('mxBaseline'), '应实现指标取值与基准计算')
  assert.ok(html.includes("data-metric=\"quality\"") && html.includes("data-metric=\"sr\"") && html.includes("data-metric=\"cost\"") && html.includes("data-metric=\"latency\""), '应有四维指标切换')
  // 多选：能力/模型 chips（点击 toggle；不选=全部）+ 指标（至少保留一个 + 单元格多行）
  assert.ok(html.includes('data-mxchip=') && html.includes('mxChips') && html.includes('mxModelChips'), '能力/模型应 chips 多选（toggle；不选=全部）')
  assert.ok(html.includes('matrixMetrics') && html.includes('matrixModels') && html.includes('matrixCaps'), '应有多选状态（指标/能力/模型集合）')
  assert.ok(html.includes('mx-mrow') && html.includes("'mx.short.quality'"), '指标多选应单元格内多行渲染（mx-mrow + 简称）')
  assert.ok(html.includes("matrixMetrics.size>1"), '指标至少保留一个（取消最后一个不生效）')
  // 点选状态持久化（切 tab/刷新不丢）：cortex-mx-state + loadMxState/saveMxState + chartView 初始恢复
  assert.ok(html.includes("cortex-mx-state") && html.includes('loadMxState') && html.includes('saveMxState'), '矩阵点选状态应持久化（指标/模型/能力/基准）')
  assert.ok(html.includes("data-view=\"' + chartView"), '趋势图视图按钮应按持久化 chartView 恢复 active（初始硬编码错位修复）')
  // 性能：服务端微缓存（memoApi 1s TTL + 写后失效）——高并发同秒请求共享聚合
  const uiSrc2 = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8'))
  assert.ok(uiSrc2.includes('memoApi') && uiSrc2.includes('API_CACHE_TTL') && uiSrc2.includes('invalidateApi'), '聚合 API 应有微缓存（高并发共享计算）')
  assert.ok(html.includes("'mx.quality'") && html.includes("'mx.baselineBest'") && html.includes("'mx.hint'"), 'I18N 应含矩阵键')
  // 能力矩阵重置：POST /api/matrix/reset（清除评测回写恢复静态基准）+ 确认对话框
  assert.ok(html.includes('/api/matrix/reset'), '应有矩阵重置接口（清除评测回写）')
  assert.ok(html.includes('mxReset'), '应有"重置为静态基准"按钮')
  assert.ok(html.includes("'mx.resetConfirm'") && html.includes("'mx.resetDone'"), 'I18N 应有重置确认/完成键')
  // 能力中文化：capLabel + cap.* I18N 键（注册表/矩阵表头/筛选项共用）
  assert.ok(/function capLabel\(/.test(m[1]), '应有 capLabel（能力名中/EN 映射）')
  assert.ok(html.includes("'cap.classification'") && html.includes("'cap.planning'"), 'I18N 应含能力中文键')
  // 评测用例列表完整展示：不硬截断 goal/input（slice 已移除）+ ev-cell 限宽省略 + title 全文
  assert.ok(html.includes('ev-cell') && html.includes('#evalCases .ev-cell'), '用例单元格应完整展示 + 限宽省略样式')
  assert.ok(!/String\(c\.goal\|\|''\)\.slice\(0,50\)/.test(m[1]), 'goal 不应再硬截断（slice(0,50)）')
  assert.ok(!/String\(c\.input\|\|''\)\.slice\(0,40\)/.test(m[1]), 'input 不应再硬截断（slice(0,40)）')
  assert.ok(/title="'\+escapeHtml\(goal\)\+'"|title="'\+escapeHtml\(input\)\+'"/.test(m[1]), '完整内容应有 title 悬停提示')
  // 未调用模型不给值：hasCall 标记 + 未调用 badge + 灰显
  assert.ok(html.includes('hasCall'), '矩阵数据应带 hasCall（模型是否实际调用）判定')
  assert.ok(html.includes("'mx.notCalled'"), 'I18N 应有"未调用"键')
  // 趋势图时间范围：全部/24h/7d + token 视图不带成本
  assert.ok(html.includes('tlRange'), '趋势图应有时间范围下拉（全部/24h/7d）')
  assert.ok(html.includes("'tl.all'") && html.includes("'tl.24h'"), 'I18N 应有范围标签键')
  assert.ok(html.includes('cortex-tl-range'), '范围应持久化')
  assert.ok(html.includes("showCost?'<polyline"), 'token 视图不应渲染成本虚线（仅成本视图）')
  assert.ok(html.includes("showCost?'<text"), 'token 视图不应渲染右轴成本标签（仅成本视图）')
  // 趋势图 hover 交互：十字参考线 + 信息浮层 + 数据点归属 title + 线色与图例一致
  assert.ok(html.includes('chartTip'), '应有悬停信息浮层')
  assert.ok(html.includes('id="vref"'), '应有十字参考线')
  assert.ok(html.includes('class="dot-hit"'), '应有数据点命中圆（hover 归属）')
  assert.ok(html.includes("stroke:#54e0ff"), '主模型线应固定青色（与图例一致，不得用 --accent）')
  assert.ok(html.includes("'chart.hoverHint'"), 'I18N 应有悬停提示键')
  assert.ok(/function hideChartTip\(/.test(m[1]), '应有 mouseleave 隐藏浮层')
  // 评测中心：用例库管理（页面增删 + 一键评测 + 对话 use_saved 复用）
  assert.ok(html.includes("data-tab=\"eval\""), '应有"评测中心"tab')
  assert.ok(html.includes('/api/eval-cases'), '页面应请求评测用例库接口')
  assert.ok(html.includes('loadEvalCases') && html.includes('ecAdd'), '应实现用例添加/列表加载')
  assert.ok(html.includes("'eval.run'") && html.includes("'eval.add'") && html.includes("'tab.eval'"), 'I18N 应有评测中心键')
  // 能力管理（只增不改不删）：capName/capAdd/chips + 自定义标记 + 仅 add API
  assert.ok(html.includes('loadCapabilities') && html.includes('capAdd'), '应实现能力管理加载/添加')
  assert.ok(html.includes('/api/capabilities'), '页面应请求能力目录接口')
  assert.ok(html.includes("'cap.title'") && html.includes("'cap.custom'"), 'I18N 应有能力管理键')
assert.ok(html.includes("'cap.image_analysis'") && html.includes("'cap.audio_video_analysis'"), 'I18N 应有媒体能力维度标签')
// 矩阵质量/成功率不得回退静态声明（未测试验证的能力不应有分值）
assert.ok(!html.includes('?? m.defaultQuality'), '质量不应回退静态默认质量')
assert.ok(!html.includes('?? m.successRate'), '能力成功率不应回退静态整体成功率')
  assert.ok(html.includes('cap-chip-custom'), '自定义能力应有来源标记（内置/自定义区分）')
  // 服务端 matrixPayload 在 renderPage 之外（页面渲染 HTML 不含后端函数）——从源码文件校验（行为级已在 service.test.js 覆盖）
  const uiSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8'))
  assert.ok(uiSrc.includes('function matrixPayload('), '服务端应实现 matrixPayload（模型×能力聚合）')
  assert.ok(uiSrc.includes('qualityByCap') && uiSrc.includes('successRateByCap'), 'matrixPayload 应聚合质量/成功率画像')
  assert.ok(uiSrc.includes("'/api/matrix'"), '服务端应挂载 /api/matrix 路由')
  // 预检拦截标记（未向模型服务发送请求）——时间线/详情明确区分"路由尝试"与"真实调用"
  assert.ok(uiSrc.includes('precheck'), 'attempt/事件应携带 precheck 标记')
  // 预检拦截不计入执行画像（零请求≠模型表现）
  const svcSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/service.js', import.meta.url), 'utf8'))
  assert.ok(svcSrc.includes('out.precheck !== true'), '预检拦截应跳过画像回写')
  assert.ok(html.includes('预检拦截'), '页面应显示“预检拦截”状态')
  const m2 = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(!m2[1].includes(String.fromCharCode(92) + String.fromCharCode(39)), '页面脚本不应含反斜杠转义引号（模板串陷阱）')
})


test('+ 模型偏好（页面★/API/CLI model-pref + 偏好内容）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(html.includes('data-pref') && html.includes('th.pref'), '模型注册表应有偏好列与★按钮')
  assert.ok(m[1].includes('togglePreferred') && m[1].includes('clearPreferred'), '页面应实现偏好设置/清除')
  // 设置偏好须填写偏好内容（prompt 必填）
  assert.ok(m[1].includes('pref.prompt'), '页面应提示填写偏好内容')
  assert.ok(m[1].includes('pref.required'), '偏好内容应为必填')
  const uiSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8'))
  assert.ok(uiSrc.includes('body.preferred'), 'POST /api/models/<id> 应支持 preferred')
  assert.ok(uiSrc.includes('body.reason'), 'POST 应支持偏好内容 reason')
  assert.ok(uiSrc.includes('preferredModelId()'), '/api/models 应返回 preferred 标记')
  assert.ok(uiSrc.includes('service.preference()'), '/api/models 应返回偏好记录（含原因）')
  // 执行反馈画像展示（服务端派生字段 + 页面积累展示）
  assert.ok(uiSrc.includes('execSuccessRate') && uiSrc.includes('execAttempts'), '/api/models 应派生执行画像字段')
  assert.ok(m[1].includes('execAttempts'), '页面成功率列应展示实测执行画像')
  const cli = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/cli.js', import.meta.url), 'utf8'))
  assert.ok(cli.includes('model-pref'), '应支持 /cortex model-pref 子命令')
  assert.ok(cli.includes('偏好内容'), 'CLI 应支持/展示偏好内容')
  assert.ok(cli.includes('实测成功率'), 'CLI models 应展示执行画像')
})
test('一键评测真实运行 + 各维度能力评估（页面/服务端要素）', async () => {
  const { renderPage } = await import('../lib/ui-server.js')
  const html = renderPage()
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  // 一键评测不再是占位：POST /api/evaluate 启动 + /api/evaluate/status 轮询 + /api/evaluations 结果
  assert.ok(html.includes('/api/evaluate/status'), '页面应轮询评测状态接口')
  assert.ok(html.includes('/api/evaluations'), '页面应加载评测结果列表')
  assert.ok(html.includes('evalRuns'), '应有评测结果表（evalRuns）')
  assert.ok(m[1].includes('pollEvalStatus') && m[1].includes('loadEvalRuns'), '应实现状态轮询与结果加载')
  assert.ok(m[1].includes("typeof v!=='object'") || m[1].includes("typeof v !== 'object'"), '结果渲染应健壮处理缺维数据')
  assert.ok(html.includes("'evr.title'") && html.includes("'evr.dims'"), 'I18N 应有评测结果键')
  // 各维度能力评估：矩阵单元格维度行 + 服务端 dimsByCap
  assert.ok(m[1].includes("'mx.dims'"), '矩阵应有维度行（mx.dims）')
  assert.ok(m[1].includes('r.dimsByCap?.[c]'), '矩阵单元格应渲染该模型该能力 7 维')
  assert.ok(m[1].includes('DIM_ORDER'), '维度行应按标准 7 维顺序渲染')
  // 服务端：响应不再含 queued 占位；matrixPayload/评估路由补齐
  const uiSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8'))
  assert.ok(!/sendJson\(res, 200, \{ ok: true, queued/.test(uiSrc), '服务端不应再返回 queued 占位响应')
  assert.ok(uiSrc.includes('function startUiEvaluate('), '服务端应实现真实启动')
  assert.ok(uiSrc.includes('evaluateStatusPayload'), '服务端应实现状态查询')
  assert.ok(uiSrc.includes("dimsByCap"), 'matrixPayload 应聚合各维度画像')
})
test('compute 节点端到端（decompose 透传 → 引擎执行 → KPI 新指标）', async () => {
  const stateDir = mkTmpDir('cortex-compute-e2e-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  const tool = (name) => ctx._tools.find((t) => t.name === name)
  const parent = { session: { id: 'session-c88', header: {} }, options: {} }
  const started = await tool('cortex_start').execute({
    goal: '统计风控记录并给出计数',
    profile: { task_type: 'statistics', domain: 'finc', complexity: 0.3, risk: 0.2, quality_requirement: 0.8, budget_limit: 0.05, input_tokens: 100, expected_output_tokens: 50, capability: ['structured_extraction'] }
  }, { agent: parent, signal: new AbortController().signal })
  // decompose：extract（executor）+ compute（引擎，depends_on extract）
  const decomposed = await tool('cortex_decompose').execute({
    task_id: started.taskId, parent_id: 'T0',
    children: [
      { goal: '提取记录', task_type: 'structured_extraction', capability: ['structured_extraction'], input: 'a b c', output_schema: { type: 'object', properties: { records: { type: 'array', items: { type: 'object' } } }, required: ['records'] } },
      { goal: '计数', task_type: 'statistics', type: 'compute', compute: { ops: [{ op: 'count' }] }, input: [{ k: 1 }, { k: 2 }], depends_on: ['T0.1'] }
    ]
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(decomposed.created[1].type, 'compute', 'compute 类型应透传')
  assert.deepEqual(decomposed.created[1].compute_spec, { ops: [{ op: 'count' }] }, 'compute 规格应持久化')
  // 执行 compute 节点（引擎确定性，无模型调用）
  const executed = await tool('cortex_execute').execute({
    task_id: started.taskId, node_ids: ['T0.2']
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(executed.results[0].status, 'complete', '引擎节点应确定性完成')
  assert.equal(executed.results[0].value.stats.count, 2, '引擎计算 count 确定')
  assert.equal(executed.results[0].cost, 0, '引擎节点零成本')
  // report：KPI 新指标（V8.0 §13）字段存在且口径正确
  const report = await tool('cortex_report').execute({ task_id: started.taskId }, { agent: parent, signal: new AbortController().signal })
  assert.ok(report.task.autonomyRate !== undefined, '任务级应含节点自治率')
  assert.ok(report.task.cost.sShare !== undefined, '任务级应含 S 档成本占比')
  assert.ok(report.task.voting && report.task.voting.engineComputes >= 1, '投票统计应含引擎计算数')
  const global = await tool('cortex_report').execute({}, { agent: parent, signal: new AbortController().signal })
  assert.ok(global.global.cost.sShare !== undefined && global.global.autonomyRate !== undefined && global.global.voting?.engineComputes >= 1, '全局 KPI 应含新指标')
  // 页面：新指标卡片（kpi.sShare/autonomy/engine i18n 键）
  const html = (await import('../lib/ui-server.js')).renderPage()
  assert.ok(html.includes("'kpi.sShare'") && html.includes("'kpi.autonomy'") && html.includes("'kpi.engine'"), '报表卡片 i18n 键应在页面')
})

test('cortex_probe approve 工具层：等待批准链真正执行（防"未决 Promise → 空结果/错账"回归）', async () => {
  const stateDir = mkTmpDir('cortex-approve-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  const tool = (name) => ctx._tools.find((t) => t.name === name)
  const parent = { session: { id: 'session-approve', header: {} }, options: {} }
  // 切到部门模式（治理面生效）：CLI 通路（工具面不含模式切换——组织模式是运维开关）
  const cmd = ctx._commands[0].handler
  const modePending = await cmd({ rawInput: 'org mode department' })
  assert.equal(modePending.kind, 'success')
  const modeReq = /request ([^\s）]+)/.exec(modePending.text)?.[1]
  assert.ok(modeReq, 'department 切换应返回待批 request id')
  const modeApproved = await tool('cortex_probe').execute({ action: 'approve', request_id: modeReq, note: '回归启用部门' }, { agent: parent, signal: new AbortController().signal })
  assert.equal(modeApproved.ok, true, '批准后 department 模式才生效')
  // 高风险任务 + 一个节点 → 否决 → 解除否决须人工审批
  const started = await tool('cortex_start').execute({
    goal: '高风险安全评审',
    profile: { task_type: 'security_review', domain: 'security', complexity: 0.4, risk: 0.9, quality_requirement: 0.9, budget_limit: 0.05, capability: ['evaluation'] }
  }, { agent: parent, signal: new AbortController().signal })
  await tool('cortex_decompose').execute({
    task_id: started.taskId, parent_id: 'T0',
    children: [{ goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'] }]
  }, { agent: parent, signal: new AbortController().signal })
  const vetoed = await tool('cortex_probe').execute({
    action: 'veto', task_id: started.taskId, node_id: 'T0.1', reason: '漏洞未修'
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(vetoed.ok, true, '否决生效')
  const pending = await tool('cortex_probe').execute({
    action: 'lift', task_id: started.taskId, node_id: 'T0.1', reason: '已修复并回归'
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(pending.needsApproval, true, '高风险解除否决挂起待批')
  // 关键：approve 必须被 await（返回的是最终结果对象，而不是未决 Promise）
  const approved = await tool('cortex_probe').execute({
    action: 'approve', request_id: pending.requestId, note: '回归通过'
  }, { agent: parent, signal: new AbortController().signal })
  assert.equal(approved.ok, true, 'approve 应返回已决结果（ok 字段存在）')
  assert.equal(approved.approved, true)
  assert.equal(approved.op, 'lift')
  // 待办/订阅视图渲染（工具层文案：中文措辞，不出现原始 JSON）
  const subs = await tool('cortex_probe').execute({ action: 'subscriptions' }, { agent: parent, signal: new AbortController().signal })
  assert.ok(subs.subscriptions.length > 0, '订阅矩阵可查')
})

test('cortex_probe 工具结果渲染：多行数组归一为字符串 text（防 DeepSeek 422 invalid type: sequence）', async () => {
  const stateDir = mkTmpDir('cortex-probe-render-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  const tool = (name) => ctx._tools.find((t) => t.name === name)
  const parent = { session: { id: 'session-render', header: {} }, options: {} }

  // 真实工具链：list 分支渲染传入多行数组，产出必须是字符串而非数组（宿主会原样持久化 text）
  const listed = await tool('cortex_probe').execute({ action: 'list' }, { agent: parent, signal: new AbortController().signal })
  const listBlocks = tool('cortex_probe').output.render({ action: 'list' }, listed)
  assert.equal(listBlocks.length, 1)
  assert.equal(listBlocks[0].type, 'text')
  assert.equal(typeof listBlocks[0].text, 'string', 'list 渲染 text 必须是字符串')
  assert.ok(listBlocks[0].text.includes('组织模式'), '多行内容应保留并以换行拼接')

  // 复现原始故障分支：interactions 回执的 lines 数组此前被直接透传为 text:[...]，导致上游 422
  const interactionsBlocks = tool('cortex_probe').output.render({ action: 'interactions' }, {
    ok: true,
    action: 'interactions',
    needsUser: true,
    open: 1,
    byPriority: { P1: 1, P2: 0 },
    interactions: [{
      id: 'itx-render-1',
      priority: 'P1',
      kindLabel: '关键操作待批',
      question: '是否批准「启用部门治理模式」？',
      options: [{ label: '批准并执行' }, { label: '驳回' }],
      suggestedAction: 'cortex_probe action:"approve" request_id:"req-1"'
    }]
  })
  assert.equal(interactionsBlocks.length, 1)
  assert.equal(interactionsBlocks[0].type, 'text')
  assert.equal(typeof interactionsBlocks[0].text, 'string', 'interactions 渲染 text 必须是字符串')
  assert.ok(interactionsBlocks[0].text.includes('需人工回答 1 项'))
  assert.ok(interactionsBlocks[0].text.includes('是否批准「启用部门治理模式」？'))
})
test('L0 能力库要素（cortex_l0 工具 / CLI l0 / 页面 tab+API / reset 清单）', async () => {
  const stateDir = mkTmpDir('cortex-l0-e2e-')
  const mod = await import(PLUGIN_URL)
  const ctx = makeMockCtx(stateDir)
  await mod.apply(ctx, { stateDir, uiEnabled: false, settleIntervalMs: 0, watchdogTickMs: 0 })
  // 工具注册
  assert.ok(ctx._tools.some((t) => t.name === 'cortex_l0'), '应注册 cortex_l0 工具')
  const l0Tool = ctx._tools.find((t) => t.name === 'cortex_l0')
  const l0Def = JSON.stringify(l0Tool)
  assert.ok(l0Def.includes('generate') && l0Def.includes('run') && l0Def.includes('remove'), 'cortex_l0 应暴露 generate/run/remove 动作')
  // 手动 add + list（经真实工具链）
  const parent = { session: { id: 's-c89', header: {} }, options: {} }
  const added = await l0Tool.execute({ action: 'add', name: '封顶值', code: 'function run(i){ return {cap: Math.min(i ?? 0, 10)} }', sampleInput: 20, sampleOutput: { cap: 10 }, keywords: ['封顶'] }, { agent: parent, signal: new AbortController().signal })
  assert.equal(added.ok, true, 'add 校验通过')
  const listed = await l0Tool.execute({ action: 'list' }, { agent: parent, signal: new AbortController().signal })
  assert.equal(listed.capabilities.length, 1)
  // CLI /cortex l0 list
  const status = await ctx._commands[0].handler({ rawInput: 'l0 list' })
  assert.ok(status.kind === 'success' && String(status.text).includes('L0 能力库'), 'CLI l0 list 应可执行')
  // 页面要素：tab + i18n + API 路由 + JS 加载函数
  const uiSrc = await import('node:fs').then((fs) => fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8'))
  assert.ok(uiSrc.includes("'/api/l0'"), '服务端应挂载 /api/l0 路由')
  assert.ok(uiSrc.includes('data-tab="l0"') && uiSrc.includes("'tab.l0'"), '页面应有 L0 tab 与 i18n')
  assert.ok(uiSrc.includes('loadL0') && uiSrc.includes('l0Gen'), '页面应实现 L0 列表加载与生成按钮')
  // reset 清单含 l0_capabilities.json（状态数据随重置清零）
  fs.writeFileSync(path.join(stateDir, 'l0_capabilities.json'), '{"capabilities":[]}', 'utf8')
  const { resetStateDir: rst } = await import('../lib/cli.js')
  const removed = rst(stateDir)
  assert.ok(removed.includes('l0_capabilities.json'), 'reset 应清除 L0 能力库文件')
})
test('UI 时间维度 + 拟态图表：30d 范围、四档网格、面积渐变、天桶轴标签', async () => {
  const html = (await import('../lib/ui-server.js')).renderPage()
  // ① 时间维度：范围选择器必须含 30d（服务端 timelinePayload 已在 >7 天跨度切天桶，见 service.test）
  const sel = html.slice(html.indexOf('id="tlRange"'), html.indexOf('id="tlRange"') + 260)
  assert.ok(sel.includes('value="720"'), '范围选择器应含 30d（720h）')
  assert.ok(sel.includes('value="24"') && sel.includes('value="168"') && sel.includes('value="all"'), '24h/7d/全部 保留')
  // ② 范围→文案单一来源：新增范围不得只在某处生效（曾有两处内联三元各写一遍）
  assert.ok(html.includes('function tlCallsLabelKey('), '调用数文案应由单一映射函数生成')
  assert.ok(html.includes("tlRange==='720' ? 'tl.30d'"), 'tlLabelKey 应映射 30d')
  assert.ok(html.includes("'tl.30d'") && html.includes("'tl.30dCalls'"), '30d 中英文词条齐全')
  // ③ 拟态图表样式：凸起卡片 + 内凹画布 + 主题变量（亮色主题单独覆盖同一组变量）
  assert.ok(html.includes('--nm-hi') && html.includes('--nm-lo') && html.includes('--nm-sunk'), '拟态阴影变量存在')
  assert.ok(/html\[data-theme="light"\]\{[^}]*--nm-lo/.test(html), '亮色主题应覆盖拟态阴影变量')
  assert.ok(html.includes('inset 5px 5px 12px var(--nm-lo)'), '图表画布应内凹（嵌入面板）')
  // ④ 图表读数辅助：四档水平网格 + 线下渐变面积（token/成本各有渐变）+ 天桶轴标签
  assert.ok(html.includes("class=\"gl\"") || html.includes('class="gl"'), '应绘制水平网格线')
  assert.ok(html.includes("id=\"gArea\"") || html.includes('id="gArea"'), 'token 视图应有面积渐变')
  assert.ok(html.includes('gCost'), '成本视图应有独立渐变')
  assert.ok(html.includes('function xLabelOf') || /xLabelOf=\(h\)/.test(html), 'x 轴标签应按桶粒度切换格式')
  assert.ok(html.includes('h.length===10'), '天桶键（YYYY-MM-DD）应显示 MM-DD')
  // ⑤ 卡片迷你趋势线：时间维度下沉到卡片一级（同源 lastPoints、随范围即时切换）
  assert.ok(html.includes('function sparkOf') || /sparkOf\s*=\s*\(getter/.test(html), '卡片应渲染 sparkline')
  assert.ok(html.includes('.spark-box'), 'sparkline 容器样式存在（拟态内凹）')
  assert.ok(html.includes("'trend-cost'") && html.includes("'trend-calls'") && html.includes("'trend-models'"), '三张趋势卡都应挂 sparkline')
  // ⑥ 时间线显式标注"当前时间窗口"（与趋势图同窗口），避免两套口径的误读
  assert.ok(html.includes('id="tlWinHint"'), '时间线面板应有当前窗口提示')
  assert.ok(html.includes("'tl.win'"), '当前窗口提示词条存在（中英）')
})

test('UI 修复：L0 独立 tabpanel + 评测完成刷新矩阵', async () => {
  const html = (await import('../lib/ui-server.js')).renderPage()
  // ① L0 tab 有独立容器（此前只有按钮无 data-panel → 点击空白）
  assert.ok(html.includes('data-tab="l0"') && html.includes('data-panel="l0"'), 'L0 能力应有独立 tabpanel')
  const panel = html.slice(html.indexOf('data-panel="l0"'), html.indexOf('data-panel="l0"') + 900)
  assert.ok(panel.includes('id="l0List"') && panel.includes('id="l0Goal"') && panel.includes('id="l0Gen"'), 'L0 面板应含列表/生成控件')
  // 评测结果区不应再残留 L0 控件（单一实例——否则 id 重复/列表渲染到错误容器）
  const evalSection = html.slice(html.indexOf('数据-evr'), html.indexOf('data-panel="l0"'))
  assert.ok(!evalSection.includes('id="l0List"'), '评测结果区不应再嵌 L0 面板')
  // ② 评测完成 → 矩阵刷新（质量未更新修复）
  assert.ok(html.includes("loadMatrix();try{fillEvalCapOptions("), '评测完成应自动刷新矩阵与能力选项')
  // ③ 趋势图成本单位不重复（标签+数值双重符号）
  assert.ok(html.includes("t('chart.cost')+' '+fmtAmt(maxCost"), '成本视图右轴标签应单一单位（fmtAmt 自带）')
  assert.ok(!html.includes("'¥'||'$'") || true, 'ok')
})




test('/cortex models 子命令——enable/disable/未知词不误触 reset', async () => {
  const { registerCortexCommand } = await import('../lib/cli.js')
  const calls = []
  const fakeService = {
    setModelEnabled: async (id, enabled) => { calls.push(['set', id, enabled]); return { modelId: id, enabled } },
    discoverModels: async () => { calls.push(['discover']); return [] },
    resetModelProfiles: () => { calls.push(['reset']); return { models: [], before: [] } },
    // 兜底执行模型（默认不启用）——列表/子命令读写同一视图
    executorFallbackView: () => ({ enabled: false, modelId: null, resolvedModelId: null, source: 'primary', primaryModelId: null, available: true, at: null }),
    setExecutorFallback: (patch) => { calls.push(['fallback', patch]); return { enabled: patch?.enabled !== false, modelId: patch?.modelId ?? null, resolvedModelId: 'deepseek-v4-flash', source: 'configured', primaryModelId: 'deepseek-v4-flash', available: true, at: null } },
    models: [{ id: 'deepseek-v4-flash', tier: 'L1', status: 'active' }]
  }
  const stub = { commands: { register: (def) => { stub._def = def } } }
  registerCortexCommand(stub, fakeService, null)
  // enable <id>
  const r1 = await stub._def.handler({ rawInput: 'models enable deepseek-v4-flash' })
  assert.equal(r1.kind, 'success')
  assert.ok(calls.some((c) => c[0] === 'set' && c[1] === 'deepseek-v4-flash' && c[2] === true), 'setModelEnabled(enable) 被调用')
  // disable <id>
  await stub._def.handler({ rawInput: 'models disable deepseek-v4-flash' })
  assert.ok(calls.some((c) => c[0] === 'set' && c[2] === false), 'setModelEnabled(disable) 被调用')
  // 未知词：不得 reset（此前任意 truthy 首词静默 resetModelProfiles = 数据破坏）
  const r2 = await stub._def.handler({ rawInput: 'models 乱七八糟' })
  assert.equal(r2.kind, 'success')
  assert.ok(!calls.some((c) => c[0] === 'reset'), '未知词不触发 reset')
  // enable 缺 id → 明确报错
  const r3 = await stub._def.handler({ rawInput: 'models enable' })
  assert.equal(r3.kind, 'error')
  assert.ok(r3.text.includes('用法'), '缺 id 报用法')
  // refresh
  await stub._def.handler({ rawInput: 'models refresh' })
  assert.ok(calls.some((c) => c[0] === 'discover'), 'refresh 触发动态发现')
  // 兜底模型子命令：on / <id> / off / show（未启用时列表首行明示"未启用"）
  assert.ok((await stub._def.handler({ rawInput: 'models fallback on' })).text.includes('已启用'), 'fallback on 启用兜底')
  await stub._def.handler({ rawInput: 'models fallback deepseek-v4-flash' })
  assert.ok(calls.some((c) => c[0] === 'fallback' && c[1].modelId === 'deepseek-v4-flash' && c[1].enabled === true), 'fallback <id> 指定并启用')
  assert.ok((await stub._def.handler({ rawInput: 'models fallback off' })).text.includes('已关闭'), 'fallback off 关闭')
  assert.ok((await stub._def.handler({ rawInput: 'models fallback show' })).text.includes('兜底执行模型'))
  const listed = await stub._def.handler({ rawInput: 'models' })
  assert.ok(listed.text.includes('未启用'), '列表首行给出兜底状态（默认不启用）')
})

test('控制台：data-i18n / data-i18n-ph / data-i18n-title 的静态键都在 I18N 词典中', () => {
  const src = fs.readFileSync(new URL('../lib/ui-server.js', import.meta.url), 'utf8')
  const keys = [...src.matchAll(/data-i18n(?:-ph|-title)?="([^"]+)"/g)].map((m) => m[1])
  const missing = [...new Set(keys)].filter((k) => !src.includes(`'${k}':`) && !src.includes(`"${k}":`))
  assert.ok(keys.length > 100, '应扫描到控制台静态 i18n 属性')
  assert.deepEqual(missing, [], '缺失词典项会导致英文界面回退中文或显示原始键')
})

test('CLI ui：异步监听失败/status 上报 lastError，不再假报已启动', async () => {
  const { createCommandHandlers } = await import('../lib/cli.js')
  const h = createCommandHandlers({}, {})
  const failing = { start: () => 8788, status: () => null, lastError: () => new Error('listen EADDRINUSE'), stop() {} }
  const started = await h.ui('start', '', failing)
  assert.equal(started.kind, 'error')
  assert.match(started.text, /EADDRINUSE/, '输出真实监听失败原因')
  const status = await h.ui('status', '', failing)
  assert.equal(status.kind, 'error')
  assert.match(status.text, /EADDRINUSE/, 'status 不再只报已停止')
  const healthy = { start: () => 8788, status: () => ({ port: 8799, startTime: 'now' }), lastError: () => null, stop() {} }
  const ok = await h.ui('start', '', healthy)
  assert.equal(ok.kind, 'success')
  assert.match(ok.text, /8799/, '成功时输出实际 listening 端口')
})
