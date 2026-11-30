// 属性面板: what the picked block can be told, in the words Lark understands; with nothing picked, the whole card's
// settings and the values of its {{variables}}. What Lark's card JSON 1.0 cannot do is shown greyed with 「飞书不支持」,
// so nothing promises a look Lark will not draw.
import { useRef, type Dispatch, type ReactElement, type ReactNode } from 'react'
import { Braces, Plus, Rows2, Trash2, X } from 'lucide-react'

import { INPUT, Segmented, Switch } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { b } from '../bots.strings'
import { HEADER_COLORS, MAX_FIELDS, MAX_LINK_BUTTONS, MAX_TAGS, TAG_COLORS, type Align, type Block, type ButtonStyle, type CardDoc, type TagColor } from './cardApi'
import { findBlock, HEADER_ID, MAX_COLUMNS, PAIRS, type Action, type History } from './cardModel'
import { FormatBar } from './FormatBar'
import { blockName } from './palette'

const FIELD = cn(INPUT, 'rounded-control bg-card')
const AREA = 'pg-cb-area rounded-control'
type ColorKey = `card.c.${(typeof HEADER_COLORS)[number] | TagColor}`
export const colorWord = (color: string): string => b(`card.c.${color}` as ColorKey) // i18n-ignore: a catalog key

function Row(props: { label: string; children: ReactNode; aside?: ReactNode }): ReactElement {
  return <div className="pg-cb-f"><span className="pg-cb-fl">{props.label}{props.aside}</span>{props.children}</div>
}

type Why = 'lark' | 'test' | 'later'
const WHY = { lark: 'card.unsupported', test: 'card.after_test', later: 'card.later' } as const
export const whyWord = (why: Why): string => b(WHY[why])

/** What the card cannot do here, greyed with its reason: Lark cannot (飞书不支持), JSON 2.0 only, opened once tried in
 *  a test group (测试群验证后开放), or not built yet (第二期). Never pretended. */
function NotHere(props: { items: Array<[string, Why]> }): ReactElement {
  return (
    <div className="pg-cb-off" data-testid="card-unsupported">
      {props.items.map(([name, why]) => <span key={name} role="note" title={whyWord(why)} aria-label={`${name} · ${whyWord(why)}`}>{name}<small>{whyWord(why)}</small></span>)}
    </div>
  )
}

/** One input per {{variable}}; an empty one is marked (the card cannot be sent until each has a value). */
export function VarInputs(props: { variables: readonly string[]; values: Record<string, string>; onChange(name: string, value: string): void; testId?: string }): ReactElement {
  if (props.variables.length === 0) return <p className="pg-cb-quiet">{b('card.vars_none')}</p>
  return (
    <div className="pg-cb-vars" data-testid={props.testId}>
      {props.variables.map((name) => (
        <label key={name} className="pg-cb-varrow">
          <span className="pg-cb-var">{name}</span>
          <input type="text" className={FIELD} aria-label={b('card.var_value', { name })} aria-invalid={(props.values[name] ?? '') === '' ? true : undefined} value={props.values[name] ?? ''}
            onChange={(event) => props.onChange(name, event.target.value)} spellCheck={false} autoComplete="off" data-testid={`card-var-${name}`} />
        </label>
      ))}
    </div>
  )
}

function TextBlock(props: { block: Extract<Block, { type: 'markdown' | 'note' }>; dispatch: Dispatch<Action>; variables: readonly string[] }): ReactElement {
  const { block, dispatch } = props
  const area = useRef<HTMLTextAreaElement>(null)
  const set = (text: string, tag = `${block.id}.text`): void => dispatch({ type: 'patch', id: block.id, patch: { text }, tag })
  return (
    <>
      <Row label={b('card.content')}>
        <FormatBar box={area} text={block.text} onChange={(text) => set(text, `${block.id}.fmt`)} variables={props.variables} testId="card-format" />
        <textarea ref={area} className={AREA} rows={6} aria-label={blockName(block.type)} value={block.text} spellCheck={false} onChange={(event) => set(event.target.value)} data-testid="card-text" />
      </Row>
      {block.type === 'markdown' && (
        <>
          <Row label={b('card.align')}>
            <Segmented<Align> label={b('card.align')} value={block.align} onChange={(align) => dispatch({ type: 'patch', id: block.id, patch: { align } })} testId="card-align"
              options={[{ value: 'left', label: b('card.align_left') }, { value: 'center', label: b('card.align_center') }, { value: 'right', label: b('card.align_right') }]} />
          </Row>
          <p className="pg-cb-quiet">{b('card.md_help')}</p>
          <NotHere items={[[b('card.more_colors'), 'test'], [b('card.font_size'), 'lark'], [b('card.font'), 'lark'], [b('card.background'), 'lark']]} />
        </>
      )}
    </>
  )
}

function BlockInspector(props: { block: Block; dispatch: Dispatch<Action>; variables: readonly string[] }): ReactElement {
  const { block, dispatch } = props
  const patch = (p: Partial<Block>, tag?: string): void => dispatch({ type: 'patch', id: block.id, patch: p, tag })
  switch (block.type) {
    case 'markdown':
    case 'note': return <TextBlock block={block} dispatch={dispatch} variables={props.variables} />
    case 'divider': return <p className="pg-cb-quiet">{b('card.divider_help')}</p>
    case 'fields': {
      const set = (index: number, key: 'key' | 'value', value: string): void => patch({ fields: block.fields.map((f, at) => (at === index ? { ...f, [key]: value } : f)) }, `${block.id}.f${index}${key}`)
      return (
        <>
          {block.fields.map((field, index) => (
            <div key={index} className="pg-cb-pair" data-testid="card-field-row">
              <input type="text" className={FIELD} aria-label={b('card.field_key', { n: index + 1 })} value={field.key} onChange={(event) => set(index, 'key', event.target.value)} />
              <input type="text" className={FIELD} aria-label={b('card.field_value', { n: index + 1 })} value={field.value} onChange={(event) => set(index, 'value', event.target.value)} />
              <button type="button" className="pg-cb-x" aria-label={b('card.field_remove', { n: index + 1 })} disabled={block.fields.length === 1} onClick={() => patch({ fields: block.fields.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" /></button>
            </div>
          ))}
          {block.fields.length < MAX_FIELDS && <button type="button" className="pg-cb-add-sm" onClick={() => patch({ fields: [...block.fields, { key: '', value: '' }] })} data-testid="card-field-add"><Plus aria-hidden="true" />{b('card.field_add')}</button>}
          <label className="pg-cb-switch"><Switch label={b('card.field_short')} checked={block.short} onChange={(short) => patch({ short })} /><span>{b('card.field_short')}</span></label>
        </>
      )
    }
    case 'buttons': {
      const set = (index: number, p: Partial<(typeof block.buttons)[number]>, tag?: string): void => patch({ buttons: block.buttons.map((one, at) => (at === index ? { ...one, ...p } : one)) }, tag)
      return (
        <>
          {block.buttons.map((button, index) => (
            <div key={index} className="pg-cb-btnrow" data-testid="card-button-row">
              <input type="text" className={FIELD} aria-label={b('card.button_text', { n: index + 1 })} value={button.text} onChange={(event) => set(index, { text: event.target.value }, `${block.id}.b${index}t`)} />
              <input type="text" className={FIELD} aria-label={b('card.button_url', { n: index + 1 })} value={button.url} spellCheck={false} onChange={(event) => set(index, { url: event.target.value }, `${block.id}.b${index}u`)} />
              <select className="pg-bot-select" aria-label={b('card.button_style', { n: index + 1 })} value={button.style} onChange={(event) => set(index, { style: event.target.value as ButtonStyle })}>
                <option value="primary">{b('card.style_primary')}</option>
                <option value="default">{b('card.style_default')}</option>
                <option value="danger">{b('card.style_danger')}</option>
              </select>
              <button type="button" className="pg-cb-x" aria-label={b('card.button_remove', { n: index + 1 })} disabled={block.buttons.length === 1} onClick={() => patch({ buttons: block.buttons.filter((_, at) => at !== index) })}><Trash2 aria-hidden="true" /></button>
            </div>
          ))}
          {block.buttons.length < MAX_LINK_BUTTONS && <button type="button" className="pg-cb-add-sm" onClick={() => patch({ buttons: [...block.buttons, { text: '', url: '', style: 'default' }] })} data-testid="card-button-add"><Plus aria-hidden="true" />{b('card.button_add')}</button>}
          <p className="pg-cb-quiet">{b('card.buttons_help')}</p>
        </>
      )
    }
    case 'columns':
      return (
        <>
          <Row label={b('card.col_count')}>
            <Segmented<string> label={b('card.col_count')} value={String(block.columns.length)} onChange={(n) => dispatch({ type: 'columnCount', id: block.id, n: Number(n) })} testId="card-col-count"
              options={Array.from({ length: MAX_COLUMNS - 1 }, (_, i) => ({ value: String(i + 2), label: b('card.col_n', { n: i + 2 }) }))} />
          </Row>
          <Row label={b('card.col_weights')}>
            {block.columns.length === 2
              ? <Segmented<string> label={b('card.col_weights')} value={block.columns.map((c) => c.weight).join(':')} testId="card-col-weights"
                  onChange={(v) => dispatch({ type: 'weights', id: block.id, weights: v.split(':').map(Number) })}
                  options={PAIRS.map(([l, r]) => ({ value: `${l}:${r}`, label: `${l} : ${r}` }))} />
              : <span className="pg-cb-quiet">{b('card.col_even')}</span>}
          </Row>
          <p className="pg-cb-quiet">{b('card.col_help')}</p>
          <button type="button" className="pg-cb-add-sm" onClick={() => dispatch({ type: 'unwrap', id: block.id })}><Rows2 aria-hidden="true" />{b('card.unwrap')}</button>
          <NotHere items={[[b('card.col_background'), 'test'], [b('card.spacing'), 'test']]} />
        </>
      )
  }
}

function HeaderInspector(props: { doc: CardDoc; dispatch: Dispatch<Action> }): ReactElement {
  const { header } = props.doc
  const set = (patch: Partial<CardDoc['header']>, tag?: string): void => props.dispatch({ type: 'header', patch, tag })
  return (
    <>
      <Row label={b('card.title')}><input type="text" className={FIELD} aria-label={b('card.title')} value={header.title} onChange={(event) => set({ title: event.target.value }, 'header.title')} data-testid="card-title" /></Row>
      <Row label={b('card.subtitle')}><input type="text" className={FIELD} aria-label={b('card.subtitle')} value={header.subtitle} onChange={(event) => set({ subtitle: event.target.value }, 'header.subtitle')} data-testid="card-subtitle" /></Row>
      <Row label={b('card.header_color')}>
        <div role="radiogroup" aria-label={b('card.header_color')} className="pg-cb-swatch" data-testid="card-header-color">
          {HEADER_COLORS.map((color) => <button key={color} type="button" role="radio" aria-checked={header.color === color} aria-label={colorWord(color)} title={colorWord(color)} onClick={() => set({ color })}><i className="lk-sw" data-color={color} /></button>)}
        </div>
      </Row>
      <Row label={b('card.tags')}>
        <div className="pg-cb-taglist">
          {header.tags.map((tag, index) => (
            <div key={index} className="pg-cb-tagrow" data-testid="card-tag-row">
              <input type="text" className={FIELD} aria-label={b('card.tag_text', { n: index + 1 })} value={tag.text} onChange={(event) => set({ tags: header.tags.map((t, at) => (at === index ? { ...t, text: event.target.value } : t)) }, `header.tag${index}`)} />
              <select className="pg-bot-select" aria-label={b('card.tag_color', { n: index + 1 })} value={tag.color} onChange={(event) => set({ tags: header.tags.map((t, at) => (at === index ? { ...t, color: event.target.value as TagColor } : t)) })}>
                {TAG_COLORS.map((color) => <option key={color} value={color}>{colorWord(color)}</option>)}
              </select>
              <button type="button" className="pg-cb-x" aria-label={b('card.tag_remove', { n: index + 1 })} onClick={() => set({ tags: header.tags.filter((_, at) => at !== index) })}><X aria-hidden="true" /></button>
            </div>
          ))}
          {header.tags.length < MAX_TAGS && <button type="button" className="pg-cb-add-sm" onClick={() => set({ tags: [...header.tags, { text: '', color: 'blue' }] })} data-testid="card-tag-add"><Plus aria-hidden="true" />{b('card.tag_add')}</button>}
        </div>
      </Row>
      <NotHere items={[[b('card.title_size'), 'lark'], [b('card.title_icon'), 'test']]} />
    </>
  )
}

export interface SettingsProps { app: boolean; variables: readonly string[]; values: Record<string, string>; onValue(name: string, value: string): void; onJson(): void; jsonReady: boolean }

function Settings(props: { doc: CardDoc; dispatch: Dispatch<Action> } & SettingsProps): ReactElement {
  const { doc, dispatch } = props
  return (
    <>
      <label className="pg-cb-switch"><Switch label={b('card.wide')} checked={doc.wide} onChange={(wide) => dispatch({ type: 'settings', patch: { wide } })} /><span>{b('card.wide')}</span></label>
      <Row label={b('card.format_label')}>
        <div className="pg-cb-off"><span className="on">{b('card.json1')}</span></div>
      </Row>
      <NotHere items={[[b('card.json2'), 'test'], [b('card.spacing'), 'test'], [b('card.free_position'), 'lark']]} />
      <h5 className="pg-cb-h">{b('card.vars_title')}<small>{b('card.vars_lead')}</small></h5>
      <VarInputs variables={props.variables} values={props.values} onChange={props.onValue} testId="card-vars-settings" />
      <button type="button" className="pg-cb-add-sm" disabled={!props.jsonReady} onClick={props.onJson} data-testid="card-json-open"><Braces aria-hidden="true" />{b('card.json_open')}</button>
    </>
  )
}

export function CardInspector(props: { hist: History; dispatch: Dispatch<Action> } & SettingsProps): ReactElement {
  const { hist, dispatch } = props
  const block = hist.sel && hist.sel !== HEADER_ID ? findBlock(hist.doc, hist.sel) : null
  const title = hist.sel === HEADER_ID ? b('card.header') : block ? blockName(block.type) : b('card.settings')
  return (
    <aside className="pg-cb-insp" aria-label={b('card.inspector')} data-testid="card-inspector">
      <header className="pg-cb-ihead"><h4>{title}</h4>{hist.sel !== null && <button type="button" className="pg-cb-x" aria-label={b('card.deselect')} onClick={() => dispatch({ type: 'select', id: null })}><X aria-hidden="true" /></button>}</header>
      <div className="pg-cb-ibody">
        {hist.sel === HEADER_ID ? <HeaderInspector doc={hist.doc} dispatch={dispatch} /> : block ? <BlockInspector key={block.id} block={block} dispatch={dispatch} variables={props.variables} /> : <Settings {...props} doc={hist.doc} />}
      </div>
      <p className="pg-cb-keys">{b('card.keys')}</p>
    </aside>
  )
}
