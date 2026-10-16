import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, symlinkSync, realpathSync, utimesSync, statSync } from "node:fs";
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { checkedStartupFile } from '../scripts/broker-phase-e-full-startup.mjs';
import { observedNativeProcessHistory } from '../scripts/broker-phase-e-native-run.mjs';
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { collectOwnedXpcSnapshot, ownedObservationIdentity, recordOwnedObservation, redactOwnedLaunchctlEnvironments } from "../scripts/broker-phase-e-owned-sampler.mjs";
import * as ownedSampler from '../scripts/broker-phase-e-owned-sampler.mjs';

function root(t) {
  const path = mkdtempSync(join(tmpdir(), "penguin-phase-e-observer-test-"));
  t.after(() => rmSync(path, { recursive: true, force: true })); return path;
}

test('actual build environment capture forwards only bounded explicit values and rejects target overrides before spawning',async t=>{
  const artifactRoot=root(t),buildEnvironment={CARGO_TARGET_DIR:artifactRoot,CARGO_HOME:artifactRoot,RUSTUP_HOME:artifactRoot,CARGO_NET_OFFLINE:'true',CARGO_BUILD_JOBS:'1',CARGO_INCREMENTAL:'0',TAURI_ENV_TARGET_TRIPLE:'aarch64-apple-darwin'};
  const pending=recordOwnedObservation([process.execPath,'-e',"process.stdout.write(JSON.stringify({target:process.env.CARGO_TARGET_DIR,offline:process.env.CARGO_NET_OFFLINE,buildTarget:process.env.CARGO_BUILD_TARGET??null}))"],{artifactRoot,buildEnvironment});
  buildEnvironment.CARGO_TARGET_DIR='/changed-after-spawn';
  const actual=await pending;
  assert.equal(actual.raw.exitCode,0);assert.equal(actual.raw.observerProcessReaped,true);assert.equal(actual.raw.observerCleanup.status,'pass');
  assert.deepEqual(JSON.parse(actual.raw.stdout),{target:artifactRoot,offline:'true',buildTarget:null});
  assert.deepEqual(actual.raw.buildEnvironment,actual.raw.buildEnvironmentAfter);
  assert.equal(actual.raw.buildEnvironment.values.CARGO_TARGET_DIR,artifactRoot);
  const marker=join(artifactRoot,'must-not-spawn');
  for(const patch of [{CARGO_BUILD_TARGET:'aarch64-apple-darwin'},{NODE_OPTIONS:'--inspect'},{CARGO_NET_OFFLINE:'false'}]){
    await assert.rejects(recordOwnedObservation([process.execPath,'-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`],{artifactRoot,buildEnvironment:{...actual.raw.buildEnvironment.values,...patch}}),/environment/);
  }
  assert.equal(existsSync(marker),false);
  const target=join(artifactRoot,'owned-target');mkdirSync(target,{mode:0o700});
  const changed=await recordOwnedObservation([process.execPath,'-e',`require('node:fs').renameSync(${JSON.stringify(target)},${JSON.stringify(target+'-moved')})`],{artifactRoot,buildEnvironment:{CARGO_TARGET_DIR:target}});
  assert.equal(changed.raw.exitCode,0);assert.equal(changed.raw.observerProcessReaped,true);assert.equal(changed.raw.observerCleanup.status,'pass');
  assert.match(changed.raw.buildEnvironmentAfterError,/ENOENT/);
  assert.deepEqual(JSON.parse(readFileSync(changed.reference.path,'utf8')),changed.raw,'changed build directory still retains the actual child and cleanup evidence');
});

test("launchctl environment blocks are omitted before persistence while ownership fields remain intact", () => {
  const raw = "pid/101 = {\n\tcreator = penguin[101]\n\tenvironment = {\n\t\tTEST_TOKEN => owned-fixture-secret\n\t}\n\tservices = {\n\t\t201 - owned-service\n\t}\n}\n";
  const safe = redactOwnedLaunchctlEnvironments(raw);
  assert.ok(!safe.includes("owned-fixture-secret")); assert.ok(!safe.includes("TEST_TOKEN"));
  assert.ok(safe.includes("creator = penguin[101]")); assert.ok(safe.includes("201 - owned-service"));
  assert.ok(safe.endsWith("}\n")); assert.ok(safe.includes("<environment omitted>"));
});

test("the asynchronous observer preserves actual timeouts and bounded output rather than inventing successful observations", async t => {
  const artifactRoot = root(t);
  const timeout = await recordOwnedObservation([process.execPath, "-e", "setTimeout(()=>{},10000)"], { artifactRoot, timeoutMs: 25 });
  assert.equal(timeout.raw.timedOut, true); assert.notEqual(timeout.raw.signal, null);
  assert.equal(timeout.raw.observerCleanup?.status, "pass", "the entire independently owned observer process group must exit");
  assert.equal(timeout.raw.observerCleanup?.errno, 3);
  assert.ok(timeout.raw.finishedAtMs >= timeout.raw.startedAtMs);
  const tooLarge = await recordOwnedObservation([process.execPath, "-e", "process.stdout.write('x'.repeat(700000))"], { artifactRoot });
  assert.equal(tooLarge.raw.outputTruncated, true);
  assert.equal(tooLarge.raw.observerCleanup?.status, "pass");
  assert.ok(Buffer.byteLength(tooLarge.raw.stdout) <= 512 * 1024);
  for (const observed of [timeout, tooLarge]) {
    assert.deepEqual(JSON.parse(readFileSync(observed.reference.path, "utf8")), observed.raw);
  }
});

test('owned command clocks bound the first real stdout event independently of wall time', async t => {
  const artifactRoot = root(t);
  const observed = await recordOwnedObservation([process.execPath, '-e',
    "setTimeout(()=>process.stdout.write('owned-ready\\n'),20)"], { artifactRoot });
  assert.equal(observed.raw.exitCode, 0);
  assert.equal(observed.raw.stdout, 'owned-ready\n');
  assert.equal(observed.raw.monotonicClock, 'node-process-hrtime-nanoseconds');
  for (const key of ['startedAtMonotonicNs', 'firstStdoutAtMonotonicNs', 'finishedAtMonotonicNs']) {
    assert.match(observed.raw[key] ?? '', /^[1-9]\d*$/);
  }
  assert(BigInt(observed.raw.startedAtMonotonicNs) <= BigInt(observed.raw.firstStdoutAtMonotonicNs));
  assert(BigInt(observed.raw.firstStdoutAtMonotonicNs) <= BigInt(observed.raw.finishedAtMonotonicNs));
  assert(observed.raw.firstStdoutAtMs >= observed.raw.startedAtMs);
  assert(observed.raw.firstStdoutAtMs <= observed.raw.finishedAtMs);
  assert.deepEqual(JSON.parse(readFileSync(observed.reference.path, 'utf8')), observed.raw);
});

test('a silent completed command has no invented stdout readiness timestamp', async t => {
  const observed = await recordOwnedObservation([process.execPath, '-e', ''], { artifactRoot: root(t) });
  assert.equal(observed.raw.exitCode, 0);
  assert.equal(observed.raw.stdout, '');
  assert.equal(observed.raw.monotonicClock, 'node-process-hrtime-nanoseconds');
  assert.equal(observed.raw.firstStdoutAtMonotonicNs, null);
  assert.equal(observed.raw.firstStdoutAtMs, null);
});

test('cancelling an owned observation stops its actual descendant group and preserves cancellation rather than a timeout', async t => {
  const artifactRoot=root(t), marker=join(artifactRoot,'owned-observer-started.json');
  const controller=new AbortController();
  const pending=recordOwnedObservation([process.execPath,'-e',
    `const {spawn}=require('node:child_process');const fs=require('node:fs');
     const child=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:'ignore'});
     child.once('spawn',()=>fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:process.pid,child:child.pid}),{flag:'wx',mode:0o600}));
     setTimeout(()=>{},10000);`],{artifactRoot,timeoutMs:1500,signal:controller.signal});
  const deadline=Date.now()+1000;
  while(!existsSync(marker)&&Date.now()<deadline)await new Promise(done=>setTimeout(done,10));
  assert(existsSync(marker),'actual owned process must start before cancellation');
  controller.abort();
  const result=await pending;
  assert.equal(result.raw.observerAborted,true);
  assert.equal(result.raw.timedOut,false);
  assert.notEqual(result.raw.signal,null);
  assert.equal(result.raw.observerCleanup.status,'pass');
  assert.throws(()=>process.kill(-result.raw.observerProcessGroup,0),{code:'ESRCH'});
  assert.deepEqual(JSON.parse(readFileSync(result.reference.path,'utf8')),result.raw);
});

test('an already-cancelled observation never executes or invents observer-group exit proof',async t=>{
  const artifactRoot=root(t), marker=join(artifactRoot,'must-not-run');
  const controller=new AbortController();controller.abort();
  const result=await recordOwnedObservation([process.execPath,'-e',
    `require('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected execution')`],
    {artifactRoot,signal:controller.signal});
  assert.equal(existsSync(marker),false);
  assert.equal(result.raw.observerAborted,true);
  assert.equal(result.raw.observerNotStarted,true);
  assert.equal(result.raw.observerCleanup.status,'not-started');
  assert.equal(result.raw.firstStdoutAtMonotonicNs,null);
  assert.equal(result.raw.exitCode,null);
});

test('cancelling after a completed observation cannot mutate its original success evidence',async t=>{
  const artifactRoot=root(t),controller=new AbortController();
  const result=await recordOwnedObservation([process.execPath,'-e',"process.stdout.write('owned complete\\n')"],
    {artifactRoot,signal:controller.signal});
  const original=readFileSync(result.reference.path);controller.abort();
  assert.equal(result.raw.observerAborted,false);
  assert.equal(result.raw.exitCode,0);
  assert.equal(result.raw.stdout,'owned complete\n');
  assert.deepEqual(readFileSync(result.reference.path),original);
});

test('actual command capture freezes its native nonce/root binding before execution',async t=>{
  const artifactRoot=root(t),nativeRunBinding={reportNonce:'owned-native-binding',rootPid:process.pid};
  const pending=recordOwnedObservation([process.execPath,'-e',"setTimeout(()=>process.stdout.write('bound observation\\n'),20)"],{artifactRoot,nativeRunBinding});
  nativeRunBinding.reportNonce='changed-after-dispatch';
  const actual=await pending;
  assert.equal(actual.raw.exitCode,0);assert.equal(actual.raw.observerCleanup.status,'pass');
  assert.deepEqual(actual.raw.nativeRunBinding,{reportNonce:'owned-native-binding',rootPid:process.pid});
  assert.deepEqual(JSON.parse(readFileSync(actual.reference.path,'utf8')).nativeRunBinding,actual.raw.nativeRunBinding);
});

test('malformed native run bindings reject before executing their observation command',async t=>{
  const artifactRoot=root(t),marker=join(artifactRoot,'binding-must-not-run');
  for(const nativeRunBinding of [{reportNonce:'bad nonce',rootPid:process.pid},{reportNonce:'owned',rootPid:0},{reportNonce:'owned',rootPid:process.pid,extra:true}]){
    await assert.rejects(recordOwnedObservation([process.execPath,'-e',`require('node:fs').writeFileSync(${JSON.stringify(marker)},'unexpected')`],{artifactRoot,nativeRunBinding}),/binding|nonce/);
  }assert.equal(existsSync(marker),false);
});

test('accessor-backed native binding is cloned once before validating the actual captured values',async t=>{
  let reads=0;const nativeRunBinding={get reportNonce(){return ++reads<=2?'owned-accessor-binding':'bad nonce';},rootPid:process.pid};
  const actual=await recordOwnedObservation([process.execPath,'-e',"process.stdout.write('owned binding\\n')"],{artifactRoot:root(t),nativeRunBinding});
  assert.equal(actual.raw.exitCode,0);assert.equal(actual.raw.nativeRunBinding.reportNonce,'owned-accessor-binding');
  assert.equal(actual.raw.observerCleanup.status,'pass');assert.equal(reads,1,'validate the captured clone rather than repeatedly reading mutable caller fields');
});

test("a failed actual identity observation keeps the completed raw command and partial snapshot", { skip: process.platform !== "darwin" }, async t => {
  const artifactRoot = root(t); const probePath = join(artifactRoot, "probe");
  execFileSync("rtk", ["proxy", "xcrun", "clang", "-O2", resolve("scripts/broker-phase-e-public-process-probe.c"), "-o", probePath]);
  // Invalid PID is deliberately rejected by the actual compiled observer.
  const actual = await collectOwnedXpcSnapshot({ rootPid: 0, bundlePath: join(artifactRoot, "Owned.app"), probePath, artifactRoot });
  assert.equal(actual.summary.status, "blocked");
  assert.equal(actual.commandReferences.length, 1);
  const raw = JSON.parse(readFileSync(actual.commandReferences[0].path, "utf8"));
  assert.equal(raw.exitCode, 2); assert.deepEqual(raw.command, [probePath, "--identity", "0"]);
  assert.equal(JSON.parse(readFileSync(actual.snapshotIdentity.path, "utf8")).executionError, actual.summary.reason);
  assert.equal(readdirSync(artifactRoot).filter(path => path.startsWith("snapshot-")).length, 1);
});

test("a failed parallel service read waits for every owned observer and preserves both results", async t => {
  // Explicit unit observer; this does not produce native ownership evidence.
  const artifactRoot = root(t); const bundlePath = join(artifactRoot, "Owned.app");
  const probePath = join(artifactRoot, "probe");
  const labels = ["com.apple.WebKit.WebContent.242DA175-A9E9-4CD6-84B3-083715468ABA", "com.apple.WebKit.GPU.242DA175-A9E9-4CD6-84B3-083715468ABB"];
  const identity = { status: "pass", api: "proc_pidinfo:PROC_PIDTBSDINFO", pid: 101, parentPid: 1,
    uid: process.getuid(), startSeconds: 1791643321, startMicroseconds: 1, executablePath: `${bundlePath}/Contents/MacOS/penguin` };
  let serial = 0; let active = 0; let maximumActive = 0;
  const observe = async command => {
    const service = command[0] === "/bin/launchctl" && command[2].includes("/com.apple.");
    if (service) { active++; maximumActive = Math.max(maximumActive, active); }
    await new Promise(resolveWait => setTimeout(resolveWait, service ? (command[2].includes("WebContent") ? 5 : 50) : 1));
    if (service) active--;
    const raw = { command, exitCode: command[2]?.includes("WebContent") ? 4 : 0, timedOut: false,
      outputTruncated: false, observerCleanup: { status: "pass" }, stdout: command[0] === probePath ? JSON.stringify(identity) :
        `pid/101 = {\n\ttype = pid\n\thandle = 101\n\toriginator = ${bundlePath}\n\tcreator = penguin[101]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = 12972177\n\tservice count = 2\n\tactive service count = 2\n\tservices = {\n\t\t 201 - ${labels[0]}\n\t\t 202 - ${labels[1]}\n\t}\n}\n` };
    const path = join(artifactRoot, `unit-${serial++}.json`); writeFileSync(path,JSON.stringify(raw),{flag:"wx",mode:0o600});
    return { raw, reference: ownedObservationIdentity(path) };
  };
  const result = await collectOwnedXpcSnapshot({rootPid:101,bundlePath,probePath,artifactRoot,observe});
  assert.equal(result.summary.status,"blocked");
  assert.equal(maximumActive,2,"independent services must be observed concurrently");
  assert.equal(active,0,"no observer may remain after the failed snapshot returns");
  assert.equal(result.commandReferences.length,4);
  const raw = result.commandReferences.map(ref=>JSON.parse(readFileSync(ref.path,"utf8")));
  assert.ok(raw.some(item=>item.exitCode===4));
  assert.ok(raw.some(item=>item.command[2]?.endsWith(labels[1]) && item.exitCode===0));
  assert.ok(!raw.some(item=>item.command.includes("--owned-resources")));
});

function inventoryObserverFixture(t,change='valid'){
  const artifactRoot=root(t),bundlePath=join(artifactRoot,'Owned.app'),probePath=join(artifactRoot,'probe');
  const label='com.apple.WebKit.GPU.242DA175-A9E9-4CD6-84B3-083715468ABB';
  const program='/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU';
  const identity={status:'pass',api:'proc_pidinfo:PROC_PIDTBSDINFO',pid:101,parentPid:1,uid:process.getuid(),
    startSeconds:1791643321,startMicroseconds:1,executablePath:`${bundlePath}/Contents/MacOS/penguin`};
  const gpu={...identity,pid:201,executablePath:program};let serial=0,domainReads=0;
  const domain=`pid/101 = {\n\ttype = pid\n\thandle = 101\n\toriginator = ${bundlePath}\n\tcreator = penguin[101]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = 12972177\n\tservice count = 1\n\tactive service count = 1\n\tservices = {\n\t\t 201 - ${label}\n\t}\n}\n`;
  const service=`pid/101/${label} = {\n\toriginal = com.apple.WebKit.GPU\n\ttype = XPCService\n\tstate = running\n\tprogram = ${program}\n\tdomain = pid/101 [penguin]\n\tpid = 201\n\tproperties = xpc bundle | is copy\n}\n`;
  const inventoryRows=[identity,gpu].map(({pid,parentPid,uid,startSeconds,startMicroseconds})=>({pid,parentPid,uid,startSeconds,startMicroseconds}));
  const resources={schemaVersion:'phase-e-public-resources-v1',status:'pass',timebase:{numerator:125,denominator:3},
    startedAtTicks:'1000',finishedAtTicks:'1100',inventory:{api:'proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO',
      seeds:[101,201],before:inventoryRows,after:structuredClone(inventoryRows)},
    processes:[identity,gpu].map(id=>({identityBefore:id,identityAfter:structuredClone(id),task:{api:'proc_pidinfo:PROC_PIDTASKINFO',
      rssBytes:'1048576',userTicks:'10',systemTicks:'0',sampledAtTicks:'1050'}}))};
  const observe=async (command,options={})=>{
    const startedAtMs=Date.now(),startedAtMonotonicNs=String(process.hrtime.bigint());let stdout,exitCode=0;
    if(command[0]===probePath)stdout=JSON.stringify(command[1]==='--identity'?identity:resources);
    else if(command[2]==='pid/101'){
      domainReads++;stdout=domain;
      if(change==='unknown')stdout=stdout.replace('com.apple.WebKit.GPU.','com.apple.UnknownHelper.');
      if(change==='domain-race'&&domainReads===2)stdout=stdout.replace('uniqueid = 12972177','uniqueid = 12972178');
    }else{stdout=service;if(change==='service-failed')exitCode=4;}
    const finishedAtMs=Date.now();
    const raw={command,executionCommand:['rtk','proxy',...command],stdout,stderr:'',exitCode,signal:null,
      timedOut:false,observerAborted:false,outputTruncated:false,startedAtMs,finishedAtMs,
      monotonicClock:'node-process-hrtime-nanoseconds',startedAtMonotonicNs,finishedAtMonotonicNs:String(process.hrtime.bigint()),
      observerProcessGroup:42,observerCleanup:{status:'pass',api:'kill:signal-zero-owned-process-group',pgid:42,errno:3,
        attempts:[{atMs:finishedAtMs,result:'ESRCH',errno:3}]}};
    if(options.nativeRunBinding)raw.nativeRunBinding=structuredClone(options.nativeRunBinding);
    const path=join(artifactRoot,`synthetic-inventory-command-${serial++}.json`);writeFileSync(path,JSON.stringify(raw),{flag:'wx',mode:0o600});
    return{raw,reference:ownedObservationIdentity(path)};
  };
  return{artifactRoot,bundlePath,probePath,rootPid:101,observe,resources};
}

function managedInventoryFixture(t){
  const f=inventoryObserverFixture(t),fixturePath=join(f.artifactRoot,'fixture');mkdirSync(fixturePath,{mode:0o700});
  const fixtureRoot=realpathSync(fixturePath),generation=join(fixtureRoot,'home/.penguin/runtimes/build-1');
  mkdirSync(generation,{recursive:true,mode:0o700});symlinkSync('build-1',join(generation,'../current'));
  const source=join(f.bundlePath,'Contents/Resources/_up_/packages/knowledge-cli/bundle/node'),node=join(generation,'node');
  mkdirSync(join(source,'..'),{recursive:true,mode:0o700});
  const bytes=Buffer.from('synthetic node for bracket regression');for(const path of [source,node])writeFileSync(path,bytes,{mode:0o700});
  let hash=0xcbf29ce484222325n;for(const byte of Buffer.concat([Buffer.from('node'),bytes]))hash=BigInt.asUintN(64,(hash^BigInt(byte))*0x100000001b3n);
  const ready=join(generation,'.ready');writeFileSync(ready,'build-1',{mode:0o600});
  writeFileSync(join(generation,'manifest.json'),JSON.stringify({buildId:'build-1',nodePath:'node',ready:true,fileHashes:{node:hash.toString(16).padStart(16,'0')}}),{mode:0o600});
  for(const pid of [301,302]){
    const identity={...f.resources.processes[0].identityBefore,pid,parentPid:101,executablePath:node};
    f.resources.processes.push({identityBefore:identity,identityAfter:structuredClone(identity),task:structuredClone(f.resources.processes[0].task)});
    const {parentPid,uid,startSeconds,startMicroseconds}=identity;
    for(const key of ['before','after'])f.resources.inventory[key].push({pid,parentPid,uid,startSeconds,startMicroseconds});
  }
  return {...f,reportNonce:'managed-bracket-regression',managedRuntime:{fixtureRoot,sourceNode:checkedStartupFile(source)},ready,node};
}

test('cold full verification precedes root bracket and retains both captures plus both helper recomputations',async t=>{
  const f=managedInventoryFixture(t),originalOpen=fs.openSync;let readyOpens=0,atRoot;
  fs.openSync=(path,...args)=>{if(path===f.ready)readyOpens++;return originalOpen(path,...args);};syncBuiltinESMExports();
  t.after(()=>{fs.openSync=originalOpen;syncBuiltinESMExports();});
  const observe=async(command,options)=>{if(atRoot===undefined&&command[1]==='--identity')atRoot=readyOpens;return f.observe(command,options);};
  const actual=await ownedSampler.collectOwnedXpcInventorySnapshot({...f,observe});
  assert.equal(actual.summary.status,'inventory-proved');assert.equal(atRoot,2,'one full verification must finish before rootBefore');
  assert.equal(readyOpens,10,'five actual complete runtime checks: cold preparation and unchanged original four');
  const timings=actual.snapshot.managedRuntimeTimings;assert.equal(timings.length,5);
  assert.deepEqual(timings.map(row=>row.stage),['cold-preparation','managedRuntimeBefore','managedRuntimeAfter','managed-helper-301','managed-helper-302']);
  const rootBefore=JSON.parse(readFileSync(actual.snapshot.rootBefore.path,'utf8'));
  assert.ok(BigInt(timings[0].finishedAtMonotonicNs)<=BigInt(rootBefore.startedAtMonotonicNs));
  for(const row of timings)assert.ok(BigInt(row.finishedAtMonotonicNs)>=BigInt(row.startedAtMonotonicNs));
  assert.equal(timings[0].readyIdleOrRssEvidence,false);
});

test('cold preparation uses the original monotonic deadline and never opens a late SDK bracket',async t=>{
  const f=managedInventoryFixture(t),originalOpen=fs.openSync;let calls=0;
  fs.openSync=(path,...args)=>{if(path===f.ready)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,20);return originalOpen(path,...args);};syncBuiltinESMExports();
  t.after(()=>{fs.openSync=originalOpen;syncBuiltinESMExports();});
  const deadlineAtMonotonicNs=String(process.hrtime.bigint()+10_000_000n);
  const actual=await ownedSampler.collectOwnedXpcInventorySnapshot({...f,deadlineAtMonotonicNs,observe:async(...args)=>{calls++;return f.observe(...args);}});
  assert.equal(actual.summary.status,'blocked');assert.equal(calls,0);assert.match(actual.summary.reason,/deadline|preparation/);
  assert.equal(actual.snapshot.managedRuntimeTimings[0].status,'blocked');assert.equal(actual.summary.rssBytes,undefined);
});

test('a post-preparation same-size content mutation with restored mtime invalidates exact cached runtime',async t=>{
  const f=managedInventoryFixture(t),old=statSync(f.node);let mutated=false;
  const actual=await ownedSampler.collectOwnedXpcInventorySnapshot({...f,observe:async(command,options)=>{
    if(!mutated){mutated=true;const bytes=readFileSync(f.node);bytes[0]^=1;writeFileSync(f.node,bytes);utimesSync(f.node,old.atime,old.mtime);}
    return f.observe(command,options);
  }});
  assert.equal(actual.summary.status,'blocked');assert.ok(actual.snapshot.managedRuntimeFailure);assert.equal(actual.summary.cleanupOnlyOwnership,undefined);
});

test('late span rejection preserves only fully verified exact cleanup identities and remains blocked',async t=>{
  const f=managedInventoryFixture(t),actual=await ownedSampler.collectOwnedXpcInventorySnapshot({...f,maximumSpanMs:0.000001});
  assert.equal(actual.summary.status,'blocked');assert.match(actual.summary.reason,/span/);
  assert.equal(actual.summary.observations,undefined);assert.equal(actual.summary.rssBytes,undefined);assert.equal(actual.summary.rssMiB,undefined);
  const proof=actual.summary.cleanupOnlyOwnership;assert.equal(proof.status,'identity-proved-for-cleanup-only');
  assert.deepEqual(proof.identities.map(row=>row.pid),[101,201,301,302]);assert.equal(proof.completeInventoryObserved,false);
  assert.deepEqual(actual.snapshot.cleanupOnlyOwnership,proof);
  const history=observedNativeProcessHistory([actual.summary]);assert.deepEqual(history.identities,proof.identities);assert.equal(history.completeInventoryObserved,false);
  const forged=observedNativeProcessHistory([{status:'blocked',cleanupOnlyOwnership:structuredClone(proof)}]);
  assert.deepEqual(forged.identities,[],'unvalidated or serialized caller fields never grant live cleanup ownership');
  const otherRoot={...proof.rootIdentity,pid:999};
  assert.deepEqual(observedNativeProcessHistory([actual.summary],otherRoot).identities,[otherRoot],'a proof from another creator root cannot supply cleanup identities');
  assert.deepEqual(observedNativeProcessHistory([{...actual.summary,reportNonce:'another-run'}]).identities,[],'a proof from another nonce cannot supply cleanup identities');
  const unknown=await ownedSampler.collectOwnedXpcInventorySnapshot(inventoryObserverFixture(t,'unknown'));
  assert.equal(unknown.summary.cleanupOnlyOwnership,undefined);
});

test('inventory collector completes every command before returning unclassified GPU/resource evidence',async t=>{
  assert.equal(typeof ownedSampler.collectOwnedXpcInventorySnapshot,'function');
  const f=inventoryObserverFixture(t);
  const actual=await ownedSampler.collectOwnedXpcInventorySnapshot(f);
  assert.equal(actual.summary.status,'inventory-proved');assert.equal(actual.summary.phase,'unclassified');
  assert.equal(actual.summary.processOwnershipPass,false);assert.equal(actual.summary.formalM2Pass,false);
  assert.equal(actual.summary.rssMiB,2);assert.equal(actual.summary.cpuPercent,null);
  assert.equal(actual.commandReferences.length,6);
  for(const key of ['rootBefore','domainBefore','resources','domainAfter','rootAfter'])assert.ok(actual.snapshot[key]);
  assert.deepEqual(JSON.parse(readFileSync(actual.snapshotIdentity.path,'utf8')),actual.snapshot);
  const strict=await collectOwnedXpcSnapshot(inventoryObserverFixture(t));
  assert.equal(strict.summary.status,'blocked');assert.equal(strict.commandReferences.length,2);
});

test('native inventory collection binds its nonce and root in every retained raw command',async t=>{
  const f=inventoryObserverFixture(t),reportNonce='owned-collector-native-run';
  const actual=await ownedSampler.collectOwnedXpcInventorySnapshot({...f,reportNonce});
  assert.equal(actual.summary.status,'inventory-proved');assert.equal(actual.summary.reportNonce,reportNonce);
  assert.equal(actual.snapshot.reportNonce,reportNonce);assert.equal(actual.commandReferences.length,6);
  for(const ref of actual.commandReferences)assert.deepEqual(JSON.parse(readFileSync(ref.path,'utf8')).nativeRunBinding,{reportNonce,rootPid:101});
});

test('inventory collector preserves complete raced packets and partial unknown/failure packets without passing',async t=>{
  assert.equal(typeof ownedSampler.collectOwnedXpcInventorySnapshot,'function');
  for(const [change,count] of [['domain-race',6],['unknown',2],['service-failed',3]])await t.test(change,async child=>{
    const actual=await ownedSampler.collectOwnedXpcInventorySnapshot(inventoryObserverFixture(child,change));
    assert.equal(actual.summary.status,'blocked');assert.equal(actual.commandReferences.length,count);
    const retained=JSON.parse(readFileSync(actual.snapshotIdentity.path,'utf8'));
    assert.equal(retained.executionError,actual.summary.reason);
    for(const ref of actual.commandReferences)assert.ok(readFileSync(ref.path).length>0);
    if(change==='domain-race')assert.ok(retained.resources&&retained.domainAfter&&retained.rootAfter);
    else assert.equal(retained.resources,undefined);
  });
});
