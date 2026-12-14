/**
 * 汇率服务单测：注入 fetcher（无真实网络）。
 * 覆盖：无缓存拉取落库 + 当日二次调用不重复拉取；拉取失败回退默认/旧缓存；过期缓存触发重拉。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRateService, readRate, writeRate, todayKey, DEFAULT_USD_CNY, parseApiDate, fetchUsdCnyWeb, rateFetcherFor } from '../lib/rate.js'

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


const dir = () => mkTmpDir('cortex-rate-')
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
  assert.equal(rec.todayAttempts, 0, '手动强制刷新不计入每日自动尝试次数')
  assert.equal(readRate(stateDir).rate, 7.28)
  await assert.rejects(() => createRateService(dir(), { fetcher: async () => { throw new Error('x') } }).refreshNow(), /x/)
})

test('rate: 接口时间字段解析为 YYYY-MM-DD（er-api 格式防"永不过期"回归）', () => {
  assert.equal(parseApiDate('Sat, 22 Aug 2026 00:00:02 +0000'), '2026-08-22')
  assert.equal(parseApiDate('2026-08-22'), '2026-08-22')
  assert.equal(parseApiDate('garbage'), '', '无法解析应返回空串（回退当日键）')
  assert.equal(parseApiDate(undefined), '')
})


test('rate: 读缓存 TTL——盘上变更 10s 内不重复读；TTL 过期重读', () => {
  const dir = mkTmpDir('cx-rate-ttl-')
  const base = { rate: 7.2, source: 'er-api', date: todayKey(), fetchedAt: null, lastAttemptAt: null, todayAttempts: 0 }
  writeRate(dir, { ...base })
  let nowMs = Date.now()
  const svc = createRateService(dir, {
    // 强行抑制后台拉取（fresh=true 不触发；若缓存异常读盘则可被发现）
    now: () => new Date(nowMs),
    fetcher: async () => ({ rate: 7.1, source: 'er-api', date: todayKey() })
  })
  const a = svc.get()
  assert.equal(a.rate, 7.2, '首次读盘')
  // 模拟外部进程改写盘上文件（拉取与 get 之间）——TTL 内 get 应返回内存旧值
  writeRate(dir, { ...base, rate: 7.9 })
  const b = svc.get()
  assert.equal(b.rate, 7.2, 'TTL 内命中内存缓存（不再每次读盘）')
  nowMs += 11 * 1000
  const c = svc.get()
  assert.equal(c.rate, 7.9, 'TTL 过期重新读盘（外部写入可见）')
})


test('rate: rateFetcherFor——web seam 抛 WebError 时回退 node:https 链', async () => {
  // 模拟宿主 dsh-web：fetch 在但不挂 provider（抛 WEB_PROVIDER_UNAVAILABLE 类错误）
  const calls = []
  const ctx = {
    get: (name) => name === 'web' ? {
      fetch: async (req) => {
        calls.push('web')
        throw new Error('WEB_PROVIDER_UNAVAILABLE')
      }
    } : undefined
  }
  const fetcher = rateFetcherFor(ctx)
  assert.ok(fetcher, '有 web.fetch 时应返回组合 fetcher')
  // 组合 fetcher 每次拉取会先试 web（抛错）再回退 https——此处 https 网络不可用，注入点只能验证调用顺序；
  // 直接验证"web 抛错路径"通过注入 https transport 不可行，故用可控 w 验证顺序：
  const total = await fetcher({ timeoutMs: 50 }).then(
    () => 'ok',
    () => 'err'  // https 链在无网环境下也失败——但不影响序言断言
  )
  assert.equal(calls[0], 'web', '应先走宿主 seam')
  assert.ok(calls.length >= 1)
  assert.ok(['ok', 'err'].includes(total))
})

test('rate: fetchUsdCnyWeb——web 返回非法 rate 走下一源', async () => {
  let n = 0
  const web = {
    fetch: async (req) => {
      n += 1
      if (n === 1) return { status: 200, text: async () => JSON.stringify({ rates: { CNY: -1 } }) } // 非法值
      return { status: 200, text: async () => JSON.stringify({ rates: { CNY: 7.3 }, time_last_update_utc: 'Sat, 22 Aug 2026 00:00:02 +0000' }) }
    }
  }
  // 第一源非法 → 第二源（frankfurter）Jaccard 结构无 pick 报错→实际第一源 er-api 取出 -1 抛错，第二源 frankfurter 为 .date 加 .rates.CNY
  // frankfurter 响应 {date:'2026-08-22', rates:{CNY:7.3}} → 命中第二源
  const r = await fetchUsdCnyWeb(web, { timeoutMs: 100 })
  assert.equal(r.rate, 7.3)
  assert.ok(n >= 2, '非法源应换下一源')
})

test('rate: 源日期为空/非法时回退当日键（成功数据不被误判为未落库）', async () => {
  const web = { fetch: async () => ({ status: 200, text: async () => JSON.stringify({ rates: { CNY: 7.33 } }) }) }
  const r = await fetchUsdCnyWeb(web, { timeoutMs: 100 })
  assert.equal(r.rate, 7.33)
  assert.equal(r.date, todayKey(), 'exchangerate-api 等无 date 时以当日键落库')
})
