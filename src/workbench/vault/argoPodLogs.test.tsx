import { render, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))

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

describe('a pod log in Ops › Argo CD', () => {
  it('shows an epoch time as a clock, in a cell that cuts what does not fit instead of running into the level; the time as written on hover', async () => {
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
    // On a page (not in a popup) the window's height still bounds the box.
    expect(screen.getByTestId('argo-logs-lines').className).toContain('max-h-[calc(100vh-280px)]')
  })

  it('in the details popup only the log box scrolls: it takes the height left under its toolbar, so the toolbar stays under the tabs', async () => {
    const rs = node('rs', 'ReplicaSet', { name: 'payment-7d9f8c6b5' })
    const pods = [node('p1', 'Pod', { name: 'payment-7d9f8c6b5-a1', parents: ['rs'] }), node('p2', 'Pod', { name: 'payment-7d9f8c6b5-b2', parents: ['rs'] })]
    render(<ArgoNodeDrawer place={PLACE} app="payment" node={rs} owner={null} workload={null} pods={pods} trouble={false} initialTab="logs" onAct={() => undefined} onClose={() => undefined} />)
    const drawer = screen.getByTestId('argo-node-drawer')
    await within(drawer).findAllByTestId('argo-log-line')
    const box = within(drawer).getByTestId('argo-logs-lines')
    const classes = (el: Element): string[] => el.className.split(/\s+/)
    expect(box.contains(within(drawer).getByTestId('argo-logs-find'))).toBe(false)
    // The box scrolls and takes the room left; no height tied to the window, which the popup's room is not.
    expect(classes(box)).toEqual(expect.arrayContaining(['overflow-auto', 'flex-1']))
    expect(box.className).not.toMatch(/max-h-\[calc\(100vh/)
    // Everything from the box up to the popup's body hands the height down: a column that grows into its holder and may shrink.
    const body = within(drawer).getByTestId('argo-node-tab-body').parentElement!
    for (let el = box.parentElement!; el !== body; el = el.parentElement!) expect(classes(el)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'flex-1']))
    expect(classes(body)).toEqual(expect.arrayContaining(['flex', 'flex-col', 'min-h-0', 'flex-1']))
  })
})
