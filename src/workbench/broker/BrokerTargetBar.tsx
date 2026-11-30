import type { ReactElement } from 'react'

import { t } from '../lib/i18n'
import { AddressBarRow } from '../features/workbench/WorkbenchFrame'
import { StoppedMark } from './BrokerParts'

/** Where a message goes in this Pulsar, and the place Send is put. Only Pulsar is spoken here, so the label chooses nothing. */
export function BrokerAddressBar(props: {
  topicText: string
  onTopicText(text: string): void
  /** Enter in the box: the address follows what was typed. */
  onTopicEntered(): void
  sendPlace(element: HTMLElement | null): void
}): ReactElement {
  return (
    <AddressBarRow testId="broker-target">
      <span className="flex h-[34px] w-[72px] shrink-0 items-center justify-center rounded-control border border-input text-xs font-medium text-foreground" data-testid="broker-address-label">
        {t('broker.address.label')}
      </span>
      <input
        data-testid="broker-topic-box"
        aria-label={t('broker.target.typeTopic')}
        className="h-[34px] min-w-0 flex-1 max-md:basis-[calc(100%-80px)] rounded-control border border-input bg-transparent px-2.5 font-mono text-[13px] outline-none transition-colors focus-visible:border-ring"
        value={props.topicText}
        title={props.topicText}
        onChange={(event) => props.onTopicText(event.target.value)}
        // Enter only. Leaving the box moves nothing: the next thing pressed is often Send, and a page
        // that rearranges itself between the press and the release takes the click away.
        onKeyDown={(event) => { if (event.key === 'Enter') props.onTopicEntered() }}
        autoComplete="off"
        spellCheck={false}
      />
      <div ref={props.sendPlace} className="flex shrink-0 max-lg:ml-auto" data-testid="broker-send-place" />
    </AddressBarRow>
  )
}

/** What is known about this target, said once: whether its Pulsar takes sends now. */
export function TargetFactsLine(props: { stopped: boolean }): ReactElement | null {
  if (!props.stopped) return null
  return (
    <div
      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] leading-[18px] text-muted-foreground"
      data-testid="broker-target-facts"
    >
      <StoppedMark />
    </div>
  )
}
