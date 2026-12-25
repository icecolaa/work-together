#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {spawn, spawnSync, execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {fingerprint, boundaryChanges, ownedPath, atomicJson} from './core.mjs';
import {EXECUTOR_ORDER, normalizeCoordinator, validCoordinator, family, coordinatorLabel} from './executors.mjs';

const THIS_FILE = fileURLToPath(import.meta.url);
const SKILL_DIR = path.resolve(path.dirname(THIS_FILE), '..');
const BUILTIN_SCENES_DIR = path.join(SKILL_DIR, 'scenes');
const ROUND2_MARKER = /^===\s*再来一轮\s*===$/m;
const VALID_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const VALID_VIEWS = ['auto', 'app', 'window', 'both', 'none'];
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'boundary_violation']);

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

function resolveSpawnSpec(bin, args) {
  if (/\.(m?js|cjs)$/i.test(bin)) {
    return {cmd: process.execPath, spawnArgs: [bin, ...args], extraOpts: {}};
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin)) {
    const commandLine = '"' + [bin, ...args].map(quoteWinCmd).join(' ') + '"';
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      spawnArgs: ['/d', '/s', '/c', commandLine],
      extraOpts: {windowsVerbatimArguments: true}
    };
  }
  return {cmd: bin, spawnArgs: args, extraOpts: {}};
}

export function spawnCli(bin, args, {cwd, input, timeoutMs = 600000, env} = {}) {
  const {cmd, spawnArgs, extraOpts} = resolveSpawnSpec(bin, args);
  return spawnSync(cmd, spawnArgs, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
    env: env || process.env,
    ...extraOpts
  });
}

export function resolveCodexBin(explicitBin) {
  const configured = explicitBin || process.env.WT_CAST_CODEX_BIN;
  if (configured) {
    const resolved = path.resolve(configured);
    if (fs.existsSync(resolved)) return resolved;
    return configured;
  }
  // Prefer direct native codex.exe from Windows shim cache when present,
  // avoiding cmd.exe quoting overhead and ensuring clean stdin EOF delivery.
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const shimCache = path.join(process.env.LOCALAPPDATA, 'codex-shim', 'codex-path.txt');
    if (fs.existsSync(shimCache)) {
      const exePath = fs.readFileSync(shimCache, 'utf8').trim();
      if (exePath && fs.existsSync(exePath)) return exePath;
    }
  }
  const finder = process.platform === 'win32' ? 'where.exe' : 'which';
  const res = spawnSync(finder, ['codex'], {encoding: 'utf8', windowsHide: true, timeout: 5000});
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (process.platform === 'win32') {
    return lines.find(l => /\.exe$/i.test(l)) || lines.find(l => /\.(cmd|bat)$/i.test(l)) || lines[0] || null;
  }
  return lines[0] || null;
}

export function hasCodexDesktopProtocol() {
  if (process.platform === 'win32') {
    const res = spawnSync('reg', ['query', 'HKCR\\codex'], {encoding: 'utf8', windowsHide: true, timeout: 3000});
    if (res.status === 0) return true;
    const hkcu = spawnSync('reg', ['query', 'HKCU\\Software\\Classes\\codex'], {encoding: 'utf8', windowsHide: true, timeout: 3000});
    return hkcu.status === 0;
  }
  if (process.platform === 'darwin') {
    return fs.existsSync('/Applications/Codex.app') || fs.existsSync('/Applications/ChatGPT.app');
  }
  return false;
}

export function probeCodex(explicitBin) {
  const bin = resolveCodexBin(explicitBin);
  if (!bin) return {available: false, bin: null, version: null, desktopProtocol: false, error: '未在 PATH 中找到 codex CLI'};
  const res = spawnCli(bin, ['--version'], {timeoutMs: 10000});
  if (res.error) return {available: false, bin, version: null, desktopProtocol: hasCodexDesktopProtocol(), error: res.error.message};
  const version = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] || null;
  if (res.status !== 0) return {available: false, bin, version, desktopProtocol: hasCodexDesktopProtocol(), error: (res.stderr || res.stdout || `exit ${res.status}`).trim()};
  return {available: true, bin, version, desktopProtocol: hasCodexDesktopProtocol(), error: null};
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

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(sessionId)) {
    throw Error('非法 Codex sessionId（--session）');
  }
  return sessionId;
}

export function codexDeeplink(sessionId) {
  return sessionId == null ? null : `codex://threads/${validateSessionId(sessionId)}`;
}

export function findCodexRolloutFile(sessionId, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  if (!sessionId) return null;
  const sessionsRoot = path.join(codexHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;
  const matchSuffix = `${sessionId}.jsonl`;
  const checkDir = dir => {
    if (!fs.existsSync(dir)) return null;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      if (entry.isFile() && entry.name.endsWith(matchSuffix)) {
        const full = path.join(dir, entry.name);
        try { if (fs.statSync(full).size > 0) return full; } catch {}
      }
    }
    return null;
  };
  // Fast path: check today and yesterday first
  for (const offsetDays of [0, -1]) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    const yyyy = String(d.getFullYear());
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const hit = checkDir(path.join(sessionsRoot, yyyy, mm, dd));
    if (hit) return hit;
  }
  // Fallback walk
  const walk = dir => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return null; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const hit = walk(full);
        if (hit) return hit;
      } else if (entry.isFile() && entry.name.endsWith(matchSuffix)) {
        try { if (fs.statSync(full).size > 0) return full; } catch {}
      }
    }
    return null;
  };
  return walk(sessionsRoot);
}

export async function waitForCodexThreadReady(sessionId, {
  codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'),
  timeoutMs = 3500,
  pollMs = 200,
  settleMs = 800
} = {}) {
  if (!sessionId) return {ready: false, rolloutFile: null};
  const deadline = Date.now() + timeoutMs;
  let rolloutFile = findCodexRolloutFile(sessionId, codexHome);
  while (!rolloutFile && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, pollMs));
    rolloutFile = findCodexRolloutFile(sessionId, codexHome);
  }
  if (rolloutFile && settleMs > 0) {
    await new Promise(r => setTimeout(r, settleMs));
  }
  return {ready: Boolean(rolloutFile), rolloutFile};
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

function clipText(value, max = 180) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? clean.slice(0, max - 1) + '…' : clean;
}

export function formatCodexEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const type = event.type || '';
  if (type === 'thread.started') {
    const id = event.thread_id || event.session_id;
    return {kind: 'session', sessionId: id || null, text: `会话已启动：${id || '(未知)'}${id ? ` | ${codexDeeplink(id)}` : ''}`};
  }
  if (type === 'turn.started') return {kind: 'turn', text: '回合开始，Codex 正在读取上下文并规划…'};
  if (type === 'turn.completed') {
    const u = event.usage;
    const usageText = u ? `（输入 ${u.input_tokens ?? '?'} / 缓存 ${u.cached_input_tokens ?? 0} / 输出 ${u.output_tokens ?? '?'} tokens）` : '';
    return {kind: 'turn_done', text: `回合完成${usageText}`};
  }
  if (type === 'turn.failed' || type === 'error') {
    return {kind: 'error', text: `异常/重连：${clipText(event.message || event.error?.message || JSON.stringify(event), 240)}`};
  }
  const item = event.item;
  if (item && typeof item === 'object') {
    const itemType = item.type || '';
    const isStart = type === 'item.started';
    const isDone = type === 'item.completed';
    if (itemType === 'reasoning') {
      const text = clipText(item.text || item.summary || '', 220);
      if (!text) return null;
      return {kind: 'reasoning', text: `思考：${text}`};
    }
    if (itemType === 'command_execution') {
      const cmd = clipText(item.command || '', 160);
      if (isStart) return {kind: 'command_start', text: `执行命令：${cmd}`};
      if (isDone) {
        const exit = item.exit_code !== undefined ? `exit=${item.exit_code}` : item.status || 'done';
        const tail = item.aggregated_output ? ` | 输出：${clipText(item.aggregated_output, 140)}` : '';
        return {kind: 'command_done', text: `命令结束 (${exit})：${cmd}${tail}`};
      }
      return null;
    }
    if (itemType === 'file_change') {
      const paths = Array.isArray(item.changes)
        ? item.changes.map(c => `${c.kind || 'edit'}:${c.path}`).join(', ')
        : clipText(item.path || JSON.stringify(item), 180);
      return {kind: 'file_change', text: `文件变更：${paths}`};
    }
    if (itemType === 'mcp_tool_call' || itemType === 'tool_call') {
      const name = [item.server, item.tool || item.name].filter(Boolean).join('.');
      return {kind: 'tool', text: `${isStart ? '调用工具' : '工具完成'}：${name || 'tool'}${item.status ? ` (${item.status})` : ''}`};
    }
    if (itemType === 'web_search') {
      return {kind: 'search', text: `联网搜索：${clipText(item.query || '', 160)}`};
    }
    if (itemType === 'todo_list' && Array.isArray(item.items)) {
      const summary = item.items.map(i => `${i.completed ? '[x]' : '[ ]'} ${i.text}`).join(' ; ');
      return {kind: 'todo', text: `待办进度：${clipText(summary, 240)}`};
    }
    if (itemType === 'agent_message' && typeof item.text === 'string') {
      return {kind: 'message', messageText: item.text, text: `阶段回复：${clipText(item.text, 220)}`};
    }
  }
  if (type === 'agent_message' && typeof event.text === 'string') {
    return {kind: 'message', messageText: event.text, text: `阶段回复：${clipText(event.text, 220)}`};
  }
  if (event.msg?.type === 'agent_message' && typeof event.msg.message === 'string') {
    return {kind: 'message', messageText: event.msg.message, text: `阶段回复：${clipText(event.msg.message, 220)}`};
  }
  return null;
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

export function renderLiveMarkdown(state) {
  const lines = [
    `# Codex 实时执行过程：${state.sceneName}（${state.scene}）`,
    '',
    `- Run ID：\`${state.runId}\` · 状态：**${state.status}** · 轮次：${state.round}/${state.maxRounds}`,
    `- 统筹方：${coordinatorLabel(state.coordinator)}（${state.coordinator}） · 执行方：GPT（codex CLI） · 沙箱：\`${state.sandbox}\``,
    `- 工作目录：\`${state.workDir}\`${state.worktree?.branch ? ` · 分支：\`${state.worktree.branch}\`` : ''}`,
    `- Codex 会话 ID：${state.sessionId ? `\`${state.sessionId}\`` : '等待创建…'}`,
    `- Codex 桌面端直达：${state.deeplink ? state.deeplink : '等待会话 ID…'}`,
    `- 交互终端接管：${state.sessionId ? `\`codex resume ${state.sessionId}\`` : '等待会话 ID…'}`,
    `- 更新时间：${state.updatedAt || state.startedAt}`,
    ''
  ];
  if (state.error) lines.push(`> 异常：${state.error}`, '');
  if (state.boundaryViolations?.length) lines.push(`> 越界告警：${state.boundaryViolations.join(', ')}`, '');
  lines.push('## 执行时间线', '');
  if (state.recentSteps?.length) {
    for (const step of state.recentSteps) lines.push(`- ${step}`);
  } else {
    lines.push('- 正在等待 Codex 输出首个事件…');
  }
  lines.push('');
  return lines.join('\n');
}

export function openUrlInOs(url) {
  const prefix = 'codex://threads/';
  if (typeof url !== 'string' || !url.startsWith(prefix)) throw Error('非法 Codex URL');
  validateSessionId(url.slice(prefix.length));
  if (process.platform === 'win32') {
    const child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', '""', url], {
      detached: true, stdio: 'ignore', windowsHide: true
    });
    child.unref();
    return {opened: true, method: 'windows-start', target: url};
  }
  if (process.platform === 'darwin') {
    const child = spawn('open', [url], {detached: true, stdio: 'ignore'});
    child.unref();
    return {opened: true, method: 'macos-open', target: url};
  }
  const child = spawn('xdg-open', [url], {detached: true, stdio: 'ignore'});
  child.unref();
  return {opened: true, method: 'xdg-open', target: url};
}

export function escapePowerShellLiteral(value) {
  // Windows PowerShell treats curly single quotes (‘ ’ ‚ ‛) as single-quote string delimiters too.
  return String(value).replace(/[\r\n]/g, '').replace(/['\u2018\u2019\u201A\u201B]/g, '$&$&');
}

export function openLiveMonitorWindow(progressFile, title, stateFile) {
  if (process.platform === 'win32') {
    const dir = path.dirname(progressFile);
    const scriptPath = path.join(dir, 'watch.ps1');
    const escapedPath = escapePowerShellLiteral(progressFile);
    const escapedState = escapePowerShellLiteral(stateFile || path.join(dir, 'state.json'));
    const escapedTitle = escapePowerShellLiteral(title || 'Work Together · Codex 实时过程');
    const scriptBody = [
      'chcp 65001 > $null',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      `$Host.UI.RawUI.WindowTitle = '${escapedTitle}'`,
      `Write-Host '=== ${escapedTitle} ===' -ForegroundColor Cyan`,
      `Write-Host '日志文件: ${escapedPath}' -ForegroundColor DarkGray`,
      `Write-Host '提示: Codex 执行期间在此实时查看每一步；完成后将自动在 Codex 桌面端打开完整会话。' -ForegroundColor DarkGray`,
      `Write-Host ''`,
      `while (-not (Test-Path -LiteralPath '${escapedPath}')) { Start-Sleep -Milliseconds 150 }`,
      '$seen = 0',
      'while ($true) {',
      `  $raw = Get-Content -LiteralPath '${escapedPath}' -Encoding UTF8 -Raw -ErrorAction SilentlyContinue`,
      '  if ($raw -and $raw.Length -lt $seen) { $seen = 0 }',
      '  if ($raw -and $raw.Length -gt $seen) {',
      '    Write-Host -NoNewline $raw.Substring($seen)',
      '    $seen = $raw.Length',
      '  }',
      `  if (Test-Path -LiteralPath '${escapedState}') {`,
      `    try {`,
      `      $st = Get-Content -LiteralPath '${escapedState}' -Encoding UTF8 -Raw | ConvertFrom-Json`,
      `      if ($st.status -in @('completed','failed','boundary_violation')) {`,
      `        $raw2 = Get-Content -LiteralPath '${escapedPath}' -Encoding UTF8 -Raw -ErrorAction SilentlyContinue`,
      '        if ($raw2 -and $raw2.Length -gt $seen) { Write-Host -NoNewline $raw2.Substring($seen) }',
      `        Write-Host ''`,
      `        Write-Host ('=== 执行结束 (' + $st.status + ') ===') -ForegroundColor Green`,
      `        if ($st.error) { Write-Host $st.error -ForegroundColor Red }`,
      `        if ($st.deeplink) { Write-Host ('Codex 桌面端直达: ' + $st.deeplink) -ForegroundColor Cyan }`,
      `        if ($st.sessionId) { Write-Host ('交互终端接管: codex resume ' + $st.sessionId) -ForegroundColor Cyan }`,
      '        break',
      '      }',
      '      $processIds = @($st.runnerPid, $st.pid) | Where-Object { $_ -gt 0 }',
      '      if ($processIds -and !(Get-Process -Id $processIds -ErrorAction SilentlyContinue)) {',
      `        $latest = Get-Content -LiteralPath '${escapedState}' -Encoding UTF8 -Raw | ConvertFrom-Json`,
      '        if ($latest.status -ne $st.status -or $latest.runnerPid -ne $st.runnerPid -or $latest.pid -ne $st.pid) { continue }',
      `        Write-Host '运行进程已退出，未写入终态' -ForegroundColor Red`,
      '        break',
      '      }',
      '    } catch {}',
      '  }',
      '  Start-Sleep -Milliseconds 250',
      '}'
    ].join('\r\n') + '\r\n';
    // UTF-8 BOM guarantees Windows PowerShell 5.1 reads Chinese titles/paths cleanly.
    fs.writeFileSync(scriptPath, '\uFEFF' + scriptBody, 'utf8');
    const child = spawn('powershell.exe', ['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      detached: true, stdio: 'ignore', windowsHide: false
    });
    child.unref();
    return {opened: true, method: 'powershell-window', target: progressFile, script: scriptPath};
  }
  return {opened: false, method: 'unsupported-platform', target: progressFile, reason: '非 Windows 平台请直接运行 node scripts/cast.mjs watch'};
}

export function openCodexTuiWindow({codexBin, sessionId, workDir, title, castDir}) {
  if (!sessionId) throw Error('尚未获得 Codex sessionId，无法打开交互终端');
  validateSessionId(sessionId);
  if (process.platform === 'win32') {
    const dir = castDir || os.tmpdir();
    const scriptPath = path.join(dir, `open-tui-${sessionId.slice(0, 8)}.ps1`);
    const escapedBin = escapePowerShellLiteral(codexBin);
    const escapedDir = escapePowerShellLiteral(workDir);
    const escapedTitle = escapePowerShellLiteral(title || `Codex Session ${sessionId}`);
    const scriptBody = [
      'chcp 65001 > $null',
      '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      `$Host.UI.RawUI.WindowTitle = '${escapedTitle}'`,
      `Set-Location -LiteralPath '${escapedDir}'`,
      `& '${escapedBin}' resume '${sessionId}'`
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(scriptPath, '\uFEFF' + scriptBody, 'utf8');
    const child = spawn('powershell.exe', ['-NoProfile', '-NoExit', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
      detached: true, stdio: 'ignore', windowsHide: false
    });
    child.unref();
    return {opened: true, method: 'powershell-codex-tui', command: `codex resume ${sessionId}`, script: scriptPath};
  }
  return {opened: false, method: 'manual-command', command: `codex resume ${sessionId}`};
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
  sandboxOverride,
  view = 'auto',
  approval
}) {
  const resolvedRoot = fs.realpathSync(root);
  const scenes = loadScenes(resolvedRoot);
  const scene = scenes.find(s => s.id === String(sceneId || '').toLowerCase());
  if (!scene) throw Error(`未知场景：${sceneId}；可用场景：${scenes.map(s => s.id).join(', ')}`);

  const coordinator = normalizeCoordinator(me);
  if (!validCoordinator(coordinator)) throw Error(`无效的主助手 --me：${me}`);
  if (session != null) validateSessionId(session);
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
  if (!VALID_VIEWS.includes(view)) {
    throw Error(`view 必须为 ${VALID_VIEWS.join(' / ')}`);
  }

  // An explicit --sandbox takes precedence over the scene default.
  const sandbox = sandboxOverride ?? (scene.access === 'write' ? 'workspace-write' : 'read-only');
  if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) {
    throw Error('sandbox 必须为 read-only / workspace-write / danger-full-access');
  }
  if (approval && !['never', 'on-request', 'auto-review'].includes(approval)) {
    throw Error('approval 必须为 never / on-request / auto-review');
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
    approval: approval || null,
    view,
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
    if (plan.approval === 'never' || plan.approval === 'on-request') args.push('-c', `approval_policy=${plan.approval}`);
    else if (plan.approval === 'auto-review') args.push('-c', 'approvals_reviewer=auto_review');
    args.push('--skip-git-repo-check', '--json', '-o', replyFile, plan.session, '-');
    return args;
  }
  args.push('-s', plan.sandbox, '-C', workDir, '--skip-git-repo-check', '--json', '-o', replyFile);
  if (plan.model) args.push('-m', plan.model);
  if (plan.effort) args.push('-c', `model_reasoning_effort=${plan.effort}`);
  if (plan.approval === 'never' || plan.approval === 'on-request') args.push('-c', `approval_policy=${plan.approval}`);
  else if (plan.approval === 'auto-review') args.push('--approve-for-me');
  args.push('-');
  return args;
}

function shouldSkipAutoUi(options) {
  return Boolean(options.noOpen || process.env.WT_CAST_NO_OPEN === '1' || process.env.CI === '1');
}

function formatClock(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

function quoteShellLiteral(value) {
  return process.platform === 'win32'
    ? `'${escapePowerShellLiteral(value)}'`
    : `'${String(value).replace(/'/g, "'\\''")}'`;
}

export function validateRunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(runId) || /^latest\.json$/i.test(runId)) {
    throw Error('非法 runId（--run-id 必须是安全的单级名称）');
  }
  return runId;
}

function resolveCastRoot(root) {
  const resolvedRoot = fs.realpathSync(root);
  ownedPath(resolvedRoot, path.join('.work-together', 'cast'));
  const wtDir = path.join(resolvedRoot, '.work-together');
  const castRoot = path.join(wtDir, 'cast');
  if (fs.lstatSync(wtDir, {throwIfNoEntry: false})?.isSymbolicLink() || fs.lstatSync(castRoot, {throwIfNoEntry: false})?.isSymbolicLink()) {
    throw Error('非法运行目录：.work-together 或 cast 不能为符号链接');
  }
  return {resolvedRoot, castRoot};
}

function resolveRunDir(root, castRoot, runId) {
  const safeId = validateRunId(runId);
  const {resolvedRoot} = resolveCastRoot(root);
  ownedPath(resolvedRoot, path.join('.work-together', 'cast', safeId));
  const dir = path.resolve(castRoot, safeId);
  if (path.dirname(dir) !== path.resolve(castRoot) || fs.lstatSync(dir, {throwIfNoEntry: false})?.isSymbolicLink()) {
    throw Error('非法 runId：运行目录越界或为符号链接');
  }
  return dir;
}

function defaultRunId(sceneId, round) {
  const slug = String(sceneId || '').replace(/[^A-Za-z0-9_-]+/g, '').slice(0, 32) || 'scene';
  return `${slug}-r${round}-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`;
}

function createRunDir(castRoot, castDir) {
  fs.mkdirSync(castRoot, {recursive: true});
  try {
    fs.mkdirSync(castDir);
  } catch (error) {
    if (error.code === 'EEXIST') throw Error(`运行目录已存在：${castDir}`);
    throw error;
  }
}

function ownedDetachedState(stateFile, runId) {
  if (!fs.existsSync(stateFile)) return null;
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  return state.runId === runId && state.detached === true && state.runnerPid === process.pid ? state : null;
}

export async function runCast(options) {
  const plan = buildCastPlan(options);
  const runId = options.runId ?? defaultRunId(plan.scene.id, plan.round);
  const castRoot = path.join(plan.root, '.work-together', 'cast');
  const castDir = resolveRunDir(plan.root, castRoot, runId);
  const promptFile = path.join(castDir, 'prompt.md');
  const replyFile = path.join(castDir, 'reply.md');
  const eventsFile = path.join(castDir, 'events.jsonl');
  const stderrFile = path.join(castDir, 'stderr.log');
  const progressFile = path.join(castDir, 'progress.log');
  const liveFile = path.join(castDir, 'LIVE.md');
  const stateFile = path.join(castDir, 'state.json');
  const metaFile = path.join(castDir, 'meta.json');
  const latestFile = path.join(castRoot, 'latest.json');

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
      view: plan.view,
      files: plan.files,
      worktree: plan.worktree,
      codexArgs: previewArgs,
      after: plan.scene.after,
      prompt: plan.prompt
    };
  }

  const precreated = options.allowPrecreated ? ownedDetachedState(stateFile, runId) : null;
  if (options.allowPrecreated && precreated?.status !== 'starting') throw Error('后台运行目录与启动进程不匹配');
  if (!precreated && fs.existsSync(castDir)) throw Error(`运行目录已存在：${castDir}`);
  const probe = probeCodex(options.codexBin);
  if (!probe.available) throw Error(`codex CLI 不可用：${probe.error}`);

  if (!precreated) createRunDir(castRoot, castDir);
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
  if (!fs.existsSync(progressFile)) fs.writeFileSync(progressFile, '', 'utf8');
  fs.writeFileSync(eventsFile, '', 'utf8');

  const shouldCheckBoundary = plan.files.length > 0 && plan.sandbox !== 'read-only';
  const before = shouldCheckBoundary ? fingerprint(workDir) : null;
  const codexArgs = buildCodexArgs(plan, {workDir, replyFile});
  const startedAt = precreated?.startedAt ?? new Date().toISOString();
  const startedMs = Date.now();

  const liveState = {
    runId,
    status: 'starting',
    detached: Boolean(precreated),
    runnerPid: process.pid,
    pid: null,
    scene: plan.scene.id,
    sceneName: plan.scene.name,
    round: plan.round,
    maxRounds: plan.scene.maxRounds,
    coordinator: plan.coordinator,
    target: plan.target,
    model: plan.model,
    effort: plan.effort,
    sandbox: plan.sandbox,
    view: plan.view,
    workDir,
    worktree: worktreeInfo,
    sessionId: plan.session || null,
    deeplink: codexDeeplink(plan.session),
    startedAt,
    updatedAt: startedAt,
    stepsCount: precreated?.stepsCount ?? 0,
    lastStep: precreated?.lastStep ?? null,
    recentSteps: precreated?.recentSteps ?? [],
    visibility: {mode: plan.view, appOpened: false, windowOpened: false},
    promptFile: path.relative(plan.root, promptFile),
    replyFile: path.relative(plan.root, replyFile),
    progressFile: path.relative(plan.root, progressFile),
    liveFile: path.relative(plan.root, liveFile),
    stateFile: path.relative(plan.root, stateFile),
    metaFile: path.relative(plan.root, metaFile)
  };

  const persistLive = () => {
    liveState.updatedAt = new Date().toISOString();
    atomicJson(latestFile, {runId, scene: liveState.scene, status: liveState.status, sessionId: liveState.sessionId, deeplink: liveState.deeplink, updatedAt: liveState.updatedAt});
    fs.writeFileSync(liveFile, renderLiveMarkdown(liveState), 'utf8');
    atomicJson(stateFile, liveState);
  };

  const emitProgress = (line) => {
    const stamped = `[${formatClock()}] ${line}`;
    fs.appendFileSync(progressFile, stamped + '\n', 'utf8');
    liveState.stepsCount++;
    liveState.lastStep = stamped;
    liveState.recentSteps.push(stamped);
    if (liveState.recentSteps.length > 80) liveState.recentSteps.shift();
    if (options.onProgress) options.onProgress(stamped, liveState);
    else if (options.stream) process.stderr.write(`[cast:${plan.scene.id}] ${stamped}\n`);
    persistLive();
  };

  const opener = options.opener || {openUrl: openUrlInOs, openWindow: openLiveMonitorWindow};
  const allowUi = plan.view !== 'none' && (!shouldSkipAutoUi(options) || Boolean(options.opener));
  // Live monitor window gives zero-lag real-time visibility WHILE codex exec holds the thread lock;
  // Codex desktop deeplink (codex://threads/<id>) MUST wait until codex exec finishes and releases
  // its rollout/lock, otherwise Codex Desktop reports "thread not loaded".
  const wantWindow = allowUi && (plan.view === 'window' || plan.view === 'both' || (plan.view === 'auto' && process.platform === 'win32'));
  const wantAppAfterExit = allowUi && (plan.view === 'app' || plan.view === 'both' || (plan.view === 'auto' && (probe.desktopProtocol || Boolean(options.opener))));

  emitProgress(`启动 Codex（场景：${plan.scene.name} 第 ${plan.round}/${plan.scene.maxRounds} 轮 | 沙箱：${plan.sandbox} | 目录：${workDir}）`);
  if (wantWindow) {
    try {
      const winRes = opener.openWindow(progressFile, `[Work Together · Codex] ${plan.scene.name} (${runId})`, stateFile);
      liveState.visibility.windowOpened = Boolean(winRes?.opened);
      liveState.visibility.window = winRes;
      persistLive();
    } catch (error) {
      liveState.visibility.windowError = error.message;
      persistLive();
    }
  }

  const {cmd, spawnArgs, extraOpts} = resolveSpawnSpec(probe.bin, codexArgs);
  const execResult = await new Promise((resolve) => {
    let stdoutAll = '';
    let stderrAll = '';
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    const child = spawn(cmd, spawnArgs, {
      cwd: workDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: options.env || process.env,
      ...extraOpts
    });
    liveState.pid = child.pid;
    liveState.status = 'running';
    persistLive();

    const timer = setTimeout(() => {
      timedOut = true;
      emitProgress(`执行超时（${Math.round((options.timeoutMs || 600000) / 1000)}s），正在终止子进程…`);
      try { child.kill(); } catch {}
    }, options.timeoutMs || 600000);

    const handleJsonLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      fs.appendFileSync(eventsFile, rawLine + '\n', 'utf8');
      if (!trimmed.startsWith('{')) return;
      try {
        const evt = JSON.parse(trimmed);
        const sid = evt.thread_id || evt.session_id || evt.session?.id;
        if (sid && !liveState.sessionId) {
          liveState.deeplink = codexDeeplink(sid);
          liveState.sessionId = sid;
        }
        const formatted = formatCodexEvent(evt);
        if (formatted) emitProgress(formatted.text);
      } catch {}
    };

    const handleStderrLine = (rawLine) => {
      const trimmed = rawLine.trim();
      if (!trimmed) return;
      fs.appendFileSync(stderrFile, rawLine + '\n', 'utf8');
      if (/^(WARNING:|ERROR\b|error:)/i.test(trimmed)) {
        emitProgress(`Codex 提示：${clipText(trimmed, 220)}`);
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutAll += chunk;
      stdoutBuf += chunk;
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop();
      for (const l of lines) handleJsonLine(l);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      stderrAll += chunk;
      stderrBuf += chunk;
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop();
      for (const l of lines) handleStderrLine(l);
    });

    child.on('error', err => {
      clearTimeout(timer);
      resolve({status: null, error: err, stdout: stdoutAll, stderr: stderrAll});
    });

    child.on('close', code => {
      clearTimeout(timer);
      if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
      if (stderrBuf.trim()) handleStderrLine(stderrBuf);
      resolve({
        status: code,
        error: timedOut ? Error(`codex 执行超时（>${options.timeoutMs || 600000}ms）`) : null,
        stdout: stdoutAll,
        stderr: stderrAll
      });
    });

    child.stdin.end(plan.prompt);
  });

  const durationMs = Date.now() - startedMs;
  const {sessionId: extractedSid, reply} = extractCodexOutput(execResult.stdout, replyFile);
  const finalSessionId = liveState.sessionId || extractedSid || plan.session || null;
  if (!fs.existsSync(replyFile)) fs.writeFileSync(replyFile, reply ? reply + '\n' : '', 'utf8');

  let changedFiles = [];
  let boundaryViolations = [];
  if (before) {
    const after = fingerprint(workDir);
    changedFiles = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(f => before[f] !== after[f]).sort();
    boundaryViolations = boundaryChanges(before, after, [{files: plan.files}], workDir).sort();
  }

  const ok = !execResult.error && execResult.status === 0 && boundaryViolations.length === 0;
  const finalStatus = boundaryViolations.length ? 'boundary_violation' : ok ? 'completed' : 'failed';
  const finalError = execResult.error
    ? execResult.error.message
    : execResult.status !== 0
      ? (execResult.stderr || execResult.stdout || `codex exited with ${execResult.status}`).trim().slice(-2000)
      : boundaryViolations.length
        ? `存在归属清单外变更：${boundaryViolations.join(', ')}`
        : null;

  liveState.sessionId = finalSessionId;
  liveState.deeplink = codexDeeplink(finalSessionId);
  liveState.durationMs = durationMs;
  liveState.changedFiles = changedFiles;
  liveState.boundaryViolations = boundaryViolations;
  liveState.error = finalError;
  emitProgress(ok ? `执行完成（耗时 ${durationMs}ms）` : `执行结束但未通过（${finalStatus}）：${clipText(finalError || '', 200)}`);

  // Open Codex Desktop App ONLY after codex exec exits, flushes rollout, and releases its lock.
  if (finalSessionId && wantAppAfterExit && !liveState.visibility.appOpened) {
    const isCustomMockBin = Boolean(options.codexBin || process.env.WT_CAST_CODEX_BIN);
    let readyInfo = {ready: true, rolloutFile: null};
    if (!isCustomMockBin) {
      readyInfo = await waitForCodexThreadReady(finalSessionId, {
        codexHome: options.codexHome,
        timeoutMs: options.readyTimeoutMs ?? 3500,
        settleMs: options.settleMs ?? 800
      });
    }
    const link = codexDeeplink(finalSessionId);
    if (readyInfo.ready || isCustomMockBin) {
      try {
        const res = opener.openUrl(link);
        liveState.visibility.appOpened = Boolean(res?.opened);
        liveState.visibility.app = res;
        liveState.visibility.rolloutFile = readyInfo.rolloutFile;
        liveState.visibility.openedAt = new Date().toISOString();
        emitProgress(`已释放会话锁并拉起 Codex 桌面端：${link}`);
      } catch (error) {
        liveState.visibility.appError = error.message;
        persistLive();
      }
    } else {
      liveState.visibility.appDeferredReason = '未检测到已落盘的 Codex 会话文件，已跳过自动拉起以避免 thread not loaded；可稍后执行 cast.mjs open';
      emitProgress(liveState.visibility.appDeferredReason);
    }
  }

  const result = {
    ok,
    status: finalStatus,
    exitCode: execResult.status,
    error: finalError,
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
    view: plan.view,
    workDir,
    worktree: worktreeInfo,
    sessionId: finalSessionId,
    deeplink: codexDeeplink(finalSessionId),
    resumeCommand: finalSessionId ? `codex resume ${finalSessionId}` : null,
    visibility: liveState.visibility,
    durationMs,
    stepsCount: liveState.stepsCount,
    promptFile: path.relative(plan.root, promptFile),
    replyFile: path.relative(plan.root, replyFile),
    progressFile: path.relative(plan.root, progressFile),
    liveFile: path.relative(plan.root, liveFile),
    stateFile: path.relative(plan.root, stateFile),
    metaFile: path.relative(plan.root, metaFile),
    changedFiles,
    boundaryViolations,
    after: plan.scene.after,
    reply
  };
  atomicJson(metaFile, result);
  liveState.status = finalStatus;
  persistLive();
  return result;
}

export function listRuns(root, limit = 15) {
  const {resolvedRoot, castRoot} = resolveCastRoot(root);
  if (!fs.existsSync(castRoot)) return [];
  const rows = [];
  for (const entry of fs.readdirSync(castRoot, {withFileTypes: true})) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dir = path.join(castRoot, entry.name);
    const stateFile = path.join(dir, 'state.json');
    const metaFile = path.join(dir, 'meta.json');
    const source = fs.existsSync(stateFile) ? stateFile : fs.existsSync(metaFile) ? metaFile : null;
    if (!source) continue;
    try {
      const data = JSON.parse(fs.readFileSync(source, 'utf8'));
      rows.push({
        runId: data.runId || entry.name,
        scene: data.scene,
        sceneName: data.sceneName,
        status: data.status || (data.ok ? 'completed' : 'failed'),
        sessionId: data.sessionId || null,
        deeplink: data.deeplink || codexDeeplink(data.sessionId),
        startedAt: data.startedAt || data.updatedAt || null,
        updatedAt: data.updatedAt || null,
        stepsCount: data.stepsCount || 0,
        lastStep: data.lastStep || null,
        liveFile: data.liveFile || path.relative(resolvedRoot, path.join(dir, 'LIVE.md'))
      });
    } catch {}
  }
  return rows.sort((a, b) => String(b.updatedAt || b.runId).localeCompare(String(a.updatedAt || a.runId))).slice(0, limit);
}

export function readRun(root, runId) {
  const {resolvedRoot, castRoot} = resolveCastRoot(root);
  let id = runId;
  if (!id) {
    const latestFile = path.join(castRoot, 'latest.json');
    if (fs.existsSync(latestFile)) id = JSON.parse(fs.readFileSync(latestFile, 'utf8')).runId;
    else id = listRuns(resolvedRoot, 1)[0]?.runId;
  }
  if (!id) throw Error('当前项目还没有 cast 运行记录');
  const dir = resolveRunDir(resolvedRoot, castRoot, id);
  const stateFile = path.join(dir, 'state.json');
  const metaFile = path.join(dir, 'meta.json');
  if (!fs.existsSync(stateFile) && !fs.existsSync(metaFile)) throw Error(`找不到 cast 运行记录：${id}`);
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
  const meta = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : {};
  return {
    ...state,
    ...meta,
    status: state.status ?? meta.status,
    runId: id,
    dir,
    deeplink: meta.deeplink || state.deeplink || codexDeeplink(meta.sessionId || state.sessionId),
    resumeCommand: (meta.sessionId || state.sessionId) ? `codex resume ${meta.sessionId || state.sessionId}` : null,
    progressAbs: path.join(dir, 'progress.log'),
    liveAbs: path.join(dir, 'LIVE.md')
  };
}

export function openRun(root, runId, {tui = false, appDir = false, window = false, forceApp = false, dryRun = false, codexBin, opener} = {}) {
  const run = readRun(root, runId);
  const ops = opener || {openUrl: openUrlInOs, openWindow: openLiveMonitorWindow, openTui: openCodexTuiWindow};
  const runningNow = !TERMINAL_STATUSES.has(run.status) && (isPidAlive(run.runnerPid) || isPidAlive(run.pid));
  if (window) {
    const info = dryRun ? {opened: false, dryRun: true, target: run.progressAbs} : ops.openWindow(run.progressAbs, `[Work Together · Codex] ${run.sceneName || run.scene} (${run.runId})`, path.join(run.dir, 'state.json'));
    return {runId: run.runId, mode: 'window', progressFile: run.progressAbs, liveFile: run.liveAbs, ...info};
  }
  if (tui) {
    if (!run.sessionId) throw Error('尚未获得 Codex sessionId，无法打开交互终端');
    const bin = resolveCodexBin(codexBin);
    if (!bin) throw Error('未找到 codex CLI，无法启动交互终端');
    const info = dryRun ? {opened: false, dryRun: true, command: run.resumeCommand} : ops.openTui({codexBin: bin, sessionId: run.sessionId, workDir: run.workDir || root, title: `Codex ${run.runId}`, castDir: run.dir});
    return {runId: run.runId, mode: 'tui', sessionId: run.sessionId, ...info};
  }
  if (runningNow && !forceApp && !appDir) {
    const info = dryRun
      ? {opened: false, dryRun: true, target: run.progressAbs}
      : ops.openWindow(run.progressAbs, `[Work Together · Codex] ${run.sceneName || run.scene} (${run.runId})`, path.join(run.dir, 'state.json'));
    return {
      runId: run.runId,
      mode: 'window-while-running',
      reason: 'Codex 仍在执行并持有会话锁，此时拉起 codex:// 会触发 thread not loaded；已改为打开实时过程监控窗（执行完成后再打开 Codex 桌面端，或传 --force-app 强制尝试）。',
      sessionId: run.sessionId,
      deeplink: run.deeplink,
      progressFile: run.progressAbs,
      liveFile: run.liveAbs,
      ...info
    };
  }
  if (appDir || !run.deeplink) {
    const bin = resolveCodexBin(codexBin);
    if (!bin) throw Error('未找到 codex CLI，且当前运行尚未生成 sessionId');
    if (!dryRun) {
      const {cmd, spawnArgs, extraOpts} = resolveSpawnSpec(bin, ['app', run.workDir || root]);
      const child = spawn(cmd, spawnArgs, {detached: true, stdio: 'ignore', windowsHide: true, ...extraOpts});
      child.unref();
    }
    return {runId: run.runId, mode: 'app-dir', workDir: run.workDir || root, opened: !dryRun, dryRun};
  }
  const info = dryRun ? {opened: false, dryRun: true, target: run.deeplink} : ops.openUrl(run.deeplink);
  return {
    runId: run.runId,
    mode: 'app',
    sessionId: run.sessionId,
    deeplink: run.deeplink,
    resumeCommand: run.resumeCommand,
    liveFile: run.liveAbs,
    ...info
  };
}

export async function watchRun(root, runId, {pollMs = 400, out = text => process.stdout.write(text)} = {}) {
  const initial = readRun(root, runId);
  let offset = 0;
  const exited = run => (run.runnerPid || run.pid) && !isPidAlive(run.runnerPid) && !isPidAlive(run.pid);
  for (;;) {
    let current = readRun(root, initial.runId);
    // A runner can finish between reading state and probing its PID.
    const recheck = !TERMINAL_STATUSES.has(current.status) && exited(current);
    if (recheck) current = readRun(root, initial.runId);
    if (fs.existsSync(initial.progressAbs)) {
      const content = fs.readFileSync(initial.progressAbs, 'utf8');
      if (content.length < offset) offset = 0;
      if (content.length > offset) {
        out(content.slice(offset));
        offset = content.length;
      }
    }
    if (TERMINAL_STATUSES.has(current.status)) return current;
    if (recheck && exited(current)) {
      const error = '运行进程已退出，未写入终态';
      out(`${error}（${initial.runId}）\n`);
      return {...current, ok: false, status: 'failed', error};
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
}

export function startDetachedCast(root, rawArgv) {
  const {flags, positional} = parseArgs(rawArgv);
  if (positional.length > 2) throw Error(`多余的位置参数：${positional.slice(2).join(' ')}`);
  if (flags['dry-run']) throw Error('--detach 不能与 --dry-run 同时使用');
  const plan = buildCastPlan(runOptions(root, positional[1], flags));
  const resolvedRoot = plan.root;
  const runId = flags['run-id'] ?? `detached-${new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)}-${randomUUID().slice(0, 6)}`;
  const castRoot = path.join(resolvedRoot, '.work-together', 'cast');
  const castDir = resolveRunDir(resolvedRoot, castRoot, runId);
  createRunDir(castRoot, castDir);
  const now = new Date().toISOString();
  const stateFile = path.join(castDir, 'state.json');
  const progressFile = path.join(castDir, 'progress.log');
  const liveFile = path.join(castDir, 'LIVE.md');
  const firstStep = `[${formatClock()}] 后台进程启动中（${runId}）…`;
  fs.writeFileSync(progressFile, firstStep + '\n', 'utf8');
  const state = {
    runId, detached: true, status: 'starting', pid: null, scene: plan.scene.id, sceneName: plan.scene.name,
    round: plan.round, maxRounds: plan.scene.maxRounds, coordinator: plan.coordinator, sandbox: plan.sandbox,
    workDir: resolvedRoot, sessionId: null, deeplink: null, startedAt: now, updatedAt: now,
    stepsCount: 1, lastStep: firstStep, recentSteps: [firstStep],
    progressFile: path.relative(resolvedRoot, progressFile),
    liveFile: path.relative(resolvedRoot, liveFile),
    stateFile: path.relative(resolvedRoot, stateFile)
  };
  const args = rawArgv.map((arg, i) => {
    const flag = rawArgv[i - 1];
    if (flag === '--root') return resolvedRoot;
    if (flag === '--task-file') return path.resolve(arg);
    if (flag === '--task' && arg.startsWith('@') && fs.existsSync(path.resolve(arg.slice(1)))) return '@' + path.resolve(arg.slice(1));
    return arg;
  }).filter(arg => arg !== '--detach');
  if (!flags['run-id']) args.push('--run-id', runId);
  let child, outFd, errFd, handedOff = false, stateWritten = false;
  try {
    outFd = fs.openSync(path.join(castDir, 'detached.out.log'), 'a');
    errFd = fs.openSync(path.join(castDir, 'detached.err.log'), 'a');
    child = spawn(process.execPath, [THIS_FILE, ...args], {
      cwd: resolvedRoot,
      detached: true,
      env: {...process.env, WT_CAST_DETACHED_RUN_ID: runId},
      stdio: ['pipe', outFd, errFd],
      windowsHide: true
    });
    if (!child.pid) {
      child.once('error', () => {});
      throw Error('无法启动后台进程');
    }
    state.runnerPid = child.pid;
    atomicJson(stateFile, state);
    stateWritten = true;
    atomicJson(path.join(castRoot, 'latest.json'), {runId, scene: state.scene, status: 'starting', sessionId: null, deeplink: null, updatedAt: now});
    fs.writeFileSync(liveFile, renderLiveMarkdown(state), 'utf8');
    handedOff = true;
  } catch (error) {
    if (stateWritten) {
      try {
        atomicJson(stateFile, {...state, status: 'failed', error: error.message, updatedAt: new Date().toISOString()});
      } catch {}
    }
    throw error;
  } finally {
    // Only transfer execution with explicit 'go' token after parent metadata is fully published.
    if (handedOff) child?.stdin?.end('go\n');
    else {
      try { child?.stdin?.end('abort\n'); } catch {}
      try { child?.kill(); } catch {}
    }
    child?.unref();
    if (outFd !== undefined) fs.closeSync(outFd);
    if (errFd !== undefined) fs.closeSync(errFd);
  }
  return {
    ok: true,
    detached: true,
    runId,
    pid: child.pid,
    stateFile: path.relative(resolvedRoot, stateFile),
    progressFile: path.relative(resolvedRoot, progressFile),
    liveFile: path.relative(resolvedRoot, liveFile),
    watchCommand: `node ${quoteShellLiteral(THIS_FILE)} watch ${runId} --root ${quoteShellLiteral(resolvedRoot)}`,
    openCommand: `node ${quoteShellLiteral(THIS_FILE)} open ${runId} --root ${quoteShellLiteral(resolvedRoot)}`
  };
}

export function inspectEnvironment({root, me = process.env.WT_COORDINATOR || 'gemini', codexBin} = {}) {
  const resolvedRoot = fs.realpathSync(root || process.cwd());
  const coordinator = normalizeCoordinator(me);
  if (!validCoordinator(coordinator)) throw Error(`无效的主助手 --me：${me}`);
  const codex = probeCodex(codexBin);
  const scenes = loadScenes(resolvedRoot);
  const members = [
    {id: 'gemini', role: '统筹 / 探索 / 交互文案 / 前端 / 最终独立验收', self: family(coordinator) === 'gemini', channel: '当前聊天（Antigravity / Gemini）'},
    {id: 'codex', role: 'GPT 专家：独立出方案 / 顾问审方案 / 后端算法执行 / 分级审改动 / 快问', self: family(coordinator) === 'codex', available: codex.available, version: codex.version, bin: codex.bin, desktopProtocol: codex.desktopProtocol, error: codex.error, channel: 'cast.mjs (codex CLI + codex:// 桌面端直达)'},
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
  const booleanFlags = new Set([
    '--help', '--json', '--dry-run', '--worktree', '--diff', '--no-open',
    '--window', '--stream', '--detach', '--tui', '--app-dir', '--force-app'
  ]);
  const valueFlags = new Set([
    '--me', '--target', '--model', '--effort', '--round', '--session', '--files',
    '--task', '--task-file', '--base', '--commit', '--root', '--sandbox', '--timeout',
    '--view', '--approval', '--limit', '--run-id'
  ]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (valueFlags.has(arg)) {
      const val = argv[i + 1];
      if (!val?.trim() || val.startsWith('--') || (arg !== '--task' && /^-[A-Za-z]/.test(val))) throw Error(`参数缺值：${arg}`);
      const key = arg.slice(2);
      if (['round', 'timeout', 'limit'].includes(key)) {
        const n = Number(val);
        if (!/^\d+$/.test(val) || !Number.isSafeInteger(n) || n < 1) throw Error(`${arg} 必须为正整数`);
        if (key === 'timeout' && n > 2147483647) throw Error('--timeout 超出定时器范围');
        flags[key] = n;
      } else if (key === 'files') {
        flags.files = val.split(',').map(s => s.trim()).filter(Boolean);
        if (!flags.files.length) throw Error('--files 不能为空');
      } else {
        flags[key] = key === 'run-id' ? validateRunId(val) : val;
      }
      i++;
    } else if (booleanFlags.has(arg)) {
      flags[arg.slice(2)] = true;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw Error(`未知参数：${arg}`);
    } else {
      positional.push(arg);
    }
  }
  return {flags, positional};
}

function runOptions(root, sceneId, flags) {
  let task = flags.task || '';
  if (flags['task-file']) task = fs.readFileSync(path.resolve(flags['task-file']), 'utf8');
  else if (task.startsWith('@') && fs.existsSync(path.resolve(task.slice(1)))) {
    task = fs.readFileSync(path.resolve(task.slice(1)), 'utf8');
  }
  return {
    root, sceneId, task,
    runId: flags['run-id'],
    me: flags.me,
    target: flags.target,
    model: flags.model,
    effort: flags.effort,
    approval: flags.approval,
    view: flags['no-open'] ? 'none' : flags.view || (flags.window ? 'both' : 'auto'),
    noOpen: Boolean(flags['no-open']),
    stream: Boolean(flags.stream || !flags.json),
    round: flags.round,
    session: flags.session,
    files: flags.files,
    worktree: Boolean(flags.worktree),
    diff: Boolean(flags.diff),
    base: flags.base,
    commit: flags.commit,
    sandboxOverride: flags.sandbox,
    timeoutMs: flags.timeout,
    dryRun: Boolean(flags['dry-run'])
  };
}

function printHelp() {
  console.log([
    'Work Together · Gemini 统筹 + GPT (Codex) 实时可见场景调度',
    '',
    '用法：',
    '  node scripts/cast.mjs show [--me gemini] [--json]',
    '  node scripts/cast.mjs doctor [--json]',
    '  node scripts/cast.mjs scenes [--json]',
    '  node scripts/cast.mjs run <plan|check|work|review|ask|自定义场景> --task <内容或@文件> [选项]',
    '  node scripts/cast.mjs status [runId] [--json]       查看实时状态、sessionId、codex:// 链接与最近步骤',
    '  node scripts/cast.mjs watch [runId]                 实时流式跟踪 Codex 执行过程直至结束',
    '  node scripts/cast.mjs open [runId] [--window|--tui|--app-dir|--force-app]  打开该会话',
    '  node scripts/cast.mjs list [--limit 15] [--json]    列出最近运行记录与 codex:// 链接',
    '',
    '常用选项：',
    '  --me <gemini|codex|...>      声明当前主助手（默认 gemini），防止调用同族自己',
    '  --view <auto|app|window|both|none>  默认 auto 在 Windows 启动实时监控窗，执行结束且会话就绪后自动拉起 codex://threads/<id>',
    '  open --force-app             运行中强制尝试打开桌面端，可能出现 thread not loaded',
    '  --window / --no-open         快捷切换实时监控窗 / 静默不弹窗',
    '  --stream                     将每一步思考/命令/文件变更实时打印到 stderr',
    '  --detach                     后台启动执行并立即返回 runId，配合 watch / open / status 跟进',
    '  --model <模型名>             临时覆盖 GPT 模型（如 gpt-5.4）',
    '  --effort <low|medium|high|xhigh>  覆盖推理深度',
    '  --approval <never|on-request|auto-review>  覆盖非交互审批策略',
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

async function main(detachedRunId) {
  const rawArgv = process.argv.slice(2);
  const {flags, positional} = parseArgs(rawArgv);
  const [cmd = 'help', ...rest] = positional;
  const root = flags.root ? path.resolve(flags.root) : process.cwd();

  const assertMaxArgs = (max) => {
    if (rest.length > max) throw Error(`多余的位置参数：${rest.slice(max).join(' ')}`);
  };

  if (cmd === 'help' || flags.help) { printHelp(); return; }

  if (cmd === 'show') {
    assertMaxArgs(0);
    const info = inspectEnvironment({root, me: flags.me || process.env.WT_COORDINATOR || 'gemini'});
    if (flags.json) { console.log(JSON.stringify(info, null, 2)); return; }
    console.log(`主助手（你自己）：${info.coordinatorLabel}（${info.coordinator}）`);
    console.log('\n可用协同成员：');
    for (const m of info.members) {
      const proto = m.desktopProtocol ? ' + codex:// 桌面端直达' : '';
      const tag = m.self ? ' [你自己]' : m.available === true ? ` [就绪: ${m.version || 'OK'}${proto}]` : m.available === false ? ` [未就绪: ${m.error}]` : '';
      console.log(`- ${m.id}${tag} — ${m.role}（${m.channel}）`);
    }
    console.log('\n内置与自定义场景：');
    for (const s of info.scenes) {
      console.log(`${s.no}. ${s.id}（${s.name}）[${s.access} | 最多${s.maxRounds}轮 | ${s.origin}] — ${s.gist}`);
      if (s.say) console.log(`   怎么说：「${s.say}」`);
    }
    console.log(`\n实时查看过程：run 在 Windows 默认启动实时监控窗看每一步，结束后自动拉起 codex://threads/<id>（防 thread not loaded）；也可用 watch、open [--window|--tui]`);
    console.log(`自定义场景目录：${info.customScenesDir}（放入 <name>.md 即可新增或覆盖）`);
    return;
  }

  if (cmd === 'doctor') {
    assertMaxArgs(0);
    const codex = probeCodex();
    const gitStatus = safeGit(root, ['rev-parse', '--is-inside-work-tree']);
    const report = {codex, gitRepo: gitStatus.ok && gitStatus.out === 'true', root: fs.realpathSync(root)};
    if (flags.json) console.log(JSON.stringify(report, null, 2));
    else console.log([
      `codex: ${codex.available ? `OK (${codex.version}) @ ${codex.bin}` : `不可用：${codex.error}`}`,
      `codex desktop protocol (codex://): ${codex.desktopProtocol ? 'OK（支持直达 Codex 桌面端会话）' : '未检测到（可用 --view window / watch / open --tui 查看过程）'}`,
      `git: ${report.gitRepo ? 'OK' : '非 Git 仓库（--diff/--worktree 需在 Git 仓库内）'}`
    ].join('\n'));
    if (!codex.available) process.exitCode = 1;
    return;
  }

  if (cmd === 'scenes') {
    assertMaxArgs(0);
    const scenes = loadScenes(fs.realpathSync(root));
    if (flags.json) console.log(JSON.stringify(scenes, null, 2));
    else for (const s of scenes) console.log(`${s.no}. ${s.id} (${s.name}) [${s.access}, max_rounds=${s.maxRounds}, ${s.origin}] — ${s.gist}`);
    return;
  }

  if (cmd === 'list') {
    assertMaxArgs(0);
    const rows = listRuns(root, flags.limit ?? 15);
    if (flags.json) { console.log(JSON.stringify(rows, null, 2)); return; }
    if (!rows.length) { console.log('当前项目还没有 cast 运行记录。'); return; }
    for (const r of rows) {
      console.log(`${r.runId} | ${r.scene} | ${r.status} | steps=${r.stepsCount} | ${r.deeplink || '无 sessionId'} | ${r.liveFile}`);
    }
    return;
  }

  if (cmd === 'status') {
    assertMaxArgs(1);
    const run = readRun(root, rest[0]);
    if (flags.json) { console.log(JSON.stringify(run, null, 2)); return; }
    console.log(`runId: ${run.runId} | 场景: ${run.sceneName || run.scene} | 状态: ${run.status}`);
    if (run.sessionId) console.log(`sessionId: ${run.sessionId}`);
    if (run.deeplink) console.log(`Codex 桌面端直达: ${run.deeplink}`);
    if (run.resumeCommand) console.log(`交互终端接管: ${run.resumeCommand}`);
    console.log(`实时面板: ${run.liveFile || run.liveAbs}`);
    if (run.recentSteps?.length) {
      console.log('\n最近步骤：');
      for (const s of run.recentSteps.slice(-10)) console.log('  ' + s);
    }
    return;
  }

  if (cmd === 'open') {
    assertMaxArgs(1);
    const res = openRun(root, rest[0], {
      tui: Boolean(flags.tui),
      appDir: Boolean(flags['app-dir']),
      window: Boolean(flags.window),
      forceApp: Boolean(flags['force-app']),
      dryRun: Boolean(flags['dry-run'])
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'watch') {
    assertMaxArgs(1);
    const finalRun = await watchRun(root, rest[0]);
    if (finalRun.status === 'boundary_violation') process.exitCode = 2;
    else if (finalRun.status !== 'completed') process.exitCode = 1;
    return;
  }

  if (cmd === 'run') {
    assertMaxArgs(1);
    if (flags.detach) {
      const info = startDetachedCast(root, rawArgv);
      console.log(JSON.stringify(info, null, 2));
      return;
    }
    const options = runOptions(root, rest[0], flags);
    const result = await runCast({...options, allowPrecreated: Boolean(detachedRunId && detachedRunId === options.runId)});
    if (flags.json || flags['dry-run']) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`runId: ${result.runId} | 场景: ${result.sceneName} (${result.scene}) 第 ${result.round}/${result.maxRounds} 轮 | 耗时: ${result.durationMs}ms`);
      if (result.sessionId) console.log(`sessionId: ${result.sessionId}`);
      if (result.deeplink) console.log(`Codex 桌面端直达: ${result.deeplink}`);
      if (result.resumeCommand) console.log(`交互终端接管: ${result.resumeCommand}`);
      if (result.worktree) console.log(`worktree: ${result.worktree.path}${result.worktree.branch ? ` (${result.worktree.branch})` : ''}`);
      if (result.changedFiles?.length) console.log(`变更文件: ${result.changedFiles.join(', ')}`);
      if (result.boundaryViolations?.length) console.log(`越界告警: ${result.boundaryViolations.join(', ')}`);
      console.log(`实时过程面板: ${result.liveFile} | 回复留痕: ${result.replyFile}`);
      console.log(`\n--- GPT 回复 ---\n${result.reply || '(无文本输出)'}\n`);
      console.log(`主助手核实提醒：${result.after}`);
    }
    if (result.boundaryViolations?.length) process.exitCode = 2;
    else if (!result.ok) process.exitCode = 1;
    return;
  }

  throw Error(`未知 cast 子命令：${cmd}（运行 cast.mjs help 查看用法）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === THIS_FILE) {
  const detachedRunId = process.env.WT_CAST_DETACHED_RUN_ID;
  delete process.env.WT_CAST_DETACHED_RUN_ID;
  try {
    if (detachedRunId) {
      let handoff = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { handoff += chunk; });
      await once(process.stdin.resume(), 'end');
      if (handoff.trim() !== 'go') process.exit(1);
    }
    await main(detachedRunId);
  } catch (error) {
    if (detachedRunId) {
      try {
        const cwdRoot = fs.realpathSync(process.cwd());
        const castRoot = path.join(cwdRoot, '.work-together', 'cast');
        const dir = resolveRunDir(cwdRoot, castRoot, detachedRunId);
        const stateFile = path.join(dir, 'state.json');
        const state = ownedDetachedState(stateFile, detachedRunId);
        if (state && !TERMINAL_STATUSES.has(state.status)) {
          const failLine = `[${formatClock()}] 后台执行失败：${error.message}`;
          try { fs.appendFileSync(path.join(dir, 'progress.log'), failLine + '\n'); } catch {}
          const updatedAt = new Date().toISOString();
          const failedState = {
            ...state,
            status: 'failed',
            error: error.message,
            updatedAt,
            stepsCount: (state.stepsCount || 0) + 1,
            lastStep: failLine,
            recentSteps: [...(state.recentSteps || []), failLine].slice(-80)
          };
          try {
            atomicJson(path.join(castRoot, 'latest.json'), {
              runId: detachedRunId, scene: failedState.scene, status: 'failed',
              sessionId: failedState.sessionId || null, deeplink: failedState.deeplink || null, updatedAt
            });
          } catch {}
          try { fs.writeFileSync(path.join(dir, 'LIVE.md'), renderLiveMarkdown(failedState), 'utf8'); } catch {}
          atomicJson(stateFile, failedState);
        }
      } catch (writeError) { console.error(writeError.message); }
    }
    console.error(error.message);
    process.exitCode = 1;
  }
}
