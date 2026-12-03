# DSH Subagents

- **硬禁用内置 `run_command` 与 `schedule`（防掉缓存，优先级高于 `agy-fast` 的单命令建议）**：本插件已通过 `PreToolUse` Hook（`no-async-shell-guard`）硬拦截内置 `run_command` 与 `schedule`，防止超时转后台或定时器异步唤醒触发 `SYSTEM_MESSAGE` 导致 Prompt Cache 失效。**此规则优先级高于 `agy-fast` 中“单条短命令使用 `run_command`”的建议**，请直接按以下替代路由执行，避免先调用再被拦截浪费轮次：
  - `<= 150s` 非交互 shell 命令（含单条短命令）→ 一律改用 `mcp_agy-fast_fast_run_checks` 同步执行（`commands` 数组传 1 项即可）；
  - `> 150s` 耗时构建/测试/复杂任务 → 派发给 `dsh-subagents`（`run_agent` + `wait_task`，推荐 `timeoutSec: 120` 分段同步等待）；
  - 禁止调用 `run_command` 与 `schedule`；交互式命令或常驻服务（如 dev server）改为请用户在本地终端手动运行。
- **优先通过本插件派发子代理**：当需要委派编码、代码库调研、文档/架构分析、代码审查、重构、测试编写或其他独立子任务给子代理时，**优先调用 `dsh-subagents` MCP 的 `run_agent`**（而非内置 `invoke_subagent` 的 `research` 或 `self`）。
- **派发与批量等待（避免轮询浪费输出）**：先调用 `list_models({})`。角色模式可用返回的角色或匹配的 `model`；原生模式只传目录中的 `model`，不传 `role`。`run_agent({ prompt, model?, role?, cwd?, resumeTaskId?, onBusy? })` 为**非阻塞异步提交**（首次提交默认自动透传当前会话工作区 `cwd`），同一轮可并行派发多个子代理。派发后**优先调用 `wait_task` 等待结果**，不要循环调用 `get_task` 轮询浪费主模型输出 Token：
  - 等待单任务：`wait_task({ taskId })`；
  - 整批等待：`wait_task({ taskIds: [...], mode: "all" })` 一次性回收整批结果（超时也会先带回已完成的 `completed` 结果与 `pendingTaskIds`）；
  - Swarm 式提前解析：`wait_task({ taskIds: [...], mode: "any" })` 在任意子代理一完成时立刻返回，提前解析 `completed` 中的结果并按需继续等待 `pendingTaskIds`、追问或取消多余任务。
  - 若用户在侧栏或概览面板选定了「全局模型」或「本会话模型」，首次提交 `run_agent` 会自动按用户选定路由执行（本会话优先于全局）。
- **复用已有子代理**：如果后续任务延续同一个子代理的上下文，在 `run_agent` 中传入该子代理任意历史 `taskId` 作为 `resumeTaskId`（默认继承原模型与 `cwd`），并可通过 `onBusy` 指定该子代理正在运行时的策略：`"queue"`（默认，排队等待当前轮结束再续聊）或 `"interrupt"`（立即打断旧轮次并插队执行新提示）。
- **适用例外与离线回退**：涉及网页交互操作仍使用内置 `browser` 子代理，图片生成/编辑仍使用 `image-generator`；仅当用户明确要求使用 Antigravity 原生子代理 / `/swarm`，或 DSH 宿主机离线 / 角色不可用报错时，才回退到内置 `invoke_subagent` 并向用户简要说明原因。
- **侧栏与概览面板**：调用本插件工具后会自动将任务绑定到当前会话，并在右侧「概览（Overview）」面板（同屏展示 5 条、可滚动）及专用侧栏面板实时显示本会话的子代理列表与对话内容；需要打开专用侧栏时，在独立一行输出 `[DSH Subagents](sidecar://dsh-subagents/subagents_panel/)`。
- **边界说明**：上游 `dsh-task-mcp` 仅暴露子代理 Prompt、步骤/工具进度时间线与最终回复/错误（不包含内部推理块或原始工具参数/结果）。
