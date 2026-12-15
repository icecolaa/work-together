# v1.10.0 Codex 实时可见执行过程发布记录

日期：2026-12-15（Asia/Shanghai）。

本次升级解决「Gemini 调起 Codex 执行时看不到过程」的痛点，为 `scripts/cast.mjs` 补齐三层实时可视化能力：

- **异步流式观测与实时面板**：
  - 将 `cast.mjs` 从同步隐藏执行升级为异步 `spawn` 流式解析，Windows 上自动优先直连 `%LOCALAPPDATA%\codex-shim\codex-path.txt` 中的原生 `codex.exe`，避免 `.cmd` 参数转义与 stdin 阻塞问题。
  - 实时解析 `codex exec --json` 的每一条事件（`thread.started`、`turn.started`、`reasoning`、`command_execution`、`file_change`、`mcp_tool_call`/`tool_call`、`web_search`、`todo_list`、`agent_message`、`turn.completed`、`error`/`turn.failed`），持续写入 `.work-together/cast/<runId>/progress.log`、`LIVE.md`、`state.json` 与 `.work-together/cast/latest.json`，并默认流式输出到 `stderr`。
- **自动直达 Codex 桌面端 + 可选实时监控窗（`--view`）**：
  - 支持 `--view auto|app|window|both|none`（以及 `--window` / `--no-open` / `--stream` / `--approval`）。
  - 检测到本机 `codex://` 协议后，`auto`/`app`/`both` 模式在收到 `thread.started` 瞬间自动拉起 `codex://threads/<sessionId>` 直达 Codex 桌面端对应会话；`window`/`both` 模式在 Windows 上额外弹出实时 PowerShell 监控窗口滚动显示 `progress.log`。
- **完整观测与后台子命令**：
  - 新增 `cast.mjs status [runId]`、`cast.mjs watch [runId]`、`cast.mjs open [runId] [--window|--tui|--app-dir]`、`cast.mjs list` 以及 `cast.mjs run ... --detach`，支持随时直达 Codex 桌面端、终端实时跟踪或通过 `codex resume <sessionId>` 人工接管。

## 验证记录

- 本机现场探测：
  - `node skills/work-together/scripts/cast.mjs doctor` 实测通过：识别原生 `codex.exe`（`codex-cli 0.178.0-alpha.5`）及本机 `codex://` 桌面协议注册（`OpenAI.Codex_26.1212.2500.0`）。
  - 实测极简 `codex exec --json` 确认 `thread.started` 立即吐出 `thread_id` 并落盘至 `~/.codex/sessions/...`（注：本次未强行弹窗抢占用户桌面焦点，桌面协议注册与深链调用链路分别通过系统注册表/清单核对及模拟 opener 单测验证）。
- 自动化测试：
  - `tests/gemini-cast.test.mjs`：**6/6 通过**（覆盖实时事件解析、`LIVE.md`/`progress.log`、mock opener 自动拉起 `codex://threads/<id>` 与监控窗、`status`/`watch`/`open`/`list`、`--detach` 后台流式跟踪、文件归属越界退出码 2 与 worktree 隔离）。
  - v1 + startup 回归套件：**38/38 通过**（含 `tests/startup.test.mjs` 内部 27 个 PowerShell 场景）。
  - `team.test.mjs`（15 项）与 `gitee.test.mjs`（12 项）涉及模块本次未修改，延续 v1.9.0 的 27/27 通过基线。
- 文档相对链接校验全部通过；本机 `~/.codex/skills/work-together` 与 `~/.gemini/config/skills/work-together` 双目录同步一致（35 文件，`cast.mjs` SHA256 一致）。

## SkillHub 提交

- 官方 CLI `--dry-run` 预检通过后提交至现有账号 `user_5dea5c46`：`skillId=284961`，`version=1.10.0`，`versionId=611773`，`fileCount=35`，`ok=true`。
- 提交时 `reviewStatus` / `contentAuditStatus` / `securityScanStatus` 均为 `pending`，审核结果以平台实时状态为准。
- [SkillHub 页面](https://skillhub.cn/skills/user_5dea5c46/work-together)。原始响应保存在本地忽略文件 `.local/skillhub-1100-publish.json`。
