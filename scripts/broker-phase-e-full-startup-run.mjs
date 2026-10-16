import {createSampleJournal,readSampleJournal} from './broker-phase-e-sample-journal.mjs';
// Supplied normal-App collection, separate from the harness reference runner.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkedStartupFile, checkedStartupExecutable, validateFullStartupFixture, fullStartupEnvironment, createStartupLogs } from './broker-phase-e-full-startup.mjs';
import { recordOwnedObservation, observeOwnedAppRoot, collectOwnedXpcInventorySnapshot, ownedObservationIdentity } from './broker-phase-e-owned-sampler.mjs';
import { observedNativeProcessHistory, observeOwnedNativeProcessExits } from './broker-phase-e-native-run.mjs';
import { createResidentWarmupControl, captureResidentReport, extractResidentProducer, collectResidentReadbackWindow } from './broker-phase-e-resident-warmup.mjs';
import { createNormalAppControl } from './broker-phase-e-normal-control.mjs';
import { normalAppQuitScript } from './broker-phase-e-normal-lifecycle.mjs';

const handles=new WeakMap();
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const same=(a,b)=>['pid','uid','startSeconds','startMicroseconds','executablePath'].every(k=>a[k]===b[k]);
const requireHandle=handle=>{const state=handles.get(handle);if(!state||state.closed)throw new TypeError('live creator-owned launch handle required');return state;};
function persist(state,kind,value){const path=join(state.artifactRoot,`${kind}-${state.reportNonce}-${randomUUID()}.json`);writeFileSync(path,JSON.stringify(value,null,2)+'\n',{flag:'wx',mode:0o600});return ownedObservationIdentity(path);}

function allocateReportFile(fixture,path) {
  validateFullStartupFixture(fixture);
  const parentFd=openSync(fixture.parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  let fileFd,primaryError,failed=false;
  const checkParent=()=>{
    const held=fstatSync(parentFd,{bigint:true}),named=lstatSync(fixture.parent,{bigint:true});
    if(!held.isDirectory()||!named.isDirectory()||named.isSymbolicLink()||held.uid!==BigInt(process.getuid())||(held.mode&0o7777n)!==0o700n||
      !['dev','ino','uid'].every(key=>String(held[key])===fixture.parentIdentity[key]&&held[key]===named[key])||(named.mode&0o7777n)!==0o700n||realpathSync(fixture.parent)!==fixture.parent)throw new TypeError('report parent lost its private creator identity');
  };
  try {
    checkParent();
    fileFd=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
    const held=fstatSync(fileFd,{bigint:true}),named=lstatSync(path,{bigint:true});
    if(!held.isFile()||!named.isFile()||named.isSymbolicLink()||held.uid!==BigInt(process.getuid())||(held.mode&0o7777n)!==0o600n||held.nlink!==1n||held.size!==0n||
      !['dev','ino','uid','mode','nlink','size','mtimeNs','ctimeNs'].every(key=>held[key]===named[key]))throw new TypeError('report allocation requires an empty private single-link file');
    checkParent();validateFullStartupFixture(fixture);
    const binding=checkedStartupFile(path,{privateFile:true,maxBytes:0});
    if(binding.identity.dev!==String(held.dev)||binding.identity.ino!==String(held.ino))throw new TypeError('report allocation changed while opened');
    return Object.freeze({...binding,identity:Object.freeze(binding.identity)});
  }catch(error){failed=true;primaryError=error;throw error;}
  finally{
    const cleanupErrors=[];
    // A close may release its FD and then throw. Independently attempt each
    // original descriptor once, keeping validation as the primary failure.
    for(const fd of [fileFd,parentFd])if(fd!==undefined)try{closeSync(fd);}catch(error){cleanupErrors.push(error);}
    if(cleanupErrors.length){
      const error=failed?primaryError:cleanupErrors.shift();
      if(cleanupErrors.length)try{error.cleanupErrors=[...(error.cleanupErrors??[]),...cleanupErrors];}catch{}
      if(!failed)throw error;
    }
  }
}

async function applicationMetadata(state,timeoutMs) {
  const script=`ObjC.import('AppKit');const rows=[];const apps=$.NSWorkspace.sharedWorkspace.runningApplications;for(let i=0;i<apps.count;i++){const a=apps.objectAtIndex(i);const b=a.bundleURL?ObjC.unwrap(a.bundleURL.path):null;const e=a.executableURL?ObjC.unwrap(a.executableURL.path):null;if(typeof b==='string'&&typeof e==='string'&&b===${JSON.stringify(state.appPath)}&&e===${JSON.stringify(state.executablePath)})rows.push({pid:Number(a.processIdentifier),bundlePath:b,executablePath:e});}JSON.stringify(rows);`;
  const result=await recordOwnedObservation(['/usr/bin/osascript','-l','JavaScript','-e',script],{...state,...(timeoutMs===undefined?{}:{timeoutMs})});
  state.metadata.push(result.reference);
  if(result.raw.exitCode!==0||result.raw.timedOut||result.raw.outputTruncated||result.raw.observerCleanup?.status!=='pass')throw new Error('public application metadata failed');
  const rows=JSON.parse(result.raw.stdout);
  if(!Array.isArray(rows)||rows.some(row=>!Number.isSafeInteger(row.pid)||row.pid<=0||row.bundlePath!==state.appPath||row.executablePath!==state.executablePath))throw new Error('invalid public application metadata');
  return rows;
}

export async function launchFullStartupApp({fixture,appPath,artifactRoot,probePath,executableName='penguin-app',timeoutMs=15000,spawnProcess=spawn,normalMeasurement,warmupStartPolicy='immediate',sampleJournalMaxSamples=16384,maxCleanupIdentities=4096,onReportAllocated,onDispatched}) {
  validateFullStartupFixture(fixture);
  if(!Number.isSafeInteger(sampleJournalMaxSamples)||sampleJournalMaxSamples<1||sampleJournalMaxSamples>16384||!Number.isSafeInteger(maxCleanupIdentities)||maxCleanupIdentities<1||maxCleanupIdentities>4096)throw new TypeError('bounded diagnostic retention capacities required');
  if(!fixture.databaseSeed)throw new TypeError('actual SQLite and ahead-ledger seed required before launch');
  if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>60000||!/^[-A-Za-z0-9_]+$/.test(executableName))throw new TypeError('bounded launch inputs required');
  if(realpathSync(appPath)!==appPath)throw new TypeError('canonical supplied App required');
  const bundle=lstatSync(appPath,{bigint:true});
  if(!bundle.isDirectory()||bundle.isSymbolicLink()||bundle.uid!==BigInt(process.getuid()))throw new TypeError('creator-owned canonical App directory required');
  const bundleIdentity=Object.fromEntries(['dev','ino','uid','mode'].map(key=>[key,String(bundle[key])]));
  const executablePath=join(appPath,'Contents/MacOS',executableName);
  const executable=checkedStartupFile(executablePath),infoPlist=checkedStartupFile(join(appPath,'Contents/Info.plist'));
  checkedStartupFile(probePath);
  // Rust report_path requires a direct file in the forwarded TMPDIR.
  const reportNonce=randomUUID(),reportFile=join(fixture.parent,`normal-report-${reportNonce}.json`);
  const state={fixture,appPath,bundlePath:appPath,bundleIdentity,artifactRoot,probePath,executablePath,executable,infoPlist,reportNonce,metadata:[],samples:[],cleanupIdentities:new Map(),cleanupOverflow:[],maxCleanupIdentities,closed:false};
  // A preexisting matching App makes creator ownership ambiguous. Refuse before dispatch.
  if((await applicationMetadata(state)).length!==0)throw new Error('supplied App is already running');
  validateFullStartupFixture(fixture);
  state.reportFile=allocateReportFile(fixture,reportFile);
  state.reportAllocation=persist(state,'normal-report-allocation',{reportNonce,creator:{pid:process.pid,uid:process.getuid()},fixtureCreator:fixture.creator,parentIdentity:fixture.parentIdentity,file:state.reportFile,format:'native-appended-jsonl',nativeCompletion:false});
  let handle;
  try {
    state.warmupControl=createResidentWarmupControl(fixture,{reportNonce,reportFile:state.reportFile,executable,artifactRoot,startPolicy:warmupStartPolicy});
    const env=fullStartupEnvironment(fixture,{reportFile,reportNonce});
    env.BROKER_PHASE_E_NATIVE_WARMUP_CONTROL_FILE=state.warmupControl.configPath;
    if(normalMeasurement){
      state.normalControl=createNormalAppControl({parent:fixture.parent,reportNonce,fixtureNonce:fixture.nonce,...normalMeasurement});
      env.BROKER_PHASE_E_NORMAL_CONTROL_FILE=state.normalControl.path;
    }
    state.logs=createStartupLogs(artifactRoot,{reportNonce,fixtureRoot:fixture.root});
    onReportAllocated?.({reportFile,reportNonce});
    const command=['/usr/bin/open','-W','-n',...Object.entries(env).flatMap(([key,value])=>['--env',`${key}=${value}`]),'--stdout',state.logs.stdout.path,'--stderr',state.logs.stderr.path,appPath];
    state.command=['rtk','proxy',...command];state.dispatchAtMs=Date.now();state.dispatchAtMonotonicNs=process.hrtime.bigint().toString();
    validateFullStartupFixture(fixture);
    if(JSON.stringify(checkedStartupFile(reportFile,{privateFile:true,maxBytes:0}))!==JSON.stringify(state.reportFile))throw new TypeError('report file changed before dispatch');
    state.child=spawnProcess('rtk',['proxy',...command],{env,stdio:['ignore','ignore','ignore']});
    // Node can return a failed ChildProcess with no PID before emitting its
    // original error/close. Such an object never dispatched a launcher.
    if(Number.isSafeInteger(state.child.pid)&&state.child.pid>0){
      handle=Object.freeze({reportNonce,reportFile:state.reportFile,reportAllocation:state.reportAllocation,fixtureRoot:fixture.root,scope:'normal-App-full-startup-diagnostic',formalPerformancePass:false});handles.set(handle,state);
    }
    state.child.once('error',error=>{state.spawnError=error;});
    state.terminal=new Promise(resolve=>state.child.once('close',(code,signal)=>{state.launcherReaped=true;state.launcherExit={code,signal};resolve();}));
    if(!handle){await state.terminal;throw state.spawnError??new Error('public launcher was not dispatched');}
    // Readiness collection starts only after the ORIGINAL spawn and terminal
    // listeners exist. Allocation observers retain their pre-dispatch contract.
    // A setup callback failure must not bypass proof of the original App root:
    // keep observing, then return the same handle for exact lifecycle cleanup.
    try{onDispatched?.({reportFile,reportNonce,dispatchAtMs:state.dispatchAtMs,dispatchAtMonotonicNs:state.dispatchAtMonotonicNs});}
    catch(error){state.dispatchHookError=error;}
    const deadline=Date.now()+timeoutMs;
    while(Date.now()<deadline){
      const rows=await applicationMetadata(state);
      if(rows.length>1)throw new Error('multiple exact supplied App roots');
      if(rows.length===1){
        const observed=await observeOwnedAppRoot(rows[0].pid,state),identity=observed.identity;
        const observedAtMs=Date.now(),observedAtMonotonicNs=process.hrtime.bigint().toString(),birth=identity.startSeconds*1000+identity.startMicroseconds/1000;
        const elapsed=Number(BigInt(observedAtMonotonicNs)-BigInt(state.dispatchAtMonotonicNs))/1e6;
        if(identity.pid!==rows[0].pid||identity.uid!==process.getuid()||identity.executablePath!==executablePath||birth<state.dispatchAtMs||birth>observedAtMs||Math.abs(observedAtMs-state.dispatchAtMs-elapsed)>100)throw new Error('public SDK root birth does not belong to this dispatch');
        state.rootIdentity=Object.freeze({...identity});state.rootPid=identity.pid;
        if(warmupStartPolicy!=='immediate')state.sampleJournal=createSampleJournal({artifactRoot,binding:{reportNonce,rootPid:identity.pid},maxSamples:sampleJournalMaxSamples});
        state.rootObservedAtMs=observedAtMs;state.rootObservedAtMonotonicNs=observedAtMonotonicNs;
        state.normalControl?.bindRoot(identity.pid);
        state.creation=persist(state,'normal-launch',{reportNonce,fixtureRoot:fixture.root,fixtureCreator:fixture.creator,reportFile:state.reportFile,reportAllocation:state.reportAllocation,bundleIdentity,executable,infoPlist,command:state.command,dispatchAtMs:state.dispatchAtMs,dispatchAtMonotonicNs:state.dispatchAtMonotonicNs,observedAtMs,observedAtMonotonicNs,rootIdentity:identity,rootObservation:observed.reference,metadata:state.metadata,stdio:state.logs.captureRaw({rootIdentity:identity,appPath}),readiness:'not-established',coldStartMetric:null});
        if(state.dispatchHookError)throw state.dispatchHookError;
        return handle;
      }
      if(state.launcherReaped||state.spawnError)throw state.dispatchHookError??new Error('public launch exited before creator root proof');
      await wait(50);
    }
    throw new Error('public launch root proof timed out');
  }catch(error){
    if(!handle){
      // No launcher was dispatched. Each creator resource gets one close attempt;
      // a secondary close failure must not hide the original setup exception.
      const cleanupErrors=[];
      for(const resource of [state.logs,state.warmupControl,state.normalControl])try{resource?.close();}catch(cleanupError){cleanupErrors.push(cleanupError);}
      if(cleanupErrors.length)try{error.cleanupErrors=[...(error.cleanupErrors??[]),...cleanupErrors];}catch{}
      throw error;
    }
    // Preserve the live handle so the caller can retry exact SDK cleanup. Never
    // signal an unidentified application or interpret a timeout as termination.
    let failure=error;
    try{failure.launchHandle=handle;}
    catch{
      // A frozen/nonextensible primary cannot carry the public cleanup key.
      // Only dispatched failures use this carrier; preserve the exact primary
      // as cause and expose the same original WeakMap handle and resources.
      failure=new Error('public launch failed: '+String(error),{cause:error});failure.launchHandle=handle;
    }
    const diagnosticErrors=[];let raw;
    try{raw=state.logs.captureRaw({rootIdentity:state.rootIdentity,appPath});}catch(diagnosticError){diagnosticErrors.push(diagnosticError);}
    // An already-reaped launcher with no observed App root cannot authorize
    // App/XPC absence or signalling. Release only this creator's held FDs;
    // retain the fixture, raw logs and original handle as blocked evidence.
    if(!state.rootIdentity&&state.launcherReaped){
      const cleanupErrors=[];for(const resource of [state.logs,state.warmupControl,state.normalControl])try{resource?.close();}catch(cleanupError){cleanupErrors.push(cleanupError);}
      failure.creatorCleanup={scope:'creator-setup-only',launcherReaped:true,creatorResourcesReleased:cleanupErrors.length===0,originalAppRootProven:false,fixtureRetained:true,formalPerformancePass:false};
      if(cleanupErrors.length)failure.cleanupErrors=[...(failure.cleanupErrors??[]),...cleanupErrors];
    }
    try{failure.evidence=persist(state,'normal-launch-failure',{reason:String(error),reportFile:state.reportFile,reportAllocation:state.reportAllocation,command:state.command,metadata:state.metadata,launcherReaped:!!state.launcherReaped,creatorCleanup:failure.creatorCleanup??null,raw,diagnosticErrors:diagnosticErrors.map(String)});}catch(diagnosticError){diagnosticErrors.push(diagnosticError);}
    if(diagnosticErrors.length)try{failure.diagnosticErrors=[...(failure.diagnosticErrors??[]),...diagnosticErrors];}catch{}
    throw failure;
  }
}

// Read-only binding and controlled operations require the ORIGINAL WeakMap
// handle. JSON-shaped callers cannot adopt or impersonate a creator launch.
export function fullStartupLaunchBinding(handle){const state=requireHandle(handle);return structuredClone({reportNonce:state.reportNonce,reportFile:state.reportFile.path,creation:state.creation,
  rootIdentity:state.rootIdentity,rootPid:state.rootPid,rootObservedAtMs:state.rootObservedAtMs,rootObservedAtMonotonicNs:state.rootObservedAtMonotonicNs,appPath:state.appPath,executable:state.executable,dispatchAtMs:state.dispatchAtMs,dispatchAtMonotonicNs:state.dispatchAtMonotonicNs,fixtureRoot:state.fixture.root});}
export function requestNormalAppMeasurement(handle,operation){const state=requireHandle(handle);if(!state.normalControl)throw new TypeError('original normal App control required');return state.normalControl.request(operation);}
export function captureNormalAppControl(handle){const state=requireHandle(handle);if(!state.normalControl)throw new TypeError('original normal App control required');return state.normalControl.capture();}
function retainInventory(state,sample){
  const summary={...sample.summary,ownershipObservation:sample.snapshotIdentity,ownershipCommands:sample.commandReferences??[]};
  // Cleanup authority is held by this creator before disk archival. It is never
  // an admission receipt. Keep only identity metadata, bounded at 4096 plus the
  // one bounded SDK packet that discovers exhaustion; stop further collection.
  const history=observedNativeProcessHistory([summary.status==='inventory-proved'?{...summary,status:'pass'}:summary],state.rootIdentity);
  for(const identity of history.identities){
    const key=JSON.stringify(['pid','uid','startSeconds','startMicroseconds','executablePath'].map(k=>identity[k]));
    if(state.cleanupIdentities.has(key))continue;
    const held=Object.freeze(structuredClone(identity));
    if(state.cleanupIdentities.size<state.maxCleanupIdentities)state.cleanupIdentities.set(key,held);
    else state.cleanupOverflow.push(held);
  }
  try{
    if(state.cleanupOverflow.length)throw new Error('cleanup identity capacity exhausted; original overflow packet retained for cleanup only');
    if(state.sampleJournal)state.sampleJournal.append(summary);else state.samples.push(summary);
  }catch(error){state.samplingFailure??=error;throw error;}
}
export async function collectFullStartupInventory(handle,{previous}={}){const state=requireHandle(handle);if(state.samplingFailure)throw state.samplingFailure;
  const sample=await collectOwnedXpcInventorySnapshot({...state,managedRuntime:{fixtureRoot:state.fixture.root,sourceNode:state.fixture.assetBindings[1],sourceModelManifest:state.fixture.sourceModelManifest},previous});retainInventory(state,sample);return sample;}

export async function collectFullStartupCompletion(handle,{timeoutMs=30000}={}) {
  const state=requireHandle(handle);
  if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>60000)throw new TypeError('bounded startup deadline required');
  const deadline=Date.now()+timeoutMs;let lastError;
  do{
    try{const result=state.logs.capture({rootIdentity:state.rootIdentity,appPath:state.appPath});result.completedObservedAtMs=Date.now();result.completedObservedAtMonotonicNs=process.hrtime.bigint().toString();result.creation=state.creation;result.normalUiReadiness='unmeasured';result.graphWarmupCompletion='unproved';result.migrationPositive=state.fixture.caseKind==='migration-positive'?'requires-move-proof':false;state.startup=result;return {result,evidence:persist(state,'normal-startup',result)};}
    catch(error){lastError=error;if(Date.now()<deadline)await wait(50);}
  }while(Date.now()<deadline);
  const evidence=persist(state,'normal-startup-blocked',{reason:String(lastError),raw:state.logs.captureRaw({rootIdentity:state.rootIdentity,appPath:state.appPath})});
  throw Object.assign(new Error('full-startup protocol incomplete or rejected: '+lastError),{evidence});
}

export async function collectWholeAppResourceWindow(handle,{phase,durationMs=2000,intervalMs=250}={}) {
  const state=requireHandle(handle);if(state.samplingFailure)throw state.samplingFailure;
  if(!state.rootIdentity||!['idle','active'].includes(phase)||!Number.isFinite(durationMs)||durationMs<250||durationMs>60000||!Number.isFinite(intervalMs)||intervalMs<50||intervalMs>durationMs)throw new TypeError('owned root and bounded resource window required');
  const startedAtMs=Date.now(),samples=[];let previous;
  do{
    const sample=await collectOwnedXpcInventorySnapshot({...state,managedRuntime:{fixtureRoot:state.fixture.root,sourceNode:state.fixture.assetBindings[1],sourceModelManifest:state.fixture.sourceModelManifest},previous});
    samples.push(sample);retainInventory(state,sample);previous=sample.summary.status==='inventory-proved'?sample.summary:undefined;
    if(Date.now()-startedAtMs<durationMs)await wait(intervalMs);
  }while(Date.now()-startedAtMs<durationMs||samples.length<2);
  const result={schemaVersion:'phase-e-normal-whole-app-window-v1',reportNonce:state.reportNonce,creation:state.creation,phase,startedAtMs,finishedAtMs:Date.now(),samples,ownershipStatus:samples.every(sample=>sample.summary.status==='inventory-proved')?'inventory-proved':'blocked',startup:state.startup?{tasksCompleted:true,evidenceScope:'nine-task-protocol'}:null,idleQualified:false,formalPerformancePass:false,coldStartMetric:null,limitation:'Normal UI readiness, resident graph warmup/ahead-ledger replay, workload parity and observer overhead require separate actual evidence.'};
  return {result,evidence:persist(state,'normal-resources',result)};
}

export async function collectFullStartupWarmup(handle,{timeoutMs=15000,workflowPrepared,humanWait}={}) {
  const state=requireHandle(handle);if(state.samplingFailure)throw state.samplingFailure;
  if(!state.startup||!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>30000||state.warmupAttempted)throw new TypeError('observed successful startup and bounded one-shot warmup required');
  state.warmupAttempted=true;const errors=[];let trigger,snapshot,producer,readback,inputRef,helper,preArmSample,preReadbackSample,postReadbackSample;
  try {
    const fresh=await observeOwnedAppRoot(state.rootIdentity.pid,state);
    if(!same(fresh.identity,state.rootIdentity))throw new TypeError('warmup original root changed');
    if(state.warmupControl.config.schemaVersion==='phase-e-resident-control-v2'){preArmSample=await collectFullStartupInventory(handle);if(preArmSample.summary.status!=='inventory-proved')throw new TypeError('warmup requires fresh complete pre-arm original inventory');}
    trigger=state.warmupControl.write({rootIdentity:state.rootIdentity,...state.startup,workflowPrepared,humanWait});
    const control=persist(state,'normal-warmup-control',{config:state.warmupControl.config,configBinding:state.warmupControl.configBinding,trigger,preArmInventory:preArmSample?.snapshotIdentity??null});
    const deadline=Date.now()+timeoutMs;
    const deadlineAtMonotonicNs=String(process.hrtime.bigint()+BigInt(Math.floor(timeoutMs*1_000_000)));
    while(Date.now()<deadline){
      try {
        state.warmupControl.validate();snapshot=captureResidentReport(state.reportFile);
        producer=extractResidentProducer(snapshot,{reportNonce:state.reportNonce,requestId:trigger.request.id,rootIdentity:state.rootIdentity,fixtureRoot:state.fixture.root,fixtureNonce:state.fixture.nonce,sourceAssets:state.warmupControl.config.sourceAssets,sourceModelManifest:state.warmupControl.config.sourceModelManifest});break;
      }catch(error){errors.push({atMs:Date.now(),reason:String(error)});if(snapshot){const text=Buffer.from(snapshot.bytesBase64,'base64').toString('utf8');if(text.includes('"kind":"native-resident-warmup"'))throw error;}await wait(25);}
    }
    if(!producer)throw new TypeError('native original producer timed out');
    const nativeProducer=persist(state,'normal-warmup-native-original',snapshot),frame=producer.frame;
    if(frame.startedAtMs<state.startup.completedObservedAtMs||frame.startedAtMs<trigger.request.requestedAtMs)throw new TypeError('native probe preceded observed startup/control');
    const sample=await collectOwnedXpcInventorySnapshot({...state,deadlineAtMonotonicNs,managedRuntime:{fixtureRoot:state.fixture.root,sourceNode:state.fixture.assetBindings[1],sourceModelManifest:state.fixture.sourceModelManifest}});
    preReadbackSample=sample;
    retainInventory(state,sample);
    if(sample.summary.status!=='inventory-proved')throw new TypeError('warmup requires actual complete owned inventory');
    const worker=sample.summary.observations.find(row=>same(row.identity,frame.workerIdentity));
    if(!worker||worker.identity.pid===state.rootIdentity.pid||!worker.identity.executablePath.startsWith(join(state.fixture.home,'.penguin/runtimes/') )||!worker.identity.executablePath.endsWith('/node'))throw new TypeError('native resident worker is absent from complete owned sample');
    const residentExchange=persist(state,'normal-warmup-exchange',{transport:'resident-jsonl',reportNonce:state.reportNonce,rootPid:state.rootIdentity.pid,workerIdentity:worker.identity,startedAtMs:frame.startedAtMs,finishedAtMs:frame.finishedAtMs,request:producer.request,response:producer.response,nativeProducer,control,launch:state.creation,observedWorker:sample.snapshotIdentity,probe:checkedStartupFile(state.probePath)});
    const generation=worker.identity.executablePath.slice(0,-5),nativeModule=checkedStartupFile(join(generation,'node_modules/better-sqlite3/build/Release/better_sqlite3.node'));
    const input={schemaVersion:'phase-e-resident-readback-input-v1',fixtureRoot:state.fixture.root,fixtureNonce:state.fixture.nonce,rootIdentity:state.fixture.rootIdentity,homeIdentity:state.fixture.homeIdentity,reportNonce:state.reportNonce,rootPid:state.rootIdentity.pid,expectedLedgerSeq:state.fixture.databaseSeed.ledgerSeq,databasePath:join(state.fixture.home,'.penguin/knowledge/knowledge.db'),nativeModule};
    inputRef=persist(state,'normal-warmup-readback-input',input);helper=checkedStartupFile(join(import.meta.dirname,'broker-phase-e-resident-readback.mjs'));
    const readbackPromise=recordOwnedObservation([worker.identity.executablePath,helper.path,inputRef.path],{artifactRoot:state.artifactRoot,timeoutMs:10000,nativeRunBinding:{reportNonce:state.reportNonce,rootPid:state.rootIdentity.pid}});
    const window=await collectResidentReadbackWindow(readbackPromise,{before:sample.snapshot,rootIdentity:state.rootIdentity,workerIdentity:worker.identity,fixtureRoot:state.fixture.root,reportNonce:state.reportNonce,inventoryOptions:{...state,managedRuntime:{fixtureRoot:state.fixture.root,sourceNode:state.fixture.assetBindings[1],sourceModelManifest:state.fixture.sourceModelManifest}}});
    readback=window.readback;postReadbackSample=window.sample;retainInventory(state,postReadbackSample);
    if(readback.raw.exitCode!==0||readback.raw.timedOut||readback.raw.outputTruncated||readback.raw.observerCleanup?.status!=='pass')throw new TypeError('owned readonly replay readback failed; raw retained');
    const value=JSON.parse(readback.raw.stdout);if(value.expectedLedgerSeq!==input.expectedLedgerSeq||value.materializedSeq<input.expectedLedgerSeq||value.connectionsClosed!==true)throw new TypeError('owned readonly replay readback gap');
    const result={schemaVersion:'phase-e-resident-warmup-v1',reportNonce:state.reportNonce,fixtureRoot:state.fixture.root,fixtureNonce:state.fixture.nonce,residentExchange,readback:readback.reference,readbackInput:inputRef,readbackHelper:helper,seedObservation:state.fixture.databaseSeed.observation,expectedLedgerSeq:input.expectedLedgerSeq,replayedLedgerSeq:value.materializedSeq,postReadbackInventory:postReadbackSample.snapshotIdentity,idleReadyAtMs:Date.now(),idleReadyAtMonotonicNs:String(process.hrtime.bigint()),normalUiReadiness:'unmeasured',formalPerformancePass:false,limitation:'Settlement before the successful resident request does not prove absence of an earlier caught warmup error; UI, workload, overhead and formal20 remain independent.'};
    state.warmup=result;return {result,evidence:persist(state,'normal-warmup',result),sample:postReadbackSample,samples:[...(preArmSample?[preArmSample]:[]),preReadbackSample,postReadbackSample]};
  }catch(error){if(error.readback)readback=error.readback;if(error.sample){postReadbackSample=error.sample;retainInventory(state,postReadbackSample);}error.evidence=persist(state,'normal-warmup-blocked',{reason:String(error),trigger,snapshot,errors,preReadbackInventory:preReadbackSample?.snapshotIdentity??null,preReadbackSummary:preReadbackSample?.summary??null,postReadbackInventory:postReadbackSample?.snapshotIdentity??null,readback:readback?.reference??null,readbackInput:inputRef??null,readbackHelper:helper??null,reportNonce:state.reportNonce,fixtureRoot:state.fixture.root,formalPerformancePass:false});throw error;}
}

async function requestGracefulTermination(state,deadline) {
  // Bind the same selected canonical bundle and executable bytes held at launch.
  // Public AppKit is lifecycle metadata only; no GUI scripting or signal fallback.
  const bundle=lstatSync(state.appPath,{bigint:true});
  if(!bundle.isDirectory()||bundle.isSymbolicLink()||!['dev','ino','uid','mode'].every(key=>String(bundle[key])===state.bundleIdentity[key])||realpathSync(state.appPath)!==state.appPath||
    JSON.stringify(checkedStartupFile(join(state.appPath,'Contents/Info.plist')))!==JSON.stringify(state.infoPlist))throw new Error('canonical App executable or metadata changed before graceful termination');
  const executableBinding=checkedStartupExecutable(state.executable,{deadlineAtMonotonicNs:(process.hrtime.bigint()+BigInt(Math.max(0,deadline-Date.now()))*1000000n).toString()});
  const rows=await applicationMetadata(state,Math.max(1,deadline-Date.now()));
  if(rows.length!==1||rows[0].pid!==state.rootPid)throw new Error('exact creator App root metadata required before graceful termination');
  const current=await observeOwnedAppRoot(state.rootPid,{...state,timeoutMs:Math.max(1,deadline-Date.now())});
  if(!same(current.identity,state.rootIdentity))throw new Error('root identity changed before graceful termination');
  if(Date.now()>=deadline)throw new Error('graceful termination request deadline elapsed');
  // Recheck public exact metadata in the request process. An SDK-to-AppKit
  // same-UID reuse race is not OS confinement; native acceptance is separate.
  const script=normalAppQuitScript({rootPid:state.rootPid,appPath:state.appPath,executablePath:state.executablePath});
  const command=['/usr/bin/osascript','-l','JavaScript','-e',script];
  const result=await recordOwnedObservation(command,{...state,timeoutMs:Math.max(1,deadline-Date.now())});
  let response;try{response=JSON.parse(result.raw.stdout);}catch{response=null;}
  const request={status:'rejected',api:'NSRunningApplication.terminate',requestedAtMs:result.raw.startedAtMs,rootIdentity:state.rootIdentity,revalidation:current.reference,metadata:state.metadata.at(-1),executableBinding,command,evidence:result.reference,raw:result.raw,response,exitProved:false};
  if(result.raw.exitCode===0&&!result.raw.timedOut&&!result.raw.outputTruncated&&result.raw.observerCleanup?.status==='pass'&&
    response&&Object.keys(response).sort().join(',')==='accepted,bundlePath,executablePath,pid'&&response.pid===state.rootPid&&response.bundlePath===state.appPath&&response.executablePath===state.executablePath&&response.accepted===true)request.status='accepted';
  state.terminationRequests??=[];state.terminationRequests.push(request);
  if(request.status!=='accepted')throw Object.assign(new Error('public graceful termination request refused, failed, malformed or timed out'),{evidence:persist(state,'normal-termination-rejected',request)});
  state.terminationRequest=request;
  return request;
}

// Controlled SIGTERM is a separately selected proof, never a graceful-Quit
// fallback. It checks the ORIGINAL SDK birth and executable bytes first.
export async function requestFullStartupControlledStop(handle){const state=requireHandle(handle);
  if(state.terminationRequest)throw new TypeError('original termination already requested');
  if(JSON.stringify(checkedStartupFile(state.executablePath))!==JSON.stringify(state.executable))throw new Error('controlled stop executable changed');
  const current=await observeOwnedAppRoot(state.rootPid,state);if(!same(current.identity,state.rootIdentity))throw new Error('controlled stop original root changed');
  const signal=await recordOwnedObservation(['/bin/kill','-TERM',String(state.rootPid)],state);
  const request={status:'rejected',api:'controlled-SIGTERM',rootIdentity:state.rootIdentity,revalidation:current.reference,evidence:signal.reference,raw:signal.raw,exitProved:false};
  if(signal.raw.exitCode===0&&!signal.raw.timedOut&&!signal.raw.outputTruncated&&signal.raw.observerCleanup?.status==='pass')request.status='accepted';
  if(request.status!=='accepted')throw Object.assign(new Error('controlled original-root signal failed'),{evidence:persist(state,'normal-controlled-stop-rejected',request)});
  state.terminationRequest=request;return {identity:current.reference,signal:signal.reference};
}

export async function stopFullStartupApp(handle,{timeoutMs=10000}={}) {
  const state=handles.get(handle);if(!state)throw new TypeError('creator-owned launch handle required');
  if(!Number.isFinite(timeoutMs)||timeoutMs<1||timeoutMs>60000)throw new TypeError('bounded cleanup deadline required');
  if(!state.rootIdentity)throw new Error('no proven creator root; cleanup must retain unidentified launch without signalling');
  if(state.cleanupInProgress)throw new Error('creator cleanup already in progress; retry after the held request completes');
  state.cleanupInProgress=true;
  try{
  const deadline=Date.now()+timeoutMs;
  // A proved diagnostic inventory is sufficient to remember identities for
  // cleanup, although it is deliberately not admitted as a ready phase.
  const diagnosticErrors=[];
  const history={identities:[state.rootIdentity],completeInventoryObserved:false};
  // Release uses independently held creator observations, never a filesystem
  // read. Journal work must not spend the original root's termination budget.
  for(const identity of [...state.cleanupIdentities.values(),...state.cleanupOverflow])if(!history.identities.some(held=>same(held,identity)))history.identities.push(identity);
  if(state.samplingFailure){diagnosticErrors.push(String(state.samplingFailure));if(state.samplingFailure.archiveError)diagnosticErrors.push(String(state.samplingFailure.archiveError));}
  const rootExit=await observeOwnedNativeProcessExits([state.rootIdentity],{...state,timeoutMs:Math.max(1,deadline-Date.now())});
  let request=state.terminationRequest;
  if(!request&&rootExit.status==='pass')request={status:'already-exited',api:'NSRunningApplication.terminate',rootIdentity:state.rootIdentity,absence:rootExit,exitProved:true};
  else if(!request){
    try{request=await requestGracefulTermination(state,deadline);}
    catch(error){error.launchHandle=handle;error.evidence??=persist(state,'normal-termination-blocked',{reason:String(error),rootExitBeforeRequest:rootExit,metadata:state.metadata,terminationRequests:state.terminationRequests??[],fixtureRetained:true});throw error;}
  }
  const attempts=[];let exits;
  const exited=new Map();
  do{
    const observations=[];
    for(const identity of history.identities){
      const key=JSON.stringify(identity);let row=exited.get(key);
      if(!row&&Date.now()<deadline){
        const observed=await observeOwnedNativeProcessExits([identity],{...state,timeoutMs:Math.max(1,deadline-Date.now())});row=observed.observations[0];
        if(row.exited)exited.set(key,row);
      }
      observations.push(row??{identity,exited:false,reason:'cleanup deadline elapsed before identity absence observation'});
    }
    exits={status:observations.every(row=>row.exited)?'pass':'blocked',observations};attempts.push(exits);
    if(state.launcherReaped&&exits.status==='pass')break;
    if(Date.now()<deadline)await wait(Math.min(25,deadline-Date.now()));
  }while(Date.now()<deadline);
  const ownedReleaseObservedAtMs=Date.now();
  try{
    const originals=state.sampleJournal?readSampleJournal(state.sampleJournal.receipt(),{artifactRoot:state.artifactRoot,binding:{reportNonce:state.reportNonce,rootPid:state.rootPid},allowFailure:true}):state.samples;
    const cleanupSamples={*[Symbol.iterator](){for(const sample of originals)yield sample.status==='inventory-proved'?{...sample,status:'pass'}:sample;}};
    const verified=observedNativeProcessHistory(cleanupSamples,state.rootIdentity);
    if(verified.identities.some(identity=>!history.identities.some(held=>same(held,identity))))throw new Error('journal identity has no original creator-held observation');
    history.completeInventoryObserved=verified.completeInventoryObserved&&diagnosticErrors.length===0;
  }catch(error){diagnosticErrors.push(String(error));}
  const historyVerification={status:history.completeInventoryObserved?'pass':'blocked',scope:'retained-original-sample-history',errors:[...diagnosticErrors]};
  let raw,rawCapture=state.closed?state.closedRawCapture:'creator-held-launch-logs',evidence;
  try{raw=state.closed?state.closedRaw:state.logs.captureRaw({rootIdentity:state.rootIdentity,appPath:state.appPath});}catch(error){rawCapture='failed';diagnosticErrors.push(String(error));}
  const result={reportNonce:state.reportNonce,terminationRequest:request,terminationRequests:state.terminationRequests??[],rootExitBeforeRequest:rootExit,launcherReaped:!!state.launcherReaped,launcherExit:state.launcherExit,observedProcessExits:exits,exitObservationAttempts:attempts,completeInventoryObserved:history.completeInventoryObserved,historyVerification,ownedReleaseObservedAtMs,cleanupDeadlineAtMs:deadline,fixtureRetained:true,writerLeaseResidueProof:'pending',formalPerformancePass:false,raw,rawCapture,logsPreviouslyClosed:state.closed,diagnosticErrors};
  // Diagnostics never gate release after exact owned absence and the original
  // launcher close. Missing/failed evidence remains explicit in the result.
  try{evidence=persist(state,'normal-cleanup',result);}catch(error){diagnosticErrors.push(String(error));}
  if(!state.closed&&state.launcherReaped&&exits.status==='pass'){
    state.closedRaw=raw;state.closedRawCapture=rawCapture;state.closed=true;
    const cleanupErrors=[];
    for(const resource of [state.logs,state.warmupControl,state.normalControl])try{resource?.close();}catch(error){cleanupErrors.push(error);}
    if(cleanupErrors.length){const error=cleanupErrors.shift();try{error.launchHandle=handle;if(cleanupErrors.length)error.cleanupErrors=[...(error.cleanupErrors??[]),...cleanupErrors];}catch{}throw error;}
  }
  return {result,evidence};
  }finally{state.cleanupInProgress=false;}
}
