// The 机器人 module's words: the `bots.*` entries of the workbench catalogs (lib/i18n/en.ts, zh.ts).
import { tOr, useLanguage, type KeysUnder } from '../lib/i18n'

export type BotsKey = KeysUnder<'bots.'>

export function b(key: BotsKey, params?: Record<string, string | number>): string {
  return tOr(`bots.${key}`, key, params)
}

export const useBotsLanguage = useLanguage

/** What a command's operation is called, and what it does. */
export const opWord = (op: import('./botsApi').CommandOp): string => b(`op.${op}`) // i18n-ignore: a catalog key
export const opHelp = (op: import('./botsApi').CommandOp): string => b(`op_help.${op}`) // i18n-ignore: a catalog key
