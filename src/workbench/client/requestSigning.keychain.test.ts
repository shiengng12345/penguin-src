import { beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as Array<{ cmd: string; args: Record<string, unknown> }>)
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    calls.push({ cmd, args })
    const { keys } = args.request as { keys: Array<{ key: string }> }
    if (keys.some(({ key }) => !/^[0-9a-f]{64}$/.test(key))) throw new Error('the signing key must be 64 lowercase hex characters')
    return null
  }),
}))

import { keysIntoKeychain, SIGNING_KEY_SET } from './requestSigning'

const KEY = '0123456789abcdef'.repeat(4)

// The old environment manager (src/components/environment/EnvManager.tsx) saves through this, for one environment.
describe('keysIntoKeychain', () => {
  beforeEach(() => { calls.length = 0 })

  it('sends every typed key once, for the environment given, and keeps only the marker', async () => {
    const kept = await keysIntoKeychain(['env-1'], [{ key: 'URL', value: 'u' }, { key: 'HMAC_PAY_KEY', value: KEY }, { key: 'HMAC_OLD_KEY', value: SIGNING_KEY_SET }, { key: 'HMAC_BLANK_KEY', value: ' ' }])
    expect(kept).toEqual([{ key: 'URL', value: 'u' }, { key: 'HMAC_PAY_KEY', value: SIGNING_KEY_SET }, { key: 'HMAC_OLD_KEY', value: SIGNING_KEY_SET }, { key: 'HMAC_BLANK_KEY', value: ' ' }])
    expect(calls).toEqual([{ cmd: 'signing_write_identity', args: { request: { envIds: ['env-1'], service: null, keys: [{ variable: 'HMAC_PAY_KEY', key: KEY }] } } }])
    expect(JSON.stringify(kept)).not.toContain(KEY)
  })

  it('throws the keychain\'s refusal, and makes no call when there is no typed key', async () => {
    await expect(keysIntoKeychain(['env-1'], [{ key: 'HMAC_PAY_KEY', value: 'plain-but-bad' }])).rejects.toThrow('64 lowercase hex')
    calls.length = 0
    expect(await keysIntoKeychain(['env-1'], [{ key: 'TOKEN', value: 't' }])).toEqual([{ key: 'TOKEN', value: 't' }])
    expect(calls).toEqual([])
  })
})
