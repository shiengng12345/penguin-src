// The REST page's projects, environments, collections, saved requests, variables and history live in
// Penguin's SQLite (src-tauri/src/rest_store), the same rows the AI's REST tools read and change. This
// keeps a copy for the page's synchronous reads, writes each change through in order (only the items
// that differ from what the store holds, so a write that failed is sent again with the next save), and
// reads everything again when the app says the AI changed something.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { logger } from "@/lib/logger";

// `drafts`: unsaved requests (a pasted curl or URL), kept so they outlive a restart. `tabs`: the open request tabs.
export type RestStoreKind = "projects" | "environments" | "collections" | "requests" | "variables" | "history" | "drafts" | "tabs";
const KINDS: RestStoreKind[] = ["projects", "environments", "collections", "requests", "variables", "history", "drafts", "tabs"];
/** What the app emits after the AI changed the store (rest_store::CHANGED_EVENT). */
export const REST_STORE_CHANGED_EVENT = "rest-store-changed";

type Item = { id: string };
type Snapshot = Record<RestStoreKind, Item[]>;

const empty = (): Snapshot => ({ projects: [], environments: [], collections: [], requests: [], variables: [], history: [], drafts: [], tabs: [] });

let cache: Snapshot = empty();
/** What the store holds as far as this page knows: the last read plus the writes that landed. */
let saved: Snapshot = empty();
let writes: Promise<unknown> = Promise.resolve();
let version = 0;
const listeners = new Set<() => void>();
const saveErrorListeners = new Set<(kind: RestStoreKind, ids: string[]) => void>();

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const next = writes.catch(() => undefined).then(operation);
  writes = next.catch(() => undefined);
  return next;
}

/** A copy of one kind's items, in the page's order. */
export function storeList<T>(kind: RestStoreKind): T[] {
  return cache[kind].slice() as unknown as T[];
}

/** Makes `next` the kind's items: the page sees it at once; the items that differ from the store are written in order. */
export function storeSave<T extends Item>(kind: RestStoreKind, next: T[]): void {
  const items: Item[] = next.slice();
  const known = new Map(cache[kind].map((item) => [item.id, JSON.stringify(item)]));
  // The tabs' order is what they are about: a new order alone is a change.
  const changed = kind === "tabs" ? !same(items, cache.tabs) : items.length !== known.size || items.some((item) => known.get(item.id) !== JSON.stringify(item));
  cache[kind] = items;
  if (!changed && !unsaved(kind)) return;
  version += 1;
  void enqueue(() => write(kind, items));
}

/** Does the page's copy of `kind` differ from what the store holds (a write that failed)? */
function unsaved(kind: RestStoreKind): boolean {
  if (kind === "tabs") return !same(cache.tabs, saved.tabs);
  const held = new Map(saved[kind].map((item) => [item.id, JSON.stringify(item)]));
  return cache[kind].length !== held.size || cache[kind].some((item) => held.get(item.id) !== JSON.stringify(item));
}

/** Writes the difference between `items` and what the store holds. Diffed when its turn comes, after the writes before it. */
async function write(kind: RestStoreKind, items: Item[]): Promise<void> {
  if (kind === "tabs") return writeTabs(items);
  // A draft 放弃 left unfinished goes first, and only that way: a plain delete would leave its secret behind. One
  // 放弃'd after this write was queued is not written back.
  if (kind === "drafts") {
    await discardPending();
    items = items.filter((item) => !discarded.has(item.id));
  }
  const held = new Map(saved[kind].map((item) => [item.id, JSON.stringify(item)]));
  const kept = new Set(items.map((item) => item.id));
  const upserts = items.filter((item) => held.get(item.id) !== JSON.stringify(item));
  const deletes = [...held.keys()].filter((id) => !kept.has(id) && !(kind === "drafts" && discarding.has(id)));
  if (upserts.length === 0 && deletes.length === 0) return;
  const landed = (ups: Item[], dels: string[]) => {
    const gone = new Set(dels);
    const byId = new Map(saved[kind].filter((item) => !gone.has(item.id)).map((item) => [item.id, item]));
    for (const item of ups) byId.set(item.id, item);
    // In the page's order, so a later diff (and its delete list) reads the way the page does.
    const order = new Map(items.map((item, index) => [item.id, index]));
    saved[kind] = [...byId.values()].sort((a, b) => (order.get(a.id) ?? items.length) - (order.get(b.id) ?? items.length));
  };
  const apply = (ups: Item[], dels: string[]) => invoke("rest_store_apply", { changes: [{ kind, upserts: ups, deletes: dels }] });
  try {
    await apply(upserts, deletes);
    landed(upserts, deletes);
    return;
  } catch {
    // One bad item (say, over the store's size limit) must not hold back the others: one at a time.
  }
  const failed: string[] = [];
  let lastError = "";
  for (const [ups, dels] of [...upserts.map((item) => [[item], []] as [Item[], string[]]), [[], deletes] as [Item[], string[]]]) {
    if (ups.length === 0 && dels.length === 0) continue;
    try {
      await apply(ups, dels);
      landed(ups, dels);
    } catch (error) {
      lastError = String(error);
      failed.push(...ups.map((item) => item.id), ...dels);
    }
  }
  if (failed.length === 0) return;
  logger.error("rest-store", `could not save REST ${kind}`, lastError, { ids: failed });
  for (const listener of saveErrorListeners) listener(kind, failed);
}

const same = (a: Item[], b: Item[]): boolean => JSON.stringify(a) === JSON.stringify(b);

/** The open tabs, written whole: Rust keeps a row's place on update, so a new order is a delete of all and an insert of
 *  all, in order, in one transaction. A handful of small rows. */
async function writeTabs(items: Item[]): Promise<void> {
  if (same(items, saved.tabs)) return;
  try {
    await invoke("rest_store_apply", { changes: [{ kind: "tabs", upserts: [], deletes: saved.tabs.map((item) => item.id) }, { kind: "tabs", upserts: items, deletes: [] }] });
    saved.tabs = items;
  } catch (error) {
    logger.error("rest-store", "could not save the REST tabs", String(error));
    for (const listener of saveErrorListeners) listener("tabs", items.map((item) => item.id));
  }
}

/** Drafts 放弃'd whose discard has not landed yet: tried again before the next drafts write. */
const discarding = new Set<string>();
/** Every draft 放弃'd this session (ids are never reused): a drafts write queued before it never writes it back. */
const discarded = new Set<string>();

/** Drops a draft for good, after the writes before it: Rust removes it and any secret only it used (rest_draft_discard). */
export function storeDiscardDraft(id: string): void {
  cache.drafts = cache.drafts.filter((item) => item.id !== id);
  version += 1;
  discarding.add(id);
  discarded.add(id);
  void enqueue(discardPending);
}

async function discardPending(): Promise<void> {
  for (const id of [...discarding]) {
    try {
      await invoke("rest_draft_discard", { id });
      discarding.delete(id);
      saved.drafts = saved.drafts.filter((item) => item.id !== id);
    } catch (error) {
      logger.error("rest-store", "could not discard a REST draft", String(error), { ids: [id] });
      for (const listener of saveErrorListeners) listener("drafts", [id]);
    }
  }
}

/** Told when a change could not be saved; the next save of that list tries it again. */
export function onRestStoreSaveError(listener: (kind: RestStoreKind, ids: string[]) => void): () => void {
  saveErrorListeners.add(listener);
  return () => {
    saveErrorListeners.delete(listener);
  };
}

/** Reads the store (after the writes already queued). A write made meanwhile reads it again, so the copy never loses it. */
export async function hydrateRestStore(): Promise<void> {
  for (;;) {
    const at = version;
    let loaded: Partial<Snapshot>;
    try {
      loaded = await enqueue(() => invoke<Partial<Snapshot>>("rest_store_load"));
    } catch (error) {
      logger.error("rest-store", "could not read the REST store", { error: String(error) });
      return;
    }
    if (at !== version) continue;
    const next = empty();
    for (const kind of KINDS) next[kind] = Array.isArray(loaded[kind]) ? loaded[kind]! : [];
    saved = { ...next };
    // A draft 放弃'd whose discard is still to land stays gone from the page.
    next.drafts = next.drafts.filter((item) => !discarding.has(item.id));
    cache = next;
    break;
  }
  for (const listener of listeners) listener();
}

/** Called after the store was read again (the AI changed it). */
export function onRestStoreChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

let following = false;

/** Reads the store again whenever the app says the AI changed it. Once per app. */
export function followRestStore(): void {
  if (following) return;
  following = true;
  void listen(REST_STORE_CHANGED_EVENT, () => void hydrateRestStore()).catch(() => {
    following = false;
  });
}

/** Tests only: an empty copy, nothing queued. */
export function resetRestStoreForTests(): void {
  cache = empty();
  saved = empty();
  writes = Promise.resolve();
  version = 0;
  discarding.clear();
  discarded.clear();
  listeners.clear();
  saveErrorListeners.clear();
}

/** The writes queued so far have landed (before Rust changes the store: a site renamed or removed). */
export function restStoreSettled(): Promise<unknown> {
  return writes;
}
