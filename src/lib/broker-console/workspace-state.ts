// Persisted console UI metadata (spec §3: tabs keep their tab, scroll and
// filters; restored tabs are name-only until activated). Only bounded UI
// metadata is stored — never observations, payloads, credentials or a
// session id. Version 1 (the five-destination workspace) is migrated once.
// Parsing is pure: it issues no topic IPC, so restored tabs read nothing
// until the user activates them.
import { MAX_BROKER_TABS, boundedNumber, object, text, unique } from "@/lib/broker-validate";
import { APP_VALUE_KEYS } from "@/lib/persistence-keys";
import {
  brokerTargetKey, parseBrokerTopicRef, parseBrokerWorkspace,
  type BrokerRecentResource, type BrokerTopicRef,
} from "@/lib/broker-workspace";

export type ConsoleDestination = "topics" | "subscriptions" | "connections";
export type WorkspaceTab = "overview" | "messages" | "subscriptions" | "producers" | "config";
export const WORKSPACE_TABS: readonly WorkspaceTab[] = ["overview", "messages", "subscriptions", "producers", "config"];
export type TopicsSortColumn = "name" | "partitions" | "backlog" | "rateIn" | "rateOut" | "subscriptions" | "producers" | "consumers" | "storage";
const SORT_COLUMNS: readonly TopicsSortColumn[] = ["name", "partitions", "backlog", "rateIn", "rateOut", "subscriptions", "producers", "consumers", "storage"];

export interface TopicsFilters { text: string; problemsOnly: boolean; kind: "all" | "persistent" | "non-persistent"; favoritesOnly: boolean; sort: { column: TopicsSortColumn; direction: "asc" | "desc" } }
export interface ConsoleScope { connectionId: string; tenant: string; namespace: string; filters: TopicsFilters; subscriptionsProblemsOnly: boolean }
export interface ConsoleTopicTab { target: BrokerTopicRef; tab: WorkspaceTab; scrollTop: number }
export interface ConsoleWorkspaceMetadata {
  version: 2; destination: ConsoleDestination; scopes: ConsoleScope[]; tabs: ConsoleTopicTab[]; activeTabKey: string | null;
  favorites: BrokerTopicRef[]; recents: BrokerRecentResource[]; density: "compact" | "comfortable"; ageThresholdMs: Record<string, number>;
}

export const CONSOLE_WORKSPACE_KEY = APP_VALUE_KEYS.brokerConsoleWorkspace;
export const MAX_CONSOLE_TABS = MAX_BROKER_TABS;
export const DEFAULT_AGE_THRESHOLD_MS = 300_000;
export const MIN_AGE_THRESHOLD_MS = 30_000;
export const MAX_AGE_THRESHOLD_MS = 86_400_000;
const MAX_SERIALIZED_LENGTH = 2_000_000;
const MAX_SCOPES = 32;
const MAX_SCROLL = 10_000_000;
export const DEFAULT_TOPICS_FILTERS: TopicsFilters = { text: "", problemsOnly: false, kind: "all", favoritesOnly: false, sort: { column: "name", direction: "asc" } };
const DESTINATIONS: readonly ConsoleDestination[] = ["topics", "subscriptions", "connections"];

export function emptyConsoleWorkspace(): ConsoleWorkspaceMetadata {
  return { version: 2, destination: "topics", scopes: [], tabs: [], activeTabKey: null, favorites: [], recents: [], density: "compact", ageThresholdMs: {} };
}

function parseFilters(value: unknown): TopicsFilters {
  const row = object(value);
  if (!row) return { ...DEFAULT_TOPICS_FILTERS, sort: { ...DEFAULT_TOPICS_FILTERS.sort } };
  const sort = object(row.sort);
  return {
    text: typeof row.text === "string" ? row.text.slice(0, 512) : "",
    problemsOnly: row.problemsOnly === true,
    kind: row.kind === "persistent" || row.kind === "non-persistent" ? row.kind : "all",
    favoritesOnly: row.favoritesOnly === true,
    sort: {
      column: SORT_COLUMNS.includes(sort?.column as TopicsSortColumn) ? (sort!.column as TopicsSortColumn) : "name",
      direction: sort?.direction === "desc" ? "desc" : "asc",
    },
  };
}

function parseTabs(value: unknown): ConsoleTopicTab[] {
  const rows = Array.isArray(value) ? value.slice(0, 200) : [];
  return unique(rows.flatMap((item): ConsoleTopicTab[] => {
    const row = object(item);
    const target = parseBrokerTopicRef(row?.target);
    if (!row || !target) return [];
    return [{ target, tab: WORKSPACE_TABS.includes(row.tab as WorkspaceTab) ? (row.tab as WorkspaceTab) : "overview", scrollTop: boundedNumber(row.scrollTop, MAX_SCROLL) }];
  }), (tab) => brokerTargetKey(tab.target), MAX_CONSOLE_TABS);
}

const V1_SECTION_TO_TAB: Record<string, WorkspaceTab> = {
  overview: "overview", messages: "messages", subscriptions: "subscriptions", consumers: "subscriptions", metrics: "overview", configuration: "config",
};

function migrateV1(legacy: string): ConsoleWorkspaceMetadata {
  const v1 = parseBrokerWorkspace(legacy);
  const kept = v1.tabs.slice(0, MAX_CONSOLE_TABS);
  if (v1.activeTabKey && !kept.some((tab) => brokerTargetKey(tab.target) === v1.activeTabKey)) v1.activeTabKey = null;
  return {
    ...emptyConsoleWorkspace(),
    tabs: v1.tabs.slice(0, MAX_CONSOLE_TABS).map((tab) => ({ target: tab.target, tab: V1_SECTION_TO_TAB[tab.section] ?? "overview", scrollTop: tab.scrollTop })),
    activeTabKey: v1.activeTabKey,
    favorites: v1.favorites,
    recents: v1.recents,
  };
}

export function parseConsoleWorkspace(serialized: string | null | undefined, legacy: string | null = null): ConsoleWorkspaceMetadata {
  let row: Record<string, unknown> | null = null;
  if (serialized) {
    try { row = serialized.length <= MAX_SERIALIZED_LENGTH ? object(JSON.parse(serialized)) : null; } catch { row = null; }
  }
  // A missing, corrupt, oversize or wrong-version v2 value falls back to v1.
  if (!row || row.version !== 2) return legacy ? migrateV1(legacy) : emptyConsoleWorkspace();
  return sanitizeV2(row);
}

function sanitizeV2(row: Record<string, unknown>): ConsoleWorkspaceMetadata {
  const tabs = parseTabs(row.tabs);
  const refs = (value: unknown) => (Array.isArray(value) ? value.slice(0, 200).map(parseBrokerTopicRef).filter((r): r is BrokerTopicRef => r !== null) : []);
  // Scopes are ordered least- to most-recently saved; the newest MAX_SCOPES win.
  const scopes = unique((Array.isArray(row.scopes) ? row.scopes.slice(-64) : []).flatMap((item): ConsoleScope[] => {
    const scope = object(item);
    if (!scope || !text(scope.connectionId, 512) || !text(scope.tenant, 1024) || !text(scope.namespace, 1024)) return [];
    return [{ connectionId: scope.connectionId, tenant: scope.tenant, namespace: scope.namespace, filters: parseFilters(scope.filters), subscriptionsProblemsOnly: scope.subscriptionsProblemsOnly !== false }];
  }), (scope) => scope.connectionId, 64).slice(-MAX_SCOPES);
  const thresholds = object(row.ageThresholdMs) ?? {};
  return {
    version: 2,
    destination: DESTINATIONS.includes(row.destination as ConsoleDestination) ? (row.destination as ConsoleDestination) : "topics",
    scopes,
    tabs,
    activeTabKey: typeof row.activeTabKey === "string" && tabs.some((tab) => brokerTargetKey(tab.target) === row.activeTabKey) ? row.activeTabKey : null,
    favorites: unique(refs(row.favorites), brokerTargetKey, 100),
    recents: unique((Array.isArray(row.recents) ? row.recents.slice(0, 200) : []).flatMap((item): BrokerRecentResource[] => {
      const recent = object(item);
      const target = parseBrokerTopicRef(recent?.target);
      return recent && target ? [{ target, lastOpenedAt: boundedNumber(recent.lastOpenedAt, Number.MAX_SAFE_INTEGER) }] : [];
    }), (recent) => brokerTargetKey(recent.target), 50),
    density: row.density === "comfortable" ? "comfortable" : "compact",
    ageThresholdMs: Object.fromEntries(Object.entries(thresholds).filter(([key, value]) =>
      text(key, 512) && typeof value === "number" && value >= MIN_AGE_THRESHOLD_MS && value <= MAX_AGE_THRESHOLD_MS).slice(0, 64)) as Record<string, number>,
  };
}

/** Serialization passes through the parser whitelist. If the result would
 * exceed the size the parser accepts, least-recently-saved scopes and then the
 * oldest tabs are trimmed rather than discarding the whole workspace. */
export function serializeConsoleWorkspace(metadata: ConsoleWorkspaceMetadata, maxLength = MAX_SERIALIZED_LENGTH): string {
  let current = sanitizeV2(object(JSON.parse(JSON.stringify(metadata))) ?? {});
  let out = JSON.stringify(current);
  while (out.length > maxLength && (current.scopes.length > 0 || current.tabs.length > 0)) {
    if (current.scopes.length > 0) current = { ...current, scopes: current.scopes.slice(1) };
    else {
      const tabs = current.tabs.slice(1);
      current = { ...current, tabs, activeTabKey: tabs.some((tab) => brokerTargetKey(tab.target) === current.activeTabKey) ? current.activeTabKey : null };
    }
    out = JSON.stringify(current);
  }
  return out.length > maxLength ? JSON.stringify(emptyConsoleWorkspace()) : out;
}

export function scopeFor(metadata: ConsoleWorkspaceMetadata, connection: { id: string; defaultTenant: string; defaultNamespace: string }): ConsoleScope {
  return metadata.scopes.find((scope) => scope.connectionId === connection.id)
    ?? { connectionId: connection.id, tenant: connection.defaultTenant, namespace: connection.defaultNamespace, filters: { ...DEFAULT_TOPICS_FILTERS, sort: { ...DEFAULT_TOPICS_FILTERS.sort } }, subscriptionsProblemsOnly: true };
}

export function withScope(metadata: ConsoleWorkspaceMetadata, scope: ConsoleScope): ConsoleWorkspaceMetadata {
  // The saved scope moves to the end (most recent); overflow evicts from the front.
  return { ...metadata, scopes: [...metadata.scopes.filter((row) => row.connectionId !== scope.connectionId), scope].slice(-MAX_SCOPES) };
}

export function ageThresholdFor(metadata: ConsoleWorkspaceMetadata, connectionId: string): number {
  return Object.prototype.hasOwnProperty.call(metadata.ageThresholdMs, connectionId) ? metadata.ageThresholdMs[connectionId] : DEFAULT_AGE_THRESHOLD_MS;
}

export const WORKSPACE_WRITE_DELAY_MS = 400;
export const SCROLL_SETTLE_MS = 1000;
/** Upper bound on how long a pending change may be postponed by newer ones. */
export const WORKSPACE_MAX_WAIT_MS = 5000;

export interface WorkspaceWriter {
  /** Debounced write for ordinary changes (tab, filters, density). */
  save(metadata: ConsoleWorkspaceMetadata): void;
  /** Scroll position is written only once scrolling has settled. */
  saveScroll(metadata: ConsoleWorkspaceMetadata): void;
  flush(): void;
  cancel(): void;
}

/** Debounces app_kv writes: the latest state wins and nothing is written per
 * scroll tick, but a pending change is never postponed past the max wait. A
 * failed write (thrown or rejected) keeps the state pending for the next
 * change or flush. */
export function createWorkspaceWriter(write: (key: string, value: string) => void | Promise<unknown>): WorkspaceWriter {
  let pending: ConsoleWorkspaceMetadata | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pendingSince = 0;
  const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const restore = (metadata: ConsoleWorkspaceMetadata) => { if (pending === null) { pending = metadata; pendingSince = Date.now(); } };
  const flush = () => {
    clear();
    if (!pending) return;
    const metadata = pending;
    pending = null;
    try {
      const result = write(CONSOLE_WORKSPACE_KEY, serializeConsoleWorkspace(metadata));
      if (result && typeof (result as Promise<unknown>).then === "function") (result as Promise<unknown>).catch(() => restore(metadata));
    } catch { restore(metadata); }
  };
  const schedule = (metadata: ConsoleWorkspaceMetadata, delay: number) => {
    if (pending === null) pendingSince = Date.now();
    pending = metadata;
    clear();
    timer = setTimeout(flush, Math.max(0, Math.min(delay, pendingSince + WORKSPACE_MAX_WAIT_MS - Date.now())));
  };
  return {
    save: (metadata) => schedule(metadata, WORKSPACE_WRITE_DELAY_MS),
    saveScroll: (metadata) => schedule(metadata, SCROLL_SETTLE_MS),
    flush,
    cancel: () => { clear(); pending = null; },
  };
}

export interface ConsoleConnectionRevision { id: string; configVersion: number; environmentFingerprint: string }

/** A favourite or recent names a topic of a connection in one environment;
 *  editing the connection (a new configVersion) does not change which topic
 *  it is (I1, Ruling H1). Tabs stay revision-bound (`brokerTargetKey`). */
export function topicIdentityKey(ref: BrokerTopicRef): string {
  return JSON.stringify([ref.connectionId, ref.environmentFingerprint, ref.fullName]);
}

/** Drops tabs whose connection no longer exists or whose revision changed
 * (they can never be activated again). Favorites and recents stay while their
 * connection exists, as v1's reconcile did; when its environment is unchanged
 * they are re-stamped to its current configVersion, and entries that then
 * name the same topic are merged (the first wins). Returns the same object
 * when nothing changes. */
export function reconcileConsoleWorkspace(metadata: ConsoleWorkspaceMetadata, connections: readonly ConsoleConnectionRevision[]): ConsoleWorkspaceMetadata {
  const live = (ref: BrokerTopicRef) => connections.some((row) =>
    row.id === ref.connectionId && row.configVersion === ref.configVersion && row.environmentFingerprint === ref.environmentFingerprint);
  const restamp = (ref: BrokerTopicRef): BrokerTopicRef[] => {
    const row = connections.find((connection) => connection.id === ref.connectionId);
    if (!row) return [];
    return row.environmentFingerprint === ref.environmentFingerprint && row.configVersion !== ref.configVersion ? [{ ...ref, configVersion: row.configVersion }] : [ref];
  };
  const tabs = metadata.tabs.filter((tab) => live(tab.target));
  const favorites = unique(metadata.favorites.flatMap(restamp), topicIdentityKey, 100);
  const recents = unique(metadata.recents.flatMap((recent) => restamp(recent.target).map((target) => (target === recent.target ? recent : { ...recent, target }))),
    (recent) => topicIdentityKey(recent.target), 50);
  const same = <T>(next: readonly T[], previous: readonly T[]) => next.length === previous.length && next.every((row, index) => row === previous[index]);
  if (tabs.length === metadata.tabs.length && same(favorites, metadata.favorites) && same(recents, metadata.recents)) return metadata;
  const activeTabKey = tabs.some((tab) => brokerTargetKey(tab.target) === metadata.activeTabKey) ? metadata.activeTabKey : null;
  return { ...metadata, tabs, favorites, recents, activeTabKey };
}
