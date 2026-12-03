/**
 * lib/hostdeps.mjs，从宿主那棵树里取 `@deepseek-ai/*`（拿不到就退到"自己的依赖"）
 * ============================================================================
 * 为什么要单独有这个文件（这不是过度设计，是踩出来的）：
 *   `index.js` 如果顶部裸 import `@deepseek-ai/schemastery` / `@deepseek-ai/dsh-tools`，
 *   而它们在 package.json 里是 **optional peer**，那么桌面版 profile
 *   （`autoInstallPeers: false`）**永远不装它们** -> 插件整条不激活，DSH 只留一句
 *   `warning: 1 entry did not activate … failed to import`。
 *   web profile 上之所以一直没事，是因为 profile 树里恰好有别的插件把它们 hoist 上来了
 *  ，那是运气，不是设计。
 *
 * 策略（三条一起走）：
 *   ① **优先从宿主那棵树里解析**（跟宿主用同一份，行为最一致）；
 *   ② 解析不到就 **bare import**（靠本包 package.json 的依赖装一份保底）；
 *   ③ 彻底拿不到 -> 返回 null，**插件照常加载**（只是没有 Config），
 *      绝不因为一个 import 就让整条插件失活。
 *
 * ⚠️ Windows 上还有一个坑：DSH 桌面版把依赖塞在 `%APPDATA%\npm\node_modules` 里，
 *    而且 Electron 的 asar 目录**不可枚举**（`readdirSync` 返回空但 exit 0），
 *    所以候选根里带有 asar 的路径只能直接试、不能靠列目录判断存在性。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 插件自己那棵树（`dependencies` 装出来的那份）， 用模块位置算，别依赖 cwd */
const SELF_MODULES = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@deepseek-ai')

/**
 * 可能藏着宿主 `@deepseek-ai` 包的地方，按可能性排序。
 * 不写死某一台机器：Windows / macOS / Linux 都覆盖。
 */
export function candidateRoots() {
  const out = []
  const push = (p) => { if (p && !out.includes(p)) out.push(p) }
  push(process.env.DSH_HOST_MODULES)

  // Windows：DSH 桌面版把依赖装在 %APPDATA%\npm\node_modules
  const appdata = process.env.APPDATA
  if (appdata) {
    const npm = join(appdata, 'npm', 'node_modules')
    push(join(npm, '@deepseek-ai', 'dsh', 'node_modules', '@deepseek-ai'))
    push(join(npm, '@deepseek-ai'))
    // 桌面版可能叫别的包名（dsh-desktop / dsh-next…）-> 逐个看它们的 node_modules
    try {
      for (const n of readdirSync(join(npm, '@deepseek-ai'))) {
        push(join(npm, '@deepseek-ai', n, 'node_modules', '@deepseek-ai'))
      }
    } catch { /* 没有就算了 */ }
  }

  // 全局 npm（macOS / Linux）
  push('/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai')
  push('/usr/local/lib/node_modules/@deepseek-ai')
  push('/usr/lib/node_modules/@deepseek-ai')

  // profile 树：有些机器上这些包是被别的插件 hoist 到 profile 根上的
  try {
    const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
    for (const p of readdirSync(join(dshHome, 'profiles'))) {
      push(join(dshHome, 'profiles', p, 'node_modules', '@deepseek-ai'))
    }
  } catch { /* 没有就算了 */ }

  // 插件自己那份（package.json 的 dependencies 装出来的）， 放最后，前面优先"跟宿主同一份"
  push(SELF_MODULES)
  return out
}

/** 按包的 exports['.'] 找入口文件，返回 file:// URL */
function entryUrlFor(root, name) {
  try {
    const dir = join(root, name)
    const pkgFile = join(dir, 'package.json')
    if (!existsSync(pkgFile)) return null
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'))
    const dot = pkg.exports?.['.']
    const rel = typeof dot === 'string'
      ? dot
      : (dot?.import || dot?.default || pkg.module || pkg.main)
    if (!rel) return null
    const file = join(dir, String(rel).replace(/^\.\//, ''))
    return existsSync(file) ? pathToFileURL(file).href : null
  } catch { return null }
}

/** 试从宿主树里 import 一个包；拿不到返回 null（失败原因写进 notes，方便排查） */
async function fromHostTree(name, log) {
  const fails = []
  for (const root of candidateRoots()) {
    if (root === SELF_MODULES) continue // 自己那份交给下面的 bare import 处理
    const url = entryUrlFor(root, name)
    if (!url) continue
    try {
      const mod = await import(url)
      log(`${name}：从宿主树取到（${url.replace(/^file:\/\/\//, '')}）`)
      return mod
    } catch (e) { fails.push(`${e?.code || 'ERR'}:${root}`) }
  }
  if (fails.length) log(`${name}：宿主树里都不行（${fails.slice(0, 3).join(' ')}）`)
  return null
}

/**
 * 兜底：这是本包自带的等价实现，只在拿不到宿主的 dsh-tools 时用。
 * 宿主的 defineTool 会把 `parameters` 这个 DSL 转成 JSON Schema；这里传的本来就是
 * 它认可的形状，所以这里只补一条校验：`output.schema` 是 object 时必须写
 * `additionalProperties`（宿主会查这一条，2026-10 被它抓过一次）。
 */
function localDefineTool(options, log) {
  const check = (schema, where) => {
    if (!schema || typeof schema !== 'object') return
    if (schema.type === 'object' && schema.additionalProperties === undefined) {
      throw new Error(`defineTool(${options.name}): ${where} 是 object 却没写 additionalProperties`)
    }
    for (const [k, v] of Object.entries(schema.properties || {})) check(v, `${where}.properties.${k}`)
  }
  check(options.output?.schema, 'output.schema')
  log?.(`dsh-tools 拿不到，用本地等价实现顶上了（工具 ${options.name}）`)
  return options
}

/**
 * 取回宿主半端要用的一点点东西
 * @returns {Promise<{z: any, defineTool: Function|null, notes: string[]}>}
 */
export async function loadHostDeps() {
  const notes = []
  const log = (m) => notes.push(m)

  // ① schemastery（Config 要用；宿主设置层要用**它自己那份**读 volatile 字段）
  let zMod = await fromHostTree('schemastery', log)
  if (!zMod) {
    try {
      zMod = await import('@deepseek-ai/schemastery')
      log('schemastery：宿主树里没有，用自己依赖里那份')
    } catch (e) {
      log(`⚠️ schemastery 彻底拿不到（${e?.code || ''} ${String(e?.message || '').slice(0, 120)}）， 这一份插件没有 Config（插件本体照常跑）`)
    }
  }
  const z = zMod?.default ?? zMod ?? null

  // ② dsh-tools 的 defineTool（拿不到就用本地等价实现）
  let dtMod = await fromHostTree('dsh-tools', log)
  if (!dtMod) {
    try {
      dtMod = await import('@deepseek-ai/dsh-tools')
      log('dsh-tools：宿主树里没有，用自己依赖里那份')
    } catch (e) {
      log(`dsh-tools 拿不到（${e?.code || ''}）， 用本地等价实现顶上`)
      dtMod = null
    }
  }
  const defineTool = dtMod?.defineTool || ((options) => localDefineTool(options, log))

  return { z, defineTool, notes }
}
