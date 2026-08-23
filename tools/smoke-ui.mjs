// 一次性冒烟：验证修复后的页面脚本语法 + 模型开关 + 时间线
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { createUiServer } from '../lib/ui-server.js'

const req = (port, p, opt) => new Promise((resolve) => {
  const r = http.request({ host: '127.0.0.1', port, path: p, method: opt?.method || 'GET', headers: opt?.headers || {} }, (res) => {
    let d = ''
    res.on('data', (c) => { d += c })
    res.on('end', () => resolve({ code: res.statusCode, body: d }))
  })
  r.on('error', (e) => resolve({ code: 'ERR', body: e.message }))
  if (opt?.body) r.write(opt.body)
  r.end()
})

const ctx = { logger: { info() {}, warn() {}, error() {} }, get() { return undefined }, effect(gen) { const it = gen(); let s = it.next(); while (!s.done) s = it.next(); return { dispose: () => {} } } }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-ui5-'))
const svc = new CortexService(ctx, { stateDir: dir, modelsFile: path.resolve('config/models.yaml') })
const ui = createUiServer(svc, { port: 8794 })
ui.start()
await new Promise((r) => setTimeout(r, 300))

const page = (await req(8794, '/')).body
const m = page.match(/<script>([\s\S]*?)<\/script>/)
try {
  new Function(m[1])
  console.log('FIXED PAGE SCRIPT SYNTAX OK (len ' + m[1].length + ')')
} catch (e) {
  console.log('FIXED PAGE SCRIPT ERROR:', e.message)
  process.exit(1)
}
const toggled = await req(8794, '/api/models/Qwen3.8-9B-GGUF', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) })
console.log('toggle Qwen off:', toggled.code, toggled.body.includes('disabled'))
const tl = JSON.parse((await req(8794, '/api/timeline?hours=24')).body)
console.log('timeline points:', tl.points.length)
console.log('page data-id delegation:', page.includes('data-id="') && page.includes('addEventListener'))
console.log('page mainModel label:', page.includes('主模型'))
// SSE：必须收到首帧 retry（此前 req.on(close) 误用导致 0 字节挂断/浏览器"重连中"）
await new Promise((resolve) => {
  const s = http.get({ host: '127.0.0.1', port: 8794, path: '/api/events' }, (res) => {
    let b = ''
    res.on('data', (c) => {
      b += c
      if (b.includes('retry:')) {
        console.log('SSE first frame OK:', JSON.stringify(b.slice(0, 30)))
        s.destroy()
        resolve()
      }
    })
  })
  s.on('error', (e) => { console.log('SSE ERROR:', e.message); resolve() })
  setTimeout(() => { console.log('SSE TIMEOUT'); s.destroy(); resolve() }, 3000)
})
ui.stop()
process.exit(0)
