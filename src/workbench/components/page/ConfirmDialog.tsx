import { useRef, type ReactElement, type ReactNode } from 'react'
import { X } from 'lucide-react'

import { ICON_BUTTON } from './controls'
import { useModalFocus } from './DataTable'
import { t } from '../../lib/i18n'

/** A small confirmation: centred over the page, Escape or × cancels. `leaving` (useLeave): closed, it fades out, and
 *  nothing in it answers meanwhile. */
export function ConfirmDialog(props: { title: string; onClose(): void; children: ReactNode; footer: ReactNode; wide?: boolean; leaving?: boolean }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const leave = props.leaving ? ' pg-leave' : ''
  return (
    <div inert={props.leaving} className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4">
      <div className={`pg-scrim-in${leave} absolute inset-0 bg-black/30`} onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" data-state="open" aria-modal="true" aria-label={props.title}
        className={`pg-dialog-in${leave} relative flex w-full ${props.wide ? 'max-w-[760px]' : 'max-w-[440px]'} flex-col border border-border bg-card shadow-xl`}>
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
