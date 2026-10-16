import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { foldTopics, paginate } from "@penguin/broker-core";
import { buildBenchmarkReport } from "../scripts/broker-phase-e-benchmark.mjs";

// This is a deterministic local algorithm budget, not a live Pulsar
// throughput claim. Network latency, broker load, and real Admin REST payload
// size belong to the blocked external performance gate in Phase A.
test("synthetic broker list operations stay bounded at 10k topics", () => {
  const allTopics = [];
  const partitionedTopics = [];
  for (let index = 0; index < 10_000; index += 1) {
    const name = `persistent://public/default/topic-${String(index).padStart(5, "0")}`;
    if (index % 4 === 0) {
      partitionedTopics.push(name);
      allTopics.push(`${name}-partition-0`, `${name}-partition-1`, `${name}-partition-2`);
    } else {
      allTopics.push(name);
    }
  }

  const started = performance.now();
  const folded = foldTopics(allTopics, partitionedTopics);
  const page = paginate(
    folded,
    { search: "topic-", sortBy: "fullName", sortDir: "asc", offset: 5_000, limit: 100 },
    (topic) => topic.fullName,
    (topic) => topic.fullName,
  );
  const elapsedMs = performance.now() - started;

  assert.equal(folded.length, 10_000);
  assert.equal(page.total, 10_000);
  assert.equal(page.items.length, 100);
  assert.ok(elapsedMs < 2_000, `local 10k topic fold/page took ${elapsedMs.toFixed(1)}ms`);
});

test("the algorithm benchmark is explicitly fixture trend evidence", () => {
  const report = buildBenchmarkReport({ logicalTopics: 10, partitionCount: 4, iterations: 1, warmup: 0 });
  assert.equal(report.environment, "fixture");
  assert.equal(report.claimClass, "trend");
  assert.match(report.limitations.join("\n"), /cannot prove native|reference performance/i);
});
