/**
 * 看门狗单元测试：调度到期判定 / 工作区间 / 目标评估循环 / 注入通道 / 存储与 UI。
 * 纯 Node（Mock Context + llm stub），不发起真实模型调用；runChatCompletion 走全真路径
 * （仅依赖 ctx.get('llm').stream——stub 提供假 chunk 流）。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WatchdogService, WATCHDOG_DEFAULTS, computeDue, inWorkWindow, resolveTarget,
  parseEvalOutput, isConversationDone, parseCliArgs, buildEvalPrompt, deriveNextFireAt, newId
} from '../lib/watchdog.js'
import { JsonlStore } from '../lib/engine/store.js'
import { CortexService } from '../lib/service.js'
import { createUiServer, renderWatchdogPage } from '../lib/ui-server.js'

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


/** 本地时间构造（getDay/getHours 均为本地时区，与语义一致；h 缺省 0——必须显式缺省防 NaN Date）。 */
function at(y, mo, d, h = 0, mi = 0) { return new Date(y, mo - 1, d, h, mi) }

/** 规则骨架（测试用）。 */
function baseRule(over = {}) {
  const rule = {
    id: 'wd-test-1', kind: 'schedule', enabled: true, deleted: false,
    target: { workspaceId: 'ws-1' }, schedule: { at: null, afterSeconds: null, everySeconds: null, startAt: null, endAt: null, count: null, fires: 0 },
    goal: null, state: 'active',
    progress: { triggered: 0, injected: 0, evals: 0, rounds: 0, lastTriggeredAt: null, lastInjectedAt: null, lastEvalAt: null, watermarkSeq: null, lastSkip: null },
    createdAt: at(2026, 8, 1, 8).toISOString(),
    ...over
  }
  return rule
}

function makeCtx() {
  const services = {}
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get: (name) => services[name],
    _set(name, value) { services[name] = value }
  }
}

/** 最小 agents stub。 */
function registryStub(ws = {}) {
  const map = new Map()
  const wsObj = { id: 'ws-1', title: '工作区一', path: 'C:/wk/one', sessionIds: ['s-1'], ...ws }
  map.set(String(wsObj.id), wsObj)
  return {
    get: (id) => map.get(String(id)),
    // rc.5：resolveByPath 返回 Promise（旧宿主同步）——测试走真实异步形态，确保调用方都 await
    resolveByPath: async (p) => (String(p) === wsObj.path ? wsObj : null),
    list: () => [...map.values()],
    create: async (p, title) => { const w = { id: 'ws-new', title: title ?? null, path: p, sessionIds: [] }; map.set('ws-new', w); return w }
  }
}

/** agent stub：events 为数组引用（测试推进"对话完成"水位）；followup 记录并模拟宿主 append。
 *  session 按 DSH 0.2.2-rc.5 形态构造：无 .events getter，只有 snapshotEvents() 与 seq——
 *  若仍读 session.events，水位恒为 null、看门狗目标循环/任务列表测试会全部失败（回归防线）。 */
function agentStub(sessionId = 's-1', events = []) {
  const session = {
    id: sessionId,
    get seq() { return events.length },
    snapshotEvents: () => events
  }
  const agent = {
    id: sessionId,
    status: 'idle',
    session,
    followups: [],
    followup(message) {
      agent.followups.push(message)
      events.push({ type: 'agent/inbox/spliced', data: {} })
    }
  }
  return agent
}

/** llm stub：产出指定 JSON 的假 chunk 流（runChatCompletion 解析契约）。 */
function llmJsonStub(output, usage = { inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }) {
  return {
    stream: async function* () {
      yield { type: 'text-delta', text: JSON.stringify(output) }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: 'completed' }
    }
  }
}

/** 构造看门狗 + 真实 JsonlStore + mock ctx。 */
function makeWatchdog(extra = {}) {
  const dir = mkTmpDir('cortex-wd-')
  const store = new JsonlStore(dir)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', extra.registry ?? registryStub())
  ctx._set('llm', extra.llm ?? llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: 'done' }))
  const cfg = { tickMs: 0, ...(extra.cfg ?? {}) }
  const svc = { store, models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', provider: 'p', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, cfg, svc)
  return { watchdog, ctx, store, dir }
}

// ─────────────────────────── 纯函数 ───────────────────────────

test('watchdog: computeDue——at/after/every/count/startAt/endAt/goal-loop', () => {
  const now = at(2026, 8, 24, 10).getTime()
  // at：未到 → 不 due；已到与未触发 → 一次性 due；已触发 → 不再
  assert.equal(computeDue(baseRule({ schedule: { at: at(2026, 8, 24, 11).toISOString() } }), now).due, false)
  const atDue = computeDue(baseRule({ schedule: { at: at(2026, 8, 24, 9).toISOString() } }), now)
  assert.equal(atDue.due, true); assert.equal(atDue.once, true)
  assert.equal(computeDue(baseRule({ schedule: { at: at(2026, 8, 24, 9).toISOString() }, progress: { triggered: 1, lastTriggeredAt: at(2026, 8, 24, 9).toISOString() } }), now).due, false)
  // after：未到 → 不 due；到 → 一次性（基准=startAt??createdAt——此处显式 startAt 控制）
  assert.equal(computeDue(baseRule({ schedule: { afterSeconds: 3600, startAt: at(2026, 8, 24, 9, 30).toISOString() } }), now).due, false, 'after 未到')
  assert.equal(computeDue(baseRule({ schedule: { afterSeconds: 60, startAt: at(2026, 8, 24, 9).toISOString() } }), now).due, true, 'after 已到')
  // every：周期未到 → 不 due；到 → due；count 满 → finished（基准=上次触发）
  const every = baseRule({ schedule: { everySeconds: 300 } })
  assert.equal(computeDue({ ...every, progress: { lastTriggeredAt: at(2026, 8, 24, 9, 59).toISOString() } }, now).due, false, '周期未到（60s<300s）')
  assert.equal(computeDue({ ...every, progress: { lastTriggeredAt: at(2026, 8, 24, 9).toISOString() } }, now + 301000).due, true, '周期已到')
  const counted = computeDue(baseRule({ schedule: { everySeconds: 300, count: 2 }, progress: { fires: 2, lastTriggeredAt: at(2026, 8, 24, 9).toISOString() } }), now + 301000)
  assert.equal(counted.due, false); assert.equal(counted.finished, 'done')
  // startAt 未到 → 不 due（即使 after 已过基准）
  assert.equal(computeDue(baseRule({ schedule: { afterSeconds: 1, startAt: at(2026, 8, 24, 11).toISOString() } }), now).due, false)
  // endAt 已到 → expired（定时中止）
  const exp = computeDue(baseRule({ schedule: { everySeconds: 300, endAt: at(2026, 8, 24, 9).toISOString() } }), now)
  assert.equal(exp.expired, true)
  // goal-loop：未启动 → due；已启动 → 由评估循环驱动（不 due）
  const goal = baseRule({ kind: 'goal-loop', schedule: null, goal: { objectives: ['修复崩溃'], maxRounds: 3, mode: 'one-shot' } })
  assert.equal(computeDue(goal, now).due, true)
  assert.equal(computeDue({ ...goal, progress: { lastInjectedAt: at(2026, 8, 24, 9).toISOString() } }, now).due, false)
  // goal-loop mode:every 视同周期规则（intervalSeconds；未启动时首轮尽快启动——）
  const gEvery = { ...goal, goal: { ...goal.goal, mode: 'every', intervalSeconds: 300 } }
  assert.equal(computeDue(gEvery, now).due, true, '未启动 → 尽快首注')
  assert.equal(computeDue({ ...gEvery, progress: { lastInjectedAt: at(2026, 8, 24, 9, 30).toISOString(), lastTriggeredAt: at(2026, 8, 24, 9, 59).toISOString() } }, now).due, false, '已启动且周期未到 → 不 due')
  assert.equal(computeDue({ ...gEvery, progress: { lastInjectedAt: at(2026, 8, 24, 9).toISOString(), lastTriggeredAt: at(2026, 8, 24, 9).toISOString() } }, now + 301000).due, true, '周期已到 → due（防停摆复注）')
  // 非 active → 不 due
  assert.equal(computeDue({ ...baseRule(), state: 'paused' }, now).due, false)
})

test('watchdog: inWorkWindow——无窗口/工作日/周末/跨午夜/全天', () => {
  assert.equal(inWorkWindow(null, at(2026, 8, 24, 3)), true, '无窗口=全天')
  assert.equal(inWorkWindow({}, at(2026, 8, 24, 3)), true, '空窗口=全天')
  const win = { start: '09:00', end: '18:00', days: null }
  assert.equal(inWorkWindow(win, at(2026, 8, 24, 10)), true, '工作日 10:00 在区内')
  assert.equal(inWorkWindow(win, at(2026, 8, 24, 8, 59)), false, '开始前不触发')
  assert.equal(inWorkWindow(win, at(2026, 8, 24, 18, 1)), false, '结束后不触发')
  const weekend = { start: '09:00', end: '18:00', days: ['1', '2', '3', '4', '5'] }
  assert.equal(inWorkWindow(weekend, at(2026, 8, 22, 10)), false, '周六（days 不含 6）不在区')
  const cross = { start: '22:00', end: '06:00', days: null }
  assert.equal(inWorkWindow(cross, at(2026, 8, 23, 23, 30)), true, '跨午夜：22:30 在区内')
  assert.equal(inWorkWindow(cross, at(2026, 8, 23, 5, 30)), true, '跨午夜：05:30 仍在区内（午夜后）')
  assert.equal(inWorkWindow(cross, at(2026, 8, 23, 12)), false, '跨午夜：12:00 区外')
  assert.equal(inWorkWindow({ start: '00:00', end: '00:00' }, at(2026, 8, 23, 12)), true, 'start==end=全天')
})

test('watchdog: deriveNextFireAt——周期/一次性/已到期/非active', () => {
  const now = at(2026, 8, 24, 10).getTime()
  assert.equal(deriveNextFireAt(baseRule({ state: 'paused' }), now), null)
  // 周期未到期：下次=上次触发+周期；已到期 → null（表示尽快触发）
  const every = baseRule({ schedule: { everySeconds: 300 }, progress: { lastTriggeredAt: at(2026, 8, 24, 9, 59).toISOString() } })
  assert.equal(deriveNextFireAt(every, now), at(2026, 8, 24, 9, 59).getTime() + 300000, '周期=上次触发+周期')
  assert.equal(deriveNextFireAt(baseRule({ schedule: { everySeconds: 300 } }), now), null, '已到期=null（尽快触发）')
  const atRule = baseRule({ schedule: { at: at(2026, 8, 24, 11).toISOString() } })
  assert.equal(deriveNextFireAt(atRule, now), at(2026, 8, 24, 11).getTime())
  assert.equal(deriveNextFireAt({ ...atRule, progress: { lastTriggeredAt: at(2026, 8, 24, 11).toISOString() } }, now), null, '一次性已触发=null')
})

test('watchdog: resolveTarget——id/path/最新会话/session直指/缺失（rc.5 异步 resolveByPath）', async () => {
  const reg = registryStub()
  assert.equal((await resolveTarget({ target: { workspaceId: 'ws-1' } }, reg)).ok, true)
  assert.equal((await resolveTarget({ target: { workspaceId: 'ws-1' } }, reg)).sessionId, 's-1', '缺 sessionId → 工作区最新会话')
  assert.equal((await resolveTarget({ target: { workspacePath: 'C:/wk/one' } }, reg)).ok, true, '路径动态解析（await Promise）')
  assert.equal((await resolveTarget({ target: { workspacePath: 'C:/x/none' } }, reg)).ok, false)
  const noSess = registryStub({ sessionIds: [] })
  assert.equal((await resolveTarget({ target: { workspaceId: 'ws-1' } }, noSess)).ok, false)
  assert.equal((await resolveTarget({}, reg)).ok, false, '无目标 → workspace-not-found')
  assert.equal((await resolveTarget({ target: { sessionId: 's-9' } }, reg)).ok, true, 'session 直指无需工作区')
  // 路径解析拒绝（rc.5 realpath 失败）→ 业务原因 workspace-not-found，不抛出
  const rejecting = { ...registryStub(), resolveByPath: async () => { throw new Error('ENOENT') } }
  const bad = await resolveTarget({ target: { workspacePath: 'C:/missing' } }, rejecting)
  assert.equal(bad.ok, false)
})

test('watchdog: parseEvalOutput——契约校验/越界/降级字段', () => {
  const good = { met: true, score: 0.88, summary: '达成', issues: [{ goal: 'g1', issue: '缺测试', suggestion: '补' }], remediation: '补齐单元测试' }
  const out = parseEvalOutput(good)
  assert.equal(out.met, true); assert.equal(out.score, 0.88); assert.equal(out.issues.length, 1)
  assert.equal(parseEvalOutput(null), null)
  assert.equal(parseEvalOutput([{ met: true }]), null, '数组根非法')
  assert.equal(parseEvalOutput({ met: 'yes', score: 0.5, issues: [] }), null, 'met 非布尔')
  assert.equal(parseEvalOutput({ met: true, score: 1.5, issues: [] }), null, 'score 越界')
  assert.equal(parseEvalOutput({ met: true, score: -0.1, issues: [] }), null, 'score 负数')
  const weak = parseEvalOutput({ met: true, score: 0.5, issues: [{ issue: 'a' }, { wrong: true }], remediation: '', summary: '' })
  assert.ok(weak, '弱字段降级：仅 issue 必须有')
  assert.equal(weak.issues.length, 1)
})

test('watchdog: isConversationDone——水位推进+空闲=完成', () => {
  assert.equal(isConversationDone({ status: 'idle', eventsLen: 5, watermarkSeq: 5 }), false, '未推进')
  assert.equal(isConversationDone({ status: 'running', eventsLen: 6, watermarkSeq: 5 }), false, '运行中不算完成')
  assert.equal(isConversationDone({ status: 'idle', eventsLen: 6, watermarkSeq: 5 }), true)
  assert.equal(isConversationDone({ status: 'idle', eventsLen: 8, watermarkSeq: null }), false, '无水位')
})

test('watchdog: parseCliArgs——flags/正文/引号/--key=value', () => {
  const { flags, rest } = parseCliArgs('--every 300 --name "周末巡检" 检查本周 bug 单')
  assert.equal(flags.every, '300'); assert.equal(flags.name, '周末巡检'); assert.equal(rest, '检查本周 bug 单')
  const eq = parseCliArgs('--rounds=3 目标一||目标二')
  assert.equal(eq.flags.rounds, '3'); assert.equal(eq.rest, '目标一||目标二')
  const short = parseCliArgs('--days 1,2,3 -- 正文 --x')
  assert.equal(short.flags.days, '1,2,3')
  const spaced = parseCliArgs('--name "my task" --task "hello world" 正文')
  assert.equal(spaced.flags.name, 'my task', '引号内空格保留为同一个值')
  assert.equal(spaced.flags.task, 'hello world')
  assert.equal(spaced.rest, '正文')
})

test('watchdog: buildEvalPrompt——转录截断', () => {
  const obj = buildEvalPrompt(['修复崩溃'], 'x'.repeat(5000), null, 100)
  assert.ok(obj.includes('修复崩溃'), '目标进入提示词')
  assert.ok(obj.includes('…（截断）'), '超长转录有截断标记')
  assert.ok(obj.length < 400, '截断后总量有界')
})

// ─────────────────────────── 服务状态机 ───────────────────────────

test('watchdog: addTask 校验——every 下限/互斥/目标缺失', () => {
  const { watchdog } = makeWatchdog()
  assert.throws(() => watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 60 } }), /300/, 'every<300 拒绝')
  assert.throws(() => watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, at: at(2026, 8, 25).toISOString() } }), /互斥/)
  assert.throws(() => watchdog.addTask({ target: {}, schedule: { everySeconds: 300 } }), /workspace/)
  assert.throws(() => watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: [], maxRounds: 1 } }), /目标至少一个/)
  const ok = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: '巡检' } })
  assert.ok(String(ok.id).startsWith('wd-'), 'id 前缀')
  assert.ok(Number.isFinite(Date.parse(ok.createdAt)))
})

test('watchdog: tick 注入与幂等/暂停/一次性终态', async () => {
  const events = [{ type: 'user/message' }]
  const agent = agentStub('s-1', events)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd2-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, name: '巡检', schedule: { afterSeconds: 1, text: '巡检任务' } })
  const t0 = Date.parse(rule.createdAt)
  // 未到期 → 无注入
  await watchdog.tickOnce(t0 + 200)
  assert.equal(agent.followups.length, 0)
  // 到期 → 注入 1 次（幂等：一次性仅一次），规则转 done
  await watchdog.tickOnce(t0 + 3000)
  assert.equal(agent.followups.length, 1)
  assert.ok(String(agent.followups[0].content[0].text).startsWith('【看门狗】'), '注入文本带来源标记')
  assert.equal(watchdog.getRule(rule.id).state, 'done', '一次性后终态 done')
  await watchdog.tickOnce(t0 + 6000)
  assert.equal(agent.followups.length, 1, 'done 后不再注入')
  // 周期规则：暂停不触发
  const p2 = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: 'x' } })
  watchdog.pause(p2.id)
  await watchdog.tickOnce(t0 + 400000)
  assert.equal(agent.followups.length, 1, 'paused 不触发')
  // 手动触发绕过窗口/周期（runNow）
  await watchdog.runNow(p2.id)
  assert.equal(agent.followups.length, 2, '手动触发注入')
})

test('watchdog: 工作区间门——窗口外静默延后，窗口内执行', async () => {
  const agent = agentStub()
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd3-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  watchdog.setWindow('ws-1', null, '09:00', '18:00', null)
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: '夜巡?' } })
  // 固定 createdAt 为确定性基准（昨日 09:00，工作区窗口 09-18 内）——消除对真实时钟的依赖
  // （flaky 根因：createdAt=Date.now() 而测试传固定 past 日期 → nowMs<startMs(createdAt) 恒不 due）
  const base = at(2026, 8, 24, 9)
  rule.createdAt = base.toISOString()
  watchdog.store.update('watchdog_rules', rule)
  const t0 = Date.parse(rule.createdAt)
  // 窗口外（20:00，晚于基准且 every 已到期）→ 不触发、不记 run
  await watchdog.tickOnce(at(2026, 8, 24, 20).getTime())
  assert.equal(agent.followups.length, 0)
  const runs = watchdog.listRuns(20)
  assert.equal(runs.filter((r) => r.type === 'inject').length, 0, '窗口外无注入 run')
  // 窗口内（次日 10:00，晚于基准、every 到期、在 09-18 区间）→ 触发
  await watchdog.tickOnce(at(2026, 8, 25, 10).getTime())
  assert.equal(agent.followups.length, 1)
})

test('watchdog: endAt 定时中止——expired 状态 + 审计 run 行', async () => {
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  const dir = mkTmpDir('cortex-wd4-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, endAt: at(2026, 8, 23, 18).toISOString(), text: 'x' } })
  await watchdog.tickOnce(at(2026, 8, 23, 19).getTime())
  assert.equal(watchdog.getRule(rule.id).state, 'expired', 'endAt 后 → expired')
  const expRuns = watchdog.listRuns(20).filter((r) => r.type === 'expired')
  assert.equal(expRuns.length, 1, 'expired 审计行')
})

test('watchdog: resume 失败回退——skip 留痕 + 节流', async () => {
  let resumeCalls = 0
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', {
    get: () => undefined,
    resume: async () => { resumeCalls += 1; throw new Error('subagent-owned') }
  })
  const dir = mkTmpDir('cortex-wd5-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { afterSeconds: 1, text: 'x' } })
  const t0 = Date.parse(rule.createdAt)
  await watchdog.tickOnce(t0 + 3000)
  assert.equal(resumeCalls, 1, '尝试 resume')
  const skips = watchdog.listRuns(20).filter((r) => r.type === 'skip')
  assert.equal(skips.length, 1)
  assert.ok(String(skips[0].detail).includes('subagent-owned'), 'skip 记录原因')
  // 5min 节流内不再记 skip（同规则下轮静默）
  await watchdog.tickOnce(t0 + 4000)
  assert.equal(watchdog.listRuns(20).filter((r) => r.type === 'skip').length, 1, '节流内仅一条 skip')
})

test('watchdog: 目标循环——评估 met 达成 → done + complete；recordSCall 记账', async () => {
  const events = [{ type: 'user/message', data: { message: { content: [{ type: 'text', text: '开始' }] } } }]
  const agent = agentStub('s-1', events)
  let sCall = 0
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  ctx._set('llm', llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: 'done' }))
  const dir = mkTmpDir('cortex-wd6-')
  const svc = {
    store: new JsonlStore(dir), models: [],
    activeModel: () => null,
    strongestOf: () => ({ model: { id: 's0', provider: 'p', tier: 'L3' } }),
    recordSCall: (...a) => { sCall += 1 }, ctx
  }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, name: '目标一', goal: { objectives: ['修复崩溃'], maxRounds: 3 } })
  // 首轮：注入任务
  await watchdog.tickOnce(Date.now() + 1)
  assert.equal(agent.followups.length, 1, '目标循环首次注入任务')
  // 模拟对话已响应（事件推进 → 完成判定通过）
  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已修复' }] } } })
  await watchdog.tickOnce(Date.now() + 2)
  const after = watchdog.getRule(rule.id)
  assert.equal(after.state, 'done', '评估 met 达成 → done')
  assert.equal(after.lastEval?.met, true)
  assert.equal(after.lastEval?.score, 0.9)
  assert.equal(sCall, 1, '评估经 recordSCall 记账')
  await watchdog.tickOnce(Date.now() + 3)
  assert.equal(watchdog.getRule(rule.id).state, 'done', '达成后不再循环')
})

test('watchdog: 目标循环——maxRounds 耗尽 → exhausted + 提示回注', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  ctx._set('llm', llmJsonStub({ met: false, score: 0.4, summary: '仍缺', issues: [{ goal: 'g', issue: 'i', suggestion: 's' }], remediation: '继续补测试' }))
  const dir = mkTmpDir('cortex-wd7-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['修复'], maxRounds: 2 } })
  await watchdog.tickOnce(Date.now() + 1)
  assert.equal(agent.followups.length, 1, '首轮注入')
  // 评估：未达成 → remediation 回注（followup 第 2 条）
  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '尝试' }] } } })
  await watchdog.tickOnce(Date.now() + 2)
  assert.equal(agent.followups.length, 2, '改进意见回注')
  assert.equal(watchdog.getRule(rule.id).progress?.rounds, 1)
  // 仍未达成 → exhausted + 人工介入提示（followup 第 3 条）
  events.push({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '再试' }] } } })
  await watchdog.tickOnce(Date.now() + 3)
  const after = watchdog.getRule(rule.id)
  assert.equal(after.state, 'exhausted', '轮次耗尽')
  assert.equal(after.progress.rounds, 2)
  assert.ok(after.lastEval?.remediation)
  assert.equal(agent.followups.length, 3, 'exhausted 提示已注入')
  assert.ok(watchdog.listRuns(50).some((r) => r.type === 'exhausted'), 'exhausted 审计行')
})

test('watchdog: 墓碑过滤与 runs 保留上限 compact', async () => {
  const { watchdog } = makeWatchdog({ cfg: { runKeep: 3 } })
  // 产生 >3 条 run 行（created/removed 各一条）
  for (let i = 0; i < 4; i++) {
    const r = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: 't' + i } })
    watchdog.remove(r.id)
  }
  const runs = watchdog.listRuns(50)
  // 松弛量语义——runKeep 3 时 compact 触发线=4.5，稳定后行数在 [3, 5) 有界（非精确 3；
  // 原无松弛实现每超限重写（写放大）与精确 3 行互为取舍）
  assert.ok(runs.length >= 3 && runs.length < 5, `runs 保留有界（runKeep 3×1.5，实际 ${runs.length}）`)
  assert.equal(watchdog.listRules().length, 0, '墓碑规则被 listRules 过滤')
})

test('watchdog: 工作区间单键 last-write-wins + clear', () => {
  const { watchdog } = makeWatchdog()
  watchdog.setWindow('ws-1', null, '09:00', '18:00', ['1', '2', '3', '4', '5'])
  watchdog.setWindow('ws-1', null, '10:00', '20:00', null)
  const wins = watchdog.listWindows()
  assert.equal(wins.length, 1, '同工作区单键覆盖')
  const cur = watchdog.windowFor('ws-1', null)
  assert.equal(cur.start, '10:00'); assert.equal(cur.end, '20:00'); assert.equal(cur.days, null)
  watchdog.clearWindow('ws-1', null)
  assert.equal(watchdog.windowFor('ws-1', null), null, 'clear 后=全天')
  // 校验非法时间
  const { watchdog: w2 } = makeWatchdog()
  assert.throws(() => w2.setWindow('ws-1', null, '25:00', '18:00'), /HH:MM/)
})

// ─────────────────────────── UI 面 ───────────────────────────

test('watchdog: ui——rules/页面/非法 action 400/窗口设置', async () => {
  const dir = mkTmpDir('cortex-wd8-')
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('sessions', { list: () => [{ id: 's-1', meta: { title: '会话一' } }] })
  ctx._set('llm', llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: '' }))
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: '巡检' } })
  const ui = createUiServer(svc, { port: 0, watchdog })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const port = ui.status()?.port
  const getJson = (path2) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: path2 }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve(JSON.parse(b)) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  const postJson = (path2, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, path: path2, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.end(data)
  })
  try {
    const rules = await getJson('/api/watchdog/rules')
    assert.equal(rules.ok, true)
    assert.equal(rules.rules.length, 1)
    const targets = await getJson('/api/watchdog/targets')
    assert.equal(targets.ok, true)
    assert.ok(targets.workspaces.length >= 1)
    const bad = await postJson('/api/watchdog', { action: 'evil' })
    assert.equal(bad.status, 400, '非法 action → 400')
    assert.ok(bad.json.allowed.includes('add-task'), '响应带允许列表')
    const winSet = await postJson('/api/watchdog', { action: 'window-set', workspaceId: 'ws-1', start: '09:00', end: '18:00', days: [1, 2, 3, 4, 5] })
    assert.equal(winSet.json.ok, true)
    const page = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path: '/watchdog' }, (res) => {
        let b = ''
        res.on('data', (c) => { b += c })
        res.on('end', () => resolve({ status: res.statusCode, body: b }))
      }).on('error', reject)
    })
    assert.equal(page.status, 200)
    assert.ok(page.body.includes('看门狗'))
    // 页面内 script 语法校验（防模板串转义回归）
    const m = renderWatchdogPage().match(/<script>([\s\S]*?)<\/script>/)
    assert.ok(m, '页内含 script')
    new Function(m[1]) // 页面脚本语法校验（防模板串转义回归）
  } finally {
    ui.stop()
  }
})

test('watchdog: renderWatchdogPage 语法自检（纯产出不依赖服务）', () => {
  const html = renderWatchdogPage()
  assert.ok(html.includes('window.__ModuleLoader__') === false, 'watchdog 页不加载客户端 bundle')
  const m = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(m)
  new Function(m[1]) // 页面脚本可解析（防模板回归）
})

// ─────────────────── 审计修复回归 ───────────────────

/** 带调用计数 + 可换输出的 llm stub。 */
function countingLlm() {
  const state = { calls: 0, output: { met: true, score: 0.9, summary: 'ok', issues: [], remediation: '' } }
  return {
    state,
    stub() {
      return {
        stream: async function* () {
          state.calls += 1
          const output = typeof state.output === 'string' ? state.output : JSON.stringify(state.output)
          yield { type: 'text-delta', text: output }
          yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 } }
          yield { type: 'finish', reason: 'completed' }
        }
      }
    }
  }
}

test('watchdog #126: 默认 tickMs 30000 + startTick NaN 禁用（不挂 NaN 定时器）', () => {
  // 不传 tickMs 的干净构造（makeWatchdog 默认 tickMs:0——测试豁免，此处模拟生产路径）
  const dir = mkTmpDir('cortex-wd19-')
  const ctx = makeCtx()
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const w = new WatchdogService(ctx, {}, svc)
  assert.equal(w.cfg.tickMs, 30000, '缺省构造保持 30000（原实现 undefined 覆盖 → NaN）')
  // startTick 对非有限值一律禁用（返回 no-op disposer，不设 timer）
  assert.equal(typeof w.startTick(Number.NaN), 'function', '显式 NaN 禁用路径')
  assert.equal(w._timer, null, 'NaN 不挂定时器')
  w.stop() // 幂等无害
  // 配置层 NaN（上游合并失误的兜底）：startTick() 无参也应禁用
  const dir2 = mkTmpDir('cortex-wd19b-')
  const ctx2 = makeCtx()
  const svc2 = { store: new JsonlStore(dir2), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx: ctx2 }
  const w2 = new WatchdogService(ctx2, { tickMs: Number.NaN }, svc2)
  assert.equal(typeof w2.startTick(), 'function', 'NaN 配置 startTick() 禁用')
  assert.equal(w2._timer, null, '禁用后不挂 timer')
})

test('watchdog DSH 0.4: startTick 优先使用 std:timer 服务并可取消', () => {
  const dir = mkTmpDir('cortex-wd-std-timer-')
  const ctx = makeCtx()
  let scheduledMs = null
  let cleared = 0
  const stdTimer = {
    timeout(_fn, ms) { scheduledMs = ms; return () => { cleared += 1 } }
  }
  const legacyTimer = {
    timeout() { throw new Error('不应读取已迁移的旧 timer 服务键') }
  }
  ctx._set('std:timer', stdTimer)
  ctx._set('timer', legacyTimer)
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const w = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const dispose = w.startTick(4321)
  assert.equal(scheduledMs, 4321, '0.4 宿主 timer.timeout 被调用且间隔正确')
  assert.equal(typeof w._timer, 'function', '保存宿主返回的 disposer')
  dispose()
  assert.equal(cleared, 1, 'stop 时通过 cancelTimer 调用 disposer，不泄漏定时器')
  assert.equal(w._timer, null)
})

test('watchdog #126: goal mode every——防停摆复注全流程', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd9-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['推进'], mode: 'every', intervalSeconds: 300, maxRounds: 3 } })
  const t0 = Date.now()
  await watchdog.tickOnce(t0)
  assert.equal(agent.followups.length, 1, '首次注入任务')
  // 对话无产出（events 未推进）→ 周期到 → 防停摆复注（不评估）
  await watchdog.tickOnce(t0 + 301000)
  assert.equal(agent.followups.length, 2, '周期到复注任务文本')
  const runs = watchdog.listRuns(50).filter((r) => r.type === 'inject')
  assert.equal(runs.length, 2)
  assert.ok(watchdog.getRule(rule.id).progress?.lastTriggeredAt)
})

test('watchdog #126: 会话下线+宽限——持久化只读视图驱动评估（不再空转失败）', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const llm = countingLlm()
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('llm', llm.stub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd10-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0, evalGraceMs: 5 * 60 * 1000 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['离线评估'] } })
  await watchdog.tickOnce(Date.now())
  assert.equal(agent.followups.length, 1, '首注成功')
  const watermark = watchdog.getRule(rule.id).progress.watermarkSeq
  // agent 下线（live 句柄消失）+ 持久化只读视图包含新事件（宽限已过）→ 评估执行
  ctx._set('agents', { get: () => undefined })
  // rc.5 形态：无 inspect；stat().eventCount 判完成 + open(id,'read').read() 取转录 + close 释放
  let closed = 0
  const storedEvents = Array.from({ length: watermark + 3 }, () => ({ type: 'assistant/message', data: {} }))
  ctx._set('sessionPersistence', {
    stat: async () => ({ eventCount: watermark + 3 }),
    open: async (id, access) => {
      assert.equal(id, 's-1'); assert.equal(access, 'read')
      return { read: async () => ({ events: storedEvents }), close: async () => { closed += 1 } }
    }
  })
  await watchdog.tickOnce(Date.now() + 6 * 60 * 1000)
  assert.equal(closed, 1, '离线读取的句柄在 finally 释放')
  assert.equal(llm.state.calls, 1, '离线宽限后完成一次评估（只读视图）')
  assert.equal(watchdog.getRule(rule.id).state, 'done')
})

test('watchdog #126: 连续 2 次评估失败→本轮跳过（不再每 tick 重试）', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const llm = countingLlm()
  llm.state.output = 'NOT_JSON_AT_ALL' // 非 JSON → 评估失败
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('llm', llm.stub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd11-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['失败重试'] } })
  await watchdog.tickOnce(Date.now())
  // 评价失败 ×2（每次 tick 重试——失败不计 lastEvalAt，仍等待中）
  // 注：runChatCompletion 每次评估自身含 1 次 JSON 重试 → stream 消费 ×2/次
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 1000)
  await watchdog.tickOnce(Date.now() + 2000)
  const attempts = llm.state.calls
  assert.ok(attempts >= 2, `两轮评估已发起（stream 消费 ${attempts}，含 JSON 重试）`)
  // A7：第 2 次失败当场终态化（此前"计数只增不减+守卫跳过"→规则永久 active+"等待"停摆）
  const r2 = watchdog.getRule(rule.id)
  assert.equal(r2.state, 'failed', '连续 2 次评估失败 → 规则终态化 failed')
  assert.match(String(r2.failureReason ?? ''), /eval/, 'failureReason 含 eval')
  // 第 3 次：规则已 failed → tick 跳过（不再发起 LLM 调用）
  await watchdog.tickOnce(Date.now() + 3000)
  assert.equal(llm.state.calls, attempts, 'failed 规则不再重试评估（调用数不再增长）')
  assert.throws(() => watchdog.pause(rule.id), /failed/, 'failed 规则暂停被拒')
})

test('watchdog #126: notify=false 达成时不注入摘要', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  ctx._set('llm', llmJsonStub({ met: true, score: 0.95, summary: 'ok', issues: [], remediation: '' }))
  const dir = mkTmpDir('cortex-wd12-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['不通知'], notify: false } })
  await watchdog.tickOnce(Date.now())
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 1000)
  assert.equal(watchdog.getRule(rule.id).state, 'done')
  assert.equal(agent.followups.length, 1, '达成摘要未注入（仅首注）')
  // 对照：notify 缺省（开）→ 达成注入摘要
  const events2 = [{ type: 'user/message', data: {} }]
  const agent2 = agentStub('s-1', events2)
  const ctx2 = makeCtx()
  ctx2._set('workspaceRegistry', registryStub())
  ctx2._set('agents', { get: () => agent2 })
  ctx2._set('llm', llmJsonStub({ met: true, score: 0.95, summary: 'ok', issues: [], remediation: '' }))
  const dir2 = mkTmpDir('cortex-wd13-')
  const svc2 = { store: new JsonlStore(dir2), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx: ctx2 }
  const w2 = new WatchdogService(ctx2, { tickMs: 0 }, svc2)
  w2.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['通知'] } })
  await w2.tickOnce(Date.now())
  events2.push({ type: 'assistant/message', data: {} })
  await w2.tickOnce(Date.now() + 1000)
  assert.equal(agent2.followups.length, 2, '缺省 notify 达成后注入摘要')
})

test('watchdog #126: runNow 对 done 报错 + count 满→done', async () => {
  const agent = agentStub()
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd14-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const once = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { afterSeconds: 1, text: 'x' } })
  await watchdog.runNow(once.id)
  assert.equal(watchdog.getRule(once.id).state, 'done', '一次注入后 done')
  await assert.rejects(async () => watchdog.runNow(once.id), /已done/, 'done 后手动触发报错')
  // count=1 的 every 规则 → 一次后 done
  const counted = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, count: 1, text: 'y' } })
  await watchdog.tickOnce(Date.now() + 301000)
  assert.equal(watchdog.getRule(counted.id).state, 'done', 'count 满即 done')
})

test('watchdog #126: ctx.goals 联动——create+disarm/complete/block（尽力而为）', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const calls = []
  // rc.5 形态：create 返回 GoalView（id/revision）；complete(agent, ref) / block(agent, ref, reason) 需要 GoalRef；
  // get(agent) 返回当前目标（看门狗据此取 ref 并确认目标未被用户改写）
  let goalView = null
  const goals = {
    create: (a, spec) => {
      calls.push(['create', a.id, spec.objective, spec.maxGoalRounds])
      goalView = { id: 'goal-1', revision: 1, objective: spec.objective }
      return goalView
    },
    disarm: (a) => calls.push(['disarm', a.id]),
    get: (a) => goalView,
    complete: (a, ref) => { calls.push(['complete', a.id, ref.id, ref.revision]); goalView = null; return { ...ref, phase: 'complete' } },
    block: (a, ref, reason) => { calls.push(['block', a.id, ref.id, reason.code]); goalView = null; return { ...ref, phase: 'blocked' } }
  }
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  ctx._set('goals', goals)
  const dir = mkTmpDir('cortex-wd15-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  ctx._set('llm', llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: '' }))
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['修复', '补测试'], maxRounds: 3 } })
  await watchdog.tickOnce(Date.now())
  assert.ok(calls.some((c) => c[0] === 'create' && c[2] === '修复；补测试' && c[3] === 3), '首注 → goals.create(objective/maxRounds)')
  assert.ok(calls.some((c) => c[0] === 'disarm'), 'create 后立即 disarm（防 goal-round-driver 并发）')
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 1000)
  assert.ok(calls.some((c) => c[0] === 'complete' && c[2] === 'goal-1' && c[3] === 1), '达成 → goals.complete(goal, GoalRef)（GoalBar 联动）')
  // exhausted：另建一规则（llm 输出 met:false、maxRounds 1）
  const events3 = [{ type: 'user/message', data: {} }]
  const agent3 = agentStub('s-1', events3)
  ctx._set('agents', { get: () => agent3 })
  ctx._set('llm', llmJsonStub({ met: false, score: 0.2, summary: '差', issues: [], remediation: '继续' }))
  const r3 = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['失败'], maxRounds: 1 } })
  await watchdog.tickOnce(Date.now() + 5000)
  events3.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 6000)
  assert.equal(watchdog.getRule(r3.id).state, 'exhausted')
  assert.ok(calls.some((c) => c[0] === 'block' && c[2] === 'goal-1' && c[3] === 'watchdog-exhausted'), '轮满 → goals.block(goal, GoalRef, reason)')
})

test('watchdog #126: CLI handler 级——session 直指目标/--no-notify/list/status 概要', async () => {
  const { createWatchdogHandlers, watchdogStatusLine } = await import('../lib/watchdog-cli.js')
  const agent = agentStub()
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd16-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const handlers = createWatchdogHandlers(watchdog, ctx, null)
  // session 直指目标（D1：原实现被 validateRule 拒绝）
  const addTask = await handlers.watchdog('add task session:s-1 精确任务 --after 1')
  const ruleId = /已创建看门狗任务 ([\w-]+)/.exec(addTask.text)?.[1]
  assert.ok(ruleId, 'add task 成功并返回 id')
  assert.equal(watchdog.getRule(ruleId).target.sessionId, 's-1')
  // goal --no-notify → notify=false
  const addGoal = await handlers.watchdog('add goal ws:ws-1 修复崩溃 --rounds 3 --no-notify --every')
  const goalId = /已创建目标循环 ([\w-]+)/.exec(addGoal.text)?.[1]
  assert.ok(goalId)
  assert.equal(watchdog.getRule(goalId).goal.notify, false)
  assert.equal(watchdog.getRule(goalId).goal.mode, 'every', '无值 --every 也必须创建防停摆周期模式')
  // list 输出含规则
  const list = await handlers.watchdog('list')
  assert.ok(list.text.includes(ruleId) && list.text.includes('激活'))
  // status 概要行
  assert.ok(watchdogStatusLine(watchdog).includes('2 条规则'))
  assert.ok(watchdogStatusLine(null) === '', 'watchdog 未启用 → 空串')
})

test('watchdog #129: 工作区间全局化——单键覆盖、任意参数同值、clear', () => {
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  const dir = mkTmpDir('cortex-wd21-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  // 老签名（带工作区参数）设置——全局单键覆盖
  watchdog.setWindow('ws-1', null, '09:00', '18:00', ['1', '2', '3', '4', '5'])
  watchdog.setWindow('ws-2', null, '10:00', '20:00', null)
  const wins = watchdog.listWindows()
  assert.equal(wins.length, 1, '全局单键（不再按工作区隔离）')
  assert.equal(wins[0].id, 'win-global')
  const cur = watchdog.windowFor('ws-1', null)
  assert.equal(cur.start, '10:00')
  assert.equal(watchdog.windowFor(null, 'C:/wk/one').start, '10:00', '任意参数返回同一全局行')
  assert.equal(watchdog.windowFor().end, '20:00')
  watchdog.clearWindow()
  assert.equal(watchdog.windowFor(), null, '清除后=全天')
  assert.throws(() => watchdog.setWindow(null, null, '25:00', '18:00'), /HH:MM/)
})

test('watchdog #126: windowFor 实体兜底——id 配规则/path 配窗口互查命中', () => {
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  const dir = mkTmpDir('cortex-wd17-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  // 窗口以 path 配置
  watchdog.setWindow(null, 'C:/wk/one', '09:00', '18:00', null)
  // 规则以 workspaceId 查询（经 registry 实体换 path 键命中）
  const cur = watchdog.windowFor('ws-1', null)
  assert.ok(cur && cur.start === '09:00' && cur.end === '18:00', 'id 查 path 键行命中（实体兜底）')
  // 反向：窗口以 id 配置、path 查
  watchdog.setWindow('ws-1', null, '10:00', '20:00', null)
  const cur2 = watchdog.windowFor(null, 'C:/wk/one')
  assert.ok(cur2 && cur2.start === '10:00', 'path 查 id 键行命中')
})

test('watchdog #126: UI——window-clear/ws-add action 与目标精确指向', async () => {
  const dir = mkTmpDir('cortex-wd18-')
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('sessions', { list: () => [{ id: 's-1', meta: { title: '会话一' } }] })
  ctx._set('llm', llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: '' }))
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const ui = createUiServer(svc, { port: 0, watchdog })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const port = ui.status()?.port
  const postJson = (p, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }) } catch (e) { reject(e) } })
    })
    req.on('error', reject)
    req.end(data)
  })
  try {
    // 目标精确指向（workspace+session 双给）
    const add = await postJson('/api/watchdog', { action: 'add-task', target: { workspaceId: 'ws-1', sessionId: 's-9' }, everySeconds: 300, text: '精确对话' })
    assert.equal(add.json.ok, true)
    const rule = watchdog.listRules().find((r) => r.schedule?.everySeconds === 300)
    assert.equal(rule.target.sessionId, 's-9', 'API 层会话精确指向')
    // window-clear
    await postJson('/api/watchdog', { action: 'window-set', workspaceId: 'ws-1', start: '09:00', end: '18:00', days: null })
    const cls = await postJson('/api/watchdog', { action: 'window-clear', workspaceId: 'ws-1' })
    assert.equal(cls.json.ok, true)
    assert.equal(watchdog.windowFor('ws-1', null), null)
    // ws-add（新增工作区，registry.create 已有目录复用）
    const wsAdd = await postJson('/api/watchdog', { action: 'ws-add', path: 'C:/wk/new', title: '新工作区' })
    assert.equal(wsAdd.json.ok, true)
    assert.ok(wsAdd.json.result.id, '返回新工作区 id')
  } finally {
    ui.stop()
  }
})

test('watchdog #128: 任务列表——顺序注入→完成自动下一条→全部完成 done（无 LLM 评估）', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  let llmCalls = 0
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  ctx._set('agents', { get: () => agent })
  ctx._set('llm', llmJsonStub({ met: true, score: 0.9, summary: 'ok', issues: [], remediation: '' }))
  // llm 计数（任务列表不应触发任何评估调用）
  const orig = llmJsonStub
  ctx._set('llm', { stream: async function* () { llmCalls += 1; yield { type: 'text-delta', text: '{}' }; yield { type: 'finish', reason: 'completed' } } })
  const dir = mkTmpDir('cortex-wd20-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const rule = watchdog.addTaskList({ target: { workspaceId: 'ws-1' }, name: '序列', tasks: ['任务一', '任务二', '任务三'] })
  // tick #1：注入任务一
  await watchdog.tickOnce(Date.now())
  assert.equal(agent.followups.length, 1, '注入任务一')
  assert.ok(String(agent.followups[0].content[0].text).includes('【看门狗】任务一'), '任务一文本')
  // 等待上一条完成时手动触发 → 不注入、不假报成功（injected:false + reason:waiting）
  const waiting = await watchdog.runNow(rule.id)
  assert.equal(waiting.injected, false, '等待中手动触发不注入')
  assert.equal(waiting.reason, 'waiting')
  assert.equal(agent.followups.length, 1, '未重复注入')
  // 对话推进 → tick #2：任务一完成、自动注入任务二（同 tick 链式）
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 1000)
  assert.equal(agent.followups.length, 2, '任务一完成后自动注入任务二')
  assert.ok(String(agent.followups[1].content[0].text).includes('任务二'))
  assert.equal(watchdog.getRule(rule.id).progress.doneCount, 1)
  assert.equal(watchdog.getRule(rule.id).progress.currentIndex, 1)
  // 推进 → tick #3：任务二完成 → 注入任务三
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 2000)
  assert.equal(agent.followups.length, 3, '任务二完成后自动注入任务三')
  // 推进 → tick #4：任务三完成 → done（全部完成，无下一条注入）
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 3000)
  assert.equal(watchdog.getRule(rule.id).state, 'done', '全部完成 → done')
  assert.equal(agent.followups.length, 3, '完成后不再注入')
  assert.equal(llmCalls, 0, '任务列表无 LLM 评估（0 次 stream 消费）')
  const complete = watchdog.listRuns(50).filter((r) => r.type === 'complete')
  assert.equal(complete.length, 1, 'complete 审计行')
  // 校验：空任务列表拒绝
  assert.throws(() => watchdog.addTaskList({ target: { workspaceId: 'ws-1' }, tasks: [] }), /至少一条/)
})

test('watchdog #126: deriveNextFireAt after/goal 分支', () => {
  // after：显式 startAt 基准 + 延迟
  const after = baseRule({ schedule: { afterSeconds: 60, startAt: at(2026, 8, 24, 10).toISOString() } })
  assert.equal(deriveNextFireAt(after, at(2026, 8, 24, 9).getTime()), at(2026, 8, 24, 10, 1).getTime())
  assert.equal(deriveNextFireAt(after, at(2026, 8, 24, 11).getTime()), null, 'after 已到期/已触发 → null')
  // at + startAt：取 max（与 computeDue 口径一致）
  const atPlus = baseRule({ schedule: { at: at(2026, 8, 24, 9).toISOString(), startAt: at(2026, 8, 24, 11).toISOString() } })
  assert.equal(deriveNextFireAt(atPlus, at(2026, 8, 24, 8).getTime()), at(2026, 8, 24, 11).getTime(), 'startAt 晚于 at → 以 startAt 为准')
  // goal-loop 未启动 → null（尽快）
  const goal = baseRule({ kind: 'goal-loop', schedule: null, goal: { objectives: ['x'], mode: 'one-shot' } })
  assert.equal(deriveNextFireAt(goal, at(2026, 8, 24, 10).getTime()), null)
})

test('watchdog #126: 客户端 bundle 自包含形制（id=dsh-cortex/无相对 import/slot 注册链）', () => {
  // 回归防线：实机根因——bundle 含包外相对 import（浏览器端解析为 /plugins/lib/client.js 404）
  // vs 注册 id 与 loader entry 名不一致。两者任一回归都会在重启后重现 "loaded without registering"。
  const bundlePath = fileURLToPath(new URL('../app-pkg/client.js', import.meta.url))
  const code = fs.readFileSync(bundlePath, 'utf8')
  assert.ok(!/(?:from\s*|import\s*\()['"]\.\.?\//.test(code), 'bundle 自包含：无相对/包外 import')
  // 模拟加载器：load 捕获 → factory 注入 fake react → apply(slots mock)
  let captured = null
  new Function('window', code)({ __ModuleLoader__: { load: (reg) => { captured = reg } } })
  assert.ok(captured, '__ModuleLoader__.load 被调用')
  assert.equal(captured.id, 'dsh-cortex', '注册 id = loader entry 名（bundle 层 patch name: dsh-cortex，与主包名对齐）')
  const exps = captured.factory((spec) => {
    if (spec === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props }) } // 真实语义：第三参=key，children 在 props.children
    if (spec === 'react') return { useState: (v) => [v, () => {}] } // hover state
    throw new Error(`unexpected require: ${spec}`)
  })
  assert.deepEqual(exps.inject, ['slots', 'locale'], '依赖 slots + locale（会话「任务」tab 的 i18n 标签）')
  // 槽注册（侧边栏 foot 动作 + 设置页 + 会话「任务」tab + 官方 Session 悬停卡片 + 官方会话面板分区）
  const optsList = []
  const comps = {}
  const dicts = []
  exps.apply({
    slots: {
      inject: (name, lambda) => { lambda() },
      register: (opts, c) => { optsList.push(opts); comps[opts.id] = c; return opts }
    },
    effect: (fn) => { fn() },
    // locale.bind 返回"查词典"函数（DSH 语义：未命中返回键名）——本桩返回键名，
    // 用于校验 bundle 在**词典未覆盖**时回退中文而非把键名显示给用户
    locale: { register: (id, d) => { dicts.push({ id: id, d: d }) }, bind: () => (k) => k }
  })
  assert.equal(optsList.length, 5, '注册五个槽（sidebar.footer.action + settings.section + conversation.view + sidebar.session.row.hover + conversation.session.panel.section）')
  // 词典注册：单一来源 L10N → zh/en 两套完整词典（key 集合一致，防止"注册的键"与"用到的键"漂移）
  const dict = dicts.find((x) => x.id === 'cortex')
  assert.ok(dict, 'locale 词典已注册（id=cortex）')
  const zhKeys = Object.keys(dict.d.zh || {})
  const enKeys = Object.keys(dict.d.en || {})
  assert.ok(zhKeys.length >= 100, `面板词典应覆盖全部界面文案（当前 ${zhKeys.length} 键）`)
  assert.deepEqual(enKeys, zhKeys, 'zh/en 词典键集合必须一致（否则英文界面漏词条→回退中文）')
  assert.ok(zhKeys.includes('tasks.title') && zhKeys.includes('status.running') && zhKeys.includes('btn.approve'), '关键键齐备（tab 名/状态/操作）')
  // 会话「任务」tab：id/order/label/inject 契约（order 20 置于「轨迹」10 右侧）
  const taskOpt = optsList.find((o) => o.id === 'cortex-tasks')
  assert.ok(taskOpt, 'conversation.view 槽已注册（任务 tab）')
  assert.equal(taskOpt.name, 'conversation.view', '槽名 conversation.view')
  assert.equal(taskOpt.order, 20, 'order 20 位于「轨迹」(10) 右侧')
  assert.equal(typeof taskOpt.label, 'function', 'label 走 i18n 函数')
  assert.equal(taskOpt.label(), '任务', 'label 查词典；未命中时回退中文基准值（不把键名显示给用户）')
  assert.equal(typeof taskOpt.inject, 'function', 'inject 注入 sessionId/baseUrl')
  const inj = taskOpt.inject('s1')
  assert.equal(inj.sessionId, 's1', 'inject 透传会话 id')
  assert.ok(String(inj.baseUrl).startsWith('http://127.0.0.1:'), 'inject 注入控制台 baseUrl')
  assert.ok(comps['cortex-tasks'], '任务面板组件已注册')
  // 官方 Session 行悬停卡片：右侧子任务概要（复用官方槽位，不新增浮层）
  const hoverOpt = optsList.find((o) => o.id === 'cortex-subtasks')
  assert.ok(hoverOpt, 'sidebar.session.row.hover 槽已注册（cortex-subtasks）')
  assert.equal(hoverOpt.name, 'sidebar.session.row.hover', '复用官方 Session 悬停卡片槽')
  assert.equal(hoverOpt.order, 30, '排在官方 schedule(10)/forge(20) 之后')
  assert.ok(comps['cortex-subtasks'], '悬停卡片概要组件已注册')
  assert.equal(typeof hoverOpt.inject, 'function', '悬停概要注入 baseUrl')
  assert.ok(String(hoverOpt.inject().baseUrl).startsWith('http://127.0.0.1:'), '悬停概要 baseUrl 指向本地控制台')
  // 官方右侧会话面板分区：子任务内容（conversation.session.panel.section）
  const panelOpt = optsList.find((o) => o.id === 'cortex-subtasks-panel')
  assert.ok(panelOpt, 'conversation.session.panel.section 槽已注册（cortex-subtasks-panel）')
  assert.equal(panelOpt.name, 'conversation.session.panel.section', '复用官方右侧会话面板分区槽位')
  assert.equal(panelOpt.order, 150, '位于环境/变更请求之后、子智能体之前')
  assert.equal(panelOpt.label(), '子任务', '分区标题走词典回退中文')
  assert.ok(comps['cortex-subtasks-panel'], '会话面板子任务组件已注册')
  assert.equal(panelOpt.inject('s9').sessionId, 's9', '面板分区注入当前会话 id')
  assert.ok(String(panelOpt.inject('s9').baseUrl).startsWith('http://127.0.0.1:'), '面板分区 baseUrl 指向本地控制台')
  const opt = optsList.find((o) => o.id === 'cortex-watchdog')
  const comp = comps['cortex-watchdog']
  assert.equal(opt.id, 'cortex-watchdog')
  assert.ok(comp, '侧边栏组件已注册')
  // 组件渲染（wide）：按钮 + onClick；**children 必须走 props.children**（实机：
  // 原实现把文字当 jsx 第三参 key → 渲染为空按钮，用户只见无文字空块）
  const v = comp({ wide: true })
  assert.equal(v.type, 'button')
  assert.equal(typeof v.props.onClick, 'function')
  assert.ok(Array.isArray(v.props.children) && v.props.children.length === 2, 'button children 数组（盾形图标+标签）')
  const icon = v.props.children[0]
  assert.equal(icon.type, 'svg', '图标为 SVG 线稿（非 emoji）')
  assert.equal(icon.props.stroke, 'currentColor', '图标颜色随主题')
  assert.equal(icon.props.children[0].type, 'path', '盾形路径')
  const label = v.props.children[1]
  assert.equal(label.type, 'span')
  assert.equal(label.props.children, '看门狗', 'wide 标签文字存在')
  assert.equal(v.props.style.height, 42, '官方 footer 按钮 42px 行高')
  const rail = comp({ wide: false })
  assert.equal(rail.props.children[1], null, 'rail 仅图标')
  assert.equal(rail.props.style.borderRadius, '50%', 'rail 圆形按钮')
  // 设置弹窗 section：id/name/label 契约 + 内容列组件（点击开控制台按钮）
  const secOpt = optsList.find((o) => o.id === 'cortex')
  assert.equal(secOpt.name, 'settings.section', 'settings.section 槽（设置弹窗左侧 nav）')
  assert.equal(secOpt.locale, 'cortex', 'nav 标签走 i18n（与面板同一词典，跟随 DSH 语言设置）')
  assert.equal(typeof secOpt.label, 'function', 'label 为惰性函数（语言切换后重新取值）')
  assert.equal(secOpt.label(), 'Cortex 控制台', 'nav 标签（词典未覆盖时回退中文基准值）')
  const sec = comps['cortex']({ close: () => {} })
  assert.equal(sec.type, 'div', 'section 内容列挂载')
  const buttons = sec.props.children[2].props.children
  assert.equal(buttons.length, 2, '控制台 + 看门狗两个入口按钮')
  assert.equal(typeof buttons[0].props.onClick, 'function', '按钮可点击')
})

test('watchdog: remedy 回注失败 stall——不推进 lastInjectedAt、guard 防空转复评（F11）', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  const llm = countingLlm()
  llm.state.output = { met: false, score: 0.4, summary: '未达标', issues: ['a'], remediation: '继续推进目标' }
  ctx._set('llm', llm.stub())
  ctx._set('agents', { get: () => agent })
  const dir = mkTmpDir('cortex-wd-stall-')
  const svc = { store: new JsonlStore(dir), models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0, metThreshold: 0.7 }, svc)
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['目标甲'], maxRounds: 5 } })
  // _inject：第 1 次（首注）成功；第 2 次（remedy 回注）失败——会话离线场景
  let injectCalls = 0
  watchdog._inject = async () => {
    injectCalls += 1
    // watermarkSeq 必须为有限数（isConversationDone 要求）——以注入时刻 events 长度为水位
    return injectCalls === 1
      ? { ok: true, watermarkSeq: events.length }
      : { ok: false, reason: 'session-offline' }
  }
  await watchdog.tickOnce(Date.now())
  const p1 = watchdog.getRule(rule.id).progress
  assert.ok(p1.lastInjectedAt, '首注成功')
  assert.equal(injectCalls, 1)
  // 对话推进 → 评估 → 未达成 → remedy 回注失败
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 2000)
  const p2 = watchdog.getRule(rule.id).progress
  assert.equal(p2.remedyStall, true, '回注失败 → stall 标记')
  assert.equal(p2.lastRemedyError, 'session-offline', '失败原因留痕')
  assert.equal(p2.lastInjectedAt, p1.lastInjectedAt, 'lastInjectedAt 不推进（保持 < lastEvalAt）')
  assert.equal(p2.rounds, 1, '轮次照常递增（评估确实发生）')
  // 下一 tick：无新注入（lastInjectedAt < lastEvalAt）→ 评估守卫放行条件不满足，不再发起评估 LLM
  const streamsBefore = llm.state.calls
  events.push({ type: 'assistant/message', data: {} })
  await watchdog.tickOnce(Date.now() + 4000)
  const streamsAfter = llm.state.calls
  assert.ok(streamsAfter === streamsBefore, '空转修复：注入失败后不再每 tick 复评（' + streamsBefore + '→' + streamsAfter + '）')
})

test('watchdog rc.5: runStats——今日触发基于完整流水（不受页面 20 条上限影响）+ 类型分布 + ruleName 快照', () => {
  const dir = mkTmpDir('cortex-wd-stats-')
  const store = new JsonlStore(dir)
  const ctx = makeCtx()
  const svc = { store, models: [], activeModel: () => null, strongestOf: () => ({ model: { id: 's0', tier: 'L3' } }), recordSCall: () => {}, ctx }
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const now = new Date(2026, 11, 15, 10, 0, 0)
  const today = new Date(2026, 11, 15, 9, 0, 0).toISOString()
  const yesterday = new Date(2026, 11, 14, 23, 59, 0).toISOString()
  // 25 条今日 inject + 3 条今日其它类型 + 2 条昨日 inject：旧页面按"最近 20 条"推算只能得到 ≤20
  for (let i = 0; i < 25; i++) store.append('watchdog_runs', { ruleId: 'r1', ruleName: '规则一', type: 'inject', at: today })
  for (const type of ['eval', 'complete', 'skip']) store.append('watchdog_runs', { ruleId: 'r1', ruleName: '规则一', type, at: today })
  for (let i = 0; i < 2; i++) store.append('watchdog_runs', { ruleId: 'r1', type: 'inject', at: yesterday })
  const stats = watchdog.runStats(now)
  assert.equal(stats.total, 30, '保留流水总数')
  assert.equal(stats.todayTriggers, 25, '今日触发=25（本地日历日口径，昨日与 eval/complete/skip 不计）')
  assert.equal(stats.byType.inject, 27)
  assert.equal(stats.byType.eval, 1)
  // 新流水带 ruleName 快照（规则删除/改名后仍可读）
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, name: '带名规则', schedule: { afterSeconds: 60, text: 'x' } })
  const row = watchdog.listRuns(1)[0]
  assert.equal(row.type, 'created')
  assert.equal(row.ruleId, rule.id)
  assert.equal(row.ruleName, '带名规则')
})

test('watchdog rc.5: UI targets 读取 Session.header/标题投影与快照 header；rules 异步解析路径目标', async () => {
  const dir = mkTmpDir('cortex-wd-rc5-')
  const ctx = makeCtx()
  ctx._set('workspaceRegistry', registryStub())
  // rc.5 live Session：header.cwd + snapshotEvents/session-title；无 .meta、无 .events
  const liveSession = {
    id: 's-1',
    header: { id: 's-1', cwd: 'C:/wk/one' },
    get seq() { return 1 },
    snapshotEvents: () => [{ type: 'session/title', data: { title: '会话一' } }]
  }
  ctx._set('sessions', { list: () => [liveSession] })
  ctx._set('sessionPersistence', {
    // rc.5 list() 返回 SessionPersistenceSnapshot{header}（旧宿主直接是 SessionHeader）
    list: async () => [
      { header: { id: 's-1', cwd: 'C:/wk/one' } }, // 与 live 重复 → 去重
      { header: { id: 's-old', cwd: 'C:/wk/one' } } // 离线会话 → 应出现在下拉中
    ]
  })
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  watchdog.addTask({ target: { workspacePath: 'C:/wk/one' }, name: '路径规则', schedule: { everySeconds: 300, text: 'p' } })
  const ui = createUiServer(svc, { port: 0, watchdog })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const port = ui.status()?.port
  const getJson = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }) } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  try {
    const targets = await getJson('/api/watchdog/targets')
    assert.equal(targets.json.ok, true)
    const live = targets.json.sessions.find((s) => s.id === 's-1')
    assert.equal(live.title, '会话一', 'live 会话标题经 session/title 事件折叠（Session.header 不带标题）')
    assert.equal(live.cwd, 'C:/wk/one', 'cwd 从 Session.header 读取（rc.5 无 meta）')
    assert.ok(targets.json.sessions.some((s) => s.id === 's-old'), '持久化快照 header 被解析（旧实现 h.id 恒 undefined）')
    assert.equal(targets.json.workspaces[0].sessionCount, 2, '按 header.cwd 归属工作区（含离线会话）')
    const rules = await getJson('/api/watchdog/rules')
    assert.equal(rules.json.ok, true)
    assert.equal(rules.json.rules[0].targetLabel, '工作区一/最新对话', '路径目标经 await resolveByPath 解析（旧实现读到 Promise → 标签退化）')
  } finally {
    ui.stop()
  }
})

test('watchdog DSH 0.4: 工作区目录来自 environments.mainDirectory，成员按 sessionIds 归属（同目录不串工作区）', async () => {
  const dir = mkTmpDir('cortex-wd-04-targets-')
  const ctx = makeCtx()
  const ws = { id: 'ws-4', title: '环境工作区', defaultEnvironmentId: 'env-4', sessionIds: ['s-1', 's-old'] }
  const registry = {
    get: (id) => (String(id) === 'ws-4' ? ws : undefined),
    list: () => [ws],
    resolveByPath: async (p) => (p === 'C:/wk/one' ? ws : undefined),
    environments: { mainDirectory: (id) => (id === 'env-4' ? 'C:/wk/one' : '') }
  }
  ctx._set('workspaceRegistry', registry)
  // 三个会话目录相同：仅 s-1 / s-old 在 ws.sessionIds 内；s-other 不在账本内，0.4 不得按 cwd 误归入
  const liveSession = { id: 's-1', header: { id: 's-1', cwd: 'C:/wk/one' }, snapshotEvents: () => [{ type: 'session/title', data: { title: '会话一' } }] }
  const otherSession = { id: 's-other', header: { id: 's-other', cwd: 'C:/wk/one' }, snapshotEvents: () => [] }
  ctx._set('sessions', { list: () => [liveSession, otherSession] })
  ctx._set('sessionPersistence', {
    list: async () => [
      { header: { id: 's-1', cwd: 'C:/wk/one' } },
      { header: { id: 's-old', cwd: 'C:/wk/one' } }
    ]
  })
  const svc = new CortexService(ctx, { stateDir: dir, modelsFile: null })
  const watchdog = new WatchdogService(ctx, { tickMs: 0 }, svc)
  const ui = createUiServer(svc, { port: 0, watchdog })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const port = ui.status()?.port
  const getJson = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(b) }); } catch (e) { reject(e) } })
    }).on('error', reject)
  })
  try {
    const targets = await getJson('/api/watchdog/targets')
    assert.equal(targets.json.ok, true)
    const row = targets.json.workspaces.find((w) => w.id === 'ws-4')
    assert.equal(row.path, 'C:/wk/one', '不再依赖已移除的 Workspace.path')
    assert.equal(row.sessionCount, 2, '0.4 按 sessionIds 归属，不把同目录的非成员会话算入')
    assert.deepEqual([...row.sessions].sort(), ['s-1', 's-old'])
  } finally {
    ui.stop()
  }
  // CLI 工作区列表/会话列表同样显示真实主目录（此前 w.path 在 0.4 恒 undefined）
  const { createWatchdogHandlers } = await import('../lib/watchdog-cli.js')
  const handlers = createWatchdogHandlers(watchdog, ctx, null)
  const listed = await handlers.watchdog('ws list')
  assert.equal(listed.kind, 'success')
  assert.ok(listed.text.includes('C:/wk/one') && !listed.text.includes('undefined'), 'CLI ws list 输出主目录')
  const sessionsOut = await handlers.watchdog('ws sessions ws-4')
  assert.equal(sessionsOut.kind, 'success')
  assert.ok(sessionsOut.text.includes('C:/wk/one') && sessionsOut.text.includes('s-old'), 'CLI ws sessions 输出主目录与会话')
})

test('watchdog: agents.resume 句柄在 stop 时释放——空闲立即释放，运行中等 whenIdle 不打断', async () => {
  const { watchdog, ctx } = makeWatchdog()
  const idleAgent = agentStub('s-idle', [])
  const runningAgent = agentStub('s-run', [])
  runningAgent.status = 'running'
  let resolveIdle = null
  runningAgent.whenIdle = () => new Promise((resolve) => { resolveIdle = resolve })
  let disposed = 0
  // resume 返回 AgentHandle：get 故意返回 null（冷会话），强制走 resume 分支并登记句柄
  ctx._set('agents', {
    get: () => null,
    async resume({ resumeSessionId }) {
      return { agent: resumeSessionId === 's-idle' ? idleAgent : runningAgent, dispose: async () => { disposed += 1 } }
    }
  })
  const r1 = await watchdog._inject('s-idle', '任务一')
  const r2 = await watchdog._inject('s-run', '任务二')
  assert.equal(r1.ok, true)
  assert.equal(r2.ok, true)
  assert.equal(watchdog._resumedHandles.size, 2, '两个冷会话各登记一个句柄')

  watchdog.stop()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(disposed, 1, '空闲会话的句柄在 stop 时立即释放')
  assert.equal(watchdog._resumedHandles.has('s-idle'), false)
  assert.equal(watchdog._resumedHandles.has('s-run'), true, '运行中的会话不打断，句柄保留到空闲')

  assert.equal(typeof resolveIdle, 'function', '运行中句柄应等待 whenIdle()')
  resolveIdle()
  await new Promise((r) => setTimeout(r, 0))
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(disposed, 2, 'whenIdle 后释放运行中会话句柄')
  assert.equal(watchdog._resumedHandles.has('s-run'), false, '释放后清表（不残留跟踪）')
})

test('watchdog: validateRule 拒绝 NaN/非整数数字选项（防死规则/无上限成本循环）', () => {
  const { watchdog } = makeWatchdog()
  const target = { workspaceId: 'ws-1' }
  const sched = (over) => ({ kind: 'schedule', target, schedule: { at: null, afterSeconds: null, everySeconds: null, count: null, ...over } })
  assert.equal(watchdog.validateRule(sched({ afterSeconds: Number('abc') })).ok, false, 'afterSeconds=NaN 拒绝')
  assert.equal(watchdog.validateRule(sched({ everySeconds: Number('abc') })).ok, false, 'everySeconds=NaN 拒绝')
  assert.equal(watchdog.validateRule(sched({ everySeconds: 300.5 })).ok, false, 'everySeconds 非整数拒绝')
  assert.equal(watchdog.validateRule(sched({ count: Number('abc') })).ok, false, 'count=NaN 拒绝')
  assert.equal(watchdog.validateRule({ kind: 'goal-loop', target, goal: { objectives: ['x'], maxRounds: Number('abc') } }).ok, false, 'maxRounds=NaN 拒绝')
  assert.equal(watchdog.validateRule({ kind: 'goal-loop', target, goal: { objectives: ['x'], intervalSeconds: Number('abc') } }).ok, false, 'intervalSeconds=NaN 拒绝')
  assert.equal(watchdog.validateRule(sched({ everySeconds: 300 })).ok, true, '合法周期规则仍通过')
})

test('watchdog: _updateRule 用 updatedAt 乐观并发——暂停/删除后的旧快照写回被丢弃', () => {
  const { watchdog } = makeWatchdog()
  const mk = () => watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: 'x' } })
  const r1 = mk()
  const stale1 = watchdog.getRule(r1.id)
  watchdog.pause(r1.id)
  assert.equal(watchdog._updateRule({ ...stale1, state: 'done' }), null, '旧快照写入应被丢弃')
  assert.equal(watchdog.getRule(r1.id).state, 'paused', '暂停状态不得被旧流程覆盖')
  const r2 = mk()
  const stale2 = watchdog.getRule(r2.id)
  watchdog.remove(r2.id)
  delete stale2.deleted // 模拟旧流程里没有删除标记的快照
  assert.equal(watchdog._updateRule({ ...stale2, state: 'done' }), null, '已删除规则不得被旧快照复活')
  const cur = watchdog.getRule(r2.id)
  assert.equal(cur.deleted, true)
  assert.notEqual(cur.state, 'done')
})

test('watchdog: _updateRule updatedAt 严格递增——同毫秒/时钟回退也不得复用旧时间戳（CAS 不被旧快照误匹配）', () => {
  const { watchdog, store } = makeWatchdog()
  const rule = watchdog.addTask({ target: { workspaceId: 'ws-1' }, schedule: { everySeconds: 300, text: 'x' } })
  // 构造「当前行 updatedAt 在时钟前方」——等价于同一毫秒内的连续更新（CI 快环境可撞上）
  const future = new Date(Date.now() + 60000).toISOString()
  const row = watchdog.getRule(rule.id)
  store.update('watchdog_rules', { ...row, updatedAt: future })
  const cur = watchdog.getRule(rule.id)
  const out = watchdog._updateRule({ ...cur, state: 'paused' })
  assert.ok(out)
  assert.ok(Date.parse(out.updatedAt) > Date.parse(future), 'updatedAt 必须严格大于旧值')
  // 连续两次更新不得得到相同 updatedAt（同毫秒也不碰撞）
  const out2 = watchdog._updateRule({ ...out, state: 'active' })
  assert.ok(out2)
  assert.notEqual(out.updatedAt, out2.updatedAt)
})

test('watchdog: 评估 LLM await 期间 pause → 不记评估完成/不回注/不写 GoalBar', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  let release
  let startedResolve
  const gate = new Promise((r) => { release = r })
  const started = new Promise((r) => { startedResolve = r })
  const { watchdog, ctx } = makeWatchdog({ llm: { stream: async function* () {
    startedResolve()
    await gate
    yield { type: 'text-delta', text: JSON.stringify({ met: true, score: 0.95, summary: 'ok', issues: [], remediation: '' }) }
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 } }
    yield { type: 'finish', reason: 'completed' }
  } } })
  ctx._set('agents', { get: () => agent })
  const rule = watchdog.addGoal({ target: { workspaceId: 'ws-1' }, goal: { objectives: ['x'], maxRounds: 3 } })
  await watchdog.tickOnce(Date.now() + 1)
  events.push({ type: 'assistant/message', data: {} })
  const p = watchdog.tickOnce(Date.now() + 2)
  await started
  watchdog.pause(rule.id)
  release()
  await p
  assert.equal(agent.followups.length, 1, 'pause 后不注入达成摘要')
  assert.equal(watchdog.getRule(rule.id).state, 'paused', 'pause 状态不被旧快照覆盖')
  assert.equal(watchdog.listRuns(100).filter((r) => ['eval', 'complete', 'remedy'].includes(r.type)).length, 0, '评估/完成/回注流水不应产生')
})

test('watchdog: task-list 注入 await 期间 pause → resume 后不重复注入同一条', async () => {
  const events = [{ type: 'user/message', data: {} }]
  const agent = agentStub('s-1', events)
  const { watchdog, ctx } = makeWatchdog()
  ctx._set('agents', { get: () => agent })
  const rule = watchdog.addTaskList({ target: { workspaceId: 'ws-1' }, name: '序列', tasks: ['任务一', '任务二', '任务三'] })
  await watchdog.tickOnce(Date.now())
  assert.equal(agent.followups.length, 1)
  events.push({ type: 'assistant/message', data: {} })
  let release
  let enteredResolve
  const gate = new Promise((r) => { release = r })
  const entered = new Promise((r) => { enteredResolve = r })
  const original = watchdog._inject.bind(watchdog)
  let calls = 0
  watchdog._inject = async (sessionId, text, opts) => {
    const res = await original(sessionId, text, opts)
    calls += 1
    if (calls === 1) { enteredResolve(); await gate }
    return res
  }
  const p = watchdog.tickOnce(Date.now() + 1000)
  await entered
  watchdog.pause(rule.id)
  release()
  await p
  assert.equal(agent.followups.length, 2, '任务二已注入一次')
  assert.equal(watchdog.getRule(rule.id).state, 'paused')
  watchdog.resume(rule.id)
  await watchdog.tickOnce(Date.now() + 2000)
  assert.equal(agent.followups.length, 2, 'resume 后不得重复注入 task2（进度已合并保存）')
  const afterResume = watchdog.getRule(rule.id)
  assert.equal(afterResume.progress.currentIndex, 1)
  assert.ok(afterResume.progress.lastInjectedAt, '注入水位仍保留')
})
