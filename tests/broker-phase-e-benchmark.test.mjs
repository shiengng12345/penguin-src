import assert from "node:assert/strict";
import test from "node:test";
import { foldTopics } from "@penguin/broker-core";
import {
  buildBenchmarkReport,
  createTopicWorkload,
  parseCliArgs,
  runAlgorithmBenchmark,
} from "../scripts/broker-phase-e-benchmark.mjs";

test("creates deterministic 1,000-topic workloads for each partition scale", () => {
  for (const partitionCount of [4, 32, 256]) {
    const workload = createTopicWorkload({ logicalTopics: 1_000, partitionCount });
    assert.equal(workload.logicalTopics, 1_000);
    assert.equal(workload.partitionCount, partitionCount);
    assert.equal(workload.partitionedTopics.length, 1_000);
    assert.equal(workload.allTopics.length, 1_000 * partitionCount);
    assert.equal(foldTopics(workload.allTopics, workload.partitionedTopics).length, 1_000);
    assert.equal(
      workload.partitionedTopics[0],
      "persistent://public/default/topic-00000",
    );
    assert.equal(
      workload.allTopics.at(-1),
      `persistent://public/default/topic-00999-partition-${partitionCount - 1}`,
    );
  }
});

test("excludes warmup iterations and reports sorted percentile summaries", () => {
  const timestamps = [0, 1, 11, 13, 26, 30, 45, 50];
  const benchmark = runAlgorithmBenchmark({
    logicalTopics: 3,
    partitionCount: 4,
    warmup: 1,
    iterations: 3,
    clock: () => timestamps.shift(),
  });

  assert.deepEqual(benchmark.samples, [2, 4, 5]);
  assert.deepEqual(benchmark.summary, {
    count: 3,
    min: 2,
    max: 5,
    mean: 3.666666666667,
    p50: 4,
    p95: 4.9,
    p99: 4.98,
  });
  assert.equal(benchmark.foldedCount, 3);
  assert.equal(benchmark.pageCount, 3);
});

test("rejects invalid benchmark options and invalid clock measurements", () => {
  assert.throws(() => createTopicWorkload({ logicalTopics: 0, partitionCount: 4 }), /logicalTopics/);
  assert.throws(() => createTopicWorkload({ logicalTopics: 1, partitionCount: 0 }), /partitionCount/);
  assert.throws(
    () => runAlgorithmBenchmark({ iterations: 0, warmup: 0 }),
    /iterations/,
  );
  assert.throws(
    () =>
      runAlgorithmBenchmark({
        iterations: 1,
        warmup: 0,
        clock: (() => {
          const values = [10, 9];
          return () => values.shift();
        })(),
      }),
    /finite and non-negative/,
  );
});

test("builds a fixture trend report with explicit non-promotion limitations", () => {
  const report = buildBenchmarkReport({ logicalTopics: 5, partitionCount: 32, iterations: 2, warmup: 1 });
  assert.equal(report.schemaVersion, "phase-e-v1");
  assert.equal(report.phase, "E");
  assert.equal(report.stage, "E1");
  assert.equal(report.environment, "fixture");
  assert.equal(report.claimClass, "trend");
  assert.equal(report.status, "pass");
  assert.equal(report.result.benchmark.input.logicalTopics, 5);
  assert.match(report.limitations.join("\n"), /cannot prove native|reference performance/i);
});

test("accepts the pnpm argument separator before benchmark flags", () => {
  assert.deepEqual(parseCliArgs(["--", "--output", "results/report.json"]), {
    output: "results/report.json",
    command: "pnpm broker:phase-e:benchmark -- --output results/report.json",
  });
});
