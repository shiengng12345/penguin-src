import type { ReactElement, ReactNode } from 'react'

import { FilterSelect } from '../components/page'
import { t, tOr, type MessageKey } from '../lib/i18n'
import type { ObserveView } from './BrokerReadPanels'

const VIEWS: ReadonlyArray<{ view: ObserveView; words: MessageKey }> = [
  { view: 'live', words: 'broker.observe.live' },
  { view: 'browse', words: 'broker.observe.browse' },
  { view: 'state', words: 'broker.observe.state' },
]

/** The right of the workbench: what was seen of a topic. A receipt is one thing, a message seen is another. */
export function BrokerObserve(props: {
  view: ObserveView
  onView(view: ObserveView): void
  outcome: ReactNode
  elsewhere: ReactNode
  /** The three views, on the topic the address names. */
  reads: ReactNode
}): ReactElement {
  const { view } = props
  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-card" aria-label={t('broker.observe.title')} data-testid="broker-observe">
      <div className="flex h-10 shrink-0 items-center gap-3 border-b border-border px-3 max-md:h-12">
        <span className="text-xs font-semibold text-foreground">{t('broker.observe.title')}</span>
        <FilterSelect
          label={t('broker.observe.title')}
          value={view}
          namedWithChoice
          className="w-32"
          onChange={(chosen) => props.onView(chosen as ObserveView)}
          options={VIEWS.map((one) => ({ value: one.view, label: tOr(one.words, '') }))}
        />
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3" data-testid="broker-observe-body">
        {/* Investigation is not part of Penguin. Its block (a status line, a note and, with no outcome, a picture:
            18, 18 and 96 px) keeps its place here, empty, so what follows sits where the layout puts it. */}
        <div aria-hidden="true" className="h-[18px] shrink-0" data-testid="broker-observe-reserved" />
        <div aria-hidden="true" className="h-[18px] shrink-0" />
        {props.outcome === null && <div aria-hidden="true" className="h-24 shrink-0" />}
        {props.outcome}
        {props.elsewhere}
        {props.reads}
      </div>
    </section>
  )
}
