import { describe, expect, it } from 'vitest'

import { allRead, arrivals, behindEverywhere, drawnLanes, drawnStates, drawnSubs, heroOf, keptProofs, proofsFor, rateIn, rateInOver, subHealth, subTotals } from './queueModel'
import type { MessageProgress, QueuePartition, QueueSnapshot, QueueSubscription, SubscriptionProgress } from './queueTypes'

const sub = (name: string, msgBacklog: number | null, consumers: number | null = 1): QueueSubscription => ({ name, subType: 'Shared', msgBacklog, msgRateOut: 1, consumers })
const part = (index: number, counter: string | null, subs: QueuePartition['subscriptions']): QueuePartition =>
  ({ index, name: `persistent://t/n/x-partition-${index}`, msgRateIn: 2, msgRateOut: 1, msgInCounter: counter, subscriptions: subs, cursors: null, lastConfirmedEntry: null })
const snap = (partitions: QueuePartition[]): QueueSnapshot =>
  ({ fullName: 'persistent://t/n/x', partitioned: true, partitionCount: partitions.length, metricsAreLowerBounds: false, partitions, cursors: 'notRequested', cursorError: null, progress: [], observedAt: '', statsElapsedMs: 1 })

describe('the queue view’s arithmetic', () => {
  it('adds a subscription up over partitions, and never draws unknown as zero', () => {
    const totals = subTotals(snap([part(0, '1', [sub('a', 2, 2), sub('b', 5)]), part(1, '1', [sub('a', 3, 2), sub('b', null)])]))
    expect(totals.map((t) => [t.name, t.backlog, t.consumers])).toEqual([['a', 5, 2], ['b', null, 1]])
    expect(heroOf(totals)).toBeNull()
    expect(heroOf(subTotals(snap([part(0, '1', [sub('a', 2), sub('b', 9)])])))).toBe(9)
    expect(heroOf([])).toBe(0)
  })

  it('counts arrivals exactly from the broker’s counter, past 2^53 too, and a counter that went back says nothing', () => {
    expect(arrivals('9007199254740990', '9007199254740993')).toBe(3)
    expect(arrivals('10', '7')).toBeNull()
    expect(arrivals(null, '7')).toBeNull()
    expect(arrivals('x', '7')).toBeNull()
  })

  it('takes the rate in from the counters between two reads, else the broker’s own', () => {
    // The broker's own average sums to 4/s here; the counters say 50 in 5 s, 10/s: only the counters give 10.
    const before = snap([part(0, '100', []), part(1, '50', [])])
    const after = snap([part(0, '130', []), part(1, '70', [])])
    expect(rateIn(before, after, 5000)).toBe(10)
    expect(rateIn(null, after, 0)).toBe(4)
    expect(rateIn(before, snap([part(0, '90', []), part(1, '70', [])]), 5000)).toBe(4)
    expect(rateIn(before, snap([part(0, null, []), part(1, '70', [])]), 5000)).toBe(4)
  })

  it('never makes a rate from a window of a fraction of a second', () => {
    const at = (counter: string) => snap([part(0, counter, []), part(1, '50', [])])
    // One message in 50 ms would read 20/s; 400 ms with none, 0/s.
    expect(rateIn(at('100'), at('101'), 50)).toBe(4)
    expect(rateIn(at('100'), at('100'), 400)).toBe(4)
    // A read 400 ms after the last counts from the one before it, 5.4 s back: 16 in 5.4 s.
    const recent = [{ snapshot: at('100'), at: 0 }, { snapshot: at('115'), at: 5000 }, { snapshot: at('116'), at: 5400 }]
    expect(rateInOver(recent)).toBeCloseTo(16 / 5.4)
    expect(rateInOver(recent.slice(0, 1))).toBe(4)
    expect(rateInOver([])).toBeNull()
  })

  it('draws the subscriptions furthest behind, in name order so a colour stays with its subscription', () => {
    const totals = subTotals(snap([part(0, '1', [sub('e', 1), sub('d', 50), sub('c', 9), sub('b', 30), sub('a', 2)])]))
    expect(drawnSubs(totals, 4)).toEqual(['a', 'b', 'c', 'd'])
    expect(drawnSubs(totals, 9)).toEqual(['a', 'b', 'c', 'd', 'e'])
  })

  it('names the one the half-height blocks wait for only when it is behind on every drawn lane', () => {
    // A is behind on P0 and level on P2; B behind on P1: the legend can name nobody.
    const lanes = [part(0, '1', [sub('A', 100), sub('B', 5)]), part(1, '1', [sub('A', 0), sub('B', 40)]), part(2, '1', [sub('A', 3), sub('B', 3)])]
    expect(behindEverywhere(lanes, [0, 1, 2], ['A', 'B'])).toBeNull()
    // Drawn without P1, A is behind wherever they differ; a head with no backlog given counts as behind.
    expect(behindEverywhere(lanes, [0, 2], ['A', 'B'])).toBe('A')
    expect(behindEverywhere([part(0, '1', [sub('A', 1), sub('B', null)])], [0], ['A', 'B'])).toBe('B')
    expect(behindEverywhere(lanes, [2], ['A', 'B'])).toBeNull()
    expect(behindEverywhere(lanes, [0], ['A', 'B', 'C'])).toBeNull()
  })

  it('draws the busiest partitions when there are more than fit, in partition order', () => {
    const parts = [0, 1, 2, 3, 4].map((i) => part(i, '1', [sub('a', i === 3 ? 90 : i)]))
    expect(drawnLanes(parts, 2)).toEqual([3, 4])
    expect(drawnLanes(parts, 9)).toEqual([0, 1, 2, 3, 4])
  })

  it('keeps what it draws while backlogs wobble, gives way to a clearly bigger one, and draws your followed partitions', () => {
    const lanes = (backlogs: number[]) => backlogs.map((b, i) => part(i, '1', [sub('a', b)]))
    // Eight healthy partitions wobbling between 0 and 2: four drawn, the same four read after read.
    const first = drawnLanes(lanes([0, 2, 1, 0, 2, 0, 1, 2]), 4)
    let drawn = first
    for (const backlogs of [[1, 0, 2, 2, 0, 1, 0, 1], [2, 1, 0, 1, 1, 2, 2, 0], [0, 0, 2, 2, 0, 2, 2, 0]]) drawn = drawnLanes(lanes(backlogs), 4, [], drawn)
    expect(drawn).toEqual(first)
    // One clearly bigger takes a place; your followed message's partition is drawn whatever its backlog.
    const grown = lanes([0, 0, 0, 40, 0, 0, 0, 0])
    expect(drawnLanes(grown, 4, [], first)).toContain(3)
    expect(drawnLanes(grown, 4, [5], first)).toEqual(expect.arrayContaining([3, 5]))
    // A drawn partition this read left out (Pulsar did not answer for it) keeps its lane, with all fitting or not.
    const without = (gone: number, from: ReturnType<typeof lanes>) => from.filter((p) => p.index !== gone)
    expect(drawnLanes(without(1, lanes([3, 3, 3])), 8, [], [0, 1, 2])).toEqual([0, 1, 2])
    expect(drawnLanes(without(first[0]!, grown), 4, [5], first)).toContain(first[0])
    // Never drawn before: nothing is known of it, so nothing is drawn for it.
    expect(drawnLanes(without(1, lanes([3, 3, 3])), 8)).toEqual([0, 2])
    // Subscriptions alike.
    const subs = (backlogs: number[]) => subTotals(snap([part(0, '1', backlogs.map((b, i) => sub('s' + i, b)))]))
    const four = drawnSubs(subs([5, 6, 5, 6, 5]), 4)
    expect(drawnSubs(subs([6, 5, 6, 5, 6]), 4, four)).toEqual(four)
    expect(drawnSubs(subs([0, 0, 0, 0, 60]), 4, four)).toContain('s4')
  })
})

describe('how a subscription is doing', () => {
  // One read per entry: the subscription's backlog, its consumers' newest acknowledgement (undefined: not carried) and
  // the topic's counter (null: not given); the reads are 5 s apart, unless `at` says when each landed.
  const reads = (rows: ReadonlyArray<[backlog: number | null, acked: number | null | undefined, counter: number | null]>, consumers: number | null = 1, at: readonly number[] = []) =>
    rows.map(([backlog, acked, counter], i) => ({
      snapshot: snap([part(0, counter === null ? null : String(counter), [{ ...sub('s', backlog, consumers), msgRateOut: 0, lastAckedAt: acked }])]),
      at: at[i] ?? i * 5000,
    }))

  it('says nobody is attached only when the broker says none', () => {
    expect(subHealth('s', reads([[5, 0, 1]], 0))).toBe('noConsumer')
    expect(subHealth('s', reads([[5, 0, 1], [5, 0, 1], [5, 0, 1]], null))).not.toBe('noConsumer')
  })

  it('is not stuck while it acknowledges, though it is handed nothing (a full receive queue)', () => {
    // audit-sink on the demo: msgRateOut 0 on every read, 2 acknowledgements a second, 3 arrivals a second.
    const auditSink = reads([[5935, 1000, 100], [5940, 6000, 115], [5946, 11000, 130], [5951, 16000, 145]])
    expect(subHealth('s', auditSink)).toBe('behind')
  })

  it('is stuck only when its backlog grows and nothing was acknowledged; unknown is never taken for nothing', () => {
    expect(subHealth('s', reads([[10, 7, 10], [20, 7, 20], [30, 7, 30], [40, 7, 40]]))).toBe('stuck')
    expect(subHealth('s', reads([[10, 0, 10], [20, 0, 20], [30, 0, 30], [40, 0, 40]]))).toBe('stuck')
    expect(subHealth('s', reads([[10, undefined, 10], [20, undefined, 20], [30, undefined, 30], [40, undefined, 40]]))).toBe('behind')
    expect(subHealth('s', reads([[10, 7, 10], [20, null, 20], [30, 7, 30], [40, 7, 40]]))).toBe('behind')
  })

  it('does not call a steady number in flight falling behind', () => {
    // refund-worker on the demo: 137/138 in flight, acknowledging all the time.
    expect(subHealth('s', reads([[137, 1, 100], [138, 2, 115], [138, 3, 130], [138, 4, 145], [138, 5, 160]]))).toBe('ok')
    expect(subHealth('s', reads([[136, 1, 100], [137, 2, 115], [138, 3, 130]]))).toBe('ok')
    // A jump past the noise, or a rise at every step, is falling behind.
    expect(subHealth('s', reads([[100, 1, 100], [100, 2, 115], [100, 3, 130], [150, 4, 195]]))).toBe('behind')
    expect(subHealth('s', reads([[5000, 1, 100], [5001, 2, 115], [5002, 3, 130], [5003, 4, 145]]))).toBe('behind')
  })

  it('is behind on a slow rise though a read lands right after another, as when following starts', () => {
    // audit-sink on the demo: 4,4xx behind, acknowledging, rising 6-7 a read (1% is 44). A send makes a read at once,
    // 140 ms after the last and with its backlog; the reads after it come every 3 s.
    const rows: Array<[number, number, number]> = [[4419, 1000, 100], [4426, 6000, 115], [4426, 6000, 115], [4433, 9000, 124], [4439, 12000, 133]]
    expect(subHealth('s', reads(rows, 1, [0, 5000, 5140, 8140, 11140]))).toBe('behind')
    // Of two such reads the later counts: the current read is always judged.
    expect(subHealth('s', reads([[4000, 7, 100], [4000, 7, 100], [4000, 7, 100], [0, 8, 100]], 1, [0, 5000, 10000, 10140]))).toBe('ok')
  })

  it('says nothing about keeping up before 3 reads, unless nothing is left', () => {
    expect(subHealth('s', [])).toBe('unsure')
    expect(subHealth('s', reads([[5000, 0, 100]]))).toBe('unsure')
    expect(subHealth('s', reads([[5000, 0, 100], [5000, 0, 100]]))).toBe('unsure')
    // A read right after another is not one more.
    expect(subHealth('s', reads([[5000, 0, 100], [5000, 0, 100], [5000, 0, 100]], 1, [0, 5000, 5140]))).toBe('unsure')
    expect(subHealth('s', reads([[0, 0, 100]]))).toBe('ok')
  })

  it('does not say it keeps up when it reads nothing and nothing comes in', () => {
    // A consumer attached that acknowledges nothing, producers quiet: the backlog stays put.
    expect(subHealth('s', reads([[4000, undefined, 4000], [4000, undefined, 4000], [4000, undefined, 4000]]))).toBe('notReading')
    expect(subHealth('s', reads([[40, 0, 40], [40, 0, 40], [41, 0, 41]]))).toBe('notReading')
    expect(subHealth('s', reads([[4000, undefined, 4000], [4000, undefined, 4000], [4000, undefined, 4000]], null))).toBe('notReading')
    // Keeping pace (as many acknowledged as arrived), catching up, or nothing left: it keeps up.
    expect(subHealth('s', reads([[4000, 1, 4000], [4000, 2, 4010], [4000, 3, 4020]]))).toBe('ok')
    expect(subHealth('s', reads([[40, 1, 40], [30, 2, 40], [20, 3, 40]]))).toBe('ok')
    expect(subHealth('s', reads([[0, 0, 40], [0, 0, 40], [0, 0, 40]]))).toBe('ok')
    // Keeping pace by the counter alone: messages came, the backlog did not rise.
    expect(subHealth('s', reads([[4000, undefined, 4000], [4000, undefined, 4010], [4000, undefined, 4020]]))).toBe('ok')
    // A backlog going down while nothing is acknowledged (messages expiring) is moving, not "not reading".
    expect(subHealth('s', reads([[4000, 7, 100], [3900, 7, 100], [3800, 7, 100]]))).toBe('ok')
  })

  it('claims nothing when neither the counter nor the acknowledgements say', () => {
    // Over 3 reads and more: an unknown counter is not "nothing came", an unknown acknowledgement not "none made".
    expect(subHealth('s', reads([[4000, undefined, null], [4000, undefined, null], [4000, undefined, null]]))).toBe('unsure')
    expect(subHealth('s', reads([[4000, null, null], [4000, null, null], [4000, null, null], [4000, null, null]]))).toBe('unsure')
    // One message a read and one more behind a read: it may be reading none of them.
    expect(subHealth('s', reads([[4000, undefined, 4000], [4001, undefined, 4001], [4002, undefined, 4002]]))).toBe('unsure')
  })

  it('judges the reads since the last one that did not give the backlog', () => {
    // Over all five it would be stuck; since the read without its backlog there are two.
    expect(subHealth('s', reads([[10, 7, 10], [20, 7, 20], [null, 7, 25], [30, 7, 30], [40, 7, 40]]))).toBe('unsure')
    expect(subHealth('s', reads([[10, 7, 10], [20, 7, 20], [null, 7, 25], [30, 7, 30], [40, 7, 40], [50, 7, 50], [60, 7, 60]]))).toBe('stuck')
  })
})

describe('what a sent message’s proofs may say', () => {
  const progress = (states: Record<string, 'read' | 'delivered' | 'waiting' | 'unknown'>): MessageProgress => ({
    messageId: '538:4040', partition: 1, position: { ledgerId: 538, entryId: 4040 },
    subscriptions: Object.entries(states).map(([subscription, state]) => ({ subscription, state, proven: state === 'read' || state === 'delivered', aheadEstimate: null })),
  })

  it('fills unknown where the cursors said nothing about a drawn subscription', () => {
    const proofs = proofsFor(progress({ a: 'read' }), ['a', 'b'])
    expect(proofs?.map((p) => [p.subscription, p.state])).toEqual([['a', 'read'], ['b', 'unknown']])
    expect(allRead(proofs)).toBe(false)
    expect(allRead(null)).toBe(false)
    expect(proofsFor(undefined, ['a'])).toBeNull()
  })

  it('says every subscription read it only when every one did, drawn or not', () => {
    // Five subscriptions, four drawn: e is not drawn (the smallest backlog, or none known) and has not read it.
    const drawn = ['a', 'b', 'c', 'd']
    for (const e of ['delivered', 'waiting', 'unknown'] as const) {
      const proofs = proofsFor(progress({ a: 'read', b: 'read', c: 'read', d: 'read', e }), drawn)
      expect(allRead(proofs)).toBe(false)
      expect(proofs?.find((p) => p.subscription === 'e')?.state).toBe(e)
    }
    expect(allRead(proofsFor(progress({ a: 'read', b: 'read', c: 'read', d: 'read', e: 'read' }), drawn))).toBe(true)
  })

  it('a read that cannot judge a subscription takes back nothing proved of it; only its cursor behind it again does', () => {
    const one = (subscription: string, state: SubscriptionProgress['state']): SubscriptionProgress => ({ subscription, state, proven: state === 'read' || state === 'delivered', aheadEstimate: null })
    const before = [one('a', 'read'), one('b', 'waiting'), one('c', 'passed'), one('d', 'read')]
    // Its partition missed this read: every subscription unknown, d not named at all.
    const missed = keptProofs(before, [one('a', 'unknown'), one('b', 'unknown'), one('c', 'unknown')])
    expect(missed.map((p) => [p.subscription, p.state])).toEqual([['a', 'read'], ['b', 'unknown'], ['c', 'passed'], ['d', 'read']])
    expect(allRead(missed)).toBe(false)
    // A cursor reset behind it: waiting again. A read never turns into "passed" (a window Rust no longer keeps).
    const reset = keptProofs(before, [one('a', 'waiting'), one('b', 'read'), one('c', 'read'), one('d', 'passed')])
    expect(reset.map((p) => p.state)).toEqual(['waiting', 'read', 'read', 'read'])
    expect(keptProofs(null, [one('a', 'unknown')]).map((p) => p.state)).toEqual(['unknown'])
  })

  it('gives the picture each drawn subscription’s state by name, whatever order the proofs came in', () => {
    const proofs = proofsFor(progress({ e: 'read', a: 'waiting', c: 'delivered' }), ['a', 'b', 'c'])!
    expect(drawnStates(proofs, ['a', 'b', 'c'])).toEqual(['waiting', 'unknown', 'delivered'])
  })
})
