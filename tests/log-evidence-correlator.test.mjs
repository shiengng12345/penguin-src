import { test } from "node:test";
import assert from "node:assert/strict";
import { correlateInvestigationEvidence } from "../packages/mcp/dist/log-evidence-correlator.js";
import { SLS_TARGETS as INITIAL_SLS_TARGETS } from "./sls-targets-fixture.mjs";

const target = INITIAL_SLS_TARGETS.find((item) => item.targetId === "fpms-uat");
const raw = { _time_: "2026-07-01T08:00:00+08:00", trace_id: "trace-1", span_id: "span-1", msg: "Turnstile rejected", content: null };

test("normalizes SLS rows with target provenance and keeps gaps/no-overclaim explicit", async () => {
  const result = {
    status: "success", sessionId: "s1", request: { question: "why", timeRange: {}, clues: {} },
    targets: [{ target, queryStatus: "success", startedAt: "", completedAt: "", completedStepIds: [], pendingStepIds: [], attempts: 1, rows: [raw, raw], truncated: false, warnings: [] }], warnings: [],
  };
  const packet = await correlateInvestigationEvidence(result);
  assert.equal(packet.targetPackets[0].slsFacts[0].provenance.targetId, "fpms-uat");
  assert.equal(packet.targetPackets[0].slsFacts[0].provenance.timezone, "Asia/Kuala_Lumpur");
  assert.equal(packet.targetPackets[0].slsFacts[0].traceId, raw.trace_id);
  assert.equal(packet.targetPackets[0].observations.length, 1);
  assert.ok(packet.targetPackets[0].slsFacts.every((fact) => fact.evidenceIds.length > 0));
  assert.ok(packet.targetPackets[0].evidence.every((item) => item.source === "sls"));
  assert.ok(!packet.targetPackets[0].slsFacts.some((fact) => /backend did not receive/i.test(fact.statement)));
});

test("empty successful target is no_match evidence, not proof of absence", async () => {
  const result = { status: "no_match", sessionId: "s2", request: { question: "x" }, targets: [{ target, queryStatus: "no_match", startedAt: "", completedAt: "", completedStepIds: [], pendingStepIds: [], attempts: 1, rows: [], truncated: false, warnings: [] }], warnings: [] };
  const packet = await correlateInvestigationEvidence(result);
  assert.ok(packet.gaps.some((gap) => gap.code === "no_matching_rows"));
  assert.ok(!packet.slsFacts.some((fact) => /did not happen|never received/i.test(fact.statement)));
});

test("rows never assert a code revision: the packet says the deployed code is unknown", async () => {
  const result = {
    status: "success", sessionId: "s3", request: { question: "which revision", timeRange: {}, clues: {} },
    targets: [{ target, queryStatus: "success", startedAt: "", completedAt: "", completedStepIds: [], pendingStepIds: [], attempts: 1, rows: [raw], truncated: false, warnings: [] }], warnings: [],
  };
  const packet = await correlateInvestigationEvidence(result);
  assert.deepEqual(packet.targetPackets[0].gaps.map((gap) => gap.code), ["trust_unavailable"]);
  assert.deepEqual(Object.keys(packet.targetPackets[0]).sort(), ["evidence", "gaps", "inferences", "observations", "question", "result", "slsFacts", "target", "topicHash"]);
});
