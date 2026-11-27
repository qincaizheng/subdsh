import { randomBytes, randomUUID } from 'node:crypto'
import { digest, PublicError } from './store.js'

const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'cancelled'])

export class Tasks {
  pending = new Map()
  active = new Map()
  waiters = new Map()
  stopping = false
  constructor(store, runtime, parallelism) {
    Object.assign(this, { store, runtime, parallelism })
  }
  notifySettled(key) {
    const set = this.waiters.get(key)
    if (!set || set.size === 0) return
    for (const wake of [...set]) wake()
  }
  addWaiter(key, wake) {
    let set = this.waiters.get(key)
    if (!set) {
      set = new Set()
      this.waiters.set(key, set)
    }
    set.add(wake)
  }
  removeWaiter(key, wake) {
    const set = this.waiters.get(key)
    if (!set) return
    set.delete(wake)
    if (set.size === 0) this.waiters.delete(key)
  }
  async run({
    role: requestedRole,
    model,
    prompt,
    cwd: requestedCwd,
    resumeTaskId,
    onBusy,
  }) {
    if (this.stopping) throw new PublicError('Service stopping')
    if (!resumeTaskId && onBusy !== undefined) {
      throw new PublicError('onBusy requires resumeTaskId')
    }

    let role, route, taskCwd, sessionId
    let interrupt = false

    if (resumeTaskId) {
      const parent = this.store.getForResume(resumeTaskId)
      const busyMode = onBusy ?? 'queue'
      interrupt = busyMode === 'interrupt'
      sessionId = parent.sessionId

      const selectRole =
        requestedRole === undefined && model === undefined
          ? parent.role || undefined
          : requestedRole
      const selectModel =
        requestedRole === undefined && model === undefined
          ? parent.model || undefined
          : model

      const [selected, resolvedCwd] = await Promise.all([
        this.runtime.select(selectRole, selectModel),
        requestedCwd !== undefined
          ? this.runtime.resolveCwd(requestedCwd)
          : parent.cwd
            ? Promise.resolve(parent.cwd)
            : this.runtime.resolveCwd(undefined),
      ])
      if (
        requestedCwd !== undefined &&
        parent.cwd &&
        resolvedCwd !== parent.cwd
      ) {
        throw new PublicError(
          'Resumed task cwd must match original task cwd',
        )
      }
      role = selected.role
      route = selected.route
      taskCwd = resolvedCwd
    } else {
      const [selected, resolvedCwd] = await Promise.all([
        this.runtime.select(requestedRole, model),
        this.runtime.resolveCwd(requestedCwd),
      ])
      role = selected.role
      route = selected.route
      taskCwd = resolvedCwd
      sessionId = 'task-run-' + randomUUID()
    }

    if (this.stopping) throw new PublicError('Service stopping')
    const taskId = randomBytes(32).toString('base64url'),
      key = digest(taskId)

    if (interrupt) {
      for (const [oldKey, oldJob] of this.pending) {
        if (oldJob.sessionId === sessionId) {
          this.pending.delete(oldKey)
          this.store.end(oldKey, 'cancelled')
          this.notifySettled(oldKey)
        }
      }
      for (const handle of this.active.values()) {
        if (handle.sessionId === sessionId) {
          handle.controller.abort()
        }
      }
    }

    const turn = this.store.add(
      key,
      role,
      route.provider + '/' + route.model,
      taskCwd,
      sessionId,
    )
    const job = { role, prompt, route, cwd: taskCwd, sessionId }
    if (interrupt) {
      const reordered = new Map([[key, job], ...this.pending])
      this.pending = reordered
    } else {
      this.pending.set(key, job)
    }
    setImmediate(() => this.pump())
    return {
      taskId,
      status: 'queued',
      turn,
      ...(resumeTaskId ? { resumedFromTaskId: resumeTaskId } : {}),
    }
  }
  pump() {
    if (this.stopping || this.active.size >= this.parallelism || !this.pending.size)
      return
    const busySessions = new Set(
      [...this.active.values()].map((h) => h.sessionId).filter(Boolean),
    )
    for (const [key, job] of this.pending) {
      if (this.stopping || this.active.size >= this.parallelism) break
      if (job.sessionId && busySessions.has(job.sessionId)) continue
      this.pending.delete(key)
      if (job.sessionId) busySessions.add(job.sessionId)
      const controller = new AbortController(),
        handle = { controller, sessionId: job.sessionId }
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
      const resume = this.store.isSessionReady(job.sessionId)
      result = await this.runtime.execute(
        { ...job, resume },
        signal,
        (event) => this.store.event(key, event),
        () => this.store.markSessionReady(key),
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
    this.notifySettled(key)
  }
  async wait({ taskId, taskIds, mode = 'all', timeoutSec = 120 }, signal) {
    const single = Boolean(taskId)
    const ids = single ? [taskId] : [...new Set(taskIds)]
    const keys = ids.map((id) => digest(id))
    const readAll = () => ids.map((id) => this.store.get(id))

    const isSatisfied = (rows) =>
      mode === 'any'
        ? rows.some((r) => TERMINAL_STATUSES.has(r.status))
        : rows.every((r) => TERMINAL_STATUSES.has(r.status))

    const format = (rows, timedOut) => {
      if (single) {
        const task = rows[0]
        const lastEvent =
          timedOut && !TERMINAL_STATUSES.has(task.status)
            ? this.store.lastEvent(task.taskId)
            : null
        return {
          ...task,
          timedOut,
          ...(lastEvent ? { lastEvent } : {}),
        }
      }
      const completed = []
      const pending = []
      const completedTaskIds = []
      const pendingTaskIds = []
      const enriched = rows.map((task) => {
        if (TERMINAL_STATUSES.has(task.status)) {
          completed.push(task)
          completedTaskIds.push(task.taskId)
          return task
        }
        const lastEvent = this.store.lastEvent(task.taskId)
        const pendingItem = lastEvent ? { ...task, lastEvent } : task
        pending.push(pendingItem)
        pendingTaskIds.push(task.taskId)
        return pendingItem
      })
      return {
        tasks: enriched,
        completed,
        pending,
        completedTaskIds,
        pendingTaskIds,
        allDone: pending.length === 0,
        timedOut,
      }
    }

    const rows = readAll()
    if (isSatisfied(rows) || this.stopping) {
      return format(rows, false)
    }

    return await new Promise((resolve, reject) => {
      let finished = false
      const cleanup = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        for (const k of keys) this.removeWaiter(k, onWake)
        signal?.removeEventListener('abort', onAbort)
      }
      const onWake = () => {
        if (finished) return
        try {
          const current = readAll()
          if (isSatisfied(current) || this.stopping) {
            cleanup()
            resolve(format(current, false))
          }
        } catch (err) {
          cleanup()
          reject(err)
        }
      }
      const onAbort = () => {
        cleanup()
        reject(new PublicError('Wait cancelled'))
      }
      const timer = setTimeout(() => {
        if (finished) return
        try {
          const current = readAll()
          const satisfied = isSatisfied(current)
          cleanup()
          resolve(format(current, !satisfied))
        } catch (err) {
          cleanup()
          reject(err)
        }
      }, timeoutSec * 1000)

      for (const k of keys) this.addWaiter(k, onWake)
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      onWake()
    })
  }
  cancel(taskId) {
    const task = this.store.get(taskId),
      key = digest(taskId)
    if (this.pending.delete(key)) {
      this.store.end(key, 'cancelled')
      this.notifySettled(key)
    } else if (task.status === 'running') {
      this.active.get(key).controller.abort()
    }
    return this.store.get(taskId)
  }
  async close() {
    this.stopping = true
    for (const key of this.pending.keys()) {
      this.store.end(
        key,
        'failed',
        null,
        'DSH service interrupted before task completion',
      )
      this.notifySettled(key)
    }
    this.pending.clear()
    const handles = [...this.active.values()]
    for (const h of handles) h.controller.abort()
    try {
      await Promise.all(handles.map((h) => h.done))
    } finally {
      for (const key of [...this.waiters.keys()]) this.notifySettled(key)
      this.waiters.clear()
      this.store.close()
    }
  }
}
