import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { percentile, summarizeSamples } from "./broker-phase-e-contract.mjs";

const MIB = 1024 * 1024;
const DEFAULT_LINUX_PAGE_SIZE = 4096;
const DEFAULT_LINUX_CLOCK_TICKS = 100;

function isFiniteNonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function round(value) {
  return Number(value.toFixed(12));
}

function normalizeRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError("readProcess must return an array");
  const valid = [];
  let malformedRows = 0;
  const seen = new Set();
  for (const row of rows) {
    const hasCpuTime = isFiniteNonNegative(row?.cpuTimeMs);
    const hasCpuPercent = isFiniteNonNegative(row?.cpuPercent);
    if (
      !row ||
      !Number.isInteger(row.pid) ||
      row.pid <= 0 ||
      !Number.isInteger(row.ppid) ||
      row.ppid < 0 ||
      !isFiniteNonNegative(row.rssBytes) ||
      (!hasCpuTime && !hasCpuPercent) ||
      seen.has(row.pid)
    ) {
      malformedRows += 1;
      continue;
    }
    seen.add(row.pid);
    valid.push({
      pid: row.pid,
      ppid: row.ppid,
      rssBytes: row.rssBytes,
      ...(hasCpuTime ? { cpuTimeMs: row.cpuTimeMs } : {}),
      ...(hasCpuPercent ? { cpuPercent: row.cpuPercent } : {}),
    });
  }
  return { valid, malformedRows };
}

function ownedRows(rows, rootPid) {
  const byParent = new Map();
  for (const row of rows) {
    const children = byParent.get(row.ppid) ?? [];
    children.push(row);
    byParent.set(row.ppid, children);
  }

  const byPid = new Map(rows.map((row) => [row.pid, row]));
  if (!byPid.has(rootPid)) return [];

  const result = [];
  const visited = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift();
    result.push(byPid.get(pid));
    for (const child of byParent.get(pid) ?? []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      queue.push(child.pid);
    }
  }
  return result.sort((left, right) => left.pid - right.pid);
}

export function readMacProcessTable({ exec = execFileSync } = {}) {
  const output = exec("ps", ["-axo", "pid=,ppid=,rss=,%cpu=,time="], { encoding: "utf8" });
  return String(output)
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const [pid, ppid, rssKb, cpuPercent, cpuTimeRaw] = line.trim().split(/\s+/);
      const numeric = [pid, ppid, rssKb, cpuPercent].map(Number);
      if (!numeric.every(Number.isFinite)) return null;
      const [numericPid, numericPpid, numericRssKb, numericCpuPercent] = numeric;
      const timeParts = String(cpuTimeRaw ?? "").split(":");
      const seconds = timeParts.length === 3
        ? Number(timeParts[0]) * 3600 + Number(timeParts[1]) * 60 + Number(timeParts[2])
        : timeParts.length === 2
          ? Number(timeParts[0]) * 60 + Number(timeParts[1])
          : Number.NaN;
      return {
        pid: numericPid,
        ppid: numericPpid,
        rssBytes: numericRssKb * 1024,
        cpuPercent: numericCpuPercent,
        ...(Number.isFinite(seconds) ? { cpuTimeMs: seconds * 1000 } : {}),
      };
    });
}

function parseLinuxStat(stat) {
  const closingParen = stat.lastIndexOf(")");
  if (closingParen < 0) return null;
  const fields = stat.slice(closingParen + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]);
  const userTicks = Number(fields[11]);
  const systemTicks = Number(fields[12]);
  const rssPages = Number(fields[21]);
  if (![ppid, userTicks, systemTicks, rssPages].every(Number.isFinite)) return null;
  return { ppid, userTicks, systemTicks, rssPages };
}

export function readLinuxProcessTable({
  procRoot = "/proc",
  readDir = readdirSync,
  readFile = readFileSync,
  pageSize = DEFAULT_LINUX_PAGE_SIZE,
  clockTicks = DEFAULT_LINUX_CLOCK_TICKS,
} = {}) {
  if (!isFiniteNonNegative(pageSize) || pageSize === 0) throw new TypeError("pageSize must be positive");
  if (!isFiniteNonNegative(clockTicks) || clockTicks === 0) throw new TypeError("clockTicks must be positive");
  const rows = [];
  for (const entry of readDir(procRoot)) {
    if (!/^\d+$/.test(String(entry))) continue;
    try {
      const parsed = parseLinuxStat(readFile(`${procRoot}/${entry}/stat`, "utf8"));
      if (!parsed) {
        rows.push({ pid: Number(entry), ppid: -1, rssBytes: -1 });
        continue;
      }
      rows.push({
        pid: Number(entry),
        ppid: parsed.ppid,
        rssBytes: parsed.rssPages * pageSize,
        cpuTimeMs: ((parsed.userTicks + parsed.systemTicks) * 1000) / clockTicks,
      });
    } catch {
      // Processes can exit between readdir and stat; the next sample is authoritative.
    }
  }
  return rows;
}

export function createPlatformReader(platform, dependencies = {}) {
  if (platform === "darwin") return () => readMacProcessTable(dependencies);
  if (platform === "linux") return () => readLinuxProcessTable(dependencies);
  return null;
}

export function sampleProcessTree(
  rootPid,
  {
    platform = process.platform,
    readProcess,
    now = () => Date.now(),
    previous,
  } = {},
) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) throw new TypeError("rootPid must be a positive integer");
  if (platform !== "darwin" && platform !== "linux") {
    return { status: "blocked", reason: `unsupported process platform: ${platform}`, rootPid };
  }
  if (typeof now !== "function") throw new TypeError("now must be a function");
  const reader = readProcess ?? createPlatformReader(platform);
  if (typeof reader !== "function") throw new TypeError(`no process reader for platform: ${platform}`);

  let rows;
  try {
    rows = reader(rootPid);
  } catch (error) {
    return { status: "blocked", reason: `process reader failed: ${error.message}`, rootPid };
  }
  const normalized = normalizeRows(rows);
  const tree = ownedRows(normalized.valid, rootPid);
  if (tree.length === 0) {
    return {
      status: "blocked",
      reason: `root process ${rootPid} was not present in the process table`,
      rootPid,
      malformedRows: normalized.malformedRows,
    };
  }

  const timestampMs = now();
  if (!Number.isFinite(timestampMs)) throw new TypeError("now must return a finite timestamp");
  const rssBytes = tree.reduce((total, row) => total + row.rssBytes, 0);
  const cpuTimeRows = tree.filter((row) => Number.isFinite(row.cpuTimeMs));
  const cpuPercentRows = tree.filter((row) => Number.isFinite(row.cpuPercent));
  const cpuTimeMs = cpuTimeRows.length === tree.length
    ? cpuTimeRows.reduce((total, row) => total + row.cpuTimeMs, 0)
    : null;
  let cpuPercent = null;
  if (
    previous &&
    Number.isFinite(previous.timestampMs) &&
    Number.isFinite(previous.cpuTimeMs) &&
    cpuTimeMs !== null &&
    timestampMs > previous.timestampMs
  ) {
    const deltaCpuMs = cpuTimeMs - previous.cpuTimeMs;
    if (deltaCpuMs >= 0) cpuPercent = round((deltaCpuMs / (timestampMs - previous.timestampMs)) * 100);
  } else if (cpuPercentRows.length === tree.length) {
    cpuPercent = round(cpuPercentRows.reduce((total, row) => total + row.cpuPercent, 0));
  }

  return {
    status: "pass",
    platform,
    rootPid,
    timestampMs,
    pids: tree.map((row) => row.pid),
    processCount: tree.length,
    rssBytes,
    rssMiB: round(rssBytes / MIB),
    cpuTimeMs,
    cpuPercent,
    malformedRows: normalized.malformedRows,
  };
}

function metricSummary(values) {
  if (values.length === 0) return null;
  const summary = summarizeSamples(values);
  return {
    count: summary.count,
    mean: summary.mean,
    max: summary.max,
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
  };
}

export function summarizeProcessSamples(samples, { expectedProcessCount = 1 } = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError("samples must contain at least one process sample");
  }
  if (!Number.isInteger(expectedProcessCount) || expectedProcessCount <= 0) {
    throw new TypeError("expectedProcessCount must be a positive integer");
  }
  const passed = samples.filter(
    (sample) => sample?.status === "pass" && isFiniteNonNegative(sample.rssMiB),
  );
  if (passed.length === 0) return { status: "blocked", reason: "no usable process samples" };
  const rssValues = passed.map((sample) => sample.rssMiB);
  const cpuValues = passed
    .map((sample) => sample.cpuPercent)
    .filter((value) => isFiniteNonNegative(value));
  const leaks = passed.filter((sample) => sample.processCount > expectedProcessCount);
  return {
    status: "pass",
    sampleCount: passed.length,
    rssMiB: metricSummary(rssValues),
    cpuPercent: metricSummary(cpuValues),
    processTreeLeaks: {
      count: leaks.length,
      pids: leaks.map((sample) => [...sample.pids]),
    },
  };
}

export function evaluateLongRunSamples(samples, { minimumHours = 8, expectedProcessCount = 1 } = {}) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError("long-run samples must be a non-empty array");
  }
  if (!isFiniteNonNegative(minimumHours) || minimumHours <= 0) {
    throw new TypeError("minimumHours must be positive");
  }
  if (!Number.isInteger(expectedProcessCount) || expectedProcessCount <= 0) {
    throw new TypeError("expectedProcessCount must be a positive integer");
  }
  const usable = samples
    .filter((sample) => sample?.status === "pass" && Number.isFinite(sample.timestampMs))
    .sort((left, right) => left.timestampMs - right.timestampMs);
  if (usable.length === 0) return { status: "blocked", reason: "no usable timestamped samples" };
  const durationHours = round((usable.at(-1).timestampMs - usable[0].timestampMs) / 3_600_000);
  const processTreeLeaks = usable.filter((sample) => sample.processCount > expectedProcessCount).length;
  const result = {
    durationHours,
    sampleCount: usable.length,
    processTreeLeaks,
  };
  if (durationHours < minimumHours) return { status: "blocked", ...result, reason: "minimum long-run duration not reached" };
  if (processTreeLeaks > 0) return { status: "fail", ...result, reason: "owned process-tree leak observed" };
  return { status: "pass", ...result };
}

function pidsFromSnapshot(snapshot, name) {
  if (!snapshot || !Array.isArray(snapshot.pids) || !snapshot.pids.every((pid) => Number.isInteger(pid) && pid > 0)) {
    throw new TypeError(`${name} must contain an explicit pids ownership marker`);
  }
  return snapshot.pids;
}

export function assertControlledExit(before, after, graceMs) {
  if (!Number.isFinite(graceMs) || graceMs < 0) throw new TypeError("graceMs must be non-negative");
  const ownedPids = new Set(pidsFromSnapshot(before, "before"));
  if (ownedPids.size === 0) throw new TypeError("before must contain an explicit owned process tree");
  const remainingPids = pidsFromSnapshot(after, "after").filter((pid) => ownedPids.has(pid));
  if (remainingPids.length > 0) {
    throw new Error(`owned processes remain after ${graceMs}ms: ${remainingPids.join(",")}`);
  }
  return { status: "pass", remainingPids: [], graceMs };
}

function parsePid(raw, name) {
  const pid = Number(raw);
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError(`${name} must be a positive integer`);
  return pid;
}

export function parseSampleCliArgs(argv) {
  let pid;
  let ownedRoot = null;
  let checkExit = false;
  let graceMs = 500;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (!argument.startsWith("-")) {
      if (pid !== undefined) throw new Error("only one root pid is supported");
      pid = parsePid(argument, "pid");
    } else if (argument === "--owned-root") {
      ownedRoot = parsePid(argv[++index], "--owned-root");
    } else if (argument === "--check-exit") {
      checkExit = true;
    } else if (argument === "--grace-ms") {
      graceMs = Number(argv[++index]);
      if (!Number.isFinite(graceMs) || graceMs < 0) throw new TypeError("--grace-ms must be non-negative");
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  if (pid === undefined) throw new Error("a root pid is required");
  if (checkExit && (ownedRoot === null || ownedRoot !== pid)) {
    throw new Error("--owned-root matching pid is required for --check-exit");
  }
  return { pid, ownedRoot, checkExit, graceMs };
}

async function main() {
  const options = parseSampleCliArgs(process.argv.slice(2));
  const sample = sampleProcessTree(options.pid);
  if (!options.checkExit) {
    process.stdout.write(`${JSON.stringify({ ...options, sample }, null, 2)}\n`);
    return;
  }

  if (sample.status !== "pass") {
    process.stdout.write(`${JSON.stringify({ ...options, before: sample, exitCheck: sample }, null, 2)}\n`);
    return;
  }
  await new Promise((resolveAfterGrace) => setTimeout(resolveAfterGrace, options.graceMs));
  const after = sampleProcessTree(options.pid);
  const afterSnapshot = after.status === "blocked" && /root process .*not present/.test(after.reason)
    ? { pids: [] }
    : after;
  let exitCheck;
  try {
    exitCheck = assertControlledExit(sample, afterSnapshot, options.graceMs);
  } catch (error) {
    exitCheck = { status: "fail", reason: error.message };
  }
  process.stdout.write(`${JSON.stringify({ ...options, before: sample, after, exitCheck }, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
