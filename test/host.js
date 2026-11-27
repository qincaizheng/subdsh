// A real Cordis/AgentLoop host with no pre-created agents. Only the provider is scripted.
import { createRequire } from 'node:module'
import { resolve, dirname, join } from 'node:path'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { once } from 'node:events'
import * as plugin from '../src/plugin.js'
const kit = resolve(
  process.env.DSH_SOURCE || '../deepseek-harness-linux',
  'packages/test-support/agent-loop-testkit',
)
const req = createRequire(
  process.env.DSH_TEST_MANIFEST ?? kit + '/package.json',
)
const { Context } = await import(req.resolve('@deepseek-ai/cordis'))
const { LlmAdapter } = await import(req.resolve('@deepseek-ai/dsh-llm'))
const load = async (name) => import(req.resolve('@deepseek-ai/dsh-' + name))
const { defineTool } = await load('tools')
const ctx = new Context()
const modeArg = process.argv[3]
const isResumeMode = modeArg === 'resume'
for (const key of [
  'llm',
  'session',
  'session-projection',
  'system-prompt',
  'tools',
  'tool-executor-native',
  'agent',
  'agent-loop',
]) {
  const mod = await load(key)
  await ctx.plugin(
    mod.default ?? mod,
    key === 'agent-loop' ? { agents: [] } : {},
  )
}
if (isResumeMode) {
  const jsonlPath = process.env.DSH_TEST_MANIFEST
    ? req.resolve('@deepseek-ai/dsh-session-persistence-jsonl')
    : resolve(kit, '../../session/session-persistence-jsonl/lib/index.js')
  const persistenceMod = await import(jsonlPath)
  await ctx.plugin(persistenceMod.default ?? persistenceMod, {
    root: join(process.argv[2], 'sessions'),
  })
}
if (process.env.DSH_TEST_MANIFEST)
  await ctx.plugin((await load('subagent')).default)
const role = {
  id: 'coder',
  description: 'fixture',
  route: { provider: 'fixture', model: 'role-model' },
}
const native = process.argv[3] === 'native'
// Isolated profile: no router package or settings service in native mode.
const profile = join(process.argv[2], 'profile-' + process.pid)
const profileManifest = join(profile, 'package.json')
const libs = join(profile, 'node_modules/@deepseek-ai')
await mkdir(libs, { recursive: true })
// The OS cannot symlink into Electron's ASAR. Resolve core packages through
// the same host package lookup contract used by a composed DSH profile.
if (process.env.DSH_TEST_MANIFEST) {
  ctx.provide('pluginPackages', {
    packageOf(name) {
      return name.startsWith('@deepseek-ai/')
        ? { manifestPath: req.resolve(name + '/package.json') }
        : undefined
    },
  })
} else {
  await symlink(
    dirname(req.resolve('@deepseek-ai/dsh-llm/package.json')),
    join(libs, 'dsh-llm'),
  )
  await symlink(
    resolve(kit, '../../subagent/subagent'),
    join(libs, 'dsh-subagent'),
  )
}
if (!native) {
  const p = join(profile, 'node_modules/@qdd/dsh-subagent-model')
  await mkdir(p, { recursive: true })
  await writeFile(
    join(p, 'package.json'),
    JSON.stringify({ main: 'index.mjs', type: 'module' }),
  )
  await writeFile(
    join(p, 'index.mjs'),
    'export const SETTINGS_NS="subagent-model-router"; export const normalizeRoles=x=>x; export const resolveDispatchRoute=(a,b,r)=>r.route',
  )
}
if (!native)
  ctx.provide('settings', {
    describe: () => [
      {
        ns: 'subagent-model-router',
        user: { roles: [role] },
        base: { roles: [] },
      },
    ],
  })
ctx.tools.register(
  defineTool({
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    name: 'lookup',
    description: 'Lookup a fixture value',
    parameters: { key: { type: 'string', required: true } },
    async execute() {
      return 'private-tool-result'
    },
  }),
)
let calls = 0
class Script extends LlmAdapter {
  async listModels(provider) {
    return ['role-model', 'native/model'].map((id) => ({
      provider,
      id,
      name: id,
    }))
  }
  async *stream(opts) {
    if (opts.model !== (native ? 'native/model' : 'role-model'))
      throw Error('unexpected model')
    const mode = process.argv[3]
    if (mode === 'resume') {
      const userTexts = (opts.messages ?? [])
        .filter((m) => m.role === 'user')
        .map((m) =>
          (m.content ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join(''),
        )
      const latest = userTexts.at(-1) ?? ''
      if (latest.startsWith('slow')) {
        process.send('streaming:' + latest)
        try {
          await once(process, 'message', { signal: opts.signal })
        } catch (err) {
          if (opts.signal.aborted) process.send('aborted:' + latest)
          throw err
        }
      }
      const text = 'history=' + userTexts.join('|')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (mode === 'success' && !calls++) {
      const block = {
        type: 'tool-call',
        name: 'lookup',
        id: 'c1',
        arguments: JSON.stringify({ key: 'private-tool-argument' }),
      }
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: 0, text: 'private-reasoning' }
      yield {
        type: 'block-end',
        index: 0,
        block: { type: 'reasoning', text: 'private-reasoning' },
      }
      yield { type: 'block-start', index: 1, blockType: block.type }
      yield { type: 'block-end', index: 1, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (!native && mode !== 'failure') {
      process.send('streaming')
      try {
        await once(process, 'message', { signal: opts.signal })
      } catch (err) {
        if (opts.signal.aborted) process.send('aborted')
        throw err
      }
    }
    const text = native ? opts.model : '任务结果'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield {
      type: 'finish',
      reason: { kind: mode === 'failure' ? 'max-tokens' : 'stop' },
    }
  }
}
ctx.llm.registerAdapter(['fixture'], new Script())
ctx.on(
  'agent/created',
  ({ agent }) => {
    if (
      agent.session.header.parentSession ||
      agent.session.header.origin === 'subagent' ||
      (!isResumeMode && ctx.agents.list().length !== 1)
    )
      process.send('invalid-owner')
  },
  { global: true },
)
await ctx.plugin(plugin, {
  cwd: process.argv[2],
  directory: process.argv[2],
  profileManifest,
  ...(isResumeMode ? { parallelism: 2 } : {}),
})
process.send('ready')
process.on('disconnect', () =>
  ctx.fiber.dispose().catch((e) => {
    console.error(e)
    process.exitCode = 1
  }),
)
