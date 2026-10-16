import { useEffect, useState } from "react";
import type { BrokerConnection, EndpointProbe } from "@penguin/broker-contracts";
import { CAPABILITY_EVIDENCE_TTL_MS } from "@/lib/broker-phase-d";
/** Display clock only: never triggers a network request. */
export function useEvidenceClock() {
    const [, setNow] = useState(Date.now);
    useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30000); return () => clearInterval(timer); }, []);
    return Date.now();
}
export function evidenceAge(at: number | null, now: number): "Not measured" | "Skew" | "Stale" | "Measured" {
    if (at === null || !Number.isFinite(at))
        return "Not measured";
    if (at > now)
        return "Skew";
    return now - at > CAPABILITY_EVIDENCE_TTL_MS ? "Stale" : "Measured";
}
export function EvidenceTime({ at, now, compact = false }: {
    compact?: boolean;
    at: number | null;
    now: number;
}) {
    if (at === null || !Number.isFinite(at))
        return <span>Not measured</span>;
    const exact = new Date(at).toISOString();
    const age = Math.max(0, Math.floor((now - at) / 1000));
    return <time dateTime={exact} title={exact}>{at > now ? "Clock skew" : age < 60 ? `${age}s ago` : age < 3600 ? `${Math.floor(age / 60)}m ago` : age < 86400 ? `${Math.floor(age / 3600)}h ago` : age < 365.25 * 86400 ? `${Math.floor(age / 86400)}d ago` : `${Math.floor(age / (365.25 * 86400))}y ago`}{!compact && <> · {exact}</>}</time>;
}
export function currentProbe(connection: BrokerConnection) {
    return connection.lastStatus !== "unknown" && connection.lastCheckedAt !== null ? connection.capabilities : null;
}
/** Native successful/partial snapshots use exactly the latest check timestamp.
 * A newer failed check retains the old snapshot; aggregate failure alone is
 * never a statement about either transport or its observation freshness. */
export function hasRetainedProbe(connection: BrokerConnection): boolean {
    const probe = currentProbe(connection);
    return Boolean(probe && connection.lastStatus !== "ok"
        && Number.isFinite(probe.probedAt) && Number.isFinite(connection.lastCheckedAt)
        && connection.lastCheckedAt! > probe.probedAt);
}
export function probeFreshness(connection: BrokerConnection, now: number): ReturnType<typeof evidenceAge> {
    const probe = currentProbe(connection);
    if (!probe) return "Not measured";
    const age = evidenceAge(probe.probedAt, now);
    if (age === "Not measured") return age;
    // A check earlier than its own observation indicates clock inconsistency.
    if (age === "Skew" || evidenceAge(connection.lastCheckedAt, now) === "Skew"
        || connection.lastCheckedAt! < probe.probedAt) return "Skew";
    return hasRetainedProbe(connection) ? "Stale" : age;
}
export function endpointEvidence(probe?: EndpointProbe): string {
    if (!probe) return "Not measured";
    if (probe.ok) return "Reachable";
    // The native adapter emits CamelCase error classifications and null HTTP
    // status. Keep their words, as well as human-readable variants, meaningful.
    const reason = (probe.reason ?? "").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_-]+/g, " ").toLowerCase();
    if (/not requested|not measured|not probed|unmeasured/.test(reason)) return "Not measured";
    if (/unsupported|not supported/.test(reason) || probe.status === 405) return "Unsupported";
    if (/forbidden|unauthori[sz]ed|authorization|authentication|denied|read only blocked|^auth$|^produce$/.test(reason)
        || probe.status === 401 || probe.status === 403) return "Permission denied";
    if (/unavailable|timeout|timed out|connect|rate limited/.test(reason)) return "Unavailable";
    return "Error";
}
/** Both native required Admin checks must succeed to establish reachability.
 * A health endpoint/aggregate flag cannot substitute for missing evidence. */
export function adminEvidence(connection: BrokerConnection): string {
    const probe = currentProbe(connection);
    const endpoints = [probe?.endpoints.broker_version, probe?.endpoints.list_clusters];
    const observed = endpoints.filter((endpoint): endpoint is EndpointProbe => Boolean(endpoint));
    if (!observed.length) return "Not measured";
    const failures = [...new Set(observed.filter((endpoint) => !endpoint.ok).map(endpointEvidence))];
    if (failures.length) return `${failures.join(" / ")}${observed.length < 2 ? " · Partial" : ""}`;
    return observed.length === 2 ? "Reachable" : "Partial · Not measured";
}
export function BrokerConnectionEvidence({ connection }: {
    connection: BrokerConnection;
}) {
    const now = useEvidenceClock();
    const probe = currentProbe(connection);
    const age = probeFreshness(connection, now);
    const admin = adminEvidence(connection);
    return <section aria-label="Connection health" className="broker-health-strip">
    <div><strong>{connection.name}</strong><span>{connection.readOnly ? "Read-only" : "Read-write configured"}</span></div>
    <div><span>Admin</span><strong>{admin}{probe && admin !== "Not measured" ? ` · ${age}` : ""}</strong></div>
    <div><span>Binary</span><strong>{endpointEvidence(probe?.endpoints.binary_protocol)}{probe?.endpoints.binary_protocol ? ` · ${age}` : ""}</strong></div>
    <div><span>Produce permission</span><strong>{!probe?.canProduceProbed ? "Not measured" : `${probe.canProduce ? "Granted" : "Denied"} · ${age}`}</strong></div>
    <div><span>Aggregate last test</span><strong>{connection.lastCheckedAt === null ? "Not measured" : connection.lastStatus.replace(/_/g, " ")}</strong></div>
    <div className="broker-evidence-time"><span>Last connection test</span><EvidenceTime at={connection.lastCheckedAt} now={now}/></div>
  </section>;
}
