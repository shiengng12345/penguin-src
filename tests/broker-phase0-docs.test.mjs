import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const ROOT = join(import.meta.dirname, "..");

function readRepoFile(path) {
  const absolutePath = join(ROOT, path);
  return existsSync(absolutePath) ? readFileSync(absolutePath, "utf8") : "";
}

function sectionBetween(document, startMarker, endMarker) {
  const start = document.indexOf(startMarker);
  assert.notEqual(start, -1, `missing section marker: ${startMarker}`);
  const end = endMarker ? document.indexOf(endMarker, start + startMarker.length) : document.length;
  assert.notEqual(end, -1, `missing section marker: ${endMarker}`);
  return document.slice(start, end);
}

function assertNoProducerPermissionInference(document) {
  assert.doesNotMatch(
    document,
    /binary(?: handshake)? (?:reachable|可达)[^\n|]*(?:therefore|因此|所以)[^\n|]*(?:can produce|canProduce|可生产|可发送)/i
  );
  assert.doesNotMatch(
    document,
    /canProduce[^\n|]*(?:means|表示|等于|代表)[^\n|]*(?:permission|权限|授权)/i
  );
  assert.doesNotMatch(
    document,
    /binary(?: handshake)? (?:reachable|可达)[^\n|]*(?:canProduce|can_produce)\s*(?:=|:|为)\s*(?:true|是)/i
  );
}

function matchingLine(document, pattern, label) {
  const line = document.split("\n").find((candidate) => pattern.test(candidate));
  assert.ok(line, `missing current D0 status line in ${label}`);
  return line;
}

function classifyD0RuntimeStatus(statusLine, label) {
  assert.doesNotMatch(statusLine, /\b(?:COMPLETE(?:D)?|CLOSED)\b/i, `${label} must use PASS, not closed/complete`);
  assert.doesNotMatch(statusLine, /(?:已关闭|均已关闭|已经关闭)/, `${label} must not claim D0 is closed`);

  const hasPass = /\bPASS(?:ED)?\b/i.test(statusLine);
  const hasNotSatisfied = /\bNOT SATISFIED\b/.test(statusLine);
  const hasPending = /\bPENDING\b/.test(statusLine);
  const hasNotRun = /\bNOT RUN\b/.test(statusLine);

  if (hasPass && !hasNotSatisfied && !hasPending && !hasNotRun) return "PASS";
  if (!hasPass && hasNotSatisfied && !hasPending && !hasNotRun) return "NOT SATISFIED";
  if (!hasPass && !hasNotSatisfied && hasPending && hasNotRun) return "PENDING / NOT RUN";
  assert.fail(`${label} must be PASS, pre-matrix PENDING / NOT RUN, or post-matrix NOT SATISFIED: ${statusLine}`);
}

const conformance = readRepoFile(
  "docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md"
);
const stage0 = readRepoFile(
  "docs/superpowers/plans/2026-09-16-penguin-pulsar-panel-stage0.md"
);
const progress = readRepoFile("docs/pulsar-panel-progress.md");
const phaseAPlan = readRepoFile(
  "docs/superpowers/plans/2026-09-17-penguin-pulsar-panel-phaseA.md"
);
const allowlist = readRepoFile("docs/api-allowlist.md");
const packageJson = JSON.parse(readRepoFile("package.json"));
const gateScript = readRepoFile("scripts/broker-d0-gate.mjs");
const compatibilityScript = readRepoFile("scripts/broker-phase0-gate.mjs");
const secureCompose = readRepoFile("infra/broker/docker-compose.secure.yml");

test("current D0 documents do not retain resolved B-01 or B-07 violations", () => {
  assert.doesNotMatch(conformance, /B-07.*❌.*违反/);
  assert.doesNotMatch(conformance, /B-01.*binary::read_without_ack.*存在但/);
  assert.doesNotMatch(conformance, /建议移出 lib/);
  assert.match(conformance, /B-09.*⏳.*SASE \/ 代理通路未验证/);
});

test("broker:gate is backed by the canonical D0 Stage 0 script", () => {
  assert.equal(packageJson.scripts["broker:gate"], "node scripts/broker-d0-gate.mjs");
  assert.match(stage0, /D0 \/ Stage 0/);
  assert.match(gateScript, /D0 \/ Stage 0/);
  assert.match(gateScript, /assertNoRecordedGateFailures\(results\)/);
  assert.match(
    compatibilityScript,
    /Compatibility path; canonical gate is D0 \/ Stage 0, not historical Phase 0\./
  );
  assert.match(compatibilityScript, /import "\.\/broker-d0-gate\.mjs";/);
});

test("current D0 documents point to the canonical gate and label old Phase 0 historical", () => {
  for (const [name, document] of [
    ["Stage 0", stage0],
    ["progress", progress],
    ["conformance", conformance],
  ]) {
    assert.match(document, /scripts\/broker-d0-gate\.mjs/, `${name} must link the canonical gate`);
    assert.doesNotMatch(
      document,
      /scripts\/broker-phase0-gate\.mjs/,
      `${name} must not use the compatibility path as current evidence`
    );
  }

  assert.match(progress, /旧 `Phase 0`.*历史证据/);
  assert.match(conformance, /旧文档中的 `Phase 0` 是历史验证阶段/);
});

test("the D0 gate table pins direct source and test evidence for D0-1 through D0-6", () => {
  const expectedRows = [
    /D0-1.*admin_rest\.rs.*stats_tests\.rs/,
    /D0-2.*capability\.rs.*broker_capability_discovery\.rs/,
    /D0-3.*wire_u64\.rs.*stats_tests\.rs.*internal_stats\.rs.*topic-detail\.ts/,
    /D0-4.*src-tauri\/src\/.*tests\/broker_binary\.rs/,
    /D0-5.*docs\/api-allowlist\.md.*2026-09-17/,
    /D0-6.*broker_secure_tls\.rs.*Tls\(.*AuthenticationError/,
  ];

  for (const expectedRow of expectedRows) {
    assert.match(stage0, expectedRow);
  }
  assert.match(allowlist, /最后按代码快照核对：2026-09-18/);
});

test("D0 capability wording separates reachability from Producer permission", () => {
  const wording = /binary handshake reachable; Producer permission not measured/;
  assert.match(progress, wording);
  assert.match(conformance, wording);

  const currentCapabilityEvidence = [
    sectionBetween(stage0, "## D0 / Stage 0 Gate（当前证据回填）", null),
    sectionBetween(progress, "### D0 / Stage 0", "### 旧 Console 控制塔"),
    sectionBetween(conformance, "## 1. 产品边界", "## 2. 已符合的部分"),
  ].join("\n");
  assertNoProducerPermissionInference(currentCapabilityEvidence);
});

test("Producer wording guard rejects contradictory current evidence", () => {
  assert.throws(
    () => assertNoProducerPermissionInference("binary handshake reachable therefore can produce")
  );
  assert.throws(
    () => assertNoProducerPermissionInference("canProduce means Producer permission")
  );
  assert.throws(
    () => assertNoProducerPermissionInference("binary reachable; canProduce=true")
  );
});

test("current D0 status separates delivered implementation from Task 5 runtime closure evidence", () => {
  const stage0Header = sectionBetween(stage0, "# D0 / Stage 0", "## Global Constraints");
  const stage0Gate = sectionBetween(stage0, "## D0 / Stage 0 Gate（当前证据回填）", null);
  const progressStatus = sectionBetween(
    progress,
    "## 1. 当前状态总览",
    "## 2. 证据分类：当前 focused evidence 与历史 full-matrix snapshot"
  );
  const conformanceStatus = sectionBetween(
    conformance,
    "## 进度总览",
    "### D0 / Stage 0 交付清单"
  );

  assert.match(stage0Header, /实现状态.*DELIVERED/);

  const statuses = [
    classifyD0RuntimeStatus(
      matchingLine(stage0Header, /运行时关闭状态/, "Stage 0"),
      "Stage 0"
    ),
    classifyD0RuntimeStatus(
      matchingLine(progressStatus, /`D0 \/ Stage 0` 合规与本机安全模拟/, "progress"),
      "progress"
    ),
    classifyD0RuntimeStatus(
      matchingLine(conformanceStatus, /\*\*D0 \/ Stage 0\*\*/, "conformance"),
      "conformance"
    ),
  ];
  assert.equal(new Set(statuses).size, 1, `D0 status documents disagree: ${statuses.join(", ")}`);

  assert.match(stage0Gate, /当前 canonical live matrix.*(?:PASS|NOT RUN|NOT SATISFIED).*Task 5|当前 canonical live matrix.*Task 5.*(?:PASS|NOT SATISFIED)/);
  assert.doesNotMatch(stage0Gate, /最终状态.*Complete/);
  assert.doesNotMatch(progressStatus, /D0 \/ Stage 0.*已关闭/);
  assert.doesNotMatch(conformanceStatus, /D0 \/ Stage 0.*均已关闭/);
});

test("D0 status guard accepts pure PASS and rejects contradictory closure claims", () => {
  assert.equal(classifyD0RuntimeStatus("runtime closure PASS", "mutation"), "PASS");
  assert.throws(() => classifyD0RuntimeStatus("D0 / Stage 0 已关闭", "mutation"));
  assert.throws(() => classifyD0RuntimeStatus("runtime closure COMPLETE", "mutation"));
  assert.throws(() => classifyD0RuntimeStatus("runtime closure NOT SATISFIED; PASS", "mutation"));
  assert.throws(() => classifyD0RuntimeStatus("runtime closure COMPLETE; NOT SATISFIED", "mutation"));
  assert.throws(() => classifyD0RuntimeStatus("runtime closure CLOSED; NOT SATISFIED", "mutation"));
  assert.throws(
    () => classifyD0RuntimeStatus("runtime closure PENDING / NOT RUN; NOT SATISFIED", "mutation")
  );
});

test("progress separates D0 direct TLS from supplemental shipped-adapter evidence", () => {
  const d0Evidence = sectionBetween(progress, "### D0 / Stage 0", "### 旧 Console 控制塔");
  const phaseAEvidence = sectionBetween(progress, "### Phase A ——", "### Phase B ——");

  assert.match(d0Evidence, /broker_secure_tls.*direct Pulsar client/s);
  assert.match(d0Evidence, /不证明 shipped binary adapter/);
  assert.match(phaseAEvidence, /broker_phase_a_binary.*shipped binary adapter.*本机 supplemental/s);
  assert.match(phaseAEvidence, /整体 gate.*NOT PASSED/);
  assert.doesNotMatch(
    progress,
    /不能证明以下事项：[\s\S]*?- shipped binary 已带 JWT、TLS CA 和 hostname 校验/
  );
});

test("Phase A documents do not promote jsdom or direct-client evidence to UI/E2E or adapter gates", () => {
  assert.match(
    phaseAPlan,
    /pnpm test:ui.*React\/jsdom.*不是真实 UI\/E2E 证据/s,
    "the Phase A snapshot must classify UI tests as jsdom component evidence"
  );
  assert.match(
    phaseAPlan,
    /broker_secure_tls.*D0 direct Pulsar client.*不计入 shipped binary adapter/s,
    "direct-client TLS evidence must not be counted as shipped-adapter evidence"
  );
  assert.match(
    phaseAPlan,
    /### 3\.1 规格 §19 测试层状态[\s\S]*UI\/E2E（§19\.1）.*not run/s,
    "the plan must expose product-level test layers that are not run"
  );
  assert.match(progress, /真实 Tauri\/WebView 仍未运行/);
  assert.match(progress, /Chromium browser E2E.*2 passed.*IPC stub/);
  assert.match(phaseAPlan, /broker-property\.test\.mjs.*4 passed.*250\/500\/300\/300/);
  assert.match(phaseAPlan, /broker-performance\.test\.mjs.*10,000-topic/);
  assert.match(phaseAPlan, /ignored \/ skipped 审计[\s\S]*Rust `#\[ignore\]`.*26[\s\S]*Node skipped.*8/);
  assert.match(conformance, /不计入 shipped binary adapter 的 Phase A gate/);
  assert.match(conformance, /pnpm test:e2e.*4 passed.*in-memory stub/);
  assert.match(conformance, /broker-performance\.test\.mjs.*10,000-topic/);
});

test("the secure Pulsar fixture explicitly disables auto topic creation", () => {
  assert.match(
    secureCompose,
    /PULSAR_PREFIX_allowAutoTopicCreation:\s*"false"/,
    "Phase A must not rely on the broker default for topic creation policy"
  );
});
