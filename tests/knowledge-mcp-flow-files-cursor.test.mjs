import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { KnowledgeStore, HmacSearchCursorCodec } from "../packages/knowledge-core/dist/index.js";

const SECRET = "synthetic-flow-files-cursor-secret-000000000";
process.env.PENGUIN_CURSOR_SECRET = SECRET;
const { runKnowledgeTool } = await import("../packages/mcp/dist/knowledge-tools.js");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "penguin-mcp-flow-files-"));
  const identity = lstatSync(root);
  const store = KnowledgeStore.open({ dbPath: join(root, "knowledge.db"), ledgerPath: join(root, "ledger.jsonl") });
  t.after(() => {
    if (store.db.open) store.close();
    const current = lstatSync(root);
    assert.ok(current.isDirectory() && !current.isSymbolicLink());
    assert.equal(current.dev, identity.dev); assert.equal(current.ino, identity.ino);
    rmSync(root, { recursive: true });
  });
  const repoId = store.registerRepo({ name: "cursor-fixture", rootPath: root });
  const nodes = Array.from({ length: 6 }, (_, index) => store.upsertNode({
    nodeType: "symbol", repoId, identityKey: `${repoId}::Node${index}`, title: `Node${index}`,
  }));
  const insert = store.db.prepare("INSERT INTO files_index (id,repo_id,branch_id,file_path,lang,status) VALUES (?,?,?,?,?,'indexed')");
  for (const branchName of ["main", "other"]) {
    const branchId = store.registerBranch({ repoId, name: branchName, status: "live", headCommit: `commit-${branchName}` });
    for (const [index, nodeId] of nodes.entries()) store.upsertSymbolVersion({
      nodeId, branchId, commitSha: `commit-${branchName}`, filePath: "a.ts", lang: "ts", kind: "function",
      status: "fresh", contentHash: `fixture-${index}`, startLine: index + 1, endLine: index + 1,
    });
    store.replaceFileEdges({ repoId, branchId, filePath: "a.ts", edges: nodes.slice(1).map(dst => ({ src: nodes[0], dst, edgeType: "calls", origin: "parser", method: "EXTRACTED" })) });
    for (const path of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) insert.run(`${branchName}-${path}`, repoId, branchId, path, "ts");
  }
  const otherRepo = store.registerRepo({ name: "second-fixture", rootPath: join(root, "second") });
  const otherBranch = store.registerBranch({ repoId: otherRepo, name: "main", status: "live", headCommit: "second-commit" });
  const otherNode = store.upsertNode({ nodeType: "symbol", repoId: otherRepo, identityKey: `${otherRepo}::Other`, title: "Other" });
  store.upsertSymbolVersion({ nodeId: otherNode, branchId: otherBranch, commitSha: "second-commit", filePath: "other.ts", lang: "ts", kind: "function", status: "fresh", contentHash: "other", startLine: 1, endLine: 1 });
  insert.run("second-file", otherRepo, otherBranch, "other.ts", "ts");
  const call = (name, input) => runKnowledgeTool(name, input, { store });
  return { store, repoId, nodes, otherRepo, otherNode, call };
}

function rewrite(cursor, change) {
  const payload = JSON.parse(Buffer.from(cursor.split(".")[0], "base64url").toString("utf8"));
  const body = Buffer.from(JSON.stringify({ ...payload, ...change })).toString("base64url");
  return `${body}.${createHmac("sha256", SECRET).update(body).digest("base64url")}`;
}

test("actual MCP flow pages keep traversal order, no overlap, and honest lower-bound/terminal totals", async t => {
  const f = fixture(t);
  const collected = [];
  let cursor;
  for (let page = 0; page < 3; page += 1) {
    const result = await f.call("knowledge_flow", { target: `node:${f.nodes[0]}`, repo: f.repoId, branch: "main", limit: 2, ...(cursor ? { cursor } : {}) });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.steps.length, 2);
    assert.equal(result.returnedCount, 2);
    assert.equal(result.candidateCount, Math.min(6, collected.length + 3));
    assert.equal(result.totalIsExact, page === 2);
    assert.equal(result.truncated, page !== 2);
    collected.push(...result.steps.map(step => step.nodeId));
    cursor = result.cursor;
    assert.equal(Boolean(cursor), page !== 2);
  }
  assert.deepEqual(collected, [f.nodes[0], ...f.nodes.slice(1).sort()]);
  assert.equal(new Set(collected).size, 6);
});

test("actual MCP files pages keep stable sorted paths and exact total while allowing a new page size", async t => {
  const f = fixture(t);
  const collected = [];
  let cursor;
  for (const limit of [1, 3, 1]) {
    const result = await f.call("knowledge_files", { repo: f.repoId, branch: "main", limit, ...(cursor ? { cursor } : {}) });
    assert.equal(result.error, undefined, JSON.stringify(result));
    assert.equal(result.candidateCount, 5);
    assert.equal(result.totalIsExact, true);
    assert.equal(result.items.length, limit);
    collected.push(...result.items.map(file => file.filePath));
    assert.equal(result.remainingCount, 5 - collected.length);
    assert.equal(result.truncated, collected.length !== 5);
    cursor = result.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(collected, ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]);
  assert.equal(new Set(collected).size, 5);
});

test("flow/files cursors reject crossover, search family, tamper, repo, branch, target, revision, expiry and flow limit changes", async t => {
  const f = fixture(t);
  const flowInput = { target: `node:${f.nodes[0]}`, repo: f.repoId, branch: "main", limit: 2 };
  const filesInput = { repo: f.repoId, branch: "main", limit: 2 };
  const flow = await f.call("knowledge_flow", flowInput);
  const files = await f.call("knowledge_files", filesInput);
  assert.ok(flow.cursor); assert.ok(files.nextCursor);
  const search = new HmacSearchCursorCodec(SECRET).encode({ schemaVersion: "1", normalizedRequestHash: "synthetic-search-family", expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const expect = async (name, input, code) => {
    const result = await f.call(name, input);
    assert.equal(result.error?.code, code, `${name}: ${JSON.stringify(result)}`);
    assert.equal(result.error.retryable, false);
    assert.ok(result.error.remediation);
  };
  await expect("knowledge_flow", { ...flowInput, cursor: files.nextCursor }, "CURSOR_OPERATION_MISMATCH");
  await expect("knowledge_files", { ...filesInput, cursor: flow.cursor }, "CURSOR_OPERATION_MISMATCH");
  for (const [name, input, cursor] of [["knowledge_flow", flowInput, flow.cursor], ["knowledge_files", filesInput, files.nextCursor]]) {
    await expect(name, { ...input, cursor: search }, "CURSOR_OPERATION_MISMATCH");
    await expect(name, { ...input, cursor: cursor + "tampered" }, "CURSOR_INVALID");
    await expect(name, { ...input, branch: "other", cursor }, "CURSOR_SCOPE_MISMATCH");
    await expect(name, { ...input, repo: f.otherRepo, ...(name === "knowledge_flow" ? { target: `node:${f.otherNode}` } : {}), cursor }, "CURSOR_SCOPE_MISMATCH");
    await expect(name, { ...input, cursor: rewrite(cursor, { revision: "synthetic-other-revision" }) }, "CURSOR_SCOPE_MISMATCH");
    await expect(name, { ...input, cursor: rewrite(cursor, { expiresAt: "2000-01-01T00:00:00.000Z" }) }, "CURSOR_EXPIRED");
  }
  await expect("knowledge_flow", { ...flowInput, target: `node:${f.nodes[1]}`, cursor: flow.cursor }, "CURSOR_SCOPE_MISMATCH");
  await expect("knowledge_flow", { ...flowInput, limit: 3, cursor: flow.cursor }, "CURSOR_REQUEST_MISMATCH");
  await expect("knowledge_flow", { ...flowInput, cursor: rewrite(flow.cursor, { lastKey: "not-an-offset" }) }, "CURSOR_INVALID");
});
