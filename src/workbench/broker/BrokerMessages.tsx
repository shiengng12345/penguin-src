import { useEffect, useReducer, useState, type ReactElement, type ReactNode } from 'react'
import { Eye, GitCompare, Pin, Search } from 'lucide-react'

import {
  brokerApi, OPEN_CONFIRM, type BrokerRead, type BrokerViewAnswer, type BrokerViewedMessage,
} from './brokerApi'
import {
  CopyId, FILTER_BOX, Facts, FilterSelect, FormField, FormMessage, INPUT, InfoNote, PRIMARY_BUTTON, RadioCards,
  SectionCard, TEXT_BUTTON, useAction,
} from '../components/page'
import { formatNumber, t, tOr } from '../lib/i18n'
import { ComparePanel } from './BrokerCompare'
import { BrokerProblem, CODE_BOX, KeyValues, MaskedText, PartitionList } from './BrokerParts'
import { OpenConfirm } from './BrokerReadPanels'
import { NO_COMPARE, compareReducer, type CompareEvent, type PinnedMessage } from './messageDiff'
import { NEW_VIEW, onOpenedView, takeOpenedView, viewRead, viewedBodyText, type ViewFields, type ViewMode, type ViewProblem } from './messageView'

/**
 * A limited view: nothing here creates a subscription or moves a cursor, and a
 * message stays in this component's memory only, gone when its panel is closed.
 * Peek names no subscription to the broker: it is read from the topic's own
 * cursor list (Phase 0 P0-7), so a missing one is said, never created.
 */
export function BrokerMessages(props: {
  connectionId: string
  topic: string
  /** What was read has gone from here: what the message being written took from it must go as well. */
  onRevoked(): void
}): ReactElement {
  const { connectionId, topic } = props
  const [compare, dispatchCompare] = useReducer(compareReducer, NO_COMPARE)
  // A link may say where to start (`openViewAt`): the form is filled, nothing is read until Look.
  const [fields, setFields] = useState(() => takeOpenedView(connectionId, topic) ?? NEW_VIEW)
  useEffect(() => onOpenedView(() => {
    const at = takeOpenedView(connectionId, topic)
    if (at !== null) setFields(at)
  }), [connectionId, topic])
  const [problem, setProblem] = useState<ViewProblem | null>(null)
  const [viewed, setViewed] = useState<{ answer: BrokerViewAnswer; read: BrokerRead } | null>(null)
  // The right has gone: nothing read under it stays.
  const revoke = (): void => {
    setViewed(null)
    dispatchCompare({ type: 'revoked' })
    props.onRevoked()
  }
  // The open rule asked, and the person said yes: later reads of this panel open the topic with that answer.
  const [confirmed, setConfirmed] = useState(false)
  const view = useAction(
    async (read: BrokerRead, revealOpaque: boolean, opened: boolean = confirmed) => {
      const input = { connection_id: connectionId, topic, read, reveal_opaque: revealOpaque }
      const result = await brokerApi.viewMessages({}, input, opened)
      if (!result.ok && result.status === 403) revoke()
      return result.ok ? { ok: true as const, data: { answer: result.data, read } } : { ...result, details: { ...result.details, code: result.code, read } }
    },
    {
      onDone: (read) => {
        setViewed(read)
        dispatchCompare({ type: 'read' })
      },
    },
  )
  const look = (): void => {
    const built = viewRead(fields)
    setProblem('problem' in built ? built.problem : null)
    if ('read' in built) void view.run(built.read, false)
  }
  return (
    <>
      <div data-testid="broker-view-limited"><InfoNote>{t('broker.view.limited')}</InfoNote></div>
      <SectionCard title={t('broker.view.where')}>
        <div className="flex flex-col gap-3">
          <ViewModeChoice fields={fields} onChange={(change) => { setFields(change); setProblem(null) }} />
          <div className="flex flex-wrap items-end gap-3">
            <ViewFieldsFor fields={fields} onChange={setFields} />
            <button
              type="button"
              data-testid="broker-view-look"
              className={PRIMARY_BUTTON}
              disabled={view.busy}
              onClick={look}
            >
              <Search />{view.busy ? t('common.loading') : t('broker.view.look')}
            </button>
          </div>
          {problem !== null && <FormMessage error>{t(problem)}</FormMessage>}
        </div>
      </SectionCard>
      {compare.revoked && (
        <div data-testid="broker-compare-revoked"><InfoNote>{t('broker.compare.revoked')}</InfoNote></div>
      )}
      {compare.pinned !== null && (
        <ComparePanel
          key={compare.pinned.message.sha256}
          connectionId={connectionId}
          topic={topic}
          pinned={compare.pinned}
          against={compare.against}
          dispatch={dispatchCompare}
          onRevoked={revoke}
        />
      )}
      {/* The last read's failure says nothing about a read stopped here. */}
      {problem === null && view.error !== null && view.details?.code === OPEN_CONFIRM && (
        <OpenConfirm onConfirm={() => {
          setConfirmed(true)
          const read = view.details?.read as BrokerRead | undefined
          if (read !== undefined) void view.run(read, false, true)
        }} />
      )}
      {problem === null && view.error !== null && view.details?.code !== OPEN_CONFIRM && (
        <BrokerProblem message={view.error} details={view.details} />
      )}
      {view.error === null && viewed !== null && (
        <ViewResult
          answer={viewed.answer}
          connectionId={connectionId}
          busy={view.busy}
          onReveal={() => void view.run(viewed.read, true)}
          pinned={compare.pinned}
          dispatchCompare={dispatchCompare}
        />
      )}
    </>
  )
}

function ViewModeChoice(props: { fields: ViewFields; onChange(fields: ViewFields): void }): ReactElement {
  return (
    <RadioCards<ViewMode>
      legend={t('broker.view.where')}
      name="broker-view-mode"
      columns={3}
      value={props.fields.mode}
      onChange={(mode) => props.onChange({ ...props.fields, mode })}
      options={[
        { value: 'examine', title: t('broker.view.examine'), help: t('broker.view.examineHelp') },
        { value: 'ledger_entry', title: t('broker.view.ledgerEntry'), help: t('broker.view.ledgerEntryHelp') },
        { value: 'peek', title: t('broker.view.peek'), help: t('broker.view.peekHelp') },
      ]}
    />
  )
}

type NumberField = 'ledger' | 'entry' | 'position'

function NumberBox(props: {
  label: string
  name: NumberField
  help?: string
  fields: ViewFields
  onChange(fields: ViewFields): void
}): ReactElement {
  const { fields, name } = props
  return (
    <FormField label={props.label} help={props.help} className="w-32">
      <input
        className={`${INPUT} text-center`}
        inputMode="numeric"
        value={fields[name]}
        onChange={(event) => props.onChange({ ...fields, [name]: event.target.value })}
        autoComplete="off"
      />
    </FormField>
  )
}

function ViewFieldsFor(props: { fields: ViewFields; onChange(fields: ViewFields): void }): ReactElement {
  const { fields, onChange } = props
  if (fields.mode === 'ledger_entry') {
    return (
      <>
        <NumberBox {...props} label={t('broker.view.ledger')} name="ledger" />
        <NumberBox {...props} label={t('broker.view.entry')} name="entry" />
      </>
    )
  }
  return (
    <>
      {fields.mode === 'examine' && (
        <div className="flex flex-col gap-1.5">
          <span className="text-sm font-medium leading-5">{t('broker.view.from')}</span>
          <FilterSelect
            label={t('broker.view.from')}
            value={fields.from}
            onChange={(value) => onChange({ ...fields, from: value === 'latest' ? 'latest' : 'earliest' })}
            className={FILTER_BOX}
            options={[
              { value: 'earliest', label: t('broker.view.earliest') },
              { value: 'latest', label: t('broker.view.latest') },
            ]}
          />
        </div>
      )}
      {fields.mode === 'peek' && (
        <FormField
          label={t('broker.view.subscription')}
          help={t('broker.view.subscriptionHelp')}
          className="min-w-[200px] flex-1"
        >
          <input
            className={`${INPUT} text-center`}
            value={fields.subscription}
            onChange={(event) => onChange({ ...fields, subscription: event.target.value })}
            autoComplete="off"
          />
        </FormField>
      )}
      <NumberBox {...props} label={t('broker.view.position')} name="position" help={t('broker.view.positionHelp')} />
    </>
  )
}

const Outcome = (props: { children: string }): ReactElement => (
  <p role="status" className="pg-card p-4 text-sm" data-testid="broker-view-outcome">{props.children}</p>
)

export function ViewResult(props: {
  answer: BrokerViewAnswer
  connectionId: string
  busy: boolean
  onReveal(): void
  /** Together: this view is on a topic, and a person can pin and compare from it. */
  pinned?: PinnedMessage | null
  dispatchCompare?(event: CompareEvent): void
}): ReactElement {
  const { answer, dispatchCompare, pinned } = props
  if (answer.result === 'EXPAND_BY_PARTITION') {
    const total = answer.partitions_total ?? answer.partitions.length
    return (
      <PartitionList connectionId={props.connectionId} partitions={answer.partitions} total={total} mode="messages" />
    )
  }
  if (answer.result === 'NO_SUCH_SUBSCRIPTION') {
    return <Outcome>{t('broker.view.noSubscription', { name: answer.subscription ?? '' })}</Outcome>
  }
  if (answer.result === 'NOT_FOUND') return <Outcome>{t('broker.view.notFound')}</Outcome>
  if (answer.result === 'UNSUPPORTED' || answer.entry === null) {
    return <Outcome>{t('broker.view.unsupported', { reason: answer.reason ?? '' })}</Outcome>
  }
  const { entry } = answer
  const none = t('broker.none')
  return (
    <>
      <SectionCard title={t('broker.view.entryTitle')}>
        <Facts items={[
          [t('broker.view.entryId'), entry.entry_id ?? none],
          [t('broker.view.publishTime'), entry.publish_time ?? none],
          [t('broker.view.producer'), entry.producer_name ?? none],
          [t('broker.view.messageCount'), formatNumber(entry.messages.length)],
        ]} />
        {entry.properties.length > 0 && <KeyValues label={t('broker.view.entryProperties')} rows={entry.properties} />}
        {entry.limits.length > 0 && (
          <ul className="mt-3 flex list-none flex-col gap-1 p-0" data-testid="broker-view-limits">
            {entry.limits.map((limit, index) => (
              <li key={index} className="bg-warning/10 px-3 py-2 text-[13px] leading-[18px] text-warning">
                {limitWords(limit)}
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
      {entry.messages.length === 0 && (
        <p role="status" className="pg-card p-4 text-sm">{t('broker.view.noMessages')}</p>
      )}
      {entry.messages.map((message) => (
        <MessageCard key={message.index} message={message} busy={props.busy} onReveal={props.onReveal}>
          {dispatchCompare !== undefined && (
            <MessageActions
              message={message}
              entryId={entry.entry_id}
              pinned={pinned ?? null}
              dispatch={dispatchCompare}
            />
          )}
        </MessageCard>
      ))}
    </>
  )
}

function limitWords(limit: Record<string, unknown>): string {
  const kind = String(limit.kind)
  const params = Object.fromEntries(
    Object.entries(limit).map(([key, value]) => [key, typeof value === 'number' ? value : String(value)]),
  )
  return tOr(`broker.limit.${kind}`, kind, params)
}

function OpaqueBody(props: { message: BrokerViewedMessage; busy: boolean; onReveal(): void }): ReactElement {
  const { body, size } = props.message
  const hex = body.hex ?? null
  return (
    <div className="flex flex-col items-start gap-2" data-testid="broker-opaque">
      <p className="text-sm text-muted-foreground">
        {t('broker.view.opaque', { size: formatNumber(body.size ?? size) })}
      </p>
      {body.withheld === true
        ? <p className="text-sm text-muted-foreground" data-testid="broker-opaque-withheld">{t('broker.view.withheld')}</p>
        : hex === null
        ? (
          <button type="button" className={TEXT_BUTTON} disabled={props.busy} onClick={props.onReveal}>
            <Eye />{t('broker.view.showHex')}
          </button>
        )
        : (
          <pre
            tabIndex={0}
            aria-label={t('broker.view.hex')}
            className={`max-h-60 w-full overflow-auto whitespace-pre-wrap break-all ${CODE_BOX}`}
          >
            {hex}
          </pre>
        )}
    </div>
  )
}

/** What can be done with one message. Pinned, it is what others compare with. */
function MessageActions(props: {
  message: BrokerViewedMessage
  entryId: string | null
  pinned: PinnedMessage | null
  dispatch(event: CompareEvent): void
}): ReactElement {
  const { dispatch, entryId, message, pinned } = props
  const isPinned = pinned !== null && pinned.entryId === entryId && pinned.message.index === message.index
    && pinned.message.sha256 === message.sha256
  return (
    <div className="flex flex-wrap items-center gap-2 pt-1" data-testid="broker-message-actions">
      {isPinned
        ? <span className="text-xs font-medium leading-5 text-muted-foreground">{t('broker.compare.isPinned')}</span>
        : (
          <button
            type="button"
            className={TEXT_BUTTON}
            data-testid="broker-pin"
            onClick={() => dispatch({ type: 'pinned', pinned: { entryId, message } })}
          >
            <Pin />{t('broker.compare.pin')}
          </button>
        )}
      {pinned !== null && !isPinned && (
        <button
          type="button"
          className={TEXT_BUTTON}
          data-testid="broker-compare-pinned"
          onClick={() => dispatch({ type: 'compared', forPin: pinned, against: { kind: 'message', entryId, message } })}
        >
          <GitCompare />{t('broker.compare.withPinned')}
        </button>
      )}
    </div>
  )
}

function MessageCard(props: {
  message: BrokerViewedMessage
  busy: boolean
  onReveal(): void
  children: ReactNode
}): ReactElement {
  const { message } = props
  const { body } = message
  const size = (
    <span className="text-xs tabular-nums text-muted-foreground">
      {t('broker.view.bytes', { size: formatNumber(message.size) })}
    </span>
  )
  const digest = <CopyId key="sha" value={message.sha256} label={t('broker.view.copyDigest')} showValue />
  return (
    <SectionCard title={t('broker.view.message', { n: message.index + 1 })} aside={size}>
      <div data-testid="broker-message" className="flex min-w-0 flex-col gap-2">
        <Facts items={[
          [t('broker.view.key'), message.key ?? t('broker.none')],
          [t('broker.view.digest'), digest],
        ]} />
        {message.properties.length > 0 && <KeyValues label={t('broker.view.properties')} rows={message.properties} />}
        {body.kind === 'json' && (
          <pre
            tabIndex={0}
            aria-label={t('broker.view.body')}
            className={`overflow-x-auto ${CODE_BOX}`}
          >
            <MaskedText text={viewedBodyText(body)} />
          </pre>
        )}
        {body.kind === 'absent' && <p className="text-sm text-muted-foreground">{t('broker.view.absent')}</p>}
        {body.kind === 'opaque' && <OpaqueBody {...props} />}
        {props.children}
      </div>
    </SectionCard>
  )
}
