// A triage card's drafts without React: which ones show (only what this card lists and the owner can already do,
// so no button that would only fail with "forbidden"), and the Lark card 发到飞书群 prepares from a run's report.
import type { CardColor, Message } from '../bots/botsApi'
import type { Draft, Run } from './api'
import { outcome } from './model'
import { a } from './strings'
import { certWord } from './words'

/** What was checked before a draft shows: the pod's Jenkins job is visible and buildable, a bot is set up. */
export interface DraftReady { jenkins: boolean; bots: boolean }

/** `paged`: the page opens this one itself (restart_pod). A 回滚 draft is never offered (owner 2026-11-30). */
export function draftOffered(action: Draft['action'], listed: readonly Draft['action'][], ready: DraftReady, paged: boolean): boolean {
  if (action === 'rollback' || !listed.includes(action)) return false
  if (paged) return true
  switch (action) {
    case 'rerun_jenkins': return ready.jenkins
    case 'send_lark': return ready.bots
    case 'restart_pod': return false
  }
}

const MAX_FINDINGS = 6
const MAX_EVIDENCE = 3
const MAX_BODY = 3000

// The agent's words reach a group: Lark's markdown tags (<at id=all>, <font>) and links ([x](url)) become look-alike
// full-width brackets, so they show as written and do nothing.
const WIDE: Record<string, string> = { '<': '＜', '>': '＞', '[': '［', ']': '］' }
const plain = (text: string): string => text.replace(/[<>[\]]/g, (c) => WIDE[c]!)

/** The card a run's report is sent as: title, each open conclusion with its certainty and evidence, what is missing. */
export function triageCard(run: Run): Message {
  const report = run.report
  const state = outcome(run)
  const color: CardColor = state === 'found' ? 'red' : state === 'clear' ? 'green' : 'orange'
  const lines: string[] = []
  if (report?.summary) lines.push(plain(report.summary), '')
  for (const f of (report?.findings ?? []).filter((one) => one.compare !== 'fixed').slice(0, MAX_FINDINGS)) {
    lines.push(`${certWord(f.certainty)} · ${plain(f.title)}`)
    if (f.evidence.length === 0) lines.push(`· ${a('triage.no_evidence')}`)
    // Lark opens http(s) links only: a penguin:// link goes in as text for someone with Penguin to copy.
    for (const e of f.evidence.slice(0, MAX_EVIDENCE)) lines.push(`· ${plain(e.text)}${e.link ? ` ${a('lark.open_in_penguin', { link: e.link })}` : ''}`)
  }
  if ((report?.incomplete.length ?? 0) > 0) lines.push('', a('lark.incomplete'), ...report!.incomplete.map((what) => `· ${plain(what)}`))
  lines.push('', a('lark.footer', { place: `${run.site} · ${run.env}` }))
  const body = lines.join('\n')
  return { kind: 'card', title: a('lark.title', { name: plain(run.target?.name || run.templateName) }), color, body: body.length > MAX_BODY ? `${body.slice(0, MAX_BODY - 1)}…` : body, buttons: [] }
}
