// The layered kit: the pieces of the look the owner approved on 2026-11-24 (docs/upgrade/settings-redesign). A page
// under `.pg-layered` has three surfaces (navigation, canvas, cards), and says what is live or what a click did with
// motion (layered.css). Stored values are shown in full, with a copy button: nothing here masks a value.
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode, type Ref, type RefObject } from 'react'

import { mascotSrc, type MascotPose } from '@/components/common/ThemedMascotImg'
import { cn } from '../../features/workbench/cn'
import { FOCUS } from './controls'
import { CopyId } from './form'
import { untrustedNodes } from './untrusted'

/** The scope the look lives in: put it on a page's root. */
export const LAYERED = 'pg-layered'

export type LayerTone = 'accent' | 'ok' | 'warn' | 'bad' | 'info' | 'violet' | 'neutral'

const TINT: Record<LayerTone, string> = {
  accent: 'bg-[var(--pg-ly-accent-soft)] text-[var(--pg-ly-accent-ink)]',
  ok: 'bg-[var(--pg-ly-ok-soft)] text-[var(--pg-ly-ok-ink)]',
  warn: 'bg-[var(--pg-ly-warn-soft)] text-[var(--pg-ly-warn-ink)]',
  bad: 'bg-[var(--pg-ly-bad-soft)] text-destructive',
  info: 'bg-[var(--pg-ly-info-soft)] text-[var(--pg-ly-info)]',
  violet: 'bg-[var(--pg-ly-violet-soft)] text-[var(--pg-ly-violet)]',
  neutral: 'bg-[var(--pg-ly-well)] text-muted-foreground',
}

/** The text colour of a tone, for a word that carries a status without a pill. */
export const TONE_TEXT: Record<LayerTone, string> = {
  accent: 'text-[var(--pg-ly-accent-ink)]', ok: 'text-[var(--pg-ly-ok-ink)]', warn: 'text-[var(--pg-ly-warn-ink)]', bad: 'text-destructive',
  info: 'text-[var(--pg-ly-info)]', violet: 'text-[var(--pg-ly-violet)]', neutral: 'text-muted-foreground',
}

/** An icon on a tinted tile: a card's or a row's mark. `lg` heads a page. */
export function Tile(props: { icon: ReactNode; tone?: LayerTone; size?: 'sm' | 'md' | 'lg'; className?: string }): ReactElement {
  const size = props.size ?? 'md'
  return (
    <span aria-hidden="true" className={cn('pg-ly-tile inline-flex shrink-0 items-center justify-center', TINT[props.tone ?? 'neutral'],
      size === 'lg' ? 'h-14 w-14 rounded-card shadow-[var(--pg-ly-shadow)] [&>svg]:h-[26px] [&>svg]:w-[26px]' : size === 'sm' ? 'h-6 w-6 rounded-tip [&>svg]:h-3.5 [&>svg]:w-3.5' : 'h-[30px] w-[30px] rounded-control [&>svg]:h-4 [&>svg]:w-4', props.className)}>
      {props.icon}
    </span>
  )
}

/** A dot that says a status; `live` rings it while the status is being watched. */
export function Beacon(props: { live?: boolean; className?: string }): ReactElement {
  return <span aria-hidden="true" className={cn('h-[7px] w-[7px] shrink-0 rounded-round bg-current', props.live && 'pg-ly-beacon', props.className)} />
}

/** A status in a few words. */
export function StatusPill(props: { tone?: LayerTone; live?: boolean; dot?: boolean; icon?: ReactNode; children: ReactNode; testId?: string; className?: string }): ReactElement {
  return (
    <span data-testid={props.testId} data-tone={props.tone ?? 'neutral'}
      className={cn('pg-ly-pill inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-round px-2.5 text-xs font-semibold [&>svg]:h-3 [&>svg]:w-3', TINT[props.tone ?? 'neutral'], props.className)}>
      {(props.dot || props.live) && <Beacon live={props.live} />}{props.icon}{props.children}
    </span>
  )
}

/** A small label: a protocol, a kind, an AI tool. */
export function Tag(props: { tone?: LayerTone; children: ReactNode; title?: string; className?: string }): ReactElement {
  return <span title={props.title} className={cn('inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-tip px-[7px] text-[11.5px] font-semibold', TINT[props.tone ?? 'neutral'], props.className)}>{props.children}</span>
}

const MONOGRAM_HUES = ['#E58A2A', '#3B8AA5', '#7A62C9', '#2F9B6B', '#C55A7A', '#6B7A8C']

/** A site's badge: its code on a colour that is always the same for that code. */
export function Monogram(props: { name: string; size?: 'xs' | 'sm' | 'lg'; className?: string }): ReactElement {
  const hue = MONOGRAM_HUES[[...props.name.toUpperCase()].reduce((sum, char) => sum + char.codePointAt(0)!, 0) % MONOGRAM_HUES.length]
  const size = props.size ?? 'sm'
  return (
    <span aria-hidden="true" style={{ background: hue }}
      className={cn('pg-ly-display inline-grid shrink-0 place-items-center overflow-hidden font-extrabold uppercase text-white shadow-[inset_0_1px_0_rgb(255_255_255_/_40%),0_2px_4px_-1px_rgb(0_0_0_/_25%)]',
        size === 'lg' ? 'h-[46px] w-[46px] rounded-card text-base' : size === 'xs' ? 'h-5 w-5 rounded-tip text-[9px]' : 'h-[26px] w-[26px] rounded-control text-[11px]', props.className)}>
      {props.name.slice(0, 3)}
    </span>
  )
}

/** A card raised from the canvas. */
export function Sheet(props: { label?: string; children: ReactNode; className?: string; testId?: string }): ReactElement {
  return <section aria-label={props.label} data-testid={props.testId} className={cn('pg-ly-sheet mb-3.5 overflow-hidden', props.className)}>{props.children}</section>
}

/** A card's head: its mark, title, one line under it, and what belongs at its right (a status, the one action).
 *  `ref`: a head that holds the card's search or filter and is pinned gives usePinned's. */
export function SheetHead(props: { icon?: ReactNode; tone?: LayerTone; title: string; sub?: ReactNode; children?: ReactNode; className?: string; ref?: Ref<HTMLElement> }): ReactElement {
  return (
    <header ref={props.ref} className={cn('flex min-h-[56px] flex-wrap items-center gap-x-[11px] gap-y-2 px-4 py-3', props.className)}>
      {props.icon !== undefined && <Tile icon={props.icon} tone={props.tone} />}
      <div className="min-w-0 flex-1">
        <h3 className="text-[14.5px] font-semibold leading-5">{props.title}</h3>
        {props.sub !== undefined && <div className="mt-px text-xs text-muted-foreground">{props.sub}</div>}
      </div>
      {props.children}
    </header>
  )
}

/** The rows of a card, a hairline between them. */
export function SheetRows(props: { children: ReactNode; className?: string }): ReactElement {
  return <div className={cn('pg-ly-rule border-t [&>*+*]:border-t [&>*]:border-[var(--pg-ly-line-soft)]', props.className)}>{props.children}</div>
}

/** One row: what it is on the left, then its value, then its actions. */
export function SheetRow(props: { label?: ReactNode; children: ReactNode; className?: string; testId?: string }): ReactElement {
  return (
    <div data-testid={props.testId} className={cn('flex min-h-[44px] items-center gap-2.5 px-4 py-[7px] text-sm', props.className)}>
      {props.label !== undefined && <span className="w-[92px] shrink-0 text-muted-foreground max-md:w-[74px]">{props.label}</span>}
      {props.children}
    </div>
  )
}

/**
 * One stored value shown in full: its name, the value as it was typed (`link`: in the colour of an address), and a
 * copy button. `empty` is said when there is none. An address stays text: the owner typed it, and copies it.
 */
export function Field(props: { label: string; value: string | null | undefined; empty: string; link?: boolean; copyLabel: string; testId?: string; children?: ReactNode; /** The room of two rows: a long value (a token) wraps inside it, so cards side by side stay the same size. */ tall?: boolean; /** A wider column for the names (a page whose names are longer than two words). */ wide?: boolean }): ReactElement {
  const has = props.value != null && props.value !== ''
  return (
    <div data-testid={props.testId} className={cn('grid items-start gap-2 py-0.5 text-[12.5px]', props.wide ? 'grid-cols-[120px_minmax(0,1fr)_auto] max-md:grid-cols-[84px_minmax(0,1fr)_auto]' : 'grid-cols-[80px_minmax(0,1fr)_auto] max-md:grid-cols-[64px_minmax(0,1fr)_auto]', props.tall ? 'min-h-[60px]' : 'min-h-[30px]')}>
      <span className="pt-1.5 text-muted-foreground">{props.label}</span>
      {has
        ? <bdi className={cn('break-all pt-1.5 font-mono leading-[1.45]', props.link && 'text-[var(--pg-ly-info)]')}>{untrustedNodes(props.value!, false)}</bdi>
        : <span className="pt-1.5 text-muted-foreground">{props.empty}</span>}
      <span className="flex items-center gap-1 pt-[3px]">{has && <CopyId value={props.value!} label={props.copyLabel} iconOnly />}{props.children}</span>
    </div>
  )
}

/** Where a marker sits along a row of choices (`left`/`width`) or down a column of them (`top`/`height`). */
export type ThumbX = { left: number; width: number }
export type ThumbY = { top: number; height: number }

/**
 * Where a row of choices' marker sits under the chosen one (`selector` finds it inside `ref`), measured again when
 * `value` changes or the row resizes. `axis: 'y'` measures down a column (a list of places, a rail) instead. Drawn with
 * `SlideMark` (or the older `pg-ly-slide`), it slides from one choice to the next; null until measured (a test, a hidden
 * row), and then the chosen one draws its own background.
 */
export function useThumb(ref: RefObject<HTMLElement | null>, selector: string, value: unknown, axis?: 'x'): ThumbX | null
export function useThumb(ref: RefObject<HTMLElement | null>, selector: string, value: unknown, axis: 'y'): ThumbY | null
export function useThumb(ref: RefObject<HTMLElement | null>, selector: string, value: unknown, axis: 'x' | 'y'): ThumbX | ThumbY | null
export function useThumb(ref: RefObject<HTMLElement | null>, selector: string, value: unknown, axis: 'x' | 'y' = 'x'): ThumbX | ThumbY | null {
  const [thumb, setThumb] = useState<{ at: number; size: number } | null>(null)
  useLayoutEffect(() => {
    const place = (): void => {
      const on = ref.current?.querySelector<HTMLElement>(selector)
      const size = on ? (axis === 'y' ? on.offsetHeight : on.offsetWidth) : 0
      const next = on && size > 0 ? { at: axis === 'y' ? on.offsetTop : on.offsetLeft, size } : null
      setThumb((now) => (now?.at === next?.at && now?.size === next?.size ? now : next))
    }
    place()
    if (typeof ResizeObserver === 'undefined' || !ref.current) return
    const observer = new ResizeObserver(place)
    observer.observe(ref.current)
    return () => observer.disconnect()
  }, [ref, selector, value, axis])
  // The same object while the marker stays put: callers keep it in effect deps.
  return useMemo(() => (!thumb ? null : axis === 'y' ? { top: thumb.at, height: thumb.size } : { left: thumb.at, width: thumb.size }), [thumb, axis])
}

/** The selected block's slide (RULES.md): 140 ms on the one plain curve, no overshoot. */
export const SLIDE_MS = 140
const SLIDE_EASE = 'cubic-bezier(0.2, 0, 0, 1)'

/**
 * `useThumb`'s marker, moved by transform alone: it slides from the last choice to the chosen one, and a new size is
 * taken at once but drawn from the old one (scaled), so the marker stretches on its way without its size ever
 * animating. Works along either axis (a `ThumbY` slides down a column). Someone who asked for less motion sees it there
 * at once.
 */
export function SlideMark(props: { thumb: ThumbX | ThumbY | null; className?: string; testId?: string }): ReactElement | null {
  const mark = useRef<HTMLSpanElement>(null)
  const last = useRef(props.thumb)
  const y = props.thumb !== null && 'top' in props.thumb
  const at = (thumb: ThumbX | ThumbY): number => ('top' in thumb ? thumb.top : thumb.left)
  const size = (thumb: ThumbX | ThumbY): number => ('top' in thumb ? thumb.height : thumb.width)
  useLayoutEffect(() => {
    const was = last.current
    const now = props.thumb
    last.current = now
    const el = mark.current
    if (!was || !now || !el || typeof el.animate !== 'function' || ('top' in was) !== ('top' in now) || (at(was) === at(now) && size(was) === size(now))) return
    if (typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const axis = 'top' in now ? 'Y' : 'X'
    // Scaled about its middle: shifted by half the change in size, it starts exactly where the old marker was.
    el.animate([{ transform: `translate${axis}(${at(was) + (size(was) - size(now)) / 2}px) scale${axis}(${size(was) / size(now)})` }, { transform: `translate${axis}(${at(now)}px)` }],
      { duration: SLIDE_MS, easing: SLIDE_EASE })
  }, [props.thumb])
  if (!props.thumb) return null
  const style = y ? { height: size(props.thumb), transform: `translateY(${at(props.thumb)}px)` } : { width: size(props.thumb), transform: `translateX(${at(props.thumb)}px)` }
  return <span ref={mark} aria-hidden="true" data-testid={props.testId} className={props.className} style={style} />
}

export function Segmented<V extends string>(props: { label: string; value: V; options: ReadonlyArray<{ value: V; label: ReactNode }>; onChange(value: V): void; className?: string; testId?: string }): ReactElement {
  const ref = useRef<HTMLDivElement>(null)
  const thumb = useThumb(ref, '[aria-checked="true"]', `${props.value}/${props.options.length}`)
  const step = (event: KeyboardEvent<HTMLDivElement>): void => {
    const by = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
    if (by === 0) return
    event.preventDefault()
    const at = props.options.findIndex((option) => option.value === props.value)
    const next = props.options[(at + by + props.options.length) % props.options.length]!
    props.onChange(next.value)
    requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus())
  }
  return (
    <div ref={ref} role="radiogroup" aria-label={props.label} data-testid={props.testId} onKeyDown={step}
      className={cn('relative inline-flex shrink-0 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] p-[3px]', props.className)}>
      {/* The Ops tool switch's block: the main surface and a 1 px line, no shadow on a data page (RULES.md). */}
      <SlideMark thumb={thumb} className="pointer-events-none absolute bottom-[3px] left-0 top-[3px] rounded-tip border border-solid border-border bg-[var(--pg-main)]" />
      {props.options.map((option) => {
        const on = option.value === props.value
        return (
          <button key={option.value} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} onClick={() => props.onChange(option.value)}
            className={cn('relative z-[1] whitespace-nowrap rounded-tip px-3 py-[5px] text-[12.5px] font-medium', FOCUS, on ? cn('text-foreground', !thumb && 'bg-[var(--pg-main)]') : 'text-muted-foreground hover:text-foreground')}>
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

const JSON_LINE = /^(\s*)("(?:[^"\\]|\\.)*")(\s*:\s*)(.*)$/

/** JSON as written, its names in one colour and its texts in another. */
function jsonNodes(code: string): ReactNode {
  const text = (value: string): ReactNode => (value.startsWith('"') ? <span className="text-[color-mix(in_oklab,var(--color-success)_55%,white)]">{value}</span> : value)
  return code.split('\n').map((line, index) => {
    const match = JSON_LINE.exec(line)
    const indent = line.slice(0, line.length - line.trimStart().length)
    return <span key={index}>{match ? <>{match[1]}<span className="text-[var(--pg-ly-gold)]">{match[2]}</span>{match[3]}{text(match[4]!)}</> : <>{indent}{text(line.trimStart())}</>}{'\n'}</span>
  })
}

/** Code or a command on a dark slab, with a copy button on it. `json`: its names and texts coloured. */
export function CodeSlab(props: { code: string; json?: boolean; copyLabel: string; testId?: string; className?: string }): ReactElement {
  return (
    <div className={cn('relative', props.className)} data-testid={props.testId}>
      <pre className="pg-ly-code px-4 py-3.5 pr-12"><code>{props.json ? jsonNodes(props.code) : props.code}</code></pre>
      <span className="absolute right-2 top-2 text-[var(--pg-ly-code-ink)] [&>button:hover]:bg-white/10 [&>button:hover]:text-[var(--pg-ly-code-ink)] [&>button]:text-[var(--pg-ly-code-ink)] [&>button]:opacity-80"><CopyId iconOnly value={props.code} label={props.copyLabel} /></span>
    </div>
  )
}

/** The line between two things that are connected: it flows while the connection is live. `still`: a way that is
 *  there but not in use right now (drawn, not moving); otherwise a line that is not live is greyed out. */
export function Wire(props: { live: boolean; still?: boolean; className?: string }): ReactElement {
  return <span aria-hidden="true" data-state={props.live ? undefined : props.still ? 'still' : 'off'} className={cn('pg-ly-wire mx-2.5 min-w-6 flex-1', props.className)} />
}

/** A page's head: its mark (an icon; never a mascot), its name, one sentence, and a scene or status at the right. */
export function PageHead(props: { icon?: ReactNode; tone?: LayerTone; title: string; lead?: ReactNode; children?: ReactNode }): ReactElement {
  return (
    <header className="mb-[18px] flex items-center gap-4">
      {props.icon !== undefined && <Tile icon={props.icon} tone={props.tone ?? 'accent'} size="lg" />}
      <div className="min-w-0 flex-1">
        <h1 className="text-[19px] font-[650] leading-tight">{props.title}</h1>
        {props.lead !== undefined && <p className="mt-1.5 max-w-[58ch] text-[13.5px] leading-[1.45] text-muted-foreground">{props.lead}</p>}
      </div>
      {props.children}
    </header>
  )
}

/** One numbered step of how to start, in an EmptyScene. */
export interface EmptyStep { title: string; text?: ReactNode }

/** Nothing here yet: one mascot (about 108 px, no floe, no bob), what this place is for, how to start in 1-2-3 `steps`,
 *  and the thing to click right there (`children`, styled by the caller: plain unless it passes a primary button). With
 *  `aside` (a list to pick from) it is a card: the words on the left, the list on the right, the steps under the words.
 *  `pose` picks the penguin: by default backpack with steps, else wave. `mascot={false}`: a page that is not empty (an
 *  error, a setup step) says the same without the penguin, which appears only in a truly empty page (RULES.md). */
export function EmptyScene(props: { title: string; lead: ReactNode; children?: ReactNode; testId?: string; compact?: boolean; steps?: EmptyStep[]; aside?: ReactNode; pose?: MascotPose; mascot?: boolean }): ReactElement {
  // Up to 440 wide, never wider than the page: a fixed width would hold the whole scene wider than a narrow pane.
  const steps = props.steps && props.steps.length > 0 && (
    <ol data-testid="empty-steps" className={cn('mb-[18px] mt-4 flex flex-col gap-2 text-left', props.aside ? 'max-w-[30em]' : 'mx-auto w-full max-w-[440px] px-3')}>
      {props.steps.map((step, i) => (
        <li key={i} style={{ '--pg-i': i } as CSSProperties} className="pg-rise-item flex items-baseline gap-2.5 text-[13px] leading-[1.45] text-muted-foreground">
          <span aria-hidden="true" className="grid h-[18px] w-[18px] shrink-0 translate-y-[3px] place-items-center rounded-round border border-border text-[11px] font-semibold text-foreground">{i + 1}</span>
          <span className="min-w-0"><b className="font-[550] text-foreground">{step.title}</b>{step.text !== undefined && <span className="ml-2">{step.text}</span>}</span>
        </li>
      ))}
    </ol>
  )
  const words = (
    <div className={props.aside ? 'min-w-0 text-left' : undefined}>
      {props.mascot !== false && (
        <img src={mascotSrc(props.pose ?? (props.steps?.length ? 'backpack' : 'wave'))} alt="" draggable={false}
          className={cn('mb-3.5 block h-auto', props.aside || props.compact ? 'w-[84px]' : 'mx-auto w-[108px]', props.compact && !props.aside && 'mx-auto')} />
      )}
      <h2 className="text-[16px] font-[650] leading-tight text-foreground">{props.title}</h2>
      {/* Balanced, and as wide in Chinese as in English: a last line of one or two characters is not left alone. */}
      <p className={cn('mb-[18px] mt-1.5 max-w-[30em] text-balance text-[13px] leading-[1.5] text-muted-foreground', !props.aside && 'mx-auto')}>{props.lead}</p>
      {steps}
      {props.aside ? null : props.children}
    </div>
  )
  if (props.aside) {
    return (
      <div data-testid={props.testId} className={cn('mx-auto grid w-full max-w-[980px] items-start gap-7 p-6 pg-ly-sheet md:grid-cols-[1fr_1.25fr]', props.compact ? 'my-0' : 'my-6')}>
        <div>{words}{props.children}</div>
        <div className="min-w-0">{props.aside}</div>
      </div>
    )
  }
  return (
    <div data-testid={props.testId} className={cn('grid place-items-center px-5 text-center', props.compact ? 'py-6' : 'h-full py-10')}>
      {words}
    </div>
  )
}

/** Unsaved changes on a page that saves in one go: it slides up while there are any. */
export function SaveBar(props: { show: boolean; label: string; children: ReactNode }): ReactElement {
  return (
    <div role="status" aria-hidden={!props.show} inert={!props.show}
      className={cn('sticky bottom-1.5 flex items-center gap-2.5 rounded-card bg-[var(--pg-ly-code)] py-2 pl-4 pr-2 text-sm text-[var(--pg-ly-code-ink)] shadow-[var(--pg-ly-shadow-pop)] transition-[transform,opacity] duration-300 motion-reduce:transition-none',
        props.show ? 'opacity-100' : 'pointer-events-none translate-y-20 opacity-0')}>
      <span className="min-w-0 flex-1">{props.label}</span>
      {props.children}
    </div>
  )
}
