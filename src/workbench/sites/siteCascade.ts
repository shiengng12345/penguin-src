// A site or a site environment renamed or removed, from Settings or by the AI: Rust moves everything on it in one
// transaction (its rows, the Client's and REST's lists, AI permission overrides; src-tauri/src/sites `follow`), and
// this window then reads the Client's and REST's lists again. Writes this window still has queued land first, so
// Rust sees them. A refusal in Rust (a taken key) changes nothing anywhere. Landing (siteLists.ts `land`) waits until
// both the lists and the sites are read again: new sites over old lists would land a removed or renamed environment
// back, and new lists over old sites would land a renamed one as new, clearing its addresses.
import { environmentListsSettled, reloadEnvironmentLists } from '../client/penguinClientApi'
import { hydrateRestStore, restStoreSettled } from '@/components/rest/rest-store'
import { renameTabPlaces, type RenamedPlace } from '../client/clientTabs'
import { siteCommands, upsertSiteEnv, whileCascading, writing, type Site, type SiteEnvInput } from './sitesApi'

/** The Client's and REST's lists as the database holds them now. */
export async function reloadSiteFollowers(): Promise<void> {
  await Promise.all([reloadEnvironmentLists(), hydrateRestStore()])
}

/** `renamed`: the Client tabs and the kept pick on `from` move to `to` once Rust moved the lists. */
async function followed(change: () => Promise<Site[]>, renamed?: [RenamedPlace, RenamedPlace]): Promise<Site[]> {
  return writing(() => whileCascading(async () => {
    await Promise.all([environmentListsSettled(), restStoreSettled()])
    const answer = await change()
    await reloadSiteFollowers()
    if (renamed) renameTabPlaces(...renamed)
    return answer
  }))
}

export const renameSite = (from: string, to: string): Promise<Site[]> => followed(() => siteCommands.upsertSite(to, from), [{ site: from }, { site: to }])

export const removeSite = (key: string): Promise<Site[]> => followed(() => siteCommands.deleteSite(key))

/** Adds or changes an environment; a new name renames it everywhere. */
export async function saveSiteEnv(input: SiteEnvInput): Promise<Site[]> {
  const from = input.previousEnv?.trim()
  return from && from !== input.env.trim()
    ? followed(() => siteCommands.upsertSiteEnv(input), [{ site: input.site, env: from }, { site: input.site, env: input.env.trim() }])
    : upsertSiteEnv(input)
}

export const removeSiteEnv = (site: string, env: string): Promise<Site[]> => followed(() => siteCommands.deleteSiteEnv(site, env))
