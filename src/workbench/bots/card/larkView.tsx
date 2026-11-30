// A card drawn the way Lark draws it ("接近飞书效果"): the header in Lark's colours, its subtitle and tags, Lark's
// markdown basics, fields two to a row, columns by weight, buttons and notes. Every word is put in as text (React
// escapes it); nothing a person wrote becomes HTML. Two entries: the blocks being edited (the canvas draws them one by
// one) and Rust's compiled card JSON 1.0 (what 确认发送 and 模板 show, exactly what is sent).
import { Fragment, type CSSProperties, type ReactElement, type ReactNode } from 'react'

import { b } from '../bots.strings'
import type { Block, CardDoc, Header, LinkButton } from './cardApi'

const INLINE = /(\*\*([^*]+?)\*\*)|(~~([^~]+?)~~)|(\*([^*\n]+?)\*)|(\[([^\]\n]+)\]\(([^)\s]+)\))|(<font color=['"]?(\w+)['"]?>([\s\S]*?)<\/font>)|(<at id=['"]?all['"]?><\/at>)|(\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\})|(`([^`\n]+)`)/

/** One line's inline marks, as React nodes; a `{{variable}}` is marked as one. */
function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = []
  let rest = text
  let n = 0
  while (rest !== '') {
    const m = INLINE.exec(rest)
    if (!m) { out.push(rest); break }
    if (m.index > 0) out.push(rest.slice(0, m.index))
    const k = `${key}.${n++}`
    if (m[1]) out.push(<b key={k}>{inline(m[2]!, k)}</b>)
    else if (m[3]) out.push(<s key={k}>{inline(m[4]!, k)}</s>)
    else if (m[5]) out.push(<i key={k}>{inline(m[6]!, k)}</i>)
    else if (m[7]) out.push(<span key={k} className="lk-a" title={m[9]}>{inline(m[8]!, k)}</span>)
    else if (m[10]) out.push(<span key={k} data-font={m[11]}>{inline(m[12]!, k)}</span>)
    else if (m[13]) out.push(<span key={k} className="lk-at">{b('card.at_all')}</span>)
    else if (m[14]) out.push(<span key={k} className="pg-cb-var">{m[15]}</span>)
    else out.push(<code key={k} className="lk-code">{m[17]}</code>)
    rest = rest.slice(m.index + m[0].length)
  }
  return out
}

/** Lark markdown: lines, `- ` / `1. ` lists, and the inline marks. */
export function Md(props: { text: string; align?: string; className?: string }): ReactElement {
  const lines = props.text.split('\n')
  return (
    <div className={props.className ?? 'lk-md'} style={props.align && props.align !== 'left' ? { textAlign: props.align as CSSProperties['textAlign'] } : undefined}>
      {lines.map((line, index) => {
        const bullet = /^\s*[-*] (.*)$/.exec(line)
        const number = /^\s*(\d+)\. (.*)$/.exec(line)
        if (bullet) return <div key={index} className="lk-li"><span aria-hidden="true">•</span><span>{inline(bullet[1]!, `${index}`)}</span></div>
        if (number) return <div key={index} className="lk-li"><span>{number[1]}.</span><span>{inline(number[2]!, `${index}`)}</span></div>
        return <div key={index} className="lk-line">{line === '' ? ' ' : inline(line, `${index}`)}</div>
      })}
    </div>
  )
}

export function LarkHeader(props: { header: Header }): ReactElement {
  const { header } = props
  return (
    <div className="lk-head" data-color={header.color}>
      <div className="lk-title">
        <span>{header.title ? inline(header.title, 't') : <span className="lk-empty">{b('card.header_untitled')}</span>}</span>
        {header.tags.map((tag, index) => <span key={index} className="lk-tag" data-color={tag.color}>{inline(tag.text, `g${index}`)}</span>)}
      </div>
      {header.subtitle && <div className="lk-sub">{inline(header.subtitle, 's')}</div>}
    </div>
  )
}

export function LarkFields(props: { fields: Array<{ content: string; short: boolean }> }): ReactElement {
  return (
    <div className="lk-fields">
      {props.fields.map((field, index) => <div key={index} data-short={field.short ? '' : undefined}><Md text={field.content} /></div>)}
    </div>
  )
}

export function LarkButtons(props: { buttons: readonly LinkButton[] }): ReactElement {
  return (
    <div className="lk-btns">
      {props.buttons.map((button, index) => <span key={index} className="lk-btn" data-style={button.style} title={button.url}>{button.text ? inline(button.text, `${index}`) : ' '}</span>)}
    </div>
  )
}

export const LarkNote = (props: { text: string }): ReactElement => <Md text={props.text} className="lk-note" />

/** The chat around a card: the bot's avatar, name and 机器人 tag. `device` and `dark` follow the view toggles. */
export function LarkChat(props: { botName: string; device: 'desktop' | 'mobile'; dark: boolean; wide: boolean; children: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="lk-chat" data-device={props.device} data-dark={props.dark ? '' : undefined} data-testid={props.testId}>
      <div className="lk-from">
        <span className="lk-ava" aria-hidden="true">{props.botName.slice(0, 1)}</span>
        <span className="lk-name">{props.botName}</span>
        <span className="lk-bot">{b('card.bot_tag')}</span>
      </div>
      <div className="lk-card" data-wide={props.wide ? '' : undefined}>{props.children}</div>
    </div>
  )
}

type Json = Record<string, unknown>
const arr = (value: unknown): Json[] => (Array.isArray(value) ? (value as Json[]) : [])
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const content = (value: unknown): string => str((value as Json | undefined)?.content)

function JsonElement(props: { el: Json }): ReactElement | null {
  const el = props.el
  switch (el.tag) {
    case 'markdown': return <Md text={str(el.content)} align={str(el.text_align) || undefined} />
    case 'div': {
      const fields = arr(el.fields)
      if (fields.length) return <LarkFields fields={fields.map((f) => ({ content: content(f.text), short: f.is_short === true }))} />
      return <Md text={content(el.text)} />
    }
    case 'hr': return <hr className="lk-hr" />
    case 'note': return <LarkNote text={arr(el.elements).map((one) => str(one.content)).join(' ')} />
    case 'action': return <LarkButtons buttons={arr(el.actions).map((a) => ({ text: content(a.text), url: str(a.url), style: (str(a.type) || 'default') as LinkButton['style'] }))} />
    case 'column_set': {
      const columns = arr(el.columns)
      return (
        <div className="lk-cols" style={{ gridTemplateColumns: columns.map((c) => `${Number(c.weight) || 1}fr`).join(' ') }}>
          {columns.map((column, index) => <div key={index} className="lk-col">{arr(column.elements).map((one, at) => <JsonElement key={at} el={one} />)}</div>)}
        </div>
      )
    }
    default: return null
  }
}

/** Rust's compiled card JSON 1.0, drawn. */
export function LarkJsonCard(props: { card: Record<string, unknown> }): ReactElement {
  const head = (props.card.header ?? {}) as Json
  const header: Header = {
    title: content(head.title),
    subtitle: content(head.subtitle),
    color: (str(head.template) || 'blue') as Header['color'],
    tags: arr(head.text_tag_list).map((tag) => ({ text: content(tag.text), color: (str(tag.color) || 'neutral') as Header['tags'][number]['color'] })),
  }
  return (
    <>
      <LarkHeader header={header} />
      <div className="lk-body">{arr(props.card.elements).map((el, index) => <Fragment key={index}><JsonElement el={el} /></Fragment>)}</div>
    </>
  )
}

/** A block doc drawn as it stands (a template's look in 模板; its {{variables}} as written). */
export function LarkDocCard(props: { doc: CardDoc }): ReactElement {
  const one = (block: Block): ReactNode => {
    switch (block.type) {
      case 'markdown': return <Md key={block.id} text={block.text} align={block.align} />
      case 'note': return <LarkNote key={block.id} text={block.text} />
      case 'divider': return <hr key={block.id} className="lk-hr" />
      case 'fields': return <LarkFields key={block.id} fields={block.fields.map((f) => ({ content: `**${f.key}**\n${f.value}`, short: block.short }))} />
      case 'buttons': return <LarkButtons key={block.id} buttons={block.buttons} />
      case 'columns': return (
        <div key={block.id} className="lk-cols" style={{ gridTemplateColumns: block.columns.map((c) => `${c.weight}fr`).join(' ') }}>
          {block.columns.map((column, index) => <div key={index} className="lk-col">{column.blocks.map(one)}</div>)}
        </div>
      )
    }
  }
  return (
    <div className="lk-card" data-wide={props.doc.wide ? '' : undefined}>
      <LarkHeader header={props.doc.header} />
      <div className="lk-body">{props.doc.atAll && <div className="lk-md"><span className="lk-at">{b('card.at_all')}</span></div>}{props.doc.blocks.map(one)}</div>
    </div>
  )
}
