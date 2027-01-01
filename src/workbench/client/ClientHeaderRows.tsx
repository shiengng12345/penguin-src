// The request's header rows (Penguin's HEADERS): on, key, value, remove. Every place that edits a
// request's headers uses these rows, so a header is edited the same way everywhere.
import type { ReactElement } from 'react'
import { X } from 'lucide-react'

import type { ClientMetadataInput } from './clientApi'
import { t } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { VariableInput, variableTextColor, variableTitle } from '../features/workbench/variableFormat'

export const ROW_INPUT = 'rounded-control h-7 min-w-0 flex-1 border border-input bg-transparent px-2 font-mono text-xs focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30'

/** A filled row reads as text: its boxes show on hover and focus only. A new row keeps them, so it is seen where to type;
 *  so does a narrow window, where the value has a line of its own. */
const QUIET = 'md:border-transparent md:hover:border-input'

/** The header rows; a change hands back the whole list. */
export function HeaderRows(props: {
  metadata: ClientMetadataInput[]
  onChange(metadata: ClientMetadataInput[]): void
  isEmptyVariable(name: string): boolean
  variableHint(name: string): string
}): ReactElement | null {
  const { metadata } = props
  const setMetadata = (index: number, change: Partial<ClientMetadataInput>): void =>
    props.onChange(metadata.map((entry, position) => (position === index ? { ...entry, ...change } : entry)))
  if (metadata.length === 0) return null
  return (
      <div className="divide-y divide-border">
        {metadata.map((entry, index) => (
          <div key={index} className="pg-header-row group flex h-9 items-center gap-2 px-3" data-testid="client-metadata-row">
            <label className="contents max-md:inline-flex max-md:items-center max-md:justify-center"><input type="checkbox" className="h-3.5 w-3.5 shrink-0 rounded-tiny accent-primary" aria-label={t('page.enableMeta', { number: index + 1 })} checked={entry.enabled !== false} onChange={(event) => setMetadata(index, { enabled: event.target.checked })} /></label>
            <input className={cn(ROW_INPUT, 'min-w-[8rem]', entry.key !== '' && QUIET)} aria-label={t('page.metaKey', { number: index + 1 })} spellCheck={false} autoCorrect="off" autoCapitalize="off" value={entry.key} onChange={(event) => setMetadata(index, { key: event.target.value })} />
            <span className="shrink-0 text-xs text-muted-foreground" aria-hidden="true">:</span>
            <VariableInput className={cn(ROW_INPUT, 'flex-[2]', entry.key !== '' && QUIET, variableTextColor(entry.value ?? '', props.isEmptyVariable))} title={variableTitle(entry.value ?? '', props.variableHint)} aria-label={t('page.metaValue', { number: index + 1 })} spellCheck={false} autoCorrect="off" autoCapitalize="off" value={entry.value ?? ''} onChange={(value) => setMetadata(index, { value })} />
            <button type="button" className="inline-flex h-7 w-7 rounded-control shrink-0 items-center justify-center opacity-0 transition-opacity hover:bg-destructive/10 focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-100" aria-label={t('page.removeMeta', { number: index + 1 })} onClick={() => props.onChange(metadata.filter((_, position) => position !== index))}>
              <X className="h-3.5 w-3.5 text-muted-foreground" />
            </button>
          </div>
        ))}
      </div>
  )
}
