#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = resolve(__dirname, '..')
const DEFAULT_PARALLELISM = 5

export function yamlSingleQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw || '').trim()
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'")
  ) {
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"')
  ) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  return trimmed
}

function stripInlineComment(raw) {
  let inSingle = false
  let inDouble = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (
      ch === '#' &&
      !inSingle &&
      !inDouble &&
      (i === 0 || /\s/.test(raw[i - 1]))
    ) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function parseExistingConfig(blockLines) {
  const result = {}
  let inConfig = false
  let configIndent = -1

  for (const line of blockLines) {
    if (!line.trim() || /^\s*#/.test(line)) continue
    const indent = line.match(/^(\s*)/)[1].length
    const trimmed = line.trim()

    if (!inConfig) {
      if (/^config:\s*(?:#.*)?$/.test(trimmed)) {
        inConfig = true
        configIndent = indent
      }
      continue
    }

    if (indent <= configIndent) {
      inConfig = false
      continue
    }

    const kv = trimmed.match(/^([A-Za-z0-9_]+):\s*(.*)$/)
    if (!kv) continue
    const [, key, rawVal] = kv
    const cleanVal = unquoteYamlScalar(stripInlineComment(rawVal))
    if (!cleanVal) continue

    if (key === 'cwd') result.cwd = cleanVal
    else if (key === 'parallelism') {
      const n = Number.parseInt(cleanVal, 10)
      if (Number.isInteger(n) && n >= 1) result.parallelism = n
    } else if (key === 'directory') result.directory = cleanVal
    else if (key === 'profileManifest') result.profileManifest = cleanVal
  }

  return result
}

function buildEntryLines(indentStr, { pluginPath, cwd, parallelism, directory, profileManifest }) {
  const lines = [
    `${indentStr}- id: dsh-task-mcp`,
    `${indentStr}  name: ${yamlSingleQuote(pluginPath)}`,
    `${indentStr}  config:`,
    `${indentStr}    cwd: ${yamlSingleQuote(cwd)}`,
    `${indentStr}    parallelism: ${parallelism}`,
  ]
  if (directory) {
    lines.push(`${indentStr}    directory: ${yamlSingleQuote(directory)}`)
  }
  if (profileManifest) {
    lines.push(
      `${indentStr}    profileManifest: ${yamlSingleQuote(profileManifest)}`,
    )
  }
  return lines
}

function findExistingEntryRange(lines) {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let startIdx = -1
    let itemIndent = -1

    const directMatch = line.match(
      /^(\s*)-\s+id:\s*['"]?dsh-task-mcp['"]?\s*(?:#.*)?$/,
    )
    if (directMatch) {
      startIdx = i
      itemIndent = directMatch[1].length
    } else {
      const nestedMatch = line.match(
        /^(\s+)id:\s*['"]?dsh-task-mcp['"]?\s*(?:#.*)?$/,
      )
      if (nestedMatch) {
        for (let j = i - 1; j >= 0; j--) {
          if (!lines[j].trim() || /^\s*#/.test(lines[j])) continue
          const prevIndent = lines[j].match(/^(\s*)/)[1].length
          if (prevIndent < nestedMatch[1].length && /^\s*-\s+/.test(lines[j])) {
            startIdx = j
            itemIndent = prevIndent
          }
          break
        }
      }
    }

    if (startIdx === -1) continue

    let lastContentIdx = startIdx
    for (let k = startIdx + 1; k < lines.length; k++) {
      const candidate = lines[k]
      if (!candidate.trim() || /^\s*#/.test(candidate)) continue
      const indent = candidate.match(/^(\s*)/)[1].length
      if (indent <= itemIndent) break
      lastContentIdx = k
    }

    return { startIdx, endIdx: lastContentIdx, itemIndent }
  }

  return null
}

export function upsertCordisPatchYaml(
  existingContent,
  { pluginPath, cwd, parallelism, explicitCwd = false, explicitParallelism = false },
) {
  const normalized = String(existingContent || '').replace(/\r\n/g, '\n')
  const lines = normalized.length ? normalized.split('\n') : []
  if (lines.length && lines[lines.length - 1] === '') lines.pop()

  const existingRange = findExistingEntryRange(lines)

  if (existingRange) {
    const oldBlock = lines.slice(existingRange.startIdx, existingRange.endIdx + 1)
    const parsed = parseExistingConfig(oldBlock)
    const effectiveCwd = explicitCwd ? cwd : parsed.cwd || cwd
    const effectiveParallelism = explicitParallelism
      ? parallelism
      : parsed.parallelism || parallelism
    const indentStr = ' '.repeat(existingRange.itemIndent)
    const replacement = buildEntryLines(indentStr, {
      pluginPath,
      cwd: effectiveCwd,
      parallelism: effectiveParallelism,
      directory: parsed.directory,
      profileManifest: parsed.profileManifest,
    })

    const nextLines = [
      ...lines.slice(0, existingRange.startIdx),
      ...replacement,
      ...lines.slice(existingRange.endIdx + 1),
    ]
    return {
      content: `${nextLines.join('\n')}\n`,
      action: 'updated',
      cwd: effectiveCwd,
      parallelism: effectiveParallelism,
    }
  }

  const block = [
    '- insert:',
    ...buildEntryLines('    ', {
      pluginPath,
      cwd,
      parallelism,
    }),
  ]

  while (lines.length && !lines[lines.length - 1].trim()) {
    lines.pop()
  }

  const nextLines = lines.length ? [...lines, '', ...block] : block
  return {
    content: `${nextLines.join('\n')}\n`,
    action: lines.length ? 'appended' : 'created',
    cwd,
    parallelism,
  }
}

export function parseCliArgs(argv, { env = process.env, home = homedir() } = {}) {
  const opts = {
    dshHome: resolve(env.DSH_HOME || join(home, '.dsh')),
    profile: 'desktop',
    cwd: null,
    explicitCwd: false,
    parallelism: DEFAULT_PARALLELISM,
    explicitParallelism: false,
    pluginDir: resolve(home, '.gemini', 'config', 'plugins', 'dsh-subagents'),
    installDsh: true,
    installAntigravity: true,
    dryRun: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const nextValue = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option: ${arg}`)
      }
      return argv[++i]
    }

    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--dsh-only') {
      opts.installDsh = true
      opts.installAntigravity = false
    } else if (arg === '--antigravity-only') {
      opts.installDsh = false
      opts.installAntigravity = true
    } else if (arg === '--dsh-home') {
      opts.dshHome = resolve(nextValue())
    } else if (arg.startsWith('--dsh-home=')) {
      opts.dshHome = resolve(arg.slice('--dsh-home='.length))
    } else if (arg === '--profile') {
      opts.profile = nextValue().trim()
    } else if (arg.startsWith('--profile=')) {
      opts.profile = arg.slice('--profile='.length).trim()
    } else if (arg === '--cwd') {
      opts.cwd = resolve(nextValue())
      opts.explicitCwd = true
    } else if (arg.startsWith('--cwd=')) {
      opts.cwd = resolve(arg.slice('--cwd='.length))
      opts.explicitCwd = true
    } else if (arg === '--parallelism') {
      opts.parallelism = Number.parseInt(nextValue(), 10)
      opts.explicitParallelism = true
    } else if (arg.startsWith('--parallelism=')) {
      opts.parallelism = Number.parseInt(arg.slice('--parallelism='.length), 10)
      opts.explicitParallelism = true
    } else if (arg === '--plugin-dir') {
      opts.pluginDir = resolve(nextValue())
    } else if (arg.startsWith('--plugin-dir=')) {
      opts.pluginDir = resolve(arg.slice('--plugin-dir='.length))
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  if (!opts.profile) {
    throw new Error('--profile must be a non-empty string')
  }
  if (!Number.isInteger(opts.parallelism) || opts.parallelism < 1) {
    throw new Error('--parallelism must be a positive integer')
  }
  if (!opts.cwd) {
    opts.cwd = join(opts.dshHome, 'task-mcp', 'work')
  }

  return opts
}

function installAntigravityPluginFiles(sourceDir, targetDir) {
  if (!existsSync(join(sourceDir, 'plugin.json'))) {
    throw new Error(`Missing plugin source directory: ${sourceDir}`)
  }
  mkdirSync(targetDir, { recursive: true })
  for (const entry of readdirSync(targetDir)) {
    rmSync(join(targetDir, entry), { recursive: true, force: true })
  }
  cpSync(sourceDir, targetDir, { recursive: true })
}

export function runInstall(
  argv = [],
  {
    repoRoot = DEFAULT_REPO_ROOT,
    env = process.env,
    home = homedir(),
    runNpm = (args) => {
      const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm'
      execFileSync(npmBin, args, { stdio: 'inherit' })
    },
    log = console.log,
  } = {},
) {
  const opts = parseCliArgs(argv, { env, home })
  if (opts.help) {
    log(
      [
        'Usage: node scripts/install.mjs [options]',
        '',
        'Options:',
        '  --dsh-home <dir>       DSH data root (default: $DSH_HOME or ~/.dsh)',
        '  --profile <name>       DSH profile name (default: desktop)',
        '  --cwd <dir>            Default DSH task workspace (default: $DSH_HOME/task-mcp/work)',
        '  --parallelism <n>      Max parallel DSH subagents (default: 5)',
        '  --plugin-dir <dir>     Antigravity plugin dir (default: ~/.gemini/config/plugins/dsh-subagents)',
        '  --dsh-only             Install only the DSH host plugin',
        '  --antigravity-only     Install only the Antigravity plugin',
        '  --dry-run              Show planned changes without modifying files',
        '  -h, --help             Show this help message',
      ].join('\n'),
    )
    return { help: true, opts }
  }

  const majorNode = Number.parseInt(process.versions.node.split('.')[0], 10)
  if (!Number.isFinite(majorNode) || majorNode < 24) {
    throw new Error(`Node.js >= 24 is required (found ${process.versions.node})`)
  }

  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  const version = String(pkg.version || '').trim()
  const pkgName = String(pkg.name || '@qdd/dsh-task-mcp').trim()
  if (!version) {
    throw new Error(`Missing version in ${join(repoRoot, 'package.json')}`)
  }

  const summary = {
    version,
    dryRun: opts.dryRun,
    dsh: null,
    antigravity: null,
  }

  if (opts.installDsh) {
    const releaseDir = join(opts.dshHome, 'plugins', 'dsh-task-mcp', 'releases', version)
    const pluginPath = join(releaseDir, 'node_modules', ...pkgName.split('/'), 'src', 'plugin.js')
    const patchFile = join(opts.dshHome, 'profiles', opts.profile, 'cordis.patch.yml')
    const existingPatch = existsSync(patchFile) ? readFileSync(patchFile, 'utf8') : ''
    const patched = upsertCordisPatchYaml(existingPatch, {
      pluginPath,
      cwd: opts.cwd,
      parallelism: opts.parallelism,
      explicitCwd: opts.explicitCwd,
      explicitParallelism: opts.explicitParallelism,
    })

    if (!opts.dryRun) {
      mkdirSync(patched.cwd, { recursive: true })
      rmSync(releaseDir, { recursive: true, force: true })
      mkdirSync(releaseDir, { recursive: true })
      runNpm([
        'install',
        '--install-links',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--prefix',
        releaseDir,
        repoRoot,
      ])

      const existingMode = existsSync(patchFile)
        ? statSync(patchFile).mode & 0o777
        : 0o600
      mkdirSync(dirname(patchFile), { recursive: true })
      writeFileSync(patchFile, patched.content, { encoding: 'utf8', mode: existingMode })
      if (process.platform !== 'win32') {
        try {
          chmodSync(patchFile, existingMode)
        } catch {}
      }
    }

    summary.dsh = {
      releaseDir,
      pluginPath,
      patchFile,
      patchAction: patched.action,
      cwd: patched.cwd,
      parallelism: patched.parallelism,
    }
  }

  if (opts.installAntigravity) {
    const sourceDir = join(repoRoot, 'antigravity-plugin')
    if (!opts.dryRun) {
      installAntigravityPluginFiles(sourceDir, opts.pluginDir)
    }
    summary.antigravity = {
      sourceDir,
      targetDir: opts.pluginDir,
    }
  }

  const prefix = opts.dryRun ? '[dry-run] ' : ''
  log(`${prefix}DSH Task MCP v${version} installation complete:`)
  if (summary.dsh) {
    log(`  - DSH plugin:      ${summary.dsh.releaseDir}`)
    log(`  - cordis.patch:    ${summary.dsh.patchFile} (${summary.dsh.patchAction})`)
    log(`  - Default cwd:     ${summary.dsh.cwd}`)
    log(`  - Parallelism:     ${summary.dsh.parallelism}`)
  }
  if (summary.antigravity) {
    log(`  - Antigravity UI:  ${summary.antigravity.targetDir}`)
  }
  if (!opts.dryRun && summary.dsh) {
    log('Next step: restart DSH Desktop to reload the updated plugin.')
  }

  return summary
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  try {
    runInstall(process.argv.slice(2))
  } catch (err) {
    console.error(`[install] ${err?.message || err}`)
    process.exit(1)
  }
}
