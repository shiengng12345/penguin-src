// 积木栏: the blocks a card can hold (标题区 is the header itself, always on top). Drag one onto the canvas, or press
// it (Enter / click) to add it after the picked block (at the end when none is picked).
import type { Dispatch, ReactElement } from 'react'
import { useDraggable } from '@dnd-kit/core'
import { Columns2, Link2, List, Minus, StickyNote, Type } from 'lucide-react'

import { b } from '../bots.strings'
import type { BlockType } from './cardApi'
import type { Action } from './cardModel'

const NAME = { markdown: 'card.b.markdown', columns: 'card.b.columns', fields: 'card.b.fields', buttons: 'card.b.buttons', divider: 'card.b.divider', note: 'card.b.note' } as const satisfies Record<BlockType, string>
export const blockName = (type: BlockType): string => b(NAME[type])

export const PALETTE: ReadonlyArray<{ type: BlockType; icon: typeof Type }> = [
  { type: 'markdown', icon: Type },
  { type: 'columns', icon: Columns2 },
  { type: 'fields', icon: List },
  { type: 'buttons', icon: Link2 },
  { type: 'divider', icon: Minus },
  { type: 'note', icon: StickyNote },
]

// Not built yet (第二期); none of them needs a new permission.
const LATER = ['card.b.table', 'card.b.collapse', 'card.b.import'] as const

function Item(props: { type: BlockType; icon: typeof Type; dispatch: Dispatch<Action> }): ReactElement {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: `p:${props.type}`, data: { source: { kind: 'new', type: props.type } } })
  const Icon = props.icon
  return (
    <button ref={setNodeRef} type="button" className="pg-cb-pi" data-drag={isDragging ? '' : undefined} {...attributes} {...listeners}
      aria-label={b('card.add', { name: blockName(props.type) })} aria-roledescription={undefined} data-testid={`card-add-${props.type}`}
      onClick={() => props.dispatch({ type: 'add', block: props.type })}>
      <Icon aria-hidden="true" />{blockName(props.type)}
    </button>
  )
}

export function Palette(props: { dispatch: Dispatch<Action> }): ReactElement {
  return (
    <nav className="pg-cb-pal" aria-label={b('card.palette')}>
      <h4>{b('card.palette')}</h4>
      {PALETTE.map((one) => <Item key={one.type} {...one} dispatch={props.dispatch} />)}
      <h4>{b('card.later_title')}</h4>
      {LATER.map((key) => <span key={key} className="pg-cb-pi" data-off="" role="note" title={b('card.later')}>{b(key)}<small>{b('card.later')}</small></span>)}
    </nav>
  )
}
