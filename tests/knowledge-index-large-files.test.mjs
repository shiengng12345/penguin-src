import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { KnowledgeStore, getSourceHit, searchSource } from "../packages/knowledge-core/dist/index.js";
import { indexRepo } from "../packages/knowledge-indexer/dist/index.js";
import { EXTRACT_MAX_BYTES } from "../packages/knowledge-indexer/dist/extract.js";

// The parse read-ahead window was bounded by file COUNT, which assumes every
// file is small. A repo carrying generated .js data blobs — 58 of them, average
// 46MB — put 64 in memory at once and killed the process with a 4GB heap. The
// index reported exit 0 having written nothing on the way there.
//
// This runs in a child process so the heap ceiling is ours to set: a 160MB cap
// makes the old behaviour fail and the new behaviour pass, without needing a
// multi-gigabyte fixture.

function bigRepo() {
  const root = mkdtempSync(join(tmpdir(), "pk-big-"));
  const write = (path, body) => {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  };

  // Real code the index must still find.
  write("src/app.ts", "export function realFunction() { return helper(); }\nexport function helper() { return 1; }\n");

  // 40 data blobs of ~6MB each: 240MB total, far past a 256MB heap if the
  // window holds them all, trivial if it does not. Each is a single huge array
  // literal, which is what these generated files actually look like.
  // Multi-line on purpose: a single enormous line trips the minified-bundle
  // filter and never reaches the size check this test is about.
  const row = `  { id: 0, name: "entry", tags: ["a", "b"], value: 12345 },\n`;
  const blob = `module.exports = [\n${row.repeat(110_000)}];\n`;
  assert.ok(blob.length > EXTRACT_MAX_BYTES, "the fixture must exceed the extractor's limit to be representative");
  for (let i = 0; i < 40; i += 1) write(`data/blob${i}.js`, blob);

  execFileSync("git", ["init", "-q"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { cwd: root });
  return root;
}

test("a repo of oversized generated files indexes within a small heap", () => {
  const root = bigRepo();
  const dbDir = mkdtempSync(join(tmpdir(), "pk-bigdb-"));
  const dbPath = join(dbDir, "k.db");
  const ledgerPath = join(dbDir, "l.jsonl");

  const coreUrl = new URL("../packages/knowledge-core/dist/index.js", import.meta.url).href;
  const indexerUrl = new URL("../packages/knowledge-indexer/dist/index.js", import.meta.url).href;
  const script = join(dbDir, "run.mjs");
  writeFileSync(script, [
    `const { KnowledgeStore } = await import(${JSON.stringify(coreUrl)});`,
    `const { indexRepo } = await import(${JSON.stringify(indexerUrl)});`,
    `const store = KnowledgeStore.open({ dbPath: ${JSON.stringify(dbPath)}, ledgerPath: ${JSON.stringify(ledgerPath)} });`,
    `const report = await indexRepo({ store, rootPath: ${JSON.stringify(root)}, mode: "rebuild" });`,
    "console.log(JSON.stringify({ parsed: report.parsed, scanned: report.scanned, errors: report.errors, excluded: report.excluded }));",
    "store.close();",
  ].join("\n"));

  const stdout = execFileSync(process.execPath, ["--max-old-space-size=160", script], {
    encoding: "utf8",
    timeout: 300_000,
  });
  const report = JSON.parse(stdout.trim().split("\n").at(-1));
  assert.ok(report.scanned > 40, `every file must be scanned, got ${JSON.stringify(report)}`);

  // And the real code is still indexed — the byte cap must skip the blobs, not
  // give up on the repo.
  // A file the policy declines to parse is not a failure. Counting it as one
  // made a real repo print "97 errors" on every index — a permanent false alarm
  // that trains the reader to ignore the error count.
  assert.equal(report.errors, 0, `policy exclusions must not be errors, got ${JSON.stringify(report)}`);
  assert.equal(report.excluded, 40, "and they must still be counted, not silently dropped");

  const store = KnowledgeStore.open({ dbPath, ledgerPath });
  const symbols = store.db
    .prepare("SELECT n.title FROM nodes n JOIN symbol_versions sv ON sv.node_id=n.id WHERE sv.status='fresh'")
    .all()
    .map((row) => row.title);
  assert.ok(symbols.includes("realFunction"), `real code must survive, got ${JSON.stringify(symbols)}`);
  assert.ok(symbols.includes("helper"));

  const coverage = store.db
    .prepare("SELECT parser_status, parser_error, COUNT(*) AS n FROM coverage_records GROUP BY parser_status, parser_error")
    .all();
  const excluded = coverage.find((row) => row.parser_status === "excluded");
  assert.ok(excluded, `oversized files must be recorded as excluded, got ${JSON.stringify(coverage)}`);
  assert.equal(excluded.n, 40);
  assert.match(
    excluded.parser_error,
    /exceeds max bytes/,
    "the reason lives in the same column, so 'why is this file not indexed' has one place to look",
  );
  assert.ok(
    !coverage.some((row) => row.parser_status === "failed"),
    `nothing actually failed, got ${JSON.stringify(coverage)}`,
  );

  // Parser exclusion must preserve every oversized file in the exact source
  // corpus, including the end of the text rather than just a content sample.
  const scope = store.db.prepare(`
    SELECT e.snapshot_id AS snapshotId, f.repo_id AS repoId
    FROM effective_snapshot_sources e JOIN source_facts f ON f.id=e.source_fact_id
    WHERE e.file_path='data/blob0.js'
  `).get();
  assert.ok(scope, "oversized files must enter the revision source manifest");
  const sourceFiles = store.db.prepare("SELECT file_path FROM effective_snapshot_sources WHERE snapshot_id=? AND file_path LIKE 'data/blob%.js'")
    .all(scope.snapshotId).map(row => row.file_path).sort();
  const expectedPaths = Array.from({ length: 40 }, (_, i) => `data/blob${i}.js`).sort();
  assert.deepEqual(sourceFiles, expectedPaths);
  const fixtureBytes = readFileSync(join(root, "data/blob0.js"));
  const blob = store.db.prepare(`
    SELECT b.content_hash, b.byte_size, b.decoded_content
    FROM effective_snapshot_sources e JOIN source_blobs b ON b.id=e.source_blob_id
    WHERE e.snapshot_id=? AND e.file_path='data/blob0.js'
  `).get(scope.snapshotId);
  assert.equal(blob.content_hash, createHash("sha256").update(fixtureBytes).digest("hex"));
  assert.equal(blob.byte_size, fixtureBytes.length);
  assert.equal(blob.decoded_content, fixtureBytes.toString("utf8"));
  const hits = searchSource(store, scope, {
    query: "module.exports = [", mode: "exact",
    options: { caseSensitive: true, wholeWord: false, includeGenerated: true, includeVendor: true },
  });
  assert.deepEqual(hits.map(hit => hit.filePath).sort(), expectedPaths);
  assert.ok(hits.every(hit => hit.verified && hit.startLine === 1));
  const first = getSourceHit(store, { ...scope, filePath: "data/blob0.js", startLine: 1, contextLines: 0 });
  const last = getSourceHit(store, { ...scope, filePath: "data/blob39.js", startLine: 110_002, contextLines: 0 });
  assert.equal(first?.snippet, "module.exports = [");
  assert.equal(last?.snippet, "];", "source retrieval must retain the final line of parser-excluded text");
  store.close();
});

test("metadata indexing retains generated, vendor and BOM text in the exact source corpus", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pk-metadata-source-"));
  const dbDir = mkdtempSync(join(tmpdir(), "pk-metadata-source-db-"));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(dbDir, { recursive: true, force: true }); });
  execFileSync("git", ["init", "-q"], { cwd: root });
  const fixtures = [
    ["dist/generated.js", "// GeneratedNeedle\nexport const generated = true;\n", "utf8", "generated", null],
    ["public/vendor/lib.js", "// VendorNeedle\nexport const vendor = true;\n", "utf8", "vendor", null],
    ["docs/bom.txt", "BomNeedle 中\r\nlast\n", "utf8", "documentation", [0xef, 0xbb, 0xbf]],
    ["docs/le.txt", "LeNeedle 中\r\nlast\n", "utf16le", "documentation", [0xff, 0xfe]],
    ["docs/be.txt", "BeNeedle 中\r\nlast\n", "utf16be", "documentation", [0xfe, 0xff]],
  ];
  const originals = new Map();
  for (const [path, text, encoding, , bom] of fixtures) {
    let bytes = Buffer.from(text, encoding === "utf8" ? "utf8" : "utf16le");
    if (encoding === "utf16be") bytes.swap16();
    if (bom) bytes = Buffer.concat([Buffer.from(bom), bytes]);
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, bytes);
    originals.set(path, bytes);
  }
  writeFileSync(join(root, ".env"), "TEST_ONLY_SECRET=fixture");
  writeFileSync(join(root, "binary.bin"), Buffer.from([0, 1, 2]));
  writeFileSync(join(root, ".gitignore"), "ignored.txt\n");
  writeFileSync(join(root, "ignored.txt"), "IgnoredNeedle");
  execFileSync("git", ["add", "dist/generated.js"], { cwd: root });
  const store = KnowledgeStore.open({ dbPath: join(dbDir, "k.db"), ledgerPath: join(dbDir, "l.jsonl") });
  t.after(() => store.close());
  const report = await indexRepo({ store, rootPath: root, mode: "rebuild" });
  assert.equal(report.errors, 0);
  const scope = store.db.prepare(`
    SELECT e.snapshot_id AS snapshotId, f.repo_id AS repoId
    FROM effective_snapshot_sources e JOIN source_facts f ON f.id=e.source_fact_id
    WHERE e.file_path='dist/generated.js'
  `).get();
  assert.ok(scope);
  for (const [path, text, encoding, classification] of fixtures) {
    const row = store.db.prepare(`
      SELECT b.encoding, b.raw_bytes, b.decoded_content, f.coverage_json
      FROM effective_snapshot_sources e JOIN source_facts f ON f.id=e.source_fact_id
      JOIN source_blobs b ON b.id=e.source_blob_id
      WHERE e.snapshot_id=? AND e.file_path=?
    `).get(scope.snapshotId, path);
    assert.ok(row, `${path} must remain in the revision source manifest`);
    assert.equal(row.encoding, encoding);
    assert.equal(row.decoded_content, text);
    assert.deepEqual(row.raw_bytes ?? Buffer.from(row.decoded_content, "utf8"), originals.get(path));
    const coverage = JSON.parse(row.coverage_json);
    assert.equal(coverage.classification, classification);
    assert.equal(coverage.gitState, path === "dist/generated.js" ? "tracked" : "untracked");
    const marker = text.match(/\w+Needle/)[0];
    const hits = searchSource(store, scope, {
      query: marker, mode: "exact",
      options: { caseSensitive: true, wholeWord: false, includeGenerated: true, includeVendor: true },
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].filePath, path);
    assert.equal(hits[0].verified, true);
    assert.ok(getSourceHit(store, { ...scope, filePath: path, startLine: 1, contextLines: 0 })?.snippet.includes(marker));
  }
  for (const excluded of [".env", "binary.bin", "ignored.txt"]) {
    assert.equal(getSourceHit(store, { ...scope, filePath: excluded }), null);
  }
});
