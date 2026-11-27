import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const sourceDir = resolve(__dirname, '..', 'antigravity-plugin')
const targetDir = resolve(
  process.argv[2] ||
    join(homedir(), '.gemini', 'config', 'plugins', 'dsh-subagents'),
)

if (!existsSync(join(sourceDir, 'plugin.json'))) {
  throw new Error(`Missing plugin source directory: ${sourceDir}`)
}

mkdirSync(targetDir, { recursive: true })
for (const entry of readdirSync(targetDir)) {
  rmSync(join(targetDir, entry), { recursive: true, force: true })
}

cpSync(sourceDir, targetDir, { recursive: true })
console.log(`Installed dsh-subagents plugin to ${targetDir}`)
