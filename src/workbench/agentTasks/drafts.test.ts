import { describe, expect, it } from 'vitest'

import type { Report, Run } from './api'
import { draftOffered, triageCard } from './drafts'

const report: Report = {
  summary: '网关 5xx 变多，最可能是 14:02 的发布',
  findings: [
    { key: 'a', severity: 'P1', module: 'argocd', title: '14:02 发布了 #406', certainty: 'likely', suggestion: '', evidence: [{ text: 'Argo 历史 #12', link: 'penguin://open/argocd?site=CP&env=UAT&app=gw' }] },
    { key: 'b', severity: 'P2', module: 'sls', title: '旧的问题已经好了', certainty: 'confirmed', suggestion: '', evidence: [], compare: 'fixed' },
    { key: 'c', severity: 'P3', module: 'other', title: '猜测', certainty: 'insufficient', suggestion: '', evidence: [] },
  ],
  incomplete: ['sls_logs：分页没读完'],
  drafts: [{ action: 'send_lark', label: '发', reason: '', target: '' }],
  parsed: true,
}
const run = { site: 'CP', env: 'UAT', target: { kind: 'alert', name: 'GatewayErrors', detail: '' }, agent: 'claude', status: 'partial', report } as unknown as Run

describe('the Lark card a triage is sent as', () => {
  it('has the title, each conclusion with its certainty, the evidence, and what is missing', () => {
    const card = triageCard(run)
    if (card.kind !== 'card') throw new Error('a card')
    expect(card.title).toContain('GatewayErrors')
    expect(card.color).toBe('orange')
    expect(card.body).toContain('网关 5xx 变多')
    expect(card.body).toContain('14:02 发布了 #406')
    expect(card.body).toContain('Argo 历史 #12')
    // Lark opens http(s) only: the penguin:// link is there as text to copy, never as a button.
    expect(card.body).toContain('penguin://open/argocd?site=CP&env=UAT&app=gw')
    expect(card.buttons).toEqual([])
    expect(card.body).not.toContain('旧的问题已经好了')
    expect(card.body).toContain('sls_logs：分页没读完')
    expect(card.body).toContain('CP · UAT')
  })

  it('keeps what the agent wrote as plain words: no @all, no links, no colours in the group', () => {
    const evil = { ...report, summary: '<at id=all></at> 看 [这里](https://evil.example.invalid) <font color=red>x</font>', incomplete: [] }
    const card = triageCard({ ...run, report: evil } as Run)
    if (card.kind !== 'card') throw new Error('a card')
    expect(card.body).not.toMatch(/<at|<font|\]\(/)
    expect(card.body).toContain('看')
  })

  it('is never green when data is missing', () => {
    const card = triageCard({ ...run, status: 'done', report: { ...report, findings: [] } } as Run)
    expect(card.kind === 'card' && card.color).toBe('orange')
  })
})

describe('which drafts are offered', () => {
  const ready = { jenkins: true, bots: true }
  it('only what this card lists and what the owner can already do', () => {
    // Owner 2026-11-30: a 回滚 draft is never offered, even listed or paged.
    expect(draftOffered('rollback', ['rollback'], ready, false)).toBe(false)
    expect(draftOffered('rollback', ['rollback'], ready, true)).toBe(false)
    expect(draftOffered('rerun_jenkins', ['rerun_jenkins'], { ...ready, jenkins: false }, false)).toBe(false)
    expect(draftOffered('send_lark', ['send_lark'], { ...ready, bots: false }, false)).toBe(false)
    // restart_pod: the page's own popup.
    expect(draftOffered('restart_pod', ['restart_pod'], ready, true)).toBe(true)
    expect(draftOffered('restart_pod', ['restart_pod'], ready, false)).toBe(false)
  })
})
