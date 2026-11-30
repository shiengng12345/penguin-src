// "Ask me first": an AI asked, through MCP, for an operation set to "Ask me". The frozen request is shown here:
// site and environment, the operation, the content or a left/right diff, and the AI's reason. No answer within the
// request's time (300 s) is a rejection (Rust decides that; the countdown only shows it). "Don't ask again for
// 1 hour" lives in the app's memory only, and only where Rust offers it (canRemember). The buttons arm only
// ARM_MS after a request appears, and a click needs its own press after that: a click meant for a request that
// was just withdrawn never lands on the next one.
import { useEffect, useRef, useState, type ReactElement } from 'react'

import { ThemedMascotImg } from '@/components/common/ThemedMascotImg'
import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { a, useAiLanguage } from './ai.strings'
import { confirmReady, onConfirm, onConfirmWithdrawn, respondConfirm, type ConfirmRequest } from './aiApi'

interface Waiting { request: ConfirmRequest; until: number }

export const ARM_MS = 750

/** "claude-code 2.1.0" -> "claude-code": the client as the owner knows it. */
export function clientName(client: string): string {
  const name = client.trim().split(/\s+/)[0] ?? ''
  return name === '' ? 'AI' : name
}

function placeOf(request: ConfirmRequest): string {
  if (!request.site) return a('confirm.all_sites')
  return request.env ? `${request.site}，${request.env}` : request.site
}

function Field(props: { label: string; children: ReactElement | string; testId?: string }): ReactElement {
  return (
    <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-3 border-b border-border py-2.5" data-testid={props.testId}>
      <span className="text-muted-foreground">{props.label}</span>
      <span className="min-w-0 break-words font-medium">{props.children}</span>
    </div>
  )
}

export function AiConfirmDialog(props: { waiting: Waiting; more: number; now: number; onAnswer(approve: boolean, remember: boolean): void }): ReactElement {
  useAiLanguage()
  const { request } = props.waiting
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(false)
  // A press that began after the buttons armed: only then does a pointer click count.
  const pressedAfterArm = useRef(false)
  const reject = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    reject.current?.focus()
    setArmed(false)
    pressedAfterArm.current = false
    const timer = setTimeout(() => setArmed(true), ARM_MS)
    return () => clearTimeout(timer)
  }, [request.id])
  const seconds = Math.max(0, Math.ceil((props.waiting.until - props.now) / 1000))
  const answer = (approve: boolean): void => {
    if (busy) return
    setBusy(true)
    props.onAnswer(approve, approve && remember && request.canRemember)
  }
  const click = (approve: boolean) => (event: { detail: number }): void => {
    // detail 0: keyboard (focus starts on Reject, so reaching Allow is deliberate).
    if (!armed || (event.detail > 0 && !pressedAfterArm.current)) return
    answer(approve)
  }
  const press = (): void => { if (armed) pressedAfterArm.current = true }
  const summary = request.summary
  return (
    <div className="fixed inset-0 z-[60] grid place-items-start justify-items-center overflow-auto p-4 pt-[17vh]"
      onKeyDown={(event) => { if (event.key === 'Escape') answer(false) }}>
      <div className="absolute inset-0 bg-black/30" aria-hidden="true" />
      <section role="alertdialog" aria-modal="true" aria-labelledby="ai-confirm-title" aria-describedby="ai-confirm-via" data-testid="ai-confirm"
        className={`relative flex w-full ${summary.diff ? 'max-w-[760px]' : 'max-w-[460px]'} flex-col rounded-card border border-border bg-card px-6 pb-[18px] pt-6 shadow-xl`}>
        <header className="flex items-center gap-3">
          <ThemedMascotImg pose="umbrella" alt="" draggable={false} className="h-10 w-10 shrink-0 rounded-card object-contain" />
          <div className="min-w-0">
            <h2 id="ai-confirm-title" className="text-base font-semibold" data-testid="ai-confirm-title">
              {a('confirm.wants', { client: clientName(request.client), title: summary.title })}
            </h2>
            <p id="ai-confirm-via" className="text-sm text-muted-foreground">{a('confirm.via')}</p>
            <p className="text-xs text-muted-foreground" data-testid="ai-confirm-ai-supplied">{a('confirm.ai_supplied')}</p>
          </div>
        </header>
        <div className="my-[18px] border-t border-border text-sm">
          <Field label={a('confirm.place')} testId="ai-confirm-place">{placeOf(request)}</Field>
          {summary.target !== '' && <Field label={a('confirm.target')}>{summary.target}</Field>}
          <Field label={a('confirm.operation')} testId="ai-confirm-operation">{summary.operation}</Field>
          {summary.diff ? (
            <div className="grid grid-cols-2 gap-3 border-b border-border py-2.5" data-testid="ai-confirm-diff">
              {([['confirm.current', summary.diff[0]], ['confirm.proposed', summary.diff[1]]] as const).map(([label, text]) => (
                <div key={label} className="min-w-0">
                  <div className="mb-1 text-xs text-muted-foreground">{a(label)}</div>
                  <pre className="max-h-[260px] overflow-auto whitespace-pre-wrap break-words rounded-control bg-muted px-2.5 py-2 font-mono text-xs">{text}</pre>
                </div>
              ))}
            </div>
          ) : summary.payloadPreview !== '' && (
            <Field label={a('confirm.payload')} testId="ai-confirm-payload">
              <pre className="max-h-[200px] overflow-auto whitespace-pre-wrap break-words font-mono text-xs font-normal">{summary.payloadPreview}</pre>
            </Field>
          )}
          <Field label={a('confirm.reason')} testId="ai-confirm-reason">
            <span className="font-normal">{summary.aiReason?.trim() ? summary.aiReason : a('confirm.no_reason')}</span>
          </Field>
        </div>
        {request.canRemember && (
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} data-testid="ai-confirm-remember" className="h-4 w-4" />
            {a('confirm.remember')}
          </label>
        )}
        <footer className="mt-[18px] flex items-center gap-2">
          <span className="min-w-0 flex-1 text-xs text-muted-foreground" data-testid="ai-confirm-countdown">
            {a('confirm.countdown', { seconds })}{props.more > 0 ? ` · ${a('confirm.more', { count: props.more })}` : ''}
          </span>
          <button ref={reject} type="button" className={TEXT_BUTTON} disabled={busy} aria-disabled={!armed} onPointerDown={press} onClick={click(false)} data-testid="ai-confirm-reject">{a('confirm.reject')}</button>
          <button type="button" className={PRIMARY_BUTTON} disabled={busy || !armed} onPointerDown={press} onClick={click(true)} data-testid="ai-confirm-allow">{a('confirm.allow')}</button>
        </footer>
      </section>
    </div>
  )
}

/** Mount once at the app root: tells Rust the dialog can answer, then shows each request in turn. */
export function AiConfirmHost(): ReactElement | null {
  const [queue, setQueue] = useState<Waiting[]>([])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    let alive = true
    const add = (request: ConfirmRequest): void => {
      setQueue((current) => current.some((w) => w.request.id === request.id) ? current : [...current, { request, until: Date.now() + request.timeoutSeconds * 1000 }])
    }
    const drop = (id: string): void => setQueue((current) => current.filter((w) => w.request.id !== id))
    const stops = [onConfirm(add), onConfirmWithdrawn(drop)]
    // Ready only after the listeners are on, so no request is shown to nobody.
    void Promise.all(stops).then(() => confirmReady()).then((pending) => { if (alive) pending.forEach(add) }).catch(() => {})
    return () => {
      alive = false
      for (const stop of stops) void stop.then((off) => off()).catch(() => {})
    }
  }, [])
  const head = queue[0]
  useEffect(() => {
    if (!head) return
    const timer = setInterval(() => {
      const t = Date.now()
      setNow(t)
      // Rust has rejected it by now; leave the screen too.
      setQueue((current) => current.filter((w) => w.until > t - 2000))
    }, 1000)
    return () => clearInterval(timer)
  }, [head])
  if (!head) return null
  return (
    <AiConfirmDialog key={head.request.id} waiting={head} more={queue.length - 1} now={now}
      onAnswer={(approve, remember) => {
        void respondConfirm(head.request.id, approve, remember).catch(() => {})
        setQueue((current) => current.filter((w) => w.request.id !== head.request.id))
      }} />
  )
}
