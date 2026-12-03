/**
 * lib/merge.test.mjs：merge3 的自测（node lib/merge.test.mjs 直接跑）
 * 零依赖、无断言库，失败即 process.exitCode=1 并打印用例名。
 */
import { merge3 } from './merge.mjs'

let failed = 0
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want)
  if (g === w) console.log(`  ✅ ${name}`)
  else { failed++; console.error(`  ❌ ${name}\n     got:  ${g}\n     want: ${w}`) }
}

console.log('merge3 自测')

// 1. 只有本地改了 → 取本地
eq('只本地改', merge3('a\nb\nc', 'a\nB\nc', 'a\nb\nc'), { status: 'ours', text: 'a\nB\nc', conflicts: 0 })

// 2. 只有云端改了 → 取云端
eq('只云端改', merge3('a\nb\nc', 'a\nb\nc', 'a\nX\nc'), { status: 'theirs', text: 'a\nX\nc', conflicts: 0 })

// 3. 两边都没改
eq('都没改', merge3('a\nb', 'a\nb', 'a\nb').status, 'merged')

// 4. 两边改成一样
eq('两边改成一样', merge3('a\nb', 'a\nZ', 'a\nZ').text, 'a\nZ')

// 5. 各改各的行 → 自动合并
const r5 = merge3('a\nb\nc', 'A\nb\nc', 'a\nb\nC')
eq('各改各行 status', r5.status, 'merged')
eq('各改各行 text', r5.text, 'A\nb\nC')

// 6. 两边各自在尾部追加（JSONL 典型场景）→ 都保留
const r6 = merge3('l1\n', 'l1\nl2-ours\n', 'l1\nl2-theirs\n')
eq('两边尾部追加', r6.text, 'l1\nl2-ours\nl2-theirs\n') // base 'l1\n' 本身带结尾换行，'' 行保留

// 7. 一边删一边没动 → 删
eq('一边删一边没动', merge3('a\nb\nc', 'a\nc', 'a\nb\nc').text, 'a\nc')

// 8. 一边删一边改同一行 → 冲突（保守保留被改版本）
const r8 = merge3('a\nb\nc', 'a\nc', 'a\nB2\nc')
eq('删改冲突 status', r8.status, 'conflict')
eq('删改冲突保留被改版', r8.text, 'a\nB2\nc')

// 9. 同一行两边改成不同 → 冲突
const r9 = merge3('a\nb\nc', 'a\nO\nc', 'a\nT\nc')
eq('同行异改 status', r9.status, 'conflict')
eq('同行异改 conflicts', r9.conflicts, 1)

// 10. CRLF 归一
eq('CRLF 归一', merge3('a\r\nb', 'a\nB', 'a\r\nb').status, 'ours')

// 11. base 为空、两边各插入
const r11 = merge3('', 'x1\nx2', 'y1')
eq('空 base 追加', r11.text, 'x1\nx2\ny1')

// 12. 两边在中间不同位置插入
const r12 = merge3('a\nb\nc', 'a\nINS-1\nb\nc', 'a\nb\nINS-2\nc')
eq('中间插入 status', r12.status, 'merged')
eq('中间插入 text', r12.text, 'a\nINS-1\nb\nINS-2\nc')

console.log(failed ? `\n${failed} 个用例失败` : '\n全部通过')
if (failed) process.exitCode = 1
