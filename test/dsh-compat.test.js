/**
 * DSH 宿主接缝兼容层单测（0.2.2-rc.x 两代差异）：
 * 覆盖 Session 事件读取、TokenUsage 归一化、tokenMeter、工作区异步解析、resume 句柄、GoalRef、定时器取消、
 * 持久化会话读取（inspect / stat / open+read）、会话标题。全部用最小桩对象，不触达真实宿主。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  sessionEventsOf, sessionEventsReadOf, sessionEventCountOf, sessionHeaderOf, normalizeTokenUsage, usageFromMeasurement,
  workspaceByPath, unwrapAgentHandle, goalRefOf, cancelTimer, readStoredSessionEvents,
  storedSessionEventCountOf, sessionTitleOf, toolNamesOf, tokenUsageStateOf,
  workspaceDirectoryOf, timerOf
} from '../lib/engine/dsh-compat.js'

test('compat: Session 事件读取兼容旧 .events 与 rc.5 snapshotEvents/seq', () => {
  const legacyEvents = [{ type: 'user/message' }]
  const legacy = { events: legacyEvents }
  assert.equal(sessionEventsOf(legacy), legacyEvents, '旧形态直接返回同步 getter 数组')
  assert.equal(sessionEventCountOf(legacy), 1, '旧形态按数组长度')

  // rc.5：无 .events，只有 snapshotEvents() 与 seq（日志长度）
  const rc5Events = [{ type: 'user/message' }, { type: 'assistant/message' }]
  const rc5 = { get seq() { return rc5Events.length }, snapshotEvents: () => rc5Events }
  assert.equal(sessionEventsOf(rc5), rc5Events, 'rc.5 走 snapshotEvents 快照')
  assert.equal(sessionEventCountOf(rc5), 2, 'rc.5 优先 seq，O(1)')
  const noSeq = { snapshotEvents: () => rc5Events }
  assert.equal(sessionEventCountOf(noSeq), 2, '无 seq 时退回快照长度')
  // 读取失败必须可区分：ok:false（旧 sessionEventsOf 仍返回空数组给不关心错误的调用方）
  const broken = { snapshotEvents: () => { throw new Error('session released') } }
  const read = sessionEventsReadOf(broken)
  assert.equal(read.ok, false, '读取异常 → ok:false')
  assert.match(read.error, /released/)
  assert.deepEqual(sessionEventsOf({}), [], '无任何事件入口 → 空数组（不伪造）')
  assert.equal(sessionEventCountOf({}), null, '无法判定条数 → null（调用方保持等待）')
  assert.deepEqual(sessionEventsOf({ snapshotEvents: () => { throw new Error('closed') } }), [], '快照异常按无事件处理')
  assert.equal(sessionEventCountOf({ snapshotEvents: () => { throw new Error('closed') } }), null)
})

test('compat: Session.header 优先于旧 meta', () => {
  assert.deepEqual(sessionHeaderOf({ header: { cwd: 'C:/a' }, meta: { cwd: 'C:/b' } }), { cwd: 'C:/a' })
  assert.deepEqual(sessionHeaderOf({ meta: { cwd: 'C:/b' } }), { cwd: 'C:/b' }, '旧形态回退 meta')
  assert.equal(sessionHeaderOf(null), null)
})

test('compat: TokenUsage（rc.5）与扁平用量（旧）都归一化为计费口径', () => {
  const dshUsage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5 }
  assert.deepEqual(normalizeTokenUsage(dshUsage), { input: 135, output: 20, cached: 35 },
    'TokenUsage 适配：inputTokens 为未缓存输入 → input=inputTokens+cacheRead+cacheWrite（计费输入总量），cached=cacheRead+cacheWrite')
  assert.deepEqual(normalizeTokenUsage({ input: 10, output: 2, cached: 4 }), { input: 10, output: 2, cached: 4 },
    '旧扁平形态原样保留')
  assert.equal(normalizeTokenUsage(null), null)
  assert.equal(normalizeTokenUsage({ foo: 1 }), null, '无法识别不返回 0 伪用量')
})

test('compat: tokenMeter 测量结果——baseline.usage 走归一化，totalTokens 只作兜底', () => {
  const rc5Measurement = {
    baseline: { kind: 'usage', usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 } },
    totalTokens: 999
  }
  assert.deepEqual(usageFromMeasurement(rc5Measurement), { input: 13, output: 3, cached: 3 },
    'baseline.usage 优先（TokenUsage：input=未缓存+缓存读写总量）')
  assert.deepEqual(usageFromMeasurement({ baseline: { kind: 'usage', usage: { input: 7, output: 1, cached: 2 } } }),
    { input: 7, output: 1, cached: 2 }, '旧扁平 usage 兼容')
  assert.deepEqual(usageFromMeasurement({ baseline: { kind: 'estimated', tokens: 50 }, totalTokens: 50 }),
    { input: 50, output: 0, cached: 0 }, '无真实用量 → totalTokens 保守兜底')
  assert.equal(usageFromMeasurement({ baseline: { kind: 'none', tokens: 0 }, totalTokens: 0 }), null)
  assert.equal(usageFromMeasurement(null), null)
})

test('compat: workspaceRegistry.resolveByPath 同步/异步/Promise 拒绝都安全', async () => {
  const ws = { id: 'ws-1' }
  assert.equal(await workspaceByPath({ resolveByPath: (p) => (p === 'C:/a' ? ws : null) }, 'C:/a'), ws, '同步返回值')
  assert.equal(await workspaceByPath({ resolveByPath: async (p) => (p === 'C:/a' ? ws : undefined) }, 'C:/a'), ws, 'rc.5 Promise 返回值')
  assert.equal(await workspaceByPath({ resolveByPath: async () => { throw new Error('ENOENT') } }, 'C:/none'), null,
    '路径不存在（realpath 拒绝）→ null 业务原因')
  assert.equal(await workspaceByPath(null, 'C:/a'), null)
  assert.equal(await workspaceByPath({}, 'C:/a'), null)
  assert.equal(await workspaceByPath({ resolveByPath: async () => ws }, ''), null, '空路径不调用解析')
  // 非 ENOENT 的注册表异常必须上抛（不能当成 workspace-not-found 静默 skip）
  await assert.rejects(() => workspaceByPath({ resolveByPath: async () => { throw new Error('EIO registry down') } }, 'C:/x'), /EIO/)
})

test('compat: agents.resume 返回 AgentHandle（rc.5）或 Agent（旧）都能取出 Agent', () => {
  const agent = { followup() {} }
  const handle = { agent, dispose() {} }
  const a = unwrapAgentHandle(handle)
  assert.equal(a.agent, agent, 'rc.5 从 handle.agent 取 Agent')
  assert.equal(a.handle, handle, 'handle 保留（生命周期能力不能丢）')
  const b = unwrapAgentHandle(agent)
  assert.equal(b.agent, agent, '旧形态直接返回 Agent')
  assert.equal(b.handle, null)
  assert.deepEqual(unwrapAgentHandle({}), { agent: null, handle: null }, '无法识别 → 不猜测')
  assert.deepEqual(unwrapAgentHandle(null), { agent: null, handle: null })
})

test('compat: GoalRef 提取（rc.5 complete/block 所需）', () => {
  assert.deepEqual(goalRefOf({ id: 'g1', revision: 3 }), { id: 'g1', revision: 3 })
  assert.equal(goalRefOf({ id: 'g1' }), null, '缺 revision 不可作为 CAS 依据')
  assert.equal(goalRefOf(null), null)
})

test('compat: cordis timer disposer 函数与 {cancel} 对象都可取消', () => {
  let called = 0
  assert.equal(cancelTimer(() => { called += 1 }), true)
  assert.equal(called, 1, 'rc.5 返回函数 → 直接调用')
  const obj = { cancel() { called += 1 } }
  assert.equal(cancelTimer(obj), true)
  assert.equal(called, 2, '旧形态 {cancel} → 调 cancel')
  assert.equal(cancelTimer(null), false)
  assert.equal(cancelTimer({}), false)
  assert.equal(cancelTimer(() => { throw new Error('gone') }), false, '已取消/已释放不抛')
})

test('compat: 持久化会话读取——旧 inspect 与 rc.5 open(read)/stat', async () => {
  const events = [{ type: 'user/message' }, { type: 'assistant/message' }]
  const legacy = { inspect: async () => ({ events }) }
  assert.equal(await readStoredSessionEvents(legacy, 's1'), events, '旧宿主 inspect')
  assert.equal(await storedSessionEventCountOf(legacy, 's1'), 2, '旧宿主 inspect 计数')
  assert.equal(await storedSessionEventCountOf({ inspect: async () => ({ seq: 7 }) }, 's1'), 7, '旧宿主 seq 口径')

  let closed = 0
  const rc5 = {
    stat: async () => ({ eventCount: 42 }),
    open: async (id, access) => {
      assert.equal(id, 's1')
      assert.equal(access, 'read', '只读句柄，不抢写所有权')
      return { read: async () => ({ events }), close: async () => { closed += 1 } }
    }
  }
  assert.equal(await storedSessionEventCountOf(rc5, 's1'), 42, 'rc.5 stat.eventCount 优先（不读正文）')
  assert.equal(await readStoredSessionEvents(rc5, 's1'), events, 'rc.5 open+read')
  assert.equal(closed, 1, '读句柄 finally 释放')
  const noCount = {
    stat: async () => ({ header: {} }),
    open: async () => ({ read: async () => ({ events }), close: async () => {} })
  }
  assert.equal(await storedSessionEventCountOf(noCount, 's1'), 2, 'eventCount 缺失 → 读句柄计数')
  const failing = { open: async () => { throw new Error('missing') } }
  assert.equal(await readStoredSessionEvents(failing, 's1'), null)
  assert.equal(await storedSessionEventCountOf(failing, 's1'), null)
  assert.equal(await readStoredSessionEvents(null, 's1'), null)
})

test('compat: 会话标题——sessionTitle 服务优先，事件日志 session/title 兜底', () => {
  const session = { header: { id: 's1' } }
  const svc = { get: (s) => (s === session ? { title: '修复崩溃' } : undefined) }
  assert.equal(sessionTitleOf(svc, session), '修复崩溃')
  // 服务缺席/离线 → 从事件日志折叠（rc.5 标题是日志投影；header 不带标题）
  assert.equal(sessionTitleOf(null, session, [{ type: 'session/title', data: { title: '旧标题' } }, { type: 'session/title', data: { title: '新标题' } }]),
    '新标题', '取最后一次 session/title')
  assert.equal(sessionTitleOf({ get: () => { throw new Error('not live') } }, session, [{ type: 'session/title', data: { title: '事件标题' } }]),
    '事件标题', '服务异常不影响事件兜底')
  assert.equal(sessionTitleOf(null, session, []), null)
})

test('compat: 工具名枚举——0.3 getAll(scope) 优先，0.2 schemas() 回退；PTC root 仅 run_code', () => {
  // DSH 0.3：schemas() 已移除；ctx.tools.getAll(scope?) 返回 root registry 的 ToolDefinition[]（字段 name）
  let seenScope = 'unset'
  const ctx03 = { get: (n) => (n === 'tools' ? {
    getAll: (scope) => {
      seenScope = scope
      return [{ name: 'run_code' }]
    }
  } : undefined) }
  assert.deepEqual(toolNamesOf(ctx03), ['run_code'], 'PTC root 下 getAll 只列 run_code')
  const scope = { id: 'agent-1' }
  toolNamesOf(ctx03, scope)
  assert.equal(seenScope, scope, '作用域透传给 getAll')
  const native = { get: (n) => (n === 'tools' ? { getAll: () => [{ name: 'read' }, { name: 'web_search' }] } : undefined) }
  assert.deepEqual(toolNamesOf(native), ['read', 'web_search'], 'native root 列出真实工具')

  // 0.2 旧宿主：只有 schemas()
  const ctx02 = { get: (n) => (n === 'tools' ? { schemas: () => [{ name: 'read' }, { name: 'mcp__x__y' }] } : undefined) }
  assert.deepEqual(toolNamesOf(ctx02), ['read', 'mcp__x__y'], '旧 schemas() 回退')

  // getAll 抛错（无 root / 无作用域）→ 回退旧 API；都失败 → 空数组
  const throwingNew = { get: (n) => (n === 'tools' ? { getAll: () => { throw new Error('TOOL_REGISTRY_UNAVAILABLE') }, schemas: () => [{ name: 'read' }] } : undefined) }
  assert.deepEqual(toolNamesOf(throwingNew), ['read'], 'getAll 失败仍可回退 schemas')
  assert.deepEqual(toolNamesOf({ get: (n) => (n === 'tools' ? { getAll: () => { throw new Error('x') } } : undefined) }), [], '无法枚举 → 空数组')
  assert.deepEqual(toolNamesOf({}), [], '无 tools 服务 → 空数组')
  assert.deepEqual(toolNamesOf(null), [])
})

test('compat: tokenUsage 状态读取——0.3 sessionData 只读视图优先，0.2 sessionProjections 回退', () => {
  const state = { totals: { uncachedInputTokens: 1, outputTokens: 2 } }
  const session03 = { readonlyView: () => ({ getState: (k) => (k === 'tokenUsage' ? { value: state } : undefined) }) }
  assert.equal(tokenUsageStateOf({ get: () => { throw new Error('0.3 路径不应访问 sessionProjections') } }, session03), state,
    '存在 readonlyView 时走 sessionData 状态（不依赖已弃用注册表）')
  const session02 = {}
  const ctx02 = { get: (n) => (n === 'sessionProjections' ? { stateOf: (s, k) => (k === 'tokenUsage' ? state : null) } : null) }
  assert.equal(tokenUsageStateOf(ctx02, session02), state, '0.2 回退 sessionProjections.stateOf')
  assert.equal(tokenUsageStateOf({ get: () => undefined }, session02), null)
  assert.equal(tokenUsageStateOf(ctx02, null), null)
})

test('compat: 工作区主目录——DSH 0.4 读 environments.mainDirectory，旧宿主回退 path', () => {
  const ws = { id: 'w1', defaultEnvironmentId: 'env-1', title: '环境工作区' }
  const registry = { environments: { mainDirectory: (id) => (id === 'env-1' ? 'C:/wk/env' : '') } }
  assert.equal(workspaceDirectoryOf(registry, ws), 'C:/wk/env', '0.4 环境模型读取默认环境主目录')
  assert.equal(workspaceDirectoryOf(registry, { ...ws, path: 'C:/old' }), 'C:/wk/env', '新模型优先于遗留 path 字段')
  assert.equal(workspaceDirectoryOf({}, { id: 'w2', path: 'C:/wk/old' }), 'C:/wk/old', '旧宿主回退 workspace.path')
  assert.equal(workspaceDirectoryOf({ environments: { mainDirectory: () => { throw new Error('ENVIRONMENT_UNKNOWN') } } }, { id: 'w3', defaultEnvironmentId: 'gone', path: 'C:/fallback' }),
    'C:/fallback', '环境记录缺失时回退旧 path，不抛错')
  assert.equal(workspaceDirectoryOf(registry, null), null)
  assert.equal(workspaceDirectoryOf(null, { id: 'w4' }), null, '无目录字段返回 null')
})

test('compat: 计时器服务——DSH 0.4 的 std:timer 优先，旧 timer 与 ctx.std.timer 可回退', () => {
  const stdTimer = { timeout() {}, interval() {} }
  const legacyTimer = { timeout() {}, interval() {} }
  assert.equal(timerOf({ get: (k) => (k === 'std:timer' ? stdTimer : k === 'timer' ? legacyTimer : null) }), stdTimer,
    '两个键同时存在时优先 std:timer（0.4 正式键）')
  assert.equal(timerOf({ get: (k) => (k === 'timer' ? legacyTimer : null) }), legacyTimer, '旧宿主回退 timer')
  assert.equal(timerOf({ get: () => undefined, std: { timer: stdTimer } }), stdTimer, '无 get 结果时读 ctx.std.timer')
  assert.equal(timerOf({ timer: legacyTimer }), legacyTimer, '测试桩/旧属性形态回退 ctx.timer')
  assert.equal(timerOf({ get: (k) => { if (k === 'std:timer') throw new Error('inactive'); return legacyTimer } }), legacyTimer,
    'std:timer 读取异常时回退 timer，不阻断装载')
  assert.equal(timerOf(null), null)
  assert.equal(timerOf({ get: () => undefined }), null, '无计时器服务返回 null（调用方回退原生定时器）')
})
