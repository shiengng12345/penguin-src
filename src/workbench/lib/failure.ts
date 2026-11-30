// A failure for a person: plain words to show, and the code (with the source's own words) for the tooltip.
import { getLanguage, t } from './i18n'

const REASONS = (): Record<string, string> => ({
  VALIDATION_FAILED: t('error.VALIDATION_FAILED'),
  RESOURCE_UNAVAILABLE: t('error.RESOURCE_UNAVAILABLE'),
  CONFLICT: t('error.CONFLICT'),
  IDEMPOTENCY_CONFLICT: t('error.IDEMPOTENCY_CONFLICT'),
  DEPENDENCY_UNAVAILABLE: t('error.DEPENDENCY_UNAVAILABLE'),
  NETWORK_ERROR: t('error.NETWORK_ERROR'),
  INVALID_RESPONSE: t('error.INVALID_RESPONSE'),
})

// A code the catalogs don't know: Chinese shows the source's own words; English keeps its line, with those words as the detail.
function reasonFor(code: string, message?: string): string {
  const known = REASONS()[code]
  if (known !== undefined) return known
  return getLanguage() === 'en' || !message ? t('error.requestFailed') : message
}

/** Whether this code has words of its own. */
export function hasFailureWords(code: string): boolean {
  return REASONS()[code] !== undefined
}

/** The plain reason to show, and the code and source words for its tooltip. */
export function plainFailure(code: string, message?: string): { text: string; detail: string } {
  return { text: reasonFor(code, message), detail: message ? `${code}: ${message}` : code }
}

/** Split explainFailure()'s text: the words people read, and the code for the tooltip. */
export function splitFailure(text: string): { text: string; detail: string | undefined } {
  const parts = /^(.*?)\s*\(([A-Z][A-Z0-9_]+(?:: .*)?)\)$/s.exec(text)
  if (!parts) return { text, detail: undefined }
  // A refused input: the source's words say what to fix, so they stay on screen.
  const refused = /^VALIDATION_FAILED: (.+)$/s.exec(parts[2]!)
  return { text: refused ? refused[1]! : parts[1]!, detail: parts[2] }
}

/** A plain-language reason for a failure code (the source's message as detail). */
export function explainFailure(code: string, message?: string): string {
  const reason = reasonFor(code, message)
  return message !== undefined && message.length > 0 && message !== reason ? `${reason} (${code}: ${message})` : `${reason} (${code})`
}
