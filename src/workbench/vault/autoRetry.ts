// The Ops panes read again by themselves once the network may be back. A problem note showing a network problem
// (UNREACHABLE, SASE not connected or still being checked) reads again when the SASE gate opens, the window comes back
// to the front or is shown again, or the browser says it is online; and a few times on a short, growing wait while the
// window is in sight. One place for every pane: the problem note (`ProblemNote`) asks.
import { useEffect, useRef, useSyncExternalStore } from 'react'

import { onGate } from '../ai/aiApi'
import { errorCode } from './opsApi'
import { usePaneShown } from './paneState'

/** Problems a returning network fixes; anything else (a refused key, a bad query, a throttle, SLS or Grafana still on a
 *  query too large: TIMEOUT, a connection that could not be made in time being UNREACHABLE) waits for 重试. */
const NETWORK = new Set(['UNREACHABLE', 'SASE_REQUIRED', 'SASE_CHECKING'])
/** The ones whose sentence turns calm meanwhile; SASE's keep theirs (connecting SASE is the owner's to do). */
const CALM = new Set(['UNREACHABLE'])
/** The wait before each timed read: bounded, then only the events above (or 重试) read again. */
export const RETRY_DELAYS = [2_000, 4_000, 8_000, 16_000, 30_000]
/** A problem after this long with none waiting is a new one: its timed reads start over. Longer than any read takes. */
const QUIET_MS = 180_000

const waiting = new Set<() => void>()
const watchers = new Set<() => void>()
let tries = 0
let timer: ReturnType<typeof setTimeout> | undefined
let quietSince = -Infinity
let lastBack = -Infinity
let gateOpen: boolean | undefined
let unwire: (() => void) | null = null

function setTries(next: number): void {
  tries = next
  for (const watch of watchers) watch()
}

function arm(): void {
  if (timer !== undefined || waiting.size === 0 || tries >= RETRY_DELAYS.length || document.visibilityState === 'hidden') return
  timer = setTimeout(() => {
    timer = undefined
    setTries(tries + 1)
    for (const read of [...waiting]) read()
  }, RETRY_DELAYS[tries])
}

function disarm(): void {
  clearTimeout(timer)
  timer = undefined
}

/** The network may be back: every note waiting reads now, and the timed reads start over. Gives whether it read. */
function networkBack(): boolean {
  const now = performance.now()
  if (now - lastBack < 1_000) return false // focus, visibilitychange and online arrive together: one read
  lastBack = now
  disarm()
  setTries(0)
  for (const read of [...waiting]) read()
  return true
}

function shownAgain(): void {
  if (document.visibilityState === 'hidden') disarm()
  // Shown again within a second of the last read: the timed read that hiding stopped is waited for again.
  else if (!networkBack()) arm()
}

function wire(): void {
  if (unwire) return
  window.addEventListener('focus', networkBack)
  window.addEventListener('online', networkBack)
  document.addEventListener('visibilitychange', shownAgain)
  // Rust sends the gate's status every round: an opening is the first open after one that was not (or the first heard).
  const stop = onGate((status) => {
    const opened = status.open && gateOpen !== true
    gateOpen = status.open
    if (opened) networkBack()
  })
  unwire = () => {
    window.removeEventListener('focus', networkBack)
    window.removeEventListener('online', networkBack)
    document.removeEventListener('visibilitychange', shownAgain)
    void stop.then((off) => off()).catch(() => undefined)
  }
}

/** Back to the start (tests). */
export function resetAutoRetry(): void {
  unwire?.()
  unwire = null
  disarm()
  waiting.clear()
  tries = 0
  quietSince = -Infinity
  lastBack = -Infinity
  gateOpen = undefined
}

const watch = (changed: () => void): (() => void) => {
  watchers.add(changed)
  return () => { watchers.delete(changed) }
}
const triesLeft = (): boolean => tries < RETRY_DELAYS.length

/** Calls `retry` by itself while `error` is a network problem and its page is shown (`retry` must only read). Gives
 *  whether the note should say, calmly, that it is reconnecting: a timed read of its own is still to come. */
export function useAutoRetry(error: unknown, retry: (() => void) | undefined): boolean {
  const shown = usePaneShown()
  const latest = useRef(retry)
  useEffect(() => { latest.current = retry })
  const code = errorCode(error) ?? ''
  const on = NETWORK.has(code) && retry !== undefined && shown
  useEffect(() => {
    if (!on) return
    const read = (): void => latest.current?.()
    wire()
    if (waiting.size === 0 && performance.now() - quietSince > QUIET_MS) setTries(0)
    // Each new problem (a read that failed again) arms the next timed read.
    waiting.add(read)
    arm()
    return () => {
      waiting.delete(read)
      if (waiting.size === 0) {
        quietSince = performance.now()
        disarm()
      }
    }
  }, [on, error])
  const left = useSyncExternalStore(watch, triesLeft)
  return on && left && CALM.has(code)
}
