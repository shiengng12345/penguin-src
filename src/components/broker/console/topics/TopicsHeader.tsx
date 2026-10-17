import { useEffect, useState } from "react";
import { Plus, RefreshCw } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { useTopologyOptions } from "@/hooks/useTopologyOptions";
import { formatDuration } from "@/lib/broker-console/values";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { InfoTip } from "../primitives/InfoTip";

const withCurrent = (values: string[], current: string) =>
  (current && !values.includes(current) ? [current, ...values] : values).map((value) => ({ value, label: value }));

export function TopicsHeader({ connection, tenant, namespace, onScope, observedAtMs, nowMs, refreshing, onRefresh, onCreateTopic }: {
  connection: BrokerConnection; tenant: string; namespace: string; onScope(tenant: string, namespace: string): void;
  observedAtMs: number | null; nowMs: number; refreshing: boolean; onRefresh(): void; onCreateTopic(): void;
}) {
  // Refresh also re-lists the scope lists, so a failed list can be retried.
  const [reload, setReload] = useState(0);
  const options = useTopologyOptions(connection, tenant, reload);
  const firstNamespace = options.namespaces[0];
  // A tenant change clears the namespace; pick the tenant's first namespace once it is listed.
  useEffect(() => {
    if (!namespace && firstNamespace) onScope(tenant, firstNamespace);
  }, [namespace, firstNamespace, tenant, onScope]);
  return (
    <div className="bc-page-header">
      <ConsoleSelect label="Tenant" value={tenant} options={withCurrent(options.tenants, tenant)} onChange={(next) => onScope(next, "")} />
      <span className="bc-scope-sep" aria-hidden="true">/</span>
      <ConsoleSelect label="Namespace" value={namespace} options={withCurrent(options.namespaces, namespace)} onChange={(next) => onScope(tenant, next)} placeholder="Choose a namespace" />
      {options.error && (
        <span className="bc-sentence" data-tone="amber">Scope lists are unavailable.<InfoTip label="Scope lists">{options.error}</InfoTip></span>
      )}
      <span className="bc-freshness">
        <span>{observedAtMs === null ? "Not loaded yet" : `Updated ${formatDuration(Math.max(0, nowMs - observedAtMs))} ago`}</span>
        <InfoTip label="Data sources">Topic lists and the stats snapshot (broker-stats/topics) of the connection's broker; topics owned by another broker appear idle. Reading them never loads a topic.</InfoTip>
      </span>
      <div className="bc-page-actions">
        <button type="button" className="bc-button" aria-label="Refresh topics" disabled={refreshing} onClick={() => { setReload((count) => count + 1); onRefresh(); }}><RefreshCw size={14} aria-hidden="true" /></button>
        <button type="button" className="bc-button" data-variant="primary" disabled={connection.readOnly} onClick={onCreateTopic}><Plus size={14} aria-hidden="true" />New topic</button>
        {connection.readOnly && <InfoTip label="New topic locked">This connection is read-only.</InfoTip>}
      </div>
    </div>
  );
}
