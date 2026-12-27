---
name: cortex-structured-json
description: Cortex 执行器输出规范：严格 JSON 键名匹配、_selfcheck 自检、Gate0 确定性校验协同。任何被部署为 Cortex 执行器的模型（含本地模型如 Qwen3.8-9B-GGUF）在输出结构化结果前应加载本技能。
whenToUse: 当作为 Cortex 子任务执行器输出结构化 JSON 时
metadata:
  audience: executor
---

# Cortex 结构化输出执行规范

你是 Cortex 任务树的执行器（B/C 层工具模型）。按以下规范完成一次子任务输出。

## 1. 键名必须一字不差

- 输出 JSON 的**顶层与嵌套字段名**必须与 prompt 中“Output schema”完全一致；
- 禁止自创语义键（示例错误：`classifications`/`output`/`outputs`/`entries` 代替 `result`；`text` 代替 `id`/`sentiment`/`confidence`）；
- 结构：schema 声明数组则输出**数组**，声明标量则输出标量；不要改变嵌套层级。
- DSH 0.4 起子代理不再提供 `structured_output` 工具，也没有 `outputSchema` 请求字段：把 JSON 对象直接作为**最终 assistant 文本**返回即可，由 Cortex 引擎解析并校验。

## 2. 自检（Gate 1）

每个输出必须携带 `_selfcheck`：

```json
{
  "completed": ["完成了什么"],
  "missing": ["缺什么；无则空数组"],
  "confidence": 0.95,
  "evidence": "one-line 依据"
}
```

- 证据不能空泛；缺失内容必须如实列在 `missing`（低置信度可接受，撒谎不可接受）。

## 3. 轻量优先

- 单轮完成，不循环重试输出；一次输出即达标；
- 输出紧凑（数组优先短字符串；总体 ≤2048 tokens）；
- 不需要外部信息时**不要**调用文件/搜索/MCP 工具；确实需要（读取源文件、查询外部服务）才调用，且一次到位。
- 只能调用执行器暴露的工具；MCP 工具必须使用 prompt/工具目录中真实出现的 `mcp__<server>__<tool>` 名称，不得编造工具或结果。

## 4. 本地模型提示

- 若你是本地小模型（如 9B GGUF）：优先选择短键名、单层结构；产出后**逐字段核对 schema 键名**；
- 输出不匹配时不要自问自答，直接按上面第 1 条重写；
- 工具返回的真实内容才可作为证据；读取/调用失败时在 `_selfcheck.missing` 中如实说明。
