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

    /** 本次插件需要的 ClientContext 服务（与官方 ui-jobs 同风格：服务名，非包名）。 */
    const inject = ['slots']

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
      var label = wide ? jsx('span', { children: '看门狗' }) : null
      return jsx('button', {
        onClick: function () {
          window.open('http://127.0.0.1:8788/watchdog', '_blank')
        },
        onMouseEnter: function () { setHover(true) },
        onMouseLeave: function () { setHover(false) },
        title: '看门狗：定时任务注入与目标达成评估循环',
        'aria-label': '看门狗',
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
      var base = 'http://127.0.0.1:' + ((window.__CORTEX_CFG__ && window.__CORTEX_CFG__.uiPort) || 8788)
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
          jsx('div', { style: { fontWeight: 600, marginBottom: 6, fontSize: 15, color: 'var(--dsw-alias-label-primary)' }, children: 'Cortex 控制台' }),
          jsx('div', { style: { color: 'var(--dsw-alias-label-secondary)', margin: '0 0 14px', lineHeight: 1.6, fontSize: 13 }, children: '低成本多模型编排引擎：任务轨迹 / KPI 报表 / 模型矩阵 / 评测中心 / 看门狗管理。' }),
          jsx('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' }, children: [
            btn('打开控制台', base),
            btn('看门狗管理页', base + '/watchdog')
          ] })
        ],
        style: { maxWidth: 420 }
      })
    }

    /** 客户端插件主体：注册侧边栏 foot 动作 + 设置弹窗 section 页（两槽并列，互不影响）。 */
    function apply(ctx) {
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'cortex-watchdog',
        order: 99 // 与其它 foot 动作并列（list 槽），序号仅作并列顺序
      }, WatchdogAction))
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'cortex',
        order: 80, // nav 位置：general/models/plugins/agent-presets 之后追加
        label: 'Cortex 控制台'
      }, CortexSection))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  }
})
