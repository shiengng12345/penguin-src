import {readSampleJournal} from './broker-phase-e-sample-journal.mjs';
import {verifyNormalAppFormalActivity} from './broker-phase-e-normal-activity.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { nativeBirthAnchor } from './broker-phase-e-full-startup.mjs';
import { normalAppMeasurementDescriptor,normalAppResourceBoundary,normalAppQuery } from '../e2e/phase-e-normal-protocol.mjs';
import { normalAppQuitScript } from './broker-phase-e-normal-lifecycle.mjs';
import { isVerifiedXpcProcessExit, readBoundOwnedBytes, readBoundOwnedJson, readBoundXpcCommand,
  samePublicProcessIdentity, verifyOwnedAppRootIdentity, verifyOwnedParallelLifecycle,
  verifyOwnedXpcInventorySnapshot } from './broker-phase-e-xpc-ownership.mjs';

export const NATIVE_OWNERSHIP_HELPERS = Object.freeze([
  'scripts/broker-phase-e-native-ownership.mjs', 'scripts/broker-phase-e-xpc-ownership.mjs',
  'scripts/broker-phase-e-owned-sampler.mjs', 'scripts/broker-phase-e-native-run.mjs',
  'scripts/broker-phase-e-native.mjs', 'scripts/broker-phase-e-public-process-probe.c',
  'scripts/broker-phase-e-native-ready-observer.mjs',
  'scripts/broker-phase-e-full-startup.mjs', 'scripts/broker-phase-e-full-startup-seed.mjs',
  'scripts/broker-phase-e-full-startup-run.mjs', 'scripts/broker-phase-e-m2-admission.mjs',
  'scripts/broker-phase-e-m2-content.mjs','scripts/broker-phase-e-sample-journal.mjs',
  'scripts/broker-phase-e-normal-run.mjs','scripts/broker-phase-e-normal-control.mjs','scripts/broker-phase-e-normal-fixture.mjs',
  'scripts/broker-phase-e-normal-lifecycle.mjs','scripts/broker-phase-e-normal-activity.mjs','scripts/broker-phase-e-normal-entry.mjs',
  'e2e/phase-e-normal-protocol.mjs','e2e/phase-e-normal-protocol.d.mts','src/diagnostics/phase-e-normal-observer.ts','vite.phase-e-normal.config.ts',
  'e2e/broker-panel-harness.tsx', 'e2e/phase-e-frame-window.mjs', 'e2e/phase-e-measurement-mode.mjs', 'e2e/phase-e-measurement-mode.d.mts',
]);
const verifiedSeries = new WeakSet();
const verifiedReadiness = new WeakMap();
const verifiedNativePhases = new WeakMap();
const verifiedResourceBoundaries = new WeakMap();
const check = (condition, message) => { if (!condition) throw new TypeError(message); };
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
const json = value => JSON.stringify(canonical(value));
export const nativeOwnedRawFingerprint = value => createHash('sha256').update(json(value)).digest('hex');
const within = (parent, path) => { const r=relative(parent,path);return r!==''&&!r.startsWith('..'+sep)&&r!=='..'&&!isAbsolute(r); };

function readCandidateFile(reference, { sourceRoot, expectedPath, maximumBytes = 128 * 1024 * 1024 } = {}) {
  check(reference && typeof reference.path==='string' && Number.isSafeInteger(reference.bytes) && reference.bytes>0 &&
    reference.bytes<=maximumBytes && /^[0-9a-f]{64}$/.test(reference.sha256??''), 'bounded candidate file identity required');
  const root=resolve(sourceRoot), path=resolve(root,reference.path), uid=process.getuid?.();
  const rootStat=lstatSync(root);
  check(rootStat.isDirectory()&&!rootStat.isSymbolicLink()&&rootStat.uid===uid,'candidate source root must be an owned nonsymlink directory');
  check(within(root,path) && (!expectedPath || path===resolve(root,expectedPath)), 'candidate file does not bind the expected source path');
  let current=root;
  for(const part of relative(root,path).split(sep).slice(0,-1)){
    current=join(current,part);const s=lstatSync(current);
    check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===uid,'candidate file parent is not an owned nonsymlink directory');
  }
  const s=lstatSync(path);check(s.isFile()&&!s.isSymbolicLink()&&s.nlink===1&&s.uid===uid&&s.size===reference.bytes,
    'candidate file is not an owned regular single-link identity');
  check(within(realpathSync(root),realpathSync(path)),'candidate file resolves outside its source root');
  const bytes=readFileSync(path), after=lstatSync(path);
  check(after.isFile()&&!after.isSymbolicLink()&&after.nlink===1&&after.uid===uid&&after.ino===s.ino&&after.dev===s.dev&&
    after.mtimeMs===s.mtimeMs&&after.ctimeMs===s.ctimeMs&&after.size===s.size&&bytes.length===reference.bytes,
    'candidate file changed while reading');
  check(createHash('sha256').update(bytes).digest('hex')===reference.sha256,'candidate file SHA256 mismatch');
  return { path, bytes };
}

export function verifyNativeCandidateFile(reference, options) { return readCandidateFile(reference, options).path; }

export function readNativeOwnedSeries(reference, options) {
  const { bytes }=readCandidateFile(reference,{sourceRoot:options.sourceRoot,maximumBytes:16*1024*1024});
  return verifyNativeOwnedSeries(JSON.parse(bytes.toString('utf8')),options);
}

export function readNativeCandidateJson(reference, options) {
  const { bytes }=readCandidateFile(reference,{...options,maximumBytes:16*1024*1024});
  return JSON.parse(bytes.toString('utf8'));
}

export function writeNativeOwnedSeriesPacket({ ownershipSetup, rawRuns, artifact, launchBundle, parallel,
  sourceRoot, resolveExecutable } = {}) {
  check(ownershipSetup && Array.isArray(rawRuns) && rawRuns.length>0,'current native setup and complete raw runs required');
  const packet={schemaVersion:'phase-e-native-process-ownership-v2',subject:'penguin-tauri-native-app',
    scope:'tauri-app-plus-webkit-xpc',artifactRoot:ownershipSetup.artifactRoot,artifact,launchBundle,
    helperInputs:ownershipSetup.helperInputs,
    probe:{executable:ownershipSetup.probe,source:ownershipSetup.source,compiler:ownershipSetup.compiler},parallel,
    runs:rawRuns.map(run=>({reportNonce:run.reportNonce,reportArtifact:run.reportArtifact}))};
  const verification=verifyNativeOwnedSeries(packet,{sourceRoot,rawRuns,artifact,launchBundle,resolveExecutable});
  const path=join(packet.artifactRoot,`native-series-ownership-${randomUUID()}.json`);
  const bytes=Buffer.from(JSON.stringify(packet,null,2)+'\n');
  writeFileSync(path,bytes,{flag:'wx',mode:0o600});
  return {status:'verified-native-series-content-only',formalM2Pass:false,verification,
    evidence:{path,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}};
}

export function verifyNativeOwnedParallel(parallel,{sourceRoot,artifact,resolveExecutable=realpathSync}={}) {
  const controlRoot=verifyRoot(parallel?.artifactRoot,sourceRoot);
  const controlProbe=probe(parallel?.probe,{sourceRoot,artifactRoot:controlRoot});
  const packet=readBoundOwnedJson(parallel?.evidence,{artifactRoot:controlRoot});
  const verified=verifyOwnedParallelLifecycle(packet,{artifactRoot:controlRoot,probePath:controlProbe.path,resolveExecutable});
  check(controlProbe.compiledAtMs<=verified.observationStartedAtMs,'parallel public observer must be compiled before use');
  check(Array.isArray(parallel.bundleArtifacts)&&parallel.bundleArtifacts.length===2,
    'exactly both independent control bundle artifacts required');
  check(Array.isArray(parallel.helperInputs)&&parallel.helperInputs.length===NATIVE_OWNERSHIP_HELPERS.length,
    'complete frozen parallel control helper inputs required');
  for(const name of NATIVE_OWNERSHIP_HELPERS){
    const matches=parallel.helperInputs.filter(ref=>resolve(sourceRoot,ref?.path??'')===join(sourceRoot,name));
    check(matches.length===1,'parallel control helper is missing or duplicated');
    verifyNativeCandidateFile(matches[0],{sourceRoot,expectedPath:name,maximumBytes:16*1024*1024});
  }
  for(const role of packet.roles){
    const refs=parallel.bundleArtifacts.filter(row=>row.role===role.role);
    check(refs.length===1,'both independent control bundle artifacts required');
    verifyNativeCandidateFile(refs[0].executable,{sourceRoot,expectedPath:join(role.bundlePath,'Contents/MacOS/penguin')});
    verifyNativeCandidateFile(refs[0].infoPlist,{sourceRoot,expectedPath:join(role.bundlePath,'Contents/Info.plist')});
    check(refs[0].executable.bytes===artifact.bytes&&refs[0].executable.sha256===artifact.sha256,
      'parallel control executable is from another native candidate');
  }
  return verified;
}

function command(reference, expectedCommand, { artifactRoot, earliest = 0, latest = Infinity, expectedExit = 0 }) {
  const raw=readBoundXpcCommand(reference,{artifactRoot,expectedCommand});
  check(json(raw.executionCommand)===json(['rtk','proxy',...expectedCommand]) && raw.timedOut===false && raw.outputTruncated===false && raw.exitCode===expectedExit,
    'owned series command failed, timed out, truncated or changed its exact execution argv');
  check(Number.isSafeInteger(raw.observerProcessGroup)&&raw.observerProcessGroup>0 && raw.observerCleanup?.status==='pass' &&
    raw.observerCleanup.api==='kill:signal-zero-owned-process-group' && raw.observerCleanup.pgid===raw.observerProcessGroup && raw.observerCleanup.errno===3,
    'owned series observer process group exit is unproved');
  check(Number.isFinite(raw.startedAtMs)&&Number.isFinite(raw.finishedAtMs)&&raw.startedAtMs>=earliest &&
    raw.finishedAtMs>=raw.startedAtMs&&raw.finishedAtMs<=latest,'owned series observation time is outside its run');
  return raw;
}

// This proves the content of the independent observer and its immutable IPC
// prefix. Public App/XPC ownership and the full M2 candidate remain separate.
export function verifyNativeReadinessObservation(observation, {
  sourceRoot, artifactRoot, reportArtifact, reportNonce, rootPid,
  dispatchAtMs, dispatchAtMonotonicNs, finalAtMs, finalAtMonotonicNs,
} = {}) {
  const worker = verifyNativeCandidateFile(observation?.workerInput, {
    sourceRoot, expectedPath: 'scripts/broker-phase-e-native-ready-observer.mjs', maximumBytes: 1024 * 1024,
  });
  check(typeof observation.reportFile === 'string' && isAbsolute(observation.reportFile) &&
    Number.isInteger(observation.timeoutMs) && observation.timeoutMs > 0 && observation.timeoutMs <= 60000,
    'bounded exact independent readiness observer inputs required');
  check(typeof reportNonce === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(reportNonce) &&
    Number.isSafeInteger(rootPid) && rootPid > 0 && Number.isSafeInteger(dispatchAtMs) &&
    Number.isSafeInteger(finalAtMs) && finalAtMs >= dispatchAtMs,
    'complete readiness native nonce, root and run window required');
  const argv = [process.execPath, worker, '--report-file', observation.reportFile,
    '--report-nonce', reportNonce, '--artifact-root', artifactRoot, '--timeout-ms', String(observation.timeoutMs)];
  const raw = command(observation.evidence, argv, {artifactRoot, earliest: dispatchAtMs, latest: finalAtMs});
  check(raw.signal === null && raw.observerAborted === false && !raw.spawnError && !raw.observerStopError,
    'readiness observer did not complete without interruption');
  const ns = value => {
    check(typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value), 'canonical positive readiness monotonic nanoseconds required');
    return BigInt(value);
  };
  const dispatch = ns(dispatchAtMonotonicNs), final = ns(finalAtMonotonicNs);
  const started = ns(raw.startedAtMonotonicNs), first = ns(raw.firstStdoutAtMonotonicNs), finished = ns(raw.finishedAtMonotonicNs);
  check(raw.monotonicClock === 'node-process-hrtime-nanoseconds' &&
    dispatch <= started && started <= first && first <= finished && finished <= final &&
    Number.isSafeInteger(raw.firstStdoutAtMs) && raw.startedAtMs <= raw.firstStdoutAtMs && raw.firstStdoutAtMs <= raw.finishedAtMs,
    'readiness command lacks an ordered actual first-stdout boundary');
  const attempts = raw.observerCleanup.attempts;
  const last = Array.isArray(attempts) ? attempts.at(-1) : null;
  check(last?.result === 'ESRCH' && last.errno === 3 &&
    Number.isFinite(last.atMs) && last.atMs >= raw.firstStdoutAtMs && last.atMs <= raw.finishedAtMs,
    'readiness observer lacks an actual terminal process-group exit attempt');
  const body = JSON.parse(raw.stdout);
  check(body?.schemaVersion === 'phase-e-native-readiness-observation-v1' && body.status === 'ready-observed' &&
    body.scope === 'independent-readiness-observation-only' && body.formalM2Pass === false && body.processOwnershipPass === false &&
    body.reportNonce === reportNonce && body.reportFile === observation.reportFile &&
    body.monotonicClock === raw.monotonicClock,
    'readiness command output does not bind this independent native observation');
  check(Number.isSafeInteger(body.workerPid) && body.workerPid > 0 && body.workerPid !== rootPid &&
    Number.isSafeInteger(body.workerParentPid) && body.workerParentPid > 0 &&
    (body.workerPid === raw.observerProcessGroup || body.workerParentPid === raw.observerProcessGroup),
    'independent readiness worker does not bind the recorded observer group');
  const workerStarted = ns(body.startedAtMonotonicNs), ready = ns(body.readyObservedAtMonotonicNs), workerFinished = ns(body.finishedAtMonotonicNs);
  check(started <= workerStarted && workerStarted <= ready && ready <= workerFinished && workerFinished <= first &&
    ready - workerStarted <= BigInt(observation.timeoutMs) * 1000000n,
    'independent readiness is outside the actual command or its deadline');
  check(Number.isSafeInteger(body.readyObservedAtMs) && body.readyObservedAtMs >= raw.startedAtMs &&
    body.readyObservedAtMs <= raw.firstStdoutAtMs,
    'independent readiness wall time is outside its recorded observation');
  for (const ref of [observation.evidence, body.reportPrefix, reportArtifact]) {
    const stat = lstatSync(ref?.path ?? '');
    check((stat.mode & 0o777) === 0o600, 'readiness originals must remain private mode-600 files');
  }
  check(typeof body.reportPrefix?.path === 'string' &&
    /^native-ready-prefix-[0-9a-f-]{36}\.jsonl$/.test(relative(resolve(artifactRoot), resolve(body.reportPrefix.path))),
    'readiness prefix does not bind its exact owned original path');
  const prefix = readBoundOwnedBytes(body.reportPrefix, {artifactRoot, maximumBytes: 8 * 1024 * 1024});
  const report = readBoundOwnedBytes(reportArtifact, {artifactRoot, maximumBytes: 8 * 1024 * 1024});
  check(prefix.at(-1) === 10 && report.at(-1) === 10 && report.length >= prefix.length &&
    report.subarray(0, prefix.length).equals(prefix), 'readiness prefix differs from complete native IPC original bytes');
  const parse = bytes => new TextDecoder('utf-8', {fatal: true}).decode(bytes).split('\n').filter(Boolean).map(line => JSON.parse(line));
  const rows = parse(prefix), all = parse(report);
  check(all.length > 0 && all.every(row => row && typeof row.kind === 'string' && row.kind !== '' &&
    row.reportNonce === reportNonce && row.phase === 'E' &&
    row.stage === 'E1' && row.environment === 'native-macos' && row.kind !== 'blocked' && row.status !== 'blocked' && row.status !== 'fail'),
    'readiness original contains a different, failed or invalid native IPC message');
  const starts = all.filter(row => row.kind === 'native-process-started'), readies = all.filter(row => row.kind === 'ready'), finals = all.filter(row => row.kind === 'final');
  check(starts.length === 1 && readies.length === 1 && finals.length === 1 && starts[0].result?.pid === rootPid &&
    all.indexOf(starts[0]) < all.indexOf(readies[0]) && all.indexOf(readies[0]) < all.indexOf(finals[0]) &&
    rows.filter(row => row.kind === 'ready').length === 1 && !rows.some(row => row.kind === 'final') &&
    json(readies[0]) === json(body.readyMessage), 'independent readiness prefix or complete IPC startup/ready/final content differs');
  const message = readies[0];
  const normal=message.result?.measurement?.surface==='normal-App'&&json(message.result.measurement)===json(normalAppMeasurementDescriptor(message.result.measurement.mode))&&
    message.claimClass==='diagnostic'&&message.result.buildProfile==='release'&&message.result.endpoint==='normal-App-module-navigation-second-paint'&&message.result.documentVisibility==='visible';
  check((normal||(message.result?.measurement?.surface!=='normal-App' && message.claimClass === 'reference-performance' && message.result?.subject === 'penguin-tauri-native-app' &&
    message.result.buildProfile === 'release' && message.result.referenceMachine === true)) &&
    Number.isFinite(message.result.webviewReadyAtEpochMs) && message.result.webviewReadyAtEpochMs > 0 &&
    message.result.webviewReadyAtEpochMs <= Number.MAX_SAFE_INTEGER && message.result.webviewReadyAtEpochMs >= dispatchAtMs &&
    message.result.webviewReadyAtEpochMs <= body.readyObservedAtMs,
    'independent readiness does not bind this Release run and its observed epoch');
  const proof = Object.freeze({scope: 'independent-readiness-content-only', formalM2Pass: false, processOwnershipPass: false,
    rootPid, reportNonce, readyObservedAtMs: body.readyObservedAtMs, readyObservedAtMonotonicNs: body.readyObservedAtMonotonicNs,
    readyReceivedAtMs: raw.firstStdoutAtMs, readyReceivedAtMonotonicNs: raw.firstStdoutAtMonotonicNs});
  const boundObservation = structuredClone(observation);
  const boundOptions = structuredClone({sourceRoot, artifactRoot, reportArtifact, reportNonce, rootPid,
    dispatchAtMs, dispatchAtMonotonicNs, finalAtMs, finalAtMonotonicNs});
  verifiedReadiness.set(proof, {dispatchAtMs, finalAtMs, dispatch, final, ready,
    revalidate: () => verifyNativeReadinessObservation(boundObservation, boundOptions)});
  return proof;
}

// Node command intervals and independent readiness share the hrtime axis.
// Mach resource ticks remain on their recorded SDK timebase and are never
// compared to Node hrtime. This scope does not close parallel/lifecycle or M2.
function validWorkflowIdentity(value){try{const identity=JSON.parse(value);return Array.isArray(identity)&&identity.length===3&&identity[0]==='e2e-connection'&&Number.isSafeInteger(identity[1])&&identity[1]>0&&typeof identity[2]==='string'&&identity[2].length>0;}catch{return false;}}
export function verifyNormalAppResourceReadiness(run,{artifactRoot,sourceRoot}) {
  const workflow=run.fullStartup?.workflowPrepared;
  check(workflow?.kind==='normal-workflow-prepared'&&workflow.result?.endpoint==='normal-Broker-1000-persistent-query-second-paint-v2'&&workflow.result.workspaceLifecycle==='retained-state-v2'&&json(workflow.result.query)===json(normalAppQuery())&&validWorkflowIdentity(workflow.result.configurationIdentity)&&workflow.result.connectionId==='e2e-connection'&&workflow.result.topicCount===1000&&workflow.result.dispatch==='real-tauri'&&Number.isFinite(workflow.result.completedAtMs)&&workflow.result.completedAtMs>=run.webviewReadyAtMs&&workflow.result.completedAtMs<=run.fullStartup.idleReadyAtMs&&run.reportMessages?.some(message=>json(message)===json(workflow)),'normal resource readiness lacks ORIGINAL genuine-gated mounted 1000-topic workflow');
  const boundary=normalAppResourceBoundary(run),original=readBoundOwnedJson(run.fullStartup.warmupEvidence,{artifactRoot});
  const embedded={...run.fullStartup.warmup};delete embedded.evidence;
  check(json(original)===json(embedded)&&original.reportNonce===run.reportNonce&&original.fixtureRoot===run.fullStartup.fixtureRoot,
    'normal resource readiness differs from original warmup artifact');
  const inventory=readBoundOwnedJson(original.postReadbackInventory,{artifactRoot});
  check(inventory.reportNonce===run.reportNonce&&inventory.rootIdentity.pid===run.processRootPid,'normal resource readiness original post-readback inventory differs');
  const formal=run.finalMessage?.result?.measurement?.surface==='normal-App'?verifyNormalAppFormalActivity(run,{sourceRoot,artifactRoot}):undefined;
  const proof=Object.freeze({...boundary,...(formal?{formalMeasurementEndAtMs:formal.finishedAtMs}:{}),scope:'normal-original-warmup-boundary-content-only',formalM2Pass:false});
  verifiedResourceBoundaries.set(proof,{run:structuredClone(run),artifactRoot,sourceRoot});return proof;
}

export function verifyNativeOwnedSnapshotPhase(snapshot, {readiness, resourceReadiness, previous, ...options} = {}) {
  snapshot = structuredClone(snapshot);
  const window = verifiedReadiness.get(readiness);
  check(window && snapshot?.rootIdentity?.pid === readiness.rootPid && snapshot.reportNonce === readiness.reportNonce,
    'native inventory requires the exact verified independent readiness root and run');
  const currentReady = window.revalidate();
  check(currentReady.readyObservedAtMonotonicNs === readiness.readyObservedAtMonotonicNs &&
    currentReady.readyObservedAtMs === readiness.readyObservedAtMs && window.ready === BigInt(currentReady.readyObservedAtMonotonicNs),
    'native phase readiness boundaries differ from revalidated originals');
  const prior = previous === undefined ? undefined : verifiedNativePhases.get(previous);
  const resource=resourceReadiness===undefined?null:verifiedResourceBoundaries.get(resourceReadiness);
  check(resourceReadiness===undefined||(resource&&resource.run.reportNonce===readiness.reportNonce&&resource.run.processRootPid===readiness.rootPid),
    'normal resource anchor must be independently bound to original warmup bytes');
  if(resource)check(json(verifyNormalAppResourceReadiness(resource.run,{artifactRoot:resource.artifactRoot,sourceRoot:resource.sourceRoot}))===json(resourceReadiness),'normal resource original boundary changed');
  const resourceReady=resource?BigInt(resourceReadiness.idleReadyAtMonotonicNs):window.ready;
  const resourceReadyAtMs=resource?resourceReadiness.idleReadyAtMs:readiness.readyObservedAtMs;
  check(previous === undefined || (prior && prior.readiness === readiness && prior.resourceReadiness===resourceReadiness),
    'native CPU baseline must be a verified phase from this exact readiness run');
  const actual = verifyOwnedXpcInventorySnapshot(snapshot, {...options, previous: prior?.inventory,
    expectedRunBinding: {reportNonce: readiness.reportNonce, rootPid: readiness.rootPid}});
  const started = BigInt(actual.observationStartedAtMonotonicNs), finished = BigInt(actual.observationFinishedAtMonotonicNs);
  const rootObservation = actual.observations.find(row => row.identity.pid === readiness.rootPid);
  check(rootObservation, 'complete native inventory is missing its public root resource identity');
  const identity = rootObservation.identity;
  const rootStartedAtMs = identity.startSeconds * 1000 + identity.startMicroseconds / 1000;
  check(started >= window.dispatch && finished <= window.final &&
    actual.observationStartedAtMs >= window.dispatchAtMs && actual.observationFinishedAtMs <= window.finalAtMs &&
    rootStartedAtMs >= window.dispatchAtMs && rootStartedAtMs <= actual.observationStartedAtMs,
    'native inventory clocks or public process start are outside the independently bound run');
  const phase = finished < resourceReady ? 'startup' : started >= resourceReady ? 'post-ready' : 'cross-ready';
  check(phase === 'startup' ? actual.observationFinishedAtMs <= resourceReadyAtMs :
    phase === 'post-ready' ? actual.observationStartedAtMs >= resourceReadyAtMs :
      actual.observationStartedAtMs <= resourceReadyAtMs && actual.observationFinishedAtMs >= resourceReadyAtMs,
    'native inventory paired wall clock contradicts the independent monotonic ready boundary');
  check(phase === 'startup' || actual.activeWebContent,
    'post-ready or cross-ready inventory requires active WebContent in both complete domain brackets');
  const performanceEligible=phase==='post-ready'&&(!resource||actual.observationFinishedAtMs<=resourceReadiness.formalMeasurementEndAtMs);
  const cpuPerformanceEligible = performanceEligible && actual.cpuStatus === 'verified-counter-delta' &&
    typeof actual.cpuObservationStartedAtMonotonicNs === 'string' &&
    BigInt(actual.cpuObservationStartedAtMonotonicNs) >= resourceReady &&
    BigInt(actual.cpuObservationFinishedAtMonotonicNs) <= window.final &&
    (!resource || actual.cpuObservationFinishedAtMs<=resourceReadiness.formalMeasurementEndAtMs);
  const proof = Object.freeze({...actual, status: 'pass', scope: 'native-phase-inventory-content-only', phase,
    reportNonce: readiness.reportNonce, performanceEligible, cpuPerformanceEligible,
    ...(resource?{formalMeasurementEndAtMs:resourceReadiness.formalMeasurementEndAtMs,readinessAnchor:'original-resident-post-readback',resourceReadyAtMs,resourceReadyAtMonotonicNs:String(resourceReady),uiReadyAtMs:readiness.readyObservedAtMs}:{}),
    formalM2Pass: false, processOwnershipPass: false});
  verifiedNativePhases.set(proof, {readiness, resourceReadiness, inventory: actual});
  return proof;
}

// A complete IPC original is required before any collected inventory gains a
// phase. Unknown rows stay unknown; subsequent CPU accounting starts afresh.
// The series verifier independently repeats this content derivation.
function validateRetainedSnapshotArtifact(sample, artifactRoot) {
  const scope = {scope: 'diagnostic-snapshot-json-only', inventoryVerified: false,
    phaseVerified: false, formalM2Pass: false};
  try {
    readBoundOwnedJson(sample.ownershipObservation, {artifactRoot});
    // Binding private bytes does not validate a failed inventory's commands,
    // root, phase or ownership. Preserve the original reference even on failure.
    return {...scope, status: 'bound-bytes-only'};
  } catch (error) {
    return {...scope, status: 'unverified', reason: String(error)};
  }
}

export function admitNativeOwnedRunSamples(run, {sourceRoot, artifactRoot, probePath, bundlePath,
  resolveExecutable = realpathSync} = {}) {
  run = structuredClone(run);
  const readiness = verifyNativeReadinessObservation(run.readinessObservation, {
    sourceRoot, artifactRoot, reportArtifact: run.reportArtifact, reportNonce: run.reportNonce, rootPid: run.processRootPid,
    dispatchAtMs: run.dispatchAtMs, dispatchAtMonotonicNs: run.dispatchAtMonotonicNs,
    finalAtMs: run.finalAtMs, finalAtMonotonicNs: run.finalAtMonotonicNs,
  });
  check(run.readyAtMs === readiness.readyObservedAtMs && run.readyAtMonotonicNs === readiness.readyObservedAtMonotonicNs &&
    run.readyReceivedAtMs === readiness.readyReceivedAtMs && run.readyReceivedAtMonotonicNs === readiness.readyReceivedAtMonotonicNs,
    'native run readiness differs from its independent original');
  check(Array.isArray(run.samples) && run.samples.length > 0, 'complete native inventory sample series required');
  const resourceReadiness=run.finalMessage?.result?.measurement?.surface==='normal-App'?verifyNormalAppResourceReadiness(run,{artifactRoot,sourceRoot}):undefined;
  let previous;
  if(run.preauthSamples){
    for(const sample of readSampleJournal(run.preauthSamples,{artifactRoot,binding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}})){
      check(sample.status==='inventory-proved','retained pre-auth failed observation cannot authorize a run');
      const snapshot=readBoundOwnedJson(sample.ownershipObservation,{artifactRoot});
      check(snapshot.bundlePath===bundlePath&&snapshot.rootIdentity?.pid===run.processRootPid,'pre-auth sample root differs');
      previous=verifyNativeOwnedSnapshotPhase(snapshot,{artifactRoot,probePath,readiness,resourceReadiness,previous,resolveExecutable});
      check(previous.observationFinishedAtMs<=run.humanWait?.finishedAtMs,'pre-auth sample crosses original human wait');
    }
  }
  return run.samples.map(sample => {
    if (sample.status === 'blocked') {
      previous = undefined;
      return {...sample, retainedArtifactValidation: validateRetainedSnapshotArtifact(sample, artifactRoot)};
    }
    try {
      check(sample.status === 'inventory-proved' || sample.status === 'pass', 'unclassified native collection status required');
      const snapshot = readBoundOwnedJson(sample.ownershipObservation, {artifactRoot});
      check(snapshot.bundlePath === bundlePath && snapshot.rootIdentity?.pid === run.processRootPid,
        'native inventory belongs to another bundle or root');
      const proof = verifyNativeOwnedSnapshotPhase(snapshot, {artifactRoot, probePath, readiness, resourceReadiness, previous, resolveExecutable});
      previous = proof;
      return {...sample, ...proof, collectionStatus: sample.status};
    } catch (error) {
      previous = undefined;
      return {...sample, status: 'blocked', collectionStatus: sample.status, phaseAdmissionError: String(error),
        retainedArtifactValidation: validateRetainedSnapshotArtifact(sample, artifactRoot)};
    }
  });
}

function probe(config, { sourceRoot, artifactRoot }) {
  const path=verifyNativeCandidateFile(config?.executable,{sourceRoot});
  const source=verifyNativeCandidateFile(config?.source,{sourceRoot});
  const actualSource=join(sourceRoot,'scripts/broker-phase-e-public-process-probe.c');
  check(createHash('sha256').update(readFileSync(actualSource)).digest('hex')===config.source.sha256,
    'compiled public observer source differs from the candidate source');
  const compiler=command(config.compiler,['/usr/bin/xcrun','clang','-std=c11','-Wall','-Wextra','-Werror','-O2',source,'-o',path],{artifactRoot});
  return { path, compiledAtMs: compiler.finishedAtMs };
}

// Content/identity consistency is rederived from actual bound files. It is not
// cryptographic runner-origin attestation, a workload/overhead freeze or M2 PASS.
export function verifyNativeOwnedSeries(packet, { sourceRoot, rawRuns, artifact, launchBundle, resolveExecutable = realpathSync } = {}) {
  check(packet?.schemaVersion==='phase-e-native-process-ownership-v2' && packet.subject==='penguin-tauri-native-app' &&
    packet.scope==='tauri-app-plus-webkit-xpc','owned native series content schema required');
  check(Array.isArray(rawRuns)&&rawRuns.length>0&&Array.isArray(packet.runs)&&packet.runs.length===rawRuns.length,
    'complete owned native run series required');
  check(new Set(rawRuns.map(run=>run.warmupStartPolicy??'immediate')).size===1,'legacy and human-assisted policies cannot be combined as equivalent cold runs');
  const coldFixtures=rawRuns.filter(run=>run.fullStartup).map(run=>run.fullStartup.fixtureRoot);
  check(coldFixtures.every(root=>typeof root==='string'&&root.length>0)&&new Set(coldFixtures).size===coldFixtures.length,'distinct original cold fixture required for each normal run');
  const artifactRoot=verifyRoot(packet.artifactRoot,sourceRoot);
  check(json(packet.artifact)===json(artifact)&&json(packet.launchBundle)===json(launchBundle),'ownership candidate artifact/bundle mismatch');
  verifyNativeCandidateFile(artifact,{sourceRoot,expectedPath:join(launchBundle.path,'Contents/MacOS/penguin')});
  verifyNativeCandidateFile(launchBundle.infoPlist,{sourceRoot,expectedPath:join(launchBundle.path,'Contents/Info.plist')});
  check(json(launchBundle.executable)===json(artifact),'ownership bundle executable differs from its artifact');
  check(Array.isArray(packet.helperInputs)&&packet.helperInputs.length===NATIVE_OWNERSHIP_HELPERS.length,'complete current ownership helper inputs required');
  for(const name of NATIVE_OWNERSHIP_HELPERS){
    const matches=packet.helperInputs.filter(ref=>resolve(sourceRoot,ref?.path??'')===join(sourceRoot,name));
    check(matches.length===1,'ownership helper source is missing or duplicate');
    verifyNativeCandidateFile(matches[0],{sourceRoot,expectedPath:name,maximumBytes:16*1024*1024});
  }
  const candidateProbe=probe(packet.probe,{sourceRoot,artifactRoot}), probePath=candidateProbe.path;
  const parallel=verifyNativeOwnedParallel(packet.parallel,{sourceRoot,artifact,resolveExecutable});
  const nonces=new Set(); let previousExit=0; let snapshots=0;
  for(const [index,run] of rawRuns.entries()){
    const binding=packet.runs[index];
    check(typeof run.reportNonce==='string'&&run.reportNonce!==''&&!nonces.has(run.reportNonce)&&binding.reportNonce===run.reportNonce,
      'native run nonce is missing, duplicate, reordered or mismatched');nonces.add(run.reportNonce);
    check(Number.isFinite(run.dispatchAtMs)&&run.dispatchAtMs>=previousExit&&Number.isFinite(run.processStartedAtMs)&&
      Number.isFinite(run.launchedAtMs)&&run.launchedAtMs>=run.dispatchAtMs&&run.processStartedAtMs>=run.launchedAtMs &&
      Number.isFinite(run.readyAtMs)&&run.readyAtMs>=run.launchedAtMs&&Number.isFinite(run.finalAtMs)&&run.finalAtMs>=run.readyAtMs,
      'native cold runs overlap or have inconsistent launch/readiness/action order');
    check(candidateProbe.compiledAtMs<=run.dispatchAtMs,'native public observer must be compiled before use');
    check(run.nativeReportChannel==='tauri-ipc-file'&&run.launchMode==='launchservices-app'&&run.appRootProven===true,
      'native ownership requires a proved LaunchServices root and Tauri file reports');
    const reportBytes=readBoundOwnedBytes(binding.reportArtifact,{artifactRoot,maximumBytes:8*1024*1024});
    const lines=reportBytes.toString('utf8').split('\n');check(lines.pop()==='','native IPC report must end on a complete JSONL line');
    const messages=lines.filter(Boolean).map(line=>JSON.parse(line));
    check(messages.length>0&&messages.every(row=>row.reportNonce===run.reportNonce)&&json(messages)===json(run.reportMessages),
      'native raw IPC report does not bind all messages to this run nonce');
    const started=messages.filter(row=>row.kind==='native-process-started'), ready=messages.filter(row=>row.kind==='ready'), final=messages.filter(row=>row.kind==='final');
    check(started.length===1&&ready.length===1&&final.length===1&&started[0].result?.pid===run.processRootPid&&
      json(final[0])===json(run.finalMessage),'native run startup/readiness/final messages are missing, duplicated or mismatched');
    check(messages.indexOf(started[0])<messages.indexOf(ready[0])&&messages.indexOf(ready[0])<messages.indexOf(final[0])&&
      json(started[0])===json(run.processStartedMessage),'native IPC startup/readiness/final order or stored startup message differs');
    check(!messages.some(row=>row.kind==='blocked'||row.status==='blocked'||row.status==='fail'),
      'blocked or failed native IPC cannot authorize a passing run');
    const observedReady = verifyNativeReadinessObservation(run.readinessObservation, {
      sourceRoot, artifactRoot, reportArtifact: binding.reportArtifact, reportNonce: run.reportNonce, rootPid: run.processRootPid,
      dispatchAtMs: run.dispatchAtMs, dispatchAtMonotonicNs: run.dispatchAtMonotonicNs,
      finalAtMs: run.finalAtMs, finalAtMonotonicNs: run.finalAtMonotonicNs,
    });
    check(run.readyAtMs === observedReady.readyObservedAtMs && run.readyAtMonotonicNs === observedReady.readyObservedAtMonotonicNs &&
      run.readyReceivedAtMs === observedReady.readyReceivedAtMs && run.readyReceivedAtMonotonicNs === observedReady.readyReceivedAtMonotonicNs,
      'native readiness window differs from the independently observed IPC boundary');
    check(Array.isArray(run.samples)&&run.samples.length>0,'every native run needs complete process samples');
    const resourceReadiness=run.finalMessage?.result?.measurement?.surface==='normal-App'?verifyNormalAppResourceReadiness(run,{artifactRoot,sourceRoot}):undefined;
    let previous; let rootIdentity; const identities=[];
    const originalSamples=function*(){
      if(run.preauthSamples)for(const sample of readSampleJournal(run.preauthSamples,{artifactRoot,binding:{reportNonce:run.reportNonce,rootPid:run.processRootPid}}))yield {sample,preauth:true};
      for(const sample of run.samples)yield {sample,preauth:false};
    };
    for(const {sample,preauth} of originalSamples()){
      check(sample.status===(preauth?'inventory-proved':'pass'),'failed or unknown owned observations cannot authorize a native run');
      const value=readBoundOwnedJson(sample.ownershipObservation,{artifactRoot});
      check(value.bundlePath===launchBundle.path&&value.rootIdentity?.pid===run.processRootPid,
        'resource snapshot is bound to another bundle or root');
      const actual=verifyNativeOwnedSnapshotPhase(value,{artifactRoot,probePath,previous,resolveExecutable,readiness:observedReady,resourceReadiness});
      if(!preauth)for(const key of Object.keys(actual))check(json(sample[key])===json(actual[key]),'native resource summary differs from its actual snapshot content: '+key);
      else check(actual.observationFinishedAtMs<=run.humanWait?.finishedAtMs,'pre-auth sample crosses original human wait');
      check(actual.observationStartedAtMs>=run.processStartedAtMs&&actual.observationFinishedAtMs<=run.finalAtMs,
        'owned resource observation escapes its native run window');
      const id=actual.observations.find(row=>row.identity.pid===run.processRootPid).identity;
      check(!rootIdentity||samePublicProcessIdentity(rootIdentity,id),'native root identity changed across resource samples');rootIdentity=id;
      const born=id.startSeconds*1000+id.startMicroseconds/1000;
      check(born>=run.dispatchAtMs&&born<=run.processStartedAtMs,'native root identity does not bind the dispatch/start window');
      check(run.birthAnchor&&samePublicProcessIdentity(run.birthAnchor.identity,id),'native birth anchor differs from sampled SDK root');
      const anchor=nativeBirthAnchor({...run.birthAnchor,identity:id,rootPid:run.processRootPid,executablePath:artifact.path,
        reportNonce:run.reportNonce,message:started[0],dispatchAtMs:run.dispatchAtMs,dispatchAtMonotonicNs:run.dispatchAtMonotonicNs});
      check(json(anchor)===json(run.birthAnchor)&&run.launchedAtMs===born,'native birth anchor cannot be replaced by late receipt');
      for(const row of actual.observations)if(!identities.some(item=>samePublicProcessIdentity(item,row.identity)))identities.push(row.identity);
      previous=actual;snapshots++;
    }
    check(run.exitCheck?.status==='pass'&&run.exitCheck.killEscalated!==true&&Array.isArray(run.exitCheck.publicExitObservations)&&
      run.exitCheck.publicExitObservations.length===identities.length,'complete non-escalated owned process exits required');
    let stopped;
    if(run.lifecycleMode==='normal-quit'){
      const original=readBoundOwnedJson(run.normalCleanup?.evidence,{artifactRoot});
      check(json(original)===json(run.normalCleanup?.result)&&original.launcherReaped===true&&original.observedProcessExits?.status==='pass','original normal Quit cleanup was not drained/reaped');
      const request=original.terminationRequest;
      check(request?.api==='NSRunningApplication.terminate'&&request.status==='accepted'&&samePublicProcessIdentity(request.rootIdentity,rootIdentity),'normal Quit original root request missing');
      const beforeStop=command(request.revalidation,[probePath,'--identity',String(run.processRootPid)],{artifactRoot,earliest:run.finalAtMs});
      const stopIdentity=verifyOwnedAppRootIdentity(JSON.parse(beforeStop.stdout),launchBundle.path);
      check(samePublicProcessIdentity(rootIdentity,stopIdentity),'normal Quit original SDK identity changed');
      const expectedCommand=['/usr/bin/osascript','-l','JavaScript','-e',normalAppQuitScript({rootPid:run.processRootPid,appPath:launchBundle.path,executablePath:artifact.path})];
      stopped=command(request.evidence,expectedCommand,{artifactRoot,earliest:beforeStop.finishedAtMs});
      const response=JSON.parse(stopped.stdout);
      check(json(response)===json({pid:run.processRootPid,bundlePath:launchBundle.path,executablePath:artifact.path,accepted:true})&&json(response)===json(request.response),'normal Quit public request content differs');
      check(json(run.exitCheck.publicExitObservations)===json(original.observedProcessExits.observations),'normal Quit original exit observations differ');
    }else{
      const beforeStop=command(run.shutdownObservation?.identity,[probePath,'--identity',String(run.processRootPid)],{artifactRoot,earliest:run.finalAtMs});
      const stopIdentity=verifyOwnedAppRootIdentity(JSON.parse(beforeStop.stdout),launchBundle.path);
      check(samePublicProcessIdentity(rootIdentity,stopIdentity),'native controlled stop refers to another public root identity');
      stopped=command(run.shutdownObservation?.signal,['/bin/kill','-TERM',String(run.processRootPid)],{artifactRoot,earliest:beforeStop.finishedAtMs});
    }
    let last=run.finalAtMs;
    for(const id of identities){
      const matches=run.exitCheck.publicExitObservations.filter(row=>samePublicProcessIdentity(row?.identity,id));
      check(matches.length===1,'native public exit identity missing, duplicated or reused');
      const raw=command(matches[0].evidence,[probePath,'--identity',String(id.pid)],{artifactRoot,earliest:stopped.finishedAtMs,expectedExit:3});
      check(isVerifiedXpcProcessExit(raw,id.pid),'native process exit requires actual public ESRCH content');last=Math.max(last,raw.finishedAtMs);
    }
    previousExit=last;
  }
  const result=Object.freeze({schemaVersion:'phase-e-native-process-ownership-v2',scope:'tauri-app-plus-webkit-xpc',
    contentScope:'native-run-series-and-parallel-lifecycle-only',rawFingerprint:nativeOwnedRawFingerprint(rawRuns),
    artifact:json(artifact),launchBundle:json(launchBundle),runs:rawRuns.length,snapshots,parallel,formalM2Pass:false});
  verifiedSeries.add(result);return result;
}

function verifyRoot(path, sourceRoot){
  check(typeof path==='string'&&isAbsolute(path)&&within(resolve(sourceRoot),resolve(path)),'owned series artifacts must stay inside the source root');
  const s=lstatSync(path);check(s.isDirectory()&&!s.isSymbolicLink()&&s.uid===process.getuid?.()&&(s.mode&0o777)===0o700,
    'owned series artifact root must be a private owned directory');
  check(within(realpathSync(sourceRoot),realpathSync(path)),'owned series root resolves outside the source root');return path;
}

export function isVerifiedNativeOwnedSeries(value,{rawRuns,artifact,launchBundle}={}){
  return verifiedSeries.has(value)&&value.rawFingerprint===nativeOwnedRawFingerprint(rawRuns)&&
    value.artifact===json(artifact)&&value.launchBundle===json(launchBundle);
}
