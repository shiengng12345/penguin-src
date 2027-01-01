// The Ops module (`#vault`): the company's intranet systems in Penguin's own look. Its tools — Vault, Argo CD, Jenkins,
// Grafana and 日志 (SLS) — are switched in the header (2 · Tako) or under Ops in the sidebar (3 · Avren); the site ×
// environment for the first two is picked in the frame's sites list (Jenkins, Grafana and SLS are one instance for every
// site: the list stays, a click there sets what Vault and Argo CD open on next). Where you are and how it is reached are
// said in the status bar. No embedded web pages: everything goes through Penguin's Rust commands, the same ones the AI
// tools use. While the network check finds the shown system's own address down, a centred notice (NetworkDownCard)
// stands in for its page; each tool carries that system's status light. A place whose Vault or Argo CD goes through the
// platform opens without a direct connection: what can be done there is read once per place (capabilities.ts) and handed
// to its page.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Eye, ListChecks, Plug, Route } from 'lucide-react'

import { EmptyScene, LAYERED, ModuleBar, PRIMARY_BUTTON, ProductShell, SitesList, SlideMark, TEXT_BUTTON, useThumb, type SitesListState } from '../components/page'
import { cn } from '../features/workbench/cn'
import { envDotColour } from '../sites/envColour'
import { findEnv, findSite, isProblem, jenkinsUrl, listSites, useSites, type Site } from '../sites/sitesApi'
import { statusWord } from '../sites/statusWord'
import { ShellSlot, useInShell, useShellLayout } from '../shell/slots'
import { ArgoPane } from './ArgoPane'
import { Caps, servedAt, stampOf, useCapabilities, wayOf } from './capabilities'
import { ConnectHere, connectReason, reasonFor } from './ConnectHere'
import type { Held } from './ConnectionPanel'
import { FixHere, OpenGrafana, type GrafanaIntent } from './fixHere'
import { GrafanaPane } from './grafana/GrafanaPane'
import { JenkinsPane } from './JenkinsPane'
import { useEntrance, useNoReplay } from './motion'
import { o, useOpsLanguage } from './ops.strings'
import { readLocal, writeLocal } from './opsLocal'
import { credentialStatus, grafanaUrl, slsSettings, type Capabilities, type Place, type SlsSettings } from './opsApi'
import { PaneShown, PaneStale, PaneTitle, PaneTrouble } from './paneState'
import { CentredProblem, Skeleton } from './parts'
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
import { checkFor, NetDot, openAnyway, useNetworkStatus } from '../ai/network'
import type { NetworkStatus } from '../ai/aiApi'
import { a as ai } from '../ai/ai.strings'
import { NetworkDownCard } from './NetworkDownCard'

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

/** A link's range by name (F6: the question a pick on the page asks, so the two share answers): 3h for a link with no
 *  time (the last 3 hours, as before), 1h…7d for only now-1h/3h/6h/24h/7d and no end (`to=now` is none, as grafanaTime
 *  reads it); else none (read by its times). */
const grafanaRange = (from: string | undefined, to: string | undefined): string | undefined =>
  to !== undefined && to !== 'now' ? undefined : from === undefined ? '3h' : /^now-(1h|3h|6h|24h|7d)$/.exec(from)?.[1]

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
/** A tool's name, as its tab says it (the header's title on its page). */
const toolName = (key: OpsSystem): string => (key === 'sls' ? o('sls.tab') : key === 'agents' ? a('p.tab') : SYSTEMS.find((one) => one.key === key)!.label)
/** Jenkins, Grafana and SLS: one for every site. */
const isShared = (system: OpsSystem): boolean => system === 'agents' || system === 'jenkins' || system === 'grafana' || system === 'sls'

/** The pages last looked at stay mounted (hidden), so going back to one shows it at once, as it was left. */
const MAX_KEPT = 8
interface Kept { id: string; system: OpsSystem; place: Place | null }
/** One page per system, and for Vault and Argo CD one per site × environment. */
export const paneId = (system: OpsSystem, place: Place | null): string => (isShared(system) || !place ? system : `${system}:${place.site}/${place.env}`)


/** The place to open on: the one used last if it still exists, else the first site × environment with a way in to this
 *  system (its own address, or the platform). */
export function startPlace(sites: readonly Site[], remembered: Place | undefined, system: OpsSystem): Place {
  if (remembered && findEnv(findSite(sites, remembered.site), remembered.env)) return remembered
  const has = (env: Site['environments'][number]): boolean => servedAt(env, system === 'argocd' ? 'argocd' : 'vault')
  for (const site of sites) for (const env of site.environments) if (has(env)) return { site: site.key, env: env.env }
  const first = sites[0]
  return { site: first?.key ?? '', env: first?.environments[0]?.env ?? '' }
}

type Env = Site['environments'][number]
type NetSystem = 'vault' | 'argocd' | 'jenkins' | 'grafana'
/** Whose network row a system reads at a place: the platform's where it goes through it, else its own. */
const netModule = (system: NetSystem, env: Env | undefined): NetSystem | 'platform' =>
  (system === 'vault' || system === 'argocd') && env && wayOf(env, system) === 'platform' ? 'platform' : system

/** A tab's status light: the network check of that system (for Vault / Argo CD, at the place picked: the platform's
 *  where the system goes through it). Logs: not checked. */
function TabDot(props: { system: Exclude<OpsSystem, 'agents'>; net: NetworkStatus | null; place: Place | null; env: Env | undefined
  /** Its page shown at this place could not reach it just now: red, whatever the last check said. */ trouble?: boolean }): ReactElement {
  const testId = `ops-system-${props.system}-net`
  if (props.system === 'sls') return <NetDot state="not_checked" title={ai('net.dot_not_checked')} testId={testId} className="h-1.5 w-1.5" />
  const state = props.trouble ? 'down' : checkFor(props.net, netModule(props.system, props.env), props.place)?.state ?? null
  return <NetDot state={state} title={ai(state === 'up' ? 'net.dot_up' : state === 'down' ? 'net.dot_down' : 'net.dot_unknown')} testId={testId} className="h-1.5 w-1.5" />
}

export function OpsModule(props: { active?: boolean }): ReactElement {
  useOpsLanguage()
  const { sites, loaded, error: sitesError, reload: reloadSites } = useSites()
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
      setIntent({ dashboardUid: target.uid, vars: target.vars, since: grafanaTime(target.from, now) ?? now - 3 * 3_600_000, until: grafanaTime(target.to, now), panel: target.panel, range: grafanaRange(target.from, target.to) })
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
  // A row of the sites list: that place, shown (a compare or 结构对比 open closes, so the click is seen).
  const pickPlace = (chosen: Place): void => {
    setPlace(chosen); setChanging(null); setCompare(null); setStructure(false)
    if (chosen.site && chosen.env) writeLocal((local) => ({ ...local, place: chosen }))
  }
  const env = ready ? findEnv(findSite(sites, place.site), place.env) : undefined
  // A call that reached an address updates its status in Settings: the picker's health follows.
  const checked = (): void => { void listSites().catch(() => undefined) }
  const vaultPlaces = useMemo(() => sites.flatMap((site) => site.environments.filter((one) => servedAt(one, 'vault')).map((one) => ({ site: site.key, env: one.env }))), [sites])
  const openCompare = (path: string, mount: string): void => {
    if (!place) return
    // The right side is picked on the compare page (it starts where the left is).
    setCompare({ left: { ...place, mount, path }, right: { site: '', env: '', mount: '', path: '' } })
  }

  const url = system === 'jenkins' ? jenkins : system === 'grafana' ? grafana : system === 'sls' ? slsAddress(sls) : system === 'vault' ? env?.vaultUrl : env?.argoUrl
  // SLS through IDaaS needs no AccessKey: only its address (the logs page asks for the sign-in itself).
  const idaas = useIdaas()
  // Through the platform a place needs no address or credential of its own: its page opens on what the platform gives.
  const routed = (system === 'vault' || system === 'argocd') && env !== undefined && wayOf(env, system) === 'platform'
  const reason = routed ? null : connectReason(url, system === 'sls' && idaas?.slsAuthMode === 'idaas' ? undefined : held)
  const stored = (): void => { setTick((value) => value + 1); bump(shownId); checked() }
  const fix = useCallback((error?: unknown) => setChanging({ error }), [])
  const openGrafana = useCallback((next: GrafanaIntent) => { setIntent(next); bump('grafana'); setSystem('grafana'); setCompare(null); setStructure(false); setChanging(null); writeLocal((local) => ({ ...local, system: 'grafana' })) }, [bump])

  // What is on screen: a pane, or the place where its connection is set up. Said once, for the whole pane.
  const usesPlace = !isShared(system)
  // What can be done at the place shown: asked again after a save here and when the module is come back to (the
  // platform is changed in Settings). Each kept page keeps its own place's answer, for as long as that place is set up
  // the way it was asked for.
  const capsRead = useCapabilities(usesPlace && ready && env ? place : null, `${tick}/${props.active !== false}`)
  const capsAt = useRef<Record<string, { stamp: string; caps: Capabilities }>>({})
  if (env && capsRead && !('failed' in capsRead)) capsAt.current[placeKey] = { stamp: stampOf(env), caps: capsRead }
  const capsFor = (at: Place | null): Capabilities | undefined => {
    const where = at && findEnv(findSite(sites, at.site), at.env)
    const held = at && capsAt.current[`${at.site}/${at.env}`]
    return where && held && held.stamp === stampOf(where) ? held.caps : undefined
  }
  const caps = usesPlace && ready ? capsFor(place) : undefined
  const through = caps && (system === 'vault' || system === 'argocd') && caps[system].route === 'platform' ? caps[system] : null
  // That way stopped because the token did (Rust's `stopped`): the tag says so in the colour of a problem.
  const stopped = through !== null && caps!.stopped ? o(caps!.token === 'rejected' ? 'creds.route_pill_rejected' : 'creds.route_pill_expired') : null
  // The network check of the shown system's own address. 仍然打开 lets this outage (its downSince) through; a later new
  // outage has a new downSince, so the card comes back by itself; coming back up removes it by itself.
  const net = useNetworkStatus()
  const netSystem = system === 'vault' || system === 'argocd' || system === 'jenkins' || system === 'grafana' ? system : null
  const netCheck = netSystem ? checkFor(net, netModule(netSystem, env), usesPlace && ready ? place : null) : undefined
  const bypassKey = `${system}:${placeKey}`
  const [bypass, setBypass] = useState<Record<string, number | null>>({})
  const down = netCheck?.state === 'down' && !netCheck.openedAnyway && bypass[bypassKey] !== netCheck.downSince
  const kept = useRef<Kept[]>([])
  // A page already kept shows at once; its credential is read again behind it (a removed one then asks here).
  const wasKept = kept.current.some((one) => one.id === shownId)
  // Under the bar: the page shown, or what stands in its place. What replaced it crossfades in, once: a page shown again
  // later (coming back to the module starts every animation still on over) is shown as it was.
  const kind = system === 'vault' && structure ? 'structure' : system === 'agents' ? 'agents' : !loaded || (system === 'jenkins' && jenkins === undefined) || (system === 'grafana' && grafana === undefined) || (system === 'sls' && sls === undefined) ? 'wait'
    : usesPlace && (sites.length === 0 || !ready || !env) ? 'pick'
      : held === undefined && !wasKept ? 'wait'
        : reason !== null || changing !== null ? 'connect'
          : down ? 'unreachable'
            : usesPlace && caps === undefined ? (capsRead === undefined ? 'wait' : 'unread')
              : system === 'vault' && compare ? 'compare' : null
  const swapIn = useEntrance(kind ?? shownId)
  let body: ReactElement | null = null
  // A wait that ends within a moment is never seen.
  if (kind === 'agents') body = <AgentTasksPane />
  else if (kind === 'wait') body = <Skeleton kind="detail" className="pg-ops-wait" />
  else if (kind === 'pick') {
    body = (
      <main className="flex min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="ops-pick-place">
        {/* What swaps in is inside the scroll box, not the box itself. */}
        <div className={cn('m-auto', swapIn && 'pg-swap-in')}>
          <EmptyScene title={o(sites.length === 0 ? 'top.no_sites_title' : 'top.pick_place_title')} lead={o(sites.length === 0 ? 'top.no_sites' : 'top.pick_place')}
            steps={sites.length === 0
              ? [{ title: o('top.step_add_site'), text: o('top.step_add_site_text') }, { title: o('top.step_fill'), text: o('top.step_fill_text') }, { title: o('top.step_use'), text: o('top.step_use_text') }]
              : [{ title: o('top.step_pick_place'), text: o('top.step_pick_place_text') }, { title: o('top.step_fill'), text: o('top.step_fill_text') }, { title: o('top.step_use'), text: o('top.step_use_text') }]}>
            {/* With sites, the sites list beside the page is where a place is picked: nothing here repeats it. */}
            {sites.length === 0 && <a className={cn(PRIMARY_BUTTON, 'no-underline')} href="#settings/sites">{o('top.go_sites')}</a>}
          </EmptyScene>
        </div>
      </main>
    )
  } else if (kind === 'connect' && system !== 'agents') {
    body = <ConnectHere system={system} place={usesPlace ? place : null} reason={reason ?? reasonFor(changing?.error)} error={changing?.error} jenkinsUrl={jenkins ?? null} grafanaUrl={grafana ?? null} slsSettings={sls ?? null} held={held}
      onChanged={stored} onJenkinsUrl={setJenkins} onGrafanaUrl={setGrafana} onSlsSettings={setSls} onBack={reason === null ? () => setChanging(null) : undefined} />
  } else if (kind === 'unreachable' && netCheck) {
    body = <NetworkDownCard check={netCheck} onOpenAnyway={() => { setBypass((now) => ({ ...now, [bypassKey]: netCheck.downSince })); void openAnyway(netCheck) }} />
  } else if (kind === 'unread' && capsRead && 'failed' in capsRead) {
    body = (
      <main className="flex min-h-0 min-w-0 flex-1 overflow-y-auto p-6 max-md:p-4">
        <CentredProblem title={o('top.caps_failed_title')} error={capsRead.failed} place={place} onRetry={() => setTick((value) => value + 1)} testId="ops-capabilities-problem" />
      </main>
    )
  } else if (kind === 'structure') {
    body = (
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto" data-testid="vault-structure">
        <div className={cn(swapIn && 'pg-swap-fade')}>
          <PaneShown.Provider value={props.active !== false}><StructurePage /></PaneShown.Provider>
        </div>
      </main>
    )
  } else if (kind === 'compare' && compare) {
    body = (
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto px-8 py-6 max-md:px-4">
        {/* A fade, inside the scroll box: the compare's own popups are in it. The compare fills the page's height, so
            the page itself does not scroll under the compare's toolbar (nothing goes under it at 728). */}
        <div className={cn('flex min-h-0 flex-1 flex-col', swapIn && 'pg-swap-fade')}>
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
  // A page that could not reach its system just now (its read timed out, no connection): its place says 连不上.
  const [trouble, setTrouble] = useState<Record<string, boolean>>({})
  const troubleReporters = useRef(new Map<string, (on: boolean) => void>())
  const troubleOf = (id: string): ((on: boolean) => void) => {
    let report = troubleReporters.current.get(id)
    if (!report) { report = (on) => setTrouble((now) => (Boolean(now[id]) === on ? now : { ...now, [id]: on })); troubleReporters.current.set(id, report) }
    return report
  }
  const paneFor = (entry: Kept, shown: boolean): ReactElement | null => {
    const key = `${entry.id}/${gens[entry.id] ?? 0}`
    const open = <M extends OpsTarget['module']>(module: M): TargetOf<M> | null => (link && link.id === entry.id && link.target.module === module ? (link.target as TargetOf<M>) : null)
    if (entry.system === 'jenkins') return <JenkinsPane key={key} jenkinsUrl={jenkins ?? null} open={open('jenkins')} />
    if (entry.system === 'grafana') return grafana ? <GrafanaPane key={key} grafanaUrl={grafana} intent={shown ? intent : null} link={open('grafana')} /> : null
    if (entry.system === 'sls') return sls ? <SlsPane key={key} settings={sls} grafana={grafana != null} onSettings={setSls} open={open('sls')} /> : null
    const at = entry.place && findEnv(findSite(sites, entry.place.site), entry.place.env)
    const can = capsFor(entry.place)
    // Not drawn without its place's answer. A place set up another way has none until Rust is asked again, so a page
    // kept from before starts afresh: what was read one way is never shown as the other's.
    if (!entry.place || !at || !can) return null
    return (
      <Caps.Provider key={key} value={can}>
        {entry.system === 'vault'
          ? <VaultPane place={entry.place} vaultUrl={at.vaultUrl ?? null} defaultMount={at.vaultMount ?? null} onCompare={openCompare} onChecked={checked} open={open('vault')} />
          : <ArgoPane place={entry.place} argoUrl={at.argoUrl ?? null} onChecked={checked} open={open('argocd')} />}
      </Caps.Provider>
    )
  }
  const panes = kept.current.map((entry) => {
    const shown = body === null && entry.id === shownId
    const pane = paneFor(entry, shown)
    return pane && (
      <PaneShown.Provider key={entry.id} value={props.active !== false && shown}>
        <PaneStale.Provider value={reporter(entry.id)}><PaneTrouble.Provider value={troubleOf(entry.id)}>
          {/* A hidden page keeps its layout (scroll positions, chart sizes) but is not seen, clicked or focused. One shown
              fades in (a fade, not a rise: the page's popups are inside it, and a moving transform would hold them). */}
          <div className={shown ? cn('flex min-h-0 min-w-0 flex-1', swapIn && 'pg-swap-fade') : 'pointer-events-none invisible absolute inset-0 flex min-h-0 min-w-0'} inert={!shown} aria-hidden={!shown || undefined}
            data-testid="ops-pane" data-pane={entry.id} data-shown={shown}>{pane}</div>
        </PaneTrouble.Provider></PaneStale.Provider>
      </PaneShown.Provider>
    )
  })

  const label = o('top.title')
  const layout = useShellLayout()
  const avren = layout === 'avren'
  const inShell = useInShell()
  const active = props.active !== false
  // The tool list's element (it may mount later, in the sidebar's slot): the marker is measured again when it does.
  const [tabsEl, setTabsEl] = useState<HTMLDivElement | null>(null)
  const tabsRef = useMemo(() => ({ current: tabsEl }), [tabsEl])
  const thumb = useThumb(tabsRef, '[aria-selected="true"]', system, avren ? 'y' : 'x')
  // A page kept is shown while its credential is read again: so is its 连接, which fades in when it appears.
  const paneShown = !structure && system !== 'agents' && reason === null && changing === null && (held !== undefined || wasKept) && (!usesPlace || (ready && env !== undefined))
  const connectionIn = useEntrance(paneShown)
  const backIn = useEntrance(system === 'vault' && compare !== null)
  // The app hides the module while another is shown: coming back, what had already played here is not played again.
  const root = useRef<HTMLDivElement>(null)
  useNoReplay(root, active)
  // The shown Vault page draws its mount (and the mount menu) as the header's title.
  const [titleAt, setTitleAt] = useState<HTMLElement | null>(null)
  const vaultTitle = system === 'vault' && !structure && compare === null && body === null

  // The tools: one list, one `choose`. Tako: a segmented switch in the header; Avren: rows under Ops in the sidebar.
  const tools = SYSTEMS.filter((one) => one.key !== 'agents' || agentTasksShown()).map((one) => {
    const on = system === one.key
    const dot = one.key !== 'agents' && <TabDot system={one.key} net={net} place={ready ? place : null} env={env} trouble={one.key === system && paneShown && trouble[shownId] === true} />
    return (
      <button key={one.key} type="button" role="tab" aria-selected={on} onClick={() => choose(one.key)} data-testid={`ops-system-${one.key}`}
        className={avren
          ? cn('relative z-[1] flex h-[29px] w-full items-center justify-between gap-1.5 rounded-control px-2 text-left text-[13px] transition-colors', on ? cn('font-medium text-foreground', !thumb && 'bg-[var(--pg-sel)]') : 'text-muted-foreground hover:bg-[var(--sidebar-hover)] hover:text-foreground')
          : cn('relative z-[1] flex h-6 items-center gap-1.5 whitespace-nowrap rounded-tip px-[11px] text-[13px] font-medium transition-colors max-[1100px]:px-2', on ? cn('text-foreground', !thumb && 'bg-[var(--pg-main)]') : 'text-muted-foreground hover:text-foreground')}>
        <span className="truncate">{toolName(one.key)}</span>{dot}
      </button>
    )
  })
  const toolList = avren
    ? (
      <div ref={setTabsEl} role="tablist" aria-orientation="vertical" aria-label={label} className="relative mb-1 ml-4 mt-0.5 flex flex-col gap-px border-l border-solid border-[var(--sidebar-line)] pl-[9px]">
        <SlideMark thumb={thumb} testId="ops-system-thumb" className="pointer-events-none absolute left-[9px] right-0 top-0 rounded-control bg-[var(--pg-sel)]" />
        {tools}
      </div>
    )
    : (
      <div ref={setTabsEl} role="tablist" aria-label={label} className="relative flex h-[30px] items-center rounded-control border border-solid border-border bg-[var(--pg-hover)] p-[2px]">
        {/* The chosen tool's block slides from the last one to it. */}
        <SlideMark thumb={thumb} testId="ops-system-thumb" className="pointer-events-none absolute bottom-[2px] left-0 top-[2px] rounded-tip border border-solid border-border bg-[var(--pg-main)]" />
        {tools}
      </div>
    )

  // Where: Vault's mount (a page of its own drawn by the pane), Argo CD, or the tool. Vault and Argo CD say the place too.
  const placed = usesPlace && ready && env !== undefined && !structure
  const crumb = placed && (
    <>{place.site}<span aria-hidden="true" className="text-[var(--pg-ink-3)]">/</span><span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-round" style={{ backgroundColor: envDotColour(place.env) }} />{place.env}</>
  )
  const title = vaultTitle ? <span ref={setTitleAt} className="contents" /> : system === 'vault' && structure ? o('structure.open') : toolName(system)
  const titleHint = system === 'vault' && placed ? o('vault.list_title', { site: place.site }) : undefined
  // An action's word hides at 1100 px and under; its icon and title stay.
  const actions = (
    <>
      {system === 'vault' && (structure
        ? <button type="button" className={cn(TEXT_BUTTON, 'pg-swap-in')} onClick={() => setStructure(false)} data-testid="vault-structure-back">{o('structure.back')}</button>
        : <button type="button" className={cn(TEXT_BUTTON, 'pg-ly-press')} title={o('structure.open')} onClick={() => { setStructure(true); setChanging(null) }} data-testid="vault-structure-open"><ListChecks aria-hidden="true" className="text-muted-foreground" /><span data-bar-label="">{o('structure.open')}</span></button>)}
      {system === 'vault' && !structure && compare !== null && <button type="button" className={cn(TEXT_BUTTON, backIn && 'pg-swap-in')} onClick={() => setCompare(null)} data-testid="vault-compare-back">{o('compare.back')}</button>}
      {/* The address and credential of what is shown, changed right here (the same panel as in Settings). */}
      {paneShown && <button type="button" className={cn(TEXT_BUTTON, 'pg-ly-press', connectionIn && 'pg-pop-in')} title={o('top.connection')} onClick={() => setChanging({})} data-testid="ops-connection"><Plug aria-hidden="true" className="text-muted-foreground" /><span data-bar-label="">{o('top.connection')}</span></button>}
    </>
  )

  // The status bar's start: the place (Vault and Argo CD), the tool, how it is reached here, and 更新中… while a page
  // kept shows what it read last.
  const capsHere = caps && (system === 'vault' || system === 'argocd') ? caps[system] : null
  const routeTitle = through?.viewOnly ? o(system === 'argocd' ? 'creds.plat_view_only_argocd' : 'creds.plat_view_only_note') : undefined
  const status = (
    <>
      {placed && (
        <span className="inline-flex shrink-0 items-center gap-1.5" data-testid="ops-status-place">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-round" style={{ backgroundColor: envDotColour(place.env) }} />
          <b className="font-semibold text-foreground">{place.site} · {place.env}</b>
        </span>
      )}
      <span className="shrink-0 max-[1100px]:hidden" data-testid="ops-status-tool">{toolName(system)}</span>
      {capsHere && !structure && (stopped !== null
        // That way stopped because the token did: in the colour of a problem.
        ? <span className="inline-flex shrink-0 items-center gap-1.5 text-destructive"><Route aria-hidden="true" className="h-3.5 w-3.5" /><span data-testid="ops-route" data-stopped="">{stopped}</span></span>
        : (
          <span className="inline-flex shrink-0 items-center gap-1.5" title={routeTitle}>
            {through?.viewOnly ? <Eye aria-hidden="true" className="h-3.5 w-3.5 text-[var(--pg-ink-3)]" /> : <Route aria-hidden="true" className="h-3.5 w-3.5 text-[var(--pg-ink-3)]" />}
            <span data-testid="ops-route" data-view-only={through?.viewOnly || undefined}>{o(through === null ? 'creds.route_direct' : through.viewOnly ? 'creds.plat_view_only' : 'creds.route_platform')}</span>
          </span>
        ))}
      {paneShown && stale[shownId] && <span className="pg-pop-in shrink-0" role="status" data-testid="ops-stale">{o('top.updating')}</span>}
    </>
  )

  // The sites list: every place, its state from what is on hand (no read per place). Jenkins, Grafana, 日志 and Agent
  // 任务 have no place: the list stays (nothing jumps), quiet, and a click sets what Vault and Argo CD open on next.
  const stateOf = usesPlace ? (siteKey: string, envName: string): SitesListState | null => {
    const at = findEnv(findSite(sites, siteKey), envName)
    if (!at) return null
    const of = system === 'argocd' ? 'argocd' : 'vault'
    if (!servedAt(at, of)) return { kind: 'off', word: o('top.place_unset') }
    if (trouble[paneId(system, { site: siteKey, env: envName })]) return { kind: 'bad', word: o('top.place_down') }
    if (checkFor(net, netModule(of, at), { site: siteKey, env: envName })?.state === 'down') return { kind: 'bad', word: o('top.place_down') }
    const saved = of === 'vault' ? at.vaultStatus : at.argoStatus
    return wayOf(at, of) === 'direct' && isProblem(saved) ? { kind: 'bad', word: statusWord(saved!.status) } : null
  } : undefined
  const sitesList = (
    <SitesList testId="ops-place" layout={layout} sites={sites} value={ready ? place : null} onPick={pickPlace} stateOf={stateOf}
      loading={!loaded} error={sitesError} onReload={() => void reloadSites().catch(() => undefined)} />
  )
  return (
    // No route fade for the whole module: the header stays put (its marker slides) and only what is under it swaps in.
    <ProductShell label={label} titleId="ops-module-title" testId="ops-module" className={LAYERED}>
      {/* Every Ops slot follows `active`: Ops stays mounted (hidden) while another module shows, and draws nothing there.
          Without the frame (a test, a harness) the slots' contents stay here: the sites beside the page, the status under it. */}
      <div className="flex min-h-0 min-w-0 flex-1">
        <ShellSlot name="sites" active={active}>{inShell ? sitesList : <aside className="w-[var(--pg-col2-w,208px)] shrink-0 overflow-y-auto border-r border-solid border-border">{sitesList}</aside>}</ShellSlot>
        {avren && <ShellSlot name="tools" active={active}>{toolList}</ShellSlot>}
        <div ref={root} className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ModuleBar testId="ops-top-bar" title={title} titleHint={titleHint} crumb={crumb || undefined} center={avren ? undefined : toolList} actions={actions} />
          <FixHere.Provider value={fix}><OpenGrafana.Provider value={openGrafana}><PaneTitle.Provider value={titleAt}><div className="relative flex min-h-0 flex-1">{body}{panes}</div></PaneTitle.Provider></OpenGrafana.Provider></FixHere.Provider>
          <ShellSlot name="statusStart" active={active}>{inShell ? status : <div className="flex h-7 shrink-0 items-center gap-3.5 border-t border-solid border-border px-4 text-[12px] text-muted-foreground">{status}</div>}</ShellSlot>
        </div>
      </div>
    </ProductShell>
  )
}
