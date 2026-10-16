import {normalAppMeasurementDescriptor} from '../e2e/phase-e-normal-protocol.mjs';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {appendFileSync,chmodSync,linkSync,mkdtempSync,readFileSync,readdirSync,realpathSync,rmSync,statSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import test from 'node:test';
import {recordOwnedObservation,ownedObservationIdentity} from '../scripts/broker-phase-e-owned-sampler.mjs';
import * as ownership from '../scripts/broker-phase-e-native-ownership.mjs';

const worker=resolve('scripts/broker-phase-e-native-ready-observer.mjs');
function fixture(t){
  const artifactRoot=realpathSync(mkdtempSync(join(tmpdir(),'penguin-ready-observer-test-')));
  t.after(()=>rmSync(artifactRoot,{recursive:true,force:true}));
  const reportFile=join(artifactRoot,'native-report.jsonl'),reportNonce='owned-ready-fixture';
  // Actual private files/processes, synthetic IPC messages; not a native App run.
  const common={phase:'E',stage:'E1',environment:'native-macos',reportNonce};
  const startup={...common,kind:'native-process-started',claimClass:'diagnostic',result:{pid:process.pid}};
  const ready={...common,kind:'ready',claimClass:'reference-performance',
    result:{subject:'penguin-tauri-native-app',buildProfile:'release',referenceMachine:true,webviewReadyAtEpochMs:Date.now()}};
  writeFileSync(reportFile,JSON.stringify(startup)+'\n',{flag:'wx',mode:0o600});
  const observationRoot=mkdtempSync(join(artifactRoot,'raw-'));
  const run=timeoutMs=>recordOwnedObservation([process.execPath,worker,'--report-file',reportFile,
    '--report-nonce',reportNonce,'--artifact-root',artifactRoot,'--timeout-ms',String(timeoutMs??100)],{artifactRoot:observationRoot,timeoutMs:5000});
  return{artifactRoot,reportFile,reportNonce,startup,ready,run};
}

test('independent readiness observer freezes actual private nonce-bound IPC bytes and a bounded monotonic ready time',async t=>{
  const f=fixture(t);appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');
  const actual=await f.run();
  assert.equal(actual.raw.exitCode,0,actual.raw.stderr);
  const body=JSON.parse(actual.raw.stdout);
  assert.equal(body.status,'ready-observed');
  assert.equal(body.reportNonce,f.reportNonce);
  assert.equal(body.monotonicClock,'node-process-hrtime-nanoseconds');
  assert.deepEqual(body.readyMessage,f.ready);
  assert(BigInt(actual.raw.startedAtMonotonicNs)<=BigInt(body.readyObservedAtMonotonicNs));
  assert(BigInt(body.readyObservedAtMonotonicNs)<=BigInt(actual.raw.firstStdoutAtMonotonicNs));
  assert(BigInt(body.readyObservedAtMonotonicNs)<=BigInt(actual.raw.finishedAtMonotonicNs));
  assert(body.readyObservedAtMs>=actual.raw.startedAtMs&&body.readyObservedAtMs<=actual.raw.finishedAtMs);
  assert.deepEqual(readFileSync(body.reportPrefix.path),readFileSync(f.reportFile));
  assert(body.reportPrefix.path.startsWith(f.artifactRoot+'/'));
  const bytes=readFileSync(body.reportPrefix.path);
  assert.equal(body.reportPrefix.bytes,bytes.length);
  assert.equal(body.reportPrefix.sha256,createHash('sha256').update(bytes).digest('hex'));
  appendFileSync(f.reportFile,JSON.stringify({kind:'final',reportNonce:f.reportNonce})+'\n');
  assert.deepEqual(readFileSync(body.reportPrefix.path),bytes,'later live appends cannot replace the readiness original');
  assert.equal(actual.raw.observerCleanup.status,'pass');
});

test('actual WebView performance epoch may contain fractional milliseconds without losing readiness',async t=>{
  const f=fixture(t);f.ready.result.webviewReadyAtEpochMs+=0.25;
  appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');
  const actual=await f.run();assert.equal(actual.raw.exitCode,0,actual.raw.stdout);
  assert.equal(JSON.parse(actual.raw.stdout).readyMessage.result.webviewReadyAtEpochMs,f.ready.result.webviewReadyAtEpochMs);
});

test('a ready-shaped message cannot replace actual Release identity or a valid observed epoch',async t=>{
  for(const change of ['profile','subject','reference','epoch-missing','epoch-future','claim-class','late-after-final'])await t.test(change,async child=>{
    const f=fixture(child);const ready=structuredClone(f.ready);
    if(change==='profile')ready.result.buildProfile='debug';
    if(change==='subject')ready.result.subject='browser-stub';
    if(change==='reference')ready.result.referenceMachine=false;
    if(change==='epoch-missing')delete ready.result.webviewReadyAtEpochMs;
    if(change==='epoch-future')ready.result.webviewReadyAtEpochMs=Date.now()+86400000;
    if(change==='claim-class')ready.claimClass='diagnostic';
    appendFileSync(f.reportFile,JSON.stringify(ready)+'\n');
    if(change==='late-after-final')appendFileSync(f.reportFile,JSON.stringify({...f.ready,kind:'final'})+'\n');
    const actual=await f.run();assert.equal(actual.raw.exitCode,2);
    assert.equal(JSON.parse(actual.raw.stdout).status,'blocked');
  });
});

test('an incomplete ready JSONL line never substitutes for an observed ready boundary',async t=>{
  const f=fixture(t);appendFileSync(f.reportFile,JSON.stringify(f.ready));
  const missing=await f.run(30);
  assert.equal(missing.raw.exitCode,2);
  assert.equal(JSON.parse(missing.raw.stdout).status,'blocked');
  assert.equal(readdirSync(f.artifactRoot).filter(n=>n.startsWith('native-ready-prefix-')).length,0);
  appendFileSync(f.reportFile,'\n');
  const complete=await f.run();assert.equal(complete.raw.exitCode,0,complete.raw.stderr);
});

test('nonce, IPC ordering, duplicate readiness, failed messages and malformed bytes stay blocked',async t=>{
  const changes=['wrong-nonce','missing-startup','duplicate-ready','ready-before-startup','blocked','malformed','invalid-utf8'];
  for(const change of changes)await t.test(change,async child=>{
    const f=fixture(child);let rows=[f.startup,f.ready];
    if(change==='wrong-nonce')rows[1]={...f.ready,reportNonce:'another-owned-run'};
    if(change==='missing-startup')rows=[f.ready];
    if(change==='duplicate-ready')rows.push(f.ready);
    if(change==='ready-before-startup')rows.reverse();
    if(change==='blocked')rows.splice(1,0,{kind:'blocked',status:'blocked',reportNonce:f.reportNonce});
    writeFileSync(f.reportFile,rows.map(x=>JSON.stringify(x)).join('\n')+'\n');
    if(change==='malformed')appendFileSync(f.reportFile,'{bad-json}\n');
    if(change==='invalid-utf8')appendFileSync(f.reportFile,Buffer.from([0xff,0x0a]));
    const actual=await f.run();assert.equal(actual.raw.exitCode,2);
    assert.equal(JSON.parse(actual.raw.stdout).status,'blocked');
    assert.equal(readdirSync(f.artifactRoot).filter(n=>n.startsWith('native-ready-prefix-')).length,0);
  });
});

test('readiness observation rejects linked reports and unsafe file or artifact-root permissions',async t=>{
  for(const change of ['symlink','hardlink','report-mode','artifact-mode'])await t.test(change,async child=>{
    const f=fixture(child);appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');
    if(change==='symlink'){const moved=f.reportFile+'.original';writeFileSync(moved,readFileSync(f.reportFile),{mode:0o600});rmSync(f.reportFile);symlinkSync(moved,f.reportFile);}
    if(change==='hardlink')linkSync(f.reportFile,f.reportFile+'.alias');
    if(change==='report-mode')chmodSync(f.reportFile,0o644);
    if(change==='artifact-mode')chmodSync(f.artifactRoot,0o755);
    const actual=await f.run();assert.equal(actual.raw.exitCode,2);
    assert.equal(JSON.parse(actual.raw.stdout).status,'blocked');
  });
});

async function boundReadinessFixture(t){
  const dispatchAtMs=Date.now(),dispatchAtMonotonicNs=String(process.hrtime.bigint());
  const f=fixture(t);f.ready.result.webviewReadyAtEpochMs+=0.25;
  appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');
  const actual=await f.run();assert.equal(actual.raw.exitCode,0,actual.raw.stderr);
  const final={...f.ready,kind:'final'};
  appendFileSync(f.reportFile,JSON.stringify(final)+'\n');
  const reportArtifact=ownedObservationIdentity(f.reportFile);
  const observation={evidence:actual.reference,workerInput:ownedObservationIdentity(worker),
    reportFile:f.reportFile,timeoutMs:100};
  const options={sourceRoot:resolve('.'),artifactRoot:f.artifactRoot,reportArtifact,
    reportNonce:f.reportNonce,rootPid:f.startup.result.pid,dispatchAtMs,dispatchAtMonotonicNs,
    finalAtMs:Date.now(),finalAtMonotonicNs:String(process.hrtime.bigint())};
  return{...f,actual,observation,options};
}

test('readiness consumer rederives an independent ready boundary from actual command and complete original IPC bytes',async t=>{
  const f=await boundReadinessFixture(t);
  assert.equal(typeof ownership.verifyNativeReadinessObservation,'function','readiness content consumer is required');
  const proof=ownership.verifyNativeReadinessObservation(f.observation,f.options);
  const body=JSON.parse(f.actual.raw.stdout);
  assert.equal(proof.readyObservedAtMonotonicNs,body.readyObservedAtMonotonicNs);
  assert.equal(proof.readyObservedAtMs,body.readyObservedAtMs);
  assert.equal(proof.rootPid,process.pid);
  assert.equal(proof.formalM2Pass,false);
  assert.equal(proof.processOwnershipPass,false,'IPC readiness is not public process attribution');
});

test('an already-running independent worker observes a later complete ready append and preserves that boundary',async t=>{
  const f=fixture(t);
  const pending=f.run(1000);
  await new Promise(done=>setTimeout(done,100));
  f.ready.result.webviewReadyAtEpochMs=Date.now();
  const appendedAtMonotonicNs=process.hrtime.bigint();
  appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');
  const actual=await pending;assert.equal(actual.raw.exitCode,0,actual.raw.stderr);
  const body=JSON.parse(actual.raw.stdout);
  assert(BigInt(body.readyObservedAtMonotonicNs)>=appendedAtMonotonicNs);
  assert(body.readyObservedAtMs>=f.ready.result.webviewReadyAtEpochMs);
  assert.deepEqual(readFileSync(body.reportPrefix.path),readFileSync(f.reportFile));
  assert.equal(actual.raw.observerCleanup.status,'pass');
});

test('rehashed clock, command, prefix and lifecycle substitutions cannot authorize readiness',async t=>{
  const f=await boundReadinessFixture(t),original=f.actual.raw;
  const cases=[
    ['status-only-header',(raw)=>{raw.stdout=JSON.stringify({status:'ready-observed'});}],
    ['wrong-command',(raw)=>{raw.command[1]=resolve('scripts/broker-phase-e-owned-sampler.mjs');raw.executionCommand=['rtk','proxy',...raw.command];}],
    ['missing-RTK-execution',(raw)=>{raw.executionCommand=raw.command;}],
    ['timeout',(raw)=>{raw.timedOut=true;}],
    ['cancelled-observer',(raw)=>{raw.observerAborted=true;}],
    ['truncated',(raw)=>{raw.outputTruncated=true;}],
    ['observer-still-live',(raw)=>{raw.observerCleanup.errno=1;}],
    ['missing-group-attempts',(raw)=>{raw.observerCleanup.attempts=[];}],
    ['missing-first-stdout',(raw)=>{raw.firstStdoutAtMonotonicNs=null;}],
    ['wrong-clock',(raw)=>{raw.monotonicClock='wall-clock';}],
    ['ready-before-command',(_raw,body)=>{body.readyObservedAtMonotonicNs='1';}],
    ['ready-after-stdout',(raw,body)=>{body.readyObservedAtMonotonicNs=String(BigInt(raw.firstStdoutAtMonotonicNs)+1n);}],
    ['ready-epoch-after-observation',(_raw,body)=>{body.readyMessage.result.webviewReadyAtEpochMs=body.readyObservedAtMs+1;}],
    ['wrong-nonce',(_raw,body)=>{body.reportNonce='borrowed-nonce';}],
    ['missing-prefix',(_raw,body)=>{delete body.reportPrefix;}],
    ['wrong-worker',(raw,body)=>{body.workerPid=raw.observerProcessGroup+100000;body.workerParentPid=body.workerPid+1;}],
    ['wrong-root',(_raw,_body,_observation,options)=>{options.rootPid++;}],
    ['wrong-timeout',(_raw,_body,observation)=>{observation.timeoutMs++;}],
    ['wrong-current-source',(_raw,_body,observation)=>{observation.workerInput=ownedObservationIdentity(resolve('scripts/broker-phase-e-owned-sampler.mjs'));}],
    ['unrelated-full-report',(_raw,_body,_observation,options)=>{
      const path=join(f.artifactRoot,'unrelated-full-report.jsonl');
      writeFileSync(path,readFileSync(f.reportFile,'utf8').replace('owned-ready-fixture','borrowed-report'),{flag:'wx',mode:0o600});
      options.reportArtifact=ownedObservationIdentity(path);
    }],
    ['noncanonical-clock',(_raw,body)=>{body.readyObservedAtMonotonicNs='0'+body.readyObservedAtMonotonicNs;}],
    ['run-window-ended',(raw,_body,_observation,options)=>{options.finalAtMonotonicNs=String(BigInt(raw.finishedAtMonotonicNs)-1n);}],
    ['worker-clock-type',(_raw,body)=>{body.monotonicClock='wall-clock';}],
    ['worker-before-parent',(raw,body)=>{body.startedAtMonotonicNs=String(BigInt(raw.startedAtMonotonicNs)-1n);}],
    ['worker-after-first-stdout',(raw,body)=>{body.finishedAtMonotonicNs=String(BigInt(raw.firstStdoutAtMonotonicNs)+1n);}],
    ['private-prefix-mode',(_raw,body)=>{
      const path=join(f.artifactRoot,`native-ready-prefix-${randomUUID()}.jsonl`);
      writeFileSync(path,readFileSync(body.reportPrefix.path),{flag:'wx',mode:0o644});
      chmodSync(path,0o644);
      assert.equal(statSync(path).mode & 0o777,0o644);
      body.reportPrefix=ownedObservationIdentity(path);
    }],
    ['missing-final',(_raw,body,_observation,options)=>{
      const path=join(f.artifactRoot,'missing-final.jsonl');
      writeFileSync(path,readFileSync(body.reportPrefix.path),{flag:'wx',mode:0o600});options.reportArtifact=ownedObservationIdentity(path);
    }],
    ['late-prefix-after-final',(_raw,body)=>{
      const path=join(f.artifactRoot,`native-ready-prefix-${randomUUID()}.jsonl`);
      writeFileSync(path,readFileSync(f.reportFile),{flag:'wx',mode:0o600});body.reportPrefix=ownedObservationIdentity(path);
    }],
  ];
  let index=0;
  for(const [name,edit] of cases)await t.test(name,()=>{
    const raw=structuredClone(original),body=JSON.parse(raw.stdout),observation=structuredClone(f.observation),options=structuredClone(f.options);
    edit(raw,body,observation,options);
    if(raw.stdout===original.stdout)raw.stdout=JSON.stringify(body)+'\n';
    const path=join(f.artifactRoot,`rehashed-command-${index++}.json`);
    writeFileSync(path,JSON.stringify(raw)+'\n',{flag:'wx',mode:0o600});observation.evidence=ownedObservationIdentity(path);
    assert.throws(()=>ownership.verifyNativeReadinessObservation(observation,options),Error);
  });
});

test('changing both rehashed IPC originals cannot manufacture Release readiness or valid startup ordering',async t=>{
  const f=await boundReadinessFixture(t);
  const cases=['profile','subject','reference','epoch-before-dispatch','wrong-root','duplicate-ready','ready-before-startup','failed-row','invalid-kind'];
  for(const change of cases)await t.test(change,()=>{
    const raw=structuredClone(f.actual.raw),body=JSON.parse(raw.stdout),observation=structuredClone(f.observation),options=structuredClone(f.options);
    const rows=[structuredClone(f.startup),structuredClone(f.ready)],ready=rows[1];
    if(change==='profile')ready.result.buildProfile='debug';
    if(change==='subject')ready.result.subject='browser-stub';
    if(change==='reference')ready.result.referenceMachine=false;
    if(change==='epoch-before-dispatch')ready.result.webviewReadyAtEpochMs=options.dispatchAtMs-1;
    if(change==='wrong-root')rows[0].result.pid++;
    if(change==='duplicate-ready')rows.push(structuredClone(ready));
    if(change==='ready-before-startup')rows.reverse();
    if(change==='failed-row')rows.push({...ready,kind:'blocked',status:'blocked'});
    if(change==='invalid-kind')rows.push({...ready,kind:undefined});
    body.readyMessage=ready;
    const prefix=join(f.artifactRoot,`native-ready-prefix-${randomUUID()}.jsonl`),report=join(f.artifactRoot,`rehashed-report-${randomUUID()}.jsonl`);
    writeFileSync(prefix,rows.map(x=>JSON.stringify(x)+'\n').join(''),{flag:'wx',mode:0o600});
    writeFileSync(report,readFileSync(prefix,'utf8')+JSON.stringify({...f.ready,kind:'final'})+'\n',{flag:'wx',mode:0o600});
    body.reportPrefix=ownedObservationIdentity(prefix);options.reportArtifact=ownedObservationIdentity(report);
    raw.stdout=JSON.stringify(body)+'\n';
    const path=join(f.artifactRoot,`rehashed-ipc-command-${randomUUID()}.json`);
    writeFileSync(path,JSON.stringify(raw)+'\n',{flag:'wx',mode:0o600});observation.evidence=ownedObservationIdentity(path);
    assert.throws(()=>ownership.verifyNativeReadinessObservation(observation,options),Error);
  });
});

test('normal readiness accepts the complete retained v2 descriptor and rejects remount v1 or weakened fields',async t=>{
 for(const change of ['valid','old-remount','missing-lifecycle','fake-dispatch','timer-interception'])await t.test(change,async child=>{
  const f=fixture(child);f.ready.claimClass='diagnostic';f.ready.result={measurement:normalAppMeasurementDescriptor('reference'),buildProfile:'release',endpoint:'normal-App-module-navigation-second-paint',documentVisibility:'visible',webviewReadyAtEpochMs:Date.now()};
  if(change==='old-remount')f.ready.result.measurement={...f.ready.result.measurement,schemaVersion:'phase-e-normal-App-measurement-v1'};
  if(change==='missing-lifecycle'){f.ready.result.measurement={...f.ready.result.measurement};delete f.ready.result.measurement.workspaceLifecycle;}
  if(change==='fake-dispatch')f.ready.result.measurement={...f.ready.result.measurement,dispatch:'stub'};
  if(change==='timer-interception')f.ready.result.measurement={...f.ready.result.measurement,timerInterception:true};
  appendFileSync(f.reportFile,JSON.stringify(f.ready)+'\n');const actual=await f.run();assert.equal(actual.raw.exitCode,change==='valid'?0:2);
 });
});
