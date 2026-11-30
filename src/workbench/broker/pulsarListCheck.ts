// The Pulsar list's 检测: the same read-only test as a Pulsar's settings and the AI's broker_test_connection (Rust
// `broker_test_connection` only connects and reads the broker's version and clusters; it never sends or changes).
import { useEffect, useRef, useState } from 'react'
import type { ResultEnvelope } from '@penguin/broker-contracts'

/** One row's latest test. `status`: the stored word (`ok`, `unreachable`, …), or `timeout` / `error` (no answer at all). */
export interface PulsarCheck { state: 'checking' | 'done'; status: string; ms: number | null; reason: string | null; at: number }

export const CHECK_AT_ONCE = 4
const FRESH_MS = 5 * 60_000

type ProbeAnswer = Pick<ResultEnvelope<{ endpoints: Record<string, { ok: boolean; latencyMs: number | null; reason: string | null }> }>, 'data' | 'error'>

/** `lastStatus`: what Rust stored for this test; `elapsedMs`: the whole test, shown when the broker's own latency is not. */
export function checkOf(answer: ProbeAnswer, lastStatus: string, elapsedMs: number, at: number): PulsarCheck {
  if (answer.error !== undefined) {
    return { state: 'done', status: answer.error.code === 'TIMEOUT' ? 'timeout' : lastStatus, ms: null, reason: answer.error.message, at }
  }
  const endpoints = Object.values(answer.data?.endpoints ?? {})
  const failed = endpoints.find((one) => !one.ok)
  const ms = lastStatus === 'ok' ? answer.data?.endpoints.broker_version?.latencyMs ?? elapsedMs : null
  // Rust records a step that timed out as that step's reason (capability.rs `BrokerErrorCode::Timeout => "Timeout"`).
  const status = lastStatus !== 'ok' && failed?.reason === 'Timeout' ? 'timeout' : lastStatus
  return { state: 'done', status, ms, reason: failed?.reason ?? null, at }
}

export const isFresh = (check: PulsarCheck | undefined, now: number): boolean =>
  check !== undefined && (check.state === 'checking' || now - check.at < FRESH_MS)

// One queue for the whole app, so the cap holds across clicks and a page opened again mid-test still hears the answers.
// shortcut: kept for this app session only (a restart tests again once), fine while the list is the only reader.
const kept = new Map<string, PulsarCheck>()
const waiting: Array<{ id: string; check: (id: string) => Promise<PulsarCheck> }> = []
/** `answered`: a test ended (the list is re-read), not merely queued. */
const listeners = new Set<(answered: boolean) => void>()
let running = 0
let generation = 0
export const keptCheck = (id: string): PulsarCheck | undefined => kept.get(id)

/** Forgets every kept result, or one Pulsar's (tested again elsewhere, so the list's is old). */
export function forgetPulsarChecks(id?: string): void {
  if (id === undefined) { kept.clear(); waiting.length = 0; running = 0; generation += 1 } else if (kept.get(id)?.state === 'done') kept.delete(id)
}

function pump(): void {
  while (running < CHECK_AT_ONCE && waiting.length > 0) {
    const { id, check } = waiting.shift()!
    running += 1
    const mine = generation
    void check(id)
      .catch((error: unknown): PulsarCheck => ({ state: 'done', status: 'error', ms: null, reason: String(error), at: Date.now() }))
      .then((result) => {
        if (mine !== generation) return
        kept.set(id, result)
        running -= 1
        for (const listener of listeners) listener(true)
        pump()
      })
  }
}

/** Queues a test of each Pulsar not under test (and, unless `force`, not tested in the last five minutes). */
export function startChecks(ids: readonly string[], check: (id: string) => Promise<PulsarCheck>, force: boolean): void {
  const now = Date.now()
  for (const id of ids) {
    const before = kept.get(id)
    if (before?.state === 'checking' || (!force && isFresh(before, now))) continue
    kept.set(id, { state: 'checking', status: before?.status ?? '', ms: null, reason: null, at: now })
    waiting.push({ id, check })
  }
  for (const listener of listeners) listener(false)
  pump()
}

/**
 * The list's tests. `ids`: the Pulsars that may be tested, null until the list is read; they are tested once when the
 * page opens unless tested in the last five minutes, never on a timer. `done` runs as each answers, to re-read the list.
 */
export function usePulsarChecks(ids: readonly string[] | null, check: (id: string) => Promise<PulsarCheck>, done: () => void) {
  const [, setVersion] = useState(0)
  const opened = useRef(false)
  const latestDone = useRef(done)
  latestDone.current = done
  useEffect(() => {
    const listener = (answered: boolean): void => { setVersion((value) => value + 1); if (answered) latestDone.current() }
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])
  useEffect(() => {
    if (ids === null || opened.current) return
    opened.current = true
    startChecks(ids, check, false)
  })
  return { checkOf: keptCheck, check: (wanted: readonly string[]) => startChecks(wanted, check, true) }
}
