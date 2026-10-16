import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { KnowledgeStore, readLedgerFile, eventChecksum, materialize, endpointSamples, exportKnowledgeArtifact, importKnowledgeArtifact } from "../packages/knowledge-core/dist/index.js";
import { runKnowledgeTool, createMutationConfirmationToken } from "../packages/mcp/dist/knowledge-tools.js";
import { runCli } from "../packages/knowledge-cli/dist/index.js";

const SECRET = "synthetic-mcp-ledger-confirmation-secret";
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "penguin-mcp-provenance-"));
  const identity = lstatSync(root);
  const paths = { dbPath: join(root, "knowledge.db"), ledgerPath: join(root, "ledger.jsonl") };
  const store = KnowledgeStore.open(paths);
  const handles = [store];
  const old = new Map(["PENGUIN_MCP_MUTATIONS", "PENGUIN_MCP_CONFIRMATION_SECRET"].map(key => [key, process.env[key]]));
  process.env.PENGUIN_MCP_MUTATIONS = "enabled";
  process.env.PENGUIN_MCP_CONFIRMATION_SECRET = SECRET;
  t.after(() => {
    for (const handle of handles) if (handle.db.open) handle.close();
    for (const [key, value] of old) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    const current = lstatSync(root);
    assert.ok(current.isDirectory() && !current.isSymbolicLink());
    assert.equal(current.dev, identity.dev); assert.equal(current.ino, identity.ino);
    rmSync(root, { recursive: true });
  });
  const source = store.upsertNode({ nodeType: "note", identityKey: "fixture-source", title: "Synthetic source" });
  const endpoint = store.upsertNode({ nodeType: "endpoint", identityKey: "fixture-endpoint", title: "GET /synthetic" });
  function manual(dst) {
    const event = store.recordKnowledge({
      type: "manual_edge_created", origin: "user", method: "ASSERTED", actor: { type: "user", id: "synthetic-fixture" },
      target: { node_id: source }, payload: { src: source, dst, edge_type: "wikilink" },
    });
    return `edge_${event.id}`;
  }
  const edge = manual(endpoint);
  const otherEdge = manual(source);
  const token = (capability, input) => ({ ...input, confirmation_token: createMutationConfirmationToken(capability, input) });
  const call = (name, capability, input) => runKnowledgeTool(name, token(capability, input), { store });
  return { root, paths, store, source, endpoint, edge, otherEdge, token, call, handles };
}

function ledger(f) {
  const read = readLedgerFile(f.paths.ledgerPath);
  assert.equal(read.truncatedAtLine, null);
  for (const [index, event] of read.events.entries()) {
    const { checksum, ...body } = event;
    assert.equal(event.seq, index + 1);
    assert.equal(checksum, eventChecksum(body));
  }
  return read.events;
}

test("confirmed public MCP capture and delete preserve gateway provenance and replay logical deletion", async t => {
  const f = fixture(t);
  const captured = await f.call("knowledge_response_sample_capture", "knowledge.response_sample.capture", {
    endpoint: "GET /synthetic", status: "200", content_type: "application/json", sample: '{"fixture":true}',
  });
  assert.equal(captured.ok, true, JSON.stringify(captured));
  const deleted = await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: f.edge });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  const events = ledger(f);
  for (const event of events.slice(-2)) {
    assert.equal(event.origin, "mcp");
    assert.deepEqual(event.actor, { type: "mcp", id: "mcp" });
    assert.equal(event.method, "ASSERTED");
  }
  assert.equal(events.at(-2).id, captured.eventId);
  assert.deepEqual(events.at(-2).target, { node_id: f.endpoint });
  assert.deepEqual(events.at(-2).payload, { endpoint_id: f.endpoint, endpoint_key: "GET /synthetic", status: "200", content_type: "application/json", sample: '{"fixture":true}' });
  assert.equal(events.at(-1).id, deleted.eventId);
  // Keep historical wire bodies unchanged; only the SQLite target projection is corrected.
  assert.deepEqual(events.at(-1).target, { node_id: f.edge });
  assert.deepEqual(events.at(-1).payload, { edge_id: f.edge });
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.otherEdge).status, "active");
  const listed = await runKnowledgeTool("knowledge_link_list", {}, { store: f.store });
  assert.equal(listed.items.some(item => item.id === f.edge), false);
  assert.equal(listed.items.some(item => item.id === f.otherEdge), true);
  const projection = f.store.db.prepare("SELECT node_id,edge_id,origin,method,payload FROM events WHERE id=?").get(deleted.eventId);
  assert.equal(projection.node_id, null);
  assert.equal(projection.edge_id, f.edge);
  assert.equal(projection.origin, "mcp");
  assert.equal(projection.method, "ASSERTED");
  assert.deepEqual(JSON.parse(projection.payload), events.at(-1).payload);
  assert.equal(endpointSamples(f.store, "GET /synthetic").length, 1);
  assert.equal(materialize(f.store.db, events).applied, 0);
  // The portable database retains gateway events and the deleted audit row.
  const exported = exportKnowledgeArtifact(f.store);
  const imported = importKnowledgeArtifact(exported.bytes, exported.manifest.capabilityHash);
  const portablePath = join(f.root, "portable.sqlite");
  writeFileSync(portablePath, imported.database, { flag: "wx", mode: 0o600 });
  const portable = KnowledgeStore.open({ dbPath: portablePath, ledgerPath: join(f.root, "portable.ledger.jsonl") });
  f.handles.push(portable);
  assert.deepEqual(portable.db.prepare("SELECT id,node_id,edge_id,origin,method,payload FROM events WHERE origin='mcp' ORDER BY ledger_seq").all(),
    f.store.db.prepare("SELECT id,node_id,edge_id,origin,method,payload FROM events WHERE origin='mcp' ORDER BY ledger_seq").all());
  assert.equal(portable.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.equal(portable.db.prepare("SELECT status FROM edges WHERE id=?").get(f.otherEdge).status, "active");
  assert.equal(endpointSamples(portable, "GET /synthetic").length, 1);
  portable.close();
  f.store.close();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(f.paths.dbPath + suffix, { force: true });
  const replayed = KnowledgeStore.open(f.paths);
  f.handles.push(replayed);
  assert.equal(replayed.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.equal(replayed.db.prepare("SELECT status FROM edges WHERE id=?").get(f.otherEdge).status, "active");
  assert.equal(replayed.db.prepare("SELECT sample FROM response_samples WHERE id=?").get(`sample_${captured.eventId}`).sample, '{"fixture":true}');
  assert.equal(replayed.db.prepare("SELECT COUNT(*) AS n FROM events WHERE origin='mcp'").get().n, 2);
  assert.equal(materialize(replayed.db, events).applied, 0);
  assert.deepEqual(ledger(f), events);
});

test("manual delete projects an edge target without a node FK violation", async t => {
  const f = fixture(t);
  assert.equal(f.store.db.pragma("foreign_keys", { simple: true }), 0, "production opens with replay-first FK policy");
  f.store.db.pragma("foreign_keys = ON");
  assert.equal(f.store.db.pragma("foreign_keys", { simple: true }), 1);
  const result = await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: f.edge });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.deepEqual(f.store.db.pragma("foreign_key_check"), []);
  assert.deepEqual(ledger(f).at(-1).target, { node_id: f.edge });
});

test("MCP rejected auth and empty edge input cause no ledger mutation; unknown edge stays an audited no-op", async t => {
  const f = fixture(t);
  const before = ledger(f);
  const input = { edge_id: f.edge };
  delete process.env.PENGUIN_MCP_MUTATIONS;
  assert.equal((await runKnowledgeTool("knowledge_link_delete", input, { store: f.store })).error.code, "MUTATION_DISABLED");
  process.env.PENGUIN_MCP_MUTATIONS = "enabled";
  assert.equal((await runKnowledgeTool("knowledge_link_delete", input, { store: f.store })).error.code, "CONFIRMATION_TOKEN_REQUIRED");
  const token = f.token("knowledge.link.delete", input);
  assert.equal((await runKnowledgeTool("knowledge_link_delete", { ...token, confirmation_token: token.confirmation_token + "tampered" }, { store: f.store })).error.code, "CONFIRMATION_TOKEN_INVALID");
  assert.equal((await f.call("knowledge_link_delete", "knowledge.link.delete", {})).error.code, "EDGE_ID_REQUIRED");
  assert.deepEqual(ledger(f), before);
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "active");
  const invalidCapture = await runKnowledgeTool("knowledge_response_sample_capture", { endpoint: "GET /synthetic", sample: "Fixture" }, { store: f.store });
  assert.equal(invalidCapture.error.code, "CONFIRMATION_TOKEN_REQUIRED");
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM response_samples").get().n, 0);
  f.store.db.pragma("foreign_keys = ON");
  const unknown = await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: "edge_synthetic_missing" });
  assert.equal(unknown.ok, true, JSON.stringify(unknown));
  const event = ledger(f).at(-1);
  assert.deepEqual(event.target, { node_id: "edge_synthetic_missing" });
  assert.deepEqual(event.payload, { edge_id: "edge_synthetic_missing" });
  assert.deepEqual(f.store.db.prepare("SELECT node_id,edge_id FROM events WHERE id=?").get(event.id), { node_id: null, edge_id: null });
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM edges WHERE status='active'").get().n, 2);
  assert.deepEqual(f.store.db.pragma("foreign_key_check"), []);
});

test("CLI retains user/cli provenance and shared delete materialization without changing other edges", async t => {
  const f = fixture(t);
  const lines = [];
  const handles = [];
  const deps = { cwd: f.root, storeExists: () => true, out: line => lines.push(line), err: line => lines.push(line),
    openStore: () => { const store = KnowledgeStore.open(f.paths); handles.push(store); f.handles.push(store); return store; } };
  assert.equal(await runCli(["sample", "GET /synthetic", "200", '{"cliFixture":true}', "application/json", "--json"], deps), 0, lines.join("\n"));
  assert.equal(await runCli(["link", "delete", f.edge, "--confirm", "--json"], deps), 0, lines.join("\n"));
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.otherEdge).status, "active");
  for (const event of ledger(f).slice(-2)) {
    assert.equal(event.origin, "user");
    assert.deepEqual(event.actor, { type: "user", id: "cli" });
    assert.equal(event.method, "ASSERTED");
  }
  for (const handle of handles) assert.equal(handle.db.open, false);
});

test("public MCP append reaches the checksummed ledger before materializing the sample/delete", async t => {
  const f = fixture(t);
  const append = f.store.ledger.append.bind(f.store.ledger);
  const observations = [];
  f.store.ledger.append = input => {
    const event = append(input);
    assert.equal(f.store.db.prepare("SELECT id FROM events WHERE id=?").get(event.id), undefined);
    assert.equal(ledger(f).at(-1).id, event.id);
    observations.push(event.type);
    return event;
  };
  assert.equal((await f.call("knowledge_response_sample_capture", "knowledge.response_sample.capture", { endpoint: "GET /synthetic", sample: "Fixture" })).ok, true);
  assert.equal((await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: f.edge })).ok, true);
  assert.deepEqual(observations, ["response_sample_captured", "manual_edge_deleted"]);
  assert.equal(f.store.db.prepare("SELECT status FROM edges WHERE id=?").get(f.edge).status, "deleted");
  assert.equal(f.store.db.prepare("SELECT COUNT(*) AS n FROM response_samples").get().n, 1);
});

test("repeated confirmed deletion is idempotent for graph state and incremental replay", async t => {
  const f = fixture(t);
  assert.equal((await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: f.edge })).ok, true);
  const once = f.store.db.prepare("SELECT * FROM edges ORDER BY id").all();
  assert.equal((await f.call("knowledge_link_delete", "knowledge.link.delete", { edge_id: f.edge })).ok, true);
  assert.deepEqual(f.store.db.prepare("SELECT * FROM edges ORDER BY id").all(), once);
  const events = ledger(f);
  assert.equal(events.filter(event => event.type === "manual_edge_deleted").length, 2);
  assert.equal(materialize(f.store.db, events).applied, 0);
  assert.deepEqual(f.store.db.prepare("SELECT * FROM edges ORDER BY id").all(), once);
});
