/**
 * 全局准入队列（阶段三"队列式规模化并行"）：把重任务（子智能体调用等）按**全局并发上限**排队，
 * 而不是每个任务各自开一个并发池——多任务并行时会话/子模型/上下文资源会被 N×maxParallel 打爆。
 *
 * 设计要点（全部确定性、零 IO、无定时器——只在 submit/settle 事件上同步推进，行为可测可重放）：
 *  - **跨任务公平轮转**（round-robin）：每个任务有独立 FIFO 队列，放号时从游标处轮转，
 *    每个任务每轮最多拿一个名额 → 大任务无法饿死小任务（对比"全局一条 FIFO"会被首个大任务占满）；
 *  - **两级上限**：全局上限（资源保护）+ 单任务上限（单任务不得独占全局名额）；
 *  - **暂停只挡新名额**：`pause(taskId)` 不打断在飞执行（在飞由控制面 abort 决定，见 service.controlTask）；
 *  - **取消只针对排队中**：`cancel` 结算尚未开跑的等待项（返回明确原因），在飞项交由 abort 处理；
 *  - 统计（等待数/在飞数/利用率/平均等待/最长等待）供 KPI 与自优化闭环消费。
 *
 * @module dsh-cortex/queue
 */

/** 单任务在队列中的独立 FIFO 与在飞计数。 */
function taskState(map, taskId) {
  const key = String(taskId ?? 'unassigned')
  let st = map.get(key)
  if (!st) {
    st = { taskId: key, waiting: [], running: 0, served: 0, paused: false }
    map.set(key, st)
  }
  return st
}

/**
 * 创建全局准入队列。
 * @param {{globalLimit?:number, perTaskLimit?:number}} [opts]
 *   globalLimit 全局在飞上限（≤0 视为不限）；perTaskLimit 单任务在飞上限（≤0 视为不限）
 * @returns {object} 队列句柄（submit/pause/resume/cancel/stats/setLimits/drain/onIdle）
 */
export function createAdmissionQueue(opts = {}) {
  const norm = (v, dflt) => (Number.isFinite(Number(v)) ? Math.max(0, Math.floor(Number(v))) : dflt)
  let globalLimit = norm(opts.globalLimit, 8)
  let perTaskLimit = norm(opts.perTaskLimit, 4)
  const tasks = new Map()
  const order = [] // 任务轮转顺序（首次出现序，稳定）
  let cursor = 0
  let running = 0
  let served = 0
  let waitTotal = 0
  let waitMax = 0
  let seq = 0
// 空闲等待者（drain）：结算/取消时主动唤醒——不用定时器（见 notifyIdle 注释）
const idleWaiters = []

  const limitOf = (v) => (v <= 0 ? Infinity : v)

  /** 是否还能放号（全局 + 单任务）。 */
  const canGrant = (st) => running < limitOf(globalLimit) && st.running < limitOf(perTaskLimit) && !st.paused

  /**
   * 推进队列：从游标处轮转各任务，按"全局/单任务上限 + 未暂停"发放名额。
   * 单次调用可能连续放多个号（有额度就放），但每个任务每轮只放一个 → 天然公平。
   */
  function pump() {
    for (;;) {
      if (running >= limitOf(globalLimit)) return
      if (order.length === 0) return
      // 每轮要么放号一个、要么在无进展时立即 return（下面 !granted），循环不会空转；
      // 旧 guard 把“成功放号”也计数并封顶 order.length*2+8，高额度时会把剩余名额截断（一次 resume 只放约 10 个）。
      let granted = false
      for (let i = 0; i < order.length; i++) {
        const idx = (cursor + i) % order.length
        const st = tasks.get(order[idx])
        if (!st || st.waiting.length === 0) continue
        if (!canGrant(st)) continue
        const entry = st.waiting.shift()
        st.running += 1
        running += 1
        served += 1
        cursor = (idx + 1) % order.length
        granted = true
        start(entry, st)
        break
      }
      if (!granted) return
    }
  }

  /** 启动一个等待项：真实执行 + 结算（成功/失败都释放名额并继续放号）。 */
  function start(entry, st) {
    const waited = Date.now() - entry.enqueuedAt
    entry.startedAt = Date.now()
    entry.waitMs = waited
    waitTotal += waited
    if (waited > waitMax) waitMax = waited
    Promise.resolve()
      .then(() => entry.run())
      .then(
        (value) => settle(entry, st, { ok: true, value }),
        (error) => settle(entry, st, { ok: false, error })
      )
  }

  function settle(entry, st, outcome) {
    entry.settled = true
    st.running = Math.max(0, st.running - 1)
    running = Math.max(0, running - 1)
    if (outcome.ok) entry.resolve(outcome.value)
    else entry.reject(outcome.error)
    pump()
    notifyIdle()
  }

  /** 队列是否空闲（无在飞、无等待）。 */
  function isIdle() {
    return running === 0 && [...tasks.values()].every((st) => st.waiting.length === 0)
  }

  /**
   * 空闲通知：**不用定时器**（此前用 unref 的 setInterval 轮询 → 事件循环无其它待办时该 timer
   * 不被调度，drain 永不返回且 Node 报 "event loop has already resolved"——测试稳定复现）。
   * 改为在结算/取消时主动唤醒等待者：确定性、零空转。
   */
  function notifyIdle() {
    if (idleWaiters.length === 0 || !isIdle()) return
    const waiters = idleWaiters.splice(0, idleWaiters.length)
    for (const w of waiters) w()
  }

  /** 队列空闲（无在飞、无等待）时解析——供 drain/测试使用，不依赖定时器。
   *  注意：被 pause 且仍有排队项的任务不算空闲（先 resume 或 cancel 再 drain）。 */
  function onIdle() {
    if (isIdle()) return Promise.resolve()
    return new Promise((resolve) => { idleWaiters.push(resolve) })
  }

  return {
    /**
     * 提交一个待执行项（按全局/单任务上限与公平轮转放号）。
     * @param {{taskId?:string, nodeId?:string, run:Function}} item
     * @returns {Promise<any>} run() 的结果（等待期间被取消则 reject(CancelledError)）
     */
    submit(item = {}) {
      const taskId = String(item.taskId ?? 'unassigned')
      const st = taskState(tasks, taskId)
      if (!order.includes(st.taskId)) order.push(st.taskId)
      return new Promise((resolve, reject) => {
        st.waiting.push({ seq: seq++, taskId: st.taskId, nodeId: item.nodeId ?? null, run: item.run, enqueuedAt: Date.now(), resolve, reject })
        pump()
      })
    },
    /** 暂停某任务：只挡**新**名额（在飞不打断）。 */
    pause(taskId) {
      const st = taskState(tasks, taskId)
      st.paused = true
      return true
    },
    resume(taskId) {
      const st = taskState(tasks, taskId)
      st.paused = false
      pump() // 恢复后立刻把已排队项放出去（否则要等下一次事件）
      return true
    },
    isPaused(taskId) {
      return taskState(tasks, taskId).paused === true
    },
    /**
     * 取消**排队中**的项（在飞不取消——由控制面 abort 处理）。
     * @param {string} taskId 目标任务
     * @param {(entry:object)=>boolean} [match] 可选过滤（如仅某节点）
     * @returns {number} 被取消的等待项数
     */
    cancel(taskId, match = null) {
      const st = taskState(tasks, taskId)
      const keep = []
      let removed = 0
      for (const e of st.waiting) {
        if (match && !match(e)) { keep.push(e); continue }
        e.settled = true
        removed += 1
        const err = new Error(`队列等待项已取消：task=${e.taskId} node=${e.nodeId ?? '-'}`)
        err.code = 'QUEUE_CANCELLED'
        e.reject(err)
      }
      st.waiting = keep
      notifyIdle()
      return removed
    },
    /** 调整上限（运行时）：收紧不打断在飞，立即影响后续放号。 */
    setLimits(next = {}) {
      if (next.globalLimit !== undefined) globalLimit = norm(next.globalLimit, globalLimit)
      if (next.perTaskLimit !== undefined) perTaskLimit = norm(next.perTaskLimit, perTaskLimit)
      pump()
      return { globalLimit, perTaskLimit }
    },
    limits() {
      return { globalLimit, perTaskLimit }
    },
    /** 队列快照（KPI/自优化闭环消费）：等待/在飞/利用率/等待时长/已服务数。 */
    stats() {
      const byTask = {}
      let waiting = 0
      for (const st of tasks.values()) {
        if (st.waiting.length > 0 || st.running > 0) byTask[st.taskId] = { waiting: st.waiting.length, running: st.running, paused: st.paused }
        waiting += st.waiting.length
      }
      const cap = limitOf(globalLimit)
      return {
        globalLimit, perTaskLimit, running, waiting, served,
        utilization: cap === Infinity ? 0 : Math.round((running / cap) * 1000) / 1000,
        avgWaitMs: served > 0 ? Math.round(waitTotal / served) : 0,
        maxWaitMs: waitMax,
        byTask
      }
    },
    /** 等待全部结算（测试/关停用；不打断在飞）。 */
    drain() {
      return onIdle()
    }
  }
}
