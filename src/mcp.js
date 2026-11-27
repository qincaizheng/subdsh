import { createServer } from 'node:net'
import { lstat, unlink } from 'node:fs/promises'
import { once } from 'node:events'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { PublicError } from './store.js'

const taskIdSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const id = { taskId: taskIdSchema }
const tools = new Map([
  [
    'list_models',
    [
      'List selectable provider/model IDs and their configured roles.',
      z.strictObject({}),
      (t) => t.runtime.listModels(),
    ],
  ],
  [
    'run_agent',
    [
      'Submit work using a configured role or a model ID from list_models, with optional workspace cwd. Pass resumeTaskId to continue an existing subagent session, and onBusy ("queue" or "interrupt", default "queue") to control behavior when that subagent is currently running.',
      z.strictObject({
        role: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        cwd: z.string().min(1).optional(),
        resumeTaskId: taskIdSchema.optional(),
        onBusy: z.enum(['queue', 'interrupt']).optional(),
        prompt: z
          .string()
          .min(1)
          .refine((s) => s.trim().length > 0),
      }),
      (t, a) => t.run(a),
    ],
  ],
  [
    'get_task',
    [
      'Read task timestamps and its result or error.',
      z.strictObject(id),
      (t, a) => t.store.get(a.taskId),
    ],
  ],
  [
    'get_task_events',
    [
      'Read events after the exclusive cursor. Reuse nextCursor when polling.',
      z.strictObject({
        ...id,
        cursor: z.int().nonnegative().optional(),
        limit: z.int().min(1).max(200).optional(),
      }),
      (t, a) => t.store.page(a.taskId, a.cursor ?? 0, a.limit ?? 50),
    ],
  ],
  [
    'wait_task',
    [
      'Wait for one task (taskId) or multiple tasks (taskIds) to reach a terminal status without polling. Returns the task result(s) immediately upon settlement, or current status with timedOut=true when timeoutSec elapses (default 120, max 150).',
      z
        .strictObject({
          taskId: taskIdSchema.optional(),
          taskIds: z.array(taskIdSchema).min(1).max(20).optional(),
          mode: z.enum(['all', 'any']).optional(),
          timeoutSec: z.int().min(1).max(150).optional(),
        })
        .refine((a) => Boolean(a.taskId) !== Boolean(a.taskIds), {
          message: 'Specify either taskId or taskIds',
        }),
      (t, a, signal) => t.wait(a, signal),
    ],
  ],
  [
    'cancel_task',
    [
      'Request actual cancellation. Poll get_task until terminal.',
      z.strictObject(id),
      (t, a) => t.cancel(a.taskId),
    ],
  ],
])
function connection(tasks, socket) {
  const connAbort = new AbortController()
  const server = new Server(
    { name: 'dsh-tasks', version: '1.2.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools, ([name, [description, schema]]) => ({
      name,
      description,
      inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }),
    })),
  }))
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const tool = tools.get(params.name)
      if (!tool) throw new PublicError('Unknown tool')
      const parsed = tool[1].safeParse(params.arguments)
      if (!parsed.success) throw new PublicError('Invalid tool arguments')
      const result = await tool[2](tasks, parsed.data, connAbort.signal)
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result,
      }
    } catch (err) {
      if (!(err instanceof PublicError))
        console.error('[task-mcp] tool request failed', err.name)
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text:
              err instanceof PublicError
                ? err.message
                : 'Task service error; check host configuration',
          },
        ],
      }
    }
  })
  socket.once('close', () => {
    connAbort.abort()
    server.close().catch((e) => console.error('[task-mcp] disconnect', e.name))
  })
  return server.connect(new StdioServerTransport(socket, socket))
}
export async function listen(path, tasks) {
  // Only called while holding the directory's exclusive DB lock, including recovery.
  const old = await lstat(path).catch((e) => {
    if (e.code === 'ENOENT') return null
    throw e
  })
  if (old) {
    if (!old.isSocket()) throw Error('Refusing to replace non-socket: ' + path)
    await unlink(path)
  }
  const sockets = new Set()
  const listener = createServer((socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', (e) => console.error('[task-mcp] socket error', e.code))
    connection(tasks, socket).catch((e) => {
      console.error('[task-mcp] connection failed', e.name)
      socket.destroy()
    })
  })
  const ready = once(listener, 'listening')
  listener.listen(path)
  await ready
  return async () => {
    const stopped = once(listener, 'close')
    listener.close()
    for (const s of sockets) s.destroy()
    await stopped
  }
}
