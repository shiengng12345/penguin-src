export type BrokerDestination = "dashboard" | "explorer" | "playground" | "diagnostics" | "connections";
export type TopicInspectorSection = "overview" | "messages" | "subscriptions" | "consumers" | "metrics" | "configuration";
export interface BrokerTopicRef {
  connectionId: string; configVersion: number; environmentFingerprint: string;
  fullName: string; tenant: string; namespace: string; shortName: string; persistent: boolean;
}
export interface BrokerWorkspaceApi {
  destination: BrokerDestination;
  setDestination(value: BrokerDestination): void;
  openTopic(topic: BrokerTopicRef): void;
  openPlayground(topic: BrokerTopicRef): void;
}
export interface BrokerTopicTab { target: BrokerTopicRef; section: TopicInspectorSection; scrollTop: number; }
export interface BrokerRecentResource { target: BrokerTopicRef; lastOpenedAt: number; }
export interface BrokerExplorerQuery { tenant: string; namespace: string; persistent: boolean; search: string; offset: number; }
export interface BrokerExplorerUiState {
  identity: [string, number, string]; expandedTopics: string[]; expandedTenants: string[]; expandedNamespaces: [string, string][];
  parentOffsets: {branch:string;offset:number}[];
  queries: BrokerExplorerQuery[]; selectedNamespace: [string, string] | null; scrollTop: number;
}
export function emptyBrokerExplorer(identity: [string, number, string]): BrokerExplorerUiState {
  return { identity, expandedTopics: [], expandedTenants: [], expandedNamespaces: [], parentOffsets: [], queries: [], selectedNamespace: null, scrollTop: 0 };
}
export function parseBrokerExplorer(value: unknown): BrokerExplorerUiState | null {
  const row = object(value); const id = row?.identity;
  if (!row || !Array.isArray(id) || !text(id[0],512) || !Number.isSafeInteger(id[1]) || id[1]<1 || !text(id[2],512)) return null;
  const pair = (v: unknown): v is [string,string] => Array.isArray(v) && v.length===2 && text(v[0],1024) && text(v[1],1024);
  const expandedTenants = unique((Array.isArray(row.expandedTenants)?row.expandedTenants.slice(0,128):[]).filter((v):v is string=>text(v,1024)),v=>v,64);
  const expandedNamespaces = unique((Array.isArray(row.expandedNamespaces)?row.expandedNamespaces.slice(0,128):[]).filter(pair),v=>JSON.stringify(v),64);
  const queries = unique((Array.isArray(row.queries)?row.queries.slice(0,128):[]).flatMap((v):BrokerExplorerQuery[]=>{
    const q=object(v); if(!q || !text(q.tenant,1024) || !text(q.namespace,1024) || typeof q.persistent!=="boolean") return [];
    return [{tenant:q.tenant,namespace:q.namespace,persistent:q.persistent,search:typeof q.search==="string"?q.search.slice(0,8192):"",offset:Math.floor(boundedNumber(q.offset,10_000_000)/25)*25}];
  }),v=>JSON.stringify([v.tenant,v.namespace,v.persistent]),64);
  const parentOffsets=unique((Array.isArray(row.parentOffsets)?row.parentOffsets.slice(0,128):[]).flatMap((v):{branch:string;offset:number}[]=>{const p=object(v);return p&&text(p.branch,2048)?[{branch:p.branch,offset:Math.floor(boundedNumber(p.offset,10_000_000)/250)*250}]:[];}),v=>v.branch,64);
  return {identity:[id[0],id[1],id[2]],parentOffsets,expandedTopics:unique((Array.isArray(row.expandedTopics)?row.expandedTopics.slice(0,128):[]).filter((v):v is string=>text(v,8192)),v=>v,64),expandedTenants,expandedNamespaces,queries,selectedNamespace:pair(row.selectedNamespace)?row.selectedNamespace:null,scrollTop:boundedNumber(row.scrollTop,10_000_000)};
}
export function parseBrokerFullTopicName(connection: BrokerConnectionRevision, fullName: string): BrokerTopicRef | null {
  // Deliberately avoid URL: names after the first two slashes are opaque.
  const match=/^(persistent|non-persistent):\/\/([^/]+)\/([^/]+)\/(.+)$/s.exec(fullName);
  return match ? parseBrokerTopicRef({connectionId:connection.id,configVersion:connection.configVersion,environmentFingerprint:connection.environmentFingerprint,fullName,tenant:match[2],namespace:match[3],shortName:match[4],persistent:match[1]==="persistent"}) : null;
}

export interface BrokerWorkspaceMetadata {
  explorers: BrokerExplorerUiState[];
  version: 1; destination: BrokerDestination; tabs: BrokerTopicTab[]; activeTabKey: string | null;
  favorites: BrokerTopicRef[]; recents: BrokerRecentResource[]; explorerWidth: number;
  playgroundTarget: BrokerTopicRef | null;
}
export const BROKER_WORKSPACE_KEY = "broker.workspace.v1";
export const BROKER_WORKSPACE_LIMITS = { tabs: 12, recents: 50, favorites: 100, branchPages: 64, metricSamples: 60 } as const;
export const BROKER_EXPLORER_WIDTH = { min: 200, max: 480, default: 280 } as const;
export const BROKER_DESTINATIONS: readonly BrokerDestination[] = ["dashboard", "explorer", "playground", "diagnostics", "connections"];
export const BROKER_INSPECTOR_SECTIONS: readonly TopicInspectorSection[] = ["overview", "messages", "subscriptions", "consumers", "metrics", "configuration"];

export function brokerTargetKey(ref: BrokerTopicRef): string {
  return JSON.stringify([ref.connectionId, ref.configVersion, ref.environmentFingerprint, ref.fullName, ref.persistent, ref.tenant, ref.namespace, ref.shortName]);
}
export function emptyBrokerWorkspace(): BrokerWorkspaceMetadata {
  return { version: 1, destination: "dashboard", tabs: [], activeTabKey: null, favorites: [], recents: [], explorerWidth: 236, playgroundTarget: null, explorers: [] };
}
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
/** Whitelist fields and preserve opaque topic segments (including slashes).
 * No URL normalization, payload, credentials, tokens or evidence are accepted. */
export function parseBrokerTopicRef(value: unknown): BrokerTopicRef | null {
  const row = object(value);
  if (!row || !text(row.connectionId, 512) || !text(row.environmentFingerprint, 512)
    || !Number.isSafeInteger(row.configVersion) || Number(row.configVersion) < 1
    || !text(row.fullName, 8192) || !text(row.shortName, 8192) || !text(row.tenant, 1024) || !text(row.namespace, 1024)
    || typeof row.persistent !== "boolean") return null;
  if (row.fullName !== `${row.persistent ? "persistent" : "non-persistent"}://${row.tenant}/${row.namespace}/${row.shortName}`) return null;
  return { connectionId: row.connectionId, configVersion: Number(row.configVersion), environmentFingerprint: row.environmentFingerprint,
    fullName: row.fullName, tenant: row.tenant, namespace: row.namespace, shortName: row.shortName, persistent: row.persistent };
}
export function clampBrokerExplorerWidth(value: number): number {
  return Number.isFinite(value) ? Math.round(Math.max(200, Math.min(480, value))) : 280;
}
function boundedNumber(value: unknown, max: number, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : fallback;
}
function unique<T>(rows: T[], key: (row: T) => string, limit: number): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => { const id = key(row); if (seen.has(id) || seen.size >= limit) return false; seen.add(id); return true; });
}
export function parseBrokerWorkspace(serialized: string | null | undefined): BrokerWorkspaceMetadata {
  const empty = emptyBrokerWorkspace();
  if (!serialized || serialized.length > 2_000_000) return empty;
  let row: Record<string, unknown> | null;
  try { row = object(JSON.parse(serialized)); } catch { return empty; }
  if (!row || row.version !== 1) return empty;
  const refs = (value: unknown) => Array.isArray(value) ? value.slice(0, 200).map(parseBrokerTopicRef).filter((ref): ref is BrokerTopicRef => ref !== null) : [];
  const tabs = unique((Array.isArray(row.tabs) ? row.tabs.slice(0, 200) : []).flatMap((value): BrokerTopicTab[] => {
    const tab = object(value); const target = parseBrokerTopicRef(tab?.target);
    return tab && target ? [{ target, section: BROKER_INSPECTOR_SECTIONS.includes(tab.section as TopicInspectorSection) ? tab.section as TopicInspectorSection : "overview", scrollTop: boundedNumber(tab.scrollTop, 10_000_000) }] : [];
  }), (tab) => brokerTargetKey(tab.target), 12);
  const recents = unique((Array.isArray(row.recents) ? row.recents.slice(0, 200) : []).flatMap((value): BrokerRecentResource[] => {
    const recent = object(value); const target = parseBrokerTopicRef(recent?.target);
    return recent && target ? [{ target, lastOpenedAt: boundedNumber(recent.lastOpenedAt, Number.MAX_SAFE_INTEGER) }] : [];
  }), (recent) => brokerTargetKey(recent.target), 50);
  const explorers=unique((Array.isArray(row.explorers)?row.explorers.slice(0,24):[]).map(parseBrokerExplorer).filter((v):v is BrokerExplorerUiState=>!!v),v=>JSON.stringify(v.identity),12);
  return { explorers, version: 1, destination: BROKER_DESTINATIONS.includes(row.destination as BrokerDestination) ? row.destination as BrokerDestination : "dashboard", tabs,
    activeTabKey: typeof row.activeTabKey === "string" && tabs.some((tab) => brokerTargetKey(tab.target) === row.activeTabKey) ? row.activeTabKey : tabs[0] ? brokerTargetKey(tabs[0].target) : null,
    favorites: unique(refs(row.favorites), brokerTargetKey, 100), recents,
    explorerWidth: clampBrokerExplorerWidth(typeof row.explorerWidth === "number" ? row.explorerWidth : 236), playgroundTarget: parseBrokerTopicRef(row.playgroundTarget) };
}
/** Serialization always passes through the explicit parser whitelist. */
export function serializeBrokerWorkspace(metadata: BrokerWorkspaceMetadata): string {
  return JSON.stringify(parseBrokerWorkspace(JSON.stringify(metadata)));
}
export interface BrokerConnectionRevision { id: string; configVersion: number; environmentFingerprint: string; }
export function reconcileBrokerWorkspace(metadata: BrokerWorkspaceMetadata, connections: readonly BrokerConnectionRevision[]): BrokerWorkspaceMetadata {
  const valid = (ref: BrokerTopicRef) => connections.some((conn) => conn.id === ref.connectionId && conn.configVersion === ref.configVersion && conn.environmentFingerprint === ref.environmentFingerprint);
  const exists = (ref: BrokerTopicRef) => connections.some((conn) => conn.id === ref.connectionId);
  // Favorites/recents remain identity references after revision drift so the
  // Explorer can explain/revalidate them; deleted connections are removed.
  return parseBrokerWorkspace(JSON.stringify({ ...metadata, explorers: metadata.explorers.filter(ui=>connections.some(c=>JSON.stringify([c.id,c.configVersion,c.environmentFingerprint])===JSON.stringify(ui.identity))), tabs: metadata.tabs.filter((tab) => valid(tab.target)), favorites: metadata.favorites.filter(exists), recents: metadata.recents.filter((recent) => exists(recent.target)), playgroundTarget: metadata.playgroundTarget && valid(metadata.playgroundTarget) ? metadata.playgroundTarget : null }));
}

/** Workspace-owned, memory-only LRU. Topic slots include Observe/auth state and
 * at most 60 metric samples. Branch entries are independently capped at 64
 * request pages; Explorer owns the bounded page DTO and never bulk-prefetches. */
export class BrokerRuntimeCache {
  private readonly topics = new Map<string, unknown>();
  private readonly branches = new Map<string, unknown>();
  constructor(private readonly topicLimit = 12, private readonly branchLimit = 64) {}
  private get<T>(map: Map<string, unknown>, key: string): T | undefined {
    if (!map.has(key)) return undefined;
    const value = map.get(key); map.delete(key); map.set(key, value); return value as T;
  }
  private set(map: Map<string, unknown>, key: string, value: unknown, limit: number): void {
    map.delete(key); map.set(key, value);
    while (map.size > Math.max(0, limit)) map.delete(map.keys().next().value!);
  }
  getTopic<T = unknown>(ref: BrokerTopicRef): T | undefined { return this.get<T>(this.topics, brokerTargetKey(ref)); }
  setTopic(ref: BrokerTopicRef, value: unknown): void { this.set(this.topics, brokerTargetKey(ref), value, this.topicLimit); }
  deleteTopic(ref: BrokerTopicRef): void { this.topics.delete(brokerTargetKey(ref)); }
  getBranch<T = unknown>(key: string): T | undefined { return this.get<T>(this.branches, key); }
  setBranch(key: string, value: unknown): void { this.set(this.branches, key, value, this.branchLimit); }
  clearBranches(): void { this.branches.clear(); }
  prune(refs: readonly BrokerTopicRef[]): void {
    const keep = new Set(refs.map(brokerTargetKey));
    for (const key of this.topics.keys()) if (!keep.has(key)) this.topics.delete(key);
  }
}
