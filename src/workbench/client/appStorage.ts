// The Client's own keys in Penguin's app storage (SQLite, through app-persistence), behind the small Storage shape
// The tab and place code reads. Only the keys named here are listed: the Client never walks anyone else's keys.
import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

export type KeyedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/** `onWriteFailed`: a write did not reach the database (it is queued, so this is heard after `setItem` returned). */
export function appStorage(keys: readonly string[], onWriteFailed?: () => void): KeyedStorage {
  const present = (): string[] => keys.filter((key) => getPersistedValue(key) !== null)
  return {
    getItem: (key) => getPersistedValue(key),
    setItem: (key, value) => setPersistedValue(key, value, onWriteFailed),
    removeItem: (key) => deletePersistedValue(key),
    key: (index) => present()[index] ?? null,
    get length() { return present().length },
  }
}
