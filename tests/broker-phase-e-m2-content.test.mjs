import {checkedStartupFile} from '../scripts/broker-phase-e-full-startup.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import * as m from '../scripts/broker-phase-e-m2-admission.mjs';
import {normalAppMeasurementDescriptor} from '../e2e/phase-e-normal-protocol.mjs';
const sha=x=>createHash('sha256').update(x).digest('hex');
function privateFixture(t){const root=mkdtempSync(join(tmpdir(),'m2-content-'));t.after(()=>rmSync(root,{recursive:true,force:true}));let n=0;return {root,put(value){const path=join(root,`${n++}.json`),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:sha(bytes)};}};}

// Sanitized shape of the original successful ioreg command: the optional
// session screen-lock key is absent; root lock and own console binding exist.
const consoleRoot=(sessions,lock='No')=>`+-o Root  <class IORegistryEntry>\n    {\n      "IOConsoleLocked" = ${lock}\n      "IOConsoleUsers" = (${sessions})\n    }\n`;
const ownSession=(uid=process.getuid(),extra='')=>`{"kCGSSessionOnConsoleKey"=Yes,"kCGSSessionUserIDKey"=${uid}${extra}}`;
function verifyConsoleFixture(t,stdout){
  const {root,put}=privateFixture(t),interval={nonce:'observed-unlocked-entry',startedAtMs:100,finishedAtMs:200},sourceInventorySha256='a'.repeat(64);
  const command=(command,stdout)=>put({command,executionCommand:['rtk','proxy',...command],stdout,startedAtMs:120,finishedAtMs:150,exitCode:0,timedOut:false,outputTruncated:false,observerProcessReaped:true,observerCleanup:{status:'pass'}});
  const reference=put({schemaVersion:'phase-e-m2-machine-condition-v2',phase:'launch-preflight',sourceInventorySha256,interval,commands:[command(['/usr/bin/pmset','-g','batt'],"Now drawing from 'AC Power'"),command(['/usr/sbin/ioreg','-n','Root','-d1'],stdout)]});
  return ()=>m.verifyM2MachineCondition(reference,{artifactRoot:root,phase:'launch-preflight',sourceInventorySha256,interval});
}

test('M2 accepts observed global unlocked and unique own console session with absent optional screen-lock key',t=>{
  assert.equal(verifyConsoleFixture(t,consoleRoot(ownSession()))().status,'pass');
  const unrelated='      "IOKitDiagnostics" = {"com.apple.driver/Foo (1)"=2,"string"="literal { } ( ) \\\"IOConsoleLocked\\\" = Yes","data"=<010203>}\n';
  assert.equal(verifyConsoleFixture(t,consoleRoot(ownSession()).replace('    }',unrelated+'    }'))().status,'pass');
});

test('M2 console condition rejects absent, locked, malformed, duplicate, contradictory or unbound evidence',t=>{
  const own=ownSession(),uid=process.getuid();
  const cases=[
    ['missing global lock',consoleRoot(own).replace('      "IOConsoleLocked" = No\n','')],
    ['global locked',consoleRoot(own,'Yes')],['global true',consoleRoot(own,'true')],
    ['global unknown',consoleRoot(own,'Unknown')],['global boolean prefix',consoleRoot(own,'Nope')],
    ['global quoted boolean',consoleRoot(own,'"No"')],['global extra scalar',consoleRoot(own,'No false')],
    ['duplicate global',consoleRoot(own).replace('"IOConsoleLocked" = No','"IOConsoleLocked" = No\n      "IOConsoleLocked" = No')],
    ['contradictory global',consoleRoot(own).replace('"IOConsoleLocked" = No','"IOConsoleLocked" = No\n      "IOConsoleLocked" = Yes')],
    ['nested global only',consoleRoot(own).replace('"IOConsoleLocked" = No','"Unrelated" = {"IOConsoleLocked"=No}')],
    ['session locked',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=Yes'))],
    ['session true',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=true'))],
    ['session unknown',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=Unknown'))],
    ['session boolean prefix',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=Nope'))],
    ['session duplicate lock',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=No,"CGSSessionScreenIsLocked"=No'))],
    ['session contradictory lock',consoleRoot(ownSession(uid,',"CGSSessionScreenIsLocked"=No,"CGSSessionScreenIsLocked"=Yes'))],
    ['off console',consoleRoot(own.replace('=Yes','=No'))],['unknown console',consoleRoot(own.replace('=Yes','=Unknown'))],
    ['console boolean prefix',consoleRoot(own.replace('=Yes','=Yesplease'))],
    ['duplicate console key',consoleRoot(ownSession(uid,',"kCGSSessionOnConsoleKey"=Yes'))],
    ['contradictory console key',consoleRoot(ownSession(uid,',"kCGSSessionOnConsoleKey"=No'))],
    ['foreign UID',consoleRoot(ownSession(uid+1))],['UID prefix',consoleRoot(ownSession(Number(`${uid}0`)))],
    ['missing UID',consoleRoot('{"kCGSSessionOnConsoleKey"=Yes}')],
    ['quoted UID',consoleRoot(own.replace(`=${uid}`,`="${uid}"`))],
    ['duplicate UID',consoleRoot(ownSession(uid,`,"kCGSSessionUserIDKey"=${uid}`))],
    ['contradictory UID',consoleRoot(ownSession(uid,`,"kCGSSessionUserIDKey"=${uid+1}`))],
    ['ambiguous own sessions',consoleRoot(`${own},${own}`)],
    ['own session outside users',consoleRoot(ownSession(uid+1)).replace('    }',`      "Unrelated" = ${own}\n    }`)],
    ['duplicate users',consoleRoot(own).replace('"IOConsoleUsers" =',`"IOConsoleUsers" = (${own})\n      "IOConsoleUsers" =`)],
    ['malformed dictionary',consoleRoot(own.replace(',',' '))],
    ['malformed array',consoleRoot(own).replace('})','}')],
  ];
  for(const [label,stdout] of cases)assert.throws(verifyConsoleFixture(t,stdout),/M2 current owned UID unlocked console content missing/,label);
});

test('M2 preserves explicit session unlocked booleans and exact UID among foreign sessions',t=>{
  for(const lock of ['No','false'])assert.equal(verifyConsoleFixture(t,consoleRoot(ownSession(process.getuid(),`,"CGSSessionScreenIsLocked"=${lock}`),lock))().status,'pass');
  assert.equal(verifyConsoleFixture(t,consoleRoot(`${ownSession(process.getuid()+1)},${ownSession().replace('=Yes','=true')}`,'false'))().status,'pass');
});

test('M2 conditions bind own UID console content to freeze and new entry intervals, rejecting old unlocked or unrelated records',t=>{
  const {root,put}=privateFixture(t),interval={nonce:'entry-1',startedAtMs:100,finishedAtMs:200},sourceInventorySha256='a'.repeat(64);
  const command=(command,stdout)=>({command,executionCommand:['rtk','proxy',...command],stdout,startedAtMs:120,finishedAtMs:150,exitCode:0,timedOut:false,outputTruncated:false,observerProcessReaped:true,observerCleanup:{status:'pass'}});
  const power=command(['/usr/bin/pmset','-g','batt'],"Now drawing from 'AC Power'"),console=command(['/usr/sbin/ioreg','-n','Root','-d1'],consoleRoot(ownSession(process.getuid(),',"CGSSessionScreenIsLocked"=No')));
  const condition={schemaVersion:'phase-e-m2-machine-condition-v2',phase:'launch-preflight',sourceInventorySha256,interval,commands:[put(power),put(console)]},options={artifactRoot:root,phase:'launch-preflight',sourceInventorySha256,interval};
  assert.equal(m.verifyM2MachineCondition(put(condition),options).status,'pass');
  for(const changed of [{...condition,interval:{...interval,nonce:'old'}},{...condition,commands:[put(power),put({...console,startedAtMs:20,finishedAtMs:50})]},{...condition,commands:[put(power),put({...console,stdout:console.stdout.replace('Locked"=No','Locked"=Yes')})]},{...condition,commands:[put(power),put({...console,stdout:console.stdout.replace(String(process.getuid()),String(process.getuid()+1))})]}])assert.throws(()=>m.verifyM2MachineCondition(put(changed),options),/M2/);
});

test('workload parity consumes complete product/reference source, fixture payload and matching raw actions; rehashed omissions reject',t=>{
  const {root,put}=privateFixture(t),sourceInventorySha256='a'.repeat(64);
  const files=['index.html','vite.config.ts','src/main.tsx','src/App.tsx','src/diagnostics/phase-e-normal-observer.ts','e2e/phase-e-normal-protocol.mjs','e2e/phase-e-normal-protocol.d.mts','e2e/phase-e-frame-window.mjs','vite.phase-e-normal.config.ts'].map(path=>({path,bytes:1,sha256:sha(path)})),source={files};
  const topics=m.m2ReferenceTopics(),fixture=put({topics,connections:[{id:'e2e-connection',environmentKind:'fixture',defaultTenant:'public',defaultNamespace:'default'}]});
  const actions=m.m2ReferenceActions(),load={topicCount:1000,nonPersistentTopicCount:1,uiIterations:5,concurrentActions:1,cache:'retained-workspace-query-v2',idleWindowMs:2000};
  const runs=['reference','product'].map((surface,i)=>({reportNonce:surface,processRootPid:123+i,launchedAtMs:100,finalAtMs:5000}));
  const observation=surface=>({schemaVersion:'phase-e-m2-parity-observation-v2',entry:'normal-App',dispatch:'real-tauri',surface,sourceInventorySha256,frontendFiles:m.m2FrontendFiles(source,surface),fixture,load,reportNonce:surface,rootPid:surface==='reference'?123:124,startedAtMs:150,finishedAtMs:400,actions:Array.from({length:load.uiIterations},(_,iteration)=>actions.map(action=>({...action,iteration,startedAtMs:200,finishedAtMs:300,result:action.expected}))).flat()});
  const parity={schemaVersion:'phase-e-m2-parity-v2',entry:'normal-App',sourceInventorySha256,normalFrontendFiles:m.m2FrontendFiles(source,'product'),referenceFrontendFiles:m.m2FrontendFiles(source,'reference'),fixture,actions,load,observations:['reference','product'].map(s=>put(observation(s)))},options={artifactRoot:root,sourceInventorySha256,source,rawRuns:runs};
  assert.throws(()=>m.verifyM2WorkloadParity(parity,options),/subtree|ORIGINAL|serial|overlap|concurrency/,'unbound overlapping actions cannot implement full App parity');
  const sequential=surface=>({...observation(surface),actions:actions.flatMap((action,group)=>Array.from({length:load.uiIterations},(_,iteration)=>({...action,iteration,startedAtMs:200+(group*load.uiIterations+iteration)*10,finishedAtMs:210+(group*load.uiIterations+iteration)*10,result:action.expected})))});
  const bound=surface=>{const o=sequential(surface);o.reportMessage={kind:'normal-actions',reportNonce:surface,result:{surface,startedAtMs:o.startedAtMs,finishedAtMs:o.finishedAtMs,actions:o.actions}};return o;};
  for(const run of runs){run.finalMessage={result:{measurement:normalAppMeasurementDescriptor('reference'),surface:run.reportNonce}};run.reportMessages=[bound(run.reportNonce).reportMessage];}
  const grouped={...parity,observations:['reference','product'].map(s=>put(bound(s)))};
  assert.equal(m.verifyM2WorkloadParity(grouped,options).status,'pass','full App roles bind independent originals and serial action intervals');
  const nativeParity=(mutate=()=>{})=>{
    const observations=['reference','product'].map(surface=>{
      const o=bound(surface);
      o.actions=o.actions.map(row=>{
        const reorder=value=>Array.isArray(value)?value.map(reorder):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,reorder(value[key])])):value;
        return {...row,result:reorder(row.expected),expected:reorder(row.expected)};
      });
      if(surface==='product')mutate(o.actions);
      o.reportMessage=JSON.parse(JSON.stringify({...o.reportMessage,result:{...o.reportMessage.result,actions:o.actions}}));
      o.actions=o.reportMessage.result.actions;
      return o;
    });
    return {parity:{...grouped,observations:observations.map(put)},options:{...options,rawRuns:runs.map(run=>({...run,reportMessages:[observations.find(o=>o.surface===run.reportNonce).reportMessage]}))}};
  };
  const native=nativeParity();
  assert.equal(m.verifyM2WorkloadParity(native.parity,native.options).status,'pass','ORIGINAL serde reordered result AND expected survive the real parity consumer');
  for(const [name,mutate] of [
    ['wrong scalar',rows=>rows[0].result.destination='connections'],
    ['scalar type',rows=>rows[0].result.paintCompleted='true'],
    ['missing field',rows=>delete rows[0].result.paintCompleted],
    ['extra field',rows=>rows[0].expected.extra=true],
    ['wrong input',rows=>rows[5].input={value:'wrong'}],
    ['extra array item',rows=>rows[5].result.visibleTopicNames.push('wrong')],
    ['missing second paint',rows=>rows[0].expected.paintCompleted=false],
    ['serial overlap',rows=>rows[1].startedAtMs=rows[0].finishedAtMs-0.25],
    ['timestamp type',rows=>rows[0].startedAtMs=String(rows[0].startedAtMs)],
  ]){
    const bad=nativeParity(mutate);
    assert.throws(()=>m.verifyM2WorkloadParity(bad.parity,bad.options),/raw action|overlap/,name);
  }

  assert.throws(()=>m.verifyM2WorkloadParity({...grouped,schemaVersion:'phase-e-m2-parity-v1'},options),/historical|full normal/);
  assert.throws(()=>m.verifyM2WorkloadParity({...grouped,observations:[put(bound('reference')),put({...bound('product'),reportMessage:{...bound('product').reportMessage,kind:'subtree'}})]},options),/ORIGINAL/);
  assert.throws(()=>m.verifyM2WorkloadParity({...grouped,load:{...load,uiIterations:1}},options),/load/);
  assert.throws(()=>m.verifyM2WorkloadParity(grouped,{...options,rawRuns:runs.map(run=>({...run,reportMessages:[]}))}),/ORIGINAL/);
  assert.throws(()=>m.verifyM2WorkloadParity(grouped,{...options,rawRuns:runs.map(run=>({...run,finalMessage:{result:{measurement:{surface:'broker-subtree'},surface:run.reportNonce}}}))}),/subtree/);
  assert.throws(()=>m.verifyM2WorkloadParity({...grouped,load:{...load,concurrentActions:2}},options),/load/);
  for(const patch of [{normalFrontendFiles:[{path:'.gitignore',bytes:1,sha256:sha('x')}]},{fixture:put({topics:topics.slice(1),connections:[]})},{actions:actions.slice(1)},{load:{...load,topicCount:1}},{observations:[put(sequential('reference')),put({...sequential('product'),actions:[]})]},{observations:[put(sequential('reference')),put({...sequential('product'),actions:sequential('product').actions.map(a=>({...a,result:{wrong:true}}))})]}])assert.throws(()=>m.verifyM2WorkloadParity({...grouped,...patch},options),/M2/);
});

test('overhead pairs bind raw window experiment, root, fixture, workload, pool and actual sampling configuration',t=>{
  const {root,put}=privateFixture(t),artifact={path:'/private/App.app/Contents/MacOS/app',sha256:'b'.repeat(64),bytes:10},sourceInventorySha256='a'.repeat(64);
  const load={topicCount:1000,nonPersistentTopicCount:1,uiIterations:5,concurrentActions:1,cache:'retained-workspace-query-v2',idleWindowMs:2000};
  const context={fixtureRoot:root,load,workloadPhase:'idle',experimentNonce:'experiment-1',reportNonce:'run-1',sourceInventorySha256,artifact,rootIdentity:{pid:123,uid:process.getuid(),startSeconds:1,startMicroseconds:2,executablePath:artifact.path},fixture:{sha256:'c'.repeat(64)},workload:{sha256:'d'.repeat(64)},pool:{capacity:2,constructor:'lazy'}};
  const make=(mode,start,count)=>{const offsets=mode==='quiet'?[0,2000]:Array.from({length:9},(_,i)=>i*250),snapshots=offsets.map(offset=>put({rootIdentity:context.rootIdentity,reportNonce:'run-1',rootBefore:put({startedAtMs:start+offset}),resources:put({startedAtMs:start+offset,finishedAtMs:start+offset+10}),rootAfter:put({finishedAtMs:start+offset+10})}));return {schemaVersion:'phase-e-m2-overhead-window-v3',context,mode,startedAtMs:start,finishedAtMs:start+2010,observer:{collector:'complete-owned-xpc',sampleOffsetsMs:offsets,schedule:{schemaVersion:'phase-e-m2-overhead-schedule-v1',source:checkedStartupFile(new URL('../scripts/broker-phase-e-m2-content.mjs',import.meta.url).pathname),durationMs:2000,intervalMs:250,ticks:offsets.map((offset,index)=>({plannedOffsetMs:offset,plannedAtMs:start+offset,status:'sampled',sampleIndex:index,decidedAtMs:start+offset}))}},snapshots,activity:put({schemaVersion:'phase-e-m2-overhead-activity-v1',context,startedAtMs:start,finishedAtMs:start+2010,actions:[]})};};
  const quiet=make('quiet',100,2),observed=make('observed',2300,9),overhead={schemaVersion:'phase-e-m2-overhead-v2',context,windows:[{mode:'quiet',evidence:put(quiet),snapshots:quiet.snapshots},{mode:'observed',evidence:put(observed),snapshots:observed.snapshots}]};
  const options={artifactRoot:root,sourceInventorySha256,artifact,fixture:context.fixture,workload:context.workload,pool:context.pool,load,rawRuns:[{reportNonce:'run-1',processRootPid:123,fullStartup:{fixtureRoot:root,idleReadyAtMs:50},finalAtMs:5000}]};
  assert.equal(m.verifyM2OverheadBindings(overhead,options).length,2);
  const activeContext={...context,workloadPhase:'active'},activeWindow=(window,overlap=false)=>({...window,context:activeContext,activity:put({schemaVersion:'phase-e-m2-overhead-activity-v1',context:activeContext,startedAtMs:window.startedAtMs,finishedAtMs:window.finishedAtMs,actions:m.m2ReferenceActions().flatMap((action,group)=>Array.from({length:load.uiIterations},(_,iteration)=>({...action,iteration,startedAtMs:window.startedAtMs+(overlap?0:249+group*500+iteration*100),finishedAtMs:window.startedAtMs+(overlap?10:251+group*500+iteration*100),result:action.expected}))).sort((a,b)=>overlap?(a.iteration-b.iteration||a.id.localeCompare(b.id)):a.startedAtMs-b.startedAtMs)})});
  const active=(overlap=false)=>({...overhead,context:activeContext,windows:[{...overhead.windows[0],evidence:put(activeWindow(quiet))},{...overhead.windows[1],evidence:put(activeWindow(observed,overlap))}]});
  assert.throws(()=>m.verifyM2OverheadBindings(active(true),options),/serial|overlap|concurrency/);
  assert.equal(m.verifyM2OverheadBindings(active(),options).length,2);
  const quietOverlap=active();quietOverlap.windows[0].evidence=put(activeWindow(quiet,true));
  assert.throws(()=>m.verifyM2OverheadBindings(quietOverlap,options),/serial|overlap|concurrency/);
  assert.throws(()=>m.verifyM2OverheadBindings(active(),{...options,load:{...load,concurrentActions:2}}),/load/);
  for(const patch of [{activity:put({schemaVersion:'phase-e-m2-overhead-activity-v1',context:{...context,load:{...load,uiIterations:1}},startedAtMs:200,finishedAtMs:230,actions:[]})},{activity:put({schemaVersion:'phase-e-m2-overhead-activity-v1',context,startedAtMs:200,finishedAtMs:230,actions:[{id:'unexpected-query'}]})},{mode:'quiet'},{context:{...context,reportNonce:'other'}},{context:{...context,pool:{capacity:1,constructor:'eager'}}},{context:{...context,workload:{sha256:'e'.repeat(64)}}},{context:{...context,rootIdentity:{...context.rootIdentity,pid:456}}},{observer:{...observed.observer,sampleOffsetsMs:[0,10]}}])assert.throws(()=>m.verifyM2OverheadBindings({...overhead,windows:[overhead.windows[0],{...overhead.windows[1],evidence:put({...observed,...patch})}]},options),/M2/);
});
