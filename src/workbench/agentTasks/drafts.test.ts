import { describe, expect, it } from 'vitest'

import { draftOffered } from './drafts'

describe('which drafts are offered', () => {
  const ready = { jenkins: true }
  it('only what this card lists and what the owner can already do', () => {
    // Owner 2026-11-30: a 回滚 draft is never offered, even listed or paged.
    expect(draftOffered('rollback', ['rollback'], ready, false)).toBe(false)
    expect(draftOffered('rollback', ['rollback'], ready, true)).toBe(false)
    expect(draftOffered('rerun_jenkins', ['rerun_jenkins'], { ...ready, jenkins: false }, false)).toBe(false)
    // restart_pod: the page's own popup.
    expect(draftOffered('restart_pod', ['restart_pod'], ready, true)).toBe(true)
    expect(draftOffered('restart_pod', ['restart_pod'], ready, false)).toBe(false)
  })
})
