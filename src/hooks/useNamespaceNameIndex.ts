// ⌘K's lazily warmed, name-only index of every namespace in scope (spec §3,
// Ruling D7: the current namespace is included, so a namespace switch needs no
// rebuild and the palette dedupes against the live list). It issues only the
// tenant, namespace and topic-name list reads (non-loading, Invariant 9), one
// namespace at a time. A complete index is cached per connection identity for
// NAME_INDEX_TTL_MS; a failed or partial build is shown with one sentence and
// never cached, so the next palette open retries (review 1d M5).
import { useEffect, useState } from "react";
import type { BrokerConnection, TopicName } from "@penguin/broker-contracts";
import { listNamespaces, listTenants } from "@/lib/broker-client";
import { listTopicNames } from "@/lib/broker-console-client";

export const MAX_INDEXED_NAMESPACES = 100;
export const NAME_INDEX_TTL_MS = 300_000;
export const NAME_INDEX_CAPPED_SENTENCE = `Only the first ${MAX_INDEXED_NAMESPACES} namespaces are searched.`;
export const NAME_INDEX_PARTIAL_SENTENCE = "Some namespaces were not indexed.";

export interface NameIndexState {
  names: TopicName[];
  warming: boolean;
  namespacesIndexed: number;
  /** The cap stopped the build before every namespace was listed. */
  capped: boolean;
  /** One sentence for a failed or partial build; the broker's words are in `detail`. */
  error: string | null;
  detail: string | null;
}

const EMPTY: NameIndexState = { names: [], warming: false, namespacesIndexed: 0, capped: false, error: null, detail: null };
const cache = new Map<string, NameIndexState & { builtAt: number }>();
const fresh = (entry: (NameIndexState & { builtAt: number }) | undefined) =>
  !!entry && (entry.warming || Date.now() - entry.builtAt < NAME_INDEX_TTL_MS);
// Every mounted palette for an identity listens to that identity's build, so a
// palette reopened while the index is still warming sees it finish (re-review R2).
const listeners = new Map<string, Set<(state: NameIndexState) => void>>();
const emit = (identity: string, next: NameIndexState) => listeners.get(identity)?.forEach((listener) => listener(next));

/** A call that throws is a partial-build warning like an envelope error, not the end of the scan. */
async function guarded<T>(gaps: string[], call: () => Promise<T>): Promise<T | null> {
  try { return await call(); } catch (error) { gaps.push(error instanceof Error ? error.message : String(error)); return null; }
}

async function build(connectionId: string, publish: (state: NameIndexState, keep: boolean) => void) {
  const names: TopicName[] = [];
  const gaps: string[] = [];
  let indexed = 0;
  let capped = false;
  const snapshot = (warming: boolean): NameIndexState => ({ ...EMPTY, names: [...names], warming, namespacesIndexed: indexed, capped });
  try {
    const tenants = await guarded(gaps, () => listTenants(connectionId));
    if (tenants && !tenants.data) gaps.push(tenants.error?.message ?? "Tenants are unavailable.");
    gaps.push(...(tenants?.warnings ?? []));
    scan: for (const tenant of tenants?.data ?? []) {
      const namespaces = await guarded(gaps, () => listNamespaces(connectionId, tenant.name));
      if (namespaces && !namespaces.data) gaps.push(namespaces.error?.message ?? `Namespaces of ${tenant.name} are unavailable.`);
      gaps.push(...(namespaces?.warnings ?? []));
      for (const namespace of namespaces?.data ?? []) {
        if (indexed >= MAX_INDEXED_NAMESPACES) { capped = true; break scan; }
        const result = await guarded(gaps, () => listTopicNames(connectionId, namespace.tenant, namespace.name, true));
        if (result && !result.data) gaps.push(result.error?.message ?? `${namespace.full} could not be listed.`);
        gaps.push(...(result?.warnings ?? []));
        names.push(...(result?.data ?? []));
        indexed += 1;
        publish(snapshot(true), true);
      }
    }
    const unique = [...new Set(gaps)];
    publish({ ...snapshot(false), error: unique.length ? NAME_INDEX_PARTIAL_SENTENCE : null, detail: unique.length ? unique.join(" ") : null }, unique.length === 0);
  } catch (error) {
    publish({ ...snapshot(false), error: NAME_INDEX_PARTIAL_SENTENCE, detail: error instanceof Error ? error.message : String(error) }, false);
  }
}

export function useNamespaceNameIndex(connection: BrokerConnection | null, enabled: boolean): NameIndexState {
  const identity = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;
  const connectionId = connection?.id ?? null;
  const [state, setState] = useState<NameIndexState>(() => (identity && fresh(cache.get(identity)) && cache.get(identity)) || EMPTY);
  useEffect(() => {
    if (!identity || !connectionId) { setState(EMPTY); return; }
    let subscribers = listeners.get(identity);
    if (!subscribers) { subscribers = new Set(); listeners.set(identity, subscribers); }
    const listener = (next: NameIndexState) => setState(next);
    subscribers.add(listener);
    const unsubscribe = () => { subscribers!.delete(listener); };
    const cached = cache.get(identity);
    if (fresh(cached)) { setState(cached!); return unsubscribe; }
    setState(EMPTY);
    if (!enabled) return unsubscribe;
    // The build outlives the palette that started it; it publishes to the
    // cache and to whichever palettes are mounted when each step lands.
    const publish = (next: NameIndexState, keep: boolean) => {
      if (keep) cache.set(identity, { ...next, builtAt: Date.now() });
      else cache.delete(identity);
      emit(identity, next);
    };
    publish({ ...EMPTY, warming: true }, true);
    void build(connectionId, publish);
    return unsubscribe;
  }, [identity, connectionId, enabled]);
  return state;
}

/** Test-only: forget cached indexes between isolated suites. */
export function resetNamespaceNameIndexForTests(): void { cache.clear(); listeners.clear(); }
