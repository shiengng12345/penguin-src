// Settings' small parts: a one-sentence error with redacted folded details, a block heading, a value row, and the
// key/value editor the Client and REST variables share.
import { useState, type ReactElement, type ReactNode } from 'react'
import { Plus, X } from 'lucide-react'

import { ICON_BUTTON, INPUT, ROW_BUTTON, ROW_PRIMARY_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { redactedDetail } from './redact'
import { s } from './settings.strings'

/** A settings page's head: its name and its sentence on one line (they wrap when narrow), then a status or an action. */
export function SettingsHead(props: { title: string; lead?: ReactNode; children?: ReactNode }): ReactElement {
  return (
    <header className="mb-1 flex min-h-[56px] flex-wrap items-center gap-x-3 gap-y-1 py-2">
      <h1 className="whitespace-nowrap text-[19px] font-[650] leading-tight">{props.title}</h1>
      <div className="min-w-[240px] flex-1 text-[13px] leading-[1.45] text-muted-foreground">{props.lead}</div>
      {props.children}
    </header>
  )
}

/** One sentence; the technical part folded underneath, redacted. */
export function ErrorNote(props: { sentence: string; error?: unknown; onRetry?(): void }): ReactElement {
  const detail = props.error === undefined ? '' : redactedDetail(props.error)
  return (
    <div role="alert" className="flex flex-col gap-1 rounded-control bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="settings-error">
      <div className="flex items-center gap-2">
        <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-round bg-destructive" />
        <span className="min-w-0 flex-1">{props.sentence}</span>
        {props.onRetry && <button type="button" className={ROW_BUTTON} onClick={props.onRetry}>{s('common.retry')}</button>}
      </div>
      {detail !== '' && (
        <details className="text-xs text-muted-foreground">
          <summary className="cursor-pointer select-none">{s('common.details')}</summary>
          <pre className="mt-1 whitespace-pre-wrap break-words font-mono" data-testid="settings-error-detail">{detail}</pre>
        </details>
      )}
    </div>
  )
}

/** The words a failed save shows: one sentence with the reason Rust gave (a validation message, never a dump). */
export const saveFailed = (error: unknown): string => s('error.save', { reason: redactedDetail(error, 160) })

export function Block(props: { title: string; action?: ReactNode; children: ReactNode; testId?: string }): ReactElement {
  return (
    <section className="mt-5 flex flex-col" aria-label={props.title} data-testid={props.testId}>
      <header className="flex min-h-[26px] items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{props.title}</h3>
        {props.action}
      </header>
      <div className="flex flex-col">{props.children}</div>
    </section>
  )
}

export type Tone = 'ok' | 'problem' | 'quiet'

/** A row: label, value, status, action, on a hairline. Problem rows are tinted. */
export function ValueRow(props: { label: ReactNode; value: ReactNode; meta?: ReactNode; tone?: Tone; action?: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="grid min-h-[37px] grid-cols-[minmax(0,142px)_minmax(0,1fr)_auto_auto] items-center gap-3 border-b border-border last:border-b-0" data-testid={props.testId}>
      <span className="truncate text-sm font-medium">{props.label}</span>
      <span className="truncate text-sm text-muted-foreground">{props.value}</span>
      <span className={cn('whitespace-nowrap text-xs', props.tone === 'ok' ? 'text-success' : props.tone === 'problem' ? 'text-destructive' : 'text-muted-foreground')}>{props.meta}</span>
      <span className="justify-self-end">{props.action}</span>
    </div>
  )
}

export const LINK = 'whitespace-nowrap text-xs font-semibold text-primary hover:underline disabled:opacity-50'

export interface Pair { key: string; value: string }

/** Stands in for a value this page could not read (a REST secret whose handle is gone). */
export const SECRET_DOTS = '••••••••'

/**
 * Key/value rows with add and remove; Save hands back the rows with a name (empty ones dropped). Every value is shown
 * as it is typed (the owner's decision: nothing is hidden on these pages). `fixed`: rows shown with their value that
 * stay as they are, never edited, removed or passed to `onSave` (a REST secret: it is changed in REST).
 */
export function VariablesEditor(props: { initial: readonly Pair[]; onSave(rows: Pair[]): Promise<void>; onCancel(): void; label: string; fixed?: readonly Pair[] }): ReactElement {
  const [rows, setRows] = useState<Array<Pair & { id: number; fixed?: boolean }>>(() => [
    ...props.initial.map((row, id) => ({ ...row, id })),
    ...(props.fixed ?? []).map((row, at) => ({ ...row, id: props.initial.length + at, fixed: true })),
  ])
  const [next, setNext] = useState(props.initial.length + (props.fixed?.length ?? 0))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const set = (id: number, patch: Partial<Pair>): void => setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const save = async (): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await props.onSave(rows.filter((row) => !row.fixed && row.key.trim() !== '').map(({ key, value }) => ({ key: key.trim(), value })))
    } catch (failure) {
      setError(failure)
    } finally {
      setBusy(false)
    }
  }
  const field = cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')
  return (
    <div className="flex flex-col gap-2" data-testid="variables-editor" aria-label={props.label} role="group" onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); props.onCancel() } }}>
      {rows.map((row, index) => (
        <div key={row.id} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] gap-2">
          <input className={field} aria-label={`${s('common.name')} ${index + 1}`} spellCheck={false} autoComplete="off" value={row.key} readOnly={row.fixed} onChange={(event) => set(row.id, { key: event.target.value })} />
          <input className={field} aria-label={`${s('common.value')} ${index + 1}`} spellCheck={false} autoComplete="off" value={row.fixed && row.value === '' ? SECRET_DOTS : row.value} readOnly={row.fixed} onChange={(event) => set(row.id, { value: event.target.value })} />
          {row.fixed
            ? <span className="w-8" aria-hidden="true" />
            : <button type="button" className={ICON_BUTTON} aria-label={`${s('common.remove')} ${index + 1}`} onClick={() => setRows((current) => current.filter((one) => one.id !== row.id))}><X className="h-4 w-4" aria-hidden="true" /></button>}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={ROW_BUTTON} onClick={() => { setRows((current) => [...current, { key: '', value: '', id: next }]); setNext(next + 1) }}><Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />{s('common.add')}</button>
        <span className="flex-1" />
        <button type="button" className={ROW_BUTTON} onClick={props.onCancel} disabled={busy}>{s('common.cancel')}</button>
        <button type="button" className={ROW_PRIMARY_BUTTON} onClick={() => void save()} disabled={busy}>{s('common.save')}</button>
      </div>
      {error !== null && <ErrorNote sentence={saveFailed(error)} />}
    </div>
  )
}
