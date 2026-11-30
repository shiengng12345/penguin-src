// The 机器人 module (`#bots`), as the owner approved it on 2026-11-29 (docs/upgrade/final/mockups/bots-2026-11-29,
// look A): it opens on the home list (BotsHome) and never opens a bot by itself. A bot's page heads with what it is,
// where it sends, how its connection is and today's sends, with 所有机器人 back to the list; its tabs are 动态 (by day,
// with the composer always open below: every send asks 确认发送 first), @ 指令 (app bots), Grafana 告警 (the 告警推送
// rules that send through it) and 模板. 凭据, adding / changing a bot and a command are centred popups (the whole
// screen under 768 px, like every Penguin dialog). Everything goes through Penguin's Rust commands (src-tauri/src/bots).
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { ArrowLeft, KeyRound } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, LAYERED, notify, ProductShell, Segmented, TEXT_BUTTON } from '../components/page'
import { useOpenTarget } from '../openLink'
import { errorText } from '../vault/opsApi'
import { pushRules, type PushRuleView } from '../vault/grafana/grafanaPushApi'
import { ProblemNote, Quiet } from '../vault/parts'
import { botCommands, botDelete, botGet, botHistory, botList, botSend, botTemplates, type BotDetail, type BotSummary, type CommandDetail, type HistoryEntry, type Message, type Target, type Template } from './botsApi'
import { b, useBotsLanguage } from './bots.strings'
import { BotCommands } from './BotCommands'
import { BotCreds } from './BotCreds'
import { BotForm } from './BotForm'
import { BotHistory, cardOf, filterOf, useHistory, type Ghost } from './BotHistory'
import { BotListen } from './BotListen'
import { BotGrafana, BotTemplates, templateMessage } from './BotPanels'
import { BotSend, ghostOf, type Compose, type Draft, type Refill } from './BotSend'
import { botSentCard, type AnyMessage } from './card/cardApi'
import { BotsHome, KindIcon } from './BotsHome'
import { HealthPill, kindLine, saveError, SendsTo, TodayWords } from './parts'
import { useChats, type Chats } from './useChats'
import './bots.css'

type Tab = 'feed' | 'commands' | 'grafana' | 'templates'
type Opened = { seq: number; entry?: number; compose?: Compose }


/** A history line put back into the composer: the card it was (its buttons are not kept), or the text. */
const messageOf = (row: HistoryEntry): Message => {
  const card = cardOf(row)
  return card.title !== null ? { kind: 'card', title: card.title, color: card.color ?? 'blue', body: card.body, buttons: [] } : { kind: 'text', text: card.body }
}

function BotPage(props: { bot: BotDetail; summary: BotSummary | undefined; rules: readonly PushRuleView[]; chats: Chats; opened: Opened | null; tick: number; onChanged(): void; onCreds(): void; onBack(): void }): ReactElement {
  const { bot, chats } = props
  const app = bot.config.kind === 'app'
  const [tab, setTab] = useState<Tab>('feed')
  // A link opens 动态 (the line it names, or the composer it fills).
  useEffect(() => { if (props.opened) setTab('feed') }, [props.opened])
  const history = useHistory(bot.id, props.tick)
  const [ghost, setGhost] = useState<Ghost | null>(null)
  const [fresh, setFresh] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const [unknown, setUnknown] = useState(false)
  // A refill belongs to the visit it was made in: a new link (a new `opened`) never brings it back.
  const [refill, setRefill] = useState<{ fill: Refill; opened: number } | null>(null)
  const visit = props.opened?.seq ?? 0
  const [commands, setCommands] = useState<CommandDetail[]>([])
  const [templates, setTemplates] = useState<Template[] | null>(null)
  // Sends of this visit, by their history line: 重试 puts exactly them back (the owner confirms again).
  const sent = useRef(new Map<number, { message: AnyMessage; target: Target | null }>())
  const lastTry = useRef<{ message: AnyMessage; target: Target | null } | null>(null)
  // The message 重试 put back: sent unchanged, its history line says 重试 (edited first, it is the owner's own).
  const retrying = useRef<string | null>(null)
  // Under 900 px the timeline and the workbench take turns.
  const [pane, setPane] = useState<'feed' | 'work'>('work')

  const loadCommands = useCallback(() => { if (app) botCommands(bot.id).then(setCommands, () => undefined) }, [app, bot.id])
  useEffect(loadCommands, [loadCommands])
  const loadTemplates = useCallback(() => { botTemplates().then(setTemplates, (error: unknown) => { notify('error', errorText(error)); setTemplates([]) }) }, [])
  useEffect(loadTemplates, [loadTemplates])
  const names = new Map(commands.flatMap((one) => one.command.people.filter((p) => p.name).map((p) => [p.openId, p.name] as [string, string])))

  const onDraft = useCallback((draft: Draft | null) => {
    setGhost((now) => (now?.state === 'sending' ? now : draft ? { message: draft.message, state: 'draft', seq: now?.seq } : null))
  }, [])

  const send = async (message: AnyMessage, to: Target | null): Promise<boolean> => {
    setBusy(true); setUnknown(false)
    lastTry.current = { message, target: to }
    const again = retrying.current === JSON.stringify(message)
    retrying.current = null
    setGhost((now) => ({ message: ghostOf(message), state: 'sending', seq: (now?.seq ?? 0) + 1 }))
    const before = history.rows?.[0]?.id ?? 0
    try {
      const result = await botSend(bot.id, to, message, again)
      if (result.status === 'sent') notify('success', b('send.sent'))
      if (result.status === 'unknown') setUnknown(true)
    } catch (error) {
      setGhost((now) => ({ message: ghostOf(message), state: 'fail', why: errorText(error), seq: (now?.seq ?? 0) + 1 }))
      setBusy(false)
      return false
    }
    // The send's line is looked for without 动态's filter (it may not match it), among the owner's own lines only (a
    // Grafana or AI send landing meanwhile is not this one).
    const shownPage = history.load()
    const page = Object.keys(filterOf(history.shown)).length > 0 ? await botHistory(bot.id).catch(() => []) : await shownPage
    const mine = page.find((row) => row.id > before && row.direction === 'out' && ((row.source ?? 'owner') === 'owner' || row.source === 'retry'))
    if (mine) sent.current.set(mine.id, { message, target: to })
    setFresh(before); setGhost(null); setBusy(false)
    props.onChanged()
    return true
  }
  const put = (fill: Omit<Refill, 'seq'>): void => { retrying.current = null; setRefill((now) => ({ fill: { ...fill, seq: (now?.fill.seq ?? 0) + 1 }, opened: visit })); setTab('feed'); setPane('work') }
  const putAgain = (fill: Omit<Refill, 'seq'>): void => { put(fill); retrying.current = JSON.stringify(fill.message) }
  // 再用这张: the sent card as Rust kept it (its blocks, values and template), into the builder; the owner sends.
  const reuse = (row: HistoryEntry): void => {
    botSentCard(row.id).then((card) => {
      if (!card) return
      put({ message: { kind: 'blocks', doc: card.doc, values: card.values, ...(card.templateId ? { templateId: card.templateId } : {}) }, template: card.templateId ?? undefined })
      if (!card.exact) notify('info', b('card.reuse_rebuilt'))
    }, (error: unknown) => notify('error', errorText(error)))
  }
  const retry = (row: HistoryEntry): void => {
    const exact = sent.current.get(row.id)
    putAgain(exact ? { message: exact.message, target: exact.target, confirm: true } : { message: messageOf(row) })
  }

  // The tab's underline slides to the chosen one.
  const tabs = useRef<HTMLDivElement>(null)
  const [ink, setInk] = useState<{ left: number; width: number } | null>(null)
  useLayoutEffect(() => {
    const place = (): void => {
      const on = tabs.current?.querySelector<HTMLElement>('[aria-selected="true"]')
      setInk(on && on.offsetWidth > 0 ? { left: on.offsetLeft, width: on.offsetWidth } : null)
    }
    place()
    if (typeof ResizeObserver === 'undefined' || !tabs.current) return
    const observer = new ResizeObserver(place)
    observer.observe(tabs.current)
    return () => observer.disconnect()
  }, [tab, commands.length])

  const enabled = commands.filter((one) => one.command.enabled).length
  const tabButton = (value: Tab, label: string, count?: number): ReactElement => (
    <button type="button" role="tab" aria-selected={tab === value} onClick={() => setTab(value)} data-testid={`bot-tab-${value}`}>{label}{count !== undefined && <small>{count}</small>}</button>
  )

  return (
    <div className="pg-bot-page" data-cb="" data-testid="bot-page">
      <header className="pg-bot-hd" data-testid="bot-head">
        <button type="button" className="pg-bot-back" onClick={props.onBack} data-testid="bot-back"><ArrowLeft aria-hidden="true" />{b('page.back')}</button>
        <div className="pg-bot-hd-top">
          <KindIcon kind={bot.config.kind} size="lg" />
          <div className="min-w-0 flex-1">
            <h1 className="pg-ly-display">{bot.name}</h1>
            <p className="sub">
              {kindLine(bot.config.kind, bot.config.kind === 'app' ? bot.config.platform : null)}
              {bot.config.kind === 'app' && bot.config.listen && <> · <span className="pg-bot-listening" data-testid="bot-head-listening"><i className="pg-bot-dot" />{b('head.listening')}</span></>}
            </p>
          </div>
          <HealthPill last={bot.lastTest} testId="bot-health" />
          <button type="button" className="pg-bot-btn" onClick={props.onCreds} data-testid="bot-open-creds"><KeyRound aria-hidden="true" />{b('creds.title')}</button>
        </div>
        <dl className="pg-bot-facts row">
          <div><dt>{b('home.to')}</dt><dd><SendsTo app={app} chats={chats} max={6} testId="bot-head-to" /></dd></div>
          <div><dt>{b('home.today')}</dt><dd>{props.summary ? <TodayWords today={props.summary.today} testId="bot-tally" /> : '…'}</dd></div>
          {props.rules.length > 0 && <div><dt>{b('tab.grafana')}</dt><dd>{props.rules.map((rule) => rule.rule.name).join(b('page.list_sep'))}</dd></div>}
        </dl>
      </header>
      <div ref={tabs} className="pg-bot-tabs" role="tablist" aria-label={b('head.tabs')}>
        {tabButton('feed', b('tab.feed'))}
        {app && tabButton('commands', b('tab.commands'), enabled)}
        {tabButton('grafana', b('tab.grafana'), props.rules.length)}
        {tabButton('templates', b('tab.templates'), templates?.length ?? 0)}
        {ink && <i aria-hidden="true" className="pg-bot-ink" style={{ width: ink.width, transform: `translateX(${ink.left}px)` }} />}
      </div>

      {tab === 'commands' && (
        <div className="pg-bot-panel pg-bot-swap" role="tabpanel">
          <BotListen bot={bot} onChanged={props.onChanged} />
          <BotCommands bot={bot} chats={chats} onChanged={loadCommands} />
        </div>
      )}
      {tab === 'grafana' && <BotGrafana rules={props.rules} app={app} />}
      {tab === 'templates' && <BotTemplates botName={bot.name} templates={templates ?? []} onChanged={loadTemplates} onUse={(template) => put({ message: templateMessage(template), template: template.id })} />}
      {/* 动态: the timeline on the left, the workbench on the right (kept while another tab shows: the draft stays). */}
      <div className="pg-cb-split" hidden={tab !== 'feed'} data-pane={pane}>
        <Segmented<'feed' | 'work'> className="pg-cb-panes" label={b('card.panes')} value={pane} onChange={setPane} testId="bot-panes"
          options={[{ value: 'work', label: b('card.pane_work') }, { value: 'feed', label: b('tab.feed') }]} />
        <div className="pg-cb-left">
          {tab === 'feed' && (
            <BotHistory app={app} chats={chats.items} names={names} history={history} focus={props.opened?.entry} ghost={ghost} fresh={fresh}
              onRetry={retry} onReuse={reuse} onRetryGhost={() => { if (lastTry.current) putAgain({ ...lastTry.current, confirm: true }) }} onCreds={props.onCreds} />
          )}
        </div>
        <div className="pg-cb-work-pane">
          {unknown && <p role="alert" className="pg-bot-note mb-2" data-tone="warn" data-testid="bot-send-unknown">{b('send.unknown')}</p>}
          <BotSend key={props.opened?.seq ?? 0} bot={bot} chats={chats} templates={templates} onTemplatesChanged={loadTemplates} compose={props.opened?.compose} refill={refill?.opened === visit ? refill.fill : null} busy={busy}
            onDraft={onDraft} send={send} />
        </div>
      </div>
    </div>
  )
}

export function BotsModule(_props: { active?: boolean }): ReactElement {
  useBotsLanguage()
  const [bots, setBots] = useState<BotSummary[] | null>(null)
  const [listError, setListError] = useState<unknown>(null)
  const [rules, setRules] = useState<PushRuleView[]>([])
  // None: the home list. A bot opens only when the owner picks it (or a link names it).
  const [selected, setSelected] = useState<string | null>(null)
  const [detail, setDetail] = useState<BotDetail | { error: unknown } | null>(null)
  const [popup, setPopup] = useState<'creds' | 'add' | 'edit' | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [tick, setTick] = useState(0)
  // "Open in Penguin": the history line to show, or the composer pre-filled (the owner sends). `seq` opens it anew.
  const [opened, setOpened] = useState<Opened | null>(null)
  const open = (id: string): void => { setSelected(id) }
  useOpenTarget(['bots'], (target) => {
    botList().then((found) => {
      if (!found.some((one) => one.id === target.bot)) { notify('error', b('open.unknown', { id: target.bot })); return }
      setBots(found); setListError(null); open(target.bot)
      setOpened((now) => ({ seq: (now?.seq ?? 0) + 1, entry: target.entry, compose: target.compose ? { template: target.template, params: target.params } : undefined }))
    }).catch((error: unknown) => notify('error', errorText(error)))
  })

  const loadList = useCallback(() => {
    botList().then((found) => {
      setBots(found); setListError(null)
    }).catch(setListError)
    // The rules only add their chips: Grafana not set up reads as none.
    pushRules().then(setRules, () => setRules([]))
  }, [])
  useEffect(() => loadList(), [loadList])
  const loadDetail = useCallback(() => {
    if (selected === null) { setDetail(null); return }
    botGet(selected).then(setDetail).catch((error: unknown) => setDetail({ error }))
  }, [selected])
  useEffect(() => { setDetail(null); loadDetail() }, [loadDetail])
  const bot = detail && 'id' in detail && detail.id === selected ? detail : null
  const chats = useChats(bot?.config.kind === 'app' ? bot.id : null)

  const changed = (): void => { loadList(); loadDetail() }
  const back = (): void => { setSelected(null); setOpened(null) }
  const remove = async (): Promise<void> => {
    if (!bot) return
    try {
      await botDelete(bot.id, bot.revision)
      notify('success', b('act.deleted', { name: bot.name }))
      setDeleting(false)
      back()
      loadList()
    } catch (error) { notify('error', saveError(error)); setDeleting(false); changed() }
  }

  let body: ReactElement
  if (listError !== null && bots === null) body = <div className="p-6"><ProblemNote error={listError} onRetry={() => loadList()} /></div>
  else if (bots === null) body = <Quiet>{b('common.loading')}</Quiet>
  else if (selected === null) body = <BotsHome bots={bots} rules={rules} onOpen={open} onAdd={() => setPopup('add')} />
  else if (detail && 'error' in detail) body = <div className="p-6"><ProblemNote error={detail.error} onRetry={loadDetail} /></div>
  else if (!bot) body = <Quiet>{b('common.loading')}</Quiet>
  else {
    body = <BotPage key={bot.id} bot={bot} summary={bots.find((one) => one.id === bot.id)} rules={rules.filter((rule) => rule.rule.botId === bot.id)} chats={chats} opened={opened} tick={tick}
      onChanged={changed} onCreds={() => setPopup('creds')} onBack={back} />
  }

  return (
    <ProductShell label={b('head.title')} titleId="bots-module-title" testId="bots-module" className={LAYERED}>
      <div className="pg-bots flex h-full min-h-0 flex-col">
        <main className="pg-ly-canvas flex min-h-0 min-w-0 flex-1">{body}</main>
        {popup === 'creds' && bot && (
          <BotCreds bot={bot} chats={chats} onClose={() => setPopup(null)} onChanged={changed} onEdit={() => setPopup('edit')} onDelete={() => { setPopup(null); setDeleting(true) }} />
        )}
        {(popup === 'add' || (popup === 'edit' && bot)) && (
          <BotForm bot={popup === 'edit' && bot ? bot : undefined} onClose={() => { setPopup(null); setTick((n) => n + 1) }} onSaved={(saved) => {
            loadList()
            if (saved.id === selected) loadDetail()
            else open(saved.id)
          }} />
        )}
        {deleting && bot && (
          <ConfirmDialog title={b('act.delete_title', { name: bot.name })} onClose={() => setDeleting(false)} footer={<>
            <button type="button" className={TEXT_BUTTON} onClick={() => setDeleting(false)}>{b('drawer.cancel')}</button>
            <button type="button" className={DANGER_BUTTON} onClick={() => void remove()} data-testid="bot-delete-go">{b('act.delete_go')}</button>
          </>}>
            <p>{b('act.delete_lead')}</p>
          </ConfirmDialog>
        )}
      </div>
    </ProductShell>
  )
}
