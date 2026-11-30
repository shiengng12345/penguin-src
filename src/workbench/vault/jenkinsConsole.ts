// A Jenkins console cut into its pipeline stages (`[Pipeline] { (Name)` opens one), each with how it went, and the
// rows the console shows: a header per stage, then that stage's lines while it is open. A log with no stages is one
// unnamed part with no header.
export type StageState = 'ok' | 'bad' | 'warn' | 'run' | 'skip'

export interface Stage { name: string | null; from: number; to: number; state: StageState }

export type ConsoleRow = { kind: 'stage'; stage: number } | { kind: 'line'; line: number }

const STAGE_OPEN = /^\[Pipeline\] \{ \((.+)\)\s*$/
const SKIPPED = /^Stage "[^"]*" skipped due to earlier failure/
const ERROR = /\b(error|failed|failure|exception|denied|fatal|cannot|could not)\b|\bERR!/i
const NOT_ERROR = /Finished: (SUCCESS|UNSTABLE|FAILURE|ABORTED)|\b0 (errors?|failures?)\b|Failures: 0\b/i

/** A line that reads as an error (Jenkins' own `Finished:` line and "0 errors" counts are not). */
export function isErrorLine(line: string): boolean {
  return ERROR.test(line) && !NOT_ERROR.test(line)
}

/** Pipeline chatter (`[Pipeline] echo`…): shown quieter. */
export const isPipelineNoise = (line: string): boolean => line.startsWith('[Pipeline] ')

/** The lines that only mark where a stage starts or ends: the stage's header says it, so they are not shown. */
export const isStageMarker = (line: string): boolean => /^\[Pipeline\] (stage|\}|\/\/ stage|\{ \(.+\))\s*$/.test(line)

/** `result` is the build's (`UNSTABLE` makes a stage with errors a warning); `running` marks the last stage. */
export function stagesOf(lines: readonly string[], result: string | null, running: boolean): Stage[] {
  const stages: Stage[] = [{ name: null, from: 0, to: 0, state: 'ok' }]
  lines.forEach((line, i) => {
    const open = STAGE_OPEN.exec(line)
    if (open) stages.push({ name: open[1]!, from: i, to: i, state: 'ok' })
    stages[stages.length - 1]!.to = i + 1
  })
  // The part before the first stage goes when it is empty, and is named (as "start") when stages follow it.
  if (stages.length > 1 && stages[0]!.to === 0) stages.shift()
  else if (stages.length > 1) stages[0]!.name = ''
  stages.forEach((stage, k) => {
    const body = lines.slice(stage.from, stage.to)
    stage.state = body.some((l) => SKIPPED.test(l)) ? 'skip'
      : body.some(isErrorLine) ? (result === 'UNSTABLE' ? 'warn' : 'bad')
        : running && k === stages.length - 1 ? 'run' : 'ok'
  })
  return stages
}

/** The stage a line is in. */
export function stageOfLine(stages: readonly Stage[], line: number): number {
  const k = stages.findIndex((s) => line >= s.from && line < s.to)
  return k < 0 ? stages.length - 1 : k
}

/** Open by default: a stage that failed, warns or is running; everything when there are no named stages. */
export const openByDefault = (stage: Stage): boolean => stage.name === null || stage.state === 'bad' || stage.state === 'warn' || stage.state === 'run'

/** The lines of a stage that are shown (stage markers are not, when there are stages). */
export function shownLines(lines: readonly string[], stage: Stage): number[] {
  const out: number[] = []
  for (let line = stage.from; line < stage.to; line++) if (stage.name === null || !isStageMarker(lines[line] ?? '')) out.push(line)
  return out
}

export function rowsOf(lines: readonly string[], stages: readonly Stage[], isOpen: (k: number) => boolean): ConsoleRow[] {
  const rows: ConsoleRow[] = []
  stages.forEach((stage, k) => {
    if (stage.name !== null) rows.push({ kind: 'stage', stage: k })
    if (stage.name === null || isOpen(k)) for (const line of shownLines(lines, stage)) rows.push({ kind: 'line', line })
  })
  return rows
}

/** Each shown line that holds `query` (any case); with `stages`, stage markers (not shown) are left out. */
export function matchLines(lines: readonly string[], query: string, stages?: readonly Stage[]): number[] {
  const q = query.trim().toLowerCase()
  if (q === '') return []
  const marked = stages !== undefined && stages.some((s) => s.name !== null)
  const out: number[] = []
  lines.forEach((line, i) => { if (line.toLowerCase().includes(q) && !(marked && isStageMarker(line))) out.push(i) })
  return out
}

/** "a-system-qat-create #4442 triggered" for an upstream cause; the user's name otherwise. */
export function shortCause(by: string | null): { upstream: string | null; build: string | null; who: string | null } {
  if (!by) return { upstream: null, build: null, who: null }
  const up = /^Started by upstream project "([^"]+)" build number ([\d,]+)/.exec(by)
  if (up) return { upstream: up[1]!.split('/').pop()!, build: up[2]!.replace(/,/g, ''), who: null }
  return { upstream: null, build: null, who: by }
}
