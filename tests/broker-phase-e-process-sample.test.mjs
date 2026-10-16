import assert from "node:assert/strict";
import test from "node:test";
import {
  assertControlledExit,
  evaluateLongRunSamples,
  readLinuxProcessTable,
  readMacProcessTable,
  parseSampleCliArgs,
  sampleProcessTree,
  summarizeProcessSamples,
} from "../scripts/broker-phase-e-process-sample.mjs";

const MiB = 1024 * 1024;

const rowsAt = (rootCpuTimeMs) => [
  { pid: 100, ppid: 1, rssBytes: MiB, cpuTimeMs: rootCpuTimeMs },
  { pid: 101, ppid: 100, rssBytes: 2 * MiB, cpuTimeMs: rootCpuTimeMs + 50 },
  { pid: 102, ppid: 101, rssBytes: 3 * MiB, cpuTimeMs: rootCpuTimeMs + 100 },
  { pid: 999, ppid: 1, rssBytes: 99 * MiB, cpuTimeMs: 999 },
];

test("aggregates the owned process tree and ignores unrelated processes", () => {
  const sample = sampleProcessTree(100, {
    platform: "darwin",
    readProcess: () => rowsAt(100),
    now: () => 1_000,
  });

  assert.equal(sample.status, "pass");
  assert.deepEqual(sample.pids, [100, 101, 102]);
  assert.equal(sample.processCount, 3);
  assert.equal(sample.rssBytes, 6 * MiB);
  assert.equal(sample.rssMiB, 6);
  assert.equal(sample.cpuTimeMs, 450);
  assert.equal(sample.timestampMs, 1_000);
});

test("counts malformed process rows without fabricating a sample", () => {
  const sample = sampleProcessTree(100, {
    platform: "linux",
    readProcess: () => [...rowsAt(100), { pid: "bad", ppid: 100, rssBytes: MiB }],
    now: () => 1_000,
  });

  assert.equal(sample.status, "pass");
  assert.equal(sample.malformedRows, 1);
  assert.equal(sample.processCount, 3);
});

test("computes CPU percentage from successive CPU-time samples", () => {
  const first = sampleProcessTree(100, {
    platform: "darwin",
    readProcess: () => rowsAt(100),
    now: () => 1_000,
  });
  const second = sampleProcessTree(100, {
    platform: "darwin",
    readProcess: () => rowsAt(150),
    now: () => 2_000,
    previous: first,
  });

  assert.equal(second.cpuTimeMs, 600);
  assert.equal(second.cpuPercent, 15);
});

test("summarizes memory, CPU and process-tree leak samples", () => {
  const summary = summarizeProcessSamples([
    { status: "pass", rssMiB: 10, cpuPercent: 0.5, processCount: 1, pids: [100] },
    { status: "pass", rssMiB: 20, cpuPercent: 2.5, processCount: 2, pids: [100, 101] },
    { status: "pass", rssMiB: 15, cpuPercent: 1.5, processCount: 1, pids: [100] },
  ], { expectedProcessCount: 1 });

  assert.deepEqual(summary.rssMiB, { count: 3, mean: 15, max: 20, p95: 19.5, p99: 19.9 });
  assert.deepEqual(summary.cpuPercent, { count: 3, mean: 1.5, max: 2.5, p95: 2.4, p99: 2.48 });
  assert.equal(summary.processTreeLeaks.count, 1);
  assert.deepEqual(summary.processTreeLeaks.pids, [[100, 101]]);
});

test("controlled exit requires all explicitly owned descendants to disappear", () => {
  assert.deepEqual(
    assertControlledExit({ pids: [100, 101] }, { pids: [] }, 500),
    { status: "pass", remainingPids: [], graceMs: 500 },
  );
  assert.throws(
    () => assertControlledExit({ pids: [100, 101] }, { pids: [101] }, 500),
    /owned processes remain.*101/,
  );
  assert.throws(
    () => assertControlledExit({ pids: [100] }, { pids: [] }, -1),
    /graceMs/,
  );
});

test("unsupported Windows sampling is blocked and exit checks require ownership marker", () => {
  let readerCalled = false;
  const blocked = sampleProcessTree(100, {
    platform: "win32",
    readProcess: () => {
      readerCalled = true;
      return rowsAt(100);
    },
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(readerCalled, false);
  assert.throws(
    () => parseSampleCliArgs(["--", "100", "--check-exit"]),
    /--owned-root.*required/,
  );
  assert.deepEqual(parseSampleCliArgs(["--", "100", "--owned-root", "100"]), {
    pid: 100,
    ownedRoot: 100,
    checkExit: false,
    graceMs: 500,
  });
  assert.deepEqual(parseSampleCliArgs(["100", "--owned-root", "100", "--check-exit", "--grace-ms", "25"]), {
    pid: 100,
    ownedRoot: 100,
    checkExit: true,
    graceMs: 25,
  });
});

test("parses explicit macOS ps and Linux proc readers without process mutation", () => {
  assert.deepEqual(
    readMacProcessTable({
      exec: () => " 100 1 2048 1.5\n101 100 4096 2.5\nmalformed\n",
    }),
    [
      { pid: 100, ppid: 1, rssBytes: 2 * 1024 * 1024, cpuPercent: 1.5 },
      { pid: 101, ppid: 100, rssBytes: 4 * 1024 * 1024, cpuPercent: 2.5 },
      null,
    ],
  );

  assert.deepEqual(
    readMacProcessTable({
      exec: () => "100 1 2048 1.5 01:02:03.50\n",
    }),
    [{ pid: 100, ppid: 1, rssBytes: 2 * 1024 * 1024, cpuPercent: 1.5, cpuTimeMs: 3_723_500 }],
  );

  const files = new Map([
    ["/proc/100/stat", "100 (penguin worker) S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23"],
  ]);
  assert.deepEqual(
    readLinuxProcessTable({
      procRoot: "/proc",
      readDir: () => ["100", "self", "not-a-pid"],
      readFile: (path) => files.get(path),
      pageSize: 4096,
      clockTicks: 100,
    }),
    [{ pid: 100, ppid: 1, rssBytes: 21 * 4096, cpuTimeMs: 230 }],
  );
});

test("long-run evaluation requires the frozen duration and no process-tree leaks", () => {
  const hours = 8 * 60 * 60 * 1000;
  const samples = [
    { status: "pass", timestampMs: 0, rssMiB: 100, cpuPercent: 0.5, processCount: 1, pids: [100] },
    { status: "pass", timestampMs: hours, rssMiB: 105, cpuPercent: 0.5, processCount: 1, pids: [100] },
  ];
  assert.deepEqual(evaluateLongRunSamples(samples), {
    status: "pass",
    durationHours: 8,
    sampleCount: 2,
    processTreeLeaks: 0,
  });
  assert.equal(evaluateLongRunSamples(samples.slice(0, 1)).status, "blocked");
  assert.equal(
    evaluateLongRunSamples([
      ...samples,
      { status: "pass", timestampMs: hours + 1, rssMiB: 105, cpuPercent: 0.5, processCount: 2, pids: [100, 101] },
    ]).status,
    "fail",
  );
});
