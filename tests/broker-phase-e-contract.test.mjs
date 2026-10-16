import assert from "node:assert/strict";
import test from "node:test";
import {
  PHASE_E_BUDGETS,
  PHASE_E_EVIDENCE_LAYERS,
  assertNoEvidencePromotion,
  evaluateBudget,
  percentile,
  summarizeSamples,
  validateEvidenceRecord,
} from "../scripts/broker-phase-e-contract.mjs";

const validRecord = {
  schemaVersion: "phase-e-v1",
  phase: "E",
  stage: "E0",
  environment: "fixture",
  claimClass: "contract",
  status: "pass",
  command: "node --test tests/broker-phase-e-contract.test.mjs",
  result: { checks: 1 },
  limitations: ["This record cannot prove native performance."],
};

test("Phase E freezes the five evidence layers and §15.7 budgets", () => {
  assert.deepEqual(PHASE_E_EVIDENCE_LAYERS, [
    "fixture",
    "chromium-stub",
    "native-macos",
    "windows",
    "external-pulsar",
  ]);
  assert.equal(PHASE_E_BUDGETS.coldStartMsP95.value, 2_000);
  assert.equal(PHASE_E_BUDGETS.coldStartMsP95.threshold, 2_000);
  assert.equal(PHASE_E_BUDGETS.coldStartMsP95.metric, "p95");
  assert.equal(PHASE_E_BUDGETS.coldStartMsP95.direction, "lte");
  assert.equal(PHASE_E_BUDGETS.coldStartMsP95.requiredEnvironment, "native-macos");
  assert.equal(PHASE_E_BUDGETS.mainThreadLongTaskMs.metric, "max");
  assert.equal(PHASE_E_BUDGETS.longRunHours.value, 8);
  assert.equal(PHASE_E_BUDGETS.longRunHours.metric, "durationHours");
  assert.equal(PHASE_E_BUDGETS.longRunHours.direction, "gte");
});

test("percentile and summary use sorted copies and deterministic interpolation", () => {
  const samples = [4, 1, 3, 2];
  assert.equal(percentile(samples, 0.5), 2.5);
  assert.equal(percentile(samples, 0.95), 3.85);
  assert.deepEqual(samples, [4, 1, 3, 2]);
  assert.deepEqual(summarizeSamples(samples), {
    count: 4,
    min: 1,
    max: 4,
    mean: 2.5,
    p50: 2.5,
    p95: 3.85,
    p99: 3.97,
  });
});

test("empty and invalid samples are rejected instead of becoming a false pass", () => {
  assert.throws(() => percentile([], 0.5), /at least one finite sample/);
  assert.throws(() => percentile([1, Number.NaN], 0.5), /finite/);
  assert.throws(() => percentile([1], 1.1), /between 0 and 1/);
});

test("evidence records require limitations and a known environment", () => {
  assert.deepEqual(validateEvidenceRecord(validRecord), validRecord);
  assert.throws(
    () => validateEvidenceRecord({ ...validRecord, environment: "unknown" }),
    /environment/,
  );
  assert.throws(
    () => validateEvidenceRecord({ ...validRecord, limitations: [] }),
    /limitations/,
  );
  assert.throws(
    () => validateEvidenceRecord({ ...validRecord, result: null }),
    /result/,
  );
});

test("fixture and Chromium records cannot pass a native reference budget", () => {
  const budget = {
    metric: "p95",
    threshold: 100,
    direction: "lte",
    requiredEnvironment: "native-macos",
  };
  const fixture = {
    ...validRecord,
    result: { summary: { p95: 1 } },
  };
  assert.deepEqual(evaluateBudget(fixture, budget), {
    status: "blocked",
    reason: "environment fixture cannot prove required native-macos budget",
  });
  assert.throws(
    () => assertNoEvidencePromotion([fixture]),
    /cannot promote fixture evidence/i,
  );
  assert.throws(
    () =>
      assertNoEvidencePromotion([
        {
          ...fixture,
          claimClass: "reference-performance",
          result: { benchmark: { summary: { p95: 1 } } },
        },
      ]),
    /cannot promote fixture evidence/i,
  );
  assert.throws(
    () =>
      assertNoEvidencePromotion([
        {
          ...fixture,
          result: { benchmark: { summary: { p95: 1 } } },
        },
      ]),
    /cannot promote fixture evidence/i,
  );
});

test("native reference budget evaluates only a passing measured summary", () => {
  const record = {
    ...validRecord,
    environment: "native-macos",
    stage: "E1",
    claimClass: "reference-performance",
    result: { summary: { p95: 90 } },
  };
  const budget = {
    metric: "p95",
    threshold: 100,
    direction: "lte",
    requiredEnvironment: "native-macos",
  };
  assert.deepEqual(evaluateBudget(record, budget), { status: "pass", value: 90 });
  assert.deepEqual(
    evaluateBudget({ ...record, result: { summary: { p95: 110 } } }, budget),
    { status: "fail", value: 110, threshold: 100 },
  );
  assert.deepEqual(
    evaluateBudget({ ...record, result: { benchmark: { summary: { p95: 90 } } } }, budget),
    { status: "pass", value: 90 },
  );
});
