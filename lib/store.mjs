/**
 * lib/store.mjs，小 JSON 文件的读写（状态、令牌以外的本地记录）
 * ============================================================================
 * 为什么要单独抽出来：这类"读一下、改一点、写回去"的活最容易踩两个坑。
 *
 * 坑 ①：Windows 上用 PowerShell `Set-Content -Encoding UTF8` 写出来的文件**带 BOM**
 *   （EF BB BF），`JSON.parse` 遇到 BOM 直接抛 -> 读到的永远是"空配置"。
 *   表现极具欺骗性：文件内容肉眼完全正确，程序当它不存在。
 *   修法：读出来先剥 `\uFEFF` 再 parse。
 *
 * 坑 ②：直接 `writeFileSync` 覆盖，进程在这期间被杀 -> 半截 JSON -> 下次读不出来。
 *   修法：写临时文件再 rename（Windows 上 rename 目标存在会失败，先 rm 再 rename）。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync, renameSync, rmSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** 剥 UTF-8 BOM */
export function stripBom(text) {
  const s = String(text ?? '')
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}

/** 读 JSON；读不到 / 解析失败一律给 fallback，绝不抛 */
export function readJson(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(stripBom(readFileSync(file, 'utf8')))
  } catch { return fallback }
}

/** 原子写 JSON（尽量保证机器上只有完整的旧版本或完整的新版本） */
export function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  const body = JSON.stringify(value, null, 2)
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  writeFileSync(tmp, body, 'utf8')
  try {
    renameSync(tmp, file)
  } catch {
    // Windows：目标已存在时 renameSync 会 EPERM/EEXIST -> 先删再 rename
    try { rmSync(file, { force: true }) } catch { /* 删不掉就算了 */ }
    renameSync(tmp, file)
  }
  return file
}

/** 合并写：读现有对象、覆盖指定字段、写回 */
export function patchJson(file, patch) {
  const current = readJson(file, {})
  const next = { ...(current && typeof current === 'object' ? current : {}), ...(patch || {}) }
  writeJson(file, next)
  return next
}

/** 追加一行到文本日志；写失败不致命 */
export function appendLine(file, line) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${line}\n`, { encoding: 'utf8', flag: 'a' })
  } catch { /* 日志写不进去不能影响主流程 */ }
}

/** 本地时间 `YYYY-MM-DD HH:mm:ss` */
export function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ` +
    `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

/** 本地日期 `YYYY-MM-DD` */
export function dayKey(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`
}
