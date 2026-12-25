# v1.10.2 安全边界、调度锁、后台生命周期与 WebSocket 握手加固发布记录

日期：2026-12-25（Asia/Shanghai）。

## 协同背景

本版本由 Gemini 与 Codex（GPT）按 `work-together` 完整协同流程完成：`check` 审校方案 → 独立 worktree `work` 派活实施 → 独立 diff 验收合入 → 2 轮 `review` 复核收口，重点解决真实使用中的参数误解析、路径/转义边界、后台状态失步、验收依据校验与并发锁恢复风险。

## 主要改动

- **`scripts/cast.mjs` CLI 与执行生命周期加固**：
  - 严格参数白名单与缺值拦截：拒绝未知双/单横线参数（如 `--worktrees`、`-worktree`）、多余位置参数、值参数吞下一个参数（如 `--files --worktree` / `--files -worktree`）、非法正整数参数、空 `--files` 与无效 `--me`。
  - 路径、会话与 PowerShell 安全边界：`validateRunId` 与 `validateSessionId` 要求字母数字开头；新增 `resolveCastRoot` 复用 `ownedPath` 校验 `.work-together` 与 `cast` 父级符号链接并覆盖 `run`/`readRun`/`listRuns`；中文等非 ASCII 自定义场景自动降级为安全 ASCII slug `runId`；`escapePowerShellLiteral` 补齐 Windows PowerShell 弯单引号（`‘ ’ ‚ ‛`）转义并过滤换行；`openUrlInOs` 严格限定 `codex://threads/<safeId>`。
  - `--detach` 与 `watch` 闭环：后台启动前预校验 `buildCastPlan` 并规范化相对路径；父子进程通过 `stdin` 显式 `'go'` 握手交接 `runnerPid`，发布失败时发送 `abort` 并终止子进程、回写失败状态；`runCast` 终态先写 `meta.json` 再翻 `state.json`；异常兜底隔离刷新 `latest.json`/`LIVE.md`/`state.json`；`watchRun` 与 `watch.ps1` 增加截断重置和进程退出有界返回；返回跟进命令用单引号安全附带 `--root`。
  - 补齐 `--approval on-request`，修复启动日志 `第 1/undefined 轮`，同步 `printHelp()`。
- **`scripts/cdp.mjs` WebSocket 握手超时**：
  - `Desktop.connect()` 增加可配置握手超时（默认 `10000ms`），握手成功/超时/提前关闭/报错时完整清理事件监听与定时器并关闭异常连接；支持注入 `fetch`/`WebSocket` 便于无端口单测。
- **`scripts/core.mjs` 与 `scripts/workflow.mjs` 落盘与锁/验收防线**：
  - `atomicJson` 改用同目录唯一随机临时文件 + `wx` 排他创建，针对 Windows `EPERM`/`EBUSY`/`EACCES` 短退避重试并在失败时清理临时文件。
  - `workflow.mjs verify` 读取 `planFile` 前重新规范化并校验 `planHash`，防止运行后扩大归属清单绕过边界检测。
  - `workflow.mjs` 统一保守锁判活 `inspectLock`（`EPERM` 与空/损坏锁视作活跃，仅 `ESRCH` 判死）；建锁改用预写临时文件 + `linkSync` 消除 0 字节窗口；`--resume` 回收旧锁采用原子 `renameSync` + PID 精确核对防并发误删新锁；退出清理前核对锁所有者 PID。
  - 消费 `controls/<id>.json` 强制校验 `c.sessionId || c.visibility?.sessionId` 与当前 `j.sessionId` 一致；修正 `takeover` 双重否定文案。
- **测试与文档同步**：
  - 新增 `tests/cdp-connect.test.mjs`，扩充 `tests/gemini-cast.test.mjs`、`tests/verification.test.mjs`、`tests/takeover.test.mjs` 与 `tests/core.test.mjs`（为改动到的测试补齐临时目录自动清理）。
  - 同步 `README.md`、`HANDOFF.md`、`skills/work-together/references/operations.md` 及 `skills/work-together/scenes/*.md`（去除硬编码 `（Gemini）` 称呼）。

## 验证

- `git diff --check` 通过。
- 全量 `npm test`：**87/87 通过**（0 fail、0 skip，较 v1.10.1 的 71 项净增 16 项回归用例）。
- 本机双目录同步一致：`C:\Users\lenovo\.codex\skills\work-together` 与 `C:\Users\lenovo\.gemini\config\skills\work-together`。
