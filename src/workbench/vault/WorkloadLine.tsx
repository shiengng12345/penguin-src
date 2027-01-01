// A Rollout / Deployment / StatefulSet's state (P2, owner-approved 2026-11-29): one coloured line at the top of 概要, so
// "no logs" is never a guess — running (green), paused (yellow), scaled to 0 (grey), deleted (red, on Argo CD's 缺失
// item). The sentence (the one the AI reads, argocd_workload) shows only where nothing else on the sheet says it
// (owner 2026-12-07).
import { useEffect, useState, type ReactElement } from 'react'

import { StatusPill, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { getLanguage } from '../lib/i18n'
import { allowed, useCaps } from './capabilities'
import { workloadState, type WorkloadState } from './originApi'
import { o } from './ops.strings'
import { SlowRead, useSlowRead } from './parts'
import type { ArgoTreeNode, Place } from './opsApi'

const TONE: Record<WorkloadState['state'], LayerTone> = { running: 'ok', paused: 'warn', zero: 'neutral', deleted: 'bad', missing: 'bad', progressing: 'info', degraded: 'bad' }
const BOX: Record<LayerTone, string> = {
  ok: 'border-success/30 bg-[var(--pg-ly-ok-soft)]',
  warn: 'border-warning/40 bg-warning/10',
  bad: 'border-destructive/30 bg-[var(--pg-ly-bad-soft)]',
  info: 'border-[var(--pg-ly-line)] bg-[var(--pg-ly-info-soft)]',
  neutral: 'border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)]',
} as Record<LayerTone, string>

export function WorkloadLine(props: { place: Place; app: string; node: Pick<ArgoTreeNode, 'kind' | 'name' | 'namespace'>
  /** The page's own tracking of its long reads (it then says it, once for all of them); none: this line says it. */ track?<T>(read: Promise<T>): Promise<T> }): ReactElement | null {
  const [state, setState] = useState<WorkloadState | null>(null)
  const [slow, ownTrack] = useSlowRead()
  const track = props.track ?? ownTrack
  const { place, app, node } = props
  const can = allowed(useCaps(), 'argocd_workload')
  useEffect(() => {
    let live = true
    setState(null)
    if (!can) return
    // Best effort: a state that cannot be read leaves the rows below to say what they can.
    track(workloadState(place, app, node)).then((value) => { if (live) setState(value) }, () => { if (live) setState(null) })
    return () => { live = false }
  }, [place, app, node.kind, node.name, node.namespace, can]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!state) return props.track ? null : <SlowRead seconds={slow} className="mb-3" />
  const tone = TONE[state.state] ?? 'neutral'
  const counted = state.state !== 'deleted' && state.state !== 'missing' && state.ready !== undefined && state.desired !== undefined
  // The sentence stays where the sheet says it nowhere else: running, paused, scaled to 0, deleted, never created;
  // 「Pod 都在跑…可能还是旧版本」 (progressing, every Pod ready); and a blocker read from a condition (count null: a
  // Deployment held by quota, whose FailedCreate lands on the ReplicaSet), which the 事件 tab does not list.
  // Otherwise the pill and the count stand; the 健康详情 row and the 事件 tab below say the rest.
  const said = (state.state !== 'degraded' && state.state !== 'progressing') || (state.state === 'progressing' && (state.ready ?? 0) >= (state.desired ?? 0)) || state.blocking?.count === null
  return (
    <div role="status" data-testid="argo-workload-state" data-state={state.state}
      className={cn('pg-swap-in mb-3 flex flex-wrap items-start gap-x-3 gap-y-1.5 rounded-card border px-3.5 py-2.5', BOX[tone])}>
      <StatusPill tone={tone} dot live={state.state === 'running'} className="bg-card">{o(`workload.${state.state}`) /* i18n-ignore: a catalog key */}</StatusPill>
      {counted && <b className="pt-0.5 text-[14px] tabular-nums" data-testid="argo-workload-count">{o('workload.count', { ready: state.ready!, desired: state.desired! })}</b>}
      {said && <p className="min-w-[min(240px,100%)] flex-1 pt-0.5 text-[13px]">{getLanguage() === 'en' ? state.en : state.zh}</p>}
    </div>
  )
}
