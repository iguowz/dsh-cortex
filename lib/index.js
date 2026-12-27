/**
 * dsh-cortex — 低成本高质量多模型递归任务编排、模型评测与智能路由平台（DSH 插件入口）。
 * 提供：
 *  - 14 个智能体工具（主模型=监督者自主调用）：cortex_start / strategy_match / decompose /
 *    execute / review / recover / policy / report / models / evaluate / eval_cases / capabilities / l0 / probe
 *  - /cortex 斜杠命令组（人工操作：status/task/trace/kpi/models/model-pref/policies/l0/rate/reset/ui/watchdog/org/probe/gate）
 *  - 组织模式（部门探针与治理，默认关）：探针归属/授权档 P0–P4/治理否决与哈希链账本/优先级派遣（需求 4.15）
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
import { LocalePreference } from './locale.js' // 控制台语言桥（跟随 DSH 通用设置语言）
import { WatchdogService } from './watchdog.js' // 看门狗
import { timerOf } from './engine/dsh-compat.js'
import { registerCortexSkills } from './skills.js'

export const name = 'cortex'
// 只声明真正的硬依赖：commands/tools 缺席时插件无法工作。
// settings（dsh-settings）**故意不注入**：它只用于控制台语言跟随（读 ctx.get('settings')，
// 缺席时回退读 settings.yaml），注入会把"设置服务不可用的部署"整插件卸载——为此降级整个编排引擎不划算。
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
  // 阶段二（§4.15.7）：事件意图的「注入拉起」复用看门狗 inbox 通道（agent.followup，模型/用户可见）——
  // 默认 eventNotify='notify' 只入账/面板/日志；显式配 'inject' 才会真正唤起会话（产生模型开销）。
  // 人工介入（interactionNotify，默认 inject）同样走本通道，但注入消息的来源标识传 'Cortex'——
  // 否则用户看到的每一条治理/待批提示都写着【看门狗】，分不清是谁在说话。
  service.setEventInjector((sessionId, text, meta) => watchdog.injectText(sessionId, text, { label: meta?.label ?? 'Cortex' }))

  // ── 生命周期：退出清理 + 装载心跳 + 可选控制台 + 全对话自动统计定时器 ──
  // 界面语言桥：控制台语言跟随 DSH「通用设置 → 语言」（读设置服务/settings.yaml，写走官方设置服务）。
  // 控制台关闭时不需要它，但设置事件的订阅与写入回执都依赖它，故在插件层统一持有。
  const locale = new LocalePreference(ctx, config.settingsFile ? { settingsFile: config.settingsFile } : {})
  // 启动结果经回调上报：listen 是异步的，同步 start() 返回时端口是否可用尚不可知；
  // 端口被占用等启动失败只降级为"控制台不可用"，不得以未捕获异常终止 dsh 宿主。
  const uiServer = config.uiEnabled === true ? createUiServer(service, {
    port: config.uiPort ?? 8788,
    watchdog,
    locale,
    onListening: (port) => ctx.logger.info(`cortex: Web 控制台已启动 http://127.0.0.1:${port}`),
    onError: (error) => ctx.logger.warn(`cortex: Web 控制台启动失败（编排引擎继续运行）: ${error instanceof Error ? error.message : String(error)}`)
  }) : null

  // 把控制台 origin 经 DSH 官方 index 注入行发布给客户端（kind: global → globalThis.__CORTEX_CFG__）：
  // 客户端侧边栏/设置页/会话任务面板都用它拼控制台 URL，不再硬编码 8788。uiPort=0（系统分配）时取实际监听端口。
  // 事件由 WebServer 发出；本插件在同 profile 隔离域内监听。旧宿主没有 ctx.on 时用 ctx.events.on 兜底。
  try {
    const indexInject = (table) => {
      if (!Array.isArray(table)) return
      let port = null
      try { port = uiServer?.status?.()?.port ?? null } catch { port = null }
      if (!port) port = config.uiPort ?? 8788
      // 分支：uiPort=0 且服务尚未 listening（或启动失败）→ 没有真实端口，不注入 0；
      // 客户端遇到缺失/非法端口回退 8788（宁可指向默认端口，也不把合法随机端口误当缺失）。
      // 服务 listening 后 status() 返回实际端口，之后页面渲染即可注入正确值。
      if (Number.isFinite(Number(port)) && Number(port) > 0) {
        table.push({ kind: 'global', name: '__CORTEX_CFG__', value: { uiPort: Number(port) } })
      }
    }
    if (typeof ctx.on === 'function') ctx.on('webserver/index-inject', indexInject)
    else if (typeof ctx?.events?.on === 'function') ctx.events.on('webserver/index-inject', indexInject)
  } catch (error) {
    // 注入失败只影响控制台快捷入口端口（客户端回退 8788），不阻断编排引擎
    ctx.logger.warn(`cortex: 控制台配置注入 index 失败: ${error instanceof Error ? error.message : String(error)}`)
  }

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
        // 成功/失败日志由 onListening/onError 回调输出（异步 listen 结果）；
        // 这里只兜住同步抛错（非法端口/主机等）
        uiServer.start()
      } catch (error) {
        ctx.logger.warn(`cortex: Web 控制台启动失败（编排引擎继续运行）: ${error.message}`)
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
      // 宿主 timer.interval 优先（卸载自动清理）；DSH 0.4 服务键为 std:timer，兼容层回退旧键 timer
      // 缺席时回退原生 setInterval（同样 yield 清理器）
      const hostTimer = timerOf(ctx)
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
    // ── DSH 设置变更即时对账：宿主 llm 目录增删改（providers/models）→ 立即重新发现，注册表自动更新 ──
    // 订阅 dsh-llm 的 llm/adapters-updated 事件（适配器注册/替换路由时触发，且发生在新模型目录生效之后）——
    // 否则仅靠装载时 + 24h 定时刷新，用户在 DSH 设置里改了模型后注册表不更新（只能等 24h 或手动点"刷新发现"）
    const llmOff = ctx.on?.('llm/adapters-updated', () => {
      service.discoverModels().catch((error) => {
        ctx.logger.warn(`cortex: 模型目录变更自动发现失败: ${error instanceof Error ? error.message : String(error)}`)
      })
    })
    yield () => llmOff?.()
    // ── 语言跟随：DSH「通用设置 → 语言」变更 → 立即广播给所有已打开的 Cortex 控制台 ──
    // 为什么**两条订阅**：不同宿主版本把事件挂在 ctx.on（Cordis 事件混入）或 ctx.events（事件服务）上；
    // 只认一种写法时，若那条路不存在 `ctx.on?.()` 会**静默**变成 no-op——实机就是这样：语言值已落库、
    // 控制台一帧都收不到（页面停在旧语言，且没有任何报错）。双订阅 + 广播去重（只在语言真变了时推）
    // 保证最多推一次；两条路都不在时明确告警（此时由存储事件与页面 30s 轮询兜底，见 ui-server 的 flushLang）。
    const onSettingsDoc = (ns) => {
      // ns 为发生变化的设置命名空间：只有语言命名空间才需要广播（其它设置变更不打扰控制台）
      if (ns !== 'locale') return
      try {
        if (uiServer?.broadcastLang()) ctx.logger.info('cortex: 界面语言变更已广播（设置事件通道）')
      } catch (error) {
        ctx.logger.warn(`cortex: 语言变更广播失败: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const settingsOff = ctx.on?.('settings/document-updated', onSettingsDoc)
    const busOff = typeof ctx?.events?.on === 'function' ? ctx.events.on('settings/document-updated', onSettingsDoc) : null
    if (!settingsOff && !busOff) ctx.logger.warn('cortex: 宿主事件通道不可用（ctx.on / ctx.events 均缺席）——语言跟随改由存储事件与页面轮询兜底')
    yield () => { settingsOff?.(); busOff?.() }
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
      const hackTimer = timerOf(ctx)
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

  // ── 随包 skills：经 DSH 官方 skills 服务注册，随插件卸载自动回收 ──
  ctx.effect(function* () {
    const skillDisposers = registerCortexSkills(ctx)
    if (skillDisposers.length > 0) ctx.logger.info(`cortex: 已注册随包技能 ${skillDisposers.length} 个`)
    for (const dispose of skillDisposers) yield dispose
  }, 'cortex bundled skills')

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
 * 编排纪律文本（纯函数，便于单测）：执行侧措辞按**兜底模型语义**生成——
 * 子模型由引擎按任务所需能力在注册表中自动匹配；配置的 defaultExecutorModel 是**兜底**
 * （缺省=主模型，默认不启用）；未启用且无能力匹配模型时引擎直接报错。
 * @param {string|null} defaultExecutorModel config.defaultExecutorModel（兜底模型 id）
 * @returns {string}
 */
export function disciplineText(defaultExecutorModel) {
  const fallback = String(defaultExecutorModel ?? '').trim()
  const executor = fallback ? `按能力自动匹配，兜底 ${fallback}` : '按能力自动匹配（无兜底：匹配不到则报错）'
  return [
    '【Cortex 编排纪律】本轮对话先判断是否可拆分子任务：',
    `- 可拆解（修复 bug / 看日志 / 文案 / 分析 / 文档 / 批量 / 独立子命题等）→ 优先 cortex_start → 拆解 → 子模型执行（${executor}）→ review 验收 → policy；`,
    '- 不可拆解（单步、无产出物）→ 直接完成。',
    '- **豁免**：用户已指定其他斜杠命令/工具/插件（/plan、/tssdp、/help、git、文件操作等），或对话明确非 Cortex 场景 —— 直接执行指令，不得启动 Cortex 流程。',
    '- **强制**：用户输入以 /cortex 前缀（如：/cortex 分析这份日志）→ **无视豁免、强制启动 Cortex 流程**（cortex_start → 拆解 → 子模型执行 → review → policy）；/cortex 子命令（status/models/…）除外（按命令执行）。',
    '- **需人工确认**：工具结果出现"需与用户交互"（关键操作待批 / 否决确认 / 冲突裁决 / 人工审核 / 部门预算）时，**必须**用 ask_user_question 把问题与选项一次问清，按答复执行对应工具后用 cortex_probe action:"interaction-resolve" 关闭；不得自行替用户拍板（后台任务会由引擎注入唤起，无人值守也跑不掉）。',
    '保证质量前提下降低成本：质量目标 ≥0.9 用 qualityFirst；主模型职责 = 规划/验收/汇总。'
  ].join('\n')
}
