import type { ReactElement } from 'react'

import { t } from '../lib/i18n'
import { sendFlight, type SendFlight, type SendStatus } from './sendFlow'

const ENDING_WORDS = {
  arrived: 'broker.flight.arrived',
  unknown: 'broker.flight.unknown',
  no_answer: 'broker.flight.noAnswer',
  not_sent: 'broker.flight.notSent',
  refused: 'broker.flight.refused',
  already_sending: 'broker.flight.alreadySending',
} as const

export function flightWords({ place, ending }: SendFlight): string {
  if (ending !== 'none') return t(ENDING_WORDS[ending])
  return place === 'middle' ? t('broker.flight.sending') : ''
}

/** Where this send is, from what the server has said. */
export function BrokerFlight(props: { status: SendStatus }): ReactElement {
  const flight = sendFlight(props.status)
  return (
    <p
      role="status"
      data-testid="broker-flight-words"
      data-place={flight.place}
      data-ending={flight.ending}
      className="min-h-[18px] min-w-0 flex-1 text-xs leading-[18px] text-muted-foreground"
    >
      {flightWords(flight)}
    </p>
  )
}
