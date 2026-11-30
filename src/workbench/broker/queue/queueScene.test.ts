import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { formatNumber, t } from '../../lib/i18n'
import { QueueScene, entryChip, lift, nameLefts, type Chip, type SceneDim, type SceneMode } from './queueScene'

function make() {
  const app = document.createElement('div')
  const stage = document.createElement('section')
  app.append(stage)
  document.body.append(app)
  const events = { why: vi.fn(), note: vi.fn(), fellBack: vi.fn() }
  const scene = new QueueScene(app, stage, events, { reducedMotion: true })
  scene.configure([0, 1, 2], ['audit', 'worker'], [[20, 3], [20, 3], [20, 3]])
  scene.setMode('track')
  scene.setDim('3d', false)
  return { app, scene, events }
}

describe('the names over the 3D track', () => {
  it('a head\'s name at the tail rises over the 「Way in」 caption instead of covering it, however long', () => {
    // A short one already stands clear of it.
    expect(lift([entryChip(20, t('broker.queue.entry'))], 20 * 26 + 23, 'audit', 44, 21, 196)).toBe(44)
    for (const name of ['ADD_PLAYERS_FREESPIN', 'CALCULATE_TIER', 'x'.repeat(120)]) {
      const placed: Chip[] = [entryChip(20, t('broker.queue.entry'))]
      // At the tail: its centre is 69 px before the caption's.
      expect(lift(placed, 20 * 26 + 23, name, 44, 21, 196)).toBeGreaterThan(50)
    }
  })

  it('a name far back from the tail stays at its own height', () => {
    const placed: Chip[] = [entryChip(20, t('broker.queue.entry'))]
    expect(lift(placed, 4 * 26 + 23, 'ADD_PLAYERS_FREESPIN', 44, 21, 196)).toBe(44)
  })

  it('a very long name is counted at the chip\'s widest, so it does not push others away as if it were longer', () => {
    const placed: Chip[] = []
    lift(placed, 0, 'x'.repeat(300), 44, 21, 196)
    expect(placed[0]!.w).toBe(196)
  })

  it('the first lane\'s head names carry their whole name as a title, the chip ends in "…" past its widest', () => {
    const { app } = make()
    const tag = app.querySelector<HTMLElement>('.lane .tag')!
    expect(tag.title).toBe(tag.textContent)
    const css = readFileSync('src/workbench/broker/queue/queueScene.css', 'utf8')
    expect(css).toMatch(/\.bq \.tag \{[^}]*width: max-content;[^}]*max-width: 180px;[^}]*text-overflow: ellipsis;/)
  })
})

describe('the queue picture', () => {
  it('draws a lane per partition and a reading head per subscription in every view', () => {
    const { app } = make()
    expect(app.querySelectorAll('.lane')).toHaveLength(3)
    expect(app.querySelectorAll('.lane .cur')).toHaveLength(6)
    expect(app.querySelectorAll('.ft .fl')).toHaveLength(3)
    expect(app.querySelectorAll('.hall:not(.flat) .sign')).toHaveLength(3)
  })

  it('holds a reading head before your message until its cursor proves the read', () => {
    const { app, scene } = make()
    scene.admitted('1', 1)
    const lane = scene.state.lanes[1]!
    const seq = lane.tail
    expect(app.querySelector('.flag')?.textContent).toContain('1')
    // The broker says the worker has nothing left: without a proof its head still stops before yours.
    scene.update([{ part: 1, arrivals: 1, backlogs: [20, 0] }], 0)
    expect(lane.cur[1]).toBe(seq - 1)
    scene.prove('1', ['waiting', 'read'], false)
    expect(lane.cur[1]).toBeGreaterThanOrEqual(seq)
    expect(lane.cur[0]).toBeLessThan(seq)
  })

  it('says every subscription read your message only when all did, the ones not drawn too', () => {
    const { scene } = make()
    scene.admitted('1', 1)
    const lane = scene.state.lanes[1]!
    const seq = lane.tail
    // Both drawn heads read it; a subscription not drawn has not.
    scene.prove('1', ['read', 'read'], false)
    expect(scene.words(lane, seq, '1').state).not.toBe('done')
    scene.prove('1', ['read', 'read'], true)
    expect(scene.words(lane, seq, '1').state).toBe('done')
  })

  it('a refused send says why and places nothing, and blames no partition the answer did not name', () => {
    const { app, scene, events } = make()
    scene.refused('2', null, 'timed out', false)
    expect(events.why).toHaveBeenCalledWith(t('broker.queue.why.refused', { reason: 'timed out' }))
    expect(app.querySelectorAll('.c.mine')).toHaveLength(0)
    scene.setMode('counter')
    scene.refused('3', null, 'timed out', false)
    expect(events.why).toHaveBeenLastCalledWith(t('broker.queue.why.refused', { reason: 'timed out' }))
  })

  it('a flood is placed, not animated one by one, and never grows the picture past its window', () => {
    const { app, scene } = make()
    scene.update([{ part: 0, arrivals: 100_000, backlogs: [5, 1] }], 5000)
    expect(app.querySelectorAll('.lane')[0]!.querySelectorAll('.c').length).toBeLessThan(60)
  })

  it('a lane none of whose readers the broker counted this read draws plain blocks and no heads, in 3D and 2D', () => {
    const { app, scene } = make()
    const quiet = () => [app.querySelectorAll('.lane')[1]!, app.querySelectorAll('.ft .fl')[1]!].map((el) => el.classList.contains('quiet'))
    // Each lane's label carries the word, shown only while its partition did not answer.
    expect(texts(app, '.lane .plabel .hush')).toEqual([0, 1, 2].map(() => t('broker.queue.laneQuiet')))
    expect(texts(app, '.ft .fn .hush')).toEqual([0, 1, 2].map(() => t('broker.queue.laneQuiet')))
    // Its partition did not answer: no backlog for either head.
    scene.update([{ part: 1, arrivals: null, backlogs: [null, null], answered: false }], 0)
    expect([...app.querySelectorAll('.lane')[1]!.querySelectorAll('.cur')].map((c) => (c as HTMLElement).style.display)).toEqual(['none', 'none'])
    expect(app.querySelectorAll('.lane')[1]!.querySelectorAll('.c[data-s="1"], .c[data-s="2"]')).toHaveLength(0)
    scene.setDim('2d', true)
    expect(quiet()).toEqual([true, true])
    // One head the broker counted is something said: drawn as usual again.
    scene.update([{ part: 1, arrivals: 0, backlogs: [20, null] }], 0)
    expect(quiet()).toEqual([false, false])
    expect(app.querySelectorAll('.lane')[0]!.classList.contains('quiet')).toBe(false)
  })

  it('says a lane\'s partition did not answer only when it did not: one that answered with no drawn reader on it is only plain', () => {
    const { app, scene } = make()
    app.classList.add('bq')
    // Whether each lane's "no answer" word shows, as the stylesheet's own rule decides (2D lanes, then 3D).
    const css = readFileSync('src/workbench/broker/queue/queueScene.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const shows = /([^{}]*\.hush)\s*\{\s*display: block;\s*\}/.exec(css)![1]!.trim()
    const said = (): boolean[] => [...app.querySelectorAll('.ft .fn .hush, .lane .plabel .hush')].map((el) => el.matches(shows))
    // P1 answered, with none of the drawn subscriptions on it; P2 did not answer.
    scene.update([{ part: 1, arrivals: 0, backlogs: [null, null], answered: true }, { part: 2, arrivals: null, backlogs: [null, null], answered: false }], 0)
    scene.setDim('2d', true)
    expect(said()).toEqual([false, false, true, false, false, true])
    // Nothing is said on P1 of who read what: its blocks are plain all the same.
    expect([app.querySelectorAll('.lane')[1]!, app.querySelectorAll('.ft .fl')[1]!].map((el) => el.classList.contains('quiet'))).toEqual([true, true])
    // P2 answers again.
    scene.update([{ part: 2, arrivals: 0, backlogs: [20, 3], answered: true }], 0)
    expect(said()).toEqual([false, false, false, false, false, false])
  })

  it('pausing holds the CSS loops', () => {
    const { app, scene } = make()
    scene.setPaused(true)
    expect(app.classList.contains('paused')).toBe(true)
    scene.setPaused(false)
    expect(app.classList.contains('paused')).toBe(false)
  })
})

describe('the views not on screen', () => {
  it('stay bounded however long the topic runs', () => {
    const { app, scene } = make()
    for (let i = 0; i < 40; i++) scene.update([0, 1, 2].map((part) => ({ part, arrivals: 30, backlogs: [25, 2] })), 0)
    expect(app.querySelectorAll('.ft .fb').length).toBeLessThan(3 * 80)
    expect(app.querySelectorAll('.hall .pw:not(.clerk)').length).toBeLessThan(2 * 3 * 60)
    expect(app.querySelectorAll('.lane .c').length).toBeLessThan(3 * 60)
  })
})

// --- the review's findings, each as it would have been caught ------------------------------------------------------
const DEMO_SUBS = ['audit-sink', 'refund-worker']

function build(parts: number[], subs: string[], backlogs: Array<Array<number | null>>, view: { mode?: SceneMode; dim?: SceneDim; motion?: boolean; pinned?: boolean } = {}) {
  const app = document.createElement('div')
  const stage = document.createElement('section')
  app.append(stage)
  document.body.append(app)
  const events = { why: vi.fn(), note: vi.fn(), fellBack: vi.fn() }
  const scene = new QueueScene(app, stage, events, { reducedMotion: view.motion !== true })
  scene.setMode(view.mode ?? 'track')
  scene.setDim(view.dim ?? '3d', view.pinned ?? true)
  scene.configure(parts, subs, backlogs)
  return { app, scene, events }
}

const texts = (root: ParentNode, selector: string): string[] => [...root.querySelectorAll(selector)].map((el) => el.textContent ?? '')

// Web Animations as the scene uses them: `onfinish` runs when the animation's time is up, on the fake clock.
const NO_ANIMATE = Object.getOwnPropertyDescriptor(Element.prototype, 'animate')
function motion(): void {
  vi.useFakeTimers()
  Object.defineProperty(Element.prototype, 'animate', {
    configurable: true, writable: true,
    value(_frames: unknown, options?: number | KeyframeAnimationOptions) {
      const ms = typeof options === 'number' ? options : Number(options?.duration ?? 0) + Number(options?.delay ?? 0)
      const run = { cancel() {}, finish() {} }
      Object.defineProperty(run, 'onfinish', { set(done: (() => void) | null) { if (done) setTimeout(done, ms) }, get: () => null })
      return run
    },
  })
}
afterEach(() => {
  vi.useRealTimers()
  if (NO_ANIMATE) Object.defineProperty(Element.prototype, 'animate', NO_ANIMATE)
  else delete (Element.prototype as { animate?: unknown }).animate
  document.querySelectorAll('.bq-fly').forEach((card) => card.remove())
})

describe('your message is followed however far back it goes', () => {
  it('the 3D track keeps its flag and holds the heads once it is past the window, until a cursor proves the read', () => {
    const { app, scene } = build([0], DEMO_SUBS, [[5, 5]])
    scene.admitted('7', 0)
    const lane = scene.state.lanes[0]!
    const seq = lane.tail
    // 1 a second, both readers 5 behind and handing it out without confirming (a Shared subscription acking late).
    for (let k = 0; k < 15; k++) {
      scene.update([{ part: 0, arrivals: 3 + (k === 0 ? 1 : 0), backlogs: [5, 5] }], 0)
      scene.prove('7', ['delivered', 'delivered'], false)
    }
    expect(lane.tail - seq).toBeGreaterThan(30)
    const flagEl = app.querySelector('.lane .flag')!
    expect(flagEl.classList.contains('back')).toBe(true)
    expect(flagEl.textContent).toContain(t('broker.queue.flag.delivered', { sub: 'audit-sink' }))
    expect(lane.cur.every((c) => c < seq)).toBe(true)
    scene.prove('7', ['waiting', 'read'], false)
    expect(app.querySelector('.lane .flag')?.textContent).toContain(t('broker.queue.flag.readBy', { sub: 'refund-worker' }))
    expect(lane.cur[1]).toBeGreaterThanOrEqual(seq)
    expect(lane.cur[0]).toBeLessThan(seq)
  })

  it('the counter never says all read without every proof, however many come after it', () => {
    const { app, scene } = build([0], ['a', 'b'], [[5, 5]], { mode: 'counter' })
    scene.admitted('7', 0)
    const lane = scene.state.lanes[0]!
    const seq = lane.tail
    for (let k = 0; k < 8; k++) {
      scene.update([{ part: 0, arrivals: 10, backlogs: [5, 5] }], 0)
      scene.prove('7', k % 2 ? null : ['delivered', 'delivered'], false)
      expect(app.textContent).not.toContain(t('broker.queue.flag.allRead'))
    }
    expect(app.querySelector('.hall:not(.flat) .pw.mine')).not.toBeNull()
    scene.prove('7', ['read', 'read'], true)
    expect(scene.words(lane, seq, '7').state).toBe('done')
    expect(app.querySelector('.hall:not(.flat) .pw.mine')).toBeNull()
  })

  it('the counter lets yours go with "all read" only when every subscription read it, the ones not drawn too', () => {
    // With motion: yours walks off with its flag still up, so what the flag says can be seen.
    motion()
    const { app, scene } = build([0], ['a', 'b'], [[5, 5]], { mode: 'counter', motion: true })
    const flags = (): string => texts(app, '.hall:not(.flat) .pw .pf').join(' ')
    scene.admitted('7', 0)
    vi.advanceTimersByTime(3000)
    // Both drawn heads read it, a subscription not drawn has not: its heads pass it, it leaves without a word.
    scene.prove('7', ['read', 'read'], false)
    expect(flags()).not.toContain(t('broker.queue.flag.allRead'))
    scene.admitted('8', 0)
    vi.advanceTimersByTime(3000)
    scene.prove('8', ['read', 'read'], true)
    expect(flags()).toContain(t('broker.queue.flag.allRead'))
  })

  it('once no longer followed it is an ordinary message again: no word, no hold', () => {
    const { app, scene } = build([0], ['a', 'b'], [[5, 5]])
    scene.admitted('7', 0)
    const lane = scene.state.lanes[0]!
    const seq = lane.tail
    for (let k = 0; k < 3; k++) scene.update([{ part: 0, arrivals: 20, backlogs: [0, 0] }], 0)
    expect(lane.cur.every((c) => c === seq - 1)).toBe(true)
    scene.forget('7')
    expect(app.querySelectorAll('.lane .flag, .c.mine, .fb.mine, .ff, .pw.mine')).toHaveLength(0)
    expect(lane.cur.every((c) => c === lane.tail)).toBe(true)
    expect(app.textContent).not.toContain(t('broker.queue.flag.allRead'))
  })
})

describe('the numbers on the stage are the broker\'s', () => {
  it('each clerk\'s sign shows its backlog on that partition, never the scene\'s own positions', () => {
    const { app, scene } = build([0], DEMO_SUBS, [[2382, 47]], { mode: 'counter' })
    const signs = (): string[] => texts(app, '.hall:not(.flat) .sign .row b')
    expect(signs()).toEqual(['2,382', '47'])
    scene.update([{ part: 0, arrivals: 0, backlogs: [2382, 47] }], 0)
    expect(signs()).toEqual(['2,382', '47'])
    expect(texts(app, '.sign').join(' ')).not.toContain('#')
    expect(texts(app, '.hall:not(.flat) .more')).toEqual([t('broker.queue.more', { n: '2,342' })])
    scene.update([{ part: 0, arrivals: 0, backlogs: [null, 47] }], 0)
    expect(signs()).toEqual(['–', '47'])
  })

  it('the 2D track\'s ruler carries no made-up numbers', () => {
    const { app } = build([0], DEMO_SUBS, [[3, 1]], { dim: '2d' })
    expect(app.querySelectorAll('.ft .fb.tick').length).toBeGreaterThan(0)
    expect(app.querySelectorAll('.ft .fb[data-n]')).toHaveLength(0)
  })

  it('your person stays in sight at the end of a long line, counted once', () => {
    const { app, scene } = build([0], DEMO_SUBS, [[2382, 47]], { mode: 'counter' })
    scene.admitted('1', 0)
    for (const [dim, hall] of [['3d', '.hall:not(.flat)'], ['2d', '.hall.flat']] as const) {
      scene.setDim(dim, true)
      const mine = app.querySelector<HTMLElement>(hall + ' .pw.mine')!
      expect(mine.style.visibility).not.toBe('hidden')
      expect(mine.querySelector('.pf')?.textContent).toContain('#1')
    }
    // 2,383 behind the slowest head: 39 customers drawn, yours in the 40th place (nobody under it), 2,343 more.
    expect(texts(app, '.hall:not(.flat) .more')).toEqual([t('broker.queue.more', { n: '2,343' })])
    expect(app.querySelectorAll('.hall:not(.flat) .pw:not(.clerk)')).toHaveLength(40)
  })

  it('the hall draws each waiting customer once, and lets them all go', () => {
    const { app, scene } = build([0], ['a', 'b'], [[3, 1]], { mode: 'counter' })
    expect(app.querySelectorAll('.hall:not(.flat) .pw:not(.clerk)')).toHaveLength(3)
    expect(app.querySelectorAll('.hall.flat .pw:not(.clerk)')).toHaveLength(3)
    scene.update([{ part: 0, arrivals: 0, backlogs: [0, 0] }], 0)
    expect(app.querySelectorAll('.hall:not(.flat) .pw:not(.clerk)')).toHaveLength(0)
  })

  it('a reader behind the fog is named where the fog ends, with its backlog, in 3D and 2D', () => {
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('fv') ? 600 : 0 })
    const { app, scene } = build([0, 1, 2], DEMO_SUBS, [[2382, 47], [2741, 48], [2288, 47]])
    // Named on the first lane drawn, with that lane's own backlog, so the lane is named too.
    const behind = [t('broker.queue.behindIn', { p: 'P0', sub: 'audit-sink', n: '2,382' }), t('broker.queue.behindIn', { p: 'P0', sub: 'refund-worker', n: '47' })]
    expect(texts(app, '.lane .cur .tag')).toEqual(behind)
    const tags = [...app.querySelectorAll<HTMLElement>('.lane .cur.back .tag')]
    expect(tags).toHaveLength(2)
    expect(new Set(tags.map((tag) => tag.style.getPropertyValue('--bz'))).size).toBe(2)
    scene.setDim('2d', true)
    expect(texts(app, '.ft .fc span')).toEqual(behind)
    expect(app.querySelectorAll('.ft .fc span.back')).toHaveLength(2)
  })
})

describe('a new picture keeps your message', () => {
  it('a subscription appearing keeps the flag on its partition, and the proofs follow the names', () => {
    const { app, scene } = build([0, 1, 2], DEMO_SUBS, [[50, 5], [50, 5], [50, 5]])
    scene.admitted('1', 2)
    scene.prove('1', ['waiting', 'delivered'], false)
    scene.configure([0, 1, 2], ['audit-sink', 'penguin-live-0f3c', 'refund-worker'], [[50, 0, 5], [50, 0, 5], [50, 0, 5]])
    const lane = scene.state.lanes.find((one) => one.part === 2)!
    const [seq] = [...lane.mine.keys()]
    expect(app.querySelectorAll('.lane .flag')).toHaveLength(1)
    expect(app.querySelector('.lane .flag')?.textContent).toContain(t('broker.queue.flag.delivered', { sub: 'refund-worker' }))
    // Nothing proves the new reader has it: its head waits behind yours although its backlog is 0.
    expect(lane.cur[1]).toBe(seq! - 1)
  })

  it('a new picture says no read again, and does not bring back one every subscription read', () => {
    const { app, scene } = build([0, 1], DEMO_SUBS, [[50, 5], [50, 5]])
    scene.admitted('1', 0)
    scene.admitted('2', 1)
    scene.prove('1', ['waiting', 'read'], false)
    scene.prove('2', ['read', 'read'], true)
    scene.configure([0, 1], [...DEMO_SUBS, 'penguin-live-0f3c'], [[50, 5, 0], [50, 5, 0]])
    expect(app.querySelectorAll('.lane .flag, .ft .ff')).toHaveLength(0)
    expect(scene.state.lanes.map((one) => one.mine.size)).toEqual([1, 0])
    // Still held for the readers that have not read it, the new one too.
    const lane = scene.state.lanes[0]!
    const [seq] = [...lane.mine.keys()]
    expect(lane.cur[0]).toBeLessThan(seq!)
    expect(lane.cur[2]).toBe(seq! - 1)
  })

  it('a partition no longer drawn is said, and its message is placed again once it is drawn', () => {
    const six = [0, 1, 2, 3, 4, 5]
    const { app, scene } = build(six, ['a'], six.map(() => [10]))
    scene.admitted('1', 5)
    scene.configure([0, 1, 2, 3], ['a'], [[10], [10], [10], [10]])
    expect(app.querySelectorAll('.c.mine')).toHaveLength(0)
    expect(texts(app, '.bq-away div')).toEqual([t('broker.queue.away', { id: '1', p: 5 })])
    scene.configure([0, 1, 2, 5], ['a'], [[10], [10], [10], [10]])
    expect(scene.state.lanes.find((one) => one.part === 5)!.mine.size).toBe(1)
    expect(texts(app, '.bq-away div')).toEqual([])
  })

  it('a send accepted into a partition that is not drawn says where it went', () => {
    const { app, scene } = build([0, 1, 2, 3], ['a'], [[2], [2], [2], [2]], { mode: 'counter' })
    scene.admitted('9', 7)
    expect(texts(app, '.bq-away div')).toEqual([t('broker.queue.away', { id: '9', p: 7 })])
    expect(app.querySelectorAll('.pw.mine, .c.mine')).toHaveLength(0)
    scene.forget('9')
    expect(texts(app, '.bq-away div')).toEqual([])
  })
})

describe('where your message stands is never guessed', () => {
  it('a lane dropped and drawn again puts yours back where it was: a read proof pulls no head to the tail', () => {
    const six = [0, 1, 2, 3, 4, 5]
    const back = six.map(() => [2382, 47])
    const { app, scene } = build(six, DEMO_SUBS, back)
    scene.admitted('1', 5)
    for (let k = 0; k < 3; k++) scene.update(six.map((part) => ({ part, arrivals: 20, backlogs: [2382, 47] })), 0)
    scene.prove('1', ['waiting', 'read'], false)
    let lane = scene.state.lanes.find((one) => one.part === 5)!
    const before = lane.tail - [...lane.mine.keys()][0]!
    expect(app.querySelectorAll('.lane .flag.done')).toHaveLength(1)
    // 柜台 draws four lanes, not P5; then 轨道 again, before the next read.
    scene.configure([0, 1, 2, 3], DEMO_SUBS, [[2382, 47], [2382, 47], [2382, 47], [2382, 47]])
    scene.configure(six, DEMO_SUBS, back)
    lane = scene.state.lanes.find((one) => one.part === 5)!
    expect(lane.tail - [...lane.mine.keys()][0]!).toBe(before)
    expect(lane.tail - lane.cur[1]!).toBe(47)
    // Its read was shown: a new picture does not show it again.
    expect(app.querySelectorAll('.lane .flag')).toHaveLength(0)
  })

  it('a send that went into a partition not drawn is placed where the broker says, once a picture draws it', () => {
    const { app, scene } = build([0, 1, 2, 3], DEMO_SUBS, [[2382, 47], [2741, 48], [2288, 47], [2300, 47]], { mode: 'counter' })
    scene.admitted('9', 7)
    scene.prove('9', ['waiting', 'read'], false, 59)
    scene.setMode('track')
    scene.setDim('2d', true)
    const eight = [0, 1, 2, 3, 4, 5, 6, 7]
    scene.configure(eight, DEMO_SUBS, eight.map(() => [2300, 47]))
    const lane = scene.state.lanes.find((one) => one.part === 7)!
    expect(lane.tail - [...lane.mine.keys()][0]!).toBe(59)
    expect(lane.tail - lane.cur[1]!).toBe(47)
    expect(lane.tail - lane.cur[0]!).toBe(2300)
    expect(texts(app, '.bq-away div')).toEqual([])
  })

  it('unknown, it waits off the lane, said, until the broker places it, taking the plain block\'s place', () => {
    const { app, scene } = build([0, 1, 2, 3], DEMO_SUBS, [[50, 5], [50, 5], [50, 5], [50, 5]], { mode: 'counter' })
    scene.admitted('9', 7)
    scene.prove('9', ['waiting', 'read'], false)
    const eight = [0, 1, 2, 3, 4, 5, 6, 7]
    scene.configure(eight, DEMO_SUBS, eight.map(() => [50, 5]))
    const lane = scene.state.lanes.find((one) => one.part === 7)!
    expect(lane.mine.size).toBe(0)
    expect(lane.tail - lane.cur[1]!).toBe(5)
    expect(texts(app, '.bq-away div')).toEqual([t('broker.queue.away', { id: '9', p: 7 })])
    // The next read says where: 12 behind its partition's last entry.
    scene.update(eight.map((part) => ({ part, arrivals: 3, backlogs: [50, 5] })), 3000)
    scene.prove('9', ['waiting', 'read'], false, 12)
    const [seq] = [...lane.mine.keys()]
    expect(lane.tail - seq!).toBe(12)
    expect(lane.tail - lane.cur[1]!).toBe(5)
    expect(lane.cur[0]).toBeLessThan(seq!)
    expect(texts(app, '.bq-away div')).toEqual([])
    expect(app.querySelectorAll('.lane')[7]!.querySelectorAll('.c').length).toBe(lane.cells.size)
  })

  it('a read since its partition was last drawn makes the distance it had stale: not placed by it', () => {
    const six = [0, 1, 2, 3, 4, 5]
    const { scene } = build(six, ['a'], six.map(() => [40]))
    scene.admitted('1', 5)
    scene.update(six.map((part) => ({ part, arrivals: 10, backlogs: [40] })), 0)
    scene.configure([0, 1, 2, 3], ['a'], [[40], [40], [40], [40]])
    // A read comes and the cursors could not be read: nothing says where #1 stands now.
    scene.update([0, 1, 2, 3].map((part) => ({ part, arrivals: 10, backlogs: [40] })), 3000)
    scene.configure(six, ['a'], six.map(() => [40]))
    expect(scene.state.lanes.find((one) => one.part === 5)!.mine.size).toBe(0)
  })

  it('one not drawn that every subscription read is let go, its note with it', () => {
    const { app, scene } = build([0, 1, 2, 3], ['a'], [[2], [2], [2], [2]], { mode: 'counter' })
    scene.admitted('9', 7)
    expect(texts(app, '.bq-away div')).toHaveLength(1)
    scene.prove('9', ['read'], true, 3)
    expect(texts(app, '.bq-away div')).toEqual([])
    scene.configure([0, 1, 2, 3, 4, 5, 6, 7], ['a'], [0, 1, 2, 3, 4, 5, 6, 7].map(() => [2]))
    expect(app.querySelectorAll('.c.mine, .fb.mine, .pw.mine')).toHaveLength(0)
  })
})

describe('several of yours in one line or lane', () => {
  it('the hall gives each its own place at the end of the line, none on a customer, its flag clear of the one behind', () => {
    // A flag 30 px tall; in 3D a step along the tilted floor shows about half as tall.
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('pf') ? 30 : 0 })
    const { app, scene } = build([0], DEMO_SUBS, [[2382, 47]], { mode: 'counter' })
    for (const id of ['1', '2', '3', '4']) {
      scene.admitted(id, 0)
      for (let k = 0; k < 6; k++) scene.update([{ part: 0, arrivals: 10, backlogs: [2382 + 10 * k, 47] }], 0)
      scene.prove(id, ['waiting', 'read'], false)
    }
    for (const [dim, hall, squash] of [['3d', '.hall:not(.flat)', 0.47], ['2d', '.hall.flat', 1]] as const) {
      scene.setDim(dim, true)
      const people = [...app.querySelectorAll<HTMLElement>(hall + ' .pw:not(.clerk)')]
      const mine = people.filter((one) => one.classList.contains('mine'))
      expect(mine).toHaveLength(4)
      const spots = people.map((one) => one.style.transform)
      for (const one of mine) expect(spots.filter((spot) => spot === one.style.transform)).toHaveLength(1)
      expect(people).toHaveLength(40)
      // The one nearest the counter says how it stands; the others their number.
      const flags = mine.map((one) => one.querySelector<HTMLElement>('.pf')!)
      expect(flags.map((one) => one.querySelector('b')!.textContent)).toEqual(['1', '2', '3', '4'].map((id, k) => (k === 0 ? t('broker.queue.flag.yours', { id }) : '#' + id)))
      expect(flags[0]!.querySelector('span')?.textContent).toBe(t('broker.queue.flag.readBy', { sub: 'refund-worker' }))
      expect(flags.slice(1).map((one) => one.querySelector('span'))).toEqual([null, null, null])
      const y = (k: number): number => Number(/,([\d.]+)px/.exec(mine[k]!.style.transform)![1]) + parseFloat(flags[k]!.style.getPropertyValue('--up'))
      for (let k = 0; k < 3; k++) expect((y(k + 1) - y(k)) * squash).toBeGreaterThanOrEqual(30)
    }
    expect(texts(app, '.hall:not(.flat) .more')).toEqual([t('broker.queue.more', { n: '2,392' })])
  })

  it('3D: a head just in front of the fog and one behind it are named at different heights', () => {
    const { app } = build([0], DEMO_SUBS, [[9, 6]])
    const tags = [...app.querySelectorAll<HTMLElement>('.lane .cur .tag')]
    expect(new Set(tags.map((tag) => tag.style.getPropertyValue('--bz'))).size).toBe(2)
  })

  it('3D: a head held right behind your flag is named above it, and two flags side by side never share a height', () => {
    const { app, scene } = build([0], ['a'], [[0]])
    scene.admitted('1', 0)
    scene.admitted('2', 0)
    scene.update([{ part: 0, arrivals: 0, backlogs: [0] }], 0)
    const flags = [...app.querySelectorAll<HTMLElement>('.lane .flag')]
    expect(flags).toHaveLength(2)
    const heights = flags.map((one) => one.style.getPropertyValue('--bz'))
    expect(new Set(heights).size).toBe(2)
    expect(heights).not.toContain(app.querySelector<HTMLElement>('.lane .cur .tag')!.style.getPropertyValue('--bz'))
    // A raised flag's pole still reaches its block.
    expect(flags.map((one) => one.style.getPropertyValue('--pole'))).toEqual(['26px', '56px'])
  })
})

describe('with motion', () => {
  it('arrivals during your send\'s ramp are all drawn, and the heads match the broker once it lands', () => {
    motion()
    const { scene } = build([0], ['a', 'b'], [[10, 2]], { motion: true })
    const lane = scene.state.lanes[0]!
    const tail0 = lane.tail
    scene.sending('1', null, '#1')
    vi.advanceTimersByTime(600)
    scene.admitted('1', 0)
    // The read right after the answer: 3 others and yours, spread over a second while yours is on the ramp.
    scene.update([{ part: 0, arrivals: 4, backlogs: [14, 6] }], 1000)
    vi.advanceTimersByTime(3000)
    expect(lane.tail - tail0).toBe(4)
    expect(lane.mine.size).toBe(1)
    expect(lane.cur.map((c) => lane.tail - c)).toEqual([14, 6])
  })

  it('a refusal that names no partition shuts every way in at once, or the hall\'s one way in', () => {
    motion()
    const track = build([0, 1, 2], ['a'], [[1], [1], [1]], { motion: true })
    track.scene.sending('2', null, '#2')
    vi.advanceTimersByTime(600)
    track.scene.refused('2', null, 'nope', false)
    expect(track.app.querySelectorAll('.lane .gate.shut')).toHaveLength(3)
    expect(track.app.querySelectorAll('.ft .fg.shut')).toHaveLength(3)
    expect(track.events.why).toHaveBeenCalledWith(t('broker.queue.why.refused', { reason: 'nope' }))
    vi.advanceTimersByTime(2000)
    expect(track.app.querySelectorAll('.gate.shut, .fg.shut')).toHaveLength(0)
    expect(document.querySelectorAll('.bq-fly')).toHaveLength(0)
    const hall = build([0, 1, 2], ['a'], [[1], [1], [1]], { mode: 'counter', motion: true })
    hall.scene.refused('3', null, 'nope', false)
    vi.advanceTimersByTime(1000)
    expect(hall.events.why).toHaveBeenCalledWith(t('broker.queue.why.refused', { reason: 'nope' }))
  })

  it('a pause places the rest of the poll at once, lets the served and the done flags go, and takes the waiting card', () => {
    motion()
    const { app, scene } = build([0], ['a', 'b'], [[3, 1]], { mode: 'counter', motion: true })
    const lane = scene.state.lanes[0]!
    const tail0 = lane.tail
    scene.update([{ part: 0, arrivals: 4, backlogs: [3, 1] }], 1000)
    vi.advanceTimersByTime(300)
    scene.sending('5', null, '#5')
    const card = document.body.lastElementChild!
    scene.setPaused(true)
    expect(lane.tail - tail0).toBe(4)
    expect(app.querySelectorAll('.hall:not(.flat) .pw:not(.clerk)')).toHaveLength(lane.tail - Math.min(...lane.cur))
    expect(card.isConnected).toBe(false)
    scene.setPaused(false)
    scene.setMode('track')
    scene.admitted('6', 0)
    vi.advanceTimersByTime(3000)
    scene.prove('6', ['read', 'read'], true)
    expect(app.querySelectorAll('.lane .flag.done')).toHaveLength(1)
    scene.setPaused(true)
    expect(app.querySelectorAll('.lane .flag.done')).toHaveLength(0)
  })
})

describe('the 3D guard', () => {
  function frames(stepMs: number, forMs: number, scene: () => void): void {
    let now = 0
    let next = 1
    const queue = new Map<number, FrameRequestCallback>()
    vi.spyOn(performance, 'now').mockImplementation(() => now)
    vi.stubGlobal('requestAnimationFrame', (run: FrameRequestCallback) => { queue.set(next, run); return next++ })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { queue.delete(id) })
    scene()
    while (now < forMs) {
      now += stepMs
      const due = [...queue.values()]
      queue.clear()
      due.forEach((run) => run(now))
    }
    vi.unstubAllGlobals()
  }

  it('a steady 30 frames a second (Low Power Mode, a 30 Hz screen) stays in 3D; stutter falls back once', () => {
    Object.defineProperty(Element.prototype, 'animate', { configurable: true, writable: true, value: () => ({ cancel() {} }) })
    let steady!: ReturnType<typeof build>
    frames(1000 / 30, 8000, () => { steady = build([0], ['a'], [[1]], { motion: true, pinned: false }) })
    expect(steady.events.fellBack).not.toHaveBeenCalled()
    expect(steady.scene.state.dim).toBe('3d')
    let slow!: ReturnType<typeof build>
    frames(1000 / 15, 8000, () => { slow = build([0], ['a'], [[1]], { motion: true, pinned: false }) })
    expect(slow.events.fellBack).toHaveBeenCalledTimes(1)
    expect(slow.scene.state.dim).toBe('2d')
  })
})

describe('the stylesheet', () => {
  const css = readFileSync('src/workbench/broker/queue/queueScene.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, '')
  const selectors = [...css.matchAll(/([^{}]+)\{[^{}]*\}/g)].flatMap((match) => match[1]!.split(',').map((one) => one.trim()))

  it('stays under the queue view: nothing reaches the rest of the app', () => {
    expect(selectors.length).toBeGreaterThan(100)
    expect(selectors.filter((one) => !/^(\[data-theme="\w+"\] )?\.bq\b/.test(one))).toEqual([])
  })

  it('in Penguin\'s orange theme, the second reader and the half-read blocks leave the orange of your message', () => {
    const penguin = css.match(/\[data-theme="penguin"\] \.bq \{([^}]*)\}/)?.[1] ?? ''
    expect(penguin).toMatch(/--amber:/)
    expect(penguin).toMatch(/--h-t:/)
    // Names are written in each reader's readable text colour, in 3D and 2D.
    expect(css).toMatch(/\.bq \.tag \{[^}]*color: var\(--kt\)/)
    expect(css).toMatch(/\.bq \.fc span \{[^}]*color: var\(--kt\)/)
  })
})

describe('what the broker did not say is not drawn', () => {
  it('a head with no backlog is not drawn, never makes a block read by all, and gives your message no made-up distance', () => {
    // worker has read everything on P0, as the broker says; audit's backlog there the broker did not give.
    const { app, scene } = build([0], ['audit', 'worker'], [[null, 0]])
    const heads = [...app.querySelectorAll<HTMLElement>('.lane .cur')]
    expect(heads.map((one) => one.style.display)).toEqual(['none', ''])
    expect([...app.querySelectorAll<HTMLElement>('.lane .c')].filter((one) => one.dataset.s === '2')).toHaveLength(0)
    scene.setDim('2d', true)
    expect([...app.querySelectorAll<HTMLElement>('.ft .fc')].map((one) => one.style.display)).toEqual(['none', ''])
    expect([...app.querySelectorAll<HTMLElement>('.ft .fb')].filter((one) => one.dataset.s === '2')).toHaveLength(0)
    // Known again: drawn where its backlog puts it.
    scene.update([{ part: 0, arrivals: 0, backlogs: [4, 0] }], 0)
    expect([...app.querySelectorAll<HTMLElement>('.ft .fc')].map((one) => one.style.display)).toEqual(['', ''])
    // With no head known on the lane, your message is in the queue, at no distance anyone said.
    const none = build([0], ['audit'], [[null]])
    none.scene.admitted('1', 0)
    const lane = none.scene.state.lanes[0]!
    expect(none.scene.words(lane, lane.tail, '1')).toMatchObject({ kind: 'queued', text: t('broker.queue.tk.queued'), n: null })
    expect(none.app.querySelector('.lane .flag')?.textContent).toContain(t('broker.queue.tk.queued'))
  })

  it('the counters hold a line whose clerk the broker said nothing of: nobody is served by it, nobody counted behind', () => {
    const { app, scene } = build([0], ['a', 'b'], [[3, 1]], { mode: 'counter' })
    const people = (): number => app.querySelectorAll('.hall:not(.flat) .pw:not(.clerk)').length
    expect(people()).toBe(3)
    // b's backlog unknown, a done: the line stays as it was, the sign says '–', and no "more waiting" is made up.
    scene.update([{ part: 0, arrivals: 5, backlogs: [0, null] }], 0)
    expect(people()).toBe(3)
    expect(texts(app, '.hall:not(.flat) .sign .row b')).toEqual(['0', '–'])
    expect(texts(app, '.hall:not(.flat) .more')).toEqual([''])
    scene.update([{ part: 0, arrivals: 0, backlogs: [0, 0] }], 0)
    expect(people()).toBe(0)
  })

  it('a counter whose clerk the broker said nothing of says at the counter why yours stands nowhere in its line', () => {
    const { app, scene } = build([0], ['a', 'b'], [[3, null]], { mode: 'counter' })
    const more = (): string[] => texts(app, '.hall:not(.flat) .more')
    scene.admitted('1', 0)
    // The track draws it (its block is the broker's); the hall has no place in the line anyone said.
    expect(app.querySelectorAll('.lane .c.mine')).toHaveLength(1)
    expect(app.querySelectorAll('.hall:not(.flat) .pw.mine')).toHaveLength(0)
    expect(more()).toEqual([t('broker.queue.unplaced', { ids: '#1', subs: 'b' })])
    expect(app.querySelector('.hall:not(.flat) .more')!.classList.contains('why')).toBe(true)
    // b's backlog known again: yours stands in the line, and the sentence goes.
    scene.update([{ part: 0, arrivals: 0, backlogs: [3, 1] }], 0)
    expect(app.querySelectorAll('.hall:not(.flat) .pw.mine')).toHaveLength(1)
    expect(more()).toEqual([''])
    expect(app.querySelector('.hall:not(.flat) .more')!.classList.contains('why')).toBe(false)
  })
})

describe('前面约 N 条 is one number', () => {
  it('the picture says the cursors\' number, the ticket\'s, and never one of its own, on the track and at the counter', () => {
    const { app, scene } = build([0], ['audit', 'worker'], [[20, 3]])
    scene.admitted('1', 0)
    const lane = scene.state.lanes[0]!
    const seq = lane.tail
    const lead = (): string => app.querySelector<HTMLElement>('.lane .lead')!.style.width
    // Before the cursors gave a number: in the queue, as its ticket says; the worker's head 3 back is never said.
    expect(scene.words(lane, seq, '1')).toMatchObject({ kind: 'queued', text: t('broker.queue.tk.queued'), n: null })
    expect(lead()).toBe('0px')
    scene.prove('1', ['waiting', 'waiting'], false, null, 1234)
    const said = t('broker.queue.flag.ahead', { n: formatNumber(1234) })
    expect(scene.words(lane, seq, '1')).toMatchObject({ kind: 'ahead', text: said, n: 1234 })
    expect(app.querySelector('.lane .flag')?.textContent).toContain(said)
    // The dashed line runs back over as many slots as it says.
    scene.prove('1', ['waiting', 'waiting'], false, null, 2)
    expect(lead()).toBe(`${2 * 26 + 2}px`)
    // A read whose cursors failed takes back no proof, and the number with the ticket's.
    scene.prove('1', null, false)
    expect(scene.words(lane, seq, '1')).toMatchObject({ kind: 'queued', n: null })
    expect(lead()).toBe('0px')
    scene.prove('1', ['waiting', 'waiting'], false, null, 1234)
    scene.setMode('counter')
    expect(app.querySelector('.hall:not(.flat) .pw.mine .pf')?.textContent).toContain(t('broker.queue.flag.aheadShort', { n: '999+' }))
    scene.prove('1', ['waiting', 'waiting'], false, null, 7)
    expect(app.querySelector('.hall:not(.flat) .pw.mine .pf')?.textContent).toContain(t('broker.queue.flag.aheadShort', { n: 7 }))
  })

  it('with no head on its lane known, the ticket\'s estimate is still said, and no distance is drawn', () => {
    const { scene } = build([0], ['audit'], [[null]])
    scene.admitted('1', 0)
    const lane = scene.state.lanes[0]!
    scene.prove('1', ['waiting'], false, null, 5)
    expect(scene.words(lane, lane.tail, '1')).toMatchObject({ kind: 'ahead', text: t('broker.queue.flag.ahead', { n: '5' }), n: 5 })
  })
})

describe('a cursor past your message with no acknowledgement seen', () => {
  it('is said as it is, never as a read; its head stands where the broker says, and only yours stays unread by it', () => {
    const { app, scene } = build([0], ['audit', 'worker'], [[5, 5]])
    scene.admitted('1', 0)
    const lane = scene.state.lanes[0]!
    const seq = lane.tail
    scene.update([{ part: 0, arrivals: 0, backlogs: [0, 5] }], 0)
    // Nothing yet says where audit's cursor is against yours: held before it.
    expect(lane.cur[0]).toBe(seq - 1)
    scene.prove('1', ['passed', 'waiting'], false)
    expect(scene.words(lane, seq, '1')).toMatchObject({ kind: 'passed', text: t('broker.queue.flag.passed', { sub: 'audit' }) })
    expect(app.querySelector('.lane .flag')?.textContent).toContain(t('broker.queue.flag.passed', { sub: 'audit' }))
    expect(app.textContent).not.toContain(t('broker.queue.flag.readBy', { sub: 'audit' }))
    // Its cursor is past it: the head goes there, and with 20 more it stays where its backlog of 0 puts it.
    expect(lane.cur[0]).toBe(seq)
    scene.update([{ part: 0, arrivals: 20, backlogs: [0, 25] }], 0)
    expect(lane.cur.map((c) => lane.tail - c)).toEqual([0, 25])
    // What came after is read by audit, not by worker; yours is read by nobody the cursors proved.
    expect(lane.cells.get(seq + 1)!.el.dataset.s).toBe('1')
    expect(lane.cells.get(seq)!.el.dataset.s).toBe('0')
  })
})

describe('at the counter, a clerk past yours', () => {
  it('is drawn serving it only when its cursor proved the read', () => {
    const served = (state: 'read' | 'passed'): boolean => {
      const { app, scene } = build([0], ['audit', 'worker'], [[5, 5]], { mode: 'counter' })
      scene.admitted('1', 0)
      scene.update([{ part: 0, arrivals: 0, backlogs: [0, 5] }], 0)
      scene.prove('1', [state, 'waiting'], false)
      return app.querySelector('.hall:not(.flat) .sign .row.s0.me') !== null
    }
    expect(served('read')).toBe(true)
    expect(served('passed')).toBe(false)
  })
})

describe('reads that come close together', () => {
  it('a read landing while the last one\'s arrivals still come in counts from where they end', () => {
    motion()
    const { scene } = build([0], ['a', 'b'], [[10, 2]], { motion: true })
    const lane = scene.state.lanes[0]!
    scene.update([{ part: 0, arrivals: 4, backlogs: [10, 2] }], 5000)
    // A send's follow read lands a second later: one of the four is in.
    vi.advanceTimersByTime(1000)
    scene.update([{ part: 0, arrivals: 3, backlogs: [12, 4] }], 3000)
    vi.advanceTimersByTime(6000)
    expect(lane.cur.map((c) => lane.tail - c)).toEqual([12, 4])
  })
})

describe('2D: several of yours on one lane', () => {
  it('flags never cover each other: laid out from the newest back, an older one with no room says its number', () => {
    // Laid out as WebKit would: a flag 7 px a character wide, the lane 600 px.
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) { return this.classList.contains('ff') ? 18 + 7 * (this.textContent ?? '').length : 0 })
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('fv') ? 600 : 0 })
    const { app, scene } = build([0], ['a'], [[0]], { dim: '2d' })
    for (const id of ['1', '2', '3', '4', '5', '6']) scene.admitted(id, 0)
    scene.update([{ part: 0, arrivals: 0, backlogs: [0] }], 0)
    const flags = [...app.querySelectorAll<HTMLElement>('.ft .ff')].filter((one) => one.style.visibility !== 'hidden')
      .map((one) => ({ left: parseFloat(one.style.left), width: one.offsetWidth, text: one.textContent ?? '' })).sort((a, b) => a.left - b.left)
    expect(flags.length).toBeGreaterThan(2)
    for (let k = 1; k < flags.length; k++) expect(flags[k - 1]!.left + flags[k - 1]!.width + 6).toBeLessThanOrEqual(flags[k]!.left)
    // The newest says how it stands; some older ones only their number.
    expect(flags.at(-1)!.text).toContain(t('broker.queue.tk.queued'))
    expect(flags.some((one) => /^#\d$/.test(one.text))).toBe(true)
  })
})

describe('2D: the readers\' names', () => {
  // Laid out as WebKit would: a name 7 px a character wide plus its padding (nothing while its head is not drawn), the
  // lane 420 px (a 728 px window).
  const lay = (): void => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
      const head = this.parentElement
      return head?.classList.contains('fc') && head.style.display !== 'none' ? 14 + 7 * (this.textContent ?? '').length : 0
    })
    vi.spyOn(Element.prototype, 'clientWidth', 'get').mockImplementation(function (this: Element) { return this.classList.contains('fv') ? 420 : 0 })
  }
  // Both names on screen, from the track's left edge (the strip's shift, its head's whose margin is -1 px, its own):
  // inside the 420 px track and apart.
  const inside = (app: HTMLElement): void => {
    const x = (el: HTMLElement): number => Number(/translateX\((-?[\d.]+)px\)/.exec(el.style.transform)![1])
    const strip = app.querySelector<HTMLElement>('.ft .fs')!
    const names = [...strip.querySelectorAll<HTMLElement>('.fc span')].map((name) => {
      const left = x(strip) + x(name.parentElement!) - 1 + parseFloat(name.style.getPropertyValue('--lx'))
      return { left, right: left + name.offsetWidth }
    }).sort((a, b) => a.left - b.left)
    expect(names).toHaveLength(2)
    expect(names[0]!.left).toBeGreaterThanOrEqual(0)
    expect(names[1]!.right).toBeLessThanOrEqual(420)
    expect(names[0]!.right).toBeLessThan(names[1]!.left)
  }

  it('stay inside the track: the one in front runs left of its head where it would run past the edge', () => {
    lay()
    // refund-worker has read everything: its head stands at the track's right edge.
    const { app } = build([0], DEMO_SUBS, [[3, 0]], { dim: '2d' })
    inside(app)
  })

  it('stay inside the track once a head not drawn is drawn again: its name is measured then', () => {
    lay()
    // The first read gave no backlog for refund-worker; the next says it has read everything.
    const { app, scene } = build([0], DEMO_SUBS, [[3, null]], { dim: '2d' })
    scene.update([{ part: 0, arrivals: 0, backlogs: [3, 0] }], 0)
    inside(app)
  })

  it('stay inside the track and apart when the partition answers again after a resize it did not answer', () => {
    lay()
    const { app, scene } = build([0], DEMO_SUBS, [[3, 0]], { dim: '2d' })
    scene.update([{ part: 0, arrivals: null, backlogs: [null, null], answered: false }], 0)
    scene.measure()
    scene.update([{ part: 0, arrivals: 0, backlogs: [3, 0] }], 0)
    inside(app)
  })

  it('take no room for a head not drawn: the drawn one\'s name sits where it would alone', () => {
    lay()
    const lx = (app: HTMLElement): string => [...app.querySelectorAll<HTMLElement>('.ft .fc span')].find((one) => one.textContent === 'refund-worker')!.style.getPropertyValue('--lx')
    const alone = build([0], ['refund-worker'], [[0]], { dim: '2d' }).app
    // audit-sink's backlog was not given: its head is not drawn, at the edge with refund-worker's.
    expect(lx(build([0], DEMO_SUBS, [[null, 0]], { dim: '2d' }).app)).toBe(lx(alone))
  })

  it('the rule: the one in front runs right while it has room; each stays clear of the next, out of the fog while it can, inside the track', () => {
    // The track runs 0–600, its fog to 150. Room for both: the front one runs right of its head, the other left of its own.
    expect(nameLefts([300, 400], [80, 90], 0, 150, 600)).toEqual([220, 400])
    // The front one at the edge runs left of its head.
    expect(nameLefts([300, 597], [80, 90], 0, 150, 600)).toEqual([220, 507])
    // Three at the edge: side by side back from it, 6 px apart.
    expect(nameLefts([590, 597, 597], [80, 90, 100], 0, 150, 600)).toEqual([318, 404, 500])
    // Behind the fog: where it ends.
    expect(nameLefts([10, 20], [80, 90], 0, 150, 600)).toEqual([150, 236])
    // Wider together than the track: they overlap alike, inside it.
    expect(nameLefts([597, 597, 597], [250, 250, 250], 0, 150, 600)).toEqual([0, 175, 350])
  })
})

describe('a topic as it is', () => {
  it('a plain topic\'s one lane is no partition: named only when it is one, opened by itself', () => {
    const app = document.createElement('div')
    const stage = document.createElement('section')
    app.append(stage)
    document.body.append(app)
    const scene = new QueueScene(app, stage, { why: vi.fn(), note: vi.fn(), fellBack: vi.fn() }, { reducedMotion: true })
    scene.plainLane(null)
    scene.configure([0], ['a'], [[3]])
    expect(app.querySelectorAll('.lane .plabel, .hall .sign code')).toHaveLength(0)
    expect(texts(app, '.ft .fn')).toEqual([''])
    scene.plainLane('P2')
    scene.configure([0], ['a', 'b'], [[3, 1]])
    // Its words as shown: the one for a lane whose partition did not answer is hidden until then.
    const shown = (el: Element): string => [...el.childNodes].filter((n) => !(n instanceof Element && n.classList.contains('hush'))).map((n) => n.textContent).join('')
    expect([...app.querySelectorAll('.lane .plabel')].map(shown)).toEqual([t('broker.queue.partition') + 'P2'])
    expect(texts(app, '.hall:not(.flat) .sign code')).toEqual(['P2'])
  })

  it('with no subscription the blocks are plain: nothing is read or not read', () => {
    const { app, scene } = build([0], [], [[]])
    expect(app.classList.contains('nosubs')).toBe(true)
    scene.configure([0], ['a'], [[1]])
    expect(app.classList.contains('nosubs')).toBe(false)
  })
})

describe('the queue page left', () => {
  it('a resize still waiting measures nothing once the picture is destroyed, and a destroyed one never measures', () => {
    vi.useFakeTimers()
    let resized: (() => void) | undefined
    vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { resized = run } observe() {} unobserve() {} disconnect() {} })
    try {
      const { scene } = build([0, 1], ['a'], [[1], [2]], { dim: '2d' })
      const measure = vi.spyOn(scene, 'measure')
      // The stage changed size (the page going away does that): its measure is due 120 ms later.
      resized!()
      scene.destroy()
      expect(() => vi.advanceTimersByTime(500)).not.toThrow()
      expect(measure).not.toHaveBeenCalled()
      // Called anyway (a setDim after the page went): nothing is laid out, nothing throws.
      expect(() => scene.measure()).not.toThrow()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
