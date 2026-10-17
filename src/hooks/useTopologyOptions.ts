// Tenant and namespace options for the scope selectors, from the existing
// cache-backed list commands (non-loading). Namespaces are kept with the
// tenant they were listed for, so a tenant switch never exposes the previous
// tenant's namespaces. The caller adds the current values to the options, so a
// failed list never blanks a selector.
import { useEffect, useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { listNamespaces, listTenants } from "@/lib/broker-client";

/** `reload` increments to re-list both (bypassing the cache read) after a failure. */
export function useTopologyOptions(connection: BrokerConnection | null, tenant: string, reload = 0): { tenants: string[]; namespaces: string[]; error: string | null } {
  const [tenantList, setTenantList] = useState<{ connectionId: string; names: string[] } | null>(null);
  const [listed, setListed] = useState<{ connectionId: string; tenant: string; names: string[] } | null>(null);
  const [tenantError, setTenantError] = useState<{ connectionId: string; message: string } | null>(null);
  const [namespaceError, setNamespaceError] = useState<{ connectionId: string; tenant: string; message: string } | null>(null);
  const connectionId = connection?.id ?? null;

  useEffect(() => {
    if (!connectionId) return;
    let live = true;
    listTenants(connectionId, reload > 0).then((result) => {
      if (!live) return;
      if (result.data) { setTenantList({ connectionId, names: result.data.map((row) => row.name) }); setTenantError(null); }
      else setTenantError({ connectionId, message: result.error?.message ?? "Tenants are unavailable." });
    }, (cause) => { if (live) setTenantError({ connectionId, message: cause instanceof Error ? cause.message : String(cause) }); });
    return () => { live = false; };
  }, [connectionId, reload]);

  useEffect(() => {
    if (!connectionId || !tenant) return;
    let live = true;
    listNamespaces(connectionId, tenant, reload > 0).then((result) => {
      if (!live) return;
      if (result.data) { setListed({ connectionId, tenant, names: result.data.map((row) => row.name) }); setNamespaceError(null); }
      else setNamespaceError({ connectionId, tenant, message: result.error?.message ?? "Namespaces are unavailable." });
    }, (cause) => { if (live) setNamespaceError({ connectionId, tenant, message: cause instanceof Error ? cause.message : String(cause) }); });
    return () => { live = false; };
  }, [connectionId, tenant, reload]);

  const current = listed && listed.connectionId === connectionId && listed.tenant === tenant ? listed.names : [];
  const failed = namespaceError && namespaceError.connectionId === connectionId && namespaceError.tenant === tenant ? namespaceError.message : null;
  const tenants = tenantList && tenantList.connectionId === connectionId ? tenantList.names : [];
  const tenantFailed = tenantError && tenantError.connectionId === connectionId ? tenantError.message : null;
  return { tenants, namespaces: current, error: tenantFailed ?? failed };
}
