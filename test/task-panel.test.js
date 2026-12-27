/**
 * 任务面板渲染单测（无浏览器）：用最小 hooks/jsx 运行时真实调用 app-pkg/client.js 的 TasksView，
 * 校验展示契约——专业简洁（背景/目标/执行/产出/评分/责任/优先级）、评分与置信度、子任务树可折叠，
 * 以及**不出现内部框架名与口语化措辞**（MoSCoW / Eisenhower / WSJF / Gate2 / 多投票 / 纠偏）。
 * 目的：在无法开浏览器时防止"内容不全 / 过于杂乱口语化"回归。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

/** 最小 hooks 运行时：useState 跨渲染保持、useEffect/useCallback 只登记顺序。 */
function makeHooks() {
  const states = []
  const cleanups = []
  let idx = 0
  let dirty = false
  return {
    useState(init) {
      const i = idx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (v) => { states[i] = typeof v === 'function' ? v(states[i]) : v; dirty = true }]
    },
    useEffect(fn) {
      const i = idx++
      if (!states[i]) { states[i] = 1; const c = fn(); if (typeof c === 'function') cleanups.push(c) }
    },
    useCallback(fn) { idx++; return fn },
    useRef(init) { const i = idx++; if (!(i in states)) states[i] = { current: init }; return states[i] },
    begin() { idx = 0; dirty = false },
    get dirty() { return dirty },
    cleanups
  }
}

let capturedCss = ''
function makeDocument() {
  return {
    querySelector: () => null,
    createElement: () => ({ setAttribute() {}, textContent: '' }),
    head: { appendChild: (el) => { capturedCss = el.textContent } }
  }
}

/** 加载客户端 bundle（捕获 factory → 应用 → 取面板组件）；t.after 保证清理定时器。 */
function loadBundle(t, opts = {}) {
  const code = fs.readFileSync(new URL('../app-pkg/client.js', import.meta.url), 'utf8')
  let captured = null
  new Function('window', 'document', code)({ __ModuleLoader__: { load: (reg) => { captured = reg } }, ...(opts.window ?? {}) }, makeDocument())
  assert.ok(captured, '__ModuleLoader__.load 被调用')
  const hooks = makeHooks()
  // 无论断言是否失败都要清掉 setInterval，否则测试进程不退出（此前超时的根因）
  t.after(() => { hooks.cleanups.forEach((c) => { try { c() } catch { /* ignore */ } }) })
  const exps = captured.factory((spec) => {
    if (spec === 'react/jsx-runtime') return { jsx: (type, props) => ({ type, props: props || {} }) }
    if (spec === 'react') return hooks
    throw new Error('unexpected require: ' + spec)
  })
  const slots = []
  exps.apply({
    slots: { inject: (_n, cb) => cb(), register: (o, c) => { slots.push({ o, c }); return o } },
    effect: (fn) => fn(),
    locale: { register: () => {}, bind: opts.bind ?? (() => (k) => k) }
  })
  const panel = slots.find((s) => s.o.id === 'cortex-tasks')
  assert.ok(panel, 'conversation.view 槽（cortex-tasks）已注册')
  return { TasksView: panel.c, hooks, slots }
}

function walk(node, out = { texts: [], classes: [] }) {
  if (node == null || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') { out.texts.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((c) => walk(c, out)); return out }
  if (typeof node !== 'object') return out
  const props = node.props || {}
  if (props.className) out.classes.push(String(props.className))
  walk(props.children, out)
  return out
}
function find(node, pred) {
  if (node == null || typeof node !== 'object') return null
  if (Array.isArray(node)) { for (const c of node) { const r = find(c, pred); if (r) return r } return null }
  if (node.props && pred(node)) return node
  return find(node.props ? node.props.children : null, pred)
}
function all(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach((c) => all(c, pred, out)); return out }
  if (node.props && pred(node)) out.push(node)
  all(node.props ? node.props.children : null, pred, out)
  return out
}
const flat = (node) => walk(node).texts.join('\u0001')

test('client: t() 通过 apply(ctx) 绑定 locale——英文标签真实生效（不再 ReferenceError 回退中文）', (t) => {
  const en = { 'tasks.title': 'Tasks', 'settings.title': 'Settings' }
  const { slots } = loadBundle(t, { bind: () => (key) => en[key] ?? key })
  assert.equal(slots.find((s) => s.o.id === 'cortex-tasks').o.label(), 'Tasks', '任务面板 label 走英文词典')
  assert.equal(slots.find((s) => s.o.id === 'cortex').o.label(), 'Settings', '设置 section label 走英文词典')
})

test('client: 控制台端口来自宿主注入的 __CORTEX_CFG__（不再硬编码 8788）', (t) => {
  const { slots } = loadBundle(t, { window: { __CORTEX_CFG__: { uiPort: 8799 } } })
  const tab = slots.find((s) => s.o.id === 'cortex-tasks')
  assert.equal(tab.o.inject('s1').baseUrl, 'http://127.0.0.1:8799', '任务面板 baseUrl 使用注入端口')
  const hover = slots.find((s) => s.o.id === 'cortex-subtasks')
  assert.ok(hover, 'sidebar.session.row.hover 注册 cortex-subtasks')
  assert.equal(hover.o.name, 'sidebar.session.row.hover', '复用官方 Session 悬停卡片槽位')
  assert.equal(hover.o.order, 30, '排在官方 schedule/forge hover 之后')
  assert.equal(hover.o.inject().baseUrl, 'http://127.0.0.1:8799', '悬停概要 baseUrl 同样使用注入端口')
  const panel = slots.find((s) => s.o.id === 'cortex-subtasks-panel')
  assert.ok(panel, 'conversation.session.panel.section 注册 cortex-subtasks-panel')
  assert.equal(panel.o.name, 'conversation.session.panel.section', '复用官方右侧会话面板分区槽位')
  assert.equal(panel.o.order, 150, '环境(0)/变更请求(100)之后、子智能体(200)之前')
  assert.equal(panel.o.label(), '子任务', '分区标题走 i18n（中文兜底）')
  assert.equal(panel.o.inject('s1').sessionId, 's1', '分区注入当前会话 id')
  assert.equal(panel.o.inject('s1').baseUrl, 'http://127.0.0.1:8799', '分区 baseUrl 使用注入端口')
  const zero = loadBundle(t, { window: { __CORTEX_CFG__: { uiPort: 0 } } })
  assert.equal(zero.slots.find((s) => s.o.id === 'cortex-tasks').o.inject('s1').baseUrl, 'http://127.0.0.1:8788', 'uiPort=0/缺失回退默认 8788')
})

/** 悬停概要负载：5 个子任务（混合状态）+ 根节点（应由服务端投影排除，这里一并验证前端容错）。 */
function hoverPayload() {
  return {
    ok: true,
    tasks: [{
      id: 'task-hover-1', status: 'running', goal: '悬停概要任务', createdAt: '2026-01-01T00:00:00.000Z',
      progress: { done: 2, total: 5 },
      nodes: [
        { id: 'T0.1', path: 'T0.1', depth: 1, parentId: 'T0', goal: '已完成的第一项', status: 'complete', type: 'executor', model: 'deepseek-v4-flash' },
        { id: 'T0.2', path: 'T0.2', depth: 1, parentId: 'T0', goal: '失败的第二项', status: 'failed', type: 'executor', model: 'deepseek-v4-flash' },
        { id: 'T0.3', path: 'T0.3', depth: 1, parentId: 'T0', goal: '执行中的第三项', status: 'running', type: 'executor', model: 'deepseek-v4-flash' },
        { id: 'T0.4', path: 'T0.4', depth: 1, parentId: 'T0', goal: '待执行的第四项', status: 'pending', type: 'compute', model: null },
        { id: 'T0.5', path: 'T0.5', depth: 1, parentId: 'T0', goal: '已验收的第五项', status: 'accepted', type: 'executor', model: 'deepseek-v4-flash' }
      ]
    }, {
      id: 'task-hover-2', status: 'succeeded', goal: '历史任务', createdAt: '2025-12-31T00:00:00.000Z',
      progress: { done: 1, total: 1 },
      nodes: [{ id: 'T0.9', path: 'T0.9', depth: 1, parentId: 'T0', goal: '历史子任务', status: 'accepted', type: 'executor', model: 'deepseek-v4-flash' }]
    }]
  }
}

test('client: 右侧 Session 悬停卡片渲染子任务概要（进度/排序/截断/无内部术语）', async (t) => {
  const { slots, hooks } = loadBundle(t)
  const hover = slots.find((s) => s.o.id === 'cortex-subtasks')
  assert.ok(hover, '悬停概要槽已注册')
  // 捕获请求 URL，确认走轻量 summary 视图而非完整 /api/tasks 负载
  let requested = null
  globalThis.fetch = async (url) => {
    requested = String(url)
    return { ok: true, json: async () => hoverPayload() }
  }
  const rerender = () => render(hover.c, { sessionId: 's-hover', baseUrl: 'http://127.0.0.1:8788' }, hooks)
  let tree = rerender()
  await new Promise((r) => setTimeout(r, 5))
  tree = rerender()
  const joined = flat(tree)
  assert.ok(String(requested).includes('/api/tasks?session=s-hover&view=summary&limit=3'), '请求轻量 view=summary 接口，实际：' + requested)
  assert.ok(capturedCss.includes('max-height:150px'), '悬停卡片概要应限制整体高度')
  assert.ok(capturedCss.includes('.cxh{') && capturedCss.includes('overflow:hidden'), '超出内容应被裁掉/省略')
  assert.ok(joined.includes('子任务'), '含分区标题')
  assert.ok(joined.includes('悬停概要任务'), '含当前任务目标')
  assert.ok(joined.includes('2/5 完成'), '含完成进度（done/total）')
  // 排序：running → failed → pending 优先展示；complete/accepted 被截断到“另有”
  const rows = all(tree, (el) => el.props.className === 'cxh-row')
  assert.equal(rows.length, 3, '最多展示 3 行子任务')
  assert.ok(flat(rows[0]).includes('执行中的第三项'), '进行中优先')
  assert.ok(flat(rows[1]).includes('失败的第二项'), '失败次之')
  assert.ok(flat(rows[2]).includes('待执行的第四项'), '待执行再次之')
  assert.ok(joined.includes('另有 2 个子任务'), '超出数量提示')
  assert.ok(joined.includes('T0.3 · 执行中'), '子任务行含路径与本地化状态')
  assert.ok(!joined.includes('"nodes"') && !joined.includes('{'), '不泄漏原始 JSON')
  for (const banned of ['MoSCoW', 'Eisenhower', 'WSJF', 'Gate2', 'RASCI', 'pending', 'accepted']) {
    assert.ok(!joined.includes(banned), '不出现内部术语/原始状态枚举：' + banned)
  }
  // 进度条可访问语义
  const bar = find(tree, (el) => el.props.role === 'progressbar')
  assert.ok(bar, '含进度条')
  assert.equal(bar.props['aria-valuemax'], 5)
  assert.equal(bar.props['aria-valuenow'], 2)
})

test('client: 悬停概要异常与空态静默（无任务/请求失败返回 null，不挤占官方卡片）', async (t) => {
  const empty = loadBundle(t)
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, tasks: [] }) })
  let rerender = () => render(empty.slots.find((s) => s.o.id === 'cortex-subtasks').c, { sessionId: 's-empty', baseUrl: 'http://127.0.0.1:8788' }, empty.hooks)
  rerender()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(rerender(), null, '无任务时返回 null')

  const failed = loadBundle(t)
  globalThis.fetch = async () => { throw new Error('offline') }
  const hover = failed.slots.find((s) => s.o.id === 'cortex-subtasks')
  rerender = () => render(hover.c, { sessionId: 's-fail', baseUrl: 'http://127.0.0.1:8788' }, failed.hooks)
  rerender()
  await new Promise((r) => setTimeout(r, 5))
  assert.equal(rerender(), null, '请求失败且无缓存时返回 null（不抛错、不显示错误）')
})

test('client: 悬停概要文案跟随英文词典', async (t) => {
  const en = {
    'hover.title': 'Subtasks', 'hover.aria': 'Cortex subtask summary',
    'hover.progress': '{done}/{total} done', 'hover.more': '{n} more subtask(s)',
    'status.running': 'running', 'status.failed': 'failed', 'status.pending': 'pending'
  }
  const { slots, hooks } = loadBundle(t, { bind: () => (key) => en[key] ?? key })
  globalThis.fetch = async () => ({ ok: true, json: async () => hoverPayload() })
  const hover = slots.find((s) => s.o.id === 'cortex-subtasks')
  const rerender = () => render(hover.c, { sessionId: 's-en', baseUrl: 'http://127.0.0.1:8788' }, hooks)
  rerender()
  await new Promise((r) => setTimeout(r, 5))
  const joined = flat(rerender())
  assert.ok(joined.includes('Subtasks'), '英文标题生效')
  assert.ok(joined.includes('2/5 done'), '英文进度生效')
  assert.ok(joined.includes('2 more subtask(s)'), '英文超出提示生效')
})

test('client: 右侧会话面板渲染子任务分区（官方 row 标记/进度/内部滚动/收起展开）', async (t) => {
  const { slots, hooks } = loadBundle(t)
  const section = slots.find((s) => s.o.id === 'cortex-subtasks-panel')
  assert.ok(section, '会话面板分区已注册')
  const p = hoverPayload()
  // 增补第 6 个子任务（运行中）→ 面板列出全部子任务，由列表自身滚动查看
  p.tasks[0].nodes.push({ id: 'T0.6', path: 'T0.6', depth: 1, parentId: 'T0', goal: '新开始的第六项', status: 'running', type: 'executor', model: 'deepseek-v4-flash' })
  globalThis.fetch = async () => ({ ok: true, json: async () => p })
  const props = { sessionId: 's-panel', baseUrl: 'http://127.0.0.1:8788', presentation: 'docked', dismissOverlay: () => {} }
  const rerender = () => render(section.c, props, hooks)
  let tree = rerender()
  await new Promise((r) => setTimeout(r, 5))
  tree = rerender()
  const joined = flat(tree)
  assert.ok(joined.includes('悬停概要任务'), '面板显示当前任务目标')
  assert.ok(joined.includes('2/6 完成'), '面板显示 done/total 进度')
  const rows = all(tree, (el) => el.props['data-session-panel-row'] !== undefined)
  assert.equal(rows.length, 6, '面板列出全部子任务（不截断，靠列表滚动）')
  assert.ok(rows.every((el) => el.props.role === 'listitem'), '子任务行有列表语义')
  assert.ok(flat(rows[0]).includes('新开始的第六项') || flat(rows[0]).includes('执行中的第三项'), '运行中子任务优先展示')
  assert.ok(!joined.includes('另有 1 个子任务'), '面板不再用省略数量截断子任务')
  assert.ok(joined.includes('T0.1'), '行内 detail 含子任务路径')
  const content = find(tree, (el) => el.props['data-row-part'] === 'content')
  assert.ok(content, '使用官方会话面板 data-row-part 标记')
  const trailing = all(tree, (el) => el.props['data-row-part'] === 'trailing')
  assert.equal(trailing.length, 6, '每行尾部为本地化状态')
  assert.ok(flat(trailing[0]).includes('执行中') || flat(trailing[0]).includes('失败'), '状态已本地化')
  const bar = find(tree, (el) => el.props.role === 'progressbar')
  assert.ok(bar, '面板含进度条')
  assert.equal(bar.props['aria-valuemax'], 6)
  assert.equal(bar.props['aria-valuenow'], 2)
  assert.ok(!joined.includes('{'), '不泄漏原始 JSON')
  // 样式：列表限高可滚动（不是按行数截断）
  assert.ok(capturedCss.includes('overflow-y:auto'), '子任务列表应可纵向滚动')
  assert.ok(capturedCss.includes('max-height:240px'), '子任务列表应限制高度')
  assert.ok(capturedCss.includes('--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2)'), '滚动条复用官方 token 并匹配面板表面')
  // 子任务区域内部收起/展开：收起隐藏列表，进度与目标仍保留；再次展开恢复全部行
  const toggle = find(tree, (el) => el.props.className === 'cxp-toggle')
  assert.ok(toggle, '存在收起/展开按钮')
  assert.equal(toggle.props['aria-expanded'], true, '默认展开')
  assert.equal(toggle.props['aria-label'], '收起', '展开态按钮无障碍标签为收起')
  assert.ok(!flat(toggle).includes('收起') && !flat(toggle).includes('展开'), '按钮不显示可见文字')
  assert.ok(find(toggle, (el) => el.type === 'svg'), '按钮为图标形制')
  toggle.props.onClick()
  tree = rerender()
  assert.equal(all(tree, (el) => el.props['data-session-panel-row'] !== undefined).length, 0, '收起后隐藏子任务列表')
  assert.ok(flat(tree).includes('2/6 完成'), '收起后仍显示任务进度')
  const toggle2 = find(tree, (el) => el.props.className === 'cxp-toggle')
  assert.equal(toggle2.props['aria-expanded'], false, '收起态 aria-expanded=false')
  assert.equal(toggle2.props['aria-label'], '展开', '收起态按钮无障碍标签为展开')
  assert.ok(!flat(toggle2).includes('展开'), '收起态按钮同样不显示可见文字')
  toggle2.props.onClick()
  tree = rerender()
  assert.equal(all(tree, (el) => el.props['data-session-panel-row'] !== undefined).length, 6, '再次展开恢复全部子任务')
})

function payload() {
  const node = (o) => Object.assign({
    id: 'T0', path: 'T0', depth: 0, parentId: null, type: 'planning', goal: '验证 Cortex 任务界面实现', taskType: 'code_review',
    capabilities: ['evaluation'], status: 'decomposed', model: null, quality: null, qualityScore: null, score: null, confidence: null,
    result: null, failureType: null, failureReason: null, outputSchema: null, dependsOn: [], inputSummary: '输入素材摘要',
    time: { startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:01:00.000Z', durationMs: 60000, point: null },
    cost: 0.001, rasci: ['A'], eisenhower: { urgent: false, important: true, quadrant: 2 }, moscow: 'M', wsjf: { wsjf: 2, score: 66 }
  }, o)
  return {
    ok: true,
    summary: { total: 2, byStatus: { running: 1, review: 0, succeeded: 1, failed: 0, other: 0 }, totalCost: 0.01, totalCny: null, totalNodes: 3, modelsUsed: ['deepseek-v4-flash'] },
    tasks: [
      {
        id: 'task-1', status: 'succeeded', goal: '验证 Cortex 任务界面', domain: 'engineering', taskType: 'code_review',
        createdAt: '2026-01-01T00:00:00.000Z', sessionId: 's1', strategySource: 'fresh_plan', cost: 0.01, costCny: null,
        quality: 0.9, score: 0.9, confidence: 0.88,
        time: { startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:02:00.000Z', durationMs: 120000 },
        models: ['deepseek-v4-flash'], inputSummary: '待验证文件清单', risk: 0.3, qualityRequirement: 0.9, complexity: 0.4,
        tokens: { input: 12000, output: 3400, cached: 2000 },
        nodes: [
          node({}),
          node({ id: 'T0.1', path: 'T0.1', depth: 1, parentId: 'T0', type: 'executor', goal: '审查 task-view.js', status: 'complete', model: 'deepseek-v4-flash', result: '{"findings":[{"severity":"low","issue":"边界缺注释"}],"summary":"整体正确"}', quality: 0.92, score: 0.92, confidence: 0.9, tokens: { input: 9000, output: 2200, cached: 1500 }, outputSchema: { type: 'object', properties: { findings: { type: 'array' } } }, inputSummary: '文件: lib/engine/task-view.js（长背景文本用于验证折叠：' + '边界与空值容错'.repeat(14) + '）', rasci: ['R', 'S'], moscow: 'M' }),
          node({ id: 'T0.2', path: 'T0.2', depth: 1, parentId: 'T0', type: 'executor', goal: '审查 ui-server.js', status: 'failed', failureType: 'CONTEXT_FAILURE', failureReason: '输出预算触顶', model: 'deepseek-v4-flash', dependsOn: ['T0.1'], rasci: ['R', 'C'], moscow: 'S' })
        ]
      },
      { id: 'task-2', status: 'running', goal: '空任务', nodes: [], createdAt: '2026-01-02T00:00:00.000Z', cost: 0, time: {}, models: [], risk: null, qualityRequirement: null, strategySource: null, inputSummary: null, domain: null, taskType: null, quality: null, score: null, confidence: null, tokens: null }
    ]
  }
}

function render(view, props, hooks) {
  hooks.begin()
  let tree = view(props)
  for (let i = 0; i < 6 && hooks.dirty; i++) { hooks.begin(); tree = view(props) }
  return tree
}

/** 装载 + 首次拉取 + 展开第一张任务卡，返回 { tree, rerender }。 */
async function opened(t) {
  const { TasksView, hooks } = loadBundle(t)
  globalThis.fetch = async () => ({ json: async () => payload() })
  const props = { sessionId: 's1', baseUrl: 'http://127.0.0.1:8788' }
  const rerender = () => render(TasksView, props, hooks)
  let tree = rerender()
  await new Promise((r) => setTimeout(r, 5))
  tree = rerender()
  find(tree, (el) => el.props.className === 'cx-cardh').props.onClick()
  return { tree: rerender(), rerender, first: tree }
}

test('面板：专业展示字段齐全（背景/目标/执行/产出/评分/责任/优先级）', async (t) => {
  const { tree } = await opened(t)
  const { texts, classes } = walk(tree)
  const joined = flat(tree)
  for (const label of ['背景', '目标', '执行', '产出', '评分', '责任', '优先级']) {
    assert.ok(texts.includes(label), '缺少「' + label + '」字段行')
  }
  assert.ok(joined.includes('待验证文件清单'), '背景含输入素材')
  assert.ok(joined.includes('审查 task-view.js'), '目标含子任务目标')
  assert.ok(joined.includes('模型单轮执行'), '执行含执行方式')
  assert.ok(joined.includes('输出键 findings'), '执行含输出键')
  // 产出：JSON 转可读键值摘要（不抛 JSON 串）
  assert.ok(joined.includes('findings'), '产出含结果键')
  assert.ok(joined.includes('整体正确'), '产出含摘要值')
  assert.ok(!joined.includes('{"findings"'), '产出不应显示原始 JSON 串')
  assert.ok(joined.includes('1 项'), '数组值显示条数')
  assert.ok(joined.includes('输出预算触顶'), '含失败原因')
  assert.ok(joined.includes('评分 0.92'), '含节点评分')
  assert.ok(joined.includes('置信度 0.90'), '含节点置信度')
  // 成本同时展示 token 消耗
  assert.ok(joined.includes('tok'), '成本旁展示 token 消耗')
  assert.ok(joined.includes('11.2k tok'), 'token 汇总数值（9.0k+2.2k），实际：' + joined.slice(0, 400))
  // 长文本可展开（背景/目标等超出 120 字符时用 cx-clamp 折叠，且可点击展开）
  const clamps = all(tree, (el) => String(el.props.className || '').indexOf('cx-clamp') >= 0)
  assert.ok(clamps.length >= 1, '长文本使用折叠容器')
  assert.equal(typeof clamps[0].props.onClick, 'function', '折叠文本可点击展开/收起')
  assert.ok(walk(clamps[0]).texts.join('').length > 120, '折叠容器保留完整文本（不截断内容）')
  assert.ok(joined.includes('已复核'), '责任含复核')
  assert.ok(joined.includes('依赖 T0.1'), '责任含依赖')
  assert.ok(texts.includes('高') || texts.includes('中') || texts.includes('低'), '含优先级档位')
  const nodeHeads = all(tree, (el) => el.props.className === 'cx-nodeh')
  assert.ok(nodeHeads.length >= 3, '子任务卡按树渲染，实际 ' + nodeHeads.length)
  assert.ok(classes.some((c) => String(c).indexOf('cx-node') >= 0), '使用子任务卡（非单行）')
})

test('面板：不出现内部框架名与口语化措辞', async (t) => {
  const { tree } = await opened(t)
  const joined = flat(tree)
  for (const banned of ['MoSCoW', 'Eisenhower', 'WSJF', 'Gate2', '多投票', '纠偏', 'RASCI', '是什么', '怎么做', '框架', '角色', '（无目标）', '（未产出）', '（无正文产出）', '按层级展开']) {
    assert.ok(!joined.includes(banned), '不应出现内部术语/口语化措辞：' + banned)
  }
})

test('面板：子任务树可折叠（收起父节点隐藏子树）', async (t) => {
  const { tree, rerender } = await opened(t)
  assert.ok(flat(tree).includes('审查 task-view.js'), '折叠前可见子任务')
  const parentHead = all(tree, (el) => el.props.className === 'cx-nodeh').find((h) => walk(h).texts.includes('T0'))
  assert.ok(parentHead, '父节点 T0 头部存在')
  parentHead.props.onClick()
  assert.ok(!flat(rerender()).includes('审查 task-view.js'), '收起父节点后子任务隐藏')
})

test('面板：卡片模式展示全部任务（不只最新一个）+ 展开后可删除', async (t) => {
  const { tree } = await opened(t)
  const cards = all(tree, (el) => el.props.className === 'cx-card')
  assert.equal(cards.length, 2, '应渲染全部任务卡（2 张），实际 ' + cards.length)
  const meta = all(tree, (el) => el.props.className === 'cx-cardmeta')
  assert.equal(meta.length, 2, '每张卡收起态都有指标行（增加高度与信息量）')
  const firstMeta = walk(meta[0]).texts.join(' ')
  assert.ok(firstMeta.includes('评分 0.90'), '指标行含任务评分，实际：' + firstMeta)
  assert.ok(firstMeta.includes('置信度 0.88'), '指标行含任务置信度')
  assert.ok(firstMeta.includes('节点'), '指标行含节点进度')
  const del = all(tree, (el) => String(el.props.className).indexOf('cx-danger') >= 0)[0]
  assert.ok(del, '展开的任务卡提供删除操作')
  assert.equal(typeof del.props.onClick, 'function', '删除按钮可点击')
})

test('面板：看板/甘特模式可渲染且含任务范围 chips', async (t) => {
  const { tree, rerender } = await opened(t)
  // 看板
  const kbtn = all(tree, (el) => el.type === 'button' && walk(el).texts.includes('看板'))[0]
  assert.ok(kbtn, '看板切换按钮存在')
  kbtn.props.onClick()
  const kanban = rerender()
  const k = walk(kanban)
  assert.ok(k.texts.includes('待执行') && k.texts.includes('已完成'), '看板含状态列')
  assert.ok(k.classes.some((c) => c.indexOf('cx-kcard') >= 0), '看板含卡片')
  assert.ok(flat(kanban).includes('执行 '), '看板卡含执行行')
  assert.ok(flat(kanban).includes('评分 0.92') && flat(kanban).includes('置信度 0.90'), '看板卡含评分与置信度')
  assert.ok(flat(kanban).includes('tok'), '看板卡成本旁展示 token')
  assert.ok(!flat(kanban).includes('{"findings"'), '看板卡产出不显示原始 JSON 串')
  assert.ok(k.texts.includes('任务'), '看板含任务范围 chips')
  // 甘特
  const gbtn = all(kanban, (el) => el.type === 'button' && walk(el).texts.includes('甘特'))[0]
  assert.ok(gbtn, '甘特切换按钮存在')
  gbtn.props.onClick()
  const gantt = rerender()
  const g = walk(gantt)
  assert.ok(g.classes.some((c) => c.indexOf('cx-gtrack') >= 0), '甘特含时间轨')
  // 每任务一张卡片分组（"全部"时以卡片区分任务）
  assert.ok(g.classes.some((c) => c.indexOf('cx-gcard') >= 0), '甘特按任务渲染卡片分组')
  assert.ok(all(gantt, (el) => el.props.className === 'cx-gcard').length >= 1, '至少一个任务卡片')
  // 状态色图例始终展示（含"状态色"标签与各状态名）
  const gtexts = g.texts
  assert.ok(gtexts.includes('状态色'), '甘特含"状态色"图例标签')
  for (const s of ['待执行', '执行中', '待复核', '已完成', '失败']) assert.ok(gtexts.includes(s), '图例含状态：' + s)
})


test('面板：产出用服务端可读摘要（截断 JSON 不泄漏）且评分不出现 NaN（7 维对象形态）', async (t) => {
  const { TasksView, hooks } = loadBundle(t)
  const p = payload()
  const n = p.tasks[0].nodes[1]
  // 服务端可读摘要（由**完整** resultValue 生成）——前端直接渲染
  n.resultView = { pairs: [{ k: 'records', v: '24 项' }, { k: 'summary', v: '完成' }] }
  // 产出原文是**被截断的长 JSON**（尾部 …）：前端 JSON.parse 必然失败 → 旧实现会原样输出 JSON 串
  n.result = '{"records":[{"id":1,"category":"无法登录"},{"id":2,"cat…'
  // 旧 payload 形态：7 维 dims 对象直接进 score（无 overall）→ 旧实现渲染 "评分 NaN"
  n.quality = { correctness: 0.9, completeness: 0.95, instruction_following: 0.65, consistency: 0.95, groundedness: 0.85, format_validity: 0.3, safety: 1 }
  n.score = n.quality
  globalThis.fetch = async () => ({ json: async () => p })
  const props = { sessionId: 's1', baseUrl: 'http://127.0.0.1:8788' }
  const rerender = () => render(TasksView, props, hooks)
  let tree = rerender()
  await new Promise((r) => setTimeout(r, 5))
  tree = rerender()
  find(tree, (el) => el.props.className === 'cx-cardh').props.onClick()
  const cardText = flat(rerender())
  assert.equal(/NaN/.test(cardText), false, '卡片不得渲染 NaN（7 维对象须折算或显示 —）')
  assert.equal(cardText.includes('{"'), false, '卡片产出不得泄漏原始 JSON 串')
  assert.ok(cardText.includes('records'), '产出使用服务端可读摘要')
  // 看板模式同样不得泄漏 JSON / NaN
  const kbtn = all(tree, (el) => el.type === 'button' && walk(el).texts.includes('看板'))[0]
  kbtn.props.onClick()
  const kanbanText = flat(rerender())
  assert.equal(/NaN/.test(kanbanText), false, '看板不得渲染 NaN')
  assert.equal(kanbanText.includes('{"'), false, '看板产出不得泄漏原始 JSON 串')
  assert.ok(kanbanText.includes('records'), '看板产出行使用可读摘要')
})

/** 部门模式负载：探针归属 + 授权档 + 治理裁决 + 派遣排序（组织模式=部门的 /api/tasks 投影）。 */
function deptPayload() {
  const p = payload()
  p.mode = 'department'
  p.probes = [{ id: 'testing', name: '测试' }, { id: 'security', name: '安全' }]
  // 阶段二：待办与待批（事件 × 订阅派生；approve:* 为须人工批准的关键操作）——服务端已给中文措辞
  p.pending = {
    open: 2,
    approvals: [{
      id: 'int-appr', priority: 'P1', status: 'open', probeId: 'security', probeName: '安全',
      action: 'approve:lift', actionLabel: '批准解除否决', needsApproval: true,
      taskId: 'task-1', nodeId: 'T0.2', eventKind: 'approval.requested', eventLabel: '关键操作待批',
      reason: '解除否决影响高风险任务'
    }],
    todos: [{
      id: 'int-todo', priority: 'P1', status: 'open', probeId: 'testing', probeName: '测试',
      action: 'open-regression-case', actionLabel: '开回归用例', needsApproval: false,
      taskId: 'task-1', nodeId: 'T0.1', eventKind: 'node.failed', eventLabel: '节点失败',
      reason: '断言失败'
    }]
  }
  const t = p.tasks[0]
  // 任务级组织模式（服务端 /api/tasks 必下发）：部门视图按"该任务自己的模式"过滤，故夹具必须给上
  t.organizationMode = 'department'
  t.organizationModeSource = 'model'
  t.organization = { mode: 'department', probe: 'testing', probeName: '测试', matchedBy: 'taskType' }
  t.dispatch = {
    order: [{ nodeId: 'T0.1', probeId: 'testing', quadrant: 1, important: true, urgent: true, moscow: 'M', score: 82 }, { nodeId: 'T0.2', probeId: 'security', quadrant: 2, important: true, urgent: false, moscow: 'S', score: 61 }],
    ranking: [{ probeId: 'testing', count: 1, must: 1, topNodeId: 'T0.1', topScore: 82, quadrants: { 1: 1, 2: 0, 3: 0, 4: 0 } }]
  }
  const n1 = t.nodes[1]
  n1.probe = 'testing'; n1.authority = 'P3'; n1.authorityLabel = '决策'; n1.priorityRank = 1
  n1.governance = { verdict: 'pass', label: '已放行', detail: null, blocked: false }
  const n2 = t.nodes[2]
  n2.probe = 'security'; n2.authority = 'P4'; n2.authorityLabel = '否决'; n2.priorityRank = 2
  n2.governance = { verdict: 'veto', label: '已否决（另 1 项）', detail: '安全维度 0.1 < 0.5', blocked: true }
  n2.status = 'blocked_by_veto'
  return p
}

test('面板：标准模式不出现部门视图与部门字段（界面与既有逐字一致）', async (t) => {
  const { tree } = await opened(t)
  const texts = walk(tree).texts
  assert.ok(!texts.includes('部门'), '标准模式无「部门」视图切换项')
  assert.ok(!texts.includes('部门'), '标准模式无部门字段行')
  const buttons = all(tree, (el) => el.type === 'button').map((b) => walk(b).texts.join(''))
  assert.deepEqual(buttons.filter((x) => ['卡片', '看板', '甘特', '部门'].includes(x)).sort(), ['卡片', '甘特', '看板'], '视图集不含部门')
})

test('面板：部门模式按探针泳道渲染（部门/授权/治理字段齐全，无框架名/NaN/原始 JSON）', async (t) => {
  const { TasksView, hooks } = loadBundle(t)
  globalThis.fetch = async () => ({ json: async () => deptPayload() })
  const props = { sessionId: 's1', baseUrl: 'http://127.0.0.1:8788' }
  const rerender = () => render(TasksView, props, hooks)
  let tree = rerender()
  await new Promise((r) => setTimeout(r, 5))
  tree = rerender()
  // 部门视图切换项出现（仅在部门模式）
  const dbtn = all(tree, (el) => el.type === 'button' && walk(el).texts.includes('部门'))[0]
  assert.ok(dbtn, '部门模式下出现「部门」视图切换项')
  dbtn.props.onClick()
  let dept = rerender()
  let texts = walk(dept).texts
  let joined = flat(dept)
  // 泳道：探针（部门）名 + 每部门计数 + 被否决标记
  assert.ok(texts.includes('测试') && texts.includes('安全'), '泳道按探针（部门名）分组：' + texts.filter((x) => x === '测试' || x === '安全').join('/'))
  assert.ok(texts.includes('2 个部门 · 3 节点'), '任务头显示部门数与节点数')
  assert.ok(texts.includes('已否决 1'), '泳道头标记被否决节点数')
  assert.ok(joined.includes('部门 测试 · 授权 决策 · 第 1 步'), '节点卡展示部门/授权档/派遣序号，实际：' + joined.slice(0, 400))
  assert.ok(joined.includes('治理 已否决'), '节点卡展示治理结论')
  assert.ok(joined.includes('安全维度 0.1 < 0.5'), '治理依据可读（服务端已收敛为一句）')
  assert.ok(joined.includes('已否决待确认'), '被否决节点状态标签明确（不伪装成普通失败）')
  // 界面纪律：无框架名、无内部裁决码、无原始 JSON、无 NaN
  for (const banned of ['MoSCoW', 'Eisenhower', 'WSJF', 'Gate2', '多投票', '纠偏', 'RASCI', 'safety-hard-fail', 'blocked_by_veto', '{"']) {
    assert.ok(!joined.includes(banned), '部门视图不应出现内部术语/原始 JSON：' + banned)
  }
  assert.equal(/NaN/.test(joined), false, '部门视图不得渲染 NaN')
  // 阶段二：待办条（待批在前，措辞为业务中文；机器 id 不出现）
  assert.ok(joined.includes('待批关键操作 1 项（批准后才执行）'), '待批区明确"批准后才执行"：' + joined.slice(0, 300))
  assert.ok(joined.includes('批准解除否决') && joined.includes('开回归用例'), '待办/待批按中文措辞渲染')
  assert.ok(joined.includes('认领') && joined.includes('完成') && joined.includes('批准'), '按钮齐备（批准/认领/完成）')
  for (const bannedId of ['approve:lift', 'open-regression-case', 'int-appr']) {
    assert.ok(!joined.includes(bannedId), '待办条不得出现机器 id：' + bannedId)
  }
  // 批准按钮 → POST /api/organization（action:approve，须人工触发，不静默自动执行）
  const calls = []
  globalThis.fetch = async (url, opt) => { calls.push({ url, opt }); return { json: async () => deptPayload() } }
  const approveBtn = all(dept, (el) => el.type === 'button' && walk(el).texts.join('') === '批准')[0]
  assert.ok(approveBtn, '待批行渲染「批准」按钮')
  approveBtn.props.onClick()
  await new Promise((r) => setTimeout(r, 5))
  const post = calls.find((c) => c.opt && c.opt.method === 'POST' && String(c.url).includes('/api/organization'))
  assert.ok(post, '批准按钮应 POST /api/organization')
  assert.equal(JSON.parse(post.opt.body).action, 'approve', '动作 = approve（批准并真正执行挂起的操作）')
  assert.equal(JSON.parse(post.opt.body).id, 'int-appr')
  // 节点详情抽屉同样带部门与治理行（点击节点卡打开）
  const kcard = all(dept, (el) => String(el.props.className).indexOf('cx-kcard') >= 0)[0]
  assert.ok(kcard, '部门视图渲染节点卡')
  kcard.props.onClick()
  const drawerText = flat(rerender())
  assert.ok(drawerText.includes('部门'), '详情抽屉含部门字段行')
  assert.ok(drawerText.includes('治理'), '详情抽屉含治理字段行')
  // 切回卡片模式仍按部门模式渲染节点字段（部门/授权行可见）
  const cbtn = all(tree, (el) => el.type === 'button' && walk(el).texts.includes('卡片'))[0]
  cbtn.props.onClick()
  const cards = rerender()
  find(cards, (el) => el.props.className === 'cx-cardh').props.onClick()
  const cardText = flat(rerender())
  assert.ok(cardText.includes('部门'), '卡片模式在部门模式下也展示部门归属')
  assert.ok(cardText.includes('授权'), '卡片模式展示授权档')
})

test('任务面板 i18n：写死在组件里的文案必须全部进词典（中英键集合一致、无缺失键）', () => {
  // 回归防线：面板曾把全部界面文案写死在中文里，DSH 切 English 后面板主体仍是中文（i18n 只做了一半）。
  // 本用例静态校验：① 组件里出现的每个 t('…')/T('…') 键都在 L10N 词典内；
  // ② 词典 zh/en 键集合一致；③ 代码里不再有"会直接渲染到界面"的中文字面量（词典定义块除外）。
  const code = fs.readFileSync(new URL('../app-pkg/client.js', import.meta.url), 'utf8')
  const dictStart = code.indexOf('var L10N = {')
  const dictEnd = code.indexOf('\n    }', dictStart)
  assert.ok(dictStart > 0 && dictEnd > dictStart, 'L10N 词典定义块存在')
  const dict = code.slice(dictStart, dictEnd)
  const defined = new Set()
  for (const m of dict.matchAll(/'([a-zA-Z0-9_.]+)':\s*\{/g)) {
    assert.ok(!defined.has(m[1]), `词典键重复：${m[1]}`)
    defined.add(m[1])
  }
  assert.ok(defined.size >= 100, `词典应覆盖面板全部文案（当前 ${defined.size} 键）`)
  const codeOutsideDict = code.slice(0, dictStart) + code.slice(dictEnd)
  // 词条引用形如 t('x.y') / T('x.y')；先剥掉行注释（注释里的示意代码不是引用），
  // 再排除"函数名 t 被赋值"的形制（var t = function (key, v)）
  const noComments = codeOutsideDict.split(/\r?\n/).map((l) => l.replace(/\/\/.*$/, '')).join('\n')
  const used = new Set([...noComments.matchAll(/(?<![\w.])([tT])\('([a-zA-Z0-9_.]+)'/g)].map((m) => m[2]))
  const missing = [...used].filter((k) => !defined.has(k))
  assert.deepEqual(missing, [], '组件里用到的键必须都在词典里（否则界面显示键名）')
  // 动态键：状态表/看板列/图例/筛选/视图都改为键名引用（不再内嵌中文）
  for (const k of ['status.running', 'status.blocked_by_veto', 'view.dept', 'filter.all']) assert.ok(used.has(k) || defined.has(k), `关键键存在：${k}`)
  // 词典外的中文：只允许出现在注释里（非注释行不得含中文 → 否则该文案不跟随语言）
  const offenders = []
  codeOutsideDict.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(\*|\/\/|\/\*)/.test(line)) return
    const stripped = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '')
    if (/[\u4e00-\u9fff]/.test(stripped)) offenders.push(`${i + 1}: ${line.trim().slice(0, 80)}`)
  })
  assert.deepEqual(offenders, [], '组件代码里不得再有中文字面量（一律走词典，才能跟随 DSH 语言）')
  // L10N 是 { key: { zh, en } } 形制：逐行切分（值里含 {} 占位符，不能用 [^}]* 匹配），
  // 校验每个词条同时有 zh 与 en——apply 时按同一批 key 组装两套词典，等价于"键集合一致"。
  const zhCount = (dict.match(/zh:/g) || []).length
  const enCount = (dict.match(/en:/g) || []).length
  assert.equal(zhCount, defined.size, '每个词条都必须提供 zh（缺一 → 该键无中文基准值）')
  assert.equal(enCount, defined.size, '每个词条都必须提供 en（缺一 → 英文界面漏词条、回退中文）')
})
