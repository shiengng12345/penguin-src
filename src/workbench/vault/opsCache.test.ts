import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stored = vi.hoisted(() => new Map<string, string>())
vi.mock('@/lib/app-persistence', () => ({
  getPersistedValue: (key: string) => stored.get(key) ?? null,
  setPersistedValue: (key: string, value: string) => { stored.set(key, value) },
  deletePersistedValue: (key: string) => { stored.delete(key) },
}))

import { cached, forgetReads, keep, lastRead, OPS_CACHE_KEY, resetOpsCache, SHARED_MAX, sharedBytes, sharedRead } from './opsCache'

describe('what Ops pages showed last', () => {
  beforeEach(() => { stored.clear(); resetOpsCache(); vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('is there at once, and stored one entry per page with a small index, in one burst', () => {
    keep('argo:CP/QAT', [{ name: 'a' }])
    keep('jenkins:x', [{ fullName: 'j' }])
    expect(cached('argo:CP/QAT')?.value).toEqual([{ name: 'a' }])
    expect(stored.size).toBe(0) // not yet: written a moment later
    vi.advanceTimersByTime(1_000)
    expect(JSON.parse(stored.get(`${OPS_CACHE_KEY}/argo:CP/QAT`)!).value).toEqual([{ name: 'a' }])
    expect(Object.keys(JSON.parse(stored.get(OPS_CACHE_KEY)!)).sort()).toEqual(['argo:CP/QAT', 'jenkins:x'])
  })

  it('lets the oldest go beyond 60 pages, deleting what it lets go', () => {
    for (let i = 0; i < 61; i++) { vi.setSystemTime(1_000 + i); keep(`p${i}`, i) }
    vi.advanceTimersByTime(1_000)
    const index = JSON.parse(stored.get(OPS_CACHE_KEY)!) as Record<string, unknown>
    expect(Object.keys(index)).toHaveLength(60)
    expect(index.p0).toBeUndefined()
    expect(stored.has(`${OPS_CACHE_KEY}/p0`)).toBe(false)
    expect(stored.has(`${OPS_CACHE_KEY}/p60`)).toBe(true)
  })
})

describe('reads shared in memory (F6: Grafana\'s chart answers)', () => {
  beforeEach(() => { resetOpsCache(); vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const HOUR = 3_600_000
  const MB = 1024 * 1024

  it('sends the same question once within 5 seconds, and again after', async () => {
    const start = vi.fn(async () => 'answer')
    const first = sharedRead('q', 5_000, HOUR, start, () => true)
    vi.advanceTimersByTime(4_000)
    const second = sharedRead('q', 5_000, HOUR, start, () => true)
    expect(start).toHaveBeenCalledTimes(1)
    expect(second.read).toBe(first.read)
    await first.read
    vi.advanceTimersByTime(1_000)
    const third = sharedRead('q', 5_000, HOUR, start, () => true)
    expect(start).toHaveBeenCalledTimes(2)
    // The last good answer, with when it was read, is there at once for the next asker.
    expect(third.last).toBe('answer')
    expect(third.lastAt).toBe(Date.now() - 1_000)
  })

  it('keeps under its size cap, the least recently used answer dropped first', async () => {
    // Together never over the cap, checked after every answer held.
    const put = async (key: string): Promise<void> => { await sharedRead(key, 5_000, HOUR, async () => key, () => true, false, () => 15 * MB).read; expect(sharedBytes()).toBeLessThanOrEqual(SHARED_MAX) }
    await put('a')
    await put('b')
    // 'a' looked at again: 'b' is now the least recently used.
    expect(lastRead('a', HOUR)?.value).toBe('a')
    await put('c')
    expect(['a', 'b', 'c'].map((key) => lastRead(key, HOUR)?.value)).toEqual(['a', undefined, 'c'])
    await put('d')
    expect(['a', 'c', 'd'].map((key) => lastRead(key, HOUR)?.value)).toEqual([undefined, 'c', 'd'])
  })

  it('forgets what one system read once its credential or address is saved again, and only that system\'s', async () => {
    await sharedRead('grafana:panel:a', 5_000, HOUR, async () => 'chart', () => true).read
    await sharedRead('jenkins:choices:x', 5_000, HOUR, async () => 'list', () => true).read
    forgetReads('grafana:')
    expect(lastRead('grafana:panel:a', HOUR)).toBeUndefined()
    expect(lastRead('jenkins:choices:x', HOUR)?.value).toBe('list')
    // Not shared either: the next asker reads again.
    const start = vi.fn(async () => 'new')
    sharedRead('grafana:panel:a', 5_000, HOUR, start, () => true)
    expect(start).toHaveBeenCalledTimes(1)
  })

  it('holds a failed or partial answer for no one, keeping the last good one; each answer for its own time', async () => {
    let next: Promise<string> = Promise.resolve('good')
    const ask = (): { last?: string; read: Promise<string> } => sharedRead('g', 5_000, HOUR, () => next, (v) => v === 'good')
    await ask().read
    vi.advanceTimersByTime(6_000)
    next = Promise.resolve('partial')
    await ask().read
    // Not shared on: the next asker reads again, and still sees the last good answer.
    next = Promise.resolve('good')
    expect(ask().last).toBe('good')
    // Another reader keeping its answers 10 minutes does not drop this hour-long one.
    vi.advanceTimersByTime(20 * 60_000)
    sharedRead('jenkins', 5_000, 10 * 60_000, async () => 1, () => true)
    expect(lastRead('g', HOUR)?.value).toBe('good')
    vi.advanceTimersByTime(HOUR)
    expect(lastRead('g', HOUR)).toBeUndefined()
  })
})
