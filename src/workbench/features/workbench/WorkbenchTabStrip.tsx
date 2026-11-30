import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ArrowRightToLine, Copy, ListX, Plus, X, XCircle } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, TEXT_BUTTON } from '../../components/page'
import { t } from '../../lib/i18n'
import { cn } from './cn'

// The row of open tabs Penguin and the Broker share: focus order, overflow, close on × or middle click,
// drag to reorder, a context menu, and asking before a bulk close. What a tab holds stays with each of them.

/** Ask before an action that would close this many tabs or more (Penguin's TabBar uses the same 3). */
export const CONFIRM_CLOSE_THRESHOLD = 3

const MENU_ITEM = 'flex w-full items-center gap-2 px-2 py-1.5 text-left text-xs transition-colors hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50'

export interface WorkbenchTab {
  id: string
  /** What the tab is called, and its close button after it. */
  label: string
  ariaLabel?: string
  /** Before the label: a badge of the owner's. */
  leading?(active: boolean): ReactNode
  /** After the label, while it is at work. */
  busy?: ReactNode
  /** Says why it cannot close now; it stays open, and its × is off. */
  closeBlocked?: string
}

export function WorkbenchTabStrip(props: {
  tabs: WorkbenchTab[]
  activeId: string
  testId: string
  labelTestId: string
  onSelect(id: string): void
  onClose(id: string): void
  onCloseOthers(id: string): void
  onCloseToRight(id: string): void
  onCloseAll(): void
  onMove?(fromId: string, toId: string): void
  onDuplicate?(id: string): void
  onNew(): void
  /** Beside the new-tab button. */
  actions?: ReactNode
  trailing?: ReactNode
}): ReactElement {
  const { tabs, activeId } = props
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [pendingClose, setPendingClose] = useState<{ count: number; action: () => void } | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dragOverId, setDragOverId] = useState<string | null>(null)
  const menuIndex = menu ? tabs.findIndex((tab) => tab.id === menu.id) : -1
  const close = (id: string): void => {
    if (tabs.find((tab) => tab.id === id)?.closeBlocked === undefined) props.onClose(id)
  }
  const onMove = props.onMove
  // A bulk close may be confirmed long after it was asked: it must see the owner's state of then, not of the asking.
  const latest = useRef(props)
  latest.current = props
  const run = (action: () => void) => {
    setMenu(null)
    action()
  }
  const guardBulk = (count: number, action: () => void, always = false) => {
    setMenu(null)
    if (!always && count < CONFIRM_CLOSE_THRESHOLD) action()
    else setPendingClose({ count, action })
  }

  return (
    <div className="flex h-10 shrink-0 items-center border-b border-border bg-card max-md:h-auto max-md:flex-wrap" data-testid={props.testId}>
      <div className="flex min-w-0 flex-1 items-center self-stretch overflow-x-auto max-md:h-11 max-md:flex-none max-md:basis-full max-md:border-b max-md:border-border" role="tablist" aria-label={t('tabs.label')}>
        {tabs.map((tab) => {
          const isActive = tab.id === activeId
          const { label } = tab
          // Equal-width tabs (200px, shrinking evenly to 120px) and a fixed-width badge: switching protocol never moves anything.
          return (
            <div
              key={tab.id}
              className={cn(
                'group relative flex h-full min-w-[120px] flex-[0_1_240px] cursor-grab max-md:min-w-[172px] max-md:shrink-0 items-center gap-1.5 border-r border-border px-2 py-1 transition-[opacity,background-color] duration-200 active:cursor-grabbing',
                isActive ? 'bg-background text-foreground' : 'bg-card text-muted-foreground hover:bg-muted/50 hover:text-foreground',
                tab.id === dragId && 'opacity-40',
                tab.id === dragOverId && 'before:absolute before:inset-y-1 before:left-0 before:z-10 before:w-0.5 before:bg-primary',
              )}
              draggable={onMove !== undefined}
              onDragStart={(event) => {
                setDragId(tab.id)
                event.dataTransfer.effectAllowed = 'move'
                // WebKit only fires `drop` when drag data was set.
                event.dataTransfer.setData('text/plain', tab.id)
              }}
              onDragOver={(event) => {
                if (dragId && dragId !== tab.id) {
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  setDragOverId(tab.id)
                }
              }}
              onDragLeave={() => setDragOverId((current) => (current === tab.id ? null : current))}
              onDrop={(event) => {
                event.preventDefault()
                const from = event.dataTransfer.getData('text/plain') || dragId
                if (from && from !== tab.id) onMove?.(from, tab.id)
                setDragId(null)
                setDragOverId(null)
              }}
              onDragEnd={() => {
                setDragId(null)
                setDragOverId(null)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                setMenu({ id: tab.id, x: event.clientX, y: event.clientY })
              }}
              onMouseDown={(event) => {
                // Middle click closes the tab, like a browser.
                if (event.button === 1) {
                  event.preventDefault()
                  close(tab.id)
                }
              }}
            >
              {isActive && <span className="absolute bottom-0 left-0 right-0 h-[2px] bg-primary" aria-hidden="true" />}
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-label={tab.ariaLabel ?? label}
                className="flex min-w-0 flex-1 items-center gap-1.5"
                title={label}
                onClick={() => props.onSelect(tab.id)}
              >
                {tab.leading?.(isActive)}
                <span className={cn('truncate text-xs', isActive && 'font-medium')} data-testid={props.labelTestId}>{label}</span>
                {tab.busy}
              </button>
              <button
                type="button"
                className="shrink-0 p-0.5 opacity-0 transition-opacity hover:bg-destructive/20 hover:opacity-100 focus-visible:opacity-100 group-hover:opacity-70 max-md:flex max-md:items-center max-md:justify-center max-md:opacity-70"
                aria-label={t('tabs.closeNamed', { label })}
                title={tab.closeBlocked ?? t('tabs.close')}
                disabled={tab.closeBlocked !== undefined}
                onClick={(event) => {
                  event.stopPropagation()
                  close(tab.id)
                }}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )
        })}
      </div>
      <div className="flex items-center gap-1 self-stretch border-l border-border px-1.5 max-md:border-l-0">
        {props.actions}
        <button type="button" className="flex h-8 w-8 items-center justify-center rounded-control hover:bg-muted" aria-label={t('tabs.new')} title={t('tabs.add')} onClick={props.onNew}>
          <Plus className="h-3.5 w-3.5" />
        </button>
      </div>
      {props.trailing && <div className="flex shrink-0 items-center gap-2 self-stretch border-l border-border px-2 max-md:min-w-0 max-md:flex-1 max-md:shrink max-md:justify-end" data-testid="client-module-controls">{props.trailing}</div>}

      {menu && menuIndex >= 0 && (
        <div className="rounded-control fixed z-[100] min-w-[200px] border border-border bg-popover p-1 text-popover-foreground shadow-md" role="menu" aria-label={t('tabs.menu')} style={{ left: menu.x, top: menu.y }} onMouseLeave={() => setMenu(null)}>
          {props.onDuplicate && <button type="button" role="menuitem" className={MENU_ITEM} onClick={() => run(() => props.onDuplicate?.(menu.id))}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{t('tabs.duplicate')}</button>}
          {props.onDuplicate && <hr className="-mx-1 my-1 border-t border-border" />}
          <button type="button" role="menuitem" className={MENU_ITEM} disabled={tabs[menuIndex]?.closeBlocked !== undefined} onClick={() => run(() => close(menu.id))}><X className="h-3.5 w-3.5" aria-hidden="true" />{t('common.close')}</button>
          <button type="button" role="menuitem" className={MENU_ITEM} disabled={tabs.length <= 1} onClick={() => guardBulk(tabs.length - 1, () => latest.current.onCloseOthers(menu.id))}><ListX className="h-3.5 w-3.5" aria-hidden="true" />{t('tabs.closeOthers')}</button>
          <button type="button" role="menuitem" className={MENU_ITEM} disabled={menuIndex === tabs.length - 1} onClick={() => guardBulk(tabs.length - menuIndex - 1, () => latest.current.onCloseToRight(menu.id))}><ArrowRightToLine className="h-3.5 w-3.5" aria-hidden="true" />{t('tabs.closeRight')}</button>
          <hr className="-mx-1 my-1 border-t border-border" />
          <button type="button" role="menuitem" className={cn(MENU_ITEM, 'text-destructive hover:bg-destructive/10 hover:text-destructive')} disabled={tabs.length <= 1} onClick={() => guardBulk(tabs.length, () => latest.current.onCloseAll())}><XCircle className="h-3.5 w-3.5" aria-hidden="true" />{t('tabs.closeAll')}</button>
        </div>
      )}

      {pendingClose && (
        <ConfirmDialog title={t('tabs.closeTabs')} onClose={() => setPendingClose(null)} footer={(
          <>
            <button type="button" className={TEXT_BUTTON} onClick={() => setPendingClose(null)}>{t('common.cancel')}</button>
            <button type="button" className={DANGER_BUTTON} onClick={() => {
              pendingClose.action()
              setPendingClose(null)
            }}>{t('common.close')}</button>
          </>
        )}>
          <p className="font-medium">{t('tabs.closeCount', { count: pendingClose.count })}</p>
          <p className="text-muted-foreground">{t('tabs.cantUndo')}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
