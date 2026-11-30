import type { ReactElement } from 'react'

import { Dot } from '../components/page'
import type { BrokerSendRow } from './brokerApi'
import { t } from '../lib/i18n'
import { sendTone, shortTopic } from './brokerLogic'
import type { UndecidedSends } from './ledgerNotice'
import { statusWords } from './BrokerParts'
import { brokerHref, topicHref } from './brokerRoutes'
import { sendStatus, type SendFlow } from './sendFlow'
import { addressParts } from './targetAddress'

const SHOWN = 5
const LINK = 'inline-flex min-h-11 items-center text-foreground underline md:min-h-0'

/**
 * On every Broker page: what the ledger says is still to be decided, and sends the ledger cannot
 * speak for yet. A person who did not see an UNKNOWN may send it again, so this stays until it is decided.
 */
export function BrokerSendsNotice(props: {
  undecided: UndecidedSends
  /** On their way, with no answer, or not confirmed by a read: not in the ledger's words yet. */
  unsettled: Array<[string, SendFlow]>
}): ReactElement | null {
  const { rows, stuck, more, failed } = props.undecided
  const { unsettled } = props
  if (rows.length === 0 && stuck.length === 0 && unsettled.length === 0 && !failed) return null
  const count = more ? `${rows.length}+` : rows.length
  return (
    <section
      aria-label={t('broker.notice.title')}
      data-testid="broker-sends-notice"
      className="flex shrink-0 flex-col gap-1 border-b border-border bg-warning/10 px-4 py-2 text-[13px]"
    >
      {rows.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="font-medium text-warning" data-testid="broker-notice-count">
            {t('broker.notice.unknown', { count })}
          </span>
          {rows.slice(0, SHOWN).map((row) => <RowLink key={row.id} row={row} />)}
          {(more || rows.length > SHOWN) && (
            <a className={LINK} href={brokerHref('sends')}>{t('broker.notice.all')}</a>
          )}
        </div>
      )}
      {stuck.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-testid="broker-notice-stuck">
          <span className="font-medium text-warning">{t('broker.notice.stuck', { count: stuck.length })}</span>
          {stuck.slice(0, SHOWN).map((row) => <RowLink key={row.id} row={row} />)}
        </div>
      )}
      {failed && <p data-testid="broker-notice-failed">{t('broker.notice.failed')}</p>}
      {unsettled.map(([at, flow]) => <UnsettledLine key={at} at={at} flow={flow} />)}
    </section>
  )
}

function RowLink(props: { row: BrokerSendRow }): ReactElement {
  const { id, topic } = props.row
  return <a className={LINK} href={brokerHref('sends', id)}>{topic === null ? id.slice(0, 13) : shortTopic(topic)}</a>
}

function UnsettledLine(props: { at: string; flow: SendFlow }): ReactElement {
  const { connectionId, topic } = addressParts(props.at)
  const status = sendStatus(props.flow)
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1" data-testid="broker-notice-unsettled">
      <Dot tone={sendTone(status)}>{statusWords(status === 'sending' ? 'SENDING' : status)}</Dot>
      <span className="min-w-0 break-all">{shortTopic(topic)}</span>
      <a className={LINK} href={topicHref(connectionId, topic)}>{t('broker.send.openWaiting')}</a>
    </div>
  )
}
