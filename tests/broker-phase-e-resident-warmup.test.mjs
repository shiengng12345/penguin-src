import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import * as normal from '../scripts/broker-phase-e-full-startup-run.mjs';
import { verifyM2Warmup } from '../scripts/broker-phase-e-m2-admission.mjs';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, realpathSync, lstatSync, chmodSync, symlinkSync, linkSync, renameSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createResidentWarmupControl, captureResidentReport, extractResidentProducer } from '../scripts/broker-phase-e-resident-warmup.mjs';
import * as resident from '../scripts/broker-phase-e-resident-warmup.mjs';
import { checkedStartupFile, captureManagedRuntime, MANAGED_MODEL_MANIFEST } from '../scripts/broker-phase-e-full-startup.mjs';

test('mailbox initialization closes its real acquired FD once while retaining the exact primary error',async t=>{
  for(const fault of ['initial-fstat','config-construction','config-write','config-binding','secondary-close','frozen-primary'])await t.test(fault,t=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'penguin-warmup-init-fault-'))),home=join(root,'home');mkdirSync(home,{mode:0o700});
    const mailbox=join(home,'.owned-warmup-request.json'),configPath=join(home,'.owned-warmup-control.json'),canary=join(root,'fd-reuse-canary');
    writeFileSync(canary,'creator canary',{mode:0o600});
    const original={openSync:fs.openSync,closeSync:fs.closeSync,fstatSync:fs.fstatSync,lstatSync:fs.lstatSync,writeFileSync:fs.writeFileSync};
    const primary=new Error('controlled mailbox '+fault),secondary=new Error('controlled mailbox secondary close');if(fault==='frozen-primary')Object.freeze(primary);
    let acquired,control,reused,closed=false,closeAttempts=0;
    const fixture={root,home,nonce:'synthetic',databaseSeed:{ledgerSeq:1},assetBindings:[]};
    if(fault==='config-construction')Object.defineProperty(fixture,'root',{get(){throw primary;}});
    fs.openSync=(path,flags,...args)=>{const fd=original.openSync(path,flags,...args);if(path===mailbox&&(flags&fs.constants.O_CREAT)!==0)acquired={fd,identity:original.fstatSync(fd,{bigint:true})};return fd;};
    fs.fstatSync=(fd,...args)=>{if(fd===acquired?.fd&&!closed&&fault==='initial-fstat')throw primary;return original.fstatSync(fd,...args);};
    fs.writeFileSync=(path,...args)=>{if(path===configPath&&['config-write','secondary-close','frozen-primary'].includes(fault))throw primary;return original.writeFileSync(path,...args);};
    fs.lstatSync=(path,...args)=>{if(path===configPath&&fault==='config-binding')throw primary;return original.lstatSync(path,...args);};
    fs.closeSync=fd=>{if(fd===acquired?.fd){closeAttempts++;const result=original.closeSync(fd);closed=true;if(['secondary-close','frozen-primary'].includes(fault)){reused=original.openSync(canary,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);throw secondary;}return result;}return original.closeSync(fd);};
    syncBuiltinESMExports();
    t.after(()=>{
      Object.assign(fs,original);syncBuiltinESMExports();control?.close();
      if(!closed&&acquired)original.closeSync(acquired.fd);if(reused!==undefined)original.closeSync(reused);
      rmSync(root,{recursive:true});
    });
    let failure;try{control=createResidentWarmupControl(fixture,{reportNonce:'synthetic',reportFile:{},executable:{},artifactRoot:root});}catch(error){failure=error;}
    assert.ok(acquired,'O_EXCL must acquire a real mailbox descriptor before the fault');
    assert.equal(failure,primary,'keep even a frozen primary Error by identity');assert.equal(closeAttempts,1);assert.equal(closed,true);
    if(reused===undefined)assert.throws(()=>original.fstatSync(acquired.fd),{code:'EBADF'});
    else{assert.equal(reused,acquired.fd,'reuse the exact FD number after actual close');assert.equal(original.fstatSync(reused).ino,lstatSync(canary).ino,'no retry may close the newly reused descriptor');if(fault!=='frozen-primary')assert.deepEqual(failure.cleanupErrors,[secondary]);}
    t.diagnostic(JSON.stringify({fault,acquired:{fd:acquired.fd,dev:String(acquired.identity.dev),ino:String(acquired.identity.ino)},closeAttempts,primaryPreserved:failure===primary,frozen:Object.isFrozen(primary),secondaryRecorded:failure.cleanupErrors?.includes(secondary)??false,reusedDescriptorStillOpen:reused!==undefined}));
  });
});

test('normal collector exposes creator-triggered retained resident warmup after startup observation', () => {
  assert.equal(typeof normal.collectFullStartupWarmup, 'function');
});

function controlledFiles(t, options={}) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'penguin-warmup-control-'))),home=join(root,'home');mkdirSync(home,{mode:0o700});
  t.after(()=>rmSync(root,{recursive:true}));
  const id=path=>{const s=lstatSync(path,{bigint:true});return Object.fromEntries(['dev','ino','uid'].map(k=>[k,String(s[k])]));};
  const path=join(root,'native.jsonl'),exe=join(root,'unexecuted-app');writeFileSync(path,'',{mode:0o600});writeFileSync(exe,'never executed',{mode:0o600});
  const fixture={root,home,nonce:'fixture-synthetic',rootIdentity:id(root),homeIdentity:id(home),creator:{pid:process.pid,uid:process.getuid()},assetBindings:[],sourceModelManifest:null,databaseSeed:{ledgerSeq:1}};
  const report=checkedStartupFile(path,{privateFile:true}),executable=checkedStartupFile(exe);
  const control=createResidentWarmupControl(fixture,{reportNonce:'report-synthetic',reportFile:report,executable,artifactRoot:root,...options});t.after(()=>control.close());
  const rootIdentity={pid:process.pid,uid:process.getuid(),startSeconds:1,startMicroseconds:2,executablePath:exe};
  const observation={rootIdentity,completedObservedAtMs:Date.now()-1,completedObservedAtMonotonicNs:(process.hrtime.bigint()-1000000n).toString()};
  return {root,home,path,control,fixture,rootIdentity,observation,report};
}

test('actual held private control writes original once after observation and rejects duplicate dispatch',t=>{
  const c=controlledFiles(t),trigger=c.control.write(c.observation);
  assert.equal(Buffer.from(trigger.bytesBase64,'base64').toString(),readFileSync(c.control.requestPath,'utf8'));
  assert.ok(trigger.request.requestedAtMs>=trigger.request.completedObservedAtMs);
  assert.throws(()=>c.control.write(c.observation),/one-shot/);
});

test('held control rejects replacement, aliases, public permissions, prewritten and wrong fixture before writing',async t=>{
  for(const attack of ['replacement','symlink','hardlink','public','prewritten','config','fixture','order','wrong-root'])await t.test(attack,t=>{
    const c=controlledFiles(t),path=c.control.requestPath;
    if(attack==='replacement'){renameSync(path,path+'-old');writeFileSync(path,'',{mode:0o600});}
    if(attack==='symlink'){renameSync(path,path+'-old');symlinkSync(path+'-old',path);}
    if(attack==='hardlink')linkSync(path,path+'-alias');
    if(attack==='public')chmodSync(path,0o644);
    if(attack==='prewritten')writeFileSync(path,'forged\n');
    if(attack==='config')writeFileSync(c.control.configPath,'{}\n');
    if(attack==='fixture'){renameSync(c.home,c.home+'-old');mkdirSync(c.home,{mode:0o700});}
    if(attack==='order')c.observation.completedObservedAtMs=Date.now()+1000;
    if(attack==='wrong-root')c.observation.rootIdentity.executablePath+='-other';
    assert.throws(()=>c.control.write(c.observation),/resident original|startup asset|ENOENT/);
  });
});

test('native sink capture keeps original bytes and rejects missing/replaced/unsafe/oversized files',async t=>{
  for(const attack of ['missing','replacement','symlink','hardlink','public','oversized'])await t.test(attack,t=>{
    const c=controlledFiles(t);
    if(attack==='missing')rmSync(c.path);
    if(attack==='replacement'){renameSync(c.path,c.path+'-old');writeFileSync(c.path,'',{mode:0o600});}
    if(attack==='symlink'){renameSync(c.path,c.path+'-old');symlinkSync(c.path+'-old',c.path);}
    if(attack==='hardlink')linkSync(c.path,c.path+'-alias');
    if(attack==='public')chmodSync(c.path,0o644);
    if(attack==='oversized')writeFileSync(c.path,Buffer.alloc(512*1024+1));
    assert.throws(()=>captureResidentReport(c.report));
  });
});

test('original JSONL extraction rejects malformed, mismatched, replayed, failed, truncated and wrong run evidence',async t=>{
  const c=controlledFiles(t),requestId='phase-e-warmup-synthetic';
  const request={type:'request',id:requestId,capabilityId:'knowledge.cli',input:{args:['status','--json']}},response={type:'response',id:requestId,ok:true,result:{repos:[],synthetic:true}};
  const encode=value=>Buffer.from(JSON.stringify(value)+'\n').toString('base64');
  const original={kind:'native-resident-warmup',reportNonce:'report-synthetic',fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,rootIdentity:c.rootIdentity,requestId,status:'pass',writeOutcome:'flushed',flushOutcome:'flushed',writtenBytes:Buffer.from(encode(request),'base64').length,attemptedRequestBytesBase64:encode(request),readOutcome:'matched',controllerOutcome:'completed',outputTruncated:false,requestBytesBase64:encode(request),responseBytesBase64:encode(response),originalStdoutLines:[{bytesBase64:encode(response),truncated:false}],clock:'native-process-instant-relative-nanoseconds',startedAtMs:20,finishedAtMs:30,startedAtMonotonicNs:'10000000',finishedAtMonotonicNs:'20000000'};
  const options={reportNonce:original.reportNonce,requestId,rootIdentity:c.rootIdentity,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce};
  for(const attack of ['missing','forged-response','inner-exit2','inner-capability-error','wrong-id','wrong-run','wrong-nonce','wrong-fixture','wrong-root','failed-write','failed-read','controller','truncated','malformed','no-newline','duplicate','clock','wrong-cli'])await t.test(attack,()=>{
    const frame=structuredClone(original);
    if(attack==='wrong-id')frame.responseBytesBase64=encode({...response,id:'other'});
    if(attack==='forged-response')frame.responseBytesBase64=encode({...response,ok:false});
    if(attack==='inner-exit2')frame.responseBytesBase64=encode({...response,result:{repos:[],exitCode:2}});
    if(attack==='inner-capability-error')frame.responseBytesBase64=encode({...response,result:{repos:[],error:{code:'CAPABILITY_NOT_IMPLEMENTED'}}});
    if(attack==='wrong-run')frame.reportNonce='other';if(attack==='wrong-nonce')frame.fixtureNonce='other';if(attack==='wrong-fixture')frame.fixtureRoot+='-other';if(attack==='wrong-root')frame.rootIdentity.pid++;
    if(attack==='failed-write')frame.writeOutcome='failed';if(attack==='failed-read')frame.readOutcome='failed';if(attack==='controller')frame.controllerOutcome='cancelled';
    if(attack==='truncated')frame.outputTruncated=true;if(attack==='malformed')frame.responseBytesBase64=Buffer.from('broken\n').toString('base64');
    if(attack==='clock')frame.finishedAtMonotonicNs='1';if(attack==='wrong-cli')frame.requestBytesBase64=encode({...request,input:{args:['search','--compact']}});
    let bytes=JSON.stringify(frame)+'\n';if(attack==='no-newline')bytes=bytes.trimEnd();if(attack==='duplicate')bytes+=bytes;if(attack==='missing')bytes='{}\n';
    writeFileSync(c.path,bytes);assert.throws(()=>extractResidentProducer(captureResidentReport(c.report),options),/resident original/);
  });
  writeFileSync(c.path,JSON.stringify(original)+'\n');assert.deepEqual(extractResidentProducer(captureResidentReport(c.report),options).response,response);
  const sourceAssets=[{path:'/synthetic/source',bytes:1,sha256:'synthetic-sha'}];
  const sourceFrame={...original,sourceAssets:[{sha256:'synthetic-sha',bytes:1,path:'/synthetic/source'}],sourceModelManifest:null};
  writeFileSync(c.path,JSON.stringify(sourceFrame)+'\n');
  assert.deepEqual(extractResidentProducer(captureResidentReport(c.report),{...options,sourceAssets,sourceModelManifest:null}).response,response,'native and collector object key order does not alter source content');
  assert.throws(()=>extractResidentProducer(captureResidentReport(c.report),{...options,sourceAssets:[{...sourceAssets[0],sha256:'forged'}],sourceModelManifest:null}),/source\/model/);
  t.diagnostic('Explicitly synthetic parser positive only; actual native producer proof is separate.');
});

test('admission rejects a successful reconstructed exchange without original native producer bytes', t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-warmup-forgery-'));t.after(()=>rmSync(root,{recursive:true}));let n=0;
  const put=value=>{const path=join(root,`${n++}.json`),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return {path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')};};
  const workerIdentity={pid:456,uid:process.getuid(),startSeconds:1,startMicroseconds:2,executablePath:join(root,'home/.penguin/runtimes/build/node')};
  const exchange={transport:'resident-jsonl',reportNonce:'synthetic-1',rootPid:123,workerIdentity,startedAtMs:20,finishedAtMs:30,request:{type:'request',id:'1',capabilityId:'knowledge.cli',input:{args:['stats']}},response:{type:'response',id:'1',ok:true,result:{synthetic:true}}};
  const raw={exitCode:0,timedOut:false,outputTruncated:false,observerCleanup:{status:'pass'},nativeRunBinding:{reportNonce:'synthetic-1',rootPid:123},startedAtMs:31,finishedAtMs:40,stdout:JSON.stringify({fixtureRoot:root,reportNonce:'synthetic-1',openMode:'readonly-fileMustExist',expectedLedgerSeq:2,materializedSeq:2,alias:{node_id:'collector-node',alias_key:'collector:startup'}})};
  const warmup={schemaVersion:'phase-e-resident-warmup-v1',reportNonce:'synthetic-1',fixtureRoot:root,residentExchange:put(exchange),readback:put(raw)};
  const run={reportNonce:'synthetic-1',processRootPid:123,samples:[{observations:[{identity:workerIdentity}]}],fullStartup:{fixtureRoot:root,completedObservedAtMs:10,idleReadyAtMs:50,warmup:{expectedLedgerSeq:2,evidence:put(warmup)}}};
  assert.throws(()=>verifyM2Warmup(run,{artifactRoot:root}),/original|producer|native|control/);
});


// All command frames and SDK counters below are controlled synthetic content.
// Real private files and the complete public-SDK parser are used; no App runs.
function lifetimeFiles(t) {
  const c=controlledFiles(t),app=join(c.root,'Selected.app'),exe=join(app,'Contents/MacOS/penguin');
  mkdirSync(join(app,'Contents/MacOS'),{recursive:true,mode:0o700});writeFileSync(exe,'unexecuted synthetic App',{mode:0o700});
  c.control.close();
  rmSync(c.control.requestPath);rmSync(c.control.configPath);
  const cli=join(app,'Contents/Resources/_up_/packages/knowledge-cli/bundle'),generation=join(c.home,'.penguin/runtimes/build-1');
  const nodeBytes='synthetic managed Node',modelBytes='{"modelId":"synthetic"}';
  for(const base of [cli,generation]){
    mkdirSync(join(base,'models/nomic-embed-text-v1.5'),{recursive:true,mode:0o700});
    writeFileSync(join(base,'node'),nodeBytes,{mode:0o700});writeFileSync(join(base,MANAGED_MODEL_MANIFEST),modelBytes,{mode:0o600});
  }
  let checksum=0xcbf29ce484222325n;for(const byte of Buffer.from('node'+nodeBytes))checksum=BigInt.asUintN(64,(checksum^BigInt(byte))*0x100000001b3n);
  writeFileSync(join(generation,'manifest.json'),JSON.stringify({buildId:'build-1',nodePath:'node',ready:true,fileHashes:{node:checksum.toString(16).padStart(16,'0')}}),{mode:0o600});
  writeFileSync(join(generation,'.ready'),'build-1',{mode:0o600});symlinkSync('build-1',join(generation,'../current'));
  const reportNonce='report-synthetic',sourceNode=checkedStartupFile(join(cli,'node')),sourceModelManifest=checkedStartupFile(join(cli,MANAGED_MODEL_MANIFEST));
  c.fixture.assetBindings=[sourceNode];c.fixture.sourceModelManifest=sourceModelManifest;
  const identity=(pid,parentPid,executablePath)=>({status:'pass',api:'proc_pidinfo:PROC_PIDTBSDINFO',pid,parentPid,uid:process.getuid(),startSeconds:1,startMicroseconds:pid,executablePath});
  const rootIdentity=identity(101,1,exe),workerIdentity=identity(301,101,join(generation,'node'));
  const control=createResidentWarmupControl(c.fixture,{reportNonce,reportFile:c.report,executable:checkedStartupFile(exe),artifactRoot:c.root});t.after(()=>control.close());
  const completedObservedAtMs=Date.now()-1,trigger=control.write({rootIdentity,completedObservedAtMs,completedObservedAtMonotonicNs:(process.hrtime.bigint()-1000000n).toString()}),base=trigger.request.requestedAtMs;
  let n=0;const put=value=>{const path=join(c.root,`lifetime-${n++}.json`);writeFileSync(path,JSON.stringify(value)+'\n',{mode:0o600});return checkedStartupFile(path,{privateFile:true});};
  const probePath=join(c.root,'unexecuted-probe');writeFileSync(probePath,'synthetic public SDK observer',{mode:0o700});
  const managedRuntime={fixtureRoot:c.root,reportNonce,sourceNode,sourceModelManifest};
  const runtime=captureManagedRuntime(managedRuntime),runtimeRef=put(runtime);
  const raw=(command,stdout,start)=>({command,executionCommand:['rtk','proxy',...command],stdout,stderr:'',exitCode:0,timedOut:false,outputTruncated:false,signal:null,observerAborted:false,observerProcessReaped:true,observerProcessGroup:42,observerCleanup:{status:'pass',api:'kill:signal-zero-owned-process-group',pgid:42,errno:3,attempts:[{atMs:start+1,result:'ESRCH',errno:3}]},nativeRunBinding:{reportNonce,rootPid:101},startedAtMs:start,finishedAtMs:start+1,monotonicClock:'node-process-hrtime-nanoseconds',startedAtMonotonicNs:String((start-base+100)*1000000),finishedAtMonotonicNs:String((start-base+101)*1000000)});
  const domain=`pid/101 = {\n\ttype = pid\n\thandle = 101\n\toriginator = ${app}\n\tcreator = penguin[101]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = 12972177\n\tservice count = 0\n\tactive service count = 0\n\tservices = {\n\t}\n}\n`;
  const resources=ids=>({schemaVersion:'phase-e-public-resources-v1',status:'pass',timebase:{numerator:1,denominator:1},startedAtTicks:'1',finishedAtTicks:'3',inventory:{api:'proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO',seeds:[101],before:ids.map(({pid,parentPid,uid,startSeconds,startMicroseconds})=>({pid,parentPid,uid,startSeconds,startMicroseconds})),after:ids.map(({pid,parentPid,uid,startSeconds,startMicroseconds})=>({pid,parentPid,uid,startSeconds,startMicroseconds}))},processes:ids.map(id=>({identityBefore:id,identityAfter:structuredClone(id),task:{api:'proc_pidinfo:PROC_PIDTASKINFO',rssBytes:'1',userTicks:'0',systemTicks:'0',sampledAtTicks:'2'}}))});
  const snapshot=(offset=40,mutation='valid')=>{
    const root=structuredClone(rootIdentity),worker=structuredClone(workerIdentity);if(mutation==='root-reuse')root.startMicroseconds++;if(mutation==='worker-reuse')worker.startMicroseconds++;if(mutation==='wrong-uid')worker.uid++;
    const ids=mutation==='worker-exit'?[root]:[root,worker];if(mutation==='unknown')ids.push(identity(401,101,join(c.root,'unknown')));if(mutation==='shared')worker.parentPid=1;
    const save=(command,stdout,at)=>put(raw(command,stdout,base+offset+at));
    const value={schemaVersion:'phase-e-owned-xpc-snapshot-v2',bundlePath:app,rootIdentity:root,reportNonce,instances:[],managedRuntimeBefore:runtimeRef,managedRuntimeAfter:runtimeRef,
      rootBefore:save([probePath,'--identity','101'],JSON.stringify(root),0),domainBefore:save(['/bin/launchctl','print','pid/101'],domain,2),resources:save([probePath,'--owned-resources','101'],JSON.stringify(resources(ids)),4),domainAfter:save(['/bin/launchctl','print','pid/101'],domain,6),rootAfter:save([probePath,'--identity','101'],JSON.stringify(root),8)};
    if(mutation==='root-exit'){const unavailable=raw([probePath,'--identity','101'],JSON.stringify({status:'unavailable',pid:101,errno:3,bytes:0}),base+offset);unavailable.exitCode=3;value.rootBefore=put(unavailable);}
    if(mutation==='blocked'){const valueRaw=JSON.parse(readFileSync(value.resources.path,'utf8'));valueRaw.observerCleanup.status='blocked';value.resources=put(valueRaw);}
    if(mutation==='generation'){const altered=structuredClone(runtime);altered.buildId='other';value.managedRuntimeBefore=value.managedRuntimeAfter=put(altered);}
    return value;
  };
  const before=snapshot(),after=snapshot(80),readback=raw([workerIdentity.executablePath,join(import.meta.dirname,'../scripts/broker-phase-e-resident-readback.mjs'),'/unused'],JSON.stringify({fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,reportNonce,rootPid:101,connectionsClosed:true,syntheticOnly:true,schemaVersion:18,openMode:'readonly-fileMustExist',expectedLedgerSeq:1,materializedSeq:1,alias:{node_id:'collector-node',alias_key:'collector:startup'}}),base+60);readback.finishedAtMs=base+70;readback.finishedAtMonotonicNs='170000000';
  const options={artifactRoot:c.root,probePath},binding={before,after,readback,rootIdentity,workerIdentity,fixtureRoot:c.root,reportNonce,idleReadyAtMs:base+100};
  const inputRef=put({expectedLedgerSeq:1,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,reportNonce,rootPid:101,databasePath:join(c.home,'.penguin/knowledge/knowledge.db')});readback.command[2]=inputRef.path;readback.executionCommand=['rtk','proxy',...readback.command];
  const request={type:'request',id:trigger.request.id,capabilityId:'knowledge.cli',input:{args:['status','--json']}},response={type:'response',id:trigger.request.id,ok:true,result:{repos:[]}},encode=value=>Buffer.from(JSON.stringify(value)+'\n').toString('base64');
  const frame={kind:'native-resident-warmup',reportNonce,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,rootIdentity,workerIdentity,sourceAssets:c.fixture.assetBindings,sourceModelManifest,executablePath:exe,requestId:trigger.request.id,controlSha256:control.configBinding.sha256,triggerSha256:trigger.binding.sha256,status:'pass',writeOutcome:'flushed',flushOutcome:'flushed',writtenBytes:Buffer.from(encode(request),'base64').length,attemptedRequestBytesBase64:encode(request),readOutcome:'matched',controllerOutcome:'completed',outputTruncated:false,requestBytesBase64:encode(request),responseBytesBase64:encode(response),originalStdoutLines:[{bytesBase64:encode(response),truncated:false}],clock:'native-process-instant-relative-nanoseconds',startedAtMs:base+20,finishedAtMs:base+30,startedAtMonotonicNs:'10000000',finishedAtMonotonicNs:'20000000'};
  writeFileSync(c.path,JSON.stringify(frame)+'\n');const nativeProducer=put(captureResidentReport(c.report)),controlRef=put({config:control.config,configBinding:control.configBinding,trigger}),launch=put({reportNonce,fixtureRoot:c.root,rootIdentity,reportFile:c.report,executable:checkedStartupFile(exe)});
  const exchange=put({transport:'resident-jsonl',reportNonce,rootPid:101,workerIdentity,startedAtMs:frame.startedAtMs,finishedAtMs:frame.finishedAtMs,request,response,nativeProducer,control:controlRef,launch,observedWorker:put(before),probe:checkedStartupFile(probePath)});
  const seed=put({...raw(['synthetic-seed'],JSON.stringify({nonce:c.fixture.nonce,connectionsClosed:true,ledgerSeq:1,materializedSeq:0}),base-10)});
  const warmup={schemaVersion:'phase-e-resident-warmup-v1',reportNonce,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,residentExchange:exchange,readback:put(readback),readbackInput:inputRef,readbackHelper:checkedStartupFile(join(import.meta.dirname,'../scripts/broker-phase-e-resident-readback.mjs')),seedObservation:seed,expectedLedgerSeq:1,replayedLedgerSeq:1,postReadbackInventory:put(after),idleReadyAtMs:base+100};
  const observations=[rootIdentity,workerIdentity].map(identity=>({identity})),run={reportNonce,processRootPid:101,samples:[{observations}],fullStartup:{fixtureRoot:c.root,completedObservedAtMs,idleReadyAtMs:base+100,warmup:{expectedLedgerSeq:1,evidence:put(warmup)}}};
  return {...c,app,base,probePath,binding,options,snapshot,put,warmup,run,managedRuntime};
}

test('post-readback lifetime guard accepts the complete matching original process window',t=>{
  const f=lifetimeFiles(t);assert.equal(typeof resident.verifyResidentReadbackLifetime,'function');
  const actual=resident.verifyResidentReadbackLifetime(f.binding,f.options);
  assert.equal(actual.status,'inventory-proved');assert.deepEqual(actual.pids,[101,301]);
  assert.equal(verifyM2Warmup(f.run,{artifactRoot:f.root}).warmupSettledBeforeResidentResponse,true,'positive traverses every original-native and readonly admission guard');
});

test('post-readback admission rejects absent, stale, after-idle and replaced original identities with successful original readback',async t=>{
  for(const change of ['missing','stale','after-idle','root-exit','root-reuse','worker-exit','worker-reuse','wrong-uid','unknown','shared','blocked','generation','idle-mismatch'])await t.test(change,t=>{
    const f=lifetimeFiles(t),warmup=structuredClone(f.warmup);
    if(change==='missing')delete warmup.postReadbackInventory;
    else if(change==='idle-mismatch')warmup.idleReadyAtMs++;
    else warmup.postReadbackInventory=f.put(f.snapshot(change==='stale'?40:change==='after-idle'?100:80,change));
    const run={...f.run,fullStartup:{...f.run.fullStartup,warmup:{expectedLedgerSeq:1,evidence:f.put(warmup)}}};
    assert.throws(()=>verifyM2Warmup(run,{artifactRoot:f.root}),/post-readback|readback lifetime|root identity|observation|resource|helper|inventory|generation|runtime|UID|uid|shared|connected/);
  });
});

test('asynchronous readback completion is followed by a fresh complete inventory and retains failed raw proof',async t=>{
  for(const change of ['valid','root-exit','worker-exit','worker-reuse'])await t.test(change,async t=>{
    const f=lifetimeFiles(t),events=[];let ended=false;
    const readbackPromise=new Promise(resolve=>setImmediate(()=>{ended=true;events.push('readback-completed');resolve({raw:f.binding.readback,reference:f.warmup.readback});}));
    let next;
    const observe=async command=>{
      assert.equal(ended,true,'SDK must not start during asynchronous readonly helper');events.push(command[1]);
      next??=f.snapshot(80,change);
      const refs=[next.rootBefore,next.domainBefore,next.resources,next.domainAfter,next.rootAfter];
      const ref=refs.find(ref=>!ref.used&&JSON.stringify(JSON.parse(readFileSync(ref.path,'utf8')).command)===JSON.stringify(command));assert.ok(ref);ref.used=true;
      return {raw:JSON.parse(readFileSync(ref.path,'utf8')),reference:ref};
    };
    const args={before:f.binding.before,rootIdentity:f.binding.rootIdentity,workerIdentity:f.binding.workerIdentity,fixtureRoot:f.root,reportNonce:f.binding.reportNonce,inventoryOptions:{rootPid:101,rootIdentity:f.binding.rootIdentity,bundlePath:f.app,artifactRoot:f.root,probePath:f.probePath,managedRuntime:f.managedRuntime,reportNonce:f.binding.reportNonce,observe}};
    assert.equal(typeof resident.collectResidentReadbackWindow,'function');
    if(change==='valid'){const actual=await resident.collectResidentReadbackWindow(readbackPromise,args);assert.equal(actual.sample.summary.status,'inventory-proved');assert.equal(events[0],'readback-completed');}
    else await assert.rejects(resident.collectResidentReadbackWindow(readbackPromise,args),error=>{
      assert.ok(error.readback.reference);assert.ok(error.sample.snapshotIdentity);assert.ok(error.sample.commandReferences.length>0);assert.equal(events[0],'readback-completed');return /post-readback|readback lifetime|root identity|observation|inventory/.test(String(error));
    });
  });
});


test('complete synthetic original-native admission reaches the successful readback boundary',t=>{
  const f=lifetimeFiles(t);assert.equal(verifyM2Warmup(f.run,{artifactRoot:f.root}).warmupSettledBeforeResidentResponse,true);
});

test('original root or resident exiting during asynchronous readback must reject admission',async t=>{
  for(const change of ['root-exit','worker-exit','worker-reuse'])await t.test(change,async t=>{
    const f=lifetimeFiles(t),warmup=structuredClone(f.warmup);
    await new Promise(resolve=>setImmediate(()=>{warmup.postReadbackInventory=f.put(f.snapshot(80,change));resolve();}));
    const run={...f.run,fullStartup:{...f.run.fullStartup,warmup:{expectedLedgerSeq:1,evidence:f.put(warmup)}}};
    assert.throws(()=>verifyM2Warmup(run,{artifactRoot:f.root}),/post-readback|readback lifetime|observation/);
  });
});

test('original replay admission rejects missing, fractional, negative or detached materialized sequence',t=>{
  const f=lifetimeFiles(t);
  for(const value of [undefined,NaN,0.5,-1,2]){const warmup=structuredClone(f.warmup);warmup.replayedLedgerSeq=value;
    assert.throws(()=>verifyM2Warmup({...f.run,fullStartup:{...f.run.fullStartup,warmup:{expectedLedgerSeq:1,evidence:f.put(warmup)}}},{artifactRoot:f.root}),/committed sequence/);}
  const warmup=structuredClone(f.warmup),raw=JSON.parse(readFileSync(warmup.readback.path,'utf8')),result=JSON.parse(raw.stdout);result.materializedSeq=1.5;raw.stdout=JSON.stringify(result);warmup.readback=f.put(raw);warmup.replayedLedgerSeq=1.5;
  assert.throws(()=>verifyM2Warmup({...f.run,fullStartup:{...f.run.fullStartup,warmup:{expectedLedgerSeq:1,evidence:f.put(warmup)}}},{artifactRoot:f.root}),/committed sequence/);
});

// Synthetic file/control tests: never native authentication proof.
test('deferred human handoff is explicit v2 and cannot relabel a legacy control',t=>{
  const c=controlledFiles(t,{startPolicy:'after-authenticated-workflow-request'});
  assert.equal(c.control.config.schemaVersion,'phase-e-resident-control-v2');
  assert.equal(c.control.config.startPolicy,'after-authenticated-workflow-request');
  assert.throws(()=>c.control.write(c.observation),/workflow/);
});
test('unknown warmup policy is rejected before creating a mailbox',t=>{
  assert.throws(()=>controlledFiles(t,{startPolicy:'wait-forever'}),/policy/);
});

function syntheticDeferred(t){
 const c=controlledFiles(t,{startPolicy:resident.DEFERRED_WARMUP_POLICY});
 const now=Date.now()-100,nonce='report-synthetic';
 const workflow={kind:'normal-workflow-prepared',reportNonce:nonce,result:{topicCount:1000,dispatch:'real-tauri',completedAtMs:now+50.25}};
 const waitBinding={evidence:{sha256:'2'.repeat(64)},preauthSamples:{head:'1'.repeat(64),count:1}};
 const trigger=c.control.write({...c.observation,workflowPrepared:workflow,humanWait:waitBinding});
 const common={schemaVersion:'phase-e-resident-handoff-v1',startPolicy:resident.DEFERRED_WARMUP_POLICY,reportNonce:nonce,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,controlSha256:c.control.configBinding.sha256,rootIdentity:c.rootIdentity};
 const waiting={...common,kind:'native-resident-awaiting-workflow',status:'waiting',waitingAtMs:now,waitingAtMonotonicNs:'0'};
 const arm={...common,kind:'native-resident-armed',status:'armed',triggerSha256:trigger.sha256,triggerBytesBase64:trigger.bytesBase64,armedAtMs:trigger.request.requestedAtMs,armedAtMonotonicNs:'100000000',bindingBudgetMs:30000};
 const frame={kind:'native-resident-warmup',reportNonce:nonce,status:'pass',handoff:waiting,armReceipt:arm,bindingFinishedAtMs:arm.armedAtMs+1,bindingFinishedAtMonotonicNs:'101000000',executableBinding:{freshContentRead:true,sha256:c.control.config.executable.sha256}};
 const frames=[{kind:'native-process-started',reportNonce:nonce},waiting,{kind:'ready',reportNonce:nonce},{kind:'normal-auth-required',reportNonce:nonce},workflow,arm,frame];
 const ns=BigInt(trigger.request.requestedAtMonotonicNs),run={readyAtMs:now+1,readyAtMonotonicNs:String(ns-99000000n),birthAnchor:{identity:c.rootIdentity,launchedAtMs:now-1},preauthSamples:waitBinding.preauthSamples,humanWait:{evidence:waitBinding.evidence}};
 const humanWait={schemaVersion:'phase-e-human-wait-v1',startPolicy:common.startPolicy,humanAssisted:true,status:'workflow-observed',cadenceMs:250,reportNonce:nonce,fixtureRoot:c.root,fixtureNonce:c.fixture.nonce,rootIdentity:c.rootIdentity,workflowPrepared:workflow,preauthSamples:run.preauthSamples,birthAnchor:run.birthAnchor,readyAtMs:run.readyAtMs,readyAtMonotonicNs:run.readyAtMonotonicNs,startedAtMs:now+2,finishedAtMs:now+80,startedAtMonotonicNs:String(ns-98000000n),finishedAtMonotonicNs:String(ns-20000000n)};
 return {c,frames,config:c.control.config,configSha256:c.control.configBinding.sha256,trigger,frame,run,humanWait};
}
function checkSyntheticDeferred(f){return resident.verifyDeferredWarmupHandoff({...f,snapshot:{bytesBase64:Buffer.from(f.frames.map(row=>JSON.stringify(row)).join('\n')+'\n').toString('base64')}});}
test('synthetic deferred admission binds original workflow request digest and wait/arm clocks',t=>{
 const f=syntheticDeferred(t);assert.equal(checkSyntheticDeferred(f).humanAssisted,true);
 assert.throws(()=>f.c.control.write({...f.c.observation,workflowPrepared:f.frames[4],humanWait:f.run.humanWait}),/one-shot/);
 t.diagnostic('Synthetic protocol content only. No genuine authentication or native App execution.');
});
test('deferred admission rejects relabel, manufactured/missing arm, reversed workflow, changed root/source/ready and omitted failures',async t=>{
 for(const attack of ['legacy','missing-arm','duplicate-arm','arm-before-workflow','wrong-root','wrong-nonce','wrong-source','wrong-request','no-fresh-hash','late-binding','clock-reset','changed-birth','changed-ready','missing-wait','failed-row','missing-auth','missing-preauth'])await t.test(attack,t=>{
  const f=syntheticDeferred(t);
  if(attack==='legacy')f.config.schemaVersion='phase-e-resident-control-v1';
  if(attack==='missing-arm')f.frames.splice(5,1);
  if(attack==='duplicate-arm')f.frames.push(f.frames[5]);
  if(attack==='arm-before-workflow')[f.frames[4],f.frames[5]]=[f.frames[5],f.frames[4]];
  if(attack==='wrong-root')f.frames[5].rootIdentity={...f.c.rootIdentity,pid:1};
  if(attack==='wrong-nonce')f.frames[5].reportNonce='other';
  if(attack==='wrong-source')f.frames[5].controlSha256='bad';
  if(attack==='wrong-request')f.frames[5].triggerSha256='bad';
  if(attack==='no-fresh-hash')f.frame.executableBinding.freshContentRead=false;
  if(attack==='late-binding')f.frame.bindingFinishedAtMs+=30001;
  if(attack==='clock-reset')f.frame.bindingFinishedAtMonotonicNs='1';
  if(attack==='changed-birth')f.run.birthAnchor={...f.run.birthAnchor,launchedAtMs:1};
  if(attack==='changed-ready')f.run.readyAtMs++;
  if(attack==='missing-wait')delete f.humanWait;
  if(attack==='failed-row')f.frames.push({kind:'error',status:'blocked',reportNonce:'report-synthetic'});
  if(attack==='missing-auth')f.frames.splice(3,1);
  if(attack==='missing-preauth')delete f.run.preauthSamples;
  assert.throws(()=>checkSyntheticDeferred(f),/resident original/);
 });
});
