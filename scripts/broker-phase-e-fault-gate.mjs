import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireExclusiveLock,
  createFixturePlan,
  releaseExclusiveLock,
} from "./broker-phase0-gate-logic.mjs";

const EVIDENCE_LAYERS = new Set(["fixture", "chromium-stub", "native-macos", "windows", "external-pulsar"]);
const STATUSES = new Set(["pass", "fail", "blocked", "not-run", "deferred"]);

const FAULT_CASES = [
  ["network-disconnect", "transport-unavailable"],
  ["dns-failure", "dns-resolution-failure"],
  ["tls-failure", "tls-failure"],
  ["timeout", "timeout"],
  ["http-401", "unauthorized"],
  ["http-403", "forbidden"],
  ["response-loss", "unknown-outcome"],
  ["broker-restart", "broker-restarted"],
  ["process-crash", "process-crashed"],
  ["disk-full", "disk-full"],
  ["webview-unavailable", "native-webview-unavailable"],
].map(([id, expectedClassification]) =>
  Object.freeze({
    id,
    expectedClassification,
    mutatesFixture: !["http-401", "http-403", "webview-unavailable"].includes(id),
  }),
);

export const PHASE_E_FAULT_CASES = Object.freeze(FAULT_CASES);

export function withFixtureGateLock(lockPath, operation) {
  if (typeof lockPath !== "string" || lockPath.trim() === "") throw new TypeError("lockPath is required");
  if (typeof operation !== "function") throw new TypeError("operation is required");
  const lock = acquireExclusiveLock(lockPath);
  try {
    return operation();
  } finally {
    releaseExclusiveLock(lock);
  }
}

function defaultCleanup() {
  return {
    status: "not-run",
    mutated: false,
    sharedResourceMutation: false,
    ownedResources: [],
    ownedResourcesReleased: false,
  };
}

function reportBase(caseDefinition, mode) {
  return {
    schemaVersion: "phase-e-fault-v1",
    phase: "E",
    stage: "E2",
    caseId: caseDefinition.id,
    mode,
    evidenceLayer: "fixture",
    expectedClassification: caseDefinition.expectedClassification,
    observedClassification: "not-run",
    status: "not-run",
    cleanup: defaultCleanup(),
    limitations: [
      "This fault report is fixture/dry-run evidence and cannot prove external Pulsar or production behavior.",
      "No user external resource is in scope for this report.",
    ],
  };
}

function validRunPrefix(prefix) {
  return typeof prefix === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(prefix);
}

export function runLocalFaultCase({ caseDefinition, runPrefix, timeoutMs = 10_000 }) {
  if (!caseDefinition || typeof caseDefinition.id !== "string") {
    throw new TypeError("caseDefinition is required");
  }
  if (!validRunPrefix(runPrefix)) throw new TypeError("runPrefix is invalid");
  const workerPath = fileURLToPath(new URL("./broker-phase-e-fault-worker.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [workerPath, "--case", caseDefinition.id], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, BROKER_PHASE_E_RUN_PREFIX: runPrefix },
    encoding: "utf8",
    timeout: timeoutMs,
  });
  if (result.error) {
    return {
      status: "blocked",
      reason: result.error.code === "ETIMEDOUT"
        ? `local fault worker exceeded ${timeoutMs}ms`
        : `local fault worker failed to start: ${result.error.message}`,
      cleanup: defaultCleanup(),
    };
  }
  const output = (result.stdout ?? "").trim();
  let observation;
  try {
    observation = JSON.parse(output);
  } catch {
    throw new Error(`local fault worker returned invalid JSON: ${output.slice(-500)}`);
  }
  if (result.status !== 0) {
    throw new Error(`local fault worker exited ${result.status}: ${observation.error ?? "unknown error"}`);
  }
  return observation;
}

export function validateFaultReport(report) {
  if (!report || typeof report !== "object") throw new TypeError("fault report must be an object");
  if (report.schemaVersion !== "phase-e-fault-v1") throw new TypeError("fault schemaVersion is invalid");
  if (report.phase !== "E" || report.stage !== "E2") throw new TypeError("fault report phase/stage is invalid");
  if (typeof report.caseId !== "string" || report.caseId.trim() === "") throw new TypeError("caseId is required");
  if (!STATUSES.has(report.status)) throw new TypeError("fault status is invalid");
  if (!EVIDENCE_LAYERS.has(report.evidenceLayer)) throw new TypeError("fault evidenceLayer is invalid");
  if (!report.cleanup || typeof report.cleanup !== "object") throw new TypeError("cleanup is required");
  if (!STATUSES.has(report.cleanup.status)) throw new TypeError("cleanup status is invalid");
  if (typeof report.cleanup.mutated !== "boolean") throw new TypeError("cleanup mutated is required");
  if (typeof report.cleanup.sharedResourceMutation !== "boolean") {
    throw new TypeError("cleanup sharedResourceMutation is required");
  }
  if (report.cleanup.sharedResourceMutation) throw new Error("shared-resource mutation is forbidden");
  if (!Array.isArray(report.cleanup.ownedResources)) throw new TypeError("ownedResources must be an array");
  if (typeof report.cleanup.ownedResourcesReleased !== "boolean") {
    throw new TypeError("ownedResourcesReleased is required");
  }
  if (
    !Array.isArray(report.limitations) ||
    report.limitations.length === 0 ||
    !report.limitations.every((limitation) => typeof limitation === "string" && limitation.trim())
  ) {
    throw new TypeError("fault limitations are required");
  }
  if ((report.status === "pass" || report.status === "fail") &&
      (typeof report.observedClassification !== "string" || report.observedClassification === "not-run")) {
    throw new TypeError("observedClassification is required for an executed fault case");
  }
  if (report.status === "blocked") {
    if (report.observedClassification !== "not-run") {
      throw new TypeError("blocked fault cases cannot claim an observed classification");
    }
    if (typeof report.reason !== "string" || report.reason.trim() === "") {
      throw new TypeError("blocked fault cases require a reason");
    }
  }
  if (report.cleanup.status === "pass" && !report.cleanup.ownedResourcesReleased) {
    throw new Error("completed cleanup must prove owned resources were released");
  }
  if (report.cleanup.status === "pass" && report.cleanup.verification !== "worker-observed") {
    throw new Error("completed cleanup must include worker-observed release verification");
  }
  if (report.status === "pass" && report.cleanup.status !== "pass") {
    throw new Error("a passing fault case requires completed cleanup");
  }
  return report;
}

export function runFaultCase(caseDefinition, {
  mode = "dry-run",
  allowFixture = process.env.BROKER_PHASE_E_ALLOW_FIXTURE === "1",
  runPrefix,
  execute,
} = {}) {
  if (!caseDefinition || typeof caseDefinition !== "object") throw new TypeError("caseDefinition is required");
  if (mode !== "dry-run" && mode !== "fixture") throw new Error("fault mode must be dry-run or fixture");
  const report = reportBase(caseDefinition, mode);

  if (mode === "dry-run") return validateFaultReport(report);
  if (!allowFixture) {
    report.status = "blocked";
    report.reason = "fixture execution requires BROKER_PHASE_E_ALLOW_FIXTURE=1";
    return validateFaultReport(report);
  }
  if (!validRunPrefix(runPrefix)) {
    report.status = "blocked";
    report.reason = "fixture execution requires a unique runPrefix";
    return validateFaultReport(report);
  }
  if (typeof execute !== "function") {
    report.status = "blocked";
    report.reason = "fixture adapter is not installed; no broker operation was attempted";
    return validateFaultReport(report);
  }

  const fixturePlan = createFixturePlan(runPrefix);
  let observation;
  try {
    observation = execute({ caseDefinition, fixturePlan, runPrefix });
  } catch (error) {
    report.status = "fail";
    report.observedClassification = "adapter-error";
    report.reason = error instanceof Error ? error.message : String(error);
    return validateFaultReport(report);
  }
  report.observedClassification = observation?.observedClassification ?? "not-run";
  report.cleanup = observation?.cleanup ?? defaultCleanup();
  report.result = observation?.result ?? null;
  report.reason = observation?.reason ?? null;
  if (observation?.status === "blocked" || observation?.status === "not-run") {
    report.status = observation.status;
  } else {
    report.status = report.observedClassification === caseDefinition.expectedClassification ? "pass" : "fail";
    if (report.cleanup.status !== "pass") report.status = "fail";
  }
  return validateFaultReport(report);
}

export function parseFaultCliArgs(argv) {
  let mode;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--mode") mode = argv[++index];
    else if (argument.startsWith("--mode=")) mode = argument.slice("--mode=".length);
    else throw new Error(`unknown argument: ${argument}`);
  }
  if (mode !== "dry-run" && mode !== "fixture") throw new Error("--mode must be dry-run or fixture");
  return { mode };
}

export function runFaultMatrix({ mode, lockPath, ...options }) {
  const execute = () => PHASE_E_FAULT_CASES.map((caseDefinition) => runFaultCase(caseDefinition, { mode, ...options }));
  if (mode === "fixture" && lockPath && options.runPrefix && options.allowFixture) {
    return withFixtureGateLock(lockPath, execute);
  }
  return execute();
}

function main() {
  const options = parseFaultCliArgs(process.argv.slice(2));
  const runPrefix = process.env.BROKER_PHASE_E_RUN_PREFIX ?? `phase-e-${Date.now().toString(36)}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const allowFixture = process.env.BROKER_PHASE_E_ALLOW_FIXTURE === "1";
  const lockPath = process.env.BROKER_PHASE_E_LOCK_PATH ?? `${tmpdir()}/penguin-phase-e-fault-${process.pid}.lock`;
  const reports = runFaultMatrix({
    ...options,
    allowFixture,
    runPrefix,
    lockPath,
    execute: options.mode === "fixture"
      ? ({ caseDefinition, runPrefix: ownedRunPrefix }) => runLocalFaultCase({
        caseDefinition,
        runPrefix: ownedRunPrefix,
      })
      : undefined,
  });
  const result = {
    schemaVersion: "phase-e-fault-matrix-v1",
    phase: "E",
    stage: "E2",
    mode: options.mode,
    runId: runPrefix,
    caseCount: reports.length,
    executedCaseCount: reports.filter((report) => report.status === "pass" || report.status === "fail").length,
    passCount: reports.filter((report) => report.status === "pass").length,
    failCount: reports.filter((report) => report.status === "fail").length,
    blockedCount: reports.filter((report) => report.status === "blocked").length,
    notRunCount: reports.filter((report) => report.status === "not-run").length,
    blockedCasePolicy: "none",
    acceptedBlockedCases: [],
    reports,
    limitations: [
      "Dry-run and fixture reports cannot prove external Pulsar or production behavior.",
      "No arbitrary broker, topic, subscription, consumer, reader, or user resource is touched by the default CLI.",
      "Fixture mode uses only loopback servers, owned child processes and temporary resources; it never connects to Pulsar.",
    ],
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (reports.some((report) => report.status !== "pass")) process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
