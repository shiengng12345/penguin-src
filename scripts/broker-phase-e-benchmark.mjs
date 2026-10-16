import { performance } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { foldTopics, paginate } from "@penguin/broker-core";
import {
  summarizeSamples,
  validateEvidenceRecord,
} from "./broker-phase-e-contract.mjs";

const DEFAULT_LOGICAL_TOPICS = 1_000;
const DEFAULT_PARTITION_COUNT = 4;
const DEFAULT_WARMUP = 5;
const DEFAULT_ITERATIONS = 20;
const DEFAULT_PAGE_LIMIT = 100;

function requirePositiveInteger(value, name, { allowZero = false } = {}) {
  if (!Number.isInteger(value) || (allowZero ? value < 0 : value <= 0)) {
    throw new TypeError(`${name} must be ${allowZero ? "a non-negative" : "a positive"} integer`);
  }
  return value;
}

export function createTopicWorkload({
  logicalTopics = DEFAULT_LOGICAL_TOPICS,
  partitionCount = DEFAULT_PARTITION_COUNT,
} = {}) {
  requirePositiveInteger(logicalTopics, "logicalTopics");
  requirePositiveInteger(partitionCount, "partitionCount");

  const partitionedTopics = [];
  const allTopics = [];
  for (let topicIndex = 0; topicIndex < logicalTopics; topicIndex += 1) {
    const parent = `persistent://public/default/topic-${String(topicIndex).padStart(5, "0")}`;
    partitionedTopics.push(parent);
    for (let partitionIndex = 0; partitionIndex < partitionCount; partitionIndex += 1) {
      allTopics.push(`${parent}-partition-${partitionIndex}`);
    }
  }

  return { logicalTopics, partitionCount, allTopics, partitionedTopics };
}

function runListOperation(workload) {
  const folded = foldTopics(workload.allTopics, workload.partitionedTopics);
  const page = paginate(
    folded,
    {
      search: "topic-",
      sortBy: "fullName",
      sortDir: "asc",
      offset: 0,
      limit: DEFAULT_PAGE_LIMIT,
    },
    (topic) => topic.fullName,
    (topic) => topic.fullName,
  );
  return { foldedCount: folded.length, pageCount: page.items.length };
}

function timedOperation(workload, clock) {
  const started = clock();
  const result = runListOperation(workload);
  const elapsedMs = clock() - started;
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    throw new RangeError("benchmark clock measurements must be finite and non-negative");
  }
  return { elapsedMs, result };
}

export function runAlgorithmBenchmark({
  iterations = DEFAULT_ITERATIONS,
  warmup = DEFAULT_WARMUP,
  logicalTopics = DEFAULT_LOGICAL_TOPICS,
  partitionCount = DEFAULT_PARTITION_COUNT,
  clock = () => performance.now(),
} = {}) {
  requirePositiveInteger(iterations, "iterations");
  requirePositiveInteger(warmup, "warmup", { allowZero: true });
  if (typeof clock !== "function") throw new TypeError("clock must be a function");

  const workload = createTopicWorkload({ logicalTopics, partitionCount });
  for (let index = 0; index < warmup; index += 1) timedOperation(workload, clock);

  const samples = [];
  let finalResult;
  for (let index = 0; index < iterations; index += 1) {
    const measured = timedOperation(workload, clock);
    samples.push(measured.elapsedMs);
    finalResult = measured.result;
  }

  return {
    input: {
      logicalTopics,
      partitionCount,
      warmup,
      iterations,
      pageLimit: DEFAULT_PAGE_LIMIT,
    },
    samples,
    summary: summarizeSamples(samples),
    foldedCount: finalResult.foldedCount,
    pageCount: finalResult.pageCount,
  };
}

export function buildBenchmarkReport(options = {}) {
  const benchmark = runAlgorithmBenchmark(options);
  return validateEvidenceRecord({
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage: "E1",
    environment: "fixture",
    claimClass: "trend",
    status: "pass",
    command: options.command ?? "pnpm broker:phase-e:benchmark -- --output <path>",
    result: {
      benchmark,
      measurement: "foldTopics + paginate only; no network or broker I/O",
    },
    limitations: [
      "Fixture algorithm timing cannot prove native macOS WebView/process performance or §15.7 reference budgets.",
      "This report does not measure Pulsar Admin REST latency, broker load, payload size, or external Pulsar behavior.",
    ],
  });
}

function parseNumberArg(raw, name) {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new TypeError(`${name} must be a finite number`);
  return value;
}

function parseCliArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const [flag, inlineValue] = argument.split("=", 2);
    if (argument === "--") {
      continue;
    } else if (flag === "--output") {
      options.output = inlineValue ?? argv[++index];
    } else if (flag === "--iterations") {
      options.iterations = parseNumberArg(inlineValue ?? argv[++index], "iterations");
    } else if (flag === "--warmup") {
      options.warmup = parseNumberArg(inlineValue ?? argv[++index], "warmup");
    } else if (flag === "--logical-topics") {
      options.logicalTopics = parseNumberArg(inlineValue ?? argv[++index], "logical-topics");
    } else if (flag === "--partition-count") {
      options.partitionCount = parseNumberArg(inlineValue ?? argv[++index], "partition-count");
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (typeof options.output !== "string" || options.output.trim() === "") {
    throw new Error("--output <path> is required");
  }
  options.command = `pnpm broker:phase-e:benchmark -- --output ${options.output}`;
  return options;
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  const report = buildBenchmarkReport(options);
  const outputPath = resolve(options.output);
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${outputPath}\n`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();

export { parseCliArgs };
