/**
 * Cortex 看门狗：跨工作区定时任务注入 + 目标达成自动评估改进循环。
 *
 * 两个能力：
 * 1. 给某 DSH 工作区的某对话设置任务，按 at / after / every 三类规则（对齐 dsh-schedule
 *    语义，every 下限 300s）定时「官方 inbox 通道（agent.followup）」注入执行；
 *    支持新增工作区（直接用 ctx.workspaceRegistry.create）、新增对话（workspace.sessionIds 最新会话）。
 * 2. 在对话中设置目标列表；看门狗注入的任务（或用户消息）执行完（对话完成后），
 *    自动用大模型围绕目标「客观分析检查 + 汇总评估 + 列改进意见」，回注给对话继续执行，
 *    直至判定目标达成（met+score 双保险）或达到 maxRounds（exhausted）。
 *
 * 关键约束（用户强约束）：插件绝不手工写会话事件（session events 由宿主管理）——
 * 所有注入只走 agent.followup（inbox 通道，宿主 append 非 surface 事件，模型可见、用户可见）。
 *
 * 存储：复用 JsonlStore（watchdog_rules / watchdog_runs / watchdog_windows 三库）。
 * 模型调用：复用 runChatCompletion + service.recordSCall（S 档记账/配额口径统一）；
 * 模型链：规则指定 evalModel → 会话最后 request/header 模型（排除 L1）→ strongestOf。
 * @module dsh-cortex/watchdog
 */

import { runChatCompletion, parseJsonText } from './engine/executor.js'
import { calibrationSamplesOf, buildCalibrationSection } from './engine/calibration.js'
// DSH 0.2.2-rc.5 适配：Session.events/sessionPersistence.inspect/agents.resume(AgentHandle)/goals(GoalRef)/resolveByPath(Promise)/timer(函数 disposer) 的差异统一收敛在兼容层
import { sessionEventsOf, sessionEventsReadOf, sessionEventCountOf, workspaceByPath, unwrapAgentHandle, goalRefOf, cancelTimer, readStoredSessionEvents, storedSessionEventCountOf, timerOf } from './engine/dsh-compat.js'

// 模块级缓存式动态 import dsh-llm：保持 optional peerDep 语义（测试/裁剪环境可缺省），
// 同时避免每次构造用户消息重复解析模块——首次成功后复用同一模块实例。
let _llmMsgCache = null
const _llmMsgMod = () => (_llmMsgCache ??= import('@deepseek-ai/dsh-llm'))

/** 配置默认（intervalSeconds 与 every 下限均对齐 dsh-schedule：≥300s）。 */
export const WATCHDOG_DEFAULTS = Object.freeze({
  tickMs: 30000,            // 调度 tick 间隔（0 = 禁用，测试豁免）
  maxInjectPerTick: 5,      // 单 tick 最大注入数（防注入风暴）
  maxEvalsPerTick: 2,       // 单 tick 最大评估数（成本保护）
  evalGraceMs: 5 * 60 * 1000, // 会话下线后评估宽限（等待持久化落盘）
  skipThrottleMs: 5 * 60 * 1000, // skip 留音节流
  runKeep: 500,             // 运行流水保留上限
  maxRounds: 5,             // 目标循环默认轮次上限
  metThreshold: 0.7,        // 目标达成判定阈值（met 且 score≥阈值）
  intervalSeconds: 300,     // goal-loop mode:'every' 默认重注周期
  transcriptMaxMessages: 30,  // 评估转录最近消息条数
  transcriptMaxChars: 8000    // 评估转录最大字符数
})

/** at/after/every 的规则类型标签（错误信息用）。 */
const RULE_LABEL = { at: 'at 时刻', after: 'after 延迟', every: 'every 周期' }

/** 全局工作区间行键（区间为通用配置——单一 JSONL 行 last-write-wins）。 */
const GLOBAL_WIN_KEY = 'win-global'

/** 18:00-09:00 跨午夜区间允许（end<start）；HH:MM 合法性。 */
export function isValidHhMm(v) {
  if (typeof v !== 'string') return false
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(v)
  return m !== null
}

/**
 * 工作区间判定（纯函数，本地时间；与"本地日历"语义一致）。
 * @param {{start?:string,end?:string,days?:string[]}|null} window 工作区间（null/无字段=全天）
 * @param {Date|number} now
 * @returns {boolean} 当前是否处于工作区间内
 */
export function inWorkWindow(window, now = new Date()) {
  if (!window || !isValidHhMm(window.start) || !isValidHhMm(window.end)) return true
  const d = now instanceof Date ? now : new Date(now)
  if (Array.isArray(window.days) && window.days.length > 0 && !window.days.includes(String(d.getDay()))) return false
  const mins = d.getHours() * 60 + d.getMinutes()
  const [sh, sm] = window.start.split(':').map(Number)
  const [eh, em] = window.end.split(':').map(Number)
  const s = sh * 60 + sm
  const e = eh * 60 + em
  if (s === e) return true // start==end 视为全天
  if (e > s) return mins >= s && mins < e
  return mins >= s || mins < e // 跨午夜区间（如 22:00-06:00）
}

/**
 * 规则到期判定（纯函数）。
 * 语义：state 非 active → 不 due；endAt 已到 → {expired:true}（定时中止，转 expired）；
 * startAt 未到 → 不 due；at/after 一次性，every/interval 周期循环；count 满 → finished done。
 * @param {object} rule watchdog_rules 行
 * @param {Date|number} now
 * @returns {{due:boolean, expired?:boolean, finished?:'done'}|null}
 */
export function computeDue(rule, now = Date.now()) {
  if (rule?.state !== 'active') return { due: false }
  const t = typeof now === 'number' ? new Date(now) : now
  const nowMs = t.getTime()
  const sc = rule.kind === 'schedule' ? (rule.schedule ?? {}) : null
  const goal = rule.kind === 'goal-loop' ? (rule.goal ?? {}) : null
  // 定时中止：endAt 已到 → 一次性过期（endAt 为 null = 不限制结束，永不到期）
  if (typeof sc?.endAt === 'string' || typeof goal?.endAt === 'string') {
    const endAt = Date.parse(sc?.endAt ?? goal?.endAt)
    if (Number.isFinite(endAt) && nowMs >= endAt) return { due: false, expired: true }
  }
  // 周期判定（schedule every 与 goal-loop mode:'every' 共用——intervalSeconds 为周期）
  const everySec = sc?.everySeconds ?? (goal?.mode === 'every' ? goal.intervalSeconds : null)
  const count = sc?.count ?? null
  const fires = rule.progress?.fires ?? rule.progress?.triggered ?? 0
  const startMs = Date.parse(sc?.startAt ?? goal?.startAt ?? rule.createdAt)
  const baseMs = Number.isFinite(startMs) ? startMs : new Date(rule.createdAt).getTime()
  // 定时开始：startAt 未到 → 不触发（at 规则取 max(at, startAt)，以 at 为准）
  if (Number.isFinite(startMs) && nowMs < startMs) return { due: false }
  if (sc?.at) {
    const atMs = Date.parse(sc.at)
    // 不可解析 at 显式不触发（原实现 NaN 比较恒 false → 脏数据"立即注入"）
    if (!Number.isFinite(atMs) || nowMs < atMs) return { due: false }
    if (rule.progress?.lastTriggeredAt) return { due: false } // 一次性：触发过即不再
    return { due: true, once: true }
  }
  if (sc?.afterSeconds != null) {
    const dueMs = baseMs + sc.afterSeconds * 1000
    if (nowMs < dueMs) return { due: false }
    if (rule.progress?.lastTriggeredAt) return { due: false }
    return { due: true, once: true }
  }
  if (everySec != null) {
    if (count != null && fires >= count) return { due: false, finished: 'done' }
    // goal mode:'every' 未启动时尽快首注（原实现周期未到被一律判定不 due——
    // 防停摆复注规则永远等不到首注；one-shot 分支有同名口径）
    if (rule.kind === 'goal-loop' && !rule.progress?.lastInjectedAt) return { due: true }
    const last = rule.progress?.lastTriggeredAt ? Date.parse(rule.progress.lastTriggeredAt) : baseMs
    if (nowMs - last >= everySec * 1000) return { due: true }
    return { due: false }
  }
  // goal-loop / task-list：无周期——首次（未注入过）即 due；已启动由评估/序列循环驱动
  if (rule.kind === 'goal-loop' || rule.kind === 'task-list') {
    if (!rule.progress?.lastInjectedAt) return { due: true }
    return { due: false }
  }
  return { due: false }
}

/**
 * 目标解析（纯函数，registry 注入以可单测）：workspaceId → get(id)；否则 path → resolveByPath；
 * sessionId 缺省 = 工作区最新会话（sessionIds[0]，每次触发时动态解析——支持新增工作区/新增对话）。
 * @returns {Promise<{ok:true, ws:object, workspaceId:string, sessionId:string}|{ok:false, reason:string, ws:object|null}>}
 */
export async function resolveTarget(rule, registry) {
  const t = rule?.target ?? {}
  let ws = null
  let workspaceId = t.workspaceId ?? null
  if (t.workspaceId) {
    ws = registry?.get?.(String(t.workspaceId)) ?? null
    if (ws) workspaceId = String(ws.id ?? t.workspaceId)
  }
  if (!ws && t.workspacePath) {
    // DSH 0.2.2-rc.5：workspaceRegistry.resolveByPath 返回 Promise（旧宿主为同步值）——兼容层 await 两代；
    // 路径不存在（rc.5 realpath 拒绝）按 null 处理 → 下方 workspace-not-found 业务原因（不再变成 tick 异常）。
    const found = await workspaceByPath(registry, t.workspacePath)
    if (found) { ws = found; workspaceId = String(found.id ?? workspaceId) }
  }
  // session 直指目标：无需工作区解析（用户显式指定对话）
  if (t.sessionId) {
    return { ok: true, ws, workspaceId: workspaceId ?? t.workspaceId ?? null, sessionId: String(t.sessionId) }
  }
  if (!ws) return { ok: false, reason: 'workspace-not-found', ws: null, workspaceId, sessionId: null }
  const sessionId = String(ws.sessionIds?.[0] ?? '')
  if (!sessionId) return { ok: false, reason: 'workspace:no-session', ws, workspaceId, sessionId: null }
  return { ok: true, ws, workspaceId, sessionId }
}

/**
 * CLI/REST 目标引用解析：`ws:<id|path>` / `session:<id>` → target 结构。
 * 先按 id 精确命中 registry；否则视为路径（resolveByPath 动态匹配——支持新增工作区）。
 */
export function resolveWorkspaceRef(registry, value) {
  const s = String(value ?? '')
  if (s.startsWith('session:')) return { sessionId: s.slice(8) }
  if (s.startsWith('ws:')) {
    const v = s.slice(3)
    const byId = registry?.get?.(v) ?? null
    if (byId) return { workspaceId: String(byId.id) }
    return { workspacePath: v }
  }
  return null
}

/**
 * 评估输出解析（纯函数）：契约 {met:boolean, score:0-1, summary:string, issues:[{goal,issue,suggestion}], remediation:string}。
 * 任何一个硬性字段非法 → null（调用方记 error run，连续失败跳过）。
 * @param {object|null} parsed parseJsonText 结果
 */
export function parseEvalOutput(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  if (typeof parsed.met !== 'boolean') return null
  const score = Number(parsed.score)
  if (!Number.isFinite(score) || score < 0 || score > 1) return null
  const summary = typeof parsed.summary === 'string' ? parsed.summary.slice(0, 300) : ''
  const remediation = typeof parsed.remediation === 'string' ? parsed.remediation : ''
  const issuesRaw = Array.isArray(parsed.issues) ? parsed.issues : []
  const issues = issuesRaw
    .filter((i) => i !== null && typeof i === 'object' && typeof i.issue === 'string')
    .slice(0, 10)
    .map((i) => ({ goal: typeof i.goal === 'string' ? i.goal : '', issue: i.issue, suggestion: typeof i.suggestion === 'string' ? i.suggestion : '' }))
  return { met: parsed.met, score, summary, issues, remediation }
}

/**
 * 对话完成判定（纯函数）：注入后水位推进 + agent 空闲即视为"当前对话已完成"。
 * 用户手动新消息也会推进 events.length、不重置水位、不打断循环（内容纳入评估）。
 */
export function isConversationDone({ status, eventsLen, watermarkSeq, graceExpired = false }) {
  if (!Number.isFinite(watermarkSeq) || watermarkSeq == null) return false
  if (!Number.isFinite(eventsLen) || eventsLen <= watermarkSeq) return false
  if (status === 'idle') return true
  return graceExpired && status === 'offline' // 会话下线 + 宽限已过：只读视图评估
}

/**
 * 评估提示词构建（纯函数）：目标列表 + 对话转录（截断）+ 可选校准样本（前车之鉴），
 * 要求输出单一 JSON。calibration 缺省 null → 不注入（提示体积与旧行为一致）。
 */
export function buildEvalPrompt(objectives, transcript, ruleId = null, maxChars = WATCHDOG_DEFAULTS.transcriptMaxChars, calibration = null) {
  const goals = (Array.isArray(objectives) ? objectives : []).map((g, i) => `${i + 1}. ${g}`).join('\n')
  const body = typeof transcript === 'string' ? transcript : JSON.stringify(transcript)
  const clipped = body.length > maxChars ? `${body.slice(0, maxChars)}…（截断）` : body
  return [
    '【看门狗目标评估】围绕以下目标，客观分析当前对话产出——依据证据，不奉承；',
    '该评估将决定是否达成目标、以及给对话回注什么改进意见：',
    '',
    '目标:',
    goals,
    '',
    '对话记录（最近消息，超长已截断）:',
    clipped,
    calibration ? buildCalibrationSection(calibration) : '',
    '',
    '返回单一 JSON（无其余文字、无 markdown 围栏）：',
    '{"met":true|false,"score":0-1,"summary":"≤120字汇总评估","issues":[{"goal":"涉及目标","issue":"问题","suggestion":"改进建议"}],"remediation":"给对话的一段可直接执行的改进指令（中文）"}'
  ].join('\n')
}

/** 评估系统指令（强制单 JSON，抑制散文）。 */
export const EVAL_SYSTEM = 'You are the objective evaluator of the Cortex watchdog loop. Reply with ONLY the JSON object — no prose, no reasoning, no markdown fences.'

/**
 * 下次触发时间派生（纯函数，页面/API 展示用）：
 * 周期规则=上次触发+周期；一次性规则=at/after 时刻（已触发→null）；goal one-shot 未启动=首次可达时刻；
 * 已到期（next<=now）→ null（页面显示"待触发/立即"）。非 active 状态 → null。
 */
export function deriveNextFireAt(rule, now = Date.now()) {
  if (rule?.state !== 'active') return null
  const sc = rule.schedule ?? {}
  const goal = rule.goal ?? {}
  const startMs = Date.parse(sc.startAt ?? goal.startAt ?? rule.createdAt)
  const base = Number.isFinite(startMs) ? startMs : new Date(rule.createdAt).getTime()
  if (sc.at != null) {
    // 与 computeDue 的 max(at, startAt) 口径一致（展示不再与实际触发错位）
    const atMs = Date.parse(sc.at)
    const eff = Number.isFinite(atMs) ? Math.max(atMs, base) : NaN
    if (!rule.progress?.lastTriggeredAt && Number.isFinite(eff) && eff > now) return eff
    return null
  }
  if (sc.afterSeconds != null) {
    const dueMs = base + sc.afterSeconds * 1000
    return !rule.progress?.lastTriggeredAt && dueMs > now ? dueMs : null
  }
  const everySec = sc.everySeconds ?? (goal.mode === 'every' ? goal.intervalSeconds : null)
  if (everySec != null) {
    const last = rule.progress?.lastTriggeredAt ? Date.parse(rule.progress.lastTriggeredAt) : base
    const next = last + everySec * 1000
    return next > now ? next : null
  }
  if (rule.kind === 'goal-loop') {
    if (!rule.progress?.lastInjectedAt) {
      const first = Math.max(base, now)
      return first > now ? first : null
    }
    return null
  }
  return null
}

/**
 * CLI flags 解析（纯函数）：提取 --key value（含 --key=value）对，剩余为正文。
 * @param {string} input
 * @returns {{flags:Record<string,string>, rest:string}}
 */
export function parseCliArgs(input) {
  // 词法级 token 化：支持引号内空格（--name "my task"、--key="a b"）；旧 split(/\s+/) 会把引号值拆碎
  // 并把半个引号 token 落进正文。
  const tokenize = (text) => {
    const s = String(text ?? '').trim()
    const out = []
    let cur = ''
    let quote = null
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (quote) { if (c === quote) quote = null; else cur += c; continue }
      if (c === '"' || c === "'") { quote = c; continue }
      if (/\s/.test(c)) { if (cur) { out.push(cur); cur = '' } continue }
      cur += c
    }
    if (cur) out.push(cur)
    return out
  }
  // 引号剥离（兼容未分组引号 token）——纯函数保持纯净
  const unquote = (s) => s.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
  const flags = {}
  const restParts = []
  const tokens = tokenize(input)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=')
      if (eq >= 2) { flags[tok.slice(2, eq)] = unquote(tokens[i].slice(eq + 1)) }
      else if (i + 1 < tokens.length && !tokens[i + 1].startsWith('--')) { flags[tok.slice(2)] = unquote(tokens[++i]) }
      else flags[tok.slice(2)] = ''
    } else restParts.push(tok)
  }
  return { flags, rest: restParts.join(' ') }
}

// ────────────────────────────── 服务 ──────────────────────────────

/**
 * 看门狗服务：tick 调度 + 注入 + 目标评估循环。
 * 构造解耦：ctx（cordis）、config（config.watchdog ?? {} 平铺）、service（CortexService：
 * strongestOf/recordSCall/activeModel/models——评估模型链与记账复用）。
 */
export class WatchdogService {
  constructor(ctx, config = {}, service = null) {
    this.ctx = ctx
    // 滤除 undefined 键——{ tickMs: undefined } 合并会覆盖默认 30000 且
    // startTick 对 NaN 判定失效（NaN<=0 为 false）→ setInterval(fn, NaN)≈15ms tick 风暴
    const def = {}
    for (const [k, v] of Object.entries(config)) if (v !== undefined) def[k] = v
    this.cfg = { ...WATCHDOG_DEFAULTS, ...def }
    this.service = service
    this.store = service?.store ?? null
    this._ticking = false
    this._timer = null
    this._tickStopped = false // tick 链终止标志（stop 后在途 tick 完成时不再重排）
    // 规则级互斥登记——tick 与 runNow 并发双注入的防护（注释原宣称实现缺失）
    this._firing = new Set() // ruleId -> firing
    this._runCount = null // 运行流水计数（懒初始化；_record 不再每次全量 filter）
    // rc.5：resume 冷会话返回 AgentHandle{agent,dispose}——句柄保留在此（会话注入后需继续存活到本轮跑完）；
    // 引用必须留住，避免句柄在 GC 后失去归属能力；停止/插件卸载时由 _releaseResumedHandles() 释放。
    this._resumedHandles = new Map() // sessionId -> AgentHandle
    this._lastTaskListReason = null // task-list 最近一次推进失败/等待原因（runNow 如实透传）
    // 评估失败连续计数（防空转：断言该评估跳过本轮；接入读取判定）
    this._evalFailures = new Map() // ruleId -> count
    this.log = ctx?.logger ?? console
  }

  // ── 存储读写 ──

  _rows(name) {
    return this.store ? this.store.query(name, () => true) : []
  }

  /** 运行流水（追加；保留上限后 compact 截断）。 */
  _record(type, rule, extra = {}) {
    if (!this.store) return
    this.store.append('watchdog_runs', {
      ruleId: rule?.id ?? null,
      ruleKind: rule?.kind ?? null,
      // rc.5/页面修复：记录规则名快照——规则被删或改名后历史流水仍能显示可读名称（旧行回退 ruleId）
      ruleName: rule?.name ?? null,
      type,
      sessionId: extra.sessionId ?? null,
      workspaceId: extra.workspaceId ?? null,
      at: extra.at ?? new Date().toISOString(),
      detail: extra.detail ?? null,
      eval: extra.eval ?? undefined,
      usage: extra.usage ?? undefined,
      cost: extra.cost ?? undefined
    })
    // 计数化（首次懒初始化 + 自增）——此前每票全量 filter（活动期每 tick ~7 条、数千行后 O(行数)/票）；
    // compact 后回填精确值
    if (this._runCount == null) this._runCount = this._rows('watchdog_runs').length
    this._runCount += 1
    // 松弛量（runKeep×1.5 才重写）——原实现每超限即全量重写一次（写放大））
    if (this._runCount > this.cfg.runKeep * 1.5) {
      this.store.compact('watchdog_runs', this.cfg.runKeep)
      this._runCount = this._rows('watchdog_runs').length
    }
  }

  /**
   * 规则更新（乐观并发：基于 updatedAt 的 CAS）。
   * 为什么不再无条件 last-write-wins：fireRule/evaluateGoal 在 await 注入或 LLM 期间持有旧快照，
   * 用户 pause/remove/改名后旧流程写回会把控制面状态覆盖回 active/done，甚至把 deleted:true 的规则复活。
   * 分支：当前行不存在/已删除 → 丢弃写入；updatedAt 与调用方快照不一致 → 放弃整行覆盖（保护用户操作）。
   */
  _updateRule(rule) {
    if (!rule?.id) return null
    const current = this.store?.get?.('watchdog_rules', rule.id)
    if (!current || current.deleted) return null
    // 初始 append 的规则没有 updatedAt；第一次更新时双方都缺失仍允许。任何一方有值时必须相等。
    if ((current.updatedAt ?? null) !== (rule.updatedAt ?? null)) return null
    // 分支：updatedAt 严格递增——同一毫秒内连续两次更新若拿到相同时间戳，旧快照的 CAS 会误匹配，
    // 把 await 期间用户 pause() 的规则被在飞 tick 用 active 快照覆盖回 active（CI 快环境可复现）。
    // 当前值不早于现在时前推 1ms，保证每次成功写入都有唯一、单调递增的版本标识。
    let nextMs = Date.now()
    const curMs = current.updatedAt ? Date.parse(current.updatedAt) : NaN
    if (Number.isFinite(curMs) && nextMs <= curMs) nextMs = curMs + 1
    rule.updatedAt = new Date(nextMs).toISOString()
    this.store?.update('watchdog_rules', rule)
    return rule
  }

  /** 规则列表（过滤墓碑，按创建时间倒序——新规则优先显示）。 */
  listRules(onlyActiveStates = false) {
    return this._rows('watchdog_rules')
      .filter((r) => !r.deleted)
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
  }

  getRule(id) {
    return this.store?.get('watchdog_rules', id) ?? null
  }

  listRuns(limit = 50) {
    const rows = this._rows('watchdog_runs').slice(-limit)
    return rows.reverse()
  }

  /**
   * 运行流水统计（页面 KPI 数据面）。
   * 为什么放服务端：页面过去用"最近 20 条"算"今日触发"（运行超过 20 条即低估），且规则删除后无法从
   * 规则列表回填名称。统计基于完整保留流水（runKeep 上限内，超出由 compact 截断——页面按"保留期"语义展示）。
   * @param {number|Date} [now]
   * @returns {{total:number,todayTriggers:number,byType:Record<string,number>}}
   */
  runStats(now = Date.now()) {
    const rows = this._rows('watchdog_runs')
    const byType = {}
    const day = now instanceof Date ? now : new Date(now)
    let todayTriggers = 0
    for (const row of rows) {
      const type = row?.type ?? 'unknown'
      byType[type] = (byType[type] ?? 0) + 1
      // "今日触发"只统计真正注入/手动/回注三类（与页面既有口径一致；eval/skip/complete 等不算触发）
      if (!['inject', 'manual', 'remedy'].includes(type)) continue
      const t = Date.parse(row?.at ?? '')
      if (!Number.isFinite(t)) continue
      const d = new Date(t)
      // 分支：本地日历日比较（页面 isToday 同口径）——at 以 UTC ISO 存储，直接截字符串会在东八区把凌晨算到前一天
      if (d.getFullYear() === day.getFullYear() && d.getMonth() === day.getMonth() && d.getDate() === day.getDate()) todayTriggers += 1
    }
    return { total: rows.length, todayTriggers, byType }
  }

  // ── 工作区间（**全局语义**——区间对所有任务统一生效，不再按工作区隔离；
  // 原 per-workspace 设计被用户修正为通用配置。键恒为 GLOBAL_WIN_KEY 单行） ──

  /** 查工作区间（全局单行；参数保留仅为兼容历史调用方）。 */
  windowFor(workspaceId, workspacePath) {
    const row = this.store?.get('watchdog_windows', GLOBAL_WIN_KEY)
    if (!row || row.deleted) return null
    return row
  }

  listWindows() {
    return this._rows('watchdog_windows').filter((w) => !w.deleted)
  }

  /** 设置工作区间（**全局**：对所有任务生效；start/end 为 HH:MM，支持跨午夜 end<start；
   * days 缺省=全部。老调用签名（workspaceId, workspacePath）参数保留但忽略——语义变更）。 */
  setWindow(workspaceId, workspacePath, start, end, days = null) {
    if (!isValidHhMm(start) || !isValidHhMm(end)) throw new Error('窗口时间须为 HH:MM（如 09:00-18:00；跨天如 22:00-06:00）')
    const cur = this.store?.get('watchdog_windows', GLOBAL_WIN_KEY)
    const row = {
      id: GLOBAL_WIN_KEY,
      workspaceId: null,
      workspacePath: null,
      start,
      end,
      days: Array.isArray(days) && days.length > 0 ? days.map(String) : null,
      deleted: false,
      createdAt: cur?.createdAt ?? new Date().toISOString()
    }
    this.store?.update('watchdog_windows', row)
    return this.store?.get('watchdog_windows', GLOBAL_WIN_KEY) ?? row
  }

  /** 清除工作区间（全局）。 */
  clearWindow(workspaceId, workspacePath) {
    const cur = this.store?.get('watchdog_windows', GLOBAL_WIN_KEY)
    if (!cur || cur.deleted) return null
    this.store?.update('watchdog_windows', { ...cur, deleted: true })
    return cur
  }

  /** 规则目标对应的工作区间（无配置 → null = 全天）。 */
  _windowForRule(rule) {
    const t = rule?.target ?? {}
    return this.windowFor(t.workspaceId ?? null, t.workspacePath ?? null)
  }

  // ── 规则创建/管理 ──

  /** 校验规则输入（CLI/REST/测试共用）；返回 {ok:true, ...}|{ok:false, error}。 */
  validateRule(input) {
    const t = input.target ?? {}
    // NaN 的 <=/< 比较恒 false——统一要求有限正整数（否则 maxRounds/count 永不耗尽、everySeconds 永不触发）
    const positiveInt = (v) => Number.isFinite(Number(v)) && Number.isInteger(Number(v)) && Number(v) > 0
    // （D1）：放行 sessionId-only 目标——resolveTarget 支持会话直指；
    // 原实现要求 workspace 必填使 CLI `add task session:<id>` 必报错、UI 会话下拉失效
    if (!t.workspaceId && !t.workspacePath && !t.sessionId) return { ok: false, error: '目标需要 workspace id/path 或 session 对话 id（或新建工作区后指定）' }
    const sc = input.schedule ?? {}
    if (input.kind === 'schedule') {
      const modes = [sc.at != null, sc.afterSeconds != null, sc.everySeconds != null].filter(Boolean).length
      if (modes === 0) return { ok: false, error: '任务需要 --at <ISO> / --after <秒> / --every <秒>（三者之一）' }
      if (modes > 1) return { ok: false, error: '--at / --after / --every 互斥，只能选一种' }
      if (sc.at != null && !Number.isFinite(Date.parse(sc.at))) return { ok: false, error: '--at 需要可解析的 ISO 时间' }
      if (sc.afterSeconds != null && !positiveInt(sc.afterSeconds)) return { ok: false, error: '--after 秒数须为正整数' }
      if (sc.everySeconds != null && !(positiveInt(sc.everySeconds) && Number(sc.everySeconds) >= 300)) return { ok: false, error: '--every 须为 ≥300 的整数（对齐 dsh-schedule 下限）' }
      if (sc.count != null && !positiveInt(sc.count)) return { ok: false, error: '--count 须为正整数' }
    }
    if (input.kind === 'goal-loop') {
      const goals = Array.isArray(input.goal?.objectives) ? input.goal.objectives.filter(Boolean) : []
      if (goals.length === 0) return { ok: false, error: '目标至少一个（多个目标用 || 分隔）' }
      if (input.goal?.maxRounds != null && !positiveInt(input.goal.maxRounds)) return { ok: false, error: '--rounds 须为正整数' }
      if (input.goal?.intervalSeconds != null && !(positiveInt(input.goal.intervalSeconds) && Number(input.goal.intervalSeconds) >= 300)) return { ok: false, error: '--interval 须为 ≥300 的整数' }
    }
    if (input.kind === 'task-list') {
      const tasks = Array.isArray(input.tasks) ? input.tasks.filter((t) => typeof t === 'string' && t.trim().length > 0) : []
      if (tasks.length === 0) return { ok: false, error: '任务列表至少一条任务（多条用 || 分隔）' }
    }
    for (const key of ['startAt', 'endAt']) {
      const v = sc[key] ?? input.goal?.[key]
      if (v == null) continue
      if (!Number.isFinite(Date.parse(String(v)))) return { ok: false, error: `--${key === 'startAt' ? 'start' : 'end'} 需要可解析的 ISO 时间` }
    }
    // 分支：起止时间可能落在 schedule（任务）或 goal（目标循环）——原实现只校验 sc.endAt && sc.startAt，
    // 目标循环的 goal.startAt/goal.endAt 顺序颠倒不会被拒（创建后立即 expired/永不触发，属静默失效）。
    const startAt = sc.startAt ?? input.goal?.startAt
    const endAt = sc.endAt ?? input.goal?.endAt
    if (startAt != null && endAt != null) {
      const ok = Date.parse(String(endAt)) > Date.parse(String(startAt))
      if (!ok) return { ok: false, error: '--end 必须晚于 --start' }
    }
    return { ok: true }
  }

  _baseRule(prefix, input) {
    return {
      id: prefix, // 调用方覆盖（newId）
      name: input.name ?? null,
      enabled: input.enabled ?? true,
      deleted: false,
      kind: input.kind,
      target: input.target,
      schedule: input.schedule ?? null,
      goal: input.goal ?? null,
      state: 'active',
      // 任务列表序列状态（currentIndex 当前执行条 / doneCount 已完成数）
      progress: { triggered: 0, injected: 0, evals: 0, rounds: 0, currentIndex: 0, doneCount: 0, lastTriggeredAt: null, lastInjectedAt: null, lastEvalAt: null, watermarkSeq: null, lastSkip: null },
      createdAt: new Date().toISOString()
    }
  }

  addTask(input) {
    const v = this.validateRule({ ...input, kind: 'schedule' })
    if (!v.ok) throw new Error(v.error)
    const rule = this._baseRule(newId('wd'), { ...input, kind: 'schedule' })
    this.store?.append('watchdog_rules', rule)
    this._record('created', rule, { detail: `schedule:${JSON.stringify(rule.schedule)}` })
    return rule
  }

  addGoal(input) {
    const v = this.validateRule({ ...input, kind: 'goal-loop' })
    if (!v.ok) throw new Error(v.error)
    const rule = this._baseRule(newId('wd'), { ...input, kind: 'goal-loop' })
    this.store?.append('watchdog_rules', rule)
    this._record('created', rule, { detail: `goal:${(rule.goal?.objectives ?? []).length} 个目标` })
    return rule
  }

  /** 任务列表：顺序任务链——前一条在执行对话中完成后自动注入下一条，全部完成→done。 */
  addTaskList(input) {
    const v = this.validateRule({ ...input, kind: 'task-list' })
    if (!v.ok) throw new Error(v.error)
    const rule = this._baseRule(newId('wd'), { ...input, kind: 'task-list' })
    rule.tasks = input.tasks.map((t) => String(t).trim()).filter(Boolean)
    this.store?.append('watchdog_rules', rule)
    this._record('created', rule, { detail: `task-list:${rule.tasks.length} 条任务` })
    return rule
  }

  pause(ruleId) {
    const rule = this.getRule(ruleId)
    if (!rule || rule.deleted) throw new Error(`规则不存在: ${ruleId}`)
    if (['done', 'exhausted', 'expired', 'failed'].includes(rule.state)) throw new Error(`规则已${rule.state}，无法暂停`)
    this._updateRule({ ...rule, state: 'paused' })
    return this.getRule(ruleId)
  }

  resume(ruleId) {
    const rule = this.getRule(ruleId)
    if (!rule || rule.deleted) throw new Error(`规则不存在: ${ruleId}`)
    if (['done', 'exhausted', 'expired', 'failed'].includes(rule.state)) throw new Error(`规则已${rule.state}，无法恢复（重新创建或清除定时中止时间）`)
    this._updateRule({ ...rule, state: 'active' })
    return this.getRule(ruleId)
  }

  remove(ruleId) {
    const rule = this.getRule(ruleId)
    if (!rule || rule.deleted) throw new Error(`规则不存在: ${ruleId}`)
    this._updateRule({ ...rule, deleted: true })
    this._record('removed', rule)
    return rule
  }

  // ── tick 调度 ──

  /** 启动 tick（返回 disposer；间隔 ≤0 或非有限值=禁用——测试豁免/防 NaN 风暴）。
   *  宿主 timer.timeout 优先（卸载自动清理）；缺席（测试/headless）回退原生 setTimeout。 */
  startTick(ms = this.cfg.tickMs) {
    if (this._timer) return () => this.stop()
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return () => { /* 禁用（NaN/非正数不挂定时器） */ }
    // 链式调度：tick 完成后再排下一轮——评估 LLM 调用 > 间隔时不再被 `_ticking` 整轮吞掉
    // （固定间隔会因单轮长评估连续错过多个 tick；链式保证节奏但绝不重入）
    // 为什么经 timerOf：DSH 0.4 的计时器服务键是 std:timer（ctx.timer 已移除），旧宿主仍是 timer
    const timer = timerOf(this.ctx)
    // 每次 startTick 生成新 epoch：stop 后旧 tick 链的 finally 即使看到 _tickStopped 被重置，
    // 也会因 epoch 不匹配而不再 schedule（防止重启用出现两条交错定时链）。
    this._tickEpoch = (this._tickEpoch ?? 0) + 1
    const epoch = this._tickEpoch
    this._tickStopped = false
    const schedule = () => {
      if (this._tickStopped || this._tickEpoch !== epoch) return
      const runOnce = () => {
        this.tickOnce()
          .catch(() => { /* 单轮异常不终止 tick */ })
          .finally(() => { if (this._tickEpoch === epoch) schedule() })
      }
      // 宿主 timer.timeout 优先（卸载自动清理）；缺席回退原生 setTimeout。
      // DSH 0.2.2-rc.5：cordis timer.timeout 返回 disposer 函数（() => void）；旧实现把它包成 {cancel: fn} 也能取消，
      // 但原生分支返回的是 {cancel:{...}}，两种形态混用容易在后续改造中误判。这里统一保存原始 disposer
      // （宿主函数 / 原生 () => clearTimeout），stop() 经 cancelTimer 同时识别函数与 {cancel} 对象。
      this._timer = timer?.timeout
        ? timer.timeout(runOnce, n)
        : (() => { const t = setTimeout(runOnce, n); return () => clearTimeout(t) })()
    }
    schedule()
    return () => this.stop()
  }

  stop() {
    const t = this._timer
    if (t) {
      // 分支：rc.5 timer disposer 是函数 / 旧形态是 {cancel} 对象——cancelTimer 两代都取消；
      // 只认 t.cancel 会在收到函数 disposer 时静默跳过（定时器泄漏，卸载后仍在跑 tick）
      cancelTimer(t)
      this._timer = null
    }
    this._tickStopped = true
    this._tickEpoch = (this._tickEpoch ?? 0) + 1 // 让在途 tick 链的 finally 不再续排
    // 停止/卸载时释放经 agents.resume() 持有的句柄：0.3 的 AgentHandle 由调用方拥有，
    // 只登记不释放会让被唤醒的会话一直留在宿主注册表里（插件卸载后仍有残留实时 agent）
    this._releaseResumedHandles()
  }

  /**
   * 释放 _inject 中 agents.resume() 返回的会话句柄（看门狗停止/插件卸载时）。
   * 分支：运行中的会话不能立刻 dispose（会打断用户/看门狗的进行中对话）——有 whenIdle() 就等它
   * 空闲后再释放；没有 whenIdle 的旧宿主保留句柄到下次 stop 或进程结束，宁可晚释放也不打断。
   * 空闲/状态未知的句柄立即异步释放；清表放在 finally 且只在仍是同一句柄时删除，避免并发 stop
   * 或重新 resume 后误删新句柄。
   */
  _releaseResumedHandles() {
    // 遍历快照：释放回调会从 Map 删除条目，直接迭代并在回调里修改会漏项
    for (const [sessionId, handle] of [...this._resumedHandles.entries()]) {
      const release = async () => {
        try {
          await handle?.dispose?.()
        } catch {
          // 释放失败不阻断卸载：宿主可能已自行回收该 agent，句柄仍从表中清除以免永久残留
        } finally {
          if (this._resumedHandles.get(sessionId) === handle) this._resumedHandles.delete(sessionId)
        }
      }
      const agent = handle?.agent
      // status 兼容：runtime 以属性暴露（'idle'|'running'），旧形态以方法暴露
      const status = typeof agent?.status === 'function' ? agent.status() : agent?.status
      // 分支：有 whenIdle() 就无条件等它——DSH Agent 在 runMaintenance/排队唤醒期间 status 可仍为 idle，
      // 只看 status==='running' 会把这些阶段当成空闲并立即 dispose（可能打断清理/待处理输入）。
      if (typeof agent?.whenIdle === 'function') {
        Promise.resolve(agent.whenIdle()).then(release, () => { void release() }) // 等空闲失败也尝试释放，避免句柄永久滞留
        continue
      }
      // 分支：没有 whenIdle 可等待的旧形制 → 只在明确运行时保留，其余立即释放（异步完成，不阻塞 stop）
      if (status === 'running') continue
      void release()
    }
  }

  /** 单轮扫描（测试可直接调用；防空重入）。 */
  async tickOnce(nowMs = Date.now()) {
    if (this._ticking) return { scanned: 0, injected: 0, evals: 0, expired: 0 }
    this._ticking = true
    const epoch = this._tickEpoch
    try {
      const now = new Date(nowMs)
      let injected = 0
      let evals = 0
      let expired = 0
      const scanned = []
      for (const rule of this.listRules()) {
        // stop()/新 startTick 后，旧 tick 链不得继续处理后续规则（在途调用由 _inject fromTick 守卫兜底）
        if (this._tickStopped || this._tickEpoch !== epoch) break
        try {
          scanned.push(rule.id)
          // ① 定时中止（endAt）——转 expired + 审计行
          const due = computeDue(rule, now)
          if (due.expired && rule.state === 'active') {
            this._updateRule({ ...rule, state: 'expired' })
            this._record('expired', rule, { detail: 'endAt 已到，定时中止' })
            expired += 1
            continue
          }
          // ② 到期触发（注入）——task-list 除外（序列由 advanceTaskList 独占驱动，防双注入）
          if (due.due && rule.state === 'active' && rule.kind !== 'task-list' && injected < this.cfg.maxInjectPerTick) {
            // 工作区间门：区间外静默延后（不记 run，不推进触发进度）
            const win = this._windowForRule(rule)
            if (!(win && !inWorkWindow(win, now))) {
              const res = await this.fireRule(rule, now, { manual: false })
              if (res?.injected) injected += 1
            }
          }
          // 分支：fireRule 内部 await 注入期间用户可能 pause/remove/改名——后续评估/推进改用 store 最新行，
          // 不用循环开头旧快照继续跑（配合 _updateRule 的 updatedAt CAS，防止写回旧状态/复活已删除规则）。
          const liveRule = this.getRule(rule.id) ?? rule
          if (!liveRule || liveRule.deleted) continue
          // ③ 目标循环评估轮（注入后等对话完成）
          if (liveRule.kind === 'goal-loop' && liveRule.state === 'active' && evals < this.cfg.maxEvalsPerTick) {
            // 工作区间门：目标循环自动评估/回注也必须在窗口内（原实现只拦首次触发，remedy/摘要/上限提示夜间仍注入）
            const liveWin = this._windowForRule(liveRule)
            if (!(liveWin && !inWorkWindow(liveWin, now))) {
              const hit = await this.evaluateIfDone(liveRule, nowMs)
              if (hit) evals += 1
            }
          }
          // ③b 任务列表推进（完成判定=对话完成（idle+推进），无需 LLM 评估）
          if (liveRule.kind === 'task-list' && liveRule.state === 'active') {
            try { await this.advanceTaskList(liveRule, nowMs) } catch (error) {
              this._record('error', liveRule, { detail: `task-list:${error instanceof Error ? error.message : String(error)}` })
            }
          }
        } catch (error) {
          this._record('error', rule, { detail: `tick:${error instanceof Error ? error.message : String(error)}` })
        }
      }
      return { scanned: scanned.length, injected, evals, expired }
    } finally {
      this._ticking = false
    }
  }

  /**
   * 触发一次规则（注入任务文本）。一次性规则触发后转 done；周期规则转计数；goal-loop 记首次注入。
   * @param {object} rule 当前规则行（不修改传入对象——状态变动走 _updateRule 追加）
   * @param {Date|number} now
   * @param {{manual?:boolean}} opts 手动触发（绕过窗口门、记录 manual 行）
   */
  async fireRule(rule, now = new Date(), { manual = false } = {}) {
    // 互斥登记——tick 与 runNow 并发双注入会使一次性规则双注入、progress 计数
    // last-write-wins 丢失；同一规则触发中直接拒绝（周期规则下轮 tick 补触发）
    if (this._firing.has(rule.id)) return { injected: false, reason: 'already-firing' }
    this._firing.add(rule.id)
    try {
    const text = rule.kind === 'schedule'
      ? (rule.schedule?.text ?? rule.name ?? '请执行看门狗任务')
      : (rule.goal?.taskText ?? rule.name ?? `请围绕以下目标工作：${(rule.goal?.objectives ?? []).join('；')}`)
    // rc.5：resolveTarget 异步（resolveByPath 为 Promise）——必须 await，否则 target 是 Promise（ok 为 undefined）→ 永远 skip
    const target = await resolveTarget(rule, this.ctx?.get?.('workspaceRegistry'))
    if (!target.ok) {
      // skip 留音节流：同一规则 5 分钟内只记一条
      const last = rule.progress?.lastSkip?.at ? Date.parse(rule.progress.lastSkip.at) : 0
      if (now.getTime() - last > this.cfg.skipThrottleMs) {
        this._updateRule({ ...rule, progress: { ...rule.progress, lastSkip: { at: new Date(now).toISOString(), reason: target.reason } } })
        this._record(manual ? 'manual-skip' : 'skip', rule, { detail: target.reason })
      }
      return { injected: false, reason: target.reason }
    }
    const res = await this._inject(target.sessionId, text, { fromTick: !manual })
    const atIso = new Date(now).toISOString()
    // stop 在 followup await 期间发生：不再记进度/触发（注入可能已发生，但规则控制面不得在卸载后继续改写）
    if (!manual && this._tickStopped && res.ok) return { injected: false, reason: 'stopped' }
    if (!res.ok) {
      if (now.getTime() - (rule.progress?.lastSkip?.at ? Date.parse(rule.progress.lastSkip.at) : 0) > this.cfg.skipThrottleMs) {
        this._updateRule({ ...rule, progress: { ...rule.progress, lastSkip: { at: atIso, reason: res.reason } } })
        this._record(manual ? 'manual-skip' : 'skip', rule, { sessionId: target.sessionId, workspaceId: target.workspaceId, detail: res.reason })
      }
      return { injected: false, reason: res.reason }
    }
    const progress = {
      ...rule.progress,
      triggered: (rule.progress.triggered ?? 0) + 1,
      injected: (rule.progress.injected ?? 0) + 1,
      lastTriggeredAt: atIso,
      lastInjectedAt: atIso,
      lastSkip: null,
      watermarkSeq: res.watermarkSeq ?? rule.progress.watermarkSeq
    }
    const sc = rule.schedule ?? {}
    let next = { ...rule, progress }
    if (rule.kind === 'schedule') {
      next.schedule = { ...sc, fires: (sc.fires ?? 0) + 1 }
      // 一次性（at/after）或 count 已满 → done
      const done = sc.at != null || sc.afterSeconds != null || (sc.count != null && (sc.fires ?? 0) + 1 >= sc.count)
      if (done) next.state = 'done'
    }
    this._updateRule(next)
    this._record(manual ? 'manual' : 'inject', rule, {
      sessionId: target.sessionId, workspaceId: target.workspaceId,
      detail: manual ? '手动触发注入' : `注入任务（${RULE_LABEL[sc.at != null ? 'at' : sc.afterSeconds != null ? 'after' : sc.everySeconds != null ? 'every' : 'goal'] ?? 'goal'}）`
    })
    // goal-loop 首次注入 → 官方目标同步（ctx.goals 联动，尽力而为）
    if (rule.kind === 'goal-loop' && !rule.progress?.lastInjectedAt) this._syncGoal(rule, target.sessionId, 'start')
    return { injected: true, sessionId: target.sessionId, workspaceId: target.workspaceId }
    } finally {
      // 互斥释放（含异常路径）——下一 tick/runNow 恢复可触发
      this._firing.delete(rule.id)
    }
  }

  /**
   * 官方目标同步（尽力而为）：goal-loop 规则的阶段映射到宿主 ctx.goals（dsh-goal）——
   * GoalBar 与 /goal 命令联动显示（"能使用现有 Harness 能力则尝试改用"）。
   * 生态审计确认的两个约束：① goals.create 即 arm——必须立即 disarm（防 dsh-goal-round-driver
   * 并发注入 <goal_round> 与看门狗评估竞争）；② 所有 goals 方法经 assertLive——离线/跨会话抛错。
   * 全程 try/catch：无该服务/离线/已存在目标 → 跳过（自存状态为准，绝不阻塞主流程）。
   * @param {object} rule 规则行 @param {string} sessionId
   * @param {'start'|'done'|'exhausted'} phase @param {string|null} note
   */
  _syncGoal(rule, sessionId, phase, note = null) {
    try {
      const goals = this.ctx?.get?.('goals')
      if (!goals) return false
      const agent = this.ctx?.get?.('agents')?.get?.(String(sessionId))
      if (!agent) return false
      if (phase === 'start') {
        goals.create(agent, { objective: (rule.goal?.objectives ?? []).join('；'), maxGoalRounds: rule.goal?.maxRounds ?? this.cfg.maxRounds })
        goals.disarm(agent) // 防 round-driver 并发续跑（客观评估与回注由看门狗独占）
        return true
      }
      // rc.5：complete(agent, ref) / block(agent, ref, reason) 需要 CAS 引用 GoalRef={id,revision}。
      // 分支①（rc.5，方法声明参数个数含 ref）：从 goals.get(agent) 取当前目标的 ref；无当前目标、
      //   或当前目标 objective 已不是本规则的目标（用户改过目标）→ 不越权改写，返回 false（以自存进度为准）。
      // 分支②（旧宿主：complete(agent) / block(agent, reason)）→ 保持旧签名（函数.length 探测，不猜版本号）。
      if (phase === 'done') {
        if (typeof goals.complete !== 'function') return false
        if (goals.complete.length >= 2) {
          const current = typeof goals.get === 'function' ? goals.get(agent) : null
          const ref = goalRefOf(current)
          const objective = (rule.goal?.objectives ?? []).join('；')
          if (!ref || (typeof current?.objective === 'string' && current.objective !== objective)) return false
          goals.complete(agent, ref)
          return true
        }
        goals.complete(agent)
        return true
      }
      if (phase === 'exhausted') {
        const reason = { code: 'watchdog-exhausted', message: note ?? '看门狗目标循环轮次耗尽，请人工介入' }
        if (typeof goals.block !== 'function') return false
        if (goals.block.length >= 3) {
          const current = typeof goals.get === 'function' ? goals.get(agent) : null
          const ref = goalRefOf(current)
          const objective = (rule.goal?.objectives ?? []).join('；')
          if (!ref || (typeof current?.objective === 'string' && current.objective !== objective)) return false
          goals.block(agent, ref, reason)
          return true
        }
        goals.block(agent, reason)
        return true
      }
      return false
    } catch {
      return false // 无 dsh-goal 服务 / 会话离线 / 用户已存在目标 / 目标 CAS 冲突：自存进度为准
    }
  }

  /** 手动立即触发（done/exhausted 报错；与 tick 用 _firing 集互斥）。 */
  async runNow(ruleId) {
    const rule = this.getRule(ruleId)
    if (!rule || rule.deleted) throw new Error(`规则不存在: ${ruleId}`)
    if (['done', 'exhausted', 'expired', 'failed'].includes(rule.state)) throw new Error(`规则已${rule.state}——无法再次触发（可重新创建或改定时中止时间）`)
    // 任务列表由序列状态机独占（advanceTaskList——等待中运行即忽略）
    if (rule.kind === 'task-list') {
      const advanced = await this.advanceTaskList(rule, Date.now(), { manual: true })
      // 修正假报：等待上一条完成时 advance 返回 false（未注入任何东西）→ 明确告诉调用方，不再恒返回 injected:true；
      // 目标解析失败/真实注入失败由 advanceTaskList 写入实际原因，不再一律伪装成 waiting。
      return advanced ? { injected: true } : { injected: false, reason: this._lastTaskListReason ?? 'waiting' }
    }
    return this.fireRule(rule, new Date(), { manual: true })
  }

  /**
   * 公开注入入口（阶段二事件总线复用本通道"唤起会话"）：把事件意图以 inbox 消息注入目标会话——
   * 与看门狗定时注入同一通道（agent.followup，模型与用户可见），语义一致：不魔改宿主轨迹。
   * @param {string} sessionId 目标会话
   * @param {string} text 注入文本（调用方已带前缀与来源说明）
   * @param {{label?:string}} [opts] 来源标识（缺省"看门狗"）——Cortex 治理/人工介入注入时用 'Cortex'，
   *   否则用户看到的每一条注入都写着"看门狗"，无法分辨是谁在说话
   * @returns {Promise<{ok:boolean, reason?:string, watermarkSeq?:number|null}>}
   */
  async injectText(sessionId, text, opts = {}) {
    if (!sessionId) return { ok: false, reason: 'no-session' }
    return this._inject(String(sessionId), String(text ?? ''), opts)
  }

  /**
   * inbox 注入通道：live agent 直接 followup；非 live 尝试 resume（既有持久化会话恢复机制）；
   * 两者皆败 → skip。注入消息 source: plugin/cortex（模型与用户可见来源）。
   */
  async _inject(sessionId, text, opts = {}) {
    // 分支：tick 自动注入在 stop()/重载后在途 await（尤其 agents.resume）不得继续 followup；
    // 外部 injectText（opts.fromTick 未设置）不受影响，手动 runNow 也显式关闭（fromTick:false）。
    const fromTick = opts.fromTick === true
    const stopped = () => fromTick && this._tickStopped === true
    if (stopped()) return { ok: false, reason: 'stopped' }
    const agents = this.ctx?.get?.('agents')
    let agent = agents?.get?.(String(sessionId)) ?? null
    if (!agent) {
      try {
        const resumed = agents?.resume?.({ resumeSessionId: String(sessionId) })
        const value = resumed?.then ? await resumed : resumed
        // rc.5：resume 返回 AgentHandle{agent,dispose}（旧宿主直接返回 Agent）——兼容层拆包。
        // 分支：拿到句柄则留存（会话注入后需继续跑完对话；不主动 dispose——生命周期归宿主，drop 只会丢失归属）。
        const unpacked = unwrapAgentHandle(value)
        if (unpacked.agent) agent = unpacked.agent
        if (unpacked.handle) {
          // stop 在 resume await 期间发生：句柄已无用途，立即释放并放弃 followup（避免卸载后仍注入/句柄泄漏）
          if (stopped()) {
            try { await unpacked.handle.dispose?.() } catch { /* 释放失败不阻断 */ }
            return { ok: false, reason: 'stopped' }
          }
          this._resumedHandles.set(String(sessionId), unpacked.handle)
        }
      } catch (error) {
        return { ok: false, reason: `resume:${error instanceof Error ? error.message : String(error)}` }
      }
    }
    if (stopped()) return { ok: false, reason: 'stopped' }
    if (!agent?.followup) return { ok: false, reason: 'agent-unavailable' }
    // （水位同步）：followup 前先记 pre——宿主 append inbox/spliced 若为异步，
    // followup 返回后 events.length 可能仍为 pre（水位落后 → 下一 tick 把零产出误判"对话完成"
    // 导致空转评估）；Promise 返回时 await，watermark 取「post>pre ? post : pre+1」保守兜底
    // rc.5 适配：Session.events 已移除 → 水位用兼容层的事件数（.events.length / seq / snapshotEvents）；
    // 旧代码读 .events.length 得 undefined → pre/post 均 null → watermark 恒 null → 完成判定永不成立（看门狗主链路停摆）
    const pre = sessionEventCountOf(agent.session)
    const message = await this._createUserMessage(`【${String(opts.label ?? '看门狗')}】${text}`)
    try {
      const r = agent.followup(message)
      if (r?.then) await r
    } catch (error) {
      return { ok: false, reason: `followup:${error instanceof Error ? error.message : String(error)}` }
    }
    const post = sessionEventCountOf(agent.session)
    const watermark = post != null && pre != null ? (post > pre ? post : pre + 1) : null
    return { ok: true, watermarkSeq: watermark, agent }
  }

  /** 创建用户消息（官方 dsh-llm 构造；import 失败回退手工结构）。 */
  async _createUserMessage(text) {
    try {
      const { createUserMessage } = await _llmMsgMod()
      return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'cortex' } })
    } catch {
      // 无 dsh-llm（测试/裁剪环境）：最小合法 UserMessage 结构（id 唯一性由随机数保证）
      return {
        id: `wd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'plugin', plugin: 'cortex' }
      }
    }
  }

  // ── 目标评估循环 ──

  /**
   * 判定并执行一次目标评估（tick 调用）：
   * 水位后有新事件且 agent idle（或下线+宽限）→ 读转录 → 大模型评估 → 达成判定 / 回注 remediation。
   * @returns {Promise<boolean>} 本次 tick 是否执行了一次评估（限流口径用）
   */
  async evaluateIfDone(rule, nowMs = Date.now()) {
    const progress = rule.progress ?? {}
    if (!progress.lastInjectedAt) return false
    // 等待评估判定：注入时间 ≥ 评估时间（含同毫秒——remedy 与本次评估可在同一毫秒完成，若用 <
    // 会把"刚回注完毕"误判为"已评估"而阻断下一轮；回注失败场景 lastEvalAt 更新而注入未更新——
    // 此时注入时间 < 评估时间 → 正确返回 false）
    if (Date.parse(progress.lastInjectedAt) < Date.parse(progress.lastEvalAt ?? '1970-01-01T00:00:00Z')) return false
    // 目标动态解析（workspace 最新会话）：注入时解析过一次且回注时存在；此处取当前会话
    // rc.5：resolveTarget 异步——必须 await（否则 target 是 Promise，ok/sessionId 全 undefined）
    const target = await resolveTarget(rule, this.ctx?.get?.('workspaceRegistry'))
    if (!target.ok) { this._lastTaskListReason = target.reason ?? 'target-not-found'; return false }
    const sessionId = target.sessionId
    const agents = this.ctx?.get?.('agents')
    const agent = agents?.get?.(String(sessionId))
    let done = false
    if (agent) {
      // status 兼容：runtime 以属性暴露（'idle'|'running'），旧形态以方法暴露
      const status = typeof agent.status === 'function' ? agent.status() : agent.status
      // rc.5 适配：Session.events 已移除 → 事件数经兼容层（seq/snapshotEvents）；旧代码读 .events.length 得
      // undefined → eventsLen=null → isConversationDone 恒 false → 目标循环永远停在"等待"、评估永不触发
      done = isConversationDone({ status, eventsLen: sessionEventCountOf(agent.session), watermarkSeq: progress.watermarkSeq })
    } else {
      // 会话下线：宽限后走只读视图（持久化读取）判定（评估是只读操作，可离线跑）
      const gracePast = nowMs - Date.parse(progress.lastInjectedAt) >= this.cfg.evalGraceMs
      if (gracePast) {
        try {
          // rc.5 移除 sessionPersistence.inspect → 兼容层优先 stat().eventCount，缺失时 open(id,'read') 计数
          const len = await storedSessionEventCountOf(this.ctx?.get?.('sessionPersistence'), String(sessionId))
          if (len != null && len > (progress.watermarkSeq ?? 0)) done = true
        } catch {
          done = false
        }
      }
    }
    if (!done) return false
    // 防重试兜底：连续 2 次评估失败 → 本轮跳过（保持等待、下轮再试），
    // 防空转——原实现只写计数从不读取，评估持续失败时每 tick 都重试一次 LLM 调用
    if ((this._evalFailures.get(rule.id) ?? 0) >= 2) return false
    // 第 132 轮补：进度时间戳与 tick 时钟一致（nowMs）——此前 evaluateGoal 内部用真实 new Date()
    // 写 lastEvalAt/lastInjectedAt，与测试/调度的模拟 nowMs 混用 → 时序敏感（CI 上 remedy-stall 守卫 flaky）
    const res = await this.evaluateGoal(rule, sessionId, nowMs)
    return res !== null
  }

  /**
   * 任务列表推进：顺序任务链状态机——
   * 未开始 → 注入 tasks[0]；等待中（注入后 events 推进且 agent idle）→ 本条完成、记录、若未满链则
   * **立即注入下一条**（串行）；全部完成 → state done。无 LLM 调用（完成=对话执行完毕语义）。
   * @returns {Promise<boolean>} 本 tick 是否推进了状态
   */
  async advanceTaskList(rule, nowMs = Date.now(), opts = {}) {
    // 分支：与 fireRule 共用 per-rule _firing 锁——tick 与手动 runNow 并发推进同一 task-list 会
    // 双计 doneCount/重复注入同一下一条；拿不到锁直接返回（由调用方记录 already-firing）。
    if (this._firing.has(rule.id)) { this._lastTaskListReason = 'already-firing'; return false }
    this._firing.add(rule.id)
    try {
    const tasks = rule.tasks ?? []
    if (tasks.length === 0) {
      // 空列表防御（校验层已拦；直接终态）
      this._updateRule({ ...rule, state: 'done' })
      this._record('complete', rule, { detail: '空任务列表' })
      return true
    }
    const progress = rule.progress ?? {}
    const idx = progress.currentIndex ?? 0
    const atIso = new Date(nowMs).toISOString()
    // 等待判定：注入与完成时刻共用 atIso（等号）——必须用 >=；
    // 等号判 false 会把"刚注入待完成"误判"已评估"→ 重复注入当前条
    const awaiting = progress.lastInjectedAt != null
      && Date.parse(progress.lastInjectedAt) >= Date.parse(progress.lastEvalAt ?? '1970-01-01T00:00:00Z')
    // 工作区间门：自动推进的注入必须落在窗口内；手动 runNow（opts.manual）保留绕过。
    // 已完成的任务仍先落进度/审计，只延后“下一条注入”；下一 tick 在窗口内会从新 currentIndex 继续。
    const win = opts.manual ? null : this._windowForRule(rule)
    const outsideWindow = !!(win && !inWorkWindow(win, new Date(nowMs)))
    // rc.5：resolveTarget 异步——必须 await
    const target = await resolveTarget(rule, this.ctx?.get?.('workspaceRegistry'))
    if (!target.ok) return false
    // 分支：await 期间规则可能被 pause/remove/rename；快照已过期则放弃本次推进（下一 tick 用新状态）。
    const liveRule = this.getRule(rule.id)
    if (!liveRule || liveRule.deleted) return false
    if ((liveRule.updatedAt ?? null) !== (rule.updatedAt ?? null)) return false
    if (!opts.manual && liveRule.state !== 'active') return false
    const agent = this.ctx?.get?.('agents')?.get?.(String(target.sessionId))
    if (agent && awaiting) {
      // 完成判定：注入后事件推进 + agent 空闲（用户手动消息同样计入"对话进展"）
      const status = typeof agent.status === 'function' ? agent.status() : agent.status
      // rc.5 适配：事件数经兼容层（Session.events 已移除）；否则任务列表注入后永远判"未完成"、不推进下一条
      if (!isConversationDone({ status, eventsLen: sessionEventCountOf(agent.session), watermarkSeq: progress.watermarkSeq })) { this._lastTaskListReason = 'waiting'; return false }
      // 本条完成（无评估——任务链语义即"执行过一条"）
      const doneCount = (progress.doneCount ?? 0) + 1
      const nextIdx = idx + 1
      const baseProgress = { ...progress, doneCount, currentIndex: nextIdx, lastEvalAt: atIso }
      if (nextIdx >= tasks.length) {
        const saved = this._updateRule({ ...rule, state: 'done', progress: baseProgress })
        if (saved) {
          this._record('task-done', saved, { sessionId: target.sessionId, detail: `任务 ${doneCount}/${tasks.length} 完成：${String(tasks[idx] ?? '').slice(0, 40)}` })
          this._record('complete', saved, { sessionId: target.sessionId, detail: `任务列表 ${doneCount}/${tasks.length} 全部完成` })
        }
        return saved != null
      }
      // 分支：完成进度必须先持久化、再记录 task-done、再注入下一条——否则下一条注入失败时
      // 下一 tick 会重新判定“本条完成”并重复记录 task-done（审计噪声/计数错误）。
      const saved = this._updateRule({ ...rule, progress: baseProgress })
      if (!saved) return false
      this._record('task-done', saved, { sessionId: target.sessionId, detail: `任务 ${doneCount}/${tasks.length} 完成：${String(tasks[idx] ?? '').slice(0, 40)}` })
      if (outsideWindow) { this._lastTaskListReason = 'outside-window'; return true }
      // 立即注入下一条（链式；时间统一用 nowMs——避免与评估时刻时钟不一致导致"已评估"误判）
      const res = await this._inject(target.sessionId, String(tasks[nextIdx] ?? ''), { fromTick: !opts.manual })
      if (!res.ok) { this._lastTaskListReason = res.reason ?? 'inject-failed'; return false }
      const saved2 = this._updateRule({
        ...saved,
        progress: {
          ...baseProgress,
          injected: (baseProgress.injected ?? 0) + 1,
          lastInjectedAt: atIso,
          watermarkSeq: res.watermarkSeq ?? baseProgress.watermarkSeq
        }
      })
      if (!saved2) {
        // 分支：注入 await 期间 pause/remove→CAS 失败；若规则仍存在（暂停），把已发生的注入进度
        // 合并进当前行（不改 state），防止 resume 后 awaiting=false 重复注入同一条；删除则不再记账。
        const cur = this.getRule(rule.id)
        if (cur && !cur.deleted) {
          const merged = this._updateRule({
            ...cur,
            progress: { ...baseProgress, injected: (baseProgress.injected ?? 0) + 1, lastInjectedAt: atIso, watermarkSeq: res.watermarkSeq ?? baseProgress.watermarkSeq }
          })
          if (merged) this._record('inject', merged, { sessionId: target.sessionId, detail: `任务 ${nextIdx + 1}/${tasks.length}：${String(tasks[nextIdx] ?? '').slice(0, 40)}` })
        }
        return false
      }
      this._record('inject', saved2, { sessionId: target.sessionId, detail: `任务 ${nextIdx + 1}/${tasks.length}：${String(tasks[nextIdx] ?? '').slice(0, 40)}` })
      return true
    }
    // 未开始（或上一条注入失败后重试）：注入当前条（时间统一用 nowMs）
    if (!awaiting && idx < tasks.length) {
      if (outsideWindow) { this._lastTaskListReason = 'outside-window'; return false }
      const res = await this._inject(target.sessionId, String(tasks[idx] ?? ''), { fromTick: !opts.manual })
      if (!res.ok) { this._lastTaskListReason = res.reason ?? 'inject-failed'; return false }
      const nextProgress = {
        ...progress,
        triggered: (progress.triggered ?? 0) + 1,
        injected: (progress.injected ?? 0) + 1,
        lastTriggeredAt: atIso,
        lastInjectedAt: atIso,
        watermarkSeq: res.watermarkSeq ?? progress.watermarkSeq
      }
      const savedInit = this._updateRule({
        ...rule,
        progress: nextProgress
      })
      if (!savedInit) {
        // 与下一条分支同构：pause/remove 在注入 await 期间发生→把已注入进度合并到当前行（不改 state）。
        const cur = this.getRule(rule.id)
        if (cur && !cur.deleted) {
          const merged = this._updateRule({ ...cur, progress: nextProgress })
          if (merged) this._record('inject', merged, { sessionId: target.sessionId, detail: `任务 ${idx + 1}/${tasks.length}：${String(tasks[idx] ?? '').slice(0, 40)}` })
        }
        return false
      }
      this._record('inject', savedInit, { sessionId: target.sessionId, detail: `任务 ${idx + 1}/${tasks.length}：${String(tasks[idx] ?? '').slice(0, 40)}` })
      return true
    }
    // 没有可推进状态（如当前条已注入等待完成/索引越界）：保留 waiting 语义，但其它失败原因已由上面各分支写入
    this._lastTaskListReason = 'waiting'
    return false
    } finally {
      this._firing.delete(rule.id)
    }
  }

  /** 执行目标评估：转录 → runChatCompletion（单次产出 met/score/issues/remediation）。 */
  async evaluateGoal(rule, sessionId = null, nowMs = Date.now()) {
    if (!sessionId) sessionId = rule.target?.sessionId ?? null
    if (!sessionId) return null
    const transcript = await this._readTranscript(sessionId)
    // 分支：_readTranscript await 期间用户可能 pause/delete——旧实现继续发出评估并回写；
    // 每个 await 后都重新读取当前规则，非 active/已删除立即返回（不产生副作用）。
    if (this._tickStopped) return null
    let liveRule = this.getRule(rule.id)
    if (!liveRule || liveRule.deleted || liveRule.state !== 'active') return null
    rule = liveRule
    const model = this._evalModelFor(rule, sessionId)
    if (!model) {
      // 分支：无可用评估模型也走失败计数/终态化——旧实现每 tick 只写 error 流水，规则永久 active 且停摆无人可见
      const failures = (this._evalFailures.get(rule.id) ?? 0) + 1
      this._evalFailures.set(rule.id, Math.min(failures, 2))
      this._record('error', rule, { sessionId, detail: `无可用于评估的模型（evalModel 无效且无会话/最强模型）连续 ${failures} 次` })
      if (failures >= 2) {
        this._updateRule({
          ...rule, state: 'failed', failureReason: 'no evaluator model',
          progress: { ...(rule.progress ?? {}), lastEvalAt: new Date(nowMs).toISOString() }
        })
        this._record('failed', rule, { sessionId, detail: '无可用于评估的模型——规则终态化（检查 evalModel 或会话模型）' })
      }
      return null
    }
    // 校准链④：历史矛盾样本注入（评估者先看"前车之鉴"——同型误判回避；无样本则提示不变）
    const calibration = calibrationSamplesOf(this.service?.store ?? null, { limit: 5 })
    const prompt = buildEvalPrompt(rule.goal?.objectives ?? [], transcript, rule.id, undefined, calibration)
    const chat = await runChatCompletion(this.ctx, model, prompt, undefined, { maxTokens: 2048, system: EVAL_SYSTEM })
    // 记账（S 档配额/成本口径统一；taskId=null → usage 全局流水）
    this.service?.recordSCall?.(null, null, model, chat, 'watchdog-eval')
    // stop/重载在 LLM await 期间发生 → 不再评估写回/回注（已发生调用仍记账）
    if (this._tickStopped) return null
    liveRule = this.getRule(rule.id)
    // 分支：LLM 返回期间规则被 pause/remove → 丢弃这次评估结果，不再回注/写流水。
    if (!liveRule || liveRule.deleted || liveRule.state !== 'active') return null
    rule = liveRule
    const output = parseEvalOutput(typeof chat.output === 'string' ? parseJsonText(chat.output) : (chat.ok ? chat.output : null))
    if (!chat.ok || !output) {
      const failures = (this._evalFailures.get(rule.id) ?? 0) + 1
      // 连续 2 次失败 → 本轮跳过（防空转：规则保持等待，下轮再试）
      this._evalFailures.set(rule.id, Math.min(failures, 2))
      this._record('error', rule, { sessionId, detail: `评估失败(${chat.error ?? '非法输出'}) 连续 ${failures} 次` })
      // 停摆终态化（A7-F10）：连续 2 次失败当场置 failed——此前计数只增不减 + evaluateIfDone 守卫
      // 达到 2 后不再进入评估 → 规则永久 active+"等待"（看门狗 key 循环静默停摆，无人可见）；
      // 终态化时机取"第 2 次失败当场"（守卫处终态化永不执行）；failed 被 tick active 守卫天然跳过
      if (failures >= 2) {
        this._updateRule({
          ...rule, state: 'failed', failureReason: 'evaluator consecutive failures (2)',
          progress: { ...(rule.progress ?? {}), lastEvalAt: new Date(nowMs).toISOString() }
        })
        this._record('failed', rule, { sessionId, detail: '评估连续失败 2 次——规则终态化（排查评估模型或重新创建）' })
      }
      return null
    }
    this._evalFailures.delete(rule.id)
    const atIso = new Date(nowMs).toISOString() // 与 tick 时钟一致（nowMs），消除真实时钟混用
    const progress = { ...(rule.progress ?? {}), evals: (rule.progress?.evals ?? 0) + 1, lastEvalAt: atIso }
    const lastEval = { at: atIso, met: output.met, score: output.score, summary: output.summary, issues: output.issues, remediation: output.remediation }
    this._record('eval', rule, { sessionId, eval: { met: output.met, score: output.score }, usage: chat.usage, detail: output.summary })
    // 达成：met 且 score≥阈值（双保险）——done
    if (output.met && output.score >= (rule.goal?.metThreshold ?? this.cfg.metThreshold)) {
      const saved = this._updateRule({ ...rule, state: 'done', progress, lastEval })
      if (!saved) return null // CAS 失败（期间 pause/delete/并发更新）：不记完成、不注入、不碰 GoalBar
      this._record('complete', saved, { sessionId, detail: `达成目标（score=${output.score}）` })
      // 官方目标状态同步（GoalBar//goal 联动；离线/无服务自动跳过）
      this._syncGoal(saved, sessionId, 'done')
      // 达成摘要注入（可选开关，默认开；仅 live 会话）
      if (rule.goal?.notify !== false && output.summary) {
        const res = await this._inject(sessionId, `目标已达成（评估 score=${output.score.toFixed(2)}）：${output.summary}`, { fromTick: true })
        const endRule = this.getRule(rule.id)
        if (res.ok && endRule && !endRule.deleted) this._record('complete', endRule, { sessionId, detail: '达成摘要已回注', usage: undefined })
      }
      return { met: true, score: output.score }
    }
    // 未达成：轮次递增；达上限 → exhausted + 人工介入提示；否则回注 remediation
    const rounds = (progress.rounds ?? 0) + 1
    if (rounds >= (rule.goal?.maxRounds ?? this.cfg.maxRounds)) {
      const saved = this._updateRule({ ...rule, state: 'exhausted', progress: { ...progress, rounds }, lastEval })
      if (!saved) return null
      this._record('exhausted', saved, { sessionId, detail: `未达成目标（score=${output.score}）达 ${rounds} 轮上限` })
      // 官方目标状态同步（block=round-limit 语义，GoalBar 显示受阻/轮满）
      this._syncGoal(saved, sessionId, 'exhausted', `看门狗目标循环达 ${rounds} 轮上限）`)
      const res = await this._inject(sessionId, '已达看门狗目标循环轮次上限，本轮目标仍未达成——请人工介入（可提升目标/调整轮次后重新创建规则）。最后评估：' + output.summary, { fromTick: true })
      const endRule = this.getRule(rule.id)
      if (res.ok && endRule && !endRule.deleted) this._record('exhausted', endRule, { sessionId, detail: '人工介入提示已回注' })
      return { met: false, score: output.score }
    }
    const remedyAt = new Date(nowMs).toISOString() // 与 tick 时钟一致（nowMs）
    // 分支：发回注前再确认规则仍 active——LLM await 后已核实一次；这里防微任务切换导致的状态变更。
    liveRule = this.getRule(rule.id)
    if (!liveRule || liveRule.deleted || liveRule.state !== 'active') return null
    rule = liveRule
    const remedyRes = await this._inject(sessionId, output.remediation || '请按改进意见继续推进目标。', { fromTick: true })
    let nextProgress
    if (remedyRes.ok) {
      // 回注成功：重设水位（下一轮的"对话完成"基准=本次注入后的 events 长度）——原语义
      nextProgress = { ...progress, rounds, lastInjectedAt: remedyAt, watermarkSeq: remedyRes.watermarkSeq ?? progress.watermarkSeq }
    } else {
      // 回注失败（A7-F11）：**不推进 lastInjectedAt**（保持 < lastEvalAt → evaluateIfDone 守卫
      // 跳过复评，防"注入失败仍推进时间戳"导致每 tick 空转评估烧钱）；stall 留痕可观测
      nextProgress = {
        ...progress, rounds, remedyStall: true,
        lastRemedyError: remedyRes.reason ?? remedyRes.error ?? 'unknown', lastRemedyFailAt: remedyAt
      }
    }
    const saved = this._updateRule({ ...rule, progress: nextProgress, lastEval })
    if (!saved) return null // 注入 await 期间 pause/delete：不再记 remedy/覆盖控制面
    this._record(remedyRes.ok ? 'remedy' : 'remedy-failed', saved, {
      sessionId,
      eval: { met: output.met, score: output.score },
      detail: remedyRes.ok ? '改进意见已回注' : `注入失败，已 stall（${remedyRes.reason ?? 'unknown'}）`
    })
    return { met: false, score: output.score }
  }

  /** 对话转录（最近 N 条 user/assistant 消息文本；live 会话优先，下线走只读视图）。 */
  async _readTranscript(sessionId) {
    const agents = this.ctx?.get?.('agents')
    const agent = agents?.get?.(String(sessionId))
    let events = null
    if (agent) {
      // rc.5 适配：Session.events 已移除 → 兼容层取 snapshotEvents 快照（旧宿主读 .events）
      const read = sessionEventsReadOf(agent.session)
      if (!read.ok) throw new Error(`session events read failed: ${read.error ?? 'unknown'}`)
      events = read.events
    } else {
      // rc.5 移除 sessionPersistence.inspect → 兼容层走 open(id,'read')/read()/close() 读句柄，
      // 旧宿主回退 inspect；读取失败返回 null——有持久化服务却读不到 → 抛错让 tick 记 error/退避，
      // 不能伪造空对话继续评估（审计复核发现）。无持久化服务的测试/裁剪环境仍按空记录处理。
      const persistence = this.ctx?.get?.('sessionPersistence')
      events = await readStoredSessionEvents(persistence, String(sessionId))
      if (!Array.isArray(events)) {
        if (persistence) throw new Error('session transcript unavailable')
        events = []
      }
    }
    if (!Array.isArray(events)) return '(无可用对话记录)'
    const messages = events
      .filter((e) => e?.type === 'user/message' || e?.type === 'assistant/message')
      .slice(-this.cfg.transcriptMaxMessages)
    if (messages.length === 0) return '(无对话消息)'
    return messages.map((e) => {
      const data = e.data ?? {}
      const msg = data.message ?? data ?? {}
      const parts = Array.isArray(msg.content) ? msg.content : []
      const texts = parts.map((p) => typeof p === 'string' ? p : (typeof p?.text === 'string' ? p.text : '')).filter(Boolean)
      const role = e.type === 'user/message' ? '用户' : '助手'
      return `[${role}] ${texts.join('') || '(非文本)'}`
    }).join('\n').slice(0, this.cfg.transcriptMaxChars)
  }

  /** 评估模型链：规则 evalModel（activeModel 校验）→ 会话最后请求模型（排除 L1）→ strongestOf。 */
  _evalModelFor(rule, sessionId) {
    if (this.service?.activeModel && rule.goal?.evalModel) {
      const m = this.service.activeModel(rule.goal.evalModel)
      if (m) return m
    }
    const sid = sessionId ?? rule.target?.sessionId
    const agents = this.ctx?.get?.('agents')
    const agent = sid ? agents?.get?.(String(sid)) : null
    // rc.5 适配：Session.events 已移除 → 兼容层取快照；否则评估模型链退化到 strongestOf（忽略会话真实模型）
    const modelId = this._sessionHeaderModelId(sessionEventsOf(agent?.session))
    if (modelId) {
      const m = this.service?.activeModel?.(modelId) ?? null
      const m2 = m ?? this.service?.models?.find?.((x) => x.status === 'active' && (x.id.endsWith('/' + modelId) || modelId.endsWith('/' + x.id)))
      if (m2 && (m2.tier ?? 'L1') !== 'L1') return m2 // 执行器档不参与客观评估
    }
    return this.service?.strongestOf?.()?.model ?? null
  }

  /** 会话最后 request/header 的真实请求模型（header.config.model，兼容 h.model）。 */
  _sessionHeaderModelId(events) {
    if (!Array.isArray(events)) return null
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (e?.type === 'request/header') {
        const h = e.data?.header
        const m = typeof h?.model === 'string' && h.model ? h.model : (typeof h?.config?.model === 'string' && h.config.model ? h.config.model : null)
        if (m) return m
      }
    }
    return null
  }
}

// ────────────────────────────── 工具 ──────────────────────────────

/** 稳定前缀 id（与 store.newId 同风格；独立实现避免循环依赖）。 */
export function newId(prefix) {
  const ts = Date.now().toString(36)
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${ts}-${rand}`
}
