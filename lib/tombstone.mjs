/**
 * lib/tombstone.mjs，墓碑账本：区分「我删了」和「我还没见到」
 * ============================================================================
 * 双向同步的经典难题：本地没有某个文件，云盘上有，
 *   A) 是我在另一台机器删了它，云盘还没同步过来？
 *   B) 是云盘比本地新，我还没拉下来？
 * 两种情况的处理完全相反（跟着删 vs 拉下来），没法从"两边现状"推断，
 * 必须有一本本地账：删除时记一条墓碑，同步时用墓碑解释"缺席"。
 *
 * 账本结构（state.json 的 tombstones 字段）：
 *   { "<相对路径>": { deletedAt: <毫秒时间戳>, device: "<设备名>" } }
 *
 * 过期策略：墓碑保留 tombstoneDays 天（默认 30）。过期即清，过了这么久
 * 云端还没出现同名文件，就当作真的是删除（而不是防止"复活"）。
 * ============================================================================
 */
import { readJson, writeJson } from './store.mjs'
import { statePath } from './paths.mjs'

const DAY_MS = 24 * 60 * 60 * 1000

export function deviceName() {
  return process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown-device'
}

function load() {
  const state = readJson(statePath(), {})
  return state && typeof state.tombstones === 'object' && state.tombstones ? state.tombstones : {}
}

function save(map) {
  const state = readJson(statePath(), {})
  writeJson(statePath(), { ...state, tombstones: map })
}

/** 记一条墓碑（删除文件时调用） */
export function record(relPath, { now = Date.now() } = {}) {
  const map = load()
  map[String(relPath)] = { deletedAt: now, device: deviceName() }
  save(map)
  return map[String(relPath)]
}

/** 撤销墓碑（文件重新出现/恢复时调用） */
export function retract(relPath) {
  const map = load()
  if (String(relPath) in map) {
    delete map[String(relPath)]
    save(map)
    return true
  }
  return false
}

/** 查询：这个路径有没有未过期的墓碑 */
export function lookup(relPath, { tombstoneDays = 30 } = {}) {
  const map = load()
  const t = map[String(relPath)]
  if (!t || typeof t.deletedAt !== 'number') return null
  const ageDays = (Date.now() - t.deletedAt) / DAY_MS
  if (ageDays > tombstoneDays) return null // 过期视同无墓碑
  return { ...t, ageDays }
}

/** 清掉过期墓碑，返回清了几条（顺手整理，不强制调用） */
export function sweep({ tombstoneDays = 30 } = {}) {
  const map = load()
  const cutoff = Date.now() - tombstoneDays * DAY_MS
  let swept = 0
  for (const [k, t] of Object.entries(map)) {
    if (!t || typeof t.deletedAt !== 'number' || t.deletedAt < cutoff) {
      delete map[k]
      swept++
    }
  }
  if (swept) save(map)
  return swept
}

/** 全量读取（doctor / 面板显示用） */
export function all() {
  return load()
}
