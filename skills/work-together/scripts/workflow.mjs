#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {Desktop} from './cdp.mjs';
import {validatePlan,canStart,atomicJson,summarize,fingerprint,boundaryChanges} from './core.mjs';
import {EXECUTOR_ORDER,normalizeEngine,normalizeCoordinator,validCoordinator,coordinatorLabel,candidates,selectExecutor,stopped,confirmStopped,family,lockedCandidate} from './executors.mjs';
async function connect(engine,options={}) {
  engine=normalizeEngine(engine);
  const Type=engine.startsWith('qoder')?(await import('./qoder.mjs')).QoderDesktop:Desktop;
  const desktop=new Type(engine,undefined,options);
  try{await desktop.connect();return desktop;}catch(error){desktop.close();throw error;}
}
const [cmd='help',...args]=process.argv.slice(2);
const root=fs.realpathSync(process.cwd()),dir=path.join(root,'.work-together');
const read=f=>JSON.parse(fs.readFileSync(f,'utf8'));
const stateFile=path.join(dir,'state.json');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const visibilityFile=id=>path.join(dir,id+'.visibility.json');
function inspectLock(lockFile) {
  if(!fs.existsSync(lockFile))return {exists:false,alive:false,corrupt:false,pid:null};
  let owner;
  try{owner=JSON.parse(fs.readFileSync(lockFile,'utf8'));}
  catch{return {exists:true,alive:true,corrupt:true,pid:null};}
  if(!Number.isInteger(owner?.pid)||owner.pid<=0)return {exists:true,alive:true,corrupt:true,pid:null};
  try{process.kill(owner.pid,0);return {exists:true,alive:true,corrupt:false,pid:owner.pid};}
  catch(error){
    if(error?.code==='ESRCH')return {exists:true,alive:false,corrupt:false,pid:owner.pid};
    return {exists:true,alive:true,corrupt:false,pid:owner.pid,permissionDenied:error?.code==='EPERM'};
  }
}
async function showJob(desktop,job,marker='') {
  try {const proof=await desktop.focus(root,job.sessionId,marker);atomicJson(visibilityFile(job.id),proof);job.visibility=proof;return proof;}
  catch(error){job.visibility={sessionId:job.sessionId,workspace:root,confirmed:false,error:error.message,checkedAt:new Date().toISOString()};atomicJson(visibilityFile(job.id),job.visibility);return job.visibility;}
}
function render(state) {
  const jobs=Object.values(state.jobs),used=[...new Set(jobs.map(j=>j.engine).filter(Boolean))],mixed=used.length>1;
  const engineLabel=used.length>1?`${used.join(' + ')}（默认 ${state.engine}）`:used[0]||state.engine;
  const cols=['包','状态',...(mixed?['引擎']:[]),'桌面显示已确认','桌面会话'];
  const lines=['# 协作进度','',`主持方：${state.coordinator||'codex'}${state.coordinatorHistory?.length?`（接管自 ${state.coordinatorHistory[0].from}）`:''} · 执行器：${engineLabel} · 更新：${new Date().toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}`,`模型与权限：${JSON.stringify(state.modelPolicy||{})}`,'',`| ${cols.join(' | ')} |`,'|'+cols.map(()=>'---').join('|')+'|',...jobs.map(j=>`| ${j.id} | ${j.status} | ${mixed?`${j.engine||state.engine} | `:''}${j.visibility?.confirmed?'是':'未确认'} | ${j.sessionId||'待派发'} |`)];
  lines.push('','exec_done = 执行者交回，待主持方独立验收。needs_user = 到对应桌面会话处理权限/问题。');
  if(state.boundaryViolations?.length)lines.push('',`验收阻断：发现归属清单外的变更：${state.boundaryViolations.join('、')}。需主代理查明来源与修复。`);
  for(const j of jobs)for(const h of j.history||[])lines.push('',`${j.id}：跳过/交接 ${h.engine}，${h.reason||h.status}，原会话 ${h.sessionId||'尚未创建'}`);
  fs.writeFileSync(path.join(dir,'STATUS.md'),lines.join('\n')+'\n');
  for(const j of Object.values(state.jobs).filter(j=>['needs_user','failed','unknown'].includes(j.status)))fs.writeFileSync(path.join(dir,j.id+'.review.md'),`# 本轮回顾：${j.id}\n\n状态：${j.status}\n\n会话：${j.sessionId}\n\n已完成：${j.summary||'见会话过程'}\n\n需要介入：${j.error||JSON.stringify(j.pending||[]).slice(0,2000)}\n\n下一步：处理后继续查询原会话，不重新派发。\n`);
}
async function main(){
  if(fs.existsSync(stateFile)&&read(stateFile).mode==='team'&&cmd!=='doctor')throw Error('这是 team 运行记录，请使用 scripts/team.mjs 的对应命令');
  if(cmd==='doctor') { const engines=!args[0]||args[0]==='auto'?EXECUTOR_ORDER:[normalizeEngine(args[0])];for(const engine of engines){let d;try{if(!EXECUTOR_ORDER.includes(engine))throw Error('未知执行器');d=await connect(engine);console.log(`${engine}: desktop bridge OK; ${JSON.stringify(await d.resolveModel())}`);}catch(e){console.log(`${engine}: 不可用：${e.message}`);process.exitCode=1;}finally{d?.close();}}return; }
  if(cmd==='status'){const s=read(stateFile);console.log(JSON.stringify({engine:s.engine,coordinator:s.coordinator,coordinatorHistory:s.coordinatorHistory,modelPolicy:s.modelPolicy,jobs:Object.values(s.jobs).map(({id,status,sessionId,error,summary,visibility,engine,history,selfReviewed})=>({id,status,sessionId,error,summary,visibility,engine,history,selfReviewed}))},null,2));return;}
  if(cmd==='open'){const s=read(stateFile),j=s.jobs[args[0]];if(!j?.sessionId)throw Error('未知任务包，不能打开不存在的会话');const d=await connect(j.engine||s.engine);try{const proof=await showJob(d,j,`协作任务包：${j.id}`);console.log(JSON.stringify(proof,null,2));if(!proof.confirmed)process.exitCode=2;}finally{d.close();}return;}
  if(cmd==='watch'){let previous='';for(;;){const x=read(stateFile),signature=Object.values(x.jobs).map(j=>`${j.id}: ${j.status}`).join(' | ');if(signature!==previous){previous=signature;console.log(signature);}if(Object.values(x.jobs).every(j=>['exec_done','verified','failed','unknown','cancelled','blocked'].includes(j.status)))return;await sleep(3000);} }
  if(cmd==='verify'){
    const selfReview=args.includes('--self-review');
    const [id,evidence]=args.filter(a=>a!=='--self-review'),s=read(stateFile),j=s.jobs[id];
    if(!j||j.status!=='exec_done')throw Error('仅能验收 exec_done 的包');
    if(s.coordinatorHistory?.length&&family(j.engine||'')===family(s.coordinator||'codex')&&!selfReview)
      throw Error(`接管后该包由现任主持方(${s.coordinator})同族执行，自验不成立：加 --self-review 显式登记，或交由其他工具/原主持方复核`);
    const visible=fs.existsSync(visibilityFile(id))?read(visibilityFile(id)):j.visibility;
    if(!visible?.confirmed||visible.sessionId!==j.sessionId||visible.workspace!==root)throw Error('尚未确认目标桌面会话可见；先执行 open '+id+'，核对执行过程后再验收');
    let currentViolations=s.boundaryViolations;
    if(s.baseline){
      const verifiedPlan=validatePlan(read(s.planFile),root);
      const currentPlanHash=createHash('sha256').update(JSON.stringify(verifiedPlan)).digest('hex');
      if(s.planHash&&s.planHash!==currentPlanHash)throw Error('计划文件在运行后已变化，拒绝按修改后的归属清单验收');
      currentViolations=boundaryChanges(s.baseline,fingerprint(root),verifiedPlan.tasks,root);
    }
    if(currentViolations?.length)throw Error('存在归属清单外变更，必须先修复或重新明确 Spec：'+currentViolations.join(', '));
    const file=path.resolve(evidence||'');if(!evidence||!fs.statSync(file).isFile()||!fs.readFileSync(file,'utf8').trim())throw Error('必须提供主持方独立验收证据文件');
    j.visibility=visible;
    fs.mkdirSync(path.join(dir,'controls'),{recursive:true});atomicJson(path.join(dir,'controls',id+'.json'),{action:'verified',sessionId:j.sessionId,evidence:file,visibility:visible,reviewer:s.coordinator||'codex',selfReview:selfReview||undefined});
    // A process can remain alive after the runner released its lock. Wait for an
    // acknowledgement or apply offline only after the writer has finished.
    for(let attempt=0;attempt<21;attempt++){
      const current=read(stateFile);
      if(current.jobs[id].status==='verified'){console.log(`${id}: 已验收并记录证据${selfReview?'（--self-review 自验登记）':''}`);return;}
      const lockInfo=inspectLock(path.join(dir,'runner.lock'));
      if(!lockInfo.alive){current.jobs[id].status='verified';current.jobs[id].evidence=file;current.jobs[id].visibility=visible;current.jobs[id].reviewer=s.coordinator||'codex';if(selfReview)current.jobs[id].selfReviewed=true;atomicJson(stateFile,current);render(current);console.log(`${id}: 已验收并记录证据${selfReview?'（--self-review 自验登记）':''}`);return;}
      await sleep(100);
    }
    console.log(`${id}: 验收证据已排队，等待调度器确认；用 status 查看结果`);return;
  }
  if(cmd==='cancel'){const s=read(stateFile),j=s.jobs[args[0]];if(!j?.sessionId)throw Error('未知会话');const d=await connect(j.engine||s.engine);try{await d.cancel(root,j.sessionId);fs.mkdirSync(path.join(dir,'controls'),{recursive:true});atomicJson(path.join(dir,'controls',j.id+'.json'),{action:'cancel',sessionId:j.sessionId});console.log('停止请求已送到原会话；请检查桌面最终状态');}finally{d.close();}return;}
  if(cmd==='takeover'){
    if(!args[0])throw Error('takeover 需要目标主持方/执行器：gemini / codex / '+EXECUTOR_ORDER.join(' / '));
    const engine=normalizeCoordinator(args[0]);
    if(!validCoordinator(engine))throw Error('未知执行器：'+args[0]);
    const s=read(stateFile),prev=normalizeCoordinator(s.coordinator||'codex');
    if(family(engine)===family(prev))throw Error(`主持方已是 ${prev}（同族 ${family(prev)}），无需接管`);
    const lockInfo=inspectLock(path.join(dir,'runner.lock'));
    if(lockInfo.corrupt)throw Error('发现损坏或正在写入的调度锁，暂不允许接管；请先核查原调度器状态');
    if(lockInfo.alive)throw Error(`调度器 ${lockInfo.pid} 仍在运行：先等其退出（或终止）再接管，运行中状态以 state.json 为准`);
    s.coordinatorHistory??=[];s.coordinatorHistory.push({from:prev,to:engine,at:new Date().toISOString()});
    s.coordinator=engine;atomicJson(stateFile,s);render(s);
    const risky=Object.values(s.jobs).filter(j=>family(j.engine||'')===family(engine)&&j.status!=='verified').map(j=>j.id);
    console.log(`主持方已从 ${prev} 移交给 ${engine}；现任派发将排除 ${family(engine)} 家族。`);
    console.log(risky.length?`自验风险：${risky.join('、')} 由 ${family(engine)} 家族执行且未验收，verify 需 --self-review 显式登记或交由其他工具复核。`:'无同族不可自验的未验收包。');
    console.log('继续：status / watch / verify <包ID> <证据> [--self-review]；调度器恢复用 run <plan> --resume（resume 按初始主持方校验）。');
    return;
  }
  if(cmd!=='run'){console.log('用法：workflow.mjs doctor [auto|执行器] | run <plan.json> [--resume] | open <包ID> | status | watch | verify <包ID> <验收证据文件> [--self-review] | cancel <包ID> | takeover <执行器>');return;}
  const planFile=path.resolve(args[0]||'plan.json'),plan=validatePlan(read(planFile),root);
  const planHash=createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(path.join(dir,'controls'),{recursive:true});
  const lock=path.join(dir,'runner.lock');
  const lockInfo=inspectLock(lock);
  if(lockInfo.exists){
    if(lockInfo.corrupt)throw Error('发现损坏或正在写入的调度锁，请先核查原进程后再恢复');
    if(lockInfo.alive)throw Error(`调度器 ${lockInfo.pid} 正在运行`);
    if(!args.includes('--resume'))throw Error('发现旧锁，请检查原桌面会话后用 run <plan> --resume 查询恢复');
    // Atomically move the stale lock aside and delete ONLY if it still holds the exact dead PID we inspected.
    const retired=`${lock}.stale.${process.pid}.${randomUUID().slice(0,8)}`;
    try{
      fs.renameSync(lock,retired);
      const retiredInfo=inspectLock(retired);
      if(retiredInfo.corrupt||retiredInfo.alive||retiredInfo.pid!==lockInfo.pid){
        try{fs.renameSync(retired,lock);}catch{}
        throw Error(retiredInfo.corrupt?'另一调度器正在写入锁，暂不恢复':`调度器 ${retiredInfo.pid} 正在运行`);
      }
      try{fs.unlinkSync(retired);}catch{}
    }catch(error){
      if(error?.code!=='ENOENT')throw error;
    }
  }
  let state=fs.existsSync(stateFile)&&args.includes('--resume')?read(stateFile):{engine:plan.engine,coordinator:plan.coordinator,planFile,jobs:Object.fromEntries(plan.tasks.map(t=>[t.id,{id:t.id,status:'queued',engine:t.engine||plan.engine,attempted:[],history:[]}]))};
  if(state.engine!==plan.engine||state.planFile!==planFile)throw Error('恢复时必须使用原 plan 和 engine');
  const origin=normalizeCoordinator((state.coordinatorHistory?.[0]?.from)||(state.coordinator||'codex'));
  if(origin!==plan.coordinator)throw Error('恢复时必须使用原 plan、engine 和初始主持方');
  state.coordinator=normalizeCoordinator(state.coordinator||plan.coordinator);
  if(state.planHash&&state.planHash!==planHash)throw Error('计划在运行后发生变化；恢复前须核对原计划，不允许静默更换文件归属或依赖');
  for(const t of plan.tasks)if(state.jobs[t.id]){const j=state.jobs[t.id];j.engine??=t.engine||plan.engine;j.attempted??=[];j.history??=[];}
  state.planHash=planHash;
  if(args.includes('--resume'))for(const j of Object.values(state.jobs))if(['creating','dispatching'].includes(j.status))j.status='unknown';
  if(fs.existsSync(stateFile)&&!args.includes('--resume'))throw Error('此目录已有运行记录；用 --resume 恢复，或先归档整个 .work-together 后开始新任务');
  state.pid=process.pid;
  const lockTmp=`${lock}.tmp.${process.pid}.${randomUUID().slice(0,8)}`;
  fs.writeFileSync(lockTmp,JSON.stringify({pid:process.pid}),{flag:'wx'});
  try{
    fs.linkSync(lockTmp,lock);
  }catch(error){
    if(error?.code==='EEXIST')throw Error('另一调度器正在启动或运行');
    let lockFd;
    try{lockFd=fs.openSync(lock,'wx');}catch(e){if(e?.code==='EEXIST')throw Error('另一调度器正在启动或运行');throw e;}
    try{fs.writeFileSync(lockFd,JSON.stringify({pid:process.pid}));}finally{fs.closeSync(lockFd);}
  }finally{
    try{fs.unlinkSync(lockTmp);}catch{}
  }
  state.baseline??=fingerprint(root);
  const hostLabel=coordinatorLabel(state.coordinator);
  const desktops={};
  async function getDesktop(engine){engine=normalizeEngine(engine);return desktops[engine]??(desktops[engine]=await connect(engine,{model:plan.models?.[engine]||(normalizeEngine(plan.engine)===engine?plan.model:undefined),mode:plan.mode,permissionMode:plan.permissionMode}));}
  const desktopFor=j=>getDesktop(j.engine||state.engine);
  let clean=false;
  const save=()=>{state.updatedAt=new Date().toISOString();atomicJson(stateFile,state);render(state);};
  try{
    state.modelPolicy??={};
    save();console.log(`共 ${plan.tasks.length} 包；候选顺序 ${EXECUTOR_ORDER.join(' → ')}；详细记录在 .work-together。`);
    for(;;){
      for(const task of plan.tasks){const j=state.jobs[task.id],ctl=path.join(dir,'controls',j.id+'.json');if(fs.existsSync(ctl)){const c=read(ctl);const ctlSession=c.sessionId||c.visibility?.sessionId;const sameSession=Boolean(ctlSession&&ctlSession===j.sessionId);if(c.action==='verified'&&j.status==='exec_done'&&sameSession){j.status='verified';j.evidence=c.evidence;j.visibility=c.visibility;j.reviewer=c.reviewer;if(c.selfReview)j.selfReviewed=true;}if(c.action==='cancel'&&['running','needs_user'].includes(j.status)&&sameSession)j.cancelRequested=true;}}
      for(const task of plan.tasks){const j=state.jobs[task.id];if(!['running','needs_user','unknown'].includes(j.status)||!j.sessionId)continue;
        try{const d=await desktopFor(j),previous=j.status,snap=await d.snapshot(root,j.sessionId);fs.appendFileSync(path.join(dir,j.id+'.jsonl'),JSON.stringify({at:Date.now(),engine:j.engine,sessionId:j.sessionId,snapshot:snap})+'\n');const next=summarize(snap);j.status=j.cancelRequested&&stopped(snap)?'cancelled':next;j.summary=(snap.messages?.at(-1)?.text||'').slice(-6000);j.todos=snap.todos||[];j.pending=snap.pending||[];j.error=next==='failed'?JSON.stringify(snap.error||snap.run?.error||snap.messages?.find(m=>m.error)?.error||'执行失败'):undefined;
          if(next==='needs_user'&&previous!=='needs_user')await showJob(d,j);
          if(fs.existsSync(visibilityFile(j.id)))j.visibility=read(visibilityFile(j.id));
          if(next==='failed'&&!j.cancelRequested&&plan.fallback!==false){
            await confirmStopped(d,root,j.sessionId,snap);
            const engine=normalizeEngine(j.engine);if(!j.attempted.includes(engine))j.attempted.push(engine);
            if(candidates(task.engine||plan.engine,state.coordinator,j.attempted).length){
              j.history.push({engine,sessionId:j.sessionId,status:'failed',reason:j.error,summary:j.summary,stopped:true,at:new Date().toISOString()});
              console.log(`${j.id}: ${engine} 已停止，按优先级交接下一执行器`);
              Object.assign(j,{status:'queued',sessionId:null,visibility:null,error:undefined});save();
            }
          }
        }catch(e){j.status='unknown';j.error=e.message;}
      }
      for(const task of plan.tasks){const j=state.jobs[task.id];if(j.status!=='queued')continue;
        if((task.dependsOn||[]).some(id=>['failed','cancelled','blocked'].includes(state.jobs[id].status))){j.status='blocked';j.error='前置包失败';continue;}
        if(!(task.dependsOn||[]).every(id=>state.jobs[id].status==='verified'))continue;
        const active=plan.tasks.filter(t=>['running','needs_user','unknown'].includes(state.jobs[t.id].status));
        if(active.length>=plan.concurrency||!canStart(task,active,root))continue;
        let d;
        try{
          const requested=task.engine||plan.engine;
          const probe=async engine=>{const desktop=await getDesktop(engine);desktop.modelPolicy=null;return {desktop,model:await desktop.resolveModel()};};
          let selection;
          if(plan.fallback===false){const engine=lockedCandidate(requested,state.coordinator);selection={engine,...await probe(engine),failures:[]};}
          else selection=await selectExecutor({engine:requested,coordinator:state.coordinator,attempted:j.attempted,probe});
          for(const f of selection.failures){j.history.push(f);j.attempted.push(f.engine);}
          j.engine=selection.engine;j.modelPolicy=selection.model;state.modelPolicy[j.engine]=selection.model;d=selection.desktop;j.attempted.push(j.engine);save();
        }catch(e){for(const f of e.failures||[]){j.history.push(f);j.attempted.push(f.engine);}j.status='failed';j.error=e.message;save();continue;}
        try{j.status='creating';save();j.sessionId=await d.create(root,`[${hostLabel}/${task.id}] ${task.title||task.id}`);j.status='dispatching';save();
          const prompt=`协作任务包：${task.id}\n你是执行者，${hostLabel}（主持方）负责 Spec、Plan 和独立 Verify。工作目录：${root}\n先读 ${path.join(root,plan.spec||'SPEC.md')}。\n只修改归属文件/目录：${task.files.join('、')}。同目录还有其他执行者，禁止改动其他路径、Git index、提交、推送、发布、安装全局依赖或回退他人文件。特别禁止写 .workbuddy-ai/memory、MEMORY.md 或其他共享工作日志：本包不落盘记忆；需要记忆时在最终回复交给主持方统一整理。文件归属是协作约定，不是操作系统沙箱。\n任务：${task.prompt}\n验收条件：${task.acceptance.join('；')}\n用原生待办工具维护本包进度。现场与计划不符时在边界内判断；超出边界先提问。遇到需用户决定的问题用桌面原生提问/审批，等待回答。结束只交回：变更路径、结果、测试命令/退出码、证据路径、已知问题、下一步。不得把自测称为主持方验收通过。`;
          const prior=j.history.filter(h=>h.sessionId);
          const handoff=prior.length?`\n前置执行器已停止。先检查归属文件现状，继续未完工作，不覆盖已完成产物。交接记录：${JSON.stringify(prior.map(({engine,sessionId,reason,summary})=>({engine,sessionId,reason,summary})))}`:'';
          j.requestId=`wt-${j.id}-${randomUUID()}`;save();await d.send(root,j.sessionId,prompt+handoff,j.requestId);j.status='running';j.startedAt=Date.now();save();
          await showJob(d,j,`协作任务包：${task.id}`);save();
          if(!j.visibility.confirmed)console.log(`${j.id}: 任务已提交，桌面显示未确认；请 open ${j.id}，不要重新派发。`);
        }catch(e){j.status='unknown';j.error=e.message;save();}
      }
      save();const jobs=Object.values(state.jobs);
      if(jobs.every(j=>['exec_done','verified','failed','cancelled','blocked'].includes(j.status))){state.boundaryViolations=boundaryChanges(state.baseline,fingerprint(root),plan.tasks,root);clean=true;console.log(jobs.map(j=>`${j.id}: ${j.status}`).join(' | '));if(jobs.some(j=>['failed','blocked'].includes(j.status)))process.exitCode=1;if(state.boundaryViolations.length){console.log('验收阻断：'+state.boundaryViolations.join(', '));process.exitCode=2;}if(jobs.some(j=>j.sessionId&&!j.visibility?.confirmed)){console.log('验收阻断：部分会话尚未确认桌面可见；使用 open 修复。');process.exitCode=2;}break;}
      if(jobs.some(j=>['creating','dispatching','unknown'].includes(j.status))&&!jobs.some(j=>['running','needs_user'].includes(j.status))){console.log('执行结果未知，已保留原会话与锁；检查后 --resume，禁止重派。');break;}
      await sleep(3000);
    }
  }finally{save();for(const desktop of Object.values(desktops))desktop.close();if(clean){const currentLock=inspectLock(lock);if(currentLock.exists&&!currentLock.corrupt&&currentLock.pid===process.pid)fs.unlinkSync(lock);}}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
