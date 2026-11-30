/**
 * Every idempotency key is generated here, once per logical request, as a
 * UUIDv7 (RFC 9562) in canonical lowercase form, and every retry of that
 * request reuses it.
 */
export function newIdempotencyKey(nowMs: number = Date.now()): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('A secure random source is required to create an idempotency key.')
  }
  const bytes = new Uint8Array(16)
  cryptoApi.getRandomValues(bytes)
  let time = Math.floor(nowMs)
  for (let index = 5; index >= 0; index -= 1) {
    bytes[index] = time % 256
    time = Math.floor(time / 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

export function isIdempotencyKeyV7(value: string): boolean {
  return UUID_V7.test(value)
}

/**
 * Retry state: one key per logical request identity, kept until the request
 * settles (`settle`), so a retry after a lost response reuses it and gets the
 * stored result; a different request gets a new key.
 */
export class IdempotencyAttempts {
  private readonly keys = new Map<string, string>()

  keyFor(identity: string): string {
    const existing = this.keys.get(identity)
    if (existing !== undefined) return existing
    const key = newIdempotencyKey()
    this.keys.set(identity, key)
    return key
  }

  settle(identity: string): void {
    this.keys.delete(identity)
  }
}
