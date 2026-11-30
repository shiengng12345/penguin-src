// 导出全部设置 / 导入全部设置: Penguin's settings in one file, made and read by Rust (src-tauri/src/settings_transfer.rs).
// Settings only: user name, theme, language, history and other personal things are never in it, and an import never
// changes them. The owner can untick areas and credentials before exporting.
// The file holds passwords and tokens in plain text (the owner's choice); Rust writes it readable by the owner only.
// An import replaces what Penguin has, after Rust backed it up; `undoImport` puts that backup back. Rust opens the
// native file dialogs itself (the page never names a path). The preview sets each thing of the file next to the same
// thing here, values in full (the owner's decision: stored values are shown), and the owner picks a side of each.
import { invoke } from '@tauri-apps/api/core'

import { restStoreSettled } from '@/components/rest/rest-store'
import type { Perm } from '../ai/aiApi'
import { environmentListsSettled } from '../client/penguinClientApi'

export const EXPORT_KIND = 'penguin-settings'

/** How many of each thing a file holds (only the areas it replaces). */
export type SettingsCounts = Record<string, number>

export interface AiAllow { module: string; op: string; site: string; env: string }

/** An AI limit the import loosens while the AI still may not run it unasked (Rust `AiLoosened`): `now` → `after`;
 *  `denyDropped`: the owner's own 禁止 there goes, even when the default still refuses. */
export interface AiLoosened extends AiAllow { now: Perm; after: Perm; denyDropped: boolean }

export interface SaseChange { rangesAdded: string[]; rangesRemoved: string[]; targetsAdded: string[]; targetsRemoved: string[]; wide: boolean }

export interface ImportPreview {
  version: number
  exportedAt: number | null
  appVersion: string | null
  counts: SettingsCounts
  /** This machine's count of each area the file has: what the import replaces (none of an area: emptied here). */
  local: SettingsCounts
  /** Each operation the AI runs without asking after the import and does not now; `site` / `env` empty: everywhere. */
  aiAllows: AiAllow[]
  /** Every other place where the AI's limit gets looser (none of them ends in Allow: those are `aiAllows`). */
  aiLoosened: AiLoosened[]
  /** How the file changes the SASE check (null: not at all); `wide`: its ranges are far larger than a company network. */
  sase: SaseChange | null
  /** SHA-256 of the file as previewed: the import refuses the file if it changed since. */
  digest: string
  /** Each thing of the file next to the same thing here (Rust `settings_compare`); none for a v2 file, which merges. */
  items: CompareItem[]
}

export type CompareSide = 'here' | 'file'
export type CompareState = 'same' | 'differs' | 'onlyHere' | 'onlyFile'
/** One line of a side: `key` a field the page words (`vaultUrl`, `vault.secret`) or a variable / header name. */
export interface CompareLine { key: string; text: string }
export interface CompareItem {
  id: string
  /** The export area it is in (`EXPORT_AREAS`). */
  area: string
  label: string
  state: CompareState
  here: CompareLine[] | null
  file: CompareLine[] | null
}

/** Not picked: what differs or only the file has comes from the file; what only this machine has stays. */
export const defaultSide = (item: CompareItem): CompareSide => (item.state === 'onlyHere' ? 'here' : 'file')

/** Something an import left out; the page says it in the owner's language. */
export type ImportWarning =
  | { kind: 'aiUnknownOp'; module: string; op: string }
  | { kind: 'aiRejected'; module: string; op: string; site: string; env: string }
  | { kind: 'bindingFailed'; connection: string; site: string; env: string }
  | { kind: 'signingKeysNotMoved' }
  | { kind: 'addressKept'; system: 'vault' | 'argocd' | 'client'; site: string; env: string }
  | { kind: 'slsLogstoresLeft'; site: string; env: string; left: number }

export interface ImportResult {
  counts: SettingsCounts
  warnings: ImportWarning[]
  /** The backup taken before the import (none after an undo). */
  backupId: string | null
  /** Set by the page when this is the result of 撤销导入. */
  undone?: boolean
}

export interface ImportBackup {
  id: string
  at: number
}

/** `penguin-全部设置-含密码-YYYY-MM-DD.json`, today in local time. */
export function exportFileName(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `penguin-全部设置-含密码-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.json`
}

/** The areas an export can carry (Rust `settings_transfer::CHOICES`). One left out, an import leaves as it is. */
// `bots`: the bots with their credentials (App Secrets, signing secrets) and the message templates, one area.
export const EXPORT_AREAS = ['sites', 'client', 'rest', 'broker', 'ai', 'sase', 'bots'] as const
export type ExportArea = (typeof EXPORT_AREAS)[number]

/** The credentials, by system. `area`: it goes out with that area only (a Vault / Argo CD credential is kept by its
 *  site × environment, a Jenkins or Grafana one by its address, which is in 站点与环境). Left out, an import keeps the
 *  importer's own Vault / Argo CD / Jenkins / Grafana / SLS credentials (bound to their address); the importer enters the others again. */
export const EXPORT_CREDENTIALS = [
  { id: 'vault', area: 'sites' },
  { id: 'argocd', area: 'sites' },
  { id: 'jenkins', area: 'sites' },
  { id: 'grafana', area: 'sites' },
  { id: 'sls', area: 'sites' },
  { id: 'pulsarTokens', area: 'broker' },
  { id: 'restSecrets', area: 'rest' },
  { id: 'signingKeys', area: 'client' },
  { id: 'clientSecrets', area: 'client' },
] as const satisfies ReadonlyArray<{ id: string; area?: ExportArea }>
export type ExportChoice = ExportArea | (typeof EXPORT_CREDENTIALS)[number]['id']

/** Rust asks where to save, then writes the file (0600) without what the owner unticked (`leftOut`). Null: the
 *  owner closed the dialog. */
export const exportAllSettings = (leftOut: readonly ExportChoice[] = []): Promise<SettingsCounts | null> =>
  invoke<SettingsCounts | null>('settings_export_all', { defaultName: exportFileName(), leftOut: [...leftOut] })

/** Rust asks for a file and reads what it holds; nothing is written. Null: the owner closed the dialog. */
/** The settings as the export file would hold them, for the owner to copy (plaintext secrets included). */
export const exportSettingsText = (leftOut: readonly ExportChoice[] = []): Promise<{ counts: SettingsCounts; text: string }> =>
  invoke<{ counts: SettingsCounts; text: string }>('settings_export_text', { leftOut: [...leftOut] })

/** Pasted settings, previewed; `applyImportFile` then imports that text in place of a file. */
export const previewPastedSettings = (text: string): Promise<ImportPreview> => invoke<ImportPreview>('settings_import_preview_text', { text })

export async function pickImportFile(): Promise<{ preview: ImportPreview } | null> {
  const preview = await invoke<ImportPreview | null>('settings_import_preview')
  return preview ? { preview } : null
}

/** This window's queued Client list and REST writes land first: one landing after Rust replaced the data would put
 *  the old lists back, and (its credentials differing) drop the backup 撤销导入 needs. sites_prepare waits the same. */
const settled = (): Promise<unknown> => Promise.all([environmentListsSettled(), restStoreSettled()])

/** An import or undo is replacing the settings: from its start until the page reloads (or it failed). An AI change
 *  this window would apply now is refused: it would write this window's copy, read before the import, over what the
 *  import wrote (aiSettingsApply.ts `answer`). Rust refuses the AI calls themselves meanwhile. */
let replacing = false
export const settingsReplacing = (): boolean => replacing

async function replacingWith<T>(run: () => Promise<T>): Promise<T> {
  replacing = true
  try {
    await settled()
    // Kept on success: the page reloads next, and nothing may write the old copy back before it does.
    return await run()
  } catch (error) {
    replacing = false
    throw error
  }
}

/** Imports the file the owner picked, only while it is still what `preview` showed (Rust compares `digest`). `picks`:
 *  the side of each compared item; without it the whole file replaces what it holds. */
export const applyImportFile = (preview: ImportPreview, picks?: Record<string, CompareSide>): Promise<ImportResult> =>
  replacingWith(() => invoke<ImportResult>('settings_import_apply', { digest: preview.digest, picks: picks ?? null }))

export const undoImport = (backupId: string): Promise<ImportResult> =>
  replacingWith(() => invoke<ImportResult>('settings_import_undo', { backupId }))

/** For tests: no import under way. */
export function resetReplacingForTests(): void {
  replacing = false
}

export const latestImportBackup = (): Promise<ImportBackup | null> => invoke<ImportBackup | null>('settings_import_backup_latest')

export type TransferError = 'NEWER_VERSION' | 'NOT_SETTINGS_FILE' | 'IMPORT_FAILED_RESTORED' | 'IMPORT_FAILED' | 'UNDO_GONE'

/** The kind of a refusal Rust explains with a code at the start of its message. */
export function transferError(error: unknown): TransferError | null {
  const text = error instanceof Error ? error.message : String(error)
  const code = /^(NEWER_VERSION|NOT_SETTINGS_FILE|IMPORT_FAILED_RESTORED|IMPORT_FAILED|UNDO_GONE):/.exec(text)?.[1]
  return (code as TransferError | undefined) ?? null
}

const RESULT_KEY = 'penguin.settings-import-result'

/** Kept across the reload that follows an import, shown once after it. Storage may be unavailable: then it is not. */
export function keepImportResult(result: ImportResult): void {
  try { sessionStorage.setItem(RESULT_KEY, JSON.stringify(result)) } catch { /* shown without it: nothing lost */ }
}

export function takeImportResult(): ImportResult | null {
  try {
    const raw = sessionStorage.getItem(RESULT_KEY)
    sessionStorage.removeItem(RESULT_KEY)
    return raw ? (JSON.parse(raw) as ImportResult) : null
  } catch { return null }
}

const FAILURE_KEY = 'penguin.settings-import-failure'

/** An import or undo that stopped half-way (IMPORT_FAILED), kept across the reload that makes every page read what
 * the database now holds. `undo`: it came from 撤销导入. */
export function keepImportFailure(error: unknown, undo: boolean): void {
  const message = error instanceof Error ? error.message : String(error)
  try { sessionStorage.setItem(FAILURE_KEY, JSON.stringify({ message, undo })) } catch { /* shown without it: nothing lost */ }
}

export function takeImportFailure(): { message: string; undo: boolean } | null {
  try {
    const raw = sessionStorage.getItem(FAILURE_KEY)
    sessionStorage.removeItem(FAILURE_KEY)
    return raw ? (JSON.parse(raw) as { message: string; undo: boolean }) : null
  } catch { return null }
}

/** Every page reads its settings again: the import changed them underneath. */
export function reloadPenguin(): void {
  window.location.reload()
}
