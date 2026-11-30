import { useCallback, useEffect, useRef, useState } from 'react'

import { brokerApi, OPEN_CONFIRM, type BrokerFailure } from '../brokerApi'
import type { TimedRead } from './queueModel'
import type { FollowedMessage, QueueSnapshot } from './queueTypes'

/** Spec §6.1: an opened topic refreshes every 5-10 s while it shows. Cursors on a view's first read until a read in the
 *  run counted the entries per message of one of the topic's partitions, at once when Send is pressed, and while a
 *  send is followed: every 3 s. */
export const POLL_MS = 5000
export const FOLLOW_MS = 3000
/** Reads kept for each subscription's health and for the rate in (12-20 s of them). */
export const RECENT_READS = 5

export type QueueRead =
  | { phase: 'loading' }
  | { phase: 'confirm' }
  | { phase: 'error'; failure: BrokerFailure }
  | {
    phase: 'ready'; snapshot: QueueSnapshot; previous: QueueSnapshot | null; elapsedMs: number; at: number
    /** The last few reads, oldest first, this one last: each read once, however often the page renders. */
    recent: readonly TimedRead[]
  }

/** What the view knows about when the cursors are worth a look. */
export interface CursorLooks {
  /** An earlier read of this topic in this run counted the entries per message of one of its partitions: the first
   *  read need not. */
  counted?: boolean
  /** Send was pressed on this topic: the cursors are looked at once at once, so the look that proves the message read is
   *  from just before it landed, not from whenever the view opened. */
  pressing?: boolean
}

/**
 * The queue view's reads of one topic. Nothing is read while `shown` is false (another tab, another module, the window
 * hidden; a stage scrolled off screen only stills the picture, its tickets go on being followed): reading resumes with
 * one fresh read. An idle topic asks first (the open rule) and nothing is read until the person says so.
 */
export function useQueueSnapshot(connectionId: string, topic: string, shown: boolean, follow: readonly FollowedMessage[], looks: CursorLooks = {}) {
  const [read, setRead] = useState<QueueRead>({ phase: 'loading' })
  const [confirmed, setConfirmed] = useState(false)
  const [tick, setTick] = useState(0)
  const recent = useRef<TimedRead[]>([])
  const followed = useRef(follow)
  followed.current = follow
  const following = follow.length > 0
  const wasFollowing = useRef(following)
  // The first read also reads the cursors (one partitioned-internalStats) until a read of this topic in this run counted
  // its entries per message: a batched lane then moves in entries from the start, even when another read (an AI
  // tool's) was the topic's first. One such read per topic per run, not one per view.
  const countedBefore = useRef(looks.counted === true)
  countedBefore.current = looks.counted === true
  const counted = useRef(countedBefore.current)
  // Asked for by a press of Send; done once a read with them lands.
  const lookNow = useRef(false)
  const [pressed, setPressed] = useState(0)

  useEffect(() => { recent.current = []; counted.current = countedBefore.current; setRead({ phase: 'loading' }); setConfirmed(false) }, [connectionId, topic])

  // A press on a topic read before (not while it asks the open rule's question): read now, with the cursors.
  useEffect(() => {
    if (looks.pressing !== true || recent.current.length === 0) return
    lookNow.current = true
    setPressed((n) => n + 1)
  }, [looks.pressing])

  // Shown again after a while: the first read is a new baseline, so what went by is not replayed as arrivals.
  useEffect(() => { if (!shown) recent.current = [] }, [shown])

  useEffect(() => {
    // Following starts: read at once, for the first proof. Following ends: the next read keeps the normal pace, since
    // one at once would land a few dozen ms after the last and prove nothing.
    const stopped = wasFollowing.current && !following
    wasFollowing.current = following
    if (!shown) return undefined
    const control = new AbortController()
    let timer = 0
    const run = async (): Promise<void> => {
      const messages = followed.current
      const cursors = messages.length > 0 || !counted.current || lookNow.current
      // Nothing drawn yet and this read would wait on the cursors (three requests in a row, for the proof): the stats
      // alone first (one request, kept out of the proof), and the read with the cursors at once after.
      const quick = cursors && recent.current.length === 0
      const result = await brokerApi.queueSnapshot({ signal: control.signal }, { connection_id: connectionId, topic }, quick ? { cursors: false, messages: [], quick } : { cursors, messages }, confirmed)
      if (control.signal.aborted) return
      if (result.ok && !quick) { counted.current = true; lookNow.current = false }
      if (!result.ok) {
        if (result.code === OPEN_CONFIRM) { setRead({ phase: 'confirm' }); return }
        setRead({ phase: 'error', failure: result })
        // A refusal is said, and tried again at the slow pace: a broker that comes back is noticed.
        timer = window.setTimeout(() => void run(), POLL_MS * 2)
        return
      }
      const now = performance.now()
      const previous = recent.current[recent.current.length - 1] ?? null
      recent.current = [...recent.current, { snapshot: result.data, at: now }].slice(-RECENT_READS)
      setRead({ phase: 'ready', snapshot: result.data, previous: previous?.snapshot ?? null, elapsedMs: previous === null ? 0 : now - previous.at, at: now, recent: recent.current })
      timer = window.setTimeout(() => void run(), quick ? 0 : followed.current.length > 0 ? FOLLOW_MS : POLL_MS)
    }
    const last = recent.current[recent.current.length - 1]
    if (stopped && last !== undefined) timer = window.setTimeout(() => void run(), Math.max(0, last.at + POLL_MS - performance.now()))
    else void run()
    return () => { control.abort(); clearTimeout(timer) }
  }, [connectionId, topic, shown, confirmed, tick, following, pressed])

  return {
    read,
    /** The person accepted the open rule's question. */
    confirm: useCallback(() => setConfirmed(true), []),
    retry: useCallback(() => setTick((n) => n + 1), []),
  }
}
