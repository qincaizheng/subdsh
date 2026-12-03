import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import { DshMcpClient } from '../antigravity-plugin/shared/dsh-client.mjs'
import { PluginTaskStore } from '../antigravity-plugin/shared/store.mjs'
import { startOverviewBridge } from '../antigravity-plugin/sidecars/subagents_panel/overview-bridge.mjs'
import { createPanelService } from '../antigravity-plugin/sidecars/subagents_panel/service.mjs'

const PLUGIN_ROOT = resolve('antigravity-plugin')

async function makeTempDir(t) {
  const dir = await mkdtemp('/tmp/dsh-subagents-test-')
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function createMockDshHost(
  socketPath,
  {
    routing = 'role',
    rejectCwd = false,
    models = [
      { model: 'fixture/role-model', roles: ['coder'] },
      { model: 'fixture/pro-model', roles: ['reviewer'] },
    ],
  } = {},
) {
  const tasks = new Map()
  const sockets = new Set()

  const server = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line) {
          const msg = JSON.parse(line)
          if (msg.id !== undefined) {
            const reply = (result) =>
              socket.write(
                JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n',
              )
            if (msg.method === 'initialize') {
              reply({
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'dsh-tasks', version: '1.1.0' },
              })
            } else if (msg.method === 'tools/list') {
              reply({
                tools: [
                  { name: 'list_models' },
                  { name: 'run_agent' },
                  { name: 'get_task' },
                  { name: 'get_task_events' },
                  { name: 'cancel_task' },
                ],
              })
            } else if (msg.method === 'tools/call') {
              const name = msg.params?.name
              const args = msg.params?.arguments || {}
              if (name === 'list_models') {
                const body = { routing, models }
                reply({
                  content: [{ type: 'text', text: JSON.stringify(body) }],
                  structuredContent: body,
                })
              } else if (name === 'run_agent') {
                if (rejectCwd && args.cwd !== undefined) {
                  reply({
                    isError: true,
                    content: [{ type: 'text', text: 'Invalid tool arguments' }],
                  })
                  idx = buf.indexOf('\n')
                  continue
                }
                if (routing === 'native' && args.role) {
                  reply({
                    isError: true,
                    content: [
                      {
                        type: 'text',
                        text: 'Role routing is not enabled; use model instead of role',
                      },
                    ],
                  })
                  idx = buf.indexOf('\n')
                  continue
                }
                const parentRow = args.resumeTaskId
                  ? tasks.get(args.resumeTaskId)
                  : null
                if (args.resumeTaskId && !parentRow) {
                  reply({
                    isError: true,
                    content: [{ type: 'text', text: 'Task not found' }],
                  })
                  idx = buf.indexOf('\n')
                  continue
                }
                const resolvedModel =
                  args.model ||
                  models.find((m) => m.roles?.includes(args.role))?.model ||
                  parentRow?.model ||
                  models[0]?.model ||
                  'fixture/default'
                const taskId = randomBytes(32).toString('base64url')
                const now = new Date().toISOString()
                const turn = parentRow ? (parentRow.turn || 1) + 1 : 1
                tasks.set(taskId, {
                  taskId,
                  role:
                    routing === 'native'
                      ? null
                      : (args.role ?? parentRow?.role ?? 'coder'),
                  model: resolvedModel,
                  cwd: args.cwd ?? parentRow?.cwd ?? null,
                  resumeTaskId: args.resumeTaskId ?? null,
                  onBusy: args.onBusy ?? null,
                  turn,
                  status: 'queued',
                  createdAt: now,
                  startedAt: null,
                  endedAt: null,
                  result: null,
                  error: null,
                  events: [
                    { seq: 1, at: now, type: 'status', status: 'queued' },
                  ],
                })
                const submitRes = {
                  taskId,
                  status: 'queued',
                  turn,
                  ...(args.resumeTaskId
                    ? { resumedFromTaskId: args.resumeTaskId }
                    : {}),
                }
                reply({
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify(submitRes),
                    },
                  ],
                  structuredContent: submitRes,
                })
              } else if (name === 'get_task') {
                const row = tasks.get(args.taskId)
                if (!row) {
                  reply({
                    isError: true,
                    content: [{ type: 'text', text: 'Task not found' }],
                  })
                } else {
                  const res = {
                    taskId: row.taskId,
                    role: row.role,
                    model: row.model,
                    ...(row.cwd ? { cwd: row.cwd } : {}),
                    status: row.status,
                    createdAt: row.createdAt,
                    startedAt: row.startedAt,
                    endedAt: row.endedAt,
                    ...(row.result !== null ? { result: row.result } : {}),
                    ...(row.error !== null ? { error: row.error } : {}),
                  }
                  reply({
                    content: [{ type: 'text', text: JSON.stringify(res) }],
                    structuredContent: res,
                  })
                }
              } else if (name === 'get_task_events') {
                const row = tasks.get(args.taskId)
                if (!row) {
                  reply({
                    isError: true,
                    content: [{ type: 'text', text: 'Task not found' }],
                  })
                } else {
                  const cursor = args.cursor ?? 0
                  const limit = args.limit ?? 50
                  const events = row.events
                    .filter((e) => e.seq > cursor)
                    .slice(0, limit)
                  const nextCursor = events.at(-1)?.seq ?? cursor
                  const res = { events, nextCursor }
                  reply({
                    content: [{ type: 'text', text: JSON.stringify(res) }],
                    structuredContent: res,
                  })
                }
              } else if (name === 'cancel_task') {
                const row = tasks.get(args.taskId)
                if (!row) {
                  reply({
                    isError: true,
                    content: [{ type: 'text', text: 'Task not found' }],
                  })
                } else {
                  if (row.status === 'queued' || row.status === 'running') {
                    row.status = 'cancelled'
                    row.endedAt = new Date().toISOString()
                    row.events.push({
                      seq: row.events.length + 1,
                      at: row.endedAt,
                      type: 'status',
                      status: 'cancelled',
                    })
                  }
                  const res = {
                    taskId: row.taskId,
                    role: row.role,
                    status: row.status,
                    createdAt: row.createdAt,
                    startedAt: row.startedAt,
                    endedAt: row.endedAt,
                  }
                  reply({
                    content: [{ type: 'text', text: JSON.stringify(res) }],
                    structuredContent: res,
                  })
                }
              } else {
                reply({
                  isError: true,
                  content: [{ type: 'text', text: 'Unknown tool' }],
                })
              }
            }
          }
        }
        idx = buf.indexOf('\n')
      }
    })
  })

  return {
    tasks,
    async start() {
      await new Promise((resolveListen) => server.listen(socketPath, resolveListen))
    },
    async stop() {
      for (const s of sockets) s.destroy()
      await new Promise((resolveClose) => server.close(resolveClose))
    },
  }
}

function createStdioRpcClient(child) {
  let buf = ''
  let nextId = 1
  const pending = new Map()
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    buf += chunk
    let idx = buf.indexOf('\n')
    while (idx !== -1) {
      const line = buf.slice(0, idx).trim()
      buf = buf.slice(idx + 1)
      if (line) {
        const msg = JSON.parse(line)
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve: res, reject: rej } = pending.get(msg.id)
          pending.delete(msg.id)
          if (msg.error) rej(new Error(msg.error.message))
          else res(msg.result)
        }
      }
      idx = buf.indexOf('\n')
    }
  })

  return {
    request(method, params = {}) {
      const id = nextId++
      return new Promise((resolveReq, rejectReq) => {
        pending.set(id, { resolve: resolveReq, reject: rejectReq })
        child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
        )
      })
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    },
  }
}

test('static plugin manifests are valid JSON and reference existing files', async () => {
  const pluginJson = JSON.parse(
    await readFile(join(PLUGIN_ROOT, 'plugin.json'), 'utf8'),
  )
  assert.equal(pluginJson.name, 'dsh-subagents')
  assert.ok(existsSync(join(PLUGIN_ROOT, pluginJson.logo)))

  const mcpJson = JSON.parse(
    await readFile(join(PLUGIN_ROOT, 'mcp_config.json'), 'utf8'),
  )
  assert.ok(mcpJson.mcpServers?.dsh)
  assert.equal(mcpJson.mcpServers.dsh.tools?.list_models?.eager, true)
  assert.ok(existsSync(join(PLUGIN_ROOT, 'mcp', 'server.mjs')))

  const hooksJson = JSON.parse(
    await readFile(join(PLUGIN_ROOT, 'hooks.json'), 'utf8'),
  )
  assert.ok(hooksJson['dsh-subagents-tracker']?.PreToolUse?.length)
  assert.ok(hooksJson['dsh-subagents-tracker']?.PostToolUse?.length)
  assert.ok(existsSync(join(PLUGIN_ROOT, 'hooks', 'track-task.mjs')))
  assert.equal(hooksJson['no-async-shell-guard']?.enabled, true)
  assert.equal(
    hooksJson['no-async-shell-guard']?.PreToolUse?.[0]?.matcher,
    '^run_command$|^schedule$',
  )
  assert.equal(
    hooksJson['no-async-shell-guard']?.PreToolUse?.[0]?.hooks?.[0]?.command,
    'node ./hooks/no-async-shell-guard.mjs',
  )
  assert.equal(
    hooksJson['no-async-shell-guard']?.PreToolUse?.[0]?.hooks?.[0]?.timeout,
    5,
  )
  assert.ok(existsSync(join(PLUGIN_ROOT, 'hooks', 'no-async-shell-guard.mjs')))

  const sidecarJson = JSON.parse(
    await readFile(
      join(PLUGIN_ROOT, 'sidecars', 'subagents_panel', 'sidecar.json'),
      'utf8',
    ),
  )
  assert.equal(sidecarJson.has_web_ui, true)
  assert.equal(
    sidecarJson.ui_config?.views?.[0]?.entrypoint,
    'SIDECAR_UI_ENTRYPOINT_AUX_PANE',
  )
  assert.ok(
    existsSync(join(PLUGIN_ROOT, 'sidecars', 'subagents_panel', 'main.mjs')),
  )
  assert.ok(
    existsSync(join(PLUGIN_ROOT, 'sidecars', 'subagents_panel', 'index.html')),
  )

  const widgetCode = await readFile(
    join(PLUGIN_ROOT, 'sidecars', 'subagents_panel', 'overview-widget.js'),
    'utf8',
  )
  assert.doesNotThrow(() => new Function(widgetCode.replaceAll('__VERSION__', '"1.2.0"')))
  assert.match(widgetCode, /5 \* var\(--dsh-ov-row-h\)/)
  assert.match(widgetCode, /overflow-y:\s*auto/)
  assert.match(widgetCode, /dsh-subagents-overview/)
  assert.match(widgetCode, /data-dsh-model-scope/)

  const readmeZh = await readFile(resolve('README.md'), 'utf8')
  const readmeEn = await readFile(resolve('README_EN.md'), 'utf8')
  assert.doesNotMatch(readmeZh, /\/Users\/qdd/)
  assert.doesNotMatch(readmeEn, /\/Users\/qdd/)
  assert.match(readmeZh, /README_EN\.md/)
  assert.match(readmeEn, /README\.md/)

  const rulesMd = await readFile(join(PLUGIN_ROOT, 'rules', 'AGENTS.md'), 'utf8')
  assert.match(rulesMd, /run_command/)
  assert.match(rulesMd, /schedule/)
  assert.match(rulesMd, /mcp_agy-fast_fast_run_checks/)
  assert.match(rulesMd, /wait_task/)
  assert.match(rulesMd, /run_agent/)
  assert.match(rulesMd, /invoke_subagent/)
  assert.match(rulesMd, /browser/)
  assert.match(rulesMd, /image-generator/)

  const skillMd = await readFile(
    join(PLUGIN_ROOT, 'skills', 'dsh-subagents', 'SKILL.md'),
    'utf8',
  )
  assert.match(skillMd, /Prefer `dsh-subagents`/)
  assert.match(skillMd, /browser/)
  assert.match(skillMd, /image-generator/)
})

test('MCP wrapper proxies DSH tools, persists prompts/state, and handles offline socket gracefully', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const socketPath = join(dir, 'mcp.sock')
  const host = createMockDshHost(socketPath)
  await host.start()
  t.after(() => host.stop())

  const serverProc = spawn(
    process.execPath,
    [
      join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
      `--data-dir=${dataDir}`,
      `--socket=${socketPath}`,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  t.after(() => serverProc.kill('SIGTERM'))

  const rpc = createStdioRpcClient(serverProc)
  const initRes = await rpc.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  })
  assert.equal(initRes.serverInfo.name, 'dsh-subagents')
  rpc.notify('notifications/initialized', {})

  const listed = await rpc.request('tools/list')
  assert.deepEqual(
    listed.tools.map((tool) => tool.name).sort(),
    [
      'cancel_task',
      'get_task',
      'get_task_events',
      'list_models',
      'list_tasks',
      'run_agent',
      'wait_task',
    ],
  )

  const catalog=await rpc.request('tools/call',{name:'list_models',arguments:{}});const model=catalog.structuredContent.models[0].model
  const submitRes = await rpc.request('tools/call', {
    name: 'run_agent',
    arguments: { model, prompt: '解释游标分页' },
  })
  assert.ok(!submitRes.isError)
  const { taskId, status } = submitRes.structuredContent
  assert.equal(status, 'queued')

  assert.equal(host.tasks.get(taskId).model,model)
  // Simulate upstream completion
  const row = host.tasks.get(taskId)
  row.status = 'succeeded'
  row.startedAt = new Date().toISOString()
  row.endedAt = new Date().toISOString()
  row.result = '游标分页通过上一页最后一条记录的标识获取下一页。'
  row.events.push(
    { seq: 2, at: row.startedAt, type: 'status', status: 'running' },
    { seq: 3, at: row.startedAt, type: 'progress', step: 1, message: 'Model step started' },
    { seq: 4, at: row.endedAt, type: 'status', status: 'succeeded' },
  )

  const getRes = await rpc.request('tools/call', {
    name: 'get_task',
    arguments: { taskId },
  })
  assert.equal(getRes.structuredContent.status, 'succeeded')
  assert.equal(
    getRes.structuredContent.result,
    '游标分页通过上一页最后一条记录的标识获取下一页。',
  )

  const evtRes = await rpc.request('tools/call', {
    name: 'get_task_events',
    arguments: { taskId, cursor: 0, limit: 50 },
  })
  assert.equal(evtRes.structuredContent.events.length, 4)
  assert.equal(evtRes.structuredContent.nextCursor, 4)

  const listAll = await rpc.request('tools/call', {
    name: 'list_tasks',
    arguments: { scope: 'all' },
  })
  assert.equal(listAll.structuredContent.tasks.length, 1)
  assert.equal(listAll.structuredContent.tasks[0].prompt, '解释游标分页')

  // Offline socket returns clean isError tool result instead of crashing
  await host.stop()
  const offlineRes = await rpc.request('tools/call', {
    name: 'run_agent',
    arguments: { role: 'coder', prompt: 'test offline' },
  })
  assert.equal(offlineRes.isError, true)
  assert.match(offlineRes.content[0].text, /Cannot connect to DSH/i)
})

test('PostToolUse hook binds tasks to conversations via transcript, payload fallback, and taskId args', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const store = new PluginTaskStore(dataDir)

  const idTranscript = randomBytes(32).toString('base64url')
  const idPayloadA = randomBytes(32).toString('base64url')
  const idPayloadB = randomBytes(32).toString('base64url')
  const idByGet = randomBytes(32).toString('base64url')

  store.recordSubmitted({ taskId: idTranscript, role: 'coder', prompt: 'task one' })
  store.recordSubmitted({ taskId: idPayloadA, role: 'coder', prompt: 'same prompt' })
  store.recordSubmitted({ taskId: idPayloadB, role: 'coder', prompt: 'same prompt' })
  store.recordSubmitted({ taskId: idByGet, role: 'researcher', prompt: 'task four' })
  store.close()

  const transcriptPath = join(dir, 'transcript.jsonl')
  await writeFile(
    transcriptPath,
    JSON.stringify({
      step_index: 5,
      type: 'GENERIC',
      content: JSON.stringify({ taskId: idTranscript, status: 'queued' }),
    }) + '\n',
  )

  const runHook = (payload) => {
    const res = spawnSync(
      process.execPath,
      [join(PLUGIN_ROOT, 'hooks', 'track-task.mjs')],
      {
        input: JSON.stringify(payload),
        env: { ...process.env, DSH_SUBAGENTS_DATA_DIR: dataDir },
        encoding: 'utf8',
      },
    )
    assert.equal(res.status, 0)
    assert.equal(res.stdout, '{}')
  }

  // 1. Transcript extraction
  runHook({
    conversationId: 'conv-1',
    stepIdx: 4,
    transcriptPath,
    workspacePaths: ['/tmp/ws1'],
    toolCall: {
      id: 'tc-1',
      name: 'mcp_dsh-subagents_dsh_run_agent',
      args: { role: 'coder', prompt: 'task one' },
    },
  })

  // 2. Payload FIFO fallback across two sessions
  runHook({
    conversationId: 'conv-1',
    toolCall: {
      id: 'tc-2',
      name: 'mcp_dsh-subagents_dsh_run_agent',
      args: { role: 'coder', prompt: 'same prompt' },
    },
  })
  runHook({
    conversationId: 'conv-2',
    toolCall: {
      id: 'tc-3',
      name: 'mcp_dsh-subagents_dsh_run_agent',
      args: { role: 'coder', prompt: 'same prompt' },
    },
  })

  // 3. Direct taskId arg on get_task
  runHook({
    conversationId: 'conv-2',
    toolCall: {
      id: 'tc-4',
      name: 'mcp_dsh-subagents_dsh_get_task',
      args: { taskId: idByGet },
    },
  })

  // 4. Unrelated tool call is ignored cleanly
  runHook({
    conversationId: 'conv-1',
    toolCall: { id: 'tc-5', name: 'read_file', args: { Path: '/tmp/a' } },
  })

  const verifyStore = new PluginTaskStore(dataDir)
  t.after(() => verifyStore.close())
  const conv1Tasks = verifyStore.listTasks({ conversationId: 'conv-1', scope: 'session' })
  const conv2Tasks = verifyStore.listTasks({ conversationId: 'conv-2', scope: 'session' })

  assert.deepEqual(
    conv1Tasks.map((x) => x.taskId).sort(),
    [idTranscript, idPayloadA].sort(),
  )
  assert.deepEqual(
    conv2Tasks.map((x) => x.taskId).sort(),
    [idPayloadB, idByGet].sort(),
  )
})

test('sidecar panel service syncs live DSH state, isolates sessions, supports etag and cancel', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const socketPath = join(dir, 'mcp.sock')
  const host = createMockDshHost(socketPath)
  await host.start()
  t.after(() => host.stop())

  const client = new DshMcpClient(socketPath)
  t.after(() => client.close())
  const store = new PluginTaskStore(dataDir)
  t.after(() => store.close())

  const subA = (await client.callTool('run_agent', { role: 'coder', prompt: '任务 A' })).structuredContent.taskId
  const subB = (await client.callTool('run_agent', { role: 'reviewer', prompt: '任务 B' })).structuredContent.taskId
  store.recordSubmitted({ taskId: subA, role: 'coder', prompt: '任务 A', conversationId: 'session-A' })
  store.recordSubmitted({ taskId: subB, role: 'reviewer', prompt: '任务 B', conversationId: 'session-B' })

  // Progress subA in mock DSH host
  const taskA = host.tasks.get(subA)
  taskA.status = 'running'
  taskA.startedAt = new Date().toISOString()
  taskA.events.push(
    { seq: 2, at: taskA.startedAt, type: 'status', status: 'running' },
    { seq: 3, at: taskA.startedAt, type: 'tool', phase: 'started', name: 'read_file' },
    { seq: 4, at: taskA.startedAt, type: 'tool', phase: 'finished', name: 'read_file', message: 'Tool completed' },
  )

  const service = createPanelService({ store, client })
  const snapA = await service.getSnapshot({ conversationId: 'session-A', scope: 'session' })
  assert.equal(snapA.hostOnline, true)
  assert.equal(snapA.counts.session, 1)
  assert.equal(snapA.counts.all, 2)
  assert.equal(snapA.tasks.length, 1)
  assert.equal(snapA.tasks[0].taskId, subA)
  assert.equal(snapA.selectedTask.status, 'running')
  assert.equal(snapA.selectedTask.toolCount, 1)
  assert.equal(snapA.selectedTask.events.length, 4)

  // ETag shortcut returns unchanged when state didn't mutate
  const snapCached = await service.getSnapshot({
    conversationId: 'session-A',
    scope: 'session',
    etag: snapA.etag,
  })
  assert.equal(snapCached.unchanged, true)

  // Cancel task A via service
  const cancelRes = await service.cancelTask(subA)
  assert.equal(cancelRes.ok, true)
  assert.equal(cancelRes.task.status, 'cancelled')
  assert.equal(cancelRes.task.events.at(-1).status, 'cancelled')
})

function encodeWsText(text) {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function decodeWsFrames(buf, onText) {
  let offset = 0
  while (offset + 2 <= buf.length) {
    const b1 = buf[offset]
    const b2 = buf[offset + 1]
    const opcode = b1 & 0x0f
    const masked = (b2 & 0x80) !== 0
    let len = b2 & 0x7f
    let pos = offset + 2
    if (len === 126) {
      if (pos + 2 > buf.length) break
      len = buf.readUInt16BE(pos)
      pos += 2
    } else if (len === 127) {
      if (pos + 8 > buf.length) break
      len = Number(buf.readBigUInt64BE(pos))
      pos += 8
    }
    const maskBytes = masked ? 4 : 0
    if (pos + maskBytes + len > buf.length) break
    let data = buf.subarray(pos + maskBytes, pos + maskBytes + len)
    if (masked) {
      const mask = buf.subarray(pos, pos + 4)
      const unmasked = Buffer.allocUnsafe(len)
      for (let i = 0; i < len; i++) unmasked[i] = data[i] ^ mask[i % 4]
      data = unmasked
    }
    offset = pos + maskBytes + len
    if (opcode === 0x01) onText(data.toString('utf8'))
  }
  return buf.subarray(offset)
}

test('Overview CDP bridge injects widget, handles tasks.snapshot & tasks.cancel, and disposes cleanly', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const socketPath = join(dir, 'mcp.sock')
  const host = createMockDshHost(socketPath)
  await host.start()
  t.after(() => host.stop())

  const client = new DshMcpClient(socketPath)
  t.after(() => client.close())
  const store = new PluginTaskStore(dataDir)
  t.after(() => store.close())

  const subId = (
    await client.callTool('run_agent', { role: 'coder', prompt: '概览展示测试' })
  ).structuredContent.taskId
  store.recordSubmitted({
    taskId: subId,
    role: 'coder',
    prompt: '概览展示测试',
    conversationId: 'conv-ov-1',
  })
  const service = createPanelService({ store, client })

  const cdpCalls = []
  const evalExprs = []
  let activeWsSocket = null

  const httpServer = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = httpServer.address().port
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify([
          {
            id: 'hub-page-1',
            type: 'page',
            title: 'Antigravity',
            url: 'https://127.0.0.1:443/c/conv-ov-1',
            webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/hub-page-1`,
          },
        ]),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  httpServer.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    const accept = createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    activeWsSocket = socket
    let wsBuf = Buffer.alloc(0)
    socket.on('data', (chunk) => {
      wsBuf = Buffer.concat([wsBuf, chunk])
      wsBuf = decodeWsFrames(wsBuf, (text) => {
        const msg = JSON.parse(text)
        cdpCalls.push(msg.method)
        if (msg.method === 'Page.getFrameTree') {
          socket.write(
            encodeWsText(
              JSON.stringify({
                id: msg.id,
                result: { frameTree: { frame: { id: 'main-frame' } } },
              }),
            ),
          )
        } else if (msg.method === 'Page.addScriptToEvaluateOnNewDocument') {
          socket.write(
            encodeWsText(
              JSON.stringify({ id: msg.id, result: { identifier: 'script-1' } }),
            ),
          )
        } else if (msg.method === 'Runtime.evaluate') {
          evalExprs.push(msg.params?.expression || '')
          socket.write(
            encodeWsText(
              JSON.stringify({ id: msg.id, result: { result: { value: true } } }),
            ),
          )
        } else {
          socket.write(encodeWsText(JSON.stringify({ id: msg.id, result: {} })))
        }
      })
    })
  })

  await new Promise((res) => httpServer.listen(0, '127.0.0.1', res))
  t.after(() => {
    activeWsSocket?.destroy()
    return new Promise((res) => httpServer.close(res))
  })

  const portFile = join(dir, 'DevToolsActivePort')
  await writeFile(portFile, `${httpServer.address().port}\n/devtools/browser/1\n`)

  const selectedCalls = []
  const bridge = startOverviewBridge({
    service,
    version: '1.1.0',
    portFile,
    pollMs: 60000,
    onSelectTask: (cid, tid) => selectedCalls.push([cid, tid]),
  })
  t.after(() => bridge.stop())
  await bridge.ready

  assert.ok(cdpCalls.includes('Runtime.enable'))
  assert.ok(cdpCalls.includes('Page.enable'))
  assert.ok(cdpCalls.includes('Runtime.addBinding'))
  assert.ok(cdpCalls.includes('Page.addScriptToEvaluateOnNewDocument'))
  assert.ok(evalExprs.some((e) => e.includes('__dshSubagentsOverview')))

  const health = await bridge.health()
  assert.equal(health.attachedCount, 1)

  // Simulate Hub main-frame default context and binding calls
  activeWsSocket.write(
    encodeWsText(
      JSON.stringify({
        method: 'Runtime.executionContextCreated',
        params: {
          context: {
            id: 42,
            origin: 'https://127.0.0.1:443',
            auxData: { isDefault: true, frameId: 'main-frame' },
          },
        },
      }),
    ),
  )

  const waitForReply = async (reqId) => {
    for (let i = 0; i < 50; i++) {
      const hit = evalExprs.find((e) =>
        e.startsWith(`globalThis.__dshSubagentsOverviewReply?.(${reqId},`),
      )
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 20))
    }
    throw new Error(`Missing reply for ${reqId}`)
  }

  activeWsSocket.write(
    encodeWsText(
      JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__dshSubagentsHost',
          executionContextId: 42,
          payload: JSON.stringify({
            id: 101,
            method: 'tasks.snapshot',
            conversationId: 'conv-ov-1',
            force: true,
          }),
        },
      }),
    ),
  )
  const snapReply = await waitForReply(101)
  assert.match(snapReply, /"session":1/)
  assert.match(snapReply, /概览展示测试/)

  activeWsSocket.write(
    encodeWsText(
      JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__dshSubagentsHost',
          executionContextId: 42,
          payload: JSON.stringify({
            id: 102,
            method: 'tasks.select',
            conversationId: 'conv-ov-1',
            taskId: subId,
          }),
        },
      }),
    ),
  )
  await waitForReply(102)
  assert.deepEqual(selectedCalls, [['conv-ov-1', subId]])

  activeWsSocket.write(
    encodeWsText(
      JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__dshSubagentsHost',
          executionContextId: 42,
          payload: JSON.stringify({
            id: 103,
            method: 'tasks.cancel',
            taskId: subId,
          }),
        },
      }),
    ),
  )
  const cancelReply = await waitForReply(103)
  assert.match(cancelReply, /"status":"cancelled"/)

  activeWsSocket.write(
    encodeWsText(
      JSON.stringify({
        method: 'Runtime.bindingCalled',
        params: {
          name: '__dshSubagentsHost',
          executionContextId: 42,
          payload: JSON.stringify({
            id: 104,
            method: 'models.set',
            scope: 'session',
            conversationId: 'conv-ov-1',
            model: 'fixture/pro-model',
            role: 'reviewer',
          }),
        },
      }),
    ),
  )
  const modelReply = await waitForReply(104)
  assert.match(modelReply, /"effectiveSource":"session"/)
  assert.match(modelReply, /"model":"fixture\/pro-model"/)

  await bridge.stop()
  assert.ok(cdpCalls.includes('Page.removeScriptToEvaluateOnNewDocument'))
  assert.ok(evalExprs.some((e) => e.includes('dispose?.()')))
})

test('global and session model preferences override run_agent routing in role and native modes', async (t) => {
  // 1. Role mode: session preference overrides global preference; other sessions inherit global
  {
    const dir = await makeTempDir(t)
    const dataDir = join(dir, 'data')
    const socketPath = join(dir, 'mcp.sock')
    const host = createMockDshHost(socketPath, {
      routing: 'role',
      models: [
        { model: 'fixture/role-model', roles: ['coder'] },
        { model: 'fixture/pro-model', roles: ['reviewer'] },
      ],
    })
    await host.start()
    t.after(() => host.stop())

    const client = new DshMcpClient(socketPath)
    t.after(() => client.close())
    const store = new PluginTaskStore(dataDir)
    t.after(() => store.close())
    const service = createPanelService({ store, client })

    const setGlobal = await service.setModelPreference({
      scope: 'global',
      model: 'fixture/role-model',
      role: 'coder',
    })
    assert.equal(setGlobal.ok, true)
    assert.equal(setGlobal.modelConfig.effectiveSource, 'global')

    const setSess = await service.setModelPreference({
      scope: 'session',
      conversationId: 'conv-pref-A',
      model: 'fixture/pro-model',
      role: 'reviewer',
    })
    assert.equal(setSess.ok, true)
    assert.equal(setSess.modelConfig.effectiveSource, 'session')

    const serverProc = spawn(
      process.execPath,
      [
        join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
        `--data-dir=${dataDir}`,
        `--socket=${socketPath}`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    t.after(() => serverProc.kill('SIGTERM'))
    const rpc = createStdioRpcClient(serverProc)
    await rpc.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    })
    rpc.notify('notifications/initialized', {})

    const runPreHook = (conversationId, prompt) => {
      const res = spawnSync(
        process.execPath,
        [join(PLUGIN_ROOT, 'hooks', 'track-task.mjs')],
        {
          input: JSON.stringify({
            hookEventName: 'PreToolUse',
            conversationId,
            toolCall: {
              id: 'pre-1',
              name: 'mcp_dsh-subagents_dsh_run_agent',
              args: { role: 'coder', prompt },
            },
          }),
          env: { ...process.env, DSH_SUBAGENTS_DATA_DIR: dataDir },
          encoding: 'utf8',
        },
      )
      assert.equal(res.status, 0)
      assert.equal(res.stdout, '{"decision":"allow"}')
    }

    runPreHook('conv-pref-A', 'prompt for A')
    const resA = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'prompt for A' },
    })
    assert.ok(!resA.isError)
    assert.equal(host.tasks.get(resA.structuredContent.taskId).role, 'reviewer')
    assert.equal(
      host.tasks.get(resA.structuredContent.taskId).model,
      'fixture/pro-model',
    )

    runPreHook('conv-pref-B', 'prompt for B')
    const resB = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { prompt: 'prompt for B' },
    })
    assert.ok(!resB.isError)
    assert.equal(host.tasks.get(resB.structuredContent.taskId).role, 'coder')
    assert.equal(
      host.tasks.get(resB.structuredContent.taskId).model,
      'fixture/role-model',
    )

    // Verify both were bound to their respective conversations right away
    assert.equal(
      store.listTasks({ conversationId: 'conv-pref-A', scope: 'session' })[0].model,
      'fixture/pro-model',
    )
    assert.equal(
      store.listTasks({ conversationId: 'conv-pref-B', scope: 'session' })[0].model,
      'fixture/role-model',
    )
  }

  // 2. Native mode: sidebar preference with role='' omits role even if caller sent one
  {
    const dir = await makeTempDir(t)
    const dataDir = join(dir, 'data')
    const socketPath = join(dir, 'mcp.sock')
    const host = createMockDshHost(socketPath, {
      routing: 'native',
      models: [{ model: 'fixture/native-fast', roles: [] }],
    })
    await host.start()
    t.after(() => host.stop())

    const client = new DshMcpClient(socketPath)
    t.after(() => client.close())
    const store = new PluginTaskStore(dataDir)
    t.after(() => store.close())
    const service = createPanelService({ store, client })

    const before = await service.getSnapshot({
      conversationId: 'conv-native',
      scope: 'session',
      force: true,
    })
    await service.setModelPreference({
      scope: 'global',
      model: 'fixture/native-fast',
      role: '',
    })
    const after = await service.getSnapshot({
      conversationId: 'conv-native',
      scope: 'session',
      etag: before.etag,
    })
    assert.notEqual(after.unchanged, true)
    assert.equal(after.modelConfig.routing, 'native')
    assert.equal(after.modelConfig.effective.model, 'fixture/native-fast')

    const serverProc = spawn(
      process.execPath,
      [
        join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
        `--data-dir=${dataDir}`,
        `--socket=${socketPath}`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    t.after(() => serverProc.kill('SIGTERM'))
    const rpc = createStdioRpcClient(serverProc)
    await rpc.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    })
    rpc.notify('notifications/initialized', {})

    const res = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'native prompt' },
    })
    assert.ok(!res.isError, JSON.stringify(res))
    assert.equal(
      host.tasks.get(res.structuredContent.taskId).model,
      'fixture/native-fast',
    )
    assert.equal(host.tasks.get(res.structuredContent.taskId).role, null)
  }
})

test('PreToolUse automatically forwards active workspace cwd, honors explicit cwd, and falls back for legacy hosts', async (t) => {
  // 1. Auto-forwarding payload.cwd & explicit args.cwd override
  {
    const dir = await makeTempDir(t)
    const dataDir = join(dir, 'data')
    const socketPath = join(dir, 'mcp.sock')
    const host = createMockDshHost(socketPath)
    await host.start()
    t.after(() => host.stop())

    const serverProc = spawn(
      process.execPath,
      [
        join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
        `--data-dir=${dataDir}`,
        `--socket=${socketPath}`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    t.after(() => serverProc.kill('SIGTERM'))
    const rpc = createStdioRpcClient(serverProc)
    await rpc.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    })
    rpc.notify('notifications/initialized', {})

    const preHookRes = spawnSync(
      process.execPath,
      [join(PLUGIN_ROOT, 'hooks', 'track-task.mjs')],
      {
        input: JSON.stringify({
          hookEventName: 'PreToolUse',
          conversationId: 'conv-cwd-1',
          cwd: '/tmp/projects/mchero',
          workspacePaths: ['/tmp/projects/other'],
          toolCall: {
            id: 'tc-cwd-1',
            name: 'mcp_dsh-subagents_dsh_run_agent',
            args: { role: 'coder', prompt: 'edit mchero' },
          },
        }),
        env: { ...process.env, DSH_SUBAGENTS_DATA_DIR: dataDir },
        encoding: 'utf8',
      },
    )
    assert.equal(preHookRes.status, 0)
    assert.equal(preHookRes.stdout, '{"decision":"allow"}')

    const autoRes = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'edit mchero' },
    })
    assert.ok(!autoRes.isError)
    assert.equal(
      host.tasks.get(autoRes.structuredContent.taskId).cwd,
      '/tmp/projects/mchero',
    )

    const explicitRes = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: {
        role: 'coder',
        cwd: '/tmp/projects/custom',
        prompt: 'edit custom',
      },
    })
    assert.ok(!explicitRes.isError)
    assert.equal(
      host.tasks.get(explicitRes.structuredContent.taskId).cwd,
      '/tmp/projects/custom',
    )

    const verifyStore = new PluginTaskStore(dataDir)
    t.after(() => verifyStore.close())
    assert.equal(
      verifyStore.getTask(autoRes.structuredContent.taskId).workspacePath,
      '/tmp/projects/mchero',
    )
  }

  // 2. Legacy host rejecting cwd retries cleanly without auto-injected cwd
  {
    const dir = await makeTempDir(t)
    const dataDir = join(dir, 'data')
    const socketPath = join(dir, 'mcp.sock')
    const host = createMockDshHost(socketPath, { rejectCwd: true })
    await host.start()
    t.after(() => host.stop())

    const serverProc = spawn(
      process.execPath,
      [
        join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
        `--data-dir=${dataDir}`,
        `--socket=${socketPath}`,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    t.after(() => serverProc.kill('SIGTERM'))
    const rpc = createStdioRpcClient(serverProc)
    await rpc.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0' },
    })
    rpc.notify('notifications/initialized', {})

    const store = new PluginTaskStore(dataDir)
    store.recordPendingRun({
      prompt: 'legacy task',
      conversationId: 'conv-legacy',
      workspacePath: '/tmp/projects/mchero',
    })
    store.close()

    const res = await rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'legacy task' },
    })
    assert.ok(!res.isError, JSON.stringify(res))
    assert.equal(host.tasks.get(res.structuredContent.taskId).cwd, null)
  }
})

test('MCP wrapper forwards resumeTaskId & onBusy, preserves thread lineage, and skips autoCwd/global override', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const socketPath = join(dir, 'mcp.sock')
  const host = createMockDshHost(socketPath)
  await host.start()
  t.after(() => host.stop())

  const serverProc = spawn(
    process.execPath,
    [
      join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
      `--data-dir=${dataDir}`,
      `--socket=${socketPath}`,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  t.after(() => serverProc.kill('SIGTERM'))
  const rpc = createStdioRpcClient(serverProc)
  await rpc.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  })
  rpc.notify('notifications/initialized', {})

  // Reject onBusy without resumeTaskId at wrapper boundary
  const badBusy = await rpc.request('tools/call', {
    name: 'run_agent',
    arguments: { prompt: 'bad', onBusy: 'interrupt' },
  })
  assert.equal(badBusy.isError, true)
  assert.match(badBusy.content[0].text, /onBusy requires resumeTaskId/i)

  // Submit turn 1 in /tmp/projects/alpha under conv-resume
  const store = new PluginTaskStore(dataDir)
  store.recordPendingRun({
    prompt: 'first turn',
    conversationId: 'conv-resume',
    workspacePath: '/tmp/projects/alpha',
  })
  store.close()

  const turn1 = await rpc.request('tools/call', {
    name: 'run_agent',
    arguments: { role: 'coder', prompt: 'first turn' },
  })
  assert.ok(!turn1.isError, JSON.stringify(turn1))
  const t1Id = turn1.structuredContent.taskId

  // Change global preference and active workspace before turn 2
  const prefStore = new PluginTaskStore(dataDir)
  prefStore.setModelPreference('__global__', {
    role: 'reviewer',
    model: 'fixture/pro-model',
  })
  prefStore.recordPendingRun({
    prompt: 'second turn interrupt',
    conversationId: 'conv-resume',
    workspacePath: '/tmp/projects/beta',
  })
  prefStore.close()

  const turn2 = await rpc.request('tools/call', {
    name: 'run_agent',
    arguments: {
      resumeTaskId: t1Id,
      onBusy: 'interrupt',
      prompt: 'second turn interrupt',
    },
  })
  assert.ok(!turn2.isError, JSON.stringify(turn2))
  const t2Id = turn2.structuredContent.taskId
  assert.equal(turn2.structuredContent.turn, 2)
  assert.equal(turn2.structuredContent.resumedFromTaskId, t1Id)

  // Upstream host received resumeTaskId + onBusy, inherited original role/model/cwd (not global pref or beta cwd)
  const upstreamT2 = host.tasks.get(t2Id)
  assert.equal(upstreamT2.resumeTaskId, t1Id)
  assert.equal(upstreamT2.onBusy, 'interrupt')
  assert.equal(upstreamT2.role, 'coder')
  assert.equal(upstreamT2.model, 'fixture/role-model')
  assert.equal(upstreamT2.cwd, '/tmp/projects/alpha')

  // Local plugin store tracks thread lineage and inherits workspace/conversation
  const verifyStore = new PluginTaskStore(dataDir)
  t.after(() => verifyStore.close())
  const localT2 = verifyStore.getTask(t2Id)
  assert.equal(localT2.resumedFromTaskId, t1Id)
  assert.equal(localT2.rootTaskId, t1Id)
  assert.equal(localT2.turnNumber, 2)
  assert.equal(localT2.conversationId, 'conv-resume')
  assert.equal(localT2.workspacePath, '/tmp/projects/alpha')

  // Hook transcript extraction must not mistake resumeTaskId/resumedFromTaskId for taskId
  const { extractTaskIdFromTranscript } = await import(
    '../antigravity-plugin/hooks/track-task.mjs'
  )
  const transcriptFile = join(dir, 'transcript.jsonl')
  await writeFile(
    transcriptFile,
    JSON.stringify({
      step_index: 2,
      text: `{"resumeTaskId":"${t1Id}","resumedFromTaskId":"${t1Id}","taskId":"${t2Id}","status":"queued"}`,
    }) + '\n',
  )
  assert.equal(extractTaskIdFromTranscript(transcriptFile, 2), t2Id)
})

test('Tasks scheduler enforces per-session queue & interrupt semantics with unit runtime', async (t) => {
  const { TaskStore } = await import('../src/store.js')
  const { Tasks } = await import('../src/tasks.js')
  const dir = await makeTempDir(t)
  const store = new TaskStore(join(dir, 'tasks.sqlite'))
  const executions = []
  const gates = new Map()

  const runtime = {
    async select(role, model) {
      return {
        role: role ?? 'coder',
        route: {
          provider: 'fixture',
          model: (model ?? 'fixture/role-model').replace(/^fixture\//, ''),
        },
      }
    },
    async resolveCwd(requested) {
      return requested ?? dir
    },
    async execute(job, signal, emit, onSessionReady) {
      executions.push({
        prompt: job.prompt,
        sessionId: job.sessionId,
        resume: job.resume,
      })
      if (!job.resume) onSessionReady?.()
      if (job.prompt.startsWith('wait-')) {
        const d = Promise.withResolvers()
        gates.set(job.prompt, d)
        const onAbort = () => d.reject(new Error('aborted'))
        signal.addEventListener('abort', onAbort, { once: true })
        try {
          await d.promise
        } finally {
          signal.removeEventListener('abort', onAbort)
          gates.delete(job.prompt)
        }
      }
      return `ok:${job.prompt}:resume=${job.resume}`
    },
  }

  const tasks = new Tasks(store, runtime, 2)
  t.after(() => tasks.close())

  const waitForGate = async (prompt) => {
    for (let i = 0; i < 100; i++) {
      if (gates.has(prompt)) return gates.get(prompt)
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(`gate ${prompt} never opened`)
  }
  const waitDone = async (taskId) => {
    for (let i = 0; i < 100; i++) {
      const s = store.get(taskId)
      if (!['queued', 'running'].includes(s.status)) return s
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(`task ${taskId} never settled`)
  }

  // Start slow turn 1 on session A
  const t1 = await tasks.run({ role: 'coder', prompt: 'wait-1' })
  const gate1 = await waitForGate('wait-1')

  // Queue turn 2 on session A; meanwhile independent session B runs immediately on slot 2
  const t2 = await tasks.run({
    resumeTaskId: t1.taskId,
    onBusy: 'queue',
    prompt: 'after-1',
  })
  const other = await tasks.run({ role: 'coder', prompt: 'parallel-b' })
  assert.equal((await waitDone(other.taskId)).status, 'succeeded')
  assert.equal(store.get(t2.taskId).status, 'queued')

  // Release turn 1 -> turn 2 resumes same session
  gate1.resolve()
  assert.equal((await waitDone(t1.taskId)).status, 'succeeded')
  const t2Done = await waitDone(t2.taskId)
  assert.equal(t2Done.status, 'succeeded')
  assert.equal(t2Done.result, 'ok:after-1:resume=true')

  // Start slow turn 3, queue turn 4, then interrupt with turn 5
  const t3 = await tasks.run({ resumeTaskId: t2.taskId, prompt: 'wait-3' })
  await waitForGate('wait-3')
  const t4 = await tasks.run({
    resumeTaskId: t3.taskId,
    onBusy: 'queue',
    prompt: 'cancelled-queue',
  })
  const t5 = await tasks.run({
    resumeTaskId: t3.taskId,
    onBusy: 'interrupt',
    prompt: 'interrupt-winner',
  })

  assert.equal((await waitDone(t4.taskId)).status, 'cancelled')
  assert.equal((await waitDone(t3.taskId)).status, 'cancelled')
  const t5Done = await waitDone(t5.taskId)
  assert.equal(t5Done.status, 'succeeded')
  assert.equal(t5Done.result, 'ok:interrupt-winner:resume=true')

  // All resumed turns shared the exact same DSH sessionId
  const sessionA = executions.find((e) => e.prompt === 'wait-1').sessionId
  assert.equal(executions.find((e) => e.prompt === 'after-1').sessionId, sessionA)
  assert.equal(
    executions.find((e) => e.prompt === 'interrupt-winner').sessionId,
    sessionA,
  )
})

test('MCP wrapper wait_task supports parallel batch mode=any/all, does not block concurrent RPCs, and falls back on legacy hosts', async (t) => {
  const dir = await makeTempDir(t)
  const dataDir = join(dir, 'data')
  const socketPath = join(dir, 'mcp.sock')
  const host = createMockDshHost(socketPath)
  await host.start()
  t.after(() => host.stop())

  const serverProc = spawn(
    process.execPath,
    [
      join(PLUGIN_ROOT, 'mcp', 'server.mjs'),
      `--data-dir=${dataDir}`,
      `--socket=${socketPath}`,
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  )
  t.after(() => serverProc.kill('SIGTERM'))
  const rpc = createStdioRpcClient(serverProc)
  await rpc.request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0' },
  })
  rpc.notify('notifications/initialized', {})

  // Submit two tasks in parallel (mock host does not implement wait_task -> tests legacy fallback + non-blocking RPC)
  const [r1, r2] = await Promise.all([
    rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'batch-1' },
    }),
    rpc.request('tools/call', {
      name: 'run_agent',
      arguments: { role: 'coder', prompt: 'batch-2' },
    }),
  ])
  const id1 = r1.structuredContent.taskId
  const id2 = r2.structuredContent.taskId

  // Start wait_task(mode="any") while both are queued
  const waitAnyPromise = rpc.request('tools/call', {
    name: 'wait_task',
    arguments: { taskIds: [id1, id2], mode: 'any', timeoutSec: 5 },
  })

  // Concurrent ping must NOT be blocked while wait_task is in flight
  const pingRes = await rpc.request('ping', {})
  assert.deepEqual(pingRes, {})

  // Complete task 2 early -> wait_task(mode="any") returns immediately with task 2 result & id1 pending
  const row2 = host.tasks.get(id2)
  row2.status = 'succeeded'
  row2.result = 'early-answer-2'
  row2.endedAt = new Date().toISOString()

  const anyRes = await waitAnyPromise
  assert.ok(!anyRes.isError, JSON.stringify(anyRes))
  assert.equal(anyRes.structuredContent.allDone, false)
  assert.deepEqual(anyRes.structuredContent.completedTaskIds, [id2])
  assert.deepEqual(anyRes.structuredContent.pendingTaskIds, [id1])
  assert.equal(anyRes.structuredContent.completed[0].result, 'early-answer-2')

  // Complete task 1 -> wait_task(mode="all") collects final result and persists into PluginTaskStore
  const row1 = host.tasks.get(id1)
  row1.status = 'succeeded'
  row1.result = 'final-answer-1'
  row1.endedAt = new Date().toISOString()

  const allRes = await rpc.request('tools/call', {
    name: 'wait_task',
    arguments: { taskIds: [id1, id2], mode: 'all', timeoutSec: 5 },
  })
  assert.ok(!allRes.isError, JSON.stringify(allRes))
  assert.equal(allRes.structuredContent.allDone, true)
  assert.equal(allRes.structuredContent.timedOut, false)
  assert.deepEqual(allRes.structuredContent.completedTaskIds, [id1, id2])

  const verifyStore = new PluginTaskStore(dataDir)
  t.after(() => verifyStore.close())
  assert.equal(verifyStore.getTask(id1).result, 'final-answer-1')
  assert.equal(verifyStore.getTask(id2).result, 'early-answer-2')
})

test('no-async-shell-guard PreToolUse hook blocks run_command and schedule, allows other tools, and fails open on bad input', () => {
  const runGuard = (stdinPayload, envOverrides = {}) => {
    const input =
      typeof stdinPayload === 'string'
        ? stdinPayload
        : JSON.stringify(stdinPayload)
    const res = spawnSync(
      process.execPath,
      ['./hooks/no-async-shell-guard.mjs'],
      {
        cwd: PLUGIN_ROOT,
        input,
        encoding: 'utf8',
        env: {
          ...process.env,
          DSH_SUBAGENTS_ALLOW_DAEMON_RUN_COMMAND: '',
          DSH_SUBAGENTS_ALLOW_CRON_SCHEDULE: '',
          ...envOverrides,
        },
      },
    )
    assert.equal(res.status, 0, `unexpected exit ${res.status}: ${res.stderr}`)
    const parsed = JSON.parse(res.stdout)
    return { parsed, stderr: res.stderr }
  }

  const basePayload = {
    hookEventName: 'PreToolUse',
    conversationId: 'conv-guard-1',
    cwd: '/tmp/workspace',
  }

  // 1. run_command variants (normal, WaitMsBeforeAsync, IsDaemon, mixed case) -> all denied by default
  for (const toolCall of [
    {
      id: 'tc-1',
      name: 'run_command',
      args: { CommandLine: 'git status' },
    },
    {
      id: 'tc-2',
      name: 'run_command',
      args: { CommandLine: 'npm test', WaitMsBeforeAsync: 5000 },
    },
    {
      id: 'tc-3',
      name: 'run_command',
      args: { CommandLine: 'npm run dev', IsDaemon: true },
    },
    {
      id: 'tc-4',
      name: 'RUN_COMMAND',
      args: { CommandLine: 'echo hi' },
    },
  ]) {
    const { parsed, stderr } = runGuard({ ...basePayload, toolCall })
    assert.equal(stderr, '')
    assert.equal(parsed.decision, 'deny')
    assert.match(parsed.reason, /mcp_agy-fast_fast_run_checks/)
    assert.match(parsed.reason, /run_agent/)
    assert.match(parsed.reason, /wait_task/)
    assert.match(parsed.reason, /120/)
  }

  // 2. schedule variants (DurationSeconds, CronExpression, mixed case) -> all denied by default
  for (const toolCall of [
    {
      id: 'tc-5',
      name: 'schedule',
      args: { DurationSeconds: 60, Prompt: 'check build' },
    },
    {
      id: 'tc-6',
      name: 'schedule',
      args: { CronExpression: '*/5 * * * *', Prompt: 'poll status' },
    },
    {
      id: 'tc-7',
      name: 'Schedule',
      args: { DurationSeconds: 10, Prompt: 'wait' },
    },
  ]) {
    const { parsed, stderr } = runGuard({ ...basePayload, toolCall })
    assert.equal(stderr, '')
    assert.equal(parsed.decision, 'deny')
    assert.match(parsed.reason, /wait_task/)
    assert.match(parsed.reason, /120/)
  }

  // 3. Non-target tools -> allowed
  for (const toolCall of [
    { id: 'tc-8', name: 'read_file', args: { Path: '/tmp/a.txt' } },
    {
      id: 'tc-9',
      name: 'mcp_agy-fast_fast_run_checks',
      args: { commands: [{ command: 'git status' }] },
    },
    { id: 'tc-10', name: 'wait_task', args: { taskId: 'abc' } },
  ]) {
    const { parsed, stderr } = runGuard({ ...basePayload, toolCall })
    assert.equal(stderr, '')
    assert.deepEqual(parsed, { decision: 'allow' })
  }

  // 4. Malformed JSON / empty input -> safely fails open with valid stdout JSON
  const emptyRes = runGuard('')
  assert.deepEqual(emptyRes.parsed, { decision: 'allow' })

  const badJsonRes = runGuard('{not-valid-json')
  assert.deepEqual(badJsonRes.parsed, { decision: 'allow' })
  assert.match(badJsonRes.stderr, /no-async-shell-guard/)

  // 5. Optional opt-in env escape hatches (strictly off by default)
  const allowDaemonRes = runGuard(
    {
      ...basePayload,
      toolCall: {
        id: 'tc-11',
        name: 'run_command',
        args: { CommandLine: 'npm run dev', IsDaemon: true },
      },
    },
    { DSH_SUBAGENTS_ALLOW_DAEMON_RUN_COMMAND: 'true' },
  )
  assert.deepEqual(allowDaemonRes.parsed, { decision: 'allow' })

  const nonDaemonStillDenied = runGuard(
    {
      ...basePayload,
      toolCall: {
        id: 'tc-12',
        name: 'run_command',
        args: { CommandLine: 'npm test', IsDaemon: false },
      },
    },
    { DSH_SUBAGENTS_ALLOW_DAEMON_RUN_COMMAND: 'true' },
  )
  assert.equal(nonDaemonStillDenied.parsed.decision, 'deny')

  const allowCronRes = runGuard(
    {
      ...basePayload,
      toolCall: {
        id: 'tc-13',
        name: 'schedule',
        args: { CronExpression: '*/5 * * * *', Prompt: 'periodic' },
      },
    },
    { DSH_SUBAGENTS_ALLOW_CRON_SCHEDULE: '1' },
  )
  assert.deepEqual(allowCronRes.parsed, { decision: 'allow' })

  const timerStillDenied = runGuard(
    {
      ...basePayload,
      toolCall: {
        id: 'tc-14',
        name: 'schedule',
        args: {
          CronExpression: '*/5 * * * *',
          DurationSeconds: 30,
          Prompt: 'mixed',
        },
      },
    },
    { DSH_SUBAGENTS_ALLOW_CRON_SCHEDULE: '1' },
  )
  assert.equal(timerStillDenied.parsed.decision, 'deny')
})
