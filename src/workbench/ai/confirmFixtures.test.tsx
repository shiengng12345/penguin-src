// The Rust ↔ TS contract of the confirm dialog's summary. Each file in __fixtures__ is the exact JSON a Rust builder
// sends (written by `ai_bridge::readable::assert_fixture`, which fails when Rust's output drifts from it); here the same
// files are checked key by key against aiApi.ts, then rendered. A field renamed on either side fails a test.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { setLanguage } from '../lib/i18n'
import { AiConfirmDialog } from './AiConfirmHost'
import type { ConfirmRequest, ConfirmSummary, Fact, Facts, LocalizedText, Readable, ReadableRow, ReadableValue, SecretCard } from './aiApi'

const fixtures = import.meta.glob<ConfirmSummary>('./__fixtures__/*.json', { eager: true, import: 'default' })

// Every key of each type, and no other: tsc fails here when aiApi.ts gains, loses or renames a field.
const SUMMARY_KEYS = { title: true, target: true, operation: true, payloadPreview: true, diff: true, aiReason: true, readable: true, facts: true } satisfies Record<keyof ConfirmSummary, true>
const FACTS_KEYS = { sentence: true, chips: true, place: true, object: true, action: true, strip: true } satisfies Record<keyof Facts, true>
const FACT_KEYS = { label: true, value: true, sub: true, source: true } satisfies Record<keyof Fact, true>
const READABLE_KEYS = { headline: true, place: true, badge: true, sections: true, warnings: true, reasonTitle: true, cards: true, note: true } satisfies Record<keyof Readable, true>
const PLACE_KEYS = { site: true, env: true, derivedFrom: true } satisfies Record<keyof NonNullable<Readable['place']>, true>
const SECTION_KEYS = { title: true, rows: true, note: true } satisfies Record<keyof Readable['sections'][number], true>
const CARD_KEYS = { mount: true, path: true, base: true, writes: true, before: true, after: true, notes: true, opened: true, sets: true, beforeOrder: true, afterOrder: true } satisfies Record<keyof SecretCard, true>
const WARNING_KEYS = { level: true, text: true } satisfies Record<keyof Readable['warnings'][number], true>
const ROW_KEYS = { label: true, rawKey: true, value: true, change: true, source: true } satisfies Record<keyof ReadableRow, true>
const TEXT_KEYS = { zh: true, en: true } satisfies Record<keyof LocalizedText, true>
type Kind = ReadableValue['kind']
const VALUE_KEYS = {
  text: { kind: true, text: true },
  code: { kind: true, text: true },
  list: { kind: true, items: true },
  bool: { kind: true, value: true },
  link: { kind: true, url: true, text: true },
  change: { kind: true, before: true, after: true },
} satisfies { [K in Kind]: Record<keyof Extract<ReadableValue, { kind: K }>, true> }
const LEVELS = ['info', 'warn', 'danger'] satisfies Array<Readable['warnings'][number]['level']>
const CHANGES = ['add', 'change', 'remove', null] satisfies Array<ReadableRow['change']>
const SOURCES = ['ai', 'penguin'] satisfies Array<ReadableRow['source']>
const FACT_SOURCES = [...SOURCES, 'nobody'] satisfies Array<Fact['source']>

/** Every problem with `value` as a ConfirmSummary, as "path: what" lines; none for a match. */
function problems(value: unknown): string[] {
  const out: string[] = []
  const obj = (v: unknown, path: string, keys: Record<string, true>, optional: string[] = []): v is Record<string, unknown> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) { out.push(`${path}: not an object`); return false }
    const have = Object.keys(v)
    for (const k of have) if (!(k in keys)) out.push(`${path}.${k}: unknown field`)
    for (const k of Object.keys(keys)) if (!have.includes(k) && !optional.includes(k)) out.push(`${path}.${k}: missing`)
    return true
  }
  const str = (v: unknown, path: string, nullable = false): void => { if (!(typeof v === 'string' || (nullable && v === null))) out.push(`${path}: ${JSON.stringify(v)} is not a string${nullable ? ' or null' : ''}`) }
  const text = (v: unknown, path: string): void => { if (obj(v, path, TEXT_KEYS)) { str(v.zh, `${path}.zh`); str(v.en, `${path}.en`) } }
  const oneOf = (v: unknown, path: string, allowed: readonly unknown[]): void => { if (!allowed.includes(v)) out.push(`${path}: ${JSON.stringify(v)} not one of ${JSON.stringify(allowed)}`) }
  const rowProblems = (row: unknown, at: string): void => {
    if (!obj(row, at, ROW_KEYS)) return
    text(row.label, `${at}.label`)
    str(row.rawKey, `${at}.rawKey`, true)
    oneOf(row.change, `${at}.change`, CHANGES)
    oneOf(row.source, `${at}.source`, SOURCES)
    const v = row.value as Record<string, unknown> | null
    const kind = v?.kind as Kind
    if (v === null || typeof v !== 'object' || !(kind in VALUE_KEYS)) { out.push(`${at}.value: unknown kind ${JSON.stringify(v?.kind)}`); return }
    if (!obj(v, `${at}.value`, VALUE_KEYS[kind])) return
    if (kind === 'text' || kind === 'code') str(v.text, `${at}.value.text`)
    if (kind === 'list' && !(Array.isArray(v.items) && v.items.every((x) => typeof x === 'string'))) out.push(`${at}.value.items: not string[]`)
    if (kind === 'bool' && typeof v.value !== 'boolean') out.push(`${at}.value.value: not a boolean`)
    if (kind === 'link') { str(v.url, `${at}.value.url`); str(v.text, `${at}.value.text`, true) }
    if (kind === 'change') { str(v.before, `${at}.value.before`, true); str(v.after, `${at}.value.after`, true) }
  }
  if (!obj(value, 'summary', SUMMARY_KEYS, ['readable', 'facts'])) return out
  for (const k of ['title', 'target', 'operation', 'payloadPreview'] as const) str(value[k], `summary.${k}`)
  const f = value.facts
  if (f !== undefined && f !== null && obj(f, 'facts', FACTS_KEYS)) {
    text(f.sentence, 'facts.sentence')
    if (!(Array.isArray(f.chips) && f.chips.every((c) => typeof c === 'string'))) out.push('facts.chips: not string[]')
    for (const k of ['place', 'object', 'action'] as const) {
      const one = f[k]
      if (!obj(one, `facts.${k}`, FACT_KEYS)) continue
      text(one.label, `facts.${k}.label`)
      text(one.value, `facts.${k}.value`)
      if (one.sub !== null) text(one.sub, `facts.${k}.sub`)
      oneOf(one.source, `facts.${k}.source`, FACT_SOURCES)
    }
    if (!Array.isArray(f.strip)) out.push('facts.strip: not an array')
    else f.strip.forEach((row: unknown, j) => rowProblems(row, `facts.strip[${j}]`))
  }
  str(value.aiReason, 'summary.aiReason', true)
  if (value.diff !== null && !(Array.isArray(value.diff) && value.diff.length === 2 && value.diff.every((s) => typeof s === 'string'))) out.push('summary.diff: not [string, string] or null')
  const r = value.readable
  if (r === undefined || r === null) return out
  if (!obj(r, 'readable', READABLE_KEYS, ['reasonTitle', 'cards', 'note'])) return out
  if (r.note !== undefined) text(r.note, 'readable.note')
  if (r.cards !== undefined && !Array.isArray(r.cards)) out.push('readable.cards: not an array')
  else (r.cards as unknown[] | undefined)?.forEach((c: unknown, i) => {
    if (!obj(c, `cards[${i}]`, CARD_KEYS, ['opened', 'sets', 'beforeOrder', 'afterOrder'])) return
    // Each object's steps and all its keys in Vault's order.
    for (const k of ['beforeOrder', 'afterOrder'] as const) {
      const list = c[k]
      if (list !== undefined && !(Array.isArray(list) && list.every((one) => one !== null && typeof one === 'object' && Array.isArray(one.at) && one.at.every((step: unknown) => typeof step === 'string' || Number.isInteger(step)) && Array.isArray(one.keys) && one.keys.every((key: unknown) => typeof key === 'string')))) out.push(`cards[${i}].${k}: not a list of { at, keys }`)
    }
    // Each a list of steps: keys (text) and list places (whole numbers).
    for (const k of ['opened', 'sets'] as const) {
      const list = c[k]
      if (list === undefined) continue
      if (!Array.isArray(list) || !list.every((steps) => Array.isArray(steps) && steps.every((step) => typeof step === 'string' || Number.isInteger(step)))) out.push(`cards[${i}].${k}: not a list of steps`)
    }
    str(c.mount, `cards[${i}].mount`)
    str(c.path, `cards[${i}].path`)
    if (!Number.isInteger(c.base)) out.push(`cards[${i}].base: not a whole number`)
    if (typeof c.writes !== 'boolean') out.push(`cards[${i}].writes: not a boolean`)
    for (const k of ['before', 'after'] as const) if (c[k] === undefined) out.push(`cards[${i}].${k}: missing`)
    if (!Array.isArray(c.notes)) out.push(`cards[${i}].notes: not an array`)
    else c.notes.forEach((n: unknown, j) => text(n, `cards[${i}].notes[${j}]`))
  })
  text(r.headline, 'readable.headline')
  if (r.reasonTitle !== undefined) text(r.reasonTitle, 'readable.reasonTitle')
  if (r.badge !== null) text(r.badge, 'readable.badge')
  if (r.place !== null && obj(r.place, 'readable.place', PLACE_KEYS)) for (const k of Object.keys(PLACE_KEYS)) str(r.place[k], `readable.place.${k}`, true)
  if (!Array.isArray(r.warnings)) out.push('readable.warnings: not an array')
  else r.warnings.forEach((w: unknown, i) => { if (obj(w, `warnings[${i}]`, WARNING_KEYS)) { oneOf(w.level, `warnings[${i}].level`, LEVELS); text(w.text, `warnings[${i}].text`) } })
  if (!Array.isArray(r.sections)) { out.push('readable.sections: not an array'); return out }
  r.sections.forEach((s: unknown, i) => {
    if (!obj(s, `sections[${i}]`, SECTION_KEYS, ['note'])) return
    text(s.title, `sections[${i}].title`)
    if (s.note !== undefined) text(s.note, `sections[${i}].note`)
    if (!Array.isArray(s.rows)) { out.push(`sections[${i}].rows: not an array`); return }
    s.rows.forEach((row: unknown, j) => rowProblems(row, `sections[${i}].rows[${j}]`))
  })
  return out
}

const named = Object.entries(fixtures).map(([path, summary]) => [path.replace(/^.*\/(.*)\.json$/, '$1'), summary] as const)
const byName = (name: string): ConfirmSummary => {
  const found = named.find(([n]) => n === name)
  if (!found) throw new Error(`no fixture ${name}`)
  return found[1]
}

function show(summary: ConfirmSummary, patch: Partial<ConfirmRequest> = {}): void {
  const request: ConfirmRequest = { id: 'f1', client: 'claude-code 2.1.0', tool: 't', capability: 'c', site: null, env: null, summary, timeoutSeconds: 300, canRemember: false, ...patch }
  render(<AiConfirmDialog waiting={{ request, until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={vi.fn()} />)
}

beforeEach(() => setLanguage('zh'))
afterEach(() => { cleanup(); setLanguage('en') })

describe('the confirm summary contract (Rust fixtures against aiApi.ts)', () => {
  it('has the fixtures Rust writes', () => {
    expect(named.map(([n]) => n).sort()).toEqual(['argocd-restart', 'argocd-restart-platform', 'argocd-restart-pod', 'argocd-rollback', 'argocd-sync', 'jenkins-abort-long', 'jenkins-receipt', 'jenkins-rerun', 'jenkins-trigger', 'jenkins-trigger-branch', 'pulsar-send', 'rest-send', 'settings-requests', 'vault-create', 'vault-create-platform', 'vault-patch', 'vault-patch-bigint', 'vault-patch-existing', 'vault-patch-generate', 'vault-patch-text', 'vault-patch-two', 'vault-read-values', 'vault-read-values-platform', 'vault-write'])
  })

  it.each(named)('%s matches the TS types key by key', (_, summary) => {
    expect(problems(summary)).toEqual([])
    expect(summary.readable).toBeTruthy()
    expect(summary.facts).toBeTruthy()
  })

  it('the checker itself catches a renamed field, an unknown kind and a missing one', () => {
    const jenkins = structuredClone(byName('jenkins-trigger')) as unknown as { readable: { place: Record<string, unknown>; sections: Array<{ rows: Array<Record<string, unknown>> }> } }
    jenkins.readable.place.derived_from = jenkins.readable.place.derivedFrom
    delete jenkins.readable.place.derivedFrom
    jenkins.readable.sections[0].rows[0].value = { kind: 'Text', text: 'x' }
    delete jenkins.readable.sections[0].rows[1].source
    const facts = (jenkins as unknown as { facts: Record<string, Record<string, unknown>> }).facts
    facts.object!.source = 'rust'
    delete facts.action!.sub
    expect(problems(jenkins)).toEqual(expect.arrayContaining([
      'readable.place.derived_from: unknown field',
      'readable.place.derivedFrom: missing',
      'sections[0].rows[0].value: unknown kind "Text"',
      'sections[0].rows[1].source: missing',
      'facts.object.source: "rust" not one of ["ai","penguin","nobody"]',
      'facts.action.sub: missing',
    ]))
  })

  it.each(named)('%s renders every section and row label, in Chinese and English', (_, summary) => {
    const readable = summary.readable as Readable
    for (const language of ['zh', 'en'] as const) {
      setLanguage(language)
      show(summary)
      // The sentence is Rust's (the headline without the place, which the 环境 cell holds).
      expect(screen.getByTestId('ai-confirm-title').textContent).toBe(summary.facts!.sentence[language])
      for (const [id, fact] of [['place', summary.facts!.place], ['object', summary.facts!.object], ['action', summary.facts!.action]] as const) {
        expect(screen.getByTestId(`ai-confirm-fact-${id}`).textContent).toContain(fact.label[language])
      }
      const body = screen.getByTestId('ai-confirm-body').textContent ?? ''
      for (const section of readable.sections) {
        expect(body).toContain(section.title[language])
        for (const row of section.rows) expect(body).toContain(row.label[language])
        if (section.note) expect(body).toContain(section.note[language])
      }
      for (const w of readable.warnings) expect(body).toContain(w.text[language])
      // vault_patch: each secret's path and notes, and the line under the cards.
      for (const card of readable.cards ?? []) {
        expect(body).toContain(`${card.mount}/${card.path}`)
        for (const n of card.notes) expect(body).toContain(n[language])
      }
      if (readable.note) expect(body).toContain(readable.note[language])
      cleanup()
    }
  })

  it('a place Penguin did not recognise says so with no one\'s tag, in both languages (RECHECK-KP2 N5: it was 「AI 给的」)', () => {
    for (const language of ['zh', 'en'] as const) {
      setLanguage(language)
      show(byName('rest-send'))
      const place = screen.getByTestId('ai-confirm-fact-place')
      expect(place.textContent).toContain(language === 'zh' ? 'Penguin 没认出站点和环境' : 'Penguin found no site or environment')
      for (const tag of ['AI 给的', 'Penguin 查到', 'From the AI', 'From Penguin']) expect(place.textContent).not.toContain(tag)
      cleanup()
    }
  })

  it('Jenkins: place read from its parameters, services as chips, the frontend as yes', () => {
    show(byName('jenkins-trigger'))
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('部署 8 个服务和前端')
    expect(screen.getByTestId('ai-confirm-derived').textContent).toContain('SITE / ENV_TYPE')
    // The badge counts in the headline's words (REVIEW-2 S2), not 「9 个东西」.
    expect(screen.getByTestId('ai-confirm-badge').textContent).toBe('会部署 8 个服务和前端')
    expect(screen.getByTestId('ai-confirm-fact-object-value').textContent).toBe('FPMS_NT/FPMS-NT-SWIM-CREATE')
    expect(screen.getByTestId('ai-confirm-fact-action-value').textContent).toBe('构建')
    // The services on the first screen, outside the 详情 fold.
    expect(within(screen.getByTestId('ai-confirm-strip')).getByText('ccms-rust').closest('details')).toBeNull()
    expect(document.querySelector('[data-kind="bool"]')?.textContent).toBe('是')
  })

  it('Jenkins rerun: the values Penguin copied from #N, the AI\'s change marked, what is not copied and why', () => {
    show(byName('jenkins-rerun'))
    expect(screen.getByTestId('ai-confirm-title').textContent).toContain('照 #25473 重跑')
    const body = screen.getByTestId('ai-confirm-body').textContent ?? ''
    for (const words of ['照哪次构建', '#25473', '和 #25473 不一样', '带不上', '不带，用任务的默认密码', '这些值是 Penguin 从 #25473 读的，不是 AI 给的', '密码不带：Penguin 读不到 #25473 用的密码']) expect(body).toContain(words)
    expect(screen.getAllByTestId('ai-confirm-before').some((el) => el.textContent === '121212121')).toBe(true)
    expect(screen.getAllByTestId('ai-confirm-after').some((el) => el.textContent === '121212122')).toBe(true)
    // A value Jenkins worked out as #25473 had it: once, with the values Penguin copied (as the page's popup counts it).
    const chart = within(screen.getByTestId('ai-confirm-more')).getAllByText('chart-1.8.2')
    expect(chart).toHaveLength(1)
    expect(chart[0]!.closest('section')?.querySelector('h3')?.textContent).toBe('其它参数')
    // Every parameter of the rerun is on the first screen too, the left-out password with it (REVIEW-1 S1), and
    // that the password is left out is a 注意 line outside 详情 (S2).
    const strip = screen.getByTestId('ai-confirm-strip')
    expect(within(strip).getByText('chart-1.8.2')).toBeTruthy()
    expect(within(strip).getByText('不带，用任务的默认密码')).toBeTruthy()
    expect(screen.getAllByTestId('ai-confirm-warning').some((el) => el.closest('details') === null && (el.textContent ?? '').includes('密码不带'))).toBe(true)
    // The place is Penguin's (copied from #25473), not the AI's (REVIEW-1 N1).
    expect(within(screen.getByTestId('ai-confirm-fact-place')).getByText('Penguin 查到')).toBeTruthy()
  })

  it.each(['argocd-restart-platform', 'vault-create-platform'])('%s: the way through the platform is a row of its target, and the reason card says 原因 (Reason)', (name) => {
    for (const [language, title, row] of [['zh', '原因', '经过平台'], ['en', 'Reason', 'Through the platform']] as const) {
      setLanguage(language)
      show(byName(name))
      const reason = screen.getByTestId('ai-confirm-reason')
      // Look A: the reason is one line, its title first (the full text sits in 详情).
      expect(reason.firstElementChild?.textContent).toBe(title)
      expect(reason.textContent).toContain(byName(name).aiReason)
      expect(screen.getByText(row).closest('section')?.textContent).toContain('alpha / alpha-shop / qat')
      cleanup()
    }
  })

  it('a change that goes direct keeps the card\'s own title: the AI\'s reason', () => {
    show(byName('vault-write'))
    expect(screen.getByTestId('ai-confirm-reason').firstElementChild?.textContent).toBe('AI 的理由')
  })

  it('Vault: the current and the new secret value both in full, the raw diff folded', () => {
    show(byName('vault-write'))
    expect(screen.getAllByTestId('ai-confirm-before').some((el) => el.textContent === 'current-secret-value')).toBe(true)
    expect(screen.getAllByTestId('ai-confirm-after').some((el) => el.textContent === 'new-secret-value')).toBe(true)
    expect(screen.getByTestId('ai-confirm-raw').hasAttribute('open')).toBe(false)
  })

  it('Vault values: the mount, path, version and key names and nothing more, that the AI will see them, and whose login reads', () => {
    const summary = byName('vault-read-values')
    const keys = ['DB_HOST', 'DB_PASSWORD', 'SECRET_TOKEN']
    // Nothing is read before the owner answers: every row Rust sends is one of these, so any other text fails here.
    expect(summary.readable!.sections.flatMap((section) => section.rows.map((row) => [row.rawKey, row.value]))).toEqual([
      ['mount', { kind: 'text', text: 'secret' }],
      ['path', { kind: 'text', text: 'auth/uat' }],
      ['version', { kind: 'text', text: '12' }],
      ['keys', { kind: 'list', items: keys }],
    ])
    for (const [language, title, sentences] of [
      ['zh', '读取 Vault 里 secret/auth/uat 的 3 个值', ['你同意后，AI 会看到这些键的值', '用 CP UAT 保存的 Vault 登录来读；挂载点和路径是 AI 指定的']],
      ['en', 'Read 3 values of Vault secret/auth/uat', ['If you approve, the AI will see the values of these keys', 'Read with the Vault login saved for CP UAT; the mount and path are the AI\'s choice']],
    ] as const) {
      setLanguage(language)
      show(summary, { tool: 'vault_read_values', capability: 'vault.reveal_values', site: 'CP', env: 'UAT' })
      expect(screen.getByTestId('ai-confirm-title').textContent).toContain(title)
      for (const sentence of sentences) expect(screen.getByTestId('ai-confirm-body').textContent).toContain(sentence)
      const chips = [...screen.getByTestId('ai-confirm-body').querySelector('[data-kind="list"]')!.children].slice(0, keys.length)
      expect(chips.map((chip) => chip.textContent)).toEqual(keys)
      // Every space of a name is shown as sent.
      for (const chip of chips) expect(chip.className).toContain('whitespace-break-spaces')
      cleanup()
    }
  })

  it('Vault values through the platform: the 经过平台 row and the platform token line, never the saved Vault login (final review R1)', () => {
    for (const [language, row, line, never] of [
      ['zh', '经过平台', '经过平台读：用平台令牌读平台环境 alpha / alpha-shop / qat', '保存的 Vault 登录'],
      ['en', 'Through the platform', 'Read through the platform with the platform token, at platform environment alpha / alpha-shop / qat', 'Vault login saved'],
    ] as const) {
      setLanguage(language)
      show(byName('vault-read-values-platform'), { tool: 'vault_read_values', capability: 'vault.reveal_values', site: 'CP', env: 'QAT' })
      expect(screen.getByText(row).closest('section')?.textContent).toContain('alpha / alpha-shop / qat')
      expect(document.body.textContent).toContain(line)
      expect(document.body.textContent).not.toContain(never)
      cleanup()
    }
  })

  it('the six operations of the brief: what each IS is on the first screen, outside 详情', () => {
    const outside = (el: Element) => expect(el.closest('details')).toBeNull()
    const strip = () => screen.getByTestId('ai-confirm-strip')
    // Argo CD: a rolling restart and a pod restart are different actions; the service is the object.
    show(byName('argocd-restart'))
    expect(screen.getByTestId('ai-confirm-fact-object-value').textContent).toBe('provider-public')
    expect(screen.getByTestId('ai-confirm-fact-action-value').textContent).toBe('滚动重启')
    expect(within(screen.getByTestId('ai-confirm-fact-place')).getByText('NP')).toBeTruthy()
    cleanup()
    show(byName('argocd-restart-pod'))
    expect(screen.getByTestId('ai-confirm-fact-action-value').textContent).toBe('重启这个 Pod')
    cleanup()
    // Argo CD sync: the revision.
    show(byName('argocd-sync'))
    outside(within(strip()).getByText('release/1.42'))
    cleanup()
    // Jenkins: the branch.
    show(byName('jenkins-trigger-branch'))
    outside(within(strip()).getByText('release/1.42'))
    cleanup()
    // Vault, a new secret: every key with its value in full, marked 新增; never "could not read the current values".
    show(byName('vault-create'))
    expect(within(strip()).getAllByText('新增')).toHaveLength(3)
    outside(within(strip()).getByText('new-secret-value'))
    expect(screen.getByTestId('ai-confirm').textContent).not.toContain('读不到')
    cleanup()
    // Vault, one field: old → new in full, inside the secret's JSON (look A), both sides marked changed.
    show(byName('vault-patch'))
    const card = screen.getByTestId('ai-confirm-secret-card')
    outside(card)
    const changed = (side: 'L' | 'R') => within(card).getAllByTestId(`patch-json-${side}`).filter((el) => el.dataset.mark === 'changed').map((el) => el.textContent)
    expect(changed('L')).toEqual([expect.stringContaining('"pg-old.example.net:5432"')])
    expect(changed('R')).toEqual([expect.stringContaining('"pg-new.example.net:5432"')])
    cleanup()
    // Pulsar: the body's first lines, the rest one click away; every 注意 / 小心 on its own line, outside 详情.
    const pulsar = byName('pulsar-send')
    show(pulsar)
    const body = strip().querySelector<HTMLElement>('[data-kind="code"]')!
    expect(body.textContent!.split('\n')).toHaveLength(8)
    fireEvent.click(within(strip()).getByTestId('ai-confirm-expand'))
    expect(body.textContent).toContain('"playerId": "P-000123"')
    const loud = pulsar.readable!.warnings.filter((w) => w.level !== 'info')
    const shown = screen.getAllByTestId('ai-confirm-warning').filter((el) => el.closest('details') === null)
    expect(shown.map((el) => el.textContent)).toEqual(loud.map((w) => `${w.level === 'danger' ? '小心' : '注意'}${w.text.zh}`))
  })
})
