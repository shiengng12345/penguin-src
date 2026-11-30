// The workbench's one themed select (the look of Penguin's ui/select.tsx): a trigger
// button and a listbox in a portal. The portal goes into the nearest
// `.pg-workbench` (so it keeps the Workbench theme tokens) and is marked
// `data-pg-overlay` (so the Client's shortcuts never fire through it).
// Keyboard: Enter / Space / ArrowDown / ArrowUp open; arrows, Home and End
// move (disabled options are skipped); typing jumps to a label; Enter /
// Space pick; Escape closes and gives focus back to the trigger; Tab closes
// and moves on from the trigger.
import { Fragment, useEffect, useId, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, Search } from 'lucide-react'

import { cn } from './cn'
import { t } from '../../lib/i18n'
import { fuzzyFilter } from '../../lib/fuzzy'

export interface DropdownOption {
  value: string
  label: string
  /** A key of `groups`; without one the option is listed first, ungrouped. */
  group?: string
  disabled?: boolean
  /** Why it cannot be chosen (or more about it), as the row's tooltip. */
  hint?: string
  /** Shown before the label (a colour dot, an icon). */
  icon?: ReactNode
  /** A quieter style (e.g. "no environment"). */
  muted?: boolean
  /** A rule above it, for an option that isn't a choice like the others ("Create new…"). */
  separated?: boolean
  /** Shown at the row's end (its state). */
  trailing?: ReactNode
}

export interface DropdownProps {
  /** The trigger's accessible name. */
  label: string
  /** The listbox's accessible name. */
  listLabel: string
  options: DropdownOption[]
  /** Group headings, in list order. */
  groups?: Array<{ key: string; label: string }>
  value: string
  onChange(value: string): void
  /** What the trigger shows (the current choice). */
  children: ReactNode
  title?: string
  disabled?: boolean
  /** Shown in the list when there are no options. */
  empty?: ReactNode
  /** With a search box: when nothing matches, offer to create what was typed. */
  createFromSearch?: { label: (text: string) => string; onCreate: (text: string) => void }
  /** A search box above a long list, with this accessible name; typing filters by label. */
  searchLabel?: string
  /** The search is answered elsewhere (a backend's list): `options` are its matches, shown as they come. */
  onSearch?(query: string): void
  /** Under the options, outside the listbox (e.g. a "manage" button); `close` closes the list, focus back on the trigger. */
  footer?: (close: () => void) => ReactNode
  /** The list's minimum width in px (it is never narrower than the trigger). */
  menuWidth?: number
  /** The list's tallest, for one with a form under it. */
  menuMaxHeight?: number
  align?: 'start' | 'end'
  className?: string
  triggerClassName?: string
  testId?: string
  /** Several may be chosen: `values` are ticked, a pick toggles one and the list stays open. */
  multiple?: { values: readonly string[] }
}

/** What a search leaves: labels containing the text, ignoring case. */
/** The search box: fuzzy like every other, best match first; nothing typed keeps the list as it is. */
export function filterOptions<T extends Pick<DropdownOption, 'label'>>(options: T[], query: string): T[] {
  return query.trim() ? fuzzyFilter(options, query, (option) => option.label) : options
}

/** The nearest enabled option from `from` moving by `step` (±1), clamped at the ends; `from` if none. */
export function stepIndex(options: Pick<DropdownOption, 'disabled'>[], from: number, step: 1 | -1): number {
  for (let index = from + step; index >= 0 && index < options.length; index += step) {
    if (!options[index]!.disabled) return index
  }
  return from
}

/** The first (or last) enabled option, or -1. */
export function edgeIndex(options: Pick<DropdownOption, 'disabled'>[], last: boolean): number {
  const order = options.map((_, index) => index)
  if (last) order.reverse()
  return order.find((index) => !options[index]!.disabled) ?? -1
}

/** Typeahead: the next enabled option after `from` (wrapping) whose label starts with `text`; `from` if none. */
export function typeaheadIndex(options: Pick<DropdownOption, 'label' | 'disabled'>[], from: number, text: string): number {
  const query = text.toLowerCase()
  for (let step = 1; step <= options.length; step += 1) {
    const index = (((from + step) % options.length) + options.length) % options.length
    const option = options[index]!
    if (!option.disabled && option.label.toLowerCase().startsWith(query)) return index
  }
  return from
}

export type DropdownKeyAction =
  | { type: 'move'; index: number }
  | { type: 'pick'; index: number }
  | { type: 'close'; focusTrigger: boolean }
  | { type: 'typeahead'; char: string }
  | { type: 'footer' }
  | { type: 'none' }

/** What a key does in the open list (pure, so every case is unit-tested). */
export function listKeyAction(key: string, highlight: number, options: Pick<DropdownOption, 'disabled'>[], modifiers = false,
  tab: { shift: boolean; footer: boolean } = { shift: false, footer: false }): DropdownKeyAction {
  switch (key) {
    case 'ArrowDown': return { type: 'move', index: highlight < 0 ? edgeIndex(options, false) : stepIndex(options, highlight, 1) }
    case 'ArrowUp': return { type: 'move', index: highlight < 0 ? edgeIndex(options, true) : stepIndex(options, highlight, -1) }
    case 'Home': return { type: 'move', index: edgeIndex(options, false) }
    case 'End': return { type: 'move', index: edgeIndex(options, true) }
    case 'Enter':
    case ' ':
      // ⌘↵ / Ctrl+Enter is the page's Send: in an open list it does nothing.
      return !modifiers && highlight >= 0 && options[highlight] && !options[highlight]!.disabled ? { type: 'pick', index: highlight } : { type: 'none' }
    case 'Escape': return { type: 'close', focusTrigger: true }
    // Tab goes on to the footer's actions when there are any (they stay keyboard-reachable).
    case 'Tab': return !tab.shift && tab.footer ? { type: 'footer' } : { type: 'close', focusTrigger: false }
    default:
      return key.length === 1 && !modifiers ? { type: 'typeahead', char: key } : { type: 'none' }
  }
}

export type FooterKeyAction = 'list' | 'leave' | 'close' | 'none'

/**
 * A key on the footer's action `index` of `count`: Shift+Tab on the first goes
 * back to the list; Tab on the last leaves (closed, moving on from the
 * trigger); Escape closes with focus on the trigger; Tab between actions is
 * the browser's own.
 */
export function footerKeyAction(key: string, shift: boolean, index: number, count: number): FooterKeyAction {
  if (key === 'Escape') return 'close'
  if (key !== 'Tab') return 'none'
  if (shift) return index <= 0 ? 'list' : 'none'
  return index >= count - 1 ? 'leave' : 'none'
}

/** The keys that open the closed list from the trigger. */
export function opensList(key: string): boolean {
  return key === 'Enter' || key === ' ' || key === 'ArrowDown' || key === 'ArrowUp'
}

export interface MenuPlacement { top: number; left: number; width: number; maxHeight: number; above: boolean }

const GAP = 4
const EDGE = 8
const MAX_HEIGHT = 256

/**
 * Where the list goes: under the trigger, or above it when there is clearly
 * more room there; never past the viewport's edges (8px margin); as high as
 * the room allows (at most 256px).
 */
export function placeMenu(trigger: { top: number; bottom: number; left: number; right: number; width: number },
  viewport: { width: number; height: number }, minWidth = 0, align: 'start' | 'end' = 'start', tallest = MAX_HEIGHT): MenuPlacement {
  const width = Math.min(Math.max(trigger.width, minWidth), viewport.width - 2 * EDGE)
  const below = viewport.height - trigger.bottom - GAP - EDGE
  const aboveRoom = trigger.top - GAP - EDGE
  const above = below < Math.min(tallest, 160) && aboveRoom > below
  const maxHeight = Math.max(0, Math.min(tallest, above ? aboveRoom : below))
  const preferred = align === 'end' ? trigger.right - width : trigger.left
  const left = Math.min(Math.max(EDGE, preferred), viewport.width - EDGE - width)
  return { top: above ? trigger.top - GAP : trigger.bottom + GAP, left, width, maxHeight, above }
}

export function Dropdown(props: DropdownProps): ReactElement {
  const [query, setQuery] = useState('')
  const options = props.onSearch ? props.options : filterOptions(props.options, query)
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(-1)
  const [placement, setPlacement] = useState<MenuPlacement | null>(null)
  const typed = useRef({ text: '', at: 0 })
  const pointer = useRef<{ x: number; y: number } | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const footer = useRef<HTMLDivElement>(null)
  // No next element is not leaving: Safari blurs to nothing when a button inside is pressed. Outside presses close through mousedown.
  const closeWhenFocusLeaves = (event: FocusEvent): void => {
    const next = event.relatedTarget as Node | null
    if (next !== null && !popup.current?.contains(next) && next !== trigger.current) setOpen(false)
  }
  const footerActions = (): HTMLElement[] => Array.from(footer.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])') ?? [])
  const id = useId()
  const optionId = (index: number) => `${id}-option-${index}`

  const measure = (): MenuPlacement | null => {
    const rect = trigger.current?.getBoundingClientRect()
    return rect ? placeMenu(rect, { width: window.innerWidth, height: window.innerHeight }, props.menuWidth, props.align, props.menuMaxHeight) : null
  }
  const show = (): void => {
    if (props.disabled) return
    const index = props.options.findIndex((option) => option.value === props.value && !option.disabled)
    setQuery('')
    props.onSearch?.('')
    setHighlight(index >= 0 ? index : edgeIndex(props.options, false))
    // Placed before the first paint: a hidden list could not take focus.
    setPlacement(measure())
    setOpen(true)
  }
  const close = (focusTrigger: boolean): void => {
    setOpen(false)
    if (focusTrigger) trigger.current?.focus()
  }
  const pick = (index: number): void => {
    const option = options[index]
    if (!option || option.disabled) return
    props.onChange(option.value)
    if (!props.multiple) close(true)
  }

  // Placed again when the window scrolls or resizes.
  useEffect(() => {
    if (!open) return
    const place = (): void => setPlacement(measure())
    const onScroll = (event: Event): void => {
      if (!(event.target instanceof Node && popup.current?.contains(event.target))) place()
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [open, props.menuWidth, props.align])
  useEffect(() => {
    if (!open) return
    ;(search.current ?? list.current)?.focus({ preventScroll: true })
    const outside = (event: MouseEvent): void => {
      const target = event.target as Node
      if (!trigger.current?.contains(target) && !popup.current?.contains(target)) setOpen(false)
    }
    document.addEventListener('mousedown', outside)
    return () => document.removeEventListener('mousedown', outside)
  }, [open])
  useEffect(() => {
    if (open && highlight >= 0) document.getElementById(optionId(highlight))?.scrollIntoView?.({ block: 'nearest' })
  })
  // A disabled dropdown never stays open.
  useEffect(() => {
    if (props.disabled && open) setOpen(false)
  }, [props.disabled, open])

  const onTriggerKey = (event: KeyboardEvent): void => {
    if (!open && opensList(event.key)) {
      event.preventDefault()
      show()
    }
  }
  const onListKey = (event: KeyboardEvent): void => {
    // Nothing typed in the list reaches the page's own shortcuts.
    event.stopPropagation()
    const action = listKeyAction(event.key, highlight, options, event.metaKey || event.ctrlKey || event.altKey, { shift: event.shiftKey, footer: footerActions().length > 0 })
    switch (action.type) {
      case 'move':
        event.preventDefault()
        if (action.index >= 0) setHighlight(action.index)
        return
      case 'pick':
        event.preventDefault()
        return pick(action.index)
      case 'close':
        if (action.focusTrigger) {
          event.preventDefault()
          event.nativeEvent.stopImmediatePropagation()
        }
        // Tab: focus goes back to the trigger first, so the browser's own Tab moves on from it.
        trigger.current?.focus()
        return setOpen(false)
      case 'footer':
        event.preventDefault()
        footerActions()[0]?.focus()
        return
      case 'typeahead': {
        const now = Date.now()
        typed.current = { text: now - typed.current.at < 700 ? typed.current.text + action.char : action.char, at: now }
        setHighlight(typeaheadIndex(options, highlight, typed.current.text))
        return
      }
      case 'none':
        if (event.key === 'Enter' || event.key === ' ') event.preventDefault()
    }
  }

  // The search box takes what it can type; the rest works as in the list.
  const onSearchKey = (event: KeyboardEvent): void => {
    event.stopPropagation()
    if (event.key === 'Home' || event.key === 'End' || (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey)) return
    onListKey(event)
  }

  const renderOption = (option: DropdownOption, index: number): ReactElement => {
    const selected = props.multiple ? props.multiple.values.includes(option.value) : option.value === props.value
    return (
      <Fragment key={`${option.group ?? ''}:${option.value}`}>
      {option.separated && <div aria-hidden="true" className="my-1 border-t border-border" />}
      <div
        id={optionId(index)}
        role="option"
        data-value={option.value}
        aria-selected={selected}
        aria-disabled={option.disabled || undefined}
        title={option.hint}
        data-highlighted={index === highlight || undefined}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => pick(index)}
        // Only a pointer that really moved: a list opening under a resting pointer must not steal the keyboard's place.
        onMouseMove={(event) => {
          const moved = pointer.current?.x !== event.clientX || pointer.current?.y !== event.clientY
          pointer.current = { x: event.clientX, y: event.clientY }
          if (moved && !option.disabled && index !== highlight) setHighlight(index)
        }}
        className={cn(
          'flex w-full items-center gap-2 px-2 py-1.5 text-xs transition-colors',
          option.disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
          index === highlight && 'bg-accent text-accent-foreground',
          selected && 'font-medium',
          option.muted && 'italic text-muted-foreground',
        )}
      >
        <Check className={cn('h-3.5 w-3.5 shrink-0 text-primary', selected ? 'opacity-100' : 'opacity-0')} aria-hidden="true" />
        {option.icon}
        <span className="min-w-0 flex-1 truncate">{option.label}</span>
        {option.trailing}
      </div>
      </Fragment>
    )
  }

  const indexed = options.map((option, index) => [option, index] as const)
  const known = new Set((props.groups ?? []).map((group) => group.key))
  const ungrouped = indexed.filter(([option]) => option.group === undefined || !known.has(option.group))
  const portalTarget = typeof document === 'undefined' ? null : trigger.current?.closest('.pg-workbench') ?? document.body

  return (
    <div data-pg-field="" className={cn('relative h-7', props.className)} data-testid={props.testId} onMouseMove={(event) => { pointer.current = { x: event.clientX, y: event.clientY } }}>
      <button
        ref={trigger}
        type="button"
        aria-label={props.label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${id}-list` : undefined}
        disabled={props.disabled}
        title={props.title}
        onClick={() => (open ? close(true) : show())}
        onKeyDown={onTriggerKey}
        className={cn(
          'flex h-full w-full items-center justify-between border border-input bg-transparent px-2.5 text-xs transition-colors',
          'hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50',
          open && 'ring-1 ring-ring',
          props.triggerClassName,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">{props.children}</span>
        <ChevronDown className={cn('ml-1.5 h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>
      {open && portalTarget && createPortal(
        <div
          ref={popup}
          data-pg-overlay=""
          data-placement={placement?.above ? 'above' : 'below'}
          style={placement ? {
            position: 'fixed', left: placement.left, width: placement.width, maxHeight: placement.maxHeight,
            ...(placement.above ? { bottom: window.innerHeight - placement.top } : { top: placement.top }),
          } : { position: 'fixed', visibility: 'hidden' }}
          className="pg-pop-in z-[105] flex flex-col overflow-hidden border border-input bg-popover text-popover-foreground shadow-md ring-1 ring-border"
        >
          {props.searchLabel && (
            // No hint text inside the box: the magnifier says what it is, its name is for a screen reader.
            <label className="relative block shrink-0 border-b border-border">
            <Search aria-hidden="true" className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              ref={search}
              type="text"
              aria-label={props.searchLabel}
              autoComplete="off"
              spellCheck={false}
              aria-controls={`${id}-list`}
              aria-activedescendant={highlight >= 0 ? optionId(highlight) : undefined}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                props.onSearch?.(event.target.value)
                setHighlight(edgeIndex(props.onSearch ? props.options : filterOptions(props.options, event.target.value), false))
              }}
              onKeyDown={onSearchKey}
              onBlur={closeWhenFocusLeaves}
              className="h-8 w-full bg-transparent pl-8 pr-2.5 text-xs text-foreground focus:outline-none"
            />
            </label>
          )}
          <div
            ref={list}
            id={`${id}-list`}
            role="listbox"
            aria-multiselectable={props.multiple ? true : undefined}
            aria-label={props.listLabel}
            tabIndex={-1}
            aria-activedescendant={highlight >= 0 ? optionId(highlight) : undefined}
            onKeyDown={onListKey}
            onBlur={closeWhenFocusLeaves}
            className="min-h-0 flex-1 overflow-y-auto p-1 focus:outline-none"
          >
            {ungrouped.map(([option, index]) => renderOption(option, index))}
            {(props.groups ?? []).map((group) => {
              const members = indexed.filter(([option]) => option.group === group.key)
              if (members.length === 0) return null
              return (
                <div key={group.key} role="group" aria-labelledby={`${id}-group-${group.key}`}>
                  <div id={`${id}-group-${group.key}`} className="px-2 pb-0.5 pt-1.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">{group.label}</div>
                  {members.map(([option, index]) => renderOption(option, index))}
                </div>
              )
            })}
            {options.length === 0 && (props.createFromSearch && query.trim() !== ''
              ? <button type="button" className="w-full truncate rounded-tip px-2 py-2 text-left text-sm hover:bg-accent" data-testid="dropdown-create" onClick={() => { props.createFromSearch!.onCreate(query.trim()); close(false) }}>{props.createFromSearch.label(query.trim())}</button>
              : <div className="px-2 py-3 text-center text-xs text-muted-foreground" data-testid="dropdown-empty">{props.empty ?? t('kit.nothingToChoose')}</div>
            )}
          </div>
          {props.footer && (
            <div
              ref={footer}
              onKeyDown={(event) => {
                event.stopPropagation()
                const actions = footerActions()
                const action = footerKeyAction(event.key, event.shiftKey, actions.indexOf(document.activeElement as HTMLElement), actions.length)
                if (action === 'list') {
                  event.preventDefault()
                  list.current?.focus()
                } else if (action === 'close') {
                  event.preventDefault()
                  close(true)
                } else if (action === 'leave') {
                  // Focus back on the trigger first, so the browser's own Tab moves on from it.
                  trigger.current?.focus()
                  setOpen(false)
                }
              }}
              onBlur={closeWhenFocusLeaves}
            >
              {props.footer(() => close(true))}
            </div>
          )}
        </div>,
        portalTarget,
      )}
    </div>
  )
}
