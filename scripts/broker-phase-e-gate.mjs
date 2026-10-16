import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  PHASE_E_BUDGETS,
  assertNoEvidencePromotion,
  evaluateBudget,
  validateEvidenceRecord,
} from "./broker-phase-e-contract.mjs";
import { deriveNativeReferenceEvidence } from "./broker-phase-e-native.mjs";
import { readNativeOwnedSeries } from "./broker-phase-e-native-ownership.mjs";
import { PHASE_E_FAULT_CASES } from "./broker-phase-e-fault-gate.mjs";
import { evaluateCspPolicy, validateReleaseEvidence } from "./broker-phase-e-release-gate.mjs";
import { verifyM2SourceFreeze } from "./broker-phase-e-m2-admission.mjs";

const STAGES = ["E0", "E1", "E2", "E3"];
const REQUIRED_NATIVE_COLD_START_RUNS = 20;
const KNOWN_EVIDENCE_LAYERS = new Set(["fixture", "chromium-stub", "native-macos", "windows", "external-pulsar"]);
const PHASE_E_SBOM_INPUTS = Object.freeze([
  "package.json",
  "pnpm-lock.yaml",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
]);

export const PHASE_E_CHECKS = Object.freeze([
  Object.freeze({
    name: "phase-e-focused",
    command: process.execPath,
    args: [
      "--test",
      "tests/broker-phase-e-benchmark.test.mjs",
      "tests/broker-phase-e-contract.test.mjs",
      "tests/broker-phase-e-docs.test.mjs",
      "tests/broker-phase-e-fault-gate.test.mjs",
      "tests/broker-phase-e-gate.test.mjs",
      "tests/broker-phase-e-native.test.mjs",
      "tests/broker-phase-e-process-sample.test.mjs",
      "tests/broker-phase-e-release.test.mjs",
    ],
  }),
  Object.freeze({ name: "phase-e-security-evidence", command: "pnpm", args: ["broker:phase-e:security"] }),
  Object.freeze({ name: "node-full", command: "pnpm", args: ["test"] }),
  Object.freeze({ name: "ui", command: "pnpm", args: ["test:ui"] }),
  Object.freeze({ name: "e2e", command: "pnpm", args: ["test:e2e"] }),
  Object.freeze({ name: "typecheck", command: "pnpm", args: ["typecheck"] }),
  Object.freeze({ name: "typecheck-e2e", command: "pnpm", args: ["typecheck:e2e"] }),
  Object.freeze({ name: "build", command: "pnpm", args: ["build"] }),
  Object.freeze({ name: "broker-gate", command: "pnpm", args: ["broker:gate"] }),
  Object.freeze({ name: "rust", command: "cargo", args: ["test", "--manifest-path", "src-tauri/Cargo.toml", "--no-fail-fast"] }),
  Object.freeze({ name: "rust-fmt", command: "cargo", args: ["fmt", "--manifest-path", "src-tauri/Cargo.toml", "--all", "--", "--check"] }),
  Object.freeze({ name: "diff-check", command: "git", args: ["diff", "--check"] }),
]);

const FINAL_REVIEW_GOAL = "please complete all please, u just do evrything for me";
const FINAL_REVIEW_MODULE = "old penguin-app Pulsar Phase E";

function acceptedReviewer(review, { reviewer, sourceRoot = process.cwd(), sourceIdentity, candidate, reviewScope } = {}) {
  if (!review || typeof review !== "object" || Array.isArray(review)) return false;
  const normalized = typeof review.verdict === "string"
    ? review.verdict.trim().replace(/\s+/g, " ").toUpperCase()
    : "";
  if (!new Set(["ACCEPT", "PASS"]).has(normalized)) return false;
  const evidence = readSourceBoundJson(review.evidence, sourceRoot);
  const accepted = Boolean(
    evidence &&
      evidence.schemaVersion === "phase-e-review-v1" &&
      evidence.phase === "E" &&
      evidence.stage === "E3" &&
      evidence.reviewer === reviewer &&
      evidence.verdict === normalized &&
      evidence.status === "pass" &&
      evidence.scope === "phase-e" &&
      evidence.noP0 === true &&
      evidence.noP1 === true &&
      typeof sourceIdentity === "string" && sourceIdentity.trim() !== "" &&
      evidence.sourceIdentity === sourceIdentity &&
      [evidence.conditions, evidence.reservations].every((value) => value === undefined ||
        (Array.isArray(value) && value.length === 0)) &&
      (!candidate || (evidence.final === true &&
        typeof evidence.reviewerIdentity === "string" && evidence.reviewerIdentity.trim() !== "" &&
        sameJsonValue(evidence.reviewScope, reviewScope) &&
        sameEvidenceIdentity(evidence.candidate, candidate, sourceRoot)))
  );
  return accepted ? evidence : null;
}

function finalReviewScope(sourceRoot) {
  try {
    return { repository: realpathSync(sourceRoot), goal: FINAL_REVIEW_GOAL, module: FINAL_REVIEW_MODULE };
  } catch {
    return null;
  }
}

function acceptedOwnerReviewerException(manifest, sourceRoot) {
  const identity = manifest.ownerDecision?.reviewerScopeDecision;
  const decision = readSourceBoundJson(identity, sourceRoot);
  if (!decision || decision.schemaVersion !== "phase-e-owner-reviewer-scope-decision-v1" ||
      !sameJsonValue(decision.instruction, {
        source: "explicit user message in this active conversation", verbatim: "ignore cc",
      }) ||
      !sameJsonValue(decision.scope, finalReviewScope(sourceRoot)) ||
      !sameJsonValue(decision.decision, {
        ignoredReviewer: "claudeCode",
        action: "do not call Claude Code and do not require a Claude Code accepted verdict for this goal",
        requiredFinalExternalReviewer: "deepSeek",
      }) ||
      [decision.conditions, decision.condition, decision.conditional].some((value) => value !== undefined)) return null;
  return { reviewer: "claudeCode", instruction: decision.instruction.verbatim, scope: decision.scope, evidence: identity };
}

function finalReviewPacket(manifest) {
  return Object.fromEntries(
    ["phase", "stages", "environmentGates", "ownerDecision", "evidence", "findings", "limitations"]
      .map((key) => [key, manifest[key]]),
  );
}

function sameEvidenceIdentity(left, right, sourceRoot) {
  return verifySourceBoundEvidenceIdentity(left, sourceRoot) &&
    verifySourceBoundEvidenceIdentity(right, sourceRoot) &&
    verifiedEvidencePath(left, { allowRelative: true, sourceRoot }) ===
      verifiedEvidencePath(right, { allowRelative: true, sourceRoot }) &&
    left.bytes === right.bytes && left.sha256 === right.sha256;
}

function distinctEvidenceFiles(identities, sourceRoot, { distinctDigests = false } = {}) {
  const paths = new Set();
  const inodes = new Set();
  const digests = new Set();
  for (const identity of identities) {
    if (!verifySourceBoundEvidenceIdentity(identity, sourceRoot)) return false;
    const path = verifiedEvidencePath(identity, { allowRelative: true, sourceRoot });
    let stats;
    try { stats = statSync(path); } catch { return false; }
    const inode = `${stats.dev}:${stats.ino}`;
    if (paths.has(path) || inodes.has(inode) || (distinctDigests && digests.has(identity.sha256))) return false;
    paths.add(path); inodes.add(inode); digests.add(identity.sha256);
  }
  return true;
}

function readFinalReviewCandidate(manifest, releaseResult, sourceRoot) {
  const candidate = readSourceBoundJson(manifest.finalCandidate, sourceRoot);
  if (!candidate || candidate.schemaVersion !== "phase-e-final-candidate-v1" ||
      !sameJsonValue(candidate.scope, finalReviewScope(sourceRoot))) return null;
  const source = readSourceBoundJson(candidate.source, sourceRoot);
  const packet = readSourceBoundJson(candidate.evidencePacket, sourceRoot);
  if (!source || source.schemaVersion !== "phase-e-m2-source-v1" ||
      !packet || !sameJsonValue(packet, finalReviewPacket(manifest)) ||
      candidate.source.sha256 !== releaseResult?.artifactManifest?.manifest?.sourceIdentity ||
      !Array.isArray(candidate.artifacts) || candidate.artifacts.length === 0 ||
      !sameJsonValue(candidate.artifacts, releaseResult?.artifactManifest?.manifest?.artifacts)) return null;
  const sourcePath = verifiedEvidencePath(candidate.source, { allowRelative: true, sourceRoot });
  try {
    // Preserve the existing complete Git/HEAD/dirty/generated freeze contract.
    verifyM2SourceFreeze({ ...candidate.source, path: sourcePath }, {
      sourceRoot, artifactRoot: dirname(sourcePath),
    });
  } catch { return null; }
  const identities = [manifest.finalCandidate, candidate.source, candidate.evidencePacket,
    source.dirtyDiff, ...source.files, ...source.generatedFiles, ...candidate.artifacts];
  if (!distinctEvidenceFiles(identities, sourceRoot)) return null;
  return candidate;
}

function evaluateFinalReviewers(manifest, releaseResult, sourceRoot) {
  const exception = acceptedOwnerReviewerException(manifest, sourceRoot);
  const reviewers = exception ? ["localSpec", "localQuality", "deepSeek"] : ["claudeCode", "deepSeek"];
  const candidateRequired = Boolean(exception) || manifest.finalCandidate !== undefined;
  const candidate = candidateRequired ? readFinalReviewCandidate(manifest, releaseResult, sourceRoot) : null;
  const reports = candidateRequired && !candidate ? [] : reviewers.map((reviewer) => acceptedReviewer(
    manifest.reviewers?.[reviewer], {
      reviewer, sourceRoot,
      sourceIdentity: candidate?.source.sha256 ?? releaseResult?.artifactManifest?.manifest?.sourceIdentity,
      candidate: candidate ? manifest.finalCandidate : undefined,
      reviewScope: candidate?.scope,
    },
  ));
  let accepted = reports.length === reviewers.length && reports.every(Boolean) &&
    distinctEvidenceFiles(reviewers.map((reviewer) => manifest.reviewers?.[reviewer]?.evidence), sourceRoot, { distinctDigests: true });
  if (accepted && candidate) {
    const reviewFiles = reviewers.map((reviewer) => manifest.reviewers[reviewer].evidence);
    const source = readSourceBoundJson(candidate.source, sourceRoot);
    accepted = new Set(reports.map((report) => report.reviewerIdentity.trim())).size === reviewers.length && distinctEvidenceFiles([
      ...reviewFiles, manifest.finalCandidate, candidate.source, candidate.evidencePacket,
      source.dirtyDiff, ...source.files, ...source.generatedFiles, ...candidate.artifacts,
      ...(exception ? [exception.evidence] : []),
    ], sourceRoot);
  }
  if (accepted && exception) {
    const [spec, quality, deepSeek] = reports;
    const completed = reports.map((report) => typeof report.completedAtUtc === "string" &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(report.completedAtUtc)
      ? Date.parse(report.completedAtUtc) : NaN);
    accepted = completed.every(Number.isFinite) && completed[0] < completed[1] && completed[1] < completed[2] &&
      sameEvidenceIdentity(quality.specReview, manifest.reviewers.localSpec.evidence, sourceRoot);
  }
  return {
    accepted,
    acceptedReviewers: accepted ? reviewers : [],
    reviewerExceptions: exception ? [exception] : [],
  };
}

function addBlocker(blockers, code, message) {
  blockers.push({ code, message });
}

function canonicalJson(value) {
  if (Array.isArray(value)) return value.map((item) => canonicalJson(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, canonicalJson(value[key])]),
    );
  }
  return value;
}

function sameJsonValue(left, right) {
  return JSON.stringify(canonicalJson(left)) === JSON.stringify(canonicalJson(right));
}

function validateNativeRawRuns(rawRuns) {
  const issues = [];
  if (!Array.isArray(rawRuns) || rawRuns.length === 0) {
    return ["rawSamplesPath must point to a non-empty native runner raw-runs array"];
  }
  const nonces = new Set();
  for (const [index, run] of rawRuns.entries()) {
    const prefix = `rawRuns[${index}]`;
    if (!run || typeof run !== "object" || Array.isArray(run)) {
      issues.push(`${prefix} must be an object`);
      continue;
    }
    if (typeof run.reportNonce !== "string" || run.reportNonce.trim() === "") {
      issues.push(`${prefix}.reportNonce is required`);
    } else if (nonces.has(run.reportNonce)) {
      issues.push(`${prefix}.reportNonce must be unique`);
    } else {
      nonces.add(run.reportNonce);
    }
    if (run.launchMode !== "launchservices-app") {
      issues.push(`${prefix}.launchMode must be launchservices-app`);
    }
    if (!Number.isFinite(run.processStartedAtMs) || run.birthAnchor?.source!=='public-sdk-process-birth' || run.birthAnchor.launchedAtMs!==run.launchedAtMs) {
      issues.push(`${prefix} must anchor launchedAtMs to independently verified SDK birth`);
    }
    if (![run.launchedAtMs, run.processStartedAtMs, run.readyAtMs, run.finalAtMs].every(Number.isFinite) ||
        run.processStartedAtMs < run.launchedAtMs ||
        run.readyAtMs < run.launchedAtMs ||
        run.finalAtMs < run.readyAtMs) {
      issues.push(`${prefix} timestamps must be ordered birth <= ready <= final with a later diagnostic process receipt`);
    }
    if (run.nativeReportChannel !== "tauri-ipc-file") {
      issues.push(`${prefix}.nativeReportChannel must be tauri-ipc-file`);
    }
    if (run.exitCheck?.status !== "pass") {
      issues.push(`${prefix}.exitCheck must prove a passing controlled exit`);
    }
    if (!Array.isArray(run.samples) || run.samples.length === 0) {
      issues.push(`${prefix}.samples must be a non-empty process sample array`);
    } else if (!Number.isInteger(run.processRootPid) || run.processRootPid <= 0 ||
        !run.samples.some((sample) => sample?.rootPid === run.processRootPid && sample.pids?.includes(run.processRootPid))) {
      issues.push(`${prefix}.samples must prove the native-process-started PID was sampled as the owned root`);
    } else if (run.samples.some((sample) => sample?.status === "pass" &&
        (sample.rootPid !== run.processRootPid || !sample.pids?.includes(run.processRootPid) ||
         !Number.isFinite(sample.timestampMs) || sample.timestampMs < run.processStartedAtMs || sample.timestampMs > run.finalAtMs))) {
      issues.push(`${prefix}.passing samples must stay within the run window and prove the same owned root PID`);
    }
    const reportMessages = Array.isArray(run.reportMessages)
      ? run.reportMessages.filter((message) => message?.reportNonce === run.reportNonce)
      : [];
    const ready = reportMessages.find((message) => message?.kind === "ready");
    const final = reportMessages.find((message) => message?.kind === "final");
    const processStarted = reportMessages.find((message) => message?.kind === "native-process-started");
    if (!processStarted || !Number.isInteger(processStarted.result?.pid) || processStarted.result.pid <= 0) {
      issues.push(`${prefix}.reportMessages must contain a nonce-bound native-process-started app PID`);
    } else if (run.processRootPid !== processStarted.result.pid) {
      issues.push(`${prefix}.processRootPid must match the native-process-started app PID`);
    }
    if (!ready || !final) {
      issues.push(`${prefix}.reportMessages must contain nonce-bound ready and final Tauri IPC messages`);
    }
    if (final && run.finalMessage && !sameJsonValue(final, run.finalMessage)) {
      issues.push(`${prefix}.finalMessage must match the nonce-bound final message recorded in reportMessages`);
    }
    if (run.finalMessage?.kind !== "final" || run.finalMessage?.reportNonce !== run.reportNonce) {
      issues.push(`${prefix}.finalMessage must be the nonce-bound final message`);
    }
    const finalResult = run.finalMessage?.result;
    const usesLongTask = finalResult?.longTaskApi === "available";
    const usesFrameGap = finalResult?.mainThreadStallApi === "request-animation-frame-gap";
    if (usesLongTask === usesFrameGap) {
      issues.push(`${prefix}.finalMessage must prove exactly one main-thread evidence mode: longTaskApi or request-animation-frame-gap`);
    }
    if (!Array.isArray(finalResult?.uiRuns) || finalResult.uiRuns.length === 0) {
      issues.push(`${prefix}.finalMessage.result.uiRuns must contain native UI measurements`);
    } else if (usesFrameGap && finalResult.uiRuns.some((uiRun) =>
      !Array.isArray(uiRun?.frameGapsMs) || uiRun.frameGapsMs.length === 0 ||
      uiRun.frameGapsMs.some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0) ||
      !Array.isArray(uiRun?.pageSwitchFrameGapsMs) || uiRun.pageSwitchFrameGapsMs.length === 0 ||
      !Array.isArray(uiRun?.topicSearchFrameGapsMs) || uiRun.topicSearchFrameGapsMs.length === 0 ||
      [...(uiRun.pageSwitchFrameGapsMs ?? []), ...(uiRun.topicSearchFrameGapsMs ?? [])]
        .some((value) => typeof value !== "number" || !Number.isFinite(value) || value < 0))) {
      issues.push(`${prefix}.finalMessage.result.uiRuns must contain non-empty finite action-scoped frame gaps for the rAF fallback`);
    }
  }
  return issues;
}

function hasRecord(records, predicate) {
  return records.some((record) => predicate(record));
}

function acceptedEnvironmentException(manifest, environment) {
  const gate = manifest.environmentGates?.[environment];
  return Boolean(
    manifest.ownerDecision?.acceptedEnvironmentExceptions === true &&
      typeof gate === "string" &&
      /^(?:blocked|deferred|unavailable)\s*:\s*\S/iu.test(gate.trim()),
  );
}

function acceptedFaultEnvironmentException(manifest) {
  // Fault cases that were not executed remain blocked; unlike external
  // environments they are never "deferred" because no pass is claimed.
  const gate = manifest.environmentGates?.["fault-matrix"];
  return Boolean(
    manifest.ownerDecision?.acceptedEnvironmentExceptions === true &&
      typeof gate === "string" &&
      /^(?:blocked|unavailable)\s*:\s*\S/iu.test(gate.trim()),
  );
}

function validateRecords(manifest, blockers) {
  const records = Array.isArray(manifest.evidence) ? manifest.evidence : [];
  for (const record of records) {
    try {
      validateEvidenceRecord(record);
    } catch (error) {
      addBlocker(blockers, "evidence schema", error.message);
    }
  }
  try {
    assertNoEvidencePromotion(records);
  } catch (error) {
    addBlocker(blockers, "evidence promotion", error.message);
  }
  return records;
}

const REFERENCE_BUDGETS = Object.fromEntries(
  Object.entries(PHASE_E_BUDGETS).filter(([name]) => name !== "longRunHours"),
);

function validateNativeReferenceRecord(record, { sourceRoot = process.cwd(), resolveNativeExecutable } = {}) {
  const result = record?.result;
  const issues = [];
  if (!result || result.subject !== "penguin-tauri-native-app") {
    issues.push("subject must identify the Penguin Tauri native app, not a host shell or sampler self-test");
  }
  if (result?.buildProfile !== "release") {
    issues.push("buildProfile must be release for native reference performance evidence");
  }
  if (result?.referenceMachine !== true) {
    issues.push("referenceMachine must be true for native reference performance evidence");
  }
  if (result?.dataSource !== "fixture" && result?.dataSource !== "isolated-local") {
    issues.push("dataSource must be fixture or isolated-local for native reference performance evidence");
  }
  if (result?.uiEvidenceSource !== "tauri-webview") {
    issues.push("uiEvidenceSource must identify the real Tauri WebView");
  }
  if (!Number.isInteger(result?.sampleCount) || result.sampleCount <= 0) {
    issues.push("sampleCount must be a positive integer");
  } else if (result.sampleCount < REQUIRED_NATIVE_COLD_START_RUNS) {
    issues.push(`sampleCount must cover at least ${REQUIRED_NATIVE_COLD_START_RUNS} cold starts`);
  }
  if (result?.nativeReportChannel !== "tauri-ipc-file") {
    issues.push("nativeReportChannel must be tauri-ipc-file so the WebView report cannot be forged through the HTTP fallback");
  }
  const usesLongTask = result?.longTaskApi === "available";
  const usesFrameGap = result?.mainThreadStallApi === "request-animation-frame-gap";
  if (usesLongTask === usesFrameGap) {
    issues.push("native reference must provide exactly one main-thread evidence mode: PerformanceObserver longtask or an explicit requestAnimationFrame frame-gap fallback");
  }
  if (usesFrameGap && result?.longTaskApi !== "unavailable") {
    issues.push("requestAnimationFrame fallback must explicitly record longTaskApi unavailable");
  }
  if (result?.readyTimestampSource !== "runner-observed") {
    issues.push("readyTimestampSource must be runner-observed; a WebView self-reported timestamp cannot anchor cold-start or process windows");
  }
  if (result?.launchMode !== "launchservices-app") {
    issues.push("launchMode must be launchservices-app; a bare Mach-O spawn is not the shipped macOS application launch path");
  }
  if (result?.processOwnershipScope !== "tauri-app-plus-webkit-xpc") {
    issues.push("processOwnershipScope must include the Tauri app and its owned WebKit XPC processes");
  }
  const nativeArtifactRoot = resolve(sourceRoot, "src-tauri/target");
  if (!isPathWithin(nativeArtifactRoot, sourceRoot) ||
      !verifyEvidenceIdentity(result?.artifact) ||
      !isPathWithin(result.artifact.path, nativeArtifactRoot)) {
    issues.push("artifact identity must point to an existing file with matching bytes and SHA-256");
  }
  const launchBundle = result?.launchBundle;
  if (!launchBundle || typeof launchBundle !== "object" ||
      !isPathWithin(nativeArtifactRoot, sourceRoot) ||
      !isPathWithin(launchBundle.path, nativeArtifactRoot) ||
      !launchBundle.path.endsWith(".app") ||
      !verifyEvidenceIdentity(launchBundle.executable) ||
      !verifyEvidenceIdentity(launchBundle.infoPlist) ||
      !isPathWithin(launchBundle.executable?.path, nativeArtifactRoot) ||
      !isPathWithin(launchBundle.infoPlist?.path, nativeArtifactRoot)) {
    issues.push("launchBundle must identify a source-bound .app, executable and Info.plist under src-tauri/target");
  }
  const performanceEvidence = readSourceBoundJson(result?.performanceEvidence, sourceRoot);
  if (!performanceEvidence || performanceEvidence.schemaVersion !== "phase-e-v1" ||
      performanceEvidence.phase !== "E" || performanceEvidence.stage !== "E1" ||
      performanceEvidence.claimClass !== "reference-performance" || performanceEvidence.status !== "pass") {
    issues.push("performanceEvidence must be a verified passing E1 reference-performance record");
  } else {
    const evidenceResult = performanceEvidence.result;
    if (!evidenceResult || evidenceResult.sampleCount !== result.sampleCount ||
        !sameJsonValue(evidenceResult.budgets, result.budgets) ||
        !sameJsonValue(evidenceResult.measurement, result.measurement) ||
        !sameJsonValue(evidenceResult.processEvidence, result.processEvidence) ||
        !sameJsonValue(evidenceResult.metricSampleCounts, result.metricSampleCounts) ||
        !sameJsonValue(evidenceResult.artifact, result.artifact) ||
        !sameJsonValue(evidenceResult.processOwnershipEvidence, result.processOwnershipEvidence) ||
        !sameJsonValue(evidenceResult.rawSamplesPath, result.rawSamplesPath) ||
        evidenceResult.longTaskApi !== result.longTaskApi ||
        evidenceResult.mainThreadStallApi !== result.mainThreadStallApi ||
        evidenceResult.readyTimestampSource !== result.readyTimestampSource ||
        evidenceResult.launchMode !== result.launchMode ||
        evidenceResult.processOwnershipScope !== result.processOwnershipScope ||
        JSON.stringify(evidenceResult.launchBundle) !== JSON.stringify(result.launchBundle)) {
      issues.push("performanceEvidence does not match the claimed native sample, budget, process or artifact data");
    }
  }
  const rawRuns = readSourceBoundJson(result?.rawSamplesPath, sourceRoot);
  if (!rawRuns) {
    issues.push("rawSamplesPath must be a source-bound JSON identity for runner-generated raw runs");
  } else {
    try {
      readNativeOwnedSeries(result?.processOwnershipEvidence, {
        sourceRoot, rawRuns, artifact: result?.artifact, launchBundle: result?.launchBundle,
        resolveExecutable: resolveNativeExecutable,
      });
    } catch (error) {
      issues.push(`processOwnershipEvidence content verification failed: ${error.message}`);
    }
    issues.push(...validateNativeRawRuns(rawRuns));
    if (issues.length === 0 || !issues.some((issue) => issue.startsWith("rawRuns["))) {
      try {
        const derived = deriveNativeReferenceEvidence(rawRuns);
        if (!sameJsonValue(derived.metricSampleCounts, result.metricSampleCounts)) {
          issues.push("metricSampleCounts must match all independent counts from the complete native raw series");
        }
        const expectedProcessEvidence = derived.processEvidence;
        if (derived.uiRuns.length !== result.sampleCount ||
            derived.longTaskApi !== result.longTaskApi ||
            derived.mainThreadStallApi !== result.mainThreadStallApi ||
            !sameJsonValue(derived.budgets, result.budgets) ||
            !sameJsonValue(expectedProcessEvidence, result.processEvidence)) {
          issues.push("rawSamplesPath does not recompute to the claimed native sample, budgets or process evidence");
        }
      } catch (error) {
        issues.push(`rawSamplesPath could not be recomputed: ${error.message}`);
      }
    }
  }
  if (!result?.processEvidence || !Number.isInteger(result.processEvidence.sampleCount) || result.processEvidence.sampleCount <= 0) {
    issues.push("processEvidence.sampleCount must be a positive integer");
  }
  if (!Array.isArray(result?.processEvidence?.runs) || result.processEvidence.runs.length === 0) {
    issues.push("processEvidence.runs must contain at least one native run");
  } else if (result.processEvidence.runs.length < REQUIRED_NATIVE_COLD_START_RUNS) {
    issues.push(`processEvidence.runs must cover at least ${REQUIRED_NATIVE_COLD_START_RUNS} cold starts`);
  } else if (result.processEvidence.runs.some((run) => run?.exitCheck?.status !== "pass")) {
    issues.push("every processEvidence run must prove a passing controlled-exit check");
  } else if (result.processEvidence.runs.some((run) => typeof run?.reportNonce !== "string" || run.reportNonce.trim() === "")) {
    issues.push("every processEvidence run must contain a runner-bound reportNonce");
  } else if (new Set(result.processEvidence.runs.map((run) => run.reportNonce)).size !== result.processEvidence.runs.length) {
    issues.push("every processEvidence run must contain a unique reportNonce");
  }
  if (!result?.budgets || typeof result.budgets !== "object" || Array.isArray(result.budgets)) {
    issues.push("result.budgets must contain every measured §15.7 budget");
    return issues;
  }
  const budgetEntries = usesFrameGap
    ? [
        ...Object.entries(REFERENCE_BUDGETS).filter(([name]) => name !== "mainThreadLongTaskMs"),
        ["mainThreadStallMs", PHASE_E_BUDGETS.mainThreadLongTaskMs],
      ]
    : Object.entries(REFERENCE_BUDGETS);
  for (const [name, budget] of budgetEntries) {
    const budgetResult = result.budgets[name];
    if (!budgetResult || typeof budgetResult !== "object") {
      issues.push(`${name} evidence is missing`);
      continue;
    }
    const evaluation = evaluateBudget({ ...record, result: budgetResult }, budget);
    if (evaluation.status !== "pass") {
      issues.push(`${name} is ${evaluation.status}: ${evaluation.reason ?? `value ${evaluation.value}`}`);
    }
  }
  return issues;
}

function validateLongRunRecord(record, { sourceRoot = process.cwd() } = {}) {
  const result = record?.result;
  const longRun = result?.longRun;
  if (result?.subject !== "penguin-tauri-native-app") return "subject must identify the Penguin Tauri native app";
  if (!longRun || typeof longRun !== "object") return "result.longRun evidence is missing";
  if (longRun.status !== "pass") return `long-run status is ${longRun.status ?? "missing"}`;
  const evaluation = evaluateBudget(
    { ...record, result: { summary: { durationHours: longRun.durationHours } } },
    PHASE_E_BUDGETS.longRunHours,
  );
  if (evaluation.status !== "pass") {
    return evaluation.reason ?? `durationHours must be at least ${PHASE_E_BUDGETS.longRunHours.threshold}`;
  }
  if (!Number.isInteger(longRun.sampleCount) || longRun.sampleCount <= 0) {
    return "long-run sampleCount must be a positive integer";
  }
  if (longRun.processTreeLeaks !== 0) return "long-run processTreeLeaks must be zero";
  const evidence = readSourceBoundJson(longRun.evidence, sourceRoot);
  if (!evidence || evidence.schemaVersion !== "phase-e-long-run-v1" ||
      evidence.phase !== "E" || evidence.stage !== "E2" || evidence.status !== "pass" ||
      evidence.subject !== result.subject || evidence.durationHours !== longRun.durationHours ||
      evidence.sampleCount !== longRun.sampleCount || evidence.processTreeLeaks !== longRun.processTreeLeaks) {
    return "long-run pass requires a source-bound phase-e-long-run-v1 evidence file matching the claimed duration, samples and process-tree result";
  }
  return null;
}

export function validateNativeReleaseRecord(record, { sourceRoot = process.cwd() } = {}) {
  const result = record?.result;
  const configuration = result?.configuration;
  if (configuration?.status !== "pass") return "configuration release gate is not passing";
  if (!configuration.versions || typeof configuration.versions !== "object" ||
      !["package", "tauri", "cargo"].every((key) => Object.hasOwn(configuration.versions, key)) ||
      new Set(Object.values(configuration.versions)).size !== 1 ||
      Object.values(configuration.versions).some((version) => !isExplicitVersion(version))) {
    return "configuration pass requires explicit matching package/Tauri/Cargo versions";
  }
  if (!Array.isArray(configuration.targets) || configuration.targets.length === 0 ||
      configuration.targets.includes("all") ||
      !configuration.targets.every((target) => typeof target === "string" && target.trim() !== "")) {
    return "configuration pass requires explicit bundle targets";
  }
  if (!configuration.updater || configuration.updater.hasPublicKey !== true ||
      !Array.isArray(configuration.updater.endpoints) ||
      !configuration.updater.endpoints.every((endpoint) => typeof endpoint === "string" && endpoint.startsWith("https://"))) {
    return "configuration pass requires verified updater metadata";
  }
  if (!Array.isArray(configuration.findings) || configuration.findings.length !== 0) {
    return "configuration pass requires an explicit empty findings list";
  }

  const expectedSourcePaths = {
    packageJson: resolve(sourceRoot, "package.json"),
    tauriConfig: resolve(sourceRoot, "src-tauri/tauri.conf.json"),
    cargoManifest: resolve(sourceRoot, "src-tauri/Cargo.toml"),
  };
  const sourceFiles = configuration.sourceFiles;
  if (!sourceFiles || typeof sourceFiles !== "object") {
    return "configuration pass requires file-backed package, Tauri and Cargo source identities";
  }
  for (const [name, expectedPath] of Object.entries(expectedSourcePaths)) {
    const identity = sourceFiles[name];
    if (!verifyEvidenceIdentity(identity) || resolve(identity.path) !== expectedPath || !isPathWithin(identity.path, sourceRoot)) {
      return `configuration source identity for ${name} is not bound to the declared repository file`;
    }
  }
  let packageJson;
  let tauriConfig;
  let cargoManifest;
  try {
    packageJson = JSON.parse(readFileSync(expectedSourcePaths.packageJson, "utf8"));
    tauriConfig = JSON.parse(readFileSync(expectedSourcePaths.tauriConfig, "utf8"));
    cargoManifest = readFileSync(expectedSourcePaths.cargoManifest, "utf8");
  } catch (error) {
    return `configuration source files could not be read: ${error.message}`;
  }
  const cargoVersion = cargoManifest.match(/\[package\]([\s\S]*?)(?=\n\[|$)/u)?.[1]
    ?.match(/^version\s*=\s*["']([^"']+)["']/mu)?.[1];
  const actualVersions = {
    package: packageJson.version,
    tauri: tauriConfig.version,
    cargo: cargoVersion,
  };
  if (JSON.stringify(actualVersions) !== JSON.stringify(configuration.versions)) {
    return "configuration versions do not match the file-backed package/Tauri/Cargo sources";
  }
  if (JSON.stringify(tauriConfig.bundle?.targets) !== JSON.stringify(configuration.targets)) {
    return "configuration targets do not match src-tauri/tauri.conf.json";
  }
  const actualUpdater = tauriConfig.plugins?.updater;
  if (configuration.updater.hasPublicKey !== (typeof actualUpdater?.pubkey === "string" && actualUpdater.pubkey.trim() !== "") ||
      JSON.stringify(actualUpdater?.endpoints) !== JSON.stringify(configuration.updater.endpoints)) {
    return "configuration updater metadata does not match src-tauri/tauri.conf.json";
  }
  if (!/^\[profile\.release\]/mu.test(cargoManifest)) {
    return "configuration pass requires the frozen Cargo release profile";
  }

  const csp = result?.csp;
  if (csp?.status !== "pass") return "release CSP gate is not passing";
  if (typeof csp.policy !== "string" || csp.policy.trim() === "") {
    return "CSP pass requires the evaluated release policy string";
  }
  if (csp.policy !== tauriConfig.app?.security?.csp) {
    return "CSP policy does not match src-tauri/tauri.conf.json";
  }
  if (!Array.isArray(csp.findings)) return "CSP pass requires the evaluated findings list";
  const evaluated = evaluateCspPolicy(csp.policy, { mode: "release" });
  if (evaluated.status !== csp.status) return "CSP status does not match re-evaluation of the supplied policy";
  const evaluatedFindings = evaluated.findings.map((finding) => `${finding.code}:${finding.status}`).sort();
  const reportedFindings = csp.findings.map((finding) => `${finding.code}:${finding.status}`).sort();
  if (evaluatedFindings.length !== reportedFindings.length || evaluatedFindings.some((finding, index) => finding !== reportedFindings[index])) {
    return "CSP findings do not match re-evaluation of the supplied policy";
  }
  return null;
}

function validateFaultPassRecord(record, { sourceRoot = process.cwd() } = {}) {
  const result = record?.result;
  const expectedCases = new Map(PHASE_E_FAULT_CASES.map((caseDefinition) => [caseDefinition.id, caseDefinition]));
  if (!Number.isInteger(result?.caseCount) || result.caseCount <= 0) return "caseCount must be a positive integer";
  if (typeof result.runId !== "string" || result.runId.trim() === "") return "runId must identify the fault-matrix execution";
  if (result.caseCount !== expectedCases.size) return `caseCount must equal the frozen fault case count (${expectedCases.size})`;
  if (!Array.isArray(result.reports) || result.reports.length !== result.caseCount) {
    return "reports must contain every fault case";
  }
  const reportCounts = {
    pass: result.reports.filter((report) => report?.status === "pass").length,
    fail: result.reports.filter((report) => report?.status === "fail").length,
    blocked: result.reports.filter((report) => report?.status === "blocked").length,
    notRun: result.reports.filter((report) => report?.status === "not-run").length,
  };
  if (result.passCount !== reportCounts.pass || result.failCount !== reportCounts.fail ||
      result.blockedCount !== reportCounts.blocked || result.notRunCount !== reportCounts.notRun ||
      result.executedCaseCount !== reportCounts.pass + reportCounts.fail) {
    return "fault matrix counts must match the status of every report";
  }
  if (result.executedCaseCount + result.blockedCount + result.notRunCount !== result.caseCount) {
    return "executedCaseCount, blockedCount and notRunCount must cover caseCount";
  }
  if (!Array.isArray(result.acceptedBlockedCases)) return "acceptedBlockedCases must be an explicit array";
  const blockedCaseIds = result.reports.filter((report) => report?.status === "blocked").map((report) => report.caseId).sort();
  const acceptedBlockedCases = [...new Set(result.acceptedBlockedCases)].sort();
  if (result.blockedCount === 0) {
    if (result.blockedCasePolicy !== "none" || acceptedBlockedCases.length !== 0) {
      return "a fully passing fault matrix must declare blockedCasePolicy none with no accepted blocked cases";
    }
  } else if (result.blockedCasePolicy !== "owner-accepted-environment-exception" ||
      JSON.stringify(blockedCaseIds) !== JSON.stringify(acceptedBlockedCases)) {
    return "blocked fault cases require an explicit owner-accepted environment-exception policy";
  }
  if (result.reports.some((report) => report?.status === "fail" || report?.status === "not-run")) {
    return "a passing fault matrix cannot contain failed or not-run cases";
  }
  const reportIds = result.reports.map((report) => report?.caseId);
  if (new Set(reportIds).size !== expectedCases.size || ![...expectedCases.keys()].every((caseId) => reportIds.includes(caseId))) {
    return "reports must contain each frozen fault case exactly once";
  }
  if (!result.reports.every((report) =>
    typeof report?.caseId === "string" &&
    expectedCases.has(report.caseId) &&
    report.expectedClassification === expectedCases.get(report.caseId).expectedClassification &&
    report.evidenceLayer === record.environment &&
    KNOWN_EVIDENCE_LAYERS.has(report?.evidenceLayer) &&
    typeof report?.expectedClassification === "string" &&
    (report?.status === "pass"
      ? report?.observedClassification === report.expectedClassification
      : report?.status === "blocked" && report?.observedClassification === "not-run" && typeof report?.reason === "string" && report.reason.trim() !== "") &&
    report?.cleanup?.status === "pass" &&
    report?.cleanup?.ownedResourcesReleased === true &&
    report?.cleanup?.verification === "worker-observed"
  )) {
    return "every fault case must prove its evidence layer, expected classification and cleanup";
  }
  const matrixEvidence = readSourceBoundJson(result.matrixEvidence, sourceRoot);
  if (!matrixEvidence || matrixEvidence.schemaVersion !== "phase-e-fault-matrix-v1" ||
      matrixEvidence.phase !== "E" || matrixEvidence.stage !== "E2" || matrixEvidence.mode !== "fixture" ||
      matrixEvidence.runId !== result.runId ||
      matrixEvidence.blockedCasePolicy !== result.blockedCasePolicy ||
      JSON.stringify(matrixEvidence.acceptedBlockedCases) !== JSON.stringify(result.acceptedBlockedCases) ||
      matrixEvidence.caseCount !== result.caseCount ||
      matrixEvidence.executedCaseCount !== result.executedCaseCount ||
      matrixEvidence.passCount !== result.passCount ||
      matrixEvidence.failCount !== result.failCount ||
      matrixEvidence.blockedCount !== result.blockedCount ||
      matrixEvidence.notRunCount !== result.notRunCount ||
      JSON.stringify(matrixEvidence.reports) !== JSON.stringify(result.reports)) {
    return "matrixEvidence must be a verified fixture fault matrix matching every report";
  }
  return null;
}

function validateSecurityPassRecord(record, { sourceRoot = process.cwd() } = {}) {
  const result = record?.result;
  if (
    !Number.isInteger(result?.tests) ||
    result.tests <= 0 ||
    result.passed !== result.tests ||
    result.failed !== 0 ||
    result.skipped !== 0
  ) {
    return "security test counts must be positive with zero failed and skipped tests";
  }
  if (!Array.isArray(result.blockedFindings)) {
    return "blockedFindings must be an explicit array";
  }
  if (result.blockedFindings.length > 0) {
    return "blocked security findings remain open";
  }
  const testEvidence = readSourceBoundJson(result.testEvidence, sourceRoot);
  if (!testEvidence || testEvidence.schemaVersion !== "phase-e-security-v1" ||
      testEvidence.phase !== "E" || testEvidence.stage !== "E2" ||
      testEvidence.tests !== result.tests || testEvidence.passed !== result.passed ||
      testEvidence.failed !== result.failed || testEvidence.skipped !== result.skipped ||
      JSON.stringify(testEvidence.blockedFindings) !== JSON.stringify(result.blockedFindings)) {
    return "testEvidence must be a verified security report matching the claimed counts";
  }
  return null;
}

function validateEnvironmentPassRecord(
  record,
  { environment, stage, claimClass, schemaVersion, subject, sourceRoot = process.cwd() } = {},
) {
  const result = record?.result;
  if (result?.subject !== subject) return `subject must identify ${subject}`;
  if (typeof result.executionId !== "string" || result.executionId.trim() === "") {
    return "executionId must identify the runtime evidence run";
  }
  if (!Array.isArray(result.observations) || result.observations.length === 0 ||
      result.observations.some((observation) => observation?.status !== "pass")) {
    return "observations must contain at least one passing runtime observation with no non-pass entries";
  }
  const evidence = readSourceBoundJson(result.evidence, sourceRoot);
  if (!evidence || evidence.schemaVersion !== schemaVersion || evidence.phase !== "E" ||
      evidence.stage !== stage || evidence.environment !== environment ||
      evidence.claimClass !== claimClass || evidence.status !== "pass" ||
      evidence.subject !== subject || evidence.executionId !== result.executionId ||
      JSON.stringify(evidence.observations) !== JSON.stringify(result.observations)) {
    return "runtime pass requires a source-bound evidence file matching the environment, execution ID and observations";
  }
  return null;
}

function isStructuredPass(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && value.status === "pass");
}

function isVerifiedEvidenceIdentity(value, { allowRelative = false } = {}) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.path === "string" &&
      (allowRelative || /^\/[\s\S]+$/u.test(value.path)) &&
      Number.isInteger(value.bytes) &&
      value.bytes > 0 &&
      typeof value.sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(value.sha256),
  );
}

function verifiedEvidencePath(value, options = {}) {
  if (!isVerifiedEvidenceIdentity(value, options)) return null;
  const filePath = options.allowRelative ? resolve(options.sourceRoot ?? process.cwd(), value.path) : value.path;
  try {
    return realpathSync(filePath);
  } catch {
    return null;
  }
}

function verifyEvidenceIdentity(value, options = {}) {
  const canonicalPath = verifiedEvidencePath(value, options);
  if (!canonicalPath) return false;
  try {
    const stats = statSync(canonicalPath);
    if (!stats.isFile() || stats.size !== value.bytes) return false;
    const digest = createHash("sha256").update(readFileSync(canonicalPath)).digest("hex");
    return digest === value.sha256;
  } catch {
    return false;
  }
}

function isPathWithin(childPath, parentPath) {
  let child;
  let parent;
  try {
    child = realpathSync(resolve(childPath));
    parent = realpathSync(resolve(parentPath));
  } catch {
    return false;
  }
  const childRelative = relative(parent, child);
  return childRelative !== "" && !childRelative.startsWith("..") && !isAbsolute(childRelative);
}

function verifySourceBoundEvidenceIdentity(value, sourceRoot) {
  if (!isVerifiedEvidenceIdentity(value, { allowRelative: true })) return false;
  const filePath = resolve(sourceRoot, value.path);
  return verifyEvidenceIdentity(value, { allowRelative: true, sourceRoot }) &&
    isPathWithin(filePath, sourceRoot);
}

function readSourceBoundJson(value, sourceRoot) {
  if (!verifySourceBoundEvidenceIdentity(value, sourceRoot)) return null;
  try {
    return JSON.parse(readFileSync(verifiedEvidencePath(value, { allowRelative: true, sourceRoot }), "utf8"));
  } catch {
    return null;
  }
}

function isExplicitVersion(value) {
  return typeof value === "string" &&
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(value);
}

function validateE3ReleaseEvidence(result, { sourceRoot = process.cwd(), releaseConfiguration } = {}) {
  const issues = [];
  if (!isStructuredPass(result?.artifactManifest)) {
    issues.push({ code: "artifact-manifest", message: "artifactManifest must explicitly declare status pass before artifact files can be verified" });
  }
  const artifactManifest = result?.artifactManifest?.manifest ?? result?.artifactManifest;
  const manifestArtifacts = Array.isArray(result?.artifactManifest?.manifest?.artifacts)
    ? result.artifactManifest.manifest.artifacts
    : [];
  const artifactMatchesManifest = (identity) => manifestArtifacts.some((artifact) =>
    artifact?.path === identity?.path && artifact?.bytes === identity?.bytes && artifact?.sha256 === identity?.sha256
  );
  const validation = validateReleaseEvidence({
    artifactManifest,
    compatibility: result?.compatibility,
    upgrade: result?.upgrade,
    rollback: result?.rollback,
    sbom: result?.sbom,
    signing: result?.signing,
  });
  for (const finding of validation.findings) issues.push({ code: finding.code, message: finding.message });
  if (isStructuredPass(result?.artifactManifest)) {
    const entries = result.artifactManifest.manifest?.artifacts;
    const artifactRoot = resolve(sourceRoot, "src-tauri/target");
    if (typeof result.artifactManifest.manifest?.version !== "string" ||
        !isExplicitVersion(result.artifactManifest.manifest.version) ||
        typeof result.artifactManifest.manifest?.target !== "string" ||
        result.artifactManifest.manifest.target.trim() === "" ||
        typeof result.artifactManifest.manifest?.sourceIdentity !== "string" ||
        result.artifactManifest.manifest.sourceIdentity.trim() === "") {
      issues.push({ code: "artifact-manifest", message: "artifact manifest pass requires explicit version, target and sourceIdentity" });
    }
    if (releaseConfiguration && (
      result.artifactManifest.manifest?.version !== releaseConfiguration.versions?.package
    )) {
      issues.push({ code: "artifact-manifest", message: "artifact manifest version does not match the file-backed release configuration" });
    }
    const buildInputs = result.artifactManifest.manifest?.buildInputs;
    const expectedBuildInputs = {
      packageJson: resolve(sourceRoot, "package.json"),
      tauriConfig: resolve(sourceRoot, "src-tauri/tauri.conf.json"),
      cargoManifest: resolve(sourceRoot, "src-tauri/Cargo.toml"),
      frontendIndex: resolve(sourceRoot, "dist/index.html"),
    };
    if (result.artifactManifest.manifest?.buildProfile !== "release" ||
        result.artifactManifest.manifest?.nativeHarness !== false ||
        !buildInputs || typeof buildInputs !== "object" ||
        Object.entries(expectedBuildInputs).some(([name, expectedPath]) => {
          const identity = buildInputs[name];
          const parent = name === "frontendIndex" ? resolve(sourceRoot, "dist") : sourceRoot;
          return !verifyEvidenceIdentity(identity) ||
            resolve(identity.path) !== expectedPath ||
            !isPathWithin(identity.path, parent);
        })) {
      issues.push({ code: "artifact-manifest", message: "artifact pass requires a non-harness Release build bound to the current package, Tauri, Cargo and frontend input identities" });
    }
    if (Array.isArray(entries) && entries.length > 0 && entries.some((entry) => {
      try {
        const artifactBytes = readFileSync(verifiedEvidencePath(entry));
        return artifactBytes.includes(Buffer.from("phase_e_native_report")) ||
          artifactBytes.includes(Buffer.from("Broker Panel E2E Harness")) ||
          artifactBytes.includes(Buffer.from("penguin-owned-fixture-db-only"));
      } catch {
        return false;
      }
    })) {
      issues.push({ code: "artifact-manifest", message: "E3 release artifact must not be a Phase E native harness or owned database fixture build" });
    }
    if (!isPathWithin(artifactRoot, sourceRoot) ||
        !Array.isArray(entries) || entries.length === 0 || entries.some((artifact) =>
      !verifyEvidenceIdentity(artifact) || !isPathWithin(artifact.path, artifactRoot)
    )) {
      issues.push({ code: "artifact-manifest", message: "artifact pass requires file-backed paths under src-tauri/target with matching byte sizes and SHA-256 digests" });
    }
  }
  if (isStructuredPass(result?.compatibility) && (
    !Array.isArray(result.compatibility.matrix) ||
    result.compatibility.matrix.length === 0 ||
    result.compatibility.matrix.some((entry) => entry?.status !== "pass" || typeof entry.environment !== "string") ||
    !result.compatibility.matrix.some((entry) => entry.environment === "native-macos" && entry.status === "pass")
  )) {
    issues.push({ code: "compatibility", message: "compatibility pass requires a non-empty all-pass matrix including native-macos" });
  }
  if (isStructuredPass(result?.compatibility)) {
    const compatibilityEvidence = readSourceBoundJson(result.compatibility.evidence, sourceRoot);
    if (!compatibilityEvidence || compatibilityEvidence.schemaVersion !== "phase-e-compatibility-v1" ||
        compatibilityEvidence.phase !== "E" || compatibilityEvidence.stage !== "E3" ||
        compatibilityEvidence.status !== "pass" ||
        JSON.stringify(compatibilityEvidence.matrix) !== JSON.stringify(result.compatibility.matrix)) {
      issues.push({ code: "compatibility", message: "compatibility pass requires a source-bound phase-e-compatibility-v1 evidence file matching the matrix" });
    }
  }
  if (isStructuredPass(result?.upgrade)) {
    if (!isExplicitVersion(result.upgrade.from) || !isExplicitVersion(result.upgrade.to)) {
      issues.push({ code: "upgrade", message: "upgrade pass requires explicit semantic from/to versions" });
    }
    if (!verifySourceBoundEvidenceIdentity(result.upgrade.evidence, sourceRoot)) {
      issues.push({ code: "upgrade", message: "upgrade pass requires a file-backed evidence identity with matching byte size and SHA-256 digest" });
    } else {
      const upgradeEvidence = readSourceBoundJson(result.upgrade.evidence, sourceRoot);
      if (!upgradeEvidence || upgradeEvidence.schemaVersion !== "phase-e-upgrade-v1" ||
          upgradeEvidence.status !== "pass" || upgradeEvidence.from !== result.upgrade.from || upgradeEvidence.to !== result.upgrade.to ||
          !verifyEvidenceIdentity(upgradeEvidence.artifact) || !artifactMatchesManifest(upgradeEvidence.artifact)) {
        issues.push({ code: "upgrade", message: "upgrade evidence file must be a matching phase-e-upgrade-v1 document with a verified artifact" });
      }
    }
  }
  if (isStructuredPass(result?.rollback)) {
    if (typeof result.rollback.scenario !== "string" || result.rollback.scenario.trim() === "") {
      issues.push({ code: "rollback", message: "rollback pass requires an explicit scenario" });
    }
    if (!verifySourceBoundEvidenceIdentity(result.rollback.evidence, sourceRoot)) {
      issues.push({ code: "rollback", message: "rollback pass requires a file-backed evidence identity with matching byte size and SHA-256 digest" });
    } else {
      const rollbackEvidence = readSourceBoundJson(result.rollback.evidence, sourceRoot);
      if (!rollbackEvidence || rollbackEvidence.schemaVersion !== "phase-e-rollback-v1" ||
          rollbackEvidence.status !== "pass" || rollbackEvidence.scenario !== result.rollback.scenario ||
          !verifyEvidenceIdentity(rollbackEvidence.artifact) || !artifactMatchesManifest(rollbackEvidence.artifact)) {
        issues.push({ code: "rollback", message: "rollback evidence file must be a matching phase-e-rollback-v1 document with a verified artifact" });
      }
    }
  }
  if (isStructuredPass(result?.sbom)) {
    const releaseManifest = result.artifactManifest?.manifest;
    const metadataMatchesArtifact = result.sbom.schemaVersion === "phase-e-sbom-v1" &&
      result.sbom.version === releaseManifest?.version &&
      result.sbom.target === releaseManifest?.target &&
      result.sbom.sourceIdentity === releaseManifest?.sourceIdentity;
    const entries = result.sbom.entries;
    const entryPaths = Array.isArray(entries) ? entries.map((entry) => entry?.path) : [];
    const expectedInputIdentities = new Map(PHASE_E_SBOM_INPUTS.map((relativePath) => {
      const absolutePath = resolve(sourceRoot, relativePath);
      try {
        const bytes = readFileSync(absolutePath);
        return [relativePath, {
          path: relativePath,
          bytes: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }];
      } catch {
        return [relativePath, null];
      }
    }));
    const entriesMatchFrozenInputs = Array.isArray(entries) &&
      entryPaths.length === PHASE_E_SBOM_INPUTS.length &&
      JSON.stringify([...entryPaths].sort()) === JSON.stringify([...PHASE_E_SBOM_INPUTS].sort()) &&
      entries.every((entry) => {
        const expected = expectedInputIdentities.get(entry?.path);
        return expected &&
          verifySourceBoundEvidenceIdentity(entry, sourceRoot) &&
          entry.path === expected.path &&
          entry.bytes === expected.bytes &&
          entry.sha256 === expected.sha256;
      }) &&
      result.sbom.format === "dependency-input-hashes + cargo-metadata-v1" &&
      result.sbom.cargo?.status === "pass" &&
      verifyEvidenceIdentity(result.sbom.artifact) &&
      artifactMatchesManifest(result.sbom.artifact);
    const sbomEvidence = readSourceBoundJson(result.sbom.evidence, sourceRoot);
    const documentProof = typeof result.sbom.sha256 === "string" &&
      /^[a-f0-9]{64}$/u.test(result.sbom.sha256) &&
      verifySourceBoundEvidenceIdentity(result.sbom.evidence, sourceRoot) &&
      result.sbom.sha256 === result.sbom.evidence.sha256 &&
      result.sbom.cargo?.status === "pass" &&
      sbomEvidence?.schemaVersion === "phase-e-sbom-v1" &&
      sbomEvidence.status === "pass" &&
      sbomEvidence.cargo?.status === "pass" &&
      sbomEvidence.version === releaseManifest?.version &&
      sbomEvidence.target === releaseManifest?.target &&
      sbomEvidence.sourceIdentity === releaseManifest?.sourceIdentity &&
      verifyEvidenceIdentity(sbomEvidence.artifact) &&
      artifactMatchesManifest(sbomEvidence.artifact);
    if (!metadataMatchesArtifact || (!entriesMatchFrozenInputs && !documentProof)) {
      issues.push({ code: "sbom", message: "sbom pass requires phase-e-sbom-v1 metadata bound to the release artifact and the exact frozen dependency-input set or a verified artifact-bound document" });
    }
  }
  if (isStructuredPass(result?.signing)) {
    const signingEvidence = readSourceBoundJson(result.signing.evidence, sourceRoot);
    const artifactProof = signingEvidence?.schemaVersion === "phase-e-signing-v1" &&
      signingEvidence.status === "pass" &&
      verifyEvidenceIdentity(signingEvidence.artifact) &&
      artifactMatchesManifest(signingEvidence.artifact);
    const hasNotarization = Object.hasOwn(result.signing, "notarization");
    const notarizationEvidence = result.signing.notarization &&
      readSourceBoundJson(result.signing.notarization.evidence, sourceRoot);
    const notarizationProof = result.signing.notarization &&
      typeof result.signing.notarization === "object" &&
      result.signing.notarization.status === "pass" &&
      typeof result.signing.notarization.ticketId === "string" &&
      result.signing.notarization.ticketId.trim() !== "" &&
      notarizationEvidence?.schemaVersion === "phase-e-notarization-v1" &&
      notarizationEvidence.status === "pass" &&
      notarizationEvidence.ticketId === result.signing.notarization.ticketId &&
      verifyEvidenceIdentity(notarizationEvidence.artifact) &&
      artifactMatchesManifest(notarizationEvidence.artifact) &&
      artifactProof &&
      notarizationEvidence.artifact.path === signingEvidence.artifact.path &&
      notarizationEvidence.artifact.bytes === signingEvidence.artifact.bytes &&
      notarizationEvidence.artifact.sha256 === signingEvidence.artifact.sha256;
    if (!artifactProof || (hasNotarization && !notarizationProof)) {
      issues.push({ code: "signing", message: "signing pass requires a verified phase-e-signing-v1 artifact proof; any declared notarization must also be a matching phase-e-notarization-v1 ticket for that artifact" });
    }
  }
  const roleIdentities = [];
  if (isStructuredPass(result?.artifactManifest)) roleIdentities.push(...(result.artifactManifest.manifest?.artifacts ?? []));
  if (isStructuredPass(result?.compatibility)) roleIdentities.push(result.compatibility.evidence);
  if (isStructuredPass(result?.upgrade)) roleIdentities.push(result.upgrade.evidence);
  if (isStructuredPass(result?.rollback)) roleIdentities.push(result.rollback.evidence);
  if (isStructuredPass(result?.signing)) {
    roleIdentities.push(result.signing.evidence);
    if (result.signing.notarization?.status === "pass") roleIdentities.push(result.signing.notarization.evidence);
  }
  if (isStructuredPass(result?.sbom) && Array.isArray(result.sbom.entries)) roleIdentities.push(...result.sbom.entries);
  if (isStructuredPass(result?.sbom) && !Array.isArray(result.sbom.entries)) roleIdentities.push(result.sbom.evidence);
  const roleKeys = roleIdentities
    .filter((identity) => identity && typeof identity.path === "string" && typeof identity.sha256 === "string")
    .map((identity) => {
      try {
        return `${realpathSync(resolve(sourceRoot, identity.path))}:${identity.sha256}`;
      } catch {
        return `${resolve(sourceRoot, identity.path)}:${identity.sha256}`;
      }
    });
  if (new Set(roleKeys).size !== roleKeys.length) {
    issues.push({ code: "evidence-identity-collision", message: "artifact, upgrade, rollback, signing and SBOM evidence identities must be distinct" });
  }
  return issues;
}

export function evaluatePhaseEManifest(manifest, { sourceRoot = process.cwd(), resolveNativeExecutable } = {}) {
  const blockers = [];
  const stageResults = { E0: "not-run", E1: "not-run", E2: "not-run", E3: "not-run" };
  const environmentExceptions = [];
  if (!manifest || typeof manifest !== "object") {
    return { status: "blocked", stageResults, blockers: [{ code: "manifest", message: "manifest must be an object" }], environmentExceptions,
      acceptedReviewers: [], reviewerExceptions: [] };
  }
  if (manifest.phase !== "E") addBlocker(blockers, "manifest phase", "manifest phase must be E");
  const records = validateRecords(manifest, blockers);

  const e0BlockerStart = blockers.length;
  if (!hasRecord(records, (record) => record.stage === "E0" && record.claimClass === "contract" && record.status === "pass")) {
    addBlocker(blockers, "E0.contract", "E0 contract evidence is not passing");
  }
  if (blockers.length === e0BlockerStart) stageResults.E0 = "pass";

  const e1BlockerStart = blockers.length;
  if (!hasRecord(records, (record) => record.stage === "E1" && record.environment === "fixture" && record.claimClass === "trend" && record.status === "pass")) {
    addBlocker(blockers, "E1.fixture trend", "fixture algorithm trend evidence is missing");
  }
  if (!hasRecord(records, (record) => record.stage === "E1" && record.environment === "chromium-stub" && record.claimClass === "trend" && record.status === "pass")) {
    addBlocker(blockers, "E1.Chromium trend", "Chromium browser trend evidence is missing");
  }
  const nativeReference = records.find((record) => record.stage === "E1" && record.environment === "native-macos" && record.claimClass === "reference-performance" && record.status === "pass");
  if (!nativeReference) {
    addBlocker(blockers, "E1.native reference performance", "native macOS reference-performance budgets are not passing");
  } else {
    const issues = validateNativeReferenceRecord(nativeReference, { sourceRoot, resolveNativeExecutable });
    if (issues.length > 0) {
      addBlocker(blockers, "E1.native reference performance", issues.join("; "));
    }
  }
  const nativeRelease = records.find((record) => record.stage === "E1" && record.environment === "native-macos" && record.claimClass === "release" && record.status === "pass");
  if (!nativeRelease) {
    addBlocker(blockers, "E1.release profile/security", "native release profile and security gate is not passing");
  } else {
    const issue = validateNativeReleaseRecord(nativeRelease, { sourceRoot });
    if (issue) addBlocker(blockers, "E1.release profile/security", issue);
  }
  if (blockers.length === e1BlockerStart) stageResults.E1 = "pass";
  else if (records.some((record) => record.stage === "E1")) stageResults.E1 = "in-progress";

  const e2BlockerStart = blockers.length;
  const faultRecord = records.find((record) => record.stage === "E2" && record.claimClass === "fault" && record.status === "pass");
  if (!faultRecord) {
    addBlocker(blockers, "E2.fault", "fault matrix has no completed pass evidence");
  } else {
    const issue = validateFaultPassRecord(faultRecord, { sourceRoot });
    if (issue) {
      addBlocker(blockers, "E2.fault", issue);
    } else if (faultRecord.result.blockedCount > 0) {
      if (acceptedFaultEnvironmentException(manifest)) {
        environmentExceptions.push({ environment: "fault-matrix", reason: manifest.environmentGates["fault-matrix"] });
      } else {
        addBlocker(blockers, "E2.fault", "blocked fault cases require an explicit owner-accepted fault-matrix exception");
      }
    }
  }
  const securityRecord = records.find((record) => record.stage === "E2" && record.claimClass === "security" && record.status === "pass");
  if (!securityRecord) {
    addBlocker(blockers, "E2.security", "security regression gate has no completed pass evidence");
  } else {
    const issue = validateSecurityPassRecord(securityRecord, { sourceRoot });
    if (issue) addBlocker(blockers, "E2.security", issue);
  }
  const longRunRecord = records.find((record) => record.stage === "E2" && record.environment === "native-macos" && record.claimClass === "trend" && record.status === "pass");
  if (!longRunRecord) {
    if (acceptedEnvironmentException(manifest, "long-run")) {
      environmentExceptions.push({ environment: "long-run", reason: manifest.environmentGates["long-run"] });
    } else {
      addBlocker(blockers, "E2.long-run", "native macOS 8-hour bounded long-run evidence is missing");
    }
  } else {
    const longRunIssue = validateLongRunRecord(longRunRecord, { sourceRoot });
    if (longRunIssue) {
      addBlocker(blockers, "E2.long-run", "native macOS 8-hour bounded long-run evidence is missing");
      addBlocker(blockers, "E2.long-run details", longRunIssue);
    }
  }
  const windowsPassRecord = records.find((record) =>
    record.stage === "E2" && record.environment === "windows" &&
    record.claimClass === "fault" && record.status === "pass",
  );
  if (windowsPassRecord) {
    const issue = validateEnvironmentPassRecord(windowsPassRecord, {
      environment: "windows",
      stage: "E2",
      claimClass: "fault",
      schemaVersion: "phase-e-windows-v1",
      subject: "penguin-tauri-native-app",
      sourceRoot,
    });
    if (issue) addBlocker(blockers, "E2.windows", issue);
  } else {
    if (acceptedEnvironmentException(manifest, "windows")) {
      environmentExceptions.push({ environment: "windows", reason: manifest.environmentGates.windows });
    } else {
      addBlocker(blockers, "E2.windows", "Windows evidence is missing and no owner-accepted exception exists");
    }
  }
  if (blockers.length === e2BlockerStart) stageResults.E2 = "pass";
  else if (records.some((record) => record.stage === "E2")) stageResults.E2 = "in-progress";

  const e3BlockerStart = blockers.length;
  const releaseEvidence = records.find(
    (record) => record.stage === "E3" && record.environment === "native-macos" &&
      record.claimClass === "release" && ["pass", "blocked"].includes(record.status),
  );
  const releaseResult = releaseEvidence?.result ?? {};
  if (!releaseEvidence) {
    for (const requirement of ["artifactManifest", "compatibility", "upgrade", "rollback", "sbom", "signing"]) {
      addBlocker(blockers, `E3.${requirement}`, `E3 ${requirement} evidence is missing`);
    }
  } else {
    if (releaseEvidence.status !== "pass") {
      addBlocker(blockers, "E3.release status", `E3 release evidence is ${releaseEvidence.status}, not pass`);
    }
  const e1ReleaseConfiguration = records.find(
    (record) => record.stage === "E1" && record.environment === "native-macos" && record.claimClass === "release" && record.status === "pass",
  )?.result?.configuration;
  for (const issue of validateE3ReleaseEvidence(releaseResult, { sourceRoot, releaseConfiguration: e1ReleaseConfiguration })) {
      addBlocker(blockers, `E3.${issue.code}`, issue.message);
    }
  }
  const reviewResult = evaluateFinalReviewers(manifest, releaseResult, sourceRoot);
  if (!reviewResult.accepted) {
    addBlocker(blockers, "E3.reviewers", reviewResult.reviewerExceptions.length > 0
      ? "owner ignored Claude Code; same frozen full-scope final candidate requires accepted local SPEC then QUALITY and final DeepSeek with no P0/P1"
      : "independent Claude Code and DeepSeek final verdicts are missing, conditional or bound to different source/candidate identities");
  }
  const externalPassRecord = records.find((record) =>
    record.stage === "E3" && record.environment === "external-pulsar" &&
    record.claimClass === "release" && record.status === "pass",
  );
  if (externalPassRecord) {
    const issue = validateEnvironmentPassRecord(externalPassRecord, {
      environment: "external-pulsar",
      stage: "E3",
      claimClass: "release",
      schemaVersion: "phase-e-external-pulsar-v1",
      subject: "penguin-external-pulsar",
      sourceRoot,
    });
    if (issue) addBlocker(blockers, "E3.external Pulsar", issue);
  } else {
    if (acceptedEnvironmentException(manifest, "external-pulsar")) {
      environmentExceptions.push({ environment: "external-pulsar", reason: manifest.environmentGates["external-pulsar"] });
    } else {
      addBlocker(blockers, "E3.external Pulsar", "external Pulsar evidence is missing and no owner-accepted exception exists");
    }
  }
  if (blockers.length === e3BlockerStart) stageResults.E3 = "pass";
  else if (records.some((record) => record.stage === "E3")) stageResults.E3 = "in-progress";
  if (stageResults.E1 !== "pass" || stageResults.E2 !== "pass") {
    stageResults.E3 = records.some((record) => record.stage === "E3") ? "in-progress" : "not-run";
    if (stageResults.E1 !== "pass") addBlocker(blockers, "E3.requires E1", "E3 cannot close before E1 closes");
    if (stageResults.E2 !== "pass") addBlocker(blockers, "E3.requires E2", "E3 cannot close before E2 closes");
  }

  for (const stage of STAGES) {
    const declared = manifest.stages?.[stage];
    if (declared !== undefined && declared !== stageResults[stage]) {
      addBlocker(
        blockers,
        `manifest.stage.${stage}`,
        `manifest declares ${stage}=${declared}, but evaluated evidence is ${stageResults[stage]}`,
      );
    }
  }

  for (const finding of manifest.findings ?? []) {
    if (finding?.severity === "P0" && /open|unresolved/i.test(String(finding.status))) {
      addBlocker(blockers, "P0", `unresolved P0 finding: ${finding.id ?? "unnamed"}`);
    }
  }

  let status = blockers.length > 0 ? "blocked" : "PASS";
  if (status === "PASS" && environmentExceptions.length > 0) {
    if (manifest.ownerDecision?.acceptedEnvironmentExceptions !== true) {
      addBlocker(blockers, "owner decision", "environment exceptions require an explicit owner decision");
      status = "blocked";
    } else {
      status = "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS";
    }
  }
  return { status, stageResults, blockers, environmentExceptions,
    acceptedReviewers: reviewResult.acceptedReviewers, reviewerExceptions: reviewResult.reviewerExceptions };
}

export function runDeclaredChecks({ commands = PHASE_E_CHECKS, spawn = spawnSync, cwd = process.cwd(), timeoutMs = 15 * 60 * 1000 } = {}) {
  return commands.map(({ name, command, args }) => {
    const result = spawn(command, args, { cwd, encoding: "utf8", timeout: timeoutMs });
    const spawnError = result.error?.message;
    return {
      name,
      command: [command, ...args].join(" "),
      exitCode: result.status ?? 1,
      signal: result.signal ?? null,
      stdout: result.stdout ?? "",
      stderr: [result.stderr ?? "", spawnError ? `spawn error: ${spawnError}` : ""].filter(Boolean).join("\n"),
    };
  });
}

export function runPhaseEReadOnlyGate({
  manifestPath = "docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json",
  runChecks = false,
  spawn,
  sourceRoot = process.cwd(),
} = {}) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    return {
      status: "blocked",
      stageResults: { E0: "not-run", E1: "not-run", E2: "not-run", E3: "not-run" },
      blockers: [{ code: "manifest", message: `manifest could not be read: ${error.message}` }],
      environmentExceptions: [],
      acceptedReviewers: [],
      reviewerExceptions: [],
      checks: [],
    };
  }
  const result = evaluatePhaseEManifest(manifest, { sourceRoot });
  const checks = runChecks ? runDeclaredChecks({ spawn, cwd: sourceRoot }) : [];
  for (const check of checks) {
    if (check.exitCode !== 0) addBlocker(result.blockers, `check.${check.name}`, `${check.command} exited ${check.exitCode}`);
  }
  return {
    ...result,
    status: result.blockers.length > 0 ? "blocked" : result.status,
    checks,
  };
}

function main() {
  const result = runPhaseEReadOnlyGate({ runChecks: true });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.status === "blocked") process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
