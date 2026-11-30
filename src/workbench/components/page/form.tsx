import { copyTextToClipboard } from '../../lib/clipboard'
import { useId, useState, type ReactElement, type ReactNode } from 'react'
import { Check, Copy, Info } from 'lucide-react'

import { cn } from '../../features/workbench/cn'
import { FIELD_FOCUS, FOCUS } from './controls'
import { t } from '../../lib/i18n'
import { splitFailure } from '../../lib/failure'
import { untrustedNodes } from './untrusted'

// The product's form parts: one control height, sentence-case English labels, a short muted help line under them, one
// switch. Theme tokens only: nothing here can come out dark on a light page.

export const INPUT = `h-[34px] w-full border border-input bg-transparent px-2.5 text-sm text-foreground placeholder:text-muted-foreground disabled:opacity-50 aria-[invalid=true]:border-destructive ${FIELD_FOCUS}`

export function Switch(props: { label: string; checked: boolean; onChange(checked: boolean): void; disabled?: boolean; describedBy?: string }): ReactElement {
  return (
    <button type="button" role="switch" aria-checked={props.checked} aria-label={props.label} aria-describedby={props.describedBy} disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
      className={cn('relative inline-flex h-5 w-9 shrink-0 rounded-round transition-colors disabled:cursor-not-allowed disabled:opacity-50', FOCUS, props.checked ? 'bg-primary' : 'bg-muted-foreground/40')}>
      {/* ON: the knob takes the colour drawn on primary, so it shows on a near-white primary in dark too. It moves
          by `left`, not a translate: WebKit left a translated knob in the OFF place. */}
      <span aria-hidden="true" className={cn('absolute top-0.5 h-4 w-4 rounded-round shadow-sm transition-[left] motion-reduce:transition-none', props.checked ? 'left-4.5 bg-primary-foreground' : 'left-0.5 bg-white')} />
    </button>
  )
}

/** An explanation: an info mark with the words as its tooltip, on hover and keyboard focus; the words stay readable to a screen reader. */
export function Hint(props: { id?: string; children: ReactNode }): ReactElement {
  if (typeof props.children !== 'string') return <span id={props.id} className="text-xs leading-[18px] text-muted-foreground">{props.children}</span>
  return (
    <span tabIndex={0} data-tip={props.children} className={cn('inline-flex shrink-0 cursor-help align-middle text-muted-foreground', FOCUS)}>
      <Info className="h-3.5 w-3.5" aria-hidden="true" />
      <span id={props.id} className="sr-only">{props.children}</span>
    </span>
  )
}

/** One idea per row: the label and a short help line on the left, its control on the right. */
export function SettingRow(props: { label: string; help?: ReactNode; control: (describedBy: string | undefined) => ReactNode; children?: ReactNode }): ReactElement {
  const id = useId()
  const describedBy = props.help === undefined ? undefined : id
  return (
    <div className="border-t border-border py-2.5 first:border-t-0">
      {/* Label left, control beside it in its own column: a wide page never strands the control at the far edge. */}
      <div className="grid items-center gap-x-8 gap-y-2 md:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-sm font-medium leading-5">{props.label}{props.help !== undefined && <Hint id={id}>{props.help}</Hint>}</div>
        </div>
        <div className="min-w-0">{props.control(describedBy)}</div>
      </div>
      {props.children}
    </div>
  )
}

export function SwitchRow(props: { label: string; help?: ReactNode; checked: boolean; onChange(checked: boolean): void; disabled?: boolean; children?: ReactNode }): ReactElement {
  return (
    <SettingRow label={props.label} help={props.help} control={(describedBy) => <Switch label={props.label} checked={props.checked} onChange={props.onChange} disabled={props.disabled} describedBy={describedBy} />}>
      {props.children}
    </SettingRow>
  )
}

export function NumberRow(props: { label: string; help?: ReactNode; value: number; min: number; unit?: string; onChange(value: number): void; disabled?: boolean }): ReactElement {
  return (
    <SettingRow label={props.label} help={props.help} control={(describedBy) => (
      <span className="flex items-center gap-2 whitespace-nowrap text-sm text-muted-foreground">
        <input type="number" aria-label={props.label} aria-describedby={describedBy} min={props.min} required value={props.value} disabled={props.disabled}
          onChange={(event) => props.onChange(Number(event.target.value))} className={cn(INPUT, 'w-24 tabular-nums')} />
        {props.unit}
      </span>
    )} />
  )
}

export type TileTone = 'primary' | 'success' | 'violet' | 'warning' | 'neutral'
/** Monochrome: a tile marks a section, it means nothing by colour. */
const TILE_CLASS = 'rounded-tip bg-muted text-muted-foreground'

/** A tinted icon tile: a section's or a row's mark. */
export function IconTile(props: { icon: ReactNode; tone?: TileTone; small?: boolean }): ReactElement {
  return (
    <span aria-hidden="true" className={cn('inline-flex shrink-0 items-center justify-center', TILE_CLASS, props.small ? 'h-7 w-7 [&>svg]:h-3.5 [&>svg]:w-3.5' : 'h-8 w-8 [&>svg]:h-4 [&>svg]:w-4')}>
      {props.icon}
    </span>
  )
}

/** A section card: optional coloured number, icon tile, title, one line of description, optional count or action at its right. */
export function SectionCard(props: { title: string; description?: ReactNode; /** A real action warning: stays on screen. */ warning?: ReactNode; icon?: ReactNode; tone?: TileTone; step?: number; count?: ReactNode; aside?: ReactNode; children?: ReactNode; className?: string }): ReactElement {
  return (
    <section aria-label={props.title} className={cn('pg-card flex flex-col p-4', props.className)}>
      <div className="flex items-center gap-3">
        {props.step !== undefined && <span aria-hidden="true" className={cn('inline-flex h-7 w-7 shrink-0 items-center justify-center text-sm font-semibold', TILE_CLASS)}>{props.step}</span>}
        {props.icon !== undefined && <IconTile icon={props.icon} tone={props.tone} />}
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-1.5 text-sm font-semibold leading-6">{props.title}{props.description !== undefined && <Hint>{props.description}</Hint>}</h3>
          {props.warning !== undefined && <p className="text-xs leading-[18px] text-warning">{props.warning}</p>}
        </div>
        {props.count !== undefined && <span className="rounded-round bg-muted px-2.5 text-xs font-medium leading-6 text-muted-foreground">{props.count}</span>}
        {props.aside}
      </div>
      {props.children !== undefined && <div className="mt-2 flex min-h-0 flex-col">{props.children}</div>}
    </section>
  )
}

/** A label above its control, with a helper line and an error next to the field (pass `error` as null while there is none). */
export function FormField(props: { label: string; help?: ReactNode; aside?: ReactNode; error?: string | null; children: ReactNode; className?: string }): ReactElement {
  return (
    <label className={cn('flex min-w-0 max-w-2xl flex-col gap-1.5', props.className)}>
      <span className="flex items-center gap-1.5 text-sm font-medium leading-5">{props.label}{props.help !== undefined && <Hint>{props.help}</Hint>}
        {props.aside !== undefined && <span className="ml-auto font-mono text-xs font-normal text-muted-foreground">{props.aside}</span>}</span>
      {props.children}
      {props.error ? <span role="alert" className="pg-message-in text-xs leading-[18px] text-destructive">{props.error}</span>
        // A field that can show an error keeps its line, so the error never pushes the form down.
        : props.error !== undefined && <span className="min-h-[18px]" aria-hidden="true" />}
    </label>
  )
}

/** A real choice between a few options: one card each, title and a line of description. */
export function RadioCards<V extends string>(props: { legend: string; name: string; value: V; options: Array<{ value: V; title: string; help?: string }>; onChange(value: V): void; disabled?: boolean; columns?: 1 | 2 | 3 }): ReactElement {
  return (
    <fieldset className={cn('grid gap-2', props.columns === 2 && 'sm:grid-cols-2', props.columns === 3 && 'sm:grid-cols-3')}>
      <legend className="sr-only">{props.legend}</legend>
      {props.options.map((option) => (
        <label key={option.value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-control border border-solid px-3 py-2 transition-colors hover:bg-accent/60', props.value === option.value && 'pg-page-current bg-primary/5')}>
          <input type="radio" name={props.name} value={option.value} checked={props.value === option.value} disabled={props.disabled} onChange={() => props.onChange(option.value)} className="mt-0.5 h-4 w-4 shrink-0 accent-[var(--color-primary)]" />
          <span className="flex min-w-0 flex-col">
            <span className="flex items-center gap-1.5 text-sm font-medium leading-5">{option.title}{option.help !== undefined && <Hint>{option.help}</Hint>}</span>
          </span>
        </label>
      ))}
    </fieldset>
  )
}

/** A real number at the top of a list; no trend, no percentage. */
export function StatCard(props: { label: string; value: number; icon: ReactNode; tone?: TileTone }): ReactElement {
  return (
    <div className="pg-card flex items-center gap-2.5 px-3 py-2">
      <span className="max-sm:hidden"><IconTile icon={props.icon} tone={props.tone} /></span>
      <div className="min-w-0">
        <div className="text-xs leading-[18px] text-muted-foreground">{props.label}</div>
        <div className="text-lg font-semibold leading-6 tabular-nums">{props.value}</div>
      </div>
    </div>
  )
}

/** An outcome line: muted when fine, red (and announced at once) when not. */
export function FormMessage(props: { error?: boolean; children: ReactNode }): ReactElement {
  const failure = props.error && typeof props.children === 'string' ? splitFailure(props.children) : null
  return <p role={props.error ? 'alert' : 'status'} title={failure?.detail} className={cn('pg-message-in text-xs leading-[18px]', props.error ? 'text-destructive' : 'text-muted-foreground')}>{failure?.text ?? props.children}</p>
}

/** An identifier stays out of sight: this small action copies it; the full value is the tooltip. */
export function CopyId(props: { value: string; label?: string; showValue?: boolean; plain?: boolean; /** Where space is short: the icon, the label as its name. */ iconOnly?: boolean }): ReactElement {
  const [copied, setCopied] = useState(false)
  const label = props.label ?? t('kit.copyId')
  const copy = async (): Promise<void> => {
    try { await copyTextToClipboard(props.value); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { setCopied(false) }
  }
  if (props.showValue) return (
    <span className="flex w-full min-w-0 items-center gap-2">
      <span className={cn('min-w-0 flex-1 truncate', props.plain ? 'text-sm' : 'font-mono text-xs text-muted-foreground')} title={props.value}>{untrustedNodes(props.value)}</span>
      <button type="button" aria-label={label} title={label} onClick={() => void copy()} className={`inline-flex h-7 shrink-0 items-center gap-1.5 border border-input bg-card px-2 text-xs font-medium text-foreground transition-colors hover:bg-accent ${FOCUS}`}>
        {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      </button>
    </span>
  )
  if (props.iconOnly) return (
    <button type="button" title={copied ? t('common.copied') : label} aria-label={label} onClick={() => void copy()}
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-tip text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${FOCUS}`}>
      {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
    </button>
  )
  return (
    <button type="button" title={props.value} aria-label={label} onClick={() => void copy()}
      className={`inline-flex h-7 items-center gap-1.5 px-1.5 -mx-1.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground ${FOCUS}`}>
      {copied ? <Check className="h-3.5 w-3.5" aria-hidden="true" /> : <Copy className="h-3.5 w-3.5" aria-hidden="true" />}
      {copied ? t('common.copied') : label}
    </button>
  )
}
