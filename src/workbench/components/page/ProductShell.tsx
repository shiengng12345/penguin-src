import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'

/** A module on the rail or the sidebar: a plain link to its address, so the unsaved-work check runs on the way. */
export interface SidebarSection {
  key: string
  label: string
  href: string
  icon: ReactNode
  current: boolean
}

/** The person, at the foot of the rail or the sidebar: opens the account menu. */
export interface SidebarPinned {
  label: string
  avatar: ReactNode
  name: string
  entryLabel: string
  entryTitle: string
  menuLabel: string
  /** The account menu's items. */
  menu(close: () => void): ReactNode
}

/**
 * The account menu, beside its entry: fixed, because the side column scrolls. It opens upward when the entry sits in the
 * window's lower half (the person is at the foot of the rail and the sidebar). Arrows, Home, End, Escape; Tab leaves
 * and closes. `data-state="open"`, like every overlay the frame draws over a module: an inline webview (Vault) hides
 * while one is open.
 */
export function AccountMenuPopover(props: { anchor: HTMLElement | null; label: string; onClose(refocus: boolean): void; children: ReactNode }): ReactElement {
  const root = useRef<HTMLDivElement>(null)
  const { onClose } = props
  useEffect(() => {
    root.current?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus()
    const outside = (event: MouseEvent): void => { if (!root.current?.contains(event.target as Node) && !props.anchor?.contains(event.target as Node)) onClose(false) }
    document.addEventListener('mousedown', outside)
    return () => document.removeEventListener('mousedown', outside)
  }, [onClose, props.anchor])
  const box = props.anchor?.getBoundingClientRect()
  const place = !box ? {} : box.top > window.innerHeight / 2 ? { left: box.right + 8, bottom: Math.max(8, window.innerHeight - box.bottom) } : { left: box.right + 8, top: box.top }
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
  return <div ref={root} role="menu" data-state="open" aria-label={props.label} style={place} onKeyDown={onKeyDown} data-testid="account-menu" className="pg-pop-in fixed z-[60] flex max-h-[80vh] w-72 max-w-[calc(100vw-1rem)] flex-col gap-0.5 overflow-y-auto border border-border bg-popover p-1 text-sm text-popover-foreground shadow-[var(--pg-shadow-popup)]">{props.children}</div>
}

/** The person's entry (the rail's avatar, the sidebar's person row) and the menu it opens. */
export function AccountEntry(props: { pinned: SidebarPinned; className?: string; children: ReactNode }): ReactElement {
  const [open, setOpen] = useState(false)
  const entry = useRef<HTMLButtonElement>(null)
  const { pinned } = props
  return (
    <>
      <button ref={entry} type="button" aria-label={pinned.entryLabel} aria-haspopup="menu" aria-expanded={open} title={pinned.entryTitle} data-testid="profile-entry" onClick={() => setOpen((value) => !value)}
        onKeyDown={(event) => { if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); setOpen(true) } }} className={props.className}>
        {props.children}
      </button>
      {open && (
        <AccountMenuPopover anchor={entry.current} label={pinned.menuLabel} onClose={(refocus) => { setOpen(false); if (refocus) entry.current?.focus() }}>
          {pinned.menu(() => { setOpen(false) })}
        </AccountMenuPopover>
      )}
    </>
  )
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
