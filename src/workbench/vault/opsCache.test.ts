import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const stored = vi.hoisted(() => new Map<string, string>())
vi.mock('@/lib/app-persistence', () => ({
  getPersistedValue: (key: string) => stored.get(key) ?? null,
  setPersistedValue: (key: string, value: string) => { stored.set(key, value) },
  deletePersistedValue: (key: string) => { stored.delete(key) },
}))

import { cached, keep, OPS_CACHE_KEY, resetOpsCache } from './opsCache'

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
