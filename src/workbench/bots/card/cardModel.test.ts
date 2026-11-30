import { describe, expect, it } from 'vitest'

import type { Block, CardDoc } from './cardApi'
import { allBlocks, COALESCE_MS, countBlocks, emptyDoc, MAX_UNDO, reduce, startHistory, type Action, type History } from './cardModel'

const md = (id: string, text = id): Block => ({ type: 'markdown', id, text, align: 'left' })
const doc = (...blocks: Block[]): CardDoc => ({ ...emptyDoc(), header: { title: 'T', subtitle: '', color: 'blue', tags: [] }, blocks })
const run = (state: History, ...actions: Action[]): History => actions.reduce(reduce, state)
const ids = (state: History): unknown[] => state.doc.blocks.map((block) => (block.type === 'columns' ? block.columns.map((column) => column.blocks.map((one) => one.id)) : block.id))

describe('card model', () => {
  it('inserts a palette block at the end, before / after a block, and into a column; new ids are unique', () => {
    let s = startHistory(doc(md('a'), md('b')))
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'divider' }, spot: { end: true } })
    expect(s.doc.blocks.map((b) => b.type)).toEqual(['markdown', 'markdown', 'divider'])
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'note' }, spot: { id: 'b', where: 'before' } })
    expect(s.doc.blocks.map((b) => b.type)).toEqual(['markdown', 'note', 'markdown', 'divider'])
    expect(s.sel).toBe(s.doc.blocks[1]!.id)
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'columns' }, spot: { id: 'a', where: 'after' } })
    const cols = s.doc.blocks[1]!
    expect(cols.type).toBe('columns')
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'fields' }, spot: { column: { id: cols.id, index: 1 } } })
    const all = allBlocks(s.doc.blocks).map((b) => b.id)
    expect(new Set(all).size).toBe(all.length)
    expect(all.every((id) => /^[A-Za-z0-9_-]{1,32}$/.test(id))).toBe(true)
  })

  it('palette add (keyboard) goes after the selected block, or at the end', () => {
    let s = startHistory(doc(md('a'), md('b')))
    s = run(s, { type: 'add', block: 'note' })
    expect(s.doc.blocks[2]!.type).toBe('note')
    s = run(s, { type: 'select', id: 'a' }, { type: 'add', block: 'divider' })
    expect(s.doc.blocks.map((b) => b.type)).toEqual(['markdown', 'divider', 'markdown', 'note'])
  })

  it('moves: reorder, into a column and out of it; never onto itself', () => {
    let s = startHistory(doc(md('a'), md('b'), md('c')))
    s = run(s, { type: 'drop', source: { kind: 'move', id: 'c' }, spot: { id: 'a', where: 'before' } })
    expect(ids(s)).toEqual(['c', 'a', 'b'])
    s = run(s, { type: 'move', id: 'c', by: 1 })
    expect(ids(s)).toEqual(['a', 'c', 'b'])
    expect(run(s, { type: 'move', id: 'a', by: -1 })).toBe(s)
    s = run(s, { type: 'drop', source: { kind: 'move', id: 'b' }, spot: { id: 'a', where: 'right' } })
    expect(ids(s)).toEqual([[['a'], ['b']], 'c'])
    s = run(s, { type: 'drop', source: { kind: 'move', id: 'c' }, spot: { id: 'b', where: 'after' } })
    expect(ids(s)).toEqual([[['a'], ['b', 'c']]])
    s = run(s, { type: 'out', id: 'c' })
    expect(ids(s)).toEqual([[['a'], ['b']], 'c'])
    expect(run(s, { type: 'drop', source: { kind: 'move', id: 'c' }, spot: { id: 'c', where: 'after' } })).toBe(s)
  })

  it('makes columns on a side drop, widens to at most 4, never puts 分栏 inside 分栏', () => {
    let s = startHistory(doc(md('a'), md('x')))
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'note' }, spot: { id: 'a', where: 'left' } })
    const cols = s.doc.blocks[0]!
    expect(cols.type === 'columns' && cols.columns.map((c) => c.blocks[0]!.type)).toEqual(['note', 'markdown'])
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'divider' }, spot: { id: 'a', where: 'right' } })
    s = run(s, { type: 'drop', source: { kind: 'new', type: 'divider' }, spot: { id: cols.id, where: 'right' } })
    const four = s.doc.blocks[0]!
    expect(four.type === 'columns' && four.columns.length).toBe(4)
    expect(run(s, { type: 'drop', source: { kind: 'new', type: 'note' }, spot: { id: 'a', where: 'left' } })).toBe(s)
    // A 分栏 dropped on a column's block lands next to its 分栏 instead; on a side or in a column it cannot land.
    expect(run(s, { type: 'drop', source: { kind: 'new', type: 'columns' }, spot: { id: 'x', where: 'right' } })).toBe(s)
    expect(run(s, { type: 'drop', source: { kind: 'new', type: 'columns' }, spot: { column: { id: cols.id, index: 0 } } })).toBe(s)
    const next = run(s, { type: 'drop', source: { kind: 'new', type: 'columns' }, spot: { id: 'a', where: 'after' } })
    expect(next.doc.blocks.map((b) => b.type)).toEqual(['columns', 'columns', 'markdown'])
  })

  it('column widths: two columns only 1:2 / 1:1 / 2:1, three or four share equally; fewer columns keep their words', () => {
    let s = startHistory(doc(md('a')))
    s = run(s, { type: 'split', id: 'a' })
    const id = s.doc.blocks[0]!.id
    const weights = (): unknown => { const c = s.doc.blocks[0]!; return c.type === 'columns' && c.columns.map((one) => one.weight) }
    s = run(s, { type: 'weights', id, weights: [2, 1] })
    expect(weights()).toEqual([2, 1])
    expect(run(s, { type: 'weights', id, weights: [3, 1] })).toBe(s)
    s = run(s, { type: 'columnCount', id, n: 4 })
    expect(weights()).toEqual([1, 1, 1, 1])
    expect(run(s, { type: 'weights', id, weights: [2, 1, 1, 1] })).toBe(s)
    s = run(s, { type: 'columnCount', id, n: 2 })
    const cols = s.doc.blocks[0]!
    expect(cols.type === 'columns' && cols.columns[1]!.blocks.length).toBe(3)
    expect(weights()).toEqual([1, 1])
    s = run(s, { type: 'weights', id, weights: [1, 2] }, { type: 'drop', source: { kind: 'new', type: 'divider' }, spot: { id, where: 'right' } })
    expect(weights()).toEqual([1, 1, 1])
    s = run(s, { type: 'unwrap', id })
    expect(s.doc.blocks.length).toBe(5)
  })

  it('duplicates with new ids (columns too) and deletes', () => {
    let s = startHistory(doc(md('a')))
    s = run(s, { type: 'split', id: 'a' })
    const id = s.doc.blocks[0]!.id
    s = run(s, { type: 'duplicate', id })
    expect(s.doc.blocks.length).toBe(2)
    const all = allBlocks(s.doc.blocks).map((b) => b.id)
    expect(new Set(all).size).toBe(6)
    expect(s.sel).toBe(s.doc.blocks[1]!.id)
    s = run(s, { type: 'delete', id: s.sel! })
    expect(s.doc.blocks.length).toBe(1)
    expect(s.sel).toBeNull()
  })

  it('undo / redo, a new edit clears redo, at most 50 steps', () => {
    let s = startHistory(doc(md('a')))
    s = run(s, { type: 'add', block: 'divider' }, { type: 'add', block: 'note' })
    s = run(s, { type: 'undo' })
    expect(s.doc.blocks.length).toBe(2)
    s = run(s, { type: 'undo' }, { type: 'undo' })
    expect(s.doc.blocks.length).toBe(1)
    s = run(s, { type: 'redo' })
    expect(s.doc.blocks.length).toBe(2)
    s = run(s, { type: 'settings', patch: { wide: false } })
    expect(s.future).toEqual([])
    for (let n = 0; n < 70; n++) s = run(s, { type: 'header', patch: { title: `t${n}` } })
    expect(s.past.length).toBe(MAX_UNDO)
  })

  it('typing into one field is one step; another field or a pause is a new one', () => {
    let s = startHistory(doc(md('a', '')))
    s = run(s, { type: 'patch', id: 'a', patch: { text: 'h' }, tag: 'a.text', at: 1000 }, { type: 'patch', id: 'a', patch: { text: 'he' }, tag: 'a.text', at: 1200 }, { type: 'patch', id: 'a', patch: { text: 'hey' }, tag: 'a.text', at: 1500 })
    expect(s.past.length).toBe(1)
    s = run(s, { type: 'patch', id: 'a', patch: { text: 'hey!' }, tag: 'a.text', at: 1500 + COALESCE_MS + 1 })
    expect(s.past.length).toBe(2)
    s = run(s, { type: 'header', patch: { title: 'x' }, tag: 'title', at: 2600 })
    expect(s.past.length).toBe(3)
    s = run(s, { type: 'undo' }, { type: 'undo' })
    const first = s.doc.blocks[0]!
    expect(first.type === 'markdown' && first.text).toBe('hey')
  })

  it('limits: 50 blocks, 3 tags, 10 fields, 5 buttons', () => {
    let s = startHistory(doc(...Array.from({ length: 50 }, (_, n) => md(`m${n}`))))
    expect(countBlocks(s.doc)).toBe(50)
    expect(run(s, { type: 'add', block: 'note' })).toBe(s)
    expect(run(s, { type: 'duplicate', id: 'm1' })).toBe(s)
    expect(run(s, { type: 'split', id: 'm1' })).toBe(s)
    s = startHistory(doc({ type: 'fields', id: 'f', fields: [], short: true }, { type: 'buttons', id: 'b', buttons: [] }))
    const tag = { text: 't', color: 'blue' as const }
    expect(run(s, { type: 'header', patch: { tags: [tag, tag, tag, tag] } })).toBe(s)
    expect(run(s, { type: 'patch', id: 'f', patch: { fields: Array.from({ length: 11 }, () => ({ key: 'k', value: 'v' })) } })).toBe(s)
    expect(run(s, { type: 'patch', id: 'b', patch: { buttons: Array.from({ length: 6 }, () => ({ text: 'k', url: 'https://x.example.invalid', style: 'default' as const })) } })).toBe(s)
  })

  it('load is an undoable step', () => {
    let s = startHistory(doc(md('a')))
    s = run(s, { type: 'load', doc: doc(md('x'), md('y')) })
    expect(s.doc.blocks.map((b) => b.id)).toEqual(['x', 'y'])
    s = run(s, { type: 'undo' })
    expect(s.doc.blocks.map((b) => b.id)).toEqual(['a'])
    s = run(s, { type: 'redo' })
    expect(s.doc.blocks.map((b) => b.id)).toEqual(['x', 'y'])
  })
})
