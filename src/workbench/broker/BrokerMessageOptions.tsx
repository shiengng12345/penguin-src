import { useEffect, useRef, type Dispatch, type ReactElement } from 'react'
import { Plus, Waypoints, X } from 'lucide-react'

import { FilterSelect, FormField, Hint, ICON_BUTTON, INPUT } from '../components/page'
import { t } from '../lib/i18n'
import { Button } from '../features/workbench/ui'
import { VariableInput, variableTextColor } from '../features/workbench/variableFormat'
import { CENTERED_INPUT, Disclosure } from './BrokerParts'
import { isFilled, type VariableValues } from './messageVariables'
import {
  newTraceparent, type DeclaredKind, type DraftEvent, type MessageDraft, type PropertyRow,
} from './messageDraft'
import type { BrokerViolation } from './brokerTypes'
import type { CheckPick } from './sendFlow'

/** A field Penguin's check stopped (red) or warns about (amber), while the refused message is on screen. */
const FLAGGED = { block: 'ring-2 ring-inset ring-destructive', warn: 'ring-2 ring-inset ring-warning' } as const

const levelAt = (findings: readonly BrokerViolation[] | undefined, where: 'key' | 'property', name = ''): 'block' | 'warn' | null => {
  const found = findings?.filter((one) => one.where === where && (where === 'key' || one.path === name)) ?? []
  return found.length === 0 ? null : found.some((one) => one.level !== 'warn') ? 'block' : 'warn'
}

/** Focuses `field` once per click of its finding. */
function useFocusOnPick(picked: CheckPick | null | undefined, field: () => HTMLElement | null | undefined): void {
  useEffect(() => {
    if (!picked) return
    const target = field()
    target?.focus()
    target?.scrollIntoView?.({ block: 'nearest' })
  }, [picked?.n]) // eslint-disable-line react-hooks/exhaustive-deps
}

/** Closed, it still says what is set. */
function optionsTitle(draft: MessageDraft): string {
  return draft.messageKey === '' ? t('broker.send.optionsShort') : `${t('broker.send.optionsShort')}: ${draft.messageKey}`
}

/** What goes with a message besides its body: its key, and a schema to declare. Folded: most sends need none of it. */
export function BrokerMessageOptions(props: {
  draft: MessageDraft
  dispatch: Dispatch<DraftEvent>
  findings?: readonly BrokerViolation[]
  picked?: CheckPick | null
}): ReactElement {
  const { dispatch, draft } = props
  const level = levelAt(props.findings, 'key')
  const keyPicked = props.picked?.where === 'key' ? props.picked : null
  const key = useRef<HTMLInputElement>(null)
  useFocusOnPick(keyPicked, () => key.current)
  return (
    // A click on the key's finding opens it (a new fold, open) so its field can take the caret.
    <Disclosure key={keyPicked ? `pick-${keyPicked.n}` : 'key'} title={optionsTitle(draft)} testId="broker-options" defaultOpen={draft.messageKey !== '' || keyPicked !== null}>
      <FormField label={t('broker.send.key')} help={t('broker.send.keyHelp')} className="max-w-none">
        <input
          ref={key}
          aria-invalid={level === null ? undefined : true}
          className={`${CENTERED_INPUT} ${level === null ? '' : FLAGGED[level]}`}
          value={draft.messageKey}
          onChange={(event) => dispatch({ type: 'key_edited', key: event.target.value })}
          autoComplete="off"
        />
      </FormField>
      {/* Where the source's Delivery control was (scheduled send is not ported): its row's space, empty, so what follows stays put. */}
      <div aria-hidden="true" data-testid="broker-delivery-space" className="h-[60px] shrink-0" />
      <DeclaredSchema draft={draft} dispatch={dispatch} />
    </Disclosure>
  )
}

/** Sent with the message when ticked. These are the message's properties, not request headers. */
export function BrokerProperties(props: {
  draft: MessageDraft
  dispatch: Dispatch<DraftEvent>
  findings?: readonly BrokerViolation[]
  picked?: CheckPick | null
}): ReactElement {
  const { dispatch, draft } = props
  const rows = draft.properties
  return (
    <div className="shrink-0 border-b border-border" role="group" aria-label={t('broker.send.properties')} data-testid="broker-properties">
      <div className="flex h-10 items-center justify-between border-b border-border px-3 max-md:h-auto max-md:min-h-12 max-md:flex-wrap">
        <span className="text-xs font-semibold text-foreground">{t('broker.send.properties')}</span>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => dispatch({ type: 'traceparent_generated', value: newTraceparent() })}>
            <Waypoints className="mr-1 h-3.5 w-3.5" />{t('broker.send.traceparent')}
          </Button>
          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" onClick={() => dispatch({ type: 'property_added' })}>
            <Plus className="mr-1 h-3.5 w-3.5" />{t('broker.send.addProperty')}
          </Button>
        </div>
      </div>
      {rows.length > 0 && (
        <div className="divide-y divide-border">
          {/* The columns are named once, above them: nothing is written inside an empty box. */}
          <div aria-hidden="true" className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,2fr)_auto] gap-2 px-3 py-1 text-center text-xs text-muted-foreground max-md:hidden" data-testid="broker-properties-columns">
            <span className="w-3.5" /><span>{t('broker.send.propertyKeyHint')}</span><span>{t('broker.send.propertyValueHint')}</span><span className="w-8" />
          </div>
          {rows.map((row, index) => (
            <PropertyLine key={row.id} row={row} number={index + 1} values={draft.variables} dispatch={dispatch}
              level={levelAt(props.findings, 'property', row.key)}
              picked={props.picked?.where === 'property' && props.picked.path === row.key ? props.picked : null} />
          ))}
        </div>
      )}
    </div>
  )
}

function PropertyLine(props: {
  row: PropertyRow
  number: number
  values: VariableValues
  dispatch: Dispatch<DraftEvent>
  level: 'block' | 'warn' | null
  picked: CheckPick | null
}): ReactElement {
  const { dispatch, level, number: n, row, values } = props
  const color = variableTextColor(row.value, (name) => !isFilled(values, name)) ?? ''
  const line = useRef<HTMLDivElement>(null)
  useFocusOnPick(props.picked, () => line.current?.querySelector<HTMLInputElement>('[data-pg-field="value"]'))
  return (
    <div ref={line} className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,2fr)_auto] items-center gap-2 px-3 py-1 max-md:grid-cols-[auto_minmax(0,1fr)_auto]">
      <label className="flex items-center justify-center max-md:h-11 max-md:w-11">
        <input
          type="checkbox"
          className="h-3.5 w-3.5"
          aria-label={t('broker.send.propertyOn', { n })}
          checked={row.enabled !== false}
          onChange={(event) => dispatch({ type: 'property_edited', id: row.id, change: { enabled: event.target.checked } })}
        />
      </label>
      <input
        className={CENTERED_INPUT}
        aria-label={t('broker.send.propertyKey', { n })}
        value={row.key}
        onChange={(event) => dispatch({ type: 'property_edited', id: row.id, change: { key: event.target.value } })}
        autoComplete="off"
      />
      <VariableInput
        className={`${CENTERED_INPUT} ${color} ${level === null ? '' : FLAGGED[level]} max-md:col-span-full max-md:row-start-2`}
        aria-label={t('broker.send.propertyValue', { n })}
        aria-invalid={level === null ? undefined : true}
        data-pg-field="value"
        value={row.value}
        onChange={(value) => dispatch({ type: 'property_edited', id: row.id, change: { value } })}
        autoComplete="off"
      />
      <button
        type="button"
        className={ICON_BUTTON}
        aria-label={t('broker.send.removeProperty', { n })}
        onClick={() => dispatch({ type: 'property_removed', id: row.id })}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  )
}

/** For a namespace that refuses a producer with no schema: what it declares, carried with the message. */
function DeclaredSchema(props: { draft: MessageDraft; dispatch: Dispatch<DraftEvent> }): ReactElement {
  const { dispatch, draft } = props
  const parseKind = (value: string): DeclaredKind =>
    value === 'JSON' || value === 'AVRO' || value === 'STRING' ? value : 'none'
  return (
    <div className="flex flex-col gap-2" data-testid="broker-declared-schema">
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="flex items-center gap-1.5 text-sm font-medium leading-5">
          {t('broker.send.declared')}<Hint>{t('broker.send.declaredHelp')}</Hint>
        </span>
        <FilterSelect
          label={t('broker.send.declared')}
          className="h-[34px] w-full"
          value={draft.declaredKind}
          onChange={(value) => dispatch({ type: 'declared_kind_chosen', kind: parseKind(value) })}
          options={[
            { value: 'none', label: t('broker.send.declaredNone') },
            { value: 'JSON', label: 'JSON' },
            { value: 'AVRO', label: 'AVRO' },
            { value: 'STRING', label: t('broker.send.text') },
          ]}
        />
      </div>
      {draft.declaredKind !== 'none' && (
        <FormField label={t('broker.send.declaredDefinition')} className="max-w-none">
          <textarea
            className={`${INPUT} h-auto min-h-20 py-2 font-mono`}
            rows={3}
            value={draft.declaredDefinition}
            onChange={(event) => dispatch({ type: 'declared_definition_edited', text: event.target.value })}
            spellCheck={false}
          />
        </FormField>
      )}
    </div>
  )
}
