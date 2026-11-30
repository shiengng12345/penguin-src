// Settings › 连接与凭据: everything Vault, Argo CD, Jenkins, Grafana and SLS need, shown in full and edited in place. A
// scene at the top draws the path a request takes (this computer → SASE → the systems) and whether each leg is live.
// Jenkins and Grafana are one for everyone (Grafana with its company certificate and the Argo CD button's mapping); Vault and Argo CD are one per site × environment, a `ConnectionPanel` each. Values are
// stored by Rust (`secret_store`) and shown as stored (the owner's decision of 2026-11-24); no AI tool returns one.
// Sites and environments are added in 站点与环境.
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Lock } from 'lucide-react'

import { EmptyScene, Monogram, PageHead, PRIMARY_BUTTON, Segmented, Sheet, SheetHead, Tile, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { parseSettingsRoute } from '../settings/settingsRoute'
import { saveSiteEnv } from '../sites/siteCascade'
import { jenkinsUrl, listSites, setJenkinsUrl, useSites, type EndpointStatus, type SiteEnv } from '../sites/sitesApi'
import { JenkinsClock } from './JenkinsClock'
import { ConnectionPanel, SYSTEM_NAME, SYSTEM_TONE, needsAttention, panelState, systemIcon, type Held, type PanelState } from './ConnectionPanel'
import { GrafanaArgoLinkCard } from './grafana/GrafanaArgoLink'
import { GrafanaCa } from './grafana/GrafanaCa'
import { credentialStatus, grafanaUrl, setGrafanaUrl, slsSettings, type OpsSystem, type SaseLink, type SlsSettings } from './opsApi'
import { o, useOpsLanguage } from './ops.strings'
import { RouteScene, useSaseLink } from './RouteScene'
import { SlsConnection, slsAddress } from './sls/SlsConnection'
import { IdaasCard } from '../settings/IdaasLogin'

type PlaceSystem = 'vault' | 'argocd'
const PLACE_SYSTEMS: readonly PlaceSystem[] = ['vault', 'argocd']
const key = (system: OpsSystem, site: string, env: string): string => `${system}:${site}/${env}`

/** One system in the scene: its name and, in a few words, how its connections stand. */
function summary(states: readonly PanelState[], link: SaseLink): { tone: LayerTone; word: string; live: boolean } {
  const used = states.filter((state) => state.kind !== 'none' && state.kind !== 'loading')
  if (used.length === 0) return { tone: 'neutral', word: o('creds.sum_none'), live: false }
  if (link === 'blocked') return { tone: 'neutral', word: o('creds.sum_offline'), live: false }
  const bad = used.filter((state) => state.tone === 'bad').length
  if (bad > 0) return { tone: 'bad', word: o('creds.sum_problem', { count: bad }), live: false }
  const todo = used.filter((state) => state.tone === 'warn').length
  if (todo > 0) return { tone: 'warn', word: o('creds.sum_todo', { count: todo }), live: false }
  const ok = used.filter((state) => state.kind === 'ok').length
  return ok === used.length ? { tone: 'ok', word: o('creds.sum_ok', { count: ok }), live: true } : { tone: 'neutral', word: o('creds.sum_saved', { count: used.length }), live: false }
}

/** Settings › 连接与凭据. */
export function OpsCredentials(): ReactElement {
  useOpsLanguage()
  const { sites } = useSites()
  const link = useSaseLink()
  const [held, setHeld] = useState<Record<string, Held>>({})
  // undefined: not read yet. 'failed': it could not be read (never shown as "no address": saving there would replace it).
  const [jenkins, setJenkins] = useState<string | null | undefined | 'failed'>(undefined)
  // Jenkins' last check is kept only while the page is open: the scene says the same as its panel.
  const [jenkinsChecked, setJenkinsChecked] = useState<EndpointStatus | null>(null)
  const [grafana, setGrafana] = useState<string | null | undefined | 'failed'>(undefined)
  const [grafanaChecked, setGrafanaChecked] = useState<EndpointStatus | null>(null)
  const [sls, setSls] = useState<SlsSettings | null | undefined | 'failed'>(undefined)
  const [slsChecked, setSlsChecked] = useState<EndpointStatus | null>(null)
  const [tick, setTick] = useState(0)
  const [filter, setFilter] = useState<'all' | 'attention'>('all')
  const changed = useCallback(() => { setTick((value) => value + 1); void listSites().catch(() => undefined) }, [])

  const rows = sites.flatMap((site) => site.environments.map((env) => ({ site: site.key, env })))
  const rowsKey = rows.map(({ site, env }) => `${site}/${env.env}`).join('|')
  useEffect(() => {
    let live = true
    const ask = (system: OpsSystem, site: string | null, env: string | null): Promise<readonly [string, Held]> =>
      credentialStatus(system, site !== null && env !== null ? { site, env } : null).then((found) => [key(system, site ?? '', env ?? ''), found] as const).catch(() => [key(system, site ?? '', env ?? ''), 'unknown'] as const)
    // Asked with or without an address: a credential left from a removed address is still stored, and shown.
    const asks = [ask('jenkins', null, null), ask('grafana', null, null), ask('sls', null, null), ...rows.flatMap(({ site, env }) => PLACE_SYSTEMS.map((system) => ask(system, site, env.env)))]
    void Promise.all(asks).then((found) => { if (live) setHeld(Object.fromEntries(found)) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowsKey, tick])
  const readJenkins = useCallback(() => { jenkinsUrl().then(setJenkins).catch(() => setJenkins('failed')) }, [])
  useEffect(readJenkins, [readJenkins, tick])
  const readGrafana = useCallback(() => { grafanaUrl().then((found) => setGrafana(found ?? null)).catch(() => setGrafana('failed')) }, [])
  useEffect(readGrafana, [readGrafana, tick])
  const readSls = useCallback(() => { slsSettings().then((found) => setSls(found ?? null)).catch(() => setSls('failed')) }, [])
  useEffect(readSls, [readSls, tick])

  // A link that names one connection (站点与环境's problem sentence) brings it into view, open.
  const [named] = useState(() => {
    const route = parseSettingsRoute(window.location.hash)
    return route.system && route.site && route.env ? key(route.system, route.site, route.env) : null
  })
  const namedPanel = useRef<HTMLDivElement>(null)
  const namedShown = named !== null && rows.some(({ site, env }) => PLACE_SYSTEMS.some((system) => key(system, site, env.env) === named))
  useEffect(() => { if (namedShown) namedPanel.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) }, [namedShown])

  const urlOf = (system: PlaceSystem, env: SiteEnv): string | null => (system === 'vault' ? env.vaultUrl : env.argoUrl)
  const stateOf = (system: PlaceSystem, site: string, env: SiteEnv): PanelState => panelState(system, urlOf(system, env), held[key(system, site, env.env)], system === 'vault' ? env.vaultStatus : env.argoStatus)
  const all = (system: PlaceSystem): PanelState[] => rows.map(({ site, env }) => stateOf(system, site, env))
  const jenkinsAddress = jenkins === 'failed' || jenkins === undefined ? null : jenkins
  const jenkinsState = panelState('jenkins', jenkinsAddress, held[key('jenkins', '', '')], jenkinsChecked)
  const grafanaAddress = grafana === 'failed' || grafana === undefined ? null : grafana
  const grafanaHeld = held[key('grafana', '', '')]
  const grafanaState = panelState('grafana', grafanaAddress, grafanaHeld, grafanaChecked)
  const slsState = panelState('sls', sls === 'failed' ? null : slsAddress(sls), held[key('sls', '', '')], slsChecked)
  const cells = [...all('vault'), ...all('argocd')].filter((state) => state.kind !== 'none')
  const okCount = cells.filter((state) => state.kind === 'ok').length
  const attention = (site: string, env: SiteEnv): boolean => PLACE_SYSTEMS.some((system) => needsAttention(stateOf(system, site, env)))
  const attentionCount = rows.filter(({ site, env }) => attention(site, env)).length
  // With nothing left to look at the filter is gone, and so is its effect: the list is never left empty behind it.
  const filtering = filter === 'attention' && attentionCount > 0
  const shown = filtering ? rows.filter(({ site, env }) => attention(site, env)) : rows
  const saveAddress = (system: PlaceSystem, site: string, env: SiteEnv) => (next: string | null): Promise<unknown> =>
    // Only this system's credential follows: the other address is posted as it is, never confirmed by this save.
    saveSiteEnv({ site, env: env.env, vaultUrl: system === 'vault' ? next : env.vaultUrl, argoUrl: system === 'argocd' ? next : env.argoUrl, confirmed: [system] })

  return (
    <div data-testid="ops-credentials">
      <PageHead src="/nav/vault.png" title={o('creds.page_title')} lead={o('creds.page_lead')} />
      <RouteScene testId="creds-scene" link={link} rows={([['jenkins', [jenkinsState]], ['grafana', [grafanaState]], ['sls', [slsState]], ['vault', all('vault')], ['argocd', all('argocd')]] as const).map(([system, states]) => ({ key: system, icon: systemIcon(system), tone: SYSTEM_TONE[system], name: SYSTEM_NAME[system], state: summary(states, link) }))} />

      <Sheet label="Jenkins" testId="creds-jenkins-card">{/* i18n-ignore: product name */}
        {jenkins === 'failed' ? (
          <div className="flex items-center gap-3 px-4 py-4 text-sm" data-testid="jenkins-address-failed">
            <Tile icon={systemIcon('jenkins')} tone={SYSTEM_TONE.jenkins} />
            <span className="flex-1 text-destructive">{o('creds.address_read_failed')}</span>
            <button type="button" className={PRIMARY_BUTTON} onClick={readJenkins}>{o('common.retry')}</button>
          </div>
        ) : jenkins !== undefined && (
          <ConnectionPanel bare system="jenkins" place={null} url={jenkins} status={null} held={held[key('jenkins', '', '')]} sub={o('creds.jenkins_sub')}
            onSaveAddress={async (next) => setJenkins(await setJenkinsUrl(next))} onChanged={changed} onChecked={setJenkinsChecked} testId="creds-jenkins" />
        )}
        {jenkins !== undefined && jenkins !== 'failed' && jenkins !== null && (
          <JenkinsClock />
        )}
      </Sheet>

      <Sheet label="Grafana" testId="creds-grafana-card">{/* i18n-ignore: product name */}
        {grafana === 'failed' ? (
          <div className="flex items-center gap-3 px-4 py-4 text-sm" data-testid="grafana-address-failed">
            <Tile icon={systemIcon('grafana')} tone={SYSTEM_TONE.grafana} />
            <span className="flex-1 text-destructive">{o('creds.address_read_failed')}</span>
            <button type="button" className={PRIMARY_BUTTON} onClick={readGrafana}>{o('common.retry')}</button>
          </div>
        ) : grafana !== undefined && (
          <>
            <ConnectionPanel bare system="grafana" place={null} url={grafana} status={null} held={grafanaHeld} sub={o('creds.grafana_sub')}
              onSaveAddress={async (next) => setGrafana(await setGrafanaUrl(next))} onChanged={changed} onChecked={setGrafanaChecked} testId="creds-grafana" />
            <div className="border-t border-[var(--pg-ly-line-soft)]"><GrafanaCa url={grafana} /></div>
          </>
        )}
      </Sheet>
      <IdaasCard />
      {/* The same SLS block as Ops › 日志's connection page (one component): its own scene and cards, no sheet around it. */}
      {sls === 'failed' ? (
        <Sheet label="SLS" testId="creds-sls-card">{/* i18n-ignore: product name */}
          <div className="flex items-center gap-3 px-4 py-4 text-sm" data-testid="sls-settings-failed">
            <Tile icon={systemIcon('sls')} tone={SYSTEM_TONE.sls} />
            <span className="flex-1 text-destructive">{o('creds.address_read_failed')}</span>
            <button type="button" className={PRIMARY_BUTTON} onClick={readSls}>{o('common.retry')}</button>
          </div>
        </Sheet>
      ) : sls !== undefined && (
        <section aria-label="SLS" data-testid="creds-sls-card">{/* i18n-ignore: product name */}
          <SlsConnection settings={sls} held={held[key('sls', '', '')]} onSettings={setSls} onChanged={changed} onChecked={setSlsChecked} testId="creds-sls" />
        </section>
      )}
      <GrafanaArgoLinkCard ready={grafanaAddress !== null && grafanaHeld !== undefined && grafanaHeld !== 'unknown' && grafanaHeld.set} />

      <Sheet label={o('creds.grid_title')} testId="creds-places">
        <SheetHead icon={systemIcon('vault')} tone="warn" title={o('creds.grid_title')} sub={o('creds.grid_sub')}>
          {cells.length > 0 && (
            <>
              <span aria-hidden="true" className="flex gap-[3px]">
                {cells.slice(0, 16).map((state, index) => <i key={index} className={cn('h-1.5 w-3.5 rounded-round', state.tone === 'ok' ? 'bg-success' : state.tone === 'bad' ? 'bg-destructive' : state.tone === 'warn' ? 'bg-[var(--pg-ly-warn-ink)]' : 'bg-border')} />)}
              </span>
              <span className="text-xs text-muted-foreground" data-testid="creds-connected">{o('creds.connected_of', { ok: okCount, all: cells.length })}</span>
            </>
          )}
          {attentionCount > 0 && (
            <Segmented<'all' | 'attention'> label={o('creds.filter')} value={filtering ? 'attention' : 'all'} onChange={setFilter} testId="creds-filter"
              options={[{ value: 'all', label: o('creds.filter_all') }, { value: 'attention', label: o('creds.filter_attention', { count: attentionCount }) }]} />
          )}
        </SheetHead>
        {rows.length === 0 ? (
          <EmptyScene compact testId="creds-grid-empty" title={o('creds.grid_empty')} lead={o('creds.grid_empty_lead')}>
            <a className={cn(PRIMARY_BUTTON, 'no-underline')} href="#settings/sites">{o('creds.go_sites')}</a>
          </EmptyScene>
        ) : (
          <div data-testid="creds-grid">
            {sites.filter((site) => shown.some((row) => row.site === site.key)).map((site) => (
              <div key={site.key}>
                <div className="flex items-center gap-2 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-2 text-sm font-semibold">
                  <Monogram name={site.key} size="xs" />{site.key}
                  <span className="text-xs font-normal text-muted-foreground">{o('creds.envs_count', { count: site.environments.length })}</span>
                </div>
                {shown.filter((row) => row.site === site.key).map(({ env }) => (
                  <div key={env.env} className="border-t border-[var(--pg-ly-line-soft)] px-3.5 pb-3 pt-2.5" data-testid={`creds-row-${site.key}-${env.env}`}>
                    <div className="mx-0.5 mb-2 text-sm font-semibold">{env.env}</div>
                    <div className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
                      {PLACE_SYSTEMS.map((system) => {
                        const id = key(system, site.key, env.env)
                        return (
                          <div key={system} ref={id === named ? namedPanel : undefined} className="min-w-0">
                            <ConnectionPanel system={system} place={{ site: site.key, env: env.env }} url={urlOf(system, env)} held={held[id]}
                              status={system === 'vault' ? env.vaultStatus : env.argoStatus} startEditing={id === named}
                              onSaveAddress={saveAddress(system, site.key, env)} onChanged={changed} testId={`creds-${system}-${site.key}-${env.env}`} />
                          </div>
                        )
                      })}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </Sheet>
      <p className="mx-1 mt-1 flex items-center gap-2 text-xs text-muted-foreground"><Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{o('creds.note')}</p>
    </div>
  )
}
