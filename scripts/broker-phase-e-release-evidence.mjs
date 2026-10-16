#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildArtifactManifest,
  validateReleaseEvidence,
} from "./broker-phase-e-release-gate.mjs";

const ROOT = resolve(new URL("..", import.meta.url).pathname);
const INPUT_FILES = [
  "package.json",
  "pnpm-lock.yaml",
  "src-tauri/Cargo.toml",
  "src-tauri/Cargo.lock",
];

function sourceIdentity({ cwd = ROOT } = {}) {
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const status = spawnSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd, encoding: "utf8" });
  const commitId = commit.status === 0 ? commit.stdout.trim() : "unknown-commit";
  return `${commitId}${(status.stdout ?? "").trim() ? "-dirty-worktree" : "-clean"}`;
}

function sourceFileIdentity(path) {
  const absolutePath = resolve(path);
  const bytes = readFileSync(absolutePath);
  return {
    path: absolutePath,
    bytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

function hashInputs({ cwd = ROOT } = {}) {
  const entries = INPUT_FILES.map((relativePath) => {
    const path = resolve(cwd, relativePath);
    if (!existsSync(path)) return { path: relativePath, status: "blocked", reason: "input file is missing" };
    return {
      path: relativePath,
      status: "pass",
      bytes: readFileSync(path).byteLength,
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  });
  const blocked = entries.filter((entry) => entry.status !== "pass");
  return {
    status: blocked.length === 0 ? "pass" : "blocked",
    format: "dependency-input-hashes + cargo-metadata-v1",
    entries,
    limitations: [
      "This is a reproducible local dependency inventory from package and lock inputs; it is not a legal-license approval or signed release attestation.",
    ],
  };
}

function cargoMetadata({ cwd = ROOT } = {}) {
  const result = spawnSync("rtk", ["proxy", "cargo", "metadata", "--manifest-path", "src-tauri/Cargo.toml", "--format-version", "1", "--locked"], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? ((result.stderr ?? "").trim() || `exit ${result.status}`);
    return {
      status: "blocked",
      reason: `cargo metadata failed: ${detail}`,
    };
  }
  try {
    const metadata = JSON.parse(result.stdout);
    return {
      status: "pass",
      format: "cargo-metadata-v1",
      workspaceMembers: metadata.workspace_members?.length ?? 0,
      packageCount: metadata.packages?.length ?? 0,
      resolveNodeCount: metadata.resolve?.nodes?.length ?? 0,
    };
  } catch (error) {
    return { status: "blocked", reason: `cargo metadata was not valid JSON: ${error.message}` };
  }
}

function artifactEvidence({ artifactPaths = [], version = "1.16.0", target = "aarch64-apple-darwin", cwd = ROOT } = {}) {
  if (!Array.isArray(artifactPaths) || artifactPaths.length === 0) {
    return { status: "blocked", reason: "no explicit release artifact path was supplied; no build was started" };
  }
  try {
    const manifest = buildArtifactManifest({
      artifacts: artifactPaths.map((path) => ({ path: resolve(cwd, path) })),
      version,
      target,
      sourceIdentity: sourceIdentity({ cwd }),
      buildProfile: "release",
      nativeHarness: false,
      buildInputs: {
        packageJson: sourceFileIdentity(resolve(cwd, "package.json")),
        tauriConfig: sourceFileIdentity(resolve(cwd, "src-tauri/tauri.conf.json")),
        cargoManifest: sourceFileIdentity(resolve(cwd, "src-tauri/Cargo.toml")),
        frontendIndex: sourceFileIdentity(resolve(cwd, "dist/index.html")),
      },
    });
    return { status: "pass", manifest };
  } catch (error) {
    return { status: "blocked", reason: error instanceof Error ? error.message : String(error) };
  }
}

export function buildLocalReleaseEvidence({
  artifactPaths = [],
  version = "1.16.0",
  target = "aarch64-apple-darwin",
  cwd = ROOT,
} = {}) {
  const artifactManifest = artifactEvidence({ artifactPaths, version, target, cwd });
  const compatibility = {
    status: "blocked",
    matrix: [
      { environment: "native-macos", status: "blocked", reason: "native WebView reference smoke has no readiness report" },
      { environment: "windows", status: "blocked", reason: "Windows runtime is unavailable on this host" },
      { environment: "external-pulsar", status: "deferred", reason: "SRE whitelist is pending" },
    ],
  };
  const upgrade = { status: "not-run", reason: "no installed updater channel or N-1/N-2 artifact is available" };
  const rollback = { status: "not-run", reason: "no installed updater channel or rollback artifact is available" };
  const sbom = {
    ...hashInputs({ cwd }),
    cargo: cargoMetadata({ cwd }),
  };
  if (artifactManifest.status === "pass") {
    sbom.schemaVersion = "phase-e-sbom-v1";
    sbom.version = artifactManifest.manifest.version;
    sbom.target = artifactManifest.manifest.target;
    sbom.sourceIdentity = artifactManifest.manifest.sourceIdentity;
    sbom.artifact = artifactManifest.manifest.artifacts[0];
  }
  if (sbom.cargo.status !== "pass") sbom.status = "blocked";
  const signing = {
    status: "blocked",
    reason: "signing/notarization was not authorized and no private key was read",
  };
  const evidence = { artifactManifest, compatibility, upgrade, rollback, sbom, signing };
  const validation = validateReleaseEvidence({
    artifactManifest: artifactManifest.status === "pass" ? artifactManifest.manifest : artifactManifest,
    compatibility,
    upgrade,
    rollback,
    sbom,
    signing,
  });
  return {
    schemaVersion: "phase-e-release-evidence-v1",
    phase: "E",
    stage: "E3",
    environment: "native-macos",
    claimClass: "release",
    status: validation.status === "pass" ? "pass" : "blocked",
    sourceIdentity: sourceIdentity({ cwd }),
    result: evidence,
    validation,
    limitations: [
      "This record is local macOS evidence only; it cannot prove Windows runtime behavior or external Pulsar compatibility.",
      "No signing, notarization, publishing, updater upload, tag, or external connection was performed.",
      "The dependency inventory is reproducible input evidence, not a substitute for organization-approved SBOM/license review.",
    ],
  };
}

function parseArgs(argv) {
  const artifactPaths = [];
  let output = null;
  let target = "aarch64-apple-darwin";
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--") continue;
    if (argument === "--artifact") artifactPaths.push(argv[++index]);
    else if (argument.startsWith("--artifact=")) artifactPaths.push(argument.slice("--artifact=".length));
    else if (argument === "--output") output = argv[++index];
    else if (argument.startsWith("--output=")) output = argument.slice("--output=".length);
    else if (argument === "--target") target = argv[++index];
    else if (argument.startsWith("--target=")) target = argument.slice("--target=".length);
    else throw new Error(`unknown argument: ${argument}`);
  }
  return { artifactPaths, output, target };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = buildLocalReleaseEvidence(options);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (options.output) {
    const outputPath = resolve(options.output);
    // The output is an explicit operator-selected evidence path, never a release destination.
    writeFileSync(outputPath, serialized, { flag: "wx", mode: 0o600 });
  }
  process.stdout.write(serialized);
  if (report.status !== "pass") process.exitCode = 2;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) main();
