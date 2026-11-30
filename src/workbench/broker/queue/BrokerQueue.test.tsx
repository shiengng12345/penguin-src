import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { brokerApi } from '../brokerApi'
import type { BrokerSendAnswer, BrokerSendRow } from '../brokerApi'
import { startSendFlow, type SendFlow } from '../sendFlow'
import { formatDate, t } from '../../lib/i18n'
import { BrokerQueue, FOLLOW_FOR_MS, forgetQueueViews, partitionTopic, ticketTitle, withLedger, type BrokerQueueProps, type Ticket } from './BrokerQueue'
import { QueueScene } from './queueScene'
import type { QueueSnapshot, QueueSubscription, SubscriptionProgress } from './queueTypes'

const SNAPSHOT: QueueSnapshot = {
  fullName: 'persistent://public/default/orders', partitioned: true, partitionCount: 2, metricsAreLowerBounds: false,
  partitions: [0, 1].map((index) => ({
    index, name: `persistent://public/default/orders-partition-${index}`, msgRateIn: 1, msgRateOut: 1, msgInCounter: String(100 + index),
    subscriptions: [{ name: 'fixture-audit', subType: 'Shared', msgBacklog: 20 + index, msgRateOut: 0.5, consumers: 1 }, { name: 'fixture-worker', subType: 'Shared', msgBacklog: 2, msgRateOut: 1, consumers: 2 }],
    cursors: null, lastConfirmedEntry: null,
  })),
  cursors: 'notRequested', cursorError: null, progress: [], observedAt: '', statsElapsedMs: 1,
}
const TOPIC = 'persistent://public/default/orders'
const RECEIPT = { ledger_id: '42', entry_id: '7', partition: 1 }

const answer = (over: Partial<BrokerSendAnswer>): BrokerSendAnswer => ({
  outcome: 'ACKED', ledger_id: 'k1', receipt: null, code: null, reason: null, topic: null, identity: null, event_id: null, traceparent: null, violations: [], rows: [], ...over,
})
const ready = (data: QueueSnapshot) => ({ ok: true as const, status: 200, data })
const withSubs = (subs: QueueSubscription[], from: QueueSnapshot = SNAPSHOT): QueueSnapshot => ({ ...from, partitions: from.partitions.map((p) => ({ ...p, subscriptions: subs })) })
const sub = (name: string, msgBacklog: number, consumers = 1): QueueSubscription => ({ name, subType: 'Shared', msgBacklog, msgRateOut: 1, consumers })
const proving = (subscriptions: SubscriptionProgress[], data: QueueSnapshot = SNAPSHOT): QueueSnapshot =>
  ({ ...data, cursors: 'read', progress: [{ messageId: '42:7', partition: 1, position: { ledgerId: 42, entryId: 7 }, subscriptions }] })
const proof = (subscription: string, state: SubscriptionProgress['state'], aheadEstimate: number | null = null): SubscriptionProgress =>
  ({ subscription, state, proven: state === 'read' || state === 'delivered', aheadEstimate })

function view(flow: SendFlow, over: Partial<BrokerQueueProps> = {}) {
  const props: BrokerQueueProps = {
    connection: { id: 'c1', name: 'fixture', stopped: false, adminReads: true },
    topic: TOPIC, shown: true, flow, sendPlace: null, composer: <p>composer</p>, notes: null, resendable: true, onFindMessage: () => undefined,
    ...over,
  }
  return <BrokerQueue {...props} />
}

const tickets = () => screen.queryAllByTestId('broker-queue-ticket')
const phases = () => tickets().map((one) => one.getAttribute('data-phase'))
const title = (at = 0) => tickets()[at]?.querySelector('.tt')?.textContent ?? ''
const hero = () => screen.getByTestId('broker-queue-hero').textContent
const asked = (call: unknown[]) => call[2] as { cursors: boolean; messages: readonly unknown[] }
/** With fake timers: what is due by then lands (a read's answer, the effects after it). */
const flush = async (ms = 0): Promise<void> => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
/** An answer 40 ms after it was asked for (with fake timers): a first draw is on screen before the read after it lands. */
const in40ms = <T,>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), 40))

/** Web Animations as WKWebView has them (jsdom has none, so the picture would place everything at once): each one
 *  finishes after its duration. */
function animateForReal(): void {
  Element.prototype.animate = function animate(_frames: unknown, options?: number | KeyframeAnimationOptions): Animation {
    const running = { onfinish: null as (() => void) | null, cancel() {}, finish() {} }
    const ms = typeof options === 'number' ? options : Number(options?.duration ?? 0) + Number(options?.delay ?? 0)
    window.setTimeout(() => running.onfinish?.(), ms)
    return running as unknown as Animation
  } as typeof Element.prototype.animate
}

function ledgerRow(over: Partial<BrokerSendRow>): BrokerSendRow {
  return {
    id: 'r1', idempotency_key: 'r1', state: 'ACKED', fence_epoch: 1, void_token: null, content_digest_hex: null, connection_id: 'c1', connection_version: 1,
    token_purpose: null, token_version: null, topic: TOPIC, size_bytes: 2, has_pending_bytes: false, receipt: { ledger_id: '42', entry_id: '9', partition: 0 },
    safe_error: null, duplicate_digest_hex: null, identity: null, event_name: null, event_version: null, event_id: null, traceparent: null, compat_group: null,
    resolution: null, created_at_ms: 1_000, updated_at_ms: 1_050, ...over,
  }
}

beforeEach(() => {
  forgetQueueViews()
  localStorage.clear()
  vi.spyOn(brokerApi, 'listSends').mockResolvedValue({ ok: true, status: 200, data: { items: [], next_after: null } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  delete (Element.prototype as { animate?: unknown }).animate
})

describe('the queue view', () => {
  it('reads the opened topic and shows the furthest-behind subscription’s total', async () => {
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(hero()).toBe('41'))
    // The view's first read takes the cursors too: they count a batched lane's entries.
    expect(read).toHaveBeenCalledWith(expect.anything(), { connection_id: 'c1', topic: TOPIC }, { cursors: true, messages: [] }, false)
    expect(screen.getByTestId('broker-queue-subs').textContent).toContain('fixture-worker')
  })

  it('says in the stage that the queue is being read until the first read lands, then the picture takes its place', async () => {
    let answer: (value: Awaited<ReturnType<typeof brokerApi.queueSnapshot>>) => void = () => {}
    vi.spyOn(brokerApi, 'queueSnapshot').mockReturnValue(new Promise((resolve) => { answer = resolve }))
    render(view(startSendFlow('k0')))
    const loading = screen.getByTestId('broker-queue-loading')
    expect(loading.textContent).toBe(t('broker.queue.loading'))
    expect(loading.getAttribute('role')).toBe('status')
    expect(within(screen.getByTestId('broker-queue-stage')).getByTestId('broker-queue-loading')).toBe(loading)
    await act(async () => { answer(ready(SNAPSHOT)) })
    await waitFor(() => expect(hero()).toBe('41'))
    expect(screen.queryByTestId('broker-queue-loading')).toBeNull()
  })

  it('reads nothing while it is not on show', async () => {
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    render(view(startSendFlow('k0'), { shown: false }))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)) })
    expect(read).not.toHaveBeenCalled()
  })

  it('an idle topic asks first and reads nothing until the person agrees; meanwhile no number is claimed', async () => {
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue({ ok: false, status: 0, code: 'OPEN_CONFIRM_REQUIRED', message: 'idle', retryable: false })
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(screen.getByTestId('broker-open-confirm')).toBeTruthy())
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0]![3]).toBe(false)
    // Nothing was read: no 0 unread, no "nobody reads it", no count of subscriptions reading.
    expect(hero()).toBe('–')
    expect(screen.queryByText(t('broker.queue.noSubs'))).toBeNull()
    expect(screen.getByTestId('broker-queue-rate-out').textContent).toContain(t('broker.queue.rateOutUnknown'))
    expect(screen.getByTestId('broker-queue-rate-out').textContent).not.toMatch(/\d/)
  })

  it('a read that fails after a good one shows no number as now, and keeps the picture still under a veil', async () => {
    vi.useFakeTimers()
    let fail = false
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async () => (fail ? { ok: false, status: 503, code: 'SOURCE_UNAVAILABLE', message: 'The broker did not answer', retryable: true } : ready(SNAPSHOT)))
    const { container } = render(view(startSendFlow('k0')))
    await flush()
    expect(hero()).toBe('41')
    expect(container.querySelectorAll('.lane')).toHaveLength(2)
    fail = true
    await flush(5_000)
    expect(screen.getByText('The broker did not answer')).toBeTruthy()
    expect(hero()).toBe('–')
    expect(screen.queryByTestId('broker-queue-subs')).toBeNull()
    expect(screen.queryByText(t('broker.queue.noSubs'))).toBeNull()
    // The last good picture stays, still and veiled: its lanes are not cut, nor drawn as current.
    expect(screen.getByTestId('broker-queue-veil')).toBeTruthy()
    expect(container.querySelectorAll('.lane')).toHaveLength(2)
    expect(container.querySelector('.bq')!.classList.contains('paused')).toBe(true)
  })

  it('keeps reading, and following, while the stage is scrolled away: only the picture stops', async () => {
    vi.useFakeTimers()
    let report: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null
    vi.stubGlobal('IntersectionObserver', class {
      constructor(seen: (entries: Array<{ isIntersecting: boolean }>) => void) { report = seen }
      observe(): void {}
      disconnect(): void {}
    })
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k0')
    const { container, rerender } = render(view(idle))
    await flush()
    act(() => report!([{ isIntersecting: false }]))
    expect(container.querySelector('.bq')!.classList.contains('paused')).toBe(true)
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    const before = read.mock.calls.length
    await flush(3_000)
    expect(read.mock.calls.length).toBeGreaterThan(before)
    expect(asked(read.mock.calls.at(-1)!)).toEqual({ cursors: true, messages: [{ messageId: '42:7', partition: 1 }] })
  })

  it('draws each read once: a switch of picture replays nothing, and one that rebuilt it only puts the heads back', async () => {
    vi.useFakeTimers()
    const update = vi.spyOn(QueueScene.prototype, 'update')
    // Five partitions: the track draws them all, the counters four, so 柜台 rebuilds the picture.
    let reads = 0
    const five = (): QueueSnapshot => ({
      ...SNAPSHOT, partitionCount: 5,
      partitions: [0, 1, 2, 3, 4].map((index) => ({ ...SNAPSHOT.partitions[0]!, index, name: `${TOPIC}-partition-${index}`, msgInCounter: String(100 + reads * 5) })),
    })
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async () => { reads += 1; return ready(five()) })
    render(view(startSendFlow('k0')))
    await flush()
    await flush(5_000)
    expect(update).toHaveBeenCalledTimes(2)
    expect(update.mock.calls[1]![0].map((lane) => lane.arrivals)).toEqual([5, 5, 5, 5, 5])
    fireEvent.click(screen.getByRole('button', { name: '2D' }))
    fireEvent.click(screen.getByRole('button', { name: '3D' }))
    expect(update).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: t('broker.queue.counterMode') }))
    expect(update).toHaveBeenCalledTimes(3)
    expect(update.mock.calls[2]![0].map((lane) => lane.arrivals)).toEqual([0, 0, 0, 0])
  })

  it('the first read after opening, and after a pause, puts the heads where it says at once', async () => {
    vi.useFakeTimers()
    const update = vi.spyOn(QueueScene.prototype, 'update')
    let backlog = 20
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(() => in40ms(ready(withSubs([sub('fixture-audit', backlog), sub('fixture-worker', 2)]))))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush(40)
    // The first draw (the stats alone) puts them; the read with the cursors right after moves them.
    expect(update).toHaveBeenCalledTimes(1)
    expect(update.mock.calls[0]![0][0]).toEqual({ part: 0, arrivals: null, backlogs: [20, 2], answered: true })
    await flush(41)
    expect(update).toHaveBeenCalledTimes(2)
    expect(update.mock.calls[1]![0][0]).toEqual({ part: 0, arrivals: 0, backlogs: [20, 2], answered: true })
    rerender(view(idle, { shown: false }))
    backlog = 900
    rerender(view(idle, { shown: true }))
    await flush(40)
    expect(update).toHaveBeenCalledTimes(3)
    expect(update.mock.calls[2]![0][0]).toEqual({ part: 0, arrivals: null, backlogs: [900, 2], answered: true })
  })

  it('a batched lane moves by the entries the broker added, the unit its backlog counts, and the hero says so', async () => {
    vi.useFakeTimers()
    const update = vi.spyOn(QueueScene.prototype, 'update')
    // 606 messages a read in 10 entries: a producer batching, as the broker counts it.
    let reads = 0
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async () => {
      reads += 1
      return ready({ ...SNAPSHOT, partitions: SNAPSHOT.partitions.map((p) => ({ ...p, msgInCounter: String(606 * reads), lastConfirmedEntry: { ledgerId: 574 + p.index, entryId: 10 * reads - 1 } })) })
    })
    render(view(startSendFlow('k0')))
    await flush()
    await flush(5_000)
    expect(update.mock.calls[1]![0].map((lane) => lane.arrivals)).toEqual([10, 10])
    expect(screen.getByTestId('broker-queue-hero-tip').textContent).toContain(t('broker.queue.heroTip'))
  })

  it('a batched lane stays in entries between reads of the cursors, by the entries per message it last showed', async () => {
    vi.useFakeTimers()
    const update = vi.spyOn(QueueScene.prototype, 'update')
    // 606 messages a read in about 10 entries. The first draw counts no entries (the stats alone); the two reads after it
    // do (the cursors are read: the topic's first look, then a followed send), 12 across a ledger change; the last only
    // messages.
    let reads = 0
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(() => {
      reads += 1
      const entries = reads >= 2 && reads <= 3 ? String(100 + 12 * (reads - 2)) : null
      return in40ms(ready({ ...SNAPSHOT, partitions: SNAPSHOT.partitions.map((p) => ({ ...p, msgInCounter: String(6060 + 606 * (reads - 2)), entriesAddedCounter: entries, lastConfirmedEntry: entries === null ? null : { ledgerId: 570 + reads, entryId: 4 } })) }))
    })
    const { unmount } = render(view(startSendFlow('k0')))
    await flush(40)
    await flush(41)
    await flush(5_040)
    await flush(5_040)
    // From the first draw to the read with the cursors: its messages, in the entries per message that read counted.
    expect(update.mock.calls.map((call) => call[0].map((lane) => lane.arrivals))).toEqual([[null, null], [10, 10], [12, 12], [10, 10]])
    // Opened again: the entries per message are kept with the topic's tickets.
    unmount()
    update.mockClear()
    render(view(startSendFlow('k0')))
    await flush(40)
    await flush(5_040)
    expect(update.mock.calls[1]![0].map((lane) => lane.arrivals)).toEqual([10, 10])
  })

  it('reads the cursors on the topic\'s first read in the run and at a press of Send, not on every return to it', async () => {
    vi.useFakeTimers()
    // A read with the cursors counts each partition's entries: 50 for 100 messages.
    const counted = (): QueueSnapshot => ({ ...SNAPSHOT, cursors: 'read', partitions: SNAPSHOT.partitions.map((p) => ({ ...p, entriesAddedCounter: '50' })) })
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => ready(ask.cursors ? counted() : SNAPSHOT))
    const cursors = () => read.mock.calls.map((call) => asked(call).cursors)
    const idle = startSendFlow('k0')
    const first = render(view(idle))
    await flush()
    // The first draw is the stats alone; the cursors right after it.
    expect(cursors()).toEqual([false, true])
    first.unmount()
    // Back to 队列 (another tab and back): its entries per message are known, so no cursors.
    const { rerender } = render(view(idle))
    await flush()
    expect(cursors()).toEqual([false, true, false])
    // Send pressed: the cursors at once, so the look a read is proven against is from just before the message.
    rerender(view({ ...idle, busy: 'sending' }))
    await flush()
    expect(cursors()).toEqual([false, true, false, true])
    expect(asked(read.mock.calls.at(-1)!).messages).toEqual([])
  })

  it('says what is measured on focus and to a screen reader; the picture itself is for the eyes', async () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const { container } = render(view(startSendFlow('k0')))
    await waitFor(() => expect(hero()).toBe('41'))
    for (const id of ['broker-queue-rate-in', 'broker-queue-rate-out', 'broker-queue-hero-tip']) expect(screen.getByTestId(id).getAttribute('tabindex')).toBe('0')
    expect(screen.getByTestId('broker-queue-rate-in').textContent).toContain(t('broker.queue.rateInTip'))
    expect(screen.getByTestId('broker-queue-rate-out').textContent).toContain(t('broker.queue.rateOutTip'))
    const layers = container.querySelectorAll('.stage > .view')
    expect(layers).toHaveLength(4)
    layers.forEach((layer) => expect(layer.getAttribute('aria-hidden')).toBe('true'))
  })

  it('counts in English with one and with many', async () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(withSubs([sub('fixture-audit', 4, 1)])))
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(screen.getByTestId('broker-queue-subs').textContent).toContain('1 consumer'))
    expect(screen.getByTestId('broker-queue-subs').textContent).not.toContain('1 consumers')
    expect(screen.getByTestId('broker-queue-rate-out').textContent).toContain('Read out (1 subscription)')
  })

  it('a read with no partition back says so: no number, and never that nobody reads the topic', async () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready({ ...SNAPSHOT, partitionCount: 3, metricsAreLowerBounds: true, partitions: [] }))
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(screen.getByText(t('broker.queue.noPartitions'))).toBeTruthy())
    expect(hero()).toBe('–')
    expect(screen.queryByText(t('broker.queue.noSubs'))).toBeNull()
    expect(screen.queryByTestId('broker-queue-subs')).toBeNull()
    expect(screen.getByTestId('broker-queue-rate-out').textContent).toContain(t('broker.queue.rateOutUnknown'))
    expect(screen.getByTestId('broker-queue-rate-out').textContent).not.toMatch(/\d/)
    expect(screen.getByTestId('broker-queue-rate-in').textContent).not.toMatch(/\d/)
  })

  it('names Pulsar\'s own readers on one quiet line by the subscriptions, never as subscriptions', async () => {
    const others = (index: number) => [{ name: 'penguin-live-3f2a', kind: 'reader' as const }, ...(index === 0 ? [{ name: 'reader-cd18', kind: 'reader' as const }] : []), { name: '__compaction', kind: 'compaction' as const }]
    const withOthers = (from: QueueSnapshot): QueueSnapshot => ({ ...from, partitions: from.partitions.map((p) => ({ ...p, others: others(p.index) })) })
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(withOthers(SNAPSHOT)))
    const { unmount } = render(view(startSendFlow('k0')))
    await waitFor(() => expect(screen.getByTestId('broker-queue-others')).toBeTruthy())
    // Each name once, however many partitions it reads.
    expect(screen.getByTestId('broker-queue-others').textContent).toBe(
      `${t('broker.queue.othersReaders', { names: 'penguin-live-3f2a and reader-cd18' })} · ${t('broker.queue.othersCompaction', { name: '__compaction' })}`,
    )
    expect(screen.getByTestId('broker-queue-rate-out').textContent).toContain('Read out (2 subscriptions together)')
    // Under the cards, never a row of their grid (it would keep its empty columns from folding away).
    expect(screen.getByTestId('broker-queue-others').closest('.bq-subs')).toBeNull()
    unmount()
    // No subscription, a Reader reading: not "nobody reads it".
    read.mockResolvedValue(ready(withOthers(withSubs([]))))
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(screen.getByText(t('broker.queue.noSubsOthers'))).toBeTruthy())
    expect(screen.queryByText(t('broker.queue.noSubs'))).toBeNull()
    expect(screen.getByTestId('broker-queue-others').textContent).toContain('penguin-live-3f2a')
  })
})

describe('the 3D picture on a slow machine', () => {
  it('falls back to 2D once a run, and never over a 3D the person chose, in this view or the next', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] })
    animateForReal()
    // A stutter: a frame every 120 ms.
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => window.setTimeout(() => run(performance.now()), 120))
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const pressed = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-pressed')
    // The first read lands (the picture starts moving), then the frames are watched.
    const watched = async (): Promise<void> => { await flush(); await flush(6_000) }
    const first = render(view(startSendFlow('k0')))
    await watched()
    expect(screen.getByText(t('broker.queue.fellBack'))).toBeTruthy()
    expect(pressed('2D')).toBe('true')
    expect(localStorage.getItem('penguin.broker.dim')).toBeNull()
    first.unmount()
    // Later in the same run: 2D from the start, and the note is not said again.
    const second = render(view(startSendFlow('k0')))
    await watched()
    expect(pressed('2D')).toBe('true')
    expect(screen.queryByText(t('broker.queue.fellBack'))).toBeNull()
    // The person chooses 3D: it holds here, and in the next view too.
    fireEvent.click(screen.getByRole('button', { name: '3D' }))
    await watched()
    expect(pressed('3D')).toBe('true')
    second.unmount()
    render(view(startSendFlow('k0')))
    await watched()
    expect(pressed('3D')).toBe('true')
    expect(screen.queryByText(t('broker.queue.fellBack'))).toBeNull()
  })
})

describe('your sends', () => {
  it('a send becomes a ticket from the flow’s own answer, and its message is then followed by id and partition', async () => {
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await waitFor(() => expect(read).toHaveBeenCalled())
    rerender(view({ ...idle, busy: 'sending' }))
    expect(phases()).toEqual(['sending'])
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    expect(tickets()[0]!.textContent).toContain('42:7')
    await waitFor(() => expect(read.mock.calls.some((call) => asked(call).messages.length === 1)).toBe(true), { timeout: 6000 })
    expect(asked(read.mock.calls.find((call) => asked(call).messages.length === 1)!)).toEqual({ cursors: true, messages: [{ messageId: '42:7', partition: 1 }] })
  }, 10_000)

  it('a refused send keeps its reason; an unknown one says it is not sure', async () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, answer: answer({ outcome: 'NOT_SENT', reason: 'Broker did not confirm in 5 s', code: 'timeout' }) }))
    expect(phases()).toEqual(['refused'])
    // The broker's reason stays on the ticket: its own sentence, or the catalog's words for a code it gave.
    expect(tickets()[0]!.textContent).toContain('Broker did not confirm in 5 s')
    // Nothing went, under a key that is new now: pressing again is a new send.
    expect(within(tickets()[0]!).getByRole('button', { name: t('broker.queue.again') })).toBeTruthy()
    rerender(view({ ...idle, busy: 'sending', answer: null }))
    rerender(view({ ...idle, answer: answer({ outcome: 'UNKNOWN', reason: 'lost' }) }))
    expect(phases()[0]).toBe('unsure')
    rerender(view({ ...idle, busy: 'sending', answer: null }))
    rerender(view({ ...idle, answer: answer({ outcome: 'NOT_SENT', reason: 'timed out', code: 'TIMEOUT' }) }))
    expect(tickets()[0]!.textContent).toContain(t('broker.refusal.TIMEOUT'))
    // Every code a send can answer has the page's words; a general one keeps Rust's own sentence after them.
    const failed = 'The broker connection failed before a receipt was available.'
    rerender(view({ ...idle, busy: 'sending', answer: null }))
    rerender(view({ ...idle, answer: answer({ outcome: 'NOT_SENT', reason: failed, code: 'internal' }) }))
    expect(tickets()[0]!.textContent).toContain(t('broker.refusal.internal', { detail: failed }))
    rerender(view({ ...idle, busy: 'sending', answer: null }))
    rerender(view({ ...idle, answer: answer({ outcome: 'NOT_SENT', reason: 'The Shared Producer was rejected or is already busy.', code: 'producerConflict' }) }))
    expect(tickets()[0]!.textContent).toContain(t('broker.refusal.producerConflict'))
    expect(tickets()[0]!.textContent).not.toContain('Shared Producer')
  })

  it('an earlier send still under way or unknown under this key is never a bounce, and points to its row', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    for (const code of ['OUTCOME_UNKNOWN', 'ALREADY_SENDING']) {
      rerender(view({ ...idle, busy: 'sending' }))
      rerender(view({ ...idle, busy: null, answer: answer({ outcome: 'REFUSED', ledger_id: null, code, reason: 'x' }) }))
      const ticket = tickets()[0]!
      expect(ticket.getAttribute('data-phase')).toBe('unsure')
      expect(within(ticket).queryByRole('button', { name: t('broker.queue.again') })).toBeNull()
      expect(within(ticket).getByRole('link', { name: t('broker.queue.checkLedger') }).getAttribute('href')).toBe('#broker/sends/k1')
    }
    // A definite refusal under a kept key would only be refused again: no 再发一次 either.
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ outcome: 'REFUSED', ledger_id: null, code: 'TOPIC_MISSING', reason: 'x' }) }))
    expect(phases()[0]).toBe('refused')
    expect(within(tickets()[0]!).queryByRole('button', { name: t('broker.queue.again') })).toBeNull()
  })

  it('a press that ends without a new answer still settles: none is left sending', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    // An UNKNOWN, then a press again under its kept key: Rust sends nothing and says so in a note.
    rerender(view({ ...idle, busy: 'sending' }))
    const unknown: SendFlow = { ...idle, busy: null, answer: answer({ outcome: 'UNKNOWN', ledger_id: 'k1', reason: 'lost' }) }
    rerender(view(unknown))
    rerender(view({ ...unknown, busy: 'sending', note: null }))
    expect(phases()).toEqual(['sending', 'unsure'])
    rerender(view({ ...unknown, busy: null, note: { reason: t('broker.refusal.OUTCOME_UNKNOWN'), code: 'OUTCOME_UNKNOWN' } }))
    // That press sent nothing: no ticket of its own, and its number is given back.
    expect(phases()).toEqual(['unsure'])
    expect(tickets()[0]!.textContent).toContain('#1')
    // The same failure twice, then too busy to check: each press settles.
    const lost: SendFlow = { ...idle, busy: null, failure: 'database is locked' }
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view(lost))
    rerender(view({ ...lost, busy: 'sending' }))
    rerender(view(lost))
    expect(phases()).toEqual(['unsure', 'unsure', 'unsure'])
    expect(tickets()[0]!.textContent).toContain('#3')
    rerender(view({ ...lost, busy: 'sending' }))
    rerender(view({ ...lost, busy: null, note: { reason: 'Too many checks at once', code: 'VALIDATION_BUSY' } }))
    expect(phases()).toEqual(['refused', 'unsure', 'unsure', 'unsure'])
  })

  it('the card of a press that sent nothing leaves the screen', async () => {
    vi.useFakeTimers()
    animateForReal()
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    const unknown: SendFlow = { ...idle, busy: null, answer: answer({ outcome: 'UNKNOWN', ledger_id: 'k1', reason: 'lost' }) }
    rerender(view(unknown))
    await flush(1_000)
    rerender(view({ ...unknown, busy: 'sending', note: null }))
    await flush(1_000)
    // The card flies from the Send button and waits on <body>, over the page.
    const card = t('broker.queue.flying', { n: 2 })
    expect(screen.getByText(card)).toBeTruthy()
    rerender(view({ ...unknown, busy: null, note: { reason: 'x', code: 'OUTCOME_UNKNOWN' } }))
    await flush(1_000)
    expect(screen.queryByText(card)).toBeNull()
  })

  it('a press answered "no result yet" under a key whose ticket is open sent nothing: no second ticket for it', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    // The first press's answer is lost: not sure, the key kept.
    rerender(view({ ...idle, busy: 'sending' }))
    const lost: SendFlow = { ...idle, busy: null, failure: 'connection reset' }
    rerender(view(lost))
    // Pressed again while Rust still holds that send: this press sent nothing; the first ticket goes on saying it.
    rerender(view({ ...lost, busy: 'sending' }))
    rerender(view({ ...lost, busy: null, failure: null, answer: answer({ outcome: 'REFUSED', ledger_id: 'k1', code: 'ALREADY_SENDING', reason: 'x' }) }))
    expect(phases()).toEqual(['unsure'])
    expect(tickets()[0]!.textContent).toContain('#1')
    // The next press is #2 again: the number of the one that sent nothing is given back.
    rerender(view({ ...lost, busy: 'sending', answer: null }))
    expect(tickets()[0]!.textContent).toContain('#2')
  })

  it('a press under a key Penguin refused before is never that refusal\'s: its receipt, or its "no result yet", is its own', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    const said = () => tickets().map((one) => [one.querySelector('.no')!.textContent, one.getAttribute('data-phase')])
    const press = (key: string, then: BrokerSendAnswer): void => {
      rerender(view({ ...idle, idempotencyKey: key, busy: 'sending', answer: null }))
      rerender(view({ ...idle, idempotencyKey: key, busy: null, answer: then }))
    }
    const notChecked = answer({ outcome: 'REFUSED', ledger_id: null, code: 'TOPIC_NOT_CHECKED', reason: 'x' })
    // #1: the topic not checked yet, so nothing left and the key is kept. #2 under it: a send under that key made in
    // 发送与观察 is still going. That is no refusal's: #2 is not sure, and #1 still says it sent nothing.
    press('k1', notChecked)
    press('k1', answer({ outcome: 'REFUSED', ledger_id: 'k1', code: 'ALREADY_SENDING', reason: 'x' }))
    expect(said()).toEqual([['#2', 'unsure'], ['#1', 'refused']])
    expect(title(1)).toBe(t('broker.queue.tk.notSent'))
    // #3: the receipt of that send. #2 stood for it, and takes it.
    press('k1', answer({ outcome: 'REPLAYED', ledger_id: 'k1', receipt: RECEIPT }))
    expect(said()).toEqual([['#2', 'acked'], ['#1', 'refused']])
    // Another key: #3 refused, then #4 answered with the receipt of a send under it that has no ticket here.
    press('k2', notChecked)
    press('k2', answer({ outcome: 'REPLAYED', ledger_id: 'k2', receipt: { ledger_id: '42', entry_id: '8', partition: 0 } }))
    expect(said()).toEqual([['#4', 'acked'], ['#3', 'refused'], ['#2', 'acked'], ['#1', 'refused']])
    expect(tickets()[0]!.textContent).toContain('42:8')
  })

  it('says how long the broker took only for a press this view saw end', () => {
    vi.useFakeTimers()
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const took = (ms: number) => t('broker.queue.tk.ms', { ms: String(ms) })
    const first = render(view(idle))
    first.rerender(view({ ...idle, busy: 'sending' }))
    vi.advanceTimersByTime(40)
    first.rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    expect(tickets()[0]!.textContent).toContain(took(40))
    first.rerender(view({ ...idle, idempotencyKey: 'k2', busy: 'sending' }))
    // 发送与观察 for two minutes; the ACK comes a second after the press, while the view is away.
    first.unmount()
    vi.advanceTimersByTime(120_000)
    render(view({ ...idle, idempotencyKey: 'k3', busy: null, answer: answer({ ledger_id: 'k2', receipt: { ledger_id: '42', entry_id: '8', partition: 0 } }) }))
    expect(phases()).toEqual(['acked', 'acked'])
    // Settled on looking again: the time away is not the broker's, so no time is said.
    const timing = new RegExp(t('broker.queue.tk.ms', { ms: '§' }).replace('§', '[\\d,]+'))
    expect(tickets()[0]!.textContent).not.toMatch(timing)
    expect(tickets()[1]!.textContent).toContain(took(40))
  })

  it('Penguin\'s own refusal lights no "sent" step, nothing left; the broker\'s lights it and stops at the way in', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    const steps = () => [...tickets()[0]!.querySelectorAll('.bq-steps li')].map((li) => [li.className, li.textContent])
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ outcome: 'REFUSED', ledger_id: null, code: 'targetNotAllowed', reason: 'x' }) }))
    expect(title()).toBe(t('broker.queue.tk.notSent'))
    expect(steps()).toEqual([['x', t('broker.queue.step.notSent')]])
    rerender(view({ ...idle, idempotencyKey: 'k2', busy: 'sending', answer: null }))
    rerender(view({ ...idle, idempotencyKey: 'k3', busy: null, answer: answer({ outcome: 'NOT_SENT', ledger_id: 'k2', code: 'targetNotAllowed', reason: 'x' }) }))
    expect(title()).toBe(t('broker.queue.tk.refused'))
    expect(steps()).toEqual([['ok', t('broker.queue.step.sent') + t('broker.queue.stepState.done')], ['x', t('broker.queue.step.blocked')]])
  })

  it('a decision on a send whose outcome was unknown is said on its ticket, and asks for none any more', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    rerender(view({ ...idle, busy: 'sending' }))
    const unknown: SendFlow = { ...idle, busy: null, answer: answer({ outcome: 'UNKNOWN', ledger_id: 'k1', code: 'unknownSendOutcome', reason: 'lost' }) }
    rerender(view(unknown))
    expect(title()).toBe(t('broker.queue.tk.unsure'))
    expect(within(tickets()[0]!).getByRole('link', { name: t('broker.queue.checkLedger') })).toBeTruthy()
    rerender(view({ ...unknown, decided: { k1: ledgerRow({ id: 'k1', state: 'UNKNOWN', receipt: null, resolution: 'CONFIRMED_SENT' }) } }))
    expect(title()).toBe(t('broker.queue.tk.decidedSent'))
    expect(tickets()[0]!.querySelector('.bq-stamp')!.textContent).toBe(t('broker.queue.stamp.confirmed'))
    expect(within(tickets()[0]!).queryByRole('link', { name: t('broker.queue.checkLedger') })).toBeNull()
  })

  it('a replayed receipt settles the earlier ticket under its key as queued, never as not sure', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle))
    rerender(view({ ...idle, busy: 'sending' }))
    const lost: SendFlow = { ...idle, busy: null, failure: 'connection reset' }
    rerender(view(lost))
    expect(phases()).toEqual(['unsure'])
    rerender(view({ ...lost, busy: 'sending' }))
    rerender(view({ ...lost, busy: null, failure: null, answer: answer({ outcome: 'REPLAYED', ledger_id: 'k1', receipt: RECEIPT }) }))
    expect(phases()).toEqual(['acked'])
    expect(tickets()[0]!.textContent).toContain('#1')
    expect(tickets()[0]!.textContent).toContain('42:7')
    expect(title()).toBe(t('broker.queue.tk.queued'))
  })

  it('sends again from a ticket only when the box holds the topic shown', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const refused: SendFlow = { ...idle, busy: null, answer: answer({ outcome: 'NOT_SENT', reason: 'timed out', code: 'timeout' }) }
    const { rerender } = render(view(idle, { resendable: false }))
    rerender(view({ ...idle, busy: 'sending' }, { resendable: false }))
    rerender(view(refused, { resendable: false }))
    expect(within(tickets()[0]!).queryByRole('button', { name: t('broker.queue.again') })).toBeNull()
    rerender(view(refused, { resendable: true }))
    expect(within(tickets()[0]!).getByRole('button', { name: t('broker.queue.again') })).toBeTruthy()
  })

  it('looks a message up at its own partition', () => {
    expect(partitionTopic(TOPIC, 1)).toBe(`${TOPIC}-partition-1`)
    expect(partitionTopic(TOPIC, null)).toBe(TOPIC)
    expect(partitionTopic(`${TOPIC}-partition-1`, 1)).toBe(`${TOPIC}-partition-1`)
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const found = vi.fn()
    const idle = startSendFlow('k1')
    const { rerender } = render(view(idle, { onFindMessage: found }))
    rerender(view({ ...idle, busy: 'sending' }, { onFindMessage: found }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }, { onFindMessage: found }))
    fireEvent.click(within(tickets()[0]!).getByRole('button', { name: t('broker.queue.find') }))
    expect(found).toHaveBeenCalledWith('42:7', 1)
  })

  it('keeps its tickets when the view goes and comes back, and settles a send that ended meanwhile', () => {
    vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    const idle = startSendFlow('k1')
    const first = render(view(idle))
    first.rerender(view({ ...idle, busy: 'sending' }))
    first.rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    first.rerender(view({ ...idle, idempotencyKey: 'k2', busy: 'sending' }))
    // 发送与观察, 在消息里找, another topic or module: the view goes, and the answer comes while it is away.
    first.unmount()
    const { rerender } = render(view({ ...idle, idempotencyKey: 'k3', busy: null, answer: answer({ ledger_id: 'k2', receipt: { ledger_id: '42', entry_id: '8', partition: 0 } }) }))
    expect(phases()).toEqual(['acked', 'acked'])
    expect(tickets().map((one) => one.querySelector('.no')!.textContent)).toEqual(['#2', '#1'])
    rerender(view({ ...idle, idempotencyKey: 'k3', busy: 'sending' }))
    expect(tickets()[0]!.querySelector('.no')!.textContent).toBe('#3')
  })

  it('opens with what the send history knows: a recent send from elsewhere gets a ticket and is followed', async () => {
    vi.spyOn(brokerApi, 'listSends').mockResolvedValue({ ok: true, status: 200, data: { items: [ledgerRow({ id: 'r2', receipt: RECEIPT, created_at_ms: Date.now() - 5_000, updated_at_ms: Date.now() - 4_900 })], next_after: null } })
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockResolvedValue(ready(SNAPSHOT))
    render(view(startSendFlow('k0')))
    await waitFor(() => expect(tickets()).toHaveLength(1))
    expect(tickets()[0]!.textContent).toContain(t('broker.queue.tk.fromLedger'))
    expect(brokerApi.listSends).toHaveBeenCalledWith(expect.anything(), { state: 'ACKED', connection_id: 'c1', topic: TOPIC, limit: 12 })
    await waitFor(() => expect(read.mock.calls.some((call) => asked(call).messages.length === 1)).toBe(true), { timeout: 6000 })
  }, 10_000)

  it('lights each step by its own subscription’s proof, and says once what was newly proved', async () => {
    vi.useFakeTimers()
    // archive-job appears after the send and sorts first; the cursors judged only the two that were there.
    let archive = false
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => {
      const data = withSubs([...(archive ? [sub('archive-job', 3)] : []), sub('audit-sink', 3), sub('refund-worker', 3)])
      return ready(ask.cursors ? proving([proof('audit-sink', 'delivered'), proof('refund-worker', 'read')], data) : data)
    })
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    expect(screen.getByTestId('broker-queue-said').textContent).toContain(t('broker.queue.flag.readBy', { sub: 'refund-worker' }))
    archive = true
    await flush(3_000)
    const steps = [...tickets()[0]!.querySelectorAll('.bq-steps li')]
    const step = (name: string) => steps.find((li) => li.textContent!.startsWith(t('broker.queue.step.read', { sub: name })))!
    expect(step('archive-job').className).toBe('')
    expect(step('audit-sink').className).toBe('now')
    expect(step('audit-sink').getAttribute('data-tip')).toBe(t('broker.queue.flag.delivered', { sub: 'audit-sink' }))
    expect(step('refund-worker').className).toBe('ok')
    expect(step('refund-worker').textContent).toContain(t('broker.queue.stepState.done'))
  })

  it('says when following ended, with the words it last had, and follows again on 继续跟踪', async () => {
    vi.useFakeTimers()
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) =>
      ready(ask.cursors ? proving([proof('fixture-audit', 'waiting', 5), proof('fixture-worker', 'read')]) : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    const words = t('broker.queue.tk.someRead', { read: 'fixture-worker', rest: 'fixture-audit' })
    expect(title()).toBe(words)
    vi.setSystemTime(Date.now() + FOLLOW_FOR_MS)
    await flush(3_000)
    await flush(5_000)
    expect(title()).toContain(words)
    expect(title()).not.toBe(words)
    expect(asked(read.mock.calls.at(-1)!)).toEqual({ cursors: false, messages: [] })
    fireEvent.click(screen.getByRole('button', { name: t('broker.queue.followAgain') }))
    await flush()
    expect(asked(read.mock.calls.at(-1)!)).toEqual({ cursors: true, messages: [{ messageId: '42:7', partition: 1 }] })
    expect(title()).toBe(words)
  })

  it('a cursor past it with no acknowledgement seen is said as it is, never as read, and ends following', async () => {
    vi.useFakeTimers()
    const forget = vi.spyOn(QueueScene.prototype, 'forget')
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) =>
      ready(ask.cursors ? proving([proof('fixture-audit', 'passed'), proof('fixture-worker', 'read')]) : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    const words = t('broker.queue.tk.readPassed', { read: 'fixture-worker', sub: 'fixture-audit' })
    expect(title()).toBe(words)
    const step = [...tickets()[0]!.querySelectorAll('.bq-steps li')].find((li) => li.textContent!.startsWith(t('broker.queue.step.read', { sub: 'fixture-audit' })))!
    // A mark of its own, its words in sight: never the unlit "not yet", never the read step's dot.
    expect(step.className).toBe('past')
    expect(step.querySelector('span:not(.sr-only)')?.textContent).toBe(t('broker.queue.stepState.passed'))
    expect(step.getAttribute('data-tip')).toBe(t('broker.queue.flag.passed', { sub: 'fixture-audit' }))
    expect(screen.getByTestId('broker-queue-said').textContent).toContain(t('broker.queue.flag.passed', { sub: 'fixture-audit' }))
    // The cursors have no more to say about it: no longer followed, and the picture lets it go.
    expect(forget).toHaveBeenCalledWith('1')
    await flush(5_000)
    expect(asked(read.mock.calls.at(-1)!)).toEqual({ cursors: false, messages: [] })
    // An end of its own, not a follow that ran out.
    vi.setSystemTime(Date.now() + FOLLOW_FOR_MS)
    await flush(5_000)
    expect(title()).toBe(words)
    expect(screen.queryByRole('button', { name: t('broker.queue.followAgain') })).toBeNull()
  })

  it('the picture lets a message go once it is no longer followed: its time is up, or its ticket is cut from the list', async () => {
    vi.useFakeTimers()
    const forget = vi.spyOn(QueueScene.prototype, 'forget')
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) =>
      ready(ask.cursors ? proving([proof('fixture-audit', 'waiting', 5), proof('fixture-worker', 'read')]) : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    const send = (): void => {
      rerender(view({ ...idle, busy: 'sending' }))
      rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    }
    send()
    await flush()
    expect(forget).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + FOLLOW_FOR_MS)
    await flush(3_000)
    expect(forget.mock.calls).toEqual([['1']])
    // Thirteen more: #2, still followed, is cut from the list of twelve.
    for (let k = 0; k < 13; k++) send()
    await flush()
    expect(tickets()).toHaveLength(12)
    expect(forget.mock.calls.map(([id]) => id)).toContain('2')
    // One every subscription read is the picture's to say, and is never forgotten unsaid.
    expect(forget.mock.calls.map(([id]) => id).filter((id) => !['1', '2'].includes(id))).toEqual([])
  })

  it('a partition missing from one read keeps its lane: the picture is not redrawn, and your message there is not called undrawn', async () => {
    vi.useFakeTimers()
    const configure = vi.spyOn(QueueScene.prototype, 'configure')
    // Pulsar leaves P1 out of one read: fewer partitions than declared.
    let missing = false
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async () => ready(missing ? { ...SNAPSHOT, metricsAreLowerBounds: true, partitions: [SNAPSHOT.partitions[0]!] } : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { container, rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    const builds = configure.mock.calls.length
    const lane = () => container.querySelectorAll('.lane')[1]!
    expect(lane().querySelectorAll('.c.mine')).toHaveLength(1)
    missing = true
    await flush(3_000)
    expect(configure.mock.calls.length).toBe(builds)
    expect(container.querySelectorAll('.lane')).toHaveLength(2)
    expect(lane().classList.contains('quiet')).toBe(true)
    // Its label says it did not answer; P0, which did, says nothing of the kind.
    expect([...container.querySelectorAll('.lane')].map((one) => one.classList.contains('unanswered'))).toEqual([false, true])
    expect(lane().querySelectorAll('.c.mine')).toHaveLength(1)
    expect(container.querySelector('.bq-away')!.textContent).toBe('')
    expect(screen.getByText(t('broker.queue.heroAtLeast'))).toBeTruthy()
    expect(container.querySelector('.bq-lanesnote')).toBeNull()
    // It answers again: the same picture, its heads where the broker says.
    missing = false
    await flush(3_000)
    expect(configure.mock.calls.length).toBe(builds)
    expect(lane().classList.contains('quiet')).toBe(false)
    expect(lane().classList.contains('unanswered')).toBe(false)
  })

  it('says one number for how many are before it: the ticket\'s, in the picture too', async () => {
    vi.useFakeTimers()
    const prove = vi.spyOn(QueueScene.prototype, 'prove')
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) =>
      ready(ask.messages.length > 0 ? proving([proof('fixture-audit', 'waiting', 1234), proof('fixture-worker', 'waiting', 5)]) : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    expect(title()).toBe(t('broker.queue.tk.ahead', { sub: 'fixture-worker', n: '5' }))
    expect(prove.mock.calls.at(-1)![4]).toBe(5)
  })

  it('the picture\'s number is the nearest drawn head\'s: with five subscriptions the fastest is not drawn', async () => {
    vi.useFakeTimers()
    const prove = vi.spyOn(QueueScene.prototype, 'prove')
    // Four drawn (the most behind); export, the fastest, is not, and is the ticket's nearest.
    const five = withSubs([sub('audit', 40), sub('billing', 30), sub('crm', 20), sub('dw', 10), sub('export', 5)])
    const ahead = { audit: 39, billing: 29, crm: 19, dw: 9, export: 4 }
    const proven = proving(Object.entries(ahead).map(([name, n]) => proof(name, 'waiting', n)), five)
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => ready(ask.messages.length > 0 ? proven : five))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    // The ticket names whose number it says; the flag, which names nobody, says the head it stands nearest to.
    expect(title()).toBe(t('broker.queue.tk.ahead', { sub: 'export', n: '4' }))
    expect(prove.mock.calls.at(-1)![4]).toBe(9)
  })

  it('a read that cannot judge a subscription takes back nothing proved of it', async () => {
    vi.useFakeTimers()
    let missing = false
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) =>
      ready(ask.cursors ? proving(missing ? [proof('fixture-audit', 'unknown'), proof('fixture-worker', 'unknown')] : [proof('fixture-audit', 'waiting', 5), proof('fixture-worker', 'read')]) : SNAPSHOT))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    const words = t('broker.queue.tk.someRead', { read: 'fixture-worker', rest: 'fixture-audit' })
    expect(title()).toBe(words)
    // Its partition missed a read: every subscription unknown this time. The read proved stays.
    missing = true
    await flush(3_000)
    expect(title()).toBe(words)
    const worker = [...tickets()[0]!.querySelectorAll('.bq-steps li')].find((li) => li.textContent!.startsWith(t('broker.queue.step.read', { sub: 'fixture-worker' })))!
    expect(worker.className).toBe('ok')
  })

  it('a send to a topic with no subscription says nobody will read it, and is not followed', async () => {
    vi.useFakeTimers()
    const nobody = withSubs([])
    const read = vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => ready(ask.messages.length > 0 ? proving([], nobody) : nobody))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await flush()
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    expect(title()).toBe(t('broker.queue.tk.nobody'))
    await flush(5_000)
    expect(asked(read.mock.calls.at(-1)!)).toEqual({ cursors: false, messages: [] })
    // Nothing is read or not read: the legend says only which block is yours.
    expect(screen.getByTestId('broker-queue-legend').textContent).toBe(t('broker.queue.legend.yours'))
  })

  it('says every subscription read it only when all did, the ones not drawn too', async () => {
    // Five subscriptions, four drawn: export is behind the least, and only has the message, not confirmed yet.
    const five = withSubs([sub('audit', 40), sub('billing', 30), sub('crm', 20), sub('dw', 10), sub('export', 1)])
    const states = { audit: 'read', billing: 'read', crm: 'read', dw: 'read', export: 'delivered' } as const
    const proven = proving(Object.entries(states).map(([name, state]) => proof(name, state)), five)
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => ready(ask.cursors ? proven : five))
    const idle = startSendFlow('k0')
    const { rerender } = render(view(idle))
    await waitFor(() => expect(hero()).toBe('80'))
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await waitFor(() => expect(title()).toContain('export'))
    expect(title()).not.toBe(t('broker.queue.tk.allRead'))
  })

  it('draws the partition a followed send went into, and places it where the broker says it stands', async () => {
    vi.useFakeTimers()
    const configure = vi.spyOn(QueueScene.prototype, 'configure')
    const prove = vi.spyOn(QueueScene.prototype, 'prove')
    // Five partitions, 柜台 draws four: P1 has the least unread, so it is drawn only once a followed send is in it.
    localStorage.setItem('penguin.broker.view', 'counter')
    const five = (cursors: boolean): QueueSnapshot => ({
      ...SNAPSHOT, partitionCount: 5,
      partitions: [0, 1, 2, 3, 4].map((index) => ({ ...SNAPSHOT.partitions[0]!, index, name: `${TOPIC}-partition-${index}`, lastConfirmedEntry: { ledgerId: 42, entryId: 19 }, subscriptions: [sub('fixture-audit', index === 1 ? 0 : 20), sub('fixture-worker', 2)] })),
      ...(cursors ? { cursors: 'read', progress: [{ messageId: '42:7', partition: 1, position: { ledgerId: 42, entryId: 7 }, subscriptions: [proof('fixture-audit', 'waiting', 5), proof('fixture-worker', 'read')] }] } : {}),
    })
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async (_call, _input, ask) => ready(five(ask.cursors)))
    const idle = startSendFlow('k0')
    const { container, rerender } = render(view(idle))
    await flush()
    expect(configure.mock.calls.at(-1)![0]).toEqual([0, 2, 3, 4])
    rerender(view({ ...idle, busy: 'sending' }))
    rerender(view({ ...idle, busy: null, answer: answer({ receipt: RECEIPT }) }))
    await flush()
    expect(configure.mock.calls.at(-1)![0]).toEqual([0, 1, 2, 3])
    // 12 entries behind P1's last (42:19 − 42:7): the picture puts it there, never at a guessed place; 5 before it for
    // audit, as its ticket says.
    expect(prove).toHaveBeenLastCalledWith('1', ['waiting', 'read'], false, 12, 5)
    const lane = container.querySelectorAll('.lane')[1]!
    expect(lane.querySelectorAll('.c.mine')).toHaveLength(1)
  })
})

describe('what a ticket may say', () => {
  const ticket = (over: Partial<Ticket>): Ticket => ({
    n: 1, phase: 'acked', key: 'k', startedAt: 0, followFrom: 0, checkedAt: null, ms: 9, position: '1:2', partition: 0, reason: null, proofs: null,
    cursorsFailed: false, again: false, fromLedger: false, ...over,
  })
  it('never says read without a cursor’s proof', () => {
    expect(ticketTitle(ticket({}), 1)).toBe(t('broker.queue.tk.queued'))
    expect(ticketTitle(ticket({ cursorsFailed: true }), 1)).toBe(t('broker.queue.tk.noCursors'))
    // Its partition answered with no subscription: nothing will read it, said as that.
    expect(ticketTitle(ticket({ proofs: [] }), 1)).toBe(t('broker.queue.tk.nobody'))
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'waiting', 9), proof('worker', 'waiting', 2)] }), 1)).toBe(t('broker.queue.tk.ahead', { sub: 'worker', n: '2' }))
  })
  it('says delivered, read by some, and read by all only as the cursors proved', () => {
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'waiting'), proof('worker', 'delivered')] }), 1)).toBe(t('broker.queue.tk.delivered', { sub: 'worker' }))
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'waiting'), proof('worker', 'read')] }), 1)).toBe(t('broker.queue.tk.someRead', { read: 'worker', rest: 'audit' }))
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'read'), proof('worker', 'read')] }), 1)).toBe(t('broker.queue.tk.allRead'))
    // Names are listed the language's way, never glued with one language's mark.
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'read'), proof('billing', 'read'), proof('worker', 'waiting')] }), 1)).toBe(t('broker.queue.tk.someRead', { read: 'audit and billing', rest: 'worker' }))
  })
  it('a cursor past it with no acknowledgement seen is never read: said for itself, beside the ones read', () => {
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'passed')] }), 1)).toBe(t('broker.queue.tk.passed', { sub: 'audit' }))
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'passed'), proof('worker', 'read')] }), 1)).toBe(t('broker.queue.tk.readPassed', { read: 'worker', sub: 'audit' }))
    // One still waiting speaks for where it is; the one past it is not waited for, and is named after it.
    const also = t('broker.queue.tk.alsoPassed', { sub: 'audit' })
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'passed'), proof('worker', 'waiting', 3)] }), 1)).toBe(t('broker.queue.tk.ahead', { sub: 'worker', n: '3' }) + also)
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'passed'), proof('billing', 'read'), proof('worker', 'waiting')] }), 1)).toBe(t('broker.queue.tk.someRead', { read: 'billing', rest: 'worker' }) + also)
    // Past it everywhere ends following: never "no longer followed".
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'passed')] }), FOLLOW_FOR_MS * 2)).toBe(t('broker.queue.tk.passed', { sub: 'audit' }))
  })
  it('once following ended, keeps its last words and says from when', () => {
    const waiting = ticket({ checkedAt: 60_000, proofs: [proof('audit', 'waiting', 4), proof('worker', 'read')] })
    const words = t('broker.queue.tk.someRead', { read: 'worker', rest: 'audit' })
    expect(ticketTitle(waiting, FOLLOW_FOR_MS - 1)).toBe(words)
    const time = formatDate(new Date(60_000), { hour: '2-digit', minute: '2-digit' })
    expect(ticketTitle(waiting, FOLLOW_FOR_MS)).toBe(t('broker.queue.tk.stopped', { minutes: 10, time, words }))
    // Read by all is not a follow that ended.
    expect(ticketTitle(ticket({ proofs: [proof('audit', 'read')] }), FOLLOW_FOR_MS * 2)).toBe(t('broker.queue.tk.allRead'))
  })
})

describe('tickets from the send history', () => {
  it('a lost answer the history accepted becomes queued; a recent send from elsewhere gets a ticket; an old one does not', () => {
    const now = 100_000
    const lost: Ticket = {
      n: 1, phase: 'unsure', key: 'k1', startedAt: 900, followFrom: 0, checkedAt: null, ms: 40, position: null, partition: null, reason: 'connection reset',
      proofs: null, cursorsFailed: false, again: false, fromLedger: false,
    }
    const rows = [
      ledgerRow({ id: 'k1' }),
      ledgerRow({ id: 'r2', created_at_ms: 2_000, updated_at_ms: 2_040, receipt: { ledger_id: '42', entry_id: '10', partition: 1 } }),
      ledgerRow({ id: 'old', created_at_ms: now - FOLLOW_FOR_MS - 1 }),
      ledgerRow({ id: 'unknown', state: 'UNKNOWN', receipt: null, created_at_ms: 3_000 }),
    ]
    // A second press under the same key whose answer was lost too: one message, so one ticket (the first) takes it.
    const again: Ticket = { ...lost, n: 3, startedAt: 950 }
    const { tickets: merged, counter } = withLedger([again, lost], 3, rows, now)
    expect(counter).toBe(4)
    expect(merged.map((one) => [one.n, one.key, one.phase, one.position, one.partition, one.fromLedger, one.reason])).toEqual([
      [4, 'r2', 'acked', '42:10', 1, true, null],
      [1, 'k1', 'acked', '42:9', 0, false, null],
    ])
  })

  it('the press that went takes the message, never one Penguin refused under the same key', () => {
    const now = 100_000
    const press = (n: number, phase: Ticket['phase'], over: Partial<Ticket> = {}): Ticket => ({
      n, phase, key: 'k', startedAt: 900 + n, followFrom: 0, checkedAt: null, ms: null, position: null, partition: null, reason: null,
      proofs: null, cursorsFailed: false, again: false, fromLedger: false, ...over,
    })
    const merged = (tickets: Ticket[], counter: number) =>
      withLedger(tickets, counter, [ledgerRow({ id: 'k', created_at_ms: 90_000 })], now).tickets.map((one) => [one.n, one.phase, one.position, one.fromLedger])
    // #1 stopped by Penguin (the topic not checked: the key is kept); #2 under that key lost its answer, and so did #3. The
    // history says the key's message went: #2 is it, #1 still sent nothing, and #3 was the same message.
    const refused = press(1, 'refused', { here: true, reason: 'not checked' })
    expect(merged([press(3, 'unsure'), press(2, 'unsure'), refused], 3)).toEqual([[2, 'acked', '42:9', false], [1, 'refused', null, false]])
    // Only the refusal under the key: the message went from elsewhere (the other view), so it gets a ticket of its own.
    expect(merged([refused], 1)).toEqual([[2, 'acked', '42:9', true], [1, 'refused', null, false]])
    // One already queued under the key holds it: a lost press under the same key was that message, and none is added.
    expect(merged([press(2, 'acked', { position: '42:9' }), press(1, 'unsure')], 2)).toEqual([[2, 'acked', '42:9', false]])
    // A press still sending under the key is settled by its own answer.
    expect(merged([press(1, 'sending')], 1)).toEqual([[1, 'sending', null, false]])
  })
})

describe('what answered means on the page', () => {
  it('a partition that answered with none of the drawn subscriptions on it is plain, and not called unanswered', async () => {
    vi.useFakeTimers()
    const update = vi.spyOn(QueueScene.prototype, 'update')
    // P1 answers, with none of the subscriptions on it.
    vi.spyOn(brokerApi, 'queueSnapshot').mockImplementation(async () => ready({ ...SNAPSHOT, partitions: [SNAPSHOT.partitions[0]!, { ...SNAPSHOT.partitions[1]!, subscriptions: [] }] }))
    const { container } = render(view(startSendFlow('k0')))
    await flush()
    expect(update.mock.calls.at(-1)![0][1]).toMatchObject({ part: 1, backlogs: [null, null], answered: true })
    const lanes = [...container.querySelectorAll('.lane')]
    expect(lanes.map((one) => one.classList.contains('quiet'))).toEqual([false, true])
    expect(lanes.map((one) => one.classList.contains('unanswered'))).toEqual([false, false])
  })
})
