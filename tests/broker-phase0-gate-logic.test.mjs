import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import test from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CAPABILITY_OPEN_TEST_NAMES,
  CAPABILITY_SECURE_TEST_NAMES,
  acquireExclusiveLock,
  assertNoRecordedGateFailures,
  assertNoBrokerOverlap,
  assertFixtureTopicsAbsent,
  assertSelectedNodeTestRun,
  createFixturePlan,
  exactTestNamePattern,
  failedGateResults,
  isUsableHttpStatus,
  reconcileFixtureTopics,
  releaseExclusiveLock,
} from "../scripts/broker-phase0-gate-logic.mjs";

test("capability patterns select only their intended open or secure tests", () => {
  const openPattern = new RegExp(exactTestNamePattern(CAPABILITY_OPEN_TEST_NAMES));
  const securePattern = new RegExp(exactTestNamePattern(CAPABILITY_SECURE_TEST_NAMES));

  assert.equal(CAPABILITY_OPEN_TEST_NAMES.length, 4);
  assert.equal(CAPABILITY_SECURE_TEST_NAMES.length, 2);
  for (const name of CAPABILITY_OPEN_TEST_NAMES) {
    assert.equal(openPattern.test(name), true, `open pattern must select ${name}`);
    assert.equal(securePattern.test(name), false, `secure pattern must filter ${name}`);
  }
  for (const name of CAPABILITY_SECURE_TEST_NAMES) {
    assert.equal(securePattern.test(name), true, `secure pattern must select ${name}`);
    assert.equal(openPattern.test(name), false, `open pattern must filter ${name}`);
  }
  assert.equal(openPattern.test(`${CAPABILITY_OPEN_TEST_NAMES[0]} extra`), false);
  assert.equal(securePattern.test(`prefix ${CAPABILITY_SECURE_TEST_NAMES[0]}`), false);
});

test("selected node-test accounting requires every selected test to pass", () => {
  assert.equal(
    assertSelectedNodeTestRun(
      { exitCode: 0, pass: 4, fail: 0, skipped: 0 },
      { selected: 4, intentionallyFiltered: 2, label: "open capability" },
    ),
    "4 selected passed; 0 selected skipped; 2 intentionally filtered by exact name pattern",
  );
  assert.throws(
    () => assertSelectedNodeTestRun(
      { exitCode: 0, pass: 0, fail: 0, skipped: 0 },
      { selected: 4, intentionallyFiltered: 2, label: "open capability" },
    ),
    /open capability.*selected pass count 0, expected 4/,
  );
  assert.throws(
    () => assertSelectedNodeTestRun(
      { exitCode: 1, pass: 1, fail: 1, skipped: 4 },
      { selected: 2, intentionallyFiltered: 4, label: "secure capability" },
    ),
    /secure capability.*exit=1.*fail=1/,
  );
  assert.throws(
    () => assertSelectedNodeTestRun(
      { exitCode: 0, pass: 1, fail: 0, skipped: 1 },
      { selected: 2, intentionallyFiltered: 4, label: "secure capability" },
    ),
    /secure capability.*selected pass count 1, expected 2.*selected skipped count 1, expected 0/,
  );
});

test("broker lifecycle rejects open and secure overlap", () => {
  assert.doesNotThrow(() => assertNoBrokerOverlap({ openRunning: true, secureRunning: false }, "open stage"));
  assert.doesNotThrow(() => assertNoBrokerOverlap({ openRunning: false, secureRunning: true }, "secure stage"));
  assert.throws(
    () => assertNoBrokerOverlap({ openRunning: true, secureRunning: true }, "transition"),
    /transition.*both brokers are running/,
  );
});

test("HTTP readiness accepts only usable broker outcomes", () => {
  for (const status of [200, 204, 299, 401, 403]) {
    assert.equal(isUsableHttpStatus(status), true, `expected HTTP ${status} to be usable`);
  }
  for (const status of [300, 404, 429, 500, 503, 599]) {
    assert.equal(isUsableHttpStatus(status), false, `expected HTTP ${status} to remain unready`);
  }
});

test("a clean result set is accepted", () => {
  assert.deepEqual(
    failedGateResults([{ name: "restore", ok: true, detail: null }]),
    [],
  );
  assert.doesNotThrow(() =>
    assertNoRecordedGateFailures([{ name: "restore", ok: true, detail: null }]),
  );
});

test("a secure-broker restore failure is a gate failure", () => {
  const results = [
    {
      name: "restore broker-pulsar-secure",
      ok: false,
      detail: "docker start failed",
    },
  ];
  assert.deepEqual(failedGateResults(results), results);
  assert.throws(
    () => assertNoRecordedGateFailures(results),
    /restore broker-pulsar-secure.*docker start failed/,
  );
});

test("a fixture cleanup failure is not hidden by a matching final topic list", () => {
  const results = [
    { name: "delete broker-sim-source", ok: false, detail: "HTTP 500" },
  ];
  assert.throws(
    () => assertNoRecordedGateFailures(results),
    /delete broker-sim-source/,
  );
});

test("the D0 lock rejects an existing lock without stale-lock cleanup", () => {
  const dir = mkdtempSync(join(tmpdir(), "penguin-broker-d0-lock-"));
  const lockPath = join(dir, "gate.lock");
  writeFileSync(lockPath, "owner from another process\n");

  try {
    assert.throws(
      () => acquireExclusiveLock(lockPath),
      /already held.*refusing stale-lock cleanup/,
    );
    assert.equal(existsSync(lockPath), true);
    assert.equal(readFileSync(lockPath, "utf8"), "owner from another process\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lock release failure is reported as a failed closeout", () => {
  const fakeFs = {
    openSync: () => 17,
    closeSync: () => undefined,
    unlinkSync: () => {
      throw new Error("permission denied");
    },
  };
  const lock = acquireExclusiveLock("/tmp/test-only-broker-d0.lock", fakeFs);

  assert.throws(
    () => releaseExclusiveLock(lock, fakeFs),
    /lock release failed.*permission denied/,
  );
  assert.equal(lock.released, false);
});

test("fixture plans are run-scoped and reject any topic collision", () => {
  const plan = createFixturePlan("broker-d0-run-abc123");

  assert.deepEqual(plan.topicNames, [
    "broker-d0-run-abc123-source",
    "broker-d0-run-abc123-source-DLQ",
    "broker-d0-run-abc123-peek-backlog",
  ]);
  assert.doesNotThrow(() => assertFixtureTopicsAbsent(new Set(), plan.topicNames));
  assert.throws(
    () => assertFixtureTopicsAbsent(new Set([plan.topicNames[1]]), plan.topicNames),
    /fixture topic collision.*broker-d0-run-abc123-source-DLQ/,
  );
});

test("fixture accounting identifies only newly created topics and partial creation", () => {
  const plan = createFixturePlan("broker-d0-run-accounting");
  const account = reconcileFixtureTopics({
    baseline: new Set(["business-topic"]),
    observed: new Set(["business-topic", plan.topicNames[0], plan.topicNames[2]]),
    expected: plan.topicNames,
  });

  assert.deepEqual(account.owned, [plan.topicNames[0], plan.topicNames[2]]);
  assert.deepEqual(account.missing, [plan.topicNames[1]]);
  assert.deepEqual(account.collisions, []);
});
