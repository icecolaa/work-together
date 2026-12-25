import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {validatePlan} from '../skills/work-together/scripts/core.mjs';
import {EXECUTOR_ORDER, candidates, normalizeCoordinator, validCoordinator, coordinatorLabel, family} from '../skills/work-together/scripts/executors.mjs';
import {validateTeamPlan} from '../skills/work-together/scripts/team-core.mjs';
import {git} from '../skills/work-together/scripts/team-workspace.mjs';
import {
  loadScenes, buildCastPlan, buildCodexArgs, runCast, inspectEnvironment,
  formatCodexEvent, listRuns, readRun, openRun, watchRun, codexDeeplink,
  findCodexRolloutFile, waitForCodexThreadReady, openUrlInOs, openCodexTuiWindow, escapePowerShellLiteral
} from '../skills/work-together/scripts/cast.mjs';

const scriptsDir = fileURLToPath(new URL('../skills/work-together/scripts/', import.meta.url));
const workflowScript = path.join(scriptsDir, 'workflow.mjs');
const teamScript = path.join(scriptsDir, 'team.mjs');
const castScript = path.join(scriptsDir, 'cast.mjs');

function tempDir(t) {
  const tmp = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(tmp, 'wt-gemini-'));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync(dir)), tmp);
    fs.rmSync(dir, {recursive: true, force: true, maxRetries: 10});
  });
  return dir;
}

function makeMockCodexBin(dir) {
  const mockFile = path.join(dir, 'mock-codex.mjs');
  fs.writeFileSync(mockFile, `
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('codex-cli 0.999.0-mock'); process.exit(0); }
const stdin = fs.readFileSync(0, 'utf8');
const outIdx = args.indexOf('-o');
const outFile = outIdx >= 0 ? args[outIdx + 1] : null;
const cwdIdx = args.indexOf('-C');
const workDir = cwdIdx >= 0 ? args[cwdIdx + 1] : process.cwd();
console.log(JSON.stringify({type: 'thread.started', thread_id: 'thr_mock_123'}));
console.log(JSON.stringify({type: 'turn.started'}));
console.log(JSON.stringify({type: 'item.completed', item: {type: 'reasoning', text: '检查目标路径与边界'}}));
console.log(JSON.stringify({type: 'item.started', item: {type: 'command_execution', command: 'git status --short'}}));
console.log(JSON.stringify({type: 'item.completed', item: {type: 'command_execution', command: 'git status --short', exit_code: 0, aggregated_output: 'clean'}}));
const writeMatch = stdin.match(/MOCK_WRITE:([^\\s]+)/);
if (writeMatch) {
  const target = path.join(workDir, writeMatch[1]);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'written-by-mock-gpt\\n');
  console.log(JSON.stringify({type: 'item.completed', item: {type: 'file_change', changes: [{kind: 'add', path: writeMatch[1]}]}}));
}
const reply = 'MOCK_GPT_OK | args=' + JSON.stringify(args.filter(a => a !== outFile && a !== workDir)) + ' | len=' + stdin.length;
if (outFile) fs.writeFileSync(outFile, reply + '\\n');
console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: reply}}));
console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 120, cached_input_tokens: 40, output_tokens: 30}}));
`.trim() + '\n');
  return mockFile;
}

test('Gemini 作为一等统筹方：别名规范化、五款桌面全可用、workflow/team 计划校验通过', t => {
  const root = tempDir(t);
  assert.equal(normalizeCoordinator('gemini'), 'gemini');
  assert.equal(normalizeCoordinator('Antigravity'), 'gemini');
  assert.equal(normalizeCoordinator('gemini-cli'), 'gemini');
  assert.equal(normalizeCoordinator('GPT'), 'codex');
  assert.equal(validCoordinator('gemini'), true);
  assert.equal(validCoordinator('antigravity'), true);
  assert.equal(family('antigravity'), 'gemini');
  assert.equal(coordinatorLabel('gemini'), 'Gemini');
  assert.deepEqual(candidates('auto', 'gemini'), EXECUTOR_ORDER);

  const wfPlan = validatePlan({
    coordinator: 'antigravity',
    engine: 'auto',
    concurrency: 2,
    tasks: [{id: 't1', files: ['out/a.md'], prompt: '写文件', acceptance: ['存在']}]
  }, root);
  assert.equal(wfPlan.coordinator, 'gemini');

  const teamPlan = validateTeamPlan({
    coordinator: 'gemini',
    scope: ['out'],
    tasks: [{id: 't1', files: ['out/a.md'], prompt: '写文件', acceptance: ['存在']}]
  }, root);
  assert.equal(teamPlan.coordinator, 'gemini');
  assert.equal(teamPlan.agents.length, 5);
});

test('workflow takeover 支持双向切换至 gemini 与 codex，并拦截同族接管', t => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, '.work-together'), {recursive: true});
  fs.writeFileSync(path.join(dir, '.work-together', 'state.json'), JSON.stringify({
    engine: 'auto',
    coordinator: 'codex',
    planFile: path.join(dir, 'plan.json'),
    jobs: {a: {id: 'a', status: 'exec_done', engine: 'zcode', sessionId: 's1'}}
  }));

  const out1 = execFileSync(process.execPath, [workflowScript, 'takeover', 'gemini'], {cwd: dir, encoding: 'utf8'});
  assert.match(out1, /主持方已从 codex 移交给 gemini/);
  assert.match(out1, /无(?:非)?同族不可自验/);
  let state = JSON.parse(fs.readFileSync(path.join(dir, '.work-together', 'state.json'), 'utf8'));
  assert.equal(state.coordinator, 'gemini');

  assert.throws(
    () => execFileSync(process.execPath, [workflowScript, 'takeover', 'antigravity'], {cwd: dir, encoding: 'utf8', stdio: 'pipe'}),
    /同族/
  );

  const out2 = execFileSync(process.execPath, [workflowScript, 'takeover', 'codex'], {cwd: dir, encoding: 'utf8'});
  assert.match(out2, /主持方已从 gemini 移交给 codex/);
  state = JSON.parse(fs.readFileSync(path.join(dir, '.work-together', 'state.json'), 'utf8'));
  assert.equal(state.coordinator, 'codex');
  assert.equal(state.coordinatorHistory.length, 2);
});

test('team init --coordinator gemini 生成 Gemini 统筹配置', t => {
  const dir = tempDir(t);
  const out = execFileSync(process.execPath, [teamScript, 'init', '--coordinator', 'antigravity'], {cwd: dir, encoding: 'utf8'});
  assert.match(out, /coordinator=gemini/);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.work-together', 'team.config.json'), 'utf8'));
  assert.equal(cfg.coordinator, 'gemini');
});

test('cast.mjs 场景加载、自定义覆盖、防自调、限轮与第二轮提示切换', t => {
  const root = tempDir(t);
  const builtin = loadScenes(root);
  assert.deepEqual(builtin.map(s => s.id), ['plan', 'check', 'work', 'review', 'ask']);

  const customDir = path.join(root, '.work-together', 'scenes');
  fs.mkdirSync(customDir, {recursive: true});
  fs.writeFileSync(path.join(customDir, 'security.md'), '---\nno: 6\nname: 安全审计\naccess: read\neffort: high\nmax_rounds: 1\n---\n只读排查安全风险。\n');
  const withCustom = loadScenes(root);
  assert.ok(withCustom.some(s => s.id === 'security' && s.origin === 'project'));

  assert.throws(() => buildCastPlan({root, sceneId: 'ask', task: 'hi', me: 'codex', target: 'codex'}), /不能调用同族/);
  assert.throws(() => buildCastPlan({root, sceneId: 'ask', task: 'hi', me: 'gpt', target: 'codex'}), /不能调用同族/);
  assert.throws(() => buildCastPlan({root, sceneId: 'review', task: 'check', me: 'gemini', round: 3}), /最多允许 2 轮/);
  assert.throws(() => buildCastPlan({root, sceneId: 'plan', task: 'design', me: 'gemini', round: 2}), /最多允许 1 轮/);

  const r2 = buildCastPlan({root, sceneId: 'review', task: '已修复 #1', me: 'gemini', round: 2, session: 'thr_1', model: 'gpt-5.4', effort: 'medium', approval: 'never'});
  assert.match(r2.prompt, /这一轮只做轻量复核/);
  const resumeArgs = buildCodexArgs(r2, {workDir: root, replyFile: path.join(root, 'reply.md')});
  assert.equal(resumeArgs[0], 'exec');
  assert.equal(resumeArgs[1], 'resume');
  assert.ok(!resumeArgs.includes('-s'));
  assert.ok(!resumeArgs.includes('-C'));
  assert.ok(resumeArgs.includes('thr_1'));
  assert.ok(resumeArgs.includes('-m'));
  assert.ok(resumeArgs.includes('gpt-5.4'));
  assert.ok(resumeArgs.includes('model_reasoning_effort=medium'));
  assert.ok(resumeArgs.includes('approval_policy=never'));
});

test('非法参数和后台计划在启动执行器和创建目录前失败', t => {
  const root = tempDir(t);
  const marker = path.join(root, 'probed');
  const bin = path.join(root, 'unexpected.mjs');
  fs.writeFileSync(bin, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'called');`);
  const env = {...process.env, WT_CAST_CODEX_BIN: bin, WT_CAST_NO_OPEN: '1', WT_COORDINATOR: 'gemini'};
  for (const [args, expected] of [
    [['run', 'ask', '--task', 'hi', '--worktrees'], /未知参数.*--worktrees/],
    [['run', 'ask', '--task', 'hi', '--dryrun'], /未知参数.*--dryrun/],
    [['run', 'ask', '--task', 'hi', '--files', '--worktree'], /参数缺值.*--files/],
    [['run', 'ask', '--task', '--detach'], /参数缺值.*--task/],
    [['run', 'ask', '--task', 'hi', '--model'], /参数缺值.*--model/],
    [['run', 'ask', '--task', 'hi', '--round', '1.5'], /--round.*正整数/],
    [['run', 'ask', '--task', 'hi', '--timeout', 'NaN'], /--timeout.*正整数/],
    [['run', 'ask', '--task', 'hi', '--timeout', '0'], /--timeout.*正整数/],
    [['list', '--limit', '-1'], /--limit.*正整数/],
    [['run', 'ask', '--task', 'hi', '--files', ', ,'], /--files.*空/],
    [['run', 'ask', '--task', 'hi', '--me', 'typo'], /--me.*typo/],
    [['run', 'ask', '--task', 'hi', '--run-id', '../bad'], /runId/],
    [['run', 'ask', '--detach', '--worktrees'], /未知参数/],
    [['run', 'ask', '--detach'], /需要 --task/],
    [['run', 'nonexistent', '--task', 'hi', '--detach'], /未知场景/],
    [['run', 'ask', '--task', 'hi', '--detach', '--session', 'bad&id'], /sessionId/]
  ]) {
    const result = spawnSync(process.execPath, [castScript, ...args], {cwd: root, encoding: 'utf8', env, timeout: 5000});
    assert.equal(result.status, 1, args.join(' '));
    assert.match(result.stderr, expected);
    assert.ok(!fs.existsSync(marker));
    assert.ok(!fs.existsSync(path.join(root, '.work-together')));
  }
});

test('on-request 覆盖新建与恢复会话，沙箱由场景默认或显式指定', t => {
  const root = tempDir(t);
  const options = {root, sceneId: 'ask', me: 'gemini', task: 'hi', approval: 'on-request'};
  assert.equal(buildCastPlan(options).sandbox, 'read-only');
  assert.equal(buildCastPlan({...options, sandboxOverride: 'workspace-write'}).sandbox, 'workspace-write');
  assert.throws(() => buildCastPlan({...options, sandboxOverride: 'typo'}), /sandbox/);
  for (const session of [undefined, 'thr_1']) {
    const args = buildCodexArgs(buildCastPlan({...options, session}), {workDir: root, replyFile: 'reply.md'});
    const idx = args.indexOf('approval_policy=on-request');
    assert.ok(idx > 0);
    assert.equal(args[idx - 1], '-c');
    assert.equal(args.includes('-C'), !session);
    assert.equal(args.includes('-s'), !session);
  }
});

test('runId 禁止目录穿越和覆盖，非法会话或 URL 禁止传给系统', async t => {
  const root = tempDir(t);
  const options = {root, sceneId: 'ask', me: 'gemini', task: 'hi', codexBin: makeMockCodexBin(root), view: 'none'};
  for (const runId of ['.', '..', '../x', 'a/b', 'a\\b', 'latest.json', '-job', 'a'.repeat(121)]) {
    await assert.rejects(runCast({...options, runId}), /runId/);
    assert.throws(() => readRun(root, runId), /runId/);
  }
  const runId = 'repeat';
  const dir = path.join(root, '.work-together', 'cast', runId);
  fs.mkdirSync(dir, {recursive: true});
  const state = JSON.stringify({runId, detached: true, status: 'starting', runnerPid: process.pid});
  fs.writeFileSync(path.join(dir, 'state.json'), state);
  await assert.rejects(runCast({...options, runId}), /运行目录已存在/);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'), state);
  for (const session of ['../x', 'bad&id', 'abc\r\n', 'a'.repeat(129), '-h', '.', '..']) {
    assert.throws(() => buildCastPlan({...options, session}), /sessionId/);
    assert.throws(() => codexDeeplink(session), /sessionId/);
    assert.throws(() => openCodexTuiWindow({sessionId: session}), /sessionId/);
    assert.throws(() => openUrlInOs('codex://threads/' + session), /sessionId|URL/);
  }
  assert.throws(() => openUrlInOs('file:///x'), /URL/);

  // Parent directory symlink outside root must be rejected too.
  const external = tempDir(t);
  const symRoot = tempDir(t);
  fs.mkdirSync(path.join(symRoot, '.work-together'), {recursive: true});
  fs.symlinkSync(external, path.join(symRoot, '.work-together', 'cast'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(runCast({...options, root: symRoot, runId: 'escaped'}), /越界|链接/);
  assert.throws(() => readRun(symRoot, 'escaped'), /越界|链接/);
  assert.throws(() => readRun(symRoot), /越界|链接/);
  assert.throws(() => listRuns(symRoot), /越界|链接/);
});

test('中文自定义场景、单横线拼写/多余位置参数、弯引号 PowerShell 解析与 --root 跟随命令', async t => {
  const root = tempDir(t);
  const mockBin = makeMockCodexBin(root);
  const scenesDir = path.join(root, '.work-together', 'scenes');
  fs.mkdirSync(scenesDir, {recursive: true});
  fs.writeFileSync(path.join(scenesDir, '审计.md'), '---\nno: 7\nname: O’Brien 审计\naccess: read\neffort: high\nmax_rounds: 1\n---\n只读审计。\n');

  const zhDry = await runCast({root, sceneId: '审计', task: '检查', me: 'gemini', dryRun: true});
  assert.equal(zhDry.ok, true);
  assert.match(zhDry.runId, /^scene-r1-/);
  const zhRun = await runCast({root, sceneId: '审计', task: '检查', me: 'gemini', view: 'none', codexBin: mockBin});
  assert.equal(zhRun.ok, true);
  assert.equal(zhRun.status, 'completed');

  // Single-dash typos and extra positional arguments must fail.
  for (const badArgs of [
    ['run', 'ask', '-worktree', '--task', 'hi'],
    ['run', 'ask', '-dry-run', '--task', 'hi'],
    ['run', 'work', '--files', '-worktree', '--task', 'hi'],
    ['run', 'ask', 'extra', '--task', 'hi'],
    ['show', 'extra']
  ]) {
    const r = spawnSync(process.execPath, [castScript, ...badArgs], {cwd: root, encoding: 'utf8', timeout: 5000});
    assert.equal(r.status, 1, badArgs.join(' '));
    assert.match(r.stderr, /未知参数|多余的位置参数|参数缺值/);
  }

  // Curly single quotes in watch.ps1 title must parse cleanly in Windows PowerShell.
  if (process.platform === 'win32') {
    const escaped = escapePowerShellLiteral("O’Brien ‘test’\r\n'x'");
    const psCode = `Write-Host '=== ${escaped} ==='`;
    const check = spawnSync('powershell.exe', [
      '-NoProfile', '-Command',
      `$e=$null;$t=$null;[void][System.Management.Automation.Language.Parser]::ParseInput(${JSON.stringify(psCode)},[ref]$t,[ref]$e);if($e.Count){$e|Out-String|Write-Error;exit 1}`
    ], {encoding: 'utf8', timeout: 10000});
    assert.equal(check.status, 0, check.stderr);
  }
});

test('cast.mjs 实时事件解析：思考、命令、文件变更、工具、待办与报错', () => {
  assert.match(formatCodexEvent({type: 'thread.started', thread_id: 'abc-1'}).text, /codex:\/\/threads\/abc-1/);
  assert.match(formatCodexEvent({type: 'item.completed', item: {type: 'reasoning', text: '先检查接口'}}).text, /思考：先检查接口/);
  assert.match(formatCodexEvent({type: 'item.started', item: {type: 'command_execution', command: 'npm test'}}).text, /执行命令：npm test/);
  assert.match(formatCodexEvent({type: 'item.completed', item: {type: 'command_execution', command: 'npm test', exit_code: 0, aggregated_output: 'ok'}}).text, /exit=0/);
  assert.match(formatCodexEvent({type: 'item.completed', item: {type: 'file_change', changes: [{kind: 'update', path: 'src/a.js'}]}}).text, /update:src\/a\.js/);
  assert.match(formatCodexEvent({type: 'item.completed', item: {type: 'todo_list', items: [{completed: true, text: 'step1'}]}}).text, /\[x\] step1/);
  assert.match(formatCodexEvent({type: 'turn.completed', usage: {input_tokens: 10, output_tokens: 5}}).text, /输入 10/);
  assert.match(formatCodexEvent({type: 'error', message: 'Reconnecting 1/5'}).text, /Reconnecting 1\/5/);
});

test('cast.mjs 实时可见端到端：流式日志/LIVE.md、自动拉起 codex://、归属越界检测、worktree 与 open/status/list/watch/detach', async t => {
  const root = tempDir(t);
  // Reuse an existing HEAD for git worktree add without committing a fixture.
  git(root, ['clone', '--shared', '--no-checkout', path.resolve(scriptsDir, '../../..'), '.']);
  const mockDir = tempDir(t);
  const mockBin = makeMockCodexBin(mockDir);

  const envInfo = inspectEnvironment({root, me: 'gemini', codexBin: mockBin});
  assert.equal(envInfo.coordinator, 'gemini');
  assert.equal(envInfo.members.find(m => m.id === 'codex').available, true);

  // 1. Live streaming + both view: verify openWindow runs at start and openUrl ONLY runs AFTER exit (preventing thread not loaded)
  const timelineOrder = [];
  const openedUrls = [];
  const openedWindows = [];
  const streamed = [];
  const okRun = await runCast({
    root,
    sceneId: 'work',
    task: '写许可文件 MOCK_WRITE:out/allowed.txt',
    me: 'gemini',
    view: 'both',
    files: ['out/allowed.txt'],
    codexBin: mockBin,
    onProgress: line => {
      streamed.push(line);
      if (line.includes('执行完成')) timelineOrder.push('exec_finished');
    },
    opener: {
      openUrl: url => { timelineOrder.push('open_url'); openedUrls.push(url); return {opened: true, method: 'mock-url', target: url}; },
      openWindow: (file, title) => { timelineOrder.push('open_window'); openedWindows.push({file, title}); return {opened: true, method: 'mock-win', target: file}; }
    }
  });
  assert.equal(okRun.ok, true);
  assert.equal(okRun.status, 'completed');
  assert.equal(okRun.sessionId, 'thr_mock_123');
  assert.equal(okRun.deeplink, codexDeeplink('thr_mock_123'));
  assert.equal(okRun.resumeCommand, 'codex resume thr_mock_123');
  assert.deepEqual(openedUrls, ['codex://threads/thr_mock_123']);
  assert.equal(openedWindows.length, 1);
  assert.deepEqual(timelineOrder, ['open_window', 'exec_finished', 'open_url']);
  assert.equal(okRun.visibility.appOpened, true);
  assert.equal(okRun.visibility.windowOpened, true);
  assert.match(streamed[0], /第 1\/2 轮/);
  assert.doesNotMatch(streamed[0], /undefined/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, okRun.metaFile), 'utf8')).visibility, okRun.visibility);
  assert.ok(streamed.some(l => l.includes('思考：检查目标路径与边界')));
  assert.ok(streamed.some(l => l.includes('执行命令：git status --short')));
  assert.ok(streamed.some(l => l.includes('文件变更：add:out/allowed.txt')));
  assert.deepEqual(okRun.changedFiles, ['out/allowed.txt']);
  assert.deepEqual(okRun.boundaryViolations, []);

  // Verify rollout finder & waitForCodexThreadReady + openRun running-guard (prevents thread not loaded)
  const fakeCodexHome = tempDir(t);
  const d = new Date();
  const sessDir = path.join(fakeCodexHome, 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
  fs.mkdirSync(sessDir, {recursive: true});
  const rolloutPath = path.join(sessDir, 'rollout-2026-12-15T14-38-43-thr_ready_99.jsonl');
  fs.writeFileSync(rolloutPath, '{"type":"session_meta"}\n');
  assert.equal(findCodexRolloutFile('thr_ready_99', fakeCodexHome), rolloutPath);
  const ready = await waitForCodexThreadReady('thr_ready_99', {codexHome: fakeCodexHome, timeoutMs: 500, settleMs: 0});
  assert.equal(ready.ready, true);
  assert.equal(ready.rolloutFile, rolloutPath);

  const runningRunDir = path.join(root, '.work-together', 'cast', 'active-run-1');
  fs.mkdirSync(runningRunDir, {recursive: true});
  fs.writeFileSync(path.join(runningRunDir, 'progress.log'), 'running...\n');
  fs.writeFileSync(path.join(runningRunDir, 'state.json'), JSON.stringify({
    runId: 'active-run-1', status: 'running', pid: process.pid, scene: 'ask', sceneName: '快问',
    sessionId: 'thr_busy_1', deeplink: 'codex://threads/thr_busy_1'
  }));
  const runningOpen = openRun(root, 'active-run-1', {dryRun: true});
  assert.equal(runningOpen.mode, 'window-while-running');
  assert.match(runningOpen.reason, /thread not loaded/);
  const forcedOpen = openRun(root, 'active-run-1', {forceApp: true, dryRun: true});
  assert.equal(forcedOpen.mode, 'app');
  assert.equal(forcedOpen.deeplink, 'codex://threads/thr_busy_1');

  // Verify live files & status/list/open/watch helpers
  const liveMd = fs.readFileSync(path.join(root, okRun.liveFile), 'utf8');
  assert.match(liveMd, /codex:\/\/threads\/thr_mock_123/);
  assert.match(liveMd, /codex resume thr_mock_123/);
  assert.match(liveMd, /执行时间线/);
  assert.equal(readRun(root).runId, okRun.runId);
  assert.equal(listRuns(root).length, 2);
  const openAppInfo = openRun(root, okRun.runId, {dryRun: true});
  assert.equal(openAppInfo.mode, 'app');
  assert.equal(openAppInfo.deeplink, 'codex://threads/thr_mock_123');
  const openTuiInfo = openRun(root, okRun.runId, {tui: true, dryRun: true, codexBin: mockBin});
  assert.equal(openTuiInfo.mode, 'tui');
  assert.equal(openTuiInfo.command, 'codex resume thr_mock_123');
  let watched = '';
  const watchFinal = await watchRun(root, okRun.runId, {pollMs: 50, out: t => { watched += t; }});
  assert.equal(watchFinal.status, 'completed');
  assert.match(watched, /会话已启动：thr_mock_123/);

  // 2. Out-of-scope file write is caught and CLI exits with code 2
  let caughtCode = 0;
  let caughtOut = '';
  try {
    execFileSync(process.execPath, [
      castScript, 'run', 'work',
      '--me', 'gemini',
      '--no-open',
      '--files', 'out/allowed.txt',
      '--task', '越界写入 MOCK_WRITE:out/forbidden.txt',
      '--json'
    ], {cwd: root, encoding: 'utf8', env: {...process.env, WT_CAST_CODEX_BIN: mockBin, WT_CAST_NO_OPEN: '1'}});
  } catch (error) {
    caughtCode = error.status;
    caughtOut = String(error.stdout || '');
  }
  assert.equal(caughtCode, 2);
  const parsed = JSON.parse(caughtOut);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.status, 'boundary_violation');
  assert.deepEqual(parsed.boundaryViolations, ['out/forbidden.txt']);
  fs.unlinkSync(path.join(root, 'out/forbidden.txt'));

  // 3. Worktree isolation writes inside cast worktree without touching main worktree
  const wtRun = await runCast({
    root,
    sceneId: 'work',
    task: '隔离写文件 MOCK_WRITE:out/isolated.txt',
    me: 'gemini',
    view: 'none',
    files: ['out/isolated.txt'],
    worktree: true,
    codexBin: mockBin
  });
  assert.equal(wtRun.ok, true);
  assert.ok(wtRun.worktree?.path);
  assert.ok(wtRun.worktree?.branch?.startsWith('wt/cast-'));
  assert.equal(fs.existsSync(path.join(root, 'out/isolated.txt')), false);
  assert.equal(fs.existsSync(path.join(wtRun.worktree.path, 'out/isolated.txt')), true);

  // 4. Detached run + watch until completion
  const detachedOut = execFileSync(process.execPath, [
    castScript, 'run', 'ask',
    '--me', 'gemini',
    '--no-open',
    '--detach',
    '--task', '后台快问测试'
  ], {cwd: root, encoding: 'utf8', env: {...process.env, WT_CAST_CODEX_BIN: mockBin, WT_CAST_NO_OPEN: '1'}});
  const detached = JSON.parse(detachedOut);
  assert.equal(detached.detached, true);
  assert.ok(detached.runId);
  let detachedLog = '';
  const finishedDetached = await watchRun(root, detached.runId, {pollMs: 100, out: t => { detachedLog += t; }});
  assert.equal(finishedDetached.status, 'completed');
  assert.equal(finishedDetached.sessionId, 'thr_mock_123');
  assert.equal(finishedDetached.detached, true);
  assert.equal(finishedDetached.runnerPid, detached.pid);
  assert.ok(finishedDetached.pid > 0 && finishedDetached.pid !== detached.pid);
  assert.match(detachedLog, /后台进程启动中/);
  assert.match(detachedLog, /执行完成/);
});

test('detach 从调用目录解析相对 root、task-file 和 @文件，watch 返回时回复及元数据已就绪', async t => {
  const cwd = tempDir(t);
  const root = path.join(cwd, 'project');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(cwd, 'task.md'), '来自调用目录的任务');
  const env = {...process.env, WT_CAST_CODEX_BIN: makeMockCodexBin(cwd), WT_CAST_NO_OPEN: '1'};
  for (const args of [['--task-file', 'task.md'], ['--task', '@task.md']]) {
    const info = JSON.parse(execFileSync(process.execPath, [
      castScript, 'run', 'ask', '--me', 'gemini', '--root', 'project', '--detach', ...args
    ], {cwd, env, encoding: 'utf8', timeout: 10000}));
    assert.match(info.watchCommand, /--root '/);
    assert.match(info.openCommand, /--root '/);
    const run = await watchRun(root, info.runId, {pollMs: 10, out: () => {}});
    assert.equal(run.status, 'completed', run.error);
    assert.equal(run.runnerPid, info.pid);
    assert.match(fs.readFileSync(path.join(root, run.promptFile), 'utf8'), /来自调用目录的任务/);
    assert.match(fs.readFileSync(path.join(root, run.replyFile), 'utf8'), /MOCK_GPT_OK/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, run.metaFile), 'utf8')).status, 'completed');
  }
});

test('后台执行器不可用时回写失败，watch 对已退出且无终态的进程有界返回', async t => {
  const cwd = tempDir(t);
  const env = {...process.env, WT_CAST_CODEX_BIN: path.join(cwd, 'missing.mjs'), WT_CAST_NO_OPEN: '1'};
  const info = JSON.parse(execFileSync(process.execPath, [
    castScript, 'run', 'ask', '--me', 'gemini', '--detach', '--task', 'hi'
  ], {cwd, env, encoding: 'utf8', timeout: 10000}));
  const failed = await watchRun(cwd, info.runId, {pollMs: 20, out: () => {}});
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /codex CLI 不可用/);
  const stateFile = path.join(cwd, info.stateFile);
  assert.equal(JSON.parse(fs.readFileSync(stateFile, 'utf8')).status, 'failed');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, '.work-together', 'cast', 'latest.json'), 'utf8')).status, 'failed');
  assert.match(fs.readFileSync(path.join(cwd, info.liveFile), 'utf8'), /failed/);
  const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(stateFile, JSON.stringify({runId: info.runId, status: 'running', runnerPid: deadPid, pid: null}));
  const watched = spawnSync(process.execPath, [castScript, 'watch', info.runId], {cwd, encoding: 'utf8', timeout: 5000});
  assert.equal(watched.status, 1);
  assert.match(watched.stdout, /后台执行失败/);
  assert.match(watched.stdout, /进程已退出/);
});

test('后台子进程在 runCast 前读取任务文件失败时只更新自己的 state', t => {
  const cwd = tempDir(t);
  const runId = 'preflight';
  const dir = path.join(cwd, '.work-together', 'cast', runId);
  fs.mkdirSync(dir, {recursive: true});
  const stateFile = path.join(dir, 'state.json');
  const setup = `import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({
      runId: 'preflight', detached: true, status: 'starting', runnerPid: process.pid
    }));`;
  const env = {...process.env, WT_CAST_DETACHED_RUN_ID: runId, WT_CAST_NO_OPEN: '1'};
  const args = [castScript, 'run', 'ask', '--run-id', runId, '--task-file', 'missing.md'];
  const result = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(setup), ...args],
    {cwd, env, input: 'go\n', encoding: 'utf8', timeout: 5000});
  assert.equal(result.status, 1, result.stderr);
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.status, 'failed');
  assert.match(state.error, /missing\.md/);
  const other = {...state, status: 'starting', runnerPid: process.pid};
  fs.writeFileSync(stateFile, JSON.stringify(other));
  const retry = spawnSync(process.execPath, args, {cwd, env, input: 'go\n', encoding: 'utf8', timeout: 5000});
  assert.equal(retry.status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), other);
  // Aborted handoff (non-'go' stdin) must exit without mutating state.
  const aborted = spawnSync(process.execPath, args, {cwd, env, input: 'abort\n', encoding: 'utf8', timeout: 5000});
  assert.equal(aborted.status, 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), other);
});

test('watch 在 runner 仍存活时继续跟踪，日志截短后从头读取', async t => {
  const root = tempDir(t);
  const dir = path.join(root, '.work-together', 'cast', 'truncated');
  fs.mkdirSync(dir, {recursive: true});
  const progress = path.join(dir, 'progress.log');
  const stateFile = path.join(dir, 'state.json');
  const state = {status: 'running', runnerPid: process.pid, pid: spawnSync(process.execPath, ['-e', '']).pid};
  fs.writeFileSync(stateFile, JSON.stringify(state));
  fs.writeFileSync(progress, 'first line\n');
  const chunks = [];
  const result = await watchRun(root, 'truncated', {pollMs: 5, out: chunk => {
    chunks.push(chunk);
    fs.writeFileSync(progress, 'end\n');
    fs.writeFileSync(stateFile, JSON.stringify({...state, status: 'completed'}));
  }});
  assert.equal(result.status, 'completed');
  assert.deepEqual(chunks, ['first line\n', 'end\n']);
});
