import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createNativeOwnedSeriesFixture } from "./fixtures/broker/phase-e-native-owned-series-fixture.mjs";
import * as nativeRunner from "../scripts/broker-phase-e-native-run.mjs";
import {
  buildNativeReferenceRecord,
  classifyNativeProcessSamples,
  deriveNativeReferenceEvidence,
  summarizeNativeUiRuns,
} from "../scripts/broker-phase-e-native.mjs";
import {
  classifyNativeReportChannel,
  createReportCollector,
  isNativeReadinessMessage,
  processExitCheck,
  readReportFileMessages,
  waitForControlledExitCheck,
} from "../scripts/broker-phase-e-native-run.mjs";

const repoRoot = resolve(import.meta.dirname, "..");
function ownedReferenceInput(f) {
  const path = join(f.artifactRoot, 'ownership.json');
  writeFileSync(path, JSON.stringify(f.packet));
  return { ...deriveNativeReferenceEvidence(f.rawRuns), rawRuns: f.rawRuns, sourceRoot: f.sourceRoot,
    resolveNativeExecutable: path => path, artifact: f.artifact, launchBundle: f.launchBundle,
    processOwnershipEvidence: f.identity(path), buildProfile: 'release', referenceMachine: true, dataSource: 'fixture',
    command: 'synthetic native reference contract test', nativeReportChannel: 'tauri-ipc-file', uiEvidenceSource: 'tauri-webview',
    readyTimestampSource: 'runner-observed', launchMode: 'launchservices-app', processOwnershipScope: 'tauri-app-plus-webkit-xpc' };
}

test("native runner preserves all process samples when readiness is blocked", async (t) => {
  if (process.platform !== "darwin" || process.arch !== "arm64") {
    t.skip("runner host validation requires the declared macOS reference machine");
    return;
  }
  const memory = Number(execFileSync("rtk", ["proxy", "sysctl", "-n", "hw.memsize"], { encoding: "utf8" }));
  if (memory !== 24 * 1024 ** 3) {
    t.skip("runner host validation requires 24 GiB");
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), "phase-e-native-failure-test-"));
  const binary = join(dir, "diagnostic-artifact");
  const output = join(dir, "blocked.json");
  const reportFile = join(tmpdir(), "penguin-phase-e-native-" + process.pid + ".jsonl");
  assert.equal(existsSync(reportFile), false, "do not overwrite an existing report file");
  writeFileSync(binary, "owned fake artifact, never executed");
  t.after(() => { rmSync(dir, { recursive: true }); rmSync(reportFile, { force: true }); });
  let child;
  let childExited;
  const record = await nativeRunner.runNativeReleaseReference({
    binary, output, runs: 1, allowShortRun: true, reportPort: 0, timeoutMs: 3000,
    readSession: () => ({ status: "pass", locked: false, onConsole: true }),
    spawnProcess: (_command, _args, options) => {
      child = spawn("rtk", ["proxy", process.execPath, "-e", `
        const fs = require('node:fs');
        const file = process.env.BROKER_PHASE_E_NATIVE_REPORT_FILE;
        const reportNonce = process.env.BROKER_PHASE_E_NATIVE_REPORT_NONCE;
        setTimeout(() => fs.appendFileSync(file, JSON.stringify({kind:'blocked', status:'blocked', error:'owned diagnostic readiness failure', reportNonce})+'\\n'), 550);
        setTimeout(() => process.exit(0), 2000);
      `], options);
      childExited = new Promise(resolve => child.once("exit", resolve));
      return child;
    },
  });
  await childExited;
  assert.equal(record.status, "blocked");
  assert.match(record.result.blockedReason, /owned diagnostic readiness failure/);
  const observed = record.result.nativeObservation;
  assert.ok(observed.sampleCount >= 2, "diagnostic child must yield multiple process samples");
  assert.ok(Array.isArray(observed.samples), "retain the complete failed-run sample series");
  assert.equal(observed.samples.length, observed.sampleCount);
  assert.deepEqual(observed.samples.at(-1), observed.lastSample);
  assert.ok(observed.samples.every(sample => sample.rootPid === child.pid));
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).result.nativeObservation.samples, observed.samples);
});

test("native metric denominators separate cold runs, UI repeats, initial CPU and intervals crossing readiness", () => {
  const oneRun = (coldStartMs, uiCount) => ({
    launchedAtMs: 1000-coldStartMs, readyAtMs:1000, finalAtMs:4000, reportNonce:`synthetic-${coldStartMs}`,
    samples:[
      {status:"pass",timestampMs:1100,rssMiB:100,cpuPercent:null,cpuStatus:"initial-counter-sample"},
      {status:"pass",timestampMs:1200,rssMiB:100,cpuPercent:90,cpuStatus:"verified-counter-delta",cpuObservationStartedAtMs:900,cpuObservationFinishedAtMs:1201},
      {status:"pass",timestampMs:1500,rssMiB:100,cpuPercent:0.5,cpuStatus:"verified-counter-delta",cpuObservationStartedAtMs:1200,cpuObservationFinishedAtMs:1501},
      {status:"pass",timestampMs:3200,rssMiB:200,cpuPercent:2,cpuStatus:"verified-counter-delta",cpuObservationStartedAtMs:2900,cpuObservationFinishedAtMs:3201},
      {status:"blocked",timestampMs:3400,reason:"explicit synthetic failed resource observation"},
    ],
    finalMessage:{result:{longTaskApi:"available",uiRuns:Array.from({length:uiCount},()=>({cachedPageSwitchMs:40,cachedTopicSearchMs:30,longTasksMs:[]}))}},
    exitCheck:{status:"pass"},
  });
  const runs = [oneRun(100,1),oneRun(1000,9)];
  const result = deriveNativeReferenceEvidence(runs);
  assert.equal(result.budgets.coldStartMsP95.summary.p95,955,"cold p95 must use two cold observations, not ten UI repeats");
  assert.equal(result.budgets.idleCpuPercent.summary.p95,0.5,"initial and readiness-crossing intervals are retained but not idle CPU");
  assert.deepEqual(result.metricSampleCounts,{
    coldStart:2,ui:10,idleMemory:6,activeMemory:2,idleCpu:2,
    rawProcess:10,passedProcess:8,blockedProcess:2,unclassifiedProcess:0,
    initialIdleCpu:2,excludedIdleCpuIntervals:2,
  });
  assert.equal(result.processSamples.filter(sample=>sample.cpuPercent===null).length,2);
  const invalid = oneRun(100,1); invalid.samples[0].cpuStatus="verified-counter-delta";
  assert.throws(()=>deriveNativeReferenceEvidence([invalid]),/CPU|cpuPercent|finite/i);
  const empty = oneRun(100,1); empty.samples[2].cpuObservationStartedAtMs=900;
  assert.throws(()=>deriveNativeReferenceEvidence([empty]),/CPU|cpuPercent|sample/i,"missing usable idle CPU must block, never become zero");
  const changed=oneRun(100,1);
  changed.samples[1]={status:'pass',timestampMs:1200,rssMiB:100,cpuPercent:null,cpuStatus:'membership-changed-counter-baseline'};
  const changedResult=deriveNativeReferenceEvidence([changed]);
  assert.equal(changedResult.metricSampleCounts.idleCpu,1);
  assert.equal(changedResult.metricSampleCounts.excludedIdleCpuIntervals,1);
  assert.equal(changedResult.budgets.idleCpuPercent.summary.p95,0.5);
  changed.samples[1].cpuPercent=0;
  assert.throws(()=>deriveNativeReferenceEvidence([changed]),/baseline|null|CPU/i);
});

const artifact = {
  path: "/tmp/penguin-phase-e-native",
  bytes: 1024,
  sha256: "a".repeat(64),
};
const processEvidence = {
  sampleCount: 2,
  runs: [{ sampleCount: 2, reportNonce: "owned-run", exitCheck: { status: "pass" } }],
};

const uiRuns = [
  {
    coldStartMs: 900,
    cachedPageSwitchMs: 40,
    cachedTopicSearchMs: 30,
    longTasksMs: [],
  },
  {
    coldStartMs: 1_000,
    cachedPageSwitchMs: 50,
    cachedTopicSearchMs: 35,
    longTasksMs: [20],
  },
  {
    coldStartMs: 1_100,
    cachedPageSwitchMs: 60,
    cachedTopicSearchMs: 40,
    longTasksMs: [49, 30],
  },
];

test("native UI summaries use frozen p95 budgets and record empty long tasks as zero", () => {
  assert.deepEqual(summarizeNativeUiRuns(uiRuns), {
    coldStartMsP95: 1_090,
    cachedPageSwitchMsP95: 59,
    cachedTopicSearchMsP95: 39.5,
    mainThreadLongTaskMs: 49,
  });
  assert.equal(summarizeNativeUiRuns([{ ...uiRuns[0], longTasksMs: [] }]).mainThreadLongTaskMs, 0);
});

test("native UI fallback derives an explicit rAF frame-gap stall metric from raw samples", () => {
  const summary = summarizeNativeUiRuns(
    uiRuns.map((run, index) => ({
      ...run,
      longTasksMs: [],
      frameGapsMs: index === 1 ? [16.7, 63.4] : [16.7, 18.1],
    })),
    { requireFrameGapEvidence: true },
  );
  assert.equal(summary.mainThreadStallMs, 63.4);
  assert.throws(
    () => summarizeNativeUiRuns(
      [{ ...uiRuns[0], longTasksMs: [], frameGapsMs: [] }],
      { requireFrameGapEvidence: true },
    ),
    /frameGapsMs.*sample/i,
  );
});

test("native harness records frame gaps while keeping unsupported longtask explicit", () => {
  const source = readFileSync(join(repoRoot, "e2e/broker-panel-harness.tsx"), "utf8");
  assert.match(source, /frameGapsMs/);
  assert.match(source, /mainThreadStallApi/);
  assert.match(source, /requestAnimationFrame/);
  assert.match(source, /longTaskApi.*unavailable|unsupported.*longtask/is);
});

test("native reference records require Release/reference-machine metadata and full process samples", t => {
  const f = createNativeOwnedSeriesFixture(t);
  const record = buildNativeReferenceRecord(ownedReferenceInput(f));
  assert.equal(record.environment, "native-macos");
  assert.equal(record.claimClass, "reference-performance");
  assert.equal(record.result.subject, "penguin-tauri-native-app");
  assert.equal(record.result.buildProfile, "release");
  assert.equal(record.result.referenceMachine, true);
  assert.equal(record.result.sampleCount, 20);
  assert.equal(record.result.budgets.mainThreadLongTaskMs.summary.max, 20);
  assert.equal(record.result.longTaskApi, "available");
  assert.equal(record.result.readyTimestampSource, "runner-observed");
  assert.equal(record.result.launchMode, "launchservices-app");
  assert.equal(record.result.processOwnershipScope, "tauri-app-plus-webkit-xpc");
  assert.equal(record.result.launchBundle.path, f.launchBundle.path);
  assert.equal(record.status, "pass");
});

test("unsupported long-task observation cannot produce a passing zero-duration reference", () => {
  for (const longTaskApi of [undefined, "unavailable"]) {
    assert.throws(() => buildNativeReferenceRecord({
      uiRuns: uiRuns.map((run) => ({ ...run, longTasksMs: [] })),
      processSamples: [
        { phase: "idle", rssMiB: 100, cpuPercent: 0.2 },
        { phase: "active", rssMiB: 200, cpuPercent: 0.6 },
      ],
      buildProfile: "release", referenceMachine: true, dataSource: "fixture",
      command: "test", artifact, processEvidence, nativeReportChannel: "tauri-ipc-file",
      uiEvidenceSource: "tauri-webview", longTaskApi,
    }), /longTaskApi/);
  }
});

test("native reference accepts only an explicit rAF fallback with raw frame-gap evidence", t => {
  const f = createNativeOwnedSeriesFixture(t, { fallback: true });
  const record = buildNativeReferenceRecord(ownedReferenceInput(f));
  assert.equal(record.status, "pass");
  assert.equal(record.result.longTaskApi, "unavailable");
  assert.equal(record.result.mainThreadStallApi, "request-animation-frame-gap");
  assert.equal(record.result.budgets.mainThreadStallMs.summary.max, 48.5);
});

test('native record construction refuses pass headers and independently forged summaries', t => {
  const f = createNativeOwnedSeriesFixture(t);
  const input = ownedReferenceInput(f);
  assert.throws(() => buildNativeReferenceRecord({ ...input, processOwnershipEvidence: {
    schemaVersion: 'phase-e-native-process-ownership-v1', status: 'pass', scope: input.processOwnershipScope,
  } }), /file identity/i);
  const altered = structuredClone(input.uiRuns); altered[0].cachedTopicSearchMs = 1;
  assert.throws(() => buildNativeReferenceRecord({ ...input, uiRuns: altered }), /uiRuns.*complete.*raw series/i);
  const samples = structuredClone(input.processSamples); samples[0].rssMiB = 1;
  assert.throws(() => buildNativeReferenceRecord({ ...input, processSamples: samples }), /processSamples.*complete.*raw series/i);
});

test('a content-verified short series remains diagnostic and cannot emit a formal passing record', t => {
  const f = createNativeOwnedSeriesFixture(t, { runs: 1 });
  assert.throws(() => buildNativeReferenceRecord(ownedReferenceInput(f)), /at least 20 serial cold starts/i);
});

test("native preflight identifies a locked console without retaining session personal data", () => {
  const result = nativeRunner.readMacGuiSession({
    platform: "darwin",
    exec: () => '"IOConsoleLocked" = Yes\n"IOConsoleUsers" = ({"kCGSSessionOnConsoleKey"=Yes,"CGSSessionScreenIsLocked"=Yes,"kCGSSessionUserNameKey"="private-user"})',
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.locked, true);
  assert.equal(result.onConsole, true);
  assert.match(result.reason, /locked/i);
  assert.doesNotMatch(JSON.stringify(result), /private-user/);
});

test("native preflight accepts an unlocked console and fails closed on unknown session data", () => {
  const read = (output) => nativeRunner.readMacGuiSession({ platform: "darwin", exec: () => output });
  assert.equal(read('"IOConsoleLocked" = No\n"kCGSSessionOnConsoleKey"=Yes').status, "pass");
  assert.equal(read('"IOConsoleLocked" = No\n"kCGSSessionOnConsoleKey"=No').status, "blocked");
  assert.equal(read('').status, "blocked");
  assert.equal(nativeRunner.readMacGuiSession({ platform: "darwin", exec: () => { throw new Error("unavailable"); } }).status, "blocked");
});

test("native preflight selects the current UID from multiple quoted console sessions", () => {
  const result = nativeRunner.readMacGuiSession({
    platform: "darwin",
    uid: 502,
    exec: () => '"IOConsoleLocked" = No\n"IOConsoleUsers" = ({"kCGSSessionUserIDKey"=501,"kCGSSessionOnConsoleKey"=No},{"kCGSSessionUserIDKey"=502,"kCGSSessionOnConsoleKey"=Yes})',
  });
  assert.equal(result.status, "pass");
  assert.equal(result.locked, false);
  assert.equal(result.onConsole, true);
});

test("locked-session preflight writes blocked evidence without launching a native binary", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "penguin-phase-e-locked-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "locked.json");
  let spawnCalls = 0;
  const record = await nativeRunner.runNativeReleaseReference({
    binary: "/nonexistent/phase-e-native-test", output, runs: 20,
    readSession: () => ({ status: "blocked", locked: true, onConsole: true, reason: "macOS console is locked" }),
    spawnProcess: () => { spawnCalls += 1; throw new Error("must not launch while locked"); },
  });
  assert.equal(record.status, "blocked");
  assert.equal(record.result.guiSession.locked, true);
  assert.match(record.result.blockedReason, /locked/);
  assert.equal(spawnCalls, 0);
  assert.equal(JSON.parse(readFileSync(output, "utf8")).result.guiSession.locked, true);
});

test("native reference records require explicit Tauri WebView UI provenance", () => {
  assert.throws(
    () => buildNativeReferenceRecord({
      uiRuns,
      processSamples: [
        { phase: "idle", rssMiB: 100, cpuPercent: 0.2 },
        { phase: "active", rssMiB: 200, cpuPercent: 0.6 },
      ],
      buildProfile: "release",
      referenceMachine: true,
      dataSource: "fixture",
      command: "test",
      artifact,
      processEvidence,
      nativeReportChannel: "tauri-ipc-file",
    }),
    /uiEvidenceSource/u,
  );
});

test("native reference construction blocks missing UI/provenance instead of emitting a pass", () => {
  assert.throws(
    () => buildNativeReferenceRecord({
      uiRuns: [],
      processSamples: [],
      buildProfile: "debug",
      referenceMachine: false,
      dataSource: "fixture",
      command: "test",
    }),
    /uiRuns.*sample|processSamples.*sample|release|referenceMachine/i,
  );
});

test("native reference construction rejects a report without Tauri IPC provenance", () => {
  assert.throws(
    () => buildNativeReferenceRecord({
      uiRuns,
      processSamples: [
        { phase: "idle", rssMiB: 100, cpuPercent: 0.2 },
        { phase: "active", rssMiB: 200, cpuPercent: 0.6 },
      ],
      buildProfile: "release",
      referenceMachine: true,
      dataSource: "fixture",
      command: "test",
      artifact,
      processEvidence,
      uiEvidenceSource: "tauri-webview",
      nativeReportChannel: "http-collector",
    }),
    /nativeReportChannel/u,
  );
});

test("native process samples keep the post-ready idle window separate from active UI work", () => {
  const samples = [
    { status: "pass", timestampMs: 1_000, rssMiB: 100, cpuPercent: 0.2 },
    { status: "pass", timestampMs: 2_000, rssMiB: 101, cpuPercent: 0.3 },
    { status: "pass", timestampMs: 3_000, rssMiB: 200, cpuPercent: 2 },
    { status: "pass", timestampMs: 4_000, rssMiB: 210, cpuPercent: 3 },
  ];
  assert.deepEqual(
    classifyNativeProcessSamples(samples, { readyAtMs: 1_000, finalAtMs: 4_000, idleWindowMs: 1_500 }),
    {
      idle: [samples[0], samples[1]],
      active: [samples[2], samples[3]],
    },
  );
});

test('native phase metrics exclude startup and cross-ready RSS while retaining an ineligible nonzero CPU delta', () => {
  const phaseSample = (phase, at, rss, cpu, eligible) => ({status: 'pass',
    scope: 'native-phase-inventory-content-only', phase, performanceEligible: phase === 'post-ready',
    cpuPerformanceEligible: eligible, timestampMs: at, rssMiB: rss, cpuPercent: cpu,
    cpuStatus: 'verified-counter-delta', cpuObservationStartedAtMs: at - 100, cpuObservationFinishedAtMs: at});
  const run = {launchedAtMs: 500, readyAtMs: 1000, finalAtMs: 4000, reportNonce: 'synthetic-phase-metrics',
    samples: [phaseSample('startup', 1100, 9999, 99, false), phaseSample('cross-ready', 1200, 8888, 88, false),
      phaseSample('post-ready', 1400, 100, 77, false), phaseSample('post-ready', 1700, 100, 0.5, true),
      phaseSample('post-ready', 3200, 200, 2, true)],
    finalMessage: {result: {longTaskApi: 'available', uiRuns: [{cachedPageSwitchMs: 40, cachedTopicSearchMs: 30, longTasksMs: []}]}},
    exitCheck: {status: 'pass'}};
  const derived = deriveNativeReferenceEvidence([run]);
  assert.equal(derived.budgets.idleMemoryMiB.summary.p95, 100);
  assert.equal(derived.budgets.idleCpuPercent.summary.p95, 0.5);
  assert.equal(derived.metricSampleCounts.rawProcess, 5);
  assert.equal(derived.metricSampleCounts.unclassifiedProcess, 2);
  assert.equal(derived.metricSampleCounts.startupProcess, 1);
  assert.equal(derived.metricSampleCounts.crossReadyProcess, 1);
  assert.equal(derived.metricSampleCounts.postReadyProcess, 3);
  assert.equal(derived.metricSampleCounts.excludedIdleCpuIntervals, 1);
  assert.equal(derived.processSamples.find(sample => sample.cpuPercent === 77).cpuMetricExclusion, 'interval-outside-phase');
  assert.equal(derived.processSamples[0].nativePhase, 'post-ready');
  assert.equal(run.samples[0].rssMiB, 9999, 'raw startup data must stay intact');
});

test("native exit evidence rejects a stale snapshot or an early process exit", () => {
  const before = { status: "pass", rootPid: 42, pids: [42, 43] };
  assert.equal(
    processExitCheck(before, {
      childPid: 42,
      exitedBeforeStop: true,
      readRows: () => [],
    }).status,
    "fail",
  );
  assert.equal(
    processExitCheck(before, {
      childPid: 41,
      readRows: () => [],
    }).status,
    "blocked",
  );
  assert.equal(
    processExitCheck(before, {
      childPid: 42,
      shutdownSignalSent: false,
      readRows: () => [],
    }).status,
    "fail",
  );
});

test("native exit evidence blocks when the post-exit process table is unavailable", () => {
  const before = { status: "pass", rootPid: 42, pids: [42, 43] };
  assert.equal(
    processExitCheck(before, {
      childPid: 42,
      shutdownSignalSent: true,
      readRows: () => [],
    }).status,
    "blocked",
  );
});

test("native exit evidence fails when controlled shutdown escalates to SIGKILL", () => {
  const before = { status: "pass", rootPid: 42, pids: [42] };
  assert.equal(
    processExitCheck(before, {
      childPid: 42,
      shutdownSignalSent: true,
      killEscalated: true,
      readRows: () => [],
    }).status,
    "fail",
  );
});

test("native exit evidence retries a transient owned-process snapshot before passing", async () => {
  const before = { status: "pass", rootPid: 42, pids: [42] };
  let reads = 0;
  const result = await waitForControlledExitCheck(
    before,
    {
      childPid: 42,
      shutdownSignalSent: true,
      readRows: () => reads++ === 0 ? [{ pid: 42 }] : [{ pid: 99 }],
    },
    { timeoutMs: 100, pollMs: 1 },
  );
  assert.equal(result.status, "pass");
  assert.ok(reads >= 2);
});

test("native report collector accepts the WebView CORS preflight and JSON report", async (t) => {
  const collector = createReportCollector(0);
  await collector.listen();
  t.after(async () => collector.close());
  const port = collector.port();
  assert.ok(Number.isInteger(port) && port > 0);

  const preflight = await fetch(`http://127.0.0.1:${port}`, {
    method: "OPTIONS",
    headers: {
      origin: "tauri://localhost",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

  const post = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "tauri://localhost" },
    body: JSON.stringify({ kind: "ready", phase: "E" }),
  });
  assert.equal(post.status, 204);
  assert.deepEqual(await collector.waitFor((message) => message.kind === "ready", 1_000), {
    kind: "ready",
    phase: "E",
  });

  const oversized = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "tauri://localhost" },
    body: "x".repeat(512 * 1024 + 1),
  });
  assert.equal(oversized.status, 413);
});

test("native JSONL report reader ignores incomplete lines without promoting them", () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-native-report-"));
  const report = join(root, "report.jsonl");
  writeFileSync(report, '{"kind":"ready"}\nnot-json\n{"kind":"final"}\n', "utf8");
  try {
    assert.deepEqual(readReportFileMessages(report), [{ kind: "ready" }, { kind: "final" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native JSONL report reader filters foreign run nonces before classifying IPC evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "phase-e-native-nonce-"));
  const report = join(root, "report.jsonl");
  writeFileSync(
    report,
    `${JSON.stringify({ kind: "ready", reportNonce: "foreign" })}\n${JSON.stringify({ kind: "ready", reportNonce: "owned" })}\n`,
    "utf8",
  );
  try {
    assert.deepEqual(readReportFileMessages(report, { expectedNonce: "owned" }), [{
      kind: "ready",
      reportNonce: "owned",
    }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("native runner treats an explicit blocked report as a readiness terminal", () => {
  assert.equal(isNativeReadinessMessage({ kind: "ready" }), true);
  assert.equal(isNativeReadinessMessage({ kind: "blocked", status: "blocked" }), true);
  assert.equal(isNativeReadinessMessage({ kind: "native-webview-state" }), false);
});

test("native report channel keeps an IPC blocked report authoritative before ready", () => {
  assert.equal(
    classifyNativeReportChannel([
      { kind: "native-process-started" },
      { kind: "blocked", status: "blocked" },
    ]),
    "tauri-ipc-file",
  );
  assert.equal(classifyNativeReportChannel([]), "http-collector");
});

test("native harness keeps the report on real Tauri IPC while broker calls use the run-scoped fixture", () => {
  const source = readFileSync(join(repoRoot, "e2e/broker-panel-harness.tsx"), "utf8");
  const configSource = readFileSync(join(repoRoot, "vite.phase-e-native.config.ts"), "utf8");
  const shimSource = readFileSync(join(repoRoot, "e2e/phase-e-native-tauri-core.ts"), "utf8");
  assert.match(source, /nativeReportInvoke/);
  assert.match(source, /__PENGUIN_PHASE_E_NATIVE_INVOKE__/);
  assert.match(source, /window\.__PENGUIN_PHASE_E_NATIVE_INVOKE__\s*=\s*invoke/);
  const nativeBranch = source.slice(
    source.indexOf("if (nativeTauriAvailable)"),
    source.indexOf("if (!nativeTauriAvailable)"),
  );
  assert.doesNotMatch(nativeBranch, /window\.__TAURI_INTERNALS__\s*=/);
  assert.match(configSource, /@tauri-apps\/api\/core/);
  assert.match(configSource, /phase-e-native-tauri-core/);
  assert.match(shimSource, /command !== "phase_e_native_report"/);
  assert.match(shimSource, /__PENGUIN_PHASE_E_NATIVE_INVOKE__/);
  assert.match(shimSource, /__TAURI_INTERNALS__\?\.invoke/);
  assert.match(source, /native-harness-step/);
  assert.match(source, /active-state-visible/);
  assert.match(source, /prepare-complete/);
  assert.match(source, /native-webview-state/);
  assert.match(source, /visibilityState/);
  assert.match(source, /sample: "settled"/);
  assert.match(source, /waitedMs/);
  assert.match(source, /page-switch-start/);
  assert.match(source, /page-switch-complete/);
  assert.match(source, /findTopicSearch/);
  assert.match(source, /topology selection is recreated once/);
  assert.match(source, /searchSamples/);
  assert.match(source, /search-filtered/);
  assert.match(source, /search-restored/);
  assert.match(source, /readiness timeout: \$\{label\}/);
});

test("native release builder embeds the Phase E dist in an unsigned .app bundle", () => {
  const source = readFileSync(join(repoRoot, "scripts/broker-phase-e-native-build.mjs"), "utf8");
  assert.match(source, /vite\.phase-e-native\.config\.ts/);
  assert.match(source, /frontendDist: .*measurementLayout\.dist/);
  assert.match(source, /tauri/);
  assert.match(source, /--no-sign/);
  assert.match(source, /--bundles/);
  assert.match(source, /--features/);
  assert.match(source, /phase-e-native-harness,tauri\/custom-protocol/);
  assert.match(source, /measurementLayout\.productName/);
});

test("native release records Rust startup and Tauri page-load diagnostics without promoting them", () => {
  const libSource = readFileSync(join(repoRoot, "src-tauri/src/lib.rs"), "utf8");
  const sinkSource = readFileSync(join(repoRoot, "src-tauri/src/broker/phase_e_native.rs"), "utf8");
  assert.match(libSource, /phase_e_native_process_started/);
  assert.match(libSource, /\.on_page_load\(/);
  assert.match(libSource, /phase_e_native_page_load/);
  assert.match(libSource, /PageLoadEvent::Finished/);
  assert.match(libSource, /webview\.eval\(PHASE_E_NATIVE_DIAGNOSTIC_SCRIPT\)/);
  assert.match(libSource, /phase_e_native_eval_failed/);
  assert.match(libSource, /native-js-invoke-unavailable/);
  assert.match(libSource, /feature = "phase-e-native-harness"/);
  assert.match(libSource, /get_webview_window\("main"\)/);
  assert.match(libSource, /window\.show\(\)\?/);
  assert.match(libSource, /window\.set_focus\(\)\?/);
  assert.match(libSource, /RunEvent::Ready/);
  assert.match(libSource, /activateIgnoringOtherApps\(true\)/);
  assert.match(libSource, /NSRunningApplication::currentApplication/);
  assert.match(libSource, /activateWithOptions/);
  assert.match(libSource, /phase_e_native_activate/);
  assert.match(readFileSync(join(repoRoot, "src-tauri/src/broker/phase_e_native.rs"), "utf8"), /get_webview_window\("main"\)/);
  assert.match(readFileSync(join(repoRoot, "src-tauri/src/broker/phase_e_native.rs"), "utf8"), /phase_e_native_activate/);
  assert.match(readFileSync(join(repoRoot, "e2e/broker-panel-harness.tsx"), "utf8"), /phase_e_native_activate/);
  assert.doesNotMatch(libSource, /append_invoke_initialization_script/);
  assert.match(sinkSource, /native-process-started/);
  assert.match(sinkSource, /std::process::id/);
  assert.match(sinkSource, /native-page-load/);
  assert.match(sinkSource, /BROKER_PHASE_E_NATIVE_REPORT_NONCE/);
  assert.match(sinkSource, /reportNonce/);
  assert.match(sinkSource, /native-page-eval-error/);
  assert.match(sinkSource, /diagnostic report failed/);
  assert.match(libSource, /native-js-bootstrap/);
  assert.match(libSource, /native-js-error/);
  const productionSinkSource = sinkSource.slice(0, sinkSource.indexOf("#[cfg(test)]"));
  assert.doesNotMatch(productionSinkSource, /"kind"\s*:\s*"(?:ready|final|blocked)"/u);
});

test("native runner retains controlled-exit diagnostics when record construction blocks", () => {
  const source = readFileSync(join(repoRoot, "scripts/broker-phase-e-native-run.mjs"), "utf8");
  assert.match(source, /runDiagnostics/);
  assert.match(source, /exitCheck: run\.exitCheck/);
  assert.match(source, /killEscalated/);
  assert.match(source, /processOwnershipScope/);
});

test("native runner binds the final readiness wait to the run nonce", () => {
  const source = readFileSync(join(repoRoot, "scripts/broker-phase-e-native-run.mjs"), "utf8");
  const finalWaitStart = source.indexOf("const finalMessage = await waitForNativeMessage");
  const finalWaitEnd = source.indexOf("collectSample();", finalWaitStart);
  const finalWait = source.slice(finalWaitStart, finalWaitEnd);
  assert.match(finalWait, /expectedNonce:\s*reportNonce/);
  assert.match(source, /readyReceivedAtMs = Date\.now\(\)/);
  assert.match(source, /launchservices-app/);
  assert.match(source, /\/usr\/bin\/open/);
});
