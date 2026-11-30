import { memo, useState, type ReactElement } from 'react'
import { ChevronRight, FilePenLine } from 'lucide-react'

import { TEXT_BUTTON } from '../components/page'
import { formatNumber, t, tOr, useLanguage } from '../lib/i18n'
import type { BrokerLiveMessage } from './brokerTypes'
import { MaskedText, fullTime } from './BrokerParts'
import type { LiveRow } from './useLiveSession'

/** A row off screen is not laid out or painted: a long list costs only what is in view. */
const OFF_SCREEN_SKIPPED = '[contain-intrinsic-size:auto_40px] [content-visibility:auto]'

function BodyView(props: { body: BrokerLiveMessage['body']; size: number }): ReactElement {
  const { body, size } = props
  if (body.kind === 'json' || body.kind === 'text') {
    const text = body.kind === 'text' ? String(body.value) : body.text ?? JSON.stringify(body.value, null, 2)
    return (
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
        <MaskedText text={text} />
      </pre>
    )
  }
  return (
    <p className="text-xs text-muted-foreground" data-testid="broker-live-no-body">
      {tOr(`broker.live.body.${body.kind}`, body.kind)} {t('broker.live.size', { size: formatNumber(size) })}
    </p>
  )
}

/** One message. Open, it shows what the server let through, masked; it never animates and never moves by itself. */
export const BrokerLiveRow = memo(function BrokerLiveRow(props: {
  row: LiveRow
  /** Puts this message in the composer; absent when this person cannot send. */
  onBuild?: (message: BrokerLiveMessage) => void
  canStartFrom: (message: BrokerLiveMessage) => boolean
}): ReactElement {
  // Memoised: a language switch reaches its words only through this.
  useLanguage()
  const { canStartFrom, onBuild, row: { message } } = props
  const [open, setOpen] = useState(false)
  const { key, properties, publish_time_ms: at, producer_name: producer, size, topic } = message
  return (
    <li data-testid="broker-live-row" className={`border-b border-border ${OFF_SCREEN_SKIPPED}`}>
      <button
        type="button"
        aria-expanded={open}
        className="flex min-h-10 w-full items-center gap-2 px-3 text-left font-mono text-xs hover:bg-accent/60"
        onClick={() => setOpen((was) => !was)}
      >
        <ChevronRight className={`h-3.5 w-3.5 shrink-0 ${open ? 'rotate-90' : ''}`} aria-hidden="true" />
        <span className="shrink-0 tabular-nums text-muted-foreground max-sm:hidden @max-[320px]:hidden">{fullTime(at)}</span>
        <span className="min-w-0 flex-1 truncate">{key ?? `${message.ledger_id}:${message.entry_id}`}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">{formatNumber(size)}</span>
      </button>
      {open && (
        <div className="flex flex-col gap-2 px-3 pb-3" data-testid="broker-live-detail">
          <p className="break-all font-mono text-xs text-muted-foreground">
            {[fullTime(at), producer, topic].filter(Boolean).join(' · ')}
          </p>
          {message.limit !== null && <p className="text-xs text-warning">{t('broker.live.limited')}</p>}
          {properties.length > 0 && (
            <ul className="flex list-none flex-col gap-0.5 p-0 font-mono text-xs">
              {properties.map((property) => (
                <li key={property.key} className="break-all">
                  {property.key}: <MaskedText text={JSON.stringify(property.value)} />
                </li>
              ))}
            </ul>
          )}
          <BodyView body={message.body} size={size} />
          {onBuild !== undefined && canStartFrom(message) && (
            <div>
              <button
                type="button"
                data-testid="broker-live-build"
                className={TEXT_BUTTON}
                onClick={() => onBuild(message)}
              >
                <FilePenLine />{t('broker.live.build')}
              </button>
            </div>
          )}
        </div>
      )}
    </li>
  )
})
