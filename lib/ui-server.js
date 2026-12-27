/**
 * Cortex Web 控制台：零依赖本地 HTTP 面板（默认 127.0.0.1:8788）。
 * 提供：
 *   GET /                  —— 单页控制台（Task Trace / Cost Dashboard / Model Dashboard）
 *   GET /api/overview      —— 全局 KPI + 任务列表
 *   GET /api/task/<id>     —— 任务树 + 执行轨迹 + 验收决策
 *   GET /api/models        —— 模型注册表（能力/价格/延迟/质量画像）
 *   GET /api/policies      —— 策略库
 *   GET /watchdog          —— 看门狗管理页 + /api/watchdog/*（规则/运行/目标/工作区间，POST action 白名单）
 * 设计：仅绑定回环地址，读引擎内部 JSONL 存储，无写接口（安全；POST 走 action 白名单与 CSRF 守卫）。
 * @module dsh-cortex/ui-server
 */

import http from 'node:http'
import { createRateService, rateFetcherFor } from './rate.js'
import { newId } from './engine/store.js'
import { driftOf } from './engine/router.js'
import { deriveNextFireAt } from './watchdog.js' // 看门狗下次触发派生
// DSH 0.2.2-rc.5 适配：Session.header/标题投影、workspaceRegistry.resolveByPath(Promise)、Session.events 移除
import { sessionHeaderOf, sessionTitleOf, workspaceByPath, workspaceDirectoryOf } from './engine/dsh-compat.js'
import { CORTEX_VERSION } from './service.js'
import { LocalePreference, normalizeLang } from './locale.js' // 界面语言桥（跟随 DSH 通用设置语言）
import { nodeView, taskTiming, displayTaskStatus, inputSummary, subtaskSummaryOf } from './engine/task-view.js' // 任务界面派生（责任/优先级/计时/背景/悬停概要）
import { priorityOrderOf, probeRankingOf } from './engine/governance.js' // 部门模式派遣排序/跨部门聚合（与引擎同一纯函数口径）

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  // 分支解决：SSE 等已写响应头的连接再次 sendJson（如异常兜底重写 500）时，二次 writeHead
  // 会抛 ERR_HTTP_HEADERS_SENT 使进程崩溃；此时响应已不可回写，直接销毁连接收尾。
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  })
  res.end(body)
}

/** API 路由的 Promise reject 摘要：未找到 → 404，其余校验/输入错误 → 400；不把 rejection 丢给进程。 */
function sendRouteError(res, error) {
  const message = error instanceof Error ? error.message : String(error)
  return sendJson(res, /not found|不存在/i.test(message) ? 404 : 400, { ok: false, error: message })
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** 读 JSON 请求体（限 1MB，POST 模型启停用）。 */
function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    let data = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > maxBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      data += chunk
    })
    req.on('end', () => {
      if (!data.trim()) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch (error) {
        reject(new Error(`JSON 请求体非法: ${error.message}`))
      }
    })
    req.on('error', reject)
  })
}

/**
 * 共享基础样式（参数提取）：控制台主页面与看门狗页面共用的 CSS 变量/通用类。
 * 主题切换（html[data-theme]）只覆盖变量，其余样式两页零改动。
 */
export const BASE_CSS = `
:root{--bg:#0f1115;--panel:#181c23;--line:#2a303c;--text:#dbe2ee;--dim:#8a94a6;--accent:#4da3ff;--ok:#3fbf7f;--bad:#e05c5c;--warn:#e0a03c}
/* 亮色主题（右上角昼夜切换）：只覆盖同一组 CSS 变量，其余样式零改动 */
html[data-theme="light"]{--bg:#f2f5fa;--panel:#ffffff;--line:#d9e0ea;--text:#1b2431;--dim:#5b6474;--accent:#1f6feb;--ok:#1a7f37;--bad:#cf222e;--warn:#9a6700}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 -apple-system,"Segoe UI",system-ui,sans-serif}
header{padding:12px 20px;border-bottom:1px solid var(--line);display:flex;align-items:center;gap:12px}
header h1{font-size:16px;margin:0}header .kpi{color:var(--dim);font-size:12px}header .spacer{flex:1}
main{max-width:1100px;margin:0 auto;padding:20px}h2{font-size:14px;color:var(--accent);margin:22px 0 10px}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin-bottom:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;transition:border-color .15s}
.card:hover{border-color:var(--accent)}
/* ── 拟态（neumorphism）视觉：同色系「左上高光 + 右下投影」＝柔和凸起，画布区用内凹阴影＝嵌入面板。
      亮/暗主题各给一组阴影色（只覆盖变量），组件规则零分支，主题切换不受影响。 ── */
:root{--nm-hi:rgba(255,255,255,.055);--nm-lo:rgba(0,0,0,.55);--nm-sunk:#0c0f14}
html[data-theme="light"]{--nm-hi:rgba(255,255,255,.9);--nm-lo:rgba(163,177,198,.55);--nm-sunk:#e9eef5}
.card,.panel{box-shadow:6px 6px 14px var(--nm-lo),-4px -4px 12px var(--nm-hi);border-color:transparent}
.card:hover{box-shadow:6px 6px 16px var(--nm-lo),-4px -4px 12px var(--nm-hi),inset 0 0 0 1px var(--accent);border-color:transparent}
.chart-box{border-radius:12px;padding:12px 14px 6px;background:var(--nm-sunk);box-shadow:inset 5px 5px 12px var(--nm-lo),inset -5px -5px 12px var(--nm-hi)}
.chart-views .cv{border:0;border-radius:9px;box-shadow:3px 3px 8px var(--nm-lo),-3px -3px 8px var(--nm-hi)}
.chart-views .cv.active{box-shadow:inset 3px 3px 7px var(--nm-lo),inset -3px -3px 7px var(--nm-hi),0 0 0 1px var(--accent)}
.chart-tip{box-shadow:6px 6px 18px var(--nm-lo),-3px -3px 10px var(--nm-hi)}
.gl{stroke:var(--line);stroke-width:1;opacity:.45}
.spark-box{margin-top:6px;height:28px;border-radius:6px;background:var(--nm-sunk);box-shadow:inset 2px 2px 5px var(--nm-lo),inset -2px -2px 5px var(--nm-hi);padding:2px 4px}
.spark-box svg{width:100%;height:24px;display:block;opacity:.9}
.card .v{font-size:20px;font-weight:600}.card .k{font-size:12px;color:var(--dim)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 10px;border-bottom:1px solid var(--line);font-size:13px}
th{color:var(--dim);font-weight:500}tbody tr:hover{background:rgba(77,163,255,0.06)}
.ok{color:var(--ok)}.bad{color:var(--bad)}.warn{color:var(--warn)}
a{color:var(--accent);text-decoration:none}
button{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 12px;cursor:pointer;transition:border-color .15s,color .15s}
button:hover{border-color:var(--accent);color:var(--accent)}
pre{white-space:pre-wrap;word-break:break-all;font-size:12px}
.mono{font-family:ui-monospace,Consolas,monospace}
input,select{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:13px}
input:focus,select:focus{outline:none;border-color:var(--accent)}
.tag{display:inline-block;padding:1px 8px;border-radius:9px;font-size:11px;border:1px solid var(--line);color:var(--dim);margin-left:6px}
.tag.s{color:var(--text);border-color:var(--accent)}
.tag.ok{color:var(--ok);border-color:var(--ok)}
.tag.bad{color:var(--bad);border-color:var(--bad)}
.tag.warn{color:var(--warn);border-color:var(--warn)}
`
/** 内嵌单页（无外部依赖，自包含）。导出供测试校验脚本语法（防模板串转义回归）。 */
/**
 * 控制台首页。
 * @param {object} [options] { lang } —— DSH 通用设置里的语言（'zh'|'en'|null=未设置）。
 *   有值：写在 <html data-cortex-lang> 上并作为文档 lang（浏览器翻译/断词按真实语言处理），
 *   客户端启动优先采用它（localStorage 退为回退），实现"控制台跟随通用设置语言"。
 */
export function renderPage(options = {}) {
  const lang = options.lang === 'zh' || options.lang === 'en' ? options.lang : null
  const htmlLang = lang === 'en' ? 'en' : 'zh-CN'
  const langAttr = lang ? ` data-cortex-lang="${lang}"` : ''
  return `<!doctype html>
<html lang="${htmlLang}"${langAttr}><head><meta charset="utf-8"><title>Cortex 控制台</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${BASE_CSS}
/* TAB 组：标签条 + 同组面板切换（js 端按 data-group 归属，两组互不影响） */
.tabbar{display:flex;gap:6px;margin:20px 0 10px;border-bottom:1px solid var(--line)}
.tab{background:transparent;border:1px solid transparent;border-bottom:none;border-radius:8px 8px 0 0;padding:7px 16px;color:var(--dim)}
.tab:hover{color:var(--text)}
.tab.active{background:var(--panel);border-color:var(--line);color:var(--accent);font-weight:600;margin-bottom:-1px;border-bottom:1px solid var(--panel)}
.tabpanel.hidden{display:none}
/* 汇率换算面板（header"换算"按钮展开；美元↔人民币双向操作） */
.fx-panel{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px 14px;margin-bottom:12px}
.fx-panel.hidden{display:none}
.fx-row{display:flex;align-items:center;gap:10px;margin:6px 0}
.fx-row label{width:120px;color:var(--dim);font-size:13px;flex:none}
.fx-row input{flex:1;max-width:240px;background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:14px}
.fx-row input:focus{outline:none;border-color:var(--accent)}
.fx-result{color:var(--accent);font-size:14px;font-weight:600}
.fx-foot{display:flex;justify-content:space-between;align-items:center;margin-top:8px;gap:10px}
/* 表格提示与长文本省略（模型能力列等） */
.table-hint{font-size:12px;color:var(--dim);margin:0 0 8px}
.caps{max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 实时状态呼吸灯：已连接常亮绿，重连时闪黄 */
@keyframes blink{0%,100%{opacity:.25}50%{opacity:1}}
#live::before{content:'';display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--warn);margin-right:6px;vertical-align:1px;animation:blink 1.4s ease-in-out infinite}
#live.on::before{background:var(--ok);animation:none}
/* 昼夜切换按钮（右上角） */
#themeBtn{width:34px;height:34px;padding:0;font-size:16px;line-height:1}
/* SVG 趋势图：颜色走 CSS 变量（亮色主题自动适配），避免硬编码 */
.axis{stroke:var(--line)}.lbl{fill:var(--dim);font-size:10px}.bar{fill:#5b6b85;opacity:.65}
/* 主模型 token 线：固定青色与图例一致（不得用 --accent，主题蓝与图例色不符致悬停难辨）；
   成本金线虚线在成本视图出现；hover 增强描边宽度 */
.pline{fill:none;stroke:#54e0ff;stroke-width:2;transition:stroke-width .1s}
.pline:hover{stroke-width:3.2}
.legend{font-size:11px}.legend.accent{fill:var(--accent)}
.pline-c{fill:none;stroke:#ffd766;stroke-width:1.6;stroke-dasharray:5 4}
.pline-c:hover{stroke-width:2.6}
/* 数据点：可见小圆 + 命中透明大圆（pointer-events 命中但不可见），hover 显示归属 */
.dot{fill:#54e0ff;stroke:var(--panel);stroke-width:1;cursor:crosshair}
.dot-c{fill:#ffd766;stroke:var(--panel);stroke-width:1;cursor:crosshair}
.dot-hit{fill:transparent;stroke:transparent;stroke-width:8;cursor:crosshair}
/* 十字参考线：跟随鼠标指示小时归属 */
.vref{stroke:var(--dim);stroke-width:1;stroke-dasharray:3 3;opacity:.55;pointer-events:none}
/* 悬停信息浮层：小时 + 各系列值（带色点标注归属） */
.chart-box{position:relative}
.chart-tip{position:absolute;pointer-events:none;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:6px 10px;font-size:12px;color:var(--text);box-shadow:0 4px 14px rgba(0,0,0,.25);z-index:5;white-space:nowrap}
.chart-tip .tip-hour{color:var(--dim);margin-bottom:3px}
.chart-tip .tip-row{display:flex;align-items:center;gap:6px}
.chart-tip .tip-row i{width:10px;height:10px;border-radius:3px;display:inline-block;flex:none}
.chart-tip .tip-row .tip-val{margin-left:auto;font-weight:600}
.chart-tip .tip-row .tip-name{overflow:hidden;text-overflow:ellipsis;max-width:220px}
/* 图表图例（主模型 token / 各子模型 token / 成本 / 调用峰） */
.chart-legend{display:flex;flex-wrap:wrap;gap:6px 14px;margin:0 0 8px;font-size:12px;color:var(--dim)}
.chart-legend .lg{display:flex;align-items:center;gap:5px;white-space:nowrap}
.chart-legend .sw i{width:11px;height:11px;border-radius:3px;display:inline-block}
.chart-legend .dash{width:16px;height:0;border-top:2px dashed #9aa4ad;display:inline-block}
/* 趋势图视图切换（token / 成本） */
.chart-views{display:flex;gap:6px;margin-top:8px}
.chart-views .cv{padding:4px 14px;font-size:12px;border-radius:6px;background:transparent;color:var(--dim)}
/* 能力矩阵：筛选条 + 热力表格（相对基准差值着色：优于=绿、劣于=红、缺失=灰） */
.mx-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px;margin-bottom:10px}
.mx-picky{gap:8px}
.mx-label{font-size:12px;color:var(--dim);flex:none}
.mx-bar select{background:var(--bg);color:var(--text);border:1px solid var(--line);border-radius:6px;padding:4px 8px;font-size:12px;max-width:220px}
/* 下拉框美化：focus 高亮 + hover 边框 + 圆角阴影（能力/模型/基准/范围共用） */
select.mx-select,.mx-bar select,.fx-row input{appearance:auto;outline:none;transition:border-color .15s,box-shadow .15s}
select.mx-select:hover,.mx-bar select:hover{border-color:var(--accent)}
select.mx-select:focus,.mx-bar select:focus{border-color:var(--accent);box-shadow:0 0 0 2px rgba(31,111,235,0.15)}
/* chips 多选面板（能力/模型：点击 toggle，选中高亮；替代丑的 multiple select） */
.mx-chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center;flex:1;min-width:0}
.mx-chip{padding:3px 10px;border:1px solid var(--line);border-radius:14px;background:var(--panel);color:var(--dim);font-size:12px;cursor:pointer;transition:all .15s;white-space:nowrap}
.mx-chip:hover{border-color:var(--accent);color:var(--accent)}
.mx-chip.on{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.mx-chip.on::before{content:'✓ ';font-size:11px}
.mx-omni{margin-left:6px;font-size:11px;color:var(--dim);align-self:center}
.mx-views{margin-top:0}
.mx-wrap{overflow-x:auto}
.mx-table{width:100%;border-collapse:collapse;font-size:12px;min-width:640px}
.mx-table th,.mx-table td{padding:4px 8px;border:1px solid var(--line);text-align:center;white-space:nowrap}
.mx-table th{color:var(--dim);font-weight:500;background:var(--bg)}
.mx-table td.mx-model{text-align:left;color:var(--text)}
.mx-table td.mx-model .mx-tier{color:var(--dim);font-size:11px}
/* 基准行高亮：选择器必须匹配**渲染出的类名**（矩阵把 mx-baseline-row 打在 <tr> 上；
   旧写法 .mx-baseline-cell 与实际输出错配 → 该高亮从未生效） */
.mx-table tr.mx-baseline-row{font-weight:600;background:rgba(255,215,102,0.08)}
.mx-cell{display:inline-block;min-width:56px;padding:2px 6px;border-radius:4px}
.mx-cell.mx-bad{color:var(--bad)}.mx-cell.mx-good{color:var(--ok)}.mx-cell.mx-null{color:var(--dim);opacity:.65}
/* 指标多选：单元格内多行 mini（指标简称色点 + 值 + 基准差值） */
.mx-mrow{display:flex;align-items:center;gap:4px;min-width:76px;padding:1px 0;font-size:12px;line-height:1.35}
.mx-mrow.mx-good{color:var(--ok)}.mx-mrow.mx-bad{color:var(--bad)}.mx-mrow.mx-null{color:var(--dim);opacity:.65}
.mx-mlab{flex:none;min-width:12px;font-weight:600;font-size:11px}
.mx-mval{white-space:nowrap}
.mx-delta{font-size:10px;margin-left:3px}
.mx-cell .mx-self{color:var(--accent);font-weight:600}
.mx-badge{display:inline-block;margin-left:6px;padding:1px 6px;border-radius:8px;background:rgba(154,103,0,0.15);color:var(--warn);font-size:11px}
/* 评测结果表：时间列等宽、七维列窄且可省略（此前这两个类无任何样式定义 → 长文本把列撑开） */
.evr-t{color:var(--dim);font-family:ui-monospace,Consolas,monospace;font-size:11px}
.evr-dims{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--dim)}
/* 控制台在用的功能类（此前只有类名没有规则 → 按钮/行与普通文字无异，看不出可点、看不出减项） */
.dim{color:var(--dim)}
.mini{background:transparent;border:1px solid var(--line);border-radius:6px;padding:2px 9px;font-size:11px;color:var(--dim);cursor:pointer;font-family:inherit}
.mini:hover{border-color:var(--accent);color:var(--accent)}
.l0-del,.row-del,.orgAct{background:transparent;border:1px solid var(--line);border-radius:6px;padding:2px 9px;font-size:11px;color:var(--dim);cursor:pointer;font-family:inherit}
.l0-del:hover,.row-del:hover{border-color:var(--bad);color:var(--bad)}
.orgAct:hover{border-color:var(--accent);color:var(--accent)}
/* 矩阵"该模型无实测行"：整行压暗，一眼看出是空证据行（区别于 0 分） */
.mx-table tr.mx-dimrow td{opacity:.55}
.title{cursor:default}
/* 能力目录 chips：内置灰、自定义强调（只增不改不删——标记来源便于区分） */
.cap-chip{display:inline-block;margin:2px 4px 2px 0;padding:2px 8px;border-radius:10px;border:1px solid var(--line);color:var(--dim);font-size:12px}
.cap-chip-custom{border-color:var(--accent);color:var(--text)}
.cap-badge-c{color:var(--accent);font-weight:600;margin-left:4px}
/* 评测中心分区：能力目录 / 用例库（标题行 + 内容块，清晰分隔） */
.ev-sec{margin-bottom:14px;border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--panel)}
.ev-sec-h{display:flex;align-items:center;gap:10px;margin-bottom:8px;font-weight:600;color:var(--text)}
.ev-sec-h .spacer{flex:1}
/* 用例列表单元格：完整内容 + 限宽省略 + hover title 全文（不再硬截断） */
#evalCases .ev-cell{max-width:280px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;cursor:help}
#evalCases td{vertical-align:top}
#evalCases .ev-cap{white-space:nowrap;max-width:160px}
#evalCases .ec-del{margin:0}
.mx-hint-sort{color:var(--dim);font-size:10px}
/* 轻提示（toast）：主控制台此前**没有**该能力——页面里的 toast() 只在看门狗页定义，
   主控制台调用即 ReferenceError（"批准/处理失败: toast is not defined"，动作其实已成功）。
   统一在主控制台提供 #toast + toast()，供组织面/介入面反馈使用。 */
#toast{position:fixed;right:18px;bottom:18px;display:flex;flex-direction:column;gap:8px;z-index:99}
.toast{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--ok);border-radius:8px;padding:8px 14px;font-size:13px;box-shadow:0 6px 18px rgba(0,0,0,.3);animation:slide-in .18s ease-out}
.toast.bad{border-left-color:var(--bad)}
@keyframes slide-in{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:none}}
.chart-views .cv.active{background:var(--panel);border-color:var(--accent);color:var(--accent);font-weight:600}
</style></head><body>
<header><h1 data-i18n="app.title">Cortex 控制台</h1><span class="kpi" id="meta">加载中…</span><span class="kpi" id="rate"></span><span class="spacer"></span>
<button onclick="location.hash=''" data-i18n="nav.overview">总览</button><button onclick="refresh()" data-i18n="nav.refresh">刷新</button><button id="fxBtn" data-i18n="nav.fx" title="美元→人民币 / 人民币→美元 换算" data-i18n-title="top.fxTitle">换算</button><span class="kpi" id="live">实时: 连接中…</span><button id="langBtn" title="中 / EN 切换（与 DSH 通用设置语言同步）" data-i18n-title="top.langTitle">EN</button><button id="currencyBtn" title="切换展示币种（¥/$，展示历史换算值，不做实时换算）" data-i18n-title="top.currencyTitle">¥</button><button id="themeBtn" title="切换昼夜主题" data-i18n-title="top.themeTitle">☀️</button></header>
<main>
<!-- 汇率换算面板（header"换算"按钮展开）：美元→人民币 / 人民币→美元 双向操作，按当日实时汇率 -->
<div class="fx-panel hidden" id="fxPanel">
<div class="fx-row"><label for="fxUsd">美元 → 人民币</label><input id="fxUsd" type="number" step="any" min="0" placeholder="输入美元金额" data-i18n-ph="fx.usdPh"><span class="fx-result" id="fxUsdOut">= ¥0.0000</span></div>
<div class="fx-row"><label for="fxCny">人民币 → 美元</label><input id="fxCny" type="number" step="any" min="0" placeholder="输入人民币金额" data-i18n-ph="fx.cnyPh"><span class="fx-result" id="fxCnyOut">= $0.0000</span></div>
<div class="fx-foot"><span class="kpi" id="fxNote">按当日汇率 1 USD ≈ ¥7.2</span><button id="fxClose">关闭</button></div>
</div>
<div class="grid" id="cards"></div>
<!-- TAB 组 1：趋势图 / 模型注册表 / 能力矩阵 / 评测中心（可切换） -->
<div class="tabbar" data-group="g1"><button class="tab active" data-tab="trend" data-i18n="tab.trend">趋势</button><button class="tab" data-tab="models" data-i18n="tab.models">模型注册表</button><button class="tab" data-tab="matrix" data-i18n="tab.matrix">能力矩阵</button><button class="tab" data-tab="eval" data-i18n="tab.eval">评测中心</button><button class="tab" data-tab="l0" data-i18n="tab.l0">L0 能力</button><button class="tab" data-tab="learn" data-i18n="tab.learn">学习链</button><button class="tab" data-tab="probe" data-i18n="tab.probe">部门</button></div>
<section class="tabpanel" data-panel="trend" data-group="g1"><div class="panel">
<div class="grid"><div class="card" id="trend-cost"><div class="v">-</div><div class="k">全部成本</div></div>
<div class="card" id="trend-calls"><div class="v">-</div><div class="k">全部调用</div></div>
<div class="card" id="trend-models"><div class="v">-</div><div class="k">活跃模型</div></div></div>
<div id="chart"></div>
<div class="chart-views" id="chart-views"><button class="cv active" id="cv-tokens" data-view="tokens" data-i18n="view.tokens">token</button><button class="cv" id="cv-cost" data-view="cost" data-i18n="view.cost">成本</button><select id="tlRange" title="时间范围" data-i18n-title="tl.rangeTitle"><option value="all" data-i18n="tl.rangeAll">全部</option><option value="24">24h</option><option value="168">7d</option><option value="720">30d</option></select></div></div></section>
<section class="tabpanel hidden" data-panel="models" data-group="g1"><div class="panel"><div class="ev-sec-h"><span data-i18n="tab.models">模型注册表</span><span class="spacer"></span><button id="refreshModels" data-i18n="tab.refreshDiscover" title="刷新发现：重新拉取 DSH 目录，纳入插件装载后新注册的本地模型" data-i18n-title="tab.refreshDiscoverTitle">刷新发现</button></div>
<!-- 兜底执行模型（默认不启用）：子模型不可用（无能力匹配模型/选定模型被禁用）时才使用；
     启用开关 + 当前指向（缺省＝主模型）。列在模型表里的「兜底」按钮用于指定具体模型。 -->
<div class="mx-bar"><label class="mx-label" data-i18n="fb.title">兜底模型</label>
<input type="checkbox" id="fbToggle" title="启用/关闭兜底模型（默认不启用）" data-i18n-title="fb.toggleTitle">
<span class="mx-omni" id="fbHint">未启用——子模型不可用时直接报错（不静默降级）</span></div>
<div class="table-hint" data-i18n="table.hint">勾选启用模型 / 取消勾选禁用，点击后实时生效（页面管理，不影响引擎独立调用）</div><div class="mx-bar"><span class="mx-label" data-i18n="th.pref">偏好</span><span id="prefParse" class="mx-omni"></span></div><table id="models"><thead><tr><th>模型</th><th>Tier</th><th>状态</th><th>能力</th><th>$入/1K</th><th>P95</th><th>成功率</th><th>启用</th><th data-i18n="th.pref">偏好</th><th data-i18n="th.fallback">兜底</th><th data-i18n="th.delete">删除</th></tr></thead><tbody></tbody></table></div></section>
<section class="tabpanel hidden" data-panel="matrix" data-group="g1"><div class="panel">
<!-- 能力矩阵：模型 × 能力 四维对比（质量/成本/成功率/延迟），能力/模型 chips 多选 + 基准模型下拉 -->
<div class="mx-bar">
  <label class="mx-label" data-i18n="mx.metric">指标</label>
  <div class="chart-views mx-views" id="mx-views"><button class="cv active" data-metric="quality" data-i18n="mx.quality">质量</button><button class="cv" data-metric="sr" data-i18n="mx.sr">成功率</button><button class="cv" data-metric="cost" data-i18n="mx.cost">成本</button><button class="cv" data-metric="latency" data-i18n="mx.latency">延迟</button></div>
  <span class="spacer"></span>
  <button id="mxReset" data-i18n="mx.reset">重置为静态基准</button>
</div>
<div class="mx-bar mx-picky">
  <label class="mx-label" data-i18n="mx.filterCap">能力</label>
  <div class="mx-chips" id="mxChips"></div>
</div>
<div class="mx-bar mx-picky">
  <label class="mx-label" data-i18n="mx.filterModel">模型</label>
  <div class="mx-chips" id="mxModelChips"></div>
</div>
<div class="mx-bar mx-picky">
  <label class="mx-label" data-i18n="mx.baseline">基准</label>
  <select id="mxBase" class="mx-select"></select>
</div>
<div class="table-hint" data-i18n="mx.hint">格值 = 该模型该能力指标 vs 基准差值；筛选后行/列聚焦；点击能力列头筛选该能力（再点取消）</div>
<div class="mx-wrap" id="mxWrap"></div>
</div></section>
<section class="tabpanel hidden" data-panel="eval" data-group="g1"><div class="panel">
<!-- 评测中心：能力目录（只增）+ 用例库（能力可选，缺省由大模型自动判断） + 一键评测 -->
<div class="ev-sec">
  <div class="ev-sec-h"><span data-i18n="cap.title">能力管理</span><span class="mx-omni" data-i18n="cap.hint">只增不改不删；对话可 cortex_capabilities 添加</span></div>
  <div class="mx-bar">
    <input id="capName" type="text" placeholder="能力名（如 医学诊断 / 合同审查）" data-i18n-ph="cap.namePh" style="flex:1;min-width:180px">
    <input id="capDesc" type="text" placeholder="说明（可选）" data-i18n-ph="cap.descPh" style="flex:1;min-width:160px">
    <button id="capAdd" data-i18n="cap.add">添加能力</button>
  </div>
  <div id="capList" class="mx-wrap"></div>
</div>
<div class="ev-sec">
  <div class="ev-sec-h"><span data-i18n="eval.title">评测用例库</span><span class="mx-omni" data-i18n="eval.hint">能力可选——留空由大模型自动判断；一键评测回写实测画像</span><span class="spacer"></span><button id="evalRun" data-i18n="eval.run">一键评测</button></div>
  <div class="mx-bar">
    <input id="ecInput" type="text" placeholder="输入（input）— 必填" data-i18n-ph="eval.inputPh" style="flex:1;min-width:200px">
    <input id="ecGoal" type="text" placeholder="目标（goal）— 可选" data-i18n-ph="eval.goalPh" style="flex:1;min-width:160px">
    <select id="ecCap" class="mx-select"><option value="" data-i18n="ecCap.auto">能力（自动判断）</option></select>
    <button id="ecAdd" data-i18n="eval.add">添加用例</button>
  </div>
  <table class="mx-table" id="evalCases"><thead><tr><th data-i18n="th.cap">能力</th><th data-i18n="th.goal">目标</th><th data-i18n="th.input">输入</th><th data-i18n="th.actions">操作</th></tr></thead><tbody></tbody></table>
  <div id="evalResult" class="table-hint"></div>
</div>
<div class="ev-sec">
  <div class="ev-sec-h"><span data-i18n="evr.title">评测结果</span><span class="mx-omni" data-i18n="evr.hint">一键评测/对话评测（cortex_evaluate）运行后在此展示：每模型 7 维能力</span></div>
  <div class="table-hint"></div>
  <table class="mx-table" id="evalRuns"><thead><tr><th data-i18n="evr.time">时间</th><th data-i18n="evr.origin">来源</th><th data-i18n="evr.cases">用例</th><th data-i18n="evr.model">模型</th><th data-i18n="evr.quality">质量</th><th data-i18n="evr.sr">成功率</th><th data-i18n="evr.cost">成本</th><th data-i18n="evr.latency">延迟</th><th data-i18n="evr.dims">七维能力</th><th data-i18n="evr.value">性价比</th></tr></thead><tbody></tbody></table>
</div>
</div></section>
<section class="tabpanel hidden" data-panel="l0" data-group="g1"><div class="panel">
<div class="ev-sec">
  <div class="ev-sec-h"><span data-i18n="tab.l0">L0 能力</span><span class="mx-omni" data-i18n="l0.hint">AI 生成的确定性工具函数：执行时先查后建、运行时积累、版本演进</span></div>
  <div class="mx-bar">
    <input id="l0Goal" type="text" placeholder="目标（如：把 CSV 行列表转换为字段统计）" data-i18n-ph="l0.goalPh" style="flex:1;min-width:220px">
    <button id="l0Gen" data-i18n="l0.gen">AI 生成</button>
  </div>
  <div id="l0List" class="mx-wrap"></div>
</div>
</div></section>
<!-- TAB 组 1-6：学习链（策略库/预算再平衡/路由权重/评价器校准/审计快照——原仅有 CLI/后端端点的闭合面） -->
<section class="tabpanel hidden" data-panel="learn" data-group="g1"><div class="panel">
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="lc.pol">策略库</span><span class="mx-omni" data-i18n="lc.polHint">模板家族（同指纹多版本）指标驱动灰度：成败/成本/均值质量，降级自动出局</span></div>
<table class="mx-table" id="learnPolicies"><thead><tr><th data-i18n="lc.polId">策略</th><th data-i18n="lc.polVer">版本</th><th data-i18n="lc.polStatus">状态</th><th data-i18n="lc.polEnabled">启用</th><th data-i18n="lc.polSamples">样本</th><th data-i18n="lc.polQ">均值质量</th><th data-i18n="lc.polCost">总成本</th><th data-i18n="lc.polLast">最近</th></tr></thead><tbody></tbody></table></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="lc.bud">预算再平衡</span><span class="mx-omni" data-i18n="lc.budHint">共享池余额 + 最近台账（终态回收/启动注资/池间转移）</span></div>
<div id="learnBudget" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="lc.rt">路由权重</span><span class="mx-omni" data-i18n="lc.rtHint">样本驱动建议（建议模式不自动突变）——应用/回滚经 CLI 或本面板查看</span></div>
<div id="learnRouting" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="lc.cal">评价器校准</span><span class="mx-omni" data-i18n="lc.calHint">评审 vs 自检/终态冲突样本（前车之鉴注入源）</span></div>
<div id="learnCalibration" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="lc.snap">审计快照</span><span class="mx-omni" data-i18n="lc.snapHint">KPI 全局快照（每 5 分钟,保留 200 行——审计时间序列）</span></div>
<table class="mx-table" id="learnSnapshots"><thead><tr><th data-i18n="th.lcAt">时间</th><th data-i18n="th.lcTask">任务</th><th data-i18n="th.lcA">A 调用</th><th data-i18n="th.lcTotal">总成本</th><th data-i18n="th.lcPer">每成功任务</th><th data-i18n="th.lcUpgrade">升级率</th></tr></thead><tbody></tbody></table></div>
<!-- 阶段三：自优化闭环（观测 → 建议 → 应用）——建议默认只报不改，应用需显式点击且受护栏约束 -->
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="tune.title">自优化</span><span class="mx-omni" data-i18n="tune.hint">基于已落库事实给出有界调参建议；建议只报不改，点“应用”才按置信阈值与单次上限改动（每次留痕）</span><span class="spacer"></span><button id="tuneApply" data-i18n="tune.apply">应用建议</button><button id="tuneHistory" data-i18n="tune.history">台账</button></div>
<div id="learnTune" class="mx-wrap"></div></div>
</div></section>
<!-- TAB：部门探针与治理（需求 4.15）——标准模式下列表照常可见但归属/授权/否决不介入 -->
<section class="tabpanel hidden" data-panel="probe" data-group="g1"><div class="panel">
<!-- 组织面概览（探针/归属/治理/账本计数）：**不显示组织模式与人工介入面板**（用户口径：
     模式由主模型按任务选择、需要人回答的问题在对话里问，控制台不再重复这两块） -->
<div id="orgSummary" class="mx-wrap"></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.probes">探针（部门 / 方面）</span><span class="mx-omni" data-i18n="org.probesHint">探针是组织单元，能力是技能标签（能力可被多个探针拥有）；管辖范围决定节点归属</span><span class="spacer"></span><button id="orgProbeScope" data-i18n="org.showAllProbes">显示全部探针</button></div>
<!-- 宽表一律套 mx-wrap（横向滚动），避免列多时把面板撑出页面（此前部门页探针表溢出） -->
<div class="mx-wrap"><table class="mx-table" id="orgProbes"><tbody></tbody></table></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.matrix">责任分工</span><span class="mx-omni" data-i18n="org.matrixHint">每项活动有且仅有一个主责（主责 / 执行 / 复核 / 协同 / 知会）</span></div>
<div class="mx-wrap"><table class="mx-table" id="orgMatrix"><tbody></tbody></table></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.auth">授权档</span><span class="mx-omni" data-i18n="org.authHint">观察 / 建议 / 执行 / 决策 / 否决——按探针 × 模型记录；连续达标升级、违规立即降级、绝不越上限</span></div>
<div class="mx-wrap"><table class="mx-table" id="orgAuthority"><tbody></tbody></table></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.ledger">治理账本</span><span class="mx-omni" data-i18n="org.ledgerHint">放行 / 复核 / 否决 / 冻结 / 解除 / 授权变更；哈希链可校验（篡改必被发现）</span></div>
<div id="orgLedger" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.dispatch">待办优先级</span><span class="mx-omni" data-i18n="org.dispatchHint">按重要紧急与加权排序（与任务界面同源口径）；跨部门聚合</span></div>
<div id="orgDispatch" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.intents">待办与待批</span><span class="mx-omni" data-i18n="org.intentsHint">事件触发后按订阅确定性派生"谁该做什么"；关键操作（否决解除 / 决策档授权）须人工批准后才真正执行</span></div>
<div id="orgIntents" class="mx-wrap"></div></div>
<div class="ev-sec"><div class="ev-sec-h"><span data-i18n="org.roi">部门回报率</span><span class="mx-omni" data-i18n="org.roiHint">价值 × 成功率 ÷ 成本（成本为实际记账；回报率为 ≈ 估算，仅用于排序参考）</span></div>
<div id="orgRoi" class="mx-wrap"></div></div>
</div></section>
<!-- TAB 组 2：时间线（实时更新）/ 任务列表，置于趋势图下方 -->
<div class="tabbar" data-group="g2"><button class="tab active" data-tab="events" data-i18n="tab.events">时间线</button><button class="tab" data-tab="tasks" data-i18n="tab.tasks">任务列表</button></div>
<section class="tabpanel" data-panel="events" data-group="g2"><div class="panel"><div class="table-hint" id="tlWinHint">—</div><table id="events"><thead><tr><th>时间</th><th>类型</th><th>模型/Tier</th><th>状态</th><th>节点/任务</th><th>成本</th></tr></thead><tbody></tbody></table></div></section>
<section class="tabpanel hidden" data-panel="tasks" data-group="g2"><div class="panel">
<!-- 任务列表增强：状态筛选 chips + 目标/任务搜索 + 状态分布概览 + 行内展开节点树 -->
<div class="mx-bar"><div class="mx-chips" id="taskStatusChips"></div><input id="taskSearch" type="text" placeholder="按目标 / 任务 id 搜索" data-i18n-ph="task.searchPh" style="flex:1;min-width:180px;max-width:320px"></div>
<div class="grid" id="taskSummary"></div>
<table id="tasks"><thead><tr><th data-i18n="th.task">任务</th><th data-i18n="th.status">状态</th><th data-i18n="th.goal">目标</th><th data-i18n="th.session">会话</th><th data-i18n="th.time">时间</th><th data-i18n="th.model">模型</th><th data-i18n="th.strategy">策略</th><th data-i18n="th.cost">成本</th><th data-i18n="th.node">节点</th><th data-i18n="th.actions">操作</th></tr></thead><tbody></tbody></table>
</div></section>
<div id="detail"></div>
</main>
<!-- 轻提示容器（toast() 输出目标；主控制台统一反馈通道） -->
<div id="toast"></div>
<script>
// 浏览器侧 HTML 转义（服务器模板中的同名函数不在浏览器作用域——此前缺失导致 refresh 首屏 ReferenceError）
function escapeHtml(s){return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')}
// 轻提示（右下角 2.6s 自动消失）：ok===false 显示为失败样式。
// 此前主控制台没有该函数（只在看门狗页有）——组织面"批准/处理"按钮调用即 ReferenceError，
// 用户看到"失败"提示但动作其实已经成功（误导）。统一在此定义。
function toast(msg, ok){
  const box = document.getElementById('toast');
  if(!box){ alert(String(msg)); return; }
  const el = document.createElement('div');
  el.className = 'toast' + (ok === false ? ' bad' : '');
  el.textContent = String(msg);
  box.appendChild(el);
  setTimeout(function(){ el.remove() }, 2600);
}
// 加载类请求失败反馈：此前 12 处 .catch(reportLoadError) 静默吞错，面板停在旧数据/空态而用户无感；
// 5s 节流避免断网/后端重启时多个并发加载同时刷屏。
let _loadErrAt = 0;
function reportLoadError(e){
  const now = Date.now();
  if (now - _loadErrAt < 5000) return;
  _loadErrAt = now;
  toast(t('load.fail') + (e && e.message ? e.message : String(e || '')), false);
}
// 兜底汇率：与 lib/rate.js DEFAULT_USD_CNY 同步（无任何落库数据时使用；服务端 /api/rate 拉取成功后覆盖）
const FX_FALLBACK_RATE = 7.2;
let USD_TO_CNY = FX_FALLBACK_RATE;
let RATE_META = ''; // 汇率来源/日期信息（header #rate 展示）
let rateReady = false; // 接口是否已拿到数据并落库：换算操作只在此后按落库汇率进行
// 展示币种切换：只切换"展示"（符号与选择后端请求时算好的历史换算值），页面不做实时换算
const CUR_KEY = 'cortex-currency';
let currency = 'CNY';
try { currency = localStorage.getItem(CUR_KEY) || 'CNY' } catch (e) { /* 默认人民币 */ }
// 本地部署模型可能不产生费用（入口无单价/成本为 0/未知）——展示层默认占位一个最小金额，避免显示 $0.0000
const MIN_AMOUNT_USD = 0.000001;
function fmtAmt(n, digits, sym) {
  if (n == null) return '-';
  const v = Number(n);
  if (!(v > 0)) return sym + MIN_AMOUNT_USD.toFixed(digits != null ? digits : 6); // 免费/未知 → 默认最小金额
  const p = digits != null ? digits : (v < 0.001 ? 6 : 4); // 自适应精度：<0.001 用 6 位
  return sym + v.toFixed(p);
}
// token 可读缩写（KPI/图例）：1.2M / 456k / 900
function fmtTokens(n) {
  const v = Number(n) || 0;
  return v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e3 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v));
}
// 时间戳本地化：**按页面语言**格式化（toLocaleString 不给 locale 时用浏览器语言——
// 界面选英文而浏览器是中文时会出现"英文界面中文时间"，故显式给 locale）。
function tsText(v){
  if (v == null || v === '') return '-';
  const d = v instanceof Date ? v : new Date(v);
  if (isNaN(d.getTime())) return String(v);
  return d.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US');
}
// 枚举值本地化：词典命中 → 译文；未命中 → 原值（**不硬编码中文**，也不再中英混杂）
function enumText(prefix, value){
  const raw = String(value == null ? '' : value);
  const key = prefix + raw;
  return I18N[key] ? t(key) : raw;
}
// ── 国际化：中/英（语言以 DSH「通用设置 → 语言」为准；localStorage 仅作离线回退）──
// 优先级：① 服务端下发的 data-cortex-lang（= DSH 设置）② localStorage（设置未下发时的回退）
// ③ 浏览器语言 ④ 中文。语言变更经 langBtn/宿主设置 → 服务端 → 事件推送回页面（见 pollLang）。
const LANG_KEY = 'cortex-lang';
let lang = 'zh';
const navZh = (navigator.language || '').toLowerCase().indexOf('zh') === 0; // 分支③：浏览器语言（无任何显式设置时）
const hostLang = document.documentElement.dataset.cortexLang; // 分支①：DSH 通用设置下发的语言
if (hostLang === 'zh' || hostLang === 'en') lang = hostLang;
else {
  let saved = null;
  try { saved = localStorage.getItem(LANG_KEY) } catch (e) { /* 隐私模式等：localStorage 不可用时跳过回退 */ }
  lang = saved === 'zh' || saved === 'en' ? saved : (navigator.language ? (navZh ? 'zh' : 'en') : 'zh'); // 分支②/③/④
}
const I18N = {
  'app.title': { zh: 'Cortex 控制台', en: 'Cortex Console' },
  'nav.overview': { zh: '总览', en: 'Overview' }, 'nav.refresh': { zh: '刷新', en: 'Refresh' }, 'nav.fx': { zh: '换算', en: 'Convert' },
  'top.fxTitle': { zh: '美元→人民币 / 人民币→美元 换算', en: 'USD→CNY / CNY→USD converter' },
  'top.langTitle': { zh: '中 / EN 切换（与 DSH 通用设置语言同步）', en: 'Toggle 中/EN (syncs with DSH language setting)' },
  'top.currencyTitle': { zh: '切换展示币种（¥/$，展示历史换算值，不做实时换算）', en: 'Toggle display currency (¥/$; historical conversions, not live)' },
  'top.themeTitle': { zh: '切换昼夜主题', en: 'Toggle light/dark theme' },
  'state.running': { zh: '运行中', en: 'running' }, 'state.succeeded': { zh: '成功', en: 'succeeded' }, 'state.failed': { zh: '失败', en: 'failed' },
  'state.complete': { zh: '完成', en: 'complete' }, 'state.accepted': { zh: '已验收', en: 'accepted' }, 'state.incomplete': { zh: '未达标', en: 'incomplete' },
  'state.ambiguous': { zh: '存疑', en: 'ambiguous' }, 'state.pending': { zh: '待执行', en: 'pending' }, 'state.planning': { zh: '规划中', en: 'planning' },
  'state.decomposed': { zh: '已拆解', en: 'decomposed' }, 'state.replaced': { zh: '已替换', en: 'replaced' }, 'state.review': { zh: '待复核', en: 'review' },
  'state.conflict': { zh: '冲突', en: 'conflict' }, 'state.human_review': { zh: '人工审核', en: 'human review' }, 'state.cancelled': { zh: '已取消', en: 'cancelled' },
  'kind.usage': { zh: '主模型调用', en: 'Supervisor' }, 'kind.attempts': { zh: '执行尝试', en: 'Execution' }, 'kind.decisions': { zh: '验收决策', en: 'Review' }, 'kind.tasks': { zh: '任务创建', en: 'Task' },
  'th.time': { zh: '时间', en: 'Time' }, 'th.kind': { zh: '类型', en: 'Kind' }, 'th.model': { zh: '模型/Tier', en: 'Model/Tier' }, 'th.status': { zh: '状态', en: 'Status' },
  'th.node': { zh: '节点/任务', en: 'Node/Task' }, 'th.cost': { zh: '成本', en: 'Cost' }, 'th.task': { zh: '任务', en: 'Task' }, 'th.goal': { zh: '目标', en: 'Goal' },
  'th.session': { zh: '会话', en: 'Session' },
  'th.strategy': { zh: '策略', en: 'Strategy' }, 'th.tier': { zh: 'Tier', en: 'Tier' }, 'th.price': { zh: '价格/1K', en: 'Price/1K' },
  'th.priceCny': { zh: '¥入/1K', en: '¥ in/1K' }, 'th.priceUsd': { zh: '$入/1K', en: '$ in/1K' },
  'th.p95': { zh: 'P95', en: 'P95' }, 'th.sr': { zh: '成功率', en: 'Success' }, 'th.enabled': { zh: '启用', en: 'Enabled' },
  'kpi.task': { zh: '任务', en: 'Tasks' }, 'kpi.aCalls': { zh: '主模型调用', en: 'Supervisor calls' }, 'kpi.leverage': { zh: '监督杠杆', en: 'Leverage' },
  'kpi.totalCost': { zh: '总成本', en: 'Total cost' }, 'kpi.subCost': { zh: '子模型成本', en: 'Sub cost' }, 'kpi.subTokens': { zh: '子模型 token', en: 'Sub tokens' },
  'kpi.aTokens': { zh: '主模型 token', en: 'Supervisor tokens' }, 'kpi.aShare': { zh: '主模型成本占比', en: 'Supervisor share' }, 'kpi.reuse': { zh: '策略复用率', en: 'Policy reuse' },
  'kpi.sShare': { zh: 'S 档成本占比', en: 'S-tier share' }, 'kpi.autonomy': { zh: '节点自治率', en: 'Autonomy' }, 'kpi.engine': { zh: '引擎计算', en: 'Engine computes' },
  'kpi.stops': { zh: '停止条件', en: 'Stops' },
  'kpi.pools': { zh: '池使用(规划/执行/质量/应急)', en: 'Pools (P/E/Q/R)' },
  'kpi.queueWaiting': { zh: '等{w}', en: 'waiting {w}' },
  'kpi.policies': { zh: '策略条数', en: 'Policies' }, 'kpi.failures': { zh: '失败模式', en: 'Failures' },
  // §7.1 策略/模型 KPI 卡片（收敛率/平均树深/缓存命中率）
  'kpi.converge': { zh: '节点收敛率', en: 'Convergence' }, 'kpi.treeDepth': { zh: '平均树深', en: 'Avg depth' }, 'kpi.cacheHit': { zh: '缓存命中率', en: 'Cache hit' },
  'chart.aTokens': { zh: '主模型 token', en: 'Supervisor tokens' }, 'chart.cost': { zh: '成本', en: 'Cost' }, 'chart.calls': { zh: '调用（柱）', en: 'Calls' }, 
  'chart.tokAxis': { zh: 'tokens（左轴）', en: 'tokens (left)' },
  'chart.hoverHint': { zh: '悬停查看各小时归属（模型 / 数值）；虚线为十字参考线', en: 'Hover to inspect each hour (model / value); dashed = crosshair' },
  'tl.all': { zh: '全部成本', en: 'Total cost' }, 'tl.allCalls': { zh: '全部调用', en: 'Total calls' },
  'tl.24h': { zh: '24h 成本', en: '24h cost' }, 'tl.24hCalls': { zh: '24h 调用', en: '24h calls' },
  'tl.7d': { zh: '7d 成本', en: '7d cost' }, 'tl.7dCalls': { zh: '7d 调用', en: '7d calls' },
 'tl.30d': { zh: '30d 成本', en: '30d cost' }, 'tl.30dCalls': { zh: '30d 调用', en: '30d calls' },
  
  'live.connecting': { zh: '实时: 连接中…', en: 'Live: connecting…' }, 'live.connected': { zh: '实时: 已连接', en: 'Live: connected' }, 'live.reconnect': { zh: '实时: 重连中…', en: 'Live: reconnecting…' },
  'live.prefix': { zh: '实时: ', en: 'Live: ' }, 'event.generic': { zh: '事件', en: 'event' },
  'meta.tasks': { zh: '任务', en: 'tasks' }, 'meta.decisions': { zh: '模型决策', en: 'model decisions' },
  'rate.line': { zh: '汇率 ¥{r}', en: 'Rate ¥{r}' }, 'rate.default': { zh: '汇率 ¥{r}（默认，接口不可用）', en: 'Rate ¥{r} (default, API unavailable)' },
  'rate.source': { zh: '来源 {source}', en: 'Source {source}' }, 'rate.updatedAt': { zh: '更新于 {at}', en: 'Updated {at}' },
  'rate.refreshing': { zh: '（刷新中）', en: ' (refreshing)' },
  'fx.note': { zh: '按当日汇率 1 USD ≈ ¥{r}', en: "At today's rate 1 USD ≈ ¥{r}" },
  'chart.subTokens': { zh: '子模型 tokens', en: 'sub tokens' }, 'chart.callsTitle': { zh: '调用', en: 'calls' },
  'fx.usd2cny': { zh: '美元 → 人民币', en: 'USD → CNY' }, 'fx.cny2usd': { zh: '人民币 → 美元', en: 'CNY → USD' },
  'fx.usdPh': { zh: '输入美元金额', en: 'Enter USD amount' }, 'fx.cnyPh': { zh: '输入人民币金额', en: 'Enter CNY amount' },
  'fx.wait': { zh: '汇率获取中（等待接口数据落库）…', en: 'Fetching rate (awaiting persistence)…' }, 'fx.pending': { zh: '= 汇率待更新（等待接口数据落库）', en: '= rate pending' },
  'table.hint': { zh: '勾选启用模型 / 取消勾选禁用，点击后实时生效（页面管理，不影响引擎独立调用）', en: 'Check to enable / uncheck to disable (live; page-level, engine calls unaffected)' },
  'load.fail': { zh: '加载失败：', en: 'Load failed: ' },
  'tl.rangeTitle': { zh: '时间范围', en: 'Time range' }, 'tl.rangeAll': { zh: '全部', en: 'All' },
  'mx.metric': { zh: '指标', en: 'Metric' }, 'mx.quality': { zh: '质量', en: 'Quality' }, 'mx.sr': { zh: '成功率', en: 'Success' },
  'mx.cost': { zh: '成本', en: 'Cost' }, 'mx.latency': { zh: '延迟', en: 'Latency' },
  'mx.filterCap': { zh: '能力', en: 'Capability' }, 'mx.filterModel': { zh: '模型', en: 'Model' },
  'mx.baselineBest': { zh: '每能力最优', en: 'Best per capability' },
  'chart.noData': { zh: '暂无时间维度数据', en: 'No timeline data' }, 'mx.baseline': { zh: '静态基准', en: 'static baseline' }, 'mx.exec': { zh: '真实执行', en: 'real exec' }, 'mx.measured': { zh: '实测', en: 'measured' }, 'state.precheck': { zh: '预检拦截', en: 'precheck-blocked' },
  'mx.reset': { zh: '重置为静态基准', en: 'Reset to static baseline' },
  'mx.resetConfirm': { zh: '确定重置能力矩阵？将清除全部模型评测回写（画像/成功率/成本/延迟），恢复静态基准，需重新评测后矩阵才显示实测值。', en: 'Reset capability matrix? Clears all evaluation feedback (profiles/success/cost/latency) back to static baseline; re-run evaluations to repopulate.' },
  'mx.resetDone': { zh: '已重置为静态基准（评测回写已清除，需重新评测）', en: 'Reset to static baseline (evaluation feedback cleared; re-run evaluations)' },
  'mx.resetFail': { zh: '重置失败', en: 'Reset failed' },
  'mx.allCaps': { zh: '全部能力', en: 'all capabilities' }, 'mx.allModels': { zh: '全部模型', en: 'all models' },
  'mx.multiHint': { zh: '点击切换多选；不选 = 全部', en: 'Click to multi-select; none = all' },
  'mx.short.quality': { zh: '质', en: 'Q' }, 'mx.short.sr': { zh: '成', en: 'S' }, 'mx.short.cost': { zh: '本', en: 'C' }, 'mx.short.latency': { zh: '延', en: 'L' },
  'mx.hint': { zh: '指标/模型可多选：指标（质量/成功率/成本/延迟）点选切换，单元格分多行对比；模型 Ctrl/⌘ 多选（清空=全部）；基准可指定；格值 = 该模型该能力指标 vs 基准差值（正绿负红）；点击能力列头 = 仅看该能力（再点取消）', en: 'Multi-select metrics & models: toggle metric buttons (rows per metric in cell); Ctrl/⌘-click models (clear = all); baseline adjustable; cell = metric vs baseline (better green / worse red); click a capability header to filter to it (click again to clear)' },
  'mx.rowModel': { zh: '模型', en: 'Model' }, 'mx.noData': { zh: '该模型此能力无实测数据', en: 'No measured data' },
  'mx.noBase': { zh: '（基准无值）', en: ' (no baseline)' }, 'mx.baseSelf': { zh: '基准=自身（100%）', en: 'baseline = self (100%)' },
  'mx.notCalled': { zh: '未调用', en: 'not called' }, 'mx.empty': { zh: '暂无矩阵数据（运行评测后可查看）', en: 'No matrix data (run evaluations first)' },
  'mx.loadFail': { zh: '矩阵数据加载失败', en: 'Failed to load matrix' },
  'tab.trend': { zh: '趋势', en: 'Trend charts' }, 'tab.models': { zh: '模型注册表', en: 'Model registry' }, 'tab.matrix': { zh: '能力矩阵', en: 'Capability matrix' },
  'tab.eval': { zh: '评测中心', en: 'Evaluation' }, 'tab.l0': { zh: 'L0 能力', en: 'L0 tools' },
  'tab.learn': { zh: '学习链', en: 'Learn chain' },
  'tab.probe': { zh: '部门', en: 'Departments' },
  // 界面语言（跟随 DSH 通用设置）：切换回执/失败提示——语言本身由宿主设置持有，页面不再自称权威
  'lang.switched': { zh: '界面语言已切换为', en: 'Console language switched to' },
  'lang.zh': { zh: '中文（已同步到 DSH 通用设置）', en: 'Chinese (synced to DSH settings)' },
  'lang.en': { zh: 'English（已同步到 DSH 通用设置）', en: 'English (synced to DSH settings)' },
  'lang.ro': { zh: '未能写入 DSH 设置：语言请到「设置 → 通用设置 → 语言」修改', en: 'Could not write DSH settings — change the language under Settings → General → Language' },
  'lang.fail': { zh: '语言切换失败（DSH 设置未写入）', en: 'Language switch failed (DSH settings not written)' },
  // 部门探针与治理（需求 4.15）——界面一律业务措辞：不出现框架名、不出现原始 JSON
  'org.modeBadge': { zh: '部门', en: 'Dept' },
  'org.probes': { zh: '探针（部门 / 方面）', en: 'Probes (departments / aspects)' },
  'org.probesHint': { zh: '探针是组织单元，能力是技能标签（能力可被多个探针拥有）；管辖范围决定节点归属', en: 'A probe is an organizational unit; capabilities are skill tags it owns. Scope decides assignment.' },
  // 按任务筛选探针（探针由任务所需能力/类型/领域决定，一次任务不必用到全部）
  'org.showAllProbes': { zh: '显示全部探针', en: 'Show all probes' },
  'org.onlyTaskProbes': { zh: '只看本任务探针', en: 'Only this task probes' },
  'org.matrix': { zh: '责任分工', en: 'Responsibility' },
  'org.matrixHint': { zh: '每项活动有且仅有一个主责（主责 / 执行 / 复核 / 协同 / 知会）', en: 'Each activity has exactly one accountable (rendered as plain words)' },
  'org.auth': { zh: '授权档', en: 'Authority tiers' },
  'org.authHint': { zh: '观察 / 建议 / 执行 / 决策 / 否决——按探针 × 模型记录；连续达标升级、违规立即降级、绝不越上限', en: 'Observe/Advise/Execute/Decide/Veto per probe × model; earned up, violation down, never above the cap' },
  'org.ledger': { zh: '治理账本', en: 'Governance ledger' },
  'org.ledgerHint': { zh: '放行 / 复核 / 否决 / 冻结 / 解除 / 授权变更；哈希链可校验（篡改必被发现）', en: 'Pass/review/veto/freeze/lift/authority changes; hash-chained and verifiable' },
  'org.dispatch': { zh: '待办优先级', en: 'Dispatch priority' },
  'org.dispatchHint': { zh: '按重要紧急与加权排序（与任务界面同源口径）；跨部门聚合', en: 'Ordered by importance/urgency and weighted score (same source as task view); aggregated per department' },
  'org.chainOk': { zh: '账本完整', en: 'Ledger intact' },
  'org.chainBad': { zh: '账本异常', en: 'Ledger broken' },
  // 概览卡与表格表头（此前是渲染函数里的中文字面量：切英文后仍是中文，属于"i18n 只做了一半"）
  'org.kpi.probes': { zh: '探针', en: 'Probes' },
  'org.kpi.assigned': { zh: '节点归属', en: 'Node ownership' },
  'org.kpi.assignedV': { zh: '{a} · 未归属 {u}', en: '{a} owned · {u} unassigned' },
  'org.kpi.verdicts': { zh: '放行/复核/否决', en: 'Pass / review / veto' },
  'org.kpi.blocked': { zh: '冻结中', en: 'Frozen' },
  'org.tbl.act': { zh: '活动', en: 'Activity' },
  'org.tbl.aspect': { zh: '职责', en: 'Aspect' },
  'org.tbl.nodes': { zh: '节点', en: 'Nodes' },
  'org.tbl.doneFail': { zh: '完成/失败', en: 'Done / failed' },
  'org.tbl.quality': { zh: '质量', en: 'Quality' },
  'org.tbl.cost': { zh: '成本', en: 'Cost' },
  'org.tbl.vetoes': { zh: '否决', en: 'Vetoes' },
  'org.tbl.authCap': { zh: '授权上限', en: 'Authority cap' },
  'org.tbl.model': { zh: '模型', en: 'Model' },
  'org.tbl.level': { zh: '授权档', en: 'Tier' },
  'org.tbl.arf': { zh: '一致率', en: 'Agreement' },
  'org.tbl.streak': { zh: '连续达标', en: 'Streak' },
  'org.tbl.samples': { zh: '样本', en: 'Samples' },
  'org.tbl.ceiling': { zh: '上限', en: 'Cap' },
  'org.tbl.changed': { zh: '最近变更', en: 'Last change' },
  'org.tbl.node': { zh: '节点', en: 'Node' },
  'org.tbl.probe': { zh: '部门', en: 'Department' },
  'org.tbl.importance': { zh: '重要/紧急', en: 'Important / urgent' },
  'org.tbl.priority': { zh: '优先级档', en: 'Priority band' },
  'org.tbl.score': { zh: '排序分', en: 'Score' },
  'org.tbl.value': { zh: '价值', en: 'Value' },
  'org.tbl.sr': { zh: '成功率', en: 'Success rate' },
  'org.probeOff': { zh: '停用', en: 'inactive' },
  'org.probeScopeHit': { zh: '管辖命中', en: 'scope match' },
  'org.budgetExhausted': { zh: '已用尽', en: 'exhausted' },
  'org.canVeto': { zh: '· 可否决', en: '· may veto' },
  'org.forceGate2': { zh: '· 强制复核', en: '· review required' },
  'org.otherProbes': { zh: '本次任务只用到 {n} 个探针（{names}）；其余 {rest} 个未参与 —— 点右上「显示全部探针」查看', en: 'This task used {n} probe(s) ({names}); {rest} more did not take part — click "Show all probes" (top right)' },
  'org.ledgerNone': { zh: '暂无治理记录（裁决 / 授权变更 / 否决与解除会写入账本）', en: 'No governance records yet (verdicts / authority changes / vetoes and lifts are ledgered)' },
  'org.modelDefault': { zh: '（默认）', en: '(default)' },
  'org.unassigned': { zh: '未归属', en: 'unassigned' },
  'org.important': { zh: '重要', en: 'important' }, 'org.minor': { zh: '次要', en: 'minor' },
  'org.urgent': { zh: '紧急', en: 'urgent' }, 'org.notUrgent': { zh: '不急', en: 'not urgent' },
  'org.deptLine': { zh: '部门 {probe}：待办 {count}（必做 {must}）', en: 'Department {probe}: {count} to-do(s), {must} mandatory' },
  'org.roiMeanSuffix': { zh: ' · 均值回报率 {roi}', en: ' · mean ROI {roi}' },
  // ROI / 订阅
  'org.roiDeptMean': { zh: '部门均值', en: 'Department mean' },
  'org.noTask': { zh: '暂无任务可排序', en: 'No task to rank' },
  'org.role.A': { zh: '主责', en: 'Accountable' }, 'org.role.R': { zh: '执行', en: 'Responsible' },
  'org.role.S': { zh: '复核', en: 'Support' }, 'org.role.C': { zh: '协同', en: 'Consulted' }, 'org.role.I': { zh: '知会', en: 'Informed' },
  'org.v.pass': { zh: '放行', en: 'pass' }, 'org.v.review': { zh: '待确认', en: 'review' }, 'org.v.veto': { zh: '否决', en: 'veto' },
  'org.k.verdict': { zh: '裁决', en: 'verdict' }, 'org.k.freeze': { zh: '冻结', en: 'freeze' }, 'org.k.mode': { zh: '模式', en: 'mode' },
  'org.k.authority': { zh: '授权变更', en: 'authority' }, 'org.k.assign': { zh: '归属', en: 'assign' }, 'org.k.probe': { zh: '探针', en: 'probe' },
  'org.k.probe-policy': { zh: '探针策略', en: 'probe policy' }, 'org.k.veto-lift': { zh: '解除否决', en: 'veto lift' }, 'org.k.review-blocked': { zh: '验收被拦', en: 'review blocked' },
  // 人工介入（跨模式）：登记/认领/关闭均入账本——词条缺失时面板会把 key 名（org.k.interaction）显示出来
  'org.k.interaction': { zh: '需人工确认', en: 'human input' }, 'org.k.interaction-ack': { zh: '介入已认领', en: 'interaction acked' }, 'org.k.interaction-resolve': { zh: '介入已处理', en: 'interaction resolved' },
  'org.k.approval-requested': { zh: '待批挂起', en: 'approval requested' }, 'org.k.approval': { zh: '批准执行', en: 'approved' }, 'org.k.intent': { zh: '派生待办', en: 'intent' }, 'org.k.intent-ack': { zh: '待办认领', en: 'intent acked' }, 'org.k.intent-resolve': { zh: '待办完成', en: 'intent resolved' }, 'org.k.arbitration': { zh: '冲突仲裁', en: 'arbitration' }, 'org.k.adversarial': { zh: '对抗复核', en: 'adversarial review' }, 'org.k.purge': { zh: '账本维护', en: 'ledger purge' },
  // 阶段二：待办意图 / 待批关键操作 / 部门回报率（业务措辞，不出现框架名与原始 JSON）
  'org.intents': { zh: '待办与待批', en: 'To-do and approvals' },
  'org.intentsHint': { zh: '事件触发后按订阅确定性派生“谁该做什么”；关键操作（否决解除 / 决策档授权）须人工批准后才真正执行', en: 'Deterministic to-dos derived from events × subscriptions; critical ops (veto lift / decide-tier authority) require human approval' },
  'org.roi': { zh: '部门回报率', en: 'Department ROI' },
  'org.roiHint': { zh: '价值 × 成功率 ÷ 成本（成本为实际记账；回报率为 ≈ 估算，仅用于排序参考）', en: 'Value × success rate ÷ cost (cost is measured; ROI is an ≈ estimate for ranking only)' },
  'org.pending': { zh: '待批关键操作', en: 'Pending approvals' },
  'org.count': { zh: '{label}（{n}）', en: '{label} ({n})' },
  'org.roiCompound': { zh: '{a}（{b}）', en: '{a} ({b})' },
  'org.todo': { zh: '待办', en: 'To-do' },
  'org.approve': { zh: '批准', en: 'Approve' },
  'org.ack': { zh: '认领', en: 'Ack' },
  'org.done': { zh: '完成', en: 'Done' },
  'org.noIntents': { zh: '暂无待办（事件触发或治理裁决后按订阅自动派生）', en: 'No to-dos (derived from events after verdicts/incidents)' },
  'org.intentFail': { zh: '待办操作失败', en: 'To-do action failed' },
  'org.approveOk': { zh: '已批准并执行', en: 'Approved and executed' },
  'org.approveFail': { zh: '批准失败', en: 'Approval failed' },
  'org.budget': { zh: '预算', en: 'Budget' },
  'org.roiNone': { zh: '（暂无成本样本——执行后按节点聚合）', en: '(no cost samples yet — aggregated per node after execution)' },
  // 人工介入（跨模式）不再有控制台面板（用户口径）：问题/选项/建议动作由引擎在**对话侧**给出
  // （注入提示词 + cortex_probe action:"interactions" 返回），控制台不维护第二套词条与待办入口。
  // 待办动作（探针职责 × 事件 → 做什么）：中文业务措辞
  'org.act.confirm-veto-scope': { zh: '确认冻结范围是否足够', en: 'confirm freeze scope' },
  'org.act.assess-exploit-risk': { zh: '评估被利用风险', en: 'assess exploit risk' },
  'org.act.halt-until-authorized': { zh: '暂停并等授权', en: 'halt until authorized' },
  'org.act.confirm-compliance-scope': { zh: '确认合规影响面', en: 'confirm compliance scope' },
  'org.act.recheck-disclosure': { zh: '复查披露要求', en: 'recheck disclosure' },
  'org.act.record-compliance-evidence': { zh: '归档合规证据', en: 'record compliance evidence' },
  'org.act.verify-evidence': { zh: '核验验证证据', en: 'verify evidence' },
  'org.act.open-regression-case': { zh: '开回归用例', en: 'open regression case' },
  'org.act.root-cause-fix-plan': { zh: '定位根因并给修复方案', en: 'root-cause fix plan' },
  'org.act.rework-required': { zh: '安排返工', en: 'rework required' },
  'org.act.hold-release': { zh: '暂停发布', en: 'hold release' },
  'org.act.resume-rollout': { zh: '恢复发布', en: 'resume rollout' },
  'org.act.triage-incident': { zh: '故障分级处置', en: 'triage incident' },
  'org.act.throttle-spend': { zh: '收紧开支', en: 'throttle spend' },
  'org.act.investigate-drift': { zh: '排查漂移', en: 'investigate drift' },
  'org.act.capture-lessons': { zh: '沉淀经验', en: 'capture lessons' },
  'org.act.candidate-for-docs': { zh: '候选入文档', en: 'candidate for docs' },
  'org.act.record-scope-outcome': { zh: '记录范围结果', en: 'record scope outcome' },
  'org.act.track-scope-change': { zh: '跟踪范围变更', en: 'track scope change' },
  'org.act.review-event': { zh: '评估该事件影响', en: 'review event' },
  'org.act.approve:veto': { zh: '批准否决（冻结节点与下游）', en: 'approve veto (freeze node + downstream)' },
  'org.act.approve:lift': { zh: '批准解除否决', en: 'approve veto lift' },
  'org.act.approve:authority': { zh: '批准授权档提升', en: 'approve authority elevation' },
  'org.act.approve:mode': { zh: '批准启用部门治理模式', en: 'approve department governance mode' },
  // 事件类别
  'org.ev.node.completed': { zh: '节点完成', en: 'node completed' },
  'org.ev.node.failed': { zh: '节点失败', en: 'node failed' },
  'org.ev.governance.verdict': { zh: '治理裁决', en: 'verdict' },
  'org.ev.governance.veto': { zh: '否决', en: 'veto' },
  'org.ev.governance.lift': { zh: '解除否决', en: 'veto lifted' },
  'org.ev.authority.changed': { zh: '授权变更', en: 'authority changed' },
  'org.ev.probe.assigned': { zh: '归属变更', en: 'ownership assigned' },
  'org.ev.task.terminal': { zh: '任务终态', en: 'task terminal' },
  'org.ev.budget.exhausted': { zh: '预算用尽', en: 'budget exhausted' },
  'org.ev.drift.detected': { zh: '发现漂移', en: 'drift detected' },
  'org.ev.intent.declared': { zh: '主动上报', en: 'intent declared' },
  'org.ev.approval.requested': { zh: '关键操作待批', en: 'approval requested' },
  'tab.refreshDiscover': { zh: '刷新发现', en: 'Refresh discover' },
  'tab.refreshDiscoverTitle': { zh: '刷新发现：重新拉取 DSH 目录，纳入插件装载后新注册的本地模型', en: 'Refresh discovery: re-read the DSH catalog, including models registered after plugin load' },
  'lc.pol': { zh: '策略库', en: 'Policy library' }, 'lc.polHint': { zh: '模板家族（同指纹多版本）指标驱动灰度：成败/成本/均值质量，降级自动出局', en: 'Template families: metric-driven grayscale, degraded auto-out' },
  'lc.bud': { zh: '预算再平衡', en: 'Budget rebalance' }, 'lc.budHint': { zh: '共享池余额 + 最近台账（终态回收/启动注资/池间转移）', en: 'Shared pool balance + recent ledger' },
  'lc.rt': { zh: '路由权重', en: 'Routing weights' }, 'lc.rtHint': { zh: '样本驱动建议（建议模式不自动突变）', en: 'Sample-driven suggestions (advisory mode)' },
  'lc.cal': { zh: '评价器校准', en: 'Evaluator calibration' }, 'lc.calHint': { zh: '评审 vs 自检/终态冲突样本（前车之鉴注入源）', en: 'Review vs self-check conflicts (calibration evidence)' },
  'lc.snap': { zh: '审计快照', en: 'Audit snapshots' }, 'lc.snapHint': { zh: 'KPI 全局快照（每 5 分钟,保留 200 行——审计时间序列）', en: 'Global KPI snapshots (5-min, 200 rows retained)' },
  'lc.polNone': { zh: '（策略库为空——任务沉淀后出现）', en: '(empty — appears after tasks settle)' }, 'lc.polId': { zh: '策略', en: 'Policy' }, 'lc.polVer': { zh: '版本', en: 'Ver' }, 'lc.polStatus': { zh: '状态', en: 'Status' }, 'lc.polEnabled': { zh: '启用', en: 'Enabled' }, 'lc.polSamples': { zh: '样本', en: 'Samples' }, 'lc.polQ': { zh: '均值质量', en: 'Avg quality' }, 'lc.polCost': { zh: '总成本', en: 'Total cost' }, 'lc.polLast': { zh: '最近', en: 'Last' },
  // 策略状态/启用枚举（此前直接上屏原始英文值，中英混杂且像原始数据）
  'lc.st.active': { zh: '生效', en: 'active' }, 'lc.st.graduated': { zh: '已灰度', en: 'graduated' }, 'lc.st.deprecated': { zh: '已淘汰', en: 'deprecated' }, 'lc.st.candidate': { zh: '候选中', en: 'candidate' },
  'lc.on': { zh: '启用', en: 'on' }, 'lc.off': { zh: '停用', en: 'off' },
  'lc.budRebalance': { zh: '（rebalance={v}）', en: ' (rebalance={v})' },
  'lc.budBal': { zh: '共享池余额', en: 'Shared pool balance' }, 'lc.budEmpty': { zh: '（台账为空——任务结算后自动回收）', en: '(empty ledger — reclaimed after settlement)' },
  'lc.rtApplied': { zh: '已应用', en: 'Applied' }, 'lc.rtSug': { zh: '建议({mode})', en: 'Suggestion({mode})' }, 'lc.rtSamples': { zh: '样本', en: 'samples' },
  'rt.q': { zh: '质量', en: 'Quality' }, 'rt.s': { zh: '成功率', en: 'Success rate' }, 'rt.r': { zh: '风险', en: 'Risk' },
  'rt.c': { zh: '成本', en: 'Cost' }, 'rt.l': { zh: '延迟', en: 'Latency' }, 'rt.f': { zh: '失败率', en: 'Failure rate' },
  'lc.calNone': { zh: '（校准样本为空——评审与自检/终态的冲突样本会自动积累）', en: '(empty — conflicts accumulate automatically)' },
  'lc.snapNone': { zh: '（快照为空——settle 每 5 分钟落一条）', en: '(empty — settled every 5 minutes)' },
  'th.lcAt': { zh: '时间', en: 'At' }, 'th.lcTask': { zh: '任务', en: 'Tasks' }, 'th.lcA': { zh: 'A 调用', en: 'A calls' }, 'th.lcTotal': { zh: '总成本', en: 'Total cost' }, 'th.lcPer': { zh: '每成功任务', en: 'Per successful' }, 'th.lcUpgrade': { zh: '升级率', en: 'Upgrade rate' },
  // 自优化台账 / 评测结果表头（此前硬编码中文，切英文后不跟随）
  'th.tuneTime': { zh: '时间', en: 'Time' }, 'th.tuneParam': { zh: '参数', en: 'Parameter' }, 'th.tuneDelta': { zh: '变更', en: 'Change' }, 'th.tuneConf': { zh: '置信', en: 'Confidence' }, 'th.tuneResult': { zh: '结果', en: 'Result' },
  'th.tuneSuggest': { zh: '建议', en: 'Proposal' }, 'th.tuneWhy': { zh: '依据', en: 'Evidence' },
  // L0 能力表头（原先是渲染函数里的硬编码表头，词条 l0.v/l0.uses/l0.goal 因此长期无人使用）
  'l0.colId': { zh: '能力 ID', en: 'Tool id' }, 'l0.colName': { zh: '能力名', en: 'Tool name' }, 'l0.colVer': { zh: '版本', en: 'Ver' }, 'l0.colUses': { zh: '使用', en: 'Uses' }, 'l0.colActions': { zh: '操作', en: 'Actions' },
  'l0.hint': { zh: 'AI 生成的确定性工具函数：执行时先查后建、运行时积累、版本演进；未验证代码不执行', en: 'AI-generated deterministic tools: check-first, accumulate at runtime, versioned; unverified code never runs' },
  'l0.goalPh': { zh: '目标（如：把 CSV 行列表转换为字段统计）', en: 'Goal (e.g. summarize a CSV table)' },
  'l0.gen': { zh: 'AI 生成', en: 'Generate' }, 'l0.del': { zh: '删除', en: 'Delete' }, 'l0.empty': { zh: '暂无 L0 能力——输入目标由 AI 生成，或 cortex_l0 add 手动添加', en: 'No L0 tools yet — type a goal to generate, or use cortex_l0 add' },
  'l0.disabled': { zh: '已禁用（连续失败）', en: 'disabled (failures)' },
  'l0.summary': { zh: '累计（活动能力 · 使用次数 · 估算节省）', en: 'Total (active · uses · est. saving)' },
  'eval.title': { zh: '评测用例库', en: 'Eval case library' },
  'eval.hint': { zh: '增删/一键评测；缺省用例内置，用户用例优先（相同能力覆盖）；运行后矩阵/模型表显示实测画像', en: 'Add/remove/run; built-in defaults, user cases take precedence; matrix/models show measured profiles after run' },
  'eval.run': { zh: '一键评测（全部活跃模型）', en: 'Run evaluation (all active)' },
  'eval.add': { zh: '添加用例', en: 'Add case' },
  'eval.running': { zh: '评测运行中…（子模型逐例执行，耗时视用例数）', en: 'Evaluation running… (sub-model per case)' },
  'eval.phInput': { zh: '请输入用例输入（input 必填）', en: 'Input required' },
  'eval.resultNone': { zh: '暂无评测结果——点击"一键评测"运行', en: 'No results yet — click "Run evaluation"' },
  'th.cap': { zh: '能力', en: 'Capability' }, 'th.input': { zh: '输入', en: 'Input' }, 'th.actions': { zh: '操作', en: 'Actions' }, 'th.pref': { zh: '偏好模型', en: 'Preferred' }, 'th.delete': { zh: '删除', en: 'Delete' },
  'pref.prompt': { zh: '填写偏好内容：该模型适用于哪些任务（＝能力偏好的一种场景；能力匹配 + 内容覆盖时优先匹配，且**该文案会参与自动选型**——与候选能力画像越贴合越优先；能力不匹配绝不强行指派）', en: 'Preference content: which tasks this model suits (a capability-preference scenario; matched first when capability+content fit, and **this text is used when auto-selecting the sub-model** — the closer a candidate matches the text, the higher it ranks; never overrides capability matching)' },
  'pref.required': { zh: '需填写偏好内容（说明适用场景，便于按内容分配子任务）', en: 'Preference content is required (describe the task scenarios)' },
  'pref.title': { zh: '偏好模型 ★（能力偏好场景，文案参与自动选型）：点击设置偏好内容，再点清除', en: 'Preferred ★ (capability preference; its text is used for auto-selection): click to set content, click again to clear' },
  // 偏好文案解析（一次低成本模型调用 + 缓存）与选型仲裁（主模型，仅"未选到/多个"时）
  'pref.parsed': { zh: '文案解析能力: {caps}（{model} 解析，已缓存；词元近似未选到或有多个时由主模型按文案选定）', en: 'Text → capabilities: {caps} (parsed by {model}, cached; the primary model arbitrates only when lexical matching yields none or several)' },
  'pref.unparsed': { zh: '文案尚未解析（首次选型时由低成本模型解析并缓存）', en: 'Text not parsed yet (a low-cost model parses and caches it on first use)' },
  'pref.stale': { zh: '文案已修改——待重新解析（下次选型自动解析；也可在偏好设置处重新录入）', en: 'Text changed — re-parse pending (parsed automatically on next selection)' },
  // 阶段三：工作流控制 / 全局队列 / 自优化
  'kpi.queue': { zh: '并发队列（在飞/上限）', en: 'Admission queue (in-flight/limit)' },
  'kpi.queueWait': { zh: '队列利用率 · 平均等待', en: 'Queue utilization · avg wait' },
  'ctl.fail': { zh: '控制操作失败', en: 'Control action failed' },
  'tune.title': { zh: '自优化（观测 → 建议 → 应用）', en: 'Self-tuning (observe → propose → apply)' },
  'tune.hint': { zh: '基于已落库事实（KPI/队列/执行画像/学习链样本）给出**有界**调参建议；建议默认只报不改，点“应用”才按置信阈值+上限改动（每次留痕）', en: 'Bounded proposals from recorded evidence; suggestions never mutate until you press Apply (min-confidence + per-run cap, always ledgered)' },
  'tune.none': { zh: '（当前无建议——证据不足或各项指标健康）', en: '(no proposals — not enough evidence or metrics are healthy)' },
  'tune.noneApplied': { zh: '（无）', en: '(none)' },
  'tune.apply': { zh: '应用建议', en: 'Apply proposals' },
  'tune.applied': { zh: '已应用', en: 'Applied' },
  'tune.history': { zh: '台账', en: 'Ledger' },
  // 兜底执行模型（默认不启用）：子模型不可用（无能力匹配模型 / 选定模型被禁用）时的最后一道
  'th.fallback': { zh: '兜底', en: 'Fallback' },
  'fb.title': { zh: '兜底模型', en: 'Fallback model' },
  'fb.primary': { zh: '（主模型）', en: ' (primary model)' },
  'fb.toggleTitle': { zh: '启用/关闭兜底模型（默认不启用）', en: 'Enable/disable fallback model (off by default)' },
  'fb.off': { zh: '未启用——子模型不可用时直接报错（不静默降级）', en: 'Disabled — sub-model unavailability errors out (no silent downgrade)' },
  'fb.on': { zh: '已启用——子模型不可用时用「{model}」执行', en: 'Enabled — falls back to "{model}" when no capable sub-model is available' },
  'fb.broken': { zh: '已启用但兜底模型不可用（未注册/被禁用）——命中时会直接报错', en: 'Enabled but the fallback model is unavailable (unregistered/disabled) — will error out' },
  'fb.set': { zh: '设为兜底模型（点击后启用；缺省＝主模型）', en: 'Set as fallback model (enables it; default = primary model)' },
  'fb.clear': { zh: '当前兜底模型——再次点击改为「主模型」', en: 'Current fallback — click again to use the primary model' },
  'fb.fail': { zh: '兜底模型设置失败', en: 'Failed to update fallback model' },
  'eval.remove': { zh: '删除', en: 'Remove' }, 'eval.builtin': { zh: '内置', en: 'built-in' },
  // 各维度能力评估：评测结果区 + 矩阵维度行
  'mx.dims': { zh: '维度', en: 'dims' },
  'evr.title': { zh: '评测结果', en: 'Evaluation runs' },
  'evr.hint': { zh: '一键评测/对话评测（cortex_evaluate）运行后在此展示：每模型 7 维能力（正确性/完整性/指令遵循/一致性/依据/格式/安全）', en: 'Runs from one-click or agent evaluation: 7-dim capability per model' },
  'evr.none': { zh: '暂无评测结果——点击"一键评测"运行（或对话调用 cortex_evaluate）', en: 'No runs yet — click "Run evaluation" (or call cortex_evaluate)' },
  'evr.time': { zh: '时间', en: 'Time' }, 'evr.origin': { zh: '来源', en: 'Origin' },
  'evr.ui': { zh: '页面', en: 'UI' }, 'evr.agent': { zh: '对话', en: 'Agent' },
  'evr.cases': { zh: '用例', en: 'Cases' }, 'evr.model': { zh: '模型', en: 'Model' },
  'evr.quality': { zh: '质量', en: 'Quality' }, 'evr.sr': { zh: '成功率', en: 'Success rate' },
  'evr.cost': { zh: '成本', en: 'Cost' }, 'evr.latency': { zh: '延迟', en: 'Latency' },
  'evr.dims': { zh: '七维能力', en: '7-dim scores' }, 'evr.value': { zh: '性价比', en: 'Value score' }, 'evr.running': { zh: '评测运行中…', en: 'Evaluation running…' },
  'evr.done': { zh: '评测完成', en: 'Evaluation done' }, 'evr.fail': { zh: '评测失败', en: 'Evaluation failed' },
  'ecCap.auto': { zh: '能力（自动判断）', en: 'Capability (auto-detect)' },
  'eval.inputPh': { zh: '输入（input）— 必填', en: 'Input (required)' }, 'eval.goalPh': { zh: '目标（goal）— 可选', en: 'Goal (optional)' },
  'cap.namePh': { zh: '能力名（如 医学诊断 / 合同审查）', en: 'Capability name (e.g. medical diagnosis / contract review)' },
  'cap.descPh': { zh: '说明（可选）', en: 'Description (optional)' },
  'cap.title': { zh: '能力管理', en: 'Capability registry' },
  'cap.hint': { zh: '追加细分/领域能力（只增不改不删）；对话可用 cortex_capabilities 添加', en: 'Append fine-grained/domain capabilities (add-only); add via cortex_capabilities in chat' },
  'cap.add': { zh: '添加能力', en: 'Add capability' },
  'cap.custom': { zh: '自定义', en: 'custom' }, 'cap.dup': { zh: '已存在（幂等）', en: 'already exists' },
  // 能力中文映射（注册表能力列 / 矩阵表头 / 筛选项共用；未知能力回退英文键名）
  'cap.classification': { zh: '分类', en: 'classification' }, 'cap.structured_extraction': { zh: '结构化提取', en: 'structured extraction' },
  'cap.rewrite': { zh: '改写', en: 'rewrite' }, 'cap.summarization': { zh: '摘要', en: 'summarization' }, 'cap.evaluation': { zh: '评估', en: 'evaluation' },
  'cap.general': { zh: '通用', en: 'general' }, 'cap.extraction': { zh: '提取', en: 'extraction' }, 'cap.document_analysis': { zh: '文档分析', en: 'document analysis' }, 'cap.image_analysis': { zh: '图像分析', en: 'image analysis' }, 'cap.audio_video_analysis': { zh: '音视频理解', en: 'audio/video analysis' },
  'cap.planning': { zh: '规划', en: 'planning' }, 'cap.complex_reasoning': { zh: '复杂推理', en: 'complex reasoning' },
  'cap.conflict_arbitration': { zh: '冲突仲裁', en: 'conflict arbitration' }, 'cap.final_review': { zh: '终审', en: 'final review' },
  'cap.synthesis': { zh: '综合', en: 'synthesis' }, 'cap.all': { zh: '全部', en: 'all' },
  'tab.events': { zh: '时间线', en: 'Timeline' }, 'tab.tasks': { zh: '任务列表', en: 'Tasks' },
 'tl.win': { zh: '当前时间窗口：{range}（与上方趋势图同窗口，事件按该窗口过滤）', en: 'Current window: {range} (same window as the trend chart; events are filtered by it)' },
  'view.tokens': { zh: 'token', en: 'token' }, 'view.cost': { zh: '成本', en: 'Cost' },
  'detail.notfound': { zh: '任务不存在', en: 'Task not found' }, 'detail.title': { zh: '任务详情', en: 'Task detail' },
  'detail.tree': { zh: '任务树', en: 'Task tree' }, 'detail.attempts': { zh: '执行轨迹', en: 'Execution trace' },
  'detail.decisions': { zh: '验收决策', en: 'Review decisions' }, 'detail.none': { zh: '无', en: 'none' },
  // 任务列表筛选/汇总/操作（此前这些字面量不进词表：切英文后筛选条与按钮仍是中文）
  'task.filterAll': { zh: '全部', en: 'All' },
  'task.expand': { zh: '展开', en: 'Expand' }, 'task.collapse': { zh: '收起', en: 'Collapse' },
  'task.searchPh': { zh: '按目标 / 任务 id 搜索', en: 'Search by goal / task id' },
  'task.deptReason': { zh: '任务级部门模式', en: 'task-level department mode' },
  'task.confirmDelete': { zh: '删除任务 {id} 及其节点/执行记录？该操作不可撤销。', en: 'Delete task {id} with its nodes/attempts? This cannot be undone.' },
  'task.deleteFail': { zh: '删除失败：', en: 'Delete failed: ' },
  'task.confirmTerminate': { zh: '终止任务 {id}？将取消在飞调用并摘除排队项（节点保持原状态，可稍后重跑）。', en: 'Terminate task {id}? In-flight calls are cancelled and queued items removed (node states are preserved).' },
  'modelStatus.active': { zh: 'active', en: 'active' }, 'modelStatus.disabled': { zh: 'disabled', en: 'disabled' }, 'modelStatus.inactive': { zh: '不可用', en: 'unavailable' },
  'modelStatus.delTip': { zh: '该模型已从 DSH 设置移除（不可用），点击删除此条目', en: 'Model removed from DSH settings (unavailable); click to delete this entry' },
  'modelStatus.delConfirm': { zh: '确定从注册表删除该已不可用模型条目？', en: 'Delete this unavailable model entry from the registry?' },
  'model.execSamples': { zh: '（{n} 次）', en: ' ({n})' },
  'models.delFail': { zh: '删除失败：', en: 'Delete failed: ' }, 'models.refreshFail': { zh: '刷新失败：', en: 'Refresh failed: ' },
  'dth.node': { zh: '节点', en: 'Node' }, 'dth.depth': { zh: '深度', en: 'Depth' }, 'dth.status': { zh: '状态', en: 'Status' },
  'dth.typeModel': { zh: '类型/模型', en: 'Type/Model' }, 'dth.goal': { zh: '目标', en: 'Goal' }, 'dth.model': { zh: '模型', en: 'Model' },
  'dth.cost': { zh: '成本', en: 'Cost' }, 'dth.latency': { zh: '延迟', en: 'Latency' }, 'dth.failure': { zh: '失败类型', en: 'Failure' },
  'dth.action': { zh: '动作', en: 'Action' }, 'dth.reason': { zh: '原因码', en: 'Reason' }, 'dth.confidence': { zh: '置信度', en: 'Confidence' },
  
  
  
  
  
  
  
  
  
  
  
};
function t(key, v) { const e = I18N[key]; let s = e ? (e[lang] ?? e.zh ?? key) : key; if (v != null) for (const k of Object.keys(v)) s = s.split('{'+k+'}').join(String(v[k])); return s }
// 能力名（中/EN）：未知能力回退原始键名（如评测引入的自定义能力）
function capLabel(c) { return I18N['cap.'+c] ? t('cap.'+c) : c }
const TH_KEYS = [
  ['#events thead th', ['th.time', 'th.kind', 'th.model', 'th.status', 'th.node', 'th.cost']],
  ['#tasks thead th', ['th.task', 'th.status', 'th.goal', 'th.session', 'th.time', 'th.model', 'th.strategy', 'th.cost', 'th.node', 'th.actions']],
  ['#models thead th', ['th.model', 'th.tier', 'th.status', 'th.cap', 'th.price', 'th.p95', 'th.sr', 'th.enabled']]
];
function applyLang() {
  // 分支：禁用中的控件正在执行（刷新发现/生成…）→ 保留请求中文案（如 “…”），不被切语言覆盖；
  // 请求结束 finally 会恢复静态文案。未禁用控件照常翻译。
  document.querySelectorAll('[data-i18n]').forEach((el) => { if (!el.hasAttribute('disabled')) el.textContent = t(el.dataset.i18n) });
  // placeholder / title 不是 textContent，data-i18n 覆盖不到；统一走独立属性（静态控件不再残留中文提示）
  document.querySelectorAll('[data-i18n-ph]').forEach((el) => { el.setAttribute('placeholder', t(el.dataset.i18nPh)) });
  document.querySelectorAll('[data-i18n-title]').forEach((el) => { el.setAttribute('title', t(el.dataset.i18nTitle)) });
  for (const [sel, keys] of TH_KEYS) document.querySelectorAll(sel).forEach((th, i) => { const k = keys[i]; if (k) th.textContent = t(k) });
  // Cortex 页面真实元素：趋势卡标签 / 换算面板 / 表格提示 / 实时状态
  const set = (sel, txt) => { const el = document.querySelector(sel); if (el) el.textContent = txt };
  set('#trend-cost .k', t(tlLabelKey()));
  set('#trend-calls .k', t(tlCallsLabelKey()));
  set('#trend-models .k', lang === 'zh' ? '活跃模型' : 'Active models');
  document.querySelectorAll('#fxPanel .fx-row label').forEach((el, i) => { if (i === 0) el.textContent = t('fx.usd2cny'); if (i === 1) el.textContent = t('fx.cny2usd'); });
  set('#fxClose', lang === 'zh' ? '关闭' : 'Close');
  set('.table-hint', t('table.hint'));
  // 实时状态文案随真实连接态（data-state 由 SSE onopen/onerror 写入）：切语言不能把“已连接”重置成“连接中”
  const liveEl = document.getElementById('live');
  if (liveEl) liveEl.textContent = t(liveEl.dataset.state === 'connected' ? 'live.connected' : liveEl.dataset.state === 'reconnect' ? 'live.reconnect' : 'live.connecting');
  // 探针范围按钮：文本取决于"当前是全量还是本任务视图"，不是固定词条 → 切语言时按当前状态重算
  set('#orgProbeScope', t(orgShowAllProbes ? 'org.onlyTaskProbes' : 'org.showAllProbes'));
  // 模型表价格列表头 / 币种按钮：币种态与语言态是两个独立开关，切语言时也要重算（否则英文界面留中文表头）
  applyCurrencyUI();
  try { fxNoteRefresh() } catch (e) { /* 初始文本回退：切语言时按当前状态重算 */ }
  const lr = document.getElementById('langBtn');
  if (lr) lr.textContent = lang === 'zh' ? 'EN' : '中';
  // 图例/菜单语言化：图表用缓存数据重绘，菜单重选状态刷新
  renderChart(null);
}
// 应用语言（不写 localStorage）：仅用于服务端下发/宿主变更的跟随路径
function applyLangValue(l) {
  lang = l;
  applyLang();
  scheduleRefresh(120);
}
function setLang(l) {
  applyLangValue(l);
  try { localStorage.setItem(LANG_KEY, l) } catch (e) { /* 仅本次会话 */ }
}
// 金额展示：CNY 模式用后端"实际请求时"换算好的历史值（vCny）；未就绪回退 USD 原值；USD 模式恒原值
function money2(v, vCny, digits) {
  if (currency === 'CNY' && vCny != null) return fmtAmt(vCny, digits, '¥');
  return fmtAmt(v, digits, '$');
}
// 切换展示币种：仅改符号与所选字段（数据均为历史值，无实时换算）；切换后刷新重渲染
function applyCurrencyUI() {
  const b = document.getElementById('currencyBtn');
  if (b) b.textContent = currency === 'CNY' ? '¥' : '$';
  const th = document.querySelector('#models thead th:nth-child(5)');
  if (th) th.textContent = currency === 'CNY' ? t('th.priceCny') : t('th.priceUsd');
}
function setCurrency(c) {
  currency = c;
  applyCurrencyUI();
  try { localStorage.setItem(CUR_KEY, c) } catch (e) { /* 仅本次会话生效 */ }
  scheduleRefresh(100);
}
applyCurrencyUI();
document.getElementById('currencyBtn').addEventListener('click', function () {
  setCurrency(currency === 'CNY' ? 'USD' : 'CNY');
});
// ── 汇率换算面板：美元→人民币 / 人民币→美元 双向操作 ──
// 换算只在"接口拿到数据并落库"后进行（rateReady）；未落库前不换算，只提示等待
let fxLast = 'usd'; // 记录最后编辑的输入框（换算方向），对端只读回填，避免互写循环
function fxCalc() {
  const rate = USD_TO_CNY > 0 ? USD_TO_CNY : FX_FALLBACK_RATE;
  const usdEl = document.getElementById('fxUsd'), cnyEl = document.getElementById('fxCny');
  const usdOut = document.getElementById('fxUsdOut'), cnyOut = document.getElementById('fxCnyOut');
  if (!rateReady) {
    usdOut.textContent = t('fx.pending');
    cnyOut.textContent = t('fx.pending');
    return;
  }
  if (fxLast === 'usd') {
    const v = parseFloat(usdEl.value);
    const ok = Number.isFinite(v) && v >= 0;
    usdOut.textContent = ok ? '= ¥' + (v * rate).toFixed(4) : '= ¥-';
    cnyEl.value = ok ? (v * rate).toFixed(4) : '';
    cnyOut.textContent = ok ? '= $' + v.toFixed(4) : '= $-';
  } else {
    const v = parseFloat(cnyEl.value);
    const ok = Number.isFinite(v) && v >= 0;
    cnyOut.textContent = ok ? '= $' + (v / rate).toFixed(4) : '= $-';
    usdEl.value = ok ? (v / rate).toFixed(4) : '';
    usdOut.textContent = ok ? '= ¥' + v.toFixed(4) : '= ¥-';
  }
}
function fxNoteRefresh() {
  const rate = USD_TO_CNY > 0 ? USD_TO_CNY : FX_FALLBACK_RATE;
  const el = document.getElementById('fxNote');
  if (el) el.textContent = rateReady ? t('fx.note', { r: rate.toFixed(4) }) + (RATE_META || '') : t('fx.wait');
  fxCalc();
}
document.getElementById('fxUsd').addEventListener('input', function () { fxLast = 'usd'; fxCalc(); });
document.getElementById('fxCny').addEventListener('input', function () { fxLast = 'cny'; fxCalc(); });
document.getElementById('fxBtn').addEventListener('click', function () { document.getElementById('fxPanel').classList.toggle('hidden'); });
document.getElementById('fxClose').addEventListener('click', function () { document.getElementById('fxPanel').classList.add('hidden'); });
let liveTimer=null;
// ── TAB 切换：每组 tabbar 只控制本组面板（按 data-group 归属，事件委派，无内联转义） ──
// 注意：data-group 在父级 div.tabbar 上，按钮无该属性——选择器必须写 ".tabbar[data-group=…] .tab"；
// 此前误写 "[data-group=…].tab"（属性与类组合到同一元素），按钮永不匹配 → 面板切换但 tab 高亮不变
// 当前激活的分组 1 tab（矩阵/部门的按需加载判定用）
function activeTabId(){ const el=document.querySelector('.tabbar[data-group="g1"] .tab.active'); return el?el.dataset.tab:null }
function switchTab(btn){
  const id=btn.dataset.tab, group=btn.parentElement.dataset.group;
  document.querySelectorAll('.tabbar[data-group="'+group+'"] .tab').forEach(x=>x.classList.toggle('active',x===btn));
  document.querySelectorAll('.tabpanel[data-group="'+group+'"]').forEach(p=>p.classList.toggle('hidden',p.dataset.panel!==id));
  // 切入能力矩阵即刷新（带 30s 节流）——运行后再查看即时可见最新实测
  if(id==='matrix'&&typeof loadMatrix==='function'&&Date.now()-(window._mxLoadAt||0)>30000){window._mxLoadAt=Date.now();loadMatrix()}
  // 切入「部门」即拉取组织视图（带 5s 节流）——模式/探针/授权档/账本/待办为准实时
  if(id==='probe'&&typeof loadOrganization==='function'&&Date.now()-(window._orgLoadAt||0)>5000){window._orgLoadAt=Date.now();loadOrganization()}
  // 切入评测/L0/学习链才加载各自数据（原先 refresh 无条件拉取，隐藏 tab 也发请求）；带节流避免来回切刷爆
  if(id==='eval'&&Date.now()-(window._evalLoadAt||0)>5000){window._evalLoadAt=Date.now();loadEvalCases().then(fillEvalCapOptions);loadCapabilities();loadEvalRuns()}
  if(id==='l0'&&Date.now()-(window._l0LoadAt||0)>5000){window._l0LoadAt=Date.now();loadL0()}
  if(id==='learn'&&Date.now()-(window._learnTabLoadAt||0)>5000){window._learnTabLoadAt=Date.now();loadLearnChain();window._tuneLoadAt=Date.now();loadTune()}
}
document.addEventListener('click',function(ev){
  const btn=ev.target&&ev.target.closest?ev.target.closest('.tab'):null;
  if(!btn)return;
  switchTab(btn);
});
// ── 部门探针与治理（需求 4.15）：组织模式开关 + 探针/责任/授权档/账本/待办 ──
// 数据源 GET /api/organization（全局指标）与 ?dispatch=<taskId>（叠加该任务的就绪待办排序）。
// 界面纪律：不出现框架名与原始 JSON；术语用业务措辞（探针/部门/授权档/主责…）。
let ORG_MODE='standard', orgData=null, orgShowAllProbes=false;
function orgRoleText(role){
  if(!role)return '';
  return String(role).split('/').map(function(x){ return t('org.role.'+x) }).join('/');
}
function orgKV(k,v){ return '<div class="card"><div class="v">'+escapeHtml(String(v))+'</div><div class="k">'+escapeHtml(k)+'</div></div>' }
async function loadOrganization(){
  try{
    const newest = (Array.isArray(allTasks)&&allTasks.length>0)?allTasks[0].id:null;
    const d = await apiStrict('/api/organization'+(newest?('?dispatch='+encodeURIComponent(newest)):''));
    orgData = d; renderOrganization();
  }catch(e){ reportLoadError(e) } // 组织视图不可用：提示错误但保留上次渲染（不阻塞主控制台）
}
function renderOrganization(){
  const d=orgData; if(!d)return;
  // 面板可能处于**任务视角**（?dispatch=task）：d.mode 是该任务的模式；默认值单列（d.defaultMode）
  ORG_MODE=d.defaultMode||d.mode||'standard';
  const sums=document.getElementById('orgSummary');
  if(sums){
    const tt=d.totals||{}, chain=d.chain||{};
    // 概览只列治理/探针计数（模式与人工介入不在此展示——用户口径：模式由模型按任务选择、
    // 需要人回答的问题在对话里问；面板不再重复这两块，避免与对话侧形成第二处"待办入口"）
    sums.innerHTML='<div class="grid">'+[
      orgKV(t('org.kpi.probes'), (d.activeProbeCount||0)+'/'+(d.probeCount||0)),
      orgKV(t('org.kpi.assigned'), t('org.kpi.assignedV',{a:tt.assigned||0,u:tt.unassigned||0})),
      orgKV(t('org.kpi.verdicts'), (tt.passes||0)+' / '+(tt.reviews||0)+' / '+(tt.vetoes||0)),
      orgKV(t('org.kpi.blocked'), tt.blocked||0),
      // 阶段二：待批关键操作与待办意图（0 也显示——让人确认"确实没有待处理"）
      orgKV(t('org.pending'), tt.approvalsPending||0),
      orgKV(t('org.todo'), tt.intentsOpen||0),
      orgKV(t('org.ledger'), (chain.total||0)+' · '+(chain.ok===false?t('org.chainBad'):t('org.chainOk')))
    ].join('')+'</div>';
  }
  const pt=document.getElementById('orgProbes');
  if(pt){
    const all=(d.probes||[]);
    // 按任务筛选（用户口径）：探针由"任务所需能力/类型/领域"决定，一次任务不必用到全部探针。
    // 默认只列**本次任务实际归属到的探针**（inTask），其余折叠；点「显示全部探针」展开（管辖命中者标 dim 提示）。
    const scoped=all.filter(function(p){ return p.inTask===true });
    const shown=(orgShowAllProbes||scoped.length===0)?all:scoped;
    const rows=[];
    rows.push('<tr><th>'+t('org.tbl.probe')+'</th><th>'+t('org.tbl.aspect')+'</th><th>'+t('org.tbl.nodes')+'</th><th>'+t('org.tbl.doneFail')+'</th><th>'+t('org.tbl.quality')+'</th><th>'+t('org.tbl.cost')+'</th><th>'+t('org.roi')+'</th><th>'+t('org.budget')+'</th><th>'+t('org.tbl.vetoes')+'</th><th>'+t('org.tbl.authCap')+'</th></tr>');
    for(const p of shown){
      const b=p.budget;
      const caps=((p.scope&&p.scope.capabilities)||[]).join('/');
      rows.push('<tr'+(p.inTask===false?' class="dim"':'')+'><td>'+escapeHtml(p.name)+' <span class="dim">'+escapeHtml(p.probeId)+'</span>'+(p.status==='active'?'':' <span class="warn">'+escapeHtml(t('org.probeOff'))+'</span>')+(p.inTask===false&&p.scopeHit?' <span class="dim">'+escapeHtml(t('org.probeScopeHit'))+'</span>':'')+'</td>'
        +'<td title="'+escapeHtml(caps)+'">'+escapeHtml(String(p.aspect||'').slice(0,18))+'</td>'
        +'<td>'+p.nodes+'</td><td>'+p.completed+' / '+p.failed+'</td>'
        +'<td>'+(p.quality==null?'-':p.quality)+'</td><td class="mono">'+money2(p.cost)+'</td>'
        +'<td>'+(p.roi==null?'-':p.roi)+'</td>'
        +'<td>'+(b&&b.limit!=null?(money2(b.spent)+' / '+money2(b.limit)+(b.exhausted?' <span class="warn">'+escapeHtml(t('org.budgetExhausted'))+'</span>':'')):'-')+'</td>'
        +'<td>'+(p.vetoes||0)+'</td><td>'+escapeHtml(p.maxAuthority)+(p.canVeto?' '+escapeHtml(t('org.canVeto')):'')+(p.forceGate2?' '+escapeHtml(t('org.forceGate2')):'')+'</td></tr>');
    }
    if(!orgShowAllProbes&&scoped.length>0&&all.length>scoped.length){
      const others=all.length-scoped.length;
      rows.push('<tr><td colspan="10" class="dim">'+escapeHtml(t('org.otherProbes',{n:scoped.length,names:scoped.map(function(p){return p.name}).join(lang==='zh'?'、':', '),rest:others}))+'</td></tr>');
    }
    pt.innerHTML=rows.join('');
  }
  const mt=document.getElementById('orgMatrix');
  if(mt&&Array.isArray(d.matrix)){
    const probes=(d.probes||[]).map(function(p){return {id:p.probeId,name:p.name}});
    const head='<tr><th>'+t('org.tbl.act')+'</th>'+probes.map(function(p){return '<th>'+escapeHtml(p.name)+'</th>'}).join('')+'</tr>';
    const body=d.matrix.map(function(row){
      return '<tr><td>'+escapeHtml(row.name)+'</td>'+probes.map(function(p){
        const r=row.roles[p.id]; return '<td>'+(r?escapeHtml(orgRoleText(r)):'<span class="dim">-</span>')+'</td>';
      }).join('')+'</tr>';
    }).join('');
    mt.innerHTML=head+body;
  }
  const at=document.getElementById('orgAuthority');
  if(at){
    const rows=['<tr><th>'+t('org.tbl.probe')+'</th><th>'+t('org.tbl.model')+'</th><th>'+t('org.tbl.level')+'</th><th>'+t('org.tbl.arf')+'</th><th>'+t('org.tbl.streak')+'</th><th>'+t('org.tbl.samples')+'</th><th>'+t('org.tbl.ceiling')+'</th><th>'+t('org.tbl.changed')+'</th></tr>'];
    for(const a of (d.authority||[])){
      rows.push('<tr><td>'+escapeHtml(a.probeName)+'</td><td class="mono">'+escapeHtml(a.modelId||t('org.modelDefault'))+'</td>'
        +'<td>'+escapeHtml(a.level)+' '+escapeHtml(a.levelLabel||'')+'</td>'
        +'<td>'+(a.arf==null?'-':a.arf)+'</td><td>'+(a.streak||0)+'</td><td>'+(a.samples||0)+'</td>'
        +'<td>'+escapeHtml(a.ceiling)+'</td><td class="dim">'+escapeHtml(a.updatedAt?tsText(a.updatedAt):'-')+'</td></tr>');
    }
    at.innerHTML=rows.join('');
  }
  const lg=document.getElementById('orgLedger');
  if(lg){
    const rows=(d.ledger||[]);
    lg.innerHTML = rows.length===0 ? '<div class="dim">'+escapeHtml(t('org.ledgerNone'))+'</div>'
      : '<table class="mx-table"><tbody>'+rows.map(function(g){
          const verdict=g.verdict?(' · '+t('org.v.'+g.verdict)):'';
          return '<tr><td class="dim">'+escapeHtml(tsText(g.at))+'</td>'
            +'<td>'+escapeHtml(t('org.k.'+(g.kind||'verdict')))+verdict+'</td>'
            +'<td>'+escapeHtml(g.nodeId||'-')+'</td><td>'+escapeHtml(g.probeId||'-')+'</td>'
            +'<td>'+escapeHtml(String(g.detail||((g.reasons&&g.reasons[0]&&(g.reasons[0].detail||g.reasons[0].code))||'')).slice(0,120))+'</td></tr>'
        }).join('')+'</tbody></table>';
  }
  const dp=document.getElementById('orgDispatch');
  if(dp){
    const dis=d.dispatch;
    if(d.dispatchError) dp.innerHTML='<div class="dim">'+escapeHtml(d.dispatchError)+'</div>';
    else if(!dis||(dis.order||[]).length===0) dp.innerHTML='<div class="dim">'+escapeHtml(t('org.noTask'))+'</div>';
    else dp.innerHTML='<table class="mx-table"><tbody>'
      +'<tr><th>'+t('org.tbl.node')+'</th><th>'+t('org.tbl.probe')+'</th><th>'+t('org.tbl.importance')+'</th><th>'+t('org.tbl.priority')+'</th><th>'+t('org.tbl.score')+'</th><th>'+t('org.roi')+'</th></tr>'
      +dis.order.slice(0,30).map(function(o){
        return '<tr><td class="mono">'+escapeHtml(o.nodeId)+'</td><td>'+escapeHtml(o.probeId||t('org.unassigned'))+'</td>'
          +'<td>'+(o.important?t('org.important'):t('org.minor'))+' / '+(o.urgent?t('org.urgent'):t('org.notUrgent'))+'</td>'
          +'<td>'+escapeHtml(o.moscow)+'</td><td>'+o.score+'</td><td>'+escapeHtml(o.roi==null?'-':String(o.roi))+'</td></tr>';
      }).join('')
      +(dis.ranking||[]).map(function(x){ return '<tr><td colspan="6" class="dim">'+escapeHtml(t('org.deptLine',{probe:x.probeId||t('org.unassigned'),count:x.count,must:x.must})+(x.roi==null?'':t('org.roiMeanSuffix',{roi:x.roi})))+'</td></tr>' }).join('')
      +'</table>';
  }
  renderOrgIntents();
  renderOrgRoi();
}
// 待办与待批（阶段二）：同一份开放意图数据按动作分流——approve:* 为待批关键操作（需"批准"按钮），
// 其余为订阅派生的待办（认领 / 完成）。按钮回写 /api/organization（POST），成功后立即重拉组织视图。
function orgActionText(a){
  const key='org.act.'+String(a||'');
  return I18N[key]?t(key):String(a||'-');
}
function orgEventText(k){
  const key='org.ev.'+String(k||'');
  return I18N[key]?t(key):String(k||'-');
}
function renderOrgIntents(){
  const el=document.getElementById('orgIntents'); const d=orgData; if(!el||!d)return;
  const pend=d.intents||null;
  if(!pend){ el.innerHTML='<div class="dim">'+escapeHtml(t('org.noIntents'))+'</div>'; return; }
  const approvals=Array.isArray(d.approvals)?d.approvals:[];
  // 待办列表 = 开放视图里**非待批**的部分（与会话面板同一契约：needsApproval 分流，不再靠前缀猜）
  const todos=(pend.views||[]).filter(function(v){ return v.needsApproval!==true });
  if(approvals.length===0&&todos.length===0){ el.innerHTML='<div class="dim">'+escapeHtml(t('org.noIntents'))+'</div>'; return; }
  const rows=[];
  if(approvals.length>0){
    rows.push('<tr><th colspan="5">'+escapeHtml(t('org.count',{label:t('org.pending'),n:approvals.length}))+'</th></tr>');
    for(const r of approvals){
      rows.push('<tr><td>'+escapeHtml(r.priority||'P1')+'</td>'
        +'<td>'+escapeHtml(r.probeName||r.probeId||'-')+'</td>'
        +'<td>'+escapeHtml(orgActionText(r.action))+'</td>'
        +'<td class="dim">'+escapeHtml(String(r.reason||'').slice(0,120))+'</td>'
        +'<td><button class="orgAct" data-intent="'+escapeHtml(r.id)+'" data-op="approve">'+escapeHtml(t('org.approve'))+'</button></td></tr>');
    }
  }
  if(todos.length>0){
    rows.push('<tr><th colspan="5">'+escapeHtml(t('org.count',{label:t('org.todo'),n:todos.length}))+'</th></tr>');
    for(const r of todos){
      rows.push('<tr><td>'+escapeHtml(r.priority||'P3')+'</td>'
        +'<td>'+escapeHtml(r.probeName||r.probeId||'-')+'</td>'
        +'<td>'+escapeHtml(orgActionText(r.action))+' <span class="dim">'+escapeHtml(orgEventText(r.eventKind))+'</span></td>'
        +'<td class="dim mono">'+escapeHtml([r.taskId,r.nodeId].filter(Boolean).join(' / ')||'-')+'</td>'
        +'<td><button class="orgAct" data-intent="'+escapeHtml(r.id)+'" data-op="intent-ack">'+escapeHtml(t('org.ack'))+'</button> '
        +'<button class="orgAct" data-intent="'+escapeHtml(r.id)+'" data-op="intent-resolve">'+escapeHtml(t('org.done'))+'</button></td></tr>');
    }
  }
  el.innerHTML='<table class="mx-table"><tbody>'+rows.join('')+'</tbody></table>';
}
// 部门回报率（阶段二 ROI 口径）：探针均值 + 节点排名（价值 × 成功率 ÷ 成本；无成本样本不臆造排名）
function renderOrgRoi(){
  const el=document.getElementById('orgRoi'); const d=orgData; if(!el||!d)return;
  const probes=(d.probes||[]).filter(function(p){ return p.roi!=null });
  const order=(d.dispatch&&d.dispatch.order)||[];
  const ranked=order.filter(function(o){ return o.roi!=null }).slice(0,20);
  const parts=[];
  if(probes.length>0) parts.push('<div class="mx-bar"><div class="dim">'+escapeHtml(t('org.roiCompound',{a:t('org.roi'),b:t('org.roiDeptMean')}))+'</div></div>'
    +'<table class="mx-table"><tbody><tr><th>'+escapeHtml(t('org.tbl.probe'))+'</th><th>'+escapeHtml(t('org.roi'))+'</th><th>'+escapeHtml(t('org.budget'))+'</th></tr>'
    +probes.map(function(p){
      const b=p.budget;
      return '<tr><td>'+escapeHtml(p.name)+'</td><td>'+p.roi+'</td><td>'+(b&&b.limit!=null?(money2(b.spent)+' / '+money2(b.limit)+(b.exhausted?' <span class="warn">'+escapeHtml(t('org.budgetExhausted'))+'</span>':'')):'-')+'</td></tr>';
    }).join('')+'</tbody></table>');
  if(ranked.length>0) parts.push('<table class="mx-table"><tbody><tr><th>'+escapeHtml(t('org.tbl.node'))+'</th><th>'+escapeHtml(t('org.tbl.probe'))+'</th><th>'+escapeHtml(t('org.roi'))+'</th><th>'+escapeHtml(t('org.tbl.value'))+'</th><th>'+escapeHtml(t('org.tbl.sr'))+'</th><th>'+escapeHtml(t('org.tbl.cost'))+'</th></tr>'
    +ranked.map(function(o){
      return '<tr><td class="mono">'+escapeHtml(o.nodeId)+'</td><td>'+escapeHtml(o.probeId||t('org.unassigned'))+'</td><td>'+o.roi+'</td><td>'+o.value+'</td><td>'+o.successRate+'</td><td class="mono">'+money2(o.cost)+'</td></tr>';
    }).join('')+'</tbody></table>');
  el.innerHTML=parts.length>0?parts.join(''):'<div class="dim">'+escapeHtml(t('org.roiNone'))+'</div>';
}
async function orgIntentAction(id,action){
  try{
    // apiStrict 对 HTTP 4xx/业务 ok:false 抛错——旧 api() 仍 resolve，失败会被静默当成功并刷新页面。
    await apiStrict('/api/organization',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:action,id:id,by:'console'})});
    await loadOrganization();
  }catch(e){ alert(t('org.intentFail')+': '+(e&&e.message?e.message:String(e))); }
}
async function orgApprove(id){
  try{
    await apiStrict('/api/organization',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'approve',id:id,by:'console'})});
    toast(t('org.approveOk'), true); await loadOrganization(); scheduleRefresh(600);
  }catch(e){ alert(t('org.approveFail')+': '+(e&&e.message?e.message:String(e))); }
}
// 组织模式切换已下线，也不再显示全局默认值（本轮）：模式是**任务属性**，由主模型在 cortex_start 按任务选择，
// 中途改判走 cortex_probe action:"mode" {task_id}（CLI /cortex org mode <mode> [task_id]）。
// 控制台只展示**每个任务自己的**模式标注——避免"点一下就把所有任务的行为改了"的全局副作用，
// 也避免把全局默认值误读成"当前任务在用什么模式"。
// 探针范围切换（按任务筛选 ↔ 全部）：只重渲染，不重新拉取
document.getElementById('orgProbeScope').addEventListener('click',function(){
  orgShowAllProbes=!orgShowAllProbes;
  this.textContent=t(orgShowAllProbes?'org.onlyTaskProbes':'org.showAllProbes');
  renderOrganization();
});
// 待办/待批按钮走事件委派（与全站一致：无内联转义陷阱）——data-op 决定批准还是认领/完成
document.getElementById('orgIntents').addEventListener('click',function(e){
  const b=e.target&&e.target.closest?e.target.closest('button.orgAct'):null;
  if(!b)return;
  const id=b.getAttribute('data-intent'), op=b.getAttribute('data-op');
  if(!id||!op)return;
  if(op==='approve')orgApprove(id); else orgIntentAction(id,op);
});
// 人工介入面板已下线（用户口径）：控制台不再重复展示待人回答的问题——这类问题由引擎在对话里唤起、
// 由主模型用提问工具问用户（也可经 /cortex gate interactions 或 cortex_probe interactions 查看）。
// ── 能力矩阵：模型 × 能力 × 基准 四维对比（质量/成功率/成本/延迟）──
// 指标/能力/模型均支持多选（chips 面板：点击 toggle；空 = 全部）；基准下拉指定；
// 数据来自 /api/matrix（评测闭环实测回写）。**点选状态持久化**（localStorage）：切换 tab/刷新不丢失。
let matrixMetrics=new Set(['quality']), matrixCaps=new Set(), matrixModels=new Set(), matrixBase='', mxData=null, mxRegOrder=true;
const MX_METRICS=['quality','sr','cost','latency'];
const MX_STATE_KEY='cortex-mx-state';
function loadMxState(){
  try {
    const s=JSON.parse(localStorage.getItem(MX_STATE_KEY)||'{}')||{};
    if(Array.isArray(s.metrics)&&s.metrics.length>0)matrixMetrics=new Set(s.metrics.filter(m=>MX_METRICS.includes(m)));
    if(Array.isArray(s.caps))matrixCaps=new Set(s.caps);
    if(Array.isArray(s.models))matrixModels=new Set(s.models);
    if(typeof s.base==='string')matrixBase=s.base;
  } catch(e){/* 损坏/隐私模式：默认状态 */ }
}
function saveMxState(){
  try { localStorage.setItem(MX_STATE_KEY, JSON.stringify({
    metrics:[...matrixMetrics], caps:[...matrixCaps], models:[...matrixModels], base:matrixBase
  })) } catch(e){/* 仅本次会话 */ }
}
loadMxState(); // 恢复上次点选状态（指标/能力/模型/基准）
function matrixMetric(){ return [...matrixMetrics][0] || 'quality' } // 排序用第一个选中指标
// chips 面板渲染（能力/模型多选：点击 toggle；全不选 = 全部）
function renderMxChips(){
  if(!mxData)return;
  const capWrap=document.getElementById('mxChips');
  if(capWrap){
    capWrap.innerHTML=mxData.capabilities.map(c=>'<button class="mx-chip'+(matrixCaps.has(c)?' on':'')+'" data-mxchip="cap:'+escapeHtml(c)+'">'+escapeHtml(capLabel(c))+'</button>').join('')
      +'<span class="mx-omni">'+(matrixCaps.size===0?escapeHtml(t('mx.allCaps')):'')+'</span>';
  }
  const mWrap=document.getElementById('mxModelChips');
  if(mWrap){
    mWrap.innerHTML=mxData.models.map(m=>'<button class="mx-chip'+(matrixModels.has(m.id)?' on':'')+'" data-mxchip="model:'+escapeHtml(m.id)+'">'+escapeHtml(m.id)+'</button>').join('')
      +'<span class="mx-omni">'+(matrixModels.size===0?escapeHtml(t('mx.allModels')):'')+'</span>';
  }
}
// 指标值提取（未测试验证的能力不显示分值）——
// 质量=仅实测 EMA（qualityByCap[cap]；无实测 → null）；成功率=cap_profile 实测聚合，
// 无能力级实测时仅当"整体实测"（执行反馈 __exec__ 或评测回写 baselineSuccessRate）才回退整体值；
// 成本=输入+输出单价均值（$/1K，元数据）；延迟=实测均值（无则 P95，元数据）
function mxValue(m,cap,metric){
  if(metric==='quality') return m.qualityByCap?.[cap] ?? null;
  if(metric==='sr') return m.successRateByCap?.[cap] ?? ((m.measured && (m.measured.includes('__exec__') || m.baselineSuccessRate !== undefined)) ? m.successRate : null);
  if(metric==='cost') return (m.price&&m.price.inputPer1k!=null)?(m.price.inputPer1k+m.price.outputPer1k)/2:null;
  if(metric==='latency') return m.avgLatencyMs ?? m.latencyP95Ms;
  return null;
}
function mxFmt(metric,v){
  if(v==null||!Number.isFinite(v))return null;
  if(metric==='cost')return '$'+(v<0.001?v.toFixed(6):v.toFixed(4));
  if(metric==='latency')return Math.round(v)+'ms';
  return v.toFixed(2);
}
// 基准取值：best → 每能力最优（质量/成功率取大、成本/延迟取小）；指定模型 → 该模型该能力值；
// 未实际调用成功的模型不参与基准（静态 benchmark 无实测数据）
function mxBaseline(metric,cap,rows){
  if(matrixBase){
    const b=rows.find(r=>r.id===matrixBase);
    if(b&&b.hasCall)return {v:mxValue(b,cap,metric),label:b.id};
  }
  let best=null;
  for(const r of rows){
    if(!r.hasCall)continue;
    const v=mxValue(r,cap,metric);
    if(v==null||!Number.isFinite(v))continue;
    if(best==null||((metric==='quality'||metric==='sr')?v>best.v:v<best.v))best={v,label:'best'};
  }
  return best||{v:null,label:'best'};
}
function renderMatrix(){
  const wrap=document.getElementById('mxWrap');
  if(!mxData||!mxData.models.length){wrap.innerHTML='<div class="table-hint">'+t('mx.empty')+'</div>';return}
  // 能力多选：选中集合非空才过滤（空 = 全部能力）；模型多选同理
  const caps=(matrixCaps.size>0?[...matrixCaps]:mxData.capabilities.slice()).filter(c=>mxData.capabilities.includes(c));
  let rows=mxData.models.slice();
  if(matrixModels.size>0)rows=rows.filter(r=>matrixModels.has(r.id));
  const metrics=MX_METRICS.filter(m=>matrixMetrics.has(m));
  const primary=metrics[0]||'quality';
  // 排序：按第一个选中指标（质量/成功率降序、成本/延迟升序），优秀模型在前；点击模型表头回退注册表顺序
  if(!mxRegOrder){
    const dir=(primary==='quality'||primary==='sr')?-1:1;
    rows.sort((a,b)=>{
      const va=mxValue(a,caps[0],primary),vb=mxValue(b,caps[0],primary);
      return (va==null)-(vb==null)||((va!=null&&vb!=null)&&(va-vb)*dir);
    });
  }
  const th=(c)=>'<th><button class="mx-hint-sort" data-capsort="'+escapeHtml(c)+'">'+escapeHtml(capLabel(c))+'</button></th>';
  // 单元格：选中指标逐个渲染 mini 行（指标简称 + 值 + 相对基准差值）；未调用模型整格显示 -
  const mcell=(r,c,m)=>{
    const bs=mxBaseline(m,c,rows);
    const v=mxValue(r,c,m), bv=bs.v;
    const isSelfBaseline = !!(matrixBase && r.id === matrixBase);
    let cls='', delta='', ttl=r.id+' · '+c+' · '+t('mx.'+m)+' '+mxFmt(m,v);
    if(bv!=null&&Number.isFinite(bv)){
      const d=v-bv;
      if(isSelfBaseline){delta='<span class="mx-delta mx-self">100%</span>';ttl+=' · '+escapeHtml(t('mx.baseSelf'))}
      else{
        const pct=(m==='cost'||m==='latency')&&bv!==0?(d/bv*100):null;
        delta=pct!=null?'<span class="mx-delta">'+(d>0?'+':'')+pct.toFixed(0)+'%</span>':'';
        ttl+=' · base '+mxFmt(m,bv)+(d>0?' (+':' (')+mxFmt(m,d)+')';
      }
      cls=(m==='quality'||m==='sr')?(v>=bv?'mx-good':'mx-bad'):(v<=bv?'mx-good':'mx-bad');
    } else { delta=''; ttl+=' · '+escapeHtml(t('mx.noBase')); cls='' }
    return '<div class="mx-mrow '+cls+'" title="'+escapeHtml(ttl)+'"><span class="mx-mlab" style="color:'+mxMetricColor(m)+'">'+escapeHtml(t('mx.short.'+m))+'</span><span class="mx-mval">'+mxFmt(m,v)+delta+'</span></div>';
  };
  // 七维顺序（与/API 画像键一致，渲染稳定）
  const DIM_ORDER=['correctness','completeness','instruction_following','consistency','groundedness','format_validity','safety'];
  const cell=(r,c)=>{
    if(!r.hasCall)return '<td title="'+escapeHtml(r.id+' · '+c+' · '+t('mx.notCalled'))+'"><span class="mx-cell mx-null">-</span></td>';
    // 每个选中指标一行；无该指标数据时该行灰显
    const metricRows=metrics.map(m=>{
      const v=mxValue(r,c,m);
      if(v==null||!Number.isFinite(v))return '<div class="mx-mrow mx-null" title="'+escapeHtml(t('mx.noData'))+'"><span class="mx-mlab" style="color:'+mxMetricColor(m)+'">'+escapeHtml(t('mx.short.'+m))+'</span><span class="mx-mval">-</span></div>';
      return mcell(r,c,m);
    }).join('');
    // 各维度能力评估行：该模型该能力 7 维实测（悬停 title 展示完整维度键值）
    const dims=r.dimsByCap?.[c];
    let dimsRow='';
    if(dims&&Object.keys(dims).length){
      const flat=DIM_ORDER.filter(d=>Number.isFinite(Number(dims[d]))).map(d=>dims[d].toFixed(2)).join('/');
      dimsRow='<div class="mx-mrow mx-dimrow" title="'+escapeHtml(capLabel(c)+' · '+JSON.stringify(dims))+'"><span class="mx-mlab" style="color:#54e0ff">'+escapeHtml(t('mx.dims'))+'</span><span class="mx-mval">'+escapeHtml(flat)+'</span></div>';
    }
    return '<td>'+metricRows+dimsRow+'</td>';
  };
  const head='<tr><th class="mx-hint-sort" style="text-align:left">'+t('mx.rowModel')+'<button class="mx-hint-sort" data-capsort="__order__">⇅</button></th>'+caps.map(th).join('')+'</tr>';
  const body=rows.map(r=>'<tr'+(matrixBase&&r.id===matrixBase&&r.hasCall?' class="mx-baseline-row"':'')+'><td class="mx-model">'+escapeHtml(r.id)+' <span class="mx-tier">['+escapeHtml(r.tier||'-')+(r.status==='active'?'':' '+escapeHtml(r.status))+']</span>'+(r.hasCall?'':'<span class="mx-badge">'+escapeHtml(t('mx.notCalled'))+'</span>')+'</td>'+caps.map(c=>cell(r,c)).join('')+'</tr>').join('');
  wrap.innerHTML='<table class="mx-table"><thead>'+head+'</thead><tbody>'+body+'</tbody></table>';
}
// 指标色（mini 行标签）：质量青、成功率绿、成本金、延迟紫——与图例/直觉一致便于区分
function mxMetricColor(m){return m==='quality'?'#54e0ff':m==='sr'?'#7ee787':m==='cost'?'#ffd766':'#b18ae8'}
// 加载矩阵数据：填充筛选下拉（保留当前选择），重渲染
function loadMatrix(){
  apiStrict('/api/matrix').then((d)=>{
    if(!d||!d.models)return;
    mxData=d;
    // 基准下拉（美化 select）填充并恢复持久化值
    const bs=document.getElementById('mxBase');
    if(bs){
      const prev=bs.value;
      bs.innerHTML='<option value="">'+escapeHtml(t('mx.baselineBest'))+'</option>'+d.models.map(m=>'<option value="'+escapeHtml(m.id)+'">'+escapeHtml(m.id)+'</option>').join('');
      if(prev&&[...bs.options].some(o=>o.value===prev))bs.value=prev;
      else if(matrixBase&&[...bs.options].some(o=>o.value===matrixBase))bs.value=matrixBase;
    }
    renderMxChips(); // 能力/模型 chips 面板（恢复持久化选中）
    document.querySelectorAll('#mx-views .cv').forEach(x=>x.classList.toggle('active',matrixMetrics.has(x.dataset.metric)));
    renderMatrix();
  }).catch(()=>{const w=document.getElementById('mxWrap');if(w)w.innerHTML='<div class="table-hint">'+t('mx.loadFail')+'</div>'});
}
// 能力矩阵重置：确认 → 清除评测回写恢复静态基准 → 重新拉取矩阵（提示需重评测）
document.getElementById('mxReset').addEventListener('click',function(){
  if(!window.confirm(t('mx.resetConfirm')))return;
  api('/api/matrix/reset',{method:'POST'}).then((d)=>{
    const w=document.getElementById('mxWrap');
    if(w)w.innerHTML='<div class="table-hint">'+escapeHtml(d.ok?t('mx.resetDone'):(d.error||t('mx.resetFail')))+'</div>';
    loadMatrix(); // 重置后重新拉取（静态基准数据）
  }).catch(()=>{const w=document.getElementById('mxWrap');if(w)w.innerHTML='<div class="table-hint">'+escapeHtml(t('mx.resetFail'))+'</div>'});
});
// 指标切换（事件委派：.cv[data-metric] 多选 toggle——至少保留一个）；能力/模型/基准筛选 change；表头排序点击
document.addEventListener('click',function(ev){
  const b=ev.target&&ev.target.closest?ev.target.closest('[data-metric]'):null;
  if(b&&MX_METRICS.includes(b.dataset.metric)){
    const m=b.dataset.metric;
    if(matrixMetrics.has(m)){ if(matrixMetrics.size>1) matrixMetrics.delete(m) } // 至少保留一个选中
    else matrixMetrics.add(m);
    mxRegOrder=false;
    b.classList.toggle('active',matrixMetrics.has(m));
    saveMxState(); // 指标点选持久化（切 tab/刷新不丢）
    renderMatrix();return;
  }
  const s=ev.target&&ev.target.closest?ev.target.closest('[data-capsort]'):null;
  if(s){
    if(s.dataset.capsort==='__order__'){mxRegOrder=true}
    else {
      // 表头点击 = 切换单一能力筛选（原实现两个分支相同，永远只能选中、无法取消）；再点同一列表头回到全部
      const cap=s.dataset.capsort;
      matrixCaps = (matrixCaps.size===1 && matrixCaps.has(cap)) ? new Set() : new Set([cap]);
      mxRegOrder=true;
      saveMxState();
    }
    renderMxChips();renderMatrix();
  }
  // chips 多选（能力/模型：点击 toggle，空=全部）
  const ch=ev.target&&ev.target.closest?ev.target.closest('[data-mxchip]'):null;
  if(ch){
    const [kind,v]=ch.dataset.mxchip.split(':');
    if(kind==='cap'){
      if(matrixCaps.has(v))matrixCaps.delete(v);else matrixCaps.add(v);
      mxRegOrder=true;
    }else if(kind==='model'){
      if(matrixModels.has(v))matrixModels.delete(v);else matrixModels.add(v);
      mxRegOrder=true;
    }
    saveMxState();
    renderMxChips();renderMatrix();
    return;
  }
});
// 基准（美化 select）change
document.getElementById('mxBase').addEventListener('change',function(){
  matrixBase=this.value;
  saveMxState();
  renderMatrix();
});
// ── 评测中心：用例库增删 + 一键评测（页面管理；运行经 cortex_evaluate 回写实测画像） ──
// 数据源：/api/eval-cases（list=用户+内置默认合并；add/remove=用户集持久化）
function loadEvalCases(){
  return apiStrict('/api/eval-cases').then((d)=>{
    if(!d||!d.cases)return;
    const tbody=document.querySelector('#evalCases tbody');
    const userIds=new Set((d.userCases||[]).map(c=>c.id));
    // 内容完整展示（不再 slice 截断）：长文本 CSS 省略 + title 悬停全文；列宽自适应
    tbody.innerHTML=d.cases.map(c=>{
      const goal=String(c.goal??''), input=String(c.input??''), cap=(c.capability||['general']).map(capLabel).join('/');
      return '<tr>'+
        '<td class="ev-cap">'+escapeHtml(cap)+'</td>'+
        '<td class="ev-cell" title="'+escapeHtml(goal)+'">'+escapeHtml(goal||'-')+'</td>'+
        '<td class="ev-cell" title="'+escapeHtml(input)+'">'+escapeHtml(input||'-')+'</td>'+
        '<td>'+(userIds.has(c.id)&&c.id
          ? '<button class="ec-del" data-id="'+escapeHtml(c.id)+'">'+escapeHtml(t('eval.remove'))+'</button>'
          : '<span class="mx-null">'+escapeHtml(t('eval.builtin'))+'</span>')+'</td></tr>';
    }).join('');
  }).catch(reportLoadError);
}
// 能力下拉选项（与矩阵共用能力标签——capLabel 中文显示）；从 /api/matrix 拉能力全集（独立于矩阵 tab 是否加载）
function fillEvalCapOptions(){
  const d=document.getElementById('ecCap');
  if(!d)return;
  apiStrict('/api/matrix').then((m)=>{
    const caps=[...new Set((m?.capabilities||[]).concat(['general']))];
    d.innerHTML='<option value="">'+escapeHtml(t('ecCap.auto'))+'</option>'+caps.map(c=>'<option value="'+escapeHtml(c)+'">'+escapeHtml(capLabel(c))+'</option>').join('');
  }).catch(reportLoadError);
}
document.getElementById('ecAdd').addEventListener('click',function(){
  const input=document.getElementById('ecInput').value.trim();
  const goal=document.getElementById('ecGoal').value.trim();
  const cap=document.getElementById('ecCap').value;
  if(!input){document.getElementById('evalResult').textContent=t('eval.phInput');return}
  // 分支：能力选“自动判断”时不发送 capability/task_type——旧实现固定传 ['general']/general，
  // evalCasesApi 因此认为能力已显式指定，inferCaseCapability 永远不会被调用（页面自动判断形同虚设）。
  api('/api/eval-cases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'add',input,goal,...(cap?{capability:[cap],task_type:caplessType(cap)}:{})})}).then((d)=>{
    if(d&&d.ok){document.getElementById('ecInput').value='';document.getElementById('ecGoal').value='';loadEvalCases()}
    else{window.alert((d&&d.error)||t('evr.fail'))}
  }).catch((e)=>{window.alert((e&&e.message)||t('evr.fail'))});
});
// 删除（事件委派）
document.addEventListener('click',function(ev){
  const b=ev.target&&ev.target.closest?ev.target.closest('.ec-del'):null;
  if(!b)return;
  api('/api/eval-cases',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'remove',id:b.dataset.id})}).then((d)=>{
    if(d&&d.ok===false){window.alert(d.error||t('evr.fail'));return}
    loadEvalCases();
  }).catch((e)=>{window.alert((e&&e.message)||t('evr.fail'))});
});
// ── 一键评测（真实运行，落地）──
// POST /api/evaluate 后台启动 → 轮询 /api/evaluate/status（运行中进度）→ 完成/失败刷新评测结果表；
// 评测结果（含 agent 侧运行）统一由 /api/evaluations 返回（evaluations.jsonl，最近 20 条倒序）。
let evalPollTimer=null;
function loadEvalRuns(){
  return apiStrict('/api/evaluations').then((d)=>{
    if(!d||!d.runs)return;
    const tbody=document.querySelector('#evalRuns tbody');
    if(!tbody)return;
    const runs=d.runs||[];
    if(runs.length===0){tbody.innerHTML='<tr><td colspan="10" class="mx-null">'+escapeHtml(t('evr.none'))+'</td></tr>';return}
    const dimTxt=(md)=>{const v=md&&md.dims;if(!v||typeof v!=='object')return '-';const keys=['correctness','completeness','instruction_following','consistency','groundedness','format_validity','safety'];return keys.map(k=>Number.isFinite(Number(v[k]))?Number(v[k]).toFixed(2):'-').join('/')};
    tbody.innerHTML=runs.flatMap((run)=>{
      const time=tsText(run.at||Date.now());
      const src=run.origin==='ui'?t('evr.ui'):t('evr.agent');
      const models=run.models||[];
      const n=run.cases??'-';
      return models.map((m)=>'<tr>'+
        '<td class="evr-t">'+escapeHtml(time)+'</td>'+
        '<td>'+escapeHtml(src)+'</td>'+
        '<td>'+escapeHtml(String(n))+'</td>'+
        '<td>'+escapeHtml(m.modelId||'-')+' <span class="mx-tier">['+escapeHtml(m.tier||'-')+']</span></td>'+
        '<td>'+escapeHtml(Number.isFinite(m.avgQuality)?m.avgQuality.toFixed(3):'-')+'</td>'+
        '<td>'+escapeHtml(Number.isFinite(m.successRate)?(m.successRate*100).toFixed(0)+'%':'-')+'</td>'+
        '<td class="mono">'+(Number.isFinite(m.avgCost)?'$'+(m.avgCost<0.001?m.avgCost.toFixed(6):m.avgCost.toFixed(4)):'-')+'</td>'+
        '<td>'+escapeHtml(Number.isFinite(m.avgLatencyMs)?Math.round(m.avgLatencyMs)+'ms':'-')+'</td>'+
        '<td class="evr-dims" title="'+escapeHtml(m.dims&&typeof m.dims==='object'?JSON.stringify(m.dims):'')+'">'+escapeHtml(dimTxt(m))+'</td>'+
        // 性价比（D2）：valueScore=(质量×成功率)/成本；★=Pareto 前沿（非支配解）
        '<td>'+escapeHtml(Number.isFinite(m.valueScore)?Number(m.valueScore).toFixed(4):'-')+(Number.isFinite(m.valueScore)&&run.pareto&&run.pareto.includes(m.modelId)?' ★':'')+'</td>'+
        '</tr>');
    }).join('');
  }).catch(reportLoadError);
}
// ── 学习链面板：策略库/预算再平衡/路由权重/评价器校准/审计快照（后端端点已存在，纯前端闭合） ──
function loadLearnChain(){
  // 策略库：模板家族（同指纹多版本）——id/version/status/enabled/指标
  apiStrict('/api/policies').then((d)=>{
    const el=document.querySelector('#learnPolicies tbody');if(!el)return;
    const ps=(d&&d.policies)||[];
    if(ps.length===0){el.innerHTML='<tr><td class="mx-null">'+escapeHtml(t('lc.polNone'))+'</td></tr>';return}
    const m=(p)=>{const mc=p.metrics||{};return '<td>'+escapeHtml((mc.samples??0))+'</td><td>'+escapeHtml((mc.avgQuality??'-'))+'</td><td class="mono">'+(typeof mc.totalCost==='number'?'$'+mc.totalCost.toFixed(4):'-')+'</td><td>'+escapeHtml(mc.lastAt?tsText(mc.lastAt):'-')+'</td>'};
    // 状态/启用走枚举词表（原文是原始英文值直接上屏，中文界面里显得像未翻译的数据）
    el.innerHTML=ps.map((p)=>'<tr><td>'+escapeHtml(p.id)+'</td><td>v'+escapeHtml(String(p.version??'-'))+'</td><td>'+escapeHtml(enumText('lc.st.',p.status))+'</td><td>'+escapeHtml(p.enabled===false?t('lc.off'):t('lc.on'))+'</td>'+m(p)+'</tr>').join('');
  }).catch(reportLoadError);
  // 预算再平衡：共享池余额 + 最近台账
  apiStrict('/api/budget').then((d)=>{
    const el=document.getElementById('learnBudget');if(!el)return;
    const trs=(d&&d.transfers)||[];
    const head='<b>'+escapeHtml(t('lc.budBal'))+': $'+(Number(d&&d.shared||0).toFixed(4))+'</b>'+escapeHtml(t('lc.budRebalance',{v:String(d&&d.config&&d.config.rebalance!=null?d.config.rebalance:'-')}));
    if(trs.length===0){el.innerHTML=head+'<br>'+escapeHtml(t('lc.budEmpty'));return}
    el.innerHTML=head+'<div class="mx-wrap">'+trs.map((x)=>'<span class="mx-chip">['+escapeHtml(String(x.kind??''))+'] '+escapeHtml(String(x.from??''))+'→'+escapeHtml(String(x.to??''))+' $'+escapeHtml(Number(x.amount??0).toFixed(4))+'</span>').join('')+'</div>';
  }).catch(reportLoadError);
  // 路由权重：已应用权重 + 建议增量
  // 权重是六个英文键（q/s/r/c/l/f）——**界面按业务维度中文渲染**（此前直接 JSON.stringify，
  // 面板里出现原始 JSON 串，违背"界面不出现原始 JSON"的纪律）
  // 维度名走 i18n（原实现写死中文 → 英文界面残留中文）；键名与权重对象一致
  const RT_DIM = { q: 'rt.q', s: 'rt.s', r: 'rt.r', c: 'rt.c', l: 'rt.l', f: 'rt.f' }
  const rtNum = (x) => (typeof x === 'number' && Number.isFinite(x) ? (Math.round(x * 100) / 100) : null)
  const rtText = (w) => {
    if (!w || typeof w !== 'object') return null
    const parts = Object.entries(RT_DIM)
      .map(([k, key]) => ({ zh: t(key), val: rtNum(w[k]) }))
      .filter((x) => x.val != null)
      .map((x) => x.zh + ' ' + x.val)
    return parts.length > 0 ? parts.join(' · ') : null
  }
  apiStrict('/api/routing').then((d)=>{
    const el=document.getElementById('learnRouting');if(!el)return;
    const app=d&&d.applied?rtText(d.applied):null;
    const sugRow=d&&d.suggestion&&d.suggestion.weights?rtText(d.suggestion.weights):null;
    const sug = sugRow != null ? sugRow : (d&&d.suggestion&&d.suggestion.reason?String(d.suggestion.reason):'-');
    el.innerHTML='<div><b>'+escapeHtml(t('lc.rtApplied'))+':</b> '+escapeHtml(app||'-')+(d&&d.appliedAt?' <span class="mx-omni">('+escapeHtml(String(d.appliedAt))+')</span>':'')+'</div>'+
      '<div><b>'+escapeHtml(t('lc.rtSug',{mode:d&&d.mode||'-'}))+':</b> '+escapeHtml(sug)+'</div>'+
      '<div class="mx-omni">'+escapeHtml(String((d&&d.samples)??0))+' '+escapeHtml(t('lc.rtSamples'))+(Array.isArray(d&&d.audit)&&d.audit.length?(' · audit '+d.audit.length):'')+'</div>';
  }).catch(reportLoadError);
  // 评价器校准：最近冲突样本
  api('/api/watchdog/calibration').then((d)=>{
    const el=document.getElementById('learnCalibration');if(!el)return;
    const ss=(d&&d.samples)||[];
    if(ss.length===0){el.textContent=t('lc.calNone');return}
    el.innerHTML='<div class="mx-wrap">'+ss.slice(0,20).map((s)=>'<span class="mx-chip title">'+escapeHtml(String(s.kind??'?'))+'/'+escapeHtml(String(s.taskType??'-'))+'/'+escapeHtml(String(s.modelId??'-'))+'</span>').join('')+'</div>';
  }).catch(reportLoadError);
  // 审计快照：kpi.jsonl 最近 50 条
  apiStrict('/api/kpi-snapshots').then((d)=>{
    const el=document.querySelector('#learnSnapshots tbody');if(!el)return;
    const ss=(d&&d.snapshots)||[];
    if(ss.length===0){el.innerHTML='<tr><td class="mx-null">'+escapeHtml(t('lc.snapNone'))+'</td></tr>';return}
    el.innerHTML=ss.slice(0,12).map((s)=>{
      const ts=s.at?tsText(s.at):'';
      const c=s.cost||{};
      const m=s.models||{};
      return '<tr><td>'+escapeHtml(ts)+'</td><td>'+escapeHtml(String(s.tasks&&s.tasks.completed!=null?s.tasks.completed+'/'+s.tasks.total:'-'))+'</td><td>'+escapeHtml(String(s.aCalls??'-'))+'</td><td class="mono">$'+escapeHtml(Number(c.total??0).toFixed(4))+'</td><td class="mono">$'+(Number.isFinite(Number(s.perSuccessful))?escapeHtml(Number(s.perSuccessful).toFixed(4)):'-')+'</td><td>'+escapeHtml(String(m.upgradeRate??'-'))+'</td></tr>';
    }).join('');
  }).catch(reportLoadError);
}
// ── 自优化闭环（阶段三）：GET 只读建议（dryRun，不写台账）；"应用建议"POST 走护栏（置信阈值+单次上限） ──
function renderTune(d){
  const el=document.getElementById('learnTune');if(!el)return;
  if(d&&d.history){ // 台账视图
    const rows=d.history||[];
    if(rows.length===0){el.innerHTML='<div class="dim">'+escapeHtml(t('tune.none'))+'</div>';return}
    el.innerHTML='<table class="mx-table"><tbody><tr><th>'+escapeHtml(t('th.tuneTime'))+'</th><th>'+escapeHtml(t('th.tuneParam'))+'</th><th>'+escapeHtml(t('th.tuneDelta'))+'</th><th>'+escapeHtml(t('th.tuneConf'))+'</th><th>'+escapeHtml(t('th.tuneResult'))+'</th></tr>'
      +rows.map(r=>'<tr><td class="dim">'+escapeHtml(tsText(r.at))+'</td><td class="mono">'+escapeHtml(String(r.param||''))+'</td>'
        +'<td>'+escapeHtml(String(r.from))+' → '+escapeHtml(String(r.to))+'</td><td>'+(r.confidence!=null?Math.round(r.confidence*100)+'%':'-')+'</td>'
        +'<td>'+(r.applied?'<span class="ok">'+escapeHtml(t('tune.applied'))+'</span>':'<span class="dim">'+escapeHtml(String(r.reason||''))+'</span>')+'</td></tr>').join('')
      +'</tbody></table>';
    return;
  }
  const props=(d&&d.proposals)||[];
  if(props.length===0){el.innerHTML='<div class="dim">'+escapeHtml(t('tune.none'))+'</div>';return}
  el.innerHTML='<table class="mx-table"><tbody><tr><th>'+escapeHtml(t('th.tuneParam'))+'</th><th>'+escapeHtml(t('th.tuneSuggest'))+'</th><th>'+escapeHtml(t('th.tuneConf'))+'</th><th>'+escapeHtml(t('th.tuneWhy'))+'</th></tr>'
    +props.slice(0,12).map(p=>'<tr><td class="mono">'+escapeHtml(String(p.param))+'</td>'
      +'<td>'+escapeHtml(String(p.from))+' → '+escapeHtml(String(p.to))+'</td>'
      +'<td>'+(p.confidence!=null?Math.round(p.confidence*100)+'%':'-')+'</td>'
      +'<td class="dim">'+escapeHtml(String(p.why||''))+'</td></tr>').join('')
    +'</tbody></table>';
}
function loadTune(){ apiStrict('/api/tune').then(renderTune).catch(reportLoadError) }
document.getElementById('tuneApply').addEventListener('click',async function(){
  if(!window.confirm(t('tune.hint')))return;
  try{ const r=await apiStrict('/api/tune',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'apply'})});
    window.alert(t('tune.applied')+': '+((r.applied||[]).map(a=>a.param+'='+a.to).join('、')||t('tune.noneApplied'))); loadTune();
  }catch(e){ window.alert(t('ctl.fail')+': '+(e&&e.message?e.message:String(e))) }
});
document.getElementById('tuneHistory').addEventListener('click',async function(){
  try{ const r=await api('/api/tune',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'history'})}); renderTune(r); }
  catch(e){ window.alert(t('ctl.fail')+': '+(e&&e.message?e.message:String(e))) }
});
// 评测状态轮询：running → 进度；done → 刷结果表/矩阵；error → 显式报错（不静默）
function pollEvalStatus(){
  if(evalPollTimer){clearTimeout(evalPollTimer);evalPollTimer=null}
  const r=document.getElementById('evalResult');
  api('/api/evaluate/status').then((d)=>{
    if(!r)return;
    if(d&&d.phase==='running'){
      const p=(d.progress&&d.progress.done!=null)?(' ('+d.progress.done+'/'+(d.progress.total||'?')+')'):'';
      r.textContent=t('eval.running')+p;
      evalPollTimer=setTimeout(pollEvalStatus,2500);
    }else if(d&&d.phase==='done'){r.textContent=t('evr.done');loadEvalRuns();loadMatrix();try{fillEvalCapOptions()}catch(e){} /* 评测完成→矩阵/能力选项立即刷新 */}
    else if(d&&d.phase==='error'){r.textContent=t('evr.fail')+': '+(d.error||'');}
  }).catch(()=>{ /* 状态接口不可用：保持当前提示（不误报完成） */ });
}
document.getElementById('evalRun').addEventListener('click',function(){
  const r=document.getElementById('evalResult');
  api('/api/evaluate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({use_saved:true})}).then((d)=>{
    if(d&&d.ok){r.textContent=t('evr.running');pollEvalStatus()}
    else{r.textContent=d&&d.error?String(d.error):'error'} // textContent 不解析 HTML：不能再 escapeHtml（会显示 &amp;/&lt; 字面量）
  }).catch((e)=>{r.textContent='error: '+String(e)});
});
function caplessType(cap){return cap||'general'}
// ── 能力管理（只增不改不删）：目录渲染 + 添加（页面/对话共用数据源） ──
function loadCapabilities(){
  return apiStrict('/api/capabilities').then((d)=>{
    if(!d||!d.capabilities)return;
    const wrap=document.getElementById('capList');
    if(!wrap)return;
    const customSet=new Set((d.custom||[]).map(c=>c.name));
    wrap.innerHTML=d.capabilities.map(c=>{
      const isCustom=customSet.has(c);
      const meta=(d.custom||[]).find(x=>x.name===c);
      return '<span class="cap-chip'+(isCustom?' cap-chip-custom':'')+'" title="'+escapeHtml((isCustom?(meta?.description||t('cap.custom')):t('eval.builtin')))+'">'+escapeHtml(capLabel(c))+(isCustom?' <b class="cap-badge-c">'+escapeHtml(t('cap.custom'))+'</b>':' '+escapeHtml(t('eval.builtin')))+'</span>';
    }).join('');
  }).catch(reportLoadError);
}
document.getElementById('capAdd').addEventListener('click',function(){
  const name=document.getElementById('capName').value.trim();
  const desc=document.getElementById('capDesc').value.trim();
  if(!name)return;
  api('/api/capabilities',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name,description:desc})}).then(()=>{
    document.getElementById('capName').value='';document.getElementById('capDesc').value='';
    loadCapabilities().then(()=>{fillEvalCapOptions();loadEvalCases()});
  });
});
// ── L0 能力库：AI 生成/积累——执行时先查后建；列表 + 删除 + 生成 ──
function loadL0(){
  return apiStrict('/api/l0').then((d)=>{
    if(!d||!d.capabilities)return;
    const wrap=document.getElementById('l0List');
    if(!wrap)return;
    if(d.capabilities.length===0){wrap.innerHTML='<div class="dim" style="padding:8px">'+escapeHtml(t('l0.empty'))+'</div>';return}
    const s=d.summary||{};
    // 表头走 t()（此处是动态生成的表格，data-i18n 属性不会被 applyLang 二次扫描——
    // 原实现残留的 l0.v/l0.uses 词条因此长期是死词条，切语言也不跟随）
    wrap.innerHTML='<table class="mx-table"><thead><tr><th>'+escapeHtml(t('l0.colId'))+'</th><th>'+escapeHtml(t('l0.colName'))+'</th><th>'+escapeHtml(t('l0.colVer'))+'</th><th>'+escapeHtml(t('l0.colUses'))+'</th><th>'+escapeHtml(t('l0.colActions'))+'</th></tr></thead><tbody>'+
      d.capabilities.map(c=>'<tr><td class="mono">'+escapeHtml(c.id)+'</td><td>'+escapeHtml(String(c.name||''))+(c.disabled?' <span class="dim">['+escapeHtml(t('l0.disabled'))+']</span>':'')+'</td><td>v'+(c.version||1)+'</td><td>'+escapeHtml(String(c.uses||0))+'</td><td><button class="l0-del" data-id="'+escapeHtml(c.id)+'">'+escapeHtml(t('l0.del'))+'</button></td></tr>').join('')+
      '</tbody></table>'+(s.uses? '<div class="dim" style="padding:6px 0">'+escapeHtml(t('l0.summary'))+' '+s.capabilities+' · '+s.uses+' · $'+s.savedCost+'</div>':'');
    wrap.querySelectorAll('.l0-del').forEach(btn=>btn.addEventListener('click',()=>{
      api('/api/l0',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:btn.dataset.id})}).then((d)=>{
        if(d&&d.ok===false){window.alert(d.error||t('evr.fail'));return}
        loadL0();
      }).catch((e)=>{window.alert((e&&e.message)||t('evr.fail'))});
    }));
  }).catch(reportLoadError);
}
document.getElementById('l0Gen')&&document.getElementById('l0Gen').addEventListener('click',function(){
  const goal=document.getElementById('l0Goal').value.trim();
  if(!goal)return;
  this.disabled=true;this.textContent='…';
  api('/api/l0',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'generate',goal})}).then((d)=>{
    document.getElementById('l0Goal').value='';
    if(d&&d.capability){alert(t('l0.gen')+' ✓ '+d.capability.id+' v'+d.capability.version)}
    else if(d&&d.error){alert(d.error)}
    loadL0();
  }).catch((e)=>{window.alert((e&&e.message)||t('evr.fail'))}).finally(()=>{this.disabled=false;this.textContent=t('l0.gen')});
});
// 首屏只加载当前 g1 tab（默认 trend）的数据；eval/l0/learn 首次切入由 switchTab 加载。
// 原实现首屏无条件拉 eval/l0/learn（含 /api/routing 回归计算），用户未打开这些 tab 也要算。
const initialTab = activeTabId();
if (initialTab === 'eval') {
  window._evalLoadAt = Date.now(); loadEvalCases().then(fillEvalCapOptions); loadCapabilities(); loadEvalRuns();
}
if (initialTab === 'l0') { window._l0LoadAt = Date.now(); loadCapabilities(); loadL0(); }
if (initialTab === 'learn') { window._learnTabLoadAt = Date.now(); loadLearnChain(); }
document.querySelector('#evalResult') && (document.querySelector('#evalResult').textContent=t('eval.resultNone'));

// ── 昼夜主题：右上角按钮切换，html[data-theme] 驱动 CSS 变量；localStorage 持久化 ──
const THEME_KEY='cortex-theme';
function applyTheme(t){
  document.documentElement.setAttribute('data-theme',t);
  const b=document.getElementById('themeBtn');
  if(b)b.textContent=t==='light'?'🌙':'☀️';
  try{localStorage.setItem(THEME_KEY,t)}catch(e){/* 隐私模式禁用存储：仅本次会话生效 */}
}
(function(){let t='dark';try{t=localStorage.getItem(THEME_KEY)||'dark'}catch(e){}applyTheme(t==='light'?'light':'dark')})();
document.getElementById('themeBtn').addEventListener('click',function(){
  applyTheme(document.documentElement.getAttribute('data-theme')==='light'?'dark':'light');
});
async function api(p,opt){const r=await fetch(p,opt);return r.json()}
// 分支：加载类 GET 的 HTTP 错误/业务 ok:false 必须抛出，才能被 reportLoadError 统一提示；
// 旧 api() 只看 r.json()，400 的 {ok:false,error} 会 resolve 后被 load* 的早退静默吞掉。
async function apiStrict(p,opt){
  const r=await fetch(p,opt)
  let d=null
  try{ d=await r.json() }catch{ d=null }
  if(!r.ok) throw new Error((d&&d.error)||('HTTP '+r.status))
  if(d&&d.ok===false) throw new Error(d.error||'request failed')
  return d
}
function scheduleRefresh(ms){clearTimeout(liveTimer);liveTimer=setTimeout(refresh,ms||400)}
// ── SVG 趋势图：token 视图（主模型线 + 各子模型堆叠柱 + 成本虚线）/ 成本视图（成本线 + 调用柱 + token 淡线） ──
// 子模型柱色板：刻意避开主模型青线(#54e0ff)与成本金线(#ffd766)，且相邻色相高对比（绿/紫红/橙/洋红/青绿/棕）
const TOK_PALETTE = ['#7ee787', '#b18ae8', '#f0883e', '#f07e9e', '#88e0d0', '#d7b56c', '#9ad9ff', '#c9a3f5'];
let chartView = 'tokens';
try { chartView = localStorage.getItem('cortex-chart-view') || 'tokens' } catch (e) { /* 默认 token 视图 */ }
// 初始按持久化视图同步按钮 active（HTML 硬编码 cv-tokens 为 active——存储为 cost 时按钮高亮错位）
try {
  const cvB = document.querySelector('#chart-views .cv[data-view="' + chartView + '"]');
  if (cvB) document.querySelectorAll('#chart-views .cv').forEach((x) => x.classList.toggle('active', x === cvB));
} catch (e) { /* 仅展示态，不影响渲染 */ }
let lastPoints = [];
function renderChart(points){
  if(points) lastPoints = points;
  const el=document.getElementById('chart');
  if(!lastPoints||!lastPoints.length){el.innerHTML='<div class="dim">'+t('chart.noData')+'</div>';return}
  const points_ = lastPoints;
  const W=900,H=230,pad=44;
  const showCost = chartView === 'cost'; // 视图切换：突出成本（粗金线+调用柱）或 token（多系列）
  const cnyOk = currency==='CNY' && points_.some(p=>p.costCny!=null);
  const costOf=(p)=>cnyOk?p.costCny:p.cost;
  const models=[...new Set(points_.flatMap(p=>Object.keys(p.modelTokens||{})))];
  _mxOrder=models; // 同步模型顺序缓存（浮层色点与图例/柱一致）
  const colorOf=(m)=>TOK_PALETTE[models.indexOf(m)%TOK_PALETTE.length];
  const maxTok=Math.max.apply(null,points_.map(p=>Math.max(p.aTokens||0,Object.values(p.modelTokens||{}).reduce((s,v)=>s+v,0))).concat([1]));
  const maxCost=Math.max.apply(null,points_.map(p=>costOf(p)).concat([0.000001]));
  const maxCalls=Math.max.apply(null,points_.map(p=>p.calls).concat([1]));
  const x=(i)=>pad+(W-pad*2)*i/Math.max(1,points_.length-1);
  const yT=(v)=>H-pad-(H-pad*2)*(v/maxTok);
  const yC=(v)=>H-pad-(H-pad*2)*(v/maxCost);
  const yK=(v)=>H-pad-(H-pad*2)*(v/maxCalls);
  const bw=Math.max(5,Math.min(16,(W-pad*2)/points_.length*0.55));
  // token 柱（子模型堆叠）；成本视图下淡化（opacity 0.35）
  const bars=points_.map((p,i)=>{
    let acc=0, s='';
    for(const m of models){
      const v=p.modelTokens?.[m]||0;
      if(v<=0)continue;
      s+='<rect x="'+(x(i)-bw/2)+'" y="'+yT(acc+v).toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+Math.max(1,yT(acc)-yT(acc+v)).toFixed(1)+'" fill="'+colorOf(m)+'" opacity="'+(showCost?'0.25':'0.85')+'"><title>'+p.hour+' '+m+'：'+fmtTokens(v)+' tokens</title></rect>';
      acc+=v;
    }
    if(acc>0)s+='<rect x="'+(x(i)-bw/2)+'" y="'+yT(acc).toFixed(1)+'" width="'+bw.toFixed(1)+'" height="2" fill="#9aa4ad"><title>'+p.hour+' '+t('chart.subTokens')+' '+fmtTokens(acc)+' · '+t('chart.callsTitle')+' '+p.calls+'</title></rect>';
    return s;
  }).join('');
  // 成本视图：调用柱（灰）+ 成本粗金线；token 视图：token 线 + 成本虚线
  const callBars = showCost ? points_.map((p,i)=>'<rect x="'+(x(i)-bw/2)+'" y="'+yK(p.calls).toFixed(1)+'" width="'+bw.toFixed(1)+'" height="'+Math.max(1,H-pad-yK(p.calls)).toFixed(1)+'" class="bar"><title>'+p.hour+' '+t('chart.callsTitle')+' '+p.calls+'</title></rect>').join('') : '';
  // 主模型 token 线 + 数据点（hover 归属：圆点 + title；成本视图淡化）
  const lineA=points_.map((p,i)=>x(i).toFixed(1)+','+yT(p.aTokens||0).toFixed(1)).join(' ');
  const dotsA=points_.map((p,i)=>'<circle class="dot-hit" cx="'+x(i).toFixed(1)+'" cy="'+yT(p.aTokens||0).toFixed(1)+'" r="6"><title>'+p.hour+' · '+t('chart.aTokens')+' '+fmtTokens(p.aTokens||0)+'</title></circle><circle class="dot" cx="'+x(i).toFixed(1)+'" cy="'+yT(p.aTokens||0).toFixed(1)+'" r="2.6"'+(p.aTokens>0?'':' opacity="0.25"')+'><title>'+p.hour+' · '+t('chart.aTokens')+' '+fmtTokens(p.aTokens||0)+'</title></circle>').join('');
  // 成本金线 + 数据点（成本视图显示）
  const lineC=points_.map((p,i)=>x(i).toFixed(1)+','+yC(costOf(p)).toFixed(1)).join(' ');
  const dotsC=points_.map((p,i)=>'<circle class="dot-hit" cx="'+x(i).toFixed(1)+'" cy="'+yC(costOf(p)).toFixed(1)+'" r="6"><title>'+p.hour+' · '+t('chart.cost')+' '+fmtAmt(costOf(p),6,cnyOk?'¥':'$')+'</title></circle><circle class="dot-c" cx="'+x(i).toFixed(1)+'" cy="'+yC(costOf(p)).toFixed(1)+'" r="2.6" opacity="0.9"><title>'+p.hour+' · '+t('chart.cost')+' '+fmtAmt(costOf(p),6,cnyOk?'¥':'$')+'</title></circle>').join('');
  // 各子模型柱加命中圆（hover 归属：模型名 + 量；同色系小圆贴柱顶）
  const dotsB=showCost?'':points_.map((p,i)=>models.map((m)=>{
    const v=p.modelTokens?.[m]||0; if(v<=0)return '';
    const acc=Object.entries(p.modelTokens||{}).filter(([mm])=>mm!==m).reduce((s,[,vv])=>s+vv,0);
    return '<circle class="dot-hit" cx="'+x(i).toFixed(1)+'" cy="'+yT(acc+v).toFixed(1)+'" r="6"><title>'+p.hour+' · '+escapeHtml(m)+' '+fmtTokens(v)+' tokens</title></circle>';
  }).join('')).join('');
  // x 轴标签随桶粒度切换：天桶（30d/全部）显示 MM-DD，小时桶显示 HH——否则长跨度 x 轴全是 ":00"
  const xLabelOf=(h)=>h.length===10 ? h.slice(5) : h.slice(11);
  const labels=points_.filter((_,i)=>i%Math.max(1,Math.floor(points_.length/6))===0).map(p=>'<text x="'+x(points_.indexOf(p))+'" y="'+(H-10)+'" class="lbl" text-anchor="middle">'+xLabelOf(p.hour)+'</text>').join('');
  // 图例：token 视图仅 token 系列；成本视图显示成本/调用（成本标签与线不混入 token 视图）
  const legend='<div class="chart-legend">'+
    (showCost
      ? '<span class="lg sw"><i style="background:#ffd766"></i>'+t('chart.cost')+' '+(cnyOk?'¥':'$')+'</span><span class="lg"><i class="dash"></i>'+t('chart.calls')+'</span><span class="lg sw"><i style="background:#54e0ff"></i>'+t('chart.aTokens')+'</span>'
      : '<span class="lg sw"><i style="background:#54e0ff"></i>'+t('chart.aTokens')+'</span>'
      + models.map(m=>'<span class="lg sw"><i style="background:'+colorOf(m)+'"></i>'+escapeHtml(m)+'</span>').join(''))+'</div>';
  // 拟态容器内的读数辅助：① 四档水平网格（读数基准）② 线下渐变面积（量级趋势一眼可见）；
  // 都在同一 SVG 内生成，主题只影响 CSS 变量，不改绘图逻辑
  const gridLines=[0.25,0.5,0.75,1].map(f=>'<line class="gl" x1="'+pad+'" x2="'+(W-pad)+'" y1="'+(H-pad-(H-pad*2)*f).toFixed(1)+'" y2="'+(H-pad-(H-pad*2)*f).toFixed(1)+'"/>').join('');
  const defs='<defs><linearGradient id="gArea" x1="0" y1="0" x2="0" y2="1">'+
    '<stop offset="0%" stop-color="#54e0ff" stop-opacity="0.30"/><stop offset="100%" stop-color="#54e0ff" stop-opacity="0"/>'+
    '</linearGradient><linearGradient id="gCost" x1="0" y1="0" x2="0" y2="1">'+
    '<stop offset="0%" stop-color="#ffd766" stop-opacity="0.28"/><stop offset="100%" stop-color="#ffd766" stop-opacity="0"/>'+
    '</linearGradient></defs>';
  const areaOf=(line,grad)=>'<path d="M '+pad+','+(H-pad)+' L '+line.split(' ').join(' L ')+' L '+(W-pad)+','+(H-pad)+' Z" fill="url(#'+grad+')"/>';
  el.innerHTML='<div class="chart-box">'+legend+'<div class="chart-tip hidden" id="chartTip"></div><svg viewBox="0 0 '+W+' '+H+'" style="width:100%;height:auto">'+
    defs+gridLines+
    '<line x1="'+pad+'" y1="'+(H-pad)+'" x2="'+(W-pad)+'" y2="'+(H-pad)+'" class="axis"/>'+
    '<line id="vref" class="vref" y1="'+pad+'" y2="'+(H-pad)+'" style="display:none"/>'+
    '<text x="'+pad+'" y="16" class="lbl">'+t('chart.tokAxis')+'</text>'+
    (showCost?'<text x="'+(W-pad)+'" y="16" class="lbl" text-anchor="end">'+t('chart.cost')+' '+fmtAmt(maxCost,6,cnyOk?'¥':'$')+'（'+(lang==='zh'?'右轴':'right axis')+'）</text>':'')+
    callBars+bars+(showCost?areaOf(lineC,'gCost'):areaOf(lineA,'gArea'))+dotsB+dotsA+(showCost?dotsC:'')+
    '<polyline points="'+lineA+'" class="pline"'+(showCost?' opacity="0.5"':'')+'><title>'+t('chart.aTokens')+'</title></polyline>'+
    (showCost?'<polyline points="'+lineC+'" class="pline-c" style="stroke-width:3.2"><title>'+t('chart.cost')+' '+(cnyOk?'¥':'$')+'</title></polyline>':'')+labels+
    '</svg><div class="dim" style="font-size:11px;margin-top:4px">'+t('chart.hoverHint')+'</div></div>';
  document.getElementById('trend-cost').firstElementChild.textContent=fmtAmt(points_.reduce((s,p)=>s+costOf(p),0),undefined,cnyOk?'¥':'$');
  document.getElementById('trend-calls').firstElementChild.textContent=points_.reduce((s,p)=>s+p.calls,0);
  document.getElementById('trend-models').firstElementChild.textContent=(optionsModelSet||0);
  // 卡片迷你趋势线（拟态图表的一部分）：与主图同源 lastPoints，零额外请求、随范围即时切换。
  // 为什么做：卡片只有累计数字，看不出"在涨还是在跌"；sparkline 让时间维度下沉到卡片一级。
  const sparkOf=(getter,color)=>{
    const vals=points_.map((p)=>{ const v=Number(getter(p)); return Number.isFinite(v)?v:0 });
    const mx=Math.max.apply(null,vals.concat([1e-9]));
    const w=120,h=24,step=w/Math.max(1,vals.length-1);
    const pts=vals.map((v,i)=>(i*step).toFixed(1)+','+(h-2-(h-4)*(v/mx)).toFixed(1)).join(' ');
    return '<svg viewBox="0 0 '+w+' '+h+'" preserveAspectRatio="none" aria-hidden="true"><polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="1.6"/></svg>';
  };
  const sparkBoxes=[
    ['trend-cost',sparkOf((p)=>costOf(p),'#ffd766')],
    ['trend-calls',sparkOf((p)=>p.calls,'#54e0ff')],
    ['trend-models',sparkOf((p)=>Object.keys(p.modelTokens||{}).length,'#7ee787')]
  ];
  for(const pair of sparkBoxes){
    const card=document.getElementById(pair[0]); if(!card) continue;
    let box=card.querySelector('.spark-box');
    if(!box){ box=document.createElement('div'); box.className='spark-box'; card.appendChild(box) }
    box.innerHTML=pair[1];
  }
}
// ── 趋势图鼠标交互：十字参考线 + 信息浮层（指示鼠标所在小时的各系列归属与数值） ──
// 事件委派到 #chart（SVG 每次重绘替换 innerHTML，监听容器避免反复绑定）
document.addEventListener('mousemove', function (ev) {
  const box = ev.target && ev.target.closest ? ev.target.closest('#chart .chart-box') : null;
  if (!box) { hideChartTip(); return; }
  const svg = box.querySelector('svg');
  const tip = document.getElementById('chartTip');
  if (!svg || !tip) return;
  // 鼠标坐标映射到 viewBox（SVG 缩放自适应，按实际显示的宽高换算）
  const rect = svg.getBoundingClientRect();
  if (rect.width <= 0) return;
  const vbX = (ev.clientX - rect.left) / rect.width * 900;
  const vbY = (ev.clientY - rect.top) / rect.height * 230;
  const W=900,H=230,pad=44;
  // 找最近数据点下标
  const pts=lastPoints;
  if(!pts||!pts.length)return;
  let best=-1, bestD=Infinity;
  for(let i=0;i<pts.length;i++){
    const cx=pad+(W-pad*2)*i/Math.max(1,pts.length-1);
    const d=Math.abs(cx-vbX);
    if(d<bestD){bestD=d;best=i}
  }
  // 命中容差（用 x 轴最近 + 垂直位置在图表区内才显示）
  const p=pts[best];
  const cx=pad+(W-pad*2)*best/Math.max(1,pts.length-1);
  const vr=document.getElementById('vref');
  const show=bestD<Math.max(24,(W-pad*2)/pts.length*0.6) && vbY>pad-4 && vbY<H-pad+4;
  if(vr) vr.setAttribute('x1',cx.toFixed(1)), vr.setAttribute('x2',cx.toFixed(1)), vr.style.display=show?'':'none';
  if(!show){tip.classList.add('hidden');return}
  // 组装浮层：小时 + 主模型 token + 各子模型 token + 调用（成本视图加成本）
  const cnyOkMode=currency==='CNY'&&pts.some(q=>q.costCny!=null);
  const costOfQ=(q)=>cnyOkMode?q.costCny:q.cost;
  const rows=[
    ['#54e0ff', t('chart.aTokens'), fmtTokens(p.aTokens||0)],
    ...Object.entries(p.modelTokens||{}).map(([m,v])=>[TOK_PALETTE[modelsOfPoints(pts).indexOf(m)%TOK_PALETTE.length], m, fmtTokens(v)]),
    ['#5b6b85', t('chart.callsTitle'), p.calls]
  ];
  if(chartView==='cost')rows.push(['#ffd766', t('chart.cost'), fmtAmt(costOfQ(p),6,cnyOkMode?'¥':'$')]); // 单位只由 fmtAmt 输出（此前标签+值双重符号）
  tip.innerHTML='<div class="tip-hour">'+escapeHtml(p.hour)+'</div>'+rows.map(r=>'<div class="tip-row"><i style="background:'+r[0]+'"></i><span class="tip-name">'+escapeHtml(r[1])+'</span><span class="tip-val">'+escapeHtml(String(r[2]))+'</span></div>').join('');
  // 浮层定位：随鼠标（右移防溢出，接近底部上移）
  const w=tip.offsetWidth||220;
  let lx=ev.clientX-box.getBoundingClientRect().left;
  if(lx+w>rect.width-8)lx=rect.width-w-8;
  tip.style.left=Math.max(4,lx)+'px';
  tip.style.top=Math.max(4,ev.clientY-box.getBoundingClientRect().top-14)+'px';
  tip.classList.remove('hidden');
});
document.addEventListener('mouseleave', hideChartTip);
function hideChartTip(){
  const vr=document.getElementById('vref'); if(vr)vr.style.display='none';
  const tip=document.getElementById('chartTip'); if(tip)tip.classList.add('hidden');
}
// 模型顺序（浮层色点与图例/柱一致）：renderChart 同步 _mxOrder，避免缓存旧值失配
let _mxOrder=[];
function modelsOfPoints(pts){ return _mxOrder.length? _mxOrder : [...new Set(pts.flatMap(p=>Object.keys(p.modelTokens||{})))] }
// 视图切换（token / 成本），localStorage 持久化，复用缓存数据即时重绘；
// 仅限趋势图 #chart-views 内的 .cv（矩阵指标按钮也带 .cv 类——不隔离会互相抢占 active 状态）
document.addEventListener('click', function (ev) {
  const b = ev.target && ev.target.closest ? ev.target.closest('#chart-views .cv') : null;
  if (!b) return;
  chartView = b.dataset.view;
  try { localStorage.setItem('cortex-chart-view', chartView) } catch (e) { /* 仅本次会话 */ }
  document.querySelectorAll('#chart-views .cv').forEach((x) => x.classList.toggle('active', x === b));
  renderChart(null);
});
let optionsModelSet=0;
// 趋势图时间范围：默认全部（统计所有对话成本/消耗），localStorage 持久化
const TL_KEY='cortex-tl-range';
let tlRange='all';
try { tlRange = localStorage.getItem(TL_KEY) || 'all' } catch (e) { /* 默认全部 */ }
function tlLabelKey(){ return tlRange==='24' ? 'tl.24h' : tlRange==='168' ? 'tl.7d' : tlRange==='720' ? 'tl.30d' : 'tl.all' }
// 调用数文案单一来源：范围→词条只在这里映射一次（此前两处内联三元，新增范围必漏一处）
function tlCallsLabelKey(){ const k=tlLabelKey(); return k==='tl.all' ? 'tl.allCalls' : k+'Calls' }
// 趋势图时间范围切换：变更后立即重拉并重绘（卡片标签随范围更新）——IIFE 需在 tlRange 声明后执行（TDZ）
(function(){
  const sel=document.getElementById('tlRange');
  if(!sel)return;
  sel.value=tlRange;
  const syncLabels=function(){
    // 与 applyLang 同口径：范围标签（全部/24h/7d）随当前语言即时切换
    const win=document.getElementById('tlWinHint');
    if(win) win.textContent=t('tl.win', { range: t(tlLabelKey()).replace(/\s*(成本|cost)$/i,'') });
    for(const [card,k] of [['trend-cost',tlLabelKey()],['trend-calls',tlCallsLabelKey()]]){
      const el=document.querySelector('#'+card+' .k');
      if(el)el.textContent=t(k);
    }
  };
  sel.addEventListener('change',function(){
    tlRange=sel.value;
    try{localStorage.setItem(TL_KEY,tlRange)}catch(e){/* 仅本次会话 */}
    syncLabels(); // 范围标签即时切换（中文/英文随当前语言）
    scheduleRefresh(100);
  });
  syncLabels();
})();
async function refresh(){
  // 汇率先行：以服务端接口返回的当日汇率为准（后台拉取+落库，不阻塞页面；无数据时保留兜底默认值）
  try {
    const rate = await api('/api/rate');
    const el = document.getElementById('rate');
    if (rate && rate.rate > 0) {
      USD_TO_CNY = rate.rate;
      // 落库成功（接口拿到数据）后才允许换算：persisted=true 或来源非默认且带日期
      rateReady = !!(rate.persisted || (rate.source && rate.source !== 'default' && rate.date));
      if (el) {
        const def = rate.source === 'default';
        el.textContent = def ? t('rate.default', { r: rate.rate.toFixed(4) }) : t('rate.line', { r: rate.rate.toFixed(4) }) + ' · ' + (rate.date || '') + (rate.fresh ? '' : t('rate.refreshing'));
        el.title = t('rate.source', { source: rate.source }) + (rate.fetchedAt ? ' · ' + t('rate.updatedAt', { at: new Date(rate.fetchedAt).toLocaleString() }) : '');
      }
      RATE_META = rate.date ? ' · ' + rate.date : '';
      fxNoteRefresh(); // 落库后按最新当日汇率重算（金额列恒 USD 原值展示，不受汇率影响）
    }
  } catch (e) { /* 汇率不可用：保持兜底默认值 */ }
  const ov=await api('/api/overview');
  document.getElementById('meta').textContent='Cortex v'+(ov.version||'0.5.0')+' · '+t('meta.tasks')+' '+ov.global.tasks.total+' · '+t('meta.decisions')+' '+(ov.global.models?.decisions ?? 0);
  document.getElementById('cards').innerHTML=[
    [t('kpi.task'),ov.global.tasks.completed+'/'+ov.global.tasks.total],
    [t('kpi.aCalls'),ov.global.aCalls],
    [t('kpi.leverage'),ov.global.supervisorLeverage],
    [t('kpi.totalCost'),money2(ov.global.cost.total, ov.global.cost.totalCny)],
    [t('kpi.subCost'),money2(ov.global.cost.sub, ov.global.cost.subCny)],
    [t('kpi.subTokens'),fmtTokens(ov.global.tokens?.sub)],
    [t('kpi.aTokens'),fmtTokens(ov.global.tokens?.a)],
    [t('kpi.aShare'),(ov.global.cost.aShare*100).toFixed(1)+'%'],
    [t('kpi.sShare'),((ov.global.cost.sShare ?? 0)*100).toFixed(1)+'%'],
    [t('kpi.autonomy'),((ov.global.autonomyRate ?? 0)*100).toFixed(1)+'%'],
    [t('kpi.engine'),ov.global.voting?.engineComputes ?? 0],
    [t('kpi.pools'),(()=>{const p=ov.global.budget?.pools??{};const f=(x)=>x&&x.alloc>0?Math.round((x.used/x.alloc)*100)+'%':'-';return 'P'+f(p.plan)+' E'+f(p.exec)+' Q'+f(p.quality)+' R'+f(p.emergency)})()],
    [t('kpi.stops'),(()=>{const s=ov.global.budget?.stops??{};return 'S1×'+(s.stop1??0)+' S2×'+(s.stop2??0)+' S3×'+(s.stop3??0)+' S4×'+(s.stop4??0)})()],
    [t('kpi.reuse'),(ov.global.strategy.policyReuseRate*100).toFixed(1)+'%'],
    [t('kpi.policies'),ov.global.strategy.policies],
    [t('kpi.failures'),ov.global.strategy.failurePatterns],
    // §7.1 策略/模型 KPI 卡片
    [t('kpi.converge'),((ov.global.convergence?.rate ?? 0)*100).toFixed(1)+'%'],
    [t('kpi.treeDepth'),ov.global.tree?.avgDepth ?? '-'],
    [t('kpi.cacheHit'),((ov.global.cache?.hitRate ?? 0)*100).toFixed(1)+'%'],
    // 阶段三：全局并发队列（在飞/上限 · 等待 · 利用率）——规模化并行的背压口径
    [t('kpi.queue'),(()=>{const q=ov.global.queue||{};return (q.running??0)+'/'+(q.globalLimit??'-')+' · '+t('kpi.queueWaiting',{w:q.waiting??0})})()],
    [t('kpi.queueWait'),(()=>{const q=ov.global.queue||{};return (Math.round((q.utilization??0)*100))+'% · '+(q.avgWaitMs??0)+'ms'})()]
  ].map(([k,v])=>'<div class="card"><div class="v">'+v+'</div><div class="k">'+k+'</div></div>').join('');
  // 任务列表：存模块变量交 renderTasksTable()（状态筛选/搜索/行内展开）；
  // 回调参数命名 task，避免遮蔽全局 i18n 函数 t（否则 t('state.'+...) 调用任务对象 → TypeError）
  allTasks = ov.tasks || [];
  renderTaskSummary();
  renderTasksTable();
  // 组织模式：模式是**任务属性**，控制台不再显示全局默认值（右上角徽标已移除）；
  // ORG_MODE 仅用于判断是否自动拉取组织视图（部门模式/部门面板打开时才有意义，避免无意义全库扫描）
  ORG_MODE = ov.mode || ORG_MODE;
  if(ORG_MODE==='department' || activeTabId()==='probe'){ window._orgLoadAt=Date.now(); loadOrganization(); }
  const mods=await api('/api/models');
  const prefRec=mods.preference||null;
  const prefTip=(m)=>m.preferred?(prefRec&&prefRec.reason?t('th.pref')+'：'+escapeHtml(prefRec.reason):t('pref.title')):t('pref.title');
  // 偏好文案解析（低成本模型 + 缓存）：显示解析出的能力标签；陈旧（文案改了未解析）提示"待解析"。
  // 字段口径 = service.preferenceParseView()：{text, caps, parseModel, parsedAt, stale}（与 API 同源，勿用偏好记录的字段名）
  const pp=mods.preferenceParse||null;
  const ppEl=document.getElementById('prefParse');
  if(ppEl){
    if(pp&&pp.text){
      const caps=(pp.caps||[]).join('/')||'-';
      const note=pp.stale?t('pref.stale'):(pp.parsedAt?t('pref.parsed',{caps:escapeHtml(caps),model:escapeHtml(pp.parseModel||'-')}):t('pref.unparsed'));
      ppEl.innerHTML='<span class="mx-omni">'+note+'</span>';
    } else ppEl.textContent='';
  }
  // 兜底模型（阶段二语义修正）：开关 + 当前指向（缺省＝主模型）。渲染行内「兜底」按钮与顶部开关。
  const fb=mods.executorFallback||{enabled:false,modelId:null,resolvedModelId:null,source:'primary',available:true};
  const fbToggle=document.getElementById('fbToggle');
  if(fbToggle)fbToggle.checked=fb.enabled===true;
  const fbHint=document.getElementById('fbHint');
  if(fbHint){
    const shown=fb.enabled?(fb.resolvedModelId||fb.primaryModelId||'-'):'-';
    fbHint.textContent=!fb.enabled?t('fb.off'):(fb.available===false?t('fb.broken'):t('fb.on',{model:shown+(fb.source==='primary'?t('fb.primary'):'')}));
    fbHint.className='mx-omni'+(fb.enabled?(fb.available===false?' bad':''):'');
  }
  const fbTip=(m)=>m.fallback?t('fb.clear'):t('fb.set');
  optionsModelSet=mods.models.length;
  const caps=(m)=>{const raw=(m.capabilities||[]);const c=raw.map(capLabel).join('/');return '<td class="caps" title="'+escapeHtml(c)+'">'+escapeHtml(c)+'</td>'};
  document.querySelector('#models tbody').innerHTML=mods.models.map(m=>'<tr><td class="mono">'+m.id+'</td><td>'+m.tier+'</td><td class="'+(m.status==='active'?'ok':m.status==='inactive'?'bad':'warn')+'">'+t('modelStatus.'+(m.status==='active'?'active':m.status==='inactive'?'inactive':'disabled'))+'</td>'+caps(m)+'<td class="mono">'+money2(m.price.inputPer1k,m.priceInputCny,6)+'</td><td>'+m.latencyP95Ms+'ms</td><td title="'+t('mx.baseline')+' '+m.successRate+(m.execAttempts>0?(t('mx.exec')+' '+m.execSuccessRate+t('model.execSamples',{n:m.execAttempts})):'')+'">'+m.successRate+(m.execAttempts>0&&m.execSuccessRate!==null?' <span class="dim">('+t('mx.measured')+' '+m.execSuccessRate+'/'+m.execAttempts+')</span>':'')+'</td><td><input type="checkbox" '+(m.status==='active'?'checked':'')+' data-id="'+m.id+'"></td><td><button class="pref-btn'+(m.preferred?' on':'')+'" data-pref="'+m.id+'" title="'+prefTip(m)+'">'+(m.preferred?'★':'☆')+'</button></td><td><button class="pref-btn'+(m.fallback?' on':'')+'" data-fb="'+m.id+'" title="'+fbTip(m)+'">'+(m.fallback?'●':'○')+'</button></td><td>'+(m.status==='inactive'?'<button class="row-del" data-del="'+m.id+'" title="'+t('modelStatus.delTip')+'">'+t('th.delete')+'</button>':'')+'</td></tr>').join('');
  // 时间维度：趋势图 + 时间线（实时刷新的有效消息）
  const tl=await api('/api/timeline?hours='+tlRange);
  renderChart(tl.points);
  // 事件类型中文可读 + 原始 kind 悬停提示；模型列已由服务端归一化（A 标签→主模型）
  const modelLabel = (m) => (m === '主模型' ? (lang === 'zh' ? '主模型' : 'Supervisor') : m);
  document.querySelector('#events tbody').innerHTML=tl.events.map(e=>'<tr><td class="mono">'+new Date(e.time).toLocaleTimeString()+'</td><td><span class="warn" title="'+escapeHtml(e.kind)+'">'+t('kind.'+e.kind)+'</span></td><td class="mono">'+escapeHtml(e.model?modelLabel(e.model)+' ['+(e.tier||'-')+']':'-')+'</td><td class="'+(e.status==='complete'||e.status==='accepted'?'ok':e.status==='failed'?'bad':'warn')+'">'+(e.precheck?t('state.precheck'):(e.status?t('state.'+e.status):'-'))+'</td><td>'+escapeHtml((e.nodeId?e.nodeId+' ': '')+(e.taskId||''))+'</td><td>'+money2(e.cost,e.costCny)+'</td></tr>').join('');
  loadDetail();
  // 隐藏 tab 不参与刷新：原实现每次刷新无条件 loadMatrix/loadEvalCases/loadTune（EVAL 用例/自优化建议是重接口，
  // 多客户端轮询 + SSE 事件风暴下会重复算）。只刷当前 tab，并各自节流；切 tab 时由 switchTab 立即拉一次。
  if(activeTabId()==='matrix' && Date.now()-(window._mxLoadAt||0)>30000){window._mxLoadAt=Date.now();loadMatrix()}
  if(activeTabId()==='eval' && Date.now()-(window._evalLoadAt||0)>10000){window._evalLoadAt=Date.now();loadEvalCases()}
  if(activeTabId()==='learn'){
    const now=Date.now();
    if(now-(window._learnTabLoadAt||0)>30000){window._learnTabLoadAt=now;loadLearnChain()}
    if(now-(window._tuneLoadAt||0)>15000){window._tuneLoadAt=now;loadTune()}
  }
}
async function toggleModel(id,enabled){
  try{
    await apiStrict('/api/models/'+encodeURIComponent(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled})});
    scheduleRefresh(1800);
  }catch(e){ window.alert(t('ctl.fail')+': '+(e&&e.message?e.message:String(e))); scheduleRefresh(600) }
}
// 模型启停开关：事件委派（data-id），避免内联 onchange 的引号转义（模板串内反斜杠陷阱）
document.getElementById('models').addEventListener('change',function(ev){
  if(ev.target&&ev.target.type==='checkbox'&&ev.target.dataset.id){
    toggleModel(ev.target.dataset.id, ev.target.checked);
  }
});
// 偏好★：点击设置/再点清除；列表刷新高亮
document.getElementById('models').addEventListener('click',function(ev){
  const b=ev.target&&ev.target.closest?ev.target.closest('[data-pref]'):null;
  if(!b)return;
  if(b.classList.contains('on')) clearPreferred(b.dataset.pref); else togglePreferred(b.dataset.pref);
});
// 兜底模型（默认不启用）：点○设为兜底并启用；点●清除指定（回到"主模型"仍启用）；顶部开关整体启停
document.getElementById('models').addEventListener('click',function(ev){
  const b=ev.target&&ev.target.closest?ev.target.closest('[data-fb]'):null;
  if(!b)return;
  setExecutorFallback(b.classList.contains('on')?{enabled:true,modelId:null}:{enabled:true,modelId:b.dataset.fb});
});
const fbt=document.getElementById('fbToggle');
if(fbt)fbt.addEventListener('change',function(){ setExecutorFallback({enabled:fbt.checked}) });
async function setExecutorFallback(patch){
  try{
    await apiStrict('/api/executor-fallback',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(patch)});
    scheduleRefresh(1500);
  }catch(e){ window.alert(t('fb.fail')+': '+(e&&e.message?e.message:String(e))); scheduleRefresh(600) }
}
// 删除不可用模型条目：删除按钮仅对已标记不可用（removedFromSource）的行显示；确认后删除并刷新列表
document.getElementById('models').addEventListener('click',async function(ev){
  const d=ev.target&&ev.target.closest?ev.target.closest('[data-del]'):null;
  if(!d)return;
  const id=d.dataset.del;
  if(!window.confirm(t('modelStatus.delConfirm') || '删除该不可用模型条目？')) return;
  try{
    const r=await api('/api/models/'+encodeURIComponent(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({remove:true})});
    if(!r.ok){window.alert(t('models.delFail')+(r.error||'')); return}
    scheduleRefresh(1500);
  }catch(e){window.alert(t('models.delFail')+(e instanceof Error?e.message:String(e)))}
});
async function togglePreferred(id){
  // 设置偏好必须填写偏好内容（该模型适用哪些任务）；取消/留空则中止不设置
  const reason=window.prompt(t('pref.prompt'),'');
  if(reason===null)return;
  if(reason.trim()===''){window.alert(t('pref.required'));return}
  try{
    await apiStrict('/api/models/'+encodeURIComponent(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preferred:true,reason:reason.trim()})});
    scheduleRefresh(1800);
  }catch(e){ window.alert(t('ctl.fail')+': '+(e&&e.message?e.message:String(e))) }
}
async function clearPreferred(id){
  try{
    await apiStrict('/api/models/'+encodeURIComponent(id),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({preferred:false})});
    scheduleRefresh(1800);
  }catch(e){ window.alert(t('ctl.fail')+': '+(e&&e.message?e.message:String(e))) }
}
// 模型发现刷新（"刷新发现"按钮）：重新拉取 DSH llm 目录，纳入插件装载后新注册的本地模型。
// 拉取期间禁用按钮防重复点击；成功后 refresh() 重渲染注册表（服务端 registryVersion 自增，矩阵缓存随之失效）。
document.getElementById('refreshModels').addEventListener('click', async () => {
  const b = document.getElementById('refreshModels');
  const label = t('tab.refreshDiscover');
  b.setAttribute('disabled', 'disabled');
  b.textContent = label + '…';
  try {
    await apiStrict('/api/models/refresh', { method: 'POST' });
    await refresh();
  } catch (e) {
    window.alert(t('models.refreshFail') + (e instanceof Error ? e.message : String(e)));
  } finally {
    b.removeAttribute('disabled');
    // 请求期间若切换语言，applyLang 跳过 disabled 控件；finally 必须按当前语言重取（不能用启动时旧 label）
    b.textContent = t('tab.refreshDiscover');
  }
});
async function loadDetail(){
  const id=location.hash.replace('#task-','');
  const el=document.getElementById('detail');
  if(!id){el.innerHTML='';return}
  const d=await api('/api/task/'+id);
  if(!d.task){el.innerHTML='<div class="panel">'+t('detail.notfound')+'</div>';return}
  const nodes=d.tree.nodes.map(n=>'<tr><td class="mono">'+n.id+'</td><td>'+n.depth+'</td><td class="'+(['complete','accepted'].includes(n.status)?'ok':n.status==='failed'?'bad':'warn')+'">'+t('state.'+n.status)+'</td><td>'+n.taskType+(n.finalModel?' · '+n.finalModel:'')+'</td><td>'+escapeHtml(String(n.goal||'').slice(0,52))+'</td></tr>').join('');
  // precheck 标记 → 状态列明确"预检拦截"（未向模型服务发送请求——服务端日志核验依据）
  const attempts=d.attempts.map(a=>'<tr><td class="mono">'+a.nodeId+'</td><td>'+a.model+'</td><td>'+a.tier+'</td><td class="'+(a.status==='complete'?'ok':'bad')+'" title="'+escapeHtml(a.reason||'')+'">'+(a.precheck?(t('state.precheck')):a.status)+'</td><td>'+money2(a.cost,a.costCny)+'</td><td>'+(a.latencyMs||0)+'ms</td><td>'+(a.failureType||'-')+'</td></tr>').join('');
  const decisions=d.decisions.map(x=>'<tr><td class="mono">'+x.nodeId+'</td><td>'+x.status+'</td><td>'+x.next_action+'</td><td>'+(x.reason_code||'-')+'</td><td>'+(x.confidence??'-')+'</td></tr>').join('');
  el.innerHTML='<h2>'+t('detail.title')+' '+id+'</h2><div class="panel"><pre>'+escapeHtml(JSON.stringify(d.task,null,2))+'</pre></div>'+
    '<h2>'+t('detail.tree')+'</h2><div class="panel"><table><thead><tr><th>'+t('dth.node')+'</th><th>'+t('dth.depth')+'</th><th>'+t('dth.status')+'</th><th>'+t('dth.typeModel')+'</th><th>'+t('dth.goal')+'</th></tr></thead><tbody>'+nodes+'</tbody></table></div>'+
    '<h2>'+t('detail.attempts')+'</h2><div class="panel"><table><thead><tr><th>'+t('dth.node')+'</th><th>'+t('dth.model')+'</th><th>Tier</th><th>'+t('dth.status')+'</th><th>'+t('dth.cost')+'</th><th>'+t('dth.latency')+'</th><th>'+t('dth.failure')+'</th></tr></thead><tbody>'+(attempts||'<tr><td colspan=7>'+t('detail.none')+'</td></tr>')+'</tbody></table></div>'+
    '<h2>'+t('detail.decisions')+'</h2><div class="panel"><table><thead><tr><th>'+t('dth.node')+'</th><th>'+t('dth.status')+'</th><th>'+t('dth.action')+'</th><th>'+t('dth.reason')+'</th><th>'+t('dth.confidence')+'</th></tr></thead><tbody>'+(decisions||'<tr><td colspan=5>'+t('detail.none')+'</td></tr>')+'</tbody></table></div>';
}
// ── 任务列表增强：状态筛选 + 搜索 + 状态分布概览 + 行内展开节点树 ──
// 数据由 refresh() 写入 allTasks（overviewPayload 任务行含 sessionId/createdAt/models）；
// 渲染与筛选全前端完成，无额外请求；展开时按需拉 /api/task/<id>（懒加载）。
let allTasks = [];
let taskFilter = '';
let taskSearch = '';
const TASK_FILTERS = [['', 'task.filterAll'], ['running', 'state.running'], ['review', 'state.review'], ['succeeded', 'state.succeeded'], ['failed', 'state.failed']];
function renderTaskChips() {
  const el = document.getElementById('taskStatusChips');
  if (!el) return;
  el.innerHTML = TASK_FILTERS.map(([v, k]) => '<button class="mx-chip' + (taskFilter === v ? ' on' : '') + '" data-taskfilter="' + v + '">' + escapeHtml(t(k)) + '</button>').join('');
}
function renderTaskSummary() {
  const el = document.getElementById('taskSummary');
  if (!el) return;
  const s = { running: 0, review: 0, succeeded: 0, failed: 0 };
  for (const task of allTasks) if (s[task.status] != null) s[task.status]++;
  el.innerHTML = [['running', s.running, 'warn'], ['review', s.review, 'warn'], ['succeeded', s.succeeded, 'ok'], ['failed', s.failed, 'bad']]
    .map(([k, v, c]) => '<div class="card"><div class="v ' + c + '">' + v + '</div><div class="k">' + escapeHtml(t('state.' + k)) + '</div></div>').join('');
}
function renderTasksTable() {
  const tb = document.querySelector('#tasks tbody');
  if (!tb) return;
  const q = taskSearch.trim().toLowerCase();
  const rows = allTasks.filter((task) => {
    if (taskFilter && task.status !== taskFilter) return false;
    if (q && !(String(task.goal || '').toLowerCase().includes(q) || String(task.id).toLowerCase().includes(q))) return false;
    return true;
  });
  tb.innerHTML = rows.map((task) => {
    const models = (task.models || []).slice(0, 3).join(', ') || '-';
    const session = task.sessionId ? String(task.sessionId).slice(0, 8) : '-';
    const time = task.createdAt ? tsText(task.createdAt) : '-';
    const st = task.status === 'succeeded' ? 'ok' : task.status === 'failed' ? 'bad' : 'warn';
    return '<tr><td class="mono"><a href="#task-' + task.id + '">' + task.id + '</a></td>'
      + '<td class="' + st + '">' + t('state.' + task.status) + '</td>'
      + '<td>' + escapeHtml(String(task.goal || '').slice(0, 42)) + '</td>'
      + '<td class="mono" title="' + escapeHtml(String(task.sessionId || '')) + '">' + escapeHtml(session) + '</td>'
      + '<td class="mono">' + escapeHtml(time) + '</td>'
      + '<td class="caps" title="' + escapeHtml(models) + '">' + escapeHtml(models) + '</td>'
      + '<td>' + escapeHtml(String(task.strategy_source || '')) + (task.organizationMode === 'department' ? ' <span class="mx-badge" title="' + escapeHtml(String(task.organizationModeReason || t('task.deptReason'))) + '">' + escapeHtml(t('org.modeBadge')) + '</span>' : '') + '</td>'      + '<td>' + money2(task.cost, task.costCny) + (task.tokens && (task.tokens.input + task.tokens.output) > 0 ? ' <span class="dim">· ' + fmtTokens(task.tokens.input + task.tokens.output) + ' tok</span>' : '') + '</td>'
      + '<td>' + (task.nodes ? task.nodes.completed + '/' + task.nodes.total : '-') + '</td>'
      // 任务列表操作列只保留「展开/收起」（用户口径：任务列表保持清爽）；暂停/继续/终止/删除等
      // 已从列表移除——控制面仍在（CLI /cortex control、REST /api/tasks/<id>/control、工具 cortex_execute{control}），
      // 删除仍在（DELETE /api/tasks/<id>，或任务详情内操作），只是不再占据列表行内空间。
      + '<td><button class="mini" data-expand="' + task.id + '">' + escapeHtml(t('task.expand')) + '</button></td></tr>';
  }).join('');
  // 重渲染会清掉动态插入的明细行 → 恢复"仍在展开集合"内的任务树
  // （否则 15s 自动刷新会把用户刚展开的树吞掉，按钮文案也回退成"展开"）
  restoreTaskTrees();
}
// 状态 chips 切换（事件委派）——点击后重渲染 chips 高亮 + 表格过滤
document.getElementById('taskStatusChips').addEventListener('click', function (ev) {
  const b = ev.target && ev.target.closest ? ev.target.closest('[data-taskfilter]') : null;
  if (!b) return;
  taskFilter = b.dataset.taskfilter;
  renderTaskChips();
  renderTasksTable();
});
// 历史任务删除（控制台侧）：确认后 DELETE /api/tasks/<id>，成功即刷新列表与详情
document.getElementById('tasks').addEventListener('click', async function (ev) {
  const b = ev.target && ev.target.closest ? ev.target.closest('[data-deltask]') : null;
  if (!b) return;
  const id = b.dataset.deltask;
  if (!window.confirm(t('task.confirmDelete', { id }))) return;
  try {
    b.setAttribute('disabled', 'disabled');
    const delRes = await api('/api/tasks/' + encodeURIComponent(id), { method: 'DELETE' });
    // api() 对 404/500 也返回 JSON（不抛）；必须显式检查，否则失败后仍移除本行，200ms 后刷新“复活”
    if (!delRes || delRes.ok === false) throw new Error(delRes?.error || 'delete failed');
    if (location.hash === '#task-' + id) location.hash = '';
    allTasks = allTasks.filter((task) => task.id !== id);
    renderTaskSummary();
    renderTasksTable();
    scheduleRefresh(200);
  } catch (e) {
    b.removeAttribute('disabled');
    window.alert(t('task.deleteFail') + (e instanceof Error ? e.message : String(e)));
  }
});
// 工作流控制（阶段三）：暂停/继续/终止（事件委派）——控制是明确状态，成功后立即刷新列表与队列卡片
document.getElementById('tasks').addEventListener('click', async function (ev) {
  const b = ev.target && ev.target.closest ? ev.target.closest('[data-ctl]') : null;
  if (!b) return;
  const id = b.dataset.ctl;
  const act = b.dataset.act;
  if (act === 'terminate' && !window.confirm(t('task.confirmTerminate', { id }))) return;
  try {
    b.setAttribute('disabled', 'disabled');
    await api('/api/tasks/' + encodeURIComponent(id) + '/control', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: act }) });
    scheduleRefresh(300);
  } catch (e) {
    b.removeAttribute('disabled');
    window.alert(t('ctl.fail') + ': ' + (e instanceof Error ? e.message : String(e)));
  }
});
// 搜索框输入 → 实时过滤（防抖由浏览器 input 自然频率兜底，数据量小）
document.getElementById('taskSearch').addEventListener('input', function (ev) {
  taskSearch = ev.target.value;
  renderTasksTable();
});
// 行内展开节点树：点击「展开」→ 懒加载 /api/task/<id> 插入紧跟行；再点「收起」移除。
// 展开状态记在 expandedTasks 集合里：任务表每 15s 自动重渲染（innerHTML 重建）会清掉动态插入的明细行，
// 不做恢复的话用户刚展开的树会被刷新吞掉；集合同时用于删除/筛选后清理失效 id（不留死 id 反复查询）。
const expandedTasks = new Set();
async function insertTaskTree(tr, id) {
  if (!tr || !tr.parentNode) return;
  const next = tr.nextElementSibling;
  if (next && next.classList.contains('task-expand')) return; // 已展开（幂等：恢复时不重复插入）
  try {
    const d = await api('/api/task/' + id);
    if (!d.task) return;
    const nodes = d.tree.nodes.map((n) => '<tr><td class="mono">' + n.id + '</td><td>' + n.depth + '</td><td class="' + (['complete', 'accepted'].includes(n.status) ? 'ok' : n.status === 'failed' ? 'bad' : 'warn') + '">' + t('state.' + n.status) + '</td><td>' + n.taskType + (n.finalModel ? ' · ' + n.finalModel : '') + '</td><td>' + escapeHtml(String(n.goal || '').slice(0, 52)) + '</td></tr>').join('');
    const row = document.createElement('tr');
    row.className = 'task-expand';
    row.innerHTML = '<td colspan="10" style="background:var(--bg);padding:8px 12px"><div class="table-hint">' + t('detail.tree') + '</div><table><thead><tr><th>' + t('dth.node') + '</th><th>' + t('dth.depth') + '</th><th>' + t('dth.status') + '</th><th>' + t('dth.typeModel') + '</th><th>' + t('dth.goal') + '</th></tr></thead><tbody>' + nodes + '</tbody></table></td>';
    tr.parentNode.insertBefore(row, tr.nextSibling);
    const b = tr.querySelector('[data-expand]');
    if (b) b.textContent = t('task.collapse');
  } catch (e) { /* 详情拉取失败：保持收起，不阻塞表格渲染 */ }
}
async function restoreTaskTrees() {
  if (expandedTasks.size === 0) return;
  for (const id of Array.from(expandedTasks)) {
    const b = document.querySelector('#tasks [data-expand="' + id + '"]');
    const tr = b ? b.closest('tr') : null;
    // 任务被删/被筛选掉 → 从集合移除（不留死 id 反复查询）
    if (!tr) { expandedTasks.delete(id); continue; }
    await insertTaskTree(tr, id);
  }
}
document.getElementById('tasks').addEventListener('click', async function (ev) {
  const b = ev.target && ev.target.closest ? ev.target.closest('[data-expand]') : null;
  if (!b) return;
  const id = b.dataset.expand;
  const tr = b.closest('tr');
  const next = tr.nextElementSibling;
  if (next && next.classList.contains('task-expand')) { next.remove(); b.textContent = t('task.expand'); expandedTasks.delete(id); return; }
  expandedTasks.add(id);
  await insertTaskTree(tr, id);
});
renderTaskChips();
// ── 实时更新：SSE 事件流（任务/节点/尝试变更即推） ──
const es=new EventSource('/api/events');
es.onopen=()=>{const l=document.getElementById('live');l.classList.add('on');l.dataset.state='connected';l.textContent=t('live.connected');scheduleRefresh(1800)};
es.onerror=()=>{const l=document.getElementById('live');l.classList.remove('on');l.dataset.state='reconnect';l.textContent=t('live.reconnect')};
es.onmessage=(msg)=>{
  try{
    const data=JSON.parse(msg.data);
    if(data&&data.event==='record'){
      document.getElementById('live').textContent=t('live.prefix')+(data.name||t('event.generic'))+' '+(data.record&&data.record.status?data.record.status:'')+' · '+new Date(data.at||Date.now()).toLocaleTimeString();
      scheduleRefresh(1800); // 防抖：事件风暴合并刷新
    } else if(data&&data.event==='lang'){
      // 宿主改了语言（DSH 设置）：所有已打开页面立即跟随（含本机点击后服务端确认的那一次广播）
      addLangChange(data.value, true);
    }
  }catch(e){/* 忽略非 JSON 心跳 */}
};
window.addEventListener('hashchange',loadDetail);
// 语言切换：中/EN。语言以 DSH「通用设置 → 语言」为唯一权威（服务端读写同一份设置文档）——
// 点击即写入宿主设置：DSH 语言行与所有已打开的 Cortex 控制台同步跟随；
// 设置服务不可用（独立控制台）时明确提示到 DSH 修改，不偷偷只改本机（否则两个界面语言不一致）。
function applyHostLang(v, persist){
  if (v !== 'zh' && v !== 'en') return;
  // 回写 localStorage 的条件：新值来自"服务端已确认的宿主设置"（persist=true）。
  // 为什么必须回写：宿主里把语言改回中文后，本机 localStorage 的旧值（英文）会在下次
  // "设置未下发"（服务不可用/离线快照）时被当作回退值，出现与宿主相反的语言。
  if (persist) { try { localStorage.setItem(LANG_KEY, v) } catch (e) { /* 隐私模式：仅本次会话 */ } }
  if (v === lang) return;
  applyLangValue(v);
}
document.getElementById('langBtn').addEventListener('click', function () {
  var target = lang === 'zh' ? 'en' : 'zh';
  api('/api/lang', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: target }) })
    .then(function (r) {
      if (r && r.ok) { addLangChange(target, true); toast(t('lang.switched') + ' ' + t('lang.' + target)); return; }
      if (r && r.writable === false) { toast(t('lang.ro'), false); return; } // 无服务通道：去 DSH 设置改
      toast(t('lang.fail'), false);
    })
    .catch(function () { toast(t('lang.fail'), false) });
});
// 跟随宿主语言变更：DSH 设置里改了语言 → 服务端检测到并推 SSE lang 事件 → 本函数应用；
// 另 30s 兜底轮询（页面切回前台、SSE 断开等场景下也不会长期停留在旧语言）。
function addLangChange(v, save){
  try { if (v) document.documentElement.dataset.cortexLang = v; else delete document.documentElement.dataset.cortexLang } catch (e) { /* 属性操作失败不影响切语言 */ }
  applyHostLang(v, save);
}
function pollLang(){
  api('/api/lang').then(function (d) {
    if (!d) return;
    // 服务端明确给出值才应用：value=null 表示宿主未设置语言 → 不覆盖（保留浏览器/本机回退）
    if (d.value) addLangChange(d.value, true);
  }).catch(function () { /* 语言接口不可用：保持当前语言 */ });
}
pollLang();
setInterval(pollLang, 30000);
applyLang();
refresh();setInterval(refresh,15000);
</script></body></html>`
}

/**
 * 时间维度聚合（页面趋势图/时间线）：按小时分桶 usage 成本与调用数、任务创建数；
 * 另返回最近事件流（attempt/decision/usage，按时间倒序）。
 * hours 语义：>0 取最近 N 小时；0/'all' 取全部（从最早一条记录到当前，覆盖"所有对话成本及消耗"）。
 * 纯函数导出，便于测试。
 */
export function timelinePayload(service, hours = 24) {
  const now = Date.now()
  const all = hours === 0 || hours === 'all'
  const usage = service.store.query('usage', () => true)
  // 一次解析 usage 时间戳：旧实现在 earliest/convSessions/分桶/事件流各 Date.parse 一遍（全量窗口 4 遍）。
  // 26k+ 行用量日志下重复解析是纯开销；这里复用同一数组，语义不变（NaN 表示时间不可解析）。
  const usageTimes = new Array(usage.length)
  for (let i = 0; i < usage.length; i++) {
    const u = usage[i]
    usageTimes[i] = Date.parse(u.at ?? u.createdAt ?? '')
  }
  // 全量窗口起点 = 最早一条记录（无记录 → 当前）；先取最早时间，桶粒度再按实际跨度决定
  let earliest = null
  if (all) {
    for (const t of usageTimes) {
      if (Number.isFinite(t) && (earliest == null || t < earliest)) earliest = t
    }
  }
  // ── 桶粒度自适应（时间维度查看的关键）：
  // 跨度 > 7 天用「天」桶，否则用「小时」桶。为什么必须自适应：30d/全部 窗口按小时会有
  // 720~上千个桶，SVG 里挤成一条实线（不可读）、序列化也让页面变重；天桶让长跨度趋势可辨。
  // 判定放在最早期数据之后（全量窗口的真实跨度只有读到最早记录才知道）。
  const rawSpanMs = all ? (earliest == null ? 0 : now - earliest) : hours * 3600 * 1000
  const bucketMs = rawSpanMs > 7 * 24 * 3600 * 1000 ? 24 * 3600 * 1000 : 3600 * 1000
  // 桶键：天桶取 YYYY-MM-DD，小时桶取 YYYY-MM-DDTHH（页面据此选择 x 轴标签格式）
  // 按桶下标缓存键：大量记录落在同一桶，旧实现每条记录 new Date(t).toISOString() 分配 ISO 字符串。
  const keyCache = new Map()
  const keyLen = bucketMs === 86400000 ? 10 : 13
  const bucketKey = (t) => {
    const slot = Math.floor(t / bucketMs)
    let key = keyCache.get(slot)
    if (key === undefined) {
      key = new Date(slot * bucketMs).toISOString().slice(0, keyLen)
      keyCache.set(slot, key)
    }
    return key
  }
  // 起点对齐桶边界，避免最早一条记录落入不存在的桶被丢弃
  const startMs = all ? (earliest == null ? now : Math.floor(earliest / bucketMs) * bucketMs) : now - hours * 3600 * 1000
  const buckets = new Map()
  // 桶数量：标准窗口保持旧的「N 个整点桶」口径（24/168 与既有测试/页面一致）；
  // 全量窗口 = 起点到当前按桶对齐后的区间
  const count = all
    ? Math.max(0, Math.floor((now - startMs) / bucketMs))
    : Math.max(0, Math.floor(hours * 3600 * 1000 / bucketMs) - 1)
  for (let i = count; i >= 0; i--) {
    const key = bucketKey(now - i * bucketMs)
    buckets.set(key, { hour: key, cost: 0, calls: 0, aCalls: 0, aTokens: 0, modelTokens: {} })
  }
  // token 总量口径：input + output（DeepSeek prompt_tokens 已含缓存命中，cached 不重复计）
  const tokensTotal = (u) => (u.tokens?.input ?? 0) + (u.tokens?.output ?? 0)
  // 会话级去重（与 KPI aAggregateOf 同口径的**跨桶**版）：窗口内有 conversation 总账的会话，
  // 其 A 明细行（kind≠conversation）整行跳过——此前仅"同桶"去重，跨桶结算时相邻桶各计一次
  const convSessions = new Set()
  for (let i = 0; i < usage.length; i++) {
    const u = usage[i]
    if (u.role !== 'A' || u.kind !== 'conversation' || !u.sessionId) continue
    const t = usageTimes[i]
    if (!Number.isFinite(t) || t < startMs || t > now) continue
    convSessions.add(String(u.sessionId))
  }
  for (let i = 0; i < usage.length; i++) {
    const u = usage[i]
    const t = usageTimes[i]
    if (!Number.isFinite(t) || t < startMs || t > now) continue
    const bucket = buckets.get(bucketKey(t))
    if (!bucket) continue
    // 会话级去重（全局集合）：有 conversation 总账的会话明细整行跳过（成本/调用/token 三量同步，
    // 与 KPI 全局卡片对账；无 sessionId 的历史行按 'hist:'+model+kind 兜底恒计，对应 aAggregateOf 分组键）
    const dupA = u.role === 'A' && u.kind !== 'conversation' && u.sessionId && convSessions.has(String(u.sessionId))
    if (!dupA) bucket.cost += u.cost ?? 0
    bucket.calls += 1
    if (u.role === 'A') {
      if (!dupA) { bucket.aCalls += 1; bucket.aTokens += tokensTotal(u) }
    } else {
      // 各子模型 token 消耗（按执行模型分组；主模型调用单独 aTokens 口径）
      const m = u.model ?? '未知'
      bucket.modelTokens[m] = (bucket.modelTokens[m] ?? 0) + tokensTotal(u)
    }
  }
  const points = [...buckets.values()]
  // 最近事件流（带时间，页面时间线表格）：attempt/decision/task + 主模型调用（usage role=A）。
  // 为什么只维护 Top20：页面只展示 20 条；旧实现把全部记录物化成事件对象再全量 sort，
  // 全量窗口/长驻实例下事件数上万次分配与 O(N log N) 排序都白做。这里按时间降序维护有界数组，
  // 只有能进入 Top20 的记录才构造事件对象；同时间戳保持插入序（与稳定排序一致）。
  const EVENT_LIMIT = 20
  const topEvents = []
  const pushEvent = (t, build) => {
    const worst = topEvents.length >= EVENT_LIMIT ? topEvents[EVENT_LIMIT - 1].t : -Infinity
    if (t <= worst) return
    const ev = build()
    let i = topEvents.length
    while (i > 0 && topEvents[i - 1].t < t) i--
    topEvents.splice(i, 0, { t, ev })
    if (topEvents.length > EVENT_LIMIT) topEvents.pop()
  }
  // 模型列显示"实际调用的模型名"：A 记录由 recordAToolCall 写入真实会话模型（如 deepseek-v4-flash-vision-exp）；
  // 仅历史内部标签（'A'/'A(supervisor)'/'主模型(supervisor)'/'主模型'）清洗为"主模型"，不暴露角色码
  const isALabel = (v) => ['A', 'A(supervisor)', '主模型(supervisor)', '主模型'].includes(String(v ?? ''))
  for (const name of ['attempts', 'decisions', 'tasks', 'usage']) {
    // usage 已在上面取过全量数组：直接复用，避免同一请求第三次扫描 12MB+ 的用量日志
    const rows = name === 'usage' ? usage : service.store.query(name, () => true)
    for (let ri = 0; ri < rows.length; ri++) {
      const r = rows[ri]
      if (name === 'usage' && r.role !== 'A') continue
      const t = name === 'usage' ? usageTimes[ri] : Date.parse(r.at ?? r.createdAt ?? '')
      if (!Number.isFinite(t)) continue
      // 事件流与图表共用同一个时间窗口：此前只过滤桶、不过滤事件——选 24h 时
      // 图表是 24h、下面的「时间线」却仍列着一个月前的事件（同一页两套时间口径，
      // 用户无法判断"时间维度"到底生效在哪些区域）。窗口外的记录整行跳过。
      if (t < startMs || t > now) continue
      // 已满 20 条且该条不晚于当前最旧入选记录 → 不可能进入 Top20，连对象都不构造
      if (topEvents.length >= EVENT_LIMIT && t <= topEvents[EVENT_LIMIT - 1].t) continue
      // tasks 事件同样按节点实际映射展示状态（running+全终态 → review/failed，与任务列表一致）
      let status = r.status ?? null
      if (name === 'tasks' && status === 'running') {
        const ns = service.store.taskNodes(r.id).filter((n) => n.type !== 'planning')
        const completed = ns.filter((n) => ['complete', 'accepted'].includes(n.status)).length
        const failed = ns.filter((n) => (n.status ?? '').startsWith('failed')).length
        if (ns.length > 0 && completed + failed === ns.length) status = failed > 0 ? 'failed' : 'review'
      }
      pushEvent(t, () => ({
        time: new Date(t).toISOString(), kind: name, id: r.id,
        model: r.role === 'A' ? (isALabel(r.model) ? '主模型' : r.model ?? null) : (r.model ?? null),
        status, tier: r.tier ?? null,
        nodeId: r.nodeId ?? null, taskId: r.taskId ?? r.id ?? null, cost: r.cost ?? null,
        next_action: r.next_action ?? null, precheck: r.precheck === true // 预检拦截标记
      }))
    }
  }
  const events = topEvents.map((x) => x.ev)
  // bucket 回传：页面据此格式化 x 轴标签（天桶显示 MM-DD，小时桶显示 HH）
  return { hours, bucket: bucketMs === 86400000 ? 'day' : 'hour', points, events, now: new Date().toISOString() }
}

/**
 * 看门狗管理页：自包含 HTML+JS（无外部依赖），
 * 与主控制台共用 BASE_CSS；数据面 /api/watchdog/*（rules/runs/targets/windows + POST action 白名单）。
 * 导出供测试校验脚本语法（同 renderPage）。入口：DSH 侧边栏按钮 / /cortex watchdog ui。
 */
/**
 * 看门狗管理页（；重设计：卡片列表 + SVG 线稿图标 + toast/SSE 体验）。
 * 自包含 HTML+JS（无外部依赖），与主控制台共用 BASE_CSS；
 * 数据面 /api/watchdog/*（rules/runs/targets/windows + POST action 白名单）——服务端零改动。
 * 导出供测试校验脚本语法（同 renderPage）。入口：DSH 侧边栏按钮 / /cortex watchdog ui。
 */
export function renderWatchdogPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>看门狗 · Cortex</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${BASE_CSS}
/* ── 看门狗页私有样式（卡片列表 + SVG 图标；清除旧表格式样与死 CSS） ── */
main{max-width:960px}
.brand{display:flex;align-items:center;gap:9px}
.brand svg{flex:none;color:var(--accent)}
.brand h1{font-size:17px;margin:0}
.brand h1 small{color:var(--dim);font-size:12px;font-weight:400;margin-left:8px}
#live{color:var(--dim);font-size:12px}
#live::before{content:'';display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--warn);margin-right:5px;vertical-align:1px;animation:blink 1.4s ease-in-out infinite}
#live.on::before{background:var(--ok);animation:none}
#themeBtn{width:32px;height:32px;padding:0;font-size:14px;line-height:1}
.kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:14px}
@media(max-width:760px){.kpi-grid{grid-template-columns:repeat(2,1fr)}}
.new-sec{border:1px solid var(--line);border-radius:10px;margin-bottom:14px;overflow:hidden;background:var(--panel)}
.new-head{display:flex;align-items:center;gap:8px;padding:10px 14px;cursor:pointer;user-select:none}
.new-head:hover{background:rgba(77,163,255,.06)}
.new-head .t{font-weight:600;margin:0 auto 0 0}
.chev{transition:transform .15s;flex:none}
.new-sec:not(.closed) .chev{transform:rotate(180deg)}
.new-body{padding:12px 14px 14px;border-top:1px solid var(--line);display:grid;gap:12px}
.new-sec.closed .new-body{display:none}
.f2{display:grid;grid-template-columns:104px 1fr;gap:8px 12px;align-items:center}
.f2>label{color:var(--dim);font-size:13px;text-align:right;white-space:nowrap}
.f2 .fld{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.f2 input[type=text],.f2 input[type=number],.f2 select,.f2 textarea{flex:1;min-width:120px}
.f2 input.w-90{flex:none;width:90px}.f2 input.w-txt{flex:none;width:220px}
.f2 textarea{min-height:56px;resize:vertical}
.f2 .hint{grid-column:2;color:var(--dim);font-size:12px;margin-top:-2px}
.radios{display:flex;gap:18px;flex-wrap:wrap}
.radios label{display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--text);white-space:nowrap}
.chips{display:flex;gap:6px;flex-wrap:wrap}
.chip{padding:2px 10px;border:1px solid var(--line);border-radius:13px;background:var(--bg);color:var(--dim);font-size:12px;cursor:pointer;user-select:none}
.chip.on{background:var(--accent);border-color:var(--accent);color:#fff}
.btn-primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:500}
.btn-primary:hover{color:#fff;filter:brightness(1.08)}
.btn-ghost{background:transparent;border-color:transparent;color:var(--dim)}
.btn-ghost:hover{color:var(--text);border-color:var(--line)}
.icon-btn{width:26px;height:26px;padding:0;display:inline-flex;align-items:center;justify-content:center;border-radius:7px}
.icon-btn:hover{color:var(--accent);border-color:var(--accent)}
.icon-btn.danger:hover{color:var(--bad);border-color:var(--bad)}
.sec-h{display:flex;align-items:center;gap:8px;margin:18px 0 8px}
.sec-h h2{font-size:14px;color:var(--accent);margin:0 auto 0 0}
.sec-h .kpi{font-size:12px}
.rule-list{display:flex;flex-direction:column;gap:8px}
.rule-card{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px 14px}
.rule-card:hover{border-color:var(--accent)}
.rc-head{display:flex;align-items:center;gap:8px}
.rc-ic{flex:none;color:var(--dim);display:inline-flex}
.rc-name{font-weight:600;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rc-target{color:var(--dim);font-size:12px;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rc-state{margin-left:auto;flex:none}
.rc-ops{display:flex;gap:3px;margin-left:10px;flex:none}
.rc-meta{color:var(--dim);font-size:12px;margin-top:5px;display:flex;flex-wrap:wrap;gap:3px 10px;line-height:1.6}
.rc-meta .m{display:inline-flex;align-items:center;gap:4px}
.rc-eval{margin-top:3px;flex-basis:100%}
.rc-eval details{color:var(--dim)}
.rc-eval summary{cursor:pointer}
.rc-eval ul{margin:4px 0;padding-left:18px}
.rc-eval .rem{color:var(--accent)}
.empty{color:var(--dim);text-align:center;padding:24px 0;font-size:13px}
.win-panel{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.run-table{width:100%;border-collapse:collapse}
.run-table th,.run-table td{padding:5px 10px;border-bottom:1px solid var(--line);text-align:left;font-size:12px;vertical-align:top}
.run-table th{color:var(--dim);font-weight:500}
#toast{position:fixed;top:14px;right:16px;z-index:50;display:flex;flex-direction:column;gap:8px;pointer-events:none}
.toast{background:var(--panel);border:1px solid var(--line);border-left:3px solid var(--ok);border-radius:8px;padding:8px 14px;font-size:13px;box-shadow:0 6px 18px rgba(0,0,0,.3);animation:slide-in .18s ease-out}
.toast.bad{border-left-color:var(--bad)}
@keyframes slide-in{from{opacity:0;transform:translateX(10px)}to{opacity:1}}
</style></head><body>
<header>
  <div class="brand" id="brandic"></div>
  <h1>看门狗 <small>定时任务注入 · 目标达成改进循环</small></h1>
  <span class="spacer"></span>
  <span class="kpi" id="live">连接中…</span>
  <!-- 与主控制台昼夜切换图标一致（☀️ 暗色态/🌙 亮色态——applyTheme 驱动文本） -->
  <button id="themeBtn" title="切换昼夜主题">☀️</button>
  <a href="/">← Cortex 控制台</a>
</header>
<main>
  <div class="kpi-grid">
    <div class="card"><div class="v" id="kpiRules">–</div><div class="k">规则总数</div></div>
    <div class="card"><div class="v" id="kpiActive">–</div><div class="k">激活中</div></div>
    <div class="card"><div class="v" id="kpiToday">–</div><div class="k">今日触发</div></div>
    <div class="card"><div class="v" id="kpiNext">–</div><div class="k">下次触发</div></div>
  </div>

  <div class="new-sec closed" id="newSec">
    <div class="new-head" id="newToggle">
      <span class="rc-ic" id="icPlus"></span>
      <span class="t">新建规则</span>
      <span class="chev" id="icChev"></span>
    </div>
    <div class="new-body">
      <div class="f2">
        <label>目标工作区</label>
        <div class="fld"><select id="tgtWs"><option value="">— 选择工作区（或下方指定对话）—</option></select>
          <button class="btn-ghost mini" id="wsAddToggle">＋ 新增工作区</button>
          <span class="fld" id="wsAddForm" style="display:none;flex:1 1 100%">
            <input class="w-txt" id="wsPath" type="text" placeholder="目录绝对路径（如 E:\workspace\dsh\Cortex）" style="flex:2;min-width:200px">
            <button class="mini" id="wsPick" title="用系统文件夹选择窗口定位（仅能取到目录名，需补全盘符路径）">选择…</button>
            <input class="w-txt" id="wsTitle" type="text" placeholder="标题（可选）" style="flex:1">
            <button class="mini" id="wsAddOk">新增</button>
            <button class="mini btn-ghost" id="wsAddCancel">取消</button>
          </span>
        </div>
        <label>目标对话</label>
        <div class="fld"><select id="tgtSession"><option value="">— 最新对话（工作区自动取最新）—</option></select>
          <span class="hint" style="flex:none" id="newWsHint"></span></div>
        <label>类型</label>
        <div class="radios">
          <label><input type="radio" name="kind" value="task" checked> 定时任务</label>
          <label><input type="radio" name="kind" value="goal"> 目标循环</label>
          <label><input type="radio" name="kind" value="list"> 任务列表</label>
        </div>
      </div>
      <div class="f2" id="taskFld">
        <label>触发方式</label>
        <div class="fld">
          <select id="trigKind">
            <option value="every">每隔一定时间</option>
            <option value="at">固定时刻</option>
            <option value="after">延迟一段时间</option>
          </select>
          <input class="w-90" id="trigEvery" type="number" min="300" placeholder="秒(≥300)">
          <input class="w-txt" id="trigAt" type="datetime-local" style="display:none">
          <input class="w-90" id="trigAfter" type="number" min="1" placeholder="秒" style="display:none">
        </div>
        <label>任务文本</label>
        <div class="fld"><textarea id="taskText" placeholder="要注入对话的任务内容（模型看到并执行）。"></textarea></div>
        <label>次数</label>
        <div class="fld"><input class="w-90" id="count" type="number" min="1" placeholder="上限（可选）">
          <input class="w-txt" id="name" type="text" placeholder="名称（可选）"></div>
      </div>
      <!-- 生效起止（任务/目标循环共用；任务列表不开放起止——后端 add-task-list 无此参数） -->
      <div class="f2" id="boundFld">
        <label>生效起止</label>
        <div class="fld">
          <input class="w-txt" id="startAt" type="datetime-local" title="生效开始（可选）">
          <span class="hint" style="flex:none">至</span>
          <input class="w-txt" id="endAt" type="datetime-local" title="定时中止（可选）">
          <span class="hint" style="flex:none">留空=不限制；到点后规则自动中止</span>
        </div>
      </div>
      <div class="f2" id="listFld" style="display:none">
        <label>任务列表</label>
        <div class="fld" style="align-items:stretch">
          <div id="taskRows" style="display:flex;flex-direction:column;gap:6px;flex:1"></div>
        </div>
        <label></label>
        <div class="fld"><button type="button" class="mini btn-ghost" id="taskAdd">＋ 添加任务</button>
          <input class="w-txt" id="listName" type="text" placeholder="名称（可选）"></div>
        <div class="hint">按顺序逐条执行：前一条在执行对话中完成后，自动注入下一条；支持增删与上下调整顺序。</div>
      </div>
      <div class="f2" id="goalFld" style="display:none">
        <label>目标文本</label>
        <div class="fld"><textarea id="goalText" placeholder="多个目标用 || 分隔，如：修复崩溃 || 补充单元测试"></textarea></div>
        <div class="hint">模型将围绕目标客观评估对话产出；未达成时把改进意见回注对话继续执行，直至目标达成或轮次耗尽。</div>
        <label>轮次</label>
        <div class="fld"><input class="w-90" id="rounds" type="number" min="1" value="5" title="目标循环轮次上限">
          <span class="hint" style="flex:none">上限</span>
          <input class="w-90" id="interval" type="number" min="300" placeholder="周期(≥300)">
          <span class="hint" style="flex:none">防停摆周期（秒）</span></div>
        <label>评估模型</label>
        <div class="fld"><input class="w-txt" id="evalModel" type="text" placeholder="留空=自动（会话模型/最强模型）" style="flex:1">
          <span class="hint" style="flex:none">可选模型 id，如 deepseek-v4-pro / qwen4</span></div>
        <label>选项</label>
        <div class="fld">
          <label style="display:flex;align-items:center;gap:5px"><input type="checkbox" id="goalEvery"> 每周期复注</label>
          <label style="display:flex;align-items:center;gap:5px"><input type="checkbox" id="goalNotify" checked> 达成通知</label>
          <input class="w-txt" id="goalName" type="text" placeholder="名称（可选）">
        </div>
      </div>
      <div class="f2">
        <label></label>
        <div class="fld">
          <button class="btn-primary" id="addBtn">创建</button>
          <button class="btn-ghost" id="cancelBtn">取消</button>
          <span class="hint" id="addHint"></span>
        </div>
      </div>
    </div>
  </div>

  <div class="sec-h"><h2>规则</h2><span class="kpi" id="ruleCount"></span><button class="icon-btn" id="refreshRules"></button></div>
  <div class="rule-list" id="rules"><div class="empty">加载中…</div></div>

  <div class="sec-h"><h2>工作区间</h2><span class="kpi">任务仅在设定的时间段与星期内触发</span></div>
  <div class="panel win-panel">
    <span class="kpi" style="flex:1;min-width:120px">对所有任务全局生效（22:00-06:00 跨天 或 09:00-18:00 当日）：</span>
    <input class="w-90" id="winStart" type="text" placeholder="22:00">
    <span style="color:var(--dim)">–</span>
    <input class="w-90" id="winEnd" type="text" placeholder="06:00">
    <div class="chips" id="winDays"></div>
    <!-- 设置/清除按钮同容器（flex 项不可拆散——原为独立 flex 子项，换行时被分开） -->
    <span class="fld" style="flex:none;gap:4px">
      <button class="mini" id="winSet">设置</button>
      <button class="mini btn-ghost" id="winClear">清除</button>
    </span>
  </div>
  <div class="win-cur kpi" id="winCur"></div>

  <div class="sec-h"><h2>运行记录</h2><button class="icon-btn" id="refreshRuns"></button><span class="kpi" id="runCount"></span></div>
  <div class="panel" style="overflow-x:auto"><table class="run-table" id="runs"><thead><tr><th style="width:110px">时间</th><th style="width:90px">类型</th><th>规则</th><th>摘要</th></tr></thead><tbody><tr><td colspan="4" class="empty">加载中…</td></tr></tbody></table></div>
</main>
<div id="toast"></div>
<script>
/* 图标 SVG 线稿（stroke=currentColor，亮暗主题自动适配；无 emoji/无外部依赖） */
var ICON = {
  shield: '<svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 1.8l6 2.4v4.2c0 3.6-2.4 6.6-6 7.8-3.6-1.2-6-4.2-6-7.8V4.2z"/><path d="M9 6v3.2l2 1.2"/></svg>',
  clock: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><path d="M8 4.8V8l2.2 1.4"/></svg>',
  target: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><circle cx="8" cy="8" r="6.2"/><circle cx="8" cy="8" r="3.2"/><circle cx="8" cy="8" r="0.7" fill="currentColor" stroke="none"/></svg>',
  list: '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M3 4.2h2.4M6.5 4.2h6.5M3 8h2.4M6.5 8h6.5M3 11.8h2.4M6.5 11.8h6.5"/></svg>',
  plus: '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M7 2.5v9M2.5 7h9"/></svg>',
  chev: '<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 5l4 4 4-4"/></svg>',
  run: '<svg width="13" height="13" viewBox="0 0 14 14" fill="currentColor"><path d="M4 2.6l7 4.4-7 4.4z"/></svg>',
  pause: '<svg width="13" height="13" viewBox="0 0 14 14" fill="currentColor"><path d="M4 2.5h2.2v9H4zM7.8 2.5H10v9H7.8z"/></svg>',
  trash: '<svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M2.5 4h9M5.5 2.5h3M4 4l.6 7.5h4.8L10 4M5.8 6v3.6M8.2 6v3.6"/></svg>',
  refresh: '<svg width="13" height="13" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M11.8 7a4.8 4.8 0 1 1-1.4-3.4M11.8 1.8v2.6H9.2"/></svg>'
}
function ic(name){ return ICON[name] || '' }
var $ = function(s){ return document.querySelector(s) }
function esc(v){ return String(v == null ? '' : v).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;') }
async function api(path, opts){
  var r = await fetch(path, opts)
  var d = null
  try { d = await r.json() } catch(e){ /* 非 JSON 响应（网关错误页等）→ d=null，走下方 HTTP 状态报错 */ }
  if (!r.ok || !d || d.ok === false) throw new Error((d && d.error) || ('HTTP ' + r.status))
  return d
}
function post(body){ return api('/api/watchdog', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) }) }
function toast(msg, ok){
  var box = $('#toast')
  var el = document.createElement('div')
  el.className = 'toast' + (ok === false ? ' bad' : '')
  el.textContent = String(msg)
  box.appendChild(el)
  setTimeout(function(){ el.remove() }, 2600)
}
// failed：评估连续失败终态（服务端会置 failed，旧页面缺此键显示英文原值）
var ST = { active:'激活', paused:'暂停', done:'完成', exhausted:'轮次耗尽', expired:'已中止', failed:'失败' }
function pad(n){ return (n < 10 ? '0' : '') + n }
function fmtT(iso){
  if(!iso) return '-'
  var d = new Date(iso)
  if (isNaN(d)) return String(iso)
  return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
}
function isToday(iso){
  if(!iso) return false
  var d = new Date(iso), n = new Date()
  return !isNaN(d) && d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
}
/* ── KPI ── */
function kpiUpdate(rules, runs, stats){
  var active = rules.filter(function(r){ return r.state === 'active' }).length
  // 今日触发：服务端按完整保留流水统计（stats.todayTriggers）；缺 stats（旧服务端/接口降级）才回退到
  // 本地 runs 过滤。旧实现只用最近 20 条 runs 计算 → 运行超过 20 条时今日计数被低估。
  var today = stats && typeof stats.todayTriggers === 'number'
    ? stats.todayTriggers
    : runs.filter(function(r){ return isToday(r.at) && ['inject','manual','remedy'].indexOf(r.type) >= 0 }).length
  var next = rules
    .filter(function(r){ return r.nextFireAt })
    .map(function(r){ return new Date(r.nextFireAt) })
    .filter(function(d){ return !isNaN(d) })
    .sort(function(a,b){ return a - b })[0]
  $('#kpiRules').textContent = rules.length
  $('#kpiActive').textContent = active
  $('#kpiToday').textContent = today
  $('#kpiNext').textContent = next ? fmtT(next.toISOString()) : '—'
  $('#ruleCount').textContent = rules.length ? (rules.length + ' 条') : ''
  // 运行计数取完整统计（旧实现写死"近 N 条"=当前页 20 条上限，看起来像全部流水）
  $('#runCount').textContent = stats && typeof stats.total === 'number'
    ? ('流水 ' + stats.total + ' 条')
    : (runs.length ? ('近 ' + runs.length + ' 条') : '')
}
/* ── 规则卡片 ── */
function ruleMeta(r){
  var m = []
  var p = r.progress || {}
  if (r.kind === 'schedule'){
    var sc = r.schedule || {}
    var f = sc.everySeconds ? ('每隔 ' + sc.everySeconds + ' 秒') : sc.at ? ('固定 ' + sc.at) : ('延迟 ' + (sc.afterSeconds || 0) + ' 秒')
    m.push(f)
    m.push('触发 ' + (p.fires || p.triggered || 0) + (sc.count ? ('/' + sc.count) : '') + ' 次')
    if (r.nextFireAt) m.push('下次 ' + fmtT(r.nextFireAt))
    // 起止时间：此前只显示 endAt；startAt 在页面表单/元信息都不可见（后端早已支持）→ 补齐展示
    if (sc.startAt) m.push('起 ' + fmtT(sc.startAt))
    m.push(sc.endAt ? ('止 ' + fmtT(sc.endAt)) : '不限结束')
  } else if (r.kind === 'task-list'){
    var tasks = r.tasks || []
    var done = p.doneCount || 0
    m.push('完成 ' + done + '/' + tasks.length + (tasks.length ? (' · 当前：' + String(tasks[Math.min(p.currentIndex || 0, tasks.length - 1)] || '').slice(0, 40)) : ''))
  } else if (r.kind === 'goal-loop') {
    m.push('轮次 ' + (p.rounds || 0) + '/' + (r.goal && r.goal.maxRounds || 5))
    // 目标循环元信息补齐：防停摆周期、评估模型、起止（后端/CLI 已支持但页面此前不展示）
    if (r.goal && r.goal.mode === 'every') m.push('周期 ' + (r.goal.intervalSeconds || 300) + ' 秒')
    if (r.goal && r.goal.evalModel) m.push('评估模型 ' + r.goal.evalModel)
    if (r.goal && r.goal.startAt) m.push('起 ' + fmtT(r.goal.startAt))
    if (r.goal && r.goal.endAt) m.push('止 ' + fmtT(r.goal.endAt))
    var ev = r.lastEval
    if (ev) m.push('评估 ' + fmtT(ev.at) + ' · score ' + (Number(ev.score) || 0).toFixed(2) + (ev.met ? ' · 已达成' : ' · 未达成'))
  } else {
    // 其它未知类型：不假定是 goal-loop（原 else 分支把未知类型当目标循环渲染，字段缺失会得到 "轮次 0/5" 的误导信息）
    m.push('状态 ' + (ST[r.state] || r.state || '-'))
  }
  return m
}
function evalDetailsHtml(r){
  var ev = r.lastEval
  if (!ev) return ''
  var issues = (ev.issues || []).slice(0, 5).map(function(i){
    return '<li>' + (i.goal ? '[' + esc(i.goal) + '] ' : '') + esc(i.issue) + (i.suggestion ? (' → ' + esc(i.suggestion)) : '') + '</li>'
  }).join('')
  return '<details><summary>评估详情</summary><div style="margin-top:4px;line-height:1.7">'
    + esc(ev.summary || '').slice(0, 200)
    + (issues ? '<ul>' + issues + '</ul>' : '')
    + (ev.remediation ? ('<div class="rem">改进意见: ' + esc(ev.remediation).slice(0, 200) + '</div>') : '')
    + '</div></details>'
}
function ruleCard(r){
  var name = r.name || '未命名规则'
  var target = r.targetLabel || '—'
  var ops = ''
  if (['done','exhausted','expired'].indexOf(r.state) < 0){
    ops += '<button class="icon-btn" data-a="run" data-id="' + esc(r.id) + '" title="立即运行">' + ic('run') + '</button>'
  }
  if (r.state === 'active') ops += '<button class="icon-btn" data-a="pause" data-id="' + esc(r.id) + '" title="暂停">' + ic('pause') + '</button>'
  if (r.state === 'paused') ops += '<button class="icon-btn" data-a="resume" data-id="' + esc(r.id) + '" title="恢复">' + ic('run') + '</button>'
  ops += '<button class="icon-btn danger" data-a="remove" data-id="' + esc(r.id) + '" data-name="' + esc(name) + '" title="删除">' + ic('trash') + '</button>'
  // failed（评估连续失败终态）与 expired 同色（bad）；旧实现漏 failed 分类
  var stateCls = r.state === 'active' ? 'ok' : r.state === 'done' ? 's' : r.state === 'exhausted' ? 'warn' : (r.state === 'expired' || r.state === 'failed') ? 'bad' : ''
  var meta = ruleMeta(r).map(function(m){ return '<span class="m">' + esc(m) + '</span>' }).join('')
  var ev = (r.kind === 'goal-loop' && r.lastEval) ? ('<div class="rc-eval">' + evalDetailsHtml(r) + '</div>') : ''
  return '<div class="rule-card">'
    + '<div class="rc-head">'
    + '<span class="rc-ic">' + ic(r.kind === 'goal-loop' ? 'target' : r.kind === 'task-list' ? 'list' : 'clock') + '</span>'
    + '<span class="rc-name" title="' + esc(name) + '">' + esc(name) + '</span>'
    + '<span class="rc-target" title="' + esc(target) + '">' + esc(target) + '</span>'
    + '<span class="rc-state"><span class="tag ' + stateCls + '">' + (ST[r.state] || r.state) + '</span></span>'
    + '<span class="rc-ops">' + ops + '</span>'
    + '</div>'
    + '<div class="rc-meta">' + meta + ev + '</div>'
    + '</div>'
}
var runsCache = []
var rulesCache = []
var statsCache = null
function renderCards(rules){
  $('#rules').innerHTML = rules.length
    ? rules.map(ruleCard).join('')
    : '<div class="empty">暂无规则——点击上方「新建规则」创建第一条</div>'
}
/* 保存最近 rules/runs/stats 供 KPI 联动（全量重绘，数据量小） */
function refreshAll(){
  api('/api/watchdog/rules').then(function(d){
    rulesCache = d.rules || []
    renderCards(rulesCache)
    kpiUpdate(rulesCache, runsCache, statsCache)
  }).catch(function(e){ toast('加载规则失败: ' + e.message, false) })
  api('/api/watchdog/runs?limit=20').then(function(d){
    runsCache = d.runs || []
    statsCache = d.stats || null
    kpiUpdate(rulesCache, runsCache, statsCache)
    var tb = $('#runs tbody')
    if (!runsCache.length){ tb.innerHTML = '<tr><td colspan="4" class="empty">暂无运行记录</td></tr>'; return }
    // 规则列显示可读名：新流水自带 ruleName 快照；旧流水用当前规则列表回填；规则已删回退 id
    var nameOf = {}
    rulesCache.forEach(function(r){ if (r.id) nameOf[r.id] = r.name })
    tb.innerHTML = runsCache.map(function(r){
      var ev = r.eval ? ('score ' + (Number(r.eval.score) || 0).toFixed(2) + (r.eval.met ? ' ✔' : ' ✘')) : ''
      var rn = r.ruleName || nameOf[r.ruleId] || String(r.ruleId || '-').slice(0, 16)
      return '<tr><td class="kpi">' + fmtT(r.at) + '</td><td><span class="tag">' + esc(r.type) + '</span></td>'
        + '<td class="kpi" title="' + esc(String(r.ruleId || '')) + '">' + esc(rn) + '</td>'
        + '<td class="kpi" style="max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc((r.detail || '') + ' ' + ev).slice(0, 90) + '</td></tr>'
    }).join('')
  }).catch(function(e){ toast('加载运行记录失败: ' + e.message, false) })
}
/* ── 目标工作区/对话 ── */
var lastTargets = null
async function loadTargets(){
  var d = await api('/api/watchdog/targets')
  lastTargets = d
  var wsSel = $('#tgtWs'), sesSel = $('#tgtSession')
  wsSel.innerHTML = '<option value="">— 选择工作区（或下方指定对话）—</option>'
  if (d.workspaces.length === 0){
    wsSel.innerHTML += '<option value="" disabled>（暂无工作区——请先在 DSH 侧边栏新建）</option>'
  }
  d.workspaces.forEach(function(w){ wsSel.innerHTML += '<option value="' + esc(w.id) + '">' + esc(w.title || w.path) + '（对话 ' + w.sessionCount + '）</option>' })
  // 反馈④：会话按所选工作区联动（历史/离线会话经持久化头部补全）
  var fillSessions = function(){
    var ws = d.workspaces.find(function(w){ return String(w.id) === String($('#tgtWs').value) })
    var pool = ws ? ws.sessions.map(function(id){ return d.sessions.find(function(x){ return String(x.id) === String(id) }) }).filter(Boolean) : d.sessions
    sesSel.innerHTML = '<option value="">— 最新对话（工作区自动取最新）—</option>'
    pool.forEach(function(s){
      var label = s.title || ((s.cwd || '').split(/[\\/]/).filter(Boolean).pop() || '') || ''
      label = (label + ' · ' + String(s.id).slice(0, 8)).replace(/^ · /, '')
      sesSel.innerHTML += '<option value="' + esc(s.id) + '">' + esc(label) + '</option>'
    })
  }
  fillSessions()
  wsSel.onchange = fillSessions
  $('#newWsHint').textContent = d.workspaces.length ? '' : '无可用工作区？点击「＋ 新增工作区」或到 DSH 侧边栏新建' 
}
/* ── 工作区间 ── */
var WEEK = ['日','一','二','三','四','五','六']
function renderDayChips(){
  var box = $('#winDays')
  box.innerHTML = ''
  for (var i = 0; i < 7; i++){
    var c = document.createElement('span')
    c.className = 'chip' + (i === 0 ? ' on' : '')
    c.textContent = WEEK[i]
    c.dataset.d = String(i)
    box.appendChild(c)
  }
}
function selDays(){
  return [].map.call(document.querySelectorAll('#winDays .chip.on'), function(c){ return c.dataset.d })
}
function winCurUpdate(list){
  var cur = list.filter(function(w){ return !w.deleted })
  $('#winCur').textContent = cur.length
    ? ('当前配置：' + cur.map(function(w){ return w.start + '-' + w.end + (w.days ? '（周' + w.days.map(function(d){ return WEEK[Number(d)] }).join('·') + '）' : '（每天）') }).join('；'))
    : '未配置任何工作区间——任务全天可执行'
}
async function loadWindows(){
  var d = await api('/api/watchdog/windows')
  winCurUpdate(d.windows || [])
}
/* ── 新建规则表单 ── */
// datetime-local 值（本地时间）→ ISO；空值 → null（后端 Date.parse 两代都接受，ISO 不受浏览器时区字符串歧义影响）
function isoOf(v){ if (!v) return null; var d = new Date(v); return isNaN(d) ? v : d.toISOString() }
function fieldSwap(){
  var kind = document.querySelector('input[name="kind"]:checked').value
  $('#taskFld').style.display = kind === 'task' ? '' : 'none'
  $('#goalFld').style.display = kind === 'goal' ? '' : 'none'
  $('#listFld').style.display = kind === 'list' ? '' : 'none'
  // 生效起止任务/目标循环开放（后端两者都支持 startAt/endAt）；任务列表后端无此参数 → 隐藏
  $('#boundFld').style.display = kind === 'list' ? 'none' : ''
}
function trigSwap(){
  var v = $('#trigKind').value
  $('#trigEvery').style.display = v === 'every' ? '' : 'none'
  $('#trigAt').style.display = v === 'at' ? '' : 'none'
  $('#trigAfter').style.display = v === 'after' ? '' : 'none'
}
async function addRule(){
  var wsId = $('#tgtWs').value, sesId = $('#tgtSession').value
  var target = {}
  if (wsId) target.workspaceId = wsId
  if (sesId) target.sessionId = sesId
  var kind = document.querySelector('input[name="kind"]:checked').value
  var goal = kind === 'goal'
  var body, text
  if (goal){
    text = $('#goalText').value.trim()
    if (!text){ toast('请填写目标文本（多个目标用 || 分隔）', false); return }
    body = { action:'add-goal', target, text: $('#taskText').value.trim(), name: $('#goalName').value.trim() || null,
      objectives: text.split('||').map(function(s){ return s.trim() }).filter(Boolean),
      maxRounds: Number($('#rounds').value) || null,
      intervalSeconds: Number($('#interval').value) || null,
      // 页面补齐后端已有能力：评估模型（CLI --eval 同源）+ 起止时间（定时中止）
      evalModel: $('#evalModel').value.trim() || null,
      startAt: isoOf($('#startAt').value), endAt: isoOf($('#endAt').value),
      every: $('#goalEvery').checked, notify: $('#goalNotify').checked }
  } else if (kind === 'list'){
    var rows = [].map.call(document.querySelectorAll('#taskRows .tk'), function(i){ return i.value.trim() }).filter(Boolean)
    if (!rows.length){ toast('请至少添加一条任务', false); return }
    body = { action:'add-task-list', target, tasks: rows, name: $('#listName').value.trim() || null }
  } else {
    text = $('#taskText').value.trim()
    if (!text){ toast('请填写任务文本', false); return }
    var v = $('#trigKind').value
    body = { action:'add-task', target, text, name: $('#name').value.trim() || null,
      everySeconds: v === 'every' ? (Number($('#trigEvery').value) || null) : null,
      at: v === 'at' ? ($('#trigAt').value.trim() || null) : null,
      afterSeconds: v === 'after' ? (Number($('#trigAfter').value) || null) : null,
      count: Number($('#count').value) || null,
      // 页面补齐后端已有能力：生效起止（startAt/endAt 透传到 add-task schedule）
      startAt: isoOf($('#startAt').value), endAt: isoOf($('#endAt').value) }
  }
  try {
    var r = await post(body)
    toast('已创建规则 ' + String(r.result.id).slice(0, 24))
    $('#addHint').textContent = ''
    $('#taskText').value = ''; $('#goalText').value = ''; $('#name').value = ''; $('#goalName').value = ''
    $('#evalModel').value = ''; $('#startAt').value = ''; $('#endAt').value = ''
    refreshAll(); loadTargets(); loadWindows()
  } catch (e){
    toast('创建失败: ' + e.message, false)
  }
}
/* ── 事件绑定 ── */
$('#brandic').innerHTML = ic('shield')
$('#icPlus').innerHTML = ic('plus')
$('#icChev').innerHTML = ic('chev')
$('#refreshRules').innerHTML = ic('refresh')
$('#refreshRuns').innerHTML = ic('refresh')
/* 任务列表编辑器（反馈⑥）：行内增删与上下调整顺序 */
function addTaskRow(text){
  var box = $('#taskRows')
  var row = document.createElement('div')
  row.className = 'fld'
  row.style.cssText = 'gap:4px'
  row.innerHTML = '<input type="text" class="tk" style="flex:1" placeholder="任务内容">'
    + '<button type="button" class="icon-btn up" title="上移">↑</button>'
    + '<button type="button" class="icon-btn dn" title="下移">↓</button>'
    + '<button type="button" class="icon-btn danger rm" title="删除">✕</button>'
  if (text) row.querySelector('.tk').value = text
  row.querySelector('.up').onclick = function(){
    var prev = row.previousElementSibling
    if (prev) box.insertBefore(row, prev)
  }
  row.querySelector('.dn').onclick = function(){
    var next = row.nextElementSibling
    if (next) box.insertBefore(next, row)
  }
  row.querySelector('.rm').onclick = function(){ row.remove() }
  box.appendChild(row)
}
$('#taskAdd').onclick = function(){ addTaskRow('') }
fieldSwap(); trigSwap()
$('#newToggle').onclick = function(){
  $('#newSec').classList.toggle('closed')
}
document.querySelectorAll('input[name="kind"]').forEach(function(r){ r.onchange = fieldSwap })
$('#trigKind').onchange = trigSwap
// 反馈③：点击时间输入框→原生时间选择器（Chrome showPicker）
$('#trigAt').addEventListener('click', function(){ if (this.showPicker) try { this.showPicker() } catch(e){} })
// 反馈①：系统文件夹选择窗口（File System Access API——浏览器只暴露目录名，
// 额外请求绝对路径只能由宿主目录选择器提供（独立端口页面无此 API），故回填目录名+提示补全路径
$('#wsPick').onclick = async function(){
  if (!window.showDirectoryPicker){ toast('当前浏览器不支持系统文件夹选择，请手动输入绝对路径', false); return }
  try {
    var h = await window.showDirectoryPicker()
    $('#wsPath').value = h.name
    toast('已选择目录「' + h.name + '」——请在左侧路径框补全完整盘符路径', false)
    $('#wsPath').focus()
  } catch(e){} // 用户取消选择：无动作
}
// 反馈③：新增工作区=DSH 侧边栏同款交互（内联表单 + 同一 workspaceRegistry 写路径）
$('#wsAddToggle').onclick = function(e){
  e.stopPropagation()
  $('#wsAddForm').style.display = $('#wsAddForm').style.display === 'none' ? '' : 'none'
}
$('#wsAddCancel').onclick = function(){ $('#wsAddForm').style.display = 'none' }
$('#wsAddOk').onclick = function(){
  var p = $('#wsPath').value.trim()
  if (!p){ toast('请填写工作区目录路径', false); return }
  post({ action: 'ws-add', path: p, title: $('#wsTitle').value.trim() || undefined }).then(function(){
    toast('工作区已就绪')
    $('#wsPath').value = ''; $('#wsTitle').value = ''; $('#wsAddForm').style.display = 'none'
    loadTargets()
  }).catch(function(err){ toast('新增失败: ' + err.message, false) })
}
$('#addBtn').onclick = addRule
$('#cancelBtn').onclick = function(){ $('#newSec').classList.add('closed') }
$('#rules').addEventListener('click', function(e){
  var b = e.target.closest('[data-a]')
  if (!b) return
  var a = b.dataset.a, id = b.dataset.id
  if (a === 'remove'){
    if (!confirm('确认删除规则「' + (b.dataset.name || id) + '」？')) return
  }
  post({ action: a, id: id }).then(function(r){
    if (a === 'run') {
      // runNow 可能因等待中/已在触发而注入 false——明确提示，不假报"已触发"（旧实现恒提示成功）
      var res = (r && r.result) || {}
      if (res.injected === false) toast('未触发：' + (res.reason || '条件未满足'), false)
      else toast('已触发运行')
    } else {
      toast(a === 'remove' ? '规则已删除' : a === 'pause' ? '规则已暂停' : a === 'resume' ? '规则已恢复' : '操作完成')
    }
    refreshAll()
  }).catch(function(e){ toast('操作失败: ' + e.message, false) })
})
renderDayChips()
$('#winDays').addEventListener('click', function(e){
  var c = e.target.closest('.chip')
  if (c) c.classList.toggle('on')
})
$('#winSet').onclick = async function(){
  try {
    var r = await post({ action:'window-set', start: $('#winStart').value.trim(), end: $('#winEnd').value.trim(), days: selDays() })
    toast('工作区间已设置')
    loadWindows()
  } catch (e){ toast('设置失败: ' + e.message, false) }
}
$('#winClear').onclick = async function(){
  try {
    await post({ action:'window-clear' })
    toast('工作区间已清除（恢复全天）')
    loadWindows()
  } catch (e){ toast('清除失败: ' + e.message, false) }
}
$('#refreshRules').onclick = refreshAll
$('#refreshRuns').onclick = refreshAll
// 与主控制台 applyTheme 同构（图标随主题切换 ☀️/🌙，同键 cortex-theme 持久化）
function applyTheme(t){
  document.documentElement.setAttribute('data-theme', t)
  var b = document.getElementById('themeBtn')
  if (b) b.textContent = t === 'light' ? '🌙' : '☀️'
  try { localStorage.setItem('cortex-theme', t) } catch(e){ /* 隐私模式：仅本次会话生效 */ }
}
$('#themeBtn').onclick = function(){
  applyTheme(document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light')
}
// 分号守卫（ASI）：上一语句以 } 结尾无分号时，行首 ( 会被解析为上一表达式的调用
;(function(){
  var t = 'dark'
  try { t = localStorage.getItem('cortex-theme') || 'dark' } catch(e){}
  applyTheme(t === 'light' ? 'light' : 'dark')
})()
/* 初始加载 */
refreshAll()
loadTargets().catch(function(e){ toast('加载目标失败: ' + e.message, false) })
loadWindows().catch(function(e){ toast('加载工作区间失败: ' + e.message, false) })
/* SSE + 轮询兜底 */
var sseOk = false, sseTimer = null
function onData(){ if (sseTimer) return; sseTimer = setTimeout(function(){ sseTimer = null; refreshAll() }, 600) }
var es = null
try {
  es = new EventSource('/api/events')
  // 重连成功即刷新一次（断线期间可能漏过 watchdog_runs 记录；不等下一次 8s 轮询）
  es.onopen = function(){ sseOk = true; $('#live').classList.add('on'); $('#live').textContent = '实时'; refreshAll() }
  es.onerror = function(){ sseOk = false; $('#live').classList.remove('on'); $('#live').textContent = '轮询中…' }
  es.onmessage = onData
} catch(e){}
setInterval(refreshAll, 8000)
</script></body></html>`
}

export function createUiServer(service, options = {}) {
  const host = options.host ?? '127.0.0.1'
  let port = options.port ?? 8788
  const watchdog = options.watchdog ?? null
  let server = null
  let startTime = null
  // 最近一次启动失败（listen 的异步 'error'）：status() 仍只报告运行中实例，
  // 该字段供 onError 之外需要同步诊断的调用方读取（如命令面提示）。
  let startFailure = null
  // SSE 活跃连接集（生命周期完善，）：插件卸载/宿主退出时主动销毁 keep-alive 连接，
  // 否则 server.close() 等待长连接自然断开 → 卸载挂起
  const sseConns = new Set()
  // 汇率服务：以接口当日汇率为准落库（stateDir/fx_rate.json），页面 /api/rate 取用
  // 汇率服务：宿主 ctx.web.fetch 存在 → 走宿主 fetch seam（错误编码化/超时一致）；缺席回退 node:https 链
  const rateFetcher = rateFetcherFor(service.ctx)
  const rateService = createRateService(service.stateDir, rateFetcher ? { fetcher: rateFetcher } : {})
  // 界面语言桥：读/写 DSH「通用设置 → 语言」（设置服务优先，缺席回退 settings.yaml 只读）。
  // 与宿主同源：同一份设置文档，控制台不新造语言偏好存储。options.homeDir/settingsFile 供隔离控制台与测试注入。
  const locale = options.locale ?? new LocalePreference(service.ctx, {
    ...(options.homeDir ? { homeDir: options.homeDir } : {}),
    ...(options.settingsFile ? { settingsFile: options.settingsFile } : {})
  })
  /**
   * 语言视图（单一来源，HTTP 层与返回对象共用）：
   *  - value：当前生效语言（null=宿主未设置，页面按浏览器语言回退）；
   *  - pushed：已推给页面的语言（undefined=从未推送）——与 value 不一致即"值已变但未投递"；
   *  - writable：能否经控制台写回宿主设置（无设置服务的独立控制台为 false）。
   */
  const langViewOf = () => ({
    value: locale.clientValue(),
    writable: locale.writable,
    pushed: locale.lastPublished,
    settingsFile: locale.settingsFile
  })
  /**
   * 语言变更广播：把"语言真的变了"推给全部已开 SSE 页面（`locale.pollChange` 自带去重，
   * 未变更返回 false）。三条驱动共用：① 宿主设置事件（index.js 订阅 settings/document-updated）；
   * ② POST /api/lang 写入回执（不把跟随押在事件是否到达上）；③ 每次存储事件/心跳的兜底投递。
   * @returns {boolean} 是否真的广播了
   */
  const broadcastLang = () => {
    const changed = locale.pollChange()
    if (!changed) return false
    const frame = `data: ${JSON.stringify({ event: 'lang', value: changed.value, at: new Date().toISOString() })}\n\n`
    for (const sse of sseConns) {
      try {
        if (sse.writableEnded || sse.destroyed) continue
        sse.write(frame)
      } catch {
        /* 单连接写入失败：由其 'close'/'error' 走 dispose 清理，不影响其它页面 */
      }
    }
    return true
  }

  // ── 高并发微缓存：聚合 API（overview/matrix/timeline）短 TTL 共享计算 ──
  // 多客户端同秒轮询只算一次聚合；数据写入（store append/update）后立即失效，保证新鲜度。
  // TTL 1s：已足够吸收 15s 轮询 × N 客户端的重复请求峰值，而写后失效保证实时性。
  const API_CACHE_TTL = 1000
  const apiCache = new Map() // key -> {at, value}
  // tune/routing 建议扫描/回归较重，独立于“每次 store 追加都失效”的聚合缓存：
  // 否则 1.5s append 防抖会不断清空 15s 建议条目，多客户端仍重复算（审计复核发现）
  const suggestionCache = new Map()
  const memoApi = (key, fn, ttl = API_CACHE_TTL, cache = apiCache) => {
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < ttl) return hit.value
    const value = fn()
    // 异步失败不缓存：否则一次临时失败会让重接口在 TTL 内持续返回旧 rejection
    if (value && typeof value.then === 'function') {
      value.catch(() => { if (cache.get(key)?.value === value) cache.delete(key) })
    }
    cache.set(key, { at: Date.now(), value })
    return value
  }
  // 失效改 1.5s 防抖批量——原实现每 append 即清空（评测/执行期每写入都触发 → TTL 恒失效、
  // 缓存命中率≈0、每次刷新全量重算）；防抖窗口内合并，窗口后一次失效（新鲜度损失 ≤1.5s，换取
  // 活动期性能；聚合数据另有 15s 轮询/SSE 事件驱动兜底）
  let invalidateTimer = null
  const invalidateApi = () => {
    if (invalidateTimer) return
    invalidateTimer = setTimeout(() => {
      invalidateTimer = null
      apiCache.clear()
    }, 1500)
  }
  /**
   * 立即失效（跳过 1.5s 防抖）：用户显式触发的结构变更必须**马上**可见——
   * 组织模式切换（面板/控制台按模式渲染）与任务删除（列表行必须立刻消失）。
   */
  const invalidateApiNow = () => {
    if (invalidateTimer) { clearTimeout(invalidateTimer); invalidateTimer = null }
    apiCache.clear()
    suggestionCache.clear() // 显式结构变更（权重应用/回滚、调参应用）也必须立即清重接口缓存
  }
  // 写入失效（防抖）：所有聚合缓存与存储写入保持一致（评测回写/任务/节点变更反映到窗口后首刷）
  // 持有注销函数——stop 时彻底断开（此前 /cortex ui stop 后服务仍被 append 唤醒空转）
  const uninvalidate = service.store.onAppend?.(() => invalidateApi()) ?? null

  // ── 一键评测（页面"评测中心"真实运行，落地）──
  // 占位实现曾只回 {queued:true}；现为：POST /api/evaluate 后台启动 service.evaluate（无父 Agent，
  // chat 路径执行 + chat 评判），单飞互斥（同时仅 1 个 run），GET /api/evaluate/status 轮询进度，
  // 完成时 evaluations.jsonl 已有记录（GET /api/evaluations 展示，agent 侧运行同样可见）。
  // uiEval 为进程内状态（宿主重启中断 → status 回 error，可重新触发；评测记录不受影响）。
  const uiEval = { phase: 'idle', runId: null, startedAt: null, finishedAt: null, error: null, progress: { done: 0, total: 0 } }
  /** 启动后台评测（来自页面）；已在运行 → 拒绝（互斥）。 */
  function startUiEvaluate(body) {
    if (uiEval.phase === 'running') return { ok: false, error: 'evaluation already running（评测进行中，请稍候）' }
    // 预估用例数（进度显示用；实际以 evaluate 内部解析为准——use_saved 用户集、否则内置默认）
    let total = 0
    try {
      const modelIds = Array.isArray(body?.models) && body.models.length > 0
        ? body.models
        : service.models.filter((m) => m.status === 'active' && m.tier !== 'L0').map((m) => m.id)
      const caseCount = body?.use_saved !== false
        ? (service.loadUserEvalCases().length > 0 ? service.loadUserEvalCases().length : service.evalCaseSet().length)
        : (Array.isArray(body?.cases) && body.cases.length > 0 ? body.cases.length : service.evalCaseSet().length)
      total = modelIds.length * caseCount
    } catch { total = 0 }
    const runId = newId('eval')
    uiEval.phase = 'running'
    uiEval.runId = runId
    uiEval.startedAt = new Date().toISOString()
    uiEval.finishedAt = null
    uiEval.error = null
    uiEval.progress = { done: 0, total }
    // 不阻塞请求：后台执行（复用 DSH ctx.llm/ctx 现有服务；无父 Agent → chat 路径 + 不记 A 成本）；
    // 注入同源 runId：attempts 留痕 / 进度统计 / evaluations 记录共用同一 id（进度 done/total 精确）
    service.evaluate({ ...body, use_saved: body?.use_saved !== false, origin: 'ui', runId }, null)
      .then((result) => {
        uiEval.phase = 'done'
        uiEval.finishedAt = new Date().toISOString()
        uiEval.progress = { done: (result?.models ?? []).reduce((s, m) => s + (m.cases?.length ?? 0), 0), total: uiEval.progress.total || (result?.models ?? []).reduce((s, m) => s + (m.cases?.length ?? 0), 0) }
      })
      .catch((error) => {
        uiEval.phase = 'error'
        uiEval.finishedAt = new Date().toISOString()
        uiEval.error = error instanceof Error ? error.message : String(error)
      })
    return { ok: true, runId, status: 'running' }
  }
  /** 评测状态（轮询）：progress 以 attempts(evaluationRun=runId) 实际完成数计（更准确）。 */
  function evaluateStatusPayload() {
    const progress = { done: 0, total: uiEval.progress.total || 0 }
    if (uiEval.runId) {
      try {
        progress.done = service.store.query('attempts', (a) => a.evaluationRun === uiEval.runId).length
      } catch { /* 进度查询失败不阻断 */ }
    }
    return { ok: true, ...uiEval, progress }
  }

  /**
   * 金额换算在"实际请求时"进行：汇率已落库（persisted）才按落库汇率换算出 CNY 历史值随响应返回；
   * 未落库（拉取失败/进行中）→ cny 字段为 null（页面回退 USD 原值展示，不做实时换算）。
   */
  const cnyOf = (v) => {
    const rate = rateService.get()
    return rate.persisted && v != null ? Number(v) * rate.rate : null
  }

  function overviewPayload() {
    const report = service.report({})
    // attempts 一次分组、per-task 成本与节点单遍聚合（原每任务 2 次全库扫描——48 任务约
    // 250-300 次扫描/刷新）；仅版本号走常量（stats() 6 查仅取 version 属浪费）
    // 成本唯一账本：usage 行（attempts 只是明细留痕——多投票路径此前只写 attempts 导致列表成本漏记；
    // recordSCall/Gate2/聚合节点只写 usage 也不进 attempts——两者归一）
    // 单遍按任务汇总成本/token（旧实现为每个任务保存整组 usage 行再多次 reduce；大 usage 日志下
    // 每 1s 缓存刷新都会分配大量临时数组/对象）
    const usageStatsByTask = new Map()
    for (const u of service.store.query('usage', () => true)) {
      if (!u.taskId) continue
      let s = usageStatsByTask.get(u.taskId)
      if (!s) {
        s = { cost: 0, input: 0, output: 0 }
        usageStatsByTask.set(u.taskId, s)
      }
      s.cost += u.cost ?? 0
      s.input += u.tokens?.input ?? 0
      s.output += u.tokens?.output ?? 0
    }
    // 任务列表按创建时间**倒序**（最新任务置顶——原为存储插入序=正向，长列表时新任务沉底）
    const tasks = service.store.query('tasks', () => true)
      .slice()
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .map((t) => {
      const usageStats = usageStatsByTask.get(t.id) ?? { cost: 0, input: 0, output: 0 }
      const cost = usageStats.cost
      // token 消耗（与成本并列呈现：控制台"成本"列同时给出 token）
      const tokens = { input: usageStats.input, output: usageStats.output }
      const nodes = service.store.taskNodes(t.id)
      // running 任务的展示状态按节点实际映射——全部终态 → 待验收(review)/有失败(failed)；
      // 否则保持 running（页面“运行中”不再与实际脱节：节点完成但任务未验收时显示“待复核”）
      // 叶子口径（排除 planning 根/容器）：任务执行进度按可执行节点（executor/aggregate）判定
      const leaves = nodes.filter((n) => n.type !== 'planning')
      const nodeStats = { total: leaves.length, completed: leaves.filter((n) => ['complete', 'accepted'].includes(n.status)).length, failed: leaves.filter((n) => (n.status ?? '').startsWith('failed')).length }
      // 终态 = 完成 + 失败（全部叶子进入终态才判定完成/失败；否则进行中）
      const displayStatus = t.status === 'running'
        ? (nodeStats.total === 0 ? 'running'
          : (nodeStats.completed + nodeStats.failed) === nodeStats.total
            ? (nodeStats.failed > 0 ? 'failed' : 'review')
            : 'running')
        : t.status
      // 任务级组织模式只查一次（旧实现 mode/info/info 三次重复读 store 并构造理由）
      const orgInfo = service.organizationModeInfo(t)
      return {
        id: t.id, status: displayStatus, goal: t.goal, strategy_source: t.strategy_source, cost,
        costCny: cnyOf(cost),
        tokens,
        quality: t.quality ?? null,
        nodes: nodeStats,
        // 任务界面/控制台任务表新增列：会话归属、创建时间、涉及执行模型（distinct finalModel）
        sessionId: t.sessionId ?? null,
        createdAt: t.createdAt ?? null,
        models: [...new Set(nodes.map((n) => n.finalModel).filter(Boolean))],
        // 任务级组织模式（控制台任务表徽标/详情显示"这个任务走了哪套模式、谁定的、为什么"）
        organizationMode: orgInfo.mode,
        organizationModeSource: orgInfo.source,
        organizationModeReason: orgInfo.reason
      }
    })
    // KPI 金额配套 CNY 历史换算值（请求时按已落库汇率算出）
    if (report.global?.cost) {
      report.global.cost.totalCny = cnyOf(report.global.cost.total)
      report.global.cost.aCny = cnyOf(report.global.cost.a) // kpi cost 键为 'a'（此前误用 aCost 恒 null）
      report.global.cost.subCny = cnyOf(report.global.cost.sub)
    }
    // meta 改为结构化字段：页面按当前语言组装（meta 保留兼容旧客户端）
    // 版本号走常量（原 service.stats() 6 个全库 query 仅取 version）
    const version = CORTEX_VERSION
    return { ok: true, version, meta: `Cortex v${version} · 任务 ${report.global?.tasks?.total ?? 0} · 模型决策 ${report.global?.models?.decisions ?? 0}`, global: report.global, tasks, mode: service.organizationMode() }
  }

  /**
   * 任务界面负载（Harness 会话右侧「任务」tab + 控制台任务列表的数据源）：
   * 按会话/状态过滤 + 最近 N 条，返回总览 summary + 每任务扁平节点投影（含责任/优先级/计时/背景）。
   * 性能：usage/attempts 各单遍分组；节点投影按节点预分组 attempts（O(nodes+attempts)，避免逐节点全扫）；
   * 结果经 memoApi 1s TTL 微缓存（写后失效，见 createUiServer 顶层）。
   * @param {{session?:string|null, limit?:number|string|null, status?:string|null, view?:string|null}} query
   */
  function tasksPayload(query = {}) {
    const session = query.session ?? null
    const summaryView = query.view === 'summary'
    const rawLimit = Number(query.limit)
    // 分支：summary 供悬停卡片按需读取轻量负载（默认 3 条、上限 10）；完整任务视图保持既有默认 50/上限 200。
    const limit = summaryView
      ? Math.max(1, Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 3, 10))
      : Math.max(1, Math.min(rawLimit || 50, 200))
    const statusFilter = query.status ?? null
    // 组织模式（任务属性）：面板按**每个任务自己的模式**渲染（默认值只决定未声明任务；任务级模式来自 cortex_start/改判）
    const organizationMode = service.organizationMode()
    const probeNames = service.probeCatalog().map((p) => ({ id: p.id, name: p.name }))
    let anyDepartment = false
    // 成本唯一账本 = usage 行（与 overviewPayload 同口径）；单遍汇总为标量，避免每任务保存整组行
    const costByTask = new Map()
    for (const u of service.store.query('usage', () => true)) {
      if (!u.taskId) continue
      costByTask.set(u.taskId, (costByTask.get(u.taskId) ?? 0) + (u.cost ?? 0))
    }
    const costOf = (taskId) => costByTask.get(taskId) ?? 0
    // attempts 也是一次全量分组（原实现每个任务各自 query 全表 → O(任务×attempts)；
    // 会话面板每 10s 轮询一次，任务多时这里会成为明显热点）。与 usageByTask 同遍口径。
    const attemptsByTask = new Map()
    for (const a of service.store.query('attempts', () => true)) {
      if (!a.taskId) continue
      if (!attemptsByTask.has(a.taskId)) attemptsByTask.set(a.taskId, [])
      attemptsByTask.get(a.taskId).push(a)
    }
    // 请求内节点/状态缓存：旧实现过滤、映射、汇总三处各自调用 taskNodes（每次复制+排序）与 displayTaskStatus；
    // 会话面板每 10s 轮询、刷新时任务多会被重复放大。一次请求内每任务只取/算一次。
    const nodesCache = new Map()
    const nodesOf = (taskId) => {
      if (!nodesCache.has(taskId)) nodesCache.set(taskId, service.store.taskNodes(taskId))
      return nodesCache.get(taskId)
    }
    const statusCache = new Map()
    const statusOf = (t) => {
      if (!statusCache.has(t.id)) statusCache.set(t.id, displayTaskStatus(t, nodesOf(t.id)))
      return statusCache.get(t.id)
    }
    const matched = service.store.query('tasks', () => true)
      .filter((t) => {
        if (session && String(t.sessionId ?? '') !== String(session)) return false
        if (statusFilter && statusOf(t) !== statusFilter) return false
        return true
      })
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    // 分支：悬停概要视图不构建节点完整投影/部门派遣（避免 hover 触发完整任务视图计算），
    // 只复用已算好的状态与节点列表生成轻量契约；完整视图继续走下方原有逻辑。
    if (summaryView) {
      return {
        ok: true, version: CORTEX_VERSION,
        tasks: matched.slice(0, limit).map((t) => subtaskSummaryOf({ ...t, status: statusOf(t) }, nodesOf(t.id)))
      }
    }
    const tasks = matched.slice(0, limit).map((t) => {
      const nodes = nodesOf(t.id)
      const attempts = attemptsByTask.get(t.id) ?? []
      // 该任务的组织模式（任务属性；未声明 → 全局默认）
      const taskModeInfo = service.organizationModeInfo(t)
      const taskMode = taskModeInfo.mode
      if (taskMode === 'department') anyDepartment = true
      // attempts 按节点预分组，nodeView 内部 nodeAttempts 只在该子集内过滤（O(1) 而非逐节点全扫）
      const byNode = new Map()
      for (const a of attempts) {
        const k = String(a.nodeId ?? '')
        if (!byNode.has(k)) byNode.set(k, [])
        byNode.get(k).push(a)
      }
      const cost = costOf(t.id)
      // 传入整任务节点表：WSJF 的机会分量要按 DAG 下游解锁量算（否则退化为常量 0.5）
    const views = nodes.map((n) => nodeView(n, byNode.get(String(n.id)) ?? [], t, nodes))
      // 组织模式（部门）：就绪节点的派遣排序与跨部门聚合——与引擎同一纯函数（决策口径不变量），
      // 面板据此按"下一步该谁做"呈现（标准模式不计算，零开销）
      let dispatch = null
      if (taskMode === 'department') {
        const closed = ['complete', 'accepted', 'replaced', 'decomposed', 'failed', 'human_review', 'conflict', 'review', 'blocked_by_veto']
        const open = nodes.filter((n) => n.type === 'executor' && !closed.includes(String(n.status ?? '')))
        const ranked = priorityOrderOf(open, { attempts, task: t })
        const rankOf = new Map(ranked.map((r, i) => [r.nodeId, i + 1]))
        for (const v of views) if (rankOf.has(v.id)) v.priorityRank = rankOf.get(v.id)
        dispatch = { order: ranked.slice(0, 30), ranking: probeRankingOf(ranked) }
      }
      // 评分兜底：节点无实测分（未验收/未过 Gate2）时用"模型 × 任务类型"的静态质量基线，
      // 并标 scoreEstimated——界面显示 ≈，不冒充实测（用户要求"评分要有具体数值"）。
      for (const v of views) {
        if (v.score != null) continue
        const m = v.model ? service.model(v.model) : null
        const base = m?.profiles?.[v.taskType] ?? m?.defaultQuality ?? null
        if (base != null) { v.score = base; v.scoreMeasured = false; v.scoreEstimated = true }
      }
      // 任务级：置信度 = 各节点自检置信度均值；token 消耗 = 各节点汇总
      const confs = views.map((v) => v.confidence).filter((v) => Number.isFinite(v))
      const confidence = confs.length > 0 ? Math.round((confs.reduce((s, v) => s + v, 0) / confs.length) * 100) / 100 : null
      const tokens = views.reduce((acc, v) => ({
        input: acc.input + (v.tokens?.input ?? 0),
        output: acc.output + (v.tokens?.output ?? 0),
        cached: acc.cached + (v.tokens?.cached ?? 0)
      }), { input: 0, output: 0, cached: 0 })
      const nodeScores = views.map((v) => v.score).filter((v) => Number.isFinite(v))
      const score = t.quality ?? (nodeScores.length > 0 ? Math.round((nodeScores.reduce((s, v) => s + v, 0) / nodeScores.length) * 100) / 100 : null)
      return {
        id: t.id, status: statusOf(t), goal: t.goal,
        domain: t.profile?.domain ?? null, taskType: t.profile?.task_type ?? null,
        createdAt: t.createdAt ?? null, sessionId: t.sessionId ?? null,
        strategySource: t.strategy_source ?? null, cost, costCny: cnyOf(cost),
        quality: t.quality ?? null,
        score,
        scoreEstimated: t.quality == null && score != null,
        confidence,
        tokens,
        time: taskTiming(t, attempts),
        models: [...new Set(nodes.map((n) => n.finalModel).filter(Boolean))],
        // 任务级"背景"素材（前端组装：任务背景/风险/质量目标/输入）
        inputSummary: inputSummary(t.input),
        risk: t.profile?.risk ?? null,
        qualityRequirement: t.profile?.quality_requirement ?? null,
        complexity: t.profile?.complexity ?? null,
        // 组织模式（部门）：任务级归属 + 派遣排序（standard 任务恒 null）
        organization: taskMode === 'department' ? (t.organization ?? null) : null,
        // 任务级组织模式（面板显示"这个任务走了哪套模式、谁定的"——控制台已无全局开关）
        organizationMode: taskMode,
        organizationModeSource: taskModeInfo.source,
        organizationModeReason: taskModeInfo.reason,
        dispatch,
        nodes: views
      }
    })
    // summary 对**过滤后**集合统计（Harness 面板按会话过滤时，卡片反映该会话，而非全局）
    const byStatus = { running: 0, review: 0, succeeded: 0, failed: 0, other: 0 }
    let totalCost = 0
    let totalNodes = 0
    const modelsUsed = new Set()
    for (const t of matched) {
      const nodes = nodesOf(t.id)
      const ds = statusOf(t)
      byStatus[Object.prototype.hasOwnProperty.call(byStatus, ds) ? ds : 'other'] += 1
      totalCost += costOf(t.id)
      totalNodes += nodes.length
      for (const n of nodes) if (n.finalModel) modelsUsed.add(n.finalModel)
    }
    return {
      ok: true, version: CORTEX_VERSION,
      // mode = "会话内是否出现了部门治理"（有则面板额外显示部门区）：任一任务为部门 → department；
      // 否则回报全局默认值（面板据此决定要不要拉组织视图）
      mode: anyDepartment ? 'department' : organizationMode,
      probes: probeNames,
      // 部门任务存在时下发待办与待批（事件 × 订阅确定性派生，含中文措辞）；纯 standard 会话恒 null
      pending: (anyDepartment || organizationMode === 'department') ? pendingOf(matched.filter((t) => service.organizationModeOf(t) === 'department')) : null,
      summary: {
        total: matched.length, byStatus, totalCost, totalCostCny: cnyOf(totalCost),
        totalNodes, modelsUsed: [...modelsUsed]
      },
      tasks
    }
  }

  /**
   * 组织模式（部门）下会话面板的待办负载：把开放意图按"是否待批"分流，供面板一行一句渲染。
   * 只取与当前过滤集合相关的意图（会话隔离）；动作/事件均为中文措辞（bus 单一词汇表）。
   */
  function pendingOf(matched = []) {
    const ids = new Set((matched ?? []).map((t) => String(t.id)))
    const r = service.intentsApi('list', { limit: 100 })
    const views = (r.views ?? []).filter((v) => !v.taskId || ids.has(String(v.taskId)))
    return {
      open: views.length,
      approvals: views.filter((v) => v.needsApproval),
      todos: views.filter((v) => !v.needsApproval)
    }
  }

  /**
   * 模型 × 能力矩阵：每模型按任务类型（≈能力）的质量画像 profiles[taskType]、
   * 能力成功率 cap_profile[taskType][cap]、实测 avgCost/avgLatencyMs + 静态单价/P95，
   * 供页面"各模型各能力 × 基准"四维矩阵（质量/成本/成功率/延迟）渲染与筛选。
   * 返回的能力全集 = 注册表 capabilities 并集 + 评测 cap_profile 实测键（保持稳定顺序）。
   * hasCall：模型是否被实际调用并成功执行过（attempts complete / usage 子模型记录）——
   * 未实际调用的模型不输出画像值（静态 benchmark 不冒充实测数据）。
   */
  function matrixPayload() {
    const models = service.models.filter((m) => m.id !== 'tool' && m.tier !== 'L0')
    // 实测调用集合：attempts 成功执行 + usage 子模型记录（评测也写 attempts，属实测数据）
    const called = new Set()
    for (const a of service.store.query('attempts', () => true)) {
      if ((a.status === 'complete' || a.status === 'accepted') && a.model) called.add(a.model)
    }
    for (const u of service.store.query('usage', () => true)) {
      if (u.role !== 'A' && u.model) called.add(u.model)
    }
    // 能力全集：注册表声明 + 评测实测 + 自定义能力目录（只增不改不删——页面/对话追加的细分/领域能力）
    const capSet = []
    const capSeen = new Set()
    const addCap = (c) => {
      if (typeof c !== 'string' || c === '' || capSeen.has(c)) return
      capSeen.add(c)
      capSet.push(c)
    }
    for (const m of models) for (const c of (m.capabilities ?? [])) addCap(c)
    // 实测能力（评测回写）补入能力全集（含未在注册表声明的能力）
    for (const m of models) for (const [taskType, byCap] of Object.entries(m.cap_profile ?? {})) {
      addCap(taskType)
      for (const c of Object.keys(byCap)) addCap(c)
    }
    // 各维度实测能力（dims_profile）同样补入能力全集（维度画像可能先于成功率回写存在）
    for (const m of models) for (const [taskType, byCap] of Object.entries(m.dims_profile ?? {})) {
      addCap(taskType)
      for (const c of Object.keys(byCap)) addCap(c)
    }
    // 自定义能力目录（细分/领域）：矩阵筛选/对比可及（无实测数据的列显示 -）
    for (const c of service.capabilityCatalog()) addCap(c)
    const rows = models.map((m) => {
      const hasCall = called.has(m.id)
      // 能力成功率：跨 taskType 聚合同名 cap（多任务类型下取均值；无实测回退静态 successRate）
      const srByCap = {}
      for (const byCap of Object.values(m.cap_profile ?? {})) {
        for (const [c, sr] of Object.entries(byCap)) {
          const cur = srByCap[c] ?? { sum: 0, n: 0 }
          cur.sum += sr; cur.n += 1
          srByCap[c] = cur
        }
      }
      const successRateByCap = Object.fromEntries(Object.entries(srByCap).map(([c, v]) => [c, v.sum / v.n]))
      // 质量：仅"已验证"能力（measured：评测/实测回写）显示实测 EMA 值；
      // 静态声明/defaultQuality 不冒充实测（未测试验证的能力不应有分值）
      const measured = m.measured ?? []
      const qualityByCap = {}
      for (const c of [...new Set([...capSet])]) {
        // 分支：评测能力质量（eval_quality）优先，它是按 capability 的真实评测值；
        // 旧实现只要 measured 含该能力就取 profiles[c]，而 measured 可由成功率/分维回写登记，
        // profiles[c] 仍是静态基准 → 矩阵把静态值误标“实测”。无评测值时沿用旧 measured→profiles 口径。
        const hasEval = m.eval_quality && Object.prototype.hasOwnProperty.call(m.eval_quality, c)
        qualityByCap[c] = hasEval ? m.eval_quality[c] : (measured.includes(c) ? (m.profiles ?? {})[c] ?? null : null)
      }
      // 各维度能力画像（模型 × 能力 × 7 维评测实测，跨 taskType 按样本加权聚合）
      const dimsByCap = {}
      for (const byCap of Object.values(m.dims_profile ?? {})) {
        for (const [c, per] of Object.entries(byCap)) {
          const cur = dimsByCap[c] ?? { sum: {}, n: 0 }
          let capN = 0
          for (const [dim, rec] of Object.entries(per ?? {})) {
            if (rec && typeof rec === 'object' && Number.isFinite(Number(rec.v))) {
              const w = Number(rec.n) || 1
              capN = Math.max(capN, w)
              cur.sum[dim] = (cur.sum[dim] ?? 0) + Number(rec.v) * w
            }
          }
          if (capN > 0) { cur.n += capN; dimsByCap[c] = cur }
        }
      }
      const dimsByCapAvg = Object.fromEntries(Object.entries(dimsByCap).map(([c, v]) => [
        c,
        Object.fromEntries(Object.entries(v.sum).map(([dim, sum]) => [dim, Math.round((sum / Math.max(1, v.n)) * 10000) / 10000]))
      ]))
      return {
        id: m.id, tier: m.tier, status: m.status,
        capabilities: m.capabilities ?? [],
        measured, // 已验证能力集合（未验证 → 矩阵/明细不显示分值）
        hasCall, // 未实际调用成功的模型：前端不显示画像值（仅静态声明）
        // 四维：质量（per 能力）/ 成功率（per 能力）+ 整体（静态/回写）/ 成本（单价+实测均值）/ 延迟（P95+实测均值）
        qualityByCap,
        defaultQuality: m.defaultQuality ?? null,
        successRateByCap,
        successRate: m.successRate ?? null,
        dimsByCap: dimsByCapAvg, // 各维度能力评估（矩阵单元格悬停/展开展示）
        drift: driftOf(m), // 漂移监测（质量/成功率 vs 静态基线；路由评分惩罚依据）
        price: { inputPer1k: m.price?.inputPer1k ?? null, outputPer1k: m.price?.outputPer1k ?? null, cachedPer1k: m.price?.cachedPer1k ?? null },
        avgCost: m.avgCost ?? null,
        latencyP95Ms: m.latencyP95Ms ?? null,
        avgLatencyMs: m.avgLatencyMs ?? null,
        samples: m.samples ?? null
      }
    })
    return { ok: true, capabilities: capSet, models: rows }
  }

  function taskPayload(taskId) {
    const tree = service.taskTree(taskId)
    if (!tree) return { ok: true, task: null }
    const attempts = service.store.query('attempts', (a) => a.taskId === taskId)
    const decisions = service.store.query('decisions', (d) => d.taskId === taskId)
    return {
      ok: true, task: tree.task,
      tree: { nodes: tree.tree.nodes.map((n) => ({ ...n, children: undefined })) },
      attempts, decisions
    }
  }

  // ── 看门狗负载（页面数据面，）：规则派生下次触发；目标下拉合并工作区/会话 ──
  // （实机反馈②④根因修复）：**请求时**取宿主服务（原构造时取一次——插件 apply 早期
  // workspaceRegistry 未就绪 → 恒为空数组，页面下拉全部空）；会话合并 live + 持久化全量
  // （原仅 live → 历史会话"回显不全"），并按工作区 cwd 归属。
  const registryOf = () => service?.ctx?.get?.('workspaceRegistry') ?? null

  /** 规则列表负载（含 nextFireAt 派生与目标可读标签——页面零计算直接渲染）。async：rc.5 resolveByPath 返回 Promise。 */
  async function watchdogRulesPayload() {
    const registry = registryOf()
    const rows = await Promise.all(watchdog.listRules().map(async (r) => {
      const t = r.target ?? {}
      let targetLabel = t.sessionId ?? t.workspaceId ?? t.workspacePath ?? '-'
      // rc.5：resolveByPath 是 Promise——必须 await（旧实现同步读取 Promise 对象 → ws.title/id 恒 undefined，
      // 路径目标标签退化成路径原文）；workspaceByPath 同时兼容旧宿主同步返回值并吞掉路径不存在的拒绝。
      const ws = t.workspaceId ? registry?.get?.(String(t.workspaceId))
        : (t.workspacePath ? await workspaceByPath(registry, t.workspacePath) : null)
      if (ws) targetLabel = `${ws.title ?? ws.id}${t.sessionId ? `/${t.sessionId}` : '/最新对话'}`
      return { ...r, nextFireAt: deriveNextFireAt(r), targetLabel }
    }))
    return { ok: true, rules: rows }
  }

  /** 路径同工作区判定（canonical 比较：分隔符归一 + 大小写不敏感——Windows）。 */
  function sameWsPath(a, b) {
    if (!a || !b) return false
    const n = (v) => String(v).replace(/[\\/]+/g, '\\').replace(/[\\]$/, '').toLowerCase()
    return n(a) === n(b)
  }

  /** 目标下拉负载（工作区 + 会话合并，单请求；async：持久化会话枚举）。 */
  async function watchdogTargetsPayload() {
    const registry = registryOf()
    const rawWorkspaces = registry?.list?.() ?? []
    const workspaces = rawWorkspaces.map((w) => ({
      // DSH 0.4 起 Workspace 不再有 path，主目录经 environments.mainDirectory 读取（旧宿主回退 w.path）
      id: String(w.id), title: w.title ?? null, path: workspaceDirectoryOf(registry, w),
      sessionCount: w.sessionIds?.length ?? 0, sessions: [...(w.sessionIds ?? [])]
    }))
    // live 会话 + 持久化头部全量（历史/离线会话回显）；按 cwd 给每个工作区标注归属
    const sessionsCtx = service?.ctx?.get?.('sessions')
    const titleSvc = service?.ctx?.get?.('sessionTitle')
    // rc.5 适配：Session 无 meta（cwd 在 header.cwd），标题是 sessionTitle 服务/日志投影（header 不带标题）——
    // 旧代码读 s.meta 恒 undefined，导致 live 会话 cwd/title 全空、工作区归属 sessionCount=0、下拉空。
    const live = (sessionsCtx?.list?.() ?? []).map((s) => {
      const header = sessionHeaderOf(s)
      return {
        id: String(s.id),
        title: sessionTitleOf(titleSvc, s),
        cwd: header?.cwd ?? null,
        live: true
      }
    })
    let headers = []
    try {
      const pers = service?.ctx?.get?.('sessionPersistence')
      if (pers?.list) {
        // rc.5：list() 返回 SessionPersistenceSnapshot{header,...}（旧宿主直接是 SessionHeader）——
        // 兼容取 snap.header，否则 h.id 恒 undefined → 所有离线会话被跳过（历史会话回显为空）。
        headers = ((await pers.list()) ?? []).map((snap) => snap?.header ?? snap).filter(Boolean)
      }
    } catch { /* 持久化枚举失败：仅 live 可显示 */ }
    // SessionHeader 的 cwd 是**直接字段**（h.cwd，非 meta.cwd——原实现读错 → 会话
    // 无法归属工作区 → 前端联动空）；离线会话标题在 rc.5 需读完整日志才能折叠，这里保持 null
    // （避免为下拉枚举读取每个会话的全部事件；live 会话标题已由 sessionTitle 服务给出）。
    const byId = new Map()
    for (const s of live) byId.set(s.id, s)
    for (const h of headers) {
      const id = String(h?.id ?? '')
      if (!id || byId.has(id)) continue
      byId.set(id, { id, title: null, cwd: h?.cwd ?? null, live: false })
    }
    const sessions = [...byId.values()]
    const workspacesWith = workspaces.map((w) => {
      const raw = rawWorkspaces.find((x) => String(x.id) === w.id)
      // 分支①（DSH 0.4 环境模型）：工作区按 sessionIds 归属，与目录无关（多个工作区可共享目录）。
      // 是否采用新口径看宿主是否提供 environments 服务与 defaultEnvironmentId，而不是猜版本号。
      // 分支②（旧宿主 0.2/0.3）：保持按 cwd 与 workspace.path 匹配的既有行为。
      const envModel = !!(registry?.environments && typeof registry.environments.mainDirectory === 'function' && raw?.defaultEnvironmentId)
      const byId = new Set((raw?.sessionIds ?? []).map(String))
      const matched = envModel
        ? sessions.filter((s) => byId.has(s.id))
        : sessions.filter((s) => sameWsPath(s.cwd, w.path))
      return { ...w, sessions: matched.map((s) => s.id), sessionCount: matched.length }
    })
    return { ok: true, workspaces: workspacesWith, sessions }
  }

  /** action 白名单（照抄 /api/l0 范式：非法 action 显式拒绝并回传允许列表——页面不再盲猜 API）。 */
  const WATCHDOG_ACTIONS = ['add-task', 'add-goal', 'add-task-list', 'pause', 'resume', 'remove', 'run', 'window-set', 'window-clear', 'ws-add']
  function watchdogAction(res, body) {
    if (!WATCHDOG_ACTIONS.includes(body?.action)) {
      return sendJson(res, 400, { ok: false, error: `unknown action: ${body?.action}`, allowed: WATCHDOG_ACTIONS })
    }
    return (async () => {
      switch (body.action) {
        case 'add-task':
          return watchdog.addTask({ target: body.target ?? {}, name: body.name ?? null, schedule: { at: body.at ?? null, afterSeconds: body.afterSeconds ?? null, everySeconds: body.everySeconds ?? null, startAt: body.startAt ?? null, endAt: body.endAt ?? null, count: body.count ?? null, fires: 0, text: body.text ?? '' } })
        case 'add-goal':
          // notify 透传（达成摘要回注开关，默认开——undefined 不覆盖判定的 `!== false`）
          return watchdog.addGoal({ target: body.target ?? {}, name: body.name ?? null, goal: { objectives: body.objectives ?? [], maxRounds: body.maxRounds ?? null, evalModel: body.evalModel ?? null, intervalSeconds: body.intervalSeconds ?? null, mode: body.every ? 'every' : 'one-shot', notify: body.notify ?? null, startAt: body.startAt ?? null, endAt: body.endAt ?? null, taskText: body.text ?? null } })
        case 'add-task-list':
          // 任务列表（顺序任务链）
          return watchdog.addTaskList({ target: body.target ?? {}, name: body.name ?? null, tasks: body.tasks ?? [] })
        case 'pause': return watchdog.pause(body.id)
        case 'resume': return watchdog.resume(body.id)
        case 'remove': return watchdog.remove(body.id)
        case 'run': {
          // 透传 runNow 结果（injected/reason）：等待中/重复触发时页面能给出真实反馈（此前恒返回 {id} 假报成功）
          const res = await watchdog.runNow(body.id)
          return { id: body.id, ...(res && typeof res === 'object' ? res : {}) }
        }
        case 'window-set':
          return watchdog.setWindow(body.workspaceId ?? null, body.workspacePath ?? null, body.start, body.end, body.days ?? null)
        case 'window-clear':
          return watchdog.clearWindow(body.workspaceId ?? null, body.workspacePath ?? null)
        case 'ws-add': {
          // 新增工作区（workspaceRegistry.create——现有目录复用；之后规则即可指向）
          const created = await registryOf()?.create?.(body.path, body.title)
          if (!created) throw new Error('workspaceRegistry 不可用')
          return { id: String(created.id), title: created.title ?? null }
        }
        // 未知 action：显式 400（此前静默 200 {result:null} 掩盖调用方拼写错误）
        default: throw new Error(`unknown action: ${body.action}`)
      }
    })()
      .then((result) => sendJson(res, 200, { ok: true, result: result ?? null }))
      .catch((error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }))
  }

  function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    // CORS：Harness 会话右侧「任务」面板运行在宿主端口（如 3080）而本控制台在 8788 —— 属跨源请求。
    // 仅**回环主机**的 Origin 回显（恶意网页拿不到回环来源即无法读取响应）；非回环不回显。
    const reqOrigin = req.headers?.origin
    if (reqOrigin) {
      try {
        const o = new URL(reqOrigin)
        if (o.hostname === '127.0.0.1' || o.hostname === 'localhost' || o.hostname === '[::1]') {
          res.setHeader('Access-Control-Allow-Origin', reqOrigin)
          res.setHeader('Vary', 'Origin')
          res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS')
          res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
          res.setHeader('Access-Control-Max-Age', '600')
        }
      } catch { /* 非法 Origin：不回显（走 CSRF 守卫拒绝写） */ }
    }
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
    // CSRF 守卫——POST/DELETE 且带 Origin 且非回环主机 → 403（恶意网页可 text/plain 免 preflight
    // 直打 127.0.0.1:8788 烧 LLM 成本/篡改模型状态；仅回环监听 + 回环主机校验双层防护）。
    // **不要求端口相等**：宿主面板（3080）调用控制台（8788）是正常的跨源回环写入。
    if (req.method !== 'GET' && req.method !== 'OPTIONS' && req.headers?.origin) {
      try {
        const origin = new URL(req.headers.origin)
        const hostOk = origin.hostname === '127.0.0.1' || origin.hostname === 'localhost'
        // 端口不要求相等：宿主面板（3080）→ 控制台（8788）的跨源回环写属正常调用；hostOk 仍是硬门槛
        if (!hostOk) return sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      } catch {
        return sendJson(res, 403, { ok: false, error: 'origin not allowed' })
      }
    }
    if (url.pathname === '/api/overview') return sendJson(res, 200, memoApi('overview', overviewPayload))
    // ── 任务界面负载（Harness 会话右侧「任务」tab / 控制台任务列表）：按会话+状态过滤 ──
    if (url.pathname === '/api/tasks' && req.method === 'GET') {
      const q = url.searchParams
      const key = `tasks:${q.get('session') ?? ''}:${q.get('limit') ?? ''}:${q.get('status') ?? ''}:${q.get('view') ?? ''}`
      return sendJson(res, 200, memoApi(key, () => tasksPayload({
        session: q.get('session'), limit: q.get('limit'), status: q.get('status'), view: q.get('view')
      })))
    }
    // 历史任务删除（控制台/面板侧）：删任务 + 其节点/尝试/决策/用量；不存在 → 404
    // （写操作已由上方 CSRF 守卫拦非回环 Origin）
    const taskDel = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname)
    if (taskDel && req.method === 'DELETE') {
      const taskId = decodeURIComponent(taskDel[1])
      const r = service.deleteTask(taskId)
      if (!r.ok) return sendJson(res, 404, r)
      invalidateApiNow() // 列表/组织视图缓存立即失效（删除后行必须马上消失，不等 1.5s 防抖）
      return sendJson(res, 200, r)
    }
    // ── 部门探针与治理（需求 4.15）：GET 组织视图（模式+探针+责任+授权档+账本+待办+链校验）/ POST 白名单动作 ──
    // 组织模式为**任务属性**：GET 带 task 时按该任务模式渲染；POST 的 mode 动作带 task_id 改该任务、
    // 不带则改全局默认（控制台已无切换按钮，此入口供脚本/运维与任务级改判使用）
    if (url.pathname === '/api/organization' && req.method === 'GET') {
      const params = url.searchParams
      // 带 task 或 dispatch 都算"任务视角"（组织视图/探针指标按**该任务的模式**渲染：任务级模式语义）
      const taskId = params.get('task') ?? params.get('dispatch') ?? null
      const dispatchTask = params.get('dispatch') ?? null
      const withIntents = params.get('intents') !== '0'
      return sendJson(res, 200, memoApi(`organization:${taskId ?? ''}:${dispatchTask ?? ''}:${withIntents ? 1 : 0}`, () => {
        const base = service.probeApi('list', { task_id: taskId })
        // 任务视角时 base.mode 是**该任务**的模式（面板按它渲染）；默认值单列，供头部徽标与卡片区分
        const scope = {
          defaultMode: service.organizationMode(),
          taskMode: taskId ? service.organizationModeOf(taskId) : null,
          taskModeInfo: taskId ? service.organizationModeInfo(taskId) : null
        }
        // 阶段二：待办意图（事件 × 订阅派生）与其中的**待批关键操作**同源呈现——一份数据两种角色
        const pending = withIntents ? service.probeApi('intents', { task_id: taskId, limit: 50 }) : null
        const withPending = pending
          ? {
              intents: pending,
              // 待批与待办同构（均为**视图投影**：含中文动作措辞/待批标记/一行描述），
              // 与会话面板 /api/tasks 的 pending 契约一致——两个界面渲染同一份数据，不含原始 JSON
              approvals: pending.views.filter((v) => v.needsApproval === true)
            }
          : {}
        // 人工介入（跨模式）：需人回答的问题（待批/否决确认/仲裁/人工审核/预算）——仍是视图投影
        // （问题 + 选项 + 建议动作 + 投递结果）。**控制台不再渲染该块**（用户口径：对话侧提问即可）——
        // 数据继续随负载下发，供会话面板/巡检脚本/外部消费方使用
        const interactions = withIntents ? service.interactionOverview(taskId) : null
        const withItx = interactions ? { interactions } : {}
        if (!dispatchTask) return { ...base, ...scope, ...withPending, ...withItx }
        try {
          return { ...base, ...scope, ...withPending, ...withItx, dispatch: service.dispatchPlan(dispatchTask) }
        } catch (error) {
          // 任务不存在/已删：不伪造空排序——明确回报错误，页面显示提示
          return { ...base, ...scope, ...withPending, ...withItx, dispatch: null, dispatchError: error instanceof Error ? error.message : String(error) }
        }
      }))
    }
    // 人工介入需求（跨模式）：独立数据面——待答问题（问题/选项/建议动作/投递结果）+ 认领/关闭动作。
    // 同一份**同源**投影也内嵌在 /api/organization 负载里（会话面板/脚本复用）；控制台已不展示该块。
    if (url.pathname === '/api/interactions' && req.method === 'GET') {
      const params = url.searchParams
      return sendJson(res, 200, service.interactionsApi('list', {
        task_id: params.get('task') ?? null,
        probe_id: params.get('probe') ?? null,
        status: params.get('status') ?? null,
        limit: params.get('limit') ? Number(params.get('limit')) : undefined
      }))
    }
    if (url.pathname === '/api/interactions' && req.method === 'POST') {
      const ALLOWED = ['ack', 'resolve']
      return readJsonBody(req).then(
        (body) => {
          const action = String(body?.action ?? '')
          if (!ALLOWED.includes(action)) return sendJson(res, 400, { ok: false, error: `非法 action（允许: ack|resolve）：${action || '缺失'}` })
          const r = service.interactionsApi(action, { id: body.id, by: body.by ?? 'console', note: body.note, answer: body.answer })
          invalidateApiNow()
          return sendJson(res, r.ok === false ? 400 : 200, r)
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    if (url.pathname === '/api/organization' && req.method === 'POST') {
      // action 白名单：非法/拼错值明确 400（绝不静默落到别的动作）
      const ALLOWED = ['mode', 'probe-add', 'probe-enable', 'probe-disable', 'probe-policy', 'assign', 'authority-set', 'veto', 'veto-lift', 'ledger-purge', 'authority-reset', 'intent-ack', 'intent-resolve', 'interaction-ack', 'interaction-resolve', 'approve']
      // 结果回写：组织面变更立即失效聚合缓存（模式切换必须马上在面板/控制台可见）；
      // ok:false（参数缺失/探针不存在/动作失败）一律 HTTP 400——绝不拿 200 掩盖失败
      const resultJson = (payload) => {
        invalidateApiNow()
        return sendJson(res, payload && payload.ok === false ? 400 : 200, payload)
      }
      return readJsonBody(req).then(
        (body) => {
          const action = String(body?.action ?? '')
          if (!ALLOWED.includes(action)) {
            return sendJson(res, 400, { ok: false, error: `非法 action（允许: ${ALLOWED.join('|')}）：${action || '缺失'}` })
          }
          try {
            switch (action) {
              case 'mode': {
                // 任务级（带 task_id）优先：改判该任务并对其未归属节点补齐归属；不带 task_id = 改全局默认
                const r = service.probeApi('mode', { mode: body.mode, task_id: body.task_id ?? null, by: body.by ?? 'console', reason: body.reason })
                return resultJson(r)
              }
              case 'probe-add':
                return resultJson(service.probeApi('add', { ...body, by: 'console' }))
              case 'probe-enable':
                return resultJson(service.probeApi('enable', { probe_id: body.probe_id, by: 'console' }))
              case 'probe-disable':
                return resultJson(service.probeApi('disable', { probe_id: body.probe_id, by: 'console' }))
              case 'probe-policy':
                return resultJson(service.probeApi('policy', { probe_id: body.probe_id, policy: body.policy, by: 'console' }))
              case 'assign':
                return resultJson(service.probeApi('assign', { task_id: body.task_id, node_id: body.node_id, probe_id: body.probe_id, authority: body.authority, by: 'console' }))
              case 'authority-set':
                return resultJson(service.probeApi('authority', { action2: 'set', probe_id: body.probe_id, model_id: body.model_id, level: body.level, by: 'console' }))
              case 'ledger-purge':
                return resultJson(service.probeApi('ledger-purge', { kinds: body.kinds ?? body.kind ?? 'mode', reason: body.reason, by: 'console' }))
              case 'authority-reset':
                return resultJson(service.probeApi('authority-reset', { probe_id: body.probe_id, model_id: body.model_id, reason: body.reason, by: 'console' }))
              case 'veto':
                return resultJson(service.probeApi('veto', { task_id: body.task_id, node_id: body.node_id, reason: body.reason, by: 'console' }))
              case 'veto-lift':
                return resultJson(service.probeApi('lift', { task_id: body.task_id, node_id: body.node_id, reason: body.reason, by: 'console' }))
              case 'intent-ack':
              case 'intent-resolve':
                // 待办认领 / 完成（阶段二）：幂等写回 status，处理人与备注进账本
                return resultJson(action === 'intent-ack'
                  ? service.probeApi('intent-ack', { id: body.id, by: body.by ?? 'console', note: body.note })
                  : service.probeApi('intent-resolve', { id: body.id, by: body.by ?? 'console', note: body.note }))
              case 'interaction-ack':
              case 'interaction-resolve':
                // 人工介入（跨模式）：已问过（ack）/ 已按用户答复处理完（resolve，答复选项一并留痕）
                return resultJson(service.probeApi(action, { id: body.id, by: body.by ?? 'console', note: body.note, answer: body.answer }))
              case 'approve':
                // 待批关键操作（否决解除/P4 授权）：批准后**真正执行**挂起的操作，故这里等待异步完成再回写
                return service.approveCritical(body.id ?? body.request_id, { by: body.by ?? 'console', note: body.note })
                  .then((r) => resultJson(r), (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }))
              default:
                return sendJson(res, 400, { ok: false, error: `unhandled action: ${action}` })
            }
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // KPI 审计快照（kpi.jsonl 每 5 分钟一条全局快照——"写入→消费"闭环；最近 50 行倒序）
    if (url.pathname === '/api/kpi-snapshots') {
      return sendJson(res, 200, { ok: true, snapshots: service.store.load('kpi').slice(-50).reverse() })
    }
    if (url.pathname === '/api/timeline') {
      // hours 支持 'all'（全量对话）或数字（6h-1y，默认 24h）。
      // 上限从 168 放宽到 8760：30d 视图是 720h，旧的 168 上限会把它**夹成 7d**
      //（页面选 30d 却看到 7d 数据——静默错答比报错更糟）；上界保留一年以防极端参数打满序列化。
      const raw = new URL(req.url ?? '/', 'http://localhost').searchParams.get('hours') ?? '24'
      const hours = raw === 'all' ? 0 : Math.max(6, Math.min(Number(raw) || 24, 8760))
      const tl = memoApi('timeline:' + hours, () => {
        const t = timelinePayload(service, hours)
        // 请求时完成换算：按已落库汇率附加 CNY 历史值（未落库 → null）
        for (const p of t.points) p.costCny = cnyOf(p.cost)
        for (const e of t.events) e.costCny = cnyOf(e.cost)
        return t
      })
      return sendJson(res, 200, { ok: true, ...tl })
    }
    // 当日 USD→CNY 汇率（接口拉取并落库；无缓存时后台刷新，服务端不阻塞）
    if (url.pathname === '/api/rate') return sendJson(res, 200, { ok: true, currency: 'USD', ...rateService.get() })
    // 运行时能力面（只读诊断）：执行器预设 / 随包 skills 是否注册 / 可见 MCP 工具——skill、MCP 不再只能靠猜配置
    if (url.pathname === '/api/runtime' && req.method === 'GET') {
      return service.runtimeSurface().then(
        (payload) => sendJson(res, 200, payload),
        (error) => sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── 界面语言（跟随 DSH「通用设置 → 语言」） ──
    // GET：当前语言（value=已设置的语言，未设置 → null，页面自行按浏览器语言回退）；
    //      writable 告知页面"能否经本按钮写回宿主设置"（独立控制台无设置服务 → false）。
    // POST：切语言 = 写宿主设置（与 DSH 语言行同一条写链），成功后由 SSE lang 事件同步所有已开页面。
    if (url.pathname === '/api/lang') {
      if (req.method === 'GET') {
        // pushed = 已推送给页面的语言（与 value 不一致即"值已变但还没投递"——排查语言跟随的第一手证据）
        return sendJson(res, 200, { ok: true, ...langViewOf() })
      }
      if (req.method === 'POST') {
        return readJsonBody(req).then(async (body) => {
          const target = normalizeLang(body?.lang)
          if (!target) return sendJson(res, 400, { ok: false, error: 'unsupported lang', writable: locale.writable })
          const r = await locale.set(target)
          if (!r.ok) {
            // writable=false 是"没有设置通道"（非异常）：409 让页面明确区分"改不了"与"写失败"
            return sendJson(res, r.writable ? 500 : 409, { ok: false, error: r.error ?? 'set failed', writable: r.writable })
          }
          // 写成功即立刻广播给所有已开页面（含发起本次请求的页面）：不把"页面跟随"押在
          // 宿主设置事件是否到达上——实机出现过"值已写、事件没来、页面停在旧语言"的静默失败。
          const pushed = broadcastLang()
          return sendJson(res, 200, { ok: true, ...langViewOf(), pushed })
        }, (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }))
      }
    }
    // ── 看门狗：跨会话定时注入 + 目标循环（rules/runs/targets/windows + POST action 白名单） ──
    if (watchdog) {
      if (url.pathname === '/api/watchdog/rules') {
        // rules 负载为 async（rc.5 resolveByPath 为 Promise）：memo 缓存的是 Promise——统一 resolve 后发送；
        // 失败清掉缓存项（否则 1s TTL 内同一失败 Promise 会被重复返回），并按 500 回传可诊断错误。
        return Promise.resolve(memoApi('watchdog:rules', watchdogRulesPayload)).then(
          (payload) => sendJson(res, 200, payload),
          (error) => {
            apiCache.delete('watchdog:rules')
            sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        )
      }
      if (url.pathname === '/api/watchdog/runs') {
        // limit 收紧 1..200（页面默认 50）
        const limit = Math.max(1, Math.min(Number(new URL(req.url ?? '/', 'http://localhost').searchParams.get('limit')) || 50, 200))
        // stats 为完整保留流水统计（页面"今日触发"KPI 不能再只用最近 20 条推算——会低估）
        return sendJson(res, 200, { ok: true, runs: watchdog.listRuns(limit), stats: watchdog.runStats?.() ?? null })
      }
      // targets 为 async（持久化会话枚举）——不 memo（数据量小、请求频率低）
      if (url.pathname === '/api/watchdog/targets') {
        return watchdogTargetsPayload().then(
          (r) => sendJson(res, 200, r),
          (e) => sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
        )
      }
      if (url.pathname === '/api/watchdog/windows') return sendJson(res, 200, { ok: true, windows: watchdog.listWindows() })
      if (url.pathname === '/api/watchdog' && req.method === 'POST') {
        return readJsonBody(req).then(
          (body) => watchdogAction(res, body),
          (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        )
      }
    }
    if (url.pathname === '/watchdog' || url.pathname === '/watchdog/') {
      if (!watchdog) return sendJson(res, 404, { ok: false, error: 'watchdog disabled' })
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      return res.end(renderWatchdogPage())
    }
    // ── 阶段三：工作流控制面 / 审查协议 / 自优化闭环（控制台 REST） ──
    // GET /api/control：队列快照 + 受控任务（暂停/终止/隔离）
    if (url.pathname === '/api/control' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...service.controlView(30) })
    }
    // POST /api/tasks/<id>/control：pause|resume|terminate|isolate|unisolate（白名单，失败 400）
    if (/^\/api\/tasks\/[^/]+\/control$/.test(url.pathname) && req.method === 'POST') {
      const taskId = decodeURIComponent(url.pathname.split('/')[3] ?? '')
      const ALLOWED = ['pause', 'resume', 'terminate', 'isolate', 'unisolate']
      return readJsonBody(req).then(
        (body) => {
          const action = String(body?.action ?? '')
          if (!ALLOWED.includes(action)) return sendJson(res, 400, { ok: false, error: `非法 action（允许: ${ALLOWED.join('|')}）：${action || '缺失'}` })
          const r = service.controlTask(taskId, { action, nodeId: body?.node_id ?? body?.nodeId ?? null, by: 'console', reason: body?.reason })
          invalidateApiNow()
          return sendJson(res, r.ok ? 200 : 400, r)
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // GET /api/protocols：审查协议/模板库（可带 ?task=<id> 附带该任务契约缺口）
    if (url.pathname === '/api/protocols' && req.method === 'GET') {
      const taskId = url.searchParams.get('task')
      return sendJson(res, 200, {
        ok: true,
        ...service.protocolView(),
        ...(taskId ? { gaps: service.protocolGapView(taskId) } : {})
      })
    }
    // POST /api/protocols：写入审查协议覆盖 / 沉淀提示模板（阶段三；两类都是"整行权威/版本递增"，
    // 因此入口只需转发——校验与回落语义在服务层单一实现，绝不在这里重复一套）
    if (url.pathname === '/api/protocols' && req.method === 'POST') {
      const ALLOWED = ['override', 'template']
      return readJsonBody(req).then(
        (body) => {
          const action = String(body?.action ?? '')
          if (!ALLOWED.includes(action)) return sendJson(res, 400, { ok: false, error: `非法 action（允许: ${ALLOWED.join('|')}）：${action || '缺失'}` })
          const r = action === 'override'
            ? service.upsertProtocol(body?.probe_id ?? body?.probeId, { ...body, by: 'console' })
            : service.upsertProtocolTemplate({ ...body, id: body?.id ?? body?.template_id, by: 'console' })
          invalidateApiNow()
          return sendJson(res, r.ok ? 200 : 400, r)
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // POST /api/control/purge：控制审计维护（沿用治理账本 purge 惯例，维护动作本身留痕）
    if (url.pathname === '/api/control/purge' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => {
          const r = service.purgeControlRows({ taskId: body?.task_id ?? body?.taskId ?? '*', by: 'console', reason: body?.reason })
          invalidateApiNow()
          return sendJson(res, 200, r)
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // GET /api/tune：自优化提案（只读 dryRun，不写台账）；POST 应用/查台账
    if (url.pathname === '/api/tune' && req.method === 'GET') {
      // 自优化建议每次都要扫样本/做权重计算：15s 缓存（store 写入仍会失效），页面 SSE 刷新不再反复触发
      return memoApi('tune:suggest', () => service.selfTune({ mode: 'suggest', dryRun: true }), 15000, suggestionCache).then(
        (r) => sendJson(res, 200, { ok: true, mode: r.mode, report: r.report, proposals: r.proposals, input: r.input }),
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    if (url.pathname === '/api/tune' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => {
          const action = String(body?.action ?? 'suggest')
          if (action === 'history') return sendJson(res, 200, { ok: true, history: service.tuneHistory(Number(body?.limit) || 20) })
          if (!['suggest', 'apply'].includes(action)) return sendJson(res, 400, { ok: false, error: `非法 action（suggest|apply|history）：${action}` })
          return service.selfTune({ mode: action, minConfidence: body?.minConfidence }).then(
            (r) => { invalidateApiNow(); return sendJson(res, 200, { ok: true, ...r }) },
            (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          )
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // 额外返回偏好记录（modelId/偏好内容 reason/时间），页面 ★ 悬停展示内容
    // 附带执行画像派生字段（真实任务执行成功率/样本数——页面展示'实测'）
    // 兜底执行模型状态先算一次（每行标记 + 顶部开关共用；避免逐行重复解析会话模型）
    const executorFallback = service.executorFallbackView()
    if (url.pathname === '/api/models') return sendJson(res, 200, {
      ok: true,
      models: service.models.map((m) => ({
        ...m,
        priceInputCny: cnyOf(m.price?.inputPer1k ?? null),
        preferred: service.preferredModelId() === m.id,
        execSuccessRate: m.exec?.attempts ? Math.round((m.exec.complete / m.exec.attempts) * 1000) / 1000 : null,
        execAttempts: m.exec?.attempts ?? 0,
        measuredCaps: m.measured ?? [],
        // 自适应能力（分维画像达标的动态能力——页面"能力"列可与静态 capabilities 对照）
        dynamicCapabilities: service.dynamicCapabilitiesOf(m.id),
        // 漂移监控闭环观测面：漂移快照 + 自动复评排队/上次复评时间（页面可显示）
        drift: driftOf(m),
        autoReeval: m.autoReeval ?? null,
        autoReevalAt: m.autoReevalAt ?? null,
        // 兜底模型标记（页面「兜底」列；null 表示"用主模型"）
        fallback: executorFallback.modelId === m.id
      })),
      preference: service.preference(),
      // 偏好文案解析状态（低成本模型解析出的能力标签 + 缓存/陈旧标记）
      preferenceParse: service.preferenceParseView(),
      // 兜底执行模型状态（是否启用/指向/解析结果——页面顶部开关与提示）
      executorFallback
    })
    // 兜底执行模型开关（控制台写路径）：{enabled?, modelId?（null=主模型）}
    if (url.pathname === '/api/executor-fallback' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => {
          try {
            const view = service.setExecutorFallback({
              enabled: body?.enabled,
              modelId: body && Object.prototype.hasOwnProperty.call(body, 'modelId') ? body.modelId : undefined
            })
            invalidateApiNow()
            return sendJson(res, 200, { ok: true, executorFallback: view })
          } catch (error) {
            invalidateApiNow() // 失败也可能已落库（启用校验失败）→ 缓存必须失效，页面看到真实状态
            return sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── 路由权重学习（链③ 观测面/应用线） ──
    if (url.pathname === '/api/routing' && req.method === 'GET') {
      const mode = url.searchParams.get('mode') ?? service.config.routingMode
      // 分支：applied 读文件必须实时（CLI 应用/回滚不会触发 store append 缓存失效）；
      // 只把样本回归 suggestion 放 15s 独立缓存，避免应用权重后 15s 内读回旧 applied。
      const applied = service.loadRoutingWeights()
      const suggestion = memoApi('routing:suggestion:' + mode, () => service.suggestRoutingWeights(mode), 15000, suggestionCache)
      return sendJson(res, 200, {
        ok: true,
        mode,
        applied: applied?.weights ?? null,
        appliedMode: applied?.mode ?? null,
        appliedAt: applied?.appliedAt ?? null,
        suggestion: suggestion.ok ? { weights: suggestion.weights, deltas: suggestion.deltas, stats: suggestion.stats } : { reason: suggestion.reason },
        samples: service.store.load('routing_samples').length,
        audit: applied?.audit ?? []
      })
    }
    if (url.pathname === '/api/routing' && req.method === 'POST') {
      return readJsonBody(req).then((b) => {
        const action = b?.action === 'rollback' ? 'rollback' : 'apply'
        try {
          const out = action === 'rollback'
            ? service.rollbackRoutingWeights()
            : service.setRoutingWeights(String(b?.mode ?? 'balanced'), b?.weights ?? null, 'ui')
          invalidateApiNow() // 应用/回滚必须立即清路由建议与聚合缓存，页面下一次 GET 不能读到旧 applied/suggestion
          sendJson(res, 200, { ok: true, ...(out ?? {}) })
        } catch (error) {
          invalidateApiNow()
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }, (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }))
    }
    // ── 预算再平衡（链 4.11 台账 + 共享池余额） ──
    if (url.pathname === '/api/budget') {
      const transfers = service.store.load('budget_transfers').slice(-100).reverse()
      return sendJson(res, 200, {
        ok: true,
        shared: service.sharedPoolBalance(),
        config: { rebalance: service.config.budgetRebalance !== false, keep: service.config.budgetRebalanceKeep ?? 0.5, grantRatio: service.config.budgetGrantRatio ?? 0.2 },
        transfers
      })
    }
    // ── 评价器校准链（链④ 样本列表） ──
    if (url.pathname === '/api/watchdog/calibration') {
      return sendJson(res, 200, { ok: true, samples: service.store.load('evaluator_calibration').slice(-100).reverse() })
    }
    if (url.pathname === '/api/matrix') return sendJson(res, 200, memoApi('matrix:' + (service.registryVersion?.() ?? 0), matrixPayload))
    // 能力矩阵重置：清除评测回写（profile_overrides.json），恢复静态基准画像，重新评测后矩阵显示实测
    if (url.pathname === '/api/matrix/reset' && req.method === 'POST') {
      try {
        return sendJson(res, 200, { ok: true, ...service.resetModelProfiles() })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
    if (url.pathname === '/api/policies') return sendJson(res, 200, { ok: true, policies: service.store.query('policies', () => true) })
    // ── 评测用例库（页面管理）：GET 列表 / POST add|remove / 运行评测（POST /api/evaluate） ──
    // 评测用例库接口：evalCasesApi 为 async（add 含 LLM 能力判断）——GET/POST 统一 await
    if (url.pathname === '/api/eval-cases' && req.method === 'GET') {
      return service.evalCasesApi('list').then((r) => sendJson(res, 200, r), (e) => sendJson(res, 500, { ok: false, error: e?.message ?? String(e) }))
    }
    if (url.pathname === '/api/eval-cases' && req.method === 'POST') {
      // evalCasesApi 为 async（add 含 LLM 能力判断）——must await；Promise 直接进 sendJson 会序列化为 {}
      return readJsonBody(req).then(
        (body) => service.evalCasesApi(body.action, body).then(
          (r) => sendJson(res, 200, r),
          (e) => sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) })
        ),
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── 能力目录（只增不改不删）：GET 列表 / POST add ──
    if (url.pathname === '/api/capabilities' && req.method === 'GET') return sendJson(res, 200, service.capabilityApi('list'))
    if (url.pathname === '/api/capabilities' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => {
          try {
            return sendJson(res, 200, service.capabilityApi('add', body))
          } catch (error) {
            // 分支：capabilityApi 是同步校验，空名/超长/未知 action 不能抛在 promise 回调里变成 unhandledRejection
            return sendRouteError(res, error)
          }
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── L0 能力库：GET 列表 / POST generate|add|run / DELETE remove ──
    if (url.pathname === '/api/l0' && req.method === 'GET') {
      return service.l0Api('list').then(
        (r) => sendJson(res, 200, r),
        (e) => sendJson(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) })
      )
    }
    if (url.pathname === '/api/l0' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => {
          // action 白名单——未知/拼错值（如 remove）不再静默映射 generate（= 白烧一次 LLM 成本+污染能力库）
          const action = body?.action
          if (!['add', 'run', 'generate', 'remove', 'list'].includes(action)) {
            return sendJson(res, 400, { ok: false, error: `非法 action（允许: add|run|generate|remove|list）：${String(action ?? '缺失')}` })
          }
          return service.l0Api(action, body).then(
            (r) => sendJson(res, 200, r),
            // 分支：l0Api 的校验/未找到/生成失败是 Promise reject；旧代码无 reject handler → HTTP 永不响应
            (error) => sendRouteError(res, error)
          )
        },
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    if (url.pathname === '/api/l0' && req.method === 'DELETE') {
      return readJsonBody(req).then(
        (body) => service.l0Api('remove', { id: body?.id }).then(
          (r) => sendJson(res, 200, r),
          (error) => sendRouteError(res, error)
        ),
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── 一键评测（真正运行，落地）：POST 启动后台评测 / GET status 轮询 / GET /api/evaluations 结果 ──
    if (url.pathname === '/api/evaluate' && req.method === 'POST') {
      return readJsonBody(req).then(
        (body) => sendJson(res, 200, startUiEvaluate(body)),
        (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    if (url.pathname === '/api/evaluate/status') return sendJson(res, 200, evaluateStatusPayload())
    if (url.pathname === '/api/evaluations') {
      return sendJson(res, 200, memoApi('evaluations', () => ({
        ok: true,
        // 最近 20 条运行（agent 侧与页面侧统一可见；倒序展示）
        runs: service.store.query('evaluations', () => true).slice(-20).reverse()
      })))
    }
    // ── 模型发现刷新（模型注册表"刷新发现"按钮）：重新拉取 DSH llm 目录，纳入插件装载后新注册的本地模型 ──
    // 置于 modelMatch 正则之前：/api/models/refresh 否则会被 `/api/models/<id>` 误捕获为模型 id
    if (url.pathname === '/api/models/refresh' && req.method === 'POST') {
      return service.discoverModels().then(
        (discovered) => sendJson(res, 200, { ok: true, modelCount: service.models.length, discovered: discovered.length }),
        (error) => sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      )
    }
    // ── 模型启停/偏好/单价/删除（页面模型管理）：POST /api/models/<id> ──
    const modelMatch = /^\/api\/models\/([^/]+)$/.exec(url.pathname)
    if (modelMatch && req.method === 'POST') {
      const modelId = decodeURIComponent(modelMatch[1])
      return readJsonBody(req).then((body) => {
        // enabled（启停）与 preferred（模型偏好）可单独/同时设置
        try {
          const out = {}
          if (typeof body.enabled === 'boolean') Object.assign(out, service.setModelEnabled(modelId, body.enabled))
          // 偏好内容（reason）随 preferred 一起设置——路由按内容覆盖匹配
          if (typeof body.preferred === 'boolean') Object.assign(out, service.setModelPreference(body.preferred ? modelId : null, typeof body.reason === 'string' ? body.reason : null))
          // 设置/清除模型单价（用户覆盖层）：price 对象设置，clear_price 清除（三级优先级：提供方权威 > 用户设置 > 默认）
          if (body.price !== undefined || body.clear_price === true) Object.assign(out, service.setModelPrice(modelId, body.price, body.clear_price === true))
          // 手动删除**不可用**条目（仅 status:'inactive' 且 removedFromSource 的模型允许；可用模型删除会被拒绝）
          if (body.remove === true) {
            const del = service.removeModel(modelId)
            if (!del.removed) return sendJson(res, 400, { ok: false, modelId, error: 'only inactive/removed models can be deleted（' + (del.reason ?? '') + '）' })
            Object.assign(out, del)
          }
          if (Object.keys(out).length === 0) return sendJson(res, 400, { ok: false, error: 'enabled/preferred/price/clear_price/remove required (boolean | object)' })
          return sendJson(res, 200, { ok: true, modelId, ...out })
        } catch (error) {
          return sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) })
        }
      }, (error) => sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : String(error) }))
    }
    const taskMatch = /^\/api\/task\/([^/]+)$/.exec(url.pathname)
    if (taskMatch) {
      const p = taskPayload(decodeURIComponent(taskMatch[1]))
      if (p.attempts) for (const a of p.attempts) a.costCny = cnyOf(a.cost)
      return sendJson(res, 200, p)
    }
    // ── SSE 实时事件流（任务/节点/尝试记录变更即时推送，页面无需轮询） ──
    if (url.pathname === '/api/events') return attachEvents(res)
    if (url.pathname === '/favicon.ico') {
      res.writeHead(204)
      return res.end()
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
      // 首屏即带语言：页面在脚本执行前就拿到 DSH 设置语言（避免先按回退渲染再闪一下换语言）
      return res.end(renderPage({ lang: locale.clientValue() }))
    }
    return sendJson(res, 404, { ok: false, error: 'not found' })
  }

  /** SSE 连接：订阅存储写入事件；心跳保持连接（默认 15s，与轮询共存）。 */
  function attachEvents(res) {
    // 活跃 SSE 连接登记（stop 时统一销毁）
    sseConns.add(res)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    let closed = false
    res.write('retry: 3000\n\n')
    // 推送节流（1.5s 窗口合并最后一条）——评测/执行期每 append 即推一次导致浏览器端
    // 无限 refresh 风暴；窗口内最新事件保留、窗口止推一条（序列不重要：前端按 event 触发刷新）
    let pushPending = null
    let pushTimer = null
    /** 真正写出一条事件（节流定时器与"必达"事件共用；失败即销毁连接）。 */
    const writeEvent = (item) => {
      if (closed || !item) return
      try {
        res.write(`data: ${JSON.stringify(item)}\n\n`)
      } catch {
        dispose()
      }
    }
    const push = (payload) => {
      if (closed) return
      pushPending = payload
      if (pushTimer) return
      pushTimer = setTimeout(() => {
        pushTimer = null
        if (closed || !pushPending) return
        const item = pushPending
        pushPending = null
        writeEvent(item)
      }, 1500)
    }
    /**
     * 必达事件（不参与节流合并）：语言变更这类"低频但必须送达"的事件若走 push，
     * 可能被紧随其后的 record 覆盖（节流只保留窗口内最后一条）→ 页面语言再也等不到更新。
     * 先冲出挂起项再直发，保证顺序（先 record 后 lang 的语义不被交换）。
     */
    const pushNow = (payload) => {
      if (closed) return
      if (pushTimer) {
        clearTimeout(pushTimer)
        pushTimer = null
      }
      if (pushPending) {
        const item = pushPending
        pushPending = null
        writeEvent(item)
      }
      writeEvent(payload)
    }
    /**
     * 语言变更的**兜底投递**（与 settings 事件并列的第二条通道，不依赖宿主事件）。
     *
     * 为什么必须双通道（实机复现）：DSH 设置写入 → settings-file watcher 落盘 → 设置服务发
     * `settings/document-updated` 是一条**跨插件事件链**；一旦该事件没到达本插件（服务查找/事件
     * 命名/注册时机任一环节异常），控制台就永远收不到语言变更——实机实测：`/api/lang` 已返回新值、
     * SSE 却一帧不发（页面停在旧语言），而这条链**没有任何报错**。
     *
     * 兜底通道同样确定：设置写入必然先把存储标脏（append/合并）→ 关闭语言差异检测——每次连接
     * 收到 push 前先 `pollChange()`，语言真的变了才直发（未变零开销、无重复帧）。SSE 空闲时由心跳
     * 触发同一条投递；页面另有 30s 轮询兜底，因此"设置变更 → 页面跟随"最终必定发生。
     */
    const flushLang = () => {
      const changed = locale.pollChange()
      if (changed) pushNow({ event: 'lang', value: changed.value, at: new Date().toISOString() })
    }
    const onRecord = (event) => {
      push({ event: 'record', ...event, at: new Date().toISOString() })
      flushLang()
    }
    const heartbeat = setInterval(() => {
      if (closed) return
      flushLang() // 空闲连接也跟随语言（设置事件缺席时的唯一机会）
      try {
        res.write(`: ping ${Date.now()}\n\n`)
      } catch {
        dispose()
      }
    }, 15000)
    const dispose = () => {
      if (closed) return
      closed = true
      sseConns.delete(res)
      clearInterval(heartbeat)
      clearTimeout(pushTimer) // 节流定时器一并清理（≤1.5s 有界，防残留回调）
      pushPending = null
      unsubscribe()
      try { res.end() } catch { /* 已断开 */ }
    }
    const unsubscribe = service.store.onAppend(onRecord)
    // 客户端断开（含浏览器 EventSource 重连）以 'close'/'error' 异步到达：统一走 dispose 幂等清理
    res.on('close', dispose)
    res.on('error', dispose)
  }

  return {
    start(portOverride) {
      if (server?.listening) return port
      // 启动时获取一次汇率（当日无数据且未尝试过才触发后台拉取；否则直接读落库——"启动一次+每日一次"）
      rateService.get()
      port = Number(portOverride) || port
      const created = http.createServer((req, res) => {
        // 分支：handle 的多数分支返回 Promise；旧实现只 try/catch 同步调用，异步 reject 会变成
        // unhandledRejection 并让请求悬空。统一 Promise.resolve().then 捕获，仍有同步异常也收口。
        Promise.resolve().then(() => handle(req, res)).catch((error) => {
          // 分支解决：handle 内已发送响应头（如 SSE `text/event-stream`）后抛错时，
          // 响应体已确定不可回写，无法再 sendJson 500；采用销毁连接收尾，避免二次
          // writeHead 抛 ERR_HTTP_HEADERS_SENT 崩溃进程（sendJson 内的 headersSent 守卫兜底）。
          if (res.headersSent || res.writableEnded) {
            try { res.destroy() } catch { /* 连接已关闭 */ }
            return
          }
          sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
        })
      })
      server = created
      // 分支解决：listen 的失败（EADDRINUSE/EACCES 等）以异步 'error' 事件到达，start() 调用方的
      // try/catch 只能覆盖同步异常；无 'error' 监听时 Node 会按未捕获异常终止整个宿主——实测第二个
      // dsh web 实例因 8788 已被占用输出 `dsh: fatal uncaught exception` 并以 code 1 退出。
      // 这里收敛为"控制台启动失败"：记录并通过 onError 上报，释放半启动实例，
      // dsh web 主服务与其它插件继续运行（控制台是辅助面板，不应拖垮宿主）。
      created.on('error', (error) => {
        if (server === created && !created.listening) {
          startFailure = error
          server = null // 未进入监听：丢弃引用，后续 start() 可重建
        }
        try {
          options.onError?.(error)
        } catch {
          /* 上报回调自身失败不得反向影响宿主 */
        }
      })
      // 实际端口以 listen 回调为准（port 0 = 系统分配）
      created.once('listening', () => {
        startFailure = null
        port = created.address()?.port ?? port
        startTime = new Date().toISOString()
        try {
          options.onListening?.(port)
        } catch {
          /* 回调失败不影响已启动的服务 */
        }
      })
      created.listen(port, host)
      return port
    },
    stop() {
      // 生命周期完善：先销毁全部活跃 SSE 连接（EventSource keep-alive 会让 server.close 挂起），
      // 再关闭监听——插件卸载/HMR/宿主退出不再等待长连接
      // 清理失败缓存监听与防抖定时器（stop 后不残留 append 唤醒/定时器空转）
      clearTimeout(invalidateTimer)
      invalidateTimer = null
      try { uninvalidate?.() } catch { /* 注销失败不阻塞停止 */ }
      for (const res of sseConns) {
        try { res.destroy() } catch { /* 已断开 */ }
      }
      sseConns.clear()
      if (server?.listening) server.close()
    },
    status() {
      return server?.listening ? { port, host, startTime } : null
    },
    /** 最近一次启动失败原因（null=无）：status() 只描述运行中实例，失败态需要单独查询。 */
    lastError() {
      return startFailure
    },
    /**
     * 语言变更广播（宿主设置事件 / 写入回执 / 存储事件三条驱动共用同一实现）。
     * 只推"语言真的变了"的事件（locale.pollChange 去重），失败连接跳过不影响其它连接。
     * @returns {boolean} 是否真的广播了（未变更 → false）
     */
    broadcastLang,
    /** 当前界面语言视图（诊断/自检）：value=当前值，pushed=已推给页面的值，writable=可否写回设置 */
    langView: langViewOf
  }
}
