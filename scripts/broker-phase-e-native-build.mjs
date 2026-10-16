import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nativeMeasurementBuildLayout } from "../e2e/phase-e-measurement-mode.mjs";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
if (argv.length !== 0 && (argv.length !== 2 || argv[0] !== '--measurement-mode')) {
  throw new TypeError('native build accepts only --measurement-mode diagnostic|reference');
}
const measurementLayout = nativeMeasurementBuildLayout(argv.length ? argv[1] : undefined);
const measurementEnvironment = {...process.env, BROKER_PHASE_E_MEASUREMENT_MODE:measurementLayout.mode};
const nativeDist = join(repoRoot, measurementLayout.dist);
const tauriRoot = join(repoRoot, "src-tauri");
const nativeTarget = join(tauriRoot, "target", measurementLayout.target);

function run(command, args, options = {}) {
  const executionCommand = ["rtk", "proxy", command, ...args];
  const startedAtMs = Date.now();
  console.log(JSON.stringify({ schemaVersion: "phase-e-native-build-command-v1", state: "started", executionCommand,
    startedAtMs, cwd: options.cwd ?? repoRoot,
    explicitEnvironmentOverrides: options.env ? { CARGO_TARGET_DIR: options.env.CARGO_TARGET_DIR, TAURI_ENV_TARGET_TRIPLE: options.env.TAURI_ENV_TARGET_TRIPLE,
      BROKER_PHASE_E_MEASUREMENT_MODE: options.env.BROKER_PHASE_E_MEASUREMENT_MODE } : {} }));
  const result = spawnSync("rtk", ["proxy", command, ...args], {
    cwd: repoRoot,
    stdio: "inherit",
    ...options,
  });
  console.log(JSON.stringify({ schemaVersion: "phase-e-native-build-command-v1", state: "finished", executionCommand,
    startedAtMs, finishedAtMs: Date.now(), exitCode: result.status, signal: result.signal,
    ...(options.encoding ? { stdout: result.stdout, stderr: result.stderr } : {}) }));
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  return result;
}

function rustHostTarget() {
  const result = run("rustc", ["-vV"], { encoding: "utf8", stdio: "pipe" });
  if (result.error || result.status !== 0) {
    throw result.error ?? new Error("rustc -vV failed while resolving the native target");
  }
  const host = result.stdout
    .split("\n")
    .find((line) => line.startsWith("host:"))
    ?.slice("host:".length)
    .trim();
  if (!host) throw new Error("rustc -vV did not report a host target");
  return host;
}

run("pnpm", ["exec", "vite", "build", "--config", "vite.phase-e-native.config.ts"], {env:measurementEnvironment});

const indexPath = join(nativeDist, "index.html");
if (!existsSync(indexPath) || !readFileSync(indexPath, "utf8").includes("Broker Panel E2E Harness")) {
  throw new Error("native Phase E Vite build did not produce the harness index");
}

const tauriConfig = JSON.stringify({
  productName: measurementLayout.productName,
  // A separate run-scoped identity keeps fixture WebView storage and app
  // configuration apart from the installed product's identifier.
  identifier: `com.pengvi.phase-e-native.r${randomUUID().replaceAll("-", "")}`,
  build: {
    frontendDist: `../${measurementLayout.dist}`,
    beforeBuildCommand: "",
  },
});

run(
  "pnpm",
  [
    "exec",
    "tauri",
    "build",
    "--no-sign",
    "--bundles",
    "app",
    "--features",
    "phase-e-native-harness,tauri/custom-protocol",
    "--config",
    tauriConfig,
  ],
  {
    cwd: repoRoot,
    env: {
      ...measurementEnvironment,
      CARGO_TARGET_DIR: nativeTarget,
      TAURI_ENV_TARGET_TRIPLE: process.env.TAURI_ENV_TARGET_TRIPLE ?? rustHostTarget(),
    },
  },
);

const appPath = join(nativeTarget, "release", "bundle", "macos", `${measurementLayout.productName}.app`);
const executablePath = join(appPath, "Contents", "MacOS", "penguin");
const infoPlistPath = join(appPath, "Contents", "Info.plist");
for (const path of [appPath, executablePath, infoPlistPath]) {
  if (!existsSync(path)) throw new Error(`native Phase E bundle is missing: ${path}`);
}
