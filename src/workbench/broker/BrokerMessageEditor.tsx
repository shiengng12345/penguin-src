import { useEffect, useRef, type Dispatch, type ReactElement, type ReactNode } from 'react'
import { Braces, Copy, RotateCcw } from 'lucide-react'

import { FilterSelect, notify } from '../components/page'
import { Button } from '../features/workbench/ui'
import { t } from '../lib/i18n'
import { BodyEditor, formatJson } from '../features/workbench/BodyEditor'
import { isFilled, lossyNumbers, rangeAtPointer, variableValue, type VariableValues } from './messageVariables'
import type { BrokerViolation } from './brokerTypes'
import type { CheckPick } from './sendFlow'
import { MESSAGE_MODES, bodyOf, modeOf, type DraftEvent, type MessageDraft, type MessageMode } from './messageDraft'

const MODE_WORDS = {
  json: 'broker.send.json',
  text: 'broker.send.text',
} as const

/** The message itself: as JSON, or as text. One body behind both. */
export function BrokerMessageEditor(props: {
  draft: MessageDraft
  dispatch: Dispatch<DraftEvent>
  /** Beside the JSON editor's own actions: a way to start from a real message, where there is one. */
  jsonActions?: ReactNode
  /** Penguin's check findings while the refused message is on screen, and the one last clicked. */
  findings?: readonly BrokerViolation[]
  picked?: CheckPick | null
}): ReactElement {
  const { dispatch, draft } = props
  const mode = modeOf(draft)
  const body = bodyOf(draft)
  const picked = props.picked?.where === 'body' ? props.picked : null
  const text = useRef<HTMLTextAreaElement>(null)
  // Text mode: the caret goes to what was written there, when it is shown (a masked value is not, so nothing is chosen).
  useEffect(() => {
    if (mode !== 'text' || !picked || !text.current) return
    text.current.focus()
    const at = picked.found === undefined ? -1 : body.indexOf(picked.found)
    if (at >= 0) text.current.setSelectionRange(at, at + picked.found!.length)
  }, [picked?.n]) // eslint-disable-line react-hooks/exhaustive-deps
  const format = (): void => {
    if (lossyNumbers(body).length > 0) return dispatch({ type: 'problem', problem: 'broker.send.noFormat' })
    try {
      dispatch({ type: 'body_edited', body: formatJson(body), mode: 'json' })
    } catch {
      dispatch({ type: 'problem', problem: 'broker.send.badJson' })
    }
  }
  return (
    <div className={`flex min-h-[220px] min-w-0 flex-col ${mode === 'json' ? 'flex-1' : 'flex-[1_0_auto]'}`}>
      <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-x-2 border-b border-border px-3 py-1" data-testid="broker-body-head">
        <div className="flex items-center gap-2.5">
          <span className="text-xs font-semibold text-foreground">{t('broker.send.body')}</span>
          {/* How the message is written is a field of the message, not a page: a choice, not tabs. */}
          <FilterSelect
            label={t('broker.message.modes')}
            value={mode}
            namedWithChoice
            className="w-[88px]"
            onChange={(chosen) => dispatch({ type: 'mode_chosen', mode: chosen as MessageMode })}
            options={MESSAGE_MODES.map((one) => ({ value: one, label: t(MODE_WORDS[one]) }))}
          />
        </div>
        {mode === 'json' && (
          <div className="flex flex-wrap items-center gap-1">
            {props.jsonActions}
            <Button variant="ghost" size="sm" className="h-8 w-8 px-0" aria-label={t('broker.send.format')} title={t('broker.send.format')} onClick={format}><Braces className="h-3.5 w-3.5" /></Button>
            <Button variant="ghost" size="sm" className="h-8 w-8 px-0" aria-label={t('page.resetBody')} title={t('page.resetBody')} onClick={() => dispatch({ type: 'body_edited', body: '', mode: 'json' })}><RotateCcw className="h-3.5 w-3.5" /></Button>
            <Button variant="ghost" size="sm" className="h-8 w-8 px-0" aria-label={t('page.copyBody')} title={t('common.copy')} onClick={() => void navigator.clipboard.writeText(body).then(() => notify('success', t('common.copied')))}><Copy className="h-3.5 w-3.5" /></Button>
          </div>
        )}
      </div>
      {mode === 'json' && <JsonBody body={body} values={draft.variables} dispatch={dispatch} findings={props.findings ?? []} picked={picked} />}
      {mode === 'text' && (
        <textarea
          ref={text}
          aria-label={t('broker.send.body')}
          value={body}
          onChange={(event) => dispatch({ type: 'body_edited', body: event.target.value, mode: 'text' })}
          rows={10}
          className="min-h-40 w-full flex-1 resize-y bg-transparent px-3 py-2 font-mono text-[13px] text-foreground outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring"
        />
      )}
    </div>
  )
}

function JsonBody(props: {
  body: string
  values: VariableValues
  dispatch: Dispatch<DraftEvent>
  findings: readonly BrokerViolation[]
  picked: CheckPick | null
}): ReactElement {
  const { body, dispatch, values } = props
  // Each finding in the body at its place in this text; one whose place the text does not have is listed, not marked.
  const marks = props.findings.filter((one) => (one.where ?? 'body') === 'body').flatMap((one) => {
    const at = rangeAtPointer(body, one.path)
    return at === null ? [] : [{ ...at, level: one.level === 'warn' ? 'warn' as const : 'block' as const, current: one.path === props.picked?.path }]
  })
  const pickedAt = props.picked === null ? null : rangeAtPointer(body, props.picked.path)
  const focus = pickedAt === null || props.picked === null ? null : { ...pickedAt, n: props.picked.n }
  return (
    <div className="flex min-h-[160px] min-w-0 flex-1 flex-col">
      <BodyEditor
        value={body}
        onChange={(edited) => dispatch({ type: 'body_edited', body: edited, mode: 'json' })}
        label={t('broker.send.body')}
        valueOf={(name) => variableValue(values, name)}
        isEmpty={(name) => !isFilled(values, name)}
        variablesKey={JSON.stringify(values)}
        marks={marks}
        focus={focus}
      />
    </div>
  )
}
