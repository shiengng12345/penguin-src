import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode, type RefObject } from 'react'
import { Keyboard, PanelLeftClose, PanelLeftOpen, X } from 'lucide-react'

import { useCloseAtDesktop, useModalFocus } from '../../components/page'
import { useInShell } from '../../shell/slots'
import { t } from '../../lib/i18n'
import { cn } from './cn'
import { useStoredFlag } from './storedFlag'
import { ResizableColumn, ResizablePanels } from './ui'

// The workbench's frame, and nothing of what fills it: Penguin and the Broker pass their own panels.
// Their request models, send semantics and result panels are theirs.

export interface WorkbenchFrameProps {
  /** The row above everything: open tabs, or what is open, and what belongs to the whole page. */
  strip: ReactNode
  left: ReactNode
  leftLabel: string
  leftResizeLabel: string
  /** Under 768 px the left panel is a dialog, open only when asked for. */
  leftOpen: boolean
  leftOpenHead: ReactNode
  address: ReactNode
  centre: ReactNode
  right: ReactNode
  splitLabel: string
  /** In place of the centre | right split (the Broker's queue view on a topic); the split is not drawn. */
  main?: ReactNode
  /** The left panel can be hidden to a thin rail, remembered per person under `storageKey` (null: not known yet). */
  collapse?: { storageKey: string | null; collapseLabel: string; expandLabel: string }
}

const CollapseContext = createContext<{ collapse(): void; label: string; controls: string; button: RefObject<HTMLButtonElement | null> } | null>(null)

/** The left panel's "hide" button, for its own header; nothing where the frame has no collapse. */
export function ColumnCollapseButton(): ReactElement | null {
  const context = useContext(CollapseContext)
  if (!context) return null
  return (
    <button ref={context.button} type="button" aria-label={context.label} data-tip={context.label} aria-expanded="true" aria-controls={context.controls} data-testid="workbench-left-collapse" onClick={context.collapse}
      className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:hidden">
      <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
    </button>
  )
}

export function WorkbenchFrame(props: WorkbenchFrameProps): ReactElement {
  const [collapsed, setCollapsed] = useStoredFlag(props.collapse?.storageKey ?? null)
  const columnId = useId()
  // Focus follows the button that replaces the one pressed, so the keyboard is never dropped on the page.
  const expand = useRef<HTMLButtonElement>(null)
  const collapseButton = useRef<HTMLButtonElement>(null)
  const hidden = props.collapse !== undefined && collapsed
  // The left header is as tall as the request bar beside it, whatever its wrapping: the two lines under them meet.
  const bar = useRef<HTMLDivElement>(null)
  const [barHeight, setBarHeight] = useState<number | null>(null)
  useLayoutEffect(() => {
    const element = bar.current
    if (!element || typeof ResizeObserver === 'undefined') return undefined
    const measure = (): void => setBarHeight(element.getBoundingClientRect().height || null)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const collapse = props.collapse && { collapse: () => { setCollapsed(true); requestAnimationFrame(() => expand.current?.focus()) }, label: props.collapse.collapseLabel, controls: columnId, button: collapseButton }
  return (
    <div className="flex min-h-0 flex-1" style={barHeight ? ({ '--pg-client-bar-h': `${barHeight}px` } as CSSProperties) : undefined}>
      <div className="flex min-w-0 flex-1 flex-col">
        {props.strip}
        <div className="flex min-h-0 flex-1">
          {hidden && props.collapse && (
            // Collapsed: a thin rail with the way back; on a phone the panel is a dialog anyway.
            <div className={'flex w-10 shrink-0 flex-col items-center border-r border-border bg-card pt-1.5 max-md:hidden'} data-testid="workbench-left-rail">
              <button ref={expand} type="button" aria-label={props.collapse.expandLabel} data-tip={props.collapse.expandLabel} aria-expanded="false" aria-controls={columnId} data-testid="workbench-left-expand" onClick={() => { setCollapsed(false); requestAnimationFrame(() => collapseButton.current?.focus()) }}
                className="inline-flex h-8 w-8 items-center justify-center rounded-control text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          )}
          <CollapseContext.Provider value={collapse || null}>
          <ResizableColumn
            defaultWidth={240}
            minWidth={200}
            maxWidth={480}
            label={props.leftResizeLabel}
            rootProps={props.leftOpen
              ? { id: columnId, role: 'dialog', 'aria-modal': true, 'aria-label': props.leftLabel, className: cn('max-md:z-40 max-md:flex-col max-md:bg-card', hidden && 'md:hidden') }
              : { id: columnId, className: cn('max-md:hidden', hidden && 'hidden') }}
          >
            {props.leftOpen && props.leftOpenHead}
            {props.left}
          </ResizableColumn>
          </CollapseContext.Provider>
          <div className="flex min-w-0 flex-1 flex-col">
            <div ref={bar} className="shrink-0">{props.address}</div>
            {props.main ?? <ResizablePanels
              label={props.splitLabel}
              left={props.centre}
              right={props.right}
              defaultRatio={0.45}
              minRatio={0.25}
              maxRatio={0.75}
              minLeftPx={340}
              minRightPx={300}
            />}
          </div>
        </div>
      </div>
    </div>
  )
}

/** The left panel's title and close button, while it is a dialog. */
export function WorkbenchPanelHead(props: { title: string; onClose: () => void }): ReactElement {
  const head = useRef<HTMLDivElement>(null)
  useModalFocus(head, props.onClose)
  useCloseAtDesktop(props.onClose)
  return (
    <div ref={head} className="flex shrink-0 items-center justify-between border-b border-border pl-3 md:hidden">
      <strong className="text-sm font-semibold">{props.title}</strong>
      <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: props.title })} onClick={props.onClose} className="inline-flex items-center justify-center text-muted-foreground">
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

/** One height with the left panel's head. `after` is what opens from the bar and is not in its row. */
export function AddressBarRow(props: { testId: string; children: ReactNode; after?: ReactNode }): ReactElement {
  return (
    <div className="relative z-30 h-client-head shrink-0 border-b border-border bg-card max-lg:h-auto" data-testid={props.testId}>
      <div className="flex h-full items-center gap-2 px-3 max-lg:flex-wrap max-lg:py-2">{props.children}</div>
      {props.after}
    </div>
  )
}

/** The page's foot: whether this browser is online, and what a page wants beside it. */
export function WorkbenchStatusBar(props: { label: string; message: string; onShortcuts?: () => void; children?: ReactNode }): ReactElement {
  const inShell = useInShell()
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' || navigator.onLine !== false))
  useEffect(() => {
    const up = () => setOnline(true)
    const down = () => setOnline(false)
    window.addEventListener('online', up)
    window.addEventListener('offline', down)
    return () => {
      window.removeEventListener('online', up)
      window.removeEventListener('offline', down)
    }
  }, [])
  // Inside the frame its one status bar says the network and holds 快捷键 (ui-premium/RULES.md: one bar, never two
  // stacked); the page keeps only what screen readers hear.
  if (inShell) return <><p role="status" aria-live="polite" className="sr-only">{props.message}</p>{props.children}</>
  return (
    <footer role="contentinfo" aria-label={props.label} className="flex h-7 shrink-0 items-center gap-2 border-t border-border bg-background px-2 text-xs text-muted-foreground">
      <div aria-label={online ? t('penguin.networkOnline') : t('penguin.networkOffline')} title={online ? t('penguin.online') : t('penguin.offlineHint')} className="flex items-center gap-1.5 px-1.5 py-0.5">
        <span data-pg-round="" className={cn('h-2 w-2 rounded-round', online ? 'bg-success' : 'bg-destructive')} aria-hidden="true" />
        <span>{online ? t('penguin.online') : t('penguin.offline')}</span>
      </div>
      {props.onShortcuts && (
        <button type="button" title={t('penguin.shortcutsTitle')} onClick={props.onShortcuts} className="flex items-center gap-1 px-1.5 py-0.5 transition-colors hover:bg-accent hover:text-foreground max-md:hidden">
          <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{t('penguin.shortcuts')}</span>
        </button>
      )}
      {/* Messages show as notifications; these stay for screen readers. */}
      <p role="status" aria-live="polite" className="sr-only">{props.message}</p>
      {props.children}
    </footer>
  )
}
