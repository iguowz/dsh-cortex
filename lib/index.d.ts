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
  /** 执行器（工具模型）缺省模型：能力匹配且质量目标 <0.9 时采用，质量优先节点回退路由 */
  defaultExecutorModel?: string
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
}

export const name = 'cortex'
export const inject = ['commands', 'tools']
export function apply(ctx: Context, config?: CortexConfig): void
export default apply
