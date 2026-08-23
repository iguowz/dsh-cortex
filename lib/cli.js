/**
 * /cortex 斜杠命令组（人工操作与诊断）。
 * 子命令：status / task <id> / trace <id> / kpi [id] / models / policies / rate [refresh] / reset / ui start|stop|status / help
 * @module dsh-cortex/cli
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRateService } from './rate.js'
import { PREFERENCE_REASON_COVERAGE } from './service.js' // 偏好内容覆盖阈值（第 67 轮，展示用）

/** 状态目录中可删除的数据文件（任务/节点/轨迹/策略/缓存/评估/画像回写/模型启停/汇率/心跳）。 */
// 第 89 轮：l0_capabilities.json 属状态数据（reset 一并清除——L0 能力库随重置归零）
export const STATE_FILES = ['*.jsonl', 'fx_rate.json', 'model_states.json', 'profile_overrides.json', 'mounted.json', 'model_preference.json', 'l0_capabilities.json']

const isStateFile = (name) => name.endsWith('.jsonl') || STATE_FILES.slice(1).includes(name)

/** 删除状态数据文件（保留目录）；返回删除的文件名清单。 */
export function resetStateDir(stateDir) {
  const removed = []
  let names = []
  try {
    names = fs.readdirSync(stateDir)
  } catch {
    return removed // 目录不存在：无文件可删（全新状态）
  }
  for (const name of names) {
    if (!isStateFile(name)) continue
    try {
      fs.rmSync(path.join(stateDir, name))
      removed.push(name)
    } catch { /* 单文件失败不阻断整体重置 */ }
  }
  return removed
}

/** 构建命令 handler。 */
export function createCommandHandlers(service, ctx) {
  return {
    status() {
      const s = service.stats()
      return {
        kind: 'success',
        text: [
          'Cortex 编排引擎（dsh-cortex v' + s.version + '）',
          `状态目录: ${s.stateDir}`,
          `任务 ${s.tasks}（running ${s.runningTasks ?? '-'}）｜节点 ${s.nodes}｜尝试 ${s.attempts}｜策略 ${s.policies}｜失败模式 ${s.failurePatterns}｜流水 ${s.usage}`,
          `编排纪律: ${s.disciplineSuppressed ? '当前被活跃任务抑制（会话内 ${s.disciplineWindowMs / 60000} 分钟无活动自动恢复）' : '正常提示——可拆解任务会引导走 Cortex 流程'}`,
          `模型偏好: ${s.preferredModel ? s.preferredModel + (s.preferredReason ? `（偏好内容: ${s.preferredReason}）` : '（未填偏好内容——仅能力匹配即采用）') : '未设置（用配置 defaultExecutorModel/动态路由）'}`,
          `路由模式: ${s.routingMode}｜模型: ${s.models.map((m) => `${m.id}[${m.tier}]`).join(', ')}`,
          `引擎启动: ${s.startedAt}`
        ].join('\n')
      }
    },

    task(taskId) {
      if (!taskId) return { kind: 'error', text: '用法: /cortex task <taskId>' }
      const tree = service.taskTree(taskId)
      if (!tree) return { kind: 'error', text: `任务不存在: ${taskId}` }
      const nodes = tree.tree.nodes
      const lines = [
        `任务 ${taskId}（${tree.task.status}）: ${tree.task.goal ?? ''}`,
        `画像: ${JSON.stringify(tree.task.profile ?? {})}`,
        `策略: ${tree.task.strategy_source}（similarity ${tree.task.strategy_similarity}）`,
        `预算: $${tree.task.budget?.limit} 已用 $${(Object.values(tree.task.budget?.used ?? {}).reduce((a, b) => a + b, 0)).toFixed(4)}`,
        '',
        ...nodes.map((n) => `${n.id} ${'  '.repeat(n.depth)}[${n.status}] ${n.taskType} ← ${String(n.goal).slice(0, 60)}${n.finalModel ? ` (${n.finalModel})` : ''}`)
      ]
      return { kind: 'success', text: lines.join('\n') }
    },

    trace(taskId) {
      if (!taskId) return { kind: 'error', text: '用法: /cortex trace <taskId>' }
      const attempts = service.store.query('attempts', (a) => a.taskId === taskId)
      const decisions = service.store.query('decisions', (d) => d.taskId === taskId)
      if (attempts.length === 0 && decisions.length === 0) return { kind: 'success', text: `任务 ${taskId} 暂无执行轨迹` }
      const lines = [
        `任务 ${taskId} 执行轨迹:`,
        ...attempts.map((a) => `  ${a.at ?? a.createdAt ?? ''} ${a.nodeId} [${a.status}] ${a.model}(${a.tier}) $${a.cost?.toFixed(4) ?? '-'} ${a.latencyMs ?? 0}ms ${a.failureType ?? ''}`),
        ...decisions.map((d) => `  ${d.at ?? d.createdAt ?? ''} ${d.nodeId} review: ${d.status} → ${d.next_action}${d.reason_code ? ` (${d.reason_code})` : ''}`)
      ]
      return { kind: 'success', text: lines.join('\n') }
    },

    kpi(taskId) {
      const report = service.report(taskId ? { task_id: taskId } : {})
      return { kind: 'success', text: JSON.stringify(report.task ?? report.global, null, 2) }
    },

    models(reset) {
      // /cortex models reset：清除评测回写画像，恢复静态基准（重新对比评测）
      if (reset) {
        const r = service.resetModelProfiles()
        return {
          kind: 'success',
          text: `✓ 模型评测回写已重置（${r.models.length} 个模型恢复静态基准画像）\n重置前: ${JSON.stringify(r.before.map((m) => `${m.id}[successRate=${m.successRate}]`))}`
        }
      }
      return {
        kind: 'success',
        text: service.models.map((m) => [
          `${m.id} [${m.tier}] (${m.status})`,
          `  能力: ${(m.capabilities ?? []).join('/')}`,
          `  单价 $${m.price?.inputPer1k ?? 0}/$${m.price?.outputPer1k ?? 0} per 1K｜P95 ${m.latencyP95Ms ?? '-'}ms｜成功率 ${m.successRate ?? '-'}`,
          `  质量: ${JSON.stringify(m.profiles ?? m.defaultQuality)}${m.exec?.attempts ? `｜执行 ${m.exec.attempts} 次（成功 ${m.exec.complete}／失败 ${m.exec.failed}，实测成功率 ${Math.round((m.exec.complete / m.exec.attempts) * 1000) / 1000}——样本≥3 时路由采用）` : '（暂无执行画像——以评测/静态为准）'}`
        ].join('\n')).join('\n\n')
      }
    },

    policies(action) {
      const [cmd, id] = String(action ?? '').trim().split(/\s+/)
      // 策略受控变更：/cortex policies disable|enable <id>（版本化策略逐条启停，回滚即重新 enable）
      if ((cmd === 'disable' || cmd === 'enable') && id) {
        try {
          const r = service.setPolicyEnabled(id, cmd === 'enable')
          return { kind: 'success', text: `策略 ${r.policyId} v${r.version} 已${r.enabled ? '启用' : '禁用'}（匹配跳过禁用）` }
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
        }
      }
      const policies = service.store.query('policies', () => true)
      if (policies.length === 0) return { kind: 'success', text: '策略库为空' }
      // 第 101 轮：模板家族（灰度视图）——同指纹多版本的 metrics 驱动择优对账
      const familyText = service.policyFamilies().map((f) => {
        const label = `${f.fingerprint?.task_type ?? 'unknown'}/${f.fingerprint?.domain ?? 'unknown'}`
        const lines = [`模板家族 ${label}（${f.versionCount} 版本 · 可命中 ${f.activeVersionCount}）`]
        for (const v of f.versions) {
          const m = v.metrics ?? {}
          const state = v.enabled ? (v.status ?? 'active') : 'disabled'
          const pos = v.winner ? ' ← 当前命中' : (v.enabled && v.status === 'active' ? ' 灰度中' : ' 停用')
          lines.push(`  v${v.version}(评分${v.score.toFixed(3)}) ${state} 样本 ${m.samples ?? 0} 成 ${m.successes ?? 0} 败 ${m.failures ?? 0}${pos}`)
        }
        return lines.join('\n')
      })
      const list = policies.map((p) => { const m = p.metrics ?? {}; return p.id + ' v' + p.version + ' ' + p.task_type + '/' + p.domain + ' 样本 ' + p.sample_size + ' 置信度 ' + p.confidence + ' ' + p.status + (p.enabled === false ? '（已禁用）' : '') + (p.metrics ? ('｜模板指标 任务 ' + (m.samples ?? 0) + ' 成 ' + (m.successes ?? 0) + ' 败 ' + (m.failures ?? 0) + ' 成本 $' + (m.totalCost ?? 0) + ' 均值质量 ' + (m.avgQuality ?? '-') + (m.degradedStreak ? '｜连续败 ' + m.degradedStreak : '')) : '') }).join('\n')
      // 显式子命令 families 只展示家族视图
      if (cmd === 'families') return { kind: 'success', text: familyText.length > 0 ? familyText.join('\n') : '策略库为空' }
      return { kind: 'success', text: list + (familyText.length > 0 ? '\n\n' + familyText.join('\n') : '') }
    },

    /** 当日 USD→CNY 汇率（落库缓存读取；refresh 时强制拉取并刷新落库）。 */
    async rate(refresh) {
      const rs = createRateService(service.stateDir)
      if (refresh) {
        try {
          const rec = await rs.refreshNow()
          return { kind: 'success', text: `汇率已刷新: 1 USD ≈ ¥${rec.rate.toFixed(4)}（${rec.source} · ${rec.date}）` }
        } catch (e) {
          const fallback = rs.get()
          return { kind: 'error', text: `汇率拉取失败: ${e instanceof Error ? e.message : String(e)}（当前使用 ¥${fallback.rate.toFixed(4)} 兜底值）` }
        }
      }
      const rec = rs.get()
      return {
        kind: 'success',
        text: `美元→人民币: 1 USD ≈ ¥${rec.rate.toFixed(4)}（${rec.source}${rec.date ? ' · ' + rec.date : ''}${rec.fresh ? '' : ' · 非当日（用之前成功数据）'} · 今日尝试 ${rec.todayAttempts ?? 0}/${rec.maxTodayAttempts ?? 3}${rec.refreshing ? ' · 刷新中' : ''}）`
      }
    },

    /** 模型偏好（第 65 轮 + 第 67 轮）：/cortex model-pref [show|set <id> [偏好内容]|clear]
     * 偏好内容 = 该模型适用哪些任务；路由按内容覆盖匹配（≥ PREFERENCE_REASON_COVERAGE 且能力匹配/质量<0.9 时采用）。
     */
    /** L0 能力库（第 89 轮）：/cortex l0 [list|show <id>|remove <id>|generate <goal…>|run <id>] */
    async l0(rest) {
      const parts = String(rest ?? '').trim().split(/\s+/)
      const [cmd, id] = parts
      try {
        if (cmd === 'list' || cmd === '') {
          const r = await service.l0Api('list')
          const s = r.summary
          return { kind: 'success', text: 'L0 能力库: ' + s.capabilities + '/' + s.total + ' 活动｜累计 ' + s.uses + ' 次使用｜估算节省 $' + s.savedCost + '\n' + (r.capabilities.length === 0 ? '（空——/cortex l0 generate 由 AI 生成，或 add 手动添加）' : r.capabilities.map((c) => c.id + ' v' + (c.version ?? 1) + ' ' + (c.uses ?? 0) + ' 次' + (c.disabled ? ' [disabled]' : '') + ' ' + c.name).join('\n')) }
        }
        if (cmd === 'show' && id) {
          const r = await service.l0Api('show', { id })
          return { kind: 'success', text: JSON.stringify(r.capability, null, 2) }
        }
        if (cmd === 'remove' && id) {
          const r = await service.l0Api('remove', { id })
          return { kind: 'success', text: '已移除 L0 能力: ' + r.removed }
        }
        if (cmd === 'generate') {
          const goal = id ? parts.slice(1).join(' ') : null
          const r = await service.l0Api('generate', { goal: goal || 'L0 工具: 确定性文本变换' })
          return { kind: 'success', text: '✓ AI 生成 L0 能力（已校验入库）: ' + r.capability.id + ' v' + r.capability.version }
        }
        if (cmd === 'run' && id) {
          const r = await service.l0Api('run', { id, input: null })
          return { kind: 'success', text: 'L0 试运行 ' + id + ': ' + JSON.stringify(r.output) }
        }
        return { kind: 'error', text: '用法: /cortex l0 [list|show <id>|remove <id>|generate <goal…>|run <id>|add（通过 cortex_l0 工具）]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    modelPref(rest) {
      const parts = String(rest ?? '').trim().split(/\s+/)
      const [cmd, id] = parts
      const reason = parts.slice(2).join(' ').trim() || null
      try {
        if (cmd === 'set' && id) {
          const r = service.setModelPreference(id, reason)
          return { kind: 'success', text: r.reason
            ? `模型偏好已设置: ${r.modelId}（偏好内容: ${r.reason}——任务场景被内容覆盖（≥${PREFERENCE_REASON_COVERAGE}）且能力匹配/质量<0.9 时优先采用；clear 清除）`
            : `模型偏好已设置: ${r.modelId}（未填写偏好内容——仅能力匹配且质量<0.9 时优先采用；建议 ${'`'}set ${id} 偏好内容${'`'}；clear 清除）` }
        }
        if (cmd === 'clear') {
          service.setModelPreference(null)
          return { kind: 'success', text: '模型偏好已清除（回退配置 defaultExecutorModel/动态路由）' }
        }
        const cur = service.preferredModelId()
        const curReason = service.preferenceReason()
        return { kind: 'success', text: cur
          ? `当前模型偏好: ${cur}${curReason ? `（偏好内容: ${curReason}）` : '（未填偏好内容——仅能力匹配即采用）'}`
          : '当前未设置模型偏好（回退配置 defaultExecutorModel/动态路由）' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 重置 Cortex 状态：删除状态数据文件（任务/策略/评测/模型启停/汇率缓存），从零开始。 */
    reset() {
      const removed = resetStateDir(service.stateDir)
      if (removed.length === 0) return { kind: 'success', text: '状态目录已为空（无需重置）' }
      return {
        kind: 'success',
        text: `已重置 Cortex 状态（删除 ${removed.length} 个文件）:\n${removed.join(', ')}\n清空后宿主进程内存缓存仍在——重启宿主后任务/策略/评测/模型启停/汇率缓存将全部从零开始`
      }
    },

    ui(sub, rest, uiServer) {
      if (!uiServer) {
        if (sub === 'status') return { kind: 'success', text: 'UI 服务未装载（配置 uiEnabled: true 可启用）' }
        return { kind: 'error', text: 'UI 服务未装载' }
      }
      switch (sub) {
        case 'start': {
          const port = uiServer.start(Number(rest) || undefined)
          return { kind: 'success', text: `Cortex 控制台已启动: http://127.0.0.1:${port}` }
        }
        case 'stop': {
          uiServer.stop()
          return { kind: 'success', text: 'Cortex 控制台已停止' }
        }
        case 'status': {
          const info = uiServer.status()
          return { kind: 'success', text: info ? `运行中: http://127.0.0.1:${info.port}（${info.startTime}）` : '已停止' }
        }
        default:
          return { kind: 'error', text: '用法: /cortex ui start [port] | stop | status' }
      }
    }
  }
}

/** 组装 /cortex 命令注册（与 tssdp 相同风格）。 */
export function registerCortexCommand(ctx, service, uiServer) {
  const handlers = createCommandHandlers(service, ctx)
  ctx.commands.register({
    name: 'cortex',
    description: 'Cortex 低成本多模型编排引擎：状态/任务/轨迹/KPI/模型/策略/控制台',
    input: { hint: 'status|task <id>|trace <id>|kpi [id]|models|policies|ui start|stop|status …' },
    handler: async (invocation) => {
      const raw = (invocation.rawInput ?? '').trim()
      const m = /^(\S*)\s*(.*)$/s.exec(raw)
      const [sub, rest] = [m[1], m[2].trim()]
      switch (sub) {
        case 'status':
          return handlers.status()
        case 'task':
          return handlers.task(rest)
        case 'trace':
          return handlers.trace(rest)
        case 'kpi':
          return handlers.kpi(rest || undefined)
        case 'models':
          return handlers.models(/^reset$/i.test(rest.split(/\s+/)[0] ?? ''))
        case 'policies':
          return handlers.policies(rest)
        case 'model-pref':
          return handlers.modelPref(rest)
        case 'l0':
          return handlers.l0(rest)
        case 'rate':
          return handlers.rate(/^refresh$/i.test(rest.split(/\s+/)[0] ?? ''))
        case 'reset':
          return handlers.reset()
        case 'ui':
          return handlers.ui(rest.split(/\s+/)[0], rest.split(/\s+/)[1], uiServer)
        case '':
        case 'help':
          return {
            kind: 'success',
            text: [
              'Cortex 低成本多模型编排引擎（dsh-cortex）',
              '',
              '/cortex status            引擎状态与统计',
              '/cortex task <taskId>     任务详情与任务树',
              '/cortex trace <taskId>    执行轨迹（尝试/验收决策）',
              '/cortex kpi [taskId]      KPI 报表',
              '/cortex models            模型注册表',
              '/cortex policies          策略库（families 显示模板家族灰度视图）',
              '/cortex rate [refresh]    当日美元→人民币汇率（refresh 强制拉取）',
              '/cortex reset             重置 Cortex 状态（删任务/策略/评测/模型启停/汇率缓存；重启后生效）',
              '/cortex ui start [port]   启动本地控制台（默认 8788）',
              '/cortex ui stop|status    停止/查询控制台'
            ].join('\n')
          }
        default:
          // 第 81 轮：/cortex + 用户输入（非子命令）→ 强制 Cortex 编排（豁免无效）——
          // 返回确认指令（主模型据纪律文本将输入作为任务启动 cortex_start → 拆解 → 执行 → review）
          if (rest.length > 0) {
            return {
              kind: 'success',
              text: `已按 /cortex 强制进入 Cortex 编排：${rest.slice(0, 200)}（豁免不适用——将执行 cortex_start→拆解→子模型执行→review→policy 完整流程）`
            }
          }
          return { kind: 'error', text: `未知子命令 "${sub}"。使用 /cortex help 查看用法` }
      }
    }
  })
}
