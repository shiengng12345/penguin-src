// The confirm dialog's readable view (look B「分区卡片」): section cards of label | value rows, Penguin's own warnings,
// and the place chips. Values are shown in full, secrets included: this popup is for the owner only (owner rule, no
// masking); nothing here goes back to the AI or into the audit log.
import { useCallback, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'

import { tn } from '../lib/i18n'
import { a, useAiLanguage } from './ai.strings'
import type { Fact, LocalizedText, ReadableRow, ReadableValue, WarningLevel } from './aiApi'
import type { ShownRow } from './confirmHumanize'
import { envDotColour } from '../sites/envColour'

export function useSay(): (text: LocalizedText) => string {
  const language = useAiLanguage()
  return (text) => (language === 'zh' ? text.zh || text.en : text.en || text.zh)
}

/** A level's dot (RULES.md status colours): 小心 the error red, 注意 the waiting orange, 提示 grey. */
export const LEVEL_DOT: Record<WarningLevel, string> = { info: 'bg-[var(--pg-ink-3)]', warn: 'bg-warning', danger: 'bg-destructive' }

// Flat (RULES.md): no fill; the box's line and the tag carry the level's colour, 提示 stays grey.
const NOTICE: Record<WarningLevel, { box: string; tag: string }> = {
  info: { box: 'border-border', tag: 'bg-muted text-foreground' },
  warn: { box: 'border-warning/60', tag: 'bg-warning text-black' },
  danger: { box: 'border-destructive/60', tag: 'bg-destructive text-destructive-foreground' },
}

export function Notice(props: { level: WarningLevel; children: ReactNode }): ReactElement {
  // A level a newer Penguin knows and this one does not reads as "careful", never as a broken dialog.
  const level: WarningLevel = props.level in NOTICE ? props.level : 'warn'
  return (
    <div className={`flex items-start gap-2.5 rounded-control border px-3 py-2.5 ${NOTICE[level].box}`} data-testid="ai-confirm-warning" data-level={level}>
      <span className={`shrink-0 rounded-tiny px-1.5 text-[11.5px] font-bold leading-[18px] ${NOTICE[level].tag}`}>{a(`confirm.level_${level}`)}</span>
      <p className="min-w-0 break-words">{props.children}</p>
    </div>
  )
}

/** Look B's section card: a 1 px line group, radius 8, its title quiet (no colour bar: colour only where it means something). */
export function Card(props: { title: string; children: ReactNode; testId?: string }): ReactElement {
  return (
    <section className="min-w-0 rounded-control border border-border" data-testid={props.testId}>
      <h3 className="border-b border-border px-3 py-2 text-[12.5px] font-semibold text-muted-foreground">
        {props.title}
      </h3>
      {props.children}
    </section>
  )
}

const CHANGE_TAG: Record<NonNullable<ReadableRow['change']>, string> = {
  add: 'bg-success/20 text-foreground',
  change: 'bg-warning/25 text-foreground',
  remove: 'bg-destructive text-destructive-foreground',
}

/** Lines a body shows before 展开全部 on the first screen. */
export const CLIP_LINES = 8

/** A body (a message, a request body, a new key): in full, or its first lines and one click for the rest. */
function Code(props: { text: string; clip: boolean }): ReactElement {
  const [all, setAll] = useState(false)
  const lines = props.text.split('\n')
  const cut = props.clip && !all && lines.length > CLIP_LINES
  return (
    <span className="block">
      <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words rounded-control bg-[var(--pg-side)] px-2.5 py-2 font-mono text-[13px] font-normal leading-5" data-kind="code">{cut ? lines.slice(0, CLIP_LINES).join('\n') : props.text}</pre>
      {props.clip && lines.length > CLIP_LINES && (
        <button type="button" className="mt-1 text-xs font-normal text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-foreground" onClick={() => setAll(!all)} data-testid="ai-confirm-expand">
          {all ? a('confirm.collapse') : a('confirm.expand', { count: lines.length })}
        </button>
      )}
    </span>
  )
}

function Value(props: { value: ReadableValue; change: ReadableRow['change']; clip: boolean }): ReactElement {
  const v = props.value
  switch (v.kind) {
    case 'text':
      // break-spaces: line breaks and every space shown as sent (a change of whitespace only stays visible).
      return <span className="whitespace-break-spaces">{v.text === '' ? <span className="font-normal text-muted-foreground">{a('confirm.none_before')}</span> : v.text}</span>
    case 'code':
      return <Code text={v.text} clip={props.clip} />
    case 'bool':
      return <span data-kind="bool" className={`inline-block rounded-round px-2 text-xs font-semibold leading-5 ${v.value ? 'bg-success/20 text-success' : 'bg-muted'}`}>{a(v.value ? 'confirm.yes' : 'confirm.no')}</span>
    case 'list': {
      if (v.items.length === 0) return <span className="font-normal text-muted-foreground">{a('confirm.empty_list')}</span>
      // Rust cuts a very long list and ends it with "… +N": the count is the real one.
      const more = /^… \+(\d+)$/.exec(v.items[v.items.length - 1] ?? '')
      const count = more ? v.items.length - 1 + Number(more[1]) : v.items.length
      return (
        <span className="flex flex-wrap items-center gap-1.5" data-kind="list">
          {/* break-spaces: every space of an item shown as sent (two names that differ by a space stay different). */}
          {v.items.map((item, index) => <span key={index} className="rounded-control bg-muted px-1.5 font-mono text-[12.5px] leading-5 break-all whitespace-break-spaces">{item}</span>)}
          <span className="text-[12px] font-normal text-muted-foreground">{tn('aiBridge.confirm.count', count)}</span>
        </span>
      )
    }
    case 'link':
      // Not clickable: a link the AI chose opens nothing from here; the full address is shown to read.
      return (
        <span data-kind="link">
          {v.text !== null && v.text !== '' && v.text !== v.url && <span className="block">{v.text}</span>}
          <span className="block break-all font-mono text-xs font-normal">{v.url}</span>
        </span>
      )
    case 'change': {
      const goes = props.change === 'remove' || v.after === null
      const fresh = props.change === 'add' || v.before === null
      // Removed, its value not known here: only that it goes (not "(none) -> removed").
      if (goes && v.before === null) {
        return <span className="font-mono text-xs" data-kind="change"><span className="rounded-tiny bg-destructive/15 px-1 font-sans font-semibold text-destructive" data-testid="ai-confirm-after">{a('confirm.goes')}</span></span>
      }
      return (
        <span className="flex flex-wrap items-center gap-1.5 font-mono text-xs" data-kind="change">
          <span className={`whitespace-break-spaces break-all rounded-tiny px-1 ${fresh ? 'font-sans text-muted-foreground' : goes ? 'bg-destructive/15 line-through' : 'bg-muted'}`} data-testid="ai-confirm-before">
            {v.before ?? a('confirm.none_before')}
          </span>
          <span aria-hidden="true" className="text-muted-foreground">→</span>
          <span className={`whitespace-break-spaces break-all rounded-tiny px-1 font-semibold ${goes ? 'bg-destructive/15 font-sans text-destructive' : fresh ? 'bg-success/15' : 'bg-warning/15'}`} data-testid="ai-confirm-after">
            {v.after ?? a('confirm.goes')}
          </span>
        </span>
      )
    }
    default:
      // A kind a newer Penguin sends and this one does not know: shown as it came, never left blank.
      return <pre className="max-w-full overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs font-normal">{JSON.stringify(v, null, 2)}</pre>
  }
}

/** Label | value rows. A row whose label is its own key (nothing better known) shows that key once, in mono. `clip`:
 * a long body shows its first lines (the first screen). `untagged`: no 「Penguin 查到」 tag (the card's title says it). */
export function Rows(props: { rows: Array<ReadableRow | ShownRow>; clip?: boolean; untagged?: boolean }): ReactElement {
  const say = useSay()
  return (
    <div className="grid grid-cols-[minmax(112px,32%)_minmax(0,1fr)] text-[13.5px]">
      {props.rows.map((row, index) => {
        const label = say(row.label)
        const bare = row.rawKey !== null && label === row.rawKey
        const depth = 'depth' in row ? row.depth : 0
        const group = 'group' in row && row.group === true
        const testId = ('testId' in row && row.testId) || 'ai-confirm-row'
        const line = index === 0 ? '' : 'border-t border-border'
        const keyCell = (
          <div className={`min-w-0 px-3 py-2 text-muted-foreground ${line}`} style={depth > 0 ? { paddingLeft: 12 + depth * 14 } : undefined}>
            {row.change !== null && <span className={`mb-0.5 mr-1.5 inline-block rounded-tiny px-1.5 text-[11.5px] font-semibold leading-[16px] ${CHANGE_TAG[row.change]}`}>{a(`confirm.change_${row.change}`)}</span>}
            {bare ? <span className="font-mono text-xs text-foreground [overflow-wrap:anywhere]">{row.rawKey}</span> : <span>{label}</span>}
            {row.source === 'penguin' && props.untagged !== true && <span className="ml-1.5 inline-block rounded-tiny bg-muted px-1 text-[11.5px] font-semibold leading-[16px] text-foreground">{a('confirm.from_penguin')}</span>}
            {!bare && row.rawKey !== null && <span className="mt-0.5 block font-mono text-[12px] leading-4 [overflow-wrap:anywhere]">{row.rawKey}</span>}
          </div>
        )
        if (group) return <div key={index} className="contents" data-testid={testId}>{keyCell}<div className={line} /></div>
        return (
          <div key={index} className="contents" data-testid={testId}>
            {keyCell}
            <div className={`min-w-0 break-words px-3 py-2 font-medium ${line}`}><Value value={row.value} change={row.change} clip={props.clip === true} /></div>
          </div>
        )
      })}
    </div>
  )
}

/** Site and env as chips, the env with its dot (the sites column's colour, `envColour`); none: "not site specific". */
export function Place(props: { site: string | null; env: string | null }): ReactElement {
  const parts = [[props.site, false], [props.env, true]].filter((part): part is [string, boolean] => part[0] !== null && part[0] !== '')
  return (
    <span className="inline-flex overflow-hidden rounded-control border border-border" data-testid="ai-confirm-place">
      {parts.length === 0
        ? <span className="bg-card px-2.5 py-1 text-[13.5px] text-muted-foreground">{a('confirm.all_sites')}</span>
        : parts.map(([part, env], index) => (
          <span key={index} className={`inline-flex items-center gap-1.5 bg-card px-2.5 py-1 text-[14.5px] font-[650] leading-5 ${index > 0 ? 'border-l border-border' : ''}`}>
            {env && <span aria-hidden="true" className="h-2 w-2 shrink-0 rounded-round" style={{ backgroundColor: envDotColour(part) }} data-testid="ai-confirm-env-dot" />}
            {part}
          </span>
        ))}
    </span>
  )
}

/** Whose word a fact is: the AI's (read it) or Penguin's own; no one's when nothing was found. */
export function SourceTag(props: { source: Fact['source'] }): ReactElement | null {
  if (props.source === 'nobody') return null
  return props.source === 'penguin'
    ? <span className="rounded-tiny bg-muted px-1 text-[11.5px] font-semibold leading-[16px] text-foreground">{a('confirm.from_penguin')}</span>
    : <span className="rounded-tiny border border-border px-1 text-[11.5px] font-semibold leading-[15px] text-muted-foreground">{a('confirm.from_ai')}</span>
}

/** A name with a break chance after each / . _ : - so it wraps at its own separators, not inside a word ("defa / ult");
 * never after a "." before a digit, so a version stays whole ("1.2.3"). A part longer than the line still breaks
 * (break-words). The text itself is unchanged. */
export function Breakable(props: { text: string }): ReactElement {
  return <>{props.text.split(/([/_:-]|\.(?!\d))/).map((part, index) => index % 2 === 1 ? <span key={index}>{part}<wbr /></span> : part)}</>
}

/** One of the three cells: its name and whose word it is, the big value (or `children`, the place chips), a small line.
 * The value is never cut silently (a REST address's path is the point): it wraps in full up to 6 lines; past them (an
 * AI's 1000-character job) its last line fades and 「…展开」 under it shows the rest in place (RECHECK-KP K3), the whole
 * text on hover too. Shown whole it scrolls in the cell past 40% of the window (the header never scrolls, and the
 * buttons stay in the dialog), by keyboard too, faded while more is below. The small line is at most 2 lines (the whole
 * text on hover and in 详情). */
export function FactCell(props: { fact: Fact; testId: string; subTestId?: string; first?: boolean; children?: ReactNode }): ReactElement {
  const say = useSay()
  const value = say(props.fact.value)
  const sub = props.fact.sub ? say(props.fact.sub) : null
  const box = useRef<HTMLDivElement>(null)
  const [whole, setWhole] = useState(false)
  // cut: past 6 lines (measured while bounded; shown whole, the button stays to fold it back). more: text below what the
  // box shows. Measured again when the dialog's width moves and as it scrolls.
  const [cut, setCut] = useState(false)
  const [more, setMore] = useState(false)
  const measure = useCallback((): void => {
    const el = box.current
    if (!el) return
    const below = el.scrollTop + el.clientHeight < el.scrollHeight - 1
    setMore(below)
    if (!whole) setCut(below)
  }, [whole])
  useLayoutEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined' || !box.current) return undefined
    const watch = new ResizeObserver(measure)
    watch.observe(box.current)
    return () => watch.disconnect()
  }, [value, measure])
  return (
    <div className={`min-w-0 px-3 pb-2.5 pt-2 ${props.first ? '' : 'border-l border-border'}`} data-testid={props.testId}>
      <div className="flex items-center gap-1.5 text-[12px] text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">{say(props.fact.label)}</span>
        <SourceTag source={props.fact.source} />
      </div>
      {props.children
        ? <div className="mt-1 text-[14.5px] font-[650] leading-5" data-testid={`${props.testId}-value`}>{props.children}</div>
        : <>
          <div className="relative mt-1">
            <div ref={box} title={value} onScroll={measure} tabIndex={whole ? 0 : undefined}
              className={`break-words text-[14.5px] font-[650] leading-5 ${whole ? 'max-h-[40vh] overflow-y-auto overscroll-contain' : 'max-h-[120px] overflow-hidden'}`} data-testid={`${props.testId}-value`}>
              <Breakable text={value} />
            </div>
            {more && <span aria-hidden="true" className="pointer-events-none absolute inset-x-0 bottom-0 h-5 bg-gradient-to-t from-card to-transparent" data-testid={`${props.testId}-fade`} />}
          </div>
          {cut && (
            <button type="button" className="mt-0.5 text-xs font-normal text-foreground underline decoration-muted-foreground underline-offset-2 hover:decoration-foreground" aria-expanded={whole} onClick={() => { if (whole && box.current) box.current.scrollTop = 0; setWhole(!whole) }} data-testid={`${props.testId}-whole`}>
              {whole ? a('confirm.collapse') : a('confirm.value_more')}
            </button>
          )}
        </>}
      {sub !== null && <div className="mt-1 line-clamp-2 break-words text-[12px] leading-4 text-muted-foreground" title={sub} data-testid={props.subTestId}><Breakable text={sub} /></div>}
    </div>
  )
}
