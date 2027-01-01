// The changes the relationship view can make to one resource, each asked first: a rolling restart of a workload,
// syncing it alone to Git, and restarting one pod (deleting it, so its ReplicaSet starts a new one). A restart Rust says
// goes through the platform carries the 原因 typed in the quiet line above its buttons, and the platform's answer, one
// row per target, is said in the dialog (a toast would cover the field that may need a change).
import { useState, type ReactElement } from 'react'

import { ConfirmDialog, notify, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { through, useCaps } from './capabilities'
import { useSettle } from './motion'
import { argoRestart, argoRestartPod, argoSyncResource, errorText, type ArgoTreeNode, type Place } from './opsApi'
import { o } from './ops.strings'
import { ChangeAnswer, firstReason, reasonRefused, useReasonLine } from './ReasonField'

export type ArgoAction = 'restart' | 'sync' | 'restart_pod'

export function ArgoActionDialog(props: { place: Place; app: string; action: ArgoAction; node: ArgoTreeNode; owner?: ArgoTreeNode | null; onClose(): void; onDone(): void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const look = useSettle(busy, failed)
  const { place, app, action, node } = props
  const caps = useCaps()
  const reasoned = caps !== null && action === 'restart' && through(caps, 'argocd_restart', node.kind)
  const [reason, setReason] = useState('')
  const [refused, setRefused] = useState<unknown>(null)
  // The platform's answer to the restart sent (failed, partial, unknown, busy): said in the dialog, above the 原因.
  const [problem, setProblem] = useState<unknown>(null)
  // Rust sends the first reason again until an answer is known (also after the dialog was opened again): the field
  // shows it, read only, through the next press too.
  const [held, setHeld] = useState(false)
  const line = useReasonLine({ value: reason, onChange: (next) => { setReason(next); setRefused(null) }, limits: reasoned ? caps.reason : null, refused, held, change: 'restart', testId: 'argo-action-reason' })
  const where = { site: place.site, env: place.env }
  const title = action === 'restart' ? o('argo.act.ask_restart', { name: node.name })
    : action === 'sync' ? o('argo.act.ask_sync', { name: node.name })
      : o('argo.act.ask_restart_pod', { name: node.name })
  const text = action === 'restart' ? o('argo.act.restart_text', { ...where, name: node.name })
    : action === 'sync' ? o('argo.act.sync_text', { ...where, name: `${node.kind} ${node.name}` })
      : o('argo.act.restart_pod_text', { ...where, owner: props.owner ? `${props.owner.kind} ${props.owner.name}` : 'ReplicaSet' })
  const run = (): void => {
    setBusy(true); setFailed(false); setProblem(null)
    const call = action === 'restart' ? argoRestart(place, app, node, reasoned ? reason : undefined)
      : action === 'sync' ? argoSyncResource(place, app, node)
        : argoRestartPod(place, app, node.name, node.namespace)
    call.then(() => { notify('success', o(`argo.act.done_${action}`)); props.onDone() })
      // The platform's answer: Rust's sentence and its list of targets (ChangeAnswer).
      .catch((failure) => {
        setFailed(true)
        if (!reasoned) { notify('error', errorText(failure)); return }
        const first = firstReason(failure)
        setHeld(first !== null)
        if (first !== null) setReason(first)
        if (reasonRefused(failure)) setRefused(failure); else setProblem(failure)
      })
      .finally(() => setBusy(false))
  }
  return (
    <ConfirmDialog title={title} onClose={props.onClose}
      footer={<>
        {/* Through the platform: the field on its own row, the grey line beside the buttons. */}
        {line && <div className="flex basis-full items-start gap-2.5" data-testid="argo-action-reason">{line.label}{line.input}</div>}
        {line && <div className="min-w-0 flex-1 self-center">{line.say}</div>}
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('common.cancel')}</button>
        <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={busy} onClick={run} data-testid="argo-action-confirm">{o(`argo.act.do_${action}`)}</button>
      </>}>
      <p className="text-sm" data-testid="argo-action-text">{text}</p>
      {action === 'restart' && <p className="text-xs text-muted-foreground">{o('argo.act.restart_note')}</p>}
      {problem !== null && <ChangeAnswer error={problem} place={place} testId="argo-action-problem" />}
    </ConfirmDialog>
  )
}

const RESTART_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
const SYNC_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M2.5 6.5a5.5 5.5 0 0 1 10-2M13.5 9.5a5.5 5.5 0 0 1-10 2M12.5 2v2.5H10M3.5 14v-2.5H6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

const REFRESH_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M13.5 8A5.5 5.5 0 1 1 8 2.5c1.7 0 3.2.8 4.2 2M12.5 1.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

export const ActionIcon = { restart: RESTART_ICON, sync: SYNC_ICON, refresh: REFRESH_ICON }
