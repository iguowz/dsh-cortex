/**
 * dsh-cortex 类型入口（供其它插件/工具消费）。
 * @module dsh-cortex
 */
import type { Context } from '@deepseek-ai/cordis'

export interface CortexConfig {
  /** 状态目录（缺省 ~/.dsh/storages/cortex） */
  stateDir?: string
  /** 模型注册表 YAML（缺省内置注册表） */
  modelsFile?: string
  /** 是否启动本地 Web 控制台 */
  uiEnabled?: boolean
  /** 控制台端口（缺省 8788） */
  uiPort?: number
  /** 默认路由模式：costFirst | balanced | qualityFirst */
  routingMode?: string
  /** MQC 升级门槛（缺省 0.1） */
  mqcThreshold?: number
  /** Gate2 评估器模型（缺省 deepseek-v4-flash） */
  evaluatorModel?: string
  /** 排除的模型 id 列表（静态注册与动态发现均生效；如"9B 只保留 Qwen3.8-9B-GGUF"） */
  excludeModels?: string[]
  /** 兜底执行模型 id：子模型不可用（无能力匹配模型 / 选定模型被禁用）时的最后一道；
   *  缺省 = 主模型（会话实际请求的模型）。**是否启用由 executorFallback 决定（默认不启用）** */
  defaultExecutorModel?: string
  /** 是否启用兜底模型（缺省 false = 不启用）：未启用时子模型不可用 → 直接报错（绝不静默降级）；
   *  启用后同样先按能力自动匹配，匹配不到才用 defaultExecutorModel（缺省=主模型）。
   *  控制台「模型注册表」页开关 / CLI `/cortex models fallback on|off|<id>|primary` 可运行时覆盖（持久化）。 */
  executorFallback?: boolean
  /** 偏好文案解析模型（低成本，缺省 = active 评估器 → 最便宜 active L1）：把界面录入的偏好文案
   *  解析成能力标签（一次调用 + 缓存，跨重启复用；文案不变不重解析） */
  preferenceParseModel?: string
  /** 偏好选型仲裁（缺省 true）：词元近似"未选到/有多个"时由**主模型**按偏好文案 + 候选能力选定
   *  （结果缓存，失败回退词元结果，绝不阻断执行） */
  preferenceArbitration?: boolean
  /** 全局并发准入（阶段三"队列式规模化并行"）：跨任务在飞子智能体上限（缺省 8；≤0 视为不限）。
   *  与单任务上限（maxParallel）构成双限，放号按任务轮转（大任务不饿死小任务）；队列统计见 cortex_report.queue */
  globalParallelism?: number
  /** 执行器可调用的业务插件工具名前缀（有插件优先使用插件；缺省 ['tssdp_']） */
  executorPluginToolPrefixes?: string[]
  /** 评测/执行并发上限（用例级并行；缺省 4，范围 2-8） */
  maxParallel?: number
  /** L2 语义（近重复）缓存阈值：0..1，≤0 关闭；缺省 0.88 */
  cacheL2Threshold?: number
  /** 缓存新鲜度 TTL（毫秒）：0=不限；缺省 0 */
  cacheTtlMs?: number
  /** 编排纪律抑制窗口（毫秒）：会话内任务无活动超过该值即恢复"拆解提示"；缺省 15 分钟 */
  disciplineActivityWindowMs?: number
  /** 媒体输入策略：auto（缺省，媒体→agent+契约）| reject（明确拒绝）| pass_through（放行 MCP） */
  mediaPolicy?: 'auto' | 'reject' | 'pass_through'
  /** 执行器只读扩展工具（缺省 web_search/web_fetch；显式数组为精确集合） */
  executorExtraTools?: string[]
  /** 质量/成功率向下漂移对路由评分的惩罚吸收系数；缺省 1 */
  driftPenaltyWeight?: number
  /** 递归安全边界 */
  maxDepth?: number
  maxTotalNodes?: number
  maxChildrenPerNode?: number
  maxReplan?: number
  maxRetryPerNode?: number
  maxUpgrade?: number
  /** 软缺陷纠偏上限（#2）：子代理有能力但结果不足时最多委派次数（缺省 3）；硬失败仍走类型恢复 */
  maxSoftDelegations?: number
  /** 会话级上下文保持（DSH continuable，可选）：软缺陷纠偏循环用 continuable 子代理跨轮保留产出+纠偏（缺省 false；失败回退一次性） */
  continuableCorrection?: boolean
  /** continuable 子代理单轮输出等待超时（毫秒；缺省 120000） */
  continuableTimeoutMs?: number
  /** 红队复核（Gate 3.5）全局开关（缺省 true）：对将被接受的高影响节点做对抗性质证，命中降级 retry 交软纠偏循环 */
  redTeamVerify?: boolean
  /** 红队模型（缺省取 strongestOf；推荐配置为与评审不同的独立模型以获得真正对抗独立性） */
  redTeamModel?: string
  /** 单节点红队复核次数上限（缺省 2——防无限放价/失控；超限透传评审决策） */
  redTeamMaxPerNode?: number
  /** 判定“实质挑战”的最少中高严重度缺陷数（缺省 2） */
  redTeamMinChallenges?: number
  /** 第 121 轮：DEFAULT_CONFIG 剩余配置面补全（审计——原 d.ts 仅覆盖 ~20 键） */
  /** 监督路由模式：costFirst | balanced | qualityFirst | strongest */
  strongestModel?: string
  /** 质量优先节点自动回退（双结果一致性） */
  qualityFirstAuto?: boolean
  /** 敏感档自动多投票（M/S）次数；1=关闭 */
  sensibleVotes?: number
  /** L0 自动化：auto 时统计/文本节点自动引擎化 */
  l0AutoGenerate?: boolean
  /** S 档配额（maxCallsPerNode/maxCostPerTask/maxCostRatio） */
  sTierQuota?: { maxCallsPerNode?: number; maxCostPerTask?: number; maxCostRatio?: number }
  /** 策略连续失败降级阈值（模板表现回环） */
  policyDegradeAfterFailures?: number
  /** Gate2 自动抽查：sensitivity（敏感节点）| all | none */
  gate2Auto?: 'sensitivity' | 'all' | 'none'
  /** Gate2 自动抽查最低质量目标（缺省 0.85） */
  gate2AutoMinQuality?: number
  /** 强制编排/恢复环纠偏子 Agent 自动启用 */
  fixAgentAuto?: boolean
  /** 蒸馏集最小质量阈值（缺省 0.9） */
  distillMinQuality?: number
  /** 蒸馏集最大行数（缺省 40） */
  distillMaxRows?: number
  /** 预算池分配（plan/exec/quality/emergency） */
  budgetSplit?: Record<string, number>
  /** prompt 版本（缓存键/审计） */
  promptVersion?: string
  /** knowledge 版本（缓存键/审计） */
  knowledgeVersion?: string
  /** 第 125 轮（看门狗）：调度 tick 间隔（毫秒；缺省 30000，0=禁用——测试豁免） */
  watchdogTickMs?: number
  /** 看门狗配置覆盖（WATCHDOG_DEFAULTS 平铺：ticksMs/maxInjectPerTick/maxEvalsPerTick/evalGraceMs/skipThrottleMs/runKeep/maxRounds/metThreshold/intervalSeconds/transcriptMaxMessages/transcriptMaxChars） */
  watchdog?: Record<string, number | boolean>
  /** ── 部门探针与治理（需求 4.15） ── */
  /**
   * **全局默认**组织模式：standard（缺省）| department。
   * 注意（本轮语义变更）：组织模式是**任务属性**——由主模型在 `cortex_start` 按任务选择
   * （`organization_mode: standard|department|auto`），或用 `cortex_probe action:"mode" {task_id}` 改判；
   * 控制台不再提供切换开关。本配置只作为**未声明模式的新任务**的默认值（既有任务自持模式，不受影响）。
   * `auto` 由引擎按**难度**判定：难度 = max(复杂度, 规模, 风险)，难 → 部门，其余 → 标准。
   */
  organizationMode?: 'standard' | 'department'
  /** auto 难度阈值（缺省 0.75）：难度 ≥ 该值判为"难" → 部门模式 */
  organizationAutoThreshold?: number
  /** 规模归一分母：输入 tokens（缺省 40000） */
  organizationAutoInputTokens?: number
  /** 规模归一分母：预期输出 tokens（缺省 8000） */
  organizationAutoOutputTokens?: number
  /** 规模归一分母：输入字符数（缺省 80000；未声明 tokens 时的兜底口径） */
  organizationAutoInputChars?: number
  /** 兜底探针 id（管辖范围未命中时；缺省 engineering=研发） */
  probeDefault?: string
  /** 授权档全局上限（P0..P4；缺省 P4=不额外收紧；用于整体压低权限） */
  authorityGlobalCeiling?: 'P0' | 'P1' | 'P2' | 'P3' | 'P4'
  /** ARF 连续达标自动升级授权档（缺省 true；违规降级不受此开关影响） */
  authorityAutoElevate?: boolean
  /** 连续达标次数阈值（缺省 3） */
  authorityElevateStreak?: number
  /** ARF 达标线（缺省 0.9） */
  authorityArfThreshold?: number
  /** 治理裁决开关（部门模式生效；缺省 true） */
  governanceVeto?: boolean
  /** 治理账本（哈希链，缺省 true） */
  governanceLedger?: boolean
  /** 治理人工确认风险阈值（缺省 0.8：≥ 该风险且可否决探针 → 须人工确认） */
  governanceHumanRisk?: number
  /** 仲裁人工介入阈值（优先级差，缺省 2） */
  arbitrationHumanGap?: number
  /** ── 阶段二（需求 4.15.8）── */
  /** 对抗模型治理复核：sensitive（缺省，仅高影响节点）| all | off（复用红队 Gate 3.5 机制与配额） */
  governanceAdversarial?: 'sensitive' | 'all' | 'off'
  /** 关键操作审批链（缺省 true）：解除高风险任务的否决、实际授予 P4 一票否决档，须人工审批后才生效 */
  criticalApproval?: boolean
  /** 探针预算硬配额（缺省 true）：探针任务内预算用尽 → 该部门节点禁新 L2/L3（只走 L0/L1/缓存） */
  probeBudgetEnforce?: boolean
  /** 未声明 budgetShare 的探针之默认预算份额（缺省 0.5） */
  probeBudgetDefaultShare?: number
  /** 事件 → 意图派生（缺省 true；部门模式生效） */
  eventIntents?: boolean
  /** 同意图去重窗口（毫秒，缺省 600000） */
  eventIntentWindowMs?: number
  /** 事件通知方式：notify（缺省，入账本/面板/日志）| inject（复用看门狗 inbox 通道唤起会话，产生开销）| off */
  eventNotify?: 'notify' | 'inject' | 'off'
  /** ── 人工介入需求（跨模式）：引擎判定"必须由人回答"的问题（待批/否决确认/仲裁/人工审核/预算） ── */
  /** 介入通知方式：inject（缺省——需要与用户交互时唤起对话让主模型提问）| notify（仅入账/面板）| off（不登记） */
  interactionNotify?: 'inject' | 'notify' | 'off'
  /** 同一条介入的重复提醒窗口（毫秒，缺省 600000）：窗口内不重复唤起，窗口外重新提醒（防投递失败后永久静默） */
  interactionWindowMs?: number
  /** 单次注入最多列出几条待答问题（缺省 5；其余只计数——防提示词超长） */
  interactionPromptMaxItems?: number
  /** 同批介入的合并窗口（毫秒，缺省 150；0=立即投递）：一次治理回合的多条待办合并为一次会话唤醒 */
  interactionDebounceMs?: number
  /** ── 控制台界面语言（跟随 DSH「通用设置 → 语言」） ── */
  /**
   * DSH 设置文档路径覆盖（缺省 `<DSH_HOME>/settings.yaml`）：控制台读同一份设置文档取 `locale.preference`。
   * 一般无需设置——仅当宿主设置不在默认用户目录（多实例/自定义布局）时才需要。
   * 写入一律走宿主 settings 服务（不直接改文件），因此该路径只需能被读到即可。
   */
  settingsFile?: string
}

export const name = 'cortex'
export const inject = ['commands', 'tools']
export function apply(ctx: Context, config?: CortexConfig): void
export default apply
