import { describe, expect, it } from 'vitest'

import { responseView } from './ClientResponsePane'

const base = { status: 'ERROR', status_code: 0 }

describe('Raw shows the body verbatim', () => {
  it('never synthesizes text in Raw; Pretty may explain an empty failure', () => {
    for (const body of ['', '{}', 'null']) {
      const result = { ...base, body, error: 'connection reset' }
      expect(responseView(result, 'raw')).toBe(body)
      expect(responseView(result, 'pretty')).toContain('connection reset')
    }
    expect(responseView({ ...base, body: '{"a":1}', error: null }, 'raw')).toBe('{"a":1}')
  })
})
