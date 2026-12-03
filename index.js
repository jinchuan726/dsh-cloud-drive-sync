/**
 * dsh-cloud-drive-sync：把 DSH 的人设、最近会话与关键配置备份到联通云盘（沃盘）
 * ============================================================================
 * 宿主半端（Host half）。命令与工具都在这一侧注册；设置页在 `client.js`。
 *
 * ## 设计要点（每条都对应一个具体的故障模式）
 *
 * ① **不裸 import `@deepseek-ai/*`**：这两个包是 optional peer，桌面版 profile
 *    （`autoInstallPeers: false`）永远不装它们。顶上裸 import -> 整条插件不激活，
 *    DSH 只留一句 `warning: 1 entry did not activate`。所以全部走 `lib/hostdeps.mjs`
 *    的动态解析，拿不到就退到本地等价实现，**插件照常跑**。
 *
 * ② **`webServer` 放 `optional`，不放 `inject`**：它只在桌面/web 版存在，headless
 *    profile 里没有。放进 inject -> headless 会话里插件 `pending (waiting for service)`
 *    永不激活。
 *
 * ③ **备份跑在插件自己的进程里，不 spawn bash**：`spawn('/bin/bash', ...)` 在
 *    Windows 上必失。备份引擎是纯 Node（lib/backup.mjs），直接 await 调用。
 *
 * ④ **路径一律从 lib/paths.mjs 来**：写死绝对路径，换台机器就静默挂。
 *
 * ⑤ **定时器用 ctx.effect 包住**：插件卸载/重载时必须清掉，否则重复装几次会跑多个
 *    04:00 的备份。
 *
 * ⑥ **Config 的每个字段都要 `.extra('volatile', true)`**：DSH 的
 *    `settings.update()` 只认 volatile 字段，否则抛
 *    "Plugin entry … has no volatile fields"。另外 loader entry 的 **id 必须等于
 *    命名空间名**（`cordis.patch.yml` 里就是 `cloud-drive-sync`）。
 * ============================================================================
 */
import { existsSync } from 'node:fs'
import { statSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

import { loadHostDeps } from './lib/hostdeps.mjs'
import {
  dshHome, homeDir, logPath, personaPath, pluginDir, profilePatchPath,
  dshConfigPath, sessionsDir, statePath, tokensPath,
} from './lib/paths.mjs'
import { appendLine, dayKey, readJson, stamp, writeJson } from './lib/store.mjs'

const hostDeps = await loadHostDeps()
const z = hostDeps.z

export const name = 'cloud-drive-sync'
/** `webServer` 走 optional（见文件头 ②） */
export const inject = ['tools']
export const optional = ['webServer']

/**
 * 插件配置。每条都要 volatile，否则设置页写不进来（见文件头 ⑥）。
 * `backupScript` 保留只为兼容老用户的 config 文件，Windows 上不再需要。
 */
export const Config = !z ? undefined : z.object({
  /** 打开插件后是否自动跑每日备份 */
  autoBackup: z.boolean().default(true).extra('volatile', true),
  /** 每天几点跑（0-23，本地时间） */
  hour: z.natural().max(23).default(4).extra('volatile', true),
  /** 分钟（0-59） */
  minute: z.natural().max(59).default(0).extra('volatile', true),
  /** 只备份最近几天改动过的会话 */
  sessionDays: z.natural().min(1).max(90).default(7).extra('volatile', true),
  /** 云端保留多少天的快照 */
  retentionDays: z.natural().min(1).max(365).default(14).extra('volatile', true),
  /** 云端根目录名 */
  rootDir: z.string().default('dsh-backup').extra('volatile', true),
  /** 备份失败时是否弹出提示 */
  notifyOnError: z.boolean().default(true).extra('volatile', true),
  /** 是否随每日备份一起跑一轮双向同步 */
  autoSync: z.boolean().default(true).extra('volatile', true),
  /** 删除墓碑保留天数：期间内的删除会传播到另一端 */
  tombstoneDays: z.natural().min(1).max(365).default(30).extra('volatile', true),
  /** 人设文件名（相对 DSH 家目录）；DSH 不规定这个名字，按自己习惯填 */
  personaFile: z.string().default('persona.md').extra('volatile', true),
})

const DEFAULTS = {
  autoBackup: true,
  hour: 4,
  minute: 0,
  sessionDays: 7,
  retentionDays: 14,
  rootDir: 'dsh-backup',
  notifyOnError: true,
  autoSync: true,
  tombstoneDays: 30,
  personaFile: 'persona.md',
}

const CFG_FILE = () => join(homeDir(), 'config.json')

/** 把宿主注入的 config 与本地 config.json 合并成一个完整配置 */
function effectiveConfig(config) {
  const saved = readJson(CFG_FILE(), {})
  const merged = { ...DEFAULTS, ...(saved && typeof saved === 'object' ? saved : {}) }
  for (const k of Object.keys(DEFAULTS)) {
    const v = config?.[k]
    if (v !== undefined && v !== null) merged[k] = v
  }
  merged.hour = clampInt(merged.hour, 0, 23, 4)
  merged.minute = clampInt(merged.minute, 0, 59, 0)
  merged.sessionDays = clampInt(merged.sessionDays, 1, 90, 7)
  merged.retentionDays = clampInt(merged.retentionDays, 1, 365, 14)
  merged.rootDir = String(merged.rootDir || 'dsh-backup').replace(/^\/+|\/+$/g, '') || 'dsh-backup'
  merged.tombstoneDays = clampInt(merged.tombstoneDays, 1, 365, 30)
  merged.autoSync = Boolean(merged.autoSync)
  return merged
}

function clampInt(v, min, max, dflt) {
  const n = Number(v)
  if (!Number.isFinite(n)) return dflt
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function apply(ctx, config) {
  const pluginDirPath = pluginDir()
  const notes = [...hostDeps.notes]
  const log = (m) => {
    notes.push(m)
    if (notes.length > 200) notes.splice(0, notes.length - 200)
  }

  const cfg = () => effectiveConfig(config)

  // ── 懒加载：备份引擎 / 客户端都只在真要用的那一刻 import ──────────────────
  let backupMod = null
  let clientMod = null
  let syncMod = null
  const loadBackup = async () => (backupMod ||= await import('./lib/backup.mjs'))
  const loadClient = async () => (clientMod ||= await import('./lib/wopan-client.mjs'))
  const loadSync = async () => (syncMod ||= await import('./lib/sync.mjs'))

  /** 上一次备份的摘要（存 state.json，面板和工具都读它） */
  const lastRun = () => readJson(statePath(), null)
  const saveRun = (run) => {
    // 写状态失败不能把备份本身带崩：备份已经传完了，状态只是给面板看的缓存。
    try {
      writeJson(statePath(), {
        ...(lastRun() || {}),
        last: run,
        updated_at: stamp(),
      })
    } catch (e) {
      log(`写状态失败（不影响备份结果）：${e?.message ?? e}`)
    }
  }

  /**
   * 备份引擎的 `uploaded` / `skipped` / `failed` 是**明细数组**（每个文件一条），
   * 面板要的是数字。这里统一归一到数字，同时把明细留在 `*_files` 里，
   * 免得面板把数组直接插进文案变成 "a,b,c uploaded"。
   */
  const normalizeRun = (r) => {
    const asList = (v) => (Array.isArray(v) ? v : typeof v === 'number' ? new Array(v).fill(null) : [])
    const up = asList(r?.uploaded)
    const sk = asList(r?.skipped)
    const fa = asList(r?.failed)
    return {
      ...r,
      uploaded_files: up,
      skipped_files: sk,
      failed_files: fa,
      uploaded: up.length,
      skipped: sk.length,
      failed: fa.length,
    }
  }

  /**
   * 跑一次备份。`options.dryRun` 只打印不上传。
   * 永不抛，失败也返回结构化结果，让工具和面板都能显示。
   */
  const runBackup = async ({ dryRun = false, reason = 'manual' } = {}) => {
    const c = cfg()
    const logFile = logPath()
    appendLine(logFile, `──── ${stamp()} 开始（${reason}${dryRun ? '，dry-run' : ''}）────`)
    let result
    try {
      const mod = await loadBackup()
      // 只有真登录了才把客户端交给引擎，引擎把「显式注入 client」当成
      // 「凭据由调用方负责」，会跳过自己的无令牌闸门。没有令牌就交 undefined，
      // 让引擎走 exit_code=2 的「未登录」分支，而不是逐文件抛错。
      const client = dryRun ? undefined : await loadClient()
      const hasToken = Boolean(client?.getToken?.())
      result = await mod.runBackup({
        dryRun,
        log: (line) => appendLine(logFile, line),
        sessionDays: c.sessionDays,
        retentionDays: c.retentionDays,
        rootDir: c.rootDir,
        sessionsDir: sessionsDir(),
        personaFile: personaPath(c.personaFile),
        client: hasToken ? client : undefined,
      })
    } catch (e) {
      result = {
        ok: false,
        exit_code: 1,
        log_lines: [`${stamp()} ❌ 备份异常：${String(e?.stack || e?.message || e)}`],
        log_file: logFile,
        uploaded: 0, skipped: 0, failed: 0, session_count: 0,
        dry_run: dryRun,
        started_at: stamp(), finished_at: stamp(),
        error: String(e?.message || e),
      }
    }
    appendLine(logFile, `──── ${stamp()} 结束（exit=${result.exit_code}）────`)
    const normalized = normalizeRun(result)
    saveRun({ ...normalized, reason, at: stamp() })
    return normalized
  }

  /**
   * 跑一轮双向同步（0.4.0）：与备份同一日志文件、同一 state.json。
   * last_sync 记 stats/conflicts/actions 摘要，面板直接展示。
   */
  const runSyncJob = async ({ dryRun = false, reason = 'manual' } = {}) => {
    const c = cfg()
    const logFile = logPath()
    appendLine(logFile, `──── ${stamp()} 双向同步开始（${reason}${dryRun ? '，dry-run' : ''}）────`)
    let result
    try {
      const mod = await loadSync()
      const client = dryRun ? undefined : await loadClient()
      const hasToken = Boolean(client?.getToken?.())
      result = await mod.runSync({
        dryRun,
        log: (line) => appendLine(logFile, line),
        rootDir: c.rootDir,
        tombstoneDays: c.tombstoneDays,
        personaFile: c.personaFile,
        client: hasToken ? client : undefined,
      })
    } catch (e) {
      result = {
        ok: false, exit_code: 1,
        error: String(e?.message || e),
        actions: [], conflicts: [],
        stats: { uploads: 0, downloads: 0, merges: 0, conflicts: 0, deletes_local: 0, deletes_remote: 0, dry_run: dryRun },
      }
    }
    appendLine(logFile, `──── ${stamp()} 同步结束（exit=${result.exit_code}）────`)
    const syncRec = {
      ok: result.ok, exit_code: result.exit_code, error: result.error ?? null,
      stats: result.stats ?? {},
      conflicts: Array.isArray(result.conflicts) ? result.conflicts : [],
      // actions 明细只留最近 200 条给面板展示
      actions: (Array.isArray(result.actions) ? result.actions : []).slice(-200),
      reason, at: stamp(),
    }
    saveRun({ ...(lastRun() || {}), last_sync: syncRec })
    return syncRec
  }

  // ── 工具 ────────────────────────────────────────────────────────────────
  const textOutput = {
    schema: { type: 'object', properties: {}, additionalProperties: true },
    render: (_args, value) => [{
      type: 'text',
      text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
    }],
  }
  /** 宿主只吃"无损 JSON" */
  const safe = (v) => {
    if (v === undefined || v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return v
    try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) }
  }
  const tool = (spec) => ctx.tools.register(hostDeps.defineTool({
    ...spec,
    output: textOutput,
    async execute(args, exec) { return safe(await spec.execute(args, exec)) },
  }))

  // 登录：发验证码
  tool({
    name: 'wopan_send_code',
    description: '给联通云盘账号发送登录短信验证码。手机号是 11 位中国大陆号码。',
    parameters: {
      phone: { type: 'string', required: true, description: '11 位手机号' },
    },
    async execute({ phone }) {
      const c = await loadClient()
      await c.loginSendCode(String(phone || '').trim())
      return { ok: true, message: '验证码已发送，请查看手机短信' }
    },
  })

  // 登录：用验证码换令牌
  tool({
    name: 'wopan_verify',
    description: '用收到的短信验证码完成联通云盘登录，令牌保存到本机插件目录。',
    parameters: {
      phone: { type: 'string', required: true, description: '11 位手机号' },
      code: { type: 'string', required: true, description: '6 位验证码' },
    },
    async execute({ phone, code }) {
      const c = await loadClient()
      const tokens = await c.loginVerify(String(phone || '').trim(), String(code || '').trim())
      c.resetClient()
      return { ok: true, tokens_file: tokensPath(), expires_at: tokens?.expiresAt ?? null }
    },
  })

  // 账号状态
  tool({
    name: 'wopan_status',
    description: '查看联通云盘的登录状态、容量用量，以及本插件最近的备份结果。',
    parameters: {},
    async execute() {
      const c = await loadClient()
      let account = null
      let loggedIn = false
      try {
        account = await c.accountDetail()
        loggedIn = true
      } catch (e) {
        account = { error: String(e?.message || e) }
      }
      const run = lastRun()
      return {
        ok: true,
        logged_in: loggedIn,
        tokens_file: tokensPath(),
        home: homeDir({ create: false }),
        account,
        last_backup: run?.last ?? null,
        config: cfg(),
        notes,
      }
    },
  })

  // 列目录
  tool({
    name: 'wopan_list',
    description: '列出联通云盘某个目录下的文件与文件夹。不传 parent_id 就是根目录。',
    parameters: {
      parent_id: { type: 'string', description: '目录 id，默认根目录 0' },
      page: { type: 'number', description: '页码，从 1 开始' },
      page_size: { type: 'number', description: '每页条数，默认 50' },
    },
    async execute({ parent_id, page, page_size }) {
      const c = await loadClient()
      const data = await c.list(
        String(parent_id || '0'),
        Math.max(1, Number(page) || 1),
        Math.min(200, Math.max(1, Number(page_size) || 50)),
      )
      return { ok: true, ...data }
    },
  })

  // 建目录
  tool({
    name: 'wopan_mkdir',
    description: '在联通云盘的某个目录下新建文件夹。已存在同名目录会返回它的 id。',
    parameters: {
      parent_id: { type: 'string', required: true, description: '父目录 id' },
      name: { type: 'string', required: true, description: '新文件夹名' },
    },
    async execute({ parent_id, name }) {
      const c = await loadClient()
      const id = await c.mkdir(String(parent_id), String(name))
      return { ok: true, id, name }
    },
  })

  // 上传
  tool({
    name: 'wopan_upload',
    description: '把本机的一个文件上传到联通云盘的指定目录。',
    parameters: {
      local_path: { type: 'string', required: true, description: '本机文件的绝对路径' },
      parent_id: { type: 'string', required: true, description: '目标目录 id' },
      name: { type: 'string', description: '云端文件名，默认用本机文件名' },
    },
    async execute({ local_path, parent_id, name }) {
      const c = await loadClient()
      const localPath = String(local_path)
      if (!existsSync(localPath)) throw new Error(`文件不存在：${localPath}`)
      const remoteName = String(name || '').trim() || basename(localPath)
      const id = await c.uploadFile(localPath, String(parent_id), remoteName)
      return { ok: true, id, name: remoteName, size: statSync(localPath).size }
    },
  })

  // 下载直链
  tool({
    name: 'wopan_download',
    description: '取联通云盘某个文件的下载直链（有时效，拿到后请尽快用）。',
    parameters: {
      file_id: { type: 'string', required: true, description: '文件 id' },
      name: { type: 'string', description: '文件名（部分接口需要）' },
    },
    async execute({ file_id, name }) {
      const c = await loadClient()
      const url = await c.downloadUrl(String(file_id), String(name || ''))
      return { ok: true, url }
    },
  })

  // 删除
  tool({
    name: 'wopan_delete',
    description: '删除联通云盘上的文件或文件夹（进回收站）。',
    parameters: {
      file_ids: {
        type: 'array', required: true, description: '要删的文件 id 列表',
        items: { type: 'string' },
      },
      dir_ids: {
        type: 'array', description: '要删的文件夹 id 列表',
        items: { type: 'string' },
      },
    },
    async execute({ file_ids, dir_ids }) {
      const c = await loadClient()
      const files = Array.isArray(file_ids) ? file_ids.map(String) : []
      const dirs = Array.isArray(dir_ids) ? dir_ids.map(String) : []
      if (!files.length && !dirs.length) throw new Error('没有指定要删除的内容')
      await c.deleteFiles(dirs, files)
      return { ok: true, deleted_dirs: dirs.length, deleted_files: files.length }
    },
  })

  // 账号详情
  tool({
    name: 'wopan_detail',
    description: '查看联通云盘账号详情：手机号、总容量、已用容量、各类文件占用、会员等级。',
    parameters: {},
    async execute() {
      const c = await loadClient()
      return { ok: true, account: await c.accountDetail() }
    },
  })

  // 手动设令牌
  tool({
    name: 'wopan_set_token',
    description: '直接写入联通云盘的 access token / refresh token（不通过短信登录时用）。',
    parameters: {
      access_token: { type: 'string', required: true, description: 'access token' },
      refresh_token: { type: 'string', description: 'refresh token' },
      expires_at: { type: 'number', description: '过期时间戳（毫秒）' },
    },
    async execute({ access_token, refresh_token, expires_at }) {
      const c = await loadClient()
      c.setTokens({
        accessToken: String(access_token || '').trim(),
        refreshToken: String(refresh_token || '').trim(),
        expiresAt: Number(expires_at) || null,
      })
      c.resetClient()
      return { ok: true, tokens_file: tokensPath() }
    },
  })

  // 备份
  tool({
    name: 'wopan_backup',
    description: '立刻把 DSH 的人设、最近会话与关键配置备份到联通云盘。dry_run=true 只演练不上传。',
    parameters: {
      dry_run: { type: 'boolean', description: '演练模式，只打印计划不上传' },
    },
    async execute({ dry_run }) {
      const r = await runBackup({ dryRun: dry_run === true, reason: 'tool' })
      return r
    },
  })

  // 预览备份内容（不上传，只报"会备份什么"）
  tool({
    name: 'wopan_backup_plan',
    description: '列出这次备份会包含哪些文件、各自多大、远端落在哪个目录，不上传。',
    parameters: {},
    async execute() {
      const mod = await loadBackup()
      const c = cfg()
      const plan = mod.describePlan({
        sessionDays: c.sessionDays,
        retentionDays: c.retentionDays,
        rootDir: c.rootDir,
        sessionsDir: sessionsDir(),
        personaFile: personaPath(c.personaFile),
      })
      return { ok: true, ...plan }
    },
  })

  // 双向同步
  tool({
    name: 'wopan_sync',
    description: '双向同步 DSH 记忆层（人设 + 全部会话记录 + 记忆库）到联通云盘：本地改动上传、云端改动下载、文本自动三方合并、删除走墓碑传播。dry_run=true 只报计划不动文件。',
    parameters: {
      dry_run: { type: 'boolean', description: '演练模式，只报将执行的动作' },
    },
    async execute({ dry_run }) {
      return runSyncJob({ dryRun: dry_run === true, reason: 'tool' })
    },
  })

  tool({
    name: 'wopan_sync_status',
    description: '查看上次双向同步的结果：各方向动作数、冲突清单、墓碑账本概况。',
    parameters: {},
    async execute() {
      const st = lastRun()
      const { tombAll } = await import('./lib/tombstone.mjs')
      const tombs = Object.keys(tombAll() ?? {})
      return {
        ok: true,
        last_sync: st?.last_sync ?? null,
        last_backup: st?.last ?? null,
        tombstones_local: tombs.length,
      }
    },
  })

  // ── 每日定时备份 ────────────────────────────────────────────────────────
  /**
   * 用 1 分钟粒度的 tick 判断"到点了没"，而不是算一个毫秒级 setTimeout：
   * 电脑睡眠 / 唤醒、改系统时间都会让长 setTimeout 偏掉，tick 只会在
   * "当下的本地时间正好是配置的 HH:MM" 时触发一次（用 lastAutoDay 去重）。
   */
  ctx.effect(() => {
    const timer = setInterval(() => {
      const c = cfg()
      if (!c.autoBackup) return
      const now = new Date()
      if (now.getHours() !== c.hour || now.getMinutes() !== c.minute) return
      const today = dayKey(now)
      const st = lastRun()
      if (st?.auto_day === today) return
      writeJson(statePath(), { ...(lastRun() || {}), auto_day: today })
      const chain = async () => {
        // 先同步后备份：同步把本地新东西推上去，备份再留一份带时间戳的快照
        if (c.autoSync) {
          try { await runSyncJob({ dryRun: false, reason: 'auto' }) }
          catch (e) { log(`自动同步失败：${e?.message ?? e}`) }
        }
        try { await runBackup({ dryRun: false, reason: 'auto' }) }
        catch (e) { log(`自动备份失败：${e?.message ?? e}`) }
      }
      chain()
    }, 60_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'cloud-drive-sync 每日备份定时器')

  // ── 设置页 HTTP 接口 ────────────────────────────────────────────────────
  // 面板（client.js）通过这几条私有路由跟宿主半端对话。
  // 前缀 `/cloud-drive-sync/api/` 是插件自己的命名空间，不占宿主的 /api/。
  ctx.inject(['webServer'], (webCtx) => {
    const web = webCtx.get('webServer')
    if (!web) return

    const readBody = (req) => new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => {
        raw += c
        if (raw.length > 128 * 1024) { req.destroy(); resolve({}) }
      })
      req.on('end', () => {
        try { resolve(raw ? JSON.parse(raw) : {}) } catch { resolve({}) }
      })
      req.on('error', () => resolve({}))
    })
    const send = (res, status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
    }
    const ok = (res, value) => send(res, 200, { ok: true, value })
    const bad = (res, message) => send(res, 200, { ok: false, message: String(message) })

    const route = (path, handler) => webCtx.effect(
      () => web.register({
        kind: 'exact',
        path,
        handler: async (req, res) => {
          try { await handler(req, res, await readBody(req)) }
          catch (e) { bad(res, e?.message ?? String(e)) }
        },
      }),
      `cloud-drive-sync 路由 ${path}`,
    )

    // 状态总览（面板首屏）
    route('/cloud-drive-sync/api/status', async (_req, res) => {
      const c = cfg()
      let loggedIn = false
      let account = null
      try {
        const cl = await loadClient()
        loggedIn = Boolean(cl.getToken())
        if (loggedIn) account = await cl.accountDetail().catch(() => null)
      } catch (e) { log(`status: ${e?.message ?? e}`) }
      ok(res, {
        logged_in: loggedIn,
        account,
        config: c,
        last_backup: lastRun()?.last ?? null,
        last_sync: lastRun()?.last_sync ?? null,
        tokens_file: tokensPath(),
        home: homeDir({ create: false }),
        dsh_home: dshHome(),
        plugin_dir: pluginDirPath,
        notes,
      })
    })

    // 发验证码
    route('/cloud-drive-sync/api/send-code', async (_req, res, body) => {
      const cl = await loadClient()
      await cl.loginSendCode(String(body?.phone || '').trim())
      ok(res, { sent: true })
    })

    // 验证码登录
    route('/cloud-drive-sync/api/verify', async (_req, res, body) => {
      const cl = await loadClient()
      const tokens = await cl.loginVerify(String(body?.phone || '').trim(), String(body?.code || '').trim())
      cl.resetClient()
      ok(res, { tokens_file: tokensPath(), expires_at: tokens?.expiresAt ?? null })
    })

    // 手动注入令牌
    route('/cloud-drive-sync/api/set-token', async (_req, res, body) => {
      const cl = await loadClient()
      cl.setTokens({
        accessToken: String(body?.access_token || '').trim(),
        refreshToken: String(body?.refresh_token || '').trim(),
        expiresAt: Number(body?.expires_at) || null,
      })
      cl.resetClient()
      ok(res, { tokens_file: tokensPath() })
    })

    // 备份内容预览
    route('/cloud-drive-sync/api/plan', async (_req, res) => {
      const mod = await loadBackup()
      const c = cfg()
      ok(res, mod.describePlan({
        sessionDays: c.sessionDays,
        retentionDays: c.retentionDays,
        rootDir: c.rootDir,
        sessionsDir: sessionsDir(),
        personaFile: personaPath(c.personaFile),
      }))
    })

    // 跑备份
    route('/cloud-drive-sync/api/backup', async (_req, res, body) => {
      const r = await runBackup({ dryRun: body?.dry_run === true, reason: 'panel' })
      ok(res, r)
    })

    // 跑双向同步
    route('/cloud-drive-sync/api/sync', async (_req, res, body) => {
      const r = await runSyncJob({ dryRun: body?.dry_run === true, reason: 'panel' })
      ok(res, r)
    })

    // 保存配置（同时写宿主设置表单与本地 config.json）
    route('/cloud-drive-sync/api/config', async (_req, res, body) => {
      const patch = {}
      for (const k of Object.keys(DEFAULTS)) {
        if (body && Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k]
      }
      const saved = { ...(readJson(CFG_FILE(), {}) || {}), ...patch }
      writeJson(CFG_FILE(), saved)
      let hostWritten = false
      try {
        const rows = ctx.settings?.describe?.() || []
        const row = rows.find((r) => r?.ns === 'cloud-drive-sync' || (r?.value && 'autoBackup' in r.value))
        if (row?.ns && typeof ctx.settings?.update === 'function') {
          await ctx.settings.update(row.ns, patch, row.revision)
          hostWritten = true
        }
      } catch (e) { log(`写宿主设置失败（已写本地 config.json）：${e?.message ?? e}`) }
      ok(res, { config: effectiveConfig(config), host_written: hostWritten })
    })

    // 日志尾巴
    route('/cloud-drive-sync/api/log', async (_req, res, body) => {
      const n = Math.min(2000, Math.max(10, Number(body?.lines) || 200))
      let lines = []
      try {
        const { readFileSync } = await import('node:fs')
        const all = readFileSync(logPath(), 'utf8').split(/\r?\n/)
        lines = all.slice(-n)
      } catch { lines = [] }
      ok(res, { lines, log_file: logPath() })
    })
  })

  /** 诊断信息：供 `cordis_inspect_query` 或 `wopan_status` 查看 */
  ctx.effect(() => {
    log(`插件根目录：${pluginDirPath}`)
    log(`DSH 家目录：${dshHome()}`)
    log(`数据目录：${homeDir({ create: false })}`)
    log(`令牌文件：${tokensPath()}`)
    if (!existsSync(pluginDirPath)) log('⚠️ 插件目录不存在？')
    try {
      const n = readdirSync(join(pluginDirPath, 'lib')).length
      log(`lib/ 下 ${n} 个文件`)
    } catch { /* 列不出来就算了 */ }
    return () => { /* 无资源 */ }
  }, 'cloud-drive-sync 诊断日志')
}
