import { ArrowLeft, Lock, Search } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { deriveIndicators } from "@/lib/broker-console/status-indicators";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { StatusIndicators } from "./StatusIndicators";

export function ConsoleTopBar({ controller, connection, nowMs, onSelectConnection, onRetry, onDiagnostics, onPalette, onHome }: {
  controller: UseBrokerConnectionsResult; connection: BrokerConnection | null; nowMs: number;
  onSelectConnection(id: string): void; onRetry(): void; onDiagnostics(): void; onPalette(): void; onHome(): void;
}) {
  const options = controller.connections.map((row) => ({ value: row.id, label: row.name, detail: row.environmentKind }));
  return (
    <header className="bc-topbar">
      <span className="bc-product">Broker</span>
      <div className="bc-connection">
        <ConsoleSelect label="Active Broker connection" value={controller.activeId ?? ""} options={options} onChange={onSelectConnection}
          disabled={controller.state === "loading"} placeholder={controller.state === "loading" ? "Loading…" : "Select connection"} />
        {connection && <span className="bc-env-chip" data-env={connection.environmentKind}>{connection.environmentKind}</span>}
        {connection?.readOnly && <span className="bc-lock" role="img" aria-label="Read-only connection" title="Read-only connection"><Lock size={13} aria-hidden="true" /></span>}
      </div>
      <StatusIndicators indicators={deriveIndicators(connection, nowMs)} nowMs={nowMs} onRetry={onRetry} onDiagnostics={onDiagnostics} />
      <div className="bc-topbar-actions">
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Search topics and commands (⌘K)" onClick={onPalette}>
          <Search size={14} aria-hidden="true" /><span className="bc-action-label">⌘K</span>
        </button>
        <button type="button" className="bc-button" data-variant="ghost" aria-label="Home" onClick={onHome}>
          <ArrowLeft size={14} aria-hidden="true" /><span className="bc-action-label">Home</span>
        </button>
      </div>
    </header>
  );
}
