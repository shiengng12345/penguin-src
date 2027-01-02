// The app's relationship view, in the style the person picks: three columns joined by dashed right-angle wires with
// an arrow into each child (app → workloads → live versions with their pods), or one row per workload. A workload's
// versions fold under its − button. During a rollout a workload shows its new and old versions, each with how its
// pods stand. A broken path is red. Clicking a card or a pod opens it in a centred sheet (summary, events, log).
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, ChevronUp, Search } from 'lucide-react'

import { BELOW_PINS, SlideMark, useFindDrop, usePinned, useThumb } from '../components/page'
import { cn } from '../features/workbench/cn'
import { ActionIcon, ArgoActionDialog, type ArgoAction } from './ArgoActions'
import { ArgoKindSheet } from './ArgoKindSheet'
import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { allowed, restartable, useCaps } from './capabilities'
import { buildMap, keyOf, kindGroups, toneOf, type AppMap, type MapVersion, type MapWorkload, type Tone } from './argoTree'
import { motionWanted, OUTCOME_MS, STAGGER_CAP, useEntrance, useLeave, useLeaving, useListMotion, useMoves, useTicked, type RowMotion } from './motion'
import type { ArgoAppDetail, ArgoTreeNode, Place } from './opsApi'
import { tn } from '../lib/i18n'
import { o, type OpsKey } from './ops.strings'
import { usePaneShown } from './paneState'
import { dialogOpen } from './sls/slsParts'
import { ago, Leaving, SlowRead, Tick, useNow, useSlowRead } from './parts'

export type MapStyle = 'tree' | 'rows'
const STYLE_KEY = 'penguin.argo.map-style'
const APP_KEY = '#app'

function savedStyle(): MapStyle {
  try { return localStorage.getItem(STYLE_KEY) === 'rows' ? 'rows' : 'tree' } catch { return 'tree' }
}

const DOT: Record<Tone, string> = { ok: 'bg-success', busy: 'bg-sky-500', bad: 'bg-destructive' }

const BAND_ALL = { ok: 'ops.argo.map.band_ok_all', busy: 'ops.argo.map.band_busy_all', bad: 'ops.argo.map.band_bad_all' } as const

const kindLabel = (n: ArgoTreeNode): string => (n.kind === 'Deployment' ? o('argo.map.deployment') : n.kind)

/** How a set of pods stands: any broken → bad, any starting → busy, else ok. */
function podsTone(pods: ArgoTreeNode[], map: AppMap): Tone {
  if (pods.some((p) => map.trouble.has(keyOf(p)))) return 'bad'
  return pods.some((p) => toneOf(p.health) === 'busy') ? 'busy' : 'ok'
}

/** How a workload stands as a whole: broken, rolling out / starting, or healthy. */
function workloadTone(w: MapWorkload, map: AppMap): Tone {
  if (map.trouble.has(keyOf(w.node))) return 'bad'
  return w.versions.some((v) => podsTone(v.pods, map) === 'busy') || toneOf(w.node.health) === 'busy' ? 'busy' : 'ok'
}

type Show = 'all' | Tone

/** What the map marks: the find text (pods that match are outlined), the cards it found (`hits`: a lighter mark), the
 *  one it is on (`current`: the ring, scrolled to), whether the rest fade a little (`dim`: something was found), `press` (a find key or typing
 *  just now: a fold holding the current one opens), the cards an action is working on, and the ones whose action just
 *  ended (`pg-done` settled, `pg-fail` still broken). */
interface LookOf { query: string; hits: ReadonlySet<string>; /** Not faded while finding: the hits and the versions of a workload found. */ lit: ReadonlySet<string>; current: string | null; dim: boolean; press: number; working: ReadonlySet<string>; ended: ReadonlyMap<string, Ended> }
const Look = createContext<LookOf>({ query: '', hits: new Set(), lit: new Set(), current: null, dim: false, press: 0, working: new Set(), ended: new Map() })
type Ended = 'pg-done' | 'pg-fail'
/** How an action on a card ends, from how the card stands: settled, still broken, or nothing (still rolling out, or gone). */
const endOf = (tone: Tone | null): Ended | null => (tone === 'ok' ? 'pg-done' : tone === 'bad' ? 'pg-fail' : null)
/** How a pod's square moves now (popping in, a pulse, a slide): the view it is drawn in says. */
const PodIn = createContext<(key: string) => RowMotion>(() => ({ className: '' }))

/** The card of one kind of the fine resources (its ConfigMaps…). */
const groupKey = (kind: string): string => `#kind:${kind}`
/** The cards a tree shows, in the order they rise: the app, then each workload and its live versions (not a folded
 *  one's), then a card a kind of the fine resources. */
const cardKeys = (m: AppMap, folded?: ReadonlySet<string>): string[] =>
  [APP_KEY, ...m.workloads.flatMap((w) => [keyOf(w.node), ...(folded?.has(keyOf(w.node)) ? [] : w.versions.map((v) => v.key))]), ...kindGroups(m.others).map((g) => groupKey(g.kind))]
const podKeys = (m: AppMap, folded?: ReadonlySet<string>): string[] => m.workloads.flatMap((w) => (folded?.has(keyOf(w.node)) ? [] : w.versions.flatMap((v) => v.pods.map(keyOf))))

/** What the sheet shows: kept a moment after its node went away, so it fades out on it. */
interface SheetOf { key: string; node: ArgoTreeNode; owner: ArgoTreeNode | null; workload: ArgoTreeNode | null; pods: ArgoTreeNode[]; trouble: boolean; tab?: 'logs' | 'events' }

/** How the card with this key stands (a workload or one of its live versions); null when there is no such card. */
function cardTone(map: AppMap, key: string): Tone | null {
  for (const w of map.workloads) {
    if (keyOf(w.node) === key) return workloadTone(w, map)
    const v = w.versions.find((one) => one.key === key)
    if (v) return v.node && map.trouble.has(v.key) ? 'bad' : podsTone(v.pods, map)
  }
  return null
}
/** How the pod with this key stands (its square's colour). */
const podTone = (map: AppMap, key: string): Tone | undefined => { const p = map.byKey.get(key); return p && (map.trouble.has(key) ? 'bad' : toneOf(p.health)) }
/** A workload's mark in the one-row view: broken, rolling out (a version's pods starting), or as Argo CD has it. */
const rowTone = (w: MapWorkload, map: AppMap): Tone => (map.trouble.has(keyOf(w.node)) ? 'bad' : w.versions.some((v) => podsTone(v.pods, map) === 'busy') ? 'busy' : toneOf(w.node.health))
/** A pod's square in motion: popping in (on first sight, or new on a re-read in turn with the others new with it), a
 *  pulse when its state changed, and a slide when the layout moved it. */
const podMotion = (pods: { row(key: string): RowMotion; dot(key: string): string }, moves: { of(key: string): RowMotion }) => (key: string): RowMotion => {
  const enter = pods.row(key)
  const move = moves.of(key)
  return { className: cn(enter.className && 'pg-pod-in', pods.dot(key), move.className), style: { ...(enter.className === 'pg-item-new' ? enter.style : undefined), ...move.style } }
}
/** A resource's state in the find's list. */
const NOTE: Record<Tone, string> = { ok: 'text-success', busy: 'text-warning', bad: 'text-destructive' }
const matches = (name: string | undefined, query: string): boolean => query !== '' && (name ?? '').toLowerCase().includes(query)
/** How long a restarted or synced card shows it is working, while the map reads again to follow it. */
const WORKING_MS = 45_000
const FOLLOW_AT = [2_000, 6_000, 12_000, 25_000, 40_000]
const SHOWS: Show[] = ['all', 'bad', 'busy', 'ok']

const newest = (w: MapWorkload): string | null => w.versions.find((v) => v.node?.revision)?.node?.revision ?? null

/** Workloads rolling out: more than one live version still holding pods. */
const rolling = (map: AppMap): MapWorkload[] => map.workloads.filter((w) => w.versions.filter((v) => v.pods.length > 0).length > 1)

export function ArgoMap(props: { app: ArgoAppDetail; place: Place; onResources(): void; /** Reads the app again; may give whether it was read. */ onChanged(): unknown; onSyncApp(): void
  /** A row of 资源 clicked: its sheet opens at once (its kind's, for a fine resource), and closing it calls `onJumpBack`. */
  jump?: { kind: string; name: string; namespace: string; group: string } | null; onJumpBack?(): void }): ReactElement {
  const map = useMemo(() => buildMap(props.app.tree), [props.app.tree])
  const caps = useCaps()
  const [style, setStyle] = useState<MapStyle>(savedStyle)
  const [jumped] = useState(() => { const j = props.jump; return j ? [...map.byKey.values()].find((n) => n.kind === j.kind && n.name === j.name && n.namespace === j.namespace && n.group === j.group) ?? null : null })
  const fromJump = useRef(jumped !== null)
  const back = (): void => { if (fromJump.current) { fromJump.current = false; props.onJumpBack?.() } }
  // Nothing opens by itself: the sheet shows what was clicked.
  const [selected, setSelected] = useState<string | null>(jumped && !map.others.includes(jumped) ? keyOf(jumped) : null)
  // A kind of the fine resources opened from its card: the list, and the one picked (`at`) beside it.
  const [kindOpen, setKindOpen] = useState<{ kind: string; at: string | null } | null>(jumped && map.others.includes(jumped) ? { kind: jumped.kind, at: keyOf(jumped) } : null)
  const [show, setShow] = useState<Show>('all')
  const [acting, setActing] = useState<{ action: ArgoAction; node: ArgoTreeNode } | null>(null)
  const [openTab, setOpenTab] = useState<'logs' | 'events' | undefined>(undefined)
  const [find, setFind] = useState('')
  // Which match the find is on, and a count of typing and find keys: each one scrolls to it (the same one again too).
  const [at, setAt] = useState(0)
  // Which row of the find's list is lit.
  const [namedAt, setNamedAt] = useState(0)
  const [press, setPress] = useState(0)
  const findBox = useRef<HTMLInputElement>(null)
  // With one workload or none the search and the state chips are not shown, so what was picked there does not apply.
  const filtering = map.workloads.length > 1
  const query = filtering ? find.trim().toLowerCase() : ''
  const showing: Show = filtering ? show : 'all'
  // Another filter is read from the map's top.
  const tools = usePinned<HTMLDivElement>(showing)
  // A restart or sync just done: its card shows it is working, and the map is read again a few times to follow it.
  // It ends once the card was seen moving (starting, rolling) and stands healthy again, or (a sync) once Argo CD has
  // finished it and the card stands; it settles then, or shakes when the card is still broken. One still rolling out
  // when the time is up only stops.
  const [working, setWorking] = useState<ReadonlySet<string>>(new Set())
  const [ended, setEnded] = useState<ReadonlyMap<string, Ended>>(new Map())
  const onChangedRef = useRef(props.onChanged)
  onChangedRef.current = props.onChanged
  const mapRef = useRef(map)
  mapRef.current = map
  const endTimers = useRef(new Map<string, number>())
  const moved = useRef(new Set<string>())
  // A sync's card → the finish time of Argo CD's last operation when the sync was asked for.
  const syncFrom = useRef(new Map<string, string | null>())
  const followTimers = useRef<number[]>([])
  const markEnded = (key: string, how: Ended): void => {
    setEnded((now) => new Map(now).set(key, how))
    followTimers.current.push(window.setTimeout(() => setEnded((now) => { const next = new Map(now); next.delete(key); return next }), OUTCOME_MS))
  }
  const stopWorking = (key: string): void => setWorking((now) => { const next = new Set(now); next.delete(key); return next })
  const finish = (key: string, how: Ended | null): void => {
    window.clearTimeout(endTimers.current.get(key))
    endTimers.current.delete(key)
    moved.current.delete(key)
    syncFrom.current.delete(key)
    stopWorking(key)
    if (how) markEnded(key, how)
  }
  const startWorking = (key: string, action: ArgoAction): void => {
    setWorking((now) => new Set(now).add(key))
    moved.current.delete(key)
    if (action === 'sync') syncFrom.current.set(key, props.app.operationFinishedAt)
    else syncFrom.current.delete(key)
    followTimers.current.push(...FOLLOW_AT.map((ms) => window.setTimeout(() => void onChangedRef.current(), ms)))
    window.clearTimeout(endTimers.current.get(key))
    endTimers.current.set(key, window.setTimeout(() => finish(key, endOf(cardTone(mapRef.current, key))), WORKING_MS))
  }
  const operation = props.app.operation
  const finishedAt = props.app.operationFinishedAt
  useEffect(() => {
    for (const key of working) {
      const tone = cardTone(map, key)
      if (tone === null) continue
      if (syncFrom.current.has(key) && operation !== 'Running' && finishedAt !== syncFrom.current.get(key)) {
        // Argo CD has finished the sync: one that failed, or that left the card standing, ends here; one that set off a
        // rollout is followed on, as a restart is.
        syncFrom.current.delete(key)
        if (operation === 'Failed' || operation === 'Error') { finish(key, 'pg-fail'); continue }
        if (tone === 'ok') { finish(key, 'pg-done'); continue }
      }
      if (tone !== 'ok') moved.current.add(key)
      else if (moved.current.has(key)) finish(key, 'pg-done')
    }
  }, [map, working, operation, finishedAt]) // eslint-disable-line react-hooks/exhaustive-deps
  // The app card's 刷新: the card carries the light while the app is read again, then settles. A read that failed puts
  // its problem (which swaps in) in the detail's place, and the map is gone by the time it answers.
  const alive = useRef(true)
  // The 刷新 read, when it waits long behind the shared pace (PLAN D16b), says so under the map's sentence.
  const [slow, track] = useSlowRead()
  const refresh = (): void => {
    setWorking((now) => new Set(now).add(APP_KEY))
    void track(Promise.resolve(props.onChanged())).then((ok) => {
      if (!alive.current) return
      stopWorking(APP_KEY)
      if (ok !== false) markEnded(APP_KEY, 'pg-done')
    })
  }
  const mapBox = useRef<HTMLDivElement>(null)
  // Typing and every find key bring the current match to the middle of the view (once a fold holding it has opened);
  // a re-read of the map leaves the view where it is.
  const currentRef = useRef<string | null>(null)
  // Typing: once it pauses a moment, after the browser has kept the caret in sight (which stops a smooth scroll).
  const typedRef = useRef(false)
  useEffect(() => {
    if (press === 0) return
    let frame = 0
    let tries = 0
    const go = (): void => {
      const key = currentRef.current
      const card = key === null ? null : mapBox.current?.querySelector<HTMLElement>(`[data-testid="argo-map-node"][data-key="${CSS.escape(key)}"]`)
      // Centred in what is seen below the pinned rows: the card's scroll margin is how far down they reach (usePinned).
      if (card) card.scrollIntoView({ block: 'center', inline: 'nearest', behavior: motionWanted() ? 'smooth' : 'auto' })
      else if (key !== null && tries++ < 12) frame = requestAnimationFrame(go)
    }
    const typed = typedRef.current
    typedRef.current = false
    const wait = typed ? window.setTimeout(go, 160) : (go(), 0)
    return () => { cancelAnimationFrame(frame); window.clearTimeout(wait) }
  }, [press])
  // ⌘F (Ctrl+F) puts the cursor in the find box, its text selected; not under a sheet or a dialog, not on a page out of sight.
  const paneShown = usePaneShown()
  useEffect(() => {
    if (!paneShown || !filtering) return
    const key = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'f' && !dialogOpen()) {
        event.preventDefault()
        findBox.current?.focus()
        findBox.current?.select()
      }
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [paneShown, filtering])
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; followTimers.current.forEach((id) => window.clearTimeout(id)); endTimers.current.forEach((id) => window.clearTimeout(id)) }
  }, [])
  const styleRef = useRef<HTMLDivElement>(null)
  const styleThumb = useThumb(styleRef, '[aria-checked="true"]', style)
  const pick = (next: MapStyle): void => {
    // The find stays on the same place: the workload it was on (or in), in the other view.
    if (next !== style && currentKey !== null) {
      const owner = ownerOf(currentKey)
      const there = hitsOf(byState, next).findIndex((key) => key === currentKey || ownerOf(key) === owner)
      setAt(Math.max(0, there)); setPress((n) => n + 1)
    }
    setStyle(next)
    try { localStorage.setItem(STYLE_KEY, next) } catch { /* a convenience only */ }
  }
  // When the sheet's node goes away under it (a restarted pod, a replaced version), nothing stays selected: the sheet
  // fades out on what it showed, and focus goes to the card that held it.
  const node = selected ? map.byKey.get(selected) ?? null : null
  const lastSheet = useRef<SheetOf | null>(null)
  const [fading, setFading] = useState<SheetOf | null>(null)
  const refocus = useRef<string[]>([])
  if (selected !== null && node === null) {
    setSelected(null)
    const last = lastSheet.current
    refocus.current = last ? [last.owner, last.workload].flatMap((n) => (n ? [keyOf(n)] : [])) : []
    if (last && motionWanted()) setFading(last)
  }
  useEffect(() => {
    if (!fading) return
    const timer = window.setTimeout(() => setFading(null), 110)
    return () => window.clearTimeout(timer)
  }, [fading])
  useEffect(() => {
    if (selected !== null || fading !== null || refocus.current.length === 0) return
    const keys = refocus.current
    refocus.current = []
    // Only when the focus was dropped with the sheet (its opener went with the node).
    if (document.activeElement && document.activeElement !== document.body) return
    keys.map((key) => mapBox.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"][tabindex], [data-move="${CSS.escape(key)}"][tabindex]`)).find(Boolean)?.focus()
  })
  // Closed: the focus goes back to what opened the sheet, or (a button that took none, as WebKit's do not) to its card.
  const closeSheet = (): void => {
    refocus.current = selected === null ? [] : [selected, map.parentOf.get(selected)].filter((key): key is string => key !== undefined)
    setSelected(null)
    back()
  }
  // The confirmation fades out when it closes (cancelled, or done).
  const lastActing = useRef(acting)
  if (acting) lastActing.current = acting
  const actingOut = useLeave(acting !== null)
  const asked = acting ?? (actingOut.shown ? lastActing.current : null)
  // Nothing created yet (CP UAT 2026-11-29: 69 resources Missing): say so, and the way to the list of them.
  if (props.app.tree.length === 0) {
    const none = props.app.resources.length > 0 && props.app.resources.every((r) => r.health === 'Missing')
    return <p className="text-sm text-muted-foreground" data-testid="argo-map-empty">{none
      ? <>{o('argo.map.none_created', { n: props.app.resources.length })} <button type="button" className="text-foreground underline underline-offset-[3px]" onClick={props.onResources} data-testid="argo-map-see-missing">{o('argo.map.see_resources')}</button></>
      : o('argo.map.no_tree')}
      {/* No tree (its read failed) mid-rollout: no card can open a stuck one's 事件, so its name and Rust's reason are here. */}
      {props.app.blocking?.map((b) => <span key={`${b.kind}/${b.namespace}/${b.name}`} className="mt-2 block text-foreground">{o('argo.map.lead_stuck', { name: b.name })}
        <span className="mt-0.5 line-clamp-3 break-words text-[12.5px] text-muted-foreground" title={b.message}>{b.message}</span></span>)}</p>
  }

  const bad = map.pods.filter((p) => toneOf(p.health) === 'bad').length
  const busy = map.pods.filter((p) => toneOf(p.health) === 'busy').length
  const roll = rolling(map)
  // Rust's blockers (a rollout in progress whose newest event is a warning): named by workload, never by reason code.
  const stuck = props.app.blocking ?? []
  // One stuck: its own sheet's 事件 has the warning (the map's 事件 buttons are the versions', with the ReplicaSet's events).
  const stuckAt = stuck.length === 1 ? map.workloads.find((w) => w.node.kind === stuck[0].kind && w.node.name === stuck[0].name && w.node.namespace === stuck[0].namespace) : undefined
  const canSeeWhy = stuckAt !== undefined && allowed(caps, 'argocd_events', stuckAt.node.kind)
  const lead = bad > 0 ? o('argo.map.lead_bad', { total: map.pods.length, n: bad })
    : stuck.length === 1 ? o('argo.map.lead_stuck', { name: stuck[0].name })
      : stuck.length > 1 ? o('argo.map.lead_stuck_n', { n: stuck.length })
        : map.pods.length === 0 ? o('argo.no_pods')
          : roll.length === 1 ? o('argo.map.lead_rolling', { name: roll[0].node.name })
            : roll.length > 1 ? o('argo.map.lead_rolling_n', { n: roll.length })
              : busy > 0 ? o('argo.map.lead_busy', { total: map.pods.length, n: busy })
                : o('argo.map.lead_ok', { total: map.pods.length })
  const counts: Record<Show, number> = { all: map.workloads.length, bad: 0, busy: 0, ok: 0 }
  for (const w of map.workloads) counts[workloadTone(w, map)]++
  // The filter keeps the workloads in that state; the folded "other resources" lines belong to "all" only.
  const byState: AppMap = showing === 'all' ? map : { ...map, workloads: map.workloads.filter((w) => workloadTone(w, map) === showing), others: [], olds: 0 }
  // The find hides nothing: it marks the places whose name, or a pod's name in them, holds the text, in the order they
  // are drawn, and goes to one at a time. Three columns: a workload's card, or (when the text is not in the workload's
  // own name: a version's hash, a pod's) each version card that holds it, so a version named after its workload is not
  // counted twice; one row a workload: each row.
  const shown = byState
  const hitsOf = (m: AppMap, view: MapStyle): string[] => query === '' ? [] : view === 'tree'
    ? m.workloads.flatMap((w) => matches(w.node.name, query) ? [keyOf(w.node)]
      : w.versions.filter((v) => matches(v.node?.name, query) || v.pods.some((p) => matches(p.name, query))).map((v) => v.key))
    : m.workloads.filter((w) => matches(w.node.name, query) || w.versions.some((v) => matches(v.node?.name, query) || v.pods.some((p) => matches(p.name, query)))).map((w) => keyOf(w.node))
  const ownerOf = (key: string): string => { const w = map.workloads.find((one) => keyOf(one.node) === key || one.versions.some((v) => v.key === key)); return w ? keyOf(w.node) : key }
  const hits = hitsOf(byState, style)
  // None under the state chip picked: how many the whole map has, to say so.
  const elsewhere = hits.length === 0 && showing !== 'all' ? hitsOf(map, style).length : 0
  const currentAt = hits.length === 0 ? -1 : Math.min(at, hits.length - 1)
  const currentKey = currentAt < 0 ? null : hits[currentAt]!
  currentRef.current = currentKey
  const typeFind = (text: string): void => { typedRef.current = true; setFind(text); setAt(0); setNamedAt(0); setPress((n) => n + 1) }
  // The find's list names each resource: a workload (its card is gone to), a pod and what the map folds into kinds
  // (Services, ConfigMaps…), which have no card of their own: their sheet opens. `place`: the hit that holds it.
  const named = query === '' ? [] : [
    ...byState.workloads.flatMap((w) => {
      const own = hits.indexOf(keyOf(w.node))
      return [
        ...(matches(w.node.name, query) ? [{ node: w.node, place: own, sheet: false }] : []),
        ...w.versions.flatMap((v) => {
          const place = own >= 0 ? own : hits.indexOf(v.key)
          const pods = v.pods.filter((p) => matches(p.name, query))
          return pods.length > 0 ? pods.map((p) => ({ node: p, place, sheet: true })) : v.node && matches(v.node.name, query) ? [{ node: v.node, place, sheet: false }] : []
        }),
      ]
    }),
    ...byState.others.filter((n) => matches(n.name, query)).map((n) => ({ node: n, place: -1, sheet: true })),
  ]
  const namedNow = Math.min(namedAt, named.length - 1)
  const toNamed = (i: number): void => { setNamedAt(i); if (named[i]!.place >= 0) { setAt(named[i]!.place); setPress((n) => n + 1) } }
  const step = (by: number): void => {
    if (hits.length === 0) return
    const next = (currentAt + by + hits.length) % hits.length
    setAt(next); setPress((n) => n + 1); setNamedAt(Math.max(0, named.findIndex((one) => one.place === next)))
  }
  const onAct = (action: ArgoAction, target: ArgoTreeNode): void => setActing({ action, node: target })
  const onSelect = (key: string): void => { setOpenTab(undefined); setSelected(key) }
  const onOpen = (key: string, tab: 'logs' | 'events'): void => { setOpenTab(tab); setSelected(key) }
  const drop = useFindDrop({ query: find, total: named.length, current: namedNow, onMove: toNamed, terms: [query],
    hit: (i) => { const { node } = named[i]!; return { lead: node.kind, text: node.name, note: node.reason || node.health ? <span className={NOTE[toneOf(node.health)]}>{node.reason || o(`argo.state_${node.health}` as OpsKey)}</span> : undefined } },
    totalText: o('argo.map.find_named', { n: named.length }),
    onPick: (i) => {
      const { node, sheet } = named[i]!
      toNamed(i)
      if (!sheet) return
      if (node.kind === 'Pod') onSelect(keyOf(node))
      else setKindOpen({ kind: node.kind, at: keyOf(node) })
    } })
  const view = { map: shown, full: map, app: props.app, selected, onSelect, onAct, onOpen, onRefresh: refresh, onSyncApp: props.onSyncApp, onKind: (kind: string) => setKindOpen({ kind, at: null }) }
  const under = (key: string, ancestor: string): boolean => {
    for (let at: string | undefined = map.parentOf.get(key), steps = 0; at !== undefined && steps <= map.byKey.size; at = map.parentOf.get(at), steps++) if (at === ancestor) return true
    return false
  }
  // The workload a node belongs to (itself, for a workload): what "sync" and "restart" act on from a pod.
  const workloadOf = (n: ArgoTreeNode): ArgoTreeNode | null => {
    let at: ArgoTreeNode | undefined = n
    for (let steps = 0; at && steps <= map.byKey.size; steps++) {
      const up = map.byKey.get(map.parentOf.get(keyOf(at)) ?? '')
      if (!up) return at
      at = up
    }
    return null
  }
  const live: SheetOf | null = node && {
    key: `${selected}/${openTab ?? ''}`, node, owner: map.byKey.get(map.parentOf.get(keyOf(node)) ?? '') ?? null, workload: workloadOf(node),
    pods: node.kind === 'Pod' ? [] : map.pods.filter((p) => under(keyOf(p), keyOf(node))), trouble: map.trouble.has(keyOf(node)), tab: openTab,
  }
  if (live) lastSheet.current = live
  const sheet = live ?? fading
  // An action on the sheet's node, or on what holds it, shows in the sheet too: the card under its scrim is not seen.
  const sheetKeys = sheet ? [keyOf(sheet.node), map.parentOf.get(keyOf(sheet.node)), sheet.workload ? keyOf(sheet.workload) : undefined].filter((key): key is string => key !== undefined) : []
  return (
    <div ref={mapBox} className="flex flex-col gap-3.5" data-testid="argo-map" data-style={style}>
      <SlowRead seconds={slow} className="max-w-[560px]" />
      {/* The find and the filter stay pinned under the app's bar as the map scrolls under them (owner 2026-12-06):
          argo.css .pg-argo-tools. The sentence and the style switch scroll away. */}
      {filtering && (
        <div ref={tools} className="pg-argo-tools flex flex-wrap items-center gap-1.5" data-testid="argo-map-tools">
        <div ref={drop.anchor} role="search" className="relative flex h-[30px] min-w-[160px] flex-1 items-center max-md:h-11 sm:max-w-[260px]" data-testid="argo-map-find">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
          {/* Enter / Shift+Enter go to the next / previous one; Esc empties it and leaves. */}
          <input ref={findBox} {...drop.input} type="text" value={find} onChange={(event) => typeFind(event.target.value)} aria-label={o('argo.map.find')} data-testid="argo-map-find-input"
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || drop.key(event)) return // an IME's Enter/Esc only ends its composition
              if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1) }
              if (event.key === 'Escape') { event.preventDefault(); typeFind(''); event.currentTarget.blur() }
            }}
            className={cn('h-full w-full rounded-control border border-[var(--pg-ly-line)] bg-card pl-8 text-[12.5px] outline-none transition-colors focus:border-primary', query === '' ? 'pr-3' : 'pr-[104px]')} />
          {query !== '' && (
            <span className="pg-pop-in absolute right-1 flex items-center gap-0.5">
              <span className={cn('px-1 font-mono text-[11.5px] tabular-nums', named.length === 0 ? 'text-destructive' : 'text-muted-foreground')} role="status" aria-live="polite" data-testid="argo-map-find-count">
                {named.length === 0 ? o('argo.map.find_none') : hits.length === 0 ? '' : o('argo.map.find_count', { at: currentAt + 1, of: hits.length })}
              </span>
              <span aria-hidden="true" className="mx-0.5 h-4 w-px bg-[var(--pg-ly-line)]" />
              <button type="button" disabled={hits.length === 0} onClick={() => step(-1)} aria-label={o('argo.map.find_prev')} title={o('argo.map.find_prev')} data-testid="argo-map-find-prev"
                className="grid h-6 w-6 place-items-center rounded-round text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40"><ChevronUp className="h-3.5 w-3.5" aria-hidden="true" /></button>
              <button type="button" disabled={hits.length === 0} onClick={() => step(1)} aria-label={o('argo.map.find_next')} title={o('argo.map.find_next')} data-testid="argo-map-find-next"
                className="grid h-6 w-6 place-items-center rounded-round text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40"><ChevronDown className="h-3.5 w-3.5" aria-hidden="true" /></button>
            </span>
          )}
          {drop.drop}
        </div>
        <div role="radiogroup" aria-label={o('argo.map.show')} className="flex flex-wrap gap-0.5" data-testid="argo-map-filter">
          {SHOWS.map((one) => (
            <button key={one} type="button" role="radio" aria-checked={show === one} onClick={() => setShow(one)} data-testid={`argo-map-show-${one}`} disabled={one !== 'all' && counts[one] === 0}
              className={cn('inline-flex h-[30px] items-center gap-1.5 rounded-control px-2.5 text-[12.5px] transition-colors disabled:opacity-40',
                show === one ? 'bg-[var(--pg-sel)] font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground')}>
              {one !== 'all' && <Mark tone={one} />}{o(`argo.map.show_${one}`)}<span className="tabular-nums text-muted-foreground"><Tick value={counts[one]} /></span>
            </button>
          ))}
        </div>
        </div>
      )}
      {/* Read once, so it scrolls away. Where the window is wide it stands at the right end of the pinned row above
          (argo.css .pg-argo-lead), otherwise on a row of its own. */}
      <div className={cn('flex flex-wrap items-center gap-x-3.5 gap-y-1', filtering && 'pg-argo-lead')}>
        <p className={cn('flex min-w-0 flex-1 items-center gap-2 text-[13px]', bad > 0 && 'font-medium text-destructive')} data-testid="argo-map-lead">
          <span className={cn('h-2 w-2 shrink-0 rounded-round', DOT[bad > 0 ? 'bad' : stuck.length > 0 || roll.length > 0 || busy > 0 ? 'busy' : 'ok'])} aria-hidden="true" /><span className="min-w-0 truncate" title={lead}><Tick value={lead} /></span>
          {bad === 0 && stuckAt && canSeeWhy && <button type="button" className="shrink-0 text-foreground underline underline-offset-[3px]" onClick={() => onOpen(keyOf(stuckAt.node), 'events')} data-testid="argo-map-stuck-why">{o('argo.map.see_why')}</button>}
        </p>
        <div ref={styleRef} role="radiogroup" aria-label={o('argo.map.style')} className="relative inline-flex shrink-0 rounded-control bg-[var(--pg-ly-well)] p-[3px]">
          <SlideMark thumb={styleThumb} className="pointer-events-none absolute bottom-[3px] left-0 top-[3px] rounded-tip border border-solid border-border bg-[var(--pg-main)]" />
          {(['tree', 'rows'] as const).map((one) => (
            <button key={one} type="button" role="radio" aria-checked={style === one} onClick={() => pick(one)} data-testid={`argo-map-style-${one}`}
              className={cn('relative z-[1] rounded-tip px-3 py-[3px] text-[12.5px] transition-colors', style === one ? cn('font-semibold text-foreground', !styleThumb && 'bg-[var(--pg-main)]') : 'text-muted-foreground hover:text-foreground')}>
              {o(`argo.map.style_${one}`)}
            </button>
          ))}
        </div>
      </div>
      {/* A filter or a search that leaves no workload says so above the map, which stays as it is (its folds, and what
          has already risen in) for when they come back. */}
      {shown.workloads.length === 0 && map.workloads.length > 0 && <p className="pg-swap-in text-sm text-muted-foreground" data-testid="argo-map-none">{o('argo.map.show_none')}</p>}
      {/* Nothing found: said once, calmly, under the box; nothing moves. */}
      {query !== '' && named.length === 0 && shown.workloads.length > 0 && (
        <p className="pg-swap-in -mt-2 flex items-center gap-2 text-[12.5px] text-muted-foreground" data-testid="argo-map-find-none">
          {elsewhere > 0 ? <>{o('argo.map.find_elsewhere', { show: o(`argo.map.show_${showing}`), n: elsewhere })}<button type="button" className="text-foreground underline underline-offset-[3px]" onClick={() => { setShow('all'); setAt(0); setPress((n) => n + 1) }}>{o('argo.map.find_show_all')}</button></>
            : o('argo.map.find_nothing', { q: find.trim() })}
        </p>
      )}
      <Look.Provider value={{ query, hits: new Set(hits), lit: new Set([...hits, ...byState.workloads.filter((w) => hits.includes(keyOf(w.node))).flatMap((w) => w.versions.map((v) => v.key))]), current: currentKey, dim: hits.length > 0, press, working, ended }}>{style === 'tree' ? <Tree {...view} /> : <Rows {...view} onResources={props.onResources} />}</Look.Provider>
      {sheet && <ArgoNodeDrawer key={sheet.key} initialTab={sheet.tab} place={props.place} app={props.app.name} node={sheet.node} managed={props.app.resources.find((r) => r.kind === sheet.node.kind && r.name === sheet.node.name && r.group === sheet.node.group && r.namespace === sheet.node.namespace) ?? null} owner={sheet.owner} workload={sheet.workload} pods={sheet.pods} trouble={sheet.trouble}
        working={sheetKeys.some((key) => working.has(key))} ended={sheetKeys.map((key) => ended.get(key)).find(Boolean)} leaving={live === null} onAct={onAct} onClose={closeSheet} />}
      {kindOpen && <ArgoKindSheet place={props.place} app={props.app} kind={kindOpen.kind} nodes={map.others.filter((n) => n.kind === kindOpen.kind)} at={kindOpen.at}
        working={working} ended={ended} onAct={onAct} onClose={() => { setKindOpen(null); back() }} />}
      {asked && <Leaving leaving={acting === null}><ArgoActionDialog place={props.place} app={props.app.name} action={asked.action} node={asked.node} owner={map.byKey.get(map.parentOf.get(keyOf(asked.node)) ?? '') ?? null}
        onClose={() => setActing(null)} onDone={() => {
          // A restarted pod is replaced by a new one: the card that holds it (its version, or its workload) shows the work.
          const key = keyOf(asked.node)
          startWorking(asked.action === 'restart_pod' ? map.parentOf.get(key) ?? key : key, asked.action)
          setActing(null); void props.onChanged()
        }} /></Leaving>}
    </div>
  )
}

/** `map`: what is shown (filtered); `full`: the whole map, so what a filter or the search gives back is not new. */
interface ViewProps { map: AppMap; full: AppMap; app: ArgoAppDetail; selected: string | null; onSelect(key: string): void; onAct(action: ArgoAction, node: ArgoTreeNode): void; onOpen(key: string, tab: 'logs' | 'events'): void; onRefresh(): void; onSyncApp(): void; /** Opens the sheet of one kind of the fine resources. */ onKind(kind: string): void }

function Pods(props: { pods: ArgoTreeNode[]; map: AppMap; selected: string | null; onSelect(key: string): void; className?: string }): ReactElement | null {
  const look = useContext(Look)
  const motionOf = useContext(PodIn)
  // A pod gone shrinks away where it stood (and answers nothing meanwhile); then the others close up.
  const pods = useLeaving(props.pods, keyOf)
  if (pods.length === 0) return null
  return (
    <span className={cn('flex flex-wrap gap-[5px]', props.className)}>
      {pods.map(({ item: p, leaving }) => {
        const tone: Tone = props.map.trouble.has(keyOf(p)) ? 'bad' : toneOf(p.health)
        const motion: RowMotion = leaving ? { className: 'pg-pod-out' } : motionOf(keyOf(p))
        // A span with a button role: it sits inside the card's own button.
        return (
          <span key={keyOf(p)} role="button" tabIndex={0} data-testid="argo-map-pod" data-tone={tone} data-move={keyOf(p)} inert={leaving}
            aria-label={`Pod ${p.name}，${o(`argo.map.tone_${tone}`)}`} title={p.name}
            onClick={(event) => { event.stopPropagation(); props.onSelect(keyOf(p)) }}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); props.onSelect(keyOf(p)) } }}
            data-match={matches(p.name, look.query) || undefined} style={motion.style}
            className={cn(motion.className, 'h-3.5 w-3.5 cursor-pointer rounded-tiny outline-none focus-visible:ring-2 focus-visible:ring-ring', DOT[tone],
              matches(p.name, look.query) && 'pg-pod-match',
              tone === 'busy' && 'bg-[repeating-linear-gradient(-45deg,var(--color-sky-500)_0_3px,transparent_3px_6px)] ring-1 ring-sky-500',
              props.selected === keyOf(p) && 'shadow-[0_0_0_2px_var(--color-card),0_0_0_3.5px_var(--color-foreground)]')} />
        )
      })}
    </span>
  )
}

/** How a set of pods stands, in words: "2 pods healthy", "1 of 2 pods with a problem"… */
function bandOf(pods: ArgoTreeNode[], map: AppMap): { tone: Tone; text: string } {
  const tone = podsTone(pods, map)
  if (pods.length === 0) return { tone: 'ok', text: o('argo.map.no_pods_here') }
  const n = tone === 'ok' ? pods.length : pods.filter((p) => (tone === 'bad' ? map.trouble.has(keyOf(p)) : toneOf(p.health) === 'busy')).length
  // "of N" only when some of the pods are not in that state.
  return { tone, text: n === pods.length ? tn(BAND_ALL[tone], n) : o(tone === 'bad' ? 'argo.map.band_bad' : 'argo.map.band_busy', { n, total: pods.length }) }
}

function Spinner(): ReactElement {
  return <span className="h-3 w-3 shrink-0 animate-spin rounded-round border-2 border-sky-500/30 border-t-sky-500 motion-reduce:animate-none" aria-hidden="true" />
}

/** `className` (an action's end) goes on the dot, or around a spinner (which keeps turning inside its ring). */
const Mark = (props: { tone: Tone; className?: string }): ReactElement => props.tone === 'busy'
  ? <span className={cn('grid shrink-0 place-items-center rounded-round', props.className)} data-testid="argo-map-mark" aria-hidden="true"><Spinner /></span>
  : <span className={cn('h-2 w-2 shrink-0 rounded-round', DOT[props.tone], props.className)} data-testid="argo-map-mark" aria-hidden="true" />

const BAND_LOOK: Record<Tone | 'none', string> = { ok: 'bg-success/[0.12] text-success', busy: 'bg-sky-500/[0.14] text-sky-500', bad: 'bg-destructive/[0.13] text-destructive', none: 'bg-[var(--pg-ly-well)] text-muted-foreground' }

function Band(props: { pods: ArgoTreeNode[]; map: AppMap; selected: string | null; onSelect(key: string): void; squares?: boolean }): ReactElement {
  const { tone, text } = bandOf(props.pods, props.map)
  const look: Tone | 'none' = props.pods.length === 0 ? 'none' : tone
  // A changed state crossfades (its old colour, laid over the new one, fades out, and its new icon fades in) and its words
  // roll in. The card's own mark is what pulses.
  const looks = useLeaving([look], (one) => one, 240) // --pg-motion-swap, the old colour's fade
  const swapped = useEntrance(look)
  const rolled = useTicked(text)
  return (
    <span className={cn('relative mt-2.5 flex h-8 items-center gap-2 rounded-control px-2.5 text-[12.5px] font-semibold', BAND_LOOK[look])} data-testid="argo-map-band" data-tone={tone}>
      {looks.map((one) => one.leaving && <span key={one.item} className={cn('pg-fade-out pointer-events-none absolute inset-0 rounded-control', BAND_LOOK[one.item])} aria-hidden="true" />)}
      {look !== 'none' && <span key={look} className={cn('grid shrink-0 place-items-center', swapped && 'pg-swap-fade')}>{tone === 'busy' ? <Spinner /> : <span aria-hidden="true">{tone === 'ok' ? '✓' : '!'}</span>}</span>}
      <span key={text} className={cn('min-w-0 truncate', rolled)}>{text}</span>
      {props.squares && <Pods pods={props.pods} map={props.map} selected={props.selected} onSelect={props.onSelect} className="ml-auto flex-nowrap justify-end overflow-hidden" />}
    </span>
  )
}

interface FootButton { icon: ReactNode; label: string; onClick(): void; disabled?: boolean; testId: string; ariaLabel?: string }

/** Every card's foot: two buttons split down the middle, or one across; none when nothing can be done from the card
 *  at this place (the card keeps its size, its band then at the bottom: no empty strip where buttons would be). */
const footOf = (buttons: FootButton[]): ReactElement | null => (buttons.length > 0 ? <Foot buttons={buttons} /> : null)

function Foot(props: { buttons: FootButton[] }): ReactElement {
  const look = 'flex h-8 items-center justify-center gap-1.5 text-xs text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-40 disabled:hover:bg-transparent'
  return (
    <span className={cn('-mx-3.5 mt-auto grid divide-x divide-[var(--pg-ly-line)] border-t border-[var(--pg-ly-line)]', props.buttons.length === 2 ? 'grid-cols-2' : 'grid-cols-1')} data-testid="argo-map-actions">
      {props.buttons.map((b) => (
        <button key={b.testId} type="button" className={look} disabled={b.disabled} data-testid={b.testId} aria-label={b.ariaLabel ?? b.label}
          onClick={(event) => { event.stopPropagation(); b.onClick() }}>{b.icon}{b.label}</button>
      ))}
    </span>
  )
}

const LOG_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M3 4h10M3 8h10M3 12h6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
const EVENT_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 5v3.2l2 1.3" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>

/**
 * A card in the tree. Every card is the same size and built the same way: kind and age on top, the name, how its
 * pods stand, and two buttons at the foot.
 */
function Card(props: { id: string; kind: string; badges: (string | null)[]; name: string; tone: Tone; trouble: boolean; selected: boolean; onSelect?(): void; band: ReactNode; foot: ReactNode; /** Its entrance (the tree's marks). */ motion?: RowMotion; /** Its mark's pulse when its state changed. */ dot?: string }): ReactElement {
  const badges = props.badges.filter((i): i is string => Boolean(i))
  const look = useContext(Look)
  const working = look.working.has(props.id)
  const ended = look.ended.get(props.id)
  const hit = look.hits.has(props.id)
  const current = look.current === props.id
  const body = (
    <>
      <span className="flex items-center gap-[5px] text-[11.5px] text-muted-foreground">
        {/* The kind is whole; where it is tight the age gives way first. */}
        <span className="max-w-full flex-[1_0_auto] truncate">{props.kind}</span>
        {/* Kept in place by their order, so one that changed (第 26 版 → 第 27 版) rolls its words in. */}
        {badges.map((i, n) => <span key={n} className={cn('text-[11px]', n === badges.length - 1 ? 'shrink-0' : 'min-w-0 truncate')}>{n > 0 && <span aria-hidden="true">· </span>}<Tick value={i} /></span>)}
      </span>
      <span className="mt-1 flex items-center gap-2"><span className="min-w-0 truncate text-[13px] font-semibold" title={props.name}>{props.name}</span><Mark tone={props.trouble ? 'bad' : props.tone} className={props.dot} /></span>
      {props.foot ? <>{props.band}{props.foot}</> : <span className="mb-3 mt-auto flex flex-col" data-testid="argo-map-no-actions">{props.band}</span>}
    </>
  )
  // Every card in the tree is the same size, whatever it holds.
  const cardLook = cn(props.motion?.className, BELOW_PINS, 'relative z-[1] flex h-[138px] w-full flex-col overflow-hidden rounded-card border bg-card px-3.5 pt-3 text-left transition-[color,background-color,border-color,opacity] duration-200',
    working && 'pg-working', ended, current ? 'pg-card-current' : hit && 'pg-card-match', look.dim && !look.lit.has(props.id) && 'opacity-55',
    props.selected ? 'border-foreground' : props.trouble ? 'border-destructive/55' : 'border-[var(--pg-ly-line)] hover:border-muted-foreground/50')
  if (!props.onSelect) return <div data-testid="argo-map-node" data-key={props.id} data-trouble={props.trouble || undefined} data-working={working || undefined} data-ended={ended} data-find={current ? 'current' : hit ? 'hit' : undefined} style={props.motion?.style} className={cardLook}>{body}</div>
  return (
    <div role="button" tabIndex={0} onClick={props.onSelect} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); props.onSelect?.() } }}
      data-testid="argo-map-node" data-key={props.id} data-trouble={props.trouble || undefined} data-working={working || undefined} data-ended={ended} data-find={current ? 'current' : hit ? 'hit' : undefined} aria-current={current || undefined} aria-pressed={props.selected} style={props.motion?.style} className={cn(cardLook, 'cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-ring')}>
      {body}
    </div>
  )
}

const CARD_MIDDLE = 69

/** Argo CD's wire: out of the parent's side at its middle, along to a shared trunk, down, and into the child with an arrow. */
function wire(a: DOMRect, b: DOMRect, at: DOMRect): { d: string; arrow: string } {
  const x1 = a.right - at.left
  const y1 = a.top - at.top + CARD_MIDDLE
  const x2 = b.left - at.left - 7
  const y2 = b.top - at.top + CARD_MIDDLE
  const trunk = x1 + 22
  return { d: `M${x1},${y1} H${trunk} V${y2} H${x2}`, arrow: `${x2},${y2 - 4} ${x2 + 7},${y2} ${x2},${y2 + 4}` }
}

function Tree(props: ViewProps): ReactElement {
  const { map, app } = props
  const caps = useCaps()
  const canSync = allowed(caps, 'argocd_sync_resource')
  const canSyncApp = allowed(caps, 'argocd_sync')
  const box = useRef<HTMLDivElement>(null)
  // Each card's grid cell, which the wires join: a cell stays where it is laid out while its card rises or slides in.
  const cards = useRef(new Map<string, HTMLElement>())
  const [paths, setPaths] = useState<Wire[]>([])
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set())
  const [open, setOpen] = useState<null | 'olds'>(null)
  // A workload unfolded here: its versions rise in again, one after another.
  const [revealed, setRevealed] = useState<{ key: string; n: number } | null>(null)
  const revealing = useEntrance(revealed?.n ?? 0)
  const shown = usePaneShown()
  const appTone: Tone = map.trouble.size > 0 ? 'bad' : rolling(map).length > 0 ? 'busy' : toneOf(app.health)
  // Cards rise one after another on first sight and pods pop in; a card or pod new on a re-read comes in, in turn with
  // the others new with it, and a mark whose state changed pulses; what a filter or the search gives back does nothing.
  const cardsIn = useListMotion('argo-map-cards', cardKeys(map, folded), (key) => (key === APP_KEY ? appTone : cardTone(props.full, key) ?? undefined), cardKeys(props.full))
  const podsIn = useListMotion('argo-map-pods', podKeys(map, folded), (key) => podTone(props.full, key), props.full.pods.map(keyOf))
  // A version scaled to nothing (or gone) fades out where it stood, its wire with it; then what was under it closes up.
  const versions = useLeaving(props.full.workloads.flatMap((w) => w.versions), (v) => v.key)
  const versionsOf = (w: MapWorkload): ReadonlyArray<{ item: MapVersion; leaving: boolean }> =>
    versions.filter((one) => (props.full.parentOf.get(one.item.key) ?? one.item.key.replace(/#pods$/, '')) === keyOf(w.node))
  // What the layout moved (the cards a new version pushed down, the ones under one that left) slides there.
  const moves = useMoves(box)
  const now = useNow()
  const edges = useMemo(() => map.workloads.flatMap((w) => [
    { from: APP_KEY, to: keyOf(w.node), bad: map.trouble.has(keyOf(w.node)), leaving: false },
    ...(folded.has(keyOf(w.node)) ? [] : versionsOf(w).map(({ item: v, leaving }) => ({ from: keyOf(w.node), to: v.key, bad: v.node ? map.trouble.has(v.key) : v.pods.some((p) => map.trouble.has(keyOf(p))), leaving }))),
  ]).concat(kindGroups(map.others).map((g) => ({ from: APP_KEY, to: groupKey(g.kind), bad: false, leaving: false }))), [map, props.full, folded, versions]) // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    // `anew`: drawn for what changed on the map (not for a new size of the window): a wire not there before fades in.
    const draw = (anew: boolean): void => {
      const at = el.getBoundingClientRect()
      const next = edges.flatMap((e) => {
        const a = cards.current.get(e.from)
        const b = cards.current.get(e.to)
        if (!a || !b) return []
        const line = wire(a.getBoundingClientRect(), b.getBoundingClientRect(), at)
        return [{ ...line, ends: `${e.from}>${e.to}`, key: `${e.from}>${e.to}|${e.bad}`, bad: e.bad, leaving: e.leaving }]
      })
      // A wire is the same one while it joins the same two cards in the same colour: it moves with them (see `follow`).
      // One gone (its version left, its colour changed) is kept, `gone`, fading out where it ran. Each keeps its place in
      // the list, new ones after, red last (on top of the grey ones it shares a trunk with): a wire moved in the page
      // would play its fade-in again.
      setPaths((last) => {
        const now = new Map(next.map((p) => [p.key, p]))
        const kept = last.flatMap((p) => {
          const here = now.get(p.key)
          if (here) { now.delete(p.key); return [{ ...here, fresh: p.fresh }] }
          return p.gone || (anew && motionWanted()) ? [{ ...p, gone: true }] : []
        })
        return [...kept, ...[...now.values()].map((p) => ({ ...p, fresh: anew && last.length > 0 }))].sort((x, y) => Number(x.bad) - Number(y.bad))
      })
    }
    draw(shown)
    const watch = new ResizeObserver(() => draw(false))
    watch.observe(el)
    return () => watch.disconnect()
  }, [edges, open]) // eslint-disable-line react-hooks/exhaustive-deps
  // While cards slide, their wires go with them: drawn again each frame from where the cards stand in their slide (the
  // card's moving layer; the app's card never moves), straight on the SVG, from the slide's first frame on; when it
  // ends, they run to where the cards settled. Measured with 60 workloads (209 wires): 1–3 ms a frame (WebKit, Chromium).
  const svg = useRef<SVGSVGElement>(null)
  const sliding = cardKeys(props.full).map((key) => { const name = moves.of(key).className; return name && `${key}:${name}` }).join(' ').trim()
  const slid = useRef(false)
  useLayoutEffect(() => {
    const layer = (key: string): HTMLElement | undefined => { const cell = cards.current.get(key); return cell?.querySelector<HTMLElement>(':scope > [data-move]') ?? cell }
    const follow = (): void => {
      const el = box.current
      if (!el || !svg.current) return
      const at = el.getBoundingClientRect()
      // Every rect is read before any wire is written: a write between reads would force a layout per wire.
      const lines = [...svg.current.querySelectorAll<SVGGElement>(':scope > g[data-wire]')].flatMap((g) => {
        const [from, to] = g.dataset.wire!.split('>') as [string, string]
        const a = layer(from)
        const b = layer(to)
        return a && b ? [[g, wire(a.getBoundingClientRect(), b.getBoundingClientRect(), at)] as const] : []
      })
      for (const [g, line] of lines) {
        const path = g.firstElementChild!
        if (path.getAttribute('d') !== line.d) { path.setAttribute('d', line.d); g.lastElementChild!.setAttribute('points', line.arrow) }
      }
    }
    // Ended: once more, where the cards settled.
    if (!sliding) { if (slid.current) follow(); slid.current = false; return }
    slid.current = true
    let frame = 0
    const tick = (): void => { follow(); frame = requestAnimationFrame(tick) }
    tick()
    return () => cancelAnimationFrame(frame)
  }, [sliding])
  const goneWires = paths.filter((p) => p.gone).map((p) => p.key).join('\n')
  useEffect(() => {
    if (!goneWires) return
    const timer = window.setTimeout(() => setPaths((now) => now.filter((p) => !p.gone)), 440) // pg-wire-out's wait and fade
    return () => window.clearTimeout(timer)
  }, [goneWires])
  const ref = (key: string) => (node: HTMLElement | null): void => { if (node) cards.current.set(key, node); else cards.current.delete(key) }
  const select = (key: string) => () => props.onSelect(key)
  const fold = (key: string): void => {
    if (folded.has(key)) setRevealed((last) => ({ key, n: (last?.n ?? 0) + 1 }))
    setFolded((now) => { const next = new Set(now); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  // The find going to a version folded under its workload's − opens it (its versions rise in), then scrolls to it.
  const look = useContext(Look)
  useEffect(() => {
    const owner = map.workloads.find((w) => w.versions.some((v) => v.key === look.current))
    if (owner && folded.has(keyOf(owner.node))) fold(keyOf(owner.node))
  }, [look.press]) // eslint-disable-line react-hooks/exhaustive-deps
  /** A card's entrance: rising in turn on first sight; new on a re-read, fading in as it rises (in turn too). */
  const cardIn = (key: string): RowMotion => { const enter = cardsIn.row(key); return enter.className === 'pg-item-new' ? { ...enter, className: 'pg-card-in' } : enter }
  const versionIn = (w: MapWorkload, v: MapVersion, j: number): RowMotion =>
    revealing && revealed?.key === keyOf(w.node) ? { className: 'pg-rise-item', style: { '--pg-i': Math.min(j, STAGGER_CAP - 1) } as CSSProperties } : cardIn(v.key)
  let row = 1
  const cells: ReactElement[] = []
  map.workloads.forEach((w) => {
    const key = keyOf(w.node)
    const isFolded = folded.has(key)
    const live = isFolded ? [] : versionsOf(w)
    const span = Math.max(1, live.length)
    const rev = newest(w)
    const pods = w.versions.flatMap((v) => v.pods)
    const move = moves.of(key)
    cells.push(
      // In the middle of the rows its versions take (with one, or folded, that is where it was): its wires fork evenly.
      <div key={key} ref={ref(key)} className="self-center" style={{ gridColumn: 2, gridRow: `${row} / span ${span}` }}>
        {/* What moves when the layout does (the card with its − button; the cell stays put), drawn over what it slides off. */}
        <div data-move={key} className={cn('relative z-[1]', move.className)} style={move.style}>
          <Card id={key} kind={kindLabel(w.node)} badges={[w.node.workloadState ? o(`workload.tag_${w.node.workloadState}`) : null, w.node.createdAt ? ago(w.node.createdAt, now) : null, rev ? o('argo.map.version', { n: rev }) : null]}
            name={w.node.name} tone={workloadTone(w, map)} trouble={map.trouble.has(key)} selected={props.selected === key} onSelect={select(key)} motion={cardIn(key)} dot={cardsIn.dot(key)}
            band={<Band pods={pods} map={map} selected={props.selected} onSelect={props.onSelect} />}
            foot={footOf([
              ...(restartable(caps, w.node.kind) ? [{ icon: ActionIcon.restart, label: o('argo.act.do_restart'), ariaLabel: o('argo.act.ask_restart', { name: w.node.name }), onClick: () => props.onAct('restart', w.node), testId: 'argo-map-restart' }] : []),
              ...(canSync ? [{ icon: ActionIcon.sync, label: o('argo.act.do_sync'), ariaLabel: o('argo.act.ask_sync', { name: w.node.name }), onClick: () => props.onAct('sync', w.node), testId: 'argo-map-sync' }] : []),
            ])} />
          {w.versions.length > 0 && (
            <button type="button" aria-expanded={!isFolded} aria-label={isFolded ? o('argo.map.unfold', { name: w.node.name }) : o('argo.map.fold', { name: w.node.name })} onClick={() => fold(key)} data-testid="argo-map-fold"
              style={{ top: CARD_MIDDLE - 9 }} className="absolute -right-[9px] z-[2] grid h-[18px] w-[18px] place-items-center text-xs leading-none text-muted-foreground hover:text-foreground max-md:-mr-[13px] max-md:-mt-[13px]">
              {/* Narrow, page.css makes every button 44 square to touch: the square drawn stays 18, in its middle. */}
              <span aria-hidden="true" className="grid h-[18px] w-[18px] place-items-center rounded-tiny border border-[var(--pg-ly-line)] bg-card">{isFolded ? '+' : '−'}</span>
            </button>
          )}
        </div>
      </div>,
    )
    live.forEach(({ item: v, leaving }, j) => cells.push(<Version key={v.key} v={v} w={w} map={map} row={row + j} selected={props.selected} onSelect={props.onSelect} onOpen={props.onOpen} cellRef={ref(v.key)} now={now}
      motion={leaving ? undefined : versionIn(w, v, j)} move={moves.of(v.key)} leaving={leaving} dot={cardsIn.dot(v.key)} />))
    row += span
  })
  // A card a kind of the fine resources, under the workloads: a few of its names, and the button that lists them all.
  for (const g of kindGroups(map.others)) {
    const key = groupKey(g.kind)
    const move = moves.of(key)
    const all = (): void => props.onKind(g.kind)
    cells.push(
      <div key={key} ref={ref(key)} style={{ gridColumn: 2, gridRow: row }}>
        <div data-move={key} className={cn('relative z-[1]', move.className)} style={move.style}>
          <Card id={key} kind={g.kind} badges={[]} name={o('argo.map.group', { n: g.nodes.length, kind: g.kind })} tone="ok" trouble={false} selected={false} onSelect={all} motion={cardIn(key)} dot={cardsIn.dot(key)}
            band={<GroupBand nodes={g.nodes} />}
            foot={footOf([{ icon: <span aria-hidden="true">›</span>, label: o('argo.map.group_all'), onClick: all, testId: 'argo-map-group-all' }])} />
        </div>
      </div>,
    )
    row++
  }
  const olds = moves.of('#olds')
  return (
    <PodIn.Provider value={podMotion(podsIn, moves)}>
    {/* It scrolls across only (a narrow window): a card moving, or words rolling in, near its end would otherwise flash a
        scrollbar where scrollbars show, and narrow the columns a moment. */}
    <div className="overflow-x-auto overflow-y-hidden pb-1">
      {/* `content-start`: a height held while cards come up into it (`moves.hold`) is left empty below, the rows as they are. */}
      <div ref={box} className="relative grid min-w-[700px] grid-cols-3 content-start items-start gap-x-9 gap-y-4" style={{ minHeight: moves.hold }} data-testid="argo-map-tree">
        <svg ref={svg} className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" aria-hidden="true">
          {paths.map((p) => (
            <g key={p.key} data-wire={p.ends} data-bad={p.bad || undefined} className={p.leaving ? 'pg-sls-fade-out' : p.gone ? 'pg-wire-out' : p.fresh ? 'pg-wire-in' : undefined}>
              <path d={p.d} fill="none" strokeWidth={1.2} strokeDasharray="4 3" className={p.bad ? 'stroke-destructive' : 'stroke-muted-foreground/60'} />
              <polygon points={p.arrow} className={p.bad ? 'fill-destructive' : 'fill-muted-foreground/70'} />
            </g>
          ))}
        </svg>
        <div ref={ref(APP_KEY)} style={{ gridColumn: 1, gridRow: 1 }}>
          <Card id={APP_KEY} kind={o('argo.map.app')} badges={[app.sync ? o(`argo.state_${app.sync}` as never) : null]} name={app.name}
            tone={rolling(map).length > 0 ? 'busy' : toneOf(app.health)} trouble={map.trouble.size > 0} selected={false} motion={cardIn(APP_KEY)} dot={cardsIn.dot(APP_KEY)}
            band={<Band pods={map.pods} map={map} selected={props.selected} onSelect={props.onSelect} />}
            foot={footOf([
              { icon: ActionIcon.refresh, label: o('argo.act.refresh'), onClick: props.onRefresh, testId: 'argo-map-refresh' },
              ...(canSyncApp ? [{ icon: ActionIcon.sync, label: o('argo.act.sync_app'), onClick: props.onSyncApp, testId: 'argo-map-sync-app' }] : []),
            ])} />
        </div>
        {cells}
        <div style={{ gridColumn: 3, gridRow: row }}>
          <div data-move="#olds" className={olds.className} style={olds.style}>
            <Fold open={open === 'olds'} onToggle={() => setOpen(open === 'olds' ? null : 'olds')} testId="argo-map-olds"
              label={map.olds > 0 ? o('argo.map.olds', { n: map.olds }) : null}
              items={map.workloads.filter((w) => w.olds.length > 0).map((w) => `${w.node.name}：${w.olds.map((n) => (n.revision ? o('argo.map.version', { n: n.revision }) : n.name)).join('、')}`)} />
          </div>
        </div>
      </div>
    </div>
    </PodIn.Provider>
  )
}

/** A wire as drawn: `fresh` (drawn anew) fades in, one to a version `leaving` fades out with it. */
interface Wire { d: string; arrow: string; /** `from>to`: the two cards it joins. */ ends: string; key: string; bad: boolean; leaving: boolean; fresh: boolean; gone?: boolean }

function Version(props: { v: MapVersion; w: MapWorkload; map: AppMap; row: number; selected: string | null; onSelect(key: string): void; onOpen(key: string, tab: 'logs' | 'events'): void; cellRef(el: HTMLElement | null): void; now: number
  /** Its entrance; its slide when the layout moved it; leaving (scaled to nothing): it fades out where it stands. */
  motion?: RowMotion; move: RowMotion; leaving: boolean; dot: string }): ReactElement {
  const { v, map } = props
  const caps = useCaps()
  const canLogs = allowed(caps, 'argocd_logs')
  // Pods held directly have no version of their own: the events are a pod's.
  const canEvents = allowed(caps, 'argocd_events', v.node?.kind ?? 'Pod') // i18n-ignore: a resource kind
  const tone = podsTone(v.pods, map)
  const trouble = v.node ? map.trouble.has(v.key) : tone === 'bad'
  const label = v.node ? (v.node.revision ? o('argo.map.version', { n: v.node.revision }) : v.node.kind) : o('argo.map.pods_direct')
  // A version without a node of its own (pods a workload owns directly) opens its first pod.
  const target = v.node ? v.key : v.pods[0] ? keyOf(v.pods[0]) : null
  return (
    <div ref={props.cellRef} style={{ gridColumn: 3, gridRow: props.row }}>
      {/* Leaving, it answers nothing; it keeps its place (and stays what its pods are measured from). */}
      <div data-move={v.key} inert={props.leaving} className={cn('relative z-[1]', props.leaving ? 'pg-leave' : props.move.className)} style={props.leaving ? undefined : props.move.style}>
        <Card id={v.key} kind={label} badges={[v.node?.createdAt ? ago(v.node.createdAt, props.now) : null]} name={v.node?.name ?? props.w.node.name} tone={tone} trouble={trouble}
          selected={props.selected === v.key} onSelect={target ? () => props.onSelect(target) : undefined} motion={props.motion} dot={props.dot}
          band={<Band pods={v.pods} map={map} selected={props.selected} onSelect={props.onSelect} squares />}
          foot={footOf([
            ...(canLogs ? [{ icon: LOG_ICON, label: o('argo.node.tab_logs'), disabled: !target || v.pods.length === 0, onClick: () => target && props.onOpen(target, 'logs'), testId: 'argo-map-open-logs' }] : []),
            // Its events are those of what the card opens: the version's own node, or its first pod.
            ...(canEvents ? [{ icon: EVENT_ICON, label: o('argo.node.tab_events'), disabled: !target, onClick: () => target && props.onOpen(target, 'events'), testId: 'argo-map-open-events' }] : []),
          ])} />
      </div>
    </div>
  )
}

/** A kind's card's middle: all fine, and its first names (the rest counted). */
function GroupBand(props: { nodes: ArgoTreeNode[] }): ReactElement {
  const first = props.nodes.slice(0, 2)
  return (
    <span className="mt-1.5 flex min-w-0 flex-col gap-1.5" data-testid="argo-map-group-band">
      <span className="flex items-center gap-1.5 text-[11.5px] text-success"><span className="h-1.5 w-1.5 rounded-round bg-success" aria-hidden="true" />{o('argo.map.group_fine')}</span>
      <span className="flex min-w-0 items-center gap-1 text-[11.5px]">
        {first.map((n) => <span key={keyOf(n)} className="min-w-0 max-w-[45%] truncate rounded-tiny bg-[var(--pg-ly-well)] px-1.5 py-px text-muted-foreground" title={n.name}>{n.name}</span>)}
        {props.nodes.length > first.length && <span className="shrink-0 text-muted-foreground">+{props.nodes.length - first.length}</span>}
      </span>
    </span>
  )
}

function Fold(props: { label: string | null; items: string[]; open: boolean; onToggle(): void; dot?: boolean; testId: string }): ReactElement | null {
  // The list opens downward and fades out when it closes.
  const list = useLeave(props.open)
  const moved = useEntrance(props.open)
  if (props.label === null) return null
  return (
    <div data-testid={props.testId}>
      <button type="button" aria-expanded={props.open} onClick={props.onToggle} className="flex items-center gap-1.5 px-1 py-0.5 text-left text-[12.5px] text-muted-foreground hover:text-foreground">
        {props.dot && <span className="h-2 w-2 rounded-round bg-success" aria-hidden="true" />}<Tick value={props.label} />
      </button>
      {list.shown && <ul className={cn('mt-1 px-1 text-[12.5px] text-muted-foreground', list.leaving ? 'pg-leave' : moved && 'pg-ly-open')}>{props.items.map((item) => <li key={item} className="break-all">{item}</li>)}</ul>}
    </div>
  )
}

function Rows(props: ViewProps & { onResources(): void }): ReactElement {
  const { map } = props
  const caps = useCaps()
  const canSync = allowed(caps, 'argocd_sync_resource')
  const look = useContext(Look)
  const box = useRef<HTMLDivElement>(null)
  // Rows rise one after another on first sight and pods pop in; one new on a re-read pops in (in turn with the others
  // new with it), and a mark whose state changed pulses; what a filter or the search gives back does nothing. What the
  // layout moved (a row, a square the others closed up on) slides there.
  const rowsIn = useListMotion('argo-map-rows', map.workloads.map((w) => keyOf(w.node)), (key) => { const w = props.full.workloads.find((one) => keyOf(one.node) === key); return w && rowTone(w, props.full) }, props.full.workloads.map((w) => keyOf(w.node)))
  const podsIn = useListMotion('argo-map-row-pods', podKeys(map), (key) => podTone(props.full, key), props.full.pods.map(keyOf))
  const moves = useMoves(box)
  return (
    <PodIn.Provider value={podMotion(podsIn, moves)}>
    <div ref={box} className="relative flex max-w-[880px] flex-col gap-3" data-testid="argo-map-rows">
      {map.workloads.map((w) => {
        const key = keyOf(w.node)
        const trouble = map.trouble.has(key)
        const pods = w.versions.flatMap((v) => v.pods)
        const rev = newest(w)
        const path = [rev ? o('argo.map.version', { n: rev }) : kindLabel(w.node), tn('ops.argo.map.pods_n', pods.length)].join('，')
        // The row stands for its versions too: a pod restarted works on its version.
        const keys = [key, ...w.versions.map((v) => v.key)]
        const working = keys.some((one) => look.working.has(one))
        const ended = keys.map((one) => look.ended.get(one)).find(Boolean)
        const enter = rowsIn.row(key)
        const move = moves.of(key)
        const hit = look.hits.has(key)
        const current = look.current === key
        return (
          // What moves when the layout does; the row's entrance stays on the row, which is positioned working or not, so
          // the squares in it are measured from the same place either way.
          <div key={key} data-move={key} className={cn('relative', move.className)} style={move.style}>
          <div role="button" tabIndex={0} onClick={() => props.onSelect(key)} onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); props.onSelect(key) } }}
            data-testid="argo-map-node" data-key={key} data-trouble={trouble || undefined} data-working={working || undefined} data-ended={ended} data-find={current ? 'current' : hit ? 'hit' : undefined} aria-current={current || undefined} aria-pressed={props.selected === key} style={enter.style}
            className={cn(enter.className, BELOW_PINS, 'relative grid w-full cursor-pointer grid-cols-[1fr_auto] items-center gap-3 rounded-card border bg-card px-[18px] py-4 text-left outline-none transition-[color,background-color,border-color,opacity] duration-200 focus-visible:ring-2 focus-visible:ring-ring',
              working && 'pg-working overflow-hidden', current ? 'pg-card-current' : hit && 'pg-card-match', look.dim && !look.lit.has(key) && 'opacity-55',
              props.selected === key ? 'border-foreground' : trouble ? 'border-destructive/55' : 'border-transparent hover:border-[var(--pg-ly-line)]')}>
            <span className="min-w-0">
              {/* An action's end shows on the row's mark: a ring on a row this wide would lurch. */}
              <span className="flex items-center gap-2 text-sm font-semibold"><Mark tone={rowTone(w, map)} className={cn(ended, rowsIn.dot(key))} /><span className="truncate">{w.node.name}</span></span>
              <span className="mt-0.5 block text-[12.5px] text-muted-foreground"><Tick value={path} /></span>
            </span>
            <span className="flex items-center gap-3">
              <Pods pods={pods} map={map} selected={props.selected} onSelect={props.onSelect} className="max-w-[260px] justify-end" />
              <span className="flex">
                {restartable(caps, w.node.kind) && <button type="button" title={o('argo.act.do_restart')} aria-label={o('argo.act.ask_restart', { name: w.node.name })} onClick={(event) => { event.stopPropagation(); props.onAct('restart', w.node) }}
                  className="grid h-7 w-7 place-items-center rounded-tip text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground">{ActionIcon.restart}</button>}
                {canSync && <button type="button" title={o('argo.act.do_sync')} aria-label={o('argo.act.ask_sync', { name: w.node.name })} onClick={(event) => { event.stopPropagation(); props.onAct('sync', w.node) }}
                  className="grid h-7 w-7 place-items-center rounded-tip text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground">{ActionIcon.sync}</button>}
              </span>
            </span>
          </div>
          </div>
        )
      })}
      {(map.others.length > 0 || map.olds > 0) && (
        <p className="px-1 text-[12.5px] text-muted-foreground">
          {o('argo.map.rest', { others: map.others.length, olds: map.olds })}{' '}
          <button type="button" className="text-foreground underline underline-offset-[3px]" onClick={props.onResources}>{o('argo.map.see_resources')}</button>
        </p>
      )}
    </div>
    </PodIn.Provider>
  )
}
