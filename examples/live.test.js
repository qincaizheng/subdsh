// Opt-in: one real configured provider turn, using only the published MCP tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const { mcpServers } = JSON.parse(
  await readFile(new URL('../mcp-client.json', import.meta.url), 'utf8'),
)
test(
  'external MCP client reconnects to its live DSH task',
  { timeout: 180000 },
  async (t) => {
    const connect = async () => {
      const c = new Client({ name: 'dsh-task-example', version: '1' })
      await c.connect(new StdioClientTransport(mcpServers['dsh-tasks']))
      t.after(() => c.close())
      return c
    }
    const call = async (c, name, args) => {
      const r = await c.callTool({ name, arguments: args })
      assert.ok(!r.isError, JSON.stringify(r.content))
      return r.structuredContent
    }
    const first = await connect()
    const catalog = await call(first, 'list_models', {})
    const selection =
      catalog.models.find((m) => m.roles.includes('coder')) ?? catalog.models[0]
    assert.ok(selection, 'No selectable models')
    const { taskId } = await call(first, 'run_agent', {
      model: selection.model,
      ...(selection.roles.length > 1 ? { role: selection.roles[0] } : {}),
      prompt: '不使用工具。用一句中文解释什么是分页游标。',
    })
    let cursor = 0
    for (;;) {
      const page = await call(first, 'get_task_events', { taskId, cursor })
      cursor = page.nextCursor
      const task = await call(first, 'get_task', { taskId })
      assert.ok(
        ['running', 'queued'].includes(task.status),
        task.error ?? task.status,
      )
      if (page.events.some((e) => e.type === 'progress')) {
        console.log(
          'Observed execution before disconnect:',
          task.status,
          'cursor',
          cursor,
        )
        break
      }
      await delay(50, undefined, { signal: t.signal })
    }
    await first.close()
    const second = await connect()
    while (!t.signal.aborted) {
      const page = await call(second, 'get_task_events', { taskId, cursor })
      cursor = page.nextCursor
      for (const event of page.events) console.log(event)
      const task = await call(second, 'get_task', { taskId })
      if (task.status === 'succeeded') {
        assert.ok(task.result)
        console.log(task.result)
        return
      }
      assert.ok(
        ['running', 'queued'].includes(task.status),
        task.error ?? task.status,
      )
      await delay(250, undefined, { signal: t.signal })
    }
  },
)
