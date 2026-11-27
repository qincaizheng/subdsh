import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const WIDGET_PATH = join(__dirname, 'overview-widget.js')

const HUB_TITLE_RE =
  /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/
const HUB_PATH_RE =
  /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/

export function antigravityUserDataDir({
  platform = process.platform,
  env = process.env,
  home = homedir(),
} = {}) {
  if (env.ANTIGRAVITY_USER_DATA_DIR) return env.ANTIGRAVITY_USER_DATA_DIR
  const p = platform === 'win32' ? win32 : posix
  if (platform === 'win32') {
    return p.join(
      env.APPDATA || p.join(home, 'AppData', 'Roaming'),
      'Antigravity',
    )
  }
  if (platform === 'darwin') {
    return p.join(home, 'Library', 'Application Support', 'Antigravity')
  }
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), 'Antigravity')
}

export function devToolsPortFile(options = {}) {
  const env = options.env || process.env
  const isWin =
    options.platform === 'win32' ||
    (!options.platform && process.platform === 'win32')
  const p = isWin ? win32 : posix
  return (
    options.portFile ||
    env.ANTIGRAVITY_CDP_PORT_FILE ||
    env.AGY_BROWSER_ACTIVE_PORT_FILE ||
    p.join(antigravityUserDataDir(options), 'DevToolsActivePort')
  )
}

export function isHubTarget(target) {
  if (!target || target.type !== 'page') return false
  try {
    const url = new URL(target.url)
    if (
      url.protocol !== 'https:' ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    ) {
      return false
    }
    return HUB_TITLE_RE.test(target.title || '') || HUB_PATH_RE.test(url.pathname)
  } catch {
    return false
  }
}

export function connectCdp(url) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const pending = new Map()
    let sequence = 0
    const listeners = new Set()
    const connectTimeout = setTimeout(() => {
      try {
        socket.close()
      } catch {}
      reject(new Error('CDP connect timeout'))
    }, 4000)

    const cleanupPending = (reason) => {
      for (const p of pending.values()) {
        clearTimeout(p.timer)
        p.reject(reason)
      }
      pending.clear()
    }

    socket.addEventListener('error', () => {
      clearTimeout(connectTimeout)
      cleanupPending(new Error('CDP socket error'))
      reject(new Error('CDP unavailable'))
    })

    socket.addEventListener('close', () => {
      cleanupPending(new Error('CDP socket closed'))
    })

    socket.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(event.data)
      } catch {
        return
      }
      if (message.id !== undefined && pending.has(message.id)) {
        const p = pending.get(message.id)
        pending.delete(message.id)
        clearTimeout(p.timer)
        if (message.error) p.reject(new Error(message.error.message || 'CDP error'))
        else p.resolve(message.result)
      } else {
        for (const listener of listeners) listener(message)
      }
    })

    socket.addEventListener('open', () => {
      clearTimeout(connectTimeout)
      resolve({
        socket,
        onEvent: (fn) => listeners.add(fn),
        send(method, params = {}) {
          if (socket.readyState !== WebSocket.OPEN) {
            return Promise.reject(new Error('CDP socket closed'))
          }
          return new Promise((res, rej) => {
            const id = ++sequence
            const timeoutMs = method === 'Runtime.evaluate' ? 12000 : 5000
            const timer = setTimeout(() => {
              pending.delete(id)
              rej(new Error(`${method} timed out`))
            }, timeoutMs)
            pending.set(id, { resolve: res, reject: rej, timer })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
      })
    })
  })
}

export function buildOverviewInjectionScript(version = '1.1.0') {
  const widgetSource = readFileSync(WIDGET_PATH, 'utf8').replaceAll(
    '__VERSION__',
    JSON.stringify(version),
  )
  return widgetSource
}

export function startOverviewBridge({
  service,
  version = '1.1.0',
  portFile,
  connect = connectCdp,
  fetchTargets,
  pollMs = 4000,
  onSelectTask,
  onStatus = () => {},
} = {}) {
  const activePortFile = devToolsPortFile({ portFile })
  const clients = new Map()
  let stopped = false
  let polling = false
  let lastStatus = ''

  const setStatus = (msg) => {
    if (msg !== lastStatus) {
      lastStatus = msg
      onStatus(`[dsh-overview] ${msg}`)
    }
  }

  async function dispatchBinding(payload) {
    const method = payload?.method
    if (method === 'tasks.snapshot') {
      return service.getSnapshot({
        conversationId: String(payload.conversationId || ''),
        scope: 'session',
        selected: String(payload.selected || ''),
        etag: String(payload.etag || ''),
        force: Boolean(payload.force),
      })
    }
    if (method === 'tasks.cancel') {
      return service.cancelTask(String(payload.taskId || ''))
    }
    if (method === 'tasks.select') {
      const conversationId = String(payload.conversationId || '').trim()
      const taskId = String(payload.taskId || '').trim()
      if (conversationId && taskId) {
        onSelectTask?.(conversationId, taskId)
      }
      return { ok: true }
    }
    if (method === 'models.set') {
      return service.setModelPreference({
        scope: payload.scope === 'session' ? 'session' : 'global',
        conversationId: String(payload.conversationId || ''),
        model: String(payload.model || ''),
        role: String(payload.role || ''),
      })
    }
    if (method === 'models.refresh') {
      return {
        ok: true,
        ...(await service.getModelConfig(
          String(payload.conversationId || ''),
          { force: true },
        )),
      }
    }
    throw new Error(`Unknown overview method: ${method}`)
  }

  async function attach(target) {
    const client = await connect(target.webSocketDebuggerUrl)
    const origin = new URL(target.url).origin
    client.origin = origin
    client.endpoint = target.webSocketDebuggerUrl

    clients.set(target.id, client)
    client.socket.addEventListener('close', () => {
      if (clients.get(target.id) === client) clients.delete(target.id)
    })

    const frameTree = await client.send('Page.getFrameTree')
    const mainFrame = frameTree?.frameTree?.frame?.id || ''
    const contexts = new Set()

    client.onEvent(async (event) => {
      if (event.method === 'Runtime.executionContextCreated') {
        const ctx = event.params?.context
        if (
          ctx &&
          ctx.origin === origin &&
          ctx.auxData?.isDefault &&
          (!mainFrame || ctx.auxData.frameId === mainFrame)
        ) {
          contexts.add(ctx.id)
        }
        return
      }
      if (event.method === 'Runtime.executionContextDestroyed') {
        contexts.delete(event.params?.executionContextId)
        return
      }
      if (event.method === 'Runtime.executionContextsCleared') {
        contexts.clear()
        return
      }
      if (
        event.method !== 'Runtime.bindingCalled' ||
        event.params?.name !== '__dshSubagentsHost'
      ) {
        return
      }
      const execCtxId = event.params.executionContextId
      if (contexts.size > 0 && !contexts.has(execCtxId)) return

      let req
      try {
        const raw = String(event.params.payload || '')
        if (raw.length > 65536) return
        req = JSON.parse(raw)
      } catch {
        return
      }
      if (!Number.isInteger(req?.id)) return

      let replyExpr
      try {
        const result = await dispatchBinding(req)
        replyExpr = `globalThis.__dshSubagentsOverviewReply?.(${JSON.stringify(req.id)},${JSON.stringify(result)},null)`
      } catch (err) {
        replyExpr = `globalThis.__dshSubagentsOverviewReply?.(${JSON.stringify(req.id)},null,${JSON.stringify(err?.message || 'Error')})`
      }

      try {
        await client.send('Runtime.evaluate', {
          expression: replyExpr,
          ...(Number.isInteger(execCtxId) ? { contextId: execCtxId } : {}),
        })
      } catch {
        // Renderer context may have closed while request was in flight.
      }
    })

    await client.send('Runtime.enable')
    await client.send('Page.enable')
    await client.send('Runtime.addBinding', { name: '__dshSubagentsHost' })

    const source = buildOverviewInjectionScript(version)
    try {
      const installed = await client.send('Page.addScriptToEvaluateOnNewDocument', {
        source,
      })
      client.scriptId = installed?.identifier || ''
    } catch {
      // Optional on targets without new-document support.
    }

    const evalRes = await client.send('Runtime.evaluate', { expression: source })
    if (evalRes?.exceptionDetails) {
      throw new Error(
        evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          'Overview widget injection failed',
      )
    }
    setStatus(`attached overview widget to ${origin}`)
  }

  async function poll() {
    if (stopped || polling) return
    polling = true
    try {
      let targets
      if (typeof fetchTargets === 'function') {
        targets = await fetchTargets()
      } else {
        const rawPortFile = await readFile(activePortFile, 'utf8')
        const port = Number(rawPortFile.split(/\r?\n/)[0]?.trim())
        if (!Number.isInteger(port) || port <= 0) {
          throw new Error('Invalid DevToolsActivePort')
        }
        const res = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(4000),
        })
        if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`)
        targets = await res.json()
      }

      if (!Array.isArray(targets)) return
      const hubs = targets.filter((t) => isHubTarget(t))
      const hubIds = new Set(hubs.map((t) => t.id))

      for (const target of hubs) {
        let client = clients.get(target.id)
        try {
          const origin = new URL(target.url).origin
          if (
            client &&
            (client.origin !== origin ||
              client.endpoint !== target.webSocketDebuggerUrl)
          ) {
            client.socket.close()
            clients.delete(target.id)
            client = null
          }
          if (!client) {
            await attach(target)
          } else {
            const check = await client.send('Runtime.evaluate', {
              expression: `Boolean(globalThis.__dshSubagentsOverview?.version===${JSON.stringify(version)})`,
              returnByValue: true,
            })
            if (check?.result?.value === false) {
              const source = buildOverviewInjectionScript(version)
              await client.send('Runtime.evaluate', { expression: source })
            }
          }
        } catch (err) {
          clients.get(target.id)?.socket.close()
          clients.delete(target.id)
          setStatus(err?.message || 'CDP attach failed')
        }
      }

      for (const [id, client] of clients.entries()) {
        if (!hubIds.has(id)) {
          client.socket.close()
          clients.delete(id)
        }
      }
    } catch {
      // DevToolsActivePort absent or Antigravity started without remote debugging port.
      setStatus('waiting for DevToolsActivePort')
    } finally {
      polling = false
    }
  }

  const timer = setInterval(poll, pollMs)
  const ready = poll()

  async function stop() {
    stopped = true
    clearInterval(timer)
    for (const client of clients.values()) {
      try {
        if (client.scriptId) {
          await client.send('Page.removeScriptToEvaluateOnNewDocument', {
            identifier: client.scriptId,
          })
        }
        await client.send('Runtime.evaluate', {
          expression: 'globalThis.__dshSubagentsOverview?.dispose?.()',
        })
      } catch {
        // Ignore teardown errors on closing tabs.
      }
      try {
        client.socket.close()
      } catch {}
    }
    clients.clear()
  }

  stop.ready = ready
  stop.check = poll
  stop.health = async () => ({
    attachedCount: clients.size,
    portFile: activePortFile,
    status: lastStatus,
  })
  stop.stop = stop

  return stop
}
