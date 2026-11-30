import { describe, expect, it } from 'vitest'

import type { BrokerLiveMessage } from './brokerTypes'
import { templateOfLive } from './liveTemplate'

const message = (body: BrokerLiveMessage['body'], key: string | null = 'k'): BrokerLiveMessage => ({
  topic: 't', ledger_id: 1, entry_id: 2, batch_index: null, publish_time_ms: 3, producer_name: 'p', key,
  properties: [{ key: 'a', value: '***' }], size: 9, body, limit: null,
})

describe('a message as the start of a new one', () => {
  it('JSON keeps its masked values, its key and its properties', () => {
    expect(templateOfLive(message({ kind: 'json', value: { a: '***' } }))).toEqual({
      type: 'template_loaded', mode: 'json', body: '{\n  "a": "***"\n}', literal: false, properties: [{ key: 'a', value: '***' }], key: 'k',
    })
  })

  it('the literal text wins when the server gives it, so no number changes', () => {
    const made = templateOfLive(message({ kind: 'json', value: { n: 1 }, text: '{"n":9007199254740993}' }))
    expect(made).toMatchObject({ body: '{"n":9007199254740993}', literal: true })
  })

  it('text goes as text', () => {
    expect(templateOfLive(message({ kind: 'text', value: 'hello' }))).toMatchObject({ mode: 'text', body: 'hello' })
  })

  it('its ids and trace stay behind, and no key clears the one being written', () => {
    const made = templateOfLive({
      ...message({ kind: 'json', value: { a: 1 } }, null),
      properties: [
        { key: 'x-penguin-id', value: 'old' }, { key: 'X-Penguin-Id', value: 'old' },
        { key: 'traceparent', value: 'old' }, { key: 'tenant', value: 'shop' },
      ],
    })
    expect(made?.properties).toEqual([{ key: 'tenant', value: 'shop' }])
    expect(made?.key).toBe('')
  })

  it('a body the page was not given starts nothing', () => {
    for (const kind of ['opaque', 'withheld', 'too_large'] as const) expect(templateOfLive(message({ kind }))).toBeNull()
  })
})
