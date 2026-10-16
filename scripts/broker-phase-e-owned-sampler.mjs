import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { privateObservationEnvironment, captureManagedRuntime } from './broker-phase-e-full-startup.mjs';
import {
  parseLaunchctlPidDomain, parseLaunchctlPidDomainInventory, verifyOwnedXpcSnapshot, verifyOwnedXpcInventorySnapshot,
  verifyOwnedAppRootIdentity,
} from "./broker-phase-e-xpc-ownership.mjs";

const MAX_OUTPUT = 512 * 1024;
const wait = ms => new Promise(resolveWait => setTimeout(resolveWait, ms));

export function redactOwnedLaunchctlEnvironments(text) {
  const retained = []; let depth = 0;
  for (const line of text.split("\n")) {
    if (depth) { depth += (line.match(/\{/gu)?.length ?? 0) - (line.match(/\}/gu)?.length ?? 0); continue; }
    if (/\benvironment\s*=\s*\{/u.test(line)) {
      retained.push(`${line.slice(0, line.indexOf("="))}= <environment omitted>`);
      depth = Math.max(0, (line.match(/\{/gu)?.length ?? 0) - (line.match(/\}/gu)?.length ?? 0));
    } else retained.push(line);
  }
  return retained.join("\n");
}

export function ownedObservationIdentity(path) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.()) {
    throw new TypeError("observation artifact must be an owned regular single-link file");
  }
  const bytes = readFileSync(path);
  return { path: resolve(path), bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function observeOwnedAppRoot(rootPid, { artifactRoot, probePath, bundlePath, timeoutMs }) {
  const observed = await recordOwnedObservation([probePath, "--identity", String(rootPid)], { artifactRoot, ...(timeoutMs===undefined?{}:{timeoutMs}) });
  if (observed.raw.exitCode !== 0 || observed.raw.timedOut || observed.raw.outputTruncated || observed.raw.observerCleanup?.status !== "pass") {
    throw new Error("owned app root public identity observation failed");
  }
  return { identity: verifyOwnedAppRootIdentity(JSON.parse(observed.raw.stdout), bundlePath), reference: observed.reference };
}

export async function recoverOwnedRootForCleanup({ artifactRoot, probePath, bundlePath, executablePath, dispatchAtMs,
  observe = recordOwnedObservation, verifyRoot = observeOwnedAppRoot }) {
  if (!isAbsolute(bundlePath) || !isAbsolute(executablePath) || !Number.isFinite(dispatchAtMs)) return {status:'blocked',reason:'exact application metadata and dispatch window required'};
  // NSWorkspace is public application metadata. No global argv or process-name
  // regex is read. Nil NSURL bridges may unwrap to nonstrings on macOS.
  const script = `ObjC.import('AppKit');const matches=[];const apps=$.NSWorkspace.sharedWorkspace.runningApplications;for(let i=0;i<apps.count;i++){const a=apps.objectAtIndex(i);const b=a.bundleURL?ObjC.unwrap(a.bundleURL.path):null;const e=a.executableURL?ObjC.unwrap(a.executableURL.path):null;if(typeof b==='string'&&typeof e==='string'&&b===${JSON.stringify(bundlePath)}&&e===${JSON.stringify(executablePath)})matches.push({pid:Number(a.processIdentifier),bundlePath:b,executablePath:e});}JSON.stringify(matches);`;
  const lookup = await observe(['/usr/bin/osascript','-l','JavaScript','-e',script], { artifactRoot });
  let rows;try{rows=JSON.parse(lookup.raw.stdout);}catch{rows=null;}
  const pids = Array.isArray(rows) ? rows.filter(row=>row?.bundlePath===bundlePath&&row?.executablePath===executablePath).map(row=>row.pid) : [];
  if (lookup.raw.exitCode !== 0 || lookup.raw.timedOut || lookup.raw.outputTruncated || lookup.raw.observerCleanup?.status !== "pass" ||
    pids.length !== 1 || !Number.isSafeInteger(pids[0]) || pids[0] <= 0) {
    return { status: "blocked", reason: "exact owned executable lookup did not identify one app root", lookup: lookup.reference };
  }
  try {
    const root = await verifyRoot(pids[0], { artifactRoot, probePath, bundlePath });
    const startedAtMs = root.identity.startSeconds * 1000 + root.identity.startMicroseconds / 1000;
    if (root.identity.pid !== pids[0] || root.identity.uid !== process.getuid() ||
        !Number.isSafeInteger(root.identity.startSeconds) || !Number.isSafeInteger(root.identity.startMicroseconds) ||
        root.identity.startMicroseconds < 0 || root.identity.startMicroseconds >= 1000000 ||
        root.identity.executablePath !== executablePath || startedAtMs < dispatchAtMs || startedAtMs > Date.now()) {
      throw new Error("exact executable identity did not bind this launch window");
    }
    return { status: "pass-for-cleanup-only", ...root, lookup: lookup.reference,
      limitation: "Not nonce readiness, cold-start timing, resource attribution or native performance evidence" };
  } catch (error) { return { status: "blocked", reason: String(error), lookup: lookup.reference }; }
}

function requireOwnedArtifactRoot(artifactRoot) {
  if (!isAbsolute(artifactRoot)) throw new TypeError("absolute owned observation root required");
  const stat = lstatSync(artifactRoot);
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o700) {
    throw new TypeError("observation root must be a private owned mode-700 directory");
  }
}

export function captureOwnedBuildEnvironment(environment){
  if(environment===undefined)return undefined;
  environment=structuredClone(environment);
  const allowed=['CARGO_TARGET_DIR','CARGO_HOME','RUSTUP_HOME','CARGO_NET_OFFLINE','CARGO_BUILD_JOBS','CARGO_INCREMENTAL','TAURI_ENV_TARGET_TRIPLE'];
  if(!environment||Array.isArray(environment)||Object.keys(environment).some(key=>!allowed.includes(key))||Object.values(environment).some(value=>typeof value!=='string'))throw new TypeError('bounded approved build environment required');
  const values=Object.fromEntries(Object.entries(environment).sort(([a],[b])=>a.localeCompare(b))),directories=[];
  for(const key of ['CARGO_TARGET_DIR','CARGO_HOME','RUSTUP_HOME']){
    const path=values[key];if(path===undefined)continue;
    if(!isAbsolute(path)||resolve(path)!==path||realpathSync(path)!==path)throw new TypeError('build environment directory alias');
    const stat=lstatSync(path);
    if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid()||(stat.mode&0o022)!==0)throw new TypeError('unsafe owned build environment directory');
    directories.push({key,path,dev:stat.dev,ino:stat.ino,uid:stat.uid,mode:stat.mode});
  }
  if((values.CARGO_NET_OFFLINE!==undefined&&values.CARGO_NET_OFFLINE!=='true')||(values.CARGO_BUILD_JOBS!==undefined&&values.CARGO_BUILD_JOBS!=='1')||(values.CARGO_INCREMENTAL!==undefined&&values.CARGO_INCREMENTAL!=='0')||(values.TAURI_ENV_TARGET_TRIPLE!==undefined&&values.TAURI_ENV_TARGET_TRIPLE!=='aarch64-apple-darwin'))throw new TypeError('unsupported approved build environment value');
  return {values,directories};
}

export async function recordOwnedObservation(command, { artifactRoot, timeoutMs = 5_000, signal, nativeRunBinding, buildEnvironment } = {}) {
  requireOwnedArtifactRoot(artifactRoot);
  const capturedBuildEnvironment=captureOwnedBuildEnvironment(buildEnvironment);
  const capturedNativeRunBinding = nativeRunBinding === undefined ? undefined : structuredClone(nativeRunBinding);
  if (capturedNativeRunBinding !== undefined && (capturedNativeRunBinding === null || typeof capturedNativeRunBinding !== 'object' ||
      Array.isArray(capturedNativeRunBinding) || Object.keys(capturedNativeRunBinding).sort().join(',') !== 'reportNonce,rootPid' ||
      typeof capturedNativeRunBinding.reportNonce !== 'string' || !/^[A-Za-z0-9-]{1,128}$/u.test(capturedNativeRunBinding.reportNonce) ||
      !Number.isSafeInteger(capturedNativeRunBinding.rootPid) || capturedNativeRunBinding.rootPid <= 0 || capturedNativeRunBinding.rootPid > 0x7fffffff)) {
    throw new TypeError('bounded exact native nonce/root binding required before command execution');
  }
  if (!Array.isArray(command) || command.length === 0 || command.some(item => typeof item !== "string") ||
    !Number.isFinite(timeoutMs) || timeoutMs <= 0 || (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new TypeError("bounded exact observation command and optional AbortSignal required");
  }
  const raw = { command, executionCommand: ["rtk", "proxy", ...command], startedAtMs: Date.now(),
    monotonicClock: 'node-process-hrtime-nanoseconds', startedAtMonotonicNs: process.hrtime.bigint().toString(),
    firstStdoutAtMs: null, firstStdoutAtMonotonicNs: null,
    stdout: "", stderr: "", timedOut: false, observerAborted: false, outputTruncated: false, exitCode: null, signal: null };
  if (capturedNativeRunBinding !== undefined) raw.nativeRunBinding = capturedNativeRunBinding;
  if(capturedBuildEnvironment!==undefined)raw.buildEnvironment=capturedBuildEnvironment;
  await new Promise(resolveRun => {
    if (signal?.aborted) { raw.observerAborted = true; raw.observerNotStarted = true; resolveRun(); return; }
    const env={...privateObservationEnvironment(artifactRoot),...capturedBuildEnvironment?.values};
    if(capturedBuildEnvironment?.values.CARGO_HOME)env.PATH=join(capturedBuildEnvironment.values.CARGO_HOME,'bin')+':'+env.PATH;
    const child = spawn("rtk", ["proxy", ...command], { env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    raw.observerProcessGroup = child.pid;
    const stopOwnedObserver = () => {
      try {
        if (process.platform === "win32") child.kill("SIGKILL");
        else process.kill(-child.pid, "SIGKILL");
      } catch (error) { if (error.code !== "ESRCH") raw.observerStopError = String(error); }
    };
    const timeout = setTimeout(() => {
      raw.timedOut = true; stopOwnedObserver();
    }, timeoutMs);
    const abort = () => { raw.observerAborted = true; stopOwnedObserver(); };
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    for (const key of ["stdout", "stderr"]) {
      child[key].setEncoding("utf8");
      child[key].on("data", chunk => {
        if (key === 'stdout' && chunk.length > 0 && raw.firstStdoutAtMonotonicNs === null) {
          raw.firstStdoutAtMs = Date.now();
          raw.firstStdoutAtMonotonicNs = process.hrtime.bigint().toString();
        }
        if (Buffer.byteLength(raw[key]) + Buffer.byteLength(chunk) > MAX_OUTPUT) {
          raw.outputTruncated = true; stopOwnedObserver(); return;
        }
        raw[key] += chunk;
      });
    }
    child.once("error", error => { raw.spawnError = String(error); });
    child.once("close", (code, terminalSignal) => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      raw.exitCode = code; raw.signal = terminalSignal;
      raw.observerReapedAtMs=Date.now();raw.observerProcessReaped=true;resolveRun();
    });
  });
  raw.observerCleanup = { status: "blocked", api: "kill:signal-zero-owned-process-group", pgid: raw.observerProcessGroup, attempts: [] };
  if (raw.observerNotStarted) raw.observerCleanup.status = 'not-started';
  if (process.platform !== "win32" && Number.isInteger(raw.observerProcessGroup)) {
    // An aborted RTK observer can close before its killed descendants have
    // been reaped by the OS. Keep waiting for the same group's actual ESRCH;
    // a longer cleanup-only deadline never changes timeout/abort evidence.
    const cleanupDeadlineMs=raw.observerAborted||raw.timedOut ? 2000 : 250;
    raw.observerCleanup.deadlineMs=cleanupDeadlineMs;
    const deadline = Date.now() + cleanupDeadlineMs;
    do {
      try {
        process.kill(-raw.observerProcessGroup, 0);
        raw.observerCleanup.attempts.push({ atMs: Date.now(), result: "group-present", errno: null });
      }
      catch (error) {
        raw.observerCleanup.errno = error.errno === -3 || error.code === "ESRCH" ? 3 : null;
        raw.observerCleanup.attempts.push({ atMs: Date.now(), result: error.code, errno: raw.observerCleanup.errno });
        if (error.code === "ESRCH") { raw.observerCleanup.status = "pass"; break; }
      }
      if (Date.now() < deadline) await wait(10);
    } while (Date.now() < deadline);
  }
  raw.finishedAtMs = Date.now();
  if(capturedBuildEnvironment!==undefined){
    try{raw.buildEnvironmentAfter=captureOwnedBuildEnvironment(capturedBuildEnvironment.values);}
    catch(error){raw.buildEnvironmentAfterError=String(error);}
  }
  raw.finishedAtMonotonicNs = process.hrtime.bigint().toString();
  if (command[0] === "/bin/launchctl") {
    raw.stdout = redactOwnedLaunchctlEnvironments(raw.stdout);
    raw.outputRedactions = ["launchctl-environment-blocks"];
  }
  const path = join(artifactRoot, `command-${randomUUID()}.json`);
  writeFileSync(path, `${JSON.stringify(raw, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return { raw, reference: ownedObservationIdentity(path) };
}

// Failures keep every completed command and a partial snapshot. They are not
// filtered out or relabelled as lower-memory/zero-CPU passing observations.
export async function collectOwnedXpcSnapshot(options = {}) {
  return collectOwnedXpcSnapshotContent(options, true);
}

// Retains a complete SDK/domain bracket before phase admission. Its result is
// unclassified inventory evidence, never a passing native run or performance.
export async function collectOwnedXpcInventorySnapshot(options = {}) {
  return collectOwnedXpcSnapshotContent(options, false);
}

async function collectOwnedXpcSnapshotContent({
  rootPid, rootIdentity, bundlePath, probePath, artifactRoot, previous, maximumSpanMs = 3_000,
  observe = recordOwnedObservation, reportNonce, managedRuntime, deadlineAtMonotonicNs,
} = {}, requireWebContent) {
  requireOwnedArtifactRoot(artifactRoot);
  const snapshot = { schemaVersion: "phase-e-owned-xpc-snapshot-v2", bundlePath, rootIdentity, instances: [] };
  const nativeRunBinding = reportNonce === undefined ? undefined : {reportNonce, rootPid};
  if (reportNonce !== undefined) snapshot.reportNonce = reportNonce;
  const commandReferences = [];
  let runtimeDeadline;
  const remainingMs=()=>{
    if(runtimeDeadline===undefined)return 5000;
    const remaining=BigInt(runtimeDeadline)-process.hrtime.bigint();
    if(remaining<=0n)throw new TypeError('managed runtime original preparation deadline elapsed');
    return Math.min(5000,Number(remaining)/1_000_000);
  };
  const call = async (key, command) => {
    const timeoutMs=remainingMs();
    const result = await observe(command, { artifactRoot, timeoutMs, ...(nativeRunBinding ? {nativeRunBinding} : {}) });
    commandReferences.push(result.reference);
    if (key) snapshot[key] = result.reference;
    if (result.raw.exitCode !== 0 || result.raw.timedOut || result.raw.outputTruncated || result.raw.observerCleanup?.status !== "pass") {
      throw new Error("owned observation command failed, timed out or exceeded its output bound");
    }
    return result;
  };
  let summary;
  const captureRuntime=(key,stage=key)=>{
    if(!managedRuntime)return;
    const timing={stage,monotonicClock:'node-process-hrtime-nanoseconds',startedAtMonotonicNs:String(process.hrtime.bigint()),readyIdleOrRssEvidence:false,status:'blocked'};
    snapshot.managedRuntimeTimings.push(timing);
    try{
      const value=captureManagedRuntime({...managedRuntime,reportNonce,deadlineAtMonotonicNs:runtimeDeadline});
      const path=join(artifactRoot,`managed-runtime-${randomUUID()}.json`);
      writeFileSync(path,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
      snapshot[key]=ownedObservationIdentity(path);remainingMs();timing.status='verified';
    }catch(error){snapshot.managedRuntimeFailure={stage:key,reason:String(error)};if(stage==='cold-preparation')throw error;}
    finally{timing.finishedAtMonotonicNs=String(process.hrtime.bigint());timing.elapsedMonotonicNs=String(BigInt(timing.finishedAtMonotonicNs)-BigInt(timing.startedAtMonotonicNs));}
  };
  try {
    if(managedRuntime){
      if(deadlineAtMonotonicNs!==undefined&&(typeof deadlineAtMonotonicNs!=='string'||!/^[0-9]{1,24}$/.test(deadlineAtMonotonicNs)))throw new TypeError('bounded original monotonic deadline required');
      const preparationLimit=process.hrtime.bigint()+15_000_000_000n;
      runtimeDeadline=String(deadlineAtMonotonicNs===undefined?preparationLimit:BigInt(deadlineAtMonotonicNs)<preparationLimit?BigInt(deadlineAtMonotonicNs):preparationLimit);
      snapshot.managedRuntimeTimings=[];
      snapshot.managedRuntimePreparation={deadlineAtMonotonicNs:runtimeDeadline,maximumPreparationMs:15000,readyIdleOrRssEvidence:false};
      captureRuntime('managedRuntimePreparationCapture','cold-preparation');
    }
    const root = await call("rootBefore", [probePath, "--identity", String(rootPid)]);
    snapshot.rootIdentity ??= JSON.parse(root.raw.stdout);
    const domain = await call("domainBefore", ["/bin/launchctl", "print", `pid/${rootPid}`]);
    const parseDomain = requireWebContent ? parseLaunchctlPidDomain : parseLaunchctlPidDomainInventory;
    const inventory = parseDomain(domain.raw.stdout, { rootIdentity: snapshot.rootIdentity, bundlePath });
    // Services are independent reads within one domain bracket. Await every
    // observer even if one fails so no background command or raw artifact is
    // abandoned. Resource collection begins only after the entire stage ends.
    const services = await Promise.allSettled(inventory.instances.map(async item => {
      const observed = await call(null, ["/bin/launchctl", "print", `pid/${rootPid}/${item.label}`]);
      return { ...item, service: observed.reference };
    }));
    snapshot.instances = services.filter(item => item.status === "fulfilled").map(item => item.value);
    const failures = services.filter(item => item.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(item => item.reason), "owned service observation stage failed");
    const seeds = [rootPid, ...inventory.instances.map(item => item.pid).sort((a,b) => a-b)];
    captureRuntime('managedRuntimeBefore');
    await call("resources", [probePath, "--owned-resources", ...seeds.map(String)]);
    captureRuntime('managedRuntimeAfter');
    await call("domainAfter", ["/bin/launchctl", "print", `pid/${rootPid}`]);
    await call("rootAfter", [probePath, "--identity", String(rootPid)]);
    const verifySnapshot = requireWebContent ? verifyOwnedXpcSnapshot : verifyOwnedXpcInventorySnapshot;
    summary = verifySnapshot(snapshot, { artifactRoot, probePath, previous, maximumSpanMs, deadlineAtMonotonicNs:runtimeDeadline,diagnostics:snapshot });
  } catch (error) {
    snapshot.executionError = String(error);
    summary = { status: "blocked", reason: String(error), rootPid, timestampMs: Date.now(),...(reportNonce===undefined?{}:{reportNonce}) };
    if(error.cleanupOnlyOwnership){summary.cleanupOnlyOwnership=error.cleanupOnlyOwnership;snapshot.cleanupOnlyOwnership=error.cleanupOnlyOwnership;}
  }
  const path = join(artifactRoot, `snapshot-${randomUUID()}.json`);
  writeFileSync(path, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  return { summary, snapshot, snapshotIdentity: ownedObservationIdentity(path), commandReferences };
}

async function main() {
  const args = {};
  for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i]] = process.argv[i + 1];
  const count = Number(args["--samples"] ?? 2);
  const intervalMs = Number(args["--interval-ms"] ?? 250);
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000 || !Number.isFinite(intervalMs) || intervalMs < 1) {
    throw new TypeError("bounded positive sample count and interval required");
  }
  const artifactRoot = resolve(args["--artifact-root"]); requireOwnedArtifactRoot(artifactRoot);
  const runs = []; let previous; let rootIdentity;
  for (let index = 0; index < count; index++) {
    const start = Date.now();
    const run = await collectOwnedXpcSnapshot({ rootPid: Number(args["--root-pid"]), rootIdentity,
      bundlePath: resolve(args["--bundle"]), probePath: resolve(args["--probe"]), artifactRoot, previous });
    rootIdentity ??= run.snapshot.rootIdentity;
    previous = run.summary.status === "pass" ? run.summary : undefined;
    runs.push(run);
    if (index + 1 < count) await wait(Math.max(1, intervalMs - (Date.now() - start)));
  }
  const result = { schemaVersion: "phase-e-owned-resource-smoke-v1", status: runs.every(run => run.summary.status === "pass") ? "pass" : "blocked",
    formalPerformancePass: false, completeOwnershipGatePass: false, runs };
  const path = join(artifactRoot, `resource-smoke-${randomUUID()}.json`);
  writeFileSync(path, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  process.stdout.write(`${JSON.stringify({ status: result.status, path, samples: runs.length, reasons: runs.filter(r => r.summary.status !== "pass").map(r => r.summary.reason) })}\n`);
  if (result.status !== "pass") process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) main().catch(error => {
  process.stderr.write(`${error}\n`); process.exitCode = 1;
});
