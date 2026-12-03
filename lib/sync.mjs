/**
 * lib/sync.mjs：双向同步引擎
 * ============================================================================
 * 语义：本地 <DSH home> 的记忆层 ⇄ 云盘 <rootDir>/sync/ 下的镜像目录。
 * 三方合并需要的 base 来自**远端的 manifest.json**（每台设备同步完成后把
 * 各文件 hash 写回远端），所以任何一台设备首次接入时：
 *   - 远端已有 manifest → 它就是 base，正常走三方；
 *   - 远端没有 manifest → 首次同步，把本地现状上传建立基线。
 *
 * 每个文件的决策表（localHash / remoteHash / baseHash 三方）：
 *   local == base && remote != base  → 云端新 → 下载覆盖本地
 *   remote == base && local != base  → 本地新 → 上传覆盖云端
 *   local == remote（都 != base）     → 两边一致 → 只更新 base
 *   三方全不同                       → 文本走 merge3；非文本落 .conflict 两份
 *   本地缺 + 云端有 + 本地墓碑在期   → 本地删过 → 删云端（墓碑清）
 *   本地缺 + 云端有 + 无墓碑         → 云端新文件 → 下载
 *   云端缺 + 本地有 + 云端墓碑在期   → 云端删过 → 删本地（清云端墓碑）
 *   云端缺 + 本地有 + 无云端墓碑     → 本地新文件 → 上传
 *
 * 墓碑是**双向**的：本地墓碑在 state.json（tombstone.mjs），云端墓碑记在
 * 远端 manifest 的 tombstones 字段，两台设备各记各的删除意图。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileHash, merge3, isMergeableText } from './merge.mjs'
import * as tomb from './tombstone.mjs'
import { readJson, writeJson } from './store.mjs'
import { dshHome, DEFAULT_PERSONA_FILE } from './paths.mjs'

const SYNC_DIR = 'sync'
const MANIFEST_NAME = 'manifest.json'

// ---------------------------------------------------------------------------
// 同步范围：相对 DSH home 的目标清单
// ---------------------------------------------------------------------------

/**
 * 返回 [{ rel, kind }]，rel 使用 '/' 分隔（跨平台一致）。
 * kind: 'file' 单文件 | 'dir' 整目录（递归展开成单文件条目）。
 */
/** 人设文件的相对路径（统一 '/' 分隔）；调用方给了就用，没给用默认名 */
function personaRel(personaFile) {
  const raw = String(personaFile || process.env.DSH_PERSONA_FILE || DEFAULT_PERSONA_FILE).trim()
  const name = raw ? raw.replace(/\\/g, '/').replace(/^\/+/, '') : DEFAULT_PERSONA_FILE
  return name || DEFAULT_PERSONA_FILE
}

export function localTargets(personaFile) {
  const home = dshHome()
  const targets = []
  // 人设文件：文件名由调用方给（默认见 paths.mjs 的 DEFAULT_PERSONA_FILE）
  targets.push({ rel: personaRel(personaFile), kind: 'file' })
  // 会话目录整体
  const sess = join(home, 'sessions')
  if (existsSync(sess)) targets.push({ rel: 'sessions', kind: 'dir' })
  // 长期记忆库（remember/recall 落盘位置；存在才同步）
  if (existsSync(join(home, 'memory'))) targets.push({ rel: 'memory', kind: 'dir' })
  return targets
}

/** 展开 kind:'dir' 成具体文件清单（仍以 '/' 相对路径表示），跳过临时文件 */
function expandTargets(targets) {
  const home = dshHome()
  const files = []
  for (const t of targets) {
    const abs = join(home, ...t.rel.split('/'))
    if (t.kind === 'file') {
      files.push({ rel: t.rel, kind: 'file' })
      continue
    }
    if (!existsSync(abs)) continue
    const walk = (dir) => {
      let entries = []
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const childAbs = join(dir, e.name)
        if (e.isDirectory()) { walk(childAbs); continue }
        if (!e.isFile()) continue
        if (e.name.endsWith('.tmp') || e.name.endsWith('.lock') || e.name.startsWith('~')) continue
        const rel = relative(home, childAbs).split(sep).join('/')
        files.push({ rel, kind: 'file' })
      }
    }
    walk(abs)
  }
  return files
}

// ---------------------------------------------------------------------------
// 远端路径与目录（复用 backup.mjs 验证过的 findDirId/ensureDir 语义）
// ---------------------------------------------------------------------------

async function findDirId(client, parentId, name) {
  for (let page = 0; page < 20; page += 1) {
    const res = await client.list(String(parentId), page, 100)
    const files = (res && Array.isArray(res.files) && res.files) || []
    const hit = files.find((f) => f && String(f.name) === name && String(f.type) === '0')
    if (hit) return String(hit.id)
    if (files.length < 100) return ''
  }
  return ''
}

async function ensureDir(client, parentId, name, log) {
  const existing = await findDirId(client, parentId, name)
  if (existing) return existing
  log(`创建远端目录 ${name}`)
  const created = await client.mkdir(String(parentId), name)
  const id = typeof created === 'string' ? created
    : created && created.directoryId !== undefined ? String(created.directoryId) : ''
  if (!id) throw new Error(`无法定位/创建目录 ${name}`)
  return id
}


/**
 * 沿 rel 的目录链走到目标文件所在目录，返回 [目录链上各段 id, 文件名]。
 * dirsCache 记录 "syncId" / "dirId/seg" -> id，避免每文件重复 list。
 * create=true 时逐段 ensureDir。
 */
async function resolveDirPath(client, syncDirId, rel, dirsCache, create, log) {
  const parts = rel.split('/')
  const segs = parts.slice(0, -1) // 最后一段是文件名
  let cur = String(syncDirId)
  const chain = []
  for (const seg of segs) {
    const key = `${cur}/${seg}`
    if (dirsCache.has(key)) { chain.push(dirsCache.get(key)); cur = dirsCache.get(key); continue }
    const id = create ? await ensureDir(client, cur, seg, log) : await findDirId(client, cur, seg)
    if (!id) return null
    dirsCache.set(key, id)
    chain.push(id)
    cur = id
  }
  return { dirId: cur, chain, fileName: parts[parts.length - 1] }
}

/** 云端 sync 树里找 rel 文件：逐段走目录，最后一段按文件名匹配（分页 list）。 */
async function findRemoteFile(client, syncDirId, rel, dirsCache) {
  const r = await resolveDirPath(client, syncDirId, rel, dirsCache, false, () => {})
  if (!r) return ''
  const parent = r.chain.length ? r.chain[r.chain.length - 1] : String(syncDirId)
  for (let page = 0; page < 20; page += 1) {
    const res = await client.list(parent, page, 100)
    const files = (res && Array.isArray(res.files) && res.files) || []
    const hit = files.find((f) => f && f.name === r.fileName && String(f.type) !== '0')
    if (hit) return String(hit.id)
    if (files.length < 100) return ''
  }
  return ''
}

/** 上传本地文件到 sync/<rel>（自动建目录链；先删远端旧文件防同名副本）。 */
async function uploadToRel(client, syncDirId, home, rel, dirsCache, log) {
  const r = await resolveDirPath(client, syncDirId, rel, dirsCache, true, log)
  const oldId = await findRemoteFile(client, syncDirId, rel, dirsCache)
  if (oldId) { try { await client.deleteFiles([], [oldId]) } catch { /* 删不掉就让云端留旧版 */ } }
  return client.uploadFile(join(home, ...rel.split('/')), String(r.dirId), r.fileName)
}

/** 下载 sync/<rel> 的内容（同时算 hash 供 manifest 用）。 */
async function downloadFromRel(client, syncDirId, fileId, rel, forHash) {
  const buf = await downloadFile(client, fileId, rel.split('/').pop())
  return forHash ? { buf, hash: fileHash(buf) } : buf
}

/**
 * 远端 sync/ 目录树 → { '<rel>': { id, hash?, size } }
 * 逐目录 list 分页；文件 hash 云端不提供，这里只记 id/size。
 */
async function scanRemote(client, rootId, log) {
  const map = {} // rel -> { id, dir?:true, size }
  const walk = async (dirId, prefix) => {
    for (let page = 0; page < 20; page += 1) {
      const res = await client.list(String(dirId), page, 100)
      const files = (res && Array.isArray(res.files) && res.files) || []
      for (const f of files) {
        if (!f || !f.name) continue
        const rel = prefix ? `${prefix}/${f.name}` : f.name
        if (String(f.type) === '0') {
          map[rel] = { id: String(f.id), dir: true }
          await walk(String(f.id), rel)
        } else {
          map[rel] = { id: String(f.id), size: Number(f.size) || 0 }
        }
      }
      if (files.length < 100) break
    }
  }
  await walk(rootId, '')
  log(`远端 sync/ 扫描完成：${Object.keys(map).length} 项`)
  return map
}

/** 从云端下载文件内容（走 downloadUrl + fetch） */
async function downloadFile(client, fileId, name) {
  const urlRes = await client.downloadUrl(String(fileId), name)
  const url = typeof urlRes === 'string' ? urlRes : urlRes && (urlRes.url || urlRes.downloadUrl)
  if (!url) throw new Error(`拿不到下载直链：${name}`)
  const resp = await fetch(url)
  if (!resp.ok) throw new Error(`下载失败 HTTP ${resp.status}：${name}`)
  return Buffer.from(await resp.arrayBuffer())
}

// ---------------------------------------------------------------------------
// manifest（base 记录 + 云端墓碑）
// ---------------------------------------------------------------------------

async function loadManifest(client, syncDirId) {
  const hit = await findDirId(client, syncDirId, MANIFEST_NAME)
  if (!hit) return { files: {}, tombstones: {}, first: true }
  const buf = await downloadFile(client, hit, MANIFEST_NAME)
  try {
    const obj = JSON.parse(buf.toString('utf8'))
    return {
      fileId: hit,
      files: (obj && obj.files) || {},
      tombstones: (obj && obj.tombstones) || {},
      first: false,
    }
  } catch {
    return { fileId: hit, files: {}, tombstones: {}, first: true }
  }
}

async function saveManifest(client, syncDirId, manifest, tmpDir) {
  const body = JSON.stringify({
    savedAt: new Date().toISOString(),
    device: tomb.deviceName(),
    files: manifest.files,
    tombstones: manifest.tombstones,
  }, null, 2)
  // uploadFile 需要一个真实本地文件，写临时再传。
  // ⚠️ 别用 home 目录：~/.dsh 下本进程通常没有写权限（EPERM 实测），
  // 系统临时目录永远可写。
  const { tmpdir } = await import('node:os')
  const tmp = join(tmpdir(), `dsh-cloud-drive-sync-manifest-${Date.now()}-${process.pid}.json`)
  writeFileSync(tmp, body, 'utf8')
  try {
    const oldId = manifest.fileId
    if (oldId) {
      try { await client.deleteFiles([], [String(oldId)]) } catch { /* 删不掉就留重复 */ }
    }
    await client.uploadFile(tmp, String(syncDirId), MANIFEST_NAME)
  } finally {
    try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
  }
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

/**
 * 跑一轮双向同步。
 * @param {object} opts { client, rootDir, log, dryRun, tombstoneDays }
 * @returns {{ok, exit_code, actions:[{rel, action, note?}], conflicts:[...], stats}}
 *   action ∈ upload | download | merge-上传 | merge-下载 | delete-local |
 *            delete-remote | conflict | unchanged | skip
 */
export async function runSync(opts = {}) {
  const client = opts.client
  if (!client || typeof client.list !== 'function') {
    return { ok: false, exit_code: 2, error: '未登录', actions: [], conflicts: [], stats: {} }
  }
  const log = typeof opts.log === 'function' ? opts.log : () => {}
  const dryRun = Boolean(opts.dryRun)
  const tombstoneDays = Number(opts.tombstoneDays) || 30
  const home = dshHome()
  const actions = []
  const conflicts = []
  const act = (rel, action, note) => { actions.push({ rel, action, ...(note ? { note } : {}) }); log(`${action.padEnd(14)} ${rel}${note ? `  (${note})` : ''}`) }

  // ① 定位/创建远端 sync/ 目录
  const LIST_ROOT_ID = '0'
  const rootId = await ensureDir(client, LIST_ROOT_ID, opts.rootDir || 'dsh-backup', log)
  const syncDirId = await ensureDir(client, rootId, SYNC_DIR, log)

  // ② 远端现状 + manifest(base)
  const remote = await scanRemote(client, syncDirId, log)
  const manifest = await loadManifest(client, syncDirId)
  const baseFiles = manifest.files // rel -> hash
  const remoteTomb = manifest.tombstones // rel -> { deletedAt, device }
  const nextManifest = { files: { ...baseFiles }, tombstones: { ...remoteTomb } }
  let manifestDirty = false

  // ③ 本地清单
  const localList = expandTargets(localTargets(opts.personaFile))
  const localSet = new Set(localList.map((f) => f.rel))
  const localHash = {} // rel -> hash（有文件才记）
  for (const f of localList) {
    try {
      localHash[f.rel] = fileHash(readFileSync(join(home, ...f.rel.split('/'))))
    } catch { /* 读不了按缺失处理 */ }
  }

  // ④ 决策：以「本地 ∪ 云端」的并集逐个文件处理
  // 目录链缓存：'curDirId/seg' -> dirId，避免每文件重复 list
  const dirsCache = new Map()
  const allRels = [...new Set([...localSet, ...Object.keys(remote).filter((r) => !remote[r].dir && r !== MANIFEST_NAME)])]
  for (const rel of allRels) {
    const lHash = localHash[rel]
    const rEntry = remote[rel]
    const rId = rEntry && !rEntry.dir ? rEntry.id : ''
    const bHash = baseFiles[rel]
    const localTomb = tomb.lookup(rel, { tombstoneDays })
    const remoteTombEntry = remoteTomb[rel]
    const remoteTombFresh = remoteTombEntry && (Date.now() - Number(remoteTombEntry.deletedAt || 0)) < tombstoneDays * 86400000

    // 云端文件内容 hash（需要时才下载算，懒加载缓存）
    let rHash = null
    let rHashLoaded = false
    const loadRHash = async () => {
      if (!rHashLoaded) {
        rHashLoaded = true
        if (rId) {
          try { rHash = (await downloadFromRel(client, syncDirId, rId, rel, true)).hash }
          catch (e) { log(`⚠️ 云端读取失败 ${rel}：${e.message}`); rHash = undefined }
        }
      }
      return rHash
    }

    // ---- 双缺（不该出现在并集里，保险）----
    if (!lHash && !rId) continue

    // ---- 本地缺，云端有 ----
    if (!lHash && rId) {
      if (localTomb) {
        // 本地删过 → 把删除传播到云端
        if (!dryRun) {
          try { await client.deleteFiles([], [String(rId)]) } catch (e) { act(rel, 'skip', `删云端失败：${e.message}`); continue }
          tomb.retract(rel)
        }
        removeShadow(home, rel)
        act(rel, 'delete-remote', `本地墓碑 ${localTomb.device}`)
        delete nextManifest.files[rel]
        manifestDirty = true
      } else {
        // 云端新文件 → 下载
        if (!dryRun) {
          const { buf } = await downloadFromRel(client, syncDirId, rId, rel, true)
          const abs = join(home, ...rel.split('/'))
          mkdirSync(dirname(abs), { recursive: true })
          writeFileSync(abs, buf)
        }
        writeShadow(home, rel, buf)
        act(rel, 'download')
        nextManifest.files[rel] = await loadRHash()
        manifestDirty = true
      }
      continue
    }

    // ---- 本地有，云端缺 ----
    if (lHash && !rId) {
      if (remoteTombFresh) {
        // 云端（另一台设备）删过 → 跟删本地
        if (!dryRun) { try { rmSync(join(home, ...rel.split('/')), { force: true }) } catch { /* 忽略 */ } }
        removeShadow(home, rel)
        act(rel, 'delete-local', `云端墓碑 ${remoteTombEntry.device || '?'}`)
        delete nextManifest.files[rel]
        delete nextManifest.tombstones[rel]
        manifestDirty = true
      } else {
        // 本地新文件 → 上传
        if (!dryRun) await uploadToRel(client, syncDirId, home, rel, dirsCache, log)
        writeShadow(home, rel, await (async () => readFileSync(join(home, ...rel.split('/'))))())
        act(rel, 'upload', '云端缺失')
        nextManifest.files[rel] = lHash
        manifestDirty = true
      }
      continue
    }

    // ---- 两边都有：三方决策 ----
    const rv = await loadRHash()
    if (rv === undefined) { act(rel, 'skip', '云端读取失败'); continue }
    if (lHash === rv) {
      if (lHash !== bHash) { nextManifest.files[rel] = lHash; manifestDirty = true } // 只更新 base
      continue // unchanged，不进 actions（避免刷屏）
    }
    if (lHash === bHash) {
      // 云端新 → 下载
      if (!dryRun) {
        const { buf } = await downloadFromRel(client, syncDirId, rId, rel, true)
        writeFileSync(join(home, ...rel.split('/')), buf)
      }
      writeShadow(home, rel, buf)
      act(rel, 'download', '云端较新')
      nextManifest.files[rel] = rv
      manifestDirty = true
      continue
    }
    if (rv === bHash) {
      // 本地新 → 上传
      if (!dryRun) await uploadToRel(client, syncDirId, home, rel, dirsCache, log)
      writeShadow(home, rel, await (async () => readFileSync(join(home, ...rel.split('/'))))())
      act(rel, 'upload', '本地较新')
      nextManifest.files[rel] = lHash
      manifestDirty = true
      continue
    }
    // 三方全不同
    if (isMergeableText(rel)) {
      const baseText = readShadowText(home, rel)
      const oursText = readFileSync(join(home, ...rel.split('/')), 'utf8')
      const { buf: theirsBuf } = await downloadFromRel(client, syncDirId, rId, rel, true)
      const theirsText = theirsBuf.toString('utf8')
      const m = merge3(baseText, oursText, theirsText)
      if (m.status === 'conflict') {
        // 落 .conflict 双份 + 本地保留 ours，云端不上传（等人工裁决）
        if (!dryRun) {
          const abs = join(home, ...rel.split('/'))
          writeFileSync(`${abs}.conflict-ours`, oursText, 'utf8')
          writeFileSync(`${abs}.conflict-theirs`, theirsText, 'utf8')
          // ours 已在本地；把 ours 传上去，让云端至少保住本地这一侧的现状
          await client.uploadFile(abs, String(syncDirId), rel.split('/').pop())
        }
        writeShadow(home, rel, Buffer.from(oursText, 'utf8'))
        conflicts.push({ rel, conflicts: m.conflicts, detail: m.detail })
        act(rel, 'conflict', `${m.conflicts} 处，已留 .conflict 两份`)
        nextManifest.files[rel] = fileHash(oursText)
        manifestDirty = true
      } else {
        // merged / ours / theirs：把合并结果写本地 + 传云端
        if (!dryRun) {
          const abs = join(home, ...rel.split('/'))
          writeFileSync(abs, m.text, 'utf8')
          await client.uploadFile(abs, String(syncDirId), rel.split('/').pop())
        }
        writeShadow(home, rel, Buffer.from(m.text, 'utf8'))
        act(rel, 'merge', m.status === 'merged' ? '自动合并' : `取${m.status === 'ours' ? '本地' : '云端'}`)
        nextManifest.files[rel] = fileHash(m.text)
        manifestDirty = true
      }
      continue
    }
    // 非文本且三方全不同：整文件策略，新者胜（比较 stat mtime 不可靠：云端没有可靠 mtime，
    // 折衷：本地文件 24h 内改过 → 本地赢；否则云端赢。记录决策理由。
    let localMtime = 0
    try { localMtime = statSync(join(home, ...rel.split('/'))).mtimeMs } catch { /* 忽略 */ }
    if (Date.now() - localMtime < 86400000) {
      if (!dryRun) await uploadToRel(client, syncDirId, home, rel, dirsCache, log)
      writeShadow(home, rel, await (async () => readFileSync(join(home, ...rel.split('/'))))())
      act(rel, 'upload', '二进制冲突，本地 24h 内改过 → 本地胜')
      nextManifest.files[rel] = lHash
    } else {
      if (!dryRun) { const { buf } = await downloadFromRel(client, syncDirId, rId, rel, true); writeFileSync(join(home, ...rel.split('/')), buf) }
      writeShadow(home, rel, buf)
      act(rel, 'download', '二进制冲突，本地 24h 内没改 → 云端胜')
      nextManifest.files[rel] = rv
    }
    manifestDirty = true
  }

  // ⑤ 本地墓碑传播：本地删过且云端也没有 → 清墓碑（两边都消失了）
  for (const rel of Object.keys(tomb.all())) {
    if (!localSet.has(rel) && !remote[rel] && !nextManifest.files[rel]) tomb.retract(rel)
  }

  // ⑥ 写回 manifest
  if (!dryRun && manifestDirty) await saveManifest(client, syncDirId, { ...nextManifest, fileId: manifest.fileId }, home)

  const stats = {
    uploads: actions.filter((a) => a.action === 'upload').length,
    downloads: actions.filter((a) => a.action === 'download').length,
    merges: actions.filter((a) => a.action === 'merge').length,
    conflicts: conflicts.length,
    deletes_local: actions.filter((a) => a.action === 'delete-local').length,
    deletes_remote: actions.filter((a) => a.action === 'delete-remote').length,
    dry_run: dryRun,
  }
  return { ok: true, exit_code: 0, actions, conflicts, stats }
}

// ---------------------------------------------------------------------------
// 影子 base：上次同步成功后各文件的本地快照，存在 home/.cloud-drive-sync-base/<rel>
// 三方合并的 base 用它；没有影子（首次）时退化为空 base。
// ---------------------------------------------------------------------------

function shadowPath(home, rel) { return join(home, '.cloud-drive-sync-base', ...rel.split('/')) }

function readShadowText(home, rel) {
  try { return readFileSync(shadowPath(home, rel), 'utf8') } catch { return '' }
}

function writeShadow(home, rel, buf) {
  try {
    const abs = shadowPath(home, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, buf)
  } catch { /* 影子写失败不影响主流程 */ }
}

function removeShadow(home, rel) {
  try { rmSync(shadowPath(home, rel), { force: true }) } catch { /* 忽略 */ }
}
