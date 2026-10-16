import {verifyNormalAppFormalActivity} from './broker-phase-e-normal-activity.mjs';
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { nativeOwnedRawFingerprint, readNativeOwnedSeries } from "./broker-phase-e-native-ownership.mjs";
import { nativeMeasurementDescriptor } from "../e2e/phase-e-measurement-mode.mjs";
import { normalAppMeasurementDescriptor, normalAppResourceBoundary } from '../e2e/phase-e-normal-protocol.mjs';
import {
  PHASE_E_BUDGETS,
  evaluateBudget,
  summarizeSamples,
  validateEvidenceRecord,
} from "./broker-phase-e-contract.mjs";

const NATIVE_REFERENCE_SUBJECT = "penguin-tauri-native-app";
const REFERENCE_BUDGETS = Object.fromEntries(
  Object.entries(PHASE_E_BUDGETS).filter(([name]) => name !== "longRunHours"),
);

function finiteNonNegative(value, label) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} must be a finite non-negative number`);
  }
  return value;
}

function requireSamples(samples, label) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError(`${label} must contain at least one sample`);
  }
  return samples;
}

function requireArtifactIdentity(artifact) {
  if (!artifact || typeof artifact !== "object" || Array.isArray(artifact)) {
    throw new TypeError("artifact identity is required");
  }
  if (typeof artifact.path !== "string" || artifact.path.trim() === "" || !artifact.path.startsWith("/")) {
    throw new TypeError("artifact.path must be an absolute path");
  }
  if (!Number.isInteger(artifact.bytes) || artifact.bytes <= 0) {
    throw new TypeError("artifact.bytes must be a positive integer");
  }
  if (!/^[a-f0-9]{64}$/u.test(artifact.sha256 ?? "")) {
    throw new TypeError("artifact.sha256 must be a lowercase SHA-256 digest");
  }
  return artifact;
}

function requireLaunchBundleIdentity(bundle) {
  if (!bundle || typeof bundle !== "object" || Array.isArray(bundle)) {
    throw new TypeError("launchBundle identity is required for a LaunchServices reference run");
  }
  if (typeof bundle.path !== "string" || !bundle.path.startsWith("/") || !bundle.path.endsWith(".app")) {
    throw new TypeError("launchBundle.path must be an absolute .app bundle path");
  }
  requireArtifactIdentity(bundle.executable);
  requireArtifactIdentity(bundle.infoPlist);
  return bundle;
}

function requireProcessEvidence(processEvidence) {
  if (!processEvidence || typeof processEvidence !== "object" || Array.isArray(processEvidence)) {
    throw new TypeError("processEvidence is required");
  }
  if (!Number.isInteger(processEvidence.sampleCount) || processEvidence.sampleCount <= 0) {
    throw new TypeError("processEvidence.sampleCount must be a positive integer");
  }
  if (!Array.isArray(processEvidence.runs) || processEvidence.runs.length === 0) {
    throw new TypeError("processEvidence.runs must contain at least one native run");
  }
  for (const [index, run] of processEvidence.runs.entries()) {
    if (!run || typeof run !== "object" || !Number.isInteger(run.sampleCount) || run.sampleCount <= 0) {
      throw new TypeError(`processEvidence.runs[${index}].sampleCount must be a positive integer`);
    }
    if (run.exitCheck?.status !== "pass") {
      throw new TypeError(`processEvidence.runs[${index}].exitCheck must be pass`);
    }
    if (typeof run.reportNonce !== "string" || run.reportNonce.trim() === "") {
      throw new TypeError(`processEvidence.runs[${index}].reportNonce is required`);
    }
  }
  return processEvidence;
}

function summarizeUiMetric(runs, key) {
  return summarizeSamples(runs.map((run) => finiteNonNegative(run[key], `uiRuns.${key}`))).p95;
}

export function summarizeNativeUiRuns(
  uiRuns,
  { requireFrameGapEvidence = false, coldStartSamples } = {},
) {
  requireSamples(uiRuns, "uiRuns");
  for (const [index, run] of uiRuns.entries()) {
    if (!run || typeof run !== "object" || Array.isArray(run)) {
      throw new TypeError(`uiRuns[${index}] must be an object`);
    }
    if (!Array.isArray(run.longTasksMs)) {
      throw new TypeError(`uiRuns[${index}].longTasksMs must be an array`);
    }
    run.longTasksMs.forEach((value) => finiteNonNegative(value, `uiRuns[${index}].longTasksMs`));
    if (run.frameGapsMs !== undefined && !Array.isArray(run.frameGapsMs)) {
      throw new TypeError(`uiRuns[${index}].frameGapsMs must be an array when provided`);
    }
    (run.frameGapsMs ?? []).forEach((value) => finiteNonNegative(value, `uiRuns[${index}].frameGapsMs`));
  }
  const longTasks = uiRuns.flatMap((run) => run.longTasksMs);
  const frameGaps = uiRuns.flatMap((run) => run.frameGapsMs ?? []);
  if (requireFrameGapEvidence && uiRuns.some((run) => (run.frameGapsMs ?? []).length === 0)) {
    throw new TypeError("every uiRun must contain at least one frameGapsMs sample for the rAF fallback");
  }
  const summary = {
    coldStartMsP95: coldStartSamples === undefined ? summarizeUiMetric(uiRuns, "coldStartMs") :
      summarizeSamples(requireSamples(coldStartSamples,"coldStartSamples").map(value=>finiteNonNegative(value,"coldStartSamples"))).p95,
    cachedPageSwitchMsP95: summarizeUiMetric(uiRuns, "cachedPageSwitchMs"),
    cachedTopicSearchMsP95: summarizeUiMetric(uiRuns, "cachedTopicSearchMs"),
    mainThreadLongTaskMs: longTasks.length > 0 ? Math.max(...longTasks) : 0,
  };
  if (frameGaps.length > 0) summary.mainThreadStallMs = Math.max(...frameGaps);
  return summary;
}

function processMetricValues(processSamples, phase, key) {
  const values = []; let initial = 0; let excludedIntervals = 0;
  for (const sample of processSamples.filter(item => item.phase === phase)) {
    if (key === "cpuPercent" && sample.cpuStatus === "initial-counter-sample") {
      if (sample.cpuPercent !== null) throw new TypeError("initial CPU sample must retain a null counter delta");
      initial++; continue;
    }
    if (key === 'cpuPercent' && sample.cpuStatus === 'membership-changed-counter-baseline') {
      if (sample.cpuPercent !== null) throw new TypeError('changed membership CPU baseline must retain a null counter delta');
      excludedIntervals++; continue;
    }
    const value = finiteNonNegative(sample[key], `processSamples.${phase}.${key}`);
    if (key === "cpuPercent" && sample.cpuMetricExclusion === "interval-outside-phase") { excludedIntervals++; continue; }
    values.push(value);
  }
  return { values, initial, excludedIntervals };
}

function processSummary(processSamples, phase, key) {
  const { values } = processMetricValues(processSamples, phase, key);
  requireSamples(values, `processSamples.${phase}.${key}`);
  return summarizeSamples(values).p95;
}

function annotateCpuWindow(sample, phase, start, end) {
  const nativePhase = sample.scope === 'native-phase-inventory-content-only' ? {nativePhase: sample.phase} : {};
  sample = {...sample, ...nativePhase};
  if (sample.cpuStatus === undefined) return { ...sample, phase }; // Legacy diagnostic input only.
  if (sample.cpuStatus === "initial-counter-sample") {
    if (sample.cpuPercent !== null) throw new TypeError("initial CPU sample must retain a null counter delta");
    return { ...sample, phase, cpuMetricExclusion: "initial-counter-sample" };
  }
  if (sample.cpuStatus === 'membership-changed-counter-baseline') {
    if (sample.cpuPercent !== null) throw new TypeError('changed membership CPU baseline must retain a null counter delta');
    return { ...sample, phase, cpuMetricExclusion: 'membership-changed-counter-baseline' };
  }
  const lower = sample.cpuObservationStartedAtMs, upper = sample.cpuObservationFinishedAtMs;
  if (sample.cpuStatus !== "verified-counter-delta" || !Number.isFinite(lower) || !Number.isFinite(upper) ||
    lower < 0 || upper <= lower || sample.timestampMs < lower || sample.timestampMs > upper) {
    throw new TypeError("verified CPU delta requires its complete ordered observation interval");
  }
  return { ...sample, phase, ...(lower < start || upper > end ||
    (sample.scope === 'native-phase-inventory-content-only' && sample.cpuPerformanceEligible !== true)
    ? { cpuMetricExclusion: "interval-outside-phase" } : {}) };
}

export function classifyNativeProcessSamples(
  samples,
  { readyAtMs, idleReadyAtMs, finalAtMs, idleWindowMs = 2_000 } = {},
) {
  if (!Array.isArray(samples)) throw new TypeError("samples must be an array");
  if (!Number.isFinite(readyAtMs) || !Number.isFinite(finalAtMs) || finalAtMs < readyAtMs) {
    throw new TypeError("readyAtMs/finalAtMs must be an ordered finite range");
  }
  const hasWarmupAnchor=idleReadyAtMs!==undefined;
  idleReadyAtMs??=readyAtMs;
  if (!Number.isFinite(idleReadyAtMs) || idleReadyAtMs < readyAtMs || idleReadyAtMs > finalAtMs || (hasWarmupAnchor?idleWindowMs!==2000:!Number.isFinite(idleWindowMs)||idleWindowMs<=0)) {
    throw new TypeError("ordered UI/warmup anchors and original exactly 2000ms idle window required");
  }
  const usable = samples
    .filter((sample) => sample?.status === "pass" && Number.isFinite(sample.timestampMs))
    .filter(sample => {
      if (sample.scope !== 'native-phase-inventory-content-only') return true; // Existing diagnostic interface only.
      if ((sample.formalMeasurementEndAtMs!==undefined&&(sample.formalMeasurementEndAtMs!==finalAtMs||!Number.isFinite(sample.observationFinishedAtMs))) || !['startup', 'cross-ready', 'post-ready'].includes(sample.phase) ||
          sample.performanceEligible !== (sample.phase === 'post-ready' && (sample.formalMeasurementEndAtMs===undefined || sample.observationFinishedAtMs<=finalAtMs)) || typeof sample.cpuPerformanceEligible !== 'boolean' ||
          (sample.cpuPerformanceEligible && !sample.performanceEligible)) {
        throw new TypeError('native phase eligibility is inconsistent with its derived phase');
      }
      return sample.performanceEligible;
    })
    .sort((left, right) => left.timestampMs - right.timestampMs);
  const idleEnd = idleReadyAtMs + idleWindowMs;
  return {
    idle: usable.filter((sample) => sample.timestampMs >= idleReadyAtMs && sample.timestampMs < idleEnd),
    active: usable.filter((sample) => sample.timestampMs >= idleEnd && sample.timestampMs <= finalAtMs),
  };
}

function buildBudgetResults(uiSummary, processSamples, { longTaskApi = "available" } = {}) {
  const budgets = {
    coldStartMsP95: { summary: { p95: uiSummary.coldStartMsP95 } },
    cachedPageSwitchMsP95: { summary: { p95: uiSummary.cachedPageSwitchMsP95 } },
    cachedTopicSearchMsP95: { summary: { p95: uiSummary.cachedTopicSearchMsP95 } },
    idleMemoryMiB: { summary: { p95: processSummary(processSamples, "idle", "rssMiB") } },
    activeMemoryMiB: { summary: { p95: processSummary(processSamples, "active", "rssMiB") } },
    idleCpuPercent: { summary: { p95: processSummary(processSamples, "idle", "cpuPercent") } },
  };
  if (longTaskApi === "available") {
    budgets.mainThreadLongTaskMs = { summary: { max: uiSummary.mainThreadLongTaskMs } };
  }
  if (longTaskApi !== "available" && Number.isFinite(uiSummary.mainThreadStallMs)) {
    budgets.mainThreadStallMs = { summary: { max: uiSummary.mainThreadStallMs } };
  }
  return budgets;
}

export function deriveNativeReferenceEvidence(rawRuns, { idleWindowMs = 2_000 } = {}) {
  requireSamples(rawRuns, "rawRuns");
  const coldStartSamples = rawRuns.map((run,index) => {
    const start=finiteNonNegative(run?.launchedAtMs,`rawRuns[${index}].launchedAtMs`);
    const ready=finiteNonNegative(run?.readyAtMs,`rawRuns[${index}].readyAtMs`);
    if (ready < start) throw new TypeError("runner readiness must not precede the frozen launch anchor");
    return ready-start;
  });
  const uiRuns = rawRuns.flatMap((run, index) => {
    const launchedAtMs = finiteNonNegative(run?.launchedAtMs, `rawRuns[${index}].launchedAtMs`);
    const readyAtMs = finiteNonNegative(run?.readyAtMs, `rawRuns[${index}].readyAtMs`);
    const finalUiRuns = run?.finalMessage?.result?.uiRuns;
    if (!Array.isArray(finalUiRuns) || finalUiRuns.length === 0) {
      throw new TypeError(`rawRuns[${index}].finalMessage.result.uiRuns must contain at least one run`);
    }
    const coldStartMs = Math.max(0, readyAtMs - launchedAtMs);
    return finalUiRuns.map((uiRun) => ({ ...uiRun, coldStartMs }));
  });
  const processSamples = rawRuns.flatMap((run, index) => {
    const normal=run.finalMessage?.result?.measurement?.surface==='normal-App';
    const idleReadyAtMs=normal?normalAppResourceBoundary(run).idleReadyAtMs:run.readyAtMs;
    const formalEndAtMs=normal?verifyNormalAppFormalActivity(run).finishedAtMs:run.finalAtMs;
    const classified = classifyNativeProcessSamples(run?.samples, {
      readyAtMs: run?.readyAtMs,
      idleReadyAtMs,
      finalAtMs: formalEndAtMs,
      idleWindowMs,
    });
    if (classified.idle.length === 0 || classified.active.length === 0) {
      throw new TypeError(`rawRuns[${index}] must contain both idle and active process samples`);
    }
    return [
      ...classified.idle.map(sample => annotateCpuWindow(sample,"idle",idleReadyAtMs,idleReadyAtMs+idleWindowMs)),
      ...classified.active.map(sample => annotateCpuWindow(sample,"active",idleReadyAtMs+idleWindowMs,formalEndAtMs)),
    ];
  });
  const longTaskModes = new Set(rawRuns.map((run) => run.finalMessage?.result?.longTaskApi));
  if (longTaskModes.size !== 1) {
    throw new TypeError("native runs must use one consistent longTaskApi mode; mixed WebView capabilities are not comparable");
  }
  const longTaskApi = [...longTaskModes][0];
  if (longTaskApi !== "available" && longTaskApi !== "unavailable") {
    throw new TypeError(`native runs reported unsupported longTaskApi mode: ${String(longTaskApi)}`);
  }
  const fallbackModes = new Set(rawRuns.map((run) => run.finalMessage?.result?.mainThreadStallApi));
  const mainThreadStallApi = longTaskApi === "unavailable"
    ? (fallbackModes.size === 1 && fallbackModes.has("request-animation-frame-gap")
      ? "request-animation-frame-gap"
      : undefined)
    : undefined;
  if (longTaskApi === "unavailable" && !mainThreadStallApi) {
    throw new TypeError("native runs with unavailable longTaskApi must all provide request-animation-frame-gap evidence");
  }
  const uiSummary = summarizeNativeUiRuns(uiRuns, {
    requireFrameGapEvidence: longTaskApi !== "available",
    coldStartSamples,
  });
  const budgets = buildBudgetResults(uiSummary, processSamples, { longTaskApi });
  const processEvidence = {
    runs: rawRuns.map((run) => ({
      readyAtMs: run.readyAtMs,
      finalAtMs: run.finalAtMs,
      sampleCount: run.samples.length,
      reportNonce: run.reportNonce,
      exitCheck: run.exitCheck,
    })),
    sampleCount: processSamples.length,
  };
  const rawSamples = rawRuns.flatMap(run=>run.samples);
  const idleCpu = processMetricValues(processSamples,"idle","cpuPercent");
  const metricSampleCounts = {
    coldStart:coldStartSamples.length,ui:uiRuns.length,
    idleMemory:processSamples.filter(sample=>sample.phase==="idle").length,
    activeMemory:processSamples.filter(sample=>sample.phase==="active").length,
    idleCpu:idleCpu.values.length,
    rawProcess:rawSamples.length,passedProcess:rawSamples.filter(sample=>sample.status==="pass").length,
    blockedProcess:rawSamples.filter(sample=>sample.status==="blocked").length,
    unclassifiedProcess:rawSamples.filter(sample=>sample.status==="pass").length-processSamples.length,
    initialIdleCpu:idleCpu.initial,excludedIdleCpuIntervals:idleCpu.excludedIntervals,
    ...(rawSamples.some(sample => sample.scope === 'native-phase-inventory-content-only') ? {
      startupProcess: rawSamples.filter(sample => sample.status === 'pass' && sample.phase === 'startup').length,
      crossReadyProcess: rawSamples.filter(sample => sample.status === 'pass' && sample.phase === 'cross-ready').length,
      postReadyProcess: rawSamples.filter(sample => sample.status === 'pass' && sample.phase === 'post-ready').length,
    } : {}),
  };
  return { uiRuns, coldStartSamples, metricSampleCounts, processSamples, budgets, processEvidence, longTaskApi, mainThreadStallApi };
}

export function buildNativeReferenceRecord({
  rawRuns,
  sourceRoot = process.cwd(),
  resolveNativeExecutable,
  uiRuns,
  coldStartSamples,
  metricSampleCounts,
  processSamples,
  buildProfile,
  referenceMachine,
  dataSource,
  uiEvidenceSource,
  command,
  machine,
  artifact,
  processEvidence,
  processOwnershipEvidence,
  nativeReportChannel,
  longTaskApi,
  mainThreadStallApi,
  readyTimestampSource,
  launchMode,
  processOwnershipScope,
  launchBundle,
  limitations = [],
}) {
  requireSamples(uiRuns, "uiRuns");
  requireSamples(processSamples, "processSamples");
  if (buildProfile !== "release") {
    throw new TypeError("buildProfile must be release");
  }
  if (referenceMachine !== true) {
    throw new TypeError("referenceMachine must be true");
  }
  if (uiEvidenceSource !== "tauri-webview") {
    throw new TypeError("uiEvidenceSource must be tauri-webview");
  }
  if (dataSource !== "fixture" && dataSource !== "isolated-local") {
    throw new TypeError("dataSource must be fixture or isolated-local");
  }
  if (typeof command !== "string" || command.trim() === "") {
    throw new TypeError("command is required");
  }
  requireArtifactIdentity(artifact);
  requireProcessEvidence(processEvidence);
  if (nativeReportChannel !== "tauri-ipc-file") {
    throw new TypeError("nativeReportChannel must be tauri-ipc-file for reference evidence");
  }
  if (longTaskApi !== "available" && longTaskApi !== "unavailable") {
    throw new TypeError("longTaskApi must be available or unavailable");
  }
  const usesFrameGapFallback = longTaskApi !== "available";
  if (usesFrameGapFallback && mainThreadStallApi !== "request-animation-frame-gap") {
    throw new TypeError("unsupported longTaskApi requires request-animation-frame-gap evidence");
  }
  if (readyTimestampSource !== "runner-observed") {
    throw new TypeError("readyTimestampSource must be runner-observed for reference evidence");
  }
  if (launchMode !== "launchservices-app") {
    throw new TypeError("launchMode must be launchservices-app for reference evidence");
  }
  if (processOwnershipScope !== "tauri-app-plus-webkit-xpc") {
    throw new TypeError("processOwnershipScope must cover the Tauri app and owned WebKit XPC processes");
  }
  requireLaunchBundleIdentity(launchBundle);
  rawRuns = structuredClone(rawRuns);
  readNativeOwnedSeries(processOwnershipEvidence, {
    sourceRoot, rawRuns, artifact, launchBundle, resolveExecutable: resolveNativeExecutable,
  });
  const derived = deriveNativeReferenceEvidence(rawRuns);
  if (rawRuns.length < 20) throw new TypeError("native reference requires at least 20 serial cold starts");
  const measurement = rawRuns.every(run=>run.finalMessage?.result?.measurement?.surface==='normal-App')?normalAppMeasurementDescriptor('reference'):nativeMeasurementDescriptor('reference');
  for (const run of rawRuns) {
    const ready = run.reportMessages.find(message => message.kind === 'ready');
    if (!ready?.result?.measurement || !run.finalMessage.result?.measurement ||
        nativeOwnedRawFingerprint(ready.result.measurement) !== nativeOwnedRawFingerprint(measurement) ||
        nativeOwnedRawFingerprint(run.finalMessage.result?.measurement) !== nativeOwnedRawFingerprint(measurement) ||
        run.finalMessage.result.uiRuns.some(row => row.timingTrace !== undefined)) {
      throw new TypeError('native reference measurement requires matching nonintrusive reference descriptors without diagnostic traces');
    }
  }
  for (const [name, supplied] of Object.entries({ uiRuns, processSamples, processEvidence, coldStartSamples, metricSampleCounts })) {
    if (supplied === undefined || nativeOwnedRawFingerprint(supplied) !== nativeOwnedRawFingerprint(derived[name])) {
      throw new TypeError(`${name} must match the complete content-verified native raw series`);
    }
  }
  if (longTaskApi !== derived.longTaskApi || mainThreadStallApi !== derived.mainThreadStallApi) {
    throw new TypeError("native capability mode must match the complete raw series");
  }

  const uiSummary = summarizeNativeUiRuns(uiRuns, {
    requireFrameGapEvidence: usesFrameGapFallback,
    coldStartSamples,
  });
  const budgets = buildBudgetResults(uiSummary, processSamples, { longTaskApi });
  const record = {
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "reference-performance",
    status: "pass",
    command,
    result: {
      subject: NATIVE_REFERENCE_SUBJECT,
      buildProfile,
      referenceMachine,
      dataSource,
      uiEvidenceSource,
      measurement,
      nativeReportChannel,
      longTaskApi,
      ...(usesFrameGapFallback ? { mainThreadStallApi } : {}),
      readyTimestampSource,
      launchMode,
      processOwnershipScope,
      processOwnershipEvidence,
      launchBundle,
      sampleCount: uiRuns.length,
      ...(metricSampleCounts ? { metricSampleCounts } : {}),
      ...(machine ? { machine } : {}),
      ...(artifact ? { artifact } : {}),
      ...(processEvidence ? { processEvidence } : {}),
      budgets,
    },
    limitations: [
      `UI data source is ${dataSource}; this record measures the native macOS Release WebView and process tree, not external Pulsar latency.`,
      ...(usesFrameGapFallback
        ? ["The requestAnimationFrame frame-gap fallback is a user-visible stall proxy over the measured UI action windows; it can include compositor or scheduling jitter and is not equivalent to a PerformanceObserver longtask duration."]
        : []),
      ...limitations,
    ],
  };

  validateEvidenceRecord(record);
  const budgetEntries = usesFrameGapFallback
    ? [
        ...Object.entries(REFERENCE_BUDGETS).filter(([name]) => name !== "mainThreadLongTaskMs"),
        ["mainThreadStallMs", PHASE_E_BUDGETS.mainThreadLongTaskMs],
      ]
    : Object.entries(REFERENCE_BUDGETS);
  const failures = budgetEntries
    .map(([name, budget]) => [name, evaluateBudget({ ...record, result: budgets[name] }, budget)])
    .filter(([, evaluation]) => evaluation.status !== "pass");
  if (failures.length > 0) {
    record.status = "fail";
    record.result.budgetFailures = Object.fromEntries(failures);
  }
  return record;
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    args[key] = argv[index + 1] && !argv[index + 1].startsWith("--") ? argv[++index] : true;
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (typeof args.input !== "string" || typeof args.output !== "string") {
    process.stderr.write("usage: node scripts/broker-phase-e-native.mjs --input <samples.json> --output <evidence.json>\n");
    process.exitCode = 2;
    return;
  }
  process.stderr.write(
    "native reference evidence cannot be generated from hand-authored --input JSON; use scripts/broker-phase-e-native-run.mjs so raw runner evidence is source-bound and recomputed by the gate\n",
  );
  process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
