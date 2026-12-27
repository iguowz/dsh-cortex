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
  // 工具结果 text 必须始终是字符串：多行渲染此前直接传数组，宿主按原样持久化后，
  // DeepSeek Messages 序列化出 { type:'text', text:[...] }，服务端返回 422
  // "invalid type: sequence, expected a string"（整轮会话中断）。
  // 分支：字符串原样保留（绝大多数调用）；数组按行拼接（多行回执）；其余值稳定 JSON 化
  // （避免对象/数字等非法 text 再次触发协议类型错误）；null/undefined 归一为空串。
  const normalized = typeof text === 'string'
    ? text
    : Array.isArray(text)
      ? text.map((line) => (typeof line === 'string' ? line : json(line))).join('\n')
      : text === null || text === undefined
        ? ''
        : typeof text === 'object' ? json(text) : String(text)
  return [{ type: 'text', text: normalized }]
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
        `返回任务 id 与建议下一步；随后由你（主模型）拆解，执行交子模型（${service.config?.defaultExecutorModel ? `按任务所需能力自动匹配，兜底 ${service.config.defaultExecutorModel}` : '按任务所需能力自动匹配（无兜底——匹配不到直接报错）'}），`,
        '你负责后续验收与汇总。',
        '**组织模式由你按任务选择**（组织模式=部门时叠加探针归属/授权档/治理否决/冻结与账本；控制台已无全局开关）：'
        + 'organization_mode:"department"（安全/合规/法务/审计、需必查证据或可否决结论、多部门协同、高风险）｜'
        + '"standard"（常规任务，零额外开销）｜"auto"（引擎按**难度**判定：复杂度/规模/风险取大，难任务 → 部门，其余 → 标准）｜不填则用全局默认。'
        + '**显式声明优先于 auto**；决定会落在任务上（standard/department 是**任务属性**），返回 organizationMode{mode,source,reason,difficulty?}，中途可用 cortex_probe action:"mode" 改判。'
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
        input: { type: 'json', description: '任务输入/上下文摘要（executor 执行时可用）' },
        organization_mode: {
          type: 'string', enum: ['standard', 'department', 'auto'],
          description: '任务级组织模式（**由你按任务选择**）：department=叠加探针归属/授权档/治理否决（安全·合规·法务·审计·需必查证据或可否决结论·多部门协同·高风险）；standard=常规任务零额外开销；auto=引擎按难度判定（复杂度/规模/风险取大：难→部门，其余→标准）；缺省=全局默认。显式声明优先于 auto'
        }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          `✓ 任务已创建: ${value.taskId}`,
          // 组织模式决策回执（谁选的/为什么）：主模型据此确认自己选对了，必要时改判
          value.organizationMode
            ? `组织模式: ${value.organizationMode.mode === 'department' ? '部门（归属·授权·治理生效）' : '标准（零额外开销）'}｜来源 ${value.organizationMode.source === 'model' ? '主模型选择' : value.organizationMode.source === 'auto' ? '引擎按画像判定' : '全局默认'}${value.organizationMode.reason ? `｜${value.organizationMode.reason}` : ''}`
            : '',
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
        + '组织模式=部门时：子节点可显式给 probe（探针/部门 id）与 authority（授权档 P0–P4，缺省取探针默认并被上限钳制）；'
        + '未显式声明则按管辖范围确定性归属（任务类型 > 领域 > 能力 > 关键词 > 兜底），并自动应用探针策略（工具白名单只收紧、质量下限只取高、测试/安全/合规探针强制评估器复核）。'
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
        '聚合节点按节点 output_schema + Gate0 汇总（违规降级保留子结果）；重规划 replace 受 maxReplan 上限保护。',
        '组织模式=部门时：执行完成后由引擎做治理裁决（契约/硬门槛/探针必查证据/高风险人工确认）；'
        + '命中否决 → 该节点与其下游置 blocked_by_veto（fail-closed，任务停在明确状态），须先 cortex_probe action:"lift" 解除；'
        + '被冻结的节点拒绝执行（显式报错，不静默跳过）。'
        + '**工作流控制**：control:"pause|resume|terminate|isolate|unisolate"（隔离需配 node_id）——'
        + 'pause 只挡新执行（在飞跑完，可 resume）；terminate 取消在飞调用并摘除该任务排队项（节点保持原状态，不伪造成失败）；'
        + 'isolate 只取消指定节点的在飞调用与排队项（任务其余部分继续）。'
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
        max_delegations: { type: 'integer', description: '软缺陷纠偏上限：单目标（叶子节点）最多委派次数（含首次；缺省 3）——子代理有能力但结果不足时先同模型纠偏、再换更优模型，超过则升级 A；硬失败（无能力/异常）仍走类型恢复不受此限' },
        control: { type: 'string', enum: ['pause', 'resume', 'terminate', 'isolate', 'unisolate'], description: '工作流控制（阶段三）：暂停/恢复/终止任务，或隔离单节点调用链（isolate/unisolate 需配 node_id）；给出 control 时只做控制、不执行节点' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => textBlock([
          // 控制动作结果（control 分支）——渲染与执行结果区分，避免"0 节点"误导
          value.control ? `✓ 工作流控制 ${value.control.action}：任务 ${value.control.taskId} → ${value.control.status}${value.control.isolated?.length ? `（已隔离 ${value.control.isolated.join('、')}）` : ''}${value.control.cancelled ? `，取消排队 ${value.control.cancelled} 项` : ''}` : '',
          value.queue ? `队列: 在飞 ${value.queue.running}/${value.queue.globalLimit}｜等待 ${value.queue.waiting}｜利用率 ${value.queue.utilization}｜平均等待 ${value.queue.avgWaitMs}ms` : '',
          value.control ? '' : `执行结果（${value.results.length} 节点）:`,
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
          value.stop ? `⚠ 停止条件: ${value.stop.code} ${value.stop.reason}` : '',
          // 需人工回答：执行后若有待答问题，明确要求主模型向用户提问（否则用户只看到"节点被冻结"不知为何）
          value.interactions?.needsUser
            ? [
              `⚠ 需与用户交互 ${value.interactions.open} 项（${value.interactions.interactions.map((v) => v.kindLabel).join('、')}）：`,
              ...value.interactions.interactions.slice(0, 5).map((v) => `  · [${v.priority}] ${v.kindLabel}${v.nodeId ? `（${v.nodeId}）` : ''}：${v.question}\n    选项：${v.options.map((o) => o.label).join(' / ')}｜编号 ${v.id}`),
              '  请立即用 ask_user_question 向用户提出上述问题（合并为一次），按答复执行对应工具后用 cortex_probe action:"interaction-resolve" 关闭。'
            ].join('\n')
            : ''
        ].filter(Boolean).join('\n'))
      },
      timeoutMs: 600000,
      execute: async (args, exec) => {
        requireTaskId(service, args.task_id)
        // 工作流控制（阶段三）：给定 control 时只做控制，不执行节点（返回控制结果 + 队列快照）
        if (args.control) {
          const r = service.controlTask(args.task_id, {
            action: String(args.control), nodeId: args.node_id ?? null, by: 'supervisor', reason: args.reason
          })
          if (!r.ok) throw new Error(r.error)
          return { control: { ...r, action: String(args.control) }, queue: service.queueStats(), results: [] }
        }
        const out = args.recursive === true
          ? await service.executeTree(args.task_id, exec.agent, { ...args, signal: exec.signal })
          : await service.execute({ ...args, signal: exec.signal, parent: exec.agent }, exec.agent)
        // 人工介入回执：执行/治理过程中产生的"必须由人回答"的问题（待批/否决确认/仲裁/人工审核/预算）
        // 一并回给主模型——A 在环时由 A 用提问工具问用户；无人值守路径由 service 注入唤起（见 requireInteraction）
        return { ...out, interactions: service.interactionOverview(args.task_id) }
      },
      presentCall: (args) => ({ card: 'generic', title: args.control ? `Cortex 控制 ${args.control} ${args.task_id}` : `Cortex 执行 ${args.node_ids?.length ?? 1} 节点`, kind: 'other', rawInput: { task_id: args.task_id, node_ids: args.node_ids, control: args.control } })
    }),

    defineTool({
      name: 'cortex_review',
      description: [
        '批量监督（Gate3）：一次验收多个节点的执行结果。主模型（你）需要给出每个节点的机器可执行决策：',
        '{node_id, status: complete|incomplete|failed|ambiguous, reason_code, missing_items[], '
        + 'next_action: accept|retry|switch|decompose|escalate|veto, recommended_depth?, confidence}。'
        + 'next_action:"veto" = 验收否决（治理冻结该节点与其下游，fail-closed；须经 cortex_probe action:"lift" 解除）。',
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
        + '组织模式=部门时：被治理冻结（blocked_by_veto）的节点不会被自动恢复绕过——须先 cortex_probe action:"lift" 解除否决。'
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
        render: (_args, value) => textBlock(value?.skipped ? `未沉淀策略: ${value.reason ?? '任务未成功（仅 succeeded 可沉淀 active 策略）'}` : `策略已沉淀: ${value.policyId} v${value.version}（样本 ${value.sampleSize}，置信度 ${value.confidence}）`)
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
      name: 'cortex_probe',
      description: [
        '部门探针与治理（组织模式）：探针（部门/方面）注册表与管辖范围、子Agent 授权档、责任矩阵、治理账本。',
        '探针**不等于能力**：探针是组织单元（部门或独立方面），能力是技能标签，由探针按管辖范围拥有。',
        '组织模式是**任务属性**（由主模型在 cortex_start 按任务选择，或此处 action:"mode" 改判）：任务为 department 时归属/授权/治理生效；standard 时全部不介入（既有行为不变）。',
        'actions: list（探针总览+指标+账本）/ show {probe_id}（探针详情+活动责任+授权档）/ '
        + 'mode {mode: standard|department|auto, task_id?}（组织模式：带 task_id = 改**该任务**（改判即对未归属节点补齐归属并写账本）；不带 = 改全局默认；auto = 按**难度**判定（复杂度/规模/风险取大））/ '
        + 'add {name, aspect?, task_types?/domains?/capabilities?/keywords?}（自定义探针，管辖范围至少一项）/ '
        + 'enable|disable {probe_id}（启停，内置身份不可改）/ policy {probe_id, policy:{...}}（策略调整，只收紧方向由引擎保证）/ '
        + 'assign {task_id, node_id?, probe_id?}（显式归属，缺 probe_id 则按管辖范围自动归属）/ '
        + 'authority [{probe_id, model_id?, level?}]（查看/手工设定授权档 P0–P4，超探针上限自动钳制）/ '
        + 'authority-reset [{probe_id?, model_id?}]（治理维护：清除探针×模型的一致率/档位状态回到默认档，补记账本）/ '
        + 'ledger {probe_id?, task_id?, limit?}（治理账本+哈希链校验）/ verify（链完整性）/ '
        + 'ledger-purge {kinds?（缺省 mode）, reason?}（账本维护：按类别清除条目并**重建哈希链**，维护动作本身补记一条 purge 行——用于清理验证期痕迹/误记行）/ '
        + 'dispatch {task_id}（就绪节点优先级排序 + 跨部门聚合 + ROI 回报率）/ '
        + 'roi {task_id}（节点回报率排名：价值×成功率÷成本——跨部门组合排序的第二口径）/ '
        + 'intents [{probe_id?, task_id?, status?, limit?}]（**事件意图待办**：事件×订阅探针确定性派生"谁该做什么"，部门模式生效）/ '
        + 'intent-ack {id} / intent-resolve {id, note?}（认领/完成待办，均入账本）/ '
        + 'interactions [{task_id?, probe_id?, status?, limit?}]（**需人工回答的问题**：关键操作待批/否决确认/仲裁裁决/人工审核/预算用尽——返回问题、选项与建议动作，可原样用于向用户提问；跨模式生效）/ '
        + 'interaction-ack {id} / interaction-resolve {id, note?, answer?}（已问过/已按答复处理完，关闭该项并入账本）/ '
        + 'subscriptions（订阅矩阵：每个探针关心哪类事件、会派生什么动作）/ '
        + 'approve {request_id, note?}（批准挂起的关键操作：解除高风险任务否决、实际授予 P4 一票否决档）/ '
        + 'veto {task_id, node_id, reason}（显式否决：冻结该节点与下游，fail-closed；reason 必填）/ '
        + 'lift {task_id, node_id, reason}（解除否决：节点回失败交恢复链、下游回待执行；高风险任务需先 approve）。',
        '授权档 P0 观察 / P1 建议 / P2 执行（默认）/ P3 决策 / P4 否决——与模型档 L0–L3 不是同一维度。'
      ].join(''),
      parameters: {
        action: {
          type: 'string', required: true,
          enum: ['list', 'show', 'add', 'enable', 'disable', 'policy', 'assign', 'mode', 'authority', 'authority-reset', 'ledger', 'ledger-purge', 'verify', 'dispatch', 'roi', 'intents', 'intent-ack', 'intent-resolve', 'interactions', 'interaction-ack', 'interaction-resolve', 'subscriptions', 'approve', 'veto', 'lift', 'metrics'],
          description: '操作'
        },
        mode: { type: 'string', enum: ['standard', 'department', 'auto'], description: 'mode（mode）：目标组织模式；auto 需配 task_id（按该任务**难度**判定：复杂度/规模/风险取大，难→部门）' },
        id: { type: 'string', description: 'id（intent-ack/intent-resolve/interaction-ack/interaction-resolve）：待办或介入记录的 id（来自 intents/interactions 列表的编号）' },
        request_id: { type: 'string', description: 'request_id（approve）：挂起的关键操作请求 id（来自 veto/lift/authority 的待批返回或 intents 待办）' },
        note: { type: 'string', description: 'note（intent-resolve/approve）：处理说明（留痕）' },
        probe_id: { type: 'string', description: '探针 id（show/enable/disable/policy/assign/authority/ledger 过滤）' },
        name: { type: 'string', description: 'name（add）：探针/部门名' },
        aspect: { type: 'string', description: 'aspect（add）：职责说明' },
        task_types: { type: 'array', items: { type: 'string' }, description: 'task_types（add）：管辖任务类型' },
        domains: { type: 'array', items: { type: 'string' }, description: 'domains（add）：管辖领域' },
        capabilities: { type: 'array', items: { type: 'string' }, description: 'capabilities（add）：管辖能力（能力可被多个探针拥有）' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'keywords（add）：管辖关键词（目标/输入子串匹配）' },
        policy: { type: 'object', additionalProperties: true, description: 'policy：策略覆盖 {toolAllowCeiling?, qualityFloor?, forceGate2?, allowSelfAccept?, maxAuthority?, defaultAuthority?, requireKeys?}' },
        task_id: { type: 'string', description: 'task_id（assign/dispatch/veto/lift/ledger/metrics）' },
        node_id: { type: 'string', description: 'node_id（assign 目标节点；veto/lift 必填）' },
        model_id: { type: 'string', description: 'model_id（authority：授权档按探针 × 模型记录）' },
        level: { type: 'string', enum: ['P0', 'P1', 'P2', 'P3', 'P4'], description: 'level（authority 手工设定档位）' },
        reason: { type: 'string', description: 'reason（veto/lift）：否决或解除理由（留痕）' },
        limit: { type: 'integer', description: 'limit（ledger）：返回条数（缺省 50，上限 500）' }
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => {
          if (value.ok === false) return textBlock([`✗ ${value.error}`])
          const lines = []
          if (Array.isArray(value.probes)) {
            lines.push(`✓ 组织模式 ${value.mode}｜探针 ${value.activeProbeCount}/${value.probeCount} 启用｜节点归属 ${value.totals?.assigned ?? 0}（未归属 ${value.totals?.unassigned ?? 0}）`)
            lines.push(`  治理：放行 ${value.totals?.passes ?? 0}｜复核 ${value.totals?.reviews ?? 0}｜否决 ${value.totals?.vetoes ?? 0}｜冻结中 ${value.totals?.blocked ?? 0}｜人工需确认 ${value.totals?.humanRequired ?? 0}｜解除 ${value.totals?.lifts ?? 0}｜授权变更 ${value.totals?.authorityChanges ?? 0}`)
            lines.push(`  账本：${value.chain?.total ?? 0} 行｜链校验 ${value.chain?.ok ? '通过' : `异常（第 ${value.chain?.brokenAt} 行 ${value.chain?.reason}）`}`)
            for (const p of value.probes ?? []) {
              lines.push(`  · ${p.name}（${p.probeId}）${p.status === 'active' ? '' : '[停用]'} 节点 ${p.nodes}｜完成 ${p.completed}｜失败 ${p.failed}｜冻结 ${p.blocked}｜否决 ${p.vetoes}｜成本 $${p.cost}｜质量 ${p.quality ?? '-'}｜上限 ${p.maxAuthority}${p.canVeto ? '（可否决）' : ''}`)
            }
          }
          if (value.probe) {
            lines.push(`✓ ${value.probe.name}（${value.probe.id}）${value.probe.builtin ? '·内置' : '·自定义'}｜${value.probe.aspect}`)
            lines.push(`  管辖：任务类型 ${value.probe.scope.taskTypes.join('/') || '-'}｜领域 ${value.probe.scope.domains.join('/') || '-'}｜能力 ${value.probe.scope.capabilities.join('/') || '-'}`)
            lines.push(`  策略：质量下限 ${value.probe.policy.qualityFloor}｜工具上限 ${value.probe.policy.toolAllowCeiling.join('/')}｜授权上限 ${value.probe.policy.maxAuthority}${value.probe.policy.forceGate2 ? '｜强制复核' : ''}${value.probe.policy.canVeto ? '｜可否决' : ''}`)
            if (value.health) lines.push(`  指标：节点 ${value.health.nodes}｜完成 ${value.health.completed}｜失败 ${value.health.failed}｜冻结 ${value.health.blocked}｜成本 $${value.health.cost}｜质量 ${value.health.quality ?? '-'}`)
            const roles = (value.roles ?? []).filter((r) => r.role)
            if (roles.length > 0) lines.push(`  责任：${roles.map((r) => `${r.name}=${r.role}`).join('｜')}`)
            for (const a of value.authority ?? []) lines.push(`  授权档：${a.modelId ?? '（默认）'} → ${a.level}（一致率 ${a.arf ?? '-'}｜连续 ${a.streak}｜上限 ${a.ceiling}）`)
          }
          if (Array.isArray(value.authority) && !value.probe) {
            lines.push(`✓ 授权档（探针 × 模型，P0 观察 / P1 建议 / P2 执行 / P3 决策 / P4 否决）`)
            for (const a of value.authority) lines.push(`  · ${a.probeName}（${a.probeId}）× ${a.modelId ?? '（默认）'} → ${a.level}｜一致率 ${a.arf ?? '-'}｜连续达标 ${a.streak}｜样本 ${a.samples}｜上限 ${a.ceiling}`)
          }
          if (value.level) lines.push(`✓ 授权档已设定：${value.probeId} → ${value.level}${value.clamped ? `（超上限 ${value.ceiling}，已钳制）` : ''}`)
          if (value.removed != null && value.entry !== undefined) {
            lines.push(`✓ 治理维护：清理/重置 ${value.removed} 条${value.kept != null ? `（保留 ${value.kept} 条）` : ''}${value.chain ? `｜重建后链校验 ${value.chain.ok ? '通过' : '异常'}` : ''}`)
          }
          if (Array.isArray(value.ledger) && value.count != null) {
            // 账本由专门 action:ledger 展开（list 结果也带最近 50 行，避免刷屏——只列概要）
            lines.push(`✓ 治理账本 ${value.count} 行（链校验 ${value.chain?.ok ? '通过' : '异常'}）`)
            for (const g of value.ledger.slice(0, 20)) {
              const who = [g.nodeId, g.probeId].filter(Boolean).join(' · ')
              lines.push(`  · ${g.at} ${g.kind ?? 'verdict'} ${g.verdict ?? ''}${who ? ' ' + who : ''}${g.detail ? ` — ${String(g.detail).slice(0, 80)}` : ''}`)
            }
          }
          if (value.chain && !Array.isArray(value.ledger) && !Array.isArray(value.probes)) lines.push(`✓ 账本链校验：${value.chain.ok ? '通过' : `异常（第 ${value.chain.brokenAt} 行 ${value.chain.reason}）`}（${value.chain.total} 行）`)
          if (Array.isArray(value.order)) {
            lines.push(`✓ 派遣顺序（${value.order.length} 个就绪节点；含跨部门聚合与 ROI）`)
            for (const o of value.order.slice(0, 20)) lines.push(`  · ${o.nodeId}｜${o.probeId ?? '未归属'}｜象限 ${o.quadrant}｜优先级分 ${o.score}｜ROI ${o.roi ?? '-'}`)
            if ((value.excluded ?? []).length > 0) lines.push(`  范围门排除 ${value.excluded.length} 个：${value.excluded.map((e) => e.nodeId).join('、')}`)
          }
          if (Array.isArray(value.order) && value.roiView === true) {
            lines.push(`✓ 回报率排名（价值×成功率÷成本，共 ${value.order.length} 项）`)
            for (const o of value.order.slice(0, 20)) lines.push(`  · ${o.nodeId}｜${o.probeId ?? '未归属'}｜ROI ${o.roi}（价值 ${o.value} × 成功率 ${o.successRate} ÷ 成本 $${o.cost}）`)
          }
          if (Array.isArray(value.views)) {
            lines.push(`✓ 事件意图（待办 ${value.open}｜已认领 ${value.acked}｜已完成 ${value.resolved}）`)
            lines.push(`  优先级分布 P1×${value.byPriority?.P1 ?? 0} P2×${value.byPriority?.P2 ?? 0} P3×${value.byPriority?.P3 ?? 0}｜部门分布 ${Object.entries(value.byProbe ?? {}).map(([k, v]) => `${k}×${v}`).join(' ') || '-'}`)
            for (const v of value.views.slice(0, 20)) lines.push(`  · [${v.priority}] ${v.line}（${v.id}）`)
            if (value.views.length === 0) lines.push('  （无待办——事件触发或治理裁决后自动派生意图）')
          }
          if (value.intent) lines.push(`✓ 待办 ${value.intent.id} → ${value.intent.status}（${value.intent.handledBy ?? '-'}）`)
          if (Array.isArray(value.interactions) && value.needsUser != null) {
            // 需人工回答的问题（跨模式）：把"问什么 + 选项 + 建议动作"完整列出——
            // 主模型据此用提问工具问用户，答完按 interaction-resolve 关闭
            lines.push(`✓ 需人工回答 ${value.open} 项（P1×${value.byPriority?.P1 ?? 0} P2×${value.byPriority?.P2 ?? 0}${value.undelivered ? `｜未送达 ${value.undelivered}` : ''}）`)
            for (const v of value.interactions.slice(0, 20)) {
              lines.push(`  · [${v.priority}] ${v.kindLabel}${v.taskId ? `（${v.taskId}${v.nodeId ? '/' + v.nodeId : ''}）` : ''}：${v.question}`)
              if (v.options?.length) lines.push(`      选项：${v.options.map((o) => o.label).join(' / ')}——请用提问工具问用户`)
              lines.push(`      编号 ${v.id}${v.suggestedAction ? `｜答复后：${v.suggestedAction}` : ''}`)
            }
            if (value.interactions.length === 0) lines.push('  （无待答问题）')
          }
          if (value.interaction) lines.push(`✓ 介入 ${value.interaction.id} → ${value.interaction.status}（${value.interaction.handledBy ?? '-'}${value.interaction.answer ? `，答复 ${value.interaction.answer}` : ''}）`)
          if (Array.isArray(value.subscriptions)) {
            lines.push('✓ 探针订阅矩阵（关心的事件 → 派生动作）')
            for (const s of value.subscriptions) lines.push(`  · ${s.probeName}（${s.probeId}）${s.status === 'active' ? '' : '[停用]'}：${s.actions.map((a) => `${a.eventKind}→${a.action}`).join('｜') || '（未订阅）'}`)
          }
          if (value.approved === true) lines.push(`✓ 关键操作已批准并执行：${value.op}`)
          // 归属回执行（仅 assign 动作带 count；任务级模式改判也返回 assignments，但已由上面的模式行单独渲染）
          if (Array.isArray(value.assignments) && value.count != null) lines.push(`✓ 归属 ${value.count} 个节点：${value.assignments.map((a) => `${a.nodeId}→${a.probeName}(${a.authority})`).join('、')}`)
          if (value.frozen) lines.push(`✓ 否决已生效：冻结 ${value.frozen.length} 个节点（${value.frozen.join('、')}）——须 lift 解除后才可继续`)
          if (value.unfrozen) lines.push(`✓ 否决已解除（${value.by}）：解冻 ${value.unfrozen.length} 个下游节点，节点 ${value.nodeId} 交恢复链重做`)
          // 启停回执**只对 enable/disable 动作**渲染：policy/mode 等动作的负载同样带 probeId/status，
          // 此前按字段推断会把"策略已更新"渲染成"探针已停用"（实机踩中——误导且与真实状态相反）
          const probeAction = String(_args?.action ?? value.action ?? '')
          if (probeAction === 'enable' || probeAction === 'disable') {
            lines.push(`✓ 探针 ${value.probeId} 已${(value.status ?? (probeAction === 'enable' ? 'active' : 'paused')) === 'active' ? '启用' : '停用'}`)
          }

          // 策略更新回执（policy 动作：展示**本次真正改动的键**，而不是"启停"）。
          // 回执按入参构造：值 = 设置的键，null = 撤销该覆盖键（回到默认）——回执要能看出"撤销了什么"
          if (probeAction === 'policy' && value.policy) {
            const asked = (_args?.policy && typeof _args.policy === 'object') ? _args.policy : null
            const changed = asked
              ? Object.entries(asked).map(([k, v]) => (v === null ? `撤销 ${k}` : `${k}=${Array.isArray(v) ? v.join('/') : String(v)}`))
              : Object.entries(value.policy).filter(([, v]) => v != null).map(([k, v]) => `${k}=${Array.isArray(v) ? v.join('/') : String(v)}`)
            lines.push(`✓ 探针 ${value.probeId ?? value.probe?.id ?? '-'} 策略已更新：${changed.join(' · ') || '（无显式键）'}`)
          }
          // 组织模式改判回执（任务级 / 全局默认两种范围分开说清）
          if (value.mode && value.scope === 'default') lines.push(`✓ 全局默认组织模式 → ${value.mode === 'department' ? '部门' : '标准'}（仅影响之后未声明模式的新任务）`)
          else if (value.mode && value.taskId) {
            lines.push(`✓ 任务 ${value.taskId} 组织模式 → ${value.mode === 'department' ? '部门（归属·授权·治理生效）' : '标准（零额外开销）'}${value.autoReason ? `｜auto：${value.autoReason}` : ''}${value.reason ? `｜${value.reason}` : ''}`)
            if (Array.isArray(value.assignments) && value.assignments.length > 0) lines.push(`  已补齐归属 ${value.assignments.length} 个节点：${value.assignments.map((a) => `${a.nodeId}→${a.probeName}(${a.authority})`).join('、')}`)
          }
          return textBlock(lines.length > 0 ? lines : ['✓ 已完成'])
        }
      },
      execute: async (args, exec) => {
        const action = String(args.action ?? '')
        // 主模型在环标记：criticalGate / requireInteraction 用 parent 判断"A 是否正在处理这次调用"，
        // 有 parent 则不向会话注入【Cortex】提问（否则 A 自己调工具、A 自己收到提问，等于自问自答重复打扰）。
        // 此前未透传 → probe 侧 lift/veto/authority 的提问一律走注入通道（实机踩中：对话里出现重复提问）。
        const withParent = { ...args, parent: exec.agent }
        // ROI 视图与 dispatch 同构（order 携带 value/cost），为避免渲染混淆：ROI 动作带 roiView 标记
        const raw = action === 'roi'
          ? { ...service.probeApi(action, { ...withParent, task_id: args.task_id ?? args.taskId }), roiView: true }
          : service.probeApi(action, withParent)
        // approve 落到 approveCritical（异步：批准后**真正执行**挂起的操作）——必须 await，
        // 否则工具拿到未决 Promise 会把"已批准"渲染成空结果并记错账（其余动作恒为同步返回）
        const result = raw && typeof raw.then === 'function' ? await raw : raw
        // A 调用记账：归属/策略属规划类；治理裁决（否决/解除/授权/审批/意图处理）属质量类（A_KIND_POOL 已映射）
        const kind = ['veto', 'lift', 'authority', 'authority-reset', 'ledger', 'ledger-purge', 'verify', 'approve', 'intent-ack', 'intent-resolve', 'interaction-ack', 'interaction-resolve'].includes(action) ? 'governance' : 'probe'
        service.recordAToolCall(exec.agent, kind, { action, taskId: args.task_id ?? null, probeId: args.probe_id ?? null }, `probe ${action}`)
        return { ...result, action }
      },
      presentCall: (args) => ({ card: 'generic', title: `Cortex 部门探针 ${args.action}${args.probe_id ? ': ' + args.probe_id : ''}`, kind: 'other', rawInput: { action: args.action, probe_id: args.probe_id } })
    }),

    defineTool({
      name: 'cortex_models',
      description: [
        '模型注册表与能力画像：查看各模型 tier/能力/单价/延迟/成功率/质量画像，以及路由评分明细（可经 price/clear_price 设置或清除模型单价；优先级：模型/提供方权威价 > 用户设置 > 默认价）。'
        + '同时给出**兜底执行模型**状态（executorFallback）：子模型默认按任务所需能力在注册表中自动匹配，'
        + '匹配不到时若兜底未启用则直接报错、启用则用兜底模型（缺省=主模型）；兜底开关在控制台「模型注册表」页或 /cortex models fallback。'
        + '并给出**模型偏好/能力偏好**状态（preference/preferenceParse）：界面录入的偏好文案会由一次低成本模型解析成能力标签并缓存，'
        + '自动选型先按词元近似匹配，未选到或有多个时由主模型按文案+候选能力选定。'
        + '当用户询问"哪个模型适合什么任务"或需要评估模型选择时使用。'
      ].join(''),
      parameters: {
        task_type: { type: 'string', description: '按任务类型筛选质量画像' },
        capability: { type: 'string', description: '按能力筛选' },
        reset: { type: 'boolean', description: 'true 时重置全部模型评测回写（清除 profile_overrides，恢复静态基准画像，便于重新对比评测）' },
        model: { type: 'string', description: '启停目标模型 id（配合 enabled）' },
        enabled: { type: 'boolean', description: 'true/false 启停指定模型（注册表含 enable/disable 管理）' },
        refresh: { type: 'boolean', description: 'true 时触发动态模型发现刷新（新注册 provider 模型入注册表）' },
        remove: { type: 'boolean', description: 'true 时删除已标记不可用的模型条目（仅 status:inactive 且已从设置移除的模型；可用模型不可删）' },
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
          if (value.removed === true) return textBlock([`✓ 已删除不可用模型条目 ${value.model}`])
          const fb = value.executorFallback
          const pv = value.preferenceParse
          return textBlock([
            ...(fb ? [`兜底执行模型: ${fb.enabled ? `已启用 → ${fb.resolvedModelId ?? '不可用（未注册/被禁用）'}` : '未启用（默认）——子模型不可用时直接报错，不静默降级'}${fb.enabled && fb.source === 'primary' ? '（指向主模型）' : ''}`] : []),
            ...(pv && pv.text ? [`模型偏好文案解析: ${(pv.caps ?? []).join('/') || '（尚未解析）'}${pv.stale ? '（文案已改，待重新解析）' : ''}${pv.parseModel ? `｜解析模型 ${pv.parseModel}` : ''}`] : []),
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
        if (args.remove === true) {
          // 删除不可用模型条目（仅 status:inactive 且 removedFromSource 的模型；可用/仅禁用模型不可删）
          if (!args.model) throw new Error('cortex_models 删除需指定 model=<id>')
          const del = service.removeModel(args.model)
          if (!del.removed) throw new Error('仅已标记不可用（status:inactive）的模型可删除（' + (del.reason ?? '') + '）')
          return { removed: true, model: del.id, models: [] }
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
          // 兜底执行模型状态（默认不启用；缺省=主模型）——"子模型不可用时怎么办"的可见答案
          executorFallback: service.executorFallbackView(),
          // 偏好文案解析状态（能力标签 + 缓存/陈旧）——"录入的文案如何影响选型"的可见答案
          preferenceParse: service.preferenceParseView(),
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
