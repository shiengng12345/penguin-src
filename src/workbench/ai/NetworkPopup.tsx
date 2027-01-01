// The status bar's network pill (「网络 3/4 通」) and the centred popup it opens: every checked intranet address as a table
// row (module, site · env, up / down, why or how fast), plus one static row for what is not checked (logs).
// Motion as the gates: the popup rises in, rows come in turn, a dot whose state changed pulses once;
// the pill rings twice when one more service goes down. Reduced motion: nothing moves.
import { useEffect, useRef, useState, type ReactElement } from 'react'

import { Check, Wifi, WifiOff } from 'lucide-react'

import { cn } from '@/lib/utils'
import { PRIMARY_BUTTON, TEXT_BUTTON, useModalFocus } from '../components/page'
import { copyTextToClipboard } from '../lib/clipboard'
import { motionWanted, useLeave, useListMotion, useSettle } from '../vault/motion'
import { a, useAiLanguage } from './ai.strings'
import { networkDiagnostics, type NetCheck, type NetworkStatus } from './aiApi'
import { answeredText, downModules, moduleName, NetDot, placeText, reasonText, recheckNetwork, useNetworkStatus } from './network'

const RING_MS = 3300

/** The popup's state mark: good green, a service down red, still checking grey (RULES.md status colours). */
const MARK_TONE = { up: 'border-[var(--pg-ok)] text-[var(--pg-ok)]', down: 'border-[var(--pg-err)] text-[var(--pg-err)]', checking: 'border-[var(--pg-off)] text-muted-foreground' } as const

const keyOf = (check: NetCheck): string => `${check.module}|${check.site ?? ''}|${check.env ?? ''}|${check.extra ?? ''}|${check.target}`

function pillState(status: NetworkStatus): 'down' | 'up' | 'checking' {
  return status.checks.some((check) => check.state === 'down') ? 'down' : status.up === status.total ? 'up' : 'checking'
}

/** The status bar's pill. Hidden while nothing is checked; the hook stays mounted (its first call starts the AI bridge). */
export function NetworkPill(): ReactElement | null {
  useAiLanguage()
  const status = useNetworkStatus()
  const [open, setOpen] = useState(false)
  const { shown, leaving } = useLeave(open)
  const down = status?.checks.filter((check) => check.state === 'down').length ?? 0
  const lastDown = useRef(0)
  const [ringing, setRinging] = useState(false)
  useEffect(() => {
    if (down > lastDown.current && motionWanted()) setRinging(true)
    lastDown.current = down
  }, [down])
  useEffect(() => {
    if (!ringing) return
    const timer = window.setTimeout(() => setRinging(false), RING_MS)
    return () => window.clearTimeout(timer)
  }, [ringing])
  if (!status || status.total === 0) return null
  const state = pillState(status)
  const label = a('net.pill', { up: status.up, total: status.total })
  return (
    <>
      <button type="button" aria-label={label} title={label} aria-haspopup="dialog" data-testid="network-pill" data-state={state} onClick={() => setOpen(true)}
        className={cn('relative inline-flex h-5 shrink-0 items-center gap-1.5 rounded-tip px-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-[var(--pg-hover)] hover:text-foreground', ringing && 'pg-net-ring')}>
        <span>{a('net.pill_word')}</span>
        <span className="flex items-center gap-1 font-semibold tabular-nums text-foreground"><NetDot state={state} className="h-[7px] w-[7px]" />{status.up}/{status.total}</span>
      </button>
      {shown && <NetworkDialog status={status} leaving={leaving} onClose={() => setOpen(false)} />}
    </>
  )
}

/** The popup: built like ConfirmDialog (centred, scrim closes, Escape closes, focus kept inside). */
export function NetworkDialog(props: { status: NetworkStatus; onClose(): void; leaving?: boolean }): ReactElement {
  useAiLanguage()
  const { status, onClose, leaving = false } = props
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, onClose)
  useEffect(() => {
    document.addEventListener('penguin:close-all-dialogs', onClose)
    return () => document.removeEventListener('penguin:close-all-dialogs', onClose)
  }, [onClose])
  const [doing, setDoing] = useState<'recheck' | 'copy' | null>(null)
  const [failed, setFailed] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const recheckMotion = useSettle(doing === 'recheck', failed)
  const run = async (what: 'recheck' | 'copy', action: () => Promise<void>): Promise<void> => {
    setDoing(what); setFailed(false); setNote(null)
    try { await action() } catch (error) { setFailed(true); setNote(error instanceof Error ? error.message : String(error)) } finally { setDoing(null) }
  }
  const downs = downModules(status)
  const allUp = status.total > 0 && status.up === status.total
  const mark = downs.length > 0 ? 'down' : allUp ? 'up' : 'checking'
  const title = downs.length > 0 ? a('net.title_down', { names: downs.map(moduleName).join(a('net.and')) }) : allUp ? a('net.title_up') : a('net.title_checking')
  const keys = status.checks.map(keyOf)
  const byKey = new Map(status.checks.map((check) => [keyOf(check), check]))
  const rows = useListMotion('network', keys, (key) => byKey.get(key)?.state)
  const leave = leaving ? ' pg-leave' : ''
  return (
    <div inert={leaving} className="fixed inset-0 z-50 grid place-items-center overflow-auto p-4">
      <div className={`pg-scrim-in${leave} absolute inset-0 bg-[var(--pg-scrim)]`} onClick={onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-labelledby="network-dialog-title" data-state="open" data-pg-popup="" data-testid="network-dialog"
        className={`pg-dialog-in${leave} relative flex w-full max-w-[700px] flex-col overflow-hidden rounded-popup border border-border bg-card text-foreground shadow-[var(--pg-shadow-popup)]`}>
        <header className="flex items-center gap-4 px-6 pb-3.5 pt-6 max-md:px-4">
          {/* The state in its colour, not a mascot: the popup opens from the status bar on every page (mascot only twice). */}
          <span aria-hidden="true" data-testid="network-mark" data-state={mark} className={cn('inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-round border-[1.5px] border-solid', MARK_TONE[mark])}>
            {mark === 'down' ? <WifiOff className="h-[18px] w-[18px]" /> : mark === 'up' ? <Check className="h-[18px] w-[18px]" /> : <Wifi className="h-[18px] w-[18px]" />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-xs text-muted-foreground">{a('net.eyebrow')}</div>
            <h2 id="network-dialog-title" className="text-[22px] font-semibold leading-tight" data-testid="network-title">{title}</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">{a('net.lede')}</p>
          </div>
          <div className="shrink-0 text-right max-md:hidden" data-testid="network-count">
            <b className="text-[28px] font-bold tabular-nums tracking-tight">{status.up}/{status.total}</b>
            <span className="block text-xs text-muted-foreground">{a('net.count_unit')}</span>
          </div>
        </header>
        <div className="overflow-x-auto px-4 pb-1.5">
          <table className="w-full min-w-[520px] border-collapse text-[13.5px]" data-testid="network-table">
            <thead>
              <tr className="text-left text-[11.5px] text-muted-foreground">
                {(['net.col_module', 'net.col_place', 'net.col_state', 'net.col_note'] as const).map((key) => (
                  <th key={key} className="border-b border-border px-2.5 py-2 font-semibold">{a(key)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {status.checks.map((check) => {
                const key = keyOf(check)
                const motion = rows.row(key)
                const detail = check.ok === true ? answeredText(check.latencyMs) : check.reason ? reasonText(check.reason) : a('net.state_checking')
                return (
                  <tr key={key} data-testid="network-row" data-state={check.state} className={cn('border-b border-border', motion.className)} style={motion.style}>
                    <td className="px-2.5 py-[11px]" title={check.target}>{check.module === 'extra' ? check.extra ?? moduleName('extra') : moduleName(check.module)}</td>
                    <td className="px-2.5 py-[11px]">{placeText(check)}</td>
                    <td className="px-2.5 py-[11px]">
                      <span className={cn('inline-flex items-center gap-[7px] font-semibold', check.state === 'up' ? 'text-[var(--pg-ly-ok-ink)]' : check.state === 'down' ? 'text-destructive' : 'font-normal text-muted-foreground')}>
                        <NetDot state={check.state} className={rows.dot(key)} />{a(`net.state_${check.state}`)}
                      </span>
                    </td>
                    <td className="px-2.5 py-[11px] text-[12.5px] text-muted-foreground">{detail}{check.openedAnyway && <span data-testid="network-row-opened"> · {a('net.opened_anyway')}</span>}</td>
                  </tr>
                )
              })}
              <tr data-testid="network-row-not-checked" data-state="not_checked">
                <td className="px-2.5 py-[11px]">{a('net.not_checked_name')}</td>
                <td className="px-2.5 py-[11px]">{a('net.not_checked_place')}</td>
                <td className="px-2.5 py-[11px]"><span className="inline-flex items-center gap-[7px] text-muted-foreground"><NetDot state="not_checked" />{a('net.state_not_checked')}</span></td>
                <td className="px-2.5 py-[11px] text-[12.5px] text-muted-foreground">{a('net.not_checked_note')}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <footer className="flex flex-wrap items-center gap-3 border-t border-border bg-muted/40 px-[22px] py-3.5 max-md:px-4">
          <span className="text-[12.5px] text-muted-foreground">{a('net.every', { seconds: status.roundEverySeconds })}</span>
          {note && <span role="status" className="pg-message-in text-[12.5px] text-muted-foreground" data-testid="network-note">{note}</span>}
          <span className="flex-1" />
          <button type="button" className={TEXT_BUTTON} disabled={doing !== null} data-testid="network-copy"
            onClick={() => void run('copy', async () => { await copyTextToClipboard(await networkDiagnostics()); setNote(a('net.copied')) })}>{a('net.copy')}</button>
          <button type="button" className={TEXT_BUTTON} data-pg-close="" onClick={onClose} data-testid="network-close">{a('net.close')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, recheckMotion)} disabled={doing !== null} data-testid="network-recheck"
            onClick={() => void run('recheck', async () => { await recheckNetwork() })}>{doing === 'recheck' ? a('net.checking_now') : a('net.recheck')}</button>
        </footer>
      </section>
    </div>
  )
}
