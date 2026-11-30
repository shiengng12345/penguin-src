// 「讯息去向」 on a send's page (linkage item 3, mockup M3): 发出前检查 → Broker 收下 (ACK + messageId) → 每个订阅 →
// 失败区 (DLQ), from broker_send_journey, the same Rust the MCP tool calls. Each step says 已查证 (with where the
// evidence came from and when, in MYT), 未确认 (with why) or 不适用, and nothing more. Every button only reads:
// a sent message has 核对 / 查失败区 / 打开失败区, an UNKNOWN has 核对 alone, a send that never left has none.
import { useState, type ReactElement, type ReactNode } from 'react'
import { Check, CircleHelp, Minus, ScanSearch, SearchCheck, SquareArrowOutUpRight } from 'lucide-react'

import { SectionCard, go, useEntity } from '../components/page'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { t, tOr } from '../lib/i18n'
import { brokerApi, type BrokerSendRow, type JourneyStep, type SendJourney } from './brokerApi'
import type { JourneyState } from './brokerTypes'
import { BrokerReason } from './BrokerParts'
import { topicHref } from './brokerRoutes'

const LOOK: Record<JourneyState, string> = {
  verified: 'bg-success/10 text-success',
  unconfirmed: 'bg-warning/10 text-warning',
  notApplicable: 'bg-muted text-muted-foreground',
}
const ICON: Record<JourneyState, ReactElement> = {
  verified: <Check aria-hidden="true" />,
  unconfirmed: <CircleHelp aria-hidden="true" />,
  notApplicable: <Minus aria-hidden="true" />,
}

const Chip = (props: { state: JourneyState }): ReactElement => (
  <span className={cn('shrink-0 rounded-round px-2 text-xs font-medium leading-5', LOOK[props.state])}>{t(`broker.journey.state.${props.state}`)}</span>
)

/** The partition as the receipt kept it: a number, none (not partitioned), or not kept by an older send (never 0). */
function partitionWords(facts: Record<string, unknown>): string {
  if (typeof facts.partition === 'number') return t('broker.journey.partitionIs', { n: facts.partition })
  return facts.partitionRecorded === true ? t('broker.journey.partitionNone') : t('broker.journey.partitionUnrecorded')
}

/** What a step found, in words, with its numbers. */
function stepWords(step: JourneyStep): string {
  const facts = step.facts ?? {}
  const values: Record<string, string | number> = {}
  for (const [name, value] of Object.entries(facts)) if (typeof value === 'number' || typeof value === 'string') values[name] = value
  if (step.step === 'brokerAck' && 'messageId' in facts) values.partition = partitionWords(facts)
  const words = tOr(`broker.journey.reason.${step.reason}`, step.reason, values)
  return facts.conflict === true ? `${words} ${t('broker.journey.conflict')}` : words
}

function partWords(part: NonNullable<JourneyStep['parts']>[number]): string {
  if (part.reason === 'waiting' && part.aheadEstimate !== undefined) return t('broker.journey.part.waitingAhead', { ahead: part.aheadEstimate })
  return tOr(`broker.journey.part.${part.reason}`, t('broker.journey.part.unknown'))
}

function Step(props: { step: JourneyStep; last: boolean }): ReactElement {
  const { step } = props
  return (
    <li data-testid="broker-journey-step" data-step={step.step} data-state={step.state} className="relative grid grid-cols-[28px_minmax(0,1fr)] gap-x-3 pb-3 last:pb-0">
      {/* The line down to the next step. */}
      {!props.last && <span aria-hidden="true" className="absolute bottom-0 left-[13px] top-7 w-px bg-border" />}
      <span className={cn('z-[1] grid h-7 w-7 place-items-center rounded-round [&>svg]:h-3.5 [&>svg]:w-3.5', LOOK[step.state])}>{ICON[step.state]}</span>
      <div className="flex min-w-0 flex-col gap-0.5 pt-0.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <span className="text-sm font-semibold">{t(`broker.journey.step.${step.step}`)}</span>
          <Chip state={step.state} />
          {step.atText !== undefined && <span className="ml-auto whitespace-nowrap text-xs tabular-nums text-muted-foreground">{step.atText}</span>}
        </div>
        <p className={cn('break-words text-[13px] leading-5', step.state === 'verified' ? 'text-foreground' : 'text-muted-foreground')}>{stepWords(step)}</p>
        {step.parts !== undefined && step.parts.length > 0 && (
          <ul className="my-0.5 flex list-none flex-col gap-1 border-l-2 border-border p-0 pl-3" data-testid="broker-journey-parts">
            {step.parts.map((part) => (
              <li key={part.name} data-state={part.state} className="flex flex-wrap items-baseline gap-x-2 text-[13px] leading-5">
                <span className="break-all font-mono text-xs font-semibold">{part.name}</span>
                <Chip state={part.state} />
                <span className="min-w-0 break-words text-muted-foreground">{partWords(part)}</span>
              </li>
            ))}
          </ul>
        )}
        {/* Where the evidence came from, when something was read: a step with nothing to go on says why instead. */}
        {(step.state === 'verified' || step.at !== undefined) && (
          <p className="text-xs text-muted-foreground">{t('broker.journey.evidence', { source: tOr(`broker.journey.source.${step.source}`, step.source) })}</p>
        )}
      </div>
    </li>
  )
}

type Ask = { verify?: boolean; find_in_dead_letter?: boolean }

export function BrokerJourney(props: { row: BrokerSendRow }): ReactElement {
  const { row } = props
  // Each press reads again with what it asks; the first read asks nothing but the steps.
  const [press, setPress] = useState<{ n: number; ask: Ask }>({ n: 0, ask: {} })
  const [entity] = useEntity<SendJourney>(async (signal) => {
    const result = await brokerApi.sendJourney({ signal }, row, press.ask)
    return result.ok ? { state: 'found', row: result.data } : { state: 'error', message: result.message }
  }, `${row.id}:${press.n}`)
  // What is on screen stays while a press reads again.
  const [shown, setShown] = useState<SendJourney | null>(null)
  if (entity.state === 'found' && entity.row !== shown) setShown(entity.row)
  const journey = entity.state === 'found' ? entity.row : shown
  const busy = entity.state === 'loading'
  const run = (ask: Ask): void => setPress((now) => ({ n: now.n + 1, ask }))
  const deadLetter = journey?.deadLetterTopics[0]
  const buttons: Record<SendJourney['actions'][number], ReactNode> = {
    verify: <Button key="verify" variant="outline" size="sm" disabled={busy} onClick={() => run({ verify: true })}><SearchCheck className="mr-1 h-3.5 w-3.5" />{t('broker.journey.verify')}</Button>,
    findInDeadLetter: <Button key="find" variant="outline" size="sm" disabled={busy} onClick={() => run({ find_in_dead_letter: true })}><ScanSearch className="mr-1 h-3.5 w-3.5" />{t('broker.journey.findDeadLetter')}</Button>,
    // The dead-letter topic's own page: an idle one asks the owner there before anything is opened.
    openDeadLetter: <Button key="open" variant="outline" size="sm" disabled={deadLetter === undefined || row.connection_id === null} onClick={() => { if (deadLetter && row.connection_id) go(topicHref(row.connection_id, deadLetter)) }}><SquareArrowOutUpRight className="mr-1 h-3.5 w-3.5" />{t('broker.journey.openDeadLetter')}</Button>,
  }
  return (
    <SectionCard title={t('broker.journey.title')} description={t('broker.journey.about')}>
      {journey === null && entity.state === 'loading' && <p role="status" className="text-[13px] text-muted-foreground">{t('common.loading')}</p>}
      {entity.state === 'error' && <div className="text-[13px] text-muted-foreground"><BrokerReason reason={entity.message} /></div>}
      {journey !== null && (
        <>
          <ol className="flex list-none flex-col p-0" data-testid="broker-journey" aria-busy={busy}>
            {journey.steps.map((step, index) => <Step key={step.step} step={step} last={index === journey.steps.length - 1} />)}
          </ol>
          {journey.actions.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3" data-testid="broker-journey-actions">
              {journey.actions.map((action) => buttons[action])}
              <span className="text-xs text-muted-foreground">{t(journey.actions.length === 1 ? 'broker.journey.readOnlyOne' : 'broker.journey.readOnly')}</span>
            </div>
          )}
        </>
      )}
    </SectionCard>
  )
}
