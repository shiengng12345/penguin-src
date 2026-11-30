// Ops keeps the pages last looked at mounted (hidden) so going back to one is instant. A hidden page stops its timers
// and its keyboard shortcuts: `usePaneShown`. A page that opened on what it showed last (opsCache) says so while it
// reads the fresh answer: `useStaleSignal`, shown once in the top bar.
import { createContext, useContext, useEffect } from 'react'

export const PaneShown = createContext(true)
export const usePaneShown = (): boolean => useContext(PaneShown)

export const PaneStale = createContext<(stale: boolean) => void>(() => undefined)

/** This page shows remembered data and is still reading the fresh answer. */
export function useStaleSignal(stale: boolean): void {
  const report = useContext(PaneStale)
  useEffect(() => { report(stale) }, [stale, report])
  useEffect(() => () => report(false), [report])
}
