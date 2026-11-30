// What a new Pulsar connection starts with (Settings › Broker › 连接默认值). Its own file: brokerApi reads it, and
// connectionForm.ts imports brokerApi.
import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'

// --- what a new connection starts with (Settings › Broker › 连接默认值) -----------------------------------

export interface ConnectionDefaults {
  tenant: string
  namespace: string
  timeoutMs: number
  tlsVerify: boolean
}

export const BUILT_IN_DEFAULTS: ConnectionDefaults = { tenant: 'public', namespace: 'default', timeoutMs: 10_000, tlsVerify: true }

const DEFAULTS_KEY = 'penguin.broker.connectionDefaults'
// Pulsar's own rule for tenant and namespace names.
const PULSAR_NAME = /^[A-Za-z0-9_.-]{1,64}$/

/** A defaults object that is safe to use, or null. Timeout: 1–120 s. */
export function validDefaults(value: unknown): ConnectionDefaults | null {
  if (typeof value !== 'object' || value === null) return null
  const v = value as Record<string, unknown>
  if (typeof v.tenant !== 'string' || !PULSAR_NAME.test(v.tenant)) return null
  if (typeof v.namespace !== 'string' || !PULSAR_NAME.test(v.namespace)) return null
  if (typeof v.timeoutMs !== 'number' || !Number.isInteger(v.timeoutMs) || v.timeoutMs < 1000 || v.timeoutMs > 120_000) return null
  if (typeof v.tlsVerify !== 'boolean') return null
  return { tenant: v.tenant, namespace: v.namespace, timeoutMs: v.timeoutMs, tlsVerify: v.tlsVerify }
}

export function connectionDefaults(): ConnectionDefaults {
  try {
    return validDefaults(JSON.parse(getPersistedValue(DEFAULTS_KEY) ?? 'null')) ?? BUILT_IN_DEFAULTS
  } catch {
    return BUILT_IN_DEFAULTS
  }
}

/** Saves the defaults; refused (thrown) when they are not valid. */
export function setConnectionDefaults(next: ConnectionDefaults): void {
  const valid = validDefaults(next)
  if (valid === null) throw new Error('Invalid connection defaults')
  setPersistedValue(DEFAULTS_KEY, JSON.stringify(valid))
}
