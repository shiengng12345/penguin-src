// Leaving Penguin always asks first. One dialog for every link that leaves the workbench: rendered text, Client
// and Broker content, and anything a future caller passes in. Mounted once (`LeaveSiteGuard`): it also catches any
// external <a> click inside the workbench (not inside a legacy module, which keeps its own behaviour), so no link
// can go round it. An address is parsed once, checked when it is clicked, and exactly
// the checked value is opened. http(s) elsewhere asks to leave; mailto: and tel: ask to open the mail or phone
// app; an address with a user name or password, and every other scheme (javascript:, data:, vbscript:, file:,
// blob:, filesystem: ...), is refused. There is no "trust this site": every time asks.
import { useEffect, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { ExternalLink as ExternalIcon } from 'lucide-react'

import { ConfirmDialog } from './ConfirmDialog'
import { PRIMARY_BUTTON, TEXT_BUTTON } from './controls'
import { UntrustedText } from './untrusted'
import { t } from '../../lib/i18n'

export type LeaveTarget =
  | { kind: 'inside' }
  | { kind: 'outside'; href: string; host: string }
  | { kind: 'app'; href: string }
  | { kind: 'refused' }

/** Where an address goes from `base` (the app's own address). */
export function leaveTarget(href: string, base: string = window.location.href): LeaveTarget {
  let url: URL
  try {
    url = new URL(href, base)
  } catch {
    return { kind: 'refused' }
  }
  if (url.protocol === 'mailto:' || url.protocol === 'tel:') return { kind: 'app', href: url.href }
  if (url.username !== '' || url.password !== '') return { kind: 'refused' }
  // Compared by scheme and host, not `origin`: the packaged app runs on tauri://localhost, whose origin is "null".
  const here = new URL(base)
  if (here.host !== '' && url.protocol === here.protocol && url.host.toLowerCase() === here.host.toLowerCase()) return { kind: 'inside' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { kind: 'refused' }
  // url.host is ASCII (an IDN as punycode) with its port.
  return { kind: 'outside', href: url.href, host: url.host }
}

type Asked = { kind: 'outside'; href: string; host: string } | { kind: 'app'; href: string }
let pending: Asked | null = null
const listeners = new Set<() => void>()
const publish = (next: Asked | null): void => { pending = next; for (const listener of listeners) listener() }

/**
 * Ask before going to `href`. An address on this site opens as asked; one elsewhere, or a mail or phone address,
 * waits for the person's Continue; anything else is refused. Returns what happened, for its caller and tests.
 */
export function askToLeave(href: string): LeaveTarget['kind'] {
  const target = leaveTarget(href)
  if (target.kind === 'outside' || target.kind === 'app') publish(target)
  else if (target.kind === 'inside') window.location.assign(href)
  return target.kind
}

/** The desktop shell: the system browser or mail/phone app opens it, never the app's own window. */
const inDesktopShell = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** The only place the product opens another site or app: exactly the value the dialog showed. */
function leave(asked: Asked): void {
  if (inDesktopShell()) {
    void import('@tauri-apps/plugin-shell').then(({ open }) => open(asked.href)).catch(() => undefined)
    return
  }
  if (asked.kind === 'app') window.location.assign(asked.href)
  else window.open(asked.href, '_blank', 'noopener,noreferrer')
}

/** Clicks the guard owns: inside the workbench, and not inside a legacy module. */
function guarded(event: Event): boolean {
  const start = event.target instanceof Element ? event.target : null
  return start?.closest('.pg-workbench') != null && start.closest('.penguin-legacy') === null
}

/**
 * A link that may leave. Elsewhere it has no href, so the browser's own "open in new tab" cannot go round the
 * dialog; it names its host on hover; a click checks the address again. On this site it is a plain link.
 */
export function ExternalLink(props: { href: string; children: ReactNode; className?: string }): ReactElement {
  const target = leaveTarget(props.href)
  if (target.kind === 'refused') return <span className={props.className}>{props.children}</span>
  if (target.kind === 'inside') return <a className={props.className} href={props.href}>{props.children}</a>
  const host = target.kind === 'outside' ? target.host : target.href
  return <button type="button" className={`pg-outbound ${props.className ?? ''}`} data-host={host} title={t('kit.untrusted.link', { host })} onClick={() => askToLeave(props.href)}>{props.children}</button>
}

const XLINK = 'http://www.w3.org/1999/xlink'

/** The address of the link (HTML or SVG, `href` or `xlink:href`) a click landed in, if any. */
function linkOf(event: Event): string | null {
  const start = event.target instanceof Element ? event.target : null
  const anchor = start?.closest('a')
  if (!anchor) return null
  return anchor.getAttribute('href') ?? anchor.getAttributeNS(XLINK, 'href')
}

/** Mounted once at the root: the dialog, and the catch for any external link click on the page. */
export function LeaveSiteGuard(): ReactElement | null {
  const asked = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => pending, () => null)
  useEffect(() => {
    const onClick = (event: Event): void => {
      if (!guarded(event)) return
      const href = linkOf(event)
      if (href === null) return
      // A download attribute is no exception: a browser ignores it on another origin and simply goes there.
      const target = leaveTarget(href)
      if (target.kind === 'inside') return
      event.preventDefault()
      if (target.kind === 'outside' || target.kind === 'app') publish(target)
    }
    // No browser menu ("open in new tab", "copy link") on a link that leaves: that would go round the dialog.
    const onMenu = (event: Event): void => {
      if (!guarded(event)) return
      const href = linkOf(event)
      if (href !== null && leaveTarget(href).kind !== 'inside') event.preventDefault()
    }
    document.addEventListener('click', onClick, true)
    document.addEventListener('auxclick', onClick, true)
    document.addEventListener('contextmenu', onMenu, true)
    return () => {
      document.removeEventListener('click', onClick, true)
      document.removeEventListener('auxclick', onClick, true)
      document.removeEventListener('contextmenu', onMenu, true)
    }
  }, [])
  if (asked === null) return null
  const close = (): void => publish(null)
  const app = asked.kind === 'app'
  return (
    <ConfirmDialog
      title={app ? t('kit.leave.appTitle') : t('kit.leave.title')}
      onClose={close}
      footer={(
        <>
          <button type="button" className={TEXT_BUTTON} onClick={close}>{t('common.cancel')}</button>
          <button type="button" className={PRIMARY_BUTTON} data-testid="leave-site-continue" onClick={() => { leave(asked); close() }}>
            <ExternalIcon aria-hidden="true" />{t('kit.leave.continue')}
          </button>
        </>
      )}
    >
      <div data-testid="leave-site-dialog" className="flex flex-col gap-2">
        {app ? <p>{t('kit.leave.appOpens')}</p> : (
          <>
            <p>{t('kit.leave.goingTo')}</p>
            <p data-testid="leave-site-host" className="break-all bg-warning/15 px-2 py-1 font-mono text-base font-semibold text-foreground"><UntrustedText text={asked.host} links={false} /></p>
          </>
        )}
        <p className="text-muted-foreground">{t('kit.leave.fullAddress')}</p>
        <p data-testid="leave-site-url" className="break-all font-mono text-xs"><UntrustedText text={asked.href} links={false} /></p>
        {!app && <p className="text-muted-foreground">{t('kit.leave.mayRedirect')}</p>}
      </div>
    </ConfirmDialog>
  )
}
