import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateInvestigationRequest,
  selectInvestigationTargets,
  aggregateInvestigationStatus,
  FileInvestigationStateStore,
  DEFAULT_INVESTIGATION_BUDGETS,
} from "../packages/mcp/dist/log-investigation-contract.js";
import { SLS_TARGETS as INITIAL_SLS_TARGETS } from "./sls-targets-fixture.mjs";

const base = {
  question: "why did free spin verification fail",
  scope: "auto",
  timeRange: { from: "2026-07-01T00:00:00Z", to: "2026-07-01T01:00:00Z", timezone: "UTC" },
  clues: { traceIds: ["trace-1"] },
};

test("validates investigation questions, time range, clues, scope and defaults", () => {
  assert.throws(() => validateInvestigationRequest({ ...base, question: "" }), /question/i);
  assert.throws(() => validateInvestigationRequest({ ...base, clues: {} }), /clue/i);
  assert.throws(() => validateInvestigationRequest({ ...base, scope: "targets", targetIds: [] }), /target/i);
  assert.equal(validateInvestigationRequest(base).budgets.maxTargets, DEFAULT_INVESTIGATION_BUDGETS.maxTargets);
  assert.equal(selectInvestigationTargets(validateInvestigationRequest({ ...base, scope: "all" }), INITIAL_SLS_TARGETS).some((target) => target.environment === "prod"), true);
  assert.equal(selectInvestigationTargets(validateInvestigationRequest({ ...base, scope: "auto", slsUrls: ["https://sls.console.alibabacloud.com/lognext/project/platform-prod-aliyun-logs/logsearch/platform-fpms-prod?slsRegion=ap-southeast-1"] }), INITIAL_SLS_TARGETS)[0].targetId, "fpms-prod");
  assert.equal(aggregateInvestigationStatus(["success", "timeout"]), "partial");
  assert.equal(aggregateInvestigationStatus(["no_match", "no_match"]), "no_match");
});

test("file continuation state is hashed, bounded and does not echo raw rows", () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-investigation-state-"));
  const store = new FileInvestigationStateStore(root, { ttlMs: 60_000, maxBytes: 1024 * 1024 });
  const state = {
    version: 1,
    request: validateInvestigationRequest(base),
    targets: [{ target: INITIAL_SLS_TARGETS[0], rows: [{ secret: "raw-row" }], completedStepIds: [], pendingStepIds: ["step-1"], attempts: 1, truncated: false, warnings: [] }],
    knowledgeEvidenceIds: [],
    startedAt: new Date().toISOString(),
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const continuation = store.create(state);
  assert.equal(continuation.pendingStepIds[0], "step-1");
  assert.equal(JSON.stringify(continuation).includes("raw-row"), false);
  const loaded = store.load(continuation);
  assert.equal(loaded.targets[0].rows[0].secret, "raw-row");
  const file = join(root, readdirSync(root)[0]);
  const raw = readFileSync(file, "utf8");
  writeFileSync(file, raw.replace("raw-row", "tampered"));
  assert.throws(() => store.load(continuation), /hash|integrity/i);
});

// UAT 1.16.0: unix-second times came back INTERNAL. They are accepted (seconds or milliseconds, as ISO after
// validation); anything else unreadable is INVALID_ARGS naming the expected form.
test("time range accepts unix seconds/milliseconds and rejects junk as INVALID_ARGS", () => {
  const seconds = validateInvestigationRequest({ ...base, timeRange: { from: "1782864000", to: 1782867600, timezone: "UTC" } });
  assert.deepEqual(seconds.timeRange, { from: "2026-07-01T00:00:00.000Z", to: "2026-07-01T01:00:00.000Z", timezone: "UTC" });
  const millis = validateInvestigationRequest({ ...base, timeRange: { from: "1782864000000", to: "1782867600000", timezone: "UTC" } });
  assert.equal(millis.timeRange.from, "2026-07-01T00:00:00.000Z");
  assert.equal(validateInvestigationRequest(base).timeRange.from, base.timeRange.from);
  assert.throws(() => validateInvestigationRequest({ ...base, timeRange: { from: "yesterday", to: "now", timezone: "UTC" } }), (error) => error.code === "INVALID_ARGS" && /ISO-8601/.test(error.message));
  assert.throws(() => validateInvestigationRequest({ ...base, question: "" }), (error) => error.code === "INVALID_ARGS");
});
