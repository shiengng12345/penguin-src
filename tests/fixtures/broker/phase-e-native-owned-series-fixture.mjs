import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { NATIVE_OWNERSHIP_HELPERS, verifyNativeReadinessObservation, verifyNativeOwnedSnapshotPhase } from '../../../scripts/broker-phase-e-native-ownership.mjs';
import { createOwnedLifecycleFixture } from './phase-e-owned-lifecycle-fixture.mjs';
import { nativeMeasurementDescriptor } from '../../../e2e/phase-e-measurement-mode.mjs';
import { nativeBirthAnchor } from '../../../scripts/broker-phase-e-full-startup.mjs';

// All command/process content here is synthetic and is never executed. Real
// owned file bytes let tests exercise content checks after every hash is redone.
export function createNativeOwnedSeriesFixture(t, { sourceRoot, artifact, launchBundle, runs = 20, fallback = false,
  startupWithoutWebContent = false, measurementMode = 'reference' } = {}) {
  if (!sourceRoot) {
    sourceRoot = mkdtempSync(join(tmpdir(), 'penguin-native-owned-series-test-'));
    t.after(() => rmSync(sourceRoot, { recursive: true, force: true }));
  }
  const identity = path => {
    const bytes = readFileSync(path);
    return { path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const repoRoot = resolve(import.meta.dirname, '../../..');
  for (const name of NATIVE_OWNERSHIP_HELPERS) {
    const path = join(sourceRoot, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, readFileSync(join(repoRoot, name)));
  }
  if (!artifact) {
    const path = join(sourceRoot, 'src-tauri/target/release/Penguin.app');
    mkdirSync(join(path, 'Contents/MacOS'), { recursive: true });
    writeFileSync(join(path, 'Contents/MacOS/penguin'), 'synthetic native candidate, never executed\n');
    writeFileSync(join(path, 'Contents/Info.plist'), 'synthetic candidate plist\n');
    artifact = identity(join(path, 'Contents/MacOS/penguin'));
    launchBundle = { path, executable: artifact, infoPlist: identity(join(path, 'Contents/Info.plist')) };
  }
  const artifactRoot = mkdtempSync(join(sourceRoot, 'owned-observations-'));
  t.after(() => rmSync(artifactRoot, { recursive: true, force: true }));
  let serial = 0;
  const save = (root, value, suffix = 'json') => {
    const path = join(root, `fixture-${serial++}.${suffix}`);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600 });
    return identity(path);
  };
  const command = (root, argv, stdout, at, exitCode = 0) => save(root, {
    command: argv, executionCommand: ['rtk', 'proxy', ...argv], stdout, stderr: '', exitCode,
    timedOut: false, outputTruncated: false, startedAtMs: at, finishedAtMs: at + 1,
    observerProcessGroup: 42, observerCleanup: { status: 'pass', api: 'kill:signal-zero-owned-process-group', pgid: 42, errno: 3 },
  });
  const makeProbe = (root, path = join(root, 'probe')) => {
    const source = join(root, 'public-process-probe.c');
    writeFileSync(source, readFileSync(join(sourceRoot, 'scripts/broker-phase-e-public-process-probe.c')));
    writeFileSync(path, 'synthetic public observer, never executed\n');
    return { executable: identity(path), source: identity(source), compiler: command(root,
      ['/usr/bin/xcrun', 'clang', '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', source, '-o', path], '', 0) };
  };
  const probe = makeProbe(artifactRoot);
  const parallel = createOwnedLifecycleFixture(t, { parentDir: sourceRoot, ownedBundlePaths: true });
  const controlRoot = parallel.options.artifactRoot;
  const bundleArtifacts = parallel.packet.roles.map(role => {
    mkdirSync(join(role.bundlePath, 'Contents/MacOS'), { recursive: true });
    writeFileSync(join(role.bundlePath, 'Contents/MacOS/penguin'), readFileSync(artifact.path));
    writeFileSync(join(role.bundlePath, 'Contents/Info.plist'), `synthetic control plist ${role.role}\n`);
    return { role: role.role, executable: identity(join(role.bundlePath, 'Contents/MacOS/penguin')),
      infoPlist: identity(join(role.bundlePath, 'Contents/Info.plist')) };
  });
  const packet = { schemaVersion: 'phase-e-native-process-ownership-v2', subject: 'penguin-tauri-native-app',
    scope: 'tauri-app-plus-webkit-xpc', artifactRoot, artifact, launchBundle,
    helperInputs: NATIVE_OWNERSHIP_HELPERS.map(name => identity(join(sourceRoot, name))), probe,
    parallel: { artifactRoot: controlRoot, helperInputs: NATIVE_OWNERSHIP_HELPERS.map(name => identity(join(sourceRoot, name))),
      probe: makeProbe(controlRoot, parallel.options.probePath),
      evidence: save(controlRoot, parallel.packet), bundleArtifacts }, runs: [] };
  const program = '/System/Library/Frameworks/WebKit.framework/Versions/A/XPCServices/com.apple.WebKit.WebContent.xpc/Contents/MacOS/com.apple.WebKit.WebContent';
  function snapshot(rootIdentity, index, at, cpuTicks, memoryMiB, withoutWebContent = false) {
    const pid = rootIdentity.pid, wk = 6000 + index, child = 7000 + index;
    const label = `com.apple.WebKit.WebContent.242DA175-A9E9-4CD6-84B3-${String(index).padStart(12, '0')}`;
    const ids = [rootIdentity, { ...rootIdentity, pid: wk, executablePath: program },
      { ...rootIdentity, pid: child, parentPid: pid, executablePath: join(launchBundle.path, 'Contents/MacOS/owned-helper') }]
      .filter(id => !withoutWebContent || id.pid !== wk);
    const domain = `pid/${pid} = {\n\ttype = pid\n\thandle = ${pid}\n\toriginator = ${launchBundle.path}\n\tcreator = penguin[${pid}]\n\tcreator euid = ${process.getuid()}\n\tuniqueid = ${12972177 + index}\n\tservice count = ${withoutWebContent ? 0 : 1}\n\tactive service count = ${withoutWebContent ? 0 : 1}\n\tservices = {\n${withoutWebContent ? '' : `\t\t ${wk} - ${label}\n`}\t}\n}\n`;
    const service = `pid/${pid}/${label} = {\n\toriginal = com.apple.WebKit.WebContent\n\ttype = XPCService\n\tstate = running\n\tprogram = ${program}\n\tdomain = pid/${pid} [penguin]\n\tpid = ${wk}\n\tproperties = xpc bundle | is copy\n}\n`;
    const ticks = BigInt(Math.round((at + 6.5) * 24000));
    const inventoryRows = ids.map(({ pid, parentPid, uid, startSeconds, startMicroseconds }) => ({ pid, parentPid, uid, startSeconds, startMicroseconds }));
    const resources = { schemaVersion: 'phase-e-public-resources-v1', status: 'pass', timebase: { numerator: 125, denominator: 3 },
      startedAtTicks: String(ticks - 10n), finishedAtTicks: String(ticks + 10n),
      inventory: { api: 'proc_listpids:PROC_PPID_ONLY+PROC_PIDTBSDINFO', seeds: withoutWebContent ? [pid] : [pid, wk], before: inventoryRows, after: inventoryRows },
      processes: ids.map((id, i) => ({ identityBefore: id, identityAfter: id,
        task: { api: 'proc_pidinfo:PROC_PIDTASKINFO', rssBytes: String(memoryMiB * 1048576 * (i === 0 ? .5 : .25)),
          userTicks: String(cpuTicks), systemTicks: '0', sampledAtTicks: String(ticks) } })) };
    const value = { schemaVersion: 'phase-e-owned-xpc-snapshot-v2', bundlePath: launchBundle.path, rootIdentity,
      rootBefore: command(artifactRoot, [probe.executable.path, '--identity', String(pid)], JSON.stringify(rootIdentity), at),
      domainBefore: command(artifactRoot, ['/bin/launchctl', 'print', `pid/${pid}`], domain, at + 2),
      instances: withoutWebContent ? [] : [{ pid: wk, label, service: command(artifactRoot, ['/bin/launchctl', 'print', `pid/${pid}/${label}`], service, at + 4) }],
      resources: command(artifactRoot, [probe.executable.path, '--owned-resources', String(pid), ...(withoutWebContent ? [] : [String(wk)])], JSON.stringify(resources), at + 6),
      domainAfter: command(artifactRoot, ['/bin/launchctl', 'print', `pid/${pid}`], domain, at + 8),
      rootAfter: command(artifactRoot, [probe.executable.path, '--identity', String(pid)], JSON.stringify(rootIdentity), at + 10) };
    return { value, reference: save(artifactRoot, value) };
  }
  const rawRuns = Array.from({ length: runs }, (_, index) => {
    const origin = 1791643321000 + index * 10000, reportNonce = `owned-run-${index + 1}`, processRootPid = 5000 + index;
    const rootIdentity = { status: 'pass', api: 'proc_pidinfo:PROC_PIDTBSDINFO', pid: processRootPid, parentPid: 1,
      uid: process.getuid(), startSeconds: origin / 1000, startMicroseconds: 10000,
      executablePath: artifact.path };
    const samples = [[startupWithoutWebContent ? 100 : 1100, 240000, 100], [1700, 264000, 100], [3500, 336000, 200]].map(([offset, ticks, rss], sampleIndex) => {
      const { reference } = snapshot(rootIdentity, index, origin + offset, ticks, rss, startupWithoutWebContent && sampleIndex === 0);
      return {ownershipObservation: reference};
    });
    const lastSnapshot = JSON.parse(readFileSync(samples.at(-1).ownershipObservation.path, 'utf8'));
    const lastResources = JSON.parse(JSON.parse(readFileSync(lastSnapshot.resources.path, 'utf8')).stdout);
    const exitIdentities = lastResources.processes.map(row => row.identityAfter);
    const common = { phase: 'E', stage: 'E1', environment: 'native-macos', reportNonce };
    const processStartedMessage = { ...common, kind: 'native-process-started', claimClass: 'diagnostic', result: { pid: processRootPid } };
    const ready = { ...common, kind: 'ready', claimClass: 'reference-performance', result: {
      subject: 'penguin-tauri-native-app', buildProfile: 'release', referenceMachine: true,
      measurement: nativeMeasurementDescriptor(measurementMode), webviewReadyAtEpochMs: origin + 1010 } };
    const finalMessage = { ...common, kind: 'final', claimClass: 'reference-performance', result: { longTaskApi: fallback ? 'unavailable' : 'available',
      measurement: nativeMeasurementDescriptor(measurementMode),
      ...(fallback ? { mainThreadStallApi: 'request-animation-frame-gap' } : {}),
      uiRuns: [{ cachedPageSwitchMs: 50, cachedTopicSearchMs: 40, longTasksMs: fallback ? [] : [20],
        ...(fallback ? { frameGapsMs: [16.7, 48.5], pageSwitchFrameGapsMs: [16.7], topicSearchFrameGapsMs: [48.5] } : {}) }] } };
    const run = { dispatchAtMs: origin, launchedAtMs: origin + 10, processStartedAtMs: origin + 20,
      readyAtMs: origin + 1010, readyReceivedAtMs: origin + 1011, finalAtMs: origin + 4000, reportNonce, processRootPid, processStartedMessage,
      appRootProven: true, launchMode: 'launchservices-app', nativeReportChannel: 'tauri-ipc-file', samples,
      reportMessages: [processStartedMessage, ready, finalMessage], finalMessage,
      shutdownObservation: {
        identity: command(artifactRoot, [probe.executable.path, '--identity', String(processRootPid)], JSON.stringify(rootIdentity), origin + 4001),
        signal: command(artifactRoot, ['/bin/kill', '-TERM', String(processRootPid)], '', origin + 4003),
      },
      exitCheck: { status: 'pass', killEscalated: false, publicExitObservations: exitIdentities.map((identity, i) => ({ identity,
        evidence: command(artifactRoot, [probe.executable.path, '--identity', String(identity.pid)],
          JSON.stringify({ status: 'unavailable', pid: identity.pid, errno: 3, bytes: 0 }), origin + 4010 + i * 2, 3) })) } };
    const mono = 1000000000000n + BigInt(index) * 10000000000n;
    const ns = offset => String(mono + BigInt(offset) * 1000000n);
    run.dispatchAtMonotonicNs = ns(0); run.readyAtMonotonicNs = ns(1010);
    run.birthAnchor=nativeBirthAnchor({identity:rootIdentity,rootPid:processRootPid,executablePath:artifact.path,reportNonce,
      message:processStartedMessage,dispatchAtMs:origin,dispatchAtMonotonicNs:ns(0),observedAtMs:origin+20,observedAtMonotonicNs:ns(20)});
    run.launchedAtMs=run.birthAnchor.launchedAtMs;
    run.readyReceivedAtMonotonicNs = ns(1011); run.finalAtMonotonicNs = ns(4000);
    const prefix = join(artifactRoot, `native-ready-prefix-${randomUUID()}.jsonl`);
    writeFileSync(prefix, [processStartedMessage, ready].map(row => JSON.stringify(row) + '\n').join(''), { flag: 'wx', mode: 0o600 });
    const worker = join(sourceRoot, 'scripts/broker-phase-e-native-ready-observer.mjs');
    const reportFile = join(artifactRoot, `synthetic-live-${reportNonce}.jsonl`), timeoutMs = 2000;
    const argv = [process.execPath, worker, '--report-file', reportFile, '--report-nonce', reportNonce,
      '--artifact-root', artifactRoot, '--timeout-ms', String(timeoutMs)];
    const body = { schemaVersion: 'phase-e-native-readiness-observation-v1', status: 'ready-observed',
      scope: 'independent-readiness-observation-only', formalM2Pass: false, processOwnershipPass: false,
      reportNonce, reportFile, readyMessage: ready, workerPid: 43, workerParentPid: 42,
      monotonicClock: 'node-process-hrtime-nanoseconds', startedAtMonotonicNs: ns(12),
      readyObservedAtMonotonicNs: ns(1010), readyObservedAtMs: origin + 1010,
      finishedAtMonotonicNs: String(BigInt(ns(1010)) + 1n), reportPrefix: identity(prefix) };
    run.readinessObservation = { reportFile, timeoutMs, workerInput: identity(worker), evidence: save(artifactRoot, {
      command: argv, executionCommand: ['rtk', 'proxy', ...argv], stdout: JSON.stringify(body) + '\n', stderr: '',
      exitCode: 0, signal: null, timedOut: false, outputTruncated: false, observerAborted: false,
      startedAtMs: origin + 11, firstStdoutAtMs: origin + 1011, finishedAtMs: origin + 1012,
      monotonicClock: 'node-process-hrtime-nanoseconds', startedAtMonotonicNs: ns(11),
      firstStdoutAtMonotonicNs: ns(1011), finishedAtMonotonicNs: ns(1012), observerProcessGroup: 42,
      observerCleanup: { status: 'pass', api: 'kill:signal-zero-owned-process-group', pgid: 42, errno: 3,
        attempts: [{ atMs: origin + 1012, result: 'ESRCH', errno: 3 }] } }) };
    return run;
  });
  const rebindReports = runs => {
    const copy = structuredClone(packet);
    copy.runs = runs.map(run => ({ reportNonce: run.reportNonce,
      reportArtifact: save(artifactRoot, run.reportMessages.map(row => JSON.stringify(row)).join('\n') + '\n', 'jsonl') }));
    return copy;
  };
  Object.assign(packet, rebindReports(rawRuns));
  const mutate = (ref, edit) => {
    const value = JSON.parse(readFileSync(ref.path, 'utf8')); edit(value);
    writeFileSync(ref.path, JSON.stringify(value)); Object.assign(ref, identity(ref.path));
  };
  // Complete synthetic command intervals mirror the new collector interface.
  // No App or SDK command is executed by this fixture.
  for (const [index, run] of rawRuns.entries()) {
    const readiness = verifyNativeReadinessObservation(run.readinessObservation, {sourceRoot, artifactRoot,
      reportArtifact: packet.runs[index].reportArtifact, reportNonce: run.reportNonce, rootPid: run.processRootPid,
      dispatchAtMs: run.dispatchAtMs, dispatchAtMonotonicNs: run.dispatchAtMonotonicNs,
      finalAtMs: run.finalAtMs, finalAtMonotonicNs: run.finalAtMonotonicNs});
    let previous;
    run.samples = run.samples.map(sample => {
      const value = JSON.parse(readFileSync(sample.ownershipObservation.path, 'utf8'));
      value.reportNonce = run.reportNonce;
      for (const ref of [value.rootBefore, value.domainBefore, ...value.instances.map(item => item.service), value.resources, value.domainAfter, value.rootAfter]) {
        mutate(ref, raw => {
          raw.monotonicClock = 'node-process-hrtime-nanoseconds';
          raw.startedAtMonotonicNs = String(BigInt(run.dispatchAtMonotonicNs) + BigInt(raw.startedAtMs - run.dispatchAtMs) * 1000000n);
          raw.finishedAtMonotonicNs = String(BigInt(run.dispatchAtMonotonicNs) + BigInt(raw.finishedAtMs - run.dispatchAtMs) * 1000000n);
          raw.signal = null; raw.observerAborted = false;
          raw.nativeRunBinding = {reportNonce: run.reportNonce, rootPid: run.processRootPid};
          raw.observerCleanup.attempts = [{atMs: raw.finishedAtMs, result: 'ESRCH', errno: 3}];
        });
      }
      writeFileSync(sample.ownershipObservation.path, JSON.stringify(value));
      Object.assign(sample.ownershipObservation, identity(sample.ownershipObservation.path));
      const phase = verifyNativeOwnedSnapshotPhase(value, {artifactRoot, probePath: probe.executable.path,
        readiness, previous, resolveExecutable: path => path});
      previous = phase;
      return {...phase, ownershipObservation: sample.ownershipObservation};
    });
  }
  return { sourceRoot, artifactRoot, artifact, launchBundle, packet, rawRuns, rebindReports, mutate, identity,
    options: { sourceRoot, artifact, launchBundle, rawRuns, resolveExecutable: path => path } };
}
