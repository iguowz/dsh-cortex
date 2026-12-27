/**
 * /cortex 斜杠命令组（人工操作与诊断）。
 * 子命令：status / task <id> / trace <id> / kpi [id] / models / model-pref / policies / l0 /
 *        rate [refresh] / reset / ui start|stop|status / watchdog / help（补全清单）
 * @module dsh-cortex/cli
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRateService, rateFetcherFor } from './rate.js'
import { createWatchdogHandlers, watchdogStatusLine } from './watchdog-cli.js' // 看门狗子命令组
import { WEIGHT_KEYS } from './engine/weight-learn.js' // 权重学习链③（CLI 展示/路由子命令）
import { ROUTING_MODES } from './engine/router.js' // 路由 apply 的模式合法性校验
import { PREFERENCE_REASON_COVERAGE } from './service.js' // 偏好内容覆盖阈值（展示用）
// 状态重置清单/删除逻辑（中立模块——service.resetState 与 CLI 共用；re-export 保持既有导入方兼容）
export { STATE_FILES, resetStateDir } from './engine/state-reset.js'

/** 构建命令 handler。 */
export function createCommandHandlers(service, ctx) {
  return {
    status() {
      const s = service.stats()
      // 先求值再插值——原内层模板字面量嵌在单引号串内不展开，抑制时输出字面 `${...}`
      const mins = Math.round((s.disciplineWindowMs ?? 15 * 60 * 1000) / 60000)
      return {
        kind: 'success',
        text: [
          'Cortex 编排引擎（dsh-cortex v' + s.version + '）',
          `状态目录: ${s.stateDir}`,
          `任务 ${s.tasks}（running ${s.runningTasks ?? '-'}）｜节点 ${s.nodes}｜尝试 ${s.attempts}｜策略 ${s.policies}｜失败模式 ${s.failurePatterns}｜流水 ${s.usage}`,
          `编排纪律: ${s.disciplineSuppressed ? `当前被活跃任务抑制（会话内 ${mins} 分钟无活动自动恢复）` : '正常提示——可拆解任务会引导走 Cortex 流程'}`,
          `模型偏好: ${s.preferredModel ? s.preferredModel + (s.preferredReason ? `（偏好内容: ${s.preferredReason}）` : '（未填偏好内容——仅能力匹配即采用）') + '（能力偏好场景）' : '未设置（动态路由：按任务所需能力自动匹配）'}`,
          `兜底执行模型: ${s.executorFallback ? (s.executorFallback.enabled ? `已启用 → ${s.executorFallback.resolvedModelId ?? '不可用'}` : '未启用（默认——子模型不可用时直接报错）') : '-'}`,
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
      // 工作流控制状态（阶段三）：暂停/终止/隔离必须一眼可见——否则"任务为何不动"无法从详情判断
      const ctl = service.controlOf(taskId)
      const ctlLine = ctl.status === 'running' && ctl.isolated.length === 0
        ? '控制: 运行中（无暂停/隔离）'
        : `控制: ${ctl.status}${ctl.isolated.length > 0 ? `｜已隔离 ${ctl.isolated.join('、')}` : ''}（${ctl.by ?? '-'}${ctl.reason ? `：${ctl.reason}` : ''}）`
      // 组织模式（任务属性）：一眼看清"这个任务走了哪套模式、谁定的、为什么"（标准模式零介入要能自证）
      const orgInfo = service.organizationModeInfo(tree.task)
      const orgLine = `组织模式: ${orgInfo.mode}${orgInfo.mode === 'department' ? '（归属/授权档/治理否决生效）' : '（标准：零介入）'}｜来源 ${orgInfo.source === 'model' ? '主模型选择' : orgInfo.source === 'auto' ? '引擎按画像判定' : orgInfo.source === 'human' ? '人工改判' : '全局默认'}${orgInfo.reason ? `｜${orgInfo.reason}` : ''}`
      const lines = [
        `任务 ${taskId}（${tree.task.status}）: ${tree.task.goal ?? ''}`,
        `画像: ${JSON.stringify(tree.task.profile ?? {})}`,
        `策略: ${tree.task.strategy_source}（similarity ${tree.task.strategy_similarity}）`,
        `预算: $${tree.task.budget?.limit} 已用 $${(Object.values(tree.task.budget?.used ?? {}).reduce((a, b) => a + b, 0)).toFixed(4)}`,
        orgLine,
        ctlLine,
        '',
        ...nodes.map((n) => `${n.id} ${'  '.repeat(n.depth)}[${n.status}] ${n.taskType} ← ${String(n.goal).slice(0, 60)}${n.finalModel ? ` (${n.finalModel})` : ''}`)
      ]
      return { kind: 'success', text: lines.join('\n') }
    },

    trace(taskId) {
      if (!taskId) return { kind: 'error', text: '用法: /cortex trace <taskId>' }
      const attempts = service.store.query('attempts', (a) => a.taskId === taskId)
      const decisions = service.store.query('decisions', (d) => d.taskId === taskId)
      const nodes = service.store.taskNodes(taskId)
      // 轨迹 = 节点树快照 + attempts（升级/纠偏/恢复/缓存标记）+ decisions（评审结论）——DSH 会话内完整查看
      const lines = [`任务 ${taskId} 执行轨迹:`]
      if (nodes.length > 0) {
        lines.push('节点树:')
        lines.push(...nodes.map((n) => `  ${n.id} ${'  '.repeat(n.depth)}[${n.status}] ${n.taskType} ${String(n.goal).slice(0, 44)}${n.finalModel ? ` ← ${n.finalModel}` : ''}${n.recoveryAction ? ` | 恢复:${n.recoveryAction}` : ''}${n.fixAgent ? ' | 纠偏落答' : ''}${n.capSanitized ? ' | 能力净化' : ''}`))
      }
      if (attempts.length > 0) {
        lines.push('尝试:')
        lines.push(...attempts.map((a) => `  ${a.at ?? a.createdAt ?? ''} ${a.nodeId} [${a.status}] ${a.model}(${a.tier}) $${a.cost?.toFixed(4) ?? '-'} ${a.latencyMs ?? 0}ms${a.upgrade ? ' 升级' : ''}${a.fallback ? ' 回退' : ''}${a.repeat ? ' 重复投票' : ''}${a.fromCache ? ' 缓存' : ''}${a.failureType ? ` | ${a.failureType}` : ''}`))
      }
      if (decisions.length > 0) {
        lines.push('评审:')
        lines.push(...decisions.map((d) => `  ${d.at ?? d.createdAt ?? ''} ${d.nodeId} review: ${d.status} → ${d.next_action}${d.reason_code ? ` (${d.reason_code})` : ''}${d.source === 'auto' ? ' [自动]' : d.source === 'review-agent' ? ' [评审Agent]' : ''}`))
      }
      if (attempts.length === 0 && decisions.length === 0 && nodes.length === 0) return { kind: 'success', text: `任务 ${taskId} 暂无执行轨迹` }
      return { kind: 'success', text: lines.join('\n') }
    },

    kpi(taskId) {
      // B3：缺失任务 id 时 service.report 抛裸异常——包 try/catch 统一为 {kind:'error'}（与其它命令同错误面）
      try {
        const report = service.report(taskId ? { task_id: taskId } : {})
        return { kind: 'success', text: JSON.stringify(report.task ?? report.global, null, 2) }
      } catch (error) {
        return { kind: 'error', text: `KPI 不可用: ${error instanceof Error ? error.message : String(error)}` }
      }
    },

    async runtime() {
      try {
        const r = await service.runtimeSurface()
        const mark = (ok) => (ok ? '✓' : '✗')
        const lines = [
          'Cortex 运行时能力面:',
          `执行器预设: ${r.executorPreset ?? '(继承父会话)'}`,
          `技能服务: ${r.skills.serviceAvailable ? '可用' : '不可用'}${r.skills.listAvailable ? '' : '（目录未枚举）'} · 共 ${r.skills.total} 项`,
          ...r.skills.bundled.map((s) => `  ${mark(s.registered)} ${s.name}${s.source ? `（${s.source}${s.provider ? '/' + s.provider : ''}）` : ''}`),
          `技能工具: ${mark(r.tools.skillTool)} skill`,
          `MCP 工具: ${r.tools.mcpCount} 个${r.tools.mcpServers.length ? `（${r.tools.mcpServers.join(', ')}）` : ''}${r.tools.enumerable ? '' : '（工具目录不可枚举）'}`
        ]
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: `运行时能力面不可用: ${error instanceof Error ? error.message : String(error)}` }
      }
    },

    models(reset) {
      // /cortex models reset：清除评测回写画像，恢复静态基准（重新对比评测）
      // 另支持 enable <id> / disable <id> / refresh（启停与动态发现刷新——与 UI 面板能力对齐）
      const parts = String(reset ?? '').trim().split(/\s+/)
      const cmd = parts[0]
      const arg = parts[1]
      if ((cmd === 'enable' || cmd === 'disable') && arg) {
        try {
          const r = service.setModelEnabled(arg, cmd === 'enable')
          return { kind: 'success', text: `模型 ${r.modelId} 已${r.enabled ? '启用' : '禁用'}` }
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
        }
      }
      if (cmd === 'refresh') {
        return service.discoverModels().then((m) => ({
          kind: 'success',
          text: `动态发现刷新完成：${m.length} 个模型${m.length > 0 ? `（${m.map((x) => x.id).join(', ')}）` : ''}`
        }), (e) => ({ kind: 'error', text: `刷新失败: ${e instanceof Error ? e.message : String(e)}` }))
      }
      if (cmd === 'enable' || cmd === 'disable') {
        return { kind: 'error', text: `用法: /cortex models ${cmd} <模型 id>` }
      }
      // 设置/清除模型单价（用户覆盖层，三级优先级中位）——模型不存在/动态模型未发现抛错提示 refresh
      if (cmd === 'set-price' && arg) {
        try {
          const price = { inputPer1k: Number(parts[2] ?? NaN), outputPer1k: Number(parts[3] ?? NaN) }
          if (parts[4] !== undefined) price.cachedPer1k = Number(parts[4])
          const r = service.setModelPrice(arg, price)
          const src = r.priceSource === 'user' ? '用户设置' : r.priceSource === 'provider' ? '模型/提供方权威' : '默认'
          return { kind: 'success', text: `模型 ${r.modelId} 单价已设置: 输入 $${r.price.inputPer1k}/输出 $${r.price.outputPer1k}${r.price.cachedPer1k != null ? `/缓存 $${r.price.cachedPer1k}` : ''} per 1K（来源 ${src}）` }
        } catch (error) { return { kind: 'error', text: error instanceof Error ? error.message : String(error) } }
      }
      if (cmd === 'clear-price' && arg) {
        try {
          const r = service.setModelPrice(arg, null, true)
          const src = r.priceSource === 'user' ? '用户设置' : r.priceSource === 'provider' ? '模型/提供方权威' : '默认'
          return { kind: 'success', text: `模型 ${r.modelId} 单价覆盖已清除（当前 $${r.price.inputPer1k}/$${r.price.outputPer1k} per 1K，来源 ${src}）` }
        } catch (error) { return { kind: 'error', text: error instanceof Error ? error.message : String(error) } }
      }
      if (cmd === 'set-price' || cmd === 'clear-price') {
        return { kind: 'error', text: '用法: /cortex models set-price <id> <inputPer1k> <outputPer1k> [cachedPer1k] | clear-price <id>' }
      }
      // 精确匹配 reset——此前 `if (reset)` 对任意 truthy 首词（enable 缺 id/未知词）静默触发
      // resetModelProfiles（清空全部评测回写 = 数据破坏）；未知子命令回退列表并提示
      if (cmd === 'reset') {
        const r = service.resetModelProfiles()
        return {
          kind: 'success',
          text: `✓ 模型评测回写已重置（${r.models.length} 个模型恢复静态基准画像）\n重置前: ${JSON.stringify(r.before.map((m) => `${m.id}[successRate=${m.successRate}]`))}`
        }
      }
      // 兜底执行模型（默认不启用）：on|off 启停；<id> 指定兜底模型；primary 回到"主模型"；show 查看
      if (cmd === 'fallback' || cmd === 'fb') {
        const sub = String(arg ?? 'show')
        try {
          if (sub === 'show' || sub === '') {
            const v = service.executorFallbackView()
            return {
              kind: 'success',
              text: [
                `兜底执行模型: ${v.enabled ? '已启用' : '未启用（默认）'}`,
                `指向: ${v.modelId ?? '主模型'}${v.modelId ? '' : `（解析为主模型 ${v.primaryModelId ?? '未解析'}）`}`,
                `当前解析结果: ${v.enabled ? (v.resolvedModelId ?? `不可用（${v.modelId ?? v.primaryModelId ?? '主模型未解析'} 未注册或被禁用）`) : '（未启用——子模型不可用时直接报错，不静默降级）'}`,
                '用法: /cortex models fallback on|off|<模型 id>|primary|show'
              ].join('\n')
            }
          }
          if (sub === 'on') return { kind: 'success', text: `兜底执行模型已启用 → ${service.setExecutorFallback({ enabled: true }).resolvedModelId ?? '-'}` }
          if (sub === 'off') { service.setExecutorFallback({ enabled: false }); return { kind: 'success', text: '兜底执行模型已关闭（子模型不可用时直接报错）' } }
          if (sub === 'primary') {
            const v = service.setExecutorFallback({ enabled: true, modelId: null })
            return { kind: 'success', text: `兜底模型改为「主模型」→ ${v.resolvedModelId ?? '-'}` }
          }
          const v = service.setExecutorFallback({ enabled: true, modelId: sub })
          return { kind: 'success', text: `兜底模型已设为 ${v.modelId}（已启用）` }
        } catch (error) {
          return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
        }
      }
      return {
        kind: 'success',
        text: `兜底执行模型: ${service.executorFallbackView().enabled ? `已启用 → ${service.executorFallbackView().resolvedModelId ?? '不可用'}` : '未启用（默认；子模型不可用时直接报错）'}\n\n` + service.models.map((m) => [
          `${m.id} [${m.tier}] (${m.status})`,
          `  能力: ${(m.capabilities ?? []).join('/')}`,
          `  单价 $${m.price?.inputPer1k ?? 0}/$${m.price?.outputPer1k ?? 0} per 1K${m.priceSource === 'user' ? ' (user-set)' : m.priceSource === 'provider' ? ' (provider)' : ''}｜P95 ${m.latencyP95Ms ?? '-'}ms｜成功率 ${m.successRate ?? '-'}`,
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
      // 模板家族（灰度视图）——同指纹多版本的 metrics 驱动择优对账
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
      // 汇率服务：宿主 web fetch seam 优先（缺席回退 node:https 链）
      const rateFetcher = rateFetcherFor(ctx)
      const rs = createRateService(service.stateDir, rateFetcher ? { fetcher: rateFetcher } : {})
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

    /**
     * 工作流控制面（阶段三）：/cortex control [list|pause|resume|terminate|isolate|unisolate] <taskId> [nodeId] [reason]
     * 语义：pause 挡新执行（在飞跑完）；terminate 取消在飞 + 摘除排队项；isolate 只隔离单节点调用链。
     */
    control(rest) {
      const [sub, taskId, nodeId, ...reasonParts] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'list') {
          const v = service.controlView(20)
          const q = v.queue
          return {
            kind: 'success',
            text: [
              `全局并发队列: 在飞 ${q.running}/${q.globalLimit}（单任务上限 ${q.perTaskLimit}）｜等待 ${q.waiting}｜利用率 ${q.utilization}｜平均等待 ${q.avgWaitMs}ms｜累计放号 ${q.served}`,
              ...(Object.keys(q.byTask).length > 0 ? [`  按任务: ${Object.entries(q.byTask).map(([k, x]) => `${k}(${x.running}跑/${x.waiting}等${x.paused ? '/暂停' : ''})`).join('　')}`] : []),
              v.active.length === 0 ? '当前无暂停/终止的任务' : '受控任务:',
              ...v.active.map((a) => `  ${a.taskId} → ${a.status}${a.isolated.length > 0 ? `（已隔离 ${a.isolated.join('、')}）` : ''}｜${a.by ?? '-'}${a.reason ? `：${a.reason}` : ''}｜${a.at ?? ''}`),
              '用法: /cortex control pause|resume|terminate|isolate|unisolate <taskId> [nodeId] [reason]'
            ].join('\n')
          }
        }
        if (!taskId) return { kind: 'error', text: `用法: /cortex control ${sub} <taskId> [nodeId] [reason]` }
        // 控制审计维护（阶段三，沿用治理账本 purge 惯例）：清理验证痕迹并补记一行 purge
        if (sub === 'purge') {
          const r = service.purgeControlRows({ taskId: taskId === 'all' ? '*' : taskId, by: 'cli', reason: rest.trim().split(/\s+/).slice(2).join(' ') })
          return { kind: 'success', text: `控制审计已清理 ${r.removed} 行（剩余 ${r.remaining} 行），维护动作本身已留痕` }
        }
        const needNode = sub === 'isolate' || sub === 'unisolate'
        const r = service.controlTask(taskId, {
          action: sub, nodeId: needNode ? nodeId : null, by: 'cli',
          reason: (needNode ? reasonParts : [nodeId, ...reasonParts].filter(Boolean)).join(' ')
        })
        if (!r.ok) return { kind: 'error', text: r.error }
        const tail = needNode ? `（已隔离 ${r.isolated.join('、') || '-'}）` : ''
        const cancelled = r.cancelled ? `，取消排队 ${r.cancelled} 项` : ''
        return { kind: 'success', text: `任务 ${r.taskId} → ${r.status}${tail}${cancelled}` }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 专用审查协议与提示模板（阶段三）：/cortex protocols [list|show <probeId>|gaps <taskId>|template <taskType> [probeId]] */
    protocols(rest) {
      const [sub, arg, arg2] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'list') {
          const v = service.protocolView()
          return {
            kind: 'success',
            text: [
              `审查协议（${v.probes.length} 个探针）｜提示模板 ${v.templates} 个：`,
              ...v.probes.map((p) => `  ${p.name}（${p.probeId}）｜复核方 ${p.reviewer}｜质量下限 ${p.minQuality}｜必查 ${p.requiredEvidence.join('/') || '-'}｜检查项 ${p.checklistCount}`),
              '用法: /cortex protocols show <probeId> | gaps <taskId> | template <taskType> [probeId]'
            ].join('\n')
          }
        }
        if (sub === 'show' && arg) {
          const p = service.protocolFor(arg)
          if (!p) return { kind: 'error', text: `未找到协议: ${arg}` }
          return {
            kind: 'success',
            text: [
              `${p.name}（${p.probeId}）｜复核方 ${p.reviewer === 'probe' ? '本探针' : '主模型'}｜质量下限 ${p.minQuality}`,
              `必查证据: ${p.requiredEvidence.join('、') || '（无）'}`,
              ...p.checklist.map((c) => `  [${c.severity}] ${c.check}${c.evidenceKey ? `（证据键 ${c.evidenceKey}）` : ''}`)
            ].join('\n')
          }
        }
        if (sub === 'gaps' && arg) {
          const g = service.protocolGaps(arg)
          if (g.length === 0) return { kind: 'success', text: `任务 ${arg} 无契约缺口（各节点均已声明所属探针的必查证据键）` }
          return {
            kind: 'success',
            text: [`任务 ${arg} 契约缺口（必查证据未在节点输出契约中声明 —— 建议拆解时补进 output_schema）：`,
              ...g.map((x) => `  ${x.nodeId}（${x.probeId}）缺 ${x.missing.map((m) => m.key).join('、')}`)].join('\n')
          }
        }
        if (sub === 'template' && arg) {
          const tpl = service.templateFor(arg, arg2 ?? null)
          if (!tpl) return { kind: 'error', text: `无匹配模板: ${arg}${arg2 ? ` / ${arg2}` : ''}` }
          return {
            kind: 'success',
            text: [
              `模板 ${tpl.id} v${tpl.version}（匹配方式 ${tpl.matchedBy}）｜适用 ${tpl.taskTypes.join('/')}`,
              `system: ${tpl.system}`,
              `指令: ${tpl.instruction}`,
              `输出要求: ${tpl.outputHint}`,
              ...(tpl.expectations ?? []).map((e) => `  · ${e}`)
            ].join('\n')
          }
        }
        // 运行期覆盖审查协议：/cortex protocols set <probeId> [minQuality=0.9] [reviewer=probe|supervisor] [require=a,b]
        if (sub === 'set' && arg) {
          const patch = {}
          for (const kv of [arg2, ...String(rest ?? '').trim().split(/\s+/).slice(3)].filter(Boolean)) {
            const [k, v] = String(kv).split('=')
            if (k === 'minQuality' || k === 'quality') patch.minQuality = Number(v)
            else if (k === 'reviewer') patch.reviewer = v
            else if (k === 'require' || k === 'requiredEvidence') patch.requiredEvidence = String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean)
            else if (k === 'name') patch.name = v
          }
          if (Object.keys(patch).length === 0) return { kind: 'error', text: '用法: /cortex protocols set <probeId> [minQuality=0.9] [reviewer=probe|supervisor] [require=findings,evidence]' }
          const r = service.upsertProtocol(arg, { ...patch, by: 'cli' })
          if (!r.ok) return { kind: 'error', text: r.error }
          return {
            kind: 'success',
            text: `审查协议已覆盖: ${r.protocol.name}（${arg}）｜质量下限 ${r.protocol.minQuality}｜复核方 ${r.protocol.reviewer}｜必查 ${r.protocol.requiredEvidence.join('/') || '-'}｜检查项 ${r.protocol.checklist.length}（整行权威：未给字段沿用内置）`
          }
        }
        // 沉淀/覆盖提示模板：/cortex protocols tpl <id> <taskTypes> <instruction…> [name=…] [system=…] [hint=…] [probe=…] [sample=true]
        if ((sub === 'tpl' || sub === 'template-add') && arg) {
          const parts = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
          const taskTypes = String(parts[2] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
          if (taskTypes.length === 0) return { kind: 'error', text: '用法: /cortex protocols tpl <id> <taskType[,taskType]> <instruction…> [name=…] [system=…] [hint=…] [probe=…] [sample=true]' }
          const flags = {}
          const words = []
          for (const w of parts.slice(3)) {
            const m = /^(name|system|hint|probe|sample)=(.*)$/.exec(w)
            if (m) flags[m[1]] = m[2]
            else words.push(w)
          }
          const instruction = words.join(' ')
          if (!instruction) return { kind: 'error', text: '用法: /cortex protocols tpl <id> <taskType[,taskType]> <instruction…>（指令必填）' }
          const r = service.upsertProtocolTemplate({
            id: arg, taskTypes, instruction,
            name: flags.name, system: flags.system, outputHint: flags.hint,
            probeId: flags.probe ?? null, sample: flags.sample === 'true', by: 'cli'
          })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `提示模板已沉淀: ${r.record.id} v${r.record.version}（适用 ${r.record.taskTypes.join('/')}${r.record.probeId ? `｜探针 ${r.record.probeId}` : ''}${r.record.samples ? `｜样本 ${r.record.samples}` : ''}）` }
        }
        return { kind: 'error', text: '用法: /cortex protocols [list|show <probeId>|gaps <taskId>|template <taskType> [probeId]|set <probeId> [k=v…]|tpl <id> <taskTypes> <instruction…>]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 自优化闭环（阶段三）：/cortex tune [suggest|apply|history [n]] */
    async tune(rest) {
      const [sub, arg] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'suggest' || sub === 'apply') {
          const r = await service.selfTune({ mode: sub === 'apply' ? 'apply' : 'suggest', minConfidence: arg ? Number(arg) : undefined })
          const rep = r.report
          return {
            kind: 'success',
            text: [
              `自优化（${r.mode === 'apply' ? '已应用' : '仅建议'}）｜提案 ${rep.count} 条（置信阈值 ${rep.threshold}）`,
              ...rep.top.map((p) => `  ${p.param}: ${p.from} → ${p.to}（置信 ${p.confidence}）${p.why}`),
              ...(r.applied.length > 0 ? [`已应用 ${r.applied.length} 条: ${r.applied.map((a) => `${a.param}=${a.to}`).join('、')}`] : []),
              ...(r.mode === 'apply' && r.skipped.length > 0 ? [`未应用 ${r.skipped.length} 条: ${r.skipped.slice(0, 5).map((s) => `${s.param}(${s.reason})`).join('、')}`] : []),
              rep.note
            ].join('\n')
          }
        }
        if (sub === 'history') {
          const n = Math.max(1, Math.min(Number(arg) || 20, 200))
          const rows = service.tuneHistory(n)
          if (rows.length === 0) return { kind: 'success', text: '自优化台账为空（每次 suggest/apply 都会留痕）' }
          return {
            kind: 'success',
            text: [`自优化台账（${rows.length} 条）:`,
              ...rows.map((r) => `  ${r.at} ${r.applied ? '已应用' : '未应用'} ${r.param}: ${r.from} → ${r.to}（置信 ${r.confidence}${r.reason ? `｜${r.reason}` : ''}）`)].join('\n')
          }
        }
        return { kind: 'error', text: '用法: /cortex tune [suggest|apply [minConfidence]|history [n]]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 模型偏好 = **能力偏好的一种场景**：/cortex model-pref [show|set <id> [偏好内容]|clear]
     * 偏好内容 = 该能力偏好适用哪些任务；能力匹配（或节点无能力要求）+ 内容覆盖（≥ PREFERENCE_REASON_COVERAGE）
     * + 质量目标<0.9 → 优先匹配该模型；能力不匹配 → 不强行指派，改按同能力偏好加权优先匹配。
     */
    /** L0 能力库：/cortex l0 [list|show <id>|remove <id>|generate <goal…>|run <id>] */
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
          const raw = parts.slice(2).join(' ').trim()
          let input
          if (raw) {
            try { input = JSON.parse(raw) } catch { return { kind: 'error', text: 'L0 试运行 input 须为合法 JSON' } }
          }
          // 分支：有显式 JSON 用显式，否则 service 回落 sampleInput；旧实现恒 input:null 绕过样例。
          const r = await service.l0Api('run', { id, ...(raw ? { input } : {}) })
          return { kind: 'success', text: 'L0 试运行 ' + id + ': ' + JSON.stringify(r.output) }
        }
        return { kind: 'error', text: '用法: /cortex l0 [list|show <id>|remove <id>|generate <goal…>|run <id> [JSON input]|add（通过 cortex_l0 工具）]' }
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
            ? `模型偏好已设置: ${r.modelId}（偏好内容: ${r.reason}）——**能力偏好的一种场景**：节点所需能力与该模型匹配（或无能力要求）+ 内容覆盖（≥${PREFERENCE_REASON_COVERAGE}）+ 质量目标<0.9 时优先采用；能力不匹配则改按同能力偏好加权优先匹配，绝不强行指派。clear 清除`
            : `模型偏好已设置: ${r.modelId}（未填写偏好内容——仅能力匹配且质量<0.9 时优先采用；建议 ${'`'}set ${id} 偏好内容${'`'}；clear 清除）` }
        }
        if (cmd === 'clear') {
          service.setModelPreference(null)
          return { kind: 'success', text: '模型偏好已清除（回退动态路由；兜底模型另由 /cortex models fallback 控制）' }
        }
        if (cmd === 'parse') {
          // 偏好文案重新解析（一次低成本模型 → 能力标签，结果缓存）
          return service.reparsePreference().then((r) => (r.ok
            ? { kind: 'success', text: `偏好文案已解析: ${r.caps.join('/') || '（无匹配能力）'}（模型 ${r.model ?? '-'}${r.cached ? ' · 缓存' : ''}；文案：${r.view?.text ?? ''}）` }
            : { kind: 'error', text: r.error ?? '解析失败（回退词元近似）' }))
        }
        const cur = service.preferredModelId()
        const curReason = service.preferenceReason()
        const pv = service.preferenceView()
        return { kind: 'success', text: cur
          ? [
              `当前模型偏好: ${cur}${curReason ? `（偏好文案: ${curReason}）` : '（未填文案——仅能力匹配即采用）'}——能力偏好场景，不改变能力匹配前提`,
              `文案解析能力: ${(pv?.parsedCaps ?? []).join('/') || '（尚未解析——首次选型时由低成本模型解析并缓存）'}${pv?.parseStale ? '（文案已改，待重新解析）' : ''}`,
              '用法: /cortex model-pref set <id> [文案] | parse（重新解析文案）| clear'
            ].join('\n')
          : '当前未设置模型偏好（回退动态路由；兜底模型另由 /cortex models fallback 控制）' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 路由权重学习（链③）：suggest/show/apply/rollback。 */
    routing(rest) {
      try {
        const mm = /^(\S*)\s*(.*)$/s.exec(rest)
        const act = mm[1] ?? 'suggest'
        const fmt = (w) => WEIGHT_KEYS.map((k) => `${k} ${w[k]}`).join(' · ')
        if (act === 'suggest') {
          const s = service.suggestRoutingWeights()
          if (!s.ok) return { kind: 'error', text: s.reason }
          if (!s.weights) return { kind: 'error', text: '建议生成失败（样本异常）——服务端日志' }
          return {
            kind: 'success',
            text: [
              `路由权重建议（${s.stats.samples} 样本 · mode=${s.stats.mode} · 平均产出 ${s.stats.meanOutcome}）:`,
              `  基线: ${fmt(s.stats.base)}`,
              `  建议: ${fmt(s.weights)}`,
              '（模型自动学习仅产出建议——/cortex routing apply 应用当前建议，rollback 回滚）'
            ].join('\n')
          }
        }
        if (act === 'show') {
          const app = service.loadRoutingWeights()
          return app && app.weights
            ? { kind: 'success', text: `当前生效: mode=${app.mode}｜${fmt(app.weights)}｜@ ${app.appliedAt}（prev=${app.prev ? '有' : '无'}）` }
            : { kind: 'success', text: '当前未应用拟合权重（路由用基线 ROUTING_MODES）' }
        }
        if (act === 'apply') {
          // 分支：建议与落盘必须使用同一个 mode——旧实现用请求 mode 算建议、却写到 config.routingMode，
          // 结果 qualityFirst 建议被存成 balanced，且真正 qualityFirst 路由永远取不到权重。
          const mode = String(mm[2]?.trim() || service.config.routingMode)
          if (!Object.prototype.hasOwnProperty.call(ROUTING_MODES, mode)) {
            return { kind: 'error', text: `非法路由模式: ${mode}（允许 ${Object.keys(ROUTING_MODES).join('|')}）` }
          }
          const s = service.suggestRoutingWeights(mode)
          if (!s.ok || !s.weights) return { kind: 'error', text: s.reason ?? '建议生成失败' }
          const out = service.setRoutingWeights(mode, s.weights, 'cli')
          return { kind: 'success', text: `权重已应用: mode=${out.mode}｜${fmt(out.weights)}（下次路由立即生效；rollback 可回滚）` }
        }
        if (act === 'rollback') {
          const out = service.rollbackRoutingWeights()
          return { kind: 'success', text: `已回滚到: mode=${out.mode}｜${fmt(out.weights)}` }
        }
        return { kind: 'error', text: '用法: /cortex routing [suggest|show|apply|rollback]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 预算再平衡（需求 4.11）：共享池余额 + 最近台账。 */
    budget(rest) {
      try {
        const shared = service.sharedPoolBalance()
        const transfers = service.store.load('budget_transfers').slice(-20).reverse()
        const cfg = service.config
        const zero = transfers.length === 0
        const text = [
          `共享池余额: $${shared.toFixed(4)}（动态回收与再分配 ${cfg.budgetRebalance !== false ? '开启' : '关闭'}；终态回收保留 ${cfg.budgetRebalanceKeep ?? 0.5}，启动注资 ${cfg.budgetGrantRatio ?? 0.2}）`,
          '近 20 条台账:'
        ]
        if (!zero) transfers.forEach((t, i) => text.push(`  ${i + 1}. [${t.kind}] ${t.from}→${t.to} $${Number(t.amount ?? 0).toFixed(4)}${t.reason ? `（${t.reason}）` : ''} @ ${t.createdAt ?? ''}`))
        else text.push('  （空——任务结算后自动回收）')
        return { kind: 'success', text: text.join('\n') }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 评价器校准链（链④）：历史矛盾样本列表。 */
    calibration(rest) {
      try {
        const rows = service.store.load('evaluator_calibration')
        const limit = Math.max(1, Math.min(Number((rest || '').trim()) || 20, 100))
        if (rows.length === 0) return { kind: 'success', text: '校准样本为空（评审与自检/终态的冲突样本会自动积累"前车之鉴"）' }
        const latest = rows.slice(-limit).reverse()
        return {
          kind: 'success',
          text: [
            `校准样本（${rows.length} 条，显示最近 ${limit}）:`,
            ...latest.map((r) => ` - [${r.kind}] ${r.taskType ?? '?'}/${r.modelId ?? '-'}｜${r.reality ?? ''}｜${r.createdAt ?? ''}`)
          ].join('\n')
        }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /**
     * 组织模式与部门探针（需求 4.15）：/cortex org [mode [standard|department|auto] [task_id] | probe … | authority | ledger]
     * 组织模式是**任务属性**（主模型按任务在 cortex_start 选择；控制台无开关）：
     * 此处 mode 带 task_id = 改该任务；不带 = 改全局默认（只影响之后未声明模式的新任务）。
     */
    org(rest) {
      const [sub, ...tail] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'show' || sub === 'list') {
          const m = service.probeApi('metrics', {})
          const chain = m.chain
          return {
            kind: 'success',
            text: [
              `全局默认组织模式: ${m.mode}${m.mode === 'department' ? '（部门探针：归属/授权档/治理否决生效）' : '（标准：既有行为不变）'}｜探针 ${m.activeProbeCount}/${m.probeCount} 启用`,
              `节点归属: ${m.totals.assigned}（未归属 ${m.totals.unassigned}）｜冻结中 ${m.totals.blocked}`,
              `治理: 放行 ${m.totals.passes}｜复核 ${m.totals.reviews}｜否决 ${m.totals.vetoes}｜人工需确认 ${m.totals.humanRequired}｜解除 ${m.totals.lifts}｜授权变更 ${m.totals.authorityChanges}`,
              `账本: ${chain.total} 行｜链校验 ${chain.ok ? '通过' : `异常（第 ${chain.brokenAt} 行 ${chain.reason}）`}`,
              '模式由主模型按任务选择（cortex_start organization_mode / cortex_probe action:"mode"）——此处只改默认值',
              '用法: /cortex org mode <standard|department|auto> [task_id] | probe [list|show <id>|enable|disable] | authority | ledger [n]'
            ].join('\n')
          }
        }
        if (sub === 'mode') {
          const target = String(tail[0] ?? '').trim()
          const taskId = String(tail[1] ?? '').trim()
          if (!target) {
            return {
              kind: 'success',
              text: `全局默认组织模式: ${service.organizationMode()}（未声明模式的新任务沿用此默认）\n任务级模式请看 /cortex task <id>（字段"组织模式/来源"）\n用法: /cortex org mode <standard|department|auto> [task_id]`
            }
          }
          if (!['standard', 'department', 'auto'].includes(target)) return { kind: 'error', text: `非法模式: ${target}（允许 standard|department|auto）` }
          if (target === 'auto' && !taskId) return { kind: 'error', text: 'mode auto 需要 task_id（按该任务画像推断）' }
          const r = service.probeApi('mode', { mode: target, task_id: taskId || null, by: 'cli', reason: 'CLI 设定' })
          if (!r.ok) {
            // 分支：mode→department 受 criticalApproval 门控；挂起待批不是失败，要保留 requestId 供人工批准。
            if (r.needsApproval) return { kind: 'success', text: `组织模式变更待人工批准（request ${r.requestId}）：${r.error}` }
            return { kind: 'error', text: r.error }
          }
          if (r.scope === 'default') return { kind: 'success', text: `全局默认组织模式已设为 ${r.mode}（只影响之后未声明模式的新任务；既有任务自持模式）` }
          return {
            kind: 'success',
            text: `任务 ${r.taskId} 组织模式 → ${r.mode}${r.mode === 'department' ? '（归属/授权档/治理否决/优先级决策化生效）' : '（标准：既有行为不变）'}${r.autoReason ? `｜auto 判定：${r.autoReason}` : ''}${(r.assignments ?? []).length > 0 ? `｜已补齐归属 ${r.assignments.length} 个节点` : ''}`
          }
        }
        if (sub === 'probe') {
          return this.probe(tail.join(' '))
        }
        if (sub === 'authority') {
          const r = service.probeApi('authority', {})
          if (!r.ok) return { kind: 'error', text: r.error }
          const lines = ['授权档（探针 × 模型；P0 观察 / P1 建议 / P2 执行 / P3 决策 / P4 否决）:']
          for (const a of r.authority ?? []) lines.push(`  ${a.probeName}（${a.probeId}）× ${a.modelId ?? '（默认）'} → ${a.level}｜一致率 ${a.arf ?? '-'}｜连续达标 ${a.streak}｜样本 ${a.samples}｜上限 ${a.ceiling}`)
          return { kind: 'success', text: lines.join('\n') }
        }
        if (sub === 'ledger') {
          const limit = Math.max(1, Math.min(Number(tail[0]) || 20, 200))
          const r = service.probeApi('ledger', { limit })
          if (!r.ok) return { kind: 'error', text: r.error }
          if ((r.ledger ?? []).length === 0) return { kind: 'success', text: '治理账本为空（尚无裁决/授权变更/否决）' }
          return {
            kind: 'success',
            text: [
              `治理账本（${r.count} 条，链校验 ${r.chain.ok ? '通过' : `异常@${r.chain.brokenAt}`}）:`,
              ...r.ledger.map((g) => ` - [${g.kind ?? 'verdict'}] ${g.verdict ?? ''} ${g.nodeId ?? ''} ${g.probeId ?? ''}${g.detail ? ` ${String(g.detail).slice(0, 60)}` : ''} @ ${g.at}`)
            ].join('\n')
          }
        }
        return { kind: 'error', text: `用法: /cortex org [mode <standard|department|auto> [task_id]|probe …|authority|ledger [n]]` }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 探针管理：/cortex probe [list|show <id>|add <name>|enable <id>|disable <id>|assign <task> <node> <probe>] */
    probe(rest) {
      const [sub, ...tail] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'list') {
          const r = service.probeApi('list', {})
          if (!r.ok) return { kind: 'error', text: r.error }
          const lines = [`探针（部门/方面）: ${r.activeProbeCount}/${r.probeCount} 启用｜模式 ${r.mode}`]
          for (const p of r.probes ?? []) {
            lines.push(`  ${p.name}（${p.probeId}）${p.status === 'active' ? '' : '[停用]'}｜${p.aspect}`)
            lines.push(`     管辖 类型=${p.scope.taskTypes.join('/') || '-'} 领域=${p.scope.domains.join('/') || '-'} 能力=${p.scope.capabilities.join('/') || '-'}`)
            lines.push(`     节点 ${p.nodes}｜完成 ${p.completed}｜失败 ${p.failed}｜冻结 ${p.blocked}｜否决 ${p.vetoes}｜成本 $${p.cost}｜质量 ${p.quality ?? '-'}｜上限 ${p.maxAuthority}${p.canVeto ? '·可否决' : ''}${p.forceGate2 ? '·强制复核' : ''}`)
          }
          return { kind: 'success', text: lines.join('\n') }
        }
        if (sub === 'show') {
          const id = tail[0]
          if (!id) return { kind: 'error', text: '用法: /cortex probe show <probe_id>' }
          const r = service.probeApi('show', { probe_id: id })
          if (!r.ok) return { kind: 'error', text: r.error }
          const p = r.probe
          const roles = (r.roles ?? []).filter((x) => x.role)
          return {
            kind: 'success',
            text: [
              `${p.name}（${p.id}）${p.builtin ? '·内置' : '·自定义'}｜${p.aspect}`,
              `管辖: 任务类型 ${p.scope.taskTypes.join('/') || '-'}｜领域 ${p.scope.domains.join('/') || '-'}｜能力 ${p.scope.capabilities.join('/') || '-'}｜关键词 ${p.scope.keywords.join('/') || '-'}`,
              `策略: 质量下限 ${p.policy.qualityFloor}｜工具上限 ${p.policy.toolAllowCeiling.join('/')}｜授权上限 ${p.policy.maxAuthority}｜默认档 ${p.policy.defaultAuthority}${p.policy.forceGate2 ? '｜强制复核' : ''}${p.policy.canVeto ? '｜可否决' : ''}${(p.policy.requireKeys ?? []).length ? `｜必查 ${p.policy.requireKeys.join('/')}` : ''}`,
              `指标: 节点 ${r.health?.nodes ?? 0}｜完成 ${r.health?.completed ?? 0}｜失败 ${r.health?.failed ?? 0}｜冻结 ${r.health?.blocked ?? 0}｜成本 $${r.health?.cost ?? 0}｜质量 ${r.health?.quality ?? '-'}`,
              roles.length > 0 ? `责任活动: ${roles.map((x) => `${x.name}=${x.role}`).join('｜')}` : '责任活动: -'
            ].join('\n')
          }
        }
        if (sub === 'enable' || sub === 'disable') {
          const id = tail[0]
          if (!id) return { kind: 'error', text: `用法: /cortex probe ${sub} <probe_id>` }
          const r = service.probeApi(sub, { probe_id: id, by: 'cli' })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `探针 ${r.probeId} 已${r.status === 'active' ? '启用' : '停用'}` }
        }
        if (sub === 'assign') {
          const [taskId, nodeId, probeId] = tail
          if (!taskId || !nodeId) return { kind: 'error', text: '用法: /cortex probe assign <task_id> <node_id> [probe_id]' }
          const r = service.probeApi('assign', { task_id: taskId, node_id: nodeId, probe_id: probeId, by: 'cli' })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `归属已更新: ${(r.assignments ?? []).map((a) => `${a.nodeId}→${a.probeName}(${a.authority})`).join('、')}` }
        }
        if (sub === 'authority-reset') {
          // 治理维护：清除探针 × 模型的一致率/档位（验证/演练后清场，或事故后重新挣得自主权）
          const probeId = tail[0] ?? null
          const r = service.probeApi('authority-reset', { probe_id: probeId, by: 'cli', reason: tail.slice(1).join(' ') })
          return { kind: 'success', text: `授权档已重置：清理 ${r.count} 条（剩余 ${r.remaining} 条）${probeId ? `（探针 ${probeId}）` : '（全部）'}` }
        }
        if (sub === 'subscriptions') {
          // 订阅矩阵（阶段二事件总线）：每个探针关心哪类事件、会派生什么动作
          const r = service.probeApi('subscriptions', {})
          const lines = [`探针订阅矩阵（事件 → 派生动作）｜模式 ${r.mode}`]
          for (const s of r.subscriptions) lines.push(`  ${s.probeName}（${s.probeId}）${s.status === 'active' ? '' : '[停用]'}：${s.actions.map((a) => `${a.eventKind}→${a.action}`).join('｜') || '（未订阅）'}`)
          return { kind: 'success', text: lines.join('\n') }
        }
        return { kind: 'error', text: '用法: /cortex probe [list|show <id>|add（见 cortex_probe 工具）|enable|disable <id>|assign <task> <node> [probe]|authority-reset [probe_id]|subscriptions]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /**
     * 治理门（否决/解除/账本校验）：/cortex gate [list|veto …|lift …|verify|dispatch <task>|roi <task>|intents|ack|resolve|interactions|interaction-ack|interaction-resolve|approve]
     * 说明：approve 需要真正执行挂起的关键操作（结论入库可能走异步治理复核），因此本 handler 声明为 async。
     */
    async gate(rest) {
      const [sub, ...tail] = String(rest ?? '').trim().split(/\s+/).filter(Boolean)
      try {
        if (!sub || sub === 'list') {
          const r = service.probeApi('ledger', { limit: 20 })
          if (!r.ok) return { kind: 'error', text: r.error }
          const blocked = (service.store.query('nodes', () => true) ?? []).filter((n) => n.status === 'blocked_by_veto')
          return {
            kind: 'success',
            text: [
              `治理账本 ${r.count} 条（链校验 ${r.chain.ok ? '通过' : `异常@${r.chain.brokenAt}`}）｜当前冻结节点 ${blocked.length}`,
              ...blocked.slice(0, 20).map((n) => `  · 冻结 ${n.taskId}/${n.id}（${n.probe ?? '-'}）← 上游 ${n.blockedBy ?? '-'}`),
              ...(r.ledger ?? []).slice(0, 10).map((g) => `  - [${g.kind ?? 'verdict'}] ${g.verdict ?? ''} ${g.taskId ?? ''}/${g.nodeId ?? ''}${g.detail ? ` ${String(g.detail).slice(0, 50)}` : ''}`)
            ].join('\n')
          }
        }
        if (sub === 'veto') {
          const [taskId, nodeId, ...reasonParts] = tail
          if (!taskId || !nodeId) return { kind: 'error', text: '用法: /cortex gate veto <task_id> <node_id> [reason]' }
          const r = service.probeApi('veto', { task_id: taskId, node_id: nodeId, reason: reasonParts.join(' '), by: 'human' })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `已否决 ${nodeId}：冻结 ${r.frozen.length} 个节点（${r.frozen.join('、')}）——须 lift 解除` }
        }
        if (sub === 'lift') {
          const [taskId, nodeId, ...reasonParts] = tail
          if (!taskId || !nodeId) return { kind: 'error', text: '用法: /cortex gate lift <task_id> <node_id> [reason]' }
          const r = service.liftVeto(taskId, nodeId, { by: 'human', reason: reasonParts.join(' ') })
          if (!r.ok) return { kind: 'error', text: `解除失败: ${r.reason}（该节点未被否决）` }
          return { kind: 'success', text: `否决已解除: ${nodeId} 交恢复链重做；解冻下游 ${r.unfrozen.length} 个（${r.unfrozen.join('、') || '-'}）` }
        }
        if (sub === 'verify') {
          const chain = service.ledgerVerify()
          return { kind: chain.ok ? 'success' : 'error', text: chain.ok ? `账本链校验通过（${chain.total} 行）` : `账本链异常：第 ${chain.brokenAt} 行 ${chain.reason}` }
        }
        if (sub === 'purge') {
          // 账本维护：按类别清除并重建哈希链（维护动作本身补记一行 purge，保持可审计）
          const kinds = (tail[0] ?? 'mode').split(',').map((s) => s.trim()).filter(Boolean)
          const reason = tail.slice(1).join(' ')
          const r = service.purgeLedger({ kinds, by: 'cli', reason })
          return {
            kind: 'success',
            text: `账本维护：清理 ${r.removed} 条（类别 ${kinds.join('/')}），保留 ${r.kept} 条｜重建后链校验 ${r.chain.ok ? '通过' : `异常@${r.chain.brokenAt}`}｜已补记一行 purge`
          }
        }
        if (sub === 'dispatch') {
          const taskId = tail[0]
          if (!taskId) return { kind: 'error', text: '用法: /cortex gate dispatch <task_id>' }
          const r = service.dispatchPlan(taskId)
          return {
            kind: 'success',
            text: [
              `派遣顺序（${r.order.length} 个就绪节点）:`,
              ...r.order.slice(0, 30).map((o) => `  ${o.nodeId}｜${o.probeId ?? '未归属'}｜象限 ${o.quadrant}｜优先级分 ${o.score}｜ROI ${o.roi ?? '-'}`),
              ...(r.ranking ?? []).map((x) => `  部门 ${x.probeId ?? '未归属'}: 待办 ${x.count}（必做 ${x.must}）｜ROI ${x.roi ?? '-'}`),
              r.excluded.length > 0 ? `范围门排除 ${r.excluded.length} 个: ${r.excluded.map((e) => e.nodeId).join('、')}` : ''
            ].filter(Boolean).join('\n')
          }
        }
        if (sub === 'intents') {
          // 事件意图待办（阶段二）：事件 × 订阅探针确定性派生"谁该做什么"
          const r = service.intentsApi('list', { probe_id: tail[0] ?? null, limit: Number(tail[1]) || 30 })
          if (!r.ok) return { kind: 'error', text: r.error }
          const lines = [`事件意图待办（待办 ${r.open}｜已认领 ${r.acked}｜已完成 ${r.resolved}）`]
          lines.push(`优先级 P1×${r.byPriority.P1} P2×${r.byPriority.P2} P3×${r.byPriority.P3}｜部门分布 ${Object.entries(r.byProbe).map(([k, v]) => `${k}×${v}`).join(' ') || '-'}`)
          if (r.views.length === 0) lines.push('  （无待办——事件触发或治理裁决后自动派生意图）')
          for (const v of r.views) lines.push(`  [${v.priority}] ${v.line}  ← ${v.id}`)
          return { kind: 'success', text: lines.join('\n') }
        }
        if (sub === 'ack' || sub === 'resolve') {
          const id = tail[0]
          if (!id) return { kind: 'error', text: `用法: /cortex gate ${sub} <intent_id> [note]` }
          const r = service.intentsApi(sub, { id, by: 'cli', note: tail.slice(1).join(' ') })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `待办 ${id} → ${r.intent.status}（${r.intent.handledBy}）` }
        }
        if (sub === 'interactions') {
          // 人工介入（跨模式）：需人回答的问题——问题/选项/建议动作一条条列出（可直接照抄问用户）
          const r = service.interactionsApi('list', { task_id: tail[0] ?? null, limit: Number(tail[1]) || 30 })
          if (!r.ok) return { kind: 'error', text: r.error }
          const lines = [`需人工回答（待答 ${r.open}｜已问过 ${r.acked}｜已处理 ${r.resolved}${r.undelivered ? `｜未送达 ${r.undelivered}` : ''}）`]
          lines.push(`优先级 P1×${r.byPriority.P1} P2×${r.byPriority.P2}${Object.keys(r.byKind ?? {}).length ? `｜类别 ${Object.entries(r.byKind).map(([k, v]) => `${k}×${v}`).join(' ')}` : ''}`)
          if (r.interactions.length === 0) lines.push('  （无待答问题）')
          for (const v of r.interactions) {
            lines.push(`  [${v.priority}] ${v.kindLabel}${v.taskId ? `（${v.taskId}${v.nodeId ? '/' + v.nodeId : ''}）` : ''}：${v.question}`)
            if (v.options?.length) lines.push(`      选项：${v.options.map((o) => o.label).join(' / ')}`)
            lines.push(`      编号 ${v.id}${v.requestId ? `｜待批请求 ${v.requestId}` : ''}${v.suggestedAction ? `｜建议 ${v.suggestedAction}` : ''}`)
          }
          return { kind: 'success', text: lines.join('\n') }
        }
        if (sub === 'interaction-ack' || sub === 'interaction-resolve') {
          const id = tail[0]
          if (!id) return { kind: 'error', text: `用法: /cortex gate ${sub} <interaction_id> [答复/说明]` }
          const answer = sub === 'interaction-resolve' ? (tail[1] ?? null) : null
          const r = service.interactionsApi(sub === 'interaction-ack' ? 'ack' : 'resolve', { id, by: 'cli', answer, note: tail.slice(1).join(' ') })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `介入 ${id} → ${r.interaction.status}（${r.interaction.handledBy}${r.interaction.answer ? `，答复 ${r.interaction.answer}` : ''}）` }
        }
        if (sub === 'approve') {
          // 关键操作审批（阶段二）：批准挂起的否决解除 / P4 授权
          const requestId = tail[0]
          if (!requestId) return { kind: 'error', text: '用法: /cortex gate approve <request_id> [note]' }
          const r = await service.approveCritical(requestId, { by: 'cli', note: tail.slice(1).join(' ') })
          if (!r.ok) return { kind: 'error', text: r.error }
          return { kind: 'success', text: `已批准并执行关键操作 ${r.op}（request ${requestId}）` }
        }
        if (sub === 'roi') {
          const taskId = tail[0]
          if (!taskId) return { kind: 'error', text: '用法: /cortex gate roi <task_id>' }
          const r = service.roiView(taskId)
          if (!r.ok) return { kind: 'error', text: r.error }
          return {
            kind: 'success',
            text: [
              `回报率排名（价值 × 成功率 ÷ 成本，共 ${r.order.length} 项）:`,
              ...r.order.slice(0, 30).map((o) => `  ${o.nodeId}｜${o.probeId ?? '未归属'}｜ROI ${o.roi}（价值 ${o.value} × 成功率 ${o.successRate} ÷ $${o.cost}）`),
              ...(r.ranking ?? []).map((x) => `  部门 ${x.probeId ?? '未归属'} 均值 ROI ${x.roi}`)
            ].join('\n')
          }
        }
        return { kind: 'error', text: '用法: /cortex gate [list|veto <task> <node> <reason>|lift <task> <node> <reason>|verify|purge [kinds] [reason]|dispatch <task>|roi <task>|intents [probe]|ack <id>|resolve <id> [note]|interactions [task] [n]|interaction-ack <id>|interaction-resolve <id> [答复]|approve <request_id> [note]]' }
      } catch (error) {
        return { kind: 'error', text: error instanceof Error ? error.message : String(error) }
      }
    },

    /** 重置 Cortex 状态：删除状态数据文件 + 清内存存储 + 重装静态注册表 + 立即从 DSH 动态发现（无需重启宿主）。 */
    async reset() {
      try {
        const r = await service.resetState()
        const lines = []
        if (r.removed.length > 0) lines.push(`已删除状态文件（${r.removed.length} 个）: ${r.removed.join(', ')}`)
        else lines.push('状态目录无状态文件（仅内存复位）')
        lines.push(`存储与模型目录已即时复位：静态注册表 ${r.models} 个模型${r.discovered > 0 ? ` + 动态发现 ${r.discovered} 个（对齐宿主 llm 目录）` : ''}`);
        return { kind: 'success', text: lines.join('\n') }
      } catch (error) {
        return { kind: 'error', text: `重置失败: ${error instanceof Error ? error.message : String(error)}` }
      }
    },

    async ui(sub, rest, uiServer) {
      if (!uiServer) {
        if (sub === 'status') return { kind: 'success', text: 'UI 服务未装载（配置 uiEnabled: true 可启用）' }
        return { kind: 'error', text: 'UI 服务未装载' }
      }
      switch (sub) {
        case 'start': {
          const port = uiServer.start(Number(rest) || undefined)
          // 分支：listen 失败是异步 'error' 事件——start() 同步返回 port 不代表成功；
          // 最多等 600ms 看 status/lastError，端口被占用时输出真实错误，而不是假报“已启动”。
          const deadline = Date.now() + 600
          while (Date.now() < deadline) {
            const info = uiServer.status()
            if (info) return { kind: 'success', text: `Cortex 控制台已启动: http://127.0.0.1:${info.port}` }
            const err = uiServer.lastError?.()
            if (err) return { kind: 'error', text: `Cortex 控制台启动失败: ${err instanceof Error ? err.message : String(err)}` }
            await new Promise((resolve) => setTimeout(resolve, 25))
          }
          const info = uiServer.status()
          if (info) return { kind: 'success', text: `Cortex 控制台已启动: http://127.0.0.1:${info.port}` }
          const err = uiServer.lastError?.()
          if (err) return { kind: 'error', text: `Cortex 控制台启动失败: ${err instanceof Error ? err.message : String(err)}` }
          return { kind: 'error', text: `Cortex 控制台启动未确认（端口 ${port}）——请稍后用 /cortex ui status 查看` }
        }
        case 'stop': {
          uiServer.stop()
          return { kind: 'success', text: 'Cortex 控制台已停止' }
        }
        case 'status': {
          const info = uiServer.status()
          if (info) return { kind: 'success', text: `运行中: http://127.0.0.1:${info.port}（${info.startTime}）` }
          const err = uiServer.lastError?.()
          return err
            ? { kind: 'error', text: `控制台启动失败: ${err instanceof Error ? err.message : String(err)}` }
            : { kind: 'success', text: '已停止' }
        }
        default:
          return { kind: 'error', text: '用法: /cortex ui start [port] | stop | status' }
      }
    }
  }
}

/** 组装 /cortex 命令注册（与 tssdp 相同风格）。
 * 新增 watchdog 参数（看门狗——定时注入与目标循环，watchdog-cli.js 分文件）。 */
export function registerCortexCommand(ctx, service, uiServer, watchdog) {
  const handlers = createCommandHandlers(service, ctx)
  const watchdogHandlers = watchdog ? createWatchdogHandlers(watchdog, ctx, uiServer) : null
  ctx.commands.register({
    name: 'cortex',
    description: 'Cortex 低成本多模型编排引擎：状态/任务/轨迹/KPI/模型/策略/控制台',
    input: { hint: 'status|task <id>|trace <id>|kpi [id]|models|policies|probe|gate|org|ui start|stop|status …' },
    handler: async (invocation) => {
      const raw = (invocation.rawInput ?? '').trim()
      const m = /^(\S*)\s*(.*)$/s.exec(raw)
      const [sub, rest] = [m[1], m[2].trim()]
      switch (sub) {
        case 'status':
          // 看门狗概要行并入 status（规则数/状态分布/最近触发——主诊断命令的新状态面）
          return watchdog ? { kind: 'success', text: handlers.status().text + watchdogStatusLine(watchdog) }
            : handlers.status()
        case 'task':
          return handlers.task(rest)
        case 'trace':
          return handlers.trace(rest)
        case 'kpi':
          return handlers.kpi(rest || undefined)
        case 'models':
          // 子命令原文传给 handler（enable/disable/refresh/reset 识别；布尔只对 reset 保持向后兼容）
          return handlers.models(rest || '')
        case 'runtime':
          return handlers.runtime()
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
        case 'watchdog':
          // 看门狗子命令组（定时注入 + 目标循环）——先于 default；未启用时提示
          return watchdogHandlers ? watchdogHandlers.watchdog(rest) : { kind: 'error', text: '看门狗未启用（index.js 未注入 watchdog 服务）' }
        case 'routing':
          // 路由权重学习（链③）：suggest/show/apply/rollback——建议模式不自动突变
          return handlers.routing(rest)
        case 'budget':
          // 预算再平衡（需求 4.11）：共享池余额 + 最近台账
          return handlers.budget(rest)
        case 'calibration':
          // 评价器校准链（链④）：历史矛盾样本列表
          return handlers.calibration(rest)
        case 'org':
          // 组织模式与部门探针（需求 4.15）：标准（默认，行为不变）/ 部门（归属+授权档+治理生效）
          return handlers.org(rest)
        case 'probe':
          // 部门探针注册表：list/show/enable/disable/assign
          return handlers.probe(rest)
        case 'control':
          // 工作流控制面（阶段三）：pause/resume/terminate/isolate/unisolate + 队列快照
          return handlers.control(rest)
        case 'protocols':
          // 审查协议与提示模板（阶段三）
          return handlers.protocols(rest)
        case 'tune':
          // 自优化闭环（阶段三）：suggest/apply/history
          return handlers.tune(rest)
        case 'gate':
          // 治理门：否决/解除/账本校验/派遣顺序
          return handlers.gate(rest)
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
              '/cortex runtime          运行时能力面（执行器预设/随包 skills/MCP 工具可见性）',
              '/cortex models            模型注册表（enable/disable <id>启停 · refresh 动态发现刷新 · reset 回写重置 · set-price <id> <in> <out> [cached]设价 · clear-price <id>清除 · fallback on|off|<id>|primary 兜底模型）',
              '/cortex model-pref       模型偏好/能力偏好（set <id> [偏好内容] 设置 · parse 重新解析文案 · clear 清除；能力匹配+内容覆盖时优先匹配）',
              '/cortex l0               L0 确定性工具（list/show/remove/generate/run，能力演进积累）',
              '/cortex policies          策略库（families 显示模板家族灰度视图）',
              '/cortex rate [refresh]    当日美元→人民币汇率（refresh 强制拉取）',
              '/cortex reset             重置 Cortex 状态（删除任务/策略/评测/模型启停/汇率缓存/看门狗规则；即时复位并重装模型注册表+DSH 重发现，无需重启）',
              '/cortex ui start [port]   启动本地控制台（默认 8788）',
              '/cortex ui stop|status    停止/查询控制台',
              '/cortex watchdog          看门狗：定时任务注入与目标循环（add/list/rm/pause/resume/run/goal/ws/ui）',
              '/cortex routing           路由权重学习（suggest/show/apply/rollback——样本驱动建议，一键应用）',
              '/cortex budget            预算再平衡（共享池余额 + 台账）',
              '/cortex calibration       评价器校准链（历史矛盾样本）',
              '/cortex org               组织模式与部门探针（mode <standard|department|auto> [task_id]（任务级；不带 task_id = 改默认）｜probe｜authority｜ledger）',
              '/cortex probe             探针注册表（list/show/enable/disable/assign/authority-reset/subscriptions）',
              '/cortex gate              治理门（list/veto/lift/verify/purge/dispatch/roi/intents/ack/resolve/interactions/interaction-ack/interaction-resolve/approve）',
              '/cortex control           工作流控制面（pause|resume|terminate|isolate|unisolate + 队列快照）',
              '/cortex protocols         审查协议与提示模板（list/show/gaps/template）',
              '/cortex tune              自优化闭环（suggest 仅建议 | apply 应用 | history 台账）'
            ].join('\n')
          }
        default:
          // /cortex + 非子命令文本 → 强制编排（此前仅回显"将执行"占位——宿主命令不转发给模型）
          // **模型接管优先**——需求经 DSH 官方 inbox 通道（agent.followup）注入对话流：
          // 当前模型看到强制指令（编排链 JSON）后自主调用 cortex_* 工具，轨迹用户可见；有 followup 即返回。
          // 无宿主/headless 回退引擎直跑（runForcedPipeline 含主模型需求理解链）
          if (raw.length > 0) {
            try {
              if (typeof invocation.agent?.followup === 'function') {
                // （用户指示）：**指令进上下文、不改用户输入**——编排强制条款注入 agent
                // 作用域的 system-prompt context（与 apply 期 discipline 注入同机制、同服务）；
                // followup 的消息=用户需求原文（对话流即用户原话，无任何附加内容）
                try {
                  invocation.agent.ctx?.systemPrompt?.context?.({
                    name: 'cortex-forced-directive',
                    order: 1500,
                    text: '【Cortex 编排强制条款】此消息必须经 Cortex 编排链处理：监督者=你（决策/验收/仲裁/纠偏），'
                      + '执行=路由低成本子模型。流程：cortex_start →（可拆）cortex_decompose → cortex_execute →'
                      + ' cortex_review →（失败）cortex_recover → cortex_report →（成功）cortex_policy。'
                      + '结论回复中给出 /cortex report 摘要（成本/质量/节点）。'
                  })
                } catch { /* 上下文注入失败不阻塞转交（discipline 系统提示兜底） */ }
                // UserMessage 构造：优先 dsh-llm 官方创建器（id/role/freeze 契约）；缺包/异常回退手工结构
                let message
                try {
                  const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
                  message = createUserMessage({ content: [{ type: 'text', text: raw }], source: { kind: 'user' } })
                } catch {
                  message = { id: crypto.randomUUID(), role: 'user', content: [{ type: 'text', text: raw }], source: { kind: 'user' } }
                }
                // 宿主自身注入用户输入的同款通道（dsh-host-apiproxy）——消息以正常 turn 被消费（非会话伪事件）
                invocation.agent.followup(message)
                return { kind: 'success', text: '已转交当前模型' }
              }
              // ── headless/无宿主回退：引擎直跑（与既有无 agent 行为一致） ──
              // 透传 invocation.signal（宿主取消/超时 → 内部 LLM 调用随中止）
              const r = await service.runForcedPipeline(raw, invocation.agent, invocation.signal)
              const k = r.report
              const lines = [`✅ 已执行 /cortex 强制编排：任务 ${r.taskId}（${r.status}）`]
              // 主模型理解摘要（谁理解的、明确化后的目标——所见即所得）
              if (r.refined && r.refined.model) {
                lines.push(`主模型理解: ${r.refined.goal}（${r.refined.model.id} · ${r.refined.source === 'session-model' ? '会话模型' : 'S 档最活跃'}）`)
                if (Array.isArray(r.refined.hints) && r.refined.hints.length > 0) lines.push(`  建议: ${r.refined.hints.join('；')}`)
              }
              if (k) {
                lines.push(
                  `成本 $${k.cost?.total ?? '-'}（主模型 $${k.cost?.a ?? '-'} / 占比 ${k.cost?.aShare ?? '-'}）｜最终质量 ${k.quality?.final ?? '-'}`,
                  `节点 ${k.nodes?.completed ?? '-'}/${k.nodes?.total ?? '-'} 完成｜监督杠杆 ${k.supervisorLeverage ?? '-'}｜收敛率 ${k.convergence?.rate ?? '-'}`
                )
              }
              // S 档角色明细（谁做了拆解/终审/纠偏——强模型仲裁可审计）
              const roleName = { 'goal-refine': '需求理解', 'plan-agent': '拆解规划', 'review-agent': '终审仲裁', 'fix-agent': '纠偏', 'l0-generate': 'L0 生成' }
              for (const [kind, v] of Object.entries(r.sTier ?? {})) {
                const m = (v.models ?? []).join('/') || '-'
                lines.push(`S 档·${roleName[kind] ?? kind}: ${m}（${v.calls} 次 · $${v.cost ?? 0}）`)
              }
              if (Array.isArray(r.upgraded) && r.upgraded.length > 0) lines.push(`强模型升级重执行: ${r.upgraded.join(', ')}`)
              if (r.policyId) lines.push(`策略沉淀：${r.policyId}`)
              lines.push(`轨迹: /cortex trace ${r.taskId}（节点树+尝试+评审）｜任务树: /cortex task ${r.taskId}`)
              return { kind: 'success', text: lines.join('\n') }
            } catch (error) {
              return { kind: 'error', text: `强制编排执行失败: ${error instanceof Error ? error.message : String(error)}` }
            }
          }
          // 保底：raw 为空时提示用法（正常情况下 sub='' 已被 help 分支捕获）
          return { kind: 'error', text: `未知子命令 "${sub}"。使用 /cortex help 查看用法` }
      }
    }
  })
}
