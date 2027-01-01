// One secret of a vault_patch, now and after the write, drawn inside its JSON as two columns (owner 12-27, look A
// 左右对比, frames vault-patch-popup/frames-json/A-side-*). Lines and pairs come from the Vault module's own diff
// (components/json/jsonLines: alignJson, changedMark, leafText, as the Vault review and compare use); the look is the Vault
// review's JsonView (13 px mono on the new look's 23 px lines (RULES.md), muted line numbers, its green added / yellow changed tints and changed
// characters, the striped gap). Rows, not two editors, so a long value wraps in full and both sides stay level. The
// blocks holding a change stay open down to it with 2 neighbour lines; every other stretch folds into one quiet line at
// its place, which opens on click. Fields holding JSON as text open in their own order where Rust says that reads
// exactly (`opened`); where a `set` writes stays open and marked even when it reads the same (`sets`, the plan's own
// paths, given to alignJson as the lines waiting to be written). A patch changes list items in place or appends, so items
// line up by place (`byIndex`), never by content as the compare does; each object's keys are drawn in Vault's order where
// Rust sends it (`beforeOrder` / `afterOrder`: a JS object puts "2" before "10").
import { Fragment, useMemo, useState, type ReactElement, type ReactNode } from 'react'

import { tn } from '../lib/i18n'
import { alignJson, changedMark, differs, leafText, pathOf, setAt, valueAt, type Json, type KeyOrder, type Ln, type Pair, type Side, type Step } from '../components/json/jsonLines'

const MONO = "'SF Mono', Menlo, ui-monospace, monospace"
/** Lines kept on each side of a change (its neighbours). */
const CONTEXT = 2
/** An unchanged block this long or shorter shows whole rather than folding inside. */
const SHORT_BLOCK = 6
// The Vault review's own tints and syntax colours (vault/JsonView.tsx, page/codeEditorBase.ts).
const TINT = {
  added: 'color-mix(in oklab, var(--color-success) 14%, transparent)',
  changed: 'color-mix(in oklab, var(--color-warning, #d97706) 14%, transparent)',
  removed: 'color-mix(in oklab, var(--color-destructive) 12%, transparent)',
  char: 'color-mix(in oklab, var(--color-warning, #d97706) 42%, transparent)',
}
const HATCH = {
  backgroundColor: 'color-mix(in oklab, var(--color-muted-foreground) 6%, transparent)',
  backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 6px, color-mix(in oklab, var(--color-muted-foreground) 10%, transparent) 6px 12px)',
}
const C = {
  key: 'var(--syntax-property, #7dd3fc)', str: 'var(--syntax-string, #86efac)', num: 'var(--syntax-number, #fda4af)',
  bool: 'var(--syntax-bool, #c4b5fd)', nul: 'var(--syntax-null, #94a3b8)', p: 'var(--syntax-punct, #94a3b8)',
}

/** A row shown (`i` in the pairs, each side's real line number, '' where that side has no line) or a fold: `count`
 *  members (fields, or list items when `items`) at `depth`, the pairs [from, to). */
export type PatchSeg = { i: number; ln: number | ''; rn: number | '' } | { fold: number; items: boolean; depth: number; from: number; to: number }

/** Rust writes a character that would not show as `<U+200B>` (`readable::shown_json`, with a 注意 that says so). */
const UNSEEN = /<U\+[0-9A-F]{4,6}>/
/** A row whose key or value holds such a character: kept in view like a change, so the 注意 points at a line the owner
 *  can see, never one inside a fold (vp RECHECK nit 2). shortcut: a value that holds the text `<U+…>` itself stays open
 *  too; harmless (shown, not marked). */
const unseen = (p: Pair): boolean => [p.L, p.R].some((ln) => ln !== undefined && (UNSEEN.test(ln.key ?? '') || UNSEEN.test(leafText(ln))))

/** Which rows show: every change and every row with a hidden character (`unseen`), CONTEXT rows round it, and the
 *  opening and closing lines of each block holding one; the rest folds, a run of 2 or more rows into one line (a single row just shows), unless its start is in
 *  `opened`. An unchanged block is never cut in half by a fold: up to SHORT_BLOCK lines it shows whole, longer it folds
 *  whole. */
export function patchSegments(pairs: readonly Pair[], opened: ReadonlySet<number> = new Set()): PatchSeg[] {
  const hot = pairs.map((p) => differs(p) || unseen(p))
  const keep = hot.slice()
  // The secret's own braces always show: a secret with no change folds inside them.
  if (pairs.length > 1) { keep[0] = true; keep[pairs.length - 1] = true }
  // Each row's enclosing block (its opening row), and each opening row's closing row.
  const parent: number[] = []
  const closeOf = new Map<number, number>()
  const stack: number[] = []
  pairs.forEach((p, i) => {
    const ln = (p.R ?? p.L)!
    if (ln.close) { const open = stack.pop()!; closeOf.set(open, i); parent[i] = stack.at(-1) ?? -1; return }
    parent[i] = stack.at(-1) ?? -1
    if (ln.open) stack.push(i)
  })
  const holds = new Set<number>()
  hot.forEach((on, i) => {
    if (!on) return
    for (let k = Math.max(0, i - CONTEXT); k <= Math.min(pairs.length - 1, i + CONTEXT); k += 1) keep[k] = true
    for (let up = parent[i]!; up >= 0; up = parent[up]!) { holds.add(up); keep[up] = true; keep[closeOf.get(up)!] = true }
  })
  // Outer blocks first, so an inner one follows what its parent got.
  for (const [open, close] of [...closeOf].sort(([a], [b]) => a - b)) {
    if (hot[open] || holds.has(open)) continue
    const part = keep.slice(open, close + 1)
    if (part.every(Boolean) || !part.some(Boolean)) continue
    const whole = close - open + 1 <= SHORT_BLOCK
    for (let k = open; k <= close; k += 1) keep[k] = whole
  }
  const out: PatchSeg[] = []
  let ln = 0
  let rn = 0
  for (let i = 0; i < pairs.length;) {
    let j = i
    while (j < pairs.length && !keep[j]) j += 1
    if (j - i >= 2 && !opened.has(i)) {
      const lines = pairs.slice(i, j).map((p) => (p.R ?? p.L)!)
      const depth = lines.reduce((min, one) => Math.min(min, one.depth), Infinity)
      // The members at the stretch's own depth (a folded block counts once).
      const top = lines.filter((one) => one.depth === depth && !one.close)
      out.push({ fold: top.length, items: top.every((one) => one.key === undefined), depth, from: i, to: j })
      for (; i < j; i += 1) { if (pairs[i]!.L) ln += 1; if (pairs[i]!.R) rn += 1 }
      continue
    }
    for (const end = Math.max(j, i + 1); i < end; i += 1) {
      const p = pairs[i]!
      out.push({ i, ln: p.L ? ++ln : '', rn: p.R ? ++rn : '' })
    }
  }
  return out
}

// Latin letters and digits only: Chinese has no spaces, so widening there would light a whole sentence for one
// character; it keeps the review's own span.
const word = /[A-Za-z0-9]/

/** A changed leaf's differing part widened to whole words (`risk_old_events` → `old` / `guard`, not `ol` / `guar`):
 *  the review's own span, read more easily. */
export function wordMark(p: Pair, side: Side): [number, number] | undefined {
  const span = changedMark(p, side)
  const ln = p[side]
  if (!span || !ln) return span
  const text = leafText(ln)
  let [from, to] = span
  while (from > 0 && word.test(text[from - 1]!) && (from === to || word.test(text[from]!))) from -= 1
  while (to < text.length && word.test(text[to]!) && (from === to || word.test(text[to - 1]!))) to += 1
  return [from, to]
}

/** A value as written; a text with commas wraps between its items (a host list one host per line, each comma kept at
 *  its line's end; the value itself is one string). The line's own comma stays on the value's last line. */
function Value(props: { ln: Ln; mark?: [number, number] }): ReactElement | null {
  const { ln } = props
  const text = leafText(ln)
  if (text === '') return null
  const node = ln.node
  const color = typeof node === 'string' ? C.str : typeof node === 'number' ? C.num : typeof node === 'boolean' ? C.bool : node === null ? C.nul : C.p
  const [a, b] = props.mark ?? [text.length, text.length]
  const piece = (from: number, to: number): ReactNode => {
    const lit = [Math.max(from, a), Math.min(to, b)]
    if (lit[0]! >= lit[1]!) return text.slice(from, to)
    return <>{text.slice(from, lit[0])}<span className="rounded-tiny" style={{ backgroundColor: TINT.char }} data-char="changed">{text.slice(lit[0], lit[1])}</span>{text.slice(lit[1], to)}</>
  }
  const comma = ln.comma && <span style={{ color: C.p }}>,</span>
  const cuts = typeof node === 'string' ? [...text.matchAll(/,/g)].map((m) => (m.index ?? 0) + 1).filter((at) => at < text.length - 1) : []
  if (cuts.length === 0) return <span style={{ color }}>{piece(0, text.length)}{comma}</span>
  const bounds = [0, ...cuts, text.length]
  return (
    <span style={{ color }}>
      {bounds.slice(1).map((end, k) => (
        <span key={k} className="inline-block max-w-full" style={{ textIndent: 0 }}>{piece(bounds[k]!, end)}{k === bounds.length - 2 && comma}</span>
      ))}
    </span>
  )
}

/** One JSON line: indent, key, bracket or value, comma; a long line wraps under its own start. */
function Code(props: { ln: Ln; mark?: [number, number] }): ReactElement {
  const { ln } = props
  return (
    <span className="min-w-0 flex-1 whitespace-pre-wrap [overflow-wrap:anywhere]" style={{ paddingLeft: `${ln.depth * 2 + 4}ch`, textIndent: '-4ch' }}>
      {ln.key !== undefined && <><span style={{ color: C.key }}>{JSON.stringify(ln.key)}</span><span style={{ color: C.p }}>: </span></>}
      {(ln.open ?? ln.close) && <span style={{ color: C.p }}>{ln.open ?? ln.close}{ln.close && ln.comma ? ',' : ''}</span>}
      <Value ln={ln} mark={props.mark} />
    </span>
  )
}

const Num = (props: { n: number | '' }): ReactElement => (
  <span className="w-[3.2em] shrink-0 select-none pr-2 text-right text-[12px] text-muted-foreground tabular-nums" aria-hidden="true">{props.n}</span>
)

// The row radius (8) on one end only (house kit: named radius classes, the other corners squared, as ArgoNodeDrawer).
const TOP = { borderBottomLeftRadius: 0, borderBottomRightRadius: 0 }
const BOTTOM = { borderTopLeftRadius: 0, borderTopRightRadius: 0 }

/** One side's cell: the card's sides drawn per row (the first row also its top), so each column reads as its own card. */
function Cell(props: { first: boolean; children: ReactNode }): ReactElement {
  return <div className={`min-w-0 border-x border-border bg-card ${props.first ? 'rounded-control border-t pt-2' : ''}`} style={props.first ? TOP : undefined}>{props.children}</div>
}

/** `v` with each field at `opened` that holds JSON as text parsed in place (JSON.parse keeps the text's key order). */
export function openTexts(v: Json, opened: readonly Step[][]): Json {
  return opened.reduce<Json>((at, steps) => {
    const text = valueAt(at, steps)
    if (typeof text !== 'string') return at
    try { return setAt(at, steps, JSON.parse(text) as Json) } catch { return at }
  }, v)
}

export interface PatchJsonProps { before: Json; after: Json; opened?: Step[][]; sets?: Step[][]; beforeOrder?: KeyOrder[]; afterOrder?: KeyOrder[]; heads: [ReactNode, ReactNode] }

export function PatchJson(props: PatchJsonProps): ReactElement {
  const { before, after, opened: texts, sets, beforeOrder, afterOrder } = props
  const pairs = useMemo(() => {
    const open = texts ?? []
    return alignJson(openTexts(before, open), openTexts(after, open), { R: new Set((sets ?? []).map(pathOf)) }, { byIndex: true, order: { L: beforeOrder, R: afterOrder } })
  }, [before, after, texts, sets, beforeOrder, afterOrder])
  const [opened, setOpened] = useState<ReadonlySet<number>>(new Set())
  const segs = useMemo(() => patchSegments(pairs, opened), [pairs, opened])
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-1.5" data-testid="patch-json">
      {/* The heads stay in view while a long secret scrolls under them. */}
      <p className="sticky top-0 z-[1] bg-card py-0.5 text-[13.5px]" data-testid="patch-json-head-L">{props.heads[0]}</p>
      <p className="sticky top-0 z-[1] bg-card py-0.5 text-[13.5px]" data-testid="patch-json-head-R">{props.heads[1]}</p>
      {/* One grid for both columns: a wrapped line keeps its row level on the other side. */}
      <div className="col-span-2 grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 py-2 text-[13px] leading-[23px]" style={{ fontFamily: MONO }}>
        {segs.map((s, k) => {
          if ('fold' in s) {
            const label = tn(s.items ? 'aiBridge.confirm.patch_fold_items' : 'aiBridge.confirm.patch_fold', s.fold)
            const open = (): void => setOpened((now) => new Set(now).add(s.from))
            const look = 'flex min-h-[23px] w-full items-center bg-muted/50 text-left font-sans text-[12px] text-muted-foreground hover:text-foreground'
            const words = <><span className="w-[3.2em] shrink-0" /><span style={{ paddingLeft: `${s.depth * 2}ch` }}><span aria-hidden="true" className="mr-1">▸</span>{label}</span></>
            // One stop for the keyboard (the left half); the right half opens it too.
            return (
              <Fragment key={k}>
                <Cell first={k === 0}><button type="button" className={look} onClick={open} aria-expanded={false} data-testid="patch-json-fold">{words}</button></Cell>
                <Cell first={k === 0}><div className={`${look} cursor-pointer`} onClick={open} aria-hidden="true">{words}</div></Cell>
              </Fragment>
            )
          }
          const p = pairs[s.i]!
          const cell = (side: Side): ReactElement => {
            const ln = p[side]
            if (!ln) return <div className="h-full min-h-[23px]" style={HATCH} data-testid={`patch-json-gap-${side}`} />
            // A line a `set` writes with the value it already has is marked changed too.
            const mark = p.kind === 'right' ? 'added' : p.kind === 'left' ? 'removed' : p.kind === 'diff' || p.pending ? 'changed' : undefined
            return (
              <div className="flex min-h-[23px] min-w-0 items-start pr-2" style={{ backgroundColor: mark ? TINT[mark] : undefined }} data-mark={mark} data-testid={`patch-json-${side}`} data-path={ln.path}>
                <Num n={side === 'L' ? s.ln : s.rn} /><Code ln={ln} mark={wordMark(p, side)} />
              </div>
            )
          }
          return <Fragment key={k}><Cell first={k === 0}>{cell('L')}</Cell><Cell first={k === 0}>{cell('R')}</Cell></Fragment>
        })}
        {/* The two cards' bottoms. */}
        <div className="h-2 rounded-control border-x border-b border-border bg-card" style={BOTTOM} /><div className="h-2 rounded-control border-x border-b border-border bg-card" style={BOTTOM} />
      </div>
    </div>
  )
}
