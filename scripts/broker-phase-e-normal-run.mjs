import {createSampleJournal} from './broker-phase-e-sample-journal.mjs';
import {DEFERRED_WARMUP_POLICY} from './broker-phase-e-resident-warmup.mjs';
// Formal owned normal-entry adapter. Fixture tests are not native proof.
import { writeFileSync } from 'node:fs';
import { basename,join,resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { launchFullStartupApp,fullStartupLaunchBinding,collectFullStartupCompletion,collectFullStartupWarmup,
  collectFullStartupInventory,requestNormalAppMeasurement,captureNormalAppControl,requestFullStartupControlledStop,stopFullStartupApp } from './broker-phase-e-full-startup-run.mjs';
import { prepareFullStartupDatabases,nativeBirthAnchor,checkedStartupFile } from './broker-phase-e-full-startup.mjs';
import { createNormalAppBrokerFixture,normalAppBrokerFixtureBinding,validateNormalAppBrokerSeed,closeNormalAppBrokerFixture } from './broker-phase-e-normal-fixture.mjs';
import { recordOwnedObservation,ownedObservationIdentity } from './broker-phase-e-owned-sampler.mjs';
import { readReportFileMessages,preserveOwnedNativeReport,classifyNativeReportChannel } from './broker-phase-e-native-run.mjs';
import { admitNativeOwnedRunSamples } from './broker-phase-e-native-ownership.mjs';
import { normalAppMeasurementDescriptor,normalAppResourceBoundary } from '../e2e/phase-e-normal-protocol.mjs';
import { m2FrontendFiles,recordM2OverheadWindow } from './broker-phase-e-m2-content.mjs';
import {deriveM2OverheadRows} from './broker-phase-e-m2-admission.mjs';

import {writeNormalAppFormalActivity} from './broker-phase-e-normal-activity.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const check=(value,message)=>{if(!value)throw new TypeError(message);};
const put=(root,kind,value)=>{const path=join(root,kind+'-'+randomUUID()+'.json');writeFileSync(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});return ownedObservationIdentity(path);};

// Human gate has no performance deadline. Cancellation and original failures
// remain active; bounded response waits retain their original deadline.
export async function waitForNormalAppMessage({kind,requestId,timeoutMs=60000,humanWait=false,signal,read,now=Date.now,sleep=wait,checkState=()=>{}}){
  const deadline=now()+timeoutMs;
  do{
    check(!signal?.aborted,'normal App wait cancelled');checkState();
    const messages=read();
    check(!messages.some(row=>row.status==='blocked'||row.status==='fail'),'normal App protocol failed; retain original report');
    const matches=messages.filter(row=>row.kind===kind&&(!requestId||row.result?.requestId===requestId));
    check(matches.length<=1,'duplicate normal App response');if(matches.length)return matches[0];
    await sleep(16);
  }while(humanWait||now()<deadline);
  throw new Error('normal App '+kind+' timed out; original run retained');
}

export async function prepareNormalAppMeasurementFixture(fixture,{artifactRoot}){
  check(fixture.databaseSeed===null,'normal broker fixture must be prepared before original database seed');
  const handle=await createNormalAppBrokerFixture({fixtureRoot:fixture.root,artifactRoot});
  try{await prepareFullStartupDatabases(fixture,{artifactRoot,brokerFixture:normalAppBrokerFixtureBinding(handle)});return handle;}
  catch(error){try{error.fixtureCleanup=await closeNormalAppBrokerFixture(handle);}catch(cleanupError){error.cleanupErrors=[cleanupError];}throw error;}
}

export async function runNormalAppNativeOnce({appPath,binary,fullStartupFixture:fixture,ownershipObservation,
  brokerFixtureHandle,normalMeasurement={surface:'reference',mode:'reference'},measurementContext,stopMode='normal-quit',timeoutMs=60000,warmupStartPolicy='immediate',signal,onLaunch}){
  const {artifactRoot,probePath}=ownershipObservation,sourceRoot=ownershipObservation.sourceRoot??resolve(import.meta.dirname,'..');
  check(['normal-quit','controlled-stop'].includes(stopMode)&&Number.isFinite(timeoutMs)&&timeoutMs>=1&&timeoutMs<=60000,'explicit normal lifecycle and bounded protocol required');
  normalAppMeasurementDescriptor(normalMeasurement.mode);
  const deferred=warmupStartPolicy===DEFERRED_WARMUP_POLICY;
  check(['immediate',DEFERRED_WARMUP_POLICY].includes(warmupStartPolicy)&&(!deferred||signal instanceof AbortSignal),'explicit warmup policy and cancellable human wait required');
  let preauthJournal,preauthSamples,humanWait,samplingFailure;
  let brokerBinding,handle,binding,readinessObservation,readyPromise,readinessResult,pending,timer,previous,controlArchive,normalCleanup,fixtureCleanup;
  const abort=new AbortController(),samples=[],retainedFixture={root:fixture.root,removed:false,retained:true,reason:'preserve original full-startup fixture/report/control for explicit writer, lease, residue and M2 provenance validation',artifacts:[]};let primary,run;
  const retain=sample=>{const summary={...sample.summary,ownershipObservation:sample.snapshotIdentity,ownershipCommands:sample.commandReferences??[]};(preauthJournal&&!preauthSamples?preauthJournal.append(summary):samples.push(summary));previous=sample.summary.status==='inventory-proved'?sample.summary:undefined;return sample;};
  const sample=()=>{if(pending)return pending;pending=collectFullStartupInventory(handle,{previous}).then(retain).catch(error=>{previous=undefined;const failed={status:'blocked',rootPid:binding.rootPid,timestampMs:Date.now(),reason:String(error)};samplingFailure??=error;if(preauthJournal&&!preauthSamples){try{preauthJournal.append(failed);}catch(archiveError){error.archiveError=archiveError;}}else samples.push(failed);throw error;}).finally(()=>pending=undefined);return pending;};
  const pauseSampling=async()=>{if(timer)clearInterval(timer);timer=null;if(pending)await pending;};
  const startSampling=()=>{if(timer)throw new Error('sampler already running');void sample().catch(()=>{});timer=setInterval(()=>{void sample().catch(()=>{});},250);};
  const message=(kind,requestId)=>waitForNormalAppMessage({kind,requestId,timeoutMs,humanWait:deferred&&kind==='normal-workflow-prepared',signal,
    read:()=>readReportFileMessages(binding.reportFile,{expectedNonce:binding.reportNonce}),checkState:()=>{if(samplingFailure)throw samplingFailure;}});
  const cancel=()=>abort.abort();signal?.addEventListener('abort',cancel,{once:true});if(signal?.aborted)cancel();
  try{
    brokerBinding=normalAppBrokerFixtureBinding(brokerFixtureHandle);
    validateNormalAppBrokerSeed(brokerBinding,{fixtureRoot:fixture.root});
    check(JSON.stringify(fixture.databaseSeed?.brokerSeed?.fixture)===JSON.stringify(brokerBinding)&&fixture.databaseSeed.brokerSeed.topicCount===1000&&fixture.databaseSeed.brokerSeed.authenticationSeeded===false,'real original broker seed/live fixture differs');
    handle=await launchFullStartupApp({fixture,appPath,artifactRoot,probePath,executableName:basename(binary),normalMeasurement,warmupStartPolicy,
      onDispatched:({reportFile,reportNonce})=>{
        const worker=checkedStartupFile(join(sourceRoot,'scripts/broker-phase-e-native-ready-observer.mjs'));
        readinessObservation={workerInput:worker,reportFile,timeoutMs};
        readyPromise=recordOwnedObservation([process.execPath,worker.path,'--report-file',reportFile,'--report-nonce',reportNonce,'--artifact-root',artifactRoot,'--timeout-ms',String(timeoutMs)],{artifactRoot,timeoutMs:timeoutMs+2000,signal:abort.signal})
          .then(value=>{readinessObservation.evidence=value.reference;return value;});
        // Keep the ORIGINAL rejection handled while root/startup collection
        // proceeds. It is still awaited and propagated, never restarted.
        readyPromise.catch(()=>{});
      }});
    binding=fullStartupLaunchBinding(handle);onLaunch?.(handle);
    if(deferred)preauthJournal=createSampleJournal({artifactRoot,binding:{reportNonce:binding.reportNonce,rootPid:binding.rootPid}});
    startSampling();
    readinessResult=await readyPromise;
    check(readinessResult.raw.exitCode===0&&!readinessResult.raw.timedOut&&!readinessResult.raw.outputTruncated&&readinessResult.raw.observerCleanup?.status==='pass','independent normal UI readiness failed');
    const ready=JSON.parse(readinessResult.raw.stdout),started=await message('native-process-started');
    check(ready.readyMessage.result?.measurement?.surface==='normal-App','subtree readiness cannot authorize normal App');
    const birthAnchor=nativeBirthAnchor({identity:binding.rootIdentity,rootPid:binding.rootPid,executablePath:binary,reportNonce:binding.reportNonce,message:started,
      dispatchAtMs:binding.dispatchAtMs,dispatchAtMonotonicNs:binding.dispatchAtMonotonicNs,observedAtMs:binding.rootObservedAtMs,observedAtMonotonicNs:binding.rootObservedAtMonotonicNs});
    if(deferred){const start={schemaVersion:'phase-e-human-wait-v1',startPolicy:warmupStartPolicy,reportNonce:binding.reportNonce,rootIdentity:binding.rootIdentity,fixtureRoot:fixture.root,fixtureNonce:fixture.nonce,startedAtMs:Date.now(),startedAtMonotonicNs:String(process.hrtime.bigint()),birthAnchor,readyAtMs:ready.readyObservedAtMs,readyAtMonotonicNs:ready.readyObservedAtMonotonicNs,cadenceMs:250,humanAssisted:true};humanWait={...start,startEvidence:put(artifactRoot,'normal-human-wait-start',start)};}
    const startup=await collectFullStartupCompletion(handle);
    const workflowPrepared=await message('normal-workflow-prepared');
    check(workflowPrepared.result?.topicCount===1000&&workflowPrepared.result.connectionId==='e2e-connection'&&workflowPrepared.result.dispatch==='real-tauri','normal workload not actually prepared');
    await pauseSampling();
    if(deferred){check(!samplingFailure,'pre-auth observation failed');preauthSamples=preauthJournal.receipt();humanWait={...humanWait,finishedAtMs:Date.now(),finishedAtMonotonicNs:String(process.hrtime.bigint()),workflowPrepared,preauthSamples,status:'workflow-observed'};humanWait.evidence=put(artifactRoot,'normal-human-wait-end',humanWait);}
    const warmup=await collectFullStartupWarmup(handle,{timeoutMs:15000,workflowPrepared,humanWait});warmup.samples.forEach(retain);
    const fullStartup={...startup.result,warmup:{...warmup.result,evidence:warmup.evidence},warmupEvidence:warmup.evidence,idleReadyAtMs:warmup.result.idleReadyAtMs,idleReadyAtMonotonicNs:warmup.result.idleReadyAtMonotonicNs,
      normalUiReadiness:{endpoint:ready.readyMessage.result.endpoint,evidence:readinessObservation.evidence,readyObservedAtMs:ready.readyObservedAtMs},workflowPrepared,graphWarmupCompletion:'original-producer-readonly-replay-observed'};
    normalAppResourceBoundary({readyAtMs:ready.readyObservedAtMs,readyAtMonotonicNs:ready.readyObservedAtMonotonicNs,fullStartup});
    // No later settling window: the original exact 2s starts immediately at
    // original post-readback readiness. All earlier observations stay retained.
    startSampling();await wait(Math.max(0,fullStartup.idleReadyAtMs+2000-Date.now()));
    const actionsRequest=requestNormalAppMeasurement(handle,'actions');
    const actions=await message('normal-actions',actionsRequest.request.id);
    check(actions.result.actions?.length===10&&actions.result.uiRuns?.length===5,'five actual normal UI iterations required');
    await pauseSampling();
    const formalActivity=writeNormalAppFormalActivity({artifactRoot,reportNonce:binding.reportNonce,rootPid:binding.rootPid,request:actionsRequest.request,reportMessage:actions,sourceRoot});
    let parityObservation,overhead;
    if(measurementContext){
      const context=structuredClone({...measurementContext,experimentNonce:randomUUID(),reportNonce:binding.reportNonce,rootIdentity:binding.rootIdentity,fixtureRoot:fixture.root,artifact:measurementContext.artifact,workloadPhase:'idle',...(deferred?{authenticationHandoff:{policy:warmupStartPolicy,humanWaitEvidence:humanWait.evidence,waitElapsedMs:humanWait.finishedAtMs-humanWait.startedAtMs,humanAssisted:true,legacyPolicyEquivalent:false}}:{})});
      check(['path','bytes','sha256'].every(key=>context.artifact?.[key]===binding.executable[key]),'overhead current executable differs from frozen artifact');
      check(context.load?.uiIterations===5&&context.load.concurrentActions===1&&context.load.idleWindowMs===2000&&JSON.stringify(context.fixture)===JSON.stringify(brokerBinding.content),'matched current fixture/load context required');
      parityObservation=put(artifactRoot,'normal-parity',{schemaVersion:'phase-e-m2-parity-observation-v2',surface:normalMeasurement.surface,entry:'normal-App',sourceInventorySha256:context.sourceInventorySha256,
        frontendFiles:m2FrontendFiles(context.source,normalMeasurement.surface),fixture:context.fixture,load:context.load,reportNonce:binding.reportNonce,rootPid:binding.rootPid,
        startedAtMs:actions.result.startedAtMs,finishedAtMs:actions.result.finishedAtMs,actions:actions.result.actions,dispatch:'real-tauri',reportMessage:actions});
      delete context.source;
      const phases=[];
      for(const workloadPhase of ['idle','active']){
        const phaseContext={...context,workloadPhase,experimentNonce:randomUUID()};
        const observeActivity=async capturedContext=>{
          const start=requestNormalAppMeasurement(handle,workloadPhase+'-start'),began=await message('normal-'+workloadPhase+'-start',start.request.id);let completed;
          return {
            ...(workloadPhase==='active'?{run:async()=>{
              const request=requestNormalAppMeasurement(handle,'active-run');await message('normal-active-running',request.request.id);
              completed=message('normal-active-actions',request.request.id);completed.catch(()=>{});return {completion:completed};
            }}:{}),
            finish:async()=>{
              const end=requestNormalAppMeasurement(handle,workloadPhase+'-end'),ended=await message('normal-'+workloadPhase+'-end',end.request.id);
              check(ended.result.startRequestId===start.request.id&&(!completed||JSON.stringify((await completed).result.actions)===JSON.stringify(ended.result.actions)),'actual workload activity pairing differs');
              return put(artifactRoot,'normal-overhead-activity',{schemaVersion:'phase-e-m2-overhead-activity-v1',context:capturedContext,startedAtMs:began.result.startedAtMs,finishedAtMs:ended.result.finishedAtMs,actions:ended.result.actions,original:{start:began,end:ended,...(completed?{actions:await completed}:{})}});
            },
          };
        };
        const windows=[];for(const mode of ['quiet','observed'])windows.push(await recordM2OverheadWindow({artifactRoot,context:phaseContext,mode,sample:()=>collectFullStartupInventory(handle,{previous}).then(retain),observeActivity}));
        const phase={schemaVersion:'phase-e-m2-overhead-v2',context:phaseContext,windows};
        phase.derived=deriveM2OverheadRows(phase,{artifactRoot,probePath,sourceInventorySha256:context.sourceInventorySha256,artifact:context.artifact,fixture:context.fixture,workload:context.workload,pool:context.pool,load:context.load,rawRuns:[{reportNonce:binding.reportNonce,processRootPid:binding.rootPid,fullStartup,finalAtMs:Date.now(),...(deferred?{warmupStartPolicy,humanWait}:{})}]});phases.push(phase);
      }
      overhead=put(artifactRoot,'normal-overhead',{schemaVersion:'phase-e-m2-overhead-v3',phases,causalLimitation:'Ordered same-root idle and active quiet/observed pairs; base control polling, time/order/cache/load effects remain. No numerical overhead acceptance threshold exists.'});
    }
    const finalRequest=requestNormalAppMeasurement(handle,'final'),finalMessage=await message('final',finalRequest.request.id);
    check(finalRequest.request.operation==='final'&&finalMessage.result?.measurement?.surface==='normal-App','normal final missing');
    const finalAtMs=Date.now(),finalAtMonotonicNs=String(process.hrtime.bigint());
    controlArchive=put(artifactRoot,'normal-control-original',captureNormalAppControl(handle));
    const reportArtifact=preserveOwnedNativeReport(binding.reportFile,{artifactRoot,reportNonce:binding.reportNonce});
    run={...binding,processRootPid:binding.rootPid,processStartedMessage:started,processStartedAtMs:birthAnchor.observedAtMs,launchMode:'launchservices-app',appRootProven:true,birthAnchor,launchedAtMs:birthAnchor.launchedAtMs,
      readyAtMs:ready.readyObservedAtMs,readyAtMonotonicNs:ready.readyObservedAtMonotonicNs,readyReceivedAtMs:readinessResult.raw.firstStdoutAtMs,readyReceivedAtMonotonicNs:readinessResult.raw.firstStdoutAtMonotonicNs,
      webviewReadyAtMs:ready.readyMessage.result.webviewReadyAtEpochMs,readinessObservation,finalAtMs,finalAtMonotonicNs,finalMessage,fullStartup,
      samples,...(deferred?{warmupStartPolicy,humanWait,preauthSamples}:{}),formalActivity,fixtureCleanup:retainedFixture,reportMessages:readReportFileMessages(binding.reportFile,{expectedNonce:binding.reportNonce}),reportArtifact,normalControl:controlArchive,
      nativeReportChannel:classifyNativeReportChannel(readReportFileMessages(binding.reportFile,{expectedNonce:binding.reportNonce})),
      ...(parityObservation?{parityObservation,overhead}:{}),processOwnershipScope:'tauri-app-plus-webkit-xpc-snapshots-only',lifecycleMode:stopMode};
    run.samples=admitNativeOwnedRunSamples(run,{sourceRoot,artifactRoot,probePath,bundlePath:appPath});
    if(stopMode==='controlled-stop')run.shutdownObservation=await requestFullStartupControlledStop(handle);
    normalCleanup=await stopFullStartupApp(handle);run.normalCleanup=normalCleanup;
    check(normalCleanup.result.launcherReaped&&normalCleanup.result.observedProcessExits.status==='pass'&&normalCleanup.result.completeInventoryObserved,'normal native creator/helper lifecycle did not drain/reap');
    run.exitCheck={status:'pass',killEscalated:false,publicExitObservations:normalCleanup.result.observedProcessExits.observations,completeInventoryObserved:true,
      shutdownSignalSent:stopMode==='controlled-stop',normalQuitObserved:stopMode==='normal-quit'};
  }catch(error){primary=error;if(error.launchHandle)handle=error.launchHandle;
    try{await pauseSampling();}catch(cleanupError){error.cleanupErrors=[...(error.cleanupErrors??[]),cleanupError];}
    if(handle&&!normalCleanup)try{normalCleanup=await stopFullStartupApp(handle);}catch(cleanupError){error.cleanupErrors=[...(error.cleanupErrors??[]),cleanupError];error.launchHandle=handle;}
    if(preauthJournal){try{preauthJournal.fail(String(error));}catch(archiveError){error.archiveError=archiveError;}preauthSamples=preauthJournal.receipt();}
    const failure={preauthSamples,humanWait,reason:String(error),run:run??null,binding:binding??null,samples,normalCleanup,readinessObservation,formalPerformancePass:false};
    try{error.evidence=put(artifactRoot,'normal-native-failure',failure);}catch(archiveError){error.archiveError=archiveError;}
    let reportArtifact;try{if(binding)reportArtifact=preserveOwnedNativeReport(binding.reportFile,{artifactRoot,reportNonce:binding.reportNonce});}catch(archiveError){error.reportArchiveError=String(archiveError);}
    error.nativeObservation={...(run??{}),...(binding??{}),processRootPid:binding?.rootPid??null,samples,preauthSamples,humanWait,readinessObservation,normalCleanup,fixtureCleanup:retainedFixture,reportArtifact,evidence:error.evidence,formalPerformancePass:false};
  }finally{
    signal?.removeEventListener('abort',cancel);abort.abort();if(readyPromise)try{await readyPromise;}catch(error){if(!primary)primary=error;}
    try{fixtureCleanup=await closeNormalAppBrokerFixture(brokerFixtureHandle);}catch(error){if(primary)primary.cleanupErrors=[...(primary.cleanupErrors??[]),error];else primary=error;}
  }
  if(primary){if(primary.nativeObservation&&fixtureCleanup)primary.nativeObservation.brokerFixtureCleanup=put(artifactRoot,'normal-broker-cleanup',fixtureCleanup);throw primary;}
  run.brokerFixtureCleanup=put(artifactRoot,'normal-broker-cleanup',fixtureCleanup);return run;
}
