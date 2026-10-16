import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  evaluatePhaseEManifest as evaluatePhaseEManifestCore,
  runDeclaredChecks,
  runPhaseEReadOnlyGate,
} from "../scripts/broker-phase-e-gate.mjs";
import { PHASE_E_FAULT_CASES } from "../scripts/broker-phase-e-fault-gate.mjs";
import { deriveNativeReferenceEvidence } from "../scripts/broker-phase-e-native.mjs";
import { captureM2SourceFreeze } from "../scripts/broker-phase-e-m2-admission.mjs";
import { createNativeOwnedSeriesFixture } from "./fixtures/broker/phase-e-native-owned-series-fixture.mjs";

const phaseEReleaseRoot = mkdtempSync(join(tmpdir(), "penguin-phase-e-release-inputs-"));
const phaseESafeCsp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' asset: data: blob:; font-src 'self' data:; connect-src 'self' ipc: http://ipc.localhost https://www.google.com https://raw.githubusercontent.com; frame-src 'none'";
mkdirSync(join(phaseEReleaseRoot, "src-tauri", "target", "release"), { recursive: true });
mkdirSync(join(phaseEReleaseRoot, "dist"), { recursive: true });
const phaseEReportRoot = join(phaseEReleaseRoot, "test-results");
mkdirSync(phaseEReportRoot);
const phaseEPackagePath = join(phaseEReleaseRoot, "package.json");
const phaseEPnpmLockPath = join(phaseEReleaseRoot, "pnpm-lock.yaml");
const phaseETauriPath = join(phaseEReleaseRoot, "src-tauri", "tauri.conf.json");
const phaseECargoPath = join(phaseEReleaseRoot, "src-tauri", "Cargo.toml");
const phaseECargoLockPath = join(phaseEReleaseRoot, "src-tauri", "Cargo.lock");
writeFileSync(phaseEPackagePath, JSON.stringify({ version: "1.16.0" }));
writeFileSync(phaseEPnpmLockPath, "lockfileVersion: '9.0'\n");
writeFileSync(phaseETauriPath, JSON.stringify({
  version: "1.16.0",
  bundle: { targets: ["app", "dmg"] },
  plugins: { updater: { pubkey: "test-public-key", endpoints: ["https://updates.example.test/latest.json"] } },
  app: { security: { csp: phaseESafeCsp } },
}));
writeFileSync(phaseECargoPath, "[package]\nname = \"penguin\"\nversion = \"1.16.0\"\n\n[profile.release]\nopt-level = 3\n");
writeFileSync(phaseECargoLockPath, "version = 3\n");
const phaseEFrontendIndexPath = join(phaseEReleaseRoot, "dist", "index.html");
writeFileSync(phaseEFrontendIndexPath, "<html><body>phase-e-product</body></html>\n");
const fileIdentity = (path) => {
  const bytes = readFileSync(path);
  return { path, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
};
const phaseEReleaseInputs = {
  packageJson: fileIdentity(phaseEPackagePath),
  tauriConfig: fileIdentity(phaseETauriPath),
  cargoManifest: fileIdentity(phaseECargoPath),
};
const phaseEAppPath = join(phaseEReleaseRoot, "src-tauri", "target", "release", "Penguin.app");
const phaseEExecutablePath = join(phaseEAppPath, "Contents", "MacOS", "penguin");
const phaseEInfoPlistPath = join(phaseEAppPath, "Contents", "Info.plist");
mkdirSync(join(phaseEAppPath, "Contents", "MacOS"), { recursive: true });
writeFileSync(phaseEExecutablePath, "phase-e-release-artifact\n");
writeFileSync(phaseEInfoPlistPath, "phase-e-info-plist\n");
const phaseEArtifactPath = phaseEExecutablePath;
const phaseEArtifactIdentity = fileIdentity(phaseEArtifactPath);
const phaseELaunchBundle = {
  path: phaseEAppPath,
  executable: phaseEArtifactIdentity,
  infoPlist: fileIdentity(phaseEInfoPlistPath),
};
const phaseESbomEntries = [
  { path: "package.json", bytes: phaseEReleaseInputs.packageJson.bytes, sha256: phaseEReleaseInputs.packageJson.sha256 },
  { path: "pnpm-lock.yaml", bytes: fileIdentity(phaseEPnpmLockPath).bytes, sha256: fileIdentity(phaseEPnpmLockPath).sha256 },
  { path: "src-tauri/Cargo.toml", bytes: phaseEReleaseInputs.cargoManifest.bytes, sha256: phaseEReleaseInputs.cargoManifest.sha256 },
  { path: "src-tauri/Cargo.lock", bytes: fileIdentity(phaseECargoLockPath).bytes, sha256: fileIdentity(phaseECargoLockPath).sha256 },
];
const phaseEOwnedFixture = createNativeOwnedSeriesFixture({ after }, {
  sourceRoot: phaseEReleaseRoot, artifact: phaseEArtifactIdentity, launchBundle: phaseELaunchBundle,
});
const phaseENativeRawRuns = phaseEOwnedFixture.rawRuns;
const phaseEProcessEvidence = deriveNativeReferenceEvidence(phaseENativeRawRuns).processEvidence;
const phaseENativeBudgets = {
  coldStartMsP95: { summary: { p95: 1_000 } },
  cachedPageSwitchMsP95: { summary: { p95: 50 } },
  cachedTopicSearchMsP95: { summary: { p95: 40 } },
  mainThreadLongTaskMs: { summary: { max: 20 } },
  idleMemoryMiB: { summary: { p95: 100 } },
  activeMemoryMiB: { summary: { p95: 200 } },
  idleCpuPercent: { summary: { p95: 0.5 } },
};
const phaseENativeResult = {
  subject: "penguin-tauri-native-app",
  buildProfile: "release",
  referenceMachine: true,
  dataSource: "fixture",
  uiEvidenceSource: "tauri-webview",
  nativeReportChannel: "tauri-ipc-file",
  longTaskApi: "available",
  readyTimestampSource: "runner-observed",
  launchMode: "launchservices-app",
  processOwnershipScope: "tauri-app-plus-webkit-xpc",
  launchBundle: phaseELaunchBundle,
  artifact: phaseEArtifactIdentity,
  processEvidence: phaseEProcessEvidence,
  metricSampleCounts: deriveNativeReferenceEvidence(phaseENativeRawRuns).metricSampleCounts,
  sampleCount: 20,
  budgets: phaseENativeBudgets,
};
const writeJsonEvidence = (name, value) => {
  const path = join(phaseEReportRoot, name);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return fileIdentity(path);
};
const phaseENativeRawEvidence = writeJsonEvidence("native-reference.raw.json", phaseENativeRawRuns);
const phaseEProcessOwnershipEvidence = writeJsonEvidence("native-process-ownership.json", phaseEOwnedFixture.packet);
phaseENativeResult.rawSamplesPath = phaseENativeRawEvidence;
phaseENativeResult.processOwnershipEvidence = phaseEProcessOwnershipEvidence;
const phaseENativeEvidence = writeJsonEvidence("native-reference.json", {
  schemaVersion: "phase-e-v1",
  phase: "E",
  stage: "E1",
  environment: "native-macos",
  claimClass: "reference-performance",
  status: "pass",
  result: phaseENativeResult,
});
const phaseEFaultReports = PHASE_E_FAULT_CASES.map((caseDefinition) => ({
  caseId: caseDefinition.id,
  status: "pass",
  evidenceLayer: "fixture",
  expectedClassification: caseDefinition.expectedClassification,
  observedClassification: caseDefinition.expectedClassification,
  cleanup: { status: "pass", ownedResourcesReleased: true, verification: "worker-observed" },
}));
const phaseEFaultEvidence = writeJsonEvidence("fault-matrix.json", {
  schemaVersion: "phase-e-fault-matrix-v1",
  phase: "E",
  stage: "E2",
  mode: "fixture",
  runId: "test-fault-run-1",
  caseCount: 11,
  executedCaseCount: 11,
  passCount: 11,
  failCount: 0,
  blockedCount: 0,
  notRunCount: 0,
  blockedCasePolicy: "none",
  acceptedBlockedCases: [],
  reports: phaseEFaultReports,
});
const phaseECompatibilityMatrix = [{ environment: "native-macos", status: "pass" }];
const phaseECompatibilityEvidence = writeJsonEvidence("compatibility.json", {
  schemaVersion: "phase-e-compatibility-v1",
  phase: "E",
  stage: "E3",
  status: "pass",
  matrix: phaseECompatibilityMatrix,
});
const phaseESecurityEvidence = writeJsonEvidence("security-report.json", {
  schemaVersion: "phase-e-security-v1",
  phase: "E",
  stage: "E2",
  tests: 15,
  passed: 15,
  failed: 0,
  skipped: 0,
  blockedFindings: [],
});
const phaseELongRunEvidence = writeJsonEvidence("long-run.json", {
  schemaVersion: "phase-e-long-run-v1",
  phase: "E",
  stage: "E2",
  status: "pass",
  subject: "penguin-tauri-native-app",
  durationHours: 8,
  sampleCount: 480,
  processTreeLeaks: 0,
});
const phaseEUpgradeEvidence = writeJsonEvidence("upgrade.json", {
  schemaVersion: "phase-e-upgrade-v1",
  status: "pass",
  from: "1.15.0",
  to: "1.16.0",
  artifact: phaseEArtifactIdentity,
});
const phaseERollbackEvidence = writeJsonEvidence("rollback.json", {
  schemaVersion: "phase-e-rollback-v1",
  status: "pass",
  scenario: "N-1 restore",
  artifact: phaseEArtifactIdentity,
});
const phaseESigningEvidence = writeJsonEvidence("signing.json", {
  schemaVersion: "phase-e-signing-v1",
  status: "pass",
  artifact: phaseEArtifactIdentity,
});
const phaseENotarizationEvidence = writeJsonEvidence("notarization.json", {
  schemaVersion: "phase-e-notarization-v1",
  status: "pass",
  ticketId: "notary-ticket",
  artifact: phaseEArtifactIdentity,
});
const phaseEClaudeReviewEvidence = writeJsonEvidence("claude-review.json", {
  schemaVersion: "phase-e-review-v1",
  phase: "E",
  stage: "E3",
  reviewer: "claudeCode",
  verdict: "ACCEPT",
  status: "pass",
  scope: "phase-e",
  noP0: true,
  noP1: true,
  sourceIdentity: "test-source",
});
const phaseEDeepSeekReviewEvidence = writeJsonEvidence("deepseek-review.json", {
  schemaVersion: "phase-e-review-v1",
  phase: "E",
  stage: "E3",
  reviewer: "deepSeek",
  verdict: "PASS",
  status: "pass",
  scope: "phase-e",
  noP0: true,
  noP1: true,
  sourceIdentity: "test-source",
});
const phaseESbomDocumentEvidence = writeJsonEvidence("sbom-document.json", {
  schemaVersion: "phase-e-sbom-v1",
  status: "pass",
  version: "1.16.0",
  target: "aarch64-apple-darwin",
  sourceIdentity: "test-source",
  cargo: { status: "pass" },
  artifact: phaseEArtifactIdentity,
});
// Trusted test dependency, never taken from a manifest or CLI input.
const evaluatePhaseEManifest = (manifest) => evaluatePhaseEManifestCore(manifest, {
  sourceRoot: phaseEReleaseRoot, resolveNativeExecutable: path => path,
});
after(() => {
  rmSync(phaseEReleaseRoot, { recursive: true, force: true });
});

const currentManifest = JSON.parse(
  readFileSync("docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json", "utf8"),
);

function record(stage, environment, claimClass, status = "pass", result = {}) {
  return {
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage,
    environment,
    claimClass,
    status,
    command: `test ${stage} ${environment} ${claimClass}`,
    result,
    limitations: ["Synthetic gate test record; replace with the real command evidence."],
  };
}

test("rejects owned database fixture artifacts declared as non-harness product releases", () => {
  const fixturePath = join(phaseEReleaseRoot, "src-tauri", "target", "release", "owned-db-fixture.bin");
  writeFileSync(fixturePath, "penguin-owned-fixture-db-only\n");
  try {
    const manifest = completeLocalManifest();
    const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
    release.result.artifactManifest.manifest.artifacts.push(fileIdentity(fixturePath));
    const result = evaluatePhaseEManifest(manifest);
    assert.ok(result.blockers.some((blocker) =>
      blocker.code === "E3.artifact-manifest" && /owned.*fixture|fixture.*build/iu.test(blocker.message)
    ));
  } finally {
    rmSync(fixturePath, { force: true });
  }
});

function completeLocalManifest() {
  const nativeResult = structuredClone(phaseENativeResult);
  nativeResult.performanceEvidence = { ...phaseENativeEvidence };
  const faultReports = structuredClone(phaseEFaultReports);
  const artifactIdentity = { ...phaseEArtifactIdentity };
  return {
    phase: "E",
    status: "candidate",
    verdict: "CONDITIONAL GO",
    stages: { E0: "pass", E1: "pass", E2: "pass", E3: "pass" },
    environmentGates: {
      fixture: "pass",
      "chromium-stub": "pass",
      "native-macos": "pass",
      windows: "blocked: Windows runtime unavailable",
      "external-pulsar": "deferred: SRE whitelist pending",
    },
    ownerDecision: {
      acceptedEnvironmentExceptions: true,
      decision: "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS",
      limitations: ["Windows runtime and external Pulsar remain explicitly blocked/deferred."],
    },
    reviewers: {
      claudeCode: { verdict: "ACCEPT", evidence: { ...phaseEClaudeReviewEvidence } },
      deepSeek: { verdict: "PASS", evidence: { ...phaseEDeepSeekReviewEvidence } },
    },
    evidence: [
      record("E0", "fixture", "contract"),
      record("E1", "fixture", "trend"),
      record("E1", "chromium-stub", "trend"),
      record("E1", "native-macos", "reference-performance", "pass", {
        ...nativeResult,
      }),
      record("E1", "native-macos", "release", "pass", {
        configuration: {
          status: "pass",
          versions: { package: "1.16.0", tauri: "1.16.0", cargo: "1.16.0" },
          targets: ["app", "dmg"],
          updater: { endpoints: ["https://updates.example.test/latest.json"], hasPublicKey: true },
          findings: [],
          sourceFiles: phaseEReleaseInputs,
        },
        csp: {
          status: "pass",
          mode: "release",
          policy: phaseESafeCsp,
          findings: [],
        },
      }),
      record("E2", "fixture", "fault", "pass", {
        runId: "test-fault-run-1",
        caseCount: 11,
        executedCaseCount: 11,
        passCount: 11,
        failCount: 0,
        blockedCount: 0,
        notRunCount: 0,
        blockedCasePolicy: "none",
        acceptedBlockedCases: [],
        reports: faultReports,
        matrixEvidence: { ...phaseEFaultEvidence },
      }),
      record("E2", "fixture", "security", "pass", {
        tests: 15,
        passed: 15,
        failed: 0,
        skipped: 0,
        blockedFindings: [],
        testEvidence: { ...phaseESecurityEvidence },
      }),
      record("E2", "native-macos", "trend", "pass", {
        subject: "penguin-tauri-native-app",
      longRunHours: 8,
      longRun: { status: "pass", durationHours: 8, sampleCount: 480, processTreeLeaks: 0, evidence: { ...phaseELongRunEvidence } },
      }),
      record("E2", "windows", "fault", "blocked", { reason: "Windows runtime unavailable" }),
      record("E3", "native-macos", "release", "pass", {
        artifactManifest: {
          status: "pass",
          manifest: {
            schemaVersion: "phase-e-artifact-v1",
            version: "1.16.0",
            target: "aarch64-apple-darwin",
            sourceIdentity: "test-source",
            buildProfile: "release",
            nativeHarness: false,
            buildInputs: {
              ...phaseEReleaseInputs,
              frontendIndex: fileIdentity(phaseEFrontendIndexPath),
            },
            artifacts: [artifactIdentity],
          },
        },
        compatibility: { status: "pass", matrix: phaseECompatibilityMatrix, evidence: { ...phaseECompatibilityEvidence } },
        upgrade: { status: "pass", from: "1.15.0", to: "1.16.0", evidence: { ...phaseEUpgradeEvidence } },
        rollback: { status: "pass", scenario: "N-1 restore", evidence: { ...phaseERollbackEvidence } },
        sbom: {
          status: "pass",
          schemaVersion: "phase-e-sbom-v1",
          version: "1.16.0",
          target: "aarch64-apple-darwin",
          sourceIdentity: "test-source",
          artifact: { ...artifactIdentity },
          format: "dependency-input-hashes + cargo-metadata-v1",
          entries: phaseESbomEntries.map((entry) => ({ ...entry })),
          cargo: { status: "pass" },
        },
        signing: { status: "pass", evidence: { ...phaseESigningEvidence } },
      }),
      record("E3", "external-pulsar", "release", "deferred", { reason: "SRE whitelist pending" }),
    ],
    findings: [],
    limitations: ["Windows and external Pulsar are not proven."],
  };
}

let finalReviewFixtureId = 0;
const finalReviewScope = () => ({
  repository: phaseEReleaseRoot,
  goal: "please complete all please, u just do evrything for me",
  module: "old penguin-app Pulsar Phase E",
});
const finalReviewPacket = (manifest) => Object.fromEntries(
  ["phase", "stages", "environmentGates", "ownerDecision", "evidence", "findings", "limitations"]
    .map((key) => [key, manifest[key]]),
);
function completeOwnerReviewManifest(beforeFreeze = () => {}) {
  const prefix = `final-review-${++finalReviewFixtureId}`;
  const manifest = completeLocalManifest();
  const owner = {
    schemaVersion: "phase-e-owner-reviewer-scope-decision-v1",
    instruction: { source: "explicit user message in this active conversation", verbatim: "ignore cc" },
    scope: finalReviewScope(),
    decision: {
      ignoredReviewer: "claudeCode",
      action: "do not call Claude Code and do not require a Claude Code accepted verdict for this goal",
      requiredFinalExternalReviewer: "deepSeek",
    },
  };
  manifest.ownerDecision.reviewerScopeDecision = writeJsonEvidence(`${prefix}-owner.json`, owner);
  const source = completeFinalSourceFixture();
  const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  release.result.artifactManifest.manifest.sourceIdentity = source.sha256;
  release.result.sbom.sourceIdentity = source.sha256;
  beforeFreeze(manifest);
  const packet = writeJsonEvidence(`${prefix}-packet.json`, finalReviewPacket(manifest));
  manifest.finalCandidate = writeJsonEvidence(`${prefix}-candidate.json`, {
    schemaVersion: "phase-e-final-candidate-v1",
    scope: finalReviewScope(),
    source,
    artifacts: release.result.artifactManifest.manifest.artifacts,
    evidencePacket: packet,
  });
  const report = (reviewer, completedAtUtc, extra = {}) => ({
    schemaVersion: "phase-e-review-v1", phase: "E", stage: "E3", reviewer,
    reviewerIdentity: `fixture-${reviewer}`,
    verdict: "ACCEPT", status: "pass", scope: "phase-e", final: true,
    reviewScope: finalReviewScope(), noP0: true, noP1: true,
    sourceIdentity: source.sha256, candidate: manifest.finalCandidate, completedAtUtc, ...extra,
  });
  const spec = writeJsonEvidence(`${prefix}-spec.json`, report("localSpec", "2026-10-12T10:00:00Z"));
  const quality = writeJsonEvidence(`${prefix}-quality.json`, report("localQuality", "2026-10-12T10:01:00Z", { specReview: spec }));
  const deepSeek = writeJsonEvidence(`${prefix}-deepseek.json`, report("deepSeek", "2026-10-12T10:02:00Z"));
  manifest.reviewers = {
    claudeCode: { verdict: "RESERVATIONS", historicalReservation: "retained" },
    localSpec: { verdict: "ACCEPT", evidence: spec },
    localQuality: { verdict: "ACCEPT", evidence: quality },
    deepSeek: { verdict: "ACCEPT", evidence: deepSeek },
  };
  return manifest;
}

let phaseEFinalSource;
function completeFinalSourceFixture() {
  if (phaseEFinalSource) return phaseEFinalSource;
  const gitFixture = mkdtempSync(join(tmpdir(), "phase-e-owned-git-fixture-"));
  try {
    execFileSync("rtk", ["proxy", "git", "clone", "--quiet", "--shared", "--no-checkout", process.cwd(), gitFixture]);
    renameSync(join(gitFixture, ".git"), join(phaseEReleaseRoot, ".git"));
  } finally { rmSync(gitFixture, { recursive: true, force: true }); }
  // Reuse an existing small initial tree in the owned clone; create no commits.
  const fixtureHead = execFileSync("rtk", ["proxy", "git", "rev-list", "--max-parents=0", "--max-count=1", "HEAD"], {
    cwd: phaseEReleaseRoot, encoding: "utf8",
  }).trim();
  execFileSync("rtk", ["proxy", "git", "update-ref", "HEAD", fixtureHead], { cwd: phaseEReleaseRoot });
  execFileSync("rtk", ["proxy", "git", "read-tree", "HEAD"], { cwd: phaseEReleaseRoot });
  writeFileSync(join(phaseEReleaseRoot, ".gitignore"), "src-tauri/target/\ndist/\npackages/**/dist/\npackages/**/bundle/\n");
  for (const path of ["knowledge-core/dist", "knowledge-indexer/dist", "knowledge-cli/dist", "knowledge-cli/bundle", "mcp/dist", "mcp/bundle"]) {
    mkdirSync(join(phaseEReleaseRoot, "packages", path), { recursive: true });
  }
  writeFileSync(join(phaseEReleaseRoot, "packages", "knowledge-core", "dist", "owned-generated-fixture.mjs"), "export const fixture = true;\n");
  phaseEFinalSource = captureM2SourceFreeze({ sourceRoot: phaseEReleaseRoot, artifactRoot: phaseEReportRoot });
  return phaseEFinalSource;
}

test("explicit owner CC ignore accepts only same final-candidate SPEC then QUALITY and DeepSeek", () => {
  const manifest = completeOwnerReviewManifest();
  const historicalClaude = structuredClone(manifest.reviewers.claudeCode);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.blockers.some((item) => item.code === "E3.reviewers"), false);
  assert.equal(result.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");
  assert.deepEqual(result.acceptedReviewers, ["localSpec", "localQuality", "deepSeek"]);
  assert.deepEqual(result.reviewerExceptions, [{
    reviewer: "claudeCode", instruction: "ignore cc", scope: finalReviewScope(),
    evidence: manifest.ownerDecision.reviewerScopeDecision,
  }]);
  assert.deepEqual(manifest.reviewers.claudeCode, historicalClaude);
});

function rewriteReviewEvidence(manifest, reviewer, change) {
  const review = manifest.reviewers[reviewer];
  const report = JSON.parse(readFileSync(review.evidence.path, "utf8"));
  change(report);
  review.evidence = writeJsonEvidence(`changed-review-${++finalReviewFixtureId}.json`, report);
}

function rebindFinalReviewFixture(manifest, candidateChange = () => {}) {
  const candidate = JSON.parse(readFileSync(manifest.finalCandidate.path, "utf8"));
  candidateChange(candidate);
  const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  release.result.artifactManifest.manifest.sourceIdentity = candidate.source.sha256;
  release.result.sbom.sourceIdentity = candidate.source.sha256;
  candidate.evidencePacket = writeJsonEvidence(`rebound-packet-${++finalReviewFixtureId}.json`, finalReviewPacket(manifest));
  manifest.finalCandidate = writeJsonEvidence(`rebound-candidate-${++finalReviewFixtureId}.json`, candidate);
  for (const reviewer of ["localSpec", "localQuality", "deepSeek"]) {
    rewriteReviewEvidence(manifest, reviewer, (report) => {
      report.candidate = manifest.finalCandidate;
      report.sourceIdentity = candidate.source.sha256;
      if (reviewer === "localQuality") report.specReview = manifest.reviewers.localSpec.evidence;
    });
  }
}

test("final reviewers reject an omitted current source member after full report rebind", () => {
  const manifest = completeOwnerReviewManifest();
  rebindFinalReviewFixture(manifest, (candidate) => {
    const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
    assert.ok(source.files.length > 1);
    source.files = source.files.filter((entry) => entry.path !== "package.json");
    candidate.source = writeJsonEvidence(`omitted-source-${++finalReviewFixtureId}.json`, source);
  });
  const result = evaluatePhaseEManifest(manifest);
  assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"));
});

test("final reviewers reject omitted complete generated inventory after full report rebind", () => {
  const manifest = completeOwnerReviewManifest();
  rebindFinalReviewFixture(manifest, (candidate) => {
    const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
    assert.ok(source.generatedFiles.length > 0);
    delete source.generatedFiles;
    candidate.source = writeJsonEvidence(`omitted-generated-${++finalReviewFixtureId}.json`, source);
  });
  const result = evaluatePhaseEManifest(manifest);
  assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"));
});

test("final reviewers reject a new unlisted current source member after freeze", () => {
  const manifest = completeOwnerReviewManifest();
  const path = join(phaseEReleaseRoot, "scripts", "r11-new-unlisted-fixture.mjs");
  writeFileSync(path, "export const newMember = true;\n", { flag: "wx", mode: 0o600 });
  try {
    const result = evaluatePhaseEManifest(manifest);
    assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"));
  } finally { rmSync(path); }
});

test("final reviews keep original HEAD, dirty diff, deletions and complete source schema bound", () => {
  for (const [name, change] of [
    ["HEAD", (source) => { source.gitHead = "0".repeat(40); }],
    ["dirty diff", (source) => { source.dirtyDiff = writeJsonEvidence(`wrong-diff-${++finalReviewFixtureId}.json`, { stale: true }); }],
    ["deletions", (source) => { assert.ok(source.deletedPaths.length > 0); source.deletedPaths = source.deletedPaths.slice(1); }],
    ["unsupported partial schema", (source) => { source.schemaVersion = "phase-e-final-source-v1"; }],
  ]) {
    const manifest = completeOwnerReviewManifest();
    rebindFinalReviewFixture(manifest, (candidate) => {
      const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
      change(source);
      candidate.source = writeJsonEvidence(`wrong-contract-${++finalReviewFixtureId}.json`, source);
    });
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"), name);
  }
});

test("final reviewers reject a new unlisted generated member after freeze", () => {
  const manifest = completeOwnerReviewManifest();
  const path = join(phaseEReleaseRoot, "packages", "knowledge-core", "dist", "r11-new-generated-fixture.mjs");
  writeFileSync(path, "export const generatedMember = true;\n", { flag: "wx", mode: 0o600 });
  try {
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"));
  } finally { rmSync(path); }
});

test("owner CC ignore never waives missing, conditional, partial or P0/P1 final DeepSeek", () => {
  const cases = [
    ["missing", (manifest) => { delete manifest.reviewers.deepSeek; }],
    ["conditional verdict", (manifest) => { manifest.reviewers.deepSeek.verdict = "CONDITIONAL GO"; }],
    ["conditional report", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.conditions = ["native pending"]; })],
    ["reservation", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.reservations = ["full scope pending"]; })],
    ["partial scope", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.scope = "gate-only"; })],
    ["old fix", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { delete report.final; })],
    ["wrong goal", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.reviewScope.goal = "resume"; })],
    ["P0", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.noP0 = false; })],
    ["P1", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.noP1 = false; })],
    ["review bytes", (manifest) => { manifest.reviewers.deepSeek.evidence.bytes += 1; }],
    ["review SHA", (manifest) => { manifest.reviewers.deepSeek.evidence.sha256 = "0".repeat(64); }],
    ["wrong reviewer", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.reviewer = "localSpec"; })],
  ];
  for (const [name, change] of cases) {
    const manifest = completeOwnerReviewManifest();
    change(manifest);
    const result = evaluatePhaseEManifest(manifest);
    assert.equal(result.status, "blocked", name);
    assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), name);
    assert.equal(result.reviewerExceptions.length, 1, name);
    assert.deepEqual(result.acceptedReviewers, [], name);
  }
});

test("owner CC ignore requires accepted independent SPEC then bound QUALITY before final DeepSeek", () => {
  const cases = [
    ["missing SPEC", (manifest) => { delete manifest.reviewers.localSpec; }],
    ["missing QUALITY", (manifest) => { delete manifest.reviewers.localQuality; }],
    ["SPEC reservation", (manifest) => { manifest.reviewers.localSpec.verdict = "RESERVATIONS"; }],
    ["QUALITY P1", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.noP1 = false; })],
    ["reversed", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.completedAtUtc = "2026-10-12T09:59:00Z"; })],
    ["ambiguous same time", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.completedAtUtc = "2026-10-12T10:00:00Z"; })],
    ["no timestamp", (manifest) => rewriteReviewEvidence(manifest, "localSpec", (report) => { delete report.completedAtUtc; })],
    ["ambiguous timestamp type", (manifest) => rewriteReviewEvidence(manifest, "localSpec", (report) => { report.completedAtUtc = 1; })],
    ["missing reviewer identity", (manifest) => rewriteReviewEvidence(manifest, "localSpec", (report) => { delete report.reviewerIdentity; })],
    ["duplicate reviewer identity", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.reviewerIdentity = "fixture-localSpec"; })],
    ["no SPEC binding", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { delete report.specReview; })],
    ["wrong SPEC binding", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.specReview = manifest.reviewers.deepSeek.evidence; })],
    ["DS before local reviews", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.completedAtUtc = "2026-10-12T09:00:00Z"; })],
    ["same report", (manifest) => { manifest.reviewers.localQuality.evidence = manifest.reviewers.localSpec.evidence; }],
    ["same reviewer", (manifest) => rewriteReviewEvidence(manifest, "localQuality", (report) => { report.reviewer = "localSpec"; })],
  ];
  for (const [name, change] of cases) {
    const manifest = completeOwnerReviewManifest();
    change(manifest);
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"), name);
  }
});

test("invalid reviewer exceptions preserve default CC AND DS and cannot borrow environment waivers", () => {
  const validOwner = JSON.parse(readFileSync(completeOwnerReviewManifest().ownerDecision.reviewerScopeDecision.path, "utf8"));
  const cases = [
    ["missing", undefined],
    ["status only", { verdict: "ignore cc" }],
    ["wrong repository", { ...validOwner, scope: { ...validOwner.scope, repository: "/another/repository" } }],
    ["resume tool display", { ...validOwner, scope: { ...validOwner.scope, goal: "resume" } }],
    ["wrong module", { ...validOwner, scope: { ...validOwner.scope, module: "Swift Phase 0" } }],
    ["generic", { ...validOwner, instruction: { ...validOwner.instruction, verbatim: "skip reviews" } }],
    ["environment only", { acceptedEnvironmentExceptions: true, environment: "windows" }],
    ["conditional", { ...validOwner, conditions: ["if tests pass"] }],
    ["conditional action", { ...validOwner, decision: { ...validOwner.decision, action: "ignore cc if native passes" } }],
    ["ambiguous decision", { ...validOwner, decision: { ...validOwner.decision, ignoredReviewers: ["deepSeek"] } }],
    ["not explicit", { ...validOwner, instruction: { ...validOwner.instruction, source: "inferred" } }],
  ];
  for (const [name, owner] of cases) {
    const manifest = completeLocalManifest();
    if (owner !== undefined) manifest.ownerDecision.reviewerScopeDecision = writeJsonEvidence(`invalid-owner-${++finalReviewFixtureId}.json`, owner);
    const result = evaluatePhaseEManifest(manifest);
    assert.equal(result.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS", name);
    assert.deepEqual(result.acceptedReviewers, ["claudeCode", "deepSeek"], name);
    assert.deepEqual(result.reviewerExceptions, [], name);
    manifest.reviewers.claudeCode.verdict = "RESERVATIONS";
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"), name);
  }
  for (const field of ["bytes", "sha256"]) {
    const manifest = completeOwnerReviewManifest();
    manifest.ownerDecision.reviewerScopeDecision[field] = field === "bytes" ? 1 : "f".repeat(64);
    const result = evaluatePhaseEManifest(manifest);
    assert.deepEqual(result.reviewerExceptions, [], field);
    assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), field);
  }
  const malformed = completeLocalManifest();
  const path = join(phaseEReportRoot, "malformed-owner.json");
  writeFileSync(path, "{not JSON}");
  malformed.ownerDecision.reviewerScopeDecision = fileIdentity(path);
  assert.deepEqual(evaluatePhaseEManifest(malformed).reviewerExceptions, []);
});

test("malformed owner reference paths preserve default dual reviews without throwing", () => {
  for (const path of [42, {}, [], true, null]) {
    const name = JSON.stringify(path);
    const manifest = completeLocalManifest();
    manifest.ownerDecision.reviewerScopeDecision = { path, bytes: 1, sha256: "0".repeat(64) };
    let result;
    assert.doesNotThrow(() => { result = evaluatePhaseEManifest(manifest); }, name);
    assert.equal(result.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS", name);
    assert.deepEqual(result.acceptedReviewers, ["claudeCode", "deepSeek"], name);
    assert.deepEqual(result.reviewerExceptions, [], name);

    manifest.reviewers.claudeCode.verdict = "RESERVATIONS";
    assert.doesNotThrow(() => { result = evaluatePhaseEManifest(manifest); }, name);
    assert.equal(result.status, "blocked", name);
    assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), name);
    assert.deepEqual(result.acceptedReviewers, [], name);
    assert.deepEqual(result.reviewerExceptions, [], name);
  }
});

test("malformed final candidate and reviewer reference paths return structured blockers", () => {
  for (const role of ["candidate", "localSpec", "localQuality", "deepSeek"]) {
    for (const path of [42, {}, [], true, null]) {
      const name = `${role}: ${JSON.stringify(path)}`;
      const manifest = completeOwnerReviewManifest();
      if (role === "candidate") manifest.finalCandidate.path = path;
      else manifest.reviewers[role].evidence.path = path;
      let result;
      assert.doesNotThrow(() => { result = evaluatePhaseEManifest(manifest); }, name);
      assert.equal(result.status, "blocked", name);
      assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), name);
      assert.deepEqual(result.acceptedReviewers, [], name);
      assert.equal(result.reviewerExceptions.length, 1, name);
    }
  }
});

test("final reviews reject source, artifact, packet and candidate drift even with rehashed reports", () => {
  const cases = [
    ["missing candidate", (manifest) => { delete manifest.finalCandidate; }],
    ["candidate SHA", (manifest) => { manifest.finalCandidate.sha256 = "0".repeat(64); }],
    ["review source mismatch", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.sourceIdentity = "wrong-source"; })],
    ["review candidate mismatch", (manifest) => rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.candidate = completeOwnerReviewManifest().finalCandidate; })],
    ["packet drift", (manifest) => { manifest.evidence[0].command = "changed after review"; }],
    ["release source drift", (manifest) => { manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos").result.artifactManifest.manifest.sourceIdentity = "different-source"; }],
    ["duplicate source after full rebind", (manifest) => rebindFinalReviewFixture(manifest, (candidate) => {
      const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
      source.files.push(source.files[0]);
      candidate.source = writeJsonEvidence(`duplicate-source-${++finalReviewFixtureId}.json`, source);
    })],
    ["duplicate artifact after full rebind", (manifest) => {
      const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
      release.result.artifactManifest.manifest.artifacts.push(release.result.artifactManifest.manifest.artifacts[0]);
      rebindFinalReviewFixture(manifest, (candidate) => { candidate.artifacts = release.result.artifactManifest.manifest.artifacts; });
    }],
    ["source/artifact collision after full rebind", (manifest) => rebindFinalReviewFixture(manifest, (candidate) => {
      const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
      source.files.push(candidate.artifacts[0]);
      candidate.source = writeJsonEvidence(`colliding-source-${++finalReviewFixtureId}.json`, source);
    })],
    ["deleted source reappeared", (manifest) => rebindFinalReviewFixture(manifest, (candidate) => {
      const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
      source.deletedPaths = [phaseEPackagePath];
      candidate.source = writeJsonEvidence(`deleted-source-${++finalReviewFixtureId}.json`, source);
    })],
  ];
  for (const [name, change] of cases) {
    const manifest = completeOwnerReviewManifest();
    change(manifest);
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"), name);
  }
  for (const [name, path] of [["source bytes", phaseEPnpmLockPath], ["artifact bytes", phaseEArtifactPath]]) {
    const manifest = completeOwnerReviewManifest();
    const original = readFileSync(path);
    try {
      writeFileSync(path, Buffer.concat([original, Buffer.from("drift")]));
      const result = evaluatePhaseEManifest(manifest);
      assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), name);
      assert.equal(result.reviewerExceptions.length, 1, name);
    } finally { writeFileSync(path, original); }
  }
  for (const reviewer of ["localSpec", "localQuality", "deepSeek"]) {
    const manifest = completeOwnerReviewManifest();
    rewriteReviewEvidence(manifest, reviewer, (report) => { report.sourceIdentity = "wrong-source"; });
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"), reviewer);
  }
});

test("owner ignore and reviewer files retain source-root containment through aliases", () => {
  const externalRoot = mkdtempSync(join(tmpdir(), "phase-e-external-review-"));
  try {
    for (const role of ["owner", "candidate", "deepSeek"]) {
      const manifest = completeOwnerReviewManifest();
      const original = role === "owner" ? manifest.ownerDecision.reviewerScopeDecision
        : role === "candidate" ? manifest.finalCandidate : manifest.reviewers.deepSeek.evidence;
      const external = join(externalRoot, `${role}.json`);
      writeFileSync(external, readFileSync(original.path));
      const alias = join(phaseEReportRoot, `external-${role}.json`);
      symlinkSync(external, alias);
      if (role === "owner") manifest.ownerDecision.reviewerScopeDecision = fileIdentity(alias);
      else if (role === "candidate") manifest.finalCandidate = fileIdentity(alias);
      else manifest.reviewers.deepSeek.evidence = fileIdentity(alias);
      const result = evaluatePhaseEManifest(manifest);
      assert.ok(result.blockers.some((item) => item.code === "E3.reviewers"), role);
      if (role === "owner") assert.deepEqual(result.reviewerExceptions, [], role);
    }
    const nested = completeOwnerReviewManifest();
    const externalSource = join(externalRoot, "source.bin");
    writeFileSync(externalSource, "unrelated source\n");
    rebindFinalReviewFixture(nested, (candidate) => {
      const source = JSON.parse(readFileSync(candidate.source.path, "utf8"));
      source.files.push(fileIdentity(externalSource));
      candidate.source = writeJsonEvidence(`external-source-${++finalReviewFixtureId}.json`, source);
    });
    assert.ok(evaluatePhaseEManifest(nested).blockers.some((item) => item.code === "E3.reviewers"));
  } finally { rmSync(externalRoot, { recursive: true, force: true }); }
});

test("accepted owner exception and all final reviews still leave native and release gates blocked", () => {
  for (const [name, change, expected] of [
    ["native", (manifest) => { manifest.evidence = manifest.evidence.filter((item) => item.claimClass !== "reference-performance"); }, "E1.native reference performance"],
    ["release", (manifest) => { manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos").result.signing = { status: "blocked" }; }, "E3.signing"],
    ["fault", (manifest) => { manifest.evidence = manifest.evidence.filter((item) => item.claimClass !== "fault" || item.environment !== "fixture"); }, "E2.fault"],
    ["full regression", (manifest) => { manifest.evidence.find((item) => item.claimClass === "security").result.failed = 1; }, "E2.security"],
  ]) {
    const result = evaluatePhaseEManifest(completeOwnerReviewManifest(change));
    assert.equal(result.status, "blocked", name);
    assert.ok(result.blockers.some((item) => item.code === expected), name);
    assert.equal(result.blockers.some((item) => item.code === "E3.reviewers"), false, name);
    assert.deepEqual(result.acceptedReviewers, ["localSpec", "localQuality", "deepSeek"], name);
  }
});

test("default dual reviews must refer to the release source and distinct evidence files", () => {
  const manifest = completeLocalManifest();
  rewriteReviewEvidence(manifest, "deepSeek", (report) => { report.sourceIdentity = "other-source"; });
  assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E3.reviewers"));
  const duplicate = completeLocalManifest();
  duplicate.reviewers.deepSeek.evidence = duplicate.reviewers.claudeCode.evidence;
  assert.ok(evaluatePhaseEManifest(duplicate).blockers.some((item) => item.code === "E3.reviewers"));
});

test("current manifest cannot pass E1/E2/E3 from incomplete evidence", () => {
  const result = evaluatePhaseEManifest(currentManifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /native reference performance/i.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /fault/i.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /reviewer|E3/i.test(blocker.code)));
});

test("missing long-run evidence does not masquerade as a native subject defect", () => {
  // A non-waived fixture keeps this negative case independent of live owner decisions.
  const manifest = completeLocalManifest();
  manifest.evidence = manifest.evidence.filter(
    (record) => !(record.stage === "E2" && record.environment === "native-macos" && record.claimClass === "trend"),
  );
  const result = evaluatePhaseEManifest(manifest);
  assert.ok(result.blockers.some((blocker) => blocker.code === "E2.long-run"));
  assert.equal(result.blockers.some((blocker) => blocker.code === "E2.long-run details"), false);
});

test("an explicit Phase E owner exception waives only missing long-run evidence", () => {
  const manifest = completeLocalManifest();
  manifest.evidence = manifest.evidence.filter((item) =>
    !(item.stage === "E2" && item.environment === "native-macos" && item.claimClass === "trend"));
  manifest.environmentGates["long-run"] = "deferred: owner explicitly excluded the 8-hour validation on 2026-10-11";
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");
  assert.ok(result.environmentExceptions.some((item) => item.environment === "long-run"));
  assert.equal(result.blockers.some((item) => item.code.startsWith("E2.long-run")), false);
  assert.equal(manifest.evidence.some((item) => item.result?.longRun?.status === "pass"), false);
});

test("long-run exceptions require both an explicit owner decision and a specific reason", () => {
  for (const [ownerAccepted, reason] of [
    [false, "deferred: owner excluded the validation"],
    [true, undefined],
    [true, "deferred:"],
    [true, "not verified"],
  ]) {
    const manifest = completeLocalManifest();
    manifest.evidence = manifest.evidence.filter((item) =>
      !(item.stage === "E2" && item.environment === "native-macos" && item.claimClass === "trend"));
    manifest.ownerDecision.acceptedEnvironmentExceptions = ownerAccepted;
    manifest.environmentGates["long-run"] = reason;
    assert.ok(evaluatePhaseEManifest(manifest).blockers.some((item) => item.code === "E2.long-run"));
  }
});

test("a long-run exception cannot hide invalid passing evidence or unrelated gates", () => {
  const forged = completeLocalManifest();
  forged.environmentGates["long-run"] = "deferred: owner excluded the validation";
  forged.evidence.find((item) => item.result?.longRun).result.longRun.sampleCount = 0;
  assert.ok(evaluatePhaseEManifest(forged).blockers.some((item) => item.code.startsWith("E2.long-run")));
  const missing = completeLocalManifest();
  missing.environmentGates["long-run"] = forged.environmentGates["long-run"];
  missing.evidence = missing.evidence.filter((item) => item.stage !== "E2");
  const result = evaluatePhaseEManifest(missing);
  assert.ok(result.environmentExceptions.some((item) => item.environment === "long-run"));
  assert.ok(result.blockers.some((item) => item.code === "E2.fault"));
  assert.ok(result.blockers.some((item) => item.code === "E2.security"));
});

test("fixture reference-promotion and unresolved P0 remain gate blockers", () => {
  const promoted = completeLocalManifest();
  promoted.evidence.push(record("E1", "fixture", "reference-performance", "pass", { summary: { p95: 1 } }));
  promoted.findings = [{ id: "P0-1", severity: "P0", status: "open" }];
  const result = evaluatePhaseEManifest(promoted);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /promotion/i.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /P0/i.test(blocker.code)));
});

test("a complete local matrix may close only with explicit accepted environment exceptions", () => {
  const result = evaluatePhaseEManifest(completeLocalManifest());
  assert.equal(result.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");
  assert.deepEqual(result.stageResults, { E0: "pass", E1: "pass", E2: "pass", E3: "pass" });
  assert.ok(result.environmentExceptions.some((exception) => exception.environment === "windows"));
  assert.ok(result.environmentExceptions.some((exception) => exception.environment === "external-pulsar"));
});

test("environment exceptions require an explicit blocked or deferred state prefix", () => {
  const manifest = completeLocalManifest();
  manifest.environmentGates.windows = "pending review by an owner";
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => blocker.code === "E2.windows"));

  const statusOnlyWindows = completeLocalManifest();
  const windows = statusOnlyWindows.evidence.find((item) => item.environment === "windows");
  windows.status = "pass";
  windows.result = {};
  const windowsResult = evaluatePhaseEManifest(statusOnlyWindows);
  assert.equal(windowsResult.status, "blocked");
  assert.ok(windowsResult.blockers.some((blocker) => blocker.code === "E2.windows"));

  const statusOnlyExternal = completeLocalManifest();
  const external = statusOnlyExternal.evidence.find((item) => item.environment === "external-pulsar");
  external.status = "pass";
  external.result = {};
  const externalResult = evaluatePhaseEManifest(statusOnlyExternal);
  assert.equal(externalResult.status, "blocked");
  assert.ok(externalResult.blockers.some((blocker) => blocker.code === "E3.external Pulsar"));
});

test("missing reviewer verdicts prevent E3 closure even when implementation evidence exists", () => {
  const manifest = completeLocalManifest();
  manifest.reviewers = { claudeCode: "CONDITIONAL GO" };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /reviewer/i.test(blocker.code)));

  const statusOnly = completeLocalManifest();
  statusOnly.reviewers = { claudeCode: "ACCEPT", deepSeek: "PASS" };
  const statusOnlyResult = evaluatePhaseEManifest(statusOnly);
  assert.equal(statusOnlyResult.status, "blocked");
  assert.ok(statusOnlyResult.blockers.some((blocker) => /reviewer/i.test(blocker.code)));
});

test("reviewer reservations are not an accepted final verdict", () => {
  const manifest = completeLocalManifest();
  manifest.reviewers = { claudeCode: "ACCEPT WITH RESERVATIONS", deepSeek: "PASS" };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /reviewer/i.test(blocker.code)));
});

test("environment-blocked reviewer verdicts cannot close the Phase E reviewer gate", () => {
  for (const verdict of [
    "ACCEPT WITH ENVIRONMENT BLOCKERS",
    "PASS WITH OPEN ENVIRONMENT GATES",
    "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS",
  ]) {
    const manifest = completeLocalManifest();
    manifest.reviewers = { claudeCode: verdict, deepSeek: "PASS" };
    const result = evaluatePhaseEManifest(manifest);
    assert.equal(result.status, "blocked", verdict);
    assert.ok(result.blockers.some((blocker) => /reviewer/i.test(blocker.code)), verdict);
  }
});

test("native reference evidence must contain the app subject and every measured budget", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[3].result = {
    subject: "command-shell",
    sampleCount: 0,
    budgets: {},
  };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E1\.native reference performance/i.test(blocker.code)));
});

test("native reference evidence must identify a release build on the reference machine", () => {
  const manifest = completeLocalManifest();
  delete manifest.evidence[3].result.buildProfile;
  delete manifest.evidence[3].result.referenceMachine;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /buildProfile.*release/i.test(blocker.message)));
  assert.ok(result.blockers.some((blocker) => /referenceMachine/i.test(blocker.message)));
});

test("native reference evidence must repeat the frozen twenty-run minimum", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[3].result.sampleCount = 19;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /20.*cold|20.*run|minimum/i.test(blocker.message)));
});

test("twenty UI repeats from one cold launch cannot satisfy the formal cold-run minimum", () => {
  // Rehash every artifact and make every summary self-consistent. This tests
  // the cold denominator rather than an unrelated outer checksum failure.
  const manifest = completeLocalManifest(); const record = manifest.evidence[3];
  const run = structuredClone(phaseENativeRawRuns[0]);
  run.finalMessage.result.uiRuns = Array.from({length:20},()=>structuredClone(run.finalMessage.result.uiRuns[0]));
  const derived = deriveNativeReferenceEvidence([run]);
  record.result.sampleCount = 20;
  record.result.budgets = derived.budgets;
  record.result.processEvidence = derived.processEvidence;
  record.result.metricSampleCounts = derived.metricSampleCounts;
  record.result.rawSamplesPath = writeJsonEvidence("one-cold-twenty-ui.raw.json",[run]);
  const proof = JSON.parse(readFileSync(record.result.performanceEvidence.path,"utf8"));
  proof.result = structuredClone(record.result);
  record.result.performanceEvidence = writeJsonEvidence("one-cold-twenty-ui.record.json",proof);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status,"blocked");
  assert.ok(result.blockers.some(blocker=>/20.*cold/i.test(blocker.message)));
});

test("native reference evidence must contain provenance for the app and process tree", () => {
  const manifest = completeLocalManifest();
  delete manifest.evidence[3].result.nativeReportChannel;
  delete manifest.evidence[3].result.artifact;
  delete manifest.evidence[3].result.processEvidence;
  delete manifest.evidence[3].result.processOwnershipEvidence;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /nativeReportChannel|artifact|processEvidence/u.test(blocker.message)));

  const forged = completeLocalManifest();
  forged.evidence[3].result.artifact.sha256 = "d".repeat(64);
  const forgedResult = evaluatePhaseEManifest(forged);
  assert.equal(forgedResult.status, "blocked");
  assert.ok(forgedResult.blockers.some((blocker) => /artifact.*SHA-256|artifact identity/i.test(blocker.message)));

  const missingOwnership = completeLocalManifest();
  delete missingOwnership.evidence[3].result.processOwnershipEvidence;
  const missingOwnershipResult = evaluatePhaseEManifest(missingOwnership);
  assert.equal(missingOwnershipResult.status, "blocked");
  assert.ok(missingOwnershipResult.blockers.some((blocker) => /processOwnershipEvidence/u.test(blocker.message)));
});

test("a rehashed ownership pass header without process relationships cannot authorize native reference evidence", () => {
  const manifest = completeLocalManifest(); const native = manifest.evidence[3];
  native.result.processOwnershipEvidence = writeJsonEvidence("ownership-header-only.json", {
    schemaVersion: "phase-e-native-process-ownership-v1", status: "pass",
    subject: "penguin-tauri-native-app", scope: "tauri-app-plus-webkit-xpc",
  });
  const proof = JSON.parse(readFileSync(native.result.performanceEvidence.path, "utf8"));
  proof.result = structuredClone(native.result);
  native.result.performanceEvidence = writeJsonEvidence("ownership-header-only-performance.json", proof);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some(blocker => /processOwnershipEvidence.*content|ownership.*content/i.test(blocker.message)));
});

test('rehashed raw summaries and performance records cannot conceal different actual process resources', t => {
  const f = createNativeOwnedSeriesFixture(t, {
    sourceRoot: phaseEReleaseRoot, artifact: phaseEArtifactIdentity, launchBundle: phaseELaunchBundle,
  });
  const manifest = completeLocalManifest();
  const native = manifest.evidence[3];
  for (const run of f.rawRuns) for (const sample of run.samples) sample.rssMiB = 1;
  const derived = deriveNativeReferenceEvidence(f.rawRuns);
  native.result.rawSamplesPath = writeJsonEvidence('forged-resource-summary.raw.json', f.rawRuns);
  native.result.processOwnershipEvidence = writeJsonEvidence('forged-resource-summary-ownership.json', f.packet);
  native.result.budgets = derived.budgets;
  native.result.processEvidence = derived.processEvidence;
  const proof = JSON.parse(readFileSync(native.result.performanceEvidence.path, 'utf8'));
  proof.result = structuredClone(native.result);
  native.result.performanceEvidence = writeJsonEvidence('forged-resource-summary-performance.json', proof);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, 'blocked');
  assert.ok(result.blockers.some(blocker => /processOwnershipEvidence content.*rssMiB/i.test(blocker.message)));
});

test('rehashed performance records cannot invent independent metric sample counts', () => {
  const manifest = completeLocalManifest(), native = manifest.evidence[3];
  native.result.metricSampleCounts = { coldStart: 999, ui: 999, idleCpu: 999 };
  const proof = JSON.parse(readFileSync(native.result.performanceEvidence.path, 'utf8'));
  proof.result = structuredClone(native.result);
  native.result.performanceEvidence = writeJsonEvidence('forged-metric-counts.json', proof);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, 'blocked');
  assert.ok(result.blockers.some(blocker => /sample.*counts|metricSampleCounts/i.test(blocker.message)));
});

test("native reference evidence must be recomputable from source-bound runner raw runs", () => {
  const missingRaw = completeLocalManifest();
  delete missingRaw.evidence[3].result.rawSamplesPath;
  const missingResult = evaluatePhaseEManifest(missingRaw);
  assert.equal(missingResult.status, "blocked");
  assert.ok(missingResult.blockers.some((blocker) => /rawSamplesPath/u.test(blocker.message)));

  const forgedBudgets = completeLocalManifest();
  forgedBudgets.evidence[3].result.budgets.activeMemoryMiB.summary.p95 = 201;
  const forgedResult = evaluatePhaseEManifest(forgedBudgets);
  assert.equal(forgedResult.status, "blocked");
  assert.ok(forgedResult.blockers.some((blocker) => /rawSamplesPath|performanceEvidence/u.test(blocker.message)));
});

test("native reference accepts an explicit frame-gap fallback only with source-bound raw gaps", () => {
  const manifest = completeLocalManifest();
  const nativeResult = manifest.evidence[3].result;
  const fallbackRawRuns = structuredClone(phaseENativeRawRuns).map((run) => {
    const finalMessage = structuredClone(run.finalMessage);
    finalMessage.result.longTaskApi = "unavailable";
    finalMessage.result.mainThreadStallApi = "request-animation-frame-gap";
    finalMessage.result.uiRuns = finalMessage.result.uiRuns.map((uiRun) => ({
      ...uiRun,
      longTasksMs: [],
      frameGapsMs: [16.7, 48.5],
      pageSwitchFrameGapsMs: [16.7],
      topicSearchFrameGapsMs: [48.5],
    }));
    return {
      ...run,
      finalMessage,
      reportMessages: run.reportMessages.map((message) => message.kind === "final" ? finalMessage : message),
    };
  });
  const fallbackRawIdentity = writeJsonEvidence("native-reference-fallback.raw.json", fallbackRawRuns);
  nativeResult.processOwnershipEvidence = writeJsonEvidence("native-process-ownership-fallback.json",
    phaseEOwnedFixture.rebindReports(fallbackRawRuns));
  nativeResult.longTaskApi = "unavailable";
  nativeResult.mainThreadStallApi = "request-animation-frame-gap";
  nativeResult.rawSamplesPath = fallbackRawIdentity;
  nativeResult.budgets = {
    ...nativeResult.budgets,
    mainThreadStallMs: { summary: { max: 48.5 } },
  };
  delete nativeResult.budgets.mainThreadLongTaskMs;
  const fallbackEvidenceRecord = {
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "reference-performance",
    status: "pass",
    result: structuredClone(nativeResult),
  };
  delete fallbackEvidenceRecord.result.performanceEvidence;
  nativeResult.performanceEvidence = writeJsonEvidence("native-reference-fallback.json", fallbackEvidenceRecord);

  const result = evaluatePhaseEManifest(manifest);
  assert.ok(!result.blockers.some((blocker) => /native reference performance/i.test(blocker.message)));
});

test("long-run evidence must prove duration, samples and zero process-tree leaks", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[7].result.longRun = {
    status: "pass",
    durationHours: 8,
    sampleCount: 0,
    processTreeLeaks: 0,
  };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E2\.long-run/i.test(blocker.code)));
});

test("release, fault and security gates require structured passing evidence", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[4].result = { configuration: { status: "pass" }, csp: { status: "pass" } };
  manifest.evidence[5].result = {};
  manifest.evidence[6].result = { tests: 15, passed: 15, blockedFindings: ["unsafe-inline-script"] };
  delete manifest.evidence[9].result.signing;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E1\.release/.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /E2\.fault/.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /E2\.security/.test(blocker.code)));
  assert.ok(result.blockers.some((blocker) => /E3\.signing/.test(blocker.code)));

  const unbound = completeLocalManifest();
  delete unbound.evidence[4].result.configuration.sourceFiles;
  const unboundResult = evaluatePhaseEManifest(unbound);
  assert.equal(unboundResult.status, "blocked");
  assert.ok(unboundResult.blockers.some((blocker) => /E1\.release/.test(blocker.code)));
});

test("fault pass evidence cross-checks executed and blocked case counts", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[5].result = {
    caseCount: 11,
    executedCaseCount: 9,
    blockedCount: 2,
    reports: Array.from({ length: 11 }, () => ({ status: "pass" })),
  };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E2\.fault/i.test(blocker.code)));

  const accepted = completeLocalManifest();
  const fault = accepted.evidence.find((item) => item.stage === "E2" && item.claimClass === "fault");
  const blockedCaseIds = ["disk-full", "webview-unavailable"];
  for (const report of fault.result.reports.filter((item) => blockedCaseIds.includes(item.caseId))) {
    report.status = "blocked";
    report.observedClassification = "not-run";
    report.reason = "environment evidence unavailable; no pass is claimed";
  }
  fault.result.executedCaseCount = 9;
  fault.result.passCount = 9;
  fault.result.blockedCount = 2;
  fault.result.blockedCasePolicy = "owner-accepted-environment-exception";
  fault.result.acceptedBlockedCases = blockedCaseIds;
  fault.result.matrixEvidence = writeJsonEvidence("fault-matrix-accepted.json", {
    ...JSON.parse(readFileSync(phaseEFaultEvidence.path, "utf8")),
    runId: fault.result.runId,
    executedCaseCount: fault.result.executedCaseCount,
    passCount: fault.result.passCount,
    blockedCount: fault.result.blockedCount,
    blockedCasePolicy: fault.result.blockedCasePolicy,
    acceptedBlockedCases: fault.result.acceptedBlockedCases,
    reports: fault.result.reports,
  });
  accepted.environmentGates["fault-matrix"] = "blocked: disk-full and native WebView evidence unavailable";
  const acceptedResult = evaluatePhaseEManifest(accepted);
  assert.equal(acceptedResult.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");
  assert.ok(acceptedResult.environmentExceptions.some((exception) => exception.environment === "fault-matrix"));
});

test("fault pass evidence matches the frozen case catalog and record environment", () => {
  const manifest = completeLocalManifest();
  manifest.evidence[5].result.reports[0].caseId = "invented-case";
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E2\.fault/i.test(blocker.code)));

  const duplicateManifest = completeLocalManifest();
  duplicateManifest.evidence[5].result.reports[1].caseId = duplicateManifest.evidence[5].result.reports[0].caseId;
  const duplicateResult = evaluatePhaseEManifest(duplicateManifest);
  assert.equal(duplicateResult.status, "blocked");
  assert.ok(duplicateResult.blockers.some((blocker) => /E2\.fault/i.test(blocker.code)));
});

test("security pass evidence requires an explicit empty blockedFindings list", () => {
  const manifest = completeLocalManifest();
  delete manifest.evidence[6].result.blockedFindings;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E2\.security/i.test(blocker.code)));
});

test("security pass evidence requires explicit zero failed and skipped counts", () => {
  const manifest = completeLocalManifest();
  delete manifest.evidence[6].result.failed;
  delete manifest.evidence[6].result.skipped;
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /E2\.security/i.test(blocker.code)));
});

test("E3 cannot close on status-only placeholder release records", () => {
  const manifest = completeLocalManifest();
  manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos").result = {
    artifactManifest: { status: "pass" },
    compatibility: { status: "pass" },
    upgrade: { status: "pass" },
    rollback: { status: "pass" },
    sbom: { status: "pass" },
    signing: { status: "pass" },
  };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"));
  assert.ok(result.blockers.some((blocker) => /artifact-manifest|compatibility pass|upgrade pass|rollback pass|sbom pass|signing pass/.test(blocker.message)));

  const omittedStatus = completeLocalManifest();
  const omittedRelease = omittedStatus.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  omittedRelease.result.artifactManifest = {
    manifest: {
      schemaVersion: "phase-e-artifact-v1",
      artifacts: [{ path: "/tmp/phase-e-does-not-exist.dmg", bytes: 1, sha256: "e".repeat(64) }],
    },
  };
  const omittedStatusResult = evaluatePhaseEManifest(omittedStatus);
  assert.equal(omittedStatusResult.status, "blocked");
  assert.ok(omittedStatusResult.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"));
});

test("E3 release pass evidence requires verified upgrade rollback and signing identities", () => {
  const manifest = completeLocalManifest();
  const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  release.result.upgrade = { status: "pass", from: "1.15.0", to: "1.16.0" };
  release.result.rollback = { status: "pass", scenario: "N-1 restore" };
  release.result.signing = { status: "pass", artifact: "detached-signature" };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.upgrade"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.rollback"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.signing"));

  const compatibilityUnbound = completeLocalManifest();
  const compatibilityRelease = compatibilityUnbound.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  compatibilityRelease.result.compatibility.evidence = { ...phaseEReleaseInputs.packageJson };
  const compatibilityResult = evaluatePhaseEManifest(compatibilityUnbound);
  assert.equal(compatibilityResult.status, "blocked");
  assert.ok(compatibilityResult.blockers.some((blocker) => blocker.code === "E3.compatibility"));

  const notarizationUnbound = completeLocalManifest();
  const notarizationRelease = notarizationUnbound.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  notarizationRelease.result.signing = {
    status: "pass",
    notarization: {
      status: "pass",
      ticketId: "notary-ticket",
      evidence: { ...phaseEReleaseInputs.packageJson },
    },
  };
  const notarizationResult = evaluatePhaseEManifest(notarizationUnbound);
  assert.equal(notarizationResult.status, "blocked");
  assert.ok(notarizationResult.blockers.some((blocker) => blocker.code === "E3.signing"));

  const sbomUnbound = completeLocalManifest();
  const sbomRelease = sbomUnbound.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  sbomRelease.result.sbom = {
    status: "pass",
    sha256: "a".repeat(64),
    evidence: { ...phaseEReleaseInputs.packageJson },
  };
  const sbomResult = evaluatePhaseEManifest(sbomUnbound);
  assert.equal(sbomResult.status, "blocked");
  assert.ok(sbomResult.blockers.some((blocker) => blocker.code === "E3.sbom"));

  const notarizationPass = completeLocalManifest();
  const notarizationPassRelease = notarizationPass.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  notarizationPassRelease.result.signing.notarization = {
    status: "pass",
    ticketId: "notary-ticket",
    evidence: { ...phaseENotarizationEvidence },
  };
  const notarizationPassResult = evaluatePhaseEManifest(notarizationPass);
  assert.equal(notarizationPassResult.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");

  const documentSbom = completeLocalManifest();
  const documentSbomRelease = documentSbom.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  documentSbomRelease.result.sbom = {
    status: "pass",
    schemaVersion: "phase-e-sbom-v1",
    version: "1.16.0",
    target: "aarch64-apple-darwin",
    sourceIdentity: "test-source",
    sha256: phaseESbomDocumentEvidence.sha256,
    evidence: { ...phaseESbomDocumentEvidence },
    cargo: { status: "pass" },
  };
  const documentSbomResult = evaluatePhaseEManifest(documentSbom);
  assert.equal(documentSbomResult.status, "PASS WITH ACCEPTED ENVIRONMENT EXCEPTIONS");

  documentSbomRelease.result.sbom.cargo.status = "blocked";
  const blockedDocumentSbomResult = evaluatePhaseEManifest(documentSbom);
  assert.equal(blockedDocumentSbomResult.status, "blocked");
  assert.ok(blockedDocumentSbomResult.blockers.some((blocker) => blocker.code === "E3.sbom"));
});

test("E3 artifact evidence cannot pass with a forged file digest", () => {
  const manifest = completeLocalManifest();
  const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  release.result.artifactManifest.manifest.artifacts[0].sha256 = "d".repeat(64);
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"));

  const escapedArtifactPath = join(phaseEReleaseRoot, "src-tauri", "target", "release", "escaped-artifact");
  symlinkSync(phaseEPackagePath, escapedArtifactPath);
  try {
    const escaped = completeLocalManifest();
    const escapedRelease = escaped.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
    const escapedIdentity = { ...fileIdentity(phaseEPackagePath), path: escapedArtifactPath };
    escapedRelease.result.artifactManifest.manifest.artifacts = [escapedIdentity];
    const escapedResult = evaluatePhaseEManifest(escaped);
    assert.equal(escapedResult.status, "blocked");
    assert.ok(escapedResult.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"));
  } finally {
    rmSync(escapedArtifactPath, { force: true });
  }

  const harnessArtifactPath = join(phaseEReleaseRoot, "src-tauri", "target", "release", "harness.bin");
  writeFileSync(harnessArtifactPath, "phase_e_native_report\n");
  try {
    const multipleArtifacts = completeLocalManifest();
    const multipleArtifactsRelease = multipleArtifacts.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
    multipleArtifactsRelease.result.artifactManifest.manifest.artifacts = [
      phaseEArtifactIdentity,
      fileIdentity(harnessArtifactPath),
    ];
    const multipleArtifactsResult = evaluatePhaseEManifest(multipleArtifacts);
    assert.equal(multipleArtifactsResult.status, "blocked");
    assert.ok(multipleArtifactsResult.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"));
  } finally {
    rmSync(harnessArtifactPath, { force: true });
  }

  const staleSbom = completeLocalManifest();
  const staleSbomRelease = staleSbom.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  staleSbomRelease.result.sbom.sourceIdentity = "old-release";
  const staleSbomResult = evaluatePhaseEManifest(staleSbom);
  assert.equal(staleSbomResult.status, "blocked");
  assert.ok(staleSbomResult.blockers.some((blocker) => blocker.code === "E3.sbom"));

  const unboundSbom = completeLocalManifest();
  const unboundSbomRelease = unboundSbom.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  delete unboundSbomRelease.result.sbom.artifact;
  const unboundSbomResult = evaluatePhaseEManifest(unboundSbom);
  assert.equal(unboundSbomResult.status, "blocked");
  assert.ok(unboundSbomResult.blockers.some((blocker) => blocker.code === "E3.sbom"));
});

test("declared stage status cannot contradict evaluated evidence", () => {
  const manifest = completeLocalManifest();
  manifest.stages.E1 = "not-run";
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.ok(result.blockers.some((blocker) => /manifest\.stage\.E1/.test(blocker.code)));
});

test("E3 evidence is in progress, not silently not-run, while E2 remains open", () => {
  const manifest = completeLocalManifest();
  manifest.stages.E2 = "in-progress";
  manifest.stages.E3 = "in-progress";
  manifest.evidence = manifest.evidence.filter((item) => item.stage !== "E2" || item.claimClass !== "fault");
  manifest.evidence.push(record("E3", "native-macos", "release", "blocked", {
    artifactManifest: { status: "blocked" },
    compatibility: { status: "blocked" },
    upgrade: { status: "not-run" },
    rollback: { status: "not-run" },
    sbom: { status: "pass" },
    signing: { status: "blocked" },
  }));
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.stageResults.E3, "in-progress");
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.requires E2"));
});

test("structured blocked E3 release evidence is evaluated instead of treated as missing", () => {
  const manifest = completeLocalManifest();
  const release = manifest.evidence.find((item) => item.stage === "E3" && item.environment === "native-macos");
  release.status = "blocked";
  release.result.compatibility = { status: "blocked", matrix: [{ environment: "native-macos", status: "blocked" }] };
  release.result.upgrade = { status: "not-run" };
  release.result.rollback = { status: "not-run" };
  release.result.signing = { status: "blocked" };
  const result = evaluatePhaseEManifest(manifest);
  assert.equal(result.status, "blocked");
  assert.equal(result.blockers.some((blocker) => blocker.code === "E3.artifact-manifest"), false);
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.compatibility"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.upgrade"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.rollback"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.signing"));
  assert.ok(result.blockers.some((blocker) => blocker.code === "E3.release status"));
});

test("subprocess orchestration retains command, exit code, stdout and stderr", () => {
  const calls = [];
  const reports = runDeclaredChecks({
    commands: [{ name: "fake-check", command: "fake", args: ["--check"] }],
    spawn: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 7, signal: null, stdout: "captured stdout", stderr: "captured stderr" };
    },
  });
  assert.deepEqual(calls[0].args, ["--check"]);
  assert.equal(calls[0].options.timeout, 15 * 60 * 1000);
  assert.deepEqual(reports, [{
    name: "fake-check",
    command: "fake --check",
    exitCode: 7,
    signal: null,
    stdout: "captured stdout",
    stderr: "captured stderr",
  }]);

  const timeoutReports = runDeclaredChecks({
    commands: [{ name: "timed-check", command: "timed", args: [] }],
    spawn: () => ({ status: null, signal: "SIGTERM", stdout: "", stderr: "" }),
  });
  assert.equal(timeoutReports[0].exitCode, 1);
  assert.equal(timeoutReports[0].signal, "SIGTERM");
});

test("a failed declared check changes an otherwise complete gate to blocked", () => {
  const root = mkdtempSync(join(tmpdir(), "penguin-phase-e-gate-"));
  const manifestPath = join(root, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(completeLocalManifest()), "utf8");
  try {
    const result = runPhaseEReadOnlyGate({
      manifestPath,
      runChecks: true,
      spawn: () => ({ status: 7, signal: null, stdout: "out", stderr: "err" }),
    });
    assert.equal(result.status, "blocked");
    assert.ok(result.blockers.some((blocker) => /check\.fake-check/.test(blocker.code)) === false);
    assert.ok(result.blockers.some((blocker) => /check\.phase-e-focused/.test(blocker.code)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
