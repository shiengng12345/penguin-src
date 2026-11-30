// The changes the relationship view can make to one resource, each asked first: a rolling restart of a workload,
// syncing it alone to Git, and restarting one pod (deleting it, so its ReplicaSet starts a new one).
import { useState, type ReactElement } from 'react'

import { ConfirmDialog, notify, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSettle } from './motion'
import { argoRestart, argoRestartPod, argoSyncResource, errorText, type ArgoTreeNode, type Place } from './opsApi'
import { o } from './ops.strings'

export type ArgoAction = 'restart' | 'sync' | 'restart_pod'

/** Argo CD restarts only these (its `restart` resource action). Kubernetes kinds, wire values. i18n-ignore */
export const canRestart = (node: ArgoTreeNode): boolean => ['Deployment', 'StatefulSet', 'DaemonSet', 'Rollout'].includes(node.kind)

export function ArgoActionDialog(props: { place: Place; app: string; action: ArgoAction; node: ArgoTreeNode; owner?: ArgoTreeNode | null; onClose(): void; onDone(): void }): ReactElement {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const look = useSettle(busy, failed)
  const { place, app, action, node } = props
  const where = { site: place.site, env: place.env }
  const title = action === 'restart' ? o('argo.act.ask_restart', { name: node.name })
    : action === 'sync' ? o('argo.act.ask_sync', { name: node.name })
      : o('argo.act.ask_restart_pod', { name: node.name })
  const text = action === 'restart' ? o('argo.act.restart_text', { ...where, name: node.name })
    : action === 'sync' ? o('argo.act.sync_text', { ...where, name: `${node.kind} ${node.name}` })
      : o('argo.act.restart_pod_text', { ...where, owner: props.owner ? `${props.owner.kind} ${props.owner.name}` : 'ReplicaSet' })
  const run = (): void => {
    setBusy(true); setFailed(false)
    const call = action === 'restart' ? argoRestart(place, app, node)
      : action === 'sync' ? argoSyncResource(place, app, node)
        : argoRestartPod(place, app, node.name, node.namespace)
    call.then(() => { notify('success', o(`argo.act.done_${action}`)); props.onDone() })
      .catch((failure) => { setFailed(true); notify('error', errorText(failure)) })
      .finally(() => setBusy(false))
  }
  return (
    <ConfirmDialog title={title} onClose={props.onClose}
      footer={<>
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('common.cancel')}</button>
        <button type="button" className={cn(PRIMARY_BUTTON, look)} disabled={busy} onClick={run} data-testid="argo-action-confirm">{o(`argo.act.do_${action}`)}</button>
      </>}>
      <p className="text-sm" data-testid="argo-action-text">{text}</p>
      {action === 'restart' && <p className="text-xs text-muted-foreground">{o('argo.act.restart_note')}</p>}
    </ConfirmDialog>
  )
}

const RESTART_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5V5h-2.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>
const SYNC_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M2.5 6.5a5.5 5.5 0 0 1 10-2M13.5 9.5a5.5 5.5 0 0 1-10 2M12.5 2v2.5H10M3.5 14v-2.5H6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

const REFRESH_ICON = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-3.5 w-3.5"><path d="M13.5 8A5.5 5.5 0 1 1 8 2.5c1.7 0 3.2.8 4.2 2M12.5 1.5v3h-3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" /></svg>

export const ActionIcon = { restart: RESTART_ICON, sync: SYNC_ICON, refresh: REFRESH_ICON }
