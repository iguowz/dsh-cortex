/**
 * 执行器：把叶子节点路由结果实化为「B/C 子智能体」执行。
 * 引入 quality.gate0Check 做确定性门控（Gate 0，纯代码执行）。
 *
 * 实现要点（与需求文档 4.4/4.5 一致）：
 *  - Agent 不绑定固定模型：每个节点执行时由动态路由选定 provider/model；
 *  - 执行器 = DSH spawn 子智能体（零父上下文、一次会话），
 *    agentOptions {provider, model, maxTokens}（模型 → 执行资源）；
 *  - output schema：由 prompt 约定 JSON 契约并在引擎侧 Gate0 校验；DSH 0.4 已移除子代理 outputSchema
 *    请求字段，结构化结果统一从子代理最终 output 文本解析，不依赖宿主捕获通道；
 *  - 工具面：默认只读工具集（read/glob/grep/read_image），可由节点 tool_allow 覆写——
 *    DSH 0.2.x 的子代理接缝（startActivation）不再接受 toolFilter 参数（子代理工具面改由
 *    宿主 preset 决定），故白/黑名单只作为提示词约束 + agentPreset 选择依据传给子代理，
 *    真正的硬隔离由宿主 preset（config.executorAgentPreset）承担；
 *  - maxDepth = 当前深度 + 1：执行器不能再派生子智能体（递归安全）；
 *  - 成本核算：从子智能体 session 的 assistant/message.usage 精确采集 token
 *    （TokenUsage：billed input = inputTokens + cacheReadTokens + cacheWriteTokens），
 *    按模型注册表单价计算 —— 真实计价而非估算。
 *  - 缓存：L1 Exact（同 nodeId 同 key 直接回放）+ L3 Component（跨任务复用中间产物）。
 *
 * 本模块对 @deepseek-ai/* 采用动态 import：让引擎保持纯 Node 可测，
 * 同时宿主 Loader 在 apply 时解析裸包名（与 dsh-tssdp 相同部署形态）。
 * @module dsh-cortex/executor
 */

import { gate0Check } from './quality.js'
import { round4, round6 } from './util.js'
import { runSpawn, startContinuable, continueContinuable } from './subagent-bridge.js'
// DSH 0.2.2-rc.5 适配：Session.events 已移除（改走 snapshotEvents()/seq）、tokenMeter 用量为 TokenUsage 字段——统一从此兼容层读取
import { sessionEventsOf, usageFromMeasurement, tokenUsageProjectionOf, toolNamesOf, tokenUsageStateOf, readStoredSessionEvents } from './dsh-compat.js'
// DSH 0.3：ctx.tools.schemas() 已移除（改 getAll(scope) 列 root 条目）——工具名枚举统一走兼容层 toolNamesOf
import fs from 'node:fs'
import path from 'node:path'

/** 默认执行器工具集（只读，最小化副作用）。 */
export const DEFAULT_TOOL_ALLOW = Object.freeze(['read', 'glob', 'grep', 'read_image'])

/** 执行器只读扩展工具（web 搜索/抓取只读、安全——与高危 deny 叠加不影响）。 */
export const DEFAULT_EXTRA_TOOLS = Object.freeze(['web_search', 'web_fetch'])

/**
 * 执行器工具白名单（agent 模式）：
 * 基础只读集 + 动态并入 MCP 工具（mcp__<server>__<tool>）+ skill 加载工具 + 已安装业务插件工具
 * （如 tssdp_*，前缀可配）——有插件优先使用插件，而非重新实现。
 * 枚举失败不影响装载（回退基础集）。
 * @param {object} ctx Cordis Context
 * @param {string[]} [pluginPrefixes] 业务插件工具名前缀（如 ['tssdp_']）
 * @param {string[]|null} [extraTools] 只读扩展工具；省略时使用默认 web 工具集
 * @param {object} [scope] 可选 Agent 作用域：DSH 0.4 的 preset 工具（skill/web 等）只在
 *   该 Agent 的作用域视图里可见；不传 scope 时保留默认只读预设的静态工具面。
 * @returns {string[]} 允许的工具名列表
 */
export function executorAllowList(ctx, pluginPrefixes = ['tssdp_'], extraTools = null, scope = undefined) {
  const allow = new Set([...DEFAULT_TOOL_ALLOW])
  // 只读扩展工具（缺省 web_search/web_fetch；config executorExtraTools 显式给数组时为精确集合）。
  // 为什么手工追加 skill：DSH 0.4 的 tool-skill 只在 Agent preset 作用域（默认 cortex-readonly），
  // 宿主根 unscoped getAll() 看不到它；默认预设始终装配 skill 工具，执行器必须能用它加载随包技能。
  for (const t of Array.isArray(extraTools) ? extraTools : DEFAULT_EXTRA_TOOLS) allow.add(t)
  allow.add('skill')
  // 工具名枚举：0.3/0.4 走 ctx.tools.getAll(scope)（PTC root 只有 run_code，preset 工具按 scope 可见），0.2 退 schemas()
  const names = toolNamesOf(ctx, scope)
  for (const name of names) {
    if (name.startsWith('mcp__') || name === 'skill') allow.add(name)
    else if (pluginPrefixes.some((prefix) => name.startsWith(prefix))) allow.add(name)
  }
  // 0.3 PTC root 只列出运行入口 run_code，program bindings 不可枚举（宿主未提供枚举面）。
  // 分支：除 run_code 外无任何可枚举工具 → 不能按"未注册"剔除静态只读集（否则 web_search/web_fetch 会被
  // 误删，0.3 下程序内反而可用）；保留静态 allow（基础集 + 扩展集）直接返回。
  const enumerable = names.filter((name) => name !== 'run_code')
  if (enumerable.length === 0 || !scope) return [...allow]
  // 分支：有 Agent 作用域且可枚举 → 以该作用域实际可见工具为准，剔除未暴露的静态扩展/MCP/插件工具；
  // 基础只读集恒保留（预设保证提供）；避免向执行器提示它拿不到的工具。
  const registered = new Set(names)
  return [...allow].filter((name) => DEFAULT_TOOL_ALLOW.includes(name) || registered.has(name))
}

/**
 * 执行器高危 deny 动态清单：剔除保留传输名（run_code）与未注册工具名——
 * DSH tools.restrict() 对这两类硬抛错（此前含二者的静态 deny 列表让 agent 模式 25ms 秒败）。
 * 高危工具本身不在基础 allow 内，过滤不影响纵深防御。
 * @param {object} ctx Cordis Context
 * @returns {string[]}
 */
export function executorDenyList(ctx, scope = undefined) {
  const names = toolNamesOf(ctx, scope)
  // 分支：工具服务存在但无法枚举（0.3 无 unscoped root / getAll 抛错）→ 不能假定高危工具不存在，
  // 返回静态高危清单作为提示词约束；只有根本没有 tools 服务时才无 deny 覆层。
  if (names.length === 0) {
    let tools = null
    try { tools = ctx?.get?.('tools') ?? null } catch { tools = null }
    return tools ? HIGH_RISK_EXECUTOR_TOOLS.filter((name) => name !== 'run_code') : []
  }
  // 分支：0.3 PTC root 只列出 run_code（program bindings 不可枚举）——不能据此认为高危工具不存在；
  // 0.3 的 deny 仅用于提示词约束（toolFilter 已移除，不再交给宿主 restrict 硬校验），故返回静态高危清单。
  if (names.length === 1 && names[0] === 'run_code') return HIGH_RISK_EXECUTOR_TOOLS.filter((name) => name !== 'run_code')
  // 分支：可枚举（0.2 schemas / 0.3 native root）→ 剔除保留传输名与未注册名（保持原行为）
  const registered = new Set(names)
  return HIGH_RISK_EXECUTOR_TOOLS.filter((name) => name !== 'run_code' && registered.has(name))
}

/**
 * 执行器高危工具（deny 列表）：写文件/执行 shell/再次编排（cortex 系列、subagent、workflow 等）一律禁止；
 * 该列表与 allow 叠加过滤，保证"插件优先"同时执行器不能越权改结果或递归派生任务。
 */
export const HIGH_RISK_EXECUTOR_TOOLS = Object.freeze([
  'write', 'edit', 'pwsh', 'bash', 'run_code',
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'workflow', 'ralph',
  'todo_write', 'job_kill',
  'cortex_start', 'cortex_decompose', 'cortex_execute', 'cortex_review',
  'cortex_recover', 'cortex_policy', 'cortex_evaluate', 'cortex_report'
])

/** 执行器提示词（prompt 模板，纯函数便于测试）。 */
export function buildExecutorPrompt(node, model, extras = {}) {
  const input = node.input ?? node.input_refs ?? {}
  const inputText = typeof input === 'string' ? input : JSON.stringify(input, null, 2)
  const mcpTools = Array.isArray(extras.mcpTools) ? extras.mcpTools : []
  const pluginTools = Array.isArray(extras.pluginTools) ? extras.pluginTools : []
  // 媒体契约：列出输入文件清单 + 图片/音视频处理指引（诚实声明能力边界）
  const media = detectMedia(node)
  const refs = Array.isArray(node.input_refs) ? node.input_refs.map(String) : []
  const fileList = refs.length > 0
    ? ['', 'Input files (workspace-relative; read with the read/read_image tools):', ...refs.map((r) => `  - ${r}`)].join('\n')
    : ''
  const mediaHint = [
    media.hasImage ? 'MEDIA: the input includes IMAGES — read each image with read_image or the available MCP screenshot/browser tools before answering; do not guess image content.' : '',
    media.hasAudio || media.hasVideo ? 'MEDIA: the input includes AUDIO/VIDEO. If no media-capable MCP tool is available, you MUST return {"unsupported": true, "reason": "..."} instead of inventing content.' : ''
  ].filter(Boolean).join('\n')
  return [
    'You are a focused task executor running ONE subtask of a larger workflow.',
    'Complete exactly the assigned subtask in ONE round; do not loop, do not plan beyond it, do not spawn subagents.',
    'Keep the final JSON compact (prefer arrays of short strings; hard cap ~2048 output tokens).',
    `Subtask goal: ${node.goal ?? ''}`,
    `Task type: ${node.taskType ?? 'general'}`,
    `Model: ${model?.id ?? '(routed)'} (tier ${model?.tier ?? 'N/A'})`,
    // 纠偏修正指令（fixAgent RETRY_PROMPT）：作为追加段而非覆盖 goal——修正意见是对原目标约束的
    // 补充，保留原任务上下文；空值不追加（默认路径零变化）
    ...(extras.fixPrompt ? ['', 'REVIEWER CORRECTION (must apply before answering):', String(extras.fixPrompt).slice(0, 2000)] : []),
    // 段间空行分隔（fixPrompt 分支自身已含 ''，此处保持常量结构）
    '',
    'Context input (may reference workspace files via the provided read tools):',
    inputText.slice(0, 20000),
    fileList,
    mediaHint,
    mcpTools.length > 0
      ? ['',
        `Available MCP tool servers (call when the subtask needs an external service; brief args, one round):`,
        ...mcpTools.map((t) => `  - ${t}`)
      ].join('\n')
      : '',
    pluginTools.length > 0
      ? ['',
        `Installed plugin tools to prefer over reimplementing (use them when applicable):`,
        ...pluginTools.map((t) => `  - ${t}`)
      ].join('\n')
      : '',
    extras.skillAvailable === true
      ? ['',
        'Skill: `cortex-structured-json` is bundled and registered by Cortex. If the `skill` tool is available, load it once and follow its JSON/self-check rules.'
      ].join('\n')
      : '',
    '',
    'Output schema — field names MUST match EXACTLY (do not rename, do not invent synonyms):',
    JSON.stringify(withArtifactsSchema(withGate1SelfCheck(node.output_schema)) ?? {}, null, 2),
    '',
    'Output requirements:',
    '1. Return a SINGLE JSON object that matches exactly the output schema above (field names identical).',
    '2. Embed a `_selfcheck` object: {"completed": [...], "missing": [...], "confidence": 0-1, "evidence": "one-line proof"} — this is your self-verification (Gate 1).',
    '3. Do not add text outside the JSON object.',
    '4. OPTIONAL artifacts contract: if you produce files (image/audio/video/pdf), list them in the top-level "artifacts" array: {"artifacts":[{"path":"<workspace-relative path>","mime":"image/png"}]} — the engine validates existence & magic bytes; never fabricate paths.',
    node.qualityTarget ? `5. Target quality: ${node.qualityTarget}; if you cannot reach it, say so in ` + '`_selfcheck.missing`.' : ''
  ].filter(Boolean).join('\n')
}

/**
 * 计算一次调用的美元成本。
 * @param {object} model 模型注册表条目（price:{inputPer1k, outputPer1k, cachedPer1k?}）
 * @param {{input:number, output:number, cached:number}} tokens
 * @param {number} [scale] 计价倍率（峰谷口径：cfg 启用时高峰 ×2；缺省 1=平价，测试不受时钟影响）
 */
export function computeCost(model, tokens, scale = 1) {
  const price = model?.price ?? {}
  // 缓存摊分语义：provider 的 input 已包含 cached（cacheRead+Write）——命中部分按 cachedPer1k 计价，
  // 仅未命中部分按 inputPer1k；此前 input 全价 + cached 加成（双重计费）导致成本高估
  const input = Math.max(0, tokens.input ?? 0)
  const usedCached = Math.max(0, tokens.cached ?? 0)
  const hit = Math.min(usedCached, input)
  const miss = input - hit
  const fresh = (miss / 1000) * (price.inputPer1k ?? 0)
  const cached = (hit / 1000) * (price.cachedPer1k ?? (price.inputPer1k ?? 0) * 0.25)
  const output = (tokens.output ?? 0) / 1000 * (price.outputPer1k ?? 0)
  // scale 乘在总额上：与 A 侧 estimateACost 同口径——峰谷系数不分单价构成（缓存价同样按倍率）
  return round6((fresh + cached + output) * scale)
}

/** 从子智能体 session 事件聚合 token usage（assistant/message.usage）。 */
export function collectUsage(sessionEvents) {
  const usage = { input: 0, output: 0, cached: 0 }
  if (!Array.isArray(sessionEvents)) return usage
  for (const event of sessionEvents) {
    if (event?.type !== 'assistant/message') continue
    const u = event?.data?.usage
    if (!u) continue
    // DSH TokenUsage 的 inputTokens 是未缓存输入（disjoint）——Cortex input 为计费输入总量（含缓存读/写），
    // 否则 computeCost 的 hit=min(cached,input) 会漏计缓存输入（0.3 实机 qwen4：inputTokens=4 / cacheRead=828）
    const cached = (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
    usage.input += (u.inputTokens ?? 0) + cached
    usage.cached += cached
    usage.output += u.outputTokens ?? 0
  }
  return usage
}

/** 叶子执行器输出预算下界（结构化 JSON 的最小可用空间）。 */
export const OUTPUT_BUDGET_FLOOR = 4096
/** 叶子执行器输出预算上界（成本有界：单次执行不因放宽而无限制价）。 */
export const OUTPUT_BUDGET_CAP = 16384

/**
 * 叶子执行器输出预算（修复 agent-output-empty / max-tokens 截断）：
 * 注册表 `maxOutputTokens` 默认仅 2048；模型带推理链（reasoningEffort 偏高）时 reasoning 阶段先吃满预算，
 * 停止原因变为 `max-tokens` 且**没有最终正文** → Gate0 结构化校验拿到 undefined → 节点恒失败
 * （实测：deepseek-v4-flash 审查任务 output=1020 即触顶）。
 * 按节点声明/预期的输出规模放宽：max(注册表值, 预期输出×2, FLOOR)，封顶 CAP。
 * @param {object} node 任务节点
 * @param {object} model 模型注册表条目
 * @returns {number} maxTokens
 */
export function outputBudgetOf(node, model) {
  const base = Number(model?.maxOutputTokens ?? 0)
  const expected = Number(node?.expected_output_tokens ?? 0)
  const want = Math.max(base, expected > 0 ? Math.ceil(expected * 2) : 0, OUTPUT_BUDGET_FLOOR)
  return Math.max(1024, Math.min(OUTPUT_BUDGET_CAP, want))
}

/**
 * 读取 continuable 子代理会话某一轮的最终 assistant 输出（会话级上下文保持的引擎侧 await）。
 * DSH continuable 无公开可 await 的 result：以“会话输出水位 + 稳定 + 超时”判定该轮完成，取最后一段 assistant 文本。
 * 返回 null 表示无输出/超时/中止（调用方回退一次性 spawn）。
 */
/**
 * 本轮 assistant 输出（只看 baseline 之后的事件）：续轮时整段会话的最后一条 assistant 消息
 * 还是上一轮产出，必须按轮次水位过滤，否则 600ms 稳定性判定会把旧输出确定性返回。
 */
function lastAssistantTextAfter(events, baseline = 0) {
  if (!Array.isArray(events)) return ''
  const from = Number.isFinite(Number(baseline)) && Number(baseline) > 0 ? Number(baseline) : 0
  let text = ''
  for (let i = from; i < events.length; i++) {
    const ev = events[i]
    if (ev?.type !== 'assistant/message') continue
    const data = ev?.data ?? {}
    const blocks = Array.isArray(data.content) ? data.content : (Array.isArray(data.message?.content) ? data.message.content : [])
    const current = blocks
      .filter((b) => b?.type === 'text' || typeof b?.text === 'string')
      .map((b) => (typeof b?.text === 'string' ? b.text : String(b?.text ?? '')))
      .join('')
    if (current.length > 0) text = current
  }
  return text
}

/** 本轮 turn/end 的 reason.kind（continuable 无 activation.result 可 await——从持久事件补 stopReason）。 */
function lastTurnEndKindAfter(events, baseline = 0) {
  if (!Array.isArray(events)) return null
  const from = Number.isFinite(Number(baseline)) && Number(baseline) > 0 ? Number(baseline) : 0
  let kind = null
  for (let i = from; i < events.length; i++) {
    const ev = events[i]
    if (ev?.type !== 'turn/end') continue
    const reason = ev?.data?.reason ?? ev?.reason ?? null
    const k = typeof reason === 'string' ? reason : reason?.kind
    if (typeof k === 'string') kind = k
  }
  return kind
}

// baseline：本轮开始前会话已有的事件数（首轮 0；续轮在 sendMessage 前记录）。
// 0.3 本地 continuable 子代理 idle 后会自动 settle 并 dispose（会话从 sessions store 移除），
// 因此 live 会话读不到时必须回退持久化日志，否则第 1 轮可能超时空转、续轮可能读到空/旧值。
export async function waitContinuableOutput(ctx, childId, timeoutMs = 120000, signal, baseline = 0) {
  const deadline = Date.now() + Number(timeoutMs)
  const persistence = ctx?.get?.('sessionPersistence')
  let lastText = ''
  let stable = 0
  while (Date.now() < deadline) {
    if (signal?.aborted) return null
    let cur = ''
    let liveSession = null
    try {
      liveSession = ctx?.get?.('sessions')?.get?.(childId) ?? null
      // 分支：live 会话仍在（0.3 Session 无 .events → 兼容层走 snapshotEvents/seq；旧宿主读 .events）
      if (liveSession) cur = lastAssistantTextAfter(sessionEventsOf(liveSession), baseline)
    } catch { liveSession = null }
    // 分支：live 会话已不在（已被自动释放/尚未恢复）→ 从持久化日志取基线后的最后 assistant 消息
    if (!cur && !liveSession) {
      try {
        const stored = await readStoredSessionEvents(persistence, childId)
        if (Array.isArray(stored)) cur = lastAssistantTextAfter(stored, baseline)
      } catch { /* 持久化暂不可读：继续轮询 */ }
    }
    // 更强的完成信号：live 子代理 idle 即该轮完成；无 live agent（已自动释放）则持久化内容即终态
    const agent = liveSession ? ((ctx?.get?.('agents')?.get?.(childId)) ?? (ctx?.get?.('agent')?.(childId))) : null
    const status = typeof agent?.status === 'function' ? agent.status() : agent?.status
    if (cur.length > 0) {
      if (!liveSession || !agent || status === 'idle') return cur
      if (cur === lastText) {
        stable += 1
        if (stable >= 2) return cur // 连续两次采样不变 → 本轮完成（水位兜底）
      } else {
        stable = 0
        lastText = cur
      }
    } else {
      stable = 0
      lastText = ''
    }
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
  return lastText || null
}

/**
 * 用 DSH continuable 子代理执行一次（首建会话 or followup 复用会话）：跨轮保留上下文。
 * 返回 {childId, text, usage}；失败抛错（由调用方回退一次性 spawn）。
 */
async function runContinuableSubagent({ subagents, ctx, parent, node, agentPrompt, agentOptions, agentPreset, depthLimit, signal, timeoutMs, childId }) {
  // 两代接缝的差异全部收敛在 subagent-bridge：这里只表达"首建 / 续轮"两种语义。
  // 分支①「已有 childId」= 复用上一轮子会话（纠偏循环的第二轮起）——0.2.x 用 sendMessage
  //   （返回 inbox 消息 id，不返回结果；产出仍由 waitContinuableOutput 以会话水位判定）；
  // 分支②「无 childId」= 首建 continuable 子会话——不 dispose，句柄留给释放环节。
  let id = childId
  // 续轮前先记会话基线：continuable 会话的事件是跨轮累积的，重读全量会把前几轮的用量
  // 重复算进本轮（恢复循环第 2/3 轮成本被高估、预算与计费账本失真）。首轮无历史 → 基线为 0。
  let baselineUsage = { input: 0, output: 0, cached: 0 }
  let baselineEvents = 0
  const persistence = ctx?.get?.('sessionPersistence')
  if (id) {
    // 0.3 子代理可能已自动释放：live 读不到时用持久化日志拿续轮前基线（事件水位 + 用量）
    const priorLive = ctx?.get?.('sessions')?.get?.(id) ?? null
    const priorEvents = priorLive ? sessionEventsOf(priorLive) : await readStoredSessionEvents(persistence, id)
    if (Array.isArray(priorEvents)) {
      baselineEvents = priorEvents.length
      baselineUsage = collectUsage(priorEvents)
    }
    await continueContinuable(subagents, { parent, childId: id, text: agentPrompt, signal })
  } else {
    const started = await startContinuable(subagents, {
      label: `cortex:${node?.id ?? 'n'}`,// 会话级上下文保持
      prompt: agentPrompt, parent, agentOptions, agentPreset, maxDepth: depthLimit,
      signal: signal ?? new AbortController().signal
    })
    id = started.childId
  }
  const text = await waitContinuableOutput(ctx, id, timeoutMs, signal, baselineEvents)
  if (text === null) throw new Error('continuable output unavailable (timeout/empty) — fall back to one-shot')
  // 分支：live 会话可读则取快照；否则（0.3 自动释放后）读持久化日志——否则 continuable 轮次用量恒为 0
  let totalEvents = sessionEventsOf(ctx?.get?.('sessions')?.get?.(id))
  if (totalEvents.length <= baselineEvents) {
    const stored = await readStoredSessionEvents(persistence, id)
    if (Array.isArray(stored) && stored.length > totalEvents.length) totalEvents = stored
  }
  const totalUsage = collectUsage(totalEvents)
  // 只取本轮增量：当前轮消息追加后总量 − 续轮前基线（即使会话被外部重放/修补也不会倒扣成负数）
  const usage = {
    input: Math.max(0, totalUsage.input - baselineUsage.input),
    output: Math.max(0, totalUsage.output - baselineUsage.output),
    cached: Math.max(0, totalUsage.cached - baselineUsage.cached)
  }
  // 分支：max-tokens 的 continuable 轮次此前被硬编码 completed → 误判质量失败；
  // 通过期间事件确认本轮确实因输出上限结束，其它（含旧宿主无 turn/end）保持 completed。
  const stopReason = lastTurnEndKindAfter(totalEvents, baselineEvents) === 'max-tokens' ? 'max-tokens' : 'completed'
  return { childId: id, text, usage, stopReason }
}

/**
 * 执行一个叶子节点（含缓存检查）。
 * 执行模式（node.execution_mode）：
 *   - 'chat'：单轮 LLM 生成（无工具；成本/延迟可控，适合文本/结构化任务）
 *   - 'agent'：子智能体（可读文件/工具）
 *   - 'auto'（缺省）：无文件输入且非文档/代码类任务 → chat；否则 agent
 * @param {object} args
 * @param {object} args.store JsonlStore
 * @param {object} args.node 节点记录
 * @param {object} args.model 路由选定的模型（注册表条目）或 null（L0 工具/缓存路径）
 * @param {object} args.parent 父 Agent（exec.agent）
 * @param {AbortSignal} args.signal 取消信号
 * @param {string} args.promptVersion 提示词版本（缓存 key 组成）
 * @param {string} args.knowledgeVersion 知识版本（缓存 key 组成）
 * @returns {Promise<object>} {status, value, selfCheck, usage, cost, latencyMs, stopReason, gate0, fromCache}
 */
export async function executeNode(args) {
  const { store, model, parent, signal, promptVersion = 'v1', knowledgeVersion = 'v1', promptInject = null } = args
  // promptInject：恢复链纠偏修正指令（fixAgent RETRY_PROMPT）——仅用于 skipCache:true 的重执行；
  // 若新调用点带 promptInject 而未带 skipCache 会污染缓存回放（修正确定性要求：不缓存注入结果）
  let node = args.node // 可变绑定：schema 解析/base64 物化会重建对象
  const startedAt = Date.now()
  // 缓存二级索引注册（幂等；cache 行可达 2000——key 点查/taskType 粗筛不再线性全扫）
  if (store) { store.index('cache', 'key'); store.index('cache', 'taskType') }
  // 统一解析 output_schema：调用方（A 拆解/程序化调用）可能传 JSON 字符串化 schema；
  // 不解析时 withGate1SelfCheck/projectSchema 遍历字符串数字键（0,1,2…）→ 子智能体校验器
  // 报 "schema.properties.result.0 is not a supported keyword"（字符串 → 字符映射）。
  // 一次解析后 prompt 契约与 Gate0 校验统一使用对象形式（DSH 0.4 不再向子代理传 outputSchema）。
  if (typeof node.output_schema === 'string') {
    try {
      let parsed = JSON.parse(node.output_schema)
      for (let i = 0; i < 2 && typeof parsed === 'string'; i++) parsed = JSON.parse(parsed)
      node = { ...node, output_schema: parsed }
    } catch { /* 非法字符串：保持原样，后续校验兜底 */ }
  }

  // ── L1 Exact Cache 与 L3 Component Cache 联合查找（key 组成见需求文档 4.10） ──
  // skipCache（恢复/升级重执行）→ 绕过全部缓存查找——旧结果回放会让"升级重执行"
  // 永远同质（实机：cached-l2 旧低质结果 → 多轮 review 全拒 → 假升级）
  const key = cacheKey(node, promptVersion, model?.version ?? model?.id ?? 'none', knowledgeVersion)
  // 索引点查（key → 插入序记录数组，末位=最新）——替代每节点 O(缓存行数) 线性过滤。
  // `valid === false` 的行（治理否决/维护作废）必须跳过：被否决的产出不得作为缓存复用，
  // 否则同一份不合格产出会被反复回放、治理反复否决（"否决永远修不掉"）。
  const hit = args.skipCache === true ? null : store.indexed('cache', 'key', key).filter((r) => r.valid !== false).at(-1)
  if (hit && cacheFresh(hit, args.cacheTtlMs)) {
    // L3 层级标记——cacheKey 跨任务（L3 组件复用），命中行带 taskId 时按归属区分：
    // 同任务（或旧行无 taskId，保守算 L1）→ 'l1'；跨任务组件复用 → 'l3'（KPI 缓存命中率三档可观测）
    const l3 = hit.taskId != null && hit.taskId !== node.taskId
    return {
      status: 'complete', value: hit.result, selfCheck: hit.selfCheck ?? null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0,
      stopReason: 'cached', gate0: { ok: true, violations: [] }, fromCache: true, cacheLevel: l3 ? 'l3' : 'l1', key
    }
  }

  // ── L2 语义（近重复）缓存（需求文档 4.10 完整落地，）──
  // 无 embedding 服务（DSH 无现成能力，不另开发）：以"归一化文本 3-gram Jaccard × 长度折价"做
  // **保守近重复匹配**——同任务类型 + 同 prompt/model/knowledge 版本 + 相似度 ≥ 阈值才回放，
  // 只适用于文本输入节点（input_refs 文件类任务不适用，避免错配）；threshold ≤ 0 关闭。
  // 命中走纯代码路径（0 成本/0 延迟），结果带 cacheLevel/similarity 供审计与展示。
  const l2 = args.skipCache === true ? null : semanticCacheHit(store, node, {
    promptVersion, knowledgeVersion,
    modelVersion: model?.version ?? model?.id ?? 'none',
    threshold: Number(args.l2Threshold),
    ttlMs: Number(args.cacheTtlMs) || 0
  })
  if (l2) {
    return {
      status: 'complete', value: l2.row.result, selfCheck: l2.row.selfCheck ?? null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: 0,
      stopReason: 'cached-l2', gate0: { ok: true, violations: [] },
      fromCache: true, cacheLevel: 'l2', similarity: l2.sim, key
    }
  }

  // 媒体策略：reject → 诚实快速失败（诊断清晰，不假装处理图片/音频/视频）；
  // auto/pass_through → 由下方模式判定（媒体强制 agent）+ prompt 媒体契约 + 降级字段
  if (args.mediaPolicy === 'reject' && detectMedia(node).hasMedia) {
    return {
      status: 'failed', value: undefined, selfCheck: null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      stopReason: 'error', gate0: { ok: false, violations: [] }, fromCache: false, key,
      diagnostic: 'media unsupported: mediaPolicy=reject（图片/音频/视频输入需 mediaPolicy=auto|pass_through，且宿主配有对应 MCP/多模态模型）'
    }
  }

  // ── base64 图片物化（图片以 base64 传入时直接可用）──
  // data:image/<t>;base64,<...>（或对象 {image_base64, mime}）→ 解码写入 stateDir/media/<nodeId>-<i>.<ext>
  // → 注入 input_refs（子 Agent 用 read_image 读取；prompt 输入区同步替换为文件指针）。
  // 解码失败 → 明确失败诊断（不把损坏 b64 丢给模型）。
  const materialized = materializeBase64Images(store, node, args.enableBase64Media !== false)
  if (materialized.error) {
    return {
      status: 'failed', value: undefined, selfCheck: null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      stopReason: 'error', gate0: { ok: false, violations: [] }, fromCache: false, key,
      diagnostic: 'base64-image-materialize-failed: ' + materialized.error
    }
  }
  node = materialized.node

  // ── 模态确定性预检──
  // 图片任务 + 执行模型未声明图像输入 → 直接确定性失败（不生成——文本模型可能"编造读图证据"，
  // 如实机所见 Qwythos 虚构 read_image 结果与真实尺寸/颜色不符）；
  // 失败诊断含 'lacks image' → classifyFailure=MODEL_FAILURE → 恢复引擎 mediaModalityGap 快速路径直接 SWITCH 视觉候选
  // **用户主动调用**（force_models / 用户偏好）放行——按用户诉求直接真实调用，结果交由编造守卫
  // （文本模型产出不可信读图声称 → 不采信、按失败更新画像；诚实失败则正常失败入画像）
  const userInitiated = args.userInitiated === true
  if (!userInitiated && model && detectMedia(node).hasImage && !(await modelAcceptsImage(args.ctx, model, signal))) {
    return {
      status: 'failed', value: undefined, selfCheck: null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      stopReason: 'error', gate0: { ok: false, violations: [] }, fromCache: false, key,
      // precheck 标记——**未向模型服务发送任何请求**（决策级拦截）；审计/页面据此区分
      // "路由尝试"与"真实调用"（服务端（如 unsloth 127.0.0.1:8888）请求日志中不会看到该模型）
      precheck: true,
      diagnostic: 'model lacks image modality: ' + model.id + '（预检拦截——未向模型服务发送请求；恢复引擎将切换视觉模型）'
    }
  }

  // 父链路（A 的会话环境）按执行模式区分：
  //  - chat 单轮执行只需 ctx.llm，无父 Agent 也可运行（页面后台评测/headless 场景，修复"一律拒绝"的过度限制）；
  //  - agent 子智能体模式需要活父会话（spawn 继承上下文）——校验移至该分支内。
  // ── 动态导入 DSH 工具契约（schema 校验；宿主 Loader 解析裸包名） ──
  const [{ assertObjectJsonSchema }] = await Promise.all([
    import('@deepseek-ai/dsh-tools')
  ])

  const structuredSchema = toObjectSchema(node.output_schema)
  // 校验 schema 受支持（结构化输出必须 object 根）
  assertObjectJsonSchema(structuredSchema)
  // Gate0 校验契约与子智能体一致：使用"并入 _selfcheck 后的同一 schema"（保留 min/max/pattern 规则键），
  // 否则声明 additionalProperties:false 的原始 schema 会把自检字段判为未声明 → 自检恒失败
  const gate0Schema = withArtifactsSchema(withGate1SelfCheck(node.output_schema))

  const prompt = buildExecutorPrompt(node, model, promptInject ? { fixPrompt: promptInject } : {})

  // ── 执行模式选择：chat（单轮 LLM，无工具）/ agent（子智能体） ──
  if (executionModeOf(node) === 'chat' && model) {
    // 第一次生成：JSON 解析 + 键名归一 + Gate0；累计 usage（重试也计入成本核算）
    const chatGateSchema = withArtifactsSchema(withGate1SelfCheck(node.output_schema))
    const accrued = { input: 0, output: 0, cached: 0 }
    const attempt = async (promptOverride) => {
      // 输出预算自适应（修复 max-tokens 截断 → agent-output-empty）：不再沿用注册表 2048 死值
      const chat = await runChatCompletion(args.ctx, model, promptOverride ?? prompt, signal, { maxTokens: outputBudgetOf(node, model) })
      accrued.input += chat.usage.input
      accrued.output += chat.usage.output
      accrued.cached += chat.usage.cached
      const cost = model ? computeCost(model, accrued, args.costScale ?? 1) : 0
      const stripped0 = stripUndeclared(chat.ok ? normalizeBySchema(chat.output, chatGateSchema) : undefined, chatGateSchema)
      const structured = stripped0.value
      const gate0 = runGate0(chatGateSchema, structured)
      // 产物校验：artifacts 魔数/存在性——伪造路径或伪文件 → 失败留痕
      const art = checkArtifacts(structured)
      const status = chat.ok && gate0.ok && structured !== undefined && art.ok ? 'complete' : 'failed'
      return {
        status, value: structured, selfCheck: structured?.selfCheck ?? structured?._selfcheck ?? null,
        usage: accrued, cost, latencyMs: Date.now() - startedAt,
        // 分支：输出预算触顶（JSON 解析失败且 finish=max-tokens）必须保留真实 stopReason，
        // 否则 service.classifyFailure 把它当 error → MODEL/QUALITY，永远走不到自动拆解。
        stopReason: status === 'complete' ? 'completed' : (chat.stopReason === 'max-tokens' ? 'max-tokens' : 'error'),
        gate0, fromCache: false, key,
        // parsed：本次产出**是不是合法 JSON**（runChatCompletion 的 ok）。用于决定是否值得再做一次
        // "键名修正"重试——非 JSON 产出（空/散文）时，runChatCompletion 内部已经用同一条提醒重试过，
        // 外层再来一轮等于同一条提醒发两次（4 次调用换一个必然失败的结局）。
        parsed: chat.ok === true,
        artifactReports: art.reports, // 产物审计（节点/attempts/tools 渲染可用）
        diagnostic: chat.ok ? (art.ok ? null : 'artifacts invalid: ' + art.reasons.join('; ')) : chat.error ?? null
      }
    }
    const first = await attempt()
    // 键名修正重试：**仅在"JSON 合法但字段名/必填不符"时**追加一轮"键名错误提示 + schema 明文"。
    // 非 JSON 产出（chat.ok=false）不再重试——那类失败已由 runChatCompletion 的提示重试覆盖过，
    // 再来一轮既救不回来又白白翻倍成本（实机：非法输出节点 4 次调用换一次必然失败）。
    if (first.status === 'failed' && first.parsed === true) {
      const guidance = [
        'REMINDER: your previous output was REJECTED because the JSON keys do not match the declared schema.',
        'Use EXACTLY these top-level keys: ' + Object.keys(chatGateSchema.properties ?? {}).join(', ') + '.',
        'Output schema (again):',
        JSON.stringify(chatGateSchema, null, 2),
        'Replace your invented key names (e.g. classifications/outputs/entries → result) and return the corrected JSON object only.'
      ].join('\n')
      return attempt(`${prompt}\n\n${guidance}`)
    }
    return first
  }

  // ── agent 分支：子智能体执行（读文件/MCP/技能场景） ──
  try {
    // agent 模式必须携带活父链路（spawn 继承会话/工具上下文）；缺失 → 明确失败（不再裸抛，
    // 由 catch 收敛为 failed + diagnostic，供 evaluate/执行器留痕与恢复引擎分析）
    if (!parent || !parent.session) throw new Error('agent mode requires a live parent agent (exec.agent)')
    const subagentModule = await import('@deepseek-ai/dsh-subagent')
    const subagents = args.subagents ?? (args.ctx?.get?.('subagents'))
    if (!subagents) throw new Error('executor requires the subagents service (load @deepseek-ai/dsh-subagent)')
    const depthLimit = subagentModule.delegationDepthOf(parent) + 1
    // 工具白名单：节点显式 tool_allow 优先；缺省 = 基础只读集 + 动态并入 MCP/技能/业务插件工具
    // （有插件优先使用插件）；高危写/shell/递归工具统一 deny（越权防护叠加层）
    const pluginPrefixes = Array.isArray(args.pluginToolPrefixes) ? args.pluginToolPrefixes : ['tssdp_']
    // 只读扩展工具（web 搜索/抓取；config executorExtraTools 覆写）
    const extraTools = args.extraTools === undefined ? null : args.extraTools
    // 工具作用域：独立 preset（默认 cortex-readonly）的可见工具不等于父 Agent 的工具面，
    // 不能拿父 scope 冒充；仅当显式继承父会话（agentPreset:null）时才用父 scope 精确过滤。
    // 独立 preset 使用静态只读面 + 宿主根动态 MCP/业务插件（宿主根注册对 Agent 可见）。
    const allowScope = args.agentPreset ? undefined : parent
    const allow = Array.isArray(node.tool_allow) ? node.tool_allow : executorAllowList(args.ctx, pluginPrefixes, extraTools, allowScope)
    // deny 动态构建（修复 agent 模式 25ms 秒败）：tools.restrict() 硬校验——
    // ① 保留传输名 run_code 不能出现在 allow/deny（"restrict end-capability tools instead"）；
    // ② 未注册的全局工具名（如 bash/subagent_codex 在 Windows 宿主不存在）同样抛错。
    // 过滤后仅对"确实注册的非保留高危名"施加 deny；高危集本身不在基础 allow 内（纵深防御不变）。
    // 显式 tool_allow 同样叠加 deny——高危写/shell 工具即使"显式点名"也不放行
    // （此前自担语义被 planAgent 等自动编排方滥用风险面；deny 纵深防护的含义即此）
    // 0.2.x 接缝无 toolFilter：deny 集只用于提示词/审计，不再作为 spawn 参数（见模块头注释）
    const denied = executorDenyList(args.ctx, allowScope)
    const mcps = allow.filter((t) => t.startsWith('mcp__'))
    const plugins = allow.filter((t) => !t.startsWith('mcp__') && !['skill', 'read', 'glob', 'grep', 'read_image'].includes(t))
    // 提示词侧补"白/黑名单"两段：0.2.x 接缝不再接受 toolFilter（子代理工具面由宿主 preset 决定），
    // 但"允许用什么、禁止用什么"必须让子代理明确知道——否则越权防护只剩宿主默认值，不可审计。
    // 白名单恒定下发（最小只读集是执行器的契约）；黑名单仅在确有高危注册工具时下发。
    const agentPrompt = buildExecutorPrompt(node, model, { mcpTools: mcps, pluginTools: plugins, skillAvailable: allow.includes('skill'), ...(promptInject ? { fixPrompt: promptInject } : {}) })
      + '\n\n可用工具（仅限）：' + allow.join(', ')
      + (denied.length > 0 ? '\n禁止调用的工具（宿主限制）：' + denied.join(', ') : '')
    // 子代理 agentOptions（修复：此前 agentOptions 在此作用域内**从未定义**——continuable 分支引用它必抛
    // ReferenceError: agentOptions is not defined → 被 catch 吞掉后每次都静默回退一次性 spawn，
    // continuableCorrection=true 实际恒失效）。此处统一定义，并带自适应输出预算（见 outputBudgetOf）。
    const outputBudget = outputBudgetOf(node, model)
    const agentOptions = {
      provider: model?.provider,
      model: model?.id,
      maxTokens: outputBudget
    }
    // 会话级上下文保持（可选，DSH continuable）：continuableCorrection=true 时用 startContinuable/followup，
    // 让子代理会话跨轮保留“上一轮产出+纠偏”；失败/无能力/超时 → 回退一次性 spawn（默认 false，回退不改变行为）。
    let result = null
    let usage = { input: 0, output: 0, cached: 0 }
    let correctionChildId = null
    let continuableError = null
    if (args.continuableCorrection === true) {
      try {
        const cc = await runContinuableSubagent({ subagents, ctx: args.ctx, parent, node, agentPrompt, agentOptions, agentPreset: args.agentPreset ?? null, depthLimit, signal, timeoutMs: Number(args.continuableTimeoutMs ?? 120000), childId: args.continuableChildId ?? null })
        result = { output: [{ type: 'text', text: cc.text }], stopReason: cc.stopReason ?? 'completed' }
        usage = cc.usage ?? usage
        correctionChildId = cc.childId
      } catch (err) { /* continuable 不可用/失败 → 回退一次性 spawn（不影响通道）；透传真因到结果供工具/UI 定位 */
        continuableError = err && (err.message || String(err))
        try { console.error('[cortex-continuable] fallback to one-shot:', continuableError) } catch {} }
    }
    if (!result) {
      // 一次性子代理：桥接层内完成 startActivation → 抓 live session → 等终态 → 释放句柄。
      // **不传 outputSchema**——DSH 0.4 已删除该请求字段，旧部署的结构化捕获也不可用
      //（structured 恒 undefined、部分模型 0 输出），改为自行解析结果 output 文本 JSON
      //（prompt 已含 schema 契约；Gate0/selfcheck/artifacts 与 chat 同标准自跑）
      const spawned = await runSpawn(subagents, args.ctx, {
        label: `cortex:${node.id}`,
        prompt: agentPrompt,
        parent,
        // spawn **必须**传有效 AbortSignal——服务内部直呼 signal.throwIfAborted()（无 ?.），
        // null/undefined 一律崩；无外部信号（恢复引擎重跑/无父信号场景）→ 内部创建（不取消）
        signal: signal ?? new AbortController().signal,
        agentOptions,
        agentPreset: args.agentPreset ?? null,
        maxDepth: depthLimit
      })
      result = spawned.result
      // usage 采集（复用 DSH 现有服务，优先顺序）：① sessionProjections.tokenUsage 真实 provider 用量
      //（子智能体新会话 → 投影累计即本次执行总量，含缓存拆分）② tokenMeter 重放计量 ③ 保持 0
      // rc.5 适配：事件从兼容层取；投影真实形态是嵌套 totals（旧代码读扁平字段恒 undefined→恒不命中，已由
      // tokenUsageProjectionOf 统一）；tokenMeter 的 baseline.usage 是 TokenUsage(inputTokens…)——旧代码按
      // 扁平 u.input 判断恒 false，导致子代理真实用量被丢成 0。两条都经兼容层归一化。
      usage = collectUsage(sessionEventsOf(spawned.session))
      if ((usage?.input ?? 0) === 0) {
        try {
          // 0.3 适配：会话状态经兼容层读取（readonlyView().getState → 旧 sessionProjections.stateOf）
          const tuTok = tokenUsageProjectionOf(tokenUsageStateOf(args.ctx, spawned.session))
          if (tuTok) {
            usage = { input: tuTok.input, output: tuTok.output, cached: tuTok.cached }
          } else {
            const measured = usageFromMeasurement(args.ctx?.get?.('tokenMeter')?.measure?.(spawned.session))
            if (measured) usage = measured
          }
        } catch { /* 计量失败：保持 0 兜底（由 label 估算兜底链处理） */ }
      }
    }
    const cost = model ? computeCost(model, usage, args.costScale ?? 1) : 0
    let stopReason = result?.stopReason ?? 'error'
    // 自行解析最终 assistant 输出（result.output = ContentBlock[]；取 text 块拼接 → parseJsonText）
    const blocks = Array.isArray(result?.output) ? result.output : []
    const agentText = blocks
      .filter((b) => b && b.type === 'text')
      .map((b) => String(b.text ?? ''))
      .join('\n')
    const parsedJson = parseJsonText(agentText)
    const stripped1 = stripUndeclared(parsedJson ? normalizeBySchema(parsedJson, gate0Schema) : undefined, gate0Schema)
    let structured = stripped1.value
    // 子智能体空输出/未解析/错误终止 → 降级单轮 chat（同 prompt、同 Gate0/selfcheck/artifacts 契约），
    // 文本模型（如 9B）无 function-calling 时二选一保证执行不丢
    let fallbackUsed = false
    if (!(stopReason === 'completed' && structured !== undefined) && model) {
      const fb = await runChatCompletion(args.ctx, model, agentPrompt, signal, { maxTokens: outputBudget })
      usage = { input: usage.input + fb.usage.input, output: usage.output + fb.usage.output, cached: usage.cached + fb.usage.cached }
      const fbStripped = stripUndeclared(fb.ok ? normalizeBySchema(fb.output, gate0Schema) : undefined, gate0Schema)
      if (fbStripped.value !== undefined) {
        structured = fbStripped.value
        stopReason = 'completed'
        fallbackUsed = true
      } else if (fb.stopReason === 'max-tokens' || stopReason === 'max-tokens') {
        // 分支：回退 chat 也因输出上限无正文（或原 spawn 就是 max-tokens 且回退仍失败）→
        // 保留 max-tokens，不能退回 completed/error 让分类落成质量失败。
        stopReason = 'max-tokens'
      }
    }
    const mqcCost = model ? computeCost(model, usage, args.costScale ?? 1) : 0
    const gate0 = runGate0(gate0Schema ?? node.output_schema, structured)
    const art = checkArtifacts(structured)
    const status = stopReason === 'completed' && gate0.ok && structured !== undefined && art.ok ? 'complete' : 'failed'
    return {
      status, value: structured, selfCheck: structured?.selfCheck ?? structured?._selfcheck ?? null,
      usage, cost: mqcCost, latencyMs: Date.now() - startedAt, stopReason,
      gate0, fromCache: false, key,
      fallbackUsed, // 降级标记（attempts/诊断可见）
      artifactReports: art.reports,
      correctionChildId, // 会话级上下文保持：continuable 子代理会话 id（供恢复循环跨轮复用）
      continuableError, // continuable 传输失败真因（成功时为 null；供恢复结果/UI 定位）
      diagnostic: art.ok
        ? (fallbackUsed
            ? 'agent-output-fallback-chat'
            : (structured === undefined
                // 带上 stopReason：`max-tokens` 即输出预算触顶（正文缺失），与空输出/解析失败可区分
                ? `agent-output-empty(${stopReason}): ` + agentText.slice(0, 200)
                : (result?.diagnostic ?? null)))
        : 'artifacts invalid: ' + art.reasons.join('; ')
    }
  } catch (error) {
    // 基础设施失败（spawn 前/过程中）→ 尝试记录，向上抛出由 recovery 处理
    return {
      status: 'failed', value: undefined, selfCheck: null,
      usage: { input: 0, output: 0, cached: 0 }, cost: 0, latencyMs: Date.now() - startedAt,
      stopReason: 'error', gate0: { ok: false, violations: [] }, fromCache: false, key,
      diagnostic: error instanceof Error ? error.message : String(error)
    }
  }
}

/**
 * 缓存新鲜度（需求 4.10 知识/模型版本演进防错配）：存档时间在 ttlMs 内视为新鲜；
 * ttl ≤ 0 表示不限（版本键已承担新鲜语义，默认保守不设 TTL）。
 */
export function cacheFresh(record, ttlMs) {
  if (!(Number(ttlMs) > 0)) return true
  const at = Date.parse(record?.at ?? record?.createdAt ?? '')
  if (!Number.isFinite(at)) return false
  return Date.now() - at < ttlMs
}

/** 缓存成功后写入 L3 Component Cache（跨任务复用）。 */
export function cacheResult(store, args) {
  const { node, result, promptVersion = 'v1', knowledgeVersion = 'v1' } = args
  const key = cacheKey(node, promptVersion, args.model?.version ?? args.model?.id ?? 'none', knowledgeVersion)
  store.append('cache', {
    key,
    taskType: node.taskType ?? 'unknown',
    // 缓存行记任务与节点归属（L3 跨任务组件复用标记；治理否决后据此作废同节点缓存行）
    taskId: node.taskId ?? null,
    nodeId: node.id ?? null,
    inputHash: hashOf(node),
    promptVersion,
    modelVersion: args.model?.version ?? args.model?.id ?? 'none',
    knowledgeVersion,
    result: result.value,
    selfCheck: result.selfCheck ?? null,
    quality: result.quality ?? null,
    nodeGoal: node.goal ?? '',
    // L2 近重复缓存比较依据（截断存储控体积）；旧记录无此字段 → L2 自动跳过（不误配）
    inputText: typeof node.input === 'string' ? node.input.slice(0, 4000) : null
  })
}

/** 缓存 key：task_type + input_hash + prompt_version + model_version + knowledge_version。 */
export function cacheKey(node, promptVersion, modelVersion, knowledgeVersion) {
  return [node.taskType ?? 'unknown', hashOf(node), promptVersion, modelVersion, knowledgeVersion].join('|')
}

/** 节点输入哈希（目标+输入稳定化）。 */
export function hashOf(node) {
  const source = JSON.stringify({ goal: node.goal, input: node.input ?? node.input_refs ?? null })
  let hash = 0
  for (let i = 0; i < source.length; i++) {
    hash = (hash * 31 + source.charCodeAt(i)) | 0
  }
  return `${hash >>> 0}`.padStart(10, '0')
}

/** 输出 schema 投影为"object 根 + 受支持子集"；缺省为开放对象。 */
export function toObjectSchema(schema) {
  // 健壮性：调用方（A 拆解/programmatic）可能把 schema 传成 JSON 字符串（或双层字符串化）；
  // 不解析时 projectSchema 会把字符串当对象遍历数字键（0,1,2…）→ 子智能体校验器报
  // "schema.properties.result.0 is not a supported keyword"。递归解析字符串（含嵌套字符串化）。
  let parsed = schema
  for (let i = 0; i < 3 && typeof parsed === 'string'; i++) {
    try { parsed = JSON.parse(parsed) } catch { break }
  }
  const source = parsed ?? {}
  const withCheck = withArtifactsSchema(withGate1SelfCheck(source))
  const projected = projectSchema(withCheck)
  let out
  if (projected.type === 'object' || Array.isArray(projected.oneOf)) {
    out = projected
  } else {
    // 非 object 根 → 包装为 { result: <原 schema> }，保证结构化输出可用
    out = {
      type: 'object',
      additionalProperties: false,
      properties: { result: serializeSchema(projected) },
      required: ['result']
    }
  }
  return out
}

/**
 * Gate1 自检字段自动并入（保留全部原有键，包括 min/max/pattern 等引擎规则键）：
 * 即使调用方 schema 未声明 _selfcheck 且 additionalProperties:false，
 * 执行器仍会按提示词输出自检元信息（completed/missing/confidence/evidence），
 * 该 schema 用于：提示词中的输出契约与 Gate0 确定性校验（保留规则键）。DSH 0.4 起子代理不再接收
 * outputSchema，因此 schema 不再作为宿主请求字段下发，而是由 executor prompt 约定并由引擎校验。
 */
export function withGate1SelfCheck(schema) {
  if (schema === null || typeof schema !== 'object') return schema ?? {}
  const type = schema.type
  // 仅对 object 根（或未声明 oneOf 的普通 schema）并入；array 根交由 toObjectSchema 包装
  if (type !== 'object' || Array.isArray(schema.oneOf)) return schema
  const properties = schema.properties ?? {}
  if (properties._selfcheck) return schema
  const selfCheck = {
    type: 'object',
    additionalProperties: false,
    properties: {
      completed: { type: 'array', items: { type: 'string' } },
      missing: { type: 'array', items: { type: 'string' } },
      confidence: { type: 'number' },
      evidence: { type: 'string' }
    },
    required: ['completed', 'missing', 'confidence', 'evidence']
  }
  return {
    ...schema,
    properties: { ...properties, _selfcheck: selfCheck },
    required: Array.isArray(schema.required) && !schema.required.includes('_selfcheck')
      ? [...schema.required, '_selfcheck']
      : Array.isArray(schema.required) ? schema.required : ['_selfcheck']
  }
}

/**
 * artifacts 契约并入：object 根 schema 增加可选顶层 "artifacts" 数组
 * （{path, mime}）——子模型产出文件时合法声明（Gate0 不再判未声明字段；不设为 required）。
 */
export function withArtifactsSchema(schema) {
  if (schema === null || typeof schema !== 'object') return schema ?? {}
  if (schema.type !== 'object' || Array.isArray(schema.oneOf)) return schema
  const properties = schema.properties ?? {}
  if (properties.artifacts) return schema
  return {
    ...schema,
    properties: {
      ...properties,
      artifacts: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: { path: { type: 'string' }, mime: { type: 'string' } },
          required: ['path', 'mime']
        }
      }
    }
  }
}

/** 产物校验/物化单文件大小上限（5MB：超限直接拒绝——读图/音视频的合理体积上限，防巨文件拖垮执行热路径）。 */
export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024

/** 对应 base64 字符数上限（4/3 膨胀 + 余量）。 */
export const MAX_ARTIFACT_B64_CHARS = Math.ceil(MAX_ARTIFACT_BYTES / 3) * 4 + 16

/**
 * 产物魔数校验（Rule First，）：文件头识别 mime（png/jpeg/webp/gif/mp4/mp3/wav/pdf）。
 * 相对路径按执行器工作区（继承宿主 cwd）解析；mimeHint 仅允许同族（image/audio/video/application）放宽，
 * 具体声明与魔数不一致（如声明 png 实为 jpeg）→ 拒绝（产物可信性兜底）。
 * @returns {{ok: boolean, path: string, detectedMime: string|null, bytes: number, reason?: string}}
 */
export function inspectArtifact(filePath, mimeHint = null) {
  if (!filePath) return { ok: false, path: filePath, detectedMime: null, bytes: 0, reason: 'no-path' }
  try {
    const resolved = path.isAbsolute(filePath) ? filePath : path.resolve(process.cwd(), filePath)
    // 先 stat 拒超大文件（不读入内存即拒绝——正常产物远小于 5MB）
    const stat = fs.statSync(resolved)
    if (stat.size > MAX_ARTIFACT_BYTES) return { ok: false, path: filePath, detectedMime: null, bytes: stat.size, reason: 'too-large' }
    const buf = fs.readFileSync(resolved)
    if (buf.length < 4) return { ok: false, path: filePath, detectedMime: null, bytes: buf.length, reason: 'too-small' }
    const magic = buf.subarray(0, 12).toString('ascii')
    const hex = buf.subarray(0, 4).toString('hex')
    let detected = null
    if (hex.startsWith('89504e47')) detected = 'image/png'
    else if (hex.startsWith('ffd8ff')) detected = 'image/jpeg'
    else if (magic.startsWith('RIFF') && magic.slice(8, 12) === 'WEBP') detected = 'image/webp'
    else if (magic.startsWith('GIF8')) detected = 'image/gif'
    else if (magic.slice(4, 8) === 'ftyp') detected = 'video/mp4'
    else if (magic.startsWith('RIFF') && magic.slice(8, 12) === 'WAVE') detected = 'audio/wav'
    else if (magic.startsWith('ID3') || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) detected = 'audio/mpeg'
    else if (magic.startsWith('%PDF')) detected = 'application/pdf'
    if (!detected) return { ok: false, path: filePath, detectedMime: null, bytes: buf.length, reason: 'unknown-magic' }
    if (typeof mimeHint === 'string' && mimeHint && mimeHint !== detected) {
      const family = mimeHint.split('/')[0]
      const detFamily = detected.split('/')[0]
      if (family !== detFamily) {
        return { ok: false, path: filePath, detectedMime: detected, bytes: buf.length, reason: 'mime-mismatch', declared: mimeHint }
      }
    }
    return { ok: true, path: filePath, detectedMime: detected, bytes: buf.length }
  } catch (error) {
    return { ok: false, path: filePath, detectedMime: null, bytes: 0, reason: 'missing', error: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 结果级产物校验：value.artifacts[]（可缺省——缺省不拦截，保持旧行为）逐项魔数校验；
 * 任何一项非法 → 整体不通过（节点 failed，产物审计留痕）。
 * @returns {{ok: boolean, reports: Array, reasons: string[]}}
 */
/**
 * base64 图片物化：从 node.input（字符串/对象递归）提取
 * ① data:image/<t>;base64,<data> ② {image_base64, mime}（对象 —— mime 缺省 image/png），
 * 解码写入 store.dir/media/（插件自有目录，子 Agent read_image 可读绝对路径），
 * 并把 node.input/input_refs 改注入文件指针（避免超大 b64 占用 prompt token）。
 * @returns {{node: object, files: string[], error: string|null}}
 */
export function materializeBase64Images(store, node, enabled = true) {
  if (!enabled || !node) return { node, files: [], error: null }
  const outFiles = []
  let seen = 0
  const rebuild = (v, kPath) => { // 参数不得命名 path（遮蔽 node:path 导入 → path.join 崩溃）
    if (typeof v === 'string') {
      // 内嵌匹配（前缀文字可保留）：替换匹配段为文件指针；payload 字符集非法 → 明确失败
      const m = /data:image\/([a-z0-9.+-]+);base64,([^ \t\r\n]+)/i.exec(v)
      if (!m) return v
      if (!/^[A-Za-z0-9+/=]+$/.test(m[2])) throw new Error('invalid-base64-payload: ' + m[2].slice(0, 16))
      if (m[2].length > MAX_ARTIFACT_B64_CHARS) throw new Error(`base64-image-too-large: ${m[2].length} chars (> ${MAX_ARTIFACT_B64_CHARS})`)
      const ext = imgExt(m[1])
      const file = path.join(store.dir, 'media', `${node.id ?? 'n'}-${(seen++)}${ext}`)
      try {
        const buf = Buffer.from(m[2], 'base64')
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, buf)
        outFiles.push(file)
      } catch (e) {
        throw new Error('decode: ' + (e instanceof Error ? e.message : String(e)))
      }
      return v.slice(0, m.index) + `[图片数据: ${file}]` + v.slice(m.index + m[0].length)
    }
    if (Array.isArray(v)) return v.map((x) => rebuild(x, kPath))
    if (v && typeof v === 'object') {
      // 对象形态：{image_base64: <data>, mime?: image/png}
      if (typeof v.image_base64 === 'string' && v.image_base64.length > 0) {
        if (v.image_base64.length > MAX_ARTIFACT_B64_CHARS) throw new Error(`base64-image-too-large: ${v.image_base64.length} chars (> ${MAX_ARTIFACT_B64_CHARS})`)
        const mime = /^image\//i.test(String(v.mime ?? 'image/png')) ? v.mime : 'image/png'
        const ext = imgExt(String(mime).split('/')[1] ?? 'png')
        const file = path.join(store.dir, 'media', `${node.id ?? 'n'}-${(seen++)}${ext}`)
        try {
          const buf = Buffer.from(v.image_base64, 'base64')
          fs.mkdirSync(path.dirname(file), { recursive: true })
          fs.writeFileSync(file, buf)
          outFiles.push(file)
          return { ...v, image_base64: undefined, image_path: file }
        } catch (e) {
          throw new Error('decode: ' + (e instanceof Error ? e.message : String(e)))
        }
      }
      const out = {}
      for (const [k, x] of Object.entries(v)) out[k] = rebuild(x, kPath + '.' + k)
      return out
    }
    return v
  }
  try {
    const newInput = rebuild(node.input ?? null, 'input')
    const refs = Array.isArray(node.input_refs) ? [...node.input_refs] : []
    for (const f of outFiles) if (!refs.includes(f)) refs.push(f)
    return { node: { ...node, input: newInput, input_refs: refs.length > 0 ? refs : node.input_refs }, files: outFiles, error: null }
  } catch (e) {
    return { node, files: [], error: e instanceof Error ? e.message : String(e) }
  }
}

/** MIME 类型 → 扩展名（安全白名单）。 */
function imgExt(mimeType) {
  const t = String(mimeType ?? '').toLowerCase().split('+')[0].replace(/[^a-z0-9]/g, '')
  return { png: '.png', jpeg: '.jpg', jpg: '.jpg', webp: '.webp', gif: '.gif', bmp: '.bmp', svg: '.svg' }[t] ?? '.png'
}

/**
 * 产物魔数校验（Rule First，）：文件头识别 mime（png/jpeg/webp/gif/mp4/mp3/wav/pdf）。
 * 相对路径按执行器工作区（继承宿主 cwd）解析；mimeHint 仅允许同族（image/audio/video/application）放宽，
 * 具体声明与魔数不一致（如声明 png 实为 jpeg）→ 拒绝（产物可信性兜底）。
 * @returns {{ok: boolean, path: string, detectedMime: string|null, bytes: number, reason?: string}}
 */
export function checkArtifacts(value) {
  const list = value?.artifacts
  if (!Array.isArray(list) || list.length === 0) return { ok: true, reports: [], reasons: [] }
  const reports = list.map((a) => {
    const mime = typeof a?.mime === 'string' && a.mime ? a.mime : null
    return { ...inspectArtifact(a?.path, mime), declared: mime }
  })
  const failed = reports.filter((r) => !r.ok)
  return {
    ok: failed.length === 0,
    reports,
    reasons: failed.map((r) => `${r.path}: ${r.reason}${r.detectedMime ? ' (detected ' + r.detectedMime + ')' : ''}${r.declared ? ' (declared ' + r.declared + ')' : ''}`)
  }
}

/** 递归剥掉引擎侧规则键（min/max/pattern）。 */
function projectSchema(node) {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (['min', 'max', 'pattern'].includes(key)) continue
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, projectSchema(v)]))
    } else if (key === 'items') {
      out.items = projectSchema(value)
    } else if (key === 'oneOf' && Array.isArray(value)) {
      out.oneOf = value.map((branch) => projectSchema(branch))
    } else {
      out[key] = Array.isArray(value) ? value.map((v) => (v && typeof v === 'object' ? projectSchema(v) : v)) : value
    }
  }
  return out
}

function serializeSchema(node) {
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (['min', 'max', 'pattern'].includes(key)) continue
    out[key] = Array.isArray(value) ? value.map((v) => (v && typeof v === 'object' ? serializeSchema(v) : v)) : value
  }
  return out
}

/** Gate 0 确定性校验（纯代码，规则优先：不调用模型）。 */
function runGate0(schema, value) {
  if (schema === undefined || schema === null) return { ok: true, violations: [] }
  return gate0Check(schema, value)
}
// ─────────────────────── 单轮 chat 执行模式 ───────────────────────

/** 需要工具/文件访问的节点类型关键词（auto 模式下走 agent 子智能体）。 */
const TOOL_NEEDED_PATTERN = /document|file|code|verify|search|extract_from|web|pdf|excel|csv|repo|image|photo|screenshot|vision|audio|video|media|avatar|poster|\u622a\u56fe|\u56fe\u7247|\u97f3\u9891|\u89c6\u9891|\u914d\u56fe/i

/** 媒体扩展名 / MIME / data-URL 识别（用于输入路由与诚实诊断）。 */
const MEDIA_EXT = /(?:png|jpe?g|webp|gif|bmp|svg|mp4|mov|webm|mkv|mp3|wav|flac|ogg|m4a|pdf)$/i
const MEDIA_MIME = /data:(image|audio|video|application\/pdf)/i

/**
 * 模型是否声明图像输入：以宿主 llm.resolveModelInfo 的 inputModalities 为权威——
 * 图片任务 + 模型未声明 image → 执行前确定性拦截（不生成，杜绝文本模型"编造读图证据"）；
 * 无法判定（无 llm/无模态声明/异常）→ 放行（保持旧行为，不阻断）。
 */
export async function modelAcceptsImage(ctx, model, signal) {
  if (!model || !ctx) return true
  try {
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : null
    if (!llm || typeof llm.resolveModelInfo !== 'function') return true
    const info = await llm.resolveModelInfo(model.provider, model.id, signal)
    if (!info || !Array.isArray(info.inputModalities)) return true
    return info.inputModalities.includes('image')
  } catch {
    return true
  }
}

/**
 * 媒体检测：递归扫描 node.input / node.input_refs 中的扩展名、MIME、base64 前缀、URL 后缀。
 * 纯函数——执行路由与诊断共用（图片 → 强制 agent 可读图；音视频 → 按 mediaPolicy 诚实降级）。
 * @param {object} node
 * @returns {{hasImage: boolean, hasAudio: boolean, hasVideo: boolean, hasMedia: boolean, refs: string[]}}
 */
export function detectMedia(node) {
  const out = { hasImage: false, hasAudio: false, hasVideo: false, hasMedia: false, refs: [] }
  const scan = (v) => {
    if (typeof v === 'string') {
      const s = v.trim()
      if (!s) return
      if (MEDIA_MIME.test(s) || /^data:[a-z]+\/[a-z0-9.+-]+;base64,/.test(s)) {
        const m = /^data:(image|audio|video|application\/pdf)/i.exec(s)
        mark(m ? m[1] : null)
        if (!out.refs.includes(s.slice(0, 64))) out.refs.push(s.slice(0, 64))
        return
      }
      if (/^https?:\/\//i.test(s)) {
        const ext = /[^?#]+$/.exec(s)?.[0]?.match(MEDIA_EXT)?.[0]
        if (ext) mark(ext)
        return
      }
      const ext = s.match(MEDIA_EXT)?.[0]
      if (ext) mark(ext)
      return
    }
    if (Array.isArray(v)) { for (const x of v) scan(x); return }
    if (v && typeof v === 'object') { for (const x of Object.values(v)) scan(x) }
  }
  const mark = (type) => {
    const t = String(type ?? '').toLowerCase()
    if (t === 'image' || /^(png|jpe?g|webp|gif|bmp|svg)$/.test(t)) out.hasImage = true
    else if (t === 'audio' || /^(mp3|wav|flac|ogg|m4a)$/.test(t)) out.hasAudio = true
    else if (t === 'video' || /^(mp4|mov|webm|mkv)$/.test(t)) out.hasVideo = true
  }
  scan(node?.input ?? null)
  scan(node?.input_refs ?? null)
  out.hasMedia = out.hasImage || out.hasAudio || out.hasVideo
  return out
}

/**
 * 执行模式判定：
 *   - node.execution_mode 显式指定（'chat' | 'agent'）；
 *   - 缺省 'auto'：无文件输入引用且非工具密集型任务类型 → chat（单轮，成本/延迟可控）；
 *     有文件引用或文档/代码类任务 → agent（子智能体可读文件/搜索/验证）。
 * @param {object} node
 * @returns {'chat'|'agent'}
 */
export function executionModeOf(node) {
  // 媒体输入强制 agent：chat 单轮无工具，图片/音视频引用必须走子智能体（read_image/MCP 可及）
  if (detectMedia(node).hasMedia) return 'agent'
  if (node.execution_mode === 'chat' || node.execution_mode === 'agent') return node.execution_mode
  const hasFileRefs = Array.isArray(node.input_refs) && node.input_refs.length > 0
  const textTask = typeof node.input === 'string' || node.input === null || node.input === undefined || (node.input && !node.input_refs)
  if (!hasFileRefs && textTask && !TOOL_NEEDED_PATTERN.test(node.taskType ?? '')) return 'chat'
  return 'agent'
}

/**
 * 单轮 LLM 生成（复用 DSH LlmRuntime.stream；无子智能体循环 → 输出/成本完全可控）。
 * 失败（非 JSON）时按修正提示重试一次。
 * @param {object} ctx Cordis Context（经 args.ctx 传入）
 * @param {object} model 模型注册表条目（provider/model/maxOutputTokens）
 * @param {string} prompt 执行器提示词
 * @param {AbortSignal} signal
 * @returns {Promise<{ok: boolean, output?: any, usage: {input:number,output:number,cached:number}, error?: string}>}
 */
export async function runChatCompletion(ctx, model, prompt, signal, opts = {}) {
  const llm = ctx?.get?.('llm')
  if (!llm) return { ok: false, usage: emptyUsage(), error: 'llm service unavailable' }
  // raw 模式——生成器需要**纯文本**产出（如 L0 函数代码），不强制 JSON 契约；
  // JSON 修正重试（attempt 1 的 REMINDER）只对 JSON 模式有意义
  const raw = opts.raw === true
  const system = typeof opts.system === 'string' ? opts.system : 'You are a focused structured task executor. Respond with a SINGLE JSON object only — no prose, no markdown fences.'
  let lastError = null
  // 分支：非 raw 解析失败此前只回 error，丢失 finish=max-tokens → 恢复引擎无法判 CONTEXT_FAILURE；
  // 这里保留每次 attempt 的 finish 原因，失败返回时带出 max-tokens，供自动拆解使用。
  let lastFinishReason = null
  const usage = emptyUsage()
  // 删除 `(raw ? 1 : 1)` 恒真死条件——raw 与 JSON 都允许 1 次重试；
  // 重试提示按 raw/JSON 模式分支：此前非 raw（普通 JSON 任务）重试误用 L0 专用
  // "plain JavaScript function source" 文案，会诱导模型输出代码而非合法 JSON
  for (let attempt = 0; attempt <= 1; attempt++) {
    const userText = attempt === 0
      ? prompt
      : raw
        ? `${prompt}\n\nREMINDER: your previous answer was empty or unusable. Reply with ONLY the plain JavaScript function source (function run(input){...}) — no prose, no markdown fences. If you cannot write it safely, reply with {"error":"reason"}.`
        : `${prompt}\n\nREMINDER: your previous answer was empty or unusable. Reply with ONLY a single legal JSON object — no prose, no markdown fences. If you cannot complete it safely, reply with {"error":"reason"}.`
    const chunks = []
    const chunkTypes = new Set()
    let finishReason = null
    try {
      const stream = llm.stream({
        provider: model.provider,
        model: model.id,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
        // opts.maxTokens（生成器等推理链较长的调用显式放宽——2048 会在 reasoning 阶段触顶，正文缺失）
        maxTokens: opts.maxTokens ?? model.maxOutputTokens ?? 2048,
        // signal 归一化：null/undefined 一律不传该字段——DSH pi-ai 适配器对"非 undefined"信号做
        // AbortSignal.any([signal, consumer.signal])，传 null 会抛 TypeError → 适配器边界转成
        // "无文本的 error finish chunk"（UI 后台评测/signal 缺失路径曾因此空流失败，修复）
        ...signal ? { signal } : {}
      })
      for await (const chunk of stream) {
        chunkTypes.add(chunk.type ?? '?')
        if (chunk.type === 'text-delta') chunks.push(chunk.text)
        // block-end 的完整文本只作为"无 delta 时的回退"，避免与增量 delta 重复拼接
        // 文本字段多键兜底（block.text / block.content / block.value——不同适配器字段名不一）
        else if (chunk.type === 'block-end' && chunks.length === 0) {
          const b = chunk.block ?? {}
          const t = typeof b.content === 'string' ? b.content : (typeof b.text === 'string' ? b.text : (typeof b.value === 'string' ? b.value : null))
          if (typeof t === 'string' && t.trim() !== '') chunks.push(t)
        }
        // 其他文本型块（message/assistant/text/delta 单发块）——仅在尚无文本时兜底采集
        else if (chunks.length === 0 && ['text', 'message', 'assistant', 'delta'].includes(chunk.type) && typeof chunk.text === 'string' && chunk.text.trim() !== '') chunks.push(chunk.text)
        else if (chunk.type === 'usage') {
          // 同 collectUsage：inputTokens 未缓存 → input 计入缓存读/写总量（计费输入总量）
          const cached = (chunk.usage.cacheReadTokens ?? 0) + (chunk.usage.cacheWriteTokens ?? 0)
          usage.input += (chunk.usage.inputTokens ?? 0) + cached
          usage.cached += cached
          usage.output += chunk.usage.outputTokens ?? 0
        } else if (chunk.type === 'finish') finishReason = chunk.reason
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      lastFinishReason = 'error'
      continue
    }
    const text = chunks.join('')
    if (raw) return { ok: true, output: text, usage, stopReason: finishReason ?? 'completed', chunkTypes: [...chunkTypes] }
    const parsed = parseJsonText(text)
    if (parsed) return { ok: true, output: parsed, usage, stopReason: 'completed' }
    lastFinishReason = finishReason ?? 'error'
    lastError = `response is not a valid JSON object (finish: ${finishReason ?? '?'}, length ${text.length})`
  }
  return { ok: false, usage, error: lastError ?? 'unknown failure', stopReason: lastFinishReason === 'max-tokens' ? 'max-tokens' : 'error' }
}

/** 从模型文本里抽取 JSON：（剥围栏 → 整体解析 → 首尾大括号截取）。 */
export function parseJsonText(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const stripped = text.trim()
    .replace(/^```(?:json)?\s*/m, '')
    .replace(/\s*```\s*$/m, '')
    .trim()
  const candidates = [stripped]
  const first = stripped.indexOf('{')
  const last = stripped.lastIndexOf('}')
  if (first >= 0 && last > first) candidates.push(stripped.slice(first, last + 1))
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate)
      // 结构化契约要求 object 根（与执行器输出的 prompt schema 一致）
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
    } catch {
      /* 尝试下一个候选 */
    }
  }
  return null
}

function emptyUsage() {
  return { input: 0, output: 0, cached: 0 }
}

// ─────────────────────── L2 语义（近重复）缓存 ───────────────────────

/** L2 语义缓存默认相似度阈值（保守：必须高度近重复才回放；≤0 关闭）。 */
export const DEFAULT_L2_THRESHOLD = 0.88

/**
 * 语义归一化：小写 + 空白折叠（"张三  电话 138…"与"张三电话138…"同类比较）。
 * 仅文本输入适用；非字符串返回 null（调用方跳过）。
 */
export function normalizeSemanticText(value) {
  if (typeof value !== 'string') return null
  return value.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * 近重复相似度（0..1）：3-gram Jaccard × 长度差折价（长度差 > 50% 按比例惩罚）。
 * 纯代码近似语义一致性（无 embedding 服务——复用 DSH 现有能力约束，不另开发）。
 */
export function semanticSimilarity(a, b) {
  const na = normalizeSemanticText(a)
  const nb = normalizeSemanticText(b)
  if (na === null || nb === null) return 0
  if (na === nb) return 1
  if (na.length === 0 || nb.length === 0) return 0
  const grams = (t) => {
    const s = new Set()
    if (t.length <= 3) s.add(t)
    else for (let i = 0; i + 2 < t.length; i++) s.add(t.slice(i, i + 3))
    return s
  }
  const gramsJ = (x, y) => {
    const A = grams(x)
    const B = grams(y)
    let inter = 0
    for (const g of A) if (B.has(g)) inter++
    const union = A.size + B.size - inter || 1
    return inter / union
  }
  // 双表示取最优：原始归一化 + 去空白紧凑（中文/英文"空格差异"在紧凑视图完全一致——
  // 3-gram 对空格位移极敏感，仅靠原始视图会把"张三 电话 138…"误判为不同题）
  let jaccard = gramsJ(na, nb)
  const ca = na.replace(/\s+/g, '')
  const cb = nb.replace(/\s+/g, '')
  if (ca !== na || cb !== nb) jaccard = Math.max(jaccard, gramsJ(ca, cb))
  // 长度差折价（紧凑视图）：相差占长的比例 ×0.5 → 长文本仅少量词差异时折价小，改题折价大
  const maxLen = Math.max(ca.length, cb.length)
  const lenPenalty = maxLen > 0 ? 1 - Math.min(1, Math.abs(ca.length - cb.length) / maxLen * 0.5) : 1
  return round4(jaccard * lenPenalty)
}

/**
 * L2 近重复缓存检索：同 taskType + prompt/model/knowledge 版本中，取输入文本相似度
 * ≥ 阈值的最优命中（无 embedding 服务的保守近似；阈值 ≤0 关闭；旧记录无 inputText 跳过）。
 * @returns {{row: object, sim: number} | null}
 */
export function semanticCacheHit(store, node, opts = {}) {
  const threshold = Number.isFinite(Number(opts.threshold)) ? Number(opts.threshold) : DEFAULT_L2_THRESHOLD
  if (!(threshold > 0)) return null
  if (!node || typeof node?.input !== 'string' || node.input_refs) return null
  const taskType = node.taskType ?? 'unknown'
  const ttlMs = Number(opts.ttlMs) || 0
  // taskType 索引粗筛（同一任务类型通常只有几十行；跳过版本不同/已失效/同 key 行再算相似度）
  const rows = store.indexed('cache', 'taskType', taskType).filter((r) =>
    r.promptVersion === opts.promptVersion &&
    r.modelVersion === opts.modelVersion &&
    r.knowledgeVersion === opts.knowledgeVersion &&
    r.valid !== false &&
    cacheFresh(r, ttlMs) &&
    typeof r.inputText === 'string' && r.inputText.length > 0 &&
    r.key !== cacheKey(node, opts.promptVersion, opts.modelVersion, opts.knowledgeVersion)
  ).slice(-100) // 最近 100 个候选封顶（近重复取"新近同题"；总行数 2000 时防相似度全扫）
  let best = null
  for (const row of rows) {
    const sim = semanticSimilarity(node.input, row.inputText)
    if (sim >= threshold && (!best || sim > best.sim)) best = { row, sim }
  }
  return best
}
/**
 * 剔除未声明顶层键（Rule First 严格性细化）：schema 声明 additionalProperties:false 时，
 * 模型多写的"习惯性元键"（如本地模型在 _selfcheck 之外再输出 confidence/evidence）不应让整份
 * 合法结果失败——剔除并记录（strippedKeys 审计可查）；必需性/类型/枚举/正则校验仍严格。
 * @param {*} value 归一后的对象
 * @param {object} schema 契约 schema
 * @returns {{value: *, strippedKeys: string[]}}
 */
export function stripUndeclared(value, schema) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { value, strippedKeys: [] }
  if (!schema || schema.additionalProperties !== false) return { value, strippedKeys: [] }
  const declared = new Set(Object.keys(schema.properties ?? {}))
  const strippedKeys = Object.keys(value).filter((k) => !declared.has(k))
  if (strippedKeys.length === 0) return { value, strippedKeys }
  const out = {}
  for (const [k, v] of Object.entries(value)) if (declared.has(k)) out[k] = v
  return { value: out, strippedKeys }
}

/**
 * 键名模糊归一：把模型输出中"近似键"重命名为 schema 声明的必填键。
 * 本地小模型（如 Qwen 9B）不严格遵守字段名（输出 output 而非 result 等），
 * 归一后让 Gate0 的确定性校验通过；若仍有未归一字段则保持原样（继续失败并记录）。
 * @param {*} value 模型输出对象
 * @param {object} schema 契约 schema（含 _selfcheck）
 * @returns {*} 归一后的对象
 */
export function normalizeBySchema(value, schema) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  if (!schema || typeof schema !== 'object') return value
  const declared = schema.properties ?? {}
  const keys = Object.keys(value)
  let changed = false
  const out = { ...value }
  for (const [field, fieldSchema] of Object.entries(declared)) {
    if (out[field] !== undefined) continue
    // 找与必填键“近似”的实际键（归一相等/同义词/编辑距离≤2）
    const match = keys.find((k) => k !== field && keySimilar(k, field))
    if (match !== undefined) {
      out[field] = value[match]
      delete out[match]
      changed = true
    }
  }
  // 深度归一（数组 items/嵌套对象），处理 result.array 内层对象字段
  if (changed || Object.keys(out).length !== keys.length || Array.isArray(out.result)) {
    for (const [field, fieldSchema] of Object.entries(declared)) {
      if (Array.isArray(out[field]) && fieldSchema?.items) {
        out[field] = out[field].map((item) => normalizeBySchema(item, fieldSchema.items))
      } else if (out[field] && typeof out[field] === 'object' && fieldSchema?.properties) {
        out[field] = normalizeBySchema(out[field], fieldSchema)
      }
    }
  }
  return out
}

/** 键名归一化：小写 + 去下划线/连字符/空格（output == OUTPUT == output_ == output）。 */
function normalizeKey(key) {
  return String(key).toLowerCase().replace(/[_\-\s]+/g, '')
}

/** 常见字段同义词（本地小模型倾向换名输出：output→result、回复→answer…）。 */
const KEY_SYNONYMS = {
  result: ['output', 'out', 'reply', 'answer', 'response', 'data', 'value', 'results', '内容', '结果', 'classifications', 'classes', 'entries', 'items', 'list', 'records', 'rows', 'labels', 'sentiments'],
  output: ['result', 'out', 'response', 'reply'],
  content: ['text', 'body', '内容'],
  text: ['content', '内容', '文本'],
  answer: ['reply', 'response', 'result', 'output', '回复', '回答'],
  sentiment: ['label', 'sent', 'emotion', '情感', '意见'],
  keywords: ['keyword', 'words', 'term', 'terms', '关键词', '标签'],
  evidence: ['proof', 'reason', '依据'],
  confidence: ['score', 'conf', '可靠性'],
  completed: ['done', 'finished', '完成项'],
  missing: ['absent', 'missing_items', '缺失']
}

/** 编辑距离（≤2 视为近键；键长过短不做模糊，避免误伤）。 */
function editDistance(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 99
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)])
  for (let j = 0; j <= b.length; j++) dp[0][j] = j
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      )
    }
  }
  return dp[a.length][b.length]
}

/** 两键是否近似（归一相等 / 包含 / 同义词 / 编辑距离 ≤2）。 */
function keySimilar(a, b) {
  const na = normalizeKey(a)
  const nb = normalizeKey(b)
  if (na === nb) return true
  if (na.length >= 4 && nb.length >= 4 && (na.includes(nb) || nb.includes(na))) return true
  const syn = KEY_SYNONYMS[nb] ?? KEY_SYNONYMS[na] ?? []
  if (syn.some((s) => normalizeKey(s) === na || normalizeKey(s) === nb)) return true
  return na.length >= 4 && nb.length >= 4 && editDistance(na, nb) <= 2
}
