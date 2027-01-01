// The Ops panes read again by themselves once the network may be back. A problem note showing a network problem
// (UNREACHABLE, or the network check finds the service down) reads again when a service comes back, the window comes back
// to the front or is shown again, or the browser says it is online; and a few times on a short, growing wait while the
// window is in sight. One place for every pane: the problem note (`ProblemNote`) asks.
import { useEffect, useRef, useSyncExternalStore } from 'react'

import { onNetwork } from '../ai/aiApi'
import { errorCode } from './opsApi'
import { usePaneShown } from './paneState'

/** Problems a returning network fixes; anything else (a refused key, a bad query, a throttle, SLS or Grafana still on a
 *  query too large: TIMEOUT, a connection that could not be made in time being UNREACHABLE) waits for 重试. */
const NETWORK = new Set(['UNREACHABLE', 'NETWORK_DOWN'])
/** The ones whose sentence turns calm meanwhile; NETWORK_DOWN keeps its own (it says which service and why). */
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
let lastUp: number | undefined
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
  // Rust sends the network check every round: reads again when a service comes back (more up than the last round, or
  // any up in the first one heard).
  const stop = onNetwork((status) => {
    const back = lastUp === undefined ? status.up > 0 : status.up > lastUp
    lastUp = status.up
    if (back) networkBack()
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
  lastUp = undefined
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

/** SLS refusals that heal by themselves (owner 2026-12-30: right after a restart SLS refused the role for a while, then
 *  read fine): the role not allowed, refused with no reason, its temporary key not taken. A bad query, a wrong AccessKey
 *  or a sign-in that ran out never heal by waiting: they are said at once. */
const HEALS = new Set(['ROLE_DENIED', 'ROLE_REFUSED', 'IDAAS_STS_REJECTED'])
/** The wait before each quiet read again of a refusal (≈2 min in all); a refusal after the last is said. */
export const REFUSAL_DELAYS: readonly number[] = [2_000, 5_000, 15_000, 30_000, 30_000, 30_000]
let refusalDelays = REFUSAL_DELAYS
/** Tests about the refusal that is finally said: no waiting (none given: the real waits). */
export function setRefusalDelaysForTests(delays: readonly number[] = REFUSAL_DELAYS): void { refusalDelays = delays }

/** Reads; while SLS refuses (thrown, or carried in the answer: `refusal`, the chart's `chartDenied`) reads again quietly
 *  after each wait, saying `waiting(true)` meanwhile. Gives what the last read gave. `stale`: a newer read (the owner's
 *  search, 重试, another role) took its place; it stops and says nothing more. */
export async function retryRefused<T>(read: () => Promise<T>, opts: { stale(): boolean; waiting(on: boolean): void; refusal?(value: T): unknown }): Promise<T> {
  for (let tries = 0; ; tries++) {
    const answer = await read().then((value) => ({ ok: true as const, value, refused: opts.refusal?.(value) }), (error: unknown) => ({ ok: false as const, error, refused: error }))
    const again = tries < refusalDelays.length && HEALS.has(errorCode(answer.refused) ?? '')
    if (!again || opts.stale()) {
      if (!opts.stale()) opts.waiting(false)
      if (answer.ok) return answer.value
      throw answer.error
    }
    opts.waiting(true)
    await new Promise((done) => setTimeout(done, refusalDelays[tries]))
    // Replaced while waiting: its answer is not wanted (the caller drops it), so nothing is read again.
    if (opts.stale()) {
      if (answer.ok) return answer.value
      throw answer.error
    }
  }
}
