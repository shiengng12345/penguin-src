import { describe, expect, it } from 'vitest'

import { activeTab, brokerTabsReducer as next, startTabs } from './brokerTabs'

const two = next(next(startTabs('a', 'orders'), { type: 'added', id: 'b' }), { type: 'routed', topic: 'payments' })

describe('Broker tabs', () => {
  it('an address moves the tab on show, unless another tab already has that topic', () => {
    expect(two.tabs.map((tab) => tab.topic)).toEqual(['orders', 'payments'])
    const back = next(two, { type: 'routed', topic: 'orders' })
    expect(back.activeId).toBe('a')
    expect(back.tabs.map((tab) => tab.topic)).toEqual(['orders', 'payments'])
    expect(next(back, { type: 'routed', topic: 'orders', panel: 'state' }).tabs[0]!.panel).toBe('state')
  })

  it('an empty address never jumps to another empty tab', () => {
    const empties = next(startTabs('a', ''), { type: 'added', id: 'b' })
    expect(next(empties, { type: 'routed', topic: '' }).activeId).toBe('b')
  })

  it('the same address twice changes nothing', () => {
    expect(next(two, { type: 'routed', topic: 'payments' })).toBe(two)
  })

  it('closing the one on show goes right, then left; closing the last leaves a new one', () => {
    const three = next(next(two, { type: 'added', id: 'c' }), { type: 'routed', topic: 'refunds' })
    const middle = next(three, { type: 'selected', id: 'b' })
    expect(next(middle, { type: 'closed', ids: ['b'], id: 'x' }).activeId).toBe('c')
    expect(next(three, { type: 'closed', ids: ['c'], id: 'x' }).activeId).toBe('b')
    expect(next(three, { type: 'closed', ids: ['a'], id: 'x' }).activeId).toBe('c')
    const gone = next(three, { type: 'closed', ids: ['a', 'b', 'c'], id: 'x' })
    expect(activeTab(gone)).toEqual({ id: 'x', topic: '', panel: undefined })
  })
})
