import { useId, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { RefreshCw, SendHorizontal } from 'lucide-react'

import {
  ConfirmDialog, CopyId, DANGER_BUTTON, FormMessage, Hint, PRIMARY_BUTTON, TEXT_BUTTON,
} from '../components/page'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { t } from '../lib/i18n'
import type { BrokerSendInput } from './brokerApi'
import { readOnlyWords, sends, type BrokerConnectionChoice } from './brokerLogic'
import { BrokerFlight } from './BrokerFlight'
import { BrokerReason, Disclosure } from './BrokerParts'
import { BrokerSendResult } from './BrokerSendResult'
import { buildSendInput, draftVariables, type MessageDraft, type MessageProblem, type SendTarget } from './messageDraft'
import { asksBeforeNewKey, type SendEvent, type SendFlow } from './sendFlow'
import { useSendFlow } from './useSendFlow'

/** The sends made to this target, and the next one. The flow is the target's, kept above this panel. */
export function BrokerSendPanel(props: {
  connection: BrokerConnectionChoice
  target: SendTarget
  draft: MessageDraft
  flow: SendFlow
  onFlow(event: SendEvent): void
  onProblem(problem: MessageProblem | null): void
  /** Given: Send goes there, and the page shows what comes back. Null until that place exists. */
  sendPlace?: HTMLElement | null
}): ReactElement {
  const { connection, draft, flow, onFlow, onProblem, target } = props
  const { status, busy, press } = useSendFlow(flow, onFlow)
  const built = buildSendInput(draft, target, flow.idempotencyKey)
  const blocked = busy || !sends(connection)
  const readOnlyId = useId()
  const readOnly = connection.readOnly === true ? readOnlyWords(connection) : null
  const send = (): void => {
    onProblem('problem' in built ? built.problem : null)
    if ('input' in built) press(built.input)
  }
  const button = (
    <button
      type="button"
      data-testid="broker-send-submit"
      className={PRIMARY_BUTTON}
      disabled={blocked}
      aria-describedby={readOnly === null ? undefined : readOnlyId}
      onClick={send}
    >
      <SendHorizontal />
      {flow.busy === 'sending' ? t('broker.send.sending') : t('broker.send.send')}
    </button>
  )
  // A disabled button gets no pointer events in WebKit, so the reason rides on a wrapper: hovering Send says why.
  const submit = readOnly === null ? button : <span className="inline-flex" data-tip={readOnly} data-testid="broker-send-why">{button}</span>
  return (
    <div className={props.sendPlace === undefined ? 'flex flex-col gap-3' : 'flex shrink-0 flex-col gap-2 border-t border-border px-3 py-2'} data-testid="broker-send-panel">
      {connection.stopped && (
        <div
          role="status"
          data-testid="broker-send-stopped"
          className="bg-warning/10 px-3 py-2 text-[13px] leading-[18px] text-warning"
        >
          {t('broker.send.stopped', { name: connection.name })}
        </div>
      )}
      {readOnly !== null && (
        <div
          id={readOnlyId}
          role="status"
          data-testid="broker-send-read-only"
          className="bg-warning/10 px-3 py-2 text-[13px] leading-[18px] text-warning"
        >
          {readOnly}
        </div>
      )}
      <Disclosure title={t('broker.send.advanced')} testId="broker-send-advanced">
        <IdempotencyKey
          value={flow.idempotencyKey}
          disabled={busy}
          asksFirst={asksBeforeNewKey(flow)}
          onNew={() => onFlow({ type: 'new_key', nextKey: newIdempotencyKey() })}
        />
      </Disclosure>
      {draft.problem !== null && <FormMessage error>{problemWords(draft.problem, draft)}</FormMessage>}
      {flow.note !== null && (
        <div role="alert" className="text-destructive">
          <BrokerReason reason={flow.note.reason} code={flow.note.code} adminDetail={flow.note.admin_detail} />
        </div>
      )}
      <div className="flex items-start justify-end gap-3 empty:hidden" data-testid="broker-send-foot">
        <BrokerFlight status={status} />
        {props.sendPlace === undefined && submit}
      </div>
      {props.sendPlace === undefined && (
        <SendOutcome connectionId={connection.id} flow={flow} blocked={!sends(connection)} onFlow={onFlow} onScreen={'input' in built ? built.input : null} />
      )}
      {props.sendPlace && createPortal(submit, props.sendPlace)}
    </div>
  )
}

/** What stops this draft, saying which variables by name. */
function problemWords(problem: MessageProblem, draft: MessageDraft): string {
  const { missing, unconverted } = draftVariables(draft)
  if (problem === 'broker.variables.missing') return t(problem, { names: missing.join(', ') })
  if (problem === 'broker.variables.badValue') return t(problem, { names: unconverted.join(', ') })
  return t(problem)
}

/** What came back about a send, with what a person may do about it. Shown wherever the person is by then. */
export function SendOutcome(props: {
  connectionId: string
  flow: SendFlow
  /** Its Pulsar takes no send now (stopped, or read-only): going on would only be refused. */
  blocked: boolean
  onFlow(event: SendEvent): void
  /** What the draft on screen would send now, where the caller knows it: a go-on past the check needs it unchanged. */
  onScreen?: BrokerSendInput | null
}): ReactElement | null {
  const { flow, onFlow } = props
  const { busy, press, resolve } = useSendFlow(flow, onFlow)
  return (
    <BrokerSendResult
      connectionId={props.connectionId}
      flow={flow}
      busy={busy || props.blocked}
      onGoOn={(agreed) => { if (flow.request !== null) press({ ...flow.request, ...agreed }) }}
      onResolve={(id, resolution) => resolve(id, resolution)}
      onScreen={props.onScreen}
      onPick={(one) => onFlow({ type: 'check_picked', where: one.where ?? 'body', path: one.path, ...(one.found === undefined ? {} : { found: one.found }) })}
    />
  )
}

function IdempotencyKey(props: { value: string; disabled: boolean; asksFirst: boolean; onNew(): void }): ReactElement {
  const [asking, setAsking] = useState(false)
  return (
    <div className="flex flex-col gap-1.5" data-testid="broker-idempotency">
      <span className="flex items-center gap-1.5 text-sm font-medium leading-5">
        {t('broker.send.keyLabel')}<Hint>{t('broker.send.keyExplained')}</Hint>
      </span>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="min-w-[200px] flex-1">
          <CopyId value={props.value} label={t('broker.send.copyKey')} showValue />
        </div>
        <button
          type="button"
          className={TEXT_BUTTON}
          disabled={props.disabled}
          onClick={() => { if (props.asksFirst) setAsking(true); else props.onNew() }}
        >
          <RefreshCw />{t('broker.send.newKey')}
        </button>
      </div>
      {asking && (
        <ConfirmDialog
          title={t('broker.send.newKeyTitle')}
          onClose={() => setAsking(false)}
          footer={(
            <>
              <button type="button" className={TEXT_BUTTON} onClick={() => setAsking(false)}>
                {t('common.cancel')}
              </button>
              <button type="button" className={DANGER_BUTTON} onClick={() => { props.onNew(); setAsking(false) }}>
                {t('broker.send.newKeyConfirm')}
              </button>
            </>
          )}
        >
          <p className="text-warning" data-testid="broker-duplicate-warning">{t('broker.send.newKeyWarning')}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
