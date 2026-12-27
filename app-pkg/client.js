/**
 * Cortex 客户端 bundle（；重构为自包含）：
 * DSH 对话侧边栏"看门狗"入口——注册 sidebar.footer.action 槽，点击打开看门狗管理页。
 *
 * 为什么必须自包含：dsh-client-modules 的 clientExportOf 解析入口包（dsh-cortex，主包 package.json
 * 已声明 dsh.client + exports["./client"] -> ./app-pkg/client.js，app-pkg 随包发布）并以该文件作为
 * bundle serve（/plugins/dsh-cortex/client.js?rev=…，rev=该文件内容哈希）；
 * 浏览器端按 URL 解析相对 import——`import '../lib/client.js'` 会解析为 /plugins/lib/client.js
 * （不存在）→ 动态导入失败 → factory 未注册 → "loaded without registering"。
 * 官方 @deepseek-ai/dsh-client-ui-* bundle 均为单文件 factory（tsdown 打包产物），本文件同构：
 * factory(require) 内 require('react/jsx-runtime') 等已注册模块；导出 apply(ctx)/inject。
 *
 * 行为：注册 sidebar.footer.action 槽（list 型 foot 动作，与 ui-cordis/用户配置并列），
 * 渲染图标按钮——点击 window.open 打开 http://127.0.0.1:8788/watchdog
 * （与 cordis.patch.yml 的 uiPort 默认值一致；端口被改/服务未启用时按钮打开失败不影响 SPA，
 * 降级入口：Cortex 主控制台 header 链接与 /cortex watchdog ui 打印 URL）。
 */

window.__ModuleLoader__.load({
  id: 'dsh-cortex', // 必须精确等于 loader entry 名（bundle 层 profile patch name: dsh-cortex）——加载器按此查注册表
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
    var react_jsx_runtime = require('react/jsx-runtime')
    var jsx = react_jsx_runtime.jsx
    var react = require('react')
    var useState = react.useState
    var useEffect = react.useEffect
    var useCallback = react.useCallback
    var useRef = react.useRef

    /** 本次插件需要的 ClientContext 服务（与官方 ui-jobs 同风格：服务名，非包名）。 */
    const inject = ['slots', 'locale']

    // Cortex 控制台 origin 的唯一来源：宿主通过 index 注入 window.__CORTEX_CFG__（见 lib/index.js
    // webserver/index-inject）；旧加载器/无注入时回退默认 8788（既定独立端口语义）。
    function cortexUiOrigin() {
      // 显式 >0 判断：uiPort=0 曾被 || 当缺失回退 8788，而随机端口场景应由宿主注入实际端口；
      // 这里只接受正数端口，缺失/0/非法值才回退默认 8788。
      var raw = window.__CORTEX_CFG__ && window.__CORTEX_CFG__.uiPort
      var n = Number(raw)
      var port = Number.isFinite(n) && n > 0 ? n : 8788
      return 'http://127.0.0.1:' + port
    }

    /**
     * 侧边栏 foot 动作槽（owner share={wide}）：wide=展开列（图标+文字 42px 行），rail=56px 圆钮。
     * 协调化：①图标=SVG 单色线稿（盾形钟面——定时注入与目标守卫语义，
     * stroke=currentColor 随主题色，替代 emoji 与官方 Icon 族 14-16px 线稿风格对齐，且不依赖断链的
     * dsh-client-ui-primitives 包）；②样式对齐官方 footer 模板（cordis/settings 实证）：
     * 42px 高 / calc(100%+4px) 宽 / radius 12px / 文字 14px --dsw-alias-label-primary / 窄列 36px 圆形。
     * 实机修复保留：jsx(type, props, key) 的第三参是 **key**——children 必须经 props.children。
     */
    function WatchdogAction(_props) {
      var wide = _props.wide
      // hover 反馈（官方按钮的 :hover 背景——内联样式无 hover 伪类，用 React state 实现同效）
      var react = require('react')
      var hover = react.useState(false)
      var isHover = hover[0]
      var setHover = hover[1]
      var shield = jsx('svg', {
        width: wide ? 16 : 18,
        height: wide ? 16 : 18,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        children: [
          jsx('path', { d: 'M8 1.6l5.2 2.1v3.6c0 3.1-2 5.8-5.2 6.9-3.2-1.1-5.2-3.8-5.2-6.9V3.7z' }),
          jsx('path', { d: 'M8 5.4v2.4l1.7 1' })
        ]
      })
      var label = wide ? jsx('span', { children: t('watchdog.label') }) : null
      return jsx('button', {
        onClick: function () {
          window.open(cortexUiOrigin() + '/watchdog', '_blank')
        },
        onMouseEnter: function () { setHover(true) },
        onMouseLeave: function () { setHover(false) },
        title: t('watchdog.title'),
        'aria-label': t('watchdog.label'),
        children: [shield, label],
        style: {
          display: 'inline-flex',
          alignItems: 'center',
          // 实机反馈①：wide 图标+文字左对齐（与官方 settings/cordis 触发行一致）
          justifyContent: wide ? 'flex-start' : 'center',
          width: wide ? 'calc(100% + 4px)' : 36,
          height: wide ? 42 : 36,
          margin: wide ? '0 -2px' : '8px 0 10px',
          padding: wide ? '0 10px 0 8px' : 0,
          gap: 8,
          borderRadius: wide ? 12 : '50%',
          color: 'var(--dsw-alias-label-primary)',
          background: isHover ? 'var(--dsw-alias-interactive-bg-hover)' : 'transparent',
          border: 'none',
          fontSize: 14,
          cursor: 'pointer',
          flex: 'none'
        }
      })
    }

    /**
     * 设置弹窗 section 页（settings.section 槽：list 型，nav 在设置弹窗左侧，内容列渲染本组件）。
     * 端口与侧边栏一致（回退 8788——Cortex 端口保持独立的既定语义）。
     */
    function CortexSection(_props) {
      var base = cortexUiOrigin()
      function btn(label, url) {
        return jsx('button', {
          onClick: function () { window.open(url, '_blank') },
          children: label,
          style: {
            padding: '8px 14px', borderRadius: 10, border: '1px solid var(--dsw-alias-interactive-bg-hover)',
            background: 'var(--dsw-alias-interactive-bg)', color: 'var(--dsw-alias-label-primary)',
            fontSize: 13, cursor: 'pointer', flex: 'none'
          }
        })
      }
      return jsx('div', {
        children: [
          jsx('div', { style: { fontWeight: 600, marginBottom: 6, fontSize: 15, color: 'var(--dsw-alias-label-primary)' }, children: t('settings.title') }),
          jsx('div', { style: { color: 'var(--dsw-alias-label-secondary)', margin: '0 0 14px', lineHeight: 1.6, fontSize: 13 }, children: t('settings.desc') }),
          jsx('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
            btn(t('settings.open'), base),
            btn(t('settings.watchdog'), base + '/watchdog')
          ] })
        ],
        style: { maxWidth: 420 }
      })
    }

    // ─────────────────────────────────────────────────────────────────────────────
    // 会话「任务」面板（conversation.view 槽，位于「轨迹」右侧）：
    // 卡片 / 看板 / 甘特 三模式，数据来自 Cortex 控制台 GET /api/tasks?session=<id>。
    // 只读展示（无写操作）；组件仅在 tab 激活时挂载 → 10s 轮询仅在该 tab 打开时运行。
    // 四套框架（RASCI/Eisenhower/MoSCoW/WSJF）由服务端确定性推导（lib/engine/task-view.js）。
    // 主题：全部走 DSW 语义变量（--dsw-alias-*），亮暗主题自动适配，与「轨迹」一致。
    // ─────────────────────────────────────────────────────────────────────────────

    /**
     * 面板词典（与 DSH 语言设置同源：ctx.locale 注册 + bind 得到的 t）。
     * 为什么补齐：面板此前把**所有界面文案写死在中文**（字段标签/状态/表头/按钮/确认框），
     * 用户在 DSH 里选 English 后，只有 tab 名跟随、面板主体仍是中文——插件的 i18n 只做了一半。
     * 约束：DSH 语言可能是任意语言包，bind 后的 t 未命中键时回退键名 → 这里以中文为基准键值、
     * 英文为第二语言；新增文案一律进本词典（不得再写死中文字面量）。
     */
    var L10N = {
      'tasks.title': { zh: '任务', en: 'Tasks' },
      // 侧边栏 / 设置页
      'watchdog.label': { zh: '看门狗', en: 'Watchdog' },
      'watchdog.title': { zh: '看门狗：定时任务注入与目标达成评估循环', en: 'Watchdog: scheduled task injection + goal-reached evaluation loop' },
      'settings.title': { zh: 'Cortex 控制台', en: 'Cortex console' },
      'settings.desc': { zh: '低成本多模型编排引擎：任务轨迹 / KPI 报表 / 模型矩阵 / 评测中心 / 看门狗管理。', en: 'Low-cost multi-model orchestration: task traces / KPI reports / model matrix / evaluation center / watchdog.' },
      'settings.open': { zh: '打开控制台', en: 'Open console' },
      'settings.watchdog': { zh: '看门狗管理页', en: 'Watchdog page' },
      // 状态标签（与 lib/engine 状态机一一对应；未知状态回退原值）
      'status.planning': { zh: '规划中', en: 'planning' }, 'status.pending': { zh: '待执行', en: 'pending' },
      'status.running': { zh: '执行中', en: 'running' }, 'status.review': { zh: '待复核', en: 'review' },
      'status.complete': { zh: '已完成', en: 'complete' }, 'status.accepted': { zh: '已验收', en: 'accepted' },
      'status.succeeded': { zh: '成功', en: 'succeeded' }, 'status.failed': { zh: '失败', en: 'failed' },
      'status.replaced': { zh: '已替换', en: 'replaced' }, 'status.decomposed': { zh: '已拆解', en: 'decomposed' },
      'status.human_review': { zh: '人工审核', en: 'human review' }, 'status.cancelled': { zh: '已取消', en: 'cancelled' },
      // 部门模式：生效的治理冻结（等人工/主模型解除否决，非普通失败）
      'status.blocked_by_veto': { zh: '已否决待确认', en: 'vetoed, pending' },
      'status.conflict': { zh: '冲突待裁决', en: 'conflict' },
      'status.other': { zh: '其它', en: 'other' },
      // 视图与筛选
      'view.cards': { zh: '卡片', en: 'Cards' }, 'view.kanban': { zh: '看板', en: 'Board' },
      'view.gantt': { zh: '甘特', en: 'Gantt' }, 'view.dept': { zh: '部门', en: 'Departments' },
      'filter.all': { zh: '全部', en: 'All' },
      'scope.all': { zh: '全部', en: 'All' },
      'btn.refresh': { zh: '刷新', en: 'Refresh' }, 'btn.expand': { zh: '展开', en: 'Expand' }, 'btn.collapse': { zh: '收起', en: 'Collapse' },
      'btn.close': { zh: '关闭', en: 'Close' },
      'btn.approve': { zh: '批准', en: 'Approve' }, 'btn.ack': { zh: '认领', en: 'Ack' }, 'btn.done': { zh: '完成', en: 'Done' },
      'btn.deleteTask': { zh: '删除任务', en: 'Delete task' },
      // 字段标签
      'f.background': { zh: '背景', en: 'Context' }, 'f.goal': { zh: '目标', en: 'Goal' },
      'f.execution': { zh: '执行', en: 'Execution' }, 'f.output': { zh: '产出', en: 'Output' },
      'f.score': { zh: '评分', en: 'Score' }, 'f.role': { zh: '责任', en: 'Responsibility' },
      'f.priority': { zh: '优先级', en: 'Priority' }, 'f.dept': { zh: '部门', en: 'Department' },
      'f.governance': { zh: '治理', en: 'Governance' }, 'f.info': { zh: '信息', en: 'Info' },
      'f.mode': { zh: '模式', en: 'Mode' }, 'f.action': { zh: '操作', en: 'Actions' },
      'f.contract': { zh: '输出契约', en: 'Output contract' }, 'f.failure': { zh: '失败', en: 'Failure' },
      'f.status': { zh: '状态', en: 'Status' }, 'f.model': { zh: '模型', en: 'Model' },
      'f.started': { zh: '开始', en: 'Started' }, 'f.finished': { zh: '结束', en: 'Finished' },
      'f.duration': { zh: '耗时', en: 'Duration' }, 'f.cost': { zh: '成本', en: 'Cost' },
      'f.failureType': { zh: '失败类型', en: 'Failure type' },
      // 概览统计条
      'sum.tasks': { zh: '任务', en: 'Tasks' }, 'sum.nodes': { zh: '节点', en: 'Nodes' },
      'sum.cost': { zh: '成本', en: 'Cost' }, 'sum.models': { zh: '模型', en: 'Models' },
      // 执行方式 / 责任 / 优先级
      'how.compute': { zh: '引擎确定性计算', en: 'engine-computed (deterministic)' },
      'how.aggregate': { zh: '结果聚合', en: 'result aggregation' },
      'how.planning': { zh: '规划拆分', en: 'planning split' },
      'how.single': { zh: '模型单轮执行', en: 'single model turn' },
      'how.engine': { zh: '引擎', en: 'engine' }, 'how.execModel': { zh: '执行模型', en: 'execution model' },
      'how.supervisor': { zh: '监督者（规划与验收）', en: 'supervisor (planning + review)' },
      'how.reviewed': { zh: '已复核', en: 'reviewed' },
      'pri.high': { zh: '高', en: 'high' }, 'pri.mid': { zh: '中', en: 'medium' }, 'pri.low': { zh: '低', en: 'low' },
      // 数值/字符串拼装模板
      'x.items': { zh: '{n} 项{head}', en: '{n} item(s){head}' },
      'x.empty': { zh: '空', en: 'empty' },
      'x.scoreConf': { zh: '评分 {score} · 置信度 {conf}', en: 'score {score} · confidence {conf}' },
      'x.inputOutput': { zh: '输入 {i} / 输出 {o}', en: 'in {i} / out {o}' },
      'x.cached': { zh: '缓存命中 {c}', en: 'cache hit {c}' },
      'x.inputPrefix': { zh: '输入：{v}', en: 'input: {v}' },
      'x.listSep': { zh: '、', en: ', ' },
      'x.outputKeys': { zh: '输出键 {keys}', en: 'output keys {keys}' },
      'x.depends': { zh: '依赖 {list}', en: 'depends on {list}' },
      'x.authority': { zh: '授权 {level}', en: 'authority {level}' },
      'x.stepNo': { zh: '第 {n} 步', en: 'step {n}' },
      'x.subItems': { zh: '{n} 子项', en: '{n} sub-item(s)' },
      'x.nodeCount': { zh: '{n} 节点', en: '{n} node(s)' },
      'x.deptCount': { zh: '{d} 个部门 · {n} 节点', en: '{d} department(s) · {n} node(s)' },
      'x.domainLine': { zh: '领域 {domain}', en: 'domain {domain}' },
      'x.risk': { zh: '风险 {v}', en: 'risk {v}' },
      'x.quality': { zh: '质量目标 {v}', en: 'quality target {v}' },
      'x.strategy': { zh: '策略 {v}', en: 'strategy {v}' },
      'x.created': { zh: '{id} · 创建 {time}', en: '{id} · created {time}' },
      'x.doneSlash': { zh: '{done}/{total} 节点', en: '{done}/{total} nodes' },
      'x.must': { zh: '必做 {n}', en: 'mandatory {n}' },
      'x.vetoed': { zh: '已否决 {n}', en: 'vetoed {n}' },
      'x.pendingApprovals': { zh: '待批关键操作 {n} 项（批准后才执行）', en: '{n} critical op(s) awaiting approval (not executed until approved)' },
      'x.pendingTodos': { zh: '待办 {n} 项', en: '{n} to-do(s)' },
      // 任务模式（任务属性）
      'mode.dept': { zh: '部门（归属·授权·治理）', en: 'department (ownership · authority · governance)' },
      'mode.std': { zh: '标准（零额外开销）', en: 'standard (zero overhead)' },
      'mode.byModel': { zh: '模型选择', en: 'chosen by the model' },
      'mode.byAuto': { zh: '引擎按画像判定', en: 'inferred from the profile' },
      'mode.byHuman': { zh: '人工改判', en: 'changed by a human' },
      // 空态/错误/交互
      'empty.loading': { zh: '加载中…', en: 'Loading…' },
      'empty.noTasks': { zh: '当前会话暂无任务', en: 'No tasks in this session yet' },
      'empty.noFiltered': { zh: '当前筛选下无任务', en: 'No tasks match this filter' },
      'empty.noTiming': { zh: '暂无计时数据（仅显示状态与规模）', en: 'No timing data (status and scale only)' },
      'empty.noDept': { zh: '当前范围没有部门模式的任务（模式由主模型按任务选择：安全/合规/法务/审计、需必查证据或可否决结论、多部门协同 → 部门；选「自动」时由引擎按难度判定）', en: 'No department-mode task in this scope (the model chooses the mode per task: security/compliance/legal/audit, required evidence or vetoable conclusions, multi-department work → department; "auto" lets the engine decide by difficulty)' },
      'err.load': { zh: '加载失败：', en: 'Load failed: ' },
      'err.delete': { zh: '删除失败：', en: 'Delete failed: ' },
      'err.approve': { zh: '批准失败：', en: 'Approval failed: ' },
      'err.action': { zh: '待办操作失败：', en: 'To-do action failed: ' },
      'confirm.delete': { zh: '删除任务 {id} 及其节点/执行记录？', en: 'Delete task {id} with its nodes/attempts?' },
      'hint.clickToggle': { zh: '点击展开 / 收起', en: 'Click to expand / collapse' },
      // 右侧 Session 悬停卡片（官方 sidebar.session.row.hover）里的子任务概要
      'hover.title': { zh: '子任务', en: 'Subtasks' },
      'hover.aria': { zh: 'Cortex 子任务概要', en: 'Cortex subtask summary' },
      'hover.progress': { zh: '{done}/{total} 完成', en: '{done}/{total} done' },
      'hover.more': { zh: '另有 {n} 个子任务', en: '{n} more subtask(s)' },
      'label.legend': { zh: '状态色', en: 'Status colours' },
      'label.unassigned': { zh: '未归属', en: 'unassigned' }
    }
    // t：词典的 zh 基准值同时是**兜底**——DSH 语言包未覆盖本词典（例如 ja）时仍显示中文而不是键名。
    // bind 结果缓存一次（bind 每次调用都会新建查询函数；本函数在渲染热路径上被调用数百次）。
    var translate = null
    // ClientContext 只在 apply(ctx) 的字面作用域里存在；t() 在其内部被渲染热路径调用，
    // 必须从模块级引用拿 ctx.locale（此前直接读未声明的 ctx → ReferenceError 被 catch → 英文永远失效）。
    var localeCtx = null
    var t = function (key, v) {
      if (translate === null) {
        try { translate = localeCtx && localeCtx.locale && localeCtx.locale.bind ? localeCtx.locale.bind('cortex') : false } catch { translate = false }
      }
      var entry = L10N[key]
      var label = translate ? translate(key) : null
      // 分支解决：t() 未命中键时会把**键名**原样返回（DSH 行为），界面出现 'f.goal' 这种键名不可接受；
      // 因此"未命中（返回键名）"统一回退到中文基准值（词典是随插件发布的完整集合）。
      var text = (label == null || label === key) ? (entry ? entry.zh : key) : label
      if (v != null) for (var k in v) text = text.split('{' + k + '}').join(String(v[k]))
      return text
    }
    // 别名：taskCard(t, ui) / tokText(tk) 等函数的历史参数名会遮蔽 t → 这些函数内一律用 T() 取词条
    var T = t

    // ── 面板样式（一次性注入；短前缀 cx- 防冲突；颜色全部走 DSW 语义变量，亮暗主题自动适配） ──
    var TASK_CSS = [
      '.cx{padding:12px 14px;font-size:13px;line-height:1.5;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);height:100%;overflow:auto;box-sizing:border-box}',
      '.cx *{box-sizing:border-box}',
      '.cx-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px}',
      '.cx-title{font-weight:600;font-size:14px}',
      '.cx-grow{flex:1;min-width:0}',
      '.cx-seg{display:inline-flex;border:1px solid var(--dsw-alias-border-l);border-radius:8px;overflow:hidden}',
      '.cx-seg>button{background:transparent;border:0;padding:4px 11px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit}',
      '.cx-seg>button+button{border-left:1px solid var(--dsw-alias-border-l)}',
      '.cx-seg>button:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cx-seg>button.on{background:var(--dsw-alias-interactive-bg-active);color:var(--dsw-alias-label-primary);font-weight:600}',
      '.cx-btn{background:transparent;border:1px solid var(--dsw-alias-border-l);border-radius:8px;padding:4px 10px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit}',
      '.cx-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.cx-chips{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-bottom:9px}',
      // 待办/待批区（部门模式）：整块浅底 + 行内按钮，待批行用错误色强调"不批准就不执行"
      '.cx-pending{background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l);border-radius:8px;padding:6px 9px;margin-bottom:9px}',
      '.cx-pending .cx-kv{display:flex;align-items:center;gap:6px;font-size:12px}',
      '.cx-pending .cx-btn{padding:2px 8px;font-size:11px}',
      '.cx-chiplbl{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none}',
      '.cx-chip{max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;border:1px solid var(--dsw-alias-border-l);background:transparent;border-radius:12px;padding:2px 10px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer;font-family:inherit}',
      '.cx-chip:hover{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.cx-chip.on{background:var(--dsw-alias-state-business-primary);border-color:var(--dsw-alias-state-business-primary);color:#fff;font-weight:600}',
      '.cx-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(84px,1fr));gap:6px;margin-bottom:10px}',
      '.cx-stat{background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l);border-radius:8px;padding:6px 9px;min-width:0}',
      '.cx-stat b{display:block;font-size:15px;font-weight:600;line-height:1.3}',
      '.cx-stat span{display:block;font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.cx-card{background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l);border-radius:10px;margin-bottom:8px;overflow:hidden}',
      '.cx-cardh{display:flex;align-items:center;gap:7px;padding:8px 10px;cursor:pointer;min-width:0}',
      '.cx-cardh:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cx-cardb{border-top:1px solid var(--dsw-alias-border-l);padding:5px 6px 8px}',
      '.cx-goal{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.cx-meta{font-size:11px;color:var(--dsw-alias-label-tertiary);white-space:nowrap;flex:none}',
      '.cx-caret{width:14px;flex:none;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:10px;background:transparent;border:0;cursor:pointer;padding:0;font-family:inherit;line-height:1}',
      '.cx-caret.on{color:var(--dsw-alias-label-primary)}',
      '.cx-dot{width:8px;height:8px;border-radius:50%;flex:none;background:currentColor}',
      '.cx-row{display:flex;align-items:center;gap:7px;padding:4px 8px;border-radius:7px;cursor:pointer;min-width:0}',
      '.cx-row:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cx-row.sel{background:var(--dsw-alias-interactive-bg-active);box-shadow:inset 0 0 0 1px var(--dsw-alias-state-business-primary)}',
      '.cx-path{font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none;min-width:32px}',
      '.cx-sub{font-size:11px;color:var(--dsw-alias-label-tertiary);flex:none}',
      '.cx-badge{font-size:11px;line-height:16px;padding:0 6px;border-radius:9px;border:1px solid currentColor;white-space:nowrap;flex:none}',
      '.cx-dim{color:var(--dsw-alias-label-tertiary)}',
      '.cx-cols{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(176px,1fr);gap:8px;overflow-x:auto;align-items:start;padding-bottom:4px}',
      '.cx-col{background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l);border-radius:10px;padding:7px;min-width:0}',
      '.cx-colh{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;margin-bottom:6px;padding:0 2px}',
      '.cx-count{margin-left:auto;font-size:11px;font-weight:400;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover);border-radius:9px;padding:0 7px}',
      '.cx-kcard{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l);border-left-width:3px;border-radius:8px;padding:6px 8px;margin-bottom:6px;cursor:pointer;min-width:0}',
      '.cx-kcard:hover{border-color:var(--dsw-alias-state-business-primary)}',
      '.cx-tags{display:flex;gap:4px;flex-wrap:wrap;margin-top:4px}',
      '.cx-gax{display:flex;align-items:flex-end;gap:8px;margin:4px 0 6px}',
      '.cx-gtrack{flex:1;position:relative;height:15px;border-bottom:1px solid var(--dsw-alias-border-l)}',
      '.cx-gtick{position:absolute;bottom:0;top:0;width:1px;background:var(--dsw-alias-border-l)}',
      '.cx-gtickl{position:absolute;bottom:1px;font-size:10px;color:var(--dsw-alias-label-tertiary);transform:translateX(-50%);white-space:nowrap}',
      '.cx-glabel{flex:none;width:186px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,Consolas,monospace;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.cx-gdur{flex:none;width:50px;text-align:right;font-size:11px;color:var(--dsw-alias-label-tertiary)}',
      '.cx-growrow{display:flex;align-items:center;gap:8px;min-width:0}',
      '.cx-gbar{position:absolute;top:2px;bottom:2px;border-radius:3px;opacity:.9}',
      '.cx-gpt{position:absolute;top:5px;width:6px;height:6px;border-radius:50%}',
      '.cx-legend{display:flex;gap:10px;flex-wrap:wrap;font-size:11px;color:var(--dsw-alias-label-tertiary);margin-top:10px}',
      '.cx-lgi{display:inline-flex;align-items:center;gap:4px}',
      '.cx-drawer{position:sticky;bottom:0;margin-top:10px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-state-business-primary);border-radius:10px;padding:9px 11px;box-shadow:0 -4px 14px rgba(0,0,0,.18)}',
      '.cx-dh{display:flex;align-items:center;gap:7px;margin-bottom:6px}',
      '.cx-dl{display:grid;grid-template-columns:auto 1fr;gap:3px 10px;margin:0;font-size:12px}',
      '.cx-dl dt{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.cx-dl dd{margin:0;word-break:break-word;min-width:0}',
      '.cx-pre{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l);border-radius:6px;padding:6px 8px;font-size:11px;max-height:140px;overflow:auto;white-space:pre-wrap;word-break:break-all;margin:0}',
      '.cx-empty{padding:26px;text-align:center;color:var(--dsw-alias-label-tertiary)}',
      '.cx-err{color:var(--dsw-alias-state-error-primary)}',
      '.cx-planning,.cx-pending,.cx-replaced,.cx-decomposed,.cx-cancelled{color:var(--dsw-alias-label-tertiary)}',
      '.cx-running{color:var(--dsw-alias-state-business-primary)}',
      '.cx-review,.cx-human_review{color:var(--dsw-alias-state-warn-label)}',
      '.cx-complete,.cx-accepted,.cx-succeeded{color:var(--dsw-alias-state-success-primary)}',
      '.cx-failed{color:var(--dsw-alias-state-error-primary)}',
      // ── 舒展排版（用户反馈"太紧凑"）：加大留白/行高，后置覆盖前面的密度值 ──
      '.cx{padding:16px 18px;line-height:1.65}',
      '.cx-bar{gap:10px;margin-bottom:14px}',
      '.cx-stats{gap:8px;margin-bottom:14px}',
      '.cx-stat{padding:9px 11px}',
      '.cx-card{margin-bottom:12px}',
      // 任务卡头部两行：标题行 + 指标行（收起态也有高度与信息量——用户反馈"收起状态可增加高度"）
      '.cx-cardh{display:block;padding:13px 15px}',
      '.cx-cardh:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cx-cardrow{display:flex;align-items:center;gap:9px;min-width:0}',
      '.cx-cardmeta{display:flex;flex-wrap:wrap;gap:4px 16px;margin:8px 0 0 22px;font-size:11.5px;color:var(--dsw-alias-label-tertiary)}',
      '.cx-danger{color:var(--dsw-alias-state-error-primary);border-color:currentColor}',
      '.cx-danger:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-state-error-primary)}',
      '.cx-cardb{padding:8px 10px 12px}',
      '.cx-chips{gap:7px;margin-bottom:12px}',
      '.cx-chip{padding:3px 12px}',
      '.cx-cols{gap:10px}',
      '.cx-col{padding:10px}',
      '.cx-kcard{padding:9px 11px;margin-bottom:8px}',
      '.cx-row{padding:6px 10px}',
      // ── 子任务卡（完整展示：背景/是什么/怎么做/成果/角色/框架） ──
      '.cx-node{border:1px solid var(--dsw-alias-border-l);border-radius:9px;margin:7px 0;background:var(--dsw-alias-bg-base);overflow:hidden}',
      '.cx-nodeh{display:flex;align-items:center;gap:8px;padding:9px 11px;cursor:pointer;min-width:0}',
      '.cx-nodeh:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.cx-nodeb{padding:4px 11px 12px}',
      '.cx-f{display:grid;grid-template-columns:60px 1fr;gap:4px 10px;padding:6px 0;font-size:12.5px;line-height:1.65}',
      '.cx-f+.cx-f{border-top:1px dashed var(--dsw-alias-border-l)}',
      '.cx-fk{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.cx-fv{color:var(--dsw-alias-label-primary);word-break:break-word;min-width:0}',
      '.cx-fv.dim{color:var(--dsw-alias-label-secondary)}',
      '.cx-fv.err{color:var(--dsw-alias-state-error-primary)}',
      '.cx-kline{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word;font-size:12.5px;line-height:1.6;margin:5px 0 0}',
      '.cx-kv{font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);word-break:break-word;margin-top:4px}',
      // 长文本折叠（避免"文案过长展示不全"）：默认约 3 行高度，点击展开/收起。
      // 用 max-height（不依赖 -webkit-line-clamp：实测 span + -webkit-box 会被算成 1 行而截掉正文）
      '.cx-clamp{display:block;max-height:64px;overflow:hidden;cursor:pointer}',
      '.cx-clamp:hover{color:var(--dsw-alias-label-primary)}',
      '.cx-clamp.cx-open{max-height:none;overflow:visible}',
      // 产出：JSON → 可读键值对（不再抛 JSON 串）
      '.cx-pairs{display:grid;gap:2px}',
      '.cx-pair{display:grid;grid-template-columns:minmax(72px,auto) 1fr;gap:8px;align-items:start}',
      '.cx-pairk{color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      '.cx-pairv{color:var(--dsw-alias-label-primary);word-break:break-word;min-width:0}',
      // 甘特：每任务一张卡（"全部"时以卡片区分任务）
      '.cx-gcard{border:1px solid var(--dsw-alias-border-l);border-radius:10px;background:var(--dsw-alias-bg-module-platform);margin-bottom:10px;overflow:hidden}',
      '.cx-gcardh{display:flex;align-items:center;gap:9px;padding:10px 12px;border-bottom:1px solid var(--dsw-alias-border-l);min-width:0}',
      '.cx-gcardgo{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}',
      '.cx-gcardb{padding:8px 12px 10px}',
      '.cx-other{color:var(--dsw-alias-label-dimmed)}'
    ].join('')
    /** 注入面板样式（幂等；仅在浏览器环境）。 */
    function ensureTaskCss() {
      if (typeof document === 'undefined' || document.querySelector('style[data-cortex-tasks]') !== null) return
      var el = document.createElement('style')
      el.setAttribute('data-cortex-tasks', '')
      el.textContent = TASK_CSS
      document.head.appendChild(el)
    }

    // ── 官方 Session 悬停卡片（右侧）的 Cortex 子任务概要样式 ──
    // 为什么独立：不能复用带 padding/height:100%/背景的 .cx 根类（会把官方卡片撑坏）；
    // 颜色只用官方 hovercard 语义 token（该表面亮暗主题下均保持深色），排版对齐官方 schedule/forge hover 行。
    var HOVER_CSS = [
      // 悬停卡片限高：任务/子任务标题都单行省略，最多 3 行 +「另有 N 个」；超出部分裁掉，避免把官方卡片撑高。
      '.cxh{display:flex;flex-direction:column;gap:8px;min-width:0;max-height:150px;overflow:hidden;color:var(--dsw-alias-hovercard-label-primary);font-size:12px;line-height:16px}',
      '.cxh *{box-sizing:border-box}',
      '.cxh-head{display:flex;align-items:baseline;gap:8px;min-width:0}',
      '.cxh-label{flex:none;font-weight:600;color:var(--dsw-alias-hovercard-label-secondary)}',
      '.cxh-progress{flex:none;margin-left:auto;color:var(--dsw-alias-hovercard-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.cxh-task{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-hovercard-label-primary)}',
      '.cxh-bar{height:2px;border-radius:2px;overflow:hidden;background:color-mix(in srgb, var(--dsw-alias-hovercard-label-tertiary) 35%, transparent)}',
      '.cxh-bar>span{display:block;height:100%;border-radius:2px;background:var(--dsw-alias-hovercard-state-done)}',
      '.cxh-list{display:flex;flex-direction:column;gap:8px;margin:0;padding:0;list-style:none}',
      '.cxh-row{display:flex;align-items:flex-start;gap:8px;min-width:0}',
      '.cxh-dot{flex:none;width:6px;height:6px;margin-top:5px;border-radius:50%;background:var(--dsw-alias-hovercard-label-tertiary)}',
      '.cxh-dot[data-tone="done"]{background:var(--dsw-alias-hovercard-state-done)}',
      '.cxh-dot[data-tone="running"]{background:var(--dsw-alias-hovercard-label-primary)}',
      '.cxh-dot[data-tone="error"]{background:var(--dsw-alias-hovercard-state-error)}',
      '.cxh-dot[data-tone="waiting"]{background:var(--dsw-alias-hovercard-label-secondary)}',
      '.cxh-body{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}',
      '.cxh-goal{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-hovercard-label-primary)}',
      '.cxh-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-hovercard-label-secondary)}',
      '.cxh-more{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-hovercard-label-tertiary)}'
    ].join('')
    /** 注入悬停卡片概要样式（幂等；仅浏览器环境；独立 key 不影响任务面板样式）。 */
    function ensureHoverCss() {
      if (typeof document === 'undefined' || document.querySelector('style[data-cortex-hover]') !== null) return
      var el = document.createElement('style')
      el.setAttribute('data-cortex-hover', '')
      el.textContent = HOVER_CSS
      document.head.appendChild(el)
    }

    // ── 会话界面右侧「会话面板」（官方 conversation.session.panel.section）子任务分区样式 ──
    // 面板是正常主题表面（不是 hovercard 深色面）：全部用主题 token；行内结构复用官方
    // data-session-panel-row / data-row-part 标记，排版由官方面板样式表统一负责。
    var PANEL_CSS = [
      '.cxp{display:flex;flex-direction:column;gap:8px;min-width:0;padding:2px 0 4px;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px}',
      '.cxp *{box-sizing:border-box}',
      '.cxp-head{display:flex;align-items:center;gap:8px;min-width:0;padding:0 6px}',
      '.cxp-progress{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.cxp-goal{flex:1;min-width:0;color:var(--dsw-alias-label-primary);font-weight:500;line-height:18px;overflow-wrap:anywhere;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.cxp-toggle{flex:none;display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin:-2px 0;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-tertiary);cursor:pointer}',
      '.cxp-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}',
      '.cxp-toggle:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-alias-state-business-primary);outline-offset:1px}',
      '.cxp-toggle svg{display:block;transition:transform 120ms ease}',
      '@media (prefers-reduced-motion: reduce){.cxp-toggle svg{transition:none}}',
      '.cxp-bar{height:3px;border-radius:2px;overflow:hidden;background:var(--dsw-alias-interactive-bg-hover);margin:0 6px}',
      '.cxp-bar>span{display:block;height:100%;border-radius:2px;background:var(--dsw-alias-state-business-primary)}',
      // 子任务较多时列表自身滚动：复用官方滚动条（global scrollbar.css 的 5px 圆角 token 路径），
      // 在面板表面重绑 l2 档 thumb/hover 颜色，与官方会话面板其余滚动区域一致。
      '.cxp-list{display:flex;flex-direction:column;gap:2px;min-width:0;max-height:240px;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2);padding-right:2px}',
      '.cxp-dot{display:block;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary)}',
      '.cxp-dot[data-tone="done"]{background:var(--dsw-alias-state-success-primary)}',
      '.cxp-dot[data-tone="running"]{background:var(--dsw-alias-state-business-primary)}',
      '.cxp-dot[data-tone="error"]{background:var(--dsw-alias-state-error-primary)}',
      '.cxp-dot[data-tone="waiting"]{background:var(--dsw-alias-state-warn-primary)}',
      '.cxp-status{font-size:12px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}'
    ].join('')
    /** 注入会话面板子任务样式（幂等；仅浏览器环境；独立 key 不影响悬停卡片样式）。 */
    function ensurePanelCss() {
      if (typeof document === 'undefined' || document.querySelector('style[data-cortex-panel]') !== null) return
      var el = document.createElement('style')
      el.setAttribute('data-cortex-panel', '')
      el.textContent = PANEL_CSS
      document.head.appendChild(el)
    }

    /** 节点/任务状态 → 词表键（未知回退原值）。颜色由 cx-<status> 类提供（见 TASK_CSS）。 */
    var STATUS_KEY = {
      planning: 'status.planning', pending: 'status.pending', running: 'status.running', review: 'status.review',
      complete: 'status.complete', accepted: 'status.accepted', succeeded: 'status.succeeded', failed: 'status.failed',
      replaced: 'status.replaced', decomposed: 'status.decomposed', human_review: 'status.human_review', cancelled: 'status.cancelled',
      // 部门模式：生效的治理冻结（等人工/主模型解除否决，非普通失败）
      blocked_by_veto: 'status.blocked_by_veto', conflict: 'status.conflict'
    }

    /** 看板列（列键 → 归入的节点状态 → 列名词表键）。 */
    var KANBAN = [
      ['planning', ['planning'], 'status.planning'],
      ['pending', ['pending'], 'status.pending'],
      ['running', ['running'], 'status.running'],
      ['review', ['review'], 'status.review'],
      ['done', ['complete', 'accepted'], 'status.complete'],
      ['failed', ['failed'], 'status.failed'],
      ['other', ['replaced', 'decomposed', 'human_review', 'cancelled', 'blocked_by_veto'], 'status.other']
    ]

    /** 状态 → 颜色类名（未知回退 pending 灰）。 */
    function statusCls(s) {
      var k = String(s == null ? '' : s).toLowerCase().replace(/[^a-z_]/g, '')
      return 'cx-' + (k || 'pending')
    }
    function statusZh(s) { return STATUS_KEY[s] ? t(STATUS_KEY[s]) : (s == null ? '—' : String(s)) }
    /** 模型 id 缩短（长 GGUF 路径在窄卡片里换行会破坏版面）。 */
    function modelShort(id) {
      var s = String(id || '')
      if (s === '') return ''
      var i = s.lastIndexOf('/')
      var base = i >= 0 ? s.slice(i + 1) : s
      return base.length > 22 ? base.slice(0, 21) + '…' : base
    }

    function pad2(x) { return (x < 10 ? '0' : '') + x }
    function fmtMoney(v) {
      if (v == null) return '-'
      var n = Number(v)
      if (!Number.isFinite(n)) return '-'
      if (n === 0) return '$0'
      if (n < 0.001) return '$' + n.toFixed(6)
      return '$' + n.toFixed(4)
    }
    function fmtTime(iso) {
      if (!iso) return '-'
      var d = new Date(iso)
      if (isNaN(d)) return '-'
      return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }
    function fmtDur(ms) {
      if (ms == null || !Number.isFinite(ms)) return '-'
      if (ms < 1000) return Math.round(ms) + 'ms'
      if (ms < 60000) return (ms / 1000).toFixed(1) + 's'
      return (ms / 60000).toFixed(1) + 'm'
    }
    function fmtClock(ms) {
      var d = new Date(ms)
      return pad2(d.getHours()) + ':' + pad2(d.getMinutes())
    }

    /** 小标签（颜色由传入的类决定；cx-badge 用 currentColor 描边）。 */
    function tag(text, cls) { return jsx('span', { className: 'cx-badge ' + (cls || 'cx-dim'), children: text }) }
    function stag(s) { return jsx('span', { className: 'cx-badge ' + statusCls(s), children: statusZh(s) }) }

    /** 扁平节点 → 树（parentId 归属；缺失父节点视为根）。 */
    function buildTree(nodes) {
      var byId = {}
      var roots = []
      var list = Array.isArray(nodes) ? nodes : []
      list.forEach(function (n) { byId[String(n.id)] = { n: n, kids: [] } })
      list.forEach(function (n) {
        var self = byId[String(n.id)]
        var parent = n.parentId != null ? byId[String(n.parentId)] : null
        if (parent && parent !== self) parent.kids.push(self)
        else roots.push(self)
      })
      return roots
    }

    /** 状态 → 语义色（内联场景：看板左边框 / 甘特条；类名场景见 statusCls）。 */
    var STATUS_COLOR = {
      planning: 'var(--dsw-alias-label-tertiary)', pending: 'var(--dsw-alias-label-tertiary)',
      running: 'var(--dsw-alias-state-business-primary)', review: 'var(--dsw-alias-state-warn-label)',
      complete: 'var(--dsw-alias-state-success-primary)', accepted: 'var(--dsw-alias-state-success-primary)',
      succeeded: 'var(--dsw-alias-state-success-primary)', failed: 'var(--dsw-alias-state-error-primary)',
      human_review: 'var(--dsw-alias-state-warn-label)',
      blocked_by_veto: 'var(--dsw-alias-state-error-primary)'
    }
    function statusColor(s) { return STATUS_COLOR[s] || 'var(--dsw-alias-label-tertiary)' }

    /** 节点详情抽屉（完整视图：背景/目标/执行/产出/评分/责任 + 时间成本 + 输出契约）。 */
    function nodeDetail(n, onClose, ctx) {
      var rows = []
      var push = function (k, v) { if (v != null && v !== '') rows.push(jsx('dt', { key: 'k' + k, children: k }), jsx('dd', { key: 'v' + k, children: v })) }
      push(t('f.status'), statusZh(n.status))
      push(t('f.model'), n.model || '—')
      push(t('f.started'), fmtTime((n.time && n.time.startedAt) || (n.time && n.time.point)))
      push(t('f.finished'), fmtTime(n.time && n.time.finishedAt))
      push(t('f.duration'), fmtDur(n.time && n.time.durationMs))
      push(t('f.cost'), fmtMoney(n.cost))
      if (n.failureType) push(t('f.failureType'), n.failureType)
      return jsx('div', { className: 'cx-drawer', children: [
        jsx('div', { className: 'cx-dh', children: [
          jsx('span', { className: 'cx-path', children: n.path }),
          jsx('span', { className: 'cx-goal', title: n.goal, children: n.goal || '' }),
          stag(n.status),
          jsx('button', { className: 'cx-caret on', title: t('btn.close'), onClick: onClose, children: '✕' })
        ] }),
        fieldOf(t('f.background'), ctx ? bgText(n, ctx) : (n.inputSummary || '—'), 'dim'),
        fieldOf(t('f.goal'), n.goal || '—'),
        fieldOf(t('f.execution'), howText(n)),
        n.failureReason ? jsx('div', { className: 'cx-err', style: { marginTop: 4, fontSize: 12.5 }, children: t('f.failure') + '：' + longText(n.failureReason) }) : null,
        n.result ? jsx('div', { style: { marginTop: 4 }, children: [
          jsx('div', { className: 'cx-fk', children: t('f.output') }),
          (function () {
            var rv = resultView(n)
            if (!rv) return null
            return rv.pairs
              ? jsx('div', { className: 'cx-pairs', children: rv.pairs.map(function (p) {
                return jsx('div', { key: p.k, className: 'cx-pair', children: [
                  jsx('span', { className: 'cx-pairk', children: p.k }),
                  jsx('span', { className: 'cx-pairv', children: longText(p.v) })
                ] })
              }) })
              : jsx('div', { className: 'cx-fv', children: longText(rv.text) })
          })()
        ] }) : null,
        fieldOf(t('f.score'), scoreText(n)),
        fieldOf(t('f.role'), roleText(n), 'dim'),
        fieldOf(t('f.priority'), priorityOf(n), 'dim'),
        deptText(n, ctx && ctx.probeName) ? fieldOf(t('f.dept'), deptText(n, ctx && ctx.probeName), 'dim') : null,
        govText(n) ? fieldOf(t('f.governance'), govText(n), n.governance && n.governance.blocked ? 'err' : 'dim') : null,
        n.outputSchema ? jsx('details', { style: { marginTop: 6 }, children: [
          jsx('summary', { className: 'cx-sub', style: { cursor: 'pointer' }, children: t('f.contract') }),
          jsx('pre', { className: 'cx-pre', children: JSON.stringify(n.outputSchema, null, 2) })
        ] }) : null,
        jsx('dl', { className: 'cx-dl', style: { marginTop: 8, borderTop: '1px dashed var(--dsw-alias-border-l)', paddingTop: '8px' }, children: rows })
      ] })
    }

    /** 总览统计条（紧凑单行区）。 */
    function summaryStrip(s) {
      var items = [
        [t('sum.tasks'), s.total, ''], [statusZh('running'), s.byStatus && s.byStatus.running, 'cx-running'],
        [statusZh('review'), s.byStatus && s.byStatus.review, 'cx-review'], [statusZh('succeeded'), s.byStatus && s.byStatus.succeeded, 'cx-complete'],
        [statusZh('failed'), s.byStatus && s.byStatus.failed, 'cx-failed'], [t('sum.nodes'), s.totalNodes, ''],
        [t('sum.cost'), fmtMoney(s.totalCost), ''], [t('sum.models'), s.modelsUsed ? s.modelsUsed.length : 0, '']
      ]
      return jsx('div', { className: 'cx-stats', children: items.map(function (it) {
        return jsx('div', { key: it[0], className: 'cx-stat', children: [
          jsx('b', { className: it[2], children: it[1] == null ? '0' : String(it[1]) }),
          jsx('span', { children: it[0] })
        ] })
      }) })
    }

    /** 截断（展示收敛）。 */
    function trim(s, n) { var v = String(s == null ? '' : s); return v.length > n ? v.slice(0, n) + '…' : v }
    /** 输出契约的键列表（"怎么做"里的可核对契约）。 */
    function schemaKeys(schema) {
      var s = schema
      for (var i = 0; i < 2 && typeof s === 'string'; i++) { try { s = JSON.parse(s) } catch { return '' } }
      if (!s || typeof s !== 'object') return ''
      var keys = Object.keys(s.properties || {})
      return keys.length ? keys.join(t('x.listSep')) : ''
    }

    /** 字段行（标签 + 值；.cx-f 网格保证换行值左对齐）。 */
    function fieldOf(k, v, cls) {
      return jsx('div', { key: k, className: 'cx-f', children: [
        jsx('span', { className: 'cx-fk', children: k }),
        jsx('span', { className: 'cx-fv ' + (cls || ''), children: v })
      ] })
    }

    /**
     * 任务背景：上级节点目标（该步骤的由来）+ 总任务 + 输入素材。
     * 用" · "分隔、去掉口语化前缀，保持一行可读。
     */
    function bgText(n, ctx) {
      var parts = []
      var parent = ctx && ctx.byId && n.parentId != null ? ctx.byId[String(n.parentId)] : null
      if (parent && parent.goal && String(parent.id) !== String(n.id)) parts.push(parent.goal)
      else if (ctx && ctx.task && ctx.task.goal) parts.push(ctx.task.goal)
      var input = n.inputSummary || (ctx && ctx.task && ctx.task.inputSummary)
      if (input) parts.push(t('x.inputPrefix', { v: input }))
      return parts.length ? parts.join(' · ') : '—'
    }

    /** 执行方式：方式 + 类型 + 能力 + 输出键 + 上游依赖（专业措辞，无框架名）。 */
    function howText(n) {
      var parts = [n.type === 'compute' ? t('how.compute')
        : n.type === 'aggregate' ? t('how.aggregate')
          : n.type === 'planning' ? t('how.planning')
            : t('how.single')]
      if (n.taskType) parts.push(n.taskType)
      if (n.capabilities && n.capabilities.length) parts.push(n.capabilities.join(' / '))
      var keys = schemaKeys(n.outputSchema)
      if (keys) parts.push(t('x.outputKeys', { keys: keys }))
      if (n.dependsOn && n.dependsOn.length) parts.push(t('x.depends', { list: n.dependsOn.join(t('x.listSep')) }))
      return parts.join(' · ')
    }

    /** 优先级：由既有 MoSCoW / WSJF 推导收敛为单一档位（界面不出现框架名）。 */
    function priorityOf(n) {
      var s = n.wsjf && Number.isFinite(n.wsjf.score) ? n.wsjf.score : 50
      if (n.moscow === 'M' || s >= 75) return t('pri.high')
      if (n.moscow === 'S' || s >= 50) return t('pri.mid')
      return t('pri.low')
    }

    /** 责任分配（RASCI 的语义，界面不出现字母与框架名）：主责 / 执行 / 复核 / 依赖。 */
    function roleText(n) {
      var roles = (n.rasci || []).slice()
      var parts = []
      if (roles.indexOf('A') >= 0) parts.push(t('how.supervisor'))
      if (roles.indexOf('R') >= 0) parts.push(n.model ? modelShort(n.model) : (n.type === 'compute' ? t('how.engine') : t('how.execModel')))
      if (roles.indexOf('S') >= 0) parts.push(t('how.reviewed'))
      if (roles.indexOf('C') >= 0 && n.dependsOn && n.dependsOn.length) parts.push(t('x.depends', { list: n.dependsOn.join(t('x.listSep')) }))
      return parts.length ? parts.join(' · ') : '—'
    }

    /**
     * 部门归属行（组织模式=部门时才出现；标准模式下节点无 probe 字段 → 不渲染，界面与既有完全一致）。
     * 文案：部门名 · 授权档（观察/建议/执行/决策/否决）· 派遣序号。
     */
    function deptText(n, probeName) {
      if (!n || !n.probe) return null
      var name = (probeName && probeName[n.probe]) || n.probe
      var parts = [name]
      if (n.authority) parts.push(t('x.authority', { level: n.authorityLabel || n.authority }))
      if (n.priorityRank) parts.push(t('x.stepNo', { n: n.priorityRank }))
      return parts.join(' · ')
    }

    /** 治理裁决行（否决/待确认/放行）：只展示结论与首条依据，不出现原始数组或 JSON。 */
    function govText(n) {
      var g = n && n.governance
      if (!g || !g.label) return null
      return g.label + (g.detail ? '：' + g.detail : '')
    }

    /** 数值缩写（token 等）：1.2M / 12.3k / 900。 */
    function fmtNum(v) {
      var n = Number(v) || 0
      return n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(Math.round(n))
    }
    /** token 消耗文案（成本之外的第二口径；无用量返回 —）。参数名 tk 而非 t：不能遮蔽词典函数 t() */
    function tokText(tk) {
      var i = Number(tk && tk.input) || 0
      var o = Number(tk && tk.output) || 0
      if (i + o <= 0) return '—'
      return fmtNum(i + o) + ' tok'
    }
    function tokTitle(tk) {
      var i = Number(tk && tk.input) || 0
      var o = Number(tk && tk.output) || 0
      var c = Number(tk && tk.cached) || 0
      return t('x.inputOutput', { i: i, o: o }) + (c > 0 ? ' / ' + t('x.cached', { c: c }) : '')
    }

    /**
     * 长文本折叠：超过阈值时按 3 行截断显示，点击展开/收起（避免"文案过长展示不全"）。
     * 用 DOM class 切换（无需重渲染），title 提示可点击。
     */
    function longText(text) {
      var s = text == null ? '' : String(text)
      if (s.length <= 120) return s
      return jsx('span', {
        className: 'cx-clamp',
        title: t('hint.clickToggle'),
        onClick: function (e) { var el = e.currentTarget || e.target; if (el && el.classList) el.classList.toggle('cx-open') },
        children: s
      })
    }

    /**
     * 评分与置信度（0-1；评分缺失/不可折算时显示 —，"预估"值前缀 ≈ 以区分实测）。
     * 注意：服务端已把 7 维对象折算为标量，这里再做一层防御（对象/字符串/NaN）——
     * 旧 payload 或异常形态绝不能渲染出 "评分 NaN"。
     */
    function scoreText(n) {
      var scalar = function (v) {
        if (v == null) return null
        var raw = typeof v === 'object' ? (v.overall != null ? v.overall : v.score) : v
        var num = Number(raw)
        return Number.isFinite(num) ? num : null
      }
      var fmt = function (v, est) {
        var x = scalar(v)
        return x == null ? '—' : (est ? '≈' : '') + (Math.round(x * 100) / 100).toFixed(2)
      }
      return t('x.scoreConf', { score: fmt(n.score, n.scoreEstimated), conf: fmt(n.confidence, false) })
    }

    function tryParseJson(s) {
      if (typeof s !== 'string') return null
      var t = s.trim()
      if (t === '' || (t[0] !== '{' && t[0] !== '[')) return null
      try { return JSON.parse(t) } catch { return null }
    }
    /** 值摘要（数组给条数+样例，对象给前几个键，字符串截断）。 */
    function brief(v) {
      if (v == null) return '—'
      if (typeof v === 'string') return trim(v, 90)
      if (typeof v === 'number' || typeof v === 'boolean') return String(v)
      if (Array.isArray(v)) {
        if (v.length === 0) return t('x.empty')
        var head = typeof v[0] === 'object' && v[0] !== null ? '' : '：' + v.slice(0, 4).map(function (x) { return trim(String(x), 20) }).join(t('x.listSep'))
        return t('x.items', { n: v.length, head: head })
      }
      var ks = Object.keys(v)
      if (ks.length === 0) return t('x.empty')
      return ks.slice(0, 4).map(function (k) { return k + ' ' + brief(v[k]) }).join(' · ')
    }
    /**
     * 产出展示：JSON 结果转为**可读键值摘要**（不再直接抛 JSON 串）；
     * 纯文本结果按原文展示（长文交由 longText 折叠）。
     * @returns {{text?:string, pairs?:Array<{k:string,v:string}>}|null}
     */
    function resultView(n) {
      // 服务端已给可读摘要（由**完整** resultValue 生成）→ 直接渲染：
      // 前端解析 `n.result` 会在"长 JSON 已被截断（尾部 …）"时失败 → 回落原样输出 JSON 串（实机看板 JSON 泄漏）
      if (n.resultView && (n.resultView.pairs || n.resultView.text != null)) return n.resultView
      var raw = n.result
      if (!raw) return null
      var obj = tryParseJson(raw)
      if (obj == null) return { text: raw }
      if (Array.isArray(obj)) return { text: t('x.items', { n: obj.length, head: obj.length > 0 ? ' · ' + brief(obj[0]) : '' }) }
      var keys = Object.keys(obj).filter(function (k) { return k !== '_selfcheck' && k !== 'selfCheck' })
      if (keys.length === 0) return { text: '—' }
      return { pairs: keys.slice(0, 8).map(function (k) { return { k: k, v: brief(obj[k]) } }) }
    }

    /**
     * 子任务卡：背景 / 目标 / 执行 / 产出 / 评分 / 责任 —— 统一标签列，去口语化、去框架名。
     * 头部一行概览（点击折叠详情+子树），详情默认展开。
     */
    function nodeBlock(item, depth, ui, ctx) {
      var n = item.n
      var hasKids = item.kids.length > 0
      var open = ui.nodeOpen[n.id] !== false
      var rv = resultView(n)
      var body = [
        fieldOf(t('f.background'), longText(bgText(n, ctx)), 'dim'),
        fieldOf(t('f.goal'), longText(n.goal || '—')),
        fieldOf(t('f.execution'), longText(howText(n)))
      ]
      if (n.failureReason) body.push(fieldOf(t('f.failure'), longText(n.failureReason), 'err'))
      if (rv) {
        // 产出：JSON → 可读键值摘要（不抛 JSON 串）；纯文本 → 原文 + 长文折叠
        body.push(fieldOf(t('f.output'), rv.pairs
          ? jsx('div', { className: 'cx-pairs', children: rv.pairs.map(function (p) {
            return jsx('div', { key: p.k, className: 'cx-pair', children: [
              jsx('span', { className: 'cx-pairk', children: p.k }),
              jsx('span', { className: 'cx-pairv', children: longText(p.v) })
            ] })
          }) })
          : longText(rv.text)))
      }
      body.push(fieldOf(t('f.score'), scoreText(n), n.score == null && n.confidence == null ? 'dim' : ''))
      body.push(fieldOf(t('f.role'), roleText(n), 'dim'))
      body.push(fieldOf(t('f.priority'), priorityOf(n), 'dim'))
      var dept = deptText(n, ui && ui.probeName)
      if (dept) body.push(fieldOf(t('f.dept'), dept, 'dim'))
      var gov = govText(n)
      if (gov) body.push(fieldOf(t('f.governance'), gov, n.governance && n.governance.blocked ? 'err' : 'dim'))
      return jsx('div', { key: n.id, style: { marginLeft: depth > 0 ? '16px' : '0' }, children: [
        jsx('div', { className: 'cx-node', children: [
          jsx('div', {
            className: 'cx-nodeh',
            title: open ? t('btn.collapse') : t('btn.expand'),
            onClick: function () { ui.toggleNode(n.id) },
            children: [
              jsx('span', { className: 'cx-caret' + (open ? ' on' : ''), children: open ? '▾' : '▸' }),
              jsx('span', { className: 'cx-dot ' + statusCls(n.status) }),
              jsx('span', { className: 'cx-path', children: n.path }),
              jsx('span', { className: 'cx-sub', children: (n.type || '') + (n.taskType ? ' · ' + n.taskType : '') }),
              jsx('span', { className: 'cx-goal', children: n.goal || '' }),
              hasKids ? jsx('span', { className: 'cx-sub', children: t('x.subItems', { n: item.kids.length }) }) : null,
              n.model ? tag(modelShort(n.model), 'cx-running') : null,
              jsx('span', { className: 'cx-meta', children: fmtDur(n.time && n.time.durationMs) }),
              jsx('span', { className: 'cx-meta', title: tokTitle(n.tokens), children: fmtMoney(n.cost) + ' · ' + tokText(n.tokens) }),
              stag(n.status)
            ]
          }),
          open ? jsx('div', { className: 'cx-nodeb', children: body }) : null
        ] }),
        hasKids && open ? jsx('div', { children: item.kids.map(function (k) { return nodeBlock(k, depth + 1, ui, ctx) }) }) : null
      ] })
    }

    /**
     * 任务卡：头部为**两行**（标题行 + 指标行），收起态也有足够高度与信息量；
     * 展开后为「任务背景 + 完整子任务树」，并提供"删除任务"操作。
     */
    function taskCard(t, ui) {
      var open = !!ui.taskOpen[t.id]
      var nodes = Array.isArray(t.nodes) ? t.nodes : []
      var done = nodes.filter(function (n) { return n.status === 'complete' || n.status === 'accepted' }).length
      var byId = {}
      nodes.forEach(function (n) { byId[String(n.id)] = n })
      var ctx = { task: t, byId: byId }
      var bg = []
      if (t.domain) bg.push(T('x.domainLine', { domain: t.domain }) + (t.taskType ? ' / ' + t.taskType : ''))
      if (t.risk != null) bg.push(T('x.risk', { v: t.risk }))
      if (t.qualityRequirement != null) bg.push(T('x.quality', { v: t.qualityRequirement }))
      if (t.strategySource) bg.push(T('x.strategy', { v: t.strategySource }))
      if (t.inputSummary) bg.push(T('x.inputPrefix', { v: t.inputSummary }))
      var meta = [
        T('x.doneSlash', { done: done, total: nodes.length }),
        T('x.scoreConf', { score: t.score != null ? (t.scoreEstimated ? '≈' : '') + Number(t.score).toFixed(2) : '—', conf: t.confidence != null ? Number(t.confidence).toFixed(2) : '—' }),
        fmtMoney(t.cost) + ' · ' + tokText(t.tokens),
        fmtDur(t.time && t.time.durationMs),
        fmtTime(t.createdAt)
      ]
      return jsx('div', { key: t.id, className: 'cx-card', children: [
        jsx('div', { className: 'cx-cardh', onClick: function () { ui.toggleTask(t.id) }, title: t.goal, children: [
          jsx('div', { className: 'cx-cardrow', children: [
            jsx('span', { className: 'cx-caret' + (open ? ' on' : ''), children: open ? '▾' : '▸' }),
            jsx('span', { className: 'cx-dot ' + statusCls(t.status) }),
            jsx('span', { className: 'cx-goal', children: t.goal || t.id }),
            stag(t.status)
          ] }),
          jsx('div', { className: 'cx-cardmeta', children: meta.map(function (m, i) {
            return jsx('span', { key: i, children: m })
          }) })
        ] }),
        open ? jsx('div', { className: 'cx-cardb', children: [
          fieldOf(T('f.background'), longText(bg.length ? bg.join(' · ') : '—'), 'dim'),
          fieldOf(T('f.goal'), longText(t.goal || '—')),
          fieldOf(T('f.execution'), (t.models && t.models.length ? t.models.map(modelShort).join(' / ') + ' · ' : '') + T('x.nodeCount', { n: nodes.length })),
          fieldOf(T('f.output'), statusZh(t.status) + ' · ' + T('f.cost') + ' ' + fmtMoney(t.cost) + ' · token ' + tokText(t.tokens) + ' · ' + T('f.duration') + ' ' + fmtDur(t.time && t.time.durationMs)),
          fieldOf(T('f.score'), T('x.scoreConf', { score: t.score != null ? (t.scoreEstimated ? '≈' : '') + Number(t.score).toFixed(2) : '—', conf: t.confidence != null ? Number(t.confidence).toFixed(2) : '—' })),
          fieldOf(T('f.info'), T('x.created', { id: t.id, time: fmtTime(t.createdAt) }), 'dim'),
          // 组织模式（任务属性）：面板显示"这个任务走了哪套模式、谁定的"——控制台已无全局切换按钮
          fieldOf(T('f.mode'), (t.organizationMode === 'department' ? T('mode.dept') : T('mode.std'))
            + (t.organizationModeSource === 'model' ? ' · ' + T('mode.byModel') : t.organizationModeSource === 'auto' ? ' · ' + T('mode.byAuto') : t.organizationModeSource === 'human' ? ' · ' + T('mode.byHuman') : ''), 'dim'),
          t.organization ? fieldOf(T('f.dept'), t.organization.probeName || t.organization.probe || T('label.unassigned'), 'dim') : null,
          jsx('div', { key: 'ops', className: 'cx-f', children: [
            jsx('span', { className: 'cx-fk', children: T('f.action') }),
            jsx('span', { className: 'cx-fv', children: jsx('button', {
              className: 'cx-btn cx-danger',
              onClick: function (e) { e.stopPropagation(); ui.remove(t.id) },
              children: T('btn.deleteTask')
            }) })
          ] }),
          nodes.length ? jsx('div', { key: 'tree', style: { marginTop: '6px' }, children: buildTree(nodes).map(function (item) { return nodeBlock(item, 0, ui, ctx) }) }) : null
        ] }) : null
      ] })
    }

    /** 任务范围 chips（看板/甘特共用：默认聚焦最新任务，避免多任务混排难以阅读）。 */
    function taskChips(tasks, ui) {
      return jsx('div', { className: 'cx-chips', children: [
        jsx('span', { className: 'cx-chiplbl', children: t('sum.tasks') }),
        jsx('button', { className: 'cx-chip' + (ui.allScope ? ' on' : ''), onClick: function () { ui.setScope('') }, children: t('scope.all') })
      ].concat(tasks.map(function (t) {
        return jsx('button', {
          key: t.id,
          className: 'cx-chip' + (!ui.allScope && ui.scope === t.id ? ' on' : ''),
          title: t.goal,
          onClick: function () { ui.setScope(t.id) },
          children: t.goal || t.id
        })
      })) })
    }

    /** 看板卡：目标 + 执行 + 产出（可读摘要，非 JSON 串）+ 评分/置信度/优先级 + 成本·token。 */
    function kanbanCard(t, n, ui) {
      var rv = resultView(n)
      return jsx('div', {
        key: t.id + '/' + n.id,
        className: 'cx-kcard',
        style: { borderLeftColor: statusColor(n.status) },
        onClick: function () { ui.select(n.id) },
        title: n.goal,
        children: [
          jsx('div', { className: 'cx-growrow', children: [
            jsx('span', { className: 'cx-dot ' + statusCls(n.status) }),
            jsx('span', { className: 'cx-path', children: n.path }),
            jsx('span', { className: 'cx-sub', children: n.type || '' }),
            jsx('span', { className: 'cx-grow' }),
            jsx('span', { className: 'cx-meta', children: fmtDur(n.time && n.time.durationMs) })
          ] }),
          jsx('div', { className: 'cx-kline', children: n.goal || '—' }),
          jsx('div', { className: 'cx-kv', children: T('f.execution') + ' ' + howText(n) }),
          rv ? jsx('div', { className: 'cx-kv', children: T('f.output') + ' ' + (rv.pairs ? rv.pairs.map(function (p) { return p.k + ' ' + p.v }).join(' · ') : rv.text) }) : null,
          jsx('div', { className: 'cx-kv', children: scoreText(n) + ' · ' + T('f.priority') + ' ' + priorityOf(n) }),
          deptText(n, ui && ui.probeName) ? jsx('div', { className: 'cx-kv', children: T('f.dept') + ' ' + deptText(n, ui && ui.probeName) }) : null,
          govText(n) ? jsx('div', { className: 'cx-kv' + (n.governance && n.governance.blocked ? ' cx-err' : ''), children: T('f.governance') + ' ' + govText(n) }) : null,
          jsx('div', { className: 'cx-tags', children: [
            // 治理冻结态必须显式可见（部门模式专属状态；标准模式恒不出现 → 界面不变）
            n.status === 'blocked_by_veto' ? stag(n.status) : null,
            n.model ? tag(modelShort(n.model), 'cx-running') : null,
            jsx('span', { className: 'cx-sub', title: tokTitle(n.tokens), children: fmtMoney(n.cost) + ' · ' + tokText(n.tokens) })
          ] })
        ]
      })
    }

    /** 看板模式：按节点状态分列（列内 WSJF 降序 = 优先级从上到下）。
     *  scoped = 当前范围任务（列内容）；allTasks = 全量（范围 chips 必须用全量，否则选定后无法切回）。 */
    function kanbanMode(scoped, allTasks, ui) {
      var byCol = {}
      KANBAN.forEach(function (c) { byCol[c[0]] = [] })
      scoped.forEach(function (t) {
        (t.nodes || []).forEach(function (n) {
          var placed = false
          for (var i = 0; i < KANBAN.length; i++) if (KANBAN[i][1].indexOf(n.status) >= 0) { byCol[KANBAN[i][0]].push({ t: t, n: n }); placed = true; break }
          if (!placed) byCol.other.push({ t: t, n: n })
        })
      })
      return jsx('div', { children: [
        taskChips(allTasks, ui),
        jsx('div', { className: 'cx-cols', children: KANBAN.map(function (c) {
          var items = byCol[c[0]].slice().sort(function (a, b) { return ((b.n.wsjf && b.n.wsjf.wsjf) || 0) - ((a.n.wsjf && a.n.wsjf.wsjf) || 0) })
          return jsx('div', { key: c[0], className: 'cx-col', children: [
            jsx('div', { className: 'cx-colh', children: [
              jsx('span', { className: 'cx-dot ' + statusCls(c[1][0]) }),
              jsx('span', { children: t(c[2]) }),
              jsx('span', { className: 'cx-count', children: items.length })
            ] }),
            items.length === 0
              ? jsx('div', { className: 'cx-sub', style: { padding: '4px 2px' }, children: '—' })
              : items.map(function (it) { return kanbanCard(it.t, it.n, ui) })
          ] })
        }) })
      ] })
    }

    /**
     * 甘特单行：状态点 + 标签 + 时间条（无时长退化为点标记；完全无计时则不画条）。
     * 行的状态色始终可见（状态点 + 标签着色），避免"看不出状态颜色"。
     */
    function ganttRow(n, ui, pct, hasTime) {
      var tt = n.time || {}
      var s = tt.startedAt ? Date.parse(tt.startedAt) : (tt.point ? Date.parse(tt.point) : null)
      var f = tt.finishedAt ? Date.parse(tt.finishedAt) : null
      if (s != null && !Number.isFinite(s)) s = null
      if (f != null && !Number.isFinite(f)) f = null
      var col = statusColor(n.status)
      var bar = null
      if (hasTime && s != null && f != null) bar = jsx('span', { className: 'cx-gbar', style: { left: pct(s) + '%', width: Math.max(0.8, pct(f) - pct(s)) + '%', background: col } })
      else if (hasTime && s != null) bar = jsx('span', { className: 'cx-gpt', style: { left: pct(s) + '%', background: col } })
      var title = n.path + ' · ' + statusZh(n.status)
        + (tt.startedAt || tt.point || tt.finishedAt ? '\n' + fmtTime(tt.startedAt || tt.point) + ' → ' + fmtTime(tt.finishedAt) : '')
        + '\n' + t('f.duration') + ' ' + fmtDur(tt.durationMs) + ' · ' + t('f.cost') + ' ' + fmtMoney(n.cost) + ' · token ' + tokText(n.tokens)
        + (n.model ? '\n' + t('f.model') + ' ' + n.model : '')
      return jsx('div', { key: n.id, className: 'cx-growrow', style: { cursor: 'pointer' }, title: title, onClick: function () { ui.select(n.id) }, children: [
        jsx('span', { className: 'cx-dot ' + statusCls(n.status) }),
        jsx('span', { className: 'cx-glabel', title: n.goal, children: n.path + ' ' + trim(n.goal || '', 28) }),
        jsx('span', { className: 'cx-gtrack', children: bar }),
        jsx('span', { className: 'cx-gdur', children: fmtDur(tt.durationMs) })
      ] })
    }

    /** 甘特模式：按任务分组 + 时间轴刻度 + 状态图例（scoped=范围任务，allTasks=范围 chips 用全量）。 */
    function ganttMode(scoped, allTasks, ui) {
      var rows = []
      scoped.forEach(function (t) { (t.nodes || []).forEach(function (n) { rows.push({ t: t, n: n }) }) })
      var times = []
      rows.forEach(function (r) {
        var tt = r.n.time || {}
        if (tt.startedAt) times.push(Date.parse(tt.startedAt))
        if (tt.finishedAt) times.push(Date.parse(tt.finishedAt))
        if (!tt.startedAt && !tt.finishedAt && tt.point) times.push(Date.parse(tt.point))
      })
      times = times.filter(function (x) { return Number.isFinite(x) })
      var hasTime = times.length > 0
      var min = hasTime ? Math.min.apply(null, times) : Date.now()
      var max = hasTime ? Math.max.apply(null, times) : min + 1000
      if (max - min < 1000) max = min + 1000 // 单点/极短：给最小可视跨度，避免 0 宽条
      var span = max - min
      var pct = function (x) { return Math.max(0, Math.min(100, ((x - min) / span) * 100)) }
      var FRACS = [0, 0.25, 0.5, 0.75, 1]
      var groups = []
      var seen = {}
      rows.forEach(function (r) {
        if (!seen[r.t.id]) { seen[r.t.id] = { t: r.t, rows: [] }; groups.push(seen[r.t.id]) }
        seen[r.t.id].rows.push(r)
      })
      return jsx('div', { children: [
        taskChips(allTasks, ui),
        // 时间轴：**始终渲染**（此前无计时数据直接 return，导致状态图例与 chips 一并消失）
        hasTime ? jsx('div', { className: 'cx-gax', children: [
          jsx('span', { className: 'cx-glabel' }),
          jsx('div', { className: 'cx-gtrack', children: FRACS.map(function (fr, i) {
            var left = fr * 100
            return jsx('span', { key: i, children: [
              jsx('span', { className: 'cx-gtick', style: { left: left + '%' } }),
              i !== 1 && i !== 3 ? jsx('span', { className: 'cx-gtickl', style: { left: left + '%' }, children: fmtClock(min + span * fr) }) : null
            ] })
          }) }),
          jsx('span', { className: 'cx-gdur' })
        ] }) : jsx('div', { className: 'cx-sub', style: { margin: '2px 0 8px' }, children: t('empty.noTiming') }),
        // 每个任务一个卡片分组："全部"时以卡片区分任务；单任务聚焦时同构
        groups.map(function (g) {
          return jsx('div', { key: g.t.id, className: 'cx-gcard', children: [
            jsx('div', { className: 'cx-gcardh', children: [
              jsx('span', { className: 'cx-dot ' + statusCls(g.t.status) }),
              jsx('span', { className: 'cx-gcardgo', title: g.t.goal, children: g.t.goal || g.t.id }),
              jsx('span', { className: 'cx-meta', children: t('x.nodeCount', { n: g.rows.length }) }),
              jsx('span', { className: 'cx-meta', title: tokTitle(g.t.tokens), children: fmtMoney(g.t.cost) + ' · ' + tokText(g.t.tokens) }),
              stag(g.t.status)
            ] }),
            jsx('div', { className: 'cx-gcardb', children: g.rows.map(function (r) { return ganttRow(r.n, ui, pct, hasTime) }) })
          ] })
        }),
        // 状态色图例（始终展示）
        jsx('div', { className: 'cx-legend', children: [jsx('span', { className: 'cx-chiplbl', children: t('label.legend') })].concat(
          [['cx-pending', 'status.pending'], ['cx-running', 'status.running'], ['cx-review', 'status.review'], ['cx-complete', 'status.complete'], ['cx-failed', 'status.failed'], ['cx-other', 'status.other']].map(function (it) {
            return jsx('span', { key: it[0], className: 'cx-lgi', children: [jsx('span', { className: 'cx-dot ' + it[0] }), t(it[1])] })
          })
        ) })
      ] })
    }

    /**
     * 部门视图（组织模式=部门专属）：按**探针泳道**分组——一眼看出"哪个部门在做、积压多少、有没有被否决"。
     * 泳道顺序 = 派遣排序的部门聚合（下一步该谁做在前）；未归属节点单列（诚实呈现，不并进任何部门）。
     * 标准模式下本视图不出现（MODES 不含 dept）。
     */
    function deptMode(scoped, allTasks, ui) {
      var nameOf = function (id) { return id === '__none__' ? t('label.unassigned') : ((ui.probeName && ui.probeName[id]) || id) }
      // 只列**本任务级模式为部门的任务**（默认 standard 的会话里也可能有部门任务；标准任务在卡片/看板看即可）
      var deptTasks = scoped.filter(function (t) { return t.organizationMode === 'department' })
      if (deptTasks.length === 0) {
        return jsx('div', { children: [
          pendingStrip(ui),
          taskChips(allTasks, ui),
          jsx('div', { className: 'cx-empty', children: t('empty.noDept') })
        ] })
      }
      return jsx('div', { children: [
        pendingStrip(ui),
        taskChips(allTasks, ui),
        deptTasks.map(function (t) {
          var nodes = Array.isArray(t.nodes) ? t.nodes : []
          var lanes = []
          var byProbe = {}
          nodes.forEach(function (n) {
            var k = n.probe ? String(n.probe) : '__none__'
            if (!byProbe[k]) { byProbe[k] = { id: k, items: [] }; lanes.push(byProbe[k]) }
            byProbe[k].items.push(n)
          })
          var scoreOf = {}
          ;((t.dispatch && t.dispatch.ranking) || []).forEach(function (r) { scoreOf[String(r.probeId)] = Number(r.topScore) || 0 })
          lanes.sort(function (a, b) {
            if (a.id === '__none__') return 1
            if (b.id === '__none__') return -1
            return (scoreOf[b.id] || 0) - (scoreOf[a.id] || 0)
          })
          return jsx('div', { key: t.id, className: 'cx-gcard', children: [
            jsx('div', { className: 'cx-gcardh', children: [
              jsx('span', { className: 'cx-dot ' + statusCls(t.status) }),
              jsx('span', { className: 'cx-gcardgo', title: t.goal, children: t.goal || t.id }),
              jsx('span', { className: 'cx-meta', children: T('x.deptCount', { d: lanes.filter(function (l) { return l.id !== '__none__' }).length, n: nodes.length }) }),
              jsx('span', { className: 'cx-meta', title: tokTitle(t.tokens), children: fmtMoney(t.cost) + ' · ' + tokText(t.tokens) }),
              stag(t.status)
            ] }),
            jsx('div', { className: 'cx-cols', children: lanes.map(function (lane) {
              var blocked = lane.items.filter(function (n) { return n.status === 'blocked_by_veto' }).length
              var rank = lane.id === '__none__' ? null : (t.dispatch && t.dispatch.ranking || []).filter(function (r) { return String(r.probeId) === lane.id })[0]
              return jsx('div', { key: lane.id, className: 'cx-col', children: [
                jsx('div', { className: 'cx-colh', children: [
                  jsx('span', { className: 'cx-dot ' + statusCls(blocked > 0 ? 'blocked_by_veto' : (lane.items[0] && lane.items[0].status)) }),
                  jsx('span', { children: nameOf(lane.id) }),
                  jsx('span', { className: 'cx-count', children: lane.items.length }),
                  rank && rank.must > 0 ? jsx('span', { className: 'cx-sub', children: T('x.must', { n: rank.must }) }) : null,
                  blocked > 0 ? jsx('span', { className: 'cx-badge cx-failed', children: T('x.vetoed', { n: blocked }) }) : null
                ] }),
                lane.items.map(function (n) { return kanbanCard(t, n, ui) })
              ] })
            }) })
          ] })
        })
      ] })
    }

    /**
     * 待办与待批（组织模式=部门专属，服务端 `pending` 下发）：
     * - 待批关键操作（否决解除 / 决策档授权）**必须人工批准后才执行**（fail-closed）→ 直接给「批准」按钮；
     * - 其余为事件 × 订阅确定性派生的待办 → 「认领 / 完成」。
     * 标准模式 `pending` 恒 null → 本区不渲染（既有界面逐字不变）。文案全部中文业务措辞，无原始 JSON。
     */
    function pendingStrip(ui) {
      var p = ui && ui.pending
      if (!p) return null
      var approvals = p.approvals || []
      var todos = p.todos || []
      if (approvals.length === 0 && todos.length === 0) return null
      var line = function (v, approval) {
        return jsx('div', { key: v.id, className: 'cx-kv' + (approval ? ' cx-err' : ''), children: [
          jsx('span', { className: 'cx-meta', children: v.priority || '' }),
          jsx('span', { className: 'cx-grow', children: (v.probeName || v.probeId || t('label.unassigned')) + ' · ' + (v.actionLabel || v.action || '') + (v.nodeId ? ' · ' + v.nodeId : '') }),
          jsx('button', { className: 'cx-btn', onClick: function () { ui.orgAct(v.id, approval ? 'approve' : 'intent-ack') }, children: approval ? t('btn.approve') : t('btn.ack') }),
          approval ? null : jsx('button', { className: 'cx-btn', onClick: function () { ui.orgAct(v.id, 'intent-resolve') }, children: t('btn.done') })
        ] })
      }
      return jsx('div', { className: 'cx-pending', children: [
        jsx('div', { className: 'cx-meta', children: approvals.length > 0 ? t('x.pendingApprovals', { n: approvals.length }) : t('x.pendingTodos', { n: todos.length }) }),
        approvals.map(function (v) { return line(v, true) }),
        todos.map(function (v) { return line(v, false) })
      ] })
    }

    // ─────────────────────────────────────────────────────────────────────────────
    // 右侧 Session 悬停卡片（官方 sidebar.session.row.hover）：Cortex 子任务概要
    // 只读轻量：复用官方槽位与 hovercard 主题 token；卡片关闭即卸载，不留定时器。
    // ─────────────────────────────────────────────────────────────────────────────
    var HOVER_SUMMARY_LIMIT = 3
    var HOVER_CACHE_TTL_MS = 5000
    // key = baseUrl|sessionId → { data, at, promise }：同会话并发挂载共享一次请求，过期先显示再刷新。
    var subtaskSummaryCache = new Map()
    var HOVER_STATUS_ORDER = ['running', 'review', 'conflict', 'human_review', 'blocked_by_veto', 'failed', 'pending', 'planning', 'decomposed', 'complete', 'accepted', 'replaced', 'cancelled']

    /** 状态 → 悬停卡片圆点色调（语义文字同时存在，不单靠颜色）。 */
    function hoverTone(status) {
      var s = String(status == null ? '' : status)
      if (s === 'failed' || s === 'blocked_by_veto') return 'error'
      if (s === 'complete' || s === 'accepted' || s === 'succeeded') return 'done'
      if (s === 'running' || s === 'review') return 'running'
      if (s === 'pending' || s === 'planning' || s === 'decomposed' || s === 'conflict' || s === 'human_review') return 'waiting'
      return 'idle'
    }
    function hoverRank(status) {
      var i = HOVER_STATUS_ORDER.indexOf(String(status == null ? '' : status))
      return i < 0 ? HOVER_STATUS_ORDER.length : i
    }
    /** 多任务时优先展示进行中/待复核任务，其次含子任务的最新任务，最后最新任务。 */
    function pickHoverTask(tasks) {
      var list = Array.isArray(tasks) ? tasks : []
      for (var i = 0; i < list.length; i++) {
        if (list[i] && (list[i].status === 'running' || list[i].status === 'review')) return list[i]
      }
      for (var j = 0; j < list.length; j++) {
        if (list[j] && Array.isArray(list[j].nodes) && list[j].nodes.length > 0) return list[j]
      }
      return list[0] || null
    }
    /**
     * 读取子任务概要（轻量 view=summary 接口）。
     * 分支：新鲜缓存直接复用；进行中的请求去重；失败保留旧缓存且不抛出未处理拒绝，由组件静默隐藏。
     */
    function loadSubtaskSummary(baseUrl, sessionId) {
      var key = String(baseUrl || '') + '|' + String(sessionId || '')
      var now = Date.now()
      var hit = subtaskSummaryCache.get(key)
      if (hit && hit.data && now - hit.at < HOVER_CACHE_TTL_MS) return Promise.resolve(hit.data)
      if (hit && hit.promise) return hit.promise
      var url = String(baseUrl || '') + '/api/tasks?session=' + encodeURIComponent(String(sessionId)) + '&view=summary&limit=' + HOVER_SUMMARY_LIMIT
      var promise = fetch(url)
        .then(function (r) {
          if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status))
          return r.json()
        })
        .then(function (d) {
          if (!d || d.ok === false || !Array.isArray(d.tasks)) throw new Error((d && d.error) || 'invalid summary payload')
          var entry = subtaskSummaryCache.get(key) || {}
          entry.data = d
          entry.at = Date.now()
          entry.promise = null
          subtaskSummaryCache.set(key, entry)
          return d
        })
        .catch(function (err) {
          var entry = subtaskSummaryCache.get(key)
          if (entry) { entry.promise = null; subtaskSummaryCache.set(key, entry) }
          throw err
        })
      var entry = hit || {}
      entry.promise = promise
      subtaskSummaryCache.set(key, entry)
      return promise
    }
    /** 官方 sidebar.session.row.hover 槽组件：悬停卡片内的 Cortex 子任务概要。 */
    function SessionSubtaskHover(props) {
      var sessionId = props && props.sessionId
      var baseUrl = (props && props.baseUrl) || cortexUiOrigin()
      var currentKey = sessionId ? String(baseUrl) + '|' + String(sessionId) : ''
      var snapS = useState({ key: '', data: null })
      var snap = snapS[0]
      var setSnap = snapS[1]
      var seq = useRef(0)
      var data = snap.key === currentKey ? snap.data : null
      useEffect(function () { ensureHoverCss() }, [])
      useEffect(function () {
        if (!sessionId) return
        var key = String(baseUrl) + '|' + String(sessionId)
        var my = ++seq.current
        var cached = subtaskSummaryCache.get(key)
        // 分支：有旧缓存先展示（避免卡片高度抖动），再按 TTL 决定是否刷新；无缓存时保持空直到首包到达。
        if (cached && cached.data) setSnap({ key: key, data: cached.data })
        loadSubtaskSummary(baseUrl, sessionId).then(function (d) {
          if (my !== seq.current) return // 卡片已关闭/切换会话：丢弃迟到响应
          setSnap({ key: key, data: d })
        }, function () {
          // 请求失败保留旧缓存；无缓存则不渲染（不挤占官方卡片）
        })
        return function () { seq.current += 1 }
      }, [sessionId, baseUrl])
      if (!data || !Array.isArray(data.tasks) || data.tasks.length === 0) return null
      var task = pickHoverTask(data.tasks)
      if (!task) return null
      var nodes = Array.isArray(task.nodes) ? task.nodes.slice() : []
      nodes.sort(function (a, b) {
        var d = hoverRank(a && a.status) - hoverRank(b && b.status)
        if (d !== 0) return d
        return String((a && (a.path || a.id)) || '').localeCompare(String((b && (b.path || b.id)) || ''))
      })
      var total = nodes.length
      var done = nodes.filter(function (n) { return n && (n.status === 'complete' || n.status === 'accepted') }).length
      var shown = nodes.slice(0, HOVER_SUMMARY_LIMIT)
      var omitted = total - shown.length
      var progressText = total > 0 ? t('hover.progress', { done: done, total: total }) : statusZh(task.status)
      return jsx('div', { className: 'cxh', role: 'group', 'aria-label': t('hover.aria'), children: [
        jsx('div', { className: 'cxh-head', children: [
          jsx('span', { className: 'cxh-label', children: t('hover.title') }),
          jsx('span', { className: 'cxh-progress', children: progressText })
        ] }),
        task.goal ? jsx('div', { className: 'cxh-task', title: task.goal, children: task.goal }) : null,
        total > 0 ? jsx('div', {
          className: 'cxh-bar', role: 'progressbar', 'aria-label': progressText,
          'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': done,
          children: jsx('span', { style: { width: Math.round((done / total) * 100) + '%' } })
        }) : null,
        total > 0 ? jsx('ul', { className: 'cxh-list', children: shown.map(function (n) {
          var id = String(n && (n.id || n.path) || '')
          var goal = (n && n.goal) || (n && n.path) || id
          var meta = [(n && (n.path || n.id)) || '', statusZh(n && n.status)].filter(Boolean).join(' · ')
          return jsx('li', { key: id, className: 'cxh-row', children: [
            jsx('span', { className: 'cxh-dot', 'data-tone': hoverTone(n && n.status), 'aria-hidden': 'true' }),
            jsx('span', { className: 'cxh-body', children: [
              jsx('span', { className: 'cxh-goal', title: goal, children: goal }),
              jsx('span', { className: 'cxh-meta', children: meta })
            ] })
          ] })
        }) }) : null,
        omitted > 0 ? jsx('div', { className: 'cxh-more', children: t('hover.more', { n: omitted }) }) : null
      ] })
    }

    /**
     * 官方会话面板（右侧「会话面板」）的 Cortex 子任务分区。
     * 使用官方 data-session-panel-row 标记复用面板行外观；组件仅在面板展示时挂载，
     * 10s 轮询刷新任务进度，卸载即清理（无后台定时器）。无任务/失败时返回 null，官方隐藏该分区。
     */
    function SessionPanelSubtasks(props) {
      var sessionId = props && props.sessionId
      var baseUrl = (props && props.baseUrl) || cortexUiOrigin()
      var currentKey = sessionId ? String(baseUrl) + '|' + String(sessionId) : ''
      var snapS = useState({ key: '', data: null })
      var snap = snapS[0]
      var setSnap = snapS[1]
      // 子任务区域内部展开/收起（与官方分区标题的折叠相互独立，互不覆盖）
      var openS = useState(true)
      var expanded = openS[0]
      var setExpanded = openS[1]
      var seq = useRef(0)
      var data = snap.key === currentKey ? snap.data : null
      useEffect(function () { ensurePanelCss() }, [])
      useEffect(function () {
        if (!sessionId) return
        var key = String(baseUrl) + '|' + String(sessionId)
        var my = ++seq.current
        var cached = subtaskSummaryCache.get(key)
        if (cached && cached.data) setSnap({ key: key, data: cached.data })
        function refresh() {
          loadSubtaskSummary(baseUrl, sessionId).then(function (d) {
            if (my !== seq.current) return
            setSnap({ key: key, data: d })
          }, function () {
            // 失败保留旧缓存；无缓存保持空（官方面板隐藏该分区）
          })
        }
        refresh()
        var timer = setInterval(refresh, 10000)
        return function () { seq.current += 1; clearInterval(timer) }
      }, [sessionId, baseUrl])
      if (!data || !Array.isArray(data.tasks) || data.tasks.length === 0) return null
      var task = pickHoverTask(data.tasks)
      if (!task) return null
      var nodes = Array.isArray(task.nodes) ? task.nodes.slice() : []
      nodes.sort(function (a, b) {
        var d = hoverRank(a && a.status) - hoverRank(b && b.status)
        if (d !== 0) return d
        return String((a && (a.path || a.id)) || '').localeCompare(String((b && (b.path || b.id)) || ''))
      })
      var total = nodes.length
      var done = nodes.filter(function (n) { return n && (n.status === 'complete' || n.status === 'accepted') }).length
      var progressText = total > 0 ? t('hover.progress', { done: done, total: total }) : statusZh(task.status)
      return jsx('div', { className: 'cxp', role: 'group', 'aria-label': t('hover.aria'), children: [
        jsx('div', { className: 'cxp-head', children: [
          jsx('span', { className: 'cxp-goal', title: task.goal || task.id || '', children: task.goal || task.id || '' }),
          jsx('span', { className: 'cxp-progress', children: progressText }),
          // 分支：仅在有子任务时提供区域收起/展开；收起隐藏列表，任务目标与进度保持可见。
          total > 0 ? jsx('button', {
            type: 'button', className: 'cxp-toggle', 'aria-expanded': expanded,
            'aria-label': expanded ? t('btn.collapse') : t('btn.expand'),
            title: expanded ? t('btn.collapse') : t('btn.expand'),
            onClick: function () { setExpanded(!expanded) },
            // 纯图标按钮（可见区域不显示文字）；chevron 展开时旋转 90° 向下。
            children: jsx('svg', {
              width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
              stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round',
              'aria-hidden': 'true', style: { transform: expanded ? 'rotate(90deg)' : 'none' },
              children: jsx('path', { d: 'M6 3.5L10.5 8 6 12.5' })
            })
          }) : null
        ] }),
        total > 0 ? jsx('div', {
          className: 'cxp-bar', role: 'progressbar', 'aria-label': progressText,
          'aria-valuemin': 0, 'aria-valuemax': total, 'aria-valuenow': done,
          children: jsx('span', { style: { width: Math.round((done / total) * 100) + '%' } })
        }) : null,
        total > 0 && expanded ? jsx('div', { className: 'cxp-list', role: 'list', tabIndex: 0, 'aria-label': t('hover.title'), children: nodes.map(function (n) {
          var id = String(n && (n.id || n.path) || '')
          var goal = (n && n.goal) || (n && n.path) || id
          return jsx('div', {
            key: id, className: 'cxp-row', role: 'listitem', 'data-session-panel-row': '',
            children: [
              jsx('span', { 'data-row-part': 'body', children: [
                jsx('span', { 'data-row-part': 'icon', 'aria-hidden': 'true', children: jsx('span', { className: 'cxp-dot', 'data-tone': hoverTone(n && n.status) }) }),
                jsx('span', { 'data-row-part': 'lines', children: [
                  jsx('span', { 'data-row-part': 'content', title: goal, children: goal }),
                  jsx('span', { 'data-row-part': 'detail', children: (n && (n.path || n.id)) || '' })
                ] })
              ] }),
              jsx('span', { 'data-row-part': 'trailing', className: 'cxp-status', children: statusZh(n && n.status) })
            ]
          })
        }) }) : null
      ] })
    }

    /** 会话「任务」面板主体（卡片/看板/甘特 + 部门模式追加"部门"视图；节点详情抽屉）。 */
    function TasksView(props) {
      var sessionId = props.sessionId
      var baseUrl = props.baseUrl || cortexUiOrigin()
      var modeS = useState('cards'); var mode = modeS[0]; var setMode = modeS[1]
      var dataS = useState(null); var data = dataS[0]; var setData = dataS[1]
      var errS = useState(null); var err = errS[0]; var setErr = errS[1]
      var loadS = useState(true); var loading = loadS[0]; var setLoading = loadS[1]
      var filterS = useState(null); var filter = filterS[0]; var setFilter = filterS[1]
      var scopeS = useState('__latest__'); var scope = scopeS[0]; var setScope = scopeS[1]
      var taskOpenS = useState({}); var taskOpen = taskOpenS[0]; var setTaskOpen = taskOpenS[1]
      var nodeOpenS = useState({}); var nodeOpen = nodeOpenS[0]; var setNodeOpen = nodeOpenS[1]
      var selS = useState(null); var selId = selS[0]; var setSelId = selS[1]
      var loadSeq = useRef(0) // 请求序号：会话切换/轮询重叠时只接受最新一次响应

      // 样式只注入一次（组件挂载时；卸载不需移除——页面生命周期内复用）
      useEffect(function () { ensureTaskCss() }, [])

      var load = useCallback(function () {
        var q = '/api/tasks?limit=50'
        if (sessionId) q += '&session=' + encodeURIComponent(String(sessionId))
        var mySeq = ++loadSeq.current
        fetch(baseUrl + q)
          .then(function (r) { return r.json() })
          .then(function (d) {
            if (mySeq !== loadSeq.current) return // 旧会话/旧轮询晚到：丢弃，不覆盖当前会话数据
            if (!d || d.ok === false) throw new Error((d && d.error) || 'HTTP error')
            setData(d); setErr(null); setLoading(false)
          })
          .catch(function (e) { if (mySeq !== loadSeq.current) return; setErr(e && e.message ? e.message : String(e)); setLoading(false) })
      }, [sessionId, baseUrl])

      useEffect(function () {
        load()
        var timer = setInterval(load, 10000) // 仅本 tab 激活时运行（组件卸载即清理）
        return function () { clearInterval(timer); loadSeq.current += 1 }
      }, [load])

      var FILTERS = [[null, 'filter.all'], ['running', 'status.running'], ['review', 'status.review'], ['succeeded', 'status.succeeded'], ['failed', 'status.failed']]
      // 组织模式=部门：在卡片/看板/甘特之外追加「部门」视图（按探针泳道）；标准模式下视图集与既有逐字一致
      var MODES = [['cards', 'view.cards'], ['kanban', 'view.kanban'], ['gantt', 'view.gantt']]
      var orgMode = (data && data.mode) || 'standard'
      if (orgMode === 'department') MODES = MODES.concat([['dept', 'view.dept']])
      // 探针 id → 名称（面板显示"部门名"而非 id；服务端一次下发，前端不再解析）
      var probeName = {}
      ;((data && data.probes) || []).forEach(function (p) { probeName[p.id] = p.name })
      // 模式被外部切回标准（或数据未含部门视图）→ 本次渲染按卡片视图（不改 state，避免渲染期 setState）
      var effMode = (mode === 'dept' && orgMode !== 'department') ? 'cards' : mode

      var tasks = (data && data.tasks) || []
      // 看板/甘特默认聚焦最新任务（多任务混排会淹没细节）；'__latest__' 为"未手动选择"哨兵。
      // 选中的任务已不在列表（会话切换/任务被清理）→ 回退最新，避免空白列/空行。
      var latest = tasks.length > 0 ? tasks[0].id : ''
      var picked = scope === '__latest__' ? latest : scope
      var scoped = picked === '' ? tasks : tasks.filter(function (t) { return t.id === picked })
      if (picked !== '' && scoped.length === 0) { picked = latest; scoped = tasks.filter(function (t) { return t.id === latest }) }
      var allScope = picked === ''
      var target = allScope ? tasks : scoped
      var filtered = filter ? target.filter(function (t) { return t.status === filter }) : target
      // 卡片模式展示**全部任务**（范围仅用于看板/甘特聚焦）——此前沿用范围导致只显示一个任务
      var cardTasks = filter ? tasks.filter(function (t) { return t.status === filter }) : tasks

      var ui = {
        taskOpen: taskOpen, nodeOpen: nodeOpen, selId: selId, scope: picked, allScope: allScope,
        probeName: probeName,
        // 部门模式：服务端下发的待办/待批（标准模式恒 null）
        pending: (data && data.pending) || null,
        toggleTask: function (id) { var n = Object.assign({}, taskOpen); n[id] = !n[id]; setTaskOpen(n) },
        toggleNode: function (id) { var n = Object.assign({}, nodeOpen); n[id] = nodeOpen[id] === false; setNodeOpen(n) },
        select: function (id) { setSelId(selId === id ? null : id) },
        setScope: function (id) { setScope(id) },
        // 历史任务删除：确认后 DELETE /api/tasks/<id>（回环同源，服务端放行写操作）
        remove: function (id) {
          if (typeof window !== 'undefined' && window.confirm && !window.confirm(t('confirm.delete', { id: id }))) return
          fetch(baseUrl + '/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' })
            .then(function (r) { return r.json() })
            .then(function (d) { if (!d || d.ok === false) throw new Error((d && d.error) || 'HTTP error'); setSelId(null); setErr(null); load() })
            .catch(function (e) { setErr(t('err.delete') + (e && e.message ? e.message : String(e))) })
        },
        // 待办/待批操作（部门模式）：同一入口 POST /api/organization——approve 批准并**真正执行**挂起的关键操作，
        // intent-ack/intent-resolve 认领或完成待办。失败明确报错（绝不静默当作成功），成功后重拉负载。
        orgAct: function (id, op) {
          fetch(baseUrl + '/api/organization', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: op, id: id, by: 'session-panel' })
          })
            .then(function (r) { return r.json() })
            .then(function (d) { if (!d || d.ok === false) throw new Error((d && d.error) || 'HTTP error'); setErr(null); load() })
            .catch(function (e) { setErr((op === 'approve' ? t('err.approve') : t('err.action')) + (e && e.message ? e.message : String(e))) })
        }
      }

      var selNode = null
      var selCtx = null
      if (selId) {
        for (var ti = 0; ti < tasks.length && !selNode; ti++) {
          var tk = tasks[ti]
          var ns = tk.nodes || []
          for (var nj = 0; nj < ns.length; nj++) {
            if (ns[nj].id !== selId) continue
            selNode = ns[nj]
            var byId = {}
            ns.forEach(function (x) { byId[String(x.id)] = x })
            selCtx = { task: tk, byId: byId, probeName: probeName }
            break
          }
        }
      }

      var body
      if (loading) {
        body = jsx('div', { className: 'cx-empty', children: t('empty.loading') })
      } else if (err) {
        body = jsx('div', { className: 'cx-empty', children: [
          jsx('div', { className: 'cx-err', children: t('err.load') + err }),
          jsx('div', { style: { marginTop: 8 }, children: jsx('a', { href: baseUrl, target: '_blank', style: { color: 'var(--dsw-alias-state-business-primary)' }, children: t('settings.open') }) })
        ] })
      } else if (!data || tasks.length === 0) {
        body = jsx('div', { className: 'cx-empty', children: t('empty.noTasks') })
      } else if (effMode === 'kanban') {
        body = kanbanMode(filtered, tasks, ui)
      } else if (effMode === 'gantt') {
        body = ganttMode(filtered, tasks, ui)
      } else if (effMode === 'dept') {
        body = deptMode(filtered, tasks, ui)
      } else {
        body = jsx('div', { children: [
          summaryStrip(data.summary),
          cardTasks.length
            ? jsx('div', { children: cardTasks.map(function (t) { return taskCard(t, ui) }) })
            : jsx('div', { className: 'cx-empty', children: t('empty.noFiltered') })
        ] })
      }

      return jsx('div', { className: 'cx', children: [
        // 工具栏：标题 + 状态筛选 + 视图切换 + 刷新
        jsx('div', { className: 'cx-bar', children: [
          jsx('span', { className: 'cx-title', children: t('tasks.title') }),
          jsx('span', { className: 'cx-grow' }),
          jsx('span', { className: 'cx-seg', children: FILTERS.map(function (f) {
            return jsx('button', { key: String(f[0]), className: filter === f[0] ? 'on' : '', onClick: function () { setFilter(f[0]) }, children: t(f[1]) })
          }) }),
          jsx('span', { className: 'cx-seg', children: MODES.map(function (m) {
            return jsx('button', { key: m[0], className: effMode === m[0] ? 'on' : '', onClick: function () { setMode(m[0]) }, children: t(m[1]) })
          }) }),
          jsx('button', { className: 'cx-btn', onClick: load, children: t('btn.refresh') })
        ] }),
        body,
        selNode ? nodeDetail(selNode, function () { setSelId(null) }, selCtx) : null
      ] })
    }

    /** 客户端插件主体：注册侧边栏 foot 动作 + 设置弹窗 section 页 + 会话「任务」tab。 */
    function apply(ctx) {
      // 记录 ClientContext 供 t() 延迟绑定 locale（必须在任何槽渲染前设置）
      localeCtx = ctx
      translate = null
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'cortex-watchdog',
        order: 99 // 与其它 foot 动作并列（list 槽），序号仅作并列顺序
      }, WatchdogAction))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'cortex',
        order: 80, // nav 位置：general/models/plugins/agent-presets 之后追加
        locale: 'cortex',
        label: () => t('settings.title')
      }, CortexSection))
      // 会话「任务」tab（conversation.view 槽）：order 20 置于「轨迹」(10) 右侧；label 走 i18n。
      // 词典由 L10N 单一来源生成（zh 为基准、en 为第二语言）——避免"注册的键"与"面板用到的键"两处漂移：
      // 面板里任何 t('x') 只要在 L10N 里，这里必然注册（此前只注册了 tasks.title，其余文案是写死中文）。
      ctx.effect(() => ctx.locale.register('cortex', {
        zh: Object.keys(L10N).reduce(function (acc, k) { acc[k] = L10N[k].zh; return acc }, {}),
        en: Object.keys(L10N).reduce(function (acc, k) { acc[k] = L10N[k].en; return acc }, {})
      }), 'cortex: task panel dictionaries')
      ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view',
        id: 'cortex-tasks',
        order: 20,
        locale: 'cortex',
        label: () => t('tasks.title'),
        inject: (sessionId) => ({
          sessionId,
          baseUrl: cortexUiOrigin()
        })
      }, TasksView))
      // 官方 Session 行悬停卡片（右侧）的 Cortex 子任务概要：复用官方槽位/卡片生命周期，
      // 不新增浮层；无任务时组件返回 null，官方卡片其余内容不受影响。
      ctx.slots.inject('sidebar.session.row.hover', () => ctx.slots.register({
        name: 'sidebar.session.row.hover',
        id: 'cortex-subtasks',
        order: 30, // 官方 schedule.tasks(10)、forge(20) 之后
        locale: 'cortex',
        inject: () => ({ baseUrl: cortexUiOrigin() })
      }, SessionSubtaskHover))
      // 官方会话面板（右侧「会话面板」）子任务分区：复用 conversation.session.panel.section，
      // 由官方负责分区展开/收起、拖拽排序、停靠/浮层与主题；无任务时组件返回 null 自动隐藏分区。
      ctx.slots.inject('conversation.session.panel.section', () => ctx.slots.register({
        name: 'conversation.session.panel.section',
        id: 'cortex-subtasks-panel',
        order: 150, // 环境(0) / 变更请求(100) 之后，子智能体(200) 之前
        label: () => t('hover.title'),
        locale: 'cortex',
        inject: (sessionId) => ({ sessionId, baseUrl: cortexUiOrigin() })
      }, SessionPanelSubtasks))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
