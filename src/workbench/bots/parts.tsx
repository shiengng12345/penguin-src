// Small pieces the 机器人 pages share: a bot's kind line, the dot that says how its last test went, the centred popup
// every form and detail opens in, and a message drawn as the Lark card a group sees.
import { useRef, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { X } from 'lucide-react'

import { useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { languageTag } from '../lib/i18n'
import { errorCode, errorText } from '../vault/opsApi'
import type { BotKind, CardColor, LastTest, Platform, Tally } from './botsApi'
import type { Chats } from './useChats'
import { b } from './bots.strings'

/** 应用机器人 · Lark/飞书, or 群机器人. */
export function kindLine(kind: BotKind, platform: Platform | null): string {
  if (kind === 'webhook') return b('kind.webhook')
  return `${b('kind.app')} · ${platform === 'feishu' ? b('platform.feishu') : b('platform.lark')}`
}

export type Health = 'ok' | 'bad' | 'none'
export const healthOf = (last: LastTest | null): Health => (last === null ? 'none' : last.ok ? 'ok' : 'bad')

export function testWord(last: LastTest | null): string {
  return last === null ? b('test.untested') : last.ok ? b('test.ok') : b('test.failed')
}

/** How the last test went, as a dot (its words for a screen reader). */
export function TestDot(props: { last: LastTest | null; className?: string }): ReactElement {
  return <span role="img" aria-label={testWord(props.last)} title={testWord(props.last)} className={cn('pg-bot-dot', props.className)} data-h={healthOf(props.last)} />
}

// Every time on these pages is Malaysia time (UTC+8, no daylight saving), on a computer in any zone: a moment shifted by
// eight hours and read with the UTC getters.
const MYT_MS = 8 * 3_600_000
const DAY_MS = 86_400_000
const wall = (at: number): string => new Date(at + MYT_MS).toISOString()
/** The MYT day a moment is in (days since 1970-01-01 MYT). */
export const mytDay = (at: number): number => Math.floor((at + MYT_MS) / DAY_MS)
/** The moment a MYT day (as `mytDay` counts it) starts. */
export const mytDayStart = (day: number): number => day * DAY_MS - MYT_MS
/** 15:31 */
export const mytHm = (at: number): string => wall(at).slice(11, 16)
/** 2026-11-29 15:31:08 MYT: the seconds a line's time shows on hover. */
export const mytFull = (at: number): string => `${wall(at).slice(0, 19).replace('T', ' ')} MYT` // i18n-ignore: the zone's name, as every page writes it
/** 今天 15:31, or 11-28 09:14 before today. */
export const mytWhen = (at: number): string => (mytDay(at) === mytDay(Date.now()) ? b('home.today_at', { hm: mytHm(at) }) : `${wall(at).slice(5, 10)} ${mytHm(at)}`)
/** A day's heading: 今天 · 11月29日 周日, 昨天 · …, or the date alone. */
export function dayLabel(day: number): string {
  const date = new Date(day * DAY_MS)
  const md = date.toLocaleDateString(languageTag(), { timeZone: 'UTC', month: 'short', day: 'numeric' })
  const wd = date.toLocaleDateString(languageTag(), { timeZone: 'UTC', weekday: 'short' })
  const words = b('day.date', { md, wd })
  const today = mytDay(Date.now())
  return day === today ? b('day.today', { date: words }) : day === today - 1 ? b('day.yesterday', { date: words }) : words
}

/** 连接正常 / 凭据有问题 / 还没测试, as a pill. */
export function HealthPill(props: { last: LastTest | null; testId?: string }): ReactElement {
  const health = healthOf(props.last)
  const words = health === 'ok' ? b('test.ok') : health === 'bad' ? b('home.creds_bad') : b('test.untested')
  const ms = props.last?.ok && props.last.ms != null ? b('head.health_ms', { ms: props.last.ms }) : undefined
  return <span className="pg-bot-pill" data-tone={health} title={ms} data-testid={props.testId}><i className="pg-bot-dot" data-h={health} />{words}</span>
}

/** 4 条 · 1 条没发出去 · 1 条不确定, or 今天还没发. */
export function TodayWords(props: { today: Tally; testId?: string }): ReactElement {
  const { sent, failed, unknown } = props.today
  if (sent === 0) return <span className="muted" data-testid={props.testId}>{b('home.today_none')}</span>
  return (
    <span data-testid={props.testId}>
      <b>{b('home.today_n', { n: sent })}</b>
      {failed > 0 && <span className="bad">{b('home.today_failed', { n: failed })}</span>}
      {unknown > 0 && <span className="warn">{b('home.today_unknown', { n: unknown })}</span>}
    </span>
  )
}

/** Where a bot sends: a group bot only to its own group (Lark never tells its name); an app bot to its chats. */
export function SendsTo(props: { app: boolean; chats: Chats; max: number; testId?: string }): ReactElement {
  const { items, error, loading, hasMore } = props.chats
  let inner: ReactNode
  if (!props.app) inner = <span className="chip">{b('home.own_group')}</span>
  else if (items.length === 0) inner = <span className="muted">{error !== null ? b('home.chats_unread') : loading ? '…' : b('home.no_chats')}</span>
  else {
    const extra = items.length - props.max
    inner = <>{items.slice(0, props.max).map((chat) => <span key={chat.chatId} className="chip">{chat.name}</span>)}{(extra > 0 || hasMore) && <span className="muted">{extra > 0 ? `+${extra}` : ''}{hasMore ? '…' : ''}</span>}</>
  }
  return <span className="pg-bot-to" data-testid={props.testId}>{inner}</span>
}

/** A refusal in the owner's words: a stale edit says what to do; anything else is the backend's own sentence. */
export function saveError(error: unknown): string {
  return errorCode(error) === 'CONFLICT' ? b('error.conflict') : errorText(error)
}

/** A popup over the page, centred, scaling in (never a slide from the side): Escape, × or the scrim close it. */
export function BotPopup(props: { title: string; onClose(): void; children: ReactNode; testId?: string; wide?: boolean; under?: ReactNode }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  return (
    <div className="pg-bot-pop-wrap" data-testid={props.testId}>
      <div className="pg-bot-scrim" onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={props.title} className="pg-bot-pop" data-wide={props.wide ? '' : undefined}>
        <header className="pg-bot-pop-head">
          <h2>{props.title}</h2>
          <button type="button" data-pg-close="" aria-label={b('drawer.close')} onClick={props.onClose} className="grid h-7 w-7 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-4 w-4" /></button>
        </header>
        {props.under}
        <div className="pg-bot-pop-body">{props.children}</div>
      </section>
    </div>
  )
}

// Lark's own header colours: the card's header takes one, softly.
export const HEADER_COLOR: Record<CardColor, string> = { blue: '#3370FF', green: '#2EA121', orange: '#ED6D0C', red: '#F54A45', grey: '#8F959E' }

/** A message as the group sees it: a card's header (its colour), the body and its buttons; a text has no header. */
export function LarkCard(props: { title?: string | null; color?: CardColor | null; body: string; buttons?: string[]; testId?: string }): ReactElement {
  const color = props.color ?? null
  return (
    <article className="pg-bot-lk" data-testid={props.testId}>
      {props.title != null && (
        <h4 data-color={color ?? undefined} style={color ? ({ '--bot-hc': HEADER_COLOR[color] } as CSSProperties) : undefined}>{props.title || b('send.preview_no_title')}</h4>
      )}
      {props.body !== '' && <p>{props.body}</p>}
      {props.buttons && props.buttons.length > 0 && <div className="btns">{props.buttons.map((text, index) => <span key={index}>{text || '…'}</span>)}</div>}
    </article>
  )
}

/** The tick a delivered line carries; it draws itself when the line lands. */
export const CHECK = <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8.5l3.2 3L13 4.5" /></svg>
