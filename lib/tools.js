/**
 * 智能体工具面：把 Cortex 引擎注册为模型（主模型=监督者）可自主调用的工具。
 * 主模型（监督者）职责 = 想、拆、验、纠、收；B/C/工具 = 执行（由 cortex_execute 路由到子智能体）。
 *
 * 工具清单（对应需求文档功能映射）：
 *  - cortex_start          → 任务智能层 + 策略匹配 + 预算初始化
 *  - cortex_strategy_match → 策略中心查询（指纹相似度三档判定）
 *  - cortex_decompose      → 递归任务树（安全边界校验）
 *  - cortex_execute        → 动态路由器 + Gate0/1 +（可选 Gate2）+ 记账 + L1/L3 缓存
 *  - cortex_review         → Gate3 批量监督（主模型一次验收多个节点）
 *  - cortex_recover        → 恢复引擎（失败分类 + 恢复动作 + 失败模式学习）
 *  - cortex_policy         → 策略沉淀（成功任务 → 策略库）
 *  - cortex_report         → KPI 报表（主模型成本/监督杠杆/成本节省/策略复用）
 *  - cortex_models         → 模型注册表与能力画像（路由依据）
 *  - cortex_evaluate      → 模型评测（7 维×能力画像、性价比/Pareto）
 *  - cortex_eval_cases    → 评测用例库（页面/对话共享）
 *  - cortex_capabilities  → 能力目录（只增不改不删）
 *  - cortex_l0            → L0 确定性工具库
 * @module dsh-cortex/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { buildFingerprint } from './engine/fingerprint.js'
import { driftOf } from './engine/router.js'

function textBlock(text) {
  return [{ type: 'text', text }]
}

function json(value) {
  return JSON.stringify(value, null, 2)
}

/**
 * 工具输出 lossless JSON 清洗器（B1）：宿主工具输出校验用严格 isJsonValue——undefined 属性、
 * Date/NaN/Infinity/bigint 均拒收（动态发现模型无 profiles 字段被展开成 undefined 的实机 bug）。
 * 清洗语义：undefined 键删除、Date→ISO 字符串、NaN/Infinity→null、循环引用→null、bigint/symbol/function→null、
 * 数组内 undefined 元素删除；不改变数据语义（undefined 在 JSON 序列化中本就会丢失）。
 * 注：与 lib/engine/l0.js 的同名函数不同——l0 是布尔校验器，这里是结构化清洗器。
 * @param {*} value 工具原始返回值
 * @returns {*} lossless JSON 安全值
 */
export function jsonSafe(value) {
  const seen = new Set()
  const clean = (v) => {
    if (v === null) return null
    const t = typeof v
    if (t === 'number') return Number.isFinite(v) ? v : null
    if (t === 'string' || t === 'boolean') return v
    if (t === 'undefined') return undefined
    if (v instanceof Date) return v.toISOString()
    if (Array.isArray(v)) {
      if (seen.has(v)) return null
      seen.add(v)
      const out = []
      for (const x of v) {
        const c = clean(x)
        if (c !== undefined) out.push(c)
      }
      return out
    }
    if (t === 'object') {
      if (seen.has(v)) return null
      seen.add(v)
      const out = {}
      for (const [k, x] of Object.entries(v)) {
        const c = clean(x)
        if (c !== undefined) out[k] = c
      }
      return out
    }
    return null // function/symbol/bigint
  }
  return clean(value)
}

/** 有效化 taskId / 数字参数（工具输入校验）。 */
function requireTaskId(service, taskId) {
  if (!taskId) throw new Error('task_id required')
  const task = service.store.get('tasks', taskId)
  if (!task) throw new Error(`task not found: ${taskId}`)
  return task
}

/**
 * 构建工具定义（由 registerAgentTools 注册）。
 * @param {import('./service.js').CortexService} service
 * @returns {Array<object>}
 */
export function buildAgentTools(service) {
  return [
    defineTool({
      name: 'cortex_start',
      description: [
        '创建 Cortex 任务：常规可拆解任务的默认入口（即使委托方未显式要求编排，也应先走低成本多模型编排）。',
        '**豁免（共存）**：用户已指定其他斜杠命令/工具/插件（/plan、/tssdp、/help、git、文件操作、第三方 MCP 等）',
        '或对话明确为单步/查询/非拆解场景 → 直接执行指令，不调用本工具。',
        '输入任务画像（类型/领域/复杂度/风险/质量目标/预算/输入规模），',
        '引擎完成指纹提取、策略匹配（相似度≥0.90 直接复用 / 0.70-0.90 轻校验 / <0.70 重新规划）与预算池初始化，',
        `返回任务 id 与建议下一步；随后由你（主模型）拆解，执行交子模型（${service.config?.defaultExecutorModel ?? '低成本子模型'}），`,
        '你负责后续验收与汇总。'
      ].join(''),
      parameters: {
        goal: { type: 'string', required: true, description: '用户任务目标（将被拆解为递归任务树）' },
        profile: {
          type: 'object', required: true, additionalProperties: false,
          properties: {
            task_type: { type: 'string', required: true, description: '任务类型，如 contract_analysis / report_analysis / code_change' },
            domain: { type: 'string', required: true, description: '领域，如 legal / finance / engineering' },
            complexity: { type: 'number', required: true, description: '复杂度 0..1' },
            risk: { type: 'number', required: true, description: '风险 0..1（≥0.8 时路由只允许 L2/L3）' },
            quality_requirement: { type: 'number', required: true, description: '质量目标 0..1' },
            budget_limit: { type: 'number', required: true, description: '总预算（美元）' },
            input_tokens: { type: 'number', description: '输入规模（tokens）' },
            expected_output_tokens: { type: 'number', description: '预期输出规模（tokens）' },
            latency_requirement_ms: { type: 'number', description: '延迟上限（毫秒，STOP-4 依据）' },
            language: { type: 'string', description: '语言' },
            capability: { type: 'array', items: { type: 'string' }, description: '所需能力列表，如 structured_extraction' }
          }
        },
        input: { type: 'json', description: '任务输入/上下文摘要（executor 执行时可用）' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `✓ 任务已创建: ${value.taskId}`,
          `策略匹配: ${value.strategy.source}（similarity ${value.strategy.similarity}）${value.strategy.policy ? ` → 复用策略 ${value.strategy.policy.id} v${value.strategy.policy.version}` : ''}`,
          `预算: $${value.budget.limit}（规划 ${value.budget.split.plan * 100}% / 执行 ${value.budget.split.exec * 100}% / 质量 ${value.budget.split.quality * 100}% / 应急 ${value.budget.split.emergency * 100}%）`,
          value.granularity && value.granularity.recommendation === 'direct'
            ? `⚠ 粒度提示: ${value.granularity.note}`
            : value.granularity ? `粒度: ${value.granularity.note}` : '',
          value.suggested_tree && value.strategy.source === 'policy_reuse' ? `策略跳层建议（可直接作为 cortex_decompose children 复用）: ${JSON.stringify(value.suggested_tree).slice(0, 400)}` : '',
          `下一步: ${value.strategy.source === 'policy_reuse' ? '按策略模板生成任务树（cortex_decompose）' : '先 cortex_decompose 拆解根节点 T0'}`
        ].filter(Boolean).join('\n'))
      },
      timeoutMs: 60000,
      execute: async (args, exec) => {
        const r = await service.startTask(args, exec.agent)
        return { ...r, taskId: r.taskId }
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 任务启动: ${JSON.stringify(args.goal).slice(0, 60)}`, kind: 'other', rawInput: { goal: args.goal } })
    }),

    defineTool({
      name: 'cortex_strategy_match',
      description: [
        '查询策略中心：给定任务画像/指纹，计算与历史策略的相似度并给出三档复用建议',
        '（≥0.90 直接复用 / 0.70-0.90 轻校验 / <0.70 重新规划）。当需要在创建任务前评估策略复用价值时使用。'
      ].join(''),
      parameters: {
        profile: {
          type: 'object', required: true, additionalProperties: false,
          properties: {
            task_type: { type: 'string', required: true },
            domain: { type: 'string' },
            complexity: { type: 'number' },
            risk: { type: 'number' },
            language: { type: 'string' },
            input_tokens: { type: 'number' },
            capability: { type: 'array', items: { type: 'string' } }
          }
        }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock(
          value.source === 'fresh_plan'
            ? `未命中策略（best similarity ${value.similarity} < 0.70）→ 需新规划`
            : `命中策略: ${value.policy?.id} v${value.policy?.version}（similarity ${value.similarity} → ${value.source}）\n策略节点数: ${value.policy?.decomposition_pattern?.length ?? 0}｜样本: ${value.policy?.sample_size ?? 0}｜置信度: ${value.policy?.confidence ?? 0}`
        )
      },
      execute: async (args, exec) => {
        const fingerprint = buildFingerprint(args.profile)
        const match = service.matchStrategy(fingerprint)
        service.recordAToolCall(exec.agent, 'strategy_match', {}, 'strategy match')
        return { ...match, fingerprint: fingerprint.features }
      },
      presentCall: (args) => ({ card: 'generic', title: 'Cortex 策略匹配', kind: 'other', rawInput: args.profile })
    }),

    defineTool({
      name: 'cortex_decompose',
      description: [
        '递归拆解：把任务树的一个父节点拆为若干子节点（可继续拆到叶子=可执行节点）。',
        '引擎强制递归安全边界（maxDepth 6 / maxTotalNodes 50 / maxChildrenPerNode 10）、预算与质量目标继承。',
        '每个子节点需给出 goal、task_type、capability（路由依据）、output_schema（Gate0/子智能体结构化输出）、'
        + '【可选】quality_target / tool_allow（执行器可用工具白名单）/ depends_on（DAG 依赖）。'
        + 'split: {count?, by?(chars|lines)}——大文本子节点自动拆分为 N 个分片子节点并行处理 + 1 个聚合节点合并结果（需 input 字符串或 input_refs 文本文件）。'
        + 'type:"compute" 子节点 = L0 引擎确定性计算（零成本）——可带 compute:{"ops":[{"op":"count"|"sum"|"avg"|"min"|"max"|"median"|"percentile"|"mode"|"count_distinct"|"top"|"group_by"|"percentage"|"char_count"|"word_count"|"line_count"|"term_frequency"}]}（缺省按 goal 推断）；统计/计数类子任务建议拆成"提取(executor, records 契约) + compute"对，计数必定性。'
        + 'l0:"能力id/名称"（可选）——L0 能力库（AI 生成积累）先查后建：id/关键词命中 → 引擎零成本执行；缺失且 auto_l0!==false → 最强模型生成→完整校验→入库→执行（cortex_l0 管理）。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', required: true },
        parent_id: { type: 'string', description: '父节点 id（缺省根节点 T0）' },
        replace: { type: 'boolean', description: 'true 时替换父节点现有子节点（标记 replaced 后重建，重规划），缺省 false 追加' },
        auto: { type: 'boolean', description: 'true 且不传 children → 由规划子 Agent（最强模型：配置 strongestModel 否则当前最强）自动生成拆解方案（source=plan-agent；失败明确报错回退人工）' },
        children: {
          type: 'array', items: { type: 'json' },
          description: '子节点数组：[{goal, task_type, capability[], output_schema, quality_target?, tool_allow?, depends_on?, type?}]；auto:true 时可省略（规划子 Agent 生成）'
        }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `✓ ${value.parentId ?? 'T0'} 已拆解为 ${value.count} 个子节点:`,
          ...value.created.map((n) => `  ${n.id} [${n.taskType}${n.capabilities?.length ? `｜${n.capabilities.join('/')}` : ''}] ${n.status} ← ${String(n.goal).slice(0, 50)}`),
          value.granularity && value.granularity.recommendation === 'direct'
            ? `⚠ 粒度警告（拆了更贵）: ${value.granularity.note}`
            : value.granularity && value.granularity.note ? `粒度: ${value.granularity.note}` : ''
        ].filter(Boolean).join('\n'))
      },
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        const r = service.decompose({ ...args, parent: exec.agent })
        return r
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 拆解 ${args.parent_id ?? 'T0'} → ${args.children?.length ?? 0} 节点${args.replace ? '（重规划替换）' : ''}`, kind: 'other', rawInput: { task_id: args.task_id, parent_id: args.parent_id } })
    }),

    defineTool({
      name: 'cortex_execute',
      description: [
        '执行叶子节点：动态路由器为每个节点选模型（候选过滤→效用评分→MQC 升级门槛，'
        + '支持 costFirst/balanced/qualityFirst 三种模式与 multi_vote 多模型一致性），'
        + '然后以子智能体执行（结构化输出 schema + Gate0 确定性校验 + Gate1 自检），'
        + '精确记账（token 成本/延迟），命中缓存直接回放（L1 精确 / L2 语义近重复 / L3 跨任务）。'
        + 'repeat_vote：敏感节点（规划/数值统计/视觉/关键评测）弱模型多次执行→投票汇总；mode 缺省自动推断（高价值→qualityFirst）。'
        + '统计节点（统计/计数/比例/词频等）自动转为"提取（模型投票、早停）+ 引擎确定性计算"：模型只输出 records，count/聚合由 L0 引擎计算（零成本、可重放、无计数漂移）；type=compute 节点由引擎直接执行（compute.ops 规格，缺省按 goal 推断）。',
        + '媒体输入：mediaPolicy(auto|reject|pass_through) 控制图片/音频/视频——auto 强制 agent（read_image/MCP），reject 明确拒绝诊断；产出物走顶层 artifacts 契约（引擎魔数校验）。',
        '可选 evaluate: gate2（小模型评估器输出 7 维评分）。执行失败自动记录失败原因，由 cortex_recover 恢复。',
        'recursive: true 时同样支持 evaluate/multi_vote（递归链 Gate2/一致性投票与手动批执行一致）；',
        '聚合节点按节点 output_schema + Gate0 汇总（违规降级保留子结果）；重规划 replace 受 maxReplan 上限保护。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', required: true },
        node_id: { type: 'string', description: '单个节点 id（与 node_ids 二选一）' },
        node_ids: { type: 'array', items: { type: 'string' }, description: '批量节点 id' },
        recursive: { type: 'boolean', description: 'true 时忽略 node_ids，自动调度任务树：就绪叶子执行 + 子节点全部完成后聚合节点汇总（递归任务调用）' },
        mode: { type: 'string', enum: ['costFirst', 'balanced', 'qualityFirst'], description: '路由模式（缺省 balanced）' },
        multi_vote: { type: 'integer', description: '多模型一致性投票数（≥2 时对同一节点用多个模型并行执行）' },
        max_parallel: { type: 'integer', description: '节点并行执行上限（1-8，缺省 4）——队列式分发：不超过并发量逐个领取，防止子模型/子智能体上下文与资源过载' },
        force_models: { type: 'array', items: { type: 'string' }, description: '强制使用的模型 id 列表（跳过路由评分，第一个可用者为执行模型；如 ["Qwen3.8-9B-GGUF"]）——调试/指定本地模型的确定性通路' },
        evaluate: { type: 'string', enum: ['none', 'gate2'], description: '是否启用 Gate2 轻量评估器（缺省 none）' },
        repeat_vote: { type: 'integer', description: '敏感节点（规划/统计/视觉/评测）同一模型多轮执行后投票汇总（2-5；缺省 -1=自动按配置，M/S 档且 config.sensibleVotes>1 时生效）' },
        max_delegations: { type: 'integer', description: '软缺陷纠偏上限：单目标（叶子节点）最多委派次数（含首次；缺省 3）——子代理有能力但结果不足时先同模型纠偏、再换更优模型，超过则升级 A；硬失败（无能力/异常）仍走类型恢复不受此限' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `执行结果（${value.results.length} 节点）:`,
          ...value.results.map((r) => {
            // 防御：聚合节点/失败兜底路径可能无 decision（如模型不可用直接拼接子结果）——渲染不崩溃
            const d = r.decision ?? {}
            return [
              `  ${r.nodeId} → ${r.status}${r.fromCache ? '（缓存命中）' : ''}`,
              `    模型: ${d.chosen ?? 'tool'} [${d.tier ?? '-'}] score=${d.score ?? '-'} (${
                d.reason ?? ''})`,
              `    成本: $${r.cost ?? 0}｜延迟: ${r.latencyMs ?? 0}ms｜usage: ${JSON.stringify(r.usage ?? {})}`,
              r.quality ? `    质量: ${r.quality.overall}（${JSON.stringify(r.quality.hardFails)}）` : '',
              r.fallbackUsed ? '    ⚠ agent 子智能体输出降级为单轮 chat（模型无 function-calling 或宿主结构管道未产出；结果仍经 Gate0/自检）' : '',
              // Gate1 自检证据上屏：A 验收时必须以自检的缺失项/低置信度为线索（防"空结果假成功"）
              r.selfCheck ? `    自检: confidence=${r.selfCheck.confidence ?? '-'}｜completed=${(r.selfCheck.completed?.length ?? 0)}｜missing=${(r.selfCheck.missing?.length ?? 0)}${r.selfCheck.missing?.length ? `（${r.selfCheck.missing.join('; ').slice(0, 200)}）` : ''}` : '',
              r.artifacts && Array.isArray(r.artifacts) && r.artifacts.length > 0
                ? `    产物: ${r.artifacts.map((a) => `${a.path}${a.ok ? '' : '（FAIL:' + a.reason + '）'} (${a.detectedMime ?? '-'} / ${a.bytes ?? '-'}B)`).join('; ')}`
                : ''
            ].filter(Boolean).join('\n')
          }),
          value.stop ? `⚠ 停止条件: ${value.stop.code} ${value.stop.reason}` : ''
        ].filter(Boolean).join('\n'))
      },
      timeoutMs: 600000,
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        return args.recursive === true
          ? service.executeTree(args.task_id, exec.agent, { ...args, signal: exec.signal })
          : service.execute({ ...args, signal: exec.signal, parent: exec.agent }, exec.agent)
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 执行 ${args.node_ids?.length ?? 1} 节点`, kind: 'other', rawInput: { task_id: args.task_id, node_ids: args.node_ids } })
    }),

    defineTool({
      name: 'cortex_review',
      description: [
        '批量监督（Gate3）：一次验收多个节点的执行结果。主模型（你）需要给出每个节点的机器可执行决策：',
        '{node_id, status: complete|incomplete|failed|ambiguous, reason_code, missing_items[], '
        + 'next_action: accept|retry|switch|decompose|escalate, recommended_depth?, confidence}。',
        '可选：每节点附带 7 维质量评分 dims {correctness,completeness,instruction_following,consistency,groundedness,format_validity,safety}（0-1）——提供后将回写模型维度画像（各能力质量得分）。',
        '引擎记录决策、更新节点状态；全部 accept 时任务标记成功。'
        + 'auto: true 且不传 decisions → 自动验收：常规节点阈值自动 accept；异常/高敏感节点由评审子 Agent（最强模型）生成决策（source=auto/review-agent）。'
      + '红队复核（默认开）：对将被接受的高影响节点（S/M 敏感或 risk≥0.5 或质量要求≥0.9）用对抗性模型质证；命中实质缺陷则降级 retry 交软纠偏循环（red_team:false 可关，config.redTeamVerify 可全局关）。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', required: true },
        decisions: {
          type: 'array', items: { type: 'json' },
          description: '决策数组（见工具描述的结构）；auto: true 时可省略'
        },
        auto: { type: 'boolean', description: 'true 且无 decisions → 引擎自动验收（阈值自动 + 评审子 Agent 兜底）' },
        red_team: { type: 'boolean', description: '红队复核开关（缺省 true）：对将被接受的高影响节点做对抗性质证，命中降级 retry' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `✓ 已记录 ${value.recorded} 条验收决策（任务 ${value.task_id}）:`,
          ...value.decisions.map((d) => {
            // Gate3 决策附验收上下文（引擎回填）：节点目标/质量/Gate1 自检——批量验收不依赖回读执行过程
            const sc = d.node_selfcheck ?? null
            const scTxt = sc
              ? `自检 confidence=${sc.confidence ?? '-'} 完成=${(Array.isArray(sc.completed) ? sc.completed.length : 0)} 缺失=${(Array.isArray(sc.missing) ? sc.missing.length : 0)}${Array.isArray(sc.missing) && sc.missing.length ? ` (${sc.missing.join('; ').slice(0, 120)})` : ''}`
              : ''
            return [
              `  ${d.nodeId}: ${d.status} → ${d.next_action}${d.reason_code ? ` (${d.reason_code})` : ''}`,
              `    ${String(d.node_goal ?? '').slice(0, 80)}` + (d.node_status ? `｜状态 ${d.node_status}` : '') + (d.node_quality != null ? `｜质量 ${typeof d.node_quality === 'number' ? d.node_quality.toFixed(3) : d.node_quality}` : '') + (d.node_model ? `｜模型 ${d.node_model}` : ''),
              scTxt ? `    ${scTxt}` : '',
              d.redTeam ? `    ⚖ 红队 ${d.redTeam.verdict}${d.redTeam.model ? ` (${d.redTeam.model})` : ''}${typeof d.redTeam.count === 'number' ? ` ${d.redTeam.count} 项` : ''}` : ''
            ].filter(Boolean).join('\n')
          })
        ].join('\n'))
      },
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        return service.review({ ...args, parent: exec.agent })
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 批量验收 ${args.decisions?.length ?? 0} 节点`, kind: 'other', rawInput: { task_id: args.task_id } })
    }),

    defineTool({
      name: 'cortex_recover',
      description: [
        '恢复引擎：对失败节点执行恢复决策树（失败原因标准化分类 → 重试/切换/修正/拆分/升级/人工 + 失败模式表优先路径）。',
        '引擎会返回建议动作与指令：retry/switch/attempt_upgrade 类 → 你按指令重新 cortex_execute；'
        + 'decompose → 你继续拆解；escalate → 你深度介入；human → 标记人工审核。失败模式学习自动更新。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', required: true },
        node_id: { type: 'string', description: '失败节点 id（缺省取任务首个失败节点）' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `恢复决策: ${value.nodeId ?? '-'} ${value.failureType ?? '-'} → ${value.action}`,
          value.instruction ? `指令: ${value.instruction}` : '',
          value.soft?.correction ? `软缺陷纠偏: 第 ${value.soft.index ?? '?'} 次 / 已用 ${value.soft.delegations}/${value.soft.max}` : ''
        ].filter(Boolean).join('\n'))
      },
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        return service.recover({ ...args, parent: exec.agent }, exec.agent)
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 恢复 ${args.node_id ?? '首个失败节点'}`, kind: 'other', rawInput: { task_id: args.task_id } })
    }),

    defineTool({
      name: 'cortex_policy',
      description: [
        '策略沉淀：把一次成功任务的指纹、分解模式、节点策略（模型/质量/预算）、恢复策略写入策略库；',
        '同指纹策略自动合并版本并累加样本量。此后同类任务可直接复用（cortex_strategy_match 命中）。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', required: true },
        note: { type: 'string', description: '备注/标签（逗号分隔），便于人工筛选' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock(`策略已沉淀: ${value.policyId} v${value.version}（样本 ${value.sampleSize}，置信度 ${value.confidence}）`)
      },
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        return service.settlePolicy({ ...args, parent: exec.agent })
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 策略沉淀 ${args.task_id}`, kind: 'other', rawInput: { task_id: args.task_id } })
    }),

    defineTool({
      name: 'cortex_report',
      description: [
        'Cortex KPI 报表：主模型成本（主模型调用次数/Task、主模型成本占比）、监督杠杆（Completed Subtasks / 主模型调用）、'
        + '成本（Cost/Task、vs 直接 A 节省率）、策略复用率、质量（任务成功率/最终质量）、模型使用分布与升级率。'
        + '新增：节点自治率（autonomyRate）、S 档成本占比（cost.sShare）、投票/引擎计算统计（voting：repeat 轮次成本/引擎计算数/估算节省）。'
        + '当用户询问编排效率/成本收益/监督杠杆时使用；task_id 缺省返回全局汇总。'
      ].join(''),
      parameters: {
        task_id: { type: 'string', description: '指定任务；缺省全局汇总' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock(renderKpi(value))
      },
      execute: async (args, exec) => {
        return service.report(args, exec.agent)
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex KPI 报表 ${args.task_id ?? '全局'}`, kind: 'other', rawInput: args })
    }),

    defineTool({
      name: 'cortex_evaluate',
      description: [
        '模型评测中心：对评测用例集（cases: [{input, goal?, task_type?, capability?, expected?, output_schema?}]）',
        '用指定模型集（缺省全部 active 非 L0 模型）逐例执行并评估 7 维质量（Gate0 + 自检 + 评判模型 + Rule First 确定性比对），',
        '统计每模型质量/成功率/成本/延迟，回写模型画像（profiles/defaultQuality/successRate）与',
        '**各维度能力画像**（模型 × 任务类型 × 能力 × 7 维：correctness/completeness/instruction_following/',
        'consistency/groundedness/format_validity/safety，EMA 持久化跨重启恢复，路由评分缺省回退维度均值），',
        '返回模型对比报告（含性价比）。当用户询问"哪个模型更适合某类任务"或需要校准路由画像时使用。',
        '用例来源：①显式传 cases（对话自定义评测）；②use_saved=true 用页面保存的用户用例集；',
        '③两者皆无时用内置默认用例集。页面"评测中心"tab 可增删用例并一键运行（真实后台执行，结果含各维度展示）。'
      ].join(''),
      parameters: {
        cases: {
          type: 'array', items: { type: 'json' },
          description: '评测用例集：[{input, goal?, task_type?, capability?, expected?, output_schema?}]；缺省用默认/页面保存用例'
        },
        use_saved: { type: 'boolean', description: 'true 时优先使用页面保存的用户评测用例集（cortex_eval_cases 管理）' },
        models: { type: 'array', items: { type: 'string' }, description: '参评模型 id 列表；缺省全部 active 模型' },
        task_type: { type: 'string', description: '任务类型（缺省 general，画像回写键）' },
        domain: { type: 'string', description: '领域（缺省空；例 legal/finance/engineering）——回写领域维度画像（需求 4.12：模型×领域×任务类型），用例单领域时自动继承' },
        quality_target: { type: 'number', description: '质量目标（缺省 0.8）' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `评测运行 ${value.runId}（${value.taskType}，${value.cases} 用例）:`,
          ...value.models.map((m) => [
            `  ${m.modelId} [${m.tier}] 质量 ${m.avgQuality}｜成功率 ${m.successRate}｜成本 $${m.avgCost}｜延迟 ${m.avgLatencyMs}ms｜画像回写: ${JSON.stringify(m.updated)}`,
            m.valueScore != null ? `    性价比(综合价值): ${m.valueScore}` : '',
            m.dims ? `    各维度: ${JSON.stringify(m.dims)}` : '',
            m.capStats && Object.keys(m.capStats).length > 0 ? `    能力矩阵: ${JSON.stringify(m.capStats)}` : ''
          ].filter(Boolean).join('\n')),
          value.pareto && value.pareto.length > 0 ? `Pareto 前沿（质量↑/成本↓非支配）: ${value.pareto.join(', ')}` : ''
        ].join('\n'))
      },
      timeoutMs: 1200000,
      execute: async (args, exec) => {
        return service.evaluate({ ...args, signal: exec.signal }, exec.agent)
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 模型评测 ${args.cases?.length ?? 0} 用例`, kind: 'other', rawInput: { cases: args.cases, models: args.models } })
    }),

    defineTool({
      name: 'cortex_eval_cases',
      description: [
        '评测用例库管理：查看/添加/删除用户评测用例（页面"评测中心"tab 同步显示，持久化在 stateDir/eval_cases.json）。',
        'actions: list（默认+用户用例全量）/ add（{input, goal?, task_type?, capability?, expected?, output_schema?}）/',
        'remove（{id}）。运行评测用 cortex_evaluate（use_saved=true 复用此用例集）。'
      ].join(''),
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'add', 'remove'], description: '操作：list/add/remove' },
        input: { type: 'string', description: 'input（add）：评测用例输入' },
        goal: { type: 'string', description: 'goal（add）：用例目标（可选，缺省取 input 前 80 字）' },
        task_type: { type: 'string', description: 'task_type（add）：任务类型（缺省 general，画像回写键）' },
        capability: { type: 'array', items: { type: 'string' }, description: 'capability（add）：能力标签（缺省 general）' },
        expected: { type: 'json', description: 'expected（add）：预期输出（可选，展示用）' },
        output_schema: { type: 'json', description: 'output_schema（add）：输出契约（可选，缺省开放）' },
        id: { type: 'string', description: 'id（remove）：要删除的用例 id' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          // evalCasesApi('list') 返回 {ok, cases, userCases, defaultCases} 无 total 字段——
          // 用 userCases 长度（此前 value.total 恒 undefined → 渲染"用户 undefined 条"）
          const lines = [`✓ 评测用例库（用户 ${value.userCases?.length ?? 0} 条）`]
          for (const c of (value.cases ?? [])) {
            lines.push(`  ${c.id} [${(c.capability ?? ['general']).join('/')}] ${String(c.goal ?? c.input ?? '').slice(0, 60)}`)
          }
          return textBlock(lines)
        }
      },
      execute: async (args, exec) => service.evalCasesApi(args.action, args),
      presentCall: (args) => ({ card: 'generic', title: `Cortex 评测用例 ${args.action}`, kind: 'other', rawInput: args })
    }),

    defineTool({
      name: 'cortex_capabilities',
      description: [
        '能力目录管理：查看/追加能力（细分能力或各领域能力，如"医学诊断""合同审查"）。',
        '**只增不改不删**（历史任务/画像引用保护）：actions: list（内置+自定义全量）/ add（{name, description?}）。',
        '自定义能力持久化在 stateDir/custom_capabilities.json，页面"评测中心"tab 同步显示。'
      ].join(''),
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'add'], description: '操作：list/add' },
        name: { type: 'string', description: 'name（add）：能力名（≤48 字符；重复添加幂等）' },
        description: { type: 'string', description: 'description（add）：能力说明（可选）' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          const lines = [`✓ 能力目录（内置 ${value.builtin?.length ?? 0} + 自定义 ${value.custom?.length ?? 0}）`]
          for (const c of (value.capabilities ?? [])) lines.push(`  · ${c}`)
          return textBlock(lines)
        }
      },
      execute: async (args, exec) => service.capabilityApi(args.action, args),
      presentCall: (args) => ({ card: 'generic', title: `Cortex 能力目录 ${args.action}`, kind: 'other', rawInput: args })
    }),


    defineTool({
      name: 'cortex_l0',
      description: [
        'L0 能力库：AI 生成的确定性工具函数——运行时积累（持久化跨重启）、执行时先查后建、版本演进。',
        'actions: list（全量+摘要）/ show {id} / add {name, code, description?, keywords?, sampleInput?, sampleOutput?} /'
        + ' remove {id} / generate {goal?, input?, output_schema?}（最强模型生成纯 JS 函数 → 完整校验（禁词/超时/确定性/样例/schema）→ 入库）'
        + ' / run {id, input}（试运行）。未验证代码绝不执行/入库；失败连续 N 次自动禁用（劣质不积累）。'
      ].join(''),
      parameters: {
        action: { type: 'string', required: true, enum: ['list', 'show', 'add', 'remove', 'generate', 'run'], description: '操作' },
        id: { type: 'string', description: 'id（show/remove/run）' },
        name: { type: 'string', description: 'name（add）：能力名' },
        code: { type: 'string', description: 'code（add）：纯函数源码 function run(input){...}' },
        description: { type: 'string', description: 'description（add，可选）' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'keywords（add，可选）——执行时先查 L0 的关键词匹配' },
        sampleInput: { type: 'json', description: 'sampleInput（add/generate 校验用样例输入）' },
        sampleOutput: { type: 'json', description: 'sampleOutput（add：样例期望输出——提供则强制校验）' },
        output_schema: { type: 'json', description: 'output_schema（add/generate：输出契约校验）' },
        goal: { type: 'string', description: 'goal（generate）：目标描述（生成依据）' },
        input: { type: 'json', description: 'input（generate/run）：输入样例/试运行输入' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.action === 'list') {
            const lines = ['✓ L0 能力库（' + (value.summary?.capabilities ?? 0) + ' 个活动 / 累计 ' + (value.summary?.uses ?? 0) + ' 次使用 / 估算节省 $' + (value.summary?.savedCost ?? 0) + '）']
            for (const c of value.capabilities ?? []) lines.push('  · ' + c.id + '（v' + (c.version ?? 1) + '，' + (c.uses ?? 0) + ' 次）' + (c.disabled ? ' [disabled]' : '') + ' — ' + String(c.name ?? ''))
            return textBlock(lines)
          }
          if (value.action === 'run') return textBlock(['✓ L0 试运行 ' + (value.capability?.id ?? '') + ':', json(value.output)])
          if (value.action === 'show') return textBlock([json(value.capability)])
          return textBlock([value.capability ? ('✓ ' + (value.capability.id ?? '') + '（v' + (value.capability.version ?? 1) + '）' + (value.validated ? ' 已验证' : '')) : ('✓ ' + value.action)])
        }
      },
      execute: async (args, exec) => {
        const result = await service.l0Api(args.action, { ...args, parent: exec.agent })
        return { ...result, action: args.action }
      },
      presentCall: (args) => ({ card: 'generic', title: 'Cortex L0 能力库 ' + args.action, kind: 'other', rawInput: args })
    }),

    defineTool({
      name: 'cortex_models',
      description: [
        '模型注册表与能力画像：查看各模型 tier/能力/单价/延迟/成功率/质量画像，以及路由评分明细（可经 price/clear_price 设置或清除模型单价；优先级：模型/提供方权威价 > 用户设置 > 默认价）。'
        + '当用户询问"哪个模型适合什么任务"或需要评估模型选择时使用。'
      ].join(''),
      parameters: {
        task_type: { type: 'string', description: '按任务类型筛选质量画像' },
        capability: { type: 'string', description: '按能力筛选' },
        reset: { type: 'boolean', description: 'true 时重置全部模型评测回写（清除 profile_overrides，恢复静态基准画像，便于重新对比评测）' },
        model: { type: 'string', description: '启停目标模型 id（配合 enabled）' },
        enabled: { type: 'boolean', description: 'true/false 启停指定模型（注册表含 enable/disable 管理）' },
        refresh: { type: 'boolean', description: 'true 时触发动态模型发现刷新（新注册 provider 模型入注册表）' },
        price: { type: 'object', description: '设置模型单价（US$/1K）：{inputPer1k, outputPer1k, cachedPer1k?}——优先级：模型/提供方权威价 > 用户设置 > 默认价', additionalProperties: false, properties: { inputPer1k: { type: 'number' }, outputPer1k: { type: 'number' }, cachedPer1k: { type: 'number' } } },
        clear_price: { type: 'boolean', description: 'true 时清除该模型的价格覆盖，恢复默认价' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.resetResult) {
            return textBlock([
              `✓ 模型评测回写已重置（${value.resetResult.models.length} 个模型恢复静态基准画像）`,
              `重置前: ${JSON.stringify(value.resetResult.before.map((m) => `${m.id}[successRate=${m.successRate}]`))}`,
              `之后请用 cortex_evaluate 重新评测对比。`
            ].join('\n'))
          }
          // 启停/刷新分支回显（此前 {set/discovered, models:[]} 走空数组渲染 → 工具结果全空白）
          if (value.set) return textBlock([`✓ 模型 ${value.set.modelId} 已${value.set.enabled ? '启用' : '禁用'}`])
          if (value.price) {
            const p = value.price.price ?? {}
            const src = value.price.priceSource === 'user' ? '用户设置' : value.price.priceSource === 'provider' ? '模型/提供方权威' : '默认'
            const detail = value.price.overridden
              ? `✓ 模型 ${value.price.modelId} 单价已设置: 输入 $${p.inputPer1k ?? 0}/输出 $${p.outputPer1k ?? 0}${p.cachedPer1k != null ? `/缓存 $${p.cachedPer1k}` : ''} per 1K（来源 ${src}）`
              : `✓ 模型 ${value.price.modelId} 单价覆盖已清除（当前 $${p.inputPer1k ?? 0}/$${p.outputPer1k ?? 0} per 1K，来源 ${src}）`
            return textBlock([detail])
          }
          if (typeof value.discovered === 'number') return textBlock([`✓ 动态发现刷新：${value.discovered} 个模型`])
          return textBlock([
            ...value.models.map((m) => [
              `${m.id} [${m.tier}] (${m.status})`,
              `  能力: ${(m.capabilities ?? []).join('/')}`,
              `  单价: $${m.price?.inputPer1k ?? 0}/${
                m.price?.outputPer1k ?? 0} per 1K${m.priceSource === 'user' ? ' (user-set)' : m.priceSource === 'provider' ? ' (provider)' : ''}｜P95 ${m.latencyP95Ms ?? '-'}ms｜成功率 ${m.successRate ?? '-'}`,
              `  质量画像: ${JSON.stringify(m.profiles ?? { default: m.defaultQuality })}`,
              m.domain_profiles && Object.keys(m.domain_profiles).length > 0
                ? `  领域画像（模型×领域×任务类型 EMA）: ${JSON.stringify(m.domain_profiles).slice(0, 600)}`
                : '',
              m.dimsByCap && Object.keys(m.dimsByCap).length > 0
                ? `  各维度能力（cortex_evaluate 实测 EMA）: ${JSON.stringify(m.dimsByCap).slice(0, 800)}`
                : '',
              m.drift ? `  漂移监测（vs 静态基线）: ${JSON.stringify(m.drift).slice(0, 400)}` : ''
            ].join('\n')),
            ...value.ranked && value.ranked.length > 0 ? [
              '',
              `路由评分明细（task_type=${value.task_type}）:`,
              ...value.ranked.map((r) => `  ${r.model} [${r.tier}] score=${r.score} Q=${r.quality} S=${r.successRate} 成本 $${r.costPerCall}/次 P95=${r.latencyP95Ms}ms`)
            ] : []
          ].join('\n\n'))
        }
      },
      execute: async (args) => {
        if (args.reset === true) {
          const resetResult = service.resetModelProfiles()
          return { resetResult, models: [] }
        }
        if (args.enabled === true || args.enabled === false) {
          // 启停管理端点（README 声称"enable/disable management"——此前仅 UI 有入口）
          if (!args.model) throw new Error('cortex_models 启停需指定 model=<id>')
          return { set: service.setModelEnabled(args.model, args.enabled === true), models: [] }
        }
        if (args.price !== undefined || args.clear_price === true) {
          if (!args.model) throw new Error('cortex_models 设置单价需指定 model=<id>')
          return { price: service.setModelPrice(args.model, args.price, args.clear_price === true), models: [] }
        }
        if (args.refresh === true) {
          // 动态发现刷新入口（原来仅装载时一次）
          const discovered = await service.discoverModels()
          return { discovered: discovered.length, models: [] }
        }
        let models = service.models
        if (args.capability) models = models.filter((m) => (m.capabilities ?? []).includes(args.capability))
        let ranked = null
        // 路由评分明细：给定任务类型/能力时给出候选模型的效用评分（与路由一致的决策依据，供"选型"判断）
        if (args.task_type) {
          const env = { mode: service.config.routingMode, mqcThreshold: service.config.mqcThreshold }
          const r = service.routeExplain(models, [{ nodeId: 'n', taskType: args.task_type, capabilities: args.capability ? [args.capability] : ['general'], risk: 0.5, expected_output_tokens: 2000 }], env)
          ranked = r.rankedByNode?.n ?? []
        }
        return {
          models: models.map((m) => ({
            ...m,
            profiles: args.task_type ? m.profiles?.[args.task_type] ?? m.defaultQuality : m.profiles,
            // 漂移监测快照（质量/成功率 vs 静态基线；路由评分自动惩罚，供重新评测触发）
            drift: driftOf(m, args.task_type)
          })),
          task_type: args.task_type ?? null,
          ...ranked ? { ranked } : {}
        }
      },
      presentCall: () => ({ card: 'generic', title: 'Cortex 模型注册表', kind: 'other', rawInput: {} })
    })
  ]
}

/** KPI 渲染（report 工具内部使用）。 */
function renderKpi(value) {
  if (value.task) {
    const k = value.task
    return [
      `任务 ${k.taskId}（${k.status}）`,
      `成本: $${k.cost.total}（主模型 $${k.cost.a} / 占比 ${k.cost.aShare}）｜vs 直接主模型节省 ${k.cost.savingVsDirectA}（基线 $${k.cost.directABaseline}）`,
      k.aByKind && Object.keys(k.aByKind).length > 0 ? `  A 成本构成: ${Object.entries(k.aByKind).map(([kind, v]) => `${kind} ${v.calls}次/$${v.cost}`).join(' ｜ ')}` : '',
      typeof k.cost.savingVsDirectA === 'number' && k.cost.savingVsDirectA < 0 ? `  ⚠ 编排开销 > 直接执行（${(k.cost.savingVsDirectA * 100).toFixed(0)}%）——极小任务建议主模型直接完成，或按会话归因偏大` : '',
      `主模型调用: ${k.aCalls}｜监督杠杆: ${k.supervisorLeverage} subtask/主模型调用`,
      `质量: 最终 ${k.quality.final ?? '-'}｜任务成功率 ${k.quality.taskSuccessRate}｜致命错误率 ${k.errors?.rate ?? '-'}（${k.errors?.critical ?? 0}）`,
      `模型: ${JSON.stringify(k.models.tierUsage)}｜升级率 ${k.models.upgradeRate}｜回退率 ${k.models.fallbackRate}`,
      k.recovery ? `恢复: 软纠偏 ${k.recovery.softCorrections} 次（成功 ${k.recovery.softSucceeded}／封顶 ${k.recovery.softCapped}）｜硬升级 ${k.recovery.upgrades}` : '',
      // §7.1 策略/模型 KPI——收敛率/平均树深/缓存命中率
      `策略效率: 收敛 ${k.convergence?.rate ?? '-'}（${k.convergence?.settled ?? 0}/${k.convergence?.leaves ?? 0} 叶子终态）｜树深 ${k.tree?.avgDepth ?? '-'}（最大 ${k.tree?.maxDepth ?? '-'}）｜缓存命中 ${k.cache?.hitRate ?? '-'}（${k.cache?.hits ?? 0}/${k.cache?.attempts ?? 0}）`,
      `节点: ${k.nodes.completed}/${k.nodes.total} 完成${k.nodes.failed > 0 ? `（${k.nodes.failed} 失败）` : ''}`
    ].join('\n')
  }
  const g = value.global
  return [
    `Cortex 全局 KPI`,
    `任务: ${g.tasks.completed}/${g.tasks.total} 成功｜策略 ${g.strategy.policies} 条｜失败模式 ${g.strategy.failurePatterns} 条`,
    `成本: $${g.cost.total}（主模型 $${g.cost.a} / 占比 ${g.cost.aShare}）`,
    `主模型调用: ${g.aCalls}｜监督杠杆: ${g.supervisorLeverage} subtask/主模型调用`,
    g.aByKind && Object.keys(g.aByKind).length > 0 ? `A 成本构成: ${Object.entries(g.aByKind).map(([kind, v]) => `${kind} ${v.calls}次/$${v.cost}`).join(' ｜ ')}` : '',
    `策略复用率: ${g.strategy.policyReuseRate}｜模型决策 ${g.models.decisions} 次｜致命错误率 ${g.errors?.rate ?? '-'}（${g.errors?.critical ?? 0}）`,
    // §7.1 策略/模型 KPI（全局口径，与任务级同定义）
    `策略效率: 收敛 ${g.convergence?.rate ?? '-'}（${g.convergence?.settled ?? 0}/${g.convergence?.leaves ?? 0}）｜平均树深 ${g.tree?.avgDepth ?? '-'}｜缓存命中率 ${g.cache?.hitRate ?? '-'}（${g.cache?.hits ?? 0}/${g.cache?.attempts ?? 0}）`,
    // §7.1 全局模型使用 + §4.13 蒸馏集
    `模型: 分布 ${JSON.stringify(g.models?.tierUsage ?? {})}｜升级率 ${g.models?.upgradeRate ?? '-'}｜回退率 ${g.models?.fallbackRate ?? '-'}` + (g.distill ? `｜蒸馏集 ${g.distill.rows ?? 0} 行${g.distill.lastAt ? `（最近 ${g.distill.lastAt}）` : ''}` : '')
  ].join('\n')
}

/**
 * 注册全部智能体工具；返回注销函数。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {import('./service.js').CortexService} service
 */
export function registerAgentTools(ctx, service) {
  const disposers = []
  for (const definition of buildAgentTools(service)) {
    // 输出硬化（B1）：工具返回值经 jsonSafe 清洗后注册——动态发现模型缺 profiles 等字段
    // 被 `...m` 展开出 undefined 属性时宿主 isJsonValue 拒收（实机 "not lossless JSON" bug）；
    // 单点包装覆盖全部工具防复发（undefined 键删除/Date→ISO/NaN·Infinity·循环→null）
    const raw = definition.execute
    const safe = typeof raw === 'function'
      ? { ...definition, execute: async (args, exec) => jsonSafe(await raw(args, exec)) }
      : definition
    disposers.push(ctx.tools.register(safe))
  }
  return () => {
    for (const disposer of disposers.splice(0).reverse()) {
      try {
        disposer()
      } catch {
        /* 注销失败忽略 */
      }
    }
  }
}
