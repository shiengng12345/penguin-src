// The card workbench (卡片), on the right of a bot page: 积木栏 | 飞书自动排版画布 | 属性面板, a bar over the canvas
// (撤销 / 重做, 桌面 / 手机, 浅色 / 深色, 变量名 / 填的值) and Rust's checks under it. Drag with the pointer or the
// keyboard (Space picks up, arrows move, Space drops); every drag has a button for it too. ⌘Z / ⇧⌘Z undo and redo,
// ⌘D duplicates the picked block, Delete removes it.
import { useState, type Dispatch, type KeyboardEvent, type ReactElement } from 'react'
import {
  closestCenter, DndContext, DragOverlay, KeyboardSensor, PointerSensor, pointerWithin, rectIntersection, useSensor, useSensors,
  type CollisionDetection, type DragMoveEvent, type DragEndEvent, type DragStartEvent,
} from '@dnd-kit/core'
import { Info, Monitor, Moon, Redo2, Smartphone, Sun, Undo2 } from 'lucide-react'

import { b } from '../bots.strings'
import type { BlockType, CardDoc } from './cardApi'
import { CanvasBlock, CanvasHeader, EndZone, type CanvasView, type Hint } from './CardCanvas'
import { CardInspector, type SettingsProps } from './CardInspector'
import { CardChecks, type PreviewState } from './CardPreview'
import { findBlock, HEADER_ID, VAR_RE, type Action, type History, type Source, type Spot } from './cardModel'
import { LarkChat } from './larkView'
import { blockName, Palette } from './palette'

type Data = { kind: 'block'; id: string; depth: number } | { kind: 'column'; id: string; index: number; depth: number } | { kind: 'end'; depth: number }

// The innermost target under the pointer (a block in a column before the column's 分栏).
const collide: CollisionDetection = (args) => {
  const hits = args.pointerCoordinates ? pointerWithin(args) : rectIntersection(args)
  const list = hits.length ? hits : closestCenter(args)
  const depth = (id: string | number): number => (args.droppableContainers.find((one) => one.id === id)?.data.current as Data | undefined)?.depth ?? 0
  return [...list].sort((a, c) => depth(c.id) - depth(a.id))
}

/** Where the pointer (or a keyboard drag's centre) is over the target: its sides make columns. */
function hintOf(event: DragMoveEvent | DragEndEvent): Hint | null {
  const over = event.over
  if (!over) return null
  const data = over.data.current as Data | undefined
  if (!data || data.kind !== 'block') return { target: String(over.id), where: 'into' }
  const start = event.activatorEvent as PointerEvent | KeyboardEvent
  const rect = event.active.rect.current.translated
  const x = 'clientX' in start ? start.clientX + event.delta.x : rect ? rect.left + rect.width / 2 : 0
  const y = 'clientY' in start ? start.clientY + event.delta.y : rect ? rect.top + rect.height / 2 : 0
  const fx = (x - over.rect.left) / Math.max(1, over.rect.width)
  const source = (event.active.data.current as { source: Source }).source
  const isCols = source.kind === 'new' ? source.type === 'columns' : false
  if (!isCols && fx < 0.2) return { target: String(over.id), where: 'left' }
  if (!isCols && fx > 0.8) return { target: String(over.id), where: 'right' }
  return { target: String(over.id), where: y < over.rect.top + over.rect.height / 2 ? 'before' : 'after' }
}

function spotOf(hint: Hint, event: DragEndEvent): Spot | null {
  const data = event.over?.data.current as Data | undefined
  if (!data) return null
  if (data.kind === 'end') return { end: true }
  if (data.kind === 'column') return { column: { id: data.id, index: data.index } }
  return hint.where === 'into' ? null : { id: data.id, where: hint.where }
}

const fill = (text: string, values: Record<string, string>): string => text.replace(VAR_RE, (whole, name: string) => values[name] || whole)

export function CardBuilder(props: { hist: History; dispatch: Dispatch<Action>; state: PreviewState; fresh: boolean; botName: string; /** What 填的值 draws: test values, under any value typed for the send. */ shown?: Record<string, string> } & SettingsProps): ReactElement {
  const { hist, dispatch } = props
  const doc: CardDoc = hist.doc
  const [device, setDevice] = useState<'desktop' | 'mobile'>('desktop')
  const [dark, setDark] = useState(false)
  const [filled, setFilled] = useState(false)
  const [hint, setHint] = useState<Hint | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [editing, setEditing] = useState<string | null>(null)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { keyboardCodes: { start: ['Space'], cancel: ['Escape'], end: ['Space'] } }), // i18n-ignore: key codes and Lark markup, not words
  )
  const view: CanvasView = { device, dark, show: (text) => (filled ? fill(text, props.shown ?? props.values) : text), variables: props.variables }

  const onStart = (event: DragStartEvent): void => {
    const source = (event.active.data.current as { source: Source }).source
    const block = source.kind === 'move' ? findBlock(doc, source.id) : null
    setDragging(blockName(source.kind === 'new' ? source.type : (block?.type ?? 'markdown') as BlockType))
  }
  const onEnd = (event: DragEndEvent): void => {
    const now = hintOf(event)
    setHint(null); setDragging(null)
    const spot = now ? spotOf(now, event) : null
    if (spot) dispatch({ type: 'drop', source: (event.active.data.current as { source: Source }).source, spot })
  }
  const keys = (event: KeyboardEvent): void => {
    if (!(event.metaKey || event.ctrlKey) && event.key !== 'Delete' && event.key !== 'Backspace') return
    const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, select') !== null
    const key = event.key.toLowerCase()
    if ((event.metaKey || event.ctrlKey) && key === 'z') { event.preventDefault(); dispatch({ type: event.shiftKey ? 'redo' : 'undo' }); return }
    if ((event.metaKey || event.ctrlKey) && key === 'y') { event.preventDefault(); dispatch({ type: 'redo' }); return }
    const sel = hist.sel && hist.sel !== HEADER_ID ? hist.sel : null
    if ((event.metaKey || event.ctrlKey) && key === 'd') { event.preventDefault(); if (sel) dispatch({ type: 'duplicate', id: sel }); return }
    if (!typing && sel && event.target instanceof HTMLElement && event.target.closest('.pg-cb-blk') && (event.key === 'Delete' || event.key === 'Backspace') && !event.metaKey) { event.preventDefault(); dispatch({ type: 'delete', id: sel }) }
  }
  const toggle = <V extends string>(label: string, value: V, options: Array<{ value: V; label: string; icon?: ReactElement }>, set: (v: V) => void, testId: string): ReactElement => (
    <div className="pg-cb-toggle" role="radiogroup" aria-label={label} data-testid={testId}>
      {options.map((one) => <button key={one.value} type="button" role="radio" aria-checked={value === one.value} onClick={() => set(one.value)}>{one.icon}{one.label}</button>)}
    </div>
  )

  return (
    <div className="pg-cb" onKeyDown={keys} data-testid="card-builder">
      <div className="pg-cb-bar">
        <button type="button" aria-label={b('card.undo')} title={b('card.undo')} disabled={hist.past.length === 0} onClick={() => dispatch({ type: 'undo' })} data-testid="card-undo"><Undo2 aria-hidden="true" /></button>
        <button type="button" aria-label={b('card.redo')} title={b('card.redo')} disabled={hist.future.length === 0} onClick={() => dispatch({ type: 'redo' })} data-testid="card-redo"><Redo2 aria-hidden="true" /></button>
        <i className="sep" />
        {toggle(b('card.device'), device, [{ value: 'desktop', label: b('card.desktop'), icon: <Monitor aria-hidden="true" /> }, { value: 'mobile', label: b('card.mobile'), icon: <Smartphone aria-hidden="true" /> }], setDevice, 'card-device')}
        {toggle(b('card.theme'), dark ? 'dark' : 'light', [{ value: 'light', label: b('card.light'), icon: <Sun aria-hidden="true" /> }, { value: 'dark', label: b('card.dark'), icon: <Moon aria-hidden="true" /> }], (v) => setDark(v === 'dark'), 'card-theme')}
        {toggle(b('card.show'), filled ? 'values' : 'names', [{ value: 'names', label: b('card.show_names') }, { value: 'values', label: b('card.show_values') }], (v) => setFilled(v === 'values'), 'card-show')}
        <span className="sp" />
        <span className="pg-cb-near">{b('card.near_lark')}</span>
      </div>
      <DndContext sensors={sensors} collisionDetection={collide} onDragStart={onStart} onDragMove={(event) => setHint(hintOf(event))} onDragEnd={onEnd} onDragCancel={() => { setHint(null); setDragging(null) }}
        accessibility={{ screenReaderInstructions: { draggable: b('card.drag_help') } }}>
        <div className="pg-cb-work">
          <Palette dispatch={dispatch} />
          <section className="pg-cb-canvas" aria-label={b('card.canvas')} data-dark={dark ? '' : undefined} data-testid="card-canvas" onClick={() => dispatch({ type: 'select', id: null })}>
            <p className="pg-cb-rule"><Info aria-hidden="true" />{b('card.rule')}</p>
            <LarkChat botName={props.botName} device={device} dark={dark} wide={doc.wide} testId="card-canvas-chat">
              <CanvasHeader doc={doc} hist={hist} dispatch={dispatch} view={view} editing={editing} setEditing={setEditing} />
              <div className="lk-body">
                {doc.atAll && <div className="lk-md"><span className="lk-at">{b('card.at_all')}</span></div>}
                {doc.blocks.map((block, index) => (
                  <CanvasBlock key={block.id} block={block} depth={0} inColumn={false} first={index === 0} last={index === doc.blocks.length - 1} hist={hist} dispatch={dispatch} view={view} hint={hint} editing={editing} setEditing={setEditing} />
                ))}
                {doc.blocks.length === 0 && <p className="pg-cb-quiet center">{b('card.empty')}</p>}
                <EndZone hint={hint} />
              </div>
            </LarkChat>
          </section>
          <CardInspector {...props} />
        </div>
        <DragOverlay dropAnimation={null}>{dragging && <span className="pg-cb-ghost">{dragging}</span>}</DragOverlay>
      </DndContext>
      <CardChecks state={props.state} fresh={props.fresh} />
    </div>
  )
}
