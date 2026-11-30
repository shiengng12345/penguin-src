// Tests only: bot_history's filters as Rust runs them (src-tauri/src/bots/store.rs `history`), over fixture rows, so the
// UI tests see what the backend would answer for the arguments the page sent.
import { HISTORY_PAGE, type HistoryEntry, type HistoryFilter } from './botsApi'

export function fakeHistory(rows: readonly HistoryEntry[]): (call: Record<string, unknown>) => HistoryEntry[] {
  return (call) => {
    const a = call.args as HistoryFilter & { before?: number; limit?: number }
    const words = a.query?.toLowerCase()
    return rows.filter((row) => (a.before === undefined || row.id < a.before)
      && (a.direction === undefined || row.direction === a.direction)
      && (!a.problem || row.status === 'failed' || row.status === 'unknown')
      && (a.destination === undefined || row.destination === a.destination)
      && (a.since === undefined || row.at >= a.since)
      && (a.source === undefined || (row.source ?? 'unknown') === a.source)
      && (words === undefined || [row.summary, row.title, row.body, row.actor, row.sourceDetail].some((text) => text?.toLowerCase().includes(words))))
      .slice(0, a.limit ?? HISTORY_PAGE)
  }
}
