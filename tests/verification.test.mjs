import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {atomicJson,validatePlan,fingerprint} from '../skills/work-together/scripts/core.mjs';

const runner=fileURLToPath(new URL('../skills/work-together/scripts/workflow.mjs',import.meta.url));

test('调度器已释放锁但 PID 仍存活时，验收立即落盘，不能只排入无人处理的队列',(t)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wt-verify-'))),dir=path.join(root,'.work-together');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(dir);
  const evidence=path.join(dir,'evidence.md');fs.writeFileSync(evidence,'独立验收证据');
  const visibility={sessionId:'session',workspace:root,confirmed:true};
  const state={engine:'zcode',pid:process.pid,jobs:{draft:{id:'draft',sessionId:'session',status:'exec_done',visibility}}};
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state));
  execFileSync(process.execPath,[runner,'verify','draft',evidence],{cwd:root,timeout:5000});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state.json'))).jobs.draft.status,'verified');
});

test('verify 拒绝被篡改归属清单的计划文件，防止绕过边界检测',(t)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wt-verify-hash-'))),dir=path.join(root,'.work-together');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(dir);
  const planFile=path.join(dir,'plan.json');
  const originalPlan=validatePlan({engine:'zcode',coordinator:'gemini',concurrency:1,tasks:[{id:'draft',files:['out/a.md'],prompt:'写',acceptance:['ok']}]},root);
  const planHash=createHash('sha256').update(JSON.stringify(originalPlan)).digest('hex');
  const baseline=fingerprint(root);
  fs.mkdirSync(path.join(root,'out'),{recursive:true});
  fs.writeFileSync(path.join(root,'out','a.md'),'ok');
  fs.writeFileSync(path.join(root,'out','sneaky.md'),'extra');
  // Tamper plan.json to include sneaky.md after baseline was captured.
  const tampered={...originalPlan,tasks:[{...originalPlan.tasks[0],files:['out/a.md','out/sneaky.md']}]};
  fs.writeFileSync(planFile,JSON.stringify(tampered));
  const evidence=path.join(dir,'evidence.md');fs.writeFileSync(evidence,'独立验收证据');
  const visibility={sessionId:'s1',workspace:root,confirmed:true};
  const state={engine:'zcode',coordinator:'gemini',planFile,planHash,baseline,jobs:{draft:{id:'draft',sessionId:'s1',status:'exec_done',visibility}}};
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state));
  assert.throws(
    ()=>execFileSync(process.execPath,[runner,'verify','draft',evidence],{cwd:root,timeout:5000,encoding:'utf8',stdio:['ignore','pipe','pipe']}),
    error=>/计划文件在运行后已变化/.test(String(error.stderr||''))
  );
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state.json'))).jobs.draft.status,'exec_done');
});

test('空或损坏的 runner.lock 保守视作活跃，verify 不越权直接改写 state.json 且控制文件附带 sessionId',(t)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wt-verify-lock-'))),dir=path.join(root,'.work-together');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'runner.lock'),'');
  const evidence=path.join(dir,'evidence.md');fs.writeFileSync(evidence,'独立验收证据');
  const visibility={sessionId:'s-lock',workspace:root,confirmed:true};
  const state={engine:'zcode',jobs:{draft:{id:'draft',sessionId:'s-lock',status:'exec_done',visibility}}};
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state));
  const out=execFileSync(process.execPath,[runner,'verify','draft',evidence],{cwd:root,timeout:8000,encoding:'utf8'});
  assert.match(out,/已排队/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state.json'))).jobs.draft.status,'exec_done');
  const ctl=JSON.parse(fs.readFileSync(path.join(dir,'controls','draft.json'),'utf8'));
  assert.equal(ctl.sessionId,'s-lock');
});

test('atomicJson 在 Windows 短暂占用时重试落盘，耗尽失败时清理临时文件',(t)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wt-atomic-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const target=path.join(root,'state.json');
  const origRename=fs.renameSync;
  let calls=0;
  t.mock.method(fs,'renameSync',(from,to)=>{
    calls++;
    if(calls<=2){const err=new Error('busy');err.code=calls===1?'EBUSY':'EPERM';throw err;}
    return origRename.call(fs,from,to);
  });
  atomicJson(target,{ok:true,retried:true});
  assert.equal(calls,3);
  assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),{ok:true,retried:true});
  assert.deepEqual(fs.readdirSync(root),['state.json']);

  t.mock.restoreAll();
  t.mock.method(fs,'renameSync',()=>{const err=new Error('locked');err.code='EPERM';throw err;});
  assert.throws(()=>atomicJson(target,{ok:false}),/locked/);
  assert.deepEqual(fs.readdirSync(root),['state.json']);
  assert.deepEqual(JSON.parse(fs.readFileSync(target,'utf8')),{ok:true,retried:true});
});

test('workflow run 消费旧版控制文件时，visibility.sessionId 不匹配当前会话的记录被忽略',(t)=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'wt-ctl-session-'))),dir=path.join(root,'.work-together');
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'controls'),{recursive:true});
  const planFile=path.join(dir,'plan.json');
  const plan=validatePlan({engine:'zcode',coordinator:'gemini',concurrency:1,tasks:[{id:'a',files:['out/a.md'],prompt:'p',acceptance:['ok']}]},root);
  const planHash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  fs.writeFileSync(planFile,JSON.stringify(plan));
  const state={engine:'zcode',coordinator:'gemini',planFile,planHash,baseline:fingerprint(root),
    jobs:{a:{id:'a',status:'exec_done',engine:'zcode',sessionId:'session-new',visibility:{confirmed:true,sessionId:'session-new',workspace:root},attempted:['zcode'],history:[]}}};
  fs.writeFileSync(path.join(dir,'state.json'),JSON.stringify(state));
  // Legacy control file without top-level sessionId, pointing to an older session in visibility.sessionId.
  fs.writeFileSync(path.join(dir,'controls','a.json'),JSON.stringify({action:'verified',evidence:planFile,visibility:{confirmed:true,sessionId:'session-old',workspace:root},reviewer:'gemini'}));
  execFileSync(process.execPath,[runner,'run',planFile,'--resume'],{cwd:root,timeout:5000});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8')).jobs.a.status,'exec_done');
  // Matching visibility.sessionId still works for legacy control files.
  fs.writeFileSync(path.join(dir,'controls','a.json'),JSON.stringify({action:'verified',evidence:planFile,visibility:{confirmed:true,sessionId:'session-new',workspace:root},reviewer:'gemini'}));
  execFileSync(process.execPath,[runner,'run',planFile,'--resume'],{cwd:root,timeout:5000});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'state.json'),'utf8')).jobs.a.status,'verified');
});
