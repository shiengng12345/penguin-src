// Layout 2 · Tako's left side (ui-premium/RULES.md): a narrow rail (the app icon on top, Client / Broker / REST / Ops as
// a line icon over its word, the person and 设置 at its foot), then the frame's sites column, which only a module with
// places fills (the `sites` slot; empty, it is not drawn).
import { useRef, type ReactElement } from 'react'

import { AccountEntry, SlideMark, useThumb, type SidebarPinned, type SidebarSection } from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'

/** Penguin's app icon: one of the two places the penguin appears (the other, one empty state). */
export function AppIcon(props: { className?: string }): ReactElement {
  return (
    <span data-testid="app-icon" className={cn('block shrink-0 overflow-hidden ring-1 ring-[var(--pg-line-side)]', props.className)}>
      <img src="/mascot/penguin/icon.png" alt="" draggable={false} className="block h-full w-full" />
    </span>
  )
}

const TILE = 'relative z-[1] flex h-14 w-full flex-col items-center justify-center gap-1 rounded-rail text-[11.5px] font-medium leading-none no-underline transition-colors'

function RailTile(props: { section: SidebarSection; thumbed: boolean }): ReactElement {
  const { section } = props
  return (
    <a href={section.href} aria-label={section.label} aria-current={section.current ? 'page' : undefined}
      className={cn(TILE, section.current ? cn('text-foreground', !props.thumbed && 'bg-[var(--pg-sel)]') : 'text-muted-foreground hover:bg-[var(--pg-hover-side)] hover:text-foreground')}>
      <span aria-hidden="true" className="inline-flex [&>svg]:h-5 [&>svg]:w-5 [&>svg]:stroke-[1.75]">{section.icon}</span>
      <span>{section.label}</span>
    </a>
  )
}

export function TakoRail(props: { sections: SidebarSection[]; pinned: SidebarPinned; footer: SidebarSection }): ReactElement {
  const nav = useRef<HTMLDivElement>(null)
  const current = props.sections.find((section) => section.current)?.key ?? null
  const thumb = useThumb(nav, '[aria-current="page"]', current, 'y')
  return (
    <aside data-testid="shell-rail" className="flex w-[var(--pg-col1-w)] shrink-0 flex-col items-center border-r border-solid border-[var(--pg-line-side)] bg-[var(--pg-side)] pb-2.5">
      <nav aria-label={t('shell.main')} data-testid="app-sidebar" className="flex min-h-0 w-full flex-1 flex-col items-center">
        {/* The window's title bar strip: the app icon sits under it, as in the prototype. */}
        <div className="h-3 shrink-0" />
        <AppIcon className="mb-3.5 mt-1 h-[42px] w-[42px] rounded-icon max-[1100px]:h-9 max-[1100px]:w-9" />
        <div ref={nav} className="relative flex w-full flex-col gap-1 px-2 max-[1100px]:px-1.5">
          <SlideMark thumb={thumb} className="pointer-events-none absolute inset-x-2 top-0 rounded-rail bg-[var(--pg-sel)] max-[1100px]:inset-x-1.5" />
          {props.sections.map((section) => <RailTile key={section.key} section={section} thumbed={thumb !== null} />)}
        </div>
        <div className="min-h-2 flex-1" />
        <AccountEntry pinned={props.pinned} className="mb-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-round transition-colors hover:bg-[var(--pg-hover-side)]">{props.pinned.avatar}</AccountEntry>
        <div data-testid="rail-footer" className="w-full px-2 max-[1100px]:px-1.5"><RailTile section={props.footer} thumbed={false} /></div>
      </nav>
    </aside>
  )
}
