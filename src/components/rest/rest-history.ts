// Sprint 10 Phase 10C — REST request history.
//
// The last N sends, kept in the REST store (src-tauri/src/rest_store, kind "history"), newest first;
// the AI reads them with rest_history_list. The gRPC-shaped `request_history` table is the Client's.

import { getPersistedValue, setPersistedValue } from "@/lib/app-persistence";
import { storeList, storeSave } from "./rest-store";
import type {
  RestAuth,
  RestBody,
  RestHeader,
  RestMethod,
  RestQueryParam,
} from "./rest-types";

// Cap at 200 — enough to recover "the request I sent half an hour ago"
// without bloating the store / the load at start.
const MAX_ENTRIES = 200;
const MAX_KEY = "penguin-rest-history-max";
/** The sizes Settings › 请求与历史 offers for REST's history. */
export const REST_HISTORY_SIZES = [100, 200, 500, 1000] as const;

/** How many sends REST keeps: the size chosen in Settings, else 200. */
export function restHistoryMax(): number {
  const chosen = Number(getPersistedValue(MAX_KEY));
  return (REST_HISTORY_SIZES as readonly number[]).includes(chosen) ? chosen : MAX_ENTRIES;
}

/** Sets REST's history size; older entries go at the next send. */
export function setRestHistoryMax(size: number): void {
  if (!(REST_HISTORY_SIZES as readonly number[]).includes(size)) throw new Error(`Unsupported REST history size ${size}`);
  setPersistedValue(MAX_KEY, String(size));
}

/// Snapshot of a request at the moment of send — sufficient to recreate it
/// in a new tab. Auth only carries the keychain HANDLE id, not plaintext.
export interface RestHistorySnapshot {
  method: RestMethod;
  url: string;
  headers: RestHeader[];
  queryParams: RestQueryParam[];
  body?: RestBody;
  auth?: RestAuth;
  followRedirects: boolean;
  timeoutMs?: number;
}

export interface RestHistoryEntry {
  id: string;
  timestamp: number;
  // Status 0 means the request never returned a status — canceled by the
  // user, network error, or timeout.
  status: number;
  elapsedMs: number;
  bodyBytes: number;
  requestName: string;
  // Where the request was stored when it ran — null if it was a one-off in
  // an unsaved tab (currently REST always associates with a collection, but
  // keep nullable for future "draft" mode).
  collectionId: string | null;
  // The saved request sent and the environment it was sent in (absent on sends from before they were kept).
  requestId?: string;
  envId?: string | null;
  envName?: string | null;
  // Full replay snapshot.
  snapshot: RestHistorySnapshot;
}

function newId(): string {
  return `hist_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

export function loadHistory(): RestHistoryEntry[] {
  return storeList<RestHistoryEntry>("history");
}

export function appendHistory(entry: Omit<RestHistoryEntry, "id" | "timestamp">): RestHistoryEntry {
  const stamped: RestHistoryEntry = {
    ...entry,
    id: newId(),
    timestamp: Date.now(),
  };
  // Newest first — UI just renders top-down. Trim from the END so oldest
  // get dropped first.
  const list = [stamped, ...loadHistory()].slice(0, restHistoryMax());
  storeSave("history", list);
  return stamped;
}

export function clearHistory(): void {
  storeSave("history", []);
}

export function deleteHistoryEntry(id: string): RestHistoryEntry[] {
  const next = loadHistory().filter((e) => e.id !== id);
  storeSave("history", next);
  return next;
}
