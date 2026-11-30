import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { brokerApi } from '../brokerApi'
import { RATE_MIN_MS, rateInOver } from './queueModel'
import type { FollowedMessage, QueueSnapshot } from './queueTypes'
import { FOLLOW_MS, POLL_MS, RECENT_READS, useQueueSnapshot } from './useQueueSnapshot'

const TOPIC = 'persistent://public/default/orders'

/** A broker taking 3 messages a second into one partition; each read takes 40 ms to answer. */
function broker() {
  const t0 = performance.now()
  const starts: Array<{ at: number; cursors: boolean; quick: boolean }> = []
  vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation((_call, _input, ask) => new Promise((resolve) => {
    starts.push({ at: performance.now() - t0, cursors: ask.cursors, quick: ask.quick === true })
    setTimeout(() => {
      const counted = Math.floor(((performance.now() - t0) * 3) / 1000)
      const data: QueueSnapshot = {
        fullName: TOPIC, partitioned: false, partitionCount: null, metricsAreLowerBounds: false,
        partitions: [{ index: 0, name: TOPIC, msgRateIn: 0, msgRateOut: 0, msgInCounter: String(1000 + counted), subscriptions: [], cursors: null, lastConfirmedEntry: null }],
        cursors: ask.cursors ? 'read' : 'notRequested', cursorError: null, progress: [], observedAt: '', statsElapsedMs: 1,
      }
      resolve({ ok: true, status: 200, data })
    }, 40)
  }))
  return { starts, now: () => performance.now() - t0 }
}

const step = async (ms: number): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
const followOne: FollowedMessage[] = [{ messageId: '538:4040', partition: 0 }]

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

describe('the queue view’s reads', () => {
  it('reads at once when following starts, keeps the pace when it ends, and every rate spans a real window', async () => {
    const { starts } = broker()
    const rates: Array<number | null> = []
    const { result, rerender } = renderHook(({ follow }: { follow: readonly FollowedMessage[] }) => useQueueSnapshot('c1', TOPIC, true, follow), { initialProps: { follow: [] as readonly FollowedMessage[] } })
    const landed = () => { const read = result.current.read; if (read.phase === 'ready') rates.push(rateInOver(read.recent)) }
    // Each step ends as a read lands (a read takes 40 ms): the first draw (the stats alone), then the cursors at once
    // (the next timer tick).
    await step(81); landed()
    await step(POLL_MS + 40); landed()
    await step(100)
    // A send is acknowledged 140 ms after a read began: the first proof is read at once, with cursors. The view's read
    // after its first draw had them too (it counts a batched lane's entries); the one after it did not.
    rerender({ follow: followOne })
    await step(40); landed()
    expect(starts.map((one) => one.cursors)).toEqual([false, true, false, true])
    expect(starts[1]!.at - starts[0]!.at).toBeLessThan(50)
    expect(starts[3]!.at - starts[2]!.at).toBeLessThan(400)
    // Every subscription read it: no read at once, the next comes at the normal pace.
    await step(FOLLOW_MS + 40); landed()
    rerender({ follow: [] })
    await step(1000)
    expect(starts).toHaveLength(5)
    await step(POLL_MS); landed()
    expect(starts).toHaveLength(6)
    expect(starts[5]!.at - starts[4]!.at).toBeGreaterThanOrEqual(POLL_MS)
    // 3 a second throughout: no read, however close to the one before, shows 0 or 20.
    expect(rates[0]).toBe(0)
    for (const rate of rates.slice(1)) expect(rate).toBeGreaterThan(2.5)
    for (const rate of rates.slice(1)) expect(rate).toBeLessThan(3.5)
  })

  it('reads the cursors once per view: right after its first draw, not again when shown again, and again in a new view', async () => {
    const { starts } = broker()
    const first = renderHook(({ shown }: { shown: boolean }) => useQueueSnapshot('c1', TOPIC, shown, []), { initialProps: { shown: true } })
    await step(81)
    await step(POLL_MS + 40)
    first.rerender({ shown: false })
    first.rerender({ shown: true })
    await step(40)
    expect(starts.map((one) => one.cursors)).toEqual([false, true, false, false])
    expect(starts.map((one) => one.quick)).toEqual([true, false, false, false])
    first.unmount()
    renderHook(() => useQueueSnapshot('c1', TOPIC, true, []))
    await step(80)
    expect(starts.map((one) => one.cursors)).toEqual([false, true, false, false, false, true])
  })

  it('draws the stats alone first, and its read with the cursors does not wait for the poll', async () => {
    const { starts } = broker()
    const { result } = renderHook(() => useQueueSnapshot('c1', TOPIC, true, []))
    await step(45)
    // The first draw is on screen while the cursors are still being read: asked for at once, not a poll later.
    const read = result.current.read
    if (read.phase !== 'ready') throw new Error('not drawn')
    expect(read.snapshot.cursors).toBe('notRequested')
    expect(starts.map(({ cursors, quick }) => ({ cursors, quick }))).toEqual([{ cursors: false, quick: true }, { cursors: true, quick: false }])
    expect(starts[1]!.at).toBeLessThan(50)
  })

  it('once a topic\'s entries were counted its first read needs no cursors; a press of Send reads them at once', async () => {
    const { starts } = broker()
    const view = renderHook(({ pressing }: { pressing: boolean }) => useQueueSnapshot('c1', TOPIC, true, [], { counted: true, pressing }), { initialProps: { pressing: false } })
    await step(40)
    expect(starts.map((one) => one.cursors)).toEqual([false])
    // Send pressed a second later: the cursors now, so the look before the message is from just before it landed.
    await step(1000)
    view.rerender({ pressing: true })
    await step(40)
    expect(starts.map((one) => one.cursors)).toEqual([false, true])
    expect(starts[1]!.at - starts[0]!.at).toBeLessThan(POLL_MS)
    // The press ends: the reads keep their pace, without the cursors.
    view.rerender({ pressing: false })
    await step(POLL_MS + 40)
    expect(starts.map((one) => one.cursors)).toEqual([false, true, false])
  })

  it('a press while nothing has been read yet (the open rule\'s question) reads nothing more', async () => {
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue({ ok: false, status: 0, code: 'OPEN_CONFIRM_REQUIRED', message: 'idle', retryable: false })
    const view = renderHook(({ pressing }: { pressing: boolean }) => useQueueSnapshot('c1', TOPIC, true, [], { pressing }), { initialProps: { pressing: false } })
    await step(40)
    view.rerender({ pressing: true })
    await step(40)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('keeps each read once, however often the page renders, and starts again when shown again', async () => {
    broker()
    const { result, rerender } = renderHook(({ shown }: { shown: boolean }) => useQueueSnapshot('c1', TOPIC, shown, []), { initialProps: { shown: true } })
    for (let i = 0; i < RECENT_READS + 2; i++) await step(i === 0 ? 40 : POLL_MS + 40)
    rerender({ shown: true })
    rerender({ shown: true })
    const read = result.current.read
    if (read.phase !== 'ready') throw new Error('not read')
    expect(read.recent).toHaveLength(RECENT_READS)
    expect(new Set(read.recent.map((one) => one.at)).size).toBe(RECENT_READS)
    expect(read.recent[RECENT_READS - 1]!.at).toBe(read.at)
    expect(read.recent[1]!.at - read.recent[0]!.at).toBeGreaterThanOrEqual(RATE_MIN_MS)
    rerender({ shown: false })
    rerender({ shown: true })
    await step(40)
    const again = result.current.read
    if (again.phase !== 'ready') throw new Error('not read')
    expect(again.recent).toHaveLength(1)
    expect(again.previous).toBeNull()
  })
})
