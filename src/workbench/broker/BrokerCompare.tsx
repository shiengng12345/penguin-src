import type { Dispatch, ReactElement } from 'react'
import { GitCompare, PinOff } from 'lucide-react'

import { Dot, Facts, FormMessage, InfoNote, SectionCard, TEXT_BUTTON, useAction } from '../components/page'
import { brokerApi } from './brokerApi'
import { t } from '../lib/i18n'
import { Masked, MaskedText, reasonWords } from './BrokerParts'
import {
  diffCounts, diffMessages, sampleAddress, sampleMessage, type Against, type CompareEvent,
  type CompareState, type DiffKind, type DiffRow, type MessageDiff, type PinnedMessage, type SampleProblem,
} from './messageDiff'


const KIND_WORDS = {
  changed: 'broker.compare.changed',
  added: 'broker.compare.oneSide',
  removed: 'broker.compare.oneSide',
  masked: 'broker.compare.notCompared',
} as const satisfies Record<DiffKind, string>

const SAMPLE_PROBLEMS = {
  none: 'broker.compare.noSample',
  unread: 'broker.compare.sampleUnread',
  batch_unknown: 'broker.compare.batchUnknown',
} as const satisfies Record<SampleProblem, string>

const Value = (props: { label: string; value: string | null }): ReactElement => (
  <div className="flex min-w-0 flex-col gap-0.5">
    <span className="text-xs leading-5 text-muted-foreground">{props.label}</span>
    <span className="min-w-0 break-all font-mono text-xs leading-5">
      {props.value === null && <span className="text-muted-foreground">{t('broker.none')}</span>}
      {props.value === '***' && <Masked text={props.value} />}
      {props.value !== null && props.value !== '***' && <MaskedText text={props.value} />}
    </span>
  </div>
)

function DiffGroup(props: { title: string; note?: string; rows: DiffRow[]; left: string; right: string }): ReactElement | null {
  const { left, right, rows, title } = props
  if (rows.length === 0) return null
  return (
    <div role="group" aria-label={title} className="flex min-w-0 flex-col" data-testid="broker-diff-group">
      <span className="text-xs font-medium leading-5 text-muted-foreground">{title}</span>
      {props.note !== undefined && <span className="text-xs leading-5 text-muted-foreground">{props.note}</span>}
      <ul className="m-0 flex list-none flex-col p-0">
        {rows.map((row) => (
          <li key={row.path} className="flex flex-col gap-1 border-b border-border py-2" data-testid="broker-diff-row">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1">
              <span className="min-w-0 break-all font-mono text-xs font-medium leading-5">{row.path}</span>
              <Dot tone={row.kind === 'masked' ? 'warning' : 'neutral'}>{t(KIND_WORDS[row.kind])}</Dot>
            </div>
            <div className="grid grid-cols-[minmax(0,1fr)] gap-x-3 gap-y-1 sm:grid-cols-2">
              <Value label={left} value={row.left} />
              <Value label={right} value={row.right} />
            </div>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A difference in three groups: the body by JSON path, the key and properties, the ids and trace on their own. */
export function DiffGroups(props: { diff: MessageDiff; left: string; right: string; identityNote: string }): ReactElement {
  const { diff, left, right } = props
  const { differences, notCompared } = diffCounts(diff)
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <p role="status" className="text-sm" data-testid="broker-diff-summary">
        {differences + notCompared === 0 && diff.body !== null
          ? t('broker.compare.noDifference')
          : t('broker.compare.summary', { differences, notCompared })}
      </p>
      {diff.body === null && <InfoNote>{t('broker.compare.bodyNotCompared')}</InfoNote>}
      <DiffGroup title={t('broker.compare.bodyGroup')} rows={diff.body ?? []} left={left} right={right} />
      <DiffGroup title={t('broker.compare.propertiesGroup')} rows={diff.properties} left={left} right={right} />
      <DiffGroup
        title={t('broker.compare.identityGroup')}
        note={props.identityNote}
        rows={diff.identity}
        left={left}
        right={right}
      />
    </div>
  )
}

const placeWords = (entryId: string | null, index: number): string =>
  t('broker.compare.place', { entry: entryId ?? t('broker.none'), n: index + 1 })

function Comparison(props: { pinned: PinnedMessage; against: Against }): ReactElement {
  const { against, pinned } = props
  if (against.kind === 'sample_problem') {
    return (
      <p role="status" className="bg-warning/10 px-3 py-2 text-[13px] leading-[18px] text-warning" data-testid="broker-sample-problem">
        {t(SAMPLE_PROBLEMS[against.problem])}
      </p>
    )
  }
  const right = against.kind === 'sample'
    ? t('broker.compare.sample')
    : placeWords(against.entryId, against.message.index)
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="broker-comparison">
      {against.kind === 'sample' && <InfoNote>{t('broker.compare.sampleMeans')}</InfoNote>}
      <DiffGroups
        diff={diffMessages(pinned.message, against.message)}
        left={t('broker.compare.pinnedSide')}
        right={right}
        identityNote={t('broker.compare.identityNote')}
      />
    </div>
  )
}

/** What is pinned, a way to the last ACKED sample, and the comparison on screen. All of it in this page's memory only. */
export function ComparePanel(props: {
  connectionId: string
  topic: string
  pinned: PinnedMessage
  against: CompareState['against']
  dispatch: Dispatch<CompareEvent>
  onRevoked(): void
}): ReactElement {
  const { connectionId, dispatch, onRevoked, pinned, topic } = props
  const sample = useAction(async () => {
    const compared = (against: Against) => ({ ok: true as const, data: against })
    const problem = (kind: SampleProblem) => compared({ kind: 'sample_problem', problem: kind })
    // shortcut: the exact topic, so a partition's own page finds no send made to its partitioned topic; ask the server for those when it can match them.
    const sends = await brokerApi.listSends({}, { state: 'ACKED', connection_id: connectionId, topic, limit: 1 })
    if (!sends.ok) {
      if (sends.status === 403) onRevoked()
      return sends
    }
    const row = sends.data.items[0]
    if (row === undefined) return problem('none')
    const address = sampleAddress(row)
    if (address === null) return problem('unread')
    const read = await brokerApi.viewMessages({}, {
      connection_id: connectionId,
      topic: address.topic,
      read: { kind: 'ledger_entry', ledger_id: address.ledgerId, entry_id: address.entryId },
      reveal_opaque: false,
    })
    if (!read.ok) {
      if (read.status === 403) onRevoked()
      return read.status === 404 ? problem('unread') : read
    }
    const found = sampleMessage(read.data, row)
    return 'problem' in found ? problem(found.problem) : compared({ kind: 'sample', ...found })
  }, { onDone: (against) => dispatch({ type: 'compared', forPin: pinned, against }) })
  const { message } = pinned
  return (
    <SectionCard
      title={t('broker.compare.title')}
      aside={(
        <button type="button" className={TEXT_BUTTON} data-testid="broker-unpin" onClick={() => dispatch({ type: 'unpinned' })}>
          <PinOff />{t('broker.compare.unpin')}
        </button>
      )}
    >
      <div className="flex min-w-0 flex-col gap-3" data-testid="broker-pinned">
        <Facts items={[
          [t('broker.compare.position'), placeWords(pinned.entryId, message.index)],
          [t('broker.view.key'), <span key="key" className="break-all">{message.key ?? t('broker.none')}</span>],
        ]} />
        <div>
          <button
            type="button"
            className={TEXT_BUTTON}
            data-testid="broker-compare-sample"
            disabled={sample.busy}
            onClick={() => void sample.run()}
          >
            <GitCompare />{sample.busy ? t('common.loading') : t('broker.compare.withSample')}
          </button>
        </div>
        {sample.error !== null && <FormMessage error>{reasonWords(sample.error)}</FormMessage>}
        {props.against === null
          ? <p className="text-[13px] leading-[18px] text-muted-foreground">{t('broker.compare.howTo')}</p>
          : <Comparison pinned={pinned} against={props.against} />}
      </div>
    </SectionCard>
  )
}
