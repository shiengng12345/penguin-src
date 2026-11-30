// The SASE gate: Penguin is usable only while the company intranet answers through Aliyun SASE. While it is blocked
// the whole app sits behind this page (inert, blurred); the MCP tools refuse too (Rust writes gate-state.json).
// Penguin never controls SASE: it can open the SASE app, check again, copy diagnostics, and, after 8 s,
// "use anyway (this time)" for at most 4 hours.
// Size and motion as the approved Lark login gate (owner 2026-11-28, option B「活泼」; classes in components/page/motion.css):
// the page fades in and rises, the card's rows rise in turn, a dot whose state changed pulses once, a stepped line fills
// toward Rust's next round and the intranet dot breathes while that round runs; the penguin bobs, its sparkle glints, and
// when the intranet answers the card settles green, the penguin hops and the page fades off the app (already usable).
// A wake's grace only fades it. Reduced motion: nothing moves, every state shows. A hidden window pauses it all, the
// page's every-second tick too.
import { createContext, useContext, useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'

import { ThemedMascotImg } from '@/components/common/ThemedMascotImg'
import { cn } from '@/lib/utils'
import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { copyTextToClipboard } from '../lib/clipboard'
import { formatDate } from '../lib/i18n'
import { motionWanted, useLeave, useListMotion, useSettle } from '../vault/motion'
import { a, useAiLanguage } from './ai.strings'
import { gateDiagnostics, gateOpenSase, gateOverride, gateRecheck, gateStatus, onGate, type GateStatus } from './aiApi'

/** The card's settle, then the 280 ms fade after it: how long the page stays once the intranet answers. */
const LEAVE_PASSED_MS = 860
/** A wake's grace opened it: the fade only. */
const LEAVE_MS = 280
/** The round line's steps a second: it looks smooth, and does a sixth of a smooth line's redraws under the blur. */
const ROUND_STEPS_PER_SECOND = 10
// The radius is the house button's (rounded-control, from TEXT_BUTTON/PRIMARY_BUTTON).
const GATE_BUTTON = 'pg-ly-press h-11 px-[18px] text-[15px]'

/** The gate's state, kept current from Rust's events. `null` until the first answer. */
export function useGateStatus(): [GateStatus | null, (next: GateStatus) => void] {
  const [status, setStatus] = useState<GateStatus | null>(null)
  useEffect(() => {
    let alive = true
    const stop = onGate((next) => { if (alive) setStatus(next) })
    // The first call also starts the gate and the AI bridge in Rust.
    void gateStatus().then((first) => { if (alive) setStatus((current) => current ?? first) }).catch(() => {})
    return () => { alive = false; void stop.then((off) => off()).catch(() => {}) }
  }, [])
  return [status, setStatus]
}

/** Whether the window is out of sight (minimised, another space): the page's loops wait then. */
function useWindowHidden(): boolean {
  const [hidden, setHidden] = useState(() => document.hidden)
  useEffect(() => {
    const read = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [])
  return hidden
}

/** Whether Rust's next round should be running now: its wait since the last answer is over. */
function useRoundDue(lastRoundAt: number | null, everySeconds: number): boolean {
  const [due, setDue] = useState(false)
  useEffect(() => {
    setDue(false)
    if (lastRoundAt === null) return
    const timer = window.setTimeout(() => setDue(true), Math.max(0, lastRoundAt + everySeconds * 1000 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [lastRoundAt, everySeconds])
  return due
}

/** The line toward Rust's next round. Its start is read once per round (keyed by lastRoundAt): the page re-renders
 *  every second, and a delay read each time would push the running fill on a second at a time. */
function RoundLine(props: { lastRoundAt: number; everySeconds: number }): ReactElement {
  // An answer may come in mid-second: the line starts where that round's wait already is.
  const [delay] = useState(() => -Math.min(Date.now() - props.lastRoundAt, props.everySeconds * 1000))
  const style = { '--pg-round': `${props.everySeconds}s`, '--pg-round-steps': props.everySeconds * ROUND_STEPS_PER_SECOND, animationDelay: `${delay}ms` } as CSSProperties
  return <span aria-hidden="true" className="pg-gate-round" data-testid="sase-gate-round" style={style} />
}

function Dot(props: { tone: 'ok' | 'bad' | 'quiet'; className?: string }): ReactElement {
  const color = props.tone === 'ok' ? 'bg-success' : props.tone === 'bad' ? 'bg-destructive' : 'bg-muted-foreground/40'
  return <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-round ${color} ${props.className ?? ''}`} data-tone={props.tone} />
}

export function SaseGatePage(props: { status: GateStatus; onStatus(next: GateStatus): void; now?: number; leaving?: boolean }): ReactElement {
  useAiLanguage()
  const { status, leaving = false } = props
  const [moving] = useState(motionWanted)
  const [ticking, setNow] = useState(() => Date.now())
  const now = props.now ?? ticking
  const [doing, setDoing] = useState<'recheck' | 'open' | 'override' | 'copy' | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const busy = doing !== null
  const hidden = useWindowHidden()
  // Out of sight nothing needs the time; shown again, it is read at once (仍要使用 may be due by then).
  useEffect(() => {
    if (props.now !== undefined || hidden) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [props.now, hidden])
  const run = async (what: NonNullable<typeof doing>, action: () => Promise<GateStatus | void>): Promise<void> => {
    setDoing(what)
    setNote(null)
    setFailed(false)
    try {
      const next = await action()
      if (next) props.onStatus(next)
    } catch (error) {
      setFailed(true)
      setNote(error instanceof Error ? error.message : String(error))
    } finally {
      setDoing(null)
    }
  }
  const checking = status.phase === 'checking'
  const passed = status.open && status.phase === 'open'
  const canOverride = status.overrideAvailableAt !== null && now >= status.overrideAvailableAt
  const sase = status.saseRunning === true ? 'gate.sase_running' : status.saseRunning === false ? 'gate.sase_not_running' : 'gate.sase_unknown'
  const saseTone = status.saseRunning === true ? 'ok' : status.saseRunning === false ? 'bad' : 'quiet'
  const intranetTone = passed ? 'ok' : 'bad'
  const rows = useListMotion('sase-gate', ['app', 'intranet'], (key) => (key === 'app' ? saseTone : intranetTone))
  const due = useRoundDue(status.lastRoundAt, status.roundEverySeconds)
  const recheckMotion = useSettle(doing === 'recheck', failed)
  const openMotion = useSettle(doing === 'open', failed)
  // Leaving, the links stay as they were while blocked: the passing answer has no 仍要使用, and the row would jump.
  const overrideShown = useRef(canOverride)
  if (!leaving) overrideShown.current = canOverride
  const app = rows.row('app')
  const intranet = rows.row('intranet')
  const breathe = moving && !passed && (due || doing === 'recheck') ? 'pg-gate-breathe' : ''
  const mascot = !moving ? '' : leaving ? (passed ? 'pg-gate-hop' : '') : 'pg-gate-idle'
  return (
    <div className={`pg-workbench pg-gate absolute inset-0 z-[70] flex overflow-auto bg-background/85 p-4 backdrop-blur-[10px] ${leaving ? 'pg-gate-leave' : moving ? 'pg-gate-in' : ''}`}
      style={leaving && passed ? { '--pg-gate-hold': '560ms' } as CSSProperties : undefined}
      data-testid="sase-gate" data-phase={status.phase} data-hidden={hidden || undefined}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="sase-gate-title" className="pg-gate-sheet m-auto w-[560px] max-w-full text-center">
        {/* The penguin and its sparkle's glint move as one. */}
        <div className={`relative mx-auto h-[150px] w-[150px] ${mascot}`} data-testid="sase-gate-mascot">
          <ThemedMascotImg pose={checking ? 'ski' : passed ? 'cheer' : 'umbrella'} alt="" draggable={false} className="h-[150px] w-[150px] object-contain" />
          {moving && !leaving && <span aria-hidden="true" className="pg-gate-glint" data-testid="sase-gate-glint" />}
        </div>
        <h1 id="sase-gate-title" className="mt-[18px] text-[32px] font-semibold leading-[1.25]">{checking ? a('gate.checking_title') : a('gate.title')}</h1>
        <p className="mb-7 mt-2.5 text-balance text-[17px] leading-[1.6] text-muted-foreground">{checking ? a('gate.checking_lead') : a('gate.lead')}</p>
        {!checking && (
          <div className={`relative mb-[26px] overflow-hidden rounded-card border border-border bg-card px-5 py-1 text-left text-[15px] ${leaving && passed ? 'pg-done' : ''}`}
            style={{ '--pg-motion-stagger': '70ms' } as CSSProperties} data-testid="sase-gate-card">
            <div className={`flex items-center gap-3 border-b border-border py-3.5 ${app.className}`} style={app.style} data-testid="sase-gate-app">
              <Dot tone={saseTone} className={rows.dot('app')} />
              <span>{a(sase)}</span>
            </div>
            <div className={`flex items-center gap-3 py-3.5 ${intranet.className}`} style={intranet.style} data-testid="sase-gate-intranet">
              <Dot tone={intranetTone} className={rows.dot('intranet') || breathe} />
              <span>{passed ? a('gate.intranet_up') : a('gate.intranet_down')}</span>
            </div>
            {moving && !leaving && status.lastRoundAt !== null && (
              <RoundLine key={status.lastRoundAt} lastRoundAt={status.lastRoundAt} everySeconds={status.roundEverySeconds} />
            )}
          </div>
        )}
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button" className={cn(TEXT_BUTTON, GATE_BUTTON, recheckMotion)} disabled={busy} onClick={() => void run('recheck', gateRecheck)} data-testid="sase-gate-recheck">{a('gate.recheck')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, GATE_BUTTON, openMotion)} disabled={busy} onClick={() => void run('open', async () => { await gateOpenSase() })} data-testid="sase-gate-open">{a('gate.open_sase')}</button>
        </div>
        {!checking && (
          <div className="mt-4 flex flex-wrap justify-center gap-x-[22px] gap-y-2">
            {overrideShown.current && (
              <button type="button" className="pg-pop-in text-[14px] font-medium text-primary hover:underline" disabled={busy} onClick={() => void run('override', gateOverride)} data-testid="sase-gate-override">{a('gate.use_anyway')}</button>
            )}
            <button type="button" className="text-[14px] font-medium text-primary hover:underline" disabled={busy} data-testid="sase-gate-diagnostics"
              onClick={() => void run('copy', async () => { await copyTextToClipboard(await gateDiagnostics()); setNote(a('gate.copied')) })}>
              {a('gate.copy_diagnostics')}
            </button>
          </div>
        )}
        {note && <p role="status" className="pg-message-in mt-4 text-[14px] text-muted-foreground">{note}</p>}
        <p className="mt-5 text-balance text-[14px] text-muted-foreground">{a('gate.foot', { seconds: status.roundEverySeconds })}</p>
      </div>
    </div>
  )
}

/** Whether the SASE gate has answered and its page is gone: sheets that open by themselves (the first-run pages) wait
 *  for it, so they never play their entrance hidden behind the gate. Outside the gate (tests): ready. */
export const SaseReady = createContext(true)
export const useSaseReady = (): boolean => useContext(SaseReady)

/** Wraps the whole app. Open (or overridden): the app as usual. Otherwise the app stays behind the gate, inert. */
export function SaseGate(props: { children: ReactNode }): ReactElement {
  const [status, setStatus] = useGateStatus()
  // Before the first answer, and during the start/wake grace, the app shows; the bridge still refuses AI calls.
  const blocked = status !== null && !status.open && status.phase === 'blocked'
  const overrideUntil = status?.open && status.phase === 'blocked' ? status.overrideUntil : null
  const passed = status?.open === true && status.phase === 'open'
  const { shown, leaving } = useLeave(blocked, passed ? LEAVE_PASSED_MS : LEAVE_MS)
  // Leaving, the page shows the answer that opened it (green), or, opened only by a wake's grace, the last blocked one.
  const lastBlocked = useRef<GateStatus | null>(null)
  if (blocked) lastBlocked.current = status
  const page = leaving && !passed ? lastBlocked.current : status
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-testid="sase-gate-root">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col" inert={blocked} aria-hidden={blocked || undefined}>
        <SaseReady.Provider value={status !== null && !shown}>{props.children}</SaseReady.Provider>
      </div>
      {overrideUntil !== null && (
        <div role="status" className="pg-message-in absolute bottom-3 left-1/2 z-[65] -translate-x-1/2 rounded-control bg-warning/15 px-3 py-1 text-xs text-warning" data-testid="sase-gate-overridden">
          {a('gate.override_note', { time: formatDate(new Date(overrideUntil), { timeStyle: 'short' }) })}
        </div>
      )}
      {shown && page && <SaseGatePage status={page} onStatus={setStatus} leaving={leaving} />}
    </div>
  )
}
