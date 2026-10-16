// useBrokerTopology — tenant/namespace navigation state behind TopologyTree.
//
// This is the first hook to read a `ResultEnvelope` from the broker
// commands (Task 4's `listTenants` / `listNamespaces`), so it is where the
// envelope contract meets React. The one thing it must get right: a
// response can carry `data` AND `warnings` at the same time — that is not
// an edge case, it is the normal stale-cache, clock-skew, and
// broker-failure-with-usable-cache path (Tasks 2-4). Hiding data an
// operator can still reason about is worse than marking it, so `tenants` /
// `namespaces` are populated from `envelope.data` whenever it is present,
// completely independently of whether there is also something to warn
// about. `state` carries how trustworthy that data is; `warnings` carries
// every reason there is to say so — ALL of them, not just the first: Task
// 4's `list_namespaces_through_cache` can push a data-integrity warning
// (a malformed "tenant/namespace" entry) into the very same array that
// already carries a staleness footnote, and both need to reach the
// operator. `data` present with `warnings` empty is the only clean case;
// `data` absent is the only genuine failure.
//
// Shared failed-fetch policy (Phase A final review, finding 3), stated
// once here and followed by `useBrokerOverview` and `useTopicDetail` too:
// whenever a fetch does not yield a real `data` value — an error envelope
// (`data: undefined`) or a thrown exception alike — already-loaded state
// is cleared, never left showing a previous, now-superseded answer next to
// an error. `tenants`/`namespaces` below are set from `envelope.data ??
// []` on every fetch, so a failed one clears them the same way the
// `catch` block does; the other two hooks apply the identical rule to
// their own single value (`report`, `detail`). This was a real
// inconsistency until this fix: this hook already cleared, but the other
// two only cleared on a thrown exception, silently retaining a prior
// topic's detail (or a prior overview report) underneath a fresh error —
// exactly the "looks like an answer but is not one" defect this whole
// phase exists to prevent. Reusing an old value while calling it fresh is
// worse than showing nothing, so clear is the one policy, not retain.
//
// `subjects` (fix round 2) names which of the two independently-fetched
// lists — tenants, namespaces — actually produced the reported `state`.
// Tenants and namespaces are fetched separately and can be in completely
// different states at once (tenants ready, namespaces still loading; or
// tenants stale, namespaces genuinely empty), and a status message that
// doesn't know which list it's describing ends up either lying ("No
// tenants found." over a populated tenant list, when it was the selected
// tenant's namespace list that was empty) or going vague. `FetchResult` is
// constructed once per slice and always knows its own subject; `combine`
// carries that through instead of discarding it.
import { useCallback, useEffect, useRef, useState } from "react";
import type { NamespaceSummary, ResultEnvelope, TenantSummary } from "@penguin/broker-contracts";
import { listNamespaces, listTenants } from "@/lib/broker-client";
import {
  BROKER_POLLING_ACTIVITY_NOTICE,
  BROKER_POLLING_AUTH_STOP_NOTICE,
  pollingDelayMs,
  pollingDirective,
} from "@/lib/broker-polling";
import type { DataTableState } from "@/components/ui/data-table-types";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { usePageActivity } from "./usePageActivity";

const DEFAULT_AUTO_REFRESH_MS = 60_000;

export interface UseBrokerTopologyOptions {
  configVersion?: number;
  /** Set to 0 for deterministic/manual-only tests or callers. */
  autoRefreshMs?: number;
}

/** Which independently-fetched list a `FetchResult` (or a slice of a
 *  combined result) describes. */
export type TopologySubject = "tenants" | "namespaces";

export interface UseBrokerTopologyResult {
  tenants: TenantSummary[];
  namespaces: NamespaceSummary[];
  selectedTenant: string | null;
  selectedNamespace: string | null;
  selectTenant: (tenant: string) => void;
  selectNamespace: (namespace: string) => void;
  state: DataTableState;
  /** Which list(s) produced `state`. Empty only when both fetches fail and
   *  there is no single surviving subject to name. If both lists contribute
   *  the same non-error state, both subjects are retained and the presenter
   *  can choose neutral wording. A single-element array is the common,
   *  actionable case: "namespaces" is empty/loading/stale/partial while
   *  tenants is fine. */
  subjects: TopologySubject[];
  /** Every warning attached to the current state, from both the tenants and
   *  the namespaces fetch — concatenated, never truncated to one. Empty
   *  when `state` is `"ready"`/`"empty"`/`"loading"`. Carries the hard
   *  failure's message too when `state === "error"`/`"partial"`. */
  warnings: string[];
  refresh: () => void;
}

interface FetchResult {
  state: DataTableState;
  subject: TopologySubject;
  warnings: string[];
}

interface CombinedResult {
  state: DataTableState;
  subjects: TopologySubject[];
  warnings: string[];
}

function loadingResult(subject: TopologySubject): FetchResult {
  return { state: "loading", subject, warnings: [] };
}

/** Reduces one envelope to the (state, subject, warnings) triple its caller
 *  renders. `data` present + `warnings` non-empty is a partial success
 *  (stale cache, clock skew, or a broker failure served from the last known
 *  cache) — never `"error"`. Only `data === undefined` is the genuine
 *  failure, and even then the message is carried the same way (as a
 *  one-element `warnings` array) rather than a separate field, so callers
 *  never have to read two different places depending on which case they're
 *  in. */
function deriveResult<T extends { length: number }>(
  envelope: ResultEnvelope<T>,
  subject: TopologySubject,
): FetchResult {
  if (envelope.data === undefined) {
    return { state: "error", subject, warnings: [envelope.error?.message ?? "Failed to load."] };
  }
  if (envelope.warnings.length > 0) {
    return { state: "stale", subject, warnings: envelope.warnings };
  }
  return { state: envelope.data.length === 0 ? "empty" : "ready", subject, warnings: [] };
}

/** Combines the tenants and namespaces fetch results into the single
 *  `state`/`subjects`/`warnings` triple TopologyTree renders. Every warning
 *  from both sides is concatenated — never one winner's message picked over
 *  the other's, so a stale tenant list next to a namespace list carrying a
 *  malformed-entry warning surfaces both, not just one.
 *
 *  State precedence is NOT a flat "worst wins" over both slices, because a
 *  hard failure in exactly one of the two is a different situation from a
 *  hard failure in both (or the only fetch there is): the other list is
 *  still real, still on screen, and the operator can still work from it.
 *  That is `"partial"` — reserved for exactly that mix. `"error"` is
 *  reserved for when both fetches failed, or there is only one fetch
 *  (no tenant selected yet) and it failed.
 *
 *  For the remaining states, `subjects` names exactly which slice(s) are in
 *  that state — usually one, since tenants and namespaces settle
 *  independently. If both happen to land in the same state at once (e.g.
 *  both genuinely stale at the same moment), naming one over the other
 *  would be arbitrary, so both are reported and the caller falls back to
 *  neutral wording rather than picking a side. */
function combine(tenants: FetchResult, namespaces: FetchResult | null): CombinedResult {
  const candidates = namespaces ? [tenants, namespaces] : [tenants];
  const warnings = candidates.flatMap((c) => c.warnings);

  if (namespaces) {
    const tenantsFailed = tenants.state === "error";
    const namespacesFailed = namespaces.state === "error";
    if (tenantsFailed !== namespacesFailed) {
      return {
        state: "partial",
        subjects: candidates.filter((candidate) => candidate.state === "error").map((candidate) => candidate.subject),
        warnings,
      };
    }
    if (tenantsFailed && namespacesFailed) return { state: "error", subjects: [], warnings };
  } else if (tenants.state === "error") {
    return { state: "error", subjects: [tenants.subject], warnings };
  }

  // An active request is the operator's most immediate fact. Do not let a
  // previously cached/stale sibling hide that the selected list is currently
  // loading; the presenter still keeps the stale rows visible underneath.
  const order: DataTableState[] = ["loading", "stale", "empty", "ready"];
  for (const wanted of order) {
    const matching = candidates.filter((c) => c.state === wanted);
    if (matching.length > 0) {
      return { state: wanted, subjects: matching.map((c) => c.subject), warnings };
    }
  }
  return { state: tenants.state, subjects: [tenants.subject], warnings };
}

export function useBrokerTopology(
  connectionId: string | null | undefined,
  environmentFingerprint: string | null | undefined = null,
  options: UseBrokerTopologyOptions = {},
): UseBrokerTopologyResult {
  const { autoRefreshMs = DEFAULT_AUTO_REFRESH_MS, configVersion = 1 } = options;
  const pageActive = usePageActivity();
  const [tenants, setTenants] = useState<TenantSummary[]>([]);
  const [namespaces, setNamespaces] = useState<NamespaceSummary[]>([]);
  const [selectedTenant, setSelectedTenant] = useState<string | null>(null);
  const [selectedNamespace, setSelectedNamespace] = useState<string | null>(null);
  const [tenantsResult, setTenantsResult] = useState<FetchResult>(loadingResult("tenants"));
  const [namespacesResult, setNamespacesResult] = useState<FetchResult | null>(null);
  const [pollEpoch, setPollEpoch] = useState(0);
  const tenantRequestSequence = useRef(0);
  const namespaceRequestSequence = useRef(0);
  const tenantsLoaded = useRef(false);
  const namespacesLoaded = useRef(false);
  const tenantAuthPollingBlocked = useRef(false);
  const namespaceAuthPollingBlocked = useRef(false);
  const tenantBackoffAttempt = useRef(0);
  const namespaceBackoffAttempt = useRef(0);
  const previousPageActive = useRef(pageActive);
  const eligibility = useRef({ active: pageActive, identity: "", alive: true });
  const readIdentity = JSON.stringify([connectionId, configVersion, environmentFingerprint]);
  eligibility.current.active = pageActive;
  eligibility.current.identity = readIdentity;
  useEffect(() => { eligibility.current.alive = true; return () => {
    eligibility.current.alive = false; tenantRequestSequence.current += 1; namespaceRequestSequence.current += 1;
  }; }, []);

  const fetchTenants = useCallback(
    async (refresh = false) => {
      const sequence = ++tenantRequestSequence.current;
      if (!connectionId) {
        setTenants([]);
        tenantsLoaded.current = false;
        setTenantsResult({ state: "empty", subject: "tenants", warnings: [] });
        return;
      }
      const keepSnapshot = refresh && tenantsLoaded.current;
      setTenantsResult(
        keepSnapshot
          ? { state: "stale", subject: "tenants", warnings: ["Refreshing the tenant list…"] }
          : loadingResult("tenants"),
      );
      try {
        const envelope = await withBrokerRead(brokerReadKey("broker_list_tenants", { connectionId, configVersion, environmentFingerprint }, { refresh }), () => listTenants(connectionId, refresh), {
          eligible: () => eligibility.current.alive && eligibility.current.active && eligibility.current.identity === readIdentity && sequence === tenantRequestSequence.current,
        });
        if (sequence !== tenantRequestSequence.current || !eligibility.current.alive || eligibility.current.identity !== readIdentity) return;
        const directive = pollingDirective(envelope.error?.code);
        const wasAuthBlocked = tenantAuthPollingBlocked.current;
        if (directive === "stop") tenantAuthPollingBlocked.current = true;
        if (directive === "backoff") tenantBackoffAttempt.current += 1;
        if (envelope.data !== undefined) {
          tenantsLoaded.current = true;
          setTenants(envelope.data);
          setTenantsResult(deriveResult(envelope, "tenants"));
          if (directive !== "stop") tenantAuthPollingBlocked.current = false;
          if (directive !== "backoff") tenantBackoffAttempt.current = 0;
          if (wasAuthBlocked && directive !== "stop") setPollEpoch((current) => current + 1);
        } else if (keepSnapshot) {
          setTenantsResult({
            state: "stale",
            subject: "tenants",
            warnings: [
              envelope.error?.message ?? "Tenant refresh failed; showing the last observed list.",
              ...(tenantAuthPollingBlocked.current
                ? [BROKER_POLLING_AUTH_STOP_NOTICE]
                : []),
            ],
          });
        } else {
          setTenants([]);
          tenantsLoaded.current = false;
          const result = deriveResult(envelope, "tenants");
          setTenantsResult({
            ...result,
            warnings: tenantAuthPollingBlocked.current
              ? [...result.warnings, BROKER_POLLING_AUTH_STOP_NOTICE]
              : result.warnings,
          });
        }
      } catch (err) {
        if (err instanceof BrokerReadSupersededError) return;
        if (sequence !== tenantRequestSequence.current || !eligibility.current.alive || eligibility.current.identity !== readIdentity) return;
        tenantBackoffAttempt.current += 1;
        if (keepSnapshot) {
          setTenantsResult({
            state: "stale",
            subject: "tenants",
            warnings: [err instanceof Error ? err.message : String(err)],
          });
        } else {
          setTenants([]);
          tenantsLoaded.current = false;
          setTenantsResult({
            state: "error",
            subject: "tenants",
            warnings: [err instanceof Error ? err.message : String(err)],
          });
        }
      }
    },
    [connectionId, configVersion, environmentFingerprint],
  );

  const fetchNamespaces = useCallback(
    async (tenant: string, refresh = false) => {
      if (!connectionId) return;
      const sequence = ++namespaceRequestSequence.current;
      const keepSnapshot = refresh && namespacesLoaded.current;
      setNamespacesResult(
        keepSnapshot
          ? { state: "stale", subject: "namespaces", warnings: ["Refreshing the namespace list…"] }
          : loadingResult("namespaces"),
      );
      try {
        const envelope = await withBrokerRead(brokerReadKey("broker_list_namespaces", { connectionId, configVersion, environmentFingerprint }, { tenant, refresh }), () => listNamespaces(connectionId, tenant, refresh), {
          eligible: () => eligibility.current.alive && eligibility.current.active && eligibility.current.identity === readIdentity && sequence === namespaceRequestSequence.current,
        });
        if (sequence !== namespaceRequestSequence.current || !eligibility.current.alive || eligibility.current.identity !== readIdentity) return;
        const directive = pollingDirective(envelope.error?.code);
        const wasAuthBlocked = namespaceAuthPollingBlocked.current;
        if (directive === "stop") namespaceAuthPollingBlocked.current = true;
        if (directive === "backoff") namespaceBackoffAttempt.current += 1;
        if (envelope.data !== undefined) {
          namespacesLoaded.current = true;
          setNamespaces(envelope.data);
          setNamespacesResult(deriveResult(envelope, "namespaces"));
          if (directive !== "stop") namespaceAuthPollingBlocked.current = false;
          if (directive !== "backoff") namespaceBackoffAttempt.current = 0;
          if (wasAuthBlocked && directive !== "stop") setPollEpoch((current) => current + 1);
        } else if (keepSnapshot) {
          setNamespacesResult({
            state: "stale",
            subject: "namespaces",
            warnings: [
              envelope.error?.message ?? "Namespace refresh failed; showing the last observed list.",
              ...(namespaceAuthPollingBlocked.current
                ? [BROKER_POLLING_AUTH_STOP_NOTICE]
                : []),
            ],
          });
        } else {
          setNamespaces([]);
          namespacesLoaded.current = false;
          const result = deriveResult(envelope, "namespaces");
          setNamespacesResult({
            ...result,
            warnings: namespaceAuthPollingBlocked.current
              ? [...result.warnings, BROKER_POLLING_AUTH_STOP_NOTICE]
              : result.warnings,
          });
        }
      } catch (err) {
        if (err instanceof BrokerReadSupersededError) return;
        if (sequence !== namespaceRequestSequence.current || !eligibility.current.alive || eligibility.current.identity !== readIdentity) return;
        namespaceBackoffAttempt.current += 1;
        if (keepSnapshot) {
          setNamespacesResult({
            state: "stale",
            subject: "namespaces",
            warnings: [err instanceof Error ? err.message : String(err)],
          });
        } else {
          setNamespaces([]);
          namespacesLoaded.current = false;
          setNamespacesResult({
            state: "error",
            subject: "namespaces",
            warnings: [err instanceof Error ? err.message : String(err)],
          });
        }
      }
    },
    [connectionId, configVersion, environmentFingerprint],
  );

  // A new (or cleared) connection invalidates whatever tenant/namespace was
  // selected against the old one — an id from `pulsar-conn` means nothing
  // once the active connection is `pulsar-conn-2`.
  useEffect(() => {
    setSelectedTenant(null);
    setSelectedNamespace(null);
    setTenants([]);
    setNamespaces([]);
    setNamespacesResult(null);
    tenantsLoaded.current = false;
    namespacesLoaded.current = false;
    tenantAuthPollingBlocked.current = false;
    namespaceAuthPollingBlocked.current = false;
    tenantBackoffAttempt.current = 0;
    namespaceBackoffAttempt.current = 0;
    tenantRequestSequence.current += 1;
    namespaceRequestSequence.current += 1;
    setTenantsResult(pageActive
      ? loadingResult("tenants")
      : { state: "stale", subject: "tenants", warnings: [BROKER_POLLING_ACTIVITY_NOTICE] });
    if (pageActive) void fetchTenants();
    // fetchTenants is recreated only when connectionId changes, so this
    // still runs exactly once per connection.
  }, [connectionId, environmentFingerprint, fetchTenants]);

  useEffect(() => {
    const wasPageActive = previousPageActive.current;
    previousPageActive.current = pageActive;
    if (!pageActive) {
      tenantRequestSequence.current += 1;
      namespaceRequestSequence.current += 1;
      if (tenantsLoaded.current) {
        setTenantsResult((current) => ({
          state: "stale",
          subject: "tenants",
          warnings: [
            ...current.warnings.filter((warning) => warning !== "Refreshing the tenant list…"),
            BROKER_POLLING_ACTIVITY_NOTICE,
          ],
        }));
      } else {
        setTenantsResult({
          state: "stale",
          subject: "tenants",
          warnings: [BROKER_POLLING_ACTIVITY_NOTICE],
        });
      }
      if (namespacesLoaded.current) {
        setNamespacesResult((current) => current
          ? {
              state: "stale",
              subject: "namespaces",
              warnings: [
                ...current.warnings.filter((warning) => warning !== "Refreshing the namespace list…"),
                BROKER_POLLING_ACTIVITY_NOTICE,
              ],
          }
          : current);
      } else if (selectedTenant) {
        setNamespacesResult({
          state: "stale",
          subject: "namespaces",
          warnings: [BROKER_POLLING_ACTIVITY_NOTICE],
        });
      }
      return;
    }
    if (!wasPageActive && connectionId) {
      // An auth stop is latched per independently-fetched chain. A healthy
      // chain may resume on reconnect, while the stopped chain remains
      // manual-recovery-only until credentials are fixed and Refresh is used.
      if (!tenantAuthPollingBlocked.current) {
        tenantBackoffAttempt.current = 0;
        void fetchTenants(true);
      }
      if (!namespaceAuthPollingBlocked.current && selectedTenant) {
        namespaceBackoffAttempt.current = 0;
        void fetchNamespaces(selectedTenant, true);
      }
    }
  }, [connectionId, fetchNamespaces, fetchTenants, pageActive, selectedTenant]);

  useEffect(() => {
    if (
      !pageActive
      || !connectionId
      || autoRefreshMs <= 0
      || (tenantAuthPollingBlocked.current && namespaceAuthPollingBlocked.current)
    ) return;
    let cancelled = false;
    let timer: number | undefined;
    const scheduleNext = () => {
      if (cancelled) return;
      const scheduledAttempt = Math.max(tenantBackoffAttempt.current, namespaceBackoffAttempt.current);
      timer = window.setTimeout(async () => {
        if (cancelled || (tenantAuthPollingBlocked.current && namespaceAuthPollingBlocked.current)) return;
        if (scheduledAttempt !== Math.max(tenantBackoffAttempt.current, namespaceBackoffAttempt.current)) {
          scheduleNext();
          return;
        }
        if (!tenantAuthPollingBlocked.current) await fetchTenants(true);
        if (
          !cancelled
          && !namespaceAuthPollingBlocked.current
          && selectedTenant
        ) {
          await fetchNamespaces(selectedTenant, true);
        }
        if (
          !cancelled
          && (!tenantAuthPollingBlocked.current || !namespaceAuthPollingBlocked.current)
        ) scheduleNext();
      }, pollingDelayMs(autoRefreshMs, scheduledAttempt));
    };
    scheduleNext();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [autoRefreshMs, connectionId, fetchNamespaces, fetchTenants, pageActive, pollEpoch, selectedTenant]);

  const selectTenant = useCallback(
    (tenant: string) => {
      setSelectedTenant(tenant);
      setSelectedNamespace(null);
      setNamespaces([]);
      namespacesLoaded.current = false;
      namespaceAuthPollingBlocked.current = false;
      namespaceBackoffAttempt.current = 0;
      setPollEpoch((current) => current + 1);
      if (pageActive) {
        void fetchNamespaces(tenant);
      } else {
        setNamespacesResult({
          state: "stale",
          subject: "namespaces",
          warnings: [BROKER_POLLING_ACTIVITY_NOTICE],
        });
      }
    },
    [fetchNamespaces, pageActive],
  );

  const selectNamespace = useCallback((namespace: string) => {
    setSelectedNamespace(namespace);
  }, []);

  const refresh = useCallback(() => {
    tenantAuthPollingBlocked.current = false;
    namespaceAuthPollingBlocked.current = false;
    tenantBackoffAttempt.current = 0;
    namespaceBackoffAttempt.current = 0;
    setPollEpoch((current) => current + 1);
    void fetchTenants(true);
    if (selectedTenant) void fetchNamespaces(selectedTenant, true);
  }, [fetchTenants, fetchNamespaces, selectedTenant]);

  const combined = combine(tenantsResult, namespacesResult);

  return {
    tenants,
    namespaces,
    selectedTenant,
    selectedNamespace,
    selectTenant,
    selectNamespace,
    state: combined.state,
    subjects: combined.subjects,
    warnings: combined.warnings,
    refresh,
  };
}
