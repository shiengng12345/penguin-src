// One-way carry-over of the old Client's open tabs into the Client workbench, the first time it opens. The old tabs
// (APP_VALUE_KEYS.tabs / activeTab) are read, never changed or removed: the old request UI still reads them. The new
// tabs are written under their own key, so this runs once (a later start finds that key and does nothing).
// REST tabs stay where they are: REST is its own module.
import type { ClientCallRecord, ClientPinnedPackage, ClientProtocol, ClientRequestDefinition } from "@/workbench/client/clientApi";
import { bodyForEditor } from "@/workbench/client/clientAssist";
import { pairChoice } from "@/workbench/client/environmentPair";
import { listedEnvironments, siteOf, type EnvironmentLists } from "@/workbench/client/penguinEnvironments";
import { emptyDefinition, loadTabs, saveTabs, servicePathFor, type RequestTab, type TabStorage, type TabsState } from "@/workbench/client/clientTabs";
import { APP_VALUE_KEYS } from "./persistence-keys";

/** The old tab as it was stored (src/lib/store-types.ts RequestTab), read defensively. */
interface LegacyTab {
  id?: unknown;
  protocolTab?: unknown;
  transport?: unknown;
  targetUrl?: unknown;
  pathOverride?: unknown;
  requestBody?: unknown;
  metadata?: unknown;
  selectedPackage?: unknown;
  selectedService?: unknown;
  selectedMethod?: { fullName?: unknown; name?: unknown } | null;
  response?: { status?: unknown; statusCode?: unknown; body?: unknown; headers?: unknown; duration?: unknown; error?: unknown; bodyTruncated?: unknown } | null;
}

export interface LegacyContext {
  packages: readonly ClientPinnedPackage[];
  lists: EnvironmentLists;
  /** The old Client's active environment id, per protocol. */
  activeEnvironmentIds: Partial<Record<ClientProtocol, string | null>>;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const PROTOCOLS: readonly ClientProtocol[] = ["grpc-web", "grpc", "sdk"];
const RECORD_PROTOCOL: Record<ClientProtocol, string> = { "grpc-web": "GRPC_WEB", grpc: "GRPC", sdk: "SDK" };

/** The tab's environment: the old Client's active one for the tab's protocol, as a pair on the one site. */
export function legacyEnvironmentChoice(protocol: ClientProtocol, context: LegacyContext): string | null {
  const id = context.activeEnvironmentIds[protocol];
  const stored = id ? context.lists[protocol].find((environment) => environment.id === id) : undefined;
  if (!stored) return null;
  const site = siteOf(stored);
  // An environment without a site is listed nowhere, so the tab keeps no environment.
  const listed = site ? listedEnvironments(context.lists, site).find((candidate) => candidate.name.toLowerCase() === stored.name.trim().toLowerCase()) : undefined;
  return listed ? pairChoice({ site: listed.site, environment: listed.code }) : null;
}

/** A native gRPC tab's `{{URL}}` is the gRPC list's address, which the Client names GRPC_URL. */
export function legacyUrl(protocol: ClientProtocol, url: string): string {
  return protocol === "grpc" ? url.replace(/\{\{\s*URL\s*\}\}/gi, "{{ GRPC_URL }}") : url;
}

export function legacyTab(tab: LegacyTab, context: LegacyContext): RequestTab | null {
  const protocol = PROTOCOLS.find((candidate) => candidate === tab.protocolTab);
  if (!protocol || typeof tab.id !== "string") return null;
  const name = text(tab.selectedPackage);
  const version = context.packages.find((pkg) => pkg.protocol === protocol && pkg.package.name === name)?.package.version ?? "";
  const fullName = text(tab.selectedMethod?.fullName);
  const transport = protocol === "grpc-web" && tab.transport === "connect" ? "connect" : undefined;
  const metadata = Array.isArray(tab.metadata)
    ? (tab.metadata as Array<Record<string, unknown>>).filter((entry) => typeof entry?.key === "string").map((entry) => ({ key: text(entry.key), value: text(entry.value), enabled: entry.enabled !== false }))
    : emptyDefinition(protocol).metadata;
  const base = emptyDefinition(protocol);
  const path = typeof tab.pathOverride === "string" ? tab.pathOverride : fullName ? servicePathFor(fullName, transport ?? "grpc-web") : undefined;
  const parts = fullName.split(".");
  const definition: ClientRequestDefinition = {
    ...base,
    package: { name, version },
    url: legacyUrl(protocol, text(tab.targetUrl) || base.url),
    body: bodyForEditor(text(tab.requestBody) || "{}"),
    metadata,
    ...(transport ? { transport } : {}),
    ...(fullName ? { method_full_name: fullName } : {}),
    ...(protocol === "sdk"
      ? fullName ? { service_name: parts.length > 1 ? parts[parts.length - 2]! : fullName, method_name: parts[parts.length - 1]! } : {}
      : path ? { service_path: path } : {}),
  };
  const response = tab.response;
  const result: ClientCallRecord | null = response && typeof response.status === "string"
    ? {
      call_id: "",
      protocol: RECORD_PROTOCOL[protocol],
      package_name: name,
      package_version: version,
      target_url: "",
      operation: fullName,
      request: transport ? { transport } : {},
      outcome: response.status === "ERROR" ? "FAILED" : response.status === "CANCELLED" ? "CANCELLED" : "COMPLETED",
      status: response.status,
      status_code: typeof response.statusCode === "number" ? response.statusCode : 0,
      error: typeof response.error === "string" ? response.error : null,
      body: text(response.body),
      body_truncated: response.bodyTruncated === true,
      headers: response.headers && typeof response.headers === "object" ? Object.fromEntries(Object.entries(response.headers as Record<string, unknown>).map(([key, value]) => [key, String(value)])) : {},
      duration_ms: typeof response.duration === "number" ? response.duration : 0,
      created_at_ms: 0,
    }
    : null;
  return { id: tab.id, definition, environmentId: legacyEnvironmentChoice(protocol, context), result, resultFor: null, callId: null, calling: false };
}

/** The old tabs as the Client's, or null when there are none to carry over. */
export function legacyTabs(raw: string | null, activeTabId: string | null, context: LegacyContext): TabsState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const tabs = (parsed as LegacyTab[]).map((tab) => legacyTab(tab, context)).filter((tab): tab is RequestTab => tab !== null);
  if (tabs.length === 0) return null;
  return { tabs, activeTabId: tabs.some((tab) => tab.id === activeTabId) ? activeTabId! : tabs[0]!.id };
}

/**
 * The Client's tabs at start: what it stored itself, else (once) the old Client's tabs carried over and stored under
 * the Client's key. The old keys are only read.
 */
export function restoreClientTabs(storage: TabStorage, key: string, readLegacy: (name: string) => string | null, context: LegacyContext): TabsState | null {
  if (storage.getItem(key) !== null) return loadTabs(storage, key);
  const carried = legacyTabs(readLegacy(APP_VALUE_KEYS.tabs), readLegacy(APP_VALUE_KEYS.activeTab), context);
  if (carried) saveTabs(storage, key, carried);
  return carried;
}

/** The first site and environment the bar starts on: the old Client's gRPC-Web pick, else its gRPC, else JS-SDK. */
export function legacyPlace(context: LegacyContext): string | null {
  for (const protocol of PROTOCOLS) {
    const choice = legacyEnvironmentChoice(protocol, context);
    if (choice) return choice;
  }
  return null;
}

/** The carried-over tabs that name a package but got no version (the installed packages were not read yet). */
export function versionlessTabIds(state: TabsState): Set<string> {
  return new Set(state.tabs.filter((tab) => tab.definition.package.name && !tab.definition.package.version).map((tab) => tab.id));
}

/**
 * Fills in the installed version of each pending carried tab once its package is listed, as the carry-over would
 * have. Returns the tabs (unchanged when nothing was filled) and the ids still waiting; a tab closed or given a
 * version meanwhile no longer waits.
 */
export function fillCarriedVersions(state: TabsState, pending: ReadonlySet<string>, packages: readonly ClientPinnedPackage[]): { state: TabsState; pending: Set<string> } {
  const waiting = new Set<string>();
  let changed = false;
  const tabs = state.tabs.map((tab) => {
    if (!pending.has(tab.id) || tab.definition.package.version) return tab;
    const version = packages.find((pkg) => pkg.protocol === tab.definition.protocol && pkg.package.name === tab.definition.package.name)?.package.version;
    if (!version) {
      waiting.add(tab.id);
      return tab;
    }
    changed = true;
    return { ...tab, definition: { ...tab.definition, package: { ...tab.definition.package, version } } };
  });
  return { state: changed ? { ...state, tabs } : state, pending: waiting };
}
