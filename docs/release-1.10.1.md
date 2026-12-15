# v1.10.1 修复 Codex 桌面端 thread not loaded 报错发布记录

日期：2026-12-15（Asia/Shanghai）。

## 问题根因

在 Windows 真机实测中，v1.10.0 在 `codex exec --json` 发出首个 `thread.started` 的瞬间立即触发 `codex://threads/<sessionId>`，但此时 `codex exec` 正持有 `~/.codex/thread-writer-locks/<id>.lock` 且 `~/.codex/sessions/.../rollout-*-<id>.jsonl` 尚未完成落盘与索引，导致 Codex 桌面端弹出红框报错：`继续聊天未成功 / thread not loaded: <uuid>`。

## 修复内容

- **延迟拉起 Codex 桌面端（彻底避免 `thread not loaded`）**：`scripts/cast.mjs` 在 `codex exec` 运行期间不再提前触发 `codex://threads/<sessionId>`；改为等进程退出后，轮询确认 `~/.codex/sessions` 下对应 rollout 文件已落盘且非空并留出短暂索引缓冲，再自动打开 Codex 桌面端。
- **执行中改为默认打开 UTF-8 实时监控窗**：Windows 下 `--view auto` 启动瞬间生成带 UTF-8 BOM 的 `.work-together/cast/<runId>/watch.ps1` 并打开独立监控窗（兼容中文目录名、无 GBK 乱码），零延迟滚动展示思考/命令/文件变更/回复，执行结束后自动停止阻塞并打印 `codex://` 链接与 `codex resume` 命令。
- **运行中 `open` 防踩锁**：当任务仍在运行且进程存活时，调用 `cast.mjs open` 自动改为打开实时监控窗并提示原因，避免再次触发 `thread not loaded`（传 `--force-app` 才强制尝试拉起桌面端）。
- **文档与 FAQ 补充**：更新 `SKILL.md`、`references/gemini-gpt.md`、`references/faq.md`、`README.md` 与 `HANDOFF.md`。

## 验证与发布

- `tests/gemini-cast.test.mjs` **6/6 通过**（新增验证 `openWindow` → `exec_finished` → `openUrl` 严格顺序、`findCodexRolloutFile` / `waitForCodexThreadReady` 与 `openRun` 运行中保护）。
- 原有 v1 + startup 回归 **38/38 通过**；未改动的 `team`/`gitee` 延续 v1.9.0 的 27/27 基线。
- 本机双目录同步一致：`C:\Users\lenovo\.codex\skills\work-together` 与 `C:\Users\lenovo\.gemini\config\skills\work-together`（35 文件，`cast.mjs` SHA256 一致）。
- SkillHub `1.10.1` 已通过官方 CLI 提交：`skillId=284961`，`versionId=611821`，`fileCount=35`，`ok=true`（提交时审核/安全扫描 `pending`）。
