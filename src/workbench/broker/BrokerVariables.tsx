import type { Dispatch, ReactElement } from 'react'

import { CENTERED_INPUT } from './BrokerParts'
import { Hint, InfoNote } from '../components/page'
import { t } from '../lib/i18n'
import { variableColor } from '../features/workbench/variableFormat'
import { isFilled, variableValue, type VariableValues } from './messageVariables'
import type { DraftEvent } from './messageDraft'

/** One box per `{{ NAME }}` the message uses. Orange until it has a value: the message cannot go before that. */
export function BrokerVariables(props: {
  names: string[]
  /** Names written in a key, which goes as written. */
  literalKeys: string[]
  values: VariableValues
  dispatch: Dispatch<DraftEvent>
}): ReactElement | null {
  const { dispatch, literalKeys, names, values } = props
  if (names.length === 0 && literalKeys.length === 0) return null
  return (
    <div
      className="flex flex-col gap-2"
      role="group"
      aria-label={t('broker.variables.title')}
      data-testid="broker-variables"
    >
      <span className="flex items-center gap-1.5 text-sm font-medium leading-5">
        {t('broker.variables.title')}<Hint>{t('broker.variables.help')}</Hint>
      </span>
      {names.map((name) => (
        <label key={name} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-center gap-2">
          <span
            data-testid="broker-variable-name"
            data-filled={isFilled(values, name)}
            className={`truncate px-1.5 font-mono text-xs leading-6 ${variableColor(!isFilled(values, name), true)}`}
            title={name}
          >
            {name}
          </span>
          <input
            className={CENTERED_INPUT}
            aria-label={t('broker.variables.value', { name })}
            value={variableValue(values, name)}
            onChange={(event) => dispatch({ type: 'variable_edited', name, value: event.target.value })}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
      ))}
      {literalKeys.length > 0 && (
        <div data-testid="broker-variables-keys">
          <InfoNote>{t('broker.variables.keyNotReplaced', { names: literalKeys.join(', ') })}</InfoNote>
        </div>
      )}
    </div>
  )
}
