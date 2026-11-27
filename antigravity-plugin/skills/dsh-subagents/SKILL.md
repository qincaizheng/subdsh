---
name: dsh-subagents
description: Preferred subagent dispatcher via the dsh-subagents MCP server (use run_agent before built-in invoke_subagent for coding, research, analysis, and independent subtasks), with global/session model selection and live Overview & side-pane inspection of the current session's subagents and conversation content.
---

# DSH Subagents

Use this skill whenever delegating work to subagents (`list_models`, `run_agent`, `get_task`, `get_task_events`, `cancel_task`, `list_tasks`) or when the user asks to view or configure DSH subagents in the Overview or sidebar panel.

## Dispatch Priority

- **Prefer `dsh-subagents` (`run_agent`) over built-in `invoke_subagent` (`research` / `self`)** for coding, codebase exploration, analysis, reviews, test writing, and parallelizable subtasks.
- Call `list_models({})` before choosing a model. With role routing, use a listed role or matching model. In native mode pass the listed `provider/model` without a role. If the user selected a **Global** or **Session** model in the sidebar/Overview panel, `run_agent` automatically applies that selection (session overrides global).
- **Keep built-in exceptions**: still use `browser` for live web UI interaction and `image-generator` for image creation/editing. Fall back to `invoke_subagent` only when the user explicitly requests native subagents / `/swarm` or when the DSH host is offline / returns a role-configuration error (note the fallback reason to the user).

## Tools

- `list_models({})`: Discover selectable model IDs, routing mode (`role` / `native`), matching roles, and any saved global preference.
- `run_agent({ prompt, role?, model?, cwd?, resumeTaskId?, onBusy? })`: Non-blocking submission of a new task or continuation of an existing subagent session; returns `{ taskId, status: "queued", turn, resumedFromTaskId? }` immediately so you can fan out multiple subagents in parallel in one turn. For fresh tasks, the active Antigravity workspace directory is automatically forwarded as `cwd` unless explicitly overridden. Pass `resumeTaskId` to reuse an existing subagent's persisted DSH session context (inheriting its model and `cwd` unless overridden), and optionally set `onBusy: "queue"` (default) or `onBusy: "interrupt"`.
- `wait_task({ taskId?, taskIds?, mode?, timeoutSec? })`: Preferred zero-polling wait tool (default `timeoutSec: 120`, max `150`). Pass `taskId` for a single task, or `taskIds` for a parallel batch:
  - `mode: "all"` (default): wait until the entire batch finishes and return all results in one call (if timed out, already-finished tasks are still returned in `completed` with remaining `pendingTaskIds`).
  - `mode: "any"`: Swarm-style early return — returns immediately as soon as any task completes so you can parse `completed` results early while `pendingTaskIds` continue running in the background.
- `get_task({ taskId })`: Instant non-blocking status check (`queued` / `running` / `succeeded` / `failed` / `cancelled`), `role`, `model`, `turn`, timestamps, and final `result` or `error`.
- `get_task_events({ taskId, cursor, limit })`: Read incremental step and tool execution events starting after `cursor` (pass `nextCursor` on subsequent polls).
- `cancel_task({ taskId })`: Cancel a queued or running task.
- `list_tasks({ scope, conversationId, status, limit })`: List recorded DSH subagent tasks (`scope: "session"` or `"all"`).

## Overview & Sidebar Panel

- Users can choose a **Global** (`全局模型`) or **Session** (`本会话模型`) subagent model directly from either the **DSH Subagents** side-pane panel or the **Overview** widget.
- Tasks submitted in a conversation are automatically bound to that `conversationId` and appear in both the native **Overview** panel (5-item scrollable list with inline conversation details) and the dedicated **DSH Subagents** side-pane panel.
- When dispatching tasks or when the user asks to inspect subagents in the sidebar, output the sidecar pill on its own line:

```markdown
[DSH Subagents](sidecar://dsh-subagents/subagents_panel/)
```

Users can also open **DSH Subagents** from the side pane `+` menu (`Cmd+T`).
