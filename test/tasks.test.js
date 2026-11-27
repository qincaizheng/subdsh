import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
async function directory(t) {
  const d = await mkdtemp('/tmp/dsh-task-')
  t.after(() => rm(d, { recursive: true, force: true }))
  return d
}
async function host(t, d, mode) {
  const child = fork(new URL('./host.js', import.meta.url), [d, mode], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  const seen = new Set()
  child.on('message', (m) => seen.add(m))
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill('SIGKILL')
    await exited
  }
  t.after(stop)
  const saw = async (m) => {
    for (let i = 0; i < 500; i++) {
      if (seen.has('invalid-owner'))
        throw Error('task agent is not an independent root')
      if (seen.has(m)) return
      if (child.exitCode !== null) throw Error('host exited ' + child.exitCode)
      await delay(10)
    }
    throw Error('missing host event ' + m)
  }
  await saw('ready')
  return { child, stop, saw }
}
async function client(t, d) {
  const c = new Client({ name: 'independent-client', version: '1' })
  await c.connect(
    new StdioClientTransport({
      command: 'node',
      args: [resolve('src/connect.js'), join(d, 'mcp.sock')],
    }),
  )
  t.after(() => c.close())
  return c
}
const raw = (c, name, args) => c.callTool({ name, arguments: args })
async function call(c, n, a) {
  const r = await raw(c, n, a)
  assert.ok(!r.isError, JSON.stringify(r.content))
  return r.structuredContent
}
async function terminal(c, id) {
  for (let i = 0; i < 300; i++) {
    const r = await call(c, 'get_task', { taskId: id })
    if (!['running', 'queued'].includes(r.status)) return r
    await delay(10)
  }
  throw Error('task never settled')
}
async function rejected(c, n, a) {
  let result
  try {
    result = await raw(c, n, a)
  } catch (e) {
    assert.match(e.message, /argument|param|valid/i)
    return
  }
  assert.ok(result.isError, JSON.stringify(result))
}

test('submit, poll, disconnect, resume by bearer credential and replay a real DSH turn', async (t) => {
  const d = await directory(t),
    h = await host(t, d, 'success'),
    a = await client(t, d)
  assert.deepEqual((await a.listTools()).tools.map((t) => t.name).sort(), [
    'cancel_task',
    'get_task',
    'get_task_events',
    'list_models',
    'run_agent',
    'wait_task',
  ])
  const catalog = await call(a, 'list_models', {})
  assert.deepEqual(
    catalog.models.map((m) => [m.model, m.roles]),
    [['fixture/role-model', ['coder']]],
  )
  await rejected(a, 'run_agent', {
    role: 'coder',
    model: 'fixture/native/model',
    prompt: 'go',
  })
  await rejected(a, 'run_agent', {
    model: 'fixture/native/model',
    prompt: 'go',
  })
  await rejected(a, 'run_agent', { role: 'unknown', prompt: 'go' })
  await rejected(a, 'run_agent', {
    role: 'coder',
    prompt: 'go',
    model: 'injected',
  })
  const { taskId, status } = await call(a, 'run_agent', {
    model: catalog.models[0].model,
    prompt: 'go',
  })
  assert.equal(status, 'queued')
  await h.saw('streaming')
  assert.equal((await call(a, 'get_task', { taskId })).status, 'running')
  const first = await call(a, 'get_task_events', { taskId, limit: 1 })
  assert.equal(first.events.length, 1)
  await a.close()
  const b = await client(t, d)
  const wrong = randomBytes(32).toString('base64url')
  for (const n of ['get_task', 'cancel_task', 'get_task_events'])
    await rejected(b, n, { taskId: wrong })
  const next = await call(b, 'get_task_events', {
    taskId,
    cursor: first.nextCursor,
  })
  assert.ok(next.events.some((e) => e.type === 'tool' && e.name === 'lookup'))
  assert.ok(
    next.events.some(
      (e) => e.type === 'tool' && e.phase === 'finished' && e.name === 'lookup',
    ),
  )
  assert.doesNotMatch(JSON.stringify(next), /private-tool|private-reasoning/)
  h.child.send('release')
  const done = await terminal(b, taskId)
  assert.equal(done.status, 'succeeded')
  assert.equal(done.result, '任务结果')
  assert.equal(done.role, 'coder')
  assert.ok(
    Date.parse(done.createdAt) <= Date.parse(done.startedAt) &&
      Date.parse(done.startedAt) <= Date.parse(done.endedAt),
  )
  assert.deepEqual(await call(b, 'cancel_task', { taskId }), done)
  const last = await call(b, 'get_task_events', {
    taskId,
    cursor: next.nextCursor,
  })
  const all = await call(b, 'get_task_events', { taskId })
  assert.deepEqual(
    [...first.events, ...next.events, ...last.events],
    all.events,
  )
  assert.deepEqual(
    await call(b, 'get_task_events', { taskId, cursor: last.nextCursor }),
    { events: [], nextCursor: last.nextCursor },
  )
})
test('without the role plugin dispatch uses only the host-advertised provider and model', async (t) => {
  const d = await directory(t)
  await host(t, d, 'native')
  const c = await client(t, d)
  const { models } = await call(c, 'list_models', {})
  const model = models.find((m) => m.model === 'fixture/native/model').model
  await rejected(c, 'run_agent', { model: 'fixture/unlisted', prompt: 'go' })
  await rejected(c, 'run_agent', { role: 'coder', prompt: 'go' })
  const { taskId } = await call(c, 'run_agent', { model, prompt: 'go' })
  const done = await terminal(c, taskId)
  assert.equal(done.result, 'native/model')
  assert.equal(done.model, model)
  assert.equal(done.role, null)
})
test('cancel reaches provider; repeated cancel, failure and hard restart preserve terminal truth', async (t) => {
  const d = await directory(t),
    h = await host(t, d, 'waiting'),
    a = await client(t, d),
    b = await client(t, d)
  const submit = async (c) =>
    (await call(c, 'run_agent', { role: 'coder', prompt: 'go' })).taskId
  const id = await submit(a)
  await h.saw('streaming')
  const queued = await submit(a)
  const neverStarted = await call(b, 'cancel_task', { taskId: queued })
  assert.equal(neverStarted.status, 'cancelled')
  assert.equal(neverStarted.startedAt, null)
  await call(b, 'cancel_task', { taskId: id })
  await h.saw('aborted')
  const cancelled = await terminal(b, id)
  assert.equal(cancelled.status, 'cancelled')
  assert.deepEqual(await call(a, 'cancel_task', { taskId: id }), cancelled)
  const orphan = await submit(a)
  while ((await call(a, 'get_task', { taskId: orphan })).status === 'queued')
    await delay(5)
  await h.stop()
  await host(t, d, 'failure')
  const c = await client(t, d)
  const interrupted = await terminal(c, orphan)
  assert.equal(interrupted.status, 'failed')
  assert.match(interrupted.error, /interrupt/i)
  assert.deepEqual(await call(c, 'get_task', { taskId: id }), cancelled)
  const failed = await terminal(c, await submit(c))
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /max-tokens/)
  assert.ok(
    (await call(c, 'get_task_events', { taskId: failed.taskId })).events.some(
      (e) => e.type === 'error',
    ),
  )
})

test('per-task cwd accepts existing absolute directories and rejects invalid paths', async (t) => {
  const d = await directory(t)
  const parentWs = await directory(t)
  const projectDir = join(parentWs, 'mchero')
  const missingDir = join(parentWs, 'missing')
  await mkdir(projectDir, { recursive: true })

  await host(t, d, 'native')
  const c = await client(t, d)
  const { models } = await call(c, 'list_models', {})
  const model = models.find((m) => m.model === 'fixture/native/model').model

  await rejected(c, 'run_agent', {
    model,
    cwd: 'relative/path',
    prompt: 'go',
  })
  await rejected(c, 'run_agent', {
    model,
    cwd: missingDir,
    prompt: 'go',
  })

  const { taskId } = await call(c, 'run_agent', {
    model,
    cwd: projectDir,
    prompt: 'go',
  })
  const done = await terminal(c, taskId)
  assert.equal(done.status, 'succeeded')
  assert.ok(done.cwd.endsWith('/mchero'))
})

test('resumeTaskId reuses persisted DSH session across turns, restarts, queue and interrupt', async (t) => {
  const d = await directory(t)
  const otherDir = await directory(t)
  const h = await host(t, d, 'resume')
  const c = await client(t, d)

  // Validation: onBusy without resumeTaskId and unknown resumeTaskId fail cleanly
  await rejected(c, 'run_agent', {
    role: 'coder',
    onBusy: 'interrupt',
    prompt: 'invalid',
  })
  await rejected(c, 'run_agent', {
    resumeTaskId: randomBytes(32).toString('base64url'),
    prompt: 'missing',
  })

  // 1. Turn 1 -> Turn 2 cold resume preserving full conversation history & inheriting role/model/cwd
  const t1 = await call(c, 'run_agent', { role: 'coder', prompt: 'turn-one' })
  assert.equal(t1.turn, 1)
  const r1 = await terminal(c, t1.taskId)
  assert.equal(r1.status, 'succeeded')
  assert.equal(r1.result, 'history=turn-one')

  // Reject mismatched cwd on resume
  await rejected(c, 'run_agent', {
    resumeTaskId: t1.taskId,
    cwd: otherDir,
    prompt: 'wrong-cwd',
  })

  const t2 = await call(c, 'run_agent', {
    resumeTaskId: t1.taskId,
    prompt: 'turn-two',
  })
  assert.equal(t2.turn, 2)
  assert.equal(t2.resumedFromTaskId, t1.taskId)
  const r2 = await terminal(c, t2.taskId)
  assert.equal(r2.status, 'succeeded')
  assert.equal(r2.turn, 2)
  assert.equal(r2.role, 'coder')
  assert.equal(r2.result, 'history=turn-one|turn-two')

  // 2. onBusy: 'queue' waits for active turn without blocking unrelated sessions
  const slowQ = await call(c, 'run_agent', {
    resumeTaskId: t2.taskId,
    prompt: 'slow-queue',
  })
  await h.saw('streaming:slow-queue')
  const queuedFollow = await call(c, 'run_agent', {
    resumeTaskId: slowQ.taskId,
    onBusy: 'queue',
    prompt: 'after-queue',
  })
  // Unrelated subagent runs immediately on slot 2 while session 1 is busy
  const otherTask = await call(c, 'run_agent', {
    role: 'coder',
    prompt: 'independent-work',
  })
  const otherDone = await terminal(c, otherTask.taskId)
  assert.equal(otherDone.status, 'succeeded')
  assert.equal(otherDone.result, 'history=independent-work')
  assert.equal(
    (await call(c, 'get_task', { taskId: queuedFollow.taskId })).status,
    'queued',
  )

  h.child.send('release')
  const slowQDone = await terminal(c, slowQ.taskId)
  assert.equal(slowQDone.status, 'succeeded')
  const queuedDone = await terminal(c, queuedFollow.taskId)
  assert.equal(queuedDone.status, 'succeeded')
  assert.equal(
    queuedDone.result,
    'history=turn-one|turn-two|slow-queue|after-queue',
  )

  // 3. onBusy: 'interrupt' cancels both queued and running turns on the same session and takes over
  const slowInt = await call(c, 'run_agent', {
    resumeTaskId: queuedFollow.taskId,
    prompt: 'slow-interrupt',
  })
  await h.saw('streaming:slow-interrupt')
  const doomedQueued = await call(c, 'run_agent', {
    resumeTaskId: slowInt.taskId,
    onBusy: 'queue',
    prompt: 'doomed-queued',
  })
  const interrupter = await call(c, 'run_agent', {
    resumeTaskId: slowInt.taskId,
    onBusy: 'interrupt',
    prompt: 'takeover',
  })
  await h.saw('aborted:slow-interrupt')
  const doomedState = await terminal(c, doomedQueued.taskId)
  assert.equal(doomedState.status, 'cancelled')
  const interruptedState = await terminal(c, slowInt.taskId)
  assert.equal(interruptedState.status, 'cancelled')
  const takeoverDone = await terminal(c, interrupter.taskId)
  assert.equal(takeoverDone.status, 'succeeded')
  assert.match(takeoverDone.result, /^history=turn-one\|turn-two\|.*takeover$/)

  // 4. Cold resume survives full DSH host restart
  await c.close()
  await h.stop()
  await host(t, d, 'resume')
  const c2 = await client(t, d)
  const afterRestart = await call(c2, 'run_agent', {
    resumeTaskId: interrupter.taskId,
    prompt: 'after-restart',
  })
  const afterRestartDone = await terminal(c2, afterRestart.taskId)
  assert.equal(afterRestartDone.status, 'succeeded')
  assert.match(
    afterRestartDone.result,
    /^history=turn-one\|turn-two\|.*takeover\|after-restart$/,
  )
})

test('wait_task supports single wait, parallel mode=any early results, mode=all barrier, and timeout snapshot', async (t) => {
  const d = await directory(t)
  const h = await host(t, d, 'resume')
  const c = await client(t, d)

  // Validation: must specify either taskId or taskIds, not both or neither
  await rejected(c, 'wait_task', {})
  const fast0 = await call(c, 'run_agent', { role: 'coder', prompt: 'solo-fast' })
  await rejected(c, 'wait_task', { taskId: fast0.taskId, taskIds: [fast0.taskId] })

  // 1. Single task wait settles without polling
  const solo = await call(c, 'wait_task', { taskId: fast0.taskId, timeoutSec: 10 })
  assert.equal(solo.status, 'succeeded')
  assert.equal(solo.timedOut, false)
  assert.equal(solo.result, 'history=solo-fast')

  // 2. Parallel fan-out: slow + fast -> mode="any" returns fast result immediately while slow keeps running
  const slow = await call(c, 'run_agent', { role: 'coder', prompt: 'slow-batch' })
  await h.saw('streaming:slow-batch')
  const fast = await call(c, 'run_agent', { role: 'coder', prompt: 'fast-batch' })

  const early = await call(c, 'wait_task', {
    taskIds: [slow.taskId, fast.taskId],
    mode: 'any',
    timeoutSec: 10,
  })
  assert.equal(early.timedOut, false)
  assert.equal(early.allDone, false)
  assert.deepEqual(early.completedTaskIds, [fast.taskId])
  assert.deepEqual(early.pendingTaskIds, [slow.taskId])
  assert.equal(early.completed[0].result, 'history=fast-batch')
  assert.equal(early.pending[0].status, 'running')

  // 3. mode="all" timeout returns partial completed + pending with lastEvent
  const partialTimeout = await call(c, 'wait_task', {
    taskIds: [slow.taskId, fast.taskId],
    mode: 'all',
    timeoutSec: 1,
  })
  assert.equal(partialTimeout.timedOut, true)
  assert.equal(partialTimeout.allDone, false)
  assert.deepEqual(partialTimeout.completedTaskIds, [fast.taskId])
  assert.deepEqual(partialTimeout.pendingTaskIds, [slow.taskId])
  assert.ok(partialTimeout.pending[0].lastEvent)

  // 4. Release slow task -> wait_task on remaining pendingTaskIds finishes cleanly
  const waitRemaining = call(c, 'wait_task', {
    taskIds: early.pendingTaskIds,
    mode: 'all',
    timeoutSec: 10,
  })
  h.child.send('release')
  const finalBatch = await waitRemaining
  assert.equal(finalBatch.timedOut, false)
  assert.equal(finalBatch.allDone, true)
  assert.deepEqual(finalBatch.completedTaskIds, [slow.taskId])
  assert.deepEqual(finalBatch.pendingTaskIds, [])
  assert.equal(finalBatch.completed[0].result, 'history=slow-batch')
})
