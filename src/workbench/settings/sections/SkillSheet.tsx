// Settings › AI 接入 › Penguin Skill (owner 2026-12-01, mock A): one row per skill folder the AI tools read — Claude
// Code's, and the one Codex and Gemini CLI share — with what is installed and a button to install or uninstall. Only the
// owner does either (no AI tool can); installed ones are refreshed by Penguin itself after an update (penguin_skill.rs).
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { BookOpenCheck } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, StatusPill, TEXT_BUTTON, notify } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { ErrorNote } from '../parts'
import { s } from '../settings.strings'

export interface SkillRow {
  client: string; label: string; path: string; clientDetected: boolean; installed: boolean; installedVersion: string | null; bundledVersion: string
  outOfDate: boolean; modifiedFiles: string[]; missingFiles: string[]; conflict: boolean; uninstalledByUser: boolean
}

/** `2.0.0+3f9a…` → `2.0.0`: the app version it came with. */
const versionOf = (v: string | null): string => (v ?? '').split('+')[0] ?? ''

export function SkillSheet(): ReactElement {
  const [rows, setRows] = useState<SkillRow[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [asking, setAsking] = useState<SkillRow | null>(null)
  const read = useCallback(() => invoke<SkillRow[]>('penguin_skill_status').then(setRows, setError), [])
  useEffect(() => { void read() }, [read])
  const install = async (row: SkillRow, overwrite = false): Promise<void> => {
    // Files there that Penguin did not write (edited, or another skill): asked first, never replaced silently.
    if (!overwrite && (row.modifiedFiles.length > 0 || row.conflict)) { setAsking(row); return }
    setBusy(row.client); setError(null)
    try { await invoke('penguin_skill_install', { client: row.client, overwriteModified: overwrite }) } catch (failure) { setError(failure) }
    setBusy(null); setAsking(null)
    void read()
  }
  const uninstall = async (row: SkillRow): Promise<void> => {
    setBusy(row.client); setError(null)
    try {
      const done = await invoke<{ removedFiles: string[]; keptFiles: string[] }>('penguin_skill_uninstall', { client: row.client })
      if (done.keptFiles.length > 0) notify('info', s('ai.skill_kept', { files: done.keptFiles.join(', ') }))
    } catch (failure) { setError(failure) }
    setBusy(null)
    void read()
  }
  return (
    <Sheet label={s('ai.skill_title')} testId="ai-skill">
      <SheetHead icon={<BookOpenCheck />} tone="neutral" title={s('ai.skill_title')} sub={s('ai.skill_sub')} />
      {error !== null && <div className="pb-3"><ErrorNote sentence={s('error.generic')} error={error} onRetry={() => void read()} /></div>}
      <div>
        {(rows ?? []).map((row) => (
          <div key={row.client} className="flex flex-wrap items-center gap-3 border-t border-[var(--pg-ly-line-soft)] py-1.5" data-testid={`ai-skill-${row.client}`}>
            <span className="flex min-w-[240px] flex-1 flex-wrap items-baseline gap-x-3">
              <b className="text-sm font-medium">{row.label}</b>
              <span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={row.path}>{row.path}</span>
            </span>
            <StatusPill tone={row.installed && !row.outOfDate ? 'ok' : row.conflict ? 'warn' : 'neutral'} testId="ai-skill-state">
              {row.installed ? s(row.outOfDate ? 'ai.skill_out_of_date' : 'ai.skill_installed', { v: versionOf(row.installedVersion) })
                : s(row.conflict ? 'ai.skill_conflict' : 'ai.skill_not_installed')}
            </StatusPill>
            {row.installed && !row.outOfDate
              ? <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={busy !== null} onClick={() => void uninstall(row)} data-testid="ai-skill-uninstall">{s('ai.skill_uninstall')}</button>
              : <button type="button" className={cn(ROW_PRIMARY_BUTTON, 'pg-ly-press')} disabled={busy !== null} onClick={() => void install(row)} data-testid="ai-skill-install">
                {busy === row.client ? s('ai.skill_working') : s(row.installed ? 'ai.skill_update' : 'ai.skill_install')}</button>}
          </div>
        ))}
      </div>
      <p className="border-t border-[var(--pg-ly-line-soft)] py-2.5 text-xs text-muted-foreground">{s('ai.skill_note')}</p>
      {asking && (
        <ConfirmDialog title={s('ai.skill_overwrite_title')} onClose={() => setAsking(null)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setAsking(null)}>{s('common.cancel')}</button>
            <button type="button" className={DANGER_BUTTON} disabled={busy !== null} onClick={() => void install(asking, true)} data-testid="ai-skill-overwrite">{s('ai.skill_overwrite')}</button></>}>
          <p>{s('ai.skill_overwrite_body', { files: asking.modifiedFiles.join(', ') || asking.path })}</p>
        </ConfirmDialog>
      )}
    </Sheet>
  )
}
