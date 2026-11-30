// 数据与缓存 › 旧版留下的环境: Client environments that belong to no site. An earlier Penguin kept environments
// without sites, and its own list of them; no picker lists one, so each is put on a site the owner picks here, or
// deleted (all at once, after one question). Nothing is put anywhere on its own: there is no default site.
// Shown only while there are any. Names and variable names only: a value is never shown here.
import { useState, type ReactElement } from 'react'
import { Archive } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, FilterSelect, ROW_BUTTON, ROW_DANGER_BUTTON, Sheet, SheetHead, Tag, TEXT_BUTTON, notify } from '../../components/page'
import type { ClientProtocol } from '../../client/clientApi'
import { environmentLists, writeEnvironmentLists } from '../../client/penguinClientApi'
import { ENVIRONMENT_PROTOCOLS, listedEnvironments, siteOf, type StoredEnvironment } from '../../client/penguinEnvironments'
import { unlanded, useEnvironmentLists } from '../../client/siteLists'
import { landSiteEnv, sameKey, useSites, type Site } from '../../sites/sitesApi'
import { ErrorNote, saveFailed } from '../parts'
import { s } from '../settings.strings'

const PROTOCOL_NAMES: Record<ClientProtocol, string> = { 'grpc-web': 'gRPC-Web', grpc: 'gRPC', sdk: 'JS-SDK' } // i18n-ignore: protocol names
const unsitedIn = (list: readonly StoredEnvironment[]): StoredEnvironment[] => list.filter((one) => !siteOf(one) && one.name.trim() !== '')

/** One environment with no site: its name, protocol and variable names (never a value), and “放到站点…”. */
function UnsitedRow(props: { protocol: ClientProtocol; stored: StoredEnvironment; sites: readonly Site[] }): ReactElement {
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const name = props.stored.name.trim()
  // The same name on that site in this list would hide one of the two again.
  const taken = (site: string): boolean => environmentLists()[props.protocol].some((one) => sameKey(siteOf(one), site) && sameKey(one.name, name))
  const place = async (site: string): Promise<void> => {
    if (taken(site)) return
    setError(null)
    try {
      const list = environmentLists()[props.protocol]
      await writeEnvironmentLists([{ protocol: props.protocol, environments: list.map((one) => (one.id === props.stored.id && !siteOf(one) ? { ...one, site } : one)) }])
      // It becomes an environment of that site at once, as landing would make it.
      for (const missing of unlanded(listedEnvironments(environmentLists(), site), props.sites)) await landSiteEnv(missing.site, missing.env)
      setChoosing(false)
    } catch (failure) { setError(failure) }
  }
  const names = props.stored.variables.map((one) => one.key.trim()).filter(Boolean)
  return (
    <li className="flex flex-col gap-1.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-2" data-testid={`unsited-${props.protocol}-${props.stored.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-[13px] font-semibold">{name}</span>
        <Tag>{PROTOCOL_NAMES[props.protocol]}</Tag>
        <span className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground" title={names.join(', ')}>{names.length > 0 ? s('sites.unsited_vars', { list: names.join(', ') }) : s('sites.unsited_no_vars')}</span>
        {props.sites.length > 0 && !choosing && <button type="button" className={ROW_BUTTON} onClick={() => setChoosing(true)}>{s('sites.place')}</button>}
      </div>
      {choosing && (
        <div className="flex flex-wrap items-center gap-2">
          <FilterSelect label={s('sites.place_label')} value="" className="h-8 w-56"
            options={[{ value: '', label: s('sites.place_label') }, ...props.sites.map((site) => ({ value: site.key, label: site.key, disabled: taken(site.key), hint: taken(site.key) ? s('sites.place_taken') : undefined }))]}
            onChange={(site) => { if (site) void place(site) }} />
          <button type="button" className={TEXT_BUTTON} onClick={() => setChoosing(false)}>{s('common.cancel')}</button>
        </div>
      )}
      {error !== null && <ErrorNote sentence={saveFailed(error)} />}
    </li>
  )
}

export function UnsitedEnvironments(): ReactElement | null {
  const { sites } = useSites()
  const lists = useEnvironmentLists()
  const [asking, setAsking] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const unsited = ENVIRONMENT_PROTOCOLS.flatMap((protocol) => unsitedIn(lists[protocol]).map((stored) => ({ protocol, stored })))
  if (unsited.length === 0) return null
  const removeAll = async (): Promise<void> => {
    setBusy(true)
    try {
      // Read again at the click: only what has no site now goes, whatever was placed meanwhile stays.
      const now = environmentLists()
      const writes = ENVIRONMENT_PROTOCOLS.filter((protocol) => unsitedIn(now[protocol]).length > 0)
        .map((protocol) => ({ protocol, environments: now[protocol].filter((one) => siteOf(one) || one.name.trim() === '') }))
      await writeEnvironmentLists(writes)
      setAsking(false); setError(null)
      notify('success', s('sites.unsited_deleted', { count: unsited.length }))
    } catch (failure) { setError(failure) } finally { setBusy(false) }
  }
  return (
    <Sheet label={s('sites.unsited_title')} testId="unsited-envs">
      <SheetHead icon={<Archive />} tone="neutral" title={s('sites.unsited_title')} sub={s(sites.length > 0 ? 'sites.unsited_help' : 'sites.unsited_need_site')}>
        <span className="text-xs text-muted-foreground" data-testid="unsited-count">{s('sites.unsited_count', { count: unsited.length })}</span>
        <button type="button" className={ROW_DANGER_BUTTON} onClick={() => { setError(null); setAsking(true) }} data-testid="unsited-delete-all">{s('sites.unsited_delete_all')}</button>
      </SheetHead>
      <ul>
        {unsited.map(({ protocol, stored }) => <UnsitedRow key={`${protocol}:${stored.id}`} protocol={protocol} stored={stored} sites={sites} />)}
      </ul>
      {asking && (
        <ConfirmDialog title={s('sites.unsited_delete_title', { count: unsited.length })} onClose={() => { if (!busy) setAsking(false) }}
          footer={<><button type="button" className={TEXT_BUTTON} disabled={busy} onClick={() => setAsking(false)}>{s('common.cancel')}</button><button type="button" className={DANGER_BUTTON} disabled={busy} aria-busy={busy} onClick={() => void removeAll()} data-testid="unsited-delete-confirm">{s('common.confirm_delete')}</button></>}>
          <p>{s('sites.unsited_delete_hint')}</p>
          {error !== null && <div className="mt-2"><ErrorNote sentence={saveFailed(error)} /></div>}
        </ConfirmDialog>
      )}
    </Sheet>
  )
}
