// The Vault module (`#vault`): the company's intranet systems in Penguin's own look. The top bar switches between
// Vault, Argo CD, Jenkins, Grafana and 日志 (SLS) and, for the first two, picks the site × environment with the Client's own
// picker (Jenkins, Grafana and SLS are one instance for every site, so they have none). No embedded web pages: everything goes through
// Penguin's Rust commands, the same ones the AI tools use.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Bot, ListChecks, Plug } from 'lucide-react'

import { EmptyScene, LAYERED, PRIMARY_BUTTON, ProductShell, ROW_BUTTON, SlideMark, TEXT_BUTTON, TONE_TEXT, useThumb } from '../components/page'
import { cn } from '../features/workbench/cn'
import { SiteEnvironmentPicker, type Place as PickerPlace } from '../client/SiteEnvironmentPicker'
import { NO_ENVIRONMENT_LISTS, siteListsOf } from '../client/siteLists'
import { findEnv, findSite, jenkinsUrl, listSites, siteHealth, useSites, type Site } from '../sites/sitesApi'
import { ArgoPane } from './ArgoPane'
import { ConnectHere, connectReason, reasonFor } from './ConnectHere'
import { SYSTEM_TONE, systemIcon, type Held } from './ConnectionPanel'
import { FixHere, OpenGrafana, type GrafanaIntent } from './fixHere'
import { GrafanaPane } from './grafana/GrafanaPane'
import { JenkinsPane } from './JenkinsPane'
import { useEntrance, useLeave, useNoReplay } from './motion'
import { o, useOpsLanguage } from './ops.strings'
import { readLocal, writeLocal } from './opsLocal'
import { credentialStatus, grafanaUrl, slsSettings, type Place, type SlsSettings } from './opsApi'
import { PaneShown, PaneStale } from './paneState'
import { Skeleton } from './parts'
import { slsAddress } from './sls/SlsConnection'
import { SlsPane } from './sls/SlsPane'
import { useIdaas } from '../settings/idaasApi'
import { VaultCompare, type VaultLoc } from './VaultCompare'
import { VaultPane } from './VaultPane'
import { StructurePage } from './structure/StructurePage'
import { useOpenTarget, type TargetOf } from '../openLink'
import { AgentTasksPane } from '../agentTasks/AgentTasksPane'
import { onShowRun } from '../agentTasks/nav'
import { a } from '../agentTasks/strings'
import { agentTasksShown } from '../agentTasks/shown'

type OpsTarget = TargetOf<'sls' | 'grafana' | 'jenkins' | 'vault' | 'argocd'>
const OPS_TARGETS = ['sls', 'grafana', 'jenkins', 'vault', 'argocd'] as const

/** A link's Grafana time (`now-6h`, `now`, epoch ms) in epoch ms; undefined for `now` or none. */
function grafanaTime(value: string | undefined, now: number): number | undefined {
  if (value === undefined || value === 'now') return undefined
  const relative = /^now-(\d+)([smhdw])$/.exec(value)
  if (!relative) return Number(value)
  const unit = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[relative[2] as 's' | 'm' | 'h' | 'd' | 'w']
  return now - Number(relative[1]) * unit
}

export type OpsSystem = 'vault' | 'argocd' | 'jenkins' | 'grafana' | 'sls' | 'agents'

const SYSTEMS: Array<{ key: OpsSystem; label: string }> = [
  { key: 'vault', label: 'Vault' }, // i18n-ignore: product name
  { key: 'argocd', label: 'Argo CD' }, // i18n-ignore: product name
  { key: 'jenkins', label: 'Jenkins' }, // i18n-ignore: product name
  { key: 'grafana', label: 'Grafana' }, // i18n-ignore: product name
  // The log viewer: named by what it shows (日志), in the language of the page.
  { key: 'sls', label: '' },
  // Agent 任务: the owner's agent CLIs reading these systems (named in the language of the page).
  { key: 'agents', label: '' },
]
/** Jenkins, Grafana and SLS: one for every site. */
const SYSTEM_LIFT = 'shadow-[0_1px_2px_rgb(0_0_0_/_14%),0_6px_14px_-8px_rgb(0_0_0_/_30%)]'
const isShared = (system: OpsSystem): boolean => system === 'agents' || system === 'jenkins' || system === 'grafana' || system === 'sls'

/** The pages last looked at stay mounted (hidden), so going back to one shows it at once, as it was left. */
const MAX_KEPT = 8
interface Kept { id: string; system: OpsSystem; place: Place | null }
/** One page per system, and for Vault and Argo CD one per site × environment. */
export const paneId = (system: OpsSystem, place: Place | null): string => (isShared(system) || !place ? system : `${system}:${place.site}/${place.env}`)


/** The place to open on: the one used last if it still exists, else the first site × environment with this system set. */
export function startPlace(sites: readonly Site[], remembered: Place | undefined, system: OpsSystem): Place {
  if (remembered && findEnv(findSite(sites, remembered.site), remembered.env)) return remembered
  const has = (env: Site['environments'][number]): boolean => (system === 'argocd' ? env.argoUrl : env.vaultUrl) !== null
  for (const site of sites) for (const env of site.environments) if (has(env)) return { site: site.key, env: env.env }
  const first = sites[0]
  return { site: first?.key ?? '', env: first?.environments[0]?.env ?? '' }
}

/** "NP 有 2 处问题": the other sites' problems, one line beside the picker. */
function othersHint(sites: readonly Site[], current: string): string | null {
  const others = sites.filter((site) => site.key.toLowerCase() !== current.toLowerCase()).map((site) => ({ site, ...siteHealth(site) })).filter((one) => one.health === 'problem')
  if (others.length === 0) return null
  return others.length === 1 ? o('top.other_problem', { site: others[0]!.site.key, n: others[0]!.problems }) : o('top.others_problem', { n: others.length })
}

export function OpsModule(props: { active?: boolean }): ReactElement {
  useOpsLanguage()
  const { sites, loaded } = useSites()
  const [system, setSystem] = useState<OpsSystem>(() => { const kept = readLocal().system ?? 'vault'; return kept === 'agents' && !agentTasksShown() ? 'vault' : kept })
  const [place, setPlace] = useState<Place | null>(null)
  // undefined: not read yet. A Jenkins address that cannot be read is treated as none: the form then says what is wrong.
  const [jenkins, setJenkins] = useState<string | null | undefined>(undefined)
  const [compare, setCompare] = useState<{ left: VaultLoc; right: VaultLoc } | null>(null)
  // 结构对比: a page of its own under Vault's bar, needing no place, credential or connection.
  const [structure, setStructure] = useState(false)
  // What is stored to log in to the system shown (for this place): read again after a save here.
  const [held, setHeld] = useState<Held>(undefined)
  const [tick, setTick] = useState(0)
  // The owner opened the connection over a pane that works (or a pane asked for it after being refused).
  const [changing, setChanging] = useState<{ error?: unknown } | null>(null)
  const lists = useMemo(() => siteListsOf(NO_ENVIRONMENT_LISTS, sites), [sites])

  useEffect(() => { if (loaded && place === null) setPlace(startPlace(sites, readLocal().place, system)) }, [loaded, sites, place, system])
  useEffect(() => { jenkinsUrl().then(setJenkins).catch(() => setJenkins(null)) }, [system])
  const [grafana, setGrafana] = useState<string | null | undefined>(undefined)
  useEffect(() => { grafanaUrl().then((found) => setGrafana(found ?? null)).catch(() => setGrafana(null)) }, [system])
  const [sls, setSls] = useState<SlsSettings | null | undefined>(undefined)
  // Read again with the sites list too: the AI's change of the default project (a site tool) republishes it.
  useEffect(() => { slsSettings().then((found) => setSls(found ?? null)).catch(() => setSls(null)) }, [system, sites])
  // A log's pod opened in Argo CD: its app list starts filtered.
  // Argo CD's "Grafana 图表": the dashboard to open, once.
  const [intent, setIntent] = useState<GrafanaIntent | null>(null)
  // An "open in Penguin" link: the system and place it names, and what its pane opens (the pane is mounted afresh).
  const [link, setLink] = useState<{ target: OpsTarget; id: string } | null>(null)
  // A page is mounted afresh when its generation moves on: a link opened on it, its credential saved.
  const [gens, setGens] = useState<Record<string, number>>({})
  const bump = useCallback((id: string) => setGens((now) => ({ ...now, [id]: (now[id] ?? 0) + 1 })), [])
  useOpenTarget(OPS_TARGETS, (target) => {
    let placed: Place | null = null
    setSystem(target.module); setCompare(null); setStructure(false); setChanging(null)
    writeLocal((local) => ({ ...local, system: target.module }))
    if (target.module === 'vault' || target.module === 'argocd') {
      const site = findSite(sites, target.site)
      const chosen = { site: site?.key ?? target.site, env: findEnv(site, target.env)?.env ?? target.env }
      setPlace(chosen)
      writeLocal((local) => ({ ...local, place: chosen }))
      placed = chosen
    }
    if (target.module === 'grafana' && target.uid !== undefined) {
      const now = Date.now()
      setIntent({ dashboardUid: target.uid, vars: target.vars, since: grafanaTime(target.from, now) ?? now - 3 * 3_600_000, until: grafanaTime(target.to, now), panel: target.panel })
    } else setIntent(null)
    const id = paneId(target.module, placed)
    setLink({ target, id })
    bump(id)
    setTick((value) => value + 1)
  })
  const ready = place !== null && place.site !== '' && place.env !== ''
  const placeKey = ready ? `${place.site}/${place.env}` : ''
  // Blank only when it is about another system or place: read again after a save or a test here, what is on screen
  // (the connection being set up, with its form and its last test) stays as it is until the new answer lands.
  const heldFor = useRef('')
  useEffect(() => {
    const id = `${system}:${placeKey}`
    if (heldFor.current !== id) { heldFor.current = id; setHeld(undefined) }
    const shared = isShared(system)
    if (system === 'agents' || (!shared && placeKey === '')) return
    let live = true
    const [site, env] = placeKey.split('/')
    credentialStatus(system, shared ? null : { site: site!, env: env! }).then((found) => { if (live) setHeld(found) }).catch(() => { if (live) setHeld('unknown') })
    return () => { live = false }
  }, [system, placeKey, tick])
  const choose = (next: OpsSystem): void => { setSystem(next); setCompare(null); setStructure(false); setChanging(null); setIntent(null); setLink(null); writeLocal((local) => ({ ...local, system: next })) }
  // 「在 Agent 任务里看」on an in-page AI card: Agent 任务 opens that run (agentTasks/nav).
  useEffect(() => onShowRun(() => { setSystem('agents'); setCompare(null); setStructure(false); setChanging(null); writeLocal((local) => ({ ...local, system: 'agents' })) }), [])
  const shownId = paneId(system, isShared(system) ? null : place)
  const pickPlace = (next: PickerPlace): void => {
    const chosen = { site: next.site, env: next.environment }
    setPlace(chosen); setChanging(null)
    if (chosen.site && chosen.env) writeLocal((local) => ({ ...local, place: chosen }))
  }
  const env = ready ? findEnv(findSite(sites, place.site), place.env) : undefined
  const hint = place ? othersHint(sites, place.site) : null
  // A call that reached an address updates its status in Settings: the picker's health follows.
  const checked = (): void => { void listSites().catch(() => undefined) }
  const vaultPlaces = useMemo(() => sites.flatMap((site) => site.environments.filter((one) => one.vaultUrl).map((one) => ({ site: site.key, env: one.env }))), [sites])
  const openCompare = (path: string, mount: string): void => {
    if (!place) return
    // The right side is picked on the compare page (it starts where the left is).
    setCompare({ left: { ...place, mount, path }, right: { site: '', env: '', mount: '', path: '' } })
  }

  const url = system === 'jenkins' ? jenkins : system === 'grafana' ? grafana : system === 'sls' ? slsAddress(sls) : system === 'vault' ? env?.vaultUrl : env?.argoUrl
  // SLS through IDaaS needs no AccessKey: only its address (the logs page asks for the sign-in itself).
  const idaas = useIdaas()
  const reason = connectReason(url, system === 'sls' && idaas?.slsAuthMode === 'idaas' ? undefined : held)
  const stored = (): void => { setTick((value) => value + 1); bump(shownId); checked() }
  const fix = useCallback((error?: unknown) => setChanging({ error }), [])
  const openGrafana = useCallback((next: GrafanaIntent) => { setIntent(next); bump('grafana'); setSystem('grafana'); setCompare(null); setStructure(false); setChanging(null); writeLocal((local) => ({ ...local, system: 'grafana' })) }, [bump])

  // What is on screen: a pane, or the place where its connection is set up. Said once, for the whole pane.
  const usesPlace = !isShared(system)
  const kept = useRef<Kept[]>([])
  // A page already kept shows at once; its credential is read again behind it (a removed one then asks here).
  const wasKept = kept.current.some((one) => one.id === shownId)
  // Under the bar: the page shown, or what stands in its place. What replaced it crossfades in, once: a page shown again
  // later (coming back to the module starts every animation still on over) is shown as it was.
  const kind = system === 'vault' && structure ? 'structure' : system === 'agents' ? 'agents' : !loaded || (system === 'jenkins' && jenkins === undefined) || (system === 'grafana' && grafana === undefined) || (system === 'sls' && sls === undefined) ? 'wait'
    : usesPlace && (sites.length === 0 || !ready || !env) ? 'pick'
      : held === undefined && !wasKept ? 'wait'
        : reason !== null || changing !== null ? 'connect'
          : system === 'vault' && compare ? 'compare' : null
  const swapIn = useEntrance(kind ?? shownId)
  let body: ReactElement | null = null
  // A wait that ends within a moment is never seen.
  if (kind === 'agents') body = <AgentTasksPane />
  else if (kind === 'wait') body = <Skeleton kind="detail" className="pg-ops-wait" />
  else if (kind === 'pick') {
    body = (
      <main className="pg-ly-canvas flex min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="ops-pick-place">
        {/* What swaps in is inside the scroll box, not the box itself. */}
        <div className={cn('m-auto', swapIn && 'pg-swap-in')}>
          <EmptyScene title={o(sites.length === 0 ? 'top.no_sites_title' : 'top.pick_place_title')} lead={o(sites.length === 0 ? 'top.no_sites' : 'top.pick_place')}
            steps={sites.length === 0
              ? [{ title: o('top.step_add_site'), text: o('top.step_add_site_text') }, { title: o('top.step_fill'), text: o('top.step_fill_text') }, { title: o('top.step_use'), text: o('top.step_use_text') }]
              : [{ title: o('top.step_pick_place'), text: o('top.step_pick_place_text') }, { title: o('top.step_fill'), text: o('top.step_fill_text') }, { title: o('top.step_use'), text: o('top.step_use_text') }]}>
            {sites.length === 0 ? <a className={cn(PRIMARY_BUTTON, 'no-underline')} href="#settings/sites">{o('top.go_sites')}</a>
              : (
                // Every place right here, one click each (the picker at the top right does the same).
                <div className="mx-auto flex max-w-[560px] flex-wrap justify-center gap-2" data-testid="ops-pick-places">
                  {sites.flatMap((site) => site.environments.map((one) => (
                    <button key={`${site.key}/${one.env}`} type="button" className={TEXT_BUTTON} data-testid="ops-pick-place-option" onClick={() => pickPlace({ site: site.key, environment: one.env })}>
                      {site.key} · {one.env}
                    </button>
                  )))}
                </div>
              )}
          </EmptyScene>
        </div>
      </main>
    )
  } else if (kind === 'connect' && system !== 'agents') {
    body = <ConnectHere system={system} place={usesPlace ? place : null} reason={reason ?? reasonFor(changing?.error)} error={changing?.error} jenkinsUrl={jenkins ?? null} grafanaUrl={grafana ?? null} slsSettings={sls ?? null} held={held}
      onChanged={stored} onJenkinsUrl={setJenkins} onGrafanaUrl={setGrafana} onSlsSettings={setSls} onBack={reason === null ? () => setChanging(null) : undefined} />
  } else if (kind === 'structure') {
    body = (
      <main className="pg-ly-canvas min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="vault-structure">
        <div className={cn(swapIn && 'pg-swap-fade')}>
          <PaneShown.Provider value={props.active !== false}><StructurePage /></PaneShown.Provider>
        </div>
      </main>
    )
  } else if (kind === 'compare' && compare) {
    body = (
      <main className="pg-ly-canvas min-h-0 min-w-0 flex-1 overflow-y-auto px-8 py-6 max-md:px-4">
        {/* A fade, inside the scroll box: the compare's own popups are in it. */}
        <div className={cn(swapIn && 'pg-swap-fade')}>
          {/* Out of sight when App hides Ops: its review sheet then gives up the modal role, as a kept pane's does. */}
          <PaneShown.Provider value={props.active !== false}>
            <VaultCompare places={vaultPlaces} left={compare.left} right={compare.right} onLocs={(left, right) => setCompare({ left, right })} />
          </PaneShown.Provider>
        </div>
      </main>
    )
  }

  // The page shown, first in the pages kept; the oldest beyond MAX_KEPT let go. Same answer for the same state.
  if (body === null) kept.current = [{ id: shownId, system, place: usesPlace ? place : null }, ...kept.current.filter((one) => one.id !== shownId)].slice(0, MAX_KEPT)
  const [stale, setStale] = useState<Record<string, boolean>>({})
  const reporters = useRef(new Map<string, (on: boolean) => void>())
  const reporter = (id: string): ((on: boolean) => void) => {
    let report = reporters.current.get(id)
    if (!report) { report = (on) => setStale((now) => (Boolean(now[id]) === on ? now : { ...now, [id]: on })); reporters.current.set(id, report) }
    return report
  }
  const paneFor = (entry: Kept, shown: boolean): ReactElement | null => {
    const key = `${entry.id}/${gens[entry.id] ?? 0}`
    const open = <M extends OpsTarget['module']>(module: M): TargetOf<M> | null => (link && link.id === entry.id && link.target.module === module ? (link.target as TargetOf<M>) : null)
    if (entry.system === 'jenkins') return <JenkinsPane key={key} jenkinsUrl={jenkins ?? null} open={open('jenkins')} />
    if (entry.system === 'grafana') return grafana ? <GrafanaPane key={key} grafanaUrl={grafana} intent={shown ? intent : null} link={open('grafana')} /> : null
    if (entry.system === 'sls') return sls ? <SlsPane key={key} settings={sls} grafana={grafana != null} onSettings={setSls} open={open('sls')} /> : null
    const at = entry.place && findEnv(findSite(sites, entry.place.site), entry.place.env)
    if (!entry.place || !at) return null
    if (entry.system === 'vault') return <VaultPane key={key} place={entry.place} vaultUrl={at.vaultUrl ?? null} defaultMount={at.vaultMount ?? null} onCompare={openCompare} onChecked={checked} open={open('vault')} />
    return <ArgoPane key={key} place={entry.place} argoUrl={at.argoUrl ?? null} onChecked={checked} open={open('argocd')} />
  }
  const panes = kept.current.map((entry) => {
    const shown = body === null && entry.id === shownId
    const pane = paneFor(entry, shown)
    return pane && (
      <PaneShown.Provider key={entry.id} value={props.active !== false && shown}>
        <PaneStale.Provider value={reporter(entry.id)}>
          {/* A hidden page keeps its layout (scroll positions, chart sizes) but is not seen, clicked or focused. One shown
              fades in (a fade, not a rise: the page's popups are inside it, and a moving transform would hold them). */}
          <div className={shown ? cn('flex min-h-0 min-w-0 flex-1', swapIn && 'pg-swap-fade') : 'pointer-events-none invisible absolute inset-0 flex min-h-0 min-w-0'} inert={!shown} aria-hidden={!shown || undefined}
            data-testid="ops-pane" data-pane={entry.id} data-shown={shown}>{pane}</div>
        </PaneStale.Provider>
      </PaneShown.Provider>
    )
  })

  const label = o('top.title')
  const tabsRef = useRef<HTMLDivElement>(null)
  const thumb = useThumb(tabsRef, '[aria-selected="true"]', system)
  // A page kept is shown while its credential is read again: so is its 连接, which fades in when it appears.
  const paneShown = !structure && system !== 'agents' && reason === null && changing === null && (held !== undefined || wasKept) && (!usesPlace || (ready && env !== undefined))
  const connectionIn = useEntrance(paneShown)
  // The place picker (with the hint beside it) comes with the systems that have places and fades out with them; 返回
  // comes with a compare. They arrive together with the page under the bar.
  const placeBar = usesPlace && compare === null && !structure && place !== null
  const placeOut = useLeave(placeBar)
  const placeIn = useEntrance(placeBar)
  const backIn = useEntrance(system === 'vault' && compare !== null)
  // The app hides the module while another is shown: coming back, what had already played here is not played again.
  const root = useRef<HTMLDivElement>(null)
  useNoReplay(root, props.active !== false)
  return (
    // No route fade for the whole module: the top bar stays put (its marker slides) and only what is under it swaps in.
    <ProductShell label={label} titleId="ops-module-title" testId="ops-module" className={LAYERED}>
      <div ref={root} className="flex h-full min-h-0 flex-col">
        <header className="pg-ly-nav flex min-h-[38px] shrink-0 flex-wrap items-center gap-3 border-b border-border px-3 py-1" data-testid="ops-top-bar">
          <div ref={tabsRef} className="relative flex rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] p-[2px]" role="tablist" aria-label={label}>
            {/* The chosen system's card slides from the last one to it. */}
            <SlideMark thumb={thumb} testId="ops-system-thumb" className={cn('absolute bottom-[2px] left-0 top-[2px] rounded-control bg-card', SYSTEM_LIFT)} />
            {SYSTEMS.filter((one) => one.key !== 'agents' || agentTasksShown()).map((one) => (
              <button key={one.key} type="button" role="tab" aria-selected={system === one.key} onClick={() => choose(one.key)} data-testid={`ops-system-${one.key}`}
                className={cn('pg-ly-press relative z-[1] flex min-w-[76px] items-center justify-center gap-1.5 rounded-control px-2.5 py-[3px] text-[12.5px] font-medium transition-colors', system === one.key ? cn('text-foreground', !thumb && cn('bg-card', SYSTEM_LIFT)) : 'text-muted-foreground hover:text-foreground')}>
                <span aria-hidden="true" className={cn('[&>svg]:h-3.5 [&>svg]:w-3.5', system === one.key ? TONE_TEXT[one.key === 'agents' ? 'violet' : SYSTEM_TONE[one.key]] : undefined)}>{one.key === 'agents' ? <Bot /> : systemIcon(one.key)}</span>{one.key === 'sls' ? o('sls.tab') : one.key === 'agents' ? a('p.tab') : one.label}
              </button>
            ))}
          </div>
          <div className="ml-auto flex flex-wrap items-center gap-3">
            {placeOut.shown && place && (
              <span inert={placeOut.leaving} className={cn('flex flex-wrap items-center gap-3', placeOut.leaving ? 'pg-leave' : placeIn && 'pg-swap-in')}>
                {hint && <span className="text-xs text-destructive" data-testid="ops-others-hint">{hint}</span>}
                <SiteEnvironmentPicker lists={lists} value={{ site: place.site, environment: place.env }} onChange={pickPlace} testId="ops-place" />
              </span>
            )}
            {system === 'vault' && (structure
              ? <button type="button" className={cn(TEXT_BUTTON, 'pg-swap-in')} onClick={() => setStructure(false)} data-testid="vault-structure-back">{o('structure.back')}</button>
              : <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press gap-1.5')} onClick={() => { setStructure(true); setChanging(null) }} data-testid="vault-structure-open"><ListChecks className="h-3.5 w-3.5" aria-hidden="true" />{o('structure.open')}</button>)}
            {system === 'vault' && !structure && compare !== null && <button type="button" className={cn(TEXT_BUTTON, backIn && 'pg-swap-in')} onClick={() => setCompare(null)} data-testid="vault-compare-back">{o('compare.back')}</button>}
            {/* The address and credential of what is shown, changed right here (the same panel as in Settings). */}
            {paneShown && stale[shownId] && <span className="pg-pop-in text-xs text-muted-foreground" role="status" data-testid="ops-stale">{o('top.updating')}</span>}
            {paneShown && <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press gap-1.5', connectionIn && 'pg-pop-in')} onClick={() => setChanging({})} data-testid="ops-connection"><Plug className="h-3.5 w-3.5" aria-hidden="true" />{o('top.connection')}</button>}
          </div>
        </header>
        <FixHere.Provider value={fix}><OpenGrafana.Provider value={openGrafana}><div className="relative flex min-h-0 flex-1">{body}{panes}</div></OpenGrafana.Provider></FixHere.Provider>
      </div>
    </ProductShell>
  )
}
