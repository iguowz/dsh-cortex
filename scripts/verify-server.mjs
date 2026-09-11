/**
 * 隔离验证服务（仅本地排查用，不属于插件产物）：
 * 在备用端口起一个控制台，用当前仓库代码（renderPage / /api/* 全量）做界面与数据面核验。
 *
 * 状态目录**缺省是本次新建的临时目录**（退出即删）——此前缺省指向真实 stateDir，
 * 意味着任何人直接 `node scripts/verify-server.mjs` 都会对**真实存储**起一个可 POST 的控制台
 * （有误改真实状态的风险，且硬编码了某台机器的绝对路径）。
 * 需要看真实数据时**显式**给 `CORTEX_VERIFY_STATE_DIR`（此时退出不删除该目录）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService, dshHomeDir } from '../lib/service.js'
import { createUiServer } from '../lib/ui-server.js'
import { LocalePreference } from '../lib/locale.js'

const explicit = process.env.CORTEX_VERIFY_STATE_DIR
const stateDir = explicit ?? fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-verify-'))
const port = Number(process.env.CORTEX_VERIFY_PORT ?? 8790)
// 语言跟随核验：隔离服务**不注入 settings 服务**（与独立控制台同构）——只读跟随设置文档。
// 缺省读真实 DSH 设置文档（验证"控制台确实跟随通用设置的语言"）；CORTEX_VERIFY_SETTINGS_FILE 可指向夹具。
const settingsFile = process.env.CORTEX_VERIFY_SETTINGS_FILE ?? path.join(dshHomeDir(), 'settings.yaml')

const svc = new CortexService(
  { logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined },
  { stateDir, modelsFile: null }
)
const locale = new LocalePreference(svc.ctx, { settingsFile })
const ui = createUiServer(svc, { port, locale })
ui.start()
console.log(`cortex-verify: http://127.0.0.1:${port} (stateDir=${stateDir}${explicit ? ' 显式指定' : ' 临时目录'})`)
console.log(`cortex-verify: 语言=${locale.clientValue() ?? '未设置（页面按浏览器语言回退）'} 设置文档=${settingsFile} 可写=${locale.writable}`)

// 仅清理本次自建的临时目录（显式指定的目录是用户的，绝不删除）
if (!explicit) {
  const cleanup = () => { try { fs.rmSync(stateDir, { recursive: true, force: true }) } catch { /* 清理失败不影响验证结论 */ } }
  process.on('exit', cleanup)
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(0) })
}
