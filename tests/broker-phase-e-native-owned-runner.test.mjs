import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import * as runner from "../scripts/broker-phase-e-native-run.mjs";

test('IPC archives preserve complete original bytes and reject symlinks, hardlinks, public modes and oversized reports', t => {
  const root = mkdtempSync(join(tmpdir(), 'penguin-ipc-archive-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const report = join(root, 'report.jsonl');
  const original = '{"kind":"ready","reportNonce":"foreign"}\n{"incomplete":';
  writeFileSync(report, original, { mode: 0o600 });
  const archive = runner.preserveOwnedNativeReport(report, { artifactRoot: root, reportNonce: 'owned-run' });
  assert.equal(readFileSync(archive.path, 'utf8'), original, 'archiving must not filter a foreign nonce or partial line');
  assert.equal(lstatSync(archive.path).mode & 0o777, 0o600);
  assert.throws(() => runner.preserveOwnedNativeReport(report, { artifactRoot: root, reportNonce: 'owned-run' }), /EEXIST/);
  const symlink = join(root, 'symlink'); symlinkSync(report, symlink);
  assert.throws(() => runner.preserveOwnedNativeReport(symlink, { artifactRoot: root, reportNonce: 'symlink' }), /owned.*file/i);
  const hardlink = join(root, 'hardlink'); linkSync(report, hardlink);
  assert.throws(() => runner.preserveOwnedNativeReport(report, { artifactRoot: root, reportNonce: 'hardlink' }), /single-link/i);
  rmSync(hardlink); chmodSync(report, 0o644);
  assert.throws(() => runner.preserveOwnedNativeReport(report, { artifactRoot: root, reportNonce: 'public-mode' }), /mode-600/i);
  chmodSync(report, 0o600); writeFileSync(report, Buffer.alloc(8 * 1024 * 1024 + 1));
  assert.throws(() => runner.preserveOwnedNativeReport(report, { artifactRoot: root, reportNonce: 'oversized' }), /bounded/i);
});

test('formal cold batches cannot launch before the M2 candidate freeze is closed', { skip: process.platform !== 'darwin' }, async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-m2-entry-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const app=join(root,'Unlaunched.app');mkdirSync(join(app,'Contents/MacOS'),{recursive:true});
  writeFileSync(join(app,'Contents/MacOS/penguin'),'owned nonexecutable fixture, never launched');
  writeFileSync(join(app,'Contents/Info.plist'),'owned fixture plist');
  let spawnCalls=0; const scratch=[];
  t.after(()=>{for(const path of scratch)if(existsSync(path))rmSync(path,{recursive:lstatSync(path).isDirectory()});});
  const result=await runner.runNativeReleaseReference({app,output:join(root,'blocked.json'),runs:20,
    readSession:()=>({status:'pass',locked:false,onConsole:true}),
    spawnProcess:(_command,args)=>{spawnCalls++;for(let i=0;i<args.length;i++)if(args[i]==='--env'){
      const value=args[++i],at=value.indexOf('=');if(value.startsWith('BROKER_PHASE_E_NATIVE_FIXTURE_ROOT=')||value.startsWith('BROKER_PHASE_E_NATIVE_REPORT_FILE='))scratch.push(value.slice(at+1));
    }throw new Error('formal launch must wait for M2');}});
  assert.equal(result.status,'blocked');
  assert.equal(spawnCalls,0,'M2 must be checked before launching any cold run');
  assert.match(result.result.blockedReason,/M2.*freeze|freeze.*M2/i);
});

test('a repeated blocked preflight cannot overwrite an earlier native evidence file', async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-native-evidence-retention-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const output=join(root,'original.json'),original='owned earlier failure evidence\n';
  writeFileSync(output,original,{mode:0o600});
  await assert.rejects(runner.runNativeReleaseReference({binary:'/nonexistent/owned-fixture',output,
    readSession:()=>({status:'blocked',locked:true,onConsole:true,reason:'locked'})}),/EEXIST/);
  assert.equal(readFileSync(output,'utf8'),original);
});

test('an unlocked repeated native output is rejected before launching or replacing earlier raw evidence', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-native-repeat-output-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const app=join(root,'Unlaunched.app');mkdirSync(join(app,'Contents/MacOS'),{recursive:true});
  writeFileSync(join(app,'Contents/MacOS/penguin'),'explicit unexecuted artifact');
  writeFileSync(join(app,'Contents/Info.plist'),'explicit unexecuted plist');
  const output=join(root,'original.json'),raw=join(root,'original.raw.json');
  writeFileSync(output,'earlier blocked evidence\n',{mode:0o600});writeFileSync(raw,'earlier raw evidence\n',{mode:0o600});
  let spawnCalls=0;const scratch=[];
  t.after(()=>{for(const path of scratch)if(existsSync(path))rmSync(path,{recursive:lstatSync(path).isDirectory()});});
  await assert.rejects(runner.runNativeReleaseReference({app,output,runs:1,allowShortRun:true,reportPort:0,
    readSession:()=>({status:'pass',locked:false,onConsole:true}),
    spawnProcess:(_command,args)=>{spawnCalls++;for(const value of args)if(value.startsWith('BROKER_PHASE_E_NATIVE_FIXTURE_ROOT=')||value.startsWith('BROKER_PHASE_E_NATIVE_REPORT_FILE='))scratch.push(value.slice(value.indexOf('=')+1));
      throw new Error('repeated output must not launch');}}),/EEXIST/);
  assert.equal(spawnCalls,0);
  assert.equal(readFileSync(output,'utf8'),'earlier blocked evidence\n');
  assert.equal(readFileSync(raw,'utf8'),'earlier raw evidence\n');
});

test('a blocked series with an extensionless output preserves separate raw bytes and refuses repeat overwrites', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-native-raw-retention-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const app=join(root,'Unlaunched.app');mkdirSync(join(app,'Contents/MacOS'),{recursive:true});
  writeFileSync(join(app,'Contents/MacOS/penguin'),'explicit unexecuted artifact');
  writeFileSync(join(app,'Contents/Info.plist'),'explicit unexecuted plist');
  const output=join(root,'evidence-without-extension'),reports=[];
  t.after(()=>{for(const path of reports)if(existsSync(path))rmSync(path);});
  const rawRun={readyAtMs:1,finalAtMs:2,samples:[],nativeReportChannel:'explicit-synthetic-diagnostic',
    finalMessage:{result:{}},exitCheck:{status:'blocked'},fixtureCleanup:{removed:false,root:'explicit-unlaunched-fixture'}};
  let runCalls=0,spawnCalls=0;
  const options={app,output,runs:1,allowShortRun:true,reportPort:0,readSession:()=>({status:'pass',locked:false,onConsole:true}),
    spawnProcess:()=>{spawnCalls++;throw new Error('synthetic retention test must never launch an App');},
    // Trusted in-process test adapter. These empty observations are retained
    // only as failed diagnostics and cannot satisfy native content or budgets.
    runAppOnce:async({reportFile})=>{runCalls++;reports.push(reportFile);writeFileSync(reportFile,'',{flag:'wx',mode:0o600});return structuredClone(rawRun);}};
  const result=await runner.runNativeReleaseReference(options);
  assert.equal(result.status,'blocked');assert.equal(runCalls,1);assert.equal(spawnCalls,0);
  assert.match(result.result.blockedReason,/parallel controls/i);
  const raw=result.result.rawSamplesPath;
  assert.notEqual(raw.path,output);assert.equal(lstatSync(raw.path).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(readFileSync(raw.path,'utf8')),[rawRun]);
  const originalOutput=readFileSync(output),originalRaw=readFileSync(raw.path);
  await assert.rejects(runner.runNativeReleaseReference(options),/EEXIST/);
  assert.equal(runCalls,1);assert.equal(spawnCalls,0);
  assert.deepEqual(readFileSync(output),originalOutput);assert.deepEqual(readFileSync(raw.path),originalRaw);
});

test('a substituted reserved result cannot overwrite an unrelated existing file', {
  skip: process.platform !== 'darwin',
}, async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-native-result-substitution-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const app=join(root,'Unlaunched.app');mkdirSync(join(app,'Contents/MacOS'),{recursive:true});
  writeFileSync(join(app,'Contents/MacOS/penguin'),'explicit unexecuted artifact');
  writeFileSync(join(app,'Contents/Info.plist'),'explicit unexecuted plist');
  const output=join(root,'result.json'),foreign=join(root,'unrelated-existing-file');
  const original='unrelated owned fixture bytes\n';writeFileSync(foreign,original,{mode:0o600});
  const reports=[];t.after(()=>{for(const path of reports)if(existsSync(path))rmSync(path);});
  let spawnCalls=0;
  await assert.rejects(runner.runNativeReleaseReference({app,output,runs:1,allowShortRun:true,reportPort:0,
    readSession:()=>({status:'pass',locked:false,onConsole:true}),
    spawnProcess:()=>{spawnCalls++;throw new Error('substitution test must never launch an App');},
    runAppOnce:async({reportFile})=>{
      reports.push(reportFile);writeFileSync(reportFile,'',{flag:'wx',mode:0o600});
      rmSync(output);symlinkSync(foreign,output);
      return {readyAtMs:1,finalAtMs:2,samples:[],finalMessage:{result:{}},exitCheck:{status:'blocked'},
        fixtureCleanup:{removed:false,root:'explicit-unlaunched-fixture'}};
    }}),/reserved native result.*modified|replaced/i);
  assert.equal(spawnCalls,0);assert.equal(readFileSync(foreign,'utf8'),original);
  assert.equal(lstatSync(output).isSymbolicLink(),true,'the writer must not replace the substituted path');
});

test('synchronous launch failure retains the actual report archive and created fixture path', async t => {
  const root=mkdtempSync(join(tmpdir(),'penguin-spawn-failure-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const collector=runner.createReportCollector(0);await collector.listen();t.after(()=>collector.close());
  let fixtureRoot;
  t.after(()=>{if(fixtureRoot&&existsSync(fixtureRoot))rmSync(fixtureRoot,{recursive:true});});
  await assert.rejects(runner.runNativeAppOnce({binary:join(root,'Owned.app/Contents/MacOS/penguin'),appPath:join(root,'Owned.app'),
    launchMode:'launchservices-app',collector,reportFile:join(root,'report.jsonl'),timeoutMs:100,
    ownershipObservation:{artifactRoot:root,probePath:join(root,'unexecuted-probe')},
    spawnProcess:(_command,args)=>{const value=args.find(x=>x.startsWith('BROKER_PHASE_E_NATIVE_FIXTURE_ROOT='));
      fixtureRoot=value.slice(value.indexOf('=')+1);throw new Error('owned synchronous spawn failure');}
  }),error=>{
    assert.match(error.message,/owned synchronous spawn failure/);
    assert.equal(error.nativeObservation.appRootProven,false);
    assert.equal(error.nativeObservation.fixtureCleanup.root,fixtureRoot);
    assert.equal(error.nativeObservation.fixtureCleanup.removed,false);
    assert.equal(readFileSync(error.nativeObservation.reportArtifact.path).length,0);
    return true;
  });
});

test('an unsafe observer root or linked worker fails before any owned App launch',async t=>{
  for(const change of ['public-artifact-root','symlink-worker','hardlink-worker'])await t.test(change,async child=>{
    const root=realpathSync(mkdtempSync(join(tmpdir(),'penguin-native-ready-preflight-')));
    child.after(()=>rmSync(root,{recursive:true,force:true}));
    const sourceRoot=join(root,'source');mkdirSync(join(sourceRoot,'scripts'),{recursive:true});
    const worker=join(sourceRoot,'scripts/broker-phase-e-native-ready-observer.mjs');
    copyFileSync(resolve('scripts/broker-phase-e-native-ready-observer.mjs'),worker);
    if(change==='symlink-worker'){const target=join(root,'owned-worker-original.mjs');copyFileSync(worker,target);rmSync(worker);symlinkSync(target,worker);}
    if(change==='hardlink-worker')linkSync(worker,worker+'.alias');
    const artifactRoot=mkdtempSync(join(root,'observations-'));
    if(change==='public-artifact-root')chmodSync(artifactRoot,0o755);
    const collector=runner.createReportCollector(0);await collector.listen();child.after(()=>collector.close());
    let launches=0,failure;
    try{await runner.runNativeAppOnce({binary:join(root,'Unlaunched.app/Contents/MacOS/penguin'),appPath:join(root,'Unlaunched.app'),
      launchMode:'launchservices-app',collector,reportFile:join(root,'report.jsonl'),timeoutMs:100,
      ownershipObservation:{artifactRoot,sourceRoot,probePath:join(root,'unexecuted-probe')},
      spawnProcess:()=>{launches++;throw new Error('unsafe observation inputs must prevent launch');}});
    }catch(error){failure=error;}
    assert(failure);assert.equal(launches,0);
    assert.equal(failure.nativeObservation.appRootProven,false);
    const fixture=failure.nativeObservation.fixtureCleanup;
    assert.equal(fixture.removed,false);assert.equal(existsSync(fixture.root),true);
    child.after(()=>rmSync(fixture.root,{recursive:true,force:true}));
  });
});

test('public exit cleanup rejects truncation, wrong argv, stale timestamps and observer EPERM', async () => {
  const identity={pid:123,uid:process.getuid?.(),startSeconds:1,startMicroseconds:1,executablePath:'/owned/penguin'};
  const options={probePath:'/owned/probe',artifactRoot:'/unused-trusted-test-root'};
  const mutations=[raw=>{raw.outputTruncated=true;},raw=>{raw.command[0]='/wrong/probe';},
    raw=>{raw.startedAtMs=1;raw.finishedAtMs=2;},raw=>{raw.observerCleanup.errno=1;}];
  for(const edit of mutations){
    const result=await runner.observeOwnedNativeProcessExits([identity],options,{observe:async command=>{
      const raw={command,executionCommand:['rtk','proxy',...command],stdout:JSON.stringify({status:'unavailable',pid:123,errno:3,bytes:0}),
        exitCode:3,timedOut:false,outputTruncated:false,startedAtMs:Date.now(),finishedAtMs:Date.now(),observerProcessGroup:42,
        observerCleanup:{status:'pass',api:'kill:signal-zero-owned-process-group',pgid:42,errno:3}};
      edit(raw);return{raw,reference:{path:'/unused-synthetic.json'}};
    }});
    assert.equal(result.status,'blocked');
  }
});

test('an actual asynchronous ENOENT launch error is retained with its report and unknown fixture', async t => {
  for (const launchMode of ['launchservices-app', 'bare-binary']) await t.test(launchMode, async sub => {
    const root=mkdtempSync(join(tmpdir(),'penguin-async-launch-error-'));
    sub.after(()=>rmSync(root,{recursive:true,force:true}));
    const collector=runner.createReportCollector(0);await collector.listen();sub.after(()=>collector.close());
    let fixtureRoot,child;
    sub.after(()=>{if(fixtureRoot&&existsSync(fixtureRoot))rmSync(fixtureRoot,{recursive:true});});
    await assert.rejects(runner.runNativeAppOnce({binary:join(root,'Owned.app/Contents/MacOS/penguin'),
      appPath:join(root,'Owned.app'),launchMode,collector,reportFile:join(root,'report.jsonl'),timeoutMs:250,
      ownershipObservation:{artifactRoot:root,probePath:join(root,'unexecuted-probe')},
      spawnProcess:(_command,args,options)=>{
        fixtureRoot=launchMode==='bare-binary'?options.env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT:
          args.find(value=>value.startsWith('BROKER_PHASE_E_NATIVE_FIXTURE_ROOT=')).split('=')[1];
        // The temporary RTK path deliberately does not exist. This exercises
        // a real ChildProcess error event; it never starts an App or helper.
        child=spawn(join(root,'missing-runtime/rtk'),['proxy','--version'],{cwd:root,stdio:'ignore'});
        return child;
      }
    }),error=>{
      assert.equal(error.code,'ENOENT');
      assert.equal(child.pid,undefined);
      assert.equal(error.nativeObservation.appRootProven,false);
      assert.equal(error.nativeObservation.processRootPid,null);
      assert.equal(error.nativeObservation.fixtureCleanup.root,fixtureRoot);
      assert.equal(error.nativeObservation.fixtureCleanup.removed,false);
      assert.equal(error.nativeObservation.reportArtifact.bytes,0);
      assert.equal(readFileSync(error.nativeObservation.reportArtifact.path).length,0);
      assert.ok(error.nativeObservation.readinessObservation?.evidence,'failed owned launch must await and retain its independent readiness observer');
      const observation=JSON.parse(readFileSync(error.nativeObservation.readinessObservation.evidence.path,'utf8'));
      process.stdout.write(JSON.stringify({type:'owned-observer-cleanup-proof',launchMode,observerProcessGroup:observation.observerProcessGroup,observerReapedAtMs:observation.observerReapedAtMs,observerProcessReaped:observation.observerProcessReaped,observerCleanup:observation.observerCleanup,startedAtMs:observation.startedAtMs,finishedAtMs:observation.finishedAtMs})+'\n');
      assert.equal(observation.observerAborted,true);
      assert.equal(observation.observerProcessReaped,true);
      assert.ok(observation.observerReapedAtMs<=observation.observerCleanup.attempts.at(-1).atMs);
      assert.equal(observation.observerCleanup.status,'pass',JSON.stringify({launchMode,observerCleanup:observation.observerCleanup,observerAborted:observation.observerAborted,observerProcessGroup:observation.observerProcessGroup,startedAtMs:observation.startedAtMs,finishedAtMs:observation.finishedAtMs}));
      return true;
    });
  });
});

test("the LaunchServices runner collects owned snapshots asynchronously and confines its fixture/report paths", async t => {
 for (const collectionStatus of ['blocked', 'inventory-proved']) await t.test(collectionStatus, async t => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-runner-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const reportFile = join(root, "report.jsonl");
  const collector = runner.createReportCollector(0);
  await collector.listen(); t.after(() => collector.close());
  let fixtureRoot; let child; let syntheticBirthMs; const observations = [];
  t.after(() => { if (fixtureRoot && existsSync(fixtureRoot)) rmSync(fixtureRoot, { recursive: true }); });
  const result = await runner.runNativeAppOnce({
    binary: join(root, "Owned.app/Contents/MacOS/penguin"), appPath: join(root, "Owned.app"),
    launchMode: "launchservices-app", collector, reportFile, timeoutMs: 3000,
    ownedSampler: async options => {
      observations.push({ at: Date.now(), options });
      await new Promise(resolveWait => setTimeout(resolveWait, 350));
      return { summary: { status: collectionStatus, rootPid: options.rootPid, reason: "explicit synthetic observer failure", timestampMs: Date.now() },
        snapshotIdentity: { path: join(root, "synthetic.json"), bytes: 1, sha256: "a".repeat(64) },
        snapshot: { rootIdentity: { pid: options.rootPid } } };
    },
    ownershipObservation: { artifactRoot: root, probePath: join(root, "probe") },
    ownedRootVerifier: async pid => ({ identity: { pid, uid: process.getuid?.(), startSeconds: Math.floor(syntheticBirthMs/1000),
      startMicroseconds: (syntheticBirthMs%1000)*1000, executablePath: join(root, "Owned.app/Contents/MacOS/penguin") } }),
    spawnProcess: (_command, args) => {
      syntheticBirthMs=Date.now();
      const env = { ...process.env };
      for (let index = 0; index < args.length; index++) if (args[index] === "--env") {
        const value = args[++index]; const split = value.indexOf("="); env[value.slice(0, split)] = value.slice(split + 1);
      }
      fixtureRoot = env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT;
      assert.equal(lstatSync(fixtureRoot).mode & 0o777, 0o700);
      assert.equal(lstatSync(reportFile).mode & 0o777, 0o600);
      child = spawn("rtk", ["proxy", process.execPath, "-e", `
        const fs = require('node:fs'); const reportNonce = process.env.BROKER_PHASE_E_NATIVE_REPORT_NONCE;
        const emit = body => fs.appendFileSync(process.env.BROKER_PHASE_E_NATIVE_REPORT_FILE, JSON.stringify({phase:'E',stage:'E1',environment:'native-macos',...body,reportNonce})+'\\n');
        emit({kind:'native-process-started',result:{pid:process.pid}});
        setTimeout(()=>emit({kind:'ready',claimClass:'reference-performance',result:{subject:'penguin-tauri-native-app',buildProfile:'release',referenceMachine:true,webviewReadyAtEpochMs:Date.now()}}),80);
        setTimeout(()=>emit({kind:'final',result:{longTaskApi:'available',uiRuns:[]}}),550);
        setTimeout(()=>{},10000);
      `], { env, stdio: "ignore" });
      return child;
    },
  });
  assert.ok(observations.length >= 1);
  assert.ok(observations.every(row => row.options.reportNonce === result.reportNonce), 'every collected native command must bind this run nonce');
  assert.ok(observations.every(row => row.options.artifactRoot === realpathSync(root)), 'the actual worker and sampler must share the canonical macOS temporary path');
  assert.ok(result.readinessObservation?.evidence,'owned runner must retain the actual independent readiness command');
  const readyObservation=JSON.parse(readFileSync(result.readinessObservation.evidence.path,'utf8'));
  const independentReady=JSON.parse(readyObservation.stdout);
  assert.equal(result.readyAtMs,independentReady.readyObservedAtMs);
  assert.equal(result.readyAtMonotonicNs,independentReady.readyObservedAtMonotonicNs);
  assert.equal(result.readyReceivedAtMs,readyObservation.firstStdoutAtMs);
  assert.equal(readyObservation.observerCleanup.status,'pass');
  assert.equal(readyObservation.observerAborted,false);
  assert.ok(result.readyReceivedAtMs - observations[0].at < 300, "slow observer must not delay ready-file polling");
  assert.ok(result.samples.every(sample => sample.status === "blocked" && sample.ownershipObservation));
  if (collectionStatus === 'inventory-proved') {
    assert.ok(result.samples.every(sample => sample.collectionStatus === 'inventory-proved' && sample.phaseAdmissionError));
    assert.equal(result.reportArchival, undefined, 'finalization must reuse the phase-bound report instead of overwriting it');
  }
  assert.ok(result.samplingSchedule.busyTicks > 0, "retain missed scheduling ticks caused by the observer");
  assert.equal(result.processOwnershipScope, "tauri-app-plus-webkit-xpc-snapshots-only");
  assert.equal(result.fixtureCleanup.removed, false, "unknown owned/XPC inventory must retain its fixture even after root exit");
  assert.match(result.fixtureCleanup.reason, /inventory|process.*exit/i);
  assert.equal(readFileSync(result.reportArtifact.path, 'utf8'), readFileSync(reportFile, 'utf8'));
  assert.equal(result.launchedAtMs, syntheticBirthMs, "cold starts must use independent SDK birth, not the late native-process-started receipt");
  assert.equal(result.birthAnchor.source,'public-sdk-process-birth');
 });
});

test('phase-bound IPC archives reject later appended bytes and linked live reports while retaining original bytes', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-native-phase-archive-')));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const report = join(root, 'live.jsonl');
  writeFileSync(report, '{"kind":"final","reportNonce":"owned"}\n', {mode: 0o600});
  const artifact = runner.preserveOwnedNativeReport(report, {artifactRoot: root, reportNonce: 'owned'});
  const original = readFileSync(artifact.path);
  assert.deepEqual(runner.verifyOwnedNativeReportArchive(report, artifact, {artifactRoot: root}), artifact);
  writeFileSync(report, Buffer.concat([original, Buffer.from('{"kind":"late"}\n')]));
  assert.throws(() => runner.verifyOwnedNativeReportArchive(report, artifact, {artifactRoot: root}), /changed after phase admission/);
  assert.deepEqual(readFileSync(artifact.path), original);
  rmSync(report); symlinkSync(artifact.path, report);
  assert.throws(() => runner.verifyOwnedNativeReportArchive(report, artifact, {artifactRoot: root}), /owned.*file/);
});

test("an unregistered owned child cannot satisfy public application recovery; natural exit retains its unknown fixture", {
  skip: process.platform !== "darwin",
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "penguin-phase-e-lost-start-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appPath = join(root, "OwnedCleanupFixture.app");
  const binary = join(appPath, "Contents/MacOS/penguin"); mkdirSync(join(appPath, "Contents/MacOS"), { recursive: true });
  const source = join(root, "owned-cleanup-fixture.c");
  writeFileSync(source, "#include <unistd.h>\nint main(void){usleep(50000);return 0;}\n");
  execFileSync("rtk", ["proxy", "xcrun", "clang", source, "-o", binary]);
  const probePath = join(root, "probe");
  execFileSync("rtk", ["proxy", "xcrun", "clang", resolve("scripts/broker-phase-e-public-process-probe.c"), "-o", probePath]);
  const collector = runner.createReportCollector(0); await collector.listen(); t.after(() => collector.close());
  let child; let failure;
  try {
    await runner.runNativeAppOnce({ binary, appPath, launchMode: "launchservices-app", collector,
      reportFile: join(root, "report.jsonl"), timeoutMs: 150, ownershipObservation: { artifactRoot: root, probePath },
      spawnProcess: () => { child = spawn("rtk", ["proxy", binary], { stdio: "ignore" }); return child; } });
  } catch (error) { failure = error; }
  assert.match(failure?.message ?? "", /native report timeout/);
  assert.equal(failure.nativeObservation.appRootProven, false, "missing startup/nonce evidence cannot become performance evidence");
  assert.equal(failure.nativeObservation.processRootPid, null, "open's PID cannot substitute for the actual app PID");
  const cleanup = failure.nativeObservation.fixtureCleanup;
  assert.equal(cleanup.rootRecovery.status, "blocked");
  assert.equal(cleanup.fallbackShutdown,undefined,'unproven public App identity must never authorize a signal');
  t.after(() => { if (existsSync(cleanup.root)) rmSync(cleanup.root, { recursive: true }); });
  assert.equal(cleanup.removed, false); assert.equal(existsSync(cleanup.root), true);
  assert.match(cleanup.reason, /inventory|process.*exit/i);
  await new Promise(resolveExit => { if (child.exitCode !== null || child.signalCode !== null) resolveExit(); else child.once("exit", resolveExit); });
});

test('owned exit checks include an early helper that disappeared before the final resource snapshot', {
  skip: process.platform !== 'darwin',
}, async t => {
  // This real C/process probe fixture tests runner lifecycle only. It is not
  // a LaunchServices/WebKit or native-performance acceptance run.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'penguin-owned-history-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appPath = join(root, 'HistoryFixture.app'), binary = join(appPath, 'Contents/MacOS/penguin');
  mkdirSync(join(appPath, 'Contents/MacOS'), { recursive: true });
  const source = join(root, 'history.c'), helperSeenFile = join(root, 'helper-seen');
  writeFileSync(source, `#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>
#include <sys/time.h>
#include <string.h>
static void emit(const char *kind) {
 FILE *f=fopen(getenv("BROKER_PHASE_E_NATIVE_REPORT_FILE"),"a");
 struct timeval now;gettimeofday(&now,NULL);double epoch=(double)now.tv_sec*1000.0+(double)now.tv_usec/1000.0;
 fprintf(f,"{\\"kind\\":\\"%s\\",\\"phase\\":\\"E\\",\\"stage\\":\\"E1\\",\\"environment\\":\\"native-macos\\",\\"claimClass\\":\\"%s\\",\\"reportNonce\\":\\"%s\\",\\"result\\":{\\"pid\\":%d,\\"subject\\":\\"penguin-tauri-native-app\\",\\"buildProfile\\":\\"release\\",\\"referenceMachine\\":true,\\"webviewReadyAtEpochMs\\":%.3f,\\"longTaskApi\\":\\"available\\",\\"uiRuns\\":[]}}\\n",kind,strcmp(kind,"native-process-started")==0?"diagnostic":"reference-performance",getenv("BROKER_PHASE_E_NATIVE_REPORT_NONCE"),getpid(),epoch);
 fclose(f);
}
int main(void){pid_t parent=getpid();pid_t child=fork();if(child==0){
 for(int i=0;i<5000;i++){if(getppid()!=parent)_exit(0);if(access(getenv("BROKER_PHASE_E_TEST_HELPER_SEEN_FILE"),F_OK)==0)_exit(0);usleep(1000);}_exit(42);}
 emit("native-process-started");usleep(80000);emit("ready");int status=0;waitpid(child,&status,0);
 if(!WIFEXITED(status)||WEXITSTATUS(status)!=0)return 42;usleep(450000);emit("final");sleep(10);return 0;}
`);
  execFileSync('rtk', ['proxy', 'xcrun', 'clang', source, '-o', binary]);
  const probePath = join(root, 'probe');
  execFileSync('rtk', ['proxy', 'xcrun', 'clang', resolve('scripts/broker-phase-e-public-process-probe.c'), '-o', probePath]);
  const { recordOwnedObservation, ownedObservationIdentity } = await import('../scripts/broker-phase-e-owned-sampler.mjs');
  const collector = runner.createReportCollector(0); await collector.listen(); t.after(() => collector.close());
  let fixtureRoot;
  t.after(() => { if (fixtureRoot && existsSync(fixtureRoot)) rmSync(fixtureRoot, { recursive: true }); });
  const run = await runner.runNativeAppOnce({ binary, appPath, launchMode: 'launchservices-app', collector,
    reportFile: join(root, 'report.jsonl'), timeoutMs: 3000, ownershipObservation: { artifactRoot: root, probePath },
    ownedSampler: async options => {
      const observed = await recordOwnedObservation([probePath, '--owned-resources', String(options.rootPid)], { artifactRoot: root });
      assert.equal(observed.raw.exitCode, 0);
      const resources = JSON.parse(observed.raw.stdout);
      if (resources.processes.length === 2 && !existsSync(helperSeenFile)) {
        writeFileSync(helperSeenFile, 'actual complete helper snapshot observed\n', { flag: 'wx', mode: 0o600 });
      }
      return { snapshotIdentity: observed.reference, commandReferences: [observed.reference],
        summary: { status: 'pass', rootPid: options.rootPid, timestampMs: Date.now(),
          pids: resources.processes.map(row => row.identityBefore.pid),
          observations: resources.processes.map(row => ({ identity: row.identityBefore })) } };
    },
    spawnProcess: (_command, args) => {
      const env = { ...process.env, BROKER_PHASE_E_TEST_HELPER_SEEN_FILE: helperSeenFile };
      for (let i=0;i<args.length;i++) if (args[i]==='--env') {
        const value=args[++i], at=value.indexOf('=');env[value.slice(0,at)]=value.slice(at+1);
      }
      fixtureRoot=env.BROKER_PHASE_E_NATIVE_FIXTURE_ROOT;
      return spawn('rtk', ['proxy', binary], { env, stdio: 'ignore' });
    },
  });
  const initial = run.samples.find(sample => sample.observations.length===2);
  assert.ok(initial, 'actual early root/helper inventory must have been observed');
  assert.equal(run.samples.at(-1).observations.length, 1, 'helper must disappear before final snapshot');
  assert.equal(run.exitCheck.publicExitObservations.length, 2, 'all historical identities need public exit proof');
  assert.ok(run.exitCheck.publicExitObservations.every(row => row.exited));
  assert.deepEqual(new Set(run.exitCheck.publicExitObservations.map(row => row.identity.pid)), new Set(initial.pids));
  assert.equal(run.fixtureCleanup.removed, true);
  assert.equal(ownedObservationIdentity(run.reportArtifact.path).sha256, run.reportArtifact.sha256);
});
