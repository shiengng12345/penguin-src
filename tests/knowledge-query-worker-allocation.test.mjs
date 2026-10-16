import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { QueryWorkerPool } from "../packages/knowledge-cli/dist/query-server.js";

const sqlitePath = createRequire(new URL("../packages/knowledge-core/package.json", import.meta.url)).resolve("better-sqlite3");
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function fixture(options = {}, startup = "") {
  const dir = mkdtempSync(join(tmpdir(), "penguin-query-allocation-"));
  chmodSync(dir, 0o700);
  const identity = lstatSync(dir);
  const startsPath = join(dir, "starts.jsonl");
  const workerPath = join(dir, "worker.cjs");
  writeFileSync(workerPath, `
    const { parentPort, workerData, threadId } = require('node:worker_threads');
    const { appendFileSync } = require('node:fs');
    appendFileSync(workerData.ledgerPath, JSON.stringify({ threadId }) + '\\n');
    ${startup}
    const Database = require(${JSON.stringify(sqlitePath)});
    const db = new Database(':memory:');
    parentPort.on('message', request => {
      if (request.input.crash) throw new Error('owned worker crash');
      if (request.input.sqlite) db.prepare('WITH RECURSIVE seq(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM seq WHERE x<1000000) SELECT sum(x) FROM seq').get();
      setTimeout(() => parentPort.postMessage({ type: 'result', id: request.id, ok: true, result: { threadId } }), request.input.delayMs ?? 0);
    });
  `, { mode: 0o600 });
  const pool = new QueryWorkerPool({ dbPath: join(dir, "unused.db"), ledgerPath: startsPath, workerUrl: pathToFileURL(workerPath), timeoutMs: 2000, ...options });
  const starts = () => existsSync(startsPath) ? readFileSync(startsPath, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
  return { pool, starts, async cleanup() { await pool.close(); const current = lstatSync(dir); assert.ok(current.isDirectory() && !current.isSymbolicLink()); assert.equal(current.dev, identity.dev); assert.equal(current.ino, identity.ino); rmSync(dir, { recursive: true }); } };
}

// Keep the monotonic clock and native timers real; control only delivery of a
// timer notification so an early wakeup does not depend on scheduler jitter.
function controlTimerNotifications(t) {
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  const notifications = [];
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const notification = { callback: () => callback(...args), delay, active: true };
    notification.timer = nativeSetTimeout(() => {
      notification.active = false;
      notification.callback();
    }, delay);
    notifications.push(notification);
    return notification.timer;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    const notification = notifications.find(item => item.timer === timer);
    if (notification) notification.active = false;
    nativeClearTimeout(timer);
  });
  return {
    notifications,
    active: () => notifications.filter(item => item.active).length,
    notify(notification) {
      nativeClearTimeout(notification.timer);
      notification.active = false;
      notification.callback();
    },
  };
}

test("early timeout notification permits a result within the actual execution budget", async (t) => {
  const f = fixture({ size: 1 });
  try {
    const warm = await f.pool.run("knowledge.warmup", {});
    const timers = controlTimerNotifications(t);
    const budgetMs = 1000;
    const startedAt = performance.now();
    const query = f.pool.run("knowledge.search", { delayMs: 20 }, undefined, budgetMs)
      .then(result => ({ result }), error => ({ error }));
    const early = timers.notifications[0];
    assert.equal(early.delay, budgetMs);
    const elapsedBeforeNotificationMs = performance.now() - startedAt;
    assert.ok(elapsedBeforeNotificationMs < budgetMs);
    timers.notify(early);
    const outcome = await query;
    assert.equal(outcome.error, undefined, "a timer notification before the deadline must not reject the query");
    assert.equal(outcome.result.threadId, warm.threadId);
    assert.equal(f.starts().length, 1, "early notification must not retire the worker");
    assert.equal(timers.active(), 0, "success must clear the rearmed timeout");
    const notificationsAfterSuccess = timers.notifications.length;
    timers.notify(early);
    assert.equal(timers.notifications.length, notificationsAfterSuccess, "a settled job must not rearm");
    assert.equal(timers.active(), 0);
    assert.equal((await f.pool.run("knowledge.search", {})).threadId, warm.threadId);
    assert.equal(timers.active(), 0);
    t.diagnostic(JSON.stringify({ elapsedBeforeNotificationMs, budgetMs, outcome: "success", workersStarted: f.starts().length }));
  } finally { await f.cleanup(); }
});

test("early timeout notification still expires an overdue job with actual elapsed and typed scope", async (t) => {
  const f = fixture({ size: 1 });
  try {
    await f.pool.run("knowledge.warmup", {});
    const timers = controlTimerNotifications(t);
    const budgetMs = 40;
    const input = { name: "knowledge_search", arguments: { scope: { paths: ["owned/deadline-fixture.ts"] } }, delayMs: 200 };
    const startedAt = performance.now();
    const query = f.pool.run("knowledge.mcp_tool", input, undefined, budgetMs);
    const rejection = assert.rejects(query, error => {
      assert.equal(error.code, "QUERY_TIMEOUT");
      assert.equal(error.details.capability, "knowledge.search");
      assert.equal(error.details.budgetMs, budgetMs);
      assert.ok(error.details.elapsedMs >= budgetMs);
      assert.deepEqual(error.details.scope, input.arguments.scope);
      assert.equal(error.details.scopeStatus, "requested");
      assert.equal(error.retryable, true);
      assert.match(error.details.nextAction, /retry/i);
      assert.match(error.remediation, /scope|limit/i);
      t.diagnostic(JSON.stringify({ elapsedMs: error.details.elapsedMs, budgetMs, outcome: error.code }));
      return true;
    });
    assert.ok(performance.now() - startedAt < budgetMs);
    timers.notify(timers.notifications[0]);
    await rejection;
    assert.equal(timers.active(), 0);
    assert.ok((await f.pool.run("knowledge.search", {})).threadId > 0);
    assert.equal(f.starts().length, 2, "an actual timeout must retire and replace the worker");
    assert.equal(timers.active(), 0);
  } finally { await f.cleanup(); }
});

for (const stop of ["cancel", "close"]) test(`${stop} after early timeout notification clears timers and prevents stale rearming`, async (t) => {
  const f = fixture({ size: 1 });
  try {
    await f.pool.run("knowledge.warmup", {});
    const timers = controlTimerNotifications(t);
    const controller = new AbortController();
    const startedAt = performance.now();
    const query = f.pool.run("knowledge.search", { delayMs: 200 }, controller.signal, 1000)
      .then(result => ({ result }), error => ({ error }));
    const early = timers.notifications[0];
    assert.ok(performance.now() - startedAt < 1000);
    timers.notify(early);
    if (stop === "cancel") controller.abort();
    else await f.pool.close();
    assert.equal((await query).error?.code, stop === "cancel" ? "CANCELLED" : "QUERY_RUNTIME_CLOSED");
    assert.equal(timers.active(), 0);
    const notificationsAfterStop = timers.notifications.length;
    timers.notify(early);
    assert.equal(timers.notifications.length, notificationsAfterStop, "a stopped job must not rearm");
    assert.equal(timers.active(), 0);
  } finally { await f.cleanup(); }
});

test("untouched construction and close start no workers", async () => {
  const f = fixture();
  try { await pause(150); assert.equal(f.starts().length, 0); await f.pool.close(); assert.equal(f.starts().length, 0); }
  finally { await f.cleanup(); }
});

test("warmup and serial demand reuse one worker; overlapping demand opens the second", async () => {
  const f = fixture({ size: 2 });
  try {
    const warm = await f.pool.run("knowledge.warmup", {});
    for (let i = 0; i < 5; i++) assert.equal((await f.pool.run("knowledge.search", {})).threadId, warm.threadId);
    assert.equal(f.starts().length, 1);
    const results = await Promise.all([f.pool.run("knowledge.search", { delayMs: 100 }), f.pool.run("knowledge.search", {})]);
    assert.equal(new Set(results.map(r => r.threadId)).size, 2);
    assert.equal(f.starts().length, 2);
  } finally { await f.cleanup(); }
});

test("zero queue accepts unopened capacity and rejects only excess simultaneous demand", async () => {
  const f = fixture({ size: 2, maxQueue: 0 });
  try {
    const first = f.pool.run("knowledge.search", { delayMs: 100 });
    const second = f.pool.run("knowledge.search", { delayMs: 100 });
    await assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_BUSY" });
    assert.equal(new Set((await Promise.all([first, second])).map(r => r.threadId)).size, 2);
  } finally { await f.cleanup(); }
});

test("configured capacity retains default, lower and upper bounds", async () => {
  for (const [size, capacity] of [[undefined, 2], [0, 1], [99, 4]]) {
    const f = fixture({ size, maxQueue: 0 });
    try {
      const jobs = Array.from({ length: capacity }, () => f.pool.run("knowledge.search", { delayMs: 100 }));
      await assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_BUSY" });
      assert.equal(new Set((await Promise.all(jobs)).map(r => r.threadId)).size, capacity);
      assert.equal(f.starts().length, capacity);
    } finally { await f.cleanup(); }
  }
});

test("synchronous worker constructor failure settles each job with a typed startup error", async () => {
  const pool = new QueryWorkerPool({ dbPath: "unused", ledgerPath: "unused", workerUrl: new URL("https://invalid.example/worker.js"), maxQueue: 0 });
  try {
    for (let i = 0; i < 3; i++) await assert.rejects(pool.run("knowledge.search", {}), { code: "QUERY_WORKER_STARTUP" });
  } finally { await pool.close(); }
});

test("failed startup has bounded recovery and starts again only for subsequent demand", async () => {
  const f = fixture({ size: 1 }, "throw new Error('owned startup failure');");
  try {
    await assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_WORKER_CRASH" });
    await pause(150); assert.equal(f.starts().length, 1);
    await assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_WORKER_CRASH" });
    await pause(150); assert.equal(f.starts().length, 2);
  } finally { await f.cleanup(); }
});

test("queued work receives its execution budget only after dispatch", async () => {
  const f = fixture({ size: 1 });
  try {
    await f.pool.run("knowledge.warmup", {});
    const first = f.pool.run("knowledge.search", { delayMs: 150 });
    const queued = f.pool.run("knowledge.search", {}, undefined, 40);
    const results = await Promise.all([first, queued]);
    assert.equal(results[0].threadId, results[1].threadId);
  } finally { await f.cleanup(); }
});

for (const stop of ["timeout", "cancel"]) test(`${stop} rejects a blocked SQLite query while the healthy concurrent worker continues`, async () => {
  const f = fixture({ size: 2 });
  try {
    const ready = await Promise.all([f.pool.run("knowledge.search", { delayMs: 100 }), f.pool.run("knowledge.search", { delayMs: 100 })]);
    const controller = new AbortController();
    const blocked = f.pool.run("knowledge.search", { sqlite: true }, controller.signal, stop === "timeout" ? 80 : 2000);
    const rejection = assert.rejects(blocked, { code: stop === "timeout" ? "QUERY_TIMEOUT" : "CANCELLED" });
    const healthy = f.pool.run("knowledge.search", { delayMs: 120 });
    if (stop === "cancel") { await pause(40); controller.abort(); }
    await rejection;
    const recovery = f.pool.run("knowledge.search", {});
    assert.equal((await healthy).threadId, ready[1].threadId);
    assert.ok((await recovery).threadId > 0);
    assert.equal(f.starts().length, 3);
  } finally { await f.cleanup(); }
});

test("crash rejects its job and preserves concurrent worker and queued work", async () => {
  const f = fixture({ size: 2 });
  try {
    await Promise.all([f.pool.run("knowledge.search", { delayMs: 100 }), f.pool.run("knowledge.search", { delayMs: 100 })]);
    const crash = assert.rejects(f.pool.run("knowledge.search", { crash: true }), { code: "QUERY_WORKER_CRASH" });
    const healthy = f.pool.run("knowledge.search", { delayMs: 120 });
    const queued = f.pool.run("knowledge.search", {});
    await Promise.all([crash, healthy, queued]);
    assert.equal(f.starts().length, 3);
  } finally { await f.cleanup(); }
});

test("concurrent close callers await the same cleanup and settle queued and in-flight work", async () => {
  const f = fixture({ size: 1 });
  try {
    await f.pool.run("knowledge.warmup", {});
    const active = assert.rejects(f.pool.run("knowledge.search", { sqlite: true }), { code: "QUERY_RUNTIME_CLOSED" });
    const queued = assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_RUNTIME_CLOSED" });
    const first = f.pool.close(), second = f.pool.close();
    assert.equal(first, second);
    await Promise.all([first, second, active, queued]);
    await assert.rejects(f.pool.run("knowledge.search", {}), { code: "QUERY_RUNTIME_CLOSED" });
  } finally { await f.cleanup(); }
});
