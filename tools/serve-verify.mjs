// 临时 UI 服务（验证用，端口 8800）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { createUiServer } from '../lib/ui-server.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-verify-'))
const ctx = { logger: { info() {}, warn() {}, error() {} }, get() { return undefined }, effect(gen) { const it = gen(); let s = it.next(); while (!s.done) s = it.next(); return { dispose: () => {} } } }
const svc = new CortexService(ctx, { stateDir: dir, modelsFile: path.resolve('config/models.yaml'), uiEnabled: false })
// 造一个任务 + usage，保证页面有数据展示
const parent = { session: { id: 'v', header: {} }, options: {} }
await svc.startTask({ goal: '验证任务', input: { t: 'x' }, profile: { task_type: 'x', domain: 'd', complexity: 0.3, risk: 0.2, quality_requirement: 0.85, budget_limit: 0.02 } }, parent)
svc.store.append('usage', { taskId: 'demo', role: 'A', kind: 'start', model: '主模型(supervisor)', tier: 'L3', tokens: {}, cost: 0.001, estimated: true, at: new Date().toISOString() })
svc.store.append('attempts', { id: 'att-demo', taskId: 'demo', nodeId: 'T0.1', model: 'Qwen3.8-9B-GGUF', tier: 'L1', status: 'complete', cost: 0.000003, at: new Date().toISOString() })
const ui = createUiServer(svc, { port: 8800 })
ui.start()
console.log('UI ready on 8800, pid=' + process.pid)
process.on('SIGTERM', () => { ui.stop(); process.exit(0) })
setInterval(() => {}, 1 << 30)
