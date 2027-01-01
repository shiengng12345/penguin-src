// A module page's one header (ui-premium/RULES.md): 56 high in Tako, 50 in Avren (--pg-head-h), the main surface, a
// hairline under it, never wrapping. Left: where you are (the page title, 19/650, and a quiet crumb); middle: a switch
// (Ops' tools in Tako); right: the page's actions. At 1100 px and under an action's word hides and its icon stays: an
// action puts its word in `<span data-bar-label>` and carries the word as its `title`.
import type { ReactElement, ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'

export function ModuleBar(props: {
  title: ReactNode
  /** The title's tooltip, when the title alone does not say it all. */
  titleHint?: string
  crumb?: ReactNode
  center?: ReactNode
  actions?: ReactNode
  testId?: string
  className?: string
}): ReactElement {
  return (
    <header data-testid={props.testId} className={cn('flex h-[var(--pg-head-h)] shrink-0 items-center gap-4 border-b border-solid border-border bg-[var(--pg-main)] pl-5 pr-4 max-[1100px]:gap-2.5 max-[1100px]:pl-4 max-[1100px]:pr-3', props.className)}>
      <div className="flex min-w-0 flex-[1_1_0] items-baseline gap-2.5 overflow-hidden whitespace-nowrap">
        <h1 data-testid="page-title" title={props.titleHint} className="truncate text-[19px] font-[650] leading-tight tracking-[-0.01em] text-foreground">{props.title}</h1>
        {props.crumb && <span className="inline-flex min-w-0 items-center gap-1.5 truncate text-[13px] text-muted-foreground" data-testid="page-crumb">{props.crumb}</span>}
      </div>
      {props.center && <div className="flex shrink-0 items-center">{props.center}</div>}
      <div className="flex min-w-0 flex-[1_1_0] items-center justify-end gap-2 max-[1100px]:[&_[data-bar-label]]:hidden">{props.actions}</div>
    </header>
  )
}
