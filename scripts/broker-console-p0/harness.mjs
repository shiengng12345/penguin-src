// scripts/broker-console-p0/harness.mjs
// Phase 0 probe harness for the Broker console redesign (spec §10).
// Every non-GET Admin call must target the run-scoped scratch namespace;
// business topics on the local instance must never be touched.
import { mkdir, writeFile, appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { join } from "node:path";

export const ADMIN = process.env.P0_ADMIN ?? "http://localhost:8080";
export const VERDICTS = ["confirmed", "constrained", "blocked"];
// DOCKER_HOST from the environment; the fallback is Colima's default socket for the current user.
export const DOCKER_HOST = process.env.DOCKER_HOST || `unix://${join(homedir(), ".colima", "default", "docker.sock")}`;

export function createRunId() {
  return `${process.pid}-${Date.now()}`;
}

export function scratchNamespace(runId) {
  return `public/penguin-p0-${runId}`;
}

const SCRATCH_KINDS = ["persistent", "non-persistent", "namespaces", "schemas"];
// Reads allowed outside the scratch namespace: exact pathnames, GET only.
export const READ_ALLOWLIST = [
  "/admin/v2/brokers/version",
  "/admin/v2/clusters",
  "/admin/v2/broker-stats/topics",
  "/admin/v3/transactions/coordinators",
  "/admin/v2/namespaces/public",
  "/admin/v2/brokers/configuration/runtime",
];

// Validates a request and returns the normalised URL string that must be the one sent.
// fetch() parses with the WHATWG URL parser (strips \t\r\n, collapses dot segments), so the
// guard validates the parsed URL and callers fetch exactly u.href.
export function guardedUrl(method, path, ns) {
  if (typeof path !== "string") throw new Error("scratch guard: path must be a string");
  if (/[\u0000-\u001f\u007f\\;#]/.test(path)) throw new Error(`scratch guard: control, backslash, semicolon or fragment character in ${JSON.stringify(path)}`);
  const rawPath = path.split("?")[0];
  if (rawPath.includes("%")) throw new Error(`scratch guard: percent-encoding in path ${path}`);
  let u;
  try { u = new URL(path, ADMIN); } catch { throw new Error(`scratch guard: unparseable path ${path}`); }
  if (u.origin !== new URL(ADMIN).origin) throw new Error(`scratch guard: ${path} leaves the admin origin`);
  for (const p of [rawPath, u.pathname]) {
    const parts = p.split("/").slice(1);
    if (!p.startsWith("/") || parts.some((x) => x === "" || x === "." || x === "..")) {
      throw new Error(`scratch guard: empty or dot segment in ${path}`);
    }
  }
  const segs = u.pathname.split("/").slice(1); // admin, v2, kind, tenant, ns, ...
  const [tenant, namespace] = ns.split("/");
  const inScratch =
    segs[0] === "admin" && segs[1] === "v2" && SCRATCH_KINDS.includes(segs[2]) &&
    segs[3] === tenant && segs[4] === namespace;
  if (inScratch) return u.href;
  if (method === "GET" && READ_ALLOWLIST.includes(u.pathname)) return u.href;
  throw new Error(`scratch guard: ${method} ${path} is outside ${ns} and not an allow-listed read`);
}

export function assertScratchWrite(method, path, ns) {
  guardedUrl(method, path, ns);
}

const EXEC_BINS = ["bin/pulsar-client", "bin/pulsar-perf"];
const EXEC_ALLOWED_FLAGS = ["-m", "-n", "-k", "-p", "-r", "-s", "-t", "-bm", "--batch-max-messages", "--disable-batching", "--compression", "-z", "--chunking", "--size", "--rate", "--num-messages", "-vs", "--value-schema", "-f"];
const EXEC_BOOLEAN_FLAGS = ["--disable-batching", "--chunking"];
const EXEC_FORBIDDEN_FLAGS = ["--admin-url", "--service-url", "-u", "--url"];
const URI_RE = /^(persistent|non-persistent):\/\/([^/]+)\/([^/]+)\/([^/]+)$/;
function isScratchUri(arg, ns) {
  const m = URI_RE.exec(arg);
  return !!m && `${m[2]}/${m[3]}` === ns;
}

// `-f` (payload file) may only name a jar that ships in the broker image's /pulsar/lib: a
// read-only, pre-existing file, so a produce can carry a known multi-MB payload (V12c).
export const CONTAINER_READ_RE = /^\/pulsar\/lib\/[A-Za-z0-9][A-Za-z0-9._-]*\.jar$/;
export function assertContainerReadPath(path) {
  if (typeof path !== "string" || !CONTAINER_READ_RE.test(path) || path.includes("..")) {
    throw new Error(`scratch guard: container file must be a /pulsar/lib/*.jar path, got ${path}`);
  }
}

export function assertScratchExec(args, ns) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) throw new Error("scratch guard: exec args must be strings");
  if (!EXEC_BINS.includes(args[0]) || args[1] !== "produce") {
    throw new Error(`scratch guard: exec only allows ${EXEC_BINS.join("|")} produce, got ${args.slice(0, 2).join(" ")}`);
  }
  if (!isScratchUri(args[2] ?? "", ns)) throw new Error(`scratch guard: exec topic must be a full scratch URI under ${ns}, got ${args[2]}`);
  for (const a of args) {
    if (["sh", "bash", "-c", "curl"].includes(a) || a.includes("localhost:8080")) throw new Error(`scratch guard: forbidden exec arg ${a}`);
  }
  for (const a of args.slice(3)) {
    if (a.includes("://") && !isScratchUri(a, ns)) throw new Error(`scratch guard: exec arg targets a non-scratch URI: ${a}`);
  }
  // Only allow-listed flags (each followed by a value, except boolean flags); no other positionals.
  const rest = args.slice(3);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const flag = a.startsWith("-") ? a.split("=")[0] : null;
    if (flag === null) throw new Error(`scratch guard: unexpected positional exec arg ${a}`);
    if (EXEC_FORBIDDEN_FLAGS.includes(flag)) throw new Error(`scratch guard: forbidden exec flag ${flag}`);
    if (!EXEC_ALLOWED_FLAGS.includes(flag)) throw new Error(`scratch guard: exec flag not allow-listed: ${flag}`);
    if (EXEC_BOOLEAN_FLAGS.includes(flag)) continue;
    if (a.includes("=")) {
      if (flag === "-f") assertContainerReadPath(a.slice(a.indexOf("=") + 1));
      continue;
    }
    if (i + 1 >= rest.length) throw new Error(`scratch guard: exec flag ${flag} is missing its value`);
    if (flag === "-f") assertContainerReadPath(rest[i + 1]);
    i++; // consume the value
  }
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
  const href = guardedUrl(method, path, ctx.ns);
  const started = performance.now();
  const headers = {};
  if (body !== undefined) headers["content-type"] = contentType ?? "application/json";
  const res = await fetch(href, { method, headers, body, redirect: "manual", signal: AbortSignal.timeout(30000) });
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

// Raw-bytes GET (binary entry bodies: chunks, batches). Same guard as admin(); the log records
// status, X-Pulsar-* headers, length and sha256 instead of the body.
export async function adminBytes(ctx, path) {
  const href = guardedUrl("GET", path, ctx.ns);
  const started = performance.now();
  const res = await fetch(href, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(60000) });
  const body = Buffer.from(await res.arrayBuffer());
  const pulsarHeaders = {};
  for (const [k, v] of res.headers) if (k.toLowerCase().startsWith("x-pulsar")) pulsarHeaders[k.toLowerCase()] = v;
  const entry = {
    at: new Date().toISOString(), method: "GET", path, status: res.status,
    ms: +(performance.now() - started).toFixed(1), bytes: body.length,
    sha256: createHash("sha256").update(body).digest("hex"), pulsarHeaders,
    responseText: res.status === 200 ? null : body.toString("utf8").slice(0, 2000),
  };
  ctx.log.push(entry);
  if (ctx.evidenceDir) await appendFile(join(ctx.evidenceDir, "admin-log.jsonl"), `${JSON.stringify(entry)}\n`);
  return { status: res.status, body, headers: pulsarHeaders, ms: entry.ms };
}

async function deleteScratchTopics(adminFn, ctx) {
  const ns = ctx.ns;
  const short = (full) => full.split("/").pop();
  for (const kind of ["persistent", "non-persistent"]) {
    const parts = await adminFn(ctx, "GET", `/admin/v2/${kind}/${ns}/partitioned`);
    const partitioned = Array.isArray(parts.json) ? parts.json.map(short) : [];
    for (let i = 0; i < partitioned.length; i += 16) {
      await Promise.all(partitioned.slice(i, i + 16).map((n) => adminFn(ctx, "DELETE", `/admin/v2/${kind}/${ns}/${n}/partitions?force=true`)));
    }
    const all = await adminFn(ctx, "GET", `/admin/v2/${kind}/${ns}`);
    const plain = (Array.isArray(all.json) ? all.json.map(short) : []).filter((n) => !/-partition-\d+$/.test(n) || !partitioned.includes(n.replace(/-partition-\d+$/, "")));
    for (let i = 0; i < plain.length; i += 16) {
      await Promise.all(plain.slice(i, i + 16).map((n) => adminFn(ctx, "DELETE", `/admin/v2/${kind}/${ns}/${n}?force=true`)));
    }
  }
}

// A run-scoped scratch namespace this harness may clean up: Phase 0's own, or a Phase 1 Rust
// live suite's (the orphan sweep passes it explicitly; review m6).
export const SCRATCH_NS_RE = /^public\/penguin-(p0-(rs-[a-z0-9]+-)?\d+-\d+|p1-rs-[A-Za-z0-9]+-\d+-\d+)$/;

export async function runWithScratchWith(adminFn, runId, evidenceDir, fn, { ns = scratchNamespace(runId) } = {}) {
  if (!SCRATCH_NS_RE.test(ns)) throw new Error(`scratch guard: ${ns} is not a scratch namespace`);
  const ctx = { runId, ns, evidenceDir, container: null, log: [] };
  let primary = null;
  let value;
  let created = false;
  try {
    const res = await adminFn(ctx, "PUT", `/admin/v2/namespaces/${ns}`);
    if (res.status !== 204) throw new Error(`create scratch namespace: HTTP ${res.status} ${res.text}`);
    created = true;
    value = await fn(ctx);
  } catch (err) {
    primary = err;
  }
  const cleanupErrors = [];
  let cleanupNote = "ok";
  if (!created) {
    cleanupNote = "skipped (namespace not created by this run)";
    ctx.log.push({ at: new Date().toISOString(), cleanup: cleanupNote });
  } else {
    try {
      let del = await adminFn(ctx, "DELETE", `/admin/v2/namespaces/${ns}?force=true`);
      if (del.status === 405) {
        // Broker forbids forced namespace deletion (forceDeleteNamespaceAllowed=false): delete the
        // scratch topics one by one, then the now-empty namespace. Every call stays in the scratch ns.
        await deleteScratchTopics(adminFn, ctx);
        del = await adminFn(ctx, "DELETE", `/admin/v2/namespaces/${ns}`);
      }
      if (!(del.status === 204 || del.status === 404)) throw new Error(`cleanup delete namespace: HTTP ${del.status} ${del.text}`);
      const list = await adminFn(ctx, "GET", `/admin/v2/namespaces/public`);
      if (list.status !== 200 || !Array.isArray(list.json)) {
        throw new Error(`cleanup verify: namespace listing unusable (HTTP ${list.status})`);
      }
      if (list.json.includes(ns)) throw new Error(`cleanup verify: ${ns} still listed`);
    } catch (err) {
      cleanupErrors.push(err);
    }
  }
  if (primary || cleanupErrors.length) {
    const errs = [primary, ...cleanupErrors].filter(Boolean);
    const note = cleanupErrors.length ? cleanupErrors.map((e) => e.message).join("; ") : cleanupNote;
    throw new AggregateError(errs, `p0 run failed: ${primary ? primary.message : "ok"}; cleanup: ${note}`);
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

// Read-only copy of one /pulsar/lib/*.jar out of the container (the independent original for a
// payload produced with `-f`). Uses `docker cp` into a private temp dir, which is removed.
export async function copyFromContainer(ctx, path) {
  if (typeof ctx.container !== "string" || ctx.container === "") throw new Error("scratch guard: ctx.container is not set");
  assertContainerReadPath(path);
  const dir = await mkdtemp(join(tmpdir(), "p0-cp-"));
  try {
    const dest = join(dir, "file");
    const r = await run("docker", ["cp", `${ctx.container}:${path}`, dest]);
    ctx.log.push({ at: new Date().toISOString(), dockerCp: path, code: r.code, stderr: r.stderr.slice(-2000) });
    if (r.code !== 0) throw new Error(`docker cp ${path}: ${r.stderr}`);
    return await readFile(dest);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Container CLI calls are limited to scratch-topic produce commands (see assertScratchExec).
export async function exec(ctx, args) {
  if (typeof ctx.container !== "string" || ctx.container === "") throw new Error("scratch guard: ctx.container is not set");
  assertScratchExec(args, ctx.ns);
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
// V4b: the same scope with only getEarliestTimeInBacklog switched on.
export const EARLIEST_STATS_QUERY = SAFE_STATS_QUERY.replace("getEarliestTimeInBacklog=false", "getEarliestTimeInBacklog=true");
