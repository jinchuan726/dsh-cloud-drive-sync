#!/usr/bin/env node
/**
 * bin/wopan.mjs：命令行入口，装不装 DSH 都能用
 * ============================================================================
 * 设置页是对人的门面，这个 CLI 是给脚本/headless/排查用的：
 * 在终端里登录一次、跑一次备份、看一眼它会传什么，都不用开 GUI。
 *
 * 用法：
 *   npx dsh-cloud-drive-sync login <手机号>          # 发验证码
 *   npx dsh-cloud-drive-sync verify <手机号> <验证码> # 完成登录
 *   npx dsh-cloud-drive-sync status                  # 账号 + 上次备份
 *   npx dsh-cloud-drive-sync plan                    # 这次会备份什么（不上传）
 *   npx dsh-cloud-drive-sync backup [--dry-run]      # 跑备份
 *   npx dsh-cloud-drive-sync sync [--dry-run]        # 双向同步记忆层
 *   npx dsh-cloud-drive-sync list [目录id]           # 列云端目录
 *   npx dsh-cloud-drive-sync doctor                  # 体检
 *
 * 所有输出都是 JSON（除了 doctor / backup 的日志走 stderr），方便管道给 jq。
 * 退出码：0 成功；1 失败；2 未登录。
 * ============================================================================
 */
import { existsSync } from 'node:fs'
import { basename } from 'node:path'

const argv = process.argv.slice(2)
const cmd = argv[0] || 'help'
const rest = argv.slice(1)
const has = (f) => argv.includes(f)

const HOME = () => import('../lib/paths.mjs')
const CLIENT = () => import('../lib/wopan-client.mjs')
const BACKUP = () => import('../lib/backup.mjs')

const out = (v) => { process.stdout.write(`${JSON.stringify(v, null, 2)}\n`) }
const die = (m, code = 1) => {
  process.stderr.write(`${m}\n`)
  process.exitCode = code
}

const cfgFromEnv = () => ({
  sessionDays: Number(process.env.WOPAN_SESSION_DAYS || 7),
  retentionDays: Number(process.env.WOPAN_RETENTION_DAYS || 14),
  rootDir: process.env.WOPAN_ROOT_DIR || 'dsh-backup',
})

async function main() {
  switch (cmd) {
    case 'login': {
      const phone = rest[0]
      if (!/^1\d{10}$/.test(String(phone || ''))) return die('用法：wopan login <11位手机号>')
      const c = await CLIENT()
      await c.loginSendCode(String(phone))
      return out({ ok: true, message: '验证码已发送，收到后运行 wopan verify <手机号> <验证码>' })
    }
    case 'verify': {
      const [phone, code] = rest
      if (!phone || !code) return die('用法：wopan verify <手机号> <验证码>')
      const c = await CLIENT()
      const t = await c.loginVerify(String(phone), String(code))
      c.resetClient()
      const p = await HOME()
      return out({ ok: true, tokens_file: p.tokensPath(), expires_at: t?.expiresAt ?? null })
    }
    case 'status': {
      const c = await CLIENT()
      const p = await HOME()
      const s = await import('../lib/store.mjs')
      let account = null
      let loggedIn = false
      try { account = await c.accountDetail(); loggedIn = true } catch (e) { account = { error: String(e?.message || e) } }
      return out({
        ok: true,
        logged_in: loggedIn,
        tokens_file: p.tokensPath(),
        home: p.homeDir({ create: false }),
        account,
        last_backup: s.readJson(p.statePath(), null)?.last ?? null,
      })
    }
    case 'plan': {
      const b = await BACKUP()
      const p = await HOME()
      const cfg = cfgFromEnv()
      const plan = b.describePlan({
        ...cfg,
        sessionsDir: p.sessionsDir(),
        personaFile: p.personaPath(process.env.DSH_PERSONA_FILE),
      })
      // CLI 场景不需要全部明细，压一下再打
      const { sessions, ...summary } = plan
      return out({
        ...summary,
        sessions: sessions?.length ? sessions.map((x) => ({ name: basename(x.local_path), size: x.size, remote: x.remote_path })) : [],
      })
    }
    case 'backup': {
      const b = await BACKUP()
      const p = await HOME()
      const cfg = cfgFromEnv()
      const dryRun = has('--dry-run')
      const r = await b.runBackup({
        ...cfg,
        dryRun,
        sessionsDir: p.sessionsDir(),
        personaFile: p.personaPath(process.env.DSH_PERSONA_FILE),
        log: (line) => process.stderr.write(`${line}\n`),
      })
      out(r)
      if (r.exit_code !== 0) process.exitCode = r.exit_code
      return
    }
    case 'sync': {
      const { runSync } = await import('../lib/sync.mjs')
      const { tombAll } = await import('../lib/tombstone.mjs')
      const c = await CLIENT()
      const cfg = cfgFromEnv()
      const dryRun = has('--dry-run')
      const r = await runSync({
        ...cfg,
        dryRun,
        client: c,
        log: (line) => process.stderr.write(`${line}\n`),
      })
      out({ ...r, tombstones_local: Object.keys(tombAll() ?? {}).length })
      if (r.exit_code !== 0) process.exitCode = r.exit_code
      return
    }
    case 'list': {
      const c = await CLIENT()
      const data = await c.list(String(rest[0] || '0'), 1, 100)
      return out({ ok: true, ...data })
    }
    case 'doctor': {
      await import('../lib/doctor.mjs')
      return
    }
    case 'help':
    case '--help':
    case '-h':
    default: {
      process.stdout.write(`
dsh-cloud-drive-sync：把 DSH 的人设、最近会话与关键配置备份到联通云盘

  wopan login <手机号>            发送登录验证码
  wopan verify <手机号> <验证码>   完成登录，令牌存到本地
  wopan status                    账号用量 + 上次备份结果
  wopan plan                      列出这次会备份哪些文件（不上传）
  wopan backup [--dry-run]        跑备份；--dry-run 只演练
  wopan sync [--dry-run]          双向同步记忆层（人设+全部会话+记忆库）
  wopan list [目录id]             列云端目录，默认根目录
  wopan doctor                    体检（数据目录、令牌、备份源、网络）

环境变量：
  DSH_HOME              DSH 家目录，默认 ~/.dsh
  WOPAN_HOME            插件数据目录，默认 <DSH_HOME>/cloud-drive-sync
  WOPAN_TOKENS_PATH     令牌文件路径，默认 <WOPAN_HOME>/tokens.json
  WOPAN_SESSION_DAYS    只备份最近几天改动过的会话，默认 7
  WOPAN_RETENTION_DAYS  云端保留天数，默认 14
  WOPAN_ROOT_DIR        云端根目录名，默认 dsh-backup
`)
    }
  }
}

main().catch((e) => die(`失败：${e?.stack || e?.message || e}`))
