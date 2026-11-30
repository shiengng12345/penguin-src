// 飞书自动排版画布: the card itself, drawn like Lark, where each block can be picked (属性 opens it), dragged (a blue
// line says where it lands; a block's left or right fifth makes columns), double-clicked to type in place, and moved
// with its toolbar (上移 / 下移 / 拆列 / 复制 / 删除) for the keyboard. Two columns' divider drags with the pointer or
// the arrow keys and snaps to 1:1, 1:2 or 2:1.
import { useRef, useState, type Dispatch, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactElement, type ReactNode } from 'react'
import { useDndContext, useDraggable, useDroppable } from '@dnd-kit/core'
import { ArrowDown, ArrowUp, Columns2, Copy, GripVertical, LogOut, Rows2, Trash2 } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { b } from '../bots.strings'
import type { Block, CardDoc } from './cardApi'
import { HEADER_ID, PAIRS, type Action, type History } from './cardModel'
import { FormatBar } from './FormatBar'
import { blockName } from './palette'
import { LarkButtons, LarkFields, LarkHeader, LarkNote, Md } from './larkView'

/** Where a drag would land now: drawn as the blue line or the side bar. */
export interface Hint { target: string; where: 'before' | 'after' | 'left' | 'right' | 'into' }

export interface CanvasView { device: 'desktop' | 'mobile'; dark: boolean; show: (text: string) => string; variables: readonly string[] }


function useBlockDnd(id: string, depth: number) {
  const { active } = useDndContext()
  const drag = useDraggable({ id: `b:${id}`, data: { source: { kind: 'move', id } } })
  const drop = useDroppable({ id: `d:${id}`, data: { kind: 'block', id, depth }, disabled: active?.id === `b:${id}` })
  return { drag, setRef: (node: HTMLElement | null) => { drag.setNodeRef(node); drop.setNodeRef(node) } }
}

function ColumnZone(props: { id: string; index: number; hint: Hint | null }): ReactElement {
  const { active } = useDndContext()
  const target = `c:${props.id}:${props.index}`
  const { setNodeRef } = useDroppable({ id: target, data: { kind: 'column', id: props.id, index: props.index, depth: 1 } })
  return <div ref={setNodeRef} className="pg-cb-zone" data-live={active ? '' : undefined} data-on={props.hint?.target === target ? '' : undefined} />
}

export function EndZone(props: { hint: Hint | null }): ReactElement {
  const { active } = useDndContext()
  const { setNodeRef } = useDroppable({ id: 'end', data: { kind: 'end', depth: 0 } })
  return <div ref={setNodeRef} className="pg-cb-zone end" data-live={active ? '' : undefined} data-on={props.hint?.target === 'end' ? '' : undefined} />
}

/** The line between two columns: drag (pointer) or ←/→ to set their widths, 1:2, 1:1 or 2:1. */
function Divider(props: { cols: Extract<Block, { type: 'columns' }>; box: React.RefObject<HTMLDivElement | null>; dispatch: Dispatch<Action> }): ReactElement {
  const { cols } = props
  const index = 0
  const [moving, setMoving] = useState(false)
  const weights = cols.columns.map((column) => column.weight)
  const pair = (snap: readonly [number, number]): void => props.dispatch({ type: 'weights', id: cols.id, weights: [snap[0], snap[1]] })
  const nowAt = PAIRS.findIndex(([l, r]) => l * weights[index + 1]! === r * weights[index]!)
  const onMove = (event: ReactPointerEvent): void => {
    const box = props.box.current?.getBoundingClientRect()
    if (!moving || !box || box.width === 0) return
    const total = weights.reduce((sum, w) => sum + w, 0)
    const start = box.left + (box.width * weights.slice(0, index).reduce((sum, w) => sum + w, 0)) / total
    const span = (box.width * (weights[index]! + weights[index + 1]!)) / total
    const share = (event.clientX - start) / span
    const best = PAIRS.reduce((a, s) => (Math.abs(s[0] / (s[0] + s[1]) - share) < Math.abs(a[0] / (a[0] + a[1]) - share) ? s : a))
    if (best[0] !== weights[index] || best[1] !== weights[index + 1]) pair(best)
  }
  const onKey = (event: KeyboardEvent): void => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault(); event.stopPropagation()
    const from = nowAt < 0 ? 1 : nowAt
    pair(PAIRS[Math.min(2, Math.max(0, from + (event.key === 'ArrowLeft' ? -1 : 1)))]!)
  }
  return (
    <div role="separator" aria-orientation="vertical" tabIndex={0} aria-label={b('card.divider')} aria-valuetext={weights.join(' : ')}
      className="pg-cb-div" data-active={moving ? '' : undefined} data-testid="card-divider"
      onPointerDown={(event) => { event.stopPropagation(); event.preventDefault(); (event.target as Element).setPointerCapture?.(event.pointerId); setMoving(true) }}
      onPointerMove={onMove} onPointerUp={() => setMoving(false)} onPointerCancel={() => setMoving(false)} onKeyDown={onKey}
      onClick={(event) => event.stopPropagation()}>
      {moving && <b>{weights.join(' : ')}</b>}
    </div>
  )
}

interface BlockProps { block: Block; depth: number; first: boolean; last: boolean; inColumn: boolean; hist: History; dispatch: Dispatch<Action>; view: CanvasView; hint: Hint | null; editing: string | null; setEditing(id: string | null): void }

function Toolbar(props: BlockProps): ReactElement {
  const { block, dispatch } = props
  const tool = (label: string, icon: ReactNode, action: Action, testId: string, off = false): ReactElement => (
    <button type="button" aria-label={label} title={label} disabled={off} data-testid={testId} onClick={(event) => { event.stopPropagation(); dispatch(action) }}>{icon}</button>
  )
  return (
    <div className="pg-cb-tools" role="toolbar" aria-label={b('card.tools', { name: blockName(block.type) })} onPointerDown={(event) => event.stopPropagation()} onKeyDown={(event) => event.stopPropagation()}>
      {tool(b('card.up'), <ArrowUp aria-hidden="true" />, { type: 'move', id: block.id, by: -1 }, 'card-up', props.first)}
      {tool(b('card.down'), <ArrowDown aria-hidden="true" />, { type: 'move', id: block.id, by: 1 }, 'card-down', props.last)}
      {block.type === 'columns'
        ? tool(b('card.unwrap'), <Rows2 aria-hidden="true" />, { type: 'unwrap', id: block.id }, 'card-unwrap')
        : props.inColumn
          ? tool(b('card.out'), <LogOut aria-hidden="true" />, { type: 'out', id: block.id }, 'card-out')
          : tool(b('card.split'), <Columns2 aria-hidden="true" />, { type: 'split', id: block.id }, 'card-split')}
      {tool(b('card.duplicate'), <Copy aria-hidden="true" />, { type: 'duplicate', id: block.id }, 'card-duplicate')}
      {tool(b('card.delete'), <Trash2 aria-hidden="true" />, { type: 'delete', id: block.id }, 'card-delete')}
    </div>
  )
}

function Inline(props: { value: string; label: string; onChange(text: string): void; onDone(): void; multi: boolean; variables: readonly string[] }): ReactElement {
  const box = useRef<HTMLTextAreaElement & HTMLInputElement>(null)
  const common = {
    ref: box,
    className: 'pg-cb-inline', 'aria-label': props.label, value: props.value, autoFocus: true, spellCheck: false,
    // Leaving the box ends the edit, unless focus went to its own format bar.
    onBlur: (event: React.FocusEvent) => { if (!(event.relatedTarget instanceof Element && event.relatedTarget.closest('.pg-cb-fmt'))) props.onDone() },
    onPointerDown: (event: ReactPointerEvent) => event.stopPropagation(),
    onKeyDown: (event: KeyboardEvent) => {
      event.stopPropagation()
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) props.onDone()
      if (!props.multi && event.key === 'Enter' && !event.nativeEvent.isComposing) props.onDone()
    },
  }
  if (!props.multi) return <input type="text" {...common} onChange={(event) => props.onChange(event.target.value)} data-testid="card-inline" />
  return (
    <>
      <FormatBar box={box} text={props.value} onChange={props.onChange} variables={props.variables} testId="card-inline-format" />
      <textarea {...common} rows={Math.max(2, props.value.split('\n').length)} onChange={(event) => props.onChange(event.target.value)} data-testid="card-inline" />
    </>
  )
}

function Content(props: BlockProps & { box: React.RefObject<HTMLDivElement | null> }): ReactElement {
  const { block, view } = props
  const empty = <span className="lk-empty">{blockName(block.type)}</span>
  switch (block.type) {
    case 'markdown':
      if (props.editing === block.id) return <Inline multi variables={view.variables} value={block.text} label={blockName('markdown')} onDone={() => props.setEditing(null)} onChange={(text) => props.dispatch({ type: 'patch', id: block.id, patch: { text }, tag: `${block.id}.text` })} />
      return block.text.trim() ? <Md text={view.show(block.text)} align={block.align} /> : empty
    case 'note':
      if (props.editing === block.id) return <Inline multi variables={view.variables} value={block.text} label={blockName('note')} onDone={() => props.setEditing(null)} onChange={(text) => props.dispatch({ type: 'patch', id: block.id, patch: { text }, tag: `${block.id}.text` })} />
      return block.text.trim() ? <LarkNote text={view.show(block.text)} /> : empty
    case 'fields': return <LarkFields fields={block.fields.map((f) => ({ content: `**${view.show(f.key) || ' '}**\n${view.show(f.value)}`, short: block.short }))} />
    case 'buttons': return <LarkButtons buttons={block.buttons.map((one) => ({ ...one, text: view.show(one.text) || blockName('buttons') }))} />
    case 'divider': return <hr className="lk-hr" />
    case 'columns':
      return (
        <div ref={props.box} className="lk-cols" style={{ gridTemplateColumns: block.columns.map((c) => `${c.weight}fr`).join(' ') }}>
          {block.columns.map((column, index) => (
            <div key={index} className="lk-col pg-cb-col">
              {index === 1 && block.columns.length === 2 && <Divider cols={block} box={props.box} dispatch={props.dispatch} />}
              {column.blocks.map((one, at) => (
                <CanvasBlock key={one.id} {...props} block={one} depth={1} inColumn first={at === 0} last={at === column.blocks.length - 1} />
              ))}
              <ColumnZone id={block.id} index={index} hint={props.hint} />
            </div>
          ))}
        </div>
      )
  }
}

export function CanvasBlock(props: BlockProps): ReactElement {
  const { block, hist, dispatch } = props
  const { drag, setRef } = useBlockDnd(block.id, props.depth)
  const box = useRef<HTMLDivElement>(null)
  const selected = hist.sel === block.id
  const hint = props.hint?.target === `d:${block.id}` ? props.hint.where : null
  const editable = block.type === 'markdown' || block.type === 'note'
  return (
    <div ref={setRef} className={cn('pg-cb-blk', block.type === 'columns' && 'is-cols')} data-sel={selected ? '' : undefined} data-source={drag.isDragging ? '' : undefined} data-hint={hint ?? undefined}
      data-testid="card-block" data-type={block.type} data-id={block.id}
      {...drag.attributes} {...drag.listeners} role="group" aria-roledescription={b('card.block_role')} aria-label={blockName(block.type)}
      onClick={(event) => { event.stopPropagation(); dispatch({ type: 'select', id: block.id }) }}
      onDoubleClick={(event) => { event.stopPropagation(); if (editable) props.setEditing(block.id) }}
      onKeyDown={(event) => {
        drag.listeners?.onKeyDown?.(event)
        if (event.defaultPrevented || event.target !== event.currentTarget || event.nativeEvent.isComposing) return
        const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey
        if (plain && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) { event.preventDefault(); dispatch({ type: 'move', id: block.id, by: event.key === 'ArrowUp' ? -1 : 1 }); return }
        if (event.key === 'Enter') { event.preventDefault(); if (selected && editable) props.setEditing(block.id); else dispatch({ type: 'select', id: block.id }) }
      }}>
      {selected && <span className="pg-cb-name"><GripVertical aria-hidden="true" />{blockName(block.type)}</span>}
      {selected && <Toolbar {...props} />}
      <Content {...props} box={box} />
      {hint && <i className="pg-cb-hint" data-where={hint} aria-hidden="true">{hint === 'left' || hint === 'right' ? <b>{b('card.hint_side')}</b> : <b>{b('card.hint_here')}</b>}</i>}
    </div>
  )
}

/** The header: picked to edit its title, colour and tags; double-click types the title in place. */
export function CanvasHeader(props: { doc: CardDoc; hist: History; dispatch: Dispatch<Action>; view: CanvasView; editing: string | null; setEditing(id: string | null): void }): ReactElement {
  const { doc, dispatch, view } = props
  const selected = props.hist.sel === HEADER_ID
  const shown = { ...doc.header, title: view.show(doc.header.title), subtitle: view.show(doc.header.subtitle), tags: doc.header.tags.map((tag) => ({ ...tag, text: view.show(tag.text) })) }
  return (
    <div className="pg-cb-blk is-head" tabIndex={0} role="group" aria-roledescription={b('card.block_role')} aria-label={b('card.header')} data-sel={selected ? '' : undefined} data-testid="card-header"
      onClick={(event) => { event.stopPropagation(); dispatch({ type: 'select', id: HEADER_ID }) }}
      onDoubleClick={(event) => { event.stopPropagation(); props.setEditing(HEADER_ID) }}
      onKeyDown={(event) => { if (event.key === 'Enter' && event.target === event.currentTarget && !event.nativeEvent.isComposing) { event.preventDefault(); if (selected) props.setEditing(HEADER_ID); else dispatch({ type: 'select', id: HEADER_ID }) } }}>
      {selected && <span className="pg-cb-name">{b('card.header')}</span>}
      {props.editing === HEADER_ID
        ? <div className="lk-head" data-color={doc.header.color}><Inline multi={false} variables={view.variables} value={doc.header.title} label={b('card.title')} onDone={() => props.setEditing(null)} onChange={(title) => dispatch({ type: 'header', patch: { title }, tag: 'header.title' })} /></div>
        : <LarkHeader header={shown} />}
    </div>
  )
}
