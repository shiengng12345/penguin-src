// 用同样参数再跑 on the Jenkins page: the row's 再跑 and the console's button, the popup checked against the job as it
// is now, 先改一下 (the build form filled with that build's values), and the build it starts, told by its queue item.
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
  heard: new Map<string, (event: { payload: unknown }) => void>(),
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: unknown }) => void) => { tauri.heard.set(name, handler); return () => { tauri.heard.delete(name) } }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { dismissNotice, noticesNow } from '../components/page'
import { en as EN } from '../lib/i18n/en'
import { JenkinsPane } from './JenkinsPane'
import type { JenkinsBuild, JenkinsJob, JenkinsJobDetail, JenkinsParam, JenkinsRerunRow, OpsError } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'

const JOB = 'TEAM/deploy'
const JENKINS = 'https://jenkins.example.invalid'
/** An English line with its slots filled in. */
const say = (key: keyof typeof EN, slots: Record<string, string | number> = {}): string => EN[key].replace(/\{(\w+)\}/g, (_, name: string) => String(slots[name]))
const opsError = (code: string, en: string, details?: unknown): OpsError => ({ code, message_zh: en, message_en: en, retryable: false, ...(details === undefined ? {} : { details }) })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)
const TREE: JenkinsJob[] = [{ name: 'TEAM', fullName: 'TEAM', kind: 'folder', status: 'unknown', depth: 0 }, { name: 'deploy', fullName: JOB, kind: 'job', status: 'success', depth: 1 }]
const param = (name: string, patch: Partial<JenkinsParam> = {}): JenkinsParam => ({ name, kind: 'StringParameterDefinition', description: '', default: '', choices: [], multiple: false, ...patch })
const build = (number: number, patch: Partial<JenkinsBuild> = {}): JenkinsBuild => ({ number, result: 'SUCCESS', building: false, timestamp: Date.now() - (1000 - number) * 1000, durationMs: 60_000, by: 'someone', parameters: {}, ...patch })
const detail = (builds: JenkinsBuild[], patch: Partial<JenkinsJobDetail> = {}): JenkinsJobDetail => ({ fullName: JOB, buildable: true, lastParameters: {}, parameters: [], builds, ...patch })
const same = (name: string, v: string): JenkinsRerunRow => ({ name, state: 'same', old: v, send: v })
/** An answer held until the test lets it go. */
function held<T>(): { promise: Promise<T>; give(value: T): void; refuse(error: unknown): void } {
  let give: (value: T) => void = () => undefined
  let refuse: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => { give = resolve; refuse = reject })
  return { promise, give, refuse }
}

// The job as the page reads it (NAMESPACE's list not read yet), and build #15 as Jenkins gives it back.
const PARAMS = [param('BRANCH'), param('VERSION', { required: true }), param('DEPLOY_PASSWORD', { kind: 'PasswordParameterDefinition' }),
  param('NAMESPACE', { kind: 'CascadeChoiceParameter', default: null, multiple: null, control: 'unknown' }), param('IMAGE_TAG', { kind: 'DynamicReferenceParameter', control: 'hidden', default: 'img-abc' })]
const B15 = build(15, { parameters: { BRANCH: 'main', VERSION: '1.0', NAMESPACE: 'lane-a', IMAGE_TAG: 'img-abc' } })
const ALL_SAME = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), same('NAMESPACE', 'lane-a')] }
/** What Rust gives an AI (and every caller of `run`) for a hidden or password value. */
const MASKED = '隐藏参数，值不给 AI'

/** The page's Jenkins: the job and its builds (`list()`, read each time), the check of a rerun (`check`), 开始's answer (`start`). */
function serve(opts: { job?: Partial<JenkinsJobDetail>; list?: () => JenkinsBuild[]; check?: (asked: Record<string, unknown>) => unknown; start?: (asked: Record<string, unknown>) => unknown } = {}): void {
  tauri.answer = (cmd, args) => {
    const asked = args.args as Record<string, unknown>
    if (cmd === 'jenkins_list_jobs') return TREE.map((row) => ({ ...row }))
    if (cmd === 'jenkins_builds') {
      const job = detail((opts.list ?? (() => [B15]))(), { parameters: PARAMS, ...opts.job })
      if (asked.rerun_of === undefined) return job
      return opts.check ? opts.check(asked) : { ...job, rerun: ALL_SAME }
    }
    if (cmd === 'jenkins_trigger') return opts.start ? opts.start(asked) : { queueId: 77, job: JOB, fromBuild: asked.from_build, notCopied: [], changed: [] }
    if (cmd === 'jenkins_console') return { text: 'done\n', next: 5, more: false }
    return undefined
  }
}

const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const buildRows = (): HTMLElement[] => screen.queryAllByTestId('jenkins-build-row')
const buildRow = (n: number): HTMLElement => buildRows().find((row) => row.getAttribute('aria-label')?.startsWith(`#${n} `))!
const rerunOn = (n: number): HTMLButtonElement | null => buildRow(n).parentElement!.querySelector<HTMLButtonElement>('[data-testid="jenkins-rerun-row"]')
const rows = (): HTMLElement[] => screen.queryAllByTestId('jenkins-rerun-param')
const row = (name: string): HTMLElement => rows().find((one) => one.dataset.name === name)!
const states = (): string[][] => rows().map((one) => [one.dataset.name!, one.dataset.state!])
const reason = (name: string): string | null => row(name).children[2]?.textContent ?? null
const startButton = (): HTMLButtonElement => screen.getByTestId('jenkins-rerun-start') as HTMLButtonElement
const editButton = (): HTMLButtonElement => screen.getByTestId('jenkins-rerun-edit') as HTMLButtonElement
const toasts = (): string[] => noticesNow().map((notice) => notice.text)
const field = (name: string): HTMLInputElement | HTMLTextAreaElement => screen.getByTestId(`jenkins-param-${name}`).querySelector<HTMLInputElement | HTMLTextAreaElement>('input, textarea')!
/** The page on the job, its builds shown. */
async function opened(): Promise<void> {
  render(<JenkinsPane jenkinsUrl={JENKINS} />)
  await waitFor(() => expect(buildRows().length).toBeGreaterThan(0))
}
/** 再跑 on build `n`'s row, the check answered. */
async function rerunChecked(n = 15): Promise<void> {
  fireEvent.click(rerunOn(n)!)
  await waitFor(() => expect(rows().every((one) => one.dataset.state !== 'checking')).toBe(true))
}

beforeEach(() => {
  resetOpsCache()
  dismissNotice()
  tauri.calls = []
  tauri.heard.clear()
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
  setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  // Never the Rebuild plugin: nothing Penguin asks for names it.
  expect(JSON.stringify(tauri.calls)).not.toMatch(/rebuild/i)
  vi.useRealTimers()
})

describe('用同样参数再跑', () => {
  it('shows 再跑 on a row on hover and keyboard focus, for running and finished builds', async () => {
    serve({ list: () => [build(16, { building: true, result: null }), B15] })
    await opened()
    for (const n of [16, 15]) {
      const button = rerunOn(n)!
      expect(button.getAttribute('aria-label')).toBe(say('ops.jenkins.rerun_row', { n }))
      expect(button.textContent).toBe(say('ops.jenkins.rerun_short'))
      // Unseen until the row is pointed at or holds the focus; then it takes the time's place.
      expect(button.className).toMatch(/(^| )opacity-0( |$)/)
      expect(button.className).toContain('group-hover:opacity-100')
      expect(button.className).toContain('group-focus-within:opacity-100')
      expect(buildRow(n).parentElement!.className).toContain('group')
      expect(buildRow(n).lastElementChild!.className).toContain('group-hover:opacity-0')
      expect(buildRow(n).lastElementChild!.className).toContain('group-focus-within:opacity-0')
    }
    // It only opens the popup: the row is not picked, no console opens.
    fireEvent.click(rerunOn(16)!)
    expect(screen.getByRole('dialog', { name: say('ops.jenkins.rerun_title', { n: 16 }) })).toBeTruthy()
    expect(buildRow(16).getAttribute('aria-current')).toBeNull()
    expect(screen.queryByTestId('jenkins-console')).toBeNull()
  })

  it('hides the row action and greys the console button when the job cannot be built', async () => {
    serve({ job: { buildable: false } })
    await opened()
    expect(rerunOn(15)).toBeNull()
    expect(buildRow(15).lastElementChild!.className).not.toContain('group-hover:opacity-0')
    fireEvent.click(buildRow(15))
    const button = await screen.findByTestId('jenkins-rerun')
    expect(button.getAttribute('aria-disabled')).toBe('true')
    expect(button.getAttribute('title')).toBe(say('ops.jenkins.rerun_off'))
    fireEvent.click(button)
    expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull()
  })

  it('opens at once with the build\'s values and enables 开始 only after the check', async () => {
    const check = held<unknown>()
    serve({ check: () => check.promise })
    await opened()
    fireEvent.click(rerunOn(15)!)
    const dialog = screen.getByTestId('jenkins-rerun-dialog')
    expect(dialog.textContent).toContain(say('ops.jenkins.rerun_lead', { n: 15, job: 'deploy' }))
    expect(within(dialog).getByText('deploy').getAttribute('title')).toBe(JOB)
    // What #15 ran with, in the job's order (the password said as such), before Jenkins is asked anything more.
    expect(states()).toEqual([['BRANCH', 'checking'], ['VERSION', 'checking'], ['DEPLOY_PASSWORD', 'checking'], ['NAMESPACE', 'checking'], ['IMAGE_TAG', 'checking']])
    expect(row('BRANCH').children[1]!.textContent).toBe('main')
    expect(row('DEPLOY_PASSWORD').children[1]!.textContent).toBe(say('ops.jenkins.rerun_password_value'))
    const summary = screen.getByTestId('jenkins-rerun-summary')
    expect(summary.textContent).toBe(say('ops.jenkins.rerun_checking'))
    expect(summary.className).toContain('pg-working')
    expect(startButton().disabled).toBe(true)
    expect(editButton().disabled).toBe(false)
    expect(callsOf('jenkins_builds').filter((asked) => asked.rerun_of !== undefined)).toEqual([{ job: JOB, limit: 1, rerun_of: 15 }])
    await act(async () => { check.give(detail([B15], { parameters: PARAMS, rerun: ALL_SAME })) })
    await waitFor(() => expect(startButton().disabled).toBe(false))
    expect(states()).toEqual([['BRANCH', 'same'], ['VERSION', 'same'], ['NAMESPACE', 'same']])
    expect(summary.textContent).toBe(say('ops.jenkins.rerun_all_same'))
    expect(summary.className).not.toContain('pg-working')
    expect(callsOf('jenkins_trigger')).toEqual([])
  })

  it('开始 sends only job and from_build', async () => {
    serve()
    await opened()
    await rerunChecked()
    fireEvent.click(startButton())
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: {}, from_build: 15 }])
    expect(toasts()).toContain(say('ops.jenkins.rerun_queued', { n: 15 }))
  })

  it('lists password, added, removed, hidden and unread rows with their reasons', async () => {
    const rerun = { fromBuild: 15, blocked: false, rows: [
      same('BRANCH', 'main'), same('VERSION', '1.0'), { name: 'DEPLOY_PASSWORD', state: 'password' },
      { name: 'NAMESPACE', state: 'unread', old: 'lane-a', send: 'lane-a', why: 'timeout' }, { name: 'IMAGE_TAG', state: 'hidden', old: 'img-abc', send: 'img-def' },
      { name: 'SKIP_TESTS', state: 'added', send: 'false' }, { name: 'OLD_FLAG', state: 'removed', old: 'true' },
    ] satisfies JenkinsRerunRow[] }
    const checked = [...PARAMS.slice(0, 4), param('IMAGE_TAG', { kind: 'DynamicReferenceParameter', control: 'hidden', default: 'img-def' }), param('SKIP_TESTS', { kind: 'BooleanParameterDefinition', default: 'false' })]
    serve({ check: () => detail([B15], { parameters: checked, rerun }) })
    await opened()
    await rerunChecked()
    expect(states().map(([name]) => name)).toEqual(['BRANCH', 'VERSION', 'DEPLOY_PASSWORD', 'NAMESPACE', 'IMAGE_TAG', 'SKIP_TESTS', 'OLD_FLAG'])
    expect(screen.getByTestId('jenkins-rerun-summary').textContent).toBe(`${say('ops.jenkins.rerun_sum_same', { n: 2 })} · ${say('ops.jenkins.rerun_sum_diff', { n: 4 })} · ${say('ops.jenkins.rerun_sum_unchecked', { n: 1 })}`)
    expect(reason('BRANCH')).toBeNull()
    expect(reason('DEPLOY_PASSWORD')).toBe(say('ops.jenkins.rerun_why_password', { n: 15 }))
    expect(reason('NAMESPACE')).toBe(say('ops.jenkins.rerun_why_unread', { why: say('ops.jenkins.why_timeout') }))
    expect(reason('IMAGE_TAG')).toBe(say('ops.jenkins.rerun_why_hidden', { v: 'img-def' }))
    expect(reason('SKIP_TESTS')).toBe(say('ops.jenkins.rerun_why_added', { n: 15 }))
    expect(reason('OLD_FLAG')).toBe(say('ops.jenkins.rerun_why_removed'))
    // Values: the hidden one old → new, the added one its default (a switch: 关), the removed one struck.
    expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc→img-def')
    expect(row('SKIP_TESTS').children[1]!.textContent).toBe(say('ops.jenkins.off'))
    expect(row('OLD_FLAG').children[1]!.className).toContain('line-through')
    // Amber for what differs (the ink that stays readable on the card), grey for what is left out.
    expect(row('NAMESPACE').children[2]!.className).toContain('text-[var(--pg-ly-warn-ink)]')
    expect(within(screen.getByTestId('jenkins-rerun-summary')).getByText(say('ops.jenkins.rerun_sum_diff', { n: 4 })).className).toContain('text-[var(--pg-ly-warn-ink)]')
    expect(row('DEPLOY_PASSWORD').children[2]!.className).toContain('text-muted-foreground')
    expect(startButton().disabled).toBe(false)
  })

  it('the summary counts unread rows as 没检查', async () => {
    const rerun = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), { name: 'DEPLOY_PASSWORD', state: 'password' },
      { name: 'NAMESPACE', state: 'unread', old: 'lane-a', send: 'lane-a', why: '503' }] satisfies JenkinsRerunRow[] }
    serve({ check: () => detail([B15], { parameters: PARAMS, rerun }) })
    await opened()
    await rerunChecked()
    const summary = screen.getByTestId('jenkins-rerun-summary')
    expect(summary.textContent).toBe(`${say('ops.jenkins.rerun_sum_same', { n: 2 })} · ${say('ops.jenkins.rerun_sum_diff', { n: 1 })} · ${say('ops.jenkins.rerun_sum_unchecked', { n: 1 })}`)
    expect(within(summary).getByText(say('ops.jenkins.rerun_sum_unchecked', { n: 1 })).className).toContain('text-[var(--pg-ly-warn-ink)]')
    expect(reason('NAMESPACE')).toBe(say('ops.jenkins.rerun_why_unread', { why: say('ops.jenkins.why_status', { n: 503 }) }))
    // Sent as it was: nothing blocks.
    expect(startButton().disabled).toBe(false)
  })

  it('a long table shows 往下还有内容 until it is scrolled to the end', async () => {
    // jsdom lays nothing out: the table says it is three times taller than its box.
    const sized = (value: (el: HTMLElement) => number) => ({ configurable: true, get(this: HTMLElement) { return this.dataset.testid === 'jenkins-rerun-table' ? value(this) : 0 } })
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', sized(() => 900))
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', sized(() => 300))
    try {
      serve()
      await opened()
      await rerunChecked()
      const table = screen.getByTestId('jenkins-rerun-table')
      await waitFor(() => expect(screen.getByTestId('jenkins-rerun-more-below').textContent).toBe(say('aiBridge.confirm.more_below')))
      table.scrollTop = 300
      fireEvent.scroll(table)
      expect(screen.getByTestId('jenkins-rerun-more-below')).toBeTruthy()
      table.scrollTop = 600
      fireEvent.scroll(table)
      await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-more-below')).toBeNull())
    } finally {
      delete (HTMLElement.prototype as { scrollHeight?: number }).scrollHeight
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight
    }
  })

  it('a blocked rerun turns 开始 off and keeps 先改一下', async () => {
    const services = param('SERVICES', { kind: 'ExtendedChoiceParameterDefinition', choices: ['auth', 'payment'], multiple: true, default: 'auth' })
    const b15 = build(15, { parameters: { BRANCH: 'main', VERSION: '', SERVICES: 'auth,old-svc' } })
    const rerun = { fromBuild: 15, blocked: true, rows: [same('BRANCH', 'main'), { name: 'VERSION', state: 'required', old: '' }, { name: 'SERVICES', state: 'stale', old: 'auth,old-svc', gone: ['old-svc'] }] satisfies JenkinsRerunRow[] }
    const job = { parameters: [param('BRANCH'), param('VERSION', { required: true }), services] }
    serve({ job, list: () => [b15], check: () => detail([b15], { ...job, rerun }) })
    await opened()
    await rerunChecked()
    expect(screen.getByTestId('jenkins-rerun-summary').textContent).toBe(`${say('ops.jenkins.rerun_sum_same', { n: 1 })} · ${say('ops.jenkins.rerun_sum_bad', { n: 2 })}`)
    expect(screen.getByTestId('jenkins-rerun-blocked').textContent).toBe(say('ops.jenkins.rerun_blocked', { n: 2 }))
    expect(reason('VERSION')).toBe(say('ops.jenkins.rerun_why_required', { n: 15 }))
    expect(reason('SERVICES')).toBe(say('ops.jenkins.rerun_why_stale', { v: 'old-svc' }))
    // Red, with a line on its left; the choice no longer offered struck. The words in the red ink that stays readable on
    // the card (the line keeps the plain red).
    expect(row('SERVICES').className).toContain('shadow-[inset_3px_0_0_var(--color-destructive)]')
    expect(within(row('SERVICES')).getByText('old-svc').className).toContain('line-through')
    for (const red of [row('VERSION').children[1]!, row('VERSION').children[2]!, within(row('SERVICES')).getByText('old-svc'), screen.getByTestId('jenkins-rerun-blocked'),
      within(screen.getByTestId('jenkins-rerun-summary')).getByText(say('ops.jenkins.rerun_sum_bad', { n: 2 }))]) {
      expect(red.className).toContain('text-[var(--pg-ly-bad-ink)]')
      expect(red.className).not.toContain('text-destructive')
    }
    expect(within(row('SERVICES')).getByText('auth').className).not.toContain('line-through')
    expect(startButton().disabled).toBe(true)
    expect(editButton().disabled).toBe(false)
    // 先改一下: the pick no longer offered is taken off and said, and the field says what #15 had.
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    expect(within(screen.getByTestId('jenkins-checklist-SERVICES')).getByText('1 of 2 picked')).toBeTruthy()
    expect(screen.getByTestId('jenkins-param-SERVICES').textContent).toContain(say('ops.jenkins.rerun_was', { n: 15, v: 'auth,old-svc' }))
    await waitFor(() => expect(toasts()).toContain(say('ops.jenkins.form_gone', { picks: 'SERVICES: old-svc' })))
    expect(callsOf('jenkins_trigger')).toEqual([])
  })

  it('a file parameter turns both buttons off and offers Open in Jenkins', async () => {
    const rerun = { fromBuild: 15, blocked: true, rows: [same('BRANCH', 'main'), { name: 'UPLOAD', state: 'file' }] satisfies JenkinsRerunRow[] }
    serve({ check: () => detail([B15], { parameters: [param('BRANCH'), param('UPLOAD', { kind: 'FileParameterDefinition' })], rerun }) })
    await opened()
    await rerunChecked()
    expect(row('UPLOAD').children[1]!.textContent).toBe(say('ops.jenkins.rerun_file_value'))
    expect(reason('UPLOAD')).toBe(say('ops.jenkins.rerun_why_file'))
    expect(startButton().disabled).toBe(true)
    expect(editButton().disabled).toBe(true)
    expect(screen.getByTestId('jenkins-rerun-blocked').textContent).toBe(say('ops.jenkins.rerun_file_blocked'))
    expect(within(screen.getByTestId('jenkins-rerun-dialog')).getByRole('button', { name: say('ops.jenkins.rerun_open_jenkins', { n: 15 }) })).toBeTruthy()
  })

  it('a failed check offers 重试 and keeps 先改一下', async () => {
    let failing = true
    serve({ check: () => (failing ? Promise.reject(opsError('TIMEOUT', 'Jenkins did not answer.')) : detail([B15], { parameters: PARAMS, rerun: ALL_SAME })) })
    await opened()
    fireEvent.click(rerunOn(15)!)
    const problem = await screen.findByTestId('jenkins-rerun-problem')
    expect(problem.textContent).toContain('Jenkins did not answer.')
    expect(screen.getByTestId('jenkins-rerun-summary').textContent).toBe(say('ops.jenkins.rerun_check_failed'))
    expect(startButton().disabled).toBe(true)
    expect(editButton().disabled).toBe(false)
    failing = false
    fireEvent.click(within(problem).getByRole('button', { name: say('ops.common.retry') }))
    await waitFor(() => expect(startButton().disabled).toBe(false))
    expect(screen.queryByTestId('jenkins-rerun-problem')).toBeNull()
    expect(callsOf('jenkins_builds').filter((asked) => asked.rerun_of === 15)).toHaveLength(2)
  })

  it('a build Jenkins no longer has is said so, with no 重试; 先改一下 opens on the values the list had', async () => {
    serve({ check: () => Promise.reject(opsError('NOT_FOUND', say('ops.jenkins.rerun_gone', { n: 15 }))) })
    await opened()
    fireEvent.click(rerunOn(15)!)
    const problem = await screen.findByTestId('jenkins-rerun-problem')
    expect(problem.textContent).toContain(say('ops.jenkins.rerun_gone', { n: 15 }))
    expect(within(problem).queryByRole('button', { name: say('ops.common.retry') })).toBeNull()
    expect(startButton().disabled).toBe(true)
    fireEvent.click(editButton())
    await screen.findByRole('dialog', { name: say('ops.jenkins.ask_build', { job: 'deploy' }) })
    expect(field('BRANCH').value).toBe('main')
  })

  it('先改一下 for a build Jenkins no longer has submits as a plain build', async () => {
    serve({ check: () => Promise.reject(opsError('NOT_FOUND', say('ops.jenkins.rerun_gone', { n: 15 }))), start: () => ({ queueId: 80 }) })
    await opened()
    fireEvent.click(rerunOn(15)!)
    await screen.findByTestId('jenkins-rerun-problem')
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    expect(screen.queryByTestId('jenkins-rerun-form-lead')).toBeNull()
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    // Every value sent as it stands, no from_build: the new build is not marked 照 #15 重跑.
    await waitFor(() => expect(callsOf('jenkins_trigger')).toHaveLength(1))
    const [asked] = callsOf('jenkins_trigger')
    expect(asked).not.toHaveProperty('from_build')
    expect(asked!.parameters).toMatchObject({ BRANCH: 'main', VERSION: '1.0', NAMESPACE: 'lane-a' })
    await waitFor(() => expect(toasts()).toContain(say('ops.jenkins.queued_n', { n: 80 })))
  })

  it('a blocked field is red and focused when the form opens', async () => {
    const b15 = build(15, { parameters: { BRANCH: 'main', VERSION: '' } })
    const job = { parameters: [param('BRANCH'), param('VERSION', { required: true })] }
    const rerun = { fromBuild: 15, blocked: true, rows: [same('BRANCH', 'main'), { name: 'VERSION', state: 'required', old: '' }] satisfies JenkinsRerunRow[] }
    serve({ job, list: () => [b15], check: () => detail([b15], { ...job, rerun }) })
    await opened()
    await rerunChecked()
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    const version = field('VERSION')
    const red = (el: HTMLElement): boolean => el.className.split(' ').includes('border-destructive') && el.getAttribute('aria-invalid') === 'true'
    expect(document.activeElement).toBe(version)
    expect(red(version)).toBe(true)
    expect(screen.getByTestId('jenkins-param-blocked-VERSION').textContent).toBe(say('ops.jenkins.rerun_why_required', { n: 15 }))
    expect(screen.getByTestId('jenkins-param-blocked-VERSION').className).toContain('text-[var(--pg-ly-bad-ink)]')
    expect(red(field('BRANCH'))).toBe(false)
    // Fixed: no longer red.
    fireEvent.change(version, { target: { value: '1.0.1' } })
    expect(red(version)).toBe(false)
    expect(version.getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByTestId('jenkins-param-blocked-VERSION')).toBeNull()
  })

  it('先改一下 sends only the changed names and a typed password', async () => {
    const checked = [param('BRANCH'), param('VERSION'), param('DEPLOY_PASSWORD', { kind: 'PasswordParameterDefinition' }),
      param('IMAGE_TAG', { kind: 'DynamicReferenceParameter', control: 'hidden', default: 'img-def' }), param('SKIP_TESTS', { kind: 'BooleanParameterDefinition', default: 'false' }), param('NOTE')]
    const b15 = build(15, { parameters: { BRANCH: 'main', VERSION: '1.0', IMAGE_TAG: 'img-abc', NOTE: '' } })
    const rerun = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), { name: 'DEPLOY_PASSWORD', state: 'password' },
      { name: 'IMAGE_TAG', state: 'hidden', old: 'img-abc', send: 'img-def' }, { name: 'SKIP_TESTS', state: 'added', send: 'false' }, same('NOTE', '')] satisfies JenkinsRerunRow[] }
    serve({ list: () => [b15], check: () => detail([b15], { parameters: checked, rerun }), start: () => ({ queueId: 81, notCopied: [],
      changed: [{ name: 'BRANCH', state: 'override', old: 'main', sent: 'feature' }, { name: 'DEPLOY_PASSWORD', state: 'override', sent: MASKED },
        { name: 'IMAGE_TAG', state: 'hidden', old: MASKED, sent: MASKED }, { name: 'SKIP_TESTS', state: 'override', sent: 'true' }] }) })
    await opened()
    await rerunChecked()
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    fireEvent.change(field('BRANCH'), { target: { value: 'feature' } })
    fireEvent.change(field('DEPLOY_PASSWORD'), { target: { value: 'pw-new' } })
    fireEvent.click(screen.getByRole('switch', { name: 'SKIP_TESTS' }))
    // Changed and put back: not a change.
    fireEvent.change(field('VERSION'), { target: { value: '2.0' } })
    fireEvent.change(field('VERSION'), { target: { value: '1.0' } })
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    await waitFor(() => expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: { BRANCH: 'feature', DEPLOY_PASSWORD: 'pw-new', SKIP_TESTS: 'true' }, from_build: 15 }]))
    await waitFor(() => expect(toasts()).toContain(say('ops.jenkins.rerun_queued_changed', { n: 15, k: 3 })))
  })

  it('先改一下 opens the form with that build\'s values; empty values stay empty', async () => {
    const namespace = param('NAMESPACE', { kind: 'CascadeChoiceParameter', control: 'select', choices: ['lane-a', 'lane-b'], default: 'lane-a' })
    const checked = [param('BRANCH'), param('DEPLOY_PASSWORD', { kind: 'PasswordParameterDefinition' }), namespace, param('IMAGE_TAG', { kind: 'DynamicReferenceParameter', control: 'hidden', default: 'img-def' })]
    const b15 = build(15, { parameters: { BRANCH: 'main', NAMESPACE: '', IMAGE_TAG: 'img-abc' } })
    const rerun = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), { name: 'DEPLOY_PASSWORD', state: 'password' }, same('NAMESPACE', ''), { name: 'IMAGE_TAG', state: 'hidden', old: 'img-abc', send: 'img-def' }] satisfies JenkinsRerunRow[] }
    serve({ list: () => [b15], check: () => detail([b15], { parameters: checked, rerun }), start: () => ({ queueId: 78, notCopied: [{ name: 'DEPLOY_PASSWORD', state: 'password' }],
      changed: [{ name: 'BRANCH', state: 'override', old: 'main', sent: 'feature' }, { name: 'IMAGE_TAG', state: 'hidden', old: MASKED, sent: MASKED }] }) })
    await opened()
    await rerunChecked()
    const listsRead = callsOf('jenkins_builds').filter((asked) => asked.page_choices).length
    fireEvent.click(editButton())
    const form = await screen.findByRole('dialog', { name: say('ops.jenkins.rerun_form_title', { n: 15, job: 'deploy' }) })
    expect(screen.getByTestId('jenkins-rerun-form-lead').textContent).toBe(say('ops.jenkins.rerun_form_lead', { n: 15 }))
    // The lists were read with the check: the form reads nothing again.
    expect(callsOf('jenkins_builds').filter((asked) => asked.page_choices)).toHaveLength(listsRead)
    expect(field('BRANCH').value).toBe('main')
    // Empty in #15, empty now: not its list's default.
    expect(within(screen.getByTestId('jenkins-param-NAMESPACE')).getByRole('button', { name: 'NAMESPACE' }).textContent).not.toContain('lane-a')
    expect(field('DEPLOY_PASSWORD').value).toBe('')
    expect(screen.getByTestId('jenkins-param-DEPLOY_PASSWORD').textContent).toContain(say('ops.jenkins.rerun_password_note', { n: 15 }))
    expect(screen.queryByTestId('jenkins-param-IMAGE_TAG')).toBeNull()
    expect(screen.queryByTestId('jenkins-fill-last')).toBeNull()
    fireEvent.change(field('BRANCH'), { target: { value: 'feature' } })
    expect(screen.getByTestId('jenkins-param-BRANCH').textContent).toContain(say('ops.jenkins.rerun_was', { n: 15, v: 'main' }))
    expect(screen.getByTestId('jenkins-reset').textContent).toBe(say('ops.jenkins.rerun_reset', { n: 15 }))
    expect(within(form).getByTestId('jenkins-trigger-confirm').textContent).toBe(say('ops.jenkins.start_build'))
    fireEvent.click(within(form).getByTestId('jenkins-trigger-confirm'))
    // Only what was changed: Rust copies the rest from #15 (the empty password left to the job, the hidden one worked out).
    await waitFor(() => expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: { BRANCH: 'feature' }, from_build: 15 }]))
    await waitFor(() => expect(toasts()).toContain(say('ops.jenkins.rerun_queued_changed', { n: 15, k: 1 })))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('a multi-line text value survives the form', async () => {
    const notes = 'line 1\nline 2\nline 3'
    const job = { parameters: [param('NOTES', { kind: 'TextParameterDefinition', multiline: true })] }
    const b15 = build(15, { parameters: { NOTES: notes } })
    serve({ job, list: () => [b15], check: () => detail([b15], { ...job, rerun: { fromBuild: 15, blocked: false, rows: [same('NOTES', notes)] } }) })
    await opened()
    await rerunChecked()
    // Folded in the popup, whole when pressed.
    const value = within(row('NOTES')).getByRole('button')
    expect(value.textContent).toBe(notes)
    expect(value.className).toContain('line-clamp-3')
    fireEvent.click(value)
    expect(value.getAttribute('aria-expanded')).toBe('true')
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    const box = field('NOTES')
    expect(box.tagName).toBe('TEXTAREA')
    expect(box.value).toBe(notes)
    expect(box.getAttribute('rows')).toBe('3')
    fireEvent.change(box, { target: { value: `${notes}\nline 4` } })
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    await waitFor(() => expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: { NOTES: `${notes}\nline 4` }, from_build: 15 }]))
  })

  it('the toast names what differs from the popup', async () => {
    // A parameter added after the popup's check: Rust sent its default; the toast names it.
    serve({ start: () => ({ queueId: 82, notCopied: [], changed: [{ name: 'SKIP_TESTS', state: 'added', sent: 'false' }] }) })
    await opened()
    await rerunChecked()
    fireEvent.click(startButton())
    await waitFor(() => expect(toasts()).toContain(say('ops.jenkins.rerun_queued_differs', { n: 15, list: 'SKIP_TESTS' })))
    expect(toasts()).not.toContain(say('ops.jenkins.rerun_queued', { n: 15 }))
  })

  it('the new build is matched by queue id and labelled 照 #N 重跑', async () => {
    let list = [B15]
    serve({ list: () => list })
    await opened()
    await rerunChecked()
    fireEvent.click(startButton())
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    const page = screen.getByTestId('jenkins-trigger')
    expect(page.className).toContain('pg-working')
    // Someone else's build lands first (their Rebuild of #12, from Jenkins' own plugin): newer, but another queue item.
    list = [build(16, { queueId: 70, by: 'other', rerunOf: { build: 12, source: 'jenkins' } }), { ...B15, queueId: 60 }]
    await pass(1600)
    await waitFor(() => expect(buildRows()).toHaveLength(2))
    expect(page.className).toContain('pg-working')
    list = [build(17, { queueId: 77, by: 'albert', building: true, result: null, rerunOf: { build: 15, source: 'penguin' } }), ...list]
    await pass(2600)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    expect(page.className).not.toContain('pg-working')
    expect(buildRow(17).className).toContain('pg-item-new')
    expect(buildRow(17).textContent).toContain(say('ops.jenkins.by_rerun', { who: 'albert', n: 15 }))
    // A build the Rebuild plugin started says so too.
    expect(buildRow(16).textContent).toContain(say('ops.jenkins.by_rerun', { who: 'other', n: 12 }))
  })

  it('a rerun started from the console moves the console to the new build, through 先改一下 too', async () => {
    let list = [B15]
    serve({ list: () => list })
    await opened()
    fireEvent.click(buildRow(15))
    const console = await screen.findByTestId('jenkins-console')
    expect(within(console).getByText('#15')).toBeTruthy()
    const button = within(console).getByTestId('jenkins-rerun')
    expect(button.getAttribute('aria-label')).toBe(say('ops.jenkins.rerun'))
    fireEvent.click(button)
    await waitFor(() => expect(startButton().disabled).toBe(false))
    fireEvent.click(startButton())
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    list = [build(16, { queueId: 77, building: true, result: null, rerunOf: { build: 15, source: 'penguin' }, parameters: B15.parameters }), B15]
    await pass(1600)
    await waitFor(() => expect(within(screen.getByTestId('jenkins-console')).getByText('#16')).toBeTruthy())
    expect(buildRow(16).getAttribute('aria-current')).toBe('true')
    expect(screen.getByTestId('jenkins-console').textContent).toContain(say('ops.jenkins.by_rerun', { who: 'someone', n: 15 }))
    // Again from #16's console, through 先改一下: the console moves to #17.
    tauri.answer = ((answer) => (cmd: string, args: Record<string, unknown>) => (cmd === 'jenkins_trigger' ? { queueId: 78, job: JOB, fromBuild: 16, notCopied: [], changed: [] } : answer(cmd, args)))(tauri.answer)
    fireEvent.click(within(screen.getByTestId('jenkins-console')).getByTestId('jenkins-rerun'))
    await waitFor(() => expect(editButton().disabled).toBe(false))
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    await waitFor(() => expect(screen.queryByTestId('jenkins-params')).toBeNull())
    list = [build(17, { queueId: 78, building: true, result: null, rerunOf: { build: 16, source: 'penguin' } }), ...list]
    await pass(1600)
    await waitFor(() => expect(within(screen.getByTestId('jenkins-console')).getByText('#17')).toBeTruthy())
  })

  it('an AI trigger refreshes the open job at once', async () => {
    let list = [B15]
    serve({ list: () => list })
    await opened()
    const reads = (): number => callsOf('jenkins_builds').filter((asked) => asked.rerun_of === undefined && !asked.page_choices).length
    const before = reads()
    const tell = tauri.heard.get('jenkins-job-changed')!
    expect(tell).toBeDefined()
    // Another job's build: nothing read.
    await act(async () => { tell({ payload: { job: 'TEAM/other', queueId: 90 } }) })
    await pass(1600)
    expect(reads()).toBe(before)
    // This job's: read at the follow's steps until the build that left queue item 91 shows; it pops in, no console opens.
    await act(async () => { tell({ payload: { job: JOB, queueId: 91 } }) })
    list = [build(16, { queueId: 91, by: 'claude-code', building: true, result: null, rerunOf: { build: 15, source: 'penguin' } }), B15]
    await pass(1600)
    await waitFor(() => expect(buildRows()).toHaveLength(2))
    expect(reads()).toBeGreaterThan(before)
    expect(buildRow(16).className).toContain('pg-item-new')
    expect(buildRow(16).textContent).toContain(say('ops.jenkins.by_rerun', { who: 'claude-code', n: 15 }))
    expect(screen.queryByTestId('jenkins-console')).toBeNull()
  })

  it('a job without parameters shows the plain popup', async () => {
    serve({ job: { parameters: [] }, list: () => [build(15)] })
    await opened()
    fireEvent.click(rerunOn(15)!)
    expect(screen.getByRole('dialog', { name: say('ops.jenkins.rerun_title_plain') })).toBeTruthy()
    expect(screen.getByTestId('jenkins-rerun-dialog').textContent).toBe(say('ops.jenkins.rerun_no_params', { job: 'deploy' }))
    expect(screen.queryByTestId('jenkins-rerun-summary')).toBeNull()
    expect(screen.queryByTestId('jenkins-rerun-edit')).toBeNull()
    // Nothing to check: 开始 at once.
    expect(startButton().disabled).toBe(false)
    expect(callsOf('jenkins_builds').some((asked) => asked.rerun_of !== undefined)).toBe(false)
    fireEvent.click(startButton())
    await waitFor(() => expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: {}, from_build: 15 }]))
  })

  it('a blocked answer at 开始 replaces the rows and keeps the hidden values it showed', async () => {
    const checked = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), { name: 'DEPLOY_PASSWORD', state: 'password' },
      same('NAMESPACE', 'lane-a'), { name: 'IMAGE_TAG', state: 'hidden', old: 'img-abc', send: 'img-def' }] satisfies JenkinsRerunRow[] }
    // Every row, as Rust gives them to any caller: the hidden values masked.
    const rows: JenkinsRerunRow[] = [{ name: 'BRANCH', state: 'same', old: 'main' }, { name: 'VERSION', state: 'same', old: '1.0' }, { name: 'DEPLOY_PASSWORD', state: 'password' },
      { name: 'NAMESPACE', state: 'stale', old: 'lane-a', gone: ['lane-a'] }, { name: 'IMAGE_TAG', state: 'hidden', old: MASKED, send: MASKED }, { name: 'SKIP_TESTS', state: 'added', send: 'false' }]
    const refused = opsError('RERUN_BLOCKED', '#15 cannot be rerun as it was', { candidates: [{ name: 'NAMESPACE', choices: ['lane-b'] }], fix: 'ask the user', rows })
    serve({ check: () => detail([B15], { parameters: PARAMS, rerun: checked }), start: () => Promise.reject(refused) })
    await opened()
    await rerunChecked()
    fireEvent.click(startButton())
    await waitFor(() => expect(row('NAMESPACE').dataset.state).toBe('stale'))
    expect(states()).toEqual([['BRANCH', 'same'], ['VERSION', 'same'], ['DEPLOY_PASSWORD', 'password'], ['NAMESPACE', 'stale'], ['IMAGE_TAG', 'hidden'], ['SKIP_TESTS', 'added']])
    expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc→img-def')
    expect(screen.getByTestId('jenkins-rerun-dialog').textContent).not.toContain(MASKED)
    expect(startButton().disabled).toBe(true)
    expect(screen.getByTestId('jenkins-rerun-blocked').textContent).toBe(say('ops.jenkins.rerun_blocked', { n: 1 }))
    expect(screen.getByTestId('jenkins-rerun-dialog')).toBeTruthy()
    expect(callsOf('jenkins_trigger')).toHaveLength(1)
  })

  it('by keyboard: 先改一下 puts the cursor in the field to fix, and closing the form gives it back to 再跑', async () => {
    const b15 = build(15, { parameters: { BRANCH: 'main', VERSION: '' } })
    const job = { parameters: [param('BRANCH'), param('VERSION', { required: true })] }
    const rerun = { fromBuild: 15, blocked: true, rows: [same('BRANCH', 'main'), { name: 'VERSION', state: 'required', old: '' }] satisfies JenkinsRerunRow[] }
    serve({ job, list: () => [b15], check: () => detail([b15], { ...job, rerun }) })
    await opened()
    const again = rerunOn(15)!
    again.focus()
    fireEvent.click(again)
    await waitFor(() => expect(editButton().disabled).toBe(false))
    await waitFor(() => expect(rows().every((one) => one.dataset.state !== 'checking')).toBe(true))
    editButton().focus()
    fireEvent.click(editButton())
    await screen.findByTestId('jenkins-params')
    // The popup gave the focus back to 再跑 on its way out and the form's trap took its ×: the field still gets it.
    await waitFor(() => expect(document.activeElement).toBe(field('VERSION')))
    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalledWith({ block: 'nearest' })
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByTestId('jenkins-params')).toBeNull())
    expect(document.activeElement).toBe(rerunOn(15))
  })

  it('a hidden value worked out anew as 开始 is pressed starts nothing: the popup checks again and 开始 sends what it then shows', async () => {
    const hidden = (send: string) => ({ fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), { name: 'IMAGE_TAG', state: 'hidden', old: 'img-abc', send }] satisfies JenkinsRerunRow[] })
    let worked = 'img-def'
    const moved = opsError('RERUN_CHANGED', 'A value Jenkins fills in itself just changed.')
    serve({ check: () => detail([B15], { parameters: PARAMS, rerun: hidden(worked) }), start: (asked) => ((asked.shown as Record<string, string>).IMAGE_TAG === worked ? { queueId: 83, changed: [] } : Promise.reject(moved)) })
    await opened()
    await rerunChecked()
    expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc→img-def')
    worked = 'img-ghi'
    fireEvent.click(startButton())
    expect((await screen.findByTestId('jenkins-rerun-failed')).textContent).toContain('A value Jenkins fills in itself just changed.')
    // Checked again: the new value is what the popup shows, and what 开始 now sends.
    await waitFor(() => expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc→img-ghi'))
    expect(callsOf('jenkins_builds').filter((asked) => asked.rerun_of === 15)).toHaveLength(2)
    await waitFor(() => expect(startButton().disabled).toBe(false))
    fireEvent.click(startButton())
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: {}, from_build: 15, shown: { IMAGE_TAG: 'img-def' } }, { job: JOB, parameters: {}, from_build: 15, shown: { IMAGE_TAG: 'img-ghi' } }])
  })

  it('a hidden value worked out as #15 had it counts as 照原样, and keeps its value when 开始 is refused', async () => {
    // Rust gives it as `same` (the AI's card lists it with the copied values too); 开始 still sends what was shown.
    const rerun = { fromBuild: 15, blocked: false, rows: [same('BRANCH', 'main'), same('VERSION', '1.0'), same('IMAGE_TAG', 'img-abc')] satisfies JenkinsRerunRow[] }
    // The job changed meanwhile: every row as Rust gives them to any caller, the hidden value masked.
    const rows: JenkinsRerunRow[] = [{ name: 'BRANCH', state: 'same', old: 'main' }, { name: 'VERSION', state: 'required', old: '' }, { name: 'IMAGE_TAG', state: 'same', old: MASKED }]
    serve({ check: () => detail([B15], { parameters: PARAMS, rerun }), start: () => Promise.reject(opsError('RERUN_BLOCKED', '#15 cannot be rerun as it was', { candidates: [], fix: 'ask the user', rows })) })
    await opened()
    await rerunChecked()
    expect(screen.getByTestId('jenkins-rerun-summary').textContent).toBe(say('ops.jenkins.rerun_all_same'))
    expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc')
    expect(reason('IMAGE_TAG')).toBeNull()
    fireEvent.click(startButton())
    await waitFor(() => expect(row('VERSION').dataset.state).toBe('required'))
    expect(callsOf('jenkins_trigger')).toEqual([{ job: JOB, parameters: {}, from_build: 15, shown: { IMAGE_TAG: 'img-abc' } }])
    expect(row('IMAGE_TAG').children[1]!.textContent).toBe('img-abc')
    expect(screen.getByTestId('jenkins-rerun-dialog').textContent).not.toContain(MASKED)
  })

  it('a switch whose value it can no longer take shows that value struck, not 关', async () => {
    const job = { parameters: [param('BRANCH'), param('SKIP_TESTS', { kind: 'BooleanParameterDefinition', default: 'false' })] }
    const b15 = build(15, { parameters: { BRANCH: 'main', SKIP_TESTS: 'yes' } })
    const rerun = { fromBuild: 15, blocked: true, rows: [same('BRANCH', 'main'), { name: 'SKIP_TESTS', state: 'stale', old: 'yes', gone: ['yes'] }] satisfies JenkinsRerunRow[] }
    serve({ job, list: () => [b15], check: () => detail([b15], { ...job, rerun }) })
    await opened()
    await rerunChecked()
    const value = row('SKIP_TESTS').children[1]!
    expect(value.textContent).toBe('yes')
    expect(value.textContent).not.toContain(say('ops.jenkins.off'))
    expect(within(row('SKIP_TESTS')).getByText('yes').className).toContain('line-through')
    expect(reason('SKIP_TESTS')).toBe(say('ops.jenkins.rerun_why_stale', { v: 'yes' }))
  })

  it('开始 that Jenkins refuses keeps the popup and says why; 开始 again works', async () => {
    let refuse = true
    serve({ start: () => (refuse ? Promise.reject(opsError('FORBIDDEN', 'Not allowed here.')) : { queueId: 79, changed: [] }) })
    await opened()
    await rerunChecked()
    fireEvent.click(startButton())
    expect((await screen.findByTestId('jenkins-rerun-failed')).textContent).toContain('Not allowed here.')
    expect(startButton().disabled).toBe(false)
    refuse = false
    fireEvent.click(startButton())
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    expect(callsOf('jenkins_trigger')).toHaveLength(2)
  })
})
