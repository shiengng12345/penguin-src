import * as fs from "node:fs";

export const CAPABILITY_OPEN_TEST_NAMES = Object.freeze([
  "broker capability probe reproduces the Phase 0 findings",
  "peeking never advances the cursor (V-B2 — empty-topic proof only)",
  "probe leaves no scratch resources behind",
  "cleanup runs even when the probe throws mid-run (forced non-JSON response)",
]);

export const CAPABILITY_SECURE_TEST_NAMES = Object.freeze([
  "local-secure profile produces real 401/403 shapes across superuser and scoped operations",
  "expired, missing and malformed tokens are indistinguishable at the HTTP layer (V-F1)",
]);

export const BROKER_SIM_FIXTURE_PREFIX_ENV = "BROKER_SIM_FIXTURE_PREFIX";

function assertValidFixturePrefix(prefix) {
  if (typeof prefix !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(prefix)) {
    throw new Error(`invalid fixture prefix: ${String(prefix)}`);
  }
}

export function createFixturePlan(prefix) {
  assertValidFixturePrefix(prefix);
  const topicNames = [
    `${prefix}-source`,
    `${prefix}-source-DLQ`,
    `${prefix}-peek-backlog`,
  ];
  return Object.freeze({
    prefix,
    topicNames: Object.freeze(topicNames),
    sourceTopic: `persistent://public/default/${topicNames[0]}`,
    dlqTopic: `persistent://public/default/${topicNames[1]}`,
    backlogTopic: `persistent://public/default/${topicNames[2]}`,
    sourceSubscription: `${prefix}-sim-sub`,
    dlqSubscription: `${prefix}-dlq-inspector`,
    backlogSubscription: `${prefix}-peek-sub`,
  });
}

export function assertFixtureTopicsAbsent(existingTopics, expectedTopics) {
  const existing = new Set(existingTopics);
  const collisions = expectedTopics.filter((topic) => existing.has(topic));
  if (collisions.length > 0) {
    throw new Error(
      `fixture topic collision before write; refusing to delete pre-existing resources: ${collisions.join(", ")}`,
    );
  }
}

export function reconcileFixtureTopics({ baseline, observed, expected }) {
  const baselineSet = new Set(baseline);
  const observedSet = new Set(observed);
  return {
    owned: expected.filter((topic) => observedSet.has(topic) && !baselineSet.has(topic)),
    missing: expected.filter((topic) => !observedSet.has(topic)),
    collisions: expected.filter((topic) => baselineSet.has(topic)),
  };
}

export function acquireExclusiveLock(lockPath, fsModule = fs) {
  let fd;
  try {
    // O_EXCL + O_CREAT is an atomic cross-process ownership decision. The
    // file is intentionally never removed here, including on EEXIST: a stale
    // lock requires explicit operator intervention rather than guesswork.
    fd = fsModule.openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new Error(
        `D0 gate lock already held at ${lockPath}; refusing stale-lock cleanup`,
        { cause: error },
      );
    }
    throw new Error(`D0 gate lock acquisition failed at ${lockPath}`, { cause: error });
  }
  return { path: lockPath, fd, released: false };
}

export function releaseExclusiveLock(lock, fsModule = fs) {
  if (!lock || lock.released) {
    throw new Error("D0 gate lock release failed: lock is missing or already released");
  }
  try {
    fsModule.closeSync(lock.fd);
  } catch (error) {
    throw new Error(
      `D0 gate lock release failed while closing the lock: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  try {
    fsModule.unlinkSync(lock.path);
  } catch (error) {
    throw new Error(
      `D0 gate lock release failed while removing the owned lock: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  lock.released = true;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function exactTestNamePattern(names) {
  if (!Array.isArray(names) || names.length === 0) {
    throw new Error("test-name pattern requires at least one exact test name");
  }
  return `^(?:${names.map(escapeRegExp).join("|")})$`;
}

export function assertSelectedNodeTestRun(
  run,
  { selected, intentionallyFiltered, label },
) {
  const problems = [];
  if (run.exitCode !== 0) problems.push(`exit=${run.exitCode}`);
  if (run.fail !== 0) problems.push(`fail=${run.fail}`);
  if (run.pass !== selected) {
    problems.push(`selected pass count ${run.pass}, expected ${selected}`);
  }
  if (run.skipped !== 0) {
    problems.push(`selected skipped count ${run.skipped}, expected 0`);
  }
  if (problems.length > 0) {
    throw new Error(`${label}: ${problems.join("; ")}`);
  }
  return (
    `${run.pass} selected passed; ${run.skipped} selected skipped; ` +
    `${intentionallyFiltered} intentionally filtered by exact name pattern`
  );
}

export function assertNoBrokerOverlap(
  { openRunning, secureRunning },
  label,
) {
  if (openRunning && secureRunning) {
    throw new Error(`${label}: both brokers are running`);
  }
}

export function isUsableHttpStatus(status) {
  return (status >= 200 && status < 300) || status === 401 || status === 403;
}

export function failedGateResults(results) {
  return results.filter((result) => result.ok === false);
}

export function assertNoRecordedGateFailures(results) {
  const failures = failedGateResults(results);
  if (failures.length === 0) return;

  const detail = failures
    .map(({ name, detail: reason }) => `${name}: ${reason ?? "no detail"}`)
    .join("; ");
  throw new Error(`gate recorded failure(s): ${detail}`);
}
