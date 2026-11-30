// The log viewer's investigations (排查) and their tabs, as plain functions over what this computer keeps, so they are
// tested by themselves. A case holds its own tabs and the one shown; pinned tabs come first and survive 「关闭其他」.
// Tabs kept before cases existed become the first case.
import type { SlsCase, SlsLocal, SlsTab } from '../opsLocal'

/** At most this many tabs in one case: the oldest unpinned one goes. */
export const MAX_TABS = 20

export const newId = (prefix: string): string => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** The cases, never none: the tabs kept before cases existed are the first one, named `firstName`. */
export function casesOf(local: SlsLocal, firstName: string): SlsCase[] {
  if (local.cases && local.cases.length > 0) return local.cases
  return [{ id: 'c1', name: firstName, tabs: local.tabs ?? [], active: local.active }]
}

export function caseOf(local: SlsLocal, firstName: string): SlsCase {
  const cases = casesOf(local, firstName)
  return cases.find((one) => one.id === local.caseId) ?? cases[0]!
}

/** Pinned tabs first, each group in the order opened. */
export const ordered = (tabs: readonly SlsTab[]): SlsTab[] => [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)]

export const activeTab = (one: SlsCase): SlsTab | null => one.tabs.find((tab) => tab.id === one.active) ?? ordered(one.tabs)[0] ?? null

/** `local` with one case changed (and the tabs kept before cases folded in). */
export function withCase(local: SlsLocal, firstName: string, id: string, change: (one: SlsCase) => SlsCase): SlsLocal {
  const { tabs: _tabs, active: _active, ...rest } = local
  return { ...rest, cases: casesOf(local, firstName).map((one) => (one.id === id ? change(one) : one)) }
}

/** Both opened under the same connection address (one without an address yet counts as any). */
const sameRegion = (a: SlsTab, b: SlsTab): boolean => !a.endpoint || !b.endpoint || a.endpoint === b.endpoint

/** Shows `tab`; with `reuse`, a tab already on the same logstore (in the same region) is shown instead of a new one. */
export function openTab(one: SlsCase, tab: SlsTab, reuse: boolean): SlsCase {
  const same = reuse ? one.tabs.find((open) => open.project === tab.project && open.logstore === tab.logstore && sameRegion(open, tab)) : undefined
  // Opened again for a place: it says that place from now on.
  if (same) return { ...one, tabs: tab.place ? one.tabs.map((open) => (open.id === same.id ? { ...open, place: tab.place } : open)) : one.tabs, active: same.id }
  const tabs = [...one.tabs, tab]
  while (tabs.length > MAX_TABS) {
    const oldest = tabs.findIndex((open) => !open.pinned && open.id !== tab.id)
    if (oldest < 0) break
    tabs.splice(oldest, 1)
  }
  return { ...one, tabs, active: tab.id }
}

/** Closes a tab; when it was shown, its right-hand neighbour (in the order shown) is, else its left. */
export function closeTab(one: SlsCase, id: string): SlsCase {
  const shown = ordered(one.tabs)
  const at = shown.findIndex((tab) => tab.id === id)
  const left = shown.filter((tab) => tab.id !== id)
  const active = one.active === id || one.active === undefined ? (left[at] ?? left[at - 1])?.id : one.active
  return { ...one, tabs: one.tabs.filter((tab) => tab.id !== id), active }
}

export const closeOthers = (one: SlsCase, id: string): SlsCase => ({ ...one, tabs: one.tabs.filter((tab) => tab.id === id || tab.pinned), active: id })

export const patchTab = (one: SlsCase, id: string, patch: Partial<SlsTab>): SlsCase => ({ ...one, tabs: one.tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)) })

/** A copy of a tab right after it, shown (unpinned, without the new-log mark). */
export function duplicateTab(one: SlsCase, id: string, copyId: string): SlsCase {
  const at = one.tabs.findIndex((tab) => tab.id === id)
  if (at < 0) return one
  const copy: SlsTab = { ...one.tabs[at]!, id: copyId, pinned: false, notify: false }
  return { ...one, tabs: [...one.tabs.slice(0, at + 1), copy, ...one.tabs.slice(at + 1)], active: copyId }
}

/** Moves a tab to another case (shown there; this case shows another). */
export function moveTab(local: SlsLocal, firstName: string, from: string, id: string, to: string): SlsLocal {
  const tab = casesOf(local, firstName).find((one) => one.id === from)?.tabs.find((open) => open.id === id)
  if (!tab || from === to) return local
  return withCase(withCase(local, firstName, from, (one) => closeTab(one, id)), firstName, to, (one) => openTab(one, tab, false))
}

/** A new, empty case, shown. */
export function addCase(local: SlsLocal, firstName: string, id: string, name: string): SlsLocal {
  const { tabs: _tabs, active: _active, ...rest } = local
  return { ...rest, cases: [...casesOf(local, firstName), { id, name, tabs: [] }], caseId: id }
}

/** Ends a case and closes its tabs; the last one left becomes a fresh, empty first case. */
export function removeCase(local: SlsLocal, firstName: string, id: string): SlsLocal {
  const { tabs: _tabs, active: _active, ...rest } = local
  const left = casesOf(local, firstName).filter((one) => one.id !== id)
  const cases = left.length > 0 ? left : [{ id: newId('c'), name: firstName, tabs: [] }]
  return { ...rest, cases, caseId: local.caseId === id || !cases.some((one) => one.id === local.caseId) ? cases[0]!.id : local.caseId }
}

/** The tab `by` places along from the one shown, wrapping (⌃Tab, ⌃⇧Tab). */
export function stepTab(one: SlsCase, by: number): string | undefined {
  const shown = ordered(one.tabs)
  if (shown.length === 0) return undefined
  const at = Math.max(0, shown.findIndex((tab) => tab.id === activeTab(one)?.id))
  return shown[(((at + by) % shown.length) + shown.length) % shown.length]!.id
}

/** ⌘1–⌘8 the tab at that place, ⌘9 the last, as a browser does. */
export function nthTab(one: SlsCase, n: number): string | undefined {
  const shown = ordered(one.tabs)
  return (n === 9 ? shown.at(-1) : shown[n - 1])?.id
}

/** What a tab is called: the owner's name, else its logstore. */
export const tabName = (tab: SlsTab): string => tab.name?.trim() || tab.logstore

/** A link's tab (`penguin://open/sls`): shown in the case named `caseName` (made, as `newCaseId`, when there is none;
 *  without a name, the case shown), a tab with the very same project, logstore, query and time reused. A link to one
 *  log also reuses a tab another such link opened on the same logstore and time (its query became that log's related
 *  id): the tab takes the new log, its own query back, and starts again (`logAt`). */
export function openLinkTab(local: SlsLocal, firstName: string, tab: SlsTab, caseName: string | undefined, newCaseId: string): SlsLocal {
  const named = caseName === undefined ? caseOf(local, firstName) : casesOf(local, firstName).find((one) => one.name === caseName)
  const base = named ? { ...local, caseId: named.id } : addCase(local, firstName, newCaseId, caseName!)
  const id = named?.id ?? newCaseId
  const sameStore = (open: SlsTab): boolean => sameRegion(open, tab) && open.project === tab.project && open.logstore === tab.logstore && JSON.stringify(open.time ?? null) === JSON.stringify(tab.time ?? null)
  const sameSearch = (open: SlsTab): boolean => sameStore(open) && ((open.query ?? '') === (tab.query ?? '') || (Boolean(tab.log) && Boolean(open.logAt)))
  const patch: Partial<SlsTab> = tab.log
    ? { log: tab.log, mark: tab.mark, logAt: tab.logAt, logRan: undefined, query: tab.query, find: undefined }
    : { ...(tab.find ? { find: tab.find } : {}), ...(tab.order ? { order: tab.order } : {}), ...(tab.page ? { page: tab.page } : {}), ...(tab.size ? { size: tab.size } : {}), log: undefined, mark: undefined, logRan: undefined }
  if (tab.place) patch.place = tab.place
  const next = withCase(base, firstName, id, (one) => {
    const same = one.tabs.find(sameSearch)
    return same ? { ...patchTab(one, same.id, patch), active: same.id } : openTab(one, tab, false)
  })
  return { ...next, caseId: id, project: tab.project }
}

/** Tabs kept from before each tab knew its region get the connection address in use now (`null`: nothing to change). */
export function stampTabs(local: SlsLocal, endpoint: string, region: string | undefined): SlsLocal | null {
  const stamp = (tabs: SlsTab[] | undefined): SlsTab[] | undefined => tabs?.map((tab) => (tab.endpoint ? tab : { ...tab, endpoint, ...(region ? { region } : {}) }))
  const unstamped = (tabs: SlsTab[] | undefined): boolean => Boolean(tabs?.some((tab) => !tab.endpoint))
  if (!endpoint || !(unstamped(local.tabs) || local.cases?.some((one) => unstamped(one.tabs)))) return null
  return { ...local, ...(local.tabs ? { tabs: stamp(local.tabs) } : {}), ...(local.cases ? { cases: local.cases.map((one) => ({ ...one, tabs: stamp(one.tabs)! })) } : {}) }
}
