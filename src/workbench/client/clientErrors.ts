import { t } from '../lib/i18n'
// What a refused call says in the status line: a plain sentence for what a user can trigger by normal use. The code
// and the call's own words stay in the status line's tooltip (`errorDetails`).

export const pickFirst = (): string => t('client.pickFirst')

/** The adapter's codes (penguinClientApi.ts) a person can meet by normal use. */
const CODES: Readonly<Record<string, () => string>> = {
  NETWORK_ERROR: () => t('client.err.network'),
  CONFLICT: () => t('client.err.changed'),
  SIGNING_GRPC_ONLY: () => t('hmac.grpcOnly'),
  BAD_URL: () => t('client.err.badUrl'),
}

export function plainError(failure: { code: string; message: string }): string {
  const known = CODES[failure.code]
  if (known) return known()
  // Anything else: the call's own sentence, without the code.
  const text = failure.message.trim()
  if (!text) return t('client.err.failed', { code: failure.code })
  return `${text[0]!.toUpperCase()}${text.slice(1)}${/[.!?。！？]$/.test(text) ? '' : '.'}`
}

/** A refused install, as the Install packages dialog says it. */
export function plainInstallError(failure: { code: string; message: string }): string {
  return failure.code === 'RESOURCE_UNAVAILABLE' ? t('client.err.notFound') : plainError(failure)
}

export function errorDetails(failure: { code: string; message: string }): string {
  return `${failure.code}: ${failure.message}`
}
