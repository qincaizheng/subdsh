import { lstat, realpath } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { modelRouting } from './routing.js'
import { PublicError } from './store.js'

// Never put provider messages/requests in MCP errors; expose the failed operation.
async function stage(label, operation) {
  try {
    return await operation()
  } catch (cause) {
    throw new PublicError('DSH failed to ' + label, { cause })
  }
}

export async function executor(ctx, cwd, profileManifest) {
  const profile = createRequire(profileManifest)
  const load = (name) => {
    const pkg = ctx
      .get('pluginPackages')
      ?.packageOf(name, pathToFileURL(profileManifest).href)
    const resolver = pkg ? createRequire(pkg.manifestPath) : profile
    return import(pathToFileURL(resolver.resolve(name)))
  }
  const [llm, sub] = await Promise.all([
    load('@deepseek-ai/dsh-llm'),
    load('@deepseek-ai/dsh-subagent'),
  ])
  return {
    ...modelRouting(ctx, load),
    async resolveCwd(requested) {
      if (requested === undefined) return cwd
      if (typeof requested !== 'string' || !isAbsolute(requested))
        throw new PublicError('Task cwd must be an absolute path')
      let real
      try {
        real = await realpath(requested)
        if (!(await lstat(real)).isDirectory())
          throw new PublicError('Task cwd must be an existing directory')
      } catch (err) {
        if (err instanceof PublicError) throw err
        throw new PublicError('Task cwd must be an existing directory')
      }
      return real
    },
    async execute(
      { prompt, route, cwd: taskCwd, sessionId, resume = false },
      signal,
      emit,
      onSessionReady,
    ) {
      const presets = ctx.get('agentPresets')
      const preset = presets && (await presets.resolve()).id
      signal.throwIfAborted()
      const sid = sessionId || 'task-run-' + randomUUID()
      if (resume && !ctx.get('sessionPersistence')) {
        throw new PublicError(
          'DSH session persistence is not enabled; cannot resume subagent',
        )
      }
      const output = new sub.AssistantOutputFold()
      const calls = new Map()
      let reason,
        driverFailed = false
      const attachListeners = (scope, agent) => {
        const toolName = (n) =>
          typeof n === 'string' && scope.tools.get(n, agent) ? n : 'unknown'
        scope.on('agent/error', ({ agent: subject }) => {
          if (subject === agent) driverFailed = true
        })
        scope.on('session/event', (session, event) => {
          if (session !== agent.session) return
          const d = event.data
          output.push(event)
          switch (event.type) {
            case 'step/start':
              emit({
                type: 'progress',
                message: 'Model step started',
                step: d.step,
              })
              break
            case 'tool/call': {
              const name = toolName(d.name)
              calls.set(d.callId, name)
              emit({ type: 'tool', phase: 'started', name })
              break
            }
            case 'tool/result': {
              const name = calls.get(d.message.toolCallId) ?? 'unknown'
              calls.delete(d.message.toolCallId)
              emit({
                type: d.message.isError ? 'error' : 'tool',
                phase: 'finished',
                name,
                message: d.message.isError ? 'Tool failed' : 'Tool completed',
              })
              break
            }
            case 'turn/end':
              reason = d.reason
              break
          }
        })
      }
      const handle = resume
        ? await stage('resume task agent', () =>
            ctx.agents.resume({
              resumeSessionId: sid,
              signal,
              agentOptions: route,
              async setup(scope, agent) {
                const activePreset = agent.session.header.agentPreset ?? preset
                if (activePreset && presets)
                  await presets.mount(scope, activePreset)
                // Delegated policy overrides were persisted during initial creation and
                // replayed on resume. Sync model selection if route changed.
                if (route?.provider && route?.model && agent.model?.select) {
                  agent.model.select(route)
                }
                attachListeners(scope, agent)
              },
            }),
          )
        : await stage('create task agent', () =>
            ctx.agents.create({
              sessionId: sid,
              signal,
              agentOptions: route,
              meta: {
                cwd: taskCwd ?? cwd,
                ...(preset ? { agentPreset: preset } : {}),
              },
              async setup(scope, agent) {
                if (preset) await presets.mount(scope, preset)
                // No parent overrides or one-shot grants. Preserve the profile's sandbox;
                // unattended tasks cannot grant approval to themselves.
                if (scope.get('approval'))
                  sub.appendDelegatedPolicyOverrides(agent.session, {
                    approvalPolicy: 'never',
                  })
                attachListeners(scope, agent)
              },
            }),
          )
      if (!resume) onSessionReady?.()
      const { agent } = handle
      const descendants = ctx.get('subagents')
      let draining
      const drain = () =>
        (draining ??= stage('close task execution tree', () =>
          descendants?.drainDescendants([agent]),
        ))
      const abort = () => {
        agent.cancel({ kind: 'user' })
        drain()?.catch((e) =>
          console.error('[task-mcp] descendant cancellation failed', e.name),
        )
      }
      signal.addEventListener('abort', abort, { once: true })
      try {
        signal.throwIfAborted()
        agent.followup(
          llm.createUserMessage({
            content: [{ type: 'text', text: prompt }],
            source: { kind: 'task-mcp', form: 'relay' },
          }),
        )
        do {
          await agent.whenIdle()
        } while (
          !signal.aborted &&
          (await stage('join task execution tree', () =>
            descendants?.waitForTreeWork(agent),
          ))
        )
        signal.throwIfAborted()
        if (driverFailed || reason?.kind !== 'completed') {
          // Never forward raw provider exceptions, which may include request bodies.
          const known = [
            'aborted',
            'error',
            'blocked',
            'interrupted',
            'max-tokens',
          ]
          const kind = known.includes(reason?.kind)
            ? reason.kind
            : 'driver failure'
          const code = reason?.error?.code
          const safeCodes = [
            'AUTH',
            'QUOTA',
            'ACCOUNT_QUOTA',
            'RATE_LIMIT',
            'SERVER',
            'TIMEOUT',
            'TRANSPORT',
            'NO_ADAPTER',
            'CONTEXT_WINDOW_EXCEEDED',
            'TOOL_ACTIVATION_FAILED',
          ]
          throw new PublicError(
            'DSH turn ended: ' +
              kind +
              (safeCodes.includes(code) ? ' (' + code + ')' : ''),
          )
        }
        return (output.collect() ?? [])
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('')
      } finally {
        signal.removeEventListener('abort', abort)
        try {
          await drain()
        } finally {
          await stage('dispose task agent', () => handle.dispose())
        }
      }
    },
  }
}
