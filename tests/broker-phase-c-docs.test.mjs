import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

const root = process.cwd();
const progress = readFileSync(join(root, "docs/pulsar-panel-progress.md"), "utf8");
const conformance = readFileSync(
  join(root, "docs/superpowers/specs/2026-09-16-penguin-pulsar-panel-conformance.md"),
  "utf8",
);
const plan = readFileSync(
  join(root, "docs/superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseC.md"),
  "utf8",
);
const evidence = JSON.parse(
  readFileSync(
    join(root, "docs/superpowers/plans/2026-09-19-penguin-pulsar-panel-phaseC-evidence.json"),
    "utf8",
  ),
);

test("Phase C documentation keeps local and external evidence separate", () => {
  assert.equal(evidence.phase, "C");
  assert.equal(evidence.scope, "C-local");
  assert.ok(["review-pending", "conditional", "complete"].includes(evidence.status));
  assert.match(evidence.sourceSnapshot.baseCommit, /^[0-9a-f]{40}$/);
  const reviewerStates = Object.values(evidence.reviewers);
  assert.ok(reviewerStates.every((state) => ["pending", "conditional", "ACCEPT"].includes(state)));
  if (evidence.status === "complete") {
    assert.deepEqual(reviewerStates, ["ACCEPT", "ACCEPT"]);
  }
  assert.ok(evidence.localEvidence.length >= 5);
  assert.ok(evidence.localEvidence.every((gate) => gate.status === "pass"));
  assert.equal(evidence.externalEvidence[0].gate, "C4-external-pulsar");
  assert.equal(evidence.externalEvidence[0].status, "deferred");
  assert.match(progress, /C-local/);
  assert.match(progress, /C4.*DEFERRED/);
  assert.match(conformance, /broker_send_prepare/);
  assert.match(conformance, /broker_send_execute/);
  assert.match(plan, /latest schema.*`NONE`\/`BYTES`.*`unsupported`/i);
  assert.match(plan, /raw-schema-guard/);
  assert.match(plan, /both return `ACCEPT`/);
  assert.match(plan, /C4.*deferred/i);
});
