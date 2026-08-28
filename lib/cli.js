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
      return {
        kind: 'success',
        text: service.models.map((m) => [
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

    /** 模型偏好（+ ）：/cortex model-pref [show|set <id> [偏好内容]|clear]
     * 偏好内容 = 该模型适用哪些任务；路由按内容覆盖匹配（≥ PREFERENCE_REASON_COVERAGE 且能力匹配/质量<0.9 时采用）。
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
          const s = service.suggestRoutingWeights(mm[2]?.trim() || service.config.routingMode)
          if (!s.ok || !s.weights) return { kind: 'error', text: s.reason ?? '建议生成失败' }
          const out = service.setRoutingWeights(service.config.routingMode, s.weights, 'cli')
          return { kind: 'success', text: `权重已应用: ${fmt(out.weights)}（下次路由立即生效；rollback 可回滚）` }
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

/** 组装 /cortex 命令注册（与 tssdp 相同风格）。
 * 新增 watchdog 参数（看门狗——定时注入与目标循环，watchdog-cli.js 分文件）。 */
export function registerCortexCommand(ctx, service, uiServer, watchdog) {
  const handlers = createCommandHandlers(service, ctx)
  const watchdogHandlers = watchdog ? createWatchdogHandlers(watchdog, ctx, uiServer) : null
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
              '/cortex models            模型注册表（enable/disable <id>启停 · refresh 动态发现刷新 · reset 回写重置 · set-price <id> <in> <out> [cached]设价 · clear-price <id>清除）',
              '/cortex model-pref       模型偏好设置（<id> 设置或 clear 清除）',
              '/cortex l0               L0 确定性工具（list/show/remove/generate/run，能力演进积累）',
              '/cortex policies          策略库（families 显示模板家族灰度视图）',
              '/cortex rate [refresh]    当日美元→人民币汇率（refresh 强制拉取）',
              '/cortex reset             重置 Cortex 状态（删除任务/策略/评测/模型启停/汇率缓存/看门狗规则；即时复位并重装模型注册表+DSH 重发现，无需重启）',
              '/cortex ui start [port]   启动本地控制台（默认 8788）',
              '/cortex ui stop|status    停止/查询控制台',
              '/cortex watchdog          看门狗：定时任务注入与目标循环（add/list/rm/pause/resume/run/goal/ws/ui）',
              '/cortex routing           路由权重学习（suggest/show/apply/rollback——样本驱动建议，一键应用）',
              '/cortex budget            预算再平衡（共享池余额 + 台账）',
              '/cortex calibration       评价器校准链（历史矛盾样本）'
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
