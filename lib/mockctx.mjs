#!/usr/bin/env node
/**
 * lib/mockctx.mjs：假 ctx，用来在没有 DSH 宿主的情况下把 apply() 跑一遍
 * ============================================================================
 * 目的：抓"装进去才发现"的激活期崩溃：工具重名、effect 不返回 cleanup、
 * 路由注册抛错、设置页拿不到 locale……这些在 apply 阶段就会炸，
 * 而在真宿主里炸了只显示 `1 entry did not activate`，看不出哪里。
 *
 * 用法：
 *   node lib/mockctx.mjs                 # 跑一遍 apply，打印注册了什么
 *   node lib/mockctx.mjs --tool wopan_status   # 顺便真调一个工具
 *   node lib/mockctx.mjs --route /cloud-drive-sync/api/status
 *
 * 退出码：0 通过；1 有错。
 * ============================================================================
 */
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

const args = process.argv.slice(2)
const argOf = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : null }

const errors = []
const log = []
const tools = new Map()
const routes = new Map()
const effects = []

const record = (m) => { log.push(m) }

/** 最小的 ctx 替身：只实现插件真正会碰到的那几个接口 */
function makeCtx() {
  const disposers = []

  const ctx = {
    /** 插件注册的所有资源都要能被清理 */
    effect(fn, label) {
      const dispose = fn()
      if (dispose !== undefined && typeof dispose !== 'function') {
        errors.push(`effect(${label}) 返回了 ${typeof dispose}，应该是函数或 undefined`)
      }
      if (dispose) disposers.push(dispose)
      effects.push(label)
      return dispose || (() => {})
    },
    on() { return () => {} },
    get(name) {
      if (name === 'webServer') return webServerStub()
      return undefined
    },
    inject(deps, cb) {
      record(`inject(${JSON.stringify(deps)})`)
      // 模拟"服务都可用"的情形
      const services = {}
      for (const d of deps) services[d] = d === 'webServer' ? webServerStub() : {}
      const sub = Object.create(ctx)
      sub.get = (n) => services[n] ?? ctx.get(n)
      const ret = cb(sub)
      if (typeof ret === 'function') disposers.push(ret)
    },
    tools: {
      register(def, options) {
        if (!def?.name) errors.push('tools.register 收到了没有 name 的定义')
        if (tools.has(def.name)) errors.push(`工具重名：${def.name}`)
        tools.set(def.name, def)
        record(`tool: ${def.name}`)
        return () => tools.delete(def.name)
      },
    },
    settings: {
      describe: () => [],
      update: async () => { throw new Error('mock: 没有宿主设置行') },
    },
    logger: {
      info: (...a) => record(`info: ${a.join(' ')}`),
      warn: (...a) => record(`warn: ${a.join(' ')}`),
      error: (...a) => record(`error: ${a.join(' ')}`),
      debug: () => {},
    },
  }

  ctx.__disposers = disposers
  return ctx
}

function webServerStub() {
  return {
    register(route) {
      if (!route?.path) errors.push('webServer.register 收到了没有 path 的路由')
      if (!['exact', 'prefix'].includes(route.kind)) errors.push(`路由 kind 非法：${route.kind}`)
      if (routes.has(route.path)) errors.push(`路由重复注册：${route.path}`)
      routes.set(route.path, route)
      record(`route: ${route.kind} ${route.path}`)
      return () => routes.delete(route.path)
    },
  }
}

// ── 跑 apply ────────────────────────────────────────────────────────────────
const mod = await import(new URL('../index.js', import.meta.url).href)
if (typeof mod.apply !== 'function') {
  console.error('❌ index.js 没有导出 apply')
  process.exit(1)
}

const ctx = makeCtx()
try {
  await mod.apply(ctx, { enabled: true })
} catch (e) {
  errors.push(`apply 抛错：${e?.stack || e?.message || e}`)
}

// ── 结果 ────────────────────────────────────────────────────────────────────
console.log(`\n注册了 ${tools.size} 个工具、${routes.size} 条路由、${effects.length} 个 effect\n`)
console.log(`工具：${[...tools.keys()].join(', ')}`)
console.log(`路由：${[...routes.keys()].join(', ')}`)
console.log(`effect：${effects.join(', ')}`)

if (tools.size === 0) errors.push('一个工具都没注册：inject 数组或 ctx 形状对不上')
if (effects.length === 0) errors.push('没有 effect：定时器和样式都不会被清理')

// ── 可选：真调一个工具 ──────────────────────────────────────────────────────
const toolName = argOf('--tool')
if (toolName) {
  const def = tools.get(toolName)
  if (!def) {
    errors.push(`没有这个工具：${toolName}`)
  } else {
    console.log(`\n调用 ${toolName}({})\n`)
    try {
      const out = await def.execute({}, { signal: new AbortController().signal })
      console.log(JSON.stringify(out, null, 2).slice(0, 4000))
    } catch (e) {
      // guard 会兜住异常并返回 {ok:false}，能抛到这里说明兜底也失效了
      errors.push(`${toolName} 抛到了外层（guard 失效）：${e?.message ?? e}`)
    }
  }
}

// ── 可选：真打一条路由 ──────────────────────────────────────────────────────
const routePath = argOf('--route')
if (routePath) {
  const r = routes.get(routePath)
  if (!r) {
    errors.push(`没有这条路由：${routePath}`)
  } else {
    console.log(`\n请求 ${routePath}\n`)
    const req = Readable.from([Buffer.from(JSON.stringify({}))])
    req.method = 'POST'
    req.headers = { 'content-type': 'application/json' }
    let body = ''
    const res = {
      statusCode: 0,
      writeHead(code) { this.statusCode = code },
      end(chunk) { body += chunk ?? '' },
    }
    try {
      await r.handler(req, res)
      await new Promise((r2) => setTimeout(r2, 50))
      console.log(`HTTP ${res.statusCode}`)
      console.log(body.slice(0, 4000) || '(空响应)')
      if (!body) errors.push(`${routePath} 返回空响应`)
    } catch (e) {
      errors.push(`${routePath} 抛错：${e?.message ?? e}`)
    }
  }
}

// ── cleanup 必须幂等且不抛 ──────────────────────────────────────────────────
for (const d of ctx.__disposers) {
  try { await d() } catch (e) { errors.push(`dispose 抛错：${e?.message ?? e}`) }
}
record('cleanup 完成')

console.log('')
if (errors.length) {
  for (const e of errors) console.log(`❌ ${e}`)
  console.log(`\n模拟激活失败：${errors.length} 个错误`)
  process.exitCode = 1
} else {
  console.log('✅ 模拟激活通过：apply 不抛、资源都注册了、cleanup 不抛')
}
