// The log viewer's tabs, one row as a browser's, as plain functions over what this computer keeps, so they are tested by
// themselves. Pinned tabs come first and survive 「关闭其他」.
import type { SlsLocal, SlsTab } from '../opsLocal'

/** The open tabs and the one shown, as SlsLocal keeps them. */
export interface SlsTabs { tabs: SlsTab[]; active?: string }

/** At most this many tabs: the oldest unpinned one goes. */
export const MAX_TABS = 20

export const newId = (prefix: string): string => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

/** The tabs kept in `local`. */
export const tabsOf = (local: SlsLocal): SlsTabs => ({ tabs: local.tabs ?? [], active: local.active })

/** Pinned tabs first, each group in the order opened. */
export const ordered = (tabs: readonly SlsTab[]): SlsTab[] => [...tabs.filter((tab) => tab.pinned), ...tabs.filter((tab) => !tab.pinned)]

export const activeTab = (one: SlsTabs): SlsTab | null => one.tabs.find((tab) => tab.id === one.active) ?? ordered(one.tabs)[0] ?? null

/** Both opened under the same connection address (one without an address yet counts as any). */
const sameRegion = (a: SlsTab, b: SlsTab): boolean => !a.endpoint || !b.endpoint || a.endpoint === b.endpoint

/** Shows `tab`; with `reuse`, a tab already on the same logstore (in the same region) is shown instead of a new one. */
export function openTab(one: SlsTabs, tab: SlsTab, reuse: boolean): SlsTabs {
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
export function closeTab(one: SlsTabs, id: string): SlsTabs {
  const shown = ordered(one.tabs)
  const at = shown.findIndex((tab) => tab.id === id)
  const left = shown.filter((tab) => tab.id !== id)
  const active = one.active === id || one.active === undefined ? (left[at] ?? left[at - 1])?.id : one.active
  return { ...one, tabs: one.tabs.filter((tab) => tab.id !== id), active }
}

export const closeOthers = (one: SlsTabs, id: string): SlsTabs => ({ ...one, tabs: one.tabs.filter((tab) => tab.id === id || tab.pinned), active: id })

export const patchTab = (one: SlsTabs, id: string, patch: Partial<SlsTab>): SlsTabs => ({ ...one, tabs: one.tabs.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)) })

/** A copy of a tab right after it, shown (unpinned, without the new-log mark). */
export function duplicateTab(one: SlsTabs, id: string, copyId: string): SlsTabs {
  const at = one.tabs.findIndex((tab) => tab.id === id)
  if (at < 0) return one
  const copy: SlsTab = { ...one.tabs[at]!, id: copyId, pinned: false, notify: false }
  return { ...one, tabs: [...one.tabs.slice(0, at + 1), copy, ...one.tabs.slice(at + 1)], active: copyId }
}

/** The tab `by` places along from the one shown, wrapping (⌃Tab, ⌃⇧Tab). */
export function stepTab(one: SlsTabs, by: number): string | undefined {
  const shown = ordered(one.tabs)
  if (shown.length === 0) return undefined
  const at = Math.max(0, shown.findIndex((tab) => tab.id === activeTab(one)?.id))
  return shown[(((at + by) % shown.length) + shown.length) % shown.length]!.id
}

/** ⌘1–⌘8 the tab at that place, ⌘9 the last, as a browser does. */
export function nthTab(one: SlsTabs, n: number): string | undefined {
  const shown = ordered(one.tabs)
  return (n === 9 ? shown.at(-1) : shown[n - 1])?.id
}

/** What a tab is called: the owner's name, else its logstore. */
export const tabName = (tab: SlsTab): string => tab.name?.trim() || tab.logstore

/** A link's tab (`penguin://open/sls`): a tab with the very same project, logstore, query and time reused. A link to one
 *  log gives the tab its log, order and page size and starts it again (`logAt`): its page, scroll, find text and
 *  `placed` go, so the log is looked for in the link's order and placed afresh (plan sls-open-in-place D11). */
export function openLinkTab(local: SlsLocal, tab: SlsTab): SlsLocal {
  const sameSearch = (open: SlsTab): boolean => sameRegion(open, tab) && open.project === tab.project && open.logstore === tab.logstore && JSON.stringify(open.time ?? null) === JSON.stringify(tab.time ?? null) && (open.query ?? '') === (tab.query ?? '')
  const patch: Partial<SlsTab> = tab.log
    ? { log: tab.log, mark: tab.mark, logAt: tab.logAt, placed: undefined, order: tab.order, size: tab.size, page: undefined, scroll: undefined, find: undefined }
    : { ...(tab.find ? { find: tab.find } : {}), ...(tab.order ? { order: tab.order } : {}), ...(tab.page ? { page: tab.page } : {}), ...(tab.size ? { size: tab.size } : {}), log: undefined, mark: undefined, placed: undefined }
  if (tab.place) patch.place = tab.place
  const one = tabsOf(local)
  const same = one.tabs.find(sameSearch)
  return { ...local, ...(same ? { ...patchTab(one, same.id, patch), active: same.id } : openTab(one, tab, false)), project: tab.project }
}

/** Tabs kept from before each tab knew its region get the connection address in use now (`null`: nothing to change). */
export function stampTabs(local: SlsLocal, endpoint: string, region: string | undefined): SlsLocal | null {
  if (!endpoint || !local.tabs?.some((tab) => !tab.endpoint)) return null
  return { ...local, tabs: local.tabs.map((tab) => (tab.endpoint ? tab : { ...tab, endpoint, ...(region ? { region } : {}) })) }
}
