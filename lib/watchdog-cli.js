/**
 * /cortex watchdog … 子命令处理器（看门狗——定时注入与目标循环）。
 * 与 rate.js 同范式：分文件提供 { watchdog(rest) } handler 集，cli.js 只加一个 case。
 * 子命令：add task|goal / list / rm / pause / resume / run / goal / ws list|sessions|window / ui。
 * 未知子命令返回用法错误（绝不落入 /cortex default 的强制编排分支）。
 * @module dsh-cortex/watchdog-cli
 */

import { parseCliArgs, resolveWorkspaceRef } from './watchdog.js'
// rc.5/0.4：resolveByPath 为 Promise、工作区目录改由 environments.mainDirectory 提供
import { workspaceByPath, workspaceDirectoryOf } from './engine/dsh-compat.js'

const WINDOW_RE = /^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/

/** 规则状态标签（expired=定时中止，自然带说明；failed=评估连续失败终态化——A7）。 */
const STATE_LABEL = { active: '激活', paused: '暂停', done: '完成', exhausted: '轮次耗尽', expired: '已中止', failed: '评估失败' }

/** 目标可读引用（工作区标题优先）。async：rc.5 resolveByPath 返回 Promise，旧宿主同步值由 workspaceByPath 统一 await。 */
async function targetLabel(target, registry) {
  const t = target ?? {}
  if (t.sessionId) {
    const ws = t.workspaceId ? registry?.get?.(String(t.workspaceId)) : null
    return `对话${t.sessionId}${ws ? `（${ws.title ?? t.workspaceId}）` : ''}`
  }
  // rc.5：resolveByPath 返回 Promise——兼容层 await 两代（旧宿主同步值同一路径）
  const ws = t.workspaceId ? registry?.get?.(String(t.workspaceId))
    : (t.workspacePath ? await workspaceByPath(registry, t.workspacePath) : null)
  // 原文 `\`s` 中英混排——改（标题）最新对话
  if (ws) return `${ws.title ?? ws.id}（最新对话）`
  return t.workspaceId ? `工作区 ${t.workspaceId}` : `路径 ${t.workspacePath}`
}

/** /cortex status 的看门狗概要行：规则数/状态分布/最近触发；watchdog 未启用返回空串。 */
export function watchdogStatusLine(watchdog) {
  if (!watchdog) return ''
  try {
    const rules = watchdog.listRules()
    const counts = {}
    for (const r of rules) counts[r.state] = (counts[r.state] ?? 0) + 1
    const last = rules.reduce((acc, r) => {
      const t = r.progress?.lastTriggeredAt ?? r.progress?.lastInjectedAt
      return t && (!acc || t > acc) ? t : acc
    }, null)
    // 中文状态标签（与 /cortex watchdog list/status 的 STATE_LABEL 同源，不再把 active/paused 原样暴露）
    const dist = ['active', 'paused', 'done', 'exhausted', 'expired', 'failed'].map((s) => `${STATE_LABEL[s] ?? s} ${counts[s] ?? 0}`).join(' / ')
    return `\n看门狗: ${rules.length} 条规则（${dist}）${last ? `｜最近触发 ${last}` : ''}`
  } catch {
    return '' // 概要失败不扰动 status
  }
}

/** 构建 /cortex watchdog 处理器。 */
export function createWatchdogHandlers(watchdog, ctx, uiServer) {
  // 为什么请求时取：插件 apply 阶段 workspaceRegistry 可能尚未就绪（构造时取一次会永久拿到 null →
  // ws 列表/目标标题恒空）；每次请求从 ctx 取最新服务实例，宿主重载服务后也能跟上。
  const registryOf = () => ctx?.get?.('workspaceRegistry') ?? null
  const failOf = (error, prefix = '') => ({ kind: 'error', text: `${prefix}${error instanceof Error ? error.message : String(error)}` })
  const okOf = (text) => ({ kind: 'success', text })

  /** 规则摘要行（list 用）。 */
  async function ruleLine(r) {
    const t = await targetLabel(r.target, registryOf())
    if (r.kind === 'schedule') {
      const sc = r.schedule ?? {}
      const rule = sc.at ? `at ${sc.at}` : sc.afterSeconds ? `after ${sc.afterSeconds}s` : sc.everySeconds ? `every ${sc.everySeconds}s` : '?'
      const bound = sc.startAt ? `起 ${sc.startAt}` : ''
      const boundEnd = sc.endAt ? `止 ${sc.endAt}` : ''
      const fires = r.progress?.fires ?? r.progress?.triggered ?? 0
      const last = r.progress?.lastTriggeredAt ? new Date(r.progress.lastTriggeredAt).toLocaleString() : '-'
      return `[任务] ${r.id}「${r.name ?? '未命名'}」→ ${t}｜${rule}${bound}${boundEnd}｜${STATE_LABEL[r.state] ?? r.state}｜触发 ${fires} 次（最近 ${last}）`
    }
    if (r.kind === 'task-list') {
      const done = r.progress?.doneCount ?? 0
      return `[任务列表] ${r.id}「${r.name ?? '未命名'}」→ ${t}｜完成 ${done}/${(r.tasks ?? []).length} 条｜${STATE_LABEL[r.state] ?? r.state}`
    }
    const rounds = `${r.progress?.rounds ?? 0}/${r.goal?.maxRounds ?? 5}`
    const score = r.lastEval ? ` score=${r.lastEval.score.toFixed(2)} ${r.lastEval.met ? '✓达成' : '未达成'}` : ''
    // 未超长不拼省略号（此前无条件拼 …——短目标也显示"…"）
    const objText = (r.goal?.objectives ?? []).join('；')
    const objShort = objText.length > 50 ? objText.slice(0, 50) + '…' : objText
    return `[目标循环] ${r.id}「${objShort}」→ ${t}｜轮次 ${rounds}${score}｜${STATE_LABEL[r.state] ?? r.state}`
  }

  /** add 任务/目标：target 引用 + 正文 + flags。 */
  function parseAddRest(sub, rest) {
    const tokens = rest.split(/\s+/)
    const wsRef = resolveWorkspaceRef(registryOf(), tokens[0] ?? '')
    if (!wsRef) return { error: `首个参数需目标：ws:<工作区 id|路径> 或 session:<对话 id>（用 /cortex watchdog ws list 查看可用工作区）` }
    const { flags, rest: body } = parseCliArgs(tokens.slice(1).join(' '))
    if (!body.trim()) return { error: sub === 'task' ? '任务文本不能为空' : '目标文本不能为空（多个目标用 || 分隔）' }
    return { wsRef, flags, body: body.trim() }
  }

  async function addTask(rest) {
    const p = parseAddRest('task', rest)
    if (p.error) return failOf(new Error(p.error))
    const { wsRef, flags, body } = p
    const schedule = {
      at: flags.at || null,
      afterSeconds: flags.after ? Number(flags.after) : null,
      everySeconds: flags.every ? Number(flags.every) : null,
      startAt: flags.start || null,
      endAt: flags.end || null,
      count: flags.count ? Number(flags.count) : null,
      fires: 0,
      text: body
    }
    try {
      const rule = watchdog.addTask({ target: wsRef, name: flags.name || null, schedule })
      return okOf(`已创建看门狗任务 ${rule.id}（${await targetLabel(wsRef, registryOf())} · ${schedule.at ? `at ${schedule.at}` : schedule.afterSeconds ? `after ${schedule.afterSeconds} 秒` : `每 ${schedule.everySeconds} 秒`}${schedule.startAt ? ` · 起 ${schedule.startAt}` : ''}${schedule.endAt ? ` · 止 ${schedule.endAt}` : ' · 不限制结束'}）`)
    } catch (error) { return failOf(error) }
  }

  /** 任务列表：任务以 || 分隔（顺序即执行顺序）。 */
  async function addList(rest) {
    const p = parseAddRest('list', rest)
    if (p.error) return failOf(new Error(p.error))
    const { wsRef, flags, body } = p
    const tasks = body.split('||').map((s) => s.trim()).filter(Boolean)
    try {
      const rule = watchdog.addTaskList({ target: wsRef, name: flags.name || null, tasks })
      return okOf(`已创建任务列表 ${rule.id}（${tasks.length} 条任务 · 顺序执行：一条完成后自动注入下一条）`)
    } catch (error) { return failOf(error) }
  }

  async function addGoal(rest) {
    const p = parseAddRest('goal', rest)
    if (p.error) return failOf(new Error(p.error))
    const { wsRef, flags, body } = p
    const objectives = body.split('||').map((s) => s.trim()).filter(Boolean)
    const goal = {
      objectives,
      maxRounds: flags.rounds ? Number(flags.rounds) : null,
      evalModel: flags.eval || null,
      intervalSeconds: flags.interval ? Number(flags.interval) : null,
      // 无值开关 --every 被 parseCliArgs 解析为 ''（falsy）——必须用 !== undefined 判，否则防停摆周期被静默存成 one-shot
      mode: flags.every !== undefined ? 'every' : 'one-shot',
      // --no-notify 关闭达成摘要回注（--notify 显式开启；缺省开）。
      // 注意用 !== undefined：无值 flag 解析为 ''（falsy），三元判断会失效
      notify: flags['no-notify'] !== undefined ? false : (flags.notify ? true : null),
      startAt: flags.start || null,
      endAt: flags.end || null,
      taskText: flags.task || null
    }
    try {
      const rule = watchdog.addGoal({ target: wsRef, name: flags.name || null, goal })
      return okOf(`已创建目标循环 ${rule.id}（${objectives.length} 个目标 · 上限 ${rule.goal.maxRounds ?? '默认 5'} 轮 · ${goal.mode === 'every' ? `防停摆周期 ${goal.intervalSeconds ?? '默认 300'} 秒` : '一次任务，评估驱动'}${goal.endAt ? ` · 止 ${goal.endAt}` : ' · 不限制结束'}）`)
    } catch (error) { return failOf(error) }
  }

  async function wsCmd(rest) {
    const m = /^(\S*)\s*(.*)$/s.exec(rest)
    const [sub, body] = [m[1] ?? '', (m[2] ?? '').trim()]
    const registry = registryOf()
    if (sub === '' || sub === 'list') {
      const list = registry?.list?.() ?? []
      if (list.length === 0) return okOf('当前无工作区（可用 /cortex watchdog ws add <路径> 创建——或 DSH 侧边栏新建工作区）')
      return okOf(['工作区:', ...list.map((w) => ` - ${w.id}「${w.title ?? ''}」${workspaceDirectoryOf(registry, w) ?? '(目录不可用)'}（对话 ${w.sessionIds?.length ?? 0}）`)].join('\n'))
    }
    if (sub === 'sessions') {
      // rc.5：resolveByPath 是 Promise——必须 await 后再判空（比较的是解析后的 Workspace 对象）
      const ws = !body ? null : (registry?.get?.(body) ?? await workspaceByPath(registry, body) ?? null)
      if (!ws) return failOf(new Error(`工作区不存在: ${body || '(未指定)'}`))
      return okOf([`「${ws.title ?? ''}」${workspaceDirectoryOf(registry, ws) ?? '(目录不可用)'} 的会话:`, ...(ws.sessionIds ?? []).map((s) => ` - ${s}`)].join('\n'))
    }
    if (sub === 'window') {
      // 工作区间改为**全局**（对全部任务生效）——不再按工作区设置；
      // 用法：ws window <HH:MM-HH:MM> [--days 0-6,…]（设）| ws window（查）| ws window clear（清）
      const parts = body.split(/\s+/)
      const cur = watchdog.windowFor()
      const time = parts[0] ?? ''
      if (time.startsWith('ws:')) return failOf(new Error('工作区间已改为全局（无需指定工作区）：/cortex watchdog ws window <HH:MM-HH:MM> [--days 0-6,…]'))
      if (time === 'clear') {
        const removed = watchdog.clearWindow()
        return removed ? okOf('工作区间已清除（恢复全天可执行）') : failOf(new Error('未设置过工作区间'))
      }
      if (!WINDOW_RE.test(time)) {
        if (cur) return okOf(`工作区间（全局） ${cur.start}-${cur.end}${Array.isArray(cur.days) ? `（周${cur.days.map((d) => '日一二三四五六'[Number(d)] ?? String(d)).join('·')}）` : '（每天）'}——对所有任务生效（跨天如 22:00-06:00 已支持）`)
        return okOf('未设置工作区间——任务全天可执行（/cortex watchdog ws window <HH:MM-HH:MM> 设置全局区间）')
      }
      const [, start, end] = /^([^:]+:[^:]+)-([^:]+:[^:]+)$/.exec(time)
      const { flags } = parseCliArgs(parts.slice(1).join(' '))
      // --days 0-6,…（1=周一…0=周日）；非法 token 明确拒绝（旧实现过滤后空数组被 setWindow 存成“每天”）
      let days = null
      if (flags.days !== undefined) {
        const raw = String(flags.days).trim()
        const tokens = raw ? raw.split(',').map((s) => s.trim()).filter(Boolean) : []
        const nums = tokens.map(Number)
        if (tokens.length === 0 || nums.some((n) => !Number.isInteger(n) || n < 0 || n > 6)) {
          return failOf(new Error('--days 需为 0-6 的逗号分隔列表（1=周一…0=周日）'))
        }
        days = nums.map((n) => String(n))
      }
      try {
        watchdog.setWindow(null, null, start, end, days)
        return okOf(`工作区间（全局）已设置: ${start}-${end}${days ? `（周 ${days.map((d) => '日一二三四五六'[Number(d)] ?? String(d)).join('·')}）` : '（每天）'}——对所有任务生效`)
      } catch (error) { return failOf(error) }
    }
    if (sub === 'add') {
      // 新增工作区（workspaceRegistry.create——对已有目录复用；看门狗任务即可指向它）
      const pathArg = body
      if (!pathArg) return failOf(new Error('用法: /cortex watchdog ws add <目录路径>'))
      try {
        const created = registry?.create ? await registry.create(pathArg) : null
        if (!created) return failOf(new Error('workspaceRegistry 不可用'))
        return okOf(`工作区已就绪: ${created.id}「${created.title ?? ''}」${workspaceDirectoryOf(registry, created) ?? '(目录不可用)'}`)
      } catch (error) { return failOf(error) }
    }
    return failOf(new Error('用法: /cortex watchdog ws [list|sessions <id>|window …|add <路径>]'))
  }

  /** 手动触发：runNow 同样走注入通道（manual 行）。 */
  async function runCmd(ruleId) {
    if (!ruleId) return failOf(new Error('用法: /cortex watchdog run <规则 id>'))
    try {
      const res = await watchdog.runNow(ruleId)
      // runNow 在 already-firing/target 解析失败/inject 失败时返回 injected:false 而非抛错；必须如实提示
      if (res && res.injected === false) return failOf(new Error(res.reason || '未注入'))
      return okOf(`已在规则 ${ruleId} 上执行手动触发（注入队列）`)
    } catch (error) { return failOf(error) }
  }

  return {
    async watchdog(rest) {
      const m = /^(\S*)\s*(.*)$/s.exec(rest)
      const [sub, body] = [m[1] ?? '', (m[2] ?? '').trim()]
      try {
        switch (sub) {
          case 'add': {
            const kind = body.split(/\s+/)[0]
            const restBody = body.split(/\s+/).slice(1).join(' ')
            if (kind === 'task') return addTask(restBody)
            if (kind === 'goal') return addGoal(restBody)
            if (kind === 'list') return addList(restBody)
            return failOf(new Error('用法: /cortex watchdog add task <目标> <任务文本…> [--every 秒|--at ISO|--after 秒] | /cortex watchdog add goal <目标> <目标1>||<目标2> [--rounds n] [--eval model] [--interval 秒] [--every] [--no-notify] | /cortex watchdog add list <目标> <任务1>||<任务2>…'))
          }
          case 'list': {
            const rules = watchdog.listRules()
            if (rules.length === 0) return okOf('看门狗规则为空（/cortex watchdog add task … 创建）')
            // 规则行含目标标签（rc.5 resolveByPath 异步）——逐条 await 后汇总
            return okOf([`看门狗规则 (${rules.length}):`, ...(await Promise.all(rules.map(ruleLine)))].join('\n'))
          }
          case 'rm': {
            watchdog.remove(body)
            return okOf(`规则已删除: ${body}`)
          }
          case 'pause': {
            const r = watchdog.pause(body)
            return okOf(`规则已暂停: ${r.id}`)
          }
          case 'resume': {
            const r = watchdog.resume(body)
            return okOf(`规则已恢复: ${r.id}`)
          }
          case 'run':
            return runCmd(body)
          case 'goal': {
            const rule = watchdog.getRule(body)
            if (!rule || rule.deleted) return failOf(new Error(`规则不存在: ${body}`))
            if (rule.kind !== 'goal-loop') return failOf(new Error(`规则 ${body} 不是目标循环（kind=${rule.kind}）`))
            const ev = rule.lastEval
            const lines = [
              `目标循环 ${rule.id}「${rule.goal?.mode === 'every' ? '周期防停摆' : '评估驱动'}」`,
              ` 目标: ${(rule.goal?.objectives ?? []).join(' || ') || '-'}`,
              ` 进度: ${rule.progress?.rounds ?? 0}/${rule.goal?.maxRounds ?? '默认 5'} 轮${rule.state === 'exhausted' ? '（已达上限——人工介入）' : ''}｜状态: ${STATE_LABEL[rule.state] ?? rule.state}`,
              ` 上一次注入: ${rule.progress?.lastInjectedAt ?? '-'}｜上一次评估: ${rule.progress?.lastEvalAt ?? '-'}`
            ]
            if (ev) {
              lines.push(` 评估: ${ev.met ? '✓达成' : '未达成'} score=${ev.score.toFixed(2)}｜${ev.summary ?? ''}`)
              if (Array.isArray(ev.issues) && ev.issues.length > 0) ev.issues.slice(0, 5).forEach((i, n) => lines.push(`    ${n + 1}. [${i.goal || '-'}] ${i.issue}｜建议: ${i.suggestion || '-'}`))
              if (ev.remediation) lines.push(` 改进意见（已回注）: ${ev.remediation.slice(0, 120)}`)
            } else lines.push(' 评估: 尚未执行')
            return okOf(lines.join('\n'))
          }
          case 'ws':
            return wsCmd(body)
          case 'ui': {
            // B4：createUiServer 未导出 port——从 status() 取真实端口（null=未启动回退默认 8788）
            const port = uiServer?.status?.()?.port ?? 8788
            return okOf(`看门狗管理页: http://127.0.0.1:${port}/watchdog`)
          }
          default:
            return failOf(new Error('用法: /cortex watchdog add task|goal|list|rm|pause|resume|run|goal|ws list|sessions|window|add|ui'))
        }
      } catch (error) {
        return failOf(error, '看门狗: ')
      }
    }
  }
}
