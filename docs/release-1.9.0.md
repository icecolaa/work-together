# v1.9.0 Gemini 统筹与 GPT 场景协同发布记录

日期：2026-12-11（Asia/Shanghai）。

面向「无 Claude、有 Gemini + GPT」的协作场景，本次升级将 Gemini 提升为一等统筹方，并新增零依赖 `scripts/cast.mjs` 与 5 套可自定义场景模板（`skills/work-together/scenes/`），同时 100% 保留原有五款免费桌面执行器、team 多 worktree 集成与可选 Gitee 同步能力：

- **Gemini 一等统筹支持**：`executors.mjs`、`core.mjs`、`workflow.mjs`、`team-core.mjs`、`team.mjs`、`team-runtime.mjs`、`desktop-lifecycle.ps1` 与 `start-desktops.ps1` 全面支持 `coordinator: "gemini"`（含 `antigravity` / `gemini-cli` 别名）；Gemini 主持时五款免费桌面全可用，启动脚本自动检测 `plan.json` 与 `.work-together/team.config.json`；`workflow.mjs takeover` 支持 `gemini` 与 `codex` 双向移交。
- **Gemini + GPT（Codex CLI）五大场景协同**：
  - `scenes/plan.md`（独立出方案，防锚定）
  - `scenes/check.md`（顾问审方案，只读查代码）
  - `scenes/work.md`（派活执行，支持 `--files` 指纹越界检测退出码 2 与 `--worktree` 隔离）
  - `scenes/review.md`（分级限轮审改动：高/中/低分级、不报风格、限 2 轮防死循环、`--round 2 --session` 自动切换轻量复核、无合并否决权）
  - `scenes/ask.md`（快问 / 第二意见）
  - `scripts/cast.mjs`：提供 `show` / `doctor` / `scenes` / `run` 子命令，支持 `--me` 防自调、`--model` / `--effort` 临时覆写、`--dry-run` 零额度预览、`.work-together/scenes/*.md` 项目级自定义扩展及 `.work-together/cast/<runId>/` 本地留痕。
- **文档与多端安装**：新增 `skills/work-together/references/gemini-gpt.md`，同步更新 `SKILL.md`、`README.md`、`skills/work-together/README.md`、`prompts/ai-collaboration.md`、`references/operations.md`、`references/faq.md` 与 `HANDOFF.md`；同步安装至本机 `~/.codex/skills/work-together` 与 `~/.gemini/config/skills/work-together`。

## 验证记录

- 自动化测试 **70/70 通过**（0 fail、0 skip）：
  - `tests/gemini-cast.test.mjs`：5/5 通过
  - v1 回归套件（`core`/`cross-platform`/`executors`/`model-policy`/`qoder`/`takeover`/`verification`/`visibility`）：37/37 通过
  - `tests/startup.test.mjs`：1/1 通过（内部 27 个 PowerShell 场景）+ Gemini 别名/选择专项断言通过
  - `tests/gitee.test.mjs`：12/12 通过（串行）
  - `tests/team.test.mjs`：15/15 通过（串行）
- 本机现场预检：`node skills/work-together/scripts/cast.mjs show`、`doctor`（识别 `codex-cli 0.174.0-alpha.17`）与 `run review --dry-run` 全部通过。
- 文档相对链接校验全部通过、`git diff --check` 通过。
- 本机双目录同步一致：`C:\Users\lenovo\.codex\skills\work-together` 与 `C:\Users\lenovo\.gemini\config\skills\work-together` 均为 35 文件，`SKILL.md` SHA256 一致。

## SkillHub 提交

- 官方 CLI `--dry-run` 预检通过后提交至现有账号 `user_5dea5c46`：`skillId=284961`，`version=1.9.0`，`versionId=599640`，`fileCount=35`，`ok=true`。
- 提交时 `reviewStatus` / `contentAuditStatus` / `securityScanStatus` 均为 `pending`，审核结果以平台实时状态为准。
- [SkillHub 页面](https://skillhub.cn/skills/user_5dea5c46/work-together)。原始响应保存在本地忽略文件 `.local/skillhub-190-publish.json`。
