import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const runs = process.env.PULSAR_FUZZ_RUNS ?? "1000";
const seed = process.env.PULSAR_FUZZ_SEED ?? "20260918";
const logDir = process.env.PULSAR_FUZZ_LOG_DIR;

if (!/^\d+$/.test(runs) || Number(runs) < 1) {
  throw new Error(`PULSAR_FUZZ_RUNS must be a positive integer, got: ${runs}`);
}
if (!/^\d+$/.test(seed)) {
  throw new Error(`PULSAR_FUZZ_SEED must be an integer, got: ${seed}`);
}

if (logDir) mkdirSync(logDir, { recursive: true });

const summary = [];

for (const target of ["stats_json", "batch_frame", "rest_path", "producer_input"]) {
  const result = spawnSync(
    "cargo",
    [
      "+nightly",
      "fuzz",
      "run",
      "--fuzz-dir",
      "src-tauri/fuzz",
      "-O",
      target,
      "--",
      `-runs=${runs}`,
      `-seed=${seed}`,
      "-timeout=2",
      "-rss_limit_mb=2048",
      "-print_final_stats=1",
    ],
    logDir
      ? { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      : { cwd: ROOT, stdio: "inherit" },
  );

  if (result.error) throw result.error;
  if (logDir) {
    const stdout = result.stdout ?? "";
    const stderr = result.stderr ?? "";
    writeFileSync(`${logDir}/${target}.log`, `${stdout}${stderr}`);
    process.stdout.write(stdout);
    process.stderr.write(stderr);
  }
  summary.push({ target, runs: Number(runs), seed: Number(seed), status: result.status });
  if (result.status !== 0) {
    if (logDir) writeFileSync(`${logDir}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
    process.exit(result.status ?? 1);
  }
}

if (logDir) writeFileSync(`${logDir}/summary.json`, `${JSON.stringify(summary, null, 2)}\n`);
