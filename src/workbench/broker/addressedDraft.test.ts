import { describe, expect, it } from 'vitest'

import {
  UNADDRESSED, addressedDraftReducer, askAt, draftAt, type AddressedDraft, type AddressedEvent,
} from './addressedDraft'
import { NEW_DRAFT, type DraftEvent } from './messageDraft'
import { targetAddress } from './targetAddress'

const A = targetAddress('qat', 'orders')
const B = targetAddress('qat', 'payments')
const OTHER_CONNECTION = targetAddress('uat', 'orders')
const wrote = (body: string): DraftEvent => ({ type: 'body_edited', body, mode: 'json' })
const TEMPLATE: Extract<DraftEvent, { type: 'template_loaded' }> = { type: 'template_loaded', literal: true, body: '{"from":"a real message"}', properties: [], readFrom: null }
const play = (...events: AddressedEvent[]): AddressedDraft => events.reduce(addressedDraftReducer, UNADDRESSED)

describe('the message being written belongs to one address', () => {
  it('is read only where it was written; any other address sees a clean draft', () => {
    const state = play({ type: 'edited', at: A, event: wrote('{"mine":1}') })
    expect(draftAt(state, A).body).toBe('{"mine":1}')
    expect(draftAt(state, B)).toBe(NEW_DRAFT)
    expect(draftAt(state, OTHER_CONNECTION)).toBe(NEW_DRAFT)
  })

  it('goes with the person when they retarget on the page, topic or connection', () => {
    const state = play(
      { type: 'edited', at: A, event: wrote('{"mine":1}') },
      { type: 'moved', from: A, to: B },
      { type: 'moved', from: B, to: OTHER_CONNECTION },
    )
    expect(draftAt(state, OTHER_CONNECTION).body).toBe('{"mine":1}')
    expect(draftAt(state, A)).toBe(NEW_DRAFT)
  })

  it('Back to an address it was moved away from starts clean, and Forward finds it again', () => {
    const state = play({ type: 'edited', at: A, event: wrote('{"mine":1}') }, { type: 'moved', from: A, to: B })
    // Back and Forward are not events: the page only reads at another address.
    expect(draftAt(state, A).body).toBeNull()
    expect(draftAt(state, B).body).toBe('{"mine":1}')
  })

  it('writing at an address the draft is not at starts from a clean one, not from another target\'s', () => {
    const state = play(
      { type: 'edited', at: A, event: wrote('{"for":"a"}') },
      { type: 'edited', at: B, event: { type: 'key_edited', key: 'k' } },
    )
    expect(draftAt(state, B)).toMatchObject({ body: null, messageKey: 'k' })
    expect(draftAt(state, A)).toBe(NEW_DRAFT)
  })
})

describe('an answer asked for the draft', () => {
  it('lands at the address it was asked for when nothing has happened since', () => {
    const before = play({ type: 'moved', from: A, to: A })
    const state = addressedDraftReducer(before, { type: 'answered', asked: askAt(before, A), event: TEMPLATE })
    expect(draftAt(state, A)).toMatchObject({ body: TEMPLATE.body, fromTemplate: true })
  })

  it('asked on one connection, it never replaces what was written after switching to another', () => {
    const asking = play({ type: 'edited', at: A, event: { type: 'key_edited', key: 'k' } })
    const asked = askAt(asking, A)
    const moved = [
      { type: 'moved', from: A, to: OTHER_CONNECTION },
      { type: 'edited', at: OTHER_CONNECTION, event: wrote('{"written":"on b"}') },
    ] as const
    const later = moved.reduce(addressedDraftReducer, asking)
    const state = addressedDraftReducer(later, { type: 'answered', asked, event: TEMPLATE })
    expect(state).toBe(later)
    expect(draftAt(state, OTHER_CONNECTION).body).toBe('{"written":"on b"}')
  })

  it('is dropped after a retarget alone, and after a keystroke at the same address', () => {
    const asking = play({ type: 'edited', at: A, event: { type: 'key_edited', key: 'k' } })
    const asked = askAt(asking, A)
    const retargeted = addressedDraftReducer(asking, { type: 'moved', from: A, to: B })
    expect(addressedDraftReducer(retargeted, { type: 'answered', asked, event: TEMPLATE })).toBe(retargeted)
    const typed = addressedDraftReducer(asking, { type: 'edited', at: A, event: wrote('{"typed":1}') })
    expect(addressedDraftReducer(typed, { type: 'answered', asked, event: TEMPLATE })).toBe(typed)
  })

  it('asked on a page the person then left by Back, it waits at its own address and shows nowhere else', () => {
    const asked = askAt(UNADDRESSED, A)
    const state = addressedDraftReducer(UNADDRESSED, { type: 'answered', asked, event: TEMPLATE })
    expect(draftAt(state, B)).toBe(NEW_DRAFT)
    expect(draftAt(state, A).body).toBe(TEMPLATE.body)
  })
})

describe('when what was read can no longer be read', () => {
  it('what came from a real message is cleared wherever the draft went', () => {
    const state = play(
      { type: 'edited', at: A, event: { ...TEMPLATE, key: 'k' } },
      { type: 'moved', from: A, to: B },
      { type: 'read_revoked' },
    )
    expect(draftAt(state, B)).toMatchObject({ body: null, fromTemplate: false, messageKey: '', properties: [] })
  })

  it('a late answer asked before it lands nowhere', () => {
    const before = play({ type: 'edited', at: A, event: TEMPLATE })
    const asked = askAt(before, A)
    const state = addressedDraftReducer(addressedDraftReducer(before, { type: 'read_revoked' }), { type: 'answered', asked, event: TEMPLATE })
    expect(draftAt(state, A).body).toBeNull()
  })

  it('what a person wrote from scratch stays', () => {
    const state = play({ type: 'edited', at: A, event: wrote('{"mine":1}') }, { type: 'read_revoked' })
    expect(draftAt(state, A).body).toBe('{"mine":1}')
  })
})

describe('what a read left in a draft', () => {
  const readFrom = targetAddress('qat', 'orders')

  it('what a picked event left behind of a template goes too', () => {
    const template: DraftEvent = { ...TEMPLATE, type: 'template_loaded', key: 'k', readFrom } as DraftEvent
    const state = play({ type: 'edited', at: A, event: template }, { type: 'edited', at: A, event: { type: 'restarted' } }, { type: 'read_revoked' })
    expect(draftAt(state, A)).toMatchObject({ messageKey: '', readFrom: null })
  })
})
