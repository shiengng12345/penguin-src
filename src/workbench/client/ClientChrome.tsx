import { useRef, type ReactElement, type ReactNode } from 'react'
import { X } from 'lucide-react'

import { useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { WorkbenchStatusBar } from '../features/workbench/WorkbenchFrame'

// The chrome around the Client workspace: the status bar and the dialog shell.

export type WorkbenchTheme = 'light' | 'dark'

export const CLIENT_VERSION = 'v0.1.0'

export function ClientStatusBar(props: { message: string; details?: string; error: boolean; onShortcuts: () => void }): ReactElement {
  return (
    <WorkbenchStatusBar label={t('penguin.statusBar')} message={props.message} onShortcuts={props.onShortcuts}>
      <span className="sr-only" data-testid="client-version"><span className="tabular-nums">{CLIENT_VERSION}</span> · Penguin</span>{/* i18n-ignore: the product name */}
    </WorkbenchStatusBar>
  )
}

/** The dialog: overlay, popover card, header with ×. */
export function ClientDialog(props: { label: string; onClose: () => void; children: ReactNode; wide?: boolean; icon?: ReactNode; actions?: ReactNode; sizeClassName?: string }): ReactElement {
  const panel = useRef<HTMLDivElement>(null)
  useModalFocus(panel, props.onClose)
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="pg-scrim-in fixed inset-0 z-50 bg-[var(--pg-scrim)]" onClick={props.onClose} />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={props.label}
        className={cn('pg-dialog-in relative z-50 flex flex-col overflow-hidden rounded-popup border border-border bg-popover text-popover-foreground shadow-[var(--pg-shadow-popup)]', props.sizeClassName ?? cn('max-h-[calc(100vh-2rem)] w-full', props.wide ? 'max-w-2xl' : 'max-w-lg'))}
        onClick={(event) => event.stopPropagation()}
      >
        <div data-testid="client-dialog-head" className="flex shrink-0 items-center justify-between border-b border-border px-4 py-2.5 max-md:flex-wrap max-md:gap-y-1 max-md:py-1">
          <strong className="flex min-w-0 items-center gap-2 text-sm font-semibold">{props.icon}{props.label}</strong>
          <div className="flex shrink-0 items-center gap-1.5">
          {props.actions}
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: props.label })} onClick={props.onClose} className="rounded-control p-1.5 text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground">
            <X className="h-4 w-4" />
          </button>
          </div>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4 text-sm">{props.children}</div>
      </div>
    </div>
  )
}
