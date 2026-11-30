import { neverThrows, notify, type ActionResult } from '../components/page'
import {
  brokerApi, type BrokerResolution, type BrokerSendAnswer, type BrokerSendInput, type BrokerSendRow,
} from './brokerApi'
import { t } from '../lib/i18n'
import { newIdempotencyKey } from '../lib/idempotencyKey'
import { sendStatus, type SendEvent, type SendFlow } from './sendFlow'

export interface SendRoutes {
  send(input: BrokerSendInput): Promise<ActionResult<BrokerSendAnswer>>
  resolve(ledgerId: string, resolution: BrokerResolution): Promise<ActionResult<BrokerSendRow>>
  newKey(): string
}

type Dispatch = (event: SendEvent) => void

/** Too many checks at once: a refusal with nothing sent, unlike a failure that says nothing of what happened. */
const isValidationBusy = (failure: { details?: Record<string, unknown> }): boolean =>
  failure.details?.code === 'VALIDATION_BUSY'

/** One press. Every ending is an event of the flow, so there is nothing to return. */
export async function runSend(routes: SendRoutes, dispatch: (event: SendEvent) => void, input: BrokerSendInput): Promise<void> {
  dispatch({ type: 'send_started', key: input.idempotency_key })
  const sent = await routes.send(input)
  if (!sent.ok) {
    const { message } = sent
    return dispatch({ type: isValidationBusy(sent) ? 'validation_busy' : 'no_answer', message })
  }
  dispatch({ type: 'answered', answer: sent.data, request: input, nextKey: routes.newKey() })
}

/** A person's decision, written down. True when it went through. */
export async function runResolve(
  routes: SendRoutes,
  dispatch: Dispatch,
  ledgerId: string,
  resolution: BrokerResolution,
): Promise<boolean> {
  dispatch({ type: 'resolve_started', ledgerId })
  const result = await routes.resolve(ledgerId, resolution)
  if (!result.ok) {
    dispatch({ type: 'decision_failed', ledgerId, refusal: { reason: result.message, code: null } })
    return false
  }
  dispatch({ type: 'decided', row: result.data, nextKey: routes.newKey() })
  return true
}

/**
 * What a page may do to one target's send. The flow is the lock: while it is busy a second
 * press, a close or a repeat does nothing, from any page that shows this target.
 */
export function useSendFlow(flow: SendFlow, onFlow: Dispatch) {
  // A route that throws ends as a failure: every run ends in an event, so the lock is always let go.
  const routes: SendRoutes = {
    send: neverThrows((input) => brokerApi.send({}, input)),
    resolve: neverThrows((ledgerId, resolution) => brokerApi.resolveSend({}, ledgerId, resolution)),
    newKey: newIdempotencyKey,
  }
  const free = flow.busy === null
  return {
    status: sendStatus(flow),
    busy: !free,
    press: (input: BrokerSendInput): void => {
      if (free) void runSend(routes, onFlow, input)
    },
    resolve: (ledgerId: string, resolution: BrokerResolution): void => {
      if (!free) return
      void runResolve(routes, onFlow, ledgerId, resolution).then((done) => {
        if (done) notify('success', t('broker.unknown.resolved'))
      })
    },
  }
}
