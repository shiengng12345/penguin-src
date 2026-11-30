import { useState, type ReactElement, type ReactNode } from 'react'
import { ChevronRight, CircleHelp } from 'lucide-react'

import type { BrokerAdminDetail, BrokerIdentity, BrokerResolution } from './brokerApi'
import {
  ConfirmDialog, Dot, Facts, INPUT, InfoNote, PRIMARY_BUTTON, RadioCards, TEXT_BUTTON,
  UntrustedText, formatTime, untrustedNodes,
} from '../components/page'
import { formatNumber, t, tOr } from '../lib/i18n'
import {
  IDENTITY_NAMES, adminDetailOf, formatDigits, maskedParts, nativeValue, shortTopic, type NativeValue,
} from './brokerLogic'
import { knownReasonWords } from './brokerReasons'
import { topicHref, type BrokerPanel } from './brokerRoutes'
import type { Refusal } from './sendFlow'

/** The kit's field with its words in the middle, as the owner wants every short box. */
export const CENTERED_INPUT = `${INPUT} text-center`

/** What a Pulsar without an admin address cannot do here, and why, in place of it. */
export function NeedsAdmin(props: { kind: 'topics' | 'state' | 'browse' | 'search' | 'watch' }): ReactElement {
  return <div data-testid={`broker-needs-admin-${props.kind}`}><InfoNote>{t(`broker.noAdmin.${props.kind}`)}</InfoNote></div>
}

/** A refusal in plain words: its stable code's words when Penguin names it; else its own sentence. */
export function reasonWords(reason: string | null, code?: string | null): string {
  const known = knownReasonWords(code, reason ?? '')
  if (known !== null) return known
  // A sentence from Rust may start in lower case, as it would inside a log line.
  const text = reason ?? ''
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** A refusal in plain words, with the detail the refusal carries about the address, when it carries one. */
export function BrokerReason(props: {
  reason: string | null
  code?: string | null
  adminDetail?: BrokerAdminDetail | null
}): ReactElement | null {
  const { adminDetail, reason } = props
  if (reason === null) return null
  return (
    <div data-testid="broker-reason" className="flex flex-col gap-1 text-sm leading-5">
      <p>{reasonWords(reason, props.code)}</p>
      {adminDetail && <p className="break-words">{adminDetail.words}</p>}
    </div>
  )
}

/** A failed read, with its way back. A page never ends blank. */
export function BrokerProblem(props: {
  message: string
  details?: Record<string, unknown>
  onRetry?(): void
}): ReactElement {
  return (
    <div role="alert" className="pg-card flex flex-col items-start gap-3 p-4 text-destructive">
      <BrokerReason
        reason={props.message}
        code={typeof props.details?.code === 'string' ? props.details.code : null}
        adminDetail={adminDetailOf(props.details)}
      />
      {props.onRetry && (
        <button type="button" className={TEXT_BUTTON} onClick={props.onRetry}>{t('common.retry')}</button>
      )}
    </div>
  )
}

/** A whole page this person cannot use, and why. */
export function PageUnavailable(props: { title: string; why: string; children?: ReactNode }): ReactElement {
  return (
    <div className="flex flex-1 items-center justify-center p-8" data-testid="broker-unavailable">
      <div className="max-w-md border border-border bg-card p-6 text-center text-sm" role="status">
        <p className="font-medium">{props.title}</p>
        <p className="mt-1.5 text-[13px] leading-5 text-muted-foreground">{props.why}</p>
        {props.children && <div className="mt-3 flex justify-center gap-2">{props.children}</div>}
      </div>
    </div>
  )
}

const NO_MARKER = 'list-none [&::-webkit-details-marker]:hidden'

/** A part of a page folded away. Closed, its content is gone, so what it read stays nowhere. */
export function Disclosure(props: {
  title: string
  defaultOpen?: boolean
  testId?: string
  onToggle?(open: boolean): void
  children: ReactNode
}): ReactElement {
  const [open, setOpen] = useState(props.defaultOpen === true)
  return (
    <details
      data-testid={props.testId}
      open={open}
      onToggle={(event) => { setOpen(event.currentTarget.open); props.onToggle?.(event.currentTarget.open) }}
      className="group border-b border-border"
    >
      <summary
        className={`flex min-h-11 cursor-pointer items-center gap-2 text-sm font-medium md:min-h-9 ${NO_MARKER}`}
      >
        <ChevronRight className="h-4 w-4 text-muted-foreground group-open:rotate-90" aria-hidden="true" />
        {props.title}
      </summary>
      {open && <div className="flex flex-col gap-3 pb-3">{props.children}</div>}
    </details>
  )
}

/** The one mark of a value the protocol does not have: never a zero, never a blank. */
export function Unsupported(props: { raw?: string }): ReactElement {
  const help = props.raw === undefined ? t('broker.unsupportedHelp') : t('broker.unsupportedRaw', { raw: props.raw })
  return (
    <span
      data-testid="broker-unsupported"
      title={help}
      className="inline-flex items-center gap-1 text-sm font-normal text-muted-foreground"
    >
      <CircleHelp className="h-3.5 w-3.5" aria-hidden="true" />{t('broker.unsupported')}
    </span>
  )
}

/** As the kit writes a time (`formatTime`), to the second. */
/** Malaysia time (UTC+8) whatever this computer's zone, as every Penguin page shows a send's times. */
// i18n-ignore: the zone's name, as Rust's journey writes it
export const mytTime = (ms: number): string => `${new Date(ms + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')} MYT`

export function fullTime(ms: number): string {
  const seconds = String(new Date(ms).getSeconds()).padStart(2, '0')
  return `${formatTime(Math.floor(ms / 1000))}:${seconds}`
}

function shownNative(value: NativeValue): ReactNode {
  switch (value.kind) {
    case 'unsupported': return <Unsupported raw={value.raw} />
    case 'never': return t('broker.never')
    case 'time': return fullTime(value.ms)
    case 'number': return formatNumber(value.value)
    case 'digits': return formatDigits(value.text)
    case 'bool': return value.value ? t('broker.yes') : t('broker.no')
    case 'text': return value.text
  }
}

export const nativeCell = (key: string, value: unknown): ReactNode => shownNative(nativeValue(key, value))

/** A value the connection's rules hid: it looks hidden, and says why. */
export function Masked(props: { text: string }): ReactElement {
  return (
    <mark
      data-testid="broker-masked"
      title={t('broker.view.maskedHelp')}
      className="rounded-tiny bg-warning/15 px-0.5 text-warning"
    >
      {props.text}
    </mark>
  )
}

export const CODE_BOX = 'bg-muted p-3 font-mono text-[12px] leading-5 text-foreground'

/** What Penguin's message view puts in place of a masked value (MASKED in src-tauri/src/broker/commands/messages.rs). */
const MASKED = '***'

export function KeyValues(props: { label: string; rows: Array<{ key: string; value: string }> }): ReactElement {
  return (
    <div className="mt-3 flex flex-col gap-1" role="group" aria-label={props.label}>
      <span className="text-xs leading-5 text-muted-foreground">{props.label}</span>
      {props.rows.map((row) => (
        <div
          key={row.key}
          className="grid border-b border-border py-1 font-mono text-xs sm:grid-cols-[1fr_2fr] sm:gap-x-3"
        >
          <UntrustedText className="break-all text-muted-foreground" text={row.key} />
          <span className="break-all">{row.value === MASKED ? <Masked text={row.value} /> : <UntrustedText text={row.value} />}</span>
        </div>
      ))}
    </div>
  )
}

/** A message's text, its masked values looking masked. */
export function MaskedText(props: { text: string }): ReactElement {
  return (
    <>
      {maskedParts(props.text).map((part, index) => (
        part.masked ? <Masked key={index} text={part.text} /> : <span key={index}>{untrustedNodes(part.text, false)}</span>
      ))}
    </>
  )
}

const RECEIPT_ORDER = ['protocol', 'ledger_id', 'entry_id', 'partition', 'batch_index', 'producer_name', 'sequence_id']

/** A receipt in its native fields. Pulsar's "not partitioned" is a fact of its own, not partition zero. */
export function receiptFacts(receipt: Record<string, unknown>): Array<[string, ReactNode]> {
  const known = RECEIPT_ORDER.filter((key) => key in receipt)
  const others = Object.keys(receipt).filter((key) => !RECEIPT_ORDER.includes(key))
  return [...known, ...others].map((key) => {
    const value = receipt[key]
    const label = `${tOr(`broker.receipt.${key}`, key)} (${key})`
    if (value === null || value === undefined) return [label, tOr(`broker.receipt.${key}.none`, t('broker.none'))]
    return [label, typeof value === 'object' ? JSON.stringify(value) : String(value)]
  })
}

export const statusWords = (status: string): string => tOr(`broker.sendState.${status}`, status)

const SOURCE_WORDS = { user: 'broker.identity.user', auto: 'broker.identity.auto' } as const

const sourceWords = (source: keyof typeof SOURCE_WORDS): string => t(SOURCE_WORDS[source])

/** The ids every send carries, as they actually went out, and who filled each. */
export function IdentityFacts(props: { identity: BrokerIdentity }): ReactElement {
  const { identity } = props
  return (
    <div data-testid="broker-identity" className="flex flex-col gap-2">
      <span className="text-sm font-medium leading-5">{t('broker.identity.title')}</span>
      <Facts items={IDENTITY_NAMES.map((name) => [
        `${name} (${sourceWords(identity.source[name])})`,
        <span key={name} className="min-w-0 break-all font-mono text-xs">{identity[name]}</span>,
      ])} />
    </div>
  )
}

interface DecisionProps {
  /** A decision is running, here or on another page showing this send: nothing else starts or closes. */
  busy: boolean
  /** Why the last decision did not go through. */
  problem: Refusal | null
  onResolve(resolution: BrokerResolution): void
}

/**
 * A send whose result nobody knows. It was not resent and never will be by
 * itself: a person decides. Resolve writes the decision and sends nothing.
 * The decision's run belongs to whoever owns the send; this only asks.
 */
export function UnknownDecision(props: DecisionProps): ReactElement {
  const [dialog, setDialog] = useState(false)
  // While a decision runs the dialog stays: closing it would not stop what is running.
  const close = (): void => { if (!props.busy) setDialog(false) }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={TEXT_BUTTON} disabled={props.busy} onClick={() => setDialog(true)}>
          {t('broker.unknown.resolve')}
        </button>
      </div>
      {/* A refusal can land after its dialog is gone, on the page the person went to. It still says why. */}
      {!dialog && <DecisionProblem {...props} />}
      {dialog && <ResolveDialog {...props} onClose={close} />}
    </div>
  )
}

function DecisionProblem(props: DecisionProps): ReactElement | null {
  if (props.problem === null) return null
  return (
    <div role="alert" className="text-destructive">
      <BrokerReason reason={props.problem.reason} code={props.problem.code} adminDetail={props.problem.admin_detail} />
    </div>
  )
}

function ResolveDialog(props: DecisionProps & { onClose(): void }): ReactElement {
  const [choice, setChoice] = useState<BrokerResolution>('CONFIRMED_SENT')
  const footer = (
    <>
      <button type="button" className={TEXT_BUTTON} disabled={props.busy} onClick={props.onClose}>
        {t('common.cancel')}
      </button>
      <button type="button" className={PRIMARY_BUTTON} disabled={props.busy} onClick={() => props.onResolve(choice)}>
        {t('broker.unknown.apply')}
      </button>
    </>
  )
  return (
    <ConfirmDialog title={t('broker.unknown.resolveTitle')} onClose={props.onClose} footer={footer}>
      <p>{t('broker.unknown.resolveHelp')}</p>
      <RadioCards<BrokerResolution>
        legend={t('broker.unknown.resolveTitle')}
        name="broker-resolution"
        value={choice}
        onChange={setChoice}
        disabled={props.busy}
        options={[
          {
            value: 'CONFIRMED_SENT',
            title: t('broker.sendState.CONFIRMED_SENT'),
            help: t('broker.unknown.confirmedHelp'),
          },
          { value: 'ABANDONED', title: t('broker.sendState.ABANDONED'), help: t('broker.unknown.abandonedHelp') },
        ]}
      />
      <DecisionProblem {...props} />
    </ConfirmDialog>
  )
}

export function StoppedMark(): ReactElement {
  return <span data-testid="broker-stopped"><Dot tone="warning">{t('broker.stopped')}</Dot></span>
}

/** A partitioned parent: the numbers are aggregated, and a partition is what can be looked at by itself. */
export function PartitionList(props: {
  connectionId: string
  partitions: string[]
  total: number
  mode: BrokerPanel
}): ReactElement {
  const { partitions, total } = props
  return (
    <section
      className="pg-card flex flex-col gap-2 p-4"
      aria-label={t('broker.partitions.title')}
      data-testid="broker-partitions"
    >
      <h3 className="text-sm font-semibold leading-6">{t('broker.partitions.title')}</h3>
      <p className="text-[13px] leading-[18px] text-muted-foreground">
        {props.mode === 'state' ? t('broker.partitions.state', { total }) : t('broker.partitions.messages', { total })}
      </p>
      <ul className="flex list-none flex-wrap gap-2 p-0">
        {partitions.map((partition) => (
          <li key={partition} className="min-w-0">
            <a
              className={`${TEXT_BUTTON} max-w-full no-underline`}
              href={topicHref(props.connectionId, partition, props.mode)}
            >
              <span className="truncate font-mono text-xs">{shortTopic(partition)}</span>
            </a>
          </li>
        ))}
      </ul>
      {total > partitions.length && (
        <p className="text-xs text-muted-foreground">
          {t('broker.partitions.capped', { shown: partitions.length, total })}
        </p>
      )}
    </section>
  )
}
