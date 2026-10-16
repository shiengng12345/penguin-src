import {normalAppQuery} from '../e2e/phase-e-normal-protocol.mjs';
import {createNormalAppControl} from '../scripts/broker-phase-e-normal-control.mjs';
import {writeNormalAppFormalActivity} from '../scripts/broker-phase-e-normal-activity.mjs';
import {m2ReferenceActions} from '../scripts/broker-phase-e-m2-content.mjs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import * as nativeOwnership from '../scripts/broker-phase-e-native-ownership.mjs';
const { isVerifiedNativeOwnedSeries, verifyNativeOwnedSeries } = nativeOwnership;
import { createNativeOwnedSeriesFixture } from './fixtures/broker/phase-e-native-owned-series-fixture.mjs';
import { nativeBirthAnchor } from '../scripts/broker-phase-e-full-startup.mjs';

test('series cold metric uses SDK birth and rejects a rehashed late-message replacement',t=>{
  const f=createNativeOwnedSeriesFixture(t,{runs:2});
  for(const run of f.rawRuns){
    const snapshot=JSON.parse(readFileSync(run.samples[0].ownershipObservation.path));
    run.birthAnchor=nativeBirthAnchor({identity:snapshot.rootIdentity,rootPid:run.processRootPid,executablePath:f.options.artifact.path,
      reportNonce:run.reportNonce,message:run.processStartedMessage,dispatchAtMs:run.dispatchAtMs,dispatchAtMonotonicNs:run.dispatchAtMonotonicNs,
      observedAtMs:run.processStartedAtMs,observedAtMonotonicNs:String(BigInt(run.dispatchAtMonotonicNs)+10000000n)});
    run.launchedAtMs=run.birthAnchor.launchedAtMs;
  }
  assert.equal(verifyNativeOwnedSeries(f.packet,f.options).runs,2);
  f.rawRuns[0].launchedAtMs=f.rawRuns[0].processStartedAtMs;
  assert.throws(()=>verifyNativeOwnedSeries(f.packet,f.options),/birth|anchor|launch/i);
});

test('owned native content binds twenty serial nonces, sixty snapshots, IPC bytes and parallel lifecycle to current files', t => {
  const f = createNativeOwnedSeriesFixture(t);
  const proof = verifyNativeOwnedSeries(f.packet, f.options);
  assert.equal(proof.runs, 20);
  assert.equal(proof.snapshots, 60);
  assert.equal(proof.formalM2Pass, false);
  assert.equal(isVerifiedNativeOwnedSeries(proof, f.options), true);
  assert.equal(isVerifiedNativeOwnedSeries(structuredClone(proof), f.options), false);
  f.rawRuns[0].samples[0].rssMiB++;
  assert.equal(isVerifiedNativeOwnedSeries(proof, f.options), false);
});

test('producer writes a rereadable v2 packet only after all per-run IPC and current control content verify', t => {
  const f = createNativeOwnedSeriesFixture(t, { runs: 2 });
  for (const [index, run] of f.rawRuns.entries()) run.reportArtifact = f.packet.runs[index].reportArtifact;
  const setup = { artifactRoot: f.artifactRoot, helperInputs: f.packet.helperInputs,
    source: f.packet.probe.source, probe: f.packet.probe.executable, compiler: f.packet.probe.compiler };
  const written = nativeOwnership.writeNativeOwnedSeriesPacket({ ...f.options, ownershipSetup: setup, parallel: f.packet.parallel });
  assert.equal(written.verification.runs, 2);
  assert.equal(written.verification.formalM2Pass, false);
  assert.equal(written.status, 'verified-native-series-content-only');
  const packet = JSON.parse(readFileSync(written.evidence.path, 'utf8'));
  assert.deepEqual(packet.runs.map(row => row.reportArtifact), f.rawRuns.map(run => run.reportArtifact));
  assert.equal(nativeOwnership.readNativeOwnedSeries(written.evidence, f.options).snapshots, 6);
  assert.throws(() => nativeOwnership.writeNativeOwnedSeriesPacket({ ...f.options, ownershipSetup: setup }), Error);
  delete f.rawRuns[0].reportArtifact;
  assert.throws(() => nativeOwnership.writeNativeOwnedSeriesPacket({ ...f.options, ownershipSetup: setup, parallel: f.packet.parallel }), Error);
});

test('rehashed native packet omissions, borrowed bytes, false resources and lifecycle exits fail closed', async t => {
  const cases = [
    ['pass header', f => { f.packet = { schemaVersion: 'phase-e-native-process-ownership-v1', status: 'pass', scope: f.packet.scope }; }],
    ['nonce order', f => { f.packet.runs.reverse(); }],
    ['duplicate nonce', f => { f.rawRuns[1].reportNonce = f.rawRuns[0].reportNonce; }],
    ['overlapping cold runs', f => { f.rawRuns[1].dispatchAtMs = f.rawRuns[0].finalAtMs; }],
    ['unproved root', f => { f.rawRuns[0].appRootProven = false; }],
    ['missing independent readiness command', f => { delete f.rawRuns[0].readinessObservation; }],
    ['missing native monotonic launch window', f => { delete f.rawRuns[0].dispatchAtMonotonicNs; }],
    ['shifted readiness window', f => { f.rawRuns[0].readyAtMs += 250; }],
    ['borrowed readiness from another cold run', f => { f.rawRuns[0].readinessObservation = f.rawRuns[1].readinessObservation; }],
    ['forged final monotonic boundary', f => { f.rawRuns[0].finalAtMonotonicNs = '1'; }],
    ['forged RSS', f => { f.rawRuns[0].samples[1].rssMiB = 1; }],
    ['forged CPU', f => { f.rawRuns[0].samples[1].cpuPercent = 0; }],
    ['borrowed snapshot', f => { f.rawRuns[0].samples[0].ownershipObservation = f.rawRuns[1].samples[0].ownershipObservation; }],
    ['unknown sample', f => { f.rawRuns[0].samples[0].status = 'blocked'; }],
    ['missing exit', f => { f.rawRuns[0].exitCheck.publicExitObservations.pop(); }],
    ['missing controlled stop content', f => { delete f.rawRuns[0].shutdownObservation; }],
    ['wrong controlled signal PID', f => { f.mutate(f.rawRuns[0].shutdownObservation.signal, raw => {
      raw.command[2] = '12345'; raw.executionCommand[4] = '12345';
    }); }],
    ['invalid pre-stop public identity', f => { f.mutate(f.rawRuns[0].shutdownObservation.identity, raw => {
      const value = JSON.parse(raw.stdout); value.uid++; raw.stdout = JSON.stringify(value);
    }); }],
    ['exit probe preceding the stop', f => { f.mutate(f.rawRuns[0].exitCheck.publicExitObservations[0].evidence, raw => {
      raw.startedAtMs = f.rawRuns[0].finalAtMs; raw.finishedAtMs = raw.startedAtMs + .5;
    }); }],
    ['escalated stop', f => { f.rawRuns[0].exitCheck.killEscalated = true; }],
    ['EPERM is not exit', f => { f.mutate(f.rawRuns[0].exitCheck.publicExitObservations[0].evidence, raw => {
      raw.stdout = JSON.stringify({ status: 'unavailable', pid: f.rawRuns[0].processRootPid, errno: 1, bytes: 0 });
    }); }],
    ['observer still live', f => { f.mutate(f.rawRuns[0].exitCheck.publicExitObservations[0].evidence, raw => { raw.observerCleanup.errno = 1; }); }],
    ['altered IPC with rehashed file', f => {
      const ref = f.packet.runs[0].reportArtifact;
      writeFileSync(ref.path, readFileSync(ref.path, 'utf8').replace('owned-run-1', 'borrowed-run'));
      Object.assign(ref, f.identity(ref.path));
    }],
    ['rehashed out-of-order IPC', f => {
      f.rawRuns[0].reportMessages.reverse(); Object.assign(f.packet, f.rebindReports(f.rawRuns));
    }],
    ['retained blocked IPC cannot pass', f => {
      f.rawRuns[0].reportMessages.splice(1, 0, { kind: 'blocked', status: 'blocked', reportNonce: f.rawRuns[0].reportNonce });
      Object.assign(f.packet, f.rebindReports(f.rawRuns));
    }],
    ['probe compiled after use', f => {
      f.mutate(f.packet.probe.compiler, raw => { raw.startedAtMs = f.rawRuns[0].finalAtMs + 100; raw.finishedAtMs = raw.startedAtMs + 1; });
    }],
    ['current helper mismatch', f => { writeFileSync(f.packet.helperInputs[0].path, 'different current helper\n'); }],
    ['rehashed different probe source', f => {
      writeFileSync(f.packet.probe.source.path, 'different observer source\n');
      Object.assign(f.packet.probe.source, f.identity(f.packet.probe.source.path));
    }],
    ['rehashed other native control candidate', f => {
      const ref = f.packet.parallel.bundleArtifacts[0].executable;
      writeFileSync(ref.path, 'different native candidate\n'); Object.assign(ref, f.identity(ref.path));
    }],
    ['rehashed omitted cross control', f => { f.mutate(f.packet.parallel.evidence, value => { value.crossControls.pop(); }); }],
  ];
  for (const [name, edit] of cases) await t.test(name, child => {
    const f = createNativeOwnedSeriesFixture(child, { runs: 2 });
    verifyNativeOwnedSeries(f.packet, f.options);
    edit(f);
    assert.throws(() => verifyNativeOwnedSeries(f.packet, f.options), Error);
  });
});

function nativePhaseFixture(t,{offset=100,missingWebContent=true}={}){
  const f=createNativeOwnedSeriesFixture(t,{runs:2}),run=f.rawRuns[0];
  const snapshot=JSON.parse(readFileSync(run.samples[0].ownershipObservation.path,'utf8'));
  snapshot.reportNonce=run.reportNonce;
  const refs=[snapshot.rootBefore,snapshot.domainBefore,...snapshot.instances.map(row=>row.service),snapshot.resources,snapshot.domainAfter,snapshot.rootAfter];
  for(const ref of refs)f.mutate(ref,raw=>{
    raw.startedAtMs+=offset-1100;raw.finishedAtMs+=offset-1100;
    raw.monotonicClock='node-process-hrtime-nanoseconds';
    raw.startedAtMonotonicNs=String(BigInt(run.dispatchAtMonotonicNs)+BigInt(raw.startedAtMs-run.dispatchAtMs)*1000000n);
    raw.finishedAtMonotonicNs=String(BigInt(run.dispatchAtMonotonicNs)+BigInt(raw.finishedAtMs-run.dispatchAtMs)*1000000n);
    raw.signal=null;raw.observerAborted=false;raw.outputTruncated=false;
    raw.nativeRunBinding={reportNonce:run.reportNonce,rootPid:run.processRootPid};
    raw.observerCleanup.attempts=[{atMs:raw.finishedAtMs,result:'ESRCH',errno:3}];
    if(missingWebContent)raw.stdout=raw.stdout.replaceAll('com.apple.WebKit.WebContent','com.apple.WebKit.GPU');
  });
  if(missingWebContent){
    snapshot.instances[0].label=snapshot.instances[0].label.replace('WebContent','GPU');
    f.mutate(snapshot.instances[0].service,raw=>{raw.command[2]=raw.command[2].replace('WebContent','GPU');raw.executionCommand=['rtk','proxy',...raw.command];});
  }
  const readinessOptions={sourceRoot:f.sourceRoot,artifactRoot:f.artifactRoot,reportArtifact:f.packet.runs[0].reportArtifact,
    reportNonce:run.reportNonce,rootPid:run.processRootPid,dispatchAtMs:run.dispatchAtMs,dispatchAtMonotonicNs:run.dispatchAtMonotonicNs,
    finalAtMs:run.finalAtMs,finalAtMonotonicNs:run.finalAtMonotonicNs};
  const readiness=nativeOwnership.verifyNativeReadinessObservation(run.readinessObservation,readinessOptions);
  return{...f,snapshot,run,readinessOptions,readiness,phaseOptions:{artifactRoot:f.artifactRoot,probePath:f.packet.probe.executable.path,
    resolveExecutable:path=>path,readiness}};
}

test('startup inventory phase derives from independent ready and complete Node command intervals, retaining all RSS and initial CPU',t=>{
  const f=nativePhaseFixture(t);
  assert.equal(typeof nativeOwnership.verifyNativeOwnedSnapshotPhase,'function');
  const proof=nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions);
  assert.equal(proof.status,'pass');assert.equal(proof.phase,'startup');assert.equal(proof.activeWebContent,false);
  assert.equal(proof.rssMiB,100);assert.equal(proof.cpuPercent,null);
  assert.equal(proof.performanceEligible,false);assert.equal(proof.cpuPerformanceEligible,false);
  assert.equal(proof.formalM2Pass,false);assert.equal(proof.reportNonce,f.run.reportNonce);
});

test('post-ready and cross-ready inventory without WebContent stays blocked regardless of self-selected startup labels',async t=>{
  for(const offset of [1005,1100])await t.test(String(offset),child=>{
    const f=nativePhaseFixture(child,{offset});f.snapshot.phase='startup';
    assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,{...f.phaseOptions,phase:'startup',allowMissingWebContent:true}),/WebContent/);
  });
});

test('complete cross-ready WebContent is retained outside performance eligibility and post-ready inventory is admitted separately',async t=>{
  for(const [offset,phase,eligible] of [[1005,'cross-ready',false],[1100,'post-ready',true]])await t.test(phase,child=>{
    const f=nativePhaseFixture(child,{offset,missingWebContent:false});
    const proof=nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions);
    assert.equal(proof.phase,phase);assert.equal(proof.performanceEligible,eligible);
    assert.equal(proof.cpuPerformanceEligible,false);assert.equal(proof.cpuPercent,null);
  });
});

test('phase admission rejects forged readiness objects, borrowed runs, command clocks and partial inventories after rehashing',async t=>{
  for(const name of ['missing-readiness','cloned-readiness','borrowed-readiness','missing-clock','before-dispatch','after-final','reverse-clock','missing-SDK-resources','missing-domain-after','unknown-helper','fake-ready-offset','worker-changed-after-proof','ready-raw-changed-after-proof','IPC-changed-after-proof','missing-snapshot-nonce','borrowed-snapshot-nonce','borrowed-raw-nonce','missing-raw-run-binding','wrong-raw-root-binding'])await t.test(name,child=>{
    const f=nativePhaseFixture(child);
    if(name==='missing-readiness')delete f.phaseOptions.readiness;
    if(name==='cloned-readiness')f.phaseOptions.readiness=structuredClone(f.readiness);
    if(name==='borrowed-readiness'){
      const run=f.rawRuns[1];f.phaseOptions.readiness=nativeOwnership.verifyNativeReadinessObservation(run.readinessObservation,{...f.readinessOptions,
        reportArtifact:f.packet.runs[1].reportArtifact,reportNonce:run.reportNonce,rootPid:run.processRootPid,
        dispatchAtMs:run.dispatchAtMs,dispatchAtMonotonicNs:run.dispatchAtMonotonicNs,finalAtMs:run.finalAtMs,finalAtMonotonicNs:run.finalAtMonotonicNs});
    }
    if(name==='missing-clock')f.mutate(f.snapshot.resources,raw=>{delete raw.finishedAtMonotonicNs;});
    if(name==='before-dispatch')f.mutate(f.snapshot.rootBefore,raw=>{raw.startedAtMonotonicNs='1';});
    if(name==='after-final')f.mutate(f.snapshot.rootAfter,raw=>{raw.finishedAtMonotonicNs=String(BigInt(f.run.finalAtMonotonicNs)+1n);});
    if(name==='reverse-clock')f.mutate(f.snapshot.resources,raw=>{raw.finishedAtMonotonicNs='1';});
    if(name==='missing-SDK-resources')delete f.snapshot.resources;
    if(name==='missing-domain-after')delete f.snapshot.domainAfter;
    if(name==='unknown-helper')f.mutate(f.snapshot.domainBefore,raw=>{raw.stdout=raw.stdout.replace('com.apple.WebKit.GPU.','com.apple.UnknownHelper.');});
    if(name==='fake-ready-offset')f.phaseOptions.readiness={...f.readiness,readyObservedAtMonotonicNs:String(BigInt(f.readiness.readyObservedAtMonotonicNs)+9000000000n)};
    if(name==='worker-changed-after-proof')writeFileSync(f.run.readinessObservation.workerInput.path,'different worker source');
    if(name==='ready-raw-changed-after-proof')f.mutate(f.run.readinessObservation.evidence,raw=>{raw.firstStdoutAtMonotonicNs='1';});
    if(name==='IPC-changed-after-proof'){
      const ref=f.packet.runs[0].reportArtifact;writeFileSync(ref.path,readFileSync(ref.path,'utf8').replace('owned-run-1','borrowed-run'));Object.assign(ref,f.identity(ref.path));
    }
    if(name==='missing-snapshot-nonce')delete f.snapshot.reportNonce;
    if(name==='borrowed-snapshot-nonce')f.snapshot.reportNonce='another-cold-run';
    if(name==='borrowed-raw-nonce')f.mutate(f.snapshot.resources,raw=>{raw.nativeRunBinding.reportNonce='another-cold-run';});
    if(name==='missing-raw-run-binding')f.mutate(f.snapshot.resources,raw=>{delete raw.nativeRunBinding;});
    if(name==='wrong-raw-root-binding')f.mutate(f.snapshot.domainAfter,raw=>{raw.nativeRunBinding.rootPid++;});
    assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions),Error);
  });
});

function clockedLaterSnapshot(f,index){
  const value=JSON.parse(readFileSync(f.run.samples[index].ownershipObservation.path,'utf8'));
  value.reportNonce=f.run.reportNonce;
  for(const ref of [value.rootBefore,value.domainBefore,...value.instances.map(row=>row.service),value.resources,value.domainAfter,value.rootAfter])f.mutate(ref,raw=>{
    raw.monotonicClock='node-process-hrtime-nanoseconds';
    raw.startedAtMonotonicNs=String(BigInt(f.run.dispatchAtMonotonicNs)+BigInt(raw.startedAtMs-f.run.dispatchAtMs)*1000000n);
    raw.finishedAtMonotonicNs=String(BigInt(f.run.dispatchAtMonotonicNs)+BigInt(raw.finishedAtMs-f.run.dispatchAtMs)*1000000n);
    raw.signal=null;raw.observerAborted=false;raw.outputTruncated=false;
    raw.nativeRunBinding={reportNonce:f.run.reportNonce,rootPid:f.run.processRootPid};
    raw.observerCleanup.attempts=[{atMs:raw.finishedAtMs,result:'ESRCH',errno:3}];
  });return value;
}

test('run admission rederives complete startup and post-ready samples, retaining blocked rows and cross-ready CPU values', t => {
  const f = nativePhaseFixture(t, {missingWebContent: false}), run = f.run;
  writeFileSync(run.samples[0].ownershipObservation.path, JSON.stringify(f.snapshot));
  Object.assign(run.samples[0].ownershipObservation, f.identity(run.samples[0].ownershipObservation.path));
  const collected = structuredClone(run);
  collected.reportArtifact = f.packet.runs[0].reportArtifact;
  collected.samples = collected.samples.map(sample => ({...sample, status: 'inventory-proved', phase: 'unclassified'}));
  const options = {sourceRoot: f.sourceRoot, artifactRoot: f.artifactRoot, probePath: f.packet.probe.executable.path,
    bundlePath: f.launchBundle.path, resolveExecutable: path => path};
  assert.equal(typeof nativeOwnership.admitNativeOwnedRunSamples, 'function');
  const admitted = nativeOwnership.admitNativeOwnedRunSamples(collected, options);
  assert.deepEqual(admitted.map(sample => sample.phase), ['startup', 'post-ready', 'post-ready']);
  assert.equal(admitted[0].cpuPercent, null);
  assert(admitted[1].cpuPercent > 0);
  assert.equal(admitted[1].cpuPerformanceEligible, false);
  assert.equal(admitted[2].cpuPerformanceEligible, true);
  assert(admitted.every(sample => sample.ownershipObservation && sample.formalM2Pass === false));
  assert.equal(collected.samples[0].phase, 'unclassified', 'admission must not mutate the collected input');
  const blocked = structuredClone(collected);
  blocked.samples[0] = {...blocked.samples[0], status: 'blocked', reason: 'retained original failed command'};
  const failed = nativeOwnership.admitNativeOwnedRunSamples(blocked, options);
  assert.equal(failed.length, blocked.samples.length);
  for (const [key, value] of Object.entries(blocked.samples[0])) assert.deepEqual(failed[0][key], value,
    'every original failed field and reference must remain intact');
  assert.equal(failed[0].retainedArtifactValidation.status, 'bound-bytes-only');
  assert.equal(failed[0].retainedArtifactValidation.phaseVerified, false);
  assert.equal(failed[1].cpuPercent, null, 'unknown inventory resets the CPU baseline');
});

test('blocked diagnostic snapshots expose byte-binding failure without losing any original row or authorizing inventory', async t => {
  for (const kind of ['unchanged', 'mutated', 'outside-root', 'missing-reference']) await t.test(kind, child => {
    const f = createNativeOwnedSeriesFixture(child, {runs: 1}), run = structuredClone(f.rawRuns[0]);
    run.reportArtifact = f.packet.runs[0].reportArtifact;
    run.samples[0] = {...run.samples[0], status: 'blocked', reason: 'retained partial collection'};
    if (kind === 'mutated') writeFileSync(run.samples[0].ownershipObservation.path, '{}');
    if (kind === 'outside-root') {
      const path = `${f.sourceRoot}/outside-snapshot.json`;
      writeFileSync(path, '{}', {mode: 0o600});
      run.samples[0].ownershipObservation = f.identity(path);
    }
    if (kind === 'missing-reference') delete run.samples[0].ownershipObservation;
    const before = structuredClone(run);
    const admitted = nativeOwnership.admitNativeOwnedRunSamples(run, {
      sourceRoot: f.sourceRoot, artifactRoot: f.artifactRoot, probePath: f.packet.probe.executable.path,
      bundlePath: f.launchBundle.path, resolveExecutable: path => path,
    });
    assert.deepEqual(run, before, 'diagnostic validation must not mutate its collected input');
    assert.equal(admitted.length, before.samples.length);
    for (const [key, value] of Object.entries(before.samples[0])) assert.deepEqual(admitted[0][key], value);
    assert.equal(admitted[0].status, 'blocked');
    assert.equal(admitted[0].retainedArtifactValidation.status, kind === 'unchanged' ? 'bound-bytes-only' : 'unverified');
    assert.equal(admitted[0].retainedArtifactValidation.inventoryVerified, false);
    assert.equal(admitted[0].retainedArtifactValidation.phaseVerified, false);
    assert.equal(admitted[0].retainedArtifactValidation.formalM2Pass, false);
    if (kind !== 'unchanged') assert.equal(typeof admitted[0].retainedArtifactValidation.reason, 'string');
    assert.equal(admitted[1].cpuPercent, null, 'a byte-bound failed attachment still resets the CPU baseline');
  });
});

test('run admission keeps an unknown native binding blocked and rejects altered readiness originals', t => {
  const f = createNativeOwnedSeriesFixture(t, {runs: 1}), run = structuredClone(f.rawRuns[0]);
  run.reportArtifact = f.packet.runs[0].reportArtifact;
  run.samples.forEach(sample => { sample.status = 'inventory-proved'; });
  const options = {sourceRoot: f.sourceRoot, artifactRoot: f.artifactRoot, probePath: f.packet.probe.executable.path,
    bundlePath: f.launchBundle.path, resolveExecutable: path => path};
  f.mutate(run.samples[0].ownershipObservation, value => { value.reportNonce = 'foreign-run'; });
  const admitted = nativeOwnership.admitNativeOwnedRunSamples(run, options);
  assert.equal(admitted[0].status, 'blocked');
  assert.match(admitted[0].phaseAdmissionError, /nonce|binding|run/);
  assert.equal(admitted[0].retainedArtifactValidation.status, 'bound-bytes-only');
  assert.equal(admitted[0].retainedArtifactValidation.inventoryVerified, false);
  assert.equal(admitted.length, 3);
  f.mutate(run.readinessObservation.evidence, raw => { raw.firstStdoutAtMonotonicNs = '1'; });
  assert.throws(() => nativeOwnership.admitNativeOwnedRunSamples(run, options), /readiness|stdout|boundary/);
});

test('the complete native series admits a proved startup inventory without WebContent and accounts for its later birth', t => {
  const f = createNativeOwnedSeriesFixture(t, {runs: 2, startupWithoutWebContent: true});
  assert.equal(f.rawRuns[0].samples[0].phase, 'startup');
  assert.equal(f.rawRuns[0].samples[0].activeWebContent, false);
  assert.equal(f.rawRuns[0].samples[0].rssMiB, 75);
  assert.equal(f.rawRuns[0].samples[1].cpuStatus, 'membership-changed-counter-baseline');
  assert.equal(f.rawRuns[0].samples[1].cpuPercent, null);
  const proof = verifyNativeOwnedSeries(f.packet, f.options);
  assert.equal(proof.snapshots, 6);
  assert.equal(proof.formalM2Pass, false);
  f.rawRuns[0].samples[0].phase = 'post-ready';
  f.rawRuns[0].samples[0].performanceEligible = true;
  assert.throws(() => verifyNativeOwnedSeries(f.packet, f.options), /summary|phase/);
});

test('a rehashed native series cannot use a startup label to admit missing WebContent across or after actual ready', async t => {
  for (const offset of [1005, 1100]) await t.test(String(offset), child => {
    const f = createNativeOwnedSeriesFixture(child, {runs: 1, startupWithoutWebContent: true});
    f.mutate(f.rawRuns[0].samples[0].ownershipObservation, snapshot => {
      for (const ref of [snapshot.rootBefore, snapshot.domainBefore, snapshot.resources, snapshot.domainAfter, snapshot.rootAfter]) f.mutate(ref, raw => {
        raw.startedAtMs += offset - 100; raw.finishedAtMs += offset - 100;
        raw.startedAtMonotonicNs = String(BigInt(raw.startedAtMonotonicNs) + BigInt(offset - 100) * 1000000n);
        raw.finishedAtMonotonicNs = String(BigInt(raw.finishedAtMonotonicNs) + BigInt(offset - 100) * 1000000n);
        raw.observerCleanup.attempts[0].atMs = raw.finishedAtMs;
      });
    });
    assert.throws(() => verifyNativeOwnedSeries(f.packet, f.options), /WebContent/);
  });
});

test('a CPU delta crossing independent ready remains visible and excluded, then stable post-ready counters become eligible',t=>{
  const f=nativePhaseFixture(t,{missingWebContent:false});
  const startup=nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions);
  const later=clockedLaterSnapshot(f,1);
  const crossing=nativeOwnership.verifyNativeOwnedSnapshotPhase(later,{...f.phaseOptions,previous:startup});
  assert.equal(crossing.phase,'post-ready');assert.equal(crossing.performanceEligible,true);
  assert(crossing.cpuPercent>0);assert.equal(crossing.cpuStatus,'verified-counter-delta');
  assert.equal(crossing.cpuPerformanceEligible,false,'a nonzero cross-ready delta cannot be silently included or changed to zero');
  const stable=nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,2),{...f.phaseOptions,previous:crossing});
  assert(stable.cpuPercent>0);assert.equal(stable.cpuPerformanceEligible,true);
  assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(later,{...f.phaseOptions,previous:structuredClone(startup)}),/baseline|verified/);
});

test('WebContent birth after a proved startup inventory retains changed membership with null CPU until a stable delta',t=>{
  const f=nativePhaseFixture(t);f.snapshot.instances=[];
  for(const ref of [f.snapshot.domainBefore,f.snapshot.domainAfter])f.mutate(ref,raw=>{
    raw.stdout=raw.stdout.replace(/\t\t 6000 - .*\n/,'').replace('service count = 1','service count = 0').replace('active service count = 1','active service count = 0');
  });
  f.mutate(f.snapshot.resources,raw=>{const body=JSON.parse(raw.stdout);body.inventory.seeds=[f.run.processRootPid];
    for(const key of ['before','after'])body.inventory[key]=body.inventory[key].filter(row=>row.pid!==6000);
    body.processes=body.processes.filter(row=>row.identityBefore.pid!==6000);raw.stdout=JSON.stringify(body);
    raw.command=[f.packet.probe.executable.path,'--owned-resources',String(f.run.processRootPid)];raw.executionCommand=['rtk','proxy',...raw.command];
  });
  const startup=nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions);
  assert.deepEqual(startup.pids,[5000,7000]);assert.equal(startup.rssMiB,75);
  const birth=nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,1),{...f.phaseOptions,previous:startup});
  assert.deepEqual(birth.pids,[5000,6000,7000]);assert.equal(birth.cpuPercent,null);
  assert.equal(birth.cpuStatus,'membership-changed-counter-baseline');assert.equal(birth.cpuPerformanceEligible,false);
  const stable=nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,2),{...f.phaseOptions,previous:birth});
  assert(stable.cpuPercent>0);assert.equal(stable.cpuPerformanceEligible,true);
});

test('rehashed whole-packet clock offsets cannot relabel post-ready inventory as startup or vice versa',async t=>{
  for(const direction of ['post-to-startup','startup-to-post'])await t.test(direction,child=>{
    const f=nativePhaseFixture(child,{offset:direction==='post-to-startup'?1100:100});
    const shift=direction==='post-to-startup'?-1000000000n:1000000000n;
    for(const ref of [f.snapshot.rootBefore,f.snapshot.domainBefore,...f.snapshot.instances.map(row=>row.service),f.snapshot.resources,f.snapshot.domainAfter,f.snapshot.rootAfter])f.mutate(ref,raw=>{
      raw.startedAtMonotonicNs=String(BigInt(raw.startedAtMonotonicNs)+shift);
      raw.finishedAtMonotonicNs=String(BigInt(raw.finishedAtMonotonicNs)+shift);
    });
    assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions),/clock|boundary|WebContent/);
  });
});

test('changing a snapshot nonce during reads cannot bypass the independently verified run binding',t=>{
  const f=nativePhaseFixture(t);let reads=0;
  for(const ref of [f.snapshot.rootBefore,f.snapshot.domainBefore,...f.snapshot.instances.map(row=>row.service),f.snapshot.resources,f.snapshot.domainAfter,f.snapshot.rootAfter])f.mutate(ref,raw=>{raw.nativeRunBinding.reportNonce='foreign-run';});
  Object.defineProperty(f.snapshot,'reportNonce',{get:()=>++reads===1?f.run.reportNonce:'foreign-run'});
  assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,f.phaseOptions),/binding|nonce|run/);
});

// Actual production ownership reader, controlled SDK bytes; not native proof.
test('normal original endpoint keeps post-formal RAM/counter deltas visible and ineligible, revalidates original request/source',t=>{
 const f=nativePhaseFixture(t,{missingWebContent:false}),run=f.run,origin=run.dispatchAtMs;
 const put=value=>{const path=join(f.artifactRoot,randomUUID()+'.json');writeFileSync(path,JSON.stringify(value),{mode:0o600});return f.identity(path);};
 const control=createNormalAppControl({parent:f.artifactRoot,reportNonce:run.reportNonce,fixtureNonce:'fixture'});control.bindRoot(run.processRootPid);const request=control.request('actions').request;request.requestedAtMs=origin+3000;
 const archive=control.capture(),rows=Buffer.from(archive.bytesBase64,'base64').toString().trim().split('\n').map(JSON.parse);rows.at(-1).request=request;const bytes=Buffer.from(rows.map(row=>JSON.stringify(row)+'\n').join(''));writeFileSync(control.path,bytes);archive.bytesBase64=bytes.toString('base64');control.close();run.normalControl=put(archive);
 const actions=Array.from({length:5},(_,iteration)=>m2ReferenceActions().map((action,index)=>({...action,iteration,result:action.expected,startedAtMs:origin+3300+iteration*20+index*10,finishedAtMs:origin+3310+iteration*20+index*10}))).flat(),uiRuns=Array.from({length:5},()=>({cachedPageSwitchMs:10,cachedTopicSearchMs:10,longTasksMs:[]}));
 const original={phase:'E',stage:'E1',environment:'native-macos',kind:'normal-actions',reportNonce:run.reportNonce,result:{requestId:request.id,startedAtMs:origin+3100,finishedAtMs:origin+3400,completedEndpoint:'normal-actions-final-second-paint',actions,uiRuns}};
 run.formalActivity=writeNormalAppFormalActivity({artifactRoot:f.artifactRoot,sourceRoot:f.sourceRoot,reportNonce:run.reportNonce,rootPid:run.processRootPid,request,reportMessage:original});
 const workflow={phase:'E',stage:'E1',environment:'native-macos',kind:'normal-workflow-prepared',reportNonce:run.reportNonce,result:{endpoint:'normal-Broker-1000-persistent-query-second-paint-v2',workspaceLifecycle:'retained-state-v2',query:normalAppQuery(),configurationIdentity:'["e2e-connection",1,"fixture"]',connectionId:'e2e-connection',topicCount:1000,dispatch:'real-tauri',completedAtMs:origin+1015}};
 const warmup={reportNonce:run.reportNonce,fixtureRoot:f.artifactRoot,idleReadyAtMs:origin+1020,idleReadyAtMonotonicNs:String(BigInt(run.dispatchAtMonotonicNs)+1020000000n),expectedLedgerSeq:3,replayedLedgerSeq:3,postReadbackInventory:put({reportNonce:run.reportNonce,rootIdentity:{pid:run.processRootPid}})},evidence=put(warmup);
 run.fullStartup={fixtureRoot:f.artifactRoot,completedObservedAtMs:origin+1015,warmup:{...warmup,evidence},warmupEvidence:evidence,idleReadyAtMs:warmup.idleReadyAtMs,idleReadyAtMonotonicNs:warmup.idleReadyAtMonotonicNs,workflowPrepared:workflow};run.webviewReadyAtMs=origin+1010;
 run.finalMessage.result={...run.finalMessage.result,measurement:{surface:'normal-App'},actions,uiRuns};run.reportMessages.splice(2,0,workflow,original);
 const report=join(f.artifactRoot,'normal-original-report.jsonl');writeFileSync(report,run.reportMessages.map(row=>JSON.stringify(row)+'\n').join(''),{mode:0o600});run.reportArtifact=f.identity(report);
 const readiness=nativeOwnership.verifyNativeReadinessObservation(run.readinessObservation,{...f.readinessOptions,reportArtifact:run.reportArtifact});
 const resourceReadiness=nativeOwnership.verifyNormalAppResourceReadiness(run,{artifactRoot:f.artifactRoot,sourceRoot:f.sourceRoot}),options={...f.phaseOptions,readiness,resourceReadiness};
 const startup=nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,options),idle=nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,1),{...options,previous:startup}),after=nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,2),{...options,previous:idle});
 assert.equal(startup.phase,'startup');assert.equal(idle.performanceEligible,true);assert.equal(after.status,'pass');assert.equal(after.rssMiB,200);assert(after.cpuPercent>0);assert.equal(after.performanceEligible,false);assert.equal(after.cpuPerformanceEligible,false);assert.equal(after.formalMeasurementEndAtMs,origin+3400);
 assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(f.snapshot,{...options,resourceReadiness:structuredClone(resourceReadiness)}),/independently/);
 writeFileSync(control.path,bytes.toString().replace(request.id,'wrong-request'));assert.throws(()=>nativeOwnership.verifyNativeOwnedSnapshotPhase(clockedLaterSnapshot(f,2),options),/control bytes/);
});

test('independent series rejects reused normal cold fixture before accepting later evidence',t=>{
 const f=createNativeOwnedSeriesFixture(t,{runs:2});
 f.rawRuns[0].fullStartup={fixtureRoot:'/synthetic/cold-one'};
 f.rawRuns[1].fullStartup={fixtureRoot:'/synthetic/cold-two'};
 assert.equal(verifyNativeOwnedSeries(f.packet,f.options).runs,2);
 f.rawRuns[1].fullStartup.fixtureRoot=f.rawRuns[0].fullStartup.fixtureRoot;
 assert.throws(()=>verifyNativeOwnedSeries(f.packet,f.options),/distinct original cold fixture/);
});
