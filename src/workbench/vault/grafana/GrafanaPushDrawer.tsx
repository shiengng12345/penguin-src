// 新增 / 修改 a 告警推送 rule: a sheet in the middle of the window. A new rule starts empty and off (nothing preset:
// no bot, no chat); the owner previews what it would send now and may send a test card before turning it on. The
// card a group would see is drawn at the bottom with the bot module's Lark preview.
// Motion (../motion.ts): the sheet rises in and fades out whichever way it closes (dismissed, saved, deleted); the
// button pressed carries a moving light, then settles or shakes; what a choice brings into the form comes in. Each
// entrance comes off once it has played.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { Plus, Trash2, X } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, FormField, FormMessage, ICON_BUTTON, INPUT, notify, PRIMARY_BUTTON, QUIET_DANGER_BUTTON, Segmented, Switch, TEXT_BUTTON, useModalFocus } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { LarkPreview } from '../../bots/BotSend'
import { botList, type BotSummary } from '../../bots/botsApi'
import { useChats } from '../../bots/useChats'
import { errorCode, errorText, grafanaAlerts, grafanaSearch } from '../opsApi'
import { useClosing, useEntrance, useLeave, useSettle, type RowMotion } from '../motion'
import { o } from '../ops.strings'
import { Leaving, useNow } from '../parts'
import { risen } from './grafanaMotion'
import { PreviewList, sampleCard, sevWord } from './grafanaPushParts'
import { GrafanaPushCard } from './GrafanaPushCard'
import {
  PUSH_SEVERITIES, pushPreview, pushRuleDelete, pushRuleSave, pushTestSend, RENOTIFY_HOURS,
  type PushMatcher, type PushPreviewItem, type PushRule, type PushRuleView,
} from './grafanaPushApi'

const FIELD = cn(INPUT, 'rounded-control bg-card')
const CHIP = 'inline-flex h-7 items-center rounded-round border px-3 text-xs font-medium transition-colors'

/** The machine's time zone, as quiet hours use it: Asia/Shanghai (UTC+08:00). */
export function zoneWords(date = new Date()): string {
  const minutes = -date.getTimezoneOffset()
  const sign = minutes >= 0 ? '+' : '-'
  const abs = Math.abs(minutes)
  const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}` // i18n-ignore: a time zone offset
  const name = Intl.DateTimeFormat().resolvedOptions().timeZone
  return name ? `${name} (${offset})` : offset
}

/** A new rule: empty and off. */
export function emptyRule(): PushRule {
  return { name: '', enabled: false, mode: 'new', severities: [], folders: [], matchers: [], includeBroken: false, botId: '', chatId: null, chatName: null, quiet: null, renotifyHours: 0, sendResolved: true }
}

const POP: RowMotion = { className: 'pg-item-new' }

function Chip(props: { on: boolean; onClick(): void; children: string; testId?: string; /** How it comes in when it appears after the sheet did. */ enter?: RowMotion }): ReactElement {
  // Settled when the chip appears, and taken off once it has played.
  const [enter] = useState(props.enter)
  const arriving = useEntrance(true, enter !== undefined)
  return (
    <button type="button" role="checkbox" aria-checked={props.on} onClick={props.onClick} data-testid={props.testId} style={arriving ? enter?.style : undefined}
      className={cn(CHIP, arriving && enter?.className, props.on ? 'border-primary bg-[var(--pg-ly-accent-soft)] text-foreground' : 'border-[var(--pg-ly-line)] text-muted-foreground hover:text-foreground')}>
      {props.children}
    </button>
  )
}

function Group(props: { label: string; help?: string; children: ReactElement | ReactElement[] }): ReactElement {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-sm font-medium">{props.label}</span>
      {props.children}
      {props.help && <span className="text-xs leading-[18px] text-muted-foreground">{props.help}</span>}
    </div>
  )
}

export function GrafanaPushDrawer(props: { view?: PushRuleView; onClose(): void; onSaved(id: string): void; onDeleted(): void }): ReactElement {
  const now = useNow()
  const [rule, setRule] = useState<PushRule>(() => props.view?.rule ?? emptyRule())
  const set = (patch: Partial<PushRule>): void => setRule((current) => ({ ...current, ...patch }))
  const [bots, setBots] = useState<BotSummary[] | null>(null)
  const [known, setKnown] = useState<string[]>([])
  const [folderText, setFolderText] = useState('')
  // What runs now: its button carries a moving light, then settles, or shakes when it did not go through.
  const [busy, setBusy] = useState<null | 'save' | 'test' | 'delete'>(null)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ items: PushPreviewItem[] | null; error?: unknown } | null>(null)
  const [removing, setRemoving] = useState(false)
  const panel = useRef<HTMLElement>(null)
  // The sheet fades out whichever way it closes; what follows (closing, a save's or a delete's next step) runs after
  // the fade. A save or a delete that lands while it fades (after Escape) runs its next step at once: nothing is lost.
  // Dismissed while it already fades (Escape reaches the page's key handler through `inert`), nothing changes.
  const next = useRef<() => void>(props.onClose)
  const closing = useRef(false)
  const { leaving, close } = useClosing(() => next.current())
  const leave = (then: () => void): void => {
    if (closing.current) { then(); return }
    closing.current = true
    next.current = then
    close()
  }
  const dismiss = (): void => { if (!closing.current) leave(props.onClose) }
  useModalFocus(panel, dismiss)
  const { shown: asking, leaving: askLeaving } = useLeave(removing)
  // The sheet rises in as it opens (and not again when the page it is on is shown again).
  const arrived = useEntrance(true, true)
  // What was in the form when the sheet opened came in with it; what a choice or a read brings later comes in by itself.
  const opened = useRef(false)
  useEffect(() => { opened.current = true }, [])
  const quietIn = useEntrance(rule.quiet !== null) ? 'pg-swap-in' : undefined
  // The label row just added (rows are told apart by their place, so only the last one can be new).
  const [added, setAdded] = useState(-1)
  const addedIn = useEntrance(added)

  useEffect(() => { botList().then(setBots, (failure: unknown) => { setBots([]); setError(errorText(failure)) }) }, [])
  // The folders the owner may pick: those of the alerts firing now and of the dashboards.
  useEffect(() => {
    let live = true
    void Promise.all([grafanaAlerts().catch(() => []), grafanaSearch(undefined, 5000).catch(() => [])]).then(([alerts, hits]) => {
      if (!live) return
      const names = [...(alerts ?? []).map((a) => a.folder), ...(hits ?? []).map((h) => h.folderTitle)].filter((f): f is string => typeof f === 'string' && f.trim() !== '')
      setKnown([...new Set(names)].sort((a, b) => a.localeCompare(b)))
    })
    return () => { live = false }
  }, [])
  // The chips the sheet opened with stay where they are (first, unticked or not); those the folder read brings follow
  // them, then any typed in: a chip already there never jumps to another place when the read lands.
  const [openedWith] = useState(rule.folders)
  const folders = useMemo(() => [...new Set([...openedWith, ...known, ...rule.folders])], [openedWith, known, rule.folders])
  // A folder chip that appears after the sheet did: those the folder read brings rise one after another, one typed in
  // pops in.
  const brought = known.filter((folder) => !openedWith.includes(folder))
  const chipIn = (folder: string): RowMotion | undefined => {
    if (!opened.current) return undefined
    const at = brought.indexOf(folder)
    return at < 0 ? POP : risen(at, '')
  }

  const bot = bots?.find((one) => one.id === rule.botId) ?? null
  const chats = useChats(bot?.kind === 'app' ? bot.id : null)
  // The chat (an app bot's) and the note (a group bot's, or that there is none) come in when the bot is known or chosen.
  const botIn = useEntrance(bots === null ? '' : bots.length === 0 ? 'none' : bot?.kind ?? '') ? 'pg-swap-in' : undefined
  const missing = !rule.name.trim() ? o('grafana.push.drawer.need_name') : !bot ? o('grafana.push.drawer.need_bot') : bot.kind === 'app' && !rule.chatId ? o('grafana.push.drawer.need_chat') : null
  // What is still missing, said again as the form fills: new words fade in (the ones the sheet opened with came with it).
  const missingIn = useEntrance(missing) ? 'pg-message-in' : undefined
  const title = props.view ? o('grafana.push.drawer.edit', { name: props.view.rule.name }) : o('grafana.push.drawer.add')

  const toggle = <T,>(list: T[], one: T): T[] => (list.includes(one) ? list.filter((x) => x !== one) : [...list, one])
  const setMatcher = (index: number, patch: Partial<PushMatcher>): void => set({ matchers: rule.matchers.map((m, at) => (at === index ? { ...m, ...patch } : m)) })
  const addFolder = (): void => {
    const name = folderText.trim()
    if (name && !rule.folders.includes(name)) set({ folders: [...rule.folders, name] })
    setFolderText('')
  }

  const saveLook = useSettle(busy === 'save', error !== null)
  const testLook = useSettle(busy === 'test', error !== null)
  // The light is on the confirm pressed; a delete that failed closes its question, so the shake is on 删除 below.
  const deleteLook = useSettle(busy === 'delete', error !== null)
  const previewLook = useSettle(preview !== null && preview.items === null && preview.error === undefined, preview?.error !== undefined)
  const save = async (): Promise<void> => {
    setBusy('save'); setError(null)
    try {
      const saved = await pushRuleSave(props.view?.id ?? null, props.view?.revision ?? null, rule)
      notify('success', o('grafana.push.saved'))
      leave(() => props.onSaved(saved.id))
    } catch (failure) {
      setError(errorCode(failure) === 'CONFLICT' ? o('grafana.push.conflict') : errorText(failure))
    } finally {
      setBusy(null)
    }
  }
  const runPreview = (): void => {
    setPreview({ items: null })
    pushPreview(props.view?.id ?? null, rule).then((items) => setPreview({ items }), (failure: unknown) => setPreview({ items: null, error: failure }))
  }
  const testSend = async (): Promise<void> => {
    setBusy('test'); setError(null)
    try {
      const result = await pushTestSend(rule)
      if (result.status === 'sent') notify('success', o('grafana.push.drawer.test_sent'))
      else if (result.status === 'unknown') setError(o('grafana.push.drawer.test_unknown'))
      else setError(result.error ? errorText(result.error) : o('grafana.push.outcome.failed'))
    } catch (failure) {
      setError(errorText(failure))
    } finally {
      setBusy(null)
    }
  }
  const remove = async (): Promise<void> => {
    if (!props.view) return
    setBusy('delete'); setError(null)
    try {
      await pushRuleDelete(props.view.id, props.view.revision)
      notify('success', o('grafana.push.deleted'))
      setRemoving(false)
      leave(props.onDeleted)
    } catch (failure) {
      setRemoving(false)
      setError(errorCode(failure) === 'CONFLICT' ? o('grafana.push.conflict') : errorText(failure))
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-6 max-md:p-3" data-testid="push-drawer">
      <div className={cn(arrived && 'pg-scrim-in', 'absolute inset-0 bg-black/30', leaving && 'pg-leave')} onClick={dismiss} aria-hidden="true" />
      {/* While it leaves it takes no click, no key and no focus: nothing is pressed twice on the way out. */}
      <section ref={panel} role="dialog" aria-modal="true" aria-label={title} inert={leaving}
        className={cn(arrived && 'pg-sheet-in', 'relative flex max-h-[88vh] w-[min(720px,100%)] flex-col overflow-hidden rounded-card border border-[var(--pg-ly-line)] bg-card shadow-[0_30px_70px_-24px_rgb(0_0_0_/_60%)]', leaving && 'pg-leave')}>
        <header className="flex items-center gap-3 px-5 pb-2 pt-4">
          <h2 className="pg-ly-display min-w-0 flex-1 truncate text-lg font-bold">{title}</h2>
          <button type="button" aria-label={o('grafana.push.drawer.close')} onClick={dismiss} className="rounded-control p-1 text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-4 w-4" /></button>
        </header>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 py-3">
          <FormField label={o('grafana.push.drawer.name')}>
            <input type="text" className={FIELD} value={rule.name} onChange={(event) => set({ name: event.target.value })} data-testid="push-name" spellCheck={false} autoComplete="off" />
          </FormField>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1"><span className="block text-sm font-medium">{o('grafana.push.drawer.enabled')}</span><span className="text-xs text-muted-foreground">{o('grafana.push.drawer.enabled_help')}</span></div>
            <Switch label={o('grafana.push.drawer.enabled')} checked={rule.enabled} onChange={(enabled) => set({ enabled })} />
          </div>

          <Group label={o('grafana.push.drawer.which')} help={o('grafana.push.drawer.mode_help')}>
            <Segmented<'new' | 'ongoing'> label={o('grafana.push.drawer.which')} value={rule.mode} onChange={(mode) => set({ mode })} testId="push-mode" className="self-start"
              options={[{ value: 'new', label: o('grafana.push.drawer.mode_new') }, { value: 'ongoing', label: o('grafana.push.drawer.mode_ongoing') }]} />
          </Group>
          <Group label={o('grafana.push.drawer.severity')} help={o('grafana.push.drawer.severity_help')}>
            <div className="flex flex-wrap gap-2" role="group" aria-label={o('grafana.push.drawer.severity')}>
              {PUSH_SEVERITIES.map((sev) => <Chip key={sev} on={rule.severities.includes(sev)} onClick={() => set({ severities: toggle(rule.severities, sev) })} testId={`push-sev-${sev}`}>{sevWord(sev)}</Chip>)}
            </div>
          </Group>
          <Group label={o('grafana.push.drawer.folders')} help={o('grafana.push.drawer.folders_help')}>
            <div className="flex flex-wrap gap-2" role="group" aria-label={o('grafana.push.drawer.folders')} data-testid="push-folders">
              {folders.map((folder) => <Chip key={folder} on={rule.folders.includes(folder)} onClick={() => set({ folders: toggle(rule.folders, folder) })} enter={chipIn(folder)}>{folder}</Chip>)}
            </div>
            <div className="flex gap-2">
              <input type="text" className={cn(FIELD, 'max-w-[260px]')} aria-label={o('grafana.push.drawer.folder_input')} value={folderText} onChange={(event) => setFolderText(event.target.value)}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addFolder() } }} data-testid="push-folder-input" spellCheck={false} autoComplete="off" />
              <button type="button" className={TEXT_BUTTON} disabled={!folderText.trim()} onClick={addFolder} data-testid="push-folder-add">{o('grafana.push.drawer.folder_add')}</button>
            </div>
          </Group>
          <Group label={o('grafana.push.drawer.labels')} help={o('grafana.push.drawer.labels_help')}>
            <>
              {rule.matchers.map((m, index) => (
                <div key={index} className={cn('flex items-center gap-2', index === added && addedIn && 'pg-item-new')} data-testid="push-matcher">
                  <input type="text" className={cn(FIELD, 'w-[150px]')} aria-label={o('grafana.push.drawer.label_key')} value={m.key} onChange={(event) => setMatcher(index, { key: event.target.value })} spellCheck={false} autoComplete="off" data-testid="push-matcher-key" />
                  <select className={cn(FIELD, 'w-[120px]')} aria-label={o('grafana.push.drawer.label_op')} value={m.op} onChange={(event) => setMatcher(index, { op: event.target.value as PushMatcher['op'] })} data-testid="push-matcher-op">
                    <option value="=">{o('grafana.push.drawer.op_eq')}</option>
                    <option value="=~">{o('grafana.push.drawer.op_re')}</option>
                  </select>
                  <input type="text" className={cn(FIELD, 'min-w-0 flex-1')} aria-label={o('grafana.push.drawer.label_value')} value={m.value} onChange={(event) => setMatcher(index, { value: event.target.value })} spellCheck={false} autoComplete="off" data-testid="push-matcher-value" />
                  <button type="button" className={ICON_BUTTON} aria-label={o('grafana.push.drawer.label_remove')} onClick={() => { setAdded(-1); set({ matchers: rule.matchers.filter((_, at) => at !== index) }) }}><Trash2 className="h-4 w-4" /></button>
                </div>
              ))}
              <button type="button" className={cn(TEXT_BUTTON, 'self-start')} onClick={() => { setAdded(rule.matchers.length); set({ matchers: [...rule.matchers, { key: '', op: '=', value: '' }] }) }} data-testid="push-matcher-add"><Plus aria-hidden="true" />{o('grafana.push.drawer.label_add')}</button>
            </>
          </Group>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1"><span className="block text-sm font-medium">{o('grafana.push.drawer.broken')}</span><span className="text-xs text-muted-foreground">{o('grafana.push.drawer.broken_help')}</span></div>
            <Switch label={o('grafana.push.drawer.broken')} checked={rule.includeBroken} onChange={(includeBroken) => set({ includeBroken })} />
          </div>

          <FormField label={o('grafana.push.drawer.to')}>
            {bots !== null && bots.length === 0 ? <span className={cn(botIn, 'text-sm text-muted-foreground')} data-testid="push-no-bots">{o('grafana.push.drawer.no_bots')}</span> : (
              <select className={FIELD} value={rule.botId} onChange={(event) => set({ botId: event.target.value, chatId: null, chatName: null })} data-testid="push-bot">
                <option value="" disabled>{o('grafana.push.drawer.to_pick')}</option>
                {(bots ?? []).map((one) => <option key={one.id} value={one.id}>{one.name}</option>)}
              </select>
            )}
          </FormField>
          {bot?.kind === 'app' && (
            <FormField label={o('grafana.push.drawer.chat')} className={botIn}>
              <select className={FIELD} value={rule.chatId ?? ''} data-testid="push-chat"
                onChange={(event) => { const chat = chats.items.find((c) => c.chatId === event.target.value); set({ chatId: chat?.chatId ?? null, chatName: chat?.name ?? null }) }}>
                <option value="" disabled>{o('grafana.push.drawer.chat_pick')}</option>
                {rule.chatId && !chats.items.some((c) => c.chatId === rule.chatId) && <option value={rule.chatId}>{rule.chatName ?? rule.chatId}</option>}
                {chats.items.map((chat) => <option key={chat.chatId} value={chat.chatId}>{chat.name}</option>)}
              </select>
            </FormField>
          )}
          {bot?.kind === 'webhook' && <span className={cn(botIn, '-mt-2 text-xs text-muted-foreground')} data-testid="push-own-group">{o('grafana.push.drawer.own_group')}</span>}

          <Group label={o('grafana.push.drawer.quiet')} help={o('grafana.push.drawer.quiet_help', { zone: zoneWords() })}>
            <div className="flex flex-wrap items-center gap-3">
              <Switch label={o('grafana.push.drawer.quiet_on')} checked={rule.quiet !== null} onChange={(on) => set({ quiet: on ? { start: '', end: '' } : null })} />
              {rule.quiet !== null && (
                <>
                  <label className={cn('flex items-center gap-2 text-sm', quietIn)}>{o('grafana.push.drawer.quiet_start')}
                    <input type="time" className={cn(FIELD, 'w-[120px]')} value={rule.quiet.start} onChange={(event) => set({ quiet: { ...rule.quiet!, start: event.target.value } })} data-testid="push-quiet-start" />
                  </label>
                  <label className={cn('flex items-center gap-2 text-sm', quietIn)}>{o('grafana.push.drawer.quiet_end')}
                    <input type="time" className={cn(FIELD, 'w-[120px]')} value={rule.quiet.end} onChange={(event) => set({ quiet: { ...rule.quiet!, end: event.target.value } })} data-testid="push-quiet-end" />
                  </label>
                </>
              )}
            </div>
          </Group>
          <Group label={o('grafana.push.drawer.again')}>
            <Segmented<string> label={o('grafana.push.drawer.again')} value={String(rule.renotifyHours)} onChange={(value) => set({ renotifyHours: Number(value) })} testId="push-again" className="self-start"
              options={RENOTIFY_HOURS.map((n) => ({ value: String(n), label: n === 0 ? o('grafana.push.drawer.again_off') : o('grafana.push.drawer.again_n', { n }) }))} />
          </Group>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1"><span className="block text-sm font-medium">{o('grafana.push.drawer.resolved')}</span><span className="text-xs text-muted-foreground">{o('grafana.push.drawer.resolved_help')}</span></div>
            <Switch label={o('grafana.push.drawer.resolved')} checked={rule.sendResolved} onChange={(sendResolved) => set({ sendResolved })} />
          </div>

          <div className="flex flex-col gap-2 rounded-card border border-[var(--pg-ly-line-soft)] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <b className="flex-1 text-sm">{o('grafana.push.preview')}</b>
              <button type="button" className={cn(TEXT_BUTTON, testLook)} disabled={busy !== null || missing !== null} onClick={() => void testSend()} data-testid="push-test-send">{o('grafana.push.drawer.test')}</button>
              <button type="button" className={cn(TEXT_BUTTON, previewLook)} disabled={!rule.name.trim()} onClick={runPreview} data-testid="push-preview-run">{o('grafana.push.preview')}</button>
            </div>
            <span className="text-xs text-muted-foreground">{o('grafana.push.preview_lead')}</span>
            {preview && <PreviewList items={preview.items} error={preview.error} now={now} />}
          </div>
          <Group label={o('grafana.push.card.title')} help={o('grafana.push.card.help')}>
            <GrafanaPushCard value={rule.card ?? null} onChange={(card) => set({ card })} />
          </Group>
          <div className="flex flex-col gap-2" data-testid="push-drawer-card">
            <b className="text-sm">{o('grafana.push.card_title')}</b>
            {rule.card && <span className="text-xs text-muted-foreground">{o('grafana.push.card.preview_note')}</span>}
            <LarkPreview message={sampleCard(rule, bot?.kind === 'app' && bot.listen)} botName={bot?.name ?? ''} />
          </div>
          {error && <FormMessage error>{error}</FormMessage>}
        </div>
        <footer className="flex items-center gap-2 border-t border-[var(--pg-ly-line-soft)] px-5 py-3">
          {props.view && <button type="button" className={cn(QUIET_DANGER_BUTTON, deleteLook === 'pg-fail' && deleteLook)} onClick={() => setRemoving(true)} data-testid="push-delete"><Trash2 aria-hidden="true" />{o('grafana.push.drawer.delete')}</button>}
          <span className="flex-1" />
          {missing && <span key={missing} className={cn('text-xs text-muted-foreground', missingIn)} data-testid="push-missing">{missing}</span>}
          <button type="button" className={TEXT_BUTTON} onClick={dismiss}>{o('grafana.push.drawer.cancel')}</button>
          <button type="button" className={cn(PRIMARY_BUTTON, saveLook)} disabled={busy !== null || missing !== null} onClick={() => void save()} data-testid="push-save">{o('grafana.push.drawer.save')}</button>
        </footer>
      </section>
      {asking && props.view && (
        <Leaving leaving={askLeaving}>
          <ConfirmDialog title={o('grafana.push.drawer.delete_title', { name: props.view.rule.name })} onClose={() => setRemoving(false)}
            footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setRemoving(false)}>{o('grafana.push.drawer.cancel')}</button><button type="button" className={cn(DANGER_BUTTON, busy === 'delete' && deleteLook)} disabled={busy !== null} onClick={() => void remove()} data-testid="push-delete-confirm">{o('grafana.push.drawer.delete')}</button></>}>
            <p>{o('grafana.push.drawer.delete_lead')}</p>
          </ConfirmDialog>
        </Leaving>
      )}
    </div>
  )
}
