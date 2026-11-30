// Request signing (HMAC) for native gRPC calls: where an identity's key is kept and how a send names it.
// The key is kept by Rust (src-tauri/src/client_signing.rs, in Penguin's own store on this machine), under the stored
// environment (one per protocol list) that holds it; that environment's value for the key's variable is the marker
// SIGNING_KEY_SET, never the key. The page sends a key when it is saved (signing_write_identity); only the owner's own
// pages read one back, to show it (signing_key_value). No AI tool returns a key. A signed call names the key by
// environment and variable, and Rust hands it to the sidecar on stdin.
import { invoke } from '@tauri-apps/api/core'

/** What an environment holds where its key is kept in the keychain (the same text as Rust's KEY_SET_MARKER). */
export const SIGNING_KEY_SET = "(set: in this machine's keychain)" // i18n-ignore: a stored value, the same in every language

const KEY_VARIABLE = /^(?:HMAC_[A-Za-z0-9_]+_KEY|[A-Za-z0-9_]+_HMAC_KEY)$/i

/** `HMAC_<ALIAS>_KEY`, or an older setup's `<PREFIX>_HMAC_KEY`: a variable whose value is a signing key. */
export function isSigningKeyVariable(name: string): boolean {
  return KEY_VARIABLE.test(name)
}

/** What a signed native gRPC call sends to Rust: names only. */
export interface SigningReference {
  /** The service name, resolved in the selected environment. */
  service: string
  /** The stored environment whose value of `variable` is SIGNING_KEY_SET; null when no environment defines it. */
  envId: string | null
  variable: string | null
}

/** Keeps one identity's key in the keychain, for each stored environment given. Refused (with the reason) when invalid. */
export async function writeSigningKey(envIds: readonly string[], variable: string, service: string | null, key: string): Promise<void> {
  await writeSigningKeys(envIds, [{ variable, key }], service)
}

/**
 * Keeps several keys in the keychain, for each stored environment given: all of them or none (Rust puts back what a
 * refused write already changed). Refused, with the reason, when any key is invalid.
 */
export async function writeSigningKeys(envIds: readonly string[], keys: ReadonlyArray<{ variable: string; key: string }>, service: string | null = null): Promise<void> {
  await invoke('signing_write_identity', { request: { envIds, service, keys } })
}

/**
 * A stored environment's variables as they may be kept: every signing key typed as a value goes to the keychain for
 * `envIds` (all at once, or none), and the value becomes SIGNING_KEY_SET. Throws the keychain's refusal.
 */
export async function keysIntoKeychain<T extends { key: string; value: string }>(envIds: readonly string[], variables: readonly T[]): Promise<T[]> {
  // A plain-text key already there moves too, the first time its environment is saved.
  const typed = (variable: T): boolean => isSigningKeyVariable(variable.key) && variable.value.trim() !== '' && variable.value !== SIGNING_KEY_SET
  const keys = variables.filter(typed).map((variable) => ({ variable: variable.key, key: variable.value }))
  if (keys.length > 0) await writeSigningKeys(envIds, keys)
  return variables.map((variable) => (typed(variable) ? { ...variable, value: SIGNING_KEY_SET } : variable))
}

/** Whether the keychain holds the key for this stored environment and variable. */
export async function signingKeyStatus(envId: string, variable: string): Promise<boolean> {
  return invoke<boolean>('signing_key_status', { envId, variable })
}

/** The stored key itself (null: none kept), for the owner's own pages that show it. No AI tool reads one back. */
export async function signingKeyValue(envId: string, variable: string): Promise<string | null> {
  return invoke<string | null>('signing_key_value', { envId, variable })
}

/** Takes the key out of the keychain (deleting what is not there is no error). */
export async function deleteSigningKey(envId: string, variable: string): Promise<void> {
  await invoke('signing_delete', { envId, variable })
}
