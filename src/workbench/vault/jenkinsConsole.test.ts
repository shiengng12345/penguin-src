import { describe, expect, it } from 'vitest'

import { isErrorLine, matchLines, openByDefault, rowsOf, shortCause, shownLines, stageOfLine, stagesOf } from './jenkinsConsole'

const LOG = [
  'Started by user zehan',
  '[Pipeline] stage',
  '[Pipeline] { (Checkout)',
  ' > git checkout -f 9b1d0c2e',
  '[Pipeline] }',
  '[Pipeline] stage',
  '[Pipeline] { (Install)',
  'npm ERR! 404 Not Found',
  'ERROR: script returned exit code 1',
  '[Pipeline] }',
  '[Pipeline] stage',
  '[Pipeline] { (Deploy)',
  'Stage "Deploy" skipped due to earlier failure(s)',
  '[Pipeline] }',
  'Finished: FAILURE',
]

describe('jenkins console', () => {
  it('cuts a pipeline log into stages and says how each went', () => {
    const stages = stagesOf(LOG, 'FAILURE', false)
    expect(stages.map((s) => [s.name, s.from, s.to, s.state])).toEqual([
      ['', 0, 2, 'ok'], ['Checkout', 2, 6, 'ok'], ['Install', 6, 11, 'bad'], ['Deploy', 11, 15, 'skip'],
    ])
    expect(stagesOf(LOG, 'UNSTABLE', false)[2]!.state).toBe('warn')
    expect(stageOfLine(stages, 8)).toBe(2)
  })

  it('marks the last stage of a running build, and treats a log without stages as one open part', () => {
    expect(stagesOf(LOG.slice(0, 4), null, true).map((s) => s.state)).toEqual(['ok', 'run'])
    const plain = stagesOf(['a', 'b'], 'SUCCESS', false)
    expect(plain).toEqual([{ name: null, from: 0, to: 2, state: 'ok' }])
    expect(rowsOf(['a', 'b'], plain, () => false)).toEqual([{ kind: 'line', line: 0 }, { kind: 'line', line: 1 }])
  })

  it('shows a header per stage, only the open stages\' lines, and not the lines that only mark a stage', () => {
    const stages = stagesOf(LOG, 'FAILURE', false)
    const rows = rowsOf(LOG, stages, (k) => openByDefault(stages[k]!))
    expect(rows.filter((r) => r.kind === 'stage').length).toBe(4)
    expect(rows.filter((r) => r.kind === 'line').map((r) => r.kind === 'line' && r.line)).toEqual([7, 8])
    expect(shownLines(LOG, stages[0]!)).toEqual([0])
    expect(matchLines(LOG, 'pipeline', stages)).toEqual([])
  })

  it('reads errors, but not Jenkins\' own result line or zero counts', () => {
    expect(['npm ERR! code E404', 'ERROR: x', 'Tests failed'].every(isErrorLine)).toBe(true)
    expect(['Finished: FAILURE', '0 errors', 'Failures: 0', 'all good'].some(isErrorLine)).toBe(false)
  })

  it('finds lines in any case and names an upstream cause briefly', () => {
    expect(matchLines(LOG, 'pipeline] {')).toEqual([2, 6, 11])
    expect(matchLines(LOG, '  ')).toEqual([])
    expect(shortCause('Started by upstream project "FPMS_NT/FPMS-NT-SWIM-PR" build number 27,066')).toEqual({ upstream: 'FPMS-NT-SWIM-PR', build: '27066', who: null })
    expect(shortCause('zehan')).toEqual({ upstream: null, build: null, who: 'zehan' })
  })
})
