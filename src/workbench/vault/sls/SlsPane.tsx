// Ops › 日志: Alibaba Cloud SLS's raw logs in Penguin's own look, read only. One slim row on top: the project browsed (切换
// opens a centred project picker; picking one switches to it), one row of tabs as a browser's, and ＋ / ⌘K to find
// projects and every project's logstores. On the left the browsed project's logstores with favourites
// (a narrow window has no side list: its 「Logstore」 button shows them in the picker), under 「站点与环境」: Settings'
// sites and environments in its order, each environment's SLS 日志 (Settings › 站点与环境); each tab a `SlsView`,
// drawn the first time it is shown and kept. Everything is kept on this computer: closing and opening Penguin brings
// back every tab, query, page, find text and scroll.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, Database, Plus, Search, Star } from 'lucide-react'

import { EmptyScene, Monogram, PRIMARY_BUTTON, QuickFind, KindBadge, ROW_BUTTON, notify, useThumb } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { fuzzyFilter } from '../../lib/fuzzy'
import { errorCode, errorText, grafanaArgoLink, setSlsDefaultProject, setSlsSettings, slsHistogram, slsLogstores, slsProjects, slsRegionsFind, type GrafanaArgoLink, type SlsProject, type SlsRegion, type SlsSettings } from '../opsApi'
import { readLocal, slsLocal, writeSlsLocal, type SlsLocal, type SlsSaved, type SlsTab, type SlsTime } from '../opsLocal'
import { tn } from '../../lib/i18n'
import { o, useOpsLanguage } from '../ops.strings'
import { ProblemNote, Quiet } from '../parts'
import { retryRefused } from '../autoRetry'
import { activeTab, closeOthers, closeTab, duplicateTab, newId, nthTab, openLinkTab, openTab, ordered, patchTab, stampTabs, stepTab, tabName, tabsOf, type SlsTabs } from './slsCases'
import { PRESETS } from './slsState'
import type { TargetOf } from '../../openLink'
import { splitQuery } from './slsState'
import { GroupHead, dialogOpen, narrow, useArrive } from './slsParts'
import { MenuItem, PointMenu, SwitchPanel, TabChip, useLeavingTabs } from './SlsTabs'
import { SlsView } from './SlsView'
import { pairOf } from './SlsTarget'
import { sameKey, useSites, type Site, type SiteSlsLogstore } from '../../sites/sitesApi'
import { useEnvironmentLists } from '../../client/siteLists'
import { listedEnvironments, storedEnvironments } from '../../client/penguinEnvironments'
import { ENV_COLORS } from '../../client/clientDesk'
import { settingsRouteHash } from '../../settings/settingsRoute'
import { cached, keep } from '../opsCache'
import { useLeave, useListMotion } from '../motion'
import { PaneShown, usePaneShown, useStaleSignal } from '../paneState'
import { IDAAS_LOGIN_REQUIRED, IDAAS_ROLE_REQUIRED, isIdaasRefusal, useIdaas } from '../../settings/idaasApi'
import { AdminCopy, IdaasRoleChip, useIdaasLogin } from '../../settings/IdaasLogin'

/** `retrying`: SLS refused it and it is read again quietly (autoRetry's retryRefused). */
type Loaded<T> = { state: 'loading'; retrying?: boolean } | { state: 'ok'; value: T } | { state: 'error'; error: unknown }
/** A link to a logstore (not Settings' 打开日志, which names a site · environment only). */
type SlsLink = Exclude<TargetOf<'sls'>, { logstore?: undefined }>
/** A site × environment's id in the tree (`CP/QAT`). */
const placeId = (site: string, env: string): string => `${site}/${env}`.toUpperCase()

/** How often a tab marked 「有新日志就提醒」 is counted again while it is not shown. */
export const WATCH_MS = 60_000

/** A link's window as a tab's time: from / to as they are, a console preset as itself, any other `15m` / `2h` / `7d` the
 *  fixed range ending now. A log with neither: the half hour around it, as an sls_context link (the last 15 minutes
 *  would miss an older log). */
export function linkTime(link: SlsLink, now: number = Date.now()): SlsTime | undefined {
  if (link.from !== undefined && link.to !== undefined) return { from: link.from, to: link.to }
  const at = link.log ? pairOf(link.log)?.time : undefined
  if (!link.preset) return at === undefined ? undefined : { from: Math.max(0, at - 900), to: at + 900 }
  const preset = link.preset === '7d' ? '1w' : link.preset
  if ((PRESETS as readonly string[]).includes(preset)) return { preset }
  const n = Number(preset.slice(0, -1))
  const seconds = n * ({ m: 60, h: 3600, d: 86_400 } as Record<string, number>)[preset.slice(-1)]!
  const to = Math.floor(now / 1000)
  return { from: to - seconds, to }
}

export function SlsPane(props: { settings: SlsSettings; grafana: boolean; onSettings?(next: SlsSettings | null): void; open?: TargetOf<'sls'> | null }): ReactElement {
  useOpsLanguage()
  // An "open in Penguin" link: its tab, shown (it then runs its query as any tab does). Built in the pane's first state,
  // before any view mounts, so the tab shown before it never reads (plan sls-open-in-place D13). An old link's `case`
  // (the 排查 it named, before 2026-12-24) is left aside: the tab opens in the one row.
  const withLink = (current: SlsLocal, link: SlsLink): SlsLocal => {
    const project = link.project ?? props.settings.defaultProject ?? current.project ?? ''
    const time = linkTime(link)
    // A log link opens at its log's own page: a page it carries is ignored.
    const tab: SlsTab = { id: newId('t'), project, endpoint: props.settings.endpoint, ...(props.settings.region ? { region: props.settings.region } : {}), logstore: link.logstore, ...(link.query ? { query: link.query } : {}), ...(time ? { time } : {}), ...(link.find ? { find: link.find } : {}), ...(link.order ? { order: link.order } : {}), ...(link.page && !link.log ? { page: link.page } : {}), ...(link.size ? { size: link.size } : {}), ...(link.log ? { log: link.log, mark: link.mark, logAt: newId('l') } : {}), ...(link.site && link.env ? { place: { site: link.site, env: link.env } } : {}) }
    // The side list follows the link's project.
    return { ...openLinkTab(current, tab), project, projectBy: { ...current.projectBy, [props.settings.endpoint]: project } }
  }
  const linked = useRef<TargetOf<'sls'> | null>(null)
  const [local, setLocal] = useState<SlsLocal>(() => {
    const link = props.open
    if (link?.logstore === undefined) return slsLocal()
    linked.current = link
    return writeSlsLocal((current) => withLink(current, link))
  })
  const write = useCallback((change: (current: SlsLocal) => SlsLocal) => setLocal(writeSlsLocal(change)), [])
  // Tabs kept from before each tab knew its region belong to the region in use now.
  useEffect(() => {
    if (stampTabs(slsLocal(), props.settings.endpoint, props.settings.region ?? undefined)) write((current) => stampTabs(current, props.settings.endpoint, props.settings.region ?? undefined) ?? current)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps -- once, as the page opens
  // 站点与环境: Settings' sites and environments in its order, each environment's SLS 日志 under it. Unfolded at first:
  // the site · environment 打开日志 was clicked for, else the Ops place used last (Vault / Argo CD); not remembered.
  const { sites } = useSites()
  const tree = sites.some((site) => site.environments.some((one) => (one.slsLogstores?.length ?? 0) > 0))
  // A little wider while the tree is there, so a logstore two levels in keeps its whole name (the top bar's cell follows).
  const side = tree ? 'w-[228px]' : 'w-[200px]'
  const [openEnvs, setOpenEnvs] = useState<ReadonlySet<string>>(() => {
    const at = props.open?.logstore === undefined && props.open ? props.open : readLocal().place
    return new Set(at ? [placeId(at.site, at.env)] : [])
  })
  // A link given to the pane already drawn (each link mounts the pane afresh; this is for one that does not).
  useEffect(() => {
    const link = props.open
    if (!link || link === linked.current) return
    // Settings' 打开日志: that site · environment unfolded in the tree, and only it; no tab opened.
    if (link.logstore === undefined) { setOpenEnvs(new Set([placeId(link.site, link.env)])); return }
    linked.current = link
    write((current) => withLink(current, link))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per link
  }, [props.open])
  // Projects and logstores as last read for this endpoint, at once; read again behind them. Logs are always read afresh.
  const where = props.settings.endpoint ?? ''
  const [projects, setProjects] = useState<Loaded<SlsProject[]>>(() => {
    const last = cached<SlsProject[]>(`sls:projects:${where}`)
    return last ? { state: 'ok', value: last.value } : { state: 'loading' }
  })
  const [stores, setStores] = useState<Record<string, Loaded<string[]>>>({})
  const [projectsRead, setProjectsRead] = useState(false)
  useStaleSignal(projects.state === 'ok' && !projectsRead)
  const asked = useRef(new Set<string>())
  const [regions, setRegions] = useState<Loaded<SlsRegion[]> | null>(null)
  const [find, setFind] = useState('')
  const [palette, setPalette] = useState<string | null>(null)
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; anchor: HTMLElement } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [seen, setSeen] = useState<ReadonlySet<string>>(new Set())
  const [fresh, setFresh] = useState<Record<string, number>>({})
  const [link, setLink] = useState<GrafanaArgoLink | null>(null)
  const [tick, setTick] = useState(0)
  // Signed in through IDaaS: the role in use, switched from the top bar; a sign-in that ran out is done again from here.
  const idaas = useIdaas()
  const relogin = useIdaasLogin(() => setTick((n) => n + 1))
  // Another role, wherever it was picked (the chip, a refusal's 切换角色, Settings): everything is read again, as 重试
  // does, the project list and the index too, never only the search that was refused.
  const roleArn = idaas?.selectedRole?.arn
  const roleWas = useRef(roleArn)
  useEffect(() => {
    if (!roleArn) return
    if (roleWas.current && roleWas.current !== roleArn) setTick((n) => n + 1)
    roleWas.current = roleArn
  }, [roleArn])

  // The region the projects shown belong to, changed while drawing: no drawing ever works with another region's list (so
  // never shows it, nor asks its logstores) under this one.
  const [listFor, setListFor] = useState(where)
  if (listFor !== where) {
    setListFor(where)
    const last = cached<SlsProject[]>(`sls:projects:${where}`)
    setProjects(last ? { state: 'ok', value: last.value } : { state: 'loading' })
  }
  const [openedIn] = useState(where)
  const readAt = useRef(tick)
  useEffect(() => {
    let live = true
    // 重试 reads afresh, showing neither the error nor a list kept.
    if (readAt.current !== tick) { readAt.current = tick; setProjects({ state: 'loading' }) }
    slsProjects().then((found) => { if (live) { setProjects({ state: 'ok', value: found.projects }); keep(`sls:projects:${where}`, found.projects) } })
      .catch((error: unknown) => { if (live) setProjects({ state: 'error', error }) })
      .finally(() => { if (live) setProjectsRead(true) })
    return () => { live = false }
  }, [tick, props.settings.endpoint])
  // Lists asked for under another region (or before 重试) are dropped when they come back: each project has its own
  // slot, so a slow answer for a project left behind never lands on the one shown now.
  const round = useRef(0)
  useEffect(() => { round.current += 1; asked.current.clear(); setStores({}) }, [tick, props.settings.endpoint])
  // Gone: a refused list being read again quietly stops.
  useEffect(() => () => { round.current += 1 }, [])
  useEffect(() => { if (props.grafana) grafanaArgoLink().then(setLink).catch(() => setLink(null)) }, [props.grafana])
  /** Reads a project's logstores once (again after an error). */
  const loadStores = useCallback((project: string): void => {
    if (asked.current.has(project)) return
    asked.current.add(project)
    const mine = round.current
    const last = cached<string[]>(`sls:stores:${where}:${project}`)
    setStores((now) => ({ ...now, [project]: last ? { state: 'ok', value: last.value } : { state: 'loading' } }))
    retryRefused(() => slsLogstores(project), {
      stale: () => mine !== round.current,
      // A list kept from before stays shown while it is read again; only "reading" turns into "retrying".
      waiting: (retrying) => setStores((now) => (now[project]?.state === 'loading' ? { ...now, [project]: { state: 'loading', retrying } } : now)),
    })
      .then((found) => { if (mine !== round.current) return; setStores((now) => ({ ...now, [project]: { state: 'ok', value: found.logstores } })); keep(`sls:stores:${where}:${project}`, found.logstores) })
      .catch((error: unknown) => { if (mine !== round.current) return; asked.current.delete(project); setStores((now) => ({ ...now, [project]: { state: 'error', error } })) })
  }, [where])
  const loadRegions = useCallback((): void => {
    if (regions !== null && regions.state !== 'error') return
    setRegions({ state: 'loading' })
    slsRegionsFind().then((value) => setRegions({ state: 'ok', value })).catch((error: unknown) => setRegions({ state: 'error', error }))
  }, [regions])

  const all = useMemo(() => (projects.state === 'ok' ? projects.value : []), [projects])
  const names = all.map((p) => p.name)
  // Before the list is read, a name is trusted (its logstores asked at once) only in the region the page opened in: one
  // remembered from before a switch may be another region's.
  const known = (name: string | null | undefined): name is string => Boolean(name) && (projects.state === 'ok' ? names.includes(name!) : where === openedIn)
  const here = tabsOf(local)
  const tabs = ordered(here.tabs)
  const active = activeTab(here)
  // The shown tab's project, else the one browsed last, the default one, the first. The default as the page opened: one
  // set or cleared since moves only its 「默认」 mark in 切换, never the list.
  const [startDefault] = useState(() => props.settings.defaultProject ?? null)
  // The project the side list shows: the one last picked in 切换 or ⌘K, or whose tab was last opened or clicked, in
  // this region; the first time, the default one.
  const browsed = local.projectBy?.[where] ?? local.project
  const project = (known(browsed) ? browsed : null) ?? (known(startDefault) ? startDefault : null) ?? (known(active?.project) ? active!.project : null) ?? names[0] ?? null
  const regionOf = (name: string): string | null => all.find((p) => p.name === name)?.region ?? props.settings.region ?? null
  useEffect(() => { if (project) loadStores(project) }, [project, loadStores, tick])
  useEffect(() => {
    if (!active) return
    if (!seen.has(active.id)) setSeen((now) => new Set(now).add(active.id))
    setFresh((now) => (now[active.id] ? { ...now, [active.id]: 0 } : now))
  }, [active, seen])

  const change = useCallback((fn: (one: SlsTabs) => SlsTabs) => write((current) => ({ ...current, ...fn(tabsOf(current)) })), [write])
  /** The side list shows `target`'s logstores (remembered for this region). */
  const browse = (target: string): void => write((current) => ({ ...current, project: target, projectBy: { ...current.projectBy, [where]: target } }))
  /** A tab opened under another region: that region's name. */
  const away = (tab: SlsTab): string | undefined => (tab.endpoint && tab.endpoint !== where ? tab.region ?? tab.endpoint : undefined)
  const open = (target: string, logstore: string, extra: Partial<SlsTab> = {}, fresh = false): void => {
    const tab: SlsTab = { id: newId('t'), project: target, logstore, endpoint: where, ...(props.settings.region ? { region: props.settings.region } : {}), ...extra }
    change((one) => openTab(one, tab, !fresh))
    browse(target)
  }
  /** A logstore of Settings › 站点与环境 opens as a tab of its own, in any region: Rust reads each project in the region
   *  that holds it (owner decision 2026-11-28: places are read across regions, no 切换 first). */
  const openListed = (it: { project: string; logstore: string }, place: { site: string; env: string }): void => open(it.project, it.logstore, { place })
  const show = (id: string): void => {
    change((one) => ({ ...one, active: id }))
    const tab = here.tabs.find((one) => one.id === id)
    // Clicking a tab is explicit: the side list follows it (not a tab of another region: its project is not here).
    if (tab && !away(tab)) browse(tab.project)
  }
  // 切换 opened from outside: ⌘K's project, or 「Logstore」 on a narrow window (no side list there).
  const [ask, setAsk] = useState<{ step: string | null; n: number }>({ step: null, n: 0 })
  const askStores = (target: string): void => setAsk((now) => ({ step: target, n: now.n + 1 }))
  const close = (id: string): void => change((one) => closeTab(one, id))
  const remember = useCallback((id: string, patch: Partial<SlsTab>) => change((one) => patchTab(one, id, patch)), [change])
  const star = (logstore: string): void => {
    const key = `${project}/${logstore}`
    write((current) => { const list = current.favourites ?? []; return { ...current, favourites: list.includes(key) ? list.filter((one) => one !== key) : [...list, key] } })
  }
  const openSaved = (saved: SlsSaved): void => open(saved.project, saved.logstore, { query: saved.query, time: saved.time }, true)
  // One save at a time: a second press before the first is back would send it again, or undo it.
  const [savingDefault, setSavingDefault] = useState(false)
  const saveDefault = (next: string | null): void => {
    setSavingDefault(true)
    setSlsDefaultProject(next)
      .then((saved) => { props.onSettings?.(saved); notify('success', next === null ? o('sls.switch.default_cleared') : o('sls.switch.default_saved', { project: next })) })
      .catch((error: unknown) => notify('error', errorText(error)))
      .finally(() => setSavingDefault(false))
  }
  const switchRegion = (region: Pick<SlsSettings, 'endpoint' | 'region'>): void => {
    setSlsSettings({ endpoint: region.endpoint, region: region.region ?? null, defaultProject: props.settings.defaultProject ?? null })
      .then((saved) => { props.onSettings?.(saved); setRegions(null) })
      .catch((error: unknown) => notify('error', errorText(error)))
  }

  // ⌘K / ⌘T search every logstore; ⌘W closes the tab shown; ⌘1–9 and ⌃Tab move between tabs.
  const keysRef = useRef<(event: KeyboardEvent) => void>(() => undefined)
  const paneShown = usePaneShown()
  keysRef.current = (event: KeyboardEvent): void => {
    // Not under a dialog: a tab changed under it would take the dialog away, or show it rising again.
    if (!paneShown || dialogOpen()) return
    const mod = event.metaKey || event.ctrlKey
    const letter = event.key.toLowerCase()
    if (mod && !event.altKey && !event.shiftKey && (letter === 'k' || letter === 't')) { event.preventDefault(); setPalette('') }
    else if (mod && !event.altKey && !event.shiftKey && letter === 'w' && active) { event.preventDefault(); if (!active.pinned) close(active.id) }
    else if (event.metaKey && !event.altKey && /^[1-9]$/.test(event.key)) { const id = nthTab(here, Number(event.key)); if (id) { event.preventDefault(); show(id) } }
    else if (event.ctrlKey && event.key === 'Tab') { const id = stepTab(here, event.shiftKey ? -1 : 1); if (id) { event.preventDefault(); show(id) } }
  }
  useEffect(() => {
    const keys = (event: KeyboardEvent): void => keysRef.current(event)
    document.addEventListener('keydown', keys)
    return () => document.removeEventListener('keydown', keys)
  }, [])

  // A tab marked 「有新日志就提醒」 that is not shown is counted again every minute: logs since it was last shown (not one
  // of another region: this region's address cannot read it).
  const watched = here.tabs.filter((tab) => tab.notify && tab.id !== active?.id && !away(tab))
  const since = useRef<Record<string, number>>({})
  const watchKey = watched.map((tab) => `${tab.id}:${tab.query ?? ''}`).join('|')
  useEffect(() => {
    const now = Math.floor(Date.now() / 1000)
    for (const tab of watched) since.current[tab.id] ??= now
    if (active) delete since.current[active.id]
    if (watched.length === 0) return
    const count = (): void => {
      for (const tab of watched) {
        const from = since.current[tab.id] ?? Math.floor(Date.now() / 1000)
        const to = Math.floor(Date.now() / 1000)
        if (to <= from) continue
        slsHistogram({ project: tab.project, logstore: tab.logstore, from, to, query: splitQuery(tab.query ?? '').search })
          .then(({ total }) => { if (total !== null) setFresh((current) => ({ ...current, [tab.id]: total })) })
          .catch(() => undefined)
      }
    }
    const timer = window.setInterval(count, WATCH_MS)
    return () => window.clearInterval(timer)
  }, [watchKey, active?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const favourites = useMemo(() => new Set(local.favourites ?? []), [local.favourites])
  // One starred again is back in the list's marks after it left them, so it pops in again.
  const favKey = (name: string): string => `fav-${name}`
  const shownStores = project ? stores[project] : undefined
  const storeNames = shownStores?.state === 'ok' ? shownStores.value : []
  const matching = fuzzyFilter(storeNames, find, (name) => name)
  // The search in the list shown while no tab is open.
  const [pickFind, setPickFind] = useState('')
  const pickMatching = fuzzyFilter(storeNames, pickFind, (name) => name)
  const starred = matching.filter((name) => favourites.has(`${project}/${name}`))
  // The first favourite brings its heading with it (the find box hiding them and showing them again moves nothing).
  const favouritesArrive = useArrive(storeNames.some((name) => favourites.has(`${project}/${name}`)))
  // The side list: a project's logstores rise when they are first shown, and when they come back after a problem (it
  // stood in for them: they are put up anew, not refreshed); one just made a favourite pops in up there; the find box
  // hiding and showing rows moves nothing.
  const storesId = shownStores?.state === 'error' ? `sls-stores:${project}:problem` : `sls-stores:${project ?? ''}` // i18n-ignore: a list's id, not words
  const storeMotion = useListMotion(storesId, [...starred.map(favKey), ...matching.map((name) => `all-${name}`)], undefined,
    [...storeNames.filter((name) => favourites.has(`${project}/${name}`)).map(favKey), ...storeNames.map((name) => `all-${name}`)])
  // The tabs: one just opened pops in, one just closed fades out; a count of new logs that changed pulses once. One mark
  // slides to the tab shown.
  const chips = useLeavingTabs(tabs)
  const tabMotion = useListMotion('sls-tabs', tabs.map((tab) => tab.id), (id) => String(fresh[id] ?? 0))
  const strip = useRef<HTMLDivElement>(null)
  // The tab shown is in sight in the row (a narrow window shows only a few). Its layout box, not its drawn one: a tab
  // just opened is still popping in (scaled down) here.
  useEffect(() => {
    const row = strip.current
    const on = row?.querySelector<HTMLElement>('[data-on]')
    if (!row || !on) return
    const left = on.offsetLeft
    const right = left + on.offsetWidth
    if (left < row.scrollLeft) row.scrollLeft = left
    else if (right > row.scrollLeft + row.clientWidth) row.scrollLeft = right - row.clientWidth
  }, [active?.id, projects.state])
  // The page itself is drawn (not its wait for the projects): its tab row is there to be measured.
  const drawn = projects.state === 'ok' && project !== null
  // The mark is measured again once a closed tab's chip is gone (the tabs then settle once, and it moves once). It slides
  // when the tab shown changed; when the tabs moved around the shown one, it moves with its tab.
  const markKey = `${drawn}/${active?.id ?? ''}/${renaming ?? ''}/${tabs.map((tab) => `${tab.id}${tabName(tab)}${tab.pinned ? 'p' : ''}${tab.notify ? 'n' : ''}${fresh[tab.id] ?? 0}`).join('/')}`
  const heldKey = useRef(markKey)
  if (!chips.some((one) => one.leaving)) heldKey.current = markKey
  const mark = useThumb(strip, '[data-on]', heldKey.current)
  const lastMark = useRef({ mark, id: active?.id, slide: false })
  if (lastMark.current.mark !== mark) lastMark.current = { mark, id: active?.id, slide: lastMark.current.id !== active?.id }
  // What closes fades out: it stays a moment, drawn as it last was.
  const paletteLeave = useLeave(palette !== null)
  const lastPalette = useRef('')
  if (palette !== null) lastPalette.current = palette
  const paletteQuery = palette ?? (paletteLeave.leaving ? lastPalette.current : null)
  // Opened again while it was still fading out: its field takes the keyboard again.
  const paletteBox = useRef<HTMLDivElement>(null)
  const paletteOpen = palette !== null
  useEffect(() => { if (paletteOpen) paletteBox.current?.querySelector('input')?.focus() }, [paletteOpen])
  const menuLeave = useLeave(menu !== null)
  const lastMenu = useRef(menu)
  if (menu) lastMenu.current = menu
  const shownMenu = menu ?? (menuLeave.leaving ? lastMenu.current : null)
  const lastMenuTab = useRef<SlsTab | undefined>(undefined)
  const openMenuTab = menu ? here.tabs.find((tab) => tab.id === menu.id) : undefined
  if (openMenuTab) lastMenuTab.current = openMenuTab
  const noTabsArrive = useArrive(tabs.length === 0)
  const problemArrive = useArrive(projects.state === 'error' ? projects.error : null)
  const storesProblemArrive = useArrive(shownStores?.state === 'error' ? shownStores.error : null)
  // The page read for the first time (nothing kept for this endpoint) fades in when its projects are here, opacity only
  // (the palette and the tab menu inside are fixed); kept from before, it is simply there.
  const pageArrive = useArrive(projects.state === 'ok' ? 'ok' : null, 'pg-message-in')
  const noProjectsArrive = useArrive(projects.state === 'ok' && !project)
  // The views drawn with the page do not fade in (the page around them swaps in); one drawn after it does.
  const viewsDrawn = useRef(false)
  useEffect(() => { if (drawn) viewsDrawn.current = true }, [drawn])
  const row = (name: string, group: string): ReactElement => {
    const on = active?.project === project && active?.logstore === name
    const fav = favourites.has(`${project}/${name}`)
    const moves = storeMotion.row(group === 'fav' ? favKey(name) : `all-${name}`)
    return (
      <li key={`${group}-${name}`} className={cn('group flex items-center', moves.className)} style={moves.style}>
        <button type="button" onClick={() => open(project!, name)} aria-current={on ? 'true' : undefined} data-testid="sls-logstore" title={name}
          className={cn(STORE_ROW, on ? STORE_ON : STORE_OFF)}>
          <span className="min-w-0 flex-1 truncate">{name}</span>
        </button>
        <button type="button" aria-pressed={fav} aria-label={o(fav ? 'sls.stores.unstar' : 'sls.stores.star', { name })} onClick={() => star(name)} data-testid="sls-logstore-star"
          className={cn('grid h-5 w-5 shrink-0 place-items-center rounded-control hover:bg-[var(--pg-ly-tree-hover)]', fav ? 'text-[var(--pg-ly-gold)]' : 'text-muted-foreground opacity-0 focus-visible:opacity-100 group-hover:opacity-100')}>
          <Star className={cn('h-3 w-3', fav && 'fill-current')} aria-hidden="true" />
        </button>
      </li>
    )
  }

  // ⌘K: every project's logstores (read as the palette opens), favourites first.
  useEffect(() => { if (palette !== null) for (const p of all) loadStores(p.name) }, [palette !== null, all, loadStores]) // eslint-disable-line react-hooks/exhaustive-deps
  const everything = useMemo(() => {
    const rows = all.flatMap((p) => (stores[p.name]?.state === 'ok' ? (stores[p.name] as { value: string[] }).value.map((logstore) => ({ project: p.name, logstore, region: p.region, fav: favourites.has(`${p.name}/${logstore}`) })) : []))
    return [...rows.filter((one) => one.fav), ...rows.filter((one) => !one.fav)]
  }, [all, stores, favourites])
  const reading = all.filter((p) => stores[p.name]?.state === 'loading').length
  const results = paletteQuery === null ? [] : fuzzyFilter(everything, paletteQuery, (one) => `${one.project}/${one.logstore}`).slice(0, 60)
  // ⌘K finds projects too (first, a few): picking one switches the side list to it.
  const projectHits = paletteQuery ? fuzzyFilter(all, paletteQuery, (p) => p.name).slice(0, 6) : []
  // 站点与环境 first in ⌘K too (a narrow window has no side list): every site · environment's, found by its name as well.
  const envRows = sites.flatMap((site) => site.environments.flatMap((one) => (one.slsLogstores ?? []).map((it) => ({ ...it, site: site.key, env: one.env, place: `${site.key} · ${one.env}` }))))
  const envHits = paletteQuery === null ? [] : fuzzyFilter(envRows, paletteQuery, (it) => `${it.place} ${it.project}/${it.logstore}`)
  // A site · environment typed (`ap prod`, `ap·prod`, `ap/prod`, `ap-prod`) that is not set says so in one row with the
  // way to set it, never an empty list: a site without that environment, or (nothing else found) a site not there.
  const typed = paletteQuery ? /^\s*([a-z0-9_]+)\s*[\s·/-]\s*([a-z0-9_-]+)\s*$/i.exec(paletteQuery) : null
  const typedSite = typed ? sites.find((site) => sameKey(site.key, typed[1])) : undefined
  const sep = o('sls.place_missing.sep')
  const missing = !typed ? null
    : typedSite ? (typedSite.environments.some((one) => sameKey(one.env, typed[2])) ? null
      : { site: typedSite.key, env: typed[2]!.toUpperCase(), text: o('sls.place_missing.env', { site: typedSite.key, env: typed[2]!.toUpperCase(), list: typedSite.environments.map((one) => one.env).join(sep) || o('sls.place_missing.empty') }) })
    : sites.length > 0 && envHits.length + projectHits.length + results.length === 0 && reading === 0
      ? { site: undefined, env: typed[2]!.toUpperCase(), text: o('sls.place_missing.site', { site: typed[1]!.toUpperCase(), list: sites.map((site) => site.key).join(sep) }) }
      : null
  const missingRow = missing ? [{ key: 'place-missing', badge: <KindBadge>{o('sls.palette.place')}</KindBadge>, subtitle: `${missing.site ?? typed![1]!.toUpperCase()} · ${missing.env}`, title: missing.text,
    // The whole row is the option (a click or Enter goes there); this shows it as the button it acts as.
    action: <span className="inline-flex items-center justify-center gap-1 justify-self-center whitespace-nowrap rounded-control border border-primary/40 bg-[var(--pg-ly-accent-soft)] px-2.5 py-1 text-xs font-semibold text-[var(--pg-ly-accent-ink)]" data-testid="sls-palette-setup">{o('sls.palette.setup')}</span> }] : []

  if (projects.state === 'error' && errorCode(projects.error) === IDAAS_ROLE_REQUIRED) {
    return (
      <main className="flex min-h-0 flex-1 overflow-y-auto"><div className={cn('m-auto', problemArrive)}>
        <EmptyScene title={o('sls.idaas_role.title')} lead={o('sls.idaas_role.lead')} testId="sls-idaas-role" mascot={false}>
          <button type="button" className={PRIMARY_BUTTON} onClick={relogin.changeRole} data-testid="sls-idaas-pick-role">{o('sls.idaas_role.button')}</button>
        </EmptyScene>
        {relogin.popups}
      </div></main>
    )
  }
  if (projects.state === 'error' && errorCode(projects.error) === IDAAS_LOGIN_REQUIRED) {
    return (
      <main className="flex min-h-0 flex-1 overflow-y-auto"><div className={cn('m-auto', problemArrive)}>
        <EmptyScene title={o('sls.idaas_expired.title')} lead={o('sls.idaas_expired.lead')} testId="sls-idaas-expired" mascot={false}>
          <button type="button" className={PRIMARY_BUTTON} onClick={() => void relogin.begin(true)} data-testid="sls-idaas-relogin">{o('sls.idaas_expired.button')}</button>
        </EmptyScene>
        {relogin.popups}
      </div></main>
    )
  }
  // IDaaS refused the role's temporary key (not the sign-in): its own words, another role, or read again.
  if (projects.state === 'error' && isIdaasRefusal(errorCode(projects.error))) {
    return (
      <main className="flex min-h-0 flex-1 overflow-y-auto"><div className={cn('m-auto', problemArrive)}>
        <EmptyScene title={o('sls.idaas_refused.title')} lead={errorText(projects.error)} testId="sls-idaas-refused" mascot={false}>
          <div className="flex flex-wrap justify-center gap-2">
            <button type="button" className={PRIMARY_BUTTON} onClick={relogin.changeRole} data-testid="sls-idaas-other-role">{o('sls.idaas_refused.button')}</button>
            <button type="button" className={cn(ROW_BUTTON, 'h-9 px-3.5')} onClick={() => setTick((n) => n + 1)} data-testid="sls-idaas-retry">{o('common.retry')}</button>
            <AdminCopy error={projects.error} className={cn(ROW_BUTTON, 'h-9 gap-1 px-3.5')} testId="sls-idaas-copy-admin" />
          </div>
        </EmptyScene>
        {relogin.popups}
      </div></main>
    )
  }
  if (projects.state === 'error') return <main className="flex min-h-0 flex-1 items-start p-6"><div className={cn('w-full max-w-[720px]', problemArrive)}><ProblemNote error={projects.error} onRetry={() => setTick((n) => n + 1)} testId="sls-projects-problem" /></div></main>
  if (projects.state === 'loading') return <main className="flex min-h-0 flex-1"><Quiet>{o('common.loading')}</Quiet></main>
  if (!project) return <main className="flex min-h-0 flex-1 overflow-y-auto"><div className={cn('m-auto', noProjectsArrive)}><EmptyScene title={o('sls.no_projects_title')} lead={o('sls.no_projects')} testId="sls-no-projects" pose="explorer" /></div></main>

  // The menu's tab; fading out after 关闭, the tab it was for.
  const menuTab = openMenuTab ?? (menuLeave.leaving ? lastMenuTab.current : undefined)
  const pick = (action: () => void) => (): void => { action(); setMenu(null) }
  return (
    <div className={cn('flex min-h-0 min-w-0 flex-1 flex-col', pageArrive)} data-testid="sls-pane">
      <div className="flex h-[34px] shrink-0 items-stretch border-b border-[var(--pg-ly-line-soft)]" data-testid="sls-topbar">
        {/* From 728 px (the narrowest the owner supports) to 767 px the project name gives way (it truncates; the title
            has it whole), so the tabs row keeps its 190 px; below its buttons it never goes. Narrower is as before. */}
        <div className={cn('flex shrink-0 items-center gap-1.5 border-r border-[var(--pg-ly-line-soft)] px-2.5 max-md:w-auto min-[728px]:max-md:min-w-0 min-[728px]:max-md:shrink', side)} data-testid="sls-project">
          <Database className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-[12px] font-semibold" title={`${project} · ${regionOf(project) ?? ''}`} data-testid="sls-project-name">{project}</span>
          <SwitchPanel projects={all} current={project} stores={(name) => stores[name]} onLoad={loadStores} favourites={favourites} regions={regions} endpoint={props.settings.endpoint} onRegions={loadRegions} onRegion={switchRegion} onOpen={(p, logstore) => open(p, logstore)} onPick={browse}
            defaultProject={props.settings.defaultProject ?? null} defaultBusy={savingDefault} onDefault={saveDefault} ask={ask} />
          <button type="button" className="shrink-0 rounded-control px-1.5 py-0.5 text-[12px] font-semibold text-primary hover:bg-[var(--pg-ly-well)] md:hidden" onClick={() => askStores(project)} title={o('sls.switch.stores', { project })} data-testid="sls-stores-open">{o('sls.stores.title')}</button>
        </div>
        {idaas?.slsAuthMode === 'idaas' && idaas.signedIn && idaas.selectedRole && <IdaasRoleChip current={idaas.selectedRole} />}
        {/* Never scrolls up and down: a chip rising or popping in does not make it scrollable for a moment. */}
        {/* 190 px: a tab and ⌘K, whatever the names before it (the role chip is capped). */}
        <div ref={strip} className="relative flex min-w-0 flex-1 items-stretch overflow-x-auto overflow-y-hidden min-[728px]:max-md:min-w-[190px]" role="tablist" aria-label={o('sls.tabs')} data-testid="sls-tabs">
          {/* The shown tab's mark slides from the last one to it (a transform only: it is one pixel wide, stretched). */}
          {mark && <span aria-hidden="true" data-testid="sls-tab-mark" className={cn(lastMark.current.slide && 'pg-ly-slide', 'pointer-events-none absolute left-0 top-0 z-[1] h-[2px] w-px origin-left bg-primary')} style={{ transform: `translateX(${mark.left}px) scaleX(${mark.width})` }} />}
          {chips.map(({ tab, leaving }) => (
            // A changed count of new logs rolls in, as a changed number does.
            <TabChip key={tab.id} tab={tab} on={tab.id === active?.id} fresh={fresh[tab.id] ?? 0} renaming={renaming === tab.id} onShow={() => show(tab.id)} onClose={() => close(tab.id)}
              motion={tabMotion.row(tab.id)} flash={tabMotion.dot(tab.id) && 'pg-tick'} slides={mark !== null} leaving={leaving} from={tab.project !== project ? tab.project : undefined} away={away(tab)}
              onMenu={(x, y, anchor) => setMenu({ id: tab.id, x, y, anchor })}
              onRename={(name) => { setRenaming(null); if (name !== null) change((one) => patchTab(one, tab.id, { name: name.trim() || undefined })) }} />
          ))}
          <button type="button" className="flex shrink-0 items-center gap-1 px-2.5 text-[12px] text-muted-foreground hover:bg-card/40 hover:text-foreground" aria-label={o('sls.tab_new')} title={o('sls.tab_new')} onClick={() => setPalette('')} data-testid="sls-tab-new">
            <Plus className="h-3.5 w-3.5" aria-hidden="true" /><kbd className="rounded-tiny border border-[var(--pg-ly-line)] px-1 font-sans text-[10.5px]">⌘K</kbd>
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1">
        <aside className={cn('pg-ly-tree flex shrink-0 flex-col border-r border-border max-md:hidden', side)} aria-label={o('sls.stores.title')} data-testid="sls-logstores">
          <label className="relative mx-1.5 mb-1 mt-2 block">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input type="search" aria-label={o('sls.stores.find')} value={find} onChange={(event) => setFind(event.target.value)} data-testid="sls-logstores-find"
              className="h-[26px] w-full rounded-control border border-[var(--pg-ly-line,var(--color-border))] bg-card pl-7 pr-2 text-[12px] outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
          </label>
          <div className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3">
            {(shownStores === undefined || shownStores.state === 'loading') && <div data-testid="sls-logstores-loading"><Quiet>{shownStores?.retrying ? o('common.retrying') : o('sls.stores.reading', { project })}</Quiet></div>}
            {shownStores?.state === 'error' && <div className={cn('p-1', storesProblemArrive)}><ProblemNote error={shownStores.error} onRetry={() => loadStores(project)} testId="sls-logstores-problem" /></div>}
            {tree && (
              <>
                <PlaceTree sites={sites} find={find} openEnvs={openEnvs} onFlip={(id) => setOpenEnvs((now) => flip(now, id))} favourites={favourites}
                  active={active} onOpen={openListed} />
                <SectionHead>{o('sls.tree.project')}</SectionHead>
              </>
            )}
            {starred.length > 0 && (
              <div role="group" aria-label={o('sls.stores.favourites')} className={favouritesArrive || undefined}>
                <GroupHead className="pt-1.5 text-[11px]">{o('sls.stores.favourites')}</GroupHead>
                <ul data-testid="sls-logstores-favourites">{starred.map((name) => row(name, 'fav'))}</ul>
              </div>
            )}
            {shownStores?.state === 'ok' && (
              <div role="group" aria-label={o('sls.stores.all')}>
                <GroupHead className="pt-1.5 text-[11px]">{o('sls.stores.all')}<span data-testid="sls-logstores-count">· {storeNames.length}</span></GroupHead>
                {storeNames.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground" data-testid="sls-logstores-empty">{o('sls.stores.empty')}</p>
                  : matching.length === 0 && <p className="px-2 text-xs text-muted-foreground">{o('sls.stores.none')}</p>}
                <ul>{matching.map((name) => row(name, 'all'))}</ul>
              </div>
            )}
          </div>
        </aside>
        {tabs.length === 0 && (
          <main className="flex min-h-0 flex-1 overflow-y-auto px-6"><div className={cn('m-auto w-full', noTabsArrive)}><EmptyScene title={o('sls.pick_title')} lead={shownStores?.state === 'ok' ? tn('ops.sls.pick', storeNames.length, { project }) : o('sls.pick_reading', { project, n: storeNames.length })} testId="sls-pick" pose="explorer"
            steps={[{ title: o('sls.pick_step1'), text: o('sls.pick_step1_text') }, { title: o('sls.pick_step2'), text: o('sls.pick_step2_text') }, { title: o('sls.pick_step3'), text: o('sls.pick_step3_text') }]}
            aside={
              <div className="flex max-h-[440px] flex-col overflow-hidden rounded-card border border-border bg-card" data-testid="sls-pick-list">
                <label className="relative block border-b border-[var(--pg-ly-line-soft)] p-2">
                  <Search aria-hidden="true" className="pointer-events-none absolute left-4 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                  <input type="search" aria-label={o('sls.stores.find')} value={pickFind} onChange={(event) => setPickFind(event.target.value)} data-testid="sls-pick-find"
                    className="h-8 w-full rounded-control border border-[var(--pg-ly-line,var(--color-border))] bg-card pl-7 pr-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30" />
                </label>
                <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
                  <p className="truncate px-2.5 pb-0.5 pt-1 text-[11.5px] font-medium text-muted-foreground">{o('sls.pick_list', { project })}</p>
                  {shownStores?.state === 'error' ? <ProblemNote error={shownStores.error} onRetry={() => loadStores(project)} />
                    : shownStores?.state !== 'ok' ? <Quiet>{shownStores?.retrying ? o('common.retrying') : o('sls.stores.reading', { project })}</Quiet>
                      : storeNames.length === 0 ? <Quiet>{o('sls.stores.empty')}</Quiet>
                        : pickMatching.length === 0 ? <Quiet>{o('sls.stores.none')}</Quiet>
                          : <ul>{pickMatching.map((name) => (
                            <li key={name}><button type="button" onClick={() => open(project, name)} title={name} data-testid="sls-pick-logstore"
                              className="flex min-h-8 w-full items-center gap-2 rounded-control px-2.5 py-1.5 text-left text-[13px] hover:bg-[var(--pg-ly-well)]">
                              <span className="min-w-0 flex-1 truncate">{name}</span><span className="shrink-0 text-[11.5px] text-muted-foreground">{o('sls.pick_open')}</span>
                            </button></li>))}</ul>}
                </div>
                <button type="button" className="border-t border-[var(--pg-ly-line-soft)] px-3 py-2.5 text-[13px] font-semibold text-primary hover:bg-[var(--pg-ly-well)]" data-testid="sls-pick-switch"
                  onClick={() => setAsk((now) => ({ step: null, n: now.n + 1 }))}>{o('sls.pick_switch')}</button>
              </div>} /></div></main>
        )}
        {active && away(active) && (
          <main className="flex min-h-0 flex-1 overflow-y-auto"><div className="m-auto"><EmptyScene title={o('sls.away.title', { region: away(active)! })} lead={o('sls.away.lead', { project: active.project, logstore: active.logstore, region: away(active)!, now: props.settings.region ?? where })} testId="sls-tab-away" mascot={false}>
            <button type="button" className="rounded-control bg-primary px-3 py-1.5 text-[13px] font-semibold text-primary-foreground" data-testid="sls-tab-away-back"
              onClick={() => { if (active.endpoint) switchRegion({ endpoint: active.endpoint, region: active.region ?? null }) }}>{o('sls.away.back', { region: away(active)! })}</button>
          </EmptyScene></div></main>
        )}
        {here.tabs.filter((tab) => !away(tab) && (seen.has(tab.id) || tab.id === active?.id)).map((tab) => (
          // A tab kept out of sight is a page out of sight: it marks nothing to move (motion.ts), and stops its timers.
          <PaneShown.Provider key={tab.id} value={paneShown && tab.id === active?.id}>
            {/* A link to one log starts the view again (its search, the log placed in it), on screen or not. A new tab
                with a log (B's 只看同一次请求的日志) is a 分页 of its own, named so, the log placed in it. */}
            <SlsView key={tab.logAt ?? ''} tab={tab} region={regionOf(tab.project)} active={tab.id === active?.id} grafanaLink={link} onRemember={remember} arrive={viewsDrawn.current}
              onNewTab={(query: string, time: SlsTime, log?: string) => open(tab.project, tab.logstore, { query, time, ...(log ? { log, mark: tab.mark, logAt: newId('l'), name: o('sls.target.related_tab') } : {}) }, true)} onOpenSaved={openSaved} />
          </PaneShown.Provider>
        ))}
      </div>
      {paletteQuery !== null && (
        // The kit's finder in a frame of the window's size (so it stays in place) that fades in, and out when it closes:
        // a fade only, since a frame that moved would carry the finder's own fixed scrim and dialog with it.
        <div ref={paletteBox} className={cn('pg-pop-in fixed inset-0 z-50', paletteLeave.leaving && 'pg-sls-fade-out')} inert={paletteLeave.leaving}>
          <QuickFind label={o('sls.palette.title')} inputLabel={o('sls.palette.input')} query={paletteQuery} onQuery={setPalette} testIdPrefix="sls-palette" popup onClose={() => setPalette(null)}
            entries={[
              ...missingRow,
              ...envHits.map((it) => ({ key: `env:${it.place}/${it.project}/${it.logstore}`, badge: <KindBadge>{it.place}</KindBadge>, subtitle: it.project, title: it.logstore, detail: it.region ?? regionOf(it.project) ?? '' })),
              ...projectHits.map((p) => ({ key: `project:${p.name}`, badge: <KindBadge>{o('sls.palette.project')}</KindBadge>, subtitle: p.region, title: p.name, detail: o(p.name === project ? 'sls.palette.project_now' : 'sls.palette.project_switch') })),
              ...results.map((one) => ({ key: `${one.project}/${one.logstore}`, badge: <KindBadge>{one.fav ? o('sls.palette.star') : o('sls.palette.store')}</KindBadge>, subtitle: one.project, title: one.logstore, detail: one.region })),
              ...(reading > 0 ? [{ key: '…', badge: <KindBadge>…</KindBadge>, subtitle: '', title: tn('ops.sls.palette.loading', reading) }] : []),
            ]}
            onPick={(index) => { if (missing && index === 0) { setPalette(null); window.location.hash = settingsRouteHash({ section: 'sites', ...(missing.site ? { site: missing.site } : {}) }); return } index -= missingRow.length; const mine = envHits[index]; if (mine) { openListed(mine, mine); setPalette(null); return } index -= envHits.length; const hit = projectHits[index]; if (hit) { browse(hit.name); setPalette(null); if (narrow()) askStores(hit.name); return } const one = results[index - projectHits.length]; if (one) { open(one.project, one.logstore); setPalette(null) } }} />
        </div>
      )}
      {shownMenu && menuTab && (
        <PointMenu x={shownMenu.x} y={shownMenu.y} anchor={shownMenu.anchor} leaving={menu === null} label={o('sls.tab.menu', { name: tabName(menuTab) })} onClose={() => setMenu(null)} testId="sls-tab-menu">
          <MenuItem onPick={pick(() => setRenaming(menuTab.id))} testId="sls-tab-menu-rename">{o('sls.tab.rename')}</MenuItem>
          <MenuItem onPick={pick(() => change((one) => duplicateTab(one, menuTab.id, newId('t'))))} testId="sls-tab-menu-duplicate">{o('sls.tab.duplicate')}</MenuItem>
          <MenuItem onPick={pick(() => change((one) => patchTab(one, menuTab.id, { pinned: !menuTab.pinned })))} testId="sls-tab-menu-pin">{menuTab.pinned ? o('sls.tab.unpin') : o('sls.tab.pin')}</MenuItem>
          <MenuItem checked={Boolean(menuTab.notify)} onPick={pick(() => change((one) => patchTab(one, menuTab.id, { notify: !menuTab.notify })))} testId="sls-tab-menu-notify">{o('sls.tab.notify')}</MenuItem>
          <div className="my-1 border-t border-[var(--pg-ly-line-soft)]" />
          <MenuItem onPick={pick(() => change((one) => closeOthers(one, menuTab.id)))} testId="sls-tab-menu-close-others">{o('sls.tab.close_others')}</MenuItem>
          {!menuTab.pinned && <MenuItem danger onPick={pick(() => close(menuTab.id))} testId="sls-tab-menu-close">{o('sls.tab.close')}</MenuItem>}
        </PointMenu>
      )}
    </div>
  )
}

/** One line of the side list (V1, approved 2026-11-28): the logstore's name in the tree's own type, ★ at the right. */
const STORE_ROW = 'relative flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-control px-1.5 text-left text-[12.5px] transition-colors'
const STORE_ON = 'bg-[var(--pg-ly-tree-on)] font-semibold text-foreground before:absolute before:inset-y-1 before:left-0 before:w-[2px] before:rounded-round before:bg-primary'
const STORE_OFF = 'text-foreground/85 hover:bg-[var(--pg-ly-tree-hover)]'

const flip = (now: ReadonlySet<string>, id: string): ReadonlySet<string> => { const next = new Set(now); if (!next.delete(id)) next.add(id); return next }

/** A part of the side list (站点与环境, 这个 project): a quiet word on a hairline. */
function SectionHead(props: { children: ReactNode }): ReactElement {
  return <h3 className="mx-2 mb-1 mt-3 flex items-center gap-2 text-[11px] font-semibold text-foreground/70 first:mt-1.5"><span className="shrink-0">{props.children}</span><span aria-hidden="true" className="h-px flex-1 bg-[var(--pg-ly-line)]" /></h3>
}

/** 站点与环境: sites (folding), their environments (folding; one with no SLS 日志 greyed, 去设置 on hover; 全部打开 on
 *  hover), each environment's logstores. The find box narrows it: an environment whose site · name matches keeps all of
 *  its logstores, any other only those whose name matches; what is left is shown unfolded. */
function PlaceTree(props: { sites: readonly Site[]; find: string; openEnvs: ReadonlySet<string>; onFlip(id: string): void; favourites: ReadonlySet<string>; active: { project: string; logstore: string } | null | undefined; onOpen(it: SiteSlsLogstore, place: { site: string; env: string }): void }): ReactElement {
  const envLists = useEnvironmentLists()
  const [foldedSites, setFoldedSites] = useState<ReadonlySet<string>>(() => new Set())
  const find = props.find.trim()
  // The environment's own colour, as the Client keeps it (none kept: a grey dot).
  const colourOf = (site: string, env: string): string | undefined => {
    const listed = listedEnvironments(envLists, site).find((one) => sameKey(one.code, env))
    const kept = listed ? storedEnvironments(envLists, listed)[0]?.color : undefined
    return kept ? ENV_COLORS[kept] : undefined
  }
  const tree = props.sites.map((site) => ({
    site: site.key,
    envs: site.environments.map((one) => {
      const list = one.slsLogstores ?? []
      const named = find !== '' && fuzzyFilter([`${site.key} ${one.env}`], find, (it) => it).length > 0
      return { env: one.env, id: placeId(site.key, one.env), list, named, hits: named ? list : fuzzyFilter(list, find, (it) => it.logstore) }
    }).filter((one) => find === '' || one.named || one.hits.length > 0),
  })).filter((group) => find === '' || group.envs.length > 0)
  return (
    <section aria-label={o('sls.tree.title')} data-testid="sls-env-tree">
      <SectionHead>{o('sls.tree.title')}</SectionHead>
      {tree.map(({ site, envs }) => {
        const siteOpen = find !== '' || !foldedSites.has(site)
        return (
          <div key={site} role="group" aria-label={site}>
            <button type="button" aria-expanded={siteOpen} onClick={() => setFoldedSites((now) => flip(now, site))} data-testid={`sls-tree-site-${site}`}
              className="flex h-7 w-full items-center gap-1.5 rounded-control pl-1 pr-1.5 text-left text-[12.5px] font-semibold hover:bg-[var(--pg-ly-tree-hover)]">
              <ChevronDown aria-hidden="true" className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', !siteOpen && '-rotate-90')} />
              <Monogram name={site} size="xs" />
              <span className="truncate">{site}</span>
            </button>
            {siteOpen && (
              // The line down the left ties the environments to their site, as in Settings.
              <div className="pg-ly-open mb-1 ml-[10px] border-l border-[var(--pg-ly-line)] pl-1">
                {envs.map((one) => {
                  const empty = one.list.length === 0
                  const unfolded = !empty && (find !== '' || props.openEnvs.has(one.id))
                  const colour = colourOf(site, one.env)
                  const place = `${site} · ${one.env}`
                  const dot = <span aria-hidden="true" className={cn('h-2 w-2 shrink-0 rounded-round', !colour && 'bg-muted-foreground/50', empty && 'opacity-40')} style={colour ? { background: colour } : undefined} />
                  return (
                    <div key={one.id} data-testid={`sls-tree-env-${one.id}`}>
                      <div className="group relative flex items-center">
                        {empty ? (
                          <span className="flex h-7 min-w-0 flex-1 items-center gap-1.5 px-1.5 text-[12.5px] text-muted-foreground/70" title={o('sls.tree.none', { place })} data-testid="sls-tree-env-empty">
                            <span aria-hidden="true" className="w-3 shrink-0" />{dot}<span className="truncate">{one.env}</span>
                          </span>
                        ) : (
                          <button type="button" aria-expanded={unfolded} onClick={() => props.onFlip(one.id)} data-testid="sls-tree-env" title={tn('ops.sls.tree.count', one.list.length)}
                            className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-control px-1.5 text-left text-[12.5px] hover:bg-[var(--pg-ly-tree-hover)]">
                            <ChevronDown aria-hidden="true" className={cn('h-3 w-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', !unfolded && '-rotate-90')} />
                            {dot}
                            <span className={cn('min-w-0 flex-1 truncate', unfolded && 'font-semibold')}>{one.env}</span>
                            <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground transition-opacity group-focus-within:opacity-0 group-hover:opacity-0">{one.list.length}</span>
                          </button>
                        )}
                        {/* On hover only: small, so the tree stays a list to read. */}
                        {empty
                          ? <a href={settingsRouteHash({ section: 'sites', site, env: one.env })} aria-label={o('sls.tree.setup_label', { place })} data-testid="sls-tree-env-setup"
                              className="absolute right-1 top-1/2 -translate-y-1/2 rounded-tiny px-1 text-[11px] font-medium text-primary no-underline opacity-0 transition-opacity hover:underline focus-visible:opacity-100 group-hover:opacity-100">{o('sls.tree.setup')}</a>
                          : one.list.length > 1 && <button type="button" onClick={() => { for (const it of one.list) props.onOpen(it, { site, env: one.env }) }} data-testid="sls-env-open-all" aria-label={o('sls.tree.open_all_label', { place, n: one.list.length })}
                              className="absolute right-1 top-1/2 -translate-y-1/2 rounded-tiny px-1 text-[11px] font-medium text-primary opacity-0 transition-opacity hover:bg-[var(--pg-ly-tree-on)] focus-visible:opacity-100 group-hover:opacity-100">{o('sls.tree.open_all')}</button>}
                      </div>
                      {unfolded && (
                        <ul className="pg-ly-open mb-1 ml-[11px] border-l border-[var(--pg-ly-line)] pl-1">{one.hits.map((it) => {
                          const on = props.active?.project === it.project && props.active?.logstore === it.logstore
                          const fav = props.favourites.has(`${it.project}/${it.logstore}`)
                          return (
                            <li key={`${it.project}/${it.logstore}`}>
                              {/* The project in the tooltip and to a screen reader only (V1). */}
                              <button type="button" onClick={() => props.onOpen(it, { site, env: one.env })} aria-current={on ? 'true' : undefined} title={`${it.project} / ${it.logstore}`} aria-label={`${it.logstore} · ${it.project}`} data-testid="sls-env-logstore"
                                className={cn(STORE_ROW, 'w-full', on ? STORE_ON : STORE_OFF)}>
                                <span className="min-w-0 flex-1 truncate">{it.logstore}</span>
                                {fav && <Star className="h-3 w-3 shrink-0 fill-current text-[var(--pg-ly-gold)]" aria-hidden="true" data-testid="sls-env-logstore-star" />}
                              </button>
                            </li>
                          )
                        })}</ul>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )
      })}
    </section>
  )
}
