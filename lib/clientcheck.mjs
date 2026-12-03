#!/usr/bin/env node
/**
 * lib/clientcheck.mjs，在 Node 里把 client.js 的 factory 跑一遍
 * ============================================================================
 * client.js 是给浏览器执行的，改错了在 Node 侧完全看不出来，要么 --check 过、
 * 要么装进去设置页白屏。这个脚本用最小的 window/document/react 替身把它跑起来，
 * 检查 apply 期间真的做了这几件事：
 *   ① 注册了 locale 词典，且 zh/en 键集合一致
 *   ② 往 settings.section 注册了面板，id 是包名、order 有值
 *   ③ 样式走 ctx.effect 且返回了移除函数
 *
 * 用法：node lib/clientcheck.mjs
 * 退出码：0 通过；1 有错。
 * ============================================================================
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
const src = readFileSync(join(ROOT, 'client.js'), 'utf8')

const errors = []
const notes = []

// ── 浏览器替身 ──────────────────────────────────────────────────────────────
const reactStub = {
  createElement: (...a) => ({ type: a[0], props: a[1] ?? {}, children: a.slice(2) }),
  useCallback: (f) => f,
  useEffect: () => {},
  useMemo: (f) => f(),
  useRef: () => ({ current: null }),
  useState: (v) => [v, () => {}],
}

let captured = null
globalThis.window = { __ModuleLoader__: { load: (o) => { captured = o } } }

const styleEl = { setAttribute() {}, remove() {} }
globalThis.document = {
  createElement: () => styleEl,
  head: { appendChild() {} },
  querySelector: () => null,
}

try {
  // client.js 是 IIFE，靠 window.__ModuleLoader__ 自注册
  new Function('window', 'document', src)(globalThis.window, globalThis.document)
} catch (e) {
  console.error(`❌ client.js 执行抛错：${e?.message ?? e}`)
  process.exit(1)
}

if (!captured) {
  console.error('❌ client.js 没有调用 window.__ModuleLoader__.load()')
  process.exit(1)
}
if (captured.id !== pkg.name) errors.push(`id 是 ${captured.id}，必须等于包名 ${pkg.name}`)
if (typeof captured.factory !== 'function') errors.push('没有 factory')

const requireStub = (n) => {
  if (n === 'react') return reactStub
  throw new Error(`client.js require 了未预期的模块：${n}`)
}

let mod
try {
  mod = captured.factory(requireStub)
} catch (e) {
  errors.push(`factory 抛错：${e?.message ?? e}`)
}

if (mod) {
  if (typeof mod.apply !== 'function') errors.push('factory 没有返回 apply')
  if (!Array.isArray(mod.inject)) errors.push('factory 没有返回 inject 数组')
  else notes.push(`inject = ${JSON.stringify(mod.inject)}`)

  const seen = { locale: 0, slot: 0, effect: 0, zhKeys: null, enKeys: null, slotReg: null }
  const ctx = {
    effect: (fn, label) => {
      seen.effect++
      const dispose = fn()
      if (typeof dispose !== 'function') errors.push(`effect(${label}) 没返回清理函数`)
      notes.push(`effect: ${label}`)
      return dispose || (() => {})
    },
    on: () => () => {},
    get: () => undefined,
    inject: (deps, cb) => { notes.push(`inject: ${JSON.stringify(deps)}`); cb(Object.create(ctx)) },
    locale: {
      register: (ns, dict) => {
        seen.locale++
        if (ns !== pkg.name) errors.push(`locale 命名空间是 ${ns}，应等于包名`)
        seen.zhKeys = Object.keys(dict?.zh || {}).sort()
        seen.enKeys = Object.keys(dict?.en || {}).sort()
        if (!seen.zhKeys.length) errors.push('locale zh 词典是空的')
        const missEn = seen.zhKeys.filter((k) => !(k in (dict?.en || {})))
        const missZh = seen.enKeys.filter((k) => !(k in (dict?.zh || {})))
        if (missEn.length) errors.push(`locale en 缺 ${JSON.stringify(missEn)}`)
        if (missZh.length) errors.push(`locale zh 缺 ${JSON.stringify(missZh)}`)
        // 词典写了两份：client.js 里内联一份给面板用，locale/*.json 给宿主读
        // meta。两边漂了就会出现"面板上某个标签显示成 key 本身"。
        try {
          const fileZh = JSON.parse(readFileSync(join(ROOT, 'locale/zh.json'), 'utf8'))
          const fileKeys = Object.keys(fileZh).filter((k) => !k.startsWith('meta.'))
          seen.missingInCode = fileKeys.filter((k) => !seen.zhKeys.includes(k))
          seen.missingInFile = seen.zhKeys.filter((k) => !(k in fileZh))
          if (seen.missingInCode.length) {
            warnings.push(`locale/zh.json 有但 client.js 内联词典没有：${seen.missingInCode.join(', ')}`)
          }
          if (seen.missingInFile.length) {
            errors.push(`client.js 内联词典有但 locale/zh.json 没有：${seen.missingInFile.join(', ')}`)
          }
        } catch { /* 上面已报 */ }
        return () => {}
      },
      bind: (ns) => (k) => `${ns}:${k}`,
    },
    slots: {
      inject: (key, cb) => { notes.push(`slots.inject: ${key}`); cb() },
      register: (reg, comp) => {
        seen.slot++
        seen.slotReg = reg
        if (reg?.name !== 'settings.section') errors.push(`注册到了 ${reg?.name}，应为 settings.section`)
        if (typeof comp !== 'function') errors.push('slot 组件不是函数')
        return () => {}
      },
    },
  }

  try {
    mod.apply(ctx)
  } catch (e) {
    errors.push(`apply 抛错：${e?.stack || e?.message || e}`)
  }

  if (seen.locale === 0) errors.push('没有注册 locale 词典')
  if (seen.slot === 0) errors.push('没有注册设置页面板')
  if (seen.effect === 0) errors.push('没有 effect，样式不会被清理')

  if (seen.slotReg) {
    if (!seen.slotReg.id) errors.push('slot 注册缺 id')
    if (typeof seen.slotReg.order !== 'number') errors.push('slot 注册缺 order')
    if (!seen.slotReg.label) errors.push('slot 注册缺 label')
    notes.push(`slot: ${seen.slotReg.name}/${seen.slotReg.id} order=${seen.slotReg.order}`)
  }
}

// ── 结果 ────────────────────────────────────────────────────────────────────
for (const n of notes) console.log(`   · ${n}`)
console.log('')
if (errors.length) {
  for (const e of errors) console.log(`❌ ${e}`)
  console.log(`\n客户端半端检查失败：${errors.length} 个错误`)
  process.exitCode = 1
} else {
  console.log('✅ 客户端半端检查通过：factory 可执行、locale 齐、面板注册到 settings.section、样式有清理')
}
