#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {spawnSync, execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fingerprint, boundaryChanges, ownedPath, atomicJson} from './core.mjs';
import {EXECUTOR_ORDER, normalizeCoordinator, family, coordinatorLabel} from './executors.mjs';

const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILTIN_SCENES_DIR = path.join(SKILL_DIR, 'scenes');
const ROUND2_MARKER = /^===\s*再来一轮\s*===$/m;
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export function parseSceneMarkdown(id, raw, sourcePath) {
  const normalized = raw.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!match) throw Error(`场景文件缺少 frontmatter：${sourcePath}`);
  const meta = {};
  for (const line of match[1].split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(':');
    if (idx < 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const val = trimmed.slice(idx + 1).trim();
    if (val === 'true') meta[key] = true;
    else if (val === 'false') meta[key] = false;
    else if (/^\d+$/.test(val)) meta[key] = Number(val);
    else meta[key] = val;
  }
  const body = match[2].trim();
  const split = body.split(ROUND2_MARKER);
  return {
    id,
    no: typeof meta.no === 'number' ? meta.no : 99,
    name: meta.name || id,
    say: meta.say || '',
    gist: meta.gist || '',
    when: meta.when || '',
    access: meta.access === 'write' ? 'write' : 'read',
    effort: VALID_EFFORTS.includes(meta.effort) ? meta.effort : 'high',
    maxRounds: typeof meta.max_rounds === 'number' && meta.max_rounds >= 1 ? meta.max_rounds : 1,
    prefer: typeof meta.prefer === 'string' ? meta.prefer.split(/\s+/).filter(Boolean) : ['codex'],
    diff: meta.diff === true,
    taskHint: meta.task || '',
    after: meta.after || '核实返回结论后再采纳。',
    promptRound1: split[0].trim(),
    promptRound2: split[1] ? split[1].trim() : null,
    source: sourcePath
  };
}

export function loadScenes(root) {
  const dirs = [
    {dir: BUILTIN_SCENES_DIR, origin: 'builtin'},
    {dir: path.join(os.homedir(), '.work-together', 'scenes'), origin: 'user'},
    ...(root ? [{dir: path.join(root, '.work-together', 'scenes'), origin: 'project'}] : [])
  ];
  const map = new Map();
  for (const {dir, origin} of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      const id = entry.name.slice(0, -3).toLowerCase();
      const full = path.join(dir, entry.name);
      const scene = parseSceneMarkdown(id, fs.readFileSync(full, 'utf8'), full);
      scene.origin = origin;
      map.set(id, scene);
    }
  }
  return [...map.values()].sort((a, b) => a.no - b.no || a.id.localeCompare(b.id));
}

function quoteWinCmd(arg) {
  const s = String(arg);
  if (/[\r\n]/.test(s)) throw Error('CLI 参数不能包含换行符');
  if (!s.length || /[\s"&|<>^()!%]/.test(s)) return '"' + s.replace(/"/g, '\\"') + '"';
  return s;
}

export function spawnCli(bin, args, {cwd, input, timeoutMs = 600000, env} = {}) {
  const options = {
    cwd,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: env || process.env
  };
  if (/\.(m?js|cjs)$/i.test(bin)) {
    return spawnSync(process.execPath, [bin, ...args], options);
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const commandLine = '"' + [bin, ...args].map(quoteWinCmd).join(' ') + '"';
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', commandLine], {
      ...options,
      windowsVerbatimArguments: true
    });
  }
  return spawnSync(bin, args, options);
}

export function resolveCodexBin(explicitBin) {
  const configured = explicitBin || process.env.WT_CAST_CODEX_BIN;
  if (configured) {
    const resolved = path.resolve(configured);
    if (fs.existsSync(resolved)) return resolved;
    return configured;
  }
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, ['codex'], {encoding: 'utf8', windowsHide: true, timeout: 5000});
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (process.platform === 'win32') {
    return lines.find(l => /\.(exe|cmd|bat)$/i.test(l)) || lines[0] || null;
  }
  return lines[0] || null;
}

export function probeCodex(explicitBin) {
  const bin = resolveCodexBin(explicitBin);
  if (!bin) return {available: false, bin: null, version: null, error: '未在 PATH 中找到 codex CLI'};
  const res = spawnCli(bin, ['--version'], {timeoutMs: 10000});
  if (res.error) return {available: false, bin, version: null, error: res.error.message};
  const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
  if (res.status !== 0) return {available: false, bin, version, error: (res.stderr || res.stdout || `exit ${res.status}`).trim()};
  return {available: true, bin, version, error: null};
}

function safeGit(cwd, gitArgs) {
  try {
    return {
      ok: true,
      out: execFileSync('git', ['--literal-pathspecs', ...gitArgs], {
        cwd, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
      }).trim()
    };
  } catch (error) {
    return {ok: false, out: '', error: String(error.stderr || error.message || error).trim()};
  }
}

export function collectDiffContext(cwd, {base, commit, maxChars = 24000} = {}) {
  const parts = [];
  const status = safeGit(cwd, ['status', '--short']);
  if (!status.ok) return null;
  if (status.out) parts.push('### git status --short\n' + status.out);
  let diffArgs;
  if (commit) diffArgs = ['show', '--stat', '--patch', commit];
  else if (base) diffArgs = ['diff', `${base}...HEAD`];
  else diffArgs = ['diff', 'HEAD'];
  const statArgs = commit ? ['show', '--stat', '--format=oneline', commit] : base ? ['diff', '--stat', `${base}...HEAD`] : ['diff', '--stat', 'HEAD'];
  const stat = safeGit(cwd, statArgs);
  if (stat.ok && stat.out) parts.push('### 变更统计\n' + stat.out);
  const diff = safeGit(cwd, diffArgs);
  if (diff.ok && diff.out) {
    const clipped = diff.out.length > maxChars
      ? diff.out.slice(0, maxChars) + `\n\n[diff 已截断，共 ${diff.out.length} 字符；请直接在工作目录读取完整文件]`
      : diff.out;
    parts.push('### git diff\n```diff\n' + clipped + '\n```');
  }
  return parts.length ? parts.join('\n\n') : '当前工作区相对 HEAD 暂无已跟踪变更（如有未跟踪文件，请先查看工作区）。';
}

export function extractCodexOutput(stdout, replyFile) {
  let sessionId = null;
  const agentMessages = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const event = JSON.parse(trimmed);
      if (!sessionId) sessionId = event.thread_id || event.session_id || event.session?.id || null;
      if (event.item?.type === 'agent_message' && typeof event.item.text === 'string') agentMessages.push(event.item.text);
      else if (event.type === 'agent_message' && typeof event.text === 'string') agentMessages.push(event.text);
      else if (event.msg?.type === 'agent_message' && typeof event.msg.message === 'string') agentMessages.push(event.msg.message);
    } catch {}
  }
  let reply = '';
  if (replyFile && fs.existsSync(replyFile)) {
    reply = fs.readFileSync(replyFile, 'utf8').trim();
  }
  if (!reply && agentMessages.length) reply = agentMessages.at(-1).trim();
  if (!reply) reply = String(stdout || '').trim();
  return {sessionId, reply};
}

export function buildCastPlan({
  root,
  sceneId,
  task,
  me = process.env.WT_COORDINATOR || 'gemini',
  target = 'codex',
  model,
  effort,
  round = 1,
  session,
  files = [],
  worktree = false,
  diff = false,
  base,
  commit,
  sandboxOverride
}) {
  const resolvedRoot = fs.realpathSync(root);
  const scenes = loadScenes(resolvedRoot);
  const scene = scenes.find(s => s.id === String(sceneId || '').toLowerCase());
  if (!scene) throw Error(`未知场景：${sceneId}；可用场景：${scenes.map(s => s.id).join(', ')}`);

  const coordinator = normalizeCoordinator(me);
  const normalizedTarget = normalizeCoordinator(target);
  if (normalizedTarget !== 'codex') {
    throw Error(`cast.mjs 目前直接调度 codex（GPT CLI）；桌面执行器（${EXECUTOR_ORDER.join(' / ')}）请使用 workflow.mjs 或 team.mjs`);
  }
  if (family(coordinator) === family(normalizedTarget)) {
    throw Error(`主助手（${coordinator}）不能调用同族成员（${normalizedTarget}），避免调到自己；请确认 --me 或改用 workflow.mjs / team.mjs 调度其他执行器`);
  }

  if (!Number.isInteger(round) || round < 1) throw Error('round 必须为正整数');
  if (round > scene.maxRounds) {
    throw Error(`场景 ${scene.id} 最多允许 ${scene.maxRounds} 轮（当前请求第 ${round} 轮），防止无限循环；请由主助手核实后直接拍板`);
  }
  if (!task || !String(task).trim()) throw Error(`场景 ${scene.id} 需要 --task 描述任务内容（提示：${scene.taskHint || '请说明目标与上下文'}）`);

  const finalEffort = effort || scene.effort;
  if (finalEffort && !VALID_EFFORTS.includes(finalEffort)) {
    throw Error(`effort 必须为 ${VALID_EFFORTS.join(' / ')}`);
  }

  const sandbox = sandboxOverride || (scene.access === 'write' ? 'workspace-write' : 'read-only');
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) {
    throw Error('sandbox 必须为 read-only / workspace-write / danger-full-access');
  }
  if (scene.access === 'read' && sandbox !== 'read-only' && !sandboxOverride) {
    throw Error(`只读场景 ${scene.id} 必须使用 read-only 沙箱`);
  }

  const ownedFiles = files.filter(Boolean);
  for (const f of ownedFiles) ownedPath(resolvedRoot, f);

  const sceneBody = round >= 2 && scene.promptRound2 ? scene.promptRound2 : scene.promptRound1;
  const sections = [
    `[work-together cast | 场景：${scene.name} (${scene.id}) | 第 ${round}/${scene.maxRounds} 轮]`,
    `主助手（统筹与最终验收方）：${coordinatorLabel(coordinator)}（${coordinator}）`,
    `被调用角色：GPT（codex CLI） · 沙箱权限：${sandbox}`,
    '',
    sceneBody,
    '',
    '## 本次任务说明',
    String(task).trim()
  ];
  if (ownedFiles.length) {
    sections.push('', '## 允许修改的文件/目录归属（严格禁止修改之外的路径）', ownedFiles.map(f => `- ${f}`).join('\n'));
  }
  const includeDiff = Boolean(diff || base || commit || scene.diff);
  if (includeDiff) {
    const diffText = collectDiffContext(resolvedRoot, {base, commit});
    if (diffText) sections.push('', '## 变更范围参考', diffText);
  }
  const prompt = sections.join('\n') + '\n';

  return {
    root: resolvedRoot,
    scene,
    coordinator,
    target: normalizedTarget,
    model: model || null,
    effort: finalEffort || null,
    round,
    session: session || null,
    sandbox,
    files: ownedFiles,
    worktree: Boolean(worktree),
    base: base || null,
    commit: commit || null,
    prompt
  };
}

export function buildCodexArgs(plan, {workDir, replyFile}) {
  const args = ['exec'];
  if (plan.session) {
    args.push('resume');
    if (plan.model) args.push('-m', plan.model);
    if (plan.effort) args.push('-c', `model_reasoning_effort=${plan.effort}`);
    args.push('--skip-git-repo-check', '--json', '-o', replyFile, plan.session, '-');
    return args;
  }
  args.push('-s', plan.sandbox, '-C', workDir, '--skip-git-repo-check', '--json', '-o', replyFile);
  if (plan.model) args.push('-m', plan.model);
  if (plan.effort) args.push('-c', `model_reasoning_effort=${plan.effort}`);
  args.push('-');
  return args;
}

export function runCast(options) {
  const plan = buildCastPlan(options);
  const runId = `${plan.scene.id}-r${plan.round}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`;
  const castDir = path.join(plan.root, '.work-together', 'cast', runId);
  const promptFile = path.join(castDir, 'prompt.md');
  const replyFile = path.join(castDir, 'reply.md');
  const eventsFile = path.join(castDir, 'events.jsonl');
  const metaFile = path.join(castDir, 'meta.json');

  let workDir = plan.root;
  let worktreeInfo = null;

  if (options.dryRun) {
    const previewArgs = buildCodexArgs(plan, {workDir, replyFile});
    return {
      ok: true,
      dryRun: true,
      runId,
      scene: plan.scene.id,
      sceneName: plan.scene.name,
      round: plan.round,
      maxRounds: plan.scene.maxRounds,
      coordinator: plan.coordinator,
      target: plan.target,
      model: plan.model,
      effort: plan.effort,
      sandbox: plan.sandbox,
      files: plan.files,
      worktree: plan.worktree,
      codexArgs: previewArgs,
      after: plan.scene.after,
      prompt: plan.prompt
    };
  }

  const probe = probeCodex(options.codexBin);
  if (!probe.available) throw Error(`codex CLI 不可用：${probe.error}`);

  fs.mkdirSync(castDir, {recursive: true});
  if (plan.worktree) {
    const top = safeGit(plan.root, ['rev-parse', '--show-toplevel']);
    if (!top.ok) throw Error('--worktree 需要在 Git 仓库内使用');
    const wtDir = path.join(castDir, 'worktree');
    const ref = plan.base || 'HEAD';
    const wtArgs = plan.scene.access === 'write'
      ? ['worktree', 'add', '-b', `wt/cast-${runId}`, wtDir, ref]
      : ['worktree', 'add', '--detach', wtDir, ref];
    const created = safeGit(plan.root, wtArgs);
    if (!created.ok) throw Error(`创建独立 worktree 失败：${created.error}`);
    workDir = wtDir;
    worktreeInfo = {path: wtDir, ref, branch: plan.scene.access === 'write' ? `wt/cast-${runId}` : null};
  }

  fs.writeFileSync(promptFile, plan.prompt, 'utf8');
  const shouldCheckBoundary = plan.files.length > 0 && plan.sandbox !== 'read-only';
  const before = shouldCheckBoundary ? fingerprint(workDir) : null;

  const codexArgs = buildCodexArgs(plan, {workDir, replyFile});
  const started = Date.now();
  const res = spawnCli(probe.bin, codexArgs, {
    cwd: workDir,
    input: plan.prompt,
    timeoutMs: options.timeoutMs || 600000
  });
  const durationMs = Date.now() - started;

  if (res.stdout) fs.writeFileSync(eventsFile, res.stdout, 'utf8');
  if (res.stderr) fs.writeFileSync(path.join(castDir, 'stderr.log'), res.stderr, 'utf8');

  const {sessionId, reply} = extractCodexOutput(res.stdout, replyFile);
  if (reply && !fs.existsSync(replyFile)) fs.writeFileSync(replyFile, reply + '\n', 'utf8');

  let changedFiles = [];
  let boundaryViolations = [];
  if (before) {
    const after = fingerprint(workDir);
    changedFiles = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => before[f] !== after[f]).sort();
    boundaryViolations = boundaryChanges(before, after, [{files: plan.files}], workDir).sort();
  }

  const ok = !res.error && res.status === 0 && boundaryViolations.length === 0;
  const result = {
    ok,
    exitCode: res.status,
    error: res.error ? res.error.message : res.status !== 0 ? (res.stderr || res.stdout || `codex exited with ${res.status}`).trim().slice(-2000) : boundaryViolations.length ? `存在归属清单外变更：${boundaryViolations.join(', ')}` : null,
    runId,
    scene: plan.scene.id,
    sceneName: plan.scene.name,
    round: plan.round,
    maxRounds: plan.scene.maxRounds,
    coordinator: plan.coordinator,
    target: plan.target,
    model: plan.model,
    effort: plan.effort,
    sandbox: plan.sandbox,
    workDir,
    worktree: worktreeInfo,
    sessionId,
    durationMs,
    promptFile: path.relative(plan.root, promptFile),
    replyFile: path.relative(plan.root, replyFile),
    metaFile: path.relative(plan.root, metaFile),
    changedFiles,
    boundaryViolations,
    after: plan.scene.after,
    reply
  };
  atomicJson(metaFile, result);
  return result;
}

export function inspectEnvironment({root, me = process.env.WT_COORDINATOR || 'gemini', codexBin} = {}) {
  const resolvedRoot = fs.realpathSync(root || process.cwd());
  const coordinator = normalizeCoordinator(me);
  const codex = probeCodex(codexBin);
  const scenes = loadScenes(resolvedRoot);
  const members = [
    {id: 'gemini', role: '统筹 / 探索 / 交互文案 / 前端 / 最终独立验收', self: family(coordinator) === 'gemini', channel: '当前聊天（Antigravity / Gemini）'},
    {id: 'codex', role: 'GPT 专家：独立出方案 / 顾问审方案 / 后端算法执行 / 分级审改动 / 快问', self: family(coordinator) === 'codex', available: codex.available, version: codex.version, bin: codex.bin, error: codex.error, channel: 'cast.mjs (codex CLI)'},
    ...EXECUTOR_ORDER.map(engine => ({
      id: engine,
      role: '免费桌面并发执行器（可选并行员工池）',
      self: family(coordinator) === family(engine),
      channel: 'workflow.mjs / team.mjs (桌面桥)'
    }))
  ];
  return {
    coordinator,
    coordinatorLabel: coordinatorLabel(coordinator),
    members,
    scenes: scenes.map(({id, no, name, say, gist, when, access, effort, maxRounds, diff, origin}) => ({
      id, no, name, say, gist, when, access, effort, maxRounds, diff, origin
    })),
    customScenesDir: path.join(resolvedRoot, '.work-together', 'scenes')
  };
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  const valueFlags = new Set(['--me', '--target', '--model', '--effort', '--round', '--session', '--files', '--task', '--task-file', '--base', '--commit', '--root', '--sandbox', '--timeout']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.has(arg)) {
      const val = argv[i + 1];
      if (val === undefined) throw Error(`参数缺值：${arg}`);
      flags[arg.slice(2)] = val;
      i++;
    } else if (arg.startsWith('--')) {
      flags[arg.slice(2)] = true;
    } else {
      positional.push(arg);
    }
  }
  return {flags, positional};
}

function printHelp() {
  console.log([
    'Work Together · Gemini 统筹 + GPT (Codex CLI) 场景调度',
    '',
    '用法：',
    '  node scripts/cast.mjs show [--me gemini] [--json]',
    '  node scripts/cast.mjs doctor [--json]',
    '  node scripts/cast.mjs scenes [--json]',
    '  node scripts/cast.mjs run <plan|check|work|review|ask|自定义场景> --task <内容或@文件> [选项]',
    '',
    '常用选项：',
    '  --me <gemini|codex|...>      声明当前主助手（默认 gemini），防止调用同族自己',
    '  --model <模型名>             临时覆盖 GPT 模型（如 gpt-5.4）',
    '  --effort <low|medium|high|xhigh>  覆盖推理深度',
    '  --round <1|2>                轮次（受场景 max_rounds 限制；review 第 2 轮自动轻量复核）',
    '  --session <thread_id>        复用上一轮 Codex 会话继续',
    '  --files <a,b>                work 场景声明文件归属，执行后自动指纹越界检测',
    '  --worktree                   在 .work-together/cast/<runId>/worktree 隔离执行',
    '  --diff / --base <ref> / --commit <sha>  附带 Git 变更上下文',
    '  --task-file <path>           从文件读取任务说明（也支持 --task @path）',
    '  --dry-run                    只预览组装提示词与命令，不真实调用模型',
    '  --json                       输出机器可读 JSON'
  ].join('\n'));
}

function main() {
  const {flags, positional} = parseArgs(process.argv.slice(2));
  const [cmd = 'help', ...rest] = positional;
  const root = flags.root ? path.resolve(flags.root) : process.cwd();

  if (cmd === 'help' || flags.help) { printHelp(); return; }

  if (cmd === 'show') {
    const info = inspectEnvironment({root, me: flags.me || process.env.WT_COORDINATOR || 'gemini'});
    if (flags.json) { console.log(JSON.stringify(info, null, 2)); return; }
    console.log(`主助手（你自己）：${info.coordinatorLabel}（${info.coordinator}）`);
    console.log('\n可用协同成员：');
    for (const m of info.members) {
      const tag = m.self ? ' [你自己]' : m.available === true ? ` [就绪: ${m.version || 'OK'}]` : m.available === false ? ` [未就绪: ${m.error}]` : '';
      console.log(`- ${m.id}${tag} — ${m.role}（${m.channel}）`);
    }
    console.log('\n内置与自定义场景：');
    for (const s of info.scenes) {
      console.log(`${s.no}. ${s.id}（${s.name}）[${s.access} | 最多${s.maxRounds}轮 | ${s.origin}] — ${s.gist}`);
      if (s.say) console.log(`   怎么说：「${s.say}」`);
    }
    console.log(`\n自定义场景目录：${info.customScenesDir}（放入 <name>.md 即可新增或覆盖）`);
    return;
  }

  if (cmd === 'doctor') {
    const codex = probeCodex();
    const gitStatus = safeGit(root, ['rev-parse', '--is-inside-work-tree']);
    const report = {codex, gitRepo: gitStatus.ok && gitStatus.out === 'true', root: fs.realpathSync(root)};
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log(`codex: ${codex.available ? `OK (${codex.version}) @ ${codex.bin}` : `不可用：${codex.error}`}\ngit: ${report.gitRepo ? 'OK' : '非 Git 仓库（--diff/--worktree 需在 Git 仓库内）'}`);
    if (!codex.available) process.exitCode = 1;
    return;
  }

  if (cmd === 'scenes') {
    const scenes = loadScenes(fs.realpathSync(root));
    if (flags.json) console.log(JSON.stringify(scenes, null, 2));
    else for (const s of scenes) console.log(`${s.no}. ${s.id} (${s.name}) [${s.access}, max_rounds=${s.maxRounds}, ${s.origin}] — ${s.gist}`);
    return;
  }

  if (cmd === 'run') {
    const sceneId = rest[0];
    let taskText = flags['task-file'] ? fs.readFileSync(path.resolve(flags['task-file']), 'utf8') : flags.task || '';
    if (taskText.startsWith('@') && fs.existsSync(path.resolve(taskText.slice(1)))) {
      taskText = fs.readFileSync(path.resolve(taskText.slice(1)), 'utf8');
    }
    const result = runCast({
      root,
      sceneId,
      task: taskText,
      me: flags.me || process.env.WT_COORDINATOR || 'gemini',
      target: flags.target || 'codex',
      model: flags.model,
      effort: flags.effort,
      round: flags.round ? Number(flags.round) : 1,
      session: flags.session,
      files: flags.files ? String(flags.files).split(',').map(s => s.trim()).filter(Boolean) : [],
      worktree: Boolean(flags.worktree),
      diff: Boolean(flags.diff),
      base: flags.base,
      commit: flags.commit,
      sandboxOverride: flags.sandbox,
      timeoutMs: flags.timeout ? Number(flags.timeout) : undefined,
      dryRun: Boolean(flags['dry-run'])
    });
    if (flags.json || flags['dry-run']) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`runId: ${result.runId} | 场景: ${result.sceneName} (${result.scene}) 第 ${result.round}/${result.maxRounds} 轮 | 耗时: ${result.durationMs}ms`);
      if (result.sessionId) console.log(`sessionId: ${result.sessionId}`);
      if (result.worktree) console.log(`worktree: ${result.worktree.path}${result.worktree.branch ? ` (${result.worktree.branch})` : ''}`);
      if (result.changedFiles?.length) console.log(`变更文件: ${result.changedFiles.join(', ')}`);
      if (result.boundaryViolations?.length) console.log(`越界告警: ${result.boundaryViolations.join(', ')}`);
      console.log(`输出留痕: ${result.replyFile}`);
      console.log(`\n--- GPT 回复 ---\n${result.reply || '(无文本输出)'}\n`);
      console.log(`主助手核实提醒：${result.after}`);
    }
    if (result.boundaryViolations?.length) process.exitCode = 2;
    else if (!result.ok) process.exitCode = 1;
    return;
  }

  throw Error(`未知 cast 子命令：${cmd}（运行 cast.mjs help 查看用法）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
