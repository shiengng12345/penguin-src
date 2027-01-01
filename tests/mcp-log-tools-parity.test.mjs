// The 7 SLS log-investigation tools answer as they did in v2.0.1. The 2.0.1 answers were recorded by running the same
// call sequence (tests/helpers/mcp-log-scenarios.mjs) against the 2.0.1 MCP server in two home states, see
// tests/fixtures/upgrade-from-2.0.1/README.md. Every way this build differs is one rule below, with its reason; a rule
// that no longer changes anything fails the test, so the list cannot go stale.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runLogToolScenarios } from "./helpers/mcp-log-scenarios.mjs";

const goldens = JSON.parse(readFileSync(new URL("./fixtures/upgrade-from-2.0.1/mcp-log-tools-goldens.json", import.meta.url), "utf8"));
const entry = fileURLToPath(new URL("../packages/mcp/dist/index.js", import.meta.url));

// Fields that described 2.0.1's search index over the notes; the notes themselves are unchanged.
const INDEX_FIELDS = new Set(["nodeId", "searchable", "indexed", "missingIndex", "orphanIndex", "reindexed", "knowledgeSeed"]);
// list_evidence_notes keeps its rows, count, gaps and timing; the rest of 2.0.1's answer described the index.
const LIST_KEYS = new Set(["items", "returnedCount", "gaps", "timingsMs"]);
const INDEX_GAPS = new Set(["coverage_records_empty", "unresolved_reference_coverage_unavailable", "revision_provenance_unavailable"]);

const RULES = [
  // 2.0.1 also hashed a gap of its retired code-search lookup into every note's evidence hash; this build no longer
  // records that gap, so the same rows hash differently (see the upgrade test below for what that means for a note).
  { id: "evidence-hash", both: true, reason: "the evidence hash no longer covers the retired lookup's gap", apply: function hide(a) {
    if (Array.isArray(a)) return a.map(hide);
    if (!a || typeof a !== "object") return a;
    return Object.fromEntries(Object.entries(a).map(([k, v]) => [k, k === "evidenceHash" ? "<evidence hash>" : hide(v)]));
  } },
  { id: "capability-ids", reason: "the two evidence-changing tools' capability ids lost their retired prefix", apply: (a) => (typeof a?.capabilityId === "string" ? { ...a, capabilityId: a.capabilityId.replace(/^knowledge\./u, "") } : a) },
  { id: "not-set-up-code", reason: "the not-set-up error code was renamed after the evidence notes, same message", apply: (a) => (a?.error?.code === "KNOWLEDGE_NOT_SET_UP" ? { ...a, error: { ...a.error, code: "EVIDENCE_NOT_SET_UP" } } : a) },
  { id: "index-fields", reason: "no search index over the notes any more: its fields are gone", apply: function strip(a) {
    if (Array.isArray(a)) return a.map(strip);
    if (!a || typeof a !== "object") return a;
    return Object.fromEntries(Object.entries(a).filter(([k]) => !INDEX_FIELDS.has(k)).map(([k, v]) => [k, strip(v)]));
  } },
  { id: "list-envelope", reason: "list_evidence_notes no longer wraps its rows in the index's freshness/coverage envelope", apply: (a) => (a && typeof a === "object" && Array.isArray(a.items)
    ? Object.fromEntries(Object.entries(a).filter(([k]) => LIST_KEYS.has(k)).map(([k, v]) => [k, k === "gaps" ? v.filter((g) => !INDEX_GAPS.has(g)) : v]))
    : a) },
];

/** The 2.0.1 answer with every rule applied; records which rules changed something. */
function expected(golden, used) {
  let answer = golden.answer;
  for (const rule of RULES) {
    const next = rule.apply(answer);
    if (JSON.stringify(next) !== JSON.stringify(answer)) used.add(rule.id);
    answer = next;
  }
  return { ...golden, answer };
}

/** This build's answer with the rules that hide a value on both sides. */
const actual = (step) => ({ ...step, answer: RULES.filter((r) => r.both).reduce((a, r) => r.apply(a), step.answer) });
const byStep = (steps) => Object.fromEntries(steps.map((s) => [s.step, s]));

test("log tools: a home where 2.0.1 had a knowledge.db — same answers, less the documented differences", async () => {
  const raw = byStep((await runLogToolScenarios(entry)).steps);
  const now = Object.fromEntries(Object.entries(raw).map(([k, s]) => [k, actual(s)]));
  const old = byStep(goldens.scenarios["with-store"]);
  // The evidence-hash rule is needed only while the hashes really differ.
  assert.notEqual(raw["capture-1"].answer.captures[0].evidenceHash, old["capture-1"].answer.captures[0].evidenceHash, "rule evidence-hash still needed");
  const noStore = byStep(goldens.scenarios["no-store"]);
  const used = new Set();
  assert.deepEqual(Object.keys(now), Object.keys(old), "the same call sequence ran");
  for (const step of Object.keys(old)) {
    // 2.0.1 answered "not set up" only when knowledge.db was missing; with an empty one it gave an empty index envelope
    // (list) or an ENOENT error (doctor). This build has no knowledge.db, so before the first note it always answers
    // "not set up" — the answer 2.0.1 gave on a Mac where Penguin had not created its database.
    const source = step === "list-before-capture" || step === "doctor-before-capture" ? noStore[step] : old[step];
    assert.deepEqual(now[step], expected(source, used), `step ${step}`);
  }
  for (const id of ["capability-ids", "index-fields", "list-envelope"]) assert.ok(used.has(id), `rule ${id} still needed`);
});

test("log tools: a home where 2.0.1 had no knowledge.db — same answers, less the documented differences", async () => {
  // 2.0.1 refused capture there ("knowledge not initialized"); this build captures without it (the first scenario
  // compares the capture with 2.0.1's). Skipping capture keeps every other step's starting state the same.
  const now = Object.fromEntries((await runLogToolScenarios(entry, { capture: false })).steps.map((s) => [s.step, actual(s)]));
  const old = goldens.scenarios["no-store"].filter((s) => !s.step.startsWith("capture-"));
  assert.equal(goldens.scenarios["no-store"].find((s) => s.step === "capture-1")?.answer?.error?.message, "knowledge not initialized — open Penguin before capturing evidence");
  const used = new Set();
  assert.deepEqual(Object.keys(now), old.map((s) => s.step));
  for (const golden of old) assert.deepEqual(now[golden.step], expected(golden, used), `step ${golden.step}`);
  for (const id of ["capability-ids", "not-set-up-code"]) assert.ok(used.has(id), `rule ${id} still needed`);
});

// The build this one replaces: the installed 2.0.1 dev build (12-10), which has the tools added after 2.0.1 and its
// code-knowledge tools. Only those go; every other tool is listed as it was.
const installed = JSON.parse(readFileSync(new URL("./fixtures/installed-2.0.1-29c9ad8c/tools-list.json", import.meta.url), "utf8"));

// Tools added since, each listed right after the tool named: the platform connection's state (Settings › 平台), next to
// the other Sites reads, linking an environment to a 平台环境, next to the other per-environment Sites changes, and
// reading chosen Vault values when the owner allows it (owner decision 2026-12-09): it may ask, so it is listed with
// the changes (tier 3), first of the Vault ones, right after sites_merge.
const ADDED = [["platform_status", "jenkins_url_get"], ["platform_route_set", "site_env_grafana_add"], ["vault_read_values", "sites_merge"]];

// Tools removed since with the Bots module (owner 2026-12-26): its bot_* tools and Grafana's 告警推送 rules read.
const REMOVED = new Set(["bot_list", "bot_list_chats", "bot_history", "bot_list_templates", "bot_preview", "bot_send", "bot_card_preview", "bot_card_from_history", "bot_card_template_read", "bot_card_template_save", "grafana_push_rules_read"]);

test("tools/list: the installed build's tools minus its kb_* and removed bot tools plus the ones added since, the same order and input schemas; only penguin_open's kb and bots pages, penguin_tools' module example and mcp_health's description changed", async () => {
  const { tools } = await runLogToolScenarios(entry, { capture: false });
  const kept = Object.keys(installed.tools).filter((name) => !name.startsWith("kb_") && !REMOVED.has(name));
  assert.deepEqual(Object.keys(installed.tools).filter((name) => REMOVED.has(name)).sort(), [...REMOVED].sort(), "each removed tool was in the installed build");
  assert.deepEqual(Object.keys(installed.tools).filter((name) => name.startsWith("kb_")).sort(), ["kb_add_note", "kb_ask", "kb_read"]);
  const listed = [...kept];
  for (const [name, after] of ADDED) {
    assert.equal(installed.tools[name], undefined, `${name} is new since the installed build`);
    listed.splice(listed.indexOf(after) + 1, 0, name);
  }
  assert.deepEqual(Object.keys(tools), listed);
  for (const name of kept) {
    const old = structuredClone(installed.tools[name]);
    if (name === "penguin_open") {
      // The page penguin_open could open for the retired feature is gone from its module list.
      assert.equal(old.inputSchema.properties.module.enum.at(-1), "kb");
      old.inputSchema.properties.module.enum.pop();
      // So is the bots page. The installed list gave penguin_open as a stub (module only, first sentence), which never
      // carried the bots' own arguments or their words.
      assert.ok(old.inputSchema.properties.module.enum.includes("bots"));
      old.inputSchema.properties.module.enum = old.inputSchema.properties.module.enum.filter((module) => module !== "bots");
    }
    if (name === "penguin_tools") {
      // Its module example no longer names the bot module.
      const module = old.inputSchema.properties.module;
      assert.ok(module.description.includes("rest, bot, sites"));
      module.description = module.description.replace("rest, bot, sites", "rest, sites");
    }
    if (name === "mcp_health") {
      // It no longer reports the retired store's bounded-query limits.
      assert.notEqual(tools[name].description, old.description);
      old.description = old.description.replace(" and bounded-query limits", "");
    }
    assert.deepEqual(tools[name].inputSchema, old.inputSchema, `${name} inputSchema`);
    assert.equal(tools[name].description, old.description, `${name} description`);
  }
});

test("upgrade: re-capturing the same rows over a note 2.0.1 wrote updates it once, adds no duplicate observation, keeps its id and status; the next re-capture is a duplicate", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/upgrade-from-2.0.1/evidence-note-2.0.1.md", import.meta.url));
  const before = readFileSync(fixture, "utf8");
  const field = (text, key) => new RegExp(`^${key}: (.+)$`, "m").exec(text)?.[1];
  const observations = (text) => [...text.matchAll(/^### Observation (.+)$/gm)].map((m) => m[1]);
  const slug = "evidence-cp-qat-qat-logs-api-qat-f4edc9ba23fcfcbe";
  const notes = (home) => join(home, ".penguin", "knowledge", "notes");
  let after = "";
  const capturesTwice = await runLogToolScenarios(entry, {
    prepareHome: (home) => { mkdirSync(notes(home), { recursive: true }); copyFileSync(fixture, join(notes(home), `${slug}.md`)); },
    inspectHome: (home) => { after = readFileSync(join(notes(home), `${slug}.md`), "utf8"); },
    captureRounds: 2,
  });
  const [first, second] = ["capture-1", "recapture-1"].map((step) => capturesTwice.steps.find((s) => s.step === step).answer.captures[0]);
  // 2.0.1's hash covered the retired lookup's gap, so the first re-capture after the upgrade reads as an update ...
  assert.equal(first.status, "updated");
  assert.notEqual(first.evidenceHash, field(before, "evidence_hash"));
  // ... that changes nothing a user relies on: same note, same id, status and first sighting, no repeated observation.
  for (const key of ["id", "status", "first_seen", "topic_hash"]) assert.equal(field(after, key), field(before, key), key);
  assert.deepEqual(observations(after), observations(before));
  // From then on the note carries this build's hash, and the same rows are a duplicate, as in 2.0.1.
  assert.equal(second.status, "duplicate_observed");
  assert.equal(second.evidenceHash, first.evidenceHash);
  assert.equal(field(after, "evidence_hash"), first.evidenceHash);
  assert.equal(field(after, "observation_count"), "3");
});
