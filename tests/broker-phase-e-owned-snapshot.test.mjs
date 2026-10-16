import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkedStartupFile, captureManagedRuntime, MANAGED_MODEL_MANIFEST } from '../scripts/broker-phase-e-full-startup.mjs';
import * as ownership from "../scripts/broker-phase-e-xpc-ownership.mjs";

// Synthetic command content tests the verifier; no runtime/ownership PASS is
// inferred from these fixtures. Each mutation is rehashed to test content,
// rather than merely breaking the outer artifact's checksum.
function fixture(t) {
  const artifactRoot = mkdtempSync(join(tmpdir(), "penguin-phase-e-snapshot-test-"));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  const probePath = join(artifactRoot, "probe");
  const bundlePath = "/owned/A.app";
  const label = "com.apple.WebKit.WebContent.242DA175-A9E9-4CD6-84B3-083715468ABA";
  const program = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent";
  const identity = (pid, parentPid, executablePath) => ({ status: "pass", api: "proc_pidinfo:PROC_PIDTBSDINFO",
    pid, parentPid, uid: process.getuid(), startSeconds: 1791643321, startMicroseconds: pid,
    executablePath });
  const rootIdentity = identity(101, 1, `${bundlePath}/Contents/MacOS/penguin`);
  const webIdentity = identity(201, 1, program);
  const helperIdentity = identity(301, 101, `${bundlePath}/Contents/MacOS/owned-helper`);
  const domain = `pid/101 = {\n\ttype = pid\n\thandle = 101\n\toriginator = ${bundlePath}\n\tcreator = penguin[101]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = 12972177\n\tservice count = 1\n\tactive service count = 1\n\tservices = {\n\t\t 201 - ${label}\n\t}\n}\n`;
  const service = `pid/101/${label} = {\n\toriginal = com.apple.WebKit.WebContent\n\ttype = XPCService\n\tstate = running\n\tprogram = ${program}\n\tdomain = pid/101 [penguin]\n\tpid = 201\n\tproperties = xpc bundle | is copy\n}\n`;
  const ps = "101 1\n201 1\n301 101\n901 1\n902 901\n";
  let serial = 0;
  const save = (command, stdout, startedAtMs, exitCode = 0) => {
    const raw = { command, executionCommand: ["rtk", "proxy", ...command], stdout, stderr: "", exitCode,
      timedOut: false, startedAtMs, finishedAtMs: startedAtMs + 1,
      observerProcessGroup: 42, observerCleanup: { status: "pass", api: "kill:signal-zero-owned-process-group", pgid: 42, errno: 3 } };
    const path = join(artifactRoot, `raw-${serial++}.json`);
    writeFileSync(path, JSON.stringify(raw));
    const bytes = readFileSync(path);
    return { path, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  };
  const task = (value) => ({ api: "proc_pidinfo:PROC_PIDTASKINFO", rssBytes: String(value),
    userTicks: "240000", systemTicks: "0", sampledAtTicks: "24000000" });
  const row = (id, rss) => ({ identityBefore: id, task: task(rss), identityAfter: structuredClone(id) });
  const resources = { schemaVersion: "phase-e-public-resources-v1", status: "pass",
    timebase: { numerator: 125, denominator: 3 }, startedAtTicks: "23999990", finishedAtTicks: "24000010",
    processes: [row(rootIdentity, 100 * 1048576), row(webIdentity, 40 * 1048576), row(helperIdentity, 10 * 1048576)] };
  const sample = { schemaVersion: "phase-e-owned-xpc-snapshot-v1", bundlePath, rootIdentity,
    rootBefore: save([probePath, "--identity", "101"], JSON.stringify(rootIdentity), 1000),
    domainBefore: save(["/bin/launchctl", "print", "pid/101"], domain, 1002),
    processTableBefore: save(["/bin/ps", "-axo", "pid=,ppid="], ps, 1004),
    instances: [{ pid: 201, label, service: save(["/bin/launchctl", "print", `pid/101/${label}`], service, 1006) }],
    resources: save([probePath, "--resources", "101", "201", "301"], JSON.stringify(resources), 1008),
    processTableAfter: save(["/bin/ps", "-axo", "pid=,ppid="], ps, 1010),
    domainAfter: save(["/bin/launchctl", "print", "pid/101"], domain, 1012),
    rootAfter: save([probePath, "--identity", "101"], JSON.stringify(rootIdentity), 1014) };
  const mutate = (ref, edit) => {
    const body = JSON.parse(readFileSync(ref.path, "utf8")); edit(body);
    writeFileSync(ref.path, JSON.stringify(body));
    const bytes = readFileSync(ref.path);
    Object.assign(ref, { bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  };
  const options = { artifactRoot, probePath, resolveExecutable: path => path };
  return { sample, options, mutate, save, resources, helperIdentity };
}

function batchedFixture(t) {
  const value = fixture(t); const { sample, save, resources } = value;
  sample.schemaVersion = "phase-e-owned-xpc-snapshot-v2";
  delete sample.processTableBefore; delete sample.processTableAfter;
  resources.inventory = { api: "proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO", seeds: [101, 201],
    before: resources.processes.map(row => {
      const { pid, parentPid, uid, startSeconds, startMicroseconds } = row.identityBefore;
      return { pid, parentPid, uid, startSeconds, startMicroseconds };
    }) };
  resources.inventory.after = structuredClone(resources.inventory.before);
  sample.resources = save([value.options.probePath, "--owned-resources", "101", "201"], JSON.stringify(resources), 1008);
  return value;
}

test("public descendant batches preserve complete XPC and helper identity closure without global ps", t => {
  const { sample, options } = batchedFixture(t);
  const actual = ownership.verifyOwnedXpcSnapshot(sample, options);
  assert.deepEqual(actual.pids, [101, 201, 301]);
  assert.equal(actual.rssMiB, 150);
  assert.equal(actual.cpuPercent, null);
});

test("batched inventories reject omissions, extra seeds, parent races, PID reuse, duplicate rows and unknown APIs", t => {
  for (const change of ["omission", "seed", "parent", "reuse", "duplicate", "api", "disconnected"]) {
    const { sample, options, mutate } = batchedFixture(t);
    mutate(sample.resources, raw => {
      const body = JSON.parse(raw.stdout); const scope = body.inventory;
      if (change === "omission") scope.before.pop();
      if (change === "seed") scope.seeds.push(901);
      if (change === "parent") scope.after[2].parentPid = 1;
      if (change === "reuse") scope.after[1].startMicroseconds++;
      if (change === "duplicate") scope.before.push(scope.before[0]);
      if (change === "api") scope.api = "unverified";
      if (change === "disconnected") scope.before[2].parentPid = 901;
      raw.stdout = JSON.stringify(body);
    });
    assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, options));
  }
});

test("parallel service observations stay inside the domain bracket and finish before resource collection", t => {
  for (const change of ["valid", "service-before-domain", "resources-overlap-service"]) {
    const { sample, options, mutate, save, resources } = batchedFixture(t);
    const label = "com.apple.WebKit.GPU.242DA175-A9E9-4CD6-84B3-083715468ABB";
    const program = "/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.GPU.xpc/Contents/MacOS/com.apple.WebKit.GPU";
    for (const ref of [sample.domainBefore, sample.domainAfter]) mutate(ref, raw => {
      raw.stdout = raw.stdout.replace("service count = 1", "service count = 2").replace("active service count = 1", "active service count = 2")
        .replace("\tservices = {", `\tservices = {\n\t\t 202 - ${label}`);
    });
    const id = { ...resources.processes[1].identityBefore, pid: 202, executablePath: program, startMicroseconds: 202 };
    resources.processes.push({ identityBefore: id, task: resources.processes[1].task, identityAfter: id });
    const { executablePath: ignored, status: ignoredStatus, api: ignoredApi, ...row } = id;
    resources.inventory.seeds = [101,201,202];
    resources.inventory.before.splice(2,0,row); resources.inventory.after.splice(2,0,row);
    sample.resources = save([options.probePath,"--owned-resources","101","201","202"],JSON.stringify(resources),1015);
    mutate(sample.instances[0].service, raw => { raw.finishedAtMs = 1013; });
    const service = `pid/101/${label} = {\n\toriginal = com.apple.WebKit.GPU\n\ttype = XPCService\n\tstate = running\n\tprogram = ${program}\n\tdomain = pid/101 [penguin]\n\tpid = 202\n\tproperties = xpc bundle | is copy\n}\n`;
    const ref = save(["/bin/launchctl","print",`pid/101/${label}`], service, 1007);
    mutate(ref, raw => { raw.finishedAtMs = 1014; });
    sample.instances.push({pid:202,label,service:ref});
    mutate(sample.domainAfter, raw => { raw.startedAtMs = 1017; raw.finishedAtMs = 1018; });
    mutate(sample.rootAfter, raw => { raw.startedAtMs = 1019; raw.finishedAtMs = 1020; });
    if (change === "service-before-domain") mutate(ref, raw => { raw.startedAtMs = 1001; });
    if (change === "resources-overlap-service") mutate(sample.resources, raw => { raw.startedAtMs = 1012; });
    if (change === "valid") assert.deepEqual(ownership.verifyOwnedXpcSnapshot(sample, options).pids, [101,201,202,301]);
    else assert.throws(()=>ownership.verifyOwnedXpcSnapshot(sample,options),/order|observation/i);
  }
});

test("owned snapshots recompute RSS from root, complete domain XPC and actual PPID descendants", t => {
  const { sample, options } = fixture(t);
  const actual = ownership.verifyOwnedXpcSnapshot(sample, options);
  assert.deepEqual(actual.pids, [101, 201, 301]);
  assert.equal(actual.rssMiB, 150);
  assert.equal(actual.cpuTimeMs, 30); // Mach ticks use the recorded 125/3 timebase.
  assert.equal(actual.cpuPercent, null);
  assert.equal(actual.cpuStatus, "initial-counter-sample");
});

test("a rehashed passing summary cannot hide an omitted or extra XPC/resource identity", t => {
  for (const change of ["omit-instance", "omit-resource", "include-unrelated", "unknown-helper"]) {
    const { sample, options, mutate } = fixture(t);
    sample.status = "pass"; sample.rssMiB = 1;
    if (change === "omit-instance") sample.instances = [];
    if (change === "omit-resource") mutate(sample.resources, raw => { const b = JSON.parse(raw.stdout); b.processes.pop(); raw.stdout = JSON.stringify(b); });
    if (change === "include-unrelated") mutate(sample.resources, raw => { const b = JSON.parse(raw.stdout); b.processes.push({ ...b.processes[0], identityBefore: { ...b.processes[0].identityBefore, pid: 901 }, identityAfter: { ...b.processes[0].identityAfter, pid: 901 } }); raw.stdout = JSON.stringify(b); });
    if (change === "unknown-helper") mutate(sample.resources, raw => { const b = JSON.parse(raw.stdout); b.processes[2].identityBefore.executablePath = "/unrelated/helper"; b.processes[2].identityAfter.executablePath = "/unrelated/helper"; raw.stdout = JSON.stringify(b); });
    assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, options), /inventory|resource|identity|helper/i);
  }
});

test("ownership changes, PID reuse, task failures and timed out raw commands fail closed", t => {
  for (const change of ["root-reused", "xpc-reused", "domain-changed", "tree-changed", "resource-denied", "timeout", "output-truncated", "observer-group-live"]) {
    const { sample, options, mutate } = fixture(t);
    if (change === "root-reused") mutate(sample.rootAfter, r => { const b = JSON.parse(r.stdout); b.startMicroseconds++; r.stdout = JSON.stringify(b); });
    if (change === "xpc-reused") mutate(sample.resources, r => { const b = JSON.parse(r.stdout); b.processes[1].identityAfter.startMicroseconds++; r.stdout = JSON.stringify(b); });
    if (change === "domain-changed") mutate(sample.domainAfter, r => { r.stdout = r.stdout.replace("uniqueid = 12972177", "uniqueid = 12972178"); });
    if (change === "tree-changed") mutate(sample.processTableAfter, r => { r.stdout = r.stdout.replace("301 101", "301 1"); });
    if (change === "resource-denied") mutate(sample.resources, r => { r.exitCode = 4; });
    if (change === "timeout") mutate(sample.domainBefore, r => { r.timedOut = true; });
    if (change === "output-truncated") mutate(sample.resources, r => { r.outputTruncated = true; });
    if (change === "observer-group-live") mutate(sample.resources, r => { r.observerCleanup.status = "blocked"; r.observerCleanup.errno = null; });
    assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, options));
  }
});

test("CPU uses per-identity counter deltas and elapsed monotonic time, and rejects resets or forged previous membership", t => {
  const { sample, options, mutate } = fixture(t);
  const before = ownership.verifyOwnedXpcSnapshot(sample, options);
  mutate(sample.resources, r => {
    const b = JSON.parse(r.stdout);
    b.startedAtTicks = "29999990"; b.finishedAtTicks = "30000010";
    for (const p of b.processes) { p.task.sampledAtTicks = "30000000"; p.task.userTicks = "246000"; }
    r.stdout = JSON.stringify(b);
  });
  for (const reference of [sample.rootBefore,sample.domainBefore,sample.processTableBefore,
    ...sample.instances.map(item=>item.service),sample.resources,sample.processTableAfter,sample.domainAfter,sample.rootAfter]) {
    mutate(reference,raw=>{raw.startedAtMs+=250;raw.finishedAtMs+=250;});
  }
  const after = ownership.verifyOwnedXpcSnapshot(sample, { ...options, previous: before });
  assert.equal(after.cpuPercent, 0.3); // Three owned processes, each 0.1% of one core.
  assert.equal(after.cpuStatus, "verified-counter-delta");
  mutate(sample.resources, r => { const b = JSON.parse(r.stdout); b.processes[1].task.userTicks = "1"; r.stdout = JSON.stringify(b); });
  assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, { ...options, previous: before }), /counter|CPU/i);
  assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, { ...options,
    previous: { ...before, pids: [101, 201] } }), /membership|identity|CPU/i);
});

test('complete snapshots retain changed membership as an unmeasured CPU baseline, then resume stable deltas', t => {
  const { sample, options, mutate } = batchedFixture(t);
  const before = ownership.verifyOwnedXpcSnapshot(sample, options);
  const refs = [sample.rootBefore,sample.domainBefore,...sample.instances.map(row=>row.service),
    sample.resources,sample.domainAfter,sample.rootAfter];
  const advance = () => {
    for(const ref of refs) mutate(ref,raw=>{raw.startedAtMs+=250;raw.finishedAtMs+=250;});
    mutate(sample.resources,raw=>{
      const value=JSON.parse(raw.stdout);
      for(const key of ['startedAtTicks','finishedAtTicks'])value[key]=String(BigInt(value[key])+6000000n);
      for(const row of value.processes){row.task.sampledAtTicks=String(BigInt(row.task.sampledAtTicks)+6000000n);
        row.task.userTicks=String(BigInt(row.task.userTicks)+6000n);}
      raw.stdout=JSON.stringify(value);
    });
  };
  mutate(sample.resources,raw=>{const value=JSON.parse(raw.stdout);
    value.processes=value.processes.filter(row=>row.identityBefore.pid!==301);
    for(const key of ['before','after'])value.inventory[key]=value.inventory[key].filter(row=>row.pid!==301);
    raw.stdout=JSON.stringify(value);});
  advance();
  const baseline=ownership.verifyOwnedXpcSnapshot(sample,{...options,previous:before});
  assert.deepEqual(baseline.pids,[101,201]);assert.equal(baseline.rssMiB,140);
  assert.equal(baseline.cpuPercent,null);assert.equal(baseline.cpuStatus,'membership-changed-counter-baseline');
  assert.equal(baseline.cpuObservationStartedAtMs,undefined,'a changed inventory must not claim a complete CPU interval');
  advance();
  const resumed=ownership.verifyOwnedXpcSnapshot(sample,{...options,previous:baseline});
  assert.equal(resumed.cpuPercent,0.2);assert.equal(resumed.cpuStatus,'verified-counter-delta');
});

test("content verification rejects forged observation order and missing exact executed command", t => {
  const { sample, options, mutate } = fixture(t);
  mutate(sample.resources, r => { r.startedAtMs = 999; });
  assert.throws(() => ownership.verifyOwnedXpcSnapshot(sample, options), /order|time|observation/i);
  const second = fixture(t);
  second.mutate(second.sample.domainBefore, r => { delete r.executionCommand; });
  assert.throws(() => ownership.verifyOwnedXpcSnapshot(second.sample, second.options), /command|execution/i);
});

function completeInventoryFixture(t, {empty=false}={}) {
  const f=batchedFixture(t), {sample,mutate}=f;
  const refs=[sample.rootBefore,sample.domainBefore,...sample.instances.map(row=>row.service),sample.resources,sample.domainAfter,sample.rootAfter];
  for(const ref of refs)mutate(ref,raw=>{
    raw.monotonicClock='node-process-hrtime-nanoseconds';
    raw.startedAtMonotonicNs=String(1000000000000n+BigInt(raw.startedAtMs)*1000000n);
    raw.finishedAtMonotonicNs=String(1000000000000n+BigInt(raw.finishedAtMs)*1000000n);
    raw.signal=null;raw.observerAborted=false;raw.outputTruncated=false;
    raw.observerCleanup.attempts=[{atMs:raw.finishedAtMs,result:'ESRCH',errno:3}];
    raw.stdout=raw.stdout.replaceAll('com.apple.WebKit.WebContent','com.apple.WebKit.GPU');
  });
  sample.instances[0].label=sample.instances[0].label.replace('WebContent','GPU');
  mutate(sample.instances[0].service,raw=>{raw.command[2]=raw.command[2].replace('WebContent','GPU');raw.executionCommand=['rtk','proxy',...raw.command];});
  if(empty){
    sample.instances=[];
    for(const ref of [sample.domainBefore,sample.domainAfter])mutate(ref,raw=>{
      raw.stdout=raw.stdout.replace(/\t\t 201 - .*\n/,'').replace('service count = 1','service count = 0').replace('active service count = 1','active service count = 0');
    });
    mutate(sample.resources,raw=>{const body=JSON.parse(raw.stdout);
      body.inventory.seeds=[101];
      for(const key of ['before','after'])body.inventory[key]=body.inventory[key].filter(row=>row.pid!==201);
      body.processes=body.processes.filter(row=>row.identityBefore.pid!==201);
      raw.stdout=JSON.stringify(body);raw.command=[f.options.probePath,'--owned-resources','101'];raw.executionCommand=['rtk','proxy',...raw.command];
    });
  }
  return f;
}

test('complete pre-ready inventory retains GPU/helpers and CPU counters without authorizing WebContent or a run', t=>{
  const {sample,options}=completeInventoryFixture(t);
  assert.equal(typeof ownership.verifyOwnedXpcInventorySnapshot,'function');
  const actual=ownership.verifyOwnedXpcInventorySnapshot(sample,options);
  assert.equal(actual.status,'inventory-proved');assert.equal(actual.activeWebContent,false);
  assert.equal(actual.processOwnershipPass,false);assert.equal(actual.formalM2Pass,false);
  assert.equal(actual.phase,'unclassified');assert.equal(actual.rssMiB,150);
  const resourcesRaw=JSON.parse(readFileSync(sample.resources.path,'utf8'));
  assert.equal(actual.timestampMs,resourcesRaw.finishedAtMs,'new inventory timestamp must bind a recorded resource command boundary');
  assert.deepEqual(actual.pids,[101,201,301]);assert.equal(actual.cpuPercent,null);
  assert.equal(actual.cpuStatus,'initial-counter-sample');
  assert(BigInt(actual.observationStartedAtMonotonicNs)<BigInt(actual.observationFinishedAtMonotonicNs));
  assert.throws(()=>ownership.verifyOwnedXpcSnapshot(sample,{...options,allowMissingWebContent:true}),/WebContent/);
  assert.throws(()=>{actual.observations[0].identity.pid=999;},TypeError,'verified inventory originals cannot be changed through a branded result');
});

test('zero-active-service inventory still requires full public root and descendant resources', t=>{
  const {sample,options}=completeInventoryFixture(t,{empty:true});
  const actual=ownership.verifyOwnedXpcInventorySnapshot(sample,options);
  assert.equal(actual.status,'inventory-proved');assert.deepEqual(actual.pids,[101,301]);
  assert.equal(actual.rssMiB,110);assert.equal(actual.activeWebContent,false);
  assert.deepEqual(actual.instances,[]);
  assert.throws(()=>ownership.verifyOwnedXpcSnapshot(sample,options),/WebContent/);
});

test('inactive registration changes remain visible and invalidate the full domain bracket',t=>{
  const f=completeInventoryFixture(t,{empty:true});
  for(const ref of [f.sample.domainBefore,f.sample.domainAfter])f.mutate(ref,raw=>{
    raw.stdout=raw.stdout.replace('service count = 0','service count = 1').replace('\tservices = {','\tservices = {\n\t\t 0 - com.apple.WebKit.GPU');
  });
  f.mutate(f.sample.domainAfter,raw=>{raw.stdout=raw.stdout.replace('0 - com.apple.WebKit.GPU','0 - com.apple.WebKit.Networking');});
  assert.throws(()=>ownership.verifyOwnedXpcInventorySnapshot(f.sample,f.options),/inventory|registration/);
});

test('a diagnostic inventory cannot orphan an existing native raw binding by omitting its snapshot nonce',t=>{
  const f=completeInventoryFixture(t);
  for(const ref of [f.sample.rootBefore,f.sample.domainBefore,...f.sample.instances.map(row=>row.service),f.sample.resources,f.sample.domainAfter,f.sample.rootAfter])f.mutate(ref,raw=>{raw.nativeRunBinding={reportNonce:'foreign-native-run',rootPid:101};});
  assert.throws(()=>ownership.verifyOwnedXpcInventorySnapshot(f.sample,f.options),/binding|nonce/);
});

test('inventory-only collection rejects partial, unknown and raced evidence even when a startup phase is asserted',async t=>{
  const cases=['missing-resources','missing-domain-after','unknown-active','count-mismatch','identity-race','domain-race','missing-clock','wrong-clock','clock-order','service-clock-overlap','cancelled','live-observer','missing-exit-attempt','legacy-ps'];
  for(const name of cases)await t.test(name,child=>{
    const {sample,options,mutate}=completeInventoryFixture(child);sample.phase='startup';sample.status='pass';
    if(name==='missing-resources')delete sample.resources;
    if(name==='missing-domain-after')delete sample.domainAfter;
    if(name==='unknown-active')for(const ref of [sample.domainBefore,sample.domainAfter])mutate(ref,raw=>{raw.stdout=raw.stdout.replace('com.apple.WebKit.GPU.242','com.apple.Unclassified.242');});
    if(name==='count-mismatch')mutate(sample.domainBefore,raw=>{raw.stdout=raw.stdout.replace('active service count = 1','active service count = 0');});
    if(name==='identity-race')mutate(sample.resources,raw=>{const body=JSON.parse(raw.stdout);body.processes[1].identityAfter.startMicroseconds++;raw.stdout=JSON.stringify(body);});
    if(name==='domain-race')mutate(sample.domainAfter,raw=>{raw.stdout=raw.stdout.replace('uniqueid = 12972177','uniqueid = 12972178');});
    if(name==='missing-clock')mutate(sample.resources,raw=>{delete raw.startedAtMonotonicNs;});
    if(name==='wrong-clock')mutate(sample.resources,raw=>{raw.monotonicClock='mach-absolute-time';});
    if(name==='clock-order')mutate(sample.resources,raw=>{raw.startedAtMonotonicNs='1';});
    if(name==='service-clock-overlap')mutate(sample.instances[0].service,raw=>{raw.finishedAtMonotonicNs=String(BigInt(JSON.parse(readFileSync(sample.resources.path)).startedAtMonotonicNs)+1n);});
    if(name==='cancelled')mutate(sample.resources,raw=>{raw.observerAborted=true;});
    if(name==='live-observer')mutate(sample.resources,raw=>{raw.observerCleanup.errno=1;});
    if(name==='missing-exit-attempt')mutate(sample.resources,raw=>{raw.observerCleanup.attempts=[];});
    if(name==='legacy-ps')sample.schemaVersion='phase-e-owned-xpc-snapshot-v1';
    assert.throws(()=>ownership.verifyOwnedXpcInventorySnapshot(sample,options),Error);
  });
});

test('managed helper snapshot verifies independent App bundle Node and model source identities',t=>{
  for(const mutation of ['valid','foreign-source','changed-app-model','forged-captured-model','wrong-helper-path']) {
    const f=completeInventoryFixture(t),{sample,options,mutate}=f,root=options.artifactRoot;
    const app=join(root,'Selected.app'),cli=join(app,'Contents/Resources/_up_/packages/knowledge-cli/bundle'),foreign=join(root,'foreign-cli');
    const fixtureRoot=join(root,'runtime-fixture'),generation=join(fixtureRoot,'home/.penguin/runtimes/build-1');
    mkdirSync(generation,{recursive:true,mode:0o700});
    const nodeBytes='synthetic node bytes',modelBytes='{"modelId":"synthetic"}';
    for(const base of [cli,foreign,generation]){mkdirSync(join(base,'models/nomic-embed-text-v1.5'),{recursive:true,mode:0o700});writeFileSync(join(base,'node'),nodeBytes,{mode:0o700});writeFileSync(join(base,MANAGED_MODEL_MANIFEST),modelBytes,{mode:0o600});}
    let fnv=0xcbf29ce484222325n;for(const byte of Buffer.from('node'+nodeBytes))fnv=BigInt.asUintN(64,(fnv^BigInt(byte))*0x100000001b3n);
    writeFileSync(join(generation,'manifest.json'),JSON.stringify({buildId:'build-1',nodePath:'node',ready:true,fileHashes:{node:fnv.toString(16).padStart(16,'0')}}),{mode:0o600});
    writeFileSync(join(generation,'.ready'),'build-1',{mode:0o600});symlinkSync('build-1',join(generation,'../current'));
    const source=mutation==='foreign-source'?foreign:cli,reportNonce='managed-snapshot';
    const captured=captureManagedRuntime({fixtureRoot,reportNonce,sourceNode:checkedStartupFile(join(source,'node')),sourceModelManifest:checkedStartupFile(join(source,MANAGED_MODEL_MANIFEST))});
    sample.bundlePath=app;sample.reportNonce=reportNonce;sample.rootIdentity.executablePath=join(app,'Contents/MacOS/penguin');
    for(const ref of [sample.rootBefore,sample.domainBefore,...sample.instances.map(row=>row.service),sample.resources,sample.domainAfter,sample.rootAfter])mutate(ref,raw=>{
      raw.nativeRunBinding={reportNonce,rootPid:101};raw.stdout=raw.stdout.replaceAll('/owned/A.app',app).replaceAll(join(app,'Contents/MacOS/owned-helper'),join(generation,'node'));
    });
    if(mutation==='changed-app-model')writeFileSync(join(cli,MANAGED_MODEL_MANIFEST),'changed');
    if(mutation==='forged-captured-model')captured.sourceModelManifest={...captured.sourceModelManifest,sha256:'0'.repeat(64)};
    if(mutation==='wrong-helper-path')mutate(sample.resources,raw=>{raw.stdout=raw.stdout.replaceAll(join(generation,'node'),join(root,'unclassified-node'));});
    const path=join(root,'managed-runtime.json');writeFileSync(path,JSON.stringify(captured),{mode:0o600});const bytes=readFileSync(path);
    sample.managedRuntimeBefore=sample.managedRuntimeAfter={path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
    if(mutation==='valid')assert.deepEqual(ownership.verifyOwnedXpcInventorySnapshot(sample,options).pids,[101,201,301]);
    else assert.throws(()=>ownership.verifyOwnedXpcInventorySnapshot(sample,options),undefined,mutation);
  }
});
