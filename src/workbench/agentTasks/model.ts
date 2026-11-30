// Agent 任务's page logic without React: the step list from the CLI events, the report's numbers, the one word for a
// run's outcome (an incomplete one is never "clear"), and times in MYT.
import type { Compare, Report, Run, Severity, Stamped } from './api'

export const SEVERITIES: Severity[] = ['P0', 'P1', 'P2', 'P3']

export interface StepRow {
  key: string
  at: number
  kind: 'tool' | 'denied' | 'raw' | 'failed'
  tool?: string
  text?: string
  /** ok / error: ended; live: running now; open: never ended; denied: refused; raw: an unknown line. */
  state: 'ok' | 'error' | 'live' | 'open' | 'denied' | 'raw' | 'failed'
}

/** One row per tool call (its end folded in), per refusal, per line no parser knew, per CLI failure. */
export function steps(events: readonly Stamped[], running: boolean): StepRow[] {
  const rows: StepRow[] = []
  const byId = new Map<string, StepRow>()
  for (const { seq, at, event } of events) {
    if (event.kind === 'step') {
      const row: StepRow = { key: `s${seq}`, at, kind: 'tool', tool: event.tool, state: running ? 'live' : 'open' }
      rows.push(row)
      byId.set(event.id, row)
    } else if (event.kind === 'stepDone') {
      const row = byId.get(event.id)
      if (row && row.state !== 'denied') {
        row.state = event.ok ? 'ok' : 'error'
        row.text = event.ok ? undefined : event.text
      }
    } else if (event.kind === 'denied') {
      const row = event.id ? byId.get(event.id) : undefined
      if (row) row.state = 'denied'
      else rows.push({ key: `d${seq}`, at, kind: 'denied', tool: event.tool, state: 'denied' })
    } else if (event.kind === 'raw') rows.push({ key: `r${seq}`, at, kind: 'raw', text: event.line, state: 'raw' })
    else if (event.kind === 'failed') rows.push({ key: `f${seq}`, at, kind: 'failed', text: event.message, state: 'failed' })
  }
  // Only the newest open call is the one running now.
  if (running) rows.forEach((row, index) => { if (row.state === 'live' && rows.slice(index + 1).some((later) => later.kind === 'tool')) row.state = 'open' })
  return rows
}

/** What the agent said last (its words between steps). */
export function lastSaid(events: readonly Stamped[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!.event
    if (event.kind === 'said') return event.text
  }
  return null
}

const open = (report: Report | null | undefined) => (report?.findings ?? []).filter((f) => f.compare !== 'fixed')

export function severityCounts(report: Report | null | undefined): Record<Severity, number> {
  const counts: Record<Severity, number> = { P0: 0, P1: 0, P2: 0, P3: 0 }
  for (const f of open(report)) counts[f.severity] += 1
  return counts
}

export function compareCounts(report: Report | null | undefined): Record<Compare, number> {
  const counts: Record<Compare, number> = { new: 0, still: 0, fixed: 0 }
  for (const f of report?.findings ?? []) if (f.compare) counts[f.compare] += 1
  return counts
}

export type Outcome = 'running' | 'failed' | 'stopped' | 'partial' | 'found' | 'clear'

/** The run's outcome in one word. Data Penguin saw incomplete is "partial", never "clear". */
export function outcome(run: Pick<Run, 'status' | 'report'>): Outcome {
  if (run.status === 'running') return 'running'
  if (run.status === 'failed') return 'failed'
  if (run.status === 'stopped') return 'stopped'
  if (run.status === 'partial' || (run.report?.incomplete.length ?? 0) > 0 || run.report?.parsed === false) return 'partial'
  return open(run.report).length > 0 ? 'found' : 'clear'
}

const pad = (n: number): string => String(n).padStart(2, '0')

/** `11-29 16:20` (or `16:20:05` with `clock`) in MYT, UTC+8, whatever this Mac's zone. */
export function myt(ms: number, clock = false): string {
  const d = new Date(ms + 8 * 3_600_000)
  const time = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
  return clock ? `${time}:${pad(d.getUTCSeconds())}` : `${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${time}`
}

/** `3 分 40 秒`-style parts: minutes and seconds. */
export function duration(ms: number): { m: number; s: number } {
  const total = Math.max(0, Math.round(ms / 1000))
  return { m: Math.floor(total / 60), s: total % 60 }
}
