// A resource of the app opened from the relationship view: a centred sheet with its summary and manifest, its Kubernetes
// events and, for a pod, its log. A pod's containers are read live (argocd_pod); everything else comes from the tree.
import { useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode, type RefObject } from 'react'
import { CheckCircle2, Copy as CopyIcon, Search, WrapText, X, XCircle } from 'lucide-react'

import { askToLeave, lineAt, notify, SlideMark, useFindDrop, useModalFocus, useThumb } from '../components/page'
import { getLanguage, tn, tx } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { ActionIcon, type ArgoAction } from './ArgoActions'
import { ArgoPodLogs } from './ArgoPodLogs'
import { ArgoStateIcon } from './ArgoStateIcon'
import { toneOf } from './argoTree'
import { allowed, guarded, restartable, useCaps } from './capabilities'
import { useClosing, useEntrance, useLeaving, useListMotion, useMoves } from './motion'
import { toYaml } from './yaml'
import { findMatches } from '../lib/textFind'
import { argoEvents, argoLinks, argoManifest, argoPod, errorText, type ArgoContainer, type ArgoEvent, type ArgoLink, type ArgoPodDetail, type ArgoResource, type ArgoTreeNode, type Place } from './opsApi'
import { o } from './ops.strings'
import { WORKLOAD_KINDS } from './originApi'
import { ago, ProblemNote, SlowRead, useNow, useSlowRead } from './parts'
import { PodOrigin } from './PodOrigin'
import { asksGrafana, fillsArgo, GrafanaEndLine, useGrafanaEnds } from './PodGrafanaEnd'
import type { GrafanaEnd } from './opsApi'
import { PodLogsButton } from './PodLogsButton'
import { TriageButton, TriageCard, useTriage } from '../agentTasks/Triage'
import { POD_DRAFTS, POD_PAGED } from '../agentTasks/words'
import { WorkloadLine } from './WorkloadLine'

// 概要 holds the summary rows and, under them, the manifest.
type Tab = 'summary' | 'events' | 'logs'
type Loaded<T> = { state: 'loading' } | { state: 'ok'; value: T } | { state: 'error'; error: unknown }

const SHORT: Record<string, string> = { Pod: 'POD', ReplicaSet: 'RS', Deployment: 'DEP', Rollout: 'RO', StatefulSet: 'STS', DaemonSet: 'DS', Service: 'SVC', Secret: 'SEC', ConfigMap: 'CM', Job: 'JOB' }

/** Copies `text`: the word 复制, or (as Argo CD's NAME / NAMESPACE rows) a copy icon. */
function Copy(props: { text: string; icon?: boolean }): ReactElement {
  return (
    <button type="button" aria-label={props.icon ? o('argo.node.copy') : undefined} title={props.icon ? o('argo.node.copy') : undefined}
      className={cn('rounded-tiny text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground', props.icon ? 'p-1' : 'px-1 text-[11.5px]')}
      onClick={() => { void navigator.clipboard?.writeText(props.text).then(() => notify('success', o('argo.logs.copied')), (e: unknown) => notify('error', errorText(e))) }}>
      {props.icon ? <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" /> : o('argo.node.copy')}</button>
  )
}

function Row(props: { id: string; label: string; children?: ReactNode }): ReactElement {
  return (
    <div className="contents" data-testid="argo-node-row" data-row={props.id}>
      <dt className="border-b border-[var(--pg-ly-line)] py-2.5 pr-3 text-xs text-muted-foreground">{props.label}</dt>
      <dd className="flex min-h-[41px] min-w-0 flex-wrap items-center gap-2 break-all border-b border-[var(--pg-ly-line)] py-2 text-sm">{props.children}</dd>
    </div>
  )
}

/** Argo CD's time: `MM/DD/YYYY HH:mm:ss (3 days ago)`, always MYT (UTC+8) whatever the Mac's time zone. */
function stamp(at: string, now: number): string {
  const d = new Date(Date.parse(at) + 8 * 3_600_000)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} (${ago(at, now)})`
}

const hi = (text: ReactNode, title?: string): ReactElement => <span className={cn('font-semibold text-foreground', title && 'cursor-help underline decoration-dotted underline-offset-2')} title={title}>{text}</span>

/** One container as Argo CD's CONTAINER STATE says it (application-node-info.tsx RenderContainerState). */
function ContainerState(props: { c: ArgoContainer; now: number; style?: CSSProperties; className?: string; /** Grafana's record of its last end. */ end?: GrafanaEnd }): ReactElement {
  const { c } = props
  const fills = fillsArgo(c, props.end)
  const gap = getLanguage() === 'en' ? ' ' : ''
  const state = hi(o(`argo.node.c_${c.state}`))
  const bad = (c.state === 'terminated' && c.exitCode !== null && c.exitCode !== 0) || (c.last !== null && c.last !== undefined && c.last.exitCode !== null && c.last.exitCode !== 0)
  return (
    <div className={cn('flex min-w-0 flex-col gap-0.5', props.className)} style={props.style} data-testid="argo-node-container">
      <div className="flex items-center gap-1 font-semibold">
        {c.state === 'running' ? <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden="true" /> : bad && <XCircle className="h-3.5 w-3.5 text-destructive" aria-hidden="true" />}{c.name}
      </div>
      <div className="text-[12.5px] text-muted-foreground">
        {c.reason ? tx('ops.argo.node.c_is_because', { state, reason: hi(c.reason, c.message ?? undefined) }) : tx('ops.argo.node.c_is', { state })}
        {c.exitCode !== null && c.exitCode !== undefined && <>{gap}{tx('ops.argo.node.c_exited', { code: hi(c.exitCode) })}</>}
        {gap}{tx('ops.argo.node.c_run', { started: hi(o(c.started ? 'argo.node.c_started' : 'argo.node.c_not_started')),
          ready: hi(o(c.reason === 'Completed' ? 'argo.node.c_end' : c.ready ? 'argo.node.c_ready' : 'argo.node.c_not_ready')) })}
        {/* CP UAT 2026-11-29: backing off now and how it last ended, side by side; what Kubernetes did not say is 未知. */}
        {c.reason === 'CrashLoopBackOff' && <div data-testid="argo-node-backoff">{tx('ops.argo.node.c_backoff', { n: hi(c.restarts) })}</div>}
        {c.last && <div data-testid="argo-node-last-end">{tx('ops.argo.node.c_last', {
          reason: c.last.reason ? hi(c.last.reason, c.last.message ?? undefined) : hi(o('argo.node.c_unknown')),
          code: hi(c.last.exitCode ?? o('argo.node.c_unknown')),
          when: hi(c.last.finishedAt ? ago(c.last.finishedAt, props.now) : o('argo.node.c_unknown')) })}{fills && o('argo.node.from_argo')}</div>}
        {fills && props.end && <GrafanaEndLine end={props.end} />}
      </div>
    </div>
  )
}

/** Argo CD's rows a kind's live manifest adds (Service, ReplicaSet, Gateway, CronJob); a Pod's come from argocd_pod. */
function liveRows(node: ArgoTreeNode, live: unknown, healthy: boolean, now: number): ReactElement[] {
  const m = (live ?? {}) as { spec?: Record<string, unknown>; status?: Record<string, unknown> }
  const spec = m.spec ?? {}
  const status = m.status ?? {}
  if (node.kind === 'Service') {
    const ingress = ((status.loadBalancer as { ingress?: { hostname?: string; ip?: string }[] } | undefined)?.ingress ?? []).map((i) => i.hostname || i.ip)
    return [<Row key="type" id="type" label={o('argo.node.svc_type')}>{String(spec.type ?? '')}</Row>, <Row key="hostnames" id="hostnames" label={o('argo.node.hostnames')}>{ingress.join(', ')}</Row>]
  }
  if (node.kind === 'ReplicaSet') {
    return [<Row key="replicas" id="replicas" label={o('argo.node.replicas')}>{`${Number(spec.replicas) || 0}/${Number(status.readyReplicas) || 0}/${Number(status.replicas) || 0}`}</Row>]
  }
  if (node.kind === 'Gateway' && node.group === 'gateway.networking.k8s.io') {
    return [<Row key="hostnames" id="hostnames" label={o('argo.node.hostnames')}>{((status.addresses as { value?: string }[] | undefined) ?? []).map((a) => a.value).join(', ')}</Row>]
  }
  if (node.kind === 'CronJob' && node.group === 'batch') {
    const success = typeof status.lastSuccessfulTime === 'string' ? status.lastSuccessfulTime : null
    const scheduled = typeof status.lastScheduleTime === 'string' ? status.lastScheduleTime : null
    return [
      ...(success ? [<Row key="last_successful" id="last_successful" label={o('argo.node.last_successful')}>{stamp(success, now)}</Row>] : []),
      ...(scheduled && (!healthy || !success) ? [<Row key="last_scheduled" id="last_scheduled" label={o('argo.node.last_scheduled')}>{stamp(scheduled, now)}</Row>] : []),
    ]
  }
  return []
}

/** The log of one of a ReplicaSet's or workload's pods, picked from chips (a broken one first). A pod new while the sheet
 *  is open pops in among them (in turn with the others new with it), one gone fades out where it stood, the rest slide
 *  to their places, and a chip's mark pulses when its pod's state changed. */
function PodsLogs(props: { place: Place; app: string; pods: ArgoTreeNode[] }): ReactElement {
  const ordered = [...props.pods].sort((a, b) => Number(toneOf(b.health) === 'bad') - Number(toneOf(a.health) === 'bad'))
  const [pick, setPick] = useState(ordered[0]?.name ?? '')
  const pod = ordered.find((p) => p.name === pick) ?? ordered[0]
  const chips = useLeaving(ordered, (p) => p.name)
  const chipsIn = useListMotion('argo-node-pod-chips', ordered.map((p) => p.name), (name) => toneOf(ordered.find((p) => p.name === name)?.health ?? ''))
  const row = useRef<HTMLDivElement>(null)
  const moves = useMoves(row)
  if (!pod) return <p className="text-sm text-muted-foreground">{o('argo.no_pods')}</p>
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2.5">
      {/* Shown with one pod too, so the log under it does not move when a restart brings a second. */}
      {chips.length > 0 && (
        <div ref={row} role="radiogroup" aria-label={o('argo.pod')} className="relative flex flex-wrap gap-1.5" data-testid="argo-node-pod-pick">
          {chips.map(({ item: p, leaving }) => {
            // On first sight they come with the sheet; only a pod new while it is open pops in.
            const enter = chipsIn.row(p.name)
            const fresh = enter.className === 'pg-item-new'
            const move = moves.of(p.name)
            return (
              <button key={p.name} type="button" role="radio" aria-checked={p.name === pod.name} onClick={() => setPick(p.name)} data-move={p.name} inert={leaving}
                style={leaving ? undefined : { ...(fresh ? enter.style : undefined), ...move.style }}
                className={cn(leaving ? 'pg-leave' : cn(fresh && 'pg-pod-in', move.className), 'inline-flex max-w-full items-center gap-1.5 rounded-round border px-2.5 py-[3px] font-mono text-[11.5px]', p.name === pod.name ? 'border-foreground bg-card text-foreground' : 'border-[var(--pg-ly-line)] text-muted-foreground hover:text-foreground')}>
                <span className={cn('h-1.5 w-1.5 shrink-0 rounded-round', DOT[toneOf(p.health)], chipsIn.dot(p.name))} aria-hidden="true" /><span className="truncate">{p.name}</span>
              </button>
            )
          })}
        </div>
      )}
      <ArgoPodLogs key={pod.name} place={props.place} app={props.app} pod={{ name: pod.name, namespace: pod.namespace, health: pod.health }} fill />
    </div>
  )
}

function DrawerAction(props: { icon: ReactNode; onClick(): void; children: ReactNode; testId: string }): ReactElement {
  return (
    <button type="button" onClick={props.onClick} data-testid={props.testId}
      className="inline-flex min-w-0 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-muted-foreground/60 hover:text-foreground">
      {props.icon}<span className="truncate">{props.children}</span>
    </button>
  )
}

const DOT: Record<string, string> = { ok: 'bg-success', busy: 'bg-sky-500', bad: 'bg-destructive' }
const NO_ANCHOR = { current: null }

export function ArgoNodeDrawer(props: { place: Place; app: string; node: ArgoTreeNode
  /** Its entry in the app's resources when Argo CD manages it directly (its sync STATUS and HEALTH). */
  managed?: ArgoResource | null; owner: ArgoTreeNode | null; workload: ArgoTreeNode | null; pods: ArgoTreeNode[]; trouble: boolean; initialTab?: 'logs' | 'events'; onAct(action: ArgoAction, node: ArgoTreeNode): void; onClose(): void
  /** An action on this node, or on what holds it, as its card shows it (the card is under the scrim). */
  working?: boolean; ended?: 'pg-done' | 'pg-fail'
  /** Its node went away: the sheet fades out on what it showed. */
  leaving?: boolean
  /** Shown inside another sheet (the kind sheet's right side): no scrim, no × and no focus trap of its own. */
  embedded?: boolean }): ReactElement {
  const { node } = props
  const isPod = node.kind === 'Pod'
  // Pod 为什么挂: an AI read-only run on this pod; its card at the top of 概要.
  const podTarget = isPod ? { site: props.place.site, env: props.place.env, name: node.name, detail: props.app } : null
  const triage = useTriage('pod', podTarget)
  // What this place gives for a resource of this kind: a tab, a section or a button it does not give is not drawn, and
  // its read is never asked.
  const caps = useCaps()
  const canEvents = allowed(caps, 'argocd_events', node.kind)
  const canLogs = allowed(caps, 'argocd_logs')
  const canManifest = allowed(caps, 'argocd_manifest', node.kind)
  const canLinks = allowed(caps, 'argocd_links')
  const canRestartPod = allowed(caps, 'argocd_restart_pod')
  const canSync = allowed(caps, 'argocd_sync_resource')
  const [chosen, setTab] = useState<Tab>(() => ((props.initialTab === 'events' && canEvents) || (props.initialTab === 'logs' && canLogs) ? props.initialTab : 'summary'))
  // A ReplicaSet or a workload has a log too: its pods'.
  const tabs: Tab[] = ['summary', ...(canEvents ? ['events' as const] : []), ...(canLogs && (isPod || props.pods.length > 0) ? ['logs' as const] : [])]
  // A tab this place no longer gives (the token ran out, a feature went away) is not shown, nor its reads kept on.
  const tab: Tab = tabs.includes(chosen) ? chosen : 'summary'
  // A tab's content crossfades in when a tab is changed here (on opening, the sheet itself rises in).
  const swapped = useEntrance(tab)
  const [pod, setPod] = useState<Loaded<ArgoPodDetail>>({ state: 'loading' })
  const [events, setEvents] = useState<Loaded<ArgoEvent[]>>({ state: 'loading' })
  // Read the first time 概要 shows, once while the sheet is open (going back to it shows what was read), and again when
  // the map is read again.
  const [manifest, setManifest] = useState<Loaded<string>>({ state: 'loading' })
  // What the platform hid in it (said beside the manifest's own keys, never part of it).
  const [hid, setHid] = useState({ masked: false, envHidden: false })
  const [live, setLive] = useState<unknown>(null)
  // Argo CD leaves LINKS out when they could not be read.
  const [links, setLinks] = useState<ArgoLink[] | null>(null)
  const [manifestWanted, setManifestWanted] = useState(tab === 'summary')
  if (tab === 'summary' && !manifestWanted) setManifestWanted(true)
  const panel = useRef<HTMLElement>(null)
  const now = useNow()
  // Closing fades the sheet out (Escape, the scrim, ×), as its node going away does; meanwhile nothing in it answers.
  const closing = useClosing(props.onClose)
  const leaving = closing.leaving || props.leaving === true
  const close = closing.close
  // It takes the focus as it opens (its × button) and gives it back to what opened it.
  useModalFocus(props.embedded ? NO_ANCHOR : panel, close)
  // ⌘F (Ctrl+F) goes to the find of the tab shown (概要's manifest, 日志's log; 事件 has none), while it is the popup on top.
  useEffect(() => {
    const key = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'f') return
      // A popup left open on a hidden pane (kept mounted, inert) is not on top: the same filter as useModalFocus.
      const modals = [...document.querySelectorAll('[aria-modal="true"]')].filter((m) => !m.closest('[inert], [hidden], .hidden, [data-shown="false"]'))
      if (!panel.current || !modals[modals.length - 1]?.contains(panel.current)) return
      event.preventDefault()
      const find = panel.current?.querySelector<HTMLInputElement>('[data-testid="argo-node-tab-body"] input[type="search"]')
      find?.focus()
      find?.select()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
  const tabsRef = useRef<HTMLElement>(null)
  // Measured again when the events' count arrives (it widens 事件 and moves the tabs after it) or a tab comes or goes.
  const thumb = useThumb(tabsRef, '[aria-selected="true"]', `${tab}/${tabs.length}/${events.state === 'ok' ? events.value.length : ''}`)
  // The events rise in when they arrive, and one new on a re-read (the tree is read again under the sheet) pops in;
  // a pod's containers rise in when they are read.
  const eventKeys = events.state === 'ok' ? events.value.map((e) => `${e.reason}|${e.first ?? ''}|${e.message}`).map((key, i, all) => (all.indexOf(key) === i ? key : `${key}#${i}`)) : []
  const eventsIn = useListMotion(events.state === 'error' ? 'argo-node-events:problem' : 'argo-node-events', eventKeys) // i18n-ignore: a list's id, not words
  const containersIn = useListMotion('argo-node-containers', pod.state === 'ok' ? pod.value.containers.map((c) => c.name) : [])
  // A read that failed swaps its problem in for the loading line (a tab opened on one already there comes with the tab).
  const eventsArrived = useEntrance(events.state)
  const podArrived = useEntrance(pod.state)
  // A read that waits long behind the shared pace (PLAN D16b) says so at the top of its tab: 概要's reads (the pod, the
  // manifest, the workload's state) and 事件's apart, so a tab whose reads are in says nothing. Only a read with nothing
  // yet to show is tracked: a re-read (the map read again under the sheet) keeps what was read in place.
  const [summarySlow, summaryTrack] = useSlowRead()
  const [eventsSlow, eventsTrack] = useSlowRead()
  const grafanaEnds = useGrafanaEnds(node.namespace, node.name, isPod && pod.state === 'ok' && pod.value.containers.some(asksGrafana))
  useEffect(() => {
    if (!isPod) return
    const read = guarded(caps, 'argocd_pod', undefined, () => argoPod(props.place, props.app, node.name, node.namespace))
    void (pod.state === 'loading' ? summaryTrack(read) : read).then((value) => setPod({ state: 'ok', value })).catch((error) => setPod({ state: 'error', error }))
  }, [props.place, props.app, node.name, node.namespace, isPod, caps, summaryTrack]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!canEvents) return
    const read = argoEvents(props.place, props.app, node)
    void (events.state === 'loading' ? eventsTrack(read) : read).then((value) => setEvents({ state: 'ok', value })).catch((error) => setEvents({ state: 'error', error }))
  }, [props.place, props.app, node, canEvents, eventsTrack]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!manifestWanted) return
    const read = canManifest ? argoManifest(props.place, props.app, node) : null
    if (read) void (manifest.state === 'loading' ? summaryTrack(read) : read).then((value) => {
      const { masked, envHidden, ...shown } = value as Record<string, unknown>
      setLive(shown); setHid({ masked: masked === true, envHidden: envHidden === true }); setManifest({ state: 'ok', value: toYaml(shown) })
    }).catch((error) => setManifest({ state: 'error', error }))
    if (canLinks) argoLinks(props.place, props.app, node).then(setLinks, () => setLinks(null))
  }, [props.place, props.app, node, manifestWanted, canManifest, canLinks, summaryTrack]) // eslint-disable-line react-hooks/exhaustive-deps
  const tone = props.trouble ? 'bad' : toneOf(node.health)
  const managed = props.managed ?? null
  const healthWord = (h: string): string => o(`argo.state_${h}` as never)
  // Older Penguin answers had no readiness gates
  const podGone = isPod && pod.state === 'error' && (pod.error as { code?: string } | null)?.code === 'NOT_FOUND'
  const gatesFalse = isPod && pod.state === 'ok' ? pod.value.readinessGatesFalse ?? [] : []
  const gatesMissing = isPod && pod.state === 'ok' ? pod.value.readinessGatesMissing ?? [] : []
  const warnings = events.state === 'ok' ? events.value.filter((e) => e.kind === 'Warning').length : 0
  const inner = (
    <>
        {/* The work on it: a moving light on the head while it runs, its end on the kind's mark. */}
        <header className={cn('flex items-start gap-3 px-5 pt-4', props.working && 'pg-working relative overflow-hidden')} data-working={props.working || undefined}>
          <span className={cn('grid h-9 w-9 shrink-0 place-items-center rounded-control bg-[var(--pg-ly-well)] font-mono text-[10.5px] font-semibold text-muted-foreground', props.ended)} data-ended={props.ended} aria-hidden="true">{SHORT[node.kind] ?? node.kind.slice(0, 3).toUpperCase()}</span>
          <div className="min-w-0 flex-1">
            <p className="text-xs text-muted-foreground">{node.kind}{props.owner ? `，${o('argo.map.belongs', { what: `${props.owner.kind} ${props.owner.name}` })}` : ''}</p>
            <h2 className="flex items-center gap-2 break-all text-[15px] font-semibold"><span className="min-w-0">{node.name}</span><span className={cn('h-2 w-2 shrink-0 rounded-round', DOT[tone])} aria-hidden="true" /></h2>
          </div>
          {!props.embedded && <button type="button" data-pg-close="" aria-label={o('argo.node.close')} onClick={close} className="rounded-control p-1 text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-4 w-4" /></button>}
        </header>
        <div className="flex flex-wrap gap-1.5 px-5 pl-[68px] pt-2.5" data-testid="argo-node-actions">
          {isPod && <TriageButton kind="pod" running={triage.busy || triage.run?.status === 'running'} onClick={() => { setTab('summary'); triage.start() }} />}
          {/* Asked again once the pod is known gone (its window is then its life). */}
          {isPod && <PodLogsButton key={podGone ? 'gone' : 'here'} place={props.place} pod={node.name} service={props.workload?.name}
            startedAt={pod.state === 'ok' ? pod.value.startedAt ?? node.createdAt ?? null : node.createdAt ?? null} gone={podGone} />}
          {isPod && canRestartPod && <DrawerAction icon={ActionIcon.restart} onClick={() => props.onAct('restart_pod', node)} testId="argo-node-restart-pod">{o('argo.act.do_restart_pod')}</DrawerAction>}
          {!isPod && restartable(caps, node.kind) && <DrawerAction icon={ActionIcon.restart} onClick={() => props.onAct('restart', node)} testId="argo-node-restart">{o('argo.act.do_restart')}</DrawerAction>}
          {props.workload && canSync && <DrawerAction icon={ActionIcon.sync} onClick={() => props.onAct('sync', props.workload!)} testId="argo-node-sync">
            {props.workload === node ? o('argo.act.do_sync') : o('argo.act.sync_named', { name: props.workload.name })}</DrawerAction>}
        </div>
        <nav ref={tabsRef} role="tablist" className="relative mt-3 flex gap-1 border-b border-[var(--pg-ly-line)] px-5">
          {/* The chosen tab's underline slides to it. */}
          <SlideMark thumb={thumb} className="absolute -bottom-px left-0 h-0.5 bg-foreground" />
          {tabs.map((one) => (
            <button key={one} type="button" role="tab" aria-selected={tab === one} onClick={() => setTab(one)} data-testid={`argo-node-tab-${one}`}
              className={cn('-mb-px rounded-tip border-b-2 px-3 py-2 text-[13px] font-medium outline-none focus-visible:bg-[var(--pg-ly-well)]', tab === one ? cn('text-foreground', thumb ? 'border-transparent' : 'border-foreground') : 'border-transparent text-muted-foreground hover:text-foreground')}>
              {o(`argo.node.tab_${one}`)}
              {one === 'events' && events.state === 'ok' && events.value.length > 0 && <span className={cn('ml-1.5 text-[11px]', warnings > 0 ? 'text-warning' : 'text-muted-foreground')}>{events.value.length}</span>}
            </button>
          ))}
        </nav>
        {/* The log hands the height down to its own box, which alone scrolls: its toolbar stays under the tabs. 概要 grows
            with the manifest and scrolls as one; the manifest's toolbar sticks at its top. */}
        <div key={tab} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-4">
          {/* What swaps in is inside the scroll box, not the box itself. */}
          <div className={cn(swapped && 'pg-swap-in', tab === 'logs' && 'flex min-h-0 flex-1 flex-col', tab === 'summary' && 'flex shrink-0 grow flex-col')} data-testid="argo-node-tab-body">
          <SlowRead seconds={tab === 'summary' ? summarySlow : tab === 'events' ? eventsSlow : null} className="mb-3" />
          {tab === 'summary' && <>
            {isPod && <TriageCard kind="pod" className="mb-4" target={podTarget} triage={triage} drafts={canRestartPod ? POD_DRAFTS : POD_DRAFTS.filter((one) => one !== 'restart_pod')} paged={POD_PAGED}
              where={{ place: props.place, app: props.app, images: [...node.images].sort() }}
              onDraft={(draft) => { if (draft.action === 'restart_pod') props.onAct('restart_pod', node) }} />}
            {WORKLOAD_KINDS.includes(node.kind) && <WorkloadLine place={props.place} app={props.app} node={node} track={summaryTrack} />}
            {gatesFalse.length + gatesMissing.length > 0 ? (
              <div role="note" className="mb-3 rounded-card border border-warning/40 bg-warning/10 px-3 py-2 text-[12.5px]" data-testid="argo-node-gates">
                <p className="font-semibold">{o('argo.node.gates_title')}</p>
                <ul className="list-disc pl-5">
                  {gatesFalse.length > 0 && <li>{tn('ops.argo.node.gates_false', gatesFalse.length, { names: gatesFalse.map((g) => `"${g}"`).join(', ') })}</li>}
                  {gatesMissing.length > 0 && <li>{tn('ops.argo.node.gates_missing', gatesMissing.length, { names: gatesMissing.map((g) => `"${g}"`).join(', ') })}</li>}
                </ul>
              </div>
            ) : null}
            {/* Argo CD's SUMMARY rows, in its order (application-node-info.tsx). */}
            <dl className="grid grid-cols-[minmax(104px,max-content)_minmax(0,1fr)]" data-testid="argo-node-summary">
              <Row id="kind" label={o('argo.node.kind')}>{node.kind}</Row>
              <Row id="name" label={o('argo.node.name')}><span className="font-mono text-[12.5px]">{node.name}</span><Copy text={node.name} icon /></Row>
              <Row id="namespace" label={o('argo.node.namespace')}><span className="font-mono text-[12.5px]">{node.namespace}</span>{node.namespace && <Copy text={node.namespace} icon />}</Row>
              {node.createdAt && <Row id="created" label={o('argo.node.created')}>{stamp(node.createdAt, now)}</Row>}
              {node.images.length > 0 && <Row id="images" label={o('argo.node.images')}>{[...node.images].sort().map((image) => <span key={image} className="rounded-tip bg-[var(--pg-ly-well)] px-2 py-0.5 font-mono text-xs" data-testid="argo-node-image">{image}</span>)}</Row>}
              {isPod && (pod.state === 'loading' ? <Row id="state" label={o('argo.node.state')}><span className="text-muted-foreground">{o('common.loading')}</span></Row>
                : pod.state === 'error' ? <Row id="state" label={o('argo.node.state')}><div className={cn('w-full rounded-card', podArrived && 'pg-swap-in')}><ProblemNote error={pod.error} place={props.place} /></div></Row>
                  : <>
                    <Row id="state" label={o('argo.node.state')}>{pod.value.state}</Row>
                    {pod.value.stateMessage && <Row id="state_details" label={o('argo.node.state_details')}>{pod.value.stateMessage}</Row>}
                    {pod.value.containers.length > 0 && <Row id="container_state" label={o('argo.node.container_state')}>
                      <div className="flex w-full flex-col gap-2.5 py-0.5">
                        {pod.value.containers.map((c, i) => <ContainerState key={`${c.name}#${i}`} c={c} now={now} end={grafanaEnds.find((e) => e.container === c.name)} className={containersIn.row(c.name).className} style={containersIn.row(c.name).style} />)}
                      </div>
                    </Row>}
                  </>)}
              {!isPod && live !== null && liveRows(node, live, (managed?.health || node.health) === 'Healthy', now)}
              {managed ? <>
                {!managed.hook && <Row id="status" label={o('argo.node.sync_status')}><span className="inline-flex items-center gap-1.5"><ArgoStateIcon state={managed.sync} />{healthWord(managed.sync)}</span></Row>}
                {managed.health && <Row id="health" label={o('argo.node.health')}><span className="inline-flex items-center gap-1.5"><ArgoStateIcon state={managed.health} />{healthWord(managed.health)}</span></Row>}
                {managed.health && managed.message && <Row id="health_details" label={o('argo.node.health_details')}>{managed.message}</Row>}
              </> : node.health && <Row id="health" label={o('argo.node.health')}><span className="inline-flex items-center gap-1.5"><ArgoStateIcon state={node.health} />{node.message || healthWord(node.health)}</span></Row>}
              {links && <Row id="links" label={o('argo.node.links')}>
                {links.map((link) => <button key={link.title} type="button" title={link.description || link.url} onClick={() => askToLeave(link.url)}
                  className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">{link.title}</button>)}
              </Row>}
            </dl>
            {isPod && <PodOrigin place={props.place} images={[...node.images].sort()} />}
            {canManifest && <Manifest place={props.place} live={manifest} hid={hid} />}
          </>}
          {tab === 'events' && (events.state === 'loading' ? <p className="text-sm text-muted-foreground">{o('common.loading')}</p>
            : events.state === 'error' ? <div className={cn('rounded-card', eventsArrived && 'pg-swap-in')}><ProblemNote error={events.error} place={props.place} /></div>
              : events.value.length === 0 ? <p className="text-sm text-muted-foreground" data-testid="argo-node-no-events">{o('argo.node.no_events')}</p>
                : <ul data-testid="argo-node-events">
                  {events.value.map((e, i) => (
                    <li key={eventKeys[i]} style={eventsIn.row(eventKeys[i]!).style} className={cn(eventsIn.row(eventKeys[i]!).className, 'grid grid-cols-[10px_minmax(0,1fr)_auto] gap-x-2.5 gap-y-0.5 border-b border-[var(--pg-ly-line)] py-2.5')} data-kind={e.kind}>
                      <span className={cn('row-span-2 mt-1.5 h-2 w-2 rounded-round', e.kind === 'Warning' ? 'bg-warning' : 'bg-success')} aria-hidden="true" />
                      <strong className="text-sm font-semibold">{e.reason}{e.count > 1 && <span className="ml-1.5 rounded-round bg-[var(--pg-ly-well)] px-1.5 text-[11px] font-normal text-muted-foreground">×{e.count}</span>}</strong>
                      <span className="whitespace-nowrap text-xs text-muted-foreground">{e.last ? ago(e.last, now) : ''}</span>
                      <p className="col-start-2 col-end-4 break-all text-[12.5px] text-muted-foreground">{e.message}</p>
                    </li>
                  ))}
                </ul>)}
          {tab === 'logs' && (isPod ? <ArgoPodLogs place={props.place} app={props.app} pod={{ name: node.name, namespace: node.namespace, health: node.health }} fill />
            : <PodsLogs place={props.place} app={props.app} pods={props.pods} />)}
          </div>
        </div>
    </>
  )
  if (props.embedded) return <div ref={panel as RefObject<HTMLDivElement>} className="flex min-h-0 flex-1 flex-col" data-testid="argo-node-view">{inner}</div>
  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-6 max-md:p-3" data-testid="argo-node-drawer">
      <div className={cn('pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]', leaving && 'pg-leave')} onClick={close} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={node.name} inert={leaving}
        className={cn('pg-sheet-in relative flex h-[min(960px,92vh,calc(100vh-48px))] w-[min(1280px,94vw,calc(100vw-48px))] flex-col overflow-hidden rounded-popup border border-[var(--pg-ly-line)] bg-card shadow-[var(--pg-shadow-popup)]', leaving && 'pg-leave')}>
        {inner}
      </section>
    </div>
  )
}

/** The part [from, to) of a line with its piece of every hit marked; the hit at `current` (hits counted from `first`) is
 *  brighter. A hit cut by the part's edge (key into value) keeps square corners there, so its pieces read as one. */
function marks(line: string, hits: Array<[number, number]>, from: number, to: number, first: number, current: number): ReactNode {
  const out: ReactNode[] = []
  let at = from
  hits.forEach(([start, end], k) => {
    if (end <= from || start >= to) return
    const s = Math.max(start, from)
    const e = Math.min(end, to)
    const on = first + k === current
    const square: CSSProperties = { ...(start < from && { borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }), ...(end > to && { borderTopRightRadius: 0, borderBottomRightRadius: 0 }) }
    out.push(line.slice(at, s), <mark key={s} data-current={on || undefined} style={square} className={cn('rounded-tiny text-inherit', on ? 'bg-yellow-300 text-black' : 'bg-yellow-400/35')}>{line.slice(s, e)}</mark>)
    at = e
  })
  out.push(line.slice(at, to))
  return out
}

/** The resource as it runs now, as YAML, read-only (Secret values masked by Penguin before they reach the page), with a
 *  find; under 概要's rows. It grows with its lines (or fills what is left), and its toolbar sticks under the tabs. */
function Manifest(props: { place: Place; live: Loaded<string>; hid: { masked: boolean; envHidden: boolean } }): ReactElement {
  const [wrap, setWrap] = useState(false)
  const [query, setQuery] = useState('')
  const [hit, setHit] = useState(0)
  // One picked from the list, the current one too: gone to again.
  const [pressed, setPressed] = useState(0)
  const box = useRef<HTMLPreElement>(null)
  const { place, live } = props
  const rows = live.state === 'ok' ? live.value.split('\n') : []
  const q = query.trim().toLowerCase()
  // Each line's hits, found on the whole line (one may run from a key into its value), and how many come before it.
  const found = rows.map((line) => (q ? findMatches(line, q, { matchCase: false, wholeWord: false }) : []))
  const before: number[] = []
  let total = 0
  for (const hits of found) {
    before.push(total)
    total += hits.length
  }
  const current = total === 0 ? -1 : ((hit % total) + total) % total
  const drop = useFindDrop({ query, total, current, onMove: (i) => { setHit(i); setPressed((n) => n + 1) }, hit: (i) => { const line = lineAt(before, i); return { at: line + 1, text: rows[line]!.trim() } } })
  useEffect(() => { box.current?.querySelector('mark[data-current]')?.scrollIntoView({ block: 'center' }) }, [current, query, pressed])
  // What was read swaps in for the loading line.
  const arrived = useEntrance(live.state)
  const part = (children: ReactNode): ReactElement => (
    <section aria-label={o('argo.node.manifest')} className="mt-6 flex shrink-0 grow flex-col gap-2.5">
      <h3 className="text-[13px] font-semibold">{o('argo.node.manifest')}</h3>
      {children}
    </section>
  )
  if (live.state === 'loading') return part(<p className="text-sm text-muted-foreground">{o('common.loading')}</p>)
  if (live.state === 'error') return part(<div className={cn('rounded-card', arrived && 'pg-swap-in')}><ProblemNote error={live.error} place={place} /></div>)
  const paint = (i: number, from: number, to: number): ReactNode => marks(rows[i]!, found[i]!, from, to, before[i]!, current)
  return part(
    <div className={cn('flex shrink-0 grow flex-col gap-2.5', arrived && 'pg-swap-in')} data-testid="argo-node-manifest">
      <p className="text-xs text-muted-foreground">{o('argo.node.manifest_note')}</p>
      {(props.hid.masked || props.hid.envHidden) && (
        <p role="note" className="rounded-card border border-warning/40 bg-warning/10 px-3 py-2 text-[12.5px]" data-testid="argo-manifest-hidden">
          {[props.hid.masked ? o('argo.node.manifest_masked') : null, props.hid.envHidden ? o('argo.node.manifest_env_hidden') : null].filter(Boolean).join(getLanguage() === 'en' ? ' ' : '')}
        </p>
      )}
      {/* Edge to edge over the YAML that scrolls under it; -top-4 undoes the scroll area's top padding, so it sticks right under the tabs. */}
      <div className="sticky -top-4 z-10 -mx-5 flex items-center gap-2 bg-card px-5 py-2">
        <label ref={drop.anchor} className="flex h-8 min-w-0 flex-1 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] px-2 focus-within:border-ring">
          <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input type="search" {...drop.input} value={query} onChange={(event) => { setQuery(event.target.value); setHit(0) }} aria-label={o('argo.node.find_manifest')} data-testid="argo-manifest-find"
            onKeyDown={(event) => { if (!drop.key(event) && event.key === 'Enter') { event.preventDefault(); setHit((h) => h + (event.shiftKey ? -1 : 1)) } }}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none" />
          {q && <span className="whitespace-nowrap text-[11.5px] tabular-nums text-muted-foreground" data-testid="argo-manifest-count">{total === 0 ? o('jenkins.found_none') : o('jenkins.found', { i: current + 1, n: total })}</span>}
          <button type="button" className="px-1 text-xs text-muted-foreground disabled:opacity-40" aria-label={o('jenkins.previous')} disabled={total === 0} onClick={() => setHit((h) => h - 1)}>↑</button>
          <button type="button" className="px-1 text-xs text-muted-foreground disabled:opacity-40" aria-label={o('jenkins.next')} disabled={total === 0} onClick={() => setHit((h) => h + 1)}>↓</button>
        </label>
        {drop.drop}
        <button type="button" aria-pressed={wrap} aria-label={o('argo.logs.wrap')} title={o('argo.logs.wrap')} onClick={() => setWrap(!wrap)}
          className={cn('grid h-8 w-8 place-items-center rounded-control border [&>svg]:h-3.5 [&>svg]:w-3.5', wrap ? 'border-primary bg-primary/15' : 'border-[var(--pg-ly-line)] text-muted-foreground hover:text-foreground')}><WrapText /></button>
        <Copy text={live.value} />
      </div>
      <pre ref={box} className={cn('shrink-0 grow overflow-x-auto rounded-card bg-[#121317] py-2 font-mono text-[12px] leading-[1.7] text-[#d7dae0] [scrollbar-width:thin]', wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre')}>
        {rows.map((line, i) => {
          const m = /^(\s*(?:- )?)([^:'\s][^:]*?|'[^']*'):(?=\s|$)(.*)$/.exec(line)
          const a = m ? m[1]!.length : 0
          const b = m ? a + m[2]!.length : 0
          return (
            <div key={i} className="grid grid-cols-[44px_minmax(0,1fr)] hover:bg-white/[0.04]">
              <span className="select-none pr-3 text-right text-[#5c616b]">{i + 1}</span>
              <span>{m ? <>{paint(i, 0, a)}<span className="text-[#7fc8d8]">{paint(i, a, b)}</span>{paint(i, b, b + 1)}<span className="text-[#e3b98a]">{paint(i, b + 1, line.length)}</span></> : <span className="text-[#e3b98a]">{paint(i, 0, line.length)}</span>}</span>
            </div>
          )
        })}
      </pre>
    </div>
  )
}
