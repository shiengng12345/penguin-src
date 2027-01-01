import { readFileSync } from 'node:fs'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useRef, useState, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
const storageAtStart = vi.hoisted(() => (cmd: string): unknown => (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : cmd.startsWith('db_count_') ? 0 : undefined))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => { tauri.calls.push({ cmd, args }); return (await tauri.answer(cmd, args)) ?? (cmd === 'ops_capabilities' ? PLACES.direct : storageAtStart(cmd)) }),
}))

// What Rust answers for a place reached directly (every operation direct), unless a test says otherwise.
import { PLACES } from '@/test/capability-fixtures'
import { deletePersistedValue } from '@/lib/app-persistence'
import { SlideMark } from '../components/page'
import { en as EN } from '../lib/i18n/en'
import { listSites } from '../sites/sitesApi'
import { SiteEnvironmentPicker } from '../client/SiteEnvironmentPicker'
import { NO_ENVIRONMENT_LISTS, siteListsOf } from '../client/siteLists'
import { ArgoPane } from './ArgoPane'
import { Caps } from './capabilities'
import { ArgoPodLogs } from './ArgoPodLogs'
import { nextListMarks, OUTCOME_MS, STAGGER_CAP, useEntrance, useLeaving, useListMotion, useMoves, useNoReplay, useSettle, type ListMarks } from './motion'
import type { ArgoApp, ArgoAppDetail, ArgoTreeNode, OpsError } from './opsApi'
import { resetOpsCache } from './opsCache'
import { OPS_LOCAL_KEY } from './opsLocal'
import { OpsModule } from './OpsModule'
import { PaneShown } from './paneState'
import { RefreshButton } from './parts'

const opsError = (code: string, en: string): OpsError => ({ code, message_zh: en, message_en: en, retryable: false })
const callsOf = (cmd: string) => tauri.calls.filter((call) => call.cmd === cmd)
const PLACE = { site: 'CP', env: 'QAT' }

const app = (name: string, level: 'problem' | 'busy' | 'ok', health: string): ArgoApp =>
  ({ name, project: 'default', namespace: 'fpms', health, sync: 'Synced', operation: null, revision: 'abc1234', autoSync: false, verdict: { level, zh: `${name} 句`, en: `${name} sentence` } })
const node = (uid: string, kind: string, patch: Partial<ArgoTreeNode>): ArgoTreeNode =>
  ({ uid, group: '', kind, namespace: 'fpms', name: uid, health: '', message: '', reason: null, parents: [], createdAt: null, revision: null, version: 'v1', images: [], nodeName: null, containers: null, ...patch })
/** One app with one Deployment (`dep`), its ReplicaSet and two pods, the second one standing as asked. */
const detail = (name: string, pod: 'Degraded' | 'Progressing' | 'Healthy', operation: string | null = null): ArgoAppDetail => ({
  ...app(name, pod === 'Healthy' ? 'ok' : 'problem', pod), operation, repo: 'git@example.invalid:demo/deploy.git', path: 'qat/demo', targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
  resources: [], pods: [{ name: 'demo-1', namespace: 'fpms', health: 'Healthy' }, { name: 'demo-2', namespace: 'fpms', health: pod }],
  tree: [
    node('dep', 'Deployment', { name: 'demo', health: pod }),
    node('rs', 'ReplicaSet', { name: 'demo-7bc8', parents: ['dep'], revision: '12' }),
    node('p1', 'Pod', { name: 'demo-1', parents: ['rs'], health: 'Healthy' }),
    node('p2', 'Pod', { name: 'demo-2', parents: ['rs'], health: pod }),
  ],
  history: [{ id: 5, revision: 'abc1234', deployedAt: '2026-11-23T00:00:00Z', repo: '', path: 'qat' }, { id: 4, revision: 'def5678', deployedAt: '2026-11-22T00:00:00Z', repo: '', path: 'qat' }],
})

/** A browser that wants motion (or not): the closing fades read it. */
function wantMotion(reduce: boolean): void {
  Object.defineProperty(window, 'matchMedia', { configurable: true, writable: true, value: (query: string) => ({ matches: reduce && query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }) })
}

beforeEach(() => {
  resetOpsCache()
  tauri.calls = []
  tauri.answer = () => undefined
  // The map's style and the list's filter are remembered here: each test starts from none.
  localStorage.clear()
})
afterEach(() => {
  // jsdom has none: the tests that set one take it away again.
  delete (window as { matchMedia?: unknown }).matchMedia
})

describe('a list\'s row marks', () => {
  const keys = (n: number): string[] => Array.from({ length: n }, (_, i) => `row-${i}`)

  it('rise on first sight one after another, the delay capped at the 12th row, and the same list gives the same marks', () => {
    const first = nextListMarks(null, 'CP/QAT', keys(20), undefined, true)
    expect(first.rise.get('row-0')).toBe(0)
    expect(first.rise.get('row-5')).toBe(5)
    expect(first.rise.get('row-11')).toBe(STAGGER_CAP - 1)
    expect(first.rise.get('row-19')).toBe(STAGGER_CAP - 1)
    expect(nextListMarks(first, 'CP/QAT', keys(20), undefined, true)).toBe(first)
  })

  it('pop a row new on a refresh, but not one a filter hid and gave back; a replaced list rises again', () => {
    const all = ['a', 'b', 'c']
    const first = nextListMarks(null, 'one', all, undefined, true)
    const filtered = nextListMarks(first, 'one', ['a'], undefined, true, all)
    const back = nextListMarks(filtered, 'one', all, undefined, true)
    expect(back.fresh.size).toBe(0)
    const refreshed = nextListMarks(back, 'one', [...all, 'd'], undefined, true)
    expect([...refreshed.fresh]).toEqual(['d'])
    const replaced = nextListMarks(refreshed, 'two', ['x', 'y'], undefined, true)
    expect([...replaced.rise.keys()]).toEqual(['x', 'y'])
    expect(replaced.fresh.size).toBe(0)
  })

  it('pulse a row whose state changed, not one whose state was only just learned', () => {
    const first = nextListMarks(null, 'one', ['a', 'b'], new Map([['a', 'Healthy'], ['b', '']]), true)
    const next = nextListMarks(first, 'one', ['a', 'b'], new Map([['a', 'Degraded'], ['b', 'Healthy']]), true)
    expect([...next.flash]).toEqual(['a'])
  })

  it('mark nothing on a page out of sight, though they keep up with what it shows', () => {
    const hidden = nextListMarks(null, 'one', ['a'], new Map([['a', 'Healthy']]), false)
    expect(hidden.rise.size).toBe(0)
    const later = nextListMarks(hidden, 'one', ['a', 'b'], new Map([['a', 'Degraded'], ['b', 'Healthy']]), false)
    expect(later.fresh.size + later.flash.size).toBe(0)
    expect(later.known.has('b')).toBe(true)
  })

  // The marks as the list's timer leaves them once they have played.
  const played = (marks: ListMarks): ListMarks => ({ ...marks, rise: new Map(), fresh: new Set(), flash: new Set() })

  it('pop a row that left the list and came back; an emptied list was on screen, so its rows back pop in, they do not rise', () => {
    const first = played(nextListMarks(null, 'one', ['a', 'b', 'c'], undefined, true))
    const left = nextListMarks(first, 'one', ['a', 'c'], undefined, true)
    expect(left.fresh.size).toBe(0)
    const back = nextListMarks(played(left), 'one', ['a', 'b', 'c'], undefined, true)
    expect([...back.fresh]).toEqual(['b'])
    const emptied = nextListMarks(played(back), 'one', [], undefined, true)
    const refilled = nextListMarks(played(emptied), 'one', ['a'], undefined, true)
    expect([...refilled.fresh]).toEqual(['a'])
    expect(refilled.rise.size).toBe(0)
  })

  it('mark nothing for rows a filter gives back, while it narrows the list or once it is cleared', () => {
    const all = ['a', 'b', 'c']
    const first = played(nextListMarks(null, 'one', all, undefined, true))
    const narrowed = nextListMarks(first, 'one', ['a'], undefined, true, all)
    const wider = nextListMarks(narrowed, 'one', ['a', 'b'], undefined, true, all)
    const cleared = nextListMarks(wider, 'one', all, undefined, true)
    expect([narrowed, wider, cleared].map((marks) => marks.fresh.size + marks.flash.size + marks.rise.size)).toEqual([0, 0, 0])
  })

  it('mark nothing on a re-read with the same rows: made anew, filtered or not, or with a state only just learned', () => {
    const first = played(nextListMarks(null, 'one', ['a', 'b'], new Map([['a', 'Healthy'], ['b', '']]), true))
    expect(nextListMarks(first, 'one', ['a', 'b'], new Map([['a', 'Healthy'], ['b', '']]), true)).toBe(first)
    const learned = nextListMarks(first, 'one', ['a', 'b'], new Map([['a', 'Healthy'], ['b', 'Healthy']]), true)
    expect(learned.fresh.size + learned.flash.size + learned.rise.size).toBe(0)
    const filtered = played(nextListMarks(null, 'two', ['a'], undefined, true, ['a', 'b']))
    expect(nextListMarks(filtered, 'two', ['a'], undefined, true, ['a', 'b'])).toBe(filtered)
  })

  it('pop a row back in a filtered list too (a ReplicaSet scaled to nothing, then rolled back to); one read again pops nothing', () => {
    const cards = (prev: ListMarks | null, all: string[]): ListMarks => nextListMarks(prev, 'cards', [...all], undefined, true, [...all])
    let marks = played(cards(null, ['app', 'dep', 'rs1']))
    marks = played(cards(marks, ['app', 'dep', 'rs2', 'rs1']))
    marks = played(cards(marks, ['app', 'dep', 'rs2']))
    expect([...cards(marks, ['app', 'dep', 'rs1', 'rs2']).fresh]).toEqual(['rs1'])
    // Read again: every row gone a moment (`all` empty), then back as they were; a state changed meanwhile pulses.
    const healthy = (a: string): Map<string, string> => new Map([['a', a], ['b', 'Healthy']])
    let stores = played(nextListMarks(null, 'stores', ['a'], healthy('Healthy'), true, ['a', 'b']))
    stores = played(nextListMarks(stores, 'stores', [], healthy('Healthy'), true, []))
    const back = nextListMarks(stores, 'stores', ['a'], healthy('Degraded'), true, ['a', 'b'])
    expect(back.fresh.size + back.rise.size).toBe(0)
    expect([...back.flash]).toEqual(['a'])
  })

  it('know only the rows a list has, filtered or not: logs streaming through for hours pile up in it no more than their states', () => {
    const fine = (...rows: string[]): Map<string, string> => new Map(rows.map((row) => [row, 'ok']))
    let marks = nextListMarks(null, 'logs', ['1', '0'], fine('1', '0'), true)
    let found = nextListMarks(null, 'found', ['1'], fine('1', '0'), true, ['1', '0'])
    for (let n = 2; n < 5000; n += 1) {
      const rows = [String(n), String(n - 1)]
      marks = played(nextListMarks(marks, 'logs', rows, fine(...rows), true))
      found = played(nextListMarks(found, 'found', rows.slice(0, 1), fine(...rows), true, rows))
    }
    expect([...marks.known]).toEqual(['4999', '4998'])
    expect([marks.had.size, marks.states.size, found.known.size, found.had.size, found.states.size]).toEqual([2, 2, 2, 2, 2])
  })
})

describe('an action\'s look', () => {
  function Act(props: { busy: boolean; failed?: boolean }): ReactElement {
    return <button type="button" className={useSettle(props.busy, props.failed)} data-testid="act">go</button>
  }

  it('carries a moving light while it runs, then settles, or shakes when it failed, and lets go after a moment', async () => {
    const { rerender } = render(<Act busy={false} />)
    const look = (): string => screen.getByTestId('act').className
    expect(look()).toBe('')
    rerender(<Act busy />)
    expect(look()).toContain('pg-working')
    rerender(<Act busy={false} />)
    expect(look()).toBe('pg-done')
    await waitFor(() => expect(look()).toBe(''), { timeout: OUTCOME_MS + 1000 })
    rerender(<Act busy />)
    rerender(<Act busy={false} failed />)
    expect(look()).toBe('pg-fail')
  })

  it('a refresh pressed turns until its read settles, then settles or shakes on what the read gave', async () => {
    let settle: (ok: boolean) => void = () => undefined
    function Refresh(): ReactElement {
      const [n, setN] = useState(0)
      return <><RefreshButton onClick={() => { setN(n + 1); return new Promise<boolean>((resolve) => { settle = resolve }) }} /><span>{n}</span></>
    }
    render(<Refresh />)
    const button = screen.getByRole('button', { name: EN['ops.common.refresh'] })
    expect(button.dataset.state).toBeUndefined()
    fireEvent.click(button)
    expect(button.dataset.state).toBe('working')
    expect(button.querySelector('svg')!.getAttribute('class')).toContain('animate-spin')
    await act(async () => { settle(true) })
    expect(button.dataset.state).toBe('done')
    await waitFor(() => expect(button.dataset.state).toBeUndefined(), { timeout: OUTCOME_MS + 1000 })
    fireEvent.click(button)
    await act(async () => { settle(false) })
    expect(button.dataset.state).toBe('failed')
  })

  it('a refresh started elsewhere (the first read) only turns: no settle answers a press that was not made', () => {
    const { rerender } = render(<RefreshButton onClick={() => undefined} busy />)
    const button = screen.getByRole('button', { name: EN['ops.common.refresh'] })
    expect(button.dataset.state).toBe('working')
    rerender(<RefreshButton onClick={() => undefined} busy={false} />)
    expect(button.dataset.state).toBeUndefined()
    expect(button.className).not.toContain('pg-done')
  })

  it('a pressed refresh keeps its end on while a read started elsewhere turns it: a poll landing then does not replay it', async () => {
    const { rerender } = render(<RefreshButton onClick={() => Promise.resolve(true)} busy={false} />)
    const button = screen.getByRole('button', { name: EN['ops.common.refresh'] })
    await act(async () => { fireEvent.click(button) })
    expect(button.className).toContain('pg-done')
    rerender(<RefreshButton onClick={() => Promise.resolve(true)} busy />)
    expect(button.className).toContain('pg-done')
    rerender(<RefreshButton onClick={() => Promise.resolve(true)} busy={false} />)
    expect(button.className).toContain('pg-done')
  })
})

describe('an entrance', () => {
  function Enter(props: { value: string; first?: boolean }): ReactElement {
    return <span data-testid="enter" className={useEntrance(props.value, props.first) ? 'in' : 'still'} />
  }
  const look = (): string => screen.getByTestId('enter').className

  it('plays from a change, and from the first render only when asked, then is taken off so a page shown again does not replay it', async () => {
    const view = render(<Enter value="a" />)
    expect(look()).toBe('still')
    view.rerender(<Enter value="b" />)
    expect(look()).toBe('in')
    await waitFor(() => expect(look()).toBe('still'), { timeout: 2000 })
    view.unmount()
    render(<Enter value="a" first />)
    expect(look()).toBe('in')
  })

  it('plays none on a page kept out of sight', () => {
    const view = render(<PaneShown.Provider value={false}><Enter value="a" first /></PaneShown.Provider>)
    expect(look()).toBe('still')
    view.rerender(<PaneShown.Provider value={false}><Enter value="b" first /></PaneShown.Provider>)
    expect(look()).toBe('still')
  })
})

describe('a module shown again', () => {
  // jsdom runs no animations: what the browser would hold is handed over by hand.
  function Module(props: { shown: boolean }): ReactElement {
    const root = useRef<HTMLDivElement>(null)
    useNoReplay(root, props.shown)
    return <div ref={root} data-testid="module"><span data-testid="played" /><span data-testid="fresh" /></div>
  }
  const started = (el: Element, name: string, pseudo = ''): void => {
    el.dispatchEvent(Object.assign(new Event('animationstart', { bubbles: true }), { animationName: name, pseudoElement: pseudo }))
  }
  const running = (target: Element, end: number, name?: string, pseudo: string | null = null) =>
    ({ ...(name === undefined ? {} : { animationName: name }), effect: { target, pseudoElement: pseudo, getComputedTiming: () => ({ endTime: end }) }, finish: vi.fn() })

  it('finishes at once what had already played there; what arrived meanwhile, a working light and a slide play on', () => {
    const view = render(<Module shown />)
    const played = screen.getByTestId('played')
    started(played, 'pg-tick')
    started(played, 'pg-sweep', '::after')
    // What the browser starts over once the module is displayed again.
    const replay = running(played, 260, 'pg-tick')
    const arrived = running(screen.getByTestId('fresh'), 260, 'pg-tick')
    const light = running(played, Infinity, 'pg-sweep', '::after')
    const slide = running(played, 260)
    Object.defineProperty(screen.getByTestId('module'), 'getAnimations', { configurable: true, value: () => [replay, arrived, light, slide] })
    view.rerender(<Module shown={false} />)
    expect(replay.finish).not.toHaveBeenCalled()
    view.rerender(<Module shown />)
    expect(replay.finish).toHaveBeenCalledTimes(1)
    expect(arrived.finish).not.toHaveBeenCalled()
    expect(light.finish).not.toHaveBeenCalled()
    expect(slide.finish).not.toHaveBeenCalled()
    // A render that is not a coming back finishes nothing.
    view.rerender(<Module shown />)
    expect(replay.finish).toHaveBeenCalledTimes(1)
  })
})

describe('a row of choices\' marker', () => {
  function Choices(props: { thumb: { left: number; width: number } | null }): ReactElement {
    return <div><SlideMark thumb={props.thumb} testId="mark" /></div>
  }

  it('slides by transform alone: a new width is taken at once and drawn from where the old marker was', () => {
    const slide = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, writable: true, value: slide })
    try {
      wantMotion(false)
      const view = render(<Choices thumb={{ left: 0, width: 40 }} />)
      expect(slide).not.toHaveBeenCalled()
      view.rerender(<Choices thumb={{ left: 60, width: 80 }} />)
      const mark = screen.getByTestId('mark')
      expect(mark.style.width).toBe('80px')
      expect(mark.style.transform).toBe('translateX(60px)')
      // Scaled to half about its middle and shifted back by 20 px, the 80 px marker covers 0–40 px: the old one.
      expect(slide).toHaveBeenCalledWith([{ transform: 'translateX(-20px) scaleX(0.5)' }, { transform: 'translateX(60px)' }], expect.objectContaining({ duration: 140, easing: 'cubic-bezier(0.2, 0, 0, 1)' }))
      expect((slide.mock.calls[0]![0] as Keyframe[]).flatMap((frame) => Object.keys(frame))).toEqual(['transform', 'transform'])
      // Someone who asked for less motion sees it there at once.
      wantMotion(true)
      view.rerender(<Choices thumb={{ left: 0, width: 40 }} />)
      expect(slide).toHaveBeenCalledTimes(1)
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate
    }
  })
})

describe('what the layout moved', () => {
  /** jsdom lays nothing out: here each item stands 154 px under the one before it (none while its page is out of
   *  sight: display:none lays nothing out), as the map's rows do. */
  let laidOut = true
  beforeEach(() => {
    laidOut = true
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return laidOut && this.dataset.move ? [...this.parentElement!.children].indexOf(this) * 154 : 0 })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return laidOut && this.dataset.testid === 'column' ? this.children.length * 154 : 0 })
  })
  function Column(props: { keys: string[] }): ReactElement {
    const box = useRef<HTMLDivElement>(null)
    const moves = useMoves(box)
    return <div ref={box} data-testid="column" style={{ minHeight: moves.hold }}>{props.keys.map((key) => <div key={key} data-move={key} data-testid={key} className={moves.of(key).className} style={moves.of(key).style} />)}</div>
  }
  const onPage = (keys: string[], shown = true): ReactElement => <PaneShown.Provider value={shown}><Column keys={keys} /></PaneShown.Provider>
  /** An item's slide: its class, and how far down (or up) from its place it starts. */
  const slide = (key: string): [string, string] => [screen.getByTestId(key).className, screen.getByTestId(key).style.getPropertyValue('--pg-dy')]

  it('slides what a new item pushed down from where it was; moved again before it settled, it starts over under the other name', async () => {
    wantMotion(false)
    const view = render(<Column keys={['v26', 'worker']} />)
    expect(slide('v26')).toEqual(['', ''])
    view.rerender(<Column keys={['v27', 'v26', 'worker']} />)
    expect(slide('v26')).toEqual(['pg-move-a', '-154px'])
    expect(slide('worker')).toEqual(['pg-move-a', '-154px'])
    // A new item comes with an entrance of its own.
    expect(slide('v27')).toEqual(['', ''])
    // Gone again: what it pushed closes up, under the other name so it starts over, and the column keeps its height
    // meanwhile (what comes up starts below its new end).
    view.rerender(<Column keys={['v26', 'worker']} />)
    expect(slide('worker')).toEqual(['pg-move-b', '154px'])
    expect(screen.getByTestId('column').style.minHeight).toBe('462px')
    // Taken off once played, so a page shown again does not replay it.
    await waitFor(() => expect(slide('worker')).toEqual(['', '']), { timeout: 2000 })
    expect(screen.getByTestId('column').style.minHeight).toBe('')
  })

  it('moves what moves with its card once: a thing in a moving thing is measured from it', () => {
    wantMotion(false)
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) { return this.parentElement })
    function Cards(props: { keys: string[] }): ReactElement {
      const box = useRef<HTMLDivElement>(null)
      const moves = useMoves(box)
      return (
        <div ref={box} data-testid="column">
          {props.keys.map((key) => <div key={key} data-move={key} data-testid={key} className={moves.of(key).className}><span data-move={`${key}/pod`} data-testid={`${key}/pod`} className={moves.of(`${key}/pod`).className} /></div>)}
        </div>
      )
    }
    const view = render(<Cards keys={['v26']} />)
    view.rerender(<Cards keys={['v27', 'v26']} />)
    expect(screen.getByTestId('v26').className).toBe('pg-move-a')
    expect(screen.getByTestId('v26/pod').className).toBe('')
  })

  it('a new width (the window\'s, a scrollbar\'s) lays things out anew: nothing slides across, what moved down still slides', () => {
    wantMotion(false)
    let narrow = false
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return narrow && this.dataset.move ? 4 : 0 })
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.dataset.testid === 'column' ? (narrow ? 990 : 1000) : 0 })
    const view = render(<Column keys={['a', 'b']} />)
    narrow = true
    view.rerender(<Column keys={['a', 'b']} />)
    expect(slide('b')).toEqual(['', ''])
    narrow = false
    view.rerender(<Column keys={['c', 'a', 'b']} />)
    expect(slide('b')).toEqual(['pg-move-a', '-154px'])
    expect(screen.getByTestId('b').style.getPropertyValue('--pg-dx')).toBe('0px')
  })

  it('a move that comes while one still runs starts from where the item stands now', () => {
    wantMotion(false)
    const view = render(<Column keys={['a', 'b']} />)
    view.rerender(<Column keys={['c', 'a', 'b']} />)
    // Halfway down, b stands 77 px above its new place.
    const real = window.getComputedStyle.bind(window)
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => (el === screen.getByTestId('b') ? ({ transform: 'matrix(1, 0, 0, 1, 0, -77)' } as CSSStyleDeclaration) : real(el, pseudo)))
    view.rerender(<Column keys={['a', 'b']} />)
    // Its place goes 154 px up, from 77 px above where it was: it starts 77 px below the new one.
    expect(slide('b')).toEqual(['pg-move-b', '77px'])
  })

  it('moves nothing on first sight, on a re-read that moved nothing, or for a person who asked for less motion, and keeps up meanwhile', () => {
    wantMotion(false)
    const view = render(<Column keys={['a', 'b']} />)
    view.rerender(<Column keys={['a', 'b']} />)
    expect(slide('b')).toEqual(['', ''])
    wantMotion(true)
    view.rerender(<Column keys={['c', 'a', 'b']} />)
    expect(slide('b')).toEqual(['', ''])
    // What it learned meanwhile is where the next slide starts.
    wantMotion(false)
    view.rerender(<Column keys={['a', 'b']} />)
    expect(slide('b')).toEqual(['pg-move-a', '154px'])
  })

  it('a page out of sight moves nothing, and shown again it slides nothing from where things stood before it was hidden', () => {
    wantMotion(false)
    const view = render(onPage(['a', 'b']))
    laidOut = false
    view.rerender(onPage(['a', 'b'], false))
    view.rerender(onPage(['c', 'a', 'b'], false))
    expect(slide('b')).toEqual(['', ''])
    laidOut = true
    view.rerender(onPage(['c', 'a', 'b']))
    expect(slide('b')).toEqual(['', ''])
    view.rerender(onPage(['a', 'b']))
    expect(slide('b')).toEqual(['pg-move-a', '154px'])
  })
})

describe('a list\'s items leaving', () => {
  function Kept(props: { items: string[] }): ReactElement {
    const kept = useLeaving(props.items, (item) => item)
    return <ul>{kept.map(({ item, leaving }) => <li key={item} data-leaving={leaving || undefined}>{item}</li>)}</ul>
  }
  const items = (): string[] => screen.queryAllByRole('listitem').map((li) => `${li.textContent}${li.dataset.leaving ? ' (leaving)' : ''}`)

  it('keeps an item that left where it stood, leaving, for as long as it fades out, then lets it go', () => {
    vi.useFakeTimers()
    try {
      wantMotion(false)
      const view = render(<Kept items={['v27', 'v26', 'v9']} />)
      view.rerender(<Kept items={['v28', 'v27', 'v9']} />)
      expect(items()).toEqual(['v28', 'v27', 'v26 (leaving)', 'v9'])
      act(() => { vi.advanceTimersByTime(100) })
      expect(items()).toEqual(['v28', 'v27', 'v26 (leaving)', 'v9'])
      act(() => { vi.advanceTimersByTime(20) })
      expect(items()).toEqual(['v28', 'v27', 'v9'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('one back while it leaves is shown again; for a person who asked for less motion, or on a page out of sight, one goes at once', () => {
    wantMotion(false)
    const view = render(<Kept items={['a', 'b']} />)
    view.rerender(<Kept items={['a']} />)
    view.rerender(<Kept items={['b', 'a']} />)
    expect(items()).toEqual(['b', 'a'])
    view.unmount()
    const page = render(<PaneShown.Provider value={false}><Kept items={['a', 'b']} /></PaneShown.Provider>)
    page.rerender(<PaneShown.Provider value={false}><Kept items={['a']} /></PaneShown.Provider>)
    expect(items()).toEqual(['a'])
    page.unmount()
    wantMotion(true)
    const reduced = render(<Kept items={['a', 'b']} />)
    reduced.rerender(<Kept items={['a']} />)
    expect(items()).toEqual(['a'])
  })

  it('rows new on a refresh come in turn, in the order shown and capped as the first rise is: many new pods pop one after another', () => {
    vi.useFakeTimers()
    try {
      function List(props: { keys: string[] }): ReactElement {
        const motion = useListMotion('pods', props.keys)
        return <ul>{props.keys.map((key) => <li key={key} data-testid={key} className={motion.row(key).className} style={motion.row(key).style} />)}</ul>
      }
      const view = render(<List keys={['old']} />)
      // The first rise has played.
      act(() => { vi.advanceTimersByTime(1000) })
      const added = Array.from({ length: 14 }, (_, i) => `new-${i}`)
      view.rerender(<List keys={[added[0]!, 'old', ...added.slice(1)]} />)
      expect(added.map((key) => screen.getByTestId(key).style.getPropertyValue('--pg-i'))).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11'])
      expect(screen.getByTestId('new-0').className).toBe('pg-item-new')
      expect(screen.getByTestId('old').style.getPropertyValue('--pg-i')).toBe('')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the motion stylesheet', () => {
  const css = readFileSync('src/workbench/components/page/motion.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  /** The text of the block that opens with `head`, braces matched. */
  const block = (head: string): string => {
    const start = css.indexOf(head)
    expect(start, head).toBeGreaterThan(-1)
    let depth = 0
    for (let i = css.indexOf('{', start); i < css.length; i++) {
      if (css[i] === '{') depth++
      if (css[i] === '}' && --depth === 0) return css.slice(start, i + 1)
    }
    throw new Error(`unclosed ${head}`)
  }

  it('moves only for a person who has not asked for less motion: every animation sits in the no-preference block', () => {
    const motion = block('@media (prefers-reduced-motion: no-preference)')
    expect(css.replace(motion, '')).not.toMatch(/(?:^|[\s;{])animation\s*:/)
    for (const name of ['pg-rise-item', 'pg-item-new', 'pg-dot-flash', 'pg-swap-in', 'pg-swap-fade', 'pg-ops-wait', 'pg-done', 'pg-fail', 'pg-tick', 'pg-leave', 'pg-working', 'pg-sheet-in', 'pg-scrim-in',
      'pg-card-in', 'pg-pod-in', 'pg-pod-out', 'pg-move-a', 'pg-move-b', 'pg-wire-in', 'pg-wire-out', 'pg-fade-out']) {
      expect(motion, name).toContain(`.${name}`)
    }
    // The stagger reads its row's index and the token, and a delayed row is hidden until its turn.
    expect(motion).toMatch(/\.pg-rise-item \{[^}]*calc\(var\(--pg-i, 0\) \* var\(--pg-motion-stagger\)\)[^}]*backwards/)
  })

  it('times the map\'s arrivals, leavings and slides with the tokens; a new card or pod comes in turn with the others new with it', () => {
    const motion = block('@media (prefers-reduced-motion: no-preference)')
    for (const name of ['pg-card-in', 'pg-pod-in', 'pg-pod-out', 'pg-move-a', 'pg-move-b', 'pg-wire-in', 'pg-wire-out', 'pg-fade-out']) {
      const rule = new RegExp(`\\.${name} \\{([^}]*)\\}`).exec(motion)?.[1] ?? ''
      expect(rule, name).toMatch(/var\(--pg-motion-(?:sheet|item|swap|out)\)/)
      expect(rule, name).not.toMatch(/\d(?:ms|s)\b/)
    }
    for (const name of ['pg-card-in', 'pg-pod-in']) expect(motion, name).toMatch(new RegExp(`\\.${name} \\{[^}]*calc\\(var\\(--pg-i, 0\\) \\* var\\(--pg-motion-stagger\\)\\)[^}]*backwards`))
    // A re-routed wire's old route fades out over the very span its new one fades in: the two cross, none blinks out.
    const wireIn = /\.pg-wire-in \{ animation: pg-fade ([^;]+) backwards; \}/.exec(motion)?.[1]
    expect(wireIn).toBeDefined()
    expect(/\.pg-wire-out \{ animation: pg-sls-fade-out ([^;]+) forwards; \}/.exec(motion)?.[1]).toBe(wireIn)
    // A slide starts where its own element stood: the offset is read in the keyframe, per element.
    for (const name of ['pg-move-a', 'pg-move-b']) expect(css).toContain(`@keyframes ${name} { from { transform: translate(var(--pg-dx, 0px), var(--pg-dy, 0px)); } }`)
  })

  it('keeps the states without motion: the settle and failure rings are drawn outside the motion block', () => {
    const outside = css.replace(block('@media (prefers-reduced-motion: no-preference)'), '')
    expect(outside).toMatch(/\.pg-done \{[^}]*box-shadow/)
    expect(outside).toMatch(/\.pg-fail \{[^}]*box-shadow/)
  })

  it('animates only transform and opacity (the search beacon\'s and the find\'s current ring aside), with its timings as tokens', () => {
    const frames = [...css.matchAll(/@keyframes ([\w-]+) \{([\s\S]*?\})\s*\}/g)]
    expect(frames.length).toBeGreaterThan(10)
    for (const [, name, body] of frames) {
      const properties = [...body!.matchAll(/([a-z-]+)\s*:/g)].map((found) => found[1])
      expect(properties.filter((p) => p !== 'opacity' && p !== 'transform' && !((name === 'pg-beacon' || name === 'pg-current-in') && p === 'box-shadow')), name).toEqual([])
    }
    for (const token of ['--pg-motion-settle', '--pg-motion-stagger', '--pg-motion-item', '--pg-motion-swap', '--pg-motion-outcome', '--pg-motion-out']) expect(css, token).toContain(`${token}:`)
  })

  it('runs an action\'s end beside a row\'s rise or pop still on, so taking the end off does not replay the entrance', () => {
    const motion = block('@media (prefers-reduced-motion: no-preference)')
    for (const [entrance, frames] of [['pg-rise-item', 'pg-item-rise'], ['pg-item-new', 'pg-item-pop'], ['pg-card-in', 'pg-card-rise']]) {
      expect(motion).toMatch(new RegExp(`\\.${entrance}\\.pg-done \\{[^}]*${frames}[^}]*, pg-done `))
      expect(motion).toMatch(new RegExp(`\\.${entrance}\\.pg-fail \\{[^}]*${frames}[^}]*, pg-shake `))
    }
  })

  it('pauses whatever moves on a page kept out of sight', () => {
    expect(css).toMatch(/\[data-pane\]\[data-shown="false"\] \*[^{]*\{\s*animation-play-state: paused !important;/)
  })
})

describe('Argo CD in motion', () => {
  it('the sheet\'s events back after their problem stood in for them rise one after another, as when it opened', async () => {
    let fail = false
    const events = [0, 1, 2, 3, 4].map((i) => ({ kind: 'Normal', reason: `Pulled${i}`, message: `step ${i}`, count: 1, first: null, last: null }))
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      if (cmd === 'argocd_events') { if (fail) throw opsError('UNREACHABLE', 'Argo CD did not answer.'); return events }
      if (cmd === 'argocd_logs') return []
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const version = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'rs')!
    fireEvent.click(within(await waitFor(() => { expect(version()).toBeTruthy(); return version() })).getByTestId('argo-map-open-events'))
    const sheet = await screen.findByTestId('argo-node-drawer')
    const rows = (): HTMLElement[] => [...(within(sheet).queryByTestId('argo-node-events')?.children ?? [])] as HTMLElement[]
    await waitFor(() => expect(rows()).toHaveLength(5))
    await waitFor(() => expect(rows().some((row) => /pg-rise-item|pg-item-new/.test(row.className))).toBe(false), { timeout: 2000 })
    // The tree is read again under the sheet, and its events with it: that read fails, and its problem stands in for them.
    fail = true
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await within(sheet).findByText('Argo CD did not answer.')
    expect(rows()).toHaveLength(0)
    fail = false
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(rows()).toHaveLength(5))
    expect(rows().map((row) => [row.classList.contains('pg-rise-item'), row.style.getPropertyValue('--pg-i')])).toEqual([0, 1, 2, 3, 4].map((i) => [true, String(i)]))
  })
  const apps = (n: number): ArgoApp[] => Array.from({ length: n }, (_, i) => app(`app-${String(i).padStart(2, '0')}`, 'ok', 'Healthy'))

  it('its apps rise in one after another (capped), an app new on a refresh pops in, and a changed health pulses its mark', async () => {
    let list = apps(15)
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return list
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row')).toHaveLength(15))
    const rows = (): HTMLElement[] => screen.getAllByTestId('argo-app-row')
    expect(rows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
    expect(rows().map((row) => row.style.getPropertyValue('--pg-i'))).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '11', '11', '11'])
    list = [{ ...app('app-03', 'problem', 'Degraded') }, ...apps(15).filter((one) => one.name !== 'app-03'), app('app-99', 'ok', 'Healthy')]
    fireEvent.click(within(screen.getByTestId('argo-list')).getByRole('button', { name: EN['ops.common.refresh'] }))
    await waitFor(() => expect(rows()).toHaveLength(16))
    const named = (name: string): HTMLElement => rows().find((row) => row.firstElementChild!.textContent === name)!
    expect(named('app-99').className).toContain('pg-item-new')
    expect(named('app-03').querySelector('svg')!.getAttribute('class')).toContain('pg-dot-flash')
    expect(named('app-04').querySelector('svg')!.getAttribute('class')).not.toContain('pg-dot-flash')
  })

  it('a changed sync pulses only the sync mark, a changed health only the health mark', async () => {
    let list = [{ ...app('wallet', 'busy', 'Healthy'), sync: 'OutOfSync' }]
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? list : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row')).toHaveLength(1))
    list = [{ ...app('wallet', 'problem', 'Degraded'), sync: 'OutOfSync' }]
    fireEvent.click(within(screen.getByTestId('argo-list')).getByRole('button', { name: EN['ops.common.refresh'] }))
    const marks = (): string[] => [...screen.getByTestId('argo-app-row').querySelectorAll('svg')].map((svg) => svg.getAttribute('class') ?? '')
    await waitFor(() => expect(marks()[0]).toContain('pg-dot-flash'))
    expect(marks()[1]).not.toContain('pg-dot-flash')
  })

  it('apps that come back after a problem rise in again, as on first sight', async () => {
    let fail = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') { if (fail) throw opsError('UNREACHABLE', 'Argo CD did not answer.'); return apps(3) }
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const rows = (): HTMLElement[] => screen.queryAllByTestId('argo-app-row')
    const list = (): HTMLElement => screen.getByTestId('argo-list')
    await waitFor(() => expect(rows()).toHaveLength(3))
    await waitFor(() => expect(rows().some((row) => row.classList.contains('pg-rise-item'))).toBe(false), { timeout: 2000 })
    fail = true
    fireEvent.click(within(list()).getByRole('button', { name: EN['ops.common.refresh'] }))
    // The problem arrives with a swap.
    await waitFor(() => expect(within(list()).getByTestId('ops-problem').parentElement!.className).toContain('pg-swap-in'))
    fail = false
    fireEvent.click(within(list()).getByRole('button', { name: EN['ops.common.retry'] }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(rows().every((row) => row.classList.contains('pg-rise-item'))).toBe(true)
  })

  it('a retry that fails again shakes the problem: the click is seen to have done something', async () => {
    let answer: (value: unknown) => void = () => undefined
    let calls = 0
    tauri.answer = (cmd) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') { calls += 1; if (calls === 1) throw opsError('UNREACHABLE', 'Argo CD did not answer.'); return new Promise((_, reject) => { answer = () => reject(opsError('UNREACHABLE', 'Argo CD did not answer.')) }) }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const note = await screen.findByText('Argo CD did not answer.')
    const problem = (): HTMLElement => note.closest<HTMLElement>('[role="alert"]')!.parentElement!
    fireEvent.click(within(note.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(problem().dataset.state).toBe('working')
    expect(problem().className).toContain('pg-working')
    await act(async () => { answer(undefined) })
    await waitFor(() => expect(problem().dataset.state).toBe('failed'))
    expect(problem().className).toContain('pg-fail')
  })

  it('a sync\'s new history entry pops in at the top of the recent changes', async () => {
    let synced = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') {
        const one = detail(String((args.args as Record<string, unknown>).app), 'Healthy')
        return synced ? { ...one, history: [{ id: 6, revision: 'fed9876', deployedAt: '2026-11-27T00:00:00Z', repo: '', path: 'qat' }, ...one.history] } : one
      }
      if (cmd === 'argocd_sync') { synced = true; return app('demo', 'ok', 'Healthy') }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByRole('tab', { name: EN['ops.argo.tab_overview'] }))
    fireEvent.click(screen.getByTestId('argo-sync'))
    fireEvent.click(screen.getByTestId('argo-sync-confirm'))
    const entries = (): HTMLElement[] => within(screen.getByTestId('argo-history')).getAllByRole('listitem')
    await waitFor(() => expect(entries()).toHaveLength(3))
    expect(entries()[0]!.textContent).toContain('#6')
    expect(entries()[0]!.className).toContain('pg-item-new')
    expect(entries()[1]!.className).not.toContain('pg-item-new')
  })

  it('the filter opens downward and fades out when it closes; its count pops in', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? apps(3) : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row')).toHaveLength(3))
    wantMotion(false)
    fireEvent.click(screen.getByTestId('argo-filter-button'))
    expect(screen.getByTestId('argo-filter').className).toContain('pg-ly-open')
    fireEvent.click(screen.getAllByTestId('argo-filter-option').find((one) => one.dataset.state === 'Healthy')!)
    expect(screen.getByTestId('argo-filter-button').querySelector('span')!.className).toContain('pg-item-new')
    fireEvent.click(screen.getByTestId('argo-filter-button'))
    expect(screen.getByTestId('argo-filter').className).toContain('pg-leave')
    await waitFor(() => expect(screen.queryByTestId('argo-filter')).toBeNull())
  })

  it('a log that follows reads again every few seconds without turning or dimming its refresh button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let reads = 0
      tauri.answer = (cmd) => {
        if (cmd !== 'argocd_logs') return undefined
        reads += 1
        // The second read is still on its way when the button is looked at.
        return reads === 1 ? [{ content: 'started', time: '' }] : new Promise(() => undefined)
      }
      render(<ArgoPodLogs place={PLACE} app="demo" pod={{ name: 'demo-1', namespace: 'fpms', health: 'Healthy' }} />)
      await waitFor(() => expect(screen.getAllByTestId('argo-log-line')).toHaveLength(1))
      await act(async () => { vi.advanceTimersByTime(3_000) })
      expect(reads).toBe(2)
      const button = screen.getByRole('button', { name: EN['ops.common.refresh'] })
      expect(button.dataset.state).toBeUndefined()
      expect(button).not.toBeDisabled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('a log read that fails once lines are shown says so with a swap, and its retry shows its read: a light, then a shake', async () => {
    let reads = 0
    let answer: () => void = () => undefined
    tauri.answer = (cmd) => {
      if (cmd !== 'argocd_logs') return undefined
      reads += 1
      if (reads === 1) return [{ content: 'started', time: '' }]
      if (reads === 2) throw opsError('UNREACHABLE', 'Argo CD did not answer.')
      return new Promise((_, reject) => { answer = () => reject(opsError('UNREACHABLE', 'Argo CD did not answer.')) })
    }
    render(<ArgoPodLogs place={PLACE} app="demo" pod={{ name: 'demo-1', namespace: 'fpms', health: 'Healthy' }} />)
    await waitFor(() => expect(screen.getAllByTestId('argo-log-line')).toHaveLength(1))
    // Not following, so only the reads asked for here are made.
    fireEvent.click(screen.getByTestId('argo-logs-follow'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.common.refresh'] }))
    const note = await screen.findByText('Argo CD did not answer.')
    const problem = (): HTMLElement => note.closest<HTMLElement>('[role="alert"]')!.parentElement!
    expect(problem().className).toContain('pg-swap-in')
    // The lines read before stay under it.
    expect(screen.getAllByTestId('argo-log-line')).toHaveLength(1)
    fireEvent.click(within(note.closest<HTMLElement>('[role="alert"]')!).getByRole('button', { name: EN['ops.common.retry'] }))
    expect(problem().dataset.state).toBe('working')
    expect(problem().className).toContain('pg-working')
    await act(async () => { answer() })
    await waitFor(() => expect(problem().dataset.state).toBe('failed'))
    expect(problem().className).toContain('pg-fail')
  })

  it('marks nothing on a page kept out of sight', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? apps(3) : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    render(<PaneShown.Provider value={false}><ArgoPane place={PLACE} argoUrl={null} /></PaneShown.Provider>)
    await waitFor(() => expect(screen.getAllByTestId('argo-app-row')).toHaveLength(3))
    expect(screen.getAllByTestId('argo-app-row').some((row) => /pg-rise-item|pg-item-new/.test(row.className))).toBe(false)
  })

  it('the chosen tab\'s marker slides to the tab picked, and the tab\'s content crossfades in', async () => {
    // jsdom lays nothing out: each tab is 50 px wide, side by side.
    const tabs = (el: HTMLElement): HTMLElement[] => [...(el.parentElement?.querySelectorAll<HTMLElement>(':scope > [role="tab"]') ?? [])]
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'tab' ? 50 : 0 })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'tab' ? tabs(this).indexOf(this) * 50 : 0 })
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? apps(1) : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    const slide = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, writable: true, value: slide })
    try {
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      const map = await screen.findByRole('tab', { name: EN['ops.argo.tab_map'] })
      const marker = (): HTMLElement => map.parentElement!.querySelector<HTMLElement>(':scope > span[aria-hidden="true"]')!
      await waitFor(() => expect(marker().style.transform).toBe('translateX(50px)'))
      // The marker draws the chosen tab's card; the tab itself no longer does.
      expect(map.className).not.toContain('bg-card')
      // A crossfade without a rise: the tab's body holds the map's sheet and dialogs.
      expect(screen.getByTestId('argo-tab-body').className).not.toContain('pg-swap-fade')
      wantMotion(false)
      fireEvent.click(screen.getByRole('tab', { name: EN['ops.argo.tab_overview'] }))
      await waitFor(() => expect(marker().style.transform).toBe('translateX(0px)'))
      // It slides from the tab it was under, by transform alone (no width is animated, so nothing stretches as it lands).
      expect(slide).toHaveBeenCalledWith([{ transform: 'translateX(50px) scaleX(1)' }, { transform: 'translateX(0px)' }], expect.objectContaining({ duration: 140, easing: 'cubic-bezier(0.2, 0, 0, 1)' }))
      expect(marker().className).not.toContain('pg-ly-slide')
      expect(screen.getByTestId('argo-tab-body').className).toContain('pg-swap-fade')
      // Taken off once it has played: coming back to the module does not play it again.
      await waitFor(() => expect(screen.getByTestId('argo-tab-body').className).not.toContain('pg-swap-fade'), { timeout: 2000 })
    } finally {
      delete (HTMLElement.prototype as { animate?: unknown }).animate
    }
  })

  it('a restart works on its card: pressed, a moving light, and a settle once the card was seen rolling and stands healthy again', async () => {
    let pod: 'Degraded' | 'Progressing' | 'Healthy' = 'Degraded'
    let release: (value: unknown) => void = () => undefined
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), pod)
      if (cmd === 'argocd_restart') return new Promise((resolve) => { release = resolve })
      return undefined
    }
    render(<Caps.Provider value={PLACES.direct}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>)
    const card = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'dep')!
    await waitFor(() => expect(card()).toBeTruthy())
    fireEvent.click(within(card()).getByTestId('argo-map-restart'))
    fireEvent.click(screen.getByTestId('argo-action-confirm'))
    // Pressed: the button carries the moving light while Argo CD answers.
    expect(screen.getByTestId('argo-action-confirm').className).toContain('pg-working')
    pod = 'Progressing'
    const reads = callsOf('argocd_app').length
    await act(async () => { release({ done: true }) })
    await waitFor(() => expect(card().dataset.working).toBe('true'))
    expect(card().className).toContain('pg-working')
    await waitFor(() => expect(callsOf('argocd_app').length).toBeGreaterThan(reads))
    await waitFor(() => expect(within(card()).getByTestId('argo-map-band').dataset.tone).toBe('busy'))
    pod = 'Healthy'
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(card().dataset.ended).toBe('pg-done'))
    expect(card().dataset.working).toBeUndefined()
    expect(card().className).toContain('pg-done')
    // The app stands again: the bar's word rolls in.
    expect(within(screen.getByTestId('argo-bar-health')).getByText(EN['ops.argo.state_Healthy']).className).toBe('pg-tick')
    await waitFor(() => expect(card().dataset.ended).toBeUndefined(), { timeout: OUTCOME_MS + 1000 })
  })

  it('a card still rolling out when its time is up only stops: no green ring for work that is not done', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let pod: 'Degraded' | 'Progressing' = 'Degraded'
      tauri.answer = (cmd, args) => {
        if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
        if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), pod)
        if (cmd === 'argocd_restart') return { done: true }
        return undefined
      }
      render(<Caps.Provider value={PLACES.direct}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>)
      const card = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'dep')!
      fireEvent.click(within(await waitFor(() => { expect(card()).toBeTruthy(); return card() })).getByTestId('argo-map-restart'))
      pod = 'Progressing'
      fireEvent.click(screen.getByTestId('argo-action-confirm'))
      await waitFor(() => expect(card().dataset.working).toBe('true'))
      await waitFor(() => expect(within(card()).getByTestId('argo-map-band').dataset.tone).toBe('busy'))
      await act(async () => { vi.advanceTimersByTime(46_000) })
      await waitFor(() => expect(card().dataset.working).toBeUndefined())
      expect(card().dataset.ended).toBeUndefined()
      expect(card().className).not.toMatch(/pg-done|pg-fail/)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a card sync that changes nothing ends as soon as Argo CD has finished it', async () => {
    let finishedAt = '2026-11-27T01:00:00Z'
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return { ...detail(String((args.args as Record<string, unknown>).app), 'Healthy', 'Succeeded'), operationFinishedAt: finishedAt }
      if (cmd === 'argocd_sync_resource') { finishedAt = '2026-11-27T02:00:00Z'; return app('demo', 'ok', 'Healthy') }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const card = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'dep')!
    fireEvent.click(within(await waitFor(() => { expect(card()).toBeTruthy(); return card() })).getByTestId('argo-map-sync'))
    fireEvent.click(screen.getByTestId('argo-action-confirm'))
    // The read right after the sync already shows Argo CD's new finish time: no 45 s of light for nothing.
    await waitFor(() => expect(card().dataset.ended).toBe('pg-done'))
    expect(card().dataset.working).toBeUndefined()
  })

  it('in the one-row-per-workload view a pod restarted lights its workload\'s row, and the sheet over it shows the work', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String(a.app), 'Degraded')
      if (cmd === 'argocd_restart_pod') return { done: true }
      if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
      if (cmd === 'argocd_events') return []
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByTestId('argo-map-style-rows'))
    fireEvent.click(screen.getAllByTestId('argo-map-pod').find((pod) => pod.title === 'demo-2')!)
    fireEvent.click(within(await screen.findByTestId('argo-node-drawer')).getByTestId('argo-node-restart-pod'))
    fireEvent.click(await screen.findByTestId('argo-action-confirm'))
    await waitFor(() => expect(screen.getAllByTestId('argo-map-node').find((row) => row.dataset.key === 'dep')!.dataset.working).toBe('true'))
    expect(within(screen.getByTestId('argo-node-drawer')).getByRole('dialog').querySelector('header')!.dataset.working).toBe('true')
  })

  it('the app card\'s refresh carries the light while the app is read again, then settles', async () => {
    let answer: (value: unknown) => void = () => undefined
    let slow = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return slow ? new Promise((resolve) => { answer = resolve }) : detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const appCard = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === '#app')!
    await waitFor(() => expect(appCard()).toBeTruthy())
    slow = true
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    expect(appCard().dataset.working).toBe('true')
    await act(async () => { answer(detail('demo', 'Healthy')) })
    await waitFor(() => expect(appCard().dataset.ended).toBe('pg-done'))
    expect(appCard().dataset.working).toBeUndefined()
  })

  it('a restart that fails shakes its button and leaves the card as it was', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Degraded')
      if (cmd === 'argocd_restart') throw opsError('FORBIDDEN', 'Not allowed here.')
      return undefined
    }
    render(<Caps.Provider value={PLACES.direct}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>)
    fireEvent.click(await screen.findByTestId('argo-map-restart'))
    fireEvent.click(screen.getByTestId('argo-action-confirm'))
    await waitFor(() => expect(screen.getByTestId('argo-action-confirm').className).toContain('pg-fail'))
    expect(screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'dep')!.dataset.working).toBeUndefined()
  })

  const syncButton = (): HTMLButtonElement => screen.getByTestId('argo-sync')

  it('a sync started here carries a moving light on the 同步 button (which cannot be pressed meanwhile) until Argo CD says it is no longer running, then the button settles', async () => {
    let operation: string | null = null
    let pod: 'Degraded' | 'Healthy' = 'Degraded'
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), pod, operation)
      if (cmd === 'argocd_sync') { operation = 'Running'; return app('demo', 'busy', 'Progressing') }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByTestId('argo-sync'))
    fireEvent.click(screen.getByTestId('argo-sync-confirm'))
    await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
    expect(syncButton().className).toContain('pg-working')
    // Full colour while the light runs: at a disabled button's 50 % the light hardly shows.
    expect(syncButton().className).toContain('motion-safe:disabled:opacity-100')
    expect(syncButton().disabled).toBe(true)
    // The sync went through, and the app stands again.
    operation = 'Succeeded'
    pod = 'Healthy'
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
    expect(syncButton().className).toContain('pg-done')
    expect(syncButton().disabled).toBe(false)
    expect(screen.queryByTestId('argo-verdict')).toBeNull()
  })

  it('a sync that fails shakes the 同步 button, says Failed and Argo CD\'s reason under 上次同步, and the list is read again to learn how it ended', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      const why = 'one or more objects failed to apply, reason: Deployment.apps "demo" is invalid: spec.template.spec.containers[0].image: Required value'
      let operation: string | null = null
      tauri.answer = (cmd, args) => {
        if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
        // Argo CD writes the operation's end and its message once it has run it.
        if (cmd === 'argocd_app') return { ...detail(String((args.args as Record<string, unknown>).app), 'Degraded', operation), ...(operation === 'Failed' ? { operationMessage: why, operationFinishedAt: '2026-11-27T02:00:00Z' } : {}) }
        if (cmd === 'argocd_sync') { operation = 'Running'; return app('demo', 'busy', 'Progressing') }
        return undefined
      }
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      fireEvent.click(await screen.findByTestId('argo-sync'))
      fireEvent.click(screen.getByTestId('argo-sync-confirm'))
      await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
      await waitFor(() => expect(callsOf('argocd_app').length).toBeGreaterThan(1))
      operation = 'Failed'
      const lists = callsOf('argocd_list_apps').length
      // The follow's next read, 2 s on.
      await act(async () => { vi.advanceTimersByTime(2_000) })
      await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
      expect(syncButton().className).toContain('pg-fail')
      // 上次同步 says it failed, with Argo CD's own reason under it (all of it on hover).
      expect(screen.getByTestId('argo-last-sync').textContent).toContain(EN['ops.argo.op_failed'])
      const reason = screen.getByTestId('argo-last-sync-why')
      expect(reason.textContent).toBe(why)
      expect(reason.title).toBe(why)
      // It slides in as the word rolls to Failed.
      expect(reason.className).toContain('pg-swap-in')
      await waitFor(() => expect(callsOf('argocd_list_apps').length).toBeGreaterThan(lists))
    } finally {
      vi.useRealTimers()
    }
  })

  it('a sync is followed until Argo CD has run it: a first read that still shows the operation before keeps the light on', async () => {
    let finishedAt = '2026-11-27T01:00:00Z'
    let pod: 'Degraded' | 'Healthy' = 'Degraded'
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return { ...detail(String((args.args as Record<string, unknown>).app), pod, 'Succeeded'), operationFinishedAt: finishedAt }
      // Argo CD starts the operation a moment after it is asked: the answer changes nothing yet.
      if (cmd === 'argocd_sync') return app('demo', 'problem', 'Degraded')
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByTestId('argo-sync'))
    fireEvent.click(screen.getByTestId('argo-sync-confirm'))
    await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
    const reads = callsOf('argocd_app').length
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(callsOf('argocd_app').length).toBeGreaterThan(reads))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(syncButton().dataset.following).toBe('true')
    expect(syncButton().className).not.toMatch(/pg-done|pg-fail/)
    // It ran: a new finish time, and the app stands.
    finishedAt = '2026-11-27T02:00:00Z'
    pod = 'Healthy'
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
    expect(syncButton().className).toContain('pg-done')
  })

  it('a sync that went through on an app Argo CD still judges broken is read on until the app stands, then the 同步 button settles', async () => {
    let operation: string | null = null
    let pod: 'Degraded' | 'Healthy' = 'Degraded'
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), pod, operation)
      if (cmd === 'argocd_sync') { operation = 'Running'; return app('demo', 'busy', 'Progressing') }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByTestId('argo-sync'))
    fireEvent.click(screen.getByTestId('argo-sync-confirm'))
    await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
    // Argo CD wrote the sync's end before it judged the pods again: a Deployment past its deadline still reads Degraded.
    operation = 'Succeeded'
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(screen.getByTestId('argo-app').textContent).toContain('Succeeded'))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    expect(syncButton().dataset.following).toBe('true')
    expect(syncButton().className).not.toMatch(/pg-done|pg-fail/)
    // The rollout heals it.
    pod = 'Healthy'
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
    expect(syncButton().className).toContain('pg-done')
  })

  it('a sync that went through but leaves the app broken when the time is up shakes the 同步 button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let operation: string | null = null
      tauri.answer = (cmd, args) => {
        if (cmd === 'argocd_list_apps') return [app('demo', 'problem', 'Degraded')]
        if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Degraded', operation)
        if (cmd === 'argocd_sync') { operation = 'Running'; return app('demo', 'busy', 'Progressing') }
        return undefined
      }
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      fireEvent.click(await screen.findByTestId('argo-sync'))
      fireEvent.click(screen.getByTestId('argo-sync-confirm'))
      await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
      await waitFor(() => expect(callsOf('argocd_app').length).toBeGreaterThan(1))
      operation = 'Succeeded'
      // The follow's next read, 2 s on: gone through, and the app still broken. It is read on, with no answer yet.
      await act(async () => { vi.advanceTimersByTime(2_000) })
      await waitFor(() => expect(screen.getByTestId('argo-app').textContent).toContain('Succeeded'))
      expect(syncButton().dataset.following).toBe('true')
      expect(syncButton().className).not.toMatch(/pg-done|pg-fail/)
      await act(async () => { vi.advanceTimersByTime(44_000) })
      await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
      expect(syncButton().className).toContain('pg-fail')
    } finally {
      vi.useRealTimers()
    }
  })

  it('a sync still running when the time is up only stops its light: no ring on the 同步 button', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      tauri.answer = (cmd, args) => {
        if (cmd === 'argocd_list_apps') return [app('demo', 'busy', 'Progressing')]
        if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Degraded', 'Running')
        if (cmd === 'argocd_sync') return app('demo', 'busy', 'Progressing')
        return undefined
      }
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      fireEvent.click(await screen.findByTestId('argo-sync'))
      fireEvent.click(screen.getByTestId('argo-sync-confirm'))
      await waitFor(() => expect(syncButton().dataset.following).toBe('true'))
      await act(async () => { vi.advanceTimersByTime(45_000) })
      await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
      expect(syncButton().className).not.toMatch(/pg-done|pg-fail|pg-working/)
      expect(syncButton().disabled).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a sync being stopped gets no green ring and is read again until it has stopped', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let operation: string | null = null
      tauri.answer = (cmd, args) => {
        if (cmd === 'argocd_list_apps') return [app('demo', 'busy', 'Progressing')]
        if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy', operation)
        if (cmd === 'argocd_sync') { operation = 'Running'; return app('demo', 'busy', 'Progressing') }
        return undefined
      }
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      fireEvent.click(await screen.findByTestId('argo-sync'))
      fireEvent.click(screen.getByTestId('argo-sync-confirm'))
      await waitFor(() => expect(screen.getByTestId('argo-last-sync').textContent).toBe(EN['ops.argo.syncing']))
      // Someone stops it in Argo CD: still under way, so no ring yet.
      operation = 'Terminating'
      fireEvent.click(screen.getByTestId('argo-map-refresh'))
      await waitFor(() => expect(screen.getByTestId('argo-last-sync').textContent).toBe(EN['ops.argo.op_stopping']))
      expect(syncButton().className).not.toMatch(/pg-done/)
      await act(async () => { vi.advanceTimersByTime(50_000) })
      await waitFor(() => expect(syncButton().dataset.following).toBeUndefined())
      expect(syncButton().className).not.toMatch(/pg-done|pg-fail/)
      // Still stopping after the follow: read on (every 5 s) until Argo CD says it has stopped.
      const reads = callsOf('argocd_app').length
      await act(async () => { vi.advanceTimersByTime(30_000) })
      expect(callsOf('argocd_app').length).toBeGreaterThan(reads)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a confirmation fades out when it closes, and closes at once for a person who asked for less motion', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? [app('demo', 'ok', 'Healthy')] : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const frame = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-leaving]')
    wantMotion(false)
    fireEvent.click(await screen.findByTestId('argo-sync'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.common.cancel'] }))
    expect(frame()!.className).toContain('pg-leave')
    // Leaving, nothing in it answers a click or a key.
    expect(frame()!.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('argo-sync-confirm')).toBeNull())
    wantMotion(true)
    fireEvent.click(screen.getByTestId('argo-sync'))
    fireEvent.click(screen.getByRole('button', { name: EN['ops.common.cancel'] }))
    expect(screen.queryByTestId('argo-sync-confirm')).toBeNull()
  })

  it('the sheet fades out when its node goes away under it (a restarted pod), and nothing stays selected', async () => {
    let gone = false
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') { const full = detail(String(a.app), 'Healthy'); return gone ? { ...full, tree: full.tree.filter((n) => n.uid !== 'p2') } : full }
      if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
      if (cmd === 'argocd_events') return []
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    wantMotion(false)
    fireEvent.click((await screen.findAllByTestId('argo-map-pod')).find((pod) => pod.title === 'demo-2')!)
    const sheet = await screen.findByTestId('argo-node-drawer')
    gone = true
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(sheet.querySelector('[role="dialog"]')!.className).toContain('pg-leave'))
    expect(sheet.querySelector('[role="dialog"]')!.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
    // Nothing stays selected: the pod coming back does not open it again.
    gone = false
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    await waitFor(() => expect(screen.getAllByTestId('argo-map-pod')).toHaveLength(2))
    expect(screen.queryByTestId('argo-node-drawer')).toBeNull()
  })

  it('the sheet\'s tab underline is measured again when the events\' count arrives and moves the tabs after it', async () => {
    let answerEvents: (events: unknown) => void = () => undefined
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      if (cmd === 'argocd_events') return new Promise((resolve) => { answerEvents = resolve })
      if (cmd === 'argocd_logs') return []
      return undefined
    }
    // jsdom lays nothing out: a tab is 50 px wide (20 more with a count in it), side by side.
    const width = (el: HTMLElement): number => 50 + (el.querySelector('span') ? 20 : 0)
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'tab' ? width(this) : 0 })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.getAttribute('role') !== 'tab') return 0
      const tabs = [...this.parentElement!.querySelectorAll<HTMLElement>(':scope > [role="tab"]')]
      return tabs.slice(0, tabs.indexOf(this)).reduce((sum, tab) => sum + width(tab), 0)
    })
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const version = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'rs')!
    fireEvent.click(within(await waitFor(() => { expect(version()).toBeTruthy(); return version() })).getByTestId('argo-map-open-logs'))
    const sheet = await screen.findByTestId('argo-node-drawer')
    const line = (): HTMLElement => sheet.querySelector<HTMLElement>('[role="tablist"] > span[aria-hidden="true"]')!
    await waitFor(() => expect(line().style.transform).toBe('translateX(100px)'))
    await act(async () => { answerEvents([{ kind: 'Warning', reason: 'BackOff', message: 'x', count: 1, first: null, last: null }, { kind: 'Normal', reason: 'Pulled', message: 'y', count: 1, first: null, last: null }]) })
    await waitFor(() => expect(line().style.transform).toBe('translateX(120px)'))
  })

  it('the sheet\'s events that cannot be read swap their problem in; a tab opened on it later comes with the tab\'s own swap', async () => {
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String((args.args as Record<string, unknown>).app), 'Healthy')
      if (cmd === 'argocd_events') throw opsError('UNREACHABLE', 'Argo CD did not answer.')
      if (cmd === 'argocd_logs') return []
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const version = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'rs')!
    fireEvent.click(within(await waitFor(() => { expect(version()).toBeTruthy(); return version() })).getByTestId('argo-map-open-events'))
    const sheet = await screen.findByTestId('argo-node-drawer')
    const problem = async (): Promise<HTMLElement> => (await within(sheet).findByText('Argo CD did not answer.')).closest<HTMLElement>('[role="alert"]')!.parentElement!
    expect((await problem()).className).toContain('pg-swap-in')
    await waitFor(async () => expect((await problem()).className).not.toContain('pg-swap-in'), { timeout: 2000 })
    fireEvent.click(within(sheet).getByTestId('argo-node-tab-summary'))
    fireEvent.click(within(sheet).getByTestId('argo-node-tab-events'))
    expect(within(sheet).getByTestId('argo-node-tab-body').className).toContain('pg-swap-in')
    expect((await problem()).className).not.toContain('pg-swap-in')
  })

  it('draws the tree\'s wires from the cards\' cells, which stay put while a card rises or slides in', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? [app('demo', 'ok', 'Healthy')] : cmd === 'argocd_app' ? detail(String((args.args as Record<string, unknown>).app), 'Healthy') : undefined)
    const at: Record<string, [number, number]> = { '#app': [0, 0], dep: [300, 0], rs: [600, 0] }
    const box = (left: number, top: number): DOMRect => ({ left, top, right: left + 250, bottom: top + 138, width: 250, height: 138, x: left, y: top, toJSON: () => ({}) }) as DOMRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement
      if (el.dataset?.testid === 'argo-map-tree') return box(0, 0)
      const card = el.dataset?.testid === 'argo-map-node' ? el : null
      const key = (card ?? el.querySelector?.<HTMLElement>('[data-testid="argo-map-node"]'))?.dataset.key
      const spot = key === undefined ? undefined : at[key]
      if (!spot) return box(0, 0)
      // A card mid-rise, or what it slides in, sits lower and narrower than where it settles; its cell stays where it settles.
      return card || el.dataset?.move ? box(spot[0] + 6, spot[1] + 17) : box(spot[0], spot[1])
    })
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const wires = (): string[] => [...screen.getByTestId('argo-map-tree').querySelectorAll(':scope > svg > g > path')].map((path) => path.getAttribute('d')!)
    await waitFor(() => expect(wires()).toHaveLength(2))
    expect(wires()).toEqual(['M250,69 H272 V69 H293', 'M550,69 H572 V69 H593'])
  })

  it('a state chip filters the map without building it again: a folded workload stays folded, and what comes back does not rise again', async () => {
    const two = (name: string): ArgoAppDetail => {
      const one = detail(name, 'Degraded')
      return { ...one, tree: [...one.tree, node('ss', 'StatefulSet', { name: 'ledger', health: 'Healthy' }), node('ss-0', 'Pod', { name: 'ledger-0', parents: ['ss'], health: 'Healthy' })] }
    }
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? [app('demo', 'problem', 'Degraded')] : cmd === 'argocd_app' ? two(String((args.args as Record<string, unknown>).app)) : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const cards = (): HTMLElement[] => screen.getAllByTestId('argo-map-node')
    const keys = (): string[] => cards().map((card) => card.dataset.key!)
    await waitFor(() => expect(keys()).toContain('rs'))
    // The tree's cards rose in on first sight, one after another.
    expect(cards().map((card) => card.style.getPropertyValue('--pg-i'))).toEqual(['0', '1', '2', '3', '4'])
    fireEvent.click(screen.getAllByTestId('argo-map-fold')[0]!)
    expect(keys()).not.toContain('rs')
    await waitFor(() => expect(cards().some((card) => card.className.includes('pg-rise-item'))).toBe(false), { timeout: 2000 })
    fireEvent.click(screen.getByTestId('argo-map-show-ok'))
    fireEvent.click(screen.getByTestId('argo-map-show-all'))
    expect(keys()).toEqual(['#app', 'dep', 'ss', 'ss#pods'])
    expect(cards().some((card) => /pg-rise-item|pg-item-new/.test(card.className))).toBe(false)
    // Unfolded here, its versions rise in again.
    fireEvent.click(screen.getAllByTestId('argo-map-fold')[0]!)
    expect(cards().find((card) => card.dataset.key === 'rs')!.className).toContain('pg-rise-item')
  })

  /** `detail`'s app with a second, healthy workload (a StatefulSet `ledger` owning its pod). */
  const withLedger = (name: string): ArgoAppDetail => {
    const one = detail(name, 'Degraded')
    return { ...one, tree: [...one.tree, node('ss', 'StatefulSet', { name: 'ledger', health: 'Healthy' }), node('ss-0', 'Pod', { name: 'ledger-0', parents: ['ss'], health: 'Healthy' })] }
  }
  const mapKeys = (): string[] => screen.getAllByTestId('argo-map-node').map((card) => card.dataset.key!)

  it('a find that finds nothing says so under its box and keeps the map as it was: a fold stays, and nothing rises again when it is cleared', async () => {
    tauri.answer = (cmd, args) => (cmd === 'argocd_list_apps' ? [app('demo', 'problem', 'Degraded')] : cmd === 'argocd_app' ? withLedger(String((args.args as Record<string, unknown>).app)) : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toContain('rs'))
    fireEvent.click(screen.getAllByTestId('argo-map-fold')[0]!)
    const cards = (): HTMLElement[] => screen.getAllByTestId('argo-map-node')
    await waitFor(() => expect(cards().some((card) => card.className.includes('pg-rise-item'))).toBe(false), { timeout: 2000 })
    fireEvent.change(screen.getByTestId('argo-map-find-input'), { target: { value: 'nothing-like-it' } })
    expect(screen.getByTestId('argo-map-find-none').className).toContain('pg-swap-in')
    // The find hides nothing: the map stays as it is, its fold too.
    expect(mapKeys()).toEqual(['#app', 'dep', 'ss', 'ss#pods'])
    expect(screen.queryByTestId('argo-map-none')).toBeNull()
    fireEvent.change(screen.getByTestId('argo-map-find-input'), { target: { value: '' } })
    expect(screen.queryByTestId('argo-map-find-none')).toBeNull()
    expect(mapKeys()).toEqual(['#app', 'dep', 'ss', 'ss#pods'])
    expect(cards().some((card) => /pg-rise-item|pg-item-new/.test(card.className))).toBe(false)
  })

  it('a state picked on the map is let go when a re-read leaves one workload and takes the chips away', async () => {
    let both = true
    tauri.answer = (cmd, args) => {
      const name = String((args.args as Record<string, unknown> | undefined)?.app)
      return cmd === 'argocd_list_apps' ? [app('demo', 'problem', 'Degraded')] : cmd === 'argocd_app' ? (both ? withLedger(name) : detail(name, 'Degraded')) : undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toContain('ss'))
    fireEvent.click(screen.getByTestId('argo-map-show-ok'))
    expect(mapKeys()).toEqual(['#app', 'ss', 'ss#pods'])
    both = false
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    // No chip is left to change it: the one workload shows, not "none in that state".
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs']))
    expect(screen.queryByTestId('argo-map-filter')).toBeNull()
    expect(screen.queryByTestId('argo-map-none')).toBeNull()
  })

  it('in the one-row-per-workload view an end shows around a spinner too: a restarted pod settles while an older version still rolls', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      let restarted: 'Healthy' | 'Progressing' = 'Healthy'
      tauri.answer = (cmd, args) => {
        const a = args.args as Record<string, unknown>
        if (cmd === 'argocd_list_apps') return [app('demo', 'busy', 'Progressing')]
        if (cmd === 'argocd_app') {
          const one = detail(String(a.app), 'Healthy')
          return { ...one, tree: [
            node('dep', 'Deployment', { name: 'demo', health: 'Progressing' }),
            node('rs', 'ReplicaSet', { name: 'demo-7bc8', parents: ['dep'], revision: '12' }),
            node('p1', 'Pod', { name: 'demo-1', parents: ['rs'], health: 'Healthy' }),
            node('p2', 'Pod', { name: 'demo-2', parents: ['rs'], health: restarted }),
            node('rs-old', 'ReplicaSet', { name: 'demo-6aa1', parents: ['dep'], revision: '11' }),
            node('p0', 'Pod', { name: 'demo-0', parents: ['rs-old'], health: 'Progressing' }),
          ] }
        }
        if (cmd === 'argocd_restart_pod') { restarted = 'Progressing'; return { done: true } }
        if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
        if (cmd === 'argocd_events') return []
        return undefined
      }
      render(<ArgoPane place={PLACE} argoUrl={null} />)
      fireEvent.click(await screen.findByTestId('argo-map-style-rows'))
      const row = (): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === 'dep')!
      const mark = (): HTMLElement => within(row()).getAllByTestId('argo-map-mark')[0]!
      // The older version still rolls: the row's mark is a spinner.
      expect(mark().querySelector('.animate-spin')).not.toBeNull()
      fireEvent.click(screen.getAllByTestId('argo-map-pod').find((pod) => pod.title === 'demo-2')!)
      fireEvent.click(within(await screen.findByTestId('argo-node-drawer')).getByTestId('argo-node-restart-pod'))
      fireEvent.click(await screen.findByTestId('argo-action-confirm'))
      await waitFor(() => expect(row().dataset.working).toBe('true'))
      await waitFor(() => expect(screen.getAllByTestId('argo-map-pod').find((pod) => pod.title === 'demo-2')!.dataset.tone).toBe('busy'))
      // Its new pod is up on the follow's next read, 2 s on.
      restarted = 'Healthy'
      await act(async () => { vi.advanceTimersByTime(2_000) })
      await waitFor(() => expect(row().dataset.ended).toBe('pg-done'))
      expect(mark().className).toContain('pg-done')
      expect(mark().querySelector('.animate-spin')).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the app card\'s refresh that fails puts the problem, swapping in, in the detail\'s place, and leaves no end behind', async () => {
    let fail = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') { if (fail) throw opsError('UNREACHABLE', 'Argo CD did not answer.'); return detail(String((args.args as Record<string, unknown>).app), 'Healthy') }
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    fireEvent.click(await screen.findByTestId('argo-map-refresh'))
    await waitFor(() => expect(screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === '#app')!.dataset.ended).toBe('pg-done'))
    fail = true
    const timers = vi.spyOn(window, 'setTimeout')
    fireEvent.click(screen.getByTestId('argo-map-refresh'))
    const note = await screen.findByText('Argo CD did not answer.')
    expect(note.closest('[role="alert"]')!.parentElement!.className).toContain('pg-swap-in')
    expect(screen.queryByTestId('argo-map')).toBeNull()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
    // No settle was started for a card that is gone.
    expect(timers.mock.calls.some(([, ms]) => ms === OUTCOME_MS)).toBe(false)
  })

  it('the node sheet fades out when it closes, and closes at once for a person who asked for less motion', async () => {
    tauri.answer = (cmd, args) => {
      const a = args.args as Record<string, unknown>
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') return detail(String(a.app), 'Healthy')
      if (cmd === 'argocd_pod') return { name: a.pod, namespace: a.namespace, phase: 'Running', nodeName: null, startedAt: null, containers: [] }
      if (cmd === 'argocd_events') return []
      return undefined
    }
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const open = async (): Promise<HTMLElement> => {
      fireEvent.click((await screen.findAllByTestId('argo-map-pod'))[0]!)
      return screen.findByTestId('argo-node-drawer')
    }
    wantMotion(false)
    let sheet = await open()
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(within(sheet).getByRole('dialog').className).toContain('pg-leave')
    await waitFor(() => expect(screen.queryByTestId('argo-node-drawer')).toBeNull())
    wantMotion(true)
    sheet = await open()
    fireEvent.keyDown(sheet, { key: 'Escape' })
    expect(screen.queryByTestId('argo-node-drawer')).toBeNull()
  })

  /** admin's rolling restart a read at a time, as the map's follow-up reads see it, beside a worker that stays as it is:
   *  1 Version 26 serves | 2 Version 27 comes up, its pod starting | 5 Version 26's pod is gone (an old version now). */
  let stage = 1
  const rollout = (): ArgoAppDetail => ({
    ...detail('admin', 'Healthy'),
    tree: [
      node('dep', 'Deployment', { name: 'admin', health: stage === 2 ? 'Progressing' : 'Healthy' }),
      node('rs26', 'ReplicaSet', { name: 'admin-26', parents: ['dep'], revision: '26' }),
      ...(stage < 5 ? [node('p26', 'Pod', { name: 'admin-26-a', parents: ['rs26'], health: 'Healthy' })] : []),
      ...(stage >= 2 ? [node('rs27', 'ReplicaSet', { name: 'admin-27', parents: ['dep'], revision: '27' }), node('p27', 'Pod', { name: 'admin-27-a', parents: ['rs27'], health: stage === 2 ? 'Progressing' : 'Healthy' })] : []),
      node('wk', 'Deployment', { name: 'worker', health: 'Healthy' }),
      node('wrs', 'ReplicaSet', { name: 'worker-9', parents: ['wk'], revision: '9' }),
      node('w1', 'Pod', { name: 'worker-9-a', parents: ['wrs'], health: 'Healthy' }),
    ],
  })
  const restarting = (at: number): void => {
    stage = at
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [app('admin', 'ok', 'Healthy')] : cmd === 'argocd_app' ? rollout() : cmd === 'argocd_restart' ? { done: true } : cmd === 'argocd_events' || cmd === 'argocd_logs' ? [] : undefined)
  }
  /** jsdom lays nothing out. Here the map's cells stand 300 px apart across and 154 px down (their inline grid place;
   *  one set in the middle of the rows it spans, `self-center`, half a row lower for each row past its first), what
   *  moves in a cell stands at its top (while it slides, where its slide starts: its first frame), a band's pod squares
   *  line up from its right end, 19 px each, and offsets count from the nearest positioned box around (`relative`). */
  const layOut = (): void => {
    const start = (el: Element | null): number => Number(/^\d+/.exec((el as HTMLElement | null)?.style?.gridRow ?? '')?.[0] ?? 0)
    const top = (cell: Element | null): number => {
      const span = Number(/span (\d+)/.exec((cell as HTMLElement).style.gridRow)?.[1] ?? 1)
      return (start(cell) - 1) * 154 + (cell!.classList.contains('self-center') ? (span - 1) * 77 : 0)
    }
    vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockImplementation(function (this: HTMLElement) { return this.parentElement?.closest('.relative') ?? null })
    vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return start(this.parentElement) ? top(this.parentElement) : 0 })
    vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid !== 'argo-map-pod') return 0
      const all = [...this.parentElement!.children]
      return 250 - (all.length - all.indexOf(this)) * 19
    })
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid !== 'argo-map-tree') return 0
      return Math.max(...[...this.children].map((cell) => { const [, at, span] = /^(\d+)(?: \/ span (\d+))?/.exec((cell as HTMLElement).style.gridRow ?? '') ?? []; return at ? Number(at) + Number(span ?? 1) - 1 : 0 })) * 154
    })
    const box = (left: number, top: number): DOMRect => ({ left, top, right: left + 250, bottom: top + 138, width: 250, height: 138, x: left, y: top, toJSON: () => ({}) }) as DOMRect
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement
      const column = Number(el.style?.gridColumn || 0)
      if (column) return box((column - 1) * 300, top(el))
      const cell = el.parentElement
      if (!el.dataset?.move || !cell?.style.gridColumn) return box(0, 0)
      const sliding = /pg-move-[ab]/.test(el.className)
      const off = (name: string): number => (sliding ? parseFloat(el.style.getPropertyValue(name)) || 0 : 0)
      return box((Number(cell.style.gridColumn) - 1) * 300 + off('--pg-dx'), top(cell) + off('--pg-dy'))
    })
  }
  const card = (key: string): HTMLElement => screen.getAllByTestId('argo-map-node').find((one) => one.dataset.key === key)!
  /** A card's slide (on what it moves in): its class, and how far down (or up) from its place it starts. */
  const slideOf = (key: string): [string, string] => { const frame = card(key).parentElement!; return [/pg-move-[ab]/.exec(frame.className)?.[0] ?? '', frame.style.getPropertyValue('--pg-dy')] }
  const wire = (d: string): Element | undefined => [...screen.getByTestId('argo-map-tree').querySelectorAll(':scope > svg > g')].find((g) => g.querySelector('path')!.getAttribute('d') === d)
  /** The wire between two cards (`from>to`), and where it runs now. */
  const wireOf = (ends: string): HTMLElement | undefined => [...screen.getByTestId('argo-map-tree').querySelectorAll<HTMLElement>(':scope > svg > g')].find((g) => g.dataset.wire === ends)
  const route = (ends: string): string | null | undefined => wireOf(ends)?.querySelector('path')!.getAttribute('d')
  /** The map's first entrances have played (and been taken off). */
  const settled = (): Promise<void> => waitFor(() => expect(screen.getByTestId('argo-map').innerHTML).not.toMatch(/pg-rise-item|pg-card-in|pg-item-new|pg-pod-in/), { timeout: 2000 })
  const readAgain = (): void => { fireEvent.click(screen.getByTestId('argo-map-refresh')) }
  const MOTION = /pg-move-[ab]|pg-card-in|pg-pod-in|pg-pod-out|pg-wire-in|pg-wire-out|pg-fade-out|pg-sls-fade-out|pg-leave/

  it('a restart\'s new version comes in at the top while what it pushed down slides from where it stood; a new wire fades in, and changed words roll', async () => {
    restarting(1)
    layOut()
    wantMotion(false)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs26', 'wk', 'wrs']))
    await settled()
    const before = ['#app>dep', 'dep>rs26', '#app>wk', 'wk>wrs'].map(wireOf)
    expect(before.map((g) => g?.querySelector('path')!.getAttribute('d'))).toEqual(['M250,69 H272 V69 H293', 'M550,69 H572 V69 H593', 'M250,69 H272 V223 H293', 'M550,223 H572 V223 H593'])
    stage = 2
    readAgain()
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs27', 'rs26', 'wk', 'wrs']))
    // The new version fades in as it rises, uncovered as Version 26 slides off it; its pod pops in.
    expect(card('rs27').className).toContain('pg-card-in')
    expect(within(card('rs27')).getByTestId('argo-map-pod').className).toContain('pg-pod-in')
    // What it pushed down starts where it stood, 154 px up, and slides; the Deployment's card, with two versions now,
    // glides from where it stood to the middle of them (half a row down).
    expect(slideOf('rs26')).toEqual(['pg-move-a', '-154px'])
    expect(slideOf('wk')).toEqual(['pg-move-a', '-154px'])
    expect(slideOf('wrs')).toEqual(['pg-move-a', '-154px'])
    expect(slideOf('dep')).toEqual(['pg-move-a', '-77px'])
    // Every wire keeps its element and rides along with its cards, drawn from where they stand in the slide's first
    // frame: nothing crossfades or jumps ahead to where the cards will be. The new version's wire fades in.
    expect(['#app>dep', 'dep>rs26', '#app>wk', 'wk>wrs'].map(wireOf)).toEqual(before)
    expect(before.map((g) => g!.getAttribute('class'))).toEqual([null, null, null, null])
    expect(before.map((g) => g!.querySelector('path')!.getAttribute('d'))).toEqual(['M250,69 H272 V69 H293', 'M550,69 H572 V69 H593', 'M250,69 H272 V223 H293', 'M550,223 H572 V223 H593'])
    expect(wireOf('dep>rs27')!.getAttribute('class')).toBe('pg-wire-in')
    expect(route('dep>rs27')).toBe('M550,69 H572 V69 H593')
    expect(screen.getByTestId('argo-map-tree').querySelector('.pg-wire-out')).toBeNull()
    // The Deployment's band: its old colour fades out over the new one, its icon fades in and its words roll in; the
    // card's mark pulses; its version badge rolls on to 27.
    const band = within(card('dep')).getByTestId('argo-map-band')
    expect(band.querySelector('.pg-fade-out')!.className).toContain('bg-success')
    expect(band.querySelector('.pg-tick')!.textContent).toBe('1 of 2 pods starting')
    expect(band.querySelector('.pg-swap-fade')).not.toBeNull()
    expect(band.querySelector('.pg-dot-flash')).toBeNull()
    expect(within(card('dep')).getByTestId('argo-map-mark').className).toContain('pg-dot-flash')
    expect(within(card('dep')).getByText('Version 27').className).toBe('pg-tick')
    // The line over the map rolls its new words in too.
    expect(within(screen.getByTestId('argo-map-lead')).getByText('admin is rolling out a new version.').className).toBe('pg-tick')
    // Once the cards have slid there, each wire runs to where its cards stand.
    await waitFor(() => expect(route('#app>wk')).toBe('M250,69 H272 V377 H293'), { timeout: 2000 })
    expect(['#app>dep', 'dep>rs27', 'dep>rs26', 'wk>wrs'].map(route)).toEqual(['M250,69 H272 V146 H293', 'M550,146 H572 V69 H593', 'M550,146 H572 V223 H593', 'M550,377 H572 V377 H593'])
    expect(screen.getByTestId('argo-map-tree').querySelectorAll(':scope > svg > g')).toHaveLength(5)
  })

  it('a version scaled to nothing fades out where it stood, its wire with it; then the cards under it close up, the tree keeping its height until they are there', async () => {
    restarting(2)
    layOut()
    wantMotion(false)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs27', 'rs26', 'wk', 'wrs']))
    await settled()
    stage = 5
    readAgain()
    const intoWorker = wireOf('#app>wk')
    await waitFor(() => expect(card('rs26').parentElement!.className).toContain('pg-leave'))
    // Leaving, it answers nothing, and nothing under it moves yet; its pod stays where it is in it.
    expect(card('rs26').parentElement!.hasAttribute('inert')).toBe(true)
    expect(wireOf('dep>rs26')!.getAttribute('class')).toBe('pg-sls-fade-out')
    expect(route('dep>rs26')).toBe('M550,146 H572 V223 H593')
    expect(slideOf('wk')).toEqual(['', ''])
    expect(slideOf('dep')).toEqual(['', ''])
    expect(within(card('rs26')).getByTestId('argo-map-pod').className).not.toMatch(/pg-move/)
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs27', 'wk', 'wrs']))
    // Then what was under it closes up, and the Deployment's card, with one version left, glides back up level with it.
    expect(slideOf('wk')).toEqual(['pg-move-a', '154px'])
    expect(slideOf('wrs')).toEqual(['pg-move-a', '154px'])
    expect(slideOf('dep')).toEqual(['pg-move-a', '77px'])
    // The worker's wire is the same one, riding up with it from where it stood; none is crossfaded.
    expect(wireOf('#app>wk')).toBe(intoWorker)
    expect(intoWorker!.getAttribute('class')).toBeNull()
    expect(route('#app>wk')).toBe('M250,69 H272 V377 H293')
    expect(route('dep>rs27')).toBe('M550,146 H572 V69 H593')
    expect(screen.getByTestId('argo-map-tree').querySelector('.pg-wire-out, .pg-wire-in')).toBeNull()
    // They start below the tree's new end: it keeps the height it had until they are up (no scrollbar, nothing cut off).
    expect(screen.getByTestId('argo-map-tree').style.minHeight).toBe('616px')
    // Nor does anything moving near its end (a fold line's words rolling in) make the frame around it scroll up and down:
    // where scrollbars show, one would flash and narrow the columns a moment. It scrolls across only, for a narrow window.
    expect(screen.getByTestId('argo-map-tree').parentElement!.className).toContain('overflow-y-hidden')
    await waitFor(() => expect(screen.getByTestId('argo-map-tree').style.minHeight).toBe(''), { timeout: 2000 })
    expect(route('#app>wk')).toBe('M250,69 H272 V223 H293')
    expect(route('dep>rs27')).toBe('M550,69 H572 V69 H593')
  })

  it('sets a workload with two or more versions in the middle of them (one with one, or folded, stands as before); the app card stays at the top', async () => {
    restarting(2)
    layOut()
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toEqual(['#app', 'dep', 'rs27', 'rs26', 'wk', 'wrs']))
    const cell = (key: string): HTMLElement => card(key).closest<HTMLElement>('[style*="grid-row"]')!
    const middle = (key: string): number => { const box = cell(key).getBoundingClientRect(); return box.top + 69 }
    // admin's card stands level with the middle of its two versions; the worker's with its one; the app's at the top.
    expect(cell('dep').className.split(/\s+/)).toContain('self-center')
    expect(cell('dep').style.gridRow).toBe('1 / span 2')
    expect(middle('dep')).toBe((middle('rs27') + middle('rs26')) / 2)
    expect(middle('wk')).toBe(middle('wrs'))
    expect(cell('#app').style.gridRow).toBe('1')
    expect(cell('#app').className).not.toContain('self-center')
    expect(cell('#app').querySelector('[data-move]')).toBeNull()
    // Folded, it takes one row, level with what is beside it.
    fireEvent.click(within(cell('dep')).getByTestId('argo-map-fold'))
    expect(cell('dep').style.gridRow).toBe('1 / span 1')
    expect(middle('dep')).toBe(middle('#app'))
  })

  it('a pod gone from a version shrinks away there, and the square left slides over the moment it goes, before anything else draws the map', async () => {
    let gone = false
    tauri.answer = (cmd, args) => {
      if (cmd === 'argocd_list_apps') return [app('demo', 'ok', 'Healthy')]
      if (cmd === 'argocd_app') { const full = detail(String((args.args as Record<string, unknown>).app), 'Healthy'); return gone ? { ...full, tree: full.tree.filter((n) => n.uid !== 'p2') } : full }
      return undefined
    }
    layOut()
    wantMotion(false)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const squares = (): HTMLElement[] => within(card('rs')).getAllByTestId('argo-map-pod')
    await waitFor(() => expect(squares()).toHaveLength(2))
    await settled()
    gone = true
    readAgain()
    await waitFor(() => expect(squares()[1]!.className).toContain('pg-pod-out'))
    await waitFor(() => expect(squares()).toHaveLength(1))
    // Lined up from the right, the square left moves 19 px right: it starts where it stood.
    expect(squares()[0]!.className).toMatch(/pg-move-[ab]/)
    expect(squares()[0]!.style.getPropertyValue('--pg-dx')).toBe('-19px')
  })

  it('a re-read that changed nothing moves nothing on the map', async () => {
    restarting(2)
    layOut()
    wantMotion(false)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toContain('rs27'))
    await settled()
    readAgain()
    await waitFor(() => expect(card('#app').dataset.ended).toBe('pg-done'))
    expect(screen.getByTestId('argo-map').innerHTML).not.toMatch(MOTION)
    expect(screen.getByTestId('argo-map').innerHTML).not.toMatch(/pg-tick|pg-dot-flash/)
  })

  it('for a person who asked for less motion the map changes with its read: nothing slides or fades, and a version scaled to nothing goes at once', async () => {
    restarting(1)
    layOut()
    wantMotion(true)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toContain('rs26'))
    stage = 2
    readAgain()
    await waitFor(() => expect(mapKeys()).toContain('rs27'))
    expect(slideOf('rs26')).toEqual(['', ''])
    expect(screen.getByTestId('argo-map-tree').querySelector('.pg-fade-out')).toBeNull()
    // A wire whose route changed goes with its read: none is kept where it ran.
    expect(wire('M250,69 H272 V223 H293')).toBeUndefined()
    expect(screen.getByTestId('argo-map-tree').querySelector('.pg-wire-out, .pg-sls-fade-out')).toBeNull()
    stage = 5
    readAgain()
    await screen.findByText('1 old versions, no pods')
    expect(mapKeys()).toEqual(['#app', 'dep', 'rs27', 'wk', 'wrs'])
    expect(screen.getByTestId('argo-map-tree').querySelector('.pg-wire-out, .pg-sls-fade-out')).toBeNull()
    expect(slideOf('wk')).toEqual(['', ''])
    expect(screen.getByTestId('argo-map-tree').style.minHeight).toBe('')
  })

  it('a page kept out of sight marks nothing as its map changes, and lets a version go with its read', async () => {
    restarting(1)
    layOut()
    wantMotion(false)
    const view = render(<PaneShown.Provider value={false}><ArgoPane place={PLACE} argoUrl={null} /></PaneShown.Provider>)
    await waitFor(() => expect(mapKeys()).toContain('rs26'))
    stage = 2
    readAgain()
    await waitFor(() => expect(mapKeys()).toContain('rs27'))
    expect(screen.getByTestId('argo-map').innerHTML).not.toMatch(MOTION)
    // Words changed out of sight are shown as they are: none rolls in (it would play when the page is shown again).
    expect(within(card('dep')).getByTestId('argo-map-band').textContent).toBe('1 of 2 pods starting')
    expect(screen.getByTestId('argo-map').querySelector('.pg-tick')).toBeNull()
    stage = 5
    readAgain()
    await screen.findByText('1 old versions, no pods')
    expect(mapKeys()).not.toContain('rs26')
    expect(screen.getByTestId('argo-map').innerHTML).not.toMatch(MOTION)
    // Shown again, what changed meanwhile stays as it is shown: nothing rolls in then.
    view.rerender(<PaneShown.Provider value><ArgoPane place={PLACE} argoUrl={null} /></PaneShown.Provider>)
    expect(screen.getByTestId('argo-map').querySelector('.pg-tick')).toBeNull()
  })

  it('in the one-row-per-workload view a gone pod\'s square shrinks away, the one left slides to its place, and the row\'s words roll', async () => {
    restarting(2)
    layOut()
    wantMotion(false)
    render(<Caps.Provider value={PLACES.direct}><ArgoPane place={PLACE} argoUrl={null} /></Caps.Provider>)
    fireEvent.click(await screen.findByTestId('argo-map-style-rows'))
    await settled()
    const squares = (): HTMLElement[] => within(card('dep')).getAllByTestId('argo-map-pod')
    expect(squares().map((one) => one.title)).toEqual(['admin-27-a', 'admin-26-a'])
    // Restarted, the map reads it again at once: Version 26's pod is gone by then.
    fireEvent.click(within(card('dep')).getByTitle(EN['ops.argo.act.do_restart']))
    stage = 5
    fireEvent.click(await screen.findByTestId('argo-action-confirm'))
    await waitFor(() => expect(squares()[1]?.className).toContain('pg-pod-out'))
    expect(squares()[1]!.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(squares()).toHaveLength(1))
    // Lined up from the right, the square left moves 19 px right: it starts where it stood.
    expect(squares()[0]!.className).toMatch(/pg-move-[ab]/)
    expect(squares()[0]!.style.getPropertyValue('--pg-dx')).toBe('-19px')
    expect(within(card('dep')).getByText('Version 27，1 pod').className).toBe('pg-tick')
  })

  it('the sheet\'s pod chips: a pod new while it is open pops in among them, and one gone fades out; the row stays with one pod', async () => {
    restarting(1)
    wantMotion(false)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    await waitFor(() => expect(mapKeys()).toContain('dep'))
    fireEvent.click(card('dep'))
    fireEvent.click(within(await screen.findByTestId('argo-node-drawer')).getByTestId('argo-node-tab-logs'))
    const chips = (): HTMLElement[] => [...(screen.queryByTestId('argo-node-pod-pick')?.querySelectorAll<HTMLElement>('button') ?? [])]
    // One pod: one chip, so nothing moves when a second one comes.
    expect(chips().map((chip) => chip.textContent)).toEqual(['admin-26-a'])
    stage = 2
    readAgain()
    await waitFor(() => expect(chips()).toHaveLength(2))
    expect(chips().map((chip) => [chip.textContent, chip.className.includes('pg-pod-in')])).toEqual([['admin-26-a', false], ['admin-27-a', true]])
    stage = 5
    readAgain()
    await waitFor(() => expect(chips()[0]?.className).toContain('pg-leave'))
    expect(chips()[0]!.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(chips().map((chip) => chip.textContent)).toEqual(['admin-27-a']))
  })
})

describe('the Ops top bar in motion', () => {
  const env = (name: string, vault: string | null, argo: string | null) => ({ env: name, vaultUrl: vault, argoUrl: argo, pulsars: [], vaultStatus: null, argoStatus: null })
  const SITES = [{ key: 'CP', environments: [env('QAT', 'http://cp-vault-qat.example.invalid', 'http://cp-argocd-qat.example.invalid')] }]
  const HELD = { set: true, username: null, kind: 'token', secret: 'kept-token' }

  it('a page kept keeps its 连接 while its credential is read again; the sites list stays on the tools with no place, and only the crumb goes', async () => {
    let slowCredential = false
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'jenkins_url_get') return 'http://jenkins.example.invalid'
      if (cmd === 'ops_credential_status') return slowCredential ? new Promise(() => undefined) : HELD
      if (cmd === 'vault_mounts' || cmd === 'vault_list' || cmd === 'argocd_list_apps' || cmd === 'jenkins_list_jobs') return []
      return undefined
    }
    // jsdom lays nothing out: each tool is 60 px wide, side by side (the block under the chosen one needs a size).
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.getAttribute('role') === 'tab' ? 60 : 0 })
    deletePersistedValue(OPS_LOCAL_KEY)
    await listSites() // the shared list may hold an earlier test's answer
    render(<OpsModule active />)
    await screen.findByTestId('vault-list')
    await screen.findByTestId('ops-connection')
    expect(screen.getByTestId('page-crumb').textContent).toBe('CP/QAT')
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    await screen.findByTestId('jenkins-list')
    slowCredential = true // from now on the credential check never answers
    fireEvent.click(screen.getByTestId('ops-system-vault'))
    expect(screen.getByTestId('vault-list')).toBeVisible()
    expect(screen.getByTestId('ops-connection')).toBeInTheDocument()
    // Jenkins has no place: the list does not move or fade (the layout never jumps), the crumb and the status bar's
    // place go, and the tool's block slides (one marker, no shadow).
    fireEvent.click(screen.getByTestId('ops-system-jenkins'))
    expect(screen.getByTestId('ops-place')).toBeInTheDocument()
    expect(screen.getByTestId('ops-place').closest('[inert]')).toBeNull()
    expect(screen.queryByTestId('page-crumb')).toBeNull()
    expect(screen.queryByTestId('ops-status-place')).toBeNull()
    expect(screen.getByTestId('ops-system-thumb').className).not.toMatch(/shadow/)
  })

  it('the place picker the Client and the Broker keep fades its list out when it closes, and closes at once for a person who asked for less motion', async () => {
    const onChange = vi.fn()
    render(<SiteEnvironmentPicker lists={siteListsOf(NO_ENVIRONMENT_LISTS, SITES)} value={{ site: 'CP', environment: 'QAT' }} onChange={onChange} testId="ops-place" />)
    const trigger = within(screen.getByTestId('ops-place')).getByRole('button')
    wantMotion(false)
    fireEvent.click(trigger)
    const panel = await screen.findByTestId('ops-place-panel')
    fireEvent.keyDown(panel, { key: 'Escape' })
    expect(panel.className).toContain('pg-leave')
    // Leaving, nothing in it answers a click or a key.
    expect(panel.hasAttribute('inert')).toBe(true)
    await waitFor(() => expect(screen.queryByTestId('ops-place-panel')).toBeNull())
    wantMotion(true)
    fireEvent.click(trigger)
    fireEvent.keyDown(await screen.findByTestId('ops-place-panel'), { key: 'Escape' })
    expect(screen.queryByTestId('ops-place-panel')).toBeNull()
  })

  it('a system not set up here swaps its connection in with a fade, its head rising: the panel\'s confirmation is position:fixed', async () => {
    tauri.answer = (cmd) => {
      if (cmd === 'sites_list') return SITES
      if (cmd === 'ops_credential_status') return { set: false, username: null, kind: 'token', secret: null }
      return undefined
    }
    deletePersistedValue(OPS_LOCAL_KEY)
    await listSites()
    render(<OpsModule active />)
    const head = await screen.findByTestId('ops-connect-head')
    expect(head.className).toContain('pg-swap-in')
    // What holds the panel (and its 清除 confirmation) only fades: a moving transform would hold that popup.
    expect(head.parentElement!.className).toContain('pg-swap-fade')
    expect(head.parentElement!.className).not.toContain('pg-swap-in')
  })
})

describe('no app to open', () => {
  it('says what the page is for in three steps, and its button goes to the search', async () => {
    tauri.answer = (cmd) => (cmd === 'argocd_list_apps' ? [] : undefined)
    render(<ArgoPane place={PLACE} argoUrl={null} />)
    const empty = await screen.findByTestId('argo-pick')
    expect(within(empty).getByText(EN['ops.argo.pick_title'])).toBeTruthy()
    expect(within(empty).getByTestId('empty-steps').querySelectorAll('li')).toHaveLength(3)
    fireEvent.click(within(empty).getByTestId('argo-find-app'))
    expect(document.activeElement).toBe(within(screen.getByTestId('argo-list')).getByRole('searchbox'))
  })
})
