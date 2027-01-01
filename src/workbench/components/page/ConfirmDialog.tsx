import { useRef, type ReactElement, type ReactNode } from 'react'
import { X } from 'lucide-react'

import { ICON_BUTTON } from './controls'
import { useModalFocus } from './DataTable'
import { t } from '../../lib/i18n'

/** A small confirmation: centred over the page, Escape or × cancels; never taller than the window (a long body scrolls
 *  between the fixed head and foot). `leaving` (useLeave): closed, it fades out, and nothing in it answers meanwhile. `popup`: under 768 px it stays a centred popup instead of filling the screen (as
 *  SLS ⌘K does). */
export function ConfirmDialog(props: { title: string; onClose(): void; children: ReactNode; footer: ReactNode; wide?: boolean; leaving?: boolean; popup?: boolean }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const leave = props.leaving ? ' pg-leave' : ''
  return (
    <div inert={props.leaving} className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4">
      <div className={`pg-scrim-in${leave} absolute inset-0 bg-[var(--pg-scrim)]`} onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" data-state="open" aria-modal="true" aria-label={props.title} data-pg-popup={props.popup ? '' : undefined}
        className={`pg-dialog-in${leave} relative flex max-h-[calc(100dvh-2rem)] w-full ${props.wide ? 'max-w-[760px]' : 'max-w-[440px]'} flex-col rounded-popup border border-border bg-card shadow-[var(--pg-shadow-popup)]`}>
        <header className="flex items-center gap-3 border-b border-border px-4 py-2.5">
          <h3 className="min-w-0 flex-1 truncate text-base font-semibold">{props.title}</h3>
          <button type="button" data-pg-close="" aria-label={t('common.closeNamed', { name: props.title })} onClick={props.onClose} className={ICON_BUTTON}><X className="h-4 w-4" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3 text-sm">{props.children}</div>
        <footer className="flex flex-wrap justify-end gap-2 border-t border-border px-4 py-2.5">{props.footer}</footer>
      </section>
    </div>
  )
}
