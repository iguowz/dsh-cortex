/**
 * 界面语言桥（DSH 通用设置 ⇄ Cortex 控制台）。
 *
 * 为什么需要本模块：控制台此前只认浏览器 localStorage，用户在 DSH「设置 → 通用设置 → 语言」
 * 选中文/English 时控制台不跟随，产生"宿主中文、控制台英文"的割裂。
 *
 * 两条通道，优先级明确（不新造一套语言偏好存储）：
 *  ① **设置服务**（首选）：宿主 ctx.settings（dsh-settings）。**0.2.x 起该服务换形制**——
 *     从"命名空间文档"（get/update）改为"profile 条目配置表单"（describe/update，命名空间
 *     即 loader 条目 id，语言在 `locale` 条目的 `preference` 字段）；写仍是
 *     settings.update('locale', {preference})——与官方语言行同一条写链。两种形制都兼容
 *     （见 _service/rawPreference 的分支），使插件在 0.2.x 与旧宿主上都能跟随。
 *  ② **配置文档**（回退）：服务缺席（独立跑控制台/未装载 dsh-settings）时直接读文件。
 *     0.2.x 起语言落在 **profile patch**（`<DSH_HOME>/profiles/<profile>/cordis.patch.yml`
 *     的 `- id: locale` 条目），旧版落在 `<DSH_HOME>/settings.yaml` 的 `locale.preference`；
 *     两条路径都按 mtime+size 缓存，解析失败按未设置。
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

/**
 * 语言配置的候选文件（按优先级）：
 *  ① 0.2.x：profile patch 的 `- id: locale` 条目（语言已迁出 settings.yaml）；
 *  ② 旧版：`<DSH_HOME>/settings.yaml` 的 `locale.preference`。
 * 之所以两者都试：宿主升级后旧文件可能残留、也可能仍在旧宿主上跑；只认一种会在另一种部署
 * 里静默丢掉"跟随 DSH 语言"这个功能（读不到 ≠ 没设置）。
 * @param {string} home DSH_HOME
 * @returns {string[]} 候选绝对路径
 */
export function candidateSettingsFiles(home, profilePatchPath = null) {
  const profile = String(process.env.DSH_PROFILE ?? '').trim() || 'web'
  const out = []
  // 分支：DSH 宿主有 ctx.profileContext.patchPath（真实 profile patch）时优先——
  // process.env.DSH_PROFILE 仅 shell 子进程可见，宿主进程通常没有，非 web profile 会读错文件。
  if (profilePatchPath) out.push(String(profilePatchPath))
  const computed = path.join(home, 'profiles', profile, 'cordis.patch.yml')
  if (!out.includes(computed)) out.push(computed)
  out.push(path.join(home, 'settings.yaml'))
  return out
}

/**
 * 在 profile patch（YAML 顶层数组，条目可为 {insert:[…]}/{id} 混合）里找语言条目。
 * 为什么递归：用户层既可直接写条目、也可写 insert 列表，层级不固定；只扫顶层会漏读。
 * @param {unknown} node 已解析的 YAML 值
 * @returns {string|null} locale 条目的 config.preference
 */
function findLocaleInPatch(node) {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findLocaleInPatch(item)
      if (hit != null) return hit
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  if (String(node.id ?? '') === 'locale') {
    const pref = node.config && typeof node.config === 'object' ? node.config.preference : null
    if (pref != null) return String(pref)
  }
  for (const value of Object.values(node)) {
    const hit = findLocaleInPatch(value)
    if (hit != null) return hit
  }
  return null
}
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
      // 分支①：profile patch（数组形）——按 id: locale 条目取 config.preference
      if (Array.isArray(doc)) {
        const hit = findLocaleInPatch(doc)
        return hit != null ? hit : scanLocalePreference(text) // 没有 locale 条目 → 文本扫描兜底
      }
      // 分支②：旧 settings.yaml（对象形）——locale.preference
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
    // 宿主无法读 process.env.DSH_PROFILE（仅 shell env 快照有）——从 ctx.profileContext 取真实 patchPath
    let profilePatchPath = null
    try {
      const pc = ctx?.get?.('profileContext') ?? ctx?.profileContext
      profilePatchPath = pc?.patchPath ? String(pc.patchPath) : null
      if (!profilePatchPath && process.env.DSH_PROFILE_DIR) profilePatchPath = path.join(String(process.env.DSH_PROFILE_DIR), 'cordis.patch.yml')
    } catch { profilePatchPath = null }
    // 候选文件：显式 settingsFile 优先；否则 profile patch → 旧 settings.yaml（0.2.x 语言迁到前者）
    this.settingsFiles = options.settingsFile
      ? [options.settingsFile]
      : candidateSettingsFiles(this.homeDir, profilePatchPath)
    // 对外保留 settingsFile 作诊断字段：优先"实际存在的那份"，都不存在时回落最后一份（旧路径），
    // 使既有调用方/测试读到的仍是"将要看的位置"，而不是 null
    const existing = this.settingsFiles.find((file) => {
      try { return fs.existsSync(file) } catch { return false }
    })
    this.settingsFile = options.settingsFile ?? existing ?? this.settingsFiles[this.settingsFiles.length - 1]
    this._cache = { at: 0, file: null, mtimeMs: -1, size: -1, value: null }
    // 已推送给控制台的语言；初值 undefined（不是 null）——null 表示"确实未设置"，
    // 用 undefined 起始才能让首次 pollChange 在"未设置"时也如实上报一次（页面据此清掉旧值）。
    this._lastPublished = undefined
  }

  /** 宿主设置服务（dsh-settings）；缺席 → null（只读回退通道）。 */
  _service() {
    try {
      const svc = this.ctx?.get?.('settings')
      if (!svc || typeof svc.update !== 'function') return null
      // 两代形制：0.2.x 有 describe（profile 条目配置表单），旧版有 get（命名空间文档）。
      // 只有 update、没有读面的服务**不认**——写得进读不出会把"无法读取"误判成"未设置"，
      // 控制台就会在用户明明选了语言时退回浏览器默认。
      return (typeof svc.describe === 'function' || typeof svc.get === 'function') ? svc : null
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
        // 分支①（0.2.x）：describe() 列出各 loader 条目的实时配置；命中原生 locale 条目即权威值
        if (typeof svc.describe === 'function') {
          const rows = svc.describe({ redactSecrets: true })
          const row = Array.isArray(rows)
            ? rows.find((r) => r && (r.ns === 'locale' || r.id === 'locale'))
            : null
          if (row) {
            const live = row.value ?? row.user ?? null
            const pref = live && typeof live === 'object' ? live.preference : null
            return pref == null ? null : String(pref)
          }
          // 没有 locale 条目（语言插件未装载 / 用户层未写）→ 落文档通道按未设置处理
        } else {
          const section = svc.get('locale')
          const value = section && typeof section === 'object' ? section.preference : null
          return value == null ? null : String(value)
        }
      } catch {
        /* 条目未注册/读取异常 → 回退文档通道（不因宿主设置异常而丢语言） */
      }
    }
    return this._readFile()
  }

  /**
   * 读文档通道（mtime+size 缓存）：文件未变直接命中缓存，命中失败按未设置。
   * @returns {string|null}
   */
  _readFile() {
    // 逐个候选找"第一个真正给出语言的文件"：高优先文件存在但未写语言时不能挡住低优先文件，
    // 否则宿主升级过渡期（patch 已生成、语言仍留在旧 settings.yaml）会读不到。
    for (const file of this.settingsFiles) {
      let stat = null
      try {
        stat = fs.statSync(file)
      } catch {
        continue // 该候选不存在 → 试下一个
      }
      const hit = this._cache.file === file && this._cache.mtimeMs === stat.mtimeMs && this._cache.size === stat.size && this._cache.at > 0
      if (hit && this._cache.value != null) return this._cache.value
      if (hit && this._cache.value == null) continue // 缓存记得该文件未设语言 → 继续下一个候选
      let value = null
      try {
        value = parseLocalePreference(fs.readFileSync(file, 'utf8'))
      } catch {
        value = null // 读失败（占用/权限）→ 视为未设置，界面沿用回退，不阻塞控制台
      }
      this._cache = { at: Date.now(), file, mtimeMs: stat.mtimeMs, size: stat.size, value }
      if (value != null) return value
    }
    return null // 所有候选都没有语言设置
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
      this._cache = { at: 0, file: null, mtimeMs: -1, size: -1, value: null } // 服务写后文档缓存作废（回退通道下次读新值）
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
