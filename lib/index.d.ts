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
}

export const name = 'cortex'
export const inject = ['commands', 'tools']
export function apply(ctx: Context, config?: CortexConfig): void
export default apply
