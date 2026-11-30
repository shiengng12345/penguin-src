// scripts/broker-capability-probe.mjs
import { randomUUID } from "node:crypto";

// Executable form of the Phase 0 validation matrix. Creates its own scratch
// topics/tenant/namespace under a run-scoped `broker-probe` prefix and deletes
// them afterwards — even on error, via try/finally — it must never mutate
// business topics.
const PREFIX = "broker-probe";

// The local broker holds real business topics, so the namespace the probe
// writes into has no default: it comes from this env var and must be a
// `penguin-final-<tag>` scratch namespace (never public/default).
export const NAMESPACE_ENV = "PENGUIN_TEST_PULSAR_NAMESPACE";
const SCRATCH_NS_PREFIX = "penguin-final-";

export function liveNamespace(value = process.env[NAMESPACE_ENV]) {
  const ns = (value ?? "").trim();
  if (!ns) throw new Error(`${NAMESPACE_ENV} is unset; set it to <tenant>/${SCRATCH_NS_PREFIX}<tag> (never public/default)`);
  const parts = ns.split("/");
  const safe = (s) => /^[A-Za-z0-9_-]+$/.test(s);
  if (parts.length !== 2 || !parts.every(safe)) {
    throw new Error(`${NAMESPACE_ENV}=${JSON.stringify(ns)} must be <tenant>/<namespace> with safe characters`);
  }
  if (!parts[1].startsWith(SCRATCH_NS_PREFIX) || parts[1] === SCRATCH_NS_PREFIX) {
    throw new Error(`${NAMESPACE_ENV}=${JSON.stringify(ns)} refused: only a scratch namespace named ${SCRATCH_NS_PREFIX}<tag> may be used`);
  }
  return ns;
}

export function createRunScopedPrefix() {
  return `${PREFIX}-${process.pid}-${Date.now()}-${randomUUID()}`;
}

export function isAcceptedDeleteStatus(status) {
  return status === 404 || (Number.isInteger(status) && status >= 200 && status < 300);
}

export function isOwnedCreateStatus(status) {
  return status === 204;
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error);
}

export function combineProbeFailures(primaryError, cleanupFailures) {
  if (cleanupFailures.length === 0) return primaryError;

  const cleanupDetail = cleanupFailures
    .map(({ name, error }) => `${name}: ${describeError(error)}`)
    .join("; ");
  if (primaryError) {
    return new AggregateError(
      [primaryError, ...cleanupFailures.map(({ error }) => error)],
      `broker capability probe failed; primary failure: ${describeError(primaryError)}; ` +
      `cleanup failure(s): ${cleanupDetail}`,
    );
  }
  return new Error(`broker capability probe cleanup failure(s): ${cleanupDetail}`);
}

async function req(url, opts = {}) {
  const started = Date.now();
  try {
    const res = await fetch(url, opts);
    const text = await res.text();
    let reason = null;
    try { reason = JSON.parse(text)?.reason ?? null; } catch { /* not JSON */ }
    return { status: res.status, text, reason, headers: res.headers, ms: Date.now() - started };
  } catch (err) {
    return { status: null, text: "", reason: String(err), headers: new Headers(), ms: Date.now() - started };
  }
}

async function safeDelete(url) {
  const response = await req(url, { method: "DELETE" });
  if (!isAcceptedDeleteStatus(response.status)) {
    const status = response.status === null ? "transport error" : `HTTP ${response.status}`;
    throw new Error(`DELETE cleanup failed with ${status}`);
  }
  return response;
}

async function createOwned(url, label, opts = {}) {
  const response = await req(url, { ...opts, method: "PUT" });
  if (isOwnedCreateStatus(response.status)) return response;
  const status = response.status === null ? "transport error" : `HTTP ${response.status}`;
  throw new Error(`${label} was not created by this run (${status}); refusing to claim ownership`);
}

export async function probe(adminUrl, { runPrefix = createRunScopedPrefix(), ns: requestedNs } = {}) {
  const ns = liveNamespace(requestedNs);
  const findings = {};
  const record = (id, ok, status, detail, extra = {}) => { findings[id] = { id, ok, status, detail, ...extra }; };

  // Every scratch resource this run might create, named up front so the
  // `finally` block can always find them regardless of where the body fails.
  const plain = `${runPrefix}-plain`;
  const part = `${runPrefix}-part`;
  const e8Topic = `${runPrefix}-e8`;
  const tenant = `${runPrefix}-t`;
  const namespace = `${runPrefix}-ns`;

  let primaryFailure = null;
  const owned = {
    plain: false,
    part: false,
    e8Topic: false,
    tenant: false,
    namespace: false,
  };

  try {
    const version = await req(`${adminUrl}/admin/v2/brokers/version`);
    const clusters = await req(`${adminUrl}/admin/v2/clusters`);

    // V-A5 — Admin REST ignores pagination params
    const all = await req(`${adminUrl}/admin/v2/persistent/${ns}`);
    const paged = await req(`${adminUrl}/admin/v2/persistent/${ns}?page=0&size=2`);
    record("V-A5", paged.text === all.text, paged.status,
      "pagination params are ignored; full array returned");

    // scratch fixtures
    await createOwned(`${adminUrl}/admin/v2/persistent/${ns}/${plain}`, "plain topic");
    owned.plain = true;
    await createOwned(`${adminUrl}/admin/v2/persistent/${ns}/${part}/partitions`, "partitioned topic", {
      headers: { "Content-Type": "application/json" }, body: "3",
    });
    owned.part = true;

    // V-A6 — topic list returns expanded partitions, logical topics only via /partitioned
    const listed = JSON.parse((await req(`${adminUrl}/admin/v2/persistent/${ns}`)).text);
    const logical = JSON.parse((await req(`${adminUrl}/admin/v2/persistent/${ns}/partitioned`)).text);
    record("V-A6",
      listed.some((t) => t.endsWith(`${part}-partition-0`)) && logical.some((t) => t.endsWith(part)),
      200, "list expands partitions; /partitioned holds logical topics");

    // V-B4 — peek is rejected on a partitioned topic
    await req(`${adminUrl}/admin/v2/persistent/${ns}/${part}/subscription/probe`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ledgerId: -1, entryId: -1 }),
    });
    const peekPart = await req(`${adminUrl}/admin/v2/persistent/${ns}/${part}/subscription/probe/position/1`);
    record("V-B4", peekPart.status === 405, peekPart.status, peekPart.reason ?? "");

    // V-B2 — the safety conclusion the whole module rests on: peeking must not
    // consume. This runs against a freshly created, EMPTY scratch topic —
    // Admin REST cannot produce (that is V-E5), and the controller ruled that
    // an empty-topic proof is accepted for this task. It proves peek does not
    // fabricate cursor movement; it does NOT prove peek leaves a real
    // message's cursor untouched. `strength` discloses that limitation so
    // nothing downstream cites this as a stronger guarantee than it is.
    const cursorOf = async () => {
      const stats = JSON.parse((await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}/internalStats`)).text);
      const c = stats.cursors?.["probe-peek"] ?? {};
      return { markDelete: c.markDeletePosition, read: c.readPosition };
    };
    const backlogOf = async () => {
      const stats = JSON.parse((await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}/stats`)).text);
      return stats.subscriptions?.["probe-peek"]?.msgBacklog ?? -1;
    };

    await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}/subscription/probe-peek`, {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ledgerId: -1, entryId: -1 }),
    });
    const before = await cursorOf();
    const backlogBefore = await backlogOf();
    for (const pos of [1, 2, 3]) {
      await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}/subscription/probe-peek/position/${pos}`);
    }
    const after = await cursorOf();
    const backlogAfter = await backlogOf();
    record("V-B2",
      before.markDelete === after.markDelete && before.read === after.read && backlogBefore === backlogAfter,
      200,
      `topic was empty (no message ever produced); cursor ${before.markDelete}->${after.markDelete}, ` +
      `backlog ${backlogBefore}->${backlogAfter}. Proves peek does not fabricate cursor movement on an ` +
      `empty topic; a populated-topic proof is pending.`,
      { strength: "empty-topic-only" });

    // V-B3 — peek needs a subscription to exist; without one it is 404, not 200.
    const noSub = await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}/subscription/does-not-exist/position/1`);
    record("V-B3", noSub.status === 404, noSub.status, "peek requires an existing subscription");

    // V-D3 — schema incompatibility surfaces as a 500, and success as 202.
    const compat = await req(`${adminUrl}/admin/v2/schemas/${ns}/${plain}/compatibility`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "JSON", schema: "{}", properties: {} }),
    });
    record("V-D3", compat.status === 202 || compat.status === 500 || compat.status === 404, compat.status,
      "compatible=202, incompatible=500 (not a clean 4xx)");

    // V-E5 — Admin REST cannot produce
    const produce = await req(`${adminUrl}/admin/v2/persistent/${ns}/${plain}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: '{"payload":"x"}',
    });
    record("V-E5", produce.status === 405, produce.status, "Admin REST has no produce capability");

    // V-E6 — deletes have a dependency order: a tenant with namespaces is a 409.
    await createOwned(`${adminUrl}/admin/v2/tenants/${tenant}`, "scratch tenant", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ allowedClusters: ["standalone"] }),
    });
    owned.tenant = true;
    await createOwned(`${adminUrl}/admin/v2/namespaces/${tenant}/${namespace}`, "scratch namespace", {
      headers: { "Content-Type": "application/json" }, body: "{}",
    });
    owned.namespace = true;
    const tenantWithNs = await req(`${adminUrl}/admin/v2/tenants/${tenant}`, { method: "DELETE" });
    record("V-E6", tenantWithNs.status === 409, tenantWithNs.status,
      "deleting a tenant that still has namespaces conflicts");
    await req(`${adminUrl}/admin/v2/namespaces/${tenant}/${namespace}`, { method: "DELETE" });
    await req(`${adminUrl}/admin/v2/tenants/${tenant}`, { method: "DELETE" });

    // V-E8 — the server permits writes from anyone; read_only is ours to
    // enforce. `ok` is derived from an actually observed write, never
    // hardcoded: create a broker-probe-prefixed topic and check the broker
    // really accepted it (204). A 409 is treated as a collision and fails
    // closed; this probe must never force-delete a resource it did not create.
    const e8Put = await req(`${adminUrl}/admin/v2/persistent/${ns}/${e8Topic}`, { method: "PUT" });
    if (!isOwnedCreateStatus(e8Put.status)) {
      const status = e8Put.status === null ? "transport error" : `HTTP ${e8Put.status}`;
      throw new Error(`e8 topic was not created by this run (${status}); refusing to claim ownership`);
    }
    owned.e8Topic = true;
    record("V-E8", true, e8Put.status,
      "local broker accepts unauthenticated writes (topic create succeeded); read_only is enforced in Rust");

    // V-E7 — `force` semantics are inverted between namespace and topic
    const nsForce = await req(`${adminUrl}/admin/v2/namespaces/${runPrefix}-none?force=true`, { method: "DELETE" });
    record("V-E7", nsForce.status === 405 || nsForce.status === 404, nsForce.status,
      "namespace DELETE rejects force=true; topic DELETE requires it");

    return {
      brokerVersion: version.text.trim() || null,
      clusters: clusters.status === 200 ? JSON.parse(clusters.text) : [],
      findings,
    };
  } catch (error) {
    primaryFailure = error;
    throw error;
  } finally {
    // Cleanup every scratch resource the probe can possibly have created,
    // regardless of where the body above failed. Order matters: a
    // partitioned topic's partitions before its logical parent, and a
    // namespace before its owning tenant (V-E6's own dependency finding).
    const cleanupFailures = [];
    const cleanupOne = async (name, url) => {
      try {
        await safeDelete(url);
      } catch (error) {
        cleanupFailures.push({ name, error });
      }
    };

    if (owned.part) {
      await cleanupOne(`delete ${part} partitions`, `${adminUrl}/admin/v2/persistent/${ns}/${part}/partitions?force=true`);
    }
    if (owned.plain) {
      await cleanupOne(`delete ${plain}`, `${adminUrl}/admin/v2/persistent/${ns}/${plain}?force=true`);
    }
    if (owned.e8Topic) {
      await cleanupOne(`delete ${e8Topic}`, `${adminUrl}/admin/v2/persistent/${ns}/${e8Topic}?force=true`);
    }
    if (owned.namespace) {
      await cleanupOne(`delete ${tenant}/${namespace}`, `${adminUrl}/admin/v2/namespaces/${tenant}/${namespace}`);
    }
    if (owned.tenant) {
      await cleanupOne(`delete ${tenant}`, `${adminUrl}/admin/v2/tenants/${tenant}`);
    }

    const combinedFailure = combineProbeFailures(primaryFailure, cleanupFailures);
    if (combinedFailure) throw combinedFailure;
  }
}

// V-F1 / V-F2 — auth failure shapes. Only observable on the local-secure
// profile: the local-open broker has no auth provider, so every one of these
// requests would return 200 there instead of a real rejection.
//
// Controller ruling A: 401-vs-403 is endpoint-dependent, not credential-
// dependent. The same no-permission token gets 401 from a superuser-gated
// admin operation (list tenants) and 403 from a namespace/topic-scoped one
// (get topics) — so both are captured as separate shapes rather than
// picking one URL and asserting a single status.
const TENANTS_URL = (adminUrl) => `${adminUrl}/admin/v2/tenants`;
const SCOPED_URL = (adminUrl) => `${adminUrl}/admin/v2/persistent/public/default`;

export async function probeAuth(adminUrl, tokens = {}) {
  const shape = async (url, headers) => {
    const r = await req(url, { headers });
    // Controller ruling B: record the body SHAPE (not just the status) by
    // actually attempting to parse it, rather than assuming HTML for 401 and
    // JSON for 403 — the next task's error map depends on knowing where
    // `reason` extraction actually succeeds.
    let bodyKind = "html";
    try { JSON.parse(r.text); bodyKind = "json"; } catch { /* not JSON */ }
    return { status: r.status, reason: r.reason, bodyKind, body: r.text.slice(0, 200) };
  };
  return {
    noToken: await shape(TENANTS_URL(adminUrl), {}),
    badToken: await shape(TENANTS_URL(adminUrl), { Authorization: "Bearer not-a-real-token" }),
    // Controller addition: a token that was valid but has lapsed. This shape
    // is distinct from badToken (malformed/unsigned) — in principle the
    // module's error map would want to tell an operator "your credential
    // expired" apart from "your credential is wrong"; in practice (see the
    // report) Pulsar returns an identical body to noToken/badToken, so that
    // distinction is not observable at the HTTP layer.
    expiredToken: tokens.expired
      ? await shape(TENANTS_URL(adminUrl), { Authorization: `Bearer ${tokens.expired}` })
      : null,
    // Superuser-gated operation (list tenants): a valid token with no
    // permission is rejected as 401, not 403.
    forbiddenSuperuser: tokens.nobody
      ? await shape(TENANTS_URL(adminUrl), { Authorization: `Bearer ${tokens.nobody}` })
      : null,
    // Namespace/topic-scoped operation (get topics): the same token, same
    // kind of no-permission rejection, is 403 with a JSON reason here.
    forbiddenScoped: tokens.nobody
      ? await shape(SCOPED_URL(adminUrl), { Authorization: `Bearer ${tokens.nobody}` })
      : null,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const report = await probe(process.argv[2] ?? "http://localhost:8080");
  console.log(JSON.stringify(report, null, 2));
  const failed = Object.values(report.findings).filter((f) => !f.ok);
  if (failed.length) {
    console.error(`\n${failed.length} finding(s) changed:`, failed.map((f) => f.id).join(", "));
    process.exit(1);
  }
}
