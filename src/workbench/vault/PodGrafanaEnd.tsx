// CP UAT 2026-11-29 #13: a pod's last termination as Grafana's kube-state-metrics keeps it (grafana_pod_termination,
// the AI's tool), per container, beside Argo CD's own: shown only when it fills a field Argo CD did not give.
import { useEffect, useState, type ReactElement } from 'react'

import { grafanaDatasources, grafanaPodTermination, type GrafanaEnd } from './opsApi'
import { o } from './ops.strings'
import type { ArgoContainer } from './opsApi'

const UNKNOWN = '未知' // i18n-ignore: Rust's word for a field the metrics do not have
const known = (v: unknown): boolean => v !== null && v !== undefined && v !== UNKNOWN

/** Each container's last end from Grafana: the Prometheus sources tried in turn (the default first, at most 3) until
 *  one has a record. Nothing when Grafana is not set up or has none: Argo CD's lines stand alone. */
export function useGrafanaEnds(namespace: string, pod: string, on: boolean): GrafanaEnd[] {
  const [ends, setEnds] = useState<GrafanaEnd[]>([])
  useEffect(() => {
    setEnds([])
    if (!on || !namespace || !pod) return
    let live = true
    void (async () => {
      const sources = await grafanaDatasources().catch(() => [])
      const proms = (Array.isArray(sources) ? sources : []).filter((s) => s.type === 'prometheus').sort((a, b) => Number(b.isDefault) - Number(a.isDefault)).slice(0, 3)
      for (const s of proms) {
        const found = await grafanaPodTermination(s.uid, namespace, pod).catch(() => null)
        if (!live) return
        // The first source with a record wins; the line names it (two clusters may share a pod name).
        if (found && Array.isArray(found.containers) && found.containers.length > 0) { setEnds(found.containers.map((e) => ({ ...e, source: s.name }))); return }
      }
    })()
    return () => { live = false }
  }, [namespace, pod, on])
  return ends
}

/** Whether Argo CD left a field of a container's last end unsaid (one that ended, or restarted): worth asking Grafana. */
export function asksGrafana(c: ArgoContainer): boolean {
  return (c.last !== null || c.restarts > 0) && (!c.last?.reason || c.last?.exitCode == null || !c.last?.finishedAt)
}

/** Whether Grafana's record gives a field Argo CD's `lastState.terminated` lacks. */
export function fillsArgo(c: ArgoContainer, end: GrafanaEnd | undefined): boolean {
  if (!end) return false
  const last = c.last
  return (!last?.reason && known(end.reason)) || (last?.exitCode == null && known(end.exit_code)) || (!last?.finishedAt && known(end.finished_at))
}

export function GrafanaEndLine(props: { end: GrafanaEnd }): ReactElement {
  const word = (v: unknown): string => (known(v) ? String(v) : o('argo.node.c_unknown'))
  return <div data-testid="argo-node-grafana-end">{o('argo.node.c_grafana_last', { source: props.end.source ?? '', reason: word(props.end.reason), code: word(props.end.exit_code), when: word(props.end.finished_at) })}</div>
}
