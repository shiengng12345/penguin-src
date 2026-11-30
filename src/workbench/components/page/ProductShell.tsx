import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { Menu, X } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { useModalFocus } from './DataTable'
import { PAGE_LIST_ROW, pageListRowState } from './InnerTabs'
import { PenguinMark } from './PenguinMark'
import { t } from '../../lib/i18n'

export interface SidebarItem {
  key: string
  label: string
  href: string
  icon: ReactNode
  current: boolean
  /** A waiting count, shown as a badge. */
  badge?: number | null
  badgeLabel?: string
}

export interface SidebarSection {
  key: string
  label: string
  /** A shorter word for the rail; the full name stays its tooltip and accessible name. */
  railLabel?: string
  href: string
  icon: ReactNode
  current: boolean
  items: SidebarItem[]
}

/** The person, at the rail's top: opens the account menu. */
export interface SidebarPinned {
  menu(close: () => void): ReactNode
  label: string
  href: string
  avatar: ReactNode
  name: string
  detail?: string
  current: boolean
  items: SidebarItem[]
  entryLabel: string
  entryTitle: string
  menuLabel: string
  /** The account menu's items, opened from the rail's top. */
  menu(close: () => void): ReactNode
}

const waiting = (section: SidebarSection): SidebarItem | undefined => section.items.find((item) => (item.badge ?? 0) > 0)

/**
 * The account menu, beside the rail's top: fixed, because the sidebar scrolls. Arrows, Home, End, Escape; Tab leaves and closes.
 * `data-state="open"`, like every overlay the frame draws over a module: an inline webview (Vault) hides while one is open.
 */
function AccountMenuPopover(props: { anchor: HTMLElement | null; label: string; onClose(refocus: boolean): void; children: ReactNode }): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  const { onClose } = props
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus()
    const outside = (event: MouseEvent): void => { if (!root.current?.contains(event.target as Node) && !props.anchor?.contains(event.target as Node)) onClose(false) }
    document.addEventListener('mousedown', outside)
    return () => document.removeEventListener('mousedown', outside)
  }, [onClose, props.anchor])
  const box = props.anchor?.getBoundingClientRect()
  // A phone's rail runs along the top: the menu opens under the avatar, inside the window.
  const place = !box ? {} : window.innerWidth < 768 ? { right: 8, top: box.bottom + 8 } : { left: box.right + 8, top: box.top }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(true); return }
    if (event.key === 'Tab') { onClose(false); return }
    const items = Array.from(root.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? [])
    const at = items.indexOf(document.activeElement as HTMLElement)
    const next = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: items.length - 1 }[event.key]
    if (next === undefined || items.length === 0) return
    event.preventDefault()
    items[(next + items.length) % items.length]?.focus()
  }
  return <div ref={root} role="menu" data-state="open" aria-label={props.label} style={place} onKeyDown={onKeyDown} data-testid="account-menu" className="pg-pop-in fixed z-[60] flex max-h-[80vh] w-72 max-w-[calc(100vw-1rem)] flex-col gap-0.5 overflow-y-auto border border-border bg-popover p-1 text-sm text-popover-foreground shadow-md">{props.children}</div>
}

/** A phone-only overlay closes when the window grows: it is hidden then, and must not keep trapping focus. */
export function useCloseAtDesktop(onClose: () => void): void {
  const close = useRef(onClose); close.current = onClose
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 768px)')
    const change = (): void => { if (desktop.matches) close.current() }
    desktop.addEventListener('change', change)
    return () => desktop.removeEventListener('change', change)
  }, [])
}

const DRAWER_ITEM = 'flex min-h-11 items-center gap-3 rounded-control px-3 text-sm no-underline transition-colors [&_svg]:h-[18px] [&_svg]:w-[18px] [&_svg]:shrink-0'

/** Under 768 px the modules and their pages live here: over the page, closed after a choice. */
function NavDrawer(props: { sections: SidebarSection[]; pinned: SidebarPinned; onClose(): void }): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  useModalFocus(panel, props.onClose)
  useCloseAtDesktop(props.onClose)
  const link = (item: { key: string; label: string; href: string; icon: ReactNode; current: boolean; badge?: number | null; badgeLabel?: string }, sub: boolean): ReactElement => (
    <li key={item.key}>
      <a href={item.href} aria-label={sub ? undefined : item.label} aria-current={item.current ? 'page' : undefined} onClick={props.onClose}
        className={cn(DRAWER_ITEM, sub && 'ml-6', item.current ? 'bg-[var(--sidebar-pinned)] font-medium text-[var(--sidebar-strong)]' : 'text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-strong)]')}>
        {item.icon}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {(item.badge ?? 0) > 0 && <span className="min-w-4 rounded-tip bg-warning/10 px-1 text-center text-xs font-medium leading-4 tabular-nums text-warning" aria-label={item.badgeLabel}>{item.badge}</span>}
      </a>
    </li>
  )
  const pinnedOpen = props.pinned.current && props.pinned.items.length > 0
  return (
    <div className="fixed inset-0 z-50 md:hidden">
      <div className="pg-scrim-in absolute inset-0 bg-black/50" onClick={props.onClose} aria-hidden="true" />
      <div ref={panel} role="dialog" data-state="open" aria-modal="true" aria-label={t('shell.menu')} data-pg-drawer="" data-testid="nav-drawer" className="pg-sidebar absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col overflow-y-auto border-r border-solid pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pt-[env(safe-area-inset-top)]">
        <div className="flex h-12 shrink-0 items-center justify-between pl-3 pr-1">
          <PenguinMark className="h-6 w-6" />
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: t('shell.menu') })} onClick={props.onClose} className="inline-flex items-center justify-center rounded-control text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-strong)]"><X className="h-5 w-5" aria-hidden="true" /></button>
        </div>
        <ul aria-label={t('shell.main')} className="flex list-none flex-col gap-1 p-2">
          {props.sections.map((section) => [link(section, false), ...(section.current ? section.items.map((item) => link(item, true)) : [])])}
          {pinnedOpen && props.pinned.items.map((item) => link(item, true))}
        </ul>
      </div>
    </div>
  )
}

const RAIL_ITEM = 'flex w-14 flex-col items-center justify-center gap-0.5 whitespace-nowrap rounded-control py-1 text-center no-underline transition-colors'

function RailLink(props: { section: SidebarSection }): ReactElement {
  const { section } = props
  const pending = section.current ? undefined : waiting(section)
  return (
    <a href={section.href} aria-label={section.label} title={section.railLabel ? section.label : undefined} aria-current={section.current ? (section.items.some((item) => item.current) ? 'true' : 'page') : undefined}
      className={cn(RAIL_ITEM, section.current ? 'bg-[var(--sidebar-pinned)] font-medium text-primary' : 'text-[var(--sidebar-muted)] hover:bg-[var(--sidebar-hover)] hover:text-[var(--sidebar-strong)]')}>
      <span className={'relative inline-flex h-8 w-8 items-center justify-center [&>svg]:h-[18px] [&>svg]:w-[18px]'}>
        {section.icon}
        {pending && <span role="img" aria-label={pending.badgeLabel} className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-round bg-warning" />}
      </span>
      <span className="text-[11px] leading-tight">{section.railLabel ?? section.label}</span>
    </a>
  )
}

/** The one rail, the same on every page: the person's menu on top, the main modules, and `footer` (Settings) at the foot. */
export function AppSidebar(props: { sections: SidebarSection[]; pinned: SidebarPinned; footer?: SidebarSection }): ReactElement {
  const [menuOpen, setMenuOpen] = useState(false)
  const entry = useRef<HTMLButtonElement>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const { pinned, footer } = props
  const all = footer ? [...props.sections, footer] : props.sections
  const module = all.find((section) => section.current) ?? (pinned.current ? pinned : undefined)
  const page = module?.items.find((item) => item.current)
  return (
    <aside data-testid="app-sidebar" className="pg-sidebar flex shrink-0 overflow-hidden border border-solid">
      <nav aria-label={t('shell.main')} className="contents">
      <div className="flex w-[60px] shrink-0 flex-col items-center gap-2 py-2 max-md:w-full max-md:flex-row max-md:px-1 max-md:py-0">
        <button type="button" aria-label={t('shell.openMenu')} aria-haspopup="dialog" data-testid="nav-drawer-open" onClick={() => setDrawerOpen(true)} className="inline-flex shrink-0 items-center justify-center rounded-control hover:bg-[var(--sidebar-hover)] md:hidden"><Menu className="h-5 w-5" aria-hidden="true" /></button>
        <button ref={entry} type="button" aria-label={pinned.entryLabel} aria-haspopup="menu" aria-expanded={menuOpen} title={pinned.entryTitle} data-testid="profile-entry" onClick={() => setMenuOpen((value) => !value)}
          onKeyDown={(event) => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); setMenuOpen(true) } }}
          className={cn('mb-2 flex h-9 w-9 shrink-0 items-center justify-center rounded-round transition-colors hover:bg-[var(--sidebar-hover)] max-md:order-last max-md:mb-0', pinned.current && 'bg-[var(--sidebar-pinned)]')}>
          {pinned.avatar}
        </button>
        <span data-testid="shell-current" className="min-w-0 flex-1 truncate text-sm font-medium text-[var(--sidebar-strong)] md:hidden">{module?.label}{page && <span className="font-normal text-[var(--sidebar-muted)]"> / {page.label}</span>}</span>
        <div className="flex min-h-0 flex-1 flex-col items-center gap-2 overflow-y-auto max-md:hidden">
          {props.sections.map((section) => <RailLink key={section.key} section={section} />)}
        </div>
        {footer && <div className="max-md:hidden" data-testid="rail-footer"><RailLink section={footer} /></div>}
        {menuOpen && (
          <AccountMenuPopover anchor={entry.current} label={pinned.menuLabel} onClose={(refocus) => { setMenuOpen(false); if (refocus) entry.current?.focus() }}>
            {pinned.menu(() => { setMenuOpen(false) })}
          </AccountMenuPopover>
        )}
      </div>
      </nav>
      {drawerOpen && <NavDrawer sections={all} pinned={pinned} onClose={() => setDrawerOpen(false)} />}
    </aside>
  )
}

/** The pages of the module you are in: part of the module's page, inside the content, from any route under it. None: no column. */
export function ModulePages(props: { sections: SidebarSection[]; pinned: SidebarPinned }): ReactElement | null {
  const { pinned } = props
  const current = props.sections.find((section) => section.current && section.items.length > 0) ?? (pinned.current ? pinned : undefined)
  if (!current) return null
  const itemRow = (item: SidebarItem): ReactElement => (
    <li key={item.key}>
      <a href={item.href} aria-current={item.current ? 'page' : undefined}
        className={cn(PAGE_LIST_ROW, pageListRowState(item.current))}>
        {item.icon}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {(item.badge ?? 0) > 0 && <span className="min-w-4 rounded-tip bg-warning/10 px-1 text-center text-xs font-medium leading-4 tabular-nums text-warning" aria-label={t('shell.pending', { count: item.badge ?? 0 })}>{item.badge}</span>}
      </a>
    </li>
  )
  return (
    <div data-testid="module-pages" className="flex w-48 shrink-0 flex-col overflow-y-auto border-r border-solid border-border bg-card px-2 py-2 max-md:hidden">
      <h2 className="mb-1 flex h-7 items-center px-2.5 text-sm font-semibold text-foreground">{current.label}</h2>
      <ul aria-label={t('shell.sections', { name: current.label })} className="flex list-none flex-col gap-0.5 p-0">{current.items.map(itemRow)}</ul>
    </div>
  )
}

/** A page's frame beside the sidebar: the top bar, then the page. */
export function ProductShell(props: {
  label: string
  titleId: string
  testId: string
  className?: string
  /** What page this is: the content fades when it changes, and only then (never on a filter, a page or a refresh). */
  routeKey?: string
  children: ReactNode
}): ReactElement {
  const [route, setRoute] = useState({ key: props.routeKey, changes: 0 })
  if (route.key !== props.routeKey) setRoute({ key: props.routeKey, changes: route.changes + 1 })
  return (
    <section className={cn('flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden bg-background text-foreground', props.className)} data-testid={props.testId} aria-labelledby={props.titleId}>
      <h1 id={props.titleId} className="sr-only">{props.label}</h1>
      <div className={cn('relative flex min-h-0 flex-1 flex-col overflow-y-auto', route.changes > 0 && (route.changes % 2 === 0 ? 'pg-route-a' : 'pg-route-b'))} data-testid="page-content">{props.children}</div>
    </section>
  )
}
