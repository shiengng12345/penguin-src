// Ops › Grafana › 告警推送: the owner's rules that push Grafana alerts to Lark with one of their bots, while Penguin
// runs. Equal cards (name and switch; which / where / quiet / still-firing lines; today's count; 预览 · 记录 · 修改),
// then the card a group would see and, for the chosen rule, what it would send now (preview, sends nothing) or what
// it sent (the log). The "你不在时" offer sits on the Grafana pane above both views (`PushDigestBanner`).
// Motion (../motion.ts): the rules rise one after another when they are read, a rule just added pops in, the rule
// being turned on or off carries a moving light and then settles (or shakes), a list asked for rises in, and the
// offer pops in and fades out. Each entrance comes off once it has played.
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { BellRing, Plus } from 'lucide-react'

import { EmptyScene, notify, PRIMARY_BUTTON, Sheet, SheetHead, StatusPill, Switch, TEXT_BUTTON } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { LarkPreview } from '../../bots/BotSend'
import { useEntrance, useLeave, useListMotion, useNoReplay, useSettle, type RowMotion } from '../motion'
import { errorCode, errorText } from '../opsApi'
import { o } from '../ops.strings'
import { ago, useNow } from '../parts'
import { Rolling } from './grafanaMotion'
import { GrafanaPushDrawer } from './GrafanaPushDrawer'
import { OUTCOME_TONE, outcomeWord, PreviewList, sampleCard, sevWord } from './grafanaPushParts'
import { usePaneShown } from '../paneState'
import {
  pushDigestPending, pushDigestSend, pushLog, pushPreview, pushRuleSave, pushRules,
  type DigestOffer, type PushLogEntry, type PushPreviewItem, type PushRule, type PushRuleView,
} from './grafanaPushApi'

function whichLine(rule: PushRule): string {
  const parts = [o(rule.mode === 'new' ? 'grafana.push.mode_new' : 'grafana.push.mode_ongoing')]
  parts.push(rule.severities.length === 0 ? o('grafana.push.all_severities') : rule.severities.map(sevWord).join('/'))
  parts.push(rule.folders.length === 0 ? o('grafana.push.all_folders') : rule.folders.length === 1 ? o('grafana.push.folder_one', { name: rule.folders[0]! }) : o('grafana.push.folders_n', { n: rule.folders.length }))
  if (rule.matchers.length > 0) parts.push(o('grafana.push.labels_n', { n: rule.matchers.length }))
  if (rule.includeBroken) parts.push(o('grafana.push.with_broken'))
  return parts.join(' · ')
}

function whereLine(view: PushRuleView): string {
  if (view.botName === null) return o('grafana.push.bot_gone')
  return view.rule.chatId ? o('grafana.push.to_chat', { bot: view.botName, chat: view.rule.chatName ?? view.rule.chatId }) : o('grafana.push.own_group', { bot: view.botName })
}

function againLine(rule: PushRule): string {
  const again = rule.renotifyHours === 0 ? o('grafana.push.renotify_off') : o('grafana.push.renotify_every', { n: rule.renotifyHours })
  return `${again} · ${o(rule.sendResolved ? 'grafana.push.resolved_on' : 'grafana.push.resolved_off')}`
}

function Line(props: { label: string; text: string; bad?: boolean }): ReactElement {
  return (
    <p className="truncate text-[13px] leading-5" title={props.text}>
      <span className="text-muted-foreground">{props.label}</span><span className={cn(props.bad && 'text-destructive')}>{props.text}</span>
    </p>
  )
}

function RuleCard(props: { view: PushRuleView; chosen: boolean; /** Gives whether it was saved, once the rules are read again. */ onToggle(on: boolean): Promise<boolean>; onPreview(): void; onLog(): void; onEdit(): void
  /** Its place among the rules (motion.ts). */ motion: RowMotion }): ReactElement {
  const { view } = props
  const rule = view.rule
  // Turned on or off: the card carries a moving light until the rules are read again, then settles, or shakes when
  // it was not saved. A second press while that runs is not taken (it would only meet the first one's save).
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  // A card at work carries the page's light (as a chart card reading does); its end is the action's settle or shake.
  const settle = useSettle(busy, failed)
  const look = busy ? 'pg-working relative overflow-hidden' : settle
  const toggle = (on: boolean): void => {
    if (busy) return
    setBusy(true); setFailed(false)
    void props.onToggle(on).then((saved) => { if (!saved) setFailed(true) }).finally(() => setBusy(false))
  }
  const pill = view.botName === null
    ? <StatusPill tone="bad">{o('grafana.push.bot_gone')}</StatusPill>
    : rule.enabled ? <StatusPill tone="ok" dot><Rolling text={o('grafana.push.today', { n: view.sentToday })} /></StatusPill> : <StatusPill tone="neutral">{o('grafana.push.off')}</StatusPill>
  return (
    // The sheet's look as classes (the kit's `pg-ly-sheet` rule outranks them): the ring of the rule shown below and
    // the ring of a save's end are then drawn. The ring moves to the rule chosen instead of jumping to it.
    <article style={props.motion.style} data-testid="push-rule-card" data-id={view.id} data-state={busy ? 'working' : look === 'pg-fail' ? 'failed' : look === 'pg-done' ? 'done' : undefined}
      className={cn(props.motion.className, 'flex h-full min-h-[208px] flex-col overflow-hidden rounded-card border bg-card shadow-[var(--pg-ly-shadow)] transition-shadow duration-200 motion-reduce:transition-none', props.chosen && 'ring-2 ring-primary/40', look)}>
      <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-4 pb-3 pt-3.5">
        <div className="flex items-center gap-2.5">
          <b className="min-w-0 flex-1 truncate text-[15px]" title={rule.name}>{rule.name}</b>
          <Switch label={o('grafana.push.enable', { name: rule.name })} checked={rule.enabled} onChange={toggle} disabled={view.botName === null && !rule.enabled} />
        </div>
        <Line label={o('grafana.push.which')} text={whichLine(rule)} />
        <Line label={o('grafana.push.where')} text={whereLine(view)} bad={view.botName === null} />
        <Line label={o('grafana.push.quiet')} text={rule.quiet ? o('grafana.push.quiet_range', { start: rule.quiet.start, end: rule.quiet.end }) : o('grafana.push.quiet_none')} />
        <Line label={o('grafana.push.again')} text={againLine(rule)} />
        <div className="mt-auto pt-1">{pill}</div>
      </div>
      <footer className="grid grid-cols-3 border-t border-[var(--pg-ly-line-soft)] text-[12.5px] font-medium">
        <button type="button" onClick={props.onPreview} className="py-2 hover:bg-[var(--pg-ly-well)]" data-testid="push-rule-preview">{o('grafana.push.preview')}</button>
        <button type="button" onClick={props.onLog} className="border-x border-[var(--pg-ly-line-soft)] py-2 hover:bg-[var(--pg-ly-well)]" data-testid="push-rule-log">{o('grafana.push.log')}</button>
        <button type="button" onClick={props.onEdit} className="py-2 hover:bg-[var(--pg-ly-well)]" data-testid="push-rule-edit">{o('grafana.push.edit')}</button>
      </footer>
    </article>
  )
}

/** `ask`: which request put it up (a log or preview asked for again is put up anew). */
type Side = { kind: 'log'; ask: number; entries: PushLogEntry[] | null } | { kind: 'preview'; ask: number; items: PushPreviewItem[] | null; error?: unknown }
/** After the rules in the list that rises: the tile that adds one, and what is under them (the card and the log). */
const ADD_TILE = 'add'
const UNDER = 'under'
const NO_RULES: readonly string[] = []
const NO_ENTRIES: PushLogEntry[] = []

function LogList(props: { entries: PushLogEntry[] | null; ask: number; now: number }): ReactElement {
  // Asked for, so it arrives: its rows rise one after another. Read again (the page back in sight), only a send that is
  // new pops in.
  const rows = useListMotion(`push-log-${props.ask}`, (props.entries ?? NO_ENTRIES).map((entry) => String(entry.id)))
  const none = useEntrance(props.entries === null) ? 'pg-swap-in' : undefined
  if (props.entries === null) return <p className="pg-ops-wait py-3 text-sm text-muted-foreground">{o('grafana.push.loading')}</p>
  if (props.entries.length === 0) return <p className={cn(none, 'py-3 text-sm text-muted-foreground')} data-testid="push-log-none">{o('grafana.push.log_none')}</p>
  return (
    <ul className="flex flex-col" data-testid="push-log-list">
      {props.entries.map((entry) => {
        const motion = rows.row(String(entry.id))
        return (
          <li key={entry.id} style={motion.style} className={cn(motion.className, 'flex items-center gap-2.5 border-t border-[var(--pg-ly-line-soft)] py-2 text-[13px] first:border-t-0')} data-testid="push-log-item" data-outcome={entry.outcome}>
            <span className="w-[92px] shrink-0 text-xs text-muted-foreground">{ago(entry.at, props.now)}</span>
            <span className="min-w-0 flex-1 truncate" title={entry.error ? errorText(entry.error) : entry.alert}>{entry.alert}</span>
            <StatusPill tone={OUTCOME_TONE[entry.outcome]}>{outcomeWord(entry.outcome)}</StatusPill>
          </li>
        )
      })}
    </ul>
  )
}

/** Under the rules: the card a group would see from the rule chosen, and what it would send now or what it sent.
 *  Another rule chosen, or the other of the two asked for, swaps in; what was shown first came in with the rules. */
function RuleDetail(props: { view: PushRuleView; side: Side; now: number; /** Its place after the rules (motion.ts). */ motion: RowMotion }): ReactElement {
  const { view: rule, side, now } = props
  const which = `${side.kind}:${rule.id}`
  // Each piece is words only (nothing in it holds state or reads anything), so a new key is a new piece that swaps in.
  const picked = useEntrance(rule.id) ? 'pg-swap-in' : undefined
  const turned = useEntrance(which) ? 'pg-swap-in' : undefined
  return (
    <div className={cn(props.motion.className, 'grid grid-cols-2 items-stretch gap-3 max-lg:grid-cols-1')} style={props.motion.style} data-testid="push-under">
      <Sheet className="mb-0 h-full" testId="push-card-sample">
        <div key={rule.id} className={picked} data-testid="push-card-sample-body">
          <SheetHead title={o('grafana.push.card_title')} sub={o('grafana.push.card_lead', { name: rule.rule.name })} />
          <div className="px-4 pb-4"><LarkPreview message={sampleCard(rule.rule, rule.botListens)} botName={rule.botName ?? ''} /></div>
        </div>
      </Sheet>
      <Sheet className="mb-0 h-full" testId={side.kind === 'preview' ? 'push-preview' : 'push-log'}>
        <div key={which} className={turned} data-testid="push-side-body">
          {side.kind === 'preview'
            ? <SheetHead title={o('grafana.push.preview_title', { name: rule.rule.name })} sub={o('grafana.push.preview_lead')} />
            : <SheetHead title={o('grafana.push.log_title', { name: rule.rule.name })} sub={o('grafana.push.log_lead')} />}
          <div className="px-4 pb-3">
            {side.kind === 'preview' ? <PreviewList items={side.items} error={side.error} now={now} /> : <LogList entries={side.entries} ask={side.ask} now={now} />}
          </div>
        </div>
      </Sheet>
    </div>
  )
}

export function GrafanaPush(props: { /** How the view comes in when it was switched to. */ enter?: string }): ReactElement {
  const now = useNow()
  const [views, setViews] = useState<PushRuleView[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [chosen, setChosen] = useState<string | null>(null)
  const [side, setSide] = useState<Side>({ kind: 'log', ask: 0, entries: null })
  const [editing, setEditing] = useState<PushRuleView | 'new' | null>(null)

  const load = useCallback(() => pushRules().then((list) => { setViews(list); setError(null) }, (failure: unknown) => setError(failure)), [])
  useEffect(() => { void load() }, [load])
  // The rule shown under the cards: the one chosen while it is still there, else the first.
  const current = views?.find((v) => v.id === chosen) ?? views?.[0] ?? null

  // Only what was asked for last is shown: an answer that lands after another was asked for (a preview after the log
  // was asked, one rule's log after another's) is dropped, so the sheet never flips back to it.
  const lastAsked = useRef(0)
  const showLog = useCallback((id: string) => {
    const asking = ++lastAsked.current
    setChosen(id)
    setSide({ kind: 'log', ask: asking, entries: null })
    pushLog(id).then((entries) => { if (lastAsked.current === asking) setSide({ kind: 'log', ask: asking, entries }) }, (failure: unknown) => notify('error', errorText(failure)))
  }, [])
  // What is under the cards is the shown rule's: the first rule's log to begin with, and the next one's when the rule
  // shown was deleted (its log is never left under another rule's name).
  const shownId = current?.id
  useEffect(() => { if (shownId !== undefined && shownId !== chosen) showLog(shownId) }, [chosen, shownId, showLog])

  const preview = (view: PushRuleView): void => {
    const asking = ++lastAsked.current
    setChosen(view.id)
    setSide({ kind: 'preview', ask: asking, items: null })
    pushPreview(view.id, view.rule).then((items) => { if (lastAsked.current === asking) setSide({ kind: 'preview', ask: asking, items }) }, (failure: unknown) => { if (lastAsked.current === asking) setSide({ kind: 'preview', ask: asking, items: null, error: failure }) })
  }
  // Back in sight (the other view, another page or module was in front), what changed meanwhile is read again,
  // quietly: today's counts, and the log shown. The same rules and sends mark nothing; a new send pops in.
  const paneShown = usePaneShown()
  const away = useRef(false)
  useEffect(() => {
    if (!paneShown) { away.current = true; return }
    if (!away.current) return
    away.current = false
    void load()
    if (side.kind !== 'log' || !current) return
    const asking = lastAsked.current
    pushLog(current.id).then((entries) => { if (lastAsked.current === asking) setSide((now) => (now.kind === 'log' ? { ...now, entries } : now)) }, () => undefined)
  }, [paneShown]) // eslint-disable-line react-hooks/exhaustive-deps
  // Shown again (hidden with display:none, which starts every animation still on in it over), what had already played
  // in it is finished at once. The switch's own swap is on the frame outside it, so it plays on every switch.
  const box = useRef<HTMLDivElement>(null)
  useNoReplay(box, paneShown)
  const toggle = async (view: PushRuleView, on: boolean): Promise<boolean> => {
    let saved = true
    try {
      await pushRuleSave(view.id, view.revision, { ...view.rule, enabled: on })
      notify('success', o(on ? 'grafana.push.turned_on' : 'grafana.push.turned_off', { name: view.rule.name }))
    } catch (failure) {
      saved = false
      notify('error', errorCode(failure) === 'CONFLICT' ? o('grafana.push.conflict') : errorText(failure))
    }
    await load()
    return saved
  }
  // The rules rise one after another when they are first read, then the tile and the two sheets under them; a rule
  // added later pops in; read again, they mark nothing. Rules after none (the last one deleted, then one added) are a
  // new list, which rises again.
  const hasRules = views !== null && views.length > 0
  const motion = useListMotion(hasRules ? 'grafana-push-rules' : 'grafana-push-none', hasRules ? [...views.map((view) => view.id), ADD_TILE, UNDER] : NO_RULES)
  // What stands in the rules' place; one kind of it put in another's place comes in (the rules rise by themselves).
  const bodyIn = useEntrance(error !== null && views === null ? 'error' : views === null ? 'wait' : hasRules ? 'rules' : 'empty') ? 'pg-swap-in' : undefined
  const addIn = useEntrance(hasRules) ? 'pg-item-new' : undefined

  let body: ReactElement
  if (error !== null && views === null) body = <p className={cn(bodyIn, 'text-sm text-destructive')} role="alert">{errorText(error)}</p>
  else if (views === null) body = <p className="pg-ops-wait px-1 py-6 text-sm text-muted-foreground">{o('grafana.push.loading')}</p>
  else if (views.length === 0) {
    body = (
      <div className={cn(bodyIn, 'pg-ly-sheet')} data-testid="push-empty">
        <EmptyScene compact title={o('grafana.push.empty_title')} lead={o('grafana.push.empty_lead')}>
          <button type="button" className={PRIMARY_BUTTON} onClick={() => setEditing('new')} data-testid="push-empty-add"><Plus aria-hidden="true" />{o('grafana.push.add')}</button>
        </EmptyScene>
      </div>
    )
  } else {
    const rule = current!
    body = (
      <>
        <div className="grid auto-rows-fr grid-cols-3 gap-3 max-lg:grid-cols-2 max-md:grid-cols-1" data-testid="push-rule-grid">
          {views.map((view) => (
            <RuleCard key={view.id} view={view} chosen={view.id === rule.id} onToggle={(on) => toggle(view, on)} onPreview={() => preview(view)} onLog={() => showLog(view.id)} onEdit={() => setEditing(view)} motion={motion.row(view.id)} />
          ))}
          <button type="button" onClick={() => setEditing('new')} data-testid="push-rule-add-tile" style={motion.row(ADD_TILE).style}
            className={cn(motion.row(ADD_TILE).className, 'flex h-full min-h-[208px] items-center justify-center gap-2 rounded-card border-[1.5px] border-dashed border-[var(--pg-ly-line)] text-sm text-muted-foreground hover:border-primary hover:text-foreground')}>
            <Plus className="h-4 w-4" aria-hidden="true" />{o('grafana.push.add')}
          </button>
        </div>
        <RuleDetail view={rule} side={side} now={now} motion={motion.row(UNDER)} />
      </>
    )
  }

  return (
    <>
      <div className={props.enter} data-testid="grafana-push">
        <div ref={box} className="flex flex-col gap-3">
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-0 flex-1">
              <h2 className="pg-ly-display text-lg font-bold">{o('grafana.push.title')}{views && views.length > 0 && <span className="ml-2 text-sm font-normal text-muted-foreground"><Rolling text={o('grafana.push.rules_n', { n: views.length })} /></span>}</h2>
              <p className="mt-0.5 text-[13px] text-muted-foreground">{o('grafana.push.lead')}</p>
            </div>
            {views && views.length > 0 && <button type="button" className={cn(PRIMARY_BUTTON, addIn)} onClick={() => setEditing('new')} data-testid="push-add"><Plus aria-hidden="true" />{o('grafana.push.add')}</button>}
          </div>
          {body}
        </div>
      </div>
      {/* Beside the view, not in it: a sheet fixed to the window must not sit inside something that moves. */}
      {editing !== null && (
        <GrafanaPushDrawer view={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)}
          onSaved={(id) => { setEditing(null); void load().then(() => showLog(id)) }} onDeleted={() => { setEditing(null); void load() }} />
      )}
    </>
  )
}

/** The "你不在时" offer: alerts that began while Penguin was closed and still fire. Sent only if the owner says so. */
export function PushDigestBanner(): ReactElement | null {
  const paneShown = usePaneShown()
  const [offers, setOffers] = useState<DigestOffer[]>([])
  const [busy, setBusy] = useState(false)
  // Sending: its button carries a moving light, and shakes when the send did not go through (the offer then stays).
  const [sending, setSending] = useState(false)
  const [failed, setFailed] = useState(false)
  const sendLook = useSettle(busy && sending, failed)
  // 不用了 answers too (it tells Penguin nothing is to be sent): its own light, and its own shake when that failed.
  const skipLook = useSettle(busy && !sending, failed)
  // Answered, the offer fades out instead of vanishing: it is drawn from what it last held while it leaves.
  const { shown, leaving } = useLeave(offers.length > 0)
  // It pops in when there is something to offer (read again every 30 seconds, the same offer stays as it is).
  const popped = useEntrance(shown) ? 'pg-item-new' : undefined
  const held = useRef(offers)
  if (offers.length > 0) held.current = offers
  useEffect(() => {
    let live = true
    const read = (): void => { pushDigestPending().then((list) => { if (live) setOffers(Array.isArray(list) ? list : []) }, () => undefined) }
    read()
    if (!paneShown) return () => { live = false }
    // The first read of Grafana may land after the page opened.
    const timer = window.setInterval(read, 30_000)
    return () => { live = false; window.clearInterval(timer) }
  }, [paneShown])
  if (!shown) return null
  const drawn = held.current
  const count = new Set(drawn.flatMap((offer) => offer.alerts.map((a) => a.fingerprint))).size
  const answer = async (send: boolean): Promise<void> => {
    setBusy(true); setSending(send); setFailed(false)
    try {
      const sent = await pushDigestSend(send ? offers.map((offer) => offer.ruleId) : [])
      if (send) {
        const failed = sent.find((one) => one.outcome === 'failed' || one.outcome === 'unknown')
        notify(failed ? 'error' : 'success', failed ? outcomeWord(failed.outcome) : o('grafana.push.digest.sent'))
      }
      setOffers([])
    } catch (failure) {
      setFailed(true)
      notify('error', errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section role="status" className={cn(popped, 'pg-ly-sheet flex flex-wrap items-center gap-3 px-3.5 py-2.5', leaving && 'pg-leave')} inert={leaving} aria-hidden={leaving || undefined} data-testid="push-digest">
      <BellRing className="h-[18px] w-[18px] shrink-0 text-[var(--pg-ly-warn,#ED6D0C)]" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <b className="block text-[13.5px]"><Rolling text={o('grafana.push.digest.title', { n: count })} /></b>
        <p className="text-[12.5px] text-muted-foreground">
          {o('grafana.push.digest.rules', { names: drawn.map((offer) => offer.ruleName).join(' · ') })}
          {drawn.some((offer) => offer.quiet) && ` ${o('grafana.push.digest.quiet')}`}
        </p>
      </div>
      <button type="button" className={cn(TEXT_BUTTON, skipLook)} disabled={busy} onClick={() => void answer(false)} data-testid="push-digest-skip">{o('grafana.push.digest.skip')}</button>
      <button type="button" className={cn(PRIMARY_BUTTON, sendLook)} disabled={busy} onClick={() => void answer(true)} data-testid="push-digest-send">{o('grafana.push.digest.send')}</button>
    </section>
  )
}

