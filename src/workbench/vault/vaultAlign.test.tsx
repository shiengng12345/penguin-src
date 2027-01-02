// The side-by-side views kept level (owner, 2026-12-06): filler rows where one side lacks lines (blank or striped,
// remembered), folds on both sides together, the two panes scrolling as one, and the pinned search (⌘F).
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { foldable, foldEffect } from '@codemirror/language'
import { EditorView } from '@codemirror/view'

const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => storageAtStart(cmd)) }))

import { deletePersistedValue, getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { JsonDiff, MERGED_KEY } from '../components/json/JsonDiff'
import { FILL_KEY } from '../components/json/JsonParts'
import { itemNames } from '../components/json/jsonLines'
import { findAll } from '../components/page/codeEditorBase'
import { FLASH_MS } from './JsonView'
import { alignLines, END, fillersOf, syncScroll } from './sideBySide'
import { VaultReview, VaultSheet } from './VaultReview'
import { changedOnly, diffMarks, fieldDiff, pretty, type Fields } from './vaultJson'
import { setLanguage } from '../lib/i18n'

// Fake values: a key added inside a block, one changed, one removed, one added at the end (as the owner's case).
const BEFORE = {
  AB_CONFIG_ENABLED: 'false',
  AB_CONFIG_RULES: { AB_THRESHOLD: '0', AB_THRESHOLD_PROMO: '0' },
  CACHE_TTL: '300000',
  GONE: 'x',
  CHAT: { ENABLED: true, MAX_ROOMS: 20 },
}
const AFTER = {
  AB_CONFIG_ENABLED: 'false',
  AB_CONFIG_RULES: { AB_THRESHOLD: '0', AB_THRESHOLD_PROMO: '0', test: '' },
  CACHE_TTL: '600000',
  CHAT: { ENABLED: true, MAX_ROOMS: 20 },
  NEW_ONE: 'y',
}
const place = { site: 'CP', env: 'QAT' }

/** A pane as drawn, top to bottom: each line's text, or null for each filler row. */
function drawn(testId: string): Array<string | null> {
  const content = screen.getByTestId(testId).querySelector('.cm-content')!
  return [...content.children].flatMap((child) => {
    const fill = (child as HTMLElement).dataset.fill
    return fill !== undefined ? Array.from({ length: Number(fill) }, () => null) : [child.textContent ?? '']
  })
}
const viewOf = (testId: string): EditorView => EditorView.findFromDOM(screen.getByTestId(testId).querySelector('.cm-editor') as HTMLElement)!
const reviewOf = (before: Fields, after: Fields) => <VaultReview place={place} caps={null} mount="kv" path="app/qat" before={before} after={after} baseVersion={23} onSaved={() => undefined} onBack={() => undefined} onDiscard={() => undefined} />
const review = () => render(reviewOf(BEFORE, AFTER))
const compareOf = (left: Fields, right: Fields) => <JsonDiff left={left as never} right={right as never} heads={[<span key="l">L</span>, <span key="r">R</span>]} title="Compare" />
/** The two panes as drawn, row by row: each side's line (its text and colour) or null for a filler. */
function drawnRows(): Array<[{ text: string; mark: string | null } | null, { text: string; mark: string | null } | null]> {
  const side = (testId: string) => [...screen.getByTestId(testId).querySelector('.cm-content')!.children].flatMap((child) => {
    const el = child as HTMLElement
    return el.dataset.fill !== undefined ? Array.from({ length: Number(el.dataset.fill) }, () => null) : [{ text: (el.textContent ?? '').trim(), mark: el.dataset.mark ?? null }]
  })
  const left = side('vault-review-left')
  const right = side('vault-review-right')
  expect(left.length).toBe(right.length)
  return left.map((line, i) => [line, right[i]!])
}
const keyOf = (text: string | undefined): string | null => /^"([^"]+)":/.exec(text ?? '')?.[1] ?? null
/** Every row holding a field on both sides holds the same field, and every field both sides have stands on one row. */
function fieldsLevel(rows: ReturnType<typeof drawnRows>): void {
  const where = { L: new Map<string, number>(), R: new Map<string, number>() }
  rows.forEach(([l, r], i) => {
    if (l && r && keyOf(l.text) && keyOf(r.text)) expect(keyOf(l.text), `row ${i}`).toBe(keyOf(r.text))
    if (keyOf(l?.text)) where.L.set(keyOf(l!.text)!, i)
    if (keyOf(r?.text)) where.R.set(keyOf(r!.text)!, i)
  })
  for (const [key, row] of where.L) if (where.R.has(key)) expect(where.R.get(key), key).toBe(row)
}
const cmdF = (target: Element = document.body): boolean => !fireEvent.keyDown(target, { key: 'f', metaKey: true })

beforeEach(() => { deletePersistedValue(FILL_KEY); deletePersistedValue(MERGED_KEY) })

describe('lines aligned', () => {
  it('pairs equal lines, puts a side-only line across a filler and keeps every later line level', () => {
    const left = pretty(BEFORE)
    const right = pretty(AFTER)
    const rows = alignLines(left, right)
    const fills = fillersOf(rows, { L: new Set(), R: new Set() })
    const total = (side: 'L' | 'R', text: string) => text.split('\n').length + [...fills[side].values()].reduce((a, b) => a + b, 0)
    expect(total('L', left)).toBe(rows.length)
    expect(total('R', right)).toBe(rows.length)
    const l = left.split('\n')
    const r = right.split('\n')
    // "test" only on the right: a filler on the left at its row, and the closing brace after it level on both sides.
    const testRow = rows.findIndex((row) => row.r !== undefined && r[row.r - 1]!.includes('"test"'))
    expect(rows[testRow]!.l).toBeUndefined()
    expect(l[rows[testRow + 1]!.l! - 1]).toBe(r[rows[testRow + 1]!.r! - 1])
    // Every equal line sits on one row.
    for (const row of rows) if (row.l !== undefined && row.r !== undefined && l[row.l - 1] === r[row.r - 1]) expect(l[row.l - 1]).toBe(r[row.r - 1])
    expect(rows.filter((row) => row.l && row.r && l[row.l - 1]!.includes('MAX_ROOMS'))).toHaveLength(1)
    // The line only the right has at the end: a filler after the left's last line.
    expect(fills.L.get(END)).toBeUndefined()
    expect(alignLines('a\nb', 'a\nb\nc').at(-1)).toEqual({ r: 3 })
    expect(fillersOf(alignLines('a\nb', 'a\nb\nc'), { L: new Set(), R: new Set() }).L.get(END)).toBe(1)
  })

  it('stands a changed field across from itself, and a field one side lacks across a filler, never beside another field', () => {
    const rowsOf = (before: Fields, after: Fields) => {
      const l = pretty(before).split('\n')
      const r = pretty(after).split('\n')
      return alignLines(pretty(before), pretty(after)).map((row) => [row.l && l[row.l - 1]!.trim(), row.r && r[row.r - 1]!.trim()])
    }
    // A key removed, or one added, just before a changed one: the changed one stays level with itself.
    expect(rowsOf({ A: '1', B: '2' }, { B: '3' })).toEqual([['{', '{'], ['"A": "1",', undefined], ['"B": "2"', '"B": "3"'], ['}', '}']])
    expect(rowsOf({ B: '2' }, { A: '1', B: '3' })).toEqual([['{', '{'], [undefined, '"A": "1",'], ['"B": "2"', '"B": "3"'], ['}', '}']])
    // The owner's case: a key put at the end of a block (the line before it gains a comma), a removed key next to a
    // changed one, and a key added at the end (the block before it gains a comma).
    const rows = rowsOf(BEFORE, AFTER)
    expect(rows).toContainEqual(['"AB_THRESHOLD_PROMO": "0"', '"AB_THRESHOLD_PROMO": "0",'])
    expect(rows).toContainEqual([undefined, '"test": ""'])
    expect(rows).toContainEqual(['"CACHE_TTL": "300000",', '"CACHE_TTL": "600000",'])
    expect(rows).toContainEqual(['"GONE": "x",', undefined])
    expect(rows).toContainEqual(['}', '},'])
    expect(rows).toContainEqual([undefined, '"NEW_ONE": "y"'])
  })

  it('lines up a large secret (3,000 keys, one removed near the top, one added near the bottom) quickly and exactly', () => {
    const keys = Array.from({ length: 3000 }, (_, i) => `KEY_${String(i).padStart(4, '0')}`)
    const before = Object.fromEntries(keys.map((key) => [key, 'value']))
    const after = Object.fromEntries(keys.flatMap((key) => (key === 'KEY_0005' ? [] : key === 'KEY_2990' ? [[key, 'value'], ['ADDED', 'new']] : [[key, key === 'KEY_1500' ? 'changed' : 'value']])))
    const l = pretty(before).split('\n')
    const r = pretty(after).split('\n')
    const started = performance.now()
    const rows = alignLines(pretty(before), pretty(after))
    expect(performance.now() - started).toBeLessThan(1000)
    const where = { L: new Map<string, number>(), R: new Map<string, number>() }
    rows.forEach((row, i) => {
      if (row.l !== undefined && keyOf(l[row.l - 1]!.trim())) where.L.set(keyOf(l[row.l - 1]!.trim())!, i)
      if (row.r !== undefined && keyOf(r[row.r - 1]!.trim())) where.R.set(keyOf(r[row.r - 1]!.trim())!, i)
    })
    for (const key of keys) if (key !== 'KEY_0005') expect(where.R.get(key), key).toBe(where.L.get(key))
    expect(rows[where.L.get('KEY_0005')!]!.r).toBeUndefined()
    expect(rows[where.R.get('ADDED')!]!.l).toBeUndefined()
    expect(rows).toHaveLength(r.length + 1)
  })

  it('stands each entry of a list across from the one the diff paired it with: no identical line tinted, in 3,000 random edits of lists of entries (recheck K2), and 3,000 of more edits', () => {
    // The review's rows and colours (useSideBySide): the diff's marks, then a line only one side has is added or removed.
    const bad = (before: Fields, after: Fields): string[] => {
      const [l, r] = [pretty(before).split('\n'), pretty(after).split('\n')]
      const rows = alignLines(pretty(before), pretty(after), itemNames(before as never, after as never))
      const marks = diffMarks(before, after)
      const mark = { L: new Map(marks.left), R: new Map(marks.right) }
      for (const row of rows) if (row.l === undefined) mark.R.set(row.r!, 'added'); else if (row.r === undefined) mark.L.set(row.l, 'removed')
      const bare = (line: string) => line.trim().replace(/,$/, '')
      // Each side's lines all drawn, in order.
      expect(rows.flatMap((row) => (row.l === undefined ? [] : [row.l]))).toEqual(l.map((_, i) => i + 1))
      expect(rows.flatMap((row) => (row.r === undefined ? [] : [row.r]))).toEqual(r.map((_, i) => i + 1))
      return rows.flatMap((row) => (row.l !== undefined && row.r !== undefined && bare(l[row.l - 1]!) === bare(r[row.r - 1]!) && !/^[{}[\]]$/.test(bare(l[row.l - 1]!)) && (mark.L.has(row.l) || mark.R.has(row.r)) ? [`${l[row.l - 1]!.trim()} | ${r[row.r - 1]!.trim()}`] : []))
    }
    const o = (host: string, port: number) => ({ host: `${host}.example.net`, port })
    // The owner's complaint, and its mirror.
    expect(bad({ B: [o('a', 1), o('b', 1), o('c', 1), o('d', 1)] }, { B: [o('n', 1), o('a', 1), o('b', 2), o('c', 1), o('d', 1)] })).toEqual([])
    expect(bad({ B: [o('a', 1), o('b', 1), o('c', 1)] }, { B: [o('b', 1), o('c', 2)] })).toEqual([])
    // Random lists of entries and words; 1 to 3 edits: put in (an entry or a word), take out, change (a port or a word).
    let seed = 7
    const random = (n: number): number => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n }
    // `wordy`: mostly words around an entry or two, 2 to 6 edits, no entry put in (below).
    const edited = (k: number, wordy: boolean): [Fields, Fields] => {
      const base: unknown[] = wordy
        ? Array.from({ length: 2 + random(7) }, (_, i) => (random(3) === 0 ? o(`h${i}`, 1) : `v${i}`))
        : Array.from({ length: 1 + random(8) }, (_, i) => (random(3) === 0 ? `v${i}` : o(`h${i}`, 1 + random(2))))
      const next = [...base]
      for (let e = wordy ? 2 + random(5) : 1 + random(3); e > 0; e -= 1) {
        const kind = random(wordy ? 3 : 4)
        const at = random(next.length + 1)
        if (kind === 0) next.splice(at, 0, wordy || random(2) ? `new${k}-${e}` : o(`n${k}-${e}`, 1 + random(2)))
        else if (kind === 1 && next.length > 0) next.splice(Math.min(at, next.length - 1), 1)
        else if (next.length > 0) {
          const i = Math.min(at, next.length - 1)
          const one = next[i]
          next[i] = typeof one === 'string' ? `${one}x` : { ...(one as object), port: 9 }
        }
      }
      return [{ B: base }, { B: next }]
    }
    // The changes-only view colours what the header counts: a removed item and an added one at one place are never one
    // change (RECHECK-KP2 N1). Words removed and added after a shift (an entry standing across, items taken out before
    // them) make such places: 3,000 more cases of them (268 disagreed before the fix).
    const counts = (diff: ReturnType<typeof fieldDiff>) => [diff.changed.length, diff.added.length, diff.removed.length].join('/')
    const found: string[] = []
    for (let k = 0; k < 6000; k += 1) {
      const [before, after] = edited(k, k >= 3000)
      for (const line of bad(before, after)) found.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}: ${line}`)
      const view = changedOnly(before, after)
      if (counts(fieldDiff(view.before, view.after)) !== counts(fieldDiff(before, after))) found.push(`${JSON.stringify(before)} -> ${JSON.stringify(after)}: changes-only view ${JSON.stringify(view)}`)
    }
    expect(found).toEqual([])
  })

  it('draws the owner\'s case so in the review: the new host alone on the right, b\'s port across from itself, nothing else tinted (recheck K2)', () => {
    const o = (host: string, port: number) => ({ host: `${host}.example.net`, port })
    render(reviewOf({ B: [o('a', 1), o('b', 1), o('c', 1)] }, { B: [o('n', 1), o('a', 1), o('b', 2), o('c', 1)] }))
    const rows = drawnRows()
    expect(rows.filter(([l, r]) => l?.mark || r?.mark).map(([l, r]) => [l && `${l.mark} ${l.text}`, r && `${r.mark} ${r.text}`])).toEqual([
      [null, 'added {'], [null, 'added "host": "n.example.net",'], [null, 'added "port": 1'], [null, 'added },'],
      ['changed "port": 1', 'changed "port": 2'],
    ])
    expect(rows.map(([l, r]) => [l?.text ?? null, r?.text ?? null])).toContainEqual(['"host": "b.example.net",', '"host": "b.example.net",'])
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1 changed.*1 added.*0 removed/)
  })

  it('colours a line only one side has as added or removed, a line put into a changed block too', () => {
    review()
    const rows = drawnRows()
    const row = (key: string) => rows.find(([l, r]) => keyOf(l?.text) === key || keyOf(r?.text) === key)!
    expect(row('test')[0]).toBeNull()
    expect(row('test')[1]!.mark).toBe('added')
    expect(row('GONE')[0]!.mark).toBe('removed')
    expect(row('GONE')[1]).toBeNull()
    expect(row('NEW_ONE')[1]!.mark).toBe('added')
    expect(row('CACHE_TTL').map((one) => one?.mark)).toEqual(['changed', 'changed'])
  })

  it('keeps every field level in the changes-only view too, a block that changed inside shown with only what changed in it', () => {
    review()
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    const rows = drawnRows()
    fieldsLevel(rows)
    const row = (key: string) => rows.find(([l, r]) => keyOf(l?.text) === key || keyOf(r?.text) === key)!
    expect(row('AB_CONFIG_RULES').map((one) => keyOf(one?.text))).toEqual(['AB_CONFIG_RULES', 'AB_CONFIG_RULES'])
    // Its unchanged keys are left out (owner, 2026-12-24); the key put into it stands across a filler.
    expect(rows.some(([l, r]) => keyOf(l?.text) === 'AB_THRESHOLD_PROMO' || keyOf(r?.text) === 'AB_THRESHOLD_PROMO')).toBe(false)
    expect(row('test')[0]).toBeNull()
    expect(row('CACHE_TTL').map((one) => keyOf(one?.text))).toEqual(['CACHE_TTL', 'CACHE_TTL'])
    expect(row('GONE')[1]).toBeNull()
    expect(row('NEW_ONE')[0]).toBeNull()
  })

  it('the owner\'s case: one line changed in a 26-key block is the one line marked, its differing characters lit, and alone in the changes-only view', () => {
    const endpoints = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`SERVICE_${String.fromCharCode(65 + i)}`, `https://svc-${i}.example.net/api/v1/endpoint-${i}`]))
    const before = { APP_NAME: 'demo', SERVICE_ENDPOINTS: endpoints, TIMEOUT_MS: 3000 }
    const after = { ...before, SERVICE_ENDPOINTS: { ...endpoints, SERVICE_H: 'https://svc-7.example.net/api/v2/endpoint-7' } }
    render(reviewOf(before, after))
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/1 changed.*0 added.*0 removed/)
    const marked = drawnRows().filter(([l, r]) => l?.mark || r?.mark)
    expect(marked).toEqual([[{ text: '"SERVICE_H": "https://svc-7.example.net/api/v1/endpoint-7",', mark: 'changed' }, { text: '"SERVICE_H": "https://svc-7.example.net/api/v2/endpoint-7",', mark: 'changed' }]])
    const chars = (testId: string) => [...screen.getByTestId(testId).querySelectorAll('[data-char="changed"]')].map((el) => el.textContent)
    expect(chars('vault-review-left')).toEqual(['1'])
    expect(chars('vault-review-right')).toEqual(['2'])
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    expect(drawnRows().map(([l, r]) => [l?.text, r?.text])).toEqual([['{', '{'], ['"SERVICE_ENDPOINTS": {', '"SERVICE_ENDPOINTS": {'],
      ['"SERVICE_H": "https://svc-7.example.net/api/v1/endpoint-7"', '"SERVICE_H": "https://svc-7.example.net/api/v2/endpoint-7"'], ['}', '}'], ['}', '}']])
    expect(chars('vault-review-right')).toEqual(['2'])
  })

  it('brings the first real change into view when it opens, not a key that only moved, sideways to its lit characters (nits N2, N3)', () => {
    const keys = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`K${String(i).padStart(2, '0')}`, `value-${i}`]))
    const before = { MOVED: 'm', ...keys, LAST: 'https://last.example.net/api?retries=2' }
    const after = { ...keys, MOVED: 'm', LAST: 'https://last.example.net/api?retries=5' }
    const scrolls = vi.spyOn(EditorView, 'scrollIntoView')
    render(reviewOf(before, after))
    // The key that only moved stands across a filler, tinted, above the change.
    const rows = drawnRows()
    expect(rows.findIndex(([l, r]) => Boolean(l?.mark || r?.mark))).toBe(rows.findIndex(([l]) => keyOf(l?.text) === 'MOVED'))
    const call = scrolls.mock.calls.find(([, options]) => options?.xMargin === 48)
    scrolls.mockRestore()
    expect(call).toBeDefined()
    const range = call![0] as { from: number; to: number }
    const text = pretty(after)
    const at = text.split('\n').findIndex((line) => line.includes('"LAST"'))
    const lineStart = text.split('\n').slice(0, at).join('\n').length + 1
    // On LAST's line, over the one differing character (2 -> 5).
    expect(text.slice(range.from, range.to)).toBe('5')
    expect(range.from).toBeGreaterThan(lineStart)
  })

  it('keeps room for the sideways bar under both panes, its line numbers painted over text scrolled sideways, and its text out of the phone-size rule', () => {
    review()
    for (const id of ['vault-review-left', 'vault-review-right']) {
      const host = screen.getByTestId(id)
      expect(host).toHaveClass('pg-json-view', '[&_.cm-scroller]:overflow-x-scroll!', '[&_.cm-gutters]:bg-card!')
    }
  })

  it('draws both review panes with as many rows, the same lines level, and each side its own line numbers', () => {
    review()
    const left = drawn('vault-review-left')
    const right = drawn('vault-review-right')
    expect(left.length).toBe(right.length)
    left.forEach((line, i) => { if (line !== null && right[i] !== null && line.includes('MAX_ROOMS')) expect(right[i]).toContain('MAX_ROOMS') })
    const testAt = right.findIndex((line) => line?.includes('"test"'))
    expect(left[testAt]).toBeNull()
    expect(left[testAt + 1]).toBe(right[testAt + 1])
    // Filler rows have no number: the gutter counts each side's real lines.
    const numbers = (testId: string) => [...screen.getByTestId(testId).querySelectorAll('.cm-lineNumbers .cm-gutterElement')].map((el) => el.textContent).filter((text) => /^\d+$/.test(text ?? ''))
    expect(numbers('vault-review-left').at(-1)).toBe(String(pretty(BEFORE).split('\n').length))
    expect(numbers('vault-review-right').at(-1)).toBe(String(pretty(AFTER).split('\n').length))
  })

  it('has one filler look for every view on screen: switched in the review, the compare behind it switches too', () => {
    render(<>{compareOf(BEFORE, AFTER)}{reviewOf(BEFORE, AFTER)}</>)
    const gaps = () => [...document.querySelectorAll('[data-testid^="diff-gap-"]')]
    expect(gaps().length).toBeGreaterThan(0)
    expect(gaps().every((el) => el.classList.contains('vc-hatch'))).toBe(true)
    fireEvent.click(within(screen.getByTestId('vault-review')).getByTestId('fill-toggle'))
    expect(gaps().every((el) => el.classList.contains('vc-blank') && !el.classList.contains('vc-hatch'))).toBe(true)
    expect(within(screen.getByTestId('json-diff')).getByTestId('fill-toggle')).toHaveAttribute('aria-pressed', 'false')
  })

  it('switches the filler look between blank (A) and striped (B), and remembers it', () => {
    const { unmount } = review()
    const fills = () => [...screen.getByTestId('vault-review-left').querySelectorAll<HTMLElement>('[data-fill]')]
    expect(fills().length).toBeGreaterThan(0)
    expect(fills().every((el) => el.classList.contains('pg-ops-line-fill-hatch'))).toBe(true)
    const toggle = screen.getByTestId('fill-toggle')
    expect(toggle).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(toggle)
    expect(toggle).toHaveAttribute('aria-pressed', 'false')
    expect(fills().some((el) => el.classList.contains('pg-ops-line-fill-hatch'))).toBe(false)
    expect(getPersistedValue(FILL_KEY)).toBe('blank')
    unmount()
    review()
    expect(screen.getByTestId('fill-toggle')).toHaveAttribute('aria-pressed', 'false')
    expect(fills().every((el) => !el.classList.contains('pg-ops-line-fill-hatch'))).toBe(true)
  })

  it('folds a block on both sides together and stays level', () => {
    review()
    const left = viewOf('vault-review-left')
    const right = viewOf('vault-review-right')
    const line = left.state.doc.line(3) // "AB_CONFIG_RULES": {
    expect(line.text).toContain('AB_CONFIG_RULES')
    act(() => { left.dispatch({ effects: foldEffect.of(foldable(left.state, line.from, line.to)!) }) })
    expect(right.dom.querySelector('.cm-foldPlaceholder')).not.toBeNull()
    const l = drawn('vault-review-left')
    const r = drawn('vault-review-right')
    expect(l.length).toBe(r.length)
    expect(r.some((text) => text?.includes('"test"'))).toBe(false)
    expect(l.findIndex((text) => text?.includes('CACHE_TTL'))).toBe(r.findIndex((text) => text?.includes('CACHE_TTL')))
  })
})

describe('scrolling together', () => {
  it('moves the other pane both ways and sideways, without the echo moving the first back', () => {
    const a = document.createElement('div')
    const b = document.createElement('div')
    const stop = syncScroll(a, b)
    a.scrollTop = 120
    a.scrollLeft = 30
    a.dispatchEvent(new Event('scroll'))
    expect([b.scrollTop, b.scrollLeft]).toEqual([120, 30])
    // b's own event for that move is the echo: a is not touched (were b clamped, a would not be pulled back).
    a.scrollTop = 200
    b.dispatchEvent(new Event('scroll'))
    expect(a.scrollTop).toBe(200)
    b.scrollTop = 40
    b.dispatchEvent(new Event('scroll'))
    expect(a.scrollTop).toBe(40)
    stop()
    a.scrollTop = 5
    a.dispatchEvent(new Event('scroll'))
    expect(b.scrollTop).toBe(40)
  })

  it('copies only the way a pane moved: scrolling down leaves the other where it is sideways', () => {
    const a = document.createElement('div')
    const b = document.createElement('div')
    // a holds short lines only: it cannot go sideways (a browser keeps its scrollLeft at 0).
    Object.defineProperty(a, 'scrollLeft', { configurable: true, get: () => 0, set: () => undefined })
    const stop = syncScroll(a, b)
    b.scrollLeft = 500
    b.dispatchEvent(new Event('scroll'))
    a.scrollTop = 80
    a.dispatchEvent(new Event('scroll'))
    expect([b.scrollTop, b.scrollLeft]).toEqual([80, 500])
    stop()
  })

  it('scrolls the review panes as one', () => {
    review()
    const left = viewOf('vault-review-left').scrollDOM
    const right = viewOf('vault-review-right').scrollDOM
    left.scrollTop = 64
    left.dispatchEvent(new Event('scroll'))
    expect(right.scrollTop).toBe(64)
  })
})

describe('the key path line (owner, 2026-12-24, mock review-keypath)', () => {
  const endpoints = Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`SERVICE_${String.fromCharCode(65 + i)}`, `https://svc-${i}.example.net/api/v1/endpoint-${i}?retries=2`]))
  const before = { APP_NAME: 'demo', SERVICE_ENDPOINTS: endpoints, TIMEOUT_MS: 3000 }
  const retries5 = (...names: string[]) => ({ ...before, SERVICE_ENDPOINTS: { ...endpoints, ...Object.fromEntries(names.map((name) => [name, endpoints[name]!.replace('retries=2', 'retries=5')])) } })
  const H = Array.from({ length: 14 }, (_, i) => `node-${i + 1}.example.net`)
  const line = () => screen.queryByTestId('vault-review-keypath')
  const paths = () => within(line()!).getAllByRole('button')
  /** What each pane's search lights as its current match: the lit text and its line. */
  const here = (testId: string) => [...screen.getByTestId(testId).querySelectorAll('[data-found="here"]')].map((el) => [el.textContent, el.closest('.cm-line')!.textContent!.trim()])
  /** The rows a pane outlines as gone to. */
  const flashed = (testId: string) => [...screen.getByTestId(testId).querySelectorAll('.cm-line[data-flash]')].map((el) => [el.className.includes('pg-row-flash'), el.textContent!.trim()])

  it('a new secret (every change an addition) says Added, not Changed (final shot review)', () => {
    render(<VaultReview place={place} caps={null} mount="kv" path="app/qat" before={null} after={{ API_KEY: 'k', TIMEOUT_MS: 3000 } as Fields} baseVersion={0} onSaved={() => undefined} onBack={() => undefined} onDiscard={() => undefined} />)
    expect(line()!.textContent).toBe('Added: API_KEY, TIMEOUT_MS')
  })

  it('sits between the toolbar and the panes and names the one change in full, step by step', () => {
    render(reviewOf(before, retries5('SERVICE_H')))
    expect(screen.getByTestId('vault-diff-counts').nextElementSibling).toBe(line())
    expect(line()!.nextElementSibling).toBe(screen.getByTestId('vault-review-panes'))
    expect(line()!.textContent).toBe('Changed: SERVICE_ENDPOINTS›SERVICE_H')
    expect(paths()).toHaveLength(1)
    expect(paths()[0]).toHaveAttribute('title', 'Go to SERVICE_ENDPOINTS.SERVICE_H')
  })

  it('names two changes in full, of more the first two in the panes\' order and how many in all, in both languages', () => {
    const two = render(reviewOf(before, retries5('SERVICE_P', 'SERVICE_L')))
    expect(line()!.textContent).toBe('Changed: SERVICE_ENDPOINTS›SERVICE_L, SERVICE_ENDPOINTS›SERVICE_P')
    two.unmount()
    const four = render(reviewOf(before, retries5('SERVICE_W', 'SERVICE_P', 'SERVICE_S', 'SERVICE_L')))
    // English counts those not named, as the mock says it (RECHECK-KP K5); Chinese all of them, below.
    expect(line()!.textContent).toBe('Changed: SERVICE_ENDPOINTS›SERVICE_L, SERVICE_ENDPOINTS›SERVICE_P and 2 more')
    expect(paths()).toHaveLength(2)
    // A narrow sheet cuts the names, each its own, never the count (RECHECK-KP K7); in a name the steps before the last,
    // never the last: the key that changed (RECHECK-KP2 S2, two deep paths were cut to the same text).
    expect([line()!.className.includes('flex'), paths()[0]!.parentElement!.className.includes('flex'), ...paths().map((path) => /\bflex\b.*\bmin-w-0\b.*\boverflow-hidden\b/.test(path.className)),
      screen.getByTestId('vault-review-keypath-more').className.includes('shrink-0')]).toEqual([true, true, true, true, true])
    // The steps before the last in one box that gives way first, each cut; the last, longer than the button, keeps its end
    // behind a "…" (right to left, its text left to right), so two long keys that differ at the end read apart (RECHECK-KP3 n1).
    // The button lays the last step out first and wraps the box out of sight, one line high, once it is narrower than a
    // "›" and a first letter with its "…" for each step in it, and no step is cut narrower (RECHECK-KP4 n1: a bare 「›」
    // was left; RECHECK-KP5 n2: a bare first letter, as a cut keeps its first letter before any "…"), the second line a
    // gap below the button's padding so not a pixel of it shows; the text keeps its order.
    const steps = (el: Element): unknown[] => [...el.children].map((step) => [step.tagName, step.className || step.getAttribute('dir'), step.children.length > 0 ? steps(step) : step.textContent])
    const SEP = ['SPAN', 'shrink-0 px-1 font-sans text-muted-foreground', '›']
    expect(steps(paths()[0]!)).toEqual([['SPAN', 'flex min-w-0 max-w-max grow overflow-hidden', [['SPAN', 'truncate', 'SERVICE_ENDPOINTS'], SEP]],
      ['SPAN', 'order-first max-w-full shrink-0 truncate [direction:rtl]', [['BDI', 'ltr', 'SERVICE_L']]]])
    const head = paths()[0]!.firstElementChild as HTMLElement
    expect([head.style.flexBasis, (head.firstElementChild as HTMLElement).style.minWidth, ['h-[calc(1lh+2px)]', 'flex-row-reverse', 'flex-wrap', 'justify-end', 'gap-y-1'].every((name) => paths()[0]!.classList.contains(name))])
      .toEqual(['calc(1 * (2ch + 1em))', '2ch', true])
    four.unmount()
    // A key at the top has no steps before it: the last step alone.
    const top = render(reviewOf(before, { ...before, TIMEOUT_MS: 5000 }))
    expect(steps(paths()[0]!)).toEqual([['SPAN', 'order-first max-w-full shrink-0 truncate [direction:rtl]', [['BDI', 'ltr', 'TIMEOUT_MS']]]])
    top.unmount()
    setLanguage('zh', { remember: false })
    try {
      render(reviewOf(before, retries5('SERVICE_W', 'SERVICE_P', 'SERVICE_S', 'SERVICE_L')))
      expect(line()!.textContent).toBe('改了： SERVICE_ENDPOINTS›SERVICE_L、SERVICE_ENDPOINTS›SERVICE_P 等 4 处')
      expect(paths()[0]).toHaveAttribute('title', '跳到 SERVICE_ENDPOINTS.SERVICE_L')
    } finally {
      setLanguage('en', { remember: false })
    }
  })

  it('is not there when nothing changed, and writes a list item as its place', () => {
    const none = render(reviewOf(before, before))
    expect(line()).toBeNull()
    none.unmount()
    render(reviewOf({ B: H }, { B: [...H.slice(0, 6), 'node-new.example.net', ...H.slice(6)] }))
    expect(line()!.textContent).toBe('Added: B›[6]')
  })

  it('a name pressed brings that change into view on both sides, its whole row outlined for 1.4 s, what the search lit still lit, in either view (mock review-keypath, RECHECK-KP K4)', () => {
    const scrolls = vi.spyOn(EditorView, 'scrollIntoView')
    render(reviewOf(before, retries5('SERVICE_W', 'SERVICE_P', 'SERVICE_S', 'SERVICE_L')))
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'endpoint-3?' } })
    const lit = here('vault-review-left')
    expect(lit.map(([, text]) => text)).toEqual([expect.stringContaining('"SERVICE_D"')])
    scrolls.mockClear()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fireEvent.click(paths()[1]!)
      const place = '"SERVICE_P": "https://svc-15.example.net/api/v1/endpoint-15?retries=%",'
      expect(flashed('vault-review-left')).toEqual([[true, place.replace('%', '2')]])
      expect(flashed('vault-review-right')).toEqual([[true, place.replace('%', '5')]])
      // The search's marks stay (RECHECK-KP K6: they went dark while a jump was lit).
      expect(here('vault-review-left')).toEqual(lit)
      // Brought to the middle, once on each side.
      expect(scrolls.mock.calls.filter(([, options]) => options?.y === 'center')).toHaveLength(2)
      act(() => { vi.advanceTimersByTime(FLASH_MS) })
      expect([...flashed('vault-review-left'), ...flashed('vault-review-right')]).toEqual([])
    } finally {
      vi.useRealTimers()
      scrolls.mockRestore()
    }
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    fireEvent.click(paths()[0]!)
    expect(flashed('vault-review-left')).toEqual([[true, '"SERVICE_L": "https://svc-11.example.net/api/v1/endpoint-11?retries=2",']])
    expect(flashed('vault-review-right')).toEqual([[true, '"SERVICE_L": "https://svc-11.example.net/api/v1/endpoint-11?retries=5",']])
  })

  it('the outline is the mock\'s: 2 px of the accent inside the row, holding, then fading over 1.4 s; drawn without motion too', () => {
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    expect(css).toContain('.pg-row-flash::after { content: ""; position: absolute; inset: 0 calc(var(--pg-flash-right, 0) * 1px) 0 calc(var(--pg-flash-left, 0) * 1px); pointer-events: none; border: 2px solid var(--color-primary); }')
    expect(css).toContain('.pg-row-flash::after { animation: pg-row-flash 1.4s ease-out forwards; }')
    expect(css).toContain('@keyframes pg-row-flash { 0%, 55% { opacity: 1; } to { opacity: 0; } }')
    expect(FLASH_MS).toBe(1400)
  })

  it('draws the outline round the part of the row in sight, all four sides, also once the pane is scrolled sideways (mock review-keypath)', () => {
    // A pane 400 wide (its line numbers 40) over text 1200 wide, scrolled 300 to the right: 300 hidden on the left, 540 on
    // the right (px, unitless for motion.css's calc).
    let scrolled = 300
    const box = (left: number, right: number) => ({ left, right, top: 0, bottom: 20, width: right - left, height: 20, x: left, y: 0, toJSON: () => ({}) }) as DOMRect
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('cm-content')) return box(40 - scrolled, 1240 - scrolled)
      if (this.classList.contains('cm-scroller')) return box(0, 400)
      if (this.classList.contains('cm-gutters')) return box(0, 40)
      return box(0, 0)
    })
    const wide = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('cm-scroller') ? 400 : 0 })
    try {
      render(reviewOf(before, retries5('SERVICE_P')))
      fireEvent.click(paths()[0]!)
      const editor = screen.getByTestId('vault-review-right').querySelector<HTMLElement>('.cm-editor')!
      const insets = () => [editor.style.getPropertyValue('--pg-flash-left'), editor.style.getPropertyValue('--pg-flash-right')]
      expect(insets()).toEqual(['300', '540'])
      scrolled = 0
      fireEvent.scroll(editor.querySelector('.cm-scroller')!)
      expect(insets()).toEqual(['0', '840'])
    } finally {
      rect.mockRestore()
      wide.mockRestore()
    }
  })

  it('an item put into a list is gone to on the side that has it, in the changes-only view at its place there too', () => {
    render(reviewOf({ B: H }, { B: [...H.slice(0, 6), 'node-new.example.net', ...H.slice(6)] }))
    fireEvent.click(paths()[0]!)
    expect(flashed('vault-review-left')).toEqual([])
    expect(flashed('vault-review-right')).toEqual([[true, '"node-new.example.net",']])
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    fireEvent.click(paths()[0]!)
    expect(flashed('vault-review-right')).toEqual([[true, '"[6]": "node-new.example.net"']])
  })

  it('names an entry changed after one was put in before it by both its places, and goes to its own line on each side (recheck K2)', () => {
    const o = (host: string, port: number) => ({ host: `${host}.example.net`, port })
    render(reviewOf({ B: [o('a', 1), o('b', 1)] }, { B: [o('n', 1), o('a', 1), o('b', 2)] }))
    expect(line()!.textContent).toBe('Changed: B›[0], B›[1→2]›port')
    expect(paths()[1]).toHaveAttribute('title', 'Go to B[2].port')
    fireEvent.click(paths()[1]!)
    expect([flashed('vault-review-left'), flashed('vault-review-right')]).toEqual([[[true, '"port": 1']], [[true, '"port": 2']]])
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    fireEvent.click(paths()[1]!)
    expect([flashed('vault-review-left'), flashed('vault-review-right')]).toEqual([[[true, '"port": 1']], [[true, '"port": 2']]])
  })

  it('a removed item and an added one at one place: each named by its side in the line and the changes-only view, gone to there, the colours as the header counts (RECHECK-KP2 N1)', () => {
    const [before, after] = [{ B: ['b', 'x1', 'x2'] }, { B: ['a', 'b', 'y'] }]
    expect(changedOnly(before, after)).toEqual({ before: { B: { '[1]': 'x1', '[2]−': 'x2' } }, after: { B: { '[0]': 'a', '[2]+': 'y' } } })
    render(reviewOf(before, after))
    expect(screen.getByTestId('vault-diff-counts').textContent).toMatch(/0 changed.*2 added.*2 removed/)
    expect(line()!.textContent).toBe('Changed: B›[0], B›[2]+ and 2 more')
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    const marks = (side: 0 | 1) => drawnRows().flatMap((row) => (row[side]?.mark ? [row[side]!.mark] : [])).sort()
    expect([marks(0), marks(1)]).toEqual([['removed', 'removed'], ['added', 'added']])
    fireEvent.click(paths()[1]!)
    expect([flashed('vault-review-left'), flashed('vault-review-right')]).toEqual([[], [[true, '"[2]+": "y"']]])
  })

  it('leaves nothing of an outline behind once it is gone, or once another jump starts first (RECHECK-KP2 N4)', () => {
    render(reviewOf(before, retries5('SERVICE_W', 'SERVICE_P', 'SERVICE_S', 'SERVICE_L')))
    const editor = screen.getByTestId('vault-review-right').querySelector<HTMLElement>('.cm-editor')!
    const scroller = editor.querySelector<HTMLElement>('.cm-scroller')!
    const added = vi.spyOn(scroller, 'addEventListener')
    const removed = vi.spyOn(scroller, 'removeEventListener')
    // The outline's listeners: on scroll, passive.
    const listening = () => added.mock.calls.filter(([type, , options]) => type === 'scroll' && (options as AddEventListenerOptions | undefined)?.passive).map(([, fit]) => fit)
      .filter((fit) => !removed.mock.calls.some(([type, gone]) => type === 'scroll' && gone === fit))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      fireEvent.click(paths()[0]!)
      fireEvent.click(paths()[1]!)
      expect(listening()).toHaveLength(1)
      act(() => { vi.advanceTimersByTime(FLASH_MS) })
      expect(listening()).toHaveLength(0)
      expect([editor.style.getPropertyValue('--pg-flash-left'), editor.style.getPropertyValue('--pg-flash-right')]).toEqual(['', ''])
    } finally {
      vi.useRealTimers()
      added.mockRestore()
      removed.mockRestore()
    }
  })
})

describe('the pinned search', () => {
  it('finds on both sides, counts, steps with Enter / Shift+Enter and the arrows, and sits outside the scrolling text', () => {
    review()
    const input = screen.getByTestId('find-input') as HTMLInputElement
    expect(input).not.toHaveAttribute('placeholder')
    expect(input).toHaveAccessibleName('Search')
    expect(screen.getByTestId('find-bar').closest('.cm-scroller, .cm-editor')).toBeNull()
    // ⌘F anywhere in the review goes to it.
    fireEvent.keyDown(screen.getByTestId('vault-review-left'), { key: 'f', metaKey: true })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'threshold' } })
    const total = findAll(pretty(BEFORE), 'threshold').length + findAll(pretty(AFTER), 'threshold').length
    expect(total).toBe(4)
    expect(screen.getByTestId('find-count').textContent).toBe(`1/${total}`)
    const lit = () => document.querySelectorAll('[data-found]').length
    expect(lit()).toBe(total)
    expect(document.querySelectorAll('[data-found="here"]')).toHaveLength(1)
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('find-count').textContent).toBe(`2/${total}`)
    // Row order: the left's first match, then the right's on the same row.
    expect(screen.getByTestId('vault-review-right').querySelector('[data-found="here"]')).not.toBeNull()
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByTestId('find-count').textContent).toBe(`${total}/${total}`)
    fireEvent.click(screen.getByRole('button', { name: /Next match/ }))
    expect(screen.getByTestId('find-count').textContent).toBe(`1/${total}`)
    fireEvent.change(input, { target: { value: 'nowhere-at-all' } })
    expect(screen.getByTestId('find-count').textContent).toBe('0/0')
    expect(lit()).toBe(0)
  })
})

describe('⌘F and Escape', () => {
  it('⌘F goes to the compare\'s search with nothing focused (the page itself)', () => {
    render(compareOf(BEFORE, AFTER))
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(screen.getByTestId('find-input'))
  })

  it('⌘F is not taken by a view kept out of sight', () => {
    render(<div inert>{compareOf(BEFORE, AFTER)}</div>)
    expect(cmdF()).toBe(false)
    expect(document.activeElement).not.toBe(screen.getByTestId('find-input'))
  })

  it('⌘F goes to the review\'s search when its popup is open over the compare', () => {
    render(<>{compareOf(BEFORE, AFTER)}<VaultSheet label="Review" leaving={false} onDismiss={() => undefined}>{reviewOf(BEFORE, AFTER)}</VaultSheet></>)
    expect(cmdF()).toBe(true)
    expect(document.activeElement).toBe(within(screen.getByTestId('vault-review')).getByTestId('find-input'))
  })

  it('Escape in the search clears it and the popup stays; in an empty search it closes the popup', () => {
    const dismiss = vi.fn()
    render(<VaultSheet label="Review" leaving={false} onDismiss={dismiss}>{reviewOf(BEFORE, AFTER)}</VaultSheet>)
    const input = screen.getByTestId('find-input') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'threshold' } })
    // The list of what was found goes first.
    fireEvent.keyDown(input, { key: 'Escape' })
    expect([input.value, screen.queryByTestId('find-drop')]).toEqual(['threshold', null])
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.value).toBe('')
    expect(dismiss).not.toHaveBeenCalled()
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(dismiss).toHaveBeenCalledTimes(1)
  })
})

describe('the compare (JsonDiff)', () => {
  it('keeps the source line numbers when semantic alignment reorders a side', () => {
    render(<JsonDiff left={{ existing: 1 }} right={{ inserted: 4, existing: 2 }} heads={[<span key="l">L</span>, <span key="r">R</span>]} title="Compare" />)
    const number = (path: string) => screen.getAllByTestId('diff-R').find((row) => row.dataset.path === path)?.querySelector('.vc-num')?.textContent
    expect(number('inserted')).toBe('2')
    expect(number('existing')).toBe('3')
  })

  it('counts and steps through multiple occurrences inside a changed value, including across diff highlights', () => {
    render(<JsonDiff left={{ key: 'abab ab' }} right={{ key: 'abxb ab' }} heads={[<span key="l">L</span>, <span key="r">R</span>]} title="Compare" />)
    const input = screen.getByTestId('find-input')
    fireEvent.change(input, { target: { value: 'ab' } })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1/5')
    expect(document.querySelectorAll('[data-diff-match]')).toHaveLength(5)
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('find-count')).toHaveTextContent('2/5')
    expect(document.querySelector('[data-diff-match="current"]')).toHaveTextContent('ab')
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
    expect(screen.getByTestId('find-count')).toHaveTextContent('5/5')
    expect(screen.getAllByTestId('diff-R').some((row) => row.querySelector('[data-diff-match="current"]'))).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('find-count')).toHaveTextContent('1/5')
  })

  it('moves every row of both columns sideways by the one amount the bar is at', () => {
    render(compareOf(BEFORE, AFTER))
    const bar = screen.getByTestId('compare-horizontal-scroll')
    bar.scrollLeft = 40
    fireEvent.scroll(bar)
    expect(screen.getByTestId('diff-lines').style.getPropertyValue('--vc-x')).toBe('40')
    // A bare number (no unit in the code: the words guard), made pixels in the CSS.
    expect(readFileSync('src/workbench/components/json/json.css', 'utf8')).toContain('.vc-ed .vc-x { transform: translateX(calc(-1px * var(--vc-x, 0))); }')
    // Each row's text sits in the one span that shift moves (json.css .vc-x), short rows and long ones alike.
    const cells = [...document.querySelectorAll('[data-scroll-code]')]
    expect(cells.length).toBeGreaterThan(10)
    expect(cells.every((cell) => cell.firstElementChild?.classList.contains('vc-x'))).toBe(true)
    // A key one level in is indented 18 px (a number in the code).
    const nested = screen.getAllByTestId('diff-L').find((row) => row.dataset.path === 'CHAT.ENABLED')!
    expect((nested.querySelector('[data-scroll-code] > .vc-x') as HTMLElement).style.paddingLeft).toBe('36px')
  })

  it('keeps its toolbar in view by filling the page (the page does not scroll), never pinned over the compare\'s headings', () => {
    render(compareOf(BEFORE, AFTER))
    expect(screen.getByTestId('compare-card')).toHaveClass('flex-1')
    expect(screen.getByTestId('compare-toolbar').parentElement).not.toHaveClass('sticky')
  })

  it('searches each line as drawn: a match may run over the key\'s quotes, the colon, the value and the comma', () => {
    render(compareOf(BEFORE, AFTER))
    const input = screen.getByTestId('find-input')
    const count = (query: string) => { fireEvent.change(input, { target: { value: query } }); return screen.getByTestId('find-count').textContent }
    expect(count('"CACHE_TTL"')).toBe('1/2')
    expect(count('TTL": "')).toBe('1/2')
    expect([...document.querySelectorAll('[data-diff-match="current"]')].map((mark) => mark.textContent).join('')).toBe('TTL": "')
    expect(count('true,')).toBe('1/2')
  })

  it('selects the row the search moved to; a row clicked while searching is then the selected one, the match still lit', () => {
    const writeText = vi.fn(async (_text: string) => undefined)
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
    render(compareOf(BEFORE, AFTER))
    const lines = screen.getByTestId('diff-lines')
    const selected = () => [...lines.querySelectorAll('[aria-selected="true"]')]
    fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'max_rooms' } })
    expect(selected()).toHaveLength(1)
    expect(selected()[0]!.textContent).toContain('MAX_ROOMS')
    fireEvent.keyDown(lines, { key: 'c', metaKey: true })
    expect(writeText).toHaveBeenLastCalledWith('20')
    const enabled = screen.getAllByTestId('diff-L').find((row) => row.textContent?.includes('"ENABLED"'))!
    fireEvent.click(enabled)
    expect(selected()).toEqual([enabled])
    expect(document.querySelector('[data-diff-match="current"]')?.closest('[role="option"]')?.textContent).toContain('MAX_ROOMS')
    fireEvent.keyDown(lines, { key: 'c', metaKey: true })
    expect(writeText).toHaveBeenLastCalledWith('true')
  })

  it('merged, a match far along a line cut short opens its row, and the match itself is brought into the list\'s view', () => {
    setPersistedValue(MERGED_KEY, 'true')
    const list = () => screen.getByTestId('diff-lines')
    // jsdom lays nothing out: here the list is 500 px tall, and the match is drawn past its line's end and below the
    // list's bottom (on the second row of its pair) until the list scrolls to it.
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const box = (top: number, right: number, bottom: number) => ({ x: 0, y: top, left: 0, top, right, bottom, width: right, height: bottom - top, toJSON: () => ({}) }) as DOMRect
      if (this.dataset.testid === 'diff-lines') return box(0, 400, 500)
      if (this.tagName === 'MARK') return box(700 - list().scrollTop, 900, 720 - list().scrollTop)
      return box(0, 400, 20)
    })
    try {
      render(compareOf({ KEY: 'short' }, { KEY: `${'x'.repeat(400)}needle` }))
      expect(screen.getByTestId('json-diff')).toHaveAttribute('data-mode', 'merged')
      const row = () => screen.getAllByTestId('diff-R').find((one) => one.textContent?.includes('needle'))!
      expect(row()).toHaveAttribute('data-wrap', 'off')
      fireEvent.change(screen.getByTestId('find-input'), { target: { value: 'needle' } })
      expect(row()).toHaveAttribute('data-wrap', 'on')
      // Moved by the match's own place (700 px down, 20 tall: its middle to the list's middle), and once only.
      expect(list().scrollTop).toBe(710)
    } finally {
      rect.mockRestore()
    }
  })

  it('searches both sides from its toolbar and switches its gaps between striped and blank', () => {
    render(<JsonDiff left={BEFORE} right={AFTER} heads={[<span key="l">L</span>, <span key="r">R</span>]} title="Compare" />)
    const input = screen.getByTestId('find-input')
    expect(screen.getByTestId('find-bar').closest('[data-testid="diff-lines"]')).toBeNull()
    fireEvent.keyDown(screen.getByTestId('diff-lines'), { key: 'f', ctrlKey: true })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: 'max_rooms' } })
    expect(screen.getByTestId('find-count').textContent).toBe('1/2')
    expect(document.querySelector('[aria-selected="true"]')?.textContent).toContain('MAX_ROOMS')
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('find-count').textContent).toBe('2/2')
    // Values are searched too.
    fireEvent.change(input, { target: { value: '600000' } })
    expect(screen.getByTestId('find-count').textContent).toBe('1/1')
    const gaps = () => [...document.querySelectorAll('[data-testid^="diff-gap-"]')]
    expect(gaps().length).toBeGreaterThan(0)
    expect(gaps().every((el) => el.classList.contains('vc-hatch'))).toBe(true)
    fireEvent.click(screen.getByTestId('fill-toggle'))
    expect(gaps().every((el) => el.classList.contains('vc-blank') && !el.classList.contains('vc-hatch'))).toBe(true)
    expect(getPersistedValue(FILL_KEY)).toBe('blank')
  })
})

describe('round 2 (final check, 2026-12-07)', () => {
  const rowsOf = (before: Fields, after: Fields) => {
    const l = pretty(before).split('\n')
    const r = pretty(after).split('\n')
    return alignLines(pretty(before), pretty(after)).map((row) => [row.l && l[row.l - 1]!.trim(), row.r && r[row.r - 1]!.trim()])
  }
  const both = (rows: ReturnType<typeof rowsOf>) => rows.filter(([l, r]) => l !== undefined && r !== undefined)

  it('F5: a removed block\'s end never stands beside an added block\'s end, nor its fields beside the other\'s', () => {
    // A block removed and another added in the same stretch: their ends are not one line, whatever their indent.
    const rows = rowsOf({ A: '1', T: '50', GONE: { HOST: 'h', PORT: 1 }, F07: 'x' }, { A: '1', T: '80', NEW_B: 'b', NEW: { MIN: 1, MAX: 9 } })
    expect(both(rows)).toEqual([['{', '{'], ['"A": "1",', '"A": "1",'], ['"T": "50",', '"T": "80",'], ['}', '}']])
    // The left's run first, then the right's: the removed block stays in one piece.
    expect(rows.slice(3, 13)).toEqual([['"GONE": {', undefined], ['"HOST": "h",', undefined], ['"PORT": 1', undefined], ['},', undefined], ['"F07": "x"', undefined],
      [undefined, '"NEW_B": "b",'], [undefined, '"NEW": {'], [undefined, '"MIN": 1,'], [undefined, '"MAX": 9'], [undefined, '}']])
    // Two blocks with the same key inside: the keys are not the same field.
    expect(both(rowsOf({ A: 1, OLD: { ENABLED: true }, Z: 1 }, { A: 1, NEW: { ENABLED: false }, Z: 1 }))).toEqual([['{', '{'], ['"A": 1,', '"A": 1,'], ['"Z": 1', '"Z": 1'], ['}', '}']])
    // A list item changed still stands across from itself (two items of the same list).
    expect(rowsOf({ L: ['a', 'b', 'c'] }, { L: ['a', 'x', 'c'] })).toContainEqual(['"b",', '"x",'])
  })

  it('F5: the changes-only view keeps the removed block\'s end across a filler, not beside the added block\'s', () => {
    render(reviewOf({ A: { x: '1' }, T: '50', LEGACY: { HOST: 'h', PORT: 1 }, F7: 'x' }, { A: { x: '1', y: '' }, T: '80', F15B: 'b', NEW: { MIN: 1, MAX: 9 } }))
    fireEvent.click(screen.getByRole('button', { name: 'Changes only' }))
    const rows = drawnRows()
    const port = rows.findIndex(([l]) => l?.text === '"PORT": 1')
    expect(rows[port + 1]![0]!.text).toBe('},')
    expect(rows[port + 1]![1]).toBeNull()
    const max = rows.findIndex(([, r]) => r?.text === '"MAX": 9')
    expect(rows[max + 1]![1]!.text).toBe('}')
    expect(rows[max + 1]![0]).toBeNull()
    fieldsLevel(rows)
  })

  it('F3: the compare draws a key only the right has at its own place: the right\'s numbers run in order and the section label says where', () => {
    render(compareOf({ A: 'a', B: 'b', C: 'c', D: 'd' }, { A: 'a', B: 'b', NEW_1: 'n', NEW_2: 'm', C: 'c', D: 'd2' }))
    const numbers = (side: 'L' | 'R') => screen.getAllByTestId(`diff-${side}`).map((row) => Number(row.querySelector('.vc-num')!.textContent))
    expect(numbers('R')).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
    expect(numbers('L')).toEqual([1, 2, 3, 4, 5, 6])
    const added = screen.getAllByTestId('diff-R').find((row) => row.dataset.path === 'NEW_1')!
    // A filler (striped or blank, the one switch) on the left across from it.
    const gap = [...document.querySelectorAll<HTMLElement>('[data-testid="diff-gap-L"]')].find((one) => one.dataset.i === added.dataset.i)!
    expect(gap).toHaveClass('vc-hatch')
    fireEvent.click(added)
    expect(screen.getByTestId('diff-crumb-R').textContent).toContain('+4,2')
    // The left has none of it: its label gives the line before the gap (B, line 3), as a diff does, not an empty number.
    expect(screen.getByTestId('diff-crumb-L').textContent).toContain('-3,0')
  })

  it('F4: the compare fills the height its page leaves, instead of a fixed share of the window', () => {
    render(compareOf(BEFORE, AFTER))
    const card = screen.getByTestId('compare-card')
    expect(card).toHaveClass('flex-1', 'min-h-[300px]')
    expect(card.className).not.toContain('100vh')
    expect(screen.getByTestId('json-diff')).toHaveClass('flex-1', 'min-h-0')
  })

  it('F6: the striped gap is the approved mock\'s 6 px bands in both views, not hairlines', () => {
    const css = readFileSync('src/workbench/components/json/json.css', 'utf8')
    const hatch = css.split('\n').find((line) => line.startsWith('.vc-ed .vc-hatch'))!
    expect(hatch).toContain('0 6px')
    expect(hatch).toContain('6px 12px')
    expect(hatch).not.toContain('0 1px')
    review()
    const sheets = [...document.querySelectorAll('style')].map((el) => el.textContent ?? '').join('\n')
    const rule = /\.pg-ops-line-fill-hatch[^{]*\{[^}]*\}/.exec(sheets)?.[0] ?? ''
    expect(rule).toContain('6px 12px')
    expect(rule).not.toContain('0 1px')
  })

  it('F7: a stretch too long to line up is paired in order, and the review says so in one line', () => {
    const before = { L: Array.from({ length: 2100 }, () => 1) }
    const after = { L: Array.from({ length: 2100 }, () => 2) }
    const rows = alignLines(pretty(before), pretty(after))
    expect(rows.some((row) => row.inOrder)).toBe(true)
    expect(alignLines(pretty(BEFORE), pretty(AFTER)).some((row) => row.inOrder)).toBe(false)
    const { unmount } = render(reviewOf(before as never, after as never))
    expect(screen.getByTestId('vault-align-in-order')).toHaveTextContent('Too long to line up exactly; this part is paired in order')
    unmount()
    review()
    expect(screen.queryByTestId('vault-align-in-order')).toBeNull()
  })

  it('F8: Enter that picks an IME candidate in a search box does not step (isComposing, or WebKit\'s 229)', () => {
    render(compareOf(BEFORE, AFTER))
    const input = screen.getByTestId('find-input')
    fireEvent.change(input, { target: { value: 'max_rooms' } })
    expect(screen.getByTestId('find-count').textContent).toBe('1/2')
    for (const ime of [{ keyCode: 229 }, { shiftKey: true, keyCode: 229 }, { isComposing: true }]) {
      fireEvent.keyDown(input, { key: 'Enter', ...ime })
      expect(screen.getByTestId('find-count').textContent).toBe('1/2')
    }
    // The first ↩ goes to the one lit in the list and closes it; the next ones step on.
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 })
    expect(screen.getByTestId('find-count').textContent).toBe('2/2')
  })
})
