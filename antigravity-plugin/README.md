# DSH Subagents Antigravity Plugin

Packages `@qdd/dsh-task-mcp` (`~/.dsh/task-mcp/mcp.sock`) as a native Antigravity plugin with:

- **Preferred Subagent Dispatch (`rules/AGENTS.md` + `skills/dsh-subagents/SKILL.md`)**: Instructs Antigravity to prefer `dsh-subagents` (`run_agent`) over built-in `invoke_subagent` for coding, analysis, research, and parallel subtasks (while keeping `browser` and `image-generator`, and falling back cleanly if DSH is offline).
- **Dual Routing & Global/Session Model Selection**: Supports both DSH `role` routing (`@qdd/dsh-subagent-model`) and `native` (`provider/model`) routing via `list_models`, and lets users pick a **Global** or **Per-Session** subagent model directly inside the Sidebar or Overview widget (session overrides global; `PreToolUse` + MCP wrapper apply the selection automatically).
- **MCP Wrapper (`mcp/server.mjs`)**: Exposes `list_models`, `run_agent` (with automatic active workspace `cwd` forwarding), `get_task`, `get_task_events`, `cancel_task`, and `list_tasks`, persisting task prompts, models, workspaces, statuses, events, and results in `$PLUGIN_DATA/tasks.sqlite`.
- **Session Binding Hooks (`hooks/track-task.mjs`)**: `PreToolUse` + `PostToolUse` hooks that bind each submitted or queried DSH task to its Antigravity `conversationId`.
- **No-Async-Shell Guard (`hooks/no-async-shell-guard.mjs`)**: `PreToolUse` hook (`no-async-shell-guard`) that hard-denies built-in `run_command` and `schedule` to prevent background/timer `SYSTEM_MESSAGE` cache invalidation, routing short commands to `mcp_agy-fast_fast_run_checks` and long-running work to `dsh-subagents` (`run_agent` + `wait_task`).
- **Overview Panel Integration (`sidecars/subagents_panel/overview-bridge.mjs` + `overview-widget.js`)**: When Antigravity runs with `DevToolsActivePort`, mounts a `DSH 子代理` section inside the native Overview (`概览`) panel with Global/Session model selectors and a **5-item scrollable list** for the active session, with inline conversation details and cancel support without modifying any client files.
- **Sidebar Panel (`sidecars/subagents_panel/`)**: An `AUX_PANE` sidecar UI (`DSH Subagents`) displaying model selection controls, the current session's (`本会话`) subagent list, and each subagent's conversation content (user prompt, live step/tool execution timeline, and final reply/error).

## Boundary Note

Because upstream `dsh-task-mcp` intentionally omits internal reasoning traces, raw tool arguments, and raw tool outputs across its socket boundary, both Overview and the sidebar show each subagent's prompt (captured on submission), execution timeline (`step/start`, `tool/call`, `tool/result` names/phases), and final response or error.

## Install

```bash
# Install both DSH host plugin + Antigravity plugin (from repo root)
bash install.sh

# Or install only the Antigravity plugin
bash install.sh --antigravity-only
```
