import { mkdir, lstat, realpath } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { executor } from './executor.js'
import { TaskStore } from './store.js'
import { Tasks } from './tasks.js'
import { listen } from './mcp.js'

export const name = 'dsh-task-mcp'
export const inject = ['agents', 'llm', 'tools']
export async function apply(ctx, config) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const directory = config.directory ?? join(home, 'task-mcp')
  const manifest =
    config.profileManifest ?? join(home, 'profiles', 'desktop', 'package.json')
  if (
    !isAbsolute(config.cwd ?? '') ||
    !isAbsolute(directory) ||
    !isAbsolute(manifest)
  )
    throw Error('Task workspace, storage and profile paths must be absolute')
  const cwd = await realpath(config.cwd)
  if (!(await lstat(cwd)).isDirectory())
    throw Error('Task workspace is not a directory')
  const parallelism = config.parallelism ?? 1
  if (!Number.isSafeInteger(parallelism) || parallelism < 1)
    throw Error('parallelism must be a positive integer')
  const runtime = await executor(ctx, cwd, manifest)
  await ctx.effect(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const stat = await lstat(directory)
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid() ||
      (stat.mode & 0o077) !== 0
    )
      throw Error('Task storage must be an owner-only directory (0700)')
    const tasks = new Tasks(
      new TaskStore(join(directory, 'tasks.sqlite')),
      runtime,
      parallelism,
    )
    let stop
    try {
      stop = await listen(join(directory, 'mcp.sock'), tasks)
    } catch (e) {
      await tasks.close()
      throw e
    }
    return async () => {
      try {
        await stop()
      } finally {
        await tasks.close()
      }
    }
  }, 'DSH task MCP listener')
}
