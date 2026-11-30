import { useMemo, type ReactElement, type ReactNode } from 'react'
import { SendHorizontal } from 'lucide-react'

import type {
  BrokerResolution, BrokerSendAnswer, BrokerSendInput, BrokerSendRowAnswer, BrokerViolation,
} from './brokerApi'
import { DANGER_BUTTON, Dot, Facts, InfoNote } from '../components/page'
import { t, tOr } from '../lib/i18n'
import { sendTone } from './brokerLogic'
import {
  BrokerReason, Disclosure, IdentityFacts, UnknownDecision, fullTime, reasonWords, receiptFacts, statusWords,
} from './BrokerParts'
import { brokerHref } from './brokerRoutes'
import { cn } from '../features/workbench/cn'
import { answerStatus, namedViolations, asksAboutTopic, stillRefused, type SendFlow } from './sendFlow'

const OUTCOME_WORDS = {
  ACKED: 'broker.send.acked',
  REPLAYED: 'broker.send.replayed',
  NOT_SENT: 'broker.send.notSent',
  REFUSED: 'broker.send.refused',
} as const

export interface SendResultProps {
  connectionId: string
  flow: SendFlow
  busy: boolean
  /** Sends the kept request again with what a person has now agreed to. */
  onGoOn(agreed: Pick<BrokerSendInput, 'allow_duplicate' | 'allow_new_topic' | 'owner_ack'>): void
  onResolve(ledgerId: string, resolution: BrokerResolution): void
  /** What the draft on screen would send now, where this place knows it (`null`: nothing that would send). */
  onScreen?: BrokerSendInput | null
  /** A finding of Penguin's check was clicked: its field takes the caret. Sends nothing. */
  onPick?(finding: BrokerViolation): void
}

/** What the server said about the last send, or that it said nothing. Nothing until there is something to say. */
export function BrokerSendResult(props: SendResultProps): ReactElement | null {
  const { flow } = props
  if (flow.failure === null && flow.answer === null) return null
  return (
    <section aria-label={t('broker.send.result')} data-testid="broker-send-result" className="flex min-w-0 flex-col gap-3 border-b border-border pb-3">
      {flow.failure !== null && <NoAnswer message={flow.failure} />}
      {flow.answer !== null && <Answer {...props} answer={flow.answer} />}
    </section>
  )
}

function NoAnswer(props: { message: string }): ReactElement {
  return (
    <div role="alert" className="flex flex-col gap-1 text-sm">
      <p className="font-medium text-warning">{t('broker.send.noAnswer')}</p>
      <p className="text-muted-foreground">{reasonWords(props.message)}</p>
    </div>
  )
}

function Answer(props: SendResultProps & { answer: BrokerSendAnswer }): ReactElement {
  const { answer, flow } = props
  const ledger = answer.ledger_id
  const canGoOn = flow.request !== null && !props.busy
  // The time this page heard it: a receipt has no clock of its own.
  const heardAt = useMemo(() => Date.now(), [answer])
  const status = answerStatus(answer)
  // Penguin's check stopped this press: only the owner, here, goes on, naming the check this very message got, and only
  // while the message on screen is still that one (the go-on resends the refused request, never a later edit).
  const ack = answer.check?.ackDigest
  const sameMessage = props.onScreen === undefined || stillRefused(flow, props.onScreen)
  const pastCheck = answer.code === 'SEND_CHECK_BLOCKED' ? t('broker.check.asIs') : answer.code === 'SEND_CHECK_WARNINGS' ? t('broker.check.goOn') : null
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Dot tone={sendTone(status === 'REPLAYED' ? 'ACKED' : status)}>
          {statusWords(status)}
        </Dot>
        <span className="text-[13px] tabular-nums text-muted-foreground" data-testid="broker-send-time">{fullTime(heardAt)}</span>
        {ledger !== null && (
          <a className="text-sm text-foreground underline" href={brokerHref('sends', ledger)}>
            {t('broker.send.openLedger')}
          </a>
        )}
      </div>
      {/* A press while this key's send is still going: its reason says so; "refused before anything went out" would not be true of the message. */}
      {status !== 'UNKNOWN' && status !== 'ALREADY_SENDING' && <p className="text-sm">{t(OUTCOME_WORDS[status])}</p>}
      {answer.outcome === 'UNKNOWN' && <UnknownPanel {...props} ledger={ledger} />}
      {answer.code === 'POSSIBLE_DUPLICATE' && flow.request !== null && (
        <GoOnWarning
          testId="broker-possible-duplicate"
          buttonTestId="broker-send-anyway"
          warning={t('broker.send.duplicateWarning')}
          action={t('broker.send.sendAnyway')}
          disabled={!canGoOn}
          onGoOn={() => props.onGoOn({ allow_duplicate: true })}
        />
      )}
      {asksAboutTopic(flow) && (
        <GoOnWarning
          testId="broker-topic-missing"
          buttonTestId="broker-send-new-topic"
          warning={flow.answer?.code === 'TOPIC_NOT_CHECKED' ? t('broker.refusal.TOPIC_NOT_CHECKED') : t('broker.send.topicWarning')}
          action={t('broker.send.sendNewTopic')}
          disabled={!canGoOn}
          onGoOn={() => props.onGoOn({ allow_new_topic: true })}
        />
      )}
      {answer.reason !== null && (
        <div className="text-muted-foreground">
          <BrokerReason reason={answer.reason} code={answer.code} adminDetail={answer.admin_detail} />
        </div>
      )}
      <Violations violations={answer.violations} onPick={props.onPick} />
      {pastCheck !== null && ack !== undefined && flow.request !== null && (
        <GoOnWarning
          testId="broker-check-go-on"
          buttonTestId="broker-send-check-go-on"
          warning={t('broker.check.asIsWarning')}
          action={pastCheck}
          disabled={!canGoOn || !sameMessage}
          onGoOn={() => props.onGoOn({ owner_ack: ack })}
        />
      )}
      <VersionRows {...props} rows={answer.rows} />
      <ReceiptMeaning answer={answer} />
      {(answer.receipt !== null || answer.identity || answer.topic !== null) && (
        <Disclosure title={t('broker.send.details')} testId="broker-receipt-details">
          {answer.receipt !== null && <Facts items={receiptFacts(answer.receipt)} />}
          <SentFacts answer={answer} />
          {answer.identity && <IdentityFacts identity={answer.identity} />}
        </Disclosure>
      )}
    </>
  )
}

function UnknownPanel(props: SendResultProps & { ledger: string | null }): ReactElement {
  return (
    <div data-testid="broker-unknown" className="flex flex-col gap-2 bg-warning/10 p-3 text-sm">
      <p className="font-medium text-warning">{t('broker.unknown.title')}</p>
      <p>{t('broker.unknown.notResent')}</p>
      {/* Sent to several versions, each decision sits on its own row below. */}
      {props.flow.answer?.rows.length === 0 && props.ledger !== null && (
        <RowDecision {...props} ledger={props.ledger} />
      )}
    </div>
  )
}

/** The decision on one row, or what was decided. */
function RowDecision(props: SendResultProps & { ledger: string }): ReactElement {
  const { flow, ledger } = props
  const decided = flow.decided[ledger]
  if (decided !== undefined) {
    return (
      <p data-testid="broker-decided" className="font-medium">
        {t('broker.unknown.decided', { decision: statusWords(decided.resolution ?? decided.state) })}
      </p>
    )
  }
  const problem = flow.decisionProblem?.ledgerId === ledger ? flow.decisionProblem.refusal : null
  return (
    // Keyed by the row: each row's decision is its own.
    <UnknownDecision
      key={ledger}
      busy={flow.busy !== null}
      problem={problem}
      onResolve={(resolution) => props.onResolve(ledger, resolution)}
    />
  )
}

/** The server stopped and asks: nothing goes until a person says so, and then only what was refused. */
function GoOnWarning(props: {
  testId: string
  buttonTestId: string
  warning: string
  action: string
  disabled: boolean
  onGoOn(): void
}): ReactElement {
  return (
    <div data-testid={props.testId} className="flex flex-col gap-2 bg-warning/10 p-3 text-sm">
      <p className="text-warning">{props.warning}</p>
      <div>
        <button
          type="button"
          data-testid={props.buttonTestId}
          className={DANGER_BUTTON}
          disabled={props.disabled}
          onClick={props.onGoOn}
        >
          <SendHorizontal />{props.action}
        </button>
      </div>
    </div>
  )
}

/** A receipt says the broker has it. It says nothing about a consumer. */
function ReceiptMeaning(props: { answer: BrokerSendAnswer }): ReactElement | null {
  if (props.answer.outcome !== 'ACKED') return null
  return <InfoNote>{t('broker.send.ackMeaning')}</InfoNote>
}

/** Where it really went, and its trace, which a person looks up in logs. */
function SentFacts(props: { answer: BrokerSendAnswer }): ReactElement | null {
  const { topic, traceparent } = props.answer
  const facts: Array<[string, string | null]> = [
    [t('broker.topics.topic'), topic],
    [t('broker.sends.traceparent'), traceparent],
  ]
  const known = facts.filter((fact): fact is [string, string] => fact[1] !== null)
  if (known.length === 0) return null
  const items = known.map(([label, value]): [string, ReactNode] => [
    label,
    <span key={label} className="min-w-0 break-all font-mono text-xs">{value}</span>,
  ])
  return <div data-testid="broker-sent-facts"><Facts items={items} /></div>
}

/**
 * An event sent to more than one version: each went by itself, each is decided by itself, and the top of
 * this panel is the worst of them.
 */
function VersionRows(props: SendResultProps & { rows: BrokerSendRowAnswer[] }): ReactElement | null {
  if (props.rows.length === 0) return null
  return (
    <ul
      aria-label={t('broker.send.versions')}
      data-testid="broker-send-rows"
      className="flex list-none flex-col gap-2 border-t border-border p-0 pt-2"
    >
      {props.rows.map((row) => (
        <li key={row.event_version} data-testid="broker-send-row" className="flex min-w-0 flex-col gap-1 text-sm">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-medium">{row.event_version}</span>
            <Dot tone={sendTone(row.outcome === 'REPLAYED' ? 'ACKED' : row.outcome)}>{statusWords(row.outcome)}</Dot>
            {row.ledger_id !== null && (
              <a className="text-foreground underline" href={brokerHref('sends', row.ledger_id)}>
                {t('broker.send.openLedger')}
              </a>
            )}
          </div>
          <span className="break-all font-mono text-xs text-muted-foreground">{row.topic}</span>
          {row.outcome === 'UNKNOWN' && row.ledger_id !== null && <RowDecision {...props} ledger={row.ledger_id} />}
          {row.reason !== null && (
            <div className="text-muted-foreground">
              <BrokerReason reason={row.reason} code={row.code} adminDetail={row.admin_detail} />
            </div>
          )}
        </li>
      ))}
    </ul>
  )
}

/** Where a finding is: a place in the body, or the message key or a property, by name. */
const placeWords = (where: BrokerViolation['where'], path: string): string =>
  where === 'key' ? t('broker.check.where.key') : where === 'property' ? t('broker.check.where.property', { name: path }) : path || '/'

/**
 * Which field broke which rule, and what was written there (never a masked value: Penguin's check leaves those out).
 * Blocks and warnings apart; each row is a button to its field. The server found these, and nothing was sent.
 */
export function Violations(props: { violations: BrokerViolation[]; onPick?(finding: BrokerViolation): void }): ReactElement | null {
  const named = namedViolations(props.violations)
  if (named.length === 0) return null
  const blocks = named.filter((one) => one.level !== 'warn')
  const warns = named.filter((one) => one.level === 'warn')
  return (
    <div role="alert" data-testid="broker-violations" className="flex flex-col gap-2 text-[13px] leading-[18px]">
      {blocks.length > 0 && <Findings tone="block" rows={blocks} onPick={props.onPick} />}
      {warns.length > 0 && <Findings tone="warn" rows={warns} onPick={props.onPick} />}
    </div>
  )
}

function Findings(props: { tone: 'block' | 'warn'; rows: BrokerViolation[]; onPick?(finding: BrokerViolation): void }): ReactElement {
  const block = props.tone === 'block'
  return (
    <div
      data-testid={block ? 'broker-violations-blocked' : 'broker-violations-warned'}
      className={cn('flex flex-col gap-1 p-2', block ? 'bg-destructive/10' : 'bg-warning/10')}
    >
      <p className={cn('px-2 font-medium', block ? 'text-destructive' : 'text-warning')}>
        {t(block ? 'broker.check.blocked' : 'broker.check.warned', { count: props.rows.length })}
      </p>
      <ul className="flex list-none flex-col gap-0.5 p-0">
        {/* Two findings can name the same rule at the same place (a pointer cut at 200 characters, a body that is not JSON). */}
        {props.rows.map((one, index) => (
          <li key={`${index}:${one.event_version}:${one.where}:${one.path}:${one.keyword}`}>
            <button
              type="button"
              data-testid="broker-violation-row"
              data-level={props.tone}
              disabled={props.onPick === undefined}
              onClick={() => props.onPick?.(one)}
              className="grid w-full grid-cols-[minmax(0,auto)_minmax(0,1fr)_auto] items-baseline gap-x-2 px-2 py-1 text-left hover:bg-background/70 focus-visible:outline-2 focus-visible:outline-ring disabled:cursor-default max-md:grid-cols-[minmax(0,1fr)_auto]"
            >
              <span className={cn('break-all font-mono text-xs font-semibold underline decoration-wavy underline-offset-4', block ? 'decoration-destructive' : 'decoration-warning')}>
                {one.event_version !== undefined && `${one.event_version} `}{placeWords(one.where, one.path)}
              </span>
              <span className="min-w-0 text-muted-foreground max-md:col-span-full max-md:row-start-2">
                {tOr(`broker.check.rule.${one.keyword}`, one.keyword)}
                {one.found !== undefined && (
                  <> · {t('broker.check.wrote')} <b className="break-all font-mono font-semibold text-foreground">{one.found}</b></>
                )}
              </span>
              {props.onPick !== undefined && (
                <span className="whitespace-nowrap text-xs text-primary max-md:col-start-2 max-md:row-start-1">{t('broker.check.fix')}</span>
              )}
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
