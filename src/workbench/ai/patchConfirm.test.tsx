// The vault_patch confirm card (owner 12-27, look A 左右对比): each secret's JSON now and after the write, side by side,
// drawn from the Rust fixtures (`ops::vault::patch_fake_tests` writes them), in both languages; and the fold rules of
// PatchJson on their own.
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (cmd: string) => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)) }))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => {}) }))

import { alignJson, leafText, type Json } from '../components/json/jsonLines'
import { setLanguage } from '../lib/i18n'
import { AiConfirmDialog } from './AiConfirmHost'
import type { ConfirmRequest, ConfirmSummary } from './aiApi'
import { openTexts, PatchJson, patchSegments, wordMark, type PatchSeg } from './PatchJson'

const fixtures = import.meta.glob<ConfirmSummary>('./__fixtures__/vault-patch*.json', { eager: true, import: 'default' })
const fx = (name: string): ConfirmSummary => {
  const found = fixtures[`./__fixtures__/${name}.json`]
  if (!found) throw new Error(`no fixture ${name}`)
  return found
}
const REASON = '风控要读这个 Kafka 主题'

function show(summary: ConfirmSummary): void {
  const request: ConfirmRequest = { id: 'p1', client: 'claude-code 2.1.0', tool: 'vault_patch', capability: 'vault.write_value', site: 'CP', env: 'UAT', summary: { ...summary, aiReason: REASON }, timeoutSeconds: 300, canRemember: false }
  render(<AiConfirmDialog waiting={{ request, until: Date.now() + 300_000 }} more={0} now={Date.now()} onAnswer={vi.fn()} />)
}
const cards = () => screen.getAllByTestId('ai-confirm-secret-card')
const marked = (card: HTMLElement, side: 'L' | 'R', mark: string) => within(card).queryAllByTestId(`patch-json-${side}`).filter((el) => el.dataset.mark === mark)
const outside = (el: Element) => expect(el.closest('details')).toBeNull()
/** DOM order: `a` comes before `b`. */
const before = (a: Element, b: Element) => expect(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

beforeEach(() => setLanguage('zh'))
afterEach(() => { cleanup(); setLanguage('en') })

describe('PatchJson: which lines show', () => {
  const wide: Record<string, Json> = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`K${String(i).padStart(2, '0')}`, `v${i}`]))
  const rows = (segs: PatchSeg[]) => segs.filter((s): s is Extract<PatchSeg, { i: number }> => 'i' in s)
  const folds = (segs: PatchSeg[]) => segs.filter((s): s is Extract<PatchSeg, { fold: number }> => 'fold' in s)

  it('a change in a long object: its 2 neighbours each side and the braces show, the rest folds at its place with its real count', () => {
    const pairs = alignJson(wide, { ...wide, K10: 'changed' })
    const segs = patchSegments(pairs)
    expect(rows(segs).map((s) => pairs[s.i]!.path)).toEqual(['', 'K08', 'K09', 'K10', 'K11', 'K12', ''])
    expect(folds(segs).map((f) => f.fold)).toEqual([8, 7])
    // Line numbers stay the real ones after a fold.
    expect(rows(segs).find((s) => pairs[s.i]!.path === 'K10')).toMatchObject({ ln: 12, rn: 12 })
  })

  it('a line with a hidden character (written <U+200B> by Rust) is never inside a fold: it shows with its neighbours', () => {
    const now: Record<string, Json> = { ...wide, 'K04<U+200B>': 'on', K15: 'a<U+00AD>b' }
    const pairs = alignJson(now, { ...now, K10: 'changed' })
    const shown = rows(patchSegments(pairs)).map((s) => pairs[s.i]!.path)
    expect(shown.some((path) => path.includes('K04'))).toBe(true)
    expect(shown).toContain('K15')
    expect(shown).toContain('K10')
    // Not marked as a change: the pair is the same on both sides.
    expect(folds(patchSegments(pairs)).length).toBeGreaterThan(0)
  })

  it('an opened fold shows its lines', () => {
    const pairs = alignJson(wide, { ...wide, K10: 'changed' })
    const first = folds(patchSegments(pairs))[0]!
    const segs = patchSegments(pairs, new Set([first.from]))
    expect(folds(segs)).toHaveLength(1)
    expect(rows(segs)).toHaveLength(7 + 8)
  })

  it('a key added inside a nested object keeps the blocks holding it open; a short unchanged block shows whole', () => {
    const now: Record<string, Json> = { ...wide, KAFKA: { TOPIC: 't' }, A_SHORT: { x: 1, y: 2 } }
    const pairs = alignJson(now, { ...now, KAFKA: { BROKERS: 'b1:9092,b2:9092', TOPIC: 't' } })
    const shown = rows(patchSegments(pairs)).map((s) => pairs[s.i]!)
    expect(shown.filter((p) => p.kind === 'right').map((p) => p.path)).toEqual(['KAFKA.BROKERS'])
    expect(shown.some((p) => p.R?.open === '{' && p.path === 'KAFKA')).toBe(true)
  })

  it('the changed part of a value is widened to whole words', () => {
    const [p] = alignJson('risk_old_events_uat', 'risk_guard_events_uat')
    for (const [side, word] of [['L', 'old'], ['R', 'guard']] as const) {
      const [from, to] = wordMark(p!, side)!
      expect(leafText(p![side]!).slice(from, to)).toBe(word)
    }
  })

  it('in Chinese only the changed characters light up, not the whole sentence (REVIEW-correctness F10)', () => {
    const [p] = alignJson('风控读取主题', '风控写入主题')
    const [from, to] = wordMark(p!, 'R')!
    expect(leafText(p!.R!).slice(from, to)).toBe('写入')
  })

  it('JSON held as text opens in its own order, not sorted (REVIEW-correctness F1)', () => {
    const v = openTexts({ T: '{"z":1,"a":{"y":2,"b":3}}', U: 'not json' }, [['T'], ['U'], ['missing']])
    expect(Object.keys((v as { T: Record<string, Json> }).T)).toEqual(['z', 'a'])
    expect(Object.keys((v as { T: { a: Record<string, Json> } }).T.a)).toEqual(['y', 'b'])
    expect((v as { U: Json }).U).toBe('not json')
  })

  it('a line a set writes stays shown even when it reads the same (REVIEW-correctness F3)', () => {
    const pairs = alignJson(wide, wide, { R: new Set(['K10']) })
    expect(rows(patchSegments(pairs)).map((s) => pairs[s.i]!.path)).toContain('K10')
  })
})

describe('PatchJson: list items by place, keys in Vault\'s order (final review C9, C10)', () => {
  const draw = (props: Partial<Parameters<typeof PatchJson>[0]> & { before: Json; after: Json }) => render(<PatchJson heads={['now', 'after']} {...props} />)
  const lines = (side: 'L' | 'R') => screen.getAllByTestId(`patch-json-${side}`)

  it('two items whose ids were changed in place: each id changed, nothing removed or added', () => {
    draw({ before: { L: [{ id: 1 }, { id: 2 }] }, after: { L: [{ id: 2 }, { id: 1 }] } })
    for (const side of ['L', 'R'] as const) {
      expect(lines(side).filter((el) => el.dataset.mark === 'removed' || el.dataset.mark === 'added')).toHaveLength(0)
      expect(lines(side).filter((el) => el.dataset.mark === 'changed').map((el) => el.dataset.path)).toEqual(['L[0].id', 'L[1].id'])
    }
    expect(screen.queryAllByTestId('patch-json-gap-L')).toHaveLength(0)
  })

  it('each level drawn in the order Rust sends: "10" before "2", as Vault keeps them', () => {
    const before: Json = { '10': 'a', '2': 'b', M: { '10': 'x', '2': 'y' } }
    const order = [{ at: [], keys: ['10', '2', 'M'] }, { at: ['M'], keys: ['10', '2'] }]
    draw({ before, after: { ...before, '2': 'c', M: { '10': 'x', '2': 'z' } }, beforeOrder: order, afterOrder: order })
    for (const side of ['L', 'R'] as const) expect(lines(side).map((el) => el.dataset.path)).toEqual(['', '10', '2', 'M', 'M.10', 'M.2', 'M', ''])
  })
})

describe('the vault_patch confirm card', () => {
  it('adds only (the owner\'s case): reason first, then 注意, two numbered secrets, new lines green on the right with a gap on the left', () => {
    const summary = fx('vault-patch-two')
    show(summary)
    expect(screen.getByTestId('ai-confirm').className).toContain('max-w-[1120px]')
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('改 2 个 Vault secret：新增 4 个值，不删除任何内容')
    expect(screen.getByTestId('ai-confirm-fact-object').textContent).toContain('FPMS-NT-V2 下 2 个')
    const reason = screen.getByTestId('ai-confirm-reason')
    expect(reason.textContent).toContain(REASON)
    outside(reason)
    // The reason is not repeated in 详情.
    expect(screen.queryByTestId('ai-confirm-reason-full')).toBeNull()
    const warning = screen.getAllByTestId('ai-confirm-warning')[0]!
    outside(warning)
    before(reason, warning)
    before(warning, cards()[0]!)
    expect(cards()).toHaveLength(2)
    expect(cards().map((c) => within(c).getByTestId('ai-confirm-secret-path').textContent)).toEqual(['FPMS-NT-V2/payment/uat', 'FPMS-NT-V2/payment/uat-lane-risk-guard-phase1'])
    expect(cards().map((c) => c.querySelector('h3')!.textContent!.slice(0, 1))).toEqual(['1', '2'])
    const [pay, lane] = cards() as [HTMLElement, HTMLElement]
    expect(within(pay).getByTestId('patch-json-head-L').textContent).toBe('现在 （Vault 里第 2 版）')
    expect(within(pay).getByTestId('patch-json-head-R').textContent).toBe('改后 （写入后第 3 版）')
    expect(within(lane).getByTestId('patch-json-head-R').textContent).toBe('改后 （写入后第 2 版）')
    for (const card of [pay, lane]) {
      const added = marked(card, 'R', 'added')
      expect(added.length).toBeGreaterThan(0)
      expect(within(card).getAllByTestId('patch-json-gap-L')).toHaveLength(added.length)
      expect(marked(card, 'L', 'changed')).toHaveLength(0)
      // Values in full: the broker list as the AI gave it.
      expect(added.some((el) => (el.textContent ?? '').includes('kafka-broker-1-vpc.mq-demo.example.internal:9092,kafka-broker-2'))).toBe(true)
    }
    // The other fields fold at their place, not in italics.
    const fold = within(pay).getAllByTestId('patch-json-fold')[0]!
    expect(fold.textContent).toMatch(/^▸… \d+ 个字段不变$/)
    expect(fold.className).not.toContain('italic')
    // It says it opens (REVIEW-owner-ui 3), and the heads stay in view while the secret scrolls (4).
    expect(fold.getAttribute('aria-expanded')).toBe('false')
    for (const side of ['L', 'R']) expect(within(pay).getByTestId(`patch-json-head-${side}`).className).toContain('sticky')
    expect(screen.getByTestId('ai-confirm-note').textContent).toBe(summary.readable!.note!.zh)
    // No source tag on the lines of a card (the 动作 cell keeps its own), and never 「线上」.
    for (const card of cards()) for (const words of ['From Penguin', 'Penguin 查到', 'AI 给的']) expect(card.textContent).not.toContain(words)
    expect(screen.getByTestId('ai-confirm').textContent).not.toContain('线上')
  })

  it('the after side is in Vault\'s order: the new KAFKA block sits where A to Z puts it', () => {
    show(fx('vault-patch-two'))
    const pay = cards()[0]!
    fireEvent.click(within(pay).getAllByTestId('patch-json-fold')[0]!)
    const keys = within(pay).getAllByTestId('patch-json-R').map((el) => el.dataset.path!).filter((p) => p !== '' && !p.includes('.'))
    expect(keys).toEqual([...keys].sort())
  })

  it('a fold opens on click and shows the lines it held', () => {
    show(fx('vault-patch-two'))
    const pay = cards()[0]!
    const count = within(pay).getAllByTestId('patch-json-R').length
    const folds = within(pay).getAllByTestId('patch-json-fold').length
    fireEvent.click(within(pay).getAllByTestId('patch-json-fold')[0]!)
    expect(within(pay).queryAllByTestId('patch-json-fold')).toHaveLength(folds - 1)
    expect(within(pay).getAllByTestId('patch-json-R').length).toBeGreaterThan(count)
  })

  it('adds into an existing object and changes a value: green new line, the changed value yellow on both sides with its words marked', () => {
    show(fx('vault-patch-existing'))
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('改 2 个 Vault secret：新增 3 个值、改 1 个值，不删除任何内容')
    const lane = cards()[1]!
    expect(marked(lane, 'R', 'added').map((el) => el.dataset.path)).toEqual(['KAFKA.RISK.BROKERS'])
    const [left] = marked(lane, 'L', 'changed')
    const [right] = marked(lane, 'R', 'changed')
    expect(left!.textContent).toContain('"risk_old_events_uat"')
    expect(right!.textContent).toContain('"risk_guard_events_uat"')
    expect(left!.querySelector('[data-char="changed"]')!.textContent).toBe('old')
    expect(right!.querySelector('[data-char="changed"]')!.textContent).toBe('guard')
    // The changed and added lines' enclosing block stays open.
    expect(within(lane).getAllByTestId('patch-json-R').some((el) => el.dataset.path === 'KAFKA.RISK' && (el.textContent ?? '').includes('{'))).toBe(true)
    expect(screen.getAllByTestId('ai-confirm-warning').map((el) => el.textContent)).toContain('注意有 1 个已有值会被改掉，旧值仍在上一版历史里')
  })

  it('one changed value: old and new in full, both sides marked', () => {
    show(fx('vault-patch'))
    expect(cards()).toHaveLength(1)
    expect(cards()[0]!.querySelector('h3')!.textContent).toBe('FPMS-NT-V2/auth/uat')
    expect(marked(cards()[0]!, 'L', 'changed')[0]!.textContent).toContain('"pg-old.example.net:5432"')
    expect(marked(cards()[0]!, 'R', 'changed')[0]!.textContent).toContain('"pg-new.example.net:5432"')
  })

  it('generated and copied values each get their own card, on the first screen, with the value in full and how it was made', () => {
    const summary = fx('vault-patch-generate')
    show(summary)
    const sources = screen.getAllByTestId('ai-confirm-section')
    expect(sources).toHaveLength(2)
    for (const el of sources) { outside(el); before(el, cards()[0]!) }
    expect(sources[0]!.textContent).toContain('Penguin 生成的新密钥 new_key')
    expect(sources[0]!.textContent).toContain('0123456789abcdef'.repeat(4))
    expect(within(sources[0]!).getByTestId('ai-confirm-section-note').textContent).toBe('32 字节，64 位小写十六进制，写入 1 处，AI 看不到')
    expect(sources[1]!.textContent).toContain('FPMS-NT-V2/shared/uat · WEBHOOK_TOKEN')
    expect(within(sources[1]!).getByTestId('ai-confirm-section-note').textContent).toBe('从第 1 版复制，写入 1 处，AI 看不到')
    // The values land in the secret's JSON too.
    expect(marked(cards()[0]!, 'R', 'added').some((el) => (el.textContent ?? '').includes('0123456789abcdef'.repeat(4)))).toBe(true)
    // Their rows are Penguin's (Rust), but the card's title says so: no tag on every row.
    for (const el of sources) expect(el.textContent).not.toContain('Penguin 查到')
    // 详情 does not draw the source cards a second time.
    expect(within(screen.getByTestId('ai-confirm-more')).queryAllByTestId('ai-confirm-section')).toHaveLength(0)
  })

  it('a whole number Vault would round: warned with both numbers, and the card shows the number Vault keeps', () => {
    show(fx('vault-patch-bigint'))
    const warning = screen.getAllByTestId('ai-confirm-warning').find((el) => (el.textContent ?? '').includes('NEXT_ID'))!
    outside(warning)
    expect(warning.textContent).toBe('注意NEXT_ID 的数字 9007199254740993 太大，Vault 会存成 9007199254740992')
    expect(marked(cards()[0]!, 'R', 'added')[0]!.textContent).toContain('9007199254740992')
  })

  it('JSON held as text, a value set to what it is, a hidden character: each one shown and said (REVIEW fixes)', () => {
    const summary = fx('vault-patch-text')
    show(summary)
    const card = cards()[0]!
    for (let left = 20; left > 0 && within(card).queryAllByTestId('patch-json-fold').length > 0; left -= 1) fireEvent.click(within(card).getAllByTestId('patch-json-fold')[0]!)
    // Opened in the text's own order (Vault keeps the text): zeta, alpha, then the new beta last (a block's opening and
    // closing lines share its path).
    const receivers = [...new Set(within(card).getAllByTestId('patch-json-R').map((el) => el.dataset.path!).filter((p) => /^REQUEST_SIGNING\.receivers\.[a-z]+$/.test(p)))]
    expect(receivers).toEqual(['REQUEST_SIGNING.receivers.zeta', 'REQUEST_SIGNING.receivers.alpha', 'REQUEST_SIGNING.receivers.beta'])
    expect(marked(card, 'R', 'added').map((el) => el.dataset.path)).toContain('REQUEST_SIGNING.receivers.beta')
    // Kept shut: the number as Vault keeps it, not rounded.
    expect(within(card).getAllByTestId('patch-json-R').find((el) => el.dataset.path === 'LIMITS')!.textContent).toContain('9007199254740993')
    // The set that writes what is there: shown and marked on both sides, and said.
    for (const side of ['L', 'R'] as const) expect(marked(card, side, 'changed').map((el) => el.dataset.path)).toEqual(['DB_HOST', 'LIMITS'])
    const notes = within(card).getAllByTestId('ai-confirm-secret-note').map((el) => el.textContent)
    expect(notes).toEqual(summary.readable!.cards![0]!.notes.map((n) => n.zh))
    expect(notes[0]).toBe('DB_HOST 写入的值和现在一样，Vault 仍会多出一版')
    // The key with a character that does not show is written out, and the popup says why.
    expect(within(card).getAllByTestId('patch-json-R').map((el) => el.dataset.path)).toContain('TRACE<U+200B>')
    expect(screen.getAllByTestId('ai-confirm-warning').some((el) => (el.textContent ?? '').includes('<U+200B>'))).toBe(true)
    // 详情 has no line about tags nobody carries here, and names its raw text for what it is (REVIEW-owner-ui 5).
    expect(screen.queryByTestId('ai-confirm-ai-supplied')).toBeNull()
    expect(screen.getByTestId('ai-confirm-raw').querySelector('summary')!.textContent).toBe('原始内容（AI 发来的参数，和这个 secret 现在与改后的全文）')
  })

  it('English: every line in English, no Chinese', () => {
    setLanguage('en')
    show(fx('vault-patch-existing'))
    const dialog = screen.getByTestId('ai-confirm')
    expect(screen.getByTestId('ai-confirm-title').textContent).toBe('Change 2 Vault secrets: add 3 values, change 1 value, remove nothing')
    expect(within(cards()[0]!).getByTestId('patch-json-head-L').textContent).toBe('Now (in Vault, version 2)')
    expect(within(cards()[0]!).getByTestId('patch-json-head-R').textContent).toBe('After (version 3 once written)')
    expect(within(cards()[0]!).getAllByTestId('patch-json-fold')[0]!.textContent).toMatch(/^▸… \d+ unchanged fields?$/)
    // The client's own words (its reason) are the only Chinese on the screen.
    expect((dialog.textContent ?? '').replace(REASON, '')).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('at 900x600 the body scrolls and says more is below until the end', () => {
    const sizes = { scrollHeight: 2400, clientHeight: 380 }
    const spies = (Object.keys(sizes) as Array<keyof typeof sizes>).map((key) => vi.spyOn(HTMLElement.prototype, key, 'get').mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === 'ai-confirm-body' ? sizes[key] : 0
    }))
    try {
      show(fx('vault-patch-two'))
      expect(screen.getByTestId('ai-confirm-more-below')).toBeTruthy()
      const body = screen.getByTestId('ai-confirm-body')
      body.scrollTop = 2400 - 380
      fireEvent.scroll(body)
      expect(screen.queryByTestId('ai-confirm-more-below')).toBeNull()
      // The buttons sit outside the scrolled body.
      expect(body.contains(screen.getByTestId('ai-confirm-allow'))).toBe(false)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})
