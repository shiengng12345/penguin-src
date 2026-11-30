// The small format bar over a text being typed (on the canvas and in 属性): only what Lark's card markdown draws —
// 粗体, 代码, 链接, red / green / grey words, @所有人, and the card's {{variables}}. It wraps the words picked in the box
// (or puts the mark at the caret).
import type { ReactElement, RefObject } from 'react'
import { AtSign, Bold, Code, Link2 } from 'lucide-react'

import { b } from '../bots.strings'
import { TEXT_COLORS } from './cardApi'

// Lark markup, not words.
const AT_ALL = '<at id=all></at>' // i18n-ignore: Lark markup
const fontOpen = (color: string): string => `<font color='${color}'>` // i18n-ignore: Lark markup
const COLOR = { green: 'card.c.green', red: 'card.c.red', grey: 'card.c.grey' } as const

export function FormatBar(props: { box: RefObject<HTMLTextAreaElement | HTMLInputElement | null>; text: string; onChange(text: string): void; variables: readonly string[]; testId?: string }): ReactElement {
  const put = (before: string, after = ''): void => {
    const el = props.box.current
    const from = el?.selectionStart ?? props.text.length
    const to = el?.selectionEnd ?? from
    props.onChange(`${props.text.slice(0, from)}${before}${props.text.slice(from, to)}${after}${props.text.slice(to)}`)
    // The caret goes after what was put in, once React has drawn the new words.
    requestAnimationFrame(() => { const at = to + before.length + after.length; el?.focus(); el?.setSelectionRange?.(at, at) })
  }
  const tool = (label: string, body: ReactElement | string, run: () => void, testId: string, data?: string): ReactElement => (
    <button key={testId} type="button" aria-label={label} title={label} data-font={data} onMouseDown={(event) => event.preventDefault()} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); run() }} data-testid={testId}>{body}</button>
  )
  return (
    <div className="pg-cb-fmt" role="toolbar" aria-label={b('card.format')} data-testid={props.testId} onKeyDown={(event) => event.stopPropagation()}>
      {tool(b('card.fmt_bold'), <Bold aria-hidden="true" />, () => put('**', '**'), 'card-fmt-bold')}
      {tool(b('card.fmt_code'), <Code aria-hidden="true" />, () => put('`', '`'), 'card-fmt-code')}
      {tool(b('card.fmt_link'), <Link2 aria-hidden="true" />, () => put('[', '](https://)'), 'card-fmt-link')}
      <i className="sep" />
      {TEXT_COLORS.map((color) => tool(b('card.fmt_color', { color: b(COLOR[color]) }), b(COLOR[color]), () => put(fontOpen(color), '</font>'), `card-fmt-${color}`, color))}
      <i className="sep" />
      {tool(b('card.at_all_insert'), <AtSign aria-hidden="true" />, () => put(AT_ALL), 'card-fmt-at-all')}
      {props.variables.map((name) => tool(b('card.var_insert', { name }), <span className="pg-cb-var">{name}</span>, () => put(`{{${name}}}`), `card-fmt-var-${name}`))}
    </div>
  )
}
