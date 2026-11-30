// What a stored connection status says, in a word: the same word on Settings › 站点与环境 and in the Broker.
import { s, type SettingsKey } from '../settings/settings.strings'

const STATUS_WORDS: Record<string, SettingsKey> = {
  ok: 'status.ok', credentials_rejected: 'status.credentials_rejected', unreachable: 'status.unreachable', sase_off: 'status.sase_off',
  error: 'status.error', unauthorized: 'status.unauthorized', forbidden: 'status.forbidden', tls_error: 'status.tls_error',
}

/** Anything else (never checked, `unknown`) is "not checked". */
export const statusWord = (status: string | null | undefined): string => s(STATUS_WORDS[status ?? ''] ?? 'status.unchecked')
