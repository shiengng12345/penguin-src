// 确认发送 (owner, 2026-11-29: every send asks first, text too): which bot, where to (a chat and how many people are in
// it, when Lark says), a group bot's keyword, and the message as the group will see it. Only 确认发送 sends. A builder
// card shows the very card Rust compiled; if the card changes while this is open it says so and asks again, and a
// card that looks like it holds a secret needs one more tick.
import { useEffect, useState, type ReactElement } from 'react'
import { AlertTriangle, Check, RefreshCw, Send } from 'lucide-react'

import { botChatMembers, messageWords, type BotDetail, type Target } from './botsApi'
import { b } from './bots.strings'
import { LarkPreview } from './BotSend'
import type { AnyMessage } from './card/cardApi'
import { CardPreview } from './card/CardPreview'
import { BotPopup, kindLine } from './parts'
import type { Chats } from './useChats'

/** A builder card's 确认发送: the compiled card it is bound to, and what still stands in its way. */
export interface CardBinding { card: Record<string, unknown>; secret: boolean; changed: boolean; onRebind(): void }

/** `busy`: another send is on its way; 确认发送 waits for it. */
export function BotConfirm(props: { bot: BotDetail; chats: Chats; target: Target | null; message: AnyMessage; busy: boolean; card?: CardBinding; onBack(): void; onGo(): void }): ReactElement {
  const { bot, target, card } = props
  const chatId = target?.kind === 'chat' ? target.id : null
  const [ticked, setTicked] = useState(false)
  // How many people the chat has: the first page of its members (more pages: at least that many). Unknown: left out.
  const [members, setMembers] = useState<{ n: number; more: boolean } | null>(null)
  useEffect(() => {
    if (chatId === null) return
    let live = true
    botChatMembers(bot.id, chatId).then((page) => { if (live) setMembers({ n: page.items.length, more: page.hasMore }) }, () => undefined)
    return () => { live = false }
  }, [bot.id, chatId])
  const keyword = bot.config.kind === 'webhook' ? bot.config.keyword : null
  let to: string
  if (target === null) to = b('home.own_group')
  else if (target.kind === 'user') to = b('confirm.person', { id: target.id })
  else {
    const name = props.chats.items.find((chat) => chat.chatId === target.id)?.name ?? target.id
    to = members === null ? name : b(members.more ? 'confirm.members_more' : 'confirm.members', { name, n: members.n })
  }
  const blocked = props.busy || (card !== undefined && (card.changed || (card.secret && !ticked)))
  return (
    <BotPopup title={b('confirm.title')} onClose={props.onBack} testId="bot-confirm" wide={card !== undefined}>
      <dl className="pg-bot-confirm">
        <div><dt>{b('confirm.bot')}</dt><dd>{bot.name}<span className="muted"> · {kindLine(bot.config.kind, bot.config.kind === 'app' ? bot.config.platform : null)}</span></dd></div>
        <div><dt>{b('confirm.to')}</dt><dd data-testid="bot-confirm-to">{to}</dd></div>
        {keyword !== null && messageWords(props.message).includes(keyword) && (
          <div><dt>{b('confirm.keyword')}</dt><dd className="ok"><Check aria-hidden="true" />{b('confirm.keyword_ok', { keyword })}</dd></div>
        )}
      </dl>
      <p className="pg-bot-label">{b('confirm.looks')}</p>
      {card ? <CardPreview card={card.card} botName={bot.name} testId="bot-preview" /> : <LarkPreview message={props.message} botName={bot.name} />}
      {card?.changed && (
        <p role="alert" className="pg-cb-alert" data-testid="bot-confirm-changed">
          <AlertTriangle aria-hidden="true" /><span>{b('card.changed')}</span>
          <button type="button" className="pg-bot-b inline-flex items-center gap-1.5" onClick={card.onRebind} data-testid="bot-confirm-rebind"><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{b('card.rebind')}</button>
        </p>
      )}
      {card?.secret && (
        <label className="pg-cb-tick" data-testid="bot-confirm-secret">
          <input type="checkbox" checked={ticked} onChange={(event) => setTicked(event.target.checked)} />
          <span>{b('card.secret_tick')}</span>
        </label>
      )}
      <p className="pg-bot-small">{card ? b('card.bound_note') : b('confirm.note')}</p>
      <div className="pg-bot-pop-foot">
        <span className="sp" />
        <button type="button" className="pg-bot-b" onClick={props.onBack} data-testid="bot-confirm-back">{b('confirm.back')}</button>
        <button type="button" className="pg-bot-b inline-flex items-center gap-1.5" data-pri="" disabled={blocked} onClick={props.onGo} data-testid="bot-confirm-go"><Send className="h-3.5 w-3.5" aria-hidden="true" />{b('confirm.go')}</button>
      </div>
    </BotPopup>
  )
}
