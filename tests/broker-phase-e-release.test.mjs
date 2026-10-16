import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildArtifactManifest,
  evaluateCspPolicy,
  parseCsp,
  validateReleaseEvidence,
  validateReleaseConfiguration,
} from "../scripts/broker-phase-e-release-gate.mjs";
import { buildLocalReleaseEvidence } from "../scripts/broker-phase-e-release-evidence.mjs";
import { buildSecurityEvidence } from "../scripts/broker-phase-e-security-evidence.mjs";

const csp =
  "default-src 'self'; script-src 'self' 'unsafe-inline' blob: http://localhost:1430; style-src 'self' 'unsafe-inline' http://localhost:1430; img-src 'self' asset: data: blob: https: http:; connect-src 'self' ipc: http://ipc.localhost http://localhost:1430 ws://localhost:1430 https: http:; frame-src 'self' https: http: data: blob:";

const configFor = (overrides = {}) => ({
  version: "1.2.3",
  bundle: { targets: ["app", "dmg"] },
  plugins: {
    updater: {
      pubkey: "test-public-key",
      endpoints: ["https://updates.example.test/latest.json"],
    },
  },
  ...overrides,
});

const cargoFor = (version = "1.2.3", withReleaseProfile = true) =>
  `[package]\nname = "penguin"\nversion = "${version}"\n${withReleaseProfile ? "\n[profile.release]\nopt-level = 3\nlto = \"thin\"\n" : ""}`;

test("parses CSP directives and classifies unsafe release allowances", () => {
  const parsed = parseCsp(csp);
  assert.deepEqual(parsed["default-src"], ["'self'"]);
  assert.ok(parsed["connect-src"].includes("ipc:"));
  assert.equal(evaluateCspPolicy(csp, { mode: "release" }).status, "blocked");
  assert.match(
    evaluateCspPolicy(csp, { mode: "release" }).findings.map((finding) => finding.code).join(" "),
    /unsafe-inline|broad-connect|broad-frame|broad-img/,
  );
});

test("CSP never downgrades unsafe inline script to not-run in dev mode", () => {
  const inlineOnlyCsp =
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self'; img-src 'self'; connect-src 'self' ipc:; frame-src 'self'";
  const result = evaluateCspPolicy(inlineOnlyCsp, { mode: "dev" });
  assert.equal(result.status, "blocked");
  assert.equal(result.findings.find((finding) => finding.code === "unsafe-inline-script")?.status, "blocked");
});

test("release CSP rejects dev-server, opaque-script and inline-style allowances", () => {
  const result = evaluateCspPolicy(
    "default-src 'self'; script-src 'self' blob: http://localhost:1430; style-src 'self' 'unsafe-inline'; img-src 'self' asset: data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost https://www.google.com https://raw.githubusercontent.com; frame-src 'none'",
    { mode: "release" },
  );
  assert.equal(result.status, "blocked");
  assert.ok(result.findings.some((finding) => finding.code === "release-opaque-script"));
  assert.ok(result.findings.some((finding) => finding.code === "release-dev-origin"));
  assert.ok(result.findings.some((finding) => finding.code === "unsafe-inline-style"));
});

test("release CSP passes only with the frozen explicit source set", () => {
  const result = evaluateCspPolicy(
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' asset: data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost https://www.google.com https://raw.githubusercontent.com; frame-src 'none'",
    { mode: "release" },
  );
  assert.equal(result.status, "pass");
  assert.deepEqual(result.findings, []);
});

test("release CSP rejects directives outside the frozen allowlist", () => {
  const result = evaluateCspPolicy(
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' asset: data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost https://www.google.com https://raw.githubusercontent.com; frame-src 'none'; object-src *",
    { mode: "release" },
  );
  assert.equal(result.status, "blocked");
  assert.ok(result.findings.some((finding) => finding.code === "release-unknown-directive"));
});

test("release configuration passes only with parity, explicit targets and evidence inputs", () => {
  const result = validateReleaseConfiguration({
    tauriConfig: configFor(),
    cargoManifest: cargoFor(),
    packageJson: { version: "1.2.3" },
    signingEvidence: { status: "pass", artifact: "detached-signature" },
    rollbackEvidence: { status: "pass", scenario: "N-1-to-N rollback" },
  });
  assert.equal(result.status, "pass");
  assert.deepEqual(result.versions, { package: "1.2.3", tauri: "1.2.3", cargo: "1.2.3" });
  assert.deepEqual(result.targets, ["app", "dmg"]);
});

test("missing release profile and evidence are explicit blockers rather than a false pass", () => {
  const result = validateReleaseConfiguration({
    tauriConfig: configFor(),
    cargoManifest: cargoFor("1.2.3", false),
    packageJson: { version: "1.2.3" },
  });
  assert.equal(result.status, "blocked");
  assert.match(result.findings.map((finding) => finding.code).join(" "), /release-profile|signing|rollback/);
});

test("rejects placeholder versions, missing targets and unsigned updater metadata", () => {
  assert.throws(
    () => validateReleaseConfiguration({ tauriConfig: configFor({ version: "0.0.0" }), cargoManifest: cargoFor("0.0.0"), packageJson: { version: "0.0.0" } }),
    /placeholder version/,
  );
  assert.throws(
    () => validateReleaseConfiguration({ tauriConfig: configFor({ bundle: {} }), cargoManifest: cargoFor(), packageJson: { version: "1.2.3" } }),
    /explicit bundle targets/,
  );
  assert.throws(
    () => validateReleaseConfiguration({ tauriConfig: configFor({ plugins: { updater: { endpoints: ["http://updates.example.test"] } } }), cargoManifest: cargoFor(), packageJson: { version: "1.2.3" } }),
    /updater public key/,
  );
});

test("artifact manifest hashes only explicit regular files deterministically", (t) => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-artifacts-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifactPath = join(root, "Penguin.dmg");
  const bytes = Buffer.from("phase-e-artifact");
  writeFileSync(artifactPath, bytes);
  const expectedHash = createHash("sha256").update(bytes).digest("hex");
  const options = {
    artifacts: [{ path: artifactPath }],
    version: "1.2.3",
    target: "aarch64-apple-darwin",
    sourceIdentity: "commit:test",
  };
  assert.deepEqual(buildArtifactManifest(options), buildArtifactManifest(options));
  assert.deepEqual(buildArtifactManifest(options).artifacts[0], {
    path: artifactPath,
    bytes: bytes.length,
    sha256: expectedHash,
  });
  assert.throws(
    () => buildArtifactManifest({ ...options, artifacts: [{ path: join(root, "missing.dmg") }] }),
    /artifact file/,
  );
  assert.equal(readFileSync(artifactPath, "utf8"), "phase-e-artifact");
});

test("release evidence requires artifact, compatibility, upgrade, rollback, SBOM and signing records", () => {
  const complete = validateReleaseEvidence({
    artifactManifest: { schemaVersion: "phase-e-artifact-v1", artifacts: [{ sha256: "a".repeat(64) }] },
    compatibility: { status: "pass", matrix: [{ os: "macOS", broker: "fixture", sdk: "pulsar-rs" }] },
    upgrade: { status: "pass", from: "1.15.0", to: "1.16.0" },
    rollback: { status: "pass", scenario: "N-1 restore" },
    sbom: { status: "pass", sha256: "abc" },
    signing: { status: "pass", notarization: "notarized" },
  });
  assert.equal(complete.status, "pass");
  const incomplete = validateReleaseEvidence({
    artifactManifest: { schemaVersion: "phase-e-artifact-v1", artifacts: [] },
    compatibility: { status: "blocked" },
  });
  assert.equal(incomplete.status, "blocked");
  assert.match(incomplete.findings.map((finding) => finding.code).join(" "), /artifact|compatibility|upgrade|rollback|sbom|signing/);
});

test("local E3 evidence records missing artifacts and unauthorized release actions explicitly", () => {
  const report = buildLocalReleaseEvidence({ cwd: process.cwd() });
  assert.equal(report.stage, "E3");
  assert.equal(report.status, "blocked");
  assert.equal(report.result.artifactManifest.status, "blocked");
  assert.equal(report.result.upgrade.status, "not-run");
  assert.equal(report.result.rollback.status, "not-run");
  assert.equal(report.result.signing.status, "blocked");
  assert.equal(report.result.sbom.cargo.status, "pass");
  assert.match(report.limitations.join("\n"), /not.*substitute|Windows|external/i);

  const security = buildSecurityEvidence({
    spawn: () => ({
      status: 0,
      stdout: "✔ security one\n✔ security two\nℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\n",
      stderr: "",
    }),
  });
  assert.deepEqual(
    {
      status: security.status,
      tests: security.tests,
      passed: security.passed,
      failed: security.failed,
      skipped: security.skipped,
    },
    { status: "pass", tests: 2, passed: 2, failed: 0, skipped: 0 },
  );
});
