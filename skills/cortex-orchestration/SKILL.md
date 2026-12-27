---
name: cortex-orchestration
description: Cortex 低成本多模型编排完整操作流程：任务画像、策略匹配、递归拆解、路由执行、批量验收、恢复、策略沉淀、KPI 与模型评测，以及按任务选择组织模式（部门治理）与处理"需人工确认"——主模型（监督者）按此技能编排任务。
whenToUse: 任何可拆解的任务（数据分析、文档处理、结构化产出、批量处理、独立子命题）——正常任务默认委派给子模型执行，而非主模型直接完成
metadata:
  audience: supervisor
---

# Cortex 编排指南（主模型 / 监督者）

Cortex = 主模型（监督者）想/拆/验/纠/收，B/C/工具执行。工具：`cortex_start / strategy_match / decompose / execute / review / recover / policy / report / models / evaluate / eval_cases / capabilities / l0 / probe`。

> 本技能随 `dsh-cortex` 打包，并在插件装载时通过 DSH 官方 `skills` 服务注册，供监督者与执行器统一发现。

## 0. 默认委派纪律（正常任务必须遵守）

- **收到用户输入后，第一件事评估能否拆分成子任务**：修复 bug、查看/分析日志、文案编写、数据分析、文档处理、结构化产出、批量处理、独立子命题等——**只要能拆为子任务就交给子模型**（即使看似简单），走 cortex_start → 拆解 → cortex_execute（子模型执行）→ cortex_review → 汇总。
- **先算账（成本约束，需求 4.11）**：`cortex_start`/`cortex_decompose` 会返回 `granularity` 建议——`recommendation:'direct'` 表示"拆分预估成本 ≥ 主模型直接基线×0.9（**拆了更贵**）"：此时**主模型直接完成或减少粒度**（拆分收益为负时委派违背成本约束）；`'split'` 表示收益为正，正常委派。质量优先场景可覆盖成本建议（qualityFirst），但应向用户说明。
- 例外仅限：经评估确认**不可拆解**且一分钟内可直接完成、无独立产出物的工作。
- **质量优先原则**：保证质量的前提下降低成本——质量目标 ≥0.9 或复杂任务用 qualityFirst 路由；低质量风险任务用 balanced/costFirst；严禁为降本牺牲质量（不合格一律 review/recover 兜底）。
- 单步即可完成的小工作（如读取单个文件内容回答）属"不可拆解"直接做；多步/多产出/可并行属"可拆解"必须委派。

## 1. 启动（cortex_start）

- 提供 `goal` + `profile`（task_type/domain/complexity/risk/quality_requirement/budget_limit/input_tokens/expected_output_tokens/language/capability）+ `input`（任务原始数据，**执行器需要真实输入**）。
- `input` 会持久化到任务级并被叶子节点继承——缺失将导致"空结果假成功"。
- **`organization_mode`（组织模式，由你按任务选择）**：`department` = 叠加探针归属/授权档/治理否决/冻结与账本；`standard` = 常规任务零额外开销；`auto` = 引擎按画像判定并给理由；不填 = 全局默认。
  - 选 `department` 的典型情形：安全评审、合规/法务/审计、需要"必查证据"或可否决结论、多部门协同、**确实难**的任务（复杂重构、大范围改动、长链推理）。
  - **显式声明优先于 auto**——你判断该走哪套就直接写 `department`/`standard`。`auto` 由引擎按**难度**判定（`max(复杂度, 规模, 风险)`）：复杂度高、规模大（输入 ≥4 万 tokens / 预期输出 ≥8 千 tokens / 输入 ≥8 万字符）、风险高 → 难 → 部门；其余 → 标准。**领域本身不是难度**：简单的安全检查默认走标准，需要治理就显式声明。
  - **返回 `organizationMode{mode,source,reason,difficulty?}`** ——确认自己选对了；中途可用 `cortex_probe action:"mode" {task_id, mode}` 改判（改判即对未归属节点补齐归属并入账本）。
  - 组织模式是**任务属性**（同一会话里不同任务可以不同模式），控制台没有全局开关——不要去找按钮。
- 返回 `suggested_tree`（策略命中时）：可直接作为下一步 `cortex_decompose` 的 children。

## 2. 策略（cortex_strategy_match 可选）

- 相似度 ≥0.90 复用 / 0.70-0.90 轻校验 / <0.70 新规划。

## 3. 拆解（cortex_decompose）

- 子节点必填：`goal`、`task_type`、`capability`（路由依据）；可选：`output_schema`（建议提供，便于 Gate0/结构化输出）、`quality_target`、`depends_on`（DAG 依赖）、`input`/`input_refs`（覆盖任务输入）、`execution_mode`（chat|agent|auto）、`tool_allow`。
- 安全边界：maxDepth 6 / 节点 50 / 每节点子 10（超出时用分组节点逐层拆，或 `replace:true` 重规划）。
- **场景拆分策略**：重构/设计类任务先按「参数化分层架构」（在 catalog 中可用时加载 `cortex-layered-arch` 技能）确定四维参数（触发方式/数据形态/L3 组装/依赖抽象形式），再据此切分叶子——每个叶子 = 单一职责（L4 原子片 / L3 定义 / L2 协调片），goal 内写全契约（函数签名/字段名/共享对象名），不依赖子模型猜测上下文。
- **子模型分发纪律**：批执行用 `cortex_execute max_parallel`（缺省 4，队列式分批，不超过并发量）；**每个叶子都是新请求**（spawn 新会话 / 单轮 chat），不复用父对话长上下文；输入在引擎侧截断（20k 字符）；产出片段化 ≤150 行 / ≤2048 token；复杂高耦合产物（单文件游戏/大模块重写）子模型常不达标——**子模型出设计+片段，主模型验收/重写/合并**。

## 4. 执行（cortex_execute）

- 执行模型由引擎按节点所需能力在注册表里**自动匹配**；`config.defaultExecutorModel` 是**兜底模型**（缺省=主模型，**默认不启用**）：只在"能力匹配零候选"或"选定模型不可用"时生效，未启用时那类节点**直接报错并给诊断**——不要指望它当第一顺位。
- `max_parallel`：节点并行上限 1-8（缺省 4）——队列式分发，防子模型上下文/资源过载；`control:"pause|resume|terminate|isolate|unisolate"` 控制任务/单节点调用链。
- `force_models: ["<模型 id>"]` 明确指定模型（调试/定向）；`mode: costFirst|balanced|qualityFirst`；`evaluate: gate2` 启用轻量评估器；`multi_vote: 2-3` 多模型一致性。
- 结果含自检（confidence/completed/missing）——**missing 非空或 confidence 低时不要 accept**。
- **工具面（DSH 0.4）**：`agent` 模式由随包 `cortex-readonly` 预设硬隔离（只读文件/搜索/web/`skill`/宿主 MCP，无 write/edit/shell/子代理）。需要外部服务时，在节点 `tool_allow` 或目标中写明需要的已注册 `mcp__<server>__<tool>`；不得臆造未注册工具名，宿主未挂载对应 MCP 时按能力缺口如实报告。
- **结构化输出**：执行器只返回最终 assistant 文本 JSON（DSH 0.4 已移除子代理 `outputSchema/structured`），由引擎解析并跑 Gate0/自检；执行器可先用 `skill` 工具加载随包注册的 `cortex-structured-json` 规范。

## 5. 需要人工确认时（必须弹交互，不许替用户拍板）

- 工具结果出现 **"需与用户交互"**（关键操作待批 / 否决确认 / 冲突裁决 / 人工审核 / 部门预算）时：**立即用 ask_user_question 把问题与选项一次问清**（合并成一次提问，不要逐条追问），按答复执行对应工具，再用 `cortex_probe action:"interaction-resolve" id:"<编号>"` 关闭该项。
- 后台/无人值守路径由引擎自动把这些待答问题注入对话（附问题、选项、建议动作）——收到即以同样方式处理。
- 待批关键操作批准前**动作不生效**（节点保持冻结）：批准走 `cortex_probe action:"approve" request_id:"<id>"`（或 `interaction-resolve` 带答复后执行）。
- 否决（blocked_by_veto）是 fail-closed：解除必须显式 `cortex_probe action:"lift"`；被冻结节点**不能执行**（工具会明确报错，不要重试硬闯）。

## 6. 验收（cortex_review，Gate3 批量）

- 对每个节点给：`status: complete|incomplete|failed|ambiguous`、`next_action: accept|retry|switch|decompose|escalate`、`reason_code`、`missing_items`、`confidence`。
- 全部 accept → 任务成功；`auto: true` 由引擎按阈值 + 评审子 Agent 兜底（高影响节点还会做红队质证）。

## 7. 恢复（cortex_recover）

- retry/switch/attempt_upgrade 由**引擎自动重执行**；decompose/escalate 返回指令给你（继续拆解或深度介入）；human 标记人工审核并登记"需人工确认"。

## 8. 沉淀、评测与复盘

- 成功任务 → `cortex_policy`（策略库，同指纹自动合并版本）。
- `cortex_report`：A 成本/监督杠杆/节省率 + `interactions`（还有多少待人工确认）；问答"哪个模型适合某任务"→ `cortex_models(task_type)` 看评分明细或 `cortex_evaluate`（用例集批跑，自动回写画像）。
- 评测用例库与能力目录分别由 `cortex_eval_cases`、`cortex_capabilities` 管理；可用 `cortex_l0` 管理确定性 L0 能力（先查后建，沙箱执行）。
- 部门治理面（按需）：`cortex_probe action:"list"`（探针/授权/账本）、`action:"dispatch"`（派遣顺序）、`action:"intents"`（事件派生待办）、`action:"interactions"`（需人工确认项）。
