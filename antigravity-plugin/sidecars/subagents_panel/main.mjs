import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DshMcpClient } from '../../shared/dsh-client.mjs'
import { PluginTaskStore } from '../../shared/store.mjs'
import { startOverviewBridge } from './overview-bridge.mjs'
import { createPanelService } from './service.mjs'

const { SidecarApp, Response } = await import('sidecar_sdk').catch(() =>
  import(
    pathToFileURL(
      join(
        homedir(),
        '.gemini',
        'antigravity',
        'lib',
        'node_modules',
        'sidecar_sdk',
        'index.mjs',
      ),
    ).href
  ),
)

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_VERSION = (() => {
  try {
    return (
      JSON.parse(
        readFileSync(join(__dirname, '..', '..', 'plugin.json'), 'utf8'),
      ).version || '1.1.0'
    )
  } catch {
    return '1.1.0'
  }
})()

const NO_STORE = { 'Cache-Control': 'no-store' }
const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
}

const app = new SidecarApp()
const store = new PluginTaskStore()
const client = new DshMcpClient()
const service = createPanelService({ store, client })
const selectedByConversation = new Map()

const overviewBridge = startOverviewBridge({
  service,
  version: PLUGIN_VERSION,
  onSelectTask: (cid, tid) => {
    if (cid && tid) selectedByConversation.set(cid, tid)
  },
  onStatus: (msg) => console.error(msg),
})

app.page('/', () => {
  return new Response(readFileSync(join(__dirname, 'index.html'), 'utf-8'), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE,
  })
})

for (const [route, [file, contentType]] of Object.entries(STATIC)) {
  app.api(
    route,
    () =>
      new Response(readFileSync(join(__dirname, file), 'utf-8'), {
        contentType,
        headers: NO_STORE,
      }),
    'GET',
  )
}

app.api(
  '/api/tasks',
  async (data = {}) => {
    const conversationId =
      (typeof data.conversationId === 'string' && data.conversationId.trim()) ||
      app.config?.conversationId ||
      ''
    const scope = data.scope === 'all' ? 'all' : 'session'
    const selected =
      (typeof data.selected === 'string' && data.selected.trim()) ||
      selectedByConversation.get(conversationId) ||
      ''
    const etag = typeof data.etag === 'string' ? data.etag : ''
    const force = data.force === '1' || data.force === 'true'
    return service.getSnapshot({
      conversationId,
      scope,
      selected,
      etag,
      force,
    })
  },
  'GET',
)

app.api(
  '/api/task',
  async (data = {}) => {
    const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : ''
    if (!taskId) return { ok: false, error: 'Missing taskId' }
    await service.syncTask(taskId, { force: true })
    const task = store.getTask(taskId)
    if (!task) return { ok: false, error: 'Task not found' }
    return { ok: true, task }
  },
  'GET',
)

app.api(
  '/api/cancel',
  async (data = {}) => {
    const taskId = typeof data?.taskId === 'string' ? data.taskId.trim() : ''
    return service.cancelTask(taskId)
  },
  'POST',
)

app.api(
  '/api/health',
  async () => {
    return service.checkHostOnline(true)
  },
  'GET',
)

app.api(
  '/api/models',
  async (data = {}) => {
    const conversationId =
      (typeof data.conversationId === 'string' && data.conversationId.trim()) ||
      app.config?.conversationId ||
      ''
    const force = data.force === '1' || data.force === 'true'
    return {
      ok: true,
      ...(await service.getModelConfig(conversationId, { force })),
    }
  },
  'GET',
)

app.api(
  '/api/model-preference',
  async (data = {}) => {
    const scope = data?.scope === 'session' ? 'session' : 'global'
    const conversationId =
      (typeof data?.conversationId === 'string' &&
        data.conversationId.trim()) ||
      app.config?.conversationId ||
      ''
    const model = typeof data?.model === 'string' ? data.model : ''
    const role = typeof data?.role === 'string' ? data.role : ''
    return service.setModelPreference({ scope, conversationId, model, role })
  },
  'POST',
)

app.api(
  '/api/overview-status',
  async () => {
    return overviewBridge.health()
  },
  'GET',
)

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    try {
      await overviewBridge.stop()
    } catch {}
    client.close()
    try {
      store.close()
    } catch {}
    process.exit(0)
  })
}

app.run()
