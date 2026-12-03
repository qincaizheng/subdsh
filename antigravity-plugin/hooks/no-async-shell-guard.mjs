import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const RUN_COMMAND_DENY_REASON = [
  '内置 `run_command` 已被禁用，以防止超时转后台触发 `SYSTEM_MESSAGE` 掉缓存。请改用：',
  '1. `<= 150s` 的非交互命令（即使只有 1 条短命令）：直接调用 `mcp_agy-fast_fast_run_checks` 同步执行（`commands` 数组传 1 项即可）；',
  '2. `> 150s` 的长耗时构建/测试/多步命令：派发给 `dsh-subagents`（`run_agent`）并用 `wait_task`（推荐 `timeoutSec: 120`）分段同步等待；',
  '3. 若确实需要交互式命令或常驻 dev server，请直接告知用户在本地终端手动启动。',
].join('\n')

export const SCHEDULE_DENY_REASON =
  '内置 `schedule` 已被禁用，以防止异步唤醒导致 Prompt Cache 失效。等待后台或子代理任务请改用 `dsh-subagents` 的 `wait_task`（推荐 `timeoutSec: 120`）同步分段等待；不要用定时器轮询或挂起等待。'

function parseBoolEnv(value) {
  if (typeof value !== 'string') return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true' || normalized === 'yes'
}

function parseMaybeJson(val) {
  if (typeof val !== 'string') return val
  try {
    return JSON.parse(val)
  } catch {
    return val
  }
}

export function resolveGuardOptions(env = process.env) {
  return {
    allowDaemonRunCommand: parseBoolEnv(
      env.DSH_SUBAGENTS_ALLOW_DAEMON_RUN_COMMAND,
    ),
    allowCronSchedule: parseBoolEnv(env.DSH_SUBAGENTS_ALLOW_CRON_SCHEDULE),
  }
}

export function evaluateGuard(payload, options = resolveGuardOptions()) {
  if (!payload || typeof payload !== 'object') {
    return { decision: 'allow' }
  }

  const toolCall = payload.toolCall
  if (!toolCall || typeof toolCall !== 'object') {
    return { decision: 'allow' }
  }

  const toolName = String(toolCall.name || '').trim().toLowerCase()
  const rawArgs = parseMaybeJson(toolCall.args)
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}

  if (toolName === 'run_command') {
    if (
      options?.allowDaemonRunCommand === true &&
      (args.IsDaemon === true || args.isDaemon === true)
    ) {
      return { decision: 'allow' }
    }
    return {
      decision: 'deny',
      reason: RUN_COMMAND_DENY_REASON,
    }
  }

  if (toolName === 'schedule') {
    const cronExpr = args.CronExpression ?? args.cronExpression
    const durationSec = args.DurationSeconds ?? args.durationSeconds
    const isPureCron =
      typeof cronExpr === 'string' &&
      cronExpr.trim().length > 0 &&
      (durationSec === undefined || durationSec === null)
    if (options?.allowCronSchedule === true && isPureCron) {
      return { decision: 'allow' }
    }
    return {
      decision: 'deny',
      reason: SCHEDULE_DENY_REASON,
    }
  }

  return { decision: 'allow' }
}

async function readAllStdin() {
  const chunks = []
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const isDirectRun =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isDirectRun) {
  let decision = { decision: 'allow' }
  try {
    const raw = await readAllStdin()
    if (raw.trim()) {
      const payload = JSON.parse(raw)
      decision = evaluateGuard(payload)
    }
  } catch (err) {
    console.error('[no-async-shell-guard] error:', err?.message || err)
    decision = { decision: 'allow' }
  }
  process.stdout.write(JSON.stringify(decision))
}
