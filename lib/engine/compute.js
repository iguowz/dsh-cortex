/**
 * L0 确定性计算引擎（对齐 V8.0 §5.1：L0 档=确定性工具（规则/代码/计算））。
 * 统计/计数/聚合绝不交给模型（模型计数漂移——实机 mt5l4a1f 证实：repeat_vote=3 consensus 0.34 → arbitrate，
 * 最强模型 3 轮也不一致）；本模块用纯函数确定性计算：零模型调用、零成本、零延迟、可重放。
 *
 * 语义：模型只做"提取记录"（语义职责），计数/聚合由本引擎完成——
 *   提取轮 → mergeRecords（多数决合并）→ computeStats（确定性统计）→ Gate0 校验。
 *
 * 纯函数（无 IO/无随机），输入输出均为 JSON 安全值；规格非法 → throw（调用方转 failed 节点留痕）。
 * @module dsh-cortex/compute
 */

/** 记录数上限（防御：超限明确报错，不做静默截断）。 */
export const MAX_COMPUTE_RECORDS = 100000

/** 数值 op 白名单（对记录字段取值；非法 op 确定性拒绝）。 */
export const NUMERIC_OPS = new Set(['sum', 'avg', 'min', 'max', 'median', 'percentile', 'mode'])

/** 顶层 op 白名单。 */
export const ALL_OPS = new Set([
  'count', 'count_distinct',
  'char_count', 'word_count', 'line_count', 'term_frequency',
  ...NUMERIC_OPS,
  'top', 'group_by', 'ratio', 'percentage'
])

/** 契约键 ↔ 引擎 stats 键的比较口径（小写 + 去非字母；`count_distinct` ≡ `countDistinct` ≡ `countdistinct`）。 */
export function statKeyNorm(key) {
  return String(key ?? '').toLowerCase().replace(/[^a-z]/g, '')
}

/** 从引擎 stats 中取与契约键同名的真实键（归一化比较）——同名 op 结果优先，别名映射次之。 */
export function statsKeyFor(stats, key) {
  if (!stats || typeof stats !== 'object') return null
  const want = statKeyNorm(key)
  if (want === '') return null
  for (const k of Object.keys(stats)) if (statKeyNorm(k) === want) return k
  return null
}

/**
 * 该节点引擎**实际会计算**的 op 名集合（归一化）：显式 compute_spec 权威，缺省按 goal 推断。
 * 契约键可满足性的判据——schema 声明了规格里没有的 op（如未声明 group_by 却要求分组键）时，
 * 引擎不会产出该键，必须提前判定"不可满足"（走执行器通道），而不是执行时 Gate0 必挂。
 * @param {object} node 任务节点
 * @returns {Set<string>} 归一化 op 名集合
 */
export function engineOpsOf(node) {
  const spec = node?.compute_spec && typeof node.compute_spec === 'object' ? node.compute_spec : inferComputeSpec(node?.goal ?? '')
  const names = new Set()
  const addOp = (o) => {
    if (!o || typeof o !== 'object') return
    // group_by 两种写法：显式 {op:'group_by',...} 与旧形态 {field, ops:[子统计]}（computeStats 视其为单一分组规格）
    if (o.op === 'group_by' || (o.op === undefined && o.field !== undefined && Array.isArray(o.ops))) names.add('group_by')
    else if (o.op !== undefined) names.add(String(o.op))
    // 子 op / 多 op 容器一并展开：group_by 的 ops 是子统计，顶层 {ops:[...]} 是 op 列表
    if (Array.isArray(o.ops)) for (const sub of o.ops) addOp(sub)
  }
  addOp(spec)
  return new Set([...names].map(statKeyNorm))
}

/** 记录规范化：稳定 JSON 序列化（键排序）——多数决/一致性比对的前提（与提取顺序无关）。 */
export function canonicalRecord(value) {
  if (value === null || typeof value !== 'object') {
    // 原始值（字符串/数字）：原样规范化（数字按字符串归一化，1 与 "1" 视为不同——诚实保留）
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalRecord).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalRecord(value[k])).join(',') + '}'
}

/**
 * 输入归一化：数组 | {records|items|data: [...]} | 文本（JSON 解析失败/纯字符串）。
 * @returns {{records: Array|null, text: string|null}}
 * @throws 无法用于计算的输入（对象但无数组/records → 明确报错）
 */
export function normalizeComputeInput(input) {
  let v = input
  if (typeof input === 'string') {
    const t = input.trim()
    if (t.length > 0 && (t.startsWith('[') || t.startsWith('{'))) {
      try { v = JSON.parse(t) } catch { v = input } // 非 JSON 文本 → 文本模式
    } else {
      v = input // 文本模式
    }
  }
  if (Array.isArray(v)) {
    if (v.length > MAX_COMPUTE_RECORDS) throw new Error(`compute: 记录数 ${v.length} 超过上限 ${MAX_COMPUTE_RECORDS}`)
    return { records: v, text: null }
  }
  if (v && typeof v === 'object') {
    for (const k of ['records', 'items', 'data']) {
      if (Array.isArray(v[k])) {
        if (v[k].length > MAX_COMPUTE_RECORDS) throw new Error(`compute: 记录数 ${v[k].length} 超过上限 ${MAX_COMPUTE_RECORDS}`)
        return { records: v[k], text: null }
      }
    }
    throw new Error('compute: 输入对象未包含数组（records/items/data）——需模型先提取记录或提供数组输入')
  }
  return { records: null, text: String(v ?? '') }
}

/** 取记录字段值：对象属性；缺失/undefined → undefined（跳过信号）。 */
function fieldValue(record, field) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return undefined
  if (!field || field === '*') return record
  return record[field]
}

/** 数值化：真数字或可解析数字字符串；NaN/非有限 → null（跳过并计入 skipped）。 */
function numericOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v)
  return null
}

/** 数字格式化：整数原样；小数 round6（确定性输出，无浮点尾巴）。 */
export function roundN(v) {
  if (!Number.isFinite(v)) return v
  return Number.isInteger(v) ? v : Math.round(v * 1e6) / 1e6
}

/** 文本获取：records 非空 → 逐条拼接（对象取其规范化 JSON）；否则用纯文本。 */
function textOf({ records, text }) {
  if (records && records.length > 0) {
    return records.map((r) => (typeof r === 'string' ? r : canonicalRecord(r))).join('\n')
  }
  return text ?? ''
}

/** 词元化：词/数字/中日韩连续段（与统计无关的纯函数）。 */
export function tokensOf(text) {
  return String(text ?? '').match(/[\p{L}\p{N}_]+/gu) ?? []
}

/**
 * 单 op 计算（确定性）。
 * @param {object} op {op, field?, value?, valueField?, k?, p?}
 * @param {{records: Array|null, text: string|null}} input
 * @returns {{value: any, skipped?: number}}
 */
function applyOp(op, input) {
  const name = String(op?.op ?? '')
  if (!ALL_OPS.has(name)) throw new Error(`compute: 未知 op "${name}"（白名单: ${[...ALL_OPS].join(',')}）`)
  const { records, text } = input
  const arr = records ?? []
  switch (name) {
    case 'count':
      if (records === null) throw new Error('compute: count 需要数组/records 输入（文本请用 char_count/word_count/line_count）')
      return { value: arr.length }
    case 'count_distinct': {
      if (records === null) throw new Error('compute: count_distinct 需要数组/records 输入')
      const seen = new Set()
      let skipped = 0
      for (const r of arr) {
        const v = fieldValue(r, op.field)
        if (v === undefined) { skipped++; continue }
        seen.add(typeof v === 'object' ? canonicalRecord(v) : String(v))
      }
      return { value: seen.size, skipped }
    }
    case 'char_count': {
      return { value: textOf(input).length }
    }
    case 'word_count': {
      return { value: tokensOf(textOf(input)).length }
    }
    case 'line_count': {
      return { value: textOf(input).split(/\r?\n/).filter((l) => l.trim() !== '').length }
    }
    case 'term_frequency': {
      const k = Math.max(1, Math.min(Number(op.k) || 10, 100))
      const freqs = new Map()
      for (const t of tokensOf(textOf(input))) freqs.set(t, (freqs.get(t) ?? 0) + 1)
      return {
        value: [...freqs.entries()]
          .map(([term, count]) => ({ term, count }))
          .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term))
          .slice(0, k)
      }
    }
    case 'sum':
    case 'avg':
    case 'min':
    case 'max':
    case 'median':
    case 'percentile':
    case 'mode': {
      if (records === null || arr.length === 0) throw new Error(`compute: ${name} 需要记录（提取为空——先确保模型提取到 records）`)
      const vals = []
      let skipped = 0
      for (const r of arr) {
        const v = numericOf(fieldValue(r, op.field))
        if (v === null) { skipped++; continue }
        vals.push(v)
      }
      if (vals.length === 0) return { value: null, skipped: Math.max(0, skipped) }
      let value
      if (name === 'sum') value = roundN(vals.reduce((s, v) => s + v, 0))
      else if (name === 'avg') value = roundN(vals.reduce((s, v) => s + v, 0) / vals.length)
      else if (name === 'min') value = roundN(Math.min(...vals))
      else if (name === 'max') value = roundN(Math.max(...vals))
      else if (name === 'median') {
        const s = [...vals].sort((a, b) => a - b)
        const m = Math.floor(s.length / 2)
        value = roundN(s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2)
      } else if (name === 'percentile') {
        const p = Math.max(0, Math.min(1, Number(op.p ?? 0.9)))
        const s = [...vals].sort((a, b) => a - b)
        const idx = Math.min(s.length - 1, Math.floor(p * (s.length - 1))) // 最近秩
        value = roundN(s[idx])
      } else { // mode
        const freqs = new Map()
        for (const v of vals) freqs.set(v, (freqs.get(v) ?? 0) + 1)
        let best = null
        for (const [v, c] of freqs) if (best === null || c > best[1] || (c === best[1] && v < best[0])) best = [v, c]
        value = best[0]
      }
      return { value, skipped }
    }
    case 'top': {
      if (records === null) throw new Error('compute: top 需要数组/records 输入')
      const k = Math.max(1, Math.min(Number(op.k) || 5, 100))
      const vf = op.valueField !== undefined && op.valueField !== null ? String(op.valueField) : null // 显式 valueField 才累计 sum/avg（无字段不臆造 0）
      const groups = new Map()
      for (const r of arr) {
        const v = fieldValue(r, op.field)
        if (v === undefined) continue
        const key = typeof v === 'object' ? canonicalRecord(v) : String(v)
        const g = groups.get(key) ?? { key, label: v, count: 0, sum: 0 }
        g.count += 1
        if (vf !== null) {
          const nv = numericOf(fieldValue(r, vf))
          if (nv !== null) g.sum += nv
        }
        groups.set(key, g)
      }
      const by = String(op.by ?? 'count')
      if (!['count', 'sum', 'avg'].includes(by)) throw new Error(`compute: top by 非法（${by}）——仅 count|sum|avg`)
      return {
        value: [...groups.values()]
          .map((g) => {
            const row = { value: g.label, count: g.count }
            if (vf !== null) { row.sum = roundN(g.sum); row.avg = roundN(g.sum / g.count) }
            return row
          })
          .sort((a, b) => (by === 'count' ? b.count - a.count : by === 'sum' ? b.sum - a.sum : b.avg - a.avg) || String(a.value).localeCompare(String(b.value)))
          .slice(0, k)
      }
    }
    case 'group_by': {
      if (records === null) throw new Error('compute: group_by 需要数组/records 输入')
      const groups = new Map()
      const order = []
      for (const r of arr) {
        const v = fieldValue(r, op.field)
        const key = v === undefined ? '__missing__' : (typeof v === 'object' ? canonicalRecord(v) : String(v))
        if (!groups.has(key)) { groups.set(key, []); order.push(key) }
        groups.get(key).push(r)
      }
      const subOps = Array.isArray(op.ops) ? op.ops : [{ op: 'count' }]
      const rows = order.map((key) => {
        const g = groups.get(key)
        const stats = {}
        let skipped = 0
        for (const sub of subOps) {
          const r = applyOp({ ...sub, op: sub.op === 'count' ? 'count' : sub.op }, { records: g, text: null })
          stats[String(sub.op)] = r.value
          skipped += r.skipped ?? 0
        }
        return {
          key: key === '__missing__' ? null : (g[0] !== null && typeof g[0] === 'object' ? fieldValue(g[0], op.field) : g[0]),
          count: g.length,
          stats,
          skipped
        }
      })
      return { value: rows }
    }
    case 'ratio':
    case 'percentage': {
      if (records === null) throw new Error(`compute: ${name} 需要数组/records 输入`)
      const defined = arr.filter((r) => fieldValue(r, op.field) !== undefined)
      const numerator = defined.filter((r) => String(fieldValue(r, op.field)) === String(op.value)).length
      const ratioValue = defined.length > 0 ? roundN(numerator / defined.length) : 0
      return { value: name === 'percentage' ? roundN(ratioValue * 100) : ratioValue, skipped: arr.length - defined.length }
    }
    default:
      throw new Error(`compute: 未知 op "${name}"`)
  }
}

/**
 * 确定性统计入口。
 * @param {object} spec {op} | {ops:[...]} |（group_by 形态：{field, ops:[...]}）
 * @param {*} input 数组 | {records|items|data:[...]} | 文本
 * @returns {{stats: object, records: number, rows?: Array, skipped?: number, ops: string[]}}
 */
export function computeStats(spec, input) {
  const s = spec ?? {}
  const normalized = normalizeComputeInput(input)
  // group_by 形态（{field, ops:[...]} 或 {op:"group_by",...}）与顶层多 op（{ops:[...]}）区分：
  // 前者是单一分组规格（其内部 ops 是子 op），后者的 ops 才是顶层 op 列表
  const isGroupBy = s.op === 'group_by' || (s.op === undefined && s.field !== undefined && Array.isArray(s.ops))
  const ops = isGroupBy ? [s] : (Array.isArray(s.ops) ? s.ops : [s])
  if (ops.length === 0) throw new Error('compute: 未提供任何 op（spec={op:"count"} 或 {ops:[...]}）')
  const stats = {}
  let skipped = 0
  let rows = null
  for (const op of ops) {
    if (op.op === 'group_by' || (op.op === undefined && op.field !== undefined)) {
      const r = applyOp({ ...op, op: 'group_by' }, normalized)
      stats.group_by = r.value
      rows = r.value
      skipped += r.skipped ?? 0
    } else {
      const r = applyOp(op, normalized)
      stats[String(op.op ?? '')] = r.value
      skipped += r.skipped ?? 0
    }
  }
  const out = {
    stats,
    records: normalized.records ? normalized.records.length : (normalized.text ? 1 : 0),
    ops: ops.map((o) => String(o.op ?? 'group_by'))
  }
  if (rows !== null) out.rows = rows
  if (skipped > 0) out.skipped = skipped
  return out
}

/**
 * 记录多数决合并：多轮提取 → 每轮记录规范化 → 出现轮数 ≥ ceil(N/2) 的纳入。
 * 与提取轮数/顺序无关（确定性：轮序重排结果不变）。
 * @param {Array<Array>} roundRecords 每轮提取的记录数组
 * @returns {{records: Array, support: object, rounds: number}}
 */
export function mergeRecords(roundRecords) {
  const rounds = Array.isArray(roundRecords) ? roundRecords.filter((r) => Array.isArray(r)) : []
  const n = Math.max(1, rounds.length)
  const threshold = Math.floor(n / 2) + 1 // 严格多数门槛（n=2 时须双轮一致；平票不入——无歧义）
  const votes = new Map()
  for (const list of rounds) {
    // 分支：同一轮内同 record 重复出现只算该轮一票；旧实现逐条 count++，
    // 一轮自重复就能跨过 ceil(N/2) 门槛，伪造“多轮多数决”。
    const seen = new Set()
    for (const r of list) {
      const key = canonicalRecord(r)
      if (seen.has(key)) continue
      seen.add(key)
      if (!votes.has(key)) votes.set(key, { value: r, count: 0 })
      votes.get(key).count += 1
    }
  }
  const support = {}
  const records = []
  for (const [key, v] of votes) {
    if (v.count < threshold) continue
    records.push(v.value)
    support[key] = v.count
  }
  return { records, support, rounds: rounds.length }
}

/** 两轮提取记录是否一致（早停判定：规范化集合相等——顺序无关）。 */
export function recordsAgree(a, b) {
  const ka = (Array.isArray(a) ? a : []).map(canonicalRecord).sort()
  const kb = (Array.isArray(b) ? b : []).map(canonicalRecord).sort()
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i++) if (ka[i] !== kb[i]) return false
  return true
}

/** 词元键（记录对象中哪个字段的字符串值是词本体）。 */
const WORD_KEYS = new Set(['w', 'term', 'word', 'name', 'key', 'value', 'token', '词', '词语'])
/** 计数/频次键（模型把出现次数作为属性标注时——其数值 = 该词元的出现倍率）。 */
const COUNT_KEYS = new Set(['count', 'frequency', 'freq', 'times', 'occurrence', 'occurrences', 'number', 'n', 'quantity', '次数', '出现次数', '频次'])

/**
 * 词频类统计的记录归一化：无论模型把提取做成字符串词元、{\"w\":词}、
 * 还是偷懒输出 {term:…,count:…} 预统计形状（并常把重复词**去重**）——**扁平化为带倍率的词元数组**：
 *  - 词元：优先 WORD_KEYS 字段的字符串值，否则第一个字符串值；嵌套对象递归展开；
 *  - 倍率：COUNT_KEYS 字段的数值（≥1，上限 1000）——模型标注的出现次数保留为复录倍率
 *    （如 {term:'风险',count:4} → 风险×4），词频确定性且不失真；无计数标注 → 1 次/条。
 * 引擎再对词元数组做确定性词频聚合——统计口径与模型输出形态彻底解耦。
 * @param {Array} records 提取轮合并后的记录
 * @returns {string[]} 带倍率的纯词元数组
 */
export function wordsFromRecords(records) {
  const words = []
  for (const [word, multi] of iterateWords(records)) {
    for (let i = 0; i < multi; i++) words.push(word)
  }
  return words
}

/** 词元归一化（迭代器实现）：逐条产出 [词, 倍率]——数组版与计数版共用同一口径，杜绝两处漂移。 */
function* iterateWords(records) {
  for (const r of Array.isArray(records) ? records : []) {
    if (typeof r === 'string') { if (r.trim() !== '') yield [r, 1]; continue }
    if (r === null || typeof r !== 'object' || Array.isArray(r)) continue
    const entries = Object.entries(r)
    let word = null
    let multi = 1
    for (const [k, v] of entries) {
      if (typeof v === 'string' && v.trim() !== '') {
        // 词元键优先（覆盖首个字符串值）；其它字符串值作词元候选（note 等噪声字段在无词元键时兜底）
        if (word === null || WORD_KEYS.has(String(k).toLowerCase())) word = v
      } else if (COUNT_KEYS.has(String(k).toLowerCase()) && typeof v === 'number' && Number.isFinite(v) && v >= 1) {
        multi = Math.min(Math.round(v), 1000) // 倍率上限（防模型乱标超大计数）
      }
    }
    if (word !== null) {
      yield [word, multi]
    } else {
      // 无词元键也无字符串值：递归展开嵌套对象（如 {meta:{w:'整改'}}）
      for (const v of Object.values(r)) if (v && typeof v === 'object' && !Array.isArray(v)) yield* iterateWords([v])
    }
  }
}

/** 统计节点判定：type==='compute' 或 统计模式命中（goal/taskType/capability/input 关键字）。 */
export function statisticsNode(node) {
  if (node?.type === 'compute') return true
  const src = [
    String(node?.taskType ?? ''), ...(Array.isArray(node?.capabilities) ? node.capabilities : []),
    String(node?.goal ?? ''),
    typeof node?.input === 'string' ? node.input : JSON.stringify(node?.input ?? '')
  ].join(' ').toLowerCase()
  // 注意词边界：ratio 会误中 "generation/creation"（e-r-a-t-i-o）——`\bratio\b` 必须带边界
  return /统计|计数|数量|比例|百分比|占比|求和|平均值|均值|词频|字数|词数|行数|频次|频率|出现次数|distribution|frequency|percentage|percent|\bratio\b|occurrence|\bcount\b|\btotal\b|aggregate|\bsum\b|average/.test(src)
}

/**
 * 从 goal 推断计算规格：缺省 count；命中模式 → 对应 op。
 * 与 op 白名单一致；可被 compute_spec 显式覆盖。
 */
export function inferComputeSpec(goal) {
  const g = String(goal ?? '').toLowerCase()
  const s = []
  const has = (re) => re.test(g)
  // 自动推断保持最小&无歧义集合：词频/sum/avg/min/max/median 语义明确；count 兜底。
  // percentage/top/group_by 需要字段或值上下文 → 由 compute_spec 显式声明（避免推断出错误零值/无字段 top）。
  if (has(/词频|频率|frequency|出现次数|频次/)) s.push({ op: 'term_frequency', k: 10 })
  // 文本规模类——字数/词数/行数映射文本 op（源文本直接确定性统计，不依赖提取）
  if (has(/行数|line_count|lines/)) s.push({ op: 'line_count' })
  if (has(/词数|单词数|word_count|words/)) s.push({ op: 'word_count' })
  if (has(/字数|字符数|char_count|字符总量/) && !has(/词数|word/)) s.push({ op: 'char_count' })
  if (has(/平均|平均值|均值|avg|average/)) s.push({ op: 'avg' })
  if (has(/求和|总和|总计|sum|total/)) s.push({ op: 'sum' })
  if (has(/中位数|median/)) s.push({ op: 'median' })
  if (has(/最大值|max/)) s.push({ op: 'max' })
  if (has(/最小值|min/)) s.push({ op: 'min' })
  if (s.length === 0) s.push({ op: 'count' })
  return { ops: s }
}

/** 统计规格键名 → op 映射（output_schema 契约映射；未映射键不编造——调用方 Gate0 拒绝）。 */
export function schemaKeyToOp(key) {
  const k = String(key ?? '').toLowerCase().replace(/[^a-z]/g, '')
  // 排行形状（{ranking:[{term,count}]}——引擎 term_frequency 行与 schema 项同构）
  if (k === 'ranking' || k === 'rank' || k === 'termfrequency' || k === 'words' || k === 'frequencylist') return { op: 'term_frequency' }
  if (k === 'count' || k === 'total' || k === 'frequency') return { op: 'count' }
  if (k === 'sum' || k === 'totalamount' || k === 'grandtotal') return { op: 'sum' }
  if (k === 'avg' || k === 'average' || k === 'mean') return { op: 'avg' }
  if (k === 'min' || k === 'minimum') return { op: 'min' }
  if (k === 'max' || k === 'maximum') return { op: 'max' }
  if (k === 'median') return { op: 'median' }
  if (k === 'percentage' || k === 'percent' || k === 'ratio' || k === 'share') return { op: 'percentage' }
  // 去重计数别名补全：`count_distinct` 归一化后是 countdistinct（此前只列 distinct/unique →
  // 规划器写 count_distinct 键被判"无法确定性计算"，即便 compute.ops 已声明同名 op 且引擎已算对）
  if (k === 'distinct' || k === 'unique' || k === 'countdistinct' || k === 'distinctcount' || k === 'uniquecount') return { op: 'count_distinct' }
  // 文本计量键——computeStats 已支持 char_count/word_count/line_count，但 schema 键映射缺失
  // （schemaKeyToOp 未列出）→ 带 output_schema 的 compute 节点声明 word_count/char_count/line_count 时被
  // 判为"无法确定性计算"（unmapped + additionalProperties:false → gate0 fail），即便引擎已算对。
  // 注：`words` 已在上面映射为 term_frequency（排行形状），此处不再重复（同名分支不可达）。
  if (k === 'wordcount') return { op: 'word_count' }
  if (k === 'charcount' || k === 'chars' || k === 'characters' || k === 'length') return { op: 'char_count' }
  if (k === 'linecount' || k === 'lines') return { op: 'line_count' }
  return null
}
