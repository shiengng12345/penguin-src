// The queue view's picture (the owner-approved mock, docs: scratchpad broker-v7): four renderers over one lane state —
// 轨道 3D, 柜台 3D, 轨道 2D, 柜台 2D. It is plain DOM moved by transforms, never React per frame. It draws only what it
// is told: arrivals counted by the broker (spread over the poll), each subscription's distance from the tail (its
// backlog), and your sends as their answers come. A subscription's head never passes your message unless its cursor is
// known to be past it (`prove`: read, or past it unproven); only a proven read is said, and drawn, as one. The numbers
// written on the stage are the broker's; "约 N" is the ticket's estimate, never the picture's own distance.
import { formatNumber, t } from '../../lib/i18n'
import { listOf } from './queueModel'
import type { ProgressState } from './queueTypes'

export type SceneMode = 'track' | 'counter'
export type SceneDim = '3d' | '2d'

/** The most drawn: more partitions than this show the busiest, more subscriptions the slowest. */
export const MAX_LANES: Readonly<Record<SceneMode, Readonly<Record<SceneDim, number>>>> = { track: { '3d': 6, '2d': 8 }, counter: { '3d': 4, '2d': 4 } }
export const MAX_SUBS = 4

const STEP = 26, PITCH = 58, RAMP_X = 86, GATE_X = 26, FS = 22
const HALL_CAP = 40, LANE_W = 150
/** A head's name chip at its widest (.tag: max-width 180 px plus 16 px of padding); a longer name ends in "…". */
const TAG_MAX_W = 196
/** The first lane's 「Way in」 caption: this far past the tail, its foot this high (.entry's --bx and --bz). */
const ENTRY_X = 92, ENTRY_Z = 50, ENTRY_H = 17
/** At most this many arrivals per lane are animated in one poll; the rest are placed at once. */
const ANIMATED_PER_POLL = 8

interface Cell { el: HTMLElement; st: number }
interface Mine { id: string; flag: HTMLElement; lead: HTMLElement; done?: boolean }
interface Lane {
  p: number
  part: number
  el: HTMLElement
  strip: HTMLElement
  gate: HTMLElement
  land: HTMLElement
  ring: HTMLElement
  base: number
  tail: number
  cur: number[]
  /** Each drawn subscription's backlog on this partition as the broker last said it (null: it did not say). */
  owe: Array<number | null>
  /** Its partition answered the last read (Pulsar leaves out each one it could not read). */
  answered: boolean
  curEl: HTMLElement[]
  cells: Map<number, Cell>
  mine: Map<number, Mine>
  lock: boolean
  /** Your sends the broker's next count will include: taken off its arrivals. */
  absorb: number
  /** Your sends the broker took that are not drawn yet (still on their way in): the heads are measured past them. */
  owed: number
}
/** What the cursors prove about one of your messages, by subscription name. `seq` is null while it is not drawn (its
 *  partition is not, or where it stands is not known); `back` then says how far behind its partition's tail it is, in
 *  entries, as last known (null: not known; never guessed). `all`: every subscription read it, the ones not drawn too.
 *  `shown`: its first read was shown (a new picture does not show it again). `ahead`: the cursors' estimate of how many
 *  its nearest reader still has before it, the number its ticket says (null: they gave none). */
interface Followed { id: string; part: number; seq: number | null; back: number | null; proofs: Map<string, ProgressState> | null; all?: boolean; shown?: boolean; ahead?: number | null }
/** `n`: how many the cursors put before it, for the nearest drawn head (kind `ahead`); null (kind `queued`) while they
 *  gave no number: the picture's own distance is never said. */
interface MineWords { state: 'waiting' | 'first' | 'done'; kind: 'ahead' | 'queued' | 'delivered' | 'readBy' | 'passed' | 'allRead'; text: string; n: number | null }

export interface SceneEvents {
  /** A sentence over the stage (a send that did not get in); empty clears it. */
  why(text: string): void
  /** Narrow hall: the sentence about your message in the stage corner; empty hides it. */
  note(text: string): void
  /** 3D stuttered (frames over 50 ms apart for 300 ms of a second, two seconds running): the scene moved to 2D. */
  fellBack(): void
}

// --- small DOM helpers: classes are written a.b (one token per dot) ---------------------------------
function h(tag: string, cls = '', text?: string): HTMLElement {
  const el = document.createElement(tag)
  if (cls !== '') el.className = cls.split('.').join(' ')
  if (text !== undefined) el.textContent = text
  return el
}
const px = (n: number): string => n + 'px'
const tx = (x: number): string => 'translateX(' + px(x) + ')'
const at2 = (x: number, y: number): string => 'translate(' + px(x) + ',' + px(y) + ')'
const at3 = (x: number, y: number): string => 'translate3d(' + px(x) + ',' + px(y) + ',0)'
const again = (el: Element, c: string): void => { el.classList.remove(c); void (el as HTMLElement).offsetWidth; el.classList.add(c) }
function flag(el: HTMLElement, bold: string, rest: string): void {
  el.replaceChildren(h('b', '', bold), document.createTextNode(rest))
}
/** A reading head's name; once it is behind the fog, with how far behind it is on this lane (the broker's backlog for
 *  the partition `lane` names; a plain topic's one lane is the topic). */
const named = (sub: string, owe: number | null, back: boolean, lane: string | null): string => {
  if (!back || owe === null) return sub
  return lane === null ? t('broker.queue.behind', { sub, n: formatNumber(owe) }) : t('broker.queue.behindIn', { p: lane, sub, n: formatNumber(owe) })
}

/** A chip over the 3D track (a flag, a head's name): centred at `x` along its lane, `w` wide and `h` tall, its foot `z`
 *  above the deck. */
export interface Chip { x: number; w: number; h: number; z: number }
/** Where a chip's foot shows, down the screen, through the 3D track's camera (.v-track: rotateZ 13°, rotateX 56°,
 *  measured in Chromium): the lane falls 0.15 px for each px to the right, and 1 px up shows 0.76 px higher. */
const footY = (x: number, z: number): number => x * 0.15 - z * 0.76
/** A chip's width from its words (11 px type, 8 px padding a side). */
const chipW = (text: string): number => 22 + [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e7f ? 11.5 : 6.6), 0)
/** How high a chip with these words, `h` tall, stands over `x`: at `z0`, else as low as it can just above a chip
 *  already placed, covering none of them on screen (the first lane is the one nearest the stage's top).
 *  shortcut: the width is estimated from the words (11 px type), not measured; measure once per text if chips overlap. */
export function lift(placed: Chip[], x: number, text: string, z0: number, h: number, maxW = Infinity): number {
  const w = Math.min(maxW, chipW(text))
  const clear = (z: number): boolean => placed.every((one) => Math.abs(one.x - x) >= (one.w + w) / 2 + 4
    || footY(x, z) <= footY(one.x, one.z) - one.h - 1 || footY(one.x, one.z) <= footY(x, z) - h - 1)
  const above = placed.map((one) => Math.ceil((footY(x, 0) - footY(one.x, one.z) + one.h + 1) / 0.76)).filter((z) => z > z0)
  const z = [z0, ...above.sort((a, b) => a - b)].find(clear) ?? z0
  placed.push({ x, w, h, z })
  return z
}

/** The 「Way in」 caption as a chip on its lane's strip (`shown`: how many slots the strip shows before the tail). */
export function entryChip(shown: number, text: string): Chip {
  return { x: shown * STEP + ENTRY_X, w: chipW(text), h: ENTRY_H, z: ENTRY_Z }
}

type HallPlan = { FD: number; ySign: number; yDesk: number; yClerk: number; yWin: number; y0: number; y1: number; yGate: number; ySpawn: number }
const HL3: HallPlan = { FD: 480, ySign: 30, yDesk: 24, yClerk: 12, yWin: 76, y0: 104, y1: 350, yGate: 396, ySpawn: 464 }
const HL2: HallPlan = { FD: 458, ySign: 92, yDesk: 118, yClerk: 106, yWin: 166, y0: 190, y1: 356, yGate: 382, ySpawn: 440 }

interface View {
  build(): void
  layout(): void
  add(L: Lane, seq: number, mine: boolean, id: string, anim: boolean): void
  paint(L: Lane): void
  call(L: Lane, i: number): void
  /** Your message at `seq` is no longer followed: it becomes an ordinary one, without a word. */
  forget(L: Lane, seq: number): void
  belt?(L: Lane): void
}

export class QueueScene {
  private readonly app: HTMLElement
  private readonly stage: HTMLElement
  private readonly events: SceneEvents
  private readonly rm: boolean
  private readonly away: HTMLElement
  private lanes: Lane[] = []
  private subs: string[] = []
  private parts: number[] = []
  private world!: HTMLElement
  private ft!: HTMLElement
  private hall!: HTMLElement
  private hallf!: HTMLElement
  private visible = 24
  /** Slots from the tail to where the fog has thinned (a third of the stage across): what is further back is named there. */
  private fogBack = 12
  private tailX = 0
  private home = { cs: 1, cx: 0, cy: 0 }
  private views: View[] = []
  private cv!: View & HallView
  private cf!: View & HallView
  private fv!: View & FlatTrack
  private mode: SceneMode = 'track'
  private dim: SceneDim = '3d'
  private pinned = false
  private paused = false
  private coldT = 0
  private modeT = 0
  private camT = 0
  private timers = new Map<number, () => void>()
  /** The ones of `timers` that bring in a read's arrivals, spread over the poll. */
  private arriving = new Set<number>()
  /** A plain topic's one lane: named by the partition it is (opened by itself), or null; undefined: partitioned. */
  private plain: string | null | undefined = undefined
  private followed = new Map<string, Followed>()
  private fpsFrame = 0
  private resize: ResizeObserver | null = null
  /** The measure a resize asked for, 120 ms after the last one. */
  private resizeT = 0
  /** The page was left: its views are gone, so nothing is measured again. */
  private destroyed = false
  private flights = new Map<string, { card: HTMLElement; landed: boolean; then?: () => void }>()

  constructor(app: HTMLElement, stage: HTMLElement, events: SceneEvents, options: { reducedMotion: boolean }) {
    this.app = app
    this.stage = stage
    this.events = events
    // No Web Animations (a test DOM): every state is placed at once, as with reduced motion.
    this.rm = options.reducedMotion || typeof Element.prototype.animate !== 'function'
    const v2t = h('div', 'view.v2.v-ftrack'); this.ft = h('div', 'ft'); v2t.append(this.ft)
    const v2c = h('div', 'view.v2.v-fcounter'); this.hallf = h('div', 'hall.flat'); v2c.append(this.hallf)
    const v3c = h('div', 'view.v3.v-counter'); this.hall = h('div', 'hall'); v3c.append(this.hall)
    const v3t = h('div', 'view.v3.v-track'); this.world = h('div', 'world')
    this.world.append(h('div', 'gshadow'), h('div', 'plate'), h('div', 'sk-f'), h('div', 'sk-r'))
    v3t.append(this.world, h('div', 'fog'))
    // Your sends that went into a partition not drawn: said in every picture.
    this.away = h('div', 'bq-away')
    this.away.setAttribute('role', 'status')
    stage.append(v2t, v2c, v3c, v3t, this.away)
    this.cv = hallView(this, this.hall, HL3, false)
    this.cf = hallView(this, this.hallf, HL2, true)
    this.fv = flatTrack(this)
    this.views = [this.cv, this.cf, this.fv]
    if (typeof ResizeObserver !== 'undefined') {
      this.resize = new ResizeObserver(() => { clearTimeout(this.resizeT); this.resizeT = window.setTimeout(() => this.measure(), 120) })
      this.resize.observe(stage)
    }
  }

  // --- the shared state -------------------------------------------------------------------------------------
  /** The drawn partitions (their indices) and subscriptions (in their colour order). A new set rebuilds the picture;
   *  your messages are carried over, each as far from its partition's tail as it was. */
  configure(parts: readonly number[], subs: readonly string[], backlogs: ReadonlyArray<ReadonlyArray<number | null>>): void {
    if (same(parts, this.parts) && same(subs, this.subs)) return
    const was = new Map(this.lanes.map((L) => [L.part, L]))
    // One every subscription read is not carried (it was said).
    for (const f of this.followed.values()) if (f.all === true && f.proofs !== null) this.followed.delete(f.id)
    // Each drawn one keeps how far behind its partition's tail it stood: placed there again where its partition is drawn.
    for (const f of this.followed.values()) {
      const old = f.seq === null ? undefined : was.get(f.part)
      if (old !== undefined && f.seq !== null) { f.back = old.tail - f.seq; f.seq = null }
    }
    this.clearLanes()
    this.parts = [...parts]
    this.subs = [...subs]
    this.lanes = parts.map((part, p) => {
      const base = 1000
      const tail = base + 60
      const owe = subs.map((_, i) => backlogs[p]?.[i] ?? null)
      const old = was.get(part)
      return { p, part, el: h('div', 'lane'), strip: h('div', 'strip'), gate: h('div'), land: h('i'), ring: h('i'), base, tail, owe, answered: true,
        cur: owe.map((b) => tail - Math.max(0, b ?? 0)), curEl: [], cells: new Map(), mine: new Map(), lock: false, absorb: old?.absorb ?? 0, owed: old?.owed ?? 0 }
    })
    // No subscription: nothing is read or not read, so no block says either.
    this.app.classList.toggle('nosubs', subs.length === 0)
    this.buildTrack()
    this.views.forEach((v) => v.build())
    // Newest first: one whose place is taken (two in one entry, a batch) stands just behind it.
    for (const f of [...this.followed.values()].reverse()) this.seat(f)
    // The heads keep to what the cursors proved about those messages.
    for (const L of this.lanes) L.cur = L.cur.map((c, i) => this.hold(L, i, c, -Infinity))
    this.measure()
    for (const L of this.lanes) {
      for (let q = L.tail - this.visible; q <= L.tail; q++) if (!L.cells.has(q)) this.place(L, q, false, '', false)
      this.paint(L)
    }
    this.sayAway()
    this.app.style.setProperty('--subs', String(subs.length))
  }

  /** One poll: per drawn lane, how many arrived (your own sends among them are taken off) and each subscription's backlog;
   *  `answered` false: its partition did not answer this read. Nothing arriving over no time is no new read (a new
   *  picture putting its heads back). */
  update(lanes: ReadonlyArray<{ part: number; arrivals: number | null; backlogs: ReadonlyArray<number | null>; answered?: boolean }>, spreadMs: number): void {
    // The last read's arrivals still on their way land now, its heads where it put them: this read counts from there.
    this.land()
    // A new read: what came into partitions not drawn is not counted here, so how far back a message waiting there
    // stands is known again only from the broker (prove).
    if (spreadMs > 0 || lanes.some((row) => row.arrivals !== 0)) for (const f of this.followed.values()) if (f.seq === null) f.back = null
    for (const row of lanes) {
      const L = this.laneOf(row.part)
      if (L === undefined) continue
      L.owe = [...row.backlogs]
      L.answered = row.answered !== false
      let n = Math.max(0, (row.arrivals ?? 0) - L.absorb)
      L.absorb = Math.max(0, L.absorb - (row.arrivals ?? 0))
      const target = (tail: number): number[] => row.backlogs.map((b, i) => (b === null ? L.cur[i]! : tail - b))
      // The broker counted your sends still on their way in: they are drawn after these, so the heads stand past them.
      const finalTail = L.tail + n + L.owed
      const goal = target(finalTail)
      // A flood: what scrolls past unseen is placed at once, never animated one by one.
      const jump = Math.max(0, n - ANIMATED_PER_POLL)
      if (jump > 0) {
        const skipTo = L.tail + jump
        L.tail = Math.max(L.tail, skipTo - this.visible - 1)
        while (L.tail < skipTo) this.place(L, this.advance(L), false, '', false)
        n -= jump
      }
      if (n === 0 || this.rm || this.paused) {
        while (n-- > 0) this.place(L, this.advance(L), false, '', false)
        this.moveCursors(L, goal)
        continue
      }
      const start = [...L.cur]
      for (let k = 1; k <= n; k++) {
        this.later(() => {
          // While your send is at this lane's gate the others still come in, only without the slide.
          this.place(L, this.advance(L), false, '', !L.lock)
          this.moveCursors(L, start.map((from, i) => Math.round(from + (goal[i]! - from) * (k / n))))
        }, (spreadMs * (k - 0.5)) / n, true)
      }
    }
  }

  /** What the cursors prove about your messages (state per drawn subscription), or null when they could not be read
   *  (what they proved before stays); `all`: every subscription read it, the ones not drawn too. Required: the drawn
   *  heads alone never decide it. `back`: how far behind its partition's last entry the broker puts it (entries, the
   *  backlogs' unit; null when it cannot say): where one not drawn yet is placed once its partition is. `ahead`: how
   *  many the cursors put before it for the nearest drawn head (`nearest`), the only number said of it; null: none. */
  prove(id: string, proofs: ProgressState[] | null, all: boolean, back: number | null = null, ahead: number | null = null): void {
    const f = this.followed.get(id)
    if (f === undefined) return
    // The number is this read's: one that gave none says none.
    f.ahead = ahead
    const L = this.laneOf(f.part)
    // The cursors could not be read: what they proved before stays.
    if (proofs === null) {
      if (L !== undefined) this.paint(L)
      return
    }
    // By name: a later picture may draw the subscriptions in another order.
    f.proofs = new Map(this.subs.map((name, i) => [name, proofs[i] ?? 'unknown']))
    f.all = all
    if (f.seq !== null) {
      if (L !== undefined) this.moveCursors(L, [...L.cur])
      return
    }
    // Not drawn: read by every subscription, it is done; else placed where the broker says, if its partition is drawn.
    if (all) { this.followed.delete(id); this.sayAway(); return }
    f.back = back
    if (L === undefined || !this.seat(f)) return
    L.cur = L.cur.map((c, i) => this.hold(L, i, c, -Infinity))
    this.paint(L)
    this.sayAway()
  }

  /** No longer followed (the page stopped: its time is up, or its ticket is gone): its marks go without a word, and it
   *  is an ordinary message again, the heads where the broker says. */
  forget(id: string): void {
    const f = this.followed.get(id)
    if (f === undefined) return
    this.followed.delete(id)
    const seq = f.seq
    const L = seq === null ? undefined : this.laneOf(f.part)
    const m = L === undefined || seq === null ? undefined : L.mine.get(seq)
    if (L !== undefined && seq !== null && m !== undefined && m.id === id) {
      m.flag.remove()
      m.lead.remove()
      L.mine.delete(seq)
      L.cells.get(seq)?.el.classList.remove('mine')
      this.views.forEach((v) => v.forget(L, seq))
      this.moveCursors(L, L.owe.map((b, i) => (b === null ? L.cur[i]! : L.tail - b)))
    }
    this.sayAway()
  }

  setMode(mode: SceneMode): void {
    this.mode = mode
    this.app.dataset.mode = mode
    clearTimeout(this.modeT)
    this.app.dataset.coldMode = ''
    // After the cross-fade the other scene is not drawn at all (it keeps its state and is drawn again on a switch).
    const cold = (): void => { this.app.dataset.coldMode = mode === 'track' ? 'counter' : 'track' }
    if (this.rm) cold()
    else this.modeT = window.setTimeout(cold, 900)
    if (mode !== 'counter') this.events.note('')
    this.repaintShown()
  }

  setDim(dim: SceneDim, chosen: boolean): void {
    this.dim = dim
    clearTimeout(this.coldT)
    this.app.dataset.cold = ''
    this.app.dataset.dim = dim
    if (this.lanes.length) this.measure()
    this.repaintShown()
    const cold = (): void => { this.app.dataset.cold = dim === '2d' ? '3d' : '2d' }
    if (this.lanes.length && !this.rm) this.coldT = window.setTimeout(cold, 3200)
    else cold()
    if (chosen) this.pinned = dim === '3d'
    this.watchFps()
  }

  /** Hidden or off screen: no timer, no frame watch, CSS loops held. Shown again: one fresh poll draws where things are. */
  setPaused(paused: boolean): void {
    if (paused === this.paused) return
    this.paused = paused
    this.app.classList.toggle('paused', paused)
    if (paused) {
      // What was due runs now, without motion: the rest of this poll's arrivals are placed, the served and the done
      // flags go. Nothing is left for a resume that never runs it.
      const due = [...this.timers]
      this.timers.clear()
      this.arriving.clear()
      for (const [id, run] of due) { clearTimeout(id); run() }
      // A card waiting for its answer lives on <body>, over every other tab: it goes (the answer still lands).
      this.flights.forEach((f) => f.card.remove())
      this.flights.clear()
      cancelAnimationFrame(this.fpsFrame)
      this.fpsFrame = 0
    } else this.watchFps()
  }

  destroy(): void {
    this.destroyed = true
    this.clearTimers()
    this.setPaused(true)
    this.resize?.disconnect()
    clearTimeout(this.resizeT)
    clearTimeout(this.coldT)
    clearTimeout(this.modeT)
    clearTimeout(this.camT)
    this.flights.forEach((f) => f.card.remove())
    this.stage.querySelectorAll('.view').forEach((v) => v.remove())
    this.away.remove()
  }

  // --- your sends ------------------------------------------------------------------------------------------
  /** A press of Send: the message leaves the button and waits at the way in for the broker's answer. */
  sending(id: string, from: HTMLElement | null, text: string): void {
    if (this.rm || this.paused || this.flights.has(id)) return
    const card = h('div', 'bq-fly', text)
    // For the eyes: the ticket says the same, where a screen reader finds it.
    card.setAttribute('aria-hidden', 'true')
    document.body.append(card)
    const flight: { card: HTMLElement; landed: boolean; then?: () => void } = { card, landed: false }
    this.flights.set(id, flight)
    const a = (from ?? this.stage).getBoundingClientRect()
    const s = this.stage.getBoundingClientRect()
    const to = { x: s.right - Math.min(150, s.width * 0.22), y: s.top + 70 }
    const k = (x: number, y: number, sc: number): string => at2(x - 75, y - 19) + ' scale(' + sc + ')'
    const animation = card.animate([
      { transform: k(a.left + a.width / 2, a.top + a.height / 2, 1), opacity: 0 }, { opacity: 1, offset: 0.15 },
      { transform: k(to.x, to.y, 0.7) },
    ], { duration: 520, easing: 'cubic-bezier(.45,0,.3,1)', fill: 'forwards' })
    animation.onfinish = () => {
      flight.landed = true
      card.classList.add('wait')
      const then = flight.then
      if (then) then()
    }
  }

  /** The broker took it: into partition `part` (as the receipt says), through the gate. */
  admitted(id: string, part: number | null): void {
    const at = part ?? 0
    const drawn = this.laneOf(at)
    // The broker's count already has it (taken off its next arrivals); it is drawn when it lands.
    if (drawn !== undefined) { drawn.absorb++; drawn.owed++ }
    this.afterFlight(id, (card) => {
      // The lane as it is now: the picture may have been drawn again while the card flew.
      const L = this.laneOf(at)
      if (L === undefined) { card?.remove(); this.park(id, at); return }
      if (this.rm || this.paused) { card?.remove(); this.placeMine(L, id); return }
      const v = this.dim === '2d' ? (this.mode === 'counter' ? this.cf : this.fv) : this.mode === 'counter' ? this.cv : null
      if (v) v.send(L, id, true, card)
      else this.flyTo(card, this.focus(L), 57, () => this.ramp(L, id, true))
    })
  }

  /** It never got in: the gate shuts, with the broker's (or Penguin's) own reason. `here`: Penguin refused it before
   *  anything left, so no gate of the broker's shuts: the card goes, and the reason is said. */
  refused(id: string, part: number | null, reason: string, unsure: boolean, here = false): void {
    this.afterFlight(id, (card) => {
      // Only an answer that names a partition blames one; any other is turned away at no partition's gate.
      const L = part === null ? null : this.laneOf(part) ?? null
      const words = here ? t('broker.queue.why.notSent', { reason }) : unsure ? t('broker.queue.why.unsure', { reason })
        : L === null ? t('broker.queue.why.refused', { reason })
        : this.mode === 'counter' ? t('broker.queue.why.counter', { n: L.p + 1, reason }) : t('broker.queue.why.lane', { p: L.part, reason })
      if (this.rm || this.paused || unsure || here) {
        card?.remove()
        this.events.why(words)
        return
      }
      const say = (): void => this.events.why(words)
      // The hall has one way in for every counter.
      const hallV = this.mode === 'counter' ? (this.dim === '2d' ? this.cf : this.cv) : null
      if (hallV) hallV.send(L, id, false, card, say)
      else if (L === null) this.bounce(card, say)
      else if (this.dim === '2d') this.fv.send(L, id, false, card, say)
      else this.flyTo(card, this.focus(L), 57, () => this.ramp(L, id, false, say))
    })
  }

  /** The press sent nothing new (a replayed receipt, a press on an open UNKNOWN): its card goes, the stage says nothing. */
  dropped(id: string): void {
    this.afterFlight(id, (card) => card?.remove())
  }

  private afterFlight(id: string, go: (card: HTMLElement | null) => void): void {
    const flight = this.flights.get(id)
    this.flights.delete(id)
    if (flight === undefined) { go(null); return }
    if (flight.landed) go(flight.card)
    else flight.then = () => go(flight.card)
  }

  private laneOf(part: number): Lane | undefined {
    return this.lanes.find((one) => one.part === part)
  }

  /** A plain topic's one lane is no partition: `name` is the partition the topic is (`…-partition-N` opened by itself),
   *  else null and the lane is not named. Undefined: a partitioned topic, each lane named by its partition. */
  plainLane(name: string | null | undefined): void {
    this.plain = name
  }

  /** What a lane is called on the stage (null: nothing). */
  nameOf(L: Lane): string | null {
    return this.plain === undefined ? 'P' + L.part : this.plain
  }

  /** Your message lands at the tail of its partition's lane (looked up again: the picture may have been drawn anew). */
  private placeMine(was: Lane, id: string): void {
    const L = this.laneOf(was.part)
    if (L === undefined) { this.park(id, was.part); return }
    L.owed = Math.max(0, L.owed - 1)
    const seq = this.advance(L)
    this.place(L, seq, true, id, false)
    const f = this.followed.get(id)
    this.followed.set(id, { id, part: L.part, seq, back: null, proofs: f?.proofs ?? null, all: f?.all, shown: f?.shown, ahead: f?.ahead })
    this.paint(L)
  }

  /** Into a partition that is not drawn: followed all the same (placed where the broker then says, once a picture
   *  draws it), and said. */
  private park(id: string, part: number): void {
    const f = this.followed.get(id)
    this.followed.set(id, { id, part, seq: null, back: null, proofs: f?.proofs ?? null, all: f?.all, shown: f?.shown, ahead: f?.ahead })
    this.sayAway()
  }

  /** Puts a followed message that is not drawn on its partition's lane, if that is drawn and where it stands is known;
   *  one whose first read was shown goes there quietly. */
  private seat(f: Followed): boolean {
    const L = this.laneOf(f.part)
    if (L === undefined || f.seq !== null || f.back === null) return false
    let seq = L.tail - f.back
    while (L.mine.has(seq)) seq--
    f.seq = seq
    f.back = null
    this.place(L, seq, true, f.id, false)
    const m = L.mine.get(seq)
    if (f.shown && m) { m.done = true; m.flag.remove(); m.lead.remove(); this.fv.quiet(L, seq) }
    return true
  }

  private sayAway(): void {
    const away = [...this.followed.values()].filter((f) => f.seq === null)
    this.away.replaceChildren(...away.map((f) => h('div', '', t('broker.queue.away', { id: f.id, p: f.part }))))
  }

  /** What the cursor proved about your message for drawn subscription `i`. */
  private proof(id: string, i: number): ProgressState | undefined {
    return this.followed.get(id)?.proofs?.get(this.subs[i] ?? '')
  }

  /** Drawn subscription `i`'s cursor proved it read your message (past it unproven is not). */
  readBy(id: string, i: number): boolean {
    return this.proof(id, i) === 'read'
  }

  /** Your message on the stage: the words over it, the reading heads held before it until a cursor is past it. */
  private mineWords(id: string): MineWords {
    const f = this.followed.get(id)
    const proofs = f?.proofs ? this.subs.map((name) => f.proofs!.get(name) ?? 'unknown') : null
    // The number said is the cursors' (the ticket's, for the nearest drawn head); with none from them, none is said.
    const n = f?.ahead ?? null
    const readBy = proofs?.findIndex((s) => s === 'read') ?? -1
    const handed = proofs?.findIndex((s) => s === 'delivered') ?? -1
    // Past it with no acknowledgement of it seen: said once like a first read, never as one.
    const passed = proofs?.findIndex((s) => s === 'passed') ?? -1
    if (proofs !== null && f?.all === true) return { state: 'done', kind: 'allRead', text: t('broker.queue.flag.allRead'), n }
    if (readBy >= 0) return { state: 'first', kind: 'readBy', text: t('broker.queue.flag.readBy', { sub: this.subs[readBy] ?? '' }), n }
    if (handed >= 0) return { state: 'waiting', kind: 'delivered', text: t('broker.queue.flag.delivered', { sub: this.subs[handed] ?? '' }), n }
    if (passed >= 0) return { state: 'first', kind: 'passed', text: t('broker.queue.flag.passed', { sub: this.subs[passed] ?? '' }), n }
    if (n === null) return { state: 'waiting', kind: 'queued', text: t('broker.queue.tk.queued'), n }
    return { state: 'waiting', kind: 'ahead', text: t('broker.queue.flag.ahead', { n: formatNumber(n) }), n }
  }

  /** The one 2D or 柜台 view on screen (the 3D track is the scene itself); the others are brought up to date when shown. */
  private shownView(): View | null {
    if (this.mode === 'counter') return this.dim === '3d' ? this.cv : this.cf
    return this.dim === '2d' ? this.fv : null
  }

  private repaintShown(): void {
    const v = this.shownView()
    if (v) this.lanes.forEach((L) => v.paint(L))
  }

  // --- lanes, shared by every view ---------------------------------------------------------------------------
  /** Head `i` stands where the broker's backlog puts it; one whose backlog it did not give is not drawn and claims nothing. */
  private known(L: Lane, i: number): boolean {
    return L.owe[i] != null
  }

  /** No drawn head on this lane is known (its partition did not answer this read, none of them is on it, or the broker
   *  gave no backlog for any of them): nothing is said there of who read what, so its blocks are plain, as with no
   *  subscription. Only a lane whose partition did not answer says so (`answered`). */
  quiet(L: Lane): boolean {
    return L.owe.length > 0 && L.owe.every((b) => b == null)
  }

  /** Where the hall's line starts: after the head furthest behind. Null while any head is not known: the line is held
   *  as it was, never served by a reader the broker said nothing of. */
  slowest(L: Lane): number | null {
    return L.cur.every((_, i) => this.known(L, i)) ? Math.min(...L.cur) : null
  }

  private advance(L: Lane): number {
    L.tail++
    this.belt(L)
    this.fv.belt(L)
    return L.tail
  }

  /** Where head `i` may go, coming from `from`: never past your message unless its cursor is known to be past it (read,
   *  or past it unproven: either way the broker's cursor is there), and at least to it once it is. */
  private hold(L: Lane, i: number, next: number, from: number): number {
    for (const [seq, m] of L.mine) {
      const proof = this.proof(m.id, i)
      const past = proof === 'read' || proof === 'passed'
      if (!past && next >= seq && from < seq) next = seq - 1
      if (past && next < seq) next = seq
    }
    return next
  }

  private moveCursors(L: Lane, goal: number[]): void {
    const moved: number[] = []
    goal.forEach((g, i) => {
      const next = this.hold(L, i, Math.min(L.tail, g), L.cur[i] ?? 0)
      if (next !== L.cur[i]) {
        if (next > (L.cur[i] ?? 0)) moved.push(i)
        L.cur[i] = next
      }
    })
    this.paint(L)
    for (const i of moved) {
      const c = L.curEl[i]
      if (c) again(c, 'read')
      this.shownView()?.call(L, i)
    }
  }

  private belt(L: Lane): void {
    L.strip.style.transform = tx(this.tailX - (L.tail - L.base) * STEP)
  }

  private place(L: Lane, seq: number, mine: boolean, id: string, anim: boolean): void {
    // One block per entry: yours placed where the broker says takes the plain one's place.
    L.cells.get(seq)?.el.remove()
    const el = cellEl(mine)
    el.style.setProperty('--x', px((seq - L.base) * STEP))
    L.strip.append(el)
    L.cells.set(seq, { el, st: -1 })
    this.views.forEach((v) => v.add(L, seq, mine, id, anim))
    if (anim && !this.rm && !this.paused) el.animate([{ translate: px(STEP * 1.5) + ' 0 0', scale: '1 1 .25' }, { translate: '0 0 0', scale: '1 1 1' }], { duration: 260, easing: 'cubic-bezier(.2,.8,.3,1)' })
    if (mine) {
      const fl = h('div', 'bb.flag')
      fl.style.setProperty('--bx', px((seq - L.base) * STEP + 10))
      const lead = h('i', 'lead')
      L.strip.append(lead, fl)
      L.mine.set(seq, { id, flag: fl, lead })
    }
  }

  /** How many of the drawn subscriptions have read past `seq`: 0 none, 1 some, 2 all. A head not known counts as not
   *  past it: never "all". Yours is read only by a head whose cursor proved the read: one past it unproven leaves it. */
  st(L: Lane, seq: number): number {
    const m = L.mine.get(seq)
    const n = L.cur.filter((c, i) => this.known(L, i) && c >= seq && (m === undefined || this.proof(m.id, i) === 'read')).length
    return n === 0 ? 0 : n === L.cur.length ? 2 : 1
  }

  private paint(L: Lane): void {
    const min = L.tail - this.visible - 1
    // Where the fog has thinned: what is further back (under the fog, or off the stage) is named here, with '‹'.
    const fog = L.tail - this.fogBack
    L.el.classList.toggle('quiet', this.quiet(L))
    L.el.classList.toggle('unanswered', !L.answered)
    for (const [seq, o] of L.cells) {
      if (seq < min) { o.el.remove(); L.cells.delete(seq); continue }
      const st = this.st(L, seq)
      if (o.st !== st) { o.st = st; o.el.dataset.s = String(st) }
    }
    L.curEl.forEach((c, i) => {
      c.style.display = this.known(L, i) ? '' : 'none'
      c.style.transform = tx((Math.max(L.cur[i]!, min) - L.base) * STEP + 23)
      c.classList.toggle('back', L.cur[i]! < fog && this.known(L, i))
    })
    // Your flags, then the first lane's head names: those on their blocks first (their poles reach down to them), then
    // what is further back, in one column where the fog ends. No chip stands on another: each takes the lowest height
    // clear of those placed before it.
    const flags: Array<{ m: Mine; x: number; back: boolean }> = []
    for (const [seq, m] of L.mine) {
      const words = this.mineWords(m.id)
      const back = seq < fog
      const at = back ? fog : seq
      m.flag.classList.toggle('back', back)
      if (words.state === 'waiting') {
        flag(m.flag, t('broker.queue.flag.yours', { id: m.id }), words.text)
        // The dashed line runs back from it over as many slots as the number it says (on screen; none without one).
        const ahead = words.n === null || back ? 0 : Math.min(words.n, seq - min)
        m.lead.style.left = px((seq - 1 - ahead - L.base) * STEP + 26)
        m.lead.style.width = px(ahead === 0 ? 0 : ahead * STEP + 2)
      } else if (!m.done) {
        m.done = true
        const f = this.followed.get(m.id)
        if (f) f.shown = true
        m.lead.remove()
        m.flag.classList.add('done')
        m.flag.textContent = t('broker.queue.flag.idDone', { id: m.id, words: words.text })
        this.ring(L, this.tailX - (L.tail - at) * STEP + 10)
        this.later(() => m.flag.remove(), 2600)
      }
      if (m.flag.isConnected) flags.push({ m, x: (at - L.base) * STEP + (back ? 23 : 10), back })
      // Kept, and its heads held, however far back it goes: until it is proven read by all, or no longer followed.
      if (words.state === 'done') L.mine.delete(seq)
    }
    const placed: Chip[] = []
    for (const { m, x } of flags.sort((a, b) => Number(a.back) - Number(b.back))) {
      const z = lift(placed, x, m.flag.textContent ?? '', 50, 25)
      m.flag.style.setProperty('--bx', px(x))
      m.flag.style.setProperty('--bz', px(z))
      // Raised, its pole still reaches its block.
      m.flag.style.setProperty('--pole', px(Math.round(26 + (z - 50) * 0.76)))
    }
    // The first lane names its heads; one behind the fog with how far behind it is. Its 「Way in」 stands where it is:
    // a name near the tail rises over it rather than cover it.
    if (L.p === 0) placed.push(entryChip(L.tail - L.base, t('broker.queue.entry')))
    if (L.p === 0) L.curEl.forEach((c, i) => {
      if (!this.known(L, i)) return
      const at = Math.max(L.cur[i]!, min)
      const back = L.cur[i]! < fog
      const tag = c.lastChild as HTMLElement
      const text = named(this.subs[i] ?? '', L.owe[i] ?? null, back, this.nameOf(L))
      if (tag.textContent !== text) tag.textContent = text
      if (tag.title !== text) tag.title = text
      tag.style.setProperty('--bx', px(back ? (fog - at) * STEP : 0))
      tag.style.setProperty('--bz', px(lift(placed, ((back ? fog : at) - L.base) * STEP + 23, text, 44, 21, TAG_MAX_W)))
    })
    this.shownView()?.paint(L)
  }

  /** `arrival`: brings in one of a read's arrivals (the next read lands it at once, see `land`). */
  private later(run: () => void, ms: number, arrival = false): void {
    // Paused: due at once (placed without motion, removed for good), never dropped.
    if (this.paused) { run(); return }
    const id = window.setTimeout(() => { this.timers.delete(id); this.arriving.delete(id); run() }, ms)
    this.timers.set(id, run)
    if (arrival) this.arriving.add(id)
  }

  /** The arrivals still on their way, placed now in order, each lane's heads ending where their read put them. A flag
   *  waiting to be taken down is left to its own time. */
  private land(): void {
    for (const id of [...this.arriving]) {
      const run = this.timers.get(id)
      this.timers.delete(id)
      this.arriving.delete(id)
      clearTimeout(id)
      run?.()
    }
  }

  private clearTimers(): void {
    this.timers.forEach((_, id) => clearTimeout(id))
    this.timers.clear()
    this.arriving.clear()
  }

  private clearLanes(): void {
    this.clearTimers()
    this.world.querySelectorAll('.lane').forEach((el) => el.remove())
    this.lanes = []
  }

  // --- 轨道 3D -------------------------------------------------------------------------------------------------
  private buildTrack(): void {
    const n = this.lanes.length
    this.world.style.height = px(16 + n * PITCH + 4)
    this.world.style.top = 'calc(70% - ' + px((16 + n * PITCH + 4) / 2) + ')'
    for (const L of this.lanes) {
      L.el.style.top = px(16 + L.p * PITCH)
      L.gate = h('div', 'gate')
      L.gate.append(h('i', 'sill'), h('i', 'post.a'), h('i', 'post.b'), h('i', 'shutter'))
      L.land = h('i', 'land')
      L.ring = h('i', 'ring')
      const ramp = h('div', 'ramp')
      ramp.append(h('span', '', '‹'), h('span', '', '‹'), h('span', '', '‹'))
      L.el.append(h('div', 'chan'), L.strip, ramp, L.gate, L.land, L.ring)
      const name = this.nameOf(L)
      if (name !== null) {
        const label = h('div', 'bb.plabel')
        // Said only while its partition did not answer (see `answered`).
        label.append(h('small', '', t('broker.queue.partition')), document.createTextNode(name), h('em', 'hush', t('broker.queue.laneQuiet')))
        L.el.append(label)
      }
      if (L.p === 0) L.el.append(h('div', 'bb.entry', t('broker.queue.entry')))
      this.subs.forEach((name, i) => {
        const c = h('div', 'cur.s' + i)
        c.append(h('i', 'curtain'), h('i', 'foot'), h('i', 'bar'))
        if (L.p === 0) c.append(h('div', 'bb.tag', name))
        L.strip.append(c)
        L.curEl.push(c)
      })
      this.world.append(L.el)
    }
  }

  private setCam(c: { cs: number; cx: number; cy: number }): void {
    this.world.style.setProperty('--cs', String(c.cs))
    this.world.style.setProperty('--cx', px(c.cx))
    this.world.style.setProperty('--cy', px(c.cy))
  }

  measure(): void {
    if (this.destroyed) return
    const sw = this.stage.clientWidth || 700
    const ds = Math.max(0.8, Math.min(1.5, sw / 620)) * Math.min(1, 3.4 / Math.max(3, this.lanes.length))
    this.visible = Math.min(46, Math.ceil((sw * 1.12) / (STEP * ds)))
    // On screen the tail stands about 3/4 across and a slot is about 0.86 STEP·ds wide (measured at 600–1300 px, 1–6
    // lanes): names wait a third of the way across, where the fog has thinned, centred clear of the switches (360 px).
    this.fogBack = Math.max(2, Math.min(this.visible - 2, Math.round((0.75 * sw - Math.max(0.3 * sw, 360)) / (0.86 * STEP * ds))))
    this.tailX = this.visible * STEP
    this.world.style.width = px(this.tailX + STEP * 6.4)
    this.world.style.setProperty('--tailx', px(this.tailX))
    this.home = { cs: ds, cx: 0, cy: 0 }
    this.setCam(this.home)
    this.views.forEach((v) => v.layout())
    for (const L of this.lanes) { this.belt(L); this.paint(L) }
  }

  rel(el: Element): { x: number; y: number; w: number } {
    const r = el.getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }
  }

  private focus(L: Lane): { x: number; y: number; w: number } {
    clearTimeout(this.camT)
    const to = { cs: this.home.cs * 1.5, cx: -this.stage.clientWidth * 0.2, cy: (1 - L.p) * 46 - 18 }
    const cs = getComputedStyle(this.world)
    const prev = { cs: Number(cs.getPropertyValue('--cs')) || this.home.cs, cx: parseFloat(cs.getPropertyValue('--cx')) || 0, cy: parseFloat(cs.getPropertyValue('--cy')) || 0 }
    this.world.style.transition = 'none'
    this.setCam(to)
    const r = this.rel(L.land)
    this.setCam(prev)
    void this.world.offsetWidth
    this.world.style.transition = ''
    this.setCam(to)
    this.stage.classList.add('zoom')
    return r
  }

  private release(ms: number): void {
    clearTimeout(this.camT)
    this.camT = window.setTimeout(() => { this.setCam(this.home); this.stage.classList.remove('zoom') }, ms)
  }

  shake(k: number): void {
    if (this.rm) return
    this.stage.animate([{ translate: '0 0' }, { translate: '0 ' + px(k) }, { translate: '0 ' + px(-k / 2) }, { translate: '0 0' }], { duration: 280, easing: 'ease-out' })
  }

  private ring(L: Lane, x: number): void {
    if (this.rm || this.paused) return
    L.ring.style.left = px(x)
    L.ring.animate([{ scale: 0.2, opacity: 0.9 }, { scale: 2.4, opacity: 0 }], { duration: 650, easing: 'cubic-bezier(.2,.7,.3,1)' })
  }

  /** The waiting card travels on to where the message enters this view. */
  flyTo(card: HTMLElement | null, to: { x: number; y: number; w: number }, tilt: number, done: () => void): void {
    if (card === null) { done(); return }
    card.classList.remove('wait')
    const r = card.getBoundingClientRect()
    const k = Math.max(0.16, (to.w / 150) * 1.3)
    const atk = (x: number, y: number, s: number, a: number): string => at2(x - 75, y - 19) + ' scale(' + s + ') rotateX(' + a + 'deg)'
    card.animate([{ transform: atk(r.left + r.width / 2, r.top + r.height / 2, 0.7, 0) }, { transform: atk(to.x, to.y, k, tilt) }], { duration: 420, easing: 'cubic-bezier(.45,0,.3,1)', fill: 'forwards' })
      .onfinish = () => { card.remove(); done() }
  }

  /** A refusal that names no partition, on a track: every way in shuts at once, so no one partition is blamed. */
  private bounce(card: HTMLElement | null, say: () => void): void {
    const gates = this.stage.querySelectorAll('.lane .gate, .ft .fg')
    gates.forEach((g) => g.classList.add('shut'))
    window.setTimeout(() => gates.forEach((g) => g.classList.remove('shut')), 1700)
    this.shake(9)
    say()
    if (card === null) return
    card.classList.remove('wait')
    card.classList.add('bad')
    card.animate([{ translate: '0 0', rotate: '0deg', opacity: 1 }, { translate: '30px 90px', rotate: '40deg', opacity: 0 }], { duration: 700, easing: 'cubic-bezier(.2,.6,.5,1)', fill: 'forwards' })
      .onfinish = () => card.remove()
  }

  private ramp(L: Lane, id: string, ok: boolean, say?: () => void): void {
    L.lock = true
    const el = cellEl(true)
    el.style.left = px(this.tailX + RAMP_X)
    el.style.setProperty('--x', '0px')
    L.el.append(el)
    el.animate([{ translate: '0 0 70px' }, { translate: '0 0 0' }], { duration: 230, easing: 'cubic-bezier(.5,0,1,.7)' }).onfinish = () => {
      this.ring(L, this.tailX + RAMP_X + 10)
      this.shake(3)
      el.animate([{ scale: '1.2 1.1 .45' }, { scale: '1 1 1' }], { duration: 260, easing: 'cubic-bezier(.3,1.5,.5,1)' })
      if (!ok) L.gate.classList.add('shut')
      window.setTimeout(() => (ok ? enter() : crash()), 230)
    }
    const enter = (): void => {
      window.setTimeout(() => { L.gate.classList.add('hit'); window.setTimeout(() => L.gate.classList.remove('hit'), 320) }, 170)
      el.animate([{ translate: '0 0 0' }, { translate: px(-RAMP_X) + ' 0 0' }], { duration: 360, easing: 'cubic-bezier(.6,0,.2,1)', fill: 'forwards' }).onfinish = () => {
        el.remove()
        L.lock = false
        this.placeMine(L, id)
        const seq = L.tail
        for (let i = 1; i < 5; i++) L.cells.get(seq - i)?.el.animate([{ translate: '0 0 0' }, { translate: '0 0 7px' }, { translate: '0 0 0' }], { duration: 300, delay: i * 45 })
        this.release(1100)
      }
    }
    const crash = (): void => {
      const d = GATE_X + 8 - RAMP_X
      el.animate([{ translate: '0 0 0' }, { translate: px(d) + ' 0 0' }], { duration: 170, easing: 'cubic-bezier(.6,0,1,1)', fill: 'forwards' }).onfinish = () => {
        el.classList.add('bad')
        this.shake(9)
        say?.()
        el.animate([
          { translate: px(d) + ' 0 0', rotate: '0 0 1 0deg', scale: '1 1 1' },
          { translate: px(d + 120) + ' 34px 80px', rotate: '0 0 1 160deg', scale: '1.15 1.15 1.15', offset: 0.45 },
          { translate: px(d + 300) + ' 110px -30px', rotate: '0 0 1 400deg', scale: '.1 .1 .1' },
        ], { duration: 900, easing: 'cubic-bezier(.2,.6,.5,1)', fill: 'forwards' }).onfinish = () => el.remove()
        window.setTimeout(() => { L.gate.classList.remove('shut'); L.lock = false }, 1700)
        this.release(1900)
      }
    }
  }

  // --- the frame-rate guard ---------------------------------------------------------------------------------
  private watchFps(): void {
    cancelAnimationFrame(this.fpsFrame)
    this.fpsFrame = 0
    if (this.dim !== '3d' || this.pinned || this.rm || this.paused) return
    // Late frames, not the frame rate: a steady 30 a second (Low Power Mode, a 30 Hz screen) is smooth and stays in
    // 3D. Two seconds running with 300 ms or more of each spent in frames over 50 ms apart is stutter: 2D.
    let last = 0, t0 = 0, slow = 0, low = 0
    const startAt = performance.now() + 2500
    const f = (time: number): void => {
      if (time < startAt) { this.fpsFrame = requestAnimationFrame(f); return }
      if (!t0) t0 = last = time
      if (time - last > 50) slow += time - last
      last = time
      if (time - t0 >= 1000) {
        low = !document.hidden && slow >= 300 ? low + 1 : 0
        slow = 0
        t0 = time
        if (low >= 2) {
          this.setDim('2d', false)
          this.events.fellBack()
          return
        }
      }
      this.fpsFrame = requestAnimationFrame(f)
    }
    this.fpsFrame = requestAnimationFrame(f)
  }

  // --- what the views read --------------------------------------------------------------------------------------
  get state(): { lanes: Lane[]; subs: string[]; rm: boolean; mode: SceneMode; dim: SceneDim; stage: HTMLElement; paused: boolean } {
    return { lanes: this.lanes, subs: this.subs, rm: this.rm, mode: this.mode, dim: this.dim, stage: this.stage, paused: this.paused }
  }
  words(_L: Lane, _seq: number, id: string): MineWords { return this.mineWords(id) }
  afterMs(run: () => void, ms: number): void { this.later(run, ms) }
  admitInto(L: Lane, id: string): void { this.placeMine(L, id) }
  tellNote(text: string): void { this.events.note(text) }
}

function same(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

function cellEl(mine: boolean): HTMLElement {
  const c = h('b', mine ? 'c.mine' : 'c')
  c.append(h('i', 't'), h('i', 'f'), h('i', 's'))
  return c
}

// --- 柜台: a bank hall over the same lanes. counter = partition, customer = message, clerk = subscription ----------
interface HallView {
  /** `L` null: a refusal that names no counter, turned away at the hall's one way in. */
  send(L: Lane | null, id: string, ok: boolean, card: HTMLElement | null, say?: () => void): void
}
interface Counter { x: number; win: number[]; rows: HTMLElement[]; clerks: HTMLElement[]; more: HTMLElement; people: Map<number, Person> }
interface Person { el: HTMLElement; mine: boolean; id: string; bd: HTMLElement; flag?: HTMLElement; pl?: HTMLElement; at?: [number, number] | null; st?: number; xy?: [number, number] }

function box(cls: string, x: number, y: number, w: number, d: number, hh: number): HTMLElement {
  const b = h('div', 'bx.' + cls)
  Object.assign(b.style, { left: px(x), top: px(y), width: px(w), height: px(d) })
  b.style.setProperty('--h', px(hh))
  b.append(h('i', 't'), h('i', 'f'), h('i', 'l'))
  return b
}

function pawn(cls: string): HTMLElement {
  const el = h('div', cls === '' ? 'pw' : 'pw.' + cls)
  el.append(h('i', 'sh'), h('i', 'bd'))
  return el
}

type HallViewImpl = View & HallView & { leave(c: Counter, o: Person, read: boolean): void; person(c: Counter, seq: number, mine: boolean, id: string, anim: boolean): void }

function hallView(scene: QueueScene, hall: HTMLElement, HL: HallPlan, flat: boolean): View & HallView {
  const C: Counter[] = []
  let home = { cs: 1, cx: 0, cy: 0 }
  let gate: HTMLElement | null = null
  let land: HTMLElement | null = null
  let camT = 0
  let FW = 490
  const laneX = (p: number): number => 20 + LANE_W * (p + 0.5)
  const T = (x: number, y: number): string => (flat ? at2(x, y) : at3(x, y))
  const put = (el: HTMLElement, x: number, y: number): void => { el.style.transform = T(x, y) }
  const hop = (el: HTMLElement, z: number): void => {
    if (scene.state.rm || scene.state.paused) return
    el.animate(flat ? { scale: ['1', '1.3', '1'] } : { translate: ['0 0 0', '0 0 ' + px(z), '0 0 0'] }, { duration: 300 })
  }
  const on = (): boolean => scene.state.mode === 'counter' && (scene.state.dim === '2d') === flat
  const cam = (c: typeof home): void => { hall.style.setProperty('--cs', String(c.cs)); hall.style.setProperty('--cx', px(c.cx)); hall.style.setProperty('--cy', px(c.cy)) }
  const windows = (x: number, n: number): number[] => Array.from({ length: n }, (_, i) => (n === 1 ? x : x - 46 + (92 * i) / (n - 1)))
  const fade = (el: HTMLElement, after: number): void => {
    scene.afterMs(() => {
      // Paused (or run at once by a pause): gone now, not after a fade nobody sees.
      if (scene.state.paused) { el.remove(); return }
      for (const k of el.children) (k as HTMLElement).animate({ opacity: [1, 0] }, { duration: 320, fill: 'forwards' })
      window.setTimeout(() => el.remove(), 330)
    }, after)
  }
  const view: HallViewImpl = {
    build() {
      const { lanes, subs } = scene.state
      FW = 40 + LANE_W * lanes.length
      const cx = FW / 2
      hall.replaceChildren()
      C.length = 0
      Object.assign(hall.style, { width: px(FW), height: px(HL.FD), marginLeft: px(-FW / 2) })
      hall.append(h('div', 'hshadow'), h('div', 'hfloor'), h('div', 'hsk-f'), h('div', 'hsk-l'))
      for (const L of lanes) {
        const x = laneX(L.p)
        const lane = h('div', 'hl')
        Object.assign(lane.style, { left: px(x - 36), top: px(HL.y0 - 42), height: px(HL.y1 - HL.y0 + 66) })
        const num = h('div', 'hn', String(L.p + 1))
        Object.assign(num.style, { left: px(x - 36), top: px(HL.y1 - 18) })
        hall.append(lane, num)
        for (const d of [-40, 40]) {
          const rope = h('i', 'rope3')
          Object.assign(rope.style, { left: px(x + d - 1), top: px(HL.y0 - 24), height: px(HL.y1 - HL.y0 + 48) })
          hall.append(rope)
          for (const y of [HL.y0 - 24, (HL.y0 + HL.y1) / 2, HL.y1 + 24]) {
            const post = h('i', 'post3')
            Object.assign(post.style, { left: px(x + d - 2), top: px(y - 16) })
            hall.append(post)
          }
        }
        const win = windows(x, subs.length)
        const desk = box('desk', x - 62, HL.yDesk, 124, 26, 30)
        win.forEach((wx, i) => { const lamp = h('i', 'lamp.s' + i); lamp.style.left = px(wx - (x - 62) - 3); desk.append(lamp) })
        hall.append(desk)
        const sign = h('div', 'bb.sign')
        sign.style.setProperty('--bx', px(x))
        sign.style.setProperty('--by', px(HL.ySign))
        const st = h('div', 'st')
        const name = scene.nameOf(L)
        st.append(h('b', '', t('broker.queue.counter', { n: L.p + 1 })), ...(name === null ? [] : [h('code', '', name)]), h('span', '', t('broker.queue.serving')))
        sign.append(st)
        const rows = subs.map((_, i) => { const r = h('div', 'row.s' + i); r.append(h('small'), h('b', 'num')); sign.append(r); return r })
        const more = h('div', 'bb.more')
        more.style.setProperty('--bx', px(x))
        more.style.setProperty('--by', px(HL.y1 + 22))
        hall.append(sign, more)
        const clerks = win.map((wx, i) => { const k = pawn('clerk.s' + i); put(k, wx, HL.yClerk); hall.append(k); return k })
        C.push({ x, win, rows, clerks, more, people: new Map() })
      }
      const mat = h('div', 'gmat')
      Object.assign(mat.style, { left: px(cx - 24), top: px(HL.yGate) })
      gate = h('div', 'tgate')
      const fl = h('i', 'gflap.l'); Object.assign(fl.style, { left: px(cx - 24), top: px(HL.yGate + 6) })
      const fr = h('i', 'gflap.r'); Object.assign(fr.style, { left: px(cx), top: px(HL.yGate + 6) })
      gate.append(box('gh', cx - 40, HL.yGate - 4, 16, 44, 24), box('gh', cx + 24, HL.yGate - 4, 16, 44, 24), fl, fr)
      const label = h('div', 'bb.glabel', t('broker.queue.entry'))
      label.style.setProperty('--bx', px(cx + 62))
      label.style.setProperty('--by', px(HL.yGate + 18))
      land = h('i', 'hland')
      Object.assign(land.style, { left: px(cx - 10), top: px(HL.ySpawn - 10) })
      hall.append(mat, gate, label, land)
    },
    layout() {
      if (!gate) return
      const sw = scene.state.stage.clientWidth || 700
      hall.classList.toggle('narrow', sw < 560)
      const fit = sw / (FW + 40)
      home = { cs: flat ? Math.max(0.55, Math.min(1.25, fit, (Math.max(500, Math.min(600, innerWidth * 0.74)) - 80) / HL.FD)) : Math.max(0.6, Math.min(1.3, (sw / 720) * (490 / FW))), cx: 0, cy: 0 }
      cam(home)
      scene.state.lanes.forEach((L) => view.paint(L))
    },
    add(L, seq, mine, id, anim) {
      const head = scene.slowest(L)
      if (head === null || seq <= head) return
      const c = C[L.p]
      if (!c) return
      // Past the drawn part of the line nobody is made; `paint` fills the line from the front as it moves.
      if (!mine && seq - head > HALL_CAP) return
      // Already standing (the line was painted first): only yours takes the place of a plain customer.
      const had = c.people.get(seq)
      if (had !== undefined) {
        if (!mine || had.mine) return
        c.people.delete(seq)
        had.el.remove()
      }
      // Not on screen, this view is not painted: those already served go here, so the hall never grows.
      if (c.people.size > HALL_CAP + 8) for (const [old, o] of c.people) if (old <= head) { c.people.delete(old); o.el.remove() }
      view.person(c, seq, mine, id, anim)
    },
    person(c: Counter, seq: number, mine: boolean, id: string, anim: boolean) {
      const el = pawn(mine ? 'mine' : '')
      const o: Person = { el, mine, id, bd: el.children[1] as HTMLElement }
      hall.append(el)
      c.people.set(seq, o)
      if (mine) {
        o.pl = h('i', 'pl')
        o.flag = h('div', 'bb.pf')
        el.append(o.pl, o.flag)
      }
      if (!anim || scene.state.rm || scene.state.paused) return
      put(el, FW / 2, HL.ySpawn)
      if (gate?.classList.contains('shut')) o.bd.animate([{ scale: 0 }, { scale: 1 }], { duration: 260 })
      else el.animate([{ transform: T(FW / 2, HL.ySpawn) }, { transform: T(FW / 2, HL.yGate - 6), offset: 0.3 }, {}], { duration: mine ? 1000 : 640, easing: 'cubic-bezier(.4,0,.2,1)' })
    },
    paint(L) {
      const c = C[L.p]
      if (!c) return
      const { subs } = scene.state
      const narrow = hall.classList.contains('narrow')
      // Each clerk's sign: how many it still has to serve here, as the broker counts it.
      c.rows.forEach((r, i) => {
        const owe = L.owe[i] ?? null
        if (!r.classList.contains('me')) (r.lastChild as HTMLElement).textContent = owe === null ? '–' : formatNumber(owe)
        ;(r.firstChild as HTMLElement).textContent = subs[i] ?? ''
      })
      const head = scene.slowest(L)
      // A clerk the broker said nothing of: the line holds as it was, and how many wait behind is not said. Yours that
      // came in since have no place in it anyone said: said at this counter, never stood at a made-up place.
      if (head === null) {
        const unplaced = [...L.mine].filter(([seq]) => c.people.get(seq)?.mine !== true).map(([, m]) => '#' + m.id)
        c.more.classList.toggle('why', unplaced.length > 0)
        c.more.textContent = unplaced.length === 0 ? '' : t('broker.queue.unplaced', { ids: listOf(unplaced), subs: listOf(subs.filter((_, i) => L.owe[i] == null)) })
        return
      }
      c.more.classList.remove('why')
      const len = L.tail - head
      const pitch = Math.min(24, (HL.y1 - HL.y0) / Math.max(1, Math.min(len, HALL_CAP) - 1))
      // Yours always stand in the line, however far back.
      for (const [seq, m] of L.mine) if (seq > head && !c.people.has(seq)) view.person(c, seq, true, m.id, false)
      // Yours further back than the line is drawn take its last `end` places, in order: never two in one place, none on
      // a customer (the customers they stand in for are counted in "后面还有 N 位"). Yours already in those places join.
      const yours = [...c.people].filter(([seq, o]) => o.mine && seq > head).map(([seq]) => seq).sort((a, b) => a - b)
      const inLast = (n: number): number => yours.filter((s) => s - head > HALL_CAP - n).length
      let end = inLast(0)
      while (inLast(end) > end) end = inLast(end)
      const slot = new Map(yours.slice(yours.length - end).map((seq, k) => [seq, HALL_CAP - end + k]))
      for (let seq = head + 1; seq <= Math.min(L.tail, head + HALL_CAP - end); seq++) if (!c.people.has(seq)) view.person(c, seq, false, '', false)
      for (const [seq, o] of c.people) {
        if (seq <= head) { c.people.delete(seq); view.leave(c, o, o.mine && scene.words(L, seq, o.id).state === 'done'); continue }
        const i = slot.get(seq) ?? seq - head - 1
        if (!o.mine && i >= HALL_CAP - end) { c.people.delete(seq); o.el.remove(); continue }
        // Two files, like a real line: by the entry, or by the place yours were given.
        let x = c.x + ((slot.get(seq) ?? seq) % 2 ? 10 : -10)
        let y = HL.y0 + i * pitch
        if (o.at) [x, y] = o.at
        put(o.el, x, y)
        o.xy = [x, y]
        const st = scene.st(L, seq) === 0 ? 0 : 1
        if (o.st !== st) { o.st = st; o.el.dataset.s = String(st) }
      }
      // Your flags in this line, from the back, each clear of the one behind it. The one nearest the counter says how it
      // stands; the others their number (their tickets say the rest).
      const flagged = [...c.people].filter(([, o]) => o.flag !== undefined).sort(([a], [b]) => b - a)
      let room = Infinity
      flagged.forEach(([seq, o], k) => {
        const [x, y] = o.xy ?? [c.x, HL.y1]
        const front = k === flagged.length - 1
        const w = scene.words(L, seq, o.id)
        const short = w.kind === 'ahead' && w.n !== null ? t('broker.queue.flag.aheadShort', { n: w.n > 999 ? '999+' : w.n }) : w.text
        if (front) o.flag!.replaceChildren(h('b', '', narrow ? '#' + o.id : t('broker.queue.flag.yours', { id: o.id })), h('span', '', short))
        else o.flag!.replaceChildren(h('b', '', '#' + o.id))
        if (front && narrow && on()) scene.tellNote(t('broker.queue.note', { id: o.id, n: L.p + 1, words: w.text }))
        // In the aisle between this line's rope and the next line's (nobody stands there), moved toward the counter
        // when it would stand on the flag behind it; its line runs from it to its person.
        const fx = c.x - 75 - x
        const up = Math.min(0, room - y)
        o.flag!.style.setProperty('--bx', px(fx))
        o.flag!.style.setProperty('--up', px(up))
        const dx = -fx - 39
        Object.assign(o.pl!.style, { left: px(fx + 30), top: px(up - 1), width: px(Math.hypot(dx, up)), rotate: Math.atan2(-up, dx) + 'rad' })
        // The 3D floor is seen tilted: a step along it shows about half as tall.
        if (!front) room = y + up - (o.flag!.offsetHeight + 4) / (flat ? 1 : 0.47)
      })
      c.more.textContent = len > HALL_CAP ? t('broker.queue.more', { n: formatNumber(len - HALL_CAP) }) : ''
    },
    call(L, i) {
      const c = C[L.p]
      if (!c) return
      const o = c.people.get(L.cur[i]!)
      const r = c.rows[i]
      if (r) again(r, 'call')
      const k = c.clerks[i]
      if (k) hop(k.children[1] as HTMLElement, -5)
      if (!o) return
      if (!o.mine) { hop(o.bd, 9); return }
      // A clerk serves yours only when its cursor proved the read: one past it unproven just goes by.
      if (!scene.readBy(o.id, i)) return
      if (r) {
        r.classList.add('me')
        ;(r.lastChild as HTMLElement).textContent = t('broker.queue.yoursShort', { id: o.id })
        window.setTimeout(() => r.classList.remove('me'), 2000)
      }
      if (i === 0 && c.win[0] !== undefined) {
        o.at = [c.win[0], HL.yWin]
        window.setTimeout(() => { o.at = null; view.paint(L) }, 1400)
      }
    },
    forget(L, seq) {
      const o = C[L.p]?.people.get(seq)
      if (!o?.mine) return
      o.mine = false
      o.id = ''
      o.el.classList.remove('mine')
      o.flag?.remove()
      o.pl?.remove()
      o.flag = undefined
      o.pl = undefined
      if (on()) scene.tellNote('')
    },
    leave(c: Counter, o: Person, read: boolean) {
      // Only a proven read by every subscription says so; anything else just goes.
      if (o.flag) {
        if (read) o.flag.replaceChildren(h('b', '', '#' + o.id), h('span', '', t('broker.queue.flag.allRead')))
        else { o.flag.remove(); o.pl?.remove() }
        if (on()) scene.tellNote('')
      }
      if (scene.state.rm || scene.state.paused) { o.el.remove(); return }
      put(o.el, c.win[c.win.length - 1] ?? c.x, HL.yWin)
      fade(o.el, o.mine ? 1700 : 520)
    },
    send(L, id, ok, card, say) {
      const cx = FW / 2
      clearTimeout(camT)
      const h0 = home
      const lx = L === null ? cx : (C[L.p]?.x ?? cx)
      const to = flat ? { cs: h0.cs * 1.04, cx: -(lx - cx) * h0.cs * 0.12, cy: -8 } : { cs: h0.cs * 1.14, cx: -(lx - cx) * h0.cs * 0.7, cy: -14 }
      hall.style.transition = 'none'
      cam(to)
      const r = land ? scene.rel(land) : scene.rel(hall)
      cam(home)
      void hall.offsetWidth
      hall.style.transition = ''
      cam(to)
      scene.state.stage.classList.add('zoom')
      const release = (ms: number): void => { camT = window.setTimeout(() => { cam(home); scene.state.stage.classList.remove('zoom') }, ms) }
      scene.flyTo(card, r, 40, () => {
        if (L) L.lock = true
        const el = pawn('mine')
        put(el, cx, HL.ySpawn)
        hall.append(el)
        ;(el.children[1] as HTMLElement).animate([{ scale: 0.2 }, { scale: 1.25 }, { scale: 1 }], { duration: 300, easing: 'ease-out' })
        window.setTimeout(() => {
          if (ok && L) {
            gate?.classList.add('hit')
            window.setTimeout(() => gate?.classList.remove('hit'), 700)
            el.remove()
            L.lock = false
            scene.admitInto(L, id)
            release(2000)
            return
          }
          gate?.classList.add('shut')
          const d = HL.yGate + 32 - HL.ySpawn
          el.animate([{ translate: '0 0' }, { translate: '0 ' + px(d) }], { duration: 180, easing: 'cubic-bezier(.6,0,1,1)', fill: 'forwards' }).onfinish = () => {
            el.classList.add('bad')
            scene.shake(8)
            say?.()
            if (L) L.lock = false
            el.animate([{ translate: '0 ' + px(d) + ' 0' }, { translate: '0 ' + px(d + 22) + ' 16px', offset: 0.2 }, { translate: '0 0 0', offset: 0.45 }, { translate: '0 26px 0' }], { duration: 1200, fill: 'forwards' })
            fade(el, 850)
            window.setTimeout(() => gate?.classList.remove('shut'), 1500)
            release(2000)
          }
        }, 330)
      })
    },
  }
  return view
}

// --- 轨道 2D: the deck from the side. how tall a bar stands = how much reading it is still owed ----------------------
interface FlatMine { id: string; flag: HTMLElement; lead: HTMLElement; x: number; done?: boolean }
interface FlatLane { row: HTMLElement; strip: HTMLElement; view: HTMLElement; gate: HTMLElement; ramp: HTMLElement; cur: HTMLElement[]; cells: Map<number, Cell>; mine: Map<number, FlatMine> }
interface FlatTrack {
  send(L: Lane, id: string, ok: boolean, card: HTMLElement | null, say?: () => void): void
  belt(L: Lane): void
  /** Carried into a new picture after its first read was shown: no flag again. */
  quiet(L: Lane, seq: number): void
}

/** 2D: where each reading head's name starts along its lane, its head at `xs[i]` and the name `ws[i]` wide (with its
 *  margin); the track runs from `from` to `to`, its fog to `fog`. The one in front runs right of its head where it has
 *  room, the others left of theirs, each 6 px clear of the one before it and out of the fog. None runs past `to`: those
 *  before it make room, into the fog if they must, and names wider together than the track overlap alike inside it. */
export function nameLefts(xs: readonly number[], ws: readonly number[], from: number, fog: number, to: number): number[] {
  const order = xs.map((_, i) => i).sort((a, b) => xs[a]! - xs[b]!)
  const gap = Math.min(6, (to - from - ws.reduce((sum, one) => sum + one, 0)) / Math.max(1, xs.length - 1))
  const left = xs.map(() => 0)
  let right = -Infinity
  order.forEach((i, k) => {
    const runsRight = k === order.length - 1 && xs[i]! + ws[i]! <= to
    left[i] = Math.max(runsRight ? xs[i]! : xs[i]! - ws[i]!, fog, right + gap)
    right = left[i]! + ws[i]!
  })
  // From the front back: none past the right edge, each still clear of the one after it.
  let edge = to + gap
  for (const i of order.reverse()) {
    left[i] = Math.min(left[i]!, edge - gap - ws[i]!)
    edge = left[i]!
  }
  return left
}

function flatTrack(scene: QueueScene): View & FlatTrack {
  let R: FlatLane[] = []
  let n = 20, w = 0
  let lw: number[] | null = null
  const root = (): HTMLElement => scene.state.stage.querySelector('.ft') as HTMLElement
  const vis = (L: Lane): number => (L.tail - L.base) * FS + FS - w
  const view: View & FlatTrack = {
    build() {
      const { lanes, subs } = scene.state
      const el = root()
      el.replaceChildren()
      R = lanes.map((L) => {
        const fl = h('div', 'fl')
        const name = h('div', 'fn')
        const called = scene.nameOf(L)
        if (called !== null) name.append(h('small', '', t('broker.queue.partition')), document.createTextNode(called), h('em', 'hush', t('broker.queue.laneQuiet')))
        const v = h('div', 'fv')
        const strip = h('div', 'fs')
        v.append(strip, h('i', 'ffog'))
        const gate = h('div', 'fg')
        if (L.p === 0) gate.append(h('em', '', t('broker.queue.entry')))
        gate.append(h('i', 'fsh'))
        const ramp = h('div', 'fr')
        ramp.append(h('span', '', '‹'), h('span', '', '‹'), h('span', '', '‹'))
        fl.append(name, v, gate, ramp)
        el.append(fl)
        const cur = subs.map((s, i) => { const c = h('i', 'fc.s' + i); if (L.p === 0) c.append(h('span', '', s)); strip.append(c); return c })
        return { row: fl, strip, view: v, gate, ramp, cur, cells: new Map(), mine: new Map() }
      })
      lw = null
    },
    layout() {
      if (!R.length) return
      w = R[0]!.view.clientWidth
      n = Math.ceil(w / FS) + 1
      root().classList.toggle('narrow', w < 300)
      lw = null
      scene.state.lanes.forEach((L) => { view.belt(L); view.paint(L) })
    },
    belt(L) { const r = R[L.p]; if (r) r.strip.style.transform = tx(w - FS - (L.tail - L.base) * FS) },
    add(L, seq, mine, id, anim) {
      const r = R[L.p]
      if (!r) return
      const x = (seq - L.base) * FS
      // One bar per entry: yours placed where the broker says takes the plain one's place.
      r.cells.get(seq)?.el.remove()
      const el = h('i', mine ? 'fb.mine' : 'fb')
      el.style.left = px(x)
      // A ruler under the bars, every fifth one marked; never numbered (the scene's positions are its own).
      if (seq % 5 === 0) el.classList.add('tick')
      r.strip.append(el)
      r.cells.set(seq, { el, st: -1 })
      // Not on screen, this view is not painted: what scrolled out goes here, so the strip never grows.
      if (r.cells.size > n + 12) for (const [old, o] of r.cells) if (old < L.tail - n - 1) { o.el.remove(); r.cells.delete(old) }
      if (mine) { const lead = h('i', 'fd'); const fl = h('div', 'ff'); r.strip.append(lead, fl); r.mine.set(seq, { id, flag: fl, lead, x }) }
      if (anim && !scene.state.rm && !scene.state.paused) el.animate([{ translate: px(FS * 1.6) + ' 0', opacity: 0 }, {}], { duration: 240, easing: 'ease-out' })
    },
    paint(L) {
      const r = R[L.p]
      if (!r) return
      const min = L.tail - n - 1
      const fogR = vis(L) + w * 0.24 + 4
      r.row.classList.toggle('quiet', scene.quiet(L))
      r.row.classList.toggle('unanswered', !L.answered)
      for (const [seq, o] of r.cells) {
        if (seq < min) { o.el.remove(); r.cells.delete(seq); continue }
        const st = scene.st(L, seq)
        if (o.st !== st) { o.st = st; o.el.dataset.s = String(st) }
      }
      const xs = r.cur.map((c, i) => {
        const x = (Math.max(L.cur[i]!, min) - L.base) * FS + 19
        c.style.transform = tx(x)
        // A head whose backlog the broker did not give is not drawn. Its name measures nothing then: measured again on a change.
        const display = L.owe[i] == null ? 'none' : ''
        if (c.style.display !== display) { c.style.display = display; if (L.p === 0) lw = null }
        return x
      })
      if (L.p === 0 && w >= 300 && xs.length > 0) {
        // Names: inside the track, never under your flag (that sits lower); see nameLefts.
        const { subs } = scene.state
        const sp = r.cur.map((c) => c.firstChild as HTMLElement)
        xs.forEach((x, i) => {
          // Its reader behind the fog or off the left: '‹ name' with how far behind it is; new words are measured again.
          const back = x < fogR
          const text = named(subs[i] ?? '', L.owe[i] ?? null, back, scene.nameOf(L))
          if (sp[i]!.textContent !== text) { sp[i]!.textContent = text; lw = null }
          sp[i]!.classList.toggle('back', back)
        })
        if (!lw?.[0]) lw = sp.map((s) => s.offsetWidth + 10)
        // Only the drawn names take room. +1: a name shows 1 px left of where it is put (its head's -1 px margin).
        const shown = xs.flatMap((_, i) => (L.owe[i] == null ? [] : [i]))
        const lefts = nameLefts(shown.map((i) => xs[i]!), shown.map((i) => lw![i]!), vis(L) + 1, fogR, vis(L) + w)
        shown.forEach((i, k) => sp[i]!.style.setProperty('--lx', px(lefts[k]! - xs[i]!)))
      }
      // Your flags. Those behind the fog wait side by side where it ends (a lane has no room above them: the names are
      // there); those on screen are laid out from the newest back, each ending at least 6 px left of the one after it,
      // and one with no room left says only its number.
      const v = vis(L)
      const back: Array<[number, FlatMine]> = []
      const shown: Array<[number, FlatMine]> = []
      for (const [seq, m] of r.mine) {
        const words = scene.words(L, seq, m.id)
        if (words.state === 'waiting') {
          flag(m.flag, w < 300 ? '#' + m.id : t('broker.queue.flag.yours', { id: m.id }), words.text)
          // The dashed line runs back from it over as many slots as the number it says (none without one).
          const ahead = words.n === null ? 0 : Math.min(words.n, seq - min)
          m.lead.style.left = px((seq - 1 - ahead - L.base) * FS + 20)
          m.lead.style.width = px(ahead === 0 ? 0 : ahead * FS + 2)
        } else if (!m.done) {
          m.done = true
          m.lead.remove()
          m.flag.classList.add('done')
          m.flag.textContent = t('broker.queue.flag.idDone', { id: m.id, words: words.text })
          scene.afterMs(() => m.flag.remove(), 2600)
        }
        if (m.flag.isConnected) (m.x < fogR ? back : shown).push([seq, m])
        // Kept however far back it goes: until it is proven read by all, or no longer followed.
        if (words.state === 'done') r.mine.delete(seq)
      }
      const put = (m: FlatMine, left: number, behind: boolean): void => {
        m.flag.style.visibility = ''
        m.flag.style.left = px(left)
        m.flag.style.setProperty('--ax', px(m.x + 7 - left))
        m.flag.classList.toggle('back', behind)
      }
      let next = fogR
      for (const [, m] of back.sort(([a], [b]) => a - b)) {
        put(m, next, true)
        next += m.flag.offsetWidth + 6
      }
      // The room on screen starts at the view's left edge, or after the flags waiting at the fog's.
      const floor = back.length > 0 ? next : v + 2
      let edge = Infinity
      for (const [, m] of shown.sort(([a], [b]) => b - a)) {
        const from = (): number => Math.min(m.x + 16 - m.flag.offsetWidth, edge - 6 - m.flag.offsetWidth)
        let left = from()
        if (left < floor) {
          m.flag.replaceChildren(h('b', '', '#' + m.id))
          left = from()
        }
        // No room even for its number: it goes unflagged here (its ticket says where it is), and so do older ones.
        if (left < floor) { m.flag.style.visibility = 'hidden'; edge = floor; continue }
        put(m, left, false)
        edge = left
      }
    },
    call(L, i) { const c = R[L.p]?.cur[i]; if (c) again(c, 'read') },
    quiet(L, seq) {
      const m = R[L.p]?.mine.get(seq)
      if (m) { m.done = true; m.flag.remove(); m.lead.remove() }
    },
    forget(L, seq) {
      const r = R[L.p]
      const m = r?.mine.get(seq)
      if (!r || !m) return
      m.flag.remove()
      m.lead.remove()
      r.mine.delete(seq)
      r.cells.get(seq)?.el.classList.remove('mine')
    },
    send(L, id, ok, card, say) {
      const r = R[L.p]
      if (!r) { card?.remove(); return }
      const q = scene.rel(r.ramp)
      const IN = 42 + 14 + FS, HIT = 42 + 14 - 13
      scene.flyTo(card, { x: q.x, y: q.y + 14, w: 20 }, 0, () => {
        L.lock = true
        const el = h('i', 'fb.mine.fx')
        r.ramp.append(el)
        el.animate([{ translate: '0 -52px' }, { translate: '0 0' }], { duration: 220, easing: 'cubic-bezier(.5,0,1,.7)' }).onfinish = () => {
          el.animate([{ scale: '1.3 .55' }, { scale: '1 1' }], { duration: 240, easing: 'cubic-bezier(.3,1.5,.5,1)' })
          el.style.transformOrigin = '50% 100%'
          if (!ok) r.gate.classList.add('shut')
          window.setTimeout(() => {
            if (ok) {
              r.gate.classList.add('hit')
              window.setTimeout(() => r.gate.classList.remove('hit'), 420)
              el.animate([{ translate: '0 0' }, { translate: px(-IN) + ' 0' }], { duration: 340, easing: 'cubic-bezier(.6,0,.2,1)', fill: 'forwards' }).onfinish = () => {
                el.remove()
                L.lock = false
                scene.admitInto(L, id)
              }
              return
            }
            el.animate([{ translate: '0 0' }, { translate: px(-HIT) + ' 0' }], { duration: 160, easing: 'cubic-bezier(.6,0,1,1)', fill: 'forwards' }).onfinish = () => {
              el.classList.add('bad')
              scene.shake(7)
              say?.()
              el.animate([{ translate: px(-HIT) + ' 0', rotate: '0deg' }, { translate: '-6px -22px', rotate: '60deg', offset: 0.4 }, { translate: '30px 0', rotate: '150deg', opacity: 1, offset: 0.75 }, { translate: '52px 0', rotate: '180deg', opacity: 0 }], { duration: 820, fill: 'forwards' }).onfinish = () => el.remove()
              window.setTimeout(() => { r.gate.classList.remove('shut'); L.lock = false }, 1700)
            }
          }, 230)
        }
      })
    },
  }
  return view
}
