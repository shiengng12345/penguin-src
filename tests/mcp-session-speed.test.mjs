// Session-speed replay benchmark (docs/upgrade/ai-session-speed-plan-2026-12-01.md): the real MCP server against a
// fake Penguin app, no model, no network. Every scenario step must still answer as recorded, and every plan target
// must match baseline.json: a target missed today is an expected failure there. When a phase makes one pass, this
// test fails until its `expectedFailure` is flipped to false (re-run run.mjs --write to refresh the numbers).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runBenchmark } from "../packages/mcp/bench/session-speed/harness.mjs";
import { SCENARIOS } from "../packages/mcp/bench/session-speed/scenarios.mjs";
import { evaluate } from "../packages/mcp/bench/session-speed/run.mjs";

const baseline = JSON.parse(readFileSync(new URL("../packages/mcp/bench/session-speed/baseline.json", import.meta.url), "utf8"));
const result = await runBenchmark({ iterations: 20, scenarios: SCENARIOS });
const targets = evaluate(result);

test("the 12 scenarios run, and every step answers as it does today", () => {
  assert.equal(result.scenarios.length, 12);
  assert.deepEqual(result.scenarios.flatMap((s) => s.unexpected), []);
});

test("every plan target matches baseline.json (misses today are expected failures)", () => {
  assert.deepEqual(Object.keys(targets).sort(), Object.keys(baseline.targets).sort(), "targets and baseline.json list the same ids");
  const flipped = Object.entries(targets).filter(([id, t]) => t.pass === baseline.targets[id].expectedFailure);
  assert.deepEqual(flipped.map(([id, t]) => `${id}: ${t.pass ? "now passes — set expectedFailure false" : "now fails — a regression"}`), []);
});

test("the surface numbers are measured, and the scenario call counts match the baseline", () => {
  assert.ok(result.surface.tools > 0 && result.surface.toolsListBytes > 0 && result.surface.instructionsBytes > 0);
  for (const s of result.scenarios) {
    const before = baseline.scenarios.find((b) => b.id === s.summary.id);
    assert.deepEqual([s.summary.callsToday, s.summary.naiveCalls, s.summary.deadEnds], [before.callsToday, before.naiveCalls, before.deadEnds], s.summary.id);
  }
});
