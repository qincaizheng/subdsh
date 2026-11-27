import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInstall, upsertCordisPatchYaml } from '../scripts/install.mjs'

function createTempSandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-install-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('upsertCordisPatchYaml creates, appends, and updates idempotently while preserving siblings', () => {
  const created = upsertCordisPatchYaml('', {
    pluginPath: '/dsh/releases/1.2.0/plugin.js',
    cwd: '/tmp/work',
    parallelism: 5,
  })
  assert.equal(created.action, 'created')
  assert.match(created.content, /- id: dsh-task-mcp/)
  assert.match(created.content, /parallelism: 5/)

  const existingOther = [
    '- insert:',
    '    - id: subagent-model',
    "      name: '/dsh/other/plugin.js'",
    '      config:',
    '        defaultRole: fast',
    '',
  ].join('\n')

  const appended = upsertCordisPatchYaml(existingOther, {
    pluginPath: '/dsh/releases/1.2.0/plugin.js',
    cwd: '/tmp/work',
    parallelism: 5,
  })
  assert.equal(appended.action, 'appended')
  assert.match(appended.content, /id: subagent-model/)
  assert.match(appended.content, /id: dsh-task-mcp/)

  const sharedList = [
    '- insert:',
    '    - id: before-plugin',
    "      name: '/dsh/before.js'",
    '    - id: dsh-task-mcp',
    "      name: '/dsh/releases/1.1.0/plugin.js'",
    '      config:',
    "        cwd: '/custom/work'",
    '        parallelism: 3',
    "        directory: '/custom/data'",
    '    - id: after-plugin',
    "      name: '/dsh/after.js'",
    '',
  ].join('\n')

  const updatedPreserve = upsertCordisPatchYaml(sharedList, {
    pluginPath: '/dsh/releases/1.2.0/plugin.js',
    cwd: '/default/work',
    parallelism: 5,
  })
  assert.equal(updatedPreserve.action, 'updated')
  assert.equal(updatedPreserve.cwd, '/custom/work')
  assert.equal(updatedPreserve.parallelism, 3)
  assert.match(updatedPreserve.content, /id: before-plugin/)
  assert.match(updatedPreserve.content, /id: after-plugin/)
  assert.match(updatedPreserve.content, /releases\/1\.2\.0\/plugin\.js/)
  assert.match(updatedPreserve.content, /directory: '\/custom\/data'/)

  const updatedOverride = upsertCordisPatchYaml(sharedList, {
    pluginPath: '/dsh/releases/1.2.0/plugin.js',
    cwd: '/override/work',
    parallelism: 8,
    explicitCwd: true,
    explicitParallelism: true,
  })
  assert.equal(updatedOverride.action, 'updated')
  assert.equal(updatedOverride.cwd, '/override/work')
  assert.equal(updatedOverride.parallelism, 8)
  assert.match(updatedOverride.content, /cwd: '\/override\/work'/)
  assert.match(updatedOverride.content, /parallelism: 8/)
})

test('runInstall deploys DSH release, updates cordis.patch.yml, and installs Antigravity plugin', (t) => {
  const root = createTempSandbox(t)
  const dshHome = join(root, 'dsh-home')
  const pluginDir = join(root, 'agy-plugin')
  const npmCalls = []
  const logs = []

  const summary = runInstall(
    ['--dsh-home', dshHome, '--plugin-dir', pluginDir, '--parallelism', '4'],
    {
      home: root,
      runNpm: (args) => {
        npmCalls.push(args)
      },
      log: (line) => logs.push(line),
    },
  )

  assert.equal(npmCalls.length, 1)
  assert.ok(npmCalls[0].includes('--install-links'))
  assert.ok(existsSync(summary.dsh.cwd))
  assert.ok(existsSync(summary.dsh.patchFile))
  assert.ok(existsSync(join(pluginDir, 'plugin.json')))
  assert.equal(summary.dsh.parallelism, 4)

  if (process.platform !== 'win32') {
    const mode = statSync(summary.dsh.patchFile).mode & 0o777
    assert.equal(mode, 0o600)
  }

  const patchContent = readFileSync(summary.dsh.patchFile, 'utf8')
  assert.match(patchContent, /id: dsh-task-mcp/)
  assert.match(patchContent, /parallelism: 4/)
  assert.ok(logs.some((l) => l.includes('installation complete')))
})

test('runInstall supports --dry-run, --dsh-only, and --antigravity-only', (t) => {
  const root = createTempSandbox(t)
  const dshHome = join(root, 'dsh-home')
  const pluginDir = join(root, 'agy-plugin')
  let npmRuns = 0

  const dry = runInstall(
    ['--dsh-home', dshHome, '--plugin-dir', pluginDir, '--dry-run'],
    {
      home: root,
      runNpm: () => {
        npmRuns++
      },
      log: () => {},
    },
  )
  assert.equal(dry.dryRun, true)
  assert.equal(npmRuns, 0)
  assert.equal(existsSync(dshHome), false)
  assert.equal(existsSync(pluginDir), false)

  const agyOnly = runInstall(
    ['--dsh-home', dshHome, '--plugin-dir', pluginDir, '--antigravity-only'],
    {
      home: root,
      runNpm: () => {
        npmRuns++
      },
      log: () => {},
    },
  )
  assert.equal(agyOnly.dsh, null)
  assert.equal(npmRuns, 0)
  assert.ok(existsSync(join(pluginDir, 'plugin.json')))
  assert.equal(existsSync(dshHome), false)

  const dshOnlyDir = join(root, 'agy-plugin-unused')
  const dshOnly = runInstall(
    ['--dsh-home', dshHome, '--plugin-dir', dshOnlyDir, '--dsh-only'],
    {
      home: root,
      runNpm: () => {
        npmRuns++
      },
      log: () => {},
    },
  )
  assert.equal(dshOnly.antigravity, null)
  assert.equal(npmRuns, 1)
  assert.ok(existsSync(dshOnly.dsh.patchFile))
  assert.equal(existsSync(dshOnlyDir), false)
})
