// A message that came in, as the start of a new one. What is masked stays masked and must be replaced
// before it can go, as with any real message; a body the page was not given starts nothing. As `templateFrom`:
// its ids and trace stay behind.
import type { BrokerLiveMessage } from './brokerTypes'
import { isGeneratedProperty } from './brokerLogic'
import type { DraftEvent } from './messageDraft'
import { templateBody } from './templateBody'

export function templateOfLive(message: BrokerLiveMessage): Extract<DraftEvent, { type: 'template_loaded' }> | null {
  const { body, key } = message
  const properties = message.properties.filter((row) => !isGeneratedProperty(row.key))
  if (body.kind === 'text' && typeof body.value === 'string') {
    return { type: 'template_loaded', mode: 'text', body: body.value, literal: true, properties, key: key ?? '' }
  }
  if (body.kind !== 'json') return null
  return { type: 'template_loaded', mode: 'json', ...templateBody(body), properties, key: key ?? '' }
}
