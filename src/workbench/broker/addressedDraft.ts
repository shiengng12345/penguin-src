// Whose message is this? The one message being written belongs to an address: a
// connection and a topic. It is read only there, it goes with the person when they
// retarget on the page, and an answer asked for it lands only if nothing has happened
// to it since. So nothing written or read for one target ever shows under another.
import { useReducer } from 'react'

import { NEW_DRAFT, messageDraftReducer, type DraftEvent, type MessageDraft } from './messageDraft'

export interface AddressedDraft {
  address: string
  draft: MessageDraft
  /** Counts every change, so a late answer can tell that the draft it was asked for is gone. */
  revision: number
}

/** What an answer was asked of. It is for that draft, and for nothing later. */
export interface DraftAsk {
  at: string
  revision: number
}

export type AddressedEvent =
  /** The person changed the message, on the page at this address. */
  | { type: 'edited'; at: string; event: DraftEvent }
  /** The person retargeted on the page: what they wrote goes with them. */
  | { type: 'moved'; from: string; to: string }
  | { type: 'answered'; asked: DraftAsk; event: DraftEvent }
  /** What it took from a read is gone (that read could not be read again): wherever the draft has moved to, it goes. */
  | { type: 'read_revoked' }

/** No address is the empty string, so this draft is nobody's until someone writes. */
export const UNADDRESSED: AddressedDraft = { address: '', draft: NEW_DRAFT, revision: 0 }

/** The draft as the page at this address sees it: its own, or a clean one. */
export const draftAt = (state: AddressedDraft, address: string): MessageDraft =>
  state.address === address ? state.draft : NEW_DRAFT

export const askAt = (state: AddressedDraft, address: string): DraftAsk => ({ at: address, revision: state.revision })

const edited = (state: AddressedDraft, at: string, event: DraftEvent): AddressedDraft => ({
  address: at,
  draft: messageDraftReducer(draftAt(state, at), event),
  revision: state.revision + 1,
})

export function addressedDraftReducer(state: AddressedDraft, event: AddressedEvent): AddressedDraft {
  switch (event.type) {
    case 'edited': return edited(state, event.at, event.event)
    case 'moved': return { address: event.to, draft: draftAt(state, event.from), revision: state.revision + 1 }
    // Anything the person did meanwhile, a retarget or a keystroke, wins over a late answer.
    case 'read_revoked': return edited(state, state.address, { type: 'read_revoked' })
    case 'answered': return event.asked.revision === state.revision ? edited(state, event.asked.at, event.event) : state
  }
}

/** The one message being written on a page. */
export function useAddressedDraft() {
  return useReducer(addressedDraftReducer, UNADDRESSED)
}
