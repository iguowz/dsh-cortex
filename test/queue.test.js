/**
 * 全局准入队列单测（阶段三"队列式规模化并行"）：上限/公平轮转/暂停/取消/统计/drain。
 * 全部为确定性断言（无真实 IO；run 用可控 Promise）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdmissionQueue } from '../lib/engine/queue.js'

/** 可控任务：返回 {run, resolve, reject, started} —— 便于精确控制"在飞"窗口。 */
function deferred() {
  let resolveFn, rejectFn
  const p = new Promise((res, rej) => { resolveFn = res; rejectFn = rej })
  return { promise: p, resolve: resolveFn, reject: rejectFn }
}
/** 生成一个受控 run：记录启动顺序，需手动 finish。 */
function makeRun(log, tag) {
  const d = deferred()
  return {
    tag,
    run: () => { log.push(tag); return d.promise },
    finish: (v = tag) => d.resolve(v),
    fail: (e) => d.reject(e)
  }
}

test('queue: 全局上限——同时在飞不超过 globalLimit，超出者在队列等待', async () => {
  const q = createAdmissionQueue({ globalLimit: 2, perTaskLimit: 10 })
  const log = []
  const items = [1, 2, 3, 4].map((i) => makeRun(log, `t1-n${i}`))
  const done = items.map((it) => q.submit({ taskId: 't1', nodeId: it.tag, run: it.run }))
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['t1-n1', 't1-n2'], '只放 2 个名额')
  assert.equal(q.stats().running, 2)
  assert.equal(q.stats().waiting, 2)
  items[0].finish()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['t1-n1', 't1-n2', 't1-n3'], '完成一个立即补位')
  items[1].finish(); items[2].finish(); items[3].finish()
  const results = await Promise.all(done)
  assert.deepEqual(results, ['t1-n1', 't1-n2', 't1-n3', 't1-n4'], '结果按提交序归位（与执行顺序解耦）')
  assert.equal(q.stats().served, 4)
})

test('queue: 单任务上限——同一任务不得独占全部全局名额', async () => {
  const q = createAdmissionQueue({ globalLimit: 4, perTaskLimit: 2 })
  const log = []
  const a = [1, 2, 3].map((i) => makeRun(log, `a${i}`))
  const b = [1].map((i) => makeRun(log, `b${i}`))
  const all = [...a, ...b]
  const done = [
    ...a.map((it) => q.submit({ taskId: 'A', nodeId: it.tag, run: it.run })),
    ...b.map((it) => q.submit({ taskId: 'B', nodeId: it.tag, run: it.run }))
  ]
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log.slice(0, 3), ['a1', 'a2', 'b1'], 'A 拿满单任务上限后，名额给 B（资源公平）')
  all.forEach((it) => it.finish())
  await Promise.all(done)
})

test('queue: 跨任务公平轮转——队列饱和后大任务不饿死小任务（每轮每任务至多一个名额）', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 3 })
  const log = []
  // 先用一个在飞项把队列压满（全局额度 1）——真实场景：容量已满时才有"排队/公平"问题；
  // 容量空闲时提交即放号（不人为延迟），故公平性只在饱和后考察。
  const hold = makeRun(log, 'hold')
  const holdDone = q.submit({ taskId: 'big', nodeId: 'hold', run: hold.run })
  await new Promise((r) => setImmediate(r))
  const big = [2, 3, 4].map((i) => makeRun(log, `big${i}`))
  const small = [1].map((i) => makeRun(log, `small${i}`))
  const done = [
    ...big.map((it) => q.submit({ taskId: 'big', nodeId: it.tag, run: it.run })),
    ...small.map((it) => q.submit({ taskId: 'small', nodeId: it.tag, run: it.run }))
  ]
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['hold'], '容量已满：新提交全在排队（不做无谓乱序）')
  // 逐个放行：轮转应让 big 与 small 交替取号（small 只排 1 个 → 紧随 big2 之后被放行）
  hold.finish(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['hold', 'big2'], '轮转回到 big')
  big[0].finish(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['hold', 'big2', 'small1'], '轮到 small —— 小任务不被大任务的长队列饿死')
  small[0].finish(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['hold', 'big2', 'small1', 'big3'])
  big[1].finish(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['hold', 'big2', 'small1', 'big3', 'big4'])
  big[2].finish()
  await Promise.all([holdDone, ...done])
})

test('queue: 暂停只挡新名额——在飞不打断，恢复后立即放号', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const d1 = q.submit({ taskId: 'T', nodeId: 'a', run: a.run })
  const d2 = q.submit({ taskId: 'T', nodeId: 'b', run: b.run })
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['a'], '首个已放号')
  q.pause('T')
  a.finish()
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['a'], '暂停后完成也不放新号（b 留在队列）')
  assert.equal(q.stats().waiting, 1)
  q.resume('T')
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['a', 'b'], '恢复后立即放号（不等下一次事件）')
  b.finish()
  await Promise.all([d1, d2])
  assert.equal(q.isPaused('T'), false)
})

test('queue: 取消只结算排队项——在飞项不受影响', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const d1 = q.submit({ taskId: 'T', nodeId: 'a', run: a.run })
  const d2 = q.submit({ taskId: 'T', nodeId: 'b', run: b.run })
  await new Promise((r) => setImmediate(r))
  const cancelled = q.cancel('T')
  assert.equal(cancelled, 1, '仅取消排队中的 1 项')
  await assert.rejects(() => d2, /队列等待项已取消/)
  assert.equal(log.includes('b'), false, '被取消项绝不启动')
  a.finish()
  assert.equal(await d1, 'a', '在飞项照常完成')
})

test('queue: 取消支持按节点过滤（隔离单调用链时只摘该节点的排队项）', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const c = makeRun(log, 'c')
  const d1 = q.submit({ taskId: 'T', nodeId: 'n1', run: a.run })
  const d2 = q.submit({ taskId: 'T', nodeId: 'n2', run: b.run })
  const d3 = q.submit({ taskId: 'T', nodeId: 'n2', run: c.run })
  await new Promise((r) => setImmediate(r))
  assert.equal(q.cancel('T', (e) => e.nodeId === 'n2'), 2, '只取消 n2 的排队项')
  await assert.rejects(() => d2)
  await assert.rejects(() => d3)
  a.finish()
  assert.equal(await d1, 'a')
})

test('queue: 失败项同样释放名额（不因异常卡住后续）', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const d1 = q.submit({ taskId: 'T', run: a.run })
  const d2 = q.submit({ taskId: 'T', run: b.run })
  await new Promise((r) => setImmediate(r))
  a.fail(new Error('boom'))
  await assert.rejects(() => d1, /boom/)
  await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['a', 'b'], '失败释放名额并放下一项')
  b.finish()
  await d2
  assert.equal(q.stats().running, 0)
})

test('queue: run 同步抛错也结算（reject 并释放名额）', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const d = q.submit({ taskId: 'T', run: () => { throw new Error('sync-boom') } })
  await assert.rejects(() => d, /sync-boom/)
  assert.equal(q.stats().running, 0, '同步异常不得漏放名额')
  assert.equal(q.stats().waiting, 0)
})

test('queue: 统计口径——利用率/平均等待/最长等待/按任务分布', async () => {
  const q = createAdmissionQueue({ globalLimit: 2, perTaskLimit: 2 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const c = makeRun(log, 'c')
  const done = [
    q.submit({ taskId: 'T1', nodeId: 'a', run: a.run }),
    q.submit({ taskId: 'T1', nodeId: 'b', run: b.run }),
    q.submit({ taskId: 'T2', nodeId: 'c', run: c.run })
  ]
  await new Promise((r) => setTimeout(r, 5))
  const mid = q.stats()
  assert.equal(mid.running, 2)
  assert.equal(mid.waiting, 1, '第三个仍在等（全局额度 2）')
  assert.equal(mid.utilization, 1)
  assert.deepEqual(Object.keys(mid.byTask).sort(), ['T1', 'T2'])
  assert.equal(mid.byTask.T1.running, 2)
  assert.equal(mid.byTask.T2.waiting, 1)
  a.finish(); b.finish(); await new Promise((r) => setImmediate(r)); c.finish()
  await Promise.all(done)
  const end = q.stats()
  assert.equal(end.running, 0)
  assert.equal(end.waiting, 0)
  assert.equal(end.served, 3)
  assert.ok(end.avgWaitMs >= 0 && end.maxWaitMs >= end.avgWaitMs)
})

test('queue: 运行时调整上限——收紧不打断在飞，放开立即补位', async () => {
  const q = createAdmissionQueue({ globalLimit: 3, perTaskLimit: 3 })
  const log = []
  const items = [1, 2, 3, 4].map((i) => makeRun(log, `n${i}`))
  const done = items.map((it) => q.submit({ taskId: 'T', run: it.run }))
  await new Promise((r) => setImmediate(r))
  assert.equal(q.stats().running, 3)
  assert.deepEqual(q.setLimits({ globalLimit: 1 }), { globalLimit: 1, perTaskLimit: 3 })
  items[0].finish(); items[1].finish(); await new Promise((r) => setImmediate(r))
  assert.equal(log.length, 3, '收紧到 1 后不再补位（在飞已跑完 2 个，第 3 个仍在飞）')
  items[2].finish(); await new Promise((r) => setImmediate(r))
  assert.deepEqual(log, ['n1', 'n2', 'n3', 'n4'], '全部跑完后逐项放行')
  items[3].finish()
  await Promise.all(done)
})

test('queue: drain 等待全部结算（含排队项）', async () => {
  const q = createAdmissionQueue({ globalLimit: 1, perTaskLimit: 1 })
  const log = []
  const a = makeRun(log, 'a')
  const b = makeRun(log, 'b')
  const done = [q.submit({ taskId: 'T', run: a.run }), q.submit({ taskId: 'T', run: b.run })]
  let drained = false
  const drainP = q.drain().then(() => { drained = true })
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(drained, false, '仍有在飞/等待时 drain 不返回')
  a.finish(); await new Promise((r) => setImmediate(r)); b.finish()
  await drainP
  assert.equal(drained, true)
  await Promise.all(done)
})
