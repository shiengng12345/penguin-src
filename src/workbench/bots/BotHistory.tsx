// 动态: newest first, grouped by Malaysia-time day (今天 · 11月29日 周日), each line at its MYT time (15:31; the
// seconds on hover), 50 lines a page ("更早的" reads the ones before); shown by kind, chat, time, source and words, the
// filter run in Rust over every kept line (and kept by 更早的). Each line says who caused it (你发的, AI 准备的, …). What this
// bot sent is drawn as the Lark card the group got, with 已送达 / 没送达 (and why, with 重试 and 看凭据); every
// @command it got is a line with its steps (收到 → 确认 → 执行 → 已回复, or why it was refused); a time its long
// connection was down is a line too (those @s were never heard). A result Penguin could not learn is 结果未知: it is
// never sent again by itself. While a message is being written it stands at the top, dashed.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { Search } from 'lucide-react'

import { Segmented } from '../components/page'
import { errorText } from '../vault/opsApi'
import { ProblemNote } from '../vault/parts'
import { botHistory, HISTORY_PAGE, HISTORY_SOURCES, type Chat, type HistoryEntry, type HistoryFilter, type HistoryStep, type Message } from './botsApi'
import { b } from './bots.strings'
import { gapWords } from './BotListen'
import { CHECK, dayLabel, LarkCard, mytDay, mytDayStart, mytFull, mytHm } from './parts'

type Filter = 'all' | 'out' | 'in' | 'todo'
type When = 'all' | 'today' | '7d' | '30d'
const WHEN_DAYS: Record<When, number | null> = { all: null, today: 0, '7d': 6, '30d': 29 }

/** 动态's filters as the owner set them ('' : any). */
export interface Shown { kind: Filter; chat: string; when: When; query: string; source: '' | (typeof HISTORY_SOURCES)[number] }
export const SHOW_ALL: Shown = { kind: 'all', chat: '', when: 'all', query: '', source: '' }

/** bot_history's arguments for them (the time range from the MYT midnight `when` names). */
export function filterOf(shown: Shown, now = Date.now()): HistoryFilter {
  const days = WHEN_DAYS[shown.when]
  const query = shown.query.trim()
  return {
    ...(shown.kind === 'out' || shown.kind === 'in' ? { direction: shown.kind } : {}),
    ...(shown.kind === 'todo' ? { problem: true } : {}),
    ...(shown.chat ? { destination: shown.chat } : {}),
    ...(days === null ? {} : { since: mytDayStart(mytDay(now) - days) }),
    ...(shown.source ? { source: shown.source } : {}),
    ...(query ? { query } : {}),
  }
}

const sourceName = (one: (typeof HISTORY_SOURCES)[number]): string => b(`source.${one}`) // i18n-ignore: a catalog key

/** Who caused a line, as its chip: 你发的, 重试, AI 准备的 · claude-code, Grafana 告警 · <rule>, @ 指令回复, 来源未知. */
export function sourceWords(row: HistoryEntry): string {
  const by = row.sourceDetail ?? ''
  switch (row.source) {
    case 'owner': return b('source.owner')
    case 'retry': return b('source.retry')
    case 'ai': return by ? b('source.ai_by', { name: by }) : b('source.ai')
    case 'grafana': return by ? b('source.grafana_by', { name: by }) : b('source.grafana')
    case 'command': return b('source.command')
    default: return b('source.unknown')
  }
}

/** Needs the owner: a result nobody knows, or one that failed. */
export const needsLook = (row: HistoryEntry): boolean => row.status === 'unknown' || row.status === 'failed'

/** Where a line went, in words: its own group, a chat by name when known, or a person. */
export function destinationWords(destination: string, chats: readonly Chat[]): string {
  if (destination === 'webhook') return b('history.to_own_group')
  const [kind, ...rest] = destination.split(':')
  const id = rest.join(':')
  if (kind === 'chat') return b('history.to_chat', { name: chats.find((chat) => chat.chatId === id)?.name ?? id })
  if (kind === 'user') return b('history.to_user', { id })
  return destination
}

/** An inbound line's chat, by name when known. */
const chatName = (destination: string, chats: readonly Chat[]): string => {
  const id = destination.replace(/^chat:/, '')
  return chats.find((chat) => chat.chatId === id)?.name ?? id
}

const STEP_WORD = {
  received: 'history.step.received', confirmed: 'history.step.confirmed', cancelled: 'history.step.cancelled', expired: 'history.step.expired',
  refused: 'history.step.refused', executed: 'history.step.executed', failed: 'history.step.failed', unknown: 'history.step.unknown',
  replied: 'history.step.replied', reply_failed: 'history.step.reply_failed', confirm_asked: 'history.step.confirm_asked',
} as const

/** 收到 → 确认 → 执行 → 已回复: the steps a person cares about (the 确认 card going out is one step, not two). */
export function stepWords(steps: readonly HistoryStep[]): string[] {
  const out: string[] = []
  steps.forEach((step, index) => {
    if (step.step === 'confirm_refused') return
    if (step.step === 'replied' && steps[index - 1]?.step === 'confirm_asked') return
    const key = STEP_WORD[step.step as keyof typeof STEP_WORD]
    if (!key) return
    const word = step.step === 'refused' && step.note ? b('history.step.refused_why', { why: step.note }) : b(key)
    if (out[out.length - 1] !== word) out.push(word)
  })
  return out
}

/** How long a gap lasted: 断了 25 分钟. */
function gapLength(row: HistoryEntry): string {
  const steps = row.steps ?? []
  const back = steps.find((step) => step.step !== 'down')
  if (!back) return b('history.status.open')
  return b('history.gap_minutes', { n: Math.max(1, Math.round((back.at - row.at) / 60_000)) })
}

type StatusWord = `history.status.${HistoryEntry['status']}`
const statusWord = (status: HistoryEntry['status']): StatusWord => `history.status.${status}` // i18n-ignore: a catalog key

/** A sent line as its card: the title, body and colour it was sent with; an older line has only its summary. */
export function cardOf(row: HistoryEntry): { title: string | null; body: string; color: HistoryEntry['color'] } {
  if (row.title != null || row.body != null) return { title: row.title ?? null, body: row.body ?? '', color: row.color ?? null }
  const card = /^卡片 · (.*)$/s.exec(row.summary) // i18n-ignore: the backend's own summary of a card
  return card ? { title: card[1]!, body: '', color: null } : { title: null, body: row.summary, color: null }
}

/** The page's history: a page at a time, newest first as the backend gives it. */
export function useHistory(botId: string, tick: number): { rows: HistoryEntry[] | null; more: boolean; error: unknown; load(before?: number): Promise<HistoryEntry[]>
  /** The page whose read failed, read again (a network problem reading by itself): the older pages shown stay. */ again(): void
  /** The filters; a change reads the newest page anew, and 更早的 keeps them. */ shown: Shown; setShown(next: Shown): void } {
  const [rows, setRows] = useState<HistoryEntry[] | null>(null)
  const [more, setMore] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [shown, setShown] = useState<Shown>(SHOW_ALL)
  // The page whose read failed last (undefined: the newest).
  const failed = useRef<number | undefined>(undefined)
  // Bumped by each new filter, at once: a page read for an older one is dropped (typing outruns the reads).
  const generation = useRef(0)
  const current = useRef(shown)
  // Each filter's `load` knows its generation from when it was made, so a call of an older one made after the bump
  // (an effect in the same pass) is dropped too.
  const load = useMemo(() => {
    const mine = generation.current
    return (before?: number): Promise<HistoryEntry[]> => {
      setError(null)
      return botHistory(botId, filterOf(shown), before).then((page) => {
        if (mine !== generation.current) return page
        setRows((now) => {
          if (before === undefined) return page
          // An older page asked twice at once (更早的 pressed while its read by itself is on its way) is shown once.
          const seen = new Set(now?.map((row) => row.id))
          return [...(now ?? []), ...page.filter((row) => !seen.has(row.id))]
        })
        setMore(page.length === HISTORY_PAGE)
        return page
      }, (failure: unknown) => { if (mine === generation.current) { failed.current = before; setError(failure) } return [] })
    }
  }, [botId, shown])
  useEffect(() => { void load() }, [load, tick])
  const choose = useCallback((next: Shown) => {
    if (next === current.current) return
    current.current = next
    generation.current += 1
    setShown(next)
  }, [])
  return { rows, more, error, load, again: () => void load(failed.current), shown, setShown: choose }
}

/** The message being written, sent, or that could not be sent. */
export interface Ghost { message: Message; state: 'draft' | 'sending' | 'fail'; why?: string; seq?: number }

const ghostCard = (message: Message): ReactElement => (message.kind === 'text'
  ? <LarkCard body={message.text} testId="bot-preview" />
  : <LarkCard title={message.title} color={message.color} body={message.body} buttons={message.buttons.map((one) => one.text)} testId="bot-preview" />)

export function BotHistory(props: {
  /** An app bot: lines can be shown by chat. */
  app: boolean
  chats: readonly Chat[]
  /** The people named in the commands (open_id → name), to say who asked by name. */
  names: ReadonlyMap<string, string>
  history: ReturnType<typeof useHistory>
  focus?: number
  ghost: Ghost | null
  /** Lines newer than this landed from a send just now: they pop (or shake). */
  fresh: number | null
  onRetry(row: HistoryEntry): void
  /** 再用这张: a sent card line back into the card builder. */
  onReuse?(row: HistoryEntry): void
  onRetryGhost(): void
  onCreds(): void
}): ReactElement {
  const { rows, more, error, load, shown: show, setShown } = props.history
  const set = (change: Partial<Shown>): void => setShown({ ...show, ...change })
  // The search box's words reach the filter once typing pauses, over the filters as they are then.
  const [query, setQuery] = useState(show.query)
  const latest = useRef(show)
  latest.current = show
  useEffect(() => {
    if (query === latest.current.query) return
    const timer = setTimeout(() => setShown({ ...latest.current, query }), 250)
    return () => clearTimeout(timer)
  }, [query]) // eslint-disable-line react-hooks/exhaustive-deps
  const names = props.names
  // A link naming a line shows it: no filter of before may hide it.
  useEffect(() => { if (props.focus !== undefined) { setShown(SHOW_ALL); setQuery('') } }, [props.focus]) // eslint-disable-line react-hooks/exhaustive-deps

  const all = rows ?? []
  const focused = useRef<HTMLLIElement | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  const last = all[all.length - 1]
  // Newest first: the line is on an older page while the oldest shown is still newer than it.
  useEffect(() => {
    if (props.focus === undefined || error !== null || last === undefined) return
    if (all.some((row) => row.id === props.focus)) focused.current?.scrollIntoView?.({ block: 'center' })
    else if (more && last.id > props.focus) void load(last.id)
  }, [props.focus, rows, more, error]) // eslint-disable-line react-hooks/exhaustive-deps
  // The newest line, or the draft, is in view at the top (unless a link asked for an older one).
  const newest = all[0]?.id
  const ghostShown = props.ghost !== null
  useLayoutEffect(() => {
    if (props.focus !== undefined || !panel.current) return
    panel.current.scrollTop = 0
  }, [newest, ghostShown, props.ghost?.state, props.focus])

  // shortcut: the count is of the lines loaded so far (the filter itself runs in Rust over all of them), upgrade to a
  // backend count if the owner wants the total.
  const todo = all.filter(needsLook).length
  const who = (row: HistoryEntry): string => (row.actor ? names.get(row.actor) ?? row.actor : '')
  const filtered = show.kind !== 'all' || show.chat !== '' || show.when !== 'all' || show.query.trim() !== '' || show.source !== ''
  const shown = all
  // Chats to show by: the bot's chats, and any other a line went to.
  const chatChoices = new Map(props.chats.map((one) => [`chat:${one.chatId}`, one.name]))
  all.forEach((row) => { if (row.destination.startsWith('chat:') && !chatChoices.has(row.destination)) chatChoices.set(row.destination, chatName(row.destination, props.chats)) })
  // The chat chosen stays a choice when no line of it is loaded.
  if (show.chat && !chatChoices.has(show.chat)) chatChoices.set(show.chat, chatName(show.chat, props.chats))
  const groups: Array<{ day: number; rows: HistoryEntry[] }> = []
  shown.forEach((row) => {
    const day = mytDay(row.at)
    if (groups[groups.length - 1]?.day === day) groups[groups.length - 1]!.rows.push(row)
    else groups.push({ day, rows: [row] })
  })

  const event = (row: HistoryEntry, index: number): ReactElement => {
    let state: string
    let body: ReactElement
    let status: ReactElement | null = null
    if (row.direction === 'gap') {
      state = row.status === 'open' ? 'warn' : 'quiet'
      body = (
        <p className="pg-bot-line" data-k="gap">
          <b>{b('history.gap_title')}</b> <span>· {gapWords(row)}</span>
          <span className="block text-xs">{b('listen.gap_lost')} · {gapLength(row)}</span>
        </p>
      )
    } else if (row.direction === 'in') {
      state = row.status === 'done' ? 'ok' : row.status === 'failed' ? 'fail' : row.status === 'unknown' || row.status === 'waiting' || row.status === 'running' ? 'warn' : 'quiet'
      body = (
        <p className="pg-bot-line" data-k="in">
          <b>@{row.summary}</b> <span>· {b('history.asked_in', { who: who(row), chat: chatName(row.destination, props.chats) })} · {b(statusWord(row.status))}</span>
          <span className="block text-xs" data-testid="bot-history-steps">{stepWords(row.steps ?? []).join(' → ')}</span>
          {row.error && needsLook(row) && <span className="block text-xs">{errorText(row.error)}</span>}
        </p>
      )
    } else {
      const card = cardOf(row)
      state = row.status === 'sent' ? 'ok' : row.status === 'failed' ? 'fail' : 'unknown'
      body = <LarkCard title={card.title} color={card.color} body={card.body} />
      status = row.status === 'sent'
        ? <><span className="delivered">{CHECK}{b('feed.delivered')}</span><span>{destinationWords(row.destination, props.chats)}</span></>
        : row.status === 'failed'
          ? <><span className="why">{b('feed.not_delivered', { why: row.error ? errorText(row.error) : b('send.failed') })}</span>
              <button type="button" className="pg-bot-tbtn" onClick={() => props.onRetry(row)} data-testid="bot-history-retry">{b('feed.retry')}</button>
              <button type="button" className="pg-bot-tbtn" onClick={props.onCreds}>{b('feed.creds')}</button></>
          : <span className="warn">{b('history.status.unknown')}{row.error ? ` · ${errorText(row.error)}` : ''} · {b('feed.unknown_tail')}</span>
      const onReuse = props.onReuse
      if (onReuse && card.title !== null) status = <>{status}<button type="button" className="pg-bot-tbtn" onClick={() => onReuse(row)} data-testid="bot-history-reuse">{b('card.reuse')}</button></>
    }
    const chip = row.direction === 'gap' ? null : <span className="pg-bot-src" data-src={row.source ?? 'unknown'} data-testid="bot-history-source">{sourceWords(row)}</span>
    if (chip && status) status = <>{status}{chip}</>
    else if (chip) status = chip
    const isFresh = props.fresh !== null && row.id > props.fresh
    return (
      <li key={row.id} ref={row.id === props.focus ? focused : undefined} className="pg-bot-ev" data-state={state} style={{ '--i': Math.min(index, 8) } as CSSProperties}
        data-testid="bot-history-row" data-direction={row.direction} data-status={row.status} data-focused={row.id === props.focus ? 'true' : undefined} aria-current={row.id === props.focus ? 'true' : undefined}
        data-landed={isFresh && state === 'ok' ? '' : undefined} data-shake={isFresh && state === 'fail' ? '' : undefined}>
        <time dateTime={new Date(row.at).toISOString()} title={mytFull(row.at)}>{mytHm(row.at)}</time>
        <i className="pg-bot-node" aria-hidden="true" />
        <div className="min-w-0">{body}{status && <p className="pg-bot-st">{status}</p>}</div>
      </li>
    )
  }

  const ghost = props.ghost
  let index = 0
  return (
    <>
      <div className="pg-bot-tools" data-testid="bot-history-tools">
        <Segmented<Filter> label={b('history.filter')} value={show.kind} onChange={(kind) => set({ kind })} testId="bot-history-filter"
          options={[
            { value: 'all', label: b('history.all') },
            { value: 'out', label: b('history.out') },
            { value: 'in', label: b('history.in') },
            { value: 'todo', label: todo > 0 ? b('history.todo_n', { n: todo }) : b('history.todo') },
          ]} />
        {props.app && (
          <select className="pg-bot-select" aria-label={b('history.chat')} value={show.chat} onChange={(event) => set({ chat: event.target.value })} data-testid="bot-history-chat">
            <option value="">{b('history.chat_all')}</option>
            {[...chatChoices].map(([value, name]) => <option key={value} value={value}>{name}</option>)}
          </select>
        )}
        <select className="pg-bot-select" aria-label={b('history.when')} value={show.when} onChange={(event) => set({ when: event.target.value as When })} data-testid="bot-history-when">
          <option value="all">{b('history.when_all')}</option>
          <option value="today">{b('history.when_today')}</option>
          <option value="7d">{b('history.when_7d')}</option>
          <option value="30d">{b('history.when_30d')}</option>
        </select>
        <select className="pg-bot-select" aria-label={b('history.source')} value={show.source} onChange={(event) => set({ source: event.target.value as Shown['source'] })} data-testid="bot-history-source-filter">
          <option value="">{b('history.source_all')}</option>
          {HISTORY_SOURCES.map((one) => <option key={one} value={one}>{sourceName(one)}</option>)}
        </select>
        <span className="sp" />
        <label className="pg-bot-search"><Search aria-hidden="true" /><input type="search" aria-label={b('history.search')} value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" spellCheck={false} /></label>
      </div>
      <div ref={panel} className="pg-bot-panel" role="tabpanel" data-testid="bot-history">
        {error !== null && <ProblemNote error={error} onRetry={() => void load()} onAutoRetry={props.history.again} />}
        {ghost && (
          <ol className="pg-bot-feed">
            <li key={`ghost-${ghost.seq ?? 0}`} className="pg-bot-ev" data-state={ghost.state} data-appear="" data-shake={ghost.state === 'fail' ? '' : undefined} data-testid="bot-draft">
              <time>{b('feed.now')}</time>
              <i className="pg-bot-node" aria-hidden="true" />
              <div className="min-w-0">
                {ghostCard(ghost.message)}
                <p className="pg-bot-st" aria-live="polite">
                  {ghost.state === 'draft' && <span>{b('feed.draft')}</span>}
                  {ghost.state === 'sending' && <span>{b('send.sending')}</span>}
                  {ghost.state === 'fail' && <>
                    <span className="why" role="alert">{b('feed.not_delivered', { why: ghost.why ?? b('send.failed') })}</span>
                    <button type="button" className="pg-bot-tbtn" onClick={props.onRetryGhost}>{b('feed.retry')}</button>
                    <button type="button" className="pg-bot-tbtn" onClick={props.onCreds}>{b('feed.creds')}</button>
                  </>}
                </p>
              </div>
            </li>
          </ol>
        )}
        {rows !== null && shown.length === 0 && ghost === null && error === null && (
          <div className="py-10 text-center" data-testid="bot-history-empty">
            <p className="pg-ly-display text-lg font-bold">{filtered ? b('history.none_match_title') : b('history.empty_title')}</p>
            <p className="mt-1 text-[13px] text-muted-foreground">{filtered ? b('history.none_match') : b('history.empty')}</p>
          </div>
        )}
        {groups.map((group) => (
          <section key={group.day} data-testid="bot-day">
            <h3 className="pg-bot-day">{dayLabel(group.day)}<span>{b('day.tz')}</span></h3>
            <ol className="pg-bot-feed">{group.rows.map((row) => event(row, index++))}</ol>
          </section>
        ))}
        {more && all.length > 0 && (
          <button type="button" className="pg-bot-tbtn mt-2 block" onClick={() => void load(all[all.length - 1]!.id)} data-testid="bot-history-more">{b('history.more')}</button>
        )}
      </div>
    </>
  )
}
