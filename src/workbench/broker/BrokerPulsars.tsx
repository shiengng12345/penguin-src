// The Broker's first page: every Pulsar kept on this machine, under the owner's own sites. It reads what is stored,
// then tests each Pulsar once (read-only, a few at a time, not again for five minutes; 检测 / 全部检测 test again).
import { useEffect, useState, type ReactElement } from 'react'
import { Plus, RadioTower, Search } from 'lucide-react'

import { brokerApi, type BrokerConnection } from './brokerApi'
import {
  CopyId, EmptyScene, Monogram, PRIMARY_BUTTON, PageHead, ROW_BUTTON, ROW_PRIMARY_BUTTON, Segmented, Sheet, SheetHead,
  StatusPill, Tag, Tile, notify, untrustedNodes, usePinned, type LayerTone,
} from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { BrokerCanvas, pulsarHealth, pulsarState, useSendingSwitch, type PulsarHealth } from './BrokerConnections'
import { BrokerProblem, mytTime, reasonWords } from './BrokerParts'
import { usePulsarChecks, type PulsarCheck } from './pulsarListCheck'
import { addPulsarHref, connectionHref, pulsarMoreHref } from './brokerRoutes'
import { placeOf, type PulsarPlace } from './pulsarPlace'
import { NO_ENVIRONMENT_LISTS, siteListsOf, type SiteLists } from '../client/siteLists'
import { SiteEnvironmentPicker } from '../client/SiteEnvironmentPicker'
import { bindPulsar, useSites, type Site } from '../sites/sitesApi'
import { statusWord } from '../sites/statusWord'
import { RouteScene, useSaseLink, type SceneRow } from '../vault/RouteScene'

/** Beside Open, the one button a row is for: no box until the pointer is on it. */
const QUIET_BUTTON = cn(ROW_BUTTON, 'border-transparent bg-transparent text-muted-foreground hover:text-foreground')

export interface PulsarGroup { site: string | null; rows: Array<{ connection: BrokerConnection; place: PulsarPlace | null }> }

/** The Pulsars under the owner's sites, in the sites' own order and each site's environments' order (a site with
 *  none is left out), then the Pulsars bound nowhere. */
export function groupBySite(sites: readonly Site[], connections: readonly BrokerConnection[]): PulsarGroup[] {
  const rows = connections.map((connection) => ({ connection, place: placeOf(sites, connection.id) }))
  const byName = (a: PulsarGroup['rows'][number], b: PulsarGroup['rows'][number]): number => a.connection.name.localeCompare(b.connection.name)
  const groups = sites.map((site): PulsarGroup => {
    const order = (env: string | undefined): number => site.environments.findIndex((one) => one.env === env)
    return { site: site.key, rows: rows.filter((row) => row.place?.site === site.key).sort((a, b) => order(a.place?.env) - order(b.place?.env) || byName(a, b)) }
  }).filter((group) => group.rows.length > 0)
  const unbound = rows.filter((row) => row.place === null).sort(byName)
  return unbound.length > 0 ? [...groups, { site: null, rows: unbound }] : groups
}

function PulsarRow(props: {
  connection: BrokerConnection
  place: PulsarPlace | null
  lists: SiteLists
  onSending(connection: BrokerConnection, stop: boolean): void
  check: PulsarCheck | undefined
  onCheck(): void
}): ReactElement {
  const { connection, place } = props
  const state = pulsarState(connection)
  const shown = props.check === undefined || connection.status === 'ARCHIVED' ? { ...state, title: undefined } : checkState(props.check)
  const archived = connection.status === 'ARCHIVED'
  const stopped = connection.stopped_at_ms !== null
  const settings = pulsarMoreHref(connection.id, 'settings')
  const bind = (next: PulsarPlace): void => {
    bindPulsar(connection.id, next).catch((error: unknown) => notify('error', error instanceof Error ? error.message : String(error)))
  }
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-[var(--pg-ly-line-soft)] px-4 py-3" data-testid={`broker-pulsar-${connection.id}`} data-state={archived ? 'archived' : stopped ? 'stopped' : 'sending'}>
      <Tile icon={<RadioTower />} tone={state.mark} />
      <div className="min-w-0 flex-1 basis-[300px]">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {/* An archived Pulsar opens no topic: its name leads to what can still be read, its settings. */}
          <a className="text-[14.5px] font-semibold leading-5 text-foreground no-underline hover:underline" href={archived ? settings : connectionHref(connection.id)}>{connection.name}</a>
          {place !== null && <Tag>{place.env}</Tag>}
          <span title={shown.title} aria-live="polite" data-testid={`broker-pulsar-${connection.id}-state`}>
            <StatusPill tone={shown.tone} live={shown.live} dot>{shown.word}</StatusPill>{shown.title !== undefined && <span className="sr-only">{shown.title}</span>}
          </span>
          {!archived && stopped && <StatusPill tone="warn" dot>{t('broker.stopped')}</StatusPill>}
          {!archived && <Tag tone={connection.read_only ? 'neutral' : 'accent'}>{t(connection.read_only ? 'broker.pulsar.readOnly' : 'broker.pulsar.canSend')}</Tag>}
        </div>
        <div className="mt-0.5 flex items-center gap-1">
          <bdi className="min-w-0 break-all font-mono text-[12.5px] leading-[1.45] text-[var(--pg-ly-info)]">{untrustedNodes(connection.service_url, false)}</bdi>
          <CopyId iconOnly value={connection.service_url} label={t('broker.connection.copy', { what: t('broker.connection.serviceUrl') })} />
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5">
        {/* Bound right here: Settings › 站点与环境 binds the same thing, and is not the only way. */}
        {!archived && place === null && props.lists.pairs.length > 0 && (
          <span data-testid={`broker-pulsar-${connection.id}-bind`}>
            <SiteEnvironmentPicker lists={props.lists} label={t('broker.pulsar.placeOf', { name: connection.name })} none={t('broker.pulsar.bind')} value={{ site: '', environment: '' }} onChange={(next) => bind({ site: next.site, env: next.environment })} className="h-7" />
          </span>
        )}
        {!archived && (
          <button type="button" className={QUIET_BUTTON} onClick={() => props.onSending(connection, !stopped)}>
            {stopped ? t('broker.connection.resume') : t('broker.connection.stop')}
          </button>
        )}
        {!archived && (
          <button type="button" className={QUIET_BUTTON} disabled={props.check?.state === 'checking'} onClick={props.onCheck} data-testid={`broker-pulsar-${connection.id}-check`}>
            {t('broker.pulsar.check')}
          </button>
        )}
        <a className={cn(QUIET_BUTTON, 'no-underline')} href={settings} data-testid={`broker-pulsar-${connection.id}-settings`}>{t('broker.more.settings')}</a>
        {!archived && <a className={cn(ROW_PRIMARY_BUTTON, 'pg-ly-press no-underline')} href={connectionHref(connection.id)} data-testid={`broker-pulsar-${connection.id}-open`}>{t('broker.pulsar.open')}</a>}
      </div>
    </div>
  )
}

/** What a row's chip says after a test from this list; the reason and the time (MYT) on hover. */
function checkState(check: PulsarCheck): { tone: LayerTone; word: string; live: boolean; title: string | undefined } {
  if (check.state === 'checking') return { tone: 'neutral', word: t('broker.pulsar.checking'), live: false, title: undefined }
  const title = [check.reason === null ? null : reasonWords(check.reason), t('broker.pulsar.checkedAt', { time: mytTime(check.at) })].filter((one) => one !== null).join('\n')
  if (check.status === 'ok') return { tone: 'ok', word: t('broker.pulsar.checkedOk', { ms: check.ms ?? 0 }), live: true, title }
  if (check.status === 'timeout') return { tone: 'warn', word: t('broker.pulsar.timeout'), live: false, title }
  return { tone: 'bad', word: statusWord(check.status), live: false, title }
}

/** The far end of the scene: how many Pulsars answered their last test, how many did not, how many were never tested. */
/** Pulsar is not probed by the network check: each count follows the Pulsars' own tests, never the check. */
export function sceneRows(connections: readonly BrokerConnection[]): SceneRow[] {
  const count = (health: PulsarHealth): number => connections.filter((one) => pulsarHealth(one) === health).length
  const row = (key: PulsarHealth, name: string, tone: LayerTone): SceneRow => {
    const total = count(key)
    return { key, icon: <RadioTower />, tone: total > 0 ? tone : 'neutral', name, state: { tone: total > 0 ? tone : 'neutral', word: t('broker.pulsar.sceneCount', { count: total }), live: key === 'ok' && total > 0 } }
  }
  return [row('ok', statusWord('ok'), 'ok'), row('bad', t('broker.pulsar.sceneProblem'), 'bad'), row('unchecked', statusWord(null), 'neutral')]
}

type Read = { connections: BrokerConnection[] } | { error: string; details?: Record<string, unknown> } | null

export function BrokerPulsars(): ReactElement {
  const { sites } = useSites()
  const link = useSaseLink()
  const [tick, setTick] = useState(0)
  const [read, setRead] = useState<Read>(null)
  const [text, setText] = useState('')
  const [show, setShow] = useState<'current' | 'archived'>('current')
  const listHead = usePinned<HTMLElement>(text, show)
  useEffect(() => {
    const abort = new AbortController()
    void brokerApi.listConnections({ signal: abort.signal }).then((result) => {
      if (!abort.signal.aborted) setRead(result.ok ? { connections: result.data } : { error: result.message, details: result.details })
    })
    return () => abort.abort()
  }, [tick])
  const reload = (): void => setTick((value) => value + 1)
  const setSending = useSendingSwitch(reload)
  const testable = read !== null && !('error' in read) ? read.connections.filter((one) => one.status !== 'ARCHIVED').map((one) => one.id) : null
  const checks = usePulsarChecks(testable, brokerApi.checkConnection, reload)
  const checkButton = (ids: readonly string[], label: string, testId: string): ReactElement => (
    <button type="button" className={QUIET_BUTTON} aria-label={label} disabled={ids.every((id) => checks.checkOf(id)?.state === 'checking')} onClick={() => checks.check(ids)} data-testid={testId}>
      {t('broker.pulsar.checkAll')}
    </button>
  )
  const add = (
    <a className={cn(PRIMARY_BUTTON, 'pg-ly-press shrink-0 no-underline')} data-testid="broker-add-pulsar" href={addPulsarHref()}>
      <Plus />{t('broker.pulsar.add')}
    </a>
  )
  if (read !== null && !('error' in read) && read.connections.length === 0) {
    return (
      <BrokerCanvas testId="broker-pulsars" centred>
        <EmptyScene testId="broker-no-pulsar" title={t('broker.pulsar.emptyTitle')} lead={t('broker.pulsar.empty')}
          steps={[{ title: t('broker.pulsar.stepAdd'), text: t('broker.pulsar.stepAddText') }, { title: t('broker.pulsar.stepTest'), text: t('broker.pulsar.stepTestText') }, { title: t('broker.pulsar.stepSend'), text: t('broker.pulsar.stepSendText') }]}>{add}</EmptyScene>
      </BrokerCanvas>
    )
  }
  const head = <PageHead title={t('broker.pulsar.title')} lead={t('broker.pulsar.lead')}>{add}</PageHead>
  if (read === null || 'error' in read) {
    return (
      <BrokerCanvas testId="broker-pulsars">
        {head}
        {read !== null && <BrokerProblem message={read.error} details={read.details} onRetry={reload} />}
      </BrokerCanvas>
    )
  }
  const all = read.connections
  const archived = all.filter((one) => one.status === 'ARCHIVED')
  const current = all.filter((one) => one.status !== 'ARCHIVED')
  const needle = text.trim().toLowerCase()
  const shown = (show === 'archived' ? archived : current).filter((one) => needle === '' || one.name.toLowerCase().includes(needle) || one.service_url.toLowerCase().includes(needle))
  const groups = groupBySite(sites, shown)
  const lists = siteListsOf(NO_ENVIRONMENT_LISTS, sites)
  const counts: Array<[LayerTone, string, number]> = [
    ['accent', t('broker.pulsar.canSend'), current.filter((one) => !one.read_only).length],
    ['neutral', t('broker.pulsar.readOnly'), current.filter((one) => one.read_only).length],
    ['warn', t('broker.stopped'), current.filter((one) => one.stopped_at_ms !== null).length],
  ]
  return (
    <BrokerCanvas testId="broker-pulsars">
      {head}
      <RouteScene testId="broker-scene" link={link} rows={sceneRows(current)} />
      {/* Its head (the search, the show switch) stays at the top while the list scrolls (owner 2026-12-06): clipped, not
          hidden, so the card is no scroll box of its own and the head can stick to the page's. */}
      <Sheet label={t('broker.pulsar.title')} testId="broker-pulsar-list" className="overflow-clip">
        <SheetHead ref={listHead} className="sticky top-0 z-10 bg-[var(--pg-ly-sheet)]" icon={<RadioTower />} tone="neutral" title={`${current.length} ${t(current.length === 1 ? 'broker.pulsar.item_one' : 'broker.pulsar.item_other')}`}
          sub={<span className="flex flex-wrap gap-1.5 pt-1" data-testid="broker-pulsar-counts">{counts.filter(([, , count]) => count > 0).map(([tone, word, count]) => <Tag key={word} tone={tone}>{word} {count}</Tag>)}</span>}>
          {all.length > 6 && (
            <label className="relative block w-52 max-md:w-full">
              <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              {/* No hint text inside the field: the magnifier says what it is, its name is for a screen reader. */}
              <input type="search" value={text} aria-label={t('broker.pulsar.search')} onChange={(event) => setText(event.target.value)} data-testid="broker-pulsar-search"
                className="h-8 w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-8 pr-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
            </label>
          )}
          {show === 'current' && current.length > 0 && checkButton(current.map((one) => one.id), t('broker.pulsar.checkAll'), 'broker-pulsars-check-all')}
          {archived.length > 0 && (
            <Segmented<'current' | 'archived'> label={t('broker.pulsar.title')} value={show} onChange={setShow} testId="broker-pulsars-show"
              options={[{ value: 'current', label: t('broker.connection.showCurrent') }, { value: 'archived', label: `${t('broker.connection.showArchived')} ${archived.length}` }]} />
          )}
        </SheetHead>
        {groups.length === 0 && (
          <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-4 text-[13px] text-muted-foreground" data-testid="broker-pulsars-none">
            {t(needle !== '' ? 'broker.pulsar.noneMatch' : 'broker.pulsar.noneArchived')}
          </p>
        )}
        {groups.map((group) => (
          <section key={group.site ?? '.none'} aria-label={group.site ?? t('broker.pulsar.noSite')} data-testid={`broker-site-${group.site ?? 'none'}`}>
            {/* A band per site only where the owner has sites: with none, the Pulsars are simply listed. */}
            {sites.length > 0 && (
              <h3 className="flex flex-wrap items-center gap-2 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-2 text-[13px] font-semibold">
                {group.site !== null ? <><Monogram name={group.site} size="xs" />{group.site}</> : t('broker.pulsar.noSite')}
                <span className="font-normal tabular-nums text-muted-foreground">{group.rows.length}</span>
                {group.site === null && lists.pairs.length > 0 && <span className="font-normal text-muted-foreground">{t('broker.pulsar.noSiteHelp')}</span>}
                {show === 'current' && <span className="ml-auto font-normal">{checkButton(group.rows.map((row) => row.connection.id), t('broker.pulsar.checkSite', { site: group.site ?? t('broker.pulsar.noSite') }), `broker-site-${group.site ?? 'none'}-check`)}</span>}
              </h3>
            )}
            {group.rows.map(({ connection, place }) => (
              <PulsarRow key={connection.id} connection={connection} place={place} lists={lists} onSending={(row, stop) => { void setSending(row, stop) }}
                check={checks.checkOf(connection.id)} onCheck={() => checks.check([connection.id])} />
            ))}
          </section>
        ))}
      </Sheet>
    </BrokerCanvas>
  )
}
