import { useEffect, useRef, useState, type ReactElement } from 'react'
import { List, Plus } from 'lucide-react'

import { Dropdown, type DropdownOption } from '../../features/workbench/Dropdown'
import { ICON_BUTTON } from './controls'
import { INPUT } from './form'
import { t } from '../../lib/i18n'

const CREATE = '\u0000create-new'
const same = (left: string, right: string): boolean => left.trim().toLowerCase() === right.trim().toLowerCase()

/** The list: suggestions, then the names taken, deduped ignoring case; taken ones can't be picked and say why; the current value always can. */
export function creatableOptions(input: { suggestions: string[]; used: Array<{ name: string; why: string }>; value: string; createLabel: string }): DropdownOption[] {
  const names: string[] = []
  for (const name of [input.value, ...input.suggestions, ...input.used.map((entry) => entry.name)]) {
    if (name.trim() !== '' && !names.some((known) => same(known, name))) names.push(name)
  }
  const options = names.map((name): DropdownOption => {
    const taken = same(name, input.value) ? undefined : input.used.find((entry) => same(entry.name, name))
    return taken ? { value: name, label: t('kit.takenOption', { name, why: taken.why }), disabled: true } : { value: name, label: name }
  })
  return [...options, { value: CREATE, label: input.createLabel, icon: <Plus className="h-3.5 w-3.5" aria-hidden="true" />, separated: true }]
}

/** A dropdown of known names whose last row, t('kit.createNew'), turns it into a text field, with a small way back. Validation where it is saved stays the rule. */
export function CreatableSelect(props: {
  label: string
  value: string
  onChange(value: string): void
  suggestions: string[]
  used?: Array<{ name: string; why: string }>
  placeholder?: string
  createLabel?: string
  disabled?: boolean
}): ReactElement {
  const used = props.used ?? []
  const [creating, setCreating] = useState(false)
  const [before, setBefore] = useState('')
  const root = useRef<HTMLDivElement>(null)
  const refocus = useRef<'input' | 'button' | null>(null)
  useEffect(() => {
    if (refocus.current === null) return
    root.current?.querySelector<HTMLElement>(refocus.current)?.focus()
    refocus.current = null
  }, [creating])
  const back = (): void => { props.onChange(before); setCreating(false); refocus.current = 'button' }
  const taken = creating ? used.find((entry) => same(entry.name, props.value)) : undefined
  return (
    <div ref={root} className="flex min-w-0 flex-col gap-1.5">
      {creating ? (
        <>
          {/* The way back is part of the control: an icon in its row. */}
          <span className="flex min-w-0 items-center gap-2">
            <input aria-label={props.label} className={INPUT} value={props.value} disabled={props.disabled} onChange={(event) => props.onChange(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); back() } }} />
            <button type="button" aria-label={t('kit.backToList')} data-tip={t('kit.backToList')} className={`${ICON_BUTTON} h-[34px] w-[34px] border border-input [&>svg]:h-4 [&>svg]:w-4`} onClick={back}><List aria-hidden="true" /></button>
          </span>
          {taken && <span role="alert" className="text-[13px] leading-[18px] text-destructive">{t('kit.taken', { name: props.value.trim(), why: taken.why })}</span>}
        </>
      ) : (
        <Dropdown label={props.value ? `${props.label}: ${props.value}` : props.label} listLabel={t('kit.optionsOf', { label: props.label })} value={props.value} disabled={props.disabled}
          options={creatableOptions({ suggestions: props.suggestions, used, value: props.value, createLabel: props.createLabel ?? t('kit.createNew') })}
          onChange={(value) => {
            if (value !== CREATE) { props.onChange(value); return }
            setBefore(props.value); props.onChange(''); setCreating(true); refocus.current = 'input'
          }}
          className="h-[34px] w-full" triggerClassName="bg-transparent text-sm text-foreground">
          <span className={props.value ? 'truncate' : 'truncate text-muted-foreground'}>{props.value || (props.placeholder ?? t('common.choose'))}</span>
        </Dropdown>
      )}
    </div>
  )
}
