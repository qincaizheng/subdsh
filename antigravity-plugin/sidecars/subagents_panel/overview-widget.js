;((VERSION) => {
  const HOST_ORIGIN = location.origin
  if (window !== window.top) return
  if (globalThis.__dshSubagentsOverview?.version === VERSION) return
  try {
    globalThis.__dshSubagentsOverview?.dispose?.()
  } catch {
    // Ignore stale widget cleanup failures.
  }

  const STYLE_ID = 'dsh-subagents-overview-style'
  const ROOT_ATTR = 'data-testid'
  const ROOT_ID = 'dsh-subagents-overview'
  const OPEN_KEY = 'dsh-subagents:ov-open'

  const STATUS_LABEL = {
    queued: '排队中',
    running: '运行中',
    succeeded: '已完成',
    failed: '失败',
    cancelled: '已取消',
  }

  const CSS = `
    [data-testid="dsh-subagents-overview"].dsh-ov-sec {
      padding: 4px;
      border-top: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      font-family: var(--font-family, inherit);
      color: var(--foreground);
      font-size: 12px;
      line-height: 1.4;
    }
    .dsh-ov-head-row {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .dsh-ov-toggle {
      display: flex;
      align-items: center;
      gap: 6px;
      flex: 1;
      min-width: 0;
      padding: 4px 6px 4px 8px;
      border: 0;
      border-radius: 8px;
      background: transparent;
      color: var(--foreground);
      font: inherit;
      text-align: left;
      cursor: pointer;
      outline: none;
    }
    .dsh-ov-toggle:hover {
      background: color-mix(in srgb, var(--foreground) 5%, transparent);
    }
    .dsh-ov-toggle:focus-visible {
      box-shadow: 0 0 0 1px var(--ring, var(--primary));
    }
    .dsh-ov-title {
      font-weight: 500;
      font-size: 12px;
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .dsh-ov-badge {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 18px;
      height: 18px;
      padding: 0 5px;
      border-radius: 999px;
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      background: color-mix(in srgb, var(--foreground) 8%, transparent);
      color: var(--muted-foreground);
    }
    .dsh-ov-badge[data-active="true"] {
      background: color-mix(in srgb, var(--primary) 16%, transparent);
      color: var(--primary);
    }
    .dsh-ov-chev {
      width: 14px;
      height: 14px;
      flex-shrink: 0;
      color: var(--muted-foreground);
      transition: transform 0.14s ease;
    }
    .dsh-ov-toggle[aria-expanded="true"] .dsh-ov-chev {
      transform: rotate(90deg);
    }
    .dsh-ov-refresh {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 24px;
      height: 24px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--muted-foreground);
      cursor: pointer;
      flex-shrink: 0;
    }
    .dsh-ov-refresh:hover {
      background: color-mix(in srgb, var(--foreground) 6%, transparent);
      color: var(--foreground);
    }
    .dsh-ov-body {
      padding: 4px 4px 2px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .dsh-ov-models {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px;
    }
    .dsh-ov-mfield {
      display: flex;
      flex-direction: column;
      gap: 2px;
      min-width: 0;
    }
    .dsh-ov-mlabel {
      font-size: 10px;
      color: var(--muted-foreground);
      padding-left: 2px;
    }
    .dsh-ov-mselect {
      width: 100%;
      min-width: 0;
      height: 24px;
      padding: 0 5px;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--card, transparent);
      color: var(--foreground);
      font-family: var(--editor-font-family, ui-monospace, monospace);
      font-size: 10.5px;
    }
    .dsh-ov-mselect:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .dsh-ov-list {
      --dsh-ov-row-h: 44px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      max-height: calc(5 * var(--dsh-ov-row-h) + 4 * 4px + 4px);
      overflow-y: auto;
      overscroll-behavior: contain;
      padding: 2px 2px 4px;
      scrollbar-width: thin;
    }
    .dsh-ov-row {
      width: 100%;
      min-height: var(--dsh-ov-row-h);
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      justify-content: center;
      gap: 2px;
      padding: 5px 8px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--card, transparent);
      color: var(--foreground);
      text-align: left;
      cursor: pointer;
      font: inherit;
      flex-shrink: 0;
    }
    .dsh-ov-row:hover {
      background: color-mix(in srgb, var(--foreground) 5%, transparent);
    }
    .dsh-ov-row.active {
      border-color: var(--primary);
      background: color-mix(in srgb, var(--primary) 10%, transparent);
    }
    .dsh-ov-row-top {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }
    .dsh-ov-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      flex-shrink: 0;
      background: var(--muted-foreground);
    }
    .dsh-ov-dot[data-status="running"] {
      background: #3b82f6;
      box-shadow: 0 0 0 2px color-mix(in srgb, #3b82f6 26%, transparent);
    }
    .dsh-ov-dot[data-status="queued"] { background: #f59e0b; }
    .dsh-ov-dot[data-status="succeeded"] { background: #10b981; }
    .dsh-ov-dot[data-status="failed"] { background: #ef4444; }
    .dsh-ov-dot[data-status="cancelled"] { background: #64748b; }
    .dsh-ov-role {
      font-family: var(--editor-font-family, ui-monospace, monospace);
      font-size: 10.5px;
      font-weight: 600;
      padding: 0 5px;
      border-radius: 4px;
      background: var(--muted, color-mix(in srgb, var(--foreground) 8%, transparent));
      border: 1px solid var(--border);
      flex-shrink: 0;
    }
    .dsh-ov-prompt {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-size: 11.5px;
      color: var(--foreground);
    }
    .dsh-ov-row-meta {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding-left: 13px;
      font-size: 10.5px;
      color: var(--muted-foreground);
      font-variant-numeric: tabular-nums;
    }
    .dsh-ov-empty {
      padding: 8px;
      border-radius: 8px;
      border: 1px dashed var(--border);
      color: var(--muted-foreground);
      font-size: 11px;
      text-align: center;
    }
    .dsh-ov-detail {
      border: 1px solid var(--border);
      border-radius: 8px;
      background: var(--card, var(--muted));
      padding: 8px;
      display: flex;
      flex-direction: column;
      gap: 7px;
      max-height: 300px;
      overflow-y: auto;
    }
    .dsh-ov-detail-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding-bottom: 5px;
      border-bottom: 1px solid var(--border);
    }
    .dsh-ov-detail-left {
      display: flex;
      align-items: center;
      gap: 5px;
      min-width: 0;
      font-size: 11px;
      color: var(--muted-foreground);
    }
    .dsh-ov-detail-actions {
      display: flex;
      align-items: center;
      gap: 4px;
      flex-shrink: 0;
    }
    .dsh-ov-btn {
      border: 1px solid var(--border);
      background: transparent;
      color: var(--muted-foreground);
      border-radius: 5px;
      padding: 1px 6px;
      font-size: 10.5px;
      cursor: pointer;
    }
    .dsh-ov-btn:hover {
      background: color-mix(in srgb, var(--foreground) 6%, transparent);
      color: var(--foreground);
    }
    .dsh-ov-btn.danger {
      color: #ef4444;
      border-color: color-mix(in srgb, #ef4444 40%, transparent);
    }
    .dsh-ov-msg {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 6px 8px;
      background: color-mix(in srgb, var(--foreground) 2%, transparent);
    }
    .dsh-ov-msg.user {
      border-left: 2px solid var(--primary);
    }
    .dsh-ov-msg.assistant {
      border-left: 2px solid #10b981;
    }
    .dsh-ov-msg.error {
      border-left: 2px solid #ef4444;
    }
    .dsh-ov-msg-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 10.5px;
      font-weight: 600;
      color: var(--muted-foreground);
      margin-bottom: 3px;
    }
    .dsh-ov-msg-body {
      font-size: 11.5px;
      word-break: break-word;
      overflow-wrap: anywhere;
    }
    .dsh-ov-msg-body p { margin: 0 0 4px; }
    .dsh-ov-msg-body p:last-child { margin-bottom: 0; }
    .dsh-ov-msg-body pre {
      margin: 4px 0;
      padding: 6px;
      border-radius: 5px;
      background: var(--muted, rgba(0, 0, 0, 0.08));
      overflow-x: auto;
      font-family: var(--editor-font-family, ui-monospace, monospace);
      font-size: 11px;
    }
    .dsh-ov-msg-body code {
      font-family: var(--editor-font-family, ui-monospace, monospace);
      font-size: 11px;
      padding: 0 3px;
      border-radius: 3px;
      background: var(--muted, rgba(0, 0, 0, 0.08));
    }
    .dsh-ov-msg-body pre code { padding: 0; background: transparent; }
    .dsh-ov-msg-body ul, .dsh-ov-msg-body ol { margin: 2px 0 4px; padding-left: 16px; }
    .dsh-ov-tl {
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 4px 7px;
      font-size: 11px;
    }
    .dsh-ov-tl summary {
      cursor: pointer;
      color: var(--muted-foreground);
      font-weight: 500;
    }
    .dsh-ov-tl-list {
      margin-top: 4px;
      display: flex;
      flex-direction: column;
      gap: 3px;
    }
    .dsh-ov-tl-item {
      display: flex;
      align-items: baseline;
      gap: 5px;
      color: var(--muted-foreground);
    }
    .dsh-ov-tl-time {
      font-family: var(--editor-font-family, ui-monospace, monospace);
      font-size: 10px;
      opacity: 0.8;
      flex-shrink: 0;
    }
  `

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return
    const style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    ;(document.head || document.documentElement).appendChild(style)
  }

  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]))

  function renderMd(raw) {
    const text = String(raw ?? '')
    if (!text.trim()) return '<span>(空内容)</span>'
    const blocks = []
    const normalized = text.replace(
      /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g,
      (_m, _lang, code) => {
        const idx = blocks.length
        blocks.push(code)
        return `\u0000CB_${idx}\u0000`
      },
    )
    const fmtInline = (line) =>
      esc(line)
        .replace(/`([^`]+)`/g, (_m, c) => `<code>${c}</code>`)
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    const out = []
    let listTag = null
    const closeList = () => {
      if (listTag) {
        out.push(`</${listTag}>`)
        listTag = null
      }
    }
    for (const line of normalized.split(/\r?\n/)) {
      const cb = /^\u0000CB_(\d+)\u0000$/.exec(line.trim())
      if (cb) {
        closeList()
        out.push(`<pre><code>${esc(blocks[Number(cb[1])].replace(/\n$/, ''))}</code></pre>`)
        continue
      }
      if (!line.trim()) {
        closeList()
        continue
      }
      const ul = /^\s*[-*]\s+(.*)$/.exec(line)
      if (ul) {
        if (listTag !== 'ul') {
          closeList()
          listTag = 'ul'
          out.push('<ul>')
        }
        out.push(`<li>${fmtInline(ul[1])}</li>`)
        continue
      }
      const ol = /^\s*\d+\.\s+(.*)$/.exec(line)
      if (ol) {
        if (listTag !== 'ol') {
          closeList()
          listTag = 'ol'
          out.push('<ol>')
        }
        out.push(`<li>${fmtInline(ol[1])}</li>`)
        continue
      }
      closeList()
      out.push(`<p>${fmtInline(line)}</p>`)
    }
    closeList()
    return out.join('').replace(/\u0000CB_(\d+)\u0000/g, (_m, idx) => {
      return `<pre><code>${esc(blocks[Number(idx)].replace(/\n$/, ''))}</code></pre>`
    })
  }

  function fmtDur(t) {
    const start = Date.parse(t.startedAt || t.createdAt)
    if (!Number.isFinite(start)) return ''
    const end = t.endedAt ? Date.parse(t.endedAt) : Date.now()
    const ms = Math.max(0, end - start)
    if (ms < 1000) return `${ms}ms`
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
    return `${Math.floor(ms / 60000)}m${Math.floor((ms % 60000) / 1000)}s`
  }

  function fmtTime(iso) {
    const d = new Date(iso)
    return Number.isNaN(d.getTime())
      ? '--:--'
      : d.toLocaleTimeString('zh-CN', { hour12: false })
  }

  function shortModel(model) {
    if (!model) return ''
    const idx = model.indexOf('/')
    return idx >= 0 ? model.slice(idx + 1) : model
  }

  function prefKey(pref) {
    if (!pref || !pref.model) return ''
    return `${pref.role || ''}|${pref.model}`
  }

  function parsePrefKey(key) {
    if (!key) return { role: '', model: '' }
    const sep = key.indexOf('|')
    if (sep < 0) return { role: '', model: key }
    return { role: key.slice(0, sep), model: key.slice(sep + 1) }
  }

  function readOpen() {
    try {
      const v = localStorage.getItem(OPEN_KEY)
      return v == null ? true : v !== '0'
    } catch {
      return true
    }
  }

  function writeOpen(val) {
    try {
      localStorage.setItem(OPEN_KEY, val ? '1' : '0')
    } catch {
      // Ignore storage failures.
    }
  }

  function activeConversationId() {
    const m = /^\/c\/([a-zA-Z0-9][a-zA-Z0-9_-]{0,127})(?:\/|$)/.exec(
      location.pathname || '',
    )
    return m ? m[1] : ''
  }

  let seq = 1
  const pending = new Map()
  globalThis.__dshSubagentsOverviewReply = (id, result, error) => {
    const entry = pending.get(id)
    if (!entry) return
    pending.delete(id)
    clearTimeout(entry.timer)
    if (error) entry.reject(new Error(error))
    else entry.resolve(result)
  }

  function requestHost(method, params = {}) {
    const binding = globalThis.__dshSubagentsHost
    if (typeof binding !== 'function') {
      return Promise.reject(new Error('DSH bridge unavailable'))
    }
    const id = seq++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error('DSH bridge timeout'))
      }, 6000)
      pending.set(id, { resolve, reject, timer })
      try {
        binding(JSON.stringify({ id, method, ...params }))
      } catch (err) {
        clearTimeout(timer)
        pending.delete(id)
        reject(err)
      }
    })
  }

  const state = {
    disposed: false,
    open: readOpen(),
    convId: activeConversationId(),
    selectedTaskId: '',
    etag: '',
    snap: null,
    pollTimer: null,
    syncTimer: null,
    inFlight: false,
  }

  function formatEventText(e) {
    if (e.type === 'status') return `状态 → ${STATUS_LABEL[e.status] || e.status}`
    if (e.type === 'progress') return `步骤 #${e.step ?? '?'}`
    if (e.type === 'tool') {
      return `工具 ${e.name || 'unknown'} (${e.phase === 'started' ? '开始' : '完成'})`
    }
    if (e.type === 'error') return `${e.name ? `${e.name}: ` : ''}${e.message || '出错'}`
    return e.message || e.type || '事件'
  }

  function ensureSection(overview) {
    let sec = overview.querySelector(`[${ROOT_ATTR}="${ROOT_ID}"]`)
    if (!sec) {
      sec = document.createElement('section')
      sec.setAttribute(ROOT_ATTR, ROOT_ID)
      sec.className = 'dsh-ov-sec'
      overview.appendChild(sec)
    }
    return sec
  }

  function renderModelSelectorHtml(snap) {
    const cfg = snap?.modelConfig || {}
    const options = Array.isArray(cfg.options) ? cfg.options : []
    const buildOptions = (emptyLabel, pref, valid) => {
      const currentKey = prefKey(pref)
      const list = [{ value: '', label: emptyLabel }]
      for (const opt of options) {
        list.push({ value: opt.key, label: opt.label })
      }
      if (currentKey && !list.some((i) => i.value === currentKey)) {
        const p = parsePrefKey(currentKey)
        const rawLabel = p.role ? `${p.role} · ${p.model}` : p.model
        list.push({
          value: currentKey,
          label: valid === false ? `⚠ ${rawLabel}` : rawLabel,
        })
      }
      return list
        .map(
          (i) =>
            `<option value="${esc(i.value)}"${i.value === currentKey ? ' selected' : ''}>${esc(i.label)}</option>`,
        )
        .join('')
    }

    return (
      `<div class="dsh-ov-models">` +
        `<label class="dsh-ov-mfield">` +
          `<span class="dsh-ov-mlabel">全局模型</span>` +
          `<select class="dsh-ov-mselect" data-dsh-model-scope="global">${buildOptions('自动（按调用）', cfg.global, cfg.globalValid)}</select>` +
        `</label>` +
        `<label class="dsh-ov-mfield">` +
          `<span class="dsh-ov-mlabel">本会话模型</span>` +
          `<select class="dsh-ov-mselect" data-dsh-model-scope="session"${state.convId ? '' : ' disabled'}>${buildOptions(state.convId ? '跟随全局' : '未打开会话', cfg.session, cfg.sessionValid)}</select>` +
        `</label>` +
      `</div>`
    )
  }

  function render() {
    if (state.disposed) return
    const overview = document.querySelector('[data-testid="overview-panel"]')
    if (!overview) return
    ensureStyle()
    const sec = ensureSection(overview)
    if (
      document.activeElement &&
      sec.contains(document.activeElement) &&
      document.activeElement.tagName === 'SELECT'
    ) {
      return
    }
    const snap = state.snap
    const tasks = snap?.tasks || []
    const activeCount = snap?.counts?.sessionActive || 0
    const count = tasks.length
    const selected =
      state.selectedTaskId &&
      tasks.some((t) => t.taskId === state.selectedTaskId)
        ? snap?.selectedTask
        : null

    const modelBarHtml = renderModelSelectorHtml(snap)

    const listHtml =
      tasks.length === 0
        ? `<div class="dsh-ov-empty">${state.convId ? '本会话暂无 DSH 子代理任务' : '请先打开一个会话'}</div>`
        : `<div class="dsh-ov-list" role="listbox" aria-label="本会话 DSH 子代理">${tasks
            .map((t) => {
              const active = state.selectedTaskId === t.taskId
              const statusText = STATUS_LABEL[t.status] || t.status
              const dur = fmtDur(t)
              const preview = (t.prompt || '').trim() || '(外部任务)'
              const badgeText = t.role || shortModel(t.model) || 'default'
              const turnTag =
                t.resumedFromTaskId || (t.turnNumber && t.turnNumber > 1)
                  ? ` · ↩ R${t.turnNumber || 2}`
                  : ''
              return (
                `<button type="button" class="dsh-ov-row${active ? ' active' : ''}" data-dsh-task="${esc(t.taskId)}">` +
                  `<div class="dsh-ov-row-top">` +
                    `<span class="dsh-ov-dot" data-status="${esc(t.status)}"></span>` +
                    `<span class="dsh-ov-role" title="${esc(t.model || badgeText)}">${esc(badgeText)}${turnTag}</span>` +
                    `<span class="dsh-ov-prompt">${esc(preview)}</span>` +
                  `</div>` +
                  `<div class="dsh-ov-row-meta">` +
                    `<span>${esc(statusText)}${dur ? ` · ${esc(dur)}` : ''}</span>` +
                    `<span>${t.toolCount > 0 ? `${t.toolCount} 工具 · ` : ''}${t.eventCount} 事件</span>` +
                  `</div>` +
                `</button>`
              )
            })
            .join('')}</div>`

    let detailHtml = ''
    if (selected) {
      const canCancel = selected.status === 'queued' || selected.status === 'running'
      const events = Array.isArray(selected.events) ? selected.events : []
      const actorBadge = selected.role || shortModel(selected.model) || 'default'
      const selectedTurnTag =
        selected.resumedFromTaskId || (selected.turnNumber && selected.turnNumber > 1)
          ? ` · ↩ 第 ${selected.turnNumber || 2} 轮`
          : ''
      const replyHtml =
        selected.status === 'succeeded'
          ? `<div class="dsh-ov-msg assistant">` +
              `<div class="dsh-ov-msg-head"><span>子代理回复</span><button type="button" class="dsh-ov-btn" data-dsh-copy="result">复制</button></div>` +
              `<div class="dsh-ov-msg-body">${renderMd(selected.result ?? '')}</div>` +
            `</div>`
          : selected.status === 'failed'
            ? `<div class="dsh-ov-msg error">` +
                `<div class="dsh-ov-msg-head"><span>执行失败</span></div>` +
                `<div class="dsh-ov-msg-body">${esc(selected.error || '任务执行失败')}</div>` +
              `</div>`
            : selected.status === 'cancelled'
              ? `<div class="dsh-ov-msg"><div class="dsh-ov-msg-body">任务已取消</div></div>`
              : `<div class="dsh-ov-msg"><div class="dsh-ov-msg-body">${selected.status === 'queued' ? '排队中…' : '子代理正在执行中…'}</div></div>`

      detailHtml =
        `<div class="dsh-ov-detail">` +
          `<div class="dsh-ov-detail-head">` +
            `<div class="dsh-ov-detail-left">` +
              `<span class="dsh-ov-dot" data-status="${esc(selected.status)}"></span>` +
              `<span class="dsh-ov-role" title="${esc(selected.model || actorBadge)}">${esc(actorBadge)}${selectedTurnTag}</span>` +
              `<span>${esc(STATUS_LABEL[selected.status] || selected.status)}</span>` +
            `</div>` +
            `<div class="dsh-ov-detail-actions">` +
              (canCancel
                ? `<button type="button" class="dsh-ov-btn danger" data-dsh-cancel="${esc(selected.taskId)}">取消</button>`
                : '') +
              `<button type="button" class="dsh-ov-btn" data-dsh-close-detail="1">收起</button>` +
            `</div>` +
          `</div>` +
          `<div class="dsh-ov-msg user">` +
            `<div class="dsh-ov-msg-head"><span>发送给子代理</span><button type="button" class="dsh-ov-btn" data-dsh-copy="prompt">复制</button></div>` +
            `<div class="dsh-ov-msg-body">${renderMd(selected.prompt || '(无本地 prompt)')}</div>` +
          `</div>` +
          `<details class="dsh-ov-tl"${canCancel ? ' open' : ''}>` +
            `<summary>执行时间线 (${events.length} 条)</summary>` +
            `<div class="dsh-ov-tl-list">${
              events.length
                ? events
                    .map(
                      (e) =>
                        `<div class="dsh-ov-tl-item"><span class="dsh-ov-tl-time">${esc(fmtTime(e.at))}</span><span>${esc(formatEventText(e))}</span></div>`,
                    )
                    .join('')
                : '<div class="dsh-ov-tl-item">等待事件…</div>'
            }</div>` +
          `</details>` +
          replyHtml +
        `</div>`
    }

    sec.innerHTML =
      `<div class="dsh-ov-head-row">` +
        `<button type="button" class="dsh-ov-toggle" aria-expanded="${state.open}" data-dsh-ov-toggle="1">` +
          `<span class="dsh-ov-title">DSH 子代理</span>` +
          `<span class="dsh-ov-badge" data-active="${activeCount > 0}">${count}</span>` +
          `<svg class="dsh-ov-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>` +
        `</button>` +
        `<button type="button" class="dsh-ov-refresh" title="刷新 DSH 子代理" data-dsh-ov-refresh="1">` +
          `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>` +
        `</button>` +
      `</div>` +
      (state.open ? `<div class="dsh-ov-body">${modelBarHtml}${listHtml}${detailHtml}</div>` : '')
  }

  async function poll(force = false) {
    if (state.disposed) return
    if (state.inFlight && !force) return
    const overview = document.querySelector('[data-testid="overview-panel"]')
    if (!overview || document.hidden) return

    const convId = activeConversationId()
    if (convId !== state.convId) {
      state.convId = convId
      state.selectedTaskId = ''
      state.etag = ''
    }
    if (!convId) {
      state.snap = { tasks: [], counts: { session: 0, sessionActive: 0 } }
      render()
      return
    }

    state.inFlight = true
    try {
      const res = await requestHost('tasks.snapshot', {
        conversationId: convId,
        selected: state.selectedTaskId,
        etag: force ? '' : state.etag,
        force,
      })
      if (res && !res.unchanged) {
        state.etag = res.etag || ''
        state.snap = res
        render()
      }
    } catch {
      // Keep current rendered state across transient host reconnects.
    } finally {
      state.inFlight = false
    }
  }

  function schedulePoll() {
    clearTimeout(state.pollTimer)
    if (state.disposed) return
    const hasActive = (state.snap?.counts?.sessionActive || 0) > 0
    const delay = document.hidden ? 8000 : hasActive ? 1500 : 3500
    state.pollTimer = setTimeout(async () => {
      await poll(false)
      schedulePoll()
    }, delay)
  }

  function syncMount() {
    if (state.disposed) return
    const overview = document.querySelector('[data-testid="overview-panel"]')
    const convId = activeConversationId()
    const convChanged = convId !== state.convId
    if (convChanged) {
      state.convId = convId
      state.selectedTaskId = ''
      state.etag = ''
    }
    if (overview && !overview.querySelector(`[${ROOT_ATTR}="${ROOT_ID}"]`)) {
      render()
      void poll(true)
    } else if (convChanged && overview) {
      void poll(true)
    }
  }

  const onClick = async (e) => {
    if (state.disposed) return
    const sec = e.target.closest?.(`[${ROOT_ATTR}="${ROOT_ID}"]`)
    if (!sec) return

    if (e.target.closest('[data-dsh-ov-toggle]')) {
      state.open = !state.open
      writeOpen(state.open)
      render()
      if (state.open) void poll(true)
      return
    }

    if (e.target.closest('[data-dsh-ov-refresh]')) {
      void poll(true)
      return
    }

    const row = e.target.closest('[data-dsh-task]')
    if (row) {
      const taskId = row.getAttribute('data-dsh-task') || ''
      state.selectedTaskId = state.selectedTaskId === taskId ? '' : taskId
      if (state.selectedTaskId && state.convId) {
        void requestHost('tasks.select', {
          conversationId: state.convId,
          taskId: state.selectedTaskId,
        }).catch(() => {})
      }
      render()
      if (state.selectedTaskId) void poll(true)
      return
    }

    if (e.target.closest('[data-dsh-close-detail]')) {
      state.selectedTaskId = ''
      render()
      return
    }

    const copyBtn = e.target.closest('[data-dsh-copy]')
    if (copyBtn) {
      const kind = copyBtn.getAttribute('data-dsh-copy')
      const text =
        kind === 'prompt'
          ? state.snap?.selectedTask?.prompt || ''
          : state.snap?.selectedTask?.result || ''
      try {
        await navigator.clipboard.writeText(text)
        copyBtn.textContent = '已复制'
        setTimeout(() => {
          copyBtn.textContent = '复制'
        }, 1200)
      } catch {
        // Ignore clipboard denial.
      }
      return
    }

    const cancelBtn = e.target.closest('[data-dsh-cancel]')
    if (cancelBtn) {
      const taskId = cancelBtn.getAttribute('data-dsh-cancel')
      cancelBtn.textContent = '取消中…'
      cancelBtn.disabled = true
      try {
        await requestHost('tasks.cancel', { taskId })
      } catch {
        // Poll below reconciles status.
      }
      await poll(true)
    }
  }

  const onChange = async (e) => {
    if (state.disposed) return
    const sel = e.target.closest?.('[data-dsh-model-scope]')
    if (!sel) return
    const scope = sel.getAttribute('data-dsh-model-scope') === 'session' ? 'session' : 'global'
    if (scope === 'session' && !state.convId) return
    const { role, model } = parsePrefKey(sel.value)
    try {
      await requestHost('models.set', {
        scope,
        conversationId: state.convId,
        model,
        role,
      })
    } catch {
      // Poll below reconciles state.
    }
    state.etag = ''
    sel.blur?.()
    await poll(true)
  }

  document.addEventListener('click', onClick, true)
  document.addEventListener('change', onChange, true)

  const observer = new MutationObserver(() => {
    if (state.syncTimer) return
    state.syncTimer = setTimeout(() => {
      state.syncTimer = null
      syncMount()
    }, 120)
  })
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true })
  }

  const onVis = () => {
    if (!document.hidden) void poll(false)
    schedulePoll()
  }
  document.addEventListener('visibilitychange', onVis)

  function dispose() {
    state.disposed = true
    clearTimeout(state.pollTimer)
    clearTimeout(state.syncTimer)
    observer.disconnect()
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('change', onChange, true)
    document.removeEventListener('visibilitychange', onVis)
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(new Error('Disposed'))
    }
    document.querySelectorAll(`[${ROOT_ATTR}="${ROOT_ID}"]`).forEach((el) => el.remove())
    document.getElementById(STYLE_ID)?.remove()
    delete globalThis.__dshSubagentsOverviewReply
    delete globalThis.__dshSubagentsOverview
  }

  globalThis.__dshSubagentsOverview = {
    version: VERSION,
    origin: HOST_ORIGIN,
    dispose,
    refresh: () => poll(true),
  }

  syncMount()
  void poll(true)
  schedulePoll()
})(__VERSION__);
