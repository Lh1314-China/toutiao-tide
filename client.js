/**
 * toutiao-tide 的客户端半边：左侧栏入口 + 「头条潮」面板（v0.1.0）。
 * 版式参考 B 站鱼塘风格的整页面板（左侧栏图标、顶部快捷开关、7 个标签），代码为本插件原创重写。
 * 数据全部走宿主路由 /__tt/*；面板自己不直接请求头条站，也不读 cookie。
 * 宿主 slots：sidebar.panellist（左侧栏图标）+ main（整页面板）。
 * 宿主若另有 aside.character-panel 等侧栏位，本版不主动注册，避免与其它面板抢位置。
 */
;(() => {
  const loader = typeof window !== 'undefined' ? window.__ModuleLoader__ : null;
  if (!loader || typeof loader.load !== 'function') {
    if (typeof console !== 'undefined') console.warn('[toutiao-tide] __ModuleLoader__ 缺失，客户端面板未加载');
    return;
  }
  loader.load({
  id: 'toutiao-tide',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const PANEL_ID = 'toutiao-tide'
    const VERSION = '0.1.0'
    const TABS = [
      { id: 'history', label: '历史' },
      { id: 'memory', label: '记忆' },
      { id: 'diary', label: '日记' },
      { id: 'hot', label: '热榜' },
      { id: 'discover', label: '发现' },
      { id: 'publish', label: '发布' },
      { id: 'settings', label: '设置' },
    ]
    const LIKE_RULES = [
      { id: 'strict', label: '严格（≥24 字且标题≥8 字）' },
      { id: 'standard', label: '标准（≥12 字且标题≥6 字）' },
      { id: 'loose', label: '宽松（非广告即可）' },
    ]
    const COMMENT_MODES = [
      { id: 'off', label: '只扫不回' },
      { id: 'whitelist', label: '只回白名单' },
      { id: 'all', label: '回所有非垃圾评论' },
    ]

    const TT_CSS = `
.tt {
  --tt-text: var(--dsw-alias-label-primary, var(--dsh-text-primary, #1f2328));
  --tt-sub: var(--dsw-alias-label-secondary, var(--dsh-text-secondary, #6b7280));
  --tt-faint: var(--dsw-alias-label-tertiary, #9aa1ab);
  --tt-border: var(--dsw-alias-border-primary, var(--dsh-border-color, #e5e7eb));
  --tt-card: var(--dsw-alias-bg-layer-1, var(--dsh-bg-elevated, #ffffff));
  --tt-soft: var(--dsw-alias-bg-layer-2, var(--dsh-bg-muted, #f3f4f6));
  --tt-accent: var(--dsw-alias-brand-primary, #d7261e);
  --tt-ok: var(--dsw-alias-success, #15803d);
  --tt-bad: var(--dsw-alias-danger, #b42318);
  --tt-warn: var(--dsw-alias-warning, #b45309);
  height: 100%;
  overflow-y: auto;
  overflow-x: hidden;
  box-sizing: border-box;
  padding: 18px 20px 30px;
  color: var(--tt-text);
  font-size: 13px;
  line-height: 1.55;
}
.tt *, .tt *::before, .tt *::after { box-sizing: border-box; }
.tt-inner { max-width: 1220px; margin: 0 auto; min-width: 0; }
.tt-card { background: var(--tt-card); border: 1px solid var(--tt-border); border-radius: 12px; padding: 14px 16px; margin-top: 12px; min-width: 0; }
.tt-hero { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; }
.tt-hero-main { display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1 1 280px; }
.tt-title { font-size: 20px; font-weight: 700; letter-spacing: 0.5px; }
.tt-sub { color: var(--tt-sub); font-size: 12px; }
.tt-faint { color: var(--tt-faint); font-size: 12px; }
.tt-bad { color: var(--tt-bad); }
.tt-ok { color: var(--tt-ok); }
.tt-warn { color: var(--tt-warn); }
.tt-badges { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.tt-badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; border: 1px solid var(--tt-border); background: var(--tt-soft); font-size: 12px; color: var(--tt-sub); white-space: nowrap; }
.tt-badge.ok { color: var(--tt-ok); border-color: currentColor; background: transparent; }
.tt-badge.bad { color: var(--tt-bad); border-color: currentColor; background: transparent; }
.tt-badge.warn { color: var(--tt-warn); border-color: currentColor; background: transparent; }
.tt-badge.accent { color: var(--tt-accent); border-color: currentColor; background: transparent; }
.tt-quick { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.tt-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; padding-bottom: 8px; border-bottom: 1px solid var(--tt-border); }
.tt-tab { border: 1px solid transparent; background: transparent; color: var(--tt-sub); padding: 6px 14px; border-radius: 999px; cursor: pointer; font-size: 13px; }
.tt-tab:hover { background: var(--tt-soft); color: var(--tt-text); }
.tt-tab.on { background: var(--tt-accent); color: #fff; font-weight: 600; }
.tt-btn { display: inline-flex; align-items: center; justify-content: center; gap: 4px; padding: 5px 12px; border-radius: 8px; border: 1px solid var(--tt-border); background: var(--tt-card); color: var(--tt-text); cursor: pointer; font-size: 12px; line-height: 1.4; }
.tt-btn:hover { border-color: var(--tt-accent); color: var(--tt-accent); }
.tt-btn:disabled { opacity: 0.5; cursor: default; }
.tt-btn.primary { background: var(--tt-accent); border-color: var(--tt-accent); color: #fff; }
.tt-btn.primary:hover { opacity: 0.92; color: #fff; }
.tt-btn.danger { color: var(--tt-bad); border-color: var(--tt-bad); }
.tt-btn.sm { padding: 3px 8px; font-size: 12px; }
.tt-riskbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-top: 12px; padding: 10px 14px; border-radius: 10px; border: 1px solid var(--tt-bad); background: color-mix(in srgb, var(--tt-bad) 8%, transparent); color: var(--tt-bad); }
.tt-toast { margin-top: 10px; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--tt-border); background: var(--tt-soft); font-size: 12px; word-break: break-word; }
.tt-toast.ok { color: var(--tt-ok); border-color: var(--tt-ok); }
.tt-toast.err { color: var(--tt-bad); border-color: var(--tt-bad); }
.tt-grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); margin-top: 12px; }
.tt-stat { background: var(--tt-card); border: 1px solid var(--tt-border); border-radius: 12px; padding: 12px 14px; }
.tt-stat-num { font-size: 22px; font-weight: 700; line-height: 1.2; }
.tt-stat-label { color: var(--tt-sub); font-size: 12px; margin-top: 2px; }
.tt-section-title { font-weight: 600; font-size: 14px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.tt-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
.tt-item { border: 1px solid var(--tt-border); border-radius: 10px; padding: 10px 12px; background: var(--tt-card); min-width: 0; }
.tt-item-title { font-weight: 600; font-size: 13px; word-break: break-word; }
.tt-item-text { color: var(--tt-sub); font-size: 12px; word-break: break-word; white-space: pre-wrap; margin-top: 3px; }
.tt-item-meta { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-top: 6px; color: var(--tt-faint); font-size: 12px; }
.tt-empty { color: var(--tt-faint); text-align: center; padding: 22px 8px; font-size: 12px; }
.tt-bars { display: flex; align-items: flex-end; gap: 8px; height: 96px; margin-top: 12px; }
.tt-bar-col { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: flex-end; gap: 4px; height: 100%; min-width: 0; }
.tt-bar { width: 100%; max-width: 34px; border-radius: 5px 5px 0 0; background: var(--tt-accent); opacity: 0.85; min-height: 2px; }
.tt-bars-axis { display: flex; gap: 8px; margin-top: 4px; }
.tt-bar-label { flex: 1; text-align: center; font-size: 11px; color: var(--tt-faint); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.tt-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.tt-chip { padding: 2px 9px; border-radius: 999px; background: var(--tt-soft); border: 1px solid var(--tt-border); font-size: 12px; color: var(--tt-sub); }
.tt-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 8px; }
.tt-field { display: flex; flex-direction: column; gap: 4px; margin-top: 8px; min-width: 0; }
.tt-field > span { color: var(--tt-sub); font-size: 12px; }
.tt-input, .tt-textarea, .tt-select { width: 100%; padding: 6px 10px; border-radius: 8px; border: 1px solid var(--tt-border); background: var(--tt-card); color: var(--tt-text); font-size: 13px; font-family: inherit; }
.tt-textarea { min-height: 84px; resize: vertical; }
.tt-input:focus, .tt-textarea:focus, .tt-select:focus { outline: 1px solid var(--tt-accent); border-color: var(--tt-accent); }
.tt-switch { display: inline-flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 999px; border: 1px solid var(--tt-border); background: var(--tt-soft); cursor: pointer; font-size: 12px; color: var(--tt-text); }
.tt-switch-dot { width: 22px; height: 12px; border-radius: 999px; background: var(--tt-faint); position: relative; transition: background 0.15s; }
.tt-switch-dot::after { content: ''; position: absolute; top: 1px; left: 1px; width: 10px; height: 10px; border-radius: 50%; background: #fff; transition: left 0.15s; }
.tt-switch.on .tt-switch-dot { background: var(--tt-accent); }
.tt-switch.on .tt-switch-dot::after { left: 11px; }
.tt-switch:disabled { opacity: 0.5; cursor: default; }
.tt-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 8px; }
.tt-hr { border: 0; border-top: 1px solid var(--tt-border); margin: 14px 0 4px; }
.tt-mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; word-break: break-all; }
.tt-pre { white-space: pre-wrap; word-break: break-word; background: var(--tt-soft); border: 1px solid var(--tt-border); border-radius: 8px; padding: 10px 12px; font-size: 12px; margin: 8px 0 0; max-height: 300px; overflow: auto; }
.tt-check { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; cursor: pointer; }
.tt-riskitem { font-size: 12px; color: var(--tt-sub); }
.tt-hlink { color: var(--tt-accent); text-decoration: none; }
.tt-hlink:hover { text-decoration: underline; }
@media (prefers-color-scheme: dark) {
  .tt-btn.primary, .tt-tab.on { color: #fff; }
}
`

    // ── HTTP 小工具：只在 HTTP 失败或 ok===false 且带 error 时抛错 ─────────
    const errText = (e) => (e && e.message ? String(e.message) : String(e))

    async function parseRes(r) {
      let j = null
      try {
        j = await r.json()
      } catch (_e) {
        j = null
      }
      if (!r.ok) {
        const m = j && typeof j === 'object' && (j.error || j.message)
        const code = j && typeof j === 'object' && j.code ? '[' + j.code + '] ' : ''
        throw new Error(code + (m || ('HTTP ' + r.status)))
      }
      if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('返回不是 JSON 对象')
      if (j.ok === false && j.error) throw new Error(String(j.error))
      return j
    }

    async function getJson(path) {
      const r = await fetch(path, { headers: { Accept: 'application/json' } })
      return parseRes(r)
    }

    async function postJson(path, body) {
      const r = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body && typeof body === 'object' ? body : {}),
      })
      return parseRes(r)
    }

    const hhmm = (v) => {
      if (!v) return ''
      const d = new Date(v)
      if (Number.isNaN(d.getTime())) return String(v)
      const p = (n) => String(n).padStart(2, '0')
      return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
    }

    // ── 小部件 ────────────────────────────────────────────────────────────
    // 默认图标：蓝发少女头像（内嵌 256px JPEG data URL，离线可用；不依赖外部 URL）
    const TIDE_ICON_SRC = 'data:image/jpeg;base64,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'
    function TideIcon(props) {
      const size = Number(props && props.size) || 24
      return h('img', {
        src: TIDE_ICON_SRC,
        width: size,
        height: size,
        alt: '头条潮',
        'aria-label': '头条潮',
        role: 'img',
        style: { width: size + 'px', height: size + 'px', borderRadius: '50%', objectFit: 'cover', display: 'block' },
      })
    }

    function Btn(props) {
      const { kind, sm, children, ...rest } = props
      return h('button', { type: 'button', className: 'tt-btn' + (kind ? ' ' + kind : '') + (sm ? ' sm' : ''), ...rest }, children)
    }

    function Switch(props) {
      const { on, onChange, label, disabled } = props
      return h(
        'button',
        { type: 'button', className: 'tt-switch' + (on ? ' on' : ''), disabled: !!disabled, onClick: () => onChange(!on), 'aria-pressed': !!on },
        h('span', { className: 'tt-switch-dot' }),
        h('span', null, label),
      )
    }

    function Card(props) {
      const { title, extra, children, style } = props
      return h(
        'section',
        { className: 'tt-card', style },
        title ? h('div', { className: 'tt-section-title' }, h('span', null, title), extra ? h('span', { className: 'tt-badges' }, extra) : null) : null,
        children,
      )
    }

    function Field(props) {
      const { label, children } = props
      return h('label', { className: 'tt-field' }, h('span', null, label), children)
    }

    function Empty(props) {
      return h('div', { className: 'tt-empty' }, props.children || '暂无数据')
    }

    function ErrorBox(props) {
      if (!props.text) return null
      return h('div', { className: 'tt-toast err', role: 'alert' }, props.text)
    }

    // ── 主面板 ────────────────────────────────────────────────────────────
    function Panel() {
      const [tab, setTab] = React.useState('history')
      const [pond, setPond] = React.useState(null)
      const [loading, setLoading] = React.useState(true)
      const [loadErr, setLoadErr] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [toast, setToast] = React.useState(null)
      const toastTimer = React.useRef(null)

      // 热榜
      const [hotItems, setHotItems] = React.useState(null)
      const [hotErr, setHotErr] = React.useState('')
      const [hotBusy, setHotBusy] = React.useState(false)
      // 发现
      const [searchQ, setSearchQ] = React.useState('')
      const [searchRes, setSearchRes] = React.useState(null)
      const [searchErr, setSearchErr] = React.useState('')
      const [detailType, setDetailType] = React.useState('article')
      const [detailId, setDetailId] = React.useState('')
      const [detailRes, setDetailRes] = React.useState(null)
      const [detailErr, setDetailErr] = React.useState('')
      const [commentsId, setCommentsId] = React.useState('')
      const [commentsRes, setCommentsRes] = React.useState(null)
      const [commentsErr, setCommentsErr] = React.useState('')
      const [interactConfirm, setInteractConfirm] = React.useState(false)
      const [interactMsg, setInteractMsg] = React.useState('')
      const [interactTarget, setInteractTarget] = React.useState('')
      const [interactText, setInteractText] = React.useState('')
      const [interactReplyTo, setInteractReplyTo] = React.useState('')
      // 发布
      const [wtText, setWtText] = React.useState('')
      const [wtImages, setWtImages] = React.useState('')
      const [wtDry, setWtDry] = React.useState(true)
      const [wtConfirm, setWtConfirm] = React.useState(false)
      const [wtRes, setWtRes] = React.useState(null)
      const [wtErr, setWtErr] = React.useState('')
      const [wtBusy, setWtBusy] = React.useState(false)
      const [artTitle, setArtTitle] = React.useState('')
      const [artBody, setArtBody] = React.useState('')
      const [artCoverMode, setArtCoverMode] = React.useState('single')
      const [artCovers, setArtCovers] = React.useState('')
      const [artCategory, setArtCategory] = React.useState('')
      const [artTags, setArtTags] = React.useState('')
      const [artDry, setArtDry] = React.useState(true)
      const [artConfirm, setArtConfirm] = React.useState(false)
      const [artRes, setArtRes] = React.useState(null)
      const [artErr, setArtErr] = React.useState('')
      const [artBusy, setArtBusy] = React.useState(false)
      // 日记归档
      const [archMonths, setArchMonths] = React.useState(null)
      const [archMonth, setArchMonth] = React.useState('')
      const [archContent, setArchContent] = React.useState('')
      const [archErr, setArchErr] = React.useState('')
      // 设置里的懒加载区
      const [logs, setLogs] = React.useState(null)
      const [apiList, setApiList] = React.useState(null)
      const [apiLoaded, setApiLoaded] = React.useState(false)
      const [routesInfo, setRoutesInfo] = React.useState(null)
      const [routesErr, setRoutesErr] = React.useState('')
      const [modelTestMsg, setModelTestMsg] = React.useState('')
      const [modelKeyInput, setModelKeyInput] = React.useState('')
      const [modelKeyMsg, setModelKeyMsg] = React.useState('')
      const [sessions, setSessions] = React.useState(null)
      const [wakeMsg, setWakeMsg] = React.useState('')
      // 面板内扫码登录
      const [loginQr, setLoginQr] = React.useState(null)
      const [loginHint, setLoginHint] = React.useState('')
      const [loginOut, setLoginOut] = React.useState('')
      const loginTimerRef = React.useRef(null)
      const loginPollCountRef = React.useRef(0)
      const loginPollingRef = React.useRef(false)
      const loginFailRef = React.useRef(0)
      const loginAliveRef = React.useRef(true)
      const stopLoginTimer = React.useCallback(() => {
        if (loginTimerRef.current) {
          clearInterval(loginTimerRef.current)
          loginTimerRef.current = null
        }
      }, [])

      React.useEffect(() => () => {
        if (toastTimer.current) clearTimeout(toastTimer.current)
      }, [])

      React.useEffect(() => {
        loginAliveRef.current = true
        return () => {
          loginAliveRef.current = false
          stopLoginTimer()
        }
      }, [stopLoginTimer])

      const showToast = React.useCallback((kind, text) => {
        setToast({ kind, text })
        if (toastTimer.current) clearTimeout(toastTimer.current)
        toastTimer.current = setTimeout(() => setToast(null), kind === 'ok' ? 3200 : 6000)
      }, [])

      const loadPond = React.useCallback(async (quiet) => {
        if (!quiet) setLoading(true)
        try {
          const j = await getJson('/__tt/pond')
          setPond(j)
          setLoadErr('')
          return j
        } catch (e) {
          setLoadErr('读取面板数据失败：' + errText(e))
          return null
        } finally {
          setLoading(false)
        }
      }, [])

      React.useEffect(() => {
        loadPond(false)
      }, [loadPond])

      const loadOps = React.useCallback(async () => {
        try {
          const [lg, ap] = await Promise.all([
            getJson('/__tt/runlog?n=40').catch((e) => ({ items: [], _err: errText(e) })),
            getJson('/__tt/api/status').catch((e) => ({ api: [], _err: errText(e) })),
          ])
          setLogs(lg)
          setApiList(ap)
          setApiLoaded(true)
        } catch (e) {
          setApiLoaded(true)
          setLogs({ items: [], _err: errText(e) })
          setApiList({ api: [], _err: errText(e) })
        }
      }, [])

      React.useEffect(() => {
        if (tab === 'settings' && !apiLoaded) loadOps()
      }, [tab, apiLoaded, loadOps])

      const s = (pond && pond.settings) || {}
      const risk = (pond && pond.risk) || { cooling: false }
      const account = (pond && pond.account) || {}

      const saveSettings = React.useCallback(
        async (patch, okMsg) => {
          setBusy('settings')
          try {
            const r = await postJson('/__tt/settings', patch)
            showToast('ok', okMsg || '已保存')
            await loadPond(true)
            return r
          } catch (e) {
            showToast('err', '保存失败：' + errText(e))
            return null
          } finally {
            setBusy('')
          }
        },
        [loadPond, showToast],
      )

      const doPatrol = async () => {
        setBusy('patrol')
        try {
          const r = await postJson('/__tt/patrol', {})
          const errs = Array.isArray(r.errors) ? r.errors : []
          if (errs.length) showToast('err', '巡检完成但有错误：' + errs.slice(0, 2).join('；'))
          else showToast('ok', '巡检完成：' + (r.lastResult || ('挑中 ' + (r.picked ? r.picked.length : 0) + ' 条')))
          await loadPond(true)
        } catch (e) {
          showToast('err', '巡检失败：' + errText(e))
        } finally {
          setBusy('')
        }
      }

      const doGuardScan = async () => {
        setBusy('guard')
        try {
          const r = await postJson('/__tt/guard/scan', {})
          const errs = Array.isArray(r.errors) ? r.errors : []
          if (errs.length) showToast('err', '守护完成但有错误：' + errs.slice(0, 2).join('；'))
          else showToast('ok', '守护完成：' + (r.lastResult || ('拟回 ' + (r.planned || 0) + ' 条 / 已回 ' + (r.written || 0) + ' 条')))
          await loadPond(true)
        } catch (e) {
          showToast('err', '守护失败：' + errText(e))
        } finally {
          setBusy('')
        }
      }

      const refreshLogin = async () => {
        setBusy('login')
        try {
          const r = await getJson('/__tt/login/status?force=1')
          if (r.login === true) {
            stopLoginTimer()
            setLoginQr(null)
            setLoginHint('')
            showToast('ok', '登录状态：已登录（' + (r.cookieCount || (r.cookieNames || []).length || 0) + ' 个登录 cookie）')
          } else if (r.unknown) showToast('err', r.message || '专用 Edge 频道未开启，无法判断登录状态（不会自动拉起浏览器）')
          else showToast('err', r.message || '未登录')
          await loadPond(true)
        } catch (e) {
          showToast('err', '刷新登录状态失败：' + errText(e))
        } finally {
          setBusy('')
        }
      }

      const openLogin = async () => {
        setBusy('login')
        stopLoginTimer()
        setLoginQr(null)
        setLoginHint('')
        try {
          const r = await postJson('/__tt/login/open', {})
          setLoginOut(r.note || r.message || '已打开专用 Edge 登录页，请在该窗口自行登录')
          showToast('ok', r.message || '已打开专用 Edge 登录页，请在该窗口自行登录')
          await loadPond(true)
        } catch (e) {
          showToast('err', '打开登录页失败：' + errText(e))
        } finally {
          setBusy('')
        }
      }

      // 面板内扫码登录：出码 → 每 2 秒轮询；每 20 次轮询（约 40 秒）重新取码，过期自动刷新
      const startQrLogin = async () => {
        if (busy === 'login') return
        stopLoginTimer()
        loginPollCountRef.current = 0
        loginFailRef.current = 0
        setBusy('login')
        setLoginQr(null)
        setLoginHint('')
        setLoginOut('正在打开专用 Edge 登录页并生成二维码…')
        try {
          const j = await postJson('/__tt/login/start', {})
          if (!loginAliveRef.current) return
          if (j && j.alreadyLogin && j.login) {
            setLoginOut('已登录（无需扫码）')
            showToast('ok', '已登录')
            stopLoginTimer()
            await loadPond(true)
            return
          }
          if (!j || j.ok === false || !j.qr) throw new Error((j && j.error) ? String(j.error) : '返回缺少二维码')
          setLoginQr({ qr: j.qr, qrHash: j.qrHash || '' })
          if (j.hint) setLoginHint(String(j.hint))
          setLoginOut('等待扫码…（打开今日头条 App → 扫一扫；二维码会自动刷新，请直接扫面板里的码）')
          loginTimerRef.current = setInterval(async () => {
            if (!loginAliveRef.current || loginPollingRef.current) return
            loginPollCountRef.current += 1
            if (loginPollCountRef.current > 90) {
              stopLoginTimer()
              setLoginQr(null)
              setLoginOut('二维码等待超时（约 3 分钟），请重新点「扫码登录」')
              return
            }
            loginPollingRef.current = true
            try {
              const p = await postJson('/__tt/login/poll', {}, 12000)
              if (!loginAliveRef.current) return
              const st = String((p && p.state) || '')
              if (st === 'ok' || (p && p.login)) {
                loginFailRef.current = 0
                stopLoginTimer()
                setLoginQr(null)
                setLoginHint('')
                setLoginOut('扫码登录成功（已检测到登录 cookie）')
                showToast('ok', '扫码登录成功')
                try { await loadPond(true) } catch { /* ignore */ }
              } else if (st === 'waiting') {
                loginFailRef.current = 0
                setLoginHint((p && p.hint) ? String(p.hint) : '')
                setLoginOut('等待扫码…（打开今日头条 App → 扫一扫；二维码会自动刷新，请直接扫面板里的码）')
                if (loginPollCountRef.current % 20 === 0) {
                  try {
                    const q = await postJson('/__tt/login/start', {})
                    if (loginAliveRef.current && q && q.ok !== false && q.qr) {
                      setLoginQr((prev) => (prev && prev.qrHash === (q.qrHash || '') ? prev : { qr: q.qr, qrHash: q.qrHash || '' }))
                      if (q.hint) setLoginHint(String(q.hint))
                    }
                  } catch { /* 刷新失败保留旧二维码，下一轮继续 */ }
                }
              } else if (st === 'need_open') {
                loginFailRef.current = 0
                stopLoginTimer()
                setLoginQr(null)
                setLoginHint('')
                setLoginOut('请重新出码：' + String((p && p.error) || '登录页或二维码不在了'))
              } else {
                setLoginOut((p && p.error) ? String(p.error) : '等待扫码…')
              }
            } catch (e) {
              if (!loginAliveRef.current) return
              loginFailRef.current += 1
              if (loginFailRef.current >= 3) {
                stopLoginTimer()
                setLoginOut('轮询连续失败，已停止：' + String(e?.message ?? e) + '（可重新点「扫码登录」）')
              } else {
                setLoginOut('网络抖动，继续等待…（' + loginFailRef.current + '/3）')
              }
            } finally {
              loginPollingRef.current = false
            }
          }, 2000)
        } catch (e) {
          if (!loginAliveRef.current) return
          setLoginOut('出码失败：' + String(e?.message ?? e))
          showToast('err', '扫码登录失败：' + String(e?.message ?? e))
        } finally {
          if (loginAliveRef.current) setBusy('')
        }
      }

      const doHot = async () => {
        setHotBusy(true)
        setHotErr('')
        try {
          const r = await getJson('/__tt/hot?limit=50')
          setHotItems(Array.isArray(r.items) ? r.items : [])
        } catch (e) {
          setHotErr('热榜读取失败：' + errText(e))
          setHotItems(null)
        } finally {
          setHotBusy(false)
        }
      }

      const doSearch = async () => {
        const q = String(searchQ || '').trim()
        if (!q) {
          setSearchErr('请先输入搜索关键词')
          setSearchRes(null)
          return
        }
        setBusy('search')
        setSearchErr('')
        try {
          const r = await getJson('/__tt/search?q=' + encodeURIComponent(q) + '&limit=20')
          setSearchRes(r)
        } catch (e) {
          setSearchErr('搜索失败：' + errText(e))
          setSearchRes(null)
        } finally {
          setBusy('')
        }
      }

      const doDetail = async () => {
        const id = String(detailId || '').trim()
        if (!id) {
          setDetailErr('请先输入文章/内容 id 或链接')
          setDetailRes(null)
          return
        }
        setBusy('detail')
        setDetailErr('')
        try {
          const r = await getJson('/__tt/detail?type=' + encodeURIComponent(detailType) + '&id=' + encodeURIComponent(id))
          setDetailRes(r)
        } catch (e) {
          setDetailErr('读取详情失败（页面 DOM 提取，需专用 Edge 频道已开启）：' + errText(e))
          setDetailRes(null)
        } finally {
          setBusy('')
        }
      }

      const doComments = async (idArg) => {
        const id = String(idArg || commentsId || '').trim()
        if (!id) {
          setCommentsErr('请先输入文章/内容 id 或链接')
          setCommentsRes(null)
          return
        }
        setBusy('comments')
        setCommentsErr('')
        try {
          const r = await getJson('/__tt/comments?id=' + encodeURIComponent(id) + '&limit=20')
          setCommentsRes(r)
        } catch (e) {
          setCommentsErr('读取评论失败（页面 DOM 提取）：' + errText(e))
          setCommentsRes(null)
        } finally {
          setBusy('')
        }
      }

      const doInteract = async (action, targetId, text, replyTo) => {
        setInteractMsg('')
        const dry = !interactConfirm
        const tid = String(targetId || interactTarget || detailId || '').trim()
        if (!tid) { setInteractMsg('请先填目标（文章/内容/视频 id 或链接）'); return }
        try {
          const body = { action, targetId: tid, text: text === undefined ? '' : String(text || ''), dry, confirm: interactConfirm === true }
          if (replyTo !== undefined && String(replyTo || '').trim()) body.replyTo = String(replyTo).trim()
          const r = await postJson('/__tt/interact', body)
          setInteractMsg((r.message || ('已完成：' + action)) + '（target=' + tid + '）')
        } catch (e) {
          setInteractMsg('互动失败：' + errText(e))
        }
      }

      const doPublishWt = async () => {
        setWtBusy(true)
        setWtErr('')
        setWtRes(null)
        try {
          const images = String(wtImages || '')
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean)
          const body = { text: wtText, images, dry: wtDry }
          if (!wtDry) body.confirm = wtConfirm === true
          const r = await postJson('/__tt/publish', body)
          setWtRes(r)
          showToast('ok', r.dry ? '干跑完成：已填表但未点发布' : '发布成功：' + (r.message || '计数已核对'))
          await loadPond(true)
        } catch (e) {
          setWtErr('发布失败：' + errText(e))
        } finally {
          setWtBusy(false)
        }
      }

      const doPublishArt = async () => {
        setArtBusy(true)
        setArtErr('')
        setArtRes(null)
        try {
          const coverImages = String(artCovers || '')
            .split(/\r?\n/)
            .map((x) => x.trim())
            .filter(Boolean)
          const tags = String(artTags || '')
            .split(/[,，\s]+/)
            .map((x) => x.trim())
            .filter(Boolean)
          const body = { title: artTitle, body: artBody, coverMode: artCoverMode, coverImages, category: artCategory.trim(), tags, dry: artDry }
          if (!artDry) body.confirm = artConfirm === true
          const r = await postJson('/__tt/publish/article', body)
          setArtRes(r)
          showToast('ok', r.dry ? '文章干跑校验通过' : (r.status === 'published' ? '文章已提交（列表可见审核中）' : ('文章已提交：' + String(r.status || '未确认状态，请到文章列表核对'))))
          await loadPond(true)
        } catch (e) {
          setArtErr('文章发布失败：' + errText(e))
        } finally {
          setArtBusy(false)
        }
      }

      const clearRisk = async () => {
        try {
          await postJson('/__tt/risk/clear', {})
          showToast('ok', '已解除风控冷却')
          await loadPond(true)
        } catch (e) {
          showToast('err', '解除冷却失败：' + errText(e))
        }
      }

      const loadArchive = async (month) => {
        setArchErr('')
        try {
          const q = month ? '?month=' + encodeURIComponent(month) : ''
          const r = await getJson('/__tt/archive' + q)
          setArchMonths(Array.isArray(r.months) ? r.months : [])
          setArchMonth(r.month || month || '')
          setArchContent(r.content || '')
        } catch (e) {
          setArchErr('读取月归档失败：' + errText(e))
        }
      }

      const loadRoutes = async () => {
        setRoutesErr('')
        try {
          const r = await getJson('/__tt/model/routes')
          setRoutesInfo(r)
        } catch (e) {
          setRoutesErr('读取模型线路失败：' + errText(e))
        }
      }

      const testModelNow = async () => {
        setModelTestMsg('测试中…')
        try {
          const r = await postJson('/__tt/model/test', {})
          setModelTestMsg(r.ok ? '模型在线：' + (r.text || r.reply || '已回复') : '模型不可用：' + (r.error || '未知原因'))
          await loadPond(true)
        } catch (e) {
          setModelTestMsg('模型测试失败：' + errText(e))
        }
      }

      const saveModelKey = async () => {
        setModelKeyMsg('')
        const key = String(modelKeyInput || '').trim()
        if (!key) {
          setModelKeyMsg('请先粘贴密钥')
          return
        }
        if (s.modelProvider === 'auto') {
          setModelKeyMsg('模型线路为 auto 时不能保存密钥：请先把模型线路选为 qwen / zhipu / 自定义并保存，再保存密钥')
          return
        }
        const r = await saveSettings({ modelProvider: s.modelProvider, modelApiKey: key }, '模型密钥已保存（只写不读回）')
        if (r) {
          setModelKeyInput('')
          setModelKeyMsg('已保存（不会回显；密钥单独存在 model-secret.json，不写进 settings.json）')
        } else {
          setModelKeyMsg('保存失败，请看顶部提示')
        }
      }

      const clearModelKey = async () => {
        const r = await saveSettings({ clearModelKey: true }, '模型密钥已清除')
        if (r) setModelKeyMsg('已清除本地模型密钥')
      }

      const loadSessions = async () => {
        try {
          const r = await getJson('/__tt/sessions')
          setSessions(r)
          if (r.available === false) setWakeMsg(r.note || 'sessionController 不可用')
        } catch (e) {
          setWakeMsg('读取会话列表失败：' + errText(e))
        }
      }

      const saveWake = async (patch) => {
        setWakeMsg('')
        try {
          const r = await postJson('/__tt/wake', patch)
          showToast('ok', '唤醒设置已保存')
          await loadPond(true)
          return r
        } catch (e) {
          setWakeMsg('保存唤醒设置失败：' + errText(e))
          return null
        }
      }

      const testWake = async () => {
        setWakeMsg('')
        try {
          const r = await postJson('/__tt/wake/test', {})
          setWakeMsg(r.message || '测试唤醒已发送')
        } catch (e) {
          setWakeMsg('测试唤醒失败：' + errText(e))
        }
      }

      const ackAllWake = async () => {
        try {
          await postJson('/__tt/wake/ack', { all: true })
          showToast('ok', '已确认全部待处理动态')
          await loadPond(true)
        } catch (e) {
          showToast('err', '确认失败：' + errText(e))
        }
      }

      // ── 渲染：顶部 ─────────────────────────────────────────────────────
      const xp = (pond && pond.xp) || { xp: 0, level: 1, next: 200, into: 0 }
      const acctBadge = account.login === true
        ? h('span', { className: 'tt-badge ok' }, '已登录')
        : account.unknown
          ? h('span', { className: 'tt-badge warn' }, '登录未知（频道未开）')
          : h('span', { className: 'tt-badge bad' }, '未登录')

      const hero = h(
        'div',
        { className: 'tt-card tt-hero' },
        h(
          'div',
          { className: 'tt-hero-main' },
          h(TideIcon, { size: 44 }),
          h(
            'div',
            null,
            h('div', { className: 'tt-title' }, '头条潮', h('span', { className: 'tt-faint', style: { fontWeight: 400, marginLeft: 8 } }, 'v' + VERSION)),
            h('div', { className: 'tt-sub' }, '今日头条接线：热榜 · 搜索 · 详情 · 微头条发布（干跑默认） · 文章干跑校验 · 巡检 / 记忆 / 日记 / 唤醒'),
            h(
              'div',
              { className: 'tt-badges', style: { marginTop: 6 } },
              acctBadge,
              h('span', { className: 'tt-badge accent' }, 'Lv.' + xp.level + ' · ' + xp.xp + ' XP'),
              h('span', { className: 'tt-badge' }, '干跑默认：' + (s.dryRunDefault !== false ? '开' : '关')),
              h('span', { className: 'tt-badge ' + (s.allowWrites === true ? 'ok' : '') }, '写总闸：' + (s.allowWrites === true ? '开' : '关')),
              h('span', { className: 'tt-badge' }, '自动巡检：' + (s.autoRun === true ? (s.autoPaused === true ? '暂停' : '开') : '关')),
              h('span', { className: 'tt-badge' }, '守护：' + (s.guardOn === true ? (s.guardDry !== false ? '开（干跑）' : '开') : '关')),
              h('span', { className: 'tt-badge' }, '模型：' + (s.modelOn === true ? '开' : '关')),
              h('span', { className: 'tt-badge' }, '唤醒：' + (s.wakeOn === true ? (s.wakePaused === true ? '暂停' : '开') : '关')),
            ),
          ),
        ),
        h(
          'div',
          { className: 'tt-quick' },
          h(Btn, { kind: 'primary', disabled: busy === 'patrol', onClick: doPatrol }, busy === 'patrol' ? '巡检中…' : '巡检一轮'),
          h(Btn, { disabled: busy === 'guard', onClick: doGuardScan }, busy === 'guard' ? '守护中…' : '守护扫描'),
          h(Btn, { disabled: busy === 'login', onClick: refreshLogin }, '刷新登录状态'),
          h(Btn, { disabled: busy === 'login', onClick: openLogin }, '打开登录页'),
          h(Btn, { onClick: () => loadPond(false) }, '刷新'),
        ),
      )

      const riskBanner = risk.cooling
        ? h(
            'div',
            { className: 'tt-riskbar', role: 'status' },
            h('span', null, '风控冷却中 · ' + String(risk.reason || '触发风控') + ' · 至 ' + hhmm(risk.until) + '（写操作暂停，读不受影响）'),
            h(Btn, { sm: true, kind: 'danger', onClick: clearRisk }, '解除冷却'),
          )
        : null

      const loginTip = account.login !== true && account.unknown
        ? h(
            'div',
            { className: 'tt-card', style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
            h('span', { className: 'tt-warn' }, '未检测到专用 Edge 频道（端口 ' + (account.port || s.edgePort || 9342) + '）：登录状态未知。面板不会自动拉起浏览器；需要登录或真实发布时再点「打开登录页」。'),
            h(Btn, { sm: true, onClick: openLogin, disabled: busy === 'login' }, '打开登录页'),
          )
        : null

      // ── 渲染：历史 ─────────────────────────────────────────────────────
      const viewHistory = () => {
        const hv = (pond && pond.history) || { total: 0, today: 0, days: [], keywords: [], counts: {}, groups: [] }
        const days = Array.isArray(hv.days) ? hv.days : []
        const maxDay = Math.max(1, ...days.map((d) => Number(d.count) || 0))
        const counts = hv.counts || {}
        const groups = Array.isArray(hv.groups) ? hv.groups : []
        const likes = (pond && pond.likes) || { counts: {}, totals: {} }
        const pub = (pond && pond.publishState) || { success: {}, attempts: {} }
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'tt-grid' },
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(hv.total || 0)), h('div', { className: 'tt-stat-label' }, '收进历史墙')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(hv.today || 0)), h('div', { className: 'tt-stat-label' }, '今天')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(xp.xp || 0)), h('div', { className: 'tt-stat-label' }, 'Lv.' + xp.level + ' · 下一级 ' + xp.next + ' XP')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(pub.success?.weitoutiao || 0) + ' / ' + String(pub.success?.article || 0)), h('div', { className: 'tt-stat-label' }, '今天发布成功（微头条 / 文章）')),
          ),
          h(
            Card,
            { title: '最近 7 天收录', extra: h('span', { className: 'tt-faint' }, '个/天') },
            days.length
              ? h(
                  'div',
                  null,
                  h(
                    'div',
                    { className: 'tt-bars' },
                    days.map((d, i) =>
                      h(
                        'div',
                        { className: 'tt-bar-col', key: 'b' + i, title: d.day + '：' + d.count + ' 条' },
                        h('span', { className: 'tt-faint' }, String(d.count || 0)),
                        h('div', { className: 'tt-bar', style: { height: Math.round(((Number(d.count) || 0) / maxDay) * 100) + '%' } }),
                      ),
                    ),
                  ),
                  h('div', { className: 'tt-bars-axis' }, days.map((d, i) => h('div', { className: 'tt-bar-label', key: 'l' + i }, String(d.label || d.day || '').slice(-5)))),
                )
              : h(Empty, null, '还没有收录记录，点「巡检一轮」即可开始'),
          ),
          h(
            Card,
            {
              title: '互动标记',
              extra: h('span', { className: 'tt-badges' }, [
                h('span', { className: 'tt-badge' }, '已赞 ' + (counts.liked || 0)),
                h('span', { className: 'tt-badge' }, '已评 ' + (counts.commented || 0)),
                h('span', { className: 'tt-badge' }, '已收藏 ' + (counts.faved || 0)),
                h('span', { className: 'tt-badge' }, '已读 ' + (counts.read || 0)),
              ]),
            },
            h(
              'div',
              { className: 'tt-badges', style: { marginTop: 8 } },
              h('span', { className: 'tt-faint' }, '今日：'),
              h('span', { className: 'tt-badge' }, '赞 ' + String(likes.counts?.like ?? 0) + '/' + String(s.likePerDay ?? 0)),
              h('span', { className: 'tt-badge' }, '藏 ' + String(likes.counts?.fav ?? 0) + '/' + String(s.favPerDay ?? 0)),
              h('span', { className: 'tt-badge' }, '评 ' + String(likes.counts?.comment ?? 0) + '/' + String(s.commentPerDay ?? 0)),
              h('span', { className: 'tt-faint', style: { marginLeft: 8 } }, '累计：赞 ' + String(likes.totals?.like ?? 0) + ' · 藏 ' + String(likes.totals?.fav ?? 0) + ' · 评 ' + String(likes.totals?.comment ?? 0)),
            ),
            (Array.isArray(hv.keywords) && hv.keywords.length)
              ? h('div', { className: 'tt-chips' }, hv.keywords.map((k, i) => h('span', { className: 'tt-chip', key: 'k' + i }, k.word + ' × ' + k.count)))
              : h('div', { className: 'tt-faint', style: { marginTop: 8 } }, '还没有关键词统计'),
          ),
          h(
            Card,
            { title: '按天卡片墙', extra: h('span', { className: 'tt-faint' }, '共 ' + String(hv.total || 0) + ' 条') },
            groups.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  groups.map((g) =>
                    h(
                      'div',
                      { key: 'g:' + g.day },
                      h('div', { className: 'tt-sub', style: { marginTop: 10, fontWeight: 600 } }, g.day + ' · ' + g.items.length + ' 条'),
                      h(
                        'div',
                        { className: 'tt-list' },
                        g.items.map((e) =>
                          h(
                            'div',
                            { className: 'tt-item', key: String(e.id || e.title) + String(e.at || '') },
                            h(
                              'div',
                              { className: 'tt-item-title' },
                              e.url
                                ? h('a', { className: 'tt-hlink', href: String(e.url), target: '_blank', rel: 'noreferrer noopener' }, String(e.title || '(无标题)'))
                                : String(e.title || '(无标题)'),
                            ),
                            e.excerpt ? h('div', { className: 'tt-item-text' }, String(e.excerpt).slice(0, 160)) : null,
                            h(
                              'div',
                              { className: 'tt-item-meta' },
                              h('span', { className: 'tt-badge' }, String(e.kind || 'item')),
                              e.keyword ? h('span', { className: 'tt-badge' }, '#' + String(e.keyword)) : null,
                              e.author ? h('span', null, String(e.author)) : null,
                              e.source ? h('span', null, '来源 ' + String(e.source)) : null,
                              h('span', null, hhmm(e.at)),
                              e.liked ? h('span', { className: 'tt-badge ok' }, '已赞') : null,
                              e.faved ? h('span', { className: 'tt-badge ok' }, '已收藏') : null,
                              e.commented ? h('span', { className: 'tt-badge ok' }, '已评') : null,
                              e.read ? h('span', { className: 'tt-badge' }, '已读') : null,
                              e.ok === false ? h('span', { className: 'tt-badge bad' }, '失败') : null,
                              e.note ? h('span', null, String(e.note).slice(0, 60)) : null,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                )
              : h(Empty, null, '历史墙为空'),
          ),
        )
      }

      // ── 渲染：记忆 ─────────────────────────────────────────────────────
      const viewMemory = () => {
        const mem = Array.isArray(pond?.memory) ? pond.memory : []
        const ms = (pond && pond.memoryStats) || { total: 0, today: 0, max: 500 }
        const say = (pond && pond.say) || {}
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'tt-grid' },
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(ms.total || 0)), h('div', { className: 'tt-stat-label' }, '记忆条数（上限 ' + String(ms.max || 500) + '）')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(ms.today || 0)), h('div', { className: 'tt-stat-label' }, '今天新增')),
          ),
          say.text ? h(Card, { title: '今天一句话', extra: h('span', { className: 'tt-faint' }, hhmm(say.at)) }, h('div', { className: 'tt-item-text' }, String(say.text))) : null,
          h(
            Card,
            { title: '记忆列表', extra: h('span', { className: 'tt-faint' }, '按时间倒序 · 最多显示 60 条') },
            mem.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  mem.map((m, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: String(m.id || i) },
                      h('div', { className: 'tt-item-title' }, String(m.title || m.text || m.note || '(空)').slice(0, 120)),
                      m.text && m.title && m.text !== m.title ? h('div', { className: 'tt-item-text' }, String(m.text).slice(0, 240)) : null,
                      h(
                        'div',
                        { className: 'tt-item-meta' },
                        m.kind ? h('span', { className: 'tt-badge' }, String(m.kind)) : null,
                        m.keyword ? h('span', { className: 'tt-badge' }, '#' + String(m.keyword)) : null,
                        h('span', null, hhmm(m.at)),
                      ),
                    ),
                  ),
                )
              : h(Empty, null, '记忆为空：巡检挑中的内容会自动沉淀到这里'),
          ),
        )
      }

      // ── 渲染：日记 ─────────────────────────────────────────────────────
      const viewDiary = () => {
        const d = (pond && pond.diary) || { today: '', days: [] }
        const months = archMonths || (pond && pond.archiveMonths) || []
        const dayList = Array.isArray(d.days) ? d.days : []
        return h(
          'div',
          null,
          h(
            Card,
            { title: '今日日记', extra: h('span', { className: 'tt-faint' }, '自动巡检/手动巡检后写入 out/&lt;日期&gt;.md') },
            d.today ? h('pre', { className: 'tt-pre' }, String(d.today)) : h(Empty, null, '今天还没有日记：跑一轮巡检即可生成（模板或模型，看设置）'),
          ),
          h(
            Card,
            {
              title: '月度归档',
              extra: h(
                'div',
                { className: 'tt-badges' },
                months.length
                  ? months.map((m) => h(Btn, { sm: true, kind: archMonth === m ? 'primary' : '', key: m, onClick: () => loadArchive(m) }, m))
                  : h('span', { className: 'tt-faint' }, '暂无归档'),
              ),
            },
            h(ErrorBox, { text: archErr }),
            archContent
              ? h('pre', { className: 'tt-pre' }, archContent)
              : h(Empty, null, months.length ? '点月份查看 digest/<月>.md' : '写日记后会自动汇总到 digest/<YYYY-MM>.md'),
          ),
          h(
            Card,
            { title: '最近日记文件' },
            dayList.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  dayList.map((x, i) => h('div', { className: 'tt-item', key: i }, h('div', { className: 'tt-item-meta', style: { marginTop: 0 } }, h('span', { className: 'tt-badge' }, typeof x === 'string' ? x : String(x.day || x.name || '')), typeof x === 'object' && x.preview ? h('span', null, String(x.preview).slice(0, 80)) : null))),
                )
              : h(Empty, null, '暂无日记'),
          ),
        )
      }

      // ── 渲染：热榜 ─────────────────────────────────────────────────────
      const viewHot = () => {
        const items = Array.isArray(hotItems) ? hotItems : []
        return h(
          Card,
          {
            title: '今日头条热榜',
            extra: h(
              'div',
              { className: 'tt-badges' },
              h('span', { className: 'tt-badge ok' }, '接口已实测（匿名）'),
              h(Btn, { sm: true, kind: 'primary', disabled: hotBusy, onClick: doHot }, hotBusy ? '读取中…' : '读取热榜'),
            ),
          },
          h(ErrorBox, { text: hotErr }),
          hotItems === null && !hotErr
            ? h(Empty, null, '点「读取热榜」拉取今日头条热榜（GET /__tt/hot），不会自动发请求')
            : items.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  items.map((it, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: String(it.clusterId || it.url || i) },
                      h(
                        'div',
                        { className: 'tt-item-title' },
                        h('span', { className: 'tt-badge accent', style: { marginRight: 6 } }, '#' + String(it.rank ?? i + 1)),
                        it.url
                          ? h('a', { className: 'tt-hlink', href: String(it.url), target: '_blank', rel: 'noreferrer noopener' }, String(it.title || '(无标题)'))
                          : String(it.title || '(无标题)'),
                      ),
                      h(
                        'div',
                        { className: 'tt-item-meta' },
                        it.hotValue ? h('span', { className: 'tt-badge' }, '热度 ' + String(it.hotValue)) : null,
                        it.label ? h('span', { className: 'tt-badge warn' }, String(it.label)) : null,
                        h(Btn, { sm: true, onClick: () => { setDetailType('item'); setDetailId(String(it.clusterId || it.url || '')); setTab('discover'); showToast('ok', '已填入发现页，点「读详情」'); } }, '在发现页查看'),
                      ),
                    ),
                  ),
                )
              : h(Empty, null, '热榜返回空'),
        )
      }

      // ── 渲染：发现 ─────────────────────────────────────────────────────
      const viewDiscover = () => {
        const sr = searchRes && Array.isArray(searchRes.items) ? searchRes.items : []
        const item = detailRes && (detailRes.item || null)
        const cs = commentsRes && Array.isArray(commentsRes.items) ? commentsRes.items : []
        return h(
          'div',
          null,
          h(
            Card,
            { title: '搜索', extra: h('span', { className: 'tt-badge ok' }, 'API 直连 unverified · 搜索页 DOM 兜底已验证') },
            h(
              'div',
              { className: 'tt-row' },
              h('input', { className: 'tt-input', style: { flex: '1 1 200px' }, placeholder: '输入关键词，如：科技', value: searchQ, onChange: (e) => setSearchQ(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') doSearch() } }),
              h(Btn, { kind: 'primary', disabled: busy === 'search', onClick: doSearch }, busy === 'search' ? '搜索中…' : '搜索'),
            ),
            h(ErrorBox, { text: searchErr }),
            searchRes
              ? sr.length
                ? h(
                    'div',
                    { className: 'tt-list' },
                    sr.map((it, i) =>
                      h(
                        'div',
                        { className: 'tt-item', key: String(it.id || i) },
                        h('div', { className: 'tt-item-title' }, it.url ? h('a', { className: 'tt-hlink', href: String(it.url), target: '_blank', rel: 'noreferrer noopener' }, String(it.title || '(无标题)')) : String(it.title || '(无标题)')),
                        it.summary ? h('div', { className: 'tt-item-text' }, String(it.summary).slice(0, 200)) : null,
                        h(
                          'div',
                          { className: 'tt-item-meta' },
                          it.author ? h('span', null, String(it.author)) : null,
                          it.publishTime ? h('span', null, String(it.publishTime)) : null,
                          h(Btn, { sm: true, onClick: () => { setDetailType('article'); setDetailId(String(it.id || it.url || '')); } }, '填入详情'),
                        ),
                      ),
                    ),
                  )
                : h(Empty, null, '搜索返回 0 条（API 直连为空，搜索页 DOM 也没解析出结果）')
              : null,
          ),
          h(
            Card,
            { title: '详情（文章 / 微头条）', extra: h('span', { className: 'tt-badge ok' }, '页面 DOM 提取 · 已实测 verified') },
            h(
              'div',
              { className: 'tt-row' },
              h(
                'select',
                { className: 'tt-select', style: { flex: '0 0 120px' }, value: detailType, onChange: (e) => setDetailType(e.target.value) },
                h('option', { value: 'article' }, '文章'),
                h('option', { value: 'item' }, '微头条/内容'),
              ),
              h('input', { className: 'tt-input', style: { flex: '1 1 220px' }, placeholder: '数字 id 或 toutiao.com 链接', value: detailId, onChange: (e) => setDetailId(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') doDetail() } }),
              h(Btn, { kind: 'primary', disabled: busy === 'detail', onClick: doDetail }, busy === 'detail' ? '读取中…' : '读详情'),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '详情需要专用 Edge 频道已开启（先到设置里「打开登录页」）；未开启会如实报错，不会自动拉起浏览器。'),
            h(ErrorBox, { text: detailErr }),
            item
              ? h(
                  'div',
                  { className: 'tt-item', style: { marginTop: 10 } },
                  h('div', { className: 'tt-item-title' }, String(item.title || '(无标题)')),
                  h('div', { className: 'tt-item-meta' }, item.author ? h('span', null, String(item.author)) : null, item.publishTime ? h('span', null, String(item.publishTime)) : null, item.url ? h('a', { className: 'tt-hlink', href: String(item.url), target: '_blank', rel: 'noreferrer noopener' }, '打开原文') : null),
                  h('pre', { className: 'tt-pre' }, String(item.summary || item.content || '(无正文)').slice(0, 4000)),
                )
              : null,
          ),
          h(
            Card,
            { title: '评论', extra: h('span', { className: 'tt-badge ok' }, '页面 DOM 提取 · 已实测 verified') },
            h(
              'div',
              { className: 'tt-row' },
              h('input', { className: 'tt-input', style: { flex: '1 1 220px' }, placeholder: '文章/内容 id 或链接', value: commentsId, onChange: (e) => setCommentsId(e.target.value), onKeyDown: (e) => { if (e.key === 'Enter') doComments() } }),
              h(Btn, { disabled: busy === 'comments', onClick: () => doComments() }, busy === 'comments' ? '读取中…' : '读评论'),
              detailId ? h(Btn, { sm: true, onClick: () => { setCommentsId(detailId); doComments(detailId) } }, '用详情 id') : null,
            ),
            h(ErrorBox, { text: commentsErr }),
            cs.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  cs.map((c, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: String(c.floor ?? i) + ':' + i },
                      h('div', { className: 'tt-item-title' }, (c.author ? String(c.author) + '：' : '') + String(c.text || '').slice(0, 200)),
                      h('div', { className: 'tt-item-meta' }, c.floor ? h('span', { className: 'tt-badge' }, '#' + String(c.floor)) : null, c.time ? h('span', null, String(c.time)) : null),
                    ),
                  ),
                )
              : commentsRes
                ? h(Empty, null, '没有提取到评论')
                : null,
          ),
          h(
            Card,
            { title: '手动互动（默认干跑）', extra: h('span', { className: 'tt-badge ok' }, '文章 / 内容 / 视频页 CDP · 已实测 verified（含楼中楼）') },
            h(Field, { label: '目标（文章 / /w/ 内容 / /video/ 视频 的 id 或链接；留空用「详情」里的 id）' }, h('input', { className: 'tt-input', value: interactTarget, onChange: (e) => setInteractTarget(e.target.value), placeholder: 'https://www.toutiao.com/video/… 或文章 id' })),
            h(Field, { label: '评论正文（仅评论/回复用；≤300 字）' }, h('input', { className: 'tt-input', value: interactText, onChange: (e) => setInteractText(e.target.value), placeholder: '想说的话' })),
            h(Field, { label: '回复楼层（仅评论；填评论 floor 即楼中楼回复，留空=一级评论）' }, h('input', { className: 'tt-input', type: 'number', min: 1, value: interactReplyTo, onChange: (e) => setInteractReplyTo(e.target.value), placeholder: '如 1（来自「读评论」的 #楼层）' })),
            h(
              'div',
              { className: 'tt-row' },
              h('label', { className: 'tt-check' }, h('input', { type: 'checkbox', checked: interactConfirm, onChange: (e) => setInteractConfirm(e.target.checked) }), '我确认要真实写入（需写总闸开启 + 未在风控冷却）'),
            ),
            h(
              'div',
              { className: 'tt-row' },
              h(Btn, { onClick: () => doInteract('like') }, interactConfirm ? '真实点赞' : '点赞（干跑）'),
              h(Btn, { onClick: () => doInteract('unlike') }, interactConfirm ? '真实取消赞' : '取消赞（干跑）'),
              h(Btn, { onClick: () => doInteract('fav') }, interactConfirm ? '真实收藏' : '收藏（干跑）'),
              h(Btn, { onClick: () => doInteract('unfav') }, interactConfirm ? '真实取消收藏' : '取消收藏（干跑）'),
              h(Btn, { onClick: () => doInteract('comment', undefined, interactText, interactReplyTo) }, interactConfirm ? '真实评论/回复' : '评论/回复（干跑）'),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '真实写走文章页 / /w/ 内容页 / /video/ 视频页的 CDP 页面操作（视频评论在右侧抽屉，会自动打开）；干跑只校验不发请求；楼中楼回复填评论 floor（来自「读评论」的 #楼层）。'),
            h('div', { className: 'tt-item-text', style: { marginTop: 6 } }, interactMsg),
          ),
        )
      }

      // ── 渲染：发布 ─────────────────────────────────────────────────────
      const viewPublish = () => {
        const pub = (pond && pond.publishState) || { success: { weitoutiao: 0, article: 0 }, attempts: { weitoutiao: 0, article: 0 } }
        const hist = Array.isArray(pond?.history?.groups) ? pond.history.groups.flatMap((g) => g.items).filter((e) => e.kind === 'published').slice(0, 8) : []
        const wtResult = wtRes
        const artResult = artRes
        return h(
          'div',
          null,
          h(
            'div',
            { className: 'tt-grid' },
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(pub.success?.weitoutiao ?? 0) + ' / ' + String(s.postPerDay ?? 0)), h('div', { className: 'tt-stat-label' }, '今日微头条成功 / 上限')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(pub.attempts?.weitoutiao ?? 0)), h('div', { className: 'tt-stat-label' }, '今日微头条尝试')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, String(pub.success?.article ?? 0) + ' / ' + String(s.articlePerDay ?? 0)), h('div', { className: 'tt-stat-label' }, '今日文章成功 / 上限')),
            h('div', { className: 'tt-stat' }, h('div', { className: 'tt-stat-num' }, s.allowWrites === true ? '已开' : '关闭'), h('div', { className: 'tt-stat-label' }, '写总闸 allowWrites')),
          ),
          h(
            Card,
            {
              title: '发微头条',
              extra: h('span', { className: 'tt-badges' }, [
                h('span', { className: 'tt-badge' }, '正文 1–2000 字'),
                h('span', { className: 'tt-badge' }, '图片 0–9 张'),
                h('span', { className: 'tt-badge warn' }, '真实发布未在真机验证'),
              ]),
            },
            h(Field, { label: '正文' }, h('textarea', { className: 'tt-textarea', placeholder: '写点什么…（不会自动添加任何个人信息）', value: wtText, onChange: (e) => setWtText(e.target.value) })),
            h(Field, { label: '本地图片路径（每行一张，可空；仅真实发布会用到）' }, h('textarea', { className: 'tt-textarea', style: { minHeight: 56 }, placeholder: '例如：C:\\\\pics\\\\a.jpg（每行一张，最多 9 张）', value: wtImages, onChange: (e) => setWtImages(e.target.value) })),
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: wtDry, label: wtDry ? '干跑（只填表不点发布）' : '真实发布', onChange: (v) => setWtDry(v) }),
              !wtDry ? h('label', { className: 'tt-check' }, h('input', { type: 'checkbox', checked: wtConfirm, onChange: (e) => setWtConfirm(e.target.checked) }), '确认真实发布（需写总闸开启、未在风控冷却）') : null,
              h(Btn, { kind: 'primary', disabled: wtBusy, onClick: doPublishWt }, wtBusy ? '处理中…' : wtDry ? '干跑微头条' : (wtConfirm ? '真实发布' : '真实发布（需先勾确认）')),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '流程：专用 Edge（端口 ' + String(s.edgePort || 9342) + '）→ 微头条投稿页 → 清理回填草稿（清不掉会停下，不叠发）→ 填正文/传图 → 干跑到此为止；真实发布会点发布并核对列表「共 N 条内容」计数严格增加才判成功。'),
            h(ErrorBox, { text: wtErr }),
            wtResult
              ? h(
                  'div',
                  { className: 'tt-item', style: { marginTop: 10 } },
                  h('div', { className: 'tt-item-title' }, wtResult.dry ? '干跑结果（未点发布）' : '发布结果：' + String(wtResult.status || '')),
                  h('div', { className: 'tt-item-text' }, String(wtResult.message || '')),
                  wtResult.evidence
                    ? h('pre', { className: 'tt-pre' }, JSON.stringify(wtResult.evidence, null, 2).slice(0, 2000))
                    : null,
                )
              : null,
          ),
          h(
            Card,
            {
              title: '发头条文章',
              extra: h('span', { className: 'tt-badges' }, [
                h('span', { className: 'tt-badge ok' }, '单图/三图已实测 verified'),
                h('span', { className: 'tt-badge' }, '标题 5–30 字'),
                h('span', { className: 'tt-badge' }, '封面必选'),
              ]),
            },
            h('div', { className: 'tt-faint' }, '文章发布已接入（CDP 文章发布页；单图/三图封面均真机实测）：默认干跑只校验；真实发布需确认 + 写总闸 + 未冷却。封面图须在数据目录或 imageRoots 且过安全校验；三图建议 3 张 ≥1200×1200 的不同图。发布页没有分类/标签入口：带分类/标签的真实发布会被明确拒绝，可留空。'),
            h(Field, { label: '文章标题（5–30 字）' }, h('input', { className: 'tt-input', value: artTitle, onChange: (e) => setArtTitle(e.target.value), placeholder: '给文章起个标题' })),
            h(Field, { label: '正文（纯文本或简单 HTML，不允许 <script>）' }, h('textarea', { className: 'tt-textarea', value: artBody, onChange: (e) => setArtBody(e.target.value) })),
            h(
              'div',
              { className: 'tt-row' },
              h(
                Field,
                { label: '封面模式（必选）' },
                h(
                  'select',
                  { className: 'tt-select', value: artCoverMode, onChange: (e) => setArtCoverMode(e.target.value) },
                  h('option', { value: 'single' }, '单图（1 张封面）'),
                  h('option', { value: 'triple' }, '三图（3 张封面）'),
                ),
              ),
              h(Field, { label: '分类（可选；发布页无入口，真实发布会拒绝带分类的请求，建议留空）' }, h('input', { className: 'tt-input', value: artCategory, onChange: (e) => setArtCategory(e.target.value), placeholder: '如：科技' })),
              h(Field, { label: '标签（可选，逗号分隔，最多 10 个；发布页无入口，真实发布会拒绝带标签的请求，建议留空）' }, h('input', { className: 'tt-input', value: artTags, onChange: (e) => setArtTags(e.target.value), placeholder: '科技, AI' })),
            ),
            h(Field, { label: '封面图片路径（每行一张；' + (artCoverMode === 'triple' ? '三图模式需 3 张' : '单图模式需 1 张') + '）' }, h('textarea', { className: 'tt-textarea', style: { minHeight: 56 }, value: artCovers, onChange: (e) => setArtCovers(e.target.value) })),
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: artDry, label: artDry ? '干跑校验（默认）' : '真实发布（需确认 + 写总闸）', onChange: (v) => setArtDry(v) }),
              !artDry ? h('label', { className: 'tt-check' }, h('input', { type: 'checkbox', checked: artConfirm, onChange: (e) => setArtConfirm(e.target.checked) }), '确认：真实发布（需写总闸 + 未冷却）') : null,
              h(Btn, { kind: 'primary', disabled: artBusy, onClick: doPublishArt }, artBusy ? '处理中…' : artDry ? '干跑校验文章' : '提交'),
            ),
            h(ErrorBox, { text: artErr }),
            artResult
              ? h(
                  'div',
                  { className: 'tt-item', style: { marginTop: 10 } },
                  h('div', { className: 'tt-item-title' }, '文章结果：' + String(artResult.status || (artResult.connected === false ? 'dry-run' : ''))),
                  h('div', { className: 'tt-item-text' }, String(artResult.message || '')),
                  artResult.validation ? h('pre', { className: 'tt-pre' }, JSON.stringify(artResult.validation, null, 2).slice(0, 2000)) : null,
                )
              : null,
          ),
          h(
            Card,
            { title: '发布记录（最近 8 条 published 历史）' },
            hist.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  hist.map((e, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: String(e.id || i) },
                      h('div', { className: 'tt-item-title' }, (e.ok ? '成功：' : '失败：') + String(e.title || '')),
                      h('div', { className: 'tt-item-meta' }, h('span', null, hhmm(e.at)), e.url ? h('a', { className: 'tt-hlink', href: String(e.url), target: '_blank', rel: 'noreferrer noopener' }, '打开') : null, e.note ? h('span', null, String(e.note).slice(0, 90)) : null),
                    ),
                  ),
                )
              : h(Empty, null, '还没有发布记录'),
          ),
        )
      }

      // ── 渲染：设置 ─────────────────────────────────────────────────────
      const viewSettings = () => {
        const w = (pond && pond.wake) || { pending: [], settings: {}, sessions: {}, log: [], state: {} }
        const ws = w.settings || {}
        const pending = Array.isArray(w.pending) ? w.pending : []
        const wTypes = Array.isArray(pond?.meta?.wakeTypes) ? pond.meta.wakeTypes : []
        const wakeTypes = Array.isArray(s.wakeTypes) ? s.wakeTypes : []
        const sessionItems = sessions && Array.isArray(sessions.items) ? sessions.items : (Array.isArray(w.sessions?.items) ? w.sessions.items : [])
        const guard = (pond && pond.guard) || { state: {}, log: [] }
        const patrolSt = (pond && pond.patrol && pond.patrol.state) || {}
        const apiRows = Array.isArray(apiList?.api) ? apiList.api : Array.isArray(pond?.apiStatus) ? pond.apiStatus : []
        const logItems = Array.isArray(logs?.items) ? logs.items : Array.isArray(pond?.runLog) ? pond.runLog : []
        const model = (pond && pond.model) || {}
        const toggleWakeType = (id) => {
          const cur = new Set(wakeTypes)
          if (cur.has(id)) cur.delete(id)
          else cur.add(id)
          saveWake({ wakeTypes: [...cur] })
        }
        return h(
          'div',
          null,
          // 账号登录
          h(
            Card,
            { title: '账号登录 · 专用 Edge profile' },
            h(
              'div',
              { className: 'tt-row' },
              acctBadge,
              h('span', { className: 'tt-faint' }, '频道端口 ' + String(account.port || s.edgePort || 9342) + ' · ' + (account.channelUp ? '在线' : '未开启')),
              h('span', { className: 'tt-faint' }, 'profile：' + String(pond?.meta?.profileDir || '')),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, account.message ? String(account.message) : '登录探针只读专用 Edge 的 cookie 名（sessionid），不回显值；刷新状态不会拉起浏览器。'),
            loginOut ? h('div', { className: 'tt-faint', style: { marginTop: 6 } }, loginOut) : null,
            loginQr
              ? h(
                  'div',
                  { style: { marginTop: 8 } },
                  h('img', {
                    key: 'ttqimg',
                    src: loginQr.qr,
                    alt: '今日头条扫码登录二维码',
                    width: 220,
                    height: 220,
                    style: { display: 'block', width: 220, height: 220, objectFit: 'contain', borderRadius: 8, border: '1px solid #d9d9d9', background: '#fff' },
                  }),
                  h('div', { key: 'ttqhint', className: 'tt-faint', style: { marginTop: 6 } }, '手机打开今日头条 App → 扫一扫；二维码会自动刷新，请直接扫面板里的码，扫码/确认由你手动完成。'),
                  loginHint ? h('div', { key: 'ttqpagehint', className: 'tt-faint', style: { marginTop: 4 } }, '页面提示：' + loginHint) : null,
                )
              : null,
            h(
              'div',
              { className: 'tt-row' },
              h(Btn, { kind: 'primary', disabled: busy === 'login', onClick: startQrLogin }, busy === 'login' ? '出码中…' : (account.login ? '重新扫码' : '扫码登录')),
              h(Btn, { disabled: busy === 'login', onClick: openLogin }, '打开登录页'),
              h(Btn, { disabled: busy === 'login', onClick: refreshLogin }, '刷新登录状态'),
              h(Field, { label: 'CDP 端口（1–65535，改动需保存后重启插件生效）' }, h('input', { className: 'tt-input', type: 'number', min: 1024, max: 65535, defaultValue: String(s.edgePort || 9342), key: 'ep:' + String(s.edgePort), onBlur: (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v !== s.edgePort) saveSettings({ edgePort: v }, '端口已保存') } })),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '优先扫面板里的码；扫码/短信由你手动完成；登录态只存在专用 Edge profile，不导入不保存明文 cookie。'),
          ),
          // 写闸门
          h(
            Card,
            { title: '写闸门（总开关 / 干跑 / 日额度 / 风控冷却）' },
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.allowWrites === true, label: '写总闸 allowWrites', onChange: (v) => saveSettings({ allowWrites: v }, v ? '写总闸已开启：真实写仍需 dry:false + confirm:true' : '写总闸已关闭') }),
              h(Switch, { on: s.dryRunDefault !== false, label: '自动任务默认干跑', onChange: (v) => saveSettings({ dryRunDefault: v }, '已保存') }),
              h(Switch, { on: s.autoPaused === true, label: '自动任务暂停 autoPaused', onChange: (v) => saveSettings({ autoPaused: v }, '已保存') }),
            ),
            h(
              'div',
              { className: 'tt-row' },
              h(Field, { label: '微头条日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.postPerDay ?? 3), key: 'ppd:' + String(s.postPerDay), onBlur: (e) => saveSettings({ postPerDay: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '文章日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.articlePerDay ?? 2), key: 'apd:' + String(s.articlePerDay), onBlur: (e) => saveSettings({ articlePerDay: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '风控冷却（分钟）' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.riskCooldownMinutes ?? 30), key: 'rcd:' + String(s.riskCooldownMinutes), onBlur: (e) => saveSettings({ riskCooldownMinutes: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '静默时段（如 23:00-07:00，可空）' }, h('input', { className: 'tt-input', defaultValue: String(s.quietHours || ''), key: 'qh:' + String(s.quietHours || ''), placeholder: '23:00-07:00', onBlur: (e) => saveSettings({ quietHours: e.target.value }, '已保存') })),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '真实写统一闸门：工具/面板必须 dry:false + confirm:true + 写总闸开启 + 不在风控冷却 + 通过单飞锁与日额度。自动任务还需关闭「自动任务默认干跑」才会真写。'),
          ),
          // 巡检
          h(
            Card,
            {
              title: '自动巡检 · 历史 / 记忆 / 日记',
              extra: h('span', { className: 'tt-faint' }, '今日 ' + String(patrolSt.runsToday ?? 0) + ' 轮 · 已挑 ' + String(patrolSt.pickedToday ?? 0) + ' 条 · ' + String(patrolSt.lastResult || '还没巡检过')),
            },
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.autoRun === true, label: '自动巡检 autoRun', onChange: (v) => saveSettings({ autoRun: v }, '已保存') }),
              h(Field, { label: '每轮间隔（分钟）' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.autoEveryMinutes ?? 60), key: 'aem:' + String(s.autoEveryMinutes), onBlur: (e) => saveSettings({ autoEveryMinutes: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '每天最多轮数' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.runsPerDay ?? 6), key: 'rpd:' + String(s.runsPerDay), onBlur: (e) => saveSettings({ runsPerDay: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '每轮挑几条 / 每天上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.pickPerRound ?? 3), key: 'ppr:' + String(s.pickPerRound), onBlur: (e) => saveSettings({ pickPerRound: Number(e.target.value) }, '已保存') })),
              h(Btn, { kind: 'primary', disabled: busy === 'patrol', onClick: doPatrol }, busy === 'patrol' ? '巡检中…' : '巡检一轮'),
            ),
            h(Field, { label: '关键词（逗号或空格分隔；搜索 API 直连 unverified，空时走搜索页 DOM 兜底，失败会如实记错）' }, h('input', { className: 'tt-input', defaultValue: (Array.isArray(s.keywords) ? s.keywords : []).join(', '), key: 'kw:' + (Array.isArray(s.keywords) ? s.keywords.join(',') : ''), placeholder: '科技, AI, 数码', onBlur: (e) => saveSettings({ keywords: e.target.value.split(/[,，\s]+/).filter(Boolean) }, '关键词已保存') })),
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.valueNote === true, label: '价值判断一句话', onChange: (v) => saveSettings({ valueNote: v }, '已保存') }),
              h(Switch, { on: s.smartPick === true, label: '模型智能挑选', onChange: (v) => saveSettings({ smartPick: v }, '已保存') }),
              h(Switch, { on: s.smartDiary === true, label: '模型写日记', onChange: (v) => saveSettings({ smartDiary: v }, '已保存') }),
              h(Switch, { on: s.rememberTo === 'memory' || s.rememberTo === 'both' ? true : false, label: '同时写入长期记忆', onChange: (v) => saveSettings({ rememberTo: v ? 'both' : 'file' }, '已保存') }),
            ),
          ),
          // 守护
          h(
            Card,
            {
              title: '评论守护 · 自动赞藏',
              extra: h('span', { className: 'tt-faint' }, '今日已回 ' + String(guard.state?.repliedToday ?? 0) + ' 条 · ' + String(guard.state?.lastResult || '还没守护过')),
            },
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.guardOn === true, label: '评论守护 guardOn', onChange: (v) => saveSettings({ guardOn: v }, '已保存') }),
              h(Switch, { on: s.guardDry !== false, label: '守护干跑（不真回）', onChange: (v) => saveSettings({ guardDry: v }, '已保存') }),
              h(Switch, { on: s.verifyReplies !== false, label: '回复后复核', onChange: (v) => saveSettings({ verifyReplies: v }, '已保存') }),
              h(
                Field,
                { label: '回复模式' },
                h(
                  'select',
                  { className: 'tt-select', value: s.commentMode || 'off', onChange: (e) => saveSettings({ commentMode: e.target.value }, '已保存') },
                  COMMENT_MODES.map((m) => h('option', { key: m.id, value: m.id }, m.label)),
                ),
              ),
              h(Field, { label: '白名单作者（逗号分隔，白名单模式用）' }, h('input', { className: 'tt-input', defaultValue: (Array.isArray(s.guardWhitelist) ? s.guardWhitelist : []).join(', '), key: 'gwl:' + (Array.isArray(s.guardWhitelist) ? s.guardWhitelist.join(',') : ''), onBlur: (e) => saveSettings({ guardWhitelist: e.target.value.split(/[,，]+/).map((x) => x.trim()).filter(Boolean) }, '白名单已保存') })),
              h(Field, { label: '每轮 / 每日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.guardPerRound ?? 3), key: 'gpr:' + String(s.guardPerRound), onBlur: (e) => saveSettings({ guardPerRound: Number(e.target.value) }, '已保存') })),
              h(Btn, { disabled: busy === 'guard', onClick: doGuardScan }, busy === 'guard' ? '守护中…' : '守护扫描'),
            ),
            h('hr', { className: 'tt-hr' }),
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.likeOn === true, label: '自动赞 likeOn', onChange: (v) => saveSettings({ likeOn: v }, '已保存') }),
              h(Field, { label: '每轮赞/藏条数' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.likePerRound ?? 1), key: 'lpr:' + String(s.likePerRound), onBlur: (e) => saveSettings({ likePerRound: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '赞的判据' }, h('select', { className: 'tt-select', value: s.likeRule || 'standard', onChange: (e) => saveSettings({ likeRule: e.target.value }, '已保存') }, LIKE_RULES.map((r) => h('option', { key: r.id, value: r.id }, r.label)))),
              h(Field, { label: '喜好词（逗号分隔，命中即愿意赞）' }, h('input', { className: 'tt-input', defaultValue: String(s.likeRuleExtra || ''), key: 'lre:' + String(s.likeRuleExtra || ''), onBlur: (e) => saveSettings({ likeRuleExtra: e.target.value }, '已保存') })),
              h(Switch, { on: s.favOn === true, label: '自动收藏 favOn', onChange: (v) => saveSettings({ favOn: v }, '已保存') }),
              h(Field, { label: '收藏每日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.favPerDay ?? 2), key: 'fpd:' + String(s.favPerDay), onBlur: (e) => saveSettings({ favPerDay: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '赞日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.likePerDay ?? 3), key: 'lpd:' + String(s.likePerDay), onBlur: (e) => saveSettings({ likePerDay: Number(e.target.value) }, '已保存') })),
              h(Field, { label: '评论日上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.commentPerDay ?? 5), key: 'cpd:' + String(s.commentPerDay), onBlur: (e) => saveSettings({ commentPerDay: Number(e.target.value) }, '已保存') })),
            ),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '真实互动（点赞/收藏/评论）与评论接口本轮标为 unverified：自动任务真写会如实记错，不假装成功。守护记录：' + (Array.isArray(guard.log) && guard.log.length ? String(guard.log.length) + ' 条' : '暂无')),
          ),
          // 模型
          h(
            Card,
            {
              title: '模型智能（可选，默认关）',
              extra: h('span', { className: 'tt-badges' }, [
                h('span', { className: 'tt-badge ' + (model.ready ? 'ok' : '') }, model.ready ? '线路就绪' : '未就绪'),
                h('span', { className: 'tt-badge' }, '线路发现为 YAML 子集解析（真机待验）'),
              ]),
            },
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: s.modelOn === true, label: '模型智能 modelOn', onChange: (v) => saveSettings({ modelOn: v }, '已保存') }),
              h(
                Field,
                { label: '线路 Provider' },
                h(
                  'select',
                  { className: 'tt-select', value: s.modelProvider || 'auto', onChange: (e) => saveSettings({ modelProvider: e.target.value }, '已保存') },
                  h('option', { value: 'auto' }, '自动发现（跟随宿主默认）'),
                  h('option', { value: 'qwen' }, 'Qwen 预设（通义）'),
                  h('option', { value: 'zhipu' }, '智谱 zhipu'),
                  h('option', { value: 'custom' }, '自定义 OpenAI 兼容'),
                ),
              ),
              h(Switch, { on: s.smartReply === true, label: '模型生成评论回复', onChange: (v) => saveSettings({ smartReply: v }, '已保存') }),
            ),
            h(
              'div',
              { className: 'tt-row' },
              h(Field, { label: '模型名（留空用预设）' }, h('input', { className: 'tt-input', defaultValue: String(s.modelName || ''), key: 'mn:' + String(s.modelName || ''), onBlur: (e) => saveSettings({ modelName: e.target.value }, '已保存') })),
              h(Field, { label: 'Base URL（自定义用）' }, h('input', { className: 'tt-input', defaultValue: String(s.modelBaseUrl || ''), key: 'mbu:' + String(s.modelBaseUrl || ''), onBlur: (e) => saveSettings({ modelBaseUrl: e.target.value }, '已保存') })),
              h(Field, { label: '密钥环境变量名（自定义用）' }, h('input', { className: 'tt-input', defaultValue: String(s.modelKeyEnv || ''), key: 'mke:' + String(s.modelKeyEnv || ''), onBlur: (e) => saveSettings({ modelKeyEnv: e.target.value }, '已保存') })),
              h(Field, { label: '口味/文风（可空）' }, h('input', { className: 'tt-input', defaultValue: String(s.modelTaste || ''), key: 'mt:' + String(s.modelTaste || ''), onBlur: (e) => saveSettings({ modelTaste: e.target.value }, '已保存') })),
              h(Field, { label: '超时（秒）' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(s.modelTimeoutSec ?? 30), key: 'mts:' + String(s.modelTimeoutSec), onBlur: (e) => saveSettings({ modelTimeoutSec: Number(e.target.value) }, '已保存') })),
            ),
            h('hr', { className: 'tt-hr' }),
            h('div', { className: 'tt-sub' }, '模型密钥（只写不读回；须先选具体 Provider，auto 下不收未绑定密钥）'),
            h(
              'div',
              { className: 'tt-row' },
              h('input', { className: 'tt-input', style: { flex: '1 1 240px' }, type: 'password', autoComplete: 'off', placeholder: '粘贴模型密钥（不会显示出来）', value: modelKeyInput, onChange: (e) => setModelKeyInput(e.target.value) }),
              h(Btn, { onClick: saveModelKey }, '保存模型密钥'),
              h(Btn, { kind: 'danger', onClick: clearModelKey }, '清除模型密钥'),
            ),
            modelKeyMsg ? h('div', { className: 'tt-item-text' }, modelKeyMsg) : null,
            h(Field, { label: '模型线路 / 状态（脱敏）' }, h('div', { className: 'tt-row' }, h(Btn, { sm: true, onClick: loadRoutes }, '刷新线路'), h(Btn, { sm: true, onClick: testModelNow }, '测试模型'))),
            routesErr ? h(ErrorBox, { text: routesErr }) : null,
            modelTestMsg ? h('div', { className: 'tt-item-text', style: { marginTop: 6 } }, modelTestMsg) : null,
            routesInfo ? h('pre', { className: 'tt-pre' }, JSON.stringify({ status: routesInfo.status, defaultModel: routesInfo.defaultModel, routes: routesInfo.routes, hostFileFound: routesInfo.hostFileFound, errors: routesInfo.errors }, null, 2).slice(0, 2500)) : h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '当前线路：' + String(model.provider || s.modelProvider || 'auto') + ' · ' + (model.ready ? '就绪' : String(model.error || '未就绪，点「刷新线路」查看'))),
          ),
          // 唤醒
          h(
            Card,
            {
              title: '负责会话唤醒',
              extra: h('span', { className: 'tt-faint' }, '待处理 ' + String(pending.length) + ' 条 · ' + String(w.state?.lastResult || '尚未轮询')),
            },
            h(
              'div',
              { className: 'tt-row' },
              h(Switch, { on: ws.wakeOn === true, label: '唤醒 wakeOn', onChange: (v) => saveWake({ wakeOn: v }) }),
              h(Switch, { on: ws.wakePaused === true, label: '暂停投递 wakePaused（仍会入队）', onChange: (v) => saveWake({ wakePaused: v }) }),
              h(Field, { label: '负责会话 id（session-…）' }, h('input', { className: 'tt-input', defaultValue: String(ws.wakeSessionId || ''), key: 'wsid:' + String(ws.wakeSessionId || ''), placeholder: 'session-…', onBlur: (e) => { if (String(e.target.value).trim() !== String(ws.wakeSessionId || '')) saveWake({ wakeSessionId: e.target.value.trim() }) } })),
              h(Btn, { sm: true, onClick: loadSessions }, '列出会话'),
              h(Btn, { sm: true, onClick: testWake }, '测试唤醒'),
            ),
            sessionItems.length
              ? h(
                  'div',
                  { className: 'tt-row' },
                  h(
                    'select',
                    { className: 'tt-select', defaultValue: '', style: { flex: '0 1 260px' }, onChange: (e) => { if (e.target.value) saveWake({ wakeSessionId: e.target.value }) } },
                    h('option', { value: '' }, '从会话列表选择…'),
                    sessionItems.map((x) => h('option', { key: String(x.id), value: String(x.id) }, String(x.id) + (x.title ? ' · ' + String(x.title).slice(0, 24) : '') + (x.state ? ' [' + String(x.state) + ']' : ''))),
                  ),
                )
              : (sessions && sessions.available === false ? h('div', { className: 'tt-faint', style: { marginTop: 6 } }, String(sessions.note || 'sessionController 不可用')) : null),
            h(
              'div',
              { className: 'tt-row' },
              h('span', { className: 'tt-sub' }, '唤醒源：'),
              wTypes.length
                ? wTypes.map((t) => {
                    const id = String(t.id || t)
                    const on = wakeTypes.includes(id)
                    return h('label', { className: 'tt-check', key: id, title: String(t.note || '') }, h('input', { type: 'checkbox', checked: on, onChange: () => toggleWakeType(id) }), String(t.label || id) + ' · ' + String(t.status || ''))
                  })
                : ['hot', 'publish', 'comment', 'notify'].map((id) => h('label', { className: 'tt-check', key: id }, h('input', { type: 'checkbox', checked: wakeTypes.includes(id), onChange: () => toggleWakeType(id) }), id)),
            ),
            h(
              'div',
              { className: 'tt-row' },
              h(Field, { label: '轮询间隔（秒）' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(ws.wakeIntervalSec ?? 45), key: 'wis:' + String(ws.wakeIntervalSec), onBlur: (e) => saveWake({ wakeIntervalSec: Number(e.target.value) }) })),
              h(Field, { label: '最小间隔（秒）' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(ws.wakeMinGapSec ?? 60), key: 'wmg:' + String(ws.wakeMinGapSec), onBlur: (e) => saveWake({ wakeMinGapSec: Number(e.target.value) }) })),
              h(Field, { label: '每小时上限' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(ws.wakeMaxPerHour ?? 20), key: 'wmh:' + String(ws.wakeMaxPerHour), onBlur: (e) => saveWake({ wakeMaxPerHour: Number(e.target.value) }) })),
              h(Field, { label: '单次最多摘要条数' }, h('input', { className: 'tt-input', type: 'number', defaultValue: String(ws.wakeMaxItems ?? 3), key: 'wmi:' + String(ws.wakeMaxItems), onBlur: (e) => saveWake({ wakeMaxItems: Number(e.target.value) }) })),
            ),
            wakeMsg ? h('div', { className: 'tt-item-text', style: { marginTop: 6 } }, wakeMsg) : null,
            h(
              'div',
              { className: 'tt-section-title', style: { marginTop: 12 } },
              h('span', null, '待处理动态（' + pending.length + '）'),
              pending.length ? h(Btn, { sm: true, onClick: ackAllWake }, '全部确认') : null,
            ),
            pending.length
              ? h('div', { className: 'tt-list' }, pending.slice(0, 20).map((p, i) => h('div', { className: 'tt-item', key: String(p.id || i) }, h('div', { className: 'tt-item-title' }, String(p.title || p.type || '(事件)')), h('div', { className: 'tt-item-meta' }, h('span', { className: 'tt-badge' }, String(p.type || '')), h('span', null, hhmm(p.at))))))
              : h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '队列为空（各源首次轮询只做基线，不把旧热榜/旧评论/旧通知当新事件）'),
          ),
          // 风控
          h(
            Card,
            { title: '风控冷却', extra: h('span', { className: 'tt-badges' }, [risk.cooling ? h('span', { className: 'tt-badge bad' }, '冷却中 · 至 ' + hhmm(risk.until)) : h('span', { className: 'tt-badge ok' }, '正常')]) },
            risk.cooling ? h('div', { className: 'tt-item-text' }, '原因：' + String(risk.reason || '') + '（写操作暂停，读不受影响）') : h('div', { className: 'tt-faint' }, '最近没有触发风控信号（418/429/561、验证码、操作频繁等）。'),
            h('div', { className: 'tt-row' }, h(Btn, { kind: 'danger', sm: true, onClick: clearRisk, disabled: !risk.cooling }, '解除冷却')),
          ),
          // 接口台账
          h(
            Card,
            { title: '接口真实性台账', extra: h('span', { className: 'tt-faint' }, '与 README / /__tt/api/status 同源') },
            apiRows.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  apiRows.map((a, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: String(a.id || i) },
                      h(
                        'div',
                        { className: 'tt-item-title' },
                        h('span', { className: 'tt-badge ' + (a.status === 'verified' ? 'ok' : a.status === 'unconnected' ? 'bad' : 'warn'), style: { marginRight: 6 } }, String(a.status || '')),
                        String(a.title || a.id || ''),
                      ),
                      h('div', { className: 'tt-item-text' }, String(a.note || '')),
                      a.endpoint ? h('div', { className: 'tt-item-meta tt-mono' }, String(a.endpoint)) : null,
                    ),
                  ),
                )
              : h(Empty, null, '台账加载中…'),
          ),
          // 运行日志
          h(
            Card,
            {
              title: '运行日志',
              extra: h(Btn, { sm: true, onClick: loadOps }, '刷新日志/台账'),
            },
            h(ErrorBox, { text: logs && logs._err ? logs._err : '' }),
            logItems.length
              ? h(
                  'div',
                  { className: 'tt-list' },
                  logItems.map((l, i) =>
                    h(
                      'div',
                      { className: 'tt-item', key: 'log' + i },
                      h('div', { className: 'tt-item-title' }, h('span', { className: 'tt-badge ' + (l.ok === true ? 'ok' : l.ok === false ? 'bad' : ''), style: { marginRight: 6 } }, String(l.kind || 'log') + (l.action ? '·' + String(l.action) : '') + (l.ok === true ? ' ✓' : l.ok === false ? ' ✗' : '')), String(l.lastResult || l.error || l.message || l.status || (l.textLength != null ? '正文 ' + l.textLength + ' 字' : '') || '').slice(0, 120)),
                      h('div', { className: 'tt-item-meta' }, h('span', null, hhmm(l.at)), l.code ? h('span', { className: 'tt-badge bad' }, String(l.code)) : null, l.beforeCount != null || l.afterCount != null ? h('span', null, '计数 ' + String(l.beforeCount) + ' → ' + String(l.afterCount)) : null),
                    ),
                  ),
                )
              : h(Empty, null, '暂无运行日志'),
          ),
          // 数据位置与测试信息
          h(
            Card,
            { title: '数据位置 · 测试信息' },
            h('div', { className: 'tt-item-meta tt-mono' }, 'dataDir = ' + String(pond?.dataDir || '')),
            h('div', { className: 'tt-item-meta' }, h('span', null, '插件 ' + String(pond?.meta?.plugin || PANEL_ID) + ' v' + String(pond?.meta?.version || VERSION)), h('span', null, '专用 Edge 端口 ' + String(pond?.meta?.edgePort || s.edgePort || 9342)), h('span', null, '文章接入：' + (pond?.meta?.articleConnected ? '已接入' : '未接入'))),
            h('div', { className: 'tt-faint', style: { marginTop: 6 } }, '已实测（2026-12-20 登录态/匿名）：热榜、搜索 API（pd=information）、文章/评论/微头条/视频互动与楼中楼、微头条真发 2 条、文章单图与三图真发、登录昵称、唤醒 comment/notify 入队。未验证/未接：模型宿主线路真机发现、其它类型内容页（问答/图集）互动、分类/标签发布页无入口、负责会话真机投递、面板 DSH 桌面可视化点验。'),
            pond && Array.isArray(pond._errors) && pond._errors.length ? h('div', { className: 'tt-toast err' }, '聚合数据有部分读失败：' + pond._errors.join('；')) : null,
          ),
        )
      }

      let content = null
      if (tab === 'history') content = viewHistory()
      else if (tab === 'memory') content = viewMemory()
      else if (tab === 'diary') content = viewDiary()
      else if (tab === 'hot') content = viewHot()
      else if (tab === 'discover') content = viewDiscover()
      else if (tab === 'publish') content = viewPublish()
      else if (tab === 'settings') content = viewSettings()

      return h(
        'div',
        { className: 'tt' },
        h('style', { key: 'css' }, TT_CSS),
        h(
          'div',
          { key: 'inner', className: 'tt-inner' },
          hero,
          riskBanner,
          loginTip,
          toast ? h('div', { key: 'toast', className: 'tt-toast ' + (toast.kind === 'ok' ? 'ok' : 'err'), role: 'status' }, toast.text) : null,
          !pond && loading ? h('div', { className: 'tt-card' }, h('div', { className: 'tt-empty' }, '读取中…')) : null,
          !pond && !loading && loadErr
            ? h('div', { className: 'tt-card' }, [h('div', { key: 'e', className: 'tt-bad', style: { wordBreak: 'break-word' } }, loadErr), h('div', { key: 'r', style: { marginTop: 8 } }, h(Btn, { onClick: () => loadPond(false) }, '重试'))])
            : null,
          h(
            'div',
            { key: 'tabs', className: 'tt-tabs', role: 'tablist' },
            TABS.map((t) => h('button', { key: t.id, type: 'button', role: 'tab', 'aria-selected': tab === t.id, className: 'tt-tab' + (tab === t.id ? ' on' : ''), onClick: () => setTab(t.id) }, t.label)),
          ),
          content,
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) {
          console.warn('[toutiao-tide] 拿不到 slots 服务，面板未注册')
          return
        }
        slots.inject('sidebar.panellist', () =>
          slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 88, label: '头条潮' }, () => h(TideIcon, { size: 22 })),
        )
        slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, () => h(Panel)))
      },
    }
  },
  })
})()