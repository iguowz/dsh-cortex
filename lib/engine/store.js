/**
 * Cortex 持久化层：JSONL 追加写 + 内存索引（单进程模型，与 dsh-tssdp 同等部署形态）。
 *
 * 存储布局（stateDir，缺省 ~/.dsh/storages/cortex）：
 *   tasks / nodes / attempts / decisions / policies / failure_patterns / cache / usage / kpi / evaluations
 *   watchdog_rules / watchdog_runs / watchdog_windows（看门狗规则/运行流水/工作区间）
 *   probes / authority / governance（部门探针注册表/授权档状态/治理账本——需求 4.15）
 * 每条记录 {id, createdAt, ...}；同一 id 的更新以"追加新行"实现，加载时后者覆盖前者
 * （last-write-wins，保持追加日志语义，无需随机写）。
 * （审计加固）：实体判定/任务级查询全量索引化（load O(n)，消灭全扫往返）；
 * 主数据行数超阈值按内存终态重写压缩（膨胀收敛，语义不变）。
 * @module dsh-cortex/store
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

/** 支持的文件集合（白名单）。 */
export const STORES = Object.freeze({
  tasks: 'tasks.jsonl',
  nodes: 'nodes.jsonl',
  attempts: 'attempts.jsonl',
  decisions: 'decisions.jsonl',
  policies: 'policies.jsonl',
  failure_patterns: 'failure_patterns.jsonl',
  cache: 'cache.jsonl',
  usage: 'usage.jsonl',
  kpi: 'kpi.jsonl',
  evaluations: 'evaluations.jsonl',
  // 看门狗：规则 / 运行流水 / 工作区间（复用 JSONL 全模式：索引、compaction、onAppend→SSE）
  watchdog_rules: 'watchdog_rules.jsonl',
  watchdog_runs: 'watchdog_runs.jsonl',
  watchdog_windows: 'watchdog_windows.jsonl',
  // 审计与学习链（追加型实体：路由决策样本 / 评估器校准矛盾样本 / 预算转移账本——均按唯一 id 追加）
  routing_samples: 'routing_samples.jsonl',
  evaluator_calibration: 'evaluator_calibration.jsonl',
  budget_transfers: 'budget_transfers.jsonl',
  // 部门探针与治理（需求 4.15）：探针注册表（last-write-wins）/ 授权档状态（id=探针|模型|能力）/
  // 治理账本（追加型 + 哈希链，只记状态变更与裁决，不记每次执行）/ 事件意图（阶段二：open→acked/resolved）
  probes: 'probes.jsonl',
  authority: 'authority.jsonl',
  governance: 'governance.jsonl',
  // 事件意图（阶段二 §4.15.7）：事件 → 订阅探针 → 待办意图（open/acked/resolved，last-write-wins）
  intents: 'intents.jsonl',
  // 人工介入需求（跨模式）：引擎判定"必须由人回答"的问题（待批/否决确认/仲裁/人工审核/预算）
  // ——open/acked/resolved，last-write-wins（同一 id 追加新行即状态流转，与 intents 同范式）
  interactions: 'interactions.jsonl',
  // 工作流控制（阶段三）：任务暂停/恢复/终止 + 单节点隔离（append-only 审计，last-write-wins 取状态）
  task_control: 'task_control.jsonl',
  // 自优化闭环（阶段三）：调参提案与应用台账（append-only；建议模式也留痕，便于回看"当时为何没改"）
  self_tune: 'self_tune.jsonl',
  // 专用审查协议与提示模板（阶段三）：运行期覆盖 + 沉淀出的模板（append-only，按 id 版本递增）
  protocols: 'protocols.jsonl'
})

/** 生成稳定前缀 id：`<prefix>-<base36时间>-<6位随机>`。 */
export function newId(prefix) {
  const ts = Date.now().toString(36)
  const rand = crypto.randomBytes(3).toString('hex')
  return `${prefix}-${ts}-${rand}`
}

/** 索引值键（字符串原样保留，其余类型 JSON 序列化——数字 0.5 与 '0.5' 区分开）。 */
function indexValueKey(value) {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** JSONL 存储：按名称读写记录集合。 */
export class JsonlStore {
  /** @param {string} dir 存储目录 */
  constructor(dir) {
    this.dir = dir
    this._cache = new Map() // name -> Array<record>（加载后缓存；append 时增量维护）
    this._byId = new Map() // name -> Map<id, record>（get 语义=最新；policies 版本较新优先）
    // 全实体索引（同实体键 = policies:id#version，其余 id#taskId——与口径一致）
    this._byEntity = new Map() // name -> Map<entityKey, index@records>
    this._byTask = new Map() // name -> Map<taskId, Map<id, record>>（任务级查询用）
    this._byParent = new Map() // nodes -> Map<taskId, Map<parentId, Map<id, record>>>
    this._rowCount = new Map() // name -> 文件行数（compact 阈值判定用——cache.length 是实体数非行数）
    this._lastCompactRows = new Map() // name -> 最近一次压缩后的行数（指数退避触发线）
    this._indexes = new Map() // name -> Map<field, valueKey -> Array<数组内位置>>（二级字段索引：cache 等大集合的 key/taskType 点查）
    this._indexFieldVal = new Map() // 'name|field' -> Map<id, valueKey>（更新/换值时剔除旧位置）
    this.maxCacheRows = 2000 // 组件缓存保留上限（超过后按时间序裁剪最旧条目）
    this.compactFullAt = 10000 // 主数据文件行数阈值（超出以内存终态重写压缩）
    fs.mkdirSync(dir, { recursive: true })
  }

  /**
   * 内存重置（/cortex reset 删文件后的内存侧配套）：清空全部缓存/索引/计数。
   * 删除文件后若不调用，内存旧行仍可见，且后续 append 会把旧实体语义带回新文件（内存与磁盘不一致）。
   * 重置后各 name 首次访问（load/query/append）从（空）磁盘重装载、索引惰性重建。
   */
  reset() {
    for (const k of ['_cache', '_byId', '_byEntity', '_byTask', '_byParent', '_rowCount', '_lastCompactRows', '_indexes', '_indexFieldVal']) this[k] = new Map()
  }

  /** 文件名（白名单校验）。 */
  _file(name) {
    const file = STORES[name]
    if (!file) throw new Error(`unknown store: ${name}`)
    return path.join(this.dir, file)
  }

  /** 同实体键（last-write-wins 判定——与既有 load/append 口径逐字等价）。 */
  _entityKey(name, record) {
    const id = String(record.id ?? '')
    return name === 'policies' ? `${id}#${record.version ?? 0}` : `${id}#${record.taskId ?? ''}`
  }

  _entityIsSame(name, a, b) {
    if (String(a?.id ?? '') !== String(b?.id ?? '')) return false
    return name === 'policies'
      ? (a?.version ?? 0) === (b?.version ?? 0)
      : (a?.taskId ?? undefined) === (b?.taskId ?? undefined)
  }

  /** 从磁盘加载（缓存优先；文件不存在返回空）。同名同实体 id 仅保留最后一行（last-write-wins）。 */
  load(name) {
    if (this._cache.has(name)) return this._cache.get(name)
    const file = this._file(name)
    const records = []
    const byEntity = new Map()
    let rowCount = 0
    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        rowCount += 1
        try {
          const record = JSON.parse(trimmed)
          if (record.id !== undefined) {
            // O(n) 索引化实体定位（原实现为 records 线性扫描——1 万行后即平方级）
            const key = this._entityKey(name, record)
            const existing = byEntity.get(key)
            if (existing !== undefined) {
              records[existing] = record
            } else {
              byEntity.set(key, records.length)
              records.push(record)
            }
          } else {
            records.push(record)
          }
        } catch {
          /* 单行损坏跳过（不中断整体读取） */
        }
      }
    }
    this._cache.set(name, records)
    this._byId.set(name, new Map(records.filter((r) => r.id !== undefined).map((r) => [String(r.id), r])))
    this._buildTaskIndexes(name, records)
    this._rebuildIndexes(name)
    this._rowCount.set(name, rowCount)
    return records
  }

  /** 按 name 重建任务/父级索引（load/compact 后调用；append 走增量）。 */
  _buildTaskIndexes(name, records) {
    const byTask = new Map()
    const byParent = new Map()
    for (const r of records) {
      if (r.id === undefined || r.taskId === undefined) continue
      let t = byTask.get(r.taskId)
      if (!t) byTask.set(r.taskId, (t = new Map()))
      t.set(String(r.id), r)
      if (name === 'nodes' && r.parentId !== undefined) {
        let p = byParent.get(r.taskId)
        if (!p) byParent.set(r.taskId, (p = new Map()))
        let q = p.get(r.parentId)
        if (!q) p.set(r.parentId, (q = new Map()))
        q.set(String(r.id), r)
      }
    }
    this._byTask.set(name, byTask)
    if (name === 'nodes') this._byParent.set(name, byParent)
  }

  /** 追加一条记录（自动补 id/createdAt）。写入后更新内存索引（last-write-wins）。
   *  cache 存储默认裁剪到最近 {maxCacheRows} 行；主数据行数超 {compactFullAt} 按终态压缩。 */
  append(name, record) {
    // 为什么展开在前：旧实现 {...record} 在后会把显式传入的 id:undefined/createdAt:undefined 覆盖回 undefined，
    // 破坏 _byEntity/_byId 主键与时间排序；先展开再补默认值保证每条落盘记录必有主键与创建时间。
    const row = { ...record, id: record.id ?? newId(name.slice(0, -1)), createdAt: record.createdAt ?? new Date().toISOString() }
    const file = this._file(name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
    const cache = this.load(name)
    // 同 id 仅同 taskId 视为更新（原位替换）；跨任务同名 → 独立追加（防覆盖丢失）
    // policies 同 id 不同 version = 版本链（append 与 load 同口径：id+版本 判同实体）
    const key = this._entityKey(name, row)
    const index = this._byEntity.get(name)?.get(key) ?? -1
    let entityIdx = index
    if (entityIdx < 0) {
      // 内存兜底扫描（索引仅覆盖带 id 记录；空索引时全量构建）
      const byEntity = new Map()
      cache.forEach((r, i) => { if (r.id !== undefined) byEntity.set(this._entityKey(name, r), i) })
      this._byEntity.set(name, byEntity)
      entityIdx = byEntity.get(key) ?? -1
    }
    if (entityIdx >= 0) cache[entityIdx] = row
    else {
      cache.push(row)
      const byEntity = this._byEntity.get(name)
      if (byEntity) byEntity.set(key, cache.length - 1)
    }
    // get 语义=最新版本：policies 按 version 取高（版本链内旧版本指标回写不应覆盖新版本）
    const byId = this._byId.get(name)
    const cur = byId.get(row.id)
    if (name !== 'policies' || !cur || (row.version ?? 0) >= (cur.version ?? 0)) {
      byId.set(row.id, row)
    }
    // 任务/父级索引增量
    const byTask = this._byTask.get(name)
    if (row.taskId !== undefined && byTask) {
      let t = byTask.get(row.taskId)
      if (!t) byTask.set(row.taskId, (t = new Map()))
      t.set(String(row.id), row)
    }
    if (name === 'nodes' && row.parentId !== undefined) {
      const bp = this._byParent.get(name) ?? new Map()
      this._byParent.set(name, bp)
      let p = bp.get(row.taskId)
      if (!p) bp.set(row.taskId, (p = new Map()))
      // 换父防御——旧 parentId 桶残留旧引用会让 children(oldParent) 恒返回陈旧节点
      // （executeTree 的 children.every(finished) 将因"陈旧 pending"永不就绪）；无重挂路径时零成本
      const oldRow = p.get(String(row.id))
      if (oldRow && oldRow.parentId !== undefined && String(oldRow.parentId) !== String(row.parentId)) {
        const oldBucket = p.get(oldRow.parentId)
        if (oldBucket) {
          oldBucket.delete(String(row.id))
          if (oldBucket.size === 0) p.delete(oldRow.parentId)
        }
      }
      let q = p.get(row.parentId)
      if (!q) p.set(row.parentId, (q = new Map()))
      q.set(String(row.id), row)
    }
    // 二级索引增量维护（仅已注册字段生效）
    const pos = entityIdx >= 0 ? entityIdx : cache.length - 1
    for (const field of (this._indexes.get(name)?.keys() ?? [])) this._upsertIndex(name, field, row, pos)
    // 行数阈值判定（cache 按保留条数裁剪；主数据按文件行数收敛——行数是增长源，
    // 内存实体数恒 ≤ 行数、不随"更新轮次"增长，若按 cache.length 判定则永不触发压缩）
    this._rowCount.set(name, (this._rowCount.get(name) ?? 0) + 1)
    if (name === 'cache' && cache.length > this.maxCacheRows) {
      this.compact(name, this.maxCacheRows)
    } else if (name !== 'cache' && (this._rowCount.get(name) ?? 0) > this._compactThreshold(name)) {
      this.compactFull(name)
    }
    // 记录事件（SSE 实时推送/页面刷新）：append/update 后同步通知监听器
    this.emitAppend(name, row)
    return row
  }

  /** 注册记录写入监听（页面实时更新用；返回注销函数）。 */
  onAppend(listener) {
    this._appendListeners ??= []
    this._appendListeners.push(listener)
    return () => {
      const i = this._appendListeners.indexOf(listener)
      if (i >= 0) this._appendListeners.splice(i, 1)
    }
  }

  emitAppend(name, row) {
    if (!this._appendListeners || this._appendListeners.length === 0) return
    for (const listener of this._appendListeners) {
      try {
        listener({ name, record: row, at: row.createdAt ?? new Date().toISOString() })
      } catch {
        /* 监听器异常不阻断写入 */
      }
    }
  }

  /** 截断存储：仅保留最近 keep（按文件行序即时间序），重写文件。 */
  compact(name, keep) {
    const records = this.load(name)
    const trimmed = records.slice(-keep)
    const file = this._file(name)
    this._atomicWrite(file, `${trimmed.map((r) => JSON.stringify(r)).join('\n')}\n`)
    this._cache.set(name, trimmed)
    this._byId.set(name, new Map(trimmed.filter((r) => r.id !== undefined).map((r) => [String(r.id), r])))
    this._buildTaskIndexes(name, trimmed)
    this._byEntity.set(name, new Map(trimmed.map((r, i) => [r.id !== undefined ? this._entityKey(name, r) : null, i]).filter(([k]) => k !== null)))
    this._rebuildIndexes(name)
    this._rowCount.set(name, trimmed.length)
  }

  /**
   * 主数据终态压缩：以内存终态（同实体已 last-write-wins 合并）重写文件——
   * 文件行数从"更新次数"收敛为"实体数"，语义不变（后续 load 结果一致），防无限膨胀。
   */
  /**
   * 压缩触发阈值（指数退避）——唯一 id 存储（attempts/usage/decisions：实体数=行数）
   * 压缩后行数不变，若仍按固定阈值判定则**每次 append 都全量重写**（O(n²) 悬崖）；
   * 以"上次压缩后行数 ×2"为下次触发线：实体数翻倍才重写，写入成本摊薄且有界。
   */
  _compactThreshold(name) {
    const last = this._lastCompactRows.get(name)
    return last != null ? Math.max(this.compactFullAt, last * 2) : this.compactFullAt
  }

  compactFull(name) {
    const records = this.load(name)
    const file = this._file(name)
    this._atomicWrite(file, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`)
    this._byId.set(name, new Map(records.filter((r) => r.id !== undefined).map((r) => [String(r.id), r])))
    this._buildTaskIndexes(name, records)
    this._byEntity.set(name, new Map(records.map((r, i) => [r.id !== undefined ? this._entityKey(name, r) : null, i]).filter(([k]) => k !== null)))
    this._rebuildIndexes(name)
    this._rowCount.set(name, records.length)
    this._lastCompactRows.set(name, records.length)
  }

  /** 原子写（tmp + rename，与 service 层 saveProfileOverrides 同模式——崩溃不损坏整库）。 */
  _atomicWrite(file, data) {
    const tmp = `${file}.tmp`
    fs.writeFileSync(tmp, data, 'utf8')
    fs.renameSync(tmp, file)
  }

  /** 更新（追加新行，last-write-wins）。 */
  update(name, record) {
    return this.append(name, record)
  }

  /**
   * 物理删除：按谓词移除记录（历史任务清理用），返回移除条数。
   * 追加型 JSONL 无行级删除语义——此处内存过滤 + 索引重建 + 原子重写文件；
   * 并发出一次 append 事件（页面聚合缓存失效 / SSE 通知复用同一通道）。
   */
  removeWhere(name, pred) {
    const records = this.load(name)
    const kept = records.filter((r) => !pred(r))
    const removed = records.length - kept.length
    if (removed === 0) return 0
    const file = this._file(name)
    this._atomicWrite(file, kept.length > 0 ? `${kept.map((r) => JSON.stringify(r)).join('\n')}\n` : '')
    this._cache.set(name, kept)
    this._byId.set(name, new Map(kept.filter((r) => r.id !== undefined).map((r) => [String(r.id), r])))
    // 实体索引必须同步重建：`_byEntity` 仍指向删除前的数组下标时，后续 append 同实体键会写到错误槽位
    // （原位替换变成把新行塞进旧下标 → 内存里同时存在旧行与新行、长度虚增；实测：账本清理后重建链被判 chain-link-broken）
    this._byEntity.set(name, new Map(kept.map((r, i) => [r.id !== undefined ? this._entityKey(name, r) : null, i]).filter(([k]) => k !== null)))
    this._buildTaskIndexes(name, kept)
    this._rebuildIndexes(name)
    this._rowCount.set(name, kept.length)
    this._lastCompactRows.delete(name)
    this.emitAppend(name, { id: null, removed, kind: 'removeWhere' })
    return removed
  }

  /** 按 id 取最新记录（懒加载）。 */
  get(name, id) {
    this.load(name)
    return this._byId.get(name)?.get(String(id)) ?? null
  }

  // ── 二级字段索引（name+field 值 → 数组内位置；append/load/compact 三处同步维护） ──

  /** 注册二级索引（幂等；返回注销函数）。执行热路径先 register 后 indexed。 */
  index(name, field) {
    let reg = this._indexes.get(name)
    if (!reg) this._indexes.set(name, (reg = new Map()))
    if (!reg.has(field)) reg.set(field, this._buildIndex(name, field))
    return () => { reg?.delete(field) }
  }

  /** 按字段值取记录（返回数组，顺序 = 插入序——`.at(-1)` 即最新，与 query 的末尾语义一致）。
   *  索引未注册时回退等值过滤（语义等价、仅慢——调用方无需强制注册即正确）。 */
  indexed(name, field, value) {
    const records = this.load(name)
    const index = this._indexes.get(name)?.get(field)
    if (!index) return records.filter((r) => r[field] === value)
    const positions = index.get(indexValueKey(value))
    if (!positions) return []
    return positions.map((i) => records[i]).filter(Boolean)
  }

  _buildIndex(name, field) {
    const table = new Map()
    this.load(name).forEach((r, i) => {
      if (r[field] === undefined) return
      const key = indexValueKey(r[field])
      const list = table.get(key)
      if (list) list.push(i)
      else table.set(key, [i])
    })
    return table
  }

  _rebuildIndexes(name) {
    const reg = this._indexes.get(name)
    if (!reg) return
    for (const field of reg.keys()) reg.set(field, this._buildIndex(name, field))
  }

  /** append 增量维护：同 id 换值（如节点改父）剔除旧位置，写入新位置。 */
  _upsertIndex(name, field, row, position) {
    const table = this._indexes.get(name)?.get(field)
    if (!table) return
    const valKey = `${name}|${field}`
    let fieldMap = this._indexFieldVal.get(valKey)
    if (!fieldMap) this._indexFieldVal.set(valKey, (fieldMap = new Map()))
    const vk = indexValueKey(row[field])
    const oldVk = fieldMap.get(String(row.id))
    if (oldVk !== undefined && oldVk !== vk) {
      const oldList = table.get(oldVk)
      if (oldList) {
        const i = oldList.indexOf(position)
        if (i >= 0) oldList.splice(i, 1)
        if (oldList.length === 0) table.delete(oldVk)
      }
    }
    fieldMap.set(String(row.id), vk)
    const list = table.get(vk)
    if (list) { if (!list.includes(position)) list.push(position) }
    else table.set(vk, [position])
  }

  /**
   * 任务作用域节点查询（修复）：跨任务同名节点（各任务都有 T0/T0.1）——
   * get('nodes', id) 的 byId 只保留最后一条 → 先建多任务再操作必取错节点。
   * 取该任务下同 id 的最后一条（同实体语义同 store 层id+taskId）。
   * 改为任务级索引查表（消灭全扫）。
   */
  getNode(taskId, id) {
    this.load('nodes')
    return this._byTask.get('nodes')?.get(taskId)?.get(String(id ?? '')) ?? null
  }

  /** 按谓词查询（加载后过滤）。零参数谓词=取全量——直接返回缓存数组（不再空跑 filter）。 */
  query(name, pred = () => true) {
    const records = this.load(name)
    return typeof pred === 'function' && pred.length === 0 ? records : records.filter(pred)
  }

  /** 某任务全部节点（按 path 排序）。 */
  taskNodes(taskId) {
    this.load('nodes')
    const byTask = this._byTask.get('nodes')
    const rows = byTask ? [...(byTask.get(taskId)?.values() ?? [])] : this.query('nodes', (r) => r.taskId === taskId)
    return rows.sort((a, b) => (a.path ?? '').localeCompare(b.path ?? ''))
  }

  /** 某任务的节点树。 */
  buildTree(taskId) {
    const nodes = this.taskNodes(taskId)
    const byId = new Map(nodes.map((n) => [String(n.id), n]))
    const byParent = new Map()
    for (const node of nodes) {
      const key = node.parentId ?? node.taskId
      if (!byParent.has(key)) byParent.set(key, [])
      byParent.get(key).push(node)
    }
    const rootId = this.get('tasks', taskId)?.rootNodeId ?? nodes.find((n) => !n.parentId)?.id ?? null
    const walk = (id) => {
      const node = byId.get(String(id))
      if (!node) return null
      return { ...node, children: (byParent.get(id) ?? []).map((c) => walk(c.id)).filter(Boolean) }
    }
    return { rootId, tree: rootId ? walk(rootId) : null, nodes }
  }

  /** 某任务的叶子节点（可执行；compute=L0 引擎节点同样可执行——确定性计算）。 */
  leafNodes(taskId, { onlyExecutable = true } = {}) {
    const tree = this.buildTree(taskId)
    const parents = new Set(tree.nodes.map((n) => n.parentId).filter(Boolean))
    return tree.nodes.filter((n) => !parents.has(n.id) && (!onlyExecutable || n.type === 'executor' || n.type === 'compute'))
  }

  /** 某节点的直接子节点（父级索引查表）。 */
  children(taskId, parentId) {
    this.load('nodes')
    const byParent = this._byParent.get('nodes')
    const rows = byParent ? [...(byParent.get(taskId)?.get(parentId)?.values() ?? [])] : this.query('nodes', (r) => r.taskId === taskId && r.parentId === parentId)
    return rows.sort((a, b) => (a.path ?? '').localeCompare(b.path ?? ''))
  }

  /** 任务级聚合（供 KPI/控制台使用）。 */
  taskAggregate(taskId) {
    const nodes = this.taskNodes(taskId)
    const attempts = this.query('attempts', (r) => r.taskId === taskId)
    const decisions = this.query('decisions', (r) => r.taskId === taskId)
    const usage = this.query('usage', (r) => r.taskId === taskId)
    const policies = this.query('policies', () => true)
    const patterns = this.query('failure_patterns', () => true)
    return { taskId, nodes, attempts, decisions, usage, policies, patterns }
  }
}
