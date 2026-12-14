/**
 * L0 能力库：AI 生成的确定性工具函数——运行时积累、先查后建、版本演进。
 * V8.0 §5.1：L0 档 = 确定性工具（零成本）；§10 学习闭环：执行数据 → 工具积累 → 模板复用。
 *
 * 安全模型（不执行未验证代码）：
 *  - 静态禁词：require/import/process/fs/net/Date/Math.random/eval/Function/async/Proxy/Reflect/Symbol/WebAssembly/定时器/网络 API；
 *  - vm 沙箱：node:vm + 全新上下文 + {strings:false, wasm:false} + 单次运行超时（死循环防护）；
 *  - 运行时双重执行一致性（确定性：两次输出 canonical 相等——捕获隐藏随机/时间副作用）；
 *  - 输出 JSON 安全（JSON 可序列化、非 undefined）；
 *  - 可选样例校验（sampleInput/sampleOutput）与 output_schema Gate0 校验。
 *
 * 纯函数模块（无 fs/无状态）——持久化与统计在 service 层（stateDir/l0_capabilities.json）。
 * @module dsh-cortex/l0
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { canonicalRecord } from './compute.js'
import { gate0Check } from './quality.js'

/** 代码行数上限（防超大函数；wrapper 行不计）。 */
export const L0_MAX_LINES = 120
/** 单次运行超时（ms）——死循环/大计算防护。 */
export const L0_TIMEOUT_MS = 400
/** 关键词匹配阈值（name/description/keywords 词元在 node 场景文本中的覆盖率）。 */
export const L0_MATCH_THRESHOLD = 0.5
/** 连续失败达 N 次自动禁用（劣质能力不再积累误导）。 */
export const L0_DISABLE_AFTER_FAILURES = 3

/** 隔离执行器：每次 runL0 都在带 --disallow-code-generation-from-strings 的独立子进程中跑。 */
const L0_RUNNER = fileURLToPath(new URL('./l0-runner.js', import.meta.url))

/** 静态禁词（大小写敏感 token 级；``` 结构注释剥离后检测）。 */
export const L0_FORBIDDEN_RE = [
  /\brequire\s*\(/, /\bimport\b/, /\bawait\b/, /\basync\b/, /\bprocess\b/, /\bglobalThis\b/,
  /\bmodule\b/, /\bexports\b/, /\bDate\b/, /Math\.random/, /\beval\s*\(/,
  /\bFunction\s*\(/, /\bProxy\b/, /\bReflect\b/, /\bSymbol\b/, /\bWebAssembly\b/,
  /\bsetTimeout\b/, /\bsetInterval\b/, /\bqueueMicrotask\b/, /\bfetch\b/, /\bXMLHttpRequest\b/,
  /\bchild_process\b/, /\bworker_threads\b/, /\bBuffer\b/, /\bAbortController\b/, /\bperformance\b/,
  /\brequire\b/, /\bimport\s*\(/, /\bimport\s+/, /\bLocation\b/, /\bwindow\b/, /\bdocument\b/, /\bself\b/,
  // Node 内建模块名（静态层防御；vp 沙箱缺全局同样运行时报错——双层兜底）
  /\bfs\b/, /\bnet\b/, /\bhttp\b/, /\bhttps\b/, /\bos\b/, /\bdns\b/, /\bcluster\b/, /\bpath\b/, /\bnode:\w+\b/,
  // 宿主逃逸相关：禁止任何构造器/原型链/this/反射访问（即使沙箱 flag 已挡代码生成，静态层仍纵深防御）
  /\bconstructor\b/, /\bprototype\b/, /\bthis\b/, /\bgetPrototypeOf\b/, /\bsetPrototypeOf\b/,
  /\bgetOwnPropertyNames\b/, /\bgetOwnPropertyDescriptor\b/, /\bgetOwnPropertyDescriptors\b/,
  /\bdefineProperty\b/, /\bdefineProperties\b/, /\barguments\b/, /\bcaller\b/, /\bcallee\b/
]

/** 剥离行注释与块注释（仅检测用：避免注释内容误报/漏报）。 */
export function stripComments(src) {
  return String(src ?? '').replace(/\/\/[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ')
}

/**
 * 只留代码 token：剥离注释、字符串、模板、正则字面量的内容（保留换行/空白用于行结构）。
 * 为什么不再用裸正则扫全源码：① `//` 在字符串里会被当注释，隐藏同行后续禁词；
 * ② `"this is ok"`/`"constructor"` 是数据却被 `\bthis\b` 等禁词误拒（合法 L0 能力入库失败）。
 * 安全边界仍是子进程沙箱；静态层只负责尽早拒绝真实代码里的危险 token。
 */
export function stripNonCode(src) {
  const s = String(src ?? '')
  const n = s.length
  let out = ''
  let i = 0
  let last = { kind: 'none', value: '' }
  const regexKeywords = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'instanceof', 'new', 'throw', 'else', 'do', 'yield', 'await', 'if', 'while', 'for', 'switch', 'catch', 'with'])
  const regexAllowed = (l) => {
    if (l.kind === 'none') return true
    if (l.kind === 'word') return regexKeywords.has(l.value)
    if (l.kind === 'punct') return /^[([\{,;:=!?&|+\-*%^~<>]$/.test(l.value)
    return false
  }
  const emitSpace = (text) => { out += text.replace(/[^\r\n]/g, ' ') }
  while (i < n) {
    const c = s[i]
    // 注释：保持 last 不变（注释等价空白，之后仍可能接正则字面量）
    if (c === '/' && s[i + 1] === '/') {
      let j = s.indexOf('\n', i + 2)
      if (j === -1) j = n
      emitSpace(s.slice(i, j)); i = j; continue
    }
    if (c === '/' && s[i + 1] === '*') {
      let j = s.indexOf('*/', i + 2)
      j = j === -1 ? n : j + 2
      emitSpace(s.slice(i, j)); i = j; continue
    }
    if (c === "'" || c === '"') {
      let j = i + 1
      while (j < n) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === c) { j += 1; break }
        j += 1
      }
      emitSpace(s.slice(i, j)); i = j; last = { kind: 'literal', value: '' }; continue
    }
    if (c === '`') {
      let j = i + 1
      while (j < n) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === '`') { j += 1; break }
        j += 1
      }
      emitSpace(s.slice(i, j)); i = j; last = { kind: 'literal', value: '' }; continue
    }
    if (c === '/' && regexAllowed(last)) {
      // 正则字面量启发式：字符类内不结束；换行未闭合则停止（避免吞掉整份源码）
      let j = i + 1
      let inClass = false
      while (j < n) {
        const d = s[j]
        if (d === '\\') { j += 2; continue }
        if (d === '[') { inClass = true; j += 1; continue }
        if (d === ']') { inClass = false; j += 1; continue }
        if (d === '/' && !inClass) { j += 1; break }
        if (d === '\n') break
        j += 1
      }
      emitSpace(s.slice(i, j)); i = j; last = { kind: 'literal', value: '' }; continue
    }
    out += c; i += 1
    if (/\s/.test(c)) continue
    if (/[A-Za-z0-9_$]/.test(c)) {
      if (last.kind === 'word') last = { kind: 'word', value: last.value + c }
      else last = { kind: 'word', value: c }
    } else {
      last = { kind: 'punct', value: c }
    }
  }
  return out
}

/** 最小子进程环境：只保留运行 Node 必需路径变量（不把宿主 env/密钥交给执行不可信代码的沙箱）。 */
function l0ChildEnv() {
  const env = {}
  for (const k of ['SystemRoot', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
    if (typeof process.env[k] === 'string') env[k] = process.env[k]
  }
  // 分支：DSH Desktop 用 Electron 运行时，process.execPath 指向 Electron 可执行文件；
  // 不设 ELECTRON_RUN_AS_NODE=1 时子进程会启动成第二个桌面应用而不是 Node，L0 直接失败。
  if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/**
 * 静态校验 L0 源码：行数/禁词/形状/原型链。安全执行在子进程（runL0）——这里只做快速拒绝第一层。
 * @returns {string} 规范化后的源码
 */
function validateL0Source(code) {
  const src = String(code ?? '').trim()
  if (!src) throw new Error('l0: code 为空')
  const lines = src.split(/\r?\n/).length
  if (lines > L0_MAX_LINES) throw new Error('l0: 代码超行数上限（' + lines + ' > ' + L0_MAX_LINES + '）')
  // 只扫真实代码 token（字符串/模板/正则/注释已掩掉）：避免 `"this is ok"` 误拒，也避免字符串里的 // 吞掉后续禁词
  const stripped = stripNonCode(src)
  for (const re of L0_FORBIDDEN_RE) {
    if (re.test(stripped)) throw new Error('l0: 禁止 token（确定性/安全约束）: ' + re.source)
  }
  const hasRun = /(?:^|\n)\s*function\s+run\s*\(/.test(stripped)
    || /\bconst\s+run\s*=\s*(?:\([^)]*\)|[\w$]+)\s*=>/.test(stripped)
    || /\bconst\s+run\s*=\s*function\s*\(/.test(stripped)
  if (!hasRun) throw new Error('l0: 需定义纯函数 run(input)（function run(input){...} 或 const run = (input) => ...）')
  // 原型链快速防御：禁 __proto__（constructor/this 等已由 L0_FORBIDDEN_RE 覆盖）
  if (/\b__proto__\b/.test(stripped)) throw new Error('l0: 禁止原型链访问')
  return src
}

/**
 * 兼容旧 API：静态校验后返回一个调用器；不再在宿主进程用 vm 编译/执行用户代码（node:vm 不是安全边界）。
 * 调用器委托给子进程隔离的 runL0；实际执行发生在带 --disallow-code-generation-from-strings 的独立进程。
 * @param {string} code
 * @returns {Function}
 */
export function compileL0(code) {
  const src = validateL0Source(code)
  return function isolatedL0Runner(input) { return runL0({ code: src }, input) }
}

/** JSON 安全判定：可序列化且非 undefined（undefined 顶层/循环引用/函数值均拒绝）。 */
export function jsonSafe(v) {
  if (v === undefined) return false
  try {
    const s = JSON.stringify(v)
    return typeof s === 'string'
  } catch {
    return false
  }
}

/**
 * 运行 L0 能力：静态校验 → **独立子进程**（严格 flag）双次全新 sandbox 执行 → 确定性一致 + JSON 安全。
 * 为什么是子进程：node:vm 不是安全边界（宿主对象注入/this.constructor.constructor 可逃逸到宿主 realm）；
 * 子进程 + --disallow-code-generation-from-strings + 无宿主对象注入 + 静态禁词共同构成安全边界。
 * @param {{code: string}} spec
 * @param {*} input JSON 值
 * @returns {*} 输出（JSON 安全）
 * @throws 编译失败/超时/不确定/不安全输出
 */
export function runL0(spec, input) {
  const src = validateL0Source(spec?.code)
  let inputJson
  try { inputJson = JSON.stringify(input) } catch { throw new Error('l0: 输入非 JSON 安全值（不可序列化/循环引用）') }
  const payload = { code: src, inputJson, hasInput: inputJson !== undefined }
  const result = spawnSync(process.execPath, ['--disallow-code-generation-from-strings', L0_RUNNER], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: L0_TIMEOUT_MS * 4 + 5000,
    maxBuffer: 16 * 1024 * 1024, windowsHide: true, env: l0ChildEnv()
  })
  if (result.error) throw new Error('l0: 沙箱进程执行失败——' + result.error.message)
  let parsed = null
  try { parsed = JSON.parse(String(result.stdout || '').trim()) } catch { /* 下面按异常处理 */ }
  if (!parsed) {
    const detail = String(result.stderr || '').trim()
    throw new Error(`l0: 沙箱进程返回异常（exit ${result.status ?? '?'}）${detail ? ': ' + detail.slice(0, 300) : ''}`)
  }
  if (!parsed.ok) throw new Error(parsed.error || 'l0: 沙箱拒绝执行')
  // 两次运行确定性校验（子进程内两次全新上下文；父进程比较规范 JSON）
  if (canonicalRecord(parsed.a) !== canonicalRecord(parsed.b)) {
    throw new Error('l0: 输出不确定（两次运行不一致——禁止随机/时间/外部副作用）')
  }
  return parsed.a
}

/**
 * 校验生成的候选代码（生成器产出 → 入库前必经）：
 * 样例校验（给定 sampleInput/sampleOutput，可选）+ output_schema Gate0 + 确定性/超时/禁词全部内建于 runL0/compileL0。
 * @returns {{output: *, latencyMs: number}}
 * @throws 校验失败（拒绝入库，绝不执行未验证代码）
 */
export function validateL0Candidate(candidate = {}) {
  const startedAt = Date.now()
  const spec = { code: candidate.code }
  const input = candidate.sampleInput !== undefined ? candidate.sampleInput : null
  const output = runL0(spec, input)
  if (candidate.sampleOutput !== undefined && candidate.sampleOutput !== null) {
    if (canonicalRecord(output) !== canonicalRecord(candidate.sampleOutput)) {
      throw new Error('l0: 样例校验失败（输出 ≠ 预期）——生成器产出不符合示例')
    }
  }
  if (candidate.outputSchema && typeof candidate.outputSchema === 'object') {
    const g = gate0Check(candidate.outputSchema, output)
    if (!g.ok) throw new Error('l0: 输出不符合声明 schema——' + g.violations.join('; '))
  }
  return { output, latencyMs: Date.now() - startedAt }
}

/** 剥离 Markdown 代码围栏（生成器常返回 ```js ... ```——纯代码提取，JSON 契约不解码）。 */
export function unwrapFence(s) {
  return String(s ?? '').replace(/^\s*\x60\x60\x60[\w-]*\s*\n?([\s\S]*?)\n?\x60\x60\x60\s*$/, '$1').trim()
}

/** 能力名 slug（id 生成：l0-<name 拼音/词元>）；重复名递增序号。 */
export function slugOf(name) {
  const n = String(name ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-+|-+$/g, '')
  return n ? n.slice(0, 32) : 'tool'
}

/** 词元化（关键词匹配用）：拉丁词（≥2）+ 中文连续段二元组——与偏好覆盖同族近似（无 embedding）。 */
export function termsOf(text) {
  const s = String(text ?? '').toLowerCase()
  const terms = new Set()
  for (const m of s.matchAll(/[a-z0-9]{2,}/g)) terms.add(m[0])
  for (const seg of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const t = seg[0]
    if (t.length === 1) { terms.add(t); continue }
    for (let i = 0; i + 1 < t.length; i++) terms.add(t.slice(i, i + 2))
  }
  return terms
}

/**
 * 关键词匹配停用词：泛词命中不得把专用能力匹配到任意统计/计算节点（实机：'统计'泛词让数组长度能力吃掉词频任务）。
 */
export const L0_STOPWORD_RE = /^(统计|计数|计算|数据|工具|任务|通用|长度|数量|分类|整理|处理|转换)$/

/**
 * 执行时先检查 L0 是否已存在：① node.l0 精确 id（含 name 别名）② name/description/keywords 词元覆盖 ≥ 阈值（泛词停用）。
 * @param {Array} list 能力数组 {id,name,description,keywords,disabled}
 * @param {object} node 节点（goal/taskType/capabilities/input/l0）
 * @returns {{spec: object, source: 'id'|'keyword', score?: number}|null}
 */
export function matchL0(list, node) {
  const arr = Array.isArray(list) ? list.filter((s) => s && !s.disabled) : []
  const l0 = node?.l0
  if (typeof l0 === 'string' && l0.trim() !== '') {
    const byId = arr.find((s) => s.id === l0.trim())
    if (byId) return { spec: byId, source: 'id' }
    const byName = arr.find((s) => String(s.name ?? '').trim() === l0.trim())
    if (byName) return { spec: byName, source: 'id' }
  }
  const text = [node?.goal, node?.taskType, ...(Array.isArray(node?.capabilities) ? node.capabilities : []), typeof node?.input === 'string' ? node.input : ''].filter(Boolean).join(' ').toLowerCase()
  if (!text.trim()) return null
  const textTerms = termsOf(text)
  let best = null
  let bestScore = 0
  let strong = null
  let strongScore = 0
  for (const s of arr) {
    // 名称/关键词子串命中（目标文本包含能力名或任一关键词）→ 强匹配（先查后建的主路径）
    // 泛词停用——过滤后的专用词才参与强匹配（防"统计"把数组能力拉到词频任务）；
    // 多能力竞争（如"去重列表"关键词"列表"与"列表计数"名称都命中）时取**更具体**者（命中词更长/名称命中优先），
    // 避免首个排序（uses 降序）抢占导致误命中。
    const specific = (arr) => (Array.isArray(arr) ? arr : []).filter((x) => !L0_STOPWORD_RE.test(String(x ?? '').trim()))
    const name = String(s.name ?? '').toLowerCase().trim()
    let sStrong = 0
    if (name.length >= 2 && !L0_STOPWORD_RE.test(name) && text.includes(name)) sStrong = 100 + name.length
    if (!sStrong) {
      const hitKw = specific(s.keywords).reduce((acc, k) => {
        const kk = String(k ?? '').trim().toLowerCase()
        return kk.length >= 2 && text.includes(kk) ? Math.max(acc, kk.length) : acc
      }, 0)
      if (hitKw > 0) sStrong = 50 + hitKw
    }
    if (sStrong > strongScore) { strongScore = sStrong; strong = s }
    const hay = [s.name, s.description, ...(Array.isArray(s.keywords) ? s.keywords : [])].filter(Boolean).join(' ').toLowerCase()
    const terms = new Set([...termsOf(hay)].filter((t) => !L0_STOPWORD_RE.test(t)))
    if (terms.size === 0) continue
    let hit = 0
    for (const t of terms) if (textTerms.has(t)) hit++
    const score = hit / terms.size
    if (score >= L0_MATCH_THRESHOLD && score > bestScore) { bestScore = score; best = s }
  }
  if (strong) return { spec: strong, source: 'keyword', score: 1 }
  return best ? { spec: best, source: 'keyword', score: Math.round(bestScore * 1000) / 1000 } : null
}

/** 能力摘要（列表/页面/报告通用）。 */
export function l0Summary(list) {
  const arr = Array.isArray(list) ? list : []
  const active = arr.filter((s) => !s.disabled)
  return {
    capabilities: active.length,
    total: arr.length,
    uses: active.reduce((s2, s) => s2 + (s.uses ?? 0), 0),
    savedCost: Math.round(active.reduce((s2, s) => s2 + (s.savedCost ?? 0), 0) * 1e6) / 1e6,
    versions: active.reduce((s2, s) => s2 + (s.version ?? 1), 0)
  }
}
