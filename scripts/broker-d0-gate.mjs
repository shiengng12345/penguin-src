// scripts/broker-d0-gate.mjs
//
// Runs the canonical D0 / Stage 0 gate end to end, in the only order that
// makes it honest:
//
//   1. record the broker's real topic list BEFORE touching anything — the
//      residue check compares against this live baseline, never a hardcoded
//      count, because the broker holds the user's real business topics.
//   2. with only local-open `broker-pulsar-local` running, select the four open capability
//      tests. The two secure tests are intentionally filtered and reported.
//   3. stop open, verify it is down, start only `broker-pulsar-secure`, wait
//      for readiness, then select the two secure-auth capability tests.
//   4. stop secure, restore and wait for open readiness, and only then start
//      cargo work. The two broker containers must never overlap.
//   5. seed the DLQ/backlog fixtures with `cargo run --features broker-sim --bin broker_sim`.
//   6. run the DLQ properties suite and require zero skips — a skip means
//      the fixtures were not seeded, and "Not run" never satisfies this gate.
//   7. delete the three fixture topics it seeded, then re-read the topic
//      list and require it to equal the baseline exactly.
//
// Cleanup and recovery happen in a `finally`: even after an intermediate
// failure the script tries to leave open running and secure stopped. It never
// starts open until secure is confirmed stopped, so recovery also preserves
// the no-overlap safety invariant.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  CAPABILITY_OPEN_TEST_NAMES,
  CAPABILITY_SECURE_TEST_NAMES,
  acquireExclusiveLock,
  assertNoRecordedGateFailures,
  assertNoBrokerOverlap,
  assertFixtureTopicsAbsent,
  assertSelectedNodeTestRun,
  BROKER_SIM_FIXTURE_PREFIX_ENV,
  createFixturePlan,
  exactTestNamePattern,
  isUsableHttpStatus,
  reconcileFixtureTopics,
  releaseExclusiveLock,
} from "./broker-phase0-gate-logic.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SRC_TAURI = join(ROOT, "src-tauri");
const ADMIN = process.env.BROKER_ADMIN_URL ?? "http://localhost:8080";
const BROKER_URL = process.env.BROKER_URL ?? "pulsar://localhost:6650";
const OPEN_CONTAINER = process.env.BROKER_OPEN_CONTAINER ?? "broker-pulsar-local";
const SECURE_ADMIN = process.env.BROKER_SECURE_URL ?? "http://localhost:8081";
const SECURE_CONTAINER = process.env.BROKER_SECURE_CONTAINER ?? "broker-pulsar-secure";
const LOCK_PATH = process.env.BROKER_D0_LOCK_PATH ?? join(tmpdir(), "penguin-pulsar-d0-gate.lock");
const FIXTURE_PREFIX = `broker-d0-${Date.now().toString(36)}-${process.pid}-${randomUUID().replaceAll("-", "")}`;
const FIXTURES = createFixturePlan(FIXTURE_PREFIX);
const FIXTURE_TOPICS = FIXTURES.topicNames;

const results = [];
function record(name, ok, detail) {
  results.push({ name, ok, detail: detail ?? null });
  const line = `${ok ? "PASS" : "FAIL"}  ${name}`;
  console.log(detail ? `${line} — ${detail}` : line);
}

function tail(text, n = 25) {
  return (text ?? "").trim().split("\n").slice(-n).join("\n");
}

async function fetchTopicNames(adminUrl) {
  const res = await fetch(`${adminUrl}/admin/v2/persistent/public/default`);
  if (!res.ok) throw new Error(`GET topic list failed: HTTP ${res.status}`);
  const topics = await res.json();
  return new Set(topics.map((t) => t.replace(/^persistent:\/\/public\/default\//, "")));
}

async function waitForHttpReady(url, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/admin/v2/brokers/version`, {
        signal: AbortSignal.timeout(1_000),
      });
      // A protected broker returning 401/403 is ready enough for the auth
      // matrix. Readiness means the HTTP server answered, not that this probe
      // has permission to read the endpoint.
      if (isUsableHttpStatus(response.status)) {
        return response.status;
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${label} did not become HTTP-ready within ${timeoutMs}ms (${lastError})`);
}

// A failed delete must be recorded by the enclosing finally block. A fixture
// that remains because the broker returned an error is a failed gate, even if
// a later topic-list check happens to look clean.
async function safeDeleteTopic(adminUrl, name) {
  const response = await fetch(`${adminUrl}/admin/v2/persistent/public/default/${name}?force=true`, {
    method: "DELETE",
  });
  if (response.status >= 200 && response.status < 300) return;
  if (response.status === 404) return;
  throw new Error(`HTTP ${response.status}`);
}

async function safeDeleteSubscription(adminUrl, topicName, subscription) {
  const response = await fetch(
    `${adminUrl}/admin/v2/persistent/public/default/${topicName}/subscription/${subscription}`,
    { method: "DELETE" },
  );
  if (response.status >= 200 && response.status < 300) return;
  if (response.status === 404) return;
  throw new Error(`HTTP ${response.status}`);
}

function runNodeTest(testFile, testNamePattern, envOverrides = {}) {
  const args = ["--test", "--test-reporter=tap"];
  if (testNamePattern) args.push("--test-name-pattern", testNamePattern);
  args.push(testFile);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    env: { ...process.env, ...envOverrides },
    encoding: "utf8",
    timeout: 120_000,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const pass = Number(output.match(/^# pass (\d+)/mu)?.[1] ?? NaN);
  const fail = Number(output.match(/^# fail (\d+)/mu)?.[1] ?? NaN);
  const skipped = Number(output.match(/^# skipped (\d+)/mu)?.[1] ?? NaN);
  return { exitCode: result.status, pass, fail, skipped, output };
}

function runSimulator() {
  return spawnSync("cargo", ["run", "--features", "broker-sim", "--bin", "broker_sim", "--", BROKER_URL, ADMIN], {
    cwd: SRC_TAURI,
    env: {
      ...process.env,
      [BROKER_SIM_FIXTURE_PREFIX_ENV]: FIXTURE_PREFIX,
    },
    encoding: "utf8",
    timeout: 240_000,
  });
}

function isContainerRunning(name) {
  const result = spawnSync("docker", ["inspect", "-f", "{{.State.Running}}", name], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim() === "true";
}

function stopContainer(name) {
  const result = spawnSync("docker", ["stop", name], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`docker stop ${name} failed: ${tail(`${result.stdout ?? ""}${result.stderr ?? ""}`)}`);
}

function startContainer(name) {
  const result = spawnSync("docker", ["start", name], { encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`docker start ${name} failed: ${tail(`${result.stdout ?? ""}${result.stderr ?? ""}`)}`);
}

let baseline = null;
let fixtureWriteAuthorized = false;
let ownedFixtureTopics = [];

function currentBrokerState() {
  return {
    openRunning: isContainerRunning(OPEN_CONTAINER),
    secureRunning: isContainerRunning(SECURE_CONTAINER),
  };
}

function checkedBrokerState(label) {
  const state = currentBrokerState();
  assertNoBrokerOverlap(state, label);
  return state;
}

async function requireOpenOnly(label) {
  const state = checkedBrokerState(label);
  if (!state.openRunning || state.secureRunning) {
    throw new Error(
      `${label}: expected ${OPEN_CONTAINER}=running and ${SECURE_CONTAINER}=stopped`,
    );
  }
  const status = await waitForHttpReady(ADMIN, OPEN_CONTAINER);
  const readyState = checkedBrokerState(`${label} after readiness`);
  if (!readyState.openRunning || readyState.secureRunning) {
    throw new Error(`${label}: broker state changed during open readiness`);
  }
  return status;
}

async function switchToSecureOnly() {
  await requireOpenOnly("before secure capability stage");
  stopContainer(OPEN_CONTAINER);
  if (isContainerRunning(OPEN_CONTAINER)) {
    throw new Error(`${OPEN_CONTAINER} is still running after docker stop`);
  }
  if (isContainerRunning(SECURE_CONTAINER)) {
    throw new Error(`${SECURE_CONTAINER} started before the gate requested it`);
  }

  startContainer(SECURE_CONTAINER);
  if (!isContainerRunning(SECURE_CONTAINER)) {
    throw new Error(`${SECURE_CONTAINER} exited after docker start`);
  }
  checkedBrokerState("secure capability stage startup");
  const status = await waitForHttpReady(SECURE_ADMIN, SECURE_CONTAINER);
  const readyState = checkedBrokerState("secure capability stage readiness");
  if (readyState.openRunning || !readyState.secureRunning) {
    throw new Error("broker state changed during secure readiness");
  }
  return status;
}

async function switchToOpenOnly() {
  if (isContainerRunning(SECURE_CONTAINER)) {
    stopContainer(SECURE_CONTAINER);
  }
  if (isContainerRunning(SECURE_CONTAINER)) {
    throw new Error(`${SECURE_CONTAINER} is still running after docker stop`);
  }

  if (!isContainerRunning(OPEN_CONTAINER)) {
    startContainer(OPEN_CONTAINER);
  }
  if (!isContainerRunning(OPEN_CONTAINER)) {
    throw new Error(`${OPEN_CONTAINER} exited after docker start`);
  }
  checkedBrokerState("open broker restoration startup");
  return requireOpenOnly("open broker restoration");
}

function runSelectedCapabilityTests(names, label) {
  const selected = names.length;
  const intentionallyFiltered =
    CAPABILITY_OPEN_TEST_NAMES.length + CAPABILITY_SECURE_TEST_NAMES.length - selected;
  const run = runNodeTest(
    "tests/broker-capability.test.mjs",
    exactTestNamePattern(names),
  );
  try {
    const detail = assertSelectedNodeTestRun(run, {
      selected,
      intentionallyFiltered,
      label,
    });
    record(label, true, detail);
  } catch (error) {
    const detail = `${error instanceof Error ? error.message : String(error)}\n${tail(run.output)}`;
    record(label, false, detail);
    throw error;
  }
}

async function main() {
  let executionError = null;
  try {
    // Step 0 — callers provide open running + secure stopped. This is checked
    // before the live baseline is captured; no secure pre-start is required.
    const openStatus = await requireOpenOnly("D0 gate preflight");
    record(
      "preflight broker state is open-only",
      true,
      `${OPEN_CONTAINER} HTTP-ready status ${openStatus}; ${SECURE_CONTAINER} stopped`,
    );
    baseline = await fetchTopicNames(ADMIN);
    console.log(`INFO  baseline topic list recorded (${baseline.size} topic(s) on the broker before this run)`);

    // Step 1 — select only the four open tests. Node omits tests filtered by
    // name-pattern from TAP totals, so the gate requires four selected passes
    // and zero selected skips, then reports the other two as intentionally
    // filtered by the exact pattern.
    runSelectedCapabilityTests(
      CAPABILITY_OPEN_TEST_NAMES,
      "broker capability open selection",
    );

    // Step 2 — stop open before starting secure. There is no point at which
    // both containers are allowed to report Running=true.
    const secureStatus = await switchToSecureOnly();
    record(
      "switch to secure-only broker",
      true,
      `${SECURE_CONTAINER} HTTP-ready status ${secureStatus}; ${OPEN_CONTAINER} stopped`,
    );
    runSelectedCapabilityTests(
      CAPABILITY_SECURE_TEST_NAMES,
      "broker capability secure-auth selection",
    );

    // Step 3 — secure must be confirmed stopped and open HTTP-ready before
    // simulator/cargo/DLQ work begins.
    const restoredStatus = await switchToOpenOnly();
    record(
      "restore open-only broker before cargo",
      true,
      `${OPEN_CONTAINER} HTTP-ready status ${restoredStatus}; ${SECURE_CONTAINER} stopped`,
    );

    // Step 4 — prove every run-scoped fixture topic is absent immediately
    // before the simulator can write. A collision aborts before any fixture
    // write and leaves the pre-existing resource outside this run's cleanup.
    try {
      const beforeFixtures = await fetchTopicNames(ADMIN);
      assertFixtureTopicsAbsent(beforeFixtures, FIXTURE_TOPICS);
      fixtureWriteAuthorized = true;
      record(
        "fixture topics are absent before simulator write",
        true,
        `${FIXTURE_PREFIX} (${FIXTURE_TOPICS.length} run-scoped topics)`,
      );
    } catch (err) {
      record(
        "fixture topics are absent before simulator write",
        false,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }

    // Step 5 — seed fixtures.
    try {
      const r = runSimulator();
      if (r.status !== 0 || r.error) {
        const detail = r.error ? String(r.error) : tail(`${r.stdout ?? ""}\n${r.stderr ?? ""}`);
        throw new Error(`cargo run --features broker-sim --bin broker_sim -- ${BROKER_URL} exited ${r.status}\n${detail}`);
      }
      const afterSeed = await fetchTopicNames(ADMIN);
      const account = reconcileFixtureTopics({
        baseline,
        observed: afterSeed,
        expected: FIXTURE_TOPICS,
      });
      ownedFixtureTopics = account.owned;
      if (account.collisions.length > 0 || account.missing.length > 0) {
        const problems = [];
        if (account.collisions.length > 0) {
          problems.push(`collisions: ${account.collisions.join(", ")}`);
        }
        if (account.missing.length > 0) {
          problems.push(`partial creation, missing: ${account.missing.join(", ")}`);
        }
        throw new Error(`fixture creation accounting failed; ${problems.join("; ")}`);
      }
      record("seed fixtures via broker_sim", true, `${FIXTURE_PREFIX} (${ownedFixtureTopics.length} topics owned by this run)`);
    } catch (err) {
      record("seed fixtures via broker_sim", false, err.message);
      throw err;
    }

    // Step 6 — DLQ properties suite, zero skips required.
    try {
      const r = runNodeTest("tests/broker-dlq-properties.test.mjs", undefined, {
        [BROKER_SIM_FIXTURE_PREFIX_ENV]: FIXTURE_PREFIX,
        BROKER_ADMIN_URL: ADMIN,
      });
      if (r.skipped > 0) {
        throw new Error(
          `${r.skipped} test(s) skipped — the run-scoped fixtures were not seeded (cargo run --features broker-sim --bin broker_sim must ` +
          "populate all run-scoped fixture topics before this suite runs); a skip counts as Not run " +
          "and never satisfies this gate"
        );
      }
      if (r.exitCode !== 0 || r.fail !== 0 || !(r.pass > 0)) {
        throw new Error(`exit=${r.exitCode} pass=${r.pass} fail=${r.fail}\n${tail(r.output)}`);
      }
      record("broker-dlq-properties.test.mjs passes with zero skipped", true, `${r.pass} passed, 0 skipped`);
    } catch (err) {
      record("broker-dlq-properties.test.mjs passes with zero skipped", false, err.message);
      throw err;
    }
  } catch (error) {
    executionError = error;
    record(
      "D0 gate execution",
      false,
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    let openRecovered = false;
    try {
      const finalStatus = await switchToOpenOnly();
      openRecovered = true;
      record(
        "final broker state is open-only",
        true,
        `${OPEN_CONTAINER} HTTP-ready status ${finalStatus}; ${SECURE_CONTAINER} stopped`,
      );
    } catch (error) {
      record(
        "restore final broker state to open-only",
        false,
        error instanceof Error ? error.message : String(error),
      );
    }

    if (baseline !== null && openRecovered) {
      if (fixtureWriteAuthorized) {
        try {
          const beforeCleanup = await fetchTopicNames(ADMIN);
          const account = reconcileFixtureTopics({
            baseline,
            observed: beforeCleanup,
            expected: FIXTURE_TOPICS,
          });
          ownedFixtureTopics = account.owned;
          if (account.collisions.length > 0) {
            record(
              "fixture ownership accounting",
              false,
              `pre-existing topics appeared after the write preflight: ${account.collisions.join(", ")}`,
            );
          }
          if (account.missing.length > 0) {
            record(
              "fixture ownership accounting",
              false,
              `partial creation or unexpected disappearance: ${account.missing.join(", ")}`,
            );
          }
        } catch (error) {
          record(
            "fixture ownership accounting",
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
      }

      const subscriptionByTopic = new Map([
        [FIXTURES.topicNames[0], FIXTURES.sourceSubscription],
        [FIXTURES.topicNames[1], FIXTURES.dlqSubscription],
        [FIXTURES.topicNames[2], FIXTURES.backlogSubscription],
      ]);
      for (const name of ownedFixtureTopics) {
        const subscription = subscriptionByTopic.get(name);
        if (subscription) {
          try {
            await safeDeleteSubscription(ADMIN, name, subscription);
          } catch (error) {
            record(
              `delete ${name}/${subscription} subscription`,
              false,
              error instanceof Error ? error.message : String(error),
            );
          }
        }
        try {
          await safeDeleteTopic(ADMIN, name);
        } catch (error) {
          record(
            `delete ${name}`,
            false,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
      console.log(`INFO  attempted cleanup for this run's owned fixture topics (${ownedFixtureTopics.join(", ") || "none"})`);

      try {
        const after = await fetchTopicNames(ADMIN);
        const added = [...after].filter((topic) => !baseline.has(topic));
        const missing = [...baseline].filter((topic) => !after.has(topic));
        if (added.length || missing.length) {
          const parts = [];
          if (added.length) parts.push(`added: ${added.join(", ")}`);
          if (missing.length) parts.push(`missing: ${missing.join(", ")}`);
          record("no run-scoped fixture residue (topic list matches baseline)", false, parts.join("; "));
        } else {
          record(
            "no run-scoped fixture residue (topic list matches baseline)",
            true,
            "topic list matches the pre-run baseline exactly",
          );
        }
      } catch (error) {
        record(
          "no run-scoped fixture residue (topic list matches baseline)",
          false,
          error instanceof Error ? error.message : String(error),
        );
      }
    } else if (baseline !== null) {
      record(
        "fixture cleanup and residue verification",
        false,
        "open broker could not be restored; cleanup was not attempted against an unavailable endpoint",
      );
    }
  }

  assertNoRecordedGateFailures(results);
  if (executionError) throw executionError;
}

let executionError = null;
let lockReleaseError = null;
let gateLock = null;
try {
  gateLock = acquireExclusiveLock(LOCK_PATH);
  await main();
} catch (err) {
  executionError = err;
} finally {
  if (gateLock !== null) {
    try {
      releaseExclusiveLock(gateLock);
    } catch (err) {
      lockReleaseError = err;
    }
  }
}

if (executionError !== null || lockReleaseError !== null) {
  const reasons = [executionError, lockReleaseError]
    .filter(Boolean)
    .map((error) => (error instanceof Error ? error.message : String(error)));
  console.error(`\nbroker:gate FAILED — D0 / Stage 0: ${reasons.join("; ")}`);
  console.error("\nSummary:");
  for (const r of results) {
    console.error(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name}`);
  }
  process.exit(1);
}

console.log("\nbroker:gate PASSED — D0 / Stage 0");
process.exit(0);
