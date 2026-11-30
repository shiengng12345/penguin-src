// Every send the page has made, by the target it went to. A send outlives the page it was
// pressed on: the person may retarget before the answer comes, and an answer, above all an
// UNKNOWN, must never disappear from view, because a person who did not see it may resend.
import {
  isUndecided, sendFlowReducer, sendRows, sendStatus, startSendFlow, type SendEvent, type SendFlow,
} from './sendFlow'

export interface SendFlows {
  byAddress: Readonly<Record<string, SendFlow>>
  /** The key the next target to send for the first time will take. No two targets ever start under one key. */
  fresh: string
  /** Counts what has settled, so the ledger is read again when it has something new to say. */
  settled: number
}

export type SendFlowsEvent =
  /** `spare` replaces the fresh key when this event is a target's first and takes it. */
  | { type: 'flow'; at: string; spare: string; event: SendEvent }
  /** About one ledger row, from a page that does not know the target: it reaches the send that row is part of. */
  | { type: 'ledger'; ledgerId: string; event: SendEvent }
  /** The person has read a result from another target and is done with it. */
  | { type: 'dismissed'; at: string }

export const startSendFlows = (fresh: string): SendFlows => ({ byAddress: {}, fresh, settled: 0 })

const SETTLING = new Set<SendEvent['type']>(['answered', 'no_answer', 'decided', 'decision_failed'])
const counted = (settled: number, event: SendEvent): number => settled + (SETTLING.has(event.type) ? 1 : 0)
const stepped = (flow: SendFlow, event: SendEvent): SendFlow =>
  ({ ...sendFlowReducer(flow, event), settled: counted(flow.settled, event) })

/** The flow at this address: the one its sends made, or a new one under the fresh key. */
export const flowAt = (flows: SendFlows, at: string): SendFlow => flows.byAddress[at] ?? startSendFlow(flows.fresh)

const holdsLedger = (flow: SendFlow, ledgerId: string): boolean =>
  sendRows(flow).some((row) => row.ledger_id === ledgerId)

/** The send this ledger row is part of, if this page made it. */
export const flowOfLedger = (flows: SendFlows, ledgerId: string): SendFlow | undefined =>
  Object.values(flows.byAddress).find((flow) => holdsLedger(flow, ledgerId))

const without = (flows: SendFlows['byAddress'], gone: string): SendFlows['byAddress'] =>
  Object.fromEntries(Object.entries(flows).filter(([at]) => at !== gone))

export function sendFlowsReducer(flows: SendFlows, event: SendFlowsEvent): SendFlows {
  switch (event.type) {
    case 'flow': return {
      byAddress: { ...flows.byAddress, [event.at]: stepped(flowAt(flows, event.at), event.event) },
      fresh: event.at in flows.byAddress ? flows.fresh : event.spare,
      settled: counted(flows.settled, event.event),
    }
    case 'ledger': return {
      ...flows,
      byAddress: Object.fromEntries(Object.entries(flows.byAddress).map(([at, flow]) =>
        [at, holdsLedger(flow, event.ledgerId) ? stepped(flow, event.event) : flow])),
      settled: counted(flows.settled, event.event),
    }
    case 'dismissed': return { ...flows, byAddress: without(flows.byAddress, event.at) }
  }
}

/** Sends made to other targets with something to show: on their way, or answered, or unanswered. */
export const flowsElsewhere = (flows: SendFlows, here: string): Array<[string, SendFlow]> =>
  Object.entries(flows.byAddress).filter(([at, flow]) => at !== here && sendStatus(flow) !== 'idle')

/** An UNKNOWN this page was answered, with a row no read has returned yet: only this page knows of it. */
export const awaitsLedger = (flow: SendFlow, seen: readonly string[]): boolean =>
  isUndecided(flow) && sendRows(flow).some(({ ledger_id: id, outcome }) =>
    outcome === 'UNKNOWN' && id !== null && !(id in flow.decided) && !seen.includes(id))

/** The ledger cannot speak for these yet, so this page must. */
export const flowsAwaitingLedger = (flows: SendFlows, seen: readonly string[]): Array<[string, SendFlow]> =>
  Object.entries(flows.byAddress).filter(([, flow]) => awaitsLedger(flow, seen))

/** What only this page knows: on its way, with no usable answer, or an UNKNOWN the ledger has not confirmed. */
export const flowsUnsettled = (flows: SendFlows, seen: readonly string[]): Array<[string, SendFlow]> =>
  Object.entries(flows.byAddress).filter(([, flow]) =>
    flow.busy === 'sending' || flow.failure !== null || awaitsLedger(flow, seen))
