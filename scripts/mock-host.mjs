/**
 * **确定性 Mock 宿主**（零模型调用 / 零网络）：以脚本化产出替代真实 LLM 与子智能体，
 * 让 start → decompose → execute → 治理 → review → recover → policy → report 整条链可离线复跑。
 *
 * 用途：
 *  - 测试（test/mock-flow.test.js）：断言"该成功的成功、该失败的失败"，契约漂移即失败；
 *  - 场景脚本（scripts/mock-flow-scenario.mjs）：打印人可读的成功/失败场景矩阵。
 *
 * 核心能力是**按契约合成合法产出**：执行器提示词里带着节点 output_schema，mock 解析该 schema 并
 * 合成一个必然通过 Gate0 的值（含 `_selfcheck`），从而验证"契约 → 提示词 → 产出 → 键名归一 →
 * Gate0/自检 → attempts/KPI"整条链是通的；同时支持按目标注入各类畸变（非法 JSON / 漏必填 /
 * 丢证据 / 传输异常），用于验证失败路径与恢复链。
 * @module dsh-cortex/scripts/mock-host
 */

/** 规划子 Agent 的默认拆解结果（三个叶子：抽取 + 摘要 + 评估）。 */
export const DEFAULT_PLAN = [
  { goal: '拆分子任务一', task_type: 'structured_extraction', capability: ['structured_extraction'], output_schema: { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }, quality_target: 0.8 },
  { goal: '拆分子任务二', task_type: 'summarization', capability: ['summarization'], output_schema: { type: 'object', additionalProperties: false, properties: { summary: { type: 'string' } }, required: ['summary'] }, quality_target: 0.8 },
  { goal: '拆分子任务三', task_type: 'evaluation', capability: ['evaluation'], output_schema: { type: 'object', additionalProperties: false, properties: { verdict: { type: 'string' } }, required: ['verdict'] }, quality_target: 0.8 }
]

/**
 * 按 schema 合成一个"必然通过 Gate0"的值：object 逐声明键填充、array 按 items 造一条、
 * number 取 schema.min、enum 取首项；字符串兜底 'mock'。
 * 特例：**跳过 `artifacts`**——产物要过魔数与存在性校验，凭空造路径只会让节点因产物非法而失败
 * （mock 的价值是验证契约，不是伪造文件）。
 */
export function synthesizeForSchema(schema) {
  if (!schema || typeof schema !== 'object') return 'mock'
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return schema.enum[0]
  const type = schema.type ?? (schema.properties ? 'object' : null)
  if (type === 'object' || schema.properties) {
    const out = {}
    for (const [k, v] of Object.entries(schema.properties ?? {})) {
      if (k === 'artifacts') continue
      out[k] = synthesizeForSchema(v)
    }
    return out
  }
  if (type === 'array') {
    const n = Math.max(1, Number(schema.minItems) || 1)
    return Array.from({ length: n }, () => synthesizeForSchema(schema.items ?? { type: 'string' }))
  }
  if (type === 'integer' || type === 'number') return Number.isFinite(Number(schema.min)) ? Number(schema.min) : 1
  if (type === 'boolean') return true
  return 'mock'
}

/** 从执行器提示词里取出声明的输出契约（"Output schema" 之后的第一个配平 JSON 对象）。 */
export function extractSchemaFromPrompt(prompt) {
  const text = String(prompt ?? '')
  const marker = text.indexOf('Output schema')
  const from = marker >= 0 ? marker : 0
  const start = text.indexOf('{', from)
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; continue }
    if (c === '{') depth++
    else if (c === '}') {
      depth--
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)) } catch { return null }
      }
    }
  }
  return null
}

/**
 * 构造 Mock 宿主（Cordis ctx 最小面：llm + subagents + tools）。
 * @param {object} [options]
 *  - `inject`: { '<提示词子串>': { mode, times? } }；mode ∈ ok|empty|invalid-json|wrong-keys|
 *    missing-required|drop-evidence|throw；times 缺省 = 无限（配 times:1 即"先坏一次再放行"，用于验证恢复链）
 *  - `plan`: 规划子 Agent 返回的子任务列表（缺省 DEFAULT_PLAN）
 *  - `usage`: 假 token usage（令成本核算非零）
 *  - `subagent`: 'ok' | 'empty' | 'error'（agent 路径的子智能体形态）
 * @returns {{ctx:object, calls:{llm:Array,spawn:Array,prompts:Array}, used:Map<string,number>}}
 */
export function makeMockHost(options = {}) {
  const calls = { llm: [], spawn: [], prompts: [] }
  const used = new Map()
  const usage = options.usage ?? { inputTokens: 320, outputTokens: 128, cacheReadTokens: 0, cacheWriteTokens: 0 }

  /** 注入决策：命中注入表且额度未用尽 → 返回畸变模式（用于"首轮失败、后续放行"）。 */
  const modeFor = (text) => {
    for (const [needle, spec] of Object.entries(options.inject ?? {})) {
      if (!String(text).includes(needle)) continue
      const n = used.get(needle) ?? 0
      const times = Number.isFinite(spec.times) ? spec.times : Infinity
      if (n >= times) continue
      used.set(needle, n + 1)
      return spec.mode
    }
    return 'ok'
  }

  /** 提示词 → 产出文本（确定性）：覆盖规划 / 评审 / 红队 / 聚合 / 执行器五类调用。 */
  const respond = (prompt) => {
    const text = String(prompt ?? '')
    if (text.includes('You are the planning sub-agent of a task orchestration engine')) {
      return JSON.stringify({ children: options.plan ?? DEFAULT_PLAN })
    }
    if (text.includes('acceptance review sub-agent')) {
      // 只认快照里真正的节点 id（形如 T0.1）——提示词模板里也有 `"node_id":"..."` 字面量，
      // 不过滤会把占位符当成节点 id → 评审找不到节点 → 任务被判失败
      const ids = [...new Set([...text.matchAll(/"node_id":"(T[0-9.]*)"/g)].map((m) => m[1]))]
      return JSON.stringify({ decisions: ids.map((id) => ({ node_id: id, status: 'complete', reason_code: 'mock-pass', next_action: 'accept', confidence: 0.95 })) })
    }
    if (text.includes('red-team / devil')) {
      return JSON.stringify({ verdict: 'pass', confidence: 1, challenges: [] })
    }
    // Gate2 评估器：7 维评分必须"有值且达标"，否则治理会按 safety/groundedness/format 硬失败否决
    // （mock 的价值在于让链路可判定，因此这里给出明确的达标评分，而不是让评估器回一个无法解析的形状）
    if (text.includes('You are a quality evaluator')) {
      return JSON.stringify({ correctness: 0.95, completeness: 0.95, instruction_following: 0.95, consistency: 0.95, groundedness: 0.95, format_validity: 0.95, safety: 0.95 })
    }
    const mode = modeFor(text)
    if (mode === 'throw') return { __mockThrow: 'mock transport failure' }
    // 瞬时故障（超时/限流类）：用于验证"瞬时失败 → 同模型重试"的恢复快路径
    if (mode === 'transient') return { __mockThrow: 'mock timeout (transient)' }
    if (mode === 'empty') return ''
    if (mode === 'invalid-json') return 'this is not a JSON object'
    const schema = extractSchemaFromPrompt(prompt)
    if (text.includes('You are an aggregator')) {
      return JSON.stringify(schema ? synthesizeForSchema(schema) : { result: 'mock-merged', summary: 'mock aggregate' })
    }
    if (!schema) return JSON.stringify({ result: 'mock', summary: 'mock (no schema declared)' })
    if (mode === 'wrong-keys') return JSON.stringify({ unknown_field: 'x', _selfcheck: { completed: ['mock'], missing: [], confidence: 0.9, evidence: 'mock' } })
    const value = synthesizeForSchema(schema)
    if (mode === 'missing-required') {
      const req = (schema.required ?? []).filter((k) => k !== '_selfcheck')
      if (req.length > 0) delete value[req[0]]
    }
    // drop-evidence：丢掉**非必需**的数组型声明键——Gate0 仍通过，但治理必查项缺失 → 触发否决
    if (mode === 'drop-evidence') {
      for (const [k, v] of Object.entries(schema.properties ?? {})) {
        if (k === '_selfcheck' || v?.type !== 'array') continue
        if ((schema.required ?? []).includes(k)) continue
        delete value[k]
        break
      }
    }
    return JSON.stringify(value)
  }

  const llm = {
    stream(spec) {
      const prompt = (spec?.messages ?? []).map((m) => (m.content ?? []).map((b) => b?.text ?? '').join('')).join('\n')
      calls.llm.push({ prompt, model: spec?.model, provider: spec?.provider, maxTokens: spec?.maxTokens })
      calls.prompts.push(prompt)
      const payload = respond(prompt)
      return (async function* stream() {
        if (payload && payload.__mockThrow) throw new Error(payload.__mockThrow)
        if (payload !== '') yield { type: 'text-delta', text: payload }
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: 'completed' }
      })()
    }
  }

  // 0.2.x 子代理接缝：startActivation({provider,label,request,signal,delivery}) →
  // {childId, result, dispose}；旧的一次性 start('spawn', spec) 已移除，故 mock 也按新接缝模拟
  // （调用方经 lib/engine/subagent-bridge.js 访问，spec.request 即旧 spec 的载荷）。
  const subagents = {
    async startActivation(spec) {
      const prompt = (spec?.request?.prompt ?? []).map((b) => b?.text ?? '').join('')
      calls.spawn.push({ kind: spec?.provider ?? 'spawn', prompt, spec: spec?.request ?? {}, label: spec?.label })
      const shape = options.subagent ?? 'ok'
      const output = shape === 'error'
        ? []
        : shape === 'empty'
          ? [{ type: 'text', text: '' }]
          : [{ type: 'text', text: respond(prompt) }]
      return {
        childId: 'mock-run',
        result: Promise.resolve({ stopReason: shape === 'error' ? 'error' : 'completed', output, diagnostic: shape === 'error' ? 'mock subagent error' : null }),
        dispose: async () => {}
      }
    },
    // 0.2.x continuable 续轮/精确释放（旧 followup/drainContinuableChildren 已移除）
    async sendMessage() { return 'mock-message' },
    async drainChildren() {}
  }

  const registeredTools = []
  const registeredCommands = []
  const ctx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'subagents') return subagents
      // DSH 0.3 移除了 schemas()：同时提供 getAll()（root 条目）与旧 schemas()，兼容层两者都能读
      if (name === 'tools') return { schemas: () => registeredTools, getAll: () => registeredTools }
      // live Agent 读面：桥接层用它取子会话 session（用量/投影采集与旧 localAgent.session 等价）
      if (name === 'agents') return { get: () => ({ status: 'idle', session: { events: [{ type: 'assistant/message', data: { usage } }] } }) }
      return undefined
    }
  }
  // 插件面（options.pluginSurface）：注册 tools/commands 与最小 effect —— 让 mock 宿主也能承载插件
  // apply()，从而经 **工具面** 驱动完整流程（含 A 侧调用记账与工具渲染），而不是只调 service。
  if (options.pluginSurface === true) {
    ctx.tools = {
      register(definition) {
        registeredTools.push(definition)
        return () => { const i = registeredTools.indexOf(definition); if (i >= 0) registeredTools.splice(i, 1) }
      }
    }
    ctx.commands = {
      register(command) {
        registeredCommands.push(command)
        return () => { const i = registeredCommands.indexOf(command); if (i >= 0) registeredCommands.splice(i, 1) }
      }
    }
    // Cordis ctx.effect 最小模拟：立即运行生成器并收集 disposer（与 load.test.js 同形）
    ctx.effect = (generator) => {
      const iterator = generator()
      const disposers = []
      let step = iterator.next()
      while (!step.done) {
        if (typeof step.value === 'function') disposers.push(step.value)
        step = iterator.next()
      }
      return { dispose: () => { for (const d of disposers) { try { d() } catch { /* 忽略 */ } } } }
    }
    ctx._tools = registeredTools
    ctx._commands = registeredCommands
  }
  return { ctx, calls, used }
}
