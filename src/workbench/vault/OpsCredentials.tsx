// Settings › 连接与凭据: everything Vault, Argo CD, Jenkins, Grafana, SLS and the platform need, shown in full and edited
// in place. A scene at the top (EnvScene) draws the path a request takes (this computer → the network check → the
// systems) for the environment the owner points at below, and whether each leg is live.
// The platform (PlatformCard), Jenkins and Grafana are one for everyone (Grafana with its company certificate and the Argo CD button's mapping); Vault and Argo CD are one per site × environment, a `ConnectionPanel` each. Values are
// stored by Rust (`secret_store`) and shown as stored (the owner's decision of 2026-11-24); no AI tool returns one.
// With the platform saved, a place is linked to one of its 平台环境 (chosen from the list, never guessed) and each of
// its two systems goes direct or through the platform (PlatformRoute: Rust's `ops_capabilities` says what goes where).
// When the token stops (expired or refused) Rust says so (`platform-token`): the card, the places and the 要处理的 count
// are read again, and `#settings/connections/platform` (the token strip's 换令牌) opens the 平台 form.
// Sites and environments are added in 站点与环境.
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { Eye, Lock } from 'lucide-react'

import { BELOW_PINS, EmptyScene, PageHead, PRIMARY_BUTTON, Segmented, Sheet, SheetHead, Tag, Tile, notify, usePinned } from '../components/page'
import { cn } from '../features/workbench/cn'
import { envDotColour } from '../sites/envColour'
import { parseSettingsRoute, settingsRouteHash } from '../settings/settingsRoute'
import { saveSiteEnv } from '../sites/siteCascade'
import { jenkinsUrl, listSites, setJenkinsUrl, setPlatformRoute, useSites, type EndpointStatus, type PlatformLink, type PlatformWay, type SiteEnv } from '../sites/sitesApi'
import { JenkinsClock } from './JenkinsClock'
import { useTokenTold } from './capabilities'
import { ConnectionPanel, SYSTEM_NAME, SYSTEM_TONE, needsAttention, panelState, systemIcon, type ConnectionPanelProps, type Held, type PanelState } from './ConnectionPanel'
import { EnvScene, type SceneState, type SceneSystem } from './EnvScene'
import { GrafanaArgoLinkCard } from './grafana/GrafanaArgoLink'
import { GrafanaCa } from './grafana/GrafanaCa'
import { useLeave } from './motion'
import { credentialStatus, errorText, grafanaUrl, opsCapabilities, platformState, setGrafanaUrl, slsSettings, type Capabilities, type OpsSystem, type PlatformState, type SlsSettings, type TokenState } from './opsApi'
import { tn } from '../lib/i18n'
import { o, useOpsLanguage } from './ops.strings'
import { EnvList, PlatformCard, linkName, pillOf } from './PlatformCard'
import { LinkButton, RouteDetails, RouteRow, ViewOnlyNote, viewOnlyAt, type PlaceSystem } from './PlatformRoute'
import { useSaseLink, type SaseLink } from './RouteScene'
import { SlsConnection, slsAddress } from './sls/SlsConnection'
import { IdaasCard } from '../settings/IdaasLogin'

const PLACE_SYSTEMS: readonly PlaceSystem[] = ['vault', 'argocd']
const key = (system: OpsSystem, site: string, env: string): string => `${system}:${site}/${env}`
const placeKey = (site: string, env: string): string => `${site}/${env}`
/** How long the pointer rests on an environment before the scene draws it: passing over others on the way does not. */
const DWELL_MS = 350

/** A place's Vault or Argo CD in the scene: its panel's own word (nothing saved, or the network down, as the others say it). */
function stands(state: PanelState, link: SaseLink): SceneState {
  if (state.kind === 'none' || state.kind === 'loading') return { tone: 'neutral', word: o('creds.sum_none'), live: false }
  if (link === 'blocked') return { tone: 'neutral', word: o('creds.sum_offline'), live: false }
  return { tone: state.tone, word: state.word, live: state.kind === 'ok' }
}

/** A place's system goes through the platform and that part has stopped because the token did (Rust's `stopped`, the
 *  rule 要处理的 counts by): its green pill is about the direct connection alone, and with none it says what stopped it.
 *  A platform part waiting for anything else (a token not read yet, the platform not reached) is not a stop. */
const stoppedAt = (caps: Capabilities | null | undefined, system: PlaceSystem): boolean => caps?.stopped === true && caps[system].route === 'platform'
const STOPPED_BY: Partial<Record<TokenState, Parameters<typeof o>[0]>> = { expired: 'creds.route_pill_expired', rejected: 'creds.route_pill_rejected' }
/** The pill of a system whose platform part stopped: its direct connection, when that is connected. */
const directOnly = (state: PanelState, caps: Capabilities | null | undefined, system: PlaceSystem): ConnectionPanelProps['pill'] =>
  (state.kind === 'ok' && stoppedAt(caps, system) ? { tone: 'ok', word: o('creds.cell_ok_direct'), live: true } : undefined)

/** One system in the scene: its name and, in a few words, how its connections stand. */
function summary(system: OpsSystem, states: readonly PanelState[], link: SaseLink): SceneState {
  const used = states.filter((state) => state.kind !== 'none' && state.kind !== 'loading')
  if (used.length === 0) return { tone: 'neutral', word: o('creds.sum_none'), live: false }
  // SLS is not probed by the network check: every checked address down says nothing about it.
  if (link === 'blocked' && system !== 'sls') return { tone: 'neutral', word: o('creds.sum_offline'), live: false }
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
  const [platform, setPlatform] = useState<PlatformState | undefined | 'failed'>(undefined)
  const [tick, setTick] = useState(0)
  const [filter, setFilter] = useState<'all' | 'attention'>('all')
  const placesHead = usePinned<HTMLElement>(filter)
  const changed = useCallback(() => { setTick((value) => value + 1); void listSites().catch(() => undefined) }, [])
  // Rust said the token's state changed: the card and every place's answer are read again (no network for either).
  const told = useTokenTold()
  // What Rust says goes which way at each place that can go through the platform (`failed`: what it said instead).
  const [caps, setCaps] = useState<Record<string, Capabilities | { failed: unknown }>>({})
  // The environment the scene draws (the first one shown until another is pointed at), the one system whose
  // operations are listed by name, and the place a 平台环境 is being chosen for (`want`: the switch that asked).
  const [looked, setLooked] = useState<string | null>(null)
  const [details, setDetails] = useState<string | null>(null)
  const [picking, setPicking] = useState<{ site: string; env: SiteEnv; want?: PlaceSystem } | null>(null)
  const picker = useLeave(picking !== null)
  const [picked, setPicked] = useState(picking)
  if (picking !== null && picked !== picking) setPicked(picking)

  const rows = sites.flatMap((site) => site.environments.map((env) => ({ site: site.key, env })))
  const rowsKey = rows.map(({ site, env }) => `${site}/${env.env}`).join('|')
  useEffect(() => {
    let live = true
    const ask = (system: OpsSystem, site: string | null, env: string | null): Promise<readonly [string, Held]> =>
      credentialStatus(system, site !== null && env !== null ? { site, env } : null).then((found) => [key(system, site ?? '', env ?? ''), found] as const).catch(() => [key(system, site ?? '', env ?? ''), 'unknown'] as const)
    // Asked with or without an address: a credential left from a removed address is still stored, and shown.
    const asks = [ask('jenkins', null, null), ask('grafana', null, null), ask('sls', null, null), ask('platform', null, null), ...rows.flatMap(({ site, env }) => PLACE_SYSTEMS.map((system) => ask(system, site, env.env)))]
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
  // Opened, a /me 10 minutes old or more is read again (one read of the token's quota); after that, what Rust kept.
  // Opened means read: a first read that failed leaves 重试 to ask for the refresh again.
  const platformOpened = useRef(false)
  const readPlatform = useCallback(() => {
    platformState(!platformOpened.current).then((read) => { platformOpened.current = true; setPlatform(read) }).catch(() => setPlatform('failed'))
  }, [])
  useEffect(readPlatform, [readPlatform, tick, told])
  // The platform as saved: with an address and a token, the 平台环境 its last /me listed can be chosen for a place.
  const plat = platform === undefined || platform === 'failed' ? null : platform
  const me = plat !== null && plat.address !== null && plat.tokenSaved ? plat.me : null
  const linkable = me !== null && me.environments.some((one) => one.usable)
  // Asked once the platform's own read is in (it reads a stale /me again: the places then find it fresh), for every
  // place that is linked or could be; again after any save, and when a place's link, ways or addresses change.
  const routed = platform === undefined ? [] : rows.filter(({ env }) => env.platform || linkable)
  const routedKey = routed.map(({ site, env }) => [site, env.env, env.platform ? linkName(env.platform) : '', env.vaultRoute, env.argoRoute, env.vaultUrl, env.argoUrl].join('\u0001')).join('|')
  useEffect(() => {
    let live = true
    void Promise.all(routed.map(({ site, env }) => opsCapabilities({ site, env: env.env }).catch((failed: unknown) => ({ failed })).then((read) => [placeKey(site, env.env), read] as const)))
      .then((found) => { if (live) setCaps(Object.fromEntries(found)) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routedKey, tick, told])
  const capsOf = (site: string, env: string): Capabilities | null => { const read = caps[placeKey(site, env)]; return read && !('failed' in read) ? read : null }

  // One write at a time: a second press while one is on its way is not sent.
  const routing = useRef(false)
  const saveRoute = (site: string, env: SiteEnv, link: PlatformLink | null, ways: Record<PlaceSystem, PlatformWay>, said?: string): void => {
    if (routing.current) return
    routing.current = true
    setPlatformRoute({ site, env: env.env }, link, ways.vault, ways.argocd)
      .then(() => { if (said !== undefined) notify('success', said) })
      .catch((failure: unknown) => notify('error', errorText(failure)))
      .finally(() => { routing.current = false })
  }
  const waysOf = (env: SiteEnv): Record<PlaceSystem, PlatformWay> => ({ vault: env.vaultRoute ?? 'direct', argocd: env.argoRoute ?? 'direct' })
  // 经过平台 at a place linked to no 平台环境 yet asks which one first.
  const turn = (site: string, env: SiteEnv, system: PlaceSystem, way: PlatformWay): void => {
    if (way === 'platform' && !env.platform) setPicking({ site, env, want: system })
    else saveRoute(site, env, env.platform ?? null, { ...waysOf(env), [system]: way })
  }

  // The scene follows the pointer once it rests on an environment, a click or keyboard focus in one at once.
  const dwell = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(dwell.current), [])
  const look = (id: string, after = 0): void => {
    window.clearTimeout(dwell.current)
    if (after === 0) setLooked(id)
    else dwell.current = window.setTimeout(() => setLooked(id), after)
  }
  const platformCard = useRef<HTMLDivElement>(null)

  // A new address or token has no /me kept yet: it is read now, and the save says what it found.
  const platformSaved = async (): Promise<string> => {
    const read = await platformState(true).catch(() => null)
    if (read) setPlatform(read)
    return read?.me && !read.error ? tn('ops.creds.plat_saved_n', read.me.environments.length) : o('creds.saved')
  }

  // A link that names one connection (站点与环境's problem sentence) brings it into view, open.
  const [named] = useState(() => {
    const route = parseSettingsRoute(window.location.hash)
    return route.system && route.site && route.env ? key(route.system, route.site, route.env) : null
  })
  const namedPanel = useRef<HTMLDivElement>(null)
  const namedShown = named !== null && rows.some(({ site, env }) => PLACE_SYSTEMS.some((system) => key(system, site, env.env) === named))
  useEffect(() => { if (namedShown) namedPanel.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) }, [namedShown])
  // The 平台 form asked for by its address (the token strip's 换令牌, here or from any page): the card comes into view
  // and its form opens. The address goes back to the page's own, so the next ask is a new one.
  const [renewAsked, setRenewAsked] = useState(0)
  const renewed = useCallback(() => setRenewAsked(0), [])
  useEffect(() => {
    const asked = (): void => {
      if (!parseSettingsRoute(window.location.hash).platform) return
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}${settingsRouteHash({ section: 'connections' })}`)
      setRenewAsked((n) => n + 1)
      platformCard.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })
    }
    asked()
    window.addEventListener('hashchange', asked)
    return () => window.removeEventListener('hashchange', asked)
  }, [])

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
  // A place whose platform part stopped (the token expired or was refused) needs a look too: Rust says which.
  const attention = (site: string, env: SiteEnv): boolean => PLACE_SYSTEMS.some((system) => needsAttention(stateOf(system, site, env))) || capsOf(site, env.env)?.stopped === true
  const attentionCount = rows.filter(({ site, env }) => attention(site, env)).length
  // With nothing left to look at the filter is gone, and so is its effect: the list is never left empty behind it.
  const filtering = filter === 'attention' && attentionCount > 0
  const shown = filtering ? rows.filter(({ site, env }) => attention(site, env)) : rows
  const saveAddress = (system: PlaceSystem, site: string, env: SiteEnv) => (next: string | null): Promise<unknown> =>
    // Only this system's credential follows: the other address is posted as it is, never confirmed by this save.
    saveSiteEnv({ site, env: env.env, vaultUrl: system === 'vault' ? next : env.vaultUrl, argoUrl: system === 'argocd' ? next : env.argoUrl, confirmed: [system] })

  // An environment the filter hid is no longer looked at: the first one shown is.
  const lookedAt = shown.find(({ site, env }) => placeKey(site, env.env) === looked) ?? shown[0] ?? null
  const lookedCaps = lookedAt && capsOf(lookedAt.site, lookedAt.env.env)
  const sceneSystem = (system: Exclude<OpsSystem, 'platform'>, state: SceneState): SceneSystem => ({ key: system, icon: systemIcon(system), tone: SYSTEM_TONE[system], name: SYSTEM_NAME[system], state })
  const placeSystem = (system: PlaceSystem): SceneSystem => {
    const state = lookedAt && stands(stateOf(system, lookedAt.site, lookedAt.env), link)
    const only = lookedAt && directOnly(stateOf(system, lookedAt.site, lookedAt.env), lookedCaps, system)
    return {
      ...sceneSystem(system, state ? { ...state, ...(only && { word: only.word }) } : summary(system, [], link)),
      way: { direct: lookedAt !== null && urlOf(system, lookedAt.env) !== null, caps: lookedCaps?.[system] ?? null, stopped: stoppedAt(lookedCaps, system) },
    }
  }
  // The 平台 node says what its card says.
  const platformPanel = plat && panelState('platform', plat.address, held[key('platform', '', '')], plat.status)
  const platformPill = plat && pillOf(plat)
  const hub = plat === null || platformPanel === null ? { tone: 'neutral' as const, word: platform === 'failed' ? o('creds.cell_error') : '…', saved: false }
    : { tone: platformPill?.tone ?? platformPanel.tone, word: platformPill?.word ?? platformPanel.word, saved: plat.address !== null && plat.tokenSaved }

  /** The row that says and chooses a system's way at a place: where the place is linked, or the system has a direct
   *  connection and the place could be linked. Otherwise the panel is as it is without the platform. */
  const routeOf = (system: PlaceSystem, site: string, env: SiteEnv): ConnectionPanelProps['route'] => {
    const read = caps[placeKey(site, env.env)]
    const direct = urlOf(system, env) !== null
    if (read === undefined || !(env.platform || (linkable && direct))) return undefined
    const through = waysOf(env)[system] === 'platform'
    const id = key(system, site, env.env)
    // A new 经过平台 Rust would refuse at this linked place (its 平台环境 not listed by the kept /me, or no /me kept):
    // not offered, and Rust's sentence says why. The way back to 直连 is never refused.
    const refused = through || 'failed' in read ? undefined : read.linkRefused
    return {
      through,
      stopped: 'failed' in read || !stoppedAt(read, system) ? undefined : o(STOPPED_BY[read.token] ?? 'creds.route_col_stopped'),
      row: (
        // With no direct connection: nothing to switch back to once it goes through the platform, and nothing the
        // direct way could do before it does. What Rust said could not be read: nothing new is offered.
        <RouteRow system={system} route={through ? 'platform' : 'direct'} read={!direct && !through ? undefined : 'failed' in read ? read : read[system]}
          onRoute={(through ? direct : !('failed' in read) && refused === undefined) ? (way) => turn(site, env, system, way) : undefined} refused={refused}
          open={details === id} onDetails={through && !('failed' in read) ? () => setDetails(details === id ? null : id) : undefined}
          onRetry={changed} testId={`creds-route-${system}-${site}-${env.env}`} />
      ),
    }
  }
  const choose = (link: PlatformLink | null): void => {
    if (!picking) return
    const { site, env, want } = picking
    setPicking(null)
    if (link === null) { saveRoute(site, env, null, { vault: 'direct', argocd: 'direct' }, o('creds.plat_unlinked')); return }
    // A system with no direct connection has only the platform's way; the one whose switch asked takes it too.
    const ways = waysOf(env)
    for (const system of PLACE_SYSTEMS) if (system === want || urlOf(system, env) === null) ways[system] = 'platform'
    saveRoute(site, env, link, ways, o('creds.plat_linked', { link: linkName(link) }))
  }

  return (
    <div data-testid="ops-credentials">
      <PageHead title={o('creds.page_title')} lead={o('creds.page_lead')} />
      <EnvScene testId="creds-scene" link={link} hub={hub} onHub={() => platformCard.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' })}
        place={lookedAt && { site: lookedAt.site, env: lookedAt.env.env, link: lookedAt.env.platform ?? null, viewOnly: lookedCaps !== null && viewOnlyAt(lookedCaps) }}
        systems={[sceneSystem('jenkins', summary('jenkins', [jenkinsState], link)), placeSystem('vault'), placeSystem('argocd'), sceneSystem('grafana', summary('grafana', [grafanaState], link)), sceneSystem('sls', summary('sls', [slsState], link))]} />
      <div ref={platformCard} className={BELOW_PINS}>
        <PlatformCard state={platform} held={held[key('platform', '', '')]} onRetry={readPlatform} onSaved={platformSaved} onChanged={changed} renewAsked={renewAsked} onRenewed={renewed} />
      </div>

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

      {/* Its head stays at the top while the places scroll, when it holds the filter (owner 2026-12-06): clipped, not
          hidden, so the card is no scroll box of its own and the head can stick to the page's. */}
      <Sheet label={o('creds.grid_title')} testId="creds-places" className="overflow-clip">
        <SheetHead ref={placesHead} className={cn(attentionCount > 0 && 'pg-creds-pin z-10 bg-[var(--pg-ly-sheet)]')} icon={systemIcon('vault')} title={o('creds.grid_title')} sub={o('creds.grid_sub')}>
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
                <div className="flex h-[var(--pg-site-row-h,30px)] items-center gap-2 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-side)] px-4 text-[14.5px] font-[650]">
                  {site.key}
                  <span className="text-xs font-normal text-muted-foreground">{tn('ops.creds.envs_count', site.environments.length)}</span>
                </div>
                {shown.filter((row) => row.site === site.key).map(({ env }) => {
                  const place = placeKey(site.key, env.env)
                  const read = capsOf(site.key, env.env)
                  const listed = PLACE_SYSTEMS.find((system) => details === key(system, site.key, env.env))
                  return (
                    <div key={env.env} className="relative border-t border-[var(--pg-ly-line-soft)] px-3.5 pb-3 pt-2.5" data-testid={`creds-row-${site.key}-${env.env}`} data-focus={lookedAt?.site === site.key && lookedAt.env.env === env.env ? '' : undefined}
                      onMouseEnter={() => look(place, DWELL_MS)} onMouseLeave={() => window.clearTimeout(dwell.current)} onClick={() => look(place)} onFocus={() => look(place)}>
                      <i aria-hidden="true" className="pg-es-row-mark" />
                      <div className="mx-0.5 mb-2 flex min-h-6 flex-wrap items-center gap-2 text-sm font-semibold">
                        <span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={{ backgroundColor: envDotColour(env.env) }} />{env.env}
                        {lookedAt?.site === site.key && lookedAt.env.env === env.env && <Tag className="gap-1 [&>svg]:h-[11px] [&>svg]:w-[11px]"><Eye aria-hidden="true" />{o('creds.scene_looking')}</Tag>}
                        <span className="flex-1" />
                        {(env.platform || linkable) && <LinkButton link={env.platform ?? null} onPick={me ? () => setPicking({ site: site.key, env }) : undefined} testId={`creds-link-${site.key}-${env.env}`} />}
                      </div>
                      {read !== null && viewOnlyAt(read) && <ViewOnlyNote testId={`creds-view-only-${site.key}-${env.env}`} />}
                      <div className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
                        {PLACE_SYSTEMS.map((system) => {
                          const id = key(system, site.key, env.env)
                          return (
                            <div key={system} ref={id === named ? namedPanel : undefined} className={cn('min-w-0', BELOW_PINS)}>
                              <ConnectionPanel system={system} place={{ site: site.key, env: env.env }} url={urlOf(system, env)} held={held[id]}
                                status={system === 'vault' ? env.vaultStatus : env.argoStatus} startEditing={id === named} route={routeOf(system, site.key, env)} pill={directOnly(stateOf(system, site.key, env), read, system)}
                                onSaveAddress={saveAddress(system, site.key, env)} onChanged={changed} testId={`creds-${system}-${site.key}-${env.env}`} />
                            </div>
                          )
                        })}
                      </div>
                      {/* One system's operations by name, across the pair: only where it goes through the platform. */}
                      {listed && read?.[listed].route === 'platform' && <RouteDetails system={listed} caps={read[listed]} testId={`creds-details-${site.key}-${env.env}`} />}
                    </div>
                  )
                })}
              </div>
            ))}
          </div>
        )}
      </Sheet>
      <p className="mx-1 mt-1 flex items-center gap-2 text-xs text-muted-foreground"><Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{o('creds.note')}</p>
      {picker.shown && picked && me && (
        <EnvList me={me} token={plat?.token} leaving={picker.leaving} onClose={() => setPicking(null)}
          pick={{ place: `${picked.site} / ${picked.env.env}`, linked: picked.env.platform ?? null, onPick: choose, onUnlink: () => choose(null) }} />
      )}
    </div>
  )
}
