import { useRef } from "react";
import type { BrokerConnection, ConnectionStatus } from "@penguin/broker-contracts";
import type { DataTableState } from "@/components/ui/data-table-types";
import { adminEvidence, currentProbe, endpointEvidence, hasRetainedProbe, probeFreshness, useEvidenceClock } from "./workspace/BrokerConnectionEvidence";
export interface ConnectionTableProps {
    connections: BrokerConnection[];
    activeId: string | null;
    state: DataTableState;
    errorMessage?: string;
    selectedId?: string | null;
    disabled?: boolean;
    onSelect?: (id: string) => void;
    onTest: (id: string) => void;
    onEdit: (id: string) => void;
    onDelete: (id: string) => void;
    onSetActive: (id: string) => void;
}
const STATUS_LABELS: Record<ConnectionStatus, string> = { unknown: "Unknown", ok: "OK", unreachable: "Unreachable", unauthorized: "Unauthorized", forbidden: "Forbidden", tls_error: "TLS error" };
function binaryStatus(connection: BrokerConnection): { label: string; reason?: string } {
    const probe = currentProbe(connection)?.endpoints.binary_protocol;
    return { label: endpointEvidence(probe), reason: probe?.reason ?? undefined };
}
function producerStatus(connection: BrokerConnection): {
    label: string;
    reason: string;
} {
    const capabilities = currentProbe(connection);
    if (!capabilities?.canProduceProbed) {
        return {
            label: "Not measured",
            reason: "Producer permission was not measured; binary handshake reachability is not Producer authorization.",
        };
    }
    return capabilities.canProduce
        ? { label: "Granted", reason: "Producer permission was measured and granted." }
        : { label: "Denied", reason: "Producer permission was measured and denied." };
}
/** A saved check is an observation, never current reachability or permission. */
function adminCheckLabel(connection: BrokerConnection, now: number): string {
    const admin = adminEvidence(connection);
    if (admin === "Not measured") return "Admin check: Not measured";
    const freshness = { Measured: "Fresh", Stale: "Needs refresh", Skew: "Clock skew", "Not measured": "Time not measured" }[probeFreshness(connection, now)];
    return `Admin check: ${admin} · ${hasRetainedProbe(connection) ? "Retained · " : ""}${freshness}`;
}
/** Compact selectable master list; actions live in its selected detail. */
export function ConnectionTable({ connections, activeId, selectedId, onSelect, onEdit, state, errorMessage, disabled }: ConnectionTableProps) {
    const now = useEvidenceClock();
    const refs = useRef(new Map<string, HTMLButtonElement>());
    const selected = selectedId ?? activeId ?? connections[0]?.id;
    return <div className="broker-connection-list" aria-label="Saved connections">
    {state === "loading" && <p role="status">Loading connections…</p>}
    {errorMessage && <p role="alert">{errorMessage}</p>}
    {state !== "loading" && connections.length === 0 && <p role="status">No saved connections. Add a connection to start.</p>}
    <div role="listbox" aria-label="Connections">
      {connections.map((connection, index) => <button key={connection.id}
        aria-description={`Admin: ${adminEvidence(connection)}. Binary: ${binaryStatus(connection).label}. Producer: ${producerStatus(connection).label}. Aggregate: ${connection.lastCheckedAt === null ? "Unknown" : STATUS_LABELS[connection.lastStatus]}. Version: ${connection.lastStatus === "unknown" ? "Not measured" : connection.brokerVersion ?? "Not measured"}. ${currentProbe(connection) ? probeFreshness(connection, now) : "Not measured"}.`}
        ref={(node) => { if (node)
            refs.current.set(connection.id, node);
        else
            refs.current.delete(connection.id); }} type="button" role="option" aria-selected={connection.id === selected} aria-current={connection.id === activeId ? "true" : undefined} disabled={disabled} tabIndex={connection.id === selected ? 0 : -1} onClick={() => (onSelect ?? onEdit)(connection.id)} onKeyDown={(event) => {
                let next = index;
                if (event.key === "ArrowDown")
                    next = Math.min(connections.length - 1, index + 1);
                else if (event.key === "ArrowUp")
                    next = Math.max(0, index - 1);
                else if (event.key === "Home")
                    next = 0;
                else if (event.key === "End")
                    next = connections.length - 1;
                else
                    return;
                event.preventDefault();
                const id = connections[next].id;
                (onSelect ?? onEdit)(id);
                refs.current.get(id)?.focus();
            }}>
        <strong>{connection.name} {connection.id === activeId && <small>Active</small>}</strong>
        <span className="broker-technical-value" title={connection.adminUrl}>{connection.adminUrl}</span>
        <span>{connection.readOnly ? "Read-only" : "Read-write configured"}</span>
        <span className="broker-connection-row-meta">{adminCheckLabel(connection, now)}</span>
      </button>)}
    </div>
  </div>;
}
