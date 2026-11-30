// The queue view's arithmetic, kept pure: what each partition and subscription adds up to, how many arrived between two
// reads (the broker's own counter, exact), which lanes and subscriptions are drawn, and what a ticket may say.
import { languageTag } from '../../lib/i18n'
import type { MessageProgress, ProgressState, QueuePartition, QueueSnapshot, SubscriptionProgress } from './queueTypes'

/** Names in a sentence, the way the page's language lists them. */
export const listOf = (names: readonly string[]): string => new Intl.ListFormat(languageTag(), { type: 'conjunction' }).format(names)

export interface SubTotal {
  name: string
  /** Summed over partitions; null when any partition did not report it (unknown is never drawn as zero). */
  backlog: number | null
  consumers: number | null
  type: string | null
  /** The newest acknowledgement any of its consumers made on any partition (epoch ms, 0 = none ever did); null when any
   *  partition did not say. */
  lastAckedAt: number | null
}

/** One read as the queue view keeps it: what the broker answered and when it landed (performance.now()). */
export interface TimedRead { snapshot: QueueSnapshot; at: number }

const sum = (values: ReadonlyArray<number | null>): number | null =>
  values.some((one) => one === null) ? null : values.reduce<number>((total, one) => total + (one ?? 0), 0)

function totalOf(snapshot: QueueSnapshot, name: string): SubTotal | null {
  const rows = snapshot.partitions.map((p) => p.subscriptions.find((s) => s.name === name)).filter((s) => s !== undefined)
  if (rows.length === 0) return null
  return {
    name,
    backlog: sum(rows.map((s) => s.msgBacklog)),
    // A consumer of a partitioned topic attaches to every partition: the most on one partition, not their sum.
    consumers: rows.some((s) => s.consumers === null) ? null : Math.max(0, ...rows.map((s) => s.consumers ?? 0)),
    type: rows.find((s) => s.subType !== null)?.subType ?? null,
    lastAckedAt: rows.some((s) => s.lastAckedAt == null) ? null : Math.max(...rows.map((s) => s.lastAckedAt ?? 0)),
  }
}

/** Every subscription of the topic, its numbers added over the partitions it appears in. */
export function subTotals(snapshot: QueueSnapshot): SubTotal[] {
  const names = [...new Set(snapshot.partitions.flatMap((p) => p.subscriptions.map((s) => s.name)))].sort()
  return names.flatMap((name) => totalOf(snapshot, name) ?? [])
}

/** A backlog that was drawn before keeps its place unless another is clearly bigger (by more than max(10, half of it)):
 *  backlogs that wobble never redraw the picture. */
const sticky = (backlog: number, drawnBefore: boolean): number => backlog + (drawnBefore ? Math.max(10, backlog / 2) : 0)

/** The subscriptions drawn as reading heads: all of them up to `max`, else the `max` furthest behind (those drawn
 *  `before` kept, see sticky); by name, so a colour stays with its subscription. */
export function drawnSubs(totals: readonly SubTotal[], max: number, before: readonly string[] = []): string[] {
  const behind = (one: SubTotal): number => sticky(one.backlog ?? -1, before.includes(one.name))
  const picked = totals.length <= max ? totals : [...totals].sort((a, b) => behind(b) - behind(a)).slice(0, max)
  return picked.map((one) => one.name).sort()
}

/** The partitions drawn as lanes: all up to `max`, else those of `keep` (your followed messages) first, then the most
 *  still unread (those drawn `before` kept, see sticky); in partition order. One drawn `before` that this read left out
 *  (Pulsar did not answer for it) stays drawn: the partition did not go, only its numbers are not known now. */
export function drawnLanes(partitions: readonly QueuePartition[], max: number, keep: readonly number[] = [], before: readonly number[] = []): number[] {
  const unanswered = before.filter((index) => !partitions.some((p) => p.index === index))
  if (partitions.length + unanswered.length <= max) return [...partitions.map((p) => p.index), ...unanswered].sort((a, b) => a - b)
  const most = (p: QueuePartition): number => sticky(Math.max(-1, ...p.subscriptions.map((s) => s.msgBacklog ?? -1)), before.includes(p.index))
  const busiest = [...partitions].sort((a, b) => most(b) - most(a)).map((p) => p.index)
  return [...new Set([...unanswered, ...keep.filter((index) => busiest.includes(index)), ...busiest])].slice(0, max).sort((a, b) => a - b)
}

export function laneBacklogs(partition: QueuePartition | undefined, subs: readonly string[]): Array<number | null> {
  return subs.map((name) => partition?.subscriptions.find((s) => s.name === name)?.msgBacklog ?? null)
}

/** Messages the broker counted in between two reads. Null when unknown or the counter went back (a broker restart). */
export function arrivals(before: string | null | undefined, after: string | null | undefined): number | null {
  if (before == null || after == null) return null
  try {
    const delta = BigInt(after) - BigInt(before)
    return delta < 0n ? null : Number(delta > 1_000_000_000n ? 1_000_000_000n : delta)
  } catch {
    return null
  }
}

/** Messages the whole topic got between two reads; null when any partition's counter is unknown or went back. */
const topicArrivals = (before: QueueSnapshot, next: QueueSnapshot): number | null =>
  sum(next.partitions.map((p) => arrivals(before.partitions.find((q) => q.index === p.index)?.msgInCounter, p.msgInCounter)))

/** A rate from the counters needs at least this long between its two reads: over a fraction of a second one message
 *  more or less swings it between 0 and 20 a second. */
export const RATE_MIN_MS = 2500

/** Messages a second coming in: the counter's difference over at least RATE_MIN_MS between two reads, else the
 *  broker's own averaged rate. */
export function rateIn(previous: QueueSnapshot | null, next: QueueSnapshot, elapsedMs: number): number | null {
  if (previous !== null && elapsedMs >= RATE_MIN_MS) {
    const total = topicArrivals(previous, next)
    if (total !== null) return (total * 1000) / elapsedMs
  }
  return sum(next.partitions.map((p) => p.msgRateIn))
}

/** The rate in over the recent reads (oldest first, the current one last), counted from the newest read at least
 *  RATE_MIN_MS older than the current one: a read that lands right after another never makes a rate of its own. */
export function rateInOver(recent: readonly TimedRead[]): number | null {
  const now = recent[recent.length - 1]
  if (now === undefined) return null
  let base: TimedRead | null = null
  for (const one of recent) if (now.at - one.at >= RATE_MIN_MS) base = one
  return rateIn(base?.snapshot ?? null, now.snapshot, base === null ? 0 : now.at - base.at)
}

export const rateOut = (next: QueueSnapshot): number | null => sum(next.partitions.map((p) => p.msgRateOut))

/** The big number: the furthest-behind subscription's unread total. */
export function heroOf(totals: readonly SubTotal[]): number | null {
  const known = totals.map((one) => one.backlog)
  if (known.length === 0) return 0
  return known.some((one) => one === null) ? null : Math.max(...(known as number[]))
}

export type SubHealth = 'ok' | 'behind' | 'stuck' | 'notReading' | 'noConsumer' | 'unsure'

/**
 * How a subscription is doing over the recent reads (oldest first, the current one last; each read once). A read less
 * than RATE_MIN_MS before the next counts once, as the later one: the read made at once when following starts shows the
 * backlog of the one just before, and its step of 0 would hide a slow rise.
 * - Growing: over at least 4 reads its backlog never fell and rose at every step or by more than max(2, 1%): a steady
 *   number in flight that wobbles by one is not falling behind.
 * - Idle, it acknowledged nothing in between: its consumers' newest acknowledgement stayed the same, or nothing arrived
 *   and the backlog stayed put (any acknowledgement would have lowered it). How fast it is handed messages (msgRateOut)
 *   says nothing about this: a consumer with a full receive queue is handed nothing for minutes while it acknowledges.
 * - Moving, it took something in between: its backlog fell, an acknowledgement newer than the read before, or messages
 *   came and its backlog did not rise.
 * - stuck = growing and idle; behind = growing; notReading = idle with a backlog that is not going down; ok = nothing
 *   left, or moving; unsure = something left and fewer than 3 reads, or neither signal says.
 * Unknown is never taken for zero: without one of the two signals it is never stuck, not reading, nor keeping up.
 * shortcut: delayed messages (deliverAt) count in the backlog, so a consumer waiting for them reads as notReading;
 * subtract msgDelayed once the snapshot carries it.
 */
export function subHealth(name: string, recent: readonly TimedRead[]): SubHealth {
  const spaced = recent.reduceRight<TimedRead[]>((kept, one) => (kept[0] === undefined || kept[0].at - one.at >= RATE_MIN_MS ? [one, ...kept] : kept), [])
  const run: Array<{ backlog: number; acked: number | null; arrived: number | null }> = []
  let before: QueueSnapshot | null = null
  let now: SubTotal | null = null
  for (const { snapshot } of spaced) {
    const arrived = before === null ? null : topicArrivals(before, snapshot)
    before = snapshot
    now = totalOf(snapshot, name)
    // A read without its backlog breaks the run: the window is the reads since.
    if (now === null || now.backlog === null) { run.length = 0; continue }
    run.push({ backlog: now.backlog, acked: now.lastAckedAt, arrived })
  }
  if (now !== null && now.consumers === 0 && (now.backlog ?? 0) > 0) return 'noConsumer'
  const first = run[0]
  const last = run[run.length - 1]
  if (first === undefined || last === undefined) return 'unsure'
  if (last.backlog === 0) return 'ok'
  if (run.length < 3) return 'unsure'
  const steps = run.slice(1).map((one, i) => one.backlog - run[i]!.backlog)
  const neverFell = steps.every((d) => d >= 0)
  const growing = run.length >= 4 && neverFell && (steps.every((d) => d > 0) || last.backlog - first.backlog > Math.max(2, first.backlog / 100))
  const idle = run.every((one) => one.acked !== null && one.acked === first.acked)
    || (run.slice(1).every((one) => one.arrived === 0) && steps.every((d) => d === 0))
  if (growing) return idle ? 'stuck' : 'behind'
  if (idle && neverFell) return 'notReading'
  const moving = run.slice(1).some((one, i) => {
    const was = run[i]!
    return one.backlog < was.backlog || (one.acked !== null && was.acked !== null && one.acked > was.acked) || (one.arrived !== null && one.arrived > 0 && one.backlog <= was.backlog)
  })
  return moving ? 'ok' : 'unsure'
}

/** A ticket's proofs: every subscription the cursors judged on the message's partition, plus unknown for a drawn one
 *  they said nothing about. "Every subscription read it" is decided over all of these, never over the few drawn; null
 *  while nothing proves anything (cursors not read). */
export function proofsFor(progress: MessageProgress | undefined, subs: readonly string[]): SubscriptionProgress[] | null {
  if (progress === undefined) return null
  const judged = new Set(progress.subscriptions.map((one) => one.subscription))
  const unknown = subs.filter((name) => !judged.has(name)).map((name): SubscriptionProgress => ({ subscription: name, state: 'unknown', proven: false, aheadEstimate: null }))
  return [...progress.subscriptions, ...unknown]
}

/** Each drawn subscription's proof state, by name: the picture's reading heads go by position. */
export const drawnStates = (proofs: readonly SubscriptionProgress[], subs: readonly string[]): ProgressState[] =>
  subs.map((name) => proofs.find((one) => one.subscription === name)?.state ?? 'unknown')

/** With two drawn, the one the half-height blocks wait for on every drawn lane: on each where their heads differ, the
 *  one further back (a head the broker gave no backlog for is not drawn, so counts as further back). Null when it is
 *  not the same one on every such lane, or no lane tells them apart. */
export function behindEverywhere(partitions: readonly QueuePartition[], lanes: readonly number[], drawn: readonly string[]): string | null {
  if (drawn.length !== 2) return null
  let behind: string | null = null
  for (const index of lanes) {
    const [a, b] = laneBacklogs(partitions.find((p) => p.index === index), drawn).map((one) => one ?? Infinity)
    if (a === b) continue
    const here = a! > b! ? drawn[0]! : drawn[1]!
    if (behind !== null && behind !== here) return null
    behind = here
  }
  return behind
}

/** What a later read says of one ticket's subscriptions, against what was proved before: one it could not judge this
 *  time (`unknown`: its partition or its cursor did not answer) takes back nothing, nor does `passed` take back a proven
 *  read; only the cursor found behind it again (waiting, delivered: a reset) does. One proved and not named now stays. */
export function keptProofs(before: readonly SubscriptionProgress[] | null, now: readonly SubscriptionProgress[]): SubscriptionProgress[] {
  const was = (name: string): SubscriptionProgress | undefined => before?.find((one) => one.subscription === name)
  const settledBefore = (one: SubscriptionProgress | undefined): boolean => one?.state === 'read' || one?.state === 'passed'
  const merged = now.map((one) => {
    const earlier = was(one.subscription)
    if (!settledBefore(earlier)) return one
    return one.state === 'unknown' || (earlier!.state === 'read' && one.state === 'passed') ? earlier! : one
  })
  const gone = (before ?? []).filter((one) => settledBefore(one) && !now.some((n) => n.subscription === one.subscription))
  return [...merged, ...gone]
}

export const allRead = (proofs: readonly SubscriptionProgress[] | null): boolean =>
  proofs !== null && proofs.length > 0 && proofs.every((one) => one.state === 'read')

/** Of the subscriptions still to read it (not read, not past it), the nearest: one that already has it, else the one
 *  the cursors put the fewest before it. Its estimate is the one "前面约 N 条" the ticket and the picture both say. */
export function nearest(proofs: readonly SubscriptionProgress[]): SubscriptionProgress | undefined {
  const waiting = proofs.filter((one) => one.state !== 'read' && one.state !== 'passed')
  return waiting.find((one) => one.state === 'delivered') ?? [...waiting].sort((a, b) => (a.aheadEstimate ?? Infinity) - (b.aheadEstimate ?? Infinity))[0]
}
