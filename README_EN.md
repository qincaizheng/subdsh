# DSH Task MCP & Antigravity Subagents Plugin

<p>
  <a href="README.md">简体中文</a> |
  <strong>English</strong>
</p>

> Run independent, parallel DeepSeek Harness (DSH) subagent tasks over a local Model Context Protocol (MCP) Unix socket (v1.2.0 dual-mode routing + per-task `cwd`), paired with a native **Antigravity 2.0** plugin featuring priority subagent dispatch, **Global and Per-Session model selection in the Sidebar & Overview**, automatic workspace `cwd` forwarding, automatic session binding, a 5-item scrollable Overview widget, and a live Sidebar conversation viewer.

---

## Highlights

- **Parallel DSH Task Execution**: Hosts independent DSH agent runs (`task-run-<uuid>`) inside DSH Desktop's Cordis runtime with configurable concurrency (`parallelism`, set to `5` in the included template) and FIFO queueing.
- **Dual Model Routing (`role` & `native`)**:
  - **Role Routing (`role`)**: When `@qdd/dsh-subagent-model` is active (`takeoverNativeTool !== false`), `list_models` advertises configured roles and their `provider/model` routes, supporting `defaultRole` fallback.
  - **Native Model Routing (`native`)**: Without a role router, discovers models directly from DSH `ctx.llm` providers (`provider/model`) so callers can dispatch by `model` alone while still rejecting unlisted models or policy overrides.
- **Global & Per-Session Subagent Model Selector**: Both the **DSH Subagents** sidebar and **Overview** widget provide dropdowns to pin a **Global** default or a **Session** override; `PreToolUse` + the MCP wrapper enforce the selection automatically (session overrides global; `Auto` preserves caller arguments).
- **Preferred Antigravity Dispatch**: Ships global plugin rules and skills (`antigravity-plugin/`) instructing Antigravity to prefer `dsh-subagents` (`list_models` + `run_agent`) for coding, research, analysis, and review subtasks while keeping `browser` and `image-generator` intact and falling back cleanly when offline.
- **Session-Isolated Live UI (Zero LLM Token Cost)**:
  - **Overview Widget (`DSH 子代理`)**: Passively attaches via `DevToolsActivePort` (without modifying Antigravity installation files) to mount Global/Session model selectors and a **5-item scrollable** subagent list inside the native Overview (`概览`) panel.
  - **Dedicated Sidecar Panel (`DSH Subagents`)**: Full master-detail `AUX_PANE` view showing model selection controls, the current conversation's (`本会话`) or all sessions' (`全部`) subagents, prompts, live step/tool timelines, final responses/errors, Markdown rendering, and one-click task cancellation.
- **Zero External Dependencies in Plugin Runtime**: Uses Node.js >= 24 built-ins (`node:sqlite`, `node:net`, `node:crypto`, `node:http`, `WebSocket`).

---

## Architecture

```mermaid
flowchart LR
  AGY["Antigravity Chat (conversationId)"] -->|tools/call| WRAP["antigravity-plugin/mcp/server.mjs"]
  AGY -->|PreToolUse / PostToolUse hook| HOOK["antigravity-plugin/hooks/track-task.mjs"]
  WRAP -->|JSON-RPC over Unix socket| SOCK["$DSH_HOME/task-mcp/mcp.sock"]
  SOCK --> DSH["DSH Desktop Cordis Plugin (src/plugin.js + routing.js)"]
  DSH --> TASKS["Tasks Queue (parallelism) & Executor"]
  DSH --> DSHDB["$DSH_HOME/task-mcp/tasks.sqlite"]
  WRAP --> PLGDB["$PLUGIN_DATA/tasks.sqlite (tasks + model prefs)"]
  HOOK --> PLGDB
  PLGDB --> SIDECAR["Sidecar Backend (subagents_panel/main.mjs)"]
  SOCK -.->|list_models / poll / cancel| SIDECAR
  SIDECAR --> AUX["Sidebar Pane (DSH Subagents)"]
  SIDECAR -->|DevToolsActivePort CDP| OV["Overview Panel (Model Selector + 5-row list)"]
```

---

## Prerequisites

- **Node.js `>= 24`** (with built-in `node:sqlite`)
- **DSH Desktop** (tested with bundled `dsh-agent 0.2.2-rc.5`); uses `role` routing when `@qdd/dsh-subagent-model` is enabled, or `native` routing directly from `ctx.llm` providers otherwise
- **Antigravity 2.0** *(optional, required only if using the Antigravity UI plugin)*

---

## Quick Start

### One-Line Install (Recommended)

Install both the DSH host plugin and the Antigravity plugin in one command (no manual cloning or YAML editing required):

```sh
curl -fsSL https://raw.githubusercontent.com/qincaizheng/subdsh/main/install.sh | bash
```

If you already cloned this repository locally, run `bash install.sh` or `npm run setup` from the repo root.

The installer is idempotent (safe to re-run for upgrades) and automatically handles all steps:

1. Installs the current DSH host plugin release into `$DSH_HOME/plugins/dsh-task-mcp/releases/<version>` and creates the default workspace (`$DSH_HOME/task-mcp/work`).
2. Creates or updates the `dsh-task-mcp` entry inside `$DSH_HOME/profiles/desktop/cordis.patch.yml` (default `parallelism: 5`), preserving any other plugins already configured.
3. Deploys the Antigravity plugin to `~/.gemini/config/plugins/dsh-subagents` (auto-discovered by Antigravity without editing `config.json`).

After installation, **restart DSH Desktop** to load the plugin (and restart Antigravity on first-time plugin install).

Common options (pass after `bash -s --` when piping via `curl`):

```sh
bash install.sh --parallelism 5 --cwd ~/work   # Custom concurrency & default workspace
bash install.sh --dsh-only                     # Install/update only the DSH host plugin
bash install.sh --antigravity-only             # Install/update only the Antigravity plugin
bash install.sh --dry-run                      # Preview changes without modifying files
```

### Standalone MCP Client Setup (Without Antigravity)

For any external stdio MCP client, run `bash install.sh --dsh-only` and merge [`mcp-client.json`](mcp-client.json) into your client's MCP configuration (replacing paths with your local installation paths):

```json
{
  "mcpServers": {
    "dsh-tasks": {
      "command": "node",
      "args": [
        "/path/to/.dsh/plugins/dsh-task-mcp/releases/1.2.0/node_modules/@qdd/dsh-task-mcp/src/connect.js",
        "/path/to/.dsh/task-mcp/mcp.sock"
      ]
    }
  }
}
```

Disconnecting or restarting an external client does **not** interrupt running DSH tasks.

---

## Antigravity Plugin Guide

### Preferred Subagent Dispatch

[`antigravity-plugin/rules/AGENTS.md`](antigravity-plugin/rules/AGENTS.md) and [`antigravity-plugin/skills/dsh-subagents/SKILL.md`](antigravity-plugin/skills/dsh-subagents/SKILL.md) instruct Antigravity to:

- **Discover before dispatching**: Call `list_models({})` first to inspect routing mode (`role` or `native`) and available models/roles; pass a role or matching model in `role` mode, or `provider/model` without `role` in `native` mode.
- **Prefer `run_agent`**: Dispatch coding, exploration, architecture analysis, code review, refactoring, and parallel independent subtasks via `dsh-subagents`.
- **Preserve built-in specialists**: Keep using `browser` for live web UI interaction and `image-generator` for image creation/editing.
- **Graceful fallback**: Fall back to Antigravity's built-in `invoke_subagent` only when explicitly requested by the user (`/swarm` / native subagents) or when the DSH host is offline / rejects routing.

### Global & Session Model Selection + Panel Views

- **Model Selector (synced across Sidebar & Overview)**:
  - **Global Model (`全局模型`)**: Sets a default subagent model across all conversations (`Auto` preserves caller arguments).
  - **Session Model (`本会话模型`)**: Pins a model exclusively for the active conversation, overriding the Global setting (`Follow Global` clears the override).
- **Overview (`概览`) Widget**: Renders Global/Session model dropdowns and the active conversation's DSH subagents in a **5-item scrollable list** (`--dsh-ov-row-h: 44px`). Clicking any item expands its prompt, step/tool timeline, and final reply/error inline and syncs selection with the sidebar tab.
- **Sidebar (`DSH Subagents`)**: Supports switching between **本会话** (current session) and **全部** (all sessions), displays both `role` and `model` badges, polls adaptively (`1.5s` while active, `3.5s` when idle), renders Markdown with copy buttons, and supports one-click cancellation.

---

## MCP Tools & Lifecycle

### Exposed Tools

| Tool | Source | Arguments | Description |
| :--- | :--- | :--- | :--- |
| `list_models` | DSH Host + Wrapper | `{}` | Return routing mode (`role` / `native`), selectable `provider/model` entries, and matching roles. |
| `run_agent` | DSH Host + Wrapper | `{ prompt, role?, model?, cwd?, resumeTaskId?, onBusy? }` | Non-blocking submission (supports fanning out multiple subagents in parallel in one turn); for new tasks, the Antigravity plugin automatically forwards the active workspace `cwd`. Pass a prior `resumeTaskId` to continue that subagent's persisted DSH session via `ctx.agents.resume`, with `onBusy: "queue"` (default) or `"interrupt"`. |
| `wait_task` | DSH Host + Wrapper | `{ taskId?, taskIds?, mode?, timeoutSec? }` | Event-driven zero-polling wait tool (default `timeoutSec: 120`, max `150`). Pass `taskId` for a single task or `taskIds` for a parallel batch: `mode: "all"` (default) waits for the whole batch; `mode: "any"` returns as soon as any subagent completes with `completed` results and `pendingTaskIds` for progressive Swarm-style parsing. |
| `get_task` | DSH Host + Wrapper | `{ taskId }` | Instant status fetch (`status`, `role`, `model`, `cwd`, `turn`, UTC timestamps, and `result` or `error`). |
| `get_task_events` | DSH Host + Wrapper | `{ taskId, cursor?, limit? }` | Page through incremental step/tool events (`limit` 1–200, default 50). Reuse `nextCursor` on the next poll. |
| `cancel_task` | DSH Host + Wrapper | `{ taskId }` | Cancel a queued or running task; safe to call repeatedly. |
| `list_tasks` | Wrapper Only | `{ scope?, conversationId?, status?, limit? }` | Query locally recorded tasks (`"session"` or `"all"`) and refresh active statuses from the DSH host when online. |

### Call Sequence Example

```json
// 1. Inspect available models & routing mode
{"name": "list_models", "arguments": {}}

// 2. Fan out parallel subagents (non-blocking)
{"name": "run_agent", "arguments": {"model": "provider/model-id", "prompt": "Analyze edge cases in module A."}}
{"name": "run_agent", "arguments": {"model": "provider/model-id", "prompt": "Analyze edge cases in module B."}}
// -> Returns {"taskId": "...", "status": "queued", "turn": 1} immediately

// 2b. Reuse an existing subagent session (onBusy: "queue" or "interrupt")
{"name": "run_agent", "arguments": {"resumeTaskId": "<taskId1>", "onBusy": "queue", "prompt": "Now add a short SQL example."}}
// -> {"taskId": "<new-taskId>", "status": "queued", "turn": 2, "resumedFromTaskId": "<taskId1>"}

// 3. Zero-polling batch wait (mode: "all" for full barrier; "any" for early result consumption)
{"name": "wait_task", "arguments": {"taskIds": ["<taskId1>", "<taskId2>"], "mode": "any", "timeoutSec": 120}}

// 4. Optional step/tool event log or cancellation
{"name": "get_task_events", "arguments": {"taskId": "<taskId1>", "cursor": 0, "limit": 50}}
{"name": "cancel_task", "arguments": {"taskId": "<taskId1>"}}
```

### Task Lifecycle

| Status | Transitions |
| :--- | :--- |
| `queued` | Slot acquired → `running` · Cancelled → `cancelled` · Host interrupted → `failed` |
| `running` | Completed → `succeeded` · Execution/provider error or host crash → `failed` · Cancel cleanup finished → `cancelled` |
| `succeeded` / `failed` / `cancelled` | Terminal (immutable); subsequent `cancel_task` calls return the stored record. |

---

## Configuration & Environment Variables

### DSH Host Plugin (`cordis.patch.yml`)

| Option | Default | Description |
| :--- | :--- | :--- |
| `cwd` *(required)* | — | Absolute path to an existing default workspace directory (used when `run_agent` omits `cwd`). |
| `parallelism` | `1` | Positive integer controlling concurrent active DSH subagent tasks (recommended `3`–`5`). |
| `directory` | `$DSH_HOME/task-mcp` | Owner-only (`0700`) data directory storing `tasks.sqlite` and `mcp.sock`. |
| `profileManifest` | `$DSH_HOME/profiles/desktop/package.json` | Absolute path to the DSH profile `package.json` used to resolve `@qdd/dsh-subagent-model`. |

### Antigravity Plugin Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `DSH_HOME` | `~/.dsh` | Base directory for resolving the default DSH socket (`$DSH_HOME/task-mcp/mcp.sock`). |
| `DSH_TASK_SOCKET` | `$DSH_HOME/task-mcp/mcp.sock` | Explicit path to the DSH Unix domain socket. |
| `DSH_SUBAGENTS_DATA_DIR` | `$PLUGIN_DATA` (or `~/.gemini/antigravity/plugin_data/dsh-subagents`) | Directory where the Antigravity plugin stores `tasks.sqlite` (tasks + model preferences). |
| `ANTIGRAVITY_CDP_PORT_FILE` | OS `DevToolsActivePort` path | Override path to Antigravity's `DevToolsActivePort` for the Overview widget bridge. |

---

## Security, Privacy & Storage Model

- **256-Bit Bearer Credentials**: `taskId` is a 32-byte `base64url` random token (43 chars). The DSH host stores only its SHA-256 digest (`key`) in SQLite and provides no unauthenticated task enumeration endpoint on the socket. Do not expose `mcp.sock` over untrusted networks.
- **Exclusive DB Lock & Crash Recovery**: The DSH host holds an exclusive SQLite lock (`PRAGMA locking_mode=EXCLUSIVE`) and marks any leftover `queued`/`running` rows as `failed` on restart **without replaying prompts**, preventing duplicate tool side effects.
- **Strict Output Boundary**: DSH events include only UTC timestamps, `step/start` progress, registered tool names with `started`/`finished` phase, and coarse error codes—never raw reasoning blocks, tool arguments, tool outputs, environment variables, or raw provider exception bodies. Consequently, the Antigravity Overview and Sidebar panels display each task's submitted prompt, step/tool timeline, and final reply or error.
- **0700 Directory Enforcement**: The DSH host refuses to start if its storage directory is accessible to other OS users (`(mode & 0o077) !== 0`).

---

## Repository Structure

```text
.
├── src/                                  # DSH Cordis host plugin & socket relay
│   ├── plugin.js                         # Cordis lifecycle, 0700 storage & socket setup
│   ├── routing.js                        # Dual-mode routing (role / native) & model catalog
│   ├── tasks.js                          # Parallelism queue, cancellation & settlement
│   ├── executor.js                       # Independent agent execution tree & safe event emit
│   ├── store.js                          # Exclusive SQLite store (SHA-256 keyed + model)
│   ├── mcp.js                            # Unix socket MCP server (5 core tools)
│   └── connect.js                        # Stdio-to-Unix-socket byte relay
├── antigravity-plugin/                   # Antigravity 2.0 plugin bundle (dsh-subagents)
│   ├── plugin.json                       # Plugin manifest
│   ├── mcp_config.json                   # Stdio MCP wrapper registration
│   ├── hooks.json                        # PreToolUse + PostToolUse hook config
│   ├── hooks/track-task.mjs              # Binds taskId <-> conversationId & records pending runs
│   ├── mcp/server.mjs                    # MCP wrapper (prompt store, model prefs, list_tasks)
│   ├── shared/                           # Shared WAL SQLite store (with prefs) & DSH client
│   ├── sidecars/subagents_panel/         # Sidecar backend, Overview CDP bridge & Web UI
│   ├── skills/dsh-subagents/SKILL.md     # Skill instructions
│   └── rules/AGENTS.md                   # Always-on dispatch priority rule
├── install.sh                            # Local / remote one-line installer entrypoint
├── scripts/
│   ├── install.mjs                       # One-step installer (DSH plugin, cordis.patch.yml & Antigravity)
│   └── install-plugin.mjs                # Copies antigravity-plugin/ only to ~/.gemini/config/plugins
├── test/                                 # Host, installer & Antigravity plugin test suites
├── examples/live.test.js                 # Opt-in end-to-end test against a live DSH model
├── cordis.patch.yml                      # Example DSH profile patch entry
└── mcp-client.json                       # Example standalone MCP client config
```

---

## Testing

```sh
# 1. Run Antigravity plugin tests (MCP wrapper, hooks & model overrides, sidecar service, Overview CDP bridge)
npm run test:plugin

# 2. Run all tests (includes DSH host integration tests; set DSH_SOURCE or DSH_TEST_MANIFEST if needed)
npm test

# 3. Opt-in live test (dispatches one real configured model turn)
node --test examples/live.test.js
```
