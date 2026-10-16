# Penguin Broker Console Redesign — Phase 0 Validation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Empirically validate every load-bearing assumption of Phases 1, 2a and 2b (spec §10, V1–V16) against the real local Pulsar 4.2.4. Record each as ✅ Confirmed / ⚠️ Constrained / ⛔ Blocked with raw evidence, then amend the spec before any later phase is planned.

**Architecture:** One run-scoped Node probe harness (`scripts/broker-console-p0/`) owns a scratch namespace `public/penguin-p0-<pid>-<ts>`. Every write is refused unless it targets that namespace. Each probe module returns `{id, verdict, summary, evidence[]}`, and evidence (raw request/response/timing) is written to `evidence/broker-console-p0/<runId>/`. The two probes that need the vendored Rust `pulsar` crate (V11, V12) live in a **test-only** Rust integration test, `#[ignore]`d and never linked into the app. A final report turns results into verdicts and spec amendments.

**Tech Stack:** Node 22 (`node --test`, global `fetch`), Rust integration tests (`cargo test --test broker_console_p0 -- --ignored`), Docker via Colima, Pulsar CLI tools inside the container (`bin/pulsar-client`, `bin/pulsar-perf`, `bin/pulsar-admin`).

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§10 matrix, V16 decision rule).

## Global Constraints

- Target is local Pulsar 4.2.4, Admin `http://localhost:8080` and binary `pulsar://localhost:6650`, unauthenticated.
- Docker host: `DOCKER_HOST=unix:///Users/shieng/.colima/default/docker.sock`. Start with `colima start` if the daemon is down. The container is `pulsar` (or `broker-pulsar-local` from `infra/broker/docker-compose.local.yml`). Detect it; never recreate an existing container.
- **Never write to, subscribe on, peek through, or reset any non-scratch topic or subscription.** Business topics (e.g. `LOCAL.BP.PAYMENT.TOPUP.SUCCESS.V1`, `fpms_topup`) exist on this instance, and Pulsar refuses nothing.
- All scratch resources live under namespace `public/penguin-p0-<pid>-<ts>` and are deleted in `finally`, including on failure. Deletion is re-verified, and a cleanup failure fails the run.
- Verdict set is exactly `confirmed | constrained | blocked`. `not validated` is forbidden. A physically unverifiable item is `constrained` with a named substitute.
- No product code changes in Phase 0. The only shipped-tree changes are the new probe scripts, their tests, the test-only Rust file, the report, and spec amendments.
- No git commits: the branch carries large uncommitted prior work and the user has not asked for commits. Evidence is preserved on disk instead.
- Replies and reports to the user are in Chinese; code, identifiers and evidence stay English.

## Review Focus

1. **Scratch-guard bypass via URL encoding:** a topic or namespace path containing `%2F`, `..`, or a different tenant must be refused by the write guard. Pinned in Task 1's guard tests.
2. **Cleanup after a mid-probe crash:** a thrown probe must still delete the namespace, and the run must report both errors. Pinned in Task 1 (`runWithScratch` test).
3. **V9 false negative:** "peek did not create the subscription" must be checked by listing subscriptions **after** the peek, not inferred from the status code. Pinned in Task 3.
4. **Timing noise in V4/V16:** single runs are not evidence. Each throughput probe takes 3 repetitions and reports min/median/p95. Pinned in Tasks 2 and 3.
5. **Business-cursor proof in V10/V11:** the control durable subscription must have a known non-zero backlog **before** the operation, so "unchanged" is meaningful. Pinned in Tasks 3 and 4.

---

## File Structure

| File | Responsibility |
|---|---|
| `scripts/broker-console-p0/harness.mjs` | Admin request capture, scratch-namespace lifecycle, write guard, evidence writer, container exec, stats helpers |
| `scripts/broker-console-p0/probes-admin.mjs` | V1, V2, V3, V4, V5, V6 |
| `scripts/broker-console-p0/probes-messages.mjs` | V7, V8, V9, V10, V15, V16 |
| `scripts/broker-console-p0/probes-schema.mjs` | V13, V14 |
| `scripts/broker-console-p0/run.mjs` | CLI entry: runs selected probes, writes `results.json` |
| `tests/broker-console-p0-harness.test.mjs` | Offline unit tests for the guard, cleanup, stats math and verdict validation |
| `src-tauri/tests/broker_console_p0.rs` | `#[ignore]` live Rust probes V11, V12 using the vendored crate (test-only) |
| `docs/broker/console-redesign-phase0-report.md` | Verdict table, raw-evidence pointers, V16 decision, spec amendments |

---

### Task 1: Probe harness with scratch write guard

**Files:**
- Create: `scripts/broker-console-p0/harness.mjs`
- Test: `tests/broker-console-p0-harness.test.mjs`

**Interfaces:**
- Produces:
  - `ADMIN = "http://localhost:8080"`
  - `createRunId(): string`
  - `scratchNamespace(runId): "public/penguin-p0-<runId>"`
  - `assertScratchWrite(method, path, ns): void` (throws `Error("scratch guard: …")`)
  - `admin(ctx, method, path, {body?, contentType?}): Promise<{status, text, json, ms}>` (captures evidence, enforces the guard for non-GET)
  - `runWithScratch(runId, evidenceDir, fn): Promise<value>` (throws `AggregateError` combining the probe error and any cleanup error)
  - `runWithScratchWith(adminFn, runId, evidenceDir, fn)` (the same, with an injectable admin function for offline tests)
  - `prepareEvidenceDir(runId)`, `writeEvidence(ctx, name, data)`, `detectContainer()`, `topicPath(ctx, name, kind?)`, `topicUri(ctx, name, kind?)`, `SAFE_STATS_QUERY`
  - `exec(ctx, args[]): Promise<{code, stdout, stderr}>` (docker exec into the detected container)
  - `summarize(numbers[]): {n, min, median, p95, max}`
  - `VERDICTS = ["confirmed", "constrained", "blocked"]`
  - `result(id, verdict, summary, evidence): ProbeResult` (throws on invalid verdict)
  - `ctx = {runId, ns, evidenceDir, container, log[]}`

- [ ] **Step 1: Write the failing tests**

```js
// tests/broker-console-p0-harness.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  assertScratchWrite, scratchNamespace, summarize, result, runWithScratchWith,
} from "../scripts/broker-console-p0/harness.mjs";

const NS = scratchNamespace("123-456");

test("scratch namespace is under public with the p0 prefix", () => {
  assert.equal(NS, "public/penguin-p0-123-456");
});

test("GET is always allowed", () => {
  assertScratchWrite("GET", "/admin/v2/persistent/public/default/fpms_topup/stats", NS);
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

test("runWithScratch cleans up and reports both errors when the probe throws", async () => {
  const calls = [];
  const fakeAdmin = async (_ctx, method, path) => {
    calls.push(`${method} ${path}`);
    if (method === "DELETE") return { status: 500, text: "boom", json: null, ms: 1 };
    if (method === "GET" && path.startsWith("/admin/v2/namespaces/public")) return { status: 200, text: "[]", json: [], ms: 1 };
    return { status: 204, text: "", json: null, ms: 1 };
  };
  await assert.rejects(
    runWithScratchWith(fakeAdmin, "123-456", "/tmp/p0-test", async () => { throw new Error("probe failed"); }),
    (err) => err instanceof AggregateError && /probe failed/.test(err.message) && /cleanup/.test(err.message),
  );
  assert.ok(calls.some((c) => c.startsWith("DELETE /admin/v2/namespaces/public/penguin-p0-123-456")));
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `node --test tests/broker-console-p0-harness.test.mjs`
Expected: FAIL with `Cannot find module '../scripts/broker-console-p0/harness.mjs'`.

- [ ] **Step 3: Implement the harness**

```js
// scripts/broker-console-p0/harness.mjs
// Phase 0 probe harness for the Broker console redesign (spec §10).
// Every non-GET Admin call must target the run-scoped scratch namespace;
// business topics on the local instance must never be touched.
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join } from "node:path";

export const ADMIN = process.env.P0_ADMIN ?? "http://localhost:8080";
export const VERDICTS = ["confirmed", "constrained", "blocked"];
const DOCKER_HOST = process.env.DOCKER_HOST ?? "unix:///Users/shieng/.colima/default/docker.sock";

export function createRunId() {
  return `${process.pid}-${Date.now()}`;
}

export function scratchNamespace(runId) {
  return `public/penguin-p0-${runId}`;
}

export function assertScratchWrite(method, path, ns) {
  if (method === "GET") return;
  const raw = path.split("?")[0];
  if (/%2f|%2e|\.\./i.test(raw)) throw new Error(`scratch guard: encoded or dot segment in ${path}`);
  const segs = raw.split("/").filter(Boolean); // admin, v2, kind, tenant, ns, ...
  const [tenant, namespace] = ns.split("/");
  const ok =
    segs[0] === "admin" && segs[1] === "v2" &&
    ["persistent", "non-persistent", "namespaces", "schemas"].includes(segs[2]) &&
    segs[3] === tenant && segs[4] === namespace;
  if (!ok) throw new Error(`scratch guard: ${method} ${path} is outside ${ns}`);
}

export function summarize(values) {
  const v = [...values].sort((a, b) => a - b);
  const n = v.length;
  const median = n % 2 ? v[(n - 1) / 2] : (v[n / 2 - 1] + v[n / 2]) / 2;
  const p95 = v[Math.min(n - 1, Math.ceil(0.95 * n) - 1)];
  return { n, min: v[0], median, p95, max: v[n - 1] };
}

export function result(id, verdict, summary, evidence) {
  if (!VERDICTS.includes(verdict)) throw new Error(`invalid verdict for ${id}: ${verdict}`);
  return { id, verdict, summary, evidence };
}

export async function admin(ctx, method, path, { body, contentType } = {}) {
  assertScratchWrite(method, path, ctx.ns);
  const started = performance.now();
  const headers = {};
  if (body !== undefined) headers["content-type"] = contentType ?? "application/json";
  const res = await fetch(`${ADMIN}${path}`, { method, headers, body, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const entry = {
    at: new Date().toISOString(), method, path, status: res.status,
    location: res.headers.get("location"), ms: +(performance.now() - started).toFixed(1),
    requestBody: body ?? null, responseText: text.length > 65536 ? `${text.slice(0, 65536)}…[truncated ${text.length}]` : text,
  };
  ctx.log.push(entry);
  if (ctx.evidenceDir) await appendFile(join(ctx.evidenceDir, "admin-log.jsonl"), `${JSON.stringify(entry)}\n`);
  return { status: res.status, text, json, ms: entry.ms, headers: res.headers };
}

export async function runWithScratchWith(adminFn, runId, evidenceDir, fn) {
  const ns = scratchNamespace(runId);
  const ctx = { runId, ns, evidenceDir, container: null, log: [] };
  let primary = null;
  let value;
  try {
    const created = await adminFn(ctx, "PUT", `/admin/v2/namespaces/${ns}`);
    if (created.status !== 204) throw new Error(`create scratch namespace: HTTP ${created.status} ${created.text}`);
    value = await fn(ctx);
  } catch (err) {
    primary = err;
  }
  const cleanupErrors = [];
  try {
    const del = await adminFn(ctx, "DELETE", `/admin/v2/namespaces/${ns}?force=true`);
    if (!(del.status === 204 || del.status === 404)) throw new Error(`cleanup delete namespace: HTTP ${del.status} ${del.text}`);
    const list = await adminFn(ctx, "GET", `/admin/v2/namespaces/public`);
    if (Array.isArray(list.json) && list.json.includes(ns)) throw new Error(`cleanup verify: ${ns} still listed`);
  } catch (err) {
    cleanupErrors.push(err);
  }
  if (primary || cleanupErrors.length) {
    const errs = [primary, ...cleanupErrors].filter(Boolean);
    throw new AggregateError(errs, `p0 run failed: ${primary ? primary.message : "ok"}; cleanup: ${cleanupErrors.map((e) => e.message).join("; ") || "ok"}`);
  }
  return value;
}

export function runWithScratch(runId, evidenceDir, fn) {
  return runWithScratchWith(admin, runId, evidenceDir, fn);
}

export async function prepareEvidenceDir(runId) {
  const dir = join("evidence", "broker-console-p0", runId);
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function writeEvidence(ctx, name, data) {
  await writeFile(join(ctx.evidenceDir, name), typeof data === "string" ? data : JSON.stringify(data, null, 2));
}

function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { env: { ...process.env, DOCKER_HOST }, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

export async function detectContainer() {
  const r = await run("docker", ["ps", "--format", "{{.Names}}"]);
  if (r.code !== 0) throw new Error(`docker ps failed: ${r.stderr}`);
  const names = r.stdout.split("\n").filter(Boolean);
  const found = ["pulsar", "broker-pulsar-local"].find((n) => names.includes(n));
  if (!found) throw new Error(`no pulsar container among: ${names.join(", ")}`);
  return found;
}

// Container CLI calls may only name scratch topics; enforced by the caller passing ctx.ns-scoped topics.
export async function exec(ctx, args) {
  const joined = args.join(" ");
  if (/persistent:\/\//.test(joined) && !joined.includes(`://${ctx.ns}/`)) {
    throw new Error(`scratch guard: container command targets a non-scratch topic: ${joined}`);
  }
  const r = await run("docker", ["exec", ctx.container, ...args]);
  ctx.log.push({ at: new Date().toISOString(), exec: args, code: r.code, stdout: r.stdout.slice(-4000), stderr: r.stderr.slice(-4000) });
  return r;
}

export function topicPath(ctx, name, kind = "persistent") {
  return `/admin/v2/${kind}/${ctx.ns}/${encodeURIComponent(name)}`;
}

export function topicUri(ctx, name, kind = "persistent") {
  return `${kind}://${ctx.ns}/${name}`;
}

export const SAFE_STATS_QUERY =
  "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false";
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test tests/broker-console-p0-harness.test.mjs`
Expected: PASS, all tests.

- [ ] **Step 5: Confirm SAFE_STATS_QUERY matches the product's pinned query**

Run: `grep -n "getPreciseBacklog=false" src-tauri/src/broker/observe.rs`
Expected: the same five parameters in the same order. If not, copy the product's exact string into `SAFE_STATS_QUERY` and rerun Step 4.

---

### Task 2: Admin probes V1–V6 (Phase 1 assumptions)

**Files:**
- Create: `scripts/broker-console-p0/probes-admin.mjs`
- Create: `scripts/broker-console-p0/run.mjs`

**Interfaces:**
- Consumes: everything Task 1 produces.
- Produces: `adminProbes: Array<{id: string, run(ctx): Promise<ProbeResult>}>`. `run.mjs` accepts `--only V1,V2` and writes `evidence/broker-console-p0/<runId>/results.json` as `{runId, startedAt, finishedAt, brokerVersion, results: ProbeResult[]}`.

- [ ] **Step 1: Bring up the environment**

Run:
```bash
export DOCKER_HOST=unix:///Users/shieng/.colima/default/docker.sock
docker info >/dev/null 2>&1 || colima start
docker ps --format '{{.Names}} {{.Status}}'
curl -sf localhost:8080/admin/v2/brokers/version
```
Expected: a `pulsar` (or `broker-pulsar-local`) container `Up`, and a version string `4.2.4`. If the container exists but is stopped, run `docker start <name>`. If no container exists, run `docker compose -f infra/broker/docker-compose.local.yml up -d` and wait for the healthcheck. Record the exact commands and outputs in the report.

- [ ] **Step 2: Write `probes-admin.mjs`**

```js
// scripts/broker-console-p0/probes-admin.mjs
import { admin, exec, result, summarize, topicPath, topicUri, SAFE_STATS_QUERY, writeEvidence } from "./harness.mjs";

async function createTopic(ctx, name, partitions = 0, kind = "persistent") {
  const p = topicPath(ctx, name, kind);
  return partitions > 0
    ? admin(ctx, "PUT", `${p}/partitions`, { body: String(partitions) })
    : admin(ctx, "PUT", p);
}

async function produce(ctx, name, n, extra = []) {
  const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, name), "-m", "p0-msg", "-n", String(n), ...extra]);
  if (r.code !== 0) throw new Error(`produce ${name}: ${r.stderr}`);
}

async function createSub(ctx, name, sub) {
  return admin(ctx, "PUT", `${topicPath(ctx, name)}/subscription/${encodeURIComponent(sub)}`);
}

export const adminProbes = [
  {
    id: "V1",
    async run(ctx) {
      await createTopic(ctx, "v1-plain");
      await createSub(ctx, "v1-plain", "v1-sub");
      await produce(ctx, "v1-plain", 20);
      const r = await admin(ctx, "GET", `${topicPath(ctx, "v1-plain")}/stats?${SAFE_STATS_QUERY}`);
      const subs = r.json?.subscriptions ?? {};
      const s = subs["v1-sub"];
      const need = ["msgBacklog", "msgRateOut", "unackedMessages", "consumers", "type"];
      const missing = s ? need.filter((k) => !(k in s)) : need;
      const topNeed = ["msgRateIn", "msgRateOut", "storageSize", "publishers"];
      const topMissing = topNeed.filter((k) => !(k in (r.json ?? {})));
      await writeEvidence(ctx, "V1-stats.json", r.json);
      const ok = r.status === 200 && missing.length === 0 && topMissing.length === 0 && s.msgBacklog === 20;
      return result("V1", ok ? "confirmed" : "blocked",
        `status ${r.status}; sub fields missing: [${missing}]; topic fields missing: [${topMissing}]; backlog=${s?.msgBacklog}`,
        ["V1-stats.json"]);
    },
  },
  {
    id: "V2",
    async run(ctx) {
      await createTopic(ctx, "v2-part", 3);
      await createSub(ctx, "v2-part", "v2-sub");
      await produce(ctx, "v2-part", 30);
      const agg = await admin(ctx, "GET", `${topicPath(ctx, "v2-part")}/partitioned-stats?perPartition=false&${SAFE_STATS_QUERY}`);
      const per = await admin(ctx, "GET", `${topicPath(ctx, "v2-part")}/partitioned-stats?perPartition=true&${SAFE_STATS_QUERY}`);
      const sum = Object.values(per.json?.partitions ?? {}).reduce((a, p) => a + (p.subscriptions?.["v2-sub"]?.msgBacklog ?? 0), 0);
      const aggBacklog = agg.json?.subscriptions?.["v2-sub"]?.msgBacklog;
      await writeEvidence(ctx, "V2-partitioned-stats.json", { agg: agg.json, per: per.json });
      const ok = agg.status === 200 && aggBacklog === 30 && sum === 30;
      return result("V2", ok ? "confirmed" : "blocked", `agg backlog ${aggBacklog}, per-partition sum ${sum}, metadata.partitions=${agg.json?.metadata?.partitions}`, ["V2-partitioned-stats.json"]);
    },
  },
  {
    id: "V3",
    async run(ctx) {
      const r = await admin(ctx, "GET", "/admin/v2/broker-stats/topics");
      const bytes = Buffer.byteLength(r.text);
      const hasScratch = r.text.includes(ctx.ns.split("/")[1]);
      await writeEvidence(ctx, "V3-broker-stats-topics.meta.json", { status: r.status, bytes, ms: r.ms, hasScratch, topKeys: r.json ? Object.keys(r.json).slice(0, 20) : null });
      const verdict = r.status === 200 && hasScratch ? "constrained" : "blocked";
      return result("V3", verdict,
        `status ${r.status}, ${bytes} bytes, ${r.ms} ms, includes scratch ns: ${hasScratch}. Accelerator only: needs superuser on secured clusters and is per-broker (constrained by design).`,
        ["V3-broker-stats-topics.meta.json"]);
    },
  },
  {
    id: "V4",
    async run(ctx) {
      const timings = {};
      for (const count of [200, 1000]) {
        const names = Array.from({ length: count }, (_, i) => `v4-${count}-${String(i).padStart(4, "0")}`);
        for (let i = 0; i < names.length; i += 16) await Promise.all(names.slice(i, i + 16).map((n) => createTopic(ctx, n)));
        const runs = [];
        for (let rep = 0; rep < 3; rep++) {
          const started = performance.now();
          let statusErrors = 0;
          let i = 0;
          const worker = async () => {
            while (i < names.length) {
              const n = names[i++];
              const r = await admin(ctx, "GET", `${topicPath(ctx, n)}/stats?${SAFE_STATS_QUERY}`);
              if (r.status !== 200) statusErrors++;
            }
          };
          await Promise.all([worker(), worker(), worker(), worker()]);
          runs.push({ ms: performance.now() - started, statusErrors });
        }
        timings[count] = { ...summarize(runs.map((r) => r.ms)), statusErrors: runs.map((r) => r.statusErrors), rss: process.memoryUsage().rss };
      }
      await writeEvidence(ctx, "V4-bulk-timing.json", timings);
      const ok = timings[1000].statusErrors.every((e) => e === 0);
      return result("V4", ok ? "confirmed" : "constrained",
        `200 topics median ${timings[200].median.toFixed(0)} ms; 1000 topics median ${timings[1000].median.toFixed(0)} ms (p95 ${timings[1000].p95.toFixed(0)}), concurrency 4`,
        ["V4-bulk-timing.json"]);
    },
  },
  {
    id: "V5",
    async run(ctx) {
      await createTopic(ctx, "v5-redirect");
      const r = await admin(ctx, "GET", `${topicPath(ctx, "v5-redirect")}/stats?${SAFE_STATS_QUERY}`);
      const cluster = await admin(ctx, "GET", "/admin/v2/clusters");
      return result("V5", "constrained",
        `standalone single broker: status ${r.status}, location=${r.headers.get("location")}; clusters=${cluster.text}. Multi-broker 307 routing cannot be reproduced locally: accepted known-unknown, covered by adapter unit tests with a recorded 307 fixture.`,
        []);
    },
  },
  {
    id: "V6",
    async run(ctx) {
      const out = {};
      out.plain = (await createTopic(ctx, "v6-plain")).status;
      out.partitioned = (await createTopic(ctx, "v6-part", 4)).status;
      out.duplicatePlain = (await createTopic(ctx, "v6-plain")).status;
      out.duplicatePartitioned = (await createTopic(ctx, "v6-part", 4)).status;
      out.plainOverPartitioned = (await createTopic(ctx, "v6-part")).status;
      out.nonPersistentPlain = (await createTopic(ctx, "v6-np", 0, "non-persistent")).status;
      out.nonPersistentPartitioned = (await createTopic(ctx, "v6-np-part", 2, "non-persistent")).status;
      out.partitionSuffixName = (await createTopic(ctx, "v6-bad-partition-3")).status;
      const meta = await admin(ctx, "GET", `${topicPath(ctx, "v6-part")}/partitions`);
      out.partMetadata = meta.json;
      await writeEvidence(ctx, "V6-create.json", out);
      const ok = out.plain === 204 && out.partitioned === 204 && out.duplicatePlain === 409 && out.duplicatePartitioned === 409;
      return result("V6", ok ? "confirmed" : "constrained", JSON.stringify(out), ["V6-create.json"]);
    },
  },
];
```

- [ ] **Step 3: Write `run.mjs`**

```js
// scripts/broker-console-p0/run.mjs
import { createRunId, prepareEvidenceDir, runWithScratch, detectContainer, writeEvidence, ADMIN } from "./harness.mjs";
import { adminProbes } from "./probes-admin.mjs";

const loaders = [
  async () => adminProbes,
  async () => (await import("./probes-messages.mjs").catch(() => ({ messageProbes: [] }))).messageProbes,
  async () => (await import("./probes-schema.mjs").catch(() => ({ schemaProbes: [] }))).schemaProbes,
];

const onlyArg = process.argv.find((a) => a.startsWith("--only="));
const only = onlyArg ? new Set(onlyArg.slice(7).split(",")) : null;

const runId = createRunId();
const evidenceDir = await prepareEvidenceDir(runId);
const startedAt = new Date().toISOString();
const brokerVersion = await (await fetch(`${ADMIN}/admin/v2/brokers/version`)).text();
const probes = (await Promise.all(loaders.map((l) => l()))).flat().filter((p) => !only || only.has(p.id));

const results = await runWithScratch(runId, evidenceDir, async (ctx) => {
  ctx.container = await detectContainer();
  const out = [];
  for (const p of probes) {
    try {
      out.push(await p.run(ctx));
    } catch (err) {
      out.push({ id: p.id, verdict: "blocked", summary: `probe threw: ${err.message}`, evidence: [] });
    }
    console.log(`${out.at(-1).id} ${out.at(-1).verdict} — ${out.at(-1).summary}`);
  }
  await writeEvidence(ctx, "admin-log.full.json", ctx.log);
  return out;
});

const doc = { runId, startedAt, finishedAt: new Date().toISOString(), brokerVersion, results };
await (await import("node:fs/promises")).writeFile(`${evidenceDir}/results.json`, JSON.stringify(doc, null, 2));
console.log(`evidence: ${evidenceDir}`);
```

Note: a probe that throws is recorded as `blocked` with the error. That is a real verdict about the probe's assumption, which the report must then explain or rerun. It is never silently dropped.

- [ ] **Step 4: Confirm the container CLI flags before running**

Run: `docker exec <container> bin/pulsar-client produce --help | head -40`
Expected: `-m`, `-n`, `-k` (key) and `-p` (properties) listed. If a flag differs, fix `produce()` and every probe that passes it, then record the help output in evidence.

- [ ] **Step 5: Run V1–V6**

Run: `node scripts/broker-console-p0/run.mjs --only=V1,V2,V3,V4,V5,V6`
Expected: six result lines and `evidence: evidence/broker-console-p0/<runId>`. The process exits 0, meaning cleanup succeeded. Then run `curl -s localhost:8080/admin/v2/namespaces/public` and confirm no `penguin-p0-` namespace remains.

- [ ] **Step 6: Re-run the offline tests**

Run: `node --test tests/broker-console-p0-harness.test.mjs`
Expected: PASS.

---

### Task 3: Message-read probes V7–V10, V15, V16 (Phase 2a assumptions)

**Files:**
- Create: `scripts/broker-console-p0/probes-messages.mjs`

**Interfaces:**
- Consumes: Task 1 harness; Task 2 `run.mjs` (auto-loads `messageProbes`).
- Produces: `messageProbes` (same shape as `adminProbes`).

- [ ] **Step 1: Write `probes-messages.mjs`**

```js
// scripts/broker-console-p0/probes-messages.mjs
import { admin, exec, result, summarize, topicPath, topicUri, writeEvidence } from "./harness.mjs";

async function mkTopic(ctx, name, partitions = 0) {
  const p = topicPath(ctx, name);
  const r = partitions ? await admin(ctx, "PUT", `${p}/partitions`, { body: String(partitions) }) : await admin(ctx, "PUT", p);
  if (r.status !== 204) throw new Error(`create ${name}: ${r.status} ${r.text}`);
}
async function mkSub(ctx, name, sub) {
  const r = await admin(ctx, "PUT", `${topicPath(ctx, name)}/subscription/${encodeURIComponent(sub)}`);
  if (r.status !== 204) throw new Error(`sub ${sub}: ${r.status} ${r.text}`);
}
async function produce(ctx, name, n, extra = []) {
  const r = await exec(ctx, ["bin/pulsar-client", "produce", topicUri(ctx, name), "-m", "p0-msg", "-n", String(n), ...extra]);
  if (r.code !== 0) throw new Error(`produce ${name}: ${r.stderr}`);
}
async function perfProduce(ctx, name, n, extra = []) {
  // pulsar-perf gives batching/compression control; -r rate, -m total messages.
  const r = await exec(ctx, ["bin/pulsar-perf", "produce", topicUri(ctx, name), "-m", String(n), "-r", "5000", "-s", "256", ...extra]);
  if (r.code !== 0) throw new Error(`pulsar-perf ${name}: ${r.stderr.slice(-2000)}`);
}
async function listSubs(ctx, name) {
  return (await admin(ctx, "GET", `${topicPath(ctx, name)}/subscriptions`)).json ?? [];
}
async function cursor(ctx, name, sub) {
  const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`);
  const c = r.json?.cursors?.[sub];
  return c ? { markDeletePosition: c.markDeletePosition, readPosition: c.readPosition, messagesConsumedCounter: c.messagesConsumedCounter } : null;
}

export const messageProbes = [
  {
    id: "V7",
    async run(ctx) {
      await mkTopic(ctx, "v7");
      await produce(ctx, "v7", 50);
      const latest1 = await admin(ctx, "GET", `${topicPath(ctx, "v7")}/examinemessage?initialPosition=latest&messagePosition=1`);
      const latest10 = await admin(ctx, "GET", `${topicPath(ctx, "v7")}/examinemessage?initialPosition=latest&messagePosition=10`);
      const earliest1 = await admin(ctx, "GET", `${topicPath(ctx, "v7")}/examinemessage?initialPosition=earliest&messagePosition=1`);
      const ids = [latest1, latest10, earliest1].map((r) => ({ status: r.status, id: r.headers.get("x-pulsar-message-id"), pub: r.headers.get("x-pulsar-publish-time") }));
      await writeEvidence(ctx, "V7-examinemessage.json", ids);
      const ok = ids.every((x) => x.status === 200 && x.id);
      return result("V7", ok ? "confirmed" : "blocked", JSON.stringify(ids), ["V7-examinemessage.json"]);
    },
  },
  {
    id: "V8",
    async run(ctx) {
      await mkTopic(ctx, "v8", 2);
      await produce(ctx, "v8", 10);
      const mid = Date.now();
      await new Promise((r) => setTimeout(r, 1500));
      await produce(ctx, "v8", 10);
      const out = [];
      for (const part of [0, 1]) {
        const r = await admin(ctx, "GET", `${topicPath(ctx, `v8-partition-${part}`)}/messageid/${mid}`);
        out.push({ part, status: r.status, body: r.json ?? r.text });
      }
      const parent = await admin(ctx, "GET", `${topicPath(ctx, "v8")}/messageid/${mid}`);
      out.push({ part: "parent", status: parent.status, body: parent.json ?? parent.text });
      await writeEvidence(ctx, "V8-messageid-by-time.json", out);
      const ok = out.filter((o) => o.part !== "parent").every((o) => o.status === 200 && o.body?.ledgerId !== undefined);
      return result("V8", ok ? "confirmed" : "blocked", JSON.stringify(out), ["V8-messageid-by-time.json"]);
    },
  },
  {
    id: "V9",
    async run(ctx) {
      await mkTopic(ctx, "v9");
      await produce(ctx, "v9", 5);
      const before = await listSubs(ctx, "v9");
      const peek = await admin(ctx, "GET", `${topicPath(ctx, "v9")}/subscription/does-not-exist/position/1`);
      const after = await listSubs(ctx, "v9");
      const autoCreatePolicy = await admin(ctx, "GET", `/admin/v2/namespaces/${ctx.ns}/autoSubscriptionCreation`);
      const created = after.some((s) => s.includes("does-not-exist"));
      await writeEvidence(ctx, "V9-peek-missing-sub.json", { before, peekStatus: peek.status, peekText: peek.text.slice(0, 500), after, autoCreatePolicy: autoCreatePolicy.text });
      return result("V9", created ? "blocked" : "confirmed",
        `peek status ${peek.status}; subscription created by peek: ${created}; subs before=${JSON.stringify(before)} after=${JSON.stringify(after)}`,
        ["V9-peek-missing-sub.json"]);
    },
  },
  {
    id: "V10",
    async run(ctx) {
      await mkTopic(ctx, "v10");
      await mkSub(ctx, "v10", "biz-control");
      await produce(ctx, "v10", 40);
      const before = await cursor(ctx, "v10", "biz-control");
      const backlogBefore = (await admin(ctx, "GET", `${topicPath(ctx, "v10")}/stats`)).json?.subscriptions?.["biz-control"]?.msgBacklog;
      if (!(backlogBefore > 0)) throw new Error(`control backlog must be > 0, got ${backlogBefore}`);
      const peeks = [];
      for (const pos of [1, 5, 40]) peeks.push((await admin(ctx, "GET", `${topicPath(ctx, "v10")}/subscription/biz-control/position/${pos}`)).status);
      const after = await cursor(ctx, "v10", "biz-control");
      await writeEvidence(ctx, "V10-peek-cursor.json", { before, after, backlogBefore, peeks });
      const unchanged = JSON.stringify(before) === JSON.stringify(after);
      return result("V10", unchanged ? "confirmed" : "blocked", `peeks ${peeks}; cursor unchanged: ${unchanged}; backlogBefore ${backlogBefore}`, ["V10-peek-cursor.json"]);
    },
  },
  {
    id: "V15",
    async run(ctx) {
      await mkTopic(ctx, "v15", 2);
      await mkSub(ctx, "v15", "s");
      await produce(ctx, "v15", 10);
      const parent = await admin(ctx, "GET", `${topicPath(ctx, "v15")}/subscription/s/position/1`);
      const p0 = await admin(ctx, "GET", `${topicPath(ctx, "v15-partition-0")}/subscription/s/position/1`);
      await writeEvidence(ctx, "V15-partitioned-peek.json", { parent: [parent.status, parent.text.slice(0, 300)], p0: p0.status });
      const ok = parent.status === 405 && p0.status === 200;
      return result("V15", ok ? "confirmed" : "constrained", `parent ${parent.status}, partition-0 ${p0.status}`, ["V15-partitioned-peek.json"]);
    },
  },
  {
    id: "V16",
    async run(ctx) {
      // Admin-REST-only reading throughput, entry by entry. Batched topic: 10 msgs/entry.
      await mkTopic(ctx, "v16-unbatched");
      await mkTopic(ctx, "v16-batched");
      await perfProduce(ctx, "v16-unbatched", 10000, ["--disable-batching"]);
      await perfProduce(ctx, "v16-batched", 10000, ["-bm", "10"]);
      const out = {};
      for (const name of ["v16-unbatched", "v16-batched"]) {
        const internal = (await admin(ctx, "GET", `${topicPath(ctx, name)}/internalStats`)).json;
        const ledgers = internal.ledgers.filter((l) => l.entries > 0);
        const page = [];
        for (const rep of [0, 1, 2]) {
          // A 500-message page via examinemessage latest/k is one HTTP call per entry.
          const started = performance.now();
          const perCall = [];
          const entriesNeeded = name === "v16-batched" ? 50 : 500;
          for (let k = 1; k <= entriesNeeded; k++) {
            const t = performance.now();
            const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/examinemessage?initialPosition=latest&messagePosition=${k}`);
            if (r.status !== 200) throw new Error(`examinemessage ${k}: ${r.status}`);
            perCall.push(performance.now() - t);
          }
          page.push({ rep, ms: performance.now() - started, perCall: summarize(perCall) });
        }
        // Sustained entries/s via ledger/entry addressing over the first ledger.
        const l0 = ledgers[0];
        const n = Math.min(1000, l0.entries);
        const started = performance.now();
        for (let e = 0; e < n; e++) {
          const r = await admin(ctx, "GET", `${topicPath(ctx, name)}/ledger/${l0.ledgerId}/entry/${e}`);
          if (r.status !== 200) throw new Error(`ledger/entry ${e}: ${r.status}`);
        }
        const secs = (performance.now() - started) / 1000;
        out[name] = { page500: summarize(page.map((p) => p.ms)), entriesPerSec: n / secs, messagesPerSec: (name === "v16-batched" ? n * 10 : n) / secs, ledgers: ledgers.length };
      }
      await writeEvidence(ctx, "V16-admin-read-throughput.json", out);
      const pass = out["v16-unbatched"].entriesPerSec >= 200 && out["v16-unbatched"].page500.p95 <= 3000;
      return result("V16", pass ? "confirmed" : "constrained",
        `${pass ? "Admin-REST-only reading meets the rule: keep B-01/B-03" : "Admin-REST-only reading misses the rule: supersede B-01/B-03 for a non-durable Reader only"}. ${JSON.stringify(out)}`,
        ["V16-admin-read-throughput.json"]);
    },
  },
];
```

- [ ] **Step 2: Confirm pulsar-perf flags**

Run: `docker exec <container> bin/pulsar-perf produce --help | grep -E -- '--disable-batching|-bm|--batch-max-messages|-s |--size|-r |--rate|-m |--num-messages|--compression|--chunking'`
Expected: each flag used above is present. Adjust the flag spelling in `perfProduce` callers if the help differs, and record the help output in evidence.

- [ ] **Step 3: Run the message probes**

Run: `node scripts/broker-console-p0/run.mjs --only=V7,V8,V9,V10,V15,V16`
Expected: six result lines, exit 0, and no residual `penguin-p0-` namespace (check with the Task 2 Step 5 curl).

- [ ] **Step 4: Sanity-check V9 and V10 evidence by hand**

Open `V9-peek-missing-sub.json` and confirm `after` was fetched after the peek (the admin-log timestamps are ordered). Open `V10-peek-cursor.json` and confirm `backlogBefore` is 40. If V9 is `blocked`, note it: Phase 2 must pre-verify the subscription and document the race, or not use peek. The report (Task 6) decides.

---

### Task 4: Live Rust probes V11, V12 with the vendored crate (test-only)

**Files:**
- Create: `src-tauri/tests/broker_console_p0.rs`

**Interfaces:**
- Consumes: the `pulsar` crate as already used by `src-tauri/tests/broker_binary.rs` (same imports). Scratch namespace and topics are created/deleted via `reqwest` against Admin REST inside the test.
- Produces: stdout lines `P0-EVIDENCE <json>`, which the run log captures. These tests are `#[ignore]`, so they never run in the default suite.

- [ ] **Step 1: Write the test file**

```rust
//! Phase 0 (console redesign) live probes V11 and V12. Test-only: this file
//! is never linked into the app (B-01/B-03). Requires local Pulsar 4.2.4 on
//! :8080/:6650. Self-cleaning: everything lives in a run-scoped scratch
//! namespace that is force-deleted on success and failure alike.
use futures::StreamExt;
use pulsar::{consumer::InitialPosition, ConsumerOptions, Pulsar, SubType, TokioExecutor};
use std::time::Duration;

const ADMIN: &str = "http://localhost:8080";
const BROKER: &str = "pulsar://localhost:6650";

struct Scratch { ns: String, http: reqwest::Client }

impl Scratch {
    async fn new(tag: &str) -> Scratch {
        let ns = format!("public/penguin-p0-rs-{tag}-{}-{}", std::process::id(), chrono::Utc::now().timestamp_millis());
        let http = reqwest::Client::new();
        let r = http.put(format!("{ADMIN}/admin/v2/namespaces/{ns}")).send().await.expect("create ns");
        assert_eq!(r.status().as_u16(), 204, "create scratch namespace");
        Scratch { ns, http }
    }
    fn topic(&self, name: &str) -> String { format!("persistent://{}/{name}", self.ns) }
    fn path(&self, name: &str) -> String { format!("{ADMIN}/admin/v2/persistent/{}/{name}", self.ns) }
    async fn put(&self, url: String) -> u16 { self.http.put(url).send().await.unwrap().status().as_u16() }
    async fn json(&self, url: String) -> serde_json::Value { self.http.get(url).send().await.unwrap().json().await.unwrap() }
    async fn cleanup(self) -> Result<(), String> {
        let r = self.http.delete(format!("{ADMIN}/admin/v2/namespaces/{}?force=true", self.ns)).send().await.map_err(|e| e.to_string())?;
        let s = r.status().as_u16();
        if s != 204 && s != 404 { return Err(format!("cleanup status {s}")); }
        let list: Vec<String> = self.http.get(format!("{ADMIN}/admin/v2/namespaces/public")).send().await.map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())?;
        if list.contains(&self.ns) { return Err(format!("{} still listed", self.ns)); }
        Ok(())
    }
}

fn evidence(id: &str, v: serde_json::Value) { println!("P0-EVIDENCE {}", serde_json::json!({ "id": id, "data": v })); }

async fn client() -> Pulsar<TokioExecutor> {
    Pulsar::builder(BROKER, TokioExecutor).build().await.expect("pulsar client")
}

/// V11: a random-named non-durable Reader leaves a durable control
/// subscription's cursor unchanged and leaves no residual subscription.
#[tokio::test]
#[ignore]
async fn v11_non_durable_reader_preserves_business_cursor() {
    let s = Scratch::new("v11").await;
    let outcome: Result<(), String> = async {
        let name = "v11";
        assert_eq!(s.put(s.path(name)).await, 204);
        assert_eq!(s.put(format!("{}/subscription/biz-control", s.path(name))).await, 204);
        let p = client().await;
        let mut producer = p.producer().with_topic(s.topic(name)).build().await.map_err(|e| e.to_string())?;
        for i in 0..30 { producer.send_non_blocking(format!("m{i}").into_bytes()).await.map_err(|e| e.to_string())?.await.map_err(|e| e.to_string())?; }
        let before = s.json(format!("{}/internalStats", s.path(name))).await["cursors"]["biz-control"].clone();
        let backlog_before = s.json(format!("{}/stats", s.path(name))).await["subscriptions"]["biz-control"]["msgBacklog"].as_u64().unwrap_or(0);
        if backlog_before != 30 { return Err(format!("control backlog {backlog_before} != 30")); }
        let reader_sub = format!("penguin-reader-{}", uuid::Uuid::new_v4());
        let mut reader = p.reader::<String, _>()
            .with_topic(s.topic(name))
            .with_subscription(&reader_sub)
            .with_consumer_name("penguin-p0")
            .with_options(ConsumerOptions::default().with_initial_position(InitialPosition::Earliest).durable(false))
            .into_reader().await.map_err(|e| e.to_string())?;
        let mut read = 0;
        while read < 30 {
            match tokio::time::timeout(Duration::from_secs(10), reader.next()).await {
                Ok(Some(Ok(_))) => read += 1,
                other => return Err(format!("reader stopped at {read}: {:?}", other.map(|o| o.map(|r| r.map(|_| ())))))
            }
        }
        let during_subs = s.json(format!("{}/subscriptions", s.path(name))).await;
        drop(reader);
        tokio::time::sleep(Duration::from_secs(2)).await;
        let after = s.json(format!("{}/internalStats", s.path(name))).await["cursors"]["biz-control"].clone();
        let after_subs = s.json(format!("{}/subscriptions", s.path(name))).await;
        evidence("V11", serde_json::json!({ "before": before, "after": after, "backlogBefore": backlog_before, "read": read, "duringSubs": during_subs, "afterSubs": after_subs }));
        if before["markDeletePosition"] != after["markDeletePosition"] || before["readPosition"] != after["readPosition"] {
            return Err("business cursor moved".into());
        }
        if after_subs.as_array().map(|a| a.iter().any(|x| x.as_str().unwrap_or("").contains("penguin-reader-"))).unwrap_or(false) {
            return Err("reader subscription left behind".into());
        }
        Ok(())
    }.await;
    let cleanup = s.cleanup().await;
    outcome.expect("V11");
    cleanup.expect("V11 cleanup");
}

/// V12: batching, compression and per-message metadata through the vendored crate.
#[tokio::test]
#[ignore]
async fn v12_batching_compression_and_metadata() {
    let s = Scratch::new("v12").await;
    let outcome: Result<(), String> = async {
        let p = client().await;
        let mut report = serde_json::Map::new();
        for (label, compression) in [
            ("none", pulsar::compression::Compression::None),
            ("lz4", pulsar::compression::Compression::Lz4(Default::default())),
            ("zlib", pulsar::compression::Compression::Zlib(Default::default())),
            ("zstd", pulsar::compression::Compression::Zstd(Default::default())),
            ("snappy", pulsar::compression::Compression::Snappy(Default::default())),
        ] {
            let name = format!("v12-{label}");
            assert_eq!(s.put(s.path(&name)).await, 204);
            let opts = pulsar::producer::ProducerOptions { batch_size: Some(10), compression: Some(compression), ..Default::default() };
            let mut producer = p.producer().with_topic(s.topic(&name)).with_options(opts).build().await.map_err(|e| format!("{label} producer: {e}"))?;
            let mut pending = Vec::new();
            for i in 0..20u32 {
                let msg = producer.create_message()
                    .with_content(format!("{{\"i\":{i}}}").into_bytes())
                    .with_key(format!("k-{i}"))
                    .with_properties([("p".to_string(), format!("v{i}"))])
                    .event_time(1_700_000_000_000 + i as u64);
                pending.push(msg.send_non_blocking().await.map_err(|e| e.to_string())?);
            }
            producer.send_batch().await.map_err(|e| e.to_string())?;
            for f in pending { f.await.map_err(|e| e.to_string())?; }
            let mut reader = p.reader::<Vec<u8>, _>()
                .with_topic(s.topic(&name))
                .with_subscription(format!("penguin-reader-{}", uuid::Uuid::new_v4()))
                .with_options(ConsumerOptions::default().with_initial_position(InitialPosition::Earliest).durable(false))
                .into_reader().await.map_err(|e| e.to_string())?;
            let mut seen = Vec::new();
            while seen.len() < 20 {
                match tokio::time::timeout(Duration::from_secs(10), reader.next()).await {
                    Ok(Some(Ok(m))) => {
                        let md = &m.payload.metadata;
                        seen.push(serde_json::json!({
                            "id": format!("{:?}", m.message_id.id),
                            "key": md.partition_key, "props": md.properties.iter().map(|kv| (kv.key.clone(), kv.value.clone())).collect::<Vec<_>>(),
                            "publishTime": md.publish_time, "eventTime": md.event_time, "schemaVersion": md.schema_version.as_ref().map(|v| v.len()),
                            "compression": md.compression, "numInBatch": md.num_messages_in_batch,
                            "body": String::from_utf8_lossy(&m.payload.data).to_string(),
                        }));
                    }
                    other => return Err(format!("{label}: stopped at {}: {:?}", seen.len(), other.map(|o| o.map(|r| r.map(|_| ())))))
                }
            }
            report.insert(label.to_string(), serde_json::Value::Array(seen));
        }
        evidence("V12", serde_json::Value::Object(report));
        Ok(())
    }.await;
    let cleanup = s.cleanup().await;
    outcome.expect("V12");
    cleanup.expect("V12 cleanup");
}
```

- [ ] **Step 2: Compile without running live tests**

Run: `cd src-tauri && cargo test --test broker_console_p0 --no-run 2>&1 | tail -30`
Expected: compiles. If a builder method or field name differs in `vendor/pulsar-6.9.0` (for example `durable`, `with_properties`, `event_time`, `Compression::*` variants or `metadata` field names), open the vendored source (`vendor/pulsar-6.9.0/src/consumer/builder.rs`, `producer.rs`, `compression.rs`, `message/`) and use the actual names. Record every adaptation in the report: an unsupported codec or a missing metadata field is itself V12 evidence.

- [ ] **Step 3: Run the live probes**

Run: `cd src-tauri && cargo test --test broker_console_p0 -- --ignored --nocapture --test-threads=1 2>&1 | tee ../evidence/broker-console-p0/rust-<runId>.log | grep -E 'P0-EVIDENCE|test result|panicked'`
Expected: two tests pass and `P0-EVIDENCE` lines appear for V11 and V12. If a test fails, keep the log. The failure is the evidence, and the verdict is decided in Task 6 (V11 failure → Invariant 3/4 design change; V12 codec failure → constrained decode list). Afterwards, confirm no `penguin-p0-rs-` namespace remains: `curl -s localhost:8080/admin/v2/namespaces/public | grep -c penguin-p0` should print `0`.

- [ ] **Step 4: Chunking sub-probe for V12**

Run the chunked produce via the container, because the vendored producer may not chunk:
```bash
node -e '
import("./scripts/broker-console-p0/harness.mjs").then(async (h) => {
  const runId = h.createRunId(); const dir = await h.prepareEvidenceDir(runId);
  await h.runWithScratch(runId, dir, async (ctx) => {
    ctx.container = await h.detectContainer();
    await h.admin(ctx, "PUT", h.topicPath(ctx, "v12-chunk"));
    const r = await h.exec(ctx, ["bin/pulsar-perf", "produce", h.topicUri(ctx, "v12-chunk"), "-m", "3", "-s", "6000000", "--chunking", "--disable-batching"]);
    const stats = await h.admin(ctx, "GET", h.topicPath(ctx, "v12-chunk") + "/internalStats");
    const ex = await h.admin(ctx, "GET", h.topicPath(ctx, "v12-chunk") + "/examinemessage?initialPosition=earliest&messagePosition=1");
    await h.writeEvidence(ctx, "V12-chunk.json", { produce: r, entries: stats.json?.numberOfEntries, examineStatus: ex.status, chunkHeaders: Object.fromEntries([...ex.headers].filter(([k]) => k.startsWith("x-pulsar"))) });
  });
  console.log(dir);
});'
```
Expected: `V12-chunk.json` shows more entries than messages (chunked) and the examine headers include chunk metadata. If the vendored Reader cannot reassemble chunks, Phase 2b must reassemble them itself; the report states which.

---

### Task 5: Schema and transaction probes V13, V14 (Phase 2b assumptions)

**Files:**
- Create: `scripts/broker-console-p0/probes-schema.mjs`

**Interfaces:**
- Consumes: Task 1 harness; auto-loaded by `run.mjs`.
- Produces: `schemaProbes`.

- [ ] **Step 1: Write `probes-schema.mjs`**

```js
// scripts/broker-console-p0/probes-schema.mjs
import { admin, result, topicPath, writeEvidence } from "./harness.mjs";

const AVRO_V1 = JSON.stringify({ type: "record", name: "Order", fields: [{ name: "id", type: "long" }] });
const AVRO_V2 = JSON.stringify({ type: "record", name: "Order", fields: [{ name: "id", type: "long" }, { name: "note", type: ["null", "string"], default: null }] });

function schemaPath(ctx, name) {
  return `/admin/v2/schemas/${ctx.ns}/${encodeURIComponent(name)}/schema`;
}

async function upload(ctx, name, type, schema, properties = {}) {
  return admin(ctx, "POST", schemaPath(ctx, name), { body: JSON.stringify({ type, schema, properties }) });
}

export const schemaProbes = [
  {
    id: "V13",
    async run(ctx) {
      const out = {};
      await admin(ctx, "PUT", topicPath(ctx, "v13-avro"));
      out.avroV1 = (await upload(ctx, "v13-avro", "AVRO", AVRO_V1)).status;
      out.avroV2 = (await upload(ctx, "v13-avro", "AVRO", AVRO_V2)).status;
      out.latest = (await admin(ctx, "GET", schemaPath(ctx, "v13-avro"))).json;
      out.byVersion0 = (await admin(ctx, "GET", `${schemaPath(ctx, "v13-avro")}/0`)).json;
      out.byVersion1 = (await admin(ctx, "GET", `${schemaPath(ctx, "v13-avro")}/1`)).json;
      await admin(ctx, "PUT", topicPath(ctx, "v13-json"));
      out.json = (await upload(ctx, "v13-json", "JSON", AVRO_V1)).status;
      await admin(ctx, "PUT", topicPath(ctx, "v13-proto"));
      out.protobufNative = (await upload(ctx, "v13-proto", "PROTOBUF_NATIVE", JSON.stringify({ fileDescriptorSet: "", rootMessageTypeName: "Order", rootFileDescriptorName: "order.proto" }))).status;
      await admin(ctx, "PUT", topicPath(ctx, "v13-kv"));
      out.keyValue = (await upload(ctx, "v13-kv", "KEY_VALUE", "", { "kv.encoding.type": "SEPARATED" })).status;
      await writeEvidence(ctx, "V13-schemas.json", out);
      const ok = out.avroV1 === 200 && out.avroV2 === 200 && out.byVersion0?.data && out.byVersion1?.data;
      return result("V13", ok ? "confirmed" : "constrained",
        `avro v1/v2 ${out.avroV1}/${out.avroV2}; version fetch ${!!out.byVersion0?.data}/${!!out.byVersion1?.data}; json ${out.json}; protobuf_native ${out.protobufNative}; key_value ${out.keyValue}`,
        ["V13-schemas.json"]);
    },
  },
  {
    id: "V14",
    async run(ctx) {
      const r = await admin(ctx, "GET", "/admin/v3/transactions/coordinators");
      const enabled = r.status === 200;
      await writeEvidence(ctx, "V14-transactions.json", { status: r.status, body: r.text.slice(0, 2000) });
      return result("V14", enabled ? "confirmed" : "constrained",
        enabled
          ? "transaction coordinator available; Phase 2b live test must produce committed+aborted txn messages and assert the committed view"
          : `transactions not enabled on local standalone (HTTP ${r.status}); Phase 2b covers marker/aborted filtering with recorded binary fixtures, and live transaction behaviour is an accepted known-unknown`,
        ["V14-transactions.json"]);
    },
  },
];
```

- [ ] **Step 2: Run**

Run: `node scripts/broker-console-p0/run.mjs --only=V13,V14`
Expected: two result lines, exit 0, no residual namespace.

---

### Task 6: Full run, report, V16 decision and spec amendments

**Files:**
- Create: `docs/broker/console-redesign-phase0-report.md`
- Modify: `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§6, §9, §10 amendments only as evidence dictates)

**Interfaces:**
- Consumes: `results.json` from one complete run and the Rust log.
- Produces: the verdict table that Phase 1 and Phase 2 planning read.

- [ ] **Step 1: One complete clean run**

Run: `node scripts/broker-console-p0/run.mjs` (all probes), then the Task 4 Step 3 cargo command.
Expected: 14 Node results plus 2 Rust results, exit 0, and no residual `penguin-p0` namespace. Partial runs from Tasks 2–5 stay as history evidence. The report cites this full run.

- [ ] **Step 2: Write the report**

Structure (fill every row from the evidence, with no row left without a verdict):

```markdown
# Broker Console Redesign — Phase 0 Report

- Run: `<runId>` · Pulsar `<brokerVersion>` · container `<name>` · started/finished `<ts>`
- Evidence: `evidence/broker-console-p0/<runId>/` and `rust-<runId>.log`

| # | Assumption | Verdict | Evidence summary | Consequence for phase |
|---|---|---|---|---|
| V1 | … | ✅/⚠️/⛔ | … | … |
…(V1–V16)

## V16 transport decision
<numbers vs. the ≥200 entries/s and ≤3 s p95 rule> → <keep B-01/B-03 | supersede for one non-durable Reader>

## Spec amendments
<each change to §6/§9/§10, quoted before → after>

## Accepted known-unknowns
- Multi-broker 307 routing (V5) → recorded-fixture unit tests
- Authenticated/TLS QAT broker → existing local-secure profile tests; live QAT not available
- <transactions if V14 constrained>
```

- [ ] **Step 3: Apply spec amendments**

For every ⛔ or ⚠️ that changes a design, edit the spec section it affects before Phase 1/2 planning. Examples:
- V9 blocked → §6.3 backlog mode pre-verifies the subscription via `/subscriptions` and documents the race window, or switches to reading from `markDeletePosition`.
- V16 constrained → §6.3 records the B-01/B-03 supersession scope.
- V3 blocked → remove the accelerator from §6.1.

Quote each change in the report's "Spec amendments" section.

- [ ] **Step 4: Independent review**

Dispatch a fresh reviewer (most capable model) with the spec, this plan, the report and the evidence directory. It returns Spec and Quality verdicts on:
- (a) every row has raw evidence that supports its verdict;
- (b) no business topic or subscription was touched (grep `admin-log.jsonl` for non-GET paths outside the scratch namespace: expect none);
- (c) cleanup was verified;
- (d) the amendments follow from the evidence.

Fix findings in one consolidated wave, then re-review the changed scope.

- [ ] **Step 5: Hand off**

Report to the user in Chinese: the verdict table, the V16 decision, the spec changes, and that Phase 1 planning starts next.
