// Layout 3 · Avren's left side (ui-premium/RULES.md): one wide sidebar. The app icon and the product name on top, the
// modules as rows (under Ops, the frame's `tools` slot: Ops fills it with its tools while it shows), then the `sites`
// slot (the sites list draws its own line and heading, so nothing is left behind on a page without places), and the
// person and 设置 at the foot.
import type { ReactElement } from 'react'

import { AccountEntry, type SidebarPinned, type SidebarSection } from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { AppIcon } from './TakoRail'

const ROW = 'flex h-[30px] w-full min-w-0 items-center gap-[9px] rounded-control px-[9px] text-[13.5px] no-underline transition-colors'

function SidebarRow(props: { section: SidebarSection }): ReactElement {
  const { section } = props
  return (
    <a href={section.href} aria-label={section.label} aria-current={section.current ? 'page' : undefined}
      className={cn(ROW, section.current ? 'bg-[var(--pg-sel)] font-medium text-foreground' : 'text-muted-foreground hover:bg-[var(--pg-hover-side)] hover:text-foreground')}>
      <span aria-hidden="true" className={cn('inline-flex [&>svg]:h-[15px] [&>svg]:w-[15px]', !section.current && 'opacity-85')}>{section.icon}</span>
      <span className="min-w-0 truncate">{section.label}</span>
    </a>
  )
}

export function AvrenSidebar(props: {
  sections: SidebarSection[]
  pinned: SidebarPinned
  footer: SidebarSection
  /** Where Ops' tools go (under the Ops row) and where the sites list goes. */
  toolsRef(el: HTMLElement | null): void
  sitesRef(el: HTMLElement | null): void
}): ReactElement {
  return (
    <aside data-testid="shell-sidebar" className="flex w-[var(--pg-col1-w)] shrink-0 flex-col overflow-hidden border-r border-solid border-[var(--pg-line-side)] bg-[var(--pg-side)]">
      <div className="flex h-[var(--pg-head-h)] shrink-0 items-center gap-[7px] px-3.5">
        <AppIcon className="h-[22px] w-[22px] rounded-tip" />
        <span className="truncate text-[14px] font-semibold tracking-[-0.01em] text-foreground">{t('shell.productName')}</span>
      </div>
      <div data-testid="app-sidebar" className="flex min-h-0 flex-1 flex-col">
        <div className="pg-scroll-quiet min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-3 pt-0.5">
          <nav aria-label={t('shell.main')} className="flex flex-col gap-px">
            {props.sections.map((section) => (
              <div key={section.key} className="contents">
                <SidebarRow section={section} />
                {section.key === 'vault' && <div ref={props.toolsRef} data-testid="shell-tools" className="empty:hidden" />}
              </div>
            ))}
          </nav>
          <div ref={props.sitesRef} data-testid="shell-sites" className="empty:hidden" />
        </div>
        <nav aria-label={t('shell.account')} className="flex shrink-0 flex-col gap-0.5 border-t border-solid border-[var(--pg-line-side)] px-2 pb-2 pt-1.5">
          <AccountEntry pinned={props.pinned} className={cn(ROW, 'text-foreground hover:bg-[var(--pg-hover-side)] [--pg-avatar:22px]')}>
            {props.pinned.avatar}
            <span className="min-w-0 truncate text-[13px] font-medium">{props.pinned.name}</span>
          </AccountEntry>
          <div data-testid="rail-footer"><SidebarRow section={props.footer} /></div>
        </nav>
      </div>
    </aside>
  )
}
