#!/usr/bin/env node
/**
 * lib/packcheck.mjs，不用 npm，自己按 package.json 的 files 白名单演算打包结果
 * ============================================================================
 * 为什么不用 `npm pack`：`npm pack --dry-run` 会真的去解析 peerDependencies、
 * 跑 prepare 脚本，反而比这里更容易被环境污染；而且它要求装 npm，这个仓库
 * 本身是零依赖的纯 Node 项目，不该为了自检多一个前置条件。
 *
 * 检查两件事：
 *   ① files 白名单算出来的文件集合，是否覆盖了所有运行期必需文件
 *   ② 有没有把不该发布的文件带进去（令牌、日志、状态、node_modules、临时脚本）
 *
 * 用法：node lib/packcheck.mjs
 * 退出码：0 通过；1 有问题。
 * ============================================================================
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

const errors = []
const warnings = []

/** 永远不进包的（npm 天然排除） */
const ALWAYS_EXCLUDED = new Set(['node_modules', '.git', '.github'])
/** 本插件绝不能被发布出去的 */
const NEVER_SHIP = [
  /(^|[/\\])tokens\.json$/,
  /(^|[/\\])state\.json$/,
  /(^|[/\\])backup\.log$/,
  /(^|[/\\])config\.json$/, // 本地配置副本，含用户名/路径
  /(^|[/\\])\.env/,
  /(^|[/\\])_tmp/i,
  /(^|[/\\])_esc\.mjs$/,
  /(^|[/\\])\.DS_Store$/,
]

const files = (pkg.files || []).filter((f) => !f.startsWith('!'))
if (!files.length) {
  console.error('❌ package.json 没有 files 白名单，会把整个目录发出去')
  process.exit(1)
}

/** 逐条展开 files，得到将要发布的相对路径集合 */
const packed = new Set()
const walk = (abs, rel) => {
  const st = statSync(abs)
  if (st.isDirectory()) {
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (ALWAYS_EXCLUDED.has(e.name)) continue
      walk(join(abs, e.name), join(rel, e.name))
    }
    return
  }
  packed.add(rel.split(sep).join('/'))
}

for (const entry of files) {
  const abs = join(ROOT, entry)
  try {
    walk(abs, entry)
  } catch {
    errors.push(`files 里列了不存在的 ${entry}`)
  }
}

// npm 总会带上的几个
for (const always of ['package.json']) {
  if (!packed.has(always)) packed.add(always)
}

// ① 必需文件 ────────────────────────────────────────────────────────────────
const REQUIRED = [
  'package.json',
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'lib/paths.mjs',
  'lib/hostdeps.mjs',
  'lib/store.mjs',
  'lib/wopan-client.mjs',
  'lib/backup.mjs',
  'lib/doctor.mjs',
  'locale/zh.json',
  'locale/en.json',
  'docs/DETAIL.md',
]
for (const need of REQUIRED) {
  if (!packed.has(need)) errors.push(`发布包里缺运行期必需文件：${need}`)
}

// ② 不该带出去的 ────────────────────────────────────────────────────────────
for (const rel of packed) {
  for (const re of NEVER_SHIP) {
    if (re.test(rel)) errors.push(`发布包会带上不该发的：${rel}`)
  }
}

// ③ meta.detail 指的文件必须真的在包里 ─────────────────────────────────────
const en = JSON.parse(readFileSync(join(ROOT, 'locale/en.json'), 'utf8'))
if (en['meta.detail'] && !packed.has(String(en['meta.detail']).replace(/^\.\//, ''))) {
  errors.push(`locale/en.json 的 meta.detail 指向 ${en['meta.detail']}，它不在发布包里`)
}

// ④ 开发自检脚本进包是**故意的**，用户解开包后也能 `npm run check` 自查
for (const dev of ['lib/selfcheck.mjs', 'lib/clientcheck.mjs', 'lib/mockctx.mjs']) {
  if (!packed.has(dev)) warnings.push(`${dev} 没进包，用户装完就跑了不 npm run check`)
}

// ── 结果 ────────────────────────────────────────────────────────────────────
const totalBytes = [...packed].reduce((s, r) => {
  try { return s + statSync(join(ROOT, r)).size } catch { return s }
}, 0)

console.log(`按 files 白名单演算，发布包共 ${packed.size} 个文件，约 ${(totalBytes / 1024).toFixed(1)} KB\n`)
for (const r of [...packed].sort()) console.log(`   ${r}`)
console.log('')

for (const w of warnings) console.log(`⚠️  ${w}`)
for (const e of errors) console.log(`❌ ${e}`)
console.log('')
if (errors.length) {
  console.log(`打包检查失败：${errors.length} 个错误`)
  process.exitCode = 1
} else {
  console.log(`✅ 打包检查通过（${warnings.length} 个警告）`)
}
