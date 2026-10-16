import {getEventListeners} from 'node:events';
import {runNativeReleaseReference} from '../scripts/broker-phase-e-native-run.mjs';
// Same-process fixture/entry tests; this never invokes a native App.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {runNormalAppFormalEntry,normalAppFormalEntryBinding,validateNormalAppFixturePairs,parseNormalAppFormalEntryArgs} from '../scripts/broker-phase-e-normal-entry.mjs';
import {createFullStartupFixture} from '../scripts/broker-phase-e-full-startup.mjs';
import {prepareNormalAppMeasurementFixture} from '../scripts/broker-phase-e-normal-run.mjs';
import {normalAppBrokerFixtureBinding,closeNormalAppBrokerFixture} from '../scripts/broker-phase-e-normal-fixture.mjs';
function setup(t){const root=mkdtempSync(join(tmpdir(),'penguin-phase-e-full-startup-entry-'));t.after(()=>rmSync(root,{recursive:true,force:true}));const cli=join(root,'cli'),mcp=join(root,'mcp');mkdirSync(cli);mkdirSync(join(mcp,'dist'),{recursive:true});for(const path of [join(cli,'node'),join(cli,'penguin.mjs'),join(mcp,'dist/index.js')])writeFileSync(path,'never executed fixture source',{mode:0o600});return {root,cli,mcp};}
test('formal entry creates/seeds exactly20 original live cold mappings, records actual argv/source and drains every unused server after early failure',async t=>{const {root,cli,mcp}=setup(t);let original,bindings,receipt,originalEntry,originalFixtures;
 await assert.rejects(runNormalAppFormalEntry({app:join(root,'never-launched.app'),output:join(root,'result.json'),fixtureParent:root,artifactRoot:root,cliBundle:cli,mcpBundle:mcp,m2Freeze:join(root,'absent-freeze.json'),ownershipControls:join(root,'absent-controls.json'),runs:20},{runBatch:async options=>{originalEntry=options.executionEntry;originalFixtures=options.fullStartupFixtures;original=options.fullStartupFixtureHandles;bindings=original.map(normalAppBrokerFixtureBinding);receipt=normalAppFormalEntryBinding(options.executionEntry,options.fullStartupFixtures,original);assert.equal(original.length,20);assert.equal(new Set(options.fullStartupFixtures.map(f=>f.root)).size,20);assert.deepEqual(receipt.actualArgv,process.argv);assert.equal(receipt.mode,'same-process-api');assert.equal(receipt.driverSource.path,resolve('scripts/broker-phase-e-normal-entry.mjs'));assert.throws(()=>normalAppFormalEntryBinding({...options.executionEntry},options.fullStartupFixtures,original),/original/i);throw new Error('early batch failure');}}),error=>{assert.match(error.message,/early batch/);assert.equal(error.entryCleanup.length,20);assert.ok(error.entryCleanup.every(row=>row.closed));assert.equal(error.executionEntryReceipt.path,receipt.evidence.path);return true;});
 for(let i=0;i<original.length;i++){assert.throws(()=>normalAppBrokerFixtureBinding(original[i]),/live/);await assert.rejects(fetch(bindings[i].adminUrl+'/admin/v2/tenants'));}
 assert.deepEqual(JSON.parse(readFileSync(receipt.evidence.path)).actualArgv,process.argv);assert.throws(()=>normalAppFormalEntryBinding(originalEntry,originalFixtures,original),/live ORIGINAL/);
});
test('pair reader rejects forged, closed, reused, mismatched and unseeded original handles',async t=>{const {root,cli,mcp}=setup(t),fixtures=[],handles=[];try{for(let i=0;i<2;i++){const fixture=createFullStartupFixture({parent:root,cliBundle:cli,mcpBundle:mcp});fixtures.push(fixture);handles.push(await prepareNormalAppMeasurementFixture(fixture,{artifactRoot:root}));}assert.equal(validateNormalAppFixturePairs(fixtures,handles,2).length,2);for(const changed of [[{},handles[1]],[handles[0],handles[0]],[handles[1],handles[0]]])assert.throws(()=>validateNormalAppFixturePairs(fixtures,changed,2));const altered=structuredClone(fixtures);altered[0].databaseSeed=null;assert.throws(()=>validateNormalAppFixturePairs(altered,handles,2));await closeNormalAppBrokerFixture(handles[0]);assert.throws(()=>validateNormalAppFixturePairs(fixtures,handles,2),/live/);}finally{for(const handle of handles)await closeNormalAppBrokerFixture(handle);}});
test('entry parser preserves explicit minimum20/M2/controls and rejects JSON contexts, duplicate/missing/unknown flags',()=>{const argv=['--app','/owned/App.app','--output','/owned/result.json','--fixture-parent','/owned/fixtures','--artifact-root','/owned/evidence','--cli-bundle','/owned/cli','--mcp-bundle','/owned/mcp','--ownership-controls','/owned/controls.json','--m2-freeze','/owned/freeze.json','--runs','20'];assert.equal(parseNormalAppFormalEntryArgs(argv).runs,20);for(const changed of [argv.slice(2),[...argv,'--full-startup-contexts','/fake.json'],[...argv,'--runs','20'],argv.map(x=>x==='20'?'19':x)])assert.throws(()=>parseNormalAppFormalEntryArgs(changed));});

test('executable API boundary enters the real native batch preflight with actual argv receipt and drains all original unused fixtures without launching',async t=>{
 const {root,cli,mcp}=setup(t),output=join(root,'blocked-native.json');
 const result=await runNormalAppFormalEntry({app:join(root,'never-launched.app'),output,fixtureParent:root,artifactRoot:root,cliBundle:cli,mcpBundle:mcp,m2Freeze:join(root,'absent-freeze.json'),ownershipControls:join(root,'absent-controls.json'),runs:20},{runBatch:options=>runNativeReleaseReference({...options,readSession:()=>({status:'blocked',reason:'controlled fixture has no console'})})});
 assert.equal(result.record.status,'blocked');assert.equal(result.record.result.brokerFixtureCleanup.length,20);assert(result.record.result.brokerFixtureCleanup.every(row=>row.closed));assert.equal(result.record.result.executionEntry.path,result.executionEntry.path);assert.equal(result.record.command,process.argv.map(value=>JSON.stringify(value)).join(' '));assert.deepEqual(JSON.parse(readFileSync(output)),result.record);const cleanup=JSON.parse(readFileSync(result.entryCleanup.path));assert.equal(cleanup.complete,true);assert.equal(cleanup.cleanup.length,20);
});

test('formal entry composes caller abort and process cancellation and drains original providers',async t=>{
 for(const source of ['SIGINT','SIGTERM','caller','already-aborted'])await t.test(source,async t=>{
  const {root,cli,mcp}=setup(t),caller=new AbortController(),reason=new Error('controlled caller cancellation');
  if(source==='already-aborted')caller.abort(reason);
  const before={SIGINT:process.listenerCount('SIGINT'),SIGTERM:process.listenerCount('SIGTERM'),abort:getEventListeners(caller.signal,'abort').length};
  let original=[],bindings=[],observedSignal,watchdogFired=false;
  const failure=await runNormalAppFormalEntry({app:join(root,'never-launched.app'),output:join(root,'result.json'),fixtureParent:root,artifactRoot:root,cliBundle:cli,mcpBundle:mcp,m2Freeze:join(root,'absent-freeze.json'),ownershipControls:join(root,'absent-controls.json'),runs:20,warmupStartPolicy:'after-authenticated-workflow-request',signal:caller.signal},{runBatch:async options=>{
   original=options.fullStartupFixtureHandles;bindings=original.map(normalAppBrokerFixtureBinding);observedSignal=options.signal;
   await new Promise((resolve,reject)=>{
    const done=()=>{clearTimeout(timer);observedSignal.removeEventListener('abort',done);reject(observedSignal.reason);};
    const timer=setTimeout(()=>{watchdogFired=true;observedSignal.removeEventListener('abort',done);reject(new Error('controlled cancellation watchdog'));},150);
    observedSignal.addEventListener('abort',done,{once:true});
    if(observedSignal.aborted)done();else if(source==='caller')caller.abort(reason);else process.emit(source);
   });
  }}).then(()=>assert.fail('cancelled entry must reject'),error=>error);
  assert.equal(watchdogFired,false,'process signal must reach batch even with a caller signal');
  if(source==='already-aborted')assert.equal(original.length,0,'already-aborted caller must not create providers');else{assert.equal(original.length,20);assert.equal(observedSignal.aborted,true);}
  assert.equal(failure.entryCleanup.length,original.length);assert.ok(failure.entryCleanup.every(row=>row.closed));
  for(let i=0;i<original.length;i++){assert.throws(()=>normalAppBrokerFixtureBinding(original[i]),/live/);await assert.rejects(fetch(bindings[i].adminUrl+'/admin/v2/tenants'));}
  assert.deepEqual({SIGINT:process.listenerCount('SIGINT'),SIGTERM:process.listenerCount('SIGTERM'),abort:getEventListeners(caller.signal,'abort').length},before);
  t.diagnostic(JSON.stringify({source,providers:original.length,closed:failure.entryCleanup,watchdogFired,reason:String(failure),cleanup:failure.entryCleanupEvidence}));
 });
});

test('already-aborted arbitrary caller reasons retain cancellation and zero-provider cleanup',async t=>{
 for(const reason of [null,'controlled string cancellation','',0,false])await t.test(String(reason),async t=>{
  const {root,cli,mcp}=setup(t),caller=new AbortController();caller.abort(reason);let batchCalls=0;
  const failure=await runNormalAppFormalEntry({app:join(root,'never-launched.app'),output:join(root,'result.json'),fixtureParent:root,artifactRoot:root,cliBundle:cli,mcpBundle:mcp,m2Freeze:join(root,'absent-freeze.json'),ownershipControls:join(root,'absent-controls.json'),runs:20,signal:caller.signal},{runBatch:async()=>{batchCalls++;}}).then(()=>assert.fail('arbitrary abort reason must reject'),error=>error);
  assert.equal(batchCalls,0);assert.equal(failure.cause,reason);assert.deepEqual(failure.entryCleanup,[]);assert.ok(failure.entryCleanupEvidence);
  assert.equal(getEventListeners(caller.signal,'abort').length,0);
 });
});
