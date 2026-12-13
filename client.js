// 插件更新 · 浏览器半边
//   - 侧栏一个「插件更新」入口：单独一枚渐变色块图标，和归藏设计 / 自动化任务那排线框图标明显区分
//   - 点开是主区域的整页（不是弹窗浮层）：渐变页头 + 四块彩色统计卡 + 可更新清单 + 已装插件清单 + 最近运行
//   - 数据全部来自宿主侧 /auto-update/api/*（state / bundles / check / apply / config）
window.__ModuleLoader__.load({
  id: 'dsh-auto-update',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const React = require('react')
    const h = React.createElement
    const PANEL = 'dsh-auto-update'
    const API = '/auto-update/api'
    const LABEL = '插件更新'
    const SELF = 'dsh-auto-update'

    /* 诊断探针：只留三条关键埋点，写进宿主 beacon.log，便于确认 apply 有没有被真正调用 */
    function probe(stage, detail) {
      try {
        void fetch(`${API}/beacon?stage=${encodeURIComponent(stage)}&detail=${encodeURIComponent(detail || '')}`, {
          cache: 'no-store',
        }).catch(() => {})
      } catch (_error) {}
    }

    /* ---------------- 小工具 ---------------- */

    function fmtClock(value) {
      if (!value) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function fmtRelative(value) {
      if (!value) return '还没检查过'
      const date = new Date(value)
      const diff = Date.now() - date.getTime()
      if (Number.isNaN(diff)) return '还没检查过'
      if (diff < 60 * 1000) return '刚刚'
      if (diff < 60 * 60 * 1000) return `${Math.floor(diff / 60000)} 分钟前`
      if (diff < 24 * 60 * 60 * 1000) return `${Math.floor(diff / 3600000)} 小时前`
      return `${Math.floor(diff / 86400000)} 天前`
    }

    function fmtTrigger(value) {
      if (!value) return '—'
      if (value === 'schedule') return '定时'
      if (value === 'manual') return '手动'
      if (value === 'startup') return '启动'
      return String(value)
    }

    function fmtDuration(ms) {
      if (typeof ms !== 'number' || ms < 0) return '—'
      if (ms < 1000) return `${ms} ms`
      if (ms < 60 * 1000) return `${(ms / 1000).toFixed(1)} 秒`
      const minutes = Math.floor(ms / 60000)
      const seconds = Math.round((ms % 60000) / 1000)
      return `${minutes} 分 ${seconds} 秒`
    }

    /* 失败原因：把后端错误码翻成人话，detail 作为第二行补充 */
    const FAIL_REASONS = {
      'bundle-in-use': '插件正在运行，热替换被拒绝（重启 DSH 后会自动重试）',
      'cancelled': '安装被取消',
      'restore-failed': '更新失败，旧版本回装也没成功，需要手动重装',
      'threw': '安装过程抛错',
      'unknown': '未知原因',
    }

    function failReason(item) {
      const code = String((item && item.error) || 'unknown')
      const label = FAIL_REASONS[code] || code
      const raw = String((item && item.detail) || '').trim()
      const detail = raw === label ? '' : raw
      return { label, detail }
    }

    function failCount(run) {
      return Array.isArray(run && run.failed) ? run.failed.length : 0
    }

    function fmtInterval(minutes) {
      if (typeof minutes !== 'number') return '—'
      if (minutes < 60) return `${minutes} 分钟`
      const hours = Math.round((minutes / 60) * 10) / 10
      return `${hours} 小时`
    }

    async function request(path, options) {
      const answer = await fetch(`${API}${path}`, Object.assign({ cache: 'no-store' }, options || {}))
      const text = await answer.text()
      let body = null
      try {
        body = text ? JSON.parse(text) : null
      } catch (_error) {
        body = null
      }
      if (!answer.ok) throw new Error((body && (body.detail || body.status)) || `${answer.status}`)
      return body
    }

    /* ---------------- 样式 ---------------- */

    const CSS = `
.dau-page {
  box-sizing: border-box;
  height: 100%;
  overflow: auto;
  padding: 30px 30px 48px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  font-size: 13px;
  line-height: 1.55;
  --dau-line: rgba(126, 138, 164, 0.22);
  --dau-soft: rgba(126, 138, 164, 0.10);
  --dau-ink-2: rgba(126, 138, 164, 0.9);
}
.dau-page * { box-sizing: border-box; }
/* 主区是个定高 flex 列：不让子块被压扁（否则页头会被挤成一条） */
.dau-page > * { flex: 0 0 auto; }

/* 顶部状态：一行小字（原先那个大渐变页头整个去掉了） */
.dau-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  font-size: 12px;
  color: rgba(126, 138, 164, 0.95);
  padding: 2px 4px;
}
.dau-meta-state {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 13px;
  color: rgba(48, 58, 84, 0.95);
}
.dau-meta-sep { color: rgba(126, 138, 164, 0.45); }
.dau-dot { width: 7px; height: 7px; border-radius: 50%; background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.16); }
.dau-dot.busy { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.18); animation: dau-pulse 1.1s ease-in-out infinite; }
@keyframes dau-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }

.dau-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(168px, 1fr)); gap: 12px; }
.dau-stat {
  border-radius: 16px;
  padding: 16px 18px;
  border: 1px solid transparent;
  background: var(--tone-solid, #64748b);
  color: #fff;
  display: flex;
  flex-direction: column;
  gap: 3px;
  box-shadow: 0 8px 18px -14px rgba(15, 23, 42, 0.7);
}
.dau-stat .k { font-size: 26px; font-weight: 700; color: #fff; letter-spacing: 0.01em; line-height: 1.1; }
.dau-stat .t { font-size: 12px; font-weight: 600; color: rgba(255, 255, 255, 0.94); }
.dau-stat .s { font-size: 11px; color: rgba(255, 255, 255, 0.74); }
.tone-green { --tone: #16a34a; --tone-solid: #16a34a; }
.tone-amber { --tone: #f59e0b; --tone-solid: #f59e0b; }
.tone-blue  { --tone: #2563eb; --tone-solid: #2563eb; }
.tone-violet{ --tone: #7c3aed; --tone-solid: #7c3aed; }
.tone-red   { --tone: #dc2626; --tone-solid: #dc2626; }

.dau-restart {
  display: flex; align-items: center; gap: 10px;
  padding: 10px 14px; border-radius: 14px;
  background: linear-gradient(90deg, rgba(245, 158, 11, 0.16), rgba(245, 158, 11, 0.06));
  border: 1px solid rgba(245, 158, 11, 0.35);
}
.dau-restart i {
  width: 8px; height: 8px; border-radius: 50%;
  background: #f59e0b; box-shadow: 0 0 0 4px rgba(245, 158, 11, 0.16);
  flex: none;
}
.dau-restart b { font-size: 13px; color: #b45309; font-weight: 600; }
.dau-restart span { font-size: 12px; color: var(--dau-ink-2); }
.dau-topbar { display: flex; align-items: center; gap: 8px; min-height: 22px; }
.dau-gear {
  border: 1px solid var(--dau-line); background: rgba(255, 255, 255, 0.7);
  color: rgba(48, 58, 84, 0.7); width: 28px; height: 28px; border-radius: 9px;
  font-size: 14px; line-height: 1; cursor: pointer; display: inline-flex;
  align-items: center; justify-content: center; transition: all 140ms ease;
}
.dau-gear:hover { color: #1e2230; background: #fff; box-shadow: 0 1px 4px rgba(15, 23, 42, 0.12); }
.dau-selfup {
  border: 1px solid #f0c48a; background: #fff7ed; color: #b45309;
  font-family: inherit; font-size: 11px; line-height: 1; padding: 5px 9px;
  border-radius: 999px; cursor: pointer; white-space: nowrap;
}
.dau-selfup:hover { background: #ffedd5; }
.dau-mask {
  position: fixed; inset: 0; background: rgba(15, 23, 42, 0.34);
  backdrop-filter: blur(2px); z-index: 80; display: flex; align-items: flex-start;
  justify-content: center; padding: 42px 20px; overflow: auto;
}
.dau-sheet {
  width: min(760px, 100%); background: #fff; border-radius: 18px;
  box-shadow: 0 30px 70px -30px rgba(15, 23, 42, 0.55); overflow: hidden;
}
.dau-sheet-head { display: flex; align-items: center; gap: 10px; padding: 16px 20px; border-bottom: 1px solid var(--dau-line); }
.dau-sheet-head h2 { margin: 0; font-size: 15px; }
.dau-sheet-head > span { font-size: 11.5px; color: var(--dau-ink-2); }
.dau-sheet-body { padding: 4px 20px 20px; display: flex; flex-direction: column; gap: 6px; max-height: none; overflow: visible; }
.dau-set-title { font-size: 11px; font-weight: 700; letter-spacing: 0.08em; color: rgba(126, 138, 164, 0.95); padding: 14px 0 4px; }
.dau-set-row { display: flex; align-items: center; gap: 14px; padding: 9px 0; border-top: 1px solid rgba(126, 138, 164, 0.14); }
.dau-set-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.dau-set-label .t { font-size: 12.5px; font-weight: 600; color: rgba(30, 34, 48, 0.95); }
.dau-set-label .d { font-size: 11px; color: var(--dau-ink-2); }
.dau-check { width: 16px; height: 16px; accent-color: #6d5efc; cursor: pointer; flex: none; }
.dau-input {
  font: inherit; font-size: 12.5px; padding: 5px 10px; border-radius: 9px;
  border: 1px solid var(--dau-line); background: #fff; color: inherit; outline: none; width: 120px;
}
.dau-input:focus { border-color: rgba(59, 130, 246, 0.55); }
.dau-set-actions { display: flex; align-items: center; gap: 8px; padding: 4px 0 8px; }
.dau-skip-list { display: flex; flex-direction: column; max-height: 220px; overflow: auto; border: 1px solid var(--dau-line); border-radius: 12px; }
.dau-skip-row { display: flex; align-items: center; gap: 10px; padding: 7px 12px; font-size: 12px; border-bottom: 1px solid rgba(126, 138, 164, 0.12); cursor: pointer; }
.dau-skip-row:last-child { border-bottom: none; }
.dau-skip-row:hover { background: rgba(109, 94, 252, 0.05); }
.dau-tabs { display: flex; gap: 6px; padding: 4px; border-radius: 14px; background: rgba(126, 138, 164, 0.10); align-self: flex-start; }
.dau-tab { border: none; background: transparent; border-radius: 10px; padding: 7px 16px; font: inherit; font-size: 12.5px; font-weight: 600; color: rgba(48, 58, 84, 0.62); cursor: pointer; transition: all 140ms ease; }
.dau-tab:hover { color: #1e2230; }
.dau-tab.on { background: #fff; color: #1e2230; box-shadow: 0 1px 3px rgba(15, 23, 42, 0.10); }
.dau-view { display: flex; flex-direction: column; gap: 14px; }
.dau-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.dau-btn {
  appearance: none;
  border: 1px solid var(--dau-line);
  background: var(--dau-soft);
  color: inherit;
  font: inherit;
  font-size: 12.5px;
  padding: 7px 14px;
  border-radius: 10px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: transform 0.12s ease, background 0.15s ease, border-color 0.15s ease;
}
.dau-btn:hover:not(:disabled) { background: rgba(126, 138, 164, 0.18); border-color: rgba(126, 138, 164, 0.4); }
.dau-btn:active:not(:disabled) { transform: translateY(1px); }
.dau-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.dau-btn.primary {
  color: #fff;
  border: none;
  background: linear-gradient(135deg, #6d5efc, #3b82f6);
  box-shadow: 0 10px 24px -14px rgba(76, 86, 240, 0.9);
}
.dau-btn.primary:hover:not(:disabled) { filter: brightness(1.06); background: linear-gradient(135deg, #6d5efc, #3b82f6); }
.dau-btn.gold { border-color: rgba(245, 158, 11, 0.42); background: rgba(245, 158, 11, 0.14); }
.dau-spacer { flex: 1 1 auto; }

.dau-switch { display: inline-flex; align-items: center; gap: 8px; font-size: 12.5px; color: var(--dau-ink-2); }
.dau-switch button {
  width: 36px;
  height: 20px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--dau-line);
  background: rgba(126, 138, 164, 0.28);
  position: relative;
  cursor: pointer;
  transition: background 0.16s ease;
}
.dau-switch button i {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.3);
  transition: left 0.16s ease;
}
.dau-switch button[data-on='true'] { background: linear-gradient(135deg, #4b8bf5, #1fb6cf); border-color: transparent; }
.dau-switch button[data-on='true'] i { left: 18px; }
.dau-select {
  font: inherit;
  font-size: 12.5px;
  color: inherit;
  padding: 5px 8px;
  border-radius: 9px;
  border: 1px solid var(--dau-line);
  background: var(--dau-soft);
}

.dau-section { display: flex; flex-direction: column; gap: 10px; }
.dau-section-head { display: flex; align-items: baseline; gap: 10px; }
.dau-section-head h2 { margin: 0; font-size: 13.5px; font-weight: 700; letter-spacing: 0.01em; }
.dau-section-head span { font-size: 11.5px; color: var(--dau-ink-2); }

.dau-list { display: flex; flex-direction: column; gap: 8px; }
.dau-card-list { border: 1px solid var(--dau-line); border-radius: 14px; overflow: hidden; }
.dau-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--dau-line);
  background: transparent;
}
.dau-row:last-child { border-bottom: none; }
.dau-row:hover { background: var(--dau-soft); }
.dau-name { font-weight: 600; font-size: 12.5px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.dau-meta { font-size: 11.5px; color: var(--dau-ink-2); }
.dau-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
  border: 1px solid transparent;
}
.dau-pill.green { color: #15803d; background: rgba(34, 197, 94, 0.16); border-color: rgba(34, 197, 94, 0.3); }
.dau-pill.amber { color: #b45309; background: rgba(245, 158, 11, 0.18); border-color: rgba(245, 158, 11, 0.32); }
.dau-pill.blue  { color: #1d4ed8; background: rgba(59, 130, 246, 0.16); border-color: rgba(59, 130, 246, 0.3); }
.dau-pill.violet{ color: #6d28d9; background: rgba(139, 92, 246, 0.16); border-color: rgba(139, 92, 246, 0.3); }
.dau-pill.red   { color: #b91c1c; background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.3); }
.dau-pill.grey  { color: inherit; background: rgba(126, 138, 164, 0.16); border-color: var(--dau-line); }
.dau-arrow { color: var(--dau-ink-2); font-size: 12px; }
.dau-search {
  font: inherit;
  font-size: 12.5px;
  color: inherit;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid var(--dau-line);
  background: var(--dau-soft);
  width: 190px;
  outline: none;
}
.dau-search:focus { border-color: rgba(59, 130, 246, 0.55); }
.dau-row-block { align-items: flex-start; gap: 8px; }
.dau-fail-body { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1 1 auto; }
.dau-fail-head { display: flex; align-items: baseline; gap: 8px; }
.dau-fail-reason { font-size: 12px; color: #b91c1c; }
.dau-fail-detail { font-size: 11.5px; color: #8a90a0; word-break: break-word; }
.dau-fail-count { font-size: 12px; color: #b91c1c; }

.dau-empty {
  border: 1px dashed var(--dau-line);
  border-radius: 14px;
  padding: 18px;
  font-size: 12.5px;
  color: var(--dau-ink-2);
  text-align: center;
}
.dau-note { font-size: 11.5px; color: var(--dau-ink-2); }
.dau-builtin { display: flex; flex-direction: column; }
.dau-error {
  border: 1px solid rgba(239, 68, 68, 0.4);
  background: rgba(239, 68, 68, 0.1);
  color: #b91c1c;
  border-radius: 12px;
  padding: 9px 13px;
  font-size: 12px;
}
.dau-grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 14px; align-items: start; }
.dau-progress { height: 6px; border-radius: 999px; background: rgba(126, 138, 164, 0.22); overflow: hidden; }
.dau-progress i { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #6d5efc, #3b82f6, #1fb6cf); transition: width 0.4s ease; }

/* 版本管理 / 备份 / 体检 */
.dau-row-group { border-bottom: 1px solid var(--dau-line); }
.dau-row-group:last-child { border-bottom: none; }
.dau-row-group .dau-row { border-bottom: none; cursor: pointer; }
.dau-row-group .dau-row:hover { background: rgba(109, 94, 252, 0.06); }
.dau-chevron { width: 14px; text-align: center; color: rgba(126, 138, 164, 0.9); font-size: 11px; }
.dau-versions { padding: 4px 12px 12px 12px; background: rgba(126, 138, 164, 0.04); }
.dau-versions-head { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: rgba(126, 138, 164, 0.95); padding: 6px 2px; }
.dau-version-row { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 9px; font-size: 12px; }
.dau-version-row:nth-child(odd) { background: rgba(255, 255, 255, 0.6); }
.dau-version-row.is-current { background: rgba(109, 94, 252, 0.10); }
.dau-version { font-variant-numeric: tabular-nums; font-weight: 600; color: rgba(48, 58, 84, 0.95); min-width: 74px; }
.dau-version-at { color: rgba(126, 138, 164, 0.95); font-size: 11px; }
.dau-btn.tiny { padding: 2px 9px; font-size: 11.5px; border-radius: 8px; }
.dau-btn.danger { color: #b91c1c; border-color: rgba(239, 68, 68, 0.35); background: rgba(239, 68, 68, 0.08); }
.dau-btn.danger:hover:not(:disabled) { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.5); }
.dau-issue { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.dau-issue .dau-name { font-weight: 600; }
.dau-note-bar {
  display: flex; align-items: center; gap: 8px; padding: 8px 12px;
  border-radius: 12px; font-size: 12px;
  color: rgba(48, 58, 84, 0.95);
  background: rgba(109, 94, 252, 0.08);
  border: 1px solid rgba(109, 94, 252, 0.18);
}
`

    function ensureCss() {
      if (typeof document === 'undefined') return
      if (document.getElementById('dau-panel-css')) return
      const tag = document.createElement('style')
      tag.id = 'dau-panel-css'
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /* ---------------- 组件 ---------------- */

    const REASON_TEXT = {
      'no-newer-version': '已是最新',
      'up-to-date': '已是最新',
      self: '不自动更新自身',
      'git-install': 'Git 安装',
      'list-failed': '读不到市场版本',
      'list-refused': '市场拒绝',
      'no-version': '没有可用版本',
      incompatible: '与当前 DSH 不兼容',
      'install-failed': '安装失败',
      'bundle-in-use': '运行中占用，已排队重试',
    }

    function reasonText(reason) {
      if (!reason) return '跳过'
      return REASON_TEXT[reason] || String(reason)
    }

    function useSnapshot() {
      const [data, setData] = React.useState(null)
      const [bundles, setBundles] = React.useState(null)
      const [error, setError] = React.useState('')
      const alive = React.useRef(true)

      const load = React.useCallback(async () => {
        try {
          const [state, list] = await Promise.all([request('/state'), request('/bundles').catch(() => null)])
          if (!alive.current) return
          setData(state)
          if (list) setBundles(list.rows || [])
          setError('')
        } catch (error2) {
          if (!alive.current) return
          setError(String((error2 && error2.message) || error2))
        }
      }, [])

      React.useEffect(() => {
        alive.current = true
        ensureCss()
        void load()
        const timer = setInterval(() => {
          void load()
        }, 4000)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [load])

      return { data, bundles, error, load }
    }

    function Toggle(props) {
      return h(
        'span',
        { className: 'dau-switch' },
        h('button', {
          type: 'button',
          role: 'switch',
          'aria-checked': props.on ? 'true' : 'false',
          'data-on': props.on ? 'true' : 'false',
          title: props.title || '',
          disabled: props.disabled,
          onClick: () => props.onChange(!props.on),
        }, h('i', null)),
        props.label,
      )
    }

    function StatCard(props) {
      return h(
        'div',
        { className: `dau-stat tone-${props.tone || 'blue'}` },
        h('div', { className: 'k' }, props.value),
        h('div', { className: 't' }, props.title),
        props.sub ? h('div', { className: 's' }, props.sub) : null,
      )
    }

    function Pill(props) {
      return h('span', { className: `dau-pill ${props.tone || 'grey'}` }, props.children || props.text)
    }

    function Panel() {
      const { data, bundles, error, load } = useSnapshot()
      const [busy, setBusy] = React.useState('')
      const [query, setQuery] = React.useState('')
      const [expanded, setExpanded] = React.useState('')
      const [catalog, setCatalog] = React.useState({})
      const [health, setHealth] = React.useState(null)
      const [backups, setBackups] = React.useState([])
      const [note, setNote] = React.useState('')
      const [view, setView] = React.useState('update')
      const [showSettings, setShowSettings] = React.useState(false)
      const [skipQuery, setSkipQuery] = React.useState('')

      const loadCatalog = React.useCallback(async (name) => {
        setCatalog((prev) => Object.assign({}, prev, { [name]: { loading: true, error: '', data: (prev[name] || {}).data || null } }))
        try {
          const answer = await request(`/versions?name=${encodeURIComponent(name)}`)
          setCatalog((prev) => Object.assign({}, prev, { [name]: { loading: false, error: '', data: answer } }))
        } catch (error2) {
          setCatalog((prev) => Object.assign({}, prev, { [name]: { loading: false, error: String((error2 && error2.message) || error2), data: (prev[name] || {}).data || null } }))
        }
      }, [])

      const loadHealth = React.useCallback(async () => {
        try {
          const [report, list] = await Promise.all([request('/health'), request('/backups')])
          setHealth(report || { issues: [] })
          setBackups(Array.isArray(list && list.backups) ? list.backups : [])
        } catch (error2) {
          setHealth({ issues: [], error: String((error2 && error2.message) || error2) })
        }
      }, [])

      React.useEffect(() => {
        void loadHealth()
      }, [loadHealth])

      const switchVersion = async (name, version) => {
        setNote(`正在切换 ${name} → ${version} …`)
        try {
          const answer = await request('/switch', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name, version }),
          })
          if (answer && answer.ok) {
            const tail = answer.staged ? '（运行中占用，已铺到磁盘，重启后生效）' : answer.restartRequired ? '（下次启动生效）' : ''
            setNote(`${name} 现在是 ${answer.to || version} ${tail}`.trim())
          } else {
            setNote(`切换失败：${(answer && answer.note) || '未知原因'}`)
          }
          await load()
          await loadCatalog(name)
          await loadHealth()
        } catch (error2) {
          setNote(`切换失败：${String((error2 && error2.message) || error2)}`)
        }
      }

      const uninstall = async (name) => {
        const ask = typeof window !== 'undefined' && typeof window.confirm === 'function'
        if (ask && !window.confirm(`卸载 ${name}？会先把当前版本整份备份。`)) return
        setNote(`正在卸载 ${name} …`)
        try {
          const answer = await request('/uninstall', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ name }),
          })
          if (answer && answer.ok) setNote(`${name} 已卸载${answer.backup ? '（旧版本已备份，可恢复）' : ''}`)
          else setNote(`卸载未完成：${(answer && answer.message) || '宿主拒绝了这一步'}`)
          await load()
          await loadHealth()
        } catch (error2) {
          setNote(`卸载失败：${String((error2 && error2.message) || error2)}`)
        }
      }

      const restoreBackup = async (id, name) => {
        setNote(`正在恢复 ${name || ''} 的备份 …`)
        try {
          const answer = await request('/restore', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id }),
          })
          setNote(answer && answer.ok ? `已恢复 ${answer.name}@${answer.version || ''}` : '恢复失败')
          await load()
          await loadHealth()
          if (answer && answer.name) await loadCatalog(answer.name)
        } catch (error2) {
          setNote(`恢复失败：${String((error2 && error2.message) || error2)}`)
        }
      }

      const settings = (data && data.settings) || null
      const running = Boolean(data && data.running)
      const progress = (data && data.progress) || null
      const lastRun = (data && data.lastRun) || null
      const lastCheck = (data && data.lastCheck) || null
      const pending = (data && data.pending) || []
      const history = (data && data.history) || []
      const versions = (lastCheck && lastCheck.versions) || {}
      const available = Object.keys(versions)

      const selfUpdate = (data && data.selfUpdate) || null
      const applySelfUpdate = async () => {
        setBusy('self')
        setNote('正在检查自身版本…')
        try {
          const answer = await request('/self-update', { method: 'POST' })
          if (answer && answer.action === 'staged') {
            setNote(`自身 ${answer.latest || ''} 已装到磁盘，重启 DSH 后生效`)
          } else if (answer && answer.action === 'link-install') {
            setNote(answer.hint || '当前是本地链接安装，请在仓库里 git pull')
          } else if (answer && answer.action === 'up-to-date') {
            setNote('自身已是最新版本')
          } else {
            setNote(`自身更新失败：${(answer && (answer.detail || answer.error)) || '未知原因'}`)
          }
          await load()
        } catch (error2) {
          setNote(`自身更新失败：${String((error2 && error2.message) || error2)}`)
        } finally {
          setBusy('')
        }
      }

      const act = async (path, body, tag) => {
        setBusy(tag || path)
        try {
          await request(path, body === undefined ? { method: 'POST' } : { method: 'POST', body: JSON.stringify(body || {}), headers: { 'content-type': 'application/json' } })
          await load()
        } catch (error2) {
          setBusy('')
          window.setTimeout(() => { void load() }, 200)
          throw error2
        } finally {
          window.setTimeout(() => setBusy(''), 600)
        }
      }

      const setConfig = (patch) => act('/config', patch, 'config')

      const statusText = running
        ? progress && progress.phase === 'installing'
          ? '正在更新'
          : '正在检查'
        : '空闲'
      const progressTotal = progress && typeof progress.total === 'number' ? progress.total : 0
      const progressIndex = progress && typeof progress.index === 'number' ? progress.index : 0
      const progressPercent = progressTotal > 0 ? Math.min(100, Math.round((progressIndex / progressTotal) * 100)) : running ? 18 : 0

      const skippedOf = (name) => {
        const list = (lastRun && Array.isArray(lastRun.skipped) ? lastRun.skipped : []).filter((row) => row && row.name === name)
        return list.length > 0 ? list[0] : null
      }

      const statusOf = (row) => {
        const failedHit = lastRun && Array.isArray(lastRun.failed)
          ? lastRun.failed.find((item2) => item2 && item2.name === row.name)
          : null
        if (failedHit) {
          const reason = failReason(failedHit)
          return { tone: 'red', text: '上次失败', title: `原因：${reason.label}${reason.detail ? `（${reason.detail}）` : ''}` }
        }
        if (versions[row.name]) return { tone: 'amber', text: `可更新 ${versions[row.name].to}` }
        if (lastRun && Array.isArray(lastRun.installed) && lastRun.installed.some((item2) => item2 && item2.name === row.name)) {
          return { tone: 'green', text: '本次已更新' }
        }
        if (row.name === SELF) return { tone: 'violet', text: '自身' }
        if (row.update === 'git') return { tone: 'blue', text: 'Git 安装' }
        const skipped = skippedOf(row.name)
        if (skipped) return { tone: 'grey', text: reasonText(skipped.reason) }
        return { tone: 'grey', text: '跟踪中' }
      }

      const rows = React.useMemo(() => {
        const list = Array.isArray(bundles) ? bundles : []
        const keyword = query.trim().toLowerCase()
        const filtered = keyword === '' ? list : list.filter((row) => row.name.toLowerCase().includes(keyword))
        return filtered.slice().sort((a, b) => {
          const av = versions[a.name] ? 0 : 1
          const bv = versions[b.name] ? 0 : 1
          if (av !== bv) return av - bv
          return a.name.localeCompare(b.name)
        })
      }, [bundles, query, versions])

      const installedThisRun = lastRun && Array.isArray(lastRun.installed) ? lastRun.installed : []
      const failedThisRun = lastRun && Array.isArray(lastRun.failed) ? lastRun.failed : []
      const skippedThisRun = lastRun && Array.isArray(lastRun.skipped) ? lastRun.skipped : []

      /* 只把「装进来的插件」放前面；DSH 自带的内置包单独收在下面，不跟插件混成一片 */
      const isBuiltIn = (row) => /^@deepseek-ai\//.test(row.name) || /^billion-context$/.test(row.name)
      const ownRows = rows.filter((row) => !isBuiltIn(row))
      const builtInRows = rows.filter((row) => isBuiltIn(row))
      const excluded = Array.isArray(settings && settings.exclude) ? settings.exclude : []
      const setExclude = (name, on) => {
        const next = on
          ? excluded.filter((item) => item !== name).concat([name])
          : excluded.filter((item) => item !== name)
        void setConfig({ exclude: next }).catch(() => {})
      }
      const setRow = (title, desc, control) => h('div', { className: 'dau-set-row' },
        h('div', { className: 'dau-set-label' },
          h('span', { className: 't' }, title),
          h('span', { className: 'd' }, desc),
        ),
        control,
      )
      const setCheck = (on, onChange) => h('input', {
        type: 'checkbox',
        className: 'dau-check',
        checked: Boolean(on),
        disabled: busy === 'config',
        onChange: (event) => { void onChange(event.target.checked).catch(() => {}) },
      })
      const setNumber = (value, min, max, onChange, unit) => h('label', { className: 'dau-set-label', style: { flex: 'none', flexDirection: 'row', alignItems: 'center', gap: '6px' } },
        h('input', {
          type: 'number',
          className: 'dau-input',
          value: String(value),
          min,
          max,
          disabled: busy === 'config',
          onChange: (event) => {
            const next = Number(event.target.value)
            if (!Number.isFinite(next)) return
            void onChange(Math.max(min, Math.min(max, next))).catch(() => {})
          },
        }),
        unit ? h('span', { className: 'd', style: { fontSize: '11px', color: 'var(--dau-ink-2)' } }, unit) : null,
      )
      const skipRows = ownRows.filter((row) => skipQuery.trim() === '' || row.name.toLowerCase().includes(skipQuery.trim().toLowerCase()))
      const needsRestart = Boolean(
        (lastRun && lastRun.restartRequired) ||
        (Array.isArray(pending) && pending.some((item2) => item2 && item2.reason === 'prestaged')),
      )

      return h(
        'div',
        { className: 'dau-page' },

        /* 顶部：左边一个状态点（悬停看时间），右边设置 */
        h('div', { className: 'dau-topbar' },
          h('span', {
            className: `dau-dot${running ? ' busy' : ''}`,
            style: { cursor: 'help' },
            title: running
              ? '正在检查更新…'
              : `上次检查 ${fmtRelative(lastCheck && lastCheck.at)} · ${settings && settings.enabled ? `下一次自动检查 ${fmtClock(data.nextRunAt)}` : '自动检查已关闭'}`,
          }),
          h('span', { className: 'dau-spacer' }),
          selfUpdate && selfUpdate.available
            ? h('button', {
                type: 'button',
                className: 'dau-selfup',
                title: `当前 ${selfUpdate.current || '?'}，最新 ${selfUpdate.latest || '?'}（来源 ${selfUpdate.source || '未知'}；安装方式 ${selfUpdate.install || '未知'}）`,
                onClick: () => { void applySelfUpdate() },
              }, `自身有新版 ${selfUpdate.latest}`)
            : null,
          h('button', {
            type: 'button',
            className: 'dau-gear',
            title: '设置',
            onClick: () => setShowSettings(true),
          }, '⚙'),
        ),

        /* 两个板块：插件更新 / 备份与体检 */
        h('div', { className: 'dau-tabs' },
          h('button', {
            type: 'button',
            className: `dau-tab${view === 'update' ? ' on' : ''}`,
            onClick: () => setView('update'),
          }, '插件更新'),
          h('button', {
            type: 'button',
            className: `dau-tab${view === 'maintain' ? ' on' : ''}`,
            onClick: () => setView('maintain'),
          }, '备份与体检'),
        ),

        h('div', { className: 'dau-view', style: view === 'update' ? null : { display: 'none' } },

        needsRestart
          ? h('div', { className: 'dau-restart' },
              h('i', null),
              h('span', null, '需要重启 DSH 才会加载新版本'),
              h('span', { className: 'dau-spacer' }),
              h('button', {
                type: 'button',
                className: 'dau-btn primary',
                disabled: busy !== '',
                onClick: () => { void act('/restart', {}, 'restart').catch(() => {}) },
              }, busy === 'restart' ? '正在重启…' : '立即重启'),
            )
          : null,

        /* 统计色块 */
        h(
          'div',
          { className: 'dau-stats' },
          h(StatCard, {
            tone: 'green',
            value: installedThisRun.length,
            title: '本次运行已更新',
            sub: lastRun ? `完成于 ${fmtClock(lastRun.finishedAt)}` : '还没有运行记录',
          }),
          h(StatCard, {
            tone: 'amber',
            value: available.length + pending.length,
            title: '待处理更新',
            sub: pending.length > 0 ? `${pending.length} 个等待重试` : available.length > 0 ? '点下面「全部升级」即可安装' : '没有可用更新',
          }),
          h(StatCard, {
            tone: 'blue',
            value: lastRun && typeof lastRun.checked === 'number' ? lastRun.checked : '—',
            title: '上次检查的插件数',
            sub: lastCheck && lastCheck.at ? `检查于 ${fmtClock(lastCheck.at)}` : '尚未检查',
          }),
          h(StatCard, {
            tone: 'violet',
            value: lastRun ? fmtDuration(lastRun.durationMs) : '—',
            title: '上次运行耗时',
            sub: lastRun ? `${failedThisRun.length} 个失败 · ${skippedThisRun.length} 个跳过` : '还没有运行记录',
          }),
        ),

        error ? h('div', { className: 'dau-error' }, `读取状态失败：${error}`) : null,

        /* 操作条 */
        h(
          'div',
          { className: 'dau-toolbar' },
          h('button', {
            type: 'button',
            className: 'dau-btn primary',
            disabled: running || busy !== '',
            onClick: () => { void act('/check', {}, 'check').catch(() => {}) },
          }, running ? '检查中…' : '立即检查'),
          h('button', {
            type: 'button',
            className: 'dau-btn gold',
            disabled: running || busy !== '' || available.length === 0,
            onClick: () => { void act('/apply', {}, 'apply').catch(() => {}) },
          }, `全部升级${available.length > 0 ? ` (${available.length})` : ''}`),
          h('button', {
            type: 'button',
            className: 'dau-btn',
            disabled: busy !== '',
            onClick: () => { void load() },
          }, '刷新'),
        ),

        running
          ? h('div', null,
              h('div', { className: 'dau-progress' }, h('i', { style: { width: `${progressPercent}%` } })),
              h('div', { className: 'dau-note', style: { marginTop: '6px' } }, progress && progress.current ? `正在处理 ${progress.current}` : progress && progress.phase === 'installing' ? '正在安装更新…' : '正在读取市场版本列表…'))
          : null,

        /* 可更新 + 等待重试 */
        available.length > 0 || pending.length > 0
          ? h(
              'div',
              { className: 'dau-section' },
              h('div', { className: 'dau-section-head' },
                h('h2', null, '可更新'),
                h('span', null, available.length > 0 ? `${available.length} 个包有新版本` : '没有可更新的包'),
              ),
              available.length > 0
                ? h('div', { className: 'dau-card-list' },
                    available.map((name) => h('div', { className: 'dau-row', key: name },
                      h(Pill, { tone: 'amber', text: '可更新' }),
                      h('span', { className: 'dau-name' }, name),
                      h('span', { className: 'dau-arrow' }, `${versions[name].from || '?'} → ${versions[name].to}`),
                      h('span', { className: 'dau-spacer' }),
                      h('button', {
                        type: 'button',
                        className: 'dau-btn',
                        disabled: running || busy !== '',
                        onClick: () => { void act('/apply', { only: [name] }, `one:${name}`).catch(() => {}) },
                      }, '升级'),
                    )),
                  )
                : null,
              pending.length > 0
                ? h('div', null,
                    h('div', { className: 'dau-section-head' }, h('h2', null, '等待重试'), h('span', null, '上次被运行中的插件占用，重启后自动继续')),
                    h('div', { className: 'dau-card-list' },
                      pending.map((item2) => h('div', { className: 'dau-row', key: item2.name },
                        h(Pill, { tone: 'violet', text: '排队中' }),
                        h('span', { className: 'dau-name' }, item2.name),
                        h('span', { className: 'dau-arrow' }, `${item2.from || '?'} → ${item2.to || '?'}`),
                        h('span', { className: 'dau-spacer' }),
                        h('span', { className: 'dau-meta' }, `${reasonText(item2.reason)} · ${fmtRelative(item2.at)}`),
                      )),
                    ))
                : null,
            )
          : null,

        /* 清单 + 最近运行 */
        note ? h('div', { className: 'dau-note-bar' }, note) : null,

        h(
          'div',
          { className: 'dau-grid-2' },
          h(
            'div',
            { className: 'dau-section' },
            h('div', { className: 'dau-section-head' },
              h('h2', null, '已装插件'),
              h('span', null, bundles ? `${ownRows.length} 个` : '读取中…'),
              h('span', { className: 'dau-spacer' }),
              h('input', {
                className: 'dau-search',
                placeholder: '筛选包名…',
                value: query,
                onChange: (event) => setQuery(event.target.value),
              }),
            ),
            bundles === null
              ? h('div', { className: 'dau-empty' }, '正在读取已安装插件…')
              : rows.length === 0
                ? h('div', { className: 'dau-empty' }, '没有匹配的插件')
                : h('div', { className: 'dau-card-list', style: { maxHeight: '340px', overflow: 'auto' } },
                    ownRows.map((row) => {
                      const state = statusOf(row)
                      const open = expanded === row.name
                      const info = catalog[row.name] || null
                      const entries = info && info.data && Array.isArray(info.data.versions) ? info.data.versions : []
                      return h('div', { className: 'dau-row-group', key: row.name },
                        h('div', {
                          className: 'dau-row',
                          onClick: () => {
                            const next = open ? '' : row.name
                            setExpanded(next)
                            if (!open && info === null) void loadCatalog(row.name)
                          },
                        },
                          h('span', { className: 'dau-chevron' }, open ? '▾' : '▸'),
                          h('span', { className: 'dau-name' }, row.name),
                          h('span', { className: 'dau-meta' }, row.version || '—'),
                          h('span', { className: 'dau-spacer' }),
                          h(Pill, { tone: state.tone, text: state.text, title: state.title || '' }),
                        ),
                        open
                          ? h('div', { className: 'dau-versions' },
                              h('div', { className: 'dau-versions-head' },
                                h('span', null, info === null || info.loading
                                  ? '正在读取 npm 上的版本…'
                                  : info.error
                                    ? `读取失败：${info.error}`
                                    : `可安装 ${entries.length} 个版本${info.data && info.data.host ? `（当前 DSH ${info.data.host}）` : ''}`),
                                h('span', { className: 'dau-spacer' }),
                                h('button', {
                                  type: 'button',
                                  className: 'dau-btn tiny',
                                  onClick: (event) => { event.stopPropagation(); void loadCatalog(row.name) },
                                }, '刷新版本'),
                                h('button', {
                                  type: 'button',
                                  className: 'dau-btn tiny danger',
                                  disabled: busy !== '' || running,
                                  onClick: (event) => { event.stopPropagation(); void uninstall(row.name) },
                                }, '卸载'),
                              ),
                              entries.slice(0, 30).map((entry) => h('div', {
                                className: `dau-version-row${entry.current ? ' is-current' : ''}`,
                                key: entry.version,
                              },
                                h('span', { className: 'dau-version' }, entry.version),
                                entry.latest ? h(Pill, { tone: 'blue', text: '最新' }) : null,
                                entry.current ? h(Pill, { tone: 'green', text: '已装' }) : null,
                                entry.deprecated ? h(Pill, { tone: 'red', text: '已废弃' }) : null,
                                entry.compatible === false ? h(Pill, { tone: 'amber', text: 'DSH 不兼容' }) : null,
                                h('span', { className: 'dau-version-at' }, entry.at ? fmtRelative(entry.at) : ''),
                                h('span', { className: 'dau-spacer' }),
                                entry.current
                                  ? null
                                  : h('button', {
                                      type: 'button',
                                      className: 'dau-btn tiny',
                                      disabled: running || entry.compatible === false,
                                      title: entry.requirement ? `需要 DSH ${entry.requirement}` : '',
                                      onClick: (event) => { event.stopPropagation(); void switchVersion(row.name, entry.version) },
                                    }, '切到这个版本'),
                              )),
                            )
                          : null,
                      )
                    }),
                    ownRows.length === 0
                      ? h('div', { className: 'dau-empty' }, '没有匹配的插件')
                      : null,
                  ),
            builtInRows.length > 0
              ? h('div', { className: 'dau-builtin' },
                  h('div', { className: 'dau-note' }, `另有 ${builtInRows.length} 个 DSH 内置组件随客户端发布，不由这里升级`),
                  h('div', { className: 'dau-card-list', style: { maxHeight: '150px', overflow: 'auto', marginTop: '6px', opacity: 0.72 } },
                    builtInRows.map((row) => h('div', { className: 'dau-row', key: row.name },
                      h('span', { className: 'dau-name' }, row.name),
                      h('span', { className: 'dau-meta' }, row.version || '—'),
                    )),
                  ),
                )
              : null,
          ),
          h(
            'div',
            { className: 'dau-section' },
            h('div', { className: 'dau-section-head' }, h('h2', null, '最近一次运行'), h('span', null, lastRun ? `${fmtClock(lastRun.startedAt)} · ${fmtTrigger(lastRun.trigger)}` : '还没有运行记录')),
            lastRun === null
              ? h('div', { className: 'dau-empty' }, '还没有运行过：点「立即检查」可以马上跑一次（只检查，不安装）')
              : h('div', { className: 'dau-list' },
                  installedThisRun.length > 0
                    ? h('div', { className: 'dau-card-list' },
                        installedThisRun.map((item2) => h('div', { className: 'dau-row', key: `i:${item2.name}` },
                          h(Pill, { tone: 'green', text: '已更新' }),
                          h('span', { className: 'dau-name' }, item2.name),
                          h('span', { className: 'dau-arrow' }, `${item2.from || '?'} → ${item2.to || '?'}`),
                        )),
                      )
                    : h('div', { className: 'dau-empty' }, '这次没有安装任何更新'),
                  failedThisRun.length > 0
                    ? h('div', { className: 'dau-card-list' },
                        failedThisRun.map((item2, index) => {
                          const reason = failReason(item2)
                          const range = (item2.from || item2.to) ? `${item2.from || '?'} → ${item2.to || '?'}` : ''
                          return h('div', { className: 'dau-row dau-row-block', key: `f:${item2.name || index}` },
                            h(Pill, { tone: 'red', text: '失败' }),
                            h('div', { className: 'dau-fail-body' },
                              h('div', { className: 'dau-fail-head' },
                                h('span', { className: 'dau-name' }, item2.name || '未知'),
                                range ? h('span', { className: 'dau-arrow' }, range) : null,
                              ),
                              h('div', { className: 'dau-fail-reason' }, `原因：${reason.label}`),
                              reason.detail ? h('div', { className: 'dau-fail-detail' }, reason.detail) : null,
                            ),
                          )
                        }),
                      )
                    : null,
                  history.length > 1
                    ? h('div', null,
                        h('div', { className: 'dau-note', style: { margin: '4px 0 6px' } }, '更早的运行'),
                        h('div', { className: 'dau-card-list' },
                          history.slice(1, 5).map((run, index) => h('div', { className: 'dau-row', key: `h:${index}` },
                            h(Pill, { tone: run.status === 'ok' ? 'grey' : 'red', text: fmtTrigger(run.trigger) }),
                            h('span', { className: 'dau-meta' }, fmtClock(run.startedAt)),
                            h('span', { className: 'dau-spacer' }),
                            h('span', { className: 'dau-meta' }, `检查 ${run.checked || 0} · 更新 ${(run.installed || []).length}`),
                            failCount(run) > 0
                              ? h('span', { className: 'dau-fail-count' }, `失败 ${failCount(run)}`)
                              : null,
                          )),
                        ),
                      )
                    : null,
                ),
          ),
        ),
        ),

        h('div', { className: 'dau-view', style: view === 'maintain' ? null : { display: 'none' } },
        h('div', { className: 'dau-stats' },
          h(StatCard, {
            tone: health === null ? 'blue' : (health.issues || []).length === 0 ? 'green' : 'red',
            value: health === null ? '…' : (health.issues || []).length === 0 ? '正常' : `${(health.issues || []).length} 项`,
            title: '体检结果',
            sub: '插件目录 · 补丁条目 · 工具名',
          }),
          h(StatCard, {
            tone: 'violet',
            value: backups.length,
            title: '本地备份',
            sub: '切换/卸载前自动备份，可一键恢复',
          }),
          h(StatCard, {
            tone: 'amber',
            value: (health && health.profileDir) ? '有效' : '未读取',
            title: '配置目录',
            sub: '体检针对当前 profile',
          }),
        ),
            h('div', { className: 'dau-section' },
              h('div', { className: 'dau-section-head' },
                h('h2', null, '健康体检'),
                h('button', { className: 'dau-btn tiny', type: 'button', onClick: () => loadHealth() }, '重新体检'),
              ),
              health === null
                ? h('div', { className: 'dau-empty' }, '正在体检…')
                : (health.issues || []).length === 0
                  ? h('div', { className: 'dau-empty' }, health.error ? `体检没能完成：${health.error}` : '没有发现问题：插件目录、补丁条目、工具名都正常')
                  : h('div', { className: 'dau-card-list' },
                      (health.issues || []).map((issue, index) => h('div', { className: 'dau-row', key: `hb:${issue.id || index}` },
                        h(Pill, { tone: issue.level === 'error' ? 'red' : 'amber', text: issue.level === 'error' ? '需要修' : '留意' }),
                        h('div', { className: 'dau-issue' },
                          h('span', { className: 'dau-name' }, issue.title || issue.id || ''),
                          h('span', { className: 'dau-meta' }, String(issue.detail || '')),
                        ),
                      )),
                    ),
            ),
            h('div', { className: 'dau-section' },
              h('div', { className: 'dau-section-head' },
                h('h2', null, '本地备份'),
                h('span', null, backups.length > 0 ? `${backups.length} 份` : '还没有备份'),
              ),
              backups.length === 0
                ? h('div', { className: 'dau-empty' }, '切换版本、卸载之前会把当前版本整份备份到这里，随时能回滚')
                : h('div', { className: 'dau-card-list' },
                    backups.map((item) => h('div', { className: 'dau-row', key: item.id },
                      h('span', { className: 'dau-name' }, `${item.name || ''} ${item.version || ''}`.trim()),
                      h('span', { className: 'dau-meta' }, item.at ? fmtClock(item.at) : ''),
                      h('span', { className: 'dau-spacer' }),
                      h('button', { className: 'dau-btn tiny', type: 'button', onClick: () => restoreBackup(item.id, item.name) }, '恢复'),
                    )),
                  ),
            ),
        ),

        showSettings
          ? h('div', { className: 'dau-mask', onClick: () => setShowSettings(false) },
              h('div', { className: 'dau-sheet', onClick: (event) => event.stopPropagation() },
                h('div', { className: 'dau-sheet-head' },
                  h('h2', null, '设置'),
                  h('span', null, '改完立即生效，存在本机配置里'),
                  h('span', { className: 'dau-spacer' }),
                  h('button', { type: 'button', className: 'dau-btn', onClick: () => setShowSettings(false) }, '关闭'),
                ),
                !settings
                  ? h('div', { className: 'dau-empty', style: { margin: '16px 20px' } }, '正在读取设置…')
                  : h('div', { className: 'dau-sheet-body' },
                      h('div', { className: 'dau-set-title' }, '基本设置'),
                      setRow('启用定时检查', '关掉后只有你手动点「立即检查」时才检查', setCheck(settings.enabled !== false, (value) => setConfig({ enabled: value }))),
                      setRow('自动安装新版本', '关掉则只检查并列出可更新，等你点「全部升级」', setCheck(settings.autoApply === true, (value) => setConfig({ autoApply: value }))),
                      setRow('允许安装不兼容版本', '开着时才会装与当前 DSH 版本不匹配的包', setCheck(settings.allowIncompatible === true, (value) => setConfig({ allowIncompatible: value }))),
                      setRow('更新完自动重启 DSH', '关着时只在页面顶部提示，等你自己点「立即重启」', setCheck(settings.restartAfterUpdate === true, (value) => setConfig({ restartAfterUpdate: value }))),

                      h('div', { className: 'dau-set-title' }, '调频与范围'),
                      setRow('检查周期', '多久自动查一次', h('select', {
                        className: 'dau-input',
                        value: String(settings.intervalMinutes),
                        disabled: busy === 'config',
                        onChange: (event) => { void setConfig({ intervalMinutes: Number(event.target.value) }).catch(() => {}) },
                      }, [5, 15, 30, 60, 120, 240, 480].map((minutes) => h('option', { key: minutes, value: String(minutes) }, fmtInterval(minutes))))),
                      setRow('启动后延迟', '开机后先等一会儿再查，避免跟其它插件抢', setNumber(settings.startupDelaySeconds, 0, 3600, (value) => setConfig({ startupDelaySeconds: value }), '秒')),
                      setRow('单次最多安装', '一轮最多装几个包，0 表示不限', setNumber(settings.maxPerRun, 0, 100, (value) => setConfig({ maxPerRun: value }), '个')),
                      setRow('安装间隔', '两次安装之间歇多久', setNumber(Math.round(settings.delayMs / 1000), 0, 600, (value) => setConfig({ delayMs: value * 1000 }), '秒')),

                      h('div', { className: 'dau-set-title' }, '不自动更新的包'),
                      h('div', { className: 'dau-set-actions' },
                        h('input', {
                          className: 'dau-input',
                          style: { width: '190px' },
                          placeholder: '搜索包名…',
                          value: skipQuery,
                          onChange: (event) => setSkipQuery(event.target.value),
                        }),
                        h('span', { className: 'dau-spacer' }),
                        h('span', { className: 'dau-meta' }, `已跳过 ${excluded.length} 个`),
                        h('button', {
                          type: 'button',
                          className: 'dau-btn tiny',
                          disabled: busy === 'config' || skipRows.length === 0,
                          onClick: () => { void setConfig({ exclude: Array.from(new Set(excluded.concat(skipRows.map((row) => row.name)))) }).catch(() => {}) },
                        }, '全选'),
                        h('button', {
                          type: 'button',
                          className: 'dau-btn tiny',
                          disabled: busy === 'config' || excluded.length === 0,
                          onClick: () => { void setConfig({ exclude: [] }).catch(() => {}) },
                        }, '清空'),
                      ),
                      skipRows.length === 0
                        ? h('div', { className: 'dau-empty' }, '没有匹配的插件')
                        : h('div', { className: 'dau-skip-list' },
                            skipRows.map((row) => h('label', { className: 'dau-skip-row', key: row.name },
                              h('input', {
                                type: 'checkbox',
                                className: 'dau-check',
                                checked: excluded.includes(row.name),
                                disabled: busy === 'config',
                                onChange: (event) => setExclude(row.name, event.target.checked),
                              }),
                              h('span', { className: 'dau-name' }, row.name),
                              h('span', { className: 'dau-spacer' }),
                              h('span', { className: 'dau-meta' }, row.version || ''),
                            )),
                          ),
                    ),
              ),
            )
          : null,

        h('div', { className: 'dau-note' },
          settings
            ? `单次最多安装 ${settings.maxPerRun} 个，安装间隔 ${Math.round(settings.delayMs / 1000)} 秒；状态文件 ${'~/.dsh/auto-update/state.json'}，日志 auto-update.log。`
            : '正在读取设置…'),
      )
    }

    /* 侧栏图标：与「归藏设计 / 自动化任务」那排一致的线框图标，随主题色走 */
    function PanelGlyph(props) {
      const size = (props && props.size) || 18
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          style: { flex: 'none', display: 'block' },
        },
        h('path', { d: 'M12 3.8v9.4' }),
        h('path', { d: 'M8.4 9.6 12 13.2l3.6-3.6' }),
        h('path', { d: 'M4.8 15.4v2.4a1.7 1.7 0 0 0 1.7 1.7h11a1.7 1.7 0 0 0 1.7-1.7v-2.4' }),
      )
    }

    function apply(ctx) {
      probe('apply-enter')
      ensureCss()
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({ name: 'sidebar.panellist', id: PANEL, order: 5.5, label: () => LABEL }, PanelGlyph))
      probe('apply-panellist')
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: PANEL }, Panel))
      probe('apply-main')
    }

    exports.isPlugin = true
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
