/**
 * 任务视图派生单测：RASCI / Eisenhower / MoSCoW / WSJF / 计时 / 结果摘要 / 任务展示状态。
 */
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CortexService } from '../lib/service.js'
import { createUiServer } from '../lib/ui-server.js'
import {
  rasciOf, eisenhowerOf, moscowOf, wsjfOf, nodeTiming, taskTiming,
  displayTaskStatus, resultSummary, nodeView, inputSummary, downstreamCountOf, subtaskSummaryOf
} from '../lib/engine/task-view.js'

// 临时状态目录登记与清理：mkdtempSync 创建的目录在测试文件结束时统一删除——
// 否则每次运行都会在系统临时目录累积上百个 cortex-* 目录（实测累积数万个，纯垃圾）。
const TMP_DIRS = []
function mkTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  TMP_DIRS.push(dir)
  return dir
}
after(() => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch { /* 清理失败不影响测试结论 */ }
  }
})
process.on('exit', () => {
  for (const dir of TMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }) } catch { /* 退出兜底：失败即放弃 */ }
  }
})

const task = { status: 'running', profile: { quality_requirement: 0.9, risk: 0.5 } }

const att = (nodeId, createdAt, latencyMs = 10, cost = 0.001, extra = {}) => ({
  id: `att-${nodeId}-${createdAt}`, taskId: 't1', nodeId, model: 'Qwen3.8-9B-GGUF', tier: 'L1',
  role: 'B', status: 'complete', cost, latencyMs, createdAt: new Date(createdAt).toISOString(), ...extra
})

test('rasciOf：根节点=A；执行节点=R；评判=S；依赖=C', () => {
  assert.deepEqual(rasciOf({ id: 'T0', depth: 0, type: 'planning' }, []), ['A'], '根规划节点仅 A')
  assert.deepEqual(rasciOf({ id: 'T0.1', depth: 1, type: 'executor', finalModel: 'm1', depends_on: [] }, []), ['R'], '执行节点 R')
  assert.deepEqual(
    rasciOf({ id: 'T0.1', depth: 1, type: 'executor', finalModel: 'm1', depends_on: ['T0.2'] },
      [att('T0.1', '2026-01-01T00:00:00Z', 10, 0.001, { stopReason: 'fix-agent' })]),
    ['R', 'S', 'C'],
    'fix-agent 尝试补 S，依赖补 C'
  )
})

test('eisenhowerOf：四象限边界', () => {
  const q1 = eisenhowerOf({ depth: 0, quality_requirement: 0.9, risk: 0.8, status: 'pending' }, task)
  assert.equal(q1.quadrant, 1, '重要且紧急')
  const q2 = eisenhowerOf({ depth: 0, quality_requirement: 0.9, risk: 0.2, status: 'pending' }, task)
  assert.equal(q2.quadrant, 2, '重要不紧急')
  const q3 = eisenhowerOf({ depth: 2, quality_requirement: 0.5, risk: 0.8, status: 'pending' }, task)
  assert.equal(q3.quadrant, 3, '不重要紧急')
  const q4 = eisenhowerOf({ depth: 2, quality_requirement: 0.5, risk: 0.2, status: 'pending' }, task)
  assert.equal(q4.quadrant, 4, '不重要不紧急')
  assert.equal(eisenhowerOf({ depth: 1, quality_requirement: 0.9, risk: 0.5, status: 'failed' }, task).urgent, true, 'failed 态紧急')
})

test('moscowOf：M/S/C/W 档位', () => {
  assert.equal(moscowOf({ id: 'T0', depth: 0, quality_requirement: 0.9, risk: 0.5, status: 'pending', type: 'planning' }, task), 'M', '根目标 M')
  assert.equal(moscowOf({ depth: 1, quality_requirement: 0.85, risk: 0.5, status: 'pending', type: 'executor' }, task), 'S', '质量 0.8-0.9 S')
  assert.equal(moscowOf({ depth: 1, quality_requirement: 0.7, risk: 0.2, status: 'pending', type: 'executor' }, task), 'C', '低风险叶子 C')
  assert.equal(moscowOf({ depth: 1, type: 'planning', status: 'decomposed' }, task), 'W', '容器/被替换 W')
  assert.equal(moscowOf({ depth: 1, type: 'executor', status: 'replaced' }, task), 'W', 'replaced W')
})

test('wsjfOf：零成本下界防除零 + 有界映射', () => {
  const free = wsjfOf({ id: 'T0.1', depth: 1, qualityScore: 0.9, risk: 0.5, status: 'pending' }, [], task)
  assert.ok(Number.isFinite(free.wsjf), '零成本不产生 Infinity')
  assert.ok(free.score >= 0 && free.score <= 100, 'score 有界 [0,100]')
  // 展示分必须可区分：旧线性映射在零成本下把所有节点都压到 100（实机 T0/T0.1 均 100）
  const cheapA = wsjfOf({ id: 'A', depth: 1, qualityScore: 0.9, risk: 0.5 }, [att('A', '2026-01-01T00:00:00Z', 10, 0.0001)], task)
  const cheapB = wsjfOf({ id: 'B', depth: 1, qualityScore: 0.9, risk: 0.5 }, [att('B', '2026-01-01T00:00:00Z', 10, 0.01)], task)
  assert.ok(cheapA.score < 100, '零成本节点不再顶满 100（对数归一）')
  assert.ok(cheapA.score > cheapB.score, '越便宜分越高（保持单调）')
  const costly = wsjfOf({ id: 'T0.1', depth: 1, qualityScore: 0.9, risk: 0.5, status: 'pending' }, [att('T0.1', '2026-01-01T00:00:00Z', 10, 10)], task)
  assert.ok(costly.wsjf < free.wsjf, '成本高 → WSJF 低')
})

test('WSJF 机会分量：下游解锁量替代常量占位（DAG 传递依赖 + 环安全）', () => {
  // A ← B ← C（B 依赖 A、C 依赖 B）；D 孤立
  const dag = [
    { id: 'A', depth: 1, qualityScore: 0.8, risk: 0.3, cost: 0.001, depends_on: [] },
    { id: 'B', depth: 1, qualityScore: 0.8, risk: 0.3, cost: 0.001, depends_on: ['A'] },
    { id: 'C', depth: 1, qualityScore: 0.8, risk: 0.3, cost: 0.001, depends_on: ['B'] },
    { id: 'D', depth: 1, qualityScore: 0.8, risk: 0.3, cost: 0.001, depends_on: [] },
  ]
  assert.equal(downstreamCountOf('A', dag), 2, 'A 的传递下游 = B、C')
  assert.equal(downstreamCountOf('B', dag), 1, 'B 的下游 = C')
  assert.equal(downstreamCountOf('C', dag), 0, 'C 无下游')
  assert.equal(downstreamCountOf('D', dag), 0, '孤立节点无下游')
  assert.equal(downstreamCountOf('Z', dag), 0, '不存在的 id → 0')
  // 环安全：X↔Y 互依赖不会死循环
  assert.equal(downstreamCountOf('X', [{ id: 'X', depends_on: ['Y'] }, { id: 'Y', depends_on: ['X'] }]), 1)
  // 同价值/同风险/同成本下，有下游解锁的节点 WSJF 更高（旧实现恒等——机会是常量）
  const a = wsjfOf(dag[0], [], task, dag)
  const c = wsjfOf(dag[2], [], task, dag)
  const d = wsjfOf(dag[3], [], task, dag)
  assert.ok(a.wsjf > c.wsjf && a.wsjf > d.wsjf, '解锁更多的节点排序更靠前')
  assert.equal(d.wsjf, c.wsjf, '无下游节点与末端节点机会分一致')
  // 不传节点表（旧调用）→ 机会分保持中性 0.5，与历史口径完全一致
  const legacy = wsjfOf(dag[0], [], task)
  const neutral = wsjfOf(dag[2], [], task)
  assert.equal(legacy.wsjf, neutral.wsjf, '缺省不传 nodes 时行为不变（向后兼容）')
  // nodeView 透传整任务节点表后，卡片中的 WSJF 与直接计算一致
  const view = nodeView(dag[0], [], task, dag)
  assert.equal(view.wsjf.wsjf, a.wsjf, 'nodeView 应把整任务节点表传给 WSJF')
})

test('nodeTiming：由 attempts 反推 startedAt≈createdAt−latencyMs', () => {
  const n = { id: 'T0.1', createdAt: '2026-01-01T00:00:00Z' }
  const empty = nodeTiming(n, [])
  assert.equal(empty.durationMs, null, '无 attempt 无时长')
  assert.equal(empty.point, '2026-01-01T00:00:00.000Z', '无 attempt 用节点 createdAt 点标记')
  const t = nodeTiming(n, [att('T0.1', '2026-01-01T00:00:10Z', 5000)])
  assert.equal(t.finishedAt, '2026-01-01T00:00:10.000Z', '结束=完成记录时刻')
  assert.equal(new Date(t.startedAt).getTime(), Date.parse('2026-01-01T00:00:10Z') - 5000, '开始=完成−latencyMs')
  assert.equal(t.durationMs, 5000, '时长=latencyMs（单 attempt）')
})

test('taskTiming：创建→最晚 attempt 完成', () => {
  const tk = { createdAt: '2026-01-01T00:00:00Z' }
  const t = taskTiming(tk, [att('T0.1', '2026-01-01T00:00:05Z')])
  assert.equal(t.finishedAt, '2026-01-01T00:00:05.000Z')
  assert.equal(t.durationMs, 5000)
  assert.equal(taskTiming({ createdAt: '2026-01-01T00:00:00Z' }, []).finishedAt, null, '无 attempt 未终态')
})

test('displayTaskStatus：running 任务按节点实际映射', () => {
  assert.equal(displayTaskStatus({ status: 'succeeded' }, []), 'succeeded', '显式终态透传')
  assert.equal(displayTaskStatus({ status: 'running' }, [{ type: 'planning' }]), 'running', '无叶子仍 running')
  assert.equal(displayTaskStatus({ status: 'running' }, [{ type: 'executor', status: 'accepted' }]), 'review', '叶子全完成→review')
  assert.equal(displayTaskStatus({ status: 'running' }, [{ type: 'executor', status: 'failed' }]), 'failed', '叶子失败→failed')
  assert.equal(displayTaskStatus({ status: 'running' }, [{ type: 'executor', status: 'running' }]), 'running', '未终态叶子→running')
})

test('resultSummary：字符串截断 / 对象 JSON 摘要 / 产物计数', () => {
  assert.equal(resultSummary({ resultValue: 'ok' }), 'ok')
  assert.equal(resultSummary({ resultValue: 'x'.repeat(500) }).endsWith('…'), true, '超长截断')
  assert.equal(resultSummary({ resultValue: { a: 1 } }), '{"a":1}', '对象 JSON 化')
  assert.equal(resultSummary({ resultValue: null, artifacts: [{}, {}] }), '产物×2', '无值回退产物计数')
  assert.equal(resultSummary({ resultValue: null }), null, '全空返回 null')
})

test('nodeView：完整投影字段齐全且不抛错（空任务容错）', () => {
  const v = nodeView({ id: 'T0.1', path: 'T0.1', depth: 1, type: 'executor', goal: 'g', capabilities: ['general'], status: 'complete', finalModel: 'm1', quality_requirement: 0.9 }, [], task)
  assert.equal(v.id, 'T0.1')
  assert.deepEqual(v.rasci, ['R'])
  assert.equal(v.eisenhower.quadrant, 2)
  assert.equal(v.moscow, 'M')
  assert.ok(Number.isFinite(v.wsjf.wsjf))
  assert.equal(v.cost, 0)
  assert.equal(v.result, null)
})

test('nodeView：评分/置信度——无 Gate2 结果不得误算成 0 分', () => {
  // 回归：Number.isFinite(Number(null))===true → 旧实现把"没有 gate"算成 0 分（T0 显示 评分 0.00）
  const noGate = nodeView({ id: 'T0', path: 'T0', depth: 0, type: 'planning', goal: 'g', status: 'decomposed' }, [], task)
  assert.equal(noGate.score, null, '无质量分且无 Gate2 → score 为 null（不是 0）')
  assert.equal(noGate.confidence, null, '无自检 → confidence 为 null')
  assert.equal(noGate.scoreMeasured, false, '无实测分')
  // 有 Gate2 综合分 → 作为回退评分
  const att = { id: 'a1', taskId: 't1', nodeId: 'T0', model: 'm', status: 'complete', cost: 0.001, latencyMs: 5, createdAt: '2026-01-01T00:00:00Z', gate: { overall: 0.83 }, selfCheck: { confidence: 0.7 } }
  const withGate = nodeView({ id: 'T0', path: 'T0', depth: 0, type: 'executor', goal: 'g', status: 'complete' }, [att], task)
  assert.equal(withGate.score, 0.83, 'Gate2 综合分作为评分回退')
  assert.equal(withGate.confidence, 0.7, '自检置信度')
  // 显式 0 分（实测真值）应保留
  const zero = nodeView({ id: 'T0', path: 'T0', depth: 0, type: 'executor', goal: 'g', status: 'failed', quality: 0 }, [], task)
  assert.equal(zero.score, 0, '实测 0 分保留（区分"未评定"）')
  assert.equal(zero.scoreMeasured, true, '实测 0 分标记 measured')
})

test('nodeView：token 消耗按 attempts usage 汇总', () => {
  const a1 = { id: 'a1', taskId: 't1', nodeId: 'T0', model: 'm', status: 'complete', cost: 0.001, latencyMs: 5, createdAt: '2026-01-01T00:00:00Z', usage: { input: 1000, output: 200, cached: 300 } }
  const a2 = { id: 'a2', taskId: 't1', nodeId: 'T0', model: 'm', status: 'complete', cost: 0.002, latencyMs: 5, createdAt: '2026-01-01T00:00:01Z', usage: { input: 500, output: 100, cached: 0 } }
  const v = nodeView({ id: 'T0', path: 'T0', depth: 0, type: 'executor', goal: 'g', status: 'complete' }, [a1, a2], task)
  assert.deepEqual(v.tokens, { input: 1500, output: 300, cached: 300 }, 'token 逐 attempt 汇总')
})

test('inputSummary：任务背景素材（字符串/对象截断，空值返回 null）', () => {
  assert.equal(inputSummary(null), null)
  assert.equal(inputSummary(''), null)
  assert.equal(inputSummary({}), null)
  assert.equal(inputSummary([]), null)
  assert.equal(inputSummary('合同文本'), '合同文本')
  assert.equal(inputSummary({ a: 1 }), '{"a":1}')
  assert.equal(inputSummary('x'.repeat(500)).endsWith('…'), true, '超长截断')
  assert.equal(inputSummary('y'.repeat(50), 10), 'y'.repeat(10) + '…', 'cut 可配')
})

// ─────────────────────── /api/tasks 集成（会话过滤 + summary + CORS）───────────────────────

function httpGetJson(port, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p, headers }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => {
        try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(b) }) } catch (e) { reject(e) }
      })
    }).on('error', reject)
  })
}

test('api: /api/tasks 会话过滤 + summary + 节点投影 + CORS', async () => {
  const dir = mkTmpDir('cortex-tasks-')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: dir, modelsFile: null })
  // 直接落库两个会话各一任务（会话 1 带一个已完成的执行叶子，会话 2 仅根）
  svc.store.append('tasks', { id: 'task-view-1', status: 'running', goal: '任务A', profile: { task_type: 'general', domain: 'd', quality_requirement: 0.85, risk: 0.3 }, strategy_source: 'fresh_plan', quality: null, createdAt: '2026-01-01T00:00:00Z', sessionId: 'sess-1', rootNodeId: 'T0' })
  svc.store.append('nodes', { id: 'T0', taskId: 'task-view-1', parentId: null, path: 'T0', depth: 0, goal: '任务A', taskType: 'general', capabilities: ['general'], type: 'planning', status: 'decomposed', quality_requirement: 0.85, risk: 0.3 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 'task-view-1', parentId: 'T0', path: 'T0.1', depth: 1, goal: '子任务A', taskType: 'general', capabilities: ['general'], type: 'executor', status: 'complete', finalModel: 'Qwen3.8-9B-GGUF', resultValue: 'done', quality: 0.9, quality_requirement: 0.85, risk: 0.3 })
  svc.store.append('attempts', { id: 'a1', taskId: 'task-view-1', nodeId: 'T0.1', model: 'Qwen3.8-9B-GGUF', tier: 'L1', role: 'B', status: 'complete', cost: 0.001, latencyMs: 100, createdAt: '2026-01-01T00:00:05Z' })
  svc.store.append('usage', { id: 'u1', taskId: 'task-view-1', model: 'Qwen3.8-9B-GGUF', role: 'B', cost: 0.001, createdAt: '2026-01-01T00:00:05Z' })
  svc.store.append('tasks', { id: 'task-view-2', status: 'running', goal: '任务B', profile: { task_type: 'general', quality_requirement: 0.8, risk: 0.2 }, strategy_source: 'fresh_plan', quality: null, createdAt: '2026-01-02T00:00:00Z', sessionId: 'sess-2', rootNodeId: 'T0' })
  svc.store.append('nodes', { id: 'T0', taskId: 'task-view-2', parentId: null, path: 'T0', depth: 0, goal: '任务B', taskType: 'general', capabilities: ['general'], type: 'planning', status: 'planning', quality_requirement: 0.8, risk: 0.2 })

  const ui = createUiServer(svc, { port: 8801 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    const all = await httpGetJson(8801, '/api/tasks')
    assert.equal(all.status, 200)
    assert.equal(all.body.summary.total, 2, '无过滤返回全部任务')
    assert.equal(all.body.summary.byStatus.review, 1, '任务A 叶子完成 → review')
    assert.equal(all.body.summary.byStatus.running, 1, '任务B 无叶子 → running')
    assert.ok(all.body.summary.modelsUsed.includes('Qwen3.8-9B-GGUF'), 'summary 汇总涉及模型')

    const s1 = await httpGetJson(8801, '/api/tasks?session=sess-1')
    assert.equal(s1.body.summary.total, 1, '会话过滤生效')
    assert.equal(s1.body.tasks[0].id, 'task-view-1')
    const leaf = s1.body.tasks[0].nodes.find((n) => n.id === 'T0.1')
    assert.ok(leaf, '含叶子节点投影')
    assert.equal(leaf.model, 'Qwen3.8-9B-GGUF', '节点模型')
    assert.equal(leaf.result, 'done', '节点成果')
    assert.ok(Array.isArray(leaf.rasci) && leaf.rasci.includes('R'), 'RASCI 含 R')
    assert.ok(['M', 'S', 'C', 'W'].includes(leaf.moscow), 'MoSCoW 合法')
    assert.ok(leaf.eisenhower.quadrant >= 1 && leaf.eisenhower.quadrant <= 4, 'Eisenhower 象限合法')
    assert.ok(Number.isFinite(leaf.wsjf.wsjf), 'WSJF 数值')

    const none = await httpGetJson(8801, '/api/tasks?session=no-such')
    assert.equal(none.body.summary.total, 0, '无匹配会话 → 空')

    const limited = await httpGetJson(8801, '/api/tasks?limit=1')
    assert.equal(limited.body.tasks.length, 1, 'limit 截断')

    // 悬停卡片轻量视图：只返回子任务概要，不混入完整节点投影/会话外任务
    const hover = await httpGetJson(8801, '/api/tasks?session=sess-1&view=summary')
    assert.equal(hover.status, 200)
    assert.equal(hover.body.tasks.length, 1, 'summary 仍按会话过滤')
    const hs = hover.body.tasks[0]
    assert.equal(hs.id, 'task-view-1')
    assert.equal(hs.goal, '任务A')
    assert.deepEqual(hs.progress, { done: 1, total: 1 }, 'done 只统计 complete/accepted，根节点不计入')
    assert.equal(hs.nodes.length, 1, '只返回非根子任务')
    assert.equal(hs.nodes[0].id, 'T0.1')
    assert.equal(hs.nodes[0].goal, '子任务A')
    assert.equal(hs.nodes[0].model, 'Qwen3.8-9B-GGUF')
    for (const heavy of ['result', 'resultView', 'failureReason', 'outputSchema', 'rasci', 'moscow', 'eisenhower', 'wsjf']) {
      assert.equal(Object.hasOwn(hs.nodes[0], heavy), false, `summary 子任务不携带重字段 ${heavy}`)
    }
    assert.equal(Object.hasOwn(hs, 'nodes'), true, '概要携带轻量子任务列表')
    assert.equal(Object.hasOwn(hs, 'summary'), false, '概要分支不返回完整任务汇总负载')
    assert.equal(Object.hasOwn(hs, 'score'), false, 'summary 不返回完整任务评分字段集合')
    const hoverEmpty = await httpGetJson(8801, '/api/tasks?session=sess-2&view=summary')
    assert.equal(hoverEmpty.body.tasks[0].progress.total, 0, '无子任务任务返回 0')
    const hoverNone = await httpGetJson(8801, '/api/tasks?session=no-such&view=summary')
    assert.deepEqual(hoverNone.body.tasks, [], '无匹配会话返回空列表')

    // CORS：回环 origin 回显；非回环 origin 不回显
    const okCors = await httpGetJson(8801, '/api/tasks', { Origin: 'http://127.0.0.1:3080' })
    assert.equal(okCors.headers['access-control-allow-origin'], 'http://127.0.0.1:3080', '回环 origin 回显')
    const evilCors = await httpGetJson(8801, '/api/tasks', { Origin: 'http://evil.example' })
    assert.equal(evilCors.headers['access-control-allow-origin'], undefined, '非回环 origin 不回显')
  } finally {
    ui.stop()
  }
})

/** 悬停卡片概要用纯函数（无 HTTP）：根节点排除 + 轻量字段 + 状态口径。 */
test('subtaskSummaryOf：子任务概要只含轻量字段且排除根节点', () => {
  const task = { id: 'task-h', status: 'review', goal: '概要任务', createdAt: '2026-01-01T00:00:00Z' }
  const nodes = [
    { id: 'T0', parentId: null, path: 'T0', depth: 0, goal: '根', status: 'decomposed', type: 'planning' },
    { id: 'T0.1', parentId: 'T0', path: 'T0.1', depth: 1, goal: '已完成', status: 'complete', finalModel: 'm1', resultValue: { secret: true }, failureReason: 'x' },
    { id: 'T0.2', parentId: 'T0', path: 'T0.2', depth: 1, goal: '已验收', status: 'accepted', type: 'compute' },
    { id: 'T0.3', parentId: 'T0', path: 'T0.3', depth: 1, goal: '执行中', status: 'running' }
  ]
  const s = subtaskSummaryOf(task, nodes)
  assert.equal(s.id, 'task-h')
  assert.equal(s.status, 'review')
  assert.equal(s.goal, '概要任务')
  assert.deepEqual(s.progress, { done: 2, total: 3 })
  assert.deepEqual(s.nodes.map((n) => n.id), ['T0.1', 'T0.2', 'T0.3'])
  assert.deepEqual(Object.keys(s.nodes[0]).sort(), ['depth', 'goal', 'id', 'model', 'parentId', 'path', 'status', 'type'].sort())
  assert.equal(Object.hasOwn(s.nodes[0], 'resultValue'), false, '不携带产出正文')
  assert.equal(Object.hasOwn(s, 'score'), false, '不携带完整任务评分')
  assert.deepEqual(subtaskSummaryOf(task, null).progress, { done: 0, total: 0 }, '空节点容错')
})

/** 带 method/headers 的请求（DELETE 用）。 */
function httpReq(port, p, method, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(b) }) } catch { resolve({ status: res.statusCode, headers: res.headers, body: null }) } })
    })
    req.on('error', reject)
    req.end()
  })
}

/** POST JSON（组织模式开关/探针动作）。 */
function httpPostJson(port, p, payload, headers = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = http.request({
      host: '127.0.0.1', port, path: p, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers }
    }, (res) => {
      let b = ''
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) }) } catch { resolve({ status: res.statusCode, body: null }) } })
    })
    req.on('error', reject)
    req.end(body)
  })
}

// ─────────────── 部门探针与治理（需求 4.15）：节点投影 + /api/organization + /api/tasks 模式字段 ───────────────

test('部门模式：节点投影带探针/授权/治理/派遣序号，标准模式全部为 null（界面零变化）', async () => {
  const dir = mkTmpDir('cortex-orgview-')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: dir, modelsFile: null })
  const { nodeView, governanceViewOf } = await import('../lib/engine/task-view.js')
  const task = { id: 't1', status: 'running', profile: { task_type: 'general', quality_requirement: 0.9, risk: 0.3 } }
  const base = { id: 'T0.1', path: 'T0.1', depth: 1, parentId: 'T0', type: 'executor', goal: 'g', taskType: 'general', status: 'complete', quality_requirement: 0.9, risk: 0.3 }
  const std = nodeView(base, [], task)
  assert.equal(std.probe, null, '标准模式无探针')
  assert.equal(std.authority, null)
  assert.equal(std.authorityLabel, '')
  assert.equal(std.governance, null)
  assert.equal(std.priorityRank, null)
  const dept = nodeView({ ...base, probe: 'security', authority: 'P4', priorityRank: 2, governance: { verdict: 'veto', reasons: [{ code: 'safety-hard-fail', detail: '安全维度 0.1 < 0.5' }], at: '2026-01-01T00:00:00Z', by: 'engine' } }, [], task)
  assert.equal(dept.probe, 'security')
  assert.equal(dept.authority, 'P4')
  assert.equal(dept.authorityLabel, '否决')
  assert.equal(dept.priorityRank, 2)
  assert.equal(dept.governance.verdict, 'veto')
  assert.equal(dept.governance.label, '已否决', '界面用业务措辞（不出现内部码）')
  assert.match(dept.governance.detail, /安全维度/)
  assert.equal(dept.governance.blocked, true)
  // 复核态投影：多条依据只给首条 + 计数
  const review = governanceViewOf({ verdict: 'review', reasons: [{ detail: '缺少必查证据：findings' }, { detail: 'x' }] })
  assert.equal(review.label, '待人工确认')
  assert.match(review.detail, /缺少必查证据/)
  assert.match(review.detail, /另 1 项/)
  assert.equal(governanceViewOf(null), null)
  assert.equal(governanceViewOf({ reasons: [] }).label, '', '无结论码 → 不编造标签')
})

test('api: /api/organization GET/POST（任务级模式/全局默认/白名单/400）+ /api/tasks 模式字段', async () => {
  const dir = mkTmpDir('cortex-orgapi-')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: dir, modelsFile: null })
  svc.store.append('tasks', { id: 't-org', status: 'running', goal: '组织视图任务', profile: { task_type: 'test_plan', domain: 'testing', quality_requirement: 0.9, risk: 0.3 }, createdAt: '2026-01-01T00:00:00Z', sessionId: 's1', rootNodeId: 'T0' })
  svc.store.append('nodes', { id: 'T0', taskId: 't-org', parentId: null, path: 'T0', depth: 0, goal: 'g', taskType: 'test_plan', capabilities: ['evaluation'], type: 'planning', status: 'decomposed', quality_requirement: 0.9, risk: 0.3 })
  svc.store.append('nodes', { id: 'T0.1', taskId: 't-org', parentId: 'T0', path: 'T0.1', depth: 1, goal: '用例', taskType: 'test_case', capabilities: ['evaluation'], type: 'executor', status: 'pending', quality_requirement: 0.9, risk: 0.3 })

  const ui = createUiServer(svc, { port: 8803 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    // 默认 standard：组织视图仍可读（探针目录），该任务无归属
    const before = await httpGetJson(8803, '/api/organization')
    assert.equal(before.status, 200)
    assert.equal(before.body.mode, 'standard')
    assert.equal(before.body.probeCount, 8)
    const tasksStd = await httpGetJson(8803, '/api/tasks')
    assert.equal(tasksStd.body.mode, 'standard')
    // 探针名表**常备**（任务级模式：默认 standard 时也可能有任务用了部门，面板要能渲染它们的泳道）
    assert.ok(tasksStd.body.probes.length >= 8, '探针名表常备（任务级模式需要）')
    assert.equal(tasksStd.body.tasks[0].organization, null)
    assert.equal(tasksStd.body.tasks[0].organizationMode, 'standard', '任务级模式随任务下发')
    assert.equal(tasksStd.body.pending, null, '纯 standard 会话不下发待办')
    // 任务级模式改判（带 task_id）：department 受 criticalApproval 门控——先挂起，HTTP 400 + needsApproval；
    // 批准后只改该任务，全局默认不变；未归属节点补齐归属。
    const pendingTaskMode = await httpPostJson(8803, '/api/organization', { action: 'mode', mode: 'department', task_id: 't-org', reason: '测试任务治理' })
    assert.equal(pendingTaskMode.status, 400)
    assert.equal(pendingTaskMode.body.needsApproval, true)
    assert.ok(pendingTaskMode.body.requestId, '应生成待批 request')
    assert.equal(svc.organizationModeOf('t-org'), 'standard', '批准前不得生效')
    const approvedTaskMode = await httpPostJson(8803, '/api/organization', { action: 'approve', id: pendingTaskMode.body.requestId, note: '测试批准' })
    assert.equal(approvedTaskMode.status, 200)
    assert.equal(approvedTaskMode.body.result?.ok, true)
    const onTask = { status: approvedTaskMode.status, body: approvedTaskMode.body.result }
    assert.equal(onTask.body.mode, 'department')
    assert.equal(onTask.body.taskId, 't-org', '任务级改判回执带任务 id')
    assert.equal(svc.organizationMode(), 'standard', '全局默认不受影响（任务属性语义）')
    assert.equal(svc.organizationModeOf('t-org'), 'department')
    assert.equal(svc.store.getNode('t-org', 'T0.1').probe, 'testing', '改判即对未归属节点补齐归属')
    const dept = await httpGetJson(8803, '/api/organization?dispatch=t-org')
    assert.equal(dept.body.mode, 'department', '带 task 的组织视图按该任务模式渲染')
    assert.equal(dept.body.probes.length, 8)
    assert.ok(dept.body.matrix.length === 12)
    assert.ok(dept.body.chain.ok === true)
    assert.ok(dept.body.dispatch, '任务派遣排序随组织视图下发')
    assert.equal(dept.body.dispatch.order.length, 1)
    assert.equal(dept.body.dispatch.order[0].nodeId, 'T0.1')
    const tasksDept = await httpGetJson(8803, '/api/tasks')
    assert.equal(tasksDept.body.mode, 'department', '会话内含部门任务 → 面板按部门渲染')
    assert.equal(tasksDept.body.tasks[0].organizationMode, 'department')
    assert.ok(tasksDept.body.probes.some((p) => p.id === 'testing'), '部门任务下发探针名表')
    // 归属写入后 /api/tasks 节点带 probe/authority（聚合缓存 1.5s 防抖，等窗口后断言 HTTP 面）
    await new Promise((r) => setTimeout(r, 1600))
    const tasks2 = await httpGetJson(8803, '/api/tasks')
    const lane = tasks2.body.tasks[0].nodes.find((n) => n.id === 'T0.1')
    assert.equal(lane.probe, 'testing', '节点按管辖范围归属测试探针')
    assert.equal(lane.authority, 'P2')
    assert.equal(lane.authorityLabel, '执行')
    assert.ok(Number.isFinite(lane.priorityRank), '部门模式下回填派遣序号')
    // 白名单：非法 action → 400；缺参 → 400；非法模式 → 400
    const bad = await httpPostJson(8803, '/api/organization', { action: 'boom' })
    assert.equal(bad.status, 400)
    assert.match(bad.body.error, /非法 action/)
    const noProbe = await httpPostJson(8803, '/api/organization', { action: 'probe-enable' })
    assert.equal(noProbe.status, 400)
    assert.equal(noProbe.body.ok, false)
    const badMode = await httpPostJson(8803, '/api/organization', { action: 'mode', mode: 'nope', task_id: 't-org' })
    assert.equal(badMode.status, 400)
    assert.match(badMode.body.error, /非法 mode/)
    // 任务切回 standard（可回退，且只影响该任务）
    const off = await httpPostJson(8803, '/api/organization', { action: 'mode', mode: 'standard', task_id: 't-org' })
    assert.equal(off.body.mode, 'standard')
    assert.equal(svc.organizationModeOf('t-org'), 'standard')
    // 不带 task_id = 改全局默认（供运维/脚本；控制台已无按钮）——同样须 reason + 人工审批
    const pendingGlobalMode = await httpPostJson(8803, '/api/organization', { action: 'mode', mode: 'department', reason: '测试全局治理' })
    assert.equal(pendingGlobalMode.status, 400)
    assert.equal(pendingGlobalMode.body.needsApproval, true)
    const approvedGlobalMode = await httpPostJson(8803, '/api/organization', { action: 'approve', id: pendingGlobalMode.body.requestId })
    assert.equal(approvedGlobalMode.status, 200)
    const global = { status: approvedGlobalMode.status, body: approvedGlobalMode.body.result }
    assert.equal(global.body.scope, 'default')
    assert.equal(svc.organizationMode(), 'department')
    await httpPostJson(8803, '/api/organization', { action: 'mode', mode: 'standard' })
  } finally {
    ui.stop()
  }
})

test('api: DELETE /api/tasks/<id> 删除历史任务（回环写放行 / 非回环拒绝）', async () => {
  const dir = mkTmpDir('cortex-del-')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: dir, modelsFile: null })
  svc.store.append('tasks', { id: 't-del', status: 'succeeded', goal: 'g', profile: { task_type: 'general', quality_requirement: 0.9, risk: 0.2 }, createdAt: '2026-01-01T00:00:00Z', sessionId: 's1', quality: 0.9 })
  svc.store.append('nodes', { id: 'T0', taskId: 't-del', parentId: null, path: 'T0', depth: 0, type: 'executor', status: 'accepted', goal: 'g', quality_requirement: 0.9, risk: 0.2 })
  svc.store.append('attempts', { id: 'a1', taskId: 't-del', nodeId: 'T0', model: 'm', status: 'complete', cost: 0.001, latencyMs: 5 })
  svc.store.append('usage', { id: 'u1', taskId: 't-del', model: 'm', role: 'B', cost: 0.001 })
  svc.store.append('tasks', { id: 't-keep', status: 'running', goal: 'keep', profile: { task_type: 'general' }, createdAt: '2026-01-02T00:00:00Z' })

  const ui = createUiServer(svc, { port: 8802 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  try {
    const before = await httpGetJson(8802, '/api/tasks')
    assert.equal(before.body.tasks.length, 2, '前置：两个任务')

    // 非回环 origin → 写操作拒绝（CSRF 边界）
    const forbidden = await httpReq(8802, '/api/tasks/t-del', 'DELETE', { Origin: 'http://evil.example' })
    assert.equal(forbidden.status, 403, '非回环 origin 拒绝写操作')

    // 回环其它端口（Harness 会话面板场景）→ 放行
    const ok = await httpReq(8802, '/api/tasks/t-del', 'DELETE', { Origin: 'http://127.0.0.1:3080' })
    assert.equal(ok.status, 200, '回环 origin 放行写操作')
    assert.equal(ok.body.ok, true)
    assert.equal(ok.body.removed.tasks, 1)
    assert.equal(ok.body.removed.nodes, 1)
    assert.equal(ok.body.removed.attempts, 1)
    assert.equal(ok.body.removed.usage, 1)

    const after = await httpGetJson(8802, '/api/tasks')
    assert.equal(after.body.tasks.length, 1, '目标任务已从列表移除')
    assert.equal(after.body.tasks[0].id, 't-keep', '其它任务保留')
    assert.equal(svc.store.query('nodes', (r) => r.taskId === 't-del').length, 0, '节点已清除')
    assert.equal(svc.store.query('usage', (r) => r.taskId === 't-del').length, 0, '用量已清除')

    // 重复删除 → 404
    const again = await httpReq(8802, '/api/tasks/t-del', 'DELETE', {})
    assert.equal(again.status, 404, '已删除任务再删报 404')
  } finally {
    ui.stop()
  }
})



test('task-view: 评分标量化（7 维对象→标量、空对象→null、非有限→null）', async () => {
  const { scoreScalarOf, nodeView, resultViewOf } = await import('../lib/engine/task-view.js')
  assert.equal(scoreScalarOf(0.92), 0.92)
  assert.equal(scoreScalarOf('0.8'), 0.8)
  assert.equal(scoreScalarOf({ overall: 0.75, hardFails: [], pass: true }), 0.75)
  const dims = { correctness: 1, completeness: 1, instruction_following: 1, consistency: 1, groundedness: 1, format_validity: 1, safety: 1 }
  assert.equal(scoreScalarOf(dims), 1, '7 维 dims → 加权聚合标量（此前直接透出对象 → 前端 NaN）')
  assert.equal(scoreScalarOf({}), null, '空对象无质量证据 → null（不聚合出 0 分冒充实测）')
  assert.equal(scoreScalarOf(NaN), null)
  assert.equal(scoreScalarOf(null), null)
  // nodeView：7 维质量对象 → score 为有限数值
  const v = nodeView({ id: 'T0.1', taskId: 't', path: 'T0.1', depth: 1, type: 'executor', status: 'complete', goal: 'g', quality: dims, resultValue: { records: [{ id: 1 }] } }, [], { id: 't', profile: {} })
  assert.equal(typeof v.score, 'number')
  assert.equal(v.score, 1)
  assert.equal(v.scoreMeasured, true)
  // 可读产出：对象 → 键值对（剥离 _selfcheck/空白键），长数组 → 条数摘要
  const rv = resultViewOf({ records: Array.from({ length: 24 }, (_, i) => ({ id: i + 1, category: '无法登录' })), artifacts: [], _selfcheck: { confidence: 1 } })
  assert.deepEqual(rv.pairs.map((x) => x.k), ['records'], '_selfcheck 与空值键（artifacts 空）不进入展示')
  assert.equal(rv.pairs[0].v, '24 项')
  assert.deepEqual(resultViewOf({ a: 1, b: [], c: null }).pairs.map((x) => x.k), ['a'], '存在非空键时空值键略去')
  assert.deepEqual(resultViewOf({ artifacts: [] }).pairs.map((x) => x.k), ['artifacts'], '整份结果皆空 → 保留键位（诚实反映无产出）')
  assert.deepEqual(resultViewOf([1, 2, 3]).text, '共 3 项 · 1')
  assert.equal(resultViewOf('一段结论').text, '一段结论')
  assert.equal(resultViewOf({ _selfcheck: {} }).text, '—')
  assert.equal(resultViewOf(null), null)
  assert.ok(v.resultView, '节点视图带可读产出（服务端生成）')
})

test('api: /api/l0 与 /api/capabilities 的校验失败在超时内返回 4xx，不产生 unhandledRejection', async () => {
  const dir = mkTmpDir('cortex-api-reject-')
  const svc = new CortexService({ logger: { info() {}, warn() {}, error() {}, debug() {} }, get: () => undefined }, { stateDir: dir, modelsFile: null })
  const ui = createUiServer(svc, { port: 8804 })
  ui.start()
  await new Promise((r) => setTimeout(r, 250))
  const unhandled = []
  const onUnhandled = (reason) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const badAdd = await httpPostJson(8804, '/api/l0', { action: 'add', name: '' })
    assert.equal(badAdd.status, 400, '缺 name 的 L0 add 应返回 400（旧实现 Promise reject 无响应）')
    assert.equal(badAdd.body.ok, false)
    assert.match(badAdd.body.error, /name 必填/)
    const missingL0 = await httpPostJson(8804, '/api/l0', { action: 'remove', id: 'nope' })
    assert.equal(missingL0.status, 404, '不存在的 L0 删除应返回 404 JSON')
    const missingDel = await httpDeleteJson(8804, '/api/l0', { id: 'nope' })
    assert.equal(missingDel.status, 404)
    const badCap = await httpPostJson(8804, '/api/capabilities', { name: '' })
    assert.equal(badCap.status, 400, '同步 capabilityApi 抛错不能变 unhandledRejection')
    assert.match(badCap.body.error, /name required|能力名必填/)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(unhandled.length, 0, '所有请求失败都应被路由处理，不得有 unhandledRejection')
  } finally {
    process.off('unhandledRejection', onUnhandled)
    ui.stop()
  }
})

function httpDeleteJson(port, p, payload) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload)
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'DELETE', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let b = ''
      res.setEncoding('utf8')
      res.on('data', (c) => { b += c })
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(b) }) } catch { resolve({ status: res.statusCode, body: null }) } })
    })
    req.on('error', reject)
    req.end(body)
  })
}
