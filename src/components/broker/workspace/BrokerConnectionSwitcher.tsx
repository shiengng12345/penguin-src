import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";

export function BrokerConnectionSwitcher({ controller }: { controller: UseBrokerConnectionsResult }) {
  const active = controller.connections.find((row) => row.id === controller.activeId);
  return <div className="broker-connection-switcher">
    <select aria-label="Active Broker connection" value={active?.id ?? ""} onChange={(event) => controller.setActive(event.target.value || null)} disabled={controller.state === "loading"}>
      <option value="">{controller.state === "loading" ? "Loading connections…" : "Select connection"}</option>
      {controller.connections.map((connection) => <option key={connection.id} value={connection.id}>{connection.name}{connection.environmentKind && connection.environmentKind !== "unknown" ? ` · ${connection.environmentKind}` : ""}</option>)}
    </select>
    {active && <span className="broker-access-label">{active.readOnly ? "Read-only" : "Read-write"}</span>}
    {controller.state === "error" && <span role="alert" title={controller.error}>Connections unavailable</span>}
  </div>;
}
