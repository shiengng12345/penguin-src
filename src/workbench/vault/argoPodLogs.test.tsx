import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))

import { expectPinnedIn, pinLook } from '@/test/pinned'
import { pinnedIn } from '../components/page'
import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { ArgoPodLogs } from './ArgoPodLogs'
import type { ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'UAT' }
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour12: false })
// The owner's two shapes: the OpenTelemetry console line (microseconds) behind pm2's prefix, and pino's own (milliseconds, a numeric level).
const LINES = [
  { content: `9|payment-internal-app | ${JSON.stringify({ timestamp: 1795485910400000, severityText: 'INFO', severityNumber: 9, body: '[KAFKA BI] connected' })}`, time: '' },
  { content: JSON.stringify({ level: 50, time: 1795485911500, msg: 'token expired' }), time: '' },
]
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode> = {}): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'apps', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })

beforeEach(() => {
  resetOpsCache()
  tauri.answer = (cmd) => (cmd === 'argocd_logs' ? LINES : cmd === 'argocd_events' ? [] : undefined)
})
afterEach(() => { vi.useRealTimers() })

describe('a pod log in Ops › Argo CD', () => {
  // PLAN D16b: Argo CD is read at most 3 times a second, so a read can take longer than a beat; beats must not pile up
  // behind it (a Tauri command is never cancelled: they would all still go out, even after the page closed).
  it('following reads nothing on a beat while the last read is still on its way', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    let reads = 0
    let answer: (value: unknown) => void = () => undefined
    tauri.answer = (cmd) => {
      if (cmd !== 'argocd_logs') return cmd === 'argocd_events' ? [] : undefined
      reads += 1
      return reads === 1 ? LINES : new Promise((resolve) => { answer = resolve })
    }
    const flush = async (): Promise<void> => { await act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }) }
    render(<ArgoPodLogs place={PLACE} app="payment" pod={{ name: 'payment-1', namespace: 'apps', health: 'Healthy' }} />)
    await flush()
    expect(reads).toBe(1)
    await act(async () => { vi.advanceTimersByTime(3000) }); await flush()
    expect(reads).toBe(2)
    await act(async () => { vi.advanceTimersByTime(9000) }); await flush()
    expect(reads).toBe(2)
    await act(async () => { answer(LINES) }); await flush()
    await act(async () => { vi.advanceTimersByTime(3000) }); await flush()
    expect(reads).toBe(3)
  })

  it('shows an epoch time as a clock, in a cell that cuts what does not fit instead of running into the level; the time as written on hover', async () => {
    pinLook({ css: ['workbench/vault/argo.css'] })
    render(<ArgoPodLogs place={PLACE} app="payment" pod={{ name: 'payment-1', namespace: 'apps', health: 'Healthy' }} />)
    const lines = await screen.findAllByTestId('argo-log-line')
    const [time, level] = [...lines[0]!.children] as HTMLElement[]
    expect(time!.textContent).toBe(clock(1795485910400))
    expect(time!.title).toBe('1795485910400000')
    expect(time!.className.split(/\s+/)).toContain('truncate')
    expect(level!.textContent).toBe('INFO')
    // pino's 50 reads as ERROR, so the line is marked as an error by its level alone.
    expect(lines[1]!.children[1]!.textContent).toBe('ERROR')
    expect(lines[1]!.dataset.bad).toBe('true')
    // On a page (not in a popup) the box is as tall as what is in sight under the pinned rows, which the page says
    // (usePinned), so its top is never under them; until the page has said, the window's height bounds it as before.
    const box = getComputedStyle(screen.getByTestId('argo-logs-lines'))
    expect(box.getPropertyValue('--pg-argo-lines-h').replace(/\s/g, '')).toBe('calc(var(--pg-under,100vh-254px)-26px)')
    expect([box.maxHeight, box.minHeight].map((one) => one.replace(/\s/g, ''))).toEqual(['var(--pg-argo-lines-h)', 'min(240px,var(--pg-argo-lines-h))'])
  })

  it('the find goes to a line: picked from its list, or stepped to with ↩; typing alone moves nothing and following stays on', async () => {
    render(<ArgoPodLogs place={PLACE} app="payment" pod={{ name: 'payment-1', namespace: 'apps', health: 'Healthy' }} />)
    const lines = await screen.findAllByTestId('argo-log-line')
    const at = (): number[] => screen.getAllByTestId('argo-log-line').flatMap((line, i) => (line.getAttribute('aria-current') === 'true' ? [i] : []))
    const find = screen.getByTestId('argo-logs-find')
    fireEvent.change(find, { target: { value: 'e' } })
    const total = screen.getAllByTestId('find-drop-row').length
    expect(total).toBe(lines.length)
    expect([at(), screen.getByTestId('argo-logs-follow').getAttribute('aria-pressed')]).toEqual([[], 'true'])
    fireEvent.click(screen.getAllByTestId('find-drop-row')[1]!)
    expect(at()).toEqual([1])
    expect(screen.getByTestId('argo-logs-count').textContent).toBe(`2/${total}`)
    // Following would put the newest lines in their place.
    expect(screen.getByTestId('argo-logs-follow').getAttribute('aria-pressed')).toBe('false')
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(at()).toEqual([2 % total])
  })

  it('keeps the app Logs tab controls together above the scrolling lines', async () => {
    const pod = { name: 'payment-1', namespace: 'apps', health: 'Healthy' }
    pinLook({ css: ['workbench/vault/argo.css'] })
    const page = render(<ArgoPodLogs place={PLACE} app="payment" pod={pod} podPicker={<button>{pod.name}</button>} />).container
    await screen.findAllByTestId('argo-log-line')
    const controls = screen.getByTestId('argo-logs-tools')
    expectPinnedIn(controls, page)
    expect(controls).toContainElement(screen.getByRole('button', { name: pod.name }))
    expect(controls).toContainElement(screen.getByTestId('argo-logs-find'))
    expect(controls.nextElementSibling).toBe(screen.getByTestId('argo-logs-lines'))
  })

  it('in the details popup only the log box scrolls: it takes the height left under its toolbar, so the toolbar stays under the tabs', async () => {
    pinLook({ css: ['workbench/vault/argo.css'] })
    const rs = node('rs', 'ReplicaSet', { name: 'payment-7d9f8c6b5' })
    const pods = [node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', parents: ['rs'] }), node('p2', 'Pod', { name: 'payment-7d9f8c6b5-b2', parents: ['rs'] })]
    render(<ArgoNodeDrawer place={PLACE} app="payment" node={rs} owner={null} workload={null} pods={pods} trouble={false} initialTab="logs" onAct={() => undefined} onClose={() => undefined} />)
    const drawer = screen.getByTestId('argo-node-drawer')
    await within(drawer).findAllByTestId('argo-log-line')
    const box = within(drawer).getByTestId('argo-logs-lines')
    const classes = (el: Element): string[] => el.className.split(/\s+/)
    expect(box.contains(within(drawer).getByTestId('argo-logs-find'))).toBe(false)
    // The toolbar is above the box here, not pinned in a page: the popup does not scroll.
    expect(pinnedIn(within(drawer).getByTestId('argo-logs-tools'))).toBeNull()
    // The box scrolls and takes the room left; no height tied to the window, which the popup's room is not.
    expect(classes(box)).toEqual(expect.arrayContaining(['overflow-auto', 'flex-1']))
    expect(box.className).not.toMatch(/max-h-\[calc\(100vh/)
    // Everything from the box up to the popup's body hands the height down: a column that grows into its holder and may shrink.
    const body = within(drawer).getByTestId('argo-node-tab-body').parentElement!
    for (let el = box.parentElement!; el !== body; el = el.parentElement!) expect(classes(el)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'flex-1']))
    expect(classes(body)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'flex-1']))
  })
})
