import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))

import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { ArgoPodLogs } from './ArgoPodLogs'
import type { ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'
import { resetOpenTargets, takeOpenTarget } from '../openLink'

const PLACE = { site: 'CP', env: 'UAT' }
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'apps', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
const MANIFEST = { apiVersion: 'apps/v1', kind: 'ReplicaSet', metadata: { name: 'payment-7d9f8c6b5', namespace: 'apps' }, spec: { template: { spec: { nodeName: 'node-a' } } } }
const classes = (el: Element): string[] => el.className.split(/\s+/)
const rs = node('rs', 'ReplicaSet', { name: 'payment-7d9f8c6b5', revision: '12' })
const pods = [node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', parents: ['rs'] })]
const drawer = (n: ArgoTreeNode, withPods: ArgoTreeNode[] = pods) =>
  render(<ArgoNodeDrawer place={PLACE} app="payment" node={n} owner={null} workload={null} pods={withPods} trouble={false} onAct={() => undefined} onClose={() => undefined} />)

beforeEach(() => {
  resetOpsCache()
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  tauri.answer = (cmd) => (cmd === 'argocd_manifest' ? MANIFEST : cmd === 'argocd_events' ? [] : cmd === 'argocd_logs' ? [] : undefined)
})

describe('the Argo CD details popup', () => {
  it('has 概要 / 事件 / 日志: the summary and the manifest on one tab, the manifest found in as before', async () => {
    drawer(rs)
    const sheet = screen.getByTestId('argo-node-drawer')
    expect(within(sheet).getAllByRole('tab').map((t) => t.dataset.testid)).toEqual(['argo-node-tab-summary', 'argo-node-tab-events', 'argo-node-tab-logs'])
    expect(within(sheet).getByTestId('argo-node-tab-summary').getAttribute('aria-selected')).toBe('true')
    // The summary rows on top, the manifest under them, in the same tab body.
    const body = within(sheet).getByTestId('argo-node-tab-body')
    const summary = within(body).getByTestId('argo-node-summary')
    const manifest = await within(body).findByTestId('argo-node-manifest')
    expect(summary.compareDocumentPosition(manifest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(manifest.textContent).toContain('kind: ReplicaSet')
    fireEvent.change(within(sheet).getByTestId('argo-manifest-find'), { target: { value: 'node' } })
    expect(within(sheet).getByTestId('argo-manifest-count').textContent).toBe('1/2')
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(within(sheet).getByTestId('argo-manifest-find'), { key: 'Enter' })
    fireEvent.keyDown(within(sheet).getByTestId('argo-manifest-find'), { key: 'Enter' })
    expect(within(sheet).getByTestId('argo-manifest-count').textContent).toBe('2/2')
    expect(manifest.querySelectorAll('mark')).toHaveLength(2)
    // A hit running from a key into its value is marked whole, its pieces square where they meet, and is the current one.
    fireEvent.change(within(sheet).getByTestId('argo-manifest-find'), { target: { value: 'nd: Rep' } })
    expect(within(sheet).getByTestId('argo-manifest-count').textContent).toBe('1/1')
    const pieces = [...manifest.querySelectorAll('mark')]
    expect(pieces.map((p) => p.textContent).join('')).toBe('nd: Rep')
    expect(pieces.every((p) => p.dataset.current !== undefined)).toBe(true)
    expect(pieces.length).toBeGreaterThan(1)
    expect([pieces[0]!.style.borderTopLeftRadius, pieces[0]!.style.borderTopRightRadius]).toEqual(['', '0px'])
    expect([pieces.at(-1)!.style.borderTopLeftRadius, pieces.at(-1)!.style.borderTopRightRadius]).toEqual(['0px', ''])
    // Without pods: 概要 / 事件 only.
    drawer(node('svc', 'Service'), [])
    const second = screen.getAllByTestId('argo-node-drawer')[1]!
    expect(within(second).getAllByRole('tab').map((t) => t.dataset.testid)).toEqual(['argo-node-tab-summary', 'argo-node-tab-events'])
  })

  it('scrolls the summary and the manifest as one; the manifest toolbar sticks under the tabs and its YAML takes the height left', async () => {
    drawer(rs)
    const sheet = screen.getByTestId('argo-node-drawer')
    const manifest = await within(sheet).findByTestId('argo-node-manifest')
    const body = within(sheet).getByTestId('argo-node-tab-body').parentElement!
    expect(classes(body)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'flex-1', 'overflow-y-auto']))
    // The toolbar sticks at the top edge of the one scroll area (right under the tabs: -top-4 undoes its py-4), over what
    // scrolls under it.
    const toolbar = within(sheet).getByTestId('argo-manifest-find').closest('label')!.parentElement!
    expect(classes(body)).toContain('py-4')
    expect(classes(toolbar)).toEqual(expect.arrayContaining(['sticky', '-top-4', 'bg-card']))
    for (let el = toolbar.parentElement!; el !== body; el = el.parentElement!) expect(el.className).not.toMatch(/overflow-/)
    // The YAML has no window-based height and no scroll of its own up and down: it grows with its lines and, when they are
    // few, fills what is left down to the popup's foot (each box up to the scroll area grows and never shrinks).
    const yaml = manifest.querySelector('pre')!
    expect(yaml.className).not.toMatch(/max-h-|overflow-auto|overflow-y-/)
    expect(classes(yaml)).toEqual(expect.arrayContaining(['grow', 'shrink-0', 'overflow-x-auto']))
    for (let el = yaml.parentElement!; el !== body; el = el.parentElement!) expect(classes(el)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'grow', 'shrink-0']))
  })

  it('reads the manifest once per opening, when 概要 first shows: going to 事件 / 日志 and back shows it at once without reading it again; a re-read of the tree reads it again', async () => {
    let reads = 0
    tauri.answer = (cmd) => { if (cmd === 'argocd_manifest') { reads++; return MANIFEST } return cmd === 'argocd_events' || cmd === 'argocd_logs' ? [] : undefined }
    const sheet = (n: ArgoTreeNode) => <ArgoNodeDrawer place={PLACE} app="payment" node={n} owner={null} workload={null} pods={pods} trouble={false} initialTab="logs" onAct={() => undefined} onClose={() => undefined} />
    const { rerender } = render(sheet(rs))
    // Opened on its log (a card's 日志): nothing read until 概要 shows.
    await screen.findByTestId('argo-node-pod-pick')
    expect(reads).toBe(0)
    fireEvent.click(screen.getByTestId('argo-node-tab-summary'))
    await screen.findByTestId('argo-node-manifest')
    for (const tab of ['events', 'logs', 'summary', 'events', 'summary']) fireEvent.click(screen.getByTestId(`argo-node-tab-${tab}`))
    expect(screen.getByTestId('argo-node-manifest').textContent).toContain('kind: ReplicaSet')
    expect(reads).toBe(1)
    // The map read again under the sheet hands it its node anew (the app card's 刷新, or following an action).
    rerender(sheet({ ...rs }))
    await waitFor(() => expect(reads).toBe(2))
  })

  it('shows the pod chips over the log with one pod too, so the log box does not move when a second pod comes', async () => {
    drawer(rs)
    fireEvent.click(screen.getByTestId('argo-node-tab-logs'))
    const row = screen.getByTestId('argo-node-pod-pick')
    expect([...row.querySelectorAll('[role="radio"]')].map((b) => [b.textContent, b.getAttribute('aria-checked')])).toEqual([['payment-7d9f8c6b5-a1', 'true']])
    expect(row.compareDocumentPosition(await screen.findByTestId('argo-logs-lines')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('is bigger than before: wider and taller, still a centred popup', () => {
    drawer(rs)
    const sheet = screen.getByTestId('argo-node-drawer')
    expect(classes(sheet)).toContain('place-items-center')
    const dialog = within(sheet).getByRole('dialog')
    expect(classes(dialog)).toEqual(expect.arrayContaining(['w-[min(1280px,94vw,calc(100vw-48px))]', 'h-[min(960px,92vh,calc(100vh-48px))]', 'pg-sheet-in']))
    expect(dialog.className).not.toMatch(/780px|88vh/)
  })

  it('⌘F / Ctrl+F goes to the find of the tab shown: 概要\'s manifest find, 日志\'s log find; 事件 has none, so nothing moves', async () => {
    drawer(rs)
    const sheet = screen.getByTestId('argo-node-drawer')
    const manifestFind = await within(sheet).findByTestId('argo-manifest-find') as HTMLInputElement
    fireEvent.change(manifestFind, { target: { value: 'node' } })
    manifestFind.blur()
    expect(fireEvent.keyDown(document, { key: 'f', metaKey: true })).toBe(false)
    expect(document.activeElement).toBe(manifestFind)
    expect([manifestFind.selectionStart, manifestFind.selectionEnd]).toEqual([0, 4])
    fireEvent.click(within(sheet).getByTestId('argo-node-tab-logs'))
    const logFind = await within(sheet).findByTestId('argo-logs-find')
    expect(fireEvent.keyDown(document, { key: 'F', ctrlKey: true })).toBe(false)
    expect(document.activeElement).toBe(logFind)
    fireEvent.click(within(sheet).getByTestId('argo-node-tab-events'))
    const tab = within(sheet).getByTestId('argo-node-tab-events')
    tab.focus()
    expect(fireEvent.keyDown(document, { key: 'f', metaKey: true })).toBe(false)
    expect(document.activeElement).toBe(tab)
  })

  it('⌘F still goes to its find while a popup stays open on a hidden pane later in the page (inert, hidden, .hidden, data-shown=false)', async () => {
    drawer(rs)
    const sheet = screen.getByTestId('argo-node-drawer')
    const manifestFind = await within(sheet).findByTestId('argo-manifest-find') as HTMLInputElement
    const elsewhere = document.createElement('div')
    elsewhere.innerHTML = ['class="hidden"', 'data-shown="false"', 'hidden', 'inert'].map((how) => `<div ${how}><section role="dialog" aria-modal="true"></section></div>`).join('')
    document.body.append(elsewhere)
    try {
      manifestFind.blur()
      expect(fireEvent.keyDown(document, { key: 'f', metaKey: true })).toBe(false)
      expect(document.activeElement).toBe(manifestFind)
    } finally { elsewhere.remove() }
  })

  it('takes the keyboard focus when it opens, like a dialog, and gives it back to what opened it when it closes', async () => {
    const opener = document.createElement('button')
    document.body.append(opener)
    opener.focus()
    const view = render(<ArgoNodeDrawer place={PLACE} app="payment" node={rs} owner={null} workload={null} pods={pods} trouble={false} onAct={() => undefined} onClose={() => undefined} />)
    const dialog = screen.getByRole('dialog')
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Close' }))
    view.unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })

  it('a log that could not be read shows its problem without an empty log box under it; once read, the box comes back', async () => {
    let fail = true
    tauri.answer = (cmd) => {
      if (cmd !== 'argocd_logs') return undefined
      if (fail) throw { code: 'UNREACHABLE', message: 'Argo CD did not answer.' }
      return [{ content: 'plain line', time: '' }]
    }
    render(<ArgoPodLogs place={PLACE} app="payment" pod={{ name: 'payment-1', namespace: 'apps', health: 'Healthy' }} fill />)
    const problem = await screen.findByRole('alert')
    expect(screen.queryByTestId('argo-logs-lines')).toBeNull()
    fail = false
    fireEvent.click(within(problem).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(screen.getAllByTestId('argo-log-line')).toHaveLength(1))
    // In a popup the box asks for less room than on a page, so a problem above it does not push the popup's body to scroll.
    expect(classes(screen.getByTestId('argo-logs-lines'))).toEqual(expect.arrayContaining(['flex-1', 'min-h-[160px]']))
  })
})

// 概要 shows the rows Argo CD's own SUMMARY tab shows (application-node-info.tsx), in its order.
describe('the summary rows, as in Argo CD', () => {
  const rowsOf = (sheet: HTMLElement) => within(sheet).getAllByTestId('argo-node-row').map((r) => [r.dataset.row, r.textContent])
  const keysOf = (sheet: HTMLElement) => rowsOf(sheet).map(([k]) => k)
  const CREATED = new Date(Date.now() - 3 * 86_400_000 - 3_600_000).toISOString()
  // Always MYT (UTC+8), whatever time zone the Mac is set to.
  const created = (() => { const d = new Date(Date.parse(CREATED) + 8 * 3_600_000); const p = (n: number) => String(n).padStart(2, '0'); return `${p(d.getUTCMonth() + 1)}/${p(d.getUTCDate())}/${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}` })()
  const POD = node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', namespace: 'apps', createdAt: CREATED, images: ['registry.example.invalid/payment:2.4', 'busybox:1.36'], parents: ['rs'] })
  const container = (patch: Record<string, unknown>) => ({ name: 'payment', image: 'x', ready: true, restarts: 0, state: 'running', reason: null, message: null, since: null, started: true, exitCode: null, last: null, ...patch })
  const podDetail = (patch: Record<string, unknown> = {}) => ({ name: 'payment-7d9f8c6b5-a1', namespace: 'apps', phase: 'Running', nodeName: 'node-a', startedAt: null, state: 'Running', stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], containers: [container({})], ...patch })
  const answer = (pod: unknown, manifest: unknown, links: unknown = []) => {
    tauri.answer = (cmd) => cmd === 'argocd_pod' ? pod : cmd === 'argocd_manifest' ? manifest : cmd === 'argocd_links' ? links : cmd === 'argocd_events' || cmd === 'argocd_logs' ? [] : undefined
  }

  it('a pod: KIND, NAME, NAMESPACE, CREATED AT, IMAGES, STATE, CONTAINER STATE, HEALTH, LINKS', async () => {
    answer(podDetail(), { kind: 'Pod', status: {} })
    drawer(POD)
    const sheet = screen.getByTestId('argo-node-drawer')
    await waitFor(() => expect(keysOf(sheet)).toEqual(['kind', 'name', 'namespace', 'created', 'images', 'state', 'container_state', 'health', 'links']))
    expect(rowsOf(sheet).map(([, text]) => text)).toEqual([
      'KINDPod', 'NAMEpayment-7d9f8c6b5-a1', 'NAMESPACEapps', `CREATED AT${created} (3 days ago)`, 'IMAGESbusybox:1.36registry.example.invalid/payment:2.4',
      'STATERunning', 'CONTAINER STATEpaymentContainer is running. It is started and ready.', 'HEALTHHealthy', 'LINKS'])
    // NAME and NAMESPACE copy; the images are chips, sorted.
    expect(within(sheet.querySelector('[data-row="name"]') as HTMLElement).getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(within(sheet.querySelector('[data-row="namespace"]') as HTMLElement).getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect(within(sheet).getAllByTestId('argo-node-image').map((c) => c.textContent)).toEqual(['busybox:1.36', 'registry.example.invalid/payment:2.4'])
  })

  it('a broken pod: STATE DETAILS, and each container says why it waits, how it last ended, and whether it started and is ready', async () => {
    answer(podDetail({ state: 'CrashLoopBackOff', stateMessage: 'back-off 5m0s restarting failed container', containers: [
      container({ name: 'init', state: 'terminated', reason: 'Completed', ready: false, started: false, exitCode: 0 }),
      container({ name: 'payment', state: 'waiting', reason: 'CrashLoopBackOff', message: 'back-off 5m0s', ready: false, started: false, restarts: 1054, last: { finishedAt: '2026-11-28T09:00:00Z', exitCode: 1, reason: 'Error', message: null } }),
      // CP UAT 2026-11-29 (#13): a last end with a reason but no exit code or time: those are unknown, never 0.
      container({ name: 'promo', state: 'waiting', reason: 'CrashLoopBackOff', ready: false, started: false, restarts: 3, last: { finishedAt: null, exitCode: null, reason: 'Error', message: null } }),
      container({ name: 'side', state: 'running', restarts: 2, last: { finishedAt: null, exitCode: null, reason: null, message: null } }),
    ] }), { kind: 'Pod' })
    drawer({ ...POD, health: 'Degraded', message: 'back-off 5m0s' })
    const sheet = screen.getByTestId('argo-node-drawer')
    await waitFor(() => expect(keysOf(sheet)).toEqual(['kind', 'name', 'namespace', 'created', 'images', 'state', 'state_details', 'container_state', 'health', 'links']))
    const text = Object.fromEntries(rowsOf(sheet))
    expect(text.state_details).toBe('STATE DETAILSback-off 5m0s restarting failed container')
    expect(within(sheet).getAllByTestId('argo-node-container').map((c) => c.textContent)).toEqual([
      'initContainer is terminated because of Completed. It exited with exit code 0. It is not started.',
      expect.stringMatching(/^paymentContainer is waiting because of CrashLoopBackOff\. It is not started and not ready\.Backing off now: restarted 1054 times\.Last terminated: reason Error, exit code 1, finished .+ ago\.$/),
      'promoContainer is waiting because of CrashLoopBackOff. It is not started and not ready.Backing off now: restarted 3 times.Last terminated: reason Error, exit code unknown, finished unknown.',
      'sideContainer is running. It is started and ready.Last terminated: reason unknown, exit code unknown, finished unknown.',
    ])
    // Tree health without a managed entry: its message when it has one (as Argo CD shows it).
    expect(text.health).toBe('HEALTHback-off 5m0s')
  })

  it('a ReplicaSet: REPLICAS from its live manifest (desired/ready/current), no STATE or CONTAINER STATE, no 版本 or 节点', async () => {
    answer(undefined, { kind: 'ReplicaSet', spec: { replicas: 3 }, status: { readyReplicas: 2, replicas: 3 } })
    drawer({ ...rs, createdAt: CREATED, images: ['registry.example.invalid/payment:2.4'] })
    const sheet = screen.getByTestId('argo-node-drawer')
    await waitFor(() => expect(keysOf(sheet)).toEqual(['kind', 'name', 'namespace', 'created', 'images', 'replicas', 'health', 'links']))
    expect(Object.fromEntries(rowsOf(sheet)).replicas).toBe('REPLICAS3/2/3')
  })

  it('a managed resource: STATUS, HEALTH and HEALTH DETAILS from the app\'s resource entry; a Service its TYPE and HOSTNAMES; the links as links', async () => {
    answer(undefined, { kind: 'Service', spec: { type: 'LoadBalancer' }, status: { loadBalancer: { ingress: [{ hostname: 'pay.example.invalid' }, { ip: '10.0.0.9' }] } } },
      [{ title: 'Runbook', url: 'https://wiki.example.invalid/payment' }])
    const svc = node('svc', 'Service', { name: 'payment', health: 'Healthy' })
    render(<ArgoNodeDrawer place={PLACE} app="payment" node={svc} owner={null} workload={null} pods={[]} trouble={false} onAct={() => undefined} onClose={() => undefined}
      managed={{ group: '', kind: 'Service', namespace: 'apps', name: 'payment', health: 'Progressing', message: 'Waiting for the load balancer', sync: 'OutOfSync' }} />)
    const sheet = screen.getByTestId('argo-node-drawer')
    await waitFor(() => expect(keysOf(sheet)).toEqual(['kind', 'name', 'namespace', 'type', 'hostnames', 'status', 'health', 'health_details', 'links']))
    const text = Object.fromEntries(rowsOf(sheet))
    expect([text.type, text.hostnames, text.status, text.health, text.health_details]).toEqual(['TYPELoadBalancer', 'HOSTNAMESpay.example.invalid, 10.0.0.9', 'STATUSOut of sync', 'HEALTHRolling out', 'HEALTH DETAILSWaiting for the load balancer'])
    expect(within(sheet).getByRole('button', { name: 'Runbook' })).toBeTruthy()
  })

  it('a links read that fails leaves the LINKS row out, as Argo CD does', async () => {
    answer(undefined, { kind: 'ConfigMap' })
    tauri.answer = (cmd) => { if (cmd === 'argocd_links') throw { code: 'UNREACHABLE', message: 'x' }; return cmd === 'argocd_manifest' ? { kind: 'ConfigMap' } : cmd === 'argocd_events' ? [] : undefined }
    drawer(node('cm', 'ConfigMap', { health: '' }), [])
    const sheet = screen.getByTestId('argo-node-drawer')
    await within(sheet).findByTestId('argo-node-manifest')
    expect(keysOf(sheet)).toEqual(['kind', 'name', 'namespace'])
  })
})

// Approved 2026-11-29 (docs/upgrade/final/mockups/pod-logs-2026-11-29): 「看日志（SLS）」 first in a pod's actions; its
// card says where it goes (found by sls_pod_logs: a field that has values); a place without a logstore says where to set one.
describe('a pod\'s 看日志（SLS）', () => {
  const POD = node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', namespace: 'apps', createdAt: '2026-11-25T10:59:00Z', parents: ['rs'] })
  const FOUND = { state: 'ok', site: 'CP', env: 'UAT', project: 'demo-logs', logstore: 'gateway-app-log', field: '__tag__:_pod_name_', query: '__tag__:_pod_name_: "payment-7d9f8c6b5-a1"',
    hits: 12, from: 1795604340, to: 1795606200, window: '11-25 18:59–19:30 MYT', gone: false,
    link: 'penguin://open/sls?project=demo-logs&logstore=gateway-app-log&query=__tag__%3A_pod_name_%3A+%22payment-7d9f8c6b5-a1%22&from=1795604340&to=1795606200&site=CP&env=UAT' }
  const with_ = (found: unknown, pod: unknown = { name: 'payment-7d9f8c6b5-a1', namespace: 'apps', phase: 'Running', nodeName: null, startedAt: '2026-11-25T10:59:00Z', state: 'Running', stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], containers: [] }) => {
    tauri.answer = (cmd) => (cmd === 'sls_pod_logs' ? found : cmd === 'argocd_pod' ? pod : cmd === 'argocd_events' || cmd === 'argocd_logs' || cmd === 'argocd_links' ? [] : undefined)
  }
  beforeEach(() => resetOpenTargets())

  it('is the first action after AI 排查 (approved 2026-11-29); its card says the place, logstore, the field that has values and the window; a click opens 日志 there', async () => {
    with_(FOUND)
    drawer(POD)
    const actions = screen.getByTestId('argo-node-actions')
    const button = within(actions).getByTestId('argo-node-sls-logs')
    expect(actions.firstElementChild?.getAttribute('data-testid')).toBe('triage-pod')
    expect(actions.children[1]?.contains(button)).toBe(true)
    fireEvent.focus(button)
    const card = await waitFor(() => { const c = screen.getByTestId('argo-node-sls-logs-hint'); expect(c.textContent).toContain('gateway-app-log'); return c })
    expect(card.textContent).toContain('CP · UAT')
    expect(card.textContent).toContain('__tag__:_pod_name_: "payment-7d9f8c6b5-a1"')
    expect(card.textContent).toContain('11-25 18:59–19:30 MYT')
    fireEvent.click(button)
    await waitFor(() => expect(takeOpenTarget(['sls'])).toMatchObject({ module: 'sls', logstore: 'gateway-app-log', query: '__tag__:_pod_name_: "payment-7d9f8c6b5-a1"', from: 1795604340, to: 1795606200, site: 'CP', env: 'UAT' }))
  })

  it('a place without a logstore: a centred popup says where to set one, nothing is opened', async () => {
    with_({ state: 'no_logstore', site: 'CP', env: 'UAT', zh: 'x', en: 'x' })
    drawer(POD)
    fireEvent.click(screen.getByTestId('argo-node-sls-logs'))
    const missing = await waitFor(() => screen.getByTestId('argo-node-sls-logs-missing'))
    expect(missing.textContent).toContain('CP')
    expect(screen.getByTestId('argo-node-sls-logs-settings')).toBeTruthy()
    expect(takeOpenTarget(['sls'])).toBeNull()
  })

  it('a pod already gone still gets it, read over its life', async () => {
    with_({ ...FOUND, gone: true }, undefined)
    tauri.answer = ((inner) => (cmd: string) => { if (cmd === 'argocd_pod') throw { code: 'NOT_FOUND', message_zh: 'gone', message_en: 'gone', retryable: false }; return inner(cmd) })(tauri.answer)
    drawer(POD)
    // Once the pod is known gone (argocd_pod: NOT_FOUND), a hover asks for its life's window.
    await waitFor(() => { fireEvent.focus(screen.getByTestId('argo-node-sls-logs')); expect(screen.getByTestId('argo-node-sls-logs-gone').textContent).toContain('gone') })
  })

  it('a ReplicaSet has none', () => {
    with_(FOUND)
    drawer(rs)
    expect(screen.queryByTestId('argo-node-sls-logs')).toBeNull()
  })
})

describe('a pod\'s 看日志（SLS） read long ago', () => {
  it('reads where to go again when the hover was over a minute before the click (the window ends now)', async () => {
    let clock = Date.now()
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock)
    let calls = 0
    tauri.answer = (cmd) => (cmd === 'sls_pod_logs' ? (calls++, { state: 'ok', site: 'CP', env: 'UAT', project: 'p', logstore: 'l', field: 'f', query: 'q', hits: 1, from: 1, to: 2, window: 'w', gone: false, link: 'penguin://open/sls?logstore=l&query=q&from=1&to=2' })
      : cmd === 'argocd_pod' ? { name: 'payment-7d9f8c6b5-a1', namespace: 'apps', phase: 'Running', nodeName: null, startedAt: null, state: 'Running', stateMessage: null, readinessGatesFalse: [], readinessGatesMissing: [], containers: [] }
      : cmd === 'argocd_events' || cmd === 'argocd_logs' || cmd === 'argocd_links' ? [] : undefined)
    drawer(node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', namespace: 'apps', parents: ['rs'] }))
    const button = screen.getByTestId('argo-node-sls-logs')
    fireEvent.focus(button)
    await waitFor(() => expect(calls).toBe(1))
    fireEvent.click(button)
    expect(calls).toBe(1)
    clock += 61_000
    fireEvent.click(button)
    await waitFor(() => expect(calls).toBe(2))
    now.mockRestore()
  })
})
