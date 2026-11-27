import { createConnection } from 'node:net'
import { resolveSocketPath } from './store.mjs'

export class DshMcpClient {
  constructor(socketPath = resolveSocketPath()) {
    this.socketPath = socketPath
    this.socket = null
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.connecting = null
    this.ready = false
  }

  async connect(timeoutMs = 3000) {
    if (this.ready && this.socket && !this.socket.destroyed) return
    if (this.connecting) return this.connecting
    this.connecting = this.#openAndInitialize(timeoutMs).finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  async #openAndInitialize(timeoutMs) {
    this.#cleanupSocket(new Error('Reconnecting DSH MCP socket'))
    const socket = createConnection(this.socketPath)
    this.socket = socket
    this.buffer = ''
    this.ready = false

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new Error(`Timed out connecting to DSH socket (${this.socketPath})`))
      }, timeoutMs)

      const onConnect = () => {
        clearTimeout(timer)
        socket.off('error', onError)
        resolve()
      }
      const onError = (err) => {
        clearTimeout(timer)
        socket.off('connect', onConnect)
        reject(
          new Error(
            `Cannot connect to DSH task host (${this.socketPath}): ${err.code || err.message}`,
          ),
        )
      }

      socket.once('connect', onConnect)
      socket.once('error', onError)
    })

    socket.on('data', (chunk) => this.#onData(chunk))
    socket.on('error', (err) => {
      this.#cleanupSocket(
        new Error(`DSH socket error: ${err.code || err.message}`),
      )
    })
    socket.on('close', () => {
      this.#cleanupSocket(new Error('DSH socket closed'))
    })

    await this.#sendRawRequest(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'dsh-subagents', version: '1.0.0' },
      },
      timeoutMs,
    )
    this.#sendNotification('notifications/initialized', {})
    this.ready = true
  }

  #onData(chunk) {
    this.buffer += chunk.toString('utf8')
    let idx = this.buffer.indexOf('\n')
    while (idx !== -1) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '').trim()
      this.buffer = this.buffer.slice(idx + 1)
      if (line) {
        try {
          const msg = JSON.parse(line)
          if (msg && msg.id !== undefined && msg.id !== null) {
            const waiter = this.pending.get(msg.id)
            if (waiter) {
              this.pending.delete(msg.id)
              clearTimeout(waiter.timer)
              if (msg.error) {
                waiter.reject(
                  new Error(
                    msg.error.message || `MCP error ${msg.error.code ?? ''}`.trim(),
                  ),
                )
              } else {
                waiter.resolve(msg.result)
              }
            }
          }
        } catch {
          // Ignore malformed lines from transport.
        }
      }
      idx = this.buffer.indexOf('\n')
    }
  }

  #cleanupSocket(reason) {
    this.ready = false
    const sock = this.socket
    this.socket = null
    this.buffer = ''
    if (sock && !sock.destroyed) {
      try {
        sock.destroy()
      } catch {
        // Ignore destroy errors.
      }
    }
    for (const [id, waiter] of this.pending.entries()) {
      clearTimeout(waiter.timer)
      this.pending.delete(id)
      waiter.reject(reason)
    }
  }

  #sendNotification(method, params) {
    if (!this.socket || this.socket.destroyed) return
    this.socket.write(
      JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n',
    )
  }

  #sendRawRequest(method, params, timeoutMs = 15000) {
    if (!this.socket || this.socket.destroyed) {
      return Promise.reject(new Error('DSH socket not connected'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`DSH MCP request "${method}" timed out`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.socket.write(
          JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
        )
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  async request(method, params = {}, timeoutMs = 15000) {
    let lastError
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.connect(Math.min(timeoutMs, 3500))
        return await this.#sendRawRequest(method, params, timeoutMs)
      } catch (err) {
        lastError = err
        this.#cleanupSocket(err)
      }
    }
    throw lastError
  }

  async callTool(name, args = {}, timeoutMs = 15000) {
    const result = await this.request(
      'tools/call',
      { name, arguments: args },
      timeoutMs,
    )
    const content = Array.isArray(result?.content) ? result.content : []
    const text = content
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('\n')
    let structuredContent = result?.structuredContent
    if (!structuredContent && text) {
      try {
        structuredContent = JSON.parse(text)
      } catch {
        // Non-JSON text response.
      }
    }
    return {
      isError: Boolean(result?.isError),
      content,
      structuredContent,
      text,
    }
  }

  async checkHealth(timeoutMs = 1500) {
    try {
      await this.connect(timeoutMs)
      await this.#sendRawRequest('tools/list', {}, timeoutMs)
      return { online: true, error: null }
    } catch (err) {
      return { online: false, error: err?.message || 'DSH host unavailable' }
    }
  }

  close() {
    this.#cleanupSocket(new Error('DSH MCP client closed'))
  }
}
