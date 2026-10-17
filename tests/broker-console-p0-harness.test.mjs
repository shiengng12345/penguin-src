// tests/broker-console-p0-harness.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  assertScratchWrite, assertScratchExec, scratchNamespace, summarize, result, runWithScratchWith, exec,
} from "../scripts/broker-console-p0/harness.mjs";
import { loadOptional } from "../scripts/broker-console-p0/load-optional.mjs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const NS = scratchNamespace("123-456");

test("scratch namespace is under public with the p0 prefix", () => {
  assert.equal(NS, "public/penguin-p0-123-456");
});

test("GET on a non-scratch topic stats is refused", () => {
  assert.throws(() => assertScratchWrite("GET", "/admin/v2/persistent/public/default/fpms_topup/stats", NS), /scratch guard/);
});

test("allow-listed reads outside scratch pass", () => {
  for (const p of ["/admin/v2/brokers/version", "/admin/v2/clusters", "/admin/v2/broker-stats/topics",
    "/admin/v3/transactions/coordinators", "/admin/v2/namespaces/public", "/admin/v2/brokers/configuration/runtime"]) {
    assertScratchWrite("GET", p, NS);
  }
});

test("allow-listed paths are GET only", () => {
  assert.throws(() => assertScratchWrite("DELETE", "/admin/v2/namespaces/public", NS), /scratch guard/);
  assert.throws(() => assertScratchWrite("PUT", "/admin/v2/clusters", NS), /scratch guard/);
});

test("peek/examinemessage/ledger/stats GETs on non-scratch topics are refused", () => {
  for (const p of [
    "/admin/v2/persistent/public/default/t/subscription/s/position/1",
    "/admin/v2/persistent/public/default/t/examinemessage?initialPosition=earliest&messagePosition=1",
    "/admin/v2/persistent/public/default/t/ledger/1/entry/1",
    "/admin/v2/persistent/public/default/t/internalStats",
    "/admin/v2/non-persistent/public/default/t/stats",
  ]) assert.throws(() => assertScratchWrite("GET", p, NS), /scratch guard/);
});

test("scratch GET peek passes", () => {
  assertScratchWrite("GET", `/admin/v2/persistent/${NS}/t1/subscription/s/position/1`, NS);
  assertScratchWrite("GET", `/admin/v2/persistent/${NS}/t1/examinemessage?initialPosition=earliest&messagePosition=1`, NS);
});

test("writes inside the scratch namespace are allowed", () => {
  assertScratchWrite("PUT", `/admin/v2/persistent/${NS}/t1`, NS);
  assertScratchWrite("PUT", `/admin/v2/namespaces/${NS}`, NS);
  assertScratchWrite("DELETE", `/admin/v2/namespaces/${NS}?force=true`, NS);
  assertScratchWrite("POST", `/admin/v2/schemas/${NS}/t1/schema`, NS);
});

for (const bad of [
  "/admin/v2/persistent/public/default/fpms_topup",
  "/admin/v2/persistent/public/penguin-p0-123-4567/t1",          // prefix lookalike
  `/admin/v2/persistent/public/penguin-p0-123-456/../default/t1`,
  `/admin/v2/persistent/public%2Fpenguin-p0-123-456/t1`,
  `/admin/v2/persistent/other/penguin-p0-123-456/t1`,
  `/admin/v2/namespaces/public/default`,
  "/admin/v2/persistent/public/penguin-p0-123-456/.\t./default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456/.\n./default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456/.\r./default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456/%2e%2e/default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456//t1",
  "//admin/v2/persistent/public/penguin-p0-123-456/t1",
  "//evil.example/admin/v2/persistent/public/penguin-p0-123-456/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456\\..\\default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456/t1;/../../default/t1",
  "/admin/v2/persistent/public/penguin-p0-123-456/.\t./default/t1?x=1",
  "/admin/v2/persistent/public/penguin-p0-123-456/t\t1/../../default/x",
]) {
  test(`write outside scratch is refused: ${bad}`, () => {
    for (const m of ["PUT", "POST", "DELETE"]) {
      assert.throws(() => assertScratchWrite(m, bad, NS), /scratch guard/);
    }
  });
}

test("summarize computes min/median/p95/max", () => {
  const s = summarize([5, 1, 3, 2, 4, 6, 7, 8, 9, 10]);
  assert.deepEqual(s, { n: 10, min: 1, median: 5.5, p95: 10, max: 10 });
});

test("result rejects verdicts outside the allowed set", () => {
  assert.throws(() => result("V1", "not validated", "x", []), /verdict/);
  assert.equal(result("V1", "confirmed", "ok", []).verdict, "confirmed");
});

function makeAdmin({ create = 204, del = 204, list = { status: 200, json: [] } } = {}) {
  const calls = [];
  const fn = async (_ctx, method, path) => {
    calls.push(`${method} ${path}`);
    if (method === "PUT") return { status: create, text: "created?", json: null, ms: 1 };
    if (method === "DELETE") return { status: del, text: "boom", json: null, ms: 1 };
    return { status: list.status, text: "", json: list.json, ms: 1 };
  };
  return { fn, calls };
}
const NSP = "public/penguin-p0-123-456";

test("runWithScratch reports probe error and cleanup error separately", async () => {
  const { fn, calls } = makeAdmin({ del: 500 });
  await assert.rejects(
    runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => { throw new Error("probe failed"); }),
    (err) => err instanceof AggregateError && err.errors.length === 2 &&
      /probe failed/.test(err.errors[0].message) && /HTTP 500/.test(err.errors[1].message),
  );
  assert.ok(calls.some((c) => c.startsWith(`DELETE /admin/v2/namespaces/${NSP}`)));
});

test("probe throws + cleanup ok -> exactly one error", async () => {
  const { fn } = makeAdmin();
  await assert.rejects(
    runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => { throw new Error("probe failed"); }),
    (err) => err instanceof AggregateError && err.errors.length === 1 && /probe failed/.test(err.errors[0].message),
  );
});

test("success returns the probe value when cleanup verifies", async () => {
  const { fn } = makeAdmin();
  assert.equal(await runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 42), 42);
});

test("create failure: DELETE not attempted and error reported", async () => {
  const { fn, calls } = makeAdmin({ create: 500 });
  await assert.rejects(
    runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && err.errors.length === 1 && /create scratch namespace: HTTP 500/.test(err.errors[0].message),
  );
  assert.ok(!calls.some((c) => c.startsWith("DELETE")));
});

test("create 409 (namespace pre-existing): no DELETE issued and the run throws", async () => {
  const { fn, calls } = makeAdmin({ create: 409 });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1), AggregateError);
  assert.ok(!calls.some((c) => c.startsWith("DELETE")));
});

test("cleanup: non-array listing is a cleanup error", async () => {
  const { fn } = makeAdmin({ list: { status: 200, json: { message: "nope" } } });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && /listing unusable/.test(err.errors[0].message));
});

test("cleanup: non-200 listing is a cleanup error", async () => {
  const { fn } = makeAdmin({ list: { status: 500, json: [] } });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && /listing unusable/.test(err.errors[0].message));
});

test("cleanup: namespace still listed is a cleanup error", async () => {
  const { fn } = makeAdmin({ list: { status: 200, json: [NSP] } });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && /still listed/.test(err.errors[0].message));
});

const T = `persistent://${NSP}/t1`;
test("assertScratchExec allows a scratch produce", () => {
  assertScratchExec(["bin/pulsar-client", "produce", T, "-m", "hi", "-n", "3"], NSP);
  assertScratchExec(["bin/pulsar-perf", "produce", `non-persistent://${NSP}/t2`], NSP);
});

test("assertScratchExec refuses bad commands", () => {
  const bad = [
    ["bin/pulsar-client", "produce", "t1", "-m", "x"],
    ["bin/pulsar-client", "produce", "persistent://public/default/fpms_topup", "-m", "x"],
    ["bin/pulsar-client", "produce", T, "persistent://public/default/fpms_topup"],
    ["bin/pulsar-client", "produce", `persistent://${NSP}/a/b`],
    ["bin/pulsar-client", "produce", `persistent://${NSP}-x/t1`],
    ["bin/pulsar-admin", "topics", "delete", T],
    ["sh", "-c", "curl localhost:8080"],
    ["bin/pulsar-client", "consume", T],
    ["bin/pulsar-client", "produce", T, "-c", "curl"],
    ["bin/pulsar-client", "produce", T, "http://localhost:8080/x"],
  ];
  for (const a of bad) assert.throws(() => assertScratchExec(a, NSP), /scratch guard/, a.join(" "));
});

test("assertScratchExec refuses extra positionals, URL flags and unknown flags", () => {
  const bad = [
    ["bin/pulsar-client", "produce", T, `persistent://${NSP}/second`],
    ["bin/pulsar-client", "produce", T, "-m", "x", `persistent://${NSP}/second`],
    ["bin/pulsar-client", "produce", T, "--admin-url", "http://example:8080"],
    ["bin/pulsar-client", "produce", T, "--service-url=pulsar://example:6650"],
    ["bin/pulsar-client", "produce", T, "-u", "x"],
    ["bin/pulsar-client", "produce", T, "--bogus", "1"],
    ["bin/pulsar-client", "produce", T, "-m"],
  ];
  for (const a of bad) assert.throws(() => assertScratchExec(a, NSP), /scratch guard/, a.join(" "));
});

test("assertScratchExec allows a value-schema flag but not a topic-shaped value", () => {
  assertScratchExec(["bin/pulsar-client", "produce", T, "-vs", 'avro:{"type":"record","name":"O","fields":[]}', "-m", "{}"], NSP);
  assertScratchExec(["bin/pulsar-client", "produce", T, "--value-schema=json:{}", "-m", "{}"], NSP);
  assert.throws(() => assertScratchExec(["bin/pulsar-client", "produce", T, "-vs", "persistent://public/default/fpms_topup"], NSP), /scratch guard/);
  assert.throws(() => assertScratchExec(["bin/pulsar-client", "produce", T, "-vs"], NSP), /scratch guard/);
});

test("exec requires a container", async () => {
  await assert.rejects(exec({ ns: NSP, container: null, log: [] }, ["bin/pulsar-client", "produce", T]), /scratch guard/);
  await assert.rejects(exec({ ns: NSP, container: "", log: [] }, ["bin/pulsar-client", "produce", T]), /scratch guard/);
});

test("allow-listed runtime config path is GET only", () => {
  assert.throws(() => assertScratchWrite("PUT", "/admin/v2/brokers/configuration/runtime", NS), /scratch guard/);
  assert.throws(() => assertScratchWrite("GET", "/admin/v2/brokers/configuration/runtime/x", NS), /scratch guard/);
});

// ---- loadOptional (R3) ----
async function withTempModules(files, fn) {
  const dir = await mkdtemp(join(tmpdir(), "p0-load-"));
  try {
    for (const [name, src] of Object.entries(files)) await writeFile(join(dir, name), src);
    return await fn(pathToFileURL(`${dir}/`).href);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("loadOptional returns [] when the module file is absent", async () => {
  await withTempModules({}, async (base) => {
    assert.deepEqual(await loadOptional("probes-messages.mjs", "messageProbes", base), []);
  });
});

test("loadOptional returns the export when the module exists", async () => {
  await withTempModules({ "probes-messages.mjs": "export const messageProbes = [{ id: 'X' }];" }, async (base) => {
    assert.deepEqual(await loadOptional("probes-messages.mjs", "messageProbes", base), [{ id: "X" }]);
  });
});

test("loadOptional rethrows when the module exists but its own import is missing", async () => {
  await withTempModules({ "probes-messages.mjs": "import './does-not-exist.mjs'; export const messageProbes = [];" }, async (base) => {
    await assert.rejects(loadOptional("probes-messages.mjs", "messageProbes", base), (err) => err.code === "ERR_MODULE_NOT_FOUND");
  });
});

test("loadOptional rethrows syntax errors", async () => {
  await withTempModules({ "probes-messages.mjs": "export const = ;" }, async (base) => {
    await assert.rejects(loadOptional("probes-messages.mjs", "messageProbes", base), SyntaxError);
  });
});

// ---- cleanup fallback when forced namespace delete is refused (405) ----
function makeFallbackAdmin({ finalDelete = 204, stillListed = false, np = {} } = {}) {
  const calls = [];
  const fn = async (_ctx, method, path) => {
    calls.push(`${method} ${path}`);
    const base = `/admin/v2`;
    if (method === "PUT") return { status: 204, text: "", json: null, ms: 1 };
    if (method === "DELETE") {
      if (path === `${base}/namespaces/${NSP}?force=true`) return { status: 405, text: "no force", json: null, ms: 1 };
      if (path === `${base}/namespaces/${NSP}`) return { status: finalDelete, text: "ns delete", json: null, ms: 1 };
      return { status: 204, text: "", json: null, ms: 1 };
    }
    const j = (json) => ({ status: 200, text: "", json, ms: 1 });
    if (path === `${base}/persistent/${NSP}/partitioned`) return j([`persistent://${NSP}/p`]);
    if (path === `${base}/persistent/${NSP}`) return j([`persistent://${NSP}/p-partition-0`, `persistent://${NSP}/p-partition-1`, `persistent://${NSP}/q`]);
    if (path === `${base}/non-persistent/${NSP}/partitioned`) return j(np.partitioned ?? []);
    if (path === `${base}/non-persistent/${NSP}`) return j(np.plain ?? []);
    if (path === `${base}/namespaces/public`) return j(stillListed ? [NSP] : ["public/default"]);
    throw new Error(`unexpected mock call ${method} ${path}`);
  };
  return { fn, calls };
}
const nonGet = (calls) => calls.filter((c) => !c.startsWith("GET ")).map((c) => c.split(" "));

test("405 on forced delete: topics deleted via the exact set, then the namespace without force", async () => {
  const { fn, calls } = makeFallbackAdmin();
  assert.equal(await runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 7), 7);
  const writes = nonGet(calls);
  for (const [m, p] of writes) assertScratchWrite(m, p, NSP);
  const deletes = writes.filter(([m]) => m === "DELETE").map(([, p]) => p).sort();
  assert.deepEqual(deletes, [
    `/admin/v2/namespaces/${NSP}`,
    `/admin/v2/namespaces/${NSP}?force=true`,
    `/admin/v2/persistent/${NSP}/p/partitions?force=true`,
    `/admin/v2/persistent/${NSP}/q?force=true`,
  ].sort());
  assert.ok(!calls.some((c) => c.includes("-partition-")), "no separate partition deletes");
  assert.equal(calls.at(-2).startsWith("DELETE"), true);
});

test("405 fallback also deletes non-persistent topics", async () => {
  const { fn, calls } = makeFallbackAdmin({
    np: { partitioned: [`non-persistent://${NSP}/np`], plain: [`non-persistent://${NSP}/np-partition-0`, `non-persistent://${NSP}/nq`] },
  });
  await runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1);
  const writes = nonGet(calls);
  for (const [m, p] of writes) assertScratchWrite(m, p, NSP);
  const deletes = writes.filter(([m]) => m === "DELETE").map(([, p]) => p);
  assert.ok(deletes.includes(`/admin/v2/non-persistent/${NSP}/np/partitions?force=true`));
  assert.ok(deletes.includes(`/admin/v2/non-persistent/${NSP}/nq?force=true`));
  assert.ok(!deletes.some((p) => p.includes("np-partition-")));
});

test("405 fallback: final namespace delete 409 is a cleanup error", async () => {
  const { fn } = makeFallbackAdmin({ finalDelete: 409 });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && /HTTP 409/.test(err.errors[0].message));
});

test("405 fallback: namespace still listed afterwards fails", async () => {
  const { fn } = makeFallbackAdmin({ stillListed: true });
  await assert.rejects(runWithScratchWith(fn, "123-456", "/tmp/p0-test", async () => 1),
    (err) => err instanceof AggregateError && /still listed/.test(err.errors[0].message));
});

// --- R14 / V12c: chunk reassembly and the read-only `-f` jar payload ---
import { reassembleChunks, chunkInfo } from "../scripts/broker-console-p0/chunks.mjs";
import { assertContainerReadPath } from "../scripts/broker-console-p0/harness.mjs";

const chunk = (uuid, id, n, total, body, position) => ({
  position,
  headers: { "x-pulsar-uuid": uuid, "x-pulsar-chunk-id": String(id), "x-pulsar-num-chunks-from-msg": String(n), "x-pulsar-total-chunk-msg-size": String(total) },
  body: Buffer.from(body),
});

test("reassembleChunks orders by chunk-id regardless of read order and checks total size", () => {
  const entries = [
    chunk("u1", 2, 3, 7, "g", "1:2"), chunk("u2", 0, 2, 4, "wx", "1:3"),
    chunk("u1", 0, 3, 7, "abc", "1:0"), chunk("u2", 1, 2, 4, "yz", "1:4"), chunk("u1", 1, 3, 7, "def", "1:1"),
    { position: "1:5", headers: {}, body: Buffer.from("plain") },
  ];
  const r = reassembleChunks(entries);
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.incomplete, []);
  assert.equal(r.unchunked, 1);
  const byUuid = Object.fromEntries(r.messages.map((m) => [m.uuid, m]));
  assert.equal(byUuid.u1.bytes.toString(), "abcdefg");
  assert.deepEqual(byUuid.u1.positions, ["1:0", "1:1", "1:2"]);
  assert.equal(byUuid.u2.bytes.toString(), "wxyz");
});

test("reassembleChunks reports missing, duplicate, inconsistent and short chunks", () => {
  assert.deepEqual(reassembleChunks([chunk("u", 0, 2, 4, "ab", "1:0")]).incomplete, [{ uuid: "u", numChunks: 2, missing: [1] }]);
  assert.match(reassembleChunks([chunk("u", 0, 2, 4, "ab", "1:0"), chunk("u", 0, 2, 4, "ab", "1:1")]).problems[0], /duplicate chunk-id 0/);
  assert.match(reassembleChunks([chunk("u", 0, 2, 4, "ab", "1:0"), chunk("u", 1, 3, 4, "cd", "1:1")]).problems[0], /disagree/);
  assert.match(reassembleChunks([chunk("u", 0, 2, 5, "ab", "1:0"), chunk("u", 1, 2, 5, "cd", "1:1")]).problems[0], /4 B != total 5 B/);
  assert.match(reassembleChunks([chunk("u", 3, 2, 4, "ab", "1:0")]).problems[0], /out of range/);
  assert.match(reassembleChunks([{ position: "1:0", headers: { "x-pulsar-uuid": "u", "x-pulsar-chunk-id": "x" }, body: Buffer.alloc(0) }]).problems[0], /malformed/);
  assert.equal(reassembleChunks([]).messages.length, 0);
});

test("chunkInfo reads plain-object and Headers-like inputs", () => {
  assert.equal(chunkInfo({}), null);
  const h = new Headers({ "x-pulsar-uuid": "u", "x-pulsar-chunk-id": "1", "x-pulsar-num-chunks-from-msg": "2", "x-pulsar-total-chunk-msg-size": "9" });
  assert.deepEqual(chunkInfo(h), { uuid: "u", chunkId: 1, numChunks: 2, totalSize: 9 });
});

test("assertScratchExec allows -f only for a /pulsar/lib jar", () => {
  const jar = "/pulsar/lib/io.grpc-grpc-netty-shaded-1.75.0.jar";
  assertScratchExec(["bin/pulsar-client", "produce", T, "-f", jar, "--chunking", "--disable-batching", "-n", "1"], NSP);
  assertScratchExec(["bin/pulsar-client", "produce", T, `-f=${jar}`], NSP);
  for (const bad of ["/etc/passwd", "/pulsar/conf/broker.conf", "/pulsar/lib/../conf/x.jar", "/pulsar/lib/sub/x.jar", "pulsar/lib/x.jar", "/pulsar/lib/.jar", "/pulsar/lib/x.jar.txt"]) {
    assert.throws(() => assertScratchExec(["bin/pulsar-client", "produce", T, "-f", bad], NSP), /scratch guard/, bad);
    assert.throws(() => assertScratchExec(["bin/pulsar-client", "produce", T, `-f=${bad}`], NSP), /scratch guard/, bad);
    assert.throws(() => assertContainerReadPath(bad), /scratch guard/, bad);
  }
  assert.throws(() => assertScratchExec(["bin/pulsar-client", "produce", T, "-f"], NSP), /scratch guard/);
});

test("copyFromContainer refuses without a container or with a non-jar path (no docker call)", async () => {
  const { copyFromContainer } = await import("../scripts/broker-console-p0/harness.mjs");
  await assert.rejects(copyFromContainer({ ns: NSP, container: null, log: [] }, "/pulsar/lib/a.jar"), /scratch guard/);
  await assert.rejects(copyFromContainer({ ns: NSP, container: "c", log: [] }, "/pulsar/conf/broker.conf"), /scratch guard/);
});

// ---- Final fix wave (final review I1, I5, M9; ruling R19) ----
import { DOCKER_HOST, EARLIEST_STATS_QUERY, SAFE_STATS_QUERY } from "../scripts/broker-console-p0/harness.mjs";
import { orphanCandidates, ORPHAN_RE } from "../scripts/broker-console-p0/sweep-orphans.mjs";
import { readFile } from "node:fs/promises";

test("pulsar-perf -t (multi-topic V4b) passes only with a scratch base URI and no extra positional", () => {
  assertScratchExec(["bin/pulsar-perf", "produce", `persistent://${NSP}/v4b-bulk`, "-t", "1000", "-r", "3000", "-m", "3000", "-s", "100"], NSP);
  assert.throws(() => assertScratchExec(["bin/pulsar-perf", "produce", "persistent://public/default/biz", "-t", "1000"], NSP), /scratch guard/);
  assert.throws(() => assertScratchExec(["bin/pulsar-perf", "produce", `persistent://${NSP}/a`, "-t", "2", `persistent://${NSP}/b`], NSP), /positional|scratch guard/);
  assert.throws(() => assertScratchExec(["bin/pulsar-perf", "produce", `persistent://${NSP}/a`, "-t"], NSP), /missing its value/);
});

test("EARLIEST_STATS_QUERY differs from the pinned safe query only in getEarliestTimeInBacklog", () => {
  const a = new URLSearchParams(SAFE_STATS_QUERY), b = new URLSearchParams(EARLIEST_STATS_QUERY);
  assert.equal(a.get("getEarliestTimeInBacklog"), "false");
  assert.equal(b.get("getEarliestTimeInBacklog"), "true");
  b.set("getEarliestTimeInBacklog", "false");
  assert.equal(b.toString(), a.toString());
});

test("DOCKER_HOST honours the environment and has no hard-coded user path", async () => {
  if (process.env.DOCKER_HOST) assert.equal(DOCKER_HOST, process.env.DOCKER_HOST);
  else assert.match(DOCKER_HOST, /^unix:\/\/.*\/\.colima\/default\/docker\.sock$/);
  const src = await readFile(new URL("../scripts/broker-console-p0/harness.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /\/Users\/[a-z]+\//);
});

test("run.mjs no longer writes the duplicate admin-log.full.json", async () => {
  const src = await readFile(new URL("../scripts/broker-console-p0/run.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /admin-log\.full\.json"/);
});

test("orphan sweep matches only Phase 0 scratch namespaces whose pid is not alive", () => {
  const listed = [
    "public/default", "public/functions",
    "public/penguin-p0-47819-1792137445526",
    "public/penguin-p0-rs-v10b-21552-1792158610614",
    "public/penguin-p0-111-1792137445526",
    "public/penguin-p0-rs-v11-69428-1792137838285-extra",
    "public/penguin-p0-47819-179213744552",
    "public/penguin-p0-x-1-1792137445526",
    "public/penguin-p0-rs-V11-1-1792137445526",
    "other/penguin-p0-47819-1792137445526",
    "public/penguin-p0-47819-1792137445526/x",
  ];
  const got = orphanCandidates(listed, (pid) => pid === 111);
  assert.deepEqual(got.map((c) => c.ns), ["public/penguin-p0-47819-1792137445526", "public/penguin-p0-rs-v10b-21552-1792158610614"]);
  assert.deepEqual(got.map((c) => c.runId), ["47819-1792137445526", "rs-v10b-21552-1792158610614"]);
  for (const c of got) assert.equal(scratchNamespace(c.runId), c.ns);
  assert.equal(ORPHAN_RE.test("public/default"), false);
});

test("orphan sweep deletion stays inside the orphan namespace (guarded cleanup path)", async () => {
  const { fn, calls } = makeAdmin({ del: 204, list: { status: 200, json: [] } });
  const runId = "rs-v11-69428-1792137838285";
  const skipCreate = (ctx, m, p, o) => (m === "PUT" && p === `/admin/v2/namespaces/${ctx.ns}`) ? Promise.resolve({ status: 204, text: "", json: null }) : fn(ctx, m, p, o);
  await runWithScratchWith(skipCreate, runId, undefined, async () => null);
  const ns = scratchNamespace(runId);
  for (const c of calls.filter((c) => !c.startsWith("GET /admin/v2/namespaces/public"))) {
    assert.ok(c.includes(`/${ns}`), `call outside ${ns}: ${c}`);
    assertScratchWrite(c.split(" ")[0], c.split(" ")[1], ns);
  }
  assert.ok(calls.includes(`DELETE /admin/v2/namespaces/${ns}?force=true`));
});

// ---- Plan 1b final fix wave (review m6, Ruling G1) ----
import { P1_ORPHAN_RE } from "../scripts/broker-console-p0/sweep-orphans.mjs";

test("orphan sweep also matches Phase 1 Rust scratch namespaces whose pid is not alive", () => {
  const listed = [
    "public/default",
    "public/penguin-p1-rs-idle-47819-1792161788815",
    "public/penguin-p1-rs-Create2-111-1792161788815",
    "public/penguin-p1-rs-age-222-1792161788815",
    "public/penguin-p1-idle-47819-1792161788815",
    "public/penguin-p1-rs-idle-47819-1792161788815-7",
    "public/penguin-p1-rs-id_le-47819-1792161788815",
    "public/penguin-p1-rs--47819-1792161788815",
    "pulsar/penguin-p1-rs-idle-47819-1792161788815",
    "public/penguin-p1-rs-idle-47819-1792161788815/x",
  ];
  const got = orphanCandidates(listed, (pid) => pid === 111);
  assert.deepEqual(got.map((c) => c.ns), [
    "public/penguin-p1-rs-idle-47819-1792161788815",
    "public/penguin-p1-rs-age-222-1792161788815",
  ]);
  assert.deepEqual(got.map((c) => c.pid), [47819, 222]);
  assert.equal(P1_ORPHAN_RE.test("public/penguin-p0-rs-idle-1-1792161788815"), false);
  assert.equal(ORPHAN_RE.test("public/penguin-p1-rs-idle-1-1792161788815"), false);
});

test("orphan sweep deletion of a Phase 1 namespace stays inside that namespace", async () => {
  const { fn, calls } = makeAdmin({ del: 204, list: { status: 200, json: [] } });
  const [c] = orphanCandidates(["public/penguin-p1-rs-idle-47819-1792161788815"], () => false);
  const skipCreate = (ctx, m, p, o) => (m === "PUT" && p === `/admin/v2/namespaces/${ctx.ns}`) ? Promise.resolve({ status: 204, text: "", json: null }) : fn(ctx, m, p, o);
  await runWithScratchWith(skipCreate, c.runId, undefined, async () => null, { ns: c.ns });
  for (const call of calls.filter((x) => !x.startsWith("GET /admin/v2/namespaces/public"))) {
    assert.ok(call.includes(`/${c.ns}`), `call outside ${c.ns}: ${call}`);
    assertScratchWrite(call.split(" ")[0], call.split(" ")[1], c.ns);
  }
  assert.ok(calls.includes(`DELETE /admin/v2/namespaces/${c.ns}?force=true`));
  await assert.rejects(runWithScratchWith(skipCreate, c.runId, undefined, async () => null, { ns: "public/default" }), /scratch/);
});
