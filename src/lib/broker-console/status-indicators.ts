// Spec §3.1: Admin, Binary and Produce are three separate indicators and
// never collapse into one "healthy" dot. Produce is "allowed" only after an
// explicit Producer-permission measurement; writable configuration alone
// never grants it.
//
// The evidence-freshness rule (15 min TTL) deliberately duplicates the old
// workspace's logic; it is replaced at the Plan 1f cutover (ruling C7), so
// this module does not import the old broker-phase-d module.
import type { BrokerConnection, ConnectionStatus, EndpointProbe } from "@penguin/broker-contracts";

export const EVIDENCE_TTL_MS = 15 * 60 * 1000;

export type TransportState = "ok" | "failed" | "unknown";
/** `reason` is one short sentence; `evidence` (raw broker text, detail) is shown behind an "Evidence" disclosure. */
export interface TransportIndicator { state: TransportState; latencyMs: number | null; checkedAt: number | null; stale: boolean; reason: string | null; evidence?: string }
/** `stale` is true when the Produce probe itself is old: the state is then
 *  "unknown", never a current "allowed"/"locked" from that probe. */
export interface ProduceIndicator { state: "allowed" | "locked" | "unknown"; reason: string; evidence?: string; stale?: boolean }
export interface ConnectionIndicators { admin: TransportIndicator; binary: TransportIndicator; produce: ProduceIndicator }

const unknownTransport = (reason: string): TransportIndicator => ({ state: "unknown", latencyMs: null, checkedAt: null, stale: false, reason });

const FAILED_CHECK_REASON: Record<Exclude<ConnectionStatus, "ok" | "unknown">, string> = {
  unreachable: "The broker could not be reached.",
  unauthorized: "The broker rejected the credentials.",
  forbidden: "The broker denied access.",
  tls_error: "The TLS handshake failed.",
};

function transport(probes: Array<EndpointProbe | undefined>, checkedAt: number, nowMs: number): TransportIndicator {
  const observed = probes.filter((probe): probe is EndpointProbe => Boolean(probe));
  if (observed.length === 0) return unknownTransport("No probe has run yet.");
  const failed = observed.find((probe) => !probe.ok);
  const stale = nowMs - checkedAt > EVIDENCE_TTL_MS;
  if (!failed && observed.length < probes.length) {
    return { state: "unknown", latencyMs: null, checkedAt, stale, reason: "Only some endpoints were measured." };
  }
  const latencies = observed.map((probe) => probe.latencyMs).filter((value): value is number => value !== null);
  return {
    state: failed ? "failed" : "ok",
    latencyMs: latencies.length ? Math.max(...latencies) : null,
    checkedAt,
    stale,
    reason: failed ? "The request failed." : null,
    ...(failed?.reason ? { evidence: failed.reason } : {}),
  };
}

function produce(connection: BrokerConnection, measured: boolean, nowMs: number, unmeasuredReason = "Produce permission is not measured."): ProduceIndicator {
  if (connection.readOnly) return { state: "locked", reason: "This connection is read-only." };
  if (!["none", "jwt"].includes(connection.authType)) return { state: "locked", reason: "This authentication type cannot produce." };
  if (connection.authType === "jwt" && !connection.produceSecretHandleId) return { state: "locked", reason: "A separate Produce credential is required." };
  if (!(connection.produceNamespaceAllowlist ?? []).length && !(connection.produceTopicAllowlist ?? []).length) {
    return { state: "locked", reason: "No Produce scope is configured for this connection." };
  }
  const probe = connection.capabilities;
  if (!measured) return { state: "unknown", reason: unmeasuredReason };
  if (probe?.canProduceProbed && nowMs - probe.probedAt > EVIDENCE_TTL_MS) {
    return { state: "unknown", reason: "Produce evidence is stale.", evidence: probe.canProduce ? "The last measurement allowed Produce." : "The last measurement denied Produce.", stale: true };
  }
  if (probe?.canProduceProbed) return probe.canProduce ? { state: "allowed", reason: "Produce permission was measured." } : { state: "locked", reason: "The broker denied Produce." };
  return { state: "unknown", reason: "Produce permission is not measured.", evidence: "Writable configuration alone never grants Produce." };
}

export function deriveIndicators(connection: BrokerConnection | null, nowMs: number): ConnectionIndicators {
  if (!connection) {
    return { admin: unknownTransport("No active connection."), binary: unknownTransport("No active connection."), produce: { state: "unknown", reason: "No active connection." } };
  }
  if (connection.lastStatus !== "ok" && connection.lastStatus !== "unknown") {
    // The latest check failed: probes older than it say nothing about now.
    const checkedAt = connection.lastCheckedAt;
    return {
      admin: { state: "failed", latencyMs: null, checkedAt, stale: checkedAt !== null && nowMs - checkedAt > EVIDENCE_TTL_MS, reason: FAILED_CHECK_REASON[connection.lastStatus] },
      binary: unknownTransport("The latest check failed."),
      produce: produce(connection, false, nowMs, "The latest check failed."),
    };
  }
  const probe = connection.lastStatus !== "unknown" && connection.lastCheckedAt !== null ? connection.capabilities : null;
  if (!probe) return { admin: unknownTransport("No probe has run yet."), binary: unknownTransport("No probe has run yet."), produce: produce(connection, false, nowMs) };
  return {
    admin: transport([probe.endpoints.broker_version, probe.endpoints.list_clusters], probe.probedAt, nowMs),
    binary: transport([probe.endpoints.binary_protocol], probe.probedAt, nowMs),
    produce: produce(connection, true, nowMs),
  };
}
