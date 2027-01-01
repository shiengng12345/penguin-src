// Ops keeps the pages last looked at mounted (hidden) so going back to one is instant. A hidden page stops its timers
// and its keyboard shortcuts: `usePaneShown`. A page that opened on what it showed last (opsCache) says so while it
// reads the fresh answer: `useStaleSignal`, shown once in the status bar. The module's header lends the shown page its
// title (`PaneTitle`): Vault puts its mount (and the mount menu) there. A page that cannot reach its system says so
// (`useTroubleSignal`): the sites list then says 连不上 on its place and the tool's light turns red.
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

/** Where the shown page may draw the header's title (null: no header around it, the page keeps its own). */
export const PaneTitle = createContext<HTMLElement | null>(null)

export const PaneTrouble = createContext<(trouble: boolean) => void>(() => undefined)

/** This page's last read could not reach its system (a time-out, no connection): not a refusal or a missing secret. */
export function useTroubleSignal(trouble: boolean): void {
  const report = useContext(PaneTrouble)
  useEffect(() => { report(trouble) }, [trouble, report])
  useEffect(() => () => report(false), [report])
}
