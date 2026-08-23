/**
 * 汇率服务单测：注入 fetcher（无真实网络）。
 * 覆盖：无缓存拉取落库 + 当日二次调用不重复拉取；拉取失败回退默认/旧缓存；过期缓存触发重拉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRateService, readRate, writeRate, todayKey, DEFAULT_USD_CNY, parseApiDate } from '../lib/rate.js'

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-rate-'))
const tick = () => new Promise((r) => setTimeout(r, 30))

test('rate: 无缓存 → 后台拉取落库，当日二次调用不重复拉取', async () => {
  const stateDir = dir()
  let calls = 0
  // 注入固定时钟（todayKey 跨日敏感：硬编码日期在午夜后 fresh 判定 flaky，与第二个测试同模式）
  const svc = createRateService(stateDir, {
    fetcher: async () => { calls += 1; return { rate: 7.25, source: 'er-api', date: '2026-08-22' } },
    now: () => new Date('2026-08-22T10:00:00Z')
  })
  const first = svc.get()
  assert.equal(first.rate, DEFAULT_USD_CNY, '拉取前应返回兜底默认值')
  assert.equal(first.source, 'default')
  assert.equal(first.fresh, false)
  assert.equal(first.persisted, false, '未落库时 persisted=false（换算应等落库）')
  assert.equal(first.refreshing, true, '应标记后台刷新中')
  await tick()
  const rec = readRate(stateDir)
  assert.ok(rec, '拉取成功应落库 fx_rate.json')
  assert.equal(rec.rate, 7.25)
  assert.equal(rec.source, 'er-api')
  const second = svc.get()
  assert.equal(second.rate, 7.25, '二次调用应直接用落库值')
  assert.equal(second.fresh, true, '当日缓存应标记新鲜')
  assert.equal(second.persisted, true, '接口拿到数据落库后 persisted=true')
  assert.equal(calls, 1, '当日不重复拉取')
})

test('rate: 间隔重试 + 当日最多3次 + 跨天重置（注入时钟）', async () => {
  const stateDir = dir()
  let calls = 0
  let fake = new Date('2026-08-22T10:00:00Z')
  const svc = createRateService(stateDir, {
    fetcher: async () => { calls += 1; throw new Error('net down') },
    now: () => fake
  })
  // 第 1 次尝试（无缓存）
  svc.get()
  await tick()
  assert.equal(calls, 1)
  // 间隔内不重试
  fake = new Date('2026-08-22T10:29:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 1, '距上次尝试不足 30 分钟不应重试')
  // 31 分钟后重试（第 2 次）
  fake = new Date('2026-08-22T10:31:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 2, '超过重试间隔应重试')
  // 31 分钟后重试（第 3 次 = 当日上限）
  fake = new Date('2026-08-22T11:02:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 3)
  // 已达当日上限：之后任意时间不再拉取
  fake = new Date('2026-08-22T23:59:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 3, '当日最多拉取 3 次')
  const limited = svc.get()
  assert.equal(limited.todayAttempts, 3, '应报告当日尝试次数')
  assert.equal(limited.maxTodayAttempts, 3)
  // 跨天重置：次日第一次 get 重新拉取（第 4 次）
  fake = new Date('2026-08-23T00:05:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 4, '跨天后计数应重置并重新拉取')
})

test('rate: 失败保留此前成功数据，成功后当日（已达上限）不再拉取', async () => {
  const stateDir = dir()
  let calls = 0
  let fake = new Date('2026-08-22T10:00:00Z')
  // 预置"以前拉取成功的数据"（昨日）
  writeRate(stateDir, { rate: 7.1, source: 'frankfurter', date: '2026-08-21', fetchedAt: '2026-08-21T00:00:00.000Z' })
  const svc = createRateService(stateDir, {
    fetcher: async () => { calls += 1; if (calls === 1) throw new Error('net down'); return { rate: 7.3, source: 'er-api', date: '2026-08-22' } },
    now: () => fake
  })
  // 第 1 次（今天）失败：返回之前成功数据 7.1，不覆盖
  const first = svc.get()
  assert.equal(first.rate, 7.1, '失败时应使用之前拉取成功的数据')
  await tick()
  assert.equal(readRate(stateDir).rate, 7.1, '失败不覆盖成功数据')
  // 31 分钟后重试成功
  fake = new Date('2026-08-22T10:31:00Z')
  const second = svc.get()
  assert.equal(second.rate, 7.1, '重试期间仍用之前成功数据')
  await tick()
  const okRec = readRate(stateDir)
  assert.equal(okRec.rate, 7.3, '成功后更新为当日新值')
  assert.equal(okRec.todayAttempts, 2)
  // 当日已达 2 次但 fresh=true：不再拉取
  fake = new Date('2026-08-22T12:00:00Z')
  svc.get()
  await tick()
  assert.equal(calls, 2, '当日成功数据新鲜时不再拉取')
})

test('rate: 过期缓存（昨日）→ 触发重新拉取并更新落库', async () => {
  const stateDir = dir()
  writeRate(stateDir, { rate: 7.1, source: 'frankfurter', date: todayKey(new Date(Date.now() - 86400000)), fetchedAt: new Date(Date.now() - 86400000).toISOString() })
  let calls = 0
  const svc = createRateService(stateDir, {
    fetcher: async () => { calls += 1; return { rate: 7.3, source: 'er-api', date: todayKey() } }
  })
  const current = svc.get()
  assert.equal(current.rate, 7.1, '刷新期间先返回旧缓存')
  assert.equal(current.fresh, false)
  await tick()
  assert.equal(calls, 1, '过期应重新拉取')
  const rec = readRate(stateDir)
  assert.equal(rec.rate, 7.3, '过期缓存应被新值覆盖')
  assert.equal(rec.date, todayKey())
})

test('rate: refreshNow 强制拉取并落库（CLI 用）', async () => {
  const stateDir = dir()
  const svc = createRateService(stateDir, { fetcher: async () => ({ rate: 7.28, source: 'er-api', date: todayKey() }) })
  const rec = await svc.refreshNow()
  assert.equal(rec.rate, 7.28)
  assert.equal(readRate(stateDir).rate, 7.28)
  await assert.rejects(() => createRateService(dir(), { fetcher: async () => { throw new Error('x') } }).refreshNow(), /x/)
})

test('rate: 接口时间字段解析为 YYYY-MM-DD（er-api 格式防"永不过期"回归）', () => {
  assert.equal(parseApiDate('Sat, 22 Aug 2026 00:00:02 +0000'), '2026-08-22')
  assert.equal(parseApiDate('2026-08-22'), '2026-08-22')
  assert.equal(parseApiDate('garbage'), '', '无法解析应返回空串（回退当日键）')
  assert.equal(parseApiDate(undefined), '')
})
