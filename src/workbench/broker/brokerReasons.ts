import { tOr } from '../lib/i18n'

/**
 * Penguin's Broker refusals by their stable code (src-tauri/src/broker envelope and send codes), in the page's
 * language; null for a code with no words of its own, which then shows in Penguin's own sentence. A code whose words
 * are plain but general (`internal` carries several of Rust's sentences) keeps Rust's own sentence after them
 * (`detail`, its `{detail}` slot).
 */
export function knownReasonWords(code: string | null | undefined, detail = ''): string | null {
  if (!code) return null
  const words = tOr(`broker.refusal.${code}`, '', { detail }).trim()
  return words === '' ? null : words
}
