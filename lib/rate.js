/**
 * 美元/人民币汇率服务：以外部接口返回的当日汇率为准，落库（stateDir/fx_rate.json）；
 * 拉取失败回退链：当日落库缓存 → 历史落库缓存 → 内置默认值 7.2（仅兜底标示，不作为真实汇率依据）。
 * 纯 Node 模块（node:https，无 DSH 依赖）；fetcher 可注入便于单测（避免真实网络）。
 */
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'

/**
 * 兜底默认汇率（无任何可用数据时才使用，source=default 明确标示）。
 *
 * 另记一条**价格基准**（勿与展示汇率混淆）：models.yaml 里模型的美元单价是按
 * "官方人民币价 ÷ 6.74"推导的生成时基准，不是运行时汇率；展示/换算一律走
 * createRateService 落库的实时值，兜底才用 DEFAULT_USD_CNY。
 */
export const DEFAULT_USD_CNY = 7.2
export const RATE_FILENAME = 'fx_rate.json'

// 免费汇率接口源（无 key），依次尝试、首个成功即用；date 取接口返回的更新日期（解析为 YYYY-MM-DD，缺省用当日）
const SOURCES = [
  {
    key: 'er-api', url: 'https://open.er-api.com/v6/latest/USD', pick: (j) => j?.rates?.CNY,
    // er-api 的更新时间为 "Sat, 22 Aug 2026 00:00:02 +0000"——必须解析后再截日期，直接 slice 会得到 "Sat, 22 Au"
    date: (j) => parseApiDate(j?.time_last_update_utc)
  },
  { key: 'frankfurter', url: 'https://api.frankfurter.app/latest?from=USD&to=CNY', pick: (j) => j?.rates?.CNY, date: (j) => String(j?.date ?? '') },
  { key: 'exchangerate-api', url: 'https://api.exchangerate-api.com/v4/latest/USD', pick: (j) => j?.rates?.CNY, date: () => '' }
]

/** 当日键（UTC YYYY-MM-DD），汇率按日频数据判定新鲜度。 */
export function todayKey(d = new Date()) {
  return d.toISOString().slice(0, 10)
}

/** 解析接口时间字段为 YYYY-MM-DD（er-api 形如 "Sat, 22 Aug 2026 00:00:02 +0000"；无法解析返回空串）。 */
export function parseApiDate(v) {
  const t = new Date(v ?? '')
  return Number.isNaN(t.getTime()) ? '' : t.toISOString().slice(0, 10)
}

/** 严格 YYYY-MM-DD 校验（回退到当日：空/非法日期不能把成功拉取标成“未落库/非当日”）。 */
function validDateKey(v) {
  const s = String(v ?? '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return ''
  const d = new Date(`${s}T00:00:00.000Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === s ? s : ''
}

export function rateFile(stateDir) {
  return path.join(stateDir, RATE_FILENAME)
}

/** 读落库汇率记录（无/损坏返回 null）。 */
export function readRate(stateDir) {
  try {
    const rec = JSON.parse(fs.readFileSync(rateFile(stateDir), 'utf8'))
    return rec && typeof rec.rate === 'number' && rec.rate > 0 ? rec : null
  } catch {
    return null
  }
}

/** 原子写落库（tmp + rename，与 service 的 profile_overrides/model_states 同模式）。 */
export function writeRate(stateDir, rec) {
  fs.mkdirSync(stateDir, { recursive: true })
  // 临时文件名带 pid/随机后缀：refreshNow 与后台 get 并发写同一 stateDir 时不再共用固定 .tmp（rename 竞争）
  const tmp = `${rateFile(stateDir)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
  try {
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8')
    fs.renameSync(tmp, rateFile(stateDir))
    return rec
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch { /* 临时文件不存在/已删：忽略 */ }
    throw error
  }
}

/** HTTPS GET 返回 JSON（限时；超时/错误 reject）。 */
function httpsGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'cortex-ui/1.0', Accept: 'application/json' } }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c) => {
        body += c
        // 响应超限即破坏连接（error 事件会触发拒绝——不进入解析/回退下一源）
        if (body.length > MAX_RESPONSE_CHARS) req.destroy(new Error(`rate response too large (> ${MAX_RESPONSE_CHARS} chars): ${url}`))
      })
      res.on('end', () => {
        try {
          const json = JSON.parse(body)
          if ((res.statusCode ?? 0) >= 400 || !json) throw new Error(`http ${res.statusCode}`)
          resolve(json)
        } catch (e) {
          reject(e)
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error(`rate fetch timeout after ${timeoutMs}ms: ${url}`)))
    req.on('error', reject)
  })
}

/** 响应体字符上限（异常/恶意响应不吃光内存；超限即中断本次拉取走下一源或失败回退链）。 */
const MAX_RESPONSE_CHARS = 1024 * 1024

/** transport 适配器：node:https 直连（返回 JSON 对象；非 200/超时/超限抛错）。 */
const httpsTransport = (url, timeoutMs) => httpsGetJson(url, timeoutMs)

/** transport 适配器：宿主 web.fetch（DSH dsh-web fetch seam——错误编码化、超时由 AbortSignal 驱动）。 */
const webTransport = (web) => async (url, timeoutMs) => {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  let resp
  try {
    resp = await web.fetch(new Request(url, { signal: ac.signal, headers: { 'User-Agent': 'cortex-ui/1.0', Accept: 'application/json' } }), ac.signal)
  } finally { clearTimeout(timer) }
  if (resp?.status !== 200) throw new Error(`http ${resp?.status ?? '?'}`)
  const body = await resp.text()
  if (body.length > MAX_RESPONSE_CHARS) throw new Error('rate response too large')
  return JSON.parse(body)
}

/** 多源拉取当日 USD→CNY 汇率（transport 注入取协议；同源顺序/同解析口径，首个成功即返回；全部失败抛错）。 */
async function fetchRateWithTransport(transport, { timeoutMs = 6000 } = {}) {
  let lastErr = null
  for (const src of SOURCES) {
    try {
      const j = await transport(src.url, timeoutMs)
      const rate = Number(src.pick(j))
      if (!Number.isFinite(rate) || rate <= 0) throw new Error(`invalid rate from ${src.key}`)
      // 分支：exchangerate-api 等源返回空/非法日期 → 回退当日，避免成功数据被误判非当日反复重拉
      const date = validDateKey(src.date?.(j)) || todayKey()
      return { rate, source: src.key, date }
    } catch (e) {
      lastErr = e
    }
  }
  throw lastErr ?? new Error('all rate sources failed')
}

/** 多源拉取（node:https 直连，无宿主依赖——纯 Node 链路）。 */
export const fetchUsdCny = ({ timeoutMs = 6000 } = {}) => fetchRateWithTransport(httpsTransport, { timeoutMs })

/** 多源拉取（宿主 web.fetch seam；webTransport 构造失败（无 Request/AbortSignal）同样走回退链）。 */
export const fetchUsdCnyWeb = (web, { timeoutMs = 6000 } = {}) => fetchRateWithTransport(webTransport(web), { timeoutMs })

/**
 * fetcher 选择：ctx.web.fetch 存在 → 宿主 fetch seam 优先，**任意失败/不可用回退 node:https 直连链**。
 * 宿主 dsh-web 默认不挂 fetch provider（WEB_PROVIDER_UNAVAILABLE）——回退链保证真实汇率仍可拉取；
 * 无 web 返回 undefined = createRateService 默认 node:https 链。
 */
export function rateFetcherFor(ctx) {
  const web = ctx?.get?.('web')
  if (!web?.fetch) return undefined
  return async (opts = {}) => {
    try {
      return await fetchUsdCnyWeb(web, opts)
    } catch {
      // 宿主 seam 不可用/超时/源失败 → 回退直连（无状态，双链互为兜底）；失败最终由调用方落回退链处理
      return fetchUsdCny(opts)
    }
  }
}

/**
 * 创建汇率服务：
 * - get()：同步返回"当前可用"（当日落库缓存 / 以前拉取成功的数据 / 默认值），并按触发策略后台拉取
 *   （fire-and-forget，绝不阻塞页面；页面下一轮刷新自动拿到新汇率）。
 * - 触发策略：当日成功数据新鲜（fresh）→ 不拉；失败 → 保留以前成功的数据，
 *   间隔 retryIntervalMs（默认 30 分钟）后重试，**当日最多 maxTodayAttempts（默认 3）次**（含失败）。
 * - refreshNow()：强制拉取并落库（CLI 用），不计入每日限额，失败抛错。
 */
export function createRateService(stateDir, opts = {}) {
  const fetcher = opts.fetcher ?? fetchUsdCny
  const now = opts.now ?? (() => new Date())
  const timeoutMs = opts.timeoutMs ?? 6000
  const retryIntervalMs = opts.retryIntervalMs ?? 30 * 60 * 1000 // 失败后"过一段时间再拉"
  const maxTodayAttempts = opts.maxTodayAttempts ?? 3 // 当日最多拉取次数（含失败）
  // 内存只读缓存（高频换算不再每金额同步读盘解析；TTL 内复用。
  // get() 本身按日频/重试策略判定 freshness——10s 缓存延迟不改变任何回退语义，写落库后立即刷新缓存）
  const READ_CACHE_TTL_MS = 10 * 1000
  let cacheRec = null
  let cacheAt = 0
  const readCached = () => {
    const nowMs = now().getTime()
    if (cacheRec && nowMs - cacheAt < READ_CACHE_TTL_MS) return cacheRec
    cacheRec = readRate(stateDir)
    cacheAt = nowMs
    return cacheRec
  }
  const writeAndCache = (rec) => {
    const r = writeRate(stateDir, rec)
    cacheRec = r
    cacheAt = now().getTime()
    return r
  }
  let inflight = null
  // 写盘失败不能变成未处理 rejection（get() 是 fire-and-forget）：回退记录写失败时仅保留返回值/内存现状
  const safeWrite = (rec) => { try { return writeAndCache(rec) } catch { return rec } }

  /** 当日已尝试次数：跨天自动归零（以 lastAttemptAt 的日期为准）。 */
  const attemptsTodayOf = (cached) => {
    const key = cached ? String(cached.lastAttemptAt ?? '').slice(0, 10) : ''
    return key === todayKey(now()) ? (cached.todayAttempts ?? 1) : 0
  }

  const apply = (r, attemptNo) => {
    const rec = {
      rate: Number(r.rate),
      source: String(r.source ?? 'unknown'),
      date: validDateKey(r.date) || todayKey(now()),
      fetchedAt: now().toISOString(),
      lastAttemptAt: now().toISOString(),
      todayAttempts: attemptNo // 成功也计入当日尝试次数
    }
    return writeAndCache(rec)
  }

  return {
    /**
     * 同步返回当前可用，并按策略触发后台拉取。
     * fresh / 当日次数达上限 / 距上次尝试不足间隔 → 不拉取（用以前成功数据或默认值）；
     * 失败：保留以前成功的数据（rate/date/fetchedAt 不动），仅更新 lastAttemptAt/todayAttempts。
     */
    get() {
      const cached = readCached()
      const today = todayKey(now())
      const fresh = !!(cached && cached.date === today)
      const attemptsToday = attemptsTodayOf(cached)
      const lastAt = Date.parse(cached?.lastAttemptAt ?? '')
      // 间隔判定用注入时钟 now()（测试可控）；真实环境 now() 即系统时钟
      const withinInterval = Number.isFinite(lastAt) && now().getTime() - lastAt < retryIntervalMs
      const overLimit = attemptsToday >= maxTodayAttempts
      if (!fresh && !overLimit && !withinInterval && !inflight) {
        const attemptNo = attemptsToday + 1
        inflight = Promise.resolve()
          .then(() => fetcher({ timeoutMs }))
          .then((r) => apply(r, attemptNo))
          .catch(() => {
            // 失败：保留以前拉取成功的数据（无则默认值），仅记录尝试时序/计数，供间隔重试与每日上限判定
            return safeWrite({
              ...(cached ?? { rate: DEFAULT_USD_CNY, source: 'default', date: null, fetchedAt: null }),
              lastAttemptAt: now().toISOString(),
              todayAttempts: attemptNo
            })
          })
          .catch(() => null) // 兜底：任何意外写盘/链异常都不得变成 unhandledRejection
          .finally(() => { inflight = null })
      }
      return {
        ...(cached ?? { rate: DEFAULT_USD_CNY, source: 'default', date: null, fetchedAt: null }),
        fresh,
        refreshing: !!inflight,
        todayAttempts: attemptsToday,
        maxTodayAttempts,
        // 是否来自"接口拉取成功并落库"的数据（date 存在=成功落库过）——换算操作以落库后的数据为准
        persisted: !!(cached && cached.date)
      }
    },
    async refreshNow() {
      // 手动强制刷新不计入每日自动尝试限额（保持原计数，不 +1）
      const rec = await Promise.resolve().then(() => fetcher({ timeoutMs })).then((r) => apply(r, attemptsTodayOf(readCached())))
      return rec
    }
  }
}
