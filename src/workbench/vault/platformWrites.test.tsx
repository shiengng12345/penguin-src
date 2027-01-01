// A change through the platform (PLAN D11), as the quiet line the owner chose (2026-12-26, direction A): the 原因 of the
// Argo CD restart dialog (above its buttons) and of the Vault create review (in its title row), shown only where Rust's
// answer for the place (src/test/capability-fixtures, the file Rust writes from its own table) says the change goes
// through the platform; its count, the grey line with the rule and the amber ending; Rust's refusal of a reason said
// at the field; and the platform's answer, one row per target, from Rust's list. Rust's answers are the file Rust writes
// from its own answers (src-tauri/tests/fixtures/platform/changes/answers.json); every name is made up.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    tauri.calls.push({ cmd, args })
    return (await tauri.answer(cmd, args)) ?? (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
// How often the review compares the two sides and lays out their text (the real functions, counted).
const compared = vi.hoisted(() => ({ diff: 0, pretty: 0 }))
vi.mock('./vaultJson', async (real) => {
  const actual = await real<typeof import('./vaultJson')>()
  return {
    ...actual,
    fieldDiff: (...args: Parameters<typeof actual.fieldDiff>) => { compared.diff += 1; return actual.fieldDiff(...args) },
    pretty: (...args: Parameters<typeof actual.pretty>) => { compared.pretty += 1; return actual.pretty(...args) },
  }
})

import changes from '../../../src-tauri/tests/fixtures/platform/changes/answers.json'
import { PLACES } from '@/test/capability-fixtures'
import { dismissNotice, noticesNow } from '../components/page'
import { setLanguage } from '../lib/i18n'
import { en as EN } from '../lib/i18n/en'
import { zh as ZH } from '../lib/i18n/zh'
import { ArgoActionDialog } from './ArgoActions'
import { Caps } from './capabilities'
import type { ArgoTreeNode, Capabilities, OpsError } from './opsApi'
import type { PerTarget } from './ReasonField'
import { VaultReview } from './VaultReview'

const PLACE = { site: 'SA', env: 'QAT' }
const node = (kind: string, name: string): ArgoTreeNode => ({ uid: name, group: 'apps', kind, namespace: 'shop', name, health: 'Healthy', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null })
const DEPLOYMENT = node('Deployment', 'cart')
const argsOf = (cmd: string): Array<Record<string, unknown>> => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)
const said = (): string[] => noticesNow().map((notice) => notice.text)
const error = (code: string, en: string, retryable = false, details?: unknown): OpsError => ({ code, message_zh: `${code} 的话`, message_en: en, retryable, ...(details === undefined ? {} : { details }) })

// Rust's answers (ops/platform/write.rs), as Rust wrote them from its fake platform's answers.
const RUST = changes as unknown as Record<'partial' | 'refused' | 'unavailable' | 'unknown' | 'held' | 'reasonShort' | 'createUnknown', { error: OpsError & { details: { targets?: PerTarget[] } } }>
const REASON_SHORT = RUST.reasonShort.error
const HAS_SECRET = error('REASON_HAS_SECRET', 'The reason seems to hold a password, token or key: the platform keeps the reason in its audit log, so leave it out. Nothing was sent')
// The words Rust's list and sentence carry, in the language shown.
const LINE = "Through the platform: kept in the platform's audit log. At least 5 characters"
// The same change given another reason while the first answer is not known (a dialog opened again): not sent; Rust
// says which reason goes (`resendsFirst`, `reason`).
const HELD = RUST.held.error
const FIRST = (HELD.details as { reason: string }).reason

beforeEach(() => {
  tauri.calls = []
  tauri.answer = () => undefined
  dismissNotice()
})
afterEach(() => { cleanup(); setLanguage('en') })

describe('the Argo CD restart dialog', () => {
  const dialog = (caps: Capabilities | null, of = DEPLOYMENT, action: 'restart' | 'sync' | 'restart_pod' = 'restart') => {
    const done = vi.fn()
    render(<Caps.Provider value={caps}><ArgoActionDialog place={PLACE} app="shop" action={action} node={of} onClose={() => undefined} onDone={done} /></Caps.Provider>)
    return done
  }
  const reason = (): HTMLElement => screen.getByTestId('argo-action-reason')
  const input = (): HTMLTextAreaElement => screen.getByTestId('argo-action-reason-input') as HTMLTextAreaElement
  const count = (): HTMLElement => screen.getByTestId('argo-action-reason-count')
  const say = (): HTMLElement => screen.getByTestId('argo-action-reason-say')
  const type = (text: string): void => { fireEvent.change(input(), { target: { value: text } }) }
  const press = async (): Promise<void> => { await act(async () => { fireEvent.click(screen.getByTestId('argo-action-confirm')) }) }
  const answering = (answer: unknown): void => { tauri.answer = (cmd) => { if (cmd === 'argocd_restart') throw answer } }

  it('a restart that goes directly has no 原因 and sends none', async () => {
    for (const caps of [PLACES.direct, null]) {
      const done = dialog(caps)
      expect(screen.queryByTestId('argo-action-reason')).toBeNull()
      expect(screen.queryByTestId('argo-action-reason-say')).toBeNull()
      await press()
      expect(done).toHaveBeenCalledTimes(1)
      cleanup()
    }
    expect(argsOf('argocd_restart').map((args) => 'reason' in args)).toEqual([false, false])
  })

  it('where a Deployment restarts through the platform its 原因 is one quiet line: the grey line says the rule from the start, too short only adds an amber ending, and the button stays', () => {
    dialog(PLACES.platformOnly)
    expect(within(reason()).getByText(EN['ops.reason.label'])).toBeInTheDocument()
    // Empty: no hint text in the field, the count in grey, the rule already said; no mistake yet.
    expect(input().hasAttribute('placeholder')).toBe(false)
    expect(input().value).toBe('')
    expect(count().textContent).toBe('0/500')
    expect(count()).toHaveClass('text-muted-foreground')
    expect(say().textContent).toBe(LINE)
    expect(say()).toHaveClass('text-muted-foreground')
    expect(say()).not.toHaveClass('text-pretty')
    expect(screen.queryByTestId('argo-action-reason-missing')).toBeNull()
    expect(screen.getByTestId('argo-action-confirm')).toBeEnabled()
    // Short: the same line, an amber ending; the count amber too. The button is still there and pressable.
    type('  abc  ')
    expect(count().textContent).toBe('3/500')
    expect(count()).toHaveClass('text-[var(--pg-ly-amber)]')
    expect(say().textContent).toBe(`${LINE}, 2 more`)
    expect(screen.getByTestId('argo-action-reason-missing')).toHaveClass('whitespace-nowrap', 'text-[var(--pg-ly-amber)]')
    // The rule and its ending wrap as one, as the approved frame.
    const unit = screen.getByTestId('argo-action-reason-missing').parentElement!
    expect([unit.textContent, unit.className]).toEqual(['At least 5 characters, 2 more', 'whitespace-nowrap'])
    expect(screen.getByTestId('argo-action-confirm')).toBeEnabled()
    // Counted as the platform counts them: Unicode characters, not the browser's UTF-16 units.
    type('😀😀😀😀')
    expect(count().textContent).toBe('4/500')
    // Long enough: the ending goes, the line is as it was.
    type('配置更新后重启')
    expect(count().textContent).toBe('7/500')
    expect(count()).toHaveClass('text-muted-foreground')
    expect(say().textContent).toBe(LINE)
    expect(screen.queryByTestId('argo-action-reason-missing')).toBeNull()
  })

  it('the field is one line that grows to three and then scrolls, takes at most Rust\'s 500 characters, and its words never run under the count', () => {
    // The field's and the count's sizes are watched: measured when they change, not per key.
    const watched = new Map<Element, () => void>()
    vi.stubGlobal('ResizeObserver', class { run: () => void; constructor(run: () => void) { this.run = run } observe(element: Element) { watched.set(element, this.run) } unobserve() {} disconnect() {} })
    dialog(PLACES.platformOnly)
    vi.unstubAllGlobals()
    expect(input().getAttribute('rows')).toBe('1')
    expect(input()).toHaveClass('resize-none', 'max-h-[54px]', 'max-md:max-h-[66px]', '[scrollbar-gutter:stable]', '[&::-webkit-scrollbar-thumb]:bg-[var(--pg-ly-thumb)]')
    expect(input().maxLength).toBe(500)
    expect(watched.get(input())).toBe(watched.get(count()))
    // The box around it is the field: a click on its padding types in it.
    fireEvent.click(input().parentElement!)
    expect(document.activeElement).toBe(input())
    // The browser's measures: what the words need (`need`, as tall as the field is when it has no height), the field's
    // width, the scroll bar's lane (6 px), where it is scrolled to; each read of what they need noted with the height
    // the field had then ('auto' = measured again from no height).
    let [need, width, top] = [36, 300, 0]
    const reads: string[] = []
    let countRead = 0
    Object.defineProperty(count(), 'offsetWidth', { get: () => { countRead += 1; return 46 } })
    Object.defineProperties(input(), {
      scrollHeight: { get: () => { reads.push(input().style.height); return Math.max(need, input().style.height === 'auto' ? 0 : parseFloat(input().style.height) || 18) } },
      clientHeight: { get: () => (input().style.height === 'auto' ? 18 : Math.min(parseFloat(input().style.height) || 18, 54)) },
      offsetWidth: { get: () => width },
      clientWidth: { get: () => width - 6 },
      scrollTop: { get: () => top, set: (to: number) => { top = to } },
    })
    // Its cap, three lines (the class's max-height; jsdom reads no class).
    const style = window.getComputedStyle
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) => (element === input() ? { maxHeight: '54px' } as CSSStyleDeclaration : style.call(window, element, pseudo)))
    const room = (): void => { act(() => watched.get(input())!()) }
    // The room first: the words 10 px off the count, the lane counted; measured from no height.
    room()
    expect([input().style.paddingRight, input().style.height, reads]).toEqual(['60px', '36px', ['', 'auto']])
    // Words put in that still fit: one read, no new height, never from no height; the count is not measured again.
    reads.length = 0
    type('配置更新后滚动重启 cart')
    expect([input().style.height, reads]).toEqual(['36px', ['36px']])
    // A line more: grown to it.
    need = 54
    reads.length = 0
    type('配置更新后滚动重启 cart，让新的环境变量生效。这次改了下单超时和重试次数')
    expect([input().style.height, reads]).toEqual(['54px', ['36px', '36px']])
    // Words taken away (or replaced): measured again from no height, and it shrinks.
    need = 18
    reads.length = 0
    type('配置更新后滚动重启')
    expect([input().style.height, reads]).toEqual(['18px', ['auto']])
    type('另一段原因，整段换掉')
    expect(reads.slice(-1)).toEqual(['auto'])
    // Only its height changed (its own growing): nothing measured. Its width changed (a window resized): measured again.
    reads.length = 0
    room()
    expect(reads).toEqual([])
    width = 220
    need = 36
    room()
    expect([input().style.height, reads]).toEqual(['36px', ['18px', 'auto']])
    expect(countRead).toBe(3)
    // Scrolled to the end of a long reason, it stays at the end when the room changes; scrolled up to read, it stays.
    // At its cap it scrolls: the height stays the cap, also while words are put in.
    need = 90
    top = 54
    width = 300
    room()
    expect([input().style.height, top]).toEqual(['54px', 90])
    need = 108
    type('另一段原因，整段换掉，还有更多的字')
    expect(input().style.height).toBe('54px')
    top = 10
    width = 260
    room()
    expect(top).toBe(10)
    // 500 characters: the count says so in grey; nothing is missing.
    type('因'.repeat(500))
    expect(count().textContent).toBe('500/500')
    expect(count()).toHaveClass('text-muted-foreground')
    expect(say().textContent).toBe(LINE)
  })

  it('the field sits above the buttons, the grey line beside them', () => {
    dialog(PLACES.platformOnly)
    const footer = screen.getByRole('dialog').querySelector('footer')!
    expect(footer).toContainElement(reason())
    expect(footer).toContainElement(say())
    const confirm = screen.getByTestId('argo-action-confirm')
    expect(reason().compareDocumentPosition(say()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(say().compareDocumentPosition(confirm) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(input().getAttribute('aria-describedby')).toBe(say().id)
  })

  it('only the restart asks it, only of the kinds the platform restarts: another kind, a sync or a pod restart goes directly', () => {
    for (const [caps, of, action] of [[PLACES.both, node('StatefulSet', 'db'), 'restart'], [PLACES.both, DEPLOYMENT, 'sync'], [PLACES.both, node('Pod', 'cart-1'), 'restart_pod']] as const) {
      dialog(caps, of, action)
      expect(screen.queryByTestId('argo-action-reason')).toBeNull()
      cleanup()
    }
    // With a direct connection saved, a Deployment's restart still goes through the platform, as Rust says.
    dialog(PLACES.both)
    expect(screen.getByTestId('argo-action-reason')).toBeInTheDocument()
  })

  it('sends the reason typed, and a restart done closes with the usual word', async () => {
    const done = dialog(PLACES.platformOnly)
    type('配置更新后重启 cart')
    await press()
    expect(argsOf('argocd_restart')).toEqual([{ site: 'SA', env: 'QAT', app: 'shop', group: 'apps', kind: 'Deployment', version: 'v1', resource: 'cart', namespace: 'shop', reason: '配置更新后重启 cart' }])
    expect(done).toHaveBeenCalledTimes(1)
    expect(said()).toEqual([EN['ops.argo.act.done_restart']])
  })

  it('pressed while too short, Rust\'s refusal turns the field amber and the line says how many are missing and that nothing restarted; the focus goes back to the field; typing again drops it', async () => {
    answering(REASON_SHORT)
    const done = dialog(PLACES.platformOnly)
    // A zero-width space the page counts and Rust leaves out.
    type('ab\u200B')
    expect(count().textContent).toBe('3/500')
    await press()
    // Rust's numbers: min 5, length 2, in the ending and the count alike.
    expect(screen.getByTestId('argo-action-reason-missing').textContent).toBe('3 more, not restarted yet')
    expect(count().textContent).toBe('2/500')
    expect(say().textContent).toBe(`${LINE}, 3 more, not restarted yet`)
    // Pressed, the longer ending may take a line of its own.
    expect(screen.getByTestId('argo-action-reason-missing').parentElement).toBe(say())
    expect(input().parentElement!.className).toContain('border-[var(--pg-ly-amber)]')
    expect(input().hasAttribute('aria-invalid')).toBe(false)
    expect(document.activeElement).toBe(input())
    expect(screen.queryByTestId('argo-action-problem')).toBeNull()
    expect(said()).toEqual([])
    expect(done).not.toHaveBeenCalled()
    type('abc')
    expect(say().textContent).toBe(`${LINE}, 2 more`)
    expect(input().parentElement!.className).not.toContain('border-[var(--pg-ly-amber)]')
  })

  it('any other refusal of the reason is Rust\'s sentence in red in place of the line, not a problem of the restart, until the reason is typed again', async () => {
    // A secret in it, and Rust's REASON_REQUIRED for a reason too long (the field takes no more than 500, so only Rust's count can say it).
    const tooLong = error('REASON_REQUIRED', 'A change through the platform needs a reason of 5 to 500 characters; this one has 503. Nothing was sent', false, { min: 5, max: 500, length: 503 })
    for (const refusal of [HAS_SECRET, tooLong]) {
      answering(refusal)
      const done = dialog(PLACES.platformOnly)
      type('token pa_test_0000')
      await press()
      expect(say().textContent).toBe(refusal.message_en)
      expect(say()).toHaveClass('text-[var(--pg-ly-bad-ink)]')
      expect(input().getAttribute('aria-invalid')).toBe('true')
      expect(input().parentElement).toHaveClass('border-destructive')
      expect(document.activeElement).toBe(input())
      expect(screen.queryByTestId('argo-action-reason-missing')).toBeNull()
      expect(said()).toEqual([])
      expect(done).not.toHaveBeenCalled()
      type('token left out now')
      expect(input().hasAttribute('aria-invalid')).toBe(false)
      expect(say().textContent).toBe(LINE)
      cleanup()
    }
  })

  it('the platform did not make it: Rust\'s sentence over one row per target, the refusal\'s why in red under its name and kind; the dialog stays, the reason as typed', async () => {
    for (const answer of [RUST.unavailable.error, RUST.refused.error]) {
      answering(answer)
      const done = dialog(PLACES.platformOnly)
      type('配置更新后重启')
      await press()
      const problem = await screen.findByTestId('argo-action-problem')
      expect(problem.getAttribute('role')).toBe('alert')
      expect(problem.querySelector('p')!.textContent).toBe('The platform did not make the change')
      const [row] = within(problem).getAllByRole('listitem')
      const target = answer.details.targets![0]!
      expect(within(problem).getAllByRole('listitem')).toHaveLength(1)
      expect(row!.getAttribute('data-outcome')).toBe('refused')
      expect(row!.textContent).toBe(`${target.name}${target.kind}${target.en}`)
      // A sentence of its own under the name: Rust's words start small (they were parts of a sentence), shown with a capital.
      expect(within(row!).getByText(target.en)).toHaveClass('text-[var(--pg-ly-bad-ink)]', 'first-letter:uppercase')
      expect(row!.querySelector('[aria-hidden="true"]')).toHaveClass('text-destructive')
      // In the dialog, above the field, which stays as typed and free to change (the answer is known).
      expect(problem.compareDocumentPosition(reason()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
      expect([input().value, input().readOnly]).toEqual(['配置更新后重启', false])
      expect(say().textContent).toBe(LINE)
      expect(said()).toEqual([])
      expect(done).not.toHaveBeenCalled()
      cleanup()
    }
  })

  it('the platform made part of it: done in grey at the right of its row, the one not done with its why; pressed again, the answer goes while the next is awaited', async () => {
    answering(RUST.partial.error)
    dialog(PLACES.platformOnly)
    type('配置更新后重启')
    await press()
    const problem = await screen.findByTestId('argo-action-problem')
    expect(problem.querySelector('p')!.textContent).toBe('The platform made only part of the change: 1 done, 1 not done')
    const rows = within(problem).getAllByRole('listitem')
    expect(rows.map((row) => [row.getAttribute('data-outcome'), row.textContent])).toEqual([
      ['done', 'shop-workerDeploymentdone'],
      ['refused', 'does-not-existDeploymentArgo CD has no such resource in this app; check the app, kind, name and namespace'],
    ])
    expect(within(rows[0]!).getByText('done')).toHaveClass('whitespace-nowrap', 'text-muted-foreground')
    expect(rows[0]!.querySelector('[aria-hidden="true"]')).toHaveClass('text-success')
    tauri.answer = () => new Promise(() => undefined)
    await press()
    expect(screen.queryByTestId('argo-action-problem')).toBeNull()
  })

  it('the platform could not tell: its row says so in grey, and the next press sends the first reason again, so the field cannot be changed and the line says why; any other answer is said as every problem', async () => {
    const BUSY = error('BUSY', 'The same change is still running on the platform; check again later', true, { resendsFirst: true, reason: '配置更新后重启' })
    for (const answer of [RUST.unknown.error, BUSY]) {
      answering(answer)
      dialog(PLACES.platformOnly)
      type('配置更新后重启')
      await press()
      const problem = await screen.findByTestId('argo-action-problem')
      expect(problem.textContent).toContain(answer.message_en)
      const rows = within(problem).queryAllByRole('listitem')
      if (answer === BUSY) expect(rows).toHaveLength(0)
      else {
        expect(rows.map((row) => row.getAttribute('data-outcome'))).toEqual(['unknown'])
        expect(within(rows[0]!).getByText('the platform did not say whether it happened')).toHaveClass('text-muted-foreground')
        expect(rows[0]!.querySelector('[aria-hidden="true"]')).toHaveClass('text-warning')
      }
      // Rust's first reason, read only.
      expect([input().value, input().readOnly]).toEqual([(answer.details as { reason: string }).reason, true])
      expect(say().textContent).toBe(EN['ops.reason.held'])
      tauri.answer = () => new Promise(() => undefined)
      await press()
      expect(input().readOnly).toBe(true)
      cleanup()
    }
  })

  it('opened again while the first answer is not known: the first reason, Rust\'s, shows read only in place of the one typed, and the next press sends it', async () => {
    answering(HELD)
    dialog(PLACES.platformOnly)
    type('another reason typed now')
    await press()
    expect((await screen.findByTestId('argo-action-problem')).textContent).toContain(HELD.message_en)
    expect([input().value, input().readOnly]).toEqual([FIRST, true])
    expect(input().parentElement).toHaveClass('bg-muted')
    expect(say().textContent).toBe(EN['ops.reason.held'])
    tauri.answer = () => new Promise(() => undefined)
    await press()
    expect(argsOf('argocd_restart').map((args) => args.reason)).toEqual(['another reason typed now', FIRST])
    expect(input().readOnly).toBe(true)
  })

  it('a restart that goes directly still says its failure as every Argo CD action does', async () => {
    answering(RUST.refused.error)
    dialog(PLACES.direct)
    await press()
    expect(said()).toEqual([RUST.refused.error.message_en])
    expect(screen.queryByTestId('argo-action-problem')).toBeNull()
  })

  it('in Chinese', async () => {
    setLanguage('zh')
    answering(RUST.partial.error)
    dialog(PLACES.platformOnly)
    expect(within(reason()).getByText('原因')).toBeInTheDocument()
    expect(count().textContent).toBe('0/500')
    expect(say().textContent).toBe('经过平台：会记进平台的审计记录，至少 5 个字')
    expect(say()).toHaveClass('text-pretty')
    type('重启')
    expect(say().textContent).toBe('经过平台：会记进平台的审计记录，至少 5 个字，还差 3 个')
    type('配置更新后重启')
    await press()
    const rows = within(await screen.findByTestId('argo-action-problem')).getAllByRole('listitem')
    expect(rows.map((row) => row.textContent)).toEqual(['shop-workerDeployment做成了', 'does-not-existDeploymentArgo CD 的这个应用里没有它，请核对应用、类型、名字和命名空间'])
    expect(screen.getByTestId('argo-action-problem').querySelector('p')!.textContent).toBe('平台只做成了一部分：1 个做成了，1 个没有做成')
    cleanup()
    answering(REASON_SHORT)
    dialog(PLACES.platformOnly)
    type('重启')
    await press()
    expect(say().textContent).toBe('经过平台：会记进平台的审计记录，至少 5 个字，还差 3 个，还没重启')
    expect(ZH['ops.reason.held'].startsWith('经过平台')).toBe(true)
  })
})

describe('the Vault review of a new secret', () => {
  const review = (caps: Capabilities | null, patch: { before?: Record<string, unknown> | null; baseVersion?: number; path?: string } = {}) => {
    const saved = vi.fn()
    render(<VaultReview place={PLACE} caps={caps} mount="kv" path={patch.path ?? 'shop/new'} before={patch.before ?? null} after={{ A: 'mine' }} baseVersion={patch.baseVersion ?? 0}
      onSaved={saved} onBack={() => undefined} onDiscard={() => undefined} />)
    return saved
  }
  const input = (): HTMLTextAreaElement => screen.getByTestId('vault-review-reason-input') as HTMLTextAreaElement
  const say = (): HTMLElement => screen.getByTestId('vault-review-reason-say')
  const type = (text: string): void => { fireEvent.change(input(), { target: { value: text } }) }
  const save = async (): Promise<void> => { await act(async () => { fireEvent.click(screen.getByTestId('vault-save')) }) }

  it('a new secret through the platform asks its 原因 in the title row: title, the field with 创建 beside it, then 继续编辑 and 放弃; sent with cas 0', async () => {
    tauri.answer = (cmd) => (cmd === 'vault_write' ? { version: 1 } : undefined)
    const saved = review(PLACES.platformOnly)
    const head = screen.getByTestId('vault-review-head')
    const order = [screen.getByRole('heading', { name: EN['ops.vault.review_title'] }), screen.getByTestId('vault-review-reason'), screen.getByTestId('vault-save'),
      screen.getByRole('button', { name: EN['ops.vault.keep_editing'] }), screen.getByRole('button', { name: EN['ops.vault.discard'] })]
    for (const [k, one] of order.entries()) {
      expect(head).toContainElement(one)
      if (k > 0) expect(order[k - 1]!.compareDocumentPosition(one) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
    // The wide row needs about 900 px of sheet in English: the narrow one holds below lg.
    expect(head.className).toContain('lg:grid-cols-[fit-content(440px)_minmax(0,1fr)_minmax(280px,500px)_repeat(4,auto)]')
    expect([head, ...head.querySelectorAll('*')].filter((element) => /(^|\s)md:/.test(element.getAttribute('class') ?? ''))).toEqual([])
    expect(input().parentElement).not.toHaveClass('bg-muted')
    // The grey line under the field, in the same box.
    expect(screen.getByTestId('vault-review-reason')).toContainElement(say())
    expect(screen.getByTestId('vault-review-reason-count').textContent).toBe('0/500')
    expect(say().textContent).toBe(LINE)
    type('新服务上线要的配置')
    expect(say().textContent).toBe(LINE)
    await save()
    expect(argsOf('vault_write')).toEqual([{ site: 'SA', env: 'QAT', mount: 'kv', path: 'shop/new', data: { A: 'mine' }, cas: 0, reason: '新服务上线要的配置' }])
    expect(saved).toHaveBeenCalledWith(1)
  })

  it('a path of ordinary names breaks only after a "/", never inside a name, in either title row', () => {
    const path = 'payment/merchant-settlement/regional-apac/new-service-credentials'
    for (const caps of [PLACES.platformOnly, PLACES.direct]) {
      review(caps, { path })
      const where = screen.getByText((_, element) => element?.tagName === 'P' && element.textContent === `SA, QAT, kv/${path}`)
      // One unbreakable box per name, its "/" kept with it (so a line never starts with a "/").
      const boxes = [...where.querySelectorAll(':scope > span')]
      expect(boxes.map((part) => part.textContent)).toEqual(['kv/', ...path.split('/').map((name, k, all) => (k < all.length - 1 ? `${name}/` : name))])
      for (const part of boxes) expect(part).toHaveClass('whitespace-nowrap')
      expect(where.querySelectorAll('wbr')).toHaveLength(4)
      cleanup()
    }
  })

  it('only a name over 48 characters may break inside itself, so it never pushes 放弃 past the title row; 48 or fewer stay whole (RECHECK N1, RECHECK-2 S1/N2)', () => {
    const long = 'payment-gateway-merchant-settlement-reconciliation-callback-apac'
    const kept = 'PaymentGatewayMerchantSettlementReconciliationCa'
    expect(kept).toHaveLength(48)
    review(PLACES.platformOnly, { path: `${kept}/${long}/new` })
    const where = screen.getByText((_, element) => element?.tagName === 'P' && element.textContent === `SA, QAT, kv/${kept}/${long}/new`)
    const boxes = where.querySelectorAll(':scope > span')
    expect(boxes[1]).toHaveClass('whitespace-nowrap')
    expect(boxes[1]!.textContent).toBe(`${kept}/`)
    expect(boxes[2]).toHaveClass('inline-block', 'max-w-full', '[overflow-wrap:anywhere]')
    expect(boxes[2]).not.toHaveClass('whitespace-nowrap')
    expect(boxes[2]!.textContent).toBe(`${long}/`)
    // Its last character and its "/" cannot part, so a "/" never stands alone on a line.
    const tail = boxes[2]!.querySelector(':scope > span')!
    expect(tail).toHaveClass('whitespace-nowrap')
    expect(tail.textContent).toBe('c/')
  })

  it('a save that goes directly has no 原因 and sends none, its title row as before: a new secret reached directly, or any save over a version', async () => {
    tauri.answer = (cmd) => (cmd === 'vault_write' ? { version: 4 } : undefined)
    for (const [caps, patch] of [[PLACES.direct, {}], [null, {}], [PLACES.both, { before: { A: 'theirs' }, baseVersion: 3 }]] as const) {
      review(caps, patch)
      expect(screen.queryByTestId('vault-review-reason')).toBeNull()
      expect(screen.queryByTestId('vault-review-head')).toBeNull()
      await save()
      cleanup()
    }
    expect(argsOf('vault_write').map((args) => 'reason' in args)).toEqual([false, false, false])
  })

  it('typing the reason does not compare the two sides again or lay out their text again', () => {
    review(PLACES.platformOnly)
    const at = { ...compared }
    for (const text of ['n', 'ne', 'new', 'new s', 'new se']) type(text)
    expect(input().value).toBe('new se')
    expect(compared).toEqual(at)
  })

  it('pressed while too short: the field amber, the line says how many are missing and that nothing was created, the focus back in it; not a problem of the save', async () => {
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw REASON_SHORT }
    review(PLACES.platformOnly)
    type('ab')
    await save()
    expect(say().textContent).toBe(`${LINE}, 3 more, not created yet`)
    expect(input().parentElement!.className).toContain('border-[var(--pg-ly-amber)]')
    expect(screen.getByTestId('vault-review-reason-count')).toHaveClass('text-[var(--pg-ly-amber)]')
    expect(document.activeElement).toBe(input())
    expect(screen.queryByRole('alert')).toBeNull()
    type('ab and more')
    expect(say().textContent).toBe(LINE)
  })

  it('Rust\'s refusal of a secret in the reason is its sentence in red at the field', async () => {
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw HAS_SECRET }
    review(PLACES.platformOnly)
    type('token pa_test_0000')
    await save()
    expect(say().textContent).toBe(HAS_SECRET.message_en)
    expect(input().getAttribute('aria-invalid')).toBe('true')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a new secret that is there where no direct connection is added: Rust\'s one sentence, with nothing to compare again', async () => {
    const none = error('NO_DIRECT', 'A secret is already at this path (version 2); nothing was written. Through the platform Penguin only creates secrets, changing one needs a direct connection, and no direct connection is added here')
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw none }
    const saved = review(PLACES.platformOnly)
    type('新服务上线要的配置')
    await save()
    const problem = await screen.findByRole('alert')
    expect(problem.textContent).toContain(none.message_en)
    expect(within(problem).queryByRole('listitem')).toBeNull()
    expect(within(problem).queryByRole('button', { name: EN['ops.common.retry'] })).toBeNull()
    expect(screen.queryByTestId('vault-conflict')).toBeNull()
    expect(saved).not.toHaveBeenCalled()
  })

  it('an answer the platform could not tell: its row is the secret\'s path, with no kind; the reason held read only, the line says why, 创建 still there', async () => {
    const UNKNOWN = RUST.createUnknown.error
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw UNKNOWN }
    const saved = review(PLACES.platformOnly)
    type('新服务上线要的配置')
    await save()
    const problem = await screen.findByRole('alert')
    expect(problem.querySelector('p')!.textContent).toBe(UNKNOWN.message_en)
    const rows = within(problem).getAllByRole('listitem')
    expect(rows.map((row) => [row.getAttribute('data-outcome'), row.textContent])).toEqual([['unknown', 'team/app-config-newthe platform did not say whether it happened']])
    expect([input().value, input().readOnly]).toEqual([(UNKNOWN.details as { reason: string }).reason, true])
    expect(say().textContent).toBe(EN['ops.reason.held'])
    expect(screen.getByTestId('vault-save')).toBeEnabled()
    expect(saved).not.toHaveBeenCalled()
  })

  it('opened again while the first answer is not known: the first reason, Rust\'s, shows read only, also while the next save goes', async () => {
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw HELD }
    review(PLACES.platformOnly)
    type('另一个原因，现在写的')
    await save()
    expect((await screen.findByRole('alert')).textContent).toContain(HELD.message_en)
    expect([input().value, input().readOnly]).toEqual([FIRST, true])
    tauri.answer = () => new Promise(() => undefined)
    await save()
    expect(argsOf('vault_write').map((args) => args.reason)).toEqual(['另一个原因，现在写的', FIRST])
    expect(input().readOnly).toBe(true)
  })

  it('a new secret that turned out to be there is compared again, and its save over that version goes directly without a 原因', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'vault_write') {
        if (a.cas === 0) throw error('CONFLICT', 'A secret is already at this path (version 2); nothing was written. Read it again, review and save')
        return { version: 3 }
      }
      if (cmd === 'vault_read') return { path: 'shop/new', data: { A: 'theirs' }, version: 2, createdTime: null, deleted: false, destroyed: false }
      return undefined
    }
    const saved = review(PLACES.both)
    type('新服务上线要的配置')
    await save()
    fireEvent.click(within(await screen.findByTestId('vault-conflict')).getByRole('button'))
    await waitFor(() => expect(screen.queryByTestId('vault-review-reason')).toBeNull())
    expect(screen.getByTestId('vault-cas-note').textContent).toBe(EN['ops.vault.cas_note'].replace('{n}', '2'))
    await save()
    expect(argsOf('vault_write').map((args) => [args.cas, 'reason' in args])).toEqual([[0, true], [2, false]])
    expect(saved).toHaveBeenCalledWith(3)
  })

  it('in Chinese: the line, and 创建 not done', async () => {
    setLanguage('zh')
    tauri.answer = (cmd) => { if (cmd === 'vault_write') throw REASON_SHORT }
    review(PLACES.platformOnly)
    expect(screen.getByText((_, element) => element?.tagName === 'P' && element.textContent === 'SA，QAT，kv/shop/new')).toBeInTheDocument()
    expect(say().textContent).toBe('经过平台：会记进平台的审计记录，至少 5 个字')
    type('更新')
    await save()
    expect(say().textContent).toBe('经过平台：会记进平台的审计记录，至少 5 个字，还差 3 个，还没创建')
  })
})
