import { DshMcpClient } from '../shared/dsh-client.mjs'
import {
  GLOBAL_PREF_SCOPE,
  isTerminalStatus,
  PluginTaskStore,
  resolveDataDir,
  resolveSocketPath,
} from '../shared/store.mjs'

function parseCliArgs(argv) {
  let dataDir
  let socketPath
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--data-dir=')) {
      dataDir = arg.slice('--data-dir='.length)
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = argv[++i]
    } else if (arg.startsWith('--socket=')) {
      socketPath = arg.slice('--socket='.length)
    } else if (arg === '--socket' && argv[i + 1]) {
      socketPath = argv[++i]
    }
  }
  return {
    dataDir: resolveDataDir(dataDir),
    socketPath: resolveSocketPath(socketPath),
  }
}

const TOOLS = [
  {
    name: 'list_models',
    description: 'List selectable DSH provider/model IDs and roles.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'run_agent',
    description:
      'Preferred subagent dispatcher: submit independent coding, research, analysis, or review work using a role or a model from list_models, automatically forwarding the active workspace cwd (or explicit cwd). Pass resumeTaskId to continue an existing subagent session with its prior context, and onBusy ("queue" or "interrupt", default "queue") to either wait for or interrupt a currently running turn on that subagent. Returns taskId immediately.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        role: { type: 'string', minLength: 1 },
        model: { type: 'string', minLength: 1 },
        cwd: { type: 'string', minLength: 1 },
        resumeTaskId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        onBusy: { type: 'string', enum: ['queue', 'interrupt'] },
        prompt: { type: 'string', minLength: 1 },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task',
    description: 'Read task status, timestamps, and its final result or error.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        taskId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_task_events',
    description:
      'Read subagent step and tool execution events after the exclusive cursor. Reuse nextCursor when polling.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        taskId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        cursor: { type: 'integer', minimum: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 200 },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'wait_task',
    description:
      'Wait for one task (taskId) or a parallel batch of tasks (taskIds) to finish without repetitive polling. Use mode="all" (default) to collect the whole batch in one call, or mode="any" to return as soon as any task completes so you can parse early results while the rest keep running (check completed and pendingTaskIds). Defaults to timeoutSec=120 (max 150).',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        taskId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
        taskIds: {
          type: 'array',
          items: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
          minItems: 1,
          maxItems: 20,
        },
        mode: { type: 'string', enum: ['all', 'any'] },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 150 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'cancel_task',
    description:
      'Request cancellation of a queued or running DSH subagent task. Poll get_task until terminal.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        taskId: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      },
      required: ['taskId'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description:
      'List DSH subagent tasks recorded for the current conversation or across all conversations.',
    inputSchema: {
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['all', 'session'] },
        conversationId: { type: 'string' },
        status: {
          type: 'string',
          enum: ['queued', 'running', 'succeeded', 'failed', 'cancelled'],
        },
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
  },
]

function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function sendResult(id, result) {
  writeMessage({ jsonrpc: '2.0', id, result })
}

function sendError(id, code, message) {
  writeMessage({ jsonrpc: '2.0', id, error: { code, message } })
}

function toolError(text) {
  return {
    isError: true,
    content: [{ type: 'text', text }],
  }
}

function formatUpstreamResult(res) {
  const out = {
    content:
      Array.isArray(res.content) && res.content.length > 0
        ? res.content
        : [
            {
              type: 'text',
              text:
                res.text ||
                (res.structuredContent
                  ? JSON.stringify(res.structuredContent)
                  : ''),
            },
          ],
  }
  if (res.structuredContent !== undefined) {
    out.structuredContent = res.structuredContent
  }
  if (res.isError) out.isError = true
  return out
}

const { dataDir, socketPath } = parseCliArgs(process.argv.slice(2))
const store = new PluginTaskStore(dataDir)
const client = new DshMcpClient(socketPath)

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'list_models': {
      const res = await client.callTool(name, args)
      if (!res.isError && res.structuredContent) {
        const globalPref = store.getModelPreference(GLOBAL_PREF_SCOPE)
        const enriched = {
          ...res.structuredContent,
          ...(globalPref ? { preferences: { global: globalPref } } : {}),
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(enriched) }],
          structuredContent: enriched,
        }
      }
      return formatUpstreamResult(res)
    }

    case 'run_agent': {
      if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
        return toolError('Invalid arguments: non-empty prompt is required')
      }
      const resumeTaskId =
        typeof args.resumeTaskId === 'string' && args.resumeTaskId.trim()
          ? args.resumeTaskId.trim()
          : ''
      if (resumeTaskId && !/^[A-Za-z0-9_-]{43}$/.test(resumeTaskId)) {
        return toolError('Invalid arguments: resumeTaskId must be a valid taskId')
      }
      const onBusy =
        typeof args.onBusy === 'string' && args.onBusy.trim()
          ? args.onBusy.trim()
          : ''
      if (onBusy && onBusy !== 'queue' && onBusy !== 'interrupt') {
        return toolError('Invalid arguments: onBusy must be "queue" or "interrupt"')
      }
      if (onBusy && !resumeTaskId) {
        return toolError('Invalid arguments: onBusy requires resumeTaskId')
      }

      const pending = store.consumePendingRun(args.prompt)
      const parentTask = resumeTaskId ? store.getTask(resumeTaskId) : null
      const sessionPref = pending?.conversationId
        ? store.getModelPreference(pending.conversationId)
        : null
      const globalPref = store.getModelPreference(GLOBAL_PREF_SCOPE)
      const effectivePref = resumeTaskId ? null : sessionPref || globalPref

      const explicitCwd =
        typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : ''
      const autoCwd =
        !resumeTaskId && !explicitCwd && pending?.workspacePath
          ? pending.workspacePath
          : ''
      const effectiveCwd = explicitCwd || autoCwd

      const baseArgs = effectivePref?.model
        ? {
            prompt: args.prompt,
            model: effectivePref.model,
            ...(effectivePref.role ? { role: effectivePref.role } : {}),
          }
        : {
            prompt: args.prompt,
            ...(args.role ? { role: args.role } : {}),
            ...(args.model ? { model: args.model } : {}),
            ...(resumeTaskId ? { resumeTaskId } : {}),
            ...(onBusy ? { onBusy } : {}),
          }

      let forwardArgs = {
        ...baseArgs,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      }

      let res = await client.callTool('run_agent', forwardArgs)
      if (
        res.isError &&
        autoCwd &&
        !explicitCwd &&
        !resumeTaskId &&
        /Invalid tool arguments/i.test(res.text || '')
      ) {
        forwardArgs = baseArgs
        res = await client.callTool('run_agent', forwardArgs)
      }

      if (res.isError && effectivePref?.model) {
        const label = effectivePref.role
          ? `${effectivePref.role} · ${effectivePref.model}`
          : effectivePref.model
        return toolError(
          `[sidebar model=${label}] ${res.text || 'Task submission failed'}`,
        )
      }
      if (!res.isError && res.structuredContent?.taskId) {
        try {
          const turnNumber =
            Number(res.structuredContent.turn) ||
            (parentTask ? (parentTask.turnNumber || 1) + 1 : 1)
          store.recordSubmitted({
            taskId: res.structuredContent.taskId,
            role: forwardArgs.role ?? parentTask?.role ?? '',
            model: forwardArgs.model ?? parentTask?.model ?? '',
            prompt: args.prompt,
            status: res.structuredContent.status ?? 'queued',
            conversationId:
              pending?.conversationId || parentTask?.conversationId || null,
            toolCallId: pending?.toolCallId || null,
            workspacePath:
              forwardArgs.cwd ||
              parentTask?.workspacePath ||
              pending?.workspacePath ||
              null,
            resumedFromTaskId: resumeTaskId || null,
            rootTaskId: resumeTaskId
              ? parentTask?.rootTaskId || resumeTaskId
              : res.structuredContent.taskId,
            turnNumber,
          })
        } catch (err) {
          console.error('[dsh-subagents-mcp] failed to persist run_agent:', err.message)
        }
      }
      return formatUpstreamResult(res)
    }

    case 'get_task': {
      const res = await client.callTool('get_task', args)
      if (!res.isError && res.structuredContent?.taskId) {
        try {
          store.upsertTaskState(res.structuredContent)
        } catch (err) {
          console.error('[dsh-subagents-mcp] failed to persist get_task:', err.message)
        }
      }
      return formatUpstreamResult(res)
    }

    case 'get_task_events': {
      const res = await client.callTool('get_task_events', args)
      if (!res.isError && res.structuredContent && args.taskId) {
        try {
          store.appendEvents(
            args.taskId,
            res.structuredContent.events,
            res.structuredContent.nextCursor,
          )
        } catch (err) {
          console.error('[dsh-subagents-mcp] failed to persist events:', err.message)
        }
      }
      return formatUpstreamResult(res)
    }

    case 'wait_task': {
      const hasSingle = typeof args.taskId === 'string' && args.taskId.trim()
      const hasBatch = Array.isArray(args.taskIds) && args.taskIds.length > 0
      if (Boolean(hasSingle) === Boolean(hasBatch)) {
        return toolError('Invalid arguments: specify either taskId or taskIds')
      }
      const mode =
        args.mode === undefined
          ? 'all'
          : args.mode === 'all' || args.mode === 'any'
            ? args.mode
            : null
      if (!mode) {
        return toolError('Invalid arguments: mode must be "all" or "any"')
      }
      const timeoutSec =
        args.timeoutSec === undefined ? 120 : Number(args.timeoutSec)
      if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 150) {
        return toolError(
          'Invalid arguments: timeoutSec must be an integer between 1 and 150',
        )
      }

      const forwardArgs = {
        ...(hasSingle ? { taskId: args.taskId.trim() } : { taskIds: args.taskIds }),
        mode,
        timeoutSec,
      }

      let res = await client.callTool(
        'wait_task',
        forwardArgs,
        (timeoutSec + 15) * 1000,
      )

      // Graceful fallback for older DSH hosts that do not expose wait_task yet.
      if (res.isError && /Unknown tool/i.test(res.text || '')) {
        const ids = hasSingle
          ? [args.taskId.trim()]
          : [...new Set(args.taskIds)]
        const deadline = Date.now() + timeoutSec * 1000
        let rows = []
        let satisfied = false
        while (true) {
          rows = []
          for (const tid of ids) {
            const r = await client.callTool('get_task', { taskId: tid }, 5000)
            if (r.isError || !r.structuredContent?.taskId) {
              return formatUpstreamResult(r)
            }
            rows.push(r.structuredContent)
          }
          satisfied =
            mode === 'any'
              ? rows.some((t) => isTerminalStatus(t.status))
              : rows.every((t) => isTerminalStatus(t.status))
          if (satisfied || Date.now() >= deadline) break
          await new Promise((r) =>
            setTimeout(r, Math.min(500, Math.max(50, deadline - Date.now()))),
          )
        }
        const timedOut = !satisfied
        let payload
        if (hasSingle) {
          payload = { ...rows[0], timedOut }
        } else {
          const completed = rows.filter((t) => isTerminalStatus(t.status))
          const pending = rows.filter((t) => !isTerminalStatus(t.status))
          payload = {
            tasks: rows,
            completed,
            pending,
            completedTaskIds: completed.map((t) => t.taskId),
            pendingTaskIds: pending.map((t) => t.taskId),
            allDone: pending.length === 0,
            timedOut,
          }
        }
        res = {
          isError: false,
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      }

      if (!res.isError && res.structuredContent) {
        try {
          if (res.structuredContent.taskId) {
            store.upsertTaskState(res.structuredContent)
          } else if (Array.isArray(res.structuredContent.tasks)) {
            for (const item of res.structuredContent.tasks) {
              if (item?.taskId) store.upsertTaskState(item)
            }
          }
        } catch (err) {
          console.error('[dsh-subagents-mcp] failed to persist wait_task:', err.message)
        }
      }
      return formatUpstreamResult(res)
    }

    case 'cancel_task': {
      const res = await client.callTool('cancel_task', args)
      if (!res.isError && res.structuredContent?.taskId) {
        try {
          store.upsertTaskState(res.structuredContent)
        } catch (err) {
          console.error('[dsh-subagents-mcp] failed to persist cancel_task:', err.message)
        }
      }
      return formatUpstreamResult(res)
    }

    case 'list_tasks': {
      const scope =
        args.scope === 'session' || args.conversationId ? 'session' : 'all'
      const conversationId =
        typeof args.conversationId === 'string' ? args.conversationId.trim() : ''
      const status = typeof args.status === 'string' ? args.status : ''
      const limit = Number.isInteger(args.limit) ? args.limit : 50

      // Best-effort refresh of active tasks in scope when DSH host is online.
      try {
        const candidates = store.getTasksNeedingSync({
          conversationId,
          scope,
          limit: 10,
        })
        for (const item of candidates) {
          if (isTerminalStatus(item.status)) continue
          const res = await client.callTool(
            'get_task',
            { taskId: item.taskId },
            3000,
          )
          if (!res.isError && res.structuredContent?.taskId) {
            store.upsertTaskState(res.structuredContent)
          }
        }
      } catch {
        // Offline DSH host is tolerated for list_tasks.
      }

      const tasks = store.listTasks({
        conversationId,
        scope,
        status,
        limit,
      })
      const payload = { tasks }
      return {
        content: [{ type: 'text', text: JSON.stringify(payload) }],
        structuredContent: payload,
      }
    }

    default:
      return toolError(`Unknown tool: ${name}`)
  }
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return
  const hasId = msg.id !== undefined && msg.id !== null

  if (!hasId) {
    // Notification (e.g., notifications/initialized, notifications/cancelled)
    return
  }

  try {
    switch (msg.method) {
      case 'initialize': {
        const protocolVersion =
          typeof msg.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : '2025-03-26'
        sendResult(msg.id, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'dsh-subagents', version: '1.2.1' },
        })
        return
      }

      case 'ping': {
        sendResult(msg.id, {})
        return
      }

      case 'tools/list': {
        sendResult(msg.id, { tools: TOOLS })
        return
      }

      case 'tools/call': {
        const toolName = msg.params?.name
        const toolArgs = msg.params?.arguments ?? {}
        try {
          const result = await handleToolCall(toolName, toolArgs)
          sendResult(msg.id, result)
        } catch (err) {
          sendResult(
            msg.id,
            toolError(
              err?.message ||
                `Cannot connect to DSH task host (${socketPath}). Please ensure DSH Desktop is running.`,
            ),
          )
        }
        return
      }

      default:
        sendError(msg.id, -32601, `Method not found: ${msg.method}`)
    }
  } catch (err) {
    sendError(msg.id, -32603, err?.message || 'Internal MCP server error')
  }
}

let stdinBuffer = ''
const inFlight = new Set()

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  stdinBuffer += chunk
  let idx = stdinBuffer.indexOf('\n')
  while (idx !== -1) {
    const line = stdinBuffer.slice(0, idx).replace(/\r$/, '').trim()
    stdinBuffer = stdinBuffer.slice(idx + 1)
    if (line) {
      let parsed
      try {
        parsed = JSON.parse(line)
      } catch {
        sendError(null, -32700, 'Parse error')
        idx = stdinBuffer.indexOf('\n')
        continue
      }
      const p = handleMessage(parsed)
        .catch((err) => {
          console.error('[dsh-subagents-mcp] dispatch error:', err.message)
        })
        .finally(() => {
          inFlight.delete(p)
        })
      inFlight.add(p)
    }
    idx = stdinBuffer.indexOf('\n')
  }
})

function shutdown() {
  client.close()
  try {
    store.close()
  } catch {
    // Ignore close errors.
  }
  process.exit(0)
}

process.stdin.on('end', () => {
  Promise.allSettled([...inFlight]).finally(shutdown)
})
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
