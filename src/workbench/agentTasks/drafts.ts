// A triage card's drafts without React: which ones show (only what this card lists and the owner can already do,
// so no button that would only fail with "forbidden").
import type { Draft } from './api'

/** What was checked before a draft shows: the pod's Jenkins job is visible and buildable. */
export interface DraftReady { jenkins: boolean }

/** `paged`: the page opens this one itself (restart_pod). A 回滚 draft is never offered (owner 2026-11-30). */
export function draftOffered(action: Draft['action'], listed: readonly Draft['action'][], ready: DraftReady, paged: boolean): boolean {
  if (action === 'rollback' || !listed.includes(action)) return false
  if (paged) return true
  switch (action) {
    case 'rerun_jenkins': return ready.jenkins
    case 'restart_pod': return false
  }
}
