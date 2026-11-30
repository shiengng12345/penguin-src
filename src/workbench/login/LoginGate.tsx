// The Lark sign-in gate: while nobody is signed in, the whole app is not rendered at all (not inert behind a sheet like
// the SASE gate): a static, content-free backdrop sits behind the page, so no module polls or queries. Wraps App in
// main.tsx; Rust refuses every other command meanwhile (lark_login::ALLOWED_WHILE_LOCKED). Owner-approved mock:
// docs/upgrade/final/mockups/penguin-login-2026-11-28 (motion B 「活泼」, as the SASE gate). Sizes: 560 px column (720
// while waiting), a 150 px penguin, 32 px title, 17 px text, a 52 px Lark button. Reduced motion: nothing moves.
import { useEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { Copy, ExternalLink, RefreshCw } from 'lucide-react'

import { ThemedMascotImg, type MascotPose } from '@/components/common/ThemedMascotImg'
import { useAppStore } from '@/lib/store'
import { cn } from '../features/workbench/cn'
import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { copyTextToClipboard } from '../lib/clipboard'
import { formatDate, languageTag } from '../lib/i18n'
import { workbenchThemeAttributes } from '../lib/theme'
import { motionWanted } from '../vault/motion'
import { beginLogin, cancelLogin, hasBackend, recheckLogin, reopenBrowser, signedIn, useLarkLogin, type LoginStatus } from './loginApi'
import { l, until, useLoginLanguage, type LoginKey } from './login.strings'

const GATE_BUTTON = 'pg-ly-press h-11 px-[18px] text-[15px]'
/** The approved Lark button (option C): Lark's soft blue, a deep blue in dark mode. */
const LARK_BUTTON = 'pg-ly-press inline-flex h-[52px] items-center justify-center gap-3 rounded-control pl-5 pr-[26px] text-[17px] font-semibold transition-colors bg-[#e1eaff] text-[#245bdb] hover:bg-[#d1defe] [[data-theme=dark]_&]:bg-[oklch(0.32_0.08_260)] [[data-theme=dark]_&]:text-[#c9d8ff] [[data-theme=dark]_&]:hover:bg-[oklch(0.36_0.09_260)] disabled:opacity-60'
/** How long 登录好了 shows before the app opens. */
const WELCOME_MS = 1400

type Tone = 'bad' | 'warn' | 'quiet' | 'ok'

function Dot(props: { tone: Tone }): ReactElement {
  const color = props.tone === 'ok' ? 'bg-success' : props.tone === 'bad' ? 'bg-destructive' : props.tone === 'warn' ? 'bg-warning' : 'bg-muted-foreground/40'
  return <span aria-hidden="true" className={`h-2.5 w-2.5 shrink-0 rounded-round ${color}`} data-tone={props.tone} />
}

/** A row of the state card: a dot, what it is, and (right) a detail. */
interface Row { tone: Tone; text: ReactNode; right?: ReactNode }

function Card(props: { rows: Row[]; shake?: boolean }): ReactElement {
  return (
    <div className={cn('mb-[26px] rounded-card border border-border bg-card px-5 py-1 text-left text-[15px]', props.shake && motionWanted() && 'pg-ly-shake')} data-testid="lark-gate-card">
      {props.rows.map((row, index) => (
        <div key={index} className={cn('flex items-center gap-3 py-3.5', index > 0 && 'border-t border-border')}>
          <Dot tone={row.tone} /><span className="min-w-0">{row.text}</span>
          {row.right !== undefined && <span className="ml-auto shrink-0 text-right text-[14px] text-muted-foreground">{row.right}</span>}
        </div>
      ))}
    </div>
  )
}

const larkCode = (code: number | null | undefined): ReactNode => (code == null ? undefined : <>{l('gate.lark_error')} <span className="font-mono text-[13.5px]">{code}</span></>)

function LarkButton(props: { label?: string; onClick(): void; busy: boolean }): ReactElement {
  return (
    <button type="button" className={LARK_BUTTON} disabled={props.busy} onClick={props.onClick} data-testid="lark-gate-browser">
      <img src="/brands/lark.png" alt="" className="h-[26px] w-[26px]" draggable={false} />{props.label ?? l('gate.browser')}
    </button>
  )
}

/** Behind the locked gate nothing of the workbench is drawn: a static backdrop of blank blocks. */
export function GateBackdrop(): ReactElement {
  const block = 'block rounded-card border border-border bg-card shadow-sm'
  return (
    <div aria-hidden="true" className="absolute inset-0 flex gap-1.5 bg-muted/40 p-1.5 blur-[2px]" data-testid="lark-gate-backdrop">
      <span className="w-[68px] shrink-0 rounded-card bg-muted max-md:hidden" />
      <div className="flex min-w-0 flex-1 border border-border">
        <span className="w-[212px] shrink-0 border-r border-border bg-muted max-lg:hidden" />
        <div className="grid min-w-0 max-w-[920px] flex-1 content-start gap-4 px-7 py-6">
          <i className={cn(block, 'h-[132px]')} />
          <div className="grid grid-cols-2 gap-4 max-md:grid-cols-1"><i className={cn(block, 'h-[210px]')} /><i className={cn(block, 'h-[210px]')} /></div>
          <i className={cn(block, 'h-[150px]')} />
        </div>
      </div>
    </div>
  )
}

/** The countdown to the link's expiry, from Lark's own `expires_in`: amber for its last 30 seconds. */
function CodeLeft(props: { expiresAt: number; now: number; total: number }): ReactElement {
  const left = Math.max(0, Math.round((props.expiresAt - props.now) / 1000))
  const part = props.total > 0 ? Math.min(1, left / props.total) : 0
  const late = left <= 30
  return (
    <span className={cn('absolute -bottom-[13px] left-1/2 inline-flex -translate-x-1/2 items-center gap-1.5 whitespace-nowrap rounded-round bg-card py-[3px] pl-1.5 pr-[11px] text-[13.5px] shadow-[0_0_0_1px_var(--color-border)]', late ? 'text-warning' : 'text-muted-foreground')} data-testid="lark-gate-left">
      <svg viewBox="0 0 16 16" className="h-[18px] w-[18px] -rotate-90" aria-hidden="true">
        <circle cx="8" cy="8" r="7" fill="none" strokeWidth="3" className="stroke-border" />
        <circle cx="8" cy="8" r="7" fill="none" strokeWidth="3" strokeLinecap="round" strokeDasharray="44" strokeDashoffset={(44 * (1 - part)).toFixed(1)} className={late ? 'stroke-warning' : 'stroke-primary'} />
      </svg>
      {l('gate.waiting.left', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}
    </span>
  )
}

/** Each refusal Rust names, and its words; a code the page does not know says 「登录没成功」 with the code. */
const REASON_WORDS: Record<string, [LoginKey, LoginKey]> = {
  denied: ['reason.denied.title', 'reason.denied.lead'],
  link_expired: ['reason.link_expired.title', 'reason.link_expired.lead'],
  not_allowed: ['reason.not_allowed.title', 'reason.not_allowed.lead'],
  not_published: ['reason.not_published.title', 'reason.not_published.lead'],
  secret_changed: ['reason.secret_changed.title', 'reason.secret_changed.lead'],
  app_changed: ['reason.app_changed.title', 'reason.app_changed.lead'],
  extra_scope: ['reason.extra_scope.title', 'reason.extra_scope.lead'],
  no_scope: ['reason.no_scope.title', 'reason.no_scope.lead'],
  token_reused: ['reason.token_reused.title', 'reason.token_reused.lead'],
  session_expired: ['reason.session_expired.title', 'reason.session_expired.lead'],
  renewal_off: ['reason.renewal_off.title', 'reason.renewal_off.lead'],
  account_gone: ['reason.account_gone.title', 'reason.account_gone.lead'],
  other_tenant: ['reason.other_tenant.title', 'reason.other_tenant.lead'],
  other_person: ['reason.other_person.title', 'reason.other_person.lead'],
  scopes_not_enabled: ['reason.scopes_not_enabled.title', 'reason.scopes_not_enabled.lead'],
  policy_challenge: ['reason.policy_challenge.title', 'reason.policy_challenge.lead'],
  policy_refused: ['reason.policy_refused.title', 'reason.policy_refused.lead'],
  unreachable: ['reason.unreachable.title', 'reason.unreachable.lead'],
  status_failed: ['reason.status_failed.title', 'reason.status_failed.lead'],
}
const OTHER_WORDS: [LoginKey, LoginKey] = ['reason.other.title', 'reason.other.lead']
const STEPS: Array<[string, LoginKey, LoginKey]> = [['1', 'gate.waiting.step1', 'gate.waiting.step1_sub'], ['2', 'gate.waiting.step2', 'gate.waiting.step2_sub']]

/** One reason's words: its title, lead, and the card rows only that reason has. */
function reasonPage(status: LoginStatus): { title: string; lead: string; rows: Row[]; button?: string; retry?: boolean; plainButton?: boolean } {
  const reason = status.reason
  const code = reason?.code ?? ''
  const [title, lead] = REASON_WORDS[code] ?? OTHER_WORDS
  const base = { title: l(title), lead: l(lead, { code: code || '?' }), rows: [] as Row[] }
  switch (code) {
    case 'not_allowed': return { ...base, rows: [{ tone: 'bad', text: l('reason.not_allowed.row'), right: larkCode(reason?.larkCode ?? 20010) }], button: l('gate.switch_account'), retry: true }
    case 'secret_changed': return { ...base, rows: [{ tone: 'bad', text: l('reason.secret_changed.row'), right: larkCode(reason?.larkCode) }, { tone: 'quiet', text: l('reason.secret_changed.row2') }], plainButton: true }
    case 'extra_scope': return { ...base, rows: [...(reason?.scopes ?? []).map((scope): Row => ({ tone: 'bad', text: l('reason.extra_scope.row'), right: <span className="font-mono">{scope}</span> })), { tone: 'quiet', text: l('gate.nothing_saved') }], button: l('reason.extra_scope.button') }
    case 'token_reused': return { ...base, rows: [{ tone: 'warn', text: l('reason.token_reused.row') }, { tone: 'quiet', text: l('reason.token_reused.row2'), right: larkCode(reason?.larkCode) }], button: l('reason.token_reused.button') }
    case 'session_expired': return { ...base, rows: reason?.lastName ? [{ tone: 'quiet', text: l('reason.session_expired.row', { name: reason.lastName }) }] : [] }
    case 'other_tenant': return { ...base, rows: [{ tone: 'bad', text: l('reason.other_tenant.row') }], button: l('gate.switch_account') }
    case 'no_scope': return { ...base, rows: [{ tone: 'quiet', text: l('gate.nothing_saved') }] }
    case 'scopes_not_enabled': return { ...base, rows: [{ tone: 'bad', text: <span className="font-mono text-[13px]">{status.requestedScopes.join(' ')}</span>, right: larkCode(reason?.larkCode) }] }
    case 'denied': case 'link_expired': case 'app_changed': return base
    default: return { ...base, rows: reason?.larkCode != null ? [{ tone: 'bad', text: base.title, right: larkCode(reason.larkCode) }] : [] }
  }
}

/** The page over the backdrop, for every closed state (and the short welcome). `now` fixes the clock (tests, shots). */
export function LoginGatePage(props: { status: LoginStatus; now?: number; welcome?: string | null }): ReactElement {
  useLoginLanguage()
  const { status } = props
  const [moving] = useState(motionWanted)
  const [ticking, setNow] = useState(() => Date.now())
  const now = props.now ?? ticking
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const waiting = status.phase === 'waiting' && status.flow !== null
  const [total] = useState(() => (status.flow ? Math.max(1, Math.round((status.flow.expiresAt - Date.now()) / 1000)) : 600))
  useEffect(() => {
    if (props.now !== undefined || (!waiting && status.phase !== 'offline')) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [props.now, waiting, status.phase])
  const run = (action: () => Promise<void>) => async (): Promise<void> => {
    setBusy(true); setNote(null); setFailed(null)
    try { await action() } catch (error) { setFailed(error instanceof Error ? error.message : String(error)) } finally { setBusy(false) }
  }
  const begin = run(beginLogin)
  const stopped: Row = { tone: 'quiet', text: l('gate.stopped'), right: l('gate.stopped_value') }
  const foot = <p className="mt-5 text-balance text-[14px] text-muted-foreground">{l('gate.ai_foot')}</p>
  const mascot = (pose: MascotPose) => (
    <div className={cn('relative mx-auto h-[150px] w-[150px]', moving && 'pg-gate-idle')} data-testid="lark-gate-mascot">
      <ThemedMascotImg pose={pose} alt="" draggable={false} className="h-[150px] w-[150px] object-contain" />
      {moving && <span aria-hidden="true" className="pg-gate-glint" />}
    </div>
  )
  let body: ReactElement
  if (props.welcome != null) {
    body = (
      <div className="m-auto w-[560px] max-w-full text-center" data-testid="lark-gate-welcome">
        <div className="relative mx-auto grid h-[150px] w-[150px] place-items-center">
          <span className="absolute inset-0 rounded-round border-[3px] border-success" />
          <Avatar src={status.identity?.avatar ?? null} name={props.welcome} className={cn('h-[122px] w-[122px] text-[44px]', moving && 'pg-gate-hop')} />
        </div>
        <h1 className="mt-[18px] text-[32px] font-semibold leading-[1.25]">{l('gate.welcome.title')}</h1>
        <p className="mt-2.5 text-[17px] text-muted-foreground">{l('gate.welcome.lead', { name: props.welcome })}</p>
      </div>
    )
  } else if (waiting && status.flow) {
    const flow = status.flow
    body = (
      <div className="m-auto w-[720px] max-w-full text-center" data-testid="lark-gate-waiting">
        <h1 className="text-[32px] font-semibold leading-[1.25]">{l('gate.waiting.title')}</h1>
        <p className="mb-7 mt-2.5 text-balance text-[17px] leading-[1.6] text-muted-foreground">{l('gate.waiting.lead')}</p>
        <div className="mb-6 grid grid-cols-[auto_minmax(0,1fr)] items-center gap-[26px] rounded-card border border-border bg-card p-[22px] text-left max-md:grid-cols-1">
          <div role="group" aria-label={l('gate.waiting.code')} className="relative grid min-w-[232px] justify-items-center gap-1.5 rounded-card bg-muted px-[18px] pb-[30px] pt-5 shadow-[0_0_0_1px_var(--color-border)]">
            <small className="text-[14px] text-muted-foreground">{l('gate.waiting.code')}</small>
            <b className="font-mono text-[34px] font-bold tracking-[0.06em]" data-testid="lark-gate-code">{flow.userCode}</b>
            <CodeLeft expiresAt={flow.expiresAt} now={now} total={total} />
          </div>
          <ol className="m-0 grid list-none gap-4 p-0 text-[16px]">
            {STEPS.map(([n, step, sub]) => (
              <li key={n} className="grid grid-cols-[28px_minmax(0,1fr)] items-start gap-2.5">
                <span className="grid h-[26px] w-[26px] place-items-center rounded-round bg-muted text-[13.5px] font-semibold">{n}</span>
                <span>{l(step)}<span className="mt-1 block text-[14px] text-muted-foreground">{l(sub)}</span></span>
              </li>
            ))}
          </ol>
        </div>
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button" className={cn(PRIMARY_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void run(reopenBrowser)()} data-testid="lark-gate-reopen"><ExternalLink />{l('gate.waiting.reopen')}</button>
          <button type="button" className={cn(TEXT_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void run(cancelLogin)()} data-testid="lark-gate-cancel">{l('gate.waiting.cancel')}</button>
        </div>
        <div className="mt-4 flex flex-wrap justify-center gap-x-[22px] gap-y-2">
          <button type="button" className="inline-flex items-center gap-1.5 text-[14px] font-medium text-primary hover:underline [&>svg]:h-4 [&>svg]:w-4" data-testid="lark-gate-copy"
            onClick={() => void copyTextToClipboard(flow.verificationUrl).then(() => setNote(l('gate.waiting.copied')))}><Copy />{l('gate.waiting.copy')}</button>
          <button type="button" className="inline-flex items-center gap-1.5 text-[14px] font-medium text-primary hover:underline [&>svg]:h-4 [&>svg]:w-4" disabled={busy} onClick={() => void begin()} data-testid="lark-gate-new-link"><RefreshCw />{l('gate.waiting.new_link')}</button>
        </div>
        {note && <p role="status" className="pg-message-in mt-3 text-[14px] text-muted-foreground">{note}</p>}
        <p className="mt-4 text-balance text-[14px] text-muted-foreground">{l('gate.waiting.keep', { minutes: Math.max(1, Math.round(total / 60)) })}</p>
        <p className="mt-5 inline-flex items-center gap-2 text-[14px] text-muted-foreground" data-testid="lark-gate-asking">
          <span aria-hidden="true" className={cn('h-2 w-2 rounded-round bg-primary', moving && 'pg-gate-breathe')} />{l('gate.waiting.asking', { seconds: flow.interval })}
        </p>
      </div>
    )
  } else {
    let page: { title: string; lead: string; rows: Row[]; button?: string; retry?: boolean; plainButton?: boolean; fine?: boolean; check?: boolean }
    if (status.phase === 'checking') page = { title: l('gate.checking.title'), lead: l('gate.checking.lead'), rows: [] }
    else if (status.phase === 'app_unavailable') page = { title: l('gate.app_unavailable.title'), lead: l('gate.app_unavailable.lead'), rows: [] }
    else if (status.phase === 'offline') {
      const verified = status.identity?.verifiedAt ?? now
      page = {
        title: l('gate.offline.title'), lead: l('gate.offline.lead'), check: true,
        rows: [{ tone: 'bad', text: l('gate.offline.row', { time: formatDate(new Date(verified), { dateStyle: 'short', timeStyle: 'short' }) }), right: l('gate.offline.row_right') },
          ...(status.nextCheckAt ? [{ tone: 'quiet' as Tone, text: l('gate.offline.next'), right: until(status.nextCheckAt, now) }] : [])],
      }
    } else if (status.reason) page = reasonPage(status)
    else page = { title: l('gate.signed_out.title'), lead: l('gate.signed_out.lead'), rows: [], fine: true }
    const refused = status.reason !== null && status.phase === 'signed_out'
    body = (
      <div className="m-auto w-[560px] max-w-full text-center" data-testid="lark-gate-page" data-reason={status.reason?.code ?? status.phase}>
        {mascot(status.phase === 'checking' ? 'ski' : status.phase === 'offline' || status.phase === 'app_unavailable' || status.reason ? 'umbrella' : 'wave')}
        <h1 className="mt-[18px] text-balance text-[32px] font-semibold leading-[1.25]" data-testid="lark-gate-title">{page.title}</h1>
        <p className="mb-7 mt-2.5 text-balance text-[17px] leading-[1.6] text-muted-foreground">{page.lead}</p>
        {status.phase !== 'checking' && (
          <>
            {page.rows.length > 0 && <Card rows={[...page.rows, stopped]} shake={refused} />}
            <div className="flex flex-wrap justify-center gap-3">
              {page.check
                ? <button type="button" className={cn(PRIMARY_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void run(recheckLogin)()} data-testid="lark-gate-recheck"><RefreshCw />{l('gate.retry_now')}</button>
                : page.plainButton || status.phase === 'app_unavailable'
                  ? <button type="button" className={cn(TEXT_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void begin()} data-testid="lark-gate-retry"><RefreshCw />{l('gate.retry')}</button>
                  : <LarkButton label={page.button} busy={busy} onClick={() => void begin()} />}
              {page.retry && <button type="button" className={cn(TEXT_BUTTON, GATE_BUTTON)} disabled={busy} onClick={() => void begin()} data-testid="lark-gate-retry"><RefreshCw />{l('gate.retry')}</button>}
            </div>
            {page.fine && <p className="mx-auto mt-4 max-w-[520px] text-balance text-[14px] text-muted-foreground">{l('gate.fine')}</p>}
            {page.rows.length === 0 && <div className="mt-[18px]"><Card rows={[stopped]} /></div>}
          </>
        )}
        {failed && <p role="alert" className="pg-message-in mt-3 text-[14px] text-destructive">{failed}</p>}
        {foot}
      </div>
    )
  }
  const theme = workbenchThemeAttributes(useAppStore((state) => state.theme))
  return (
    <div className={cn('pg-workbench pg-layered pg-gate absolute inset-0 z-[75] flex overflow-auto bg-background/70 p-4 text-foreground backdrop-blur-[10px]', moving && 'pg-gate-in')}
      {...theme} lang={languageTag()} data-testid="lark-gate" data-phase={status.phase}>
      <div role="alertdialog" aria-modal="true" className="pg-gate-sheet m-auto flex w-full justify-center">{body}</div>
    </div>
  )
}

/** The person's Lark photo (downloaded and kept by Rust), or their first letter. */
export function Avatar(props: { src: string | null; name: string | null; className?: string }): ReactElement {
  if (props.src) return <img src={props.src} alt="" draggable={false} className={cn('shrink-0 rounded-round object-cover', props.className)} data-testid="lark-avatar" />
  const letter = [...(props.name ?? '').trim()][0] ?? '?'
  return <span aria-hidden="true" className={cn('inline-grid shrink-0 place-items-center rounded-round bg-gradient-to-br from-[#8db8ff] to-[#9b7ff2] font-semibold text-white', props.className)} data-testid="lark-avatar">{letter}</span>
}

/** Wraps the whole app (main.tsx): signed in (or a build without the sign-in), the app; else the gate, the app unmounted. */
export function LoginGate(props: { children: ReactNode }): ReactElement {
  const status = useLarkLogin()
  const [welcome, setWelcome] = useState<string | null>(null)
  const last = useRef(status?.phase)
  useEffect(() => {
    const before = last.current
    last.current = status?.phase
    if (before === 'waiting' && signedIn(status)) {
      setWelcome(status?.identity?.name ?? '')
      const timer = window.setTimeout(() => setWelcome(null), WELCOME_MS)
      return () => window.clearTimeout(timer)
    }
    return undefined
  }, [status])
  if (!hasBackend()) return <>{props.children}</>
  const open = status !== null && (status.phase === 'not_set_up' || signedIn(status))
  if (open && welcome === null) return <>{props.children}</>
  const theme = workbenchThemeAttributes(useAppStore.getState().theme)
  return (
    <div className="pg-workbench relative h-screen w-full overflow-hidden bg-background max-md:h-dvh" {...theme} style={{ ...theme.style } as CSSProperties} data-testid="lark-gate-root">
      <GateBackdrop />
      {status !== null && <LoginGatePage status={status} welcome={welcome} />}
    </div>
  )
}
