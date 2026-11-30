import { useMemo, useReducer, useState, type Dispatch, type ReactElement, type ReactNode } from 'react'

import { brokerApi, type BrokerResolution, type BrokerSendRow } from './brokerApi'
import {
  CopyId, DataTable, Dot, EntityFallback, Facts, FilterSelect, PageFrame, PrimaryCell, SectionCard, TimeCell,
  go, useEntity, viewAction, type Column,
} from '../components/page'
import { formatNumber, t } from '../lib/i18n'
import { sendStatusKey, sendTone, shortTopic } from './brokerLogic'
import {
  BrokerReason, IdentityFacts, UnknownDecision, mytTime, receiptFacts, statusWords,
} from './BrokerParts'
import { brokerHref, topicHref } from './brokerRoutes'
import { sendFlowReducer, startSendFlow, type SendEvent } from './sendFlow'
import { flowOfLedger, type SendFlows, type SendFlowsEvent } from './sendFlows'
import { useSendFlow } from './useSendFlow'
import { BrokerJourney } from './BrokerJourney'

const STATES = ['UNKNOWN', 'ACKED', 'NOT_SENT', 'SENDING', 'VOIDED'] as const

const Status = (props: { row: BrokerSendRow }): ReactElement => (
  <Dot tone={sendTone(sendStatusKey(props.row))}>{statusWords(sendStatusKey(props.row))}</Dot>
)

interface RowOwner {
  flows: SendFlows
  dispatchFlows: Dispatch<SendFlowsEvent>
}

/** With `connectionId`, the sends of that one Pulsar only. */
export function BrokerSends(props: RowOwner & { id?: string; connectionId?: string }): ReactElement {
  if (props.id === undefined) return <SendList connectionId={props.connectionId} />
  return <SendDetail key={props.id} {...props} id={props.id} />
}

function sendColumns(names: Map<string, string>): Column<BrokerSendRow>[] {
  return [
    {
      key: 'topic',
      header: t('broker.topics.topic'),
      className: 'max-w-[320px]',
      cell: (row) => row.topic === null
        ? t('broker.none')
        : <PrimaryCell title={shortTopic(row.topic)} subtitle={row.topic} mono />,
    },
    { key: 'state', header: t('broker.sends.state'), cell: (row) => <Status row={row} /> },
    {
      key: 'time',
      header: t('broker.sends.time'),
      cell: (row) => <TimeCell seconds={Math.floor(row.created_at_ms / 1000)} />,
    },
    {
      key: 'connection',
      header: t('broker.topics.connection'),
      cell: (row) => {
        if (row.connection_id === null) return t('broker.none')
        return names.get(row.connection_id) ?? (
          <span className="font-mono text-xs text-muted-foreground" title={row.connection_id}>
            {row.connection_id.slice(0, 8)}
          </span>
        )
      },
    },
    {
      key: 'size',
      header: t('broker.sends.size'),
      numeric: true,
      cell: (row) => row.size_bytes === null ? t('broker.none') : formatNumber(row.size_bytes),
    },
    {
      key: 'key',
      header: t('broker.sends.key'),
      cell: (row) => (
        <span className="font-mono text-xs text-muted-foreground" title={row.idempotency_key}>
          {row.idempotency_key.slice(0, 13)}
        </span>
      ),
    },
  ]
}

/** Sends carry no body, here or anywhere: the ledger keeps a digest and a size. */
function SendList(props: { connectionId?: string }): ReactElement {
  const { connectionId } = props
  const [state, setState] = useState('')
  const [connections] = useEntity<Map<string, string>>(async (signal) => {
    const result = await brokerApi.listConnections({ signal })
    return { state: 'found', row: new Map(result.ok ? result.data.map((one) => [one.id, one.name]) : []) }
  }, 'names')
  const names = useMemo(() => connections.state === 'found' ? connections.row : new Map<string, string>(), [connections])
  const open = (row: BrokerSendRow): void => go(brokerHref('sends', row.id))
  const filterOptions = [
    { value: '', label: t('broker.sends.allStates') },
    ...STATES.map((value) => ({ value, label: statusWords(value) })),
  ]
  return (
    <DataTable<BrokerSendRow>
      label={t('broker.nav.sends')}
      itemName={[t('broker.sends.item_one'), t('broker.sends.item_other')]}
      columns={sendColumns(names)}
      rowKey={(row) => row.id}
      paging="keyset"
      noSearch
      filters={{ state }}
      filterBar={(
        <FilterSelect label={t('broker.sends.state')} value={state} onChange={setState} options={filterOptions} />
      )}
      filtersActive={state !== ''}
      onClearFilters={() => setState('')}
      load={async (query, signal) => {
        const result = await brokerApi.listSends({ signal }, {
          state: typeof query.state === 'string' ? query.state : undefined,
          connection_id: connectionId,
          after: typeof query.cursor === 'string' ? query.cursor : undefined,
          limit: typeof query.limit === 'number' ? query.limit : undefined,
        })
        if (!result.ok) return { state: 'error', status: result.status, code: result.code, message: result.message }
        const { items, next_after: next } = result.data
        return {
          state: 'success',
          data: { items, next_cursor: next, has_more: next !== null, total: null, offset: null },
        }
      }}
      onOpen={open}
      actions={[viewAction(open)]}
      emptyText={t('broker.sends.empty')}
    />
  )
}

function ledgerFacts(row: BrokerSendRow): Array<[string, ReactNode]> {
  const none = t('broker.none')
  const facts: Array<[string, ReactNode]> = [
    // In MYT, as 讯息去向 above says its times.
    [t('broker.sends.time'), mytTime(row.created_at_ms)],
    [t('broker.sends.updated'), mytTime(row.updated_at_ms)],
    [t('broker.sends.size'), row.size_bytes === null ? none : formatNumber(row.size_bytes)],
    [t('broker.sends.key'), <CopyId key="k" value={row.idempotency_key} label={t('broker.send.copyKey')} showValue />],
    [t('broker.sends.digest'), row.content_digest_hex === null
      ? none
      : <CopyId key="d" value={row.content_digest_hex} label={t('broker.view.copyDigest')} showValue />],
    [t('broker.sends.connectionVersion'), row.connection_version === null ? none : String(row.connection_version)],
    [t('broker.sends.tokenVersion'), row.token_version === null ? none : String(row.token_version)],
    [t('broker.sends.id'), <CopyId key="i" value={row.id} showValue />],
  ]
  if (row.traceparent !== null) facts.push([t('broker.sends.traceparent'), row.traceparent])
  if (row.connection_id !== null && row.topic !== null) {
    const link = (
      <a key="t" className="text-foreground underline" href={topicHref(row.connection_id, row.topic)}>
        {shortTopic(row.topic)}
      </a>
    )
    facts.push([t('broker.topics.topic'), link])
  }
  return facts
}

/**
 * The decision on an UNKNOWN row from its own page, by the same runs as anywhere. A row may be older than
 * this page or another person's, so it keeps its own small flow; a send this page made hears about it too.
 */
function useRowDecision(id: string, sends: RowOwner, onResolved: () => void) {
  const [own, dispatchOwn] = useReducer(sendFlowReducer, undefined, () => startSendFlow(''))
  const shared = flowOfLedger(sends.flows, id)
  const onFlow = (event: SendEvent): void => {
    dispatchOwn(event)
    sends.dispatchFlows({ type: 'ledger', ledgerId: id, event })
    if (event.type === 'decided') onResolved()
  }
  const { resolve } = useSendFlow(shared?.busy ? shared : own, onFlow)
  return {
    busy: own.busy !== null || shared?.busy != null,
    problem: own.decisionProblem?.refusal ?? null,
    onResolve: (resolution: BrokerResolution): void => resolve(id, resolution),
  }
}

function SendDetail(props: RowOwner & { id: string }): ReactElement {
  const { id } = props
  const [entity, reload] = useEntity<BrokerSendRow>(async (signal) => {
    const result = await brokerApi.getSend({ signal }, id)
    if (result.ok) return { state: 'found', row: result.data }
    return result.status === 404 ? { state: 'missing' } : { state: 'error', message: result.message }
  }, id)
  const decision = useRowDecision(id, props, reload)
  const one = t('broker.sends.one')
  const crumbs = [{ label: t('broker.nav.sends'), href: brokerHref('sends') }, { label: one }]
  if (entity.state !== 'found') return <EntityFallback state={entity} onRetry={reload} crumbs={crumbs} noun={one} />
  const row = entity.row
  return (
    <PageFrame
      testId="broker-send-detail"
      crumbs={crumbs}
      title={row.topic === null ? one : shortTopic(row.topic)}
      badge={<Status row={row} />}
      description={<span className="break-all font-mono text-xs">{row.topic ?? t('broker.none')}</span>}
    >
      {row.state === 'UNKNOWN' && row.resolution === null && (
        <section
          data-testid="broker-unknown"
          aria-label={t('broker.unknown.title')}
          className="flex flex-col gap-2 bg-warning/10 p-4 text-sm"
        >
          <p className="font-medium text-warning">{t('broker.unknown.title')}</p>
          <p>{t('broker.unknown.notResent')}</p>
          <UnknownDecision busy={decision.busy} problem={decision.problem} onResolve={decision.onResolve} />
        </section>
      )}
      {row.safe_error !== null && (
        <SectionCard title={t('broker.sends.why')}>
          <div className="text-muted-foreground">
            <BrokerReason reason={row.safe_error} adminDetail={row.admin_detail} />
          </div>
        </SectionCard>
      )}
      <BrokerJourney row={row} />
      <SectionCard title={t('broker.sends.ledger')} description={t('broker.sends.noBody')}>
        <Facts items={ledgerFacts(row)} />
      </SectionCard>
      {row.identity && (
        <SectionCard title={t('broker.identity.title')}><IdentityFacts identity={row.identity} /></SectionCard>
      )}
      {row.receipt !== null && (
        <SectionCard title={t('broker.sends.receipt')}><Facts items={receiptFacts(receiptShown(row))} /></SectionCard>
      )}
    </PageFrame>
  )
}

/** A row from before Penguin kept a one-partition topic's partition: its null partition was not recorded, which is not
 *  "not partitioned", and is never shown as 0. */
function receiptShown(row: BrokerSendRow): Record<string, unknown> {
  const receipt = row.receipt ?? {}
  return receipt.partition === null && row.partition_recorded === false
    ? { ...receipt, partition: t('broker.journey.receiptPartitionUnrecorded') }
    : receipt
}
