/**
 * Cortex 持久化层：JSONL 追加写 + 内存索引（单进程模型，与 dsh-tssdp 同等部署形态）。
 *
 * 存储布局（stateDir，缺省 ~/.dsh/storages/cortex）：
 *   tasks / nodes / attempts / decisions / policies / failure_patterns / cache / usage / kpi
 * 每条记录 {id, createdAt, ...}；同一 id 的更新以"追加新行"实现，加载时后者覆盖前者
 * （last-write-wins，保持追加日志语义，无需随机写）。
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
  task_nodes: 'task_nodes.jsonl'
})

/** 模型启停状态持久化文件（stateDir/model_states.json）。 */
export const MODEL_STATES_FILE = 'model_states.json'

/** 生成稳定前缀 id：`<prefix>-<base36时间>-<6位随机>`。 */
export function newId(prefix) {
  const ts = Date.now().toString(36)
  const rand = crypto.randomBytes(3).toString('hex')
  return `${prefix}-${ts}-${rand}`
}

/** JSONL 存储：按名称读写记录集合。 */
export class JsonlStore {
  /** @param {string} dir 存储目录 */
  constructor(dir) {
    this.dir = dir
    this._cache = new Map() // name -> Array<record>（加载后缓存；append 时失效/增量）
    this._byId = new Map() // name -> Map<id, record>
    this.maxCacheRows = 2000 // 组件缓存保留上限（超过后按时间序裁剪最旧条目）
    fs.mkdirSync(dir, { recursive: true })
  }

  /** 文件名（白名单校验）。 */
  _file(name) {
    const file = STORES[name]
    if (!file) throw new Error(`unknown store: ${name}`)
    return path.join(this.dir, file)
  }

  /** 从磁盘加载（缓存优先；文件不存在返回空）。同名 id 仅保留最后一行（last-write-wins）。 */
  load(name) {
    if (this._cache.has(name)) return this._cache.get(name)
    const file = this._file(name)
    const records = []
    const byId = new Map()
    if (fs.existsSync(file)) {
      const lines = fs.readFileSync(file, 'utf8').split('\n')
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const record = JSON.parse(trimmed)
          if (record.id !== undefined) {
            const id = String(record.id)
            // 第 86 轮：last-write-wins 仅限**同 taskId**——同名节点跨任务（各任务树都叫 T0.1）是不同实体；
            // 跨任务合并会把老任务节点覆盖丢失。用遍历查找同实体（byId 只记最后一条，无法定位此前同任务条目）
            let existing = -1
            for (let i = 0; i < records.length; i++) {
              const sameId = String(records[i]?.id ?? '') === id
              // 第 101 轮：policies 同 id 不同 version = 同一策略的版本演进链（灰度要保留全版本供择优），
              // 同实体键 = id+版本；其余集合维持原口径（同 id + 同 taskId 为同实体，last-write-wins）
              const sameEntity = sameId && (name === 'policies'
                ? (records[i]?.version ?? 0) === (record.version ?? 0)
                : (records[i]?.taskId ?? undefined) === (record.taskId ?? undefined))
              if (sameEntity) { existing = i; break }
            }
            if (existing >= 0) {
              records[existing] = record
            } else {
              byId.set(id, records.length)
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
    return records
  }

  /** 追加一条记录（自动补 id/createdAt）。写入后更新内存索引（last-write-wins）。
   *  cache 存储默认裁剪到最近 {maxCacheRows} 行（避免无限增长影响装载与查询性能）。 */
  append(name, record) {
    const row = { id: record.id ?? newId(name.slice(0, -1)), createdAt: record.createdAt ?? new Date().toISOString(), ...record }
    const file = this._file(name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
    const cache = this.load(name)
    // 第 86 轮：同 id 仅同 taskId 视为更新（原位替换）；跨任务同名 → 独立追加（防覆盖丢失）
    // 第 101 轮：policies 同 id 不同 version = 版本链（append 与 load 同口径：id+版本 判同实体）
    let index = -1
    for (let i = 0; i < cache.length; i++) {
      const sameId = String(cache[i]?.id ?? '') === String(row.id)
      const sameEntity = sameId && (name === 'policies'
        ? (cache[i]?.version ?? 0) === (row.version ?? 0)
        : (cache[i]?.taskId ?? undefined) === (row.taskId ?? undefined))
      if (sameEntity) { index = i; break }
    }
    if (index >= 0) cache[index] = row
    else cache.push(row)
    // get 语义=最新版本：policies 按 version 取高（版本链内旧版本指标回写不应覆盖新版本）
    const byId = this._byId.get(name)
    const cur = byId.get(row.id)
    if (name === 'policies' && cur && (row.version ?? 0) < (cur.version ?? 0)) { /* 保留更高版本 */ } else {
      byId.set(row.id, row)
    }
    if (name === 'cache' && cache.length > this.maxCacheRows) {
      this.compact(name, this.maxCacheRows)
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
    fs.writeFileSync(file, `${trimmed.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8')
    this._cache.set(name, trimmed)
    this._byId.set(name, new Map(trimmed.filter((r) => r.id !== undefined).map((r) => [String(r.id), r])))
  }

  /** 更新（追加新行，last-write-wins）。 */
  update(name, record) {
    return this.append(name, record)
  }

  /** 按 id 取最新记录（懒加载）。 */
  get(name, id) {
    this.load(name)
    return this._byId.get(name)?.get(String(id)) ?? null
  }

  /**
   * 任务作用域节点查询（第 100 轮修复）：跨任务同名节点（各任务都有 T0/T0.1）——
   * get('nodes', id) 的 byId 只保留最后一条 → 先建多任务再操作必取错节点。
   * 取该任务下同 id 的最后一条（同实体语义同 store 层第 86 轮：id+taskId）。
   */
  getNode(taskId, id) {
    const rows = this.query('nodes', (r) => r.id === String(id ?? '') && r.taskId === taskId)
    return rows.at(-1) ?? null
  }

  /** 按谓词查询（加载后过滤）。 */
  query(name, pred = () => true) {
    return this.load(name).filter(pred)
  }

  /** 某任务全部节点（按 path 排序）。 */
  taskNodes(taskId) {
    return this.query('nodes', (r) => r.taskId === taskId).sort((a, b) => (a.path ?? '').localeCompare(b.path ?? ''))
  }

  /** 某任务的节点树。 */
  buildTree(taskId) {
    const nodes = this.taskNodes(taskId)
    const byParent = new Map()
    for (const node of nodes) {
      const key = node.parentId ?? node.taskId
      if (!byParent.has(key)) byParent.set(key, [])
      byParent.get(key).push(node)
    }
    const rootId = this.get('tasks', taskId)?.rootNodeId ?? nodes.find((n) => !n.parentId)?.id ?? null
    const walk = (id) => {
      const node = nodes.find((n) => n.id === id)
      if (!node) return null
      return { ...node, children: (byParent.get(id) ?? []).map((c) => walk(c.id)).filter(Boolean) }
    }
    return { rootId, tree: rootId ? walk(rootId) : null, nodes }
  }

  /** 某任务的叶子节点（可执行；第 88 轮：compute=L0 引擎节点同样可执行——确定性计算）。 */
  leafNodes(taskId, { onlyExecutable = true } = {}) {
    const tree = this.buildTree(taskId)
    const parents = new Set(tree.nodes.map((n) => n.parentId).filter(Boolean))
    return tree.nodes.filter((n) => !parents.has(n.id) && (!onlyExecutable || n.type === 'executor' || n.type === 'compute'))
  }

  /** 某节点的直接子节点。 */
  children(taskId, parentId) {
    return this.taskNodes(taskId).filter((n) => n.parentId === parentId)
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
