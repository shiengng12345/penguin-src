// Where a variable's value is saved, and the form that saves it: the `{{` list's "Add NAME" row (a centred popup, see
// VariableMenu) and the URL tag's "click to add one" (under the URL bar).
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactElement } from 'react'
import { Braces, FileText, User } from 'lucide-react'

import { t, tx } from '../../lib/i18n'
import { cn } from './cn'

const FIELD = 'rounded-control h-8 w-full border border-input bg-transparent px-2.5 font-mono text-xs text-foreground placeholder:font-sans placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/30'
const LABEL = 'mb-1 block text-[11px] text-muted-foreground'
export const KBD = 'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-tiny border border-border bg-muted px-1 font-sans text-[11px] leading-none text-muted-foreground'

/** Whose value it becomes: my own for the site and environment, or this request's own. */
export type VariableTarget = 'mine' | 'request'

/** My own first; without a site and environment, the request's own. */
export function variableTarget(canMine = true): VariableTarget {
  return canMine ? 'mine' : 'request'
}

/** What the page lets this person save, and how. */
export interface VariableAddTargets {
  /** "CP · QAT"; null with no site and environment chosen (then only the request's own). */
  place: string | null
  /** May keep a value of their own. */
  canMine: boolean
  /** May keep it as this request's own variable. */
  canRequest: boolean
  save(target: VariableTarget, value: string, name: string): Promise<boolean>
}

const ICONS = { mine: User, request: FileText } as const

export function VariableAddForm(props: VariableAddTargets & {
  name: string
  /** A new variable ("Add NAME"): its name can be changed, and the title says so. */
  adding: boolean
  /** In the centred popup: a larger title, a line under it, and the save inserts the name too. */
  dialog?: boolean
  onSaved(name: string): void
  /** Cancel or Escape: the field gets its focus back. */
  onCancel(): void
  /** A click outside: closed, the focus where the click put it. */
  onAway?(): void
  /** Clicks inside these (besides the form) do not count as outside. */
  inside?: string
  className?: string
}): ReactElement {
  const enabled = { mine: props.canMine && props.place !== null, request: props.canRequest }
  const [target, setTarget] = useState<VariableTarget>(() => variableTarget(enabled.mine))
  const [name, setName] = useState(props.name)
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLFormElement>(null)
  const mounted = useRef(true)
  const named = /^\w+$/.test(name.trim())
  const ready = value !== '' && named && enabled[target]
  useEffect(() => {
    mounted.current = true
    const away = (event: MouseEvent): void => {
      const node = event.target as Element | null
      // The press that opened this form reaches here too: it is on its tag, not away from it.
      if (!root.current?.contains(node) && !(props.inside && node?.closest?.(props.inside))) (props.onAway ?? props.onCancel)()
    }
    document.addEventListener('mousedown', away)
    return () => { mounted.current = false; document.removeEventListener('mousedown', away) }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the handlers are recreated every render
  }, [])
  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!ready || busy) return
    setBusy(true)
    const saved = await props.save(target, value, name.trim())
    // Cancelled or replaced meanwhile: the value is kept, nothing else happens here.
    if (!mounted.current) return
    setBusy(false)
    if (saved) props.onSaved(name.trim())
  }
  // Without a site and environment there is no environment to save to: only the request's own is offered.
  const targets: VariableTarget[] = props.place === null ? ['request'] : ['mine', 'request']
  const choiceLabel = (choice: VariableTarget): string => (choice === 'mine' && props.place !== null ? t('vars.form.env', { place: props.place }) : t(`vars.form.${choice}`))
  // The scope switch: one tab stop, arrows move between the choices that can be made.
  const onScopeKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
    event.preventDefault()
    const open = targets.filter((choice) => enabled[choice])
    const step = event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1
    const next = open[(open.indexOf(target) + step + open.length) % open.length]
    if (!next) return
    setTarget(next)
    root.current?.querySelector<HTMLButtonElement>(`[data-scope="${next}"]`)?.focus()
  }
  const reason = (choice: VariableTarget): string | undefined => enabled[choice] ? undefined : choice !== 'request' && props.place === null ? t('vars.form.needPlace') : t('vars.form.noRight')
  const shownName = name.trim() || props.name
  const badName = name.trim() !== '' && !named
  return (
    <form
      ref={root}
      data-testid="client-variable-form"
      onSubmit={(event) => void save(event)}
      onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); props.onCancel() } }}
      // Tabbed out of it (a click away is the mousedown above; no next focus is the window losing it): closed.
      onBlur={(event) => {
        const next = event.relatedTarget
        if (next && !root.current?.contains(next) && !(props.inside && next.closest(props.inside))) (props.onAway ?? props.onCancel)()
      }}
      className={cn('flex flex-col gap-2.5 text-xs text-popover-foreground', props.dialog ? 'p-5' : 'p-3', props.className)}
    >
      <div className={cn('flex items-center gap-1.5 font-medium', props.dialog ? 'text-[15px] font-semibold' : 'text-[13px]')}>
        <Braces className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />
        <span>{props.adding ? t('vars.form.title') : t('page.variableSet', { name: props.name })}</span>
      </div>
      {props.dialog && (
        <p className="-mt-1 text-xs text-muted-foreground" data-testid="variable-add-ready">
          {tx('vars.form.ready', { token: <code className="font-mono text-foreground">{`{{ ${named ? name.trim() : '…'} }}`}</code> })}
        </p>
      )}
      {props.adding && (
        <label className="block">
          <span className={LABEL}>{t('vars.form.name')}</span>
          <input className={cn(FIELD, badName && 'border-destructive focus:border-destructive focus:ring-destructive/30')} autoFocus={props.name === ''} spellCheck={false} autoComplete="off" aria-label={t('page.variableName')} aria-invalid={badName} value={name} onChange={(event) => setName(event.target.value)} />
          {badName && <span className="mt-1 block text-[11px] text-destructive" data-testid="variable-name-bad">{t('vars.form.badName')}</span>}
        </label>
      )}
      <label className="block">
        <span className={LABEL}>{t('vars.form.value')}</span>
        <input className={FIELD} autoFocus={!props.adding || props.name !== ''} spellCheck={false} autoComplete="off" aria-label={t('page.variableValue', { name: shownName })} value={value} onChange={(event) => setValue(event.target.value)} />
      </label>
      <div>
        <span className={LABEL} aria-hidden="true">{t('vars.form.scope')}</span>
        <div role="radiogroup" aria-label={t('vars.form.scope')} onKeyDown={onScopeKey} className={cn('grid gap-0.5 rounded-control bg-muted p-0.5', targets.length > 1 ? 'grid-cols-2' : 'grid-cols-1')}>
          {targets.map((choice) => {
            const Icon = ICONS[choice]
            const on = target === choice
            return (
              <button key={choice} type="button" role="radio" aria-checked={on} data-scope={choice} tabIndex={on ? 0 : -1} disabled={!enabled[choice]} title={reason(choice)}
                onClick={() => setTarget(choice)}
                className={cn('flex h-7 min-w-0 items-center justify-center gap-1.5 rounded-tip px-1.5 text-xs text-muted-foreground transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-45',
                  on ? 'bg-popover font-medium text-foreground shadow-[var(--pg-shadow-pop)]' : 'enabled:hover:text-foreground')}>
                <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{choiceLabel(choice)}</span>
              </button>
            )
          })}
        </div>
        <p className="mt-1.5 text-[11px] leading-4 text-muted-foreground" data-testid="variable-scope-hint">{t(`vars.form.hint.${target}`, { place: props.place ?? '' })}</p>
      </div>
      <div className="flex items-center justify-end gap-2">
        <button type="button" className="inline-flex h-[30px] items-center gap-2 rounded-control px-2.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground" onClick={props.onCancel}>
          {t('common.cancel')}<kbd aria-hidden="true" className={KBD}>Esc{/* i18n-ignore: a key name */}</kbd>
        </button>
        <button type="submit" disabled={!ready || busy} className={cn('inline-flex h-[30px] items-center gap-2 rounded-control bg-primary px-2.5 text-xs font-medium text-primary-foreground', (!ready || busy) && 'opacity-50')}>
          {props.dialog ? t('vars.form.saveInsert') : t('page.variableSave')}<kbd aria-hidden="true" className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-tiny bg-primary-foreground/15 px-1 font-sans text-[11px] leading-none">⏎{/* i18n-ignore: a key name */}</kbd>
        </button>
      </div>
    </form>
  )
}
