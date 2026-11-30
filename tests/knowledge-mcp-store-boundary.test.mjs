import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fakePenguinApp } from "./fake-penguin-app.mjs";
import { pathToFileURL } from "node:url";
import { CAPABILITIES, CAPABILITY_ALIASES } from "../packages/knowledge-contracts/dist/index.js";
import { KnowledgeStore } from "../packages/knowledge-core/dist/index.js";

// Exercise the production async dispatcher, with real core/indexer modules.
// Keep core external so lifetime observations see the same KnowledgeStore class.
const moduleRoot = mkdtempSync(join(tmpdir(), "penguin-mcp-store-handler-"));
const moduleIdentity = lstatSync(moduleRoot);
process.env.PENGUIN_CURSOR_SECRET = "synthetic-mcp-store-cursor-secret-00000000";
process.env.PENGUIN_MCP_WORKSPACE_ROOTS = moduleRoot;
await build({
  entryPoints: [new URL("../packages/mcp/src/knowledge-tools.ts", import.meta.url).pathname],
  bundle: true, platform: "node", format: "esm", outfile: join(moduleRoot, "handler.mjs"),
  plugins: [{ name: "real-knowledge-dependencies", setup(builder) {
    builder.onResolve({ filter: /^@penguin\/knowledge-(core|indexer)(\/notes)?$/ }, ({ path }) => ({
      path: new URL(path === "@penguin/knowledge-core"
        ? "../packages/knowledge-core/dist/index.js"
        : path.endsWith("/notes") ? "../packages/knowledge-indexer/dist/notes-public.js"
        : "../packages/knowledge-indexer/dist/index.js", import.meta.url).pathname,
      external: true,
    }));
  } }],
});
const { runKnowledgeTool, createMutationConfirmationToken, mutationGuard } = await import(pathToFileURL(join(moduleRoot, "handler.mjs")));

function ownedCleanup(path, identity) {
  const current = lstatSync(path);
  assert.ok(current.isDirectory() && !current.isSymbolicLink());
  assert.equal(current.dev, identity.dev);
  assert.equal(current.ino, identity.ino);
  rmSync(path, { recursive: true });
}
process.on("exit", () => ownedCleanup(moduleRoot, moduleIdentity));

function fixture(t) {
  const root = mkdtempSync(join(moduleRoot, "fixture-"));
  const identity = lstatSync(root);
  const previous = new Map(["HOME", "PENGUIN_KNOWLEDGE_DB", "PENGUIN_KNOWLEDGE_LEDGER", "PENGUIN_MCP_MUTATIONS", "PENGUIN_MCP_CONFIRMATION_SECRET"].map(key => [key, process.env[key]]));
  const dbPath = join(root, "knowledge.db");
  const ledgerPath = join(root, "ledger.jsonl");
  const handles = [];
  process.env.HOME = join(root, "home");
  process.env.PENGUIN_KNOWLEDGE_DB = dbPath;
  process.env.PENGUIN_KNOWLEDGE_LEDGER = ledgerPath;
  process.env.PENGUIN_MCP_MUTATIONS = "enabled";
  process.env.PENGUIN_MCP_CONFIRMATION_SECRET = "synthetic-mcp-store-confirmation-secret";
  const notesDir = join(process.env.HOME, ".penguin", "knowledge", "notes");
  mkdirSync(notesDir, { recursive: true });
  writeFileSync(join(notesDir, "sentinel.md"), "---\ntitle: Sentinel\ntype: note\n---\n\nUnchanged fixture.\n");
  t.after(() => {
    for (const store of handles) if (store.db.open) store.close();
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    ownedCleanup(root, identity);
  });
  return { root, dbPath, ledgerPath, notesDir, handles };
}

function initialized(t, f) {
  const store = KnowledgeStore.open({ dbPath: f.dbPath, ledgerPath: f.ledgerPath });
  f.handles.push(store);
  return store;
}

function observeOwnedOpens(t) {
  const original = KnowledgeStore.open;
  const handles = [];
  KnowledgeStore.open = function (options) {
    const store = original.call(this, options);
    handles.push({ store, options });
    return store;
  };
  t.after(() => { KnowledgeStore.open = original; for (const { store } of handles) if (store.db.open) store.close(); });
  return handles;
}

test("missing Store preserves default-disabled, HMAC and explicit-confirmation ordering", async t => {
  const f = fixture(t);
  const before = inventory(f.root);
  for (const [name, input] of routes.filter(([name]) => CAPABILITIES.find(capability => capability.id.replaceAll(".", "_") === name)?.mutating)) {
    delete process.env.PENGUIN_MCP_MUTATIONS;
    assert.equal((await runKnowledgeTool(name, input)).error.code, "MUTATION_DISABLED");
    process.env.PENGUIN_MCP_MUTATIONS = "enabled";
    assert.equal((await runKnowledgeTool(name, input)).error.code, "CONFIRMATION_TOKEN_REQUIRED");
    assert.equal((await runKnowledgeTool(name, { ...input, confirmation_token: "invalid.signature" })).error.code, "CONFIRMATION_TOKEN_INVALID");
  }
  for (const name of ["knowledge_repository_register", "knowledge_index", "knowledge_rebuild"]) {
    const input = { root_path: f.root };
    assert.equal((await runKnowledgeTool(name, authorized(name, input))).error.code, "CONFIRMATION_REQUIRED");
  }
  assert.deepEqual(inventory(f.root), before);
});

test("unknown and nonmutating tools need no mutation authorization secret", t => {
  const f = fixture(t);
  const before = inventory(f.root);
  assert.equal(CAPABILITIES.some(capability => capability.id === "knowledge.synthetic_unknown_tool"), false);
  assert.equal(CAPABILITIES.find(capability => capability.id === "knowledge.capabilities").mutating, false);
  delete process.env.PENGUIN_MCP_CONFIRMATION_SECRET;
  for (const mode of [undefined, "enabled"]) {
    if (mode === undefined) delete process.env.PENGUIN_MCP_MUTATIONS;
    else process.env.PENGUIN_MCP_MUTATIONS = mode;
    assert.equal(mutationGuard("knowledge_synthetic_unknown_tool", {}), null);
    assert.equal(mutationGuard("knowledge_capabilities", {}), null);
  }
  assert.deepEqual(inventory(f.root), before);
});

test("real mutating alias enforces authorization and accepts its canonical capability token", async t => {
  const f = fixture(t);
  const [name, capabilityId] = Object.entries(CAPABILITY_ALIASES).find(([alias]) => alias === "set_master_branch");
  assert.equal(CAPABILITIES.find(capability => capability.id === capabilityId).mutating, true);
  const seed = initialized(t, f);
  const repoId = seed.registerRepo({ name: "alias-fixture", rootPath: f.root });
  const branchId = seed.registerBranch({ repoId, name: "feature/synthetic", status: "snapshot" });
  assert.equal(seed.getDefaultBranch(repoId), null);
  seed.close();
  const opens = observeOwnedOpens(t);
  const input = { repo: repoId, branch: "feature/synthetic" };
  const secret = "synthetic-real-alias-confirmation-secret";
  process.env.PENGUIN_MCP_CONFIRMATION_SECRET = secret;
  const confirmed = { ...input, confirmation_token: createMutationConfirmationToken(capabilityId, input, { secret }) };
  const before = inventory(f.root);
  delete process.env.PENGUIN_MCP_MUTATIONS;
  assert.deepEqual(mutationGuard(name, confirmed), { error: "MUTATION_DISABLED", capabilityId });
  assert.equal((await runKnowledgeTool(name, confirmed)).error.code, "MUTATION_DISABLED");
  process.env.PENGUIN_MCP_MUTATIONS = "enabled";
  assert.deepEqual(mutationGuard(name, input), { error: "CONFIRMATION_TOKEN_REQUIRED", capabilityId });
  assert.equal((await runKnowledgeTool(name, input)).error.code, "CONFIRMATION_TOKEN_REQUIRED");
  const mismatched = { ...input, confirmation_token: createMutationConfirmationToken("knowledge.note.create", input, { secret }) };
  assert.deepEqual(mutationGuard(name, mismatched), { error: "CONFIRMATION_TOKEN_INVALID", capabilityId });
  assert.equal((await runKnowledgeTool(name, mismatched)).error.code, "CONFIRMATION_TOKEN_INVALID");
  assert.equal(opens.length, 0, "alias authorization failures must precede Store open and audit");
  assert.deepEqual(inventory(f.root), before);
  assert.equal(existsSync(f.ledgerPath), false);
  assert.deepEqual(mutationGuard(name, confirmed), { capabilityId });
  const result = await runKnowledgeTool(name, confirmed);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.branch, "feature/synthetic");
  assert.equal(opens.length, 1, "valid alias must reach the real production route");
  assert.equal(opens[0].store.db.open, false, "the production dispatcher must close its owned Store");
  const verified = initialized(t, f);
  assert.equal(verified.getDefaultBranch(repoId).id, branchId);
  assert.equal(verified.db.prepare("SELECT COUNT(*) AS n FROM knowledge_audit_events").get().n, 1);
  verified.close();
});

test("enabled mutation with a valid supplied token but no environment secret stops before Store open", async t => {
  const f = fixture(t);
  initialized(t, f).close();
  const opens = observeOwnedOpens(t);
  const name = "knowledge_note_create";
  const capabilityId = "knowledge.note.create";
  const input = { title: "No secret must prevent this synthetic note", body: "Unwritten fixture body" };
  const secret = "synthetic-explicit-missing-env-secret";
  const confirmed = { ...input, confirmation_token: createMutationConfirmationToken(capabilityId, input, { secret }) };
  process.env.PENGUIN_MCP_CONFIRMATION_SECRET = secret;
  assert.deepEqual(mutationGuard(name, confirmed), { capabilityId }, "the supplied token must be valid before removing only the environment secret");
  delete process.env.PENGUIN_MCP_CONFIRMATION_SECRET;
  assert.equal(process.env.PENGUIN_MCP_MUTATIONS, "enabled");
  const before = inventory(f.root);
  assert.deepEqual(mutationGuard(name, confirmed), { error: "CONFIRMATION_TOKEN_REQUIRED", capabilityId });
  const result = await runKnowledgeTool(name, confirmed);
  assert.equal(result.error.code, "CONFIRMATION_TOKEN_REQUIRED");
  assert.equal(result.capabilityId, capabilityId);
  assert.equal(opens.length, 0, "missing secret must reject before Store open and best-effort audit");
  assert.deepEqual(inventory(f.root), before, "no note, database, audit or ledger bytes may change");
  assert.equal(existsSync(f.ledgerPath), false);
});

test("confirmation rejects malformed expiry, scope/input/capability mismatch and tampering before opening Store", async t => {
  const f = fixture(t);
  initialized(t, f).close();
  const opens = observeOwnedOpens(t);
  const name = "knowledge_note_create";
  const capability = "knowledge.note.create";
  const input = { title: "Synthetic confirmed note", body: "Synthetic only", repo: "fixture", branch: "main" };
  const valid = authorized(name, input).confirmation_token;
  const [encoded] = valid.split(".");
  const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  const sign = body => {
    const encoded = Buffer.from(typeof body === "string" ? body : JSON.stringify(body)).toString("base64url");
    return `${encoded}.${createHmac("sha256", process.env.PENGUIN_MCP_CONFIRMATION_SECRET).update(encoded).digest("base64url")}`;
  };
  const absent = { ...payload }; delete absent.expiresAt;
  const tokens = [
    sign(absent), sign({ ...payload, expiresAt: null }), sign({ ...payload, expiresAt: String(Date.now() + 60_000) }),
    sign(JSON.stringify(payload).replace(String(payload.expiresAt), "1e400")),
    sign({ ...payload, expiresAt: Date.now() - 1 }), sign({ ...payload, capabilityId: "knowledge.incident.create" }),
    sign({ ...payload, scopeHash: "wrong-scope" }), sign({ ...payload, inputDigest: "wrong-input" }),
    sign("null"), sign("{") , `${valid}tampered`,
  ];
  const before = inventory(f.root);
  for (const confirmation_token of tokens) {
    const result = await runKnowledgeTool(name, { ...input, confirmation_token });
    assert.equal(result.error.code, "CONFIRMATION_TOKEN_INVALID", JSON.stringify(result));
    assert.equal(result.capabilityId, capability);
  }
  assert.equal((await runKnowledgeTool(name, { ...input, branch: "other", confirmation_token: valid })).error.code, "CONFIRMATION_TOKEN_INVALID");
  assert.equal((await runKnowledgeTool(name, { ...input, body: "Changed", confirmation_token: valid })).error.code, "CONFIRMATION_TOKEN_INVALID");
  assert.deepEqual(mutationGuard(name, { ...input, confirmation_token: valid }), { capabilityId: capability });
  assert.equal(opens.length, 0, "rejected authorization must not open or audit the database");
  assert.deepEqual(inventory(f.root), before);
});

test("database-independent capabilities, preview, local CLI hook and SLS planning remain available", async t => {
  const f = fixture(t);
  const capabilities = await runKnowledgeTool("knowledge_capabilities", { compact: true });
  assert.equal(capabilities.contractVersion, "2");
  assert.ok(capabilities.capabilityCount > 0);
  const preview = await runKnowledgeTool("knowledge_api_doc_list", {});
  assert.equal(preview.error, undefined, JSON.stringify(preview));
  // The SLS targets come from the app (Settings › 站点与环境 › SLS 日志): a stand-in app answers sites_list.
  const app = await fakePenguinApp();
  const previousBridge = process.env.PENGUIN_BRIDGE_DIR;
  process.env.PENGUIN_BRIDGE_DIR = app.dir;
  t.after(async () => { if (previousBridge === undefined) delete process.env.PENGUIN_BRIDGE_DIR; else process.env.PENGUIN_BRIDGE_DIR = previousBridge; await app.close(); });
  const targets = await runKnowledgeTool("list_sls_targets", {});
  assert.ok(Array.isArray(targets), JSON.stringify(targets));
  assert.deepEqual(targets.map((target) => target.targetId), ["cp-qat-qat-logs-api-qat"]);
  const plan = await runKnowledgeTool("plan_log_investigation", {
    question: "Plan synthetic trace lookup", scope: "targets", target_ids: [targets[0].targetId],
    time_range: { from: "2026-10-12T00:00:00Z", to: "2026-10-12T00:01:00Z", timezone: "UTC" },
    clues: { traceIds: ["synthetic-trace"], keywords: ["synthetic"] },
  });
  assert.equal(plan.error, undefined, JSON.stringify(plan));
  assert.ok(plan.status);
  const executable = join(f.root, "synthetic-cli");
  writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o700 });
  const previous = process.env.PENGUIN_KNOWLEDGE_CLI;
  process.env.PENGUIN_KNOWLEDGE_CLI = executable;
  t.after(() => { if (previous === undefined) delete process.env.PENGUIN_KNOWLEDGE_CLI; else process.env.PENGUIN_KNOWLEDGE_CLI = previous; });
  const input = { event: "session-start" };
  const hook = await runKnowledgeTool("knowledge_agent_hook_invoke", authorized("knowledge_agent_hook_invoke", input));
  assert.equal(hook.ok, true, JSON.stringify(hook));
  assert.equal(hook.stdout.trim(), "hook session-start");
  assert.equal(existsSync(f.dbPath), false);
  assert.equal(existsSync(f.ledgerPath), false);
});

test("initialized note/evidence routes use real Store and keep borrowed handles usable", async t => {
  const f = fixture(t);
  const store = initialized(t, f);
  const call = (name, input = {}) => runKnowledgeTool(name, authorized(name, input), { store });
  const note = await call("knowledge_note_create", { title: "Fixture note", body: "First body" });
  assert.ok(note.nodeId, JSON.stringify(note));
  const appended = await call("knowledge_note_append", { slug: note.slug, text: "Additional fixture text" });
  assert.equal(appended.nodeId, note.nodeId);
  assert.match(readFileSync(note.path, "utf8"), /Additional fixture text/);
  const incident = await call("knowledge_incident_create", { title: "Fixture incident" });
  assert.ok(incident.nodeId);
  const reindex = await call("knowledge_note_reindex");
  assert.ok(reindex.indexed >= 2, JSON.stringify(reindex));
  for (const name of ["knowledge_note_list", "knowledge_evidence_target_list", "knowledge_evidence_validate"]) {
    const result = await call(name);
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
  }
  assert.equal((await call("knowledge_evidence_note_get", { slug: "missing" })).error.code, "EVIDENCE_NOTE_NOT_FOUND");
  assert.match((await call("knowledge_note_append", { slug: "missing", text: "Fixture" })).error.message, /note not found/);
  assert.equal(store.db.open, true);
  assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM nodes").get().n >= 2);
  assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM knowledge_audit_events").get().n >= 8);
});

test("owned handles really close after success, thrown note error and explicit-confirmation early return", async t => {
  const f = fixture(t);
  initialized(t, f).close();
  const handles = observeOwnedOpens(t);
  const created = await runKnowledgeTool("knowledge_note_create", authorized("knowledge_note_create", { title: "Owned note", body: "Fixture" }));
  assert.ok(created.nodeId, JSON.stringify(created));
  const failed = await runKnowledgeTool("knowledge_note_append", authorized("knowledge_note_append", { slug: "missing", text: "Fixture" }));
  assert.match(failed.error.message, /note not found/);
  const early = await runKnowledgeTool("knowledge_index", authorized("knowledge_index", { root_path: f.root }));
  assert.equal(early.error.code, "CONFIRMATION_REQUIRED");
  const snapshotInput = { repo: "missing", branch: "main" };
  assert.equal((await runKnowledgeTool("knowledge_snapshot_materialize", authorized("knowledge_snapshot_materialize", snapshotInput))).error.code, "REPOSITORY_NOT_FOUND");
  const indexInput = { root_path: f.root, confirmed: true };
  assert.equal((await runKnowledgeTool("knowledge_index", authorized("knowledge_index", indexInput))).error.code, "MUTATION_PREFLIGHT_INVALID");
  assert.equal(handles.length, 5);
  for (const { store, options } of handles) {
    assert.equal(options.allowSchemaMutation, false);
    assert.equal(store.db.open, false, "owned SQLite handle must close on every return path");
    assert.throws(() => store.db.prepare("SELECT 1"), /not open|closed/);
  }
});

test("stale schema cannot be migrated by these MCP mutations", async t => {
  const f = fixture(t);
  const store = initialized(t, f);
  store.db.prepare("UPDATE meta SET value='12' WHERE key='schema_version'").run();
  store.close();
  const before = inventory(f.root);
  for (const [name, input] of routes.filter(([name]) => ["knowledge_note_create", "knowledge_index", "knowledge_snapshot_materialize"].includes(name))) {
    const result = await runKnowledgeTool(name, authorized(name, input));
    assert.equal(result.error.code, "SCHEMA_OUTDATED", JSON.stringify(result));
  }
  assert.deepEqual(inventory(f.root), before);
  const Database = createRequire(new URL("../packages/knowledge-core/package.json", import.meta.url))("better-sqlite3");
  const raw = new Database(f.dbPath, { readonly: true });
  try { assert.equal(raw.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, "12"); }
  finally { raw.close(); }
});

test("initialized repository and snapshot early errors preserve borrowed Store and owner-root gate", async t => {
  const f = fixture(t);
  const store = initialized(t, f);
  for (const name of ["knowledge_repository_register", "knowledge_index", "knowledge_rebuild"]) {
    const input = { root_path: f.root, confirmed: true };
    const result = await runKnowledgeTool(name, authorized(name, input), { store });
    assert.equal(result.error.code, "MUTATION_PREFLIGHT_INVALID", JSON.stringify(result));
  }
  for (const name of ["knowledge_repository_remove", "knowledge_snapshot_materialize"]) {
    const input = { repo: "missing", branch: "main" };
    assert.equal((await runKnowledgeTool(name, authorized(name, input), { store })).error.code, "REPOSITORY_NOT_FOUND");
  }
  assert.equal(store.db.open, true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM repos").get().n, 0);
  assert.equal(existsSync(f.ledgerPath), false);
});

test("initialized register/index/rebuild/materialize/remove succeed on a private Git fixture", async t => {
  const f = fixture(t);
  const store = initialized(t, f);
  const repository = join(f.root, "repository");
  mkdirSync(repository);
  writeFileSync(join(repository, "fixture.ts"), "export function fixtureValue() { return 42; }\n");
  const git = (...args) => execFileSync("rtk", ["proxy", "git", "-C", repository, ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Synthetic fixture");
  git("add", ".");
  git("commit", "-qm", "synthetic test fixture");
  let repoId;
  for (const name of ["knowledge_repository_register", "knowledge_index", "knowledge_rebuild"]) {
    const input = { root_path: repository, confirmed: true };
    const result = await runKnowledgeTool(name, authorized(name, input), { store });
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
    repoId = store.resolveRepoIds(repository)[0];
    assert.ok(repoId);
    assert.ok(store.db.prepare("SELECT COUNT(*) AS n FROM nodes WHERE repo_id=?").get(repoId).n > 0);
    assert.equal(store.db.open, true);
  }
  const invalid = { repo: repoId, branch: "main", commit_sha: "HEAD" };
  assert.equal((await runKnowledgeTool("knowledge_snapshot_materialize", authorized("knowledge_snapshot_materialize", invalid), { store })).error.code, "EXACTLY_ONE_REVISION_REQUIRED");
  const input = { repo: repoId, branch: "main" };
  const snapshot = await runKnowledgeTool("knowledge_snapshot_materialize", authorized("knowledge_snapshot_materialize", input), { store });
  assert.equal(snapshot.error, undefined, JSON.stringify(snapshot));
  assert.ok(snapshot.context.snapshotId);
  assert.equal(snapshot.context.trust, "exact_commit");
  const removed = await runKnowledgeTool("knowledge_repository_remove", authorized("knowledge_repository_remove", { repo: repoId }), { store });
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(store.resolveRepoIds(repository).length, 0);
  assert.equal(store.db.open, true);
});

function inventory(root, prefix = "") {
  return readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(prefix, entry.name);
    return entry.isDirectory() ? [[path, "directory"], ...inventory(root, path)] : [[path, readFileSync(join(root, path)).toString("base64")]];
  });
}

function authorized(name, input) {
  const id = CAPABILITY_ALIASES[name] ?? CAPABILITIES.find(capability => capability.id.replaceAll(".", "_") === name)?.id;
  const capability = CAPABILITIES.find(item => item.id === id);
  assert.ok(capability, `missing capability for ${name}`);
  return capability.mutating ? { ...input, confirmation_token: createMutationConfirmationToken(id, input) } : input;
}

const routes = [
  ["knowledge_note_create", { title: "Absent DB must not create note", body: "Synthetic body" }],
  ["knowledge_note_append", { slug: "sentinel", text: "Must not append" }],
  ["knowledge_note_list", {}],
  ["knowledge_note_reindex", {}],
  ["knowledge_incident_create", { title: "Absent DB must not create incident" }],
  ["knowledge_evidence_target_list", {}],
  ["knowledge_evidence_note_get", { slug: "sentinel" }],
  ["knowledge_evidence_validate", {}],
  ["knowledge_repository_register", { root_path: "/synthetic/absent-repo", confirmed: true }],
  ["knowledge_index", { root_path: "/synthetic/absent-repo", confirmed: true }],
  ["knowledge_rebuild", { root_path: "/synthetic/absent-repo", confirmed: true }],
  ["knowledge_repository_remove", { repo: "synthetic-absent-repo" }],
  ["knowledge_snapshot_materialize", { repo: "synthetic-absent-repo", branch: "main" }],
];

for (const [name, input] of routes) {
  test(`absent Store: ${name} returns the existing hint before any note/index/DB/ledger effect`, async t => {
    const f = fixture(t);
    const before = inventory(f.root);
    const result = await runKnowledgeTool(name, authorized(name, input));
    assert.deepEqual(inventory(f.root), before, `${name} changed persistent fixture state without a Store`);
    assert.equal(existsSync(f.dbPath), false);
    assert.equal(existsSync(f.ledgerPath), false);
    assert.equal(result.error?.code, "INTERNAL", JSON.stringify(result));
    assert.equal(result.error.message, "knowledge not initialized — open Penguin; the owner may register a repository with knowledge_repository_register");
    assert.equal(result.error.retryable, false);
    assert.equal(typeof result.error.remediation, "string");
  });
}

// UAT 1.16.0: the read-only evidence tools said INTERNAL (and pointed at a tool the AI cannot call) when the local
// knowledge base was never set up. Read tools answer "not set up" plainly; the others refuse with a typed code.
test("absent Store: list_evidence_notes and evidence_doctor answer not_set_up, never INTERNAL", async t => {
  fixture(t);
  for (const name of ["list_evidence_notes", "evidence_doctor"]) {
    const result = await runKnowledgeTool(name, {});
    assert.equal(result.error, undefined, `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.status, "not_set_up", name);
    assert.match(result.message, /not set up/i, name);
  }
  assert.deepEqual((await runKnowledgeTool("list_evidence_notes", {})).notes, []);
  for (const name of ["set_evidence_status", "repair_evidence"]) {
    const result = await runKnowledgeTool(name, authorized(name, name === "set_evidence_status" ? { slug: "x", status: "reviewed" } : {}));
    assert.equal(result.error?.code, "KNOWLEDGE_NOT_SET_UP", `${name}: ${JSON.stringify(result)}`);
    assert.doesNotMatch(JSON.stringify(result), /knowledge_doctor/);
  }
});
