import type { ReactElement } from 'react'

import { t, tOr } from '../lib/i18n'
import { adminDetailOf } from './brokerLogic'
import { BrokerReason, reasonWords } from './BrokerParts'
import type { LiveEnding } from './liveSession'

/** Why a session is over, in words. Every ending has them: a page never sits waiting on a stream that has gone. */
export function BrokerLiveEnd(props: { ending: LiveEnding }): ReactElement {
  const { ending } = props
  switch (ending.kind) {
    case 'stopped': return <p className="text-sm text-muted-foreground">{t('broker.live.stopped')}</p>
    case 'lost': return <p role="alert" className="text-sm text-warning">{t('broker.live.lost')}</p>
    case 'malformed': return <p role="alert" className="text-sm text-destructive">{t('broker.live.malformed')}</p>
    case 'refused': {
      const code = ending.details?.code
      const words = ending.status === 429
        ? t('broker.live.tooMany')
        : reasonWords(ending.message, typeof code === 'string' ? code : null)
      return (
        <div role="alert" className="text-destructive">
          <BrokerReason reason={words} adminDetail={adminDetailOf(ending.details)} />
        </div>
      )
    }
    case 'closing': {
      const { admin_detail: detail, class: kind, message, reason } = ending.closing
      const why = tOr(`broker.live.end.${reason}`, message === null ? reason : reasonWords(message))
      const more = kind === null ? null : tOr(`broker.live.endClass.${kind}`, kind)
      return (
        <div role="alert" className="flex flex-col gap-1 text-sm text-warning">
          <p>{why}</p>
          {more !== null && <p>{more}</p>}
          {detail !== null && (
            <div className="text-muted-foreground">
              <BrokerReason reason={more ?? why} adminDetail={detail} />
            </div>
          )}
        </div>
      )
    }
  }
}
