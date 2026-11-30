import type { ReactElement, ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'
import { t } from '../../lib/i18n'
import { FilterSelect } from './DataTable'

/** One row of the shell's own page list (a module's pages). Inner columns have their own quieter row (ROW below). */
export const PAGE_LIST_ROW = 'flex h-8 w-full items-center gap-2 whitespace-nowrap rounded-control px-2.5 text-left text-sm font-medium no-underline transition-colors [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0'
export const pageListRowState = (current: boolean): string => (current ? 'bg-accent text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground')

export interface InnerTab {
  id: string
  label: string
  icon?: ReactNode
  /** Shown beside the label when it is known; null or absent shows nothing. */
  count?: number | null
  /** Nothing is set up behind this tab yet: it stays in the list, muted, and its tooltip says so. */
  empty?: boolean
  /** The full name, as a tooltip, where the label is short (a site's code). */
  hint?: string
  /** Kept in the list though turned off (an entry still referenced elsewhere): muted, the hint says why. */
  muted?: boolean
  /** Not one of the list's own entries (a site bar's None): last, under a hairline, in muted italic. */
  trailing?: boolean
}

/**
 * The tab that a part of the address names, or the first when it names none. Pages keep the selected tab
 * in their hash path (`#module/<tab>/…`), so a reload, a link and Back all keep it.
 */
export function innerTabOf(part: string | undefined, tabs: readonly Pick<InnerTab, 'id'>[]): string {
  return tabs.find((tab) => tab.id === part)?.id ?? tabs[0]?.id ?? ''
}

/**
 * A page's own tabs: a list on the left of its content, like the shell's module pages; on a narrow screen
 * the same entries become one choice box on top (never a row of tabs). Selecting one calls `onSelect`; the page moves its address there. A second level
 * is another InnerTabs as the content: two columns side by side, the same width and rows, stacked on a phone.
 * Pages never draw a horizontal tab row of their own (layoutGuards.test.ts).
 */
/** The two column widths, fixed here so every page looks alike: a site's code, and a short second level. */
const COLUMN = { compact: 'w-[80px]', regular: 'w-[128px]' } as const

// One row: 32 px, 12 px each side. The chosen one has a thin accent bar on its left edge, a faint tint and
// semibold text; the others are muted and brighten on hover. A keyboard ring sits inside the row.
const ROW = 'relative flex h-8 w-full shrink-0 items-center gap-2 whitespace-nowrap px-3 text-left text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0'
const rowState = (current: boolean): string => (current
  ? 'bg-primary/[0.07] font-semibold text-foreground before:absolute before:inset-y-1.5 before:left-0 before:w-[3px] before:bg-primary'
  : 'font-medium text-muted-foreground hover:bg-foreground/[0.04] hover:text-foreground')

/** A tooltip: the full name where the label is short, and that nothing is set up yet. */
const tooltipOf = (item: InnerTab): string | undefined =>
  [item.hint, item.empty ? t('kit.tabs.empty') : undefined].filter((part) => part !== undefined).join(' · ') || undefined

/** On a narrow screen there is no room for a column: one choice box, with each entry's full name and state. */
const fullName = (item: InnerTab): string => [item.hint ?? item.label, item.empty ? t('kit.tabs.empty') : undefined].filter((part) => part !== undefined).join(' · ')

export function InnerTabs(props: { label: string; items: readonly InnerTab[]; selected: string; onSelect(id: string): void; testId?: string; /** Codes only: the site column. */ compact?: boolean; /** A small title at the top of the column, saying what it lists. */ heading?: string; children: ReactNode }): ReactElement {
  const { items, selected } = props
  const row = (item: InnerTab): ReactElement => (
    <button key={item.id} type="button" data-tab={item.id} aria-current={item.id === selected ? 'page' : undefined} onClick={() => props.onSelect(item.id)} title={tooltipOf(item)}
      className={cn(ROW, rowState(item.id === selected), props.compact && 'tabular-nums', item.trailing && 'italic', (item.empty || item.muted) && item.id !== selected && 'opacity-60')}>
      {item.icon}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.count !== undefined && item.count !== null && <span className="text-xs font-normal not-italic tabular-nums text-muted-foreground">{item.count}</span>}
    </button>
  )
  const own = items.filter((item) => !item.trailing)
  const trailing = items.filter((item) => item.trailing)
  return (
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col" data-testid={props.testId}>
      <nav aria-label={props.label} className={cn('flex shrink-0 flex-col overflow-y-auto border-r border-solid border-border/60 bg-muted/40 py-2 max-md:hidden', COLUMN[props.compact ? 'compact' : 'regular'])}>
        {props.heading !== undefined && <p aria-hidden="true" className="truncate px-3 pb-1.5 text-xs font-medium text-muted-foreground">{props.heading}</p>}
        {own.map(row)}
        {trailing.length > 0 && <div aria-hidden="true" className="mx-3 my-1.5 border-t border-border/60" />}
        {trailing.map(row)}
      </nav>
      <div className="px-4 pt-2 md:hidden" data-testid={props.testId ? `${props.testId}-narrow` : undefined}>
        <FilterSelect namedWithChoice className="h-[34px] w-full" label={props.label} value={selected} onChange={props.onSelect}
          options={items.map((item) => ({ value: item.id, label: fullName(item), icon: item.icon }))} />
      </div>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">{props.children}</div>
    </div>
  )
}
