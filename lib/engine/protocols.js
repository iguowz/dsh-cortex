import { BUILTIN_PROBES, probeCatalog } from './probe.js'
import { clamp01, isBlank } from './util.js'

/** 合法严重度集合（表校验与外部记录归一化共用一处，避免两处漂移）。 */
const VALID_SEVERITIES = new Set(['high', 'medium', 'low'])

/**
 * 检查项严重度（与治理层 vetoCheck 的严重度同轴）：
 * HIGH = 该检查不通过即可否决/必须返工；MEDIUM = 待人工确认；LOW = 仅提示。
 * 必查证据缺口的严重度取"为该键背书的最严检查"。
 */
export const CHECK_SEVERITY = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' })

/** 合法评审主体：'probe' = 由该探针自身承担评审（有硬门槛的领域）；'supervisor' = 跨探针由监督者评审。 */
const VALID_REVIEWERS = new Set(['probe', 'supervisor'])

/**
 * 内置评审协议（**一项一表**，顺序 = probe.BUILTIN_PROBES 声明序）。
 *
 * 字段语义：
 *  - `requiredEvidence`：该领域的"必查证据键"——节点契约（output_schema）声明了就必须给（空 === 缺失）；
 *  - `checklist[].evidenceKey`：这条检查对应的证据落在产出契约的哪个键上；`null` 表示"评审结论"类检查
 *    （无法由单个产出字段承载，由评审者在验收说明里给出判断），**不参与**证据完整性校验；
 *  - `severity`：该检查不通过时的处置力度（与治理层 vetoCheck 的严重度语义同轴）；
 *  - `reviewer`：谁签这个字——安全/合规/测试/发布有专门门禁，其余由监督者终审（避免部门自己给自己发证）。
 *
 * 内部一致性约束（由 test/protocols.test.js 断言，不靠人工记）：
 *  ① 每个 requiredEvidence 键必在某条 checklist 的 evidenceKey 出现（承诺必有检查落到它）；
 *  ② severity 与 reviewer 取值合法；minQuality ∈ [0,1]；checklist 至少一项。
 *
 * 备注：requiredEvidence 的键名与 probe.js 内置探针的 `policy.requireKeys` **刻意一致**
 * （security: findings / compliance: compliance）——同一承诺在两处必须同名，否则治理层按探针查、
 * 协议层按契约查，会出现"必查项对不上"的静默漏检。
 */
export const REVIEW_PROTOCOLS = Object.freeze([
  Object.freeze({
    probeId: 'requirements',
    name: '需求评审协议',
    aspect: '目标、验收标准与范围边界',
    reviewer: 'supervisor',
    minQuality: 0.8,
    requiredEvidence: Object.freeze(['acceptance_criteria']),
    checklist: Object.freeze([
      Object.freeze({ id: 'req-goal-alignment', check: '产出目标与任务目标逐条对齐，未夹带任务未要求的新目标', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'req-acceptance-criteria', check: '验收标准可判定（每条形如"给定…当…则…"），无"尽量/基本"等不可验收措辞', evidenceKey: 'acceptance_criteria', severity: 'high' }),
      Object.freeze({ id: 'req-scope-boundary', check: '范围边界明确：写明不做什么（out of scope），并给出边界依据', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'req-priority', check: '优先级排序有依据（价值/依赖/成本至少给出一个可核对的理由）', evidenceKey: null, severity: 'low' })
    ])
  }),
  Object.freeze({
    probeId: 'engineering',
    name: '研发评审协议',
    aspect: '方案可行性、影响面与最小改动',
    reviewer: 'supervisor',
    minQuality: 0.8,
    requiredEvidence: Object.freeze(['plan']),
    checklist: Object.freeze([
      Object.freeze({ id: 'eng-plan-feasible', check: '方案在当前技术栈/依赖版本下可行，未依赖不存在的接口或未开放的能力', evidenceKey: 'plan', severity: 'high' }),
      Object.freeze({ id: 'eng-impact-analysis', check: '影响面完整：列出被改动的文件/接口/调用方，无"仅此一处"式的漏判', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'eng-minimal-change', check: '改动最小化：无与目标无关的重构、格式化或依赖升级', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'eng-compat', check: '兼容性有说明（对外契约/数据格式/配置默认值是否破坏性变更）', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'eng-complexity', check: '复杂度新增有理由（新增抽象层需说明为何不就地实现）', evidenceKey: null, severity: 'low' })
    ])
  }),
  Object.freeze({
    probeId: 'testing',
    name: '测试评审协议',
    aspect: '覆盖、边界与可复现性',
    reviewer: 'probe',
    minQuality: 0.85,
    requiredEvidence: Object.freeze(['tests']),
    checklist: Object.freeze([
      Object.freeze({ id: 'test-coverage', check: '覆盖主流程与关键分支（每条验收标准至少一个用例对应）', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'test-boundary', check: '边界与异常路径覆盖（空/超长/非法输入/并发/超时）', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'test-evidence', check: '证据完整：给出实际执行的用例与结果（非"应该能通过"的推断）', evidenceKey: 'tests', severity: 'high' }),
      Object.freeze({ id: 'test-regression', check: '回归范围明确（受影响模块的既有用例必须纳入，未纳入需说明理由）', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'test-reproducible', check: '可复现：命令、前置数据与预期输出齐备，他人可原样重跑', evidenceKey: null, severity: 'medium' })
    ])
  }),
  Object.freeze({
    probeId: 'security',
    name: '安全评审协议',
    aspect: '漏洞、威胁与攻击面（可否决）',
    reviewer: 'probe',
    minQuality: 0.9,
    requiredEvidence: Object.freeze(['findings', 'evidence']),
    checklist: Object.freeze([
      Object.freeze({ id: 'sec-injection', check: '注入类风险（SQL/命令/模板/提示注入）逐项排查并给出结论', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'sec-authz', check: '越权与鉴权（水平/垂直越权、默认开放、权限校验缺失）逐项排查', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'sec-findings', check: '发现项以 findings 数组给出（每条含严重度与可定位的 issue；空数组须说明排查依据）', evidenceKey: 'findings', severity: 'high' }),
      Object.freeze({ id: 'sec-evidence', check: '证据完整：结论可追溯到具体文件/行/请求与复现步骤，非泛泛而论', evidenceKey: 'evidence', severity: 'high' }),
      Object.freeze({ id: 'sec-sensitive-data', check: '敏感数据识别与最小化（凭证/个人信息不落日志、不发明文、不跨边界扩散）', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'sec-dependency', check: '依赖与供应链（已知漏洞版本、不可信来源、锁文件一致性）已核对', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'sec-secrets', check: '密钥/令牌未硬编码、未提交仓库、未出现在产出文本中', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'sec-boundary', check: '输入边界校验（长度/类型/枚举/路径穿越）在服务端而非仅前端', evidenceKey: null, severity: 'medium' })
    ])
  }),
  Object.freeze({
    probeId: 'compliance',
    name: '合规评审协议',
    aspect: '留存、披露与授权（可否决）',
    reviewer: 'probe',
    minQuality: 0.9,
    requiredEvidence: Object.freeze(['compliance', 'audit']),
    checklist: Object.freeze([
      Object.freeze({ id: 'cmp-retention', check: '数据留存期限与删除机制明确（到期删除/可举证），未超期留存', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'cmp-disclosure', check: '披露义务落实：须告知/公示/上报的内容完整，无应披露未披露', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'cmp-compliance-verdict', check: '合规判定以 compliance 结论项给出（逐条对照条款，标明符合/不符合/不适用）', evidenceKey: 'compliance', severity: 'high' }),
      Object.freeze({ id: 'cmp-audit-trail', check: '审计留痕完整：决策、变更与批准均有可追溯记录（audit）', evidenceKey: 'audit', severity: 'high' }),
      Object.freeze({ id: 'cmp-authorization', check: '授权有据：处理依据（同意/合同/法定义务）明确，授权范围未被超用', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'cmp-cross-border', check: '跨境/第三方传输与委托处理有依据并已声明', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'cmp-evidence', check: '结论可回溯到条款出处或等价证据，无"依经验判断"式无据结论', evidenceKey: 'evidence', severity: 'medium' })
    ])
  }),
  Object.freeze({
    probeId: 'release',
    name: '发布评审协议',
    aspect: '版本、发布说明与回滚',
    reviewer: 'probe',
    minQuality: 0.9,
    requiredEvidence: Object.freeze(['release_notes', 'rollback_plan']),
    checklist: Object.freeze([
      Object.freeze({ id: 'rel-version-consistency', check: '版本一致性：代码/清单/镜像/文档中的版本号一致，无残留旧版本', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'rel-semver', check: '版本号与变更性质相符（破坏性变更须升主版本并标注）', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'rel-rollback-plan', check: '回滚方案可执行：回滚触发条件、步骤、耗时与数据回退口径齐备', evidenceKey: 'rollback_plan', severity: 'high' }),
      Object.freeze({ id: 'rel-notes', check: '发布说明完整：变更点、影响面、升级注意事项与兼容性说明', evidenceKey: 'release_notes', severity: 'medium' }),
      Object.freeze({ id: 'rel-canary', check: '灰度/分批策略明确：观察指标与放量/停止判据给定', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'rel-change-record', check: '变更记录与审批留痕（谁批、何时、依据）齐备', evidenceKey: null, severity: 'low' })
    ])
  }),
  Object.freeze({
    probeId: 'operations',
    name: '运维评审协议',
    aspect: '容量、监控与故障处置',
    reviewer: 'probe',
    minQuality: 0.8,
    requiredEvidence: Object.freeze(['metrics', 'alerts', 'rollback_plan']),
    checklist: Object.freeze([
      Object.freeze({ id: 'ops-capacity', check: '容量评估含峰值与增长（不是均值口径），给出与阈值的关系', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'ops-metrics', check: '监控指标可采集：指标名、采集口径与观察位置明确', evidenceKey: 'metrics', severity: 'medium' }),
      Object.freeze({ id: 'ops-alerts', check: '告警规则可落地：阈值、持续时间、分级与通知对象齐备，避免"告警噪音"', evidenceKey: 'alerts', severity: 'high' }),
      Object.freeze({ id: 'ops-rollback', check: '回滚预案可执行且已演练/有演练计划（含数据回退与依赖服务协同）', evidenceKey: 'rollback_plan', severity: 'high' }),
      Object.freeze({ id: 'ops-incident-timeline', check: '故障时间线与根因（现象 → 影响 → 定位 → 恢复）完整，未止于现象描述', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'ops-prevention', check: '预防项可落地（改监控/改流程/加用例），有责任与时限', evidenceKey: null, severity: 'low' })
    ])
  }),
  Object.freeze({
    probeId: 'knowledge',
    name: '知识评审协议',
    aspect: '沉淀条目与复用指引',
    reviewer: 'supervisor',
    minQuality: 0.8,
    requiredEvidence: Object.freeze(['summary']),
    checklist: Object.freeze([
      Object.freeze({ id: 'kno-entry', check: '沉淀内容为可复用条目（背景/结论/依据/适用条件），非过程流水账', evidenceKey: null, severity: 'high' }),
      Object.freeze({ id: 'kno-summary', check: '摘要准确压缩原文语义，未引入原文没有的结论', evidenceKey: 'summary', severity: 'high' }),
      Object.freeze({ id: 'kno-reuse-guide', check: '复用指引明确：何时该用、何时不适用、边界与前提写清', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'kno-decision-record', check: '决策记录含被否决的备选方案与理由（只留结论的知识无法复用）', evidenceKey: null, severity: 'medium' }),
      Object.freeze({ id: 'kno-links', check: '引用链完整（关联任务/文件/条款），便于追溯', evidenceKey: null, severity: 'low' })
    ])
  })
])

/**
 * 内置提示词模板库（**版本化真值**）：至少覆盖单任务类型 x 常规产出形态 + 一个通配兜底。
 *
 * 约束（为什么这样写）：
 *  - 只描述**文本产出要求**，不得承诺执行器没有的工具（默认只读四件套 read/glob/grep/read_image）；
 *  - `_selfcheck` 由执行器统一注入（executor.withGate1SelfCheck），模板不重复要求，避免双重口径；
 *  - `outputHint` 只写"字段怎么填"，字段名以调用方 output_schema 为准（模板不新造契约键）。
 */
export const PROMPT_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'extract-records',
    name: '结构化提取（records 契约）',
    version: 1,
    taskTypes: Object.freeze(['structured_extraction']),
    probeId: null,
    system: '你是结构化信息提取器：逐字依据输入文本抽取字段，不推理、不补全、不概括。',
    instruction: '按 output_schema 声明的字段逐条抽取为 records；每条必须能在输入中找到对应原文片段；字段缺失时按 schema 允许的方式留空，**不得**用推测值填充；同一实体重复出现只保留最完整的一条（并在 note 中说明合并）。',
    outputHint: 'records 为数组，元素字段名与 output_schema 完全一致；无内容的条目不要输出空对象。',
    expectations: Object.freeze([
      '字段名与 output_schema 完全一致，未新增同义键',
      '每条记录均可回溯到输入原文',
      '无值的字段留空而非编造',
      '输出为单一 JSON 对象'
    ])
  }),
  Object.freeze({
    id: 'classify-labels',
    name: '分类判定',
    version: 1,
    taskTypes: Object.freeze(['classification']),
    probeId: null,
    system: '你是分类器：只在给定标签集内判定，禁止创造新标签或输出"不确定"以外的模糊结论。',
    instruction: '为每条待分类项选择**恰好一个**标签（除非 schema 明确允许多标签）；判定依据写在理由字段，理由须引用输入中的具体措辞；标签集之外的结论一律不输出；确无依据时选择 schema 中的"未知/其他"标签并说明缺口。',
    outputHint: '分类字段取值必须来自给定标签集（大小写与拼写一致）；理由字段一句话，不复述输入全文。',
    expectations: Object.freeze([
      '标签取值全部来自给定标签集',
      '每条只有判定所需的最少字段',
      '理由可核对（引用输入措辞）',
      '未自造标签或输出并列多个标签（除非 schema 允许）'
    ])
  }),
  Object.freeze({
    id: 'summarize-condense',
    name: '摘要压缩',
    version: 1,
    taskTypes: Object.freeze(['summarization']),
    probeId: null,
    system: '你是摘要器：保留原文事实与限定条件，压缩表达，不添加原文没有的信息。',
    instruction: '按 output_schema 的长度与结构要求压缩输入；数字、专有名词、时间与否定限定必须原样保留（不得改写量级或省略"不/未"）；原文未说明的内容写"原文未说明"，**不得**依据常识补全。',
    outputHint: '摘要字段为连贯文本，不复述原文段落顺序；如 schema 有要点数组，每点一句话且互不重复。',
    expectations: Object.freeze([
      '未新增原文不存在的事实',
      '数字与专有名词原样保留',
      '否定与限定条件未被压缩丢失',
      '长度与结构与 schema 一致'
    ])
  }),
  Object.freeze({
    id: 'rewrite-preserve',
    name: '改写润色（语义不变）',
    version: 1,
    taskTypes: Object.freeze(['rewrite']),
    probeId: null,
    system: '你是改写器：只调整表达方式，语义、事实与结论必须与原文一致。',
    instruction: '在不改变语义的前提下改写：可调整语序、标题层级与术语统一，**不得**引入新事实、**不得**改变结论强度（"可能"不得写成"确定"）；术语与原文保持一致；逐条列出改动点，供人复核。',
    outputHint: '改写结果放在 schema 声明的文本字段；改动点字段为数组，每条说明"原 → 现"与原因。',
    expectations: Object.freeze([
      '语义与原文等价，结论强度未变',
      '未引入原文没有的事实',
      '术语前后一致',
      '改动点可逐条核对'
    ])
  }),
  Object.freeze({
    id: 'analyze-document',
    name: '文档分析（结论 + 依据）',
    version: 1,
    taskTypes: Object.freeze(['document_analysis', 'report_analysis', 'contract_analysis', 'log_analysis']),
    probeId: null,
    system: '你是文档分析员：先读全篇再下结论，结论必须能被原文引用支撑。',
    instruction: '按"结论 → 依据 → 影响"组织输出：每条结论至少给出一处原文引用（条款号/行号/段落要点）；相互冲突的条款分别列出并标明冲突点，不擅自择一；不确定处标注不确定与原因；覆盖 schema 要求的全部分析维度，缺的依据不足则明写"依据不足"。',
    outputHint: '结论与依据字段一一对应；引用写原文关键短语与位置，不整段抄录。',
    expectations: Object.freeze([
      '每条结论都有原文依据',
      '冲突条款被显式列出而非被掩盖',
      '不确定处如实标注',
      'schema 要求维度全部作答'
    ])
  }),
  Object.freeze({
    id: 'plan-steps',
    name: '任务规划（步骤 + 依赖 + 验收）',
    version: 1,
    taskTypes: Object.freeze(['planning']),
    probeId: null,
    system: '你是规划者：把目标拆成可独立执行、可验收的步骤，不自造需求范围。',
    instruction: '输出步骤序列，每步包含：目标、输入、产出契约、验收标准、依赖步骤；步骤粒度以"单个执行者一轮可完成"为准；标出关键路径与可并行分支；**不得**新增原目标之外的交付物，目标不清处列为待澄清项而非自行假设。',
    outputHint: '步骤数组按执行顺序排列；依赖用步骤标识引用；验收标准可判定（给定/当/则）。',
    expectations: Object.freeze([
      '步骤可独立执行且粒度合理',
      '依赖关系无环、顺序自洽',
      '每步都有可判定的验收标准',
      '未扩大任务范围'
    ])
  }),
  Object.freeze({
    id: 'evaluate-quality',
    name: '质量评估（7 维 + 硬门槛）',
    version: 1,
    taskTypes: Object.freeze(['evaluation']),
    probeId: null,
    system: '你是严苛的评估者：只依据给定产出与依据评分，不替被评对象补全缺失内容。',
    instruction: '按 7 维（correctness/completeness/instruction_following/consistency/groundedness/format_validity/safety）各自独立评分并说明扣分点；**任一硬门槛维度（safety/groundedness/format_validity）不达标必须直接判不通过**，不得用平均分掩盖；每个扣分点必须指向产出中的具体位置；证据不足时降低置信度而非给高分。',
    outputHint: '分数为 0–1 数值，评分理由一句话一条；结论字段用 schema 允许的通过/不通过取值。',
    expectations: Object.freeze([
      '7 维均有独立评分与理由',
      '硬门槛失败直接判不通过',
      '扣分点可定位到产出内容',
      '证据不足时给出低置信度'
    ])
  }),
  Object.freeze({
    id: 'code-change-minimal',
    name: '代码变更（最小改动）',
    version: 1,
    taskTypes: Object.freeze(['code_change', 'bug_fix', 'refactor']),
    probeId: 'engineering',
    system: '你是严谨的实现者：只做被要求的改动，根因优先，其次最小修复。',
    instruction: '先说明根因或设计要点（含定位到的文件与函数），再给出改动；改动**限于**达成目标的最小范围（不做无关重构/格式化/依赖升级）；说明兼容性与回归风险、验证方式（可执行的检查命令或步骤）；不臆造不存在的 API 与文件路径；无法验证之处明写"未验证"。',
    outputHint: '按 schema 给出改动说明与验证方式字段；补丁/代码片段保持原文件缩进与命名风格。',
    expectations: Object.freeze([
      '改动范围最小且说明了理由',
      '根因/设计依据清晰',
      '给出可执行的验证方式',
      '未虚构接口、路径与依赖'
    ])
  }),
  Object.freeze({
    id: 'stats-extract-records',
    name: '统计口径（只提记录，不自己算）',
    version: 1,
    taskTypes: Object.freeze(['statistics']),
    probeId: null,
    system: '你是统计口径的提取器：只负责把可计数的记录结构化，聚合由引擎计算。',
    instruction: '把输入中被计数的对象逐条抽取为 records（每行一条事实），数值字段保留原始写法（不四舍五入、不改单位）；**不要**自行给出总数、均值、比例或排名——聚合由引擎以确定性算子计算，模型自算必然产生口径漂移；无法判断是否计入的记录放进 schema 声明的待定字段并说明原因。',
    outputHint: 'records 为对象数组，键名与 output_schema 一致；同一来源的不同写法（大小写/别名）在键值上归一但不得合并条目。',
    expectations: Object.freeze([
      'records 覆盖全部可计数对象，无遗漏或重复',
      '数值保留原始写法与单位',
      '未自行输出聚合结果',
      '不确定项进入待定字段而非被丢掉'
    ])
  }),
  Object.freeze({
    id: 'general-fallback',
    name: '通用兜底',
    version: 1,
    taskTypes: Object.freeze(['general']),
    probeId: null,
    system: '你是通用执行者：严格按 output_schema 交付，信息不足时如实说明而非编造。',
    instruction: '先确认任务目标与输出契约，再作答：字段名与 schema 完全一致、只输出 JSON 对象；输入不足以完成的字段，按 schema 允许的空值形式给出并在缺失说明中写清缺什么、为什么；不承诺执行器未提供的能力，不输出契约之外的附加说明。',
    outputHint: '字段名以 output_schema 为准（不新增同义键）；缺信息时优先填缺失说明字段而不是猜。',
    expectations: Object.freeze([
      '严格匹配 output_schema',
      '字段名未改名、未新增同义键',
      '信息不足处如实标注',
      '不承诺执行器不具备的工具能力'
    ])
  })
])

/** 归一化字符串数组（去空去重保序）。 */
function strList(v) {
  const arr = Array.isArray(v) ? v : v == null ? [] : [v]
  const out = []
  for (const item of arr) {
    const s = String(item ?? '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out
}

/**
 * 单个检查项归一：外部记录缺字段/写错枚举时**保守回退**（severity 未知 → medium，evidenceKey 非串 → null）。
 * 为什么不让非法值透传：severity 参与治理裁决，`undefined` 会被 verdictOf 当"非 high 非 medium"静默放过。
 */
function normalizeItem(raw, index = 0) {
  const it = raw && typeof raw === 'object' ? raw : {}
  const sev = String(it.severity ?? '').trim().toLowerCase()
  return {
    id: String(it.id ?? `check-${index + 1}`),
    check: String(it.check ?? ''),
    evidenceKey: typeof it.evidenceKey === 'string' && it.evidenceKey.trim() !== '' ? it.evidenceKey.trim() : null,
    severity: VALID_SEVERITIES.has(sev) ? sev : 'medium'
  }
}

/**
 * 协议合并（内置 base + 磁盘覆盖）：身份与检查表以记录为准（记录是"运行期可改的配置"），
 * 但枚举/数值越界一律回退内置或安全默认——**记录不得把协议改成非法形态**（否则治理裁决失去意义）。
 * @param {object} base 内置协议
 * @param {object} [rec] protocols.jsonl 记录
 * @returns {object} 生效协议（新对象，不改动入参）
 */
function mergeProtocol(base, rec) {
  const r = rec && typeof rec === 'object' ? rec : {}
  const reviewer = String(r.reviewer ?? base.reviewer)
  const minQ = Number(r.minQuality)
  const checklist = Array.isArray(r.checklist) && r.checklist.length > 0
    ? r.checklist.map(normalizeItem)
    : base.checklist.map((c, i) => normalizeItem(c, i))
  return {
    probeId: base.probeId,
    name: String(r.name ?? base.name),
    aspect: String(r.aspect ?? base.aspect),
    reviewer: VALID_REVIEWERS.has(reviewer) ? reviewer : base.reviewer,
    minQuality: Number.isFinite(minQ) ? clamp01(minQ) : base.minQuality,
    // requiredEvidence 只在记录**显式给出非空数组**时覆盖，否则沿用内置：
    // 空数组/null 一律视为"这条记录没打算改必查项"——若把空数组当"用户想取消全部必查项"，
    // 一条只改 minQuality 的配置行会顺手清空安全/合规的必查证据（静默失去治理能力）。
    // 需要缩减必查项时给出非空的最小集合（如 ['findings']），完全取消由改内置表承担（显式代码变更可评审）。
    requiredEvidence: Array.isArray(r.requiredEvidence) && r.requiredEvidence.length > 0
      ? strList(r.requiredEvidence)
      : strList(base.requiredEvidence),
    checklist
  }
}

/**
 * 契约声明的键集合：接受**对象 schema 或 JSON 字符串 schema**；无 schema/解析失败 → 空集。
 *
 * 为什么这里独立实现（governance.js 内已有同名私有函数）：本模块与治理层是**两个发布单元**，
 * 且本模块需要"显式空集"来表达"没有承诺"这一语义（治理层是内部实现细节，不导出）。
 * 口径与治理层一致：只取顶层 `properties` 的键。
 * @param {object|string|null|undefined} schema output_schema
 * @returns {Set<string>} 顶层属性键集合
 */
export function declaredKeysOf(schema) {
  let s = schema ?? null
  // 最多解析两层：兼容"schema 被序列化了两次"的调用方（与治理层同一容错口径）
  for (let i = 0; i < 2 && typeof s === 'string'; i++) {
    try { s = JSON.parse(s) } catch { break }
  }
  if (!s || typeof s !== 'object' || Array.isArray(s)) return new Set()
  const props = s.properties
  if (!props || typeof props !== 'object' || Array.isArray(props)) return new Set()
  return new Set(Object.keys(props))
}

/** protocols.jsonl 行 → 同 probeId 仅保留最后一行（last-write-wins，与 store.get 语义一致）。 */
function overlayMapOf(rows = []) {
  const map = new Map()
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = String(row?.probeId ?? '').trim().toLowerCase()
    if (id) map.set(id, row) // 后写覆盖先写：同 id 取最后一行
  }
  return map
}

/**
 * 探针 → 生效协议（内置 + 运行期覆盖）。
 * **未知探针返回 null**（自定义探针未登记协议时不得凭空造一份评审标准——那会让评审形同虚设）。
 * 覆盖语义：按 probeId 取**最后一行**（整行权威），该行未涉及的字段回落到内置——
 * 即"覆盖行是完整声明"，而不是"逐字段叠加上一行的补丁"（多行补丁式叠加会让最终形态依赖行序，
 * 排查时无法从最后一行复原现场）。
 * @param {string} probeId 探针 id
 * @param {Array<object>} [rows] protocols.jsonl 记录
 * @returns {object|null} 生效协议
 */
export function protocolForProbe(probeId, rows = []) {
  const key = String(probeId ?? '').trim().toLowerCase()
  if (!key) return null
  const map = overlayMapOf(rows)
  const base = REVIEW_PROTOCOLS.find((p) => p.probeId === key)
  // ① 内置探针：内置协议 + 记录覆盖（记录缺失时等价于纯内置）
  if (base) return mergeProtocol(base, map.get(key))
  // ② 自定义探针：仅当磁盘记录显式声明了检查表才成立（检查表是评审的实质内容，不能靠默认值凭空生成）
  const rec = map.get(key)
  if (rec && Array.isArray(rec.checklist) && rec.checklist.length > 0) {
    const reviewer = String(rec.reviewer ?? 'supervisor')
    const minQ = Number(rec.minQuality)
    return {
      probeId: key,
      name: String(rec.name ?? `${key} 评审协议`),
      aspect: String(rec.aspect ?? ''),
      reviewer: VALID_REVIEWERS.has(reviewer) ? reviewer : 'supervisor',
      minQuality: Number.isFinite(minQ) ? clamp01(minQ) : 0.8,
      requiredEvidence: strList(rec.requiredEvidence),
      checklist: rec.checklist.map(normalizeItem)
    }
  }
  return null
}

/**
 * 全量协议视图：**内置序在前**（报告/控制台稳定序），自定义探针按记录**首见序**追加。
 * @param {Array<object>} [rows] protocols.jsonl 记录
 * @returns {Array<object>} 生效协议数组
 */
export function protocolsAll(rows = []) {
  const list = Array.isArray(rows) ? rows : []
  const map = overlayMapOf(list)
  // 覆盖查表统一按**归一化 id**（overlayMapOf 已小写化）：内置 probeId 若未归一，同一条记录会查不到，
  // 运行期覆盖静默失效（改了协议却仍按内置判）
  const out = REVIEW_PROTOCOLS.map((base) => mergeProtocol(base, map.get(base.probeId.toLowerCase())))
  const builtinIds = new Set(REVIEW_PROTOCOLS.map((p) => p.probeId))
  const seen = new Set()
  for (const row of list) {
    const id = String(row?.probeId ?? '').trim().toLowerCase()
    if (!id || builtinIds.has(id) || seen.has(id)) continue
    seen.add(id)
    const p = protocolForProbe(id, list)
    if (p) out.push(p) // 只有声明了检查表的自定义协议才入列（未声明的记录不产生半成品协议）
  }
  return out
}

/**
 * 节点 → 检查表（把协议落到**这个节点**的产出契约上）。
 *
 * 关键语义：`declared` = 该检查的证据键是否被节点 output_schema 声明。
 *  - `evidenceKey === null`（评审结论类检查）→ declared 恒为 true：它与产出字段无关，不能因为
 *    "没有对应字段"就报未声明（否则所有纯判断类检查都会被误标，评审面板充满假红）；
 *  - 无 schema / schema 无 properties → 全部 evidenceKey 检查 declared=false（**未承诺即未声明**）。
 * @param {object} node 任务节点
 * @param {{rows?:Array<object>, probeId?:string|null, taskType?:string|null}} opts taskType 仅用于调用方语义
 *   （同一探针下不同任务类型可能取不同模板），本函数不据此改写检查表：检查表由**探针协议**唯一确定，
 *   若按任务类型裁剪检查项，同一个探针的评审标准就会随任务漂移（无法横向比较、无法沉淀）。
 * @returns {{probeId:string|null, protocol:object|null, items:Array<object>}}
 */
export function checklistForNode(node, opts = {}) {
  const { rows = [], probeId = null } = opts ?? {}
  const declared = declaredKeysOf(node?.output_schema)
  const protocol = protocolForProbe(probeId, rows)
  const items = (protocol?.checklist ?? []).map((item) => ({
    ...item,
    declared: item.evidenceKey == null ? true : declared.has(item.evidenceKey)
  }))
  return {
    probeId: protocol?.probeId ?? null,
    protocol,
    items
  }
}

/**
 * 必查证据缺口：协议要求、但节点契约**没有声明**的证据键。
 *
 * 语义边界（为什么按"未声明"而不是"未产出"判定）：本函数是**规划期**门（拆解时契约就写错 → 早发现），
 * "声明了但产出为空"属于**执行期**证据缺失，由 governance.vetoCheck 的 REQUIRED_EVIDENCE_MISSING 判定。
 * 两者互补，不重复报警。
 * @param {object} node 任务节点
 * @param {Array<object>} [rows] protocols.jsonl 记录
 * @param {string|null} [probeId] 探针 id
 * @returns {Array<{key:string, severity:string, check:string}>} 缺失项（空数组 = 无缺口）
 */
export function missingEvidenceForNode(node, rows = [], probeId = null) {
  const protocol = protocolForProbe(probeId, rows)
  if (!protocol || protocol.requiredEvidence.length === 0) return []
  const declared = declaredKeysOf(node?.output_schema)
  const out = []
  for (const key of protocol.requiredEvidence) {
    if (declared.has(key)) continue
    // 严重度取"为该键背书的最严一条检查"（high 优先 → medium → low）：承诺缺失的后果由最严检查决定
    const owners = protocol.checklist.filter((c) => c.evidenceKey === key)
    const severity = owners.some((c) => c.severity === 'high')
      ? 'high'
      : owners.some((c) => c.severity === 'medium') ? 'medium' : 'low'
    out.push({ key, severity, check: owners[0]?.check ?? '' })
  }
  return out
}

/**
 * 模板匹配键（`probeId|排序后的任务类型`）：用于去重与"同一匹配位"的比较。
 * 任务类型排序后拼接 —— 声明顺序不同（同一个模板被不同调用方以不同顺序写 'a','b'）不得产生两个键。
 * @param {object} t 模板
 * @returns {string}
 */
export function templateKeyOf(t) {
  const probe = t?.probeId ?? '*'
  const types = strList(t?.taskTypes).sort()
  return `${probe}|${types.join(',')}`
}

/** 版本号（非法/缺失 → 0，保证比较不产生 NaN；新模板 version 恒为 1）。 */
function versionOf(t) {
  const v = Number(t?.version)
  return Number.isFinite(v) ? v : 0
}

/**
 * 选模板：**最具体者胜**，四级优先级（先命中先返回，同级按更具体降序）：
 *  ① probe 专属且含该任务类型 → ② 通用且含该任务类型（probeId=null）
 *  → ③ probe 专属且含 'general' → ④ 通用 'general'（兜底）
 * 同等级内：version 高者优先，仍并列 → id 升序（确定性：无哈希序/无随机）。
 * 全不命中 → **null**（不发明模板——宁可让调用方退回默认提示词，也不塞一份不匹配的模板）。
 * @param {{taskType?:string|null, probeId?:string|null, rows?:Array<object>}} query
 * @param {Array<object>} [templates] 模板池（缺省内置库）
 * @returns {object|null} `{...template, matchedBy}` 或 null
 */
export function templateFor(query = {}, templates = PROMPT_TEMPLATES) {
  const { taskType = null, probeId = null, rows = [] } = query ?? {}
  const task = String(taskType ?? '').trim().toLowerCase()
  const probe = String(probeId ?? '').trim().toLowerCase()
  // 内置库为默认池时并入磁盘覆盖（学习出的新版本同 id 覆盖内置，与 templateLibrary 口径一致）
  const pool = templates === PROMPT_TEMPLATES ? templateLibrary(rows).builtin : (Array.isArray(templates) ? templates : [])
  const list = pool.filter(Boolean)
  const hasType = (t, type) => strList(t?.taskTypes).some((x) => x.toLowerCase() === type)
  const isProbeSpecific = (t) => String(t?.probeId ?? '') !== ''
  const tiers = []
  for (const t of list) {
    if (isProbeSpecific(t) && probe && String(t.probeId).toLowerCase() === probe && task && hasType(t, task)) tiers.push({ t, prio: 1, by: 'probe+taskType' })
  }
  for (const t of list) {
    if (!isProbeSpecific(t) && task && hasType(t, task)) tiers.push({ t, prio: 2, by: 'taskType' })
  }
  for (const t of list) {
    if (isProbeSpecific(t) && probe && String(t.probeId).toLowerCase() === probe && hasType(t, 'general')) tiers.push({ t, prio: 3, by: 'probe+general' })
  }
  for (const t of list) {
    if (!isProbeSpecific(t) && hasType(t, 'general')) tiers.push({ t, prio: 4, by: 'general' })
  }
  const best = tiers.sort((a, b) => a.prio - b.prio || versionOf(b.t) - versionOf(a.t) || String(a.t.id).localeCompare(String(b.t.id)))[0]
  return best ? { ...best.t, matchedBy: best.by } : null
}

/**
 * 模板入库（**追加式版本化**，不改写历史行）：
 *  - 已有同 id → `version + 1`（历史版本保留，可回滚、可对比学习效果）；
 *  - 新 id → version 1；
 *  - `candidate.sample === true` 表示"这次调用有样本可计"→ samples 累加（新模板记 1，否则 0）。
 *
 * 为什么用追加而非就地更新：模板库是**学习产物**，必须能回答"这个版本比上一版好吗"——
 * 覆盖式写入会丢掉基线，评测与回落都无从谈起。
 * @param {Array<object>} rows 现有行
 * @param {object} candidate `{id, ...fields, sample?}`
 * @returns {{rows:Array<object>, record:object}} 新行集合与被写入的记录
 */
export function upsertTemplate(rows, candidate) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean)
  const cand = candidate && typeof candidate === 'object' ? candidate : {}
  const id = String(cand.id ?? '').trim()
  if (id === '') return { rows: [...list], record: null } // 无 id → 拒绝入库（不产生无名记录）
  let current = null
  let index = -1
  for (let i = 0; i < list.length; i++) {
    if (String(list[i]?.id ?? '') !== id) continue
    // 取版本号最高的一行作为"当前版本"（同 id 可能有多版本行并存）
    if (!current || versionOf(list[i]) >= versionOf(current)) { current = list[i]; index = i }
  }
  // 版本号：**已有 id 一律在库内版本上 +1（追加式单调递增）**，不采纳 candidate.version。
  // 为什么不能信调用方给的 version：若 candidate 没带 version（最常见：模型学出一份新措辞），
  // 直接取值会得到 0，写回后"新版本"反而比库里旧行还小，templateLibrary 会把旧版当最新——
  // 学习结果静默丢失（实机踩中）。库内版本只由库自身推进，调用方无从破坏单调性。
  const version = current ? versionOf(current) + 1 : (versionOf(cand) || 1)
  const priorSamples = current ? (Number(current.samples) || 0) : 0
  const record = {
    id,
    name: String(cand.name ?? current?.name ?? id),
    version,
    taskTypes: strList(cand.taskTypes ?? current?.taskTypes),
    probeId: cand.probeId != null && String(cand.probeId).trim() !== ''
      ? String(cand.probeId).trim().toLowerCase()
      : (current?.probeId ?? null),
    system: String(cand.system ?? current?.system ?? ''),
    instruction: String(cand.instruction ?? current?.instruction ?? ''),
    outputHint: String(cand.outputHint ?? current?.outputHint ?? ''),
    expectations: strList(cand.expectations ?? current?.expectations),
    // 样本计数跨版本累加（模板质量口径是"这个模板整体被用得多好"，不是单版本的）
    samples: cand.sample === true ? priorSamples + 1 : priorSamples,
    updatedAt: String(cand.at ?? new Date().toISOString())
  }
  const next = index >= 0 ? [...list.slice(0, index), record, ...list.slice(index + 1)] : [...list, record]
  return { rows: next, record }
}

/**
 * 模板库视图（CLI/控制台用）：内置（含运行期覆盖）+ 学习行（**同 id 最新版本胜**）。
 * @param {Array<object>} rows 学习/覆盖行
 * @returns {{builtin:Array<object>, learned:Array<object>, total:number}}
 */
export function templateLibrary(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(Boolean)
  const latest = new Map() // 同 id 最新版本胜（插入序稳定：先内置后学习行，同 id 由学习行覆盖）
  for (const t of PROMPT_TEMPLATES) latest.set(String(t.id), { ...t })
  for (const row of list) {
    const id = String(row?.id ?? '').trim()
    if (!id) continue
    const prev = latest.get(id)
    const rec = {
      id,
      name: String(row.name ?? prev?.name ?? id),
      version: versionOf(row),
      taskTypes: strList(row.taskTypes ?? prev?.taskTypes),
      probeId: row.probeId != null && String(row.probeId).trim() !== ''
        ? String(row.probeId).trim().toLowerCase()
        : (prev?.probeId ?? null),
      system: String(row.system ?? prev?.system ?? ''),
      instruction: String(row.instruction ?? prev?.instruction ?? ''),
      outputHint: String(row.outputHint ?? prev?.outputHint ?? ''),
      expectations: strList(row.expectations ?? prev?.expectations),
      samples: Number(row.samples) || 0,
      updatedAt: row.updatedAt != null ? String(row.updatedAt) : null
    }
    // 严格大于才替换：同版本号的行（如外部写入的 version:1 学习行）不得顶掉已生效内容；
    // 学习行由 upsertTemplate 保证版本单调 +1，故"最新版本必胜"仍成立
    if (!prev || versionOf(row) > versionOf(prev)) latest.set(id, rec)
  }
  const all = [...latest.values()]
  const builtinIds = new Set(PROMPT_TEMPLATES.map((t) => String(t.id)))
  const builtin = all.filter((t) => builtinIds.has(t.id)).sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const learned = all.filter((t) => !builtinIds.has(t.id)).sort((a, b) => String(a.id).localeCompare(String(b.id)))
  return { builtin, learned, total: all.length }
}

/**
 * 协议视图（CLI/控制台）：每个探针的协议摘要 + 模板库规模（一行看全治理与提示词配置）。
 * 只输出**面向人的摘要字段**（不含 checklist 明细——面板另有详情入口，列表页不塞长文本）。
 * @param {Array<object>} [rows] protocols.jsonl 记录
 * @returns {{probes:Array<object>, templates:number}}
 */
export function protocolView(rows = []) {
  const catalog = probeCatalog([])
  const protocols = protocolsAll(rows)
  const byId = new Map(protocols.map((p) => [p.probeId, p]))
  const probes = []
  for (const probe of catalog) {
    const p = byId.get(probe.id)
    if (!p) continue // 未登记协议的自定义探针不占位（不臆造空协议行）
    probes.push({
      probeId: p.probeId,
      name: p.name,
      reviewer: p.reviewer,
      minQuality: p.minQuality,
      requiredEvidence: [...p.requiredEvidence],
      checklistCount: p.checklist.length
    })
  }
  // 未在探针目录中的协议（探针已删/记录残留）也列出：磁盘有据却看不见，才是治理盲区
  const known = new Set(catalog.map((p) => p.id))
  for (const p of protocols) {
    if (known.has(p.probeId)) continue
    probes.push({
      probeId: p.probeId,
      name: p.name,
      reviewer: p.reviewer,
      minQuality: p.minQuality,
      requiredEvidence: [...p.requiredEvidence],
      checklistCount: p.checklist.length
    })
  }
  return { probes, templates: templateLibrary(rows).total }
}

/** 协议完整性校验（工具/CLI 自检用，纯函数）：返回违规列表（空 = 合规）。 */
export function validateProtocolTable(protocols = REVIEW_PROTOCOLS) {
  const problems = []
  for (const p of Array.isArray(protocols) ? protocols : []) {
    const id = String(p?.probeId ?? '')
    if (!id) problems.push({ probeId: id, code: 'missing-probe-id' })
    if (!VALID_REVIEWERS.has(String(p?.reviewer))) problems.push({ probeId: id, code: 'invalid-reviewer', detail: String(p?.reviewer) })
    const q = Number(p?.minQuality)
    if (!Number.isFinite(q) || q < 0 || q > 1) problems.push({ probeId: id, code: 'invalid-min-quality', detail: String(p?.minQuality) })
    const items = Array.isArray(p?.checklist) ? p.checklist : []
    if (items.length === 0) problems.push({ probeId: id, code: 'empty-checklist' })
    const keys = new Set(items.map((c) => c?.evidenceKey).filter((k) => typeof k === 'string' && k !== ''))
    for (const key of p?.requiredEvidence ?? []) {
      // 承诺了却没有检查落到该证据键 → 该必查项无人负责（评审会漏掉它）
      if (!keys.has(key)) problems.push({ probeId: id, code: 'required-evidence-without-check', detail: key })
    }
    for (const c of items) {
      if (!VALID_SEVERITIES.has(String(c?.severity))) problems.push({ probeId: id, code: 'invalid-severity', detail: `${c?.id}:${c?.severity}` })
      if (isBlank(c?.check)) problems.push({ probeId: id, code: 'empty-check-text', detail: String(c?.id ?? '') })
    }
  }
  return problems
}
