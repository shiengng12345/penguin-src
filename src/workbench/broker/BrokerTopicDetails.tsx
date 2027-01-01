import type { ReactElement, ReactNode } from 'react'
import { RefreshCw } from 'lucide-react'

import { DataTable, Hint, TEXT_BUTTON, clientPage, type Column } from '../components/page'
import type { BrokerSupport, BrokerTopicState } from './brokerApi'
import { formatNumber, t, tOr } from '../lib/i18n'
import {
  NATIVE_PUBLISHER_FIELDS, NATIVE_SUBSCRIPTION_FIELDS, NATIVE_TOPIC_FIELDS, formatDigits, listedRows, subscriptionRows,
  type NativeRow,
} from './brokerLogic'
import { PartitionList, Unsupported, fullTime, nativeCell } from './BrokerParts'

/** The broker's own names for its rates. */
const RATE_IN = 'msgRateIn'
const RATE_OUT = 'msgRateOut'
const nativeLabel = (key: string): string => tOr(`broker.native.${key}`, key)

function Tile(props: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col border-l border-border px-4" data-testid="broker-state-tile">
      <div className="text-xs leading-[18px] text-muted-foreground">{props.label}</div>
      <div className="text-lg font-semibold leading-6 tabular-nums">{props.children}</div>
    </div>
  )
}

/** A count as a number, or as the digits of a 64-bit counter (never rounded). */
const numberOf = (value: BrokerSupport): ReactNode => {
  if (value.support !== 'supported') return <Unsupported />
  if (typeof value.value === 'number') return formatNumber(value.value)
  return typeof value.value === 'string' && /^(0|[1-9]\d*)$/.test(value.value) ? formatDigits(value.value) : <Unsupported />
}
const countOf = (value: BrokerSupport): ReactNode =>
  value.support === 'supported' && Array.isArray(value.value) ? formatNumber(value.value.length) : <Unsupported />

/** The topic at a glance, always in reach while writing: real numbers at the time it says. */
export function BrokerStatusBar(props: { state: BrokerTopicState; onReload(): void }): ReactElement {
  const { state } = props
  const { summary } = state
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-[13px] leading-[18px] text-muted-foreground" data-testid="broker-observed">
          {t('broker.state.observed', { time: fullTime(state.observed_at_unix_ms) })}
        </p>
        <button type="button" className={TEXT_BUTTON} onClick={props.onReload}>
          <RefreshCw />{t('broker.state.reload')}
        </button>
      </div>
      {/* A line stands before each number; the one that starts a row has its line cut off, wherever the row breaks. */}
      <div className="overflow-hidden">
        <div className="-ml-[17px] flex flex-wrap gap-y-2" aria-label={t('broker.state.summary')} role="group">
          <Tile label={t('broker.status.rateIn')}>{nativeCell(RATE_IN, state.native[RATE_IN])}</Tile>
          <Tile label={t('broker.status.rateOut')}>{nativeCell(RATE_OUT, state.native[RATE_OUT])}</Tile>
          <Tile label={t('broker.status.backlog')}>{numberOf(summary.backlog_messages)}</Tile>
          <Tile label={t('broker.state.publishers')}>{countOf(summary.producers)}</Tile>
          <Tile label={t('broker.state.subscriptions')}>{countOf(summary.subscriptions)}</Tile>
        </div>
      </div>
    </div>
  )
}

function Section(props: { title: string; help?: string; children: ReactNode }): ReactElement {
  return (
    <section aria-label={props.title} className="flex flex-col gap-1 pt-3">
      <h3 className="flex items-center gap-1.5 text-sm font-semibold leading-6">{props.title}{props.help !== undefined && <Hint>{props.help}</Hint>}</h3>
      {props.children}
    </section>
  )
}

/** Name left, value right, a line each; two columns where the pane (not the window) has the room. */
function Values(props: { items: Array<[string, ReactNode]> }): ReactElement {
  return (
    <div className="@container">
      <dl className="grid grid-cols-[minmax(0,1fr)] gap-x-6 @[700px]:grid-cols-2">
        {props.items.map(([label, value]) => (
          <div key={label} className="flex min-h-[30px] min-w-0 items-center justify-between gap-3 border-b border-border">
            <dt className="min-w-0 break-words text-xs leading-5 text-muted-foreground">{label}</dt>
            <dd className="shrink-0 text-sm font-medium tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

/** Everything the broker reports, under its own names. */
export function BrokerTopicDetails(props: { connectionId: string; state: BrokerTopicState }): ReactElement {
  const { connectionId, state } = props
  const { native, summary } = state
  const publishers = listedRows(native.publishers)
  const subscriptions = subscriptionRows(state)
  const facts = NATIVE_TOPIC_FIELDS.map((key): [string, ReactNode] => [
    `${nativeLabel(key)} (${key})`,
    nativeCell(key, native[key]),
  ])
  return (
    <>
      {state.partitions_total > 0 && (
        <PartitionList
          connectionId={connectionId}
          partitions={state.partitions}
          total={state.partitions_total}
          mode="state"
        />
      )}
      <p className="text-xs leading-[18px] text-muted-foreground">{t('broker.state.deliveryNote')}</p>
      <Section title={t('broker.state.nativeTitle')} help={t('broker.state.nativeHelp')}>
        <Values items={[[t('broker.state.messagesIn'), numberOf(summary.messages_in_total)], ...facts]} />
        {/* Kafka's fact, on hold: on Pulsar this would only ever say unsupported. */}
        {summary.consumer_group_lag.support === 'supported' && (
          <Values items={[[t('broker.state.lag'), numberOf(summary.consumer_group_lag)]]} />
        )}
      </Section>
      <Section title={t('broker.state.publishers')}>
        {publishers === null ? <Unsupported /> : (
          <NativeTable
            label={t('broker.state.publishers')}
            name="producerName"
            fields={NATIVE_PUBLISHER_FIELDS}
            rows={publishers}
            empty={t('broker.state.noPublishers')}
            itemName={[t('broker.state.publisher_one'), t('broker.state.publisher_other')]}
          />
        )}
      </Section>
      <Section title={t('broker.state.subscriptions')}>
        {subscriptions === null ? <Unsupported /> : (
          <NativeTable
            label={t('broker.state.subscriptions')}
            name="name"
            fields={NATIVE_SUBSCRIPTION_FIELDS}
            rows={subscriptions}
            empty={t('broker.state.noSubscriptions')}
            itemName={[t('broker.state.subscription_one'), t('broker.state.subscription_other')]}
          />
        )}
      </Section>
    </>
  )
}

/** Rows of native values under their native names: the kit's table, on the rows the state already holds. */
function NativeTable(props: {
  label: string
  /** The field that names a row. */
  name: string
  fields: readonly string[]
  rows: NativeRow[]
  empty: string
  itemName: [string, string]
}): ReactElement {
  const columns: Column<NativeRow>[] = [
    {
      key: props.name,
      header: nativeLabel(props.name),
      className: 'font-medium',
      cell: (row) => nativeCell(props.name, row[props.name]),
    },
    ...props.fields.map((key) => ({
      key,
      header: nativeLabel(key),
      cell: (row: NativeRow) => nativeCell(key, row[key]),
    })),
  ]
  return (
    <DataTable<NativeRow>
      label={props.label}
      columns={columns}
      rowKey={(row) => String(row[props.name])}
      paging="offset"
      bare
      noSearch
      noReload
      itemName={props.itemName}
      emptyText={props.empty}
      reloadKey={JSON.stringify(props.rows)}
      load={(query) => clientPage(props.rows, query)}
    />
  )
}
