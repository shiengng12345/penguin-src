import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (relativePath) => readFileSync(join(root, relativePath), "utf8");
const progress = read("docs/pulsar-panel-progress.md");
const plan = read("docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE.md");
const spec = read("docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-product-spec.md");
const packageJson = JSON.parse(read("package.json"));
const evidence = JSON.parse(
  read("docs/superpowers/plans/2026-09-20-penguin-pulsar-panel-phaseE-evidence.json"),
);

test("Phase E manifest closes E0 and tracks E1 without promoting unavailable environments", () => {
  assert.equal(evidence.phase, "E");
  assert.equal(evidence.status, "e2-in-progress");
  assert.equal(evidence.verdict, "CONDITIONAL GO");
  assert.equal(evidence.stages.E0, "pass");
  assert.equal(evidence.stages.E1, "in-progress");
  assert.equal(evidence.stages.E2, "in-progress");
  assert.equal(evidence.stages.E3, "in-progress");
  assert.match(evidence.environmentGates["external-pulsar"], /deferred/i);
  assert.match(evidence.environmentGates.windows, /^deferred:.*owner.*unverified/i);
  assert.match(evidence.environmentGates["long-run"], /^deferred:.*owner.*0 hours/i);
  assert.equal(evidence.ownerDecision.acceptedEnvironmentExceptions, true);
  assert.deepEqual(evidence.ownerDecision.exceptionScope, ["long-run", "windows"]);
  const decisionReference = evidence.ownerDecision.evidence;
  const decisionBytes = readFileSync(join(root, decisionReference.path));
  assert.equal(decisionBytes.byteLength, decisionReference.bytes);
  assert.equal(createHash("sha256").update(decisionBytes).digest("hex"), decisionReference.sha256);
  const decision = JSON.parse(decisionBytes);
  assert.equal(decision.phase, "E");
  assert.equal(decision.exactUserInstruction, "8 小时稳定性验证/Windows these 2 no need");
  assert.deepEqual(decision.exceptions.map((item) => item.requirementId), ["R7-E2-longrun", "R8-Windows"]);
  for (const item of decision.exceptions) {
    assert.equal(item.state, "owner-waived");
    assert.equal(item.requiredForThisGoal, false);
    assert.equal(item.verifiedPass, false);
  }
  assert.equal(decision.exceptions[0].actualHours, 0);
  assert.equal(decision.exceptions[1].actualRuntimeRuns, 0);
  assert.match(evidence.limitations.join("\n"), /not.*reference performance/i);
  assert.equal(evidence.evidence.length, 13);
  const findEvidence = (stage, environment, claimClass) => evidence.evidence.find(
    (record) => record.stage === stage && record.environment === environment && record.claimClass === claimClass,
  );
  assert.equal(findEvidence("E0", "fixture", "contract").status, "pass");
  assert.equal(findEvidence("E1", "fixture", "trend").status, "pass");
  assert.equal(findEvidence("E1", "chromium-stub", "trend").status, "pass");
  assert.equal(findEvidence("E1", "native-macos", "trend").status, "pass");
  assert.equal(findEvidence("E1", "native-macos", "release").status, "pass");
  const nativeReference = findEvidence("E1", "native-macos", "reference-performance");
  assert.equal(nativeReference.status, "blocked");
  assert.match(nativeReference.result.smoke.blockedReason, /longtask.*unsupported|processOwnershipScope.*WebKit.*XPC/i);
  assert.equal(nativeReference.result.launchMode, "launchservices-app");
  assert.equal(nativeReference.result.longTaskApi, "unavailable");
  assert.equal(nativeReference.result.mainThreadStallApi, "request-animation-frame-gap");
  assert.equal(nativeReference.result.smoke.rawRunCount, 1);
  assert.equal(nativeReference.result.processOwnershipScope, "tauri-app-ppid-descendants-only");
  assert.equal(findEvidence("E2", "fixture", "fault").status, "blocked");
  assert.equal(findEvidence("E2", "fixture", "security").status, "pass");
  assert.equal(findEvidence("E2", "native-macos", "trend").status, "not-run");
  assert.equal(findEvidence("E2", "windows", "fault").status, "blocked");
  assert.equal(findEvidence("E2", "fixture", "contract").result.ui.tests, 346);
  const e3Release = findEvidence("E3", "native-macos", "release");
  assert.equal(e3Release.status, "blocked");
  assert.equal(e3Release.result.artifactManifest.status, "pass");
  assert.equal(e3Release.result.artifactManifest.manifest.artifacts.length, 1);
  assert.equal(e3Release.result.sbom.status, "pass");
  assert.equal(e3Release.result.sbom.entries.length, 4);
  assert.equal(e3Release.result.sbom.artifact.sha256, e3Release.result.artifactManifest.manifest.artifacts[0].sha256);
  assert.equal(findEvidence("E3", "external-pulsar", "release").status, "deferred");
  const contract = findEvidence("E2", "fixture", "contract");
  assert.deepEqual(evidence.reviewers, { claudeCode: "RESERVATIONS", deepSeek: "RESERVATIONS" });
  assert.equal(contract.result.phaseEFocused.tests, 100);
  assert.equal(contract.result.phaseEFocused.passed, 100);
  assert.equal(contract.result.declaredChecks.failed, 0);
  assert.equal(contract.result.nodeFull.exitCode, 0);
  assert.equal(contract.result.brokerGate.status, "pass");
  assert.equal(contract.result.rust.status, "pass");
  assert.equal(contract.result.rust.exitCode, 0);
  assert.equal(contract.result.rust.passed, 519);
  assert.equal(contract.result.rust.ignored, 26);
  assert.match(progress, /authoritative current snapshot/i);
  assert.match(progress, /Phase E focused.*100\/100/);
  assert.match(progress, /519 passed \/ 26 ignored/);
});

test("Phase E plan freezes each gate and the evidence-layer boundary", () => {
  for (const stage of ["E0", "E1", "E2", "E3"]) assert.match(plan, new RegExp(`\\b${stage}\\b`));
  for (const layer of ["fixture", "chromium-stub", "native-macos", "windows", "external-pulsar"]) {
    assert.match(plan, new RegExp(layer));
  }
  assert.match(plan, /fixture.*cannot.*promote/i);
  assert.match(plan, /Phase D.*not.*Phase E.*豁免|Phase D.*accepted exception/i);
  assert.match(plan, /no.*publish|不自动.*发布/i);
  assert.match(plan, /broker:phase-e:benchmark/);
  assert.match(plan, /buildProfile.*release/i);
  assert.match(plan, /referenceMachine.*true/i);
  assert.match(plan, /Task 3b.*native Release/i);
  assert.match(plan, /requestAnimationFrame.*frame-gap/i);
  assert.match(plan, /mainThreadStallApi.*request-animation-frame-gap/i);
  assert.match(packageJson.scripts["broker:phase-e:native"], /broker-phase-e-native\.mjs/);
  assert.match(packageJson.scripts["broker:phase-e:native:run"], /broker-phase-e-native-run\.mjs/);
  assert.match(packageJson.scripts["broker:phase-e:evidence"], /broker-phase-e-release-evidence\.mjs/);
  assert.match(packageJson.scripts["broker:phase-e:gate"], /--run-checks/);
});

test("Phase E progress and product specification keep the required performance targets", () => {
  assert.match(progress, /Phase E.*E0 CLOSED/);
  assert.match(progress, /E1.*in.progress|E1.*fixture/i);
  assert.match(progress, /缓存与请求预算|性能.*发布/);
  for (const target of ["2 秒", "150 ms", "100 ms", "250 MiB", "450 MiB", "8 小时"]) {
    assert.match(spec, new RegExp(target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.match(spec, /性能报告、故障演练、安全回归、发布检查完整/);
  assert.equal(evidence.budgets.mainThreadLongTaskMs.metric, "max");
});
