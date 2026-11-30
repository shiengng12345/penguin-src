import type { Dispatch, ReactElement } from 'react'

import { FILTER_TRIGGER, go } from '../components/page'
import { t } from '../lib/i18n'
import { Dropdown } from '../features/workbench/Dropdown'
import { pulsarMoreHref, topicHref, type PulsarSection } from './brokerRoutes'
import { BrokerSearchPage } from './BrokerSearchActions'
import { BrokerSends } from './BrokerSends'
import type { SendFlows, SendFlowsEvent } from './sendFlows'

/** Everything beyond writing a message to a topic, in one place inside the Pulsar. */
export function BrokerMoreMenu(props: { connectionId: string; topic?: string }): ReactElement {
  const { connectionId, topic } = props
  const hrefs = new Map<string, string>()
  const options: Array<{ value: string; label: string }> = []
  const add = (value: string, label: string, href: string): void => {
    hrefs.set(value, href)
    options.push({ value, label })
  }
  if (topic !== undefined && topic !== '') add('history', t('broker.more.history'), topicHref(connectionId, topic, 'messages'))
  add('sends', t('broker.more.sends'), pulsarMoreHref(connectionId, 'sends'))
  add('search', t('broker.more.search'), pulsarMoreHref(connectionId, 'search'))
  add('settings', t('broker.more.settings'), pulsarMoreHref(connectionId, 'settings'))
  const label = t('broker.more.title')
  return (
    <div data-testid="broker-more">
      <Dropdown
        label={label}
        listLabel={t('kit.optionsOf', { label })}
        options={options}
        value=""
        onChange={(value) => { const href = hrefs.get(value); if (href !== undefined) go(href) }}
        className="h-[34px]"
        triggerClassName={FILTER_TRIGGER}
        menuWidth={220}
      >
        <span>{label}</span>
      </Dropdown>
    </div>
  )
}

export function BrokerMoreSection(props: {
  section: PulsarSection
  connectionId: string
  flows: SendFlows
  dispatchFlows: Dispatch<SendFlowsEvent>
}): ReactElement | null {
  const { connectionId, dispatchFlows, flows, section } = props
  switch (section) {
    case 'sends': return <BrokerSends connectionId={connectionId} flows={flows} dispatchFlows={dispatchFlows} />
    case 'search': return <BrokerSearchPage connectionId={connectionId} />
    case 'settings': return null
  }
}
