/**
 * lib/synccheck.mjs，同步层自检（不联网、不需要令牌）
 * ============================================================================
 * CI 里跑这个代替真实的同步演练：验证同步范围能展开、本地清单非空、
 * 墓碑账本读写正常。真实同步需要联通云盘令牌，只能在真机上跑。
 *
 * 用法：node lib/synccheck.mjs
 * ============================================================================
 */
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { localTargets } from './sync.mjs'
import { DEFAULT_PERSONA_FILE } from './paths.mjs'
import { isMergeableText, merge3, fileHash, toLines } from './merge.mjs'
import * as tomb from './tombstone.mjs'

let failed = 0
const ok = (name, cond, extra = '') => {
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? `：${extra}` : ''}`)
  if (!cond) failed += 1
}

// 1. 同步范围能展开
// `sessions` / `memory` 只在目录真实存在时才进清单（见 sync.mjs 的 localTargets），
// CI runner 上本来就没有这两个目录，所以断言必须自带夹具，不能假设环境里有数据。
const realHome = process.env.DSH_HOME
const fixtureHome = join(tmpdir(), `dsh-cloud-drive-sync-targets-${Date.now()}`)
let targets = []
try {
  mkdirSync(join(fixtureHome, 'sessions'), { recursive: true })
  mkdirSync(join(fixtureHome, 'memory'), { recursive: true })
  process.env.DSH_HOME = fixtureHome
  targets = localTargets()
} finally {
  if (realHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = realHome
  try { rmSync(fixtureHome, { recursive: true, force: true }) } catch { /* 忽略 */ }
}
ok('同步范围非空', targets.length > 0, targets.map((t) => `${t.rel}:${t.kind}`).join(', '))
ok('人设文件在范围内', targets.some((t) => t.rel === DEFAULT_PERSONA_FILE))
ok('会话目录在范围内', targets.some((t) => t.rel === 'sessions' && t.kind === 'dir'))
ok('记忆库在范围内', targets.some((t) => t.rel === 'memory' && t.kind === 'dir'))
ok('目录不存在时不进清单', (() => {
  const emptyHome = join(tmpdir(), `dsh-cloud-drive-sync-empty-${Date.now()}`)
  mkdirSync(emptyHome, { recursive: true })
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = emptyHome
  try {
    const t = localTargets()
    return !t.some((x) => x.rel === 'sessions' || x.rel === 'memory')
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prev
    try { rmSync(emptyHome, { recursive: true, force: true }) } catch { /* 忽略 */ }
  }
})())

// 2. 合并语义抽查（与 merge.test.mjs 互补，这里只验最关键的两条）
const both = merge3('a\n', 'a\nx\n', 'a\ny\n')
ok('双方各自插入都保留', both.status === 'merged' && both.text === 'a\nx\ny\n', JSON.stringify(both.text))
const same = merge3('a\nb\n', 'a\nX\n', 'a\nY\n')
ok('同行异改判冲突', same.status === 'conflict' && same.conflicts === 1)

// 3. 可合并文本判定
ok('.md 可合并', isMergeableText('notes/a.md'))
ok('.jsonl 可合并', isMergeableText('sessions/x/session.v4.jsonl'))
ok('.zstd 不可合并', !isMergeableText('sessions/x/session.v4.jsonl.zstd'))

// 4. hash 与行切分稳定
ok('同内容同 hash', fileHash('abc') === fileHash('abc'))
ok('空串切成零行', toLines('').length === 0)

// 5. 墓碑账本可读写（用临时 home，不碰真实数据）
const fakeHome = join(tmpdir(), `dsh-cloud-drive-sync-synccheck-${Date.now()}`)
const prevHome = process.env.DSH_HOME
process.env.DSH_HOME = fakeHome
try {
  mkdirSync(join(fakeHome, 'cloud-drive-sync'), { recursive: true })
  tomb.record('sessions/x/session.v4.jsonl')
  const hit = tomb.lookup('sessions/x/session.v4.jsonl')
  ok('墓碑记上后能查到', Boolean(hit && hit.deletedAt), hit ? `device=${hit.device}` : '查不到')
  tomb.retract('sessions/x/session.v4.jsonl')
  ok('墓碑撤销后查不到', tomb.lookup('sessions/x/session.v4.jsonl') === null)
} finally {
  if (prevHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prevHome
  try { rmSync(fakeHome, { recursive: true, force: true }) } catch { /* 忽略 */ }
}

console.log(failed ? `\n❌ ${failed} 项失败` : '\n同步层自检通过')
process.exit(failed ? 1 : 0)
