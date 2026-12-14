/**
 * L0 子进程执行器：在带 --disallow-code-generation-from-strings 的独立 Node 进程中执行 L0 代码。
 *
 * 为什么必须换进程：node:vm 不是安全边界——宿主对象注入或 this.constructor.constructor 可逃逸到宿主
 * realm（可访问 process）；仅靠静态正则无法可靠拦住所有构造器链。本进程由父进程以严格 flag 启动，
 * 且不注入任何宿主对象；代码在全新 sandbox realm 内双跑，父进程只接收 JSON 输出并校验确定性。
 * 输入：stdin JSON {code, inputJson, hasInput}；输出：stdout JSON {ok, a, b} 或 {ok:false,error}。
 */
import fs from 'node:fs'
import vm from 'node:vm'

function readPayload() {
  try { return JSON.parse(fs.readFileSync(0, 'utf8')) } catch { return null }
}

function buildContext() {
  // codeGeneration.strings=false：宿主/sandbox Function 构造器都不能从字符串生成代码（关闭 constructor 链）；
  // 空对象起点 = 不注入宿主 Object/JSON/Array 等（注入宿主构造器正是此前逃逸的根因）。
  const context = vm.createContext({}, { name: 'cortex-l0-sandbox', codeGeneration: { strings: false, wasm: false } })
  // 运行时移除非确定性/危险内置（静态禁词只是第一层；防止字符串拼接绕过）
  vm.runInContext(`'use strict'; (() => {
    const g = globalThis
    for (const k of ['Date', 'WeakRef', 'FinalizationRegistry', 'SharedArrayBuffer', 'Atomics', 'WebAssembly', 'eval', 'Function']) {
      try { delete g[k] } catch { /* 不可删除：静态禁词 + codeGeneration=false 已拦截 */ }
    }
    try { Math.random = () => { throw new Error('l0: Math.random disabled') } } catch { /* ignore */ }
    try { Object.freeze(Math) } catch { /* ignore */ }
  })()`, context, { timeout: 1000 })
  return context
}

function normalizeJson(value) {
  if (value === undefined) throw new Error('l0: 输出非 JSON 安全值（undefined/不可序列化/循环引用）')
  let text
  try { text = JSON.stringify(value) } catch { throw new Error('l0: 输出非 JSON 安全值（undefined/不可序列化/循环引用）') }
  if (typeof text !== 'string') throw new Error('l0: 输出非 JSON 安全值（undefined/不可序列化/循环引用）')
  return JSON.parse(text)
}

function runOnce(code, inputJson, hasInput) {
  const context = buildContext()
  let fn
  try {
    // 用户代码位于函数体内，仅定义 run 不执行；strict 模式下函数内 this 为 undefined（阻断 this.constructor 链）
    const wrap = new vm.Script('\'use strict\';(function(){' + code + '\n;return (typeof run === \'function\') ? run : null;})()', { filename: 'l0-capability.js' })
    fn = wrap.runInContext(context, { timeout: 400 })
  } catch (error) {
    throw new Error('l0: 编译失败——' + (error instanceof Error ? error.message : String(error)))
  }
  if (typeof fn !== 'function') throw new Error('l0: run 未定义或非函数')
  context.__l0Fn = fn
  context.__l0InputJson = hasInput ? inputJson : undefined
  let output
  try {
    output = vm.runInContext('(() => { const fn = globalThis.__l0Fn; const raw = globalThis.__l0InputJson; const input = typeof raw === "string" ? JSON.parse(raw) : undefined; return fn(input) })()', context, { timeout: 400 })
  } catch (error) {
    throw new Error('l0: 沙箱执行失败——' + (error instanceof Error ? error.message : String(error)))
  }
  return normalizeJson(output)
}

const payload = readPayload()
if (!payload || typeof payload.code !== 'string') {
  process.stdout.write(JSON.stringify({ ok: false, error: 'l0: 无效子进程载荷' }))
} else {
  try {
    const a = runOnce(payload.code, payload.inputJson, payload.hasInput === true)
    const b = runOnce(payload.code, payload.inputJson, payload.hasInput === true)
    process.stdout.write(JSON.stringify({ ok: true, a, b }))
  } catch (error) {
    process.stdout.write(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
  }
}
