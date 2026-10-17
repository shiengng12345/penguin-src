// Spec §3.1: Admin, Binary and Produce are three separate indicators and
// never collapse into one "healthy" dot. Produce is "allowed" only after an
// explicit Producer-permission measurement; writable configuration alone
// never grants it.
//
// The evidence-freshness rule (15 min TTL) deliberately duplicates the old
// workspace's logic; it is replaced at the Plan 1f cutover (ruling C7), so
// this module does not import the old broker-phase-d module.
import type { BrokerConnection, EndpointProbe } from "@penguin/broker-contracts";

export const EVIDENCE_TTL_MS = 15 * 60 * 1000;

export type TransportState = "ok" | "failed" | "unknown";
export interface TransportIndicator { state: TransportState; latencyMs: number | null; checkedAt: number | null; stale: boolean; reason: string | null }
/** `reason` is one short sentence; `evidence` is the detail shown behind an "Evidence" disclosure. */
export interface ProduceIndicator { state: "allowed" | "locked" | "unknown"; reason: string; evidence?: string }
export interface ConnectionIndicators { admin: TransportIndicator; binary: TransportIndicator; produce: ProduceIndicator }

const unknownTransport = (reason: string): TransportIndicator => ({ state: "unknown", latencyMs: null, checkedAt: null, stale: false, reason });

function transport(probes: Array<EndpointProbe | undefined>, checkedAt: number, nowMs: number): TransportIndicator {
  const observed = probes.filter((probe): probe is EndpointProbe => Boolean(probe));
  if (observed.length === 0) return unknownTransport("Not measured.");
  const failed = observed.find((probe) => !probe.ok);
  const latencies = observed.map((probe) => probe.latencyMs).filter((value): value is number => value !== null);
  return {
    state: failed ? "failed" : "ok",
    latencyMs: latencies.length ? Math.max(...latencies) : null,
    checkedAt,
    stale: nowMs - checkedAt > EVIDENCE_TTL_MS,
    reason: failed ? failed.reason ?? "The request failed." : null,
  };
}

function produce(connection: BrokerConnection): ProduceIndicator {
  if (connection.readOnly) return { state: "locked", reason: "This connection is read-only." };
  if (!["none", "jwt"].includes(connection.authType)) return { state: "locked", reason: "This authentication type cannot produce." };
  if (connection.authType === "jwt" && !connection.produceSecretHandleId) return { state: "locked", reason: "A separate Produce credential is required." };
  if (!(connection.produceNamespaceAllowlist ?? []).length && !(connection.produceTopicAllowlist ?? []).length) {
    return { state: "locked", reason: "No Produce scope is configured for this connection." };
  }
  const probe = connection.capabilities;
  if (probe?.canProduceProbed) return probe.canProduce ? { state: "allowed", reason: "Produce permission was measured." } : { state: "locked", reason: "The broker denied Produce." };
  return { state: "unknown", reason: "Produce permission is not measured.", evidence: "Writable configuration alone never grants Produce." };
}

export function deriveIndicators(connection: BrokerConnection | null, nowMs: number): ConnectionIndicators {
  if (!connection) {
    return { admin: unknownTransport("No active connection."), binary: unknownTransport("No active connection."), produce: { state: "unknown", reason: "No active connection." } };
  }
  const probe = connection.lastStatus !== "unknown" && connection.lastCheckedAt !== null ? connection.capabilities : null;
  if (!probe) return { admin: unknownTransport("Not measured."), binary: unknownTransport("Not measured."), produce: produce(connection) };
  return {
    admin: transport([probe.endpoints.broker_version, probe.endpoints.list_clusters], probe.probedAt, nowMs),
    binary: transport([probe.endpoints.binary_protocol], probe.probedAt, nowMs),
    produce: produce(connection),
  };
}
