import type { ReactElement, RefObject } from 'react'

import { Search } from 'lucide-react'

import { EmptyScene, InfoNote, PRIMARY_BUTTON } from '../components/page'
import { t } from '../lib/i18n'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { askAt, draftAt } from './addressedDraft'
import type { AddressWorkspaceProps, WorkspaceParts } from './BrokerAddressWorkspace'
import { BrokerComposer } from './BrokerComposer'
import { TargetFactsLine } from './BrokerTargetBar'
import { flowAt } from './sendFlows'

/** The centre of a Pulsar: what is known about the target, and the message being written to it. */
export function BrokerWorkspaceCentre(props: AddressWorkspaceProps & {
  topic: string
  address: string
  parts: WorkspaceParts
  sendPlace: HTMLElement | null
  composerPlace: RefObject<HTMLDivElement | null>
}): ReactElement {
  const { address, addressed, composerPlace, connection, dispatchAddressed, dispatchFlows, flows, parts, routedTopic, sendPlace, topic } = props
  const panelsShow = parts.readPanels && topic !== routedTopic ? routedTopic : null
  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-hidden" aria-label={t('broker.send.title')}>
      <div className="flex shrink-0 flex-col gap-2 border-b border-border px-3 py-2 empty:hidden" data-testid="broker-target-notes">
        <TargetFactsLine stopped={connection.stopped} />
        {panelsShow !== null && (
          <div data-testid="broker-panels-show">
            <InfoNote>{t('broker.workspace.panelsShow', { topic: panelsShow })}</InfoNote>
          </div>
        )}
      </div>
      {topic === '' && (
        <div className="min-h-0 flex-1 overflow-y-auto" data-testid="broker-pick-first">
          <EmptyScene compact title={t('broker.workspace.pickTitle')} lead={t('broker.workspace.pickFirst')}
            steps={[{ title: t('broker.workspace.stepFind'), text: t('broker.workspace.stepFindText') }, { title: t('broker.workspace.stepWrite'), text: t('broker.workspace.stepWriteText') }, { title: t('broker.workspace.stepSend'), text: t('broker.workspace.stepSendText') }]}>
            <button type="button" className={PRIMARY_BUTTON} data-testid="broker-pick-find" onClick={() => {
              // Narrow, the topic list is a panel that opens; wide, it is beside this, with its search.
              if (window.matchMedia?.('(max-width: 767px)').matches) props.onLeftOpen(true)
              else document.querySelector<HTMLInputElement>('[data-testid="broker-targets-find"]')?.focus()
            }}><Search aria-hidden="true" />{t('broker.workspace.findTopic')}</button>
          </EmptyScene>
        </div>
      )}
      {parts.composer && topic !== '' && (
        <div ref={composerPlace} className="flex min-h-0 min-w-0 flex-1 flex-col scroll-mt-1">
          <BrokerComposer
            connection={connection}
            target={{ connectionId: connection.id, topic }}
            canReadMessages={connection.adminReads}
            draft={draftAt(addressed, address)}
            asked={askAt(addressed, address)}
            onEdit={(event) => dispatchAddressed({ type: 'edited', at: address, event })}
            flow={flowAt(flows, address)}
            onFlow={(event) => dispatchFlows({ type: 'flow', at: address, spare: newIdempotencyKey(), event })}
            onAnswer={(asked, event) => dispatchAddressed({ type: 'answered', asked, event })}
            onReadRevoked={() => dispatchAddressed({ type: 'read_revoked' })}
            sendPlace={sendPlace}
          />
        </div>
      )}
    </div>
  )
}
