# DSH Task MCP & Antigravity 子代理插件

<p>
  <strong>简体中文</strong> |
  <a href="README_EN.md">English</a>
</p>

> 基于本地 Model Context Protocol（MCP）Unix Socket 运行独立、可并行的 DeepSeek Harness（DSH）子代理任务（v1.2.0 双模路由 + 按任务指定工作区 `cwd`），并提供原生 **Antigravity 2.0** 插件，支持优先派发、**侧栏/概览内直接选定全局或本会话子代理模型**、自动透传当前项目工作区 `cwd`、会话自动绑定、右侧「概览（Overview）」5 条可滚动列表与专用侧栏实时对话面板。

---

## 核心特性

- **DSH 子代理并行执行**：在 DSH Desktop 的 Cordis 运行时中托管独立执行实例（`task-run-<uuid>`），支持通过 `parallelism` 配置并发槽位（随附模板默认设为 `5`）与先进先出（FIFO）队列调度。
- **双模式模型路由（Role / Native）**：
  - **角色路由模式（`role`）**：当启用 `@qdd/dsh-subagent-model`（且未关闭 `takeoverNativeTool`）时，通过 `list_models` 返回角色与对应 `provider/model`，派发时按角色表解析 route 并支持 `defaultRole` 回退。
  - **原生模型模式（`native`）**：未启用角色路由插件时，直接读取 DSH `ctx.llm` 公布的模型目录（`provider/model`），无需额外配置角色即可按模型派发，且仍禁止注入目录外模型或提权参数。
- **侧栏与概览选定全局 / 本会话模型**：Antigravity 插件在「概览」与「DSH Subagents」侧栏均提供**全局模型**与**本会话模型**下拉选择器；选定后通过 `PreToolUse` Hook 与 MCP 包装层自动生效（本会话优先于全局，未选定时按调用参数或默认路由执行）。
- **Antigravity 优先派发**：内置全局规则与 Skill（`antigravity-plugin/`），引导 Antigravity 在编码、调研、分析、评审等独立子任务中优先通过 `dsh-subagents`（`list_models` + `run_agent`）派发，同时保留 `browser` 与 `image-generator` 例外并在离线时优雅回退。
- **会话隔离的实时可视化面板（零 LLM Token 消耗）**：
  - **概览（Overview）面板嵌入**：通过 `DevToolsActivePort` 被动挂载（不修改客户端安装文件），在原生「概览」页签注入 **DSH 子代理** 区块，包含全局/本会话模型选择与 **5 条可滚动**记录，支持内联展开对话详情。
  - **专用侧栏面板（`DSH Subagents`）**：支持「本会话 / 全部」范围切换、自适应轮询（运行中 `1.5s` / 空闲 `3.5s`）、Markdown 渲染、步骤/工具时间线、一键复制与取消任务。
- **插件运行时零第三方依赖**：插件端完全基于 Node.js >= 24 内置能力构建（`node:sqlite`、`node:net`、`node:crypto`、`node:http`、`WebSocket`）。

---

## 整体架构

```mermaid
flowchart LR
  AGY["Antigravity 对话 (conversationId)"] -->|tools/call| WRAP["antigravity-plugin/mcp/server.mjs"]
  AGY -->|PreToolUse / PostToolUse hook| HOOK["antigravity-plugin/hooks/track-task.mjs"]
  WRAP -->|JSON-RPC over Unix socket| SOCK["$DSH_HOME/task-mcp/mcp.sock"]
  SOCK --> DSH["DSH Desktop Cordis 插件 (src/plugin.js + routing.js)"]
  DSH --> TASKS["任务调度队列 (parallelism) & 执行器"]
  DSH --> DSHDB["$DSH_HOME/task-mcp/tasks.sqlite"]
  WRAP --> PLGDB["$PLUGIN_DATA/tasks.sqlite (任务 + 全局/会话模型偏好)"]
  HOOK --> PLGDB
  PLGDB --> SIDECAR["Sidecar 后端 (subagents_panel/main.mjs)"]
  SOCK -.->|list_models / 状态轮询 / 取消| SIDECAR
  SIDECAR --> AUX["侧栏面板 (DSH Subagents)"]
  SIDECAR -->|DevToolsActivePort CDP| OV["概览面板 (模型选择 + 5 条可滚动列表)"]
```

---

## 环境要求

- **Node.js `>= 24`**（需包含内置 `node:sqlite`）
- **DSH Desktop**（已在内置 `dsh-agent 0.2.2-rc.5` 上验证）；启用 `@qdd/dsh-subagent-model` 时使用角色路由模式，不启用时自动进入原生模型路由模式
- **Antigravity 2.0** *（可选，仅使用 Antigravity UI 插件时需要）*

---

## 快速开始

### 一行安装（推荐）

无需手动克隆或修改 YAML，直接执行：

```sh
curl -fsSL https://raw.githubusercontent.com/qincaizheng/subdsh/main/install.sh | bash
```

如果已克隆本仓库到本地，也可以在仓库目录内直接执行 `bash install.sh` 或 `npm run setup`。

脚本会自动完成以下全部配置（幂等安全，可重复执行升级）：

1. 将当前版本的 DSH 宿主插件安装至 `$DSH_HOME/plugins/dsh-task-mcp/releases/<version>`，并创建默认工作目录（`$DSH_HOME/task-mcp/work`）。
2. 自动创建或就地更新 `$DSH_HOME/profiles/desktop/cordis.patch.yml` 中的 `dsh-task-mcp` 条目（默认并发 `parallelism: 5`，不会覆盖你已有的其他插件配置）。
3. 将 Antigravity 插件部署至 `~/.gemini/config/plugins/dsh-subagents`（Antigravity 自动发现加载，无需手动编辑 `config.json`）。

安装完成后，**重启 DSH Desktop** 即可生效（首次安装 Antigravity 插件时建议一并重启 Antigravity）。

常用可选参数（远程执行时追加在 `bash -s --` 之后）：

```sh
bash install.sh --parallelism 5 --cwd ~/work   # 自定义并发槽位与默认工作区
bash install.sh --dsh-only                     # 仅安装/更新 DSH 宿主插件
bash install.sh --antigravity-only             # 仅安装/更新 Antigravity 插件
bash install.sh --dry-run                      # 仅预览变更，不写入文件
```

### 独立 MCP 客户端接入（不依赖 Antigravity）

如需接入任意标准 stdio MCP 客户端，先执行 `bash install.sh --dsh-only`，再参考 [`mcp-client.json`](mcp-client.json) 将以下配置合并到客户端 MCP 配置中（替换为本机实际路径）：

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

关闭或重启外部客户端**不会**中断正在运行的 DSH 任务。

---

## Antigravity 插件使用指南

### 子代理优先派发

[`antigravity-plugin/rules/AGENTS.md`](antigravity-plugin/rules/AGENTS.md) 与 [`antigravity-plugin/skills/dsh-subagents/SKILL.md`](antigravity-plugin/skills/dsh-subagents/SKILL.md) 约定如下行为：

- **先查目录再派发**：先调用 `list_models({})` 获取当前路由模式（`role` 或 `native`）及可选模型/角色；角色模式传角色或唯一匹配的 `model`，原生模式只传 `provider/model`（不传 `role`）。
- **优先调用 `run_agent`**：编码、代码库调研、架构分析、代码审查、重构与可并行子任务优先通过 `dsh-subagents` 派发。
- **保留内置专用代理**：网页交互仍使用 `browser`，图像生成与编辑仍使用 `image-generator`。
- **离线/指定回退**：仅当用户明确指定原生子代理 / `/swarm`，或 DSH 宿主机离线 / 路由报错时回退到内置 `invoke_subagent`。

### 全局 / 本会话模型选择与面板视图

- **模型选择器（侧栏 & 概览同步）**：
  - **全局模型**：为所有会话设定默认子代理模型（设为「自动（按调用参数）」时不覆盖调用方参数）。
  - **本会话模型**：仅为当前对话设定专用子代理模型，优先级高于全局设置（设为「跟随全局」时恢复跟随全局）。
- **概览（Overview）组件**：在原生概览面板展示全局/本会话模型下拉框及当前会话的 DSH 子代理，固定**每次显示 5 条、超出可滚动**（`--dsh-ov-row-h: 44px`），点击即可就地展开对话详情并与侧栏选中态同步。
- **专用侧栏（`DSH Subagents`）**：支持在 **本会话** 与 **全部** 之间切换，展示角色与实际执行模型标签、实时自适应轮询（运行中 `1.5s` / 空闲 `3.5s`）、Markdown 渲染、一键复制与取消任务。

---

## MCP 工具与生命周期

### 工具列表

| 工具名 | 提供方 | 参数 | 说明 |
| :--- | :--- | :--- | :--- |
| `list_models` | DSH 宿主 + 包装层 | `{}` | 查询当前路由模式（`role` / `native`）、可用 `provider/model` 列表及对应角色。 |
| `run_agent` | DSH 宿主 + 包装层 | `{ prompt, role?, model?, cwd?, resumeTaskId?, onBusy? }` | 非阻塞提交子代理任务（可在同一轮并行派发多个）；首次提交时 Antigravity 插件会自动透传当前会话工作区 `cwd`。传入历史 `resumeTaskId` 可基于 DSH `ctx.agents.resume` 复用该子代理的持久化会话上下文（默认继承原模型与 `cwd`），并支持通过 `onBusy: "queue"`（默认排队）或 `"interrupt"`（打断旧轮次并插队执行）控制忙时行为。 |
| `wait_task` | DSH 宿主 + 包装层 | `{ taskId?, taskIds?, mode?, timeoutSec? }` | 事件驱动的零轮询等待工具（默认 `timeoutSec: 120`，上限 `150`）。传 `taskId` 等单任务；传 `taskIds` 等并行批次：`mode: "all"`（默认）整批完成后一次返回，`mode: "any"` 在任意子代理一完成时立即返回 `completed`（含完整结果）与 `pendingTaskIds`，方便提前解析先到的子代理结果。 |
| `get_task` | DSH 宿主 + 包装层 | `{ taskId }` | 即时查询任务 `status`、`role`（原生模式为 `null`）、`model`（`provider/model`）、`cwd`、`turn`、UTC 时间戳及 `result` / `error`。 |
| `get_task_events` | DSH 宿主 + 包装层 | `{ taskId, cursor?, limit? }` | 分页读取增量事件（`limit` 1–200，默认 50），下次轮询传入上次返回的 `nextCursor`。 |
| `cancel_task` | DSH 宿主 + 包装层 | `{ taskId }` | 取消排队中或运行中的任务；重复调用幂等安全。 |
| `list_tasks` | 仅包装层 | `{ scope?, conversationId?, status?, limit? }` | 查询本地记录的任务列表（`"session"` 或 `"all"`），DSH 在线时自动刷新活跃任务状态。 |

### 调用示例

```json
// 1. 查询可用模型与路由模式
{"name": "list_models", "arguments": {}}

// 2. 非阻塞并行提交多个子代理任务
{"name": "run_agent", "arguments": {"model": "provider/model-id", "prompt": "分析模块 A 的边界条件。"}}
{"name": "run_agent", "arguments": {"model": "provider/model-id", "prompt": "分析模块 B 的边界条件。"}}
// -> 分别立即返回 {"taskId": "<taskId1>", "status": "queued", "turn": 1} 等

// 2b. 复用已有子代理继续对话（onBusy 支持 "queue" 排队或 "interrupt" 打断当前轮次）
{"name": "run_agent", "arguments": {"resumeTaskId": "<taskId1>", "onBusy": "queue", "prompt": "再补一个 SQL 例子。"}}
// -> {"taskId": "<新的 taskId>", "status": "queued", "turn": 2, "resumedFromTaskId": "<taskId1>"}

// 3. 零轮询批次等待（mode: "all" 等整批；mode: "any" 谁先完成先返回以便提前解析）
{"name": "wait_task", "arguments": {"taskIds": ["<taskId1>", "<taskId2>"], "mode": "any", "timeoutSec": 120}}

// 4. 按需查看增量步骤/工具事件或取消任务
{"name": "get_task_events", "arguments": {"taskId": "<taskId1>", "cursor": 0, "limit": 50}}
{"name": "cancel_task", "arguments": {"taskId": "<taskId1>"}}
```

### 状态机

| 当前状态 | 状态流转 |
| :--- | :--- |
| `queued` | 获取执行槽位 → `running` · 取消 → `cancelled` · 宿主中断 → `failed` |
| `running` | 执行成功 → `succeeded` · 模型/执行报错或宿主中断 → `failed` · 取消清理完成 → `cancelled` |
| `succeeded` / `failed` / `cancelled` | 终态不可变；再次调用 `cancel_task` 仅返回既有记录。 |

---

## 配置项与环境变量

### DSH 宿主插件配置（`cordis.patch.yml`）

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `cwd` *(必填)* | — | 已存在的默认工作区目录绝对路径（未传按任务 `cwd` 时使用）。 |
| `parallelism` | `1` | 正整数，控制同时并行执行的 DSH 子代理数量（建议 `3`–`5`）。 |
| `directory` | `$DSH_HOME/task-mcp` | 仅属主可读写的（`0700`）数据目录，用于存放 `tasks.sqlite` 与 `mcp.sock`。 |
| `profileManifest` | `$DSH_HOME/profiles/desktop/package.json` | 用于解析 `@qdd/dsh-subagent-model` 的 DSH profile `package.json` 绝对路径。 |

### Antigravity 插件环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `DSH_HOME` | `~/.dsh` | 解析默认 DSH Socket（`$DSH_HOME/task-mcp/mcp.sock`）的根目录。 |
| `DSH_TASK_SOCKET` | `$DSH_HOME/task-mcp/mcp.sock` | 显式指定 DSH Unix Domain Socket 路径。 |
| `DSH_SUBAGENTS_DATA_DIR` | `$PLUGIN_DATA`（或 `~/.gemini/antigravity/plugin_data/dsh-subagents`） | Antigravity 插件本地数据库 `tasks.sqlite` 存储目录（含任务与模型偏好）。 |
| `ANTIGRAVITY_CDP_PORT_FILE` | 系统 `DevToolsActivePort` 路径 | 覆盖概览面板桥接器读取的 `DevToolsActivePort` 路径。 |

---

## 安全、隐私与存储模型

- **256 位凭证访问**：`taskId` 为 32 字节安全随机数（43 位 `base64url`），DSH 宿主 SQLite 仅保存其 SHA-256 摘要（`key`），Socket 上不提供无鉴权的任务枚举接口。请勿将本地 `mcp.sock` 暴露到不可信网络。
- **独占数据库锁与崩溃恢复**：DSH 宿主以 `PRAGMA locking_mode=EXCLUSIVE` 独占打开数据库；服务重启时会将遗留 `queued`/`running` 任务原子标记为 `failed` 并记录中断事件，**不会自动重放 Prompt**，避免重复产生工具副作用。
- **严格的可见边界**：DSH 事件仅包含 UTC 时间、`step/start` 进度、已注册工具名称及阶段（`started`/`finished`）和脱敏错误码——不复制推理块（reasoning）、工具参数、工具原始输出、环境变量或供应商异常正文。因此概览与侧栏仅展示提交的 Prompt、步骤/工具时间线以及最终回复或错误。
- **0700 目录权限校验**：若数据目录权限对同机其他用户开放（`(mode & 0o077) !== 0`），DSH 宿主将拒绝启动。

---

## 仓库目录结构

```text
.
├── src/                                  # DSH Cordis 宿主插件与 Socket 转发器
│   ├── plugin.js                         # 插件生命周期、0700 存储校验与监听入口
│   ├── routing.js                        # 双模式模型路由解析（role / native）与目录查询
│   ├── tasks.js                          # 并发槽位调度、取消与状态落盘
│   ├── executor.js                       # 独立代理执行树与安全事件转发
│   ├── store.js                          # 独占 SQLite 存储（SHA-256 索引 + model 快照）
│   ├── mcp.js                            # Unix Socket MCP 服务端（5 个核心工具）
│   └── connect.js                        # Stdio 到 Unix Socket 字节转发器
├── antigravity-plugin/                   # Antigravity 2.0 插件包 (dsh-subagents)
│   ├── plugin.json                       # 插件清单
│   ├── mcp_config.json                   # Stdio MCP 包装层配置
│   ├── hooks.json                        # PreToolUse + PostToolUse Hook 配置
│   ├── hooks/track-task.mjs              # 绑定 taskId 与 conversationId 并记录待派发上下文
│   ├── mcp/server.mjs                    # MCP 包装层（Prompt 持久化、模型偏好覆盖、list_tasks）
│   ├── shared/                           # 共享 WAL SQLite 存储（含模型偏好）与 DSH 客户端
│   ├── sidecars/subagents_panel/         # Sidecar 后端、概览 CDP 桥接与前端 UI
│   ├── skills/dsh-subagents/SKILL.md     # Skill 指南
│   └── rules/AGENTS.md                   # 常驻优先派发规则
├── install.sh                            # 本地 / 远程一行安装入口脚本
├── scripts/
│   ├── install.mjs                       # 一键部署 DSH 宿主插件、cordis.patch.yml 与 Antigravity 插件
│   └── install-plugin.mjs                # 仅安装 antigravity-plugin/ 至 ~/.gemini/config/plugins
├── test/                                 # DSH 宿主、安装器与 Antigravity 插件测试集
├── examples/live.test.js                 # 真实模型端到端验收脚本（手动触发）
├── cordis.patch.yml                      # DSH profile 挂载配置示例
└── mcp-client.json                       # 独立 MCP 客户端配置示例
```

---

## 测试

```sh
# 1. 运行 Antigravity 插件单元测试（MCP 包装层、Hook 绑定与模型覆盖、Sidecar 服务、概览 CDP 桥接）
npm run test:plugin

# 2. 运行全部测试（包含 DSH 宿主集成测试；如有需要可设置 DSH_SOURCE 或 DSH_TEST_MANIFEST）
npm test

# 3. 真实模型端到端验收（会发起一次真实模型调用）
node --test examples/live.test.js
```
