#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEST_FILES = [
  "tests/security-performance.test.mjs",
  "tests/broker-phase-e-fault-gate.test.mjs",
];

function parseArgs(argv) {
  let output = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--output") output = argv[++index];
    else if (argument.startsWith("--output=")) output = argument.slice("--output=".length);
    else throw new Error(`unknown argument: ${argument}`);
  }
  return { output };
}

export function buildSecurityEvidence({ cwd = ROOT, spawn = spawnSync } = {}) {
  const result = spawn(process.execPath, ["--test", "--test-reporter=spec", ...TEST_FILES], {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const tests = Number(output.match(/^ℹ tests (\d+)$/mu)?.[1] ?? 0);
  const failed = Number(output.match(/^ℹ fail (\d+)$/mu)?.[1] ?? 0);
  const skipped = Number(output.match(/^ℹ skipped (\d+)$/mu)?.[1] ?? 0);
  const passed = Number(output.match(/^ℹ pass (\d+)$/mu)?.[1] ?? 0);
  const status = result.status === 0 && tests > 0 && passed === tests && failed === 0 && skipped === 0 ? "pass" : "blocked";
  return {
    schemaVersion: "phase-e-security-v1",
    phase: "E",
    stage: "E2",
    status,
    tests,
    passed,
    failed,
    skipped,
    blockedFindings: [],
    command: `${process.execPath} --test --test-reporter=spec ${TEST_FILES.join(" ")}`,
    exitCode: result.status ?? 1,
    testFiles: [...TEST_FILES],
    limitations: [
      "This file-backed report covers local security and fault-gate regression tests; it does not prove native WebView, Windows, external Pulsar or production behavior.",
    ],
  };
}

function main() {
  const { output } = parseArgs(process.argv.slice(2));
  const report = buildSecurityEvidence();
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (output) writeFileSync(resolve(output), serialized, { flag: "wx", mode: 0o600 });
  process.stdout.write(serialized);
  if (report.status !== "pass") process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
