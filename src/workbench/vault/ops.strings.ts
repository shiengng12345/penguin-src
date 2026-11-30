// The Vault module's words (Vault, Argo CD, Jenkins, their credentials): the `ops.*` entries of the workbench
// catalogs (lib/i18n/en.ts, zh.ts), one language at a time.
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type OpsKey = KeysUnder<'ops.'>

export function o(key: OpsKey, params?: Record<string, string | number>): string {
  return tOr(`ops.${key}`, key, params)
}

export const useOpsLanguage = useLanguage
