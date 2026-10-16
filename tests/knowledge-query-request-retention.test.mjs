import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PassThrough, Writable } from "node:stream";
import { EventEmitter } from "node:events";
import { queryObjects } from "node:v8";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { KnowledgeStore } from "../packages/knowledge-core/dist/index.js";
import { runQueryServer, QueryWorkerPool, QueryExecutionQueue } from "../packages/knowledge-cli/dist/query-server.js";
const tick = () => new Promise(resolve => setImmediate(resolve));
const request = id => JSON.stringify({ type: "request", id, capabilityId: "knowledge.capabilities", input: {} }) + "\n";
const outcome = promise => promise.then(value => ({ rejected: false, value }), reason => ({ rejected: true, reason }));
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "penguin-request-retention-")); chmodSync(dir, 0o700);
  const identity = lstatSync(dir), store = KnowledgeStore.open({ dbPath: join(dir, "knowledge.db"), ledgerPath: join(dir, "ledger.jsonl") });
  const input = new PassThrough(), output = new EventEmitter(); output.write = () => true;
  const deps = { storeExists: () => true, openStore: () => store, out() {}, err() {} };
  let actualPool, poolClosed = false;
  const originalClose = QueryWorkerPool.prototype.close;
  QueryWorkerPool.prototype.close = async function () { actualPool = this; await originalClose.call(this); poolClosed = true; };
  return { dir, store, input, output, deps, assertClosed() { assert.equal(store.db.open, false); assert.equal(poolClosed, true); assert(actualPool.slots.every(slot => slot.worker.threadId === -1 && !slot.current)); assert.equal(actualPool.retiringWorkers.size, 0); assert.equal(actualPool.queue.length, 0); }, async cleanup() { QueryWorkerPool.prototype.close = originalClose; input.destroy(); if (actualPool) await originalClose.call(actualPool); store.close(); const current = lstatSync(dir); assert(current.isDirectory() && !current.isSymbolicLink() && current.dev === identity.dev && current.ino === identity.ino && current.uid === identity.uid); rmSync(dir, { recursive: true }); } };
}

test("completed protocol requests do not retain a Promise per response until EOF", async () => {
  const f = fixture(), hash = createHash("sha256"); let waiting, responseCount = 0;
  f.output.write = chunk => { const frame = JSON.parse(chunk); if (frame.type === "response") { assert.equal(frame.ok, true); assert.equal(frame.result.contractVersion, "2"); hash.update(frame.id + ":" + frame.result.capabilityHash + "\n"); responseCount++; const resolve = waiting; waiting = null; assert(resolve); resolve(); } return true; };
  const done = outcome(runQueryServer(f.deps, f.input, f.output));
  async function batch(offset) { for (let n = 0; n < 500; n++) { const response = new Promise(resolve => { waiting = resolve; }); f.input.write(request("caps-" + (offset + n))); await response; } await tick(); await tick(); return { promises: queryObjects(Promise), heapUsed: process.memoryUsage().heapUsed }; }
  try {
    const first = await batch(0), second = await batch(500);
    console.log(JSON.stringify({ diagnostic: "v8.queryObjects(Promise) performs diagnostic GC; not native/RSS budget", runtime: process.version, first, second, retainedDelta: second.promises - first.promises, responses: responseCount, responseHash: hash.digest("hex"), defaultWarmupEnabled: process.env.PENGUIN_QUERY_NO_WARMUP !== "1", actualSQLite: true }));
    assert(second.promises - first.promises < 50, "settled tasks must not accumulate with each response");
  } finally { f.input.end(); const result = await done; assert.equal(result.rejected, false); f.assertClosed(); await f.cleanup(); }
});

test("hello output failure including undefined still closes the actual store and pool", async () => {
  const f = fixture(); f.output.write = () => { throw undefined; };
  try { const result = await outcome(runQueryServer(f.deps, f.input, f.output)); assert.equal(result.rejected, true); assert.equal(result.reason, undefined); f.assertClosed(); }
  finally { await f.cleanup(); }
});

test("response output failure is preserved after task settlement with no unhandled rejection", async () => {
  const f = fixture(); const sentinel = new Error("controlled response output failure");
  f.output.write = chunk => { if (JSON.parse(chunk).type === "response") throw sentinel; return true; };
  const done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.input.write(request("fail")); await tick(); f.input.end(); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { await f.cleanup(); }
});

test("framing output failure closes all actual resources", async () => {
  const f = fixture(), sentinel = new Error("controlled framing output failure"); f.output.write = chunk => { if (JSON.parse(chunk).type === "response") throw sentinel; return true; };
  const done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.input.end("not-json\n"); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { await f.cleanup(); }
});

test("input stream failure remains observable and closes worker/store", async () => {
  const f = fixture(), sentinel = new Error("controlled input failure"), done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.input.destroy(sentinel); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { await f.cleanup(); }
});

test("asynchronous output error stops input and closes actual resources", async () => {
  const f = fixture(), sentinel = new Error("controlled async output failure"), done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.output.emit("error", sentinel); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { f.input.end(); await f.cleanup(); }
});

test("EOF waits pending dispatch before closing resources", async () => {
  const f = fixture(), originalRun = QueryExecutionQueue.prototype.run; let release, started;
  const began = new Promise(resolve => { started = resolve; });
  QueryExecutionQueue.prototype.run = function (mutating, work) { return originalRun.call(this, mutating, async () => { started(); await new Promise(resolve => { release = resolve; }); return work(); }); };
  let responseCount = 0; f.output.write = chunk => { if (JSON.parse(chunk).type === "response") responseCount++; return true; };
  const done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.input.end(request("pending")); await began; await tick(); assert.equal(f.store.db.open, true); assert.equal(responseCount, 0); release(); const result = await done; assert.equal(result.rejected, false); assert.equal(responseCount, 1); f.assertClosed(); }
  finally { QueryExecutionQueue.prototype.run = originalRun; release?.(); await done; await f.cleanup(); }
});

test("multiple failed dispatch settlements keep first undefined rejection and drain all", async () => {
  const f = fixture(), originalRun = QueryExecutionQueue.prototype.run; const releases = []; let started;
  const began = new Promise(resolve => { started = resolve; });
  QueryExecutionQueue.prototype.run = () => new Promise((resolve, reject) => { releases.push(reject); if (releases.length === 2) started(); });
  const done = outcome(runQueryServer(f.deps, f.input, f.output));
  try { f.input.end(request("first") + request("second")); await began; releases[0](undefined); await tick(); assert.equal(f.store.db.open, true, "second pending task must be drained"); releases[1](new Error("second controlled failure")); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, undefined); f.assertClosed(); }
  finally { QueryExecutionQueue.prototype.run = originalRun; releases.forEach(reject => reject()); await done; await f.cleanup(); }
});

test("pool cleanup failure still closes store and does not replace earlier output failure", async () => {
  const f = fixture(), close = QueryWorkerPool.prototype.close, cleanup = new Error("controlled pool close failure");
  QueryWorkerPool.prototype.close = async function () { await close.call(this); throw cleanup; }; f.output.write = () => { throw undefined; };
  try { const result = await outcome(runQueryServer(f.deps, f.input, f.output)); assert.equal(result.rejected, true); assert.equal(result.reason, undefined); f.assertClosed(); }
  finally { QueryWorkerPool.prototype.close = close; await f.cleanup(); }
});

test("hello output error event before input interface exists still cleans up", async () => {
  const f = fixture(), sentinel = new Error("controlled hello output event");
  f.output.write = () => { f.output.emit("error", sentinel); return true; };
  try { const result = await outcome(runQueryServer(f.deps, f.input, f.output)); assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { await f.cleanup(); }
});

test("pool cleanup failure alone stays observable after the store closes", async () => {
  const f = fixture(), close = QueryWorkerPool.prototype.close, sentinel = new Error("controlled cleanup-only failure");
  QueryWorkerPool.prototype.close = async function () { await close.call(this); throw sentinel; };
  try { const done = outcome(runQueryServer(f.deps, f.input, f.output)); f.input.end(); const result = await done; assert.equal(result.rejected, true); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { QueryWorkerPool.prototype.close = close; await f.cleanup(); }
});

test("EOF waits actual delayed output failure instead of reporting success first", async () => {
  const f = fixture(), sentinel = new Error("controlled delayed write failure"); let completed;
  const writeFinished = new Promise(resolve => { completed = resolve; });
  const output = new Writable({ write(chunk, encoding, callback) { if (JSON.parse(chunk).type === "response") setTimeout(() => { callback(sentinel); completed(); }, 150); else callback(); }, destroy(error, callback) { setTimeout(() => callback(error), 200); } });
  const done = outcome(runQueryServer(f.deps, f.input, output));
  try { f.input.end(request("late-write")); const result = await done; await writeFinished; assert.equal(result.rejected, true, "write failure must remain part of EOF drain"); assert.equal(result.reason, sentinel); f.assertClosed(); }
  finally { output.destroy(); await f.cleanup(); }
});

test("EOF waits successful real output completion without closing borrowed output", async () => {
  const f = fixture(); let started, complete = false;
  const writeStarted = new Promise(resolve => { started = resolve; });
  const output = new Writable({ write(chunk, encoding, callback) { if (JSON.parse(chunk).type === "response") { started(); setTimeout(() => { complete = true; callback(); }, 50); } else callback(); } });
  const done = outcome(runQueryServer(f.deps, f.input, output));
  try { f.input.end(request("successful-write")); await writeStarted; assert.equal(f.store.db.open, true); assert.equal(complete, false); const result = await done; assert.equal(result.rejected, false); assert.equal(complete, true); f.assertClosed(); assert.equal(output.destroyed, false); assert.equal(output.writableEnded, false); assert.equal(output.listenerCount("error"), 0); assert.equal(output.listenerCount("close"), 0); }
  finally { output.destroy(); await f.cleanup(); }
});


async function deferredOutputChild() {
  const { Writable, PassThrough } = await import("node:stream");
  const { runQueryServer } = await import(process.argv[1]);
  const variant = process.argv[2], sentinel = new Error("controlled deferred destruction " + variant);
  const input = new PassThrough(); let opened = 0, closed = false;
  const output = new Writable({ emitClose: !variant.startsWith("no-close"), autoDestroy: variant !== "no-auto", write(chunk, encoding, callback) { queueMicrotask(() => callback(sentinel)); }, destroy(error, callback) { setTimeout(() => callback(variant === "close-only" || variant === "no-close-null" ? null : error), 20); } });
  const closeObserved = () => { closed = true; }; output.on("close", closeObserved);
  process.once("uncaughtExceptionMonitor", (error, origin) => console.log(JSON.stringify({ event: "uncaught", sameSentinel: error === sentinel, origin })));
  let original = false, deadline;
  const invoke = runQueryServer({ storeExists: () => false, openStore() { opened++; throw new Error("unexpected Store open"); } }, input, output);
  const watchdog = new Promise((resolve, reject) => { deadline = setTimeout(() => reject(new Error("failed-write lifecycle did not settle after destruction")), 150); });
  try { await Promise.race([invoke, watchdog]); }
  catch (error) { original = error === sentinel; }
  finally { clearTimeout(deadline); input.destroy(); }
  await new Promise(resolve => setImmediate(resolve));
  const pendingSchedules = process.getActiveResourcesInfo().filter(type => type === "Timeout" || type === "Immediate");
  console.log(JSON.stringify({ event: "function-return", variant, original, closeEventObserved: closed, publicClosed: output.closed, errorListeners: output.listenerCount("error"), closeListeners: output.listenerCount("close"), destroyed: output.destroyed, opened, pendingSchedules }));
  const lifecycleComplete = pendingSchedules.length === 0 && original && !opened && output.listenerCount("error") === 0 && output.listenerCount("close") === 1 && (variant === "no-auto" ? !output.closed && !output.destroyed : output.closed && (variant.startsWith("no-close") ? !closed : closed));
  await new Promise(resolve => setTimeout(resolve, 40));
  if (!lifecycleComplete) throw new Error("incomplete failed-write lifecycle or listener cleanup");
  output.off("close", closeObserved); if (!output.destroyed) output.destroy();
  console.log(JSON.stringify({ event: "success", variant, runtime: process.version }));
}
for (const variant of ["deferred-error", "close-only", "no-auto", "no-close-null", "no-close-error"]) test("failed hello Writable lifecycle without external error listener: " + variant, async () => {
  const module = fileURLToPath(new URL("../packages/knowledge-cli/dist/query-server.js", import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "--eval", "(" + deferredOutputChild.toString() + ")()", module, variant], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", spawnError;
  const collect = field => chunk => { if (field === "stdout") stdout += chunk; else stderr += chunk; if (stdout.length + stderr.length > 16384) child.kill("SIGKILL"); };
  child.stdout.on("data", collect("stdout")); child.stderr.on("data", collect("stderr")); child.on("error", error => { spawnError = error; });
  const done = new Promise(resolve => child.once("close", (code, signal) => resolve({ code, signal })));
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 3000);
  try { const terminal = await done; console.log(JSON.stringify({ event: "deferred_output_child_reaped", pid: child.pid, variant, ...terminal, stdout, stderr })); assert.equal(spawnError, undefined); assert.equal(terminal.signal, null); assert.equal(terminal.code, 0, stderr); assert(!stdout.includes('"event":"uncaught"')); assert(stdout.includes('"event":"success"')); }
  finally { clearTimeout(watchdog); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await done; child.stdout.destroy(); child.stderr.destroy(); }
});
