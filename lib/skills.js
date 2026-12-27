/**
 * Cortex 随包 skills：从仓库 `skills/<name>/SKILL.md` 读取并通过 DSH 官方
 * `ctx.skills.register()` 注册到运行时技能目录。
 *
 * 为什么打包进插件：此前两个 Cortex 技能只存在于开发者本机 `~/.dsh/skills`，
 * 新部署安装插件后执行器拿不到 `cortex-structured-json`，主模型也不一定加载
 * `cortex-orchestration`；打包 + 官方 register 让技能随插件安装、卸载自动回收，
 * 不依赖用户手工复制文件，也不自建第二套技能发现机制。
 *
 * @module dsh-cortex/skills
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

/** 随包技能的固定清单（顺序稳定，便于审计与测试）。 */
export const BUNDLED_SKILL_NAMES = Object.freeze(['cortex-orchestration', 'cortex-structured-json'])

/** 仓库 skills 根目录（模块相对定位，npm 打包后同样成立）。 */
export const BUNDLED_SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

/**
 * 解析 SKILL.md：最小 YAML frontmatter + Markdown 正文。
 * 为什么不用第三方 frontmatter 解析器：js-yaml 已是运行时依赖，这里只需处理
 * `---` 包围的 YAML 元数据并做严格校验；解析失败抛出可定位错误，由调用方决定
 * 跳过该技能而不是让整个 Cortex 插件装载失败。
 * @param {string} markdown
 * @param {{fallbackName?: string|null, file?: string|null}} [opts]
 * @returns {{name:string,description:string,whenToUse?:string,content:string,source:string,path?:string,metadata?:object,resourceBase?:object}}
 */
export function parseSkillDocument(markdown, { fallbackName = null, file = null } = {}) {
  if (typeof markdown !== 'string') throw new Error('SKILL.md 内容必须是字符串')
  // 归一化 BOM/换行，保证 Windows 编辑器保存的 CRLF 也能识别 frontmatter
  const text = markdown.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(text)
  if (!fm) throw new Error(`技能文件缺少 YAML frontmatter${file ? `: ${file}` : ''}`)
  let meta = null
  try {
    meta = yaml.load(fm[1])
  } catch (error) {
    throw new Error(`技能 frontmatter YAML 非法${file ? ` (${file})` : ''}: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('技能 frontmatter 必须是对象')
  const name = String(meta.name ?? fallbackName ?? '').trim()
  if (!SKILL_NAME_RE.test(name)) throw new Error(`技能 name 非法（需 kebab-case）: ${name || '(空)'}`)
  const description = typeof meta.description === 'string' ? meta.description.trim() : ''
  if (!description) throw new Error(`技能 ${name} 缺少 description`)
  if (meta.whenToUse !== undefined && typeof meta.whenToUse !== 'string') throw new Error(`技能 ${name} 的 whenToUse 必须是字符串`)
  const content = text.slice(fm[0].length).trim()
  if (!content) throw new Error(`技能 ${name} 正文为空`)
  const out = {
    name,
    description,
    content,
    // 为什么 source='bundled'：沿用官方 SkillSource 词表，路径/来源在技能目录里可区分于用户手工技能
    source: 'bundled',
    ...(typeof meta.whenToUse === 'string' && meta.whenToUse.trim() ? { whenToUse: meta.whenToUse.trim() } : {}),
    ...(file ? { path: file } : {}),
    ...(meta.metadata && typeof meta.metadata === 'object' && !Array.isArray(meta.metadata) ? { metadata: meta.metadata } : {})
  }
  return out
}

/**
 * 读取一个随包技能，补上 resourceBase（目录形式，加载后相对资源按该目录解析）。
 * @param {string} name 技能名（BUNDLED_SKILL_NAMES 之一）
 * @param {string} [skillsDir]
 */
export function loadBundledSkill(name, skillsDir = BUNDLED_SKILLS_DIR) {
  if (!BUNDLED_SKILL_NAMES.includes(name)) throw new Error(`未知的随包技能: ${name}`)
  const dir = path.join(skillsDir, name)
  const file = path.join(dir, 'SKILL.md')
  const markdown = fs.readFileSync(file, 'utf8')
  const skill = parseSkillDocument(markdown, { fallbackName: name, file })
  if (skill.name !== name) throw new Error(`技能目录名与 frontmatter name 不一致: ${name} != ${skill.name}`)
  return { ...skill, resourceBase: { kind: 'directory', path: dir } }
}

/** 读取全部随包技能（缺失/非法时抛错——由调用方按技能逐个隔离）。 */
export function listBundledSkills(skillsDir = BUNDLED_SKILLS_DIR) {
  return BUNDLED_SKILL_NAMES.map((name) => loadBundledSkill(name, skillsDir))
}

/**
 * 通过 DSH 官方技能服务注册随包技能。
 * 为什么用 ctx.get('skills') 而不是硬注入：技能服务缺席（裁剪部署/纯引擎测试）时
 * Cortex 仍须可装载；有服务时注册并返回 disposer 列表，供 ctx.effect 在卸载时释放。
 * @param {object} ctx Cordis Context
 * @returns {Array<() => void>} 成功注册项的 disposer
 */
export function registerCortexSkills(ctx) {
  let svc = null
  try { svc = ctx?.get?.('skills') ?? ctx?.skills ?? null } catch { svc = null }
  if (!svc || typeof svc.register !== 'function') {
    // 不算错误：技能只是增强能力，宿主没有 skills 服务时不影响编排主链
    try { ctx?.logger?.warn?.('cortex: 宿主未提供 skills 服务，随包技能未注册（编排引擎继续运行）') } catch { /* 日志失败不影响装载 */ }
    return []
  }
  const disposers = []
  for (const name of BUNDLED_SKILL_NAMES) {
    try {
      const skill = loadBundledSkill(name)
      const dispose = svc.register(skill)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      // 单个技能缺失/注册冲突不阻断其它技能与插件主链，但必须留可诊断日志
      try { ctx?.logger?.warn?.(`cortex: 注册随包技能 ${name} 失败: ${error instanceof Error ? error.message : String(error)}`) } catch { /* 日志失败不影响继续 */ }
    }
  }
  return disposers
}
