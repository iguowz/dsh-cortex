import { scoreScalarOf } from './quality.js'
import { clamp01, round4 } from './util.js'

/** 未归属占位（仅展示用：标准模式或归属失败时的中性标签）。 */
export const PROBE_UNASSIGNED = 'unassigned'

/** 兜底探针 id（研发）：管辖范围未命中任何探针时的归属，绝不阻断执行。 */
export const DEFAULT_PROBE_ID = 'engineering'

/** 监督者（跨探针仲裁主体）：非探针，但参与责任矩阵。 */
export const SUPERVISOR_ACTOR = 'supervisor'

/**
 * 授权档 P0–P4（子Agent 权限边界）。与路由的模型档（router.js 的 L0–L3：模型能力档位）是**两个轴**：
 * 模型档决定"用哪个模型"，授权档决定"这个节点被允许做什么"。命名用 P 前缀避免混淆。
 * rank 用于比较与钳制；label 用于界面（不出现字母码以外的任何框架名）。
 */
export const AUTHORITY_LEVELS = Object.freeze({
  P0: Object.freeze({ rank: 0, label: '观察', desc: '只读观察与上报：不得产出结论，不得自行终结' }),
  P1: Object.freeze({ rank: 1, label: '建议', desc: '产出建议：必须由主模型或人工验收（禁止自动通过）' }),
  P2: Object.freeze({ rank: 2, label: '执行', desc: '按规则执行（默认档）：受探针策略约束' }),
  P3: Object.freeze({ rank: 3, label: '决策', desc: '边界内自主决策：可按探针策略放宽验收入口、契约内补齐' }),
  P4: Object.freeze({ rank: 4, label: '否决', desc: '一票否决：可对其它探针节点投否决并冻结其下游' })
})

/** 授权档顺序（升序）。 */
export const AUTHORITY_ORDER = Object.freeze(['P0', 'P1', 'P2', 'P3', 'P4'])

/** 默认授权档（新节点、未声明时）。 */
export const DEFAULT_AUTHORITY = 'P2'

/** 授权档 rank（非法值 -1——调用方据此判定"档位未知"而非静默当 P0）。 */
export function authorityRank(level) {
  const idx = AUTHORITY_ORDER.indexOf(String(level ?? ''))
  return idx
}

/** 授权档中文标签（非法/缺失 → ''，由界面显示占位）。 */
export function authorityLabel(level) {
  return AUTHORITY_LEVELS[String(level ?? '')]?.label ?? ''
}

/**
 * 授权档钳制：取 level 与 ceiling 中较低者（**只降不升越界**）。
 * 非法 level → DEFAULT_AUTHORITY；非法 ceiling → 同样回退 DEFAULT_AUTHORITY（保守：不因配置错漏放大权限）。
 */
export function clampAuthority(level, ceiling) {
  const l = authorityRank(level)
  const c = authorityRank(ceiling)
  const safeL = l < 0 ? AUTHORITY_ORDER.indexOf(DEFAULT_AUTHORITY) : l
  const safeC = c < 0 ? AUTHORITY_ORDER.indexOf(DEFAULT_AUTHORITY) : c
  return AUTHORITY_ORDER[Math.min(safeL, safeC)]
}

/** 工具集基线（与 executor.DEFAULT_TOOL_ALLOW 同集：只读四件套——探针不能夺走只读能力）。 */
export const BASE_READ_TOOLS = Object.freeze(['read', 'glob', 'grep', 'read_image'])

/** 探针定义缺省（自定义探针的保守默认：不可否决、不可自决、只读工具）。 */
export const PROBE_DEFAULTS = Object.freeze({
  status: 'active',
  scope: Object.freeze({ taskTypes: [], domains: [], capabilities: [], keywords: [] }),
  policy: Object.freeze({
    toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS]),
    toolAllowFloor: Object.freeze(['read', 'glob', 'grep']),
    qualityFloor: 0.85,
    forceGate2: false,
    allowSelfAccept: true,
    canVeto: false,
    maxAuthority: 'P2',
    defaultAuthority: 'P2',
    requireKeys: [],
    humanReviewOnVeto: true,
    vetoOnHardFail: true,
    // 预算硬配额（阶段二）：该探针在单个任务内可消耗的预算份额上限（0 = 用全局默认份额）。
    // 目的：防止单一部门吃掉整个任务预算（安全/合规审查动辄需要多次升级重做）。
    budgetShare: 0
  })
})

/** 探针预算默认份额：未显式声明 budgetShare 的探针，任务内预算上限 = 任务预算 × 该比例。 */
export const DEFAULT_PROBE_BUDGET_SHARE = 0.5

/** 探针策略缺省（可被记录的 policy 覆盖）。 */
export const POLICY_DEFAULTS = PROBE_DEFAULTS.policy

/**
 * 内置 8 探针：职责（aspect）+ 管辖范围（scope）+ 门策略（policy）。
 * 策略值即真值（非占位）：qualityFloor 只可被节点/任务上调、工具上限只可收紧、否决权仅安全与合规。
 */
export const BUILTIN_PROBES = Object.freeze([
  Object.freeze({
    id: 'requirements', name: '需求', aspect: '需求收集、范围界定与优先级排序',
    scope: Object.freeze({
      taskTypes: ['requirement_analysis', 'requirement', 'scope_analysis', 'backlog', 'acceptance_criteria'],
      domains: ['product', 'requirements'],
      capabilities: ['classification', 'summarization', 'rewrite'],
      keywords: ['需求', '范围', '优先级', '验收标准', '用户故事', 'backlog', 'requirement', 'scope']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch', 'skill']),
      maxAuthority: 'P3',
      qualityFloor: 0.85
    })
  }),
  Object.freeze({
    id: 'engineering', name: '研发', aspect: '实现、修复、重构与补丁产出',
    scope: Object.freeze({
      taskTypes: ['code_change', 'bug_fix', 'refactor', 'implementation', 'code_review', 'engineering'],
      domains: ['engineering', 'software', 'code'],
      capabilities: ['structured_extraction', 'extraction', 'complex_reasoning', 'document_analysis'],
      keywords: ['实现', '修复', '重构', '补丁', '代码', '函数', 'bug', 'patch', 'refactor', 'code']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch', 'skill', 'mcp__*']),
      maxAuthority: 'P3',
      qualityFloor: 0.85
    })
  }),
  Object.freeze({
    id: 'testing', name: '测试', aspect: '验证、回归与测试门禁',
    scope: Object.freeze({
      taskTypes: ['test_plan', 'test_case', 'regression', 'verification', 'test_matrix', 'qa'],
      domains: ['testing', 'qa'],
      capabilities: ['evaluation', 'structured_extraction', 'classification'],
      keywords: ['测试', '回归', '用例', '矩阵', '验证', '断言', 'test', 'regression', 'verify']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch', 'mcp__*']),
      maxAuthority: 'P3',
      qualityFloor: 0.9,
      // 测试探针的产出即"证据"——强制轻量评估器复核，避免自证自判
      forceGate2: true
    })
  }),
  Object.freeze({
    id: 'security', name: '安全', aspect: '漏洞、威胁与攻击面审查（可否决）',
    scope: Object.freeze({
      taskTypes: ['security_review', 'vulnerability_analysis', 'threat_model', 'security'],
      domains: ['security'],
      capabilities: ['evaluation', 'complex_reasoning'],
      keywords: ['安全', '漏洞', '威胁', '攻击面', '越权', '注入', 'cve', 'vulnerability', 'threat']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch', 'mcp__*']),
      maxAuthority: 'P4',
      canVeto: true,
      qualityFloor: 0.9,
      forceGate2: true,
      // 安全结论必须给出发现项（缺失 → 治理复核，不放过"无发现的空结论"）
      requireKeys: ['findings']
    })
  }),
  Object.freeze({
    id: 'compliance', name: '合规', aspect: '法务、政策与披露合规（可否决）',
    scope: Object.freeze({
      taskTypes: ['compliance_check', 'legal_review', 'policy_check', 'disclosure', 'contract_analysis'],
      domains: ['legal', 'compliance', 'finance'],
      capabilities: ['document_analysis', 'evaluation', 'summarization'],
      keywords: ['合规', '法务', '条款', '政策', '披露', '监管', 'compliance', 'legal', 'policy']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch']),
      maxAuthority: 'P4',
      canVeto: true,
      qualityFloor: 0.9,
      forceGate2: true,
      // 合规结论必须给出合规判定项（缺失 → 治理复核）
      requireKeys: ['compliance']
    })
  }),
  Object.freeze({
    id: 'release', name: '发布', aspect: '版本、灰度与回滚编排',
    scope: Object.freeze({
      taskTypes: ['release_plan', 'versioning', 'rollout', 'rollback', 'release'],
      domains: ['release', 'delivery'],
      // 不含 synthesis：综合/汇总类产出属"知识沉淀"方面（否则汇总节点会被发布探针抢走，
      // 归属虽确定但语义错位——探针管辖范围要贴合职责）
      capabilities: ['planning', 'final_review'],
      keywords: ['发布', '版本', '灰度', '回滚', '上线', 'release', 'rollout', 'rollback']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'mcp__*']),
      maxAuthority: 'P3',
      qualityFloor: 0.9
    })
  }),
  Object.freeze({
    id: 'operations', name: '运维', aspect: '监控、故障处置与生产回滚',
    scope: Object.freeze({
      taskTypes: ['incident_analysis', 'monitoring', 'ops', 'troubleshooting', 'log_analysis'],
      domains: ['operations', 'sre', 'infra'],
      capabilities: ['classification', 'summarization'],
      keywords: ['运维', '监控', '告警', '故障', '日志', '回滚', 'incident', 'monitor', 'log']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch', 'mcp__*']),
      maxAuthority: 'P3',
      qualityFloor: 0.85
    })
  }),
  Object.freeze({
    id: 'knowledge', name: '知识', aspect: '决策记录、文档与经验沉淀',
    scope: Object.freeze({
      taskTypes: ['knowledge_base', 'documentation', 'adr', 'knowledge', 'distillation'],
      domains: ['knowledge', 'docs'],
      capabilities: ['summarization', 'synthesis', 'rewrite', 'evaluation'],
      keywords: ['知识', '文档', '沉淀', '经验', '决策记录', 'documentation', 'adr', 'knowledge']
    }),
    policy: Object.freeze({
      ...POLICY_DEFAULTS,
      toolAllowCeiling: Object.freeze([...BASE_READ_TOOLS, 'web_search', 'web_fetch']),
      // 知识沉淀是"记录事实"而非"决策"——上限执行档，避免沉淀环节反向改结论
      maxAuthority: 'P2',
      qualityFloor: 0.85
    })
  })
])

/** 归一化字符串（比较用：小写去空白）。 */
function norm(v) {
  return String(v ?? '').trim().toLowerCase()
}

/** 归一化为字符串数组（接受单值/数组；去空去重保序）。 */
function toList(v) {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v]
  const out = []
  for (const item of arr) {
    const s = norm(item)
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/** 通配匹配：'*' 全匹配、'prefix_*' 前缀匹配、其余精确匹配（工具白名单上限用）。 */
export function matchName(pattern, name) {
  const p = norm(pattern)
  const n = norm(name)
  if (!p || !n) return false
  if (p === '*') return true
  if (p.endsWith('*')) return n.startsWith(p.slice(0, -1))
  return p === n
}

/** 值域钳制（实现见 engine/util.js：与治理/协议/质量共用同一口径）。 */
/**
 * 归一化单条探针记录（内置定义 base 可选）：合并身份（内置不可改）+ 运行期覆盖（status/scope/policy）。
 * - 身份（id/name/aspect/builtin）以 base 为准（内置探针不可被记录改名/改职责——"只增不改不删"）；
 * - status/scope/policy 允许被记录覆盖（运行期配置，可回退）——否则控制台无法启停与调策略；
 * - 自定义探针（无 base）必须自带 id，取保守缺省（P2/只读/不可否决）。
 * @param {object} rec 记录（probes.jsonl 行）
 * @param {object} [base] 内置定义
 * @returns {object|null} 归一化探针（无有效 id → null）
 */
export function normalizeProbe(rec, base = null) {
  const id = norm(base?.id ?? rec?.id)
  if (!id) return null
  const scope = { ...PROBE_DEFAULTS.scope, ...(base?.scope ?? {}), ...(rec?.scope ?? {}) }
  const policy = { ...POLICY_DEFAULTS, ...(base?.policy ?? {}), ...(rec?.policy ?? {}) }
  const status = norm(rec?.status) === 'paused' ? 'paused' : 'active'
  return {
    id,
    name: String(base?.name ?? rec?.name ?? id),
    aspect: String(base?.aspect ?? rec?.aspect ?? ''),
    builtin: !!base,
    status,
    // 事件订阅（空数组 = 用总线内置默认表；显式声明可覆盖——自定义探针自己声明关心什么）
    subscribe: toList(base?.subscribe ?? rec?.subscribe),
    scope: {
      taskTypes: toList(scope.taskTypes),
      domains: toList(scope.domains),
      capabilities: toList(scope.capabilities),
      keywords: toList(scope.keywords)
    },
    policy: {
      toolAllowCeiling: toList(policy.toolAllowCeiling).length > 0 ? toList(policy.toolAllowCeiling) : [...BASE_READ_TOOLS],
      toolAllowFloor: toList(policy.toolAllowFloor).length > 0 ? toList(policy.toolAllowFloor) : ['read'],
      qualityFloor: clamp01(policy.qualityFloor ?? POLICY_DEFAULTS.qualityFloor),
      forceGate2: policy.forceGate2 === true,
      allowSelfAccept: policy.allowSelfAccept !== false,
      canVeto: policy.canVeto === true,
      maxAuthority: AUTHORITY_ORDER.includes(String(policy.maxAuthority)) ? String(policy.maxAuthority) : 'P2',
      defaultAuthority: AUTHORITY_ORDER.includes(String(policy.defaultAuthority)) ? String(policy.defaultAuthority) : 'P2',
      requireKeys: toList(policy.requireKeys),
      humanReviewOnVeto: policy.humanReviewOnVeto !== false,
      vetoOnHardFail: policy.vetoOnHardFail !== false,
      budgetShare: clamp01(policy.budgetShare ?? 0)
    }
  }
}

/**
 * 探针预算上限（阶段二硬配额）：显式 budgetShare > 配置默认份额；任务预算未知 → null（不拦，避免误伤）。
 * @param {object} probe 探针
 * @param {object} task 任务
 * @param {object} [cfg] {probeBudgetDefaultShare}
 * @returns {number|null} 金额上限（美元）
 */
export function probeBudgetLimitOf(probe, task, cfg = {}) {
  const limit = Number(task?.budget?.limit ?? task?.profile?.budget_limit)
  if (!Number.isFinite(limit) || limit <= 0) return null
  const share = Number(probe?.policy?.budgetShare) > 0
    ? Number(probe.policy.budgetShare)
    : (Number.isFinite(Number(cfg.probeBudgetDefaultShare)) ? Number(cfg.probeBudgetDefaultShare) : DEFAULT_PROBE_BUDGET_SHARE)
  return Math.round(limit * share * 1e6) / 1e6
}

/**
 * 探针目录：内置 8 探针（含运行期覆盖）+ 自定义探针（只增不改不删）。
 * 顺序 = 内置声明序 + 自定义登记序（稳定序 —— 归属并列时取先声明者，保证确定性）。
 * @param {Array<object>} rows probes.jsonl 记录
 * @returns {Array<object>} 归一化探针数组
 */
export function probeCatalog(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  const rowById = new Map()
  for (const row of list) {
    const id = norm(row?.id)
    if (id) rowById.set(id, row) // store 已 last-write-wins；同 id 取最后一行（与 store.get 语义一致）
  }
  const builtinIds = new Set(BUILTIN_PROBES.map((b) => b.id))
  const out = []
  // ① 内置身份 + 运行期覆盖（status/scope/policy）——身份字段以 base 为准，不可被记录改名/改职责
  for (const base of BUILTIN_PROBES) out.push(normalizeProbe(rowById.get(base.id) ?? {}, base))
  // ② 自定义探针（只增不删）：按登记序追加（同 id 已并进 rowById，这里按行序去重）
  const seen = new Set()
  for (const row of list) {
    const id = norm(row?.id)
    if (!id || builtinIds.has(id) || seen.has(id)) continue
    seen.add(id)
    out.push(normalizeProbe(rowById.get(id), null))
  }
  return out.filter(Boolean)
}

/** 按 id 取探针（未找到 → null）。 */
export function probeById(id, catalog = []) {
  const key = norm(id)
  return (catalog ?? []).find((p) => p.id === key) ?? null
}

/** 启用的探针（归属推导只使用启用探针）。 */
export function activeProbes(catalog = []) {
  return (catalog ?? []).filter((p) => p.status === 'active')
}

/** 兜底探针：配置指定 → 默认研发 → 首个启用内置探针（目录为空 → null）。 */
export function fallbackProbe(catalog = [], cfg = {}) {
  const want = norm(cfg?.probeDefault) || DEFAULT_PROBE_ID
  return probeById(want, catalog) ?? probeById(DEFAULT_PROBE_ID, catalog) ?? (catalog ?? [])[0] ?? null
}

/**
 * 管辖范围匹配（确定性）：任务类型 > 领域 > 能力 > 关键词（specificity 4/3/2/1）。
 * 通配 '*' 在 scope 各列表内均表示"全部"。
 * @param {object} probe 归一化探针
 * @param {{taskType?:string, domain?:string, capabilities?:string[], text?:string}} ctx
 * @returns {{hit:boolean, by:string|null, specificity:number}}
 */
export function matchProbeScope(probe, ctx = {}) {
  const taskType = norm(ctx.taskType)
  const domain = norm(ctx.domain)
  const caps = toList(ctx.capabilities)
  const text = norm(ctx.text)
  const hitList = (list, value) => list.includes('*') || (value && list.includes(value))
  if (taskType && hitList(probe.scope.taskTypes, taskType)) return { hit: true, by: 'taskType', specificity: 4 }
  if (domain && hitList(probe.scope.domains, domain)) return { hit: true, by: 'domain', specificity: 3 }
  if (caps.length > 0 && (probe.scope.capabilities.includes('*') || caps.some((c) => probe.scope.capabilities.includes(c)))) {
    return { hit: true, by: 'capability', specificity: 2 }
  }
  // 关键词：子串命中（探针 scope 关键词可能为中文短语，故不做分词——成本零、语义直白）
  if (text && probe.scope.keywords.some((k) => k && text.includes(k))) return { hit: true, by: 'keyword', specificity: 1 }
  return { hit: false, by: null, specificity: 0 }
}

/** 候选排序（specificity 降序 → 声明序升序：确定性，无随机无哈希序依赖）。 */
function pickCandidate(candidates) {
  if (candidates.length === 0) return null
  return candidates
    .slice()
    .sort((a, b) => b.specificity - a.specificity || a.index - b.index)[0]
}

/**
 * 任务级归属推导：显式 > 任务类型 > 领域 > 能力 > 关键词 > 兜底。
 * @param {object} task 任务
 * @param {Array<object>} catalog 探针目录
 * @param {object} [cfg] {probeDefault}
 * @returns {{probeId:string|null, probeName:string, matchedBy:string, specificity:number, candidates:Array}}
 */
export function probeForTask(task, catalog = [], cfg = {}) {
  const explicit = norm(task?.organization?.probe ?? task?.probe)
  if (explicit) {
    const p = probeById(explicit, catalog)
    if (p && p.status === 'active') return { probeId: p.id, probeName: p.name, matchedBy: 'explicit', specificity: 5, candidates: [] }
  }
  const profile = task?.profile ?? {}
  const ctx = {
    taskType: profile.task_type ?? task?.taskType,
    domain: profile.domain ?? task?.domain,
    capabilities: profile.capability ?? profile.capabilities,
    text: [task?.goal, typeof task?.input === 'string' ? task.input : task?.input ? JSON.stringify(task.input) : ''].filter(Boolean).join(' ')
  }
  const candidates = []
  activeProbes(catalog).forEach((p, index) => {
    const m = matchProbeScope(p, ctx)
    if (m.hit) candidates.push({ probeId: p.id, probeName: p.name, by: m.by, specificity: m.specificity, index })
  })
  const best = pickCandidate(candidates)
  if (best) {
    return {
      probeId: best.probeId, probeName: best.probeName, matchedBy: best.by, specificity: best.specificity,
      candidates: candidates.map(({ probeId, by, specificity }) => ({ probeId, by, specificity }))
    }
  }
  const fb = fallbackProbe(catalog, cfg)
  return {
    probeId: fb?.id ?? null, probeName: fb?.name ?? '', matchedBy: 'fallback', specificity: 0,
    candidates: []
  }
}

/**
 * 任务**难度判定**（`organization_mode: 'auto'` 的判据，纯函数、零成本）：
 * **难的走部门模式，其余走标准模式**（用户口径：按任务复杂度、规模等判定）。
 *
 * 为什么按难度而不是按领域：部门模式的价值在于"难任务的拆解与治理"——归属到部门、授权档约束工具、
 * 裁决/否决/必查证据、跨部门协同与优先级派遣。任务本身简单时这些机制只是额外开销（且容易噪声化治理），
 * 所以 auto 只在任务**确实难**时开启；领域相关的治理诉求（安全/合规/法务/审计）由**主模型显式声明**
 * `organization_mode:'department'` 决定——不把领域当成难度的替身（简单的安全检查不需要治理，
 * 复杂的安全评审才需要，这正是"由模型按任务判断"的语义）。
 *
 * 难度 = 各维度**取大**（任一维"难"即难，保守而非平均——平均会低估"某一维极高"的任务）：
 *  - `complexity`：画像复杂度（0..1）
 *  - `scale`：规模（输入 tokens / 预期输出 tokens / 输入字符数 三个口径归一后取大，cap 1）
 *  - `risk`：风险（0..1）——高风险任务的处置链更长（人工确认/复核/回滚），同样属于"难"
 * 阈值 `cfg.organizationAutoThreshold`（缺省 0.75）；返回 `difficulty/parts` 供落库解释"为什么这么判"。
 * @param {object} task 任务（含 profile/goal/input）
 * @param {object} [cfg] {organizationAutoThreshold, organizationAutoInputTokens, organizationAutoOutputTokens, organizationAutoInputChars}
 * @returns {{difficulty:number, parts:{complexity:number, scale:number, risk:number}}}
 */
export function taskDifficulty(task, cfg = {}) {
  const profile = task?.profile ?? {}
  const num = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : 0)
  const complexity = num(profile.complexity)
  const risk = num(profile.risk)
  const inTok = Math.max(0, Number(profile.input_tokens) || 0)
  const outTok = Math.max(0, Number(profile.expected_output_tokens) || 0)
  // 输入字符数兜底：未声明 tokens 时用实际输入规模（字符串长度 / 序列化长度）
  const rawInput = task?.input
  const chars = typeof rawInput === 'string' ? rawInput.length : rawInput ? JSON.stringify(rawInput).length : 0
  const denom = (v, d) => (v > 0 ? Math.min(1, v / (Number(cfg[d]) > 0 ? Number(cfg[d]) : DEFAULT_AUTO_SCALE[d])) : 0)
  const scale = Math.max(
    denom(inTok, 'organizationAutoInputTokens'),
    denom(outTok, 'organizationAutoOutputTokens'),
    denom(chars, 'organizationAutoInputChars')
  )
  return { difficulty: Math.max(complexity, scale, risk), parts: { complexity: round3(complexity), scale: round3(scale), risk: round3(risk) } }
}

/** 规模归一分母（缺省值；可被 cfg 覆盖）：4 万输入 tokens / 8 千输出 tokens / 8 万字符。 */
export const DEFAULT_AUTO_SCALE = Object.freeze({
  organizationAutoInputTokens: 40000,
  organizationAutoOutputTokens: 8000,
  organizationAutoInputChars: 80000
})

/** 难度阈值（缺省）：≥ 即判为"难" → 部门模式。 */
export const DEFAULT_AUTO_THRESHOLD = 0.75

function round3(v) {
  return Math.round(Number(v) * 1000) / 1000
}

/**
 * 任务级组织模式推断（`organization_mode: 'auto'`，纯函数、零成本）：
 * **难任务 → department；否则 → standard**（判定见 `taskDifficulty`）。
 * 返回值带 `reason`（含难度与各维度数值），落库后可在任务详情/面板解释"为什么用了这个模式"。
 * @param {object} task 任务（含 profile/goal/input）
 * @param {Array<object>} catalog 探针目录（**保留参数以兼容既有调用**；auto 不再按领域/探针管辖判定）
 * @param {object} [cfg] {organizationAutoThreshold, organizationAutoInputTokens, organizationAutoOutputTokens, organizationAutoInputChars}
 * @returns {{mode:'standard'|'department', reason:string, difficulty:number, parts:object}}
 */
export function inferOrganizationMode(task, catalog = [], cfg = {}) {
  const { difficulty, parts } = taskDifficulty(task, cfg)
  const threshold = Number(cfg.organizationAutoThreshold) > 0 ? Number(cfg.organizationAutoThreshold) : DEFAULT_AUTO_THRESHOLD
  const detail = `复杂度 ${parts.complexity} / 规模 ${parts.scale} / 风险 ${parts.risk}`
  if (difficulty >= threshold) {
    const why = parts.complexity === difficulty ? '复杂度高'
      : parts.scale === difficulty ? '规模大'
        : '风险高'
    return { mode: 'department', reason: `难度 ${round3(difficulty)} ≥ ${threshold}（${why}：${detail}）——难任务走部门治理`, difficulty: round3(difficulty), parts }
  }
  return { mode: 'standard', reason: `难度 ${round3(difficulty)} < ${threshold}（${detail}）——常规任务走标准模式（零额外开销）`, difficulty: round3(difficulty), parts }
}

/**
 * 节点级归属推导：显式 node.probe > 节点自身管辖范围命中 > 继承任务归属。
 * 节点自身命中优先于继承——节点目标/能力比任务画像更具体（部门内可再分派到更贴合的方面）。
 * @returns {{probeId:string|null, probeName:string, matchedBy:string, specificity:number, inherited:boolean}}
 */
export function probeForNode(node, task, catalog = [], cfg = {}) {
  const explicit = norm(node?.probe)
  if (explicit) {
    const p = probeById(explicit, catalog)
    if (p && p.status === 'active') return { probeId: p.id, probeName: p.name, matchedBy: 'explicit', specificity: 5, inherited: false }
  }
  // 节点自身管辖范围：只用**节点自有字段**（不含继承自任务的 task_type/domain）——
  // 否则"继承任务归属"会被误判成节点自身命中（inherited 标记失真、审计失去意义）
  const ctx = {
    taskType: node?.taskType,
    domain: node?.domain,
    capabilities: node?.capabilities,
    text: [node?.goal, typeof node?.input === 'string' ? node.input : node?.input ? JSON.stringify(node.input) : ''].filter(Boolean).join(' ')
  }
  const candidates = []
  activeProbes(catalog).forEach((p, index) => {
    const m = matchProbeScope(p, ctx)
    if (m.hit) candidates.push({ probeId: p.id, probeName: p.name, by: m.by, specificity: m.specificity, index })
  })
  const best = pickCandidate(candidates)
  if (best) return { probeId: best.probeId, probeName: best.probeName, matchedBy: best.by, specificity: best.specificity, inherited: false }
  const t = probeForTask(task, catalog, cfg)
  return { probeId: t.probeId, probeName: t.probeName, matchedBy: t.matchedBy === 'fallback' ? 'fallback' : 'task', specificity: t.specificity, inherited: true }
}

/**
 * 授权档上限：min(探针上限, 全局上限)。全局上限来自配置（缺省 P4 = 不额外收紧）。
 */
export function authorityCeilingOf(probe, cfg = {}) {
  const probeMax = probe?.policy?.maxAuthority ?? 'P2'
  const global = AUTHORITY_ORDER.includes(String(cfg?.authorityGlobalCeiling)) ? String(cfg.authorityGlobalCeiling) : 'P4'
  return clampAuthority(probeMax, global)
}

/**
 * 探针策略合并（**只收紧不放松**）：
 *  - 授权档：clampAuthority(节点声明档 ?? 探针默认档, 探针上限)
 *  - 质量下限：探针 policy.qualityFloor（调用方与节点/任务质量目标取 max）
 *  - 自验收：P0/P1 一律禁止；P2+ 依探针策略
 *  - 否决：`canVeto` = **探针固有权力**（安全/合规，三权分立——判断的是"这个部门有没有否决权"，
 *    与承办子Agent的授权档无关：P0 观察档的安全节点发现了安全问题同样必须能拦住）；
 *    `vetoHolder` = 该节点处于 P4 否决档（可显式对其它探针节点投否决，见 cortex_probe action:veto）
 *  - 工具白名单：见 resolveToolAllow（需注册工具清单，故单独函数）
 * @returns {object} 生效策略
 */
export function probePolicyOf(probe, node, cfg = {}) {
  const ceiling = authorityCeilingOf(probe, cfg)
  const requested = node?.authority ?? probe.policy.defaultAuthority
  const authority = clampAuthority(requested, ceiling)
  const rank = authorityRank(authority)
  const canVeto = probe?.policy?.canVeto === true
  return {
    probeId: probe?.id ?? null,
    authority,
    authorityCeiling: ceiling,
    authorityRaised: authorityRank(requested) > rank, // 声明档被上限压低（审计：谁申请了更高权限）
    qualityFloor: clamp01(probe?.policy?.qualityFloor ?? 0),
    forceGate2: probe?.policy?.forceGate2 === true,
    // P0/P1 禁止自动验收（只读/建议档不得自终结）；P2+ 依探针策略
    allowSelfAccept: rank >= 2 && probe?.policy?.allowSelfAccept !== false,
    canVeto,
    vetoHolder: canVeto && authority === 'P4',
    requireKeys: [...(probe?.policy?.requireKeys ?? [])],
    humanReviewOnVeto: probe?.policy?.humanReviewOnVeto !== false,
    vetoOnHardFail: probe?.policy?.vetoOnHardFail !== false
  }
}

/**
 * 工具白名单解析（探针上限 ∩ 节点声明 ∩ 实际注册工具）——**只收紧**，且绝不产出未注册工具名
 * （DSH tools.restrict 对未注册名硬抛错：显式 tool_allow 未被 executor 过滤，必须在引擎侧过滤）。
 * @param {object} args {probe, node, registered, fallbackAllow}
 * @returns {{toolAllow:string[], dropped:string[], floored:boolean}}
 */
export function resolveToolAllow(args = {}) {
  const { probe, node, registered = [], fallbackAllow = null } = args
  const reg = new Set([...BASE_READ_TOOLS, ...(registered ?? [])].map(norm))
  const ceiling = probe?.policy?.toolAllowCeiling ?? [...BASE_READ_TOOLS]
  const requested = Array.isArray(node?.tool_allow) && node.tool_allow.length > 0
    ? node.tool_allow
    : Array.isArray(fallbackAllow) ? fallbackAllow : [...BASE_READ_TOOLS]
  const within = requested.filter((t) => ceiling.some((c) => matchName(c, t)))
  const usable = within.filter((t) => reg.has(norm(t)))
  const dropped = requested.filter((t) => !within.some((w) => norm(w) === norm(t)))
  if (usable.length === 0) {
    const floor = (probe?.policy?.toolAllowFloor ?? ['read']).filter((t) => reg.has(norm(t)))
    return { toolAllow: floor.length > 0 ? floor : [...BASE_READ_TOOLS], dropped, floored: true }
  }
  return { toolAllow: [...new Set(usable)], dropped, floored: false }
}

/**
 * 责任矩阵：活动 × 主体（8 探针 + 监督者）的角色（主责 A / 执行 R / 复核 S / 协同 C / 知会 I）。
 * 数据即需求 4.15.6 的权责表真值；硬约束：每个活动**有且仅有一个主责**。
 */
export const RESPONSIBILITY_ACTIVITIES = Object.freeze([
  Object.freeze({ id: 'requirement_intake', name: '需求收集' }),
  Object.freeze({ id: 'priority_ranking', name: '优先级排序' }),
  Object.freeze({ id: 'technical_design', name: '技术方案' }),
  Object.freeze({ id: 'implementation', name: '补丁实现' }),
  Object.freeze({ id: 'test_gate', name: '测试门禁' }),
  Object.freeze({ id: 'compliance_check', name: '合规检查' }),
  Object.freeze({ id: 'security_review', name: '安全评审' }),
  Object.freeze({ id: 'security_disclosure', name: '安全披露' }),
  Object.freeze({ id: 'release', name: '版本发布' }),
  Object.freeze({ id: 'production_rollback', name: '生产回滚' }),
  Object.freeze({ id: 'knowledge_capture', name: '知识沉淀' }),
  Object.freeze({ id: 'cross_probe_arbitration', name: '跨探针仲裁' })
])

/** 责任矩阵真值（'A/R' 表示既主责又执行）。 */
export const RESPONSIBILITY_MATRIX = Object.freeze({
  requirement_intake: Object.freeze({ requirements: 'A/R', engineering: 'C', testing: 'C', compliance: 'C', security: 'C', release: 'C', operations: 'C', knowledge: 'I', supervisor: 'I' }),
  priority_ranking: Object.freeze({ requirements: 'R', engineering: 'C', testing: 'C', compliance: 'C', security: 'C', release: 'C', operations: 'C', knowledge: 'I', supervisor: 'A/R' }),
  technical_design: Object.freeze({ requirements: 'C', engineering: 'A/R', testing: 'C', compliance: 'C', security: 'C', release: 'I', operations: 'C', knowledge: 'I', supervisor: 'C' }),
  implementation: Object.freeze({ requirements: 'I', engineering: 'A/R', testing: 'S', compliance: 'C', security: 'C', release: 'I', operations: 'I', knowledge: 'S', supervisor: 'I' }),
  test_gate: Object.freeze({ requirements: 'I', engineering: 'S', testing: 'A/R', compliance: 'C', security: 'C', release: 'C', operations: 'C', knowledge: 'I', supervisor: 'I' }),
  compliance_check: Object.freeze({ requirements: 'I', engineering: 'C', testing: 'I', compliance: 'A/R', security: 'C', release: 'C', operations: 'I', knowledge: 'I', supervisor: 'I' }),
  security_review: Object.freeze({ requirements: 'I', engineering: 'S', testing: 'S', compliance: 'C', security: 'A/R', release: 'C', operations: 'I', knowledge: 'I', supervisor: 'C' }),
  security_disclosure: Object.freeze({ requirements: 'I', engineering: 'S', testing: 'I', compliance: 'C', security: 'R', release: 'C', operations: 'I', knowledge: 'I', supervisor: 'A/R' }),
  release: Object.freeze({ requirements: 'C', engineering: 'C', testing: 'C', compliance: 'C', security: 'C', release: 'A/R', operations: 'I', knowledge: 'I', supervisor: 'C' }),
  production_rollback: Object.freeze({ requirements: 'I', engineering: 'S', testing: 'I', compliance: 'I', security: 'C', release: 'C', operations: 'A/R', knowledge: 'I', supervisor: 'I' }),
  knowledge_capture: Object.freeze({ requirements: 'S', engineering: 'S', testing: 'S', compliance: 'S', security: 'S', release: 'S', operations: 'S', knowledge: 'A/R', supervisor: 'I' }),
  cross_probe_arbitration: Object.freeze({ requirements: 'C', engineering: 'C', testing: 'C', compliance: 'C', security: 'C', release: 'C', operations: 'C', knowledge: 'I', supervisor: 'A/R' })
})

/**
 * 责任矩阵渲染（活动 × 探针，界面用）：返回 `[{activity, name, roles:{probeId:'A/R'}}]`。
 * 自定义探针无矩阵真值 → 该活动不参与（不臆造责任）。
 */
export function responsibilityMatrix(catalog = []) {
  const ids = new Set([...(catalog ?? []).map((p) => p.id), SUPERVISOR_ACTOR])
  return RESPONSIBILITY_ACTIVITIES.map((a) => {
    const row = RESPONSIBILITY_MATRIX[a.id] ?? {}
    const roles = {}
    for (const [actor, role] of Object.entries(row)) if (ids.has(actor)) roles[actor] = role
    return { activity: a.id, name: a.name, roles }
  })
}

/** 唯一主责校验：每个活动恰好一个 A（多 A = 权责不清，写库前必须拒绝）。 */
export function assertSingleAccountable(matrix) {
  for (const row of matrix ?? []) {
    const owners = Object.entries(row.roles ?? {}).filter(([, role]) => String(role).split('/').includes('A'))
    if (owners.length !== 1) return { ok: false, activity: row.activity, owners: owners.map(([actor]) => actor) }
  }
  return { ok: true, activity: null, owners: [] }
}

/** 某主体在某活动中的角色（探针卡片/仲裁用）。 */
export function roleOf(activityId, actor) {
  return RESPONSIBILITY_MATRIX[activityId]?.[actor] ?? null
}

/**
 * 授权档层级映射（探针级 A/R/S/C/I 聚合）——用于控制台矩阵与"责任未落"告警。
 * 只做聚合不臆造：无节点的活动返回空集合，由界面显示"未落"。
 */
export function responsibilityCoverage(nodes = [], catalog = []) {
  const byProbe = new Map()
  for (const n of nodes ?? []) {
    const id = norm(n?.probe)
    if (!id) continue
    if (!byProbe.has(id)) byProbe.set(id, { nodes: 0, completed: 0, failed: 0, blocked: 0 })
    const rec = byProbe.get(id)
    rec.nodes += 1
    const status = String(n?.status ?? '')
    if (status === 'complete' || status === 'accepted') rec.completed += 1
    else if (status.startsWith('failed')) rec.failed += 1
    else if (status === 'blocked_by_veto') rec.blocked += 1
  }
  return (catalog ?? []).map((p) => ({ probeId: p.id, name: p.name, ...(byProbe.get(p.id) ?? { nodes: 0, completed: 0, failed: 0, blocked: 0 }) }))
}

/**
 * 决策一致率（ARF 自主推理保真度）信号抽取：全部由既有 rows 派生，无新增采集。
 *  - firstPass：首轮即成功且无后续真实重执行（缓存回放不计重执行）
 *  - reviewAligned：验收决策与终态一致（接受↔成功；拒绝↔失败/人工/否决）；节点未终态 → null
 *  - calibrationGap：最后一次尝试的自检置信 vs 实测质量分差（两者齐备才算）
 * @returns {{firstPass:boolean|null, reviewAligned:boolean|null, calibrationGap:number|null}}
 */
export function outcomeSignalsOf(node, attempts = [], decisions = []) {
  const id = String(node?.id ?? '')
  if (id === '') return { firstPass: null, reviewAligned: null, calibrationGap: null }
  const list = (attempts ?? [])
    .filter((a) => String(a?.nodeId ?? '') === id)
    .sort((a, b) => String(a?.createdAt ?? '').localeCompare(String(b?.createdAt ?? '')))
  const okStatus = (s) => s === 'complete' || s === 'accepted'
  const first = list[0]
  const reexec = list.slice(1).filter((a) => a?.fromCache !== true)
  const firstPass = first ? okStatus(first.status) && reexec.length === 0 : null
  const dec = (decisions ?? [])
    .filter((d) => String(d?.nodeId ?? '') === id)
    .sort((a, b) => String(a?.createdAt ?? '').localeCompare(String(b?.createdAt ?? '')))
    .pop() ?? null
  let reviewAligned = null
  if (dec) {
    const accepted = dec.status === 'complete' || dec.status === 'accepted' || dec.next_action === 'accept'
    const nodeStatus = String(node?.status ?? '')
    if (okStatus(nodeStatus)) reviewAligned = accepted === true
    else if (nodeStatus.startsWith('failed') || nodeStatus === 'human_review' || nodeStatus === 'blocked_by_veto') reviewAligned = accepted === false
  }
  let calibrationGap = null
  if (first) {
    const last = list[list.length - 1]
    const conf = Number(last?.selfCheck?.confidence)
    const measured = scoreScalarOf(node?.quality) ?? scoreScalarOf(node?.qualityScore)
    if (Number.isFinite(conf) && measured != null) calibrationGap = round4(Math.min(1, Math.abs(conf - measured)))
  }
  return { firstPass, reviewAligned, calibrationGap }
}

/** ARF 默认权重（首轮通过最重要——它直接反映"不用纠偏"）。 */
export const ARF_WEIGHTS = Object.freeze({ firstPass: 0.5, reviewAligned: 0.3, calibration: 0.2 })

/** 校准容差：|自检-实测| 达到该值即校准贡献记 0（缺省 0.5）。 */
export const ARF_CALIBRATION_TOLERANCE = 0.5

/**
 * ARF 聚合：可用信号加权平均（缺失信号剔除并重新归一化权重）。
 * 全缺 → null（**不得**用 0 或 1 冒充实测——0 会误降级，1 会误升级）。
 */
export function arfOf(signals, cfg = {}) {
  const s = signals ?? {}
  const w = { ...ARF_WEIGHTS, ...(cfg?.arfWeights ?? {}) }
  const tol = Number(cfg?.arfCalibrationTolerance) > 0 ? Number(cfg.arfCalibrationTolerance) : ARF_CALIBRATION_TOLERANCE
  const parts = []
  if (s.firstPass != null) parts.push({ value: s.firstPass ? 1 : 0, weight: Number(w.firstPass) || 0 })
  if (s.reviewAligned != null) parts.push({ value: s.reviewAligned ? 1 : 0, weight: Number(w.reviewAligned) || 0 })
  if (s.calibrationGap != null) parts.push({ value: clamp01(1 - Number(s.calibrationGap) / tol), weight: Number(w.calibration) || 0 })
  const usable = parts.filter((p) => p.weight > 0)
  const total = usable.reduce((acc, p) => acc + p.weight, 0)
  if (usable.length === 0 || total <= 0) return null
  return round4(usable.reduce((acc, p) => acc + p.value * p.weight, 0) / total)
}

/**
 * 授权档演进（挣得自主权）：
 *  - 违规（否决命中/人工翻盘/硬失败）→ **立即降一级**（安全方向永远生效，不受 autoElevate 关闭影响）
 *  - 无有效 ARF 证据 → 保持（不升级不降级——拒绝用缺失证据升降级）
 *  - ARF ≥ 阈值 → 连续达标 +1；达 elevateStreak 且未触上限 → 升一级并清零连续计数
 *  - ARF < 阈值 → 连续计数清零、保持当前档（避免振荡；降级只由违规触发）
 * @returns {{level:string, streak:number, direction:'up'|'down'|'hold', reason:string}}
 */
export function nextAuthority(args = {}) {
  const cfg = args.cfg ?? {}
  const ceiling = AUTHORITY_ORDER.includes(String(args.ceiling)) ? String(args.ceiling) : 'P2'
  const level = clampAuthority(args.level ?? DEFAULT_AUTHORITY, ceiling)
  const idx = authorityRank(level)
  const capIdx = authorityRank(ceiling)
  const streak = Math.max(0, Number(args.streak) || 0)
  if (args.violated === true) {
    const next = AUTHORITY_ORDER[Math.max(0, idx - 1)]
    return { level: next, streak: 0, direction: 'down', reason: 'violation' }
  }
  if (args.arf == null || !Number.isFinite(Number(args.arf))) {
    return { level, streak, direction: 'hold', reason: 'insufficient-evidence' }
  }
  const threshold = Number(cfg.authorityArfThreshold) > 0 ? Number(cfg.authorityArfThreshold) : 0.9
  if (Number(args.arf) < threshold) return { level, streak: 0, direction: 'hold', reason: 'below-threshold' }
  if (cfg.authorityAutoElevate === false) return { level, streak: streak + 1, direction: 'hold', reason: 'auto-elevate-disabled' }
  const need = Math.max(1, Number(cfg.authorityElevateStreak) || 3)
  const grown = streak + 1
  if (grown >= need && idx < capIdx) {
    return { level: AUTHORITY_ORDER[idx + 1], streak: 0, direction: 'up', reason: 'earned' }
  }
  return { level, streak: grown, direction: 'hold', reason: idx >= capIdx ? 'ceiling-reached' : 'accumulating' }
}

/**
 * 探针健康度聚合（控制台/报表用，纯函数）：只统计确有实体的字段，缺样本 → null（不臆造 0）。
 * @param {string} probeId 探针 id
 * @param {{nodes?:Array, attempts?:Array, usage?:Array, ledger?:Array}} rows
 * @returns {object} 健康度
 */
export function probeHealthOf(probeId, rows = {}) {
  const id = norm(probeId)
  const nodes = (rows.nodes ?? []).filter((n) => norm(n?.probe) === id)
  const ids = new Set(nodes.map((n) => String(n?.id ?? '')))
  const nodeAttempts = (rows.attempts ?? []).filter((a) => ids.has(String(a?.nodeId ?? '')))
  const usage = (rows.usage ?? []).filter((u) => ids.has(String(u?.nodeId ?? '')))
  const ledger = (rows.ledger ?? []).filter((g) => norm(g?.probeId) === id)
  const cost = usage.reduce((s, u) => s + (Number(u?.cost) || 0), 0)
  const tokens = usage.reduce((acc, u) => ({
    input: acc.input + (Number(u?.tokens?.input) || 0),
    output: acc.output + (Number(u?.tokens?.output) || 0),
    cached: acc.cached + (Number(u?.tokens?.cached) || 0)
  }), { input: 0, output: 0, cached: 0 })
  const scores = nodes.map((n) => scoreScalarOf(n?.quality) ?? scoreScalarOf(n?.qualityScore)).filter((v) => v != null)
  const quality = scores.length > 0 ? round4(scores.reduce((s, v) => s + v, 0) / scores.length) : null
  const latencies = nodeAttempts.map((a) => Number(a?.latencyMs)).filter((v) => Number.isFinite(v) && v > 0)
  const authority = { P0: 0, P1: 0, P2: 0, P3: 0, P4: 0 }
  for (const n of nodes) authority[clampAuthority(n?.authority ?? DEFAULT_AUTHORITY, 'P4')] += 1
  const times = nodes.map((n) => String(n?.updatedAt ?? n?.createdAt ?? '')).filter(Boolean).sort()
  return {
    probeId: id,
    nodes: nodes.length,
    completed: nodes.filter((n) => ['complete', 'accepted'].includes(n?.status)).length,
    failed: nodes.filter((n) => String(n?.status ?? '').startsWith('failed')).length,
    blocked: nodes.filter((n) => n?.status === 'blocked_by_veto').length,
    cost: round4(cost),
    tokens,
    quality,
    scoreSamples: scores.length,
    latencyAvgMs: latencies.length > 0 ? Math.round(latencies.reduce((s, v) => s + v, 0) / latencies.length) : null,
    cacheHits: nodeAttempts.filter((a) => a?.fromCache === true).length,
    vetoes: ledger.filter((g) => g?.verdict === 'veto').length,
    reviews: ledger.filter((g) => g?.verdict === 'review').length,
    authority,
    models: [...new Set(nodes.map((n) => n?.finalModel).filter(Boolean))],
    lastAt: times.length > 0 ? times[times.length - 1] : null
  }
}
