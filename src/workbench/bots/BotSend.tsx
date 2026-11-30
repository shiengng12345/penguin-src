// The workbench on the right of a bot page: 卡片 (the card builder: blocks, Lark-like canvas, 属性, Rust's checks) or
// 文字 (a text, as before), a template or 示例 to start from, where to (an app bot's chat or a person; a group bot only
// its own group), and 「预览并发送…」, which opens 确认发送: nothing is sent until the owner confirms there. A card's
// 确认发送 is bound to the exact card Rust compiled: if anything changes after, it asks again. A send is never retried
// by itself: a result Penguin cannot know is said as such.
import { useEffect, useReducer, useRef, useState, type ReactElement } from 'react'
import { ChevronRight, LayoutTemplate, PenLine, Save, Send, Sparkles } from 'lucide-react'

import { ConfirmDialog, FormField, INPUT, notify, PRIMARY_BUTTON, Segmented, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { errorText } from '../vault/opsApi'
import { botTemplateSave, messageWords, type BotDetail, type CardColor, type Message, type Target, type Template } from './botsApi'
import { b } from './bots.strings'
import { BotConfirm, type CardBinding } from './BotConfirm'
import { templateMessage } from './BotPanels'
import { botCardConvert, botCardPreview, botCardStarters, type AnyMessage, type BlocksBody, type CardDoc, type HeaderColor } from './card/cardApi'
import { CardBuilder } from './card/CardBuilder'
import { VarInputs } from './card/CardInspector'
import { blocking, CardJsonDialog, previewKey, useCardPreview } from './card/CardPreview'
import { docWords, reduce, startHistory } from './card/cardModel'
import { LarkDocCard } from './card/larkView'
import { HEADER_COLOR } from './parts'
import type { Chats } from './useChats'
import './card/card.css'

export { HEADER_COLOR }
const FIELD = cn(INPUT, 'rounded-control bg-card')

/** A link's send studio: a template and the values of its {{variables}}. Only fills the composer; the owner sends. */
export interface Compose { template?: string; params: Record<string, string> }

/** `{{name}}` replaced by its value; a variable without one stays as written. */
export const fillVars = (text: string, params: Record<string, string>): string =>
  text.replace(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g, (whole, name: string) => (Object.prototype.hasOwnProperty.call(params, name) ? params[name]! : whole))

// The rail's draft card has the five old colours: each of Lark's header colours as the nearest one.
const GHOST_COLOR: Record<HeaderColor, CardColor> = { blue: 'blue', wathet: 'blue', turquoise: 'green', green: 'green', yellow: 'orange', orange: 'orange', red: 'red', carmine: 'red', violet: 'blue', purple: 'blue', indigo: 'blue', grey: 'grey', default: 'grey' }

// The rail's draft card is plain text: Lark's marks are dropped, @所有人 kept as words.
const plainWords = (text: string): string => text
  .replace(/<at id=['"]?all['"]?><\/at>/g, b('card.at_all'))
  .replace(/<\/?font[^>]*>/g, '').replace(/\*\*|~~|`/g, '').replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')

/** A message as the rail draws it while it is written or sent: a builder card as its title, colour and words. */
export function ghostOf(message: AnyMessage): Message {
  if (message.kind !== 'blocks') return message
  const { doc, values } = message
  return { kind: 'card', title: fillVars(doc.header.title, values), color: GHOST_COLOR[doc.header.color], body: plainWords(fillVars(docWords(doc), values)), buttons: [] }
}

/** The message as Lark draws it: a card's coloured header, its body and buttons, or a text bubble (命令's sample cards,
 *  告警推送's preview); a builder card as its blocks. */
export function LarkPreview(props: { message: AnyMessage; botName: string }): ReactElement {
  const { message } = props
  if (message.kind === 'blocks') return <div className="max-w-[440px]" data-testid="bot-preview"><LarkDocCard doc={message.doc} /></div>
  if (message.kind === 'text') {
    return (
      <div className="max-w-[420px] whitespace-pre-wrap break-words rounded-card border border-[var(--pg-ly-line-soft)] bg-card px-3.5 py-2.5 text-sm shadow-[var(--pg-ly-shadow)]" data-testid="bot-preview">
        {message.text || <span className="text-muted-foreground">{b('send.preview_empty')}</span>}
      </div>
    )
  }
  return (
    <div className="max-w-[420px] overflow-hidden rounded-card border border-[var(--pg-ly-line-soft)] bg-card shadow-[var(--pg-ly-shadow)]" data-testid="bot-preview">
      <div className="px-3.5 py-2.5 text-[15px] font-semibold text-white" style={{ background: HEADER_COLOR[message.color] }} data-color={message.color}>
        {message.title || b('send.preview_no_title')}
      </div>
      {message.body && <div className="whitespace-pre-wrap break-words px-3.5 pt-3 text-sm leading-[1.55]">{message.body}</div>}
      <div className="px-3.5 pt-2 text-xs text-muted-foreground">{b('send.preview_from', { name: props.botName })}</div>
      {message.buttons.length > 0 && (
        <div className="flex flex-wrap gap-2 px-3.5 pt-3">
          {message.buttons.map((button, index) => (
            <span key={index} className={cn('rounded-tip border px-3 py-1 text-[13px]', index === 0 ? 'border-[#3370FF] text-[#3370FF]' : 'border-[var(--pg-ly-line)]')}>{button.text || '…'}</span>
          ))}
        </div>
      )}
      <div className="h-3.5" />
    </div>
  )
}

/** What the page needs to draw the draft. */
export interface Draft { message: Message; target: Target | null }

/** A message put back to edit (重试, or a template used from 模板). `seq` applies it anew; `confirm` opens 确认发送 at
 *  once (a retry of exactly what was sent: the owner still confirms it). */
export interface Refill { seq: number; message: AnyMessage; target?: Target | null; confirm?: boolean; template?: string }

interface Confirming { message: AnyMessage; target: Target | null; card?: { json: Record<string, unknown>; hash: string; key: string; secret: boolean } }

export function BotSend(props: {
  bot: BotDetail
  chats: Chats
  /** null until read. */
  templates: readonly Template[] | null
  onTemplatesChanged(): void
  compose?: Compose
  refill?: Refill | null
  busy: boolean
  onDraft(draft: Draft | null): void
  /** Sends; true when it went to Lark (the box empties), false when nothing was sent (the words stay to fix). */
  send(message: AnyMessage, target: Target | null): Promise<boolean>
}): ReactElement {
  const { bot, chats } = props
  const templates = props.templates ?? []
  const app = bot.config.kind === 'app'
  const keyword = bot.config.kind === 'webhook' ? bot.config.keyword : null
  const [dest, setDest] = useState('')
  const [openId, setOpenId] = useState('')
  const [kind, setKind] = useState<'text' | 'card'>('card')
  const [used, setUsed] = useState('')
  const [text, setText] = useState('')
  const [hist, dispatch] = useReducer(reduce, undefined, () => startHistory())
  // `values`: what is sent (from a link, 再用这张 or a retry, else typed); `tests`: a template's example values, only
  // for 填的值 on the canvas and saved back as its examples. An example never becomes a sent value.
  const [values, setValues] = useState<Record<string, string>>({})
  const [tests, setTests] = useState<Record<string, string>>({})
  // A 确认发送 under way: a second press does nothing.
  const going = useRef(false)
  const [pending, setPending] = useState(false)
  const [starters, setStarters] = useState<Template[]>([])
  // The template the canvas came from: 保存 overwrites one of the owner's; an example (示例) can only be saved as new.
  const [source, setSource] = useState<{ id: string; name: string; mine: boolean } | null>(null)
  const [naming, setNaming] = useState<{ name: string; rename: boolean } | null>(null)
  const [json, setJson] = useState(false)
  const [varsShown, setVarsShown] = useState(false)
  // 确认发送 holds the message and target it opened with (and a card's compiled JSON): what it shows is what it sends.
  const [confirming, setConfirming] = useState<Confirming | null>(null)
  // A retried card waits for Rust's compile before 确认发送 opens.
  const wantConfirm = useRef(false)
  const doc = hist.doc
  const state = useCardPreview(kind === 'card' ? doc : null, values, bot.id)
  const key = previewKey(doc, values, bot.id)
  const fresh = state.key === key && state.preview !== null
  const preview = fresh ? state.preview : null

  useEffect(() => { botCardStarters().then((list) => setStarters(list ?? []), () => setStarters([])) }, [])

  const loadDoc = (next: CardDoc, vals: Record<string, string>, examples: Record<string, string> = {}): void => { dispatch({ type: 'load', doc: next }); setValues(vals); setTests(examples); setKind('card') }
  // An old card (or one put back from history) opens as blocks; parts blocks cannot hold are said.
  const convert = (message: AnyMessage, vals: Record<string, string>): void => {
    botCardConvert(message).then((out) => {
      if (!out) return
      loadDoc(out.doc, vals)
      if (out.dropped > 0) notify('info', b('card.dropped', { n: out.dropped }))
    }, (error: unknown) => notify('error', errorText(error)))
  }
  const apply = (template: Template, params: Record<string, string> = {}): void => {
    setUsed(template.id)
    setSource({ id: template.id, name: template.name, mine: !template.id.startsWith('starter_') })
    if (template.kind === 'text') { setKind('text'); setText(fillVars(String(template.body.text ?? ''), params)); return }
    if (template.kind === 'blocks') { const body = template.body as unknown as BlocksBody; loadDoc(body.doc, params, body.examples ?? {}); return }
    convert(templateMessage(template), params)
  }
  // A link's template, once the templates are read (a new link opens the composer anew).
  const composed = useRef(false)
  useEffect(() => {
    const compose = props.compose
    if (composed.current || props.templates === null || compose?.template === undefined) return
    composed.current = true
    const template = props.templates.find((one) => one.id === compose.template)
    if (template) apply(template, compose.params)
    else notify('error', b('open.no_template', { id: compose.template }))
  }, [props.templates]) // eslint-disable-line react-hooks/exhaustive-deps
  // An app bot sends to its first chat until another is picked.
  useEffect(() => { if (app && dest === '' && chats.items[0]) setDest(`chat:${chats.items[0].chatId}`) }, [app, dest, chats.items])
  useEffect(() => {
    const refill = props.refill
    if (!refill) return
    const message = refill.message
    setUsed(refill.template ?? '')
    const from = templates.find((one) => one.id === (refill.template ?? (message.kind === 'blocks' ? message.templateId : undefined)))
    setSource(from ? { id: from.id, name: from.name, mine: true } : null)
    const examples = from?.kind === 'blocks' ? (from.body as unknown as BlocksBody).examples ?? {} : {}
    if (message.kind === 'text') { setKind('text'); setText(message.text) } else if (message.kind === 'blocks') loadDoc(message.doc, message.values, examples); else convert(message, {})
    if (refill.target?.kind === 'chat') setDest(`chat:${refill.target.id}`)
    if (refill.target?.kind === 'user') { setDest('user'); setOpenId(refill.target.id) }
    // A retry of a text asks at once; a card asks once Rust has compiled it again (below).
    if (refill.confirm && message.kind === 'text') setConfirming({ message, target: refill.target ?? null })
    if (refill.confirm && message.kind === 'blocks') wantConfirm.current = true
  }, [props.refill]) // eslint-disable-line react-hooks/exhaustive-deps

  const target: Target | null = !app ? null : dest.startsWith('chat:') ? { kind: 'chat', id: dest.slice(5) } : dest === 'user' && openId.trim() ? { kind: 'user', id: openId.trim() } : null
  const textMessage: Message = { kind: 'text', text }
  const keywordMissing = kind === 'text' && keyword !== null && text.trim() !== '' && !messageWords(textMessage).includes(keyword)
  const cardOk = preview !== null && !blocking(preview)
  const filled = kind === 'text' ? text.trim() !== '' : cardOk
  const ready = filled && (!app || target !== null) && !keywordMissing && !props.busy
  const shown = kind === 'text' ? text.trim() !== '' : doc.header.title.trim() !== '' || doc.blocks.length > 0
  const templateId = source?.mine ? source.id : undefined
  const blocksMessage: AnyMessage = { kind: 'blocks', doc, values, ...(templateId ? { templateId } : {}) }

  const draftKey = JSON.stringify([kind === 'text' ? textMessage : blocksMessage, target, shown])
  useEffect(() => { props.onDraft(shown ? { message: ghostOf(kind === 'text' ? textMessage : blocksMessage), target } : null) }, [draftKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const bind = (): Confirming | null => (preview ? { message: blocksMessage, target, card: { json: preview.card, hash: JSON.stringify(preview.card), key, secret: preview.warnings.some((w) => w.code === 'secret_like') } } : null)
  // Every send asks first: 预览并发送 opens 确认发送; only its 确认发送 sends.
  const ask = (): void => { if (ready) setConfirming(kind === 'text' ? { message: textMessage, target } : bind()) }
  useEffect(() => { if (wantConfirm.current && preview) { wantConfirm.current = false; if (cardOk) setConfirming(bind()) } }) // eslint-disable-line react-hooks/exhaustive-deps
  // Bound to the card: anything changed since (the card, a value, where to) asks again.
  const changed = confirming?.card !== undefined && (confirming.card.key !== key || JSON.stringify(confirming.target) !== JSON.stringify(target))
  const go = async (): Promise<void> => {
    const now = confirming
    if (!now || props.busy || going.current) return
    going.current = true
    setPending(true)
    try { await goNow(now) } finally { going.current = false; setPending(false) }
  }
  const goNow = async (now: Confirming): Promise<void> => {
    if (now.card) {
      if (changed) { notify('error', b('card.changed')); return }
      const message = now.message as Extract<AnyMessage, { kind: 'blocks' }>
      // Rust compiles it once more: only the very card the owner saw may go.
      const again = await botCardPreview(message.doc, message.values, bot.id).catch(() => null)
      if (!again || JSON.stringify(again.card) !== now.card.hash || blocking(again)) { notify('error', b('card.changed')); setConfirming(null); return }
    }
    setConfirming(null)
    if (await props.send(now.message, now.target)) {
      setUsed('')
      if (now.message.kind === 'text') setText('')
    }
  }
  // `over`: 保存 onto the template the canvas came from (same id); otherwise 另存为, a new one. 改名 keeps its body.
  const saveTemplate = async (name: string, over: boolean): Promise<void> => {
    const id = over && source?.mine ? source.id : undefined
    try {
      let saved: Template
      if (naming?.rename) {
        const now = templates.find((one) => one.id === source?.id)
        if (!now) return
        saved = await botTemplateSave({ id: now.id, name, kind: now.kind, body: now.body })
      } else if (kind === 'text') saved = await botTemplateSave({ ...(id ? { id } : {}), name, kind: 'text', body: { text } })
      else saved = await botTemplateSave({ ...(id ? { id } : {}), name, kind: 'blocks', body: { doc, examples: tests } satisfies BlocksBody as unknown as Record<string, unknown> })
      if (saved?.id) { setSource({ id: saved.id, name: saved.name, mine: true }); setUsed(saved.id) }
      notify('success', b('tpl.saved'))
      setNaming(null)
      props.onTemplatesChanged()
    } catch (error) { notify('error', errorText(error)) }
  }

  const variables = state.preview?.variables ?? []
  const unfilled = variables.filter((name) => (values[name] ?? '').trim() === '').length
  // The send's values fold away once every one is filled (they open by themselves while one is empty).
  const varsOpen = varsShown || unfilled > 0
  const setValue = (name: string, value: string): void => setValues((now) => ({ ...now, [name]: value }))
  const binding: CardBinding | undefined = confirming?.card ? { card: confirming.card.json, secret: confirming.card.secret, changed, onRebind: () => { const next = bind(); if (next && cardOk) setConfirming(next) } } : undefined
  return (
    <form className="pg-cb-right" data-testid="bot-send" autoComplete="off" onSubmit={(event) => { event.preventDefault(); ask() }}>
      <div className="pg-cb-top">
        <Segmented<'text' | 'card'> label={b('send.what')} value={kind} onChange={(value) => { setKind(value); setUsed('') }} testId="bot-send-kind"
          options={[{ value: 'card', label: b('send.card') }, { value: 'text', label: b('send.text') }]} />
        {kind === 'card' && starters.length > 0 && (
          <div className="pg-cb-starters" role="group" aria-label={b('card.starters')}>
            {starters.map((one) => <button key={one.id} type="button" data-on={used === one.id ? '' : undefined} onClick={() => apply(one)} data-testid={`card-starter-${one.id}`}><Sparkles aria-hidden="true" />{one.name}</button>)}
          </div>
        )}
        {templates.length > 0 && (
          <label className="pg-bot-pick"><LayoutTemplate aria-hidden="true" />
            <select aria-label={b('tpl.use_label')} value={templates.some((t) => t.id === used) ? used : ''} data-testid="bot-templates"
              onChange={(event) => { const one = templates.find((t) => t.id === event.target.value); if (one) apply(one) }}>
              <option value="" disabled>{b('tpl.use_label')}</option>
              {templates.map((template) => <option key={template.id} value={template.id}>{template.name}</option>)}
            </select>
          </label>
        )}
        <span className="sp" />
        {source?.mine && <button type="button" className="pg-bot-ghost" onClick={() => setNaming({ name: source.name, rename: true })} data-testid="bot-template-rename"><PenLine aria-hidden="true" />{b('card.rename')}</button>}
        <button type="button" className="pg-bot-ghost" disabled={kind === 'text' ? text.trim() === '' : !cardOk && doc.header.title.trim() === ''} onClick={() => setNaming({ name: source?.name ?? '', rename: false })} data-testid="bot-template-save"><Save aria-hidden="true" />{b('tpl.save')}</button>
      </div>
      {kind === 'card' ? (
        <CardBuilder hist={hist} dispatch={dispatch} state={state} fresh={fresh} botName={bot.name} app={app} variables={variables} values={tests} shown={{ ...tests, ...Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim() !== '')) }} onValue={(name, value) => setTests((now) => ({ ...now, [name]: value }))} onJson={() => setJson(true)} jsonReady={state.preview !== null} />
      ) : (
        <div className="pg-cb-textmode">
          <textarea rows={5} className="pg-bot-input pg-bot-body" aria-label={b('send.text_body')} value={text} onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); ask() } }}
            data-testid="bot-send-text" />
          {keywordMissing && <p role="alert" className="pg-bot-note" data-tone="warn">{b('send.keyword_missing', { keyword: keyword! })}</p>}
        </div>
      )}
      {kind === 'card' && variables.length > 0 && (
        <div className="pg-cb-sendvars">
          <button type="button" className="pg-cb-vartoggle" aria-expanded={varsOpen} onClick={() => setVarsShown(!varsOpen)} data-testid="card-vars-toggle">
            <ChevronRight aria-hidden="true" />{b('card.send_vars')}<span className={unfilled > 0 ? 'bad' : 'ok'}>{b('card.vars_count', { filled: variables.length - unfilled, n: variables.length })}</span>
          </button>
          {varsOpen && <VarInputs variables={variables} values={values} onChange={setValue} testId="card-vars-send" />}
        </div>
      )}
      {props.compose && <p className="pg-bot-note text-muted-foreground pg-cb-pad" data-testid="bot-send-prefilled">{b('open.prefilled')}</p>}
      <div className="pg-cb-foot">
        <span className="pg-bot-label">{b('send.to')}</span>
        {app ? (
          <>
            <select className="pg-bot-select" aria-label={b('send.to')} value={dest} onChange={(event) => setDest(event.target.value)} data-testid="bot-send-dest">
              <option value="" disabled>{b('send.to_pick')}</option>
              {chats.items.map((chat) => <option key={chat.chatId} value={`chat:${chat.chatId}`}>{chat.name}</option>)}
              <option value="user">{b('send.to_user')}</option>
            </select>
            {dest === 'user' && <input type="text" className="pg-bot-select" aria-label={b('send.open_id')} title={b('send.open_id_help')} value={openId} onChange={(event) => setOpenId(event.target.value)} data-testid="bot-send-open-id" spellCheck={false} autoComplete="off" />}
          </>
        ) : <span className="pg-bot-select" data-static="" data-testid="bot-send-own-group" title={b('send.own_group')}>{b('home.own_group')}</span>}
        {kind === 'card' && preview && !cardOk && <span className="pg-cb-blocked" data-testid="card-blocked">{b('card.blocked', { n: preview.warnings.filter((w) => w.code !== 'secret_like').length })}</span>}
        <span className="sp" />
        <span className="hint">{b('send.confirm_hint')}</span>
        <button type="submit" className="pg-bot-pri" disabled={!ready} data-testid="bot-send-go"><Send aria-hidden="true" />{props.busy ? b('send.sending') : b('send.preview_go')}</button>
      </div>
      {confirming && <BotConfirm key={confirming.card?.hash ?? 'text'} bot={bot} chats={chats} target={confirming.target} message={confirming.message} busy={props.busy || pending} card={binding} onBack={() => setConfirming(null)} onGo={() => void go()} />}
      {json && state.preview && <CardJsonDialog card={state.preview.card} onClose={() => setJson(false)} />}
      {naming !== null && (
        <ConfirmDialog title={naming.rename ? b('card.rename') : b('tpl.save')} onClose={() => setNaming(null)} footer={<>
          <button type="button" className={TEXT_BUTTON} onClick={() => setNaming(null)}>{b('drawer.cancel')}</button>
          {!naming.rename && source?.mine && <button type="button" className={TEXT_BUTTON} disabled={naming.name.trim() === ''} onClick={() => void saveTemplate(naming.name.trim(), true)} data-testid="bot-template-overwrite">{b('card.save_over', { name: source.name })}</button>}
          <button type="button" className={PRIMARY_BUTTON} disabled={naming.name.trim() === ''} onClick={() => void saveTemplate(naming.name.trim(), false)} data-testid="bot-template-save-go">{naming.rename ? b('card.rename_go') : source ? b('card.save_as') : b('tpl.save_go')}</button>
        </>}>
          <FormField label={b('tpl.name')}>
            <input type="text" className={FIELD} value={naming.name} onChange={(event) => setNaming({ ...naming, name: event.target.value })} data-testid="bot-template-name" />
          </FormField>
          {!naming.rename && <p className="pg-bot-small">{b('card.save_lead')}</p>}
        </ConfirmDialog>
      )}
    </form>
  )
}
