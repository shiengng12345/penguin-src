import type { Dispatch, ReactElement } from 'react'
import { X } from 'lucide-react'

import { ICON_BUTTON, SectionCard } from '../components/page'
import { t } from '../lib/i18n'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { BrokerFlight } from './BrokerFlight'
import { sends, type BrokerConnectionChoice } from './brokerLogic'
import { SendOutcome } from './BrokerSendPanel'
import { sendStatus, type SendFlow } from './sendFlow'
import { awaitsLedger, flowsElsewhere, type SendFlows, type SendFlowsEvent } from './sendFlows'
import { addressParts } from './targetAddress'

/**
 * Sends made to other targets, still on their way or answered since the person left them. Closing an
 * answered one only closes this card: an undecided UNKNOWN stays in the ledger's notice until it is decided.
 */
export function BrokerSendsElsewhere(props: {
  connections: BrokerConnectionChoice[]
  flows: SendFlows
  /** The rows a read of the ledger has returned. */
  ledgerSeen: readonly string[]
  here: string
  /** Addresses other open tabs hold: a send there is theirs to show. */
  others?: readonly string[]
  dispatch: Dispatch<SendFlowsEvent>
}): ReactElement | null {
  const elsewhere = flowsElsewhere(props.flows, props.here).filter(([at]) => !props.others?.includes(at))
  if (elsewhere.length === 0) return null
  return (
    <>
      {elsewhere.map(([at, flow]) => (
        <SendElsewhere key={at} {...props} at={at} flow={flow} />
      ))}
    </>
  )
}

function SendElsewhere(props: {
  ledgerSeen: readonly string[]
  connections: BrokerConnectionChoice[]
  at: string
  flow: SendFlow
  dispatch: Dispatch<SendFlowsEvent>
}): ReactElement {
  const { at, dispatch, flow } = props
  const { connectionId, topic } = addressParts(at)
  const connection = props.connections.find((one) => one.id === connectionId)
  const dismiss = (
    <button
      type="button"
      className={ICON_BUTTON}
      aria-label={t('broker.send.dismissElsewhere')}
      data-tip={t('broker.send.dismissElsewhere')}
      // Closable once the ledger can speak for it. With no answer, or an UNKNOWN no read has returned, only this can.
      disabled={flow.busy !== null || flow.failure !== null || awaitsLedger(flow, props.ledgerSeen)}
      onClick={() => dispatch({ type: 'dismissed', at })}
    >
      <X className="h-4 w-4" aria-hidden="true" />
    </button>
  )
  return (
    <SectionCard
      title={connection === undefined ? t('broker.send.elsewhereOther') : t('broker.send.elsewhere', { name: connection.name })}
      aside={dismiss}
      className="border-warning/40"
    >
      <div className="flex flex-col gap-3" data-testid="broker-send-elsewhere">
        <p className="break-all font-mono text-xs text-muted-foreground">{topic}</p>
        <BrokerFlight status={sendStatus(flow)} />
        <SendOutcome
          connectionId={connectionId}
          flow={flow}
          blocked={connection === undefined || !sends(connection)}
          onFlow={(event) => dispatch({ type: 'flow', at, spare: newIdempotencyKey(), event })}
        />
      </div>
    </SectionCard>
  )
}
