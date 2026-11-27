(() => {
  const $ = (id) => document.getElementById(id)

  const STATUS_LABEL = {
    queued: '排队中',
    running: '运行中',
    succeeded: '已完成',
    failed: '失败',
    cancelled: '已取消',
  }

  const state = {
    etag: '',
    data: null,
    scope: 'session',
    selectedTaskId: '',
    mobileView: 'list', // 'list' | 'detail'
    fallbackConvId:
      new URLSearchParams(location.search).get('conversationId') || '',
    lastConvId: '',
    timer: null,
    cancelling: new Set(),
    inFlight: false,
  }

  // ---------- Theme Sync ----------
  function syncScheme() {
    const probe = document.createElement('span')
    probe.style.cssText =
      'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)'
    document.documentElement.appendChild(probe)
    const c = getComputedStyle(probe).color
    probe.remove()
    const nums = (c.match(/[\d.]+/g) || []).map(Number)
    if (nums.length < 3) return
    const scale = c.startsWith('color(') ? 1 : 255
    const [r, g, b] = nums.slice(0, 3).map((v) => v / scale)
    const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b
    const theme = lum < 0.5 ? 'dark' : 'light'
    if (document.documentElement.dataset.theme !== theme) {
      document.documentElement.dataset.theme = theme
    }
  }
  syncScheme()
  new MutationObserver(syncScheme).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['style'],
  })

  // ---------- Helpers ----------
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]))

  function fmtRelative(iso) {
    const t = Date.parse(iso)
    if (!Number.isFinite(t)) return ''
    const diff = Math.max(0, Math.floor((Date.now() - t) / 1000))
    if (diff < 60) return `${diff}s 前`
    if (diff < 3600) return `${Math.floor(diff / 60)}m 前`
    if (diff < 86400) return `${Math.floor(diff / 3600)}h 前`
    return `${Math.floor(diff / 86400)}d 前`
  }

  function fmtTime(iso) {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '--:--:--'
    return d.toLocaleTimeString('zh-CN', { hour12: false })
  }

  function fmtDuration(task) {
    const start = Date.parse(task.startedAt || task.createdAt)
    if (!Number.isFinite(start)) return ''
    const end = task.endedAt ? Date.parse(task.endedAt) : Date.now()
    if (!Number.isFinite(end)) return ''
    const ms = Math.max(0, end - start)
    if (ms < 1000) return `${ms}ms`
    if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`
    const mins = Math.floor(ms / 60000)
    const secs = Math.floor((ms % 60000) / 1000)
    return `${mins}m ${secs}s`
  }

  function shortId(id) {
    if (!id) return ''
    return id.length <= 12 ? id : `${id.slice(0, 6)}…${id.slice(-4)}`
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
    return {
      role: key.slice(0, sep),
      model: key.slice(sep + 1),
    }
  }

  const ROUTING_LABEL = {
    role: '角色路由',
    native: '原生模型',
    unknown: '未连接',
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text)
      if (btn) {
        const old = btn.textContent
        btn.textContent = '已复制'
        setTimeout(() => {
          btn.textContent = old
        }, 1200)
      }
    } catch {
      // Clipboard may be restricted in some environments.
    }
  }

  // Safe Markdown renderer: escapes HTML first, handles code blocks, inline code, links, headings, lists.
  function renderMarkdown(raw) {
    const text = String(raw ?? '')
    if (!text.trim()) return '<p class="meta-chip">(空内容)</p>'

    const codeBlocks = []
    const withPlaceholders = text.replace(
      /```([a-zA-Z0-9_-]*)\r?\n([\s\S]*?)```/g,
      (_m, lang, code) => {
        const idx = codeBlocks.length
        codeBlocks.push({ lang, code })
        return `\u0000CODEBLOCK_${idx}\u0000`
      },
    )

    const inlineFormat = (line) => {
      let s = esc(line)
      s = s.replace(/`([^`]+)`/g, (_m, c) => `<code>${c}</code>`)
      s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>')
      s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label, url) => {
        return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
      })
      return s
    }

    const lines = withPlaceholders.split(/\r?\n/)
    const out = []
    let listType = null
    let inQuote = false

    const closeList = () => {
      if (listType) {
        out.push(`</${listType}>`)
        listType = null
      }
    }
    const closeQuote = () => {
      if (inQuote) {
        out.push('</blockquote>')
        inQuote = false
      }
    }

    for (const line of lines) {
      const cbMatch = /^\u0000CODEBLOCK_(\d+)\u0000$/.exec(line.trim())
      if (cbMatch) {
        closeList()
        closeQuote()
        const block = codeBlocks[Number(cbMatch[1])]
        out.push(
          `<pre><code class="lang-${esc(block.lang)}">${esc(block.code.replace(/\n$/, ''))}</code></pre>`,
        )
        continue
      }

      if (!line.trim()) {
        closeList()
        closeQuote()
        continue
      }

      const hMatch = /^(#{1,4})\s+(.*)$/.exec(line)
      if (hMatch) {
        closeList()
        closeQuote()
        const level = hMatch[1].length
        out.push(`<h${level}>${inlineFormat(hMatch[2])}</h${level}>`)
        continue
      }

      const qMatch = /^>\s?(.*)$/.exec(line)
      if (qMatch) {
        closeList()
        if (!inQuote) {
          out.push('<blockquote>')
          inQuote = true
        }
        out.push(`<p>${inlineFormat(qMatch[1])}</p>`)
        continue
      }
      closeQuote()

      const ulMatch = /^\s*[-*]\s+(.*)$/.exec(line)
      if (ulMatch) {
        if (listType !== 'ul') {
          closeList()
          listType = 'ul'
          out.push('<ul>')
        }
        out.push(`<li>${inlineFormat(ulMatch[1])}</li>`)
        continue
      }

      const olMatch = /^\s*\d+\.\s+(.*)$/.exec(line)
      if (olMatch) {
        if (listType !== 'ol') {
          closeList()
          listType = 'ol'
          out.push('<ol>')
        }
        out.push(`<li>${inlineFormat(olMatch[1])}</li>`)
        continue
      }

      closeList()
      out.push(`<p>${inlineFormat(line)}</p>`)
    }

    closeList()
    closeQuote()

    return out
      .join('')
      .replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx) => {
        const block = codeBlocks[Number(idx)]
        return `<pre><code>${esc(block.code.replace(/\n$/, ''))}</code></pre>`
      })
  }

  function describeEvent(evt) {
    switch (evt.type) {
      case 'status': {
        const label = STATUS_LABEL[evt.status] || evt.status
        return { dot: 'progress', text: `状态变更为 <strong>${esc(label)}</strong>` }
      }
      case 'progress':
        return {
          dot: 'progress',
          text: `模型步进 #${esc(evt.step ?? '?')}${evt.message ? ` · ${esc(evt.message)}` : ''}`,
        }
      case 'tool': {
        const isStart = evt.phase === 'started'
        return {
          dot: isStart ? 'tool-start' : 'tool',
          text: `工具 <code>${esc(evt.name || 'unknown')}</code> ${isStart ? '开始执行' : '执行完成'}`,
        }
      }
      case 'error':
        return {
          dot: 'error',
          text: `${evt.name ? `工具 <code>${esc(evt.name)}</code> ` : ''}${esc(evt.message || '执行出错')}`,
        }
      default:
        return { dot: 'progress', text: esc(evt.message || evt.type || '事件') }
    }
  }

  // ---------- Rendering ----------
  function renderTopbar(snap) {
    const pill = $('host-pill')
    pill.classList.toggle('online', Boolean(snap.hostOnline))
    pill.classList.toggle('offline', !snap.hostOnline)
    pill.title = snap.hostOnline
      ? 'DSH 宿主机已连接 (~/.dsh/task-mcp/mcp.sock)'
      : snap.hostError || 'DSH 宿主机未连接'
    $('host-label').textContent = snap.hostOnline ? 'DSH 在线' : 'DSH 离线'

    $('count-session').textContent = String(snap.counts?.session ?? 0)
    $('count-all').textContent = String(snap.counts?.all ?? 0)

    document.querySelectorAll('[data-scope]').forEach((btn) => {
      const on = btn.dataset.scope === state.scope
      btn.classList.toggle('on', on)
      btn.setAttribute('aria-pressed', String(on))
    })
  }

  function renderModelBar(snap) {
    const cfg = snap.modelConfig || {}
    const options = Array.isArray(cfg.options) ? cfg.options : []
    const globalKey = prefKey(cfg.global)
    const sessionKey = prefKey(cfg.session)

    const populateSelect = (sel, emptyLabel, currentKey, valid, disabled = false) => {
      sel.disabled = disabled
      const items = [{ value: '', label: emptyLabel }]
      for (const opt of options) {
        items.push({ value: opt.key, label: opt.label })
      }
      if (currentKey && !items.some((i) => i.value === currentKey)) {
        const parsed = parsePrefKey(currentKey)
        const rawLabel = parsed.role ? `${parsed.role} · ${parsed.model}` : parsed.model
        items.push({
          value: currentKey,
          label: valid === false ? `⚠ ${rawLabel}（不在目录）` : rawLabel,
        })
      }
      const sig = `${items.map((i) => `${i.value}=${i.label}`).join('\n')}`
      if (sel.dataset.sig !== sig) {
        sel.dataset.sig = sig
        sel.innerHTML = items
          .map((i) => `<option value="${esc(i.value)}">${esc(i.label)}</option>`)
          .join('')
      }
      if (document.activeElement !== sel && sel.value !== currentKey) {
        sel.value = currentKey
      }
    }

    populateSelect(
      $('global-model-select'),
      '自动（按调用参数）',
      globalKey,
      cfg.globalValid,
      false,
    )
    populateSelect(
      $('session-model-select'),
      snap.conversationId ? '跟随全局' : '未检测到会话',
      sessionKey,
      cfg.sessionValid,
      !snap.conversationId,
    )

    $('routing-badge').textContent = ROUTING_LABEL[cfg.routing] || '未知模式'
    if (cfg.effective?.model) {
      const src = cfg.effectiveSource === 'session' ? '本会话' : '全局'
      const lbl = cfg.effective.role
        ? `${cfg.effective.role} · ${shortModel(cfg.effective.model)}`
        : shortModel(cfg.effective.model)
      $('effective-model').textContent = `生效(${src}): ${lbl}`
      $('effective-model').title = `${cfg.effective.role ? cfg.effective.role + ' · ' : ''}${cfg.effective.model}`
    } else {
      $('effective-model').textContent = '生效: 自动（按调用参数）'
      $('effective-model').title = '未固定模型，按 run_agent 调用参数或 DSH 默认角色路由'
    }
  }

  function renderTaskList(snap) {
    const tasks = snap.tasks || []
    const container = $('task-list')
    const workspace = $('workspace')

    workspace.classList.toggle('is-empty', tasks.length === 0)
    workspace.classList.toggle('view-detail', state.mobileView === 'detail' && tasks.length > 0)
    workspace.classList.toggle('view-list', !(state.mobileView === 'detail' && tasks.length > 0))

    if (tasks.length === 0) {
      container.innerHTML = ''
      return
    }

    const activeId = snap.selectedTask?.taskId || state.selectedTaskId || tasks[0].taskId
    container.innerHTML = tasks
      .map((t) => {
        const isActive = t.taskId === activeId
        const statusLabel = STATUS_LABEL[t.status] || t.status
        const dur = fmtDuration(t)
        const promptPreview = (t.prompt || '').trim() || '(外部提交任务，无本地 prompt)'
        const roleOrModelBadge = t.role
          ? `<span class="role-badge">${esc(t.role)}</span>` +
            (t.model
              ? `<span class="model-badge" title="${esc(t.model)}">${esc(shortModel(t.model))}</span>`
              : '')
          : `<span class="role-badge" title="${esc(t.model || 'default')}">${esc(shortModel(t.model) || 'default')}</span>`
        const resumeBadge =
          t.resumedFromTaskId || (t.turnNumber && t.turnNumber > 1)
            ? `<span class="model-badge" title="复用子代理${t.resumedFromTaskId ? ` (来自 ${esc(shortId(t.resumedFromTaskId))})` : ''}">↩ R${t.turnNumber || 2}</span>`
            : ''
        return (
          `<button type="button" class="task-item${isActive ? ' active' : ''}" data-task-id="${esc(t.taskId)}" role="option" aria-selected="${isActive}">` +
            `<div class="task-item-top">` +
              `<span class="task-role-wrap">` +
                `<span class="status-dot ${esc(t.status)}"></span>` +
                roleOrModelBadge +
                resumeBadge +
              `</span>` +
              `<span class="status-text ${esc(t.status)}">${esc(statusLabel)}</span>` +
            `</div>` +
            `<div class="task-prompt-preview">${esc(promptPreview)}</div>` +
            `<div class="task-item-meta">` +
              `<span>${esc(fmtRelative(t.createdAt))}${dur ? ` · ${esc(dur)}` : ''}</span>` +
              `<span>${t.toolCount > 0 ? `${t.toolCount} 工具 · ` : ''}${t.eventCount} 事件</span>` +
            `</div>` +
          `</button>`
        )
      })
      .join('')
  }

  function renderDetail(snap) {
    const tasks = snap.tasks || []
    const task = snap.selectedTask

    if (!task || tasks.length === 0) {
      $('detail-empty').classList.remove('hidden')
      $('detail-content').classList.add('hidden')
      const switchBtn = $('switch-all-btn')
      if (state.scope === 'session' && (snap.counts?.all || 0) > 0) {
        switchBtn.classList.remove('hidden')
        switchBtn.textContent = `查看全部会话记录 (${snap.counts.all})`
      } else {
        switchBtn.classList.add('hidden')
      }
      if (!snap.conversationId && state.scope === 'session') {
        $('empty-desc').innerHTML =
          '未检测到当前会话 ID（可切换到 <strong>全部</strong> 查看所有会话的子代理记录）。'
      } else {
        $('empty-desc').innerHTML =
          '在当前会话中调用 DSH MCP 工具（如 <code>run_agent</code>）后，子代理列表与对话内容会自动显示在这里。'
      }
      return
    }

    $('detail-empty').classList.add('hidden')
    $('detail-content').classList.remove('hidden')
    state.selectedTaskId = task.taskId

    // Quick switch options for narrow pane
    $('quick-switch').innerHTML = tasks
      .map((t) => {
        const badge = t.role || shortModel(t.model) || 'default'
        const label = `[${badge}] ${(t.prompt || shortId(t.taskId)).slice(0, 28)}`
        return `<option value="${esc(t.taskId)}"${t.taskId === task.taskId ? ' selected' : ''}>${esc(label)}</option>`
      })
      .join('')

    const statusLabel = STATUS_LABEL[task.status] || task.status
    const dur = fmtDuration(task)
    const canCancel = task.status === 'queued' || task.status === 'running'
    const isCancelling = state.cancelling.has(task.taskId)
    const actorLabel = task.role || shortModel(task.model) || 'subagent'
    const wsShort = task.workspacePath
      ? task.workspacePath.split(/[\\/]/).filter(Boolean).pop() || task.workspacePath
      : ''

    const detailResumeBadge =
      task.resumedFromTaskId || (task.turnNumber && task.turnNumber > 1)
        ? `<span class="model-badge" title="复用子代理${task.resumedFromTaskId ? ` (来自 ${esc(task.resumedFromTaskId)})` : ''}">↩ 第 ${task.turnNumber || 2} 轮</span>`
        : ''

    $('detail-header').innerHTML =
      `<div class="detail-title-group">` +
        `<span class="status-dot ${esc(task.status)}"></span>` +
        (task.role ? `<span class="role-badge">${esc(task.role)}</span>` : '') +
        (task.model ? `<span class="model-badge" title="${esc(task.model)}">${esc(task.model)}</span>` : '') +
        detailResumeBadge +
        (wsShort ? `<span class="model-badge" title="工作目录: ${esc(task.workspacePath)}">📁 ${esc(wsShort)}</span>` : '') +
        `<span class="status-text ${esc(task.status)}">${esc(statusLabel)}</span>` +
        `<span class="meta-chip" title="创建于 ${esc(task.createdAt)}">${esc(fmtTime(task.createdAt))}${dur ? ` · 耗时 ${esc(dur)}` : ''}</span>` +
      `</div>` +
      `<div class="detail-actions">` +
        `<button type="button" class="copy-chip" data-copy-id="${esc(task.taskId)}" title="复制完整 taskId">${esc(shortId(task.taskId))}</button>` +
        (canCancel
          ? `<button type="button" class="danger-btn" data-cancel-id="${esc(task.taskId)}"${isCancelling ? ' disabled' : ''}>${isCancelling ? '取消中…' : '取消任务'}</button>`
          : '') +
      `</div>`

    const thread = []

    // 1. User / Parent Prompt
    thread.push(
      `<section class="msg-card user-msg">` +
        `<div class="msg-head">` +
          `<span class="msg-sender">发送给子代理 (${esc(actorLabel)})</span>` +
          `<span class="msg-head-right">` +
            `<span>${esc(fmtTime(task.createdAt))}</span>` +
            (task.prompt
              ? `<button type="button" class="copy-chip" data-copy-prompt="1">复制</button>`
              : '') +
          `</span>` +
        `</div>` +
        `<div class="msg-body md">${renderMarkdown(task.prompt || '(此任务从外部提交，未记录原始 prompt)')}</div>` +
      `</section>`,
    )

    // 2. Execution timeline (steps + tool calls)
    const events = Array.isArray(task.events) ? task.events : []
    const stepCount = events.filter((e) => e.type === 'progress').length
    const isLive = task.status === 'queued' || task.status === 'running'
    const openAttr = isLive ? ' open' : ''
    const tlSummary = `执行过程 · ${stepCount} 步 · ${task.toolCount || 0} 次工具调用 · ${events.length} 条事件`
    const tlRows =
      events.length > 0
        ? events
            .map((e) => {
              const info = describeEvent(e)
              return (
                `<div class="tl-row">` +
                  `<span class="tl-time">${esc(fmtTime(e.at))}</span>` +
                  `<span class="tl-dot ${info.dot}"></span>` +
                  `<span class="tl-text">${info.text}</span>` +
                `</div>`
              )
            })
            .join('')
        : '<div class="meta-chip">等待宿主机产生事件…</div>'

    thread.push(
      `<details class="timeline-card"${openAttr}>` +
        `<summary class="timeline-summary">` +
          `<span>${esc(tlSummary)}</span>` +
          `<span class="meta-chip">${isLive ? '实时更新' : '展开/折叠'}</span>` +
        `</summary>` +
        `<div class="timeline-list">${tlRows}</div>` +
      `</details>`,
    )

    // 3. Subagent reply / error / live status
    if (task.status === 'succeeded') {
      thread.push(
        `<section class="msg-card assistant-msg">` +
          `<div class="msg-head">` +
            `<span class="msg-sender">子代理回复 (${esc(actorLabel)})</span>` +
            `<span class="msg-head-right">` +
              `<span>${esc(fmtTime(task.endedAt || task.createdAt))}</span>` +
              `<button type="button" class="copy-chip" data-copy-result="1">复制回复</button>` +
            `</span>` +
          `</div>` +
          `<div class="msg-body md">${renderMarkdown(task.result ?? '')}</div>` +
        `</section>`,
      )
    } else if (task.status === 'failed') {
      thread.push(
        `<section class="msg-card error-msg">` +
          `<div class="msg-head">` +
            `<span class="msg-sender">执行失败 (${esc(task.role)})</span>` +
            `<span>${esc(fmtTime(task.endedAt || task.createdAt))}</span>` +
          `</div>` +
          `<div class="msg-body"><p>${esc(task.error || '任务执行失败')}</p></div>` +
        `</section>`,
      )
    } else if (task.status === 'cancelled') {
      thread.push(
        `<section class="msg-card">` +
          `<div class="msg-head">` +
            `<span class="msg-sender">已取消 (${esc(task.role)})</span>` +
            `<span>${esc(fmtTime(task.endedAt || task.createdAt))}</span>` +
          `</div>` +
          `<div class="msg-body"><p class="meta-chip">任务已被取消，未生成最终回复。</p></div>` +
        `</section>`,
      )
    } else {
      thread.push(
        `<section class="msg-card">` +
          `<div class="pending-box">` +
            `<span class="status-dot ${esc(task.status)}"></span>` +
            `<span>${task.status === 'queued' ? '正在排队等待 DSH 执行槽位…' : '子代理正在思考并执行中，完成后将显示完整回复…'}</span>` +
          `</div>` +
        `</section>`,
      )
    }

    $('conversation-thread').innerHTML = thread.join('')
  }

  function render(snap) {
    state.data = snap
    renderTopbar(snap)
    renderModelBar(snap)
    renderTaskList(snap)
    renderDetail(snap)
  }

  // ---------- Polling ----------
  async function poll(force = false) {
    if (state.inFlight && !force) return
    state.inFlight = true
    const conv = window.sidecar?.conversationId || state.fallbackConvId || ''
    if (conv !== state.lastConvId) {
      state.lastConvId = conv
      state.selectedTaskId = ''
      state.mobileView = 'list'
      state.etag = ''
    }

    const qs = new URLSearchParams()
    qs.set('scope', state.scope)
    if (conv) qs.set('conversationId', conv)
    if (state.selectedTaskId) qs.set('selected', state.selectedTaskId)
    if (!force && state.etag) qs.set('etag', state.etag)
    if (force) qs.set('force', '1')

    try {
      const f = window.sidecar?.fetch
        ? window.sidecar.fetch.bind(window.sidecar)
        : fetch
      const res = await f(`/api/tasks?${qs.toString()}`, { method: 'GET' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = await res.json()
      if (payload.unchanged) return
      state.etag = payload.etag || ''
      render(payload)
    } catch {
      // Keep existing UI across transient sidecar reconnects.
    } finally {
      state.inFlight = false
    }
  }

  function schedulePoll() {
    clearTimeout(state.timer)
    const hasActive = (state.data?.counts?.active || 0) > 0
    const delay = document.hidden ? 10000 : hasActive ? 1500 : 3500
    state.timer = setTimeout(async () => {
      await poll(false)
      schedulePoll()
    }, delay)
  }

  // ---------- Interactions ----------
  document.addEventListener('click', async (e) => {
    const scopeBtn = e.target.closest('[data-scope]')
    if (scopeBtn) {
      state.scope = scopeBtn.dataset.scope === 'all' ? 'all' : 'session'
      state.selectedTaskId = ''
      state.mobileView = 'list'
      state.etag = ''
      await poll(true)
      schedulePoll()
      return
    }

    if (e.target.closest('#switch-all-btn')) {
      state.scope = 'all'
      state.selectedTaskId = ''
      state.mobileView = 'list'
      state.etag = ''
      await poll(true)
      schedulePoll()
      return
    }

    if (e.target.closest('#refresh-btn')) {
      const btn = $('refresh-btn')
      btn.classList.add('spinning')
      state.etag = ''
      await poll(true)
      btn.classList.remove('spinning')
      schedulePoll()
      return
    }

    if (e.target.closest('#back-btn')) {
      state.mobileView = 'list'
      if (state.data) renderTaskList(state.data)
      return
    }

    const taskBtn = e.target.closest('[data-task-id]')
    if (taskBtn) {
      state.selectedTaskId = taskBtn.dataset.taskId
      state.mobileView = 'detail'
      state.etag = ''
      await poll(true)
      schedulePoll()
      return
    }

    const copyIdBtn = e.target.closest('[data-copy-id]')
    if (copyIdBtn) {
      copyText(copyIdBtn.dataset.copyId, copyIdBtn)
      return
    }

    if (e.target.closest('[data-copy-prompt]')) {
      copyText(state.data?.selectedTask?.prompt || '', e.target.closest('[data-copy-prompt]'))
      return
    }

    if (e.target.closest('[data-copy-result]')) {
      copyText(state.data?.selectedTask?.result || '', e.target.closest('[data-copy-result]'))
      return
    }

    const cancelBtn = e.target.closest('[data-cancel-id]')
    if (cancelBtn) {
      const taskId = cancelBtn.dataset.cancelId
      state.cancelling.add(taskId)
      if (state.data) renderDetail(state.data)
      try {
        const f = window.sidecar?.fetch
          ? window.sidecar.fetch.bind(window.sidecar)
          : fetch
        await f('/api/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId }),
        })
      } finally {
        state.cancelling.delete(taskId)
        state.etag = ''
        await poll(true)
        schedulePoll()
      }
    }
  })

  async function saveModelPreference(scope, selectEl) {
    const conv = window.sidecar?.conversationId || state.fallbackConvId || ''
    if (scope === 'session' && !conv) return
    const { role, model } = parsePrefKey(selectEl.value)
    const f = window.sidecar?.fetch
      ? window.sidecar.fetch.bind(window.sidecar)
      : fetch
    await f('/api/model-preference', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope, conversationId: conv, model, role }),
    })
    state.etag = ''
    await poll(true)
    schedulePoll()
  }

  $('global-model-select').addEventListener('change', (e) => {
    void saveModelPreference('global', e.target)
  })

  $('session-model-select').addEventListener('change', (e) => {
    void saveModelPreference('session', e.target)
  })

  $('quick-switch').addEventListener('change', async (e) => {
    state.selectedTaskId = e.target.value
    state.mobileView = 'detail'
    state.etag = ''
    await poll(true)
    schedulePoll()
  })

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) poll(false)
    schedulePoll()
  })

  ;(async () => {
    await poll(true)
    schedulePoll()
  })()
})()
