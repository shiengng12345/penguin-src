// The quick finder (⌘F / Ctrl+F): one search field over a ranked list, in a dialog over the page. Penguin and API
// Docs open the same one; each brings its entries, already ranked by the shared fuzzy matcher (lib/fuzzy.ts).
// A combobox with a listbox: focus stays in the field, Up and Down move, Enter picks, Escape closes, and focus
// returns to where it was.
import { useRef, type ReactElement, type ReactNode } from 'react'
import { Search } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { Button } from '../../features/workbench/ui'
import { useComboList } from '../../features/workbench/useComboList'
import { t } from '../../lib/i18n'
import { useModalFocus } from './DataTable'

export interface QuickFindEntry {
  key: string
  /** What it is: a badge or a word, in the first column. */
  badge: ReactNode
  /** Where it lives: its service, message or package path. */
  subtitle: string
  title: string
  /** The one part of a row that may be cut. */
  detail?: string
  /** Drawn in the detail's place: what picking the row does (a 去设置 it leads to), shown as the button it acts as. */
  action?: ReactNode
}

export function QuickFind(props: {
  label: string
  inputLabel: string
  query: string
  onQuery(query: string): void
  entries: QuickFindEntry[]
  onPick(index: number): void
  onClose(): void
  /** Test ids of each row's title and detail (`<prefix>-title`, `<prefix>-package`). */
  testIdPrefix: string
  /** Under 768 px it stays a centred popup instead of filling the screen (SLS ⌘K, owner 2026-11-28). */
  popup?: boolean
}): ReactElement {
  const list = useComboList({ count: props.entries.length, resetKey: props.query, onPick: props.onPick, onEscape: props.onClose })
  // The kit's modal focus: the opener is read before the field takes focus, Tab stays inside, Escape closes
  // from anywhere in it, and focus goes back to the opener.
  const panel = useRef<HTMLDivElement | null>(null)
  useModalFocus(panel, props.onClose)
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh]">
      <div className="pg-scrim-in fixed inset-0 z-50 bg-[var(--pg-scrim)]" onClick={props.onClose} />
      <div className="pg-dialog-in rounded-popup relative z-50 flex max-h-[80vh] w-[min(1040px,calc(100vw-48px))] flex-col overflow-hidden border border-border bg-popover text-popover-foreground shadow-[var(--pg-shadow-popup)]" role="dialog" aria-modal="true" aria-label={props.label} ref={panel} data-pg-popup={props.popup ? '' : undefined}>
        <div className="flex items-center gap-2 border-b border-border px-3">
          <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <input
            aria-label={props.inputLabel}
            autoFocus
            className="h-11 min-w-0 flex-1 bg-transparent text-center text-base outline-none placeholder:text-muted-foreground"
            value={props.query}
            onChange={(event) => props.onQuery(event.target.value)}
            {...list.inputProps}
          />
          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={props.onClose}>{t('common.close')}</Button>
        </div>
        <ul aria-label={t('page.results')} className="min-h-0 overflow-y-auto p-1" {...list.listProps}>
          {props.entries.map((entry, index) => (
            // Four centred columns on one line (a 728 window too: the dialog is 680 wide there), stacked only on a phone-width
            // one. Subtitle and title wrap; only the detail may be cut.
            <li key={entry.key} {...list.optionProps(index)} className={cn('grid cursor-pointer grid-cols-1 items-center gap-x-3 gap-y-1 sm:grid-cols-[6rem_minmax(0,1fr)_minmax(0,1fr)_11rem] rounded-tip px-2.5 py-2 text-center', index === list.active && 'bg-accent')}>
              <span className="flex justify-center">{entry.badge}</span>
              <span className="min-w-0 font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">{entry.subtitle}</span>
              <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]" title={entry.title} data-testid={`${props.testIdPrefix}-title`}>{entry.title}</span>
              {entry.action ?? <small className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={entry.detail} data-testid={`${props.testIdPrefix}-package`}>{entry.detail}</small>}
            </li>
          ))}
        </ul>
      </div>
    </div>
  )
}

/** A word badge for an entry that is not a method of a protocol. */
export function KindBadge(props: { children: ReactNode }): ReactElement {
  return <span className="w-[5.5rem] shrink-0 bg-muted px-1.5 py-0.5 text-center text-xs text-muted-foreground">{props.children}</span>
}
