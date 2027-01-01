// "Ask me first": an AI asked, through MCP, for an operation set to "Ask me". The frozen request is shown here in look
// A「一句话」(owner 2026-12-24, 「我只是要知道重点罢了：什么环境，什么服务，什么 action」): who asks, one sentence, the
// three cells 环境 / 服务·对象 / 动作 and what the call is (all decided in Rust, `readable::facts`), every 注意 / 小心,
// the AI's reason, then one 详情 fold with the section cards of look B, the 提示 lines and the raw content. A vault_patch
// (Rust gives `readable.cards`) shows instead, wider: the reason in full, 注意, how each new value was made, and each
// secret's JSON now and after the write side by side (owner 12-27, look A 左右对比). No answer within the request's time (300 s) is a
// rejection (Rust decides that; the countdown only shows it). "Don't ask again for 1 hour" lives in the app's memory
// only, and only where Rust offers it (canRemember). The buttons arm only ARM_MS after a request appears, and a click
// needs its own press after that: a click meant for a request that was just withdrawn never lands on the next one.
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react'

import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { tn } from '../lib/i18n'
import { a } from './ai.strings'
import { confirmReady, onConfirm, onConfirmWithdrawn, respondConfirm, type ConfirmRequest, type ReadableSection, type SecretCard, type WarningLevel } from './aiApi'
import { humanizePayload, type ShownRow } from './confirmHumanize'
import { Breakable, Card, FactCell, LEVEL_DOT, Notice, Place, Rows, useSay } from './confirmParts'
import { PatchJson } from './PatchJson'

interface Waiting { request: ConfirmRequest; until: number }

/** A section card, with its line under the rows when Rust gives one (a vault_patch source: how the value was made).
 *  `untagged`: its title already says whose the values are (a value Penguin made or copied). */
function SectionCard(props: { section: ReadableSection; untagged?: boolean }): ReactElement {
  const say = useSay()
  const { section } = props
  return (
    <Card title={say(section.title)} testId="ai-confirm-section">
      <Rows rows={section.rows} untagged={props.untagged} />
      {section.note && <p className="border-t border-border px-3 py-1.5 text-xs text-muted-foreground" data-testid="ai-confirm-section-note">{say(section.note)}</p>}
    </Card>
  )
}

/** One secret a vault_patch writes (look A 左右对比, vault-patch-popup/frames-json/A-side-*): its number when there are
 *  more, its path (wraps after "/"), then the secret's JSON now and after the write, side by side. Memoised: the
 *  dialog's 1-second countdown never re-renders these rows (a big secret with its folds opened is every row). */
const SecretCardView = memo(function SecretCardView(props: { card: SecretCard; step: number | null }): ReactElement {
  const say = useSay()
  const { card } = props
  return (
    <section className="min-w-0 rounded-control border border-border" data-testid="ai-confirm-secret-card">
      <h3 className="flex items-start gap-2 border-b border-border px-3 py-1.5">
        {props.step !== null && <span className="mt-px grid h-[18px] min-w-[18px] shrink-0 place-items-center rounded-round bg-muted text-[11.5px] font-semibold">{props.step}</span>}
        <span className="min-w-0 flex-1 break-words font-mono text-[13px] font-semibold" data-testid="ai-confirm-secret-path"><Breakable text={`${card.mount}/${card.path}`} /></span>
      </h3>
      <div className="px-3 pb-3 pt-2">
        <PatchJson before={card.before} after={card.after} opened={card.opened} sets={card.sets} beforeOrder={card.beforeOrder} afterOrder={card.afterOrder}
          heads={[
            <><strong>{a('confirm.patch_now')}</strong> <span className="text-muted-foreground">{a('confirm.patch_now_version', { n: card.base })}</span></>,
            <><strong>{a('confirm.patch_after')}</strong> <span className="text-muted-foreground">{card.writes ? a('confirm.patch_after_version', { n: card.base + 1 }) : a('confirm.patch_same_version', { n: card.base })}</span></>,
          ]} />
        {card.notes.map((n, index) => <p key={index} className="mt-1.5 text-xs text-muted-foreground" data-testid="ai-confirm-secret-note">{say(n)}</p>)}
      </div>
    </section>
  )
})

export const ARM_MS = 750

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'

/** "claude-code 2.1.0" -> "claude-code": the client as the owner knows it. */
export function clientName(client: string): string {
  const name = client.trim().split(/\s+/)[0] ?? ''
  return name === '' ? 'AI' : name
}

/** The next stop when Tab (Shift+Tab) leaves `index` among `count`; from outside the dialog, the first (last) one. */
export function trapStep(count: number, index: number, backwards: boolean): number {
  if (index < 0) return backwards ? count - 1 : 0
  return (index + (backwards ? count - 1 : 1)) % count
}

export function AiConfirmDialog(props: { waiting: Waiting; more: number; now: number; onAnswer(approve: boolean, remember: boolean): void }): ReactElement {
  const say = useSay()
  const { request } = props.waiting
  const summary = request.summary
  const [remember, setRemember] = useState(false)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState(false)
  // A press that began after the buttons armed: only then does a pointer click count.
  const pressedAfterArm = useRef(false)
  const answered = useRef(false)
  const reject = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [below, setBelow] = useState(false)
  // What had focus before the dialog: it gets it back when the dialog goes.
  const [opener] = useState(() => (typeof document === 'undefined' ? null : document.activeElement as HTMLElement | null))
  useEffect(() => {
    reject.current?.focus()
    setArmed(false)
    pressedAfterArm.current = false
    const timer = setTimeout(() => setArmed(true), ARM_MS)
    return () => clearTimeout(timer)
  }, [request.id])
  const seconds = Math.max(0, Math.ceil((props.waiting.until - props.now) / 1000))
  const answer = (approve: boolean): void => {
    if (busy || answered.current) return
    answered.current = true
    setBusy(true)
    props.onAnswer(approve, approve && remember && request.canRemember)
  }
  const answerRef = useRef(answer)
  answerRef.current = answer
  // Escape rejects and Tab stays inside, wherever focus is (a click on the scrim leaves it on the page): this dialog
  // sits over everything, so it takes these two keys before any other dialog's handler.
  useEffect(() => {
    const keys = (event: KeyboardEvent): void => {
      const root = panel.current
      if (!root) return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); answerRef.current(false); return }
      if (event.key !== 'Tab') return
      const stops = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE))
      if (stops.length === 0) return
      event.preventDefault()
      event.stopPropagation()
      stops[trapStep(stops.length, stops.indexOf(document.activeElement as HTMLElement), event.shiftKey)]?.focus()
    }
    window.addEventListener('keydown', keys, true)
    return () => {
      window.removeEventListener('keydown', keys, true)
      if (!panel.current?.isConnected && opener?.isConnected) opener.focus()
    }
  }, [opener])
  const measure = useCallback((): void => {
    const el = scroller.current
    if (el) setBelow(el.scrollTop + el.clientHeight < el.scrollHeight - 4)
  }, [])
  useEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    for (const el of [scroller.current, content.current]) if (el) observer.observe(el)
    return () => observer.disconnect()
  }, [measure])
  const click = (approve: boolean) => (event: { detail: number }): void => {
    // detail 0: keyboard (focus starts on Reject, so reaching Allow is deliberate).
    if (!armed || (event.detail > 0 && !pressedAfterArm.current)) return
    answer(approve)
  }
  const press = (): void => { if (armed) pressedAfterArm.current = true }

  const readable = summary.readable ?? null
  const facts = summary.facts ?? null
  // vault_patch: the secrets' JSON on the first screen, with the reason first (owner 12-27, look A).
  const cards = readable?.cards ?? []
  const humanised = useMemo(() => (readable === null && summary.diff === null ? humanizePayload(summary.payloadPreview) : null), [readable, summary.diff, summary.payloadPreview])
  const place = readable?.place ?? { site: request.site, env: request.env, derivedFrom: null }
  const warnings = readable?.warnings ?? []
  // Every 注意 and 小心 on the first screen, each on its own line; 提示 in the details.
  const loud = warnings.filter((w) => w.level !== 'info')
  const quiet = warnings.filter((w) => w.level === 'info')
  const level: WarningLevel = warnings.some((w) => w.level === 'danger') ? 'danger' : warnings.some((w) => w.level === 'warn') ? 'warn' : 'info'
  const wide = summary.diff !== null || (readable?.sections.some((s) => s.rows.some((r) => r.value.kind === 'change')) ?? false)
  const client = clientName(request.client)
  const both = (text: string) => ({ zh: text, en: text })
  const targetRows: ShownRow[] = [
    ...(summary.target !== '' ? [{ label: both(a('confirm.target')), rawKey: null, value: { kind: 'text' as const, text: summary.target }, change: null, source: 'ai' as const, depth: 0 }] : []),
    { label: both(a('confirm.operation')), rawKey: null, value: { kind: 'text', text: summary.operation }, change: null, source: 'ai', depth: 0, testId: 'ai-confirm-operation' },
  ]
  const raw = [summary.payloadPreview, summary.diff ? `${a('confirm.current')}:\n${summary.diff[0]}\n\n${a('confirm.proposed')}:\n${summary.diff[1]}` : ''].filter((part) => part !== '').join('\n\n')
  // Folded raw content, unless what is on screen already is that raw text. With `readable`, it also keeps the target
  // and operation as Penguin records them (the readable view replaces those rows).
  const showRaw = readable !== null || (raw !== '' && (humanised !== null || (summary.diff !== null && summary.payloadPreview !== '')))
  // What "don't ask again" remembers (Rust's remember key): the operation, the target, and the request's own site and
  // env, never a place read from the parameters.
  const rememberPlace = [request.site, request.env].filter((part): part is string => part !== null && part !== '').join(' ')
  const rememberScope = [
    summary.target !== ''
      ? a('confirm.remember_scope', { target: summary.target, place: rememberPlace !== '' ? a('confirm.remember_place', { place: rememberPlace }) : a('confirm.remember_no_place') })
      : a('confirm.remember_scope_any', { place: rememberPlace !== '' ? a('confirm.remember_place', { place: rememberPlace }) : a('confirm.remember_no_place') }),
    place.derivedFrom ? a('confirm.remember_derived', { from: place.derivedFrom }) : '',
  ].filter((part) => part !== '').join(' ')
  const hasPlace = (place.site ?? '') !== '' || (place.env ?? '') !== ''
  const reason = summary.aiReason?.trim() ?? ''
  // A change through the platform: the platform keeps this text in its own record, so the label is 原因 (PLAN D11).
  const reasonTitle = readable?.reasonTitle ? say(readable.reasonTitle) : a('confirm.reason')
  const [open, setOpen] = useState(false)
  const scope = useRef<HTMLParagraphElement>(null)
  // 「管哪些？」: the details open at the sentence that says what the 1-hour choice covers.
  const showScope = (): void => {
    setOpen(true)
    requestAnimationFrame(() => scope.current?.scrollIntoView?.({ block: 'nearest' }))
  }
  const rowCount = cards.length > 0 ? 0 : readable?.sections.reduce((n, s) => n + s.rows.length, 0) ?? 0
  const hint = [rowCount > 0 ? tn('aiBridge.confirm.more_rows', rowCount) : '', quiet.length > 0 ? tn('aiBridge.confirm.more_notes', quiet.length) : '', showRaw ? a('confirm.more_raw') : ''].filter((part) => part !== '').join(' · ')
  // Once the 1-hour box is ticked, what it covers is on the first screen, not in 详情: for Jenkins it is wider than the
  // 环境 cell says (the site and env read from parameters do not count).
  const scopeShown = remember && request.canRemember
  const tick = (on: boolean): void => {
    setRemember(on)
    if (on) requestAnimationFrame(() => scope.current?.scrollIntoView?.({ block: 'nearest' }))
  }
  const scopeLine = (
    <p ref={scope} className="border-l-2 border-border py-0.5 pl-2.5 text-[12.5px] text-muted-foreground" data-testid="ai-confirm-scope">
      {request.canRemember
        ? <span data-testid="ai-confirm-remember-scope">{rememberScope}</span>
        : <span data-testid="ai-confirm-never">{a('confirm.never_remember')}</span>}
    </p>
  )
  const sentence = facts ? say(facts.sentence) : readable ? say(readable.headline) : summary.title

  return (
    <div className="fixed inset-0 z-[60] grid place-items-center p-4">
      <div className="pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]" aria-hidden="true" />
      <section ref={panel} role="alertdialog" aria-modal="true" aria-labelledby="ai-confirm-title" aria-describedby="ai-confirm-via ai-confirm-facts" data-testid="ai-confirm"
        className={`pg-dialog-in relative flex max-h-[calc(100vh-32px)] w-full ${cards.length > 0 ? 'max-w-[1120px]' : wide ? 'max-w-[760px]' : 'max-w-[640px]'} flex-col overflow-hidden rounded-popup border border-border bg-card text-[13.5px] leading-5 shadow-[var(--pg-shadow-popup)]`}>
        {/* Flat (RULES.md): no tint, no level bar, no mascot; the level's colour is on the 注意 / 小心 lines below. */}
        <header className="relative shrink-0 border-b border-border px-5 pb-4 pt-4" data-testid="ai-confirm-head">
          <p id="ai-confirm-via" className="min-w-0 text-[12.5px] text-muted-foreground">{a('confirm.via', { client })}</p>
          {/* At most 3 lines (the whole sentence on hover; every value is in 详情): the header never scrolls, so it is bounded. */}
          <h2 id="ai-confirm-title" className="mt-1.5 line-clamp-3 break-words text-[19px] font-[650] leading-[1.35]" title={sentence} data-testid="ai-confirm-title">
            {sentence}
          </h2>
          {facts ? (
            <div id="ai-confirm-facts" className="mt-3 grid grid-cols-3 overflow-hidden rounded-control border border-border bg-card" data-testid="ai-confirm-facts">
              <FactCell fact={facts.place} testId="ai-confirm-fact-place" subTestId="ai-confirm-derived" first>
                {facts.chips.length > 0 ? <Place site={facts.chips[0] ?? null} env={facts.chips[1] ?? null} /> : undefined}
              </FactCell>
              <FactCell fact={facts.object} testId="ai-confirm-fact-object" subTestId="ai-confirm-object-sub" />
              <FactCell fact={facts.action} testId="ai-confirm-fact-action" subTestId="ai-confirm-badge" />
            </div>
          ) : (hasPlace || readable?.badge || readable === null) && (
            // A summary without facts (an older build): the place row as it was.
            <div className="mt-3 flex flex-wrap items-center gap-x-2.5 gap-y-2">
              {(hasPlace || readable === null) && <>
                <span className="text-xs text-muted-foreground">{a('confirm.where')}</span>
                <Place site={place.site} env={place.env} />
              </>}
              {place.derivedFrom && <span className="text-xs text-muted-foreground" data-testid="ai-confirm-derived">{a('confirm.derived', { from: place.derivedFrom })}</span>}
              {readable?.badge && (
                <span className={`ml-auto inline-flex items-center gap-1.5 rounded-round bg-muted px-2.5 py-1 text-xs font-semibold`} data-testid="ai-confirm-badge">
                  <span aria-hidden="true" className={`h-[7px] w-[7px] rounded-round ${LEVEL_DOT[level]}`} />{say(readable.badge)}
                </span>
              )}
            </div>
          )}
        </header>
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div ref={scroller} onScroll={measure} tabIndex={0} aria-label={a('confirm.details')} data-testid="ai-confirm-body"
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain focus-visible:outline-none">
            <div ref={content} className="grid gap-2.5 px-5 pb-3 pt-3">
              {cards.length > 0 ? <>
                {/* A patch: the why first, in full; then the 注意 lines, how each new value was made, and each secret. */}
                <div className="flex min-w-0 items-baseline gap-2.5 rounded-control border border-border bg-[var(--pg-side)] px-3 py-1.5" data-testid="ai-confirm-reason">
                  <span className="shrink-0 text-xs text-muted-foreground">{reasonTitle}</span>
                  <p className={`min-w-0 break-words ${reason !== '' ? '' : 'text-muted-foreground'}`}>{reason !== '' ? summary.aiReason : a('confirm.no_reason')}</p>
                </div>
                {loud.map((w, index) => <Notice key={index} level={w.level}>{say(w.text)}</Notice>)}
                {readable?.sections.map((section, index) => <SectionCard key={index} section={section} untagged />)}
                {cards.map((card, index) => <SecretCardView key={index} card={card} step={cards.length > 1 ? index + 1 : null} />)}
                {readable?.note && <p className="px-0.5 text-xs text-muted-foreground" data-testid="ai-confirm-note">{say(readable.note)}</p>}
              </> : <>
                {/* The 注意 / 小心 lines first: a job's many parameters must not push them below a 900x600 window. */}
                {loud.map((w, index) => <Notice key={index} level={w.level}>{say(w.text)}</Notice>)}
                {facts && facts.strip.length > 0 && (
                  <div className="min-w-0 rounded-control border border-border" data-testid="ai-confirm-strip"><Rows rows={facts.strip} clip /></div>
                )}
                <div className="flex min-w-0 items-baseline gap-2.5 px-0.5" data-testid="ai-confirm-reason">
                  <span className="shrink-0 text-xs text-muted-foreground">{reasonTitle}</span>
                  <p className={`min-w-0 line-clamp-2 break-words ${reason !== '' ? '' : 'text-muted-foreground'}`} title={reason}>{reason !== '' ? summary.aiReason : a('confirm.no_reason')}</p>
                </div>
              </>}
              {scopeShown && scopeLine}
              <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="rounded-control border border-border" data-testid="ai-confirm-more">
                <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground">
                  <b className="mr-1.5 font-semibold text-foreground">{a('confirm.more_title')}</b>{hint}
                </summary>
                <div className="grid gap-2.5 border-t border-border p-3">
                  {/* A patch says whose each value is on its first screen (the line under the cards). */}
                  {cards.length === 0 && (
                    <p className="text-xs text-muted-foreground" data-testid="ai-confirm-ai-supplied">
                      <b className="mr-1 font-semibold text-foreground">{a('confirm.check')}</b>{a('confirm.ai_supplied')}
                    </p>
                  )}
                  {quiet.map((w, index) => <Notice key={index} level={w.level}>{say(w.text)}</Notice>)}
                  {readable
                    ? cards.length > 0 ? null : readable.sections.map((section, index) => <SectionCard key={index} section={section} />)
                    : <>
                      <Card title={a('confirm.target')}><Rows rows={targetRows} /></Card>
                      {summary.diff ? (
                        <Card title={a('confirm.payload')}>
                          <div className="grid grid-cols-2 gap-3 p-3" data-testid="ai-confirm-diff">
                            {([['confirm.current', summary.diff[0]], ['confirm.proposed', summary.diff[1]]] as const).map(([label, text]) => (
                              <div key={label} className="min-w-0">
                                <div className="mb-1 text-xs text-muted-foreground">{a(label)}</div>
                                <pre className="overflow-x-auto whitespace-pre-wrap break-words rounded-control bg-[var(--pg-side)] px-2.5 py-2 font-mono text-[13px] leading-5">{text}</pre>
                              </div>
                            ))}
                          </div>
                        </Card>
                      ) : humanised ? (
                        <Card title={a('confirm.payload')} testId="ai-confirm-payload"><Rows rows={humanised} /></Card>
                      ) : summary.payloadPreview !== '' && (
                        <Card title={a('confirm.payload')} testId="ai-confirm-payload">
                          <pre className="overflow-x-auto whitespace-pre-wrap break-words px-3 py-2 font-mono text-[13px] leading-5">{summary.payloadPreview}</pre>
                        </Card>
                      )}
                    </>}
                  {cards.length === 0 && (
                    <Card title={reasonTitle} testId="ai-confirm-reason-full">
                      <p className={`break-words px-3 py-2.5 ${reason !== '' ? '' : 'text-muted-foreground'}`}>{reason !== '' ? summary.aiReason : a('confirm.no_reason')}</p>
                    </Card>
                  )}
                  {showRaw && (
                    <details className="rounded-control border border-border" data-testid="ai-confirm-raw">
                      <summary className="cursor-pointer px-3 py-2 text-xs text-muted-foreground">{a(cards.length > 0 ? 'confirm.patch_raw' : 'confirm.raw')}</summary>
                      {readable && <div className="border-t border-border" data-testid="ai-confirm-recorded"><Rows rows={targetRows} /></div>}
                      {raw !== '' && <pre className="overflow-x-auto whitespace-pre-wrap break-words border-t border-border px-3 py-2 font-mono text-[13px] leading-5">{raw}</pre>}
                    </details>
                  )}
                  {!scopeShown && scopeLine}
                </div>
              </details>
            </div>
          </div>
          {below && (
            <div aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 z-[2] flex h-12 items-end justify-center bg-gradient-to-t from-card to-transparent pb-1.5" data-testid="ai-confirm-more-below">
              <span className="rounded-round border border-border bg-card px-2 text-[12px] leading-[18px] text-muted-foreground">{a('confirm.more_below')}</span>
            </div>
          )}
        </div>
        <footer className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-2 border-t border-border px-5 pb-3.5 pt-3">
          {request.canRemember ? (
            <span className="inline-flex min-w-0 items-center gap-2">
              <label className="inline-flex items-center gap-2 text-[13.5px]">
                <input type="checkbox" checked={remember} onChange={(event) => tick(event.target.checked)} data-testid="ai-confirm-remember" className="h-4 w-4 shrink-0 accent-primary" />
                {a('confirm.remember')}
              </label>
              <button type="button" className="text-[12.5px] text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-foreground" onClick={showScope} data-testid="ai-confirm-scope-link">{a('confirm.scope_link')}</button>
            </span>
          ) : <span className="text-xs text-muted-foreground" data-testid="ai-confirm-never-short">{a('confirm.never_short')}</span>}
          {/* One group: when the line is too short (English), the countdown and both buttons move down together, right-aligned. */}
          <span className="ml-auto inline-flex shrink-0 items-center gap-2">
            <span className="text-[12.5px] text-muted-foreground" data-testid="ai-confirm-countdown">
              {a('confirm.countdown', { seconds })}{props.more > 0 ? ` · ${a('confirm.more', { count: props.more })}` : ''}
            </span>
            <button ref={reject} type="button" className={TEXT_BUTTON} disabled={busy} aria-disabled={!armed} onPointerDown={press} onClick={click(false)} data-testid="ai-confirm-reject">{a('confirm.reject')}</button>
            <button type="button" className={PRIMARY_BUTTON} disabled={busy || !armed} onPointerDown={press} onClick={click(true)} data-testid="ai-confirm-allow">{a(scopeShown ? 'confirm.allow_remember' : 'confirm.allow')}</button>
          </span>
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
