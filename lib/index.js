/**
 * dsh-cortex — 低成本高质量多模型递归任务编排、模型评测与智能路由平台（DSH 插件入口）。
 * 提供：
 *  - 13 个智能体工具（主模型=监督者自主调用）：cortex_start / strategy_match / decompose /
 *    execute / review / recover / policy / report / models / evaluate / eval_cases / capabilities / l0
 *  - /cortex 斜杠命令组（人工操作：status/task/trace/kpi/models/model-pref/policies/l0/rate/reset/ui/watchdog）
 *  - 看门狗：跨工作区定时任务注入 + 目标达成自动评估改进循环
 *  - 本地 Web 控制台（可选，默认 127.0.0.1:8788）
 *  - 存储目录心跳 mounted.json（运维观测是否成功装载）
 * 架构映射见 docs/设计文档.md（需求文档的 DSH 插件化落地）。
 * @module dsh-cortex
 */

import { CortexService } from './service.js'
import { registerAgentTools } from './tools.js'
import { registerCortexCommand } from './cli.js'
import { createUiServer } from './ui-server.js'
import { WatchdogService } from './watchdog.js' // 看门狗

export const name = 'cortex'
export const inject = ['commands', 'tools']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config {stateDir?, modelsFile?, uiEnabled?, uiPort?, routingMode?, ...}
 */
export function apply(ctx, config = {}) {
  const service = new CortexService(ctx, config)
  // 看门狗：跨工作区定时任务注入 + 目标达成自动评估改进循环。
  // 配置：watchdogTickMs（tick 间隔，0 禁用——测试豁免）或 watchdog.*（WATCHDOG_DEFAULTS 平铺覆盖）。
  // 条件展开——config.watchdogTickMs 未配置时不得以 undefined 键覆盖默认 30000
  // （原实现 { tickMs: undefined } 使 startTick Number(undefined)=NaN → setInterval(fn, NaN)≈15ms tick 风暴）
  const watchdog = new WatchdogService(ctx, { ...(config.watchdogTickMs != null ? { tickMs: config.watchdogTickMs } : {}), ...(config.watchdog ?? {}) }, service)

  // ── 生命周期：退出清理 + 装载心跳 + 可选控制台 + 全对话自动统计定时器 ──
  const uiServer = config.uiEnabled === true ? createUiServer(service, { port: config.uiPort ?? 8788, watchdog }) : null

  ctx.effect(function* () {
    yield () => {
      try {
        uiServer?.stop()
      } catch {
        /* 退出路径忽略 */
      }
    }
    try {
      service.writeHeartbeat()
    } catch {
      /* 心跳失败不影响装载 */
    }
    if (uiServer) {
      try {
        const port = uiServer.start()
        ctx.logger.info(`cortex: Web 控制台已启动 http://127.0.0.1:${port}`)
      } catch (error) {
        ctx.logger.warn(`cortex: Web 控制台启动失败: ${error.message}`)
      }
    }
    // 全对话自动统计：每 60s 对宿主 live 会话结算增量用量（DSH 真实 token 投影 + 官方价）——
    // 不依赖 Cortex 工具调用，只要开始对话就持续统计（含未调用 cortex_* 工具的轮次与历史会话补记）；
    // settleIntervalMs: 0 可禁用（测试豁免，避免计时器挂起进程）
    const settleMs = Number(config.settleIntervalMs ?? 60000)
    if (settleMs > 0) {
      let settleTick = 0
      const settleFn = () => {
        try {
          const n = service.settleSessionUsage()
          if (n > 0) ctx.logger.info(`cortex: 会话用量结算 +${n} 条（全对话成本统计）`)
          // 僵尸任务巡检：每 5 轮 settle（约 5min）一次，终态化超时无活动的 running 任务
          // （防历史任务永远 running + 抑制编排纪律注入——即此）
          if (++settleTick % 5 === 0) {
            const retired = service.retireZombieTasks()
            if (retired > 0) ctx.logger.info(`cortex: 僵尸任务终态化 ${retired} 个（超时无活动 → failed）`)
            // kpi.jsonl 定期快照（约 5 分钟一次，保留 200 行；报表/审计时间序列样本）
            try { service.snapshotKpi?.() } catch (e) { /* 快照失败不阻断 settle */ }
            // 漂移监控闭环消费：排队中的自动复评（真实 LLM 调用，单在途互斥在服务内）
            try { const q = service.runDriftReevals?.(); if (q > 0) ctx.logger.info(`cortex: 漂移自动复评排队 ${q} 个模型待复评`) } catch (e) { /* 复评调度失败不阻断 settle */ }
          }
        } catch (error) {
          ctx.logger.warn(`cortex: 会话用量结算失败: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      // 宿主 timer.interval 优先（卸载自动清理）；缺席回退原生 setInterval（同样 yield 清理器）
      const hostTimer = ctx?.get?.('timer')
      if (hostTimer?.interval) yield hostTimer.interval(settleFn, settleMs)
      else {
        const settleTimer = setInterval(settleFn, settleMs)
        yield () => clearInterval(settleTimer)
      }
    }
    ctx.logger.info(`cortex: 引擎已装载（${service.models.length} 个模型，状态目录 ${service.stateDir}）`)
    // 动态模型发现：复用 DSH ctx.llm 目录，把第三方模型（unsloth 等）纳入路由（异步，不阻塞装载）
    service.discoverModels().catch((error) => {
      ctx.logger.warn(`cortex: 动态模型发现失败: ${error instanceof Error ? error.message : String(error)}`)
    })
    // 每日模型刷新：宿主 llm 目录会变化（新增本地模型/列表更新）——每小时检查一次新鲜度，
    // 距上次发现满 modelRefreshHours（默认 24h，0=关闭）才真正拉取（检查零开销、拉取频率防抖）；
    // 测试豁免：settleIntervalMs=0（测试禁用定时器组）时无显式配置则不挂本定时器（避免进程挂起）
    const modelRefreshHours = Number(config.modelRefreshHours ?? (settleMs > 0 ? 24 : 0))
    if (modelRefreshHours > 0) {
      const refreshMs = modelRefreshHours * 3600 * 1000
      const refreshFn = () => {
        try {
          service.refreshModelsIfStale(refreshMs)
        } catch (error) {
          ctx.logger.warn(`cortex: 模型定时刷新异常: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      const hackTimer = ctx?.get?.('timer')
      if (hackTimer?.interval) yield hackTimer.interval(refreshFn, 3600 * 1000)
      else {
        const refreshTimer = setInterval(refreshFn, 3600 * 1000)
        yield () => clearInterval(refreshTimer)
      }
    }
    // 看门狗 tick：独立调度器（不复用 settle 60s——30s 粒度对 after/带秒任务友好）；
    // watchdogTickMs:0 禁用（测试豁免）；yield 清理为插件卸载钩子
    yield watchdog.startTick()
  }, 'cortex lifecycle')

  // ── 智能体工具（A 可自主调用）：注册到 ctx.tools ──
  ctx.effect(function* () {
    yield registerAgentTools(ctx, service)
  }, 'cortex agent tools')

  // ── 编排纪律动态注入：仅"未在 Cortex 任务流程中"的对话强制提示拆解判断；
  // 已有活跃 Cortex 任务（正走流程）→ 文本为空不注入（按流程执行即可，不叠加噪音）。
  // **不干扰其他命令/工具/插件**：若用户已指定其他斜杠命令/工具（/plan、/tssdp、/help 等）或
  // 明确使用非 Cortex 工具，注入文本明确豁免——直接执行指令，不启动 Cortex。
  // ctx.systemPrompt.context 每轮组装时求值（空文本不贡献）；知识另存于 skills。
  ctx.effect(function* () {
    const sp = ctx.get?.('systemPrompt')
    if (!sp) return
    yield sp.context({
      name: 'cortex-orchestration-discipline',
      order: 1500,
      text: (context) => {
        // 会话级抑制：只认**当前会话**的进行中流程（context.agent.session.id）——
        // 其它会话遗留的 running 任务不再让全宿主"拆解提示"消失（旧实现 4h 全局窗口导致
        // "当前正常对话仍未触发任务拆解"实机问题）；窗口缺省 15 分钟，任务无活动即恢复提示。
        const sessionId = context?.agent?.session?.id ?? null
        if (service.hasActiveCortexTask(sessionId)) return ''
        // 工具模型按实际配置命名（完善）：不硬编码 Qwen3.8-9B-GGUF——
        // 用户 defaultExecutorModel 不同/关闭时提示不会误导
        return disciplineText(service.config.defaultExecutorModel)
      }
    })
  }, 'cortex orchestration discipline')

  // ── 斜杠命令 ──
  ctx.effect(function* () {
    yield registerCortexCommand(ctx, service, uiServer, watchdog)
  }, 'cortex commands')
}

/**
 * 编排纪律文本（纯函数，便于单测）：默认执行模型名取自配置（缺省"低成本子模型"）——
 * 避免提示中硬编码具体工具模型（配置不同或模型禁用时仍准确）。
 * @param {string|null} defaultExecutorModel config.defaultExecutorModel
 * @returns {string}
 */
export function disciplineText(defaultExecutorModel) {
  const executor = String(defaultExecutorModel ?? '').trim() || '低成本子模型'
  return [
    '【Cortex 编排纪律】本轮对话先判断是否可拆分子任务：',
    `- 可拆解（修复 bug / 看日志 / 文案 / 分析 / 文档 / 批量 / 独立子命题等）→ 优先 cortex_start → 拆解 → 子模型执行（${executor}）→ review 验收 → policy；`,
    '- 不可拆解（单步、无产出物）→ 直接完成。',
    '- **豁免**：用户已指定其他斜杠命令/工具/插件（/plan、/tssdp、/help、git、文件操作等），或对话明确非 Cortex 场景 —— 直接执行指令，不得启动 Cortex 流程。',
    '- **强制**：用户输入以 /cortex 前缀（如：/cortex 分析这份日志）→ **无视豁免、强制启动 Cortex 流程**（cortex_start → 拆解 → 子模型执行 → review → policy）；/cortex 子命令（status/models/…）除外（按命令执行）。',
    '保证质量前提下降低成本：质量目标 ≥0.9 用 qualityFirst；主模型职责 = 规划/验收/汇总。'
  ].join('\n')
}
