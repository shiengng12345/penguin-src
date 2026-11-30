import { afterEach, describe, expect, it } from 'vitest'

import { setLanguage } from './i18n'
import { explainFailure, hasFailureWords, plainFailure, splitFailure } from './failure'
import { isRecord } from './isRecord'

afterEach(() => setLanguage('en'))

describe('failures in plain words', () => {
  it('explains a known code and keeps the code (with the source words) for the tooltip', () => {
    expect(explainFailure('CONFLICT')).toBe('Someone changed this in the meantime. Reload and try again. (CONFLICT)')
    expect(explainFailure('NETWORK_ERROR', 'refused')).toBe('The service could not be reached. Check your connection. (NETWORK_ERROR: refused)')
    expect(explainFailure('SOMETHING_NEW')).toBe('The request failed. (SOMETHING_NEW)')
    expect(hasFailureWords('VALIDATION_FAILED')).toBe(true)
    expect(hasFailureWords('SOMETHING_NEW')).toBe(false)
  })

  it('splits the words people read from the code; a refused input keeps the source words on screen', () => {
    expect(splitFailure(explainFailure('NETWORK_ERROR', 'refused'))).toEqual({ text: 'The service could not be reached. Check your connection.', detail: 'NETWORK_ERROR: refused' })
    expect(splitFailure(explainFailure('VALIDATION_FAILED', 'topic is required'))).toEqual({ text: 'topic is required', detail: 'VALIDATION_FAILED: topic is required' })
    expect(splitFailure('plain words')).toEqual({ text: 'plain words', detail: undefined })
  })

  it('Chinese shows the source words for a code it does not know', () => {
    setLanguage('zh')
    expect(plainFailure('SOMETHING_NEW', '源的原话')).toEqual({ text: '源的原话', detail: 'SOMETHING_NEW: 源的原话' })
    expect(plainFailure('NETWORK_ERROR').text).toBe('无法连接服务，请检查网络。')
  })
})

describe('isRecord', () => {
  it('is a plain object, not an array or null', () => {
    expect(isRecord({ a: 1 })).toBe(true)
    expect(isRecord([])).toBe(false)
    expect(isRecord(null)).toBe(false)
    expect(isRecord('x')).toBe(false)
  })
})
