/**
 * 界面语言桥（DSH 通用设置 ⇄ Cortex 控制台）。
 *
 * 为什么需要本模块：控制台此前只认浏览器 localStorage，用户在 DSH「设置 → 通用设置 → 语言」
 * 选中文/English 时控制台不跟随，产生"宿主中文、控制台英文"的割裂。
 *
 * 两条通道，优先级明确（不新造一套语言偏好存储）：
 *  ① **设置服务**（首选）：宿主 ctx.settings（dsh-settings）注册的 `locale` 命名空间，
 *     字段 `preference`。读走 settings.get('locale')，写走 settings.update('locale', …)——
 *     与官方语言行同一条写链，宿主界面即时同步。
 *  ② **设置文档**（回退）：服务缺席（独立跑控制台/未装载 dsh-settings）时直接读
 *     `<DSH_HOME>/settings.yaml` 的 `locale.preference`（mtime+size 缓存，解析失败按未设置）。
 *
 * 写入策略：有服务 → 只走服务（走官方校验/落盘/事件）；无服务 → 不猜 YAML、不写文件，
 * 由界面提示"语言请到 DSH 通用设置修改"（避免破坏用户手写文档的注释与格式）。
 *
 * 未设置时不下发语言：控制台沿用既有回退（浏览器语言 → 中文），与 DSH 客户端行为一致。
 * @module cortex/locale
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { dshHomeDir } from './service.js'

/** 控制台支持的语言（与页面 I18N 词表一致）。 */
export const SUPPORTED_LANGS = Object.freeze(['zh', 'en'])

/**
 * 归一化语言标识：'zh-CN'→'zh'、'en-US'→'en'；不支持/空值 → null（=未设置）。
 * 分支说明：宿主允许任意 BCP 47 语言包（LOCALE_ID_PATTERN），控制台只认这两套词表——
 * 不支持的标识返回 null 而不是硬回退中文，界面才能区分"没设置"与"设置了但我不认识"。
 * @param {unknown} value 原始语言标识
 * @returns {'zh'|'en'|null}
 */
export function normalizeLang(value) {
  const raw = String(value ?? '').trim().toLowerCase()
  if (!raw) return null
  const base = raw.split(/[-_]/)[0]
  return SUPPORTED_LANGS.includes(base) ? base : null
}

/** 解析 settings.yaml：优先 js-yaml（插件依赖），缺席回退极简扫描（只认 locale.preference）。 */
let yamlLoad = null
try {
  const require = createRequire(import.meta.url)
  yamlLoad = require('js-yaml').load
} catch {
  yamlLoad = null
}

/**
 * 极简回退解析：只取顶层 `locale:` 块内的 `preference: <值>`。
 * 为什么不用正则全文搜 `preference`：其它命名空间也可能有同名字段，
 * 必须限定在 locale 块内（缩进 ≥1 且遇到下一个顶层键即结束）。
 * @param {string} text settings.yaml 原文
 * @returns {string|null} preference 原始值（未设置 → null）
 */
function scanLocalePreference(text) {
  const lines = String(text).split(/\r?\n/)
  let inLocale = false
  let localeIndent = -1
  for (const line of lines) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    const body = line.trim()
    if (inLocale && indent <= localeIndent) inLocale = false // 顶层键切换 → locale 块结束
    if (!inLocale) {
      if (/^locale\s*:/.test(body)) {
        inLocale = true
        localeIndent = indent
      }
      continue
    }
    const m = /^preference\s*:\s*(.*)$/.exec(body)
    if (m) return m[1].replace(/^["']|["']$/g, '').trim()
  }
  return null
}

/**
 * 解析 settings.yaml 文本 → locale.preference（未设置/不可解析 → null）。
 * @param {string} text 文件原文
 * @returns {string|null}
 */
export function parseLocalePreference(text) {
  if (yamlLoad) {
    try {
      const doc = yamlLoad(text)
      const value = doc && typeof doc === 'object' ? doc.locale?.preference : null
      return value == null ? null : String(value)
    } catch {
      /* YAML 损坏（用户半编辑状态）→ 回退扫描，尽量读出语言而不是整体放弃 */
    }
  }
  return scanLocalePreference(text)
}

/**
 * DSH 界面语言桥：读/写 `locale.preference`，并在服务可用时发布变更。
 */
export class LocalePreference {
  /**
   * @param {object} ctx Cordis Context（可选；有 settings 服务时走服务通道）
   * @param {object} [options] { homeDir?, settingsFile? } 测试/多实例用
   */
  constructor(ctx = null, options = {}) {
    this.ctx = ctx
    this.homeDir = options.homeDir ?? (process.env.CORTEX_SETTINGS_DIR ?? dshHomeDir())
    this.settingsFile = options.settingsFile ?? path.join(this.homeDir, 'settings.yaml')
    this._cache = { at: 0, mtimeMs: -1, size: -1, value: null }
    // 已推送给控制台的语言；初值 undefined（不是 null）——null 表示"确实未设置"，
    // 用 undefined 起始才能让首次 pollChange 在"未设置"时也如实上报一次（页面据此清掉旧值）。
    this._lastPublished = undefined
  }

  /** 宿主设置服务（dsh-settings）；缺席 → null（只读回退通道）。 */
  _service() {
    try {
      const svc = this.ctx?.get?.('settings')
      return svc && typeof svc.get === 'function' ? svc : null
    } catch {
      return null // 宿主未装载 dsh-settings：服务查找本身可能抛错，按缺席处理
    }
  }

  /** 是否可经官方语言设置写入（界面据此决定按钮语义）。 */
  get writable() {
    return !!this._service()
  }

  /**
   * 读原始 preference（含不支持的标识，供诊断）；未设置 → null。
   * 分支：服务可用优先（含宿主 base 层与校验后的值，且与官方语言行同源）；
   * 服务缺席才读文档（独立控制台/未装载 dsh-settings 的场景）。
   * @returns {string|null}
   */
  rawPreference() {
    const svc = this._service()
    if (svc) {
      try {
        const section = svc.get('locale')
        const value = section && typeof section === 'object' ? section.preference : null
        return value == null ? null : String(value)
      } catch {
        /* 命名空间未注册/读取异常 → 回退文档通道（不因宿主设置异常而丢语言） */
      }
    }
    return this._readFile()
  }

  /**
   * 读文档通道（mtime+size 缓存）：文件未变直接命中缓存，命中失败按未设置。
   * @returns {string|null}
   */
  _readFile() {
    let stat = null
    try {
      stat = fs.statSync(this.settingsFile)
    } catch {
      this._cache = { at: Date.now(), mtimeMs: -1, size: -1, value: null } // 文件不存在 → 未设置
      return null
    }
    if (this._cache.mtimeMs === stat.mtimeMs && this._cache.size === stat.size && this._cache.at > 0) {
      return this._cache.value
    }
    let value = null
    try {
      value = parseLocalePreference(fs.readFileSync(this.settingsFile, 'utf8'))
    } catch {
      value = null // 读失败（占用/权限）→ 未设置，界面沿用回退，不阻塞控制台
    }
    this._cache = { at: Date.now(), mtimeMs: stat.mtimeMs, size: stat.size, value }
    return value
  }

  /**
   * 归一化后的语言：设置值命中词表 → 该语言；未设置/不支持 → null（界面自行回退）。
   * @returns {'zh'|'en'|null}
   */
  effective() {
    return normalizeLang(this.rawPreference())
  }

  /**
   * 已推送给控制台的语言（undefined = 从未推送过）。诊断用：与 `effective()` 不一致说明
   * "值已变但还没推"——实机排查"设置改了但页面没跟随"时，这个字段能直接区分
   * "没读到新值" 与 "读到了但没投递"。
   * @returns {'zh'|'en'|null|undefined}
   */
  get lastPublished() {
    return this._lastPublished
  }

  /**
   * 控制台侧切换语言：写入 DSH 通用设置（官方写链）。
   * @param {'zh'|'en'} value 目标语言
   * @returns {Promise<{ok: boolean, writable: boolean, error?: string}>} writable=false 表示无服务通道、未写入
   */
  async set(value) {
    const lang = normalizeLang(value)
    if (!lang) return { ok: false, writable: this.writable, error: `unsupported lang: ${value}` }
    const svc = this._service()
    if (!svc || typeof svc.update !== 'function') {
      // 无服务通道：不写用户文档（保住注释/格式），由界面明确告知去 DSH 设置修改
      return { ok: false, writable: false, error: 'settings-unavailable' }
    }
    try {
      await svc.update('locale', { preference: lang })
      this._cache = { at: 0, mtimeMs: -1, size: -1, value: null } // 服务写后文档缓存作废（回退通道下次读新值）
      // 不在这里改 _lastPublished：广播统一由 settings/document-updated → broadcastLang → pollChange 驱动，
      // 否则本机点击会先"预占"新值，导致后续广播被判为"未变更"而漏推给**其它**已开页面。
      return { ok: true, writable: true }
    } catch (error) {
      return { ok: false, writable: true, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 控制台推送给客户端的初始值：已设置 → 语言；未设置 → null。
   * @returns {string|null}
   */
  clientValue() {
    return this.effective()
  }

  /**
   * 变更检测（供 SSE 推送）：与上次已发布值比较，仅在语言真的变了时返回新值。
   * 为什么放在 store.onAppend 上而不是起文件监听：控制台每次刷新都会调用本方法（零额外开销），
   * 而 DSH 写设置几乎总伴随存储写入；命中即推，未命中由页面 30s 兜底轮询补齐，
   * 既不必新增 watcher 生命周期，也不会漏推。
   * @returns {{value: 'zh'|'en'|null}|null} 变更时的负载（未变 → null）
   */
  pollChange() {
    const value = this.effective()
    if (value === this._lastPublished) return null
    this._lastPublished = value
    return { value }
  }
}
