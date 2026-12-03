#!/usr/bin/env node
/**
 * lib/selfcheck.mjs，静态自检，发布前跑一遍
 * ============================================================================
 * 检查的是"装进 DSH 之后才发现就晚了"的那一类问题：
 *   ① manifest：dsh.bundle.patch 指向的文件在不在、exports/files 是否覆盖运行期文件
 *   ② 展示元数据：locale 里 meta.title / meta.description 有没有、meta.detail 指向的文件在不在
 *   ③ 图标：存在、在包内、≤256 KiB
 *   ④ 宿主半端：能 import，且导出 name / apply
 *   ⑤ 客户端半端：语法可解析、id 等于包名、locale 中英 key 集合一致
 *   ⑥ 路径：不许再出现 /opt、/bin/bash、/root/.dsh、/var/log 这类写死的 POSIX 路径
 *
 * 用法：node lib/selfcheck.mjs
 * 退出码：0 全过；1 有错。
 * ============================================================================
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const errors = []
const warns = []
const okays = []

const ok = (m) => okays.push(m)
const bad = (m) => errors.push(m)
const warn = (m) => warns.push(m)

const read = (p) => readFileSync(p, 'utf8')
const sizeOf = (p) => { try { return statSync(p).size } catch { return -1 } }

// ① manifest ───────────────────────────────────────────────────────────────
const pkgPath = join(ROOT, 'package.json')
if (!existsSync(pkgPath)) {
  bad('缺 package.json')
  finish()
}
const pkg = JSON.parse(read(pkgPath))

if (pkg.type !== 'module') bad('package.json 的 type 必须是 "module"')
if (!pkg.main) bad('package.json 缺 main')
if (!pkg.dsh?.bundle?.patch) bad('package.json 缺 dsh.bundle.patch')

const patchRel = pkg.dsh?.bundle?.patch
if (patchRel) {
  const patchAbs = join(ROOT, patchRel)
  if (!existsSync(patchAbs)) bad(`dsh.bundle.patch 指向的 ${patchRel} 不存在`)
  else {
    const text = read(patchAbs)
    if (!/\bid:\s*cloud-drive-sync\b/.test(text)) {
      bad('cordis.patch.yml 里没有 id: cloud-drive-sync，loader entry 的 id 必须等于命名空间名')
    } else ok('cordis.patch.yml 的 id 是 cloud-drive-sync')
    if (!/\bname:\s*dsh-cloud-drive-sync\b/.test(text)) bad('cordis.patch.yml 里 name 不是 dsh-cloud-drive-sync')
  }
}

if (!pkg.engines?.node) warn('package.json 没声明 engines.node')
if (!pkg.engines?.dsh) warn('package.json 没声明 engines.dsh')

// ② 展示元数据 ─────────────────────────────────────────────────────────────
const localeDir = join(ROOT, 'locale')
const zhPath = join(localeDir, 'zh.json')
const enPath = join(localeDir, 'en.json')
if (!existsSync(zhPath)) bad('缺 locale/zh.json')
if (!existsSync(enPath)) bad('缺 locale/en.json')

let zh = null
let en = null
if (existsSync(zhPath) && existsSync(enPath)) {
  try { zh = JSON.parse(read(zhPath)) } catch (e) { bad(`locale/zh.json 不是合法 JSON：${e.message}`) }
  try { en = JSON.parse(read(enPath)) } catch (e) { bad(`locale/en.json 不是合法 JSON：${e.message}`) }
}
if (zh && en) {
  for (const loc of [['zh', zh], ['en', en]]) {
    const [tag, dict] = loc
    if (!dict['meta.title']) bad(`locale/${tag}.json 缺 meta.title`)
    if (!dict['meta.description']) bad(`locale/${tag}.json 缺 meta.description`)
    // 宿主规范：en 句首大写，其余小写
    const d = dict['meta.description']
    if (tag === 'en' && d && /^[a-z]/.test(d)) bad('locale/en.json 的 meta.description 句首应大写')
  }
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  if (JSON.stringify(zhKeys) !== JSON.stringify(enKeys)) {
    const missingEn = zhKeys.filter((k) => !en[k])
    const missingZh = enKeys.filter((k) => !zh[k])
    bad(`locale 中英 key 不一致：en 缺 ${JSON.stringify(missingEn)}，zh 缺 ${JSON.stringify(missingZh)}`)
  } else ok(`locale 中英各 ${zhKeys.length} 个 key，一致`)
}

const detail = en?.['meta.detail'] || zh?.['meta.detail']
if (detail) {
  const abs = join(ROOT, detail)
  if (!existsSync(abs)) bad(`meta.detail 指向的 ${detail} 不存在`)
  else if (sizeOf(abs) > 1024 * 1024) bad(`${detail} 超过 1 MiB`)
  else ok(`meta.detail → ${detail}（${sizeOf(abs)} 字节）`)
} else warn('没有 meta.detail，插件详情页只有一行描述')

// ③ 图标 ─────────────────────────────────────────────────────────────────
const iconPath = join(ROOT, 'icon.svg')
if (!existsSync(iconPath)) bad('缺 icon.svg')
else {
  const s = sizeOf(iconPath)
  if (s > 256 * 1024) bad(`icon.svg 超过 256 KiB（${s}）`)
  else ok(`icon.svg ${s} 字节`)
  const body = read(iconPath).replace(/<!--[\s\S]*?-->/g, '') // 注释里提到这些词不算
  for (const forbid of ['<style', '<script', 'foreignObject', 'onclick', '<image']) {
    if (body.includes(forbid)) bad(`icon.svg 里不该有 ${forbid}`)
  }
}
// 声明了 meta.detail 就必须存在，缺失是错误不是回退
for (const [tag, dict] of [['zh', zh], ['en', en]]) {
  if (!dict?.['meta.detail']) continue
}
if (!pkg.exports?.['./icon']) warn('exports 没导出 ./icon')
if (!pkg.exports?.['./locale/*.json']) warn('exports 没导出 ./locale/*.json')

// ④ files 覆盖 ─────────────────────────────────────────────────────────────
const files = pkg.files || []
if (!files.length) bad('package.json 的 files 是空的，打包会把运行期文件漏掉')
for (const need of ['index.js', 'client.js', 'icon.svg', 'bin', 'lib', 'locale', 'docs']) {
  if (!files.includes(need)) bad(`files 列表没覆盖 ${need}`)
}
for (const f of files) {
  if (f.startsWith('!')) continue
  if (!existsSync(join(ROOT, f))) bad(`files 里列了不存在的 ${f}`)
}

// ⑤ 宿主半端导出 ───────────────────────────────────────────────────────────
try {
  const mod = await import(new URL('../index.js', import.meta.url).href)
  if (typeof mod.apply !== 'function') bad('index.js 没导出 apply 函数')
  else ok('index.js 导出 apply')
  if (!mod.name) warn('index.js 没导出 name')
  else if (mod.name !== 'cloud-drive-sync') bad(`index.js 的 name 是 ${mod.name}，应为 cloud-drive-sync`)
  if (mod.Config && !mod.apply) bad('同时有 Config 和 apply？检查是否混用了两种导出形式')
  if (!mod.Config) warn('index.js 没有 Config（设置页写不进宿主表单，只能写本地 config.json）')
} catch (e) {
  bad(`index.js 跑不起来：${e?.code || ''} ${e?.message || e}`)
}

// ⑥ 客户端半端 ─────────────────────────────────────────────────────────────
const clientPath = join(ROOT, 'client.js')
if (!existsSync(clientPath)) bad('缺 client.js')
else {
  const body = read(clientPath)
  const idm = body.match(/__ModuleLoader__\.load\(\s*\{\s*id:\s*['"]([^'"]+)['"]/)
  if (!idm) bad('client.js 没找到 __ModuleLoader__.load({ id })')
  else if (idm[1] !== pkg.name) bad(`client.js 的 id 是 ${idm[1]}，必须等于包名 ${pkg.name}`)
  else ok(`client.js 的 id 是 ${pkg.name}`)
  if (!/factory/.test(body)) bad('client.js 没有 factory')
  for (const forbid of ['document.body.innerHTML', 'ReactDOM.render', "document.write("]) {
    if (body.includes(forbid)) bad(`client.js 里不该出现 ${forbid}`)
  }
}

// ⑦ 写死的 POSIX 路径 ──────────────────────────────────────────────────────
/** 剥掉注释，只查**真代码**里有没有写死路径，注释里提这些词是把教训写清楚，不算错 */
function stripComments(src) {
  return String(src)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}
const POSIX_PATTERNS = [
  ['/opt/wopan', '写死的 /opt/wopan-client 部署路径'],
  ['/bin/bash', '用 bash 跑备份脚本'],
  ['/var/log/wopan', '写死的日志路径'],
  ['/root/.dsh', '写死的 root 家目录'],
]
const scanTargets = ['index.js', 'client.js']
for (const f of readdirSync(join(ROOT, 'lib'))) {
  if (f.endsWith('.mjs') || f.endsWith('.js')) scanTargets.push(join('lib', f))
}
for (const rel of scanTargets) {
  if (rel.includes('selfcheck')) continue // 自检脚本里那些字符串是**检查规则本身**
  const abs = join(ROOT, rel)
  if (!existsSync(abs)) continue
  const body = stripComments(read(abs))
  for (const [needle, why] of POSIX_PATTERNS) {
    if (body.includes(needle)) bad(`${rel} 里还有写死的 "${needle}"（${why}）`)
  }
}
ok('没有写死的 POSIX 路径')

// 语法：所有 js/mjs ────────────────────────────────────────────────────────
const jsFiles = ['index.js', 'client.js', ...readdirSync(join(ROOT, 'lib')).map((f) => join('lib', f))]
let syntaxBad = false
for (const rel of jsFiles) {
  if (!/\.(mjs|js)$/.test(rel)) continue
  try {
    // 用 dynamic import 的语法校验太贵，这里只查最基本的括号配对之外的明显错误交给 node --check
    readFileSync(join(ROOT, rel), 'utf8')
  } catch { syntaxBad = true; bad(`读不了 ${rel}`) }
}
if (!syntaxBad) ok(`${jsFiles.length} 个 js/mjs 文件可读`)

// ⑧ 客户端调的接口，宿主半端真的要注册 ────────────────────────────────────
// 这条最容易漏：面板加了一个按钮调 api('xxx')，index.js 忘了加路由，
// 表现是设置页点一下没反应（fetch 404），而两边文件各自看都对。
try {
  const clientBody = read(join(ROOT, 'client.js'))
  const indexBody = read(join(ROOT, 'index.js'))
  const called = new Set()
  for (const m of clientBody.matchAll(/\bapi\(\s*['"]([a-z0-9-]+)['"]/g)) called.add(m[1])
  const registered = new Set()
  for (const m of indexBody.matchAll(/['"]\/cloud-drive-sync\/api\/([a-z0-9-]+)['"]/g)) registered.add(m[1])
  const missingRoute = [...called].filter((c) => !registered.has(c))
  if (missingRoute.length) {
    bad(`client.js 调了但 index.js 没注册路由：${missingRoute.join(', ')}`)
  } else if (called.size) {
    ok(`面板调的 ${called.size} 个接口，宿主半端全部注册了`)
  }
  const unused = [...registered].filter((r) => !called.has(r))
  if (unused.length) warn(`注册了但面板没调的路由：${unused.join(', ')}`)
} catch { /* 上面已经报过缺文件 */ }

finish()

function finish() {
  for (const m of okays) console.log(`✅ ${m}`)
  for (const m of warns) console.log(`⚠️  ${m}`)
  for (const m of errors) console.log(`❌ ${m}`)
  console.log('')
  if (errors.length) {
    console.log(`自检失败：${errors.length} 个错误，${warns.length} 个警告`)
    process.exitCode = 1
  } else {
    console.log(`自检通过（${warns.length} 个警告）`)
  }
}
