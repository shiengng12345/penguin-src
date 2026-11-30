import { describe, expect, it } from 'vitest'

import type { Report, Run, Stamped } from './api'
import { compareCounts, myt, outcome, severityCounts, steps } from './model'

const at = Date.UTC(2026, 10, 29, 8, 20, 5) // 16:20:05 MYT

describe('steps from the CLI events', () => {
  it('pairs a call with its end, marks refusals, keeps raw lines', () => {
    const events: Stamped[] = [
      { seq: 1, at, event: { kind: 'step', id: 't1', tool: 'argocd_list_apps', args: { site: 'DEMO' } } },
      { seq: 2, at: at + 1000, event: { kind: 'stepDone', id: 't1', ok: true, text: '46 apps' } },
      { seq: 3, at: at + 2000, event: { kind: 'step', id: 't2', tool: 'grafana_alerts', args: {} } },
      { seq: 4, at: at + 3000, event: { kind: 'denied', id: 't3', tool: 'argocd_restart_pod' } },
      { seq: 5, at: at + 4000, event: { kind: 'raw', line: '{"type":"new"}' } },
      { seq: 6, at: at + 5000, event: { kind: 'said', text: '看告警' } },
    ]
    const rows = steps(events, true)
    expect(rows.map((r) => [r.kind, r.tool ?? r.text, r.state])).toEqual([
      ['tool', 'argocd_list_apps', 'ok'],
      ['tool', 'grafana_alerts', 'live'],
      ['denied', 'argocd_restart_pod', 'denied'],
      ['raw', '{"type":"new"}', 'raw'],
    ])
    // Not running: a call that never ended is not "live".
    expect(steps(events, false)[1]!.state).toBe('open')
  })
})

describe('report numbers', () => {
  const report: Report = {
    summary: 's', incomplete: [], drafts: [], parsed: true,
    findings: [
      { key: 'a', severity: 'P0', module: 'argocd', title: 'a', evidence: [], certainty: 'likely', suggestion: '', compare: 'new' },
      { key: 'b', severity: 'P2', module: 'sls', title: 'b', evidence: [], certainty: 'likely', suggestion: '', compare: 'still' },
      { key: 'c', severity: 'P2', module: 'sls', title: 'c', evidence: [], certainty: 'likely', suggestion: '', compare: 'fixed' },
    ],
  }
  it('counts open findings by severity and by compare', () => {
    expect(severityCounts(report)).toEqual({ P0: 1, P1: 0, P2: 1, P3: 0 })
    expect(compareCounts(report)).toEqual({ new: 1, still: 1, fixed: 1 })
  })
})

describe('outcome words', () => {
  const run = (status: Run['status'], report: Partial<Report> | null): Pick<Run, 'status' | 'report'> =>
    ({ status, report: report === null ? null : { summary: '', findings: [], incomplete: [], drafts: [], parsed: true, ...report } })
  it('never says "all fine" when the data is incomplete', () => {
    expect(outcome(run('partial', { incomplete: ['grafana_alerts：结果太长，被截断'] }))).toBe('partial')
    expect(outcome(run('done', { incomplete: ['x'] }))).toBe('partial')
    expect(outcome(run('done', {}))).toBe('clear')
    expect(outcome(run('done', { findings: [{ key: 'a', severity: 'P1', module: 'argocd', title: 'a', evidence: [], certainty: 'likely', suggestion: '' }] }))).toBe('found')
    expect(outcome(run('failed', null))).toBe('failed')
    expect(outcome(run('running', null))).toBe('running')
    expect(outcome(run('stopped', { incomplete: ['你点了停止'] }))).toBe('stopped')
  })
})

it('writes times in MYT', () => {
  expect(myt(at)).toBe('11-29 16:20')
  expect(myt(at, true)).toBe('16:20:05')
})
