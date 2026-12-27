/**
 * 子代理接缝适配层单测（DSH 0.2.x）：只验证桥接层把两代 API 语义对齐、异常路径可控，
 * 不触达真实宿主服务（stub 全部为最小对象）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  runSpawn, startContinuable, continueContinuable, releaseContinuable,
  activationAgent, supportsModern, subagentsOf
} from '../lib/engine/subagent-bridge.js'
// 冒烟脚本也必须跟着 0.2.x 新接缝走：此导入用 mock 宿主跑通它，防回归到已移除的旧 API
import { runContinuableSmoke } from '../tools/continuable-smoke.mjs'

const signal = new AbortController().signal

function ctxWith(extra = {}) {
  return { get: (name) => extra[name] }
}

test('bridge: runSpawn 组包 startActivation（provider/label/request/signal/delivery）并释放句柄', async () => {
  let spec = null
  let disposed = 0
  const svc = {
    async startActivation(s) {
      spec = s
      return {
        childId: 'c1',
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'ok' }] }),
        dispose: async () => { disposed += 1 }
      }
    }
  }
  const out = await runSpawn(svc, ctxWith(), {
    label: 'cortex:n1', prompt: 'do it', parent: { id: 'p1' }, signal,
    agentOptions: { model: 'm1', maxTokens: 4096 }, maxDepth: 2,
    // DSH 0.4 已移除子代理 outputSchema；即使调用方仍传入，桥接层也不得下发
    outputSchema: { type: 'object', properties: { result: { type: 'string' } } }
  })
  assert.equal(spec.provider, 'spawn', '默认 spawn 后端')
  assert.equal(spec.label, 'cortex:n1', '标签透传（可追溯节点）')
  assert.equal(spec.delivery, 'caller', '一次性执行的结果只回调用方，不进父会话通知')
  assert.equal(spec.signal, signal, '取消信号原样透传')
  assert.deepEqual(spec.request.prompt, [{ type: 'text', text: 'do it' }], '文本提示词转 ContentBlock')
  assert.deepEqual(spec.request.agentOptions, { model: 'm1', maxTokens: 4096 }, '模型/预算透传')
  assert.equal(spec.request.maxDepth, 2, '深度上限透传（旧宿主 request 嵌套）')
  assert.equal('outputSchema' in spec, false, 'DSH 0.4 请求顶层不得携带 outputSchema')
  assert.equal('outputSchema' in spec.request, false, '旧宿主嵌套 request 同样不得携带 outputSchema')
  // rc.5 回归防线：startActivation 直接读 spec.parent/spec.prompt/spec.agentOptions/spec.maxDepth（平铺），
  // 只给嵌套 request 会报 "Cannot read properties of undefined (reading 'id')"（实机 qwen4 agent 叶子 12ms 失败）
  assert.equal(spec.parent.id, 'p1', 'rc.5 平铺 parent')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'do it' }], 'rc.5 平铺 prompt')
  assert.deepEqual(spec.agentOptions, { model: 'm1', maxTokens: 4096 }, 'rc.5 平铺 agentOptions')
  assert.equal(spec.maxDepth, 2, 'rc.5 平铺 maxDepth')
  assert.equal(out.childId, 'c1')
  assert.equal(out.result.stopReason, 'completed')
  assert.equal(disposed, 1, '句柄必须释放（maxActiveSubagents 名额不漏）')
})

test('bridge: runSpawn 在结果 reject 时仍释放句柄（异常路径不泄漏激活名额）', async () => {
  let disposed = 0
  const svc = {
    async startActivation() {
      return {
        childId: 'c2',
        result: Promise.reject(new Error('boom')),
        dispose: async () => { disposed += 1 }
      }
    }
  }
  await assert.rejects(() => runSpawn(svc, ctxWith(), { prompt: 'x', parent: { id: 'p' }, signal }), /boom/)
  assert.equal(disposed, 1, 'finally 中释放')
})

test('bridge: 服务缺失/旧形制 → 抛可执行诊断（不猜旧 API）', async () => {
  await assert.rejects(() => runSpawn(null, ctxWith(), { prompt: 'x', parent: {}, signal }), /subagents service unavailable/)
  const legacy = { start: async () => ({}) } // 0.1.x 形制：无 startActivation
  assert.equal(supportsModern(legacy), false, '特性探测识别旧形制')
  await assert.rejects(() => runSpawn(legacy, ctxWith(), { prompt: 'x', parent: {}, signal }), /startActivation/)
})

test('bridge: startContinuable 保留句柄不 dispose，并可透传 agentPreset', async () => {
  let disposed = 0
  let spec = null
  const svc = {
    async startActivation(s) {
      spec = s
      return { childId: 'child-9', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { disposed += 1 } }
    }
  }
  const out = await startContinuable(svc, { label: 'cortex:n2', prompt: 'first', parent: { id: 'p' }, signal, agentPreset: 'restricted' })
  assert.equal(out.childId, 'child-9')
  assert.equal(spec.request.agentPreset, 'restricted', 'preset 进入 request（旧宿主嵌套）')
  assert.equal(spec.agentPreset, 'restricted', 'rc.5 平铺 agentPreset（startActivation 直接读 spec.agentPreset）')
  assert.equal(disposed, 0, 'continuable 会话必须留在注册表供后续 followup，不得立即释放')
  // 显式释放时才 dispose（rc.5 activation.dispose 只停这一个激活）——释放后再无残留登记
  assert.equal(await releaseContinuable(svc, { parent: { id: 'p' }, childIds: ['child-9'] }), true)
  assert.equal(disposed, 1, 'releaseContinuable 精确释放登记的 activation')
  assert.equal(await releaseContinuable(svc, { parent: { id: 'p' }, childIds: ['child-9'] }), false, '重复释放无副作用')
})

test('bridge: continueContinuable 走 sendMessage（返回 inbox id，不返回结果）', async () => {
  const calls = []
  const svc = {
    startActivation: async () => ({}), // 真实 0.2.x 服务必然同时具备两个方法（这里只为通过形制断言）
    async sendMessage(...args) { calls.push(args); return 'msg-1' }
  }
  const id = await continueContinuable(svc, { parent: { id: 'p' }, childId: 'child-9', text: 'fix it', signal })
  assert.equal(id, 'msg-1')
  assert.equal(calls.length, 1)
  const [sender, target, content, opts] = calls[0]
  assert.equal(sender.id, 'p', '发送者必须是 live 父 Agent（相邻性校验）')
  assert.equal(target, 'child-9')
  assert.deepEqual(content, [{ type: 'text', text: 'fix it' }])
  assert.equal(opts.signal, signal)
  // 有 0.2.x 服务但缺 sendMessage（裁剪部署）→ 明确报"续轮不可用"而不是静默丢消息
  await assert.rejects(
    () => continueContinuable({ startActivation: async () => ({}) }, { parent: {}, childId: 'c', text: 'x', signal }),
    /sendMessage unavailable/
  )
})

test('bridge: releaseContinuable 精确释放 activation（rc.5 不用 drainDescendants 误杀同父子代理）；旧宿主回退 drainChildren', async () => {
  let disposed = 0
  let descendants = 0
  const svc = {
    async startActivation() {
      return { childId: 'child-r', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { disposed += 1 } }
    },
    drainDescendants: async () => { descendants += 1 }
  }
  await startContinuable(svc, { label: 'cortex:c', prompt: 'work', parent: { id: 'p' }, signal })
  // rc.5 服务没有 drainChildren；释放必须只停这一个激活（drainDescendants 会拆掉整棵子树）
  assert.equal(await releaseContinuable(svc, { parent: { id: 'p' }, childIds: ['child-r'] }), true)
  assert.equal(disposed, 1, '调用 activation.dispose()')
  assert.equal(descendants, 0, '绝不调用 drainDescendants([parent])（会误杀同父其它子代理/用户子代理）')

  // 未登记 activation 的旧会话：旧宿主 rc.1 的 drainChildren 精确释放仍可用
  const calls = []
  const legacy = {
    drainChildren: async (parent, ids) => { calls.push(['children', parent.id, ids]) },
    drainDescendants: async () => { descendants += 1 }
  }
  assert.equal(await releaseContinuable(legacy, { parent: { id: 'p' }, childIds: ['c1', 'c2'] }), true)
  assert.deepEqual(calls[0], ['children', 'p', ['c1', 'c2']], '精确到子会话，不误伤同父其它子会话')

  // 只有 drainDescendants 的宿主：宁可不释放也不做范围失控的整树释放
  const onlyDesc = { drainDescendants: async () => { descendants += 1 } }
  assert.equal(await releaseContinuable(onlyDesc, { parent: { id: 'p' }, childIds: ['c1'] }), false)
  assert.equal(descendants, 0, 'drainDescendants 绝不作为精确释放的退化路径')

  // dispose 失败不抛（结果已拿到，清理失败不改判失败）
  const boomSvc = { async startActivation() { return { childId: 'child-b', dispose: async () => { throw new Error('x') } } } }
  await startContinuable(boomSvc, { parent: { id: 'p' }, signal })
  assert.equal(await releaseContinuable(boomSvc, { parent: { id: 'p' }, childIds: ['child-b'] }), false)
  // dispose 失败后不得删除登记：下一次释放必须能重试（旧实现 finally 无条件 delete → 永远无法再释放）
  let flakyAttempts = 0
  const flakySvc = { async startActivation() { return { childId: 'child-flaky', dispose: async () => { flakyAttempts += 1; if (flakyAttempts === 1) throw new Error('transient') } } } }
  await startContinuable(flakySvc, { parent: { id: 'p' }, signal })
  assert.equal(await releaseContinuable(flakySvc, { parent: { id: 'p' }, childIds: ['child-flaky'] }), false)
  assert.equal(await releaseContinuable(flakySvc, { parent: { id: 'p' }, childIds: ['child-flaky'] }), true, 'dispose 失败保留登记，可再次重试')
  assert.equal(flakyAttempts, 2)
  assert.equal(await releaseContinuable({}, { parent: { id: 'p' }, childIds: [] }), false, '空列表不动作')
})

test('bridge: activationAgent 取 live Agent（agents 优先，旧访问器兜底）', () => {
  assert.equal(activationAgent({}, ''), null, '无 id → null')
  const live = { status: 'idle' }
  assert.equal(activationAgent(ctxWith({ agents: { get: () => live } }), 'c1'), live)
  const viaFn = { status: 'running' }
  assert.equal(activationAgent(ctxWith({ agent: () => viaFn }), 'c1'), viaFn, '旧式 ctx.get(\'agent\') 函数形态兜底')
  assert.equal(activationAgent(ctxWith(), 'c1'), null, '服务全缺席 → null（用量采集降级 0）')
  assert.equal(subagentsOf(ctxWith({ subagents: { startActivation: async () => ({}) } })).startActivation instanceof Function, true)
})

test('continuable-smoke: 0.3 接缝首建→续轮→会话读取→精确释放全链路可运行', async () => {
  // mock 一个 0.3 子代理服务：startActivation 建持久会话，sendMessage 追加第二轮 assistant 输出
  const events = [{ type: 'assistant/message', data: { content: [{ type: 'text', text: '{"ok":true,"answer":"first"}' }] } }]
  const session = { snapshotEvents: () => events } // 0.3 Session 无 .events，走兼容层快照
  const agent = { status: 'idle' }
  let disposed = 0
  const sent = []
  const subagents = {
    async startActivation(spec) {
      assert.equal(spec.delivery, 'caller', 'continuable 首建的结果只回调用方')
      assert.equal(spec.parent.id, 'parent-1', 'rc.5 平铺 parent')
      assert.equal(spec.agentOptions.model, 'qwen4', '默认调试子模型 qwen4 下发给子代理')
      return { childId: 'child-smoke', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => { disposed += 1 } }
    },
    async sendMessage(parent, childId, blocks, opts) {
      sent.push({ parent, childId, blocks, opts })
      events.push({ type: 'assistant/message', data: { content: [{ type: 'text', text: '{"ok":true,"answer":"second"}' }] } })
      return 'inbox-1'
    }
  }
  const services = {
    subagents,
    llm: {},
    sessions: { get: (id) => (id === 'child-smoke' ? session : undefined) },
    agents: { get: (id) => (id === 'child-smoke' ? agent : undefined) }
  }
  const ctx = { get: (name) => services[name] }
  const out = await runContinuableSmoke(ctx, { parent: { id: 'parent-1' }, timeoutMs: 2000 })
  assert.equal(out.ok, true, JSON.stringify(out.results.filter((r) => !r.ok)))
  assert.equal(out.results.some((r) => r.name.includes('上下文保持') && r.ok), true, '第二轮输出与首轮不同（同一会话续轮）')
  assert.equal(sent.length, 1, '续轮走 sendMessage 一次')
  assert.match(sent[0].blocks[0].text, /重新核对/, '纠偏提示词透传')
  assert.equal(disposed, 1, '结束时精确释放 activation（名额不漏）')
})
