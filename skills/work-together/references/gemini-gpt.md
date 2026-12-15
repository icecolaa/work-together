# Gemini 统筹 + GPT（Codex CLI）场景协同指南

面向**没有 Claude、但拥有 Gemini（如 Antigravity / Gemini CLI）与 GPT（本机 `codex` CLI）**的协作场景，同时无缝保留原有 5 款免费桌面执行器（ZCode、Qoder 双区、WorkBuddy 双区）作为可选并发员工池。

## 1. 无 Claude 时的角色分工

| 角色 | 担当模型 / 工具 | 最擅长的事 |
|---|---|---|
| **总导演 / 老板（统筹与验收）** | **Gemini**（Antigravity / Gemini CLI，配置中写 `coordinator: "gemini"`） | 目标拆解、全仓探索、交互与文案、前端视角、对比综合方案、逐条核实改动与最终拍板 |
| **专家顾问 / 工程主力 / 审稿人** | **GPT**（本机 `codex` CLI，通过 `scripts/cast.mjs` 调度） | 独立出第二套方案、只读查代码审方案（专克发散）、后端/算法/脚本/测试执行、严格分级代码审查、卡壳快问 |
| **免费并发员工池（按需叠加）** | **ZCode / Qoder 双区 / WorkBuddy 双区**（通过 `workflow.mjs` / `team.mjs` 调度） | 跨模块并行写代码、多文稿生产、独立 worktree 并发任务；Gemini 统筹时五款全部可用且永不冲突 |

核心原则：**主助手（Gemini）拥有目标、取舍和最终结论**；只在用户点名或同意时调用 GPT 或桌面员工；GPT 的一切方案、质疑和审查结论都是线索而非圣旨，必须回代码核实后再采纳。

## 2. 预检与查看成员

```powershell
node <skill>/scripts/cast.mjs show --me gemini
node <skill>/scripts/cast.mjs doctor
```

- `show` 自动检测本机 `codex` CLI 版本与路径、列出全部 5 个内置场景及自定义场景目录，并标出 `[你自己]` 防止自调。
- 如主助手不是 Gemini（例如在 Codex 聊天里），用 `--me codex`；同族自调会被脚本直接拦截。

## 3. 五大协同场景

### 场景 1：`plan`（独立出方案，防锚定）
- **什么时候用**：架构设计、重大重构、关键技术选型，想听两种真正独立的思路。
- **核心纪律**：传给 GPT 的 `--task` **只写原始需求、客观事实与硬约束，禁止贴入 Gemini 自己已经想好的方案**，避免锚定效应。Gemini 同时自己研究并起草方案，最后对比共识、分歧与代码证据综合拍板。
```powershell
node <skill>/scripts/cast.mjs run plan --me gemini --task-file .work-together/brief.md
```

### 场景 2：`check`（顾问审方案，只读查错）
- **什么时候用**：Gemini 起草完方案（尤其涉及较大改动或跨模块优化）后、动手写代码前。
- **核心纪律**：`read-only` 沙箱，要求 GPT 对照真实代码/配置/测试，按「事实出入 / 潜在风险 / 更稳替代建议 / 无法核实项」四栏反馈。Gemini 必须逐条回代码核实，不盲从也不硬扛。
```powershell
node <skill>/scripts/cast.mjs run check --me gemini --task-file .work-together/proposal.md
```

### 场景 3：`work`（派活执行，归属校验 + 可选 worktree）
- **什么时候用**：边界清楚的后端逻辑、复杂算法、脚本重构或测试编写，交给 GPT 执行，Gemini 同步负责交互/文案/前端与最终验收。
- **核心纪律**：
  - 使用 `--files a,b` 声明允许修改的文件/目录，脚本在执行前后自动做文件指纹比对，越界修改以退出码 2 告警；
  - 使用 `--worktree` 在 `.work-together/cast/<runId>/worktree` 独立 Git worktree 中执行，不污染主工作区；
  - GPT 交回只是 `exec_done`，Gemini 必须读真实 diff、核对归属并运行独立检查。
```powershell
node <skill>/scripts/cast.mjs run work --me gemini --files "src/engine.mjs,tests/engine.test.mjs" --worktree --task-file .work-together/task-work.md
```

### 场景 4：`review`（分级限轮审改动，最多 2 轮）
- **什么时候用**：改动完成、提交或发布前，请 GPT 从工程角度独立复核。
- **核心纪律**：
  - 自动附带 `git status` + `git diff`（可用 `--base main` 或 `--commit <sha>` 指定范围），`read-only` 沙箱；
  - 严格按 **[高 / 中 / 低]** 分级，不报代码风格吹毛求疵，每条必须说明在当前用法下怎么发生，同根因合并；
  - **限最多 2 轮（`max_rounds: 2`）**：第 1 轮找问题；第 2 轮加 `--round 2`（可选 `--session <第1轮sessionId>` 续聊），脚本自动切换到轻量复核提示，只查已修项是否修全以及有无新的高/中风险，不翻旧账、不争已结案项；第 3 轮会被脚本直接拦截防死循环；
  - 审稿人无合并/否决权，仅提供线索，由 Gemini 核实并决定改不改。
```powershell
# 第 1 轮审查
node <skill>/scripts/cast.mjs run review --me gemini --diff --task "目标：新增 Gemini 统筹与 cast 场景调度"
# 修复后第 2 轮轻量复核（复用第 1 轮会话）
node <skill>/scripts/cast.mjs run review --me gemini --round 2 --session <sessionId> --diff --task "已按第 1 轮清单修复 #1 和 #2，#3 按设计保留"
```

### 场景 5：`ask`（快问 / 第二意见）
- **什么时候用**：卡在某个 bug、拿不准取舍，只想快速问 GPT 一句。
```powershell
node <skill>/scripts/cast.mjs run ask --me gemini --task "在 Windows Node 22 下 spawn .cmd 脚本如何避免引号转义问题？"
```

## 4. 实时看到 Codex 执行过程（执行中实时监控窗 + 完成后自动直达桌面端）

`cast.mjs` 采用异步流式执行（Windows 自动直连 `codex.exe`），不再黑盒干等，并专门规避了 `codex exec` 持锁期间提前打开桌面端会触发 `thread not loaded` 的坑：

1. **执行中零延迟实时监控窗（Windows 默认 `--view auto` / `--view window` / `--view both`）**：
   - `codex exec --json` 吐出的每一步**思考（reasoning）、Shell 命令及退出码、文件变更、工具调用、待办进度、阶段回复与报错重连**都会实时写入：
     - `.work-together/cast/<runId>/progress.log`（带时间戳的纯文本时间线）
     - `.work-together/cast/<runId>/LIVE.md`（实时 Markdown 看板，含状态、`codex://` 链接、时间线）
     - `.work-together/cast/<runId>/state.json` 与 `.work-together/cast/latest.json`
   - Windows 上默认通过 UTF-8 BOM 的 `watch.ps1` 自动弹出独立实时监控窗口（完美兼容中文目录名，无乱码），零延迟滚动展示每一步；执行结束时自动显示状态、`codex://` 链接与 `codex resume` 命令并停止阻塞。
   - 传入 `--detach` 可后台启动并立刻返回 `runId`，随后用 `watch` / `status` / `open` 随时跟进。
2. **完成后自动直达 Codex 桌面端（防 `thread not loaded`）**：
   - `codex exec` 运行期间会持有 `~/.codex/thread-writer-locks/<id>.lock` 且会话文件尚未完全落盘，此时打开 `codex://threads/<sessionId>` 会导致 Codex 桌面端报错 `thread not loaded`。
   - 因此 `cast.mjs` 会在 `codex exec` **退出并确认 `~/.codex/sessions` 会话文件已落盘、留出短暂索引缓冲后**，才自动打开 `codex://threads/<sessionId>` 跳到 Codex 桌面端完整会话。
   - 若在运行期间手动调用 `cast.mjs open [runId]`，脚本会自动检测进程存活并改开实时监控窗（防止触发 `thread not loaded`）；确需强制尝试才传 `--force-app`。
3. **交互式终端接管（`open --tui`）**：
   - 如希望直接在终端里实时看完整 TUI 或亲自回答审批/继续追问，运行 `node <skill>/scripts/cast.mjs open [runId] --tui`（或手动执行 `codex resume <sessionId>`）。

```powershell
# 同时拉起 Codex 桌面端会话 + 弹出实时进度监控窗
node <skill>/scripts/cast.mjs run work --me gemini --view both --files "src/a.mjs" --task-file .work-together/task.md
# 后台启动并用 watch 实时跟踪
node <skill>/scripts/cast.mjs run review --me gemini --diff --detach --task "审一下本次改动"
node <skill>/scripts/cast.mjs watch
node <skill>/scripts/cast.mjs status
node <skill>/scripts/cast.mjs open          # 跳到 Codex 桌面端该会话
node <skill>/scripts/cast.mjs open --tui    # 打开交互式 codex resume 窗口
node <skill>/scripts/cast.mjs list          # 查看最近所有运行与 codex:// 链接
```

> 自动化测试或无人值守环境可传 `--view none` / `--no-open`（或环境变量 `WT_CAST_NO_OPEN=1`），只写实时日志不弹窗。

## 5. 临时换模型、审批策略、预览与留痕

- **临时覆盖模型 / 推理深度 / 审批策略**：任意场景都可以加 `--model <模型名>`（如 `--model gpt-5.4`）、`--effort <low|medium|high|xhigh>` 与 `--approval <never|on-request|auto-review>`。
- **零额度预览**：加 `--dry-run` 只组装完整提示词、沙箱策略和 CLI 参数并输出 JSON，不发起真实调用。
- **本地留痕**：每次运行把 `prompt.md`、`reply.md`、`events.jsonl`、`progress.log`、`LIVE.md`、`state.json`、`meta.json` 存放在 `.work-together/cast/<runId>/`，不进入 Git，主对话只保留紧凑结论。

## 6. 自定义场景扩展

在当前项目的 `.work-together/scenes/<场景名>.md`（项目级，优先级最高）或 `~/.work-together/scenes/<场景名>.md`（用户全局）放置带 frontmatter 的 Markdown 文件即可新增或覆盖内置场景，例如新建 `backend.md` 或 `security.md`：

```markdown
---
no: 6
name: 安全审计
say: 让 GPT 做一次安全审计
gist: 专注鉴权、注入、密钥泄漏与权限越界排查
when: 涉及外部输入、命令行调用或凭据处理前
access: read
effort: high
max_rounds: 1
prefer: codex
diff: true
task: 待审计模块与边界假设
after: 逐条回代码复现确认，仅修复真实成立的风险点。
---
你是安全审计顾问，只读排查……
```

放好后运行 `node <skill>/scripts/cast.mjs scenes` 即可看到新场景并直接 `run security` 调用。

## 7. 与原有桌面并发（workflow / team）配合使用

Gemini 作为统筹方时，可以在同一项目里按需要组合：
1. 用 `cast.mjs` 调 **GPT (`codex`)** 做方案共创（`plan`/`check`）、核心后端/算法（`work`）与交付前审改动（`review`）；
2. 用 `workflow.mjs`（`plan.json` 写 `"coordinator": "gemini"`）或 `team.mjs`（`team.mjs init --coordinator gemini`）同时调度 **ZCode / Qoder 双区 / WorkBuddy 双区**五款免费桌面员工并行处理跨模块文件或批量任务；
3. 如果此前由 Codex 主持的 `workflow` 任务中断或没额度，Gemini 聊天可以直接运行 `node <skill>/scripts/workflow.mjs takeover gemini` 接管后续跟进与独立验收。
