import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { setLanguage } from '../lib/i18n'
import { en } from '../lib/i18n/en'
import { zh } from '../lib/i18n/zh'
import { BrokerLiveRow } from './BrokerLiveRow'
import type { BrokerLiveMessage } from './brokerTypes'

const message: BrokerLiveMessage = {
  topic: 'persistent://fixture/orders/created', ledger_id: 7, entry_id: 3, batch_index: null, publish_time_ms: Date.UTC(2026, 10, 28, 9, 30), producer_name: 'fixture-producer',
  key: 'order-1', properties: [], size: 42, body: { kind: 'withheld' }, limit: { chunk: 1 },
}
// Callbacks that never change, as a list hands them over: only the language reaches the memoised row.
const build = (): void => undefined
const canStart = (): boolean => true

describe('a live message row', () => {
  it('follows a language switch while it is open, though nothing draws it again', () => {
    render(<ul><BrokerLiveRow row={{ id: 1, message }} onBuild={build} canStartFrom={canStart} /></ul>)
    fireEvent.click(screen.getByRole('button', { expanded: false }))
    const words = (): string => screen.getByTestId('broker-live-detail').textContent!
    expect(words()).toContain(en['broker.live.limited'])
    try {
      act(() => setLanguage('zh', { remember: false }))
      expect(words()).toContain(zh['broker.live.limited'])
      expect(screen.getByTestId('broker-live-no-body').textContent).toBe(`${zh['broker.live.body.withheld']} 42 字节。`)
      expect(screen.getByTestId('broker-live-build').textContent).toBe(zh['broker.live.build'])
    } finally {
      act(() => setLanguage('en', { remember: false }))
    }
  })
})
