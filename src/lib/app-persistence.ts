import {
  deleteAppValueFromDatabase,
  getAppValueFromDatabase,
  loadAppValuesFromDatabase,
  setAppValueInDatabase,
} from "./penguin-db";
import { LEGACY_BROWSER_STORAGE_KEYS } from "./persistence-keys";

let cache: Record<string, string> = {};
let hydratePromise: Promise<Record<string, string>> | null = null;
const writeTails = new Map<string, Promise<void>>();

function browserStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

async function migrateBrowserStorageToDatabase(): Promise<void> {
  const storage = browserStorage();
  if (!storage) return;

  const migratedKeys: string[] = [];
  for (const key of LEGACY_BROWSER_STORAGE_KEYS) {
    if (Object.prototype.hasOwnProperty.call(cache, key)) {
      migratedKeys.push(key);
      continue;
    }
    const value = storage.getItem(key);
    if (value === null) continue;
    const persisted = await setAppValueInDatabase(key, value);
    if (!persisted) return;
    cache[key] = value;
    migratedKeys.push(key);
  }

  for (const key of migratedKeys) {
    storage.removeItem(key);
  }
}

export async function hydratePersistedValues(): Promise<Record<string, string>> {
  if (hydratePromise) return hydratePromise;
  hydratePromise = (async () => {
    cache = await loadAppValuesFromDatabase();
    await migrateBrowserStorageToDatabase();
    return { ...cache };
  })();
  return hydratePromise;
}

export function getPersistedValue(key: string): string | null {
  return Object.prototype.hasOwnProperty.call(cache, key) ? cache[key] : null;
}

/** Optimistic write: the cache changes at once and the database write is queued. `onFailure` (optional) hears
 * when that write did not reach the database; without it a failure stays silent, as before. */
export function setPersistedValue(key: string, value: string, onFailure?: () => void): void {
  cache[key] = value;
  enqueueWrite(key, async () => {
    if (!await setAppValueInDatabase(key, value)) throw new Error(`app value ${key} not persisted`);
  }, onFailure);
}

/** Explicit durable write for sensitive user-initiated saves. Existing optimistic
 * metadata callers keep setPersistedValue. A failed write never enters cache. */
export async function setPersistedValueConfirmed(key: string, value: string): Promise<void> {
  const previous = writeTails.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    if (!await setAppValueInDatabase(key, value)) throw new Error("Could not persist the template. The previous saved value is retained.");
    cache[key] = value;
  });
  writeTails.set(key, next);
  try { await next; } finally { if (writeTails.get(key) === next) writeTails.delete(key); }
}

/** Once the writes queued for `keys` have landed. */
export async function persistedWritesSettled(keys: readonly string[]): Promise<void> {
  await Promise.all(keys.map((key) => writeTails.get(key)));
}

/** Reads `keys` again from the database (Rust changed them), after the writes queued for them. */
export async function reloadPersistedValues(keys: readonly string[]): Promise<void> {
  await persistedWritesSettled(keys);
  const values = await Promise.all(keys.map((key) => getAppValueFromDatabase(key)));
  keys.forEach((key, index) => {
    const value = values[index];
    if (value !== null && value !== undefined) cache[key] = value;
  });
}

export function deletePersistedValue(key: string): void {
  delete cache[key];
  enqueueWrite(key, () => deleteAppValueFromDatabase(key));
}

function enqueueWrite(key: string, operation: () => Promise<unknown>, onFailure?: () => void): void {
  const previous = writeTails.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(operation)
    .then(
      () => undefined,
      () => { onFailure?.(); },
    );
  writeTails.set(key, next);
  void next.finally(() => {
    if (writeTails.get(key) === next) {
      writeTails.delete(key);
    }
  });
}
