// 机器人's home (owner, 2026-11-29, look A): every bot as an equal-size card, nothing opened by itself. A card says what
// the bot is, where it sends, how its connection is, today's sends (Rust's count), its newest message, and the Grafana
// alert rules and @ commands tied to it. Bots whose credentials failed come first, under 要处理. 上次看的 is a button.
import { useEffect, useState, type ReactElement } from 'react'
import { Bell, Bot, CircleAlert, Plus, Search, Terminal, Webhook } from 'lucide-react'

import { EmptyScene, PRIMARY_BUTTON, Segmented } from '../components/page'
import { errorText } from '../vault/opsApi'
import type { PushRuleView } from '../vault/grafana/grafanaPushApi'
import { botCommands, type BotSummary, type CommandDetail } from './botsApi'
import { b } from './bots.strings'
import { HealthPill, kindLine, mytWhen, SendsTo, TodayWords } from './parts'
import { useChats } from './useChats'

type Kind = 'all' | 'webhook' | 'app'

/** The rules that push through a bot, as chips: 「Grafana：严重告警 → 值班群 · 今天 1 条」 or 「· 已停用」. */
export const ruleWords = (rule: PushRuleView): string =>
  b('home.rule', { name: rule.rule.name }) + (!rule.rule.enabled ? b('home.rule_off') : rule.sentToday > 0 ? b('home.rule_today', { n: rule.sentToday }) : '')

export function KindIcon(props: { kind: BotSummary['kind']; size?: 'lg' }): ReactElement {
  const Icon = props.kind === 'app' ? Bot : Webhook
  return <span className="pg-bot-ico" data-kind={props.kind} data-size={props.size} aria-hidden="true"><Icon /></span>
}

function BotCard(props: { bot: BotSummary; rules: readonly PushRuleView[]; onOpen(): void }): ReactElement {
  const { bot } = props
  const app = bot.kind === 'app'
  const chats = useChats(app ? bot.id : null)
  const [commands, setCommands] = useState<CommandDetail[]>([])
  useEffect(() => { if (app) botCommands(bot.id).then(setCommands, () => undefined) }, [app, bot.id])
  const on = commands.filter((one) => one.command.enabled)
  const writes = on.filter((one) => one.writes).length
  const last = bot.lastSent
  const bad = bot.lastTest !== null && !bot.lastTest.ok
  return (
    <button type="button" className="pg-bot-card" data-h={bad ? 'bad' : undefined} onClick={props.onOpen} data-testid={`bots-card-${bot.id}`}>
      <span className="pg-bot-card-top">
        <KindIcon kind={bot.kind} />
        <span className="min-w-0 flex-1">
          <span className="name">{bot.name}</span>
          <span className="sub">{kindLine(bot.kind, bot.platform)}{bot.listen && ` · ${b('head.listening')}`}</span>
        </span>
        <HealthPill last={bot.lastTest} />
      </span>
      {bad && bot.lastTest && (
        <span className="pg-bot-problem"><CircleAlert aria-hidden="true" />{b('home.problem', { why: bot.lastTest.error ? errorText(bot.lastTest.error) : b('test.failed'), at: mytWhen(bot.lastTest.at) })}</span>
      )}
      <span className="pg-bot-facts">
        <span><span className="dt">{b('home.to')}</span><SendsTo app={app} chats={chats} max={3} testId="bot-card-to" /><ChatsAge readAt={chats.readAt} /></span>
        <span><span className="dt">{b('home.today')}</span><TodayWords today={bot.today} testId="bot-card-today" /></span>
        <span><span className="dt">{b('home.last')}</span>
          <span className="truncate" data-testid="bot-card-last">{last ? `${mytWhen(last.at)} · ${last.title ?? last.summary}` : <span className="muted">{b('home.never')}</span>}</span>
        </span>
      </span>
      {(props.rules.length > 0 || on.length > 0) && (
        <span className="pg-bot-links" data-testid="bot-card-links">
          {props.rules.map((rule) => <span key={rule.id} className="chip" data-off={rule.rule.enabled ? undefined : ''}><Bell aria-hidden="true" />{ruleWords(rule)}</span>)}
          {on.length > 0 && <span className="chip"><Terminal aria-hidden="true" />{b('home.commands', { n: on.length })}{writes > 0 && b('home.commands_writes', { n: writes })}</span>}
        </span>
      )}
    </button>
  )
}

/** A kept list of chats (Rust reads Lark at most every 5 minutes) says how old it is, quietly; under a minute, nothing. */
function ChatsAge(props: { readAt: number | null }): ReactElement | null {
  const minutes = props.readAt === null ? 0 : Math.floor((Date.now() - props.readAt) / 60_000)
  return minutes < 1 ? null : <span className="muted text-[11px]" data-testid="bot-card-chats-age">{b('home.chats_age', { n: minutes })}</span>
}

export function BotsHome(props: { bots: readonly BotSummary[]; rules: readonly PushRuleView[]; onOpen(id: string): void; onAdd(): void }): ReactElement {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<Kind>('all')
  const { bots } = props
  if (bots.length === 0) {
    return (
      <div className="m-auto" data-testid="bots-empty">
        <EmptyScene title={b('empty.title')} lead={b('empty.lead')}
          steps={[{ title: b('empty.step_add'), text: b('empty.step_add_text') }, { title: b('empty.step_test'), text: b('empty.step_test_text') }, { title: b('empty.step_send'), text: b('empty.step_send_text') }]}>
          <button type="button" className={PRIMARY_BUTTON} onClick={props.onAdd} data-testid="bots-add-first"><Plus aria-hidden="true" />{b('list.add')}</button>
        </EmptyScene>
      </div>
    )
  }
  const words = query.trim().toLowerCase()
  const shown = bots.filter((bot) => (kind === 'all' || bot.kind === kind) && (words === '' || bot.name.toLowerCase().includes(words)))
  const bad = (bot: BotSummary): boolean => bot.lastTest !== null && !bot.lastTest.ok
  const todo = shown.filter(bad)
  const rest = shown.filter((bot) => !bad(bot))
  const card = (bot: BotSummary): ReactElement => <BotCard key={bot.id} bot={bot} rules={props.rules.filter((rule) => rule.rule.botId === bot.id)} onOpen={() => props.onOpen(bot.id)} />
  const count = (k: Kind): number => bots.filter((bot) => k === 'all' || bot.kind === k).length
  return (
    <div className="pg-bot-home" data-testid="bots-home">
      <header className="pg-bot-home-head">
        <div className="min-w-0 flex-1">
          <h1 className="pg-ly-display">{b('head.title')}</h1>
          <p>{b('home.lead')}</p>
        </div>
        <button type="button" className="pg-bot-pri" onClick={props.onAdd} data-testid="bots-add"><Plus aria-hidden="true" />{b('list.add')}</button>
      </header>
      <div className="pg-bot-tools">
        <label className="pg-bot-search"><Search aria-hidden="true" /><input type="search" aria-label={b('home.search')} value={query} onChange={(event) => setQuery(event.target.value)} autoComplete="off" spellCheck={false} /></label>
        <Segmented<Kind> label={b('home.kind')} value={kind} onChange={setKind} testId="bots-kind" options={[
          { value: 'all', label: b('home.kind_all', { n: count('all') }) },
          { value: 'webhook', label: b('home.kind_webhook', { n: count('webhook') }) },
          { value: 'app', label: b('home.kind_app', { n: count('app') }) },
        ]} />
      </div>
      {todo.length > 0 && (
        <section data-testid="bots-todo">
          <h2 className="pg-bot-sec">{b('home.todo')}<span>{todo.length}</span></h2>
          <div className="pg-bot-grid">{todo.map(card)}</div>
        </section>
      )}
      {(rest.length > 0 || todo.length === 0) && (
        <section data-testid="bots-rest">
          <h2 className="pg-bot-sec">{b('home.all')}<span>{rest.length}</span></h2>
          {rest.length > 0 ? <div className="pg-bot-grid">{rest.map(card)}</div> : <p className="pg-bot-none">{b('home.none_match')}</p>}
        </section>
      )}
    </div>
  )
}
