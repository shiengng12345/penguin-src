// The request bar's site and environment when a tab has none. No codes are written here: the default is the first
// site in the lists' order that has an environment switched on, and that site's first one, whatever its name. The
// last pick is kept in Penguin's app storage, and used only while that pair is still on.
import type { SiteLists } from './siteLists'
import { appStorage } from './appStorage'
import { pairChoice, pairOf } from './environmentPair'
import { sameKey } from '../sites/sitesApi'

/** Where the last pick is kept. */
export const PLACE_STORAGE_KEY = 'penguin.client.place.v1'

/** A pair the bar can hold now: its site and the site's environment both switched on. */
export function placeOn(lists: SiteLists, choice: string | null | undefined): boolean {
  const pair = pairOf(choice)
  return pair !== null
    && lists.sites.some((site) => sameKey(site.code, pair.site) && site.active)
    && lists.pairs.some((entry) => sameKey(entry.site, pair.site) && sameKey(entry.environment, pair.environment) && entry.active)
}

/** The rule's pick, or '' when nothing qualifies (the bar then asks for a choice). */
export function defaultPlace(lists: SiteLists): string {
  for (const site of lists.sites) {
    if (!site.active) continue
    const pair = lists.pairs.find((entry) => entry.site === site.code && entry.active)
    if (pair) return pairChoice({ site: site.code, environment: pair.environment })
  }
  return ''
}

type PlaceStorage = Pick<Storage, 'getItem' | 'setItem'>

function storageNow(): PlaceStorage | null {
  return appStorage([PLACE_STORAGE_KEY])
}

/** The kept pick while it is still on, else the rule's. Storage that throws counts as empty. */
export function startPlace(lists: SiteLists, key: string | null, storage: PlaceStorage | null = storageNow()): string {
  let kept: string | null = null
  try {
    kept = key && storage ? storage.getItem(key) : null
  } catch {
    kept = null
  }
  return placeOn(lists, kept) ? kept! : defaultPlace(lists)
}

/** Keeps the person's pick (best effort: a storage that throws keeps nothing). */
export function keepPlace(key: string | null, choice: string, storage: PlaceStorage | null = storageNow()): void {
  if (!key || !storage || !pairOf(choice)) return
  try {
    storage.setItem(key, choice)
  } catch {
    // Private mode or full storage: the pick lasts for this page only.
  }
}
