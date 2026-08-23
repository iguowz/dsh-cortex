// 运行态（8788）一次性探测：页面脚本/overview/timeline
import http from 'node:http'

const get = (p) => new Promise((resolve) => {
  let d = ''
  const r = http.get({ host: '127.0.0.1', port: 8788, path: p }, (res) => {
    res.on('data', (c) => { d += c })
    res.on('end', () => resolve({ code: res.statusCode, body: d }))
  })
  r.on('error', (e) => resolve({ code: 'ERR', body: e.message }))
  r.setTimeout(3000, () => { r.destroy(); resolve({ code: 'TIMEOUT', body: '' }) })
  r.end()
})

const page = await get('/')
const m = page.body.match(/<script>([\s\S]*?)<\/script>/)
let syntax = 'NO-SCRIPT'
if (m) {
  try { new Function(m[1]); syntax = 'OK' } catch (e) { syntax = 'ERR:' + e.message }
}
console.log('page:', page.code, 'script:', syntax, 'hasMainModel:', page.body.includes('主模型'), 'hasTrend:', page.body.includes('趋势'), 'hasEventsTable:', page.body.includes('时间线'), 'len:', page.body.length)
const ov = await get('/api/overview')
console.log('overview:', ov.code, 'hasTasks:', ov.body.includes('"tasks"'))
const tl = await get('/api/timeline?hours=24')
console.log('timeline:', tl.code, 'points:', JSON.parse(tl.body).points.length)
process.exit(0)
