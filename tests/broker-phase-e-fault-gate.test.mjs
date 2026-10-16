import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import {
  PHASE_E_FAULT_CASES,
  parseFaultCliArgs,
  runFaultCase,
  runLocalFaultCase,
  validateFaultReport,
  withFixtureGateLock,
} from "../scripts/broker-phase-e-fault-gate.mjs";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("freezes the required fault matrix with unique expected classifications", () => {
  assert.deepEqual(
    PHASE_E_FAULT_CASES.map((faultCase) => faultCase.id),
    [
      "network-disconnect",
      "dns-failure",
      "tls-failure",
      "timeout",
      "http-401",
      "http-403",
      "response-loss",
      "broker-restart",
      "process-crash",
      "disk-full",
      "webview-unavailable",
    ],
  );
  assert.equal(new Set(PHASE_E_FAULT_CASES.map((faultCase) => faultCase.expectedClassification)).size, PHASE_E_FAULT_CASES.length);
});

test("dry-run never calls an adapter and remains explicitly not-run", () => {
  let called = false;
  const report = runFaultCase(PHASE_E_FAULT_CASES[0], {
    mode: "dry-run",
    execute: () => {
      called = true;
      return { observedClassification: "unexpected" };
    },
  });

  assert.equal(called, false);
  assert.equal(report.status, "not-run");
  assert.equal(report.observedClassification, "not-run");
  assert.deepEqual(report.cleanup, {
    status: "not-run",
    mutated: false,
    sharedResourceMutation: false,
    ownedResources: [],
    ownedResourcesReleased: false,
  });
  assert.equal(validateFaultReport(report).status, "not-run");
});

test("fixture mode is blocked without explicit opt-in and a run-scoped prefix", () => {
  const report = runFaultCase(PHASE_E_FAULT_CASES[7], { mode: "fixture" });
  assert.equal(report.status, "blocked");
  assert.match(report.reason, /BROKER_PHASE_E_ALLOW_FIXTURE|runPrefix/);
  assert.equal(report.cleanup.sharedResourceMutation, false);
  assert.equal(validateFaultReport(report).status, "blocked");
});

test("unexpected retry or resend classification fails response-loss without mutating shared resources", () => {
  const responseLoss = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === "response-loss");
  const report = runFaultCase(responseLoss, {
    mode: "fixture",
    allowFixture: true,
    runPrefix: "phase-e-run-1",
    execute: () => ({
      observedClassification: "retry-or-resend",
      cleanup: { status: "pass", mutated: true, sharedResourceMutation: false, ownedResources: ["phase-e-run-1-source"], ownedResourcesReleased: true, verification: "worker-observed" },
    }),
  });
  assert.equal(report.status, "fail");
  assert.equal(report.cleanup.status, "pass");
  assert.equal(report.cleanup.sharedResourceMutation, false);
  assert.throws(() => validateFaultReport({ ...report, cleanup: { ...report.cleanup, sharedResourceMutation: true } }), /shared-resource mutation/);
});

test("cleanup is mandatory for a fixture pass", () => {
  const response = {
    schemaVersion: "phase-e-fault-v1",
    phase: "E",
    stage: "E2",
    caseId: "timeout",
    mode: "fixture",
    evidenceLayer: "fixture",
    expectedClassification: "timeout",
    observedClassification: "timeout",
    status: "pass",
    cleanup: { status: "not-run", mutated: true, sharedResourceMutation: false, ownedResources: [], ownedResourcesReleased: false },
    limitations: ["synthetic test"],
  };
  assert.throws(() => validateFaultReport(response), /cleanup/);
  assert.throws(() => validateFaultReport({ ...response, observedClassification: null, status: "pass" }), /observedClassification/);
});

test("fault CLI requires an explicit dry-run or fixture mode", () => {
  assert.deepEqual(parseFaultCliArgs(["--", "--mode", "dry-run"]), { mode: "dry-run" });
  assert.deepEqual(parseFaultCliArgs(["--mode=fixture"]), { mode: "fixture" });
  assert.throws(() => parseFaultCliArgs([]), /--mode/);
  assert.throws(() => parseFaultCliArgs(["--mode", "live"]), /dry-run.*fixture/);

  const cli = spawnSync(process.execPath, ["scripts/broker-phase-e-fault-gate.mjs", "--mode", "dry-run"], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  assert.equal(cli.status, 2);
  const matrix = JSON.parse(cli.stdout);
  assert.deepEqual(
    {
      caseCount: matrix.caseCount,
      executedCaseCount: matrix.executedCaseCount,
      passCount: matrix.passCount,
      failCount: matrix.failCount,
      blockedCount: matrix.blockedCount,
      notRunCount: matrix.notRunCount,
      blockedCasePolicy: matrix.blockedCasePolicy,
      acceptedBlockedCases: matrix.acceptedBlockedCases,
    },
    {
      caseCount: 11,
      executedCaseCount: 0,
      passCount: 0,
      failCount: 0,
      blockedCount: 0,
      notRunCount: 11,
      blockedCasePolicy: "none",
      acceptedBlockedCases: [],
    },
  );
});

test("fixture gate lock is exclusive and always released after the owned operation", (t) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-fault-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockPath = join(root, "gate.lock");
  assert.equal(withFixtureGateLock(lockPath, () => "owned"), "owned");
  assert.equal(existsSync(lockPath), false);
});

test("local fixture adapter observes real DNS failure without touching Pulsar", () => {
  const dnsFailure = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === "dns-failure");
  const report = runFaultCase(dnsFailure, {
    mode: "fixture",
    allowFixture: true,
    runPrefix: "phase-e-dns-test",
    execute: ({ caseDefinition, runPrefix }) => runLocalFaultCase({ caseDefinition, runPrefix }),
  });
  assert.equal(report.status, "pass");
  assert.equal(report.observedClassification, "dns-resolution-failure");
  assert.equal(report.cleanup.sharedResourceMutation, false);
});

test("local fixture cleanup includes a worker-observed release proof", () => {
  const caseDefinition = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === "http-401");
  const report = runFaultCase(caseDefinition, {
    mode: "fixture",
    allowFixture: true,
    runPrefix: "phase-e-cleanup-proof",
    execute: ({ caseDefinition: ownedCase, runPrefix }) => runLocalFaultCase({ caseDefinition: ownedCase, runPrefix }),
  });
  assert.equal(report.status, "pass");
  assert.equal(report.cleanup.verification, "worker-observed");
});

test("local fixture adapter keeps simulated disk-full and WebView evidence blocked", () => {
  const diskFull = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === "disk-full");
  const diskReport = runFaultCase(diskFull, {
    mode: "fixture",
    allowFixture: true,
    runPrefix: "phase-e-disk-test",
    execute: ({ caseDefinition, runPrefix }) => runLocalFaultCase({ caseDefinition, runPrefix }),
  });
  assert.equal(diskReport.status, "blocked");
  assert.equal(diskReport.observedClassification, "not-run");
  assert.equal(diskReport.result.adapter, "owned-quota-file");
  assert.equal(diskReport.result.simulatedClassification, "disk-full");
  assert.equal(diskReport.cleanup.ownedResourcesReleased, true);

  const webview = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === "webview-unavailable");
  const report = runFaultCase(webview, {
    mode: "fixture",
    allowFixture: true,
    runPrefix: "phase-e-webview-test",
    execute: ({ caseDefinition, runPrefix }) => runLocalFaultCase({ caseDefinition, runPrefix }),
  });
  assert.equal(report.status, "blocked");
  assert.match(report.reason, /GUI harness|WebView/i);
});

test("local fixture adapter keeps status classes distinct for auth, timeout and response loss", () => {
  for (const [id, expectedClassification] of [
    ["http-401", "unauthorized"],
    ["http-403", "forbidden"],
    ["timeout", "timeout"],
    ["response-loss", "unknown-outcome"],
  ]) {
    const caseDefinition = PHASE_E_FAULT_CASES.find((faultCase) => faultCase.id === id);
    const report = runFaultCase(caseDefinition, {
      mode: "fixture",
      allowFixture: true,
      runPrefix: `phase-e-${id}-test`,
      execute: ({ caseDefinition: ownedCase, runPrefix }) => runLocalFaultCase({ caseDefinition: ownedCase, runPrefix }),
    });
    assert.equal(report.status, "pass");
    assert.equal(report.observedClassification, expectedClassification);
    assert.equal(report.cleanup.ownedResourcesReleased, true);
  }
});
