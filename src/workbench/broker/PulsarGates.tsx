// The Add Pulsar stage as approved (pulsar-connect-v1): the typed Pulsar is a block on Penguin's pad, a test drives it
// through five gates, each opened or shut by the real answer from Rust (pulsarCheck), and the deck wakes with the
// tenants that were really found. The block, the deck's blocks and the bounces are drawn here; the words come from i18n.
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'

import { t } from '../lib/i18n'
import { GATES, stageWords, THROUGH, verdictOf, type DraftCheck, type GateKey } from './pulsarCheck'
import type { PulsarHost } from './pulsarPaste'

const GX = (i: number): number => 120 + i * 80
const LANES = [16, 76, 136]
// No Web Animations (a test DOM) is drawn as reduced motion: every step at once.
const reduced = (): boolean => typeof Element.prototype.animate !== 'function' || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

function cell(cls: string): HTMLElement {
  const block = document.createElement('b')
  block.className = `pc-c ${cls}`.trim()
  block.innerHTML = '<i class="t"></i><i class="f"></i><i class="s"></i>'
  return block
}

export interface PulsarGatesProps {
  host: PulsarHost | null
  hasToken: boolean
  /** What the deck's label says: the name (or host) and the bound place. */
  plate: { name: string; tags: string[] } | null
  idle: string
  /** What each of the five gates will look at, worded (shown beside a wide stage before an answer). */
  plan: string[]
  /** A test is running: the block waits at the first gate. */
  running: boolean
  /** The real answer; a new object starts the drive through the gates. */
  result: DraftCheck | null
  failed: string | null
  /** The Pulsar was added: the stage zooms into the deck on the way in. */
  leaving: boolean
  /** The drive through the gates has ended and the answer is shown. */
  onSettled?: () => void
}

type Mark = '' | 'now' | 'ok' | 'warn' | 'skip' | 'bad'

export function PulsarGates(props: PulsarGatesProps): ReactElement {
  const stage = useRef<HTMLDivElement>(null)
  const world = useRef<HTMLDivElement>(null)
  const probe = useRef<HTMLElement | null>(null)
  const run = useRef(0)
  const zoom = useRef(1)
  const fitNow = useRef<() => void>(() => undefined)
  const settled = useRef(props.onSettled)
  settled.current = props.onSettled
  const [marks, setMarks] = useState<Mark[]>(['', '', '', '', ''])
  const [lines, setLines] = useState<string[]>(['', '', '', '', ''])
  const [reasons, setReasons] = useState<Array<string | undefined>>([])
  const [shown, setShown] = useState<DraftCheck | null>(null)
  const [alive, setAlive] = useState(false)

  // Scale the world to the stage: wide stages draw it larger, narrow ones crop the runway's empty start.
  useLayoutEffect(() => {
    const el = stage.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const fit = (): void => {
      const w = el.clientWidth
      const scale = w >= 1000 ? Math.min(1.32, w / 820) : w > 640 ? Math.min(1.08, w / 880) : Math.min(1, w / 760)
      world.current?.style.setProperty('--cs', String(scale * zoom.current))
    }
    fitNow.current = fit
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(el)
    return () => watch.disconnect()
  }, [])

  // Added: the world zooms into the deck (its transform eases over 0.9 s) while the page goes in.
  useEffect(() => {
    zoom.current = props.leaving ? 1.5 : 1
    fitNow.current()
  }, [props.leaving])

  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, reduced() ? 0 : ms))
  // i18n-ignore: CSS lengths and catalog keys
  const go = (x: number): void => { probe.current?.style.setProperty('--x', `${x - 30}px`) }

  function clearCells(): void {
    world.current?.querySelectorAll('.pc-c').forEach((c) => c.remove())
    probe.current = null
  }

  function placeProbe(): void {
    if (props.host === null || world.current === null) return
    if (probe.current === null) {
      const block = cell(props.hasToken ? 'mine' : '')
      block.style.left = '30px'
      world.current.append(block)
      probe.current = block
      if (!reduced()) block.animate([{ translate: '0 0 60px' }, { translate: '0 0 0' }], { duration: 240, easing: 'cubic-bezier(.5,0,1,.7)' })
    }
    probe.current.classList.toggle('mine', props.hasToken)
  }

  // Anything typed resets the stage; a running test sends the block to wait at the first gate. Only a cleared answer
  // stops a drive under way (every change clears it first), so `running` ending beside the answer never does.
  useEffect(() => {
    if (props.result !== null) return
    run.current += 1
    clearCells()
    setMarks(['', '', '', '', ''])
    setLines(['', '', '', '', ''])
    setReasons([])
    setShown(null)
    setAlive(false)
    placeProbe()
    if (props.running && probe.current !== null) {
      setMarks(['now', '', '', '', ''])
      go(GX(0) - 30)
      probe.current.classList.add('wait')
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.host?.host, props.host?.port, props.host?.tls, props.hasToken, props.running, props.result])

  // The real answer drives the block, gate by gate.
  useEffect(() => {
    const check = props.result
    if (check === null) return
    const mine = run.current
    void (async () => {
      placeProbe()
      probe.current?.classList.remove('wait')
      const next: Mark[] = ['', '', '', '', '']
      const words = ['', '', '', '', '']
      // The broker's own words for an admin gate it refused: the step's tooltip, never its line.
      setReasons(check.stages.map((step) => (step.key === 'tenants' && step.state !== 'ok' ? step.detail : undefined)))
      let crashed = false
      for (const [i, step] of check.stages.entries()) {
        const bad = step.state === 'bad'
        next[i] = 'now'
        setMarks([...next])
        go(GX(i) - (bad ? -9 : 30))
        await wait(bad ? 380 : 480)
        if (run.current !== mine) return
        next[i] = step.state
        words[i] = stageWords(step, check)
        setMarks([...next])
        setLines([...words])
        if (bad) { crash(GX(i) + 9); crashed = true; break }
        if (step.state === 'warn') probe.current?.classList.add('ro')
        go(GX(i) + 30)
        await wait(260)
        if (run.current !== mine) return
      }
      if (THROUGH.has(check.outcome)) {
        // It joins the middle lane's queue, after that tenant's blocks (clear of the lane's name).
        const parked = 520 + laneCount(lanes(check)[1]) * 26
        go(parked)
        await wait(420)
        if (run.current !== mine) return
        ring(parked + 10)
        wake(check)
      }
      setShown(check)
      settled.current?.()
      // Thrown back: once it has bounced off, a fresh block drops onto the pad, ready for another try.
      if (crashed) {
        await wait(1500)
        if (run.current === mine) placeProbe()
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.result])

  function ring(x: number): void {
    const el = world.current?.querySelector<HTMLElement>('.pc-ring')
    if (el == null || reduced()) return
    // i18n-ignore: CSS lengths and catalog keys
    el.style.left = `${x}px`
    el.animate([{ scale: '.2', opacity: .9 }, { scale: '2.4', opacity: 0 }], { duration: 650, easing: 'cubic-bezier(.2,.7,.3,1)' })
  }

  function wake(check: DraftCheck): void {
    setAlive(true)
    lanes(check).forEach((tenant, lane) => {
      const count = laneCount(tenant, lane)
      for (let k = 0; k < count; k += 1) {
        const block = cell('')
        // i18n-ignore: CSS lengths and catalog keys
        block.style.top = `${LANES[lane]! + 5}px`
        // i18n-ignore: CSS lengths and catalog keys
        block.style.setProperty('--x', `${520 + k * 26}px`)
        if ((k + lane) % 3 === 0) block.dataset.s = '1'
        world.current?.append(block)
        if (!reduced()) block.animate([{ scale: '1 1 0' }, { scale: '1 1 1' }], { duration: 420, delay: lane * 90 + k * 60, easing: 'cubic-bezier(.3,1.5,.5,1)', fill: 'backwards' })
      }
    })
  }

  // A shut gate throws the block back off the runway: a hit, a bounce on the deck, and off the edge. On a narrow
  // stage the throw is shorter, so the bounce stays in view.
  function crash(x: number): void {
    const el = probe.current
    probe.current = null
    if (el === null) return
    el.classList.add('bad')
    if (!reduced()) {
      stage.current?.animate([{ translate: '0 0' }, { translate: '0 14px' }, { translate: '0 -9px' }, { translate: '0 5px' }, { translate: '0 -2px' }, { translate: '0 0' }], { duration: 560, easing: 'ease-out' })
    }
    // i18n-ignore: CSS lengths and catalog keys
    if (reduced()) { el.style.setProperty('--x', `${x - 96}px`); return }
    const k = Math.min(1, (stage.current?.clientWidth ?? 760) / 760)
    // i18n-ignore: CSS lengths and catalog keys
    const at = (dx: number, dy: number, dz: number): string => `${Math.round(dx * k)}px ${dy}px ${dz}px`
    el.style.transition = 'none'
    // i18n-ignore: CSS lengths and catalog keys
    el.style.left = `${x}px`
    el.style.setProperty('--x', '0px')
    el.animate([
      { translate: at(0, 0, 0), rotate: '0 0 1 0deg', scale: '1 1 1' },
      { translate: at(-80, 46, 110), rotate: '0 0 1 -170deg', scale: '1.25 1.25 1.25', offset: .3 },
      { translate: at(-130, 80, 0), rotate: '0 0 1 -300deg', scale: '1.1 1.1 1.1', offset: .55 },
      { translate: at(-160, 104, 46), rotate: '0 0 1 -380deg', scale: '1 1 1', offset: .72 },
      { translate: at(-210, 190, -40), rotate: '0 0 1 -520deg', scale: '.1 .1 .1' },
    ], { duration: 1500, easing: 'cubic-bezier(.2,.6,.5,1)', fill: 'forwards' }).onfinish = () => el.remove()
  }

  const verdict = shown === null ? null : verdictOf(shown)
  // From the press until the answer is shown, through the whole drive: testing.
  const driving = props.result !== null && shown === null
  const idle = props.failed !== null ? t('broker.connect.testFailed', { reason: props.failed }) : props.running || driving ? t('broker.connect.testing') : props.idle
  const ready = props.host !== null && !props.running && props.result === null
  const shownLanes = shown === null ? [] : lanes(shown)
  // The found list in the deck's order: the first three are the lanes on it.
  const found = shown === null ? [] : byNamespaces(shown.tenants)
  const foundShown = alive && found.length > 0
  return (
    <section className="pc-show" aria-label={t('broker.connect.stageLabel')} data-testid="pulsar-check">
      <div ref={stage} className={`pc-stage${alive ? ' alive' : ' asleep'}${ready ? ' ready' : ''}${props.leaving ? ' going' : ''}`}>
        <div className="pc-verdict" data-v={verdict?.tone ?? 'idle'} role="status" data-testid="pulsar-verdict">
          <b>{verdict?.big ?? idle}</b><span>{verdict?.small ?? ''}</span>
        </div>
        {/* Drawn for the eye only: the steps under the stage say the same in words. */}
        <div className="pc-world" ref={world} aria-hidden="true">
          <div className="pc-gshadow" /><div className="pc-plate way" /><div className="pc-plate dk" />
          <div className="pc-skf way" /><div className="pc-skf dk" /><div className="pc-skr" />
          <div className="pc-chan main" /><div className="pc-chan side" style={{ top: LANES[0] }} /><div className="pc-chan side" style={{ top: LANES[2] }} />
          <div className={`pc-pad${props.host !== null ? ' on' : ''}`} />
          <div className="pc-bb pc-from">{t('broker.connect.from')}</div>
          {[72, 88].map((x) => <span key={x} className="pc-chev" style={{ left: x }}>›</span>)}
          {GATES.map((gate, i) => (
            <div key={gate} className={`pc-gate ${marks[i]}`} style={{ left: GX(i) }} data-testid={`pulsar-gate-${gate}`} data-state={marks[i]}>
              <i className="sill" /><i className="post a" /><i className="post b" /><i className="shutter" />
              <div className="pc-bb pc-gl">{t(`broker.connect.gs.${gate}` as 'broker.connect.gs.host')}</div>
            </div>
          ))}
          {shownLanes.map((tenant, lane) => (
            <div key={tenant.name} className="pc-bb pc-tl" style={{ ['--bx' as string]: '650px', ['--by' as string]: `${LANES[lane]! + 19}px` }}>
              {tenant.name}
              <small>{tenant.namespaces === null ? '' : t('broker.connect.namespaces', { count: tenant.namespaces })}</small>
            </div>
          ))}
          <i className="pc-ring" />
          {props.plate !== null && (
            <div className="pc-bb pc-plate-name" data-testid="pulsar-plate">{props.plate.name}{props.plate.tags.map((tag) => <em key={tag}>{tag}</em>)}</div>
          )}
        </div>
        <div className="pc-fog" aria-hidden="true" />
      </div>
      {/* Until an answer is shown, a test that could not run included: what the next one checks. */}
      {shown === null && (
        <div className="pc-panel pc-plan" data-testid="pulsar-plan">
          <h3>{t('broker.connect.planTitle')}</h3>
          <ol>{GATES.map((gate, i) => (
            <li key={gate}><b>{t(`broker.connect.gs.${gate}` as 'broker.connect.gs.host')}</b><span>{props.plan[i]}</span></li>
          ))}</ol>
        </div>
      )}
      {foundShown && (
        <div className="pc-panel pc-found" data-testid="pulsar-found">
          <h3>{t('broker.connect.found')}</h3>
          <ul>{found.map((tenant, i) => (
            <li key={tenant.name} className={i < 3 ? 'on' : ''}><b>{tenant.name}</b><span>{tenant.namespaces === null ? t('broker.connect.namespacesUnknown') : t('broker.connect.namespaces', { count: tenant.namespaces })}</span></li>
          ))}</ul>
        </div>
      )}
      <ol className="pc-steps" data-testid="pulsar-steps">
        {GATES.map((gate: GateKey, i) => (
          <li key={gate} className={marks[i]}>
            <b>{t(`broker.connect.g.${gate}` as 'broker.connect.g.host')}</b>
            <p title={reasons[i]}>{lines[i] || (marks[i] === '' ? t(`broker.connect.gw.${gate}` as 'broker.connect.gw.host') : '')}</p>
          </li>
        ))}
      </ol>
      {verdict?.fix != null && (
        // Beside the headline on a wide stage, unless the tenants found are there.
        <p className={`pc-fix${verdict.tone === 'ro' ? ' ro' : ''}${foundShown ? '' : ' side'}`} role="alert" data-testid="pulsar-fix"><b>{verdict.fix.title}</b>{verdict.fix.text}</p>
      )}
    </section>
  )
}

/** A lane's blocks: one per namespace, at most five (four in the middle lane, where the tested block parks). */
function laneCount(tenant: DraftCheck['tenants'][number] | undefined, lane = 1): number {
  return tenant === undefined ? 0 : Math.min(lane === 1 ? 4 : 5, Math.max(1, tenant.namespaces ?? 1))
}

/** Tenants with the most namespaces first (a stable sort keeps the broker's order among equals). */
const byNamespaces = (tenants: DraftCheck['tenants']): DraftCheck['tenants'] => [...tenants].sort((a, b) => (b.namespaces ?? 0) - (a.namespaces ?? 0))

/** The deck's three lanes: the tenants with the most namespaces. */
function lanes(check: DraftCheck): DraftCheck['tenants'] {
  return byNamespaces(check.tenants).slice(0, 3)
}
