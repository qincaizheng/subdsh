import { randomBytes } from 'node:crypto'
import { digest, PublicError } from './store.js'

export class Tasks {
  pending = new Map()
  active = new Map()
  stopping = false
  constructor(store, runtime, parallelism) {
    Object.assign(this, { store, runtime, parallelism })
  }
  async run({ role: requestedRole, model, prompt, cwd: requestedCwd }) {
    if (this.stopping) throw new PublicError('Service stopping')
    const [{ role, route }, taskCwd] = await Promise.all([
      this.runtime.select(requestedRole, model),
      this.runtime.resolveCwd(requestedCwd),
    ])
    if (this.stopping) throw new PublicError('Service stopping')
    const taskId = randomBytes(32).toString('base64url'),
      key = digest(taskId)
    this.store.add(key, role, route.provider + '/' + route.model, taskCwd)
    this.pending.set(key, { role, prompt, route, cwd: taskCwd })
    setImmediate(() => this.pump())
    return { taskId, status: 'queued' }
  }
  pump() {
    while (
      !this.stopping &&
      this.active.size < this.parallelism &&
      this.pending.size
    ) {
      const [key, job] = this.pending.entries().next().value
      this.pending.delete(key)
      const controller = new AbortController(),
        handle = { controller }
      this.active.set(key, handle)
      handle.done = this.execute(key, job, controller.signal).finally(() => {
        this.active.delete(key)
        this.pump()
      })
      // Fatal persistence errors must reach the operator, never masquerade as success.
      handle.done.catch((err) =>
        console.error('[task-mcp] settlement failed', err),
      )
    }
  }
  async execute(key, job, signal) {
    this.store.start(key)
    let result, error
    try {
      result = await this.runtime.execute(job, signal, (event) =>
        this.store.event(key, event),
      )
    } catch (cause) {
      error =
        cause instanceof PublicError ? cause.message : 'DSH executor failed'
      if (!signal.aborted)
        console.error(
          '[task-mcp]',
          error,
          cause.name,
          cause.stack
            ?.split('\n')
            .filter((l) => l.trim().startsWith('at '))
            .slice(0, 4)
            .join('\n'),
        )
    }
    if (this.stopping)
      this.store.end(
        key,
        'failed',
        null,
        'DSH service interrupted before task completion',
      )
    else if (signal.aborted) this.store.end(key, 'cancelled')
    else if (error) this.store.end(key, 'failed', null, error)
    else this.store.end(key, 'succeeded', result)
  }
  cancel(taskId) {
    const task = this.store.get(taskId),
      key = digest(taskId)
    if (this.pending.delete(key)) this.store.end(key, 'cancelled')
    else if (task.status === 'running') this.active.get(key).controller.abort()
    return this.store.get(taskId)
  }
  async close() {
    this.stopping = true
    for (const key of this.pending.keys())
      this.store.end(
        key,
        'failed',
        null,
        'DSH service interrupted before task completion',
      )
    this.pending.clear()
    const handles = [...this.active.values()]
    for (const h of handles) h.controller.abort()
    try {
      await Promise.all(handles.map((h) => h.done))
    } finally {
      this.store.close()
    }
  }
}
