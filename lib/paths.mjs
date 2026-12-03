/**
 * lib/paths.mjs，插件里**唯一**的路径来源
 * ============================================================================
 * 为什么要有这个文件：
 *   路径写死在代码里，换台机器（尤其是 Windows）就会**静默**挂掉，
 *   报一个莫名其妙的 ENOENT，排查成本极高。把所有路径收在一处，
 *   平台差异只在这一层处理。
 *
 * 规矩（写死，别再破）：
 *   ① DSH 家目录只认 `DSH_HOME`，其次 `~/.dsh`。**不猜盘符、不猜用户名**。
 *   ② 插件数据目录从本文件位置推出来（<包根>/lib/../../ = 包根，但数据**不写包内**）。
 *      所有可变数据（令牌、日志、状态）一律落在 `<DSH_HOME>/cloud-drive-sync/` 下 ，
 *      插件装进 node_modules 后包目录可能只读，升级还会被覆盖。
 *   ③ 每一处需要路径的地方都调用这里的函数，别在别处拼字符串。
 * ============================================================================
 */
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const HERE = dirname(fileURLToPath(import.meta.url))

/** 插件包根目录（lib/ 的上一层） */
export function pluginDir() {
  return resolve(HERE, '..')
}

/**
 * DSH 家目录。顺序：`DSH_HOME` → `~/.dsh`。
 * 只解析，不创建，有些调用方只是想知道在哪。
 */
export function dshHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  if (fromEnv) return resolve(fromEnv)
  return join(homedir(), '.dsh')
}

/**
 * 插件自己的数据目录，令牌、日志、状态都放这里。
 * 默认 `<DSH_HOME>/cloud-drive-sync/`；可用 `WOPAN_HOME` 覆盖（测试/多实例用）。
 *
 * 0.5.0 改名前叫 `<DSH_HOME>/wopan-sync/`。改名后如果新目录还不存在、
 * 旧目录存在，就继续用旧目录，用户已经登录的令牌不会因为改个名字就丢。
 * 旧目录里已经有数据后，用户手动把目录改名过去，下次就会切到新目录。
 */
export function homeDir({ create = true } = {}) {
  const fromEnv = String(process.env.WOPAN_HOME || '').trim()
  const dir = resolve(fromEnv || join(dshHome(), 'cloud-drive-sync'))
  const legacy = resolve(fromEnv || join(dshHome(), 'wopan-sync'))
  let target = dir
  // 只在「新目录不存在 + 旧目录存在 + 没被环境变量钉死」时回退
  if (!fromEnv && !existsSync(dir) && existsSync(legacy)) target = legacy
  // ⚠️ mkdir 失败**不能抛**：这个函数会被日志、诊断、状态查询到处调用，
  //    一处 EPERM 就把整条插件带崩（实测：`~/.dsh` 建不了时插件直接不激活）。
  //    目录建不出来就让后续的读写各自失败、各自兜，插件本体照常活着。
  if (create) {
    try { mkdirSync(target, { recursive: true }) } catch { /* 建不出来就算了，反正下面读写会各自兜 */ }
  }
  return target
}

/**
 * 令牌文件路径。
 * `WOPAN_TOKENS_PATH` 同样支持，优先级最高。
 */
export function tokensPath() {
  const fromEnv = String(process.env.WOPAN_TOKENS_PATH || '').trim()
  if (fromEnv) return resolve(fromEnv)
  return join(homeDir(), 'tokens.json')
}

/** 备份日志 */
export function logPath() {
  return join(homeDir(), 'backup.log')
}

/** 运行状态（上次备份结果、下次计划时间等） */
export function statePath() {
  return join(homeDir(), 'state.json')
}

/** DSH 会话目录（备份源） */
export function sessionsDir() {
  return join(dshHome(), 'sessions')
}

/**
 * DSH 人设文档（备份源）。
 *
 * DSH 本身不规定人设文件叫什么，各家用法不一样，所以这里不写死名字：
 * 默认 `persona.md`，可以用设置项 `personaFile` 或 `DSH_PERSONA_FILE` 改成自己的文件名。
 * 传相对路径时按 DSH 家目录解析。
 */
export const DEFAULT_PERSONA_FILE = 'persona.md'

export function personaPath(name) {
  const fromEnv = String(process.env.DSH_PERSONA_FILE || '').trim()
  const raw = String(name || fromEnv || DEFAULT_PERSONA_FILE).trim() || DEFAULT_PERSONA_FILE
  return join(dshHome(), raw)
}

/** 某个 profile 的 cordis.patch.yml */
export function profilePatchPath(profile) {
  return join(dshHome(), 'profiles', String(profile), 'cordis.patch.yml')
}

/** DSH 主配置 */
export function dshConfigPath() {
  return join(dshHome(), 'config.json')
}
