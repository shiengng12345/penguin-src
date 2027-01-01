// A stand-in for the Penguin app on the AI bridge socket, for the session-speed replay benchmark. No network, no
// keychain, no real data: every site, host, id and log below is invented. Each rule copies what the Rust side does
// (Phase 0 on 2026-12-01, updated for Phase 1 and Phase 2 the same day) for the parts a scenario touches, with the
// source it was read from, so each phase changes the rule here together with the Rust and the benchmark shows the
// difference. call_method's `trace: true` (Phase 2) runs in the MCP server itself (packages/mcp/src/index.ts traceCall,
// call-trace.ts): it reaches this fake only as the app's sls_find, answered below as the Rust answers it.
import { createServer } from "node:net";
import { join } from "node:path";
import { readFileSync, writeFileSync, chmodSync } from "node:fs";

export const TOKEN = "cd".repeat(32);
/** Virtual clock start (unix seconds); scenarios move it forward to model waiting for SLS ingestion. */
export const T0 = 1_764_547_200;

/** The invented world: two sites; CP has two UAT environments on the same address, one with an x-env-tag. */
export function makeWorld() {
  return {
    now: T0,
    /** Where the story's fixed events (deploys, the pod's crash, the alert) are told from; the live replay moves it to
     * a few hours before the real clock, so every event falls inside the windows a model picks from today's date. */
    t0: T0,
    callSeq: 0,
    sites: [
      {
        key: "CP",
        environments: [{ env: "UAT" }, { env: "QAT" }],
        slsLogstores: {
          UAT: [{ project: "demo-cp-uat", logstore: "gateway-log", region: null }, { project: "demo-cp-uat", logstore: "app-log", region: null }],
          QAT: [{ project: "demo-cp-qat", logstore: "app-log", region: null }],
        },
      },
      { key: "BX", environments: [{ env: "QAT" }], slsLogstores: { QAT: [{ project: "demo-bx-qat", logstore: "app-log", region: null }] } },
    ],
    // Client environments (protocol grpc). `id` is the saved id; the AI sees `environmentId` = grpc:<id> (assign_ids).
    clientEnvs: [
      { protocol: "grpc", id: "env-cp-uat-a", site: "CP", name: "UAT", vars: { URL: "uat.cp.example.test:443", TOKEN: "tok-a-not-real" } },
      { protocol: "grpc", id: "env-cp-uat-b", site: "CP", name: "UAT", vars: { URL: "uat.cp.example.test:443", TOKEN: "tok-b-not-real", X_ENV_TAG: "uat-blue" } },
      { protocol: "grpc", id: "env-cp-qat", site: "CP", name: "QAT", vars: { URL: "qat.cp.example.test:443", TOKEN: "tok-c-not-real" } },
      { protocol: "grpc", id: "env-bx-qat", site: "BX", name: "QAT", vars: { URL: "qat.bx.example.test:443", TOKEN: "tok-d-not-real" } },
      // TOKEN saved empty, and no SLS logstores set for BX · UAT (tests/mcp-tool-surface.test.mjs: trace's edges).
      { protocol: "grpc", id: "env-bx-uat", site: "BX", name: "UAT", vars: { URL: "uat.bx.example.test:443", TOKEN: "" } },
    ],
    // SLS: gateway-log indexes trace_id (not reqid) and has full text; app-log indexes requestId.
    sls: {
      "demo-cp-uat/gateway-log": { full_text: true, fields: ["trace_id", "level", "message", "__tag__:_pod_name_"] },
      "demo-cp-uat/app-log": { full_text: true, fields: ["requestId", "level", "message"] },
      "demo-cp-qat/app-log": { full_text: true, fields: ["requestId", "level", "message"] },
      "demo-bx-qat/app-log": { full_text: true, fields: ["requestId", "level", "message"] },
    },
    logs: [],
    /** Where a call's log lands and how late (seconds), by `${site}/${env}`. */
    ingest: { "CP/UAT": { store: "demo-cp-uat/gateway-log", field: "reqid", delay: 40 }, "CP/QAT": { store: "demo-cp-qat/app-log", field: "requestId", delay: 45 }, "BX/QAT": { store: "demo-bx-qat/app-log", field: "requestId", delay: 3 } },
  };
}

// --- environments: src-tauri/src/ai_bridge/tools/client_env.rs (pick_in, one_of, by_id, assign_ids, redacted) -------

const mask = (key, value) => (key === "TOKEN" ? "[redacted]" : value);
// assign_ids: <protocol>:<saved id> (every saved id here is plain and unique).
const envId = (e) => `${e.protocol}:${e.id}`;

function redacted(e) {
  const variables = Object.entries(e.vars).map(([key, value]) => ({ key, value: mask(key, value) }));
  const defaultHeaderNames = [...(e.vars.X_ENV_TAG ? ["x-env-tag"] : []), ...(e.vars.TOKEN ? ["authorization"] : [])];
  // ClientEnv::redacted carries environmentId first.
  return { environmentId: envId(e), protocol: e.protocol, site: e.site, name: e.name, url: e.vars.URL ?? null, variables, defaultHeaderNames };
}

class Refusal extends Error {
  constructor(code, en, zh = en, details) {
    super(en);
    this.shape = { code, message_en: en, message_zh: zh, retryable: false, ...(details ? { details } : {}) };
  }
}

/** BridgeError::fill_retry (ai_bridge/mod.rs), run by dispatch_traced on every error: each candidate's `set` applied to
 * the call's arguments is its `retry`; one candidate's is also the top-level `retry`. */
function fillRetry(shape, args) {
  if (!shape.details?.candidates) return shape;
  const ready = [];
  for (const c of shape.details.candidates) {
    if (!c.set) continue;
    const retry = { ...args };
    for (const [k, v] of Object.entries(c.set)) if (v === null) delete retry[k]; else retry[k] = v;
    c.retry = retry;
    ready.push(retry);
  }
  if (ready.length === 1) shape.details.retry = ready[0];
  return shape;
}

/** pick_in: by environmentId; else by name (and site). Several of that name on one site at one address with exactly one
 * adding no routing header (x-env-tag): that one, with `picked` (owner rule A, one_of); otherwise AMBIGUOUS_ENVIRONMENT. */
function findEnv(world, protocol, { site, name, id }) {
  const lower = (s) => String(s ?? "").trim().toLowerCase();
  if (id) {
    const e = world.clientEnvs.find((x) => envId(x) === id);
    if (!e) throw new Refusal("INVALID_ARGS", `no environment has environmentId ${id}; list_environments gives each one's`);
    return { env: e };
  }
  const hits = world.clientEnvs.filter((e) => e.protocol === protocol && lower(e.name) === lower(name) && (!site || lower(e.site) === lower(site)));
  if (hits.length === 1) return { env: hits[0] };
  if (hits.length === 0) {
    const known = world.clientEnvs.filter((e) => e.protocol === protocol).map((e) => `${e.site}/${e.name}`);
    throw new Refusal("INVALID_ARGS", `no ${protocol} environment ${site ? `${site}/` : ""}${name}; environments: ${known.join(", ")}`);
  }
  const oneSite = hits.every((e) => lower(e.site) === lower(hits[0].site));
  const oneAddress = hits.every((e) => e.vars.URL === hits[0].vars.URL);
  const plain = hits.filter((e) => !e.vars.X_ENV_TAG);
  const keys = [...new Set(hits.flatMap((e) => Object.keys(e.vars)))].filter((k) => hits.some((e) => e.vars[k] !== hits[0].vars[k]));
  const distinct = (e) => Object.fromEntries(keys.map((k) => [k, e.vars[k] === undefined ? null : mask(k, e.vars[k])]));
  const routing = (e) => (e.vars.X_ENV_TAG ? { "x-env-tag": e.vars.X_ENV_TAG } : {});
  if (oneSite && oneAddress && plain.length === 1) {
    const chosen = plain[0];
    const tags = hits.filter((e) => e.vars.X_ENV_TAG).map((e) => `x-env-tag: ${e.vars.X_ENV_TAG}`);
    const why = `${hits.length} ${protocol} entries are ${chosen.site}/${name.trim()} at ${chosen.vars.URL}; only this one adds no routing header (the others add ${tags.join(", ")}), so Penguin used it (owner rule A). To call another, pass its environmentId from others.`;
    const others = hits.filter((e) => e !== chosen).map((e) => ({ environmentId: envId(e), routingHeaders: routing(e), distinct: distinct(e) }));
    return { env: chosen, picked: { environmentId: envId(chosen), why, distinct: distinct(chosen), others } };
  }
  const candidates = hits.map((e) => ({ environmentId: envId(e), site: e.site, name: e.name, url: e.vars.URL, routingHeaders: routing(e), distinct: distinct(e), set: { environmentId: envId(e) } }));
  const en = oneSite ? `${hits[0].site}/${name.trim()} has ${hits.length} ${protocol} entries and no rule picks one; pass environmentId` : `environment ${name.trim()} is on several sites (${hits.map((e) => e.site).join(", ")}); pass site or environmentId`;
  throw new Refusal("AMBIGUOUS_ENVIRONMENT", en, en, { candidates, fix: "Retry with the environmentId of the entry you mean (each candidate's retry has it)" });
}

// --- SLS: src-tauri/src/ops/sls/insight.rs (find), ops/tools.rs (over_place) -------------------------------------

const SECONDS_BELOW = 100_000_000_000;
const SPAN_MS = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };

/** ops/tools.rs sls_second (grafana/insight.rs time_ms): one SLS time as unix seconds. A number below 1e11 is seconds,
 * a larger one epoch milliseconds, else RFC 3339 with a zone or now / now-3h; anything else is refused. `said` is the
 * conversion the answer's window.note names. */
export function slsSecond(value, nowS) {
  const text = typeof value === "number" ? String(value) : typeof value === "string" ? value.trim() : null;
  if (text === null) throw new Refusal("INVALID_ARGS", "from and to are unix seconds, epoch milliseconds or ISO 8601 with a zone");
  const bad = () => new Refusal("INVALID_ARGS", `${JSON.stringify(text)} is not a time: use unix seconds, epoch milliseconds or ISO 8601 with a zone (e.g. 2026-11-28T21:45:00+08:00)`);
  const iso = /^(\d{4}-\d{2}-\d{2})[Tt ](\d{2}:\d{2}:\d{2}(?:\.\d+)?)([Zz]|[+-]\d{2}:\d{2})$/.exec(text);
  const span = /^now(?:([+-])(\d+)([smhdw]))?$/.exec(text);
  let ms;
  if (/^[+-]?\d+$/.test(text)) ms = Number(text) < SECONDS_BELOW ? Number(text) * 1000 : Number(text);
  else if (iso) ms = Date.parse(`${iso[1]}T${iso[2]}${iso[3].toUpperCase()}`);
  else if (span) ms = nowS * 1000 + (span[1] ? (span[1] === "-" ? -1 : 1) * Number(span[2]) * SPAN_MS[span[3]] : 0);
  if (!Number.isFinite(ms) || ms < 0) throw bad();
  const said = /^[+-]?\d+$/.test(text) ? (Number(text) < SECONDS_BELOW ? null : `${text} read as epoch milliseconds`) : `${text} read as ISO 8601`;
  return { seconds: Math.floor(ms / 1000), said };
}

/** ops/tools.rs run: every sls_* tool's from / to (and sls_compare's baseline / current) made seconds before the tool
 * runs; the answer gets the window read (sls_window) when it has none. Returns the converted copy and the window. */
function slsArgs(a, nowS) {
  const out = { ...a };
  const windows = [];
  for (const key of ["", "baseline", "current"]) {
    const at = key ? (out[key] && typeof out[key] === "object" ? (out[key] = { ...out[key] }) : null) : out;
    if (!at) continue;
    const said = [];
    for (const k of ["from", "to"]) if (at[k] !== undefined) { const t = slsSecond(at[k], nowS); at[k] = t.seconds; if (t.said) said.push(t.said); }
    if (Number.isInteger(at.from) && Number.isInteger(at.to)) windows.push([key, slsWindow(at.from, at.to, said.length ? `${said.join(", ")}: SLS takes unix seconds; the window is what was queried` : null)]);
  }
  const window = windows.length === 1 && windows[0][0] === "" ? windows[0][1] : windows.length ? Object.fromEntries(windows) : null;
  return { args: out, window };
}

/** ops/tools.rs sls_window. */
const slsWindow = (from, to, note) => {
  const [f, t] = [myt(from), myt(to)];
  return { from: iso(from), to: iso(to), from_myt: f, to_myt: t, text: `${f.replace(/ MYT$/, "")} – ${t} (UTC+8)`, note };
};

const ID_FIELDS = ["requestId", "request_id", "traceId", "trace_id", "x-penguin-id", "x_penguin_id", "reqId", "req_id", "spanId", "span_id"];

function placeStores(world, a) {
  if (a.site && a.env) {
    const site = world.sites.find((s) => s.key.toLowerCase() === String(a.site).toLowerCase());
    // sites::sls_place: an unknown site lists the sites, each with the arguments that pick it.
    if (!site) throw new Refusal("NOT_FOUND", `There is no site ${String(a.site).toUpperCase()}. Sites: ${world.sites.map((s) => s.key).join(", ")}`, undefined, { candidates: world.sites.map((s) => ({ site: s.key, set: { site: s.key } })), fix: "Retry with one of these sites (each candidate's retry has it), or ask the owner which site is meant" });
    const stores = site?.slsLogstores?.[String(a.env).toUpperCase()];
    if (!stores?.length) throw new Refusal("NOT_FOUND", `no SLS logstores set for ${a.site} · ${a.env}`);
    return { place: `${site.key} · ${String(a.env).toUpperCase()}`, stores: stores.slice(0, 3) };
  }
  if (!a.logstore) throw new Refusal("INVALID_ARGS", "pass site and env, or logstore");
  return { place: null, stores: [{ project: a.project ?? "demo-cp-uat", logstore: a.logstore, region: null }] };
}

function visibleLogs(world, key, from, to) {
  return world.logs.filter((l) => l.store === key && l.ingestAt <= world.now && l.time >= from && l.time <= to);
}

function logView(l, key) {
  return { time: l.time, packId: `pk-${l.n}`, packMeta: `0|pm-${l.n}|1|0`, fields: l.fields, openInPenguin: `penguin://open/sls?store=${encodeURIComponent(key)}&log=pk-${l.n}` };
}

function findOne(world, store, a) {
  const key = `${store.project}/${store.logstore}`;
  const idx = world.sls[key];
  const searched = (a.fields?.length ? a.fields : idx.fields.filter((f) => ID_FIELDS.some((n) => n.toLowerCase() === f.toLowerCase())));
  const phrase = `"${a.id}"`;
  const inText = (l) => Object.values(l.fields).some((v) => String(v).includes(a.id));
  let match;
  let query;
  if (searched.length) {
    query = searched.map((f) => `${f}: ${phrase}`).join(" or ");
    match = (l) => searched.some((f) => l.fields[f] === a.id);
  } else if (idx.full_text) {
    query = phrase;
    match = inText;
  } else {
    throw new Refusal("INVALID_ARGS", "this logstore indexes none of the id fields and has no full-text index");
  }
  const visible = visibleLogs(world, key, a.from, a.to);
  let logs = visible.filter(match).map((l) => logView(l, key));
  const out = { id: a.id, query, searched_fields: searched, full_text: searched.length === 0, hint: "pass a log's packId / packMeta to sls_context for what was logged around it" };
  // insight.rs find: the id fields it chose found nothing and full text is on → the quoted id in full text, same window.
  if (!a.fields?.length && searched.length && !logs.length && idx.full_text) {
    logs = visible.filter(inText).map((l) => logView(l, key));
    Object.assign(out, { field_query: query, query: phrase, full_text: true, fallback: "full_text", fallback_note: `${searched.join(", ")} found nothing, so the id was searched in full text` });
  }
  return { ...out, logs, complete: true, more: false, ...bestHit([logs], searchLink(store, out.query, a)) };
}

/** open_link.rs log_links: a search's own link (the logstore, its query and window; over a place, with site and env). */
function searchLink(store, query, a, place) {
  const q = new URLSearchParams({ project: store.project, logstore: store.logstore, query, from: String(a.from), to: String(a.to), ...(place ? { site: place[0], env: place[1] } : {}) });
  return `penguin://open/sls?${q}`;
}

/** open_link.rs best_hit_link: sls_find's newest log over every logstore read is its top-level openInPenguin; nothing
 * found (Phase 2), the search itself: over a place the first logstore read without an error. */
function bestHit(lists, search) {
  const best = lists.flat().sort((x, y) => y.time - x.time)[0];
  return best ? { openInPenguin: best.openInPenguin } : search ? { openInPenguin: search } : {};
}

function overPlace(place, stores, each, a) {
  const at = place.split(" · ");
  const items = stores.map((s) => {
    try {
      const result = each(s);
      return { project: s.project, logstore: s.logstore, region: s.region, result, openInPenguin: searchLink(s, result.query, a, at) };
    } catch (e) {
      return { project: s.project, logstore: s.logstore, region: s.region, error: e.shape };
    }
  });
  const found = items.some((i) => i.result?.logs?.length || i.result?.total > 0);
  // The best hit over every logstore on top (open_link.rs best_hit_link); none when nothing was found.
  return { site: at[0], env: at[1], place, outcome: found ? "found" : "none", message: found ? "found" : "read in full, nothing matched", failed: [], complete: true, incomplete: [], logstores: items, skipped: [], ...bestHit(items.map((i) => i.result?.logs ?? []), items.find((i) => !i.error)?.openInPenguin) };
}

function slsLogs(world, a) {
  const { stores } = placeStores(world, a);
  const store = stores[0];
  const key = `${store.project}/${store.logstore}`;
  const q = String(a.query ?? "*").trim();
  const phrase = /^"(.+)"$/.exec(q)?.[1];
  const field = /^([\w:.-]+):\s*"?([^"]+)"?$/.exec(q);
  const match = phrase ? (l) => Object.values(l.fields).some((v) => String(v).includes(phrase)) : field ? (l) => String(l.fields[field[1]] ?? "") === field[2] : () => true;
  const logs = visibleLogs(world, key, a.from, a.to).filter(match).map((l) => logView(l, key));
  return { project: store.project, logstore: store.logstore, query: q, logs, count: logs.length, complete: true };
}

// --- the bridge answers ------------------------------------------------------------------------------------------

const pod = "demo-orders-7c9d8f6b5-x2k4p";
/** The build #241 made (t0 - 3300), its tag dated as its build (MYT), so the story agrees with itself on any day. */
const BUILT = -3300;
const tagAt = (s) => myt(s).slice(0, 16).replace(/-/g, "").replace(" ", "-").replace(":", "");
const image = (w) => `registry.example.invalid/uat/demo-orders:release-${tagAt(w.t0 + BUILT)}`;
const MANIFEST = JSON.parse(readFileSync(new URL("../../src/bridge-manifest.json", import.meta.url), "utf8"));

// --- composite tools: src-tauri/src/ops/composite.rs (pod_triage, env_changes), merged from phase2-composite.mjs ----
// Same keys as composite.rs, invented values; ONE call each where today's paths took 4–5.

const triageImageOf = (w) => `registry.example.invalid/uat/demo-orders:release-x__${tagAt(w.t0 + BUILT)}-30`;
const iso = (s) => new Date(s * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
const myt = (s) => `${new Date((s + 8 * 3600) * 1000).toISOString().slice(0, 19).replace("T", " ")} MYT`;
const argo = (site, env, app, extra = "") => `penguin://open/argocd?site=${site}&env=${env}${app ? `&app=${app}` : ""}${extra}`;

/** composite.rs pod_triage: verdict, ranked evidence, parts (each ok | error | skipped), links, nextTools. */
function podTriage(world, a) {
  const T0 = world.t0;
  const triageImage = triageImageOf(world);
  const app = a.app ?? "demo-orders";
  const target = a.pod ?? pod;
  const from = world.now - 3600;
  const query = `__tag__:_pod_name_: "${target}"`;
  const slsLink = `penguin://open/sls?project=demo-cp-uat&logstore=gateway-log&query=${encodeURIComponent(query)}&from=${from}&to=${world.now}&site=${a.site}&env=${a.env}`;
  const link = argo(a.site, a.env, app, `&pod=${target}`);
  return {
    site: a.site, env: a.env, app, pod: target, namespace: "demo", workload: "demo-orders",
    verdict: { level: "problem", zh: "容器 app 因内存不足被杀（OOMKilled），已重启 7 次；日志：java.lang.OutOfMemoryError: Java heap space", en: "container app was killed for running out of memory (OOMKilled), 7 restarts; log: java.lang.OutOfMemoryError: Java heap space" },
    evidence: [
      { rank: 1, source: "argocd_pod", at: iso(T0 + 2399), link, zh: "容器 app 上次以 OOMKilled 结束（退出码 137），重启 7 次", en: "container app last ended OOMKilled (exit code 137), 7 restarts" },
      { rank: 2, source: "argocd_pod", at: iso(T0 + 2400), link, zh: "容器 app 现在 waiting：CrashLoopBackOff", en: "container app is waiting now: CrashLoopBackOff" },
      { rank: 3, source: "argocd_events", at: iso(T0 + 2400), zh: "事件 BackOff（7 次）：Back-off restarting failed container app", en: "event BackOff (7×): Back-off restarting failed container app" },
      { rank: 4, source: "argocd_logs", at: iso(T0 + 2398), zh: "日志：java.lang.OutOfMemoryError: Java heap space", en: "log: java.lang.OutOfMemoryError: Java heap space" },
      { rank: 5, source: "sls_error_summary", link: slsLink, zh: "SLS 这一小时：21 条错误日志，最多的：profile lookup failed", en: "SLS the last hour: 21 error logs, most: profile lookup failed" },
      { rank: 6, source: "image", at: iso(T0 + BUILT), zh: `镜像 ${triageImage} 来自分支 release-x，打包于 ${myt(T0 + BUILT)}`, en: `image ${triageImage} from branch release-x, built ${myt(T0 + BUILT)}` },
    ],
    parts: {
      argocd_app: { status: "ok", app, health: "Degraded", sync: "Synced" },
      argocd_pod: { status: "ok", phase: "Running", state: "CrashLoopBackOff", containers: [{ name: "app", image: triageImage, ready: false, restarts: 7, state: "waiting", reason: "CrashLoopBackOff", last: { reason: "OOMKilled", exitCode: 137, finishedAt: iso(T0 + 2399) } }] },
      events: { status: "ok", items: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container app", count: 7, last: iso(T0 + 2400) }], total: 3 },
      logs: { status: "ok", read: 2, errors: [{ time: iso(T0 + 2398), text: "java.lang.OutOfMemoryError: Java heap space" }], last: [{ time: iso(T0 + 1200), text: "starting demo-orders" }, { time: iso(T0 + 2398), text: "java.lang.OutOfMemoryError: Java heap space" }] },
      sls: { status: "ok", state: "ok", query, field: "__tag__:_pod_name_", hits: 40, from, to: world.now, link: slsLink, errors: 21, topPatterns: [{ pattern: "profile lookup failed", count: 21 }], complete: true },
      image: { status: "ok", images: [{ image: triageImage, branch: "release-x", builtAt: iso(T0 + BUILT), builtMyt: myt(T0 + BUILT) }] },
    },
    otherPods: [],
    openInPenguin: link,
    links: { argocd: link, sls: slsLink, argocdWeb: null },
    nextTools: [
      { tool: "argocd_logs", args: { site: a.site, env: a.env, app, pod: target, namespace: "demo", tail_lines: 2000 }, why: "more of the pod's log (pass olderCursor as before for older lines)" },
      { tool: "sls_logs", args: { site: a.site, env: a.env, query, from, to: world.now, reverse: true }, why: "the pod's own SLS logs in the window" },
      { tool: "jenkins_image_origin", args: { site: a.site, env: a.env, images: [triageImage] }, why: "the Jenkins build and commit that made the image" },
    ],
  };
}

/** composite.rs env_changes: one timeline newest first, apps changed with their diff, parts, verdict. */
function envChanges(world, a) {
  const T0 = world.t0;
  const since = world.now - 86400;
  const sync = T0 - 3000;
  const build = T0 + BUILT;
  const built = `demo-orders:release-x__${tagAt(build)}-30`;
  return {
    site: a.site, env: a.env, window: { from: iso(since), to: iso(world.now), fromMyt: myt(since), toMyt: myt(world.now) },
    verdict: { zh: `${a.site} · ${a.env} 在 ${myt(since)} 至 ${myt(world.now)} 有 1 个应用变更：1 次同步（0 次疑似回滚），对上 1 个 Jenkins 构建；最近一次：demo-orders ${myt(sync)}`, en: `1 apps changed in ${a.site} · ${a.env}: 1 syncs (0 look like rollbacks), 1 Jenkins builds matched; newest: demo-orders at ${myt(sync)}` },
    timeline: [
      { at: iso(sync), atMyt: myt(sync), kind: "argo_sync", app: "demo-orders", who: null, revision: "abc1234abc1234", previousRevision: "9f8e7d69f8e7d6", historyId: 12,
        what: { zh: "demo-orders 同步到 abc1234，之前 9f8e7d6（uat/orders）", en: "demo-orders synced to abc1234, before 9f8e7d6 (uat/orders)" }, links: { penguin: argo(a.site, a.env, "demo-orders"), commit: null, compare: null } },
      { at: iso(build), atMyt: myt(build), kind: "jenkins_build", app: "demo-orders", apps: ["demo-orders"], who: "someone", job: "DEMO/orders-deploy", number: 241, result: "SUCCESS", image: built, inWindow: true,
        what: { zh: `Jenkins DEMO/orders-deploy #241（SUCCESS）打包 ${built}，代码 demo/orders@abc1234，someone 触发`, en: `Jenkins DEMO/orders-deploy #241 (SUCCESS) built ${built}, code demo/orders@abc1234, started by someone` },
        links: { jenkins: "https://jenkins.example.test/job/DEMO/job/orders-deploy/241/", penguin: "penguin://open/jenkins?job=DEMO%2Forders-deploy&build=241", commit: null, compare: null } },
    ],
    truncated: false,
    whoNote: { zh: "Argo CD 的同步历史不记录是谁同步的；构建由谁触发见 Jenkins 条目", en: "Argo CD's history does not record who synced; who started a build is on its Jenkins item" },
    apps: [{ app: "demo-orders", changes: 1, lastChangeAt: iso(sync), rollback: false, health: "Degraded", sync: "OutOfSync", diff: { outOfSync: 1, resources: ["Rollout/demo-orders"], truncated: false }, link: argo(a.site, a.env, "demo-orders") }],
    parts: {
      argocd_list_apps: { status: "ok", apps: 2, notRead: [] },
      argocd_history: { status: "ok", read: 2, failed: [] },
      argocd_app: { status: "ok", read: 1, failed: [], notRead: [] },
      jenkins: { status: "ok", images: 1, imagesSkipped: 0, matched: 1, unmatched: [], failed: [], whoFailed: [] },
    },
    openInPenguin: argo(a.site, a.env),
    nextTools: [
      { tool: "argocd_diff", args: { site: a.site, env: a.env, app: "demo-orders" }, why: "the out-of-sync resources' live vs target" },
      { tool: "jenkins_console", args: { job: "DEMO/orders-deploy", build: 241 }, why: "the newest matched build's console" },
    ],
  };
}

/** One tool's data (throws Refusal for a typed error). `meta` extras go in `extra`. */
function answerTool(world, tool, a, extra) {
  if (!tool.startsWith("sls_")) return answerOne(world, tool, a, extra);
  const { args, window } = slsArgs(a, world.now);
  const data = answerOne(world, tool, args, extra);
  return window && data && typeof data === "object" && !("window" in data) ? { ...data, window } : data;
}

function answerOne(world, tool, a, extra) {
  const at = (offset) => iso(world.t0 + offset); // a story event, told from world.t0
  switch (tool) {
    case "sites_list":
      return { items: world.sites.map((s) => ({ key: s.key, environments: s.environments, slsLogstores: s.slsLogstores })) };
    case "list_environments": {
      const items = world.clientEnvs.filter((e) => (!a.protocol || e.protocol === a.protocol) && (!a.site || e.site.toLowerCase() === String(a.site).toLowerCase())).map(redacted);
      return { items, total: items.length };
    }
    case "resolve_environment": {
      const { env, picked } = findEnv(world, a.protocol, { site: a.site, name: a.environmentName, id: a.environmentId });
      return { ...redacted(env), ...(picked ? { picked } : {}) };
    }
    case "client_call": {
      // The app finds the environment (find_env: environmentId wins), adds its headers, runs the sidecar. An input with
      // no url is call_method's one round trip: the app resolves the environment (as resolve_environment), sends to
      // its own address and answers which entry it used (client_env.rs call).
      const found = a.environmentName || a.environmentId ? findEnv(world, a.protocol, { site: a.site, name: a.environmentName, id: a.environmentId }) : undefined;
      const env = found?.env;
      const input = JSON.parse(a.input ?? "{}");
      const oneTrip = env && !input.url;
      if (oneTrip && !env.vars.URL) throw new Refusal("NOT_FOUND", `Environment ${env.name} has no URL variable`);
      // buildGrpcNativeScript (packages/core/src/grpc-native-client.ts) sends metadata as { name: value }.
      const meta = Object.fromEntries(Object.entries(input.metadata ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      // refuse_empty_headers: a header the environment declares but leaves empty, not given with a value.
      const empty = a.refuseEmptyHeaders && env ? [["TOKEN", "authorization"], ["X_ENV_TAG", "x-env-tag"]].filter(([v, h]) => v in env.vars && !String(env.vars[v]).trim() && !String(meta[h] ?? "").trim()) : [];
      if (empty.length) {
        const candidates = empty.map(([v, header]) => ({ header, why: `the environment ${env.site}/${env.name} has ${v} but it is empty` }));
        const list = candidates.map((c) => `${c.header} (${c.why})`).join("; ");
        throw new Refusal("EMPTY_HEADER", `Nothing was sent: these request headers would be empty: ${list}`, `没有发送：这些请求头是空的：${list}`, { candidates, fix: "Fill the variable in Penguin › Client environments (the owner does it), or pass the header with a value in headers. call_method without trace sends as it is." });
      }
      const environment = oneTrip ? { environment: { ...redacted(env), ...(found.picked ? { picked: found.picked } : {}) } } : {};
      const id = meta["x-penguin-id"];
      if (!env) return { code: 0, stdout: JSON.stringify({ statusCode: 16, error: "UNAUTHENTICATED: no token", body: {} }), stderr: "" };
      const where = world.ingest[`${env.site}/${env.name}`];
      // Stamped by the real clock: call_method's trace window comes from the MCP's own clock. Ingestion stays virtual.
      if (id && where) world.logs.push({ n: world.logs.length + 1, store: where.store, time: Math.floor(Date.now() / 1000), ingestAt: world.now + where.delay, fields: { level: "ERROR", message: "profile lookup failed", [where.field]: id, ...(where.field === "reqid" ? { trace_id: "tr-0000000001" } : {}) } });
      extra.openInPenguin = `penguin://open/client?call=00000000-0000-4000-8000-${String(++world.callSeq).padStart(12, "0")}`;
      // HTTP/gRPC OK, business failure in the body (plan §回答: should count as failed).
      return { code: 0, stdout: JSON.stringify({ statusCode: 0, body: { status: "STATUS_INTERNAL_ERROR", message: "profile service unavailable" }, headers: { "content-type": "application/grpc" } }), stderr: "", ...environment };
    }
    case "client_call_record":
      return { recorded: true };
    case "sls_find": {
      const { place, stores } = placeStores(world, a);
      return place ? overPlace(place, stores, (s) => findOne(world, s, a), a) : findOne(world, stores[0], a);
    }
    case "sls_logs":
      return slsLogs(world, a);
    case "sls_index": {
      const idx = world.sls[`${a.project}/${a.logstore}`];
      if (!idx) throw new Refusal("NOT_FOUND", `no logstore ${a.project}/${a.logstore}`);
      return { full_text: idx.full_text, fields: idx.fields.map((name) => ({ name, type: "text" })) };
    }
    case "sls_error_summary":
      return { site: a.site, env: a.env, outcome: "found", logstores: [{ project: "demo-cp-uat", logstore: "app-log", result: { total: 34, top: [{ pattern: "profile lookup failed", count: 21 }, { pattern: "timeout calling wallet", count: 13 }], coverage: { complete: true } } }] };
    case "penguin_open":
      return { opened: true, module: a.module };
    case "jenkins_list_jobs":
      return { jobs: [{ name: "DEMO/orders-deploy", url: "https://jenkins.example.test/job/DEMO/job/orders-deploy/" }, { name: "DEMO/wallet-deploy", url: "https://jenkins.example.test/job/DEMO/job/wallet-deploy/" }] };
    case "jenkins_builds": {
      // ops/jenkins/mod.rs builds — Active Choices are read from the build page only with page_choices; without it the
      // parameter is control unknown with no choices or default, its choicesNote says to add page_choices
      // (mark_unknown_choices), and ops/tools.rs jenkins_builds adds needsPageChoices with the ready retry.
      const services = a.page_choices
        ? { name: "Services", control: "checklist", multiple: true, choices: ["demo-orders", "demo-wallet", "demo-profile"], default: "demo-orders" }
        : { name: "Services", control: "unknown", multiple: null, choices: [], default: null, choicesNote: "选项未知：没有读构建页；加 page_choices: true 再读一次就有选项和默认值" };
      return {
        ...(a.page_choices ? {} : { needsPageChoices: { candidates: ["Services"], fix: "These Active Choices parameters have no choices or default until the build page is read: call jenkins_builds again with page_choices: true (retry).", retry: { ...a, page_choices: true } } }),
        job: a.job,
        parameters: [{ name: "ENV", control: "select", choices: ["QAT", "UAT"], default: "QAT" }, services, { name: "BRANCH", control: "text", default: "main" }],
        lastParameters: { ENV: "UAT", Services: "demo-orders", BRANCH: "main" },
        builds: [{ number: 241, result: "SUCCESS", by: "someone", at: at(BUILT) }, { number: 240, result: "FAILURE", by: "someone", at: at(-54000) }],
        ...(a.deploy_of ? { deploys: a.deploy_of.map((n) => ({ build: n, images: [image(world)], services: ["demo-orders"], steps: [{ name: "服务清单更新", ok: true }] })) } : {}),
      };
    }
    case "argocd_list_apps":
      return { items: [{ app: "demo-orders", health: "Degraded", sync: "Synced" }, { app: "demo-wallet", health: "Healthy", sync: "Synced" }] };
    case "argocd_app":
      return { app: a.app, health: "Degraded", sync: "Synced", tree: [{ kind: "Rollout", name: "demo-orders" }, { kind: "Pod", name: pod, namespace: "demo", health: "Degraded", restarts: 7 }] };
    case "argocd_pod":
      return { pod: a.pod, phase: "Running", startedAt: at(1200), containers: [{ name: "app", image: image(world), restartCount: 7, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: at(2399) } } }] };
    case "argocd_events":
      return { events: [{ type: "Warning", reason: "BackOff", message: "Back-off restarting failed container app", count: 7 }] };
    case "argocd_logs":
      return { lines: ["starting demo-orders", "java.lang.OutOfMemoryError: Java heap space"], keptFrom: at(1200), keptTo: at(2398) };
    case "argocd_history":
      return { history: [{ id: 12, revision: "abc1234", deployedAt: at(-3000) }, { id: 11, revision: "9f8e7d6", deployedAt: at(-2 * 86400) }] };
    case "argocd_diff":
      return { app: a.app, resources: [{ kind: "Rollout", name: "demo-orders", diff: `- image: ...:release-${tagAt(world.t0 - 2 * 86400)}\n+ image: ...:release-${tagAt(world.t0 + BUILT)}` }] };
    case "jenkins_image_origin":
      return { items: (a.images ?? []).map((i) => ({ image: i, job: "DEMO/orders-deploy", build: 241, gitRepo: "https://git.example.test/demo/orders", commit: "abc1234" })) };
    case "grafana_alerts":
      return { firing: [{ name: "demo-orders 5xx > 2%", since: at(2400), labels: { site: "CP", env: "UAT" } }] };
    case "grafana_alert_summary":
      // ops/grafana/insight.rs alert_summary: firing alerts folded by rule.
      return { firing_instances: 1, by_severity: { critical: 1 }, groups_total: 1, new_groups: 1,
        groups: [{ name: "demo-orders 5xx > 2%", folder: "demo", severity: "critical", severity_raw: "critical", instances: 1, new: true, since: at(2400), latest_start: at(2400), kind: "incident", summary: "demo-orders 5xx above 2% for 5m", error: null, sentence: "demo-orders 5xx > 2% (critical) is firing, 1 instance, new." }],
        silenced: [], silenced_total: 0, next_cursor: null, truncated: false };
    case "ai_permissions_read":
      return { items: [{ capability: "sls.read", decision: "allow" }, { capability: "client.call", decision: "allow" }] };
    case "ops_pod_triage":
      return podTriage(world, a);
    case "ops_env_changes":
      return envChanges(world, a);
    case "penguin_tools": {
      // catalog.rs index: modules in registration order, filtered by module (exact) and query (all words), each tool
      // an entry with its name and one-line summary (the rest of the entry is left out here).
      const words = String(a.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      const modules = new Map();
      for (const t of MANIFEST.tools.filter((t) => t.mcpName === t.name)) {
        const module = t.capability.split(".")[0];
        if ((a.module && a.module !== module) || !words.every((w) => `${t.name} ${t.description} ${module}`.toLowerCase().includes(w))) continue;
        modules.set(module, [...(modules.get(module) ?? []), { name: t.name, summary: t.description.split(". ")[0], access: t.access, tier: t.tier }]);
      }
      return { note: "Permissions: …", modules: [...modules].map(([module, tools]) => ({ module, entryTools: tools.filter((t) => t.tier <= 1).map((t) => t.name), tools })) };
    }
    default:
      return {};
  }
}

/** Starts the fake app on `dir`/bridge.sock. `seen` records every message (the bridge round-trips per tool call). */
export function startFakeApp(dir, world = makeWorld()) {
  const seen = [];
  const reply = (socket, msg, body) => socket.write(`${JSON.stringify({ id: msg.id, ...body })}\n`);
  const server = createServer((socket) => {
    let buffer = "";
    let authed = false;
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
        const msg = JSON.parse(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
        seen.push(msg);
        if (!authed) {
          authed = msg.t === "hello" && msg.token === TOKEN;
          socket.write(`${JSON.stringify(authed ? { t: "hello_ok", protocol: 1, app: "bench" } : { t: "result", ok: false, error: { code: "UNAUTHORIZED", message_zh: "x", message_en: "x", retryable: false } })}\n`);
          continue;
        }
        if (msg.t === "echo") {
          reply(socket, msg, { t: "result", ok: true, data: msg.data });
        } else if (msg.t === "read") {
          reply(socket, msg, { t: "result", ok: true, data: { items: ["java.lang.OutOfMemoryError: Java heap space", "Killed"], next: 2, done: true } });
        } else if (msg.t === "call") {
          const extra = {};
          try {
            const data = answerTool(world, msg.tool, msg.args ?? {}, extra);
            const bytes = Buffer.byteLength(JSON.stringify(data));
            reply(socket, msg, { t: "result", ok: true, data, meta: { tool: msg.tool, truncated: false, bytes, requestId: `rq-${seen.length}`, ...extra } });
          } catch (e) {
            if (!(e instanceof Refusal)) throw e;
            reply(socket, msg, { t: "result", ok: false, error: fillRetry(e.shape, msg.args ?? {}) });
          }
        }
      }
    });
  });
  writeFileSync(join(dir, "bridge.token"), TOKEN, { mode: 0o600 });
  chmodSync(join(dir, "bridge.token"), 0o600);
  return new Promise((resolve) => server.listen(join(dir, "bridge.sock"), () => resolve({ server, seen, world })));
}
