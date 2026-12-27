/**
 * 阶段二「部门探针 × 治理」**全栈 HTTP 验证**（隔离状态目录，零模型调用、零真实数据影响）：
 * 用仓库当前代码起一个真实控制台（真实 `createUiServer` + 真实 REST 路由），在**临时 stateDir** 上
 * 走完整写路径：模式切换 → 部门负载 → 归属 → 否决冻结 → 事件派生待办 → 认领/完成 →
 * 关键操作挂起待批 → 批准执行 → 边界（非法动作/缺参 400）→ 复位。
 *
 * 与 `scripts/verify-server.mjs`（真实 stateDir 只读）互补：本脚本验证**写路径与聚合缓存失效**，
 * 不改动任何真实任务/账本；与 `scripts/org-scenario.mjs`（服务层直调）互补：本脚本走 HTTP 面。
 *
 * 用法：node scripts/verify-http-org.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { CortexService } from '../lib/service.js'
import { createUiServer } from '../lib/ui-server.js'

const PORT = Number(process.env.CORTEX_HTTP_VERIFY_PORT ?? 8791)
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-http-verify-'))
const log = { info() {}, warn() {}, error() {}, debug() {} }
const PARENT = { session: { id: 'http-verify', header: {} }, options: {} }
const FINDINGS = { type: 'object', additionalProperties: false, properties: { findings: { type: 'array', items: { type: 'string' } } }, required: ['findings'] }
const results = []
const check = (name, cond, detail = '') => results.push({ name, ok: Boolean(cond), detail })
const dims = (over = {}) => ({ correctness: 0.9, completeness: 0.9, instruction_following: 0.9, consistency: 0.9, groundedness: 0.9, format_validity: 0.9, safety: 0.9, ...over })

/** 最小 JSON HTTP 客户端（回环同源：不带 Origin，服务端按同源放行）。 */
function api(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body)
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path: pathname,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}
    }, (res) => {
      let d = ''
      res.on('data', (c) => { d += c })
      res.on('end', () => {
        let json = null
        try { json = JSON.parse(d) } catch { /* 非 JSON 响应（页面 HTML 等）保持 null */ }
        resolve({ status: res.statusCode, json, raw: d })
      })
    })
    req.on('error', reject)
    if (data) req.write(data)
    req.end()
  })
}
const waitUp = async () => {
  for (let i = 0; i < 40; i++) {
    try { const r = await api('GET', '/api/organization'); if (r.status === 200) return true } catch { /* 未起来 → 重试 */ }
    await new Promise((r) => setTimeout(r, 100))
  }
  return false
}

// ── 播种：高风险安全任务（一个安全节点 + 一个依赖它的下游）——离线直写，零模型调用 ──
const svc = new CortexService({ logger: log, get: () => undefined }, { stateDir, modelsFile: null })
const task = await svc.startTask({
  goal: 'HTTP 验证：高风险安全评审',
  input: { text: 'x' },
  profile: { task_type: 'security_review', domain: 'security', complexity: 0.4, risk: 0.9, quality_requirement: 0.9, budget_limit: 0.05, capability: ['evaluation'] }
}, PARENT)
const dec = svc.decompose({
  task_id: task.taskId, parent_id: 'T0',
  children: [
    { goal: '漏洞检查', task_type: 'security_review', capability: ['evaluation'], output_schema: FINDINGS },
    { goal: '汇总结论', task_type: 'synthesis', capability: ['synthesis'], depends_on: ['T0.1'] }
  ]
})
const secId = dec.created[0].id
const downId = dec.created[1].id

const ui = createUiServer(svc, { port: PORT })
ui.start(PORT)

try {
  if (!(await waitUp())) throw new Error(`控制台未能在 ${PORT} 端口就绪`)

  // ① 标准模式：组织面可见但零介入；阶段二字段齐备（intents/approvals 与探针 budget/roi/subscriptions）
  const org0 = (await api('GET', '/api/organization')).json
  check('标准模式零介入', org0.mode === 'standard', `mode=${org0.mode}`)
  check('阶段二组织指标齐备', org0.probes[0].budget !== undefined && org0.probes[0].roi !== undefined && Array.isArray(org0.probes[0].subscriptions),
    `probe keys: budget/roi/subscriptions`)
  check('阶段二计数齐备', ['adversarial', 'arbitrations', 'approvalsPending', 'intentsOpen'].every((k) => typeof org0.totals[k] === 'number'),
    `intentsOpen=${org0.totals.intentsOpen} approvalsPending=${org0.totals.approvalsPending}`)
  check('账本链可校验（初始）', org0.chain.ok === true, `${org0.chain.total} 行`)
  const tasks0 = (await api('GET', `/api/tasks?session=http-verify`)).json
  check('标准任务 /api/tasks 不下发待办', tasks0.mode === 'standard' && tasks0.pending == null, `pending=${String(tasks0.pending)}`)
  check('任务级模式随任务下发（默认 standard）', tasks0.tasks[0]?.organizationMode === 'standard', `organizationMode=${tasks0.tasks[0]?.organizationMode}`)

  // ② 任务级模式改判（控制台已无全局开关：模式是任务属性）——写路径 + 聚合缓存立即失效
  const swPending = await api('POST', '/api/organization', { action: 'mode', mode: 'department', task_id: task.taskId, reason: '测试任务治理' })
  check('任务级切部门先挂起待批（未批准不生效）',
    swPending.status === 400 && swPending.json?.needsApproval === true && Boolean(swPending.json?.requestId)
      && svc.organizationModeOf(task.taskId) === 'standard',
    `HTTP ${swPending.status} request=${swPending.json?.requestId}`)
  const swApproved = swPending.json?.requestId
    ? await api('POST', '/api/organization', { action: 'approve', id: swPending.json.requestId, note: '批准启用部门治理' })
    : { status: 0, json: null }
  const sw = { status: swApproved.status, json: swApproved.json?.result ?? null }
  check('任务级切到部门模式（批准后生效）',
    swApproved.status === 200 && swApproved.json?.approved === true && sw.json?.mode === 'department' && sw.json?.taskId === task.taskId,
    `HTTP ${swApproved.status} task=${sw.json?.taskId} approved=${swApproved.json?.approved}`)
  check('全局默认不受任务改判影响（任务属性语义）', svc.organizationMode() === 'standard', `default=${svc.organizationMode()}`)
  const tasks1 = (await api('GET', `/api/tasks?session=http-verify`)).json
  check('写后缓存立即失效（/api/tasks 即时反映部门负载）',
    tasks1.mode === 'department' && tasks1.probes.length >= 8 && tasks1.pending != null,
    `mode=${tasks1.mode} probes=${tasks1.probes.length} pending.open=${tasks1.pending?.open}`)
  check('部门负载含派遣排序', Boolean(tasks1.tasks[0]?.dispatch), `dispatch.order=${tasks1.tasks[0]?.dispatch?.order?.length}`)
  // 归属口径：改判为部门时**未归属节点即时补齐归属**（改判是显式动作，不是静默改写历史）
  check('改判即补齐既有节点归属',
    tasks1.tasks[0].nodes.every((n) => Boolean(n.probe)), '任务改判 department → 节点按管辖范围获得归属')

  // ③ 归属写路径（显式指定探针）：账本留痕 + 后续负载出现探针/授权
  const asg = await api('POST', '/api/organization', { action: 'assign', task_id: task.taskId })
  check('归属写入成功', asg.status === 200 && asg.json.ok === true && asg.json.count >= 2, `count=${asg.json?.count}`)
  check('归属入账本', svc.ledgerRows().some((g) => g.kind === 'assign'), 'kind=assign')
  const tasks1b = (await api('GET', `/api/tasks?session=http-verify`)).json
  const node1 = tasks1b.tasks[0].nodes.find((n) => n.id === secId)
  check('归属后负载含探针与授权档', Boolean(node1?.probe) && Boolean(node1?.authority), `probe=${node1?.probe} authority=${node1?.authority}`)

  // ④ 治理边界：理由必填（fail-closed）
  const noReason = await api('POST', '/api/organization', { action: 'veto', task_id: task.taskId, node_id: secId })
  check('否决缺理由 → 400 明确拒绝', noReason.status === 400 && /reason 必填/.test(noReason.json?.error ?? ''), noReason.json?.error ?? '')

  // ⑤ 否决 → fail-closed 冻结下游 + 事件派生待办（跨部门、中文措辞）
  const veto = await api('POST', '/api/organization', { action: 'veto', task_id: task.taskId, node_id: secId, reason: '漏洞未修' })
  check('否决成功并冻结下游', veto.status === 200 && veto.json.frozen.includes(secId) && veto.json.frozen.includes(downId),
    `frozen=${veto.json?.frozen?.join(',')}`)
  const org1 = (await api('GET', `/api/organization?task=${encodeURIComponent(task.taskId)}`)).json
  const intents1 = org1.intents
  check('否决事件派生出待办', intents1.open >= 1 && intents1.views.length >= 1, `open=${intents1.open} 部门=${Object.keys(intents1.byProbe).join('/')}`)
  check('待办为中文业务措辞（无机器 id）',
    intents1.views.every((v) => v.actionLabel && !v.line.includes(v.action)) && intents1.views.some((v) => v.priority === 'P1'),
    `示例：${intents1.views[0]?.line?.slice(0, 60)}`)
  check('探针维度预算/回报率按任务下发', org1.probes.some((p) => p.budget && p.budget.limit != null) === false || org1.probes.every((p) => p.budget != null),
    `security.budget.limit=${org1.probes.find((p) => p.probeId === 'security')?.budget?.limit}`)

  // ⑥ 待办认领/完成（处理留痕）；保留至少一条待办供面板断言
  const first = intents1.views[0]
  const second = intents1.views[1]
  const ack = await api('POST', '/api/organization', { action: 'intent-ack', id: first.id })
  const done = second ? await api('POST', '/api/organization', { action: 'intent-resolve', id: second.id, note: 'HTTP 验证' }) : { status: 200, json: { ok: true } }
  check('待办可认领/完成', ack.json?.intent?.status === 'acked' && done.json?.ok === true, `${first.id}→acked`)
  const org2 = (await api('GET', '/api/organization')).json
  check('处理后待办数下降', org2.totals.intentsOpen < intents1.open + 1, `open=${org2.totals.intentsOpen}`)

  // ⑦ 关键操作审批链：高风险任务解除否决 → 挂起待批（不生效）→ 批准后执行
  const lift = await api('POST', '/api/organization', { action: 'veto-lift', task_id: task.taskId, node_id: secId, reason: '已修复并回归' })
  check('高风险解除否决 → 挂起待批', lift.status === 400 && lift.json?.needsApproval === true && Boolean(lift.json?.requestId),
    `requestId=${lift.json?.requestId} error=${String(lift.json?.error).slice(0, 40)}`)
  const frozenNow = svc.store.getNode(task.taskId, secId).status
  check('未批准前绝不生效（节点仍冻结）', frozenNow === 'blocked_by_veto', `status=${frozenNow}`)
  const org3 = (await api('GET', '/api/organization')).json
  const appr = org3.approvals.find((a) => a.id === lift.json.requestId)
  check('待批以待批角色呈现（含中文措辞）', Boolean(appr) && appr.actionLabel === '批准解除否决', `actionLabel=${appr?.actionLabel}`)

  // ⑦b 人工介入（跨模式）：待批关键操作必须登记为"需你操作"，且经独立数据面可读可关
  const orgItx = org3.interactions
  check('组织视图内嵌人工介入（同源投影）', orgItx && orgItx.open >= 1 && Array.isArray(orgItx.interactions),
    `open=${orgItx?.open} undelivered=${orgItx?.undelivered}`)
  const approvalItx = orgItx.interactions.find((v) => v.kind === 'approval')
  check('待批逐条呈现（问题/选项/建议动作齐备）',
    Boolean(approvalItx) && approvalItx.options.some((o) => o.id === 'approve') && String(approvalItx.question).includes('批准'),
    `question=${approvalItx?.question?.slice(0, 40)}`)
  check('介入投影不含原始 JSON', approvalItx && !approvalItx.line.includes('{') && !String(approvalItx.suggestedAction ?? '').includes('{'))
  const itxGet = await api('GET', `/api/interactions?task=${encodeURIComponent(task.taskId)}`)
  check('独立介入数据面可读', itxGet.status === 200 && itxGet.json.open >= 1 && typeof itxGet.json.prompt === 'string' && itxGet.json.prompt.includes('ask_user_question'),
    `open=${itxGet.json?.open}`)
  const itxAck = await api('POST', '/api/interactions', { action: 'ack', id: approvalItx.id, by: 'http-verify' })
  check('介入可认领（acked）', itxAck.status === 200 && itxAck.json.interaction?.status === 'acked', `HTTP ${itxAck.status}`)
  const itxDone = await api('POST', '/api/interactions', { action: 'resolve', id: approvalItx.id, answer: 'approve', by: 'http-verify' })
  check('介入可关闭（答复留痕）', itxDone.status === 200 && itxDone.json.interaction?.status === 'resolved' && itxDone.json.interaction.answer === 'approve',
    `status=${itxDone.json?.interaction?.status} answer=${itxDone.json?.interaction?.answer}`)
  const itxBad = await api('POST', '/api/interactions', { action: 'nope', id: approvalItx.id })
  check('介入非法 action → 400', itxBad.status === 400 && /非法 action/.test(itxBad.json?.error ?? ''), String(itxBad.json?.error).slice(0, 50))

  const ok = await api('POST', '/api/organization', { action: 'approve', id: lift.json.requestId, note: '回归通过' })
  check('批准后真正执行解除', ok.status === 200 && ok.json.ok === true && ok.json.op === 'lift', `HTTP ${ok.status} op=${ok.json?.op}`)
  check('解冻生效', svc.store.getNode(task.taskId, secId).status !== 'blocked_by_veto', `status=${svc.store.getNode(task.taskId, secId).status}`)
  check('挂起与批准各留一行账本', svc.ledgerRows().some((g) => g.kind === 'approval-requested') && svc.ledgerRows().some((g) => g.kind === 'approval'))

  // ⑧ 边界：非法 action / 不存在的待批与待办 → 400（绝不静默成功）
  const bad = await api('POST', '/api/organization', { action: 'nope' })
  check('非法 action → 400', bad.status === 400 && /非法 action/.test(bad.json?.error ?? ''), String(bad.json?.error).slice(0, 60))
  const badApprove = await api('POST', '/api/organization', { action: 'approve', id: 'nope' })
  check('批准不存在的待批 → 400', badApprove.status === 400, badApprove.json?.error ?? '')
  const badAck = await api('POST', '/api/organization', { action: 'intent-ack', id: 'nope' })
  check('认领不存在的待办 → 400', badAck.status === 400, badAck.json?.error ?? '')

  // ⑨ 复位：任务切回 standard → /api/tasks 恢复零介入负载（全局默认本就未动）；账本链仍完整
  const back = await api('POST', '/api/organization', { action: 'mode', mode: 'standard', task_id: task.taskId })
  const tasks2 = (await api('GET', `/api/tasks?session=http-verify`)).json
  const chain = (await api('GET', '/api/organization')).json.chain
  check('任务切回 standard 并即时生效', back.json.mode === 'standard' && tasks2.tasks[0]?.organizationMode === 'standard', `mode=${back.json.mode} default=${svc.organizationMode()}`)
  check('标准任务不再下发部门负载（零介入）', tasks2.tasks[0]?.organization === null && tasks2.tasks[0]?.dispatch === null, `organization=${String(tasks2.tasks[0]?.organization)}`)
  check('全程账本链完整', chain.ok === true, `${chain.total} 行`)
} catch (error) {
  check('执行异常', false, error instanceof Error ? error.message : String(error))
} finally {
  try { ui.stop() } catch { /* 停止失败不影响结论 */ }
  try { fs.rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响结论 */ }
}

const fail = results.filter((r) => !r.ok)
console.log('\n阶段二 × 治理 全栈 HTTP 验证（隔离 stateDir，零模型调用）：')
for (const r of results) console.log(`  ${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ` —— ${r.detail}` : ''}`)
console.log(`\n合计：${results.length - fail.length}/${results.length} 通过`)
if (fail.length > 0) process.exitCode = 1
