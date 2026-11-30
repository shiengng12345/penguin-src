import { describe, expect, it } from 'vitest'

import type { BrokerViewAnswer } from './brokerApi'
import { EMPTY_BODY } from '../features/workbench/emptyBody'
import {
  MESSAGE_MODES, NEW_DRAFT, bodyOf, buildSendInput, draftVariables, hasOptions, messageDraftReducer, modeOf, newTraceparent,
  templateFrom, type DraftEvent, type MessageDraft, type SendTarget,
} from './messageDraft'

const TARGET: SendTarget = { connectionId: 'c', topic: 'persistent://x/y/z' }
const play = (...events: DraftEvent[]): MessageDraft => events.reduce(messageDraftReducer, NEW_DRAFT)
const problemOf = (draft: MessageDraft, target = TARGET): unknown => {
  const built = buildSendInput(draft, target, 'k')
  return 'problem' in built ? built.problem : null
}
const plainTarget: SendTarget = { connectionId: 'c', topic: 't' }
const withBody = (body: string, ...more: DraftEvent[]): MessageDraft =>
  [{ type: 'body_edited', body, mode: 'json' } as DraftEvent, ...more].reduce(messageDraftReducer, NEW_DRAFT)

const inputOf = (draft: MessageDraft, target = TARGET) => {
  const built = buildSendInput(draft, target, 'k')
  if ('problem' in built) throw new Error(built.problem)
  return built.input
}

describe('choosing a target', () => {
  it('a topic can be written as JSON or text', () => {
    expect(MESSAGE_MODES).toEqual(['json', 'text'])
  })

  it('an untouched draft is an empty JSON body, and an empty text', () => {
    expect(modeOf(NEW_DRAFT)).toBe('json')
    expect(bodyOf(NEW_DRAFT)).toBe(EMPTY_BODY)
    expect(bodyOf(play({ type: 'mode_chosen', mode: 'text' }))).toBe('')
  })

  it('what a person wrote survives a new target; picking a topic on purpose starts again', () => {
    const written = play({ type: 'body_edited', body: '{"mine":1}', mode: 'json' })
    expect(bodyOf(written)).toBe('{"mine":1}')
    expect(bodyOf(messageDraftReducer(written, { type: 'restarted' }))).toBe(EMPTY_BODY)
  })

  it('text written as text stays text', () => {
    const written = play({ type: 'body_edited', body: 'a note', mode: 'text' })
    expect(modeOf(written)).toBe('text')
    expect(bodyOf(written)).toBe('a note')
  })
})

describe('what stops a message before it is sent', () => {
  it('no topic', () => {
    expect(problemOf(NEW_DRAFT, { ...TARGET, topic: '' })).toBe('broker.send.needTopic')
  })

  it('JSON that does not parse, but text may be anything', () => {
    expect(problemOf(play({ type: 'body_edited', body: '{nope', mode: 'json' }))).toBe('broker.send.badJson')
    expect(problemOf(play({ type: 'body_edited', body: '{nope', mode: 'text' }))).toBeNull()
  })

  it('a property without a name', () => {
    expect(problemOf(play({ type: 'property_added' }))).toBe('broker.send.badProperty')
  })

  it('a template\'s masked values, in the body or a property, until they are replaced', () => {
    const template = play({ type: 'template_loaded', literal: true, body: '{"password":"***"}', properties: [], readFrom: null })
    expect(problemOf(template)).toBe('broker.send.maskedLeft')
    const replaced = messageDraftReducer(template, { type: 'body_edited', body: '{"password":"x"}', mode: 'json' })
    expect(problemOf(replaced)).toBeNull()
    const property = play({ type: 'template_loaded', literal: true, body: '{}', properties: [{ key: 'api_password', value: '***' }], readFrom: null })
    expect(problemOf(property)).toBe('broker.send.maskedLeft')
  })

  it('stars someone typed on purpose are not a template\'s mask', () => {
    expect(problemOf(play({ type: 'body_edited', body: '{"note":"***"}', mode: 'json' }))).toBeNull()
  })

  it('a key still masked stops the send like any masked value', () => {
    const draft = play({ type: 'template_loaded', literal: true, body: '{}', key: '***', properties: [], readFrom: null })
    expect(buildSendInput(draft, plainTarget, 'k')).toEqual({ problem: 'broker.send.maskedLeft' })
  })
})

describe('the request a draft makes', () => {
  it('keeps the body byte for byte, and only names what was filled', () => {
    expect(inputOf(play({ type: 'body_edited', body: '{ "a" :1 }', mode: 'json' }))).toEqual({
      connection_id: 'c',
      topic: TARGET.topic,
      idempotency_key: 'k',
      content_type: 'json',
      body: '{ "a" :1 }',
      key: null,
      properties: [],
    })
  })

  it('carries no delivery time: a message goes when it is sent', () => {
    const input = inputOf(withBody('{}'))
    expect(input).not.toHaveProperty('deliver_after_ms')
    expect(input).not.toHaveProperty('deliver_at_ms')
  })
})

describe('the options beside the body', () => {
  it('open by themselves once any of them is set, so a retarget does not fold them away', () => {
    expect(hasOptions(NEW_DRAFT)).toBe(false)
    expect(hasOptions(play({ type: 'body_edited', body: '{}', mode: 'json' }))).toBe(false)
    expect(hasOptions(play({ type: 'key_edited', key: 'k' }))).toBe(true)
    expect(hasOptions(play({ type: 'property_added' }))).toBe(true)
    expect(hasOptions(withBody('{}', { type: 'declared_kind_chosen', kind: 'JSON' }))).toBe(true)
  })
})

describe('traceparent', () => {
  it('is the W3C form with a real trace and span, re-rolled if the random bytes were all zero', () => {
    let calls = 0
    const value = newTraceparent((bytes) => { calls += 1; bytes.fill(calls <= 2 ? 0 : 171) })
    expect(value).toBe(`00-${'ab'.repeat(16)}-${'ab'.repeat(8)}-01`)
    expect(newTraceparent()).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
  })

  it('generating again replaces the value and keeps one row', () => {
    const draft = play({ type: 'traceparent_generated', value: 'one' }, { type: 'traceparent_generated', value: 'two' })
    expect(draft.properties.map((row) => [row.key, row.value])).toEqual([['traceparent', 'two']])
  })
})

describe('a template from a real message', () => {
  const json = (text: string, over: Record<string, unknown> = {}) =>
    ({ index: 0, key: null, properties: [], body: { kind: 'json', value: JSON.parse(text), text }, ...over })
  const view = (messages: unknown[]): BrokerViewAnswer =>
    ({ entry: { entry_id: '118:7', messages } }) as unknown as BrokerViewAnswer

  it('takes the newest with a JSON body, masked values still masked', () => {
    const properties = [{ key: 'token', value: '***' }]
    const older = json('{"older":1}', { index: 0 })
    const newest = json('{"password":"***"}', { index: 1, properties })
    const skipped = { index: 2, body: { kind: 'opaque', size: 1 }, properties: [] }
    expect(templateFrom(view([older, newest, skipped]))).toMatchObject({ body: '{"password":"***"}', properties, readFrom: null })
  })

  it('brings the key, and an empty box when there is none', () => {
    expect(templateFrom(view([json('{}', { key: 'order-77' })]))?.key).toBe('order-77')
    expect(templateFrom(view([json('{}')]))?.key).toBe('')
  })

  it('leaves the old id and trace behind, whatever their case, so a send generates new ones', () => {
    const properties = [
      { key: 'x-penguin-id', value: 'old-1' }, { key: 'X-Penguin-Id', value: 'old-2' },
      { key: 'traceparent', value: 'old-4' }, { key: 'tenant', value: 'shop' },
    ]
    expect(templateFrom(view([json('{}', { properties })]))!.properties).toEqual([{ key: 'tenant', value: 'shop' }])
  })

  it('takes the server\'s text, so a long number keeps its spelling', () => {
    const text = '{"id":12345678901234567890,"amount":1.10}'
    expect(templateFrom(view([json(text)]))?.body).toBe(text)
  })

  it('only a JSON body gives one: nothing to read, no body, unknown bytes', () => {
    expect(templateFrom({ entry: null } as unknown as BrokerViewAnswer)).toBeNull()
    expect(templateFrom(view([{ index: 0, body: { kind: 'absent' }, properties: [] }]))).toBeNull()
    expect(templateFrom(view([{ index: 0, body: { kind: 'opaque', size: 1 }, properties: [] }]))).toBeNull()
  })
})

describe('variables', () => {
  const value = (name: string, text: string): DraftEvent => ({ type: 'variable_edited', name, value: text })

  it('a name with no value stops the send, in the body and in a property', () => {
    expect(problemOf(withBody('{"a":"{{ A }}"}'), plainTarget)).toBe('broker.variables.missing')
    const inProperty = withBody('{}', { type: 'property_added' }, { type: 'property_edited', id: 1, change: { key: 'k', value: 'x-{{ P }}' } })
    expect(problemOf(inProperty, plainTarget)).toBe('broker.variables.missing')
    expect(draftVariables(inProperty).missing).toEqual(['P'])
  })

  it('an emptied value is no value', () => {
    expect(problemOf(withBody('{"a":"{{ A }}"}', value('A', '1'), value('A', '')), plainTarget)).toBe('broker.variables.missing')
  })

  it('the message sent is the final one', () => {
    const draft = withBody(
      '{"a":"{{ A }}"}',
      { type: 'property_added' },
      { type: 'property_edited', id: 1, change: { key: 'k', value: 'x-{{ P }}' } },
      value('A', 'one'),
      value('P', 'two'),
    )
    const input = inputOf(draft, plainTarget)
    expect(input.body).toBe('{"a":"one"}')
    expect(input.properties).toEqual([{ key: 'k', value: 'x-two' }])
  })

  it('a body with no variable goes byte for byte, a long number too', () => {
    const body = '{ "n" : 12345678901234567890123 }'
    expect(inputOf(withBody(body), plainTarget).body).toBe(body)
    expect(inputOf(withBody('{"a":99999999999999999999}'), plainTarget).body).toBe('{"a":99999999999999999999}')
  })

  it('text is replaced as text', () => {
    const draft = [
      { type: 'body_edited', body: 'hi {{ A }}', mode: 'text' },
      value('A', 'there'),
    ].reduce((state, event) => messageDraftReducer(state, event as DraftEvent), NEW_DRAFT)
    expect(inputOf(draft, plainTarget).body).toBe('hi there')
  })

  it('the values outlive a new start', () => {
    expect(withBody('{}', value('A', '1'), { type: 'restarted' }).variables).toEqual({ A: '1' })
  })
})

describe('what a send may declare', () => {
  it('a declared schema needs its definition, and goes as written', () => {
    const chosen = withBody('{"a":1}', { type: 'declared_kind_chosen', kind: 'AVRO' })
    expect(problemOf(chosen, plainTarget)).toBe('broker.send.badDeclared')
    const written = messageDraftReducer(chosen, { type: 'declared_definition_edited', text: '{"type":"string"}' })
    expect(inputOf(written, plainTarget).declared_schema).toEqual({ kind: 'AVRO', definition: '{"type":"string"}' })
    expect(inputOf(withBody('{"a":1}'), plainTarget)).not.toHaveProperty('declared_schema')
  })
})

describe('a template and its text', () => {
  const answer = (body: object): BrokerViewAnswer =>
    ({ entry: { messages: [{ body, properties: [] }] } }) as unknown as BrokerViewAnswer

  it('the server\'s text is the body, and nothing needs saying about it', () => {
    const event = templateFrom(answer({ kind: 'json', value: { n: 1 }, text: '{"n":9007199254740993}' }))
    expect(event).toMatchObject({ body: '{"n":9007199254740993}', literal: true })
    expect(messageDraftReducer(NEW_DRAFT, event!).templateInexact).toBe(false)
  })

  it('with no text it is parsed, and may have changed; a new start forgets that', () => {
    const event = templateFrom(answer({ kind: 'json', value: { n: 1 } }))
    expect(event).toMatchObject({ literal: false })
    const draft = messageDraftReducer(NEW_DRAFT, event!)
    expect(draft.templateInexact).toBe(true)
    expect(messageDraftReducer(draft, { type: 'restarted' }).templateInexact).toBe(false)
  })
})
