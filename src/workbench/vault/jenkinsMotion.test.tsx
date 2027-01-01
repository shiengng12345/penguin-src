import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? storageAtStart(cmd) }),
}))

import { deletePersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { en as EN } from '../lib/i18n/en'
import { JenkinsPane } from './JenkinsPane'
import type { JenkinsBuild, JenkinsJob, JenkinsJobDetail, JobStatus, OpsError } from './opsApi'
import { resetOpsCache } from './opsCache'
import { KEEP_CONSOLE_LINES, OPS_LOCAL_KEY, readLocal } from './opsLocal'
import { PaneShown } from './paneState'

const JOB = 'TEAM/deploy'
const opsError = (code: string, en: string): OpsError => ({ code, message_zh: en, message_en: en, retryable: false })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd).map((call) => call.args.args as Record<string, unknown>)
const jobRow = (fullName: string, status: JobStatus = 'success', kind: JenkinsJob['kind'] = 'job'): JenkinsJob => ({ name: fullName.split('/').pop()!, fullName, kind, status, depth: fullName.split('/').length - 1 })
const TREE = [jobRow('TEAM', 'unknown', 'folder'), jobRow(JOB, 'failed'), jobRow('TEAM/test'), jobRow('OTHER', 'unknown', 'folder'), jobRow('OTHER/build')]
/** What a read gives: equal rows each time, never the same objects. */
const read = <T extends object>(rows: T[]): T[] => rows.map((row) => ({ ...row }))
const build = (number: number, patch: Partial<JenkinsBuild> = {}): JenkinsBuild => ({ number, result: 'SUCCESS', building: false, timestamp: Date.now() - (1000 - number) * 1000, durationMs: 60_000, by: 'someone', parameters: {}, ...patch })
/** `count` builds, the newest (`from`) first. */
const builds = (from: number, count: number): JenkinsBuild[] => Array.from({ length: count }, (_, i) => build(from - i))
const detail = (list: JenkinsBuild[], patch: Partial<JenkinsJobDetail> = {}): JenkinsJobDetail => ({ fullName: JOB, buildable: true, lastParameters: {}, parameters: [], builds: list, ...patch })
/** An answer held until the test lets it go. */
function held<T>(): { promise: Promise<T>; give(value: T): void; refuse(error: unknown): void } {
  let give: (value: T) => void = () => undefined
  let refuse: (error: unknown) => void = () => undefined
  const promise = new Promise<T>((resolve, reject) => { give = resolve; refuse = reject })
  return { promise, give, refuse }
}

/** A browser that wants motion, or one whose person asked for less: the closing fades read it. */
function motion(wanted: boolean): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: !wanted && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
}
/** Time going by, timers and the reads they start included. */
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
/** Longer than a list keeps its marks on. */
const MARKS_GONE = 1100

const jobRows = (): HTMLElement[] => screen.queryAllByTestId('jenkins-job-row')
const treeRows = (): HTMLElement[] => screen.queryAllByTestId('jenkins-tree-row')
const buildRows = (): HTMLElement[] => screen.queryAllByTestId('jenkins-build-row')
const buildRow = (n: number): HTMLElement => buildRows().find((row) => row.getAttribute('aria-label')?.startsWith(`#${n} `))!
const classOf = (el: Element | null | undefined): string => el?.getAttribute('class') ?? ''
const entered = (el: Element): boolean => /pg-rise-item|pg-item-new/.test(classOf(el))
const steps = (rows: HTMLElement[]): string[] => rows.map((row) => row.style.getPropertyValue('--pg-i'))
const refresh = (): void => { fireEvent.click(within(screen.getByTestId('jenkins-list')).getByRole('button', { name: EN['ops.common.refresh'] })) }
/** An animation on `el` ended. jsdom has no AnimationEvent (the app's WebKit does), so React, loaded by the setup
 *  file, listens for WebKit's prefixed name there: both are sent. */
const animationEnded = (el: Element): void => { fireEvent(el, new Event('webkitAnimationEnd', { bubbles: true })); fireEvent.animationEnd(el) }

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = () => undefined
  deletePersistedValue(OPS_LOCAL_KEY)
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  vi.useFakeTimers({ shouldAdvanceTime: true })
})
afterEach(() => {
  vi.useRealTimers()
  // jsdom has none: the tests that set one take it away again.
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('the jobs on the left', () => {
  const stars = Array.from({ length: 6 }, (_, i) => `TEAM/star-${i}`)
  const lately = [JOB, ...Array.from({ length: 7 }, (_, i) => `TEAM/late-${i}`)]

  it('rise in one after another on first sight (capped), and the same jobs read again mark nothing', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ favourites: stars, recent: lately }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(1))
    expect(jobRows()).toHaveLength(14)
    expect(jobRows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
    expect(steps(jobRows())).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11'])
    await pass(MARKS_GONE)
    expect(jobRows().some(entered)).toBe(false)
    const before = jobRows()
    refresh()
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(2))
    await pass(50)
    expect(jobRows().some(entered)).toBe(false)
    // The same rows, not ones made again.
    expect(jobRows().every((row, i) => row === before[i])).toBe(true)
  })

  it('a job starred pops into the favourites and the star pulses; a status that changed pops its word in', async () => {
    let tree = [jobRow('TEAM', 'unknown', 'folder'), jobRow(JOB, 'building')]
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(tree) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    const star = (): Element => screen.getByRole('button', { name: EN['ops.jenkins.favourite'] }).querySelector('svg')!
    await waitFor(() => expect(star()).toBeTruthy())
    // Nothing starred: the line that says so takes its turn among the rows.
    expect(classOf(screen.getByTestId('jenkins-star-tip'))).toContain('pg-rise-item')
    expect(classOf(star())).not.toContain('pg-dot-flash')
    // Its status is read after the row was already there: the word pops in.
    await waitFor(() => expect(classOf(within(jobRows()[0]!).getByText(EN['ops.jenkins.building']))).toContain('pg-item-new'))
    await pass(MARKS_GONE)
    expect(classOf(within(jobRows()[0]!).getByText(EN['ops.jenkins.building']))).not.toContain('pg-item-new')
    fireEvent.click(screen.getByRole('button', { name: EN['ops.jenkins.favourite'] }))
    expect(jobRows()).toHaveLength(2)
    expect(classOf(jobRows()[0])).toContain('pg-item-new')
    expect(classOf(jobRows()[1])).not.toContain('pg-item-new')
    expect(classOf(star())).toContain('pg-dot-flash')
    await pass(MARKS_GONE)
    // Let go once it has pulsed: nothing is left on it to play again.
    expect(classOf(star())).not.toContain('pg-dot-flash')
    tree = [jobRow('TEAM', 'unknown', 'folder'), jobRow(JOB, 'failed')]
    refresh()
    const word = await waitFor(() => within(jobRows()[0]!).getByText(EN['ops.jenkins.failed']))
    expect(classOf(word)).toContain('pg-item-new')
    expect(jobRows().some(entered)).toBe(false)
    // The star taken off: the line for no favourites comes back as it first came, and the star pulses again.
    fireEvent.click(screen.getByRole('button', { name: EN['ops.jenkins.favourite'] }))
    expect(jobRows()).toHaveLength(1)
    expect(classOf(screen.getByTestId('jenkins-star-tip'))).toContain('pg-rise-item')
    expect(classOf(star())).toContain('pg-dot-flash')
  })

  it('a folder opened lets its rows rise, every time; a job new on a refresh pops in; the tree read again marks nothing', async () => {
    let tree = TREE
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(tree) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(1))
    await pass(50)
    fireEvent.click(screen.getByTestId('jenkins-browse'))
    expect(treeRows().map((row) => row.textContent)).toEqual(['TEAM', 'OTHER'])
    expect(steps(treeRows())).toEqual(['0', '1'])
    await pass(MARKS_GONE)
    const team = (): HTMLElement => treeRows().find((row) => row.textContent === 'TEAM')!
    fireEvent.click(team())
    expect(treeRows().map((row) => [row.textContent, row.classList.contains('pg-rise-item'), row.style.getPropertyValue('--pg-i')])).toEqual([['TEAM', false, ''], ['deployFailed', true, '0'], ['test', true, '1'], ['OTHER', false, '']])
    await pass(MARKS_GONE)
    expect(treeRows().some(entered)).toBe(false)
    refresh()
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(2))
    await pass(50)
    expect(treeRows().some(entered)).toBe(false)
    tree = [...TREE.slice(0, 3), jobRow('TEAM/fresh'), ...TREE.slice(3)]
    refresh()
    await waitFor(() => expect(treeRows()).toHaveLength(5))
    expect(treeRows().filter(entered).map((row) => [row.textContent, classOf(row).includes('pg-item-new')])).toEqual([['fresh', true]])
    await pass(MARKS_GONE)
    fireEvent.click(team())
    expect(treeRows()).toHaveLength(2)
    fireEvent.click(team())
    expect(treeRows().filter((row) => row.classList.contains('pg-rise-item')).map((row) => row.textContent)).toEqual(['deployFailed', 'test', 'fresh'])
  })

  it('a search takes the column and its matches rise; typing on moves nothing; back from it the groups rise again', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(1))
    await pass(MARKS_GONE)
    const find = screen.getByRole('searchbox', { name: EN['ops.jenkins.find'] })
    fireEvent.change(find, { target: { value: 'e' } })
    expect(jobRows().map((row) => row.title)).toEqual([JOB, 'TEAM/test', 'OTHER/build'])
    expect(jobRows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
    await pass(MARKS_GONE)
    fireEvent.change(find, { target: { value: 'te' } })
    expect(jobRows().map((row) => row.title)).toEqual([JOB, 'TEAM/test'])
    // Wider again: the rows that come back were known, so none of them is new.
    fireEvent.change(find, { target: { value: 'e' } })
    expect(jobRows()).toHaveLength(3)
    expect(jobRows().some(entered)).toBe(false)
    fireEvent.change(find, { target: { value: 'nothing-like-it' } })
    expect(classOf(screen.getByText(EN['ops.jenkins.no_match']).parentElement)).toContain('pg-swap-in')
    fireEvent.change(find, { target: { value: '' } })
    expect(jobRows().map((row) => row.title)).toEqual([JOB])
    expect(jobRows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
  })

  it('a refresh turns the button until Jenkins answers, then settles it; one that fails shakes it and says so in place of the rows, arriving', async () => {
    let fail = false
    let answer: JenkinsJob[] | Promise<JenkinsJob[]> = read(TREE)
    tauri.answer = (cmd) => { if (cmd === 'jenkins_list_jobs') { if (fail) throw opsError('UNREACHABLE', 'Jenkins did not answer.'); return answer } return undefined }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(1))
    const button = (): HTMLElement => within(screen.getByTestId('jenkins-list')).getByRole('button', { name: EN['ops.common.refresh'] })
    // The first read asked is not yet the first read answered (a busy machine): wait for its answer.
    await waitFor(() => expect(button().dataset.state).toBeUndefined())
    const asked = held<JenkinsJob[]>()
    answer = asked.promise
    refresh()
    expect(button().dataset.state).toBe('working')
    await act(async () => { asked.give(read(TREE)) })
    await waitFor(() => expect(button().dataset.state).toBe('done'))
    expect(classOf(button())).toContain('pg-done')
    await pass(MARKS_GONE)
    expect(button().dataset.state).toBeUndefined()
    fail = true
    refresh()
    const note = await screen.findByTestId('ops-problem')
    expect(classOf(note.parentElement)).toContain('pg-swap-in')
    await waitFor(() => expect(button().dataset.state).toBe('failed'))
    expect(classOf(button())).toContain('pg-fail')
  })

  it('a job picked from 最近用过 stays where it is; one new to it pops in at the top; one back in it, or starred again, pops in again', async () => {
    const late = Array.from({ length: 8 }, (_, i) => `TEAM/late-${i}`)
    const tree = [jobRow('TEAM', 'unknown', 'folder'), ...late.map((job) => jobRow(job)), jobRow(JOB)]
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: late }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(tree) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(callsOf('jenkins_list_jobs')).toHaveLength(1))
    await pass(MARKS_GONE)
    const titles = (): string[] => jobRows().map((row) => row.title)
    const third = jobRows()[2]!
    fireEvent.click(third)
    // Under the pointer still, and chosen; storage puts it first, for next time.
    expect(titles()).toEqual(late)
    expect(jobRows()[2]).toBe(third)
    expect(third.getAttribute('aria-current')).toBe('true')
    expect(jobRows().some(entered)).toBe(false)
    expect(readLocal().recent?.[0]).toBe('TEAM/late-2')
    fireEvent.click(treeRows().find((row) => row.textContent === 'TEAM')!)
    await pass(MARKS_GONE)
    fireEvent.click(treeRows().find((row) => row.textContent === 'deploy')!)
    // Storage let go of the one used longest ago (late-7); the list keeps its order under the new one.
    expect(titles()).toEqual([JOB, ...late.slice(0, 7)])
    expect(jobRows().map((row) => classOf(row).includes('pg-item-new'))).toEqual([true, ...late.slice(0, 7).map(() => false)])
    await pass(MARKS_GONE)
    fireEvent.click(treeRows().find((row) => row.textContent === 'late-7')!)
    expect(titles()[0]).toBe('TEAM/late-7')
    expect(classOf(jobRows()[0])).toContain('pg-item-new')
    await pass(MARKS_GONE)
    const star = (): Promise<HTMLElement> => screen.findByRole('button', { name: EN['ops.jenkins.favourite'] })
    fireEvent.click(await star())
    expect(jobRows()[0]!.title).toBe('TEAM/late-7')
    expect(classOf(jobRows()[0])).toContain('pg-item-new')
    await pass(MARKS_GONE)
    fireEvent.click(await star())
    await pass(MARKS_GONE)
    fireEvent.click(await star())
    // Starred again: it comes into the favourites as it did the first time.
    expect(jobRows()[0]!.title).toBe('TEAM/late-7')
    expect(classOf(jobRows()[0])).toContain('pg-item-new')
  })

  it('重试 on a problem carries the light on the note while it reads, and shakes the note when that failed too', async () => {
    let answer: () => unknown = () => { throw opsError('UNREACHABLE', 'Jenkins did not answer.') }
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? answer() : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    const note = (): HTMLElement => screen.getByTestId('ops-problem')
    const retry = (): void => { fireEvent.click(within(note()).getByRole('button', { name: EN['ops.common.retry'] })) }
    await screen.findByTestId('ops-problem')
    await pass(MARKS_GONE)
    expect(classOf(note().parentElement)).not.toMatch(/pg-working|pg-done|pg-fail/)
    const asked = held<JenkinsJob[]>()
    answer = () => asked.promise
    retry()
    expect(classOf(note().parentElement)).toContain('pg-working')
    expect(note().parentElement!.getAttribute('aria-busy')).toBe('true')
    await act(async () => { asked.refuse(opsError('UNREACHABLE', 'Still no answer.')) })
    await waitFor(() => expect(classOf(note().parentElement)).toContain('pg-fail'))
    expect(note().textContent).toContain('Still no answer.')
    expect(note().parentElement!.getAttribute('aria-busy')).toBeNull()
    answer = () => read(TREE)
    retry()
    await waitFor(() => expect(screen.queryByTestId('ops-problem')).toBeNull())
  })
})

describe('a job\'s builds', () => {
  const opened = (): void => { setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] })) }

  it('rise in on first sight, the delay capped at the 12th; the detail arrives in place of the one before', async () => {
    opened()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(15, 15)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(15))
    expect(buildRows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
    expect(steps(buildRows())).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11', '11'])
    const first = screen.getByTestId('jenkins-job')
    expect(classOf(first)).toContain('pg-swap-in')
    // Another job picked: another detail, arriving the same way.
    fireEvent.change(screen.getByRole('searchbox', { name: EN['ops.jenkins.find'] }), { target: { value: 'test' } })
    fireEvent.click(jobRows()[0]!)
    await waitFor(() => expect(callsOf('jenkins_builds').at(-1)).toMatchObject({ job: 'TEAM/test' }))
    await waitFor(() => expect(screen.getByTestId('jenkins-job')).not.toBe(first))
    expect(classOf(screen.getByTestId('jenkins-job'))).toContain('pg-swap-in')
  })

  it('the job the page opens on, read before, comes with the page (the page swaps in, not it again inside); its builds still rise; a job picked arrives', async () => {
    opened()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    const before = render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    before.unmount()
    // The page made again (as Ops does when it opens it): what was read shows at once.
    render(<JenkinsPane jenkinsUrl={null} />)
    expect(buildRows()).toHaveLength(3)
    expect(classOf(screen.getByTestId('jenkins-job'))).not.toContain('pg-swap-in')
    expect(buildRows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
    fireEvent.change(screen.getByRole('searchbox', { name: EN['ops.jenkins.find'] }), { target: { value: 'test' } })
    fireEvent.click(jobRows()[0]!)
    await waitFor(() => expect(callsOf('jenkins_builds').at(-1)).toMatchObject({ job: 'TEAM/test' }))
    await waitFor(() => expect(classOf(screen.getByTestId('jenkins-job'))).toContain('pg-swap-in'))
  })

  it('a build the page opens on comes with its detail; its log arrives when read', async () => {
    opened()
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail(builds(5, 3))
      if (cmd === 'jenkins_console') return { text: 'Finished: SUCCESS\n', next: 18, more: false }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} open={{ job: JOB, build: 4 }} />)
    const console = await screen.findByTestId('jenkins-console')
    // The detail it is in arrives (after its skeleton): the console comes inside it, not on its own as well.
    expect(classOf(screen.getByTestId('jenkins-job'))).toContain('pg-swap-in')
    expect(classOf(console)).not.toContain('pg-swap-in')
    await waitFor(() => expect(classOf(screen.getByTestId('jenkins-log-rows'))).toBe('pg-swap-in'))
    // Opened by hand, another build's console arrives beside the list.
    fireEvent.click(buildRow(3))
    expect(classOf(screen.getByTestId('jenkins-console'))).toContain('pg-swap-in')
  })

  it('what arrived lets go of its arrival once it has played (a module shown again replays nothing), not when a row inside ends its own', async () => {
    opened()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : cmd === 'jenkins_console' ? { text: 'hello\n', next: 6, more: false } : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    const section = screen.getByTestId('jenkins-job')
    expect(classOf(section)).toContain('pg-swap-in')
    animationEnded(buildRows()[0]!)
    expect(classOf(section)).toContain('pg-swap-in')
    animationEnded(section)
    expect(classOf(section)).not.toContain('pg-swap-in')
    expect(screen.getByTestId('jenkins-job')).toBe(section)
    fireEvent.click(buildRow(3))
    const log = await waitFor(() => { const rows = screen.getByTestId('jenkins-log-rows'); expect(classOf(rows)).toBe('pg-swap-in'); return rows })
    animationEnded(screen.getByTestId('jenkins-console'))
    expect(classOf(screen.getByTestId('jenkins-console'))).not.toContain('pg-swap-in')
    animationEnded(log)
    expect(classOf(log)).toBe('')
    // The log's tab shown again: its rows arrive again, in place of the other tab's.
    fireEvent.click(screen.getByTestId('jenkins-tab-params'))
    fireEvent.click(screen.getByTestId('jenkins-tab-console'))
    expect(classOf(log)).toBe('pg-swap-in')
    expect(screen.getByTestId('jenkins-log-rows')).toBe(log)
  })

  it('read again every 5 s while one runs: the same builds mark nothing and nothing is made again; the one running carries the light', async () => {
    opened()
    const list = [build(12, { building: true, result: null }), ...builds(11, 11)]
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(list.map((one) => ({ ...one }))) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(12))
    expect(classOf(buildRow(12))).toContain('pg-working')
    expect(classOf(buildRow(11))).not.toContain('pg-working')
    await pass(MARKS_GONE)
    expect(buildRows().some(entered)).toBe(false)
    const before = { rows: buildRows(), section: screen.getByTestId('jenkins-job'), reads: callsOf('jenkins_builds').length }
    await pass(5000)
    await pass(5000)
    expect(callsOf('jenkins_builds').length).toBeGreaterThanOrEqual(before.reads + 2)
    expect(buildRows().some(entered)).toBe(false)
    expect(document.querySelector('.pg-dot-flash')).toBeNull()
    expect(buildRows().every((row, i) => row === before.rows[i])).toBe(true)
    expect(screen.getByTestId('jenkins-job')).toBe(before.section)
    expect(classOf(buildRow(12))).toContain('pg-working')
  })

  it('with nothing running, the builds are read again every 30 s and the job tree every minute, so a build someone else started shows; never while hidden', async () => {
    opened()
    let list = builds(5, 5)
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(list.map((one) => ({ ...one }))) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(5))
    expect(screen.getByTestId('jenkins-read-at').textContent).toMatch(/^Updated /)
    const reads = { builds: callsOf('jenkins_builds').length, jobs: callsOf('jenkins_list_jobs').length }
    await pass(5000)
    expect(callsOf('jenkins_builds')).toHaveLength(reads.builds)
    list = builds(6, 6)
    await pass(25_000)
    await waitFor(() => expect(buildRows()).toHaveLength(6))
    expect(callsOf('jenkins_builds')).toHaveLength(reads.builds + 1)
    expect(callsOf('jenkins_list_jobs')).toHaveLength(reads.jobs)
    await pass(30_000)
    expect(callsOf('jenkins_list_jobs')).toHaveLength(reads.jobs + 1)
    // The window hidden: nothing is read on the timer.
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
    try {
      const hidden = { builds: callsOf('jenkins_builds').length, jobs: callsOf('jenkins_list_jobs').length }
      await pass(120_000)
      expect(callsOf('jenkins_builds')).toHaveLength(hidden.builds)
      expect(callsOf('jenkins_list_jobs')).toHaveLength(hidden.jobs)
    } finally { delete (document as { hidden?: boolean }).hidden }
  })

  it('刷新 in the job header reads its builds and the job tree again at once, and settles once read', async () => {
    opened()
    let list = builds(3, 3)
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(list.map((one) => ({ ...one }))) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    const reads = { builds: callsOf('jenkins_builds').length, jobs: callsOf('jenkins_list_jobs').length }
    list = builds(4, 4)
    fireEvent.click(screen.getByTestId('jenkins-refresh'))
    await waitFor(() => expect(buildRows()).toHaveLength(4))
    expect(callsOf('jenkins_builds')).toHaveLength(reads.builds + 1)
    expect(callsOf('jenkins_list_jobs')).toHaveLength(reads.jobs + 1)
    await waitFor(() => expect(screen.getByTestId('jenkins-refresh').getAttribute('data-state')).toBe('done'))
  })

  it('a build new on a re-read pops in, one whose result changed pulses its mark, and the marks let go after a moment', async () => {
    opened()
    let list = [build(12, { building: true, result: null }), ...builds(11, 5)]
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(list) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(6))
    await pass(MARKS_GONE)
    list = [build(13, { building: true, result: null }), build(12, { result: 'FAILURE' }), ...builds(11, 5)]
    await pass(5000)
    await waitFor(() => expect(buildRows()).toHaveLength(7))
    expect(classOf(buildRow(13))).toContain('pg-item-new')
    expect(classOf(buildRow(13))).toContain('pg-working')
    expect(classOf(buildRow(12))).not.toContain('pg-item-new')
    expect(classOf(buildRow(12))).not.toContain('pg-working')
    expect(classOf(buildRow(12).querySelector('svg'))).toContain('pg-dot-flash')
    expect(classOf(buildRow(11).querySelector('svg'))).not.toContain('pg-dot-flash')
    await pass(MARKS_GONE)
    expect(buildRows().some(entered)).toBe(false)
    expect(document.querySelector('.pg-dot-flash')).toBeNull()
  })

  it('older builds asked for: the button carries the light until they are read, then they pop in under the ones there', async () => {
    opened()
    const more = held<JenkinsJobDetail>()
    tauri.answer = (cmd, args) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return (args.args as { limit?: number }).limit === 50 ? more.promise : detail(builds(60, 25))
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(25))
    await pass(MARKS_GONE)
    const older = (): HTMLButtonElement => screen.getByTestId('jenkins-older') as HTMLButtonElement
    expect(classOf(older())).not.toContain('pg-working')
    fireEvent.click(older())
    expect(classOf(older())).toContain('pg-working')
    expect(older().disabled).toBe(true)
    await act(async () => { more.give(detail(builds(60, 50))) })
    await waitFor(() => expect(buildRows()).toHaveLength(50))
    expect(buildRows().map((row) => classOf(row).includes('pg-item-new'))).toEqual([...Array.from({ length: 25 }, () => false), ...Array.from({ length: 25 }, () => true)])
    expect(classOf(older())).not.toContain('pg-working')
    expect(older().disabled).toBe(false)
  })

  it('a read again that fails keeps what was read, its console too, and says so above the builds until a read goes through', async () => {
    opened()
    let fail = false
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') { if (fail) throw opsError('UNREACHABLE', 'Jenkins did not answer.'); return detail([build(5, { building: true, result: null }), ...builds(4, 2)]) }
      if (cmd === 'jenkins_console') return { text: 'working\n', next: 8, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await pass(MARKS_GONE)
    const before = { section: screen.getByTestId('jenkins-job'), console: screen.getByTestId('jenkins-console'), rows: buildRows() }
    fail = true
    await pass(5000)
    const note = await screen.findByTestId('ops-problem')
    expect(note.textContent).toContain('Jenkins did not answer.')
    expect(classOf(note.parentElement)).toContain('pg-swap-in')
    expect(screen.getByTestId('jenkins-job')).toBe(before.section)
    expect(screen.getByTestId('jenkins-console')).toBe(before.console)
    expect(buildRows().every((row, i) => row === before.rows[i])).toBe(true)
    // Failing again by itself: the note stays as it is, arrived once.
    animationEnded(note.parentElement!)
    await pass(5000)
    expect(screen.getByTestId('ops-problem')).toBe(note)
    expect(classOf(note.parentElement)).not.toMatch(/pg-swap-in|pg-working|pg-fail/)
    fail = false
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(screen.queryByTestId('ops-problem')).toBeNull())
    expect(screen.getByTestId('jenkins-console')).toBe(before.console)
    expect(buildRows().every((row, i) => row === before.rows[i])).toBe(true)
  })

  it('that problem sits on the builds\' top edge, out of the page\'s flow, so nothing under it moves; once a read goes through it fades out', async () => {
    opened()
    let fail = false
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') { if (fail) throw opsError('UNREACHABLE', 'Jenkins did not answer.'); return detail([build(5, { building: true, result: null }), ...builds(4, 2)]) }
      if (cmd === 'jenkins_console') return { text: 'working\n', next: 8, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await pass(MARKS_GONE)
    const section = screen.getByTestId('jenkins-job')
    // The page's rows: the header, and the frame the builds and the console are in.
    const flow = Array.from(section.children)
    expect(flow).toHaveLength(2)
    fail = true
    await pass(5000)
    const note = await screen.findByTestId('ops-problem')
    const edge = screen.getByTestId('jenkins-read-problem')
    expect(edge.contains(note)).toBe(true)
    // Laid over the frame's top edge, not a row of its own above the builds.
    expect(Array.from(section.children)).toEqual(flow)
    expect(edge.parentElement).toBe(flow[1])
    expect(flow[1]!.contains(screen.getByTestId('jenkins-console'))).toBe(true)
    expect(classOf(edge).split(' ')).toContain('absolute')
    // Beside the console it keeps to the list's width; one line.
    expect(classOf(edge)).toContain('lg:max-w-[248px]')
    expect(classOf(edge)).toContain('[&_[role=alert]]:flex-nowrap')
    expect(edge.title).toBe('Jenkins did not answer.')
    expect(edge.hasAttribute('inert')).toBe(false)
    motion(true)
    fail = false
    fireEvent.click(within(note).getByRole('button', { name: EN['ops.common.retry'] }))
    // Read: it fades out, saying what it said, out of reach on the way; then it is gone, and the page's rows are as they were.
    await waitFor(() => expect(classOf(screen.getByTestId('jenkins-read-problem'))).toContain('pg-leave'))
    expect(screen.getByTestId('jenkins-read-problem')).toBe(edge)
    expect(edge.hasAttribute('inert')).toBe(true)
    expect(within(edge).getByTestId('ops-problem').textContent).toContain('Jenkins did not answer.')
    await pass(150)
    expect(screen.queryByTestId('jenkins-read-problem')).toBeNull()
    expect(Array.from(section.children)).toEqual(flow)
  })

  it('a console closed fades out beside the list, and then the list fades into its whole width; opened, the list fades into its narrow shape, the build picked kept in sight', async () => {
    opened()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(25, 25)) : cmd === 'jenkins_console' ? { text: 'hello\n', next: 6, more: false } : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(25))
    await pass(MARKS_GONE)
    const list = (): string => classOf(screen.getByTestId('jenkins-builds-rows'))
    expect(list()).toBe('')
    motion(true)
    const picked = buildRow(3)
    fireEvent.click(picked)
    expect(list()).toBe('pg-route-a')
    // Fading is all the box does: it is what scrolls.
    expect(classOf(screen.getByTestId('jenkins-builds'))).not.toMatch(/pg-/)
    expect(vi.mocked(window.HTMLElement.prototype.scrollIntoView).mock.contexts).toContain(picked)
    await pass(MARKS_GONE)
    expect(list()).toBe('')
    fireEvent.click(screen.getByTestId('jenkins-console-close'))
    const leaving = screen.getByTestId('jenkins-console')
    expect(classOf(leaving)).toContain('pg-leave')
    expect(leaving.hasAttribute('inert')).toBe(true)
    // The list keeps its shape beside it until it is gone.
    expect(list()).toBe('')
    expect(buildRows()).toHaveLength(25)
    await pass(150)
    expect(screen.queryByTestId('jenkins-console')).toBeNull()
    expect(list()).toBe('pg-route-b')
    // Opened again at once: the other name, so the fade plays again.
    fireEvent.click(buildRow(3))
    expect(list()).toBe('pg-route-a')
  })

  it('a console opened under the list (a narrow window) is brought into view; one beside it scrolls nothing', async () => {
    opened()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(5, 3)) : cmd === 'jenkins_console' ? { text: 'hello\n', next: 6, more: false } : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    let under = true
    // The list from 100 to 600; the console beside it starts where it does, under it below it.
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = this.getAttribute('data-testid') === 'jenkins-console' && under ? 700 : 100
      return { top, bottom: top + 500, left: 0, right: 400, width: 400, height: 500, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })
    const scrolled = vi.mocked(window.HTMLElement.prototype.scrollIntoView)
    fireEvent.click(buildRow(4))
    expect(scrolled.mock.contexts).toContain(screen.getByTestId('jenkins-console'))
    fireEvent.click(screen.getByTestId('jenkins-console-close'))
    under = false
    scrolled.mockClear()
    fireEvent.click(buildRow(3))
    expect(scrolled.mock.contexts).not.toContain(screen.getByTestId('jenkins-console'))
  })

  it('mark nothing on a page kept out of sight', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ favourites: [JOB], recent: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(5, 5)) : undefined)
    render(<PaneShown.Provider value={false}><JenkinsPane jenkinsUrl={null} /></PaneShown.Provider>)
    await waitFor(() => expect(buildRows()).toHaveLength(5))
    expect([...jobRows(), ...buildRows()].some(entered)).toBe(false)
    // What arrived while out of sight is simply there when the page comes back.
    expect(classOf(screen.getByTestId('jenkins-job'))).not.toContain('pg-swap-in')
  })
})

describe('a trigger', () => {
  const start = async (): Promise<void> => {
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
  }
  const page = (): HTMLElement => screen.getByTestId('jenkins-trigger')

  it('the button pressed carries the light while Jenkins answers and shakes when it refuses; once queued the Build button carries it until the build shows, then settles, and that build pops in', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    let list = builds(15, 3)
    let asked = held<{ queueId: number | null }>()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(list) : cmd === 'jenkins_trigger' ? asked.promise : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await start()
    const confirm = (): HTMLButtonElement => screen.getByTestId('jenkins-trigger-confirm') as HTMLButtonElement
    expect(classOf(confirm())).toContain('pg-working')
    expect(confirm().disabled).toBe(true)
    await act(async () => { asked.refuse(opsError('FORBIDDEN', 'Not allowed here.')) })
    // Refused: the form stays, its button shakes, and nothing is waited for.
    await waitFor(() => expect(classOf(confirm())).toContain('pg-fail'))
    expect(confirm().disabled).toBe(false)
    expect(classOf(page())).not.toContain('pg-working')
    asked = held()
    fireEvent.click(confirm())
    expect(classOf(confirm())).toContain('pg-working')
    await act(async () => { asked.give({ queueId: 77 }) })
    await waitFor(() => expect(screen.queryByTestId('jenkins-trigger-confirm')).toBeNull())
    expect(callsOf('jenkins_trigger')).toHaveLength(2)
    // Queued: the wait shows on the Build button, in motion and (for a person who asked for less) as a ring.
    expect(classOf(page())).toContain('pg-working')
    expect(classOf(page())).toContain('motion-reduce:ring-2')
    expect(page().getAttribute('aria-busy')).toBe('true')
    // Jenkins holds the build back: the first read after has nothing new, and the light stays on.
    await pass(1600)
    expect(classOf(page())).toContain('pg-working')
    list = [build(16, { building: true, result: null }), ...builds(15, 3)]
    await pass(2600)
    await waitFor(() => expect(buildRows()).toHaveLength(4))
    expect(classOf(buildRow(16))).toContain('pg-item-new')
    expect(classOf(buildRow(16))).toContain('pg-working')
    expect(classOf(page())).toContain('pg-done')
    expect(classOf(page())).not.toContain('pg-working')
    expect(page().getAttribute('aria-busy')).toBeNull()
    await pass(MARKS_GONE)
    expect(classOf(page())).not.toContain('pg-done')
  })

  it('a build that never shows is waited for no longer than half a minute, and then nothing is said to have settled', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(15, 3)) : cmd === 'jenkins_trigger' ? { queueId: null } : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await start()
    await waitFor(() => expect(classOf(page())).toContain('pg-working'))
    const reads = callsOf('jenkins_builds').length
    await pass(30_100)
    expect(classOf(page())).not.toMatch(/pg-working|pg-done|pg-fail/)
    const waited = callsOf('jenkins_builds').length
    expect(waited).toBeGreaterThan(reads)
    await pass(20_000)
    expect(callsOf('jenkins_builds')).toHaveLength(waited)
  })

  it('the form fades out when it closes, out of reach on the way, focus back where it was; at once for a person who asked for less motion', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const asked = held<{ queueId: number | null }>()
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(15, 3)) : cmd === 'jenkins_trigger' ? asked.promise : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    const open = async (): Promise<HTMLElement> => {
      const opener = await screen.findByTestId('jenkins-trigger')
      opener.focus()
      fireEvent.click(opener)
      return screen.getByRole('dialog')
    }
    const frame = (dialog: HTMLElement): HTMLElement => dialog.closest<HTMLElement>('[data-leaving]')!
    motion(true)
    let dialog = await open()
    expect(frame(dialog).dataset.leaving).toBe('false')
    expect(frame(dialog).hasAttribute('inert')).toBe(false)
    expect(classOf(dialog)).not.toContain('pg-leave')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    // The sheet and its scrim fade out; the frame, the box a tall form scrolls in, only goes out of reach.
    expect(classOf(dialog)).toContain('pg-leave')
    expect(classOf(dialog.previousElementSibling)).toContain('pg-leave')
    expect(classOf(frame(dialog))).not.toContain('pg-leave')
    expect(frame(dialog).dataset.leaving).toBe('true')
    expect(frame(dialog).hasAttribute('inert')).toBe(true)
    // Closed twice: still one closing, and then it is gone.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.getByRole('dialog')).toBe(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(document.activeElement).toBe(page())
    // Taken by Jenkins: it fades out the same way, and a second press on the way out asks for nothing.
    dialog = await open()
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    await act(async () => { asked.give({ queueId: 1 }) })
    await waitFor(() => expect(classOf(dialog)).toContain('pg-leave'))
    expect(frame(dialog).hasAttribute('inert')).toBe(true)
    fireEvent.click(screen.getByTestId('jenkins-trigger-confirm'))
    fireEvent.submit(screen.getByTestId('jenkins-params'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(callsOf('jenkins_trigger')).toHaveLength(1)
    motion(false)
    dialog = await open()
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(page())
  })

  it('the form opens with its default picks as they were; a choice ticked after pops its chip in, a pick taken off and ticked again too', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const services = { name: 'SERVICES', kind: 'ExtendedChoiceParameterDefinition', description: '', default: 'auth', choices: ['auth', 'payment', 'wallet'], multiple: true }
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3), { parameters: [services] }) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const list = screen.getByTestId('jenkins-checklist-SERVICES')
    const chip = (v: string): HTMLElement => within(list).getByRole('button', { name: EN['ops.jenkins.unpick'].replace('{v}', v) }).parentElement!
    const tick = (v: string): void => { fireEvent.click(within(list).getByRole('checkbox', { name: v })) }
    expect(classOf(chip('auth'))).not.toContain('pg-item-new')
    tick('wallet')
    expect(classOf(chip('wallet'))).toContain('pg-item-new')
    expect(classOf(chip('auth'))).not.toContain('pg-item-new')
    tick('auth')
    expect(within(list).queryByRole('button', { name: EN['ops.jenkins.unpick'].replace('{v}', 'auth') })).toBeNull()
    tick('auth')
    expect(classOf(chip('auth'))).toContain('pg-item-new')
  })

  it('刷新 in the form reads the parameters again: a new choice shows, what was typed and ticked stays, a pick Jenkins dropped is taken off', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const namespace = { name: 'NAMESPACE', kind: 'StringParameterDefinition', description: '', default: '', choices: [], multiple: false }
    let choices = ['auth', 'payment', 'wallet']
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds'
      ? detail(builds(3, 3), { parameters: [namespace, { name: 'SERVICES', kind: 'ExtendedChoiceParameterDefinition', description: '', default: 'auth', choices: [...choices], multiple: true }] }) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const list = (): HTMLElement => screen.getByTestId('jenkins-checklist-SERVICES')
    const ticked = (v: string): boolean => (within(list()).getByRole('checkbox', { name: v }) as HTMLInputElement).checked
    fireEvent.change(screen.getByLabelText('NAMESPACE'), { target: { value: 'swim-a' } })
    fireEvent.click(within(list()).getByRole('checkbox', { name: 'wallet' }))
    expect(ticked('wallet')).toBe(true)
    choices = ['auth', 'payment', 'risk']
    const reads = callsOf('jenkins_builds').length
    fireEvent.click(screen.getByTestId('jenkins-form-refresh'))
    await waitFor(() => expect(within(list()).getByRole('checkbox', { name: 'risk' })).toBeTruthy())
    expect(callsOf('jenkins_builds')).toHaveLength(reads + 1)
    expect(within(list()).queryByRole('checkbox', { name: 'wallet' })).toBeNull()
    expect(ticked('auth')).toBe(true)
    expect((screen.getByLabelText('NAMESPACE') as HTMLInputElement).value).toBe('swim-a')
    await waitFor(() => expect(screen.getByTestId('jenkins-form-refresh').getAttribute('data-state')).toBe('done'))
  })

  it('a checklist search that finds nothing says so, the line arriving', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    const services = { name: 'SERVICES', kind: 'ExtendedChoiceParameterDefinition', description: '', default: null, choices: ['auth', 'payment', 'wallet'], multiple: true }
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3), { parameters: [services] }) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const list = screen.getByTestId('jenkins-checklist-SERVICES')
    fireEvent.change(within(list).getByRole('searchbox'), { target: { value: 'nothing-like-it' } })
    const none = within(list).getByText(EN['ops.jenkins.no_choice'])
    expect(classOf(none)).toContain('pg-swap-in')
    animationEnded(none)
    expect(classOf(none)).not.toContain('pg-swap-in')
  })

  it('the form opens as every Ops form does, a sheet that rises and settles, focus inside it', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : cmd === 'jenkins_builds' ? detail(builds(3, 3)) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    fireEvent.click(await screen.findByTestId('jenkins-trigger'))
    const sheet = screen.getByRole('dialog')
    expect(classOf(sheet)).toContain('pg-sheet-in')
    expect(classOf(sheet)).not.toContain('pg-dialog-in')
    expect(sheet.contains(document.activeElement)).toBe(true)
    // Its scrim closes it.
    fireEvent.click(sheet.previousElementSibling!)
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('a build\'s console', () => {
  const opened = (): void => { setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] })) }
  const state = (): HTMLElement => screen.getByTestId('jenkins-console-state')
  const stage = (name: string): HTMLElement => screen.getAllByTestId('jenkins-stage').find((one) => one.textContent?.startsWith(name))!

  it('arrives beside the list, its log as one block once read; a stage that starts later pops its name in and the one that ended pulses its mark; no line moves', async () => {
    opened()
    const first = held<unknown>()
    const pieces: unknown[] = [first.promise, { text: '[Pipeline] }\n[Pipeline] { (Build)\ncompiling\n', next: 80, more: true }]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return pieces.shift() ?? { text: '', next: 80, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    expect(classOf(screen.getByTestId('jenkins-console'))).toContain('pg-swap-in')
    // Nothing read yet: nothing to arrive.
    expect(classOf(screen.getByTestId('jenkins-log-rows'))).toBe('')
    await act(async () => { first.give({ text: '[Pipeline] { (Checkout)\n > git fetch\n', next: 40, more: true }) })
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(1))
    expect(classOf(screen.getByTestId('jenkins-log-rows'))).toBe('pg-swap-in')
    // The scrolling box itself never moves.
    expect(classOf(screen.getByTestId('jenkins-log'))).not.toMatch(/pg-(swap|rise|item)/)
    expect(stage('Checkout').innerHTML).not.toMatch(/pg-item-new|pg-rise-item|pg-dot-flash/)
    await pass(1600)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(2))
    expect(classOf(within(stage('Build')).getByText('Build'))).toContain('pg-item-new')
    expect(classOf(stage('Build').querySelector('svg'))).not.toContain('pg-dot-flash')
    expect(classOf(stage('Checkout').querySelector('svg'))).toContain('pg-dot-flash')
    expect(classOf(within(stage('Checkout')).getByText('Checkout'))).not.toContain('pg-item-new')
    const lines = [...document.querySelectorAll('[data-line]')]
    expect(lines.length).toBeGreaterThan(0)
    expect(lines.some((line) => /pg-/.test(line.outerHTML))).toBe(false)
    // The other tab's content arrives in place of the log.
    fireEvent.click(screen.getByTestId('jenkins-tab-params'))
    expect(classOf(screen.getByText(EN['ops.jenkins.no_params_used']).parentElement)).toContain('pg-swap-in')
  })

  it('a stage that starts after a first piece with none pops its name in', async () => {
    opened()
    const pieces: unknown[] = [{ text: 'Started by someone\n', next: 19, more: true }, { text: '[Pipeline] { (Checkout)\n > git fetch\n', next: 60, more: true }]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return pieces.shift() ?? { text: '', next: 60, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await waitFor(() => expect(classOf(screen.getByTestId('jenkins-log-rows'))).toBe('pg-swap-in'))
    expect(screen.queryAllByTestId('jenkins-stage')).toHaveLength(0)
    await pass(1600)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage').length).toBeGreaterThan(0))
    expect(classOf(within(stage('Checkout')).getByText('Checkout'))).toContain('pg-item-new')
  })

  it('a long log whose oldest lines are let go moves no stage: none pops in again, none pulses', async () => {
    opened()
    const pieces: unknown[] = [
      { text: `[Pipeline] { (Checkout)\n${'a\n'.repeat(10)}[Pipeline] { (Build)\n${'b\n'.repeat(10)}`, next: 1, more: true },
      // Just enough that Checkout's 11 lines go, the oldest: what is kept starts at Build's header.
      { text: 'b\n'.repeat(KEEP_CONSOLE_LINES - 12), next: 2, more: true },
    ]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return pieces.shift() ?? { text: '', next: 2, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(2))
    await pass(MARKS_GONE)
    expect(document.querySelector('.pg-dot-flash, .pg-item-new')).toBeNull()
    await pass(500)
    await screen.findByTestId('jenkins-dropped')
    expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(1)
    expect(stage('Build').outerHTML).not.toMatch(/pg-item-new|pg-dot-flash/)
  })

  it('a log caught up on in cut pieces is all known: none of its stages pops in or pulses; one that starts after does', async () => {
    opened()
    const pieces: unknown[] = [
      { text: '[Pipeline] { (Checkout)\n > git fetch\n', next: 40, more: true, cut: true },
      { text: '[Pipeline] { (Build)\ncompiling\n', next: 80, more: true, cut: true },
      // The rest of what was there: the build still runs.
      { text: '[Pipeline] { (Deploy)\nshipping\n', next: 120, more: true, cut: false },
      { text: '[Pipeline] { (Verify)\nchecking\n', next: 160, more: true, cut: false },
    ]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return pieces.shift() ?? { text: '', next: 160, more: true, cut: false }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    await pass(MARKS_GONE)
    fireEvent.click(buildRow(5))
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(3))
    expect(screen.getAllByTestId('jenkins-stage').map((one) => one.innerHTML).join('')).not.toMatch(/pg-item-new|pg-dot-flash/)
    await pass(1600)
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage')).toHaveLength(4))
    expect(classOf(within(stage('Verify')).getByText('Verify'))).toContain('pg-item-new')
    expect(classOf(stage('Deploy').querySelector('svg'))).toContain('pg-dot-flash')
    expect([stage('Checkout'), stage('Build')].map((one) => one.innerHTML).join('')).not.toMatch(/pg-item-new|pg-dot-flash/)
  })

  /** A running build's log, then just enough lines that the oldest `drop` go (its view taken back to the top). */
  const trimmed = async (head: string, drop: number): Promise<void> => {
    const lines = head.split('\n').length
    const pieces: unknown[] = [{ text: head, next: 1, more: true }, { text: 'b\n'.repeat(KEEP_CONSOLE_LINES - lines + drop), next: 2, more: true }]
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return pieces.shift() ?? { text: '', next: 2, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await waitFor(() => expect(screen.getAllByTestId('jenkins-stage').length).toBeGreaterThan(0))
    await pass(MARKS_GONE)
    expect(screen.getAllByTestId('jenkins-stage').map((one) => one.outerHTML).join('')).not.toMatch(/pg-item-new|pg-dot-flash/)
    await pass(500)
    expect((await screen.findByTestId('jenkins-dropped')).textContent).toContain(String(drop))
    const box = screen.getByTestId('jenkins-log')
    box.scrollTop = 0
    fireEvent.scroll(box)
  }

  it('a long log let go of inside a stage: what is left of it, now before the first stage, does not pop in', async () => {
    opened()
    await trimmed(`[Pipeline] { (Checkout)\n${'a\n'.repeat(10)}[Pipeline] { (Build)\n${'b\n'.repeat(10)}`, 5)
    expect(stage(EN['ops.jenkins.start']).textContent).toContain(EN['ops.jenkins.lines_n_other'].replace('{count}', '6'))
    expect(screen.getAllByTestId('jenkins-stage').map((one) => one.outerHTML).join('')).not.toMatch(/pg-item-new|pg-dot-flash/)
  })

  it('a long log let go of inside a stage with an error: the part before the first stage, now that rest, does not pulse', async () => {
    opened()
    await trimmed(`Started by someone\n[Pipeline] { (Checkout)\n${'a\n'.repeat(3)}npm ERR! 404\n${'a\n'.repeat(6)}[Pipeline] { (Build)\n${'b\n'.repeat(10)}`, 3)
    expect(stage(EN['ops.jenkins.start']).dataset.state).toBe('bad')
    expect(screen.getAllByTestId('jenkins-stage').map((one) => one.outerHTML).join('')).not.toMatch(/pg-item-new|pg-dot-flash/)
  })

  it('its tab shown again brings its search, the jump to the first error and how the build ended in with its rows; the jump popped in only when the error first showed', async () => {
    opened()
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { result: 'FAILURE' }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return { text: 'npm ERR! 404\nFinished: FAILURE\n', next: 30, more: false }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    const jump = await screen.findByTestId('jenkins-first-error')
    expect(classOf(jump)).toContain('pg-item-new')
    const end = await screen.findByTestId('jenkins-end')
    const search = (): HTMLElement => screen.getByTestId('jenkins-find').closest('label')!
    expect(classOf(search())).not.toContain('pg-swap-in')
    animationEnded(jump)
    animationEnded(end)
    expect(classOf(jump)).not.toMatch(/pg-item-new|pg-swap-in/)
    fireEvent.click(screen.getByTestId('jenkins-tab-params'))
    fireEvent.click(screen.getByTestId('jenkins-tab-console'))
    expect(classOf(screen.getByTestId('jenkins-first-error'))).toContain('pg-swap-in')
    expect(classOf(screen.getByTestId('jenkins-first-error'))).not.toContain('pg-item-new')
    expect(classOf(search())).toContain('pg-swap-in')
    expect(classOf(end)).toContain('pg-swap-in')
    animationEnded(search())
    expect(classOf(search())).not.toContain('pg-swap-in')
    expect(classOf(end)).not.toContain('pg-swap-in')
  })

  it('a jump marks the line it landed on; a search takes the mark to its hit, and away when it finds nothing', async () => {
    opened()
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { result: 'FAILURE' }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return { text: 'npm ERR! 404\nFinished: FAILURE\n', next: 30, more: false }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    const landed = (): string[] => [...document.querySelectorAll('[data-line]')].filter((line) => classOf(line).includes('ring-inset')).map((line) => line.getAttribute('data-line')!)
    fireEvent.click(await screen.findByTestId('jenkins-first-error'))
    expect(landed()).toEqual(['0'])
    fireEvent.change(screen.getByTestId('jenkins-find'), { target: { value: 'Finished' } })
    expect(landed()).toEqual(['1'])
    fireEvent.change(screen.getByTestId('jenkins-find'), { target: { value: 'nothing-like-it' } })
    expect(landed()).toEqual([])
  })

  it('a build that ends while its console is open pulses the state\'s mark, and how it ended arrives under the log', async () => {
    opened()
    let ended = false
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([ended ? build(5, { result: 'FAILURE' }) : build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return ended ? { text: 'Finished: FAILURE\n', next: 27, more: false } : { text: '', next: 9, more: true }
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await pass(MARKS_GONE)
    expect(screen.queryByTestId('jenkins-end')).toBeNull()
    expect(document.querySelector('.pg-dot-flash')).toBeNull()
    ended = true
    await pass(1600)
    const end = await screen.findByTestId('jenkins-end')
    expect(classOf(end)).toContain('pg-swap-in')
    expect(classOf(state().querySelector('svg'))).toContain('pg-dot-flash')
    expect(classOf(state())).not.toMatch(/pg-working|pg-done|pg-fail/)
    expect(classOf(buildRow(5).querySelector('svg'))).toContain('pg-dot-flash')
  })

  it('an abort: the build\'s state carries the light until Jenkins says it stopped, then settles, and the list\'s mark pulses', async () => {
    opened()
    let list = [build(5, { building: true, result: null }), ...builds(4, 2)]
    const asked = held<unknown>()
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail(list)
      if (cmd === 'jenkins_console') return { text: '', next: 0, more: true }
      if (cmd === 'jenkins_abort') return asked.promise
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    await pass(MARKS_GONE)
    expect(classOf(state())).not.toMatch(/pg-working|pg-done|pg-fail/)
    fireEvent.click(screen.getByTestId('jenkins-abort'))
    expect(callsOf('jenkins_abort')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('jenkins-abort-confirm'))
    // Said yes: the question is gone and the state shows the abort on its way.
    expect(screen.queryByTestId('jenkins-abort-confirm')).toBeNull()
    expect(callsOf('jenkins_abort')).toEqual([{ job: JOB, build: 5 }])
    expect(classOf(state())).toContain('pg-working')
    // Without motion the abort on its way is a ring; and Jenkins can be asked again (it sometimes needs it).
    expect(classOf(state())).toContain('motion-reduce:ring-1')
    expect((screen.getByTestId('jenkins-abort') as HTMLButtonElement).disabled).toBe(false)
    list = [build(5, { result: 'ABORTED' }), ...builds(4, 2)]
    await act(async () => { asked.give(null) })
    await waitFor(() => expect(buildRow(5).dataset.tone).toBe('stop'))
    expect(classOf(state())).toContain('pg-done')
    expect(classOf(state())).not.toContain('pg-working')
    // One motion on the state for an abort's end: the settle. The list's mark pulses as for any changed result.
    expect(classOf(state().querySelector('svg'))).not.toContain('pg-dot-flash')
    expect(classOf(buildRow(5).querySelector('svg'))).toContain('pg-dot-flash')
    expect(classOf(buildRow(5))).not.toContain('pg-working')
    expect(screen.queryByTestId('jenkins-abort')).toBeNull()
    // Nor after the settle has let go (it does so before the list's marks do): the state's mark never pulses for it.
    for (let at = 0; at <= 1100; at += 100) {
      expect(classOf(state().querySelector('svg')), `${at} ms after`).not.toContain('pg-dot-flash')
      await pass(100)
    }
    expect(classOf(state())).not.toContain('pg-done')
  })

  it('an abort Jenkins refuses shakes the build\'s state, the build still running', async () => {
    opened()
    tauri.answer = (cmd) => {
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return detail([build(5, { building: true, result: null }), ...builds(4, 2)])
      if (cmd === 'jenkins_console') return { text: '', next: 0, more: true }
      if (cmd === 'jenkins_abort') throw opsError('FORBIDDEN', 'Not allowed here.')
      return undefined
    }
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows()).toHaveLength(3))
    fireEvent.click(buildRow(5))
    fireEvent.click(screen.getByTestId('jenkins-abort'))
    fireEvent.click(screen.getByTestId('jenkins-abort-confirm'))
    await waitFor(() => expect(classOf(state())).toContain('pg-fail'))
    expect(classOf(state())).not.toMatch(/pg-working|motion-reduce:ring/)
    expect(buildRow(5).dataset.tone).toBe('run')
  })
})

describe('a rerun', () => {
  const rerunOn = (n: number): HTMLElement => buildRow(n).parentElement!.querySelector<HTMLElement>('[data-testid="jenkins-rerun-row"]')!
  const start = (): HTMLButtonElement => screen.getByTestId('jenkins-rerun-start') as HTMLButtonElement
  const params = [{ name: 'BRANCH', kind: 'StringParameterDefinition', description: '', default: '', choices: [], multiple: false }]
  const b3 = build(3, { parameters: { BRANCH: 'main', OLD: 'x' } })
  const checked = (list: JenkinsBuild[]): JenkinsJobDetail => detail(list, { parameters: params, rerun: { fromBuild: 3, blocked: false, rows: [{ name: 'BRANCH', state: 'same', old: 'main', send: 'main' }, { name: 'OLD', state: 'removed', old: 'x' }] } })
  const serve = (check: () => unknown, trigger: () => unknown = () => ({ queueId: 9 }), list = (): JenkinsBuild[] => [b3]): void => {
    tauri.answer = (cmd, args) => {
      const asked = args.args as Record<string, unknown>
      if (cmd === 'jenkins_list_jobs') return read(TREE)
      if (cmd === 'jenkins_builds') return asked.rerun_of ? check() : detail(list(), { parameters: params })
      if (cmd === 'jenkins_trigger') return trigger()
      return undefined
    }
  }
  const opened = async (): Promise<void> => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ recent: [JOB] }))
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(buildRows().length).toBeGreaterThan(0))
  }

  it('rises in over its scrim; the check carries the light on its summary, then what differs swaps in and its reasons fade in; it fades out as it closes, at once for a person who asked for less motion', async () => {
    const check = held<unknown>()
    serve(() => check.promise)
    motion(true)
    await opened()
    fireEvent.click(rerunOn(3))
    const dialog = screen.getByRole('dialog')
    expect(classOf(dialog)).toContain('pg-dialog-in')
    expect(classOf(dialog.previousElementSibling)).toContain('pg-scrim-in')
    const summary = screen.getByTestId('jenkins-rerun-summary')
    expect(classOf(summary)).toContain('pg-working')
    // Before the check nothing in the table moves.
    expect(screen.getByTestId('jenkins-rerun-dialog').innerHTML).not.toMatch(/pg-swap-in|pg-message-in/)
    await act(async () => { check.give(checked([b3])) })
    await waitFor(() => expect(classOf(summary)).not.toContain('pg-working'))
    expect(classOf(summary.firstElementChild)).toContain('pg-swap-in')
    const [same, removed] = screen.getAllByTestId('jenkins-rerun-param')
    expect(classOf(same!.children[1])).not.toContain('pg-swap-in')
    expect(same!.children[2]).toBeUndefined()
    expect(classOf(removed!.children[1])).toContain('pg-swap-in')
    expect(classOf(removed!.children[2])).toContain('pg-message-in')
    // Closed: it fades out, out of reach on the way, then goes.
    fireEvent.keyDown(dialog, { key: 'Escape' })
    const frame = dialog.closest<HTMLElement>('[data-leaving]')!
    expect(classOf(frame)).toContain('pg-leave')
    expect(frame.hasAttribute('inert')).toBe(true)
    expect(screen.getByRole('dialog')).toBe(dialog)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    motion(false)
    fireEvent.click(rerunOn(3))
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('开始 carries the light while Jenkins answers and shakes when it refuses; the Build button carries it until the build that left its queue item shows, which pops in', async () => {
    let list = [b3]
    let asked = held<unknown>()
    serve(() => checked(list), () => asked.promise, () => list)
    await opened()
    fireEvent.click(rerunOn(3))
    await waitFor(() => expect(start().disabled).toBe(false))
    fireEvent.click(start())
    expect(classOf(start())).toContain('pg-working')
    await act(async () => { asked.refuse(opsError('FORBIDDEN', 'Not allowed here.')) })
    await waitFor(() => expect(classOf(start())).toContain('pg-fail'))
    asked = held()
    fireEvent.click(start())
    await act(async () => { asked.give({ queueId: 9 }) })
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
    const page = screen.getByTestId('jenkins-trigger')
    expect(classOf(page)).toContain('pg-working')
    list = [build(4, { queueId: 9, rerunOf: { build: 3, source: 'penguin' } }), b3]
    await pass(1600)
    await waitFor(() => expect(buildRows()).toHaveLength(2))
    expect(classOf(buildRow(4))).toContain('pg-item-new')
    expect(classOf(page)).toContain('pg-done')
  })

  it('先改一下: the popup fades out, then the build form rises in its place as every Ops form does', async () => {
    serve(() => checked([b3]))
    motion(true)
    await opened()
    fireEvent.click(rerunOn(3))
    await waitFor(() => expect(start().disabled).toBe(false))
    fireEvent.click(screen.getByTestId('jenkins-rerun-edit'))
    expect(classOf(screen.getByTestId('jenkins-rerun-dialog').closest('[data-leaving]'))).toContain('pg-leave')
    const form = await screen.findByTestId('jenkins-params')
    expect(classOf(form.closest('[role="dialog"]'))).toContain('pg-sheet-in')
    expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull()
  })
})

describe('Jenkins\' motion classes', () => {
  it('are all the shared vocabulary\'s: each one it names is in the motion stylesheet', () => {
    const css = readFileSync('src/workbench/components/page/motion.css', 'utf8')
    const source = ['JenkinsPane.tsx', 'JenkinsTrigger.tsx'].map((file) => readFileSync(`src/workbench/vault/${file}`, 'utf8')).join('\n')
    const named = new Set([...source.matchAll(/(?<![\w-])pg-(?!ly-)[a-z-]+/g)].map((found) => found[0]))
    expect([...named].sort()).toEqual(['pg-item-new', 'pg-leave', 'pg-message-in', 'pg-rise-item', 'pg-route-a', 'pg-route-b', 'pg-scrim-in', 'pg-sheet-in', 'pg-swap-in', 'pg-working'])
    for (const name of named) expect(css, name).toContain(`.${name}`)
  })
})

describe('nothing picked yet', () => {
  it('says what the page is for in steps, lists every top folder, and its buttons reach the search and the folders', async () => {
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(treeRows().map((row) => row.textContent)).toEqual(['TEAM', 'OTHER']))
    const empty = screen.getByTestId('jenkins-pick')
    expect(within(empty).getByText(EN['ops.jenkins.pick_title'])).toBeTruthy()
    expect(within(empty).getAllByRole('listitem').map((li) => li.querySelector('b')!.textContent)).toEqual([EN['ops.jenkins.step_find'], EN['ops.jenkins.step_star'], EN['ops.jenkins.step_build']])
    expect(screen.getByTestId('jenkins-star-tip').textContent).toBe(EN['ops.jenkins.no_favourites'])
    fireEvent.click(screen.getByTestId('jenkins-find-job'))
    expect(document.activeElement).toBe(within(screen.getByTestId('jenkins-list')).getByRole('searchbox'))
    fireEvent.click(screen.getByTestId('jenkins-browse'))
    expect(document.activeElement).toBe(treeRows()[0])
  })

  it('with favourites: they head the list, and the steps leave out starring', async () => {
    setPersistedValue(OPS_LOCAL_KEY, JSON.stringify({ favourites: [JOB] }))
    tauri.answer = (cmd) => (cmd === 'jenkins_list_jobs' ? read(TREE) : undefined)
    render(<JenkinsPane jenkinsUrl={null} />)
    await waitFor(() => expect(jobRows().map((row) => row.title)).toEqual([JOB]))
    expect(screen.queryByTestId('jenkins-star-tip')).toBeNull()
    const empty = screen.getByTestId('jenkins-pick')
    expect(within(empty).getByText(EN['ops.jenkins.pick_favs'])).toBeTruthy()
    expect(within(empty).getAllByRole('listitem')).toHaveLength(2)
  })
})
