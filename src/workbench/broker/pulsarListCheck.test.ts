// The Pulsar list's 检测: what one test's answer reads as, and how many tests run at once.
import { describe, expect, it, vi } from 'vitest'

import { CHECK_AT_ONCE, checkOf, forgetPulsarChecks, isFresh, keptCheck, startChecks, type PulsarCheck } from './pulsarListCheck'

const ENVELOPE = { source: 'pulsar-admin-rest' as const, observedAt: '', freshnessMs: 0, warnings: [] }
const endpoint = (ok: boolean, latencyMs: number | null, reason: string | null = null) => ({ path: '/', method: 'GET', status: ok ? 200 : null, ok, latencyMs, reason })

describe('one test, in what the row shows', () => {
  it('a Pulsar that answered: the stored status, and how long the broker took', () => {
    const answer = { ...ENVELOPE, data: { endpoints: { broker_version: endpoint(true, 123) } } }
    expect(checkOf(answer, 'ok', 900, 5)).toEqual({ state: 'done', status: 'ok', ms: 123, reason: null, at: 5 })
  })

  it('with no measured latency the whole test\'s time is shown', () => {
    expect(checkOf({ ...ENVELOPE, data: { endpoints: {} } }, 'ok', 900, 5).ms).toBe(900)
  })

  it('a probe that answered but failed a step says that step\'s reason', () => {
    const answer = { ...ENVELOPE, data: { endpoints: { broker_version: endpoint(true, 4), list_clusters: endpoint(false, null, 'certificate not trusted') } } }
    expect(checkOf(answer, 'tls_error', 900, 5)).toMatchObject({ status: 'tls_error', reason: 'certificate not trusted', ms: null })
  })

  it('a timeout is said as a timeout, not as unreachable', () => {
    const answer = { ...ENVELOPE, error: { code: 'TIMEOUT' as const, message: 'no answer in 10s', retryable: true } }
    expect(checkOf(answer, 'unreachable', 10_000, 5)).toMatchObject({ status: 'timeout', reason: 'no answer in 10s', ms: null })
  })

  it('a step that timed out inside an answered probe is a timeout too (how Rust reports a slow broker)', () => {
    const answer = { ...ENVELOPE, data: { endpoints: { broker_version: endpoint(false, null, 'Timeout') } } }
    expect(checkOf(answer, 'unreachable', 10_000, 5)).toMatchObject({ status: 'timeout', reason: 'Timeout', ms: null })
  })

  it('a refusal keeps the status Rust stored for it', () => {
    const answer = { ...ENVELOPE, error: { code: 'FORBIDDEN' as const, message: 'forbidden', retryable: false } }
    expect(checkOf(answer, 'forbidden', 10, 5)).toMatchObject({ status: 'forbidden', reason: 'forbidden' })
  })

  it('a result is kept for five minutes, a test under way is never repeated', () => {
    const done = { state: 'done' as const, status: 'ok', ms: 1, reason: null, at: 0 }
    expect(isFresh(done, 4 * 60_000)).toBe(true)
    expect(isFresh(done, 6 * 60_000)).toBe(false)
    expect(isFresh({ ...done, state: 'checking' }, 60 * 60_000)).toBe(true)
    expect(isFresh(undefined, 0)).toBe(false)
  })
})

describe('many tests', () => {
  it(`run at most ${CHECK_AT_ONCE} at once, across separate clicks, and each answers on its own`, async () => {
    forgetPulsarChecks()
    let running = 0
    let most = 0
    const finished: string[] = []
    const check = async (id: string): Promise<PulsarCheck> => {
      running += 1
      most = Math.max(most, running)
      await new Promise((resolve) => setTimeout(resolve, Number(id) % 3))
      running -= 1
      finished.push(id)
      return { state: 'done', status: 'ok', ms: 1, reason: null, at: Date.now() }
    }
    startChecks(['1', '2', '3'], check, true)
    startChecks(['3', '4', '5', '6', '7'], check, true)
    await vi.waitFor(() => expect(finished).toHaveLength(7))
    expect(most).toBe(CHECK_AT_ONCE)
    expect([...finished].sort()).toEqual(['1', '2', '3', '4', '5', '6', '7'])
    // Tested a moment ago: opening the page again tests none of them.
    startChecks(['1', '2'], check, false)
    expect(finished).toHaveLength(7)
  })

  it('a test that throws still ends, as 检查出错, never stuck under way', async () => {
    forgetPulsarChecks()
    startChecks(['x'], async () => { throw new Error('boom') }, true)
    expect(keptCheck('x')?.state).toBe('checking')
    await vi.waitFor(() => expect(keptCheck('x')).toMatchObject({ state: 'done', status: 'error', reason: 'Error: boom' }))
  })
})
