import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { build } from "esbuild";
import { KnowledgeStore } from "../packages/knowledge-core/dist/index.js";
import { CODE_KNOWLEDGE_TOOLS_ENABLED } from "../packages/mcp/dist/knowledge-tool-defs.js";

const packagedNode = process.env.PENGUIN_TEST_PACKAGED_NODE;
const runtime = packagedNode ?? process.execPath;
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const metadata = spawnSync(runtime, ["-p", "JSON.stringify({version:process.version,abi:process.versions.modules,arch:process.arch})"], { encoding: "utf8" });
assert.equal(metadata.status, 0, metadata.stderr);
const identity = { ...JSON.parse(metadata.stdout), path: runtime, sha256: digest(runtime), kind: packagedNode ? "packaged-G-node" : "host-node" };
if (packagedNode) {
  assert.equal(identity.version, "v22.23.1");
  assert.equal(identity.abi, "127");
  assert.equal(identity.sha256, "2e3f1286a7eb3736346ed1803e458a0ff909e2b2d5bc746144dcb76970e9b99d");
}

function files(root, prefix = "") {
  return readdirSync(join(root, prefix), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const path = join(prefix, entry.name);
    return entry.isDirectory() ? files(root, path) : [{ path, bytes: lstatSync(join(root, path)).size, sha256: digest(join(root, path)) }];
  });
}

function packageRoot(require, name) {
  let root = dirname(require.resolve(name));
  for (;;) {
    const manifest = join(root, "package.json");
    if (existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === name) return root;
    const parent = dirname(root);
    assert.notEqual(parent, root, `package root not found for ${name}`);
    root = parent;
  }
}

const ENTRIES = ["index", "knowledge-worker", "knowledge-tools"];

// The same release entries built from source as packages/mcp's build:dist does, with the one code-knowledge switch
// (CODE_KNOWLEDGE_TOOLS_ENABLED in knowledge-tool-defs.ts) set to `on`.
async function buildEntries(dist, on) {
  const switchLine = /^export const CODE_KNOWLEDGE_TOOLS_ENABLED: boolean = (true|false);$/m;
  const setSwitch = { name: "code-knowledge-switch", setup(builder) {
    builder.onLoad({ filter: /knowledge-tool-defs\.ts$/ }, ({ path }) => {
      const source = readFileSync(path, "utf8");
      assert.match(source, switchLine, "the switch is one exported constant in knowledge-tool-defs.ts");
      return { contents: source.replace(switchLine, `export const CODE_KNOWLEDGE_TOOLS_ENABLED: boolean = ${on};`), loader: "ts" };
    });
  } };
  for (const entry of ENTRIES) await build({
    entryPoints: [new URL(`../packages/mcp/src/${entry}.ts`, import.meta.url).pathname], outfile: join(dist, `${entry}.js`),
    bundle: true, platform: "node", target: "node18", format: "esm", external: ["better-sqlite3", "onnxruntime-node"], plugins: [setSwitch], logLevel: "silent",
    banner: { js: 'import { createRequire as __pgvCreateRequire } from "node:module"; import { fileURLToPath as __pgvFileURLToPath } from "node:url"; import { dirname as __pgvDirname } from "node:path"; const require = __pgvCreateRequire(import.meta.url); const __filename = __pgvFileURLToPath(import.meta.url); const __dirname = __pgvDirname(__filename);' },
  });
}

async function fixture(t, codeKnowledge) {
  const root = mkdtempSync(join(tmpdir(), "penguin-mcp-owned-release-"));
  const stat = lstatSync(root);
  t.after(() => {
    const current = lstatSync(root);
    assert.ok(current.isDirectory() && !current.isSymbolicLink());
    assert.equal(current.dev, stat.dev); assert.equal(current.ino, stat.ino);
    rmSync(root, { recursive: true });
  });
  const dist = join(root, "dist");
  mkdirSync(dist);
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n', { mode: 0o600 });
  // The shipped entries when they carry the wanted switch state, else the same entries built with it.
  const shipped = codeKnowledge === CODE_KNOWLEDGE_TOOLS_ENABLED;
  if (shipped) for (const entry of ENTRIES) copyFileSync(new URL(`../packages/mcp/dist/${entry}.js`, import.meta.url), join(dist, `${entry}.js`));
  else await buildEntries(dist, codeKnowledge);
  // Relocate just the native packages into a private fixture. The actual G
  // executable is always run in place; neither G nor workspace deps are changed.
  const coreRequire = createRequire(new URL("../packages/knowledge-core/package.json", import.meta.url));
  const sqliteRequire = createRequire(coreRequire.resolve("better-sqlite3"));
  const bindingsRequire = createRequire(sqliteRequire.resolve("bindings"));
  const vecRequire = createRequire(coreRequire.resolve("sqlite-vec"));
  const nativePackages = ["better-sqlite3", "bindings", "file-uri-to-path", "re2-wasm", "sqlite-vec", `sqlite-vec-darwin-${process.arch}`];
  const sourcePackages = nativePackages.map(name => ({ name, path: packagedNode
    ? join(dirname(packagedNode), "node_modules", name)
    : name.startsWith("sqlite-vec-") ? dirname(vecRequire.resolve(`${name}/vec0.dylib`))
    : packageRoot(name === "file-uri-to-path" ? bindingsRequire : name === "bindings" ? sqliteRequire : coreRequire, name) }));
  const before = sourcePackages.map(({ name, path }) => ({ name, path, files: files(path) }));
  for (const { name, path } of sourcePackages) cpSync(path, join(root, "node_modules", name), { recursive: true, dereference: true });
  const paths = { dbPath: join(root, "knowledge.db"), ledgerPath: join(root, "ledger.jsonl") };
  const store = KnowledgeStore.open(paths);
  store.close();
  t.after(() => {
    assert.deepEqual(sourcePackages.map(({ name, path }) => ({ name, path, files: files(path) })), before);
    assert.equal(digest(runtime), identity.sha256);
  });
  return { root, dist, paths, entrySource: shipped ? "packages/mcp/dist" : `built with the switch ${codeKnowledge ? "on" : "off"}`, nativeInputs: before.map(({ name, path, files: rows }) => ({ name, path, files: rows.length, sha256: createHash("sha256").update(JSON.stringify(rows)).digest("hex") })) };
}

function frameReader(child) {
  let buffer = "";
  const pending = new Map();
  const queued = new Map();
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", chunk => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const text = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
      if (!text) continue;
      const frame = JSON.parse(text);
      const waiter = pending.get(frame.id);
      if (waiter) { pending.delete(frame.id); clearTimeout(waiter.timer); waiter.resolve(frame); }
      else queued.set(frame.id, frame);
    }
  });
  return {
    next(id) {
      if (queued.has(id)) { const frame = queued.get(id); queued.delete(id); return Promise.resolve(frame); }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP frame ${id} timed out`)); }, 10_000);
        pending.set(id, { resolve, reject, timer });
      });
    },
    close() { for (const waiter of pending.values()) { clearTimeout(waiter.timer); waiter.reject(new Error("MCP closed")); } pending.clear(); },
  };
}

// Both states of the code-knowledge switch, whichever one packages/mcp/dist ships: only code-knowledge tools use the pool.
for (const codeKnowledge of [true, false]) test(codeKnowledge
  ? "owned release entry loads its emitted worker with unchanged default pool 2/queue 16 (code knowledge on)"
  : "owned release entry with code knowledge off refuses knowledge_note_list and starts no query worker", async t => {
  const f = await fixture(t, codeKnowledge);
  const observed = join(f.root, "workers.jsonl");
  const preload = join(f.root, "observe.mjs");
  writeFileSync(preload, `
    import threads from 'node:worker_threads';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    const Original = threads.Worker;
    threads.Worker = class extends Original {
      constructor(url, options) {
        super(url, options);
        appendFileSync(${JSON.stringify(observed)}, JSON.stringify({type:'start',threadId:this.threadId,url:String(url)})+'\\n');
      }
    };
    syncBuiltinESMExports();
  `, { mode: 0o600 });
  const env = { ...process.env, NODE_PATH: "", PENGUIN_KNOWLEDGE_DB: f.paths.dbPath, PENGUIN_KNOWLEDGE_LEDGER: f.paths.ledgerPath, PENGUIN_CURSOR_SECRET: "synthetic-owned-release-cursor-secret" };
  for (const name of ["PENGUIN_MCP_QUERY_WORKERS", "PENGUIN_MCP_QUERY_MAX_QUEUE", "PENGUIN_MCP_QUERY_TIMEOUT_MS"]) delete env[name];
  const child = spawn(runtime, ["--import", preload, join(f.dist, "index.js")], { cwd: f.root, env, stdio: ["pipe", "pipe", "pipe"] });
  const closed = once(child, "close");
  const reader = frameReader(child);
  let stderr = ""; child.stderr.setEncoding("utf8"); child.stderr.on("data", chunk => { stderr += chunk; });
  const send = (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return reader.next(id);
  };
  try {
    const initialize = await send(1, "initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "owned-release-fixture", version: "1" } });
    assert.equal(initialize.result.serverInfo.name, "penguin-mcp", JSON.stringify(initialize));
    const listed = await send(2, "tools/list", {});
    assert.equal(listed.result.tools.some(tool => tool.name === "knowledge_note_list"), codeKnowledge, "listed exactly while code knowledge is on");
    assert.equal(existsSync(observed), false, "entry/tool discovery must not start SQLite workers");
    const health = (await send(3, "tools/call", { name: "mcp_health", arguments: {} })).result.structuredContent;
    assert.deepEqual(health.queryRuntime, { workers: 2, hardTimeoutMs: 30_000 });
    if (!codeKnowledge) {
      const refused = (await send(10, "tools/call", { name: "knowledge_note_list", arguments: {} })).result;
      assert.equal(refused.isError, true, JSON.stringify(refused));
      assert.equal(refused.structuredContent.error.code, "CODE_KNOWLEDGE_OFF", JSON.stringify(refused));
      assert.equal(existsSync(observed), false, "a refused call must not start SQLite workers");
      assert.equal(stderr, "");
      t.diagnostic(JSON.stringify({ runtime: identity, entrySource: f.entrySource, entry: digest(join(f.dist, "index.js")), refused: refused.structuredContent.error.code, actualWorkerStarts: 0 }));
      return;
    }
    // A cold pool receives all requests before workers finish startup: two
    // running slots + sixteen queued jobs, and the remaining two fail bounded.
    const replies = await Promise.all(Array.from({ length: 20 }, (_, index) => send(10 + index, "tools/call", { name: "knowledge_note_list", arguments: {} })));
    const values = replies.map(reply => reply.result.structuredContent);
    assert.equal(values.filter(value => value.error?.code === "QUERY_BUSY").length, 2, JSON.stringify(values));
    assert.equal(values.filter(value => !value.error && Array.isArray(value.items)).length, 18, JSON.stringify(values));
    const starts = readFileSync(observed, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(starts.length, 2);
    // The entry resolves its own path (macOS: /var is /private/var), so compare against the real path.
    assert.ok(starts.every(start => start.url === new URL(`file://${realpathSync(join(f.dist, "knowledge-worker.js"))}`).href), JSON.stringify(starts));
    const serial = (await send(40, "tools/call", { name: "knowledge_note_list", arguments: {} })).result.structuredContent;
    assert.equal(serial.error, undefined, JSON.stringify(serial));
    assert.equal(readFileSync(observed, "utf8").trim().split("\n").length, 2, "serial reuse must not spawn another worker");
    assert.equal(stderr, "");
    t.diagnostic(JSON.stringify({ runtime: identity, nativeInputs: f.nativeInputs, entrySource: f.entrySource, entry: digest(join(f.dist, "index.js")), worker: digest(join(f.dist, "knowledge-worker.js")), defaultWorkers: 2, defaultQueue: 16, mcpHardTimeoutMs: 30_000, coldAccepted: 18, coldBusy: 2, actualWorkerStarts: starts.length }));
  } finally {
    reader.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const killer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000);
    const [code, signal] = await closed;
    clearTimeout(killer);
    assert.ok(code !== null || signal !== null);
    assert.throws(() => process.kill(child.pid, 0), error => error.code === "ESRCH");
    t.diagnostic(JSON.stringify({ ownedMcpPid: child.pid, code, signal, reaped: true }));
  }
});
