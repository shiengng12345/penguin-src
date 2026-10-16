import {normalAppActionSpecs} from '../e2e/phase-e-normal-protocol.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {checkedStartupFile} from '../scripts/broker-phase-e-full-startup.mjs';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {recordM2OverheadWindow,verifyM2OverheadPhases,verifyM2ActiveOverheadOverlap} from '../scripts/broker-phase-e-m2-content.mjs';

const put=(root,value)=>{const path=join(root,randomUUID()+'.json'),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};
test('active recorder brackets actual work with exactly two quiet samples and added observed samples',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-overhead-'));
  try{for(const [mode,sampleCount] of [['quiet',2],['observed',9]]){
    const sequence=[],context={rootIdentity:{pid:123},reportNonce:'run',workloadPhase:'active'};let finished=false,clock=100;
    const window=await recordM2OverheadWindow({artifactRoot:root,context,mode,sampleCount,clock:{now:()=>clock,wait:async ms=>clock+=ms},
      sample:async()=>{sequence.push('sample');const at=clock;return {snapshotIdentity:put(root,{rootIdentity:context.rootIdentity,reportNonce:'run',rootBefore:put(root,{startedAtMs:at}),rootAfter:put(root,{finishedAtMs:at})})};},
      observeActivity:async captured=>{sequence.push('begin');return {run:async()=>{sequence.push('run');return {completion:new Promise(resolve=>setTimeout(()=>{sequence.push('completed');resolve();},5))};},finish:async()=>{sequence.push('finish');finished=true;return put(root,{context:captured});}};}});
    assert.equal(window.snapshots.length,sampleCount);assert.equal(finished,true);assert.equal(sequence[0],'begin');assert.equal(sequence[1],'sample');assert.ok(sequence.indexOf('run')<sequence.indexOf('completed'));assert.equal(sequence.at(-1),'finish');
  }}finally{rmSync(root,{recursive:true,force:true});}
});
test('failed original work is awaited and activity is drained before its failure returns',async()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-overhead-'));let drained=false;
  try{await assert.rejects(recordM2OverheadWindow({artifactRoot:root,context:{rootIdentity:{pid:123},reportNonce:'run'},mode:'quiet',sampleCount:2,
    sample:async()=>({snapshotIdentity:put(root,{rootIdentity:{pid:123},reportNonce:'run',rootBefore:put(root,{startedAtMs:Date.now()}),rootAfter:put(root,{finishedAtMs:Date.now()})})}),
    observeActivity:async()=>({run:async()=>({completion:Promise.reject(new Error('original action failed'))}),finish:async()=>{drained=true;return put(root,{});}})}),/original action failed/);assert.equal(drained,true);}
  finally{rmSync(root,{recursive:true,force:true});}
});
test('formal overhead cannot omit active, duplicate a phase, or relabel an idle pair',()=>{
  assert.throws(()=>verifyM2OverheadPhases({schemaVersion:'phase-e-m2-overhead-v2',windows:[]},{}),/both idle and active/);
  for(const phases of [[],[{context:{workloadPhase:'idle'}},{context:{workloadPhase:'idle'}}],[{context:{workloadPhase:'active'}}]])assert.throws(()=>verifyM2OverheadPhases({schemaVersion:'phase-e-m2-overhead-v3',phases},{}),/both idle and active/);
});

test('both phase pairs consume their ORIGINAL report actions and reject detached or relabelled traces',()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-overhead-proof-'));
  try{
    const artifact={path:'/private/Fixture.app/Contents/MacOS/app',bytes:1,sha256:'a'.repeat(64)},load={topicCount:1000,nonPersistentTopicCount:1,uiIterations:5,concurrentActions:1,cache:'retained-workspace-query-v2',idleWindowMs:2000};
    const common={artifact,rootIdentity:{pid:123,uid:process.getuid(),executablePath:artifact.path},reportNonce:'run',fixtureRoot:root,load,sourceInventorySha256:'b'.repeat(64),fixture:{sha256:'c'.repeat(64)},workload:{sha256:'d'.repeat(64)},pool:{capacity:2}};
    const reports=[];let clock=100;
    const phases=['idle','active'].map(workloadPhase=>{const context={...common,workloadPhase,experimentNonce:workloadPhase},windows=['quiet','observed'].map(mode=>{
      const startedAtMs=clock,finishedAtMs=clock+2010;clock+=2200;
      const actions=workloadPhase==='idle'?[]:Array.from({length:5},(_,iteration)=>normalAppActionSpecs().map((action,index)=>({...action,iteration,result:action.expected,startedAtMs:startedAtMs+249+iteration*200+index*100,finishedAtMs:startedAtMs+251+iteration*200+index*100}))).flat();
      const start={kind:'normal-'+workloadPhase+'-start',result:{requestId:'start-'+startedAtMs,startedAtMs:startedAtMs-1}},end={kind:'normal-'+workloadPhase+'-end',result:{requestId:'end-'+startedAtMs,startRequestId:start.result.requestId,startedAtMs:start.result.startedAtMs,finishedAtMs:finishedAtMs+1,actions}},actionReport={kind:'normal-active-actions',result:{startRequestId:start.result.requestId,actions}};
      reports.push(start,end,...(workloadPhase==='active'?[actionReport]:[]));
      const count=mode==='quiet'?2:9,offsets=count===2?[0,2000]:Array.from({length:9},(_,i)=>i*250),snapshots=offsets.map(offset=>put(root,{rootIdentity:common.rootIdentity,reportNonce:'run',rootBefore:put(root,{startedAtMs:startedAtMs+offset}),resources:put(root,{startedAtMs:startedAtMs+offset,finishedAtMs:startedAtMs+offset+10}),rootAfter:put(root,{finishedAtMs:startedAtMs+offset+10})}));
      const raw={schemaVersion:'phase-e-m2-overhead-window-v3',context,mode,startedAtMs,finishedAtMs,observer:{collector:'complete-owned-xpc',sampleOffsetsMs:offsets,schedule:{schemaVersion:'phase-e-m2-overhead-schedule-v1',source:checkedStartupFile(resolve('scripts/broker-phase-e-m2-content.mjs')),durationMs:2000,intervalMs:250,ticks:offsets.map((offset,index)=>({plannedOffsetMs:offset,plannedAtMs:startedAtMs+offset,status:'sampled',sampleIndex:index,decidedAtMs:startedAtMs+offset}))}},snapshots,activity:put(root,{schemaVersion:'phase-e-m2-overhead-activity-v1',context,startedAtMs:start.result.startedAtMs,finishedAtMs:end.result.finishedAtMs,actions,original:{start,end,...(workloadPhase==='active'?{actions:actionReport}:{})}})};
      return {mode,evidence:put(root,raw),snapshots};
    });return {schemaVersion:'phase-e-m2-overhead-v2',context,windows};});
    const overhead={schemaVersion:'phase-e-m2-overhead-v3',phases},options={artifactRoot:root,...common,rawRuns:[{reportNonce:'run',processRootPid:123,fullStartup:{fixtureRoot:root,idleReadyAtMs:50},finalAtMs:10000,reportMessages:reports}]};
    assert.equal(verifyM2OverheadPhases(overhead,options).length,2);
    const active=phases[1].windows[1],raw=JSON.parse(readFileSync(active.evidence.path)),activity=JSON.parse(readFileSync(raw.activity.path));
    for(const displacement of [-500,2500]){const shifted=activity.actions.map((action,index)=>({...action,startedAtMs:raw.startedAtMs+displacement+index*2,finishedAtMs:raw.startedAtMs+displacement+index*2+1}));assert.throws(()=>verifyM2ActiveOverheadOverlap({...raw,activity:put(root,{...activity,actions:shifted})},{artifactRoot:root}),/no actual ORIGINAL/);}
    const verified=raw.snapshots.map(ref=>{const snapshot=JSON.parse(readFileSync(ref.path));return JSON.parse(readFileSync(snapshot.resources.path));}).map((row,index,array)=>({cpuStatus:index?'verified-counter-delta':'initial-counter-sample',cpuObservationStartedAtMs:array[Math.max(0,index-1)].startedAtMs,cpuObservationFinishedAtMs:row.finishedAtMs}));
    verifyM2ActiveOverheadOverlap(raw,{artifactRoot:root,verifiedSamples:verified});
    const altered=structuredClone(verified);altered[1].cpuObservationStartedAtMs++;assert.throws(()=>verifyM2ActiveOverheadOverlap(raw,{artifactRoot:root,verifiedSamples:altered}),/CPU interval/);
    for(const patch of [{durationMs:30000},{intervalMs:100},{ticks:raw.observer.schedule.ticks.slice(1)},{source:{...raw.observer.schedule.source,sha256:'f'.repeat(64)}}]){const bad={...raw,observer:{...raw.observer,schedule:{...raw.observer.schedule,...patch}}},changed=structuredClone(overhead);changed.phases[1].windows[1].evidence=put(root,bad);assert.throws(()=>verifyM2OverheadPhases(changed,options),/schedule|ticks/);}

    assert.throws(()=>verifyM2OverheadPhases(overhead,{...options,rawRuns:[{...options.rawRuns[0],reportMessages:reports.filter(row=>row.kind!=='normal-active-actions')}]}),/ORIGINAL/);
    assert.throws(()=>verifyM2OverheadPhases({...overhead,phases:[phases[0],{...phases[1],context:{...phases[1].context,pool:{capacity:1}}}]},options),/different root/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
