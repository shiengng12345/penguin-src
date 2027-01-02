import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (await tauri.answer(cmd)) ?? storageAtStart(cmd)) }))

import { readFileSync } from 'node:fs'
import { expectPinnedIn, pinLook } from '@/test/pinned'
import { BELOW_PINS } from '../components/page'
import { ArgoMap } from './ArgoMap'
import type { ArgoAppDetail, ArgoTreeNode } from './opsApi'
import { resetOpsCache } from './opsCache'

const PLACE = { site: 'CP', env: 'QAT' }
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode>): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'demo', name: uid, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
/** Three workloads: payment-admin (a broken pod), member-admin and ledger-api, each with one version and one pod. */
const APP: ArgoAppDetail = {
  name: 'demo', project: 'default', namespace: 'demo', health: 'Degraded', sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false, verdict: { level: 'problem', zh: '句', en: 'sentence' },
  repo: 'git@example.invalid:demo/deploy.git', path: 'qat/demo', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [], resources: [], pods: [], history: [],
  tree: [
    node('d1', 'Deployment', { name: 'payment-admin', health: 'Degraded' }),
    node('r1', 'ReplicaSet', { name: 'payment-admin-5f6d', parents: ['d1'], revision: '3' }),
    node('p1', 'Pod', { name: 'payment-admin-5f6d-x2kqp', parents: ['r1'], health: 'Degraded', reason: 'CrashLoopBackOff' }),
    node('d2', 'Deployment', { name: 'member-admin' }),
    node('r2', 'ReplicaSet', { name: 'member-admin-9c1a', parents: ['d2'], revision: '2' }),
    node('p2', 'Pod', { name: 'member-admin-9c1a-mf8rt', parents: ['r2'] }),
    node('d3', 'Deployment', { name: 'ledger-api' }),
    node('r3', 'ReplicaSet', { name: 'ledger-api-77aa', parents: ['d3'], revision: '7' }),
    node('p3', 'Pod', { name: 'ledger-api-77aa-q8z4m', parents: ['r3'] }),
  ],
}
const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
/** The motion block's body: from its head to its matching brace. */
const motionBlock = (): string => {
  const start = css.indexOf('@media (prefers-reduced-motion: no-preference)')
  for (let i = css.indexOf('{', start), depth = 0; i < css.length; i++) {
    if (css[i] === '{') depth++
    if (css[i] === '}' && --depth === 0) return css.slice(start, i + 1)
  }
  return ''
}

let scrolled: Array<{ key: string | undefined; options: unknown }> = []
const show = () => render(<ArgoMap app={APP} place={PLACE} onResources={() => undefined} onChanged={() => undefined} onSyncApp={() => undefined} />)
const input = (): HTMLInputElement => screen.getByTestId('argo-map-find-input')
const type = (text: string): void => { fireEvent.change(input(), { target: { value: text } }) }
const key = (k: string, more: Record<string, unknown> = {}): boolean => fireEvent.keyDown(input(), { key: k, ...more })
const count = (): string | null => screen.queryByTestId('argo-map-find-count')?.textContent ?? null
const cards = (): HTMLElement[] => screen.getAllByTestId('argo-map-node')
const card = (k: string): HTMLElement => cards().find((one) => one.dataset.key === k)!
const found = (): Array<[string, string]> => cards().filter((one) => one.dataset.find).map((one) => [one.dataset.key!, one.dataset.find!])
const wantMotion = (reduce: boolean): void => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
}

beforeEach(() => {
  resetOpsCache()
  localStorage.clear()
  scrolled = []
  window.HTMLElement.prototype.scrollIntoView = vi.fn(function (this: HTMLElement, options?: unknown) { scrolled.push({ key: this.dataset.key, options }) })
  tauri.answer = (cmd) => (cmd === 'argocd_events' || cmd === 'argocd_logs' ? [] : cmd === 'argocd_manifest' ? { kind: 'Deployment' } : undefined)
})
afterEach(() => {
  vi.useRealTimers()
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('the relationship map\'s find: find and jump', () => {
  it('hides nothing: every card stays, the place it is on is ringed, the others found lightly marked, and the count says which of how many', () => {
    show()
    const before = cards().map((one) => one.dataset.key)
    type('admin')
    expect(cards().map((one) => one.dataset.key)).toEqual(before)
    expect(screen.queryByTestId('argo-map-found')).toBeNull()
    // A workload whose own name holds the text is one place: its version (named after it) is not counted again.
    expect(count()).toBe('1/2')
    expect(found()).toEqual([['d1', 'current'], ['d2', 'hit']])
    expect(card('d1').getAttribute('aria-current')).toBe('true')
    expect(card('d1').className).toContain('pg-card-current')
    expect(card('d2').className).toContain('pg-card-match')
    expect(card('d2').className).not.toContain('pg-card-current')
  })

  it('Enter / Shift+Enter and the ⌃ ⌄ buttons go to the next / previous place, wrapping round; Esc empties it and leaves', () => {
    show()
    input().focus()
    type('admin')
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    expect(key('Enter')).toBe(false)
    expect([count(), screen.queryByTestId('find-drop')]).toEqual(['1/2', null])
    expect(key('Enter')).toBe(false)
    expect([count(), found()[1]]).toEqual(['2/2', ['d2', 'current']])
    key('Enter')
    expect(count()).toBe('1/2')
    key('Enter', { shiftKey: true })
    expect(count()).toBe('2/2')
    fireEvent.click(screen.getByTestId('argo-map-find-prev'))
    expect(count()).toBe('1/2')
    fireEvent.click(screen.getByTestId('argo-map-find-next'))
    expect(count()).toBe('2/2')
    input().focus()
    key('Escape')
    expect(input().value).toBe('')
    expect(count()).toBeNull()
    expect(found()).toEqual([])
    expect(document.activeElement).not.toBe(input())
  })

  it('its list names each resource found; a workload is gone to, a pod and a Service (folded into its kind on the map) open their sheet', async () => {
    const withService = { ...APP, tree: [...APP.tree, node('s1', 'Service', { name: 'payment-admin-svc' })] }
    render(<ArgoMap app={withService} place={PLACE} onResources={() => undefined} onChanged={() => undefined} onSyncApp={() => undefined} />)
    type('payment')
    const rows = (): HTMLElement[] => screen.getAllByTestId('find-drop-row')
    expect(rows().map((row) => row.textContent)).toEqual([expect.stringMatching(/^Deploymentpayment-admin/), expect.stringMatching(/^Podpayment-admin-5f6d-x2kqpCrashLoopBackOff/), expect.stringMatching(/^Servicepayment-admin-svc/)])
    expect(screen.getByTestId('find-drop-total').textContent).toBe('3 resources')
    expect(within(rows()[1]!).getByText('CrashLoopBackOff').className).toContain('text-destructive')
    fireEvent.click(rows()[0]!)
    expect(found()).toEqual([['d1', 'current']])
    expect(screen.queryByTestId('argo-node-drawer')).toBeNull()
    fireEvent.click(input())
    fireEvent.click(rows()[2]!)
    expect(await screen.findByTestId('argo-kind-sheet')).toBeTruthy()
    expect(document.querySelector('[data-kind-row="s1"]')!.getAttribute('aria-current')).toBe('true')
  })

  it('only a Service has the name: the list still gives it, and nothing says nothing was found', () => {
    render(<ArgoMap app={{ ...APP, tree: [...APP.tree, node('s1', 'Service', { name: 'gateway' })] }} place={PLACE} onResources={() => undefined} onChanged={() => undefined} onSyncApp={() => undefined} />)
    type('gateway')
    expect(screen.getAllByTestId('find-drop-row')).toHaveLength(1)
    expect(screen.queryByTestId('argo-map-find-none')).toBeNull()
  })

  it('a pod\'s name or a version\'s hash lands on that version\'s card; in one row a workload, on the workload\'s row; switching view stays on it', () => {
    show()
    type('x2kqp')
    expect([count(), found()]).toEqual(['1/1', [['r1', 'current']]])
    expect(screen.getAllByTestId('argo-map-pod').filter((p) => p.dataset.match).map((p) => p.title)).toEqual(['payment-admin-5f6d-x2kqp'])
    fireEvent.click(screen.getByTestId('argo-map-style-rows'))
    expect([count(), found()]).toEqual(['1/1', [['d1', 'current']]])
    type('admin')
    key('Enter')
    key('Enter')
    expect(found()).toEqual([['d1', 'hit'], ['d2', 'current']])
    fireEvent.click(screen.getByTestId('argo-map-style-tree'))
    expect(found()).toEqual([['d1', 'hit'], ['d2', 'current']])
  })

  it('brings the place to the middle of the view: after a 160 ms pause in typing, at once on a key; smooth, or a jump for less motion', () => {
    vi.useFakeTimers()
    wantMotion(false)
    show()
    type('adm')
    type('admin')
    act(() => { vi.advanceTimersByTime(150) })
    expect(scrolled).toEqual([])
    act(() => { vi.advanceTimersByTime(20) })
    expect(scrolled).toEqual([{ key: 'd1', options: { block: 'center', inline: 'nearest', behavior: 'smooth' } }])
    key('Enter')
    key('Enter')
    expect(scrolled.at(-1)).toEqual({ key: 'd2', options: { block: 'center', inline: 'nearest', behavior: 'smooth' } })
    wantMotion(true)
    key('Enter')
    expect(scrolled.at(-1)).toEqual({ key: 'd1', options: { block: 'center', inline: 'nearest', behavior: 'auto' } })
    // Nothing found: nothing moves.
    scrolled = []
    type('zzz')
    act(() => { vi.advanceTimersByTime(400) })
    expect(scrolled).toEqual([])
  })

  it('opens a workload folded under its − when the place it goes to is in it', () => {
    show()
    fireEvent.click(within(card('d1').parentElement!).getByTestId('argo-map-fold'))
    expect(cards().map((one) => one.dataset.key)).not.toContain('r1')
    type('x2kqp')
    expect(found()).toEqual([['r1', 'current']])
  })

  it('fades the cards it did not find a little (look B), the broken ones too, but not the versions of a workload found; nothing fades when nothing is found', () => {
    show()
    type('member')
    const faded = cards().filter((one) => one.className.split(/\s+/).includes('opacity-55')).map((one) => one.dataset.key)
    expect(faded).toEqual(['#app', 'd1', 'r1', 'd3', 'r3'])
    expect(card('d1').dataset.trouble).toBe('true')
    type('zzz')
    expect(cards().filter((one) => one.className.includes('opacity-55'))).toEqual([])
    expect(new URLSearchParams(location.search).get('argofind')).toBeNull()
  })

  it('says calmly when nothing is found and moves nothing; the state chips still filter, and say how many All has', () => {
    show()
    const before = cards().map((one) => one.dataset.key)
    type('zzz')
    expect(count()).toBe('0/0')
    expect(screen.getByTestId('argo-map-find-count').className).toContain('text-destructive')
    expect(screen.getByTestId('argo-map-find-none').textContent).toBe('Nothing here matches “zzz”. The map stays where it is.')
    expect(cards().map((one) => one.dataset.key)).toEqual(before)
    key('Escape')
    fireEvent.click(screen.getByTestId('argo-map-show-ok'))
    expect(cards().map((one) => one.dataset.key).sort()).toEqual(['#app', 'd2', 'd3', 'r2', 'r3'])
    type('payment')
    expect(screen.getByTestId('argo-map-find-none').textContent).toBe('None under “Healthy”; 1 under All.Show all')
    fireEvent.click(within(screen.getByTestId('argo-map-find-none')).getByRole('button', { name: 'Show all' }))
    expect(screen.getByTestId('argo-map-show-all').getAttribute('aria-checked')).toBe('true')
    expect([count(), found()]).toEqual(['1/1', [['d1', 'current']]])
  })

  it('keeps the find and the filter pinned under the bar, and centres the place in what is seen below them', () => {
    pinLook({ css: ['workbench/vault/argo.css'] })
    const page = show().container
    // Owner 2026-12-06: they never scroll away, finding or not (argo.css .pg-argo-tools is sticky).
    const tools = screen.getByTestId('argo-map-tools')
    expectPinnedIn(tools, page)
    for (const id of ['argo-map-find-input', 'argo-map-filter']) expect(tools.contains(screen.getByTestId(id))).toBe(true)
    // What is read once (the sentence, the style switch) scrolls away: pinned too, the rows took half of a small window.
    for (const id of ['argo-map-lead', 'argo-map-style-tree']) expect(tools.contains(screen.getByTestId(id))).toBe(false)
    type('admin')
    key('Enter')
    key('Enter')
    // The pinned rows cover the top of the view: the place goes to the middle of what is seen below them. The page is
    // told how far down they reach (--pg-reach), and every card takes that as its scroll margin (BELOW_PINS); the page
    // itself is never padded (12-07: typing in the find then jumped the page).
    expect(scrolled.at(-1)).toEqual({ key: 'd2', options: expect.objectContaining({ block: 'center' }) })
    expect(card('d2').className.split(' ')).toContain(BELOW_PINS)
    expect(page.style.getPropertyValue('--pg-reach')).toMatch(/^\d+px$/)
  })

  it('⌘F or Ctrl+F puts the cursor in the find with its text selected; not while a sheet or a dialog is open over the map', async () => {
    show()
    type('admin')
    expect(fireEvent.keyDown(document, { key: 'f', metaKey: true })).toBe(false)
    expect(document.activeElement).toBe(input())
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, 5])
    input().blur()
    expect(fireEvent.keyDown(document, { key: 'F', ctrlKey: true })).toBe(false)
    expect(document.activeElement).toBe(input())
    input().blur()
    // A card's sheet is a modal dialog: ⌘F is left to it, and goes to the find of the tab it shows (概要's manifest find).
    fireEvent.click(card('d3'))
    expect(screen.getByRole('dialog').getAttribute('aria-modal')).toBe('true')
    const manifestFind = await screen.findByTestId('argo-manifest-find')
    ;(document.activeElement as HTMLElement | null)?.blur()
    expect(fireEvent.keyDown(document, { key: 'f', metaKey: true })).toBe(false)
    expect(document.activeElement).toBe(manifestFind)
    expect(document.activeElement).not.toBe(input())
  })

  it('a card\'s sheet takes the keyboard focus as it opens and gives it back to the card when it closes, opened from its foot too', async () => {
    show()
    card('d2').focus()
    fireEvent.keyDown(card('d2'), { key: 'Enter' })
    const dialog = screen.getByRole('dialog')
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(card('d2'))
    // A button that took no focus on its click (WebKit's buttons do not): the focus comes back to the card it is on.
    ;(document.activeElement as HTMLElement).blur()
    const version = card('r3')
    fireEvent.click(within(version).getByTestId('argo-map-open-events'))
    await waitFor(() => expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true))
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(card('r3'))
  })

  it('draws the ring without motion too, and runs it only in the motion block', () => {
    const motion = motionBlock()
    expect(motion).toMatch(/\.pg-card-current \{ animation: pg-current-in /)
    const outside = css.replace(motion, '')
    expect(outside).toMatch(/\.pg-card-current \{[^}]*border-color: var\(--color-primary\)[^}]*box-shadow/)
    expect(outside).toMatch(/\.pg-card-match \{ border-color: color-mix\(/)
  })
})
