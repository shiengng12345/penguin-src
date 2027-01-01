// A problem a pane cannot get past is fixed where it is: the module opens that system's connection, in place.
// Its own file: the panes' parts read it, and the module (which imports the panes) provides it.
import { createContext } from 'react'

export const FixHere = createContext<((error?: unknown) => void) | null>(null)

/** What a log's 「在 Grafana 打开」 asks the module to open: a dashboard, variable values, and a start time (ms).
 *  `range`: a link with no time, or only now-1h/3h/6h/24h/7d and no end, opens by that range's name instead. */
export interface GrafanaIntent { dashboardUid: string; vars: Record<string, string[]>; since: number; until?: number; panel?: number; range?: string }

/** Opens Ops › Grafana on a dashboard; null outside the module (the button is then not shown). */
export const OpenGrafana = createContext<((intent: GrafanaIntent) => void) | null>(null)
