// One log's row as the owner approved it on 2026-11-28 (docs/upgrade/final/mockups/sls-density-2026-11-28): number │
// time │ names │ values, a chip per value (the rest behind "+N"), ⌘F opening "+N", the unnamed field, V1 names.
import { fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined)) }))

import { setLanguage } from '@/workbench/lib/i18n'
import type { SlsLog } from '../opsApi'
import type { SlsDisplay } from '../opsLocal'
import { chipsOf, LogRow, nameColumns } from './SlsLogs'
import { FindTerms } from './SlsObject'
import { DEFAULT_DISPLAY } from './SlsView'

const NOW_S = Math.floor(new Date(2026, 10, 27, 17, 38, 7).getTime() / 1000)
const NODE = 'ap-southeast-1.172.31.9.9'
const IMAGE = 'platform-registry-vpc.ap-southeast-1.cr.aliyuncs.com/payment-private/demo-sw:1.0.0__20261128-09-52'
const k8s = (patch: Partial<SlsLog> = {}): SlsLog => ({
  time: NOW_S, source: '172.31.9.9', topic: '', packId: 'PACK-1', packMeta: '0|meta|1|0',
  tags: { __hostname__: NODE, __receive_time__: String(NOW_S + 2), _node_ip_: '172.31.9.9', _node_name_: NODE, _image_name_: IMAGE, cluster: 'demo-cluster' },
  fields: { '': 'payment-private-rollout', _container_name_: 'payment-private-rollout', content: 'INFO ok' },
  ...patch,
})

function Row(props: { log: SlsLog; terms?: string[] | null; display?: SlsDisplay; onPick?: (pick: unknown) => void }): ReactElement {
  return (
    <FindTerms.Provider value={props.terms ?? null}>
      <LogRow log={props.log} n={1} name="1" display={props.display ?? DEFAULT_DISPLAY} open unfold={false} fields={null}
        onToggle={() => undefined} onPick={props.onPick ?? (() => undefined)} onContext={() => undefined} onCopy={() => undefined} />
    </FindTerms.Provider>
  )
}
const chipTexts = (): string[] => within(screen.getByTestId('sls-log-chips')).getAllByTestId('sls-chip').map((one) => one.textContent ?? '')

beforeEach(() => setLanguage('en'))

describe('a chip per value', () => {
  it('a tag repeating a shown value and the receive time wait behind +N; the kept chip says which tag has its value too', () => {
    render(<Row log={k8s()} />)
    // The source, the host, the pack id, the image and the cluster: once each.
    expect(chipTexts().filter((text) => text === '172.31.9.9')).toHaveLength(1)
    expect(chipTexts().filter((text) => text === NODE)).toHaveLength(1)
    const more = screen.getByTestId('sls-chip-more')
    expect(more.textContent).toBe('+3')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    expect(more.parentElement!.getAttribute('data-tip')).toContain('__receive_time__')
    const host = screen.getAllByTestId('sls-chip').find((one) => one.textContent === NODE)!
    expect(host.parentElement!.getAttribute('data-tip')).toMatch(/_node_name_.*has this value too/)
    fireEvent.click(more)
    expect(more.getAttribute('aria-expanded')).toBe('true')
    expect(chipTexts().filter((text) => text === NODE)).toHaveLength(2)
    expect(chipTexts().filter((text) => text === '172.31.9.9')).toHaveLength(2)
  })

  it('a chip shows its whole value up to 48 characters; past that the middle gives way and the image keeps its name and version', () => {
    const chips = chipsOf(k8s())
    expect(chips.find((one) => one.id === '__hostname__')!.shown).toBe(NODE)
    const image = chips.find((one) => one.id === '_image_name_')!.shown
    expect(image.length).toBe(48)
    expect(image.endsWith('/demo-sw:1.0.0__20261128-09-52')).toBe(true)
    expect(image).toContain('…')
    const long = chipsOf(k8s({ tags: { uid: 'x'.repeat(60) + 'ABCDEFGHIJKL' } })).find((one) => one.id === 'uid')!.shown
    expect(long.endsWith('…ABCDEFGHIJKL')).toBe(true)
  })

  it('⌘F opens +N when what it looks for is behind it, and leaves it alone otherwise', () => {
    const log = k8s()
    const received = chipsOf(log).find((one) => one.id === '__receive_time__')!.shown
    const { rerender } = render(<Row log={log} terms={['nothing-like-this']} />)
    expect(screen.getByTestId('sls-chip-more').getAttribute('aria-expanded')).toBe('false')
    rerender(<Row log={log} terms={[received.split(' ').at(-1)!]} />)
    expect(screen.getByTestId('sls-chip-more').getAttribute('aria-expanded')).toBe('true')
    expect(chipTexts()).toContain(received)
  })
})

describe('the names column', () => {
  it('a field SLS gives no name keeps its row, named in words; its value menu is every field’s', () => {
    const onPick = vi.fn()
    render(<Row log={k8s()} onPick={onPick} />)
    const fields = screen.getByTestId('sls-log-fields')
    expect(fields.textContent).toContain('(no name)')
    const value = within(fields).getAllByTestId('sls-value').find((one) => one.textContent === 'payment-private-rollout')!
    fireEvent.click(value)
    expect(onPick).toHaveBeenCalledWith(expect.objectContaining({ kind: 'field', key: '', value: 'payment-private-rollout' }))
  })

  it('V1: a name sits right, a faint colon after it outside the part that is cut, the whole name on hover', () => {
    const name = 'kubernetes.labels.app_kubernetes_io_name'
    render(<Row log={k8s({ fields: { [name]: 'demo', content: 'x' } })} />)
    const inner = screen.getByText(name)
    expect(inner.className).toContain('truncate')
    expect(inner.className).toContain('max-w-[24ch]')
    const outer = inner.parentElement!
    expect(outer.className).toContain("after:content-[':']")
    expect(outer.className).toContain('justify-self-end')
    expect(outer.getAttribute('title')).toBe(name)
    expect(screen.getByText('content').parentElement!.getAttribute('title')).toBeNull()
  })
})

describe('the time column', () => {
  it('is as wide as its format needs, the same on every log: the date over the clock, one text', () => {
    const widths = (['short', 'full', 'iso'] as const).map((timeFormat) => {
      const { unmount } = render(<Row log={k8s()} display={{ ...DEFAULT_DISPLAY, timeFormat }} />)
      const row = screen.getByTestId('sls-log')
      const width = row.style.getPropertyValue('--sls-time')
      expect(screen.getByTestId('sls-log-time').className).toContain('break-keep')
      unmount()
      return width
    })
    expect(widths).toEqual(['4.75em', '6em', '14em'])
  })
})

describe('names column width', () => {
  it('counts a wide character as two and a field with no name as its label', () => {
    expect(nameColumns('_time_')).toBe(6)
    expect(nameColumns('级别')).toBe(4)
    setLanguage('zh')
    expect(nameColumns('')).toBe(10)
    setLanguage('en')
    expect(nameColumns('')).toBe('(no name)'.length)
  })
})
