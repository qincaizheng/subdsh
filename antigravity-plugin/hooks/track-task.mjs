import { openSync, readSync, closeSync, statSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PluginTaskStore, resolveDataDir } from '../shared/store.mjs'

const TASK_ID_RE = /^[A-Za-z0-9_-]{43}$/
const TASK_ID_IN_TEXT_RE = /(?<![A-Za-z0-9_])(?:\\?")?taskId(?:\\?")?\s*:\s*\\?"([A-Za-z0-9_-]{43})\\?"/g

function parseMaybeJson(val) {
  if (typeof val !== 'string') return val
  try {
    return JSON.parse(val)
  } catch {
    return val
  }
}

export function detectDshTool(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null
  let rawName = String(toolCall.name || '').trim()
  let args = parseMaybeJson(toolCall.args)
  if (!args || typeof args !== 'object') args = {}

  // Support generic mcp_tool wrapper if the host emits one.
  if (rawName === 'mcp_tool' || rawName.endsWith(':mcp_tool')) {
    const serverName = String(
      args.ServerName || args.serverName || args.server || '',
    ).toLowerCase()
    const nestedName = String(
      args.ToolName || args.toolName || args.name || '',
    ).trim()
    if (!nestedName) return null
    if (serverName && !serverName.includes('dsh')) return null
    rawName = nestedName
    const nestedArgs = parseMaybeJson(
      args.Arguments ?? args.arguments ?? args.args,
    )
    if (nestedArgs && typeof nestedArgs === 'object') {
      args = nestedArgs
    }
  }

  const lower = rawName.toLowerCase()
  const known = ['run_agent', 'wait_task', 'get_task', 'get_task_events', 'cancel_task']
  let matchedTool = null
  for (const candidate of known) {
    if (lower === candidate) {
      matchedTool = candidate
      break
    }
    if (
      (lower.endsWith(`_${candidate}`) ||
        lower.endsWith(`:${candidate}`) ||
        lower.endsWith(`/${candidate}`)) &&
      lower.includes('dsh')
    ) {
      matchedTool = candidate
      break
    }
  }
  if (!matchedTool) return null
  return { tool: matchedTool, args }
}

function readTail(filePath, maxBytes = 131072) {
  if (!filePath || !existsSync(filePath)) return ''
  const stat = statSync(filePath)
  if (stat.size <= 0) return ''
  const start = Math.max(0, stat.size - maxBytes)
  const len = stat.size - start
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(len)
    const bytesRead = readSync(fd, buf, 0, len, start)
    return buf.toString('utf8', 0, bytesRead)
  } finally {
    closeSync(fd)
  }
}

export function extractTaskIdFromTranscript(transcriptPath, stepIdx) {
  if (!transcriptPath) return null
  const candidates = [
    join(dirname(transcriptPath), 'transcript_full.jsonl'),
    transcriptPath,
  ]
  for (const filePath of candidates) {
    let tail = ''
    try {
      tail = readTail(filePath)
    } catch {
      continue
    }
    if (!tail) continue
    const lines = tail.split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line || !line.includes('taskId')) continue
      try {
        const entry = JSON.parse(line)
        if (
          typeof stepIdx === 'number' &&
          typeof entry.step_index === 'number' &&
          entry.step_index < stepIdx
        ) {
          continue
        }
      } catch {
        // Tail slice may start mid-line on the first chunk; fall through to regex scan.
      }
      TASK_ID_IN_TEXT_RE.lastIndex = 0
      let match
      let lastId = null
      while ((match = TASK_ID_IN_TEXT_RE.exec(line)) !== null) {
        if (TASK_ID_RE.test(match[1])) {
          lastId = match[1]
        }
      }
      if (lastId) return lastId
    }
  }
  return null
}

export function processHookPayload(payload, dataDir = resolveDataDir()) {
  if (!payload || typeof payload !== 'object') return { bound: false }

  const hookEventName = String(payload.hookEventName || '').trim()
  const conversationId = String(payload.conversationId || '').trim()
  const detected = detectDshTool(payload.toolCall)

  const toolCallId = payload.toolCall?.id
    ? String(payload.toolCall.id)
    : null
  const workspacePath =
    (typeof payload.cwd === 'string' && payload.cwd.trim()) ||
    (Array.isArray(payload.workspacePaths)
      ? payload.workspacePaths[0] || null
      : null)

  if (hookEventName === 'PreToolUse') {
    if (
      detected?.tool === 'run_agent' &&
      conversationId &&
      typeof detected.args.prompt === 'string' &&
      detected.args.prompt.trim()
    ) {
      const store = new PluginTaskStore(dataDir)
      try {
        store.recordPendingRun({
          prompt: detected.args.prompt,
          conversationId,
          toolCallId,
          workspacePath,
        })
        return { bound: true, via: 'pending' }
      } finally {
        store.close()
      }
    }
    return { bound: false }
  }

  if (payload.error || !conversationId || !detected) return { bound: false }

  const store = new PluginTaskStore(dataDir)
  try {
    if (detected.tool === 'run_agent') {
      const fromTranscript = extractTaskIdFromTranscript(
        payload.transcriptPath,
        payload.stepIdx,
      )
      if (fromTranscript) {
        const ok = store.bindConversationByTaskId(
          fromTranscript,
          conversationId,
          toolCallId,
          workspacePath,
        )
        if (ok) return { bound: true, taskId: fromTranscript, via: 'transcript' }
      }
      const role = String(detected.args.role ?? detected.args.model ?? '(default)')
      const prompt = String(detected.args.prompt || '')
      if (role && prompt) {
        const matchedTaskId = store.bindConversationByPayload(
          role,
          prompt,
          conversationId,
          toolCallId,
          workspacePath,
        )
        if (matchedTaskId) {
          return { bound: true, taskId: matchedTaskId, via: 'payload' }
        }
      }
      if (prompt) {
        const matchedByPrompt = store.bindConversationByPrompt(
          prompt,
          conversationId,
          toolCallId,
          workspacePath,
        )
        if (matchedByPrompt) {
          return { bound: true, taskId: matchedByPrompt, via: 'prompt' }
        }
      }
      return { bound: false }
    }

    if (detected.tool === 'wait_task' && Array.isArray(detected.args.taskIds)) {
      let boundAny = false
      let firstBound = null
      for (const rawId of detected.args.taskIds) {
        const tid = String(rawId || '').trim()
        if (TASK_ID_RE.test(tid)) {
          const ok = store.bindConversationByTaskId(
            tid,
            conversationId,
            toolCallId,
            workspacePath,
          )
          if (ok) {
            boundAny = true
            if (!firstBound) firstBound = tid
          }
        }
      }
      return { bound: boundAny, taskId: firstBound, via: 'arg' }
    }

    const argTaskId = String(detected.args.taskId || '').trim()
    if (TASK_ID_RE.test(argTaskId)) {
      const ok = store.bindConversationByTaskId(
        argTaskId,
        conversationId,
        toolCallId,
        workspacePath,
      )
      return { bound: ok, taskId: argTaskId, via: 'arg' }
    }

    return { bound: false }
  } finally {
    store.close()
  }
}

async function readAllStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const isDirectRun =
  process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'))

if (isDirectRun) {
  let hookEvent = ''
  try {
    const raw = await readAllStdin()
    if (raw.trim()) {
      const payload = JSON.parse(raw)
      hookEvent = String(payload?.hookEventName || '').trim()
      processHookPayload(payload)
    }
  } catch (err) {
    console.error('[dsh-subagents-hook] error:', err?.message || err)
  }
  process.stdout.write(
    hookEvent === 'PreToolUse' ? '{"decision":"allow"}' : '{}',
  )
}
