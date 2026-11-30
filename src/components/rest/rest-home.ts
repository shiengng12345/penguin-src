// What the REST page shows about its requests, worked out from the stored items and the send history:
// the path an unnamed request goes by, the search, colours, and each request's last sends.
import type { LayerTone } from "@/workbench/components/page";
import type { RestHistoryEntry } from "./rest-history";
import type { RestHeader, RestMethod, RestRequestRecord } from "./rest-types";

export const METHOD_TONE: Record<RestMethod, LayerTone> = {
  GET: "ok", POST: "warn", PUT: "info", PATCH: "violet", DELETE: "bad", HEAD: "neutral", OPTIONS: "neutral",
};

/** The URL's path: no leading {{variable}} or scheme and host, no query or fragment. */
export function pathOf(url: string): string {
  const text = url.trim();
  if (!text) return "";
  const rest = text.replace(/^\{\{\s*[\w$.-]+\s*\}\}|^[a-z][a-z0-9+.-]*:\/\/[^/?#]*/i, "");
  return rest.split(/[?#]/)[0] || "/";
}

// Names the page and the AI gave a new request before it named one by its path (stored data, any language).
const DEFAULT_NAMES = new Set(["new request", "新请求", "未命名", "untitled"]); // i18n-ignore: stored names, not UI text

export function isUnnamed(name: string): boolean {
  return DEFAULT_NAMES.has(name.trim().toLowerCase()) || name.trim() === "";
}

export interface RequestLabel {
  /** The name, or for an unnamed request its path ("" when it has no URL yet). */
  title: string;
  unnamed: boolean;
  /** Grey path beside a name another request shares. */
  suffix: string | null;
  /** 1, 2… among requests with the very same method and URL. */
  ordinal: number | null;
}

export function requestLabels(requests: RestRequestRecord[]): Map<string, RequestLabel> {
  const byName = new Map<string, number>();
  const byTarget = new Map<string, RestRequestRecord[]>();
  for (const r of requests) {
    if (!isUnnamed(r.name)) byName.set(r.name.trim(), (byName.get(r.name.trim()) ?? 0) + 1);
    const target = `${r.method} ${r.url.trim()}`;
    if (r.url.trim()) byTarget.set(target, [...(byTarget.get(target) ?? []), r]);
  }
  const out = new Map<string, RequestLabel>();
  for (const r of requests) {
    const unnamed = isUnnamed(r.name);
    const twins = byTarget.get(`${r.method} ${r.url.trim()}`) ?? [];
    const order = [...twins].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    out.set(r.id, {
      title: unnamed ? pathOf(r.url) : r.name.trim(),
      unnamed,
      suffix: !unnamed && (byName.get(r.name.trim()) ?? 0) > 1 && r.url.trim() ? pathOf(r.url) : null,
      ordinal: twins.length > 1 ? order.indexOf(r) + 1 : null,
    });
  }
  return out;
}

/** 「用路径命名」: every unnamed request that has a path, to be renamed after it. */
export function renamePlan(requests: RestRequestRecord[]): Array<{ id: string; from: string; to: string }> {
  return requests.filter((r) => isUnnamed(r.name) && pathOf(r.url)).map((r) => ({ id: r.id, from: r.name, to: pathOf(r.url) }));
}

const has = (text: string, q: string): boolean => text.toLowerCase().includes(q);

export function searchRequests(requests: RestRequestRecord[], query: string, method: RestMethod | null): RestRequestRecord[] {
  const q = query.trim().toLowerCase();
  return requests.filter((r) => (!method || r.method === method) && (!q || has(r.name, q) || has(r.url, q)));
}

export function searchHistory(entries: RestHistoryEntry[], query: string, method: RestMethod | null): RestHistoryEntry[] {
  const q = query.trim().toLowerCase();
  return entries.filter((h) => (!method || h.snapshot.method === method) && (!q || has(h.requestName, q) || has(h.snapshot.url, q)));
}

/** The text in pieces, the hits of the query (any case) marked. */
export function highlight(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const q = query.trim().toLowerCase();
  if (!q) return [{ text, hit: false }];
  const out: Array<{ text: string; hit: boolean }> = [];
  const lower = text.toLowerCase();
  let from = 0;
  for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, at + q.length)) {
    if (at > from) out.push({ text: text.slice(from, at), hit: false });
    out.push({ text: text.slice(at, at + q.length), hit: true });
    from = at + q.length;
  }
  if (from < text.length) out.push({ text: text.slice(from), hit: false });
  return out;
}

/** What was typed into the search box: a curl command or a URL opens as a new request; anything else is a search. */
export function pastedKind(text: string): "curl" | "url" | null {
  const t = text.trim();
  if (/^curl\s/i.test(t)) return "curl";
  if (/^(?:https?:\/\/|\{\{\s*[\w$.-]+\s*\}\})\S+$/i.test(t)) return "url";
  return null;
}

const ENV_TONES: LayerTone[] = ["ok", "warn", "violet", "info", "accent"];

/** An environment's colour, from its place in the project's list (never its name); none is grey. Only a colour. */
export function envTone(index: number | null): LayerTone {
  return index === null || index < 0 ? "neutral" : ENV_TONES[index % ENV_TONES.length]!;
}

/** Variables whose value differs between two environments, or that only one of them has. */
export function envDiff(current: Record<string, string>, other: Record<string, string>): Set<string> {
  const keys = new Set([...Object.keys(current), ...Object.keys(other)]);
  return new Set([...keys].filter((k) => current[k] !== other[k]));
}

/** A saved request's last sends, newest first. Sends from before history kept the request id match on collection, method and URL. */
export function recentRuns(history: RestHistoryEntry[], request: RestRequestRecord, limit: number): RestHistoryEntry[] {
  return history
    .filter((h) => h.requestId ? h.requestId === request.id
      : h.collectionId === request.collectionId && h.snapshot.method === request.method && h.snapshot.url === request.url)
    .slice(0, limit);
}

/** The cookies a response sets. */
export function setCookies(headers: RestHeader[]): Array<{ name: string; value: string; attributes: string }> {
  return headers.filter((h) => h.key.toLowerCase() === "set-cookie").map((h) => {
    const [pair = "", ...attributes] = h.value.split(";");
    const eq = pair.indexOf("=");
    return { name: (eq < 0 ? pair : pair.slice(0, eq)).trim(), value: eq < 0 ? "" : pair.slice(eq + 1).trim(), attributes: attributes.map((a) => a.trim()).join("; ") };
  });
}
