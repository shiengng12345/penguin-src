// The Vault page's new look (ui-premium S6): a long name cut in its middle only when it does not fit, and the page's
// facts drawn in the frame's status bar only while the page is the one shown. Addresses and secrets are made up.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({ answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined }))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => (await tauri.answer(cmd, args)) ?? storageAtStart(cmd)),
}))

import { PLACES } from '@/test/capability-fixtures'
import { setLanguage } from '../lib/i18n'
import { en as EN } from '../lib/i18n/en'
import { ShellSlotsProvider, type ShellSlotTargets } from '../shell/slots'
import { Caps } from './capabilities'
import type { OpsError } from './opsApi'
import { resetOpsCache } from './opsCache'
import { clock, hostsInMono, middleCut, MiddleCut } from './parts'
import { PaneShown, PaneTrouble } from './paneState'
import { VaultPane } from './VaultPane'

const PLACE = { site: 'CP', env: 'UAT' }
const secret = (path: string) => ({ path, data: { DB_HOST: 'pg.example.net:5432', DB_PASSWORD: 'fake-password-0000' }, version: 7, createdTime: '2026-12-28T08:42:00Z', deleted: false, destroyed: false })
const answer = (cmd: string, args: Record<string, unknown>): unknown => {
  const path = (args.args as Record<string, unknown> | undefined)?.path
  if (cmd === 'vault_mounts') return [{ path: 'kv', version: '2' }]
  if (cmd === 'vault_list') return path === '' ? ['api', 'worker'] : []
  if (cmd === 'vault_read') return secret(String(path))
  if (cmd === 'ai_permissions_list') return []
  return undefined
}

beforeEach(() => {
  resetOpsCache()
  setLanguage('en', { remember: false })
  tauri.answer = answer
})

describe('the error page\'s reason', () => {
  it('draws each host name in mono and leaves the rest as it is (REVIEW-1 #9)', () => {
    const { container } = render(<p>{hostsInMono('平台没有回应：等了 10 秒（vault.sa-qat.example.invalid:8200）')}</p>)
    expect([...container.querySelectorAll('[data-testid="problem-host"]')].map((el) => el.textContent)).toEqual(['vault.sa-qat.example.invalid:8200'])
    expect(container.textContent).toBe('平台没有回应：等了 10 秒（vault.sa-qat.example.invalid:8200）')
    expect(hostsInMono('version 1.2 failed')).toBe('version 1.2 failed')
  })
})

describe('a long name, cut in its middle', () => {
  // 8 px a character: what fits in `room` px.
  const fits = (room: number) => (shown: string): boolean => shown.length * 8 <= room

  it('is whole when it fits, and otherwise keeps more of its start than its end around one 「…」', () => {
    expect(middleCut('admin/uat', fits(200))).toBe('admin/uat')
    const name = 'payment-gateway-settlement-reconciliation-worker-uat-lane-e'
    const cut = middleCut(name, fits(160))
    expect(cut.length * 8).toBeLessThanOrEqual(160)
    expect(cut).toContain('…')
    const [head, tail] = cut.split('…') as [string, string]
    expect(name.startsWith(head)).toBe(true)
    expect(name.endsWith(tail)).toBe(true)
    expect(head.length).toBeGreaterThanOrEqual(tail.length)
    // The longest that fits: one more character would not.
    expect((cut.length + 1) * 8).toBeGreaterThan(160)
    expect(middleCut(name, () => false)).toBe('…')
  })

  describe('drawn', () => {
    const widths = { client: 0, scroll: 0 }
    const real = {
      client: Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth'),
      scroll: Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth'),
      canvas: HTMLCanvasElement.prototype.getContext,
    }
    beforeEach(() => {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => widths.client })
      Object.defineProperty(Element.prototype, 'scrollWidth', { configurable: true, get() { return (this as HTMLElement).textContent!.length * 8 } })
      HTMLCanvasElement.prototype.getContext = (() => ({ font: '', measureText: (text: string) => ({ width: text.length * 8 }) })) as unknown as typeof HTMLCanvasElement.prototype.getContext
    })
    afterEach(() => {
      // jsdom keeps clientWidth on Element: the stand-in on HTMLElement goes.
      if (real.client) Object.defineProperty(HTMLElement.prototype, 'clientWidth', real.client)
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth
      if (real.scroll) Object.defineProperty(Element.prototype, 'scrollWidth', real.scroll)
      HTMLCanvasElement.prototype.getContext = real.canvas
    })

    it('keeps the whole name where it fits; cut, the whole name is its title and accessible name, and it comes back whole when there is room', () => {
      const name = 'payment-gateway-settlement-reconciliation-worker-uat-lane-e'
      widths.client = 1000
      render(<div><MiddleCut text={name} /></div>)
      const shown = (): HTMLElement => document.querySelector(`[data-text="${name}"]`)!
      expect(shown().textContent).toBe(name)
      expect(shown().getAttribute('title')).toBeNull()
      widths.client = 200
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(shown().textContent).toContain('…')
      expect(shown().textContent!.length * 8).toBeLessThanOrEqual(198)
      expect(shown().getAttribute('title')).toBe(name)
      expect(shown().getAttribute('aria-label')).toBe(name)
      widths.client = 1000
      act(() => { window.dispatchEvent(new Event('resize')) })
      expect(shown().textContent).toBe(name)
      expect(shown().getAttribute('title')).toBeNull()
    })
  })

  it('jsdom lays nothing out: the name stays whole and nothing is measured', () => {
    const spy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    render(<MiddleCut text="admin/uat" />)
    expect(screen.getByText('admin/uat')).toBeInTheDocument()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('a time is month-day hour:minute in the local zone, and nothing when there is none', () => {
    const at = new Date(2026, 11, 28, 16, 42).getTime()
    expect(clock(at)).toBe('12-28 16:42')
    expect(clock(null)).toBe('')
    expect(clock('not a time')).toBe('')
  })
})

describe('the status bar\'s end', () => {
  /** A frame with only a status-bar end: the page's facts land in it. */
  function Frame(props: { shown: boolean; onTrouble?(trouble: boolean): void }): ReactElement {
    const [end, setEnd] = useState<HTMLElement | null>(null)
    // One reporter for the page's life, as the module gives.
    const [report] = useState(() => props.onTrouble ?? ((): void => undefined))
    const slots: ShellSlotTargets = { sites: null, tools: null, statusStart: null, statusEnd: end }
    return (
      <ShellSlotsProvider value={slots}>
        <footer ref={setEnd} data-testid="frame-end" />
        <PaneShown.Provider value={props.shown}>
          <PaneTrouble.Provider value={report}>
            <Caps.Provider value={PLACES.direct}><VaultPane place={PLACE} vaultUrl={null} onCompare={() => undefined} /></Caps.Provider>
          </PaneTrouble.Provider>
        </PaneShown.Provider>
      </ShellSlotsProvider>
    )
  }

  it('says what the secret holds, its version, the JSON\'s keys and what the AI may do — only while the page is shown', async () => {
    const view = render(<Frame shown />)
    fireEvent.click(await screen.findByText('api'))
    const end = screen.getByTestId('frame-end')
    await waitFor(() => expect(end.querySelector('[data-testid="vault-ai-note"]')).not.toBeNull())
    expect(end.querySelector('[data-testid="vault-status-keys"]')!.textContent).toBe(EN['json.keys_other'].replace('{count}', '2'))
    expect(end.textContent).toContain(EN['ops.vault.version_n'].replace('{n}', '7'))
    expect(end.querySelector('[data-testid="vault-status-hints"]')!.textContent).toContain(EN['json.hint_path'])
    // Nothing of it under the page itself (the frame has the one status bar).
    expect(screen.queryByTestId('vault-status')).toBeNull()
    expect(screen.getByTestId('vault-json').querySelector('[data-testid="json-status"]')).toBeNull()
    // Kept out of sight (another page shown), the page writes nothing there.
    view.rerender(<Frame shown={false} />)
    expect(end.childElementCount).toBe(0)
    view.rerender(<Frame shown />)
    expect(end.querySelector('[data-testid="vault-ai-note"]')).not.toBeNull()
  })

  it('where the read did not reach Vault: its reason in red and when this place was read last; the module is told', async () => {
    const told: boolean[] = []
    const timeout: OpsError = { code: 'TIMEOUT', message_zh: '平台没有回应：等了 10 秒（vault.example.net）', message_en: 'No answer within 10 s (vault.example.net).', retryable: true }
    tauri.answer = (cmd, args) => { if (cmd === 'vault_read') throw timeout; return answer(cmd, args) }
    render(<Frame shown onTrouble={(on) => told.push(on)} />)
    fireEvent.click(await screen.findByText('api'))
    const end = screen.getByTestId('frame-end')
    await waitFor(() => expect(end.querySelector('[data-testid="vault-status-error"]')!.textContent).toBe(timeout.message_en))
    expect(end.querySelector('[data-testid="vault-status-last"]')!.textContent).toMatch(/^Last read: \d\d-\d\d \d\d:\d\d$/)
    expect(told.at(-1)).toBe(true)
    // The page itself: the problem, centred under its title, no list note beside it.
    expect(screen.getByRole('heading', { name: EN['ops.vault.unreachable_title'] })).toBeInTheDocument()
    expect(screen.getAllByTestId('ops-problem')).toHaveLength(1)
  })

  it('a list that could not be read is said once, quietly, in the list; why is said where the secret would be', async () => {
    const refused: OpsError = { code: 'FORBIDDEN', message_zh: '不能列出。', message_en: 'Not allowed to list.', retryable: false }
    tauri.answer = (cmd, args) => { if (cmd === 'vault_list') throw refused; return answer(cmd, args) }
    const told: boolean[] = []
    render(<Frame shown onTrouble={(on) => told.push(on)} />)
    expect((await screen.findByTestId('vault-list-failed')).textContent).toBe(EN['ops.vault.list_failed'])
    expect(screen.getByRole('heading', { name: EN['ops.vault.list_failed_title'] })).toBeInTheDocument()
    expect(screen.getByTestId('ops-problem').textContent).toContain(refused.message_en)
    // Vault answered (it refused): not 连不上.
    expect(told.includes(true)).toBe(false)
  })
})
