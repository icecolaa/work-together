import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {validatePlan} from '../skills/work-together/scripts/core.mjs';
import {EXECUTOR_ORDER, candidates, normalizeCoordinator, validCoordinator, coordinatorLabel, family} from '../skills/work-together/scripts/executors.mjs';
import {validateTeamPlan} from '../skills/work-together/scripts/team-core.mjs';
import {git} from '../skills/work-together/scripts/team-workspace.mjs';
import {loadScenes, buildCastPlan, buildCodexArgs, runCast, inspectEnvironment} from '../skills/work-together/scripts/cast.mjs';

const scriptsDir = fileURLToPath(new URL('../skills/work-together/scripts/', import.meta.url));
const workflowScript = path.join(scriptsDir, 'workflow.mjs');
const teamScript = path.join(scriptsDir, 'team.mjs');
const castScript = path.join(scriptsDir, 'cast.mjs');

function makeTempGitRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-gemini-')));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['config', 'user.name', 'Gemini Test']);
  git(dir, ['config', 'user.email', 'gemini-test@example.invalid']);
  fs.writeFileSync(path.join(dir, '.gitignore'), '.work-together/\n');
  fs.mkdirSync(path.join(dir, 'out'), {recursive: true});
  fs.writeFileSync(path.join(dir, 'out', 'base.txt'), 'hello\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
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
const writeMatch = stdin.match(/MOCK_WRITE:([^\\s]+)/);
if (writeMatch) {
  const target = path.join(workDir, writeMatch[1]);
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.writeFileSync(target, 'written-by-mock-gpt\\n');
}
const reply = 'MOCK_GPT_OK | args=' + JSON.stringify(args.filter(a => a !== outFile && a !== workDir)) + ' | len=' + stdin.length;
if (outFile) fs.writeFileSync(outFile, reply + '\\n');
console.log(JSON.stringify({type: 'thread.started', thread_id: 'thr_mock_123'}));
console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: reply}}));
`.trim() + '\n');
  return mockFile;
}

test('Gemini 作为一等统筹方：别名规范化、五款桌面全可用、workflow/team 计划校验通过', () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-coord-')));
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

test('workflow takeover 支持双向切换至 gemini 与 codex，并拦截同族接管', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-takeover-gemini-')));
  fs.mkdirSync(path.join(dir, '.work-together'), {recursive: true});
  fs.writeFileSync(path.join(dir, '.work-together', 'state.json'), JSON.stringify({
    engine: 'auto',
    coordinator: 'codex',
    planFile: path.join(dir, 'plan.json'),
    jobs: {a: {id: 'a', status: 'exec_done', engine: 'zcode', sessionId: 's1'}}
  }));

  const out1 = execFileSync(process.execPath, [workflowScript, 'takeover', 'gemini'], {cwd: dir, encoding: 'utf8'});
  assert.match(out1, /主持方已从 codex 移交给 gemini/);
  assert.match(out1, /无非同族不可自验/);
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

test('team init --coordinator gemini 生成 Gemini 统筹配置', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-team-init-')));
  const out = execFileSync(process.execPath, [teamScript, 'init', '--coordinator', 'antigravity'], {cwd: dir, encoding: 'utf8'});
  assert.match(out, /coordinator=gemini/);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, '.work-together', 'team.config.json'), 'utf8'));
  assert.equal(cfg.coordinator, 'gemini');
});

test('cast.mjs 场景加载、自定义覆盖、防自调、限轮与第二轮提示切换', () => {
  const root = makeTempGitRepo();
  const builtin = loadScenes(root);
  assert.deepEqual(builtin.map(s => s.id), ['plan', 'check', 'work', 'review', 'ask']);

  // Project-level custom scene & override
  const customDir = path.join(root, '.work-together', 'scenes');
  fs.mkdirSync(customDir, {recursive: true});
  fs.writeFileSync(path.join(customDir, 'security.md'), '---\nno: 6\nname: 安全审计\naccess: read\neffort: high\nmax_rounds: 1\n---\n只读排查安全风险。\n');
  const withCustom = loadScenes(root);
  assert.ok(withCustom.some(s => s.id === 'security' && s.origin === 'project'));

  // Self-invocation guard
  assert.throws(() => buildCastPlan({root, sceneId: 'ask', task: 'hi', me: 'codex', target: 'codex'}), /不能调用同族/);
  assert.throws(() => buildCastPlan({root, sceneId: 'ask', task: 'hi', me: 'gpt', target: 'codex'}), /不能调用同族/);

  // Round guard
  assert.throws(() => buildCastPlan({root, sceneId: 'review', task: 'check', me: 'gemini', round: 3}), /最多允许 2 轮/);
  assert.throws(() => buildCastPlan({root, sceneId: 'plan', task: 'design', me: 'gemini', round: 2}), /最多允许 1 轮/);

  // Round 2 switches prompt & resume args omit -s / -C
  const r2 = buildCastPlan({root, sceneId: 'review', task: '已修复 #1', me: 'gemini', round: 2, session: 'thr_1', model: 'gpt-5.4', effort: 'medium'});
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
});

test('cast.mjs 端到端执行：文件归属指纹校验、越界阻断与独立 worktree 隔离', () => {
  const root = makeTempGitRepo();
  const mockDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mock-')));
  const mockBin = makeMockCodexBin(mockDir);

  const envInfo = inspectEnvironment({root, me: 'gemini', codexBin: mockBin});
  assert.equal(envInfo.coordinator, 'gemini');
  assert.equal(envInfo.members.find(m => m.id === 'codex').available, true);

  // 1. Allowed file write succeeds
  const okRun = runCast({
    root,
    sceneId: 'work',
    task: '写许可文件 MOCK_WRITE:out/allowed.txt',
    me: 'gemini',
    files: ['out/allowed.txt'],
    codexBin: mockBin
  });
  assert.equal(okRun.ok, true);
  assert.equal(okRun.sessionId, 'thr_mock_123');
  assert.deepEqual(okRun.changedFiles, ['out/allowed.txt']);
  assert.deepEqual(okRun.boundaryViolations, []);
  assert.ok(fs.existsSync(path.join(root, okRun.replyFile)));

  // 2. Out-of-scope file write is caught and CLI exits with code 2
  let caughtCode = 0;
  let caughtOut = '';
  try {
    execFileSync(process.execPath, [
      castScript, 'run', 'work',
      '--me', 'gemini',
      '--files', 'out/allowed.txt',
      '--task', '越界写入 MOCK_WRITE:out/forbidden.txt',
      '--json'
    ], {cwd: root, encoding: 'utf8', env: {...process.env, WT_CAST_CODEX_BIN: mockBin}});
  } catch (error) {
    caughtCode = error.status;
    caughtOut = String(error.stdout || '');
  }
  assert.equal(caughtCode, 2);
  const parsed = JSON.parse(caughtOut);
  assert.equal(parsed.ok, false);
  assert.deepEqual(parsed.boundaryViolations, ['out/forbidden.txt']);

  // Clean out/forbidden.txt before worktree test
  fs.unlinkSync(path.join(root, 'out/forbidden.txt'));

  // 3. Worktree isolation writes inside cast worktree without touching main worktree
  const wtRun = runCast({
    root,
    sceneId: 'work',
    task: '隔离写文件 MOCK_WRITE:out/isolated.txt',
    me: 'gemini',
    files: ['out/isolated.txt'],
    worktree: true,
    codexBin: mockBin
  });
  assert.equal(wtRun.ok, true);
  assert.ok(wtRun.worktree?.path);
  assert.ok(wtRun.worktree?.branch?.startsWith('wt/cast-'));
  assert.equal(fs.existsSync(path.join(root, 'out/isolated.txt')), false);
  assert.equal(fs.existsSync(path.join(wtRun.worktree.path, 'out/isolated.txt')), true);
});
