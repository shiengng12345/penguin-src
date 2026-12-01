// 结构对比: the engine's report (src-tauri/src/config_structure, serde camelCase) and the commands that pick, read and
// save. Every command takes its arguments at the top level; an error is a plain "CODE: English text".
import { invoke } from '@tauri-apps/api/core'

import { o, type OpsKey } from '../ops.strings'
import type { StructureMark } from '../opsLocal'

/** How the export folder is laid out (Report.layout), not the page's 样子. */
export type ExportShape = 'sites' | 'site' | 'namespace'
export type KeyKind = 'string' | 'list' | 'object'
export interface StructureIgnored { site?: string; service: string; path?: string[] }
export interface Gap { path: string[]; wholeBlock: boolean; keyCount: number }
/** `fill` only on the missing side: the service's 补齐 JSON, values empty. */
export interface ServiceGap { service: string; wholeService: boolean; keyCount: number; items: Gap[]; fill?: Record<string, unknown> }
export interface IdKey { service: string; path: string[]; baseHas: boolean }
export interface SiteReport { site: string; missingTotal: number; missing: ServiceGap[]; ignoredTotal: number; extraTotal: number; extra: ServiceGap[]; idKeyed: IdKey[] }
export interface ServiceCount { service: string; counts: Record<string, number | null> }
export interface SitedKey { path: string[]; sites: string[] }
export interface NearDuplicate { service: string; keys: SitedKey[] }
export interface ShapeDifference { service: string; path: string[]; kinds: Record<string, KeyKind> }
export interface NamespaceReport { namespace: string; sites: string[]; basePresent: boolean; keyCounts: ServiceCount[]; totals: Record<string, number>; siteReports: SiteReport[]; nearDuplicates: NearDuplicate[]; shapeDifferences: ShapeDifference[] }
export interface RenameHint { folder: string; maybeSite: string }
export interface StructureReport { layout: ExportShape; sites: string[]; namespaces: string[]; base: string; baseChosen: boolean; baseNote: string | null; renameHints: RenameHint[]; reports: NamespaceReport[] }
export interface StructureRequest { path: string; base?: string; aliases: Record<string, string>; ignored: StructureIgnored[] | StructureMark[] }

/** The owner's folder (or .zip) from the system picker; null when cancelled. */
export const pickExport = (zip: boolean): Promise<string | null> => invoke<string | null>('config_structure_pick', { zip })

export const loadReport = (req: StructureRequest): Promise<StructureReport> =>
  invoke<StructureReport>('config_structure_report', { path: req.path, base: req.base, aliases: req.aliases, ignored: req.ignored })

/** Saves where the owner chose in the system save dialog; the path, or null when cancelled (nothing written). */
export const saveText = (defaultName: string, kind: 'md' | 'html', text: string): Promise<string | null> =>
  invoke<string | null>('config_structure_save_text', { defaultName, kind, text })

/** One JSON per service, only the missing keys, values empty (Rust recomputes them); null when cancelled. */
export const saveFill = (req: StructureRequest, site: string, defaultName: string): Promise<{ dir: string; files: number } | null> =>
  invoke<{ dir: string; files: number } | null>('config_structure_save_fill', { path: req.path, base: req.base, aliases: req.aliases, ignored: req.ignored, site, defaultName })

/** The system print panel (its PDF menu saves a PDF where the owner picks). */
export const printReport = (): Promise<void> => invoke('config_structure_print')

const ERRORS: Record<string, OpsKey> = {
  BAD_PATH: 'structure.err_bad_path', SYMLINK: 'structure.err_symlink', BAD_ZIP: 'structure.err_bad_zip', BAD_NAME: 'structure.err_bad_name',
  READ_FAILED: 'structure.err_read_failed', NO_EXPORT: 'structure.err_no_export', LAYOUT_AMBIGUOUS: 'structure.err_layout_ambiguous',
  NOT_KEYS_ONLY: 'structure.err_not_keys_only', NOT_OBJECT: 'structure.err_not_object', BAD_JSON: 'structure.err_bad_json',
  DUPLICATE_KEY: 'structure.err_duplicate_key', TOO_DEEP: 'structure.err_too_deep', TOO_MANY_KEYS: 'structure.err_too_many_keys',
  TOO_MANY_ENTRIES: 'structure.err_too_many_entries', TOO_MANY_FILES: 'structure.err_too_many_files', FILE_TOO_LARGE: 'structure.err_file_too_large',
  TOO_LARGE: 'structure.err_too_large', SAVE_TOO_LARGE: 'structure.err_save_too_large', ALIAS_CONFLICT: 'structure.err_alias_conflict', UNKNOWN_BASE: 'structure.err_unknown_base',
  INTERNAL: 'structure.err_internal', EXISTS: 'structure.err_exists', UNKNOWN_SITE: 'structure.err_unknown_site',
  NOTHING_MISSING: 'structure.err_nothing_missing', WRITE_FAILED: 'structure.err_write_failed', PRINT_FAILED: 'structure.err_print_failed',
}

/** The code of an engine error ("CODE: text"), or null. */
export const errorCode = (e: unknown): string | null => /^([A-Z_]+): /.exec(String(e instanceof Error ? e.message : e))?.[1] ?? null

/** The sentence for an engine error: its translation when the code is known, else the text as it came. */
export function errorOf(e: unknown): string {
  const text = String(e instanceof Error ? e.message : e)
  const key = ERRORS[errorCode(e) ?? '']
  return key ? o(key) : text
}
