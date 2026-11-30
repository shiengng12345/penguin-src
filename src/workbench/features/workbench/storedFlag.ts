import { useCallback, useEffect, useState } from 'react'

import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

// A yes / no kept for one person (a panel collapsed, …), in Penguin's app storage. Storage may be missing or refuse
// (the database not reachable): reading then says no, writing is skipped, and the page works the same.

export interface FlagStorage {
  get(key: string): string | null
  set(key: string, value: string): void
  remove(key: string): void
}

const appStorage: FlagStorage = { get: getPersistedValue, set: setPersistedValue, remove: deletePersistedValue }

export function readFlag(key: string, from: FlagStorage | null = appStorage): boolean {
  try { return from?.get(key) === '1' } catch { return false }
}

export function writeFlag(key: string, value: boolean, to: FlagStorage | null = appStorage): void {
  try {
    if (value) to?.set(key, '1')
    else to?.remove(key)
  } catch { /* refused storage: the flag lasts this run only */ }
}

/** The flag under `key` (null: not known yet, nothing read or written), restored when the key changes. */
export function useStoredFlag(key: string | null): [boolean, (value: boolean) => void] {
  const [value, setValue] = useState(() => (key ? readFlag(key) : false))
  useEffect(() => { setValue(key ? readFlag(key) : false) }, [key])
  const set = useCallback((next: boolean) => {
    setValue(next)
    if (key) writeFlag(key, next)
  }, [key])
  return [value, set]
}
