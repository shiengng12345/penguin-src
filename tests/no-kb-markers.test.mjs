// The release gate scripts/check-no-kb-markers.mjs: it must fail on a planted marker anywhere it looks (source, a
// built bundle's text or binary, the MCP tools/list) and pass a clean tree, the allowlisted exceptions and the
// look-alike words it must not flag.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { findHiddenWord, findMarkers, HIDDEN_WORDS, loadAllowlist, printableStrings, scanBundle, scanMcpSurface, scanSource } from "../scripts/check-no-kb-markers.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const script = join(root, "scripts/check-no-kb-markers.mjs");
const allow = loadAllowlist();

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "pg-markers-"));
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}

test("each marker is caught, in any case; look-alikes are not", () => {
  for (const planted of ["knowledge_search", "Penguin Knowledge", "KNOWLEDGE", "代码知识库", "知识库", "penguin-kb", "kb_ask", '"kb_read"']) {
    assert.equal(findMarkers(`const x = "${planted}";`, allow).length, 1, planted);
  }
  for (const fine of ["acknowledged", "Acknowledge the alert", "20_kb_limit", "group_bot_limit_is_20_kb_with_signature", "wiki.example.invalid"]) {
    assert.deepEqual(findMarkers(fine, allow), [], fine);
  }
});

test("hidden words: caught as a whole word in any case by their hash, never spelled out in the scan", () => {
  const hash = createHash("sha256").update("zorbl").digest("hex");
  const hidden = new Map([[5, new Set([hash])]]);
  for (const planted of ["Zorbl", "zorbl-mcp", "ZORBL_DB", "app.zorbl.x"]) assert.equal(findHiddenWord(planted, hidden), "zorbl", planted);
  for (const fine of ["zorbles", "unzorbl", "zorb", "zor bl"]) assert.equal(findHiddenWord(fine, hidden), null, fine);
  for (const [length, hashes] of HIDDEN_WORDS) {
    assert.ok(Number.isInteger(length) && hashes.size > 0);
    for (const h of hashes) assert.match(h, /^[0-9a-f]{64}$/);
  }
});

test("the allowed literal (the historical data folder) passes, a marker beside it on the same line does not", () => {
  assert.deepEqual(findMarkers('return join(homedir(), ".penguin", "knowledge");', allow), []);
  assert.equal(findMarkers('join(homedir(), ".penguin", "knowledge"); // knowledge_search', allow).length, 1);
});

test("source scan: a clean tree passes; a planted marker fails with its file and line; allowlisted paths and generated folders are skipped", () => {
  const dir = tree({
    "src/a.ts": "export const ok = 1;\n",
    "tests/fixtures/upgrade-from-2.0.1/CLAUDE.md": "<!-- BEGIN PENGUIN KNOWLEDGE (auto-managed) -->\n",
    "node_modules/x/index.js": "knowledge",
    "packages/mcp/dist/index.js": "knowledge",
    "packages/cli/bundle/penguin.mjs": "knowledge",
  });
  try {
    assert.deepEqual(scanSource(dir, allow), []);
    writeFileSync(join(dir, "src/b.ts"), "// one\n// two: query Penguin Knowledge first\n");
    assert.deepEqual(scanSource(dir, allow).map((f) => [f.file, f.line]), [["src/b.ts", 2]]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("bundle scan reads binaries as strings and exempts no path", () => {
  const binary = Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from("tool knowledge_explore here"), Buffer.from([0, 0])]);
  assert.match(printableStrings(binary), /knowledge_explore/);
  const dir = tree({ "Contents/Resources/mcp/dist/index.js": "export {};\n" });
  try {
    assert.deepEqual(scanBundle(dir, allow), []);
    mkdirSync(join(dir, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(dir, "Contents/MacOS/app"), binary);
    assert.deepEqual(scanBundle(dir, allow).map((f) => f.file), ["Contents/MacOS/app"]);
    // A path the source scan allows is not exempt inside a bundle.
    mkdirSync(join(dir, "tests/fixtures/upgrade-from-2.0.1"), { recursive: true });
    writeFileSync(join(dir, "tests/fixtures/upgrade-from-2.0.1/x.md"), "knowledge");
    assert.equal(scanBundle(dir, allow).length, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("bundle scan skips only an upstream binary pinned by its exact bytes; one changed byte is scanned again", () => {
  const upstream = Buffer.concat([Buffer.from([0, 0x7f, 0, 0]), Buffer.from("unit kb_x data"), Buffer.from([0, 0])]);
  const pinned = { ...allow, files: new Set([createHash("sha256").update(upstream).digest("hex")]) };
  const dir = tree({ "Contents/Resources/bundle/node": upstream });
  try {
    assert.deepEqual(scanBundle(dir, pinned), []);
    assert.equal(scanBundle(dir, allow).length, 1, "not pinned: scanned");
    const changed = Buffer.from(upstream);
    changed[1] = 0x7e;
    writeFileSync(join(dir, "Contents/Resources/bundle/node"), changed);
    assert.equal(scanBundle(dir, pinned).length, 1, "changed bytes: scanned");
  } finally {
    rmSync(dir, { recursive: true });
  }
  for (const hash of allow.files) assert.match(hash, /^[0-9a-f]{64}$/);
});

test("the allowed literal also passes JSON-escaped, as a source map carries it; a marker in the same map does not", () => {
  const source = 'return join(homedir(), ".penguin", "knowledge");';
  const map = JSON.stringify({ version: 3, sourcesContent: [source] });
  assert.deepEqual(findMarkers(map, allow), []);
  assert.equal(findMarkers(JSON.stringify({ sourcesContent: [`${source}\n// knowledge_search`] }), allow).length, 1);
});

test("tools/list scan names the tool that carries a marker", () => {
  const surface = { instructions: JSON.stringify({ capabilityHash: "a".repeat(64) }), tools: [{ name: "mcp_health", description: "ok" }, { name: "x", description: "Search the code knowledge index" }] };
  assert.deepEqual(scanMcpSurface(surface, allow).map((f) => f.file), ["tools/list:x"]);
  assert.deepEqual(scanMcpSurface({ ...surface, tools: [surface.tools[0]] }, allow), []);
});

test("the command fails (exit 1) on a temporary copy of this repo's scripts with a planted marker, and passes it clean", () => {
  const dir = mkdtempSync(join(tmpdir(), "pg-markers-copy-"));
  try {
    cpSync(join(root, "scripts"), join(dir, "scripts"), { recursive: true });
    cpSync(join(root, "tests/fixtures/upgrade-from-2.0.1"), join(dir, "tests/fixtures/upgrade-from-2.0.1"), { recursive: true });
    const run = () => spawnSync(process.execPath, [join(dir, "scripts/check-no-kb-markers.mjs"), "--source", dir], { encoding: "utf8" });
    let r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /: clean/);
    writeFileSync(join(dir, "scripts/planted.mjs"), 'export const tool = "knowledge_search";\n');
    r = run();
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stdout, /source:scripts\/planted\.mjs:1: \[knowledge\]/);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a missing target is a usage failure, not a pass", () => {
  const r = spawnSync(process.execPath, [script, "--bundle", join(tmpdir(), "definitely-missing-penguin.app")], { encoding: "utf8" });
  assert.equal(r.status, 2);
});
