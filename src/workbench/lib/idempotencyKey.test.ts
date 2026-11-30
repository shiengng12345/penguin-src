import { describe, expect, it } from 'vitest'
import { IdempotencyAttempts, isIdempotencyKeyV7, newIdempotencyKey } from './idempotencyKey'

describe('R0-D-02 client idempotency keys', () => {
  it('generates canonical UUIDv7 keys carrying the creation time', () => {
    const now = Date.UTC(2026, 9, 28, 12, 0, 0)
    const key = newIdempotencyKey(now)
    expect(isIdempotencyKeyV7(key)).toBe(true)
    expect(parseInt(key.replace(/-/g, '').slice(0, 12), 16)).toBe(now)
    expect(newIdempotencyKey()).not.toBe(newIdempotencyKey())
    expect(isIdempotencyKeyV7(crypto.randomUUID())).toBe(false)
    expect(isIdempotencyKeyV7('web-environment-dev')).toBe(false)
    expect(isIdempotencyKeyV7(key.toUpperCase())).toBe(false)
  })

  it('reuses the key of a retried request until it settles', () => {
    const attempts = new IdempotencyAttempts()
    const first = attempts.keyFor('environment:p:dev')
    // the first response is lost: the retry carries the same key
    expect(attempts.keyFor('environment:p:dev')).toBe(first)
    expect(attempts.keyFor('environment:p:prod')).not.toBe(first)
    attempts.settle('environment:p:dev')
    expect(attempts.keyFor('environment:p:dev')).not.toBe(first)
  })

})
