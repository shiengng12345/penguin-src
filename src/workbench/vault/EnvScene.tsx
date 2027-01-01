// Settings › 连接与凭据: the path a request takes from this computer, through the network check, to the systems, drawn
// for the one environment the owner points at below (正在看 <site> / <env>). Jenkins, Grafana and SLS are one for
// everyone; Vault and Argo CD are that environment's, each by its direct line, through the 平台 node, or both, with how
// many operations go each way (Rust's count: PlatformRoute). It stays at the top while the page scrolls (smaller, with
// only what changes by environment), so a switch flipped further down is seen re-routed here.
// The Broker's scene is RouteScene; this one is this page's alone.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { Eye, Globe, Laptop, ShieldCheck, ShieldX } from 'lucide-react'

import { FOCUS, StatusPill, Tag, Tile, Wire, pinnedIn, usePinned, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { envDotColour } from '../sites/envColour'
import { useNetworkStatus } from '../ai/network'
import type { PlatformLink } from '../sites/sitesApi'
import type { SystemCapabilities } from './opsApi'
import { tn } from '../lib/i18n'
import { o } from './ops.strings'
import { linkName } from './PlatformCard'
import { countOf } from './PlatformRoute'
import type { SaseLink } from './RouteScene'
import './platform.css'

/** How something stands, in a few words (`live`: connected right now). */
export interface SceneState { tone: LayerTone; word: string; live: boolean }
/** One system at the far end. `way`: it is the place's own (Vault, Argo CD), two of them one after the other: whether
 *  its direct connection is saved there, and what Rust says of its operations (null: not asked, the place cannot go
 *  through the platform). */
/** `way.stopped`: its platform part stopped because the token did (Rust's `stopped` for the place). */
export interface SceneSystem { key: string; icon: ReactNode; tone: LayerTone; name: string; state: SceneState; way?: { direct: boolean; caps: SystemCapabilities | null; stopped: boolean } }

export interface EnvSceneProps {
  link: SaseLink
  /** The environment looked at (null: there is none yet); `viewOnly`: 平台只给看 there. */
  place: { site: string; env: string; link: PlatformLink | null; viewOnly: boolean } | null
  /** The 平台 node: how its card says it stands; `saved`: an address and a token are saved. */
  hub: { tone: LayerTone; word: string; saved: boolean }
  systems: readonly SceneSystem[]
  /** The 平台 node pressed: the page brings its card into view. */
  onHub(): void
  testId: string
}

type LineTone = 'ok' | 'info' | 'bad' | 'warn' | 'ghost' | 'off'
/** The sizes of the systems' column, at rest and pinned: a row, the gap between two, the 平台 node. */
const REST = { row: 36, gap: 10, hub: 42 }
const PINNED = { row: 32, gap: 12, hub: 34 }
/** How far from a row's middle its two lines come in. With the rows this far apart a line's words clear the 平台 node
 *  between them, also in a narrow card, where they sit over and under it and it is a finger (44px) tall. */
const LANE = 9
/** Where the lines leave the network's side, and where the 平台 node's lines turn to their rows. */
const TRUNK = 12
const TURN = 14
/** The gap under the scene (its `mb-4`). */
const BELOW = 16

const lineOf = (state: SceneState): LineTone => (state.live ? 'ok' : state.tone === 'bad' ? 'bad' : state.tone === 'warn' ? 'warn' : 'off')
const INK: Record<LineTone, string> = { ok: 'text-[var(--pg-ly-ok-ink)]', info: 'text-[var(--pg-ly-info)]', bad: 'text-destructive', warn: 'text-[var(--pg-ly-warn-ink)]', ghost: 'text-muted-foreground', off: 'text-muted-foreground' }

/** One straight piece of a line. It flows while it carries something and the network check lets it (`live`). */
function Line(props: { dir: 'h' | 'v'; tone: LineTone; live: boolean; style: CSSProperties; id?: string }): ReactElement {
  return <i aria-hidden="true" className="pg-es-ln" data-dir={props.dir} data-tone={props.tone === 'off' ? undefined : props.tone} data-live={props.live && (props.tone === 'ok' || props.tone === 'info') ? '' : undefined} data-line={props.id} style={props.style} />
}

export function EnvScene(props: EnvSceneProps): ReactElement {
  const { link, place, hub, testId } = props
  const net = useNetworkStatus()
  const open = link === 'open' || link === 'partial'

  // Pinned, it gives up the height it can: the rows below keep most of the window. The height given up stays reserved
  // under it, so nothing on the page moves as it shrinks.
  const box = useRef<HTMLDivElement | null>(null)
  const pin = usePinned<HTMLDivElement>()
  const held = useCallback((bar: HTMLDivElement | null) => { box.current = bar; return pin(bar) }, [pin])
  const [stuck, setStuck] = useState(false)
  useEffect(() => {
    const bar = box.current
    const page = bar && pinnedIn(bar)
    if (!bar || !page) return
    const sync = (): void => setStuck(page.scrollTop > 0 && bar.getBoundingClientRect().top - page.getBoundingClientRect().top <= (parseFloat(getComputedStyle(page).paddingTop) || 0) + 1)
    sync()
    page.addEventListener('scroll', sync, { passive: true })
    return () => page.removeEventListener('scroll', sync)
  }, [])
  const full = useRef(0)
  const pinned = useRef(stuck)
  pinned.current = stuck
  // Pinned, what it gave up is reserved under it; at rest its height is the one to give up from.
  const reserve = useCallback((bar: HTMLDivElement): void => {
    if (pinned.current) bar.style.marginBottom = `${BELOW + full.current - bar.offsetHeight}px` // i18n-ignore: a length, not words
    else { bar.style.marginBottom = ''; full.current = bar.offsetHeight }
  }, [])
  useLayoutEffect(() => { if (box.current) reserve(box.current) })
  // What pins under it (the places' head) is told its height. While it folds or grows (platform.css) every step is
  // measured: the reserve follows it, so nothing below moves, and the height at rest is the one it settled at.
  useEffect(() => {
    const bar = box.current
    const page = bar?.parentElement
    if (!bar || !page || typeof ResizeObserver === 'undefined') return
    const measure = (): void => { page.style.setProperty('--pg-creds-scene', `${bar.offsetHeight}px`); reserve(bar) } // i18n-ignore: a length, not words
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(bar)
    return () => { watch.disconnect(); page.style.removeProperty('--pg-creds-scene') }
  }, [])

  const size = stuck ? PINNED : REST
  // Pinned, the systems that are one for everyone fold away (and fade) and the place's two move up: every row, line
  // and the 平台 node slide to their new places (platform.css), nothing snaps.
  const systems = props.systems
  let at = 0
  const rows = systems.map((system) => {
    const shown = !stuck || system.way !== undefined
    const gap = shown && at > 0 ? size.gap : 0
    const top = at + gap
    at = top + (shown ? size.row : 0)
    return { shown, gap, top }
  })
  // A folded row's middle is where it folded to: its fading line stays inside the card.
  const y = (index: number): number => rows[index]!.top + (rows[index]!.shown ? size.row / 2 : 0)
  // The place's two systems are one after the other: the 平台 node sits between their rows, the first one's direct
  // line passing over it and the second one's under it.
  const first = systems.findIndex((system) => system.way)
  const mid = (y(first) + y(first + 1)) / 2
  const lanes = systems.map((system, index) => (!system.way ? y(index) : index === first ? y(index) - LANE : y(index) + LANE))
  const drawn = lanes.filter((_, index) => rows[index]!.shown)
  // What has stopped is Rust's `stopped` alone: an operation only waiting (the token not read yet) is no stop.
  const stoppedOf = (way: NonNullable<SceneSystem['way']>): number => (way.stopped && way.caps ? countOf(way.caps, 'stopped') : 0)
  const through = systems.filter((system) => system.way?.caps?.route === 'platform').map((system) => system.way!)
  const feed: LineTone = through.some((way) => countOf(way.caps!, 'platform') > 0) ? 'info' : through.some((way) => stoppedOf(way) > 0) ? 'bad' : 'ghost'
  const trunk: LineTone = open ? 'ok' : 'off'

  return (
    <div ref={held} className={cn('pg-ly-sheet @container sticky top-0 z-20 mb-4 px-[18px] pt-2.5 max-md:px-3', stuck ? 'pb-2.5' : 'pb-4')} data-testid={testId} data-link={link} data-stuck={stuck ? '' : undefined}>
      {place && (
        <div className="mb-1 flex min-h-[26px] flex-wrap items-center gap-x-2 gap-y-1" data-testid={`${testId}-place`}>
          <span className="text-xs text-muted-foreground">{o('creds.scene_looking')}</span>
          <b className="inline-flex items-center gap-1.5 text-[13.5px] font-semibold">{place.site}<span className="font-normal text-[var(--pg-ink-3)]"> / </span><span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={{ backgroundColor: envDotColour(place.env) }} />{place.env}</b>
          {hub.saved && (place.link
            ? <Tag tone="info" className="gap-1 font-mono font-medium [&>svg]:h-[11px] [&>svg]:w-[11px]"><Globe aria-hidden="true" />{linkName(place.link)}</Tag>
            : <Tag>{o('creds.plat_not_linked')}</Tag>)}
          {place.viewOnly && <StatusPill tone="info" icon={<Eye />} testId={`${testId}-view-only`}>{o('creds.plat_view_only')}</StatusPill>}
          {!stuck && <span className="ml-auto text-xs text-muted-foreground max-md:hidden">{o('creds.scene_hint')}</span>}
        </div>
      )}
      <div className="grid grid-cols-[auto_minmax(12.5rem,1fr)_auto] items-start">
        <div className="pg-es-move flex h-12 items-center" style={{ marginTop: mid - 24 }}>
          {/* As the card narrows: the computer's words go first, then the computer, then the network's words (its colour
              still says it). The network and the systems stay. */}
          <span aria-hidden="true" className={cn('hidden shrink-0 place-items-center rounded-card border border-solid border-border text-muted-foreground @[40rem]:grid', stuck ? 'h-[34px] w-[34px]' : 'h-11 w-11')} data-testid={`${testId}-computer`}><Laptop className="h-5 w-5" /></span>
          <div className="ml-2.5 hidden @[46rem]:block"><div className="text-sm font-semibold">{o('creds.scene_computer')}</div><div className="text-xs text-muted-foreground">{o('creds.scene_local')}</div></div>
          <Wire live={open} className="mx-2 hidden w-4 flex-none @[40rem]:block @[46rem]:mx-2.5 @[46rem]:w-10" />
          <span aria-hidden="true" className={cn('grid shrink-0 place-items-center rounded-card text-white', stuck ? 'h-[34px] w-[34px]' : 'h-11 w-11', open ? (link === 'partial' ? 'bg-[var(--pg-wait)]' : 'bg-[var(--pg-ok)]') : link === 'blocked' ? 'pg-ly-shake bg-[var(--pg-err)]' : 'bg-[var(--pg-off)]')}>
            {link === 'blocked' ? <ShieldX className="h-[22px] w-[22px]" /> : <ShieldCheck className="h-[22px] w-[22px]" />}
          </span>
          <div className="ml-2.5 mr-2 hidden @[36rem]:block">
            <div className="text-sm font-semibold">{o('creds.scene_network')}</div>
            <div className={cn('whitespace-nowrap text-xs', link === 'open' ? 'text-[var(--pg-ly-ok-ink)]' : link === 'partial' ? 'text-warning' : link === 'blocked' ? 'text-destructive' : 'text-muted-foreground')} data-testid={`${testId}-sase`}>{o(`creds.scene_sase_${link}`, { up: net?.up ?? 0, total: net?.total ?? 0 })}</div>
          </div>
        </div>

        <div className="relative self-stretch" data-testid={`${testId}-lines`}>
          <Line dir="h" tone={trunk} live={open} id="trunk" style={{ left: 0, width: TRUNK, top: mid }} />
          <Line dir="v" tone={trunk} live={open} style={{ left: TRUNK, top: Math.min(...drawn, mid), height: Math.max(...drawn, mid) - Math.min(...drawn, mid) }} />
          {systems.map((system, index) => {
            const way = system.way
            // Its own line: for a place's system the direct connection, dotted where none is saved.
            const tone = way && !way.direct ? 'ghost' : lineOf(system.state)
            const direct = way?.caps ? countOf(way.caps, 'direct') : 0
            const word = !way ? null : !way.direct ? (place?.link ? o('creds.no_direct') : null) : !way.caps ? o('creds.route_direct') : direct > 0 ? o('creds.scene_direct_n', { n: direct }) : null
            return (
              <span key={system.key}>
                <Line dir="h" tone={tone} live={open} id={system.key} style={{ left: TRUNK, right: 0, top: lanes[index], opacity: rows[index]!.shown ? undefined : 0 }} />
                {word !== null && <span className={cn('pg-es-lab', INK[tone])} style={{ left: '50%', top: lanes[index] }} data-testid={`${testId}-${system.key}-direct`}>{word}</span>}
              </span>
            )
          })}
          <div className="absolute inset-0 flex items-start">
            <span className="relative shrink-0 self-stretch" style={{ width: TRUNK + TURN }}>
              {hub.saved && <Line dir="h" tone={feed} live={open} id="feed" style={{ left: TRUNK, right: 0, top: mid }} />}
            </span>
            {/* Centred between the two rows whatever its height: a narrow window makes every button a finger tall. */}
            <span className="pg-es-move flex min-w-0 items-center" style={{ height: mid * 2 }}>
              <button type="button" onClick={props.onHub} data-testid={`${testId}-hub`} data-saved={hub.saved ? '' : undefined} style={{ height: size.hub }}
                className={cn(FOCUS, 'pg-es-move pg-ly-press relative z-[1] flex min-w-0 items-center gap-2 rounded-control border bg-[var(--pg-ly-sheet)] pl-1.5 pr-3 text-left transition-colors',
                  !hub.saved ? 'border-dashed border-border text-muted-foreground' : hub.tone === 'bad' ? 'border-destructive/50' : feed === 'info' ? 'border-[var(--pg-ly-info)]' : 'border-border hover:border-[var(--pg-ink-3)]')}>
                <span aria-hidden="true" className={cn('grid shrink-0 place-items-center rounded-control [&>svg]:h-4 [&>svg]:w-4', stuck ? 'h-6 w-6' : 'h-[30px] w-[30px]', !hub.saved ? 'bg-[var(--pg-ly-well)]' : hub.tone === 'bad' ? 'bg-destructive text-white' : 'bg-[var(--pg-ly-well)] text-foreground')}><Globe /></span>
                <span className="min-w-0">
                  <span className="block whitespace-nowrap text-[13px] font-semibold leading-tight">{o('creds.plat_name')}</span>
                  <span className={cn('block truncate text-[11px] leading-tight', !hub.saved ? '' : hub.tone === 'ok' ? 'text-[var(--pg-ly-ok-ink)]' : hub.tone === 'bad' ? 'text-destructive' : hub.tone === 'warn' ? 'text-[var(--pg-ly-warn-ink)]' : 'text-muted-foreground')} title={hub.word}>{hub.word}</span>
                </span>
              </button>
            </span>
            <span className="relative min-w-[4.5rem] flex-1 self-stretch">
              {systems.map((system, index) => {
                const caps = system.way?.caps
                // The 平台 node's line to a place's system: taken, stopped, or (linked, going direct) only possible.
                if (!system.way || !place?.link) return null
                const on = caps?.route === 'platform'
                const stopped = on ? stoppedOf(system.way) : 0
                const tone: LineTone = !on ? 'ghost' : stopped > 0 ? 'bad' : countOf(caps, 'platform') > 0 ? 'info' : 'ghost'
                const out = index === first ? mid - 5 : mid + 5
                const into = index === first ? y(index) + LANE : y(index) - LANE
                return (
                  <span key={system.key}>
                    <Line dir="h" tone={tone} live={open} style={{ left: 0, width: TURN, top: out }} />
                    <Line dir="v" tone={tone} live={open} style={{ left: TURN, top: Math.min(out, into), height: Math.abs(out - into) }} />
                    <Line dir="h" tone={tone} live={open} id={`${system.key}-platform`} style={{ left: TURN, right: 0, top: into }} />
                    {on && <span className={cn('pg-es-lab', INK[tone])} style={{ left: `calc(50% + ${TURN / 2}px)`, top: into }} data-testid={`${testId}-${system.key}-platform`}>{stopped > 0 ? tn('ops.creds.route_n_stopped', stopped) : o('creds.scene_platform_n', { n: countOf(caps, 'platform') })}</span>}
                  </span>
                )
              })}
            </span>
          </div>
        </div>

        <div className="flex min-w-[214px] flex-col">
          {systems.map((system, index) => {
            // No direct connection and the platform reaches it: that is how it is connected, or what has stopped.
            const through = system.way !== undefined && !system.way.direct && system.way.caps?.route === 'platform'
            const stopped = through && system.way!.stopped
            const { shown, gap } = rows[index]!
            return (
              <div key={system.key} inert={!shown} aria-hidden={shown ? undefined : true} data-folded={shown ? undefined : ''}
                className={cn('pg-es-move flex items-center gap-2 overflow-hidden rounded-control border-[var(--pg-ly-line)] bg-[var(--pg-ly-sheet)] pl-1.5 pr-2', shown ? 'border' : 'border-x border-y-0 opacity-0')}
                style={{ height: shown ? size.row : 0, marginTop: gap }} data-testid={`${testId}-${system.key}`}>
                <Tile icon={system.icon} tone={system.tone} size="sm" className="bg-card" />
                <span className="flex-1 whitespace-nowrap text-sm font-semibold">{system.name}</span>
                {stopped
                  ? <StatusPill tone="bad" dot className="min-w-0 shrink"><span className="truncate">{o('creds.route_col_stopped')}</span></StatusPill>
                  : through
                  ? <StatusPill tone="info" icon={<Globe />} className="min-w-0 shrink"><span className="truncate">{o('creds.route_platform')}</span></StatusPill>
                  : <StatusPill tone={system.state.tone} live={system.state.live} className="min-w-0 shrink"><span className="truncate">{system.state.word}</span></StatusPill>}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
