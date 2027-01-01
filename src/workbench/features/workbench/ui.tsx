import { useCallback, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactElement, type ReactNode, type Ref } from 'react'

import { cn } from './cn'
import { VariableInput, variableColor } from './variableFormat'

// The workbench's UI primitives: the class strings of Penguin's own
// src/components/ui/button.tsx, badge.tsx and resizable-panels.tsx.

const BUTTON_BASE = 'inline-flex rounded-control items-center justify-center gap-2 whitespace-nowrap text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 cursor-pointer'
const BUTTON_VARIANTS = {
  default: 'bg-primary text-primary-foreground hover:bg-primary/90',
  destructive: 'bg-destructive text-destructive-foreground hover:bg-destructive/90',
  outline: 'border border-input bg-transparent hover:bg-accent hover:text-accent-foreground',
  secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/80',
  ghost: 'hover:bg-accent hover:text-accent-foreground',
  link: 'text-primary underline-offset-4 hover:underline',
} as const
const BUTTON_SIZES = {
  default: 'h-[34px] px-3',
  sm: 'h-8 px-2.5 text-xs',
  lg: 'h-10 px-4',
  icon: 'h-8 w-8',
} as const

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** React 19 passes a ref as a prop; it reaches the button with the rest. */
  ref?: Ref<HTMLButtonElement>
  variant?: keyof typeof BUTTON_VARIANTS
  size?: keyof typeof BUTTON_SIZES
}

export function Button({ variant = 'default', size = 'default', className, type = 'button', ...props }: ButtonProps): ReactElement {
  return <button type={type} className={cn(BUTTON_BASE, BUTTON_VARIANTS[variant], BUTTON_SIZES[size], className)} {...props} />
}

const BADGE_VARIANTS = {
  default: 'border-transparent bg-primary text-primary-foreground',
  secondary: 'border-transparent bg-secondary text-secondary-foreground',
  destructive: 'border-transparent bg-destructive text-destructive-foreground',
  outline: 'text-foreground',
  success: 'border-transparent bg-success/20 text-success',
} as const

export function Badge({ variant = 'default', className, ...props }: HTMLAttributes<HTMLSpanElement> & { variant?: keyof typeof BADGE_VARIANTS }): ReactElement {
  return <span className={cn('inline-flex items-center rounded-tip border px-2 py-0.5 text-xs font-medium transition-colors', BADGE_VARIANTS[variant], className)} {...props} />
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Two panes with a drag handle (Penguin's ResizablePanels). Besides Penguin's
 * ratio bounds, each side keeps a minimum width in pixels, and the handle
 * also moves with the arrow keys.
 */
export function ResizablePanels(props: {
  left: ReactNode
  right: ReactNode
  defaultRatio?: number
  minRatio?: number
  maxRatio?: number
  minLeftPx?: number
  minRightPx?: number
  label: string
}): ReactElement {
  const { defaultRatio = 0.5, minRatio = 0.2, maxRatio = 0.8, minLeftPx = 0, minRightPx = 0 } = props
  const [ratio, setRatio] = useState(defaultRatio)
  const containerRef = useRef<HTMLDivElement>(null)
  const bounds = useCallback((): [number, number] => {
    const width = containerRef.current?.getBoundingClientRect().width ?? 0
    if (width <= 0) return [minRatio, maxRatio]
    const low = Math.max(minRatio, minLeftPx / width)
    const high = Math.min(maxRatio, 1 - minRightPx / width)
    return low <= high ? [low, high] : [0.5, 0.5]
  }, [minRatio, maxRatio, minLeftPx, minRightPx])
  const onMouseDown = useCallback((event: ReactMouseEvent) => {
    event.preventDefault()
    const onMove = (move: MouseEvent): void => {
      const rect = containerRef.current?.getBoundingClientRect()
      if (!rect || rect.width <= 0) return
      const [low, high] = bounds()
      setRatio(clamp((move.clientX - rect.left) / rect.width, low, high))
    }
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [bounds])
  const [low, high] = bounds()
  const shown = clamp(ratio, low, high)
  return (
    // min-w-0: a wide child (long URL, large JSON) must not widen the split.
    <div ref={containerRef} className="relative flex min-h-0 min-w-0 flex-1 max-lg:flex-col max-lg:overflow-y-auto">
      <div style={{ width: `${shown * 100}%`, minWidth: minLeftPx }} className="flex min-h-0 min-w-0 max-lg:w-full! max-lg:min-w-0! max-lg:shrink-0">{props.left}</div>
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={props.label}
        aria-valuemin={Math.round(low * 100)}
        aria-valuemax={Math.round(high * 100)}
        aria-valuenow={Math.round(shown * 100)}
        tabIndex={0}
        className={cn(
          'relative z-10 w-px shrink-0 cursor-col-resize max-lg:hidden',
          'bg-border transition-colors hover:bg-primary/40 active:bg-primary/60 focus-visible:bg-primary/60 focus-visible:outline-none',
          // A hairline to see, 13 px to grab; the grabbed width shows on hover and focus.
          'after:absolute after:inset-y-0 after:-left-1.5 after:-right-1.5 after:transition-colors hover:after:bg-primary/15 focus-visible:after:bg-primary/30',
        )}
        onMouseDown={onMouseDown}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          setRatio(clamp(shown + (event.key === 'ArrowLeft' ? -0.02 : 0.02), low, high))
        }}
      />
      <div style={{ width: `${(1 - shown) * 100}%`, minWidth: minRightPx }} className="flex min-h-0 min-w-0 max-lg:min-h-[320px] max-lg:w-full! max-lg:min-w-0! max-lg:shrink-0">{props.right}</div>
    </div>
  )
}

const ENV_VAR_SPLIT = /(\{\{\s*\w+\s*\}\})/
const ENV_VAR = /^\{\{\s*\w+\s*\}\}$/

/** `{{VAR}}` parts of a URL, for the highlighted chips. */
export function envVarParts(text: string): Array<{ text: string; variable: boolean }> {
  return text.split(ENV_VAR_SPLIT).filter((part) => part !== '').map((part) => ({ text: part, variable: ENV_VAR.test(part) }))
}

/**
 * Penguin's URL input (ui/env-input.tsx): `{{VAR}}` shows as a highlighted
 * chip over the real input, whose own text turns transparent while a
 * variable is present (the caret stays visible).
 */
export function EnvInput(props: { value: string; onChange: (value: string) => void; label: string; title?: string; narrow?: boolean; valueOf?: (name: string) => string; attention?: number; isEmpty?: (name: string) => boolean; onAddValue?: (name: string) => void }): ReactElement {
  const parts = envVarParts(props.value)
  // The chips are wider than the raw text, so a caret over them would sit in the wrong place: editing shows the raw text.
  const [editing, setEditing] = useState(false)
  const chips = !editing && parts.some((part) => part.variable)
  return (
    <div data-pg-env-input="" title={props.title} className={cn('relative h-full min-w-[120px] shrink-0 overflow-hidden font-mono text-xs', props.narrow ? 'max-w-[120px]' : 'max-w-[45%]')}>
      <VariableInput
        type="text"
        aria-label={props.label}
        value={props.value}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onFocus={() => setEditing(true)}
        onBlur={() => setEditing(false)}
        onChange={props.onChange}
        className={cn('absolute inset-0 w-full bg-transparent px-3 outline-none', chips ? 'text-transparent caret-foreground' : 'text-foreground')}
      />
      {/* In flow, so the field is as wide as what it shows, up to the cap. */}
      <span aria-hidden="true" data-testid={chips ? 'client-url-chips' : undefined} className={cn('pointer-events-none relative block truncate whitespace-pre px-3 leading-[32px] max-md:leading-[44px]', chips ? 'text-center' : 'invisible')}>
        {chips
          ? parts.map((part, index) => part.variable
            ? <VariableChip key={`${index}:${props.attention ?? 0}`} text={part.text} testId="client-url-chip" valueOf={props.valueOf} isEmpty={props.isEmpty} attention={props.attention} onMouseDown={(event, name, empty) => {
                event.preventDefault()
                if (props.onAddValue && empty) props.onAddValue(name)
                else event.currentTarget.closest('[data-pg-env-input]')?.querySelector('input')?.focus()
              }} />
            : <span key={index}>{part.text}</span>)
          : props.value}
      </span>
    </div>
  )
}

/** A `{{ NAME }}` at rest: green with a value, orange without, the value on hover. */
function VariableChip(props: { text: string; testId: string; valueOf?: (name: string) => string; isEmpty?: (name: string) => boolean; attention?: number; onMouseDown?: (event: ReactMouseEvent<HTMLSpanElement>, name: string, empty: boolean) => void }): ReactElement {
  const name = props.text.replace(/\{\{\s*(.*?)\s*\}\}/, '$1')
  const empty = props.isEmpty?.(name) ?? false
  return (
    <span title={props.valueOf?.(name)} data-testid={props.testId} data-pg-variable={empty ? 'empty' : 'filled'} onMouseDown={props.onMouseDown && ((event) => props.onMouseDown!(event, name, empty))} className={cn('pointer-events-auto mx-px inline-block cursor-text rounded-tiny px-1 align-middle font-medium leading-5', variableColor(empty, true), props.attention && empty ? 'pg-variable-attention' : undefined)}>{`{{ ${name} }}`}</span>
  )
}

/** A path: at rest a long one loses its start, so the method name stays; editing shows the real text. */
export function PathInput(props: { value: string; onChange: (value: string) => void; label: string; onEditing?: (editing: boolean) => void; valueOf?: (name: string) => string; isEmpty?: (name: string) => boolean }): ReactElement {
  const [editing, setEditing] = useState(false)
  const shown = !editing && props.value !== ''
  const edit = (on: boolean): void => { setEditing(on); props.onEditing?.(on) }
  return (
    <span data-pg-path-input="" className="relative flex h-full min-w-0 flex-1 items-center font-mono text-xs" title={props.value || undefined}>
      <VariableInput
        aria-label={props.label}
        value={props.value}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        onFocus={() => edit(true)}
        onBlur={() => edit(false)}
        onChange={props.onChange}
        className={cn('h-full w-full min-w-0 bg-transparent outline-none', shown ? 'text-transparent caret-foreground' : 'text-foreground')}
      />
      {shown && <span aria-hidden="true" data-testid="client-path-shown" className="pointer-events-none absolute inset-0 truncate text-left leading-[32px] text-foreground max-md:leading-[44px] [direction:rtl]"><bdi>{envVarParts(props.value).map((part, index) => part.variable ? <VariableChip key={index} text={part.text} testId="client-path-chip" valueOf={props.valueOf} isEmpty={props.isEmpty} onMouseDown={(event) => { event.preventDefault(); event.currentTarget.closest('[data-pg-path-input]')?.querySelector('input')?.focus() }} /> : <span key={index}>{part.text}</span>)}</bdi></span>}
    </span>
  )
}

/** A fixed-px column with a drag handle on its right edge (the explorer). */
export function ResizableColumn(props: { children: ReactNode; defaultWidth: number; minWidth: number; maxWidth: number; label: string; rootProps?: HTMLAttributes<HTMLDivElement> }): ReactElement {
  const [width, setWidth] = useState(props.defaultWidth)
  const onMouseDown = (event: ReactMouseEvent): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = width
    const onMove = (move: MouseEvent): void => setWidth(clamp(startWidth + move.clientX - startX, props.minWidth, props.maxWidth))
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
    }
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }
  return (
    <div {...props.rootProps} className={cn('relative flex h-full shrink-0', props.rootProps?.className)} style={{ width }}>
      {props.children}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={props.label}
        aria-valuemin={props.minWidth}
        aria-valuemax={props.maxWidth}
        aria-valuenow={width}
        tabIndex={0}
        className="absolute inset-y-0 -right-0.5 z-20 w-1 cursor-col-resize transition-colors max-md:hidden hover:bg-primary/40 focus-visible:bg-primary/60 focus-visible:outline-none"
        onMouseDown={onMouseDown}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          setWidth((current) => clamp(current + (event.key === 'ArrowLeft' ? -16 : 16), props.minWidth, props.maxWidth))
        }}
      />
    </div>
  )
}
