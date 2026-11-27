import { createHash } from 'node:crypto'
import { GLOBAL_PREF_SCOPE, isTerminalStatus } from '../../shared/store.mjs'

function expandCatalogOptions(catalog) {
  const models = Array.isArray(catalog?.models) ? catalog.models : []
  const options = []
  for (const item of models) {
    const model = String(item?.model || '').trim()
    if (!model) continue
    const roles = Array.isArray(item?.roles)
      ? item.roles.filter((r) => typeof r === 'string' && r.trim())
      : []
    if (roles.length > 0) {
      for (const role of roles) {
        options.push({
          key: `${role}|${model}`,
          role,
          model,
          label: `${role} · ${model}`,
        })
      }
    } else {
      options.push({
        key: `|${model}`,
        role: '',
        model,
        label: model,
      })
    }
  }
  return options
}

function prefMatchesCatalog(pref, options, catalogLoaded) {
  if (!pref || !pref.model) return true
  if (!catalogLoaded) return true
  return options.some(
    (opt) => opt.model === pref.model && opt.role === (pref.role || ''),
  )
}

export function createPanelService({ store, client }) {
  const lastSyncByTask = new Map()
  let lastHealthCheck = { ts: 0, online: false, error: null }
  let cachedCatalog = {
    ts: 0,
    loaded: false,
    routing: 'unknown',
    models: [],
    unavailableProviders: [],
  }

  async function getModelCatalog({ force = false } = {}) {
    const now = Date.now()
    if (!force && cachedCatalog.loaded && now - cachedCatalog.ts < 10000) {
      return cachedCatalog
    }
    try {
      const res = await client.callTool('list_models', {}, 3000)
      if (!res.isError && res.structuredContent) {
        const sc = res.structuredContent
        cachedCatalog = {
          ts: Date.now(),
          loaded: true,
          routing: typeof sc.routing === 'string' ? sc.routing : 'unknown',
          models: Array.isArray(sc.models) ? sc.models : [],
          unavailableProviders: Array.isArray(sc.unavailableProviders)
            ? sc.unavailableProviders
            : [],
        }
        lastHealthCheck = { ts: Date.now(), online: true, error: null }
      }
    } catch {
      // Keep last known catalog when DSH host is offline.
    }
    return cachedCatalog
  }

  async function getModelConfig(conversationId = '', { force = false } = {}) {
    const cleanConv = String(conversationId || '').trim()
    const catalog = await getModelCatalog({ force })
    const options = expandCatalogOptions(catalog)
    const globalPref = store.getModelPreference(GLOBAL_PREF_SCOPE)
    const sessionPref = cleanConv ? store.getModelPreference(cleanConv) : null
    const effective = sessionPref || globalPref || null
    const effectiveSource = sessionPref
      ? 'session'
      : globalPref
        ? 'global'
        : 'auto'

    return {
      routing: catalog.routing,
      catalogLoaded: catalog.loaded,
      unavailableProviders: catalog.unavailableProviders,
      options,
      global: globalPref,
      session: sessionPref,
      effective,
      effectiveSource,
      globalValid: prefMatchesCatalog(globalPref, options, catalog.loaded),
      sessionValid: prefMatchesCatalog(sessionPref, options, catalog.loaded),
    }
  }

  async function setModelPreference({
    scope = 'global',
    conversationId = '',
    model = '',
    role = '',
  } = {}) {
    const cleanScope = scope === 'session' ? 'session' : 'global'
    const cleanConv = String(conversationId || '').trim()
    if (cleanScope === 'session' && !cleanConv) {
      return { ok: false, error: 'Missing conversationId for session scope' }
    }
    const targetScope = cleanScope === 'session' ? cleanConv : GLOBAL_PREF_SCOPE
    store.setModelPreference(targetScope, { model, role })
    const modelConfig = await getModelConfig(cleanConv, { force: false })
    return { ok: true, modelConfig }
  }

  async function syncTask(taskId, { force = false } = {}) {
    if (!taskId) return { synced: false, hostError: null }
    const existing = store.getTask(taskId)
    if (
      !force &&
      existing &&
      isTerminalStatus(existing.status) &&
      existing.eventsComplete
    ) {
      return { synced: true, hostError: null }
    }

    const now = Date.now()
    const last = lastSyncByTask.get(taskId) || 0
    if (!force && now - last < 800) {
      return { synced: true, hostError: null }
    }
    lastSyncByTask.set(taskId, now)

    try {
      const taskRes = await client.callTool('get_task', { taskId }, 4000)
      if (!taskRes.isError && taskRes.structuredContent?.taskId) {
        store.upsertTaskState(taskRes.structuredContent)
      }

      const afterTask = store.getTask(taskId)
      let cursor = afterTask?.lastCursor ?? 0
      for (let pageIdx = 0; pageIdx < 5; pageIdx++) {
        const evtRes = await client.callTool(
          'get_task_events',
          { taskId, cursor, limit: 200 },
          4000,
        )
        if (evtRes.isError || !evtRes.structuredContent) break
        const events = Array.isArray(evtRes.structuredContent.events)
          ? evtRes.structuredContent.events
          : []
        const nextCursor =
          evtRes.structuredContent.nextCursor !== undefined
            ? Number(evtRes.structuredContent.nextCursor)
            : cursor
        if (events.length > 0) {
          store.appendEvents(taskId, events, nextCursor)
          cursor = Math.max(cursor, nextCursor)
          if (events.length < 200) {
            if (isTerminalStatus(afterTask?.status)) {
              store.markEventsComplete(taskId)
            }
            break
          }
        } else {
          if (isTerminalStatus(afterTask?.status)) {
            store.markEventsComplete(taskId)
          }
          break
        }
      }

      lastHealthCheck = { ts: Date.now(), online: true, error: null }
      return { synced: true, hostError: null }
    } catch (err) {
      const msg = err?.message || 'DSH host unavailable'
      lastHealthCheck = { ts: Date.now(), online: false, error: msg }
      return { synced: false, hostError: msg }
    }
  }

  async function syncMany(taskIds, concurrency = 4) {
    if (taskIds.length === 0) return null
    let hostError = null
    let idx = 0
    const workers = Array.from(
      { length: Math.min(concurrency, taskIds.length) },
      async () => {
        while (idx < taskIds.length) {
          const current = taskIds[idx++]
          const res = await syncTask(current)
          if (!res.synced && res.hostError) hostError = res.hostError
        }
      },
    )
    await Promise.all(workers)
    return hostError
  }

  async function checkHostOnline(force = false) {
    const now = Date.now()
    if (!force && now - lastHealthCheck.ts < 5000) {
      return {
        online: lastHealthCheck.online,
        error: lastHealthCheck.error,
      }
    }
    const health = await client.checkHealth(1500)
    lastHealthCheck = { ts: Date.now(), online: health.online, error: health.error }
    return health
  }

  function buildEtag({
    hostOnline,
    scope,
    conversationId,
    counts,
    tasks,
    selectedTask,
    modelConfig,
  }) {
    const hash = createHash('sha1')
    hash.update(
      JSON.stringify({
        hostOnline,
        scope,
        conversationId,
        counts,
        modelConfig: modelConfig
          ? {
              routing: modelConfig.routing,
              options: modelConfig.options.map((o) => o.key),
              global: modelConfig.global,
              session: modelConfig.session,
            }
          : null,
        tasks: tasks.map((t) => [
          t.taskId,
          t.status,
          t.role,
          t.model,
          t.updatedAtMs,
          t.eventCount,
          t.conversationId,
        ]),
        selected: selectedTask
          ? [
              selectedTask.taskId,
              selectedTask.status,
              selectedTask.role,
              selectedTask.model,
              selectedTask.updatedAtMs,
              selectedTask.events?.length || 0,
              selectedTask.result?.length || 0,
              selectedTask.error || '',
            ]
          : null,
      }),
    )
    return hash.digest('hex').slice(0, 16)
  }

  async function getSnapshot({
    conversationId = '',
    scope = 'session',
    selected = '',
    etag = '',
    force = false,
  } = {}) {
    const cleanConv = String(conversationId || '').trim()
    const cleanScope = scope === 'all' ? 'all' : 'session'
    const cleanSelected = String(selected || '').trim()

    const needingSync = store
      .getTasksNeedingSync({
        conversationId: cleanConv,
        scope: cleanScope,
        limit: 20,
      })
      .map((t) => t.taskId)

    const syncSet = new Set(needingSync)
    if (cleanSelected) syncSet.add(cleanSelected)

    let hostOnline = lastHealthCheck.online
    let hostError = lastHealthCheck.error

    if (syncSet.size > 0) {
      const syncErr = await syncMany([...syncSet], 4)
      if (syncErr) {
        hostOnline = false
        hostError = syncErr
      } else {
        hostOnline = lastHealthCheck.online
        hostError = lastHealthCheck.error
      }
    } else {
      const health = await checkHostOnline(force)
      hostOnline = health.online
      hostError = health.error
    }

    const modelConfig = await getModelConfig(cleanConv, { force })
    const counts = store.getCounts(cleanConv)
    const tasks = store.listTasks({
      conversationId: cleanConv,
      scope: cleanScope,
      limit: 100,
    })

    let selectedTask = null
    if (cleanSelected && tasks.some((t) => t.taskId === cleanSelected)) {
      selectedTask = store.getTask(cleanSelected)
    } else if (tasks.length > 0) {
      selectedTask = store.getTask(tasks[0].taskId)
    }

    const nextEtag = buildEtag({
      hostOnline,
      scope: cleanScope,
      conversationId: cleanConv,
      counts,
      tasks,
      selectedTask,
      modelConfig,
    })

    if (etag && etag === nextEtag) {
      return { ok: true, unchanged: true, etag: nextEtag }
    }

    return {
      ok: true,
      etag: nextEtag,
      hostOnline,
      hostError,
      conversationId: cleanConv,
      scope: cleanScope,
      counts,
      modelConfig,
      tasks,
      selectedTask,
    }
  }

  async function cancelTask(taskId) {
    if (!taskId) return { ok: false, error: 'Missing taskId' }
    try {
      const res = await client.callTool('cancel_task', { taskId }, 5000)
      if (res.isError) {
        return {
          ok: false,
          error: res.text || 'Failed to cancel task',
        }
      }
      if (res.structuredContent?.taskId) {
        store.upsertTaskState(res.structuredContent)
      }
      await syncTask(taskId, { force: true })
      return {
        ok: true,
        task: store.getTask(taskId),
      }
    } catch (err) {
      return {
        ok: false,
        error: err?.message || 'Cannot connect to DSH task host',
      }
    }
  }

  return {
    syncTask,
    getSnapshot,
    getModelConfig,
    setModelPreference,
    cancelTask,
    checkHostOnline,
  }
}
