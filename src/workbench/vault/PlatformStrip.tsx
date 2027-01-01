// The platform token's warning for the whole app (PLAN D17, the approved mock's strip): the first row of the module
// area on every page, while the 平台令牌 runs out (快过期了), has expired or was refused. Its 换令牌 opens Settings ›
// 连接与凭据 › 平台 with the new token's field, from any page. It is a row of its own, so it never covers the page. The
// state is Rust's (`platform_state`, no network), read again when Rust says it changed (`platform-token`: also each whole
// hour left while it runs out, so its count never stands still). × puts it away until the state changes; it steps
// aside while the 平台 form is open.
import { useEffect, useState, type ReactElement } from 'react'
import { TriangleAlert, X } from 'lucide-react'

import { ICON_BUTTON, LAYERED } from '../components/page'
import { cn } from '../features/workbench/cn'
import { settingsRouteHash } from '../settings/settingsRoute'
import { useTokenTold } from './capabilities'
import { platformState, type PlatformState, type TokenState } from './opsApi'
import { o, useOpsLanguage } from './ops.strings'
import { leftIn, tokenStopped, usePlatformFormOpen } from './PlatformCard'

/** What the strip says for the token's state; null: nothing to warn about. A token that stopped says something stopped
 *  only where something goes through the platform (Rust's `routed`). */
function sentence(state: PlatformState | null | undefined): string | null {
  if (state?.token === 'expired') return o(state.routed ? 'plat.strip_dead' : 'plat.strip_dead_alone')
  if (state?.token === 'rejected') return o(state.routed ? 'plat.strip_refused' : 'plat.strip_refused_alone')
  if (state?.token === 'expiring' && state.me) return leftIn(state.me, ['plat.strip_soon', 'plat.strip_soon_hours', 'plat.strip_soon_under_hour'])
  return null
}

export function PlatformStrip(): ReactElement {
  useOpsLanguage()
  const told = useTokenTold()
  // undefined: no platform here (nothing read, or no answer).
  const [state, setState] = useState<PlatformState | undefined>(undefined)
  useEffect(() => {
    let live = true
    platformState(false).then((read) => { if (live) setState(read) }, () => { if (live) setState(undefined) })
    return () => { live = false }
  }, [told])
  const [closed, setClosed] = useState<TokenState | null>(null)
  // Put away for one state only: once Rust says another, the next warning shows (another token may reach that state).
  if (closed !== null && state && state.token !== closed) setClosed(null)
  const formOpen = usePlatformFormOpen()
  const words = sentence(state)
  const open = words !== null && closed !== state?.token && !formOpen
  // What it said last stays while it folds away.
  const [said, setSaid] = useState<{ words: string; stopped: boolean } | null>(null)
  if (open && (said?.words !== words || said.stopped !== tokenStopped(state!.token))) setSaid({ words, stopped: tokenStopped(state!.token) })
  return (
    // A flat row (RULES.md: no shadow outside popups): the warning's colour on its icon, a hairline under it.
    <div className={cn(LAYERED, 'grid shrink-0 bg-[var(--pg-main)] transition-[grid-template-rows] duration-[260ms] ease-out motion-reduce:transition-none', open ? 'grid-rows-[1fr] border-b border-solid border-border' : 'grid-rows-[0fr]')}
      data-testid="platform-strip" data-open={open ? '' : undefined}>
      <div className="min-h-0 overflow-hidden" inert={!open}>
        {said && (
          <div role="status" data-testid="platform-strip-say" data-stopped={said.stopped ? '' : undefined}
            className="flex h-9 min-w-0 items-center gap-2.5 pl-5 pr-2 text-[13px] text-foreground">
            <TriangleAlert aria-hidden="true" className={cn('h-4 w-4 shrink-0', said.stopped ? 'text-[var(--pg-err)]' : 'text-[var(--pg-wait)]')} />
            <span className="min-w-0 truncate">{said.words}</span>
            <a href={settingsRouteHash({ section: 'connections', platform: true })} className="shrink-0 font-medium text-foreground underline underline-offset-2" data-testid="platform-strip-renew">{o('creds.plat_renew')}</a>
            <span className="flex-1" />
            <button type="button" aria-label={o('common.close')} title={o('common.close')} onClick={() => setClosed(state?.token ?? null)}
              className={cn(ICON_BUTTON, 'h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5')} data-testid="platform-strip-close"><X aria-hidden="true" /></button>
          </div>
        )}
      </div>
    </div>
  )
}
