// Controlled private-byte fixtures exercise production readers/scheduler, never native proof.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {createNormalAppControl} from '../scripts/broker-phase-e-normal-control.mjs';
import {writeNormalAppFormalActivity,verifyNormalAppFormalActivity} from '../scripts/broker-phase-e-normal-activity.mjs';
import {deriveNativeReferenceEvidence} from '../scripts/broker-phase-e-native.mjs';
import {recordM2OverheadWindow,verifyM2OverheadBindings} from '../scripts/broker-phase-e-m2-content.mjs';
import {m2ReferenceActions} from '../scripts/broker-phase-e-m2-content.mjs';
function bytesFixture(t){const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-repair-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const put=value=>{const path=join(root,randomUUID()+'.json'),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};return {root,put};}
function formalRun(t,transformActions=actions=>actions){const f=bytesFixture(t),control=createNormalAppControl({parent:f.root,reportNonce:'run',fixtureNonce:'fixture'});control.bindRoot(123);const request=control.request('actions').request;
 const actions=transformActions(Array.from({length:5},(_,iteration)=>m2ReferenceActions().map((action,index)=>({...action,iteration,result:action.expected,startedAtMs:3200+iteration*20+index*10,finishedAtMs:3210+iteration*20+index*10}))).flat());
 const reportMessage={kind:'normal-actions',reportNonce:'run',result:{requestId:request.id,startedAtMs:3100,finishedAtMs:3300,completedEndpoint:'normal-actions-final-second-paint',actions,uiRuns:Array.from({length:5},()=>({cachedPageSwitchMs:10,cachedTopicSearchMs:10,frameGapsMs:[16,17],longTasksMs:[]}))}};request.requestedAtMs=3000;
 // Replace the fixture request time through a new original control, not the reader's input only.
 const archive=control.capture(),rows=Buffer.from(archive.bytesBase64,'base64').toString().trim().split('\n').map(JSON.parse);rows.at(-1).request.requestedAtMs=3000;const content=Buffer.from(rows.map(row=>JSON.stringify(row)+'\n').join(''));writeFileSync(control.path,content);archive.bytesBase64=content.toString('base64');control.close();
 const formalActivity=writeNormalAppFormalActivity({artifactRoot:f.root,reportNonce:'run',rootPid:123,request,reportMessage,sourceRoot:resolve('.')});
 const report=join(f.root,'report.jsonl');writeFileSync(report,JSON.stringify(reportMessage)+'\n',{mode:0o600});const body=readFileSync(report);
 const run={reportNonce:'run',processRootPid:123,launchedAtMs:0,readyAtMs:100,readyAtMonotonicNs:'100000000',finalAtMs:10000,formalActivity,normalControl:f.put(archive),reportArtifact:{path:report,bytes:body.length,sha256:createHash('sha256').update(body).digest('hex')},reportMessages:[reportMessage],fullStartup:{completedObservedAtMs:200,idleReadyAtMs:1000,idleReadyAtMonotonicNs:'1000000000',warmup:{idleReadyAtMs:1000,idleReadyAtMonotonicNs:'1000000000',expectedLedgerSeq:1,replayedLedgerSeq:1}},finalMessage:{result:{measurement:{surface:'normal-App'},actions,uiRuns:reportMessage.result.uiRuns,longTaskApi:'unavailable',mainThreadStallApi:'request-animation-frame-gap'}},samples:[{status:'pass',timestampMs:900,rssMiB:999},{status:'pass',timestampMs:1500,rssMiB:200,cpuPercent:0.1,cpuObservationStartedAtMs:1200,cpuObservationFinishedAtMs:1500},{status:'pass',timestampMs:2200,rssMiB:200,cpuPercent:0.1,cpuObservationStartedAtMs:1500,cpuObservationFinishedAtMs:2200},{status:'pass',timestampMs:3100,rssMiB:300,cpuPercent:0.2,cpuObservationStartedAtMs:2200,cpuObservationFinishedAtMs:3100},{status:'pass',timestampMs:3250,rssMiB:400,cpuPercent:0.3,cpuObservationStartedAtMs:3100,cpuObservationFinishedAtMs:3250}]};return {...f,run,reportMessage};}

test('formal actual endpoint excludes low/high later overhead without changing raw startup/idle or CPU denominators',t=>{const {run}=formalRun(t),before=deriveNativeReferenceEvidence([run]);for(const rssMiB of [1,9999]){const changed={...run,samples:[...run.samples,{status:'pass',timestampMs:4000,rssMiB}]};const after=deriveNativeReferenceEvidence([changed]);assert.deepEqual(after.processSamples,before.processSamples);for(const key of ['idleMemory','activeMemory','idleCpu','ui','coldStart'])assert.equal(after.metricSampleCounts[key],before.metricSampleCounts[key]);assert.deepEqual(after.budgets,before.budgets);assert.equal(after.metricSampleCounts.rawProcess,before.metricSampleCounts.rawProcess+1);assert.equal(changed.samples[0].rssMiB,999);assert.equal(changed.samples.length,6);}assert.equal(verifyNormalAppFormalActivity(run).finishedAtMs,3300);});
test('formal endpoint rejects missing, wrong nonce/request/source/paint and changed original report',t=>{const f=formalRun(t);for(const mutate of [r=>delete r.formalActivity,r=>r.reportNonce='other',r=>r.finalMessage.result.actions[9].finishedAtMs++,r=>r.reportMessages=[]]){const bad=structuredClone(f.run);mutate(bad);assert.throws(()=>verifyNormalAppFormalActivity(bad));}const body=JSON.parse(readFileSync(f.run.formalActivity.path));for(const patch of [{finishedAtMs:9999},{request:{...body.request,id:'other'}},{completedEndpoint:'generic-root'},{sourceInputs:[]}])assert.throws(()=>verifyNormalAppFormalActivity({...f.run,formalActivity:f.put({...body,...patch})}));});
test('schedule records original 2s endpoints/250ms ticks, serial busy/deferred samples and no phantom snapshots',async t=>{const {root,put}=bytesFixture(t);let clock=0,live=0,maxLive=0;const context={rootIdentity:{pid:123},reportNonce:'run',workloadPhase:'idle'};
 const window=await recordM2OverheadWindow({artifactRoot:root,context,mode:'observed',sample:async()=>{live++;maxLive=Math.max(maxLive,live);const startedAtMs=clock;clock+=400;live--;return {snapshotIdentity:put({rootIdentity:context.rootIdentity,reportNonce:'run',rootBefore:put({startedAtMs}),rootAfter:put({finishedAtMs:clock})})};},observeActivity:async()=>({finish:async()=>put({})}),clock:{now:()=>clock,wait:async ms=>{clock+=ms;}}});
 const raw=JSON.parse(readFileSync(window.evidence.path));assert.equal(raw.observer.schedule.durationMs,2000);assert.equal(raw.observer.schedule.intervalMs,250);assert.deepEqual(raw.observer.schedule.ticks.map(tick=>tick.plannedOffsetMs),[0,250,500,750,1000,1250,1500,1750,2000]);assert.equal(maxLive,1);assert.ok(raw.observer.schedule.ticks.some(tick=>tick.status==='busy'));assert.equal(raw.observer.schedule.ticks.filter(tick=>tick.sampleIndex!==null).length,raw.snapshots.length);assert.equal(raw.observer.sampleOffsetsMs.at(-1)>=2000,true);});

test('reader rederives busy/missed/deferred causes and rejects fake tick, schedule, root and endpoint changes',async t=>{
 const {root,put}=bytesFixture(t),artifact={path:'/private/Owned.app/Contents/MacOS/app',bytes:1,sha256:'a'.repeat(64)},load={topicCount:1000,nonPersistentTopicCount:1,uiIterations:5,concurrentActions:1,cache:'retained-workspace-query-v2',idleWindowMs:2000};
 const context={experimentNonce:'experiment',rootIdentity:{pid:123,uid:process.getuid(),executablePath:artifact.path},reportNonce:'run',workloadPhase:'idle',fixtureRoot:root,artifact,sourceInventorySha256:'b'.repeat(64),fixture:{sha256:'c'.repeat(64)},workload:{sha256:'d'.repeat(64)},pool:{capacity:2},load};let clock=100;
 const make=mode=>recordM2OverheadWindow({artifactRoot:root,context,mode,clock:{now:()=>clock,wait:async ms=>clock+=ms},sample:async()=>{const startedAtMs=clock;clock+=400;return {snapshotIdentity:put({rootIdentity:context.rootIdentity,reportNonce:'run',rootBefore:put({startedAtMs}),rootAfter:put({finishedAtMs:clock})})};},observeActivity:async captured=>{const startedAtMs=clock;return {run:mode==='observed'?async()=>{clock+=800;return {completion:Promise.resolve()};}:undefined,finish:async()=>put({schemaVersion:'phase-e-m2-overhead-activity-v1',context:captured,startedAtMs,finishedAtMs:clock,actions:[]})};}});
 const quiet=await make('quiet'),observed=await make('observed'),overhead={schemaVersion:'phase-e-m2-overhead-v2',context,windows:[quiet,observed]},options={artifactRoot:root,...context,rawRuns:[{reportNonce:'run',processRootPid:123,fullStartup:{fixtureRoot:root,idleReadyAtMs:0},finalAtMs:clock+100}]};
 const windows=verifyM2OverheadBindings(overhead,options),raw=windows[1];for(const status of ['busy','missed','deferred'])assert(raw.observer.schedule.ticks.some(t=>t.status===status));assert.equal(windows[0].snapshots.length,2);
 const patchRaw=patch=>({...overhead,windows:[quiet,{...observed,evidence:put(patch)}]});
 for(const edit of [r=>r.observer.schedule.ticks[0].sampleIndex=1,r=>r.observer.schedule.ticks[2].status='busy',r=>r.observer.sampleOffsetsMs[1]++,r=>delete r.observer.schedule,r=>r.finishedAtMs++,r=>r.context.rootIdentity.pid=321]){const bad=structuredClone(raw);edit(bad);assert.throws(()=>verifyM2OverheadBindings(patchRaw(bad),options));}
});

function serdeActionRows(actions) {
  // Native serde reorders dictionaries. Preserve that independent transport
  // behavior recursively while arrays and every contract value stay exact.
  const reorder=value=>Array.isArray(value)?value.map(reorder):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,reorder(value[key])])):value;
  return actions.map(row=>({...row,result:reorder(row.expected),expected:reorder(row.expected)}));
}

test('formal endpoint accepts ORIGINAL serde object member order in both result and expected', t => {
  const {run}=formalRun(t,serdeActionRows);
  assert.equal(verifyNormalAppFormalActivity(run).finishedAtMs,3300);
  const saved=JSON.parse(readFileSync(run.formalActivity.path));
  assert.deepEqual(Object.keys(saved.reportMessage.result.actions[0].result),['currentConfigurationMatched','destination','paintCompleted','query']);
  assert.deepEqual(saved.reportMessage.result.actions[1].result,m2ReferenceActions()[1].expected);
});

test('formal serde action contracts still reject scalar, type, membership, input and second-paint defects', async t => {
  const cases=[
    ['wrong selected tab',rows=>rows[0].result.destination='connections'],
    ['boolean string',rows=>rows[0].result.paintCompleted='true'],
    ['missing paint result',rows=>delete rows[0].result.paintCompleted],
    ['false second paint',rows=>rows[0].result.paintCompleted=false],
    ['extra result field',rows=>rows[0].result.extra=true],
    ['missing expected field',rows=>delete rows[1].expected.visibleTopicNames],
    ['extra expected field',rows=>rows[1].expected.extra=true],
    ['wrong expected scalar',rows=>rows[0].expected.destination='connections'],
    ['wrong search input',rows=>rows[1].input.value='persistent://public/default/other'],
    ['input type',rows=>rows[1].input.value=7],
    ['extra input field',rows=>rows[1].input.extra=true],
    ['wrong result topic',rows=>rows[1].result.visibleTopicNames[0]='persistent://public/default/other'],
    ['extra result topic',rows=>rows[1].result.visibleTopicNames.push('persistent://public/default/other')],
    ['iteration type',rows=>rows[0].iteration='0'],
    ['action order',rows=>[rows[0],rows[1]]=[rows[1],rows[0]]],
    ['actual serial overlap',rows=>rows[1].startedAtMs=rows[0].finishedAtMs-0.25],
    ['finish precedes start',rows=>rows[0].finishedAtMs=rows[0].startedAtMs-0.25],
    ['timestamp type',rows=>rows[0].startedAtMs=String(rows[0].startedAtMs)],
    ['nonfinite timestamp',rows=>rows[0].startedAtMs=NaN],
    ['missing action',rows=>rows.pop()],
    ['final second-paint endpoint',rows=>rows[9].finishedAtMs+=0.25],
  ];
  for(const [name,mutate] of cases) await t.test(name,t=>{
    assert.throws(()=>formalRun(t,actions=>{const rows=serdeActionRows(actions);mutate(rows);return rows;}),/normal formal activity/);
  });
});

test('formal serde report reader preserves ordered arrays and exact original report binding', t => {
  const f=formalRun(t,serdeActionRows);
  const reversed=structuredClone(f.run);
  reversed.finalMessage=structuredClone(reversed.finalMessage);
  reversed.finalMessage.result.actions.reverse();
  assert.throws(()=>verifyNormalAppFormalActivity(reversed),/formal five iterations/);
  const frames=structuredClone(f.run);
  frames.finalMessage=structuredClone(frames.finalMessage);
  frames.finalMessage.result.uiRuns[0].frameGapsMs=[17,16];
  assert.throws(()=>verifyNormalAppFormalActivity(frames),/formal five iterations/);
  const changed=JSON.parse(readFileSync(f.run.formalActivity.path));
  changed.reportMessage.result.actions[0].result=Object.fromEntries(Object.entries(changed.reportMessage.result.actions[0].result).reverse());
  assert.throws(()=>verifyNormalAppFormalActivity({...f.run,formalActivity:f.put(changed)}),/ORIGINAL report bytes/);
});
