import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createNativeOwnedSeriesFixture} from './fixtures/broker/phase-e-native-owned-series-fixture.mjs';
import {buildNativeReferenceRecord, deriveNativeReferenceEvidence} from '../scripts/broker-phase-e-native.mjs';

const loadMeasurement = () => import('../e2e/phase-e-measurement-mode.mjs');
function input(f) {
  const path=join(f.artifactRoot,'measurement-ownership.json');writeFileSync(path,JSON.stringify(f.packet));
  return {...deriveNativeReferenceEvidence(f.rawRuns),rawRuns:f.rawRuns,sourceRoot:f.sourceRoot,
    resolveNativeExecutable:path=>path,artifact:f.artifact,launchBundle:f.launchBundle,
    processOwnershipEvidence:f.identity(path),buildProfile:'release',referenceMachine:true,dataSource:'fixture',
    command:'synthetic measurement eligibility test, never a native run',nativeReportChannel:'tauri-ipc-file',
    uiEvidenceSource:'tauri-webview',readyTimestampSource:'runner-observed',launchMode:'launchservices-app',
    processOwnershipScope:'tauri-app-plus-webkit-xpc'};
}

test('measurement mode defaults to diagnostic and rejects unknown build requests',async()=>{
  const {nativeMeasurementDescriptor}=await loadMeasurement();
  const diagnostic=nativeMeasurementDescriptor();
  assert.equal(diagnostic.mode,'diagnostic');assert.equal(diagnostic.timerInterception,true);
  assert.equal(diagnostic.domTextSnapshots,true);assert.equal(diagnostic.callbackStacks,true);
  assert.equal(diagnostic.surface,'broker-subtree');assert.equal(diagnostic.completeM2Pass,false);
  for(const mode of ['', 'REFERENCE', 'quiet', true])assert.throws(()=>nativeMeasurementDescriptor(mode),/measurement mode/);
  const reference=nativeMeasurementDescriptor('reference');
  assert.equal(reference.timerInterception,false);assert.equal(reference.domTextSnapshots,false);
  assert.equal(reference.callbackStacks,false);assert.equal(reference.completeM2Pass,false);
  assert.equal(reference.searchEnd,diagnostic.searchEnd);
});

test('reference and diagnostic builds have distinct frontend, target and product output paths',async()=>{
  const {nativeMeasurementBuildLayout}=await loadMeasurement();
  assert.deepEqual(nativeMeasurementBuildLayout(),{
    mode:'diagnostic',dist:'dist-phase-e-native',target:'phase-e-native',productName:'Penguin Phase E Native'});
  assert.deepEqual(nativeMeasurementBuildLayout('reference'),{
    mode:'reference',dist:'dist-phase-e-native-reference',target:'phase-e-native-reference',productName:'Penguin Phase E Reference'});
  assert.throws(()=>nativeMeasurementBuildLayout('../product'),/measurement mode/);
});

test('reference search keeps the input-to-filtered-DOM and two-frame window without diagnostic hooks',async()=>{
  const {measureReferenceNativeSearch}=await loadMeasurement();
  let clock=0,waits=0;const calls=[],search={};
  const options={now:()=>clock,getSearch:()=>search,setSearch:(element,value)=>{
    assert.equal(element,search);assert.equal(value,'persistent://public/default/orders');calls.push('input');
  },isFiltered:()=>clock>=50,
  waitFor:async predicate=>{if(++waits===2)clock=50;assert.equal(predicate(),true);},
  nextAnimationFrame:async()=>{clock+=16;calls.push('frame');}};
  for(const name of ['timerHost','readDomText','captureStack','recordFilterRequests'])Object.defineProperty(options,name,{get(){throw new Error('diagnostic hook used');}});
  const result=await measureReferenceNativeSearch(options);
  assert.deepEqual(calls,['input','frame','frame']);assert.equal(result.durationMs,82);
  assert.equal(result.trace,undefined);
});

test('reference search preserves missing-input, action and invalid-clock failures',async()=>{
  const {measureReferenceNativeSearch}=await loadMeasurement();
  const base={now:()=>10,getSearch:()=>({}),setSearch:()=>{},isFiltered:()=>true,
    waitFor:async predicate=>assert(predicate()),nextAnimationFrame:async()=>{}};
  await assert.rejects(()=>measureReferenceNativeSearch({...base,getSearch:()=>null,waitFor:async()=>{}}),/input|missing/);
  await assert.rejects(()=>measureReferenceNativeSearch({...base,setSearch:()=>{throw new Error('input failed');}}),/input failed/);
  let calls=0;await assert.rejects(()=>measureReferenceNativeSearch({...base,now:()=>++calls===1?10:9}),/clock|duration/);
});

test('twenty content-verified diagnostic runs cannot be promoted to reference performance',t=>{
  const f=createNativeOwnedSeriesFixture(t,{measurementMode:'diagnostic'});
  assert.throws(()=>buildNativeReferenceRecord(input(f)),/measurement|diagnostic/);
});

test('reference eligibility requires matching nonintrusive descriptors on every nonce-bound ready and final',async t=>{
  for(const kind of ['missing-ready','missing-final','mixed-mode','timer-interception','diagnostic-trace'])await t.test(kind,child=>{
    const f=createNativeOwnedSeriesFixture(child,{measurementMode:'reference'});
    const run=f.rawRuns.at(-1),ready=run.reportMessages.find(row=>row.kind==='ready');
    if(kind==='missing-ready')delete ready.result.measurement;
    if(kind==='missing-final')delete run.finalMessage.result.measurement;
    if(kind==='mixed-mode') {
      ready.result.measurement={...ready.result.measurement,mode:'diagnostic'};
      run.finalMessage.result.measurement={...run.finalMessage.result.measurement,mode:'diagnostic'};
    }
    if(kind==='timer-interception')run.finalMessage.result.measurement={...run.finalMessage.result.measurement,timerInterception:true};
    if(kind==='diagnostic-trace')run.finalMessage.result.uiRuns[0].timingTrace={limitations:['diagnostic only']};
    // Rebind ALL original IPC and independent-ready bytes, so these cases
    // reach measurement semantics instead of merely failing a stale hash.
    Object.assign(f.packet,f.rebindReports(f.rawRuns));
    const observation=JSON.parse(JSON.parse(readFileSync(run.readinessObservation.evidence.path,'utf8')).stdout);
    const prefix=observation.reportPrefix;
    writeFileSync(prefix.path,run.reportMessages.slice(0,2).map(row=>JSON.stringify(row)+'\n').join(''));
    Object.assign(prefix,f.identity(prefix.path));
    f.mutate(run.readinessObservation.evidence,raw=>{
      const body=JSON.parse(raw.stdout);body.readyMessage=ready;body.reportPrefix=prefix;raw.stdout=JSON.stringify(body)+'\n';
    });
    assert.throws(()=>buildNativeReferenceRecord(input(f)),/measurement|diagnostic/);
  });
});

test('nonintrusive reference descriptor is retained without claiming complete M2',async t=>{
  const {nativeMeasurementDescriptor}=await loadMeasurement();
  const f=createNativeOwnedSeriesFixture(t,{measurementMode:'reference'});
  const record=buildNativeReferenceRecord(input(f));
  assert.deepEqual(record.result.measurement,nativeMeasurementDescriptor('reference'));
  assert.equal(record.result.measurement.completeM2Pass,false);
  assert.equal(record.result.measurement.surface,'broker-subtree');
});
