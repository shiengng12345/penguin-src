// Argo CD for one site × environment: apps problem-first (normal rows stay quiet), the chosen app's state (the bar's two
// pills; no sentence: owner 2026-12-07), its problem resources, the diff against Git, the deployment history and pod
// logs. Sync (prune off) asks first. No rollback or delete here (owner 2026-11-30): an AI's argocd_rollback still asks
// the owner in its own popup.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'

import { Search } from 'lucide-react'
import { TriageButton, TriageCard, useTriage } from '../agentTasks/Triage'

import { ConfirmDialog, EmptyScene, FilterSelect, PRIMARY_BUTTON, ROW_BUTTON, SlideMark, StatusPill, Tag, TEXT_BUTTON, notify, usePinned, useThumb } from '../components/page'
import { cn } from '../features/workbench/cn'
import { JsonView } from './JsonView'
import {
  argoApp, argoApps, argoDiff, argoSync, errorText, onArgoChanged,
  type ArgoApp, type ArgoAppDetail, type ArgoDiff, type ArgoHistory, type ArgoPod, type Place,
} from './opsApi'
import { ArgoMap } from './ArgoMap'
import { ArgoPodLogs } from './ArgoPodLogs'
import { ArgoStateIcon, HEALTH_STATES, SYNC_STATES } from './ArgoStateIcon'
import { allowed, guarded, useCaps } from './capabilities'
import { useEntrance, useLeave, useListMotion, useSettle } from './motion'
import { cached, keep } from './opsCache'
import { o, type OpsKey } from './ops.strings'
import { WORKLOAD_KINDS } from './originApi'
import { usePaneShown, useStaleSignal } from './paneState'
import { WorkloadLine } from './WorkloadLine'
import { ago, ArrivingProblem, GroupLabel, Leaving, ListColumn, ListRow, OpenInBrowser, Quiet, RefreshButton, Skeleton, SlowRead, Tick, useNow, useSlowRead } from './parts'
import { diffMarks, parseSecret } from './vaultJson'
import './argo.css'

type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T; at: number } | { state: 'error'; error: unknown }


function statusWord(app: ArgoApp): string {
  if (app.verdict.level === 'ok') return ''
  if (app.operation === 'Running') return o('argo.syncing')
  if (app.operation === 'Failed' || app.operation === 'Error') return o('argo.sync_failed')
  if (app.health === 'Progressing') return o('argo.rolling_out')
  if (app.verdict.level === 'busy' && app.sync === 'OutOfSync') return o('argo.out_of_sync')
  return o(`argo.state_${app.health === 'Healthy' ? app.sync : app.health}` as OpsKey)
}

/** Argo CD's last operation in the page's words (上次同步). A phase not listed shows only its time. */
const OP_WORD: Partial<Record<string, OpsKey>> = { Succeeded: 'argo.op_succeeded', Failed: 'argo.op_failed', Error: 'argo.op_failed', Running: 'argo.syncing', Terminating: 'argo.op_stopping' }

type Tab = 'overview' | 'map' | 'resources' | 'diff' | 'history' | 'logs'
/** After a sync started on this page the app is read again at these times, and followed no longer than FOLLOW_END (as
 *  the map follows a card). */
const FOLLOW_AT = [2_000, 6_000, 12_000, 25_000, 40_000]
const FOLLOW_END = 45_000
/** How often an app that is rolling out is read again. */
const LIVE_MS = 5_000

const FILTER_OPEN_KEY = 'penguin.argo.filter-open'

export function ArgoPane(props: { place: Place; argoUrl: string | null; onChecked?(): void; /** The list's filter to start with (a log's pod asked for its app). */ find?: string; /** A link's app, and the resource or pod in it to show. */ open?: { app?: string; kind?: string; name?: string; pod?: string; container?: string } | null }): ReactElement {
  const { place } = props
  const caps = useCaps()
  // The list this place showed last, at once; the fresh one replaces it (the header says when it was read).
  const [apps, setApps] = useState<Loaded<ArgoApp[]>>(() => {
    const last = cached<ArgoApp[]>(`argo:${place.site}/${place.env}`)
    return last ? { state: 'ok', value: last.value, at: last.at } : { state: 'loading' }
  })
  const [fresh, setFresh] = useState(false)
  useStaleSignal(apps.state === 'ok' && !fresh)
  const [find, setFind] = useState(props.find ?? '')
  const [selected, setSelected] = useState<string | null>(null)
  // An app picked here (not the first one, opened for the person): its detail fades in.
  const [picked, setPicked] = useState(false)
  const now = useNow()
  const placeKey = `${place.site}/${place.env}`
  // A list read that takes long (Argo CD is read slowly on purpose) says so under the find box.
  const [slow, track] = useSlowRead()
  // The app page's first read, when it takes long: said above its skeleton, and here too where the app sits under the
  // list (narrow), so it is in sight and not cut at the window's bottom edge.
  const [appSlow, appTrack] = useSlowRead()
  // Gives whether the list was read (the refresh button settles or shakes on it).
  const load = useCallback((): Promise<boolean> => {
    setApps((current) => (current.state === 'ok' ? current : { state: 'loading' }))
    return track(guarded(caps, 'argocd_list_apps', undefined, () => argoApps(place))).then((value) => {
      setApps({ state: 'ok', value, at: Date.now() })
      keep(`argo:${placeKey}`, value)
      setSelected((current) => current ?? value[0]?.name ?? null)
      return true
    }, (error) => { setApps({ state: 'error', error }); return false }).finally(() => { setFresh(true); props.onChecked?.() })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, caps, track])
  useEffect(() => { setSelected(props.open?.app ?? (apps.state === 'ok' ? apps.value[0]?.name ?? null : null)) }, [placeKey]) // eslint-disable-line react-hooks/exhaustive-deps
  // Read again when what can be done here changed (the platform's token): the app looked at stays chosen.
  useEffect(() => { void load() }, [load])

  const [health, setHealth] = useState<ReadonlySet<string>>(new Set())
  const [sync, setSync] = useState<ReadonlySet<string>>(new Set())
  const [filterOpen, setFilterOpen] = useState(() => { try { return localStorage.getItem(FILTER_OPEN_KEY) === '1' } catch { return false } })
  const all = apps.state === 'ok' ? apps.value : []
  // Within a group any ticked state matches; across the two groups both must.
  const shown = all.filter((app) => app.name.toLowerCase().includes(find.toLowerCase()) && (health.size === 0 || health.has(app.health)) && (sync.size === 0 || sync.has(app.sync)))
  const needs = shown.filter((app) => app.verdict.level !== 'ok')
  const fine = shown.filter((app) => app.verdict.level === 'ok')
  const ticked = health.size + sync.size
  const toggleFilter = (): void => {
    setFilterOpen((was) => { try { localStorage.setItem(FILTER_OPEN_KEY, was ? '0' : '1') } catch { /* a convenience only */ } return !was })
  }
  // Rows rise on first sight, and when the list comes back after a problem (it was not there: it is replaced, not
  // refreshed); an app new on a refresh pops in; a changed health, or sync, pulses its own mark.
  const listId = apps.state === 'error' ? `${placeKey}:problem` : placeKey // i18n-ignore: a list's id, not words
  const names = [...needs, ...fine].map((app) => app.name)
  const allNames = all.map((app) => app.name)
  const healthOf = new Map(all.map((app) => [app.name, app.health]))
  const syncOf = new Map(all.map((app) => [app.name, app.sync]))
  const motion = useListMotion(listId, names, (name) => healthOf.get(name), allNames)
  const syncMotion = useListMotion(listId, names, (name) => syncOf.get(name), allNames)
  const row = (app: ArgoApp): ReactElement => (
    <ListRow key={app.name} selected={selected === app.name} onClick={() => { setSelected(app.name); setPicked(true) }} testId="argo-app-row" title={statusWord(app) || undefined} motion={motion.row(app.name)}
      trailing={app.revision || app.sync === 'OutOfSync' ? <span className="flex items-center gap-1.5">
        {app.revision && <span className="font-mono text-[11px] text-muted-foreground" data-testid="argo-app-rev" title={o('argo.current_rev')}>{app.revision}</span>}
        {app.sync === 'OutOfSync' && <ArgoStateIcon state={app.sync} label={o(`argo.state_${app.sync}` as OpsKey)} className={syncMotion.dot(app.name)} />}
      </span> : null}>
      <span className="flex min-w-0 items-center gap-2"><ArgoStateIcon state={app.health} label={o(`argo.state_${app.health}` as OpsKey)} className={motion.dot(app.name)} /><span className="truncate">{app.name}</span></span>
    </ListRow>
  )
  // The filter opens downward and fades out when it closes (nothing in it answers meanwhile); the count of what is
  // ticked pops in and rolls.
  const filterShown = useLeave(filterOpen)
  const filterMoved = useEntrance(filterOpen)
  const tickedIn = useEntrance(ticked > 0)
  const filterPanel = filterShown.shown && apps.state === 'ok' && all.length > 0 && (
    <div inert={filterShown.leaving} className={cn('mx-3 mb-2 rounded-card border border-[var(--pg-ly-line)] bg-card px-1.5 pb-2 pt-2.5', filterShown.leaving ? 'pg-leave' : filterMoved && 'pg-ly-open')} data-testid="argo-filter">
      <FilterGroup title={o('argo.filter_health')} states={HEALTH_STATES} count={(state) => all.filter((app) => app.health === state).length} on={health} onChange={setHealth} />
      <FilterGroup title={o('argo.filter_sync')} states={SYNC_STATES} count={(state) => all.filter((app) => app.sync === state).length} on={sync} onChange={setSync} />
      {ticked > 0 && <button type="button" className={cn('px-2 py-1 text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground', tickedIn && 'pg-pop-in')} onClick={() => { setHealth(new Set()); setSync(new Set()) }} data-testid="argo-filter-clear">{o('argo.filter_clear')}</button>}
    </div>
  )
  const summary = ticked > 0 || find ? o('argo.shown', { n: shown.length, total: all.length }) : o('argo.refreshed', { when: ago(apps.state === 'ok' ? apps.at : 0, now) })
  return (
    // Narrow, the list sits over the app and the two scroll as one page: the app (its map) is not a thin strip under the list.
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col max-md:overflow-y-auto">
      <ListColumn pinFind oneLine testId="argo-list" title={o('argo.list_title', { site: place.site })}
        detail={apps.state === 'ok' ? summary : place.env}
        find={{ value: find, label: o('argo.find'), onChange: setFind }} action={<RefreshButton onClick={load} busy={apps.state === 'loading'} />}
        findExtra={<button type="button" aria-expanded={filterOpen} onClick={toggleFilter} data-testid="argo-filter-button"
          className={cn('inline-flex h-8 shrink-0 items-center gap-1.5 rounded-control border bg-card px-2.5 text-[12.5px]', filterOpen ? 'border-foreground' : 'border-[var(--pg-ly-line,var(--color-border))]')}>
          {o('argo.filter')}{ticked > 0 && <span className={cn('rounded-round bg-foreground px-1.5 text-[11px] text-background', tickedIn && 'pg-item-new')}><Tick value={ticked} /></span>}
        </button>}
        under={<><SlowRead seconds={slow} className="mx-3 mb-2" />{slow === null && <SlowRead seconds={appSlow} className="mx-3 mb-2 md:hidden" />}{filterPanel}</>}>
        {apps.state === 'error' ? <div className="px-3 pt-2"><ArrivingProblem error={apps.error} place={place} onRetry={load} /></div>
          : apps.state === 'loading' ? <Skeleton kind="rows" />
            : apps.value.length === 0 ? <Quiet>{o('argo.no_apps')}</Quiet>
              : shown.length === 0 ? <Quiet testId="argo-no-match">{o('argo.no_match')}</Quiet>
              : <>
                {needs.length > 0 && <><GroupLabel>{o('argo.needs_attention')}</GroupLabel>{needs.map(row)}</>}
                {fine.length > 0 && <><GroupLabel>{o('argo.fine')}</GroupLabel>{fine.map(row)}</>}
              </>}
      </ListColumn>
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto px-8 py-6 max-md:min-h-full max-md:flex-none max-md:overflow-visible max-md:px-4">
        {/* The first app opens by itself once the list is read: this shows when there is none to open. */}
        {selected === null ? apps.state === 'loading' ? null : <EmptyScene testId="argo-pick" title={o('argo.pick_title')} lead={o('argo.pick', { site: place.site, env: place.env })}
            steps={[{ title: o('argo.step_find'), text: o('argo.step_find_text') }, { title: o('argo.step_look'), text: o('argo.step_look_text') }, { title: o('argo.step_act'), text: o('argo.step_act_text') }]}>
            <button type="button" className={PRIMARY_BUTTON} data-testid="argo-find-app" onClick={() => {
              const box = document.querySelector<HTMLInputElement>('[data-testid="argo-list"] input[type="search"]')
              box?.focus()
            }}><Search aria-hidden="true" />{o('argo.find_app')}</button>
          </EmptyScene>
          : <AppDetail key={`${placeKey}/${selected}`} place={place} name={selected} picked={picked} open={selected === props.open?.app ? props.open : null} argoUrl={props.argoUrl} onChanged={load} slow={appSlow} track={appTrack} />}
      </main>
    </div>
  )
}

function FilterGroup(props: { title: string; states: readonly string[]; count(state: string): number; on: ReadonlySet<string>; onChange(next: ReadonlySet<string>): void }): ReactElement {
  return (
    <div className="mb-1.5" role="group" aria-label={props.title}>
      <p className="px-2 pb-1 text-[11.5px] font-medium text-muted-foreground">{props.title}</p>
      {props.states.map((state) => {
        const n = props.count(state)
        const on = props.on.has(state)
        return (
          <button key={state} type="button" aria-pressed={on} data-testid="argo-filter-option" data-state={state}
            onClick={() => { const next = new Set(props.on); if (on) next.delete(state); else next.add(state); props.onChange(next) }}
            className={cn('grid w-full grid-cols-[16px_1fr_auto] items-center gap-2 rounded-control px-2 py-[5px] text-left text-[13px] transition-colors',
              on ? 'bg-[color-mix(in_oklab,var(--color-primary)_16%,var(--color-card))] font-semibold' : 'hover:bg-[var(--pg-ly-well)]', n === 0 && !on && 'text-muted-foreground [&>svg]:opacity-45')}>
            <ArgoStateIcon state={state} />
            <span className="min-w-0 truncate">{o(`argo.state_${state}` as OpsKey)}<span className="ml-1 text-[11.5px] font-normal text-muted-foreground">{state}</span></span>
            <span className="font-medium tabular-nums text-muted-foreground"><Tick value={n} /></span>
          </button>
        )
      })}
    </div>
  )
}

function AppDetail(props: { place: Place; name: string; argoUrl: string | null; /** Reads the list again; may give whether it was read. */ onChanged(): unknown; open?: { kind?: string; name?: string; pod?: string; container?: string } | null; /** Picked here: it fades in. */ picked?: boolean
  /** Its first read's long wait (`useSlowRead`, held by the list so it can say it too): the seconds, and what tracks it. */ slow: number | null; track<T>(read: Promise<T>): Promise<T> }): ReactElement {
  // The app as last read, at once (no secret is in it: the server side leaves Secrets' values out); read again behind it.
  const detailKey = `argo:app:${props.place.site}/${props.place.env}:${props.name}` // i18n-ignore: a cache key, not words
  const [detail, setDetail] = useState<Loaded<ArgoAppDetail>>(() => {
    const last = cached<ArgoAppDetail>(detailKey)
    return last ? { state: 'ok', value: last.value, at: last.at } : { state: 'loading' }
  })
  // The detail fades in when it arrives: picked here, or read (in place of its skeleton or a problem). One shown at once
  // from what was read last, as its page is, does not (the page itself fades in).
  const arrived = useEntrance(detail.state === 'ok', props.picked)
  // What this place gives: a tab or a button it does not give is not drawn, and its read is never asked.
  const caps = useCaps()
  const canSync = allowed(caps, 'argocd_sync')
  const tabs = (['overview', 'map', 'resources', 'diff', 'history', 'logs'] as const).filter((one) => (one !== 'diff' || allowed(caps, 'argocd_diff')) && (one !== 'logs' || allowed(caps, 'argocd_logs')))
  // A link to a pod opens its logs; to a resource, the resource list with it marked.
  const [chosen, setTab] = useState<Tab>(props.open?.pod && tabs.includes('logs') ? 'logs' : props.open?.name ? 'resources' : 'map')
  // A tab this place no longer gives (the token ran out, a feature went away) is not shown, nor its reads kept on.
  const tab: Tab = tabs.includes(chosen) ? chosen : 'map'
  // A tab's content crossfades in when a tab is changed here.
  const swapped = useEntrance(tab)
  const [asking, setAsking] = useState<null | 'sync'>(null)
  // A resource row clicked (概览, 资源): the map opens with its sheet, and closing that comes back to the tab it was on.
  const [jump, setJump] = useState<{ r: ArgoAppDetail['resources'][number]; from: Tab } | null>(null)
  const open = (from: Tab) => (r: ArgoAppDetail['resources'][number]): void => { setJump({ r, from }); setTab('map') }
  // The confirmation fades out when it closes (cancelled, or done).
  const askingOut = useLeave(asking !== null)
  const now = useNow()
  // After a sync started here: the 同步 button carries a moving light (and cannot be pressed again) while the app is
  // read again to follow it, until Argo CD has run the operation and says it is no longer running; the button then
  // settles, or shakes when the operation failed. One that went through but left the app broken is read on until the
  // app stands (Argo CD judges health a moment after it writes the operation's end), and shakes only if it is still
  // broken when the time is up. Still running when the time is up, the light only stops.
  const [following, setFollowing] = useState(false)
  const [failed, setFailed] = useState(false)
  const [cut, setCut] = useState(false)
  const followTimers = useRef<number[]>([])
  // Argo CD's last operation as the follow began: this one has ended once a read showed it running, or its finish time
  // moved on (the first read can still show the one before: Argo CD starts it a moment after it is asked).
  const followFrom = useRef<string | null>(null)
  const sawRunning = useRef(false)
  // The last read showed the operation gone through and the app still broken.
  const stillBroken = useRef(false)
  // Gives whether the app was read. `reading` counts the reads on their way: the live refresh never adds one to them.
  const reading = useRef(0)
  const load = useCallback((): Promise<boolean> => {
    reading.current += 1
    return guarded(caps, 'argocd_app', undefined, () => argoApp(props.place, props.name)).then((value) => { setDetail({ state: 'ok', value, at: Date.now() }); keep(detailKey, value); return true },
      (error) => { setDetail({ state: 'error', error }); return false }).finally(() => { reading.current -= 1 })
  }, [props.place, props.name, detailKey, caps])
  // Only a read with nothing yet to show (the skeleton) is tracked: a refresh, the live refresh, the follow and a re-read
  // over the kept app keep the page in place, and a tracked read ticks the page every second.
  const track = props.track
  useEffect(() => { const read = load(); if (detail.state === 'loading') void track(read) }, [load, track]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => followTimers.current.forEach((id) => window.clearTimeout(id)), [])
  // An Argo write done elsewhere (an AI tool, a card) for this app: read it, and the list, again.
  const changedRef = useRef(props.onChanged)
  changedRef.current = props.onChanged
  useEffect(() => {
    let off: (() => void) | null = null
    let gone = false
    void onArgoChanged((c) => {
      if (c.site !== props.place.site || c.env !== props.place.env || c.app !== props.name) return
      void load(); changedRef.current()
    }).then((stop) => { if (gone) stop(); else off = stop })
    return () => { gone = true; off?.() }
  }, [props.place.site, props.place.env, props.name, load])
  // While something rolls out (a restart, a sync, or one being stopped), read again every few seconds until it settles;
  // never while the window or this page is hidden, and never while a read is still on its way (Argo CD is read slowly,
  // PLAN D16b: ticks would only pile up behind it). A failed read keeps what the last good one said (a blip mid-rollout
  // does not stop the reads).
  const paneShown = usePaneShown()
  const wasMoving = useRef(false)
  const moving = detail.state === 'ok' ? detail.value.health === 'Progressing' || detail.value.operation === 'Running' || detail.value.operation === 'Terminating' || detail.value.resources.some((r) => r.health === 'Progressing') : wasMoving.current
  useEffect(() => {
    // Settled: the list learns it too.
    if (wasMoving.current && !moving) changedRef.current()
    wasMoving.current = moving
    if (!moving || following || !paneShown) return
    const id = window.setInterval(() => { if (!document.hidden && reading.current === 0) void load() }, LIVE_MS)
    return () => window.clearInterval(id)
  }, [moving, following, load, paneShown])
  const endFollow = (how: 'done' | 'fail' | 'cut'): void => {
    followTimers.current.forEach((id) => window.clearTimeout(id))
    followTimers.current = []
    setFailed(how === 'fail'); setCut(how === 'cut'); setFollowing(false)
    // The list learns how it ended: the app's row moves to its group, and its mark pulses.
    props.onChanged()
  }
  const follow = (): void => {
    followTimers.current.forEach((id) => window.clearTimeout(id))
    followFrom.current = detail.state === 'ok' ? detail.value.operationFinishedAt : null
    sawRunning.current = false
    stillBroken.current = false
    setFailed(false); setCut(false); setFollowing(true)
    void load()
    followTimers.current = [...FOLLOW_AT.map((ms) => window.setTimeout(() => void load(), ms)), window.setTimeout(() => endFollow(stillBroken.current ? 'fail' : 'cut'), FOLLOW_END)]
  }
  useEffect(() => {
    if (!following || detail.state !== 'ok') return
    const { operation, operationFinishedAt, verdict } = detail.value
    stillBroken.current = false
    // Being stopped (Terminating) has not ended either: Argo CD writes its end (Failed) once it has stopped.
    if (operation === 'Running' || operation === 'Terminating') { sawRunning.current = true; return }
    if (!sawRunning.current && operationFinishedAt === followFrom.current) return
    if (operation === 'Failed' || operation === 'Error') { endFollow('fail'); return }
    if (verdict.level === 'problem') { stillBroken.current = true; return }
    endFollow('done')
  }, [following, detail]) // eslint-disable-line react-hooks/exhaustive-deps
  // The follow's look, on the 同步 button; a follow cut at FOLLOW_END gets no ring (`cut`).
  const syncLook = useSettle(following, failed)
  const tabsRef = useRef<HTMLElement>(null)
  const thumb = useThumb(tabsRef, '[aria-selected="true"]', `${tab}/${detail.state}/${tabs.length}`)
  // A tab's own tools (the map's find, the log's pod and find) pin right under the bar: they stick below its height,
  // which wraps with the width, so it is measured into argo.css's variable. The tabs scroll with the page.
  const pageRef = useRef<HTMLElement>(null)
  useEffect(() => {
    const page = pageRef.current
    const bar = page?.querySelector<HTMLElement>('.pg-argo-bar')
    if (!page || !bar || typeof ResizeObserver === 'undefined') return
    const measure = (): void => page.style.setProperty('--pg-argo-bar-h', `${bar.offsetHeight}px`) // i18n-ignore: a length, not words
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(bar)
    return () => watch.disconnect()
  }, [detail.state])
  const barPin = usePinned<HTMLElement>()
  // 发布卡在哪里: an AI read-only run on this app; its card under the status bar.
  const releaseTarget = { site: props.place.site, env: props.place.env, name: props.name }
  const triage = useTriage('release', releaseTarget)
  const opFailed = detail.state === 'ok' && (detail.value.operation === 'Failed' || detail.value.operation === 'Error')
  // A failed sync's reason slides in as the word rolls to Failed, or with the page when a failed app's read arrives.
  const whyIn = useEntrance(opFailed)
  if (detail.state === 'loading') return <div><SlowRead seconds={props.slow} className="mx-6 mt-5 max-w-[560px] max-md:hidden" /><Skeleton kind="detail" /></div>
  if (detail.state === 'error') return <ArrivingProblem error={detail.error} place={props.place} onRetry={load} />
  const app = detail.value
  const bad = app.resources.filter((r) => r.health === 'Degraded' || r.health === 'Missing' || r.health === 'Progressing' || r.health === 'Unknown' || r.sync === 'OutOfSync')
  const href = props.argoUrl ? `${props.argoUrl.replace(/\/$/, '')}/applications/${encodeURIComponent(app.name)}` : null
  const lastSync = app.history[0]
  const opWord = app.operation ? OP_WORD[app.operation] : undefined
  // The word first (it rolls when it changes); the time after it in grey (it changes every minute, so it never rolls).
  // No time while Running or Terminating: Argo CD has no finishedAt yet, and the last deploy's time would pass for it.
  const syncedAgo = app.operation === 'Running' || app.operation === 'Terminating' ? '' : ago(app.operationFinishedAt ?? lastSync?.deployedAt, now)
  const drift = app.resources.filter((r) => r.sync === 'OutOfSync').length
  return (
    // A fade, not a rise: it holds the dialogs and the map's sheet, and a moving transform would be their containing block.
    <section ref={pageRef} className={cn('flex flex-col gap-4', arrived && 'pg-swap-fade')} data-testid="argo-app">
      {/* Stays at the top while the page scrolls (owner 2026-11-30): 刷新 reads this app and the list again; 同步 opens
          the confirmation and carries the follow of a sync started here. How the app stands is the two pills (no
          sentence under the bar: owner 2026-12-07); their words roll in when they change. */}
      <header ref={barPin} className="pg-argo-bar" data-testid="argo-app-bar">
        <h1 className="pg-argo-bar-name">{app.name}</h1>
        <StatusPill testId="argo-bar-health" tone={app.health === 'Healthy' ? 'ok' : app.health === 'Progressing' ? 'warn' : app.health === 'Degraded' || app.health === 'Missing' ? 'bad' : 'neutral'} live={app.health === 'Progressing'}><Tick value={o(`argo.state_${app.health}` as OpsKey)} /></StatusPill>
        <StatusPill testId="argo-bar-sync" tone={app.sync === 'Synced' ? 'ok' : app.sync === 'OutOfSync' ? 'warn' : 'neutral'}><Tick value={o(`argo.state_${app.sync}` as OpsKey)} /></StatusPill>
        <div className="pg-argo-bar-acts">
          {(app.health === 'Progressing' || app.sync === 'OutOfSync') && <TriageButton kind="release" running={triage.busy || triage.run?.status === 'running'} onClick={() => triage.start()} />}
          <OpenInBrowser href={href} />
          <RefreshButton label testId="argo-refresh" onClick={() => Promise.all([load(), props.onChanged()]).then(([read]) => read)} />
          {/* Full colour while the light runs: at a disabled button's 50 % the light hardly shows. */}
          {canSync && <button type="button" className={cn(PRIMARY_BUTTON, 'pg-argo-bar-sync', !cut && syncLook, following && 'motion-safe:disabled:opacity-100')} disabled={following} aria-busy={following || undefined}
            data-following={following || undefined} onClick={() => setAsking('sync')} data-testid="argo-sync">{o('argo.sync')}</button>}
        </div>
      </header>
      <TriageCard kind="release" target={releaseTarget} triage={triage} drafts={[]} />
      {/* One row: the tabs (underlined, as the Broker's), and three quiet facts at its right end (owner 2027-01-01). */}
      <div className="-mt-3 flex flex-wrap items-end justify-between gap-x-3.5 gap-y-2 border-b border-[var(--pg-ly-line-soft)]">
        <nav ref={tabsRef} className="relative -mb-px flex flex-wrap gap-x-5 max-[1500px]:gap-x-4" role="tablist" data-testid="argo-tabs">
          <SlideMark thumb={thumb} className="pointer-events-none absolute bottom-0 left-0 h-0.5 bg-foreground" />
          {tabs.map((one) => (
            <button key={one} type="button" role="tab" aria-selected={tab === one} onClick={() => setTab(one)} title={one === 'diff' && drift > 0 ? o('argo.diff_count', { n: drift }) : undefined}
              className={cn('border-b-2 pb-[9px] pt-2 text-[13px] transition-colors', tab === one && !thumb ? 'border-foreground' : 'border-transparent', tab === one ? 'font-semibold text-foreground' : 'font-medium text-muted-foreground hover:text-foreground')}>
              {o(`argo.tab_${one}` as OpsKey)}{one === 'diff' && drift > 0 && <span className="ml-1.5 text-[11px] text-[var(--pg-ly-warn-ink)]" aria-hidden="true" data-testid="argo-diff-count"><Tick value={drift} /></span>}</button>
          ))}
        </nav>
        <dl className="flex flex-wrap gap-x-3.5 gap-y-1 pb-[9px] text-[12.5px] [&>div]:flex [&>div]:items-baseline [&>div]:gap-[5px] [&>div]:whitespace-nowrap [&_dt]:text-muted-foreground">
          <div><dt>{o('argo.current_rev')}</dt><dd className="font-mono font-semibold">{app.revision ?? '—'}</dd></div>
          <div><dt>{o('argo.last_sync')}</dt>
            <dd className={cn('font-semibold', opFailed && 'text-destructive')} data-testid="argo-last-sync">
              {/* A space between word and time, so a copy or a screen reader does not run them together. */}
              {opWord ? <><Tick value={o(opWord)} />{syncedAgo && <>{' '}<span className="font-normal text-muted-foreground">{syncedAgo}</span></>}</> : syncedAgo || '—'}
            </dd>
          </div>
          <div><dt>{o('argo.sync_mode')}</dt><dd className="font-semibold">{app.autoSync ? o('argo.auto') : o('argo.manual')}</dd></div>
        </dl>
      </div>
      {/* Why the last sync failed: Argo CD's own words, 3 lines at most here, all of them on hover. */}
      {opFailed && app.operationMessage && <p className={cn(whyIn && 'pg-swap-in', '-mt-1.5 line-clamp-3 break-words text-[12.5px] text-muted-foreground')} title={app.operationMessage} data-testid="argo-last-sync-why">{app.operationMessage}</p>}
      {/* A tab's content crossfades in when the tab changes (a fade: the map's sheet and dialogs are inside it). */}
      <div key={tab} className={cn('flex min-w-0 flex-col', swapped && 'pg-swap-fade')} data-testid="argo-tab-body">
      {tab === 'overview' && (
        <div className="flex flex-col gap-2">
          <h3 className="text-sm font-semibold">{o('argo.problem_resources')}</h3>
          {bad.length === 0 ? <p className="text-sm text-muted-foreground">{o('argo.no_problem_resources')}</p> : <Resources rows={bad} tree={app.tree} onOpen={open('overview')} place={props.place} app={app.name} />}
          {app.conditions.length > 0 && <ul className="text-sm text-warning">{app.conditions.map((c) => <li key={c}>{c}</li>)}</ul>}
          <h3 className="mt-3 text-sm font-semibold">{o('argo.recent_changes')}</h3>
          <HistoryList rows={app.history.slice(0, 3)} now={now} />
        </div>
      )}
      {tab === 'map' && <ArgoMap app={app} place={props.place} jump={jump?.r} onJumpBack={() => { if (jump) setTab(jump.from); setJump(null) }} onResources={() => setTab('resources')} onChanged={() => { props.onChanged(); return load() }} onSyncApp={() => setAsking('sync')} />}
      {tab === 'resources' && <Resources rows={app.resources} tree={app.tree} onOpen={open('resources')} place={props.place} app={app.name} focus={props.open?.name ? { kind: props.open.kind, name: props.open.name } : undefined} />}
      {tab === 'diff' && <DiffTab place={props.place} name={app.name} />}
      {tab === 'history' && <HistoryList rows={app.history} now={now} />}
      {tab === 'logs' && <LogsTab place={props.place} name={app.name} pods={app.pods} pod={props.open?.pod} container={props.open?.container} />}
      </div>
      {askingOut.shown && <Leaving leaving={asking === null}>
        <SyncDialog app={app} place={props.place} onClose={() => setAsking(null)} onDone={() => { setAsking(null); follow(); props.onChanged() }} />
      </Leaving>}
    </section>
  )
}

/** The kinds stand in one column, wide enough for HorizontalPodAutoscaler; the reason under a name starts below the name. */
const KIND_COLUMN = 'w-[148px] max-md:w-[104px]'

const resourceKey = (r: ArgoAppDetail['resources'][number]): string => `${r.kind}/${r.namespace}/${r.name}`

function Resources(props: { rows: ArgoAppDetail['resources']; tree: ArgoAppDetail['tree']; onOpen(r: ArgoAppDetail['resources'][number]): void; place: Place; app: string; focus?: { kind?: string; name: string } }): ReactElement {
  // One Argo CD has a live object for opens its sheet: summary, live manifest, events.
  const live = (r: ArgoAppDetail['resources'][number]): boolean => props.tree.some((n) => n.kind === r.kind && n.name === r.name && n.namespace === r.namespace && n.group === r.group)
  // A workload Argo CD shows Missing unfolds how it stands (deleted, and when it was last seen): owner 2026-11-29 #7.
  const [unfolded, setUnfolded] = useState<string | null>(null)
  const focused = (r: ArgoAppDetail['resources'][number]): boolean => props.focus !== undefined && r.name === props.focus.name && (!props.focus.kind || r.kind === props.focus.kind)
  // Rows rise in when the list shows, one new on a re-read pops in, and a state that changed rolls its words in.
  const motion = useListMotion('argo-resources', props.rows.map(resourceKey))
  return (
    <ul className="divide-y divide-[var(--pg-ly-line-soft)] border-b border-[var(--pg-ly-line-soft)] text-sm" data-testid="argo-resources">
      {props.rows.map((r) => {
        const enter = motion.row(resourceKey(r))
        // The name, and under it Kubernetes' own reason (it was squeezed into the pill): one line, all of it on hover.
        // Both sit in the name's button, so a narrow window's 44 px tap height holds the two lines instead of parting them.
        const named = <>
          <span className="block truncate underline-offset-2 group-hover/name:underline"><span className={cn(KIND_COLUMN, 'mr-2 inline-block truncate align-bottom text-xs leading-5 text-muted-foreground')} title={r.kind}>{r.kind}</span>{r.name}</span>
          {r.message && r.health !== 'Healthy' && <span className="block truncate pl-[156px] text-xs text-muted-foreground max-md:pl-[112px]" title={r.message} data-testid="argo-resource-why">{r.message}</span>}
        </>
        return (
          <li key={resourceKey(r)} style={enter.style} className={cn(enter.className, 'grid min-h-9 grid-cols-[1fr_auto_88px] items-center gap-3 py-1.5', focused(r) && '-mx-2 bg-[var(--pg-ly-well)] px-2 ring-2 ring-inset ring-primary')} data-focused={focused(r) ? 'true' : undefined}>
            <div className="min-w-0">
              {r.health === 'Missing' && WORKLOAD_KINDS.includes(r.kind)
                ? <button type="button" aria-expanded={unfolded === resourceKey(r)} onClick={() => setUnfolded(unfolded === resourceKey(r) ? null : resourceKey(r))} data-testid="argo-resource-missing"
                  className="group/name block w-full text-left">{named}</button>
                : live(r) ? <button type="button" onClick={() => props.onOpen(r)} data-testid="argo-resource-open" className="group/name block w-full text-left">{named}</button>
                  : named}
            </div>
            {/* Only what is wrong stands out: a healthy or synced one is plain words, one Argo CD does not judge has no mark. */}
            <StatusPill className={r.health === 'Healthy' ? 'bg-transparent px-0 font-normal' : r.health ? undefined : 'invisible'} tone={r.health === 'Degraded' || r.health === 'Missing' ? 'bad' : r.health === 'Progressing' ? 'warn' : r.health === 'Healthy' ? 'ok' : 'neutral'} dot><Tick value={r.health ? o(`argo.state_${r.health}` as OpsKey) : '—'} /></StatusPill>
            <Tag tone={r.sync === 'OutOfSync' ? 'warn' : 'neutral'} className={cn('justify-self-end', r.sync !== 'OutOfSync' && 'bg-transparent px-0 font-normal')}><Tick value={r.sync ? o(`argo.state_${r.sync}` as OpsKey) : '—'} /></Tag>
            {unfolded === resourceKey(r) && <div className="col-span-3 pt-1"><WorkloadLine place={props.place} app={props.app} node={r} /></div>}
          </li>
        )
      })}
    </ul>
  )
}

function HistoryList(props: { rows: ArgoHistory[]; now: number }): ReactElement {
  // Entries rise in when the list shows; one new on a re-read (a sync or rollback just made) pops in.
  const motion = useListMotion('argo-history', props.rows.map((h) => String(h.id)))
  if (props.rows.length === 0) return <p className="text-sm text-muted-foreground">{o('argo.no_history')}</p>
  return (
    <ul className="divide-y divide-[var(--pg-ly-line-soft)] border-b border-[var(--pg-ly-line-soft)] text-sm" data-testid="argo-history">
      {props.rows.map((h) => {
        const enter = motion.row(String(h.id))
        return (
          <li key={h.id} style={enter.style} className={cn(enter.className, 'flex min-h-9 items-center gap-4 py-1.5')}>
            <span className="font-mono">{h.revision.slice(0, 7)}</span>
            <span className="min-w-0 flex-1 truncate text-muted-foreground">{h.path || h.repo}</span>
            <span className="text-xs text-muted-foreground">#{h.id}，{ago(h.deployedAt, props.now)}</span>
          </li>
        )
      })}
    </ul>
  )
}

function DiffTab(props: { place: Place; name: string }): ReactElement {
  const [diffs, setDiffs] = useState<Loaded<ArgoDiff[]>>({ state: 'loading' })
  // A read that waits long behind the shared pace (PLAN D16b) says so above the skeleton.
  const [slow, track] = useSlowRead()
  // Gives whether the diff was read.
  const load = useCallback((): Promise<boolean> => track(argoDiff(props.place, props.name)).then((value) => { setDiffs({ state: 'ok', value, at: Date.now() }); return true },
    (error) => { setDiffs({ state: 'error', error }); return false }), [props.place, props.name, track])
  useEffect(() => { void load() }, [load])
  // What was read swaps in for the wait.
  const arrived = useEntrance(diffs.state)
  if (diffs.state === 'loading') return <div><SlowRead seconds={slow} className="mx-6 mt-5 max-w-[560px]" /><Skeleton kind="detail" /></div>
  if (diffs.state === 'error') return <ArrivingProblem error={diffs.error} place={props.place} onRetry={load} />
  if (diffs.value.length === 0) return <p className={cn('text-sm text-muted-foreground', arrived && 'pg-swap-in')} data-testid="argo-no-diff">{o('argo.no_diff')}</p>
  return <div className={cn('flex flex-col gap-5', arrived && 'pg-swap-in')} data-testid="argo-diff">{diffs.value.map((d) => <OneDiff key={`${d.kind}/${d.namespace}/${d.name}`} diff={d} />)}</div>
}

function OneDiff(props: { diff: ArgoDiff }): ReactElement {
  const live = props.diff.live ?? '{}'
  const target = props.diff.target ?? '{}'
  const marks = useMemo(() => {
    const l = parseSecret(live)
    const t = parseSecret(target)
    return l.ok && t.ok ? diffMarks(l.data, t.data) : { left: new Map(), right: new Map() }
  }, [live, target])
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-sm"><span className="text-muted-foreground">{props.diff.kind}</span> <strong>{props.diff.name}</strong></h3>
      <div className="grid grid-cols-2 gap-3 max-lg:grid-cols-1">
        <div><p className="mb-1 text-xs text-muted-foreground">{props.diff.live === null ? o('argo.not_running') : o('argo.live')}</p><JsonView text={live} label={o('argo.live')} marks={marks.left} /></div>
        <div><p className="mb-1 text-xs text-muted-foreground">{props.diff.target === null ? o('argo.not_in_git') : o('argo.target')}</p><JsonView text={target} label={o('argo.target')} marks={marks.right} /></div>
      </div>
      {props.diff.unexplained && <Unexplained diff={props.diff} />}
    </div>
  )
}

/** Live and target read the same: say so, show what Argo CD compares by, and the whole states on request. */
function Unexplained(props: { diff: ArgoDiff }): ReactElement {
  const [raw, setRaw] = useState(false)
  const c = props.diff.compare
  const list = (v: unknown[] | undefined): string => (v && v.length > 0 ? v.map((x) => JSON.stringify(x)).join('; ') : '—')
  return (
    <div className="rounded-card border border-[var(--pg-ly-warn-ink)]/30 bg-[var(--pg-ly-warn-soft)] px-3 py-2 text-sm" data-testid="argo-diff-unexplained">
      <p className="font-medium">{o('argo.diff_unexplained')}</p>
      {c && <dl className="mt-1 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
        <dt className="text-muted-foreground">{o('argo.diff_options')}</dt><dd className="break-all font-mono">{c.compareOptions || '—'}</dd>
        <dt className="text-muted-foreground">{o('argo.diff_ignore')}</dt><dd className="break-all font-mono">{list(c.ignoreDifferences)}</dd>
        <dt className="text-muted-foreground">{o('argo.diff_sync_options')}</dt><dd className="break-all font-mono">{list(c.syncOptions)}</dd>
        <dt className="text-muted-foreground">{o('argo.diff_message')}</dt><dd className="break-all">{c.message || '—'}</dd>
      </dl>}
      <button type="button" className={cn(ROW_BUTTON, 'mt-2')} onClick={() => setRaw(!raw)} aria-expanded={raw} data-testid="argo-diff-raw">{o('argo.diff_raw')}</button>
      {raw && <div className="mt-2 grid grid-cols-2 gap-3 max-lg:grid-cols-1">
        <JsonView text={props.diff.rawLive ?? '{}'} label={o('argo.live')} />
        <JsonView text={props.diff.rawTarget ?? '{}'} label={o('argo.target')} />
      </div>}
    </div>
  )
}

function LogsTab(props: { place: Place; name: string; pods: ArgoPod[]; pod?: string; container?: string }): ReactElement {
  const [pod, setPod] = useState<ArgoPod | null>(props.pods.find((one) => one.name === props.pod) ?? props.pods[0] ?? null)
  if (!pod) return <p className="text-sm text-muted-foreground">{o('argo.no_pods')}</p>
  return (
    <div className="flex flex-col gap-2.5" data-testid="argo-logs">
      <ArgoPodLogs key={pod.name} place={props.place} app={props.name} pod={pod} container={pod.name === props.pod ? props.container : undefined}
        podPicker={<FilterSelect label={o('argo.pod')} value={pod.name} className="h-8 w-96 max-w-full" onChange={(name) => setPod(props.pods.find((one) => one.name === name) ?? null)}
          options={props.pods.map((one) => ({ value: one.name, label: `${one.name}${one.health && one.health !== 'Healthy' ? `（${one.health}）` : ''}` }))} />} />
    </div>
  )
}

/** A dialog's one write. `look` is its button's: a moving light while it runs, a shake when it failed. */
function useRun(onDone: () => void): { busy: boolean; look: string; run(action: () => Promise<unknown>, done: string): void } {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const look = useSettle(busy, failed)
  return {
    busy,
    look,
    run: (action, done) => {
      setBusy(true); setFailed(false)
      action().then(() => { notify('success', done); onDone() }).catch((failure) => { setFailed(true); notify('error', errorText(failure)) }).finally(() => setBusy(false))
    },
  }
}

function SyncDialog(props: { app: ArgoAppDetail; place: Place; onClose(): void; onDone(): void }): ReactElement {
  const { busy, look, run } = useRun(props.onDone)
  return (
    <ConfirmDialog title={o('argo.ask_sync', { name: props.app.name })} onClose={props.onClose}
      footer={<><button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('common.cancel')}</button>
        <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={busy} data-testid="argo-sync-confirm" onClick={() => run(() => argoSync(props.place, props.app.name), o('argo.sync_started'))}>{o('argo.sync')}</button></>}>
      <p className="text-sm">{o('argo.ask_sync_text', { site: props.place.site, env: props.place.env, rev: props.app.targetRevision || 'HEAD' })}</p>
    </ConfirmDialog>
  )
}
