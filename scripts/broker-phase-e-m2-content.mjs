import { normalAppActionSpecs, normalAppMeasurementDescriptor } from '../e2e/phase-e-normal-protocol.mjs';
import {createHash,randomUUID} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {readBoundOwnedJson} from './broker-phase-e-xpc-ownership.mjs';
import {recordOwnedObservation} from './broker-phase-e-owned-sampler.mjs';
import {checkedStartupFile} from './broker-phase-e-full-startup.mjs';
const check=(ok,message)=>{if(!ok)throw new TypeError('M2 '+message);};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const read=(ref,artifactRoot)=>readBoundOwnedJson(ref,{artifactRoot,maximumBytes:16*1024*1024});
const put=(root,label,value)=>{const path=join(root,`${label}-${randomUUID()}.json`),bytes=JSON.stringify(value);writeFileSync(path,bytes,{flag:'wx',mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};

// Retain dictionary entries until validation: converting to an object would
// hide duplicate or contradictory lock/session keys. Scalar tokens stay exact.
function parseConsoleRegistry(text){
  const start=text.indexOf('{');
  if(start<0||!/^\+-o Root\b[^\n]*\n\s*$/u.test(text.slice(0,start)))throw new TypeError('console root missing');
  let at=start;
  const space=()=>{const before=at;while(/\s/u.test(text[at]??'')&&at<text.length)at++;return text.slice(before,at);};
  const scalar=()=>{
    const tail=text.slice(at),match=tail.match(/^"(?:\\.|[^"\\])*"/u)??tail.match(/^<[^>]*>/u)??tail.match(/^[^\s,{}()=]+/u);
    if(!match)throw new TypeError('console scalar missing');at+=match[0].length;return match[0];
  };
  const value=()=>{
    space();const open=text[at];
    if(open!=='{'&&open!=='(')return scalar();
    at++;const end=open==='{'?'}':')',items=[];
    space();
    while(text[at]!==end){
      if(at>=text.length)throw new TypeError('console container incomplete');
      if(open==='{'){
        const raw=scalar(),key=raw.startsWith('"')?JSON.parse(raw):raw;
        if(!raw.startsWith('"')&&!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key))throw new TypeError('console key malformed');
        space();if(text[at++]!=='=')throw new TypeError('console assignment missing');
        items.push([key,value()]);
      }else items.push(value());
      const gap=space();
      if(text[at]===','){at++;space();if(text[at]===end)throw new TypeError('console trailing separator');}
      else if(text[at]!==end&&(open!=='{'||!gap.includes('\n')))throw new TypeError('console separator missing');
    }
    at++;return {kind:open==='{'?'dictionary':'array',items};
  };
  const root=value();space();if(at!==text.length)throw new TypeError('console trailing content');return root;
}

function hasOwnedUnlockedConsole(text,uid){
  try{
    if(!Number.isSafeInteger(uid)||uid<0)return false;
    const root=parseConsoleRegistry(text),entries=(node,key)=>node?.kind==='dictionary'?node.items.filter(([name])=>name===key).map(([,value])=>value):[];
    const global=entries(root,'IOConsoleLocked'),users=entries(root,'IOConsoleUsers');
    if(global.length!==1||!['No','false'].includes(global[0])||users.length!==1||users[0]?.kind!=='array')return false;
    const own=[];
    for(const session of users[0].items){
      const ids=entries(session,'kCGSSessionUserIDKey'),console=entries(session,'kCGSSessionOnConsoleKey'),locked=entries(session,'CGSSessionScreenIsLocked');
      if(ids.length!==1||typeof ids[0]!=='string'||!/^(?:0|[1-9][0-9]*)$/u.test(ids[0])||!Number.isSafeInteger(Number(ids[0]))||console.length!==1||!['Yes','true','No','false'].includes(console[0])||locked.length>1||(locked.length===1&&!['Yes','true','No','false'].includes(locked[0])))return false;
      if(ids[0]===String(uid))own.push({console:console[0],locked:locked[0]});
    }
    return own.length===1&&['Yes','true'].includes(own[0].console)&&(own[0].locked===undefined||['No','false'].includes(own[0].locked));
  }catch{return false;}
}

export async function captureM2MachineCondition({artifactRoot,sourceInventorySha256,phase,interval}){
  check(['freeze','launch-preflight'].includes(phase)&&interval?.nonce&&Number.isFinite(interval.startedAtMs),'condition collection interval required');
  const commands=[];
  for(const command of [['/usr/bin/pmset','-g','batt'],['/usr/sbin/ioreg','-n','Root','-d1']])commands.push((await recordOwnedObservation(command,{artifactRoot})).reference);
  const completed={...interval,finishedAtMs:Date.now()};
  const reference=put(artifactRoot,'m2-condition',{schemaVersion:'phase-e-m2-machine-condition-v2',phase,sourceInventorySha256,interval:completed,commands});
  verifyM2MachineCondition(reference,{artifactRoot,sourceInventorySha256,phase,interval:completed});
  return {reference,interval:completed};
}

export function verifyM2MachineCondition(reference,{artifactRoot,sourceInventorySha256,phase,interval,uid=process.getuid()}){
  const record=read(reference,artifactRoot);
  check(record.schemaVersion==='phase-e-m2-machine-condition-v2'&&record.phase===phase&&record.sourceInventorySha256===sourceInventorySha256&&equal(record.interval,interval),'condition candidate or collection interval differs');
  check(typeof interval.nonce==='string'&&interval.nonce.length>0&&Number.isFinite(interval.startedAtMs)&&interval.finishedAtMs>=interval.startedAtMs,'condition interval missing');
  check(Array.isArray(record.commands)&&record.commands.length===2,'complete condition commands required');
  const [power,console]=record.commands.map(ref=>read(ref,artifactRoot));
  for(const raw of [power,console])check(raw.exitCode===0&&raw.timedOut===false&&raw.outputTruncated===false&&raw.observerProcessReaped===true&&raw.observerCleanup?.status==='pass'&&raw.startedAtMs>=interval.startedAtMs&&raw.finishedAtMs>=raw.startedAtMs&&raw.finishedAtMs<=interval.finishedAtMs&&equal(raw.executionCommand,['rtk','proxy',...raw.command]),'condition command failed or outside actual collection interval');
  check(equal(power.command,['/usr/bin/pmset','-g','batt'])&&/Now drawing from 'AC Power'/.test(power.stdout),'actual AC power content missing');
  check(equal(console.command,['/usr/sbin/ioreg','-n','Root','-d1']),'actual console command missing');
  check(hasOwnedUnlockedConsole(console.stdout,uid),'current owned UID unlocked console content missing');
  return {status:'pass',phase,interval,reference};
}

export function m2FrontendFiles(source,surface){
  check(['product','reference'].includes(surface),'full normal App measurement role required');
  const required=['index.html','vite.config.ts','vite.phase-e-normal.config.ts','src/main.tsx','src/App.tsx','src/diagnostics/phase-e-normal-observer.ts','e2e/phase-e-normal-protocol.mjs','e2e/phase-e-normal-protocol.d.mts','e2e/phase-e-frame-window.mjs'];
  check(required.every(path=>source.files.some(f=>f.path===path)),'actual frontend entry/config source missing');
  return source.files.filter(f=>required.includes(f.path)||f.path.startsWith('src/')||f.path.startsWith('packages/broker-')).sort((a,b)=>a.path.localeCompare(b.path));
}
export function m2ReferenceTopics(){return [
  {fullName:'persistent://public/default/orders',shortName:'orders',tenant:'public',namespace:'default',persistent:true,partitions:2,partitionNames:['persistent://public/default/orders-partition-0','persistent://public/default/orders-partition-1']},
  {fullName:'non-persistent://public/default/heartbeats',shortName:'heartbeats',tenant:'public',namespace:'default',persistent:false,partitions:0,partitionNames:[]},
  ...Array.from({length:999},(_,index)=>{const shortName=`synthetic-${String(index+1).padStart(4,'0')}`,fullName=`persistent://public/default/${shortName}`;return {fullName,shortName,tenant:'public',namespace:'default',persistent:true,partitions:index%8===0?4:0,partitionNames:index%8===0?Array.from({length:4},(_,i)=>`${fullName}-partition-${i}`):[]};})];}
export function m2ReferenceActions(){return normalAppActionSpecs();}
export function m2PoolConfiguration({sourceRoot,source}){
  const path='packages/knowledge-cli/src/query-server.ts',file=source.files.find(f=>f.path===path),current=checkedStartupFile(join(sourceRoot,path));
  check(file&&current.sha256===file.sha256&&current.bytes===file.bytes,'pool source differs from frozen candidate');
  const text=readFileSync(current.path,'utf8'),size=text.match(/size: boundedInteger\(process\.env\.PENGUIN_QUERY_WORKERS, (\d+), 1, 4\)/),constructor=text.split('constructor(private readonly options:')[1]?.split('private createWorker()')[0];
  check(size&&constructor&&text.includes('private readonly slots: QueryWorkerSlot[] = [];')&&!/new Worker|createWorker\(/.test(constructor),'current pool initialization is not supported by this matched experiment');
  return {source:file,capacity:Number(size[1]),initialWorkers:0,environmentOverrides:{}};
}

function verifySerialActions(actions,expected,{startedAtMs,finishedAtMs,concurrentActions,requireExpected=false}){
  check(concurrentActions===1&&Array.isArray(actions)&&actions.length===expected.length,'serial action load/concurrency differs');
  const remaining=new Map(expected.map(action=>[`${action.id}:${action.iteration}`,action]));
  for(const action of actions){
    const key=`${action.id}:${action.iteration}`,wanted=remaining.get(key);
    check(wanted&&isDeepStrictEqual(action.input,wanted.input)&&isDeepStrictEqual(action.result,wanted.expected)&&(!requireExpected||isDeepStrictEqual(action.expected,wanted.expected)),'raw action identity/input/behavior differs');
    remaining.delete(key);
    check(Number.isFinite(action.startedAtMs)&&Number.isFinite(action.finishedAtMs)&&action.startedAtMs>=startedAtMs&&action.finishedAtMs>=action.startedAtMs&&action.finishedAtMs<=finishedAtMs,'raw action timing differs');
  }
  // The real harness groups page switches, then searches. Array ordering is
  // not the load contract; actual intervals must still be serial.
  const ordered=[...actions].sort((a,b)=>a.startedAtMs-b.startedAtMs||a.finishedAtMs-b.finishedAtMs);
  for(let i=1;i<ordered.length;i++)check(ordered[i].startedAtMs>=ordered[i-1].finishedAtMs,'serial action intervals overlap');
}

export function verifyM2WorkloadParity(parity,{artifactRoot,sourceInventorySha256,source,rawRuns}){
  check(parity?.schemaVersion==='phase-e-m2-parity-v2'&&parity.entry==='normal-App'&&parity.sourceInventorySha256===sourceInventorySha256,'full normal App workload parity candidate differs; historical subtree is not eligible');
  check(equal(parity.normalFrontendFiles,m2FrontendFiles(source,'product'))&&equal(parity.referenceFrontendFiles,m2FrontendFiles(source,'reference')),'complete actual frontend source/config binding required');
  const fixture=read(parity.fixture,artifactRoot);
  check(equal(fixture.topics,m2ReferenceTopics())&&Array.isArray(fixture.connections)&&fixture.connections.length===1&&fixture.connections[0].id==='e2e-connection'&&fixture.connections[0].environmentKind==='fixture'&&fixture.connections[0].defaultTenant==='public'&&fixture.connections[0].defaultNamespace==='default','reference/product fixture content differs from the frozen 1000-topic fixture');
  check(equal(parity.actions,m2ReferenceActions()),'original cached page-switch and search actions required');
  const load=parity.load;
  check(load?.topicCount===fixture.topics.filter(topic=>topic.persistent).length&&load.nonPersistentTopicCount===fixture.topics.filter(topic=>!topic.persistent).length&&load.uiIterations===5&&load.concurrentActions===1&&load.cache==='retained-workspace-query-v2'&&load.idleWindowMs===2000,'fixture/action/load contract differs');
  check(Array.isArray(parity.observations)&&parity.observations.length===2,'reference and normal product diagnostic observations required');
  const observations=parity.observations.map(ref=>read(ref,artifactRoot));
  for(const surface of ['reference','product']){
    const matches=observations.filter(o=>o.surface===surface);check(matches.length===1,'duplicate or missing workload surface');const o=matches[0];
    check(o.schemaVersion==='phase-e-m2-parity-observation-v2'&&o.entry==='normal-App'&&o.dispatch==='real-tauri'&&o.sourceInventorySha256===sourceInventorySha256&&equal(o.frontendFiles,m2FrontendFiles(source,surface))&&equal(o.fixture,parity.fixture)&&equal(o.load,load),'raw observed full-App source/fixture/load differs');
    const run=rawRuns.find(run=>run.reportNonce===o.reportNonce&&run.processRootPid===o.rootPid);
    check(run&&o.startedAtMs>=run.launchedAtMs&&o.finishedAtMs>=o.startedAtMs&&o.finishedAtMs<=run.finalAtMs,'behavior observation is not inside its actual native run');
    check(isDeepStrictEqual(run.finalMessage?.result?.measurement,normalAppMeasurementDescriptor(run.finalMessage?.result?.measurement?.mode))&&run.finalMessage.result.surface===surface,'subtree/fake dispatch cannot prove full normal App parity');
    check(o.reportMessage?.kind==='normal-actions'&&run.reportMessages?.some(message=>equal(message,o.reportMessage))&&equal(o.actions,o.reportMessage.result.actions)&&o.startedAtMs===o.reportMessage.result.startedAtMs&&o.finishedAtMs===o.reportMessage.result.finishedAtMs,'parity actions differ from ORIGINAL native report');
    check(Array.isArray(o.actions)&&o.actions.length===parity.actions.length*load.uiIterations,'raw action or load iteration omitted');
    const expected=parity.actions.flatMap(action=>Array.from({length:load.uiIterations},(_,iteration)=>({...action,iteration})));
    verifySerialActions(o.actions,expected,{...o,concurrentActions:load.concurrentActions,requireExpected:true});
  }
  check(observations[0].reportNonce!==observations[1].reportNonce,'normal/reference observations require independent native runs');
  return {status:'pass',fixture:parity.fixture,load,observations:parity.observations};
}

export function verifyM2OverheadBindings(overhead,{artifactRoot,sourceInventorySha256,artifact,fixture,workload,pool,load,rawRuns}){
  const context=overhead?.context;
  check(overhead?.schemaVersion==='phase-e-m2-overhead-v2'&&context?.experimentNonce&&context.reportNonce&&context.sourceInventorySha256===sourceInventorySha256&&equal(context.artifact,artifact)&&equal(context.fixture,fixture)&&equal(context.workload,workload)&&equal(context.pool,pool),'matched overhead experiment candidate/fixture/workload/pool differs');
  check(context.rootIdentity?.executablePath===artifact.path&&context.rootIdentity.uid===process.getuid()&&Number.isSafeInteger(context.rootIdentity.pid)&&context.rootIdentity.pid>0,'overhead owned root identity missing');
  check(equal(context.load,load)&&['idle','active'].includes(context.workloadPhase),'overhead actual workload phase/load required');
  const run=rawRuns?.find(run=>run.reportNonce===context.reportNonce&&run.processRootPid===context.rootIdentity.pid);
  check(run&&context.fixtureRoot===run.fullStartup?.fixtureRoot,'overhead experiment is not bound to its native fixture/run');
  check(Array.isArray(overhead.windows)&&overhead.windows.length===2&&equal(overhead.windows.map(w=>w.mode),['quiet','observed']),'quiet/observed matched pair required');
  let priorEnd=0;
  const windows=overhead.windows.map(window=>{
    const raw=read(window.evidence,artifactRoot);
    check(raw.schemaVersion==='phase-e-m2-overhead-window-v3'&&equal(raw.context,context)&&raw.mode===window.mode&&equal(raw.snapshots,window.snapshots),'raw overhead window labels or experiment binding differ');
    if(run.warmupStartPolicy==='after-authenticated-workflow-request'){
      check(equal(context.authenticationHandoff,{policy:run.warmupStartPolicy,humanWaitEvidence:run.humanWait?.evidence,waitElapsedMs:run.humanWait.finishedAtMs-run.humanWait.startedAtMs,humanAssisted:true,legacyPolicyEquivalent:false}),'overhead omitted or changed original human wait context');
    }else check(context.authenticationHandoff===undefined,'legacy overhead cannot relabel human wait');
    check(raw.startedAtMs>=priorEnd&&raw.finishedAtMs>raw.startedAtMs,'overhead experiment windows overlap');priorEnd=raw.finishedAtMs;
    check(raw.startedAtMs>=run.fullStartup.idleReadyAtMs&&raw.finishedAtMs<=run.finalAtMs,'overhead window is outside the full-startup native workload interval');
    const activity=read(raw.activity,artifactRoot);
    check(activity.schemaVersion==='phase-e-m2-overhead-activity-v1'&&equal(activity.context,context)&&activity.startedAtMs<=raw.startedAtMs&&activity.finishedAtMs>=raw.finishedAtMs,'actual workload observation does not cover the overhead window');
    const expectedActions=context.workloadPhase==='idle'?[]:Array.from({length:load.uiIterations},(_,iteration)=>m2ReferenceActions().map(action=>({...action,iteration}))).flat();
    check(Array.isArray(activity.actions)&&activity.actions.length===expectedActions.length,'overhead workload action count differs');
    verifySerialActions(activity.actions,expectedActions,{...activity,concurrentActions:load.concurrentActions});
    check(raw.observer?.collector==='complete-owned-xpc'&&Array.isArray(raw.observer.sampleOffsetsMs)&&raw.observer.sampleOffsetsMs.length===raw.snapshots.length&&raw.snapshots.length>=2,'actual observer configuration differs from retained samples');
    verifyOverheadSchedule(raw,{artifactRoot});
    verifyM2ActiveOverheadOverlap(raw,{artifactRoot});
    raw.snapshots.forEach((ref,i)=>{
      const snapshot=read(ref,artifactRoot),first=read(snapshot.rootBefore,artifactRoot),last=read(snapshot.rootAfter,artifactRoot);
      check(equal(snapshot.rootIdentity,context.rootIdentity)&&snapshot.reportNonce===context.reportNonce,'overhead snapshot root/run differs');
      check(first.startedAtMs===raw.startedAtMs+raw.observer.sampleOffsetsMs[i]&&last.finishedAtMs>=first.startedAtMs&&last.finishedAtMs<=raw.finishedAtMs,'observer schedule differs from actual command window');
    });
    return raw;
  });
  check(windows[0].snapshots.length===2&&windows[1].snapshots.length>2,'quiet boundaries and observed additional sampling must actually differ');
  return windows;
}

// This recorder owns the actual sample schedule; a caller cannot label an
// unrelated old run as quiet or observed. `sample` is the in-process SDK
// collector dependency, never a JSON or CLI callback.
export async function recordM2OverheadWindow({artifactRoot,context,mode,sample,sampleCount,observeActivity,clock={now:()=>Date.now(),wait:ms=>new Promise(resolve=>setTimeout(resolve,ms))}}){
  check(['quiet','observed'].includes(mode)&&(sampleCount===undefined||sampleCount===(mode==='quiet'?2:9)),'fixed 2s endpoints / 250ms observed schedule required');
  check(typeof sample==='function'&&typeof observeActivity==='function','actual workload and serial collector required');
  const capturedContext=structuredClone(context),snapshots=[],sampleOffsetsMs=[],intervals=[],ticks=[];
  const activityCapture=await observeActivity(capturedContext);check(typeof activityCapture?.finish==='function','actual activity capture completion required');
  let startedAtMs,finishedAtMs,activity,work,primary;
  const takeSample=async(plannedOffsetMs,status)=>{
    const result=await sample(),snapshot=read(result.snapshotIdentity,artifactRoot),first=read(snapshot.rootBefore,artifactRoot),last=read(snapshot.rootAfter,artifactRoot);
    check(equal(snapshot.rootIdentity,capturedContext.rootIdentity)&&snapshot.reportNonce===capturedContext.reportNonce,'actual overhead collector sampled another root/run');
    check(Number.isFinite(first.startedAtMs)&&last.finishedAtMs>=first.startedAtMs,'original collector interval missing');
    startedAtMs??=first.startedAtMs;
    check(!intervals.length||first.startedAtMs>=intervals.at(-1).finishedAtMs,'serial collector overlapped its ORIGINAL preceding call');
    ticks.push({plannedOffsetMs,plannedAtMs:startedAtMs+plannedOffsetMs,status,sampleIndex:snapshots.length,decidedAtMs:first.startedAtMs});
    intervals.push({startedAtMs:first.startedAtMs,finishedAtMs:last.finishedAtMs});sampleOffsetsMs.push(first.startedAtMs-startedAtMs);snapshots.push(result.snapshotIdentity);finishedAtMs=last.finishedAtMs;
  };
  try{
    await takeSample(0,'sampled');
    if(activityCapture.run){const started=await activityCapture.run();check(typeof started?.completion?.then==='function','original active completion promise required');work=started.completion;work.catch(()=>{});}
    const planned=mode==='quiet'?[2000]:Array.from({length:8},(_,i)=>(i+1)*250);
    for(const offset of planned){
      const due=startedAtMs+offset,prior=intervals.at(-1),now=clock.now();
      if(offset<2000&&due<prior.finishedAtMs){ticks.push({plannedOffsetMs:offset,plannedAtMs:due,status:'busy',sampleIndex:null,decidedAtMs:now});continue;}
      if(offset<2000&&now-due>=250){ticks.push({plannedOffsetMs:offset,plannedAtMs:due,status:'missed',sampleIndex:null,decidedAtMs:now});continue;}
      if(now<due)await clock.wait(due-now);
      await takeSample(offset,clock.now()>due?'deferred':'sampled');
    }
  }catch(error){primary=error;}
  finally{
    // Drain the ORIGINAL action promise and activity even after collection fails.
    if(work)try{await work;}catch(error){primary??=error;}
    try{activity=await activityCapture.finish();read(activity,artifactRoot);}catch(error){if(primary)primary.cleanupErrors=[...(primary.cleanupErrors??[]),error];else primary=error;}
  }
  const raw={schemaVersion:'phase-e-m2-overhead-window-v3',context:capturedContext,mode,startedAtMs,finishedAtMs,observer:{collector:'complete-owned-xpc',sampleOffsetsMs,schedule:{schemaVersion:'phase-e-m2-overhead-schedule-v1',source:checkedStartupFile(import.meta.filename),durationMs:2000,intervalMs:250,ticks}},snapshots,activity,...(primary?{status:'blocked',reason:String(primary)}:{})};
  const evidence=put(artifactRoot,'m2-overhead-window',raw);if(primary){primary.overheadEvidence=evidence;throw primary;}return {mode,evidence,snapshots};
}

function verifyOverheadSchedule(raw,{artifactRoot}){
 const schedule=raw.observer?.schedule,current=checkedStartupFile(import.meta.filename);
 check(schedule?.schemaVersion==='phase-e-m2-overhead-schedule-v1'&&schedule.durationMs===2000&&schedule.intervalMs===250&&schedule.source?.path===current.path&&schedule.source.bytes===current.bytes&&schedule.source.sha256===current.sha256,'source-bound fixed 2s/250ms observer schedule required');
 const offsets=raw.mode==='quiet'?[0,2000]:Array.from({length:9},(_,i)=>i*250);
 check(Array.isArray(schedule.ticks)&&equal(schedule.ticks.map(t=>t.plannedOffsetMs),offsets),'original planned ticks changed or missing');
 const intervals=raw.snapshots.map(ref=>{const snapshot=read(ref,artifactRoot);return {snapshot,first:read(snapshot.rootBefore,artifactRoot),last:read(snapshot.rootAfter,artifactRoot)};});
 let sampleIndex=0;
 for(const [i,tick] of schedule.ticks.entries()){
  const due=raw.startedAtMs+offsets[i];check(tick.plannedAtMs===due&&Number.isFinite(tick.decidedAtMs)&&tick.decidedAtMs>=due,'planned/actual schedule clock differs');
  if(tick.sampleIndex!==null){const item=intervals[sampleIndex];check(tick.sampleIndex===sampleIndex&&item&&['sampled','deferred'].includes(tick.status)&&tick.decidedAtMs===item.first.startedAtMs&&item.first.startedAtMs>=due&&(tick.status==='deferred'||item.first.startedAtMs-due<250),'actual scheduled collector binding differs');sampleIndex++;}
  else{const previous=intervals[sampleIndex-1];check(i>0&&i<offsets.length-1&&previous&&(['busy','missed'].includes(tick.status)),'endpoint omitted or invented tick');check(tick.status==='busy'?previous.first.startedAtMs<=due&&previous.last.finishedAtMs>due:previous.last.finishedAtMs<=due&&tick.decidedAtMs-due>=250,'busy/missed tick has no ORIGINAL timing cause');}
 }
 check(sampleIndex===intervals.length&&intervals[0].first.startedAtMs===raw.startedAtMs&&intervals.at(-1).first.startedAtMs>=raw.startedAtMs+2000&&intervals.at(-1).last.finishedAtMs===raw.finishedAtMs,'fixed endpoint samples changed');
 for(let i=1;i<intervals.length;i++)check(intervals[i].first.startedAtMs>=intervals[i-1].last.finishedAtMs,'ORIGINAL serial collector calls overlap');
 return intervals;
}

const overlaps=(start,end,actions)=>actions.some(action=>start<action.finishedAtMs&&end>action.startedAtMs);
export function verifyM2ActiveOverheadOverlap(raw,{artifactRoot,verifiedSamples}={}){
 if(raw.mode!=='observed'||raw.context.workloadPhase!=='active')return;
 const activity=read(raw.activity,artifactRoot),actions=activity.actions;let actualCommand=false,cpuInterval=false;
 const resources=raw.snapshots.map(ref=>read(read(ref,artifactRoot).resources,artifactRoot));
 for(let i=1;i<raw.snapshots.length-1;i++){
  const snapshot=read(raw.snapshots[i],artifactRoot);
  const commands=[snapshot.rootBefore,snapshot.domainBefore,snapshot.resources,snapshot.domainAfter,snapshot.rootAfter,...(snapshot.instances??[]).map(item=>item.observation)].filter(Boolean).map(ref=>read(ref,artifactRoot));
  if(commands.some(command=>overlaps(command.startedAtMs,command.finishedAtMs,actions)))actualCommand=true;
  const start=resources[i-1].startedAtMs,end=resources[i].finishedAtMs;
  if(verifiedSamples){const verified=verifiedSamples[i];if(verified.cpuStatus!=='verified-counter-delta')continue;check(verified.cpuObservationStartedAtMs===start&&verified.cpuObservationFinishedAtMs===end,'derived CPU interval differs from ORIGINAL resource commands');}
  if(overlaps(start,end,actions))cpuInterval=true;
 }
 check(actualCommand&&cpuInterval,'observed extra SDK commands and CPU intervals have no actual ORIGINAL action/paint overlap');
}

export function verifyM2OverheadPhases(overhead,options){
  check(overhead?.schemaVersion==='phase-e-m2-overhead-v3'&&Array.isArray(overhead.phases)&&overhead.phases.length===2&&equal(overhead.phases.map(phase=>phase.context?.workloadPhase),['idle','active']),'both idle and active matched overhead phases required');
  const base=({...overhead.phases[0].context});delete base.workloadPhase;delete base.experimentNonce;
  for(const phase of overhead.phases){const context={...phase.context};delete context.workloadPhase;delete context.experimentNonce;check(equal(base,context),'overhead phases use different root/artifact/source/fixture/load');}
  check(overhead.phases[0].context.experimentNonce!==overhead.phases[1].context.experimentNonce,'overhead phases require independent experiment identities');
  const windows=overhead.phases.map(phase=>verifyM2OverheadBindings(phase,options));
  check(windows[1][0].startedAtMs>=windows[0][1].finishedAtMs,'idle/active phase windows overlap');
  for(let index=0;index<windows.length;index++)for(const window of windows[index]){
    const phase=overhead.phases[index].context.workloadPhase,activity=read(window.activity,options.artifactRoot),original=activity.original;
    const run=options.rawRuns.find(run=>run.reportNonce===window.context.reportNonce&&run.processRootPid===window.context.rootIdentity.pid);
    const bound=message=>message&&run.reportMessages?.some(row=>equal(row,message));
    check(bound(original?.start)&&bound(original?.end)&&original.start.kind==='normal-'+phase+'-start'&&original.end.kind==='normal-'+phase+'-end'&&original.end.result.startRequestId===original.start.result.requestId&&activity.startedAtMs===original.start.result.startedAtMs&&activity.finishedAtMs===original.end.result.finishedAtMs&&equal(activity.actions,original.end.result.actions),'overhead activity differs from ORIGINAL normal App phase reports');
    if(phase==='active')check(bound(original.actions)&&original.actions.kind==='normal-active-actions'&&original.actions.result.startRequestId===original.start.result.requestId&&equal(activity.actions,original.actions.result.actions),'active overhead work differs from ORIGINAL normal App actions');
  }

  return windows;
}
