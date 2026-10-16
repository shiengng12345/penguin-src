import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync,lstatSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as admission from '../scripts/broker-phase-e-m2-admission.mjs';
import {checkedStartupFile} from '../scripts/broker-phase-e-full-startup.mjs';
const reference=(path,bytes)=>({path,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')});
test('native output binds the actual target bundle and accepts unchanged cached bytes, rejecting a detached existing App',t=>{
  const root=mkdtempSync(join(tmpdir(),'m2-native-output-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const make=name=>{const bundlePath=join(root,name),executablePath=join(bundlePath,'Contents/MacOS/penguin'),infoPlistPath=join(bundlePath,'Contents/Info.plist');mkdirSync(join(bundlePath,'Contents/MacOS'),{recursive:true,mode:0o700});writeFileSync(executablePath,'synthetic never executed',{mode:0o700});writeFileSync(infoPlistPath,'<plist><dict><key>CFBundleExecutable</key><string>penguin</string></dict></plist>',{mode:0o600});return {bundlePath,executablePath,infoPlistPath};};
  const target=make('target/release/bundle/macos/Expected.app'),stale=make('detached/Old.app'),inputs={kind:'native-release-build',nativeOutput:target};
  const options=where=>{const artifact=checkedStartupFile(where.executablePath),infoPlist=checkedStartupFile(where.infoPlistPath);return {artifact,launchBundle:{path:where.bundlePath,executable:artifact,infoPlist},outputs:[artifact,infoPlist]};};
  assert.throws(()=>admission.verifyM2BuildOutputs(inputs,options(stale)),/target|destination|produced bundle/);
  const before=options(target),mtime=lstatSync(target.executablePath).mtimeMs;
  admission.verifyM2BuildOutputs(inputs,before);admission.verifyM2BuildOutputs(inputs,options(target));
  assert.deepEqual(options(target),before);assert.equal(lstatSync(target.executablePath).mtimeMs,mtime);
  const terminal=where=>({stdout:'',stderr:`    Built application at: ${join(where.bundlePath,'../../..','penguin')}\n    Finished 1 bundle at:\n        ${where.bundlePath}\n`});
  admission.verifyM2NativeOutputObservation(target,terminal(target));
  assert.throws(()=>admission.verifyM2NativeOutputObservation(target,terminal(stale)),/destination/);
  assert.throws(()=>admission.verifyM2NativeOutputObservation(target,{stdout:'caller says pass',stderr:''}),/destination/);
});
test('M2 command content requires successful reaped command, exact raw hash and candidate binding',t=>{
  assert.equal(typeof admission.verifyM2CommandReceipt,'function');
  const root=mkdtempSync(join(tmpdir(),'penguin-m2-content-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const raw='owned synthetic command output\n',path=join(root,'raw.log');writeFileSync(path,raw,{mode:0o600});
  const receipt={command:['rtk','proxy','node','--test','synthetic.test.mjs'],startedAtUtc:'2026-10-10T00:00:00.000Z',endedAtUtc:'2026-10-10T00:00:01.000Z',elapsedSeconds:1,exitCode:0,ownedSupervisorPid:123,ownedSupervisorReaped:true,log:path,logSha256:reference(path,raw).sha256};
  const receiptPath=join(root,'receipt.json'),bytes=JSON.stringify(receipt);writeFileSync(receiptPath,bytes,{mode:0o600});
  const binding={receipt:reference(receiptPath,bytes),raw:reference(path,raw),sourceInventorySha256:'a'.repeat(64)};
  assert.throws(()=>admission.verifyM2CommandReceipt(binding,{artifactRoot:root,sourceInventorySha256:'a'.repeat(64)}),/execution|source|input/,'legacy success receipt has no execution-time source/config proof');
  assert.throws(()=>admission.verifyM2CommandReceipt({...binding,sourceInventorySha256:'b'.repeat(64)},{artifactRoot:root,sourceInventorySha256:'b'.repeat(64)}),/execution|source|input/,'outer relabel cannot change actual executed source');
  assert.throws(()=>admission.verifyM2CommandReceipt(binding,{artifactRoot:root,sourceInventorySha256:'b'.repeat(64)}),/candidate|source/);
  for(const patch of [{exitCode:1},{ownedSupervisorReaped:false},{command:['node','--test']},{logSha256:'b'.repeat(64)},{elapsedSeconds:-1}]){
    const changed=JSON.stringify({...receipt,...patch});writeFileSync(receiptPath,changed);
    assert.throws(()=>admission.verifyM2CommandReceipt({...binding,receipt:reference(receiptPath,changed)},{artifactRoot:root,sourceInventorySha256:'a'.repeat(64)}));
  }
});
test('formal M2 admission rejects missing and caller-asserted pass data before any App launch',()=>{
  assert.equal(typeof admission.admitNativeM2Freeze,'function');
  for(const input of [undefined,{}, {status:'pass'}, {schemaVersion:'phase-e-m2-freeze-v1',status:'pass',formalM2Pass:true}])assert.throws(()=>admission.admitNativeM2Freeze(input,{sourceRoot:process.cwd(),artifactRoot:process.cwd()}),/M2|freeze|bound|private|reference/);
});
test('existing normal Tauri default-Release route binds actual private config and frontend inputs without an extra Cargo build',t=>{
  const files=['src-tauri/Cargo.toml','src-tauri/Cargo.lock','src-tauri/build.rs','src-tauri/tauri.conf.json','vite.config.ts','index.html','package.json','pnpm-lock.yaml'].map(path=>({path,bytes:1,sha256:'a'.repeat(64)}));
  const base=join(process.cwd(),'.superpowers/sdd/2026-09-20-penguin-pulsar-panel-phaseE/evidence/m2-collector-20261010-3dd57145f3d2');
  const command=['rtk','proxy','pnpm','exec','tauri','build','--no-sign','--bundles','app','--features','owned-fixture-db,phase-e-native-harness,tauri/custom-protocol','--config',join(base,'full-app-package-r7-build-config.json')];
  const inputs=admission.parseM2ExecutionInputs(command,{sourceRoot:process.cwd(),source:{files}});
  assert.equal(inputs.kind,'native-release-build');assert.equal(inputs.buildDriver,'tauri');assert.ok(inputs.externalInputs.some(f=>f.path.endsWith('full-app-package-r7-build-config.json')));assert.ok(inputs.frontendAssets.length>0);
  const cache=mkdtempSync(join(tmpdir(),'m2-build-env-'));t.after(()=>rmSync(cache,{recursive:true,force:true}));
  const buildEnvironment={CARGO_TARGET_DIR:cache,CARGO_HOME:cache,RUSTUP_HOME:cache,CARGO_NET_OFFLINE:'true',TAURI_ENV_TARGET_TRIPLE:'aarch64-apple-darwin'};
  const nativeOutput=admission.deriveM2NativeOutput(inputs,{sourceRoot:process.cwd(),buildEnvironment});
  assert.equal(nativeOutput.bundlePath,join(cache,'release/bundle/macos/Penguin Phase E Full App Clipboard R1.app'));
  assert.equal(nativeOutput.executablePath,join(nativeOutput.bundlePath,'Contents/MacOS/penguin'));
  for(const patch of [{CARGO_BUILD_TARGET:'aarch64-apple-darwin'},{CARGO_TARGET_DIR:undefined},{NODE_OPTIONS:'--inspect'}])assert.throws(()=>admission.deriveM2NativeOutput(inputs,{sourceRoot:process.cwd(),buildEnvironment:{...buildEnvironment,...patch}}),/environment/);
  for(const extra of ['--debug','--profile','--config'])assert.throws(()=>admission.parseM2ExecutionInputs([...command,extra],{sourceRoot:process.cwd(),source:{files}}),/M2/);
  const frontend=admission.parseM2ExecutionInputs(['rtk','proxy','node',join(base,'build-full-app-package-r7-frontend.mjs')],{sourceRoot:process.cwd(),source:{files}});
  assert.equal(frontend.kind,'frontend-build');assert.equal(frontend.frontendRoot,inputs.frontendRoot);
  assert.throws(()=>admission.verifyM2BuildOutputs({kind:'native-release-build'},{outputs:[],artifact:{path:'/detached/App.app/Contents/MacOS/app'},launchBundle:{infoPlist:{path:'/detached/App.app/Contents/Info.plist'}}}),/M2/);
});
test('actual managed M2 execution captures current source/config before and after a real reaped Node check',async t=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-m2-execution-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={sourceRoot:process.cwd(),artifactRoot:root},sourceInventory=admission.captureM2SourceFreeze(options),source=admission.verifyM2SourceFreeze(sourceInventory,options);
  const binding=await admission.recordM2Execution({...options,sourceInventory,command:['rtk','proxy',process.execPath,'--check','scripts/broker-phase-e-m2-admission.mjs']});
  const verify={...options,source,sourceInventorySha256:sourceInventory.sha256};
  const actual=admission.verifyM2CommandReceipt(binding,verify);assert.equal(actual.exitCode,0);assert.equal(actual.execution.inputs.kind,'regression');
  const pool=admission.m2PoolConfiguration(options.source?options:{...options,source});assert.equal(pool.capacity,2);assert.equal(pool.initialWorkers,0);
  const old=JSON.parse(readFileSync(binding.receipt.path,'utf8'));
  for(const patch of [{execution:{...old.execution,sourceInventory:{...sourceInventory,sha256:'b'.repeat(64)}}},{execution:{...old.execution,after:{...old.execution.after,files:[]}}},{command:['rtk','proxy','node','--test','different.mjs']},{execution:{...old.execution,inputs:{...old.execution.inputs,kind:'native-release-build'}}}]){
    const path=join(root,'changed-'+Math.random()+'.json'),bytes=JSON.stringify({...old,...patch});writeFileSync(path,bytes,{mode:0o600});
    assert.throws(()=>admission.verifyM2CommandReceipt({...binding,receipt:reference(path,bytes)},verify),/M2/);
  }
  assert.throws(()=>admission.parseM2ExecutionInputs(['rtk','proxy','node','-e','console.log("cargo build --release")'],{sourceRoot:process.cwd(),source}),/argv/);
  assert.throws(()=>admission.parseM2ExecutionInputs(['rtk','proxy','cargo','build','--release','--manifest-path','package.json'],{sourceRoot:process.cwd(),source}),/manifest/);
  const failure=await admission.recordM2Execution({...options,sourceInventory,command:['rtk','proxy',process.execPath,'--check','README.md']});
  const failedReceipt=JSON.parse(readFileSync(failure.receipt.path,'utf8'));assert.notEqual(failedReceipt.exitCode,0);assert.equal(failedReceipt.ownedSupervisorReaped,true);
  assert.throws(()=>admission.verifyM2CommandReceipt(failure,verify),/failed/);
});
test('M2 source content rechecks complete current Git paths, dirty diff and ignored generated/native assets',t=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-m2-source-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options={sourceRoot:process.cwd(),artifactRoot:root};
  const frozen=admission.captureM2SourceFreeze(options),source=admission.verifyM2SourceFreeze(frozen,options);
  assert.ok(source.files.some(file=>file.path.startsWith('.nse/')));
  assert.ok(source.generatedFiles.some(file=>file.path==='packages/knowledge-cli/bundle/node'));
  for(const changed of [{...source,files:source.files.slice(1)},{...source,gitHead:'0'.repeat(40)},{...source,generatedFiles:source.generatedFiles.slice(1)}]){
    const path=join(root,'altered-'+Math.random()+'.json'),bytes=JSON.stringify(changed);writeFileSync(path,bytes,{mode:0o600});
    assert.throws(()=>admission.verifyM2SourceFreeze(reference(path,bytes),options),/M2/);
  }
  writeFileSync(source.dirtyDiff.path,readFileSync(source.dirtyDiff.path,'utf8')+'changed diff');
  assert.throws(()=>admission.verifyM2SourceFreeze(frozen,options),/hash|byte|bound|identity/);
});
test('M2 resident readiness derives from bound successful exchange and readonly replay content, not warmup booleans',t=>{
  const root=mkdtempSync(join(tmpdir(),'penguin-m2-warmup-'));t.after(()=>rmSync(root,{recursive:true,force:true}));let n=0;
  const put=value=>{const path=join(root,`proof-${n++}.json`),bytes=JSON.stringify(value);writeFileSync(path,bytes,{mode:0o600});return reference(path,bytes);};
  const workerIdentity={pid:456,uid:process.getuid(),startSeconds:1,startMicroseconds:2,executablePath:join(root,'home/.penguin/runtimes/build/node')};
  const exchange={transport:'resident-jsonl',reportNonce:'synthetic-1',rootPid:123,workerIdentity,startedAtMs:20,finishedAtMs:30,request:{type:'request',id:'1',capabilityId:'knowledge.cli',input:{args:['stats']}},response:{type:'response',id:'1',ok:true,result:{synthetic:true}}};
  const readback={fixtureRoot:root,reportNonce:'synthetic-1',openMode:'readonly-fileMustExist',expectedLedgerSeq:2,materializedSeq:2,alias:{node_id:'collector-node',alias_key:'collector:startup'}};
  const raw={exitCode:0,timedOut:false,outputTruncated:false,observerCleanup:{status:'pass'},nativeRunBinding:{reportNonce:'synthetic-1',rootPid:123},startedAtMs:31,finishedAtMs:40,stdout:JSON.stringify(readback)};
  const warmup={schemaVersion:'phase-e-resident-warmup-v1',reportNonce:'synthetic-1',fixtureRoot:root,residentExchange:put(exchange),readback:put(raw)};
  const run={reportNonce:'synthetic-1',processRootPid:123,samples:[{observations:[{identity:workerIdentity}]}],fullStartup:{fixtureRoot:root,completedObservedAtMs:10,idleReadyAtMs:50,warmup:{expectedLedgerSeq:2,evidence:put(warmup)}}};
  assert.throws(()=>admission.verifyM2Warmup(run,{artifactRoot:root}),/original native producer/,'hand-authored successful summaries do not prove original native exchange');
  for(const changed of [{graphWarmupCompleted:true},{...warmup,residentExchange:put({...exchange,response:{...exchange.response,ok:false}})},{...warmup,readback:put({...raw,stdout:JSON.stringify({...readback,materializedSeq:1})})}]){
    assert.throws(()=>admission.verifyM2Warmup({...run,fullStartup:{...run.fullStartup,warmup:{expectedLedgerSeq:2,evidence:put(changed)}}},{artifactRoot:root}),/M2/);
  }
});
