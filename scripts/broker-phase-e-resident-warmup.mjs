// Measurement-only, fixed-command mailbox. All caller frames remain evidence,
// never an attestation. The original App must produce the matching sink line.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, realpathSync, writeSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { collectOwnedXpcInventorySnapshot } from './broker-phase-e-owned-sampler.mjs';
import { readBoundOwnedJson, verifyOwnedXpcInventorySnapshot } from './broker-phase-e-xpc-ownership.mjs';
import { checkedStartupFile } from './broker-phase-e-full-startup.mjs';
const check=(ok,message)=>{if(!ok)throw new TypeError('resident original '+message);};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const identity=s=>Object.fromEntries(['dev','ino','uid','mode','nlink','size','mtimeNs','ctimeNs'].map(k=>[k,String(s[k])]));
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));

export const DEFERRED_WARMUP_POLICY='after-authenticated-workflow-request';
export function residentWarmupPolicy(config) {
  check((config?.schemaVersion==='phase-e-resident-control-v1'&&config.startPolicy===undefined)||
    (config?.schemaVersion==='phase-e-resident-control-v2'&&config.startPolicy===DEFERRED_WARMUP_POLICY),'unknown control version/policy');
  return config.schemaVersion==='phase-e-resident-control-v2'?DEFERRED_WARMUP_POLICY:'immediate';
}
export function createResidentWarmupControl(fixture,{reportNonce,reportFile,executable,artifactRoot,startPolicy='immediate'}) {
  check(['immediate',DEFERRED_WARMUP_POLICY].includes(startPolicy),'unknown start policy');
  check(Number.isSafeInteger(fixture.databaseSeed?.ledgerSeq)&&fixture.databaseSeed.ledgerSeq>0,'independent seed required');
  const path=join(fixture.home,'.owned-warmup-request.json');
  const fd=openSync(path,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW|constants.O_NONBLOCK,0o600);
  // Own the acquired FD before its first stat or any config initialization.
  // Mark closed before attempting close: a failure may already have released
  // the numeric FD, so retrying could close an unrelated reused descriptor.
  let closed=false;
  const close=()=>{if(!closed){closed=true;closeSync(fd);}};
  try {
    const initial=identity(fstatSync(fd,{bigint:true}));
    const config={schemaVersion:startPolicy==='immediate'?'phase-e-resident-control-v1':'phase-e-resident-control-v2',...(startPolicy==='immediate'?{}:{startPolicy}),fixtureRoot:fixture.root,fixtureNonce:fixture.nonce,reportNonce,
      storageContext:{root:fixture.root,home:fixture.home,rootIdentity:fixture.rootIdentity,homeIdentity:fixture.homeIdentity},
      creator:fixture.creator,requestFile:{path,identity:initial},reportFile,executable,expectedLedgerSeq:fixture.databaseSeed.ledgerSeq,
      sourceAssets:fixture.assetBindings,sourceModelManifest:fixture.sourceModelManifest??null};
    const configPath=join(fixture.home,'.owned-warmup-control.json');
    let configBinding;
    const bytes=Buffer.from(JSON.stringify(config)+'\n');check(bytes.length<=16384,'immutable config exceeds bound');
    writeFileSync(configPath,bytes,{flag:'wx',mode:0o600});
    configBinding=checkedStartupFile(configPath,{privateFile:true,maxBytes:16384});
    let written=false;
    const validate=()=>{
      check(!closed,'control descriptor closed');
      check(equal(checkedStartupFile(configPath,{privateFile:true,maxBytes:16384}),configBinding),'immutable control config changed');
      const held=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
      check(held.isFile()&&named.isFile()&&!named.isSymbolicLink()&&realpathSync(path)===path&&held.nlink===1n&&(held.mode&0o7777n)===0o600n&&held.uid===BigInt(process.getuid())&&equal(identity(held),identity(named))&&['dev','ino','uid','mode','nlink'].every(k=>String(held[k])===initial[k]),'control file lost private held/named binding');
      for(const [directory,wanted] of [[fixture.root,fixture.rootIdentity],[fixture.home,fixture.homeIdentity]]){const s=lstatSync(directory,{bigint:true});check(s.isDirectory()&&!s.isSymbolicLink()&&realpathSync(directory)===directory&&(s.mode&0o7777n)===0o700n&&['dev','ino','uid'].every(k=>String(s[k])===wanted[k]),'fixture identity changed');}
      return held;
    };
    return {config,configPath,configBinding,requestPath:path,write({rootIdentity,completedObservedAtMs,completedObservedAtMonotonicNs,workflowPrepared,humanWait}) {
      check(!written,'one-shot control already consumed');check(validate().size===0n,'control request was already written');
      check(rootIdentity?.pid>0&&rootIdentity.uid===process.getuid()&&rootIdentity.executablePath===executable.path&&Number.isFinite(completedObservedAtMs)&&/^\d+$/.test(completedObservedAtMonotonicNs),'root/startup observation required');
      if(startPolicy===DEFERRED_WARMUP_POLICY)check(workflowPrepared?.kind==='normal-workflow-prepared'&&workflowPrepared.reportNonce===reportNonce&&workflowPrepared.result?.topicCount===1000&&workflowPrepared.result.dispatch==='real-tauri'&&Number.isFinite(workflowPrepared.result.completedAtMs)&&workflowPrepared.result.completedAtMs<=Date.now(),'original authenticated workflow required before arm');
      if(startPolicy===DEFERRED_WARMUP_POLICY)check(/^[0-9a-f]{64}$/.test(humanWait?.evidence?.sha256??'')&&/^[0-9a-f]{64}$/.test(humanWait?.preauthSamples?.head??'')&&Number.isSafeInteger(humanWait.preauthSamples.count)&&humanWait.preauthSamples.count>0,'original human wait and observation receipt required');
      const request={schemaVersion:startPolicy==='immediate'?'phase-e-resident-trigger-v1':'phase-e-resident-trigger-v2',...(startPolicy==='immediate'?{}:{workflowSha256:hash(Buffer.from(JSON.stringify(canonical(workflowPrepared)))),workflowCompletedAtMs:workflowPrepared.result.completedAtMs,humanWaitSha256:humanWait.evidence.sha256,preauthHeadSha256:humanWait.preauthSamples.head,preauthCount:humanWait.preauthSamples.count}),id:`phase-e-warmup-${randomUUID()}`,fixtureNonce:fixture.nonce,reportNonce,rootIdentity,completedObservedAtMs,completedObservedAtMonotonicNs,requestedAtMs:Date.now(),requestedAtMonotonicNs:process.hrtime.bigint().toString()};
      check(request.requestedAtMs>=completedObservedAtMs&&BigInt(request.requestedAtMonotonicNs)>=BigInt(completedObservedAtMonotonicNs),'trigger precedes startup observation');
      const bytes=Buffer.from(JSON.stringify(request)+'\n');written=true;
      check(writeSync(fd,bytes,0,bytes.length,0)===bytes.length,'partial control write');fsyncSync(fd);validate();
      return {request,bytesBase64:bytes.toString('base64'),sha256:hash(bytes),binding:checkedStartupFile(path,{privateFile:true,maxBytes:16384})};
    },validate,close};
  } catch(error) {
    try{close();}catch(cleanupError){try{error.cleanupErrors=[...(error.cleanupErrors??[]),cleanupError];}catch{}}
    throw error;
  }
}

// Independent content admission: receipt metadata never substitutes for original
// JSONL order, the original immutable v2 control or the actual first mailbox bytes.
export function verifyDeferredWarmupHandoff({config,configSha256,trigger,snapshot,frame,run,humanWait}) {
  check(residentWarmupPolicy(config)===DEFERRED_WARMUP_POLICY,'deferred policy required');
  const frames=Buffer.from(snapshot.bytesBase64,'base64').toString('utf8').trimEnd().split('\n').map(line=>JSON.parse(line));
  check(frames.every(row=>row.reportNonce===config.reportNonce&&row.status!=='blocked'&&row.status!=='fail'),'waiting original report contains failure/wrong nonce');
  const one=kind=>{const rows=frames.filter(row=>row.kind===kind);check(rows.length===1,'missing or duplicate '+kind);return rows[0];};
  const waiting=one('native-resident-awaiting-workflow'),arm=one('native-resident-armed'),workflow=one('normal-workflow-prepared'),ready=one('ready'),started=one('native-process-started'),auth=one('normal-auth-required');
  check(frames.indexOf(started)<frames.indexOf(ready)&&frames.indexOf(ready)<frames.indexOf(auth)&&frames.indexOf(auth)<frames.indexOf(workflow)&&frames.indexOf(waiting)<frames.indexOf(arm)&&frames.indexOf(workflow)<frames.indexOf(arm)&&frames.indexOf(arm)<frames.indexOf(one('native-resident-warmup')),'original authenticated workflow/arm order reversed');
  for(const row of [waiting,arm])check(row.schemaVersion==='phase-e-resident-handoff-v1'&&row.startPolicy===DEFERRED_WARMUP_POLICY&&row.controlSha256===configSha256&&row.fixtureRoot===config.fixtureRoot&&row.fixtureNonce===config.fixtureNonce&&equal(row.rootIdentity,trigger.request.rootIdentity),'native wait/arm source/root/nonce differs');
  check(trigger.request.schemaVersion==='phase-e-resident-trigger-v2'&&trigger.request.workflowSha256===hash(Buffer.from(JSON.stringify(canonical(workflow))))&&trigger.request.workflowCompletedAtMs===workflow.result.completedAtMs&&workflow.result.completedAtMs<=trigger.request.requestedAtMs,'original request workflow digest/order differs');
  check(arm.triggerSha256===trigger.sha256&&arm.triggerBytesBase64===trigger.bytesBase64&&arm.bindingBudgetMs===30000&&arm.armedAtMs>=trigger.request.requestedAtMs&&waiting.waitingAtMs<=arm.armedAtMs,'first native arm request bytes/time differs');
  check(frame.armReceipt&&Object.keys(frame.armReceipt).every(key=>equal(frame.armReceipt[key],arm[key]))&&frame.handoff&&Object.keys(frame.handoff).every(key=>equal(frame.handoff[key],waiting[key])),'producer lacks original arm/wait receipt');
  check(Number.isFinite(frame.bindingFinishedAtMs)&&frame.bindingFinishedAtMs>=arm.armedAtMs&&frame.bindingFinishedAtMs-arm.armedAtMs<=30000&&frame.executableBinding?.freshContentRead===true&&frame.executableBinding.sha256===config.executable.sha256,'fresh armed executable binding/budget missing');
  const ns=value=>{check(typeof value==='string'&&/^\d+$/.test(value),'native handoff clock absent');return BigInt(value);};
  check(ns(frame.bindingFinishedAtMonotonicNs)>=ns(arm.armedAtMonotonicNs)&&ns(frame.bindingFinishedAtMonotonicNs)-ns(arm.armedAtMonotonicNs)<=30000000000n&&ns(arm.armedAtMonotonicNs)>=ns(waiting.waitingAtMonotonicNs),'native original arm monotonic budget differs');
  check(trigger.request.humanWaitSha256===run.humanWait?.evidence?.sha256&&trigger.request.preauthHeadSha256===run.preauthSamples?.head&&trigger.request.preauthCount===run.preauthSamples?.count,'first request wait/observation provenance differs');
  check(humanWait?.schemaVersion==='phase-e-human-wait-v1'&&humanWait.startPolicy===DEFERRED_WARMUP_POLICY&&humanWait.humanAssisted===true&&humanWait.status==='workflow-observed'&&humanWait.cadenceMs===250&&humanWait.reportNonce===config.reportNonce&&humanWait.fixtureRoot===config.fixtureRoot&&humanWait.fixtureNonce===config.fixtureNonce&&equal(humanWait.rootIdentity,trigger.request.rootIdentity)&&equal(humanWait.workflowPrepared,workflow)&&equal(humanWait.preauthSamples,run.preauthSamples),'original human wait/context missing or changed');
  check(equal(humanWait.birthAnchor,run.birthAnchor)&&humanWait.readyAtMs===run.readyAtMs&&humanWait.readyAtMonotonicNs===run.readyAtMonotonicNs&&humanWait.startedAtMs>=run.readyAtMs&&humanWait.finishedAtMs>=humanWait.startedAtMs&&humanWait.finishedAtMs<=trigger.request.requestedAtMs&&humanWait.finishedAtMs>=workflow.result.completedAtMs,'birth/ready/wait timestamp changed');
  check(ns(humanWait.finishedAtMonotonicNs)>=ns(humanWait.startedAtMonotonicNs)&&ns(humanWait.finishedAtMonotonicNs)<=ns(trigger.request.requestedAtMonotonicNs),'collector wait/arm monotonic order differs');
  return {policy:DEFERRED_WARMUP_POLICY,humanAssisted:true,waitElapsedMs:humanWait.finishedAtMs-humanWait.startedAtMs,legacyPolicyEquivalent:false};
}

export function captureResidentReport(reportAllocation) {
  const path=reportAllocation.path;
  check(realpathSync(path)===path,'native sink alias');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const held=fstatSync(fd,{bigint:true}),named=lstatSync(path,{bigint:true});
    check(held.isFile()&&held.uid===BigInt(process.getuid())&&(held.mode&0o7777n)===0o600n&&held.nlink===1n&&held.size<=512n*1024n&&['dev','ino','uid','mode','nlink'].every(k=>String(held[k])===String(reportAllocation.identity[k]))&&equal(identity(held),identity(named)),'native sink identity or bound changed');
    const bytes=Buffer.alloc(Number(held.size));let at=0;while(at<bytes.length){const n=readSync(fd,bytes,at,bytes.length-at,at);check(n>0,'native sink shortened');at+=n;}
    check(equal(identity(held),identity(fstatSync(fd,{bigint:true})))&&equal(identity(held),identity(lstatSync(path,{bigint:true}))),'native sink changed while captured');
    return {schemaVersion:'phase-e-resident-original-sink-v1',originalAllocation:reportAllocation,capturedIdentity:identity(held),bytesBase64:bytes.toString('base64'),bytes:bytes.length,sha256:hash(bytes)};
  }finally{closeSync(fd);}
}

export function extractResidentProducer(snapshot,{reportNonce,requestId,rootIdentity,fixtureRoot,fixtureNonce,sourceAssets,sourceModelManifest}) {
  check(snapshot?.schemaVersion==='phase-e-resident-original-sink-v1','native producer snapshot missing');
  const bytes=Buffer.from(snapshot.bytesBase64??'','base64');check(bytes.length===snapshot.bytes&&hash(bytes)===snapshot.sha256&&bytes.toString('base64')===snapshot.bytesBase64,'native original bytes mismatch');
  check(bytes.length<=512*1024&&bytes.at(-1)===10,'native original sink incomplete or oversized');
  const lines=bytes.toString('utf8').split('\n').filter(Boolean);const frames=lines.map(line=>{try{return JSON.parse(line);}catch{throw new TypeError('resident original malformed native sink');}});
  const matches=frames.filter(frame=>frame.kind==='native-resident-warmup'&&frame.reportNonce===reportNonce);
  check(matches.length===1,'native producer missing or duplicated');const frame=matches[0];
  check(frame.requestId===requestId&&frame.fixtureRoot===fixtureRoot&&frame.fixtureNonce===fixtureNonce&&equal(frame.rootIdentity,rootIdentity),'native producer wrong request/root/fixture/run');
  if(sourceAssets!==undefined)check(equal(frame.sourceAssets,sourceAssets)&&equal(frame.sourceModelManifest,sourceModelManifest??null),'native producer source/model binding differs');
  check(frame.status==='pass'&&frame.writeOutcome==='flushed'&&frame.readOutcome==='matched'&&frame.outputTruncated===false&&frame.controllerOutcome==='completed','native producer failed write/read/controller');
  const requestBytes=Buffer.from(frame.requestBytesBase64??'','base64'),responseBytes=Buffer.from(frame.responseBytesBase64??'','base64');
  check(frame.flushOutcome==='flushed'&&frame.writtenBytes===requestBytes.length&&frame.attemptedRequestBytesBase64===frame.requestBytesBase64,'actual original write/flush bytes differ');
  for(const [raw,encoded] of [[requestBytes,frame.requestBytesBase64],[responseBytes,frame.responseBytesBase64]])check(raw.length>0&&raw.length<=65536&&raw.at(-1)===10&&raw.toString('base64')===encoded,'original JSONL bytes missing/truncated');
  let request,response;try{request=JSON.parse(requestBytes.toString('utf8'));response=JSON.parse(responseBytes.toString('utf8'));}catch{throw new TypeError('resident original malformed request/response bytes');}
  check(request.type==='request'&&request.id===requestId&&request.capabilityId==='knowledge.cli'&&equal(request.input,{args:['status','--json']})&&response.type==='response'&&response.id===requestId&&response.ok===true&&Object.hasOwn(response,'result'),'original matching fixed request/response required');
  check(response.result&&typeof response.result==='object'&&!Array.isArray(response.result)&&Array.isArray(response.result.repos)&&!Object.hasOwn(response.result,'error')&&!Object.hasOwn(response.result,'scopeError')&&(!Object.hasOwn(response.result,'exitCode')||response.result.exitCode===0),'original CLI failed or CAPABILITY_NOT_IMPLEMENTED result');
  check(Array.isArray(frame.originalStdoutLines)&&frame.originalStdoutLines.length===1&&frame.originalStdoutLines[0].bytesBase64===frame.responseBytesBase64&&frame.originalStdoutLines[0].truncated===false,'original response line provenance missing/ambiguous');
  check(frame.clock==='native-process-instant-relative-nanoseconds'&&Number.isFinite(frame.startedAtMs)&&frame.finishedAtMs>=frame.startedAtMs&&/^\d+$/.test(frame.startedAtMonotonicNs)&&/^\d+$/.test(frame.finishedAtMonotonicNs)&&BigInt(frame.finishedAtMonotonicNs)>=BigInt(frame.startedAtMonotonicNs)&&Math.abs(frame.finishedAtMs-frame.startedAtMs-Number(BigInt(frame.finishedAtMonotonicNs)-BigInt(frame.startedAtMonotonicNs))/1e6)<=100,'native monotonic/wall relation invalid');
  return {frame,request,response};
}


// Recompute both complete public-SDK endpoints and require the original retained
// root/worker to survive the asynchronous readonly helper. Endpoint equality is
// process continuity evidence, not exhaustive OS confinement or UI readiness.
export function verifyResidentReadbackLifetime({before,after,readback,rootIdentity,workerIdentity,fixtureRoot,reportNonce,idleReadyAtMs},options) {
  try {
    check(before&&after,'post-readback complete original SDK snapshots required');
    const identitySame=(a,b)=>['pid','uid','startSeconds','startMicroseconds','executablePath'].every(key=>a?.[key]===b?.[key]);
    const binding={reportNonce,rootPid:rootIdentity?.pid},verification={...options,expectedRunBinding:binding};
    const first=verifyOwnedXpcInventorySnapshot(before,verification),last=verifyOwnedXpcInventorySnapshot(after,verification);
    for(const [snapshot,summary] of [[before,first],[after,last]]){
      check(summary.status==='inventory-proved'&&summary.rootPid===rootIdentity.pid&&identitySame(snapshot.rootIdentity,rootIdentity)&&summary.observations.some(row=>identitySame(row.identity,rootIdentity)),'post-readback original root identity absent or replaced');
      check(workerIdentity.pid!==rootIdentity.pid&&summary.observations.some(row=>identitySame(row.identity,workerIdentity)),'post-readback original retained worker identity absent or replaced');
      check(snapshot.managedRuntimeBefore&&snapshot.managedRuntimeAfter,'post-readback managed generation/model provenance missing');
    }
    const runtimes=[before.managedRuntimeBefore,before.managedRuntimeAfter,after.managedRuntimeBefore,after.managedRuntimeAfter].map(ref=>readBoundOwnedJson(ref,{artifactRoot:options.artifactRoot}));
    check(runtimes.every(value=>equal(value,runtimes[0])&&value.fixtureRoot===fixtureRoot&&value.reportNonce===reportNonce&&workerIdentity.executablePath===join(value.generation,'node')),'post-readback retained managed generation/model binding changed');
    const ns=value=>{check(typeof value==='string'&&/^[1-9][0-9]{0,29}$/.test(value),'post-readback original monotonic observation required');return BigInt(value);};
    check(readback?.exitCode===0&&readback.timedOut===false&&readback.outputTruncated===false&&readback.observerAborted===false&&readback.signal===null&&readback.observerProcessReaped===true&&readback.observerCleanup?.status==='pass'&&readback.nativeRunBinding?.reportNonce===reportNonce&&readback.nativeRunBinding.rootPid===rootIdentity.pid,'post-readback original readonly helper did not complete successfully');
    check(Number.isFinite(readback.startedAtMs)&&Number.isFinite(readback.finishedAtMs)&&readback.startedAtMs>=first.observationFinishedAtMs&&readback.finishedAtMs>=readback.startedAtMs&&last.observationStartedAtMs>=readback.finishedAtMs,'post-readback original wall observation is stale or overlaps readonly completion');
    check(readback.monotonicClock==='node-process-hrtime-nanoseconds'&&ns(readback.startedAtMonotonicNs)>=ns(first.observationFinishedAtMonotonicNs)&&ns(readback.finishedAtMonotonicNs)>=ns(readback.startedAtMonotonicNs)&&ns(last.observationStartedAtMonotonicNs)>=ns(readback.finishedAtMonotonicNs)&&Math.abs(readback.finishedAtMs-readback.startedAtMs-Number(ns(readback.finishedAtMonotonicNs)-ns(readback.startedAtMonotonicNs))/1e6)<=100,'post-readback original monotonic observation is stale or inconsistent');
    if(idleReadyAtMs!==undefined)check(Number.isFinite(idleReadyAtMs)&&last.observationFinishedAtMs<=idleReadyAtMs,'post-readback complete observation crossed idle-ready boundary');
    return last;
  }catch(error){throw new TypeError('resident original post-readback lifetime rejected: '+error);}
}

export async function collectResidentReadbackWindow(readbackPromise,{before,rootIdentity,workerIdentity,fixtureRoot,reportNonce,inventoryOptions}) {
  let readback,sample;
  try {
    readback=await readbackPromise;
    sample=await collectOwnedXpcInventorySnapshot(inventoryOptions);
    verifyResidentReadbackLifetime({before,after:sample.snapshot,readback:readback.raw,rootIdentity,workerIdentity,fixtureRoot,reportNonce},{artifactRoot:inventoryOptions.artifactRoot,probePath:inventoryOptions.probePath});
    return {readback,sample};
  }catch(error){error.readback=readback;error.sample=sample;throw error;}
}
