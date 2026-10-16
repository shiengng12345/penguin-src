import {normalAppQuery} from '../e2e/phase-e-normal-protocol.mjs';
import test from 'node:test';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {verifyNormalAppResourceReadiness} from '../scripts/broker-phase-e-native-ownership.mjs';
import assert from 'node:assert/strict';
import { normalAppMeasurementDescriptor, normalAppResourceBoundary, runNormalAppActions, completedNormalExplorerQuery } from '../e2e/phase-e-normal-protocol.mjs';
import { classifyNativeProcessSamples } from '../scripts/broker-phase-e-native.mjs';

test('normal entry descriptor requires full App, real dispatch, five serial iterations', () => {
  const reference=normalAppMeasurementDescriptor('reference');
  assert.equal(reference.surface,'normal-App');
  assert.equal(reference.dispatch,'real-tauri');
  assert.equal(reference.uiIterations,5);
  assert.equal(reference.concurrentActions,1);
  assert.equal(reference.idleWindowMs,2000);
  assert.throws(()=>normalAppMeasurementDescriptor('subtree'),/mode/);
});

test('resource boundary keeps UI cold anchor independent from original warmup/readback', () => {
  const run={readyAtMs:100,readyAtMonotonicNs:'100000000',fullStartup:{completedObservedAtMs:200,warmup:{idleReadyAtMs:400,idleReadyAtMonotonicNs:'400000000',expectedLedgerSeq:3,replayedLedgerSeq:3},idleReadyAtMs:400,idleReadyAtMonotonicNs:'400000000'}};
  assert.deepEqual(normalAppResourceBoundary(run),{uiReadyAtMs:100,idleReadyAtMs:400,idleReadyAtMonotonicNs:'400000000',idleWindowMs:2000});
  for(const mutate of [r=>r.fullStartup.warmup.expectedLedgerSeq=0,r=>r.fullStartup.idleReadyAtMs=401,r=>r.fullStartup.warmup.replayedLedgerSeq=2,r=>r.fullStartup.completedObservedAtMs=500,r=>r.fullStartup.idleReadyAtMonotonicNs='99000000',
    ...[undefined,NaN,2.5,-1].map(value=>r=>r.fullStartup.warmup.replayedLedgerSeq=value)]){
    const bad=structuredClone(run);mutate(bad);assert.throws(()=>normalAppResourceBoundary(bad));
  }
});

test('classification retains startup observations and starts exact two seconds at warmup anchor', () => {
  const samples=[90,150,350,400,800,2399,2400,2600].map(timestampMs=>({timestampMs,status:'pass',rssMiB:timestampMs===350?999:200}));
  const classified=classifyNativeProcessSamples(samples,{readyAtMs:100,idleReadyAtMs:400,finalAtMs:2700,idleWindowMs:2000});
  assert.deepEqual(classified.idle.map(s=>s.timestampMs),[400,800,2399]);
  assert.deepEqual(classified.active.map(s=>s.timestampMs),[2400,2600]);
  assert.equal(samples.length,8);assert.equal(samples[2].rssMiB,999);
  assert.throws(()=>classifyNativeProcessSamples(samples,{readyAtMs:100,idleReadyAtMs:99,finalAtMs:2700,idleWindowMs:2000}));
  assert.throws(()=>classifyNativeProcessSamples(samples,{readyAtMs:100,idleReadyAtMs:400,finalAtMs:2700,idleWindowMs:30000}));
});

function actionAdapter({wrongResult=false,rejectPaint=false}={}){
  let clock=100,live=0,maxLive=0;const trace=[];
  return {trace,get maxLive(){return maxLive;},now:()=>++clock,
    prepare:async iteration=>{trace.push(['prepare',iteration]);},
    perform:async action=>{live++;maxLive=Math.max(maxLive,live);trace.push(['input',action.id]);await Promise.resolve();live--;},
    complete:async action=>{trace.push(['complete',action.id]);return wrongResult?{paintCompleted:true}:structuredClone(action.expected);},
    paint:async()=>{trace.push(['paint']);if(rejectPaint)throw new Error('paint failed');},
    frameWindow:async task=>({value:await task(),frameGapsMs:[16,17],longTasksMs:[]})};
}

test('actual action completion/paint timing yields five iterations and serial raw inputs',async()=>{
  const adapter=actionAdapter();const result=await runNormalAppActions(adapter);
  assert.equal(result.actions.length,10);assert.equal(result.uiRuns.length,5);assert.equal(adapter.maxLive,1);
  assert.deepEqual(result.actions.filter(a=>a.id==='cachedTopicSearch').map(a=>a.input.value),Array(5).fill('persistent://public/default/orders'));
  assert.ok(result.actions.every(a=>a.result.paintCompleted&&a.finishedAtMs>a.startedAtMs));
  for(let i=1;i<result.actions.length;i++)assert.ok(result.actions[i].startedAtMs>=result.actions[i-1].finishedAtMs);
  assert.deepEqual(result.uiRuns[0].pageSwitchFrameGapsMs,[16,17]);
});

test('a mismatched completed DOM state or failed paint rejects, never emits a made-up duration',async()=>{
  await assert.rejects(runNormalAppActions(actionAdapter({wrongResult:true})),/completed state/);
  await assert.rejects(runNormalAppActions(actionAdapter({rejectPaint:true})),/paint failed/);
  await assert.rejects(runNormalAppActions(actionAdapter(),{uiIterations:1}),/five/);
});

test('resource phase reader requires ORIGINAL workflow and readback artifacts before accepting the later idle anchor',()=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-boundary-'));
  const put=value=>{const path=join(root,randomUUID()+'.json'),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};
  try{
    const workflow={kind:'normal-workflow-prepared',result:{endpoint:'normal-Broker-1000-persistent-query-second-paint-v2',workspaceLifecycle:'retained-state-v2',query:normalAppQuery(),configurationIdentity:'["e2e-connection",1,"fixture"]',connectionId:'e2e-connection',topicCount:1000,dispatch:'real-tauri',completedAtMs:250}},warmup={reportNonce:'run',fixtureRoot:root,idleReadyAtMs:400,idleReadyAtMonotonicNs:'400000000',expectedLedgerSeq:3,replayedLedgerSeq:3,postReadbackInventory:put({reportNonce:'run',rootIdentity:{pid:123}})};
    const evidence=put(warmup),run={reportNonce:'run',processRootPid:123,readyAtMs:100,webviewReadyAtMs:90,readyAtMonotonicNs:'100000000',reportMessages:[workflow],fullStartup:{fixtureRoot:root,completedObservedAtMs:200,warmup:{...warmup,evidence},warmupEvidence:evidence,idleReadyAtMs:400,idleReadyAtMonotonicNs:'400000000',workflowPrepared:workflow}};
    assert.equal(verifyNormalAppResourceReadiness(run,{artifactRoot:root}).formalM2Pass,false);
    for(const mutate of [r=>r.fullStartup.workflowPrepared.result.endpoint='normal-Broker-1000-topic-second-paint',r=>r.fullStartup.workflowPrepared.result.configurationIdentity='["e2e-connection",0,""]',r=>r.fullStartup.workflowPrepared.result.query.persistent=false,r=>r.reportMessages=[],r=>r.fullStartup.workflowPrepared.result.topicCount=999,r=>r.fullStartup.workflowPrepared.result.completedAtMs=401,r=>r.fullStartup.warmup.replayedLedgerSeq=4,r=>r.fullStartup.warmupEvidence=put({...warmup,reportNonce:'other'})]){const bad=structuredClone(run);mutate(bad);assert.throws(()=>verifyNormalAppResourceReadiness(bad,{artifactRoot:root}));}
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('retained workspace v2 requires matching completed actual identity, namespace, domain and page',()=>{
 const identity='["e2e-connection",1,"fixture"]',query=normalAppQuery('persistent://public/default/orders');
 const result={active:true,state:'ready',observedAt:'2026-10-14T00:00:00Z',currentIdentity:identity,
  requested:{identity,tenant:'public',namespace:'default',persistent:true,search:query.search,offset:0,limit:25},
  page:{total:1,offset:0,limit:25},names:['persistent://public/default/orders']};result.completed=structuredClone(result.requested);
 assert.equal(completedNormalExplorerQuery(result,query,identity),true);
 for(const edit of [r=>r.active=false,r=>r.state='loading',r=>r.completed=null,r=>r.completed.identity='["e2e-connection",2,"rotated"]',r=>r.currentIdentity='["e2e-connection",2,"rotated"]',r=>r.requested.search='',r=>r.completed.namespace='other',r=>r.completed.persistent=false,r=>r.completed.offset=25,r=>r.page.offset=25,r=>r.page.total=1000,r=>r.names=[],r=>r.observedAt=null]){const wrong=structuredClone(result);edit(wrong);assert.equal(completedNormalExplorerQuery(wrong,query,identity),false);}
 assert.equal(completedNormalExplorerQuery({selectedTab:'Topics',paintCompleted:true},query,identity),false);
 assert.equal(normalAppMeasurementDescriptor().schemaVersion,'phase-e-normal-App-measurement-v2');
 assert.equal(normalAppMeasurementDescriptor().workspaceLifecycle,'retained-state-v2');
});
