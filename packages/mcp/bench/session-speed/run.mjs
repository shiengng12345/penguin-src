#!/usr/bin/env node
// Prints the session-speed baseline; `--write` also stores it as baseline.json beside this file.
//   node packages/mcp/bench/session-speed/run.mjs [--iterations 200] [--write]
import { writeFileSync } from "node:fs";
import { runBenchmark } from "./harness.mjs";
import { SCENARIOS, SURFACE_TARGETS } from "./scenarios.mjs";

export function evaluate(result) {
  const targets = {};
  for (const t of SURFACE_TARGETS) targets[`surface/${t.id}`] = { phase: t.phase, desc: t.desc, pass: Boolean(t.check(result)) };
  for (const s of result.scenarios) for (const t of s.targets) targets[`${s.summary.id}/${t.id}`] = { phase: t.phase, desc: t.desc, pass: t.pass };
  return targets;
}

/** What baseline.json keeps: the numbers, and every target's today outcome (a miss is an expected failure). */
export function toBaseline(result, targets, iterations) {
  return {
    measuredOn: new Date().toISOString().slice(0, 10),
    node: process.version,
    iterations,
    surface: result.surface,
    connection: result.connection,
    latency: result.latency,
    scenarios: result.scenarios.map((s) => ({ ...s.summary, naiveSteps: s.paths.naive.steps, shortestSteps: s.paths.shortest?.steps ?? null })),
    targets: Object.fromEntries(Object.entries(targets).map(([id, t]) => [id, { phase: t.phase, desc: t.desc, expectedFailure: !t.pass }])),
  };
}

const KB = (n) => `${(n / 1024).toFixed(1)} KB`;

function print(result, targets) {
  const s = result.surface;
  console.log("\n(a) First-turn tool surface");
  console.table({
    tools: s.tools, "tools/list": KB(s.toolsListBytes), instructions: `${s.instructionsBytes} B`, descriptions: KB(s.descriptionsBytes), schemas: KB(s.schemasBytes), annotations: KB(s.annotationsBytes),
    "permission footer": `${s.footerTools} tools, ${KB(s.footerBytes)}`, "reason field": `${s.reasonTools} tools, ${KB(s.reasonBytes)}`, "7 legacy log tools": `${s.legacyLogTools} tools, ${KB(s.legacyLogBytes)}`,
    "initialize ms": s.initializeMs, "tools/list ms": s.toolsListMs,
  });
  console.log("(b) Local latency (ms) against the fake app");
  console.table(result.latency);
  console.log("bridge connection (ms):", JSON.stringify(result.connection));
  console.log("\n(c) Scenarios");
  console.table(result.scenarios.map(({ summary: x }) => ({ id: x.id, works: x.works, callsToday: x.callsToday ?? "—", naiveCalls: x.naiveCalls, deadEnds: x.deadEnds, resultKB: +(x.resultBytes / 1024).toFixed(1), ms: x.ms, bridge: x.bridgeCalls, waitS: x.waitS })));
  console.log("Targets (false = expected failure today)");
  console.table(Object.fromEntries(Object.entries(targets).map(([k, t]) => [k, { phase: t.phase, pass: t.pass }])));
  const unexpected = result.scenarios.flatMap((x) => x.unexpected);
  if (unexpected.length) console.log("UNEXPECTED answers:\n" + unexpected.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const at = process.argv.indexOf("--iterations");
  const iterations = at > 0 ? Number(process.argv[at + 1]) : 200;
  const result = await runBenchmark({ iterations, scenarios: SCENARIOS });
  const targets = evaluate(result);
  print(result, targets);
  if (process.argv.includes("--write")) {
    writeFileSync(new URL("./baseline.json", import.meta.url), `${JSON.stringify(toBaseline(result, targets, iterations), null, 2)}\n`);
    console.log("wrote baseline.json");
  }
}
