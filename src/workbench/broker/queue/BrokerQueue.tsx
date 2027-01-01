import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Info, X } from 'lucide-react'

import { FOCUS, notify } from '../../components/page'
import { formatDate, formatNumber, t, tn } from '../../lib/i18n'
import { brokerApi, type BrokerSendRow } from '../brokerApi'
import { sends, type BrokerConnectionChoice } from '../brokerLogic'
import { BrokerProblem, reasonWords } from '../BrokerParts'
import { OpenConfirm } from '../BrokerReadPanels'
import { brokerHref, pulsarMoreHref } from '../brokerRoutes'
import type { BrokerJsonObject } from '../brokerTypes'
import { keepsKey, type SendFlow } from '../sendFlow'
import { targetAddress } from '../targetAddress'
import { allRead, arrivals, behindEverywhere, drawnLanes, drawnStates, drawnSubs, heroOf, keptProofs, laneBacklogs, listOf, nearest, proofsFor, rateInOver, rateOut, subHealth, subTotals, type SubTotal, type TimedRead } from './queueModel'
import { MAX_LANES, MAX_SUBS, QueueScene, type SceneDim, type SceneMode } from './queueScene'
import type { FollowedMessage, ProgressState, QueueOther, QueuePartition, QueueSnapshot, SubscriptionProgress } from './queueTypes'
import { useQueueSnapshot, type QueueRead } from './useQueueSnapshot'
import './queueScene.css'

const MODE_KEY = 'penguin.broker.view'
const DIM_KEY = 'penguin.broker.dim'
/** A sent message is followed this long at most (from its ACK, or from 继续跟踪), and at most this many at once. */
export const FOLLOW_FOR_MS = 10 * 60_000
const FOLLOW_MAX = 20
const TICKETS_KEPT = 12
const NO_READS: readonly TimedRead[] = []

const load = (key: string): string | null => { try { return localStorage.getItem(key) } catch { return null } }
const save = (key: string, value: string): void => { try { localStorage.setItem(key, value) } catch { /* private window: the choice holds until reload */ } }

export interface Ticket {
  n: number
  phase: 'sending' | 'acked' | 'refused' | 'unsure'
  /** The press's idempotency key: Rust's request id, so also its row in the send history. */
  key: string
  startedAt: number
  /** Following ends FOLLOW_FOR_MS after this: the ACK, or a press of 继续跟踪. */
  followFrom: number
  /** When the cursors last said something about it. */
  checkedAt: number | null
  ms: number | null
  /** `ledger:entry`, the receipt's position. */
  position: string | null
  partition: number | null
  reason: string | null
  proofs: SubscriptionProgress[] | null
  cursorsFailed: boolean
  /** Pressing Send again would go under a new key: under a kept one it would only be refused again. */
  again: boolean
  /** Refused by Penguin before anything left (a refusal of the send's own, not the broker's at its way in). */
  here?: boolean
  /** What the person decided on a send whose outcome was unknown (its row in the send history). */
  decision?: 'CONFIRMED_SENT' | 'ABANDONED' | null
  /** Read back from the send history: sent from elsewhere, or before Penguin last started. */
  fromLedger: boolean
}

const NEW_TICKET: Omit<Ticket, 'n' | 'key' | 'startedAt'> = {
  phase: 'sending', followFrom: 0, checkedAt: null, ms: null, position: null, partition: null, reason: null, proofs: null, cursorsFailed: false, again: false, fromLedger: false,
}

export interface BrokerQueueProps {
  connection: BrokerConnectionChoice
  topic: string
  /** The module and this tab are on show. */
  shown: boolean
  flow: SendFlow
  /** Where the Send button lives (the message flies from it). */
  sendPlace: HTMLElement | null
  composer: ReactNode
  /** The last send's answer (and any question it asks before going on), as the panels show it. */
  notes: ReactNode
  /** The composer sends to the topic shown (the box holds it) and its Pulsar takes sends: only then may a ticket press
   *  Send again. */
  resendable: boolean
  /** `ledger:entry` and the receipt's partition. */
  onFindMessage(position: string, partition: number | null): void
}

/** Where a message is read: a partitioned topic's at the partition its receipt names (the parent only lists them). */
export const partitionTopic = (topic: string, partition: number | null): string =>
  partition === null || partition < 0 || topic.endsWith(`-partition-${partition}`) ? topic : `${topic}-partition-${partition}`

/** A partition's address that 在消息里找 went to, and the topic whose queue it came from: 队列 there goes back. */
const foundFrom = new Map<string, string>()
/** Where to look a ticket's message up (see partitionTopic); 队列 at that partition then returns to `topic`'s queue. */
export function findAt(connectionId: string, topic: string, partition: number | null): string {
  const at = partitionTopic(topic, partition)
  if (at !== topic) foundFrom.set(targetAddress(connectionId, at), topic)
  return at
}
/** The topic 队列 shows from here: the one whose queue a found message's partition was opened from, else this one. */
export const queueTopicOf = (connectionId: string, topic: string): string => foundFrom.get(targetAddress(connectionId, topic)) ?? topic

/** Where a receipt says the message is: `ledger:entry`, and its partition (null: the topic is not partitioned). */
function placeOf(receipt: BrokerJsonObject | null | undefined): { position: string | null; partition: number | null } {
  const ledger = receipt?.ledger_id
  const entry = receipt?.entry_id
  return {
    position: typeof ledger === 'string' && typeof entry === 'string' ? `${ledger}:${entry}` : null,
    partition: typeof receipt?.partition === 'number' ? receipt.partition : null,
  }
}

/** A plain topic opened by itself as one partition of another (`…-partition-N`) is that partition; any other is none. */
const partitionName = (topic: string): string | null => {
  const index = /-partition-(\d+)$/.exec(topic)?.[1]
  return index === undefined ? null : `P${index}`
}

/** A reason set inside one of the stage's sentences, which has its own full stop. */
const clause = (text: string): string => text.replace(/[\s。.]+$/u, '')

const same = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((one, i) => one === b[i])

/** Each topic's tickets live outside its view, so 发送与观察 and back, 在消息里找, another topic or module and back keep
 *  them; with them the last flow the view saw, so a send that started or ended while it was away still settles; and
 *  each partition's entries per message, as the last read that counted both showed it (see laneArrivals). */
interface Kept { tickets: Ticket[]; counter: number; flow: SendFlow | null; perMessage: Map<number, number> }
const kept = new Map<string, Kept>()
function keptAt(address: string): Kept {
  let one = kept.get(address)
  if (one === undefined) { one = { tickets: [], counter: 0, flow: null, perMessage: new Map() }; kept.set(address, one) }
  return one
}
/** 3D fell back to 2D in this run: a view opened later starts in 2D, unless the person chose 3D. Never saved: one slow
 *  moment does not keep 3D away for good. */
let fellBackThisRun = false

/** Tests: no ticket and no fallback carried over from another test. */
export function forgetQueueViews(): void {
  kept.clear()
  foundFrom.clear()
  fellBackThisRun = false
}

/** Every subscription's cursor is past it, read or `passed` (no acknowledgement of it seen), or its partition has no
 *  subscription at all: the cursors have no more to say about it. */
const settled = (proofs: readonly SubscriptionProgress[] | null): boolean =>
  proofs !== null && proofs.every((one) => one.state === 'read' || one.state === 'passed')
/** Still followed: queued, placed, not settled, inside its window. */
const isFollowed = (one: Ticket, now: number): boolean =>
  one.phase === 'acked' && one.position !== null && !settled(one.proofs) && now - one.followFrom < FOLLOW_FOR_MS
/** Following ended before every subscription was past it: what it says is from when it was last seen. */
export const followEnded = (one: Ticket, now: number): boolean =>
  one.phase === 'acked' && one.position !== null && !settled(one.proofs) && now - one.followFrom >= FOLLOW_FOR_MS

/** The ticket that holds the message sent under `key`: one already queued, else the first press whose answer was lost.
 *  Never a press Penguin or the broker refused (it sent nothing), nor one still sending (its own answer settles it). */
function holderOf(tickets: readonly Ticket[], key: string): Ticket | undefined {
  const first = (phase: Ticket['phase']): Ticket | undefined => tickets.filter((one) => one.key === key && one.phase === phase).sort((a, b) => a.n - b.n)[0]
  return first('acked') ?? first('unsure')
}

/**
 * The send history's ACKED rows for this topic, merged in by key: a ticket whose answer was lost becomes queued, and a
 * send made elsewhere (the other view, the assistant) or before Penguin last started, still inside the follow window,
 * gets a ticket of its own. Presses under one key were one message: a ticket already queued keeps it, else the first
 * whose answer was lost, and the other unsure ones go. A refused press under the key sent nothing and stays as it is; a
 * press still sending is settled by its own answer.
 */
export function withLedger(tickets: readonly Ticket[], counter: number, rows: readonly BrokerSendRow[], now: number): { tickets: Ticket[]; counter: number } {
  let next = [...tickets]
  let n = counter
  for (const row of [...rows].sort((a, b) => a.created_at_ms - b.created_at_ms)) {
    const { position, partition } = placeOf(row.receipt)
    if (row.state !== 'ACKED' || position === null) continue
    const holder = holderOf(next, row.id)
    if (holder !== undefined) {
      const queued: Ticket = holder.phase === 'unsure' ? { ...holder, phase: 'acked', position, partition, reason: null, ms: null, followFrom: row.updated_at_ms } : holder
      next = next.flatMap((one) => (one === holder ? [queued] : one.key === row.id && one.phase === 'unsure' ? [] : [one]))
      continue
    }
    if (next.some((one) => one.key === row.id && one.phase === 'sending') || now - row.created_at_ms >= FOLLOW_FOR_MS) continue
    n += 1
    next.push({ ...NEW_TICKET, n, phase: 'acked', key: row.id, startedAt: row.created_at_ms, followFrom: row.updated_at_ms, position, partition, fromLedger: true })
  }
  return { tickets: next.sort((a, b) => b.startedAt - a.startedAt).slice(0, TICKETS_KEPT), counter: n }
}

/** What came in on one lane between two reads, in the unit its backlog counts: entries (a producer's batch is one).
 *  Exact when both reads counted the partition's entries, or saw its last entry in one ledger (reads with the cursors);
 *  between those, the broker's message count times the entries per message the partition last showed (1 until one
 *  did): only how far the picture moves, never a number on the page. */
function laneArrivals(previous: QueueSnapshot | null, now: QueuePartition | undefined, perMessage = 1): number | null {
  const before = previous?.partitions.find((p) => p.index === now?.index)
  const entries = arrivals(before?.entriesAddedCounter, now?.entriesAddedCounter)
  if (entries !== null) return entries
  const from = before?.lastConfirmedEntry
  const to = now?.lastConfirmedEntry
  if (from && to && from.ledgerId === to.ledgerId && to.entryId >= from.entryId) return to.entryId - from.entryId
  const messages = arrivals(before?.msgInCounter, now?.msgInCounter)
  return messages === null ? null : Math.round(messages * perMessage)
}

/** A partition's entries per message since the broker loaded it, at most 1 (a marker entry is no message); null
 *  unless the read counted both. */
function perMessageOf(p: QueuePartition): number | null {
  const entries = Number(p.entriesAddedCounter ?? Number.NaN)
  const messages = Number(p.msgInCounter ?? Number.NaN)
  return entries >= 0 && messages > 0 ? Math.min(1, entries / messages) : null
}

/** What a read newly proved about one ticket, said once to a screen reader: never an estimate's new number. */
function newlyProven(one: Ticket, proofs: readonly SubscriptionProgress[]): string[] {
  const said = (words: string): string => t('broker.queue.flag.idDone', { id: one.n, words })
  if (allRead(proofs)) return allRead(one.proofs) ? [] : [said(t('broker.queue.flag.allRead'))]
  return proofs.flatMap((proof) => {
    if (proof.state === one.proofs?.find((was) => was.subscription === proof.subscription)?.state) return []
    if (proof.state === 'read') return [said(t('broker.queue.flag.readBy', { sub: proof.subscription }))]
    if (proof.state === 'delivered') return [said(t('broker.queue.flag.delivered', { sub: proof.subscription }))]
    if (proof.state === 'passed') return [said(t('broker.queue.flag.passed', { sub: proof.subscription }))]
    return []
  })
}

/** A topic as a queue: its partitions, who reads it how far behind, and where each message you send goes. */
export function BrokerQueue(props: BrokerQueueProps): ReactElement {
  const { connection, flow, topic } = props
  const app = useRef<HTMLDivElement>(null)
  const stage = useRef<HTMLElement>(null)
  const scene = useRef<QueueScene | null>(null)
  const reduced = useMemo(() => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches, [])
  const [mode, setMode] = useState<SceneMode>(() => (load(MODE_KEY) === 'counter' ? 'counter' : 'track'))
  // A saved choice is the person's; with none, 3D, unless 3D already fell back in this run.
  const [dim, setDim] = useState<SceneDim>(() => {
    const saved = load(DIM_KEY)
    return saved === '2d' || saved === '3d' ? saved : fellBackThisRun ? '2d' : '3d'
  })
  const [why, setWhy] = useState('')
  const [note, setNote] = useState('')
  const [fellBack, setFellBack] = useState(false)
  const [said, setSaid] = useState('')
  const store = useMemo(() => keptAt(targetAddress(connection.id, topic)), [connection.id, topic])
  const [tickets, setTicketsState] = useState<Ticket[]>(() => store.tickets)
  // The tickets as last set: the scene is told from here, never from inside a state updater (those may run twice).
  const ticketsNow = useRef<Ticket[]>(store.tickets)
  const setTickets = (next: Ticket[]): void => { ticketsNow.current = next; store.tickets = next; setTicketsState(next) }
  const [inView, setInView] = useState(true)
  const [docShown, setDocShown] = useState(() => typeof document === 'undefined' || document.visibilityState !== 'hidden')
  // Reads go on while the tab and the window show, however the page is scrolled: a ticket below the stage keeps
  // following while it is read. Only the picture stops when the stage is off screen.
  const reading = props.shown && docShown

  // --- the scene: made once, told what changed --------------------------------------------------------------
  useEffect(() => {
    if (!app.current || !stage.current) return undefined
    let whyTimer = 0
    const made = new QueueScene(app.current, stage.current, {
      why: (text) => { setWhy(text); clearTimeout(whyTimer); if (text !== '') whyTimer = window.setTimeout(() => setWhy(''), 3400) },
      note: setNote,
      fellBack: () => { fellBackThisRun = true; setDim('2d'); setFellBack(true) },
    }, { reducedMotion: reduced })
    // The picture is for the eyes: the hero, the cards and the tickets say its numbers and names.
    stage.current.querySelectorAll(':scope > .view').forEach((layer) => layer.setAttribute('aria-hidden', 'true'))
    scene.current = made
    return () => { clearTimeout(whyTimer); made.destroy(); scene.current = null }
  }, [reduced])
  useEffect(() => { scene.current?.setMode(mode) }, [mode])
  // A saved 3D is the person's choice, after a remount too: the frame-rate guard never overrides it.
  useEffect(() => { scene.current?.setDim(dim, load(DIM_KEY) === dim) }, [dim])
  useEffect(() => {
    const element = stage.current
    if (!element || typeof IntersectionObserver === 'undefined') return undefined
    const observer = new IntersectionObserver((entries) => setInView(entries.some((entry) => entry.isIntersecting)))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    const read = (): void => setDocShown(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [])
  const choose = (next: { mode?: SceneMode; dim?: SceneDim }): void => {
    if (next.mode) { setMode(next.mode); save(MODE_KEY, next.mode) }
    if (next.dim) { setDim(next.dim); save(DIM_KEY, next.dim); scene.current?.setDim(next.dim, true); setFellBack(false) }
  }

  // --- reads -----------------------------------------------------------------------------------------------
  const followed = useMemo(() => tickets.filter((one) => isFollowed(one, Date.now())).slice(0, FOLLOW_MAX), [tickets])
  const follow = useMemo<FollowedMessage[]>(() => followed.map((one) => ({ messageId: one.position!, partition: one.partition })), [followed])
  // No longer followed short of every subscription's proof (its time is up, the cursors have no more to say, or it was
  // cut from the list): the picture lets it go, so no flag or held head stays on it.
  const wasFollowed = useRef(new Set<number>())
  useEffect(() => {
    const still = new Set(followed.map((one) => one.n))
    for (const n of wasFollowed.current) {
      if (!still.has(n) && !allRead(tickets.find((one) => one.n === n)?.proofs ?? null)) scene.current?.forget(String(n))
    }
    wasFollowed.current = still
  }, [followed, tickets])
  // The cursors on a view's first read until one partition's entries per message are known in this run, and at a press.
  const { read, confirm, retry } = useQueueSnapshot(connection.id, topic, reading, follow, { counted: store.perMessage.size > 0, pressing: flow.busy === 'sending' })
  const snapshot = read.phase === 'ready' ? read.snapshot : null
  // While a read fails the picture keeps the last good read's lanes, still and veiled; no number of it is shown as now.
  const lastGood = useRef<QueueSnapshot | null>(null)
  useEffect(() => { if (snapshot !== null) lastGood.current = snapshot }, [snapshot])
  const structure = snapshot ?? lastGood.current
  // The last few reads, each once (the hook keeps them): each subscription's health and the rate in come from these.
  const recent = read.phase === 'ready' ? read.recent : NO_READS
  const known = useMemo(() => (structure === null ? [] : subTotals(structure)), [structure])
  // Pulsar leaves out every partition it could not read: with none back, nothing is known of the subscriptions either.
  const noPartitions = snapshot !== null && snapshot.partitions.length === 0
  // Null without a current read (loading, the idle question, a failed read, no partition back): nothing is said about
  // the subscriptions.
  const totals = snapshot === null || noPartitions ? null : known
  // What the picture draws now: a set that holds while backlogs wobble, with the partitions of your followed sends.
  const drawn = useRef<{ lanes: readonly number[]; subs: readonly string[] } | null>(null)
  const subs = useMemo(() => drawnSubs(known, MAX_SUBS, drawn.current?.subs), [known])
  const lanes = useMemo(() => (structure === null ? [] : drawnLanes(structure.partitions, MAX_LANES[mode][dim], follow.map((one) => one.partition ?? 0), drawn.current?.lanes)), [structure, mode, dim, follow])
  // The picture moves on a current read with the stage on screen.
  const drawing = reading && inView && read.phase === 'ready'
  useEffect(() => { scene.current?.setPaused(!drawing) }, [drawing])
  // Shown again: a 3D chosen in another tab holds here too (the choice is saved; each picture keeps its own pin).
  useEffect(() => { if (drawing && dim === '3d' && load(DIM_KEY) === '3d') scene.current?.setDim('3d', true) }, [drawing, dim])

  // On opening: what the send history knows of this topic's sends.
  useEffect(() => {
    const control = new AbortController()
    void brokerApi.listSends({ signal: control.signal }, { state: 'ACKED', connection_id: connection.id, topic, limit: TICKETS_KEPT }).then((result) => {
      if (!result.ok || control.signal.aborted) return
      const merged = withLedger(ticketsNow.current, store.counter, result.data.items, Date.now())
      store.counter = merged.counter
      setTickets(merged.tickets)
    })
    return () => control.abort()
  }, [connection.id, topic])

  const applied = useRef<QueueRead | null>(null)
  useEffect(() => {
    const view = scene.current
    if (read.phase !== 'ready' || view === null) return
    const now = read.snapshot
    const partition = (index: number): QueuePartition | undefined => now.partitions.find((p) => p.index === index)
    const backlogs = (index: number): Array<number | null> => laneBacklogs(partition(index), subs)
    const rebuilt = drawn.current === null || !same(drawn.current.lanes, lanes) || !same(drawn.current.subs, subs)
    if (rebuilt) {
      // A plain topic's one lane is no partition: named only when the topic is one, opened by itself.
      view.plainLane(now.partitioned ? undefined : partitionName(topic))
      view.configure(lanes, subs, lanes.map(backlogs))
      drawn.current = { lanes, subs }
    }
    const fresh = applied.current !== read
    if (!fresh && !rebuilt) return
    applied.current = read
    for (const p of now.partitions) {
      const ratio = perMessageOf(p)
      if (ratio !== null) store.perMessage.set(p.index, ratio)
    }
    // Each read moves the picture once: a switch that rebuilt it only puts the heads back, nothing arriving. The first
    // read after opening or a pause has none before it: the heads go straight to where it says.
    view.update(lanes.map((index) => ({
      part: index,
      arrivals: fresh ? laneArrivals(read.previous, partition(index), store.perMessage.get(index)) : 0,
      backlogs: backlogs(index),
      // Pulsar leaves out each partition it could not read: one with no drawn subscription on it still answered.
      answered: partition(index) !== undefined,
    })), fresh ? Math.min(read.elapsedMs, 6000) : 0)
    if (!fresh || now.cursors === 'notRequested' || now.progress.length === 0) return
    // What the cursors proved about each followed send.
    const heard: string[] = []
    setTickets(ticketsNow.current.map((one) => {
      const found = now.progress.find((p) => p.messageId === one.position)
      if (found === undefined) return one
      // Cursors that could not be read prove nothing new, and take back nothing proved before; the picture's number goes
      // with the ticket's.
      if (now.cursors === 'failed') { view.prove(String(one.n), null, false); return { ...one, cursorsFailed: true } }
      const judged = proofsFor(found, subs)
      if (judged === null) return one
      // Its partition did not answer: that says nothing of it, least of all that nobody subscribes.
      if (judged.length === 0 && partition(found.partition ?? 0) === undefined) return one
      // A read that could not judge a subscription this time takes back nothing proved of it.
      const proofs = keptProofs(one.proofs, judged)
      // How far behind its partition's last entry it stands (entries, the backlogs' unit), when one ledger holds both:
      // where a picture that draws that partition later places it.
      const last = partition(found.partition ?? 0)?.lastConfirmedEntry
      const at = found.position
      const back = last && at && last.ledgerId === at.ledgerId && last.entryId >= at.entryId ? last.entryId - at.entryId : null
      // The picture's heads by name; "every subscription read it" from all of them, drawn or not; how many are before it,
      // for the nearest of the heads drawn (the ticket names its own nearest, drawn or not).
      view.prove(String(one.n), drawnStates(proofs, subs), allRead(proofs), back, nearest(proofs.filter((p) => subs.includes(p.subscription)))?.aheadEstimate ?? null)
      heard.push(...newlyProven(one, proofs))
      return { ...one, proofs, checkedAt: Date.now(), cursorsFailed: false }
    }))
    if (heard.length > 0) setSaid(listOf(heard))
  }, [read, lanes, subs])

  // --- your sends, as the send flow answers them --------------------------------------------------------------
  // The flow as this topic's view last saw it; the first view of a topic counts a send already under way as new.
  const previousFlow = useRef<SendFlow>(store.flow ?? { ...flow, busy: null })
  // The sends this picture saw leave: only those are drawn landing or bounced. One from before it was made is told by
  // its ticket alone (drawn now, an old message would look like the newest).
  const told = useRef(new Set<string>())
  // A press that ended before this view looked (it went while the send was under way) has no time of its own to say.
  const looked = useRef(false)
  useEffect(() => {
    const before = previousFlow.current
    const live = looked.current
    looked.current = true
    previousFlow.current = flow
    store.flow = flow
    // A decision on a send whose outcome was unknown, made beside its ticket (or anywhere): the ticket says it.
    if (flow.decided !== before.decided) {
      const decision = (one: Ticket): Ticket['decision'] => flow.decided[one.key]?.resolution ?? null
      const now = ticketsNow.current
      if (now.some((one) => one.phase === 'unsure' && decision(one) !== null && decision(one) !== one.decision)) {
        setTickets(now.map((one) => (one.phase === 'unsure' && decision(one) !== null ? { ...one, decision: decision(one) } : one)))
      }
    }
    if (flow.busy === 'sending' && before.busy !== 'sending') {
      store.counter += 1
      const n = store.counter
      setTickets([{ ...NEW_TICKET, n, key: flow.idempotencyKey, startedAt: Date.now() }, ...ticketsNow.current].slice(0, TICKETS_KEPT))
      told.current.add(String(n))
      scene.current?.sending(String(n), props.sendPlace?.querySelector('button') ?? null, t('broker.queue.flying', { n }))
      return
    }
    // A press ends when the flow stops sending, whatever it then holds: a new answer, a note, a failure, or nothing
    // (the flow went with the module while it was under way).
    if (before.busy !== 'sending' || flow.busy === 'sending') return
    const all = ticketsNow.current
    const pending = all.find((one) => one.phase === 'sending')
    if (pending === undefined) return
    const id = String(pending.n)
    const shown = told.current.delete(id) ? scene.current : null
    // Only a press this view saw end has a time: one settled on looking again would count the time it was away.
    const ms = live ? Date.now() - pending.startedAt : null
    const settle = (next: Ticket): void => setTickets(all.map((one) => (one === pending ? next : one)))
    // This press sent nothing: its ticket and its number go; the earlier ticket under its key says what is known.
    const drop = (): Ticket[] => {
      shown?.dropped(id)
      if (store.counter === pending.n) store.counter -= 1
      return all.filter((one) => one !== pending)
    }
    // The earlier ticket that holds this key's message, if any: a refused one under the key sent nothing.
    const first = holderOf(all, pending.key)
    const answer = flow.answer !== before.answer ? flow.answer : null
    if (answer !== null) {
      const { outcome, code } = answer
      const { position, partition } = placeOf(answer.receipt)
      const reason = reasonWords(answer.reason, code)
      if (outcome === 'ACKED') {
        settle({ ...pending, phase: 'acked', ms, position, partition, followFrom: Date.now() })
        shown?.admitted(id, partition)
      } else if (outcome === 'REPLAYED') {
        // The key's first send went in, and this is its receipt: never "not sure". Its earlier ticket takes it.
        if (first === undefined) {
          shown?.dropped(id)
          settle({ ...pending, phase: 'acked', position, partition, followFrom: Date.now() })
          return
        }
        const queued: Ticket = first.phase === 'acked' ? first : { ...first, phase: 'acked', position, partition, reason: null, ms: null, followFrom: Date.now() }
        setTickets(drop().map((one) => (one === first ? queued : one)))
      } else {
        // A send still under way or of unknown outcome under this key may be in the topic: never a bounce.
        const open = outcome === 'UNKNOWN' || code === 'OUTCOME_UNKNOWN' || code === 'ALREADY_SENDING'
        // This press sent nothing new: the earlier ticket under its key goes on saying what is known of that message.
        if ((code === 'ALREADY_SENDING' || code === 'OUTCOME_UNKNOWN') && first !== undefined) { setTickets(drop()); return }
        // REFUSED is Penguin's own refusal, before anything left; NOT_SENT left and was turned away.
        const here = !open && outcome === 'REFUSED'
        settle({ ...pending, phase: open ? 'unsure' : 'refused', ms, reason, again: !open && !keepsKey(answer), here })
        shown?.refused(id, null, clause(reason), open, here)
      }
    } else if (flow.note !== null && flow.note !== before.note) {
      // Pressed again on an open UNKNOWN: nothing went, and its own ticket still says not sure.
      if (flow.note.code === 'OUTCOME_UNKNOWN') { setTickets(drop()); return }
      // Too busy to check it: nothing left, and the same key may press again.
      const reason = reasonWords(flow.note.reason, flow.note.code)
      settle({ ...pending, phase: 'refused', ms, reason, again: true, here: true })
      shown?.refused(id, null, clause(reason), false, true)
    } else {
      // No answer it can use, or none at all: we do not know, so not sure; the send history will say.
      settle({ ...pending, phase: 'unsure', ms, reason: flow.failure })
      if (flow.failure === null) shown?.dropped(id)
      else shown?.refused(id, null, clause(flow.failure), true)
    }
  }, [flow, props.sendPlace])
  // 继续跟踪: another window, from now.
  const followAgain = (n: number): void => setTickets(ticketsNow.current.map((one) => (one.n === n ? { ...one, followFrom: Date.now() } : one)))

  // --- what the page says ----------------------------------------------------------------------------------
  // Without a current read no number is the broker's: '–', never 0.
  const hero = totals === null ? null : heroOf(totals)
  const inRate = noPartitions ? null : rateInOver(recent)
  const outRate = snapshot === null || noPartitions ? null : rateOut(snapshot)
  // Not yet known is not falling behind.
  const stalled = totals !== null && totals.some((total) => !['ok', 'unsure'].includes(subHealth(total.name, recent)))
  const ref = topic.match(/^(?:non-)?persistent:\/\/(.+)\/([^/]+)$/)
  const others = snapshot?.partitions.flatMap((p) => p.others ?? []) ?? []
  // Partitions that answered and are not drawn (a lane kept for one that did not answer is drawn, not one of these).
  const notDrawn = snapshot?.partitions.filter((p) => !lanes.includes(p.index)).length ?? 0
  return (
    <div className="bq-root" data-testid="broker-queue">
      <div ref={app} className="bq" style={{ ['--lanes' as string]: String(Math.max(1, lanes.length)), ['--subs' as string]: String(Math.max(1, subs.length)) }}>
        <header className="bq-head">
          <div className="min-w-0">
            <div className="path">{ref ? `${topic.slice(0, topic.length - ref[2]!.length)}` : ''}</div>
            <h2>{ref ? ref[2] : topic}</h2>
          </div>
          <div className="bq-rates">
            {/* What is measured and what is the broker's average, on focus too and to a screen reader. */}
            <div className={`bq-rate ${FOCUS}`} tabIndex={0} data-tip={t('broker.queue.rateInTip')} data-testid="broker-queue-rate-in">
              <b className="num">{inRate === null ? '–' : formatNumber(Number(inRate.toFixed(1)))}<small>{t('broker.queue.perSecond')}</small></b>
              <span>{t('broker.queue.rateIn')}</span>
              <span className="sr-only">{t('broker.queue.rateInTip')}</span>
            </div>
            <div className={`bq-rate ${FOCUS}`} tabIndex={0} data-tip={t('broker.queue.rateOutTip')} data-testid="broker-queue-rate-out">
              <b className="num">{outRate === null ? '–' : formatNumber(Number(outRate.toFixed(1)))}<small>{t('broker.queue.timesPerSecond')}</small></b>
              <span>{totals === null ? t('broker.queue.rateOutUnknown') : tn('broker.queue.rateOut', totals.length)}</span>
              <span className="sr-only">{t('broker.queue.rateOutTip')}</span>
            </div>
          </div>
        </header>

        <section ref={stage} className={`stage${why === '' ? '' : ' failing'}`} aria-label={t('broker.queue.stage')} data-testid="broker-queue-stage">
          <div className={`bq-hero${stalled ? ' up' : ''}`}>
            <b className="num" data-testid="broker-queue-hero">{hero === null ? '–' : formatNumber(hero)}</b>
            <span>
              {noPartitions ? t('broker.queue.noPartitions') : snapshot?.metricsAreLowerBounds ? t('broker.queue.heroAtLeast') : t('broker.queue.hero')}
              {/* The backlog is the broker's count of entries: a batch counts once. Not a span: the hero's spans are lines. */}
              <i tabIndex={0} data-tip={t('broker.queue.heroTip')} className={`pointer-events-auto ml-1 inline-flex cursor-help align-middle not-italic ${FOCUS}`} data-testid="broker-queue-hero-tip">
                <Info className="h-3.5 w-3.5" aria-hidden="true" />
                <i className="sr-only">{t('broker.queue.heroTip')}</i>
              </i>
            </span>
          </div>
          {snapshot === null && structure !== null && (
            <div className="pointer-events-none absolute inset-0 z-[4]" style={{ background: 'var(--bg)', opacity: 0.6 }} aria-hidden="true" data-testid="broker-queue-veil" />
          )}
          <div className="bq-switches">
            <div className="bq-seg" role="group" aria-label={t('broker.queue.scene')}>
              <button type="button" aria-pressed={mode === 'track'} onClick={() => choose({ mode: 'track' })}>{t('broker.queue.track')}</button>
              <button type="button" aria-pressed={mode === 'counter'} onClick={() => choose({ mode: 'counter' })}>{t('broker.queue.counterMode')}</button>
            </div>
            <div className="bq-seg" role="group" aria-label={t('broker.queue.picture')}>
              <button type="button" aria-pressed={dim === '3d'} onClick={() => choose({ dim: '3d' })}>3D</button>
              <button type="button" aria-pressed={dim === '2d'} onClick={() => choose({ dim: '2d' })}>2D</button>
            </div>
            {fellBack && (
              <div className="bq-fpsnote" role="status">
                {t('broker.queue.fellBack')}
                <button type="button" aria-label={t('broker.queue.fellBackClose')} onClick={() => setFellBack(false)}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
              </div>
            )}
          </div>
          <div className={`bq-why${why === '' ? '' : ' on'}`} role="status" data-testid="broker-queue-why">{why}</div>
          {note !== '' && mode === 'counter' && <div className="bq-mynote">{note}</div>}
          {notDrawn > 0 && <div className="bq-lanesnote">{tn('broker.queue.lanesHidden', notDrawn)}</div>}
          {read.phase === 'loading' && (
            <div className="bq-loading" role="status" data-testid="broker-queue-loading">
              <div className="deck" aria-hidden="true"><i className="animate-pulse motion-reduce:animate-none" /><i className="animate-pulse motion-reduce:animate-none" /></div>
              {t('broker.queue.loading')}
            </div>
          )}
          {(read.phase === 'confirm' || read.phase === 'error') && <Status read={read} onConfirm={confirm} onRetry={retry} />}
        </section>

        <Legend subs={subs} nobody={totals !== null && totals.length === 0} slow={snapshot === null || totals === null ? null : behindEverywhere(snapshot.partitions, lanes, subs)} />
        {totals !== null && <Subscriptions totals={totals} drawn={subs} recent={recent} others={others.length > 0} />}
        {/* Under the cards, never in their grid: a full-width row there would keep every column from folding away. */}
        {totals !== null && <Others others={others} />}

        <div className="bq-dock">
          <section className="bq-pane min-h-[440px] flex flex-col" aria-label={t('broker.queue.sendTitle')}>
            <h3>{t('broker.queue.sendTitle')}</h3>
            <div className="flex min-h-0 flex-1 flex-col">{props.composer}</div>
          </section>
          <section className="bq-pane" aria-label={t('broker.queue.ticketsTitle')}>
            <h3>{t('broker.queue.ticketsTitle')}<a href={pulsarMoreHref(connection.id, 'sends')}>{t('broker.queue.allSends')}</a></h3>
            <div className="mb-3 flex flex-col gap-3 empty:hidden">{props.notes}</div>
            {/* What the cursors newly proved, said once: a ticket's estimate changing every few seconds is not. */}
            <p className="sr-only" role="status" data-testid="broker-queue-said">{said}</p>
            <Tickets
              tickets={tickets}
              subs={subs}
              now={Date.now()}
              connectionId={connection.id}
              sendPlace={props.sendPlace}
              sends={sends(connection)}
              resendable={props.resendable}
              onFind={props.onFindMessage}
              onFollowAgain={followAgain}
            />
          </section>
        </div>
      </div>
    </div>
  )
}

function Status(props: { read: ReturnType<typeof useQueueSnapshot>['read']; onConfirm(): void; onRetry(): void }): ReactElement {
  const { read } = props
  return (
    <div className="absolute inset-x-0 top-14 z-[5] mx-auto flex max-w-md flex-col items-center gap-3 px-4" data-testid="broker-queue-status">
      {read.phase === 'confirm' && <OpenConfirm onConfirm={props.onConfirm} />}
      {read.phase === 'error' && <BrokerProblem message={read.failure.message} details={read.failure.details} onRetry={props.onRetry} />}
    </div>
  )
}

/** `slow`: with two drawn, the subscription the half-height blocks wait for on every drawn lane (null: it changes from
 *  lane to lane). `nobody`: the topic has no subscription, so nothing is read or not read. */
function Legend(props: { subs: readonly string[]; slow: string | null; nobody: boolean }): ReactElement {
  const slow = props.subs.length === 2 ? props.slow : null
  const yours = <span><i style={{ height: 13, ['--a' as string]: 'var(--m-t)', ['--b' as string]: 'var(--m-f)' }} />{t('broker.queue.legend.yours')}</span>
  if (props.nobody) return <div className="bq-legend" data-testid="broker-queue-legend">{yours}</div>
  return (
    <>
      <div className="bq-legend lg-track" data-testid="broker-queue-legend">
        <span><i style={{ height: 13, ['--a' as string]: 'var(--u-t)', ['--b' as string]: 'var(--u-f)' }} />{t('broker.queue.legend.none')}</span>
        <span><i style={{ height: 7, ['--a' as string]: 'var(--h-t)', ['--b' as string]: 'var(--h-f)' }} />{slow === null ? t('broker.queue.legend.some') : t('broker.queue.legend.only', { sub: slow })}</span>
        <span><i style={{ height: 1, ['--a' as string]: 'var(--d-t)', ['--b' as string]: 'var(--rail)' }} />{t('broker.queue.legend.all')}</span>
        {yours}
        <span><i className="cu" />{t('broker.queue.legend.cursor')}</span>
      </div>
      <div className="bq-legend lg-counter">
        <span><i className="pw" style={{ background: 'var(--u-t)' }} />{t('broker.queue.legend.counterNone')}</span>
        <span><i className="pw" style={{ background: 'var(--h-t)' }} />{t('broker.queue.legend.counterSome')}</span>
        <span><i className="pw" style={{ background: 'var(--m-t)' }} />{t('broker.queue.legend.yours')}</span>
        {props.subs.map((name, i) => (
          <span key={name}><i className={`pw s${i}`} style={{ background: 'var(--k, var(--reader))' }} />{t('broker.queue.legend.clerk', { sub: name })}</span>
        ))}
        <span>{t('broker.queue.legend.counterHow')}</span>
      </div>
    </>
  )
}

/** Cursors on the topic that are nobody's subscription (a Reader's temporary one, Pulsar's compactor), by name, on one
 *  quiet line: never counted or judged, only named, so one seen elsewhere is no puzzle. */
function Others(props: { others: readonly QueueOther[] }): ReactElement | null {
  const names = (kind: QueueOther['kind']): string[] => [...new Set(props.others.filter((one) => one.kind === kind).map((one) => one.name))].sort()
  const readers = names('reader')
  const said = [
    ...(readers.length > 0 ? [t('broker.queue.othersReaders', { names: listOf(readers) })] : []),
    ...names('compaction').map((name) => t('broker.queue.othersCompaction', { name })),
  ]
  if (said.length === 0) return null
  return <p className="px-[22px] py-2 text-[12.5px] text-muted-foreground" data-testid="broker-queue-others">{said.join(' · ')}</p>
}

/** `others`: cursors that are nobody's subscription are on the topic (listed under the cards). */
function Subscriptions(props: { totals: readonly SubTotal[]; drawn: readonly string[]; recent: readonly TimedRead[]; others: boolean }): ReactElement | null {
  if (props.totals.length === 0) {
    return (
      <section className="bq-subs" aria-label={t('broker.queue.subsTitle')}>
        {/* "Nobody reads it" would not be true while a Reader does. */}
        <p className="col-span-full px-[22px] py-3 text-[12.5px] text-muted-foreground">{props.others ? t('broker.queue.noSubsOthers') : t('broker.queue.noSubs')}</p>
      </section>
    )
  }
  const most = Math.max(1, ...props.totals.map((one) => one.backlog ?? 0))
  const shown = props.totals.filter((one) => props.drawn.includes(one.name))
  const others = props.totals.length - shown.length
  return (
    <section className="bq-subs" aria-label={t('broker.queue.subsTitle')} data-testid="broker-queue-subs">
      {shown.map((total) => {
        const health = subHealth(total.name, props.recent)
        const i = props.drawn.indexOf(total.name)
        return (
          <div key={total.name} className={`bq-sub s${i}${health === 'stuck' || health === 'notReading' || health === 'noConsumer' ? ' stalled' : ''}`}>
            <h3><span>{total.name}</span></h3>
            <p>{t(`broker.queue.health.${health}`)}{total.consumers === null ? '' : ` · ${tn('broker.queue.consumers', total.consumers)}`}</p>
            <div className="n num">{total.backlog === null ? '–' : formatNumber(total.backlog)}<small>{t('broker.queue.unread')}</small></div>
            <div className={`bq-gauge ${FOCUS}`} tabIndex={0} data-tip={t('broker.queue.gaugeTip')}>
              <i style={{ ['--w' as string]: String(Math.min(1, (total.backlog ?? 0) / most)) }} />
              <span className="sr-only">{t('broker.queue.gaugeTip')}</span>
            </div>
          </div>
        )
      })}
      {others > 0 && <p className="px-[22px] py-3 text-[12.5px] text-muted-foreground">{tn('broker.queue.subsHidden', others)}</p>}
    </section>
  )
}

interface TicketsProps {
  tickets: readonly Ticket[]
  subs: readonly string[]
  now: number
  connectionId: string
  sendPlace: HTMLElement | null
  /** Its Pulsar takes sends now: an empty list may invite one. */
  sends: boolean
  resendable: boolean
  onFind(position: string, partition: number | null): void
  onFollowAgain(n: number): void
}

function Tickets(props: TicketsProps): ReactElement {
  if (props.tickets.length === 0) return <p className="bq-empty">{t(props.sends ? 'broker.queue.ticketsEmpty' : 'broker.queue.ticketsEmptyBlocked')}</p>
  return (
    <div className="bq-tickets" data-testid="broker-queue-tickets">
      {props.tickets.map((ticket) => <TicketCard key={ticket.n} {...props} ticket={ticket} />)}
    </div>
  )
}

/** What a ticket may say: proven words only for what a cursor proved; anything else is "约" or "不确定". Once its
 *  following ended, the last words it had, with when they were seen. */
export function ticketTitle(ticket: Ticket, now = Date.now()): string {
  const words = ticketWords(ticket)
  if (!followEnded(ticket, now)) return words
  const time = formatDate(new Date(ticket.checkedAt ?? ticket.followFrom), { hour: '2-digit', minute: '2-digit' })
  return t('broker.queue.tk.stopped', { minutes: FOLLOW_FOR_MS / 60_000, time, words })
}

function ticketWords(ticket: Ticket): string {
  switch (ticket.phase) {
    case 'sending': return t('broker.queue.tk.sending')
    // Penguin's own refusal sent nothing; the broker's turned it away at the way in.
    case 'refused': return t(ticket.here === true ? 'broker.queue.tk.notSent' : 'broker.queue.tk.refused')
    case 'unsure':
      // A person's decision on its row: theirs to say, never a proof.
      if (ticket.decision === 'CONFIRMED_SENT') return t('broker.queue.tk.decidedSent')
      if (ticket.decision === 'ABANDONED') return t('broker.queue.tk.decidedAbandoned')
      return t('broker.queue.tk.unsure')
    case 'acked': break
  }
  if (ticket.cursorsFailed) return t('broker.queue.tk.noCursors')
  const proofs = ticket.proofs
  if (proofs === null) return t('broker.queue.tk.queued')
  // Its partition answered with no subscription: nothing will read it.
  if (proofs.length === 0) return t('broker.queue.tk.nobody')
  if (allRead(proofs)) return t('broker.queue.tk.allRead')
  const named = (state: ProgressState): string[] => proofs.filter((one) => one.state === state).map((one) => one.subscription)
  const read = named('read')
  // Past it with no acknowledgement of it seen (skipped, cleared, reset, expired, or begun later): never "read".
  const passed = named('passed')
  const waiting = proofs.filter((one) => one.state !== 'read' && one.state !== 'passed')
  if (waiting.length === 0) {
    return read.length > 0 ? t('broker.queue.tk.readPassed', { read: listOf(read), sub: listOf(passed) }) : t('broker.queue.tk.passed', { sub: listOf(passed) })
  }
  // While others wait, the ones past it unproven are named too.
  const also = passed.length > 0 ? t('broker.queue.tk.alsoPassed', { sub: listOf(passed) }) : ''
  // The nearest reader speaks: one that already has it, else the one with the fewest ahead.
  const first = nearest(proofs)!
  if (read.length > 0) return t('broker.queue.tk.someRead', { read: listOf(read), rest: listOf(waiting.map((one) => one.subscription)) }) + also
  if (first.state === 'delivered') return t('broker.queue.tk.delivered', { sub: first.subscription }) + also
  if (first.aheadEstimate !== null) return t('broker.queue.tk.ahead', { sub: first.subscription, n: formatNumber(first.aheadEstimate) }) + also
  return t('broker.queue.tk.queued') + also
}

/** `past`: its cursor went past it with no acknowledgement seen (a mark of its own, its words in sight). */
type StepState = 'ok' | 'now' | 'x' | 'past' | ''

/** A subscription's step by its proof: lit only by a cursor's proof (read is done, handed over is under way); past it
 *  unproven has a mark of its own; waiting and not known stay unlit, each said as it is. */
const SUB_STEP: Readonly<Record<ProgressState, readonly [StepState, 'done' | 'delivered' | 'passed' | 'notYet' | 'unknown']>> = {
  read: ['ok', 'done'], delivered: ['now', 'delivered'], passed: ['past', 'passed'], waiting: ['', 'notYet'], unknown: ['', 'unknown'],
}

/** One step of a ticket: its state in colour, and in words for a screen reader (in sight too for one past it). */
function Step(props: { state: StepState; text: string; words?: string; tip?: string }): ReactElement {
  const words = props.words ?? (props.state === 'ok' ? t('broker.queue.stepState.done')
    : props.state === 'now' ? t('broker.queue.stepState.now') : props.state === '' ? t('broker.queue.stepState.notYet') : null)
  return (
    <li className={props.state} data-tip={props.tip}>
      {props.text}{words !== null && <span className={props.state === 'past' ? undefined : 'sr-only'}>{words}</span>}
    </li>
  )
}

function TicketCard(props: TicketsProps & { ticket: Ticket }): ReactElement {
  const { ticket } = props
  const bad = ticket.phase === 'refused'
  const unsure = ticket.phase === 'unsure'
  const decided = unsure && ticket.decision != null
  const stage = ticket.phase === 'sending' ? 1 : ticket.phase === 'acked' ? 2 : 0
  // The drawn subscriptions; before any read of this view (just opened), the ones its proofs name.
  const names = props.subs.length > 0 ? props.subs : (ticket.proofs ?? []).map((one) => one.subscription)
  const copy = (): void => {
    if (ticket.position === null) return
    void navigator.clipboard?.writeText(ticket.position).then(() => notify('success', t('broker.queue.copied')), () => notify('error', t('broker.queue.copyFailed')))
  }
  const stamp = bad ? t('broker.queue.stamp.refused') : !unsure ? t('broker.queue.stamp.queued')
    : ticket.decision === 'CONFIRMED_SENT' ? t('broker.queue.stamp.confirmed') : ticket.decision === 'ABANDONED' ? t('broker.queue.stamp.abandoned') : t('broker.queue.stamp.unsure')
  return (
    <article className={`bq-tk${bad ? ' bad' : ''}${unsure ? ' unsure' : ''}`} data-testid="broker-queue-ticket" data-phase={ticket.phase}>
      <div className="no num">#{ticket.n}</div>
      <div className="body">
        <div className="tt">{ticketTitle(ticket, props.now)}</div>
        <div className="d">
          {ticket.position !== null && <span>{t('broker.queue.tk.position')} <b className="mono">{ticket.position}</b></span>}
          {ticket.partition !== null && <span>{t('broker.queue.partition')} <b>P{ticket.partition}</b></span>}
          {ticket.ms !== null && ticket.phase === 'acked' && <span>{t('broker.queue.tk.ms', { ms: formatNumber(ticket.ms) })}</span>}
          {ticket.reason !== null && <span>{ticket.reason}</span>}
          {ticket.fromLedger && <span>{t('broker.queue.tk.fromLedger')}</span>}
        </div>
        {bad ? (
          // Penguin's own refusal never left: no step was sent, so none is lit.
          <ol className="bq-steps">
            {ticket.here === true ? <Step state="x" text={t('broker.queue.step.notSent')} />
              : <><Step state="ok" text={t('broker.queue.step.sent')} /><Step state="x" text={t('broker.queue.step.blocked')} /></>}
          </ol>
        ) : !unsure && (
          <ol className="bq-steps">
            <Step state={stage > 0 ? 'ok' : 'now'} text={t('broker.queue.step.sent')} />
            <Step state={stage > 1 ? 'ok' : stage === 1 ? 'now' : ''} text={t('broker.queue.step.queued')} />
            {names.slice(0, 3).map((name) => {
              // Each subscription's own proof, by name; none yet is not known.
              const proof = ticket.proofs?.find((one) => one.subscription === name)
              const [state, words] = SUB_STEP[proof?.state ?? 'unknown']
              const tip = proof?.state === 'delivered' || proof?.state === 'passed' ? t(`broker.queue.flag.${proof.state}`, { sub: name }) : undefined
              return <Step key={name} state={state} words={t(`broker.queue.stepState.${words}`)} tip={tip} text={t('broker.queue.step.read', { sub: name })} />
            })}
          </ol>
        )}
        <div className="bq-acts">
          {ticket.phase === 'acked' && ticket.position !== null && (
            <>
              <button type="button" onClick={copy}>{t('broker.queue.copy')}</button>
              <button type="button" onClick={() => props.onFind(ticket.position!, ticket.partition)}>{t('broker.queue.find')}</button>
            </>
          )}
          {followEnded(ticket, props.now) && <button type="button" onClick={() => props.onFollowAgain(ticket.n)}>{t('broker.queue.followAgain')}</button>}
          {bad && (
            <>
              {ticket.again && props.resendable && <button type="button" className="pri" onClick={() => props.sendPlace?.querySelector('button')?.click()}>{t('broker.queue.again')}</button>}
              <a href={pulsarMoreHref(props.connectionId, 'settings')}>{t('broker.queue.connection')}</a>
            </>
          )}
          {unsure && !decided && <a className="pri" href={brokerHref('sends', ticket.key)}>{t('broker.queue.checkLedger')}</a>}
        </div>
      </div>
      {ticket.phase !== 'sending' && <span className="bq-stamp">{stamp}</span>}
    </article>
  )
}

export type { QueueSnapshot }
