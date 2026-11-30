// The card builder's editing model: a pure reducer over a CardDoc with undo / redo. Lark cards are a vertical flow;
// 分栏 (2–4 columns, never 分栏 inside 分栏) is the only side-by-side, so every drop lands between two blocks, at the
// end, in a column, or on a block's side (which makes columns). What Lark accepts is still Rust's to say
// (botCardPreview); this only keeps the shape the Rust model can hold.
import { MAX_BLOCKS, MAX_FIELDS, MAX_LINK_BUTTONS, MAX_TAGS, type Block, type BlockType, type CardDoc, type Header } from './cardApi'

export const MAX_UNDO = 50
/** Typing into the same field within this long is one undo step. */
export const COALESCE_MS = 1000
export const MAX_COLUMNS = 4
export const HEADER_ID = 'header'

/** What is dragged: a new block from the palette, or a block already on the card. */
export type Source = { kind: 'new'; type: BlockType } | { kind: 'move'; id: string }
/** Where it lands. `left` / `right`: on a block's side, making (or widening) columns. */
export type Spot =
  | { id: string; where: 'before' | 'after' | 'left' | 'right' }
  | { column: { id: string; index: number } }
  | { end: true }

export type Action =
  | { type: 'drop'; source: Source; spot: Spot }
  | { type: 'add'; block: BlockType }
  | { type: 'move'; id: string; by: -1 | 1 }
  | { type: 'split'; id: string }
  | { type: 'unwrap'; id: string }
  | { type: 'out'; id: string }
  | { type: 'columnCount'; id: string; n: number }
  | { type: 'weights'; id: string; weights: number[]; at?: number }
  | { type: 'patch'; id: string; patch: Partial<Block>; tag?: string; at?: number }
  | { type: 'header'; patch: Partial<Header>; tag?: string; at?: number }
  | { type: 'settings'; patch: Partial<Pick<CardDoc, 'wide' | 'atAll'>> }
  | { type: 'duplicate'; id: string }
  | { type: 'delete'; id: string }
  | { type: 'select'; id: string | null }
  | { type: 'undo' }
  | { type: 'redo' }
  | { type: 'load'; doc: CardDoc }

export interface History {
  past: CardDoc[]
  doc: CardDoc
  future: CardDoc[]
  /** A block id, `header`, or none (the inspector shows the card's settings). */
  sel: string | null
  /** The last edit's coalescing tag and time. */
  tag: string | null
  at: number
}

export const emptyDoc = (): CardDoc => ({ header: { title: '', subtitle: '', color: 'blue', tags: [] }, blocks: [], wide: true, atAll: false })
export const startHistory = (doc: CardDoc = emptyDoc()): History => ({ past: [], doc, future: [], sel: null, tag: null, at: 0 })

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

type Parent = { id: string; col: number } | null
interface Loc { list: Block[]; index: number; parent: Parent; block: Block }

/** Every block, columns' children included. */
export function allBlocks(blocks: readonly Block[]): Block[] {
  return blocks.flatMap((block) => (block.type === 'columns' ? [block, ...block.columns.flatMap((column) => column.blocks)] : [block]))
}
export const countBlocks = (doc: CardDoc): number => allBlocks(doc.blocks).length

function find(doc: CardDoc, id: string): Loc | null {
  for (let index = 0; index < doc.blocks.length; index++) {
    const block = doc.blocks[index]!
    if (block.id === id) return { list: doc.blocks, index, parent: null, block }
    if (block.type !== 'columns') continue
    for (let col = 0; col < block.columns.length; col++) {
      const list = block.columns[col]!.blocks
      const at = list.findIndex((one) => one.id === id)
      if (at >= 0) return { list, index: at, parent: { id: block.id, col }, block: list[at]! }
    }
  }
  return null
}
export const findBlock = (doc: CardDoc, id: string): Block | null => find(doc, id)?.block ?? null
/** The columns block a block sits in (none: at the top). */
export const parentOf = (doc: CardDoc, id: string): Parent => find(doc, id)?.parent ?? null

function freshId(taken: Set<string>): string {
  for (;;) {
    const id = `k${Math.random().toString(36).slice(2, 9)}`
    if (!taken.has(id)) { taken.add(id); return id }
  }
}
const idsOf = (doc: CardDoc): Set<string> => new Set(allBlocks(doc.blocks).map((block) => block.id))

/** A new block as the palette makes it (empty words: Rust says what is still missing). */
export function makeBlock(type: BlockType, taken: Set<string>): Block {
  const id = freshId(taken)
  switch (type) {
    case 'markdown': return { type, id, text: '', align: 'left' }
    case 'columns': return { type, id, columns: [{ weight: 1, blocks: [makeBlock('markdown', taken)] }, { weight: 1, blocks: [makeBlock('markdown', taken)] }] }
    case 'fields': return { type, id, fields: [{ key: '', value: '' }], short: true }
    case 'buttons': return { type, id, buttons: [{ text: '', url: '', style: 'primary' }] }
    case 'divider': return { type, id }
    case 'note': return { type, id, text: '' }
  }
}

/** A copy with new ids throughout. */
function renew(block: Block, taken: Set<string>): Block {
  const copy = clone(block)
  copy.id = freshId(taken)
  if (copy.type === 'columns') copy.columns = copy.columns.map((column) => ({ ...column, blocks: column.blocks.map((one) => renew(one, taken)) }))
  return copy
}

/** Two columns' widths Lark draws well (and Rust accepts): 1:2, 1:1, 2:1. Three or four columns share the width. */
export const PAIRS: ReadonlyArray<readonly [number, number]> = [[1, 2], [1, 1], [2, 1]]
const pairOk = (w: readonly number[]): boolean => (w.length === 2 ? PAIRS.some(([l, r]) => l === w[0] && r === w[1]) : w.every((one) => one === 1))
/** After a column is added or removed: three or more share equally; two keep a valid pair (else 1:1). */
function evenUp(block: Extract<Block, { type: 'columns' }>): void {
  if (!pairOk(block.columns.map((column) => column.weight))) block.columns.forEach((column) => { column.weight = 1 })
}

/** The doc after the drop, or null when it cannot land there (no 分栏 in 分栏, at most 4 columns, at most 50 blocks). */
function drop(doc: CardDoc, source: Source, spot: Spot): { doc: CardDoc; sel: string } | null {
  const d = clone(doc)
  const taken = idsOf(d)
  let block: Block
  if (source.kind === 'new') {
    block = makeBlock(source.type, taken)
  } else {
    const at = find(d, source.id)
    if (!at) return null
    block = at.block
    // Onto itself, or into its own columns: nothing moves.
    if ('id' in spot && (spot.id === block.id || find(d, spot.id)?.parent?.id === block.id)) return null
    if ('column' in spot && spot.column.id === block.id) return null
    at.list.splice(at.index, 1)
  }
  const added = source.kind === 'new' ? allBlocks([block]).length : 0
  const cols = block.type === 'columns'
  if ('end' in spot) {
    d.blocks.push(block)
  } else if ('column' in spot) {
    const target = find(d, spot.column.id)?.block
    if (cols || target?.type !== 'columns' || !target.columns[spot.column.index]) return null
    target.columns[spot.column.index]!.blocks.push(block)
  } else if (spot.where === 'before' || spot.where === 'after') {
    let target = find(d, spot.id)
    if (!target) return null
    if (cols && target.parent) target = find(d, target.parent.id)!
    target.list.splice(target.index + (spot.where === 'after' ? 1 : 0), 0, block)
  } else {
    const target = find(d, spot.id)
    if (!target || cols) return null
    const side = spot.where === 'left' ? 0 : 1
    if (target.block.type === 'columns') {
      if (target.block.columns.length >= MAX_COLUMNS) return null
      target.block.columns.splice(side === 0 ? 0 : target.block.columns.length, 0, { weight: 1, blocks: [block] })
      evenUp(target.block)
    } else if (target.parent) {
      const owner = find(d, target.parent.id)!.block
      if (owner.type !== 'columns' || owner.columns.length >= MAX_COLUMNS) return null
      owner.columns.splice(target.parent.col + side, 0, { weight: 1, blocks: [block] })
      evenUp(owner)
    } else {
      const pair = [{ weight: 1, blocks: [target.block] }, { weight: 1, blocks: [block] }]
      if (side === 0) pair.reverse()
      target.list.splice(target.index, 1, { type: 'columns', id: freshId(taken), columns: pair })
      if (countBlocks(d) > MAX_BLOCKS) return null
    }
  }
  if (added > 0 && countBlocks(d) > MAX_BLOCKS) return null
  return { doc: d, sel: block.id }
}

function edit(state: History, action: Action): { doc: CardDoc; sel?: string | null; tag?: string } | null {
  switch (action.type) {
    case 'drop': return drop(state.doc, action.source, action.spot)
    case 'add': {
      const at = state.sel && state.sel !== HEADER_ID ? find(state.doc, state.sel) : null
      if (!at) return drop(state.doc, { kind: 'new', type: action.block }, { end: true })
      const anchor = action.block === 'columns' && at.parent ? at.parent.id : at.block.id
      return drop(state.doc, { kind: 'new', type: action.block }, { id: anchor, where: 'after' })
    }
    case 'move': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      const to = at ? at.index + action.by : -1
      if (!at || to < 0 || to >= at.list.length) return null
      const [one] = at.list.splice(at.index, 1)
      at.list.splice(to, 0, one!)
      return { doc: d }
    }
    case 'split': {
      const at = find(state.doc, action.id)
      if (!at || at.parent || at.block.type === 'columns') return null
      return drop(state.doc, { kind: 'new', type: 'markdown' }, { id: action.id, where: 'right' })
    }
    case 'unwrap': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      if (!at || at.block.type !== 'columns') return null
      at.list.splice(at.index, 1, ...at.block.columns.flatMap((column) => column.blocks))
      return { doc: d, sel: null }
    }
    case 'out': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      if (!at?.parent) return null
      at.list.splice(at.index, 1)
      const owner = find(d, at.parent.id)!
      d.blocks.splice(owner.index + 1, 0, at.block)
      return { doc: d }
    }
    case 'columnCount': {
      const d = clone(state.doc)
      const block = find(d, action.id)?.block
      const n = Math.min(MAX_COLUMNS, Math.max(2, action.n))
      if (block?.type !== 'columns' || n === block.columns.length) return null
      if (n > block.columns.length && countBlocks(d) + (n - block.columns.length) > MAX_BLOCKS) return null
      const taken = idsOf(d)
      while (block.columns.length < n) block.columns.push({ weight: 1, blocks: [makeBlock('markdown', taken)] })
      // Fewer columns never loses words: the removed columns' blocks go into the last one kept.
      const gone = block.columns.splice(n)
      block.columns[n - 1]!.blocks.push(...gone.flatMap((column) => column.blocks))
      evenUp(block)
      return { doc: d }
    }
    case 'weights': {
      const d = clone(state.doc)
      const block = find(d, action.id)?.block
      if (block?.type !== 'columns' || action.weights.length !== block.columns.length || !pairOk(action.weights)) return null
      if (block.columns.every((column, index) => column.weight === action.weights[index])) return null
      block.columns.forEach((column, index) => { column.weight = action.weights[index]! })
      return { doc: d, tag: `w:${action.id}` }
    }
    case 'patch': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      if (!at) return null
      const next = { ...at.block, ...action.patch, id: at.block.id, type: at.block.type } as Block
      if (next.type === 'fields' && next.fields.length > MAX_FIELDS) return null
      if (next.type === 'buttons' && next.buttons.length > MAX_LINK_BUTTONS) return null
      at.list[at.index] = next
      return { doc: d, tag: action.tag }
    }
    case 'header': {
      const header = { ...state.doc.header, ...action.patch }
      if (header.tags.length > MAX_TAGS) return null
      return { doc: { ...state.doc, header }, tag: action.tag }
    }
    case 'settings': return { doc: { ...state.doc, ...action.patch } }
    case 'duplicate': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      if (!at) return null
      const copy = renew(at.block, idsOf(d))
      at.list.splice(at.index + 1, 0, copy)
      if (countBlocks(d) > MAX_BLOCKS) return null
      return { doc: d, sel: copy.id }
    }
    case 'delete': {
      const d = clone(state.doc)
      const at = find(d, action.id)
      if (!at) return null
      at.list.splice(at.index, 1)
      return { doc: d, sel: null }
    }
    default: return null
  }
}

const selKept = (doc: CardDoc, sel: string | null): string | null => (sel === null || sel === HEADER_ID || find(doc, sel) ? sel : null)

export function reduce(state: History, action: Action): History {
  switch (action.type) {
    case 'select': return state.sel === action.id ? state : { ...state, sel: action.id, tag: null }
    // Loading a template, an example or a sent card is one step: ⌘Z brings the canvas before it back.
    case 'load': return { past: [...state.past, state.doc].slice(-MAX_UNDO), doc: clone(action.doc), future: [], sel: null, tag: null, at: 0 }
    case 'undo': {
      const prev = state.past[state.past.length - 1]
      if (!prev) return state
      return { ...state, past: state.past.slice(0, -1), doc: prev, future: [state.doc, ...state.future], sel: selKept(prev, state.sel), tag: null }
    }
    case 'redo': {
      const next = state.future[0]
      if (!next) return state
      return { ...state, past: [...state.past, state.doc].slice(-MAX_UNDO), doc: next, future: state.future.slice(1), sel: selKept(next, state.sel), tag: null }
    }
  }
  const out = edit(state, action)
  if (!out) return state
  const at = 'at' in action && action.at !== undefined ? action.at : Date.now()
  const sel = out.sel === undefined ? state.sel : out.sel
  const tag = out.tag ?? null
  if (tag !== null && tag === state.tag && at - state.at < COALESCE_MS) return { ...state, doc: out.doc, sel, at }
  return { past: [...state.past, state.doc].slice(-MAX_UNDO), doc: out.doc, future: [], sel, tag, at }
}

/** `{{name}}`, as Rust reads a variable. */
export const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g

/** The words a person sees, top to bottom (for the rail's draft card; Rust's `words` is the one that counts). */
export function docWords(doc: CardDoc): string {
  const out: string[] = []
  const walk = (blocks: readonly Block[]): void => {
    for (const block of blocks) {
      if (block.type === 'markdown' || block.type === 'note') out.push(block.text)
      else if (block.type === 'fields') out.push(...block.fields.map((field) => `${field.key}：${field.value}`)) // i18n-ignore: Rust's own join
      else if (block.type === 'columns') block.columns.forEach((column) => walk(column.blocks))
    }
  }
  walk(doc.blocks)
  return out.filter((line) => line.trim() !== '').join('\n')
}
