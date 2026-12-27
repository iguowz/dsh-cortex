/**
 * Cortex **实时实例**自检（只读、零模型调用）：对运行中的控制台做一轮 HTTP + 页面标记核验。
 *   node tools/verify-live.mjs [baseUrl]         # 缺省 http://127.0.0.1:8788
 *
 * 为什么独立于 verify-post-restart.mjs：那个脚本直接读 stateDir（离线），回答"存储/引擎状态对不对"；
 * 本脚本打**正在跑的进程**，回答"重启后加载的代码与对外行为对不对"——包括
 * ① 心跳时间与版本；② 页面标记（已下线的 UI 不再出现、新 UI 存在）；③ 各数据面端点契约；
 * ④ 任务级组织模式字段（含 auto 难度明细）；⑤ 人工介入数据面；⑥ 路由权重（数据面六维 + 页面维度渲染）。
 * 只 GET，不写任何状态。
 * 用法：exit code = 失败项数（0 = 全通过）。
 */

const base = (process.argv[2] ?? 'http://127.0.0.1:8788').replace(/\/+$/, '')
let failures = 0
const results = []
function check(name, ok, detail) {
  if (!ok) failures += 1
  results.push({ name, ok, detail: detail ?? '' })
}
async function get(pathname, expect = 200) {
  const res = await fetch(`${base}${pathname}`, { headers: { accept: 'application/json, text/html' } })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* HTML 或非 JSON */ }
  return { status: res.status, json, text, ok: res.status === expect }
}

try {
  // ① 页面：已下线的 UI 不得出现，新 UI 必须在（重启后才生效——这是"代码是否已加载"的判据）
  const page = await get('/')
  check('页面可访问（HTML）', page.ok && page.text.includes('<title>'), `HTTP ${page.status} len=${page.text.length}`)
  const gone = [
    ['组织模式切换按钮', 'modeBtn'], ['部门面板切换按钮', 'orgToggle'], ['切换模式函数', 'toggleOrganizationMode'],
    ['人工介入面板容器', 'itxList'], ['人工介入词条', "'itx."], ['「需你操作」文案', '需你操作'],
    ['组织模式长提示词条', "'org.hint'"], ['本任务模式词条', "'org.taskMode'"],
    ['右上角「默认模式」徽标', 'id="modeBadge"'], ['默认模式词条', "'org.defaultMode'"]
  ]
  for (const [label, needle] of gone) check(`页面不含已下线内容：${label}`, !page.text.includes(needle))
  const present = [
    ['部门任务徽标词条', "'org.modeBadge'"], ['组织面概览容器', 'id="orgSummary' + '"'],
    ['探针表', 'id="orgProbes"'], ['治理账本块', 'id="orgLedger"'], ['需你操作已被移除的提示词校验', 'data-panel="probe"'],
    ['语言跟随标记（首屏带宿主语言）', 'data-cortex-lang'], ['语言接口调用', "/api/lang"],
    ['语言切换回执词条', "'lang.switched'"]
  ]
  for (const [label, needle] of present) check(`页面含：${label}`, page.text.includes(needle))

  // ② 数据面端点（组织/介入/任务/控制/协议/自优化/总览）
  const org = await get('/api/organization')
  check('/api/organization 可读', org.ok && typeof org.json?.mode === 'string',
    `mode=${org.json?.mode} 默认=${org.json?.defaultMode} 探针=${org.json?.probeCount}`)
  check('组织视图带默认模式与任务模式字段', org.json?.defaultMode != null && 'taskMode' in (org.json ?? {}),
    `defaultMode=${org.json?.defaultMode} taskMode=${String(org.json?.taskMode)}`)
  check('组织视图带人工介入投影（数据面保留）', org.json?.interactions != null && typeof org.json.interactions.open === 'number',
    `open=${org.json?.interactions?.open} 未送达=${org.json?.interactions?.undelivered}`)
  const itx = await get('/api/interactions')
  check('/api/interactions 可读', itx.ok && typeof itx.json?.open === 'number',
    `open=${itx.json?.open} P1×${itx.json?.byPriority?.P1 ?? 0}`)
  const probes = await get('/api/organization?dispatch=')
  check('组织视图链校验通过', probes.json?.chain?.ok === true, `${probes.json?.chain?.total} 行`)
  const tasks = await get('/api/tasks?limit=5')
  const taskRows = Array.isArray(tasks.json?.tasks) ? tasks.json.tasks : []
  check('/api/tasks 可读且带任务级模式', tasks.ok && taskRows.every((t) => t.organizationMode === 'standard' || t.organizationMode === 'department'),
    `mode=${tasks.json?.mode} 任务=${taskRows.length}｜${taskRows.slice(0, 3).map((t) => `${t.id.slice(-6)}=${t.organizationMode}/${t.organizationModeSource ?? '-'}`).join(' ')}`)
  check('部门任务带派遣排序、标准任务不带', taskRows.every((t) => (t.organizationMode === 'department') === (t.dispatch != null)),
    taskRows.filter((t) => t.organizationMode === 'department').length + ' 个部门任务')
  const control = await get('/api/control')
  check('/api/control 队列快照可读', control.ok && control.json?.queue != null,
    `在飞 ${control.json?.queue?.running}/${control.json?.queue?.globalLimit} 等待 ${control.json?.queue?.waiting}`)
  const protocols = await get('/api/protocols')
  check('/api/protocols 可读（协议覆盖 + 模板数 + 自检）', protocols.ok && Array.isArray(protocols.json?.probes) && Number.isFinite(Number(protocols.json?.templates)),
    `协议 ${protocols.json?.probes?.length} 模板 ${protocols.json?.templates} 自检=${protocols.json?.selfCheck?.ok === true ? '通过' : String(protocols.json?.selfCheck?.problems?.length ?? '-') + ' 项问题'}`)
  const tune = await get('/api/tune')
  check('/api/tune 可读', tune.ok && tune.json?.report != null,
    `建议 ${tune.json?.proposals?.length ?? 0} 条`)
  // 学习链·路由权重：数据面给六维权重对象，页面按业务维度中文渲染（不得出现原始 JSON 串）
  const routing = await get('/api/routing')
  // 六维权重来自"已应用"或"样本建议"（建议模式不自动突变 → applied 恒 null 是正常态）
  const w = routing.json?.applied ?? routing.json?.suggestion?.weights ?? null
  // 新实例/样本不足时本就没有可读权重：此时要求服务给出明确的空样本原因，不能把正常空态误判成回归。
  const weightKeys = ['q', 's', 'r', 'c', 'l', 'f']
  const routingOk = routing.ok && (w != null
    ? weightKeys.every((k) => Number.isFinite(Number(w[k])))
    : typeof routing.json?.suggestion?.reason === 'string')
  check('/api/routing 六维权重可读（空样本时给出原因）', routingOk,
    w != null
      ? `模式 ${routing.json?.mode}｜` + Object.entries(w).filter(([, v]) => Number.isFinite(Number(v))).map(([k, v]) => `${k}=${v}`).join(' ')
      : `模式 ${routing.json?.mode} 样本 ${routing.json?.samples ?? 0}｜${routing.json?.suggestion?.reason ?? '无原因'}`)
  // 页面侧由 present 标记（RT_DIM/rtText）守护：权重必须走维度词表渲染，不得直接上屏 JSON 串
  check('页面路由权重走维度词表渲染', page.text.includes('RT_DIM') && page.text.includes('rtText'),
    '渲染函数与维度词表均在页面内')
  const overview = await get('/api/overview')
  check('/api/overview 可读', overview.ok && overview.json?.global != null,
    `任务 ${overview.json?.global?.tasks?.total ?? '-'} 模型 ${overview.json?.global?.models?.decisions ?? '-'}`)
  check('全局报表带人工介入口径', overview.json?.global?.interactions != null,
    `待答 ${overview.json?.global?.interactions?.open}`)
  // 运行时能力面：技能/MCP 是否真被执行器看见（不能只看配置或进程存活）——
  // 技能服务缺席（旧宿主）时不要求注册，但技能服务可用而随包技能未注册必须判失败。
  const runtime = await get('/api/runtime')
  const allow = Array.isArray(runtime.json?.tools?.executorAllow) ? runtime.json.tools.executorAllow : []
  const allowMcp = allow.filter((name) => String(name).startsWith('mcp__')).length
  check('/api/runtime 可读（执行器预设 / 技能 / MCP 能力面）',
    runtime.ok && runtime.json?.skills != null && Array.isArray(runtime.json?.tools?.executorAllow)
      && typeof runtime.json?.version === 'string',
    `版本 ${runtime.json?.version} 预设 ${runtime.json?.executorPreset} 技能服务 ${runtime.json?.skills?.serviceAvailable}`)
  const bundledSkills = runtime.json?.skills?.bundled ?? []
  const skillsOk = runtime.json?.skills?.serviceAvailable
    ? bundledSkills.length === 2 && bundledSkills.every((s) => s.registered === true)
    : bundledSkills.every((s) => s.registered === false)
  check('随包技能注册状态诚实，执行器可见 skill 且 MCP 与执行器白名单一致',
    runtime.ok && skillsOk && allow.includes('skill') && allowMcp === (runtime.json?.tools?.mcpCount ?? -1),
    `随包技能 ${bundledSkills.filter((s) => s.registered).length}/${bundledSkills.length} 已注册｜允许集含 skill=${allow.includes('skill')} MCP=${allowMcp}/${runtime.json?.tools?.mcpCount ?? 0}`)
  // 界面语言：数据面给"当前语言 + 可写性"，页面首屏按同一值渲染（不得各说各话）
  const lang = await get('/api/lang')
  check('/api/lang 可读（语言 + 可写性）', lang.ok && 'value' in (lang.json ?? {}) && typeof lang.json?.writable === 'boolean',
    `语言=${lang.json?.value ?? '未设置'} 可写=${lang.json?.writable}`)
  check('首屏语言与语言接口一致', lang.json?.value == null
    || page.text.includes('data-cortex-lang="' + lang.json.value + '"'),
    `data-cortex-lang=${(page.text.match(/data-cortex-lang="([a-z-]+)"/) ?? [])[1] ?? '无（未设置）'}`)
} catch (error) {
  check('实时自检执行', false, error instanceof Error ? error.message : String(error))
}

console.log(`\nCortex 实时实例自检 ${base}：`)
for (const r of results) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` —— ${r.detail}` : ''}`)
const pass = results.length - failures
console.log(`\n合计：${pass}/${results.length} 通过`)
process.exit(failures)
