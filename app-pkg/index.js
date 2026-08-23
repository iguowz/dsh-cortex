/**
 * 入口转发包装器（缓存穿透设计，与 dsh-tssdp 同模式）：
 * - 本模块一旦被运行进程导入即被缓存，因此它保持极简；
 * - **在 apply 时**（而非模块加载时）读取 ../rollout.json 并动态 import 当前 rollout
 *   目录的入口——缓存的包装器每次重新应用都会加载最新版本，无需重启进程。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'cortex'
// 注入依赖：lib 的 inject 声明无法在此静态转发，固定声明宿主可提供的完整集合
export const inject = ['commands', 'tools']

const here = path.dirname(fileURLToPath(import.meta.url))

export function apply(ctx, config = {}) {
  return (async () => {
    let dir = 'lib'
    try {
      const roll = JSON.parse(fs.readFileSync(path.join(here, '..', 'rollout.json'), 'utf8'))
      if (typeof roll.dir === 'string' && /^lib(?:-r\d+)?$/.test(roll.dir)) dir = roll.dir
    } catch {
      /* 缺省 lib */
    }
    const mod = await import(`../${dir}/index.js`)
    return mod.apply(ctx, config)
  })()
}
