import {
  deletePersistedValue,
  getPersistedValue,
  setPersistedValue,
} from "./app-persistence";
import { APP_VALUE_KEYS } from "./persistence-keys";
import { isAppLayout, isAppTheme, type AppLayout, type AppTheme } from "./theme";
import type {
  HistoryEntry,
  MetadataEntry,
  ProtocolTab,
  RequestTab,
  SavedRequest,
  WebTransport,
} from "./store-types";

// --- Persistence keys ---

export const THEME_KEY = APP_VALUE_KEYS.theme;
export const LAYOUT_KEY = APP_VALUE_KEYS.layout;
export const USERNAME_KEY = APP_VALUE_KEYS.userName;
export const TABS_KEY = APP_VALUE_KEYS.tabs;
export const ACTIVE_TAB_KEY = APP_VALUE_KEYS.activeTab;
export const HISTORY_KEY = APP_VALUE_KEYS.history;
export const MAX_HISTORY_KEY = APP_VALUE_KEYS.maxHistory;
export const DEFAULT_MAX_HISTORY = 500;
export const SAVED_REQUESTS_KEY = APP_VALUE_KEYS.savedRequests;
export const DEFAULT_HEADERS_KEY = APP_VALUE_KEYS.defaultHeaders;
export const DEFAULT_WEB_TRANSPORT_KEY = APP_VALUE_KEYS.defaultWebTransport;

// --- Load/save helpers ---

export function loadMaxHistorySize(): number {
  const raw = getPersistedValue(MAX_HISTORY_KEY);
  if (raw) {
    const n = parseInt(raw, 10);
    if (!isNaN(n) && n > 0) return n;
  }
  return DEFAULT_MAX_HISTORY;
}

export function loadDefaultWebTransport(): WebTransport {
  return getPersistedValue(DEFAULT_WEB_TRANSPORT_KEY) === "connect" ? "connect" : "grpc-web";
}

/**
 * The headers a new tab starts with, per protocol: only the ones the owner saved (Settings › 请求与历史). Penguin is a
 * product, so it ships none of its own (no Authorization row, no company header names), and a header the owner
 * removes stays removed: nothing is added back on the next start.
 */
export function loadDefaultHeaders(): Record<ProtocolTab, MetadataEntry[]> {
  const none: Record<ProtocolTab, MetadataEntry[]> = { "grpc-web": [], grpc: [], sdk: [], rest: [] };
  try {
    const raw = getPersistedValue(DEFAULT_HEADERS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<ProtocolTab, MetadataEntry[]>>;
      for (const protocol of Object.keys(none) as ProtocolTab[]) {
        if (Array.isArray(parsed[protocol])) none[protocol] = parsed[protocol]!;
      }
    }
  } catch { /* corrupted: no default headers */ }
  return none;
}

export function loadUserName(): string {
  return getPersistedValue(USERNAME_KEY) ?? "";
}

export function loadTabs(): { tabs: RequestTab[]; activeTabId: string | null } {
  try {
    const raw = getPersistedValue(TABS_KEY);
    if (raw) {
      const tabs: RequestTab[] = (JSON.parse(raw) as RequestTab[])
        .map((t: RequestTab) => ({
          ...t,
          restMethod: t.restMethod ?? "POST",
          restBodyMode: t.restBodyMode ?? "json",
          origin: t.origin ?? null,
        }))
        .filter((tab: RequestTab) => tab.protocolTab !== "rest");
      if (Array.isArray(tabs) && tabs.length > 0) {
        const activeTabId =
          getPersistedValue(ACTIVE_TAB_KEY) ?? tabs[0].id;
        return { tabs, activeTabId };
      }
    }
  } catch { /* corrupted data, start fresh */ }
  return { tabs: [], activeTabId: null };
}

// Persisted tab state must never carry multi-MB response bodies: the
// penguin-tabs app_kv row once grew to 8.6MB because one tab cached a 7.8MB
// response, which made every full-row read of that table pathologically slow
// (the sqlite3 CLI's -json escaping is quadratic in value length). Full
// responses are archived per-row in request_history — the tab copy is only a
// convenience preview, so cap it.
export const PERSISTED_RESPONSE_BODY_LIMIT = 64 * 1024;

export function tabsForPersistence(tabs: RequestTab[]): RequestTab[] {
  return tabs.map((tab) => {
    const body = tab.response?.body;
    if (typeof body !== "string" || body.length <= PERSISTED_RESPONSE_BODY_LIMIT) return tab;
    // Clean slice + structured flag — NEVER prose appended into the body: a
    // marker string silently corrupts anything the user copies/re-sends from
    // the restored tab, and no tool can detect it reliably.
    return {
      ...tab,
      response: {
        ...tab.response!,
        body: body.slice(0, PERSISTED_RESPONSE_BODY_LIMIT),
        bodyTruncated: true,
      },
    };
  });
}

let _saveTabsTimer: ReturnType<typeof setTimeout> | null = null;
export function saveTabs(tabs: RequestTab[], activeTabId: string | null) {
  if (_saveTabsTimer) clearTimeout(_saveTabsTimer);
  _saveTabsTimer = setTimeout(() => {
    setPersistedValue(TABS_KEY, JSON.stringify(tabsForPersistence(tabs)));
    if (activeTabId) {
      setPersistedValue(ACTIVE_TAB_KEY, activeTabId);
    } else {
      deletePersistedValue(ACTIVE_TAB_KEY);
    }
    _saveTabsTimer = null;
  }, 300);
}

function loadHistory(): HistoryEntry[] {
  try {
    const raw = getPersistedValue(HISTORY_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr;
    }
  } catch { /* corrupted */ }
  return [];
}

// Pre-v1.9 versions kept the whole history as one JSON blob under HISTORY_KEY.
// Read it only for the one-shot migration into the request_history table.
export function loadLegacyHistoryBlob(): HistoryEntry[] {
  return loadHistory();
}

export function loadSavedRequests(): SavedRequest[] {
  try {
    const raw = getPersistedValue(SAVED_REQUESTS_KEY);
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) return arr;
    }
  } catch { /* corrupted */ }
  return [];
}

// One-shot default-theme switch shipped with v1.15.0: every user (new or
// upgrading) lands on the Penguin theme exactly once; any theme they pick
// afterwards is never overridden by later updates.
const THEME_ONBOARD_KEY = APP_VALUE_KEYS.themeDefaultOnboarded;
const THEME_ONBOARD_STAMP = "penguin-1.15.0";

export function loadTheme(): AppTheme {
  if (getPersistedValue(THEME_ONBOARD_KEY) !== THEME_ONBOARD_STAMP) {
    setPersistedValue(THEME_ONBOARD_KEY, THEME_ONBOARD_STAMP);
    setPersistedValue(THEME_KEY, "penguin");
    return "penguin";
  }
  const stored = getPersistedValue(THEME_KEY);
  if (stored && isAppTheme(stored)) return stored;
  return "penguin";
}

/** An unknown stored layout reads as the default, as the Rust reader does. */
export function loadLayout(): AppLayout {
  const stored = getPersistedValue(LAYOUT_KEY);
  return stored && isAppLayout(stored) ? stored : "tako";
}

