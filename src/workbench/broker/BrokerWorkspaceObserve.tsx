import type { ReactElement } from 'react'

import type { BrokerLiveMessage } from './brokerTypes'
import type { AddressWorkspaceProps, WorkspaceParts } from './BrokerAddressWorkspace'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { draftAt } from './addressedDraft'
import { sends } from './brokerLogic'
import { BrokerObserve } from './BrokerObserve'
import { BrokerReadPanels, type ObserveView } from './BrokerReadPanels'
import { SendOutcome } from './BrokerSendPanel'
import { BrokerSendsElsewhere } from './BrokerSendsElsewhere'
import { buildSendInput } from './messageDraft'
import { flowAt } from './sendFlows'
import { addressParts, targetAddress } from './targetAddress'

/** What came of the last send here (its answer, and any question it asks before going on), and sends made elsewhere:
 *  the right panel shows them, and so does the queue view beside its tickets. */
export function sendNotes(props: AddressWorkspaceProps, address: string): { outcome: ReactElement | null; elsewhere: ReactElement } {
  const { connection, dispatchFlows, flows } = props
  const flow = flowAt(flows, address)
  // The message written for this address as it would go now: a go-on past Penguin's check needs it unchanged. Built only
  // while that go-on shows, not on every render.
  const checked = flow.answer?.code === 'SEND_CHECK_BLOCKED' || flow.answer?.code === 'SEND_CHECK_WARNINGS'
  const built = checked ? buildSendInput(draftAt(props.addressed, address), { connectionId: connection.id, topic: addressParts(address).topic }, flow.idempotencyKey) : null
  return {
    outcome: flow.failure === null && flow.answer === null ? null : (
      <SendOutcome connectionId={connection.id} flow={flow} blocked={!sends(connection)} onFlow={(event) => dispatchFlows({ type: 'flow', at: address, spare: newIdempotencyKey(), event })} onScreen={built === null ? undefined : 'input' in built ? built.input : null} />
    ),
    elsewhere: (
      <BrokerSendsElsewhere
        connections={[connection]}
        flows={flows}
        ledgerSeen={props.ledgerSeen}
        here={address}
        others={props.otherAddresses}
        dispatch={dispatchFlows}
      />
    ),
  }
}

/** The right of a Pulsar: what came of a send, sends made elsewhere, and what can be read of the topic. */
export function BrokerWorkspaceObserve(props: AddressWorkspaceProps & {
  topic: string
  address: string
  parts: WorkspaceParts
  view: ObserveView
  onView(view: ObserveView): void
  buildFrom(message: BrokerLiveMessage): void
}): ReactElement {
  const { address, connection, dispatchAddressed, flows, parts, routedTopic, view, buildFrom, onView } = props
  const notes = sendNotes(props, address)
  return (
    <BrokerObserve
      view={view}
      onView={onView}
      outcome={notes.outcome}
      elsewhere={notes.elsewhere}
      reads={parts.readPanels && (
        <BrokerReadPanels
          connection={connection}
          topic={routedTopic}
          onBuild={buildFrom}
          view={view}
          sendsSettled={flowAt(flows, targetAddress(connection.id, routedTopic)).settled}
          onReadRevoked={() => dispatchAddressed({ type: 'read_revoked' })}
        />
      )}
    />
  )
}
