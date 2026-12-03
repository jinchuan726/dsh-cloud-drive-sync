/**
 * dsh-cloud-drive-sync 的客户端半端（设置页面板）
 * ============================================================================
 * 渲染在 DSH 设置页的「联通云盘备份」一节里。
 *
 * 规范（来自 dsh-doc/references/ui-plugin.md）：
 *  · 这是懒加载 factory，`id` **必须等于包名** `dsh-cloud-drive-sync`；
 *  · React 从浏览器模块表取，不重复装；
 *  · 工厂里**不放副作用**：样式、监听一律在 apply 里用 ctx.effect 注册并返回 cleanup；
 *  · 所有可见文案走 client locale 服务（zh/en），别在 JSX 里写死中文。
 *
 * 样式一律用主题变量（`--dsw-alias-*`），亮/暗两套主题自动跟随 ，
 * 面板写死 `background:#fff` 和固定强调色时，暗色主题下会是一块刺眼的白板。
 * ============================================================================
 */
window.__ModuleLoader__.load({
  id: 'dsh-cloud-drive-sync',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const NS = 'dsh-cloud-drive-sync'

    /** 调宿主半端的私有接口 */
    const api = async (path, value = {}) => {
      const res = await fetch(`/cloud-drive-sync/api/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value ?? {}),
      })
      let json = null
      try { json = await res.json() } catch { json = null }
      if (!json) throw new Error(`接口无响应（HTTP ${res.status}）`)
      if (!json.ok) throw new Error(json.message || '请求失败')
      return json.value
    }

    const fmtSize = (n) => {
      const v = Number(n)
      if (!Number.isFinite(v) || v <= 0) return '—'
      const units = ['B', 'KB', 'MB', 'GB', 'TB']
      let i = 0
      let x = v
      while (x >= 1024 && i < units.length - 1) { x /= 1024; i += 1 }
      return `${x.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
    }

    const fmtTime = (s) => (s ? String(s) : '—')

    /** 小圆点状态灯 */
    const Dot = ({ tone }) => h('span', {
      style: {
        display: 'inline-block', width: 8, height: 8, borderRadius: 4, marginRight: 8,
        background: tone === 'ok' ? 'var(--dsw-alias-state-success-primary)'
          : tone === 'warn' ? 'var(--dsw-alias-state-warn-primary)'
            : tone === 'err' ? 'var(--dsw-alias-state-error-primary)'
              : 'var(--dsw-alias-state-idle-primary)',
      },
    })

    const Row = ({ label, children }) => h('div', {
      style: { display: 'flex', gap: 12, alignItems: 'baseline', minHeight: 24, marginBottom: 6 },
    }, [
      h('span', {
        key: 'k',
        style: { width: 96, flexShrink: 0, color: 'var(--dsw-alias-label-secondary)', fontSize: 13 },
      }, label),
      h('span', { key: 'v', style: { fontSize: 13, color: 'var(--dsw-alias-label-primary)', wordBreak: 'break-all' } }, children),
    ])

    const Box = ({ title, children, right }) => h('div', {
      style: {
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 10,
        padding: '14px 16px',
        marginBottom: 14,
        background: 'var(--dsw-alias-bg-layer-1)',
      },
    }, [
      h('div', {
        key: 'hd',
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
      }, [
        h('div', { key: 't', style: { fontSize: 14, fontWeight: 600, color: 'var(--dsw-alias-label-primary)' } }, title),
        right ? h('div', { key: 'r' }, right) : null,
      ]),
      h('div', { key: 'bd' }, children),
    ])

    const Input = ({ value, onChange, placeholder, type = 'text', width = 200 }) => h('input', {
      type,
      value: value ?? '',
      placeholder,
      onChange: (e) => onChange(e.target.value),
      style: {
        width, height: 30, padding: '0 10px', fontSize: 13,
        borderRadius: 8, outline: 'none',
        border: '1px solid var(--dsw-alias-border-l1)',
        background: 'var(--dsw-alias-bg-base)',
        color: 'var(--dsw-alias-label-primary)',
      },
    })

    const Button = ({ text, onClick, tone = 'primary', disabled, busy }) => h('button', {
      onClick,
      disabled: disabled || busy,
      style: {
        height: 30, padding: '0 14px', fontSize: 13, borderRadius: 8, cursor: disabled || busy ? 'not-allowed' : 'pointer',
        opacity: disabled || busy ? 0.55 : 1,
        border: tone === 'primary' ? 'none' : '1px solid var(--dsw-alias-border-l1)',
        background: tone === 'primary' ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-bg-layer-2)',
        color: tone === 'primary' ? '#fff' : 'var(--dsw-alias-label-primary)',
      },
    }, busy ? '…' : text)

    const Err = ({ text }) => (text ? h('div', {
      style: {
        marginTop: 8, fontSize: 12, lineHeight: 1.6,
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'var(--dsw-alias-bg-layer-2)',
        border: '1px solid var(--dsw-alias-border-l1)',
        borderRadius: 8, padding: '8px 10px', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
      },
    }, text) : null)

    // ── 登录 ──────────────────────────────────────────────────────────────
    function LoginCard({ status, onChanged, t }) {
      const [phone, setPhone] = useState('')
      const [code, setCode] = useState('')
      const [busy, setBusy] = useState('')
      const [err, setErr] = useState('')
      const [tip, setTip] = useState('')
      const [manual, setManual] = useState(false)
      const [token, setToken] = useState('')
      const [refreshToken, setRefreshToken] = useState('')

      const sendCode = async () => {
        setErr(''); setTip(''); setBusy('send')
        try {
          await api('send-code', { phone: phone.trim() })
          setTip(t('login.codeSent'))
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy('') }
      }
      const verify = async () => {
        setErr(''); setTip(''); setBusy('verify')
        try {
          await api('verify', { phone: phone.trim(), code: code.trim() })
          setTip(t('login.loggedIn'))
          setCode('')
          onChanged()
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy('') }
      }
      const saveToken = async () => {
        setErr(''); setTip(''); setBusy('token')
        try {
          await api('set-token', { access_token: token.trim(), refresh_token: refreshToken.trim() })
          setTip(t('login.saved'))
          setToken('')
          onChanged()
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy('') }
      }

      return h(Box, {
        title: t('login.title'),
        right: h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, [
          h(Dot, { key: 'd', tone: status?.logged_in ? 'ok' : 'warn' }),
          status?.logged_in ? t('state.loggedIn') : t('state.loggedOut'),
        ]),
      }, [
        status?.logged_in
          ? h('div', { key: 'acc', style: { fontSize: 13 } }, [
            h(Row, { key: 'p', label: t('account.phone') }, status?.account?.phone || '—'),
            h(Row, { key: 'u', label: t('account.used') },
              `${fmtSize(status?.account?.usedSize)} / ${fmtSize(status?.account?.totalSize)}`),
            h(Row, { key: 'f', label: t('account.quota') },
              h('span', {}, [
                h('span', { key: 'bar', style: {
                  display: 'inline-block', width: 160, height: 6, borderRadius: 3, marginRight: 8,
                  background: 'var(--dsw-alias-bg-layer-2)', verticalAlign: 'middle', overflow: 'hidden',
                } }, h('span', {
                  style: {
                    display: 'block', height: '100%',
                    width: `${Math.min(100, Math.round(((status?.account?.usedSize || 0) / (status?.account?.totalSize || 1)) * 100))}%`,
                    background: 'var(--dsw-alias-brand-primary)',
                  },
                })),
                `${Math.round(((status?.account?.usedSize || 0) / (status?.account?.totalSize || 1)) * 100)}%`,
              ])),
          ])
          : h('div', { key: 'form' }, [
            h('div', { key: 'p', style: { display: 'flex', gap: 8, marginBottom: 8, alignItems: 'center' } }, [
              h(Input, { key: 'i', value: phone, onChange: setPhone, placeholder: t('login.phonePlaceholder'), width: 180 }),
              h(Button, { key: 'b', text: t('button.sendCode'), onClick: sendCode, busy: busy === 'send', disabled: !/^1\d{10}$/.test(phone.trim()) }),
            ]),
            h('div', { key: 'c', style: { display: 'flex', gap: 8, alignItems: 'center' } }, [
              h(Input, { key: 'i', value: code, onChange: setCode, placeholder: t('login.codePlaceholder'), width: 180 }),
              h(Button, { key: 'b', text: t('button.verify'), onClick: verify, busy: busy === 'verify', disabled: !code.trim() }),
            ]),
          ]),
        tip ? h('div', { key: 'tip', style: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, tip) : null,
        h(Err, { key: 'err', text: err }),
        h('div', { key: 'mf', style: { marginTop: 10 } }, [
          h('button', {
            key: 'tg',
            onClick: () => setManual((v) => !v),
            style: { border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
          }, manual ? t('manual.hide') : t('manual.show')),
          manual ? h('div', { key: 'm', style: { marginTop: 8 } }, [
            h(Input, { key: 't', value: token, onChange: setToken, placeholder: t('manual.tokenPlaceholder'), width: 320 }),
            h('div', { key: 'sp', style: { height: 8 } }),
            h(Input, { key: 'r', value: refreshToken, onChange: setRefreshToken, placeholder: t('manual.refreshPlaceholder'), width: 320 }),
            h('div', { key: 'sp2', style: { height: 8 } }),
            h(Button, { key: 'b', text: t('manual.save'), onClick: saveToken, busy: busy === 'token', disabled: !token.trim() }),
          ]) : null,
        ]),
      ])
    }

    // ── 备份 ──────────────────────────────────────────────────────────────
    function BackupCard({ status, onChanged, t }) {
      const [busy, setBusy] = useState('')
      const [dryRun, setDryRun] = useState(false)
      const [err, setErr] = useState('')
      const [result, setResult] = useState(null)
      const [plan, setPlan] = useState(null)
      const [lines, setLines] = useState([])
      const logRef = useRef(null)

      const loadPlan = async () => {
        try { setPlan(await api('plan')) } catch (e) { setErr(String(e?.message || e)) }
      }
      const loadLog = async () => {
        try { const r = await api('log', { lines: 200 }); setLines(r.lines || []) } catch { /* 没日志就算了 */ }
      }
      useEffect(() => { loadPlan(); loadLog() }, [])

      const run = async () => {
        setErr(''); setBusy('run'); setResult(null)
        try {
          const r = await api('backup', { dry_run: dryRun })
          setResult(r)
          await loadLog()
          onChanged()
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy('') }
      }

      const last = result || status?.last_backup

      return h(Box, {
        title: t('backup.title'),
        right: h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, last ? [
          h(Dot, { key: 'd', tone: last.ok ? 'ok' : 'err' }),
          last.ok ? t('state.lastOk') : t('state.lastFail'),
        ] : t('state.neverRun')),
      }, [
        plan ? h('div', { key: 'plan', style: { marginBottom: 10 } }, [
          h(Row, { key: 'p', label: t('backup.plan') },
            t('backup.planSummary', {
              memory: plan.memory ? 1 : 0,
              sessions: plan.session_count || 0,
              config: (plan.config_files || []).length,
            })),
          h(Row, { key: 's', label: t('backup.sessionDays') }, t('backup.days', { n: plan.session_days })),
          h(Row, { key: 'r', label: t('backup.retention') }, t('backup.days', { n: plan.retention_days })),
          h(Row, { key: 'root', label: t('backup.root') }, plan.remote_root || 'dsh-backup'),
        ]) : null,
        h('div', { key: 'act', style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 } }, [
          h(Button, { key: 'b', text: last?.dry_run ? t('button.run') : t('button.run'), onClick: run, busy: busy === 'run' }),
          h('label', { key: 'l', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' } }, [
            h('input', { key: 'c', type: 'checkbox', checked: dryRun, onChange: (e) => setDryRun(e.target.checked), style: { marginRight: 6, verticalAlign: 'middle' } }),
            t('button.dryRun'),
          ]),
        ]),
        last ? h('div', { key: 'res', style: { marginBottom: 10 } }, [
          h(Row, { key: 't', label: t('backup.time') }, `${fmtTime(last.started_at)} → ${fmtTime(last.finished_at)}`),
          h(Row, { key: 'c', label: t('backup.counts') },
            t('backup.countsValue', { up: last.uploaded || 0, fail: last.failed || 0, skip: last.skipped || 0 })),
          last.error ? h(Row, { key: 'e', label: t('error.title') }, last.error) : null,
        ]) : null,
        h(Err, { key: 'err', text: err }),
        h('div', { key: 'log' }, [
          h('div', { key: 'lt', style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 } }, [
            h('span', { key: 'a', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, t('backup.log')),
            h('button', {
              key: 'b', onClick: loadLog,
              style: { border: 'none', background: 'none', padding: 0, cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
            }, t('button.refresh')),
          ]),
          h('pre', {
            key: 'p', ref: logRef,
            style: {
              margin: 0, maxHeight: 220, overflow: 'auto', fontSize: 11, lineHeight: 1.6,
              background: 'var(--dsw-alias-bg-layer-2)',
              border: '1px solid var(--dsw-alias-border-l1)',
              borderRadius: 8, padding: '8px 10px',
              color: 'var(--dsw-alias-label-secondary)',
              whiteSpace: 'pre-wrap', wordBreak: 'break-all',
            },
          }, lines.length ? lines.join('\n') : t('backup.noLog')),
        ]),
      ])
    }

    // ── 设置 ──────────────────────────────────────────────────────────────
    function SettingsCard({ status, onChanged, t }) {
      const c = status?.config || {}
      const [draft, setDraft] = useState(c)
      const [busy, setBusy] = useState(false)
      const [err, setErr] = useState('')
      const [tip, setTip] = useState('')
      useEffect(() => { setDraft(status?.config || {}) }, [status?.config?.hour, status?.config?.minute, status?.config?.autoBackup, status?.config?.autoSync])

      const save = async () => {
        setErr(''); setTip(''); setBusy(true)
        try {
          await api('config', {
            autoBackup: draft.autoBackup === true,
            hour: Number(draft.hour) || 0,
            minute: Number(draft.minute) || 0,
            sessionDays: Number(draft.sessionDays) || 7,
            retentionDays: Number(draft.retentionDays) || 14,
            rootDir: String(draft.rootDir || 'dsh-backup'),
            autoSync: draft.autoSync === true,
            tombstoneDays: Number(draft.tombstoneDays) || 30,
          })
          setTip(t('settings.saved'))
          onChanged()
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy(false) }
      }
      const num = (v) => String(v ?? '').replace(/[^\d]/g, '')

      return h(Box, { title: t('settings.title') }, [
        h(Row, { key: 'a', label: t('settings.auto') },
          h('label', { style: { cursor: 'pointer', fontSize: 13 } }, [
            h('input', {
              key: 'c', type: 'checkbox', checked: draft.autoBackup === true,
              onChange: (e) => setDraft({ ...draft, autoBackup: e.target.checked }),
              style: { marginRight: 6, verticalAlign: 'middle' },
            }),
            draft.autoBackup === true ? t('settings.autoOn') : t('settings.autoOff'),
          ])),
        h(Row, { key: 'sy', label: t('settings.autoSync') },
          h('label', { style: { cursor: 'pointer', fontSize: 13 } }, [
            h('input', {
              key: 'sc', type: 'checkbox', checked: draft.autoSync === true,
              onChange: (e) => setDraft({ ...draft, autoSync: e.target.checked }),
              style: { marginRight: 6, verticalAlign: 'middle' },
            }),
            draft.autoSync === true ? t('settings.autoOn') : t('settings.autoOff'),
          ])),
        h(Row, { key: 't', label: t('settings.time') }, h('div', { style: { display: 'flex', gap: 6, alignItems: 'center' } }, [
          h(Input, { key: 'h', value: num(draft.hour), onChange: (v) => setDraft({ ...draft, hour: v }), width: 52 }),
          h('span', { key: 's1', style: { color: 'var(--dsw-alias-label-secondary)' } }, ':'),
          h(Input, { key: 'm', value: num(draft.minute), onChange: (v) => setDraft({ ...draft, minute: v }), width: 52 }),
        ])),
        h(Row, { key: 's', label: t('backup.sessionDays') },
          h(Input, { value: num(draft.sessionDays), onChange: (v) => setDraft({ ...draft, sessionDays: v }), width: 80 })),
        h(Row, { key: 'r', label: t('backup.retention') },
          h(Input, { value: num(draft.retentionDays), onChange: (v) => setDraft({ ...draft, retentionDays: v }), width: 80 })),
        h(Row, { key: 'tb', label: t('settings.tombstoneDays') },
          h(Input, { value: num(draft.tombstoneDays), onChange: (v) => setDraft({ ...draft, tombstoneDays: v }), width: 80 })),
        h(Row, { key: 'root', label: t('backup.root') },
          h(Input, { value: draft.rootDir ?? '', onChange: (v) => setDraft({ ...draft, rootDir: v }), width: 200 })),
        h('div', { key: 'b', style: { marginTop: 4 } }, h(Button, { text: t('button.save'), onClick: save, busy })),
        tip ? h('div', { key: 'tip', style: { marginTop: 8, fontSize: 12, color: 'var(--dsw-alias-state-success-primary)' } }, tip) : null,
        h(Err, { key: 'err', text: err }),
      ])
    }

    // ── 双向同步 ──────────────────────────────────────────────────────────
    function SyncCard({ status, onChanged, t }) {
      const [busy, setBusy] = useState('')
      const [dryRun, setDryRun] = useState(false)
      const [err, setErr] = useState('')
      const [result, setResult] = useState(null)

      const run = async () => {
        setErr(''); setBusy('run'); setResult(null)
        try {
          const r = await api('sync', { dry_run: dryRun })
          setResult(r)
          onChanged()
        } catch (e) { setErr(String(e?.message || e)) } finally { setBusy('') }
      }

      const last = result || status?.last_sync
      const st = last?.stats || {}
      const actLine = (arr) => (arr || []).map((a) => `${a.action}: ${a.rel}`).join('\n')

      return h(Box, {
        title: t('sync.title'),
        right: h('span', { style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } }, last ? [
          h(Dot, { key: 'd', tone: last.ok ? 'ok' : 'err' }),
          last.ok ? t('sync.lastOk') : t('sync.lastFail'),
        ] : t('sync.neverRun')),
      }, [
        h('div', { key: 'desc', style: { marginBottom: 10, fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)' } }, t('sync.desc')),
        h('div', { key: 'act', style: { display: 'flex', gap: 10, alignItems: 'center', marginBottom: 10 } }, [
          h(Button, { key: 'b', text: t('sync.run'), onClick: run, busy: busy === 'run' }),
          h('label', { key: 'l', style: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer' } }, [
            h('input', { key: 'c', type: 'checkbox', checked: dryRun, onChange: (e) => setDryRun(e.target.checked), style: { marginRight: 6, verticalAlign: 'middle' } }),
            t('button.dryRun'),
          ]),
        ]),
        last ? h('div', { key: 'res' }, [
          h(Row, { key: 't', label: t('sync.time') }, fmtTime(last.at)),
          last.error ? h(Row, { key: 'e', label: t('error.title') }, last.error) : null,
          h(Row, { key: 'up', label: t('sync.uploads') }, String(st.uploads ?? 0)),
          h(Row, { key: 'down', label: t('sync.downloads') }, String(st.downloads ?? 0)),
          h(Row, { key: 'mg', label: t('sync.merges') }, String(st.merges ?? 0)),
          h(Row, { key: 'dl', label: t('sync.deletesLocal') }, String(st.deletes_local ?? 0)),
          h(Row, { key: 'dr', label: t('sync.deletesRemote') }, String(st.deletes_remote ?? 0)),
          h(Row, { key: 'cf', label: t('sync.conflicts') }, String((st.conflicts ?? 0) + (last.conflicts || []).length)),
          (last.conflicts || []).length
            ? h('details', { key: 'cfl', style: { marginTop: 6 } }, [
              h('summary', { key: 's', style: { cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-state-warning-primary)' } },
                t('sync.conflictList', { n: last.conflicts.length })),
              h('pre', {
                key: 'p',
                style: { margin: '6px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--dsw-alias-label-secondary)' },
              }, last.conflicts.map((c) => `${c.rel}: ${(c.conflicts ?? '?')} 处冲突${c.detail ? `（${c.detail.map((d) => d.at).join('、')}）` : ''}`).join('\n')),
            ])
            : null,
          (last.actions || []).length
            ? h('details', { key: 'acl', style: { marginTop: 6 } }, [
              h('summary', { key: 's2', style: { cursor: 'pointer', fontSize: 12, color: 'var(--dsw-alias-label-secondary)' } },
                t('sync.actionList', { n: last.actions.length })),
              h('pre', {
                key: 'p2',
                style: { margin: '6px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all', color: 'var(--dsw-alias-label-secondary)' },
              }, actLine(last.actions)),
            ])
            : null,
        ]) : null,
        h(Err, { key: 'err', text: err }),
      ])
    }

    // ── 面板主体 ──────────────────────────────────────────────────────────
    function Panel(props) {
      const ctx = props?.ctx
      const t = useMemo(() => {
        try { return ctx?.locale?.bind(NS) || ((k) => k) } catch { return (k) => k }
      }, [ctx])
      const [status, setStatus] = useState(null)
      const [err, setErr] = useState('')

      const refresh = useCallback(async () => {
        try {
          setStatus(await api('status'))
          setErr('')
        } catch (e) { setErr(String(e?.message || e)) }
      }, [])
      useEffect(() => { refresh() }, [refresh])

      return h('div', { style: { padding: '4px 0 8px', maxWidth: 720 } }, [
        h('div', { key: 'hd', style: { marginBottom: 12 } }, [
          h('div', { key: 't', style: { fontSize: 16, fontWeight: 600, color: 'var(--dsw-alias-label-primary)', marginBottom: 4 } }, t('heading.title')),
          h('div', { key: 'i', style: { fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-label-secondary)' } }, t('heading.intro')),
        ]),
        err ? h(Err, { key: 'e', text: err }) : null,
        h(LoginCard, { key: 'l', status, onChanged: refresh, t }),
        h(BackupCard, { key: 'b', status, onChanged: refresh, t }),
        h(SyncCard, { key: 'y', status, onChanged: refresh, t }),
        h(SettingsCard, { key: 's', status, onChanged: refresh, t }),
        h('div', { key: 'ft', style: { fontSize: 11, lineHeight: 1.8, color: 'var(--dsw-alias-label-secondary)' } }, [
          h('div', { key: 'f1' }, t('footer.home', { path: status?.home || '—' })),
          h('div', { key: 'f2' }, t('footer.tokens', { path: status?.tokens_file || '—' })),
          status?.notes?.length ? h('details', { key: 'f3', style: { marginTop: 6 } }, [
            h('summary', { key: 's', style: { cursor: 'pointer' } }, t('footer.diagnostics')),
            h('pre', {
              key: 'p',
              style: { margin: '6px 0 0', fontSize: 11, whiteSpace: 'pre-wrap', wordBreak: 'break-all' },
            }, status.notes.join('\n')),
          ]) : null,
        ]),
      ])
    }

    // ── 样式 ──────────────────────────────────────────────────────────────
    const CSS = `
.dsh-cloud-drive-sync-panel input[type="checkbox"] { accent-color: var(--dsw-alias-brand-primary); }
.dsh-cloud-drive-sync-panel ::-webkit-scrollbar { width: 8px; height: 8px; }
.dsh-cloud-drive-sync-panel ::-webkit-scrollbar-thumb {
  background: var(--dsw-alias-border-l2); border-radius: 4px;
}
`

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const style = document.createElement('style')
          style.setAttribute('data-plugin-css', 'dsh-cloud-drive-sync')
          style.textContent = CSS
          document.head.appendChild(style)
          return () => { try { style.remove() } catch { /* 已经没了 */ } }
        }, 'dsh-cloud-drive-sync 样式')

        ctx.locale.register(NS, {
          zh: {
            'sync.title': '双向同步',
            'sync.desc': '把人设、全部会话记录与记忆库在本地和联通云盘之间双向同步：本地改动上传、云端改动下载、文本冲突自动按行合并、删除通过墓碑在设备间传播。',
            'sync.run': '立即同步',
            'sync.lastOk': '上次同步成功',
            'sync.lastFail': '上次同步失败',
            'sync.neverRun': '还没同步过',
            'sync.time': '时间',
            'sync.uploads': '上传',
            'sync.downloads': '下载',
            'sync.merges': '自动合并',
            'sync.deletesLocal': '删除本地',
            'sync.deletesRemote': '删除云端',
            'sync.conflicts': '冲突',
            'sync.conflictList': '冲突明细（{n}），已在本地留 .conflict-ours / .conflict-theirs 两份',
            'sync.actionList': '动作明细（{n}）',
            'settings.autoSync': '每日随备份一起同步',
            'settings.tombstoneDays': '墓碑保留天数',
            'meta.title': '联通云盘备份',
            'meta.description': '把 DSH 的人设、最近会话与关键配置备份到联通云盘，支持每日定时与手动演练。',
            'section.label': '联通云盘备份',
            'heading.title': '联通云盘备份',
            'heading.intro': '把 DSH 的人设文件、最近 7 天的会话记录和关键配置打包上传到你自己的联通云盘。令牌只存在本机。',
            'state.loggedIn': '已登录',
            'state.loggedOut': '未登录',
            'state.lastOk': '上次成功',
            'state.lastFail': '上次失败',
            'state.neverRun': '从未备份',
            'button.sendCode': '发送验证码',
            'button.verify': '登录',
            'button.run': '立即备份',
            'button.dryRun': '演练（不上传）',
            'button.save': '保存设置',
            'button.refresh': '刷新',
            'login.title': '账号',
            'login.phonePlaceholder': '手机号',
            'login.codePlaceholder': '短信验证码',
            'login.codeSent': '验证码已发送，请查看手机短信',
            'login.loggedIn': '登录成功',
            'login.saved': '令牌已保存',
            'manual.show': '手动填入令牌',
            'manual.hide': '收起',
            'manual.tokenPlaceholder': 'access token',
            'manual.refreshPlaceholder': 'refresh token（可选）',
            'manual.save': '保存令牌',
            'account.phone': '手机号',
            'account.used': '已用 / 总量',
            'account.quota': '占用',
            'backup.title': '备份',
            'backup.plan': '内容',
            'backup.planSummary': '人设 {memory} 份、会话 {sessions} 个、配置 {config} 个',
            'backup.sessionDays': '会话范围',
            'backup.retention': '云端保留',
            'backup.days': '{n} 天',
            'backup.root': '云端根目录',
            'backup.time': '时间',
            'backup.counts': '结果',
            'backup.countsValue': '上传 {up} · 失败 {fail} · 跳过 {skip}',
            'backup.log': '日志',
            'backup.noLog': '还没有日志',
            'settings.title': '设置',
            'settings.auto': '每日自动备份',
            'settings.autoOn': '已开启',
            'settings.autoOff': '已关闭',
            'settings.time': '每天时间',
            'settings.saved': '已保存',
            'error.title': '错误',
            'footer.home': '数据目录：{path}',
            'footer.tokens': '令牌文件：{path}',
            'footer.diagnostics': '诊断信息',
          },
          en: {
            'sync.title': 'Two-way sync',
            'sync.desc': 'Sync persona, all session records and the memory store between this device and the cloud drive: local changes upload, cloud changes download, text conflicts merge line-wise, deletions propagate via tombstones.',
            'sync.run': 'Sync now',
            'sync.lastOk': 'Last sync OK',
            'sync.lastFail': 'Last sync failed',
            'sync.neverRun': 'Never synced',
            'sync.time': 'Time',
            'sync.uploads': 'Uploaded',
            'sync.downloads': 'Downloaded',
            'sync.merges': 'Auto-merged',
            'sync.deletesLocal': 'Deleted locally',
            'sync.deletesRemote': 'Deleted in cloud',
            'sync.conflicts': 'Conflicts',
            'sync.conflictList': 'Conflict details ({n}) - .conflict-ours / .conflict-theirs saved locally',
            'sync.actionList': 'Actions ({n})',
            'settings.autoSync': 'Sync daily with backup',
            'settings.tombstoneDays': 'Tombstone retention (days)',
            'meta.title': 'Wopan backup',
            'meta.description': 'Backs up your DSH persona, recent sessions and key config to Wopan cloud storage, on a daily schedule or on demand.',
            'section.label': 'Wopan backup',
            'heading.title': 'Wopan backup',
            'heading.intro': 'Uploads your DSH persona file, the last 7 days of sessions and key config to your own Wopan cloud drive. Tokens stay on this machine.',
            'state.loggedIn': 'Signed in',
            'state.loggedOut': 'Signed out',
            'state.lastOk': 'Last run OK',
            'state.lastFail': 'Last run failed',
            'state.neverRun': 'Never backed up',
            'button.sendCode': 'Send code',
            'button.verify': 'Sign in',
            'button.run': 'Back up now',
            'button.dryRun': 'Dry run',
            'button.save': 'Save',
            'button.refresh': 'Refresh',
            'login.title': 'Account',
            'login.phonePlaceholder': 'Phone number',
            'login.codePlaceholder': 'SMS code',
            'login.codeSent': 'Code sent, check your phone',
            'login.loggedIn': 'Signed in',
            'login.saved': 'Token saved',
            'manual.show': 'Enter token manually',
            'manual.hide': 'Hide',
            'manual.tokenPlaceholder': 'access token',
            'manual.refreshPlaceholder': 'refresh token (optional)',
            'manual.save': 'Save token',
            'account.phone': 'Phone',
            'account.used': 'Used / total',
            'account.quota': 'Usage',
            'backup.title': 'Backup',
            'backup.plan': 'Contents',
            'backup.planSummary': '{memory} persona, {sessions} sessions, {config} config files',
            'backup.sessionDays': 'Session range',
            'backup.retention': 'Cloud retention',
            'backup.days': '{n} days',
            'backup.root': 'Remote root',
            'backup.time': 'Time',
            'backup.counts': 'Result',
            'backup.countsValue': '{up} uploaded · {fail} failed · {skip} skipped',
            'backup.log': 'Log',
            'backup.noLog': 'No log yet',
            'settings.title': 'Settings',
            'settings.auto': 'Daily auto backup',
            'settings.autoOn': 'On',
            'settings.autoOff': 'Off',
            'settings.time': 'Run at',
            'settings.saved': 'Saved',
            'error.title': 'Error',
            'footer.home': 'Data directory: {path}',
            'footer.tokens': 'Token file: {path}',
            'footer.diagnostics': 'Diagnostics',
          },
        })

        const locale = ctx.locale.bind(NS)
        const tt = (key, vars) => {
          let s = locale(key)
          if (s === key && typeof s === 'string') s = key
          if (vars && typeof s === 'string') {
            for (const [k, v] of Object.entries(vars)) s = s.replace(new RegExp(`\\{${k}\\}`, 'g'), String(v))
          }
          return s
        }

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-cloud-drive-sync',
          order: 26,
          locale: NS,
          label: () => tt('section.label'),
        }, (props) => h('div', { className: 'dsh-cloud-drive-sync-panel' }, h(Panel, { ...props, ctx: { locale: ctx.locale } }))))
      },
    }
  },
})
