/**
 * lib/merge.mjs，文本按行三方合并（0.4.0 同步引擎的核心）
 * ============================================================================
 * 双向同步最怕两台机器同时改同一个文件。对 Markdown / JSON / JSONL 这类
 * 文本文件，先试自动合并，合并不掉再落 .conflict 让人挑。
 *
 * 三方合并 = base（上次同步时的共同祖先）+ ours（本地）+ theirs（云端）。
 * 算法用最朴素的「按行 diff + 三方表决」，不引入依赖：
 *
 *   每一行相对 base 有三种状态：不变 / 改了 / 删了。
 *   - 只有一边动了：听一边的（含删除）。
 *   - 两边动了同一行且内容相同：无冲突。
 *   - 两边动了同一行且内容不同：冲突行，记录双方版本。
 *
 * JSONL（会话记录）是追加型文件，两边各自追加各自的行，在三方模型里
 * 等价于「两边都在文件尾部插入了不同的新行」，自动合并的甜点区，
 * 正因为是按行处理而不是按字节，这类文件几乎永远不出冲突。
 * ============================================================================
 */
import { createHash } from 'node:crypto'

/** 文件内容 → 行数组（统一去掉结尾空行的差异，\r\n 归一成 \n） */
export function toLines(text) {
  const s = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  if (s === '') return [] // 空文件 = 无行。不这么判的话 [''] 会把空文件当成"有一个空行"
  return s.split('\n')
}

/** 行数组 → 文件内容（统一 \n 结尾；空数组给空串） */
export function fromLines(lines) {
  return lines.join('\n')
}

export function fileHash(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/**
 * 两个序列的 LCS diff：返回 [{op:'same'|'del', aIdx}|{op:'add', bIdx}, ...]
 * 经典 O(N*M) DP；同步的文件最大也就几 MB（会话 jsonl），可接受。
 * 不用现成 diff 库的原因：零依赖是这个插件的硬约束（CI 无 npm install）。
 */
function diffLines(a, b) {
  const n = a.length, m = b.length
  // DP 表从后往前滚，省一维；规模大时退化成"整文件替换"也不会错，只是不优雅
  const dp = new Array((n + 1) * (m + 1)).fill(0)
  const at = (i, j) => i * (m + 1) + j
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] = a[i] === b[j] ? dp[at(i + 1, j + 1)] + 1 : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)])
    }
  }
  const ops = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ op: 'same', aIdx: i, bIdx: j }); i++; j++ }
    else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) { ops.push({ op: 'del', aIdx: i }); i++ }
    else { ops.push({ op: 'add', bIdx: j }); j++ }
  }
  while (i < n) { ops.push({ op: 'del', aIdx: i }); i++ }
  while (j < m) { ops.push({ op: 'add', bIdx: j }); j++ }
  return ops
}

/**
 * 三方合并。
 * @param {string} baseText  上次同步时的内容（三方共同祖先）
 * @param {string} oursText  本地当前内容
 * @param {string} theirsText 云端当前内容
 * @returns {{ status:'merged'|'ours'|'theirs'|'conflict', text:string, conflicts:number }}
 *   - merged：自动合并成功，text 是合并结果
 *   - ours/theirs：一边完全没动，直接取另一边
 *   - conflict：自动合并失败，text 是"ours 原样"，冲突段落单独给出
 */
export function merge3(baseText, oursText, theirsText) {
  const base = toLines(baseText), ours = toLines(oursText), theirs = toLines(theirsText)

  // 快路径 ①：一方与 base 相同 → 整个文件取另一方
  if (fileHash(oursText) === fileHash(baseText)) {
    return { status: fileHash(theirsText) === fileHash(baseText) ? 'merged' : 'theirs', text: theirsText, conflicts: 0 }
  }
  if (fileHash(theirsText) === fileHash(baseText)) return { status: 'ours', text: oursText, conflicts: 0 }
  // 快路径 ②：两边内容已经一样 → 不用合
  if (fileHash(oursText) === fileHash(theirsText)) return { status: 'merged', text: oursText, conflicts: 0 }

  // 通用路径：对 ours、theirs 各自相对 base 做 diff，然后逐段表决
  const oursOps = diffLines(base, ours)
  const theirsOps = diffLines(base, theirs)

  // 把 base 行号映射成「这行在 ours/theirs 里变成了什么」
  // map.get(baseIdx) = { ours: 值|undefined(deleted)|null(没动), theirs: ... }
  const change = new Map()
  // 上面的 add 分支写得太绕，重写一版直白的：插入行按 (anchor, side) 归组
  change.clear()
  const collect = (ops, side, arr) => {
    let cursor = 0
    const groups = new Map() // anchor -> [插入的行]
    for (const o of ops) {
      if (o.op === 'same') { cursor = o.aIdx + 1; continue }
      if (o.op === 'del') {
        const rec = change.get(o.aIdx) || {}
        rec[side] = undefined
        change.set(o.aIdx, rec)
        cursor = o.aIdx + 1
      } else {
        const anchor = cursor - 1
        if (!groups.has(anchor)) groups.set(anchor, [])
        groups.get(anchor).push(arr[o.bIdx])
      }
    }
    for (const [anchor, lines] of groups) {
      const rec = change.get(anchor) || {}
      rec[side + 'Add'] = lines
      change.set(anchor, rec)
    }
  }
  collect(oursOps, 'ours', ours)
  collect(theirsOps, 'theirs', theirs)

  // 表决输出
  const hasAdd = (rec) => Boolean((rec && (rec.oursAdd || rec.theirsAdd)))
  const out = []
  let conflicts = 0
  const conflicted = [] // 冲突段描述，给面板显示

  // 文件头插入（anchor = -1）
  const headRec = change.get(-1) || {}
  const headOurs = headRec.oursAdd || [], headTheirs = headRec.theirsAdd || []
  if (headOurs.length && headTheirs.length && headOurs.join('\n') !== headTheirs.join('\n')) {
    // 两边都在文件开头插入不同内容：保守都保留（ours 在前），标记冲突让人复核。
    // 注意 base=['']（空文件）时这也是「两边各自新建」的唯一形态，
    // 不能只留一边，那等于把另一台设备的记录删了。
    conflicts++
    conflicted.push({ at: '文件开头', ours: headOurs, theirs: headTheirs, bothKept: true })
    out.push(...headOurs, ...headTheirs)
  } else {
    out.push(...headOurs, ...headTheirs)
  }

  for (let bi = 0; bi < base.length; bi++) {
    const rec = change.get(bi) || {}
    // 「替换对」归一：diff 对『改一行』输出 del+add（同锚点同侧）。
    // 若该行被删且同一侧挂着 Add 组，把它降级成普通修改：行值 = Add 组 join。
    for (const side of ['ours', 'theirs']) {
      if (side in rec && rec[side] === undefined && Array.isArray(rec[side + 'Add']) && rec[side + 'Add'].length) {
        rec[side] = rec[side + 'Add'].join('\n')
        delete rec[side + 'Add']
      }
    }
    // ⚠️ 判「删」必须用 'ours' in rec，不能用 rec.ours === undefined：
    // change.get() 拿不到记录时兜底的 {} 上取 ours 也是 undefined，
    // 那样每行都会被误判成"两边都删了"，整个文件直接蒸发。
    const oursDel = 'ours' in rec && rec.ours === undefined
    const theirsDel = 'theirs' in rec && rec.theirs === undefined
    const oursSame = !('ours' in rec), theirsSame = !('theirs' in rec)
    const oursNew = oursSame ? base[bi] : rec.ours
    const theirsNew = theirsSame ? base[bi] : rec.theirs

    if (oursDel && theirsDel && !hasAdd(rec)) continue // 纯两边都删 → 删
    if (oursDel && theirsDel) { /* 两边都在 0 行处替换：Add 组照常输出，行本身删 */ }
    if (oursDel || theirsDel) {
      // 一边删一边改 → 冲突（经典的 delete/edit conflict）
      const edited = oursDel ? theirsNew : oursNew
      const pureDelete = edited === base[bi] || edited === undefined
      if (pureDelete && !hasAdd(rec)) continue // 纯删除（没改、没插入）
      conflicts++
      conflicted.push({ at: `第 ${bi + 1} 行`, deletedBy: oursDel ? 'ours' : 'theirs', kept: edited })
      out.push(edited) // 保守：留下被改的版本，让人挑，而不是悄悄删
      continue
    }
    if (oursNew === theirsNew) { out.push(oursNew); }
    else if (oursSame) { out.push(theirsNew); }
    else if (theirsSame) { out.push(oursNew); }
    else {
      // 同一锚点两边各自插入/修改出不同内容：修改（单行值不同）是真冲突；
      // 纯插入（双方都带 Add 组且行本身被归一成 Add 内容）按 JSONL 语义
      // 两条都保留（ours 在前），不算冲突，会话记录场景两条都该留下。
      const bothInserts = Array.isArray(rec.oursAdd) && rec.oursAdd.length > 0
        && Array.isArray(rec.theirsAdd) && rec.theirsAdd.length > 0
        && !oursDel && !theirsDel
      if (!bothInserts) {
        conflicts++
        conflicted.push({ at: `第 ${bi + 1} 行`, ours: [oursNew], theirs: [theirsNew] })
        out.push(oursNew) // 冲突时保留 ours 为准，theirs 进 conflict 记录
      }
      // bothInserts：两条都保留（后面「这行后面的插入」会各自 push oAdd/tAdd）
    }

    // 这行后面的插入
    const after = change.get(bi) || {}
    const oAdd = after.oursAdd, tAdd = after.theirsAdd
    if (oAdd && tAdd) {
      if (oAdd.join('\n') === tAdd.join('\n')) { out.push(...oAdd) }
      else { out.push(...oAdd, ...tAdd); conflicted.push({ at: `第 ${bi + 1} 行后`, ours: oAdd, theirs: tAdd, bothKept: true }) } // 双方各自插入：都保留（JSONL 语义），标记 bothKept 供面板提示，不算冲突
    } else if (oAdd) out.push(...oAdd)
    else if (tAdd) out.push(...tAdd)
  }

  // （base 为空时两边的追加全挂在 anchor=-1，由上面的文件头分支统一输出，
  //   这里不再重复处理，之前在这里再 push 一次是重复输出的来源。）

  if (conflicts === 0) return { status: 'merged', text: fromLines(out), conflicts: 0 }
  return { status: 'conflict', text: fromLines(out), conflicts, detail: conflicted }
}

/**
 * 判断一个文件名是否值得做文本合并（其余二进制/大文件走整文件替换策略）
 */
export function isMergeableText(name) {
  return /\.(md|txt|json|jsonl|ya?ml|csv|log)$/i.test(String(name || ''))
}
