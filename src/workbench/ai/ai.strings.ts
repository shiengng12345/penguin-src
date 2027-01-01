// The AI bridge's words (confirm dialog, AI permissions, AI activity, network check): the `aiBridge.*` entries of the
// workbench catalogs (lib/i18n/en.ts, zh.ts), one language at a time. A permission row's label is
// `aiBridge.cap.<capability id>`, its hint `aiBridge.capHint.<id>`, a module's name `aiBridge.module.<module>`.
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type AiKey = Exclude<KeysUnder<'aiBridge.'>, `cap.${string}` | `capHint.${string}` | `module.${string}`>

export function a(key: AiKey, params?: Record<string, string | number>): string {
  return tOr(`aiBridge.${key}`, key, params)
}

export const useAiLanguage = useLanguage

/** The label of an operation; its id when the catalog does not know it yet (the coverage check fails then). */
export function capabilityLabel(id: string): { label: string; hint?: string } {
  const label = tOr(`aiBridge.cap.${id}`, '')
  if (label === '') return { label: id }
  const hint = tOr(`aiBridge.capHint.${id}`, '')
  return hint === '' ? { label } : { label, hint }
}

export function moduleLabel(module: string): string {
  return tOr(`aiBridge.module.${module}`, module)
}
