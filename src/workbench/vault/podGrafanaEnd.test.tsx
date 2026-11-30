// CP UAT 2026-11-29 #13: a pod's last termination from Grafana (kube-state-metrics) beside Argo CD's own, filling what
// Argo CD did not say (exit code, finished at), each line saying where it came from. Never an OOM guessed.
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd)) ?? storageAtStart(cmd) }),
}))

import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import type { ArgoContainer, ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'UAT' }
const POD: ArgoTreeNode = { uid: 'p1', group: '', kind: 'Pod', namespace: 'cms-fpms', name: 'promotion-public-7d9f-a1', health: 'Degraded', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null }
const container = (last: ArgoContainer['last']): ArgoContainer => ({ name: 'promotion-public', image: 'x', ready: false, restarts: 49, state: 'waiting', reason: 'CrashLoopBackOff', message: null, since: null, started: false, exitCode: null, last })
const argsOf = (cmd: string) => tauri.calls.filter((c) => c.cmd === cmd).map((c) => c.args.args as Record<string, unknown>)
const SOURCES = [{ uid: 'influx1', name: 'influx', type: 'influxdb', isDefault: true }, { uid: 'prom-us', name: 'prom-us', type: 'prometheus', isDefault: false }, { uid: 'prom-sg', name: 'prom-sg', type: 'prometheus', isDefault: false }]
const FOUND = { namespace: 'cms-fpms', pod: POD.name, errors: [], none_found: null,
  containers: [{ container: 'promotion-public', reason: 'Error', exit_code: 137, finished_at: '2026-11-29 10:27:00 MYT' }] }

function answer(last: ArgoContainer['last'], grafana: { sources?: () => unknown; end?: () => unknown } = {}) {
  return (cmd: string): unknown => {
    switch (cmd) {
      case 'argocd_pod': return { name: POD.name, namespace: 'cms-fpms', phase: 'Running', nodeName: null, startedAt: null, state: 'Running', stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], containers: [container(last)] }
      case 'argocd_manifest': return {}
      case 'argocd_events': return []
      case 'grafana_datasources': return (grafana.sources ?? (() => SOURCES))()
      case 'grafana_pod_termination': return (grafana.end ?? (() => FOUND))()
      default: return undefined
    }
  }
}
const open = () => render(<ArgoNodeDrawer place={PLACE} app="promotion" node={POD} owner={null} workload={null} pods={[POD]} trouble={false} onAct={() => undefined} onClose={() => undefined} />)

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('a pod\'s last end from Grafana', () => {
  it('fills the exit code and the time Argo CD did not give, and says each line\'s source', async () => {
    tauri.answer = answer({ reason: 'Error', exitCode: null, finishedAt: null, message: null })
    open()
    const line = await screen.findByTestId('argo-node-grafana-end')
    expect(line.textContent).toContain('Grafana')
    expect(line.textContent).toContain('prom-us')
    expect(line.textContent).toContain('137')
    expect(line.textContent).toContain('2026-11-29 10:27:00 MYT')
    expect(line.textContent).not.toMatch(/OOM/i)
    expect(screen.getByTestId('argo-node-last-end').textContent).toContain('Argo CD')
    expect(screen.getByTestId('argo-node-backoff')).toBeTruthy()
    // A Prometheus data source, the pod's namespace and name.
    expect(argsOf('grafana_pod_termination')[0]).toEqual({ datasource_uid: 'prom-us', namespace: 'cms-fpms', pod: POD.name })
  })

  it('tries the next Prometheus when the first has no record', async () => {
    let n = 0
    tauri.answer = answer(null, { end: () => (n++ === 0 ? { containers: [], errors: [], none_found: 'x' } : FOUND) })
    open()
    await screen.findByTestId('argo-node-grafana-end')
    expect(argsOf('grafana_pod_termination').map((a) => a.datasource_uid)).toEqual(['prom-us', 'prom-sg'])
  })

  it('says nothing when Argo CD already said it all, Grafana has nothing, or Grafana is not set up', async () => {
    tauri.answer = answer({ reason: 'Error', exitCode: 137, finishedAt: '2026-11-29T02:27:00Z', message: null })
    const a = open()
    await screen.findByTestId('argo-node-last-end')
    // Nothing to fill: Grafana is not asked.
    expect(argsOf('grafana_datasources')).toHaveLength(0)
    expect(screen.queryByTestId('argo-node-grafana-end')).toBeNull()
    expect(screen.getByTestId('argo-node-last-end').textContent).not.toContain('Argo CD')
    a.unmount()
    tauri.calls = []
    tauri.answer = answer(null, { sources: () => { throw { code: 'NOT_CONFIGURED', message_zh: 'x', message_en: 'x', retryable: false } } })
    open()
    await screen.findByTestId('argo-node-container')
    await waitFor(() => expect(argsOf('grafana_datasources')).toHaveLength(1))
    expect(argsOf('grafana_pod_termination')).toHaveLength(0)
    expect(screen.queryByTestId('argo-node-grafana-end')).toBeNull()
  })
})
