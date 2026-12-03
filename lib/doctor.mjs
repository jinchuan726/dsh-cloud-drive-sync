#!/usr/bin/env node
/**
 * lib/doctor.mjs：运行时诊断，装完插件发现"面板是空的/备份一直失败"时先跑这个
 * ============================================================================
 * 跟 selfcheck 的区别：
 *   selfcheck  看**包本身**对不对（发布前跑）
 *   doctor     看**这台机器**上能不能跑（装完跑）
 *
 * 用法：
 *   node lib/doctor.mjs              # 全量
 *   node lib/doctor.mjs --online     # 额外打一次联通接口（会用到已存令牌）
 *
 * 退出码：0 没问题；1 有硬问题；2 只有警告。
 * ============================================================================
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

import {
  dshConfigPath, dshHome, homeDir, logPath, personaPath,
  pluginDir, profilePatchPath, sessionsDir, statePath, tokensPath,
} from './paths.mjs'
import { readJson, stamp } from './store.mjs'

const online = process.argv.includes('--online')
const ROOT = pluginDir()

const hard = []
const soft = []
const info = []

const pass = (m) => info.push(`✅ ${m}`)
const warn = (m) => soft.push(`⚠️  ${m}`)
const fail = (m) => hard.push(`❌ ${m}`)

const exists = (p) => { try { return statSync(p) } catch { return null } }

console.log(`dsh-cloud-drive-sync doctor — ${stamp()}\n`)

// ① 包完整性 ────────────────────────────────────────────────────────────────
for (const rel of ['index.js', 'client.js', 'package.json', 'cordis.patch.yml', 'icon.svg']) {
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) fail(`包内缺 ${rel}，安装不完整，重新装一遍`)
}
const libFiles = (() => { try { return readdirSync(join(ROOT, 'lib')) } catch { return [] } })()
for (const need of ['paths.mjs', 'hostdeps.mjs', 'store.mjs', 'wopan-client.mjs', 'backup.mjs']) {
  if (!libFiles.includes(need)) fail(`包内缺 lib/${need}`)
}
if (!hard.length) pass(`包文件齐全（lib 下 ${libFiles.length} 个模块）`)
info.push(`   包目录：${ROOT}`)

// ② 三个库能不能 import ────────────────────────────────────────────────────
let client = null
let backup = null
try {
  client = await import(new URL('../lib/wopan-client.mjs', import.meta.url).href)
  pass('lib/wopan-client.mjs 可加载')
} catch (e) {
  fail(`lib/wopan-client.mjs 加载失败：${e?.message ?? e}`)
}
try {
  backup = await import(new URL('../lib/backup.mjs', import.meta.url).href)
  const need = ['runBackup', 'describePlan', 'pruneOldSnapshots', 'resolveManifest']
  const missing = need.filter((k) => typeof backup[k] !== 'function')
  if (missing.length) fail(`lib/backup.mjs 缺导出：${missing.join(', ')}`)
  else pass('lib/backup.mjs 可加载，接口齐')
} catch (e) {
  fail(`lib/backup.mjs 加载失败：${e?.message ?? e}`)
}
try {
  const hd = await import(new URL('../lib/hostdeps.mjs', import.meta.url).href)
  const deps = await hd.loadHostDeps()
  if (deps.z) pass('宿主 schemastery 已解析（Config 可写进设置表单）')
  else warn('没解析到宿主 schemastery，插件仍能跑，但设置页写不进宿主表单，只落本地 config.json')
  if (deps.defineTool) pass('宿主 defineTool 已解析')
  else warn('没解析到宿主 defineTool，退到本地等价实现（功能相同，参数校验宽松些）')
  for (const n of deps.notes || []) info.push(`   · ${n}`)
} catch (e) {
  fail(`hostdeps 加载失败：${e?.message ?? e}`)
}

// ③ 数据目录 ────────────────────────────────────────────────────────────────
const home = homeDir({ create: false })
if (exists(home)) pass(`数据目录可读：${home}`)
else {
  const created = homeDir({ create: true })
  if (exists(created)) pass(`数据目录已创建：${created}`)
  else warn(`数据目录建不出来：${home}，首次备份/登录时会失败，检查权限或被占用`)
}
info.push(`   DSH 家目录：${dshHome()}`)

// ④ 令牌 ────────────────────────────────────────────────────────────────────
const tfile = tokensPath()
if (!client) {
  // 上面已经报过错
} else {
  const tokens = (() => { try { return client.getToken() } catch { return '' } })()
  if (tokens && String(tokens).length >= 16) {
    pass(`已登录（令牌 ${String(tokens).length} 字符，存于 ${tfile}）`)
  } else if (existsSync(tfile)) {
    warn(`令牌文件存在但读不出有效 access token：${tfile}，去设置页重新登录一次`)
  } else {
    warn(`还没登录：${tfile} 不存在，打开设置页用手机号+验证码登录`)
  }
}

// ⑤ 备份源 ──────────────────────────────────────────────────────────────────
const persona = personaPath(process.env.DSH_PERSONA_FILE)
if (existsSync(persona)) pass(`人设文件存在：${persona}（${exists(persona)?.size ?? '?'} 字节）`)
else warn(`人设文件不存在：${persona}，会被跳过，不算失败`)

const ses = sessionsDir()
if (existsSync(ses)) {
  // 会话是两层结构：sessions/<工作区转义名>/<会话目录>/session*.jsonl.zstd
  const walk = (dir, depth = 0) => {
    if (depth > 3) return []
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
    return entries.flatMap((e) => {
      const p = join(dir, e.name)
      if (e.isDirectory()) return walk(p, depth + 1)
      return /^session.*\.jsonl\.zstd$/.test(e.name) ? [p] : []
    })
  }
  const ms = walk(ses)
  if (ms.length) {
    const cutoff = Date.now() - 7 * 86400_000
    const recent = ms.filter((f) => { try { return statSync(f).mtimeMs >= cutoff } catch { return false } })
    pass(`会话目录存在：${ms.length} 个会话文件，其中最近 7 天 ${recent.length} 个`)
    if (!recent.length) warn('最近 7 天没有会话改动，这次备份的 sessions/ 会是空的')
  } else warn(`会话目录里没找到 session*.jsonl.zstd：${ses}`)
} else warn(`会话目录不存在：${ses}`)

for (const rel of [profilePatchPath('desktop'), profilePatchPath('web'), dshConfigPath()]) {
  if (existsSync(rel)) info.push(`   · 配置可备份：${rel}`)
  else info.push(`   · 配置不存在（会跳过）：${rel}`)
}

// ⑥ 上一次备份 ──────────────────────────────────────────────────────────────
const st = readJson(statePath(), null)
if (st?.last) {
  const r = st.last
  const when = r.at || r.finished_at || st.updated_at || '?'
  if (r.ok) pass(`上次备份成功：${when}，上传 ${r.uploaded ?? 0} 个，跳过 ${r.skipped ?? 0} 个`)
  else warn(`上次备份失败：${when}，${r.error || `exit=${r.exit_code}`}（日志 ${logPath()}）`)
} else {
  info.push('   · 还没有备份记录')
}

// ⑦ 演练（不上传，验证引擎真能跑）───────────────────────────────────────────
if (backup && typeof backup.describePlan === 'function') {
  try {
    const plan = backup.describePlan({
      sessionDays: 7,
      retentionDays: 14,
      rootDir: 'dsh-backup',
      sessionsDir: ses,
      personaFile: persona,
    })
    const n = (plan?.sessions?.length ?? 0) + (plan?.persona?.exists ? 1 : 0) + (plan?.config?.length ?? 0)
    const bytes = (plan?.sessions || []).reduce((s, x) => s + (x.size || 0), 0) + (plan?.persona?.size || 0)
    pass(`备份计划可生成：${n} 个文件，会话 + 人设合计 ${bytes} 字节`)
  } catch (e) {
    fail(`describePlan 抛错：${e?.message ?? e}`)
  }
} else if (backup) {
  fail('lib/backup.mjs 没有 describePlan，面板的"备份内容预览"会失效')
}

// ⑧ 联网（可选）──────────────────────────────────────────────────────────────
if (online) {
  if (!client) {
    fail('客户端没加载，跳过联网检查')
  } else {
    try {
      const acc = await client.accountDetail()
      pass(`联通云盘可达，已用 ${acc?.usedSize ?? '?'} / 总共 ${acc?.totalSize ?? '?'}`)
    } catch (e) {
      const msg = String(e?.message || e)
      if (/未配置|token/i.test(msg)) warn(`没有有效令牌，联网检查跳过：${msg}`)
      else fail(`联通云盘不可达：${msg}，检查网络 / 联通是否改了接口`)
    }
  }
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
console.log('')
for (const m of info) console.log(m)
for (const m of soft) console.log(m)
for (const m of hard) console.log(m)
console.log('')
if (hard.length) {
  console.log(`诊断结果：${hard.length} 个硬问题，${soft.length} 个警告。插件在这种状态下可能不工作`)
  process.exitCode = 1
} else if (soft.length) {
  console.log(`诊断结果：没有问题，${soft.length} 个警告`)
  process.exitCode = 2
} else {
  console.log('诊断结果：全部正常')
}
