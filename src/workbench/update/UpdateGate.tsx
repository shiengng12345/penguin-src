// 强制更新's gate (docs/upgrade/force-update-plan-2026-11-30.md; mock approved 2026-11-30: update-gate-mock.html).
// The outermost wrapper of the window (main.tsx, before the Lark sign-in and SASE): on a cold start that is gated the
// app is never mounted; found mid-use, the app stays mounted, inert, under the gate, so what it already sent goes on.
// It depends on nothing of the business: the controller (src/lib/update-gate), the updater plugin, the page kit's
// buttons and its own CSS (update-gate.css); its own error boundary keeps a broken page from hiding the way out.
// Same family as the SASE and Lark sign-in gates: 560 px column, 150 px penguin, 32 px title, 17 px lead, 15 px card,
// 44 px buttons, motion B「活泼」(components/page/motion.css; reduced motion: nothing moves).
import { Component, useEffect, useState, type ErrorInfo, type ReactElement, type ReactNode } from 'react'
import { ArrowRight, Check, ChevronDown, Copy, Download, Hourglass, Pause, RefreshCw, RotateCw, TriangleAlert, X } from 'lucide-react'

import { ThemedMascotImg, type MascotPose } from '@/components/common/ThemedMascotImg'
import { getPersistedValue } from '@/lib/app-persistence'
import type { BusyRow, FailStep, Screen, Snapshot } from '@/lib/update-gate/controller'
import { cn } from '../features/workbench/cn'
import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page/controls'
import { copyTextToClipboard } from '../lib/clipboard'
import { languageTag, useLanguage } from '../lib/i18n'
import { workbenchThemeAttributes } from '../lib/theme'
import { motionWanted } from '../vault/motion'
import { appUpdateController } from './updateApi'
import { mb, mytStamp, noteLines, u } from './update.strings'
import './update-gate.css'

export interface GateActions {
  update(): void
  retry(): void
  recheck(): void
  waitForBusy(): void
  stopBusyAndUpdate(): void
  restart(): void
}

/** The theme Penguin shows: the document's (set by the app), else the saved one (a cold start, before the app). */
function gateTheme(): ReturnType<typeof workbenchThemeAttributes> {
  const fromDocument = typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-theme')
  let saved: string | null = null
  try { saved = getPersistedValue('penguin-theme') } catch { /* not hydrated: the default */ }
  return workbenchThemeAttributes(fromDocument ?? saved)
}

function useWindowHidden(): boolean {
  const [hidden, setHidden] = useState(() => typeof document !== 'undefined' && document.hidden)
  useEffect(() => {
    const read = (): void => setHidden(document.hidden)
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [])
  return hidden
}

function Mascot(props: { hop?: boolean; moving: boolean; pose: MascotPose }): ReactElement {
  return (
    <div className={cn('pg-update-mascot', props.moving && (props.hop ? 'pg-gate-hop' : 'pg-gate-idle'))} data-testid="update-gate-mascot">
      <ThemedMascotImg pose={props.pose} alt="" draggable={false} />
      {props.moving && <span aria-hidden="true" className="pg-gate-glint" />}
    </div>
  )
}

function McpPaused(): ReactElement {
  return <p className="pg-update-foot" data-testid="update-gate-mcp"><Pause aria-hidden="true" />{u('mcp')}</p>
}

function Versions(props: { current: string; next: string }): ReactElement {
  return (
    <div className="pg-update-sec pg-update-vpair" data-testid="update-gate-versions">
      <div className="pg-update-old"><small>{u('now')}</small><b>{props.current}</b></div>
      <span className="pg-update-arrow" aria-hidden="true"><ArrowRight /></span>
      <div className="pg-update-new"><small>{u('new')}</small><b>{props.next}</b></div>
    </div>
  )
}

function Notes(props: { lines: string[] }): ReactElement | null {
  if (!props.lines.length) return null
  return (
    <div className="pg-update-sec pg-update-notes" data-testid="update-gate-notes">
      <h2>{u('notes')}</h2>
      <ul tabIndex={0}>{props.lines.map((line, index) => <li key={index}>{line}</li>)}</ul>
    </div>
  )
}

const STEPS: Array<{ key: FailStep; label: Parameters<typeof u>[0] }> = [
  { key: 'download', label: 'step.download' }, { key: 'sign', label: 'step.sign' }, { key: 'install', label: 'step.install' },
]

function Steps(props: { failed: FailStep }): ReactElement {
  const at = STEPS.findIndex((s) => s.key === props.failed)
  return (
    <div className="pg-update-sec pg-update-steps" data-testid="update-gate-steps">
      {STEPS.map((step, index) => {
        const state = index < at ? 'ok' : index === at ? 'bad' : 'skip'
        const word = state === 'ok' ? u('state.ok') : state === 'skip' ? u('state.skip') : step.key === 'sign' ? u('state.sign_bad') : u('state.bad')
        return (
          <div key={step.key} className="pg-update-step" data-state={state}>
            <span className="pg-update-step-c">{state === 'ok' ? <Check aria-hidden="true" /> : state === 'bad' ? <X aria-hidden="true" /> : null}</span>
            {u(step.label)}
            <em>{word}</em>
          </div>
        )
      })}
    </div>
  )
}

const FAIL_WORDS: Record<FailStep, { title: Parameters<typeof u>[0]; lead: Parameters<typeof u>[0]; step: string; result: (current: string) => string }> = {
  // i18n-ignore: the detail lines are a log to paste to the owner, English on purpose (as the mock's)
  download: { title: 'failed.download.title', lead: 'failed.download.lead', step: 'download', result: (c) => `not installed, still ${c}` }, // i18n-ignore: log line
  sign: { title: 'failed.sign.title', lead: 'failed.sign.lead', step: 'signature', result: (c) => `not installed, file discarded, still ${c}` }, // i18n-ignore: log line
  install: { title: 'failed.install.title', lead: 'failed.install.lead', step: 'install', result: (c) => `still ${c}` }, // i18n-ignore: log line
}

/** What 查看出错详情 shows and 复制 copies: plain lines a person can paste to the owner. */
export function failureDetail(screen: Extract<Screen, { kind: 'failed' }>, current: string, next: string | null): string {
  const words = FAIL_WORDS[screen.step]
  return [
    `step: ${words.step}`,
    `version: ${current} -> ${next ?? '?'}`,
    `error: ${screen.message}`,
    `result: ${words.result(current)}`,
    `at: ${mytStamp(screen.at)} (MYT)`,
  ].join('\n')
}

const KIND_KEYS = { broker_send: 'kind.broker_send', broker_live: 'kind.broker_live', jenkins_follow: 'kind.jenkins_follow', other: 'kind.other' } as const
type Kind = keyof typeof KIND_KEYS

function busyLine(row: BusyRow, waiting: boolean): { title: string; sub: string; right: string } {
  const kind: Kind = row.kind in KIND_KEYS ? row.kind as Kind : 'other'
  const title = u(KIND_KEYS[kind])
  if (row.done) return { title, sub: kind === 'broker_send' ? u('done.send') : u('done.other'), right: u('right.done') }
  if (kind === 'broker_send') return { title, sub: u('count.waiting', { count: row.count }), right: row.oldestSeconds !== null ? u('right.waited', { seconds: row.oldestSeconds }) : '' }
  if (kind === 'other') return { title, sub: u('count.running', { count: row.count }), right: '' }
  return { title, sub: u('count.reading', { count: row.count }), right: kind === 'jenkins_follow' && waiting ? u('right.build_end') : u('right.lossless') }
}

function BusyCard(props: { rows: BusyRow[]; waiting: boolean; moving: boolean }): ReactElement {
  return (
    <div className="pg-update-card" data-testid="update-gate-busy">
      {props.rows.map((row) => {
        const line = busyLine(row, props.waiting)
        return (
          <div key={row.kind} className={cn('pg-update-row', props.moving && 'pg-swap-in')} data-kind={row.kind} data-done={row.done || undefined}>
            <span className={cn('pg-update-dot', row.done ? 'pg-update-dot-ok' : 'pg-update-dot-run')} aria-hidden="true" />
            <span className="pg-update-row-t">{line.title}<small>{line.sub}</small></span>
            {line.right && <span className="pg-update-row-r">{line.right}</span>}
          </div>
        )
      })}
    </div>
  )
}

/** One state of the gate, as the mock draws it. Pure: the screenshots and the tests render it with any snapshot. */
export function UpdateGatePage(props: { snap: Snapshot; actions: GateActions; leaving?: boolean; moving?: boolean }): ReactElement {
  useLanguage()
  const { snap, actions } = props
  const moving = props.moving ?? motionWanted()
  const hidden = useWindowHidden()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const [acting, setActing] = useState(false)
  const screen = snap.screen
  const current = snap.current ?? ''
  const next = snap.required ?? ''
  // One click at a time: a button stays off until the screen it led to shows.
  const waiting = screen.kind === 'busy' && screen.waiting
  useEffect(() => { setActing(false) }, [screen.kind, waiting])
  const act = (run: () => void) => () => { if (!acting) { setActing(true); run() } }
  let body: ReactNode
  switch (screen.kind) {
    case 'boot':
    case 'open':
      body = null
      break
    case 'checking':
      body = (
        <>
          <Mascot moving={moving} pose="ski" />
          <h1 id="update-gate-title" className="pg-update-title">{u('checking.title')}</h1>
          <p className="pg-update-lead">{u('checking.lead')}</p>
          <div className="pg-update-spin" role="status" aria-label={u('checking.aria')} />
          <p className="pg-update-foot pg-update-foot-far">{u('checking.foot')}</p>
        </>
      )
      break
    case 'required':
      body = (
        <>
          <Mascot moving={moving} pose="wave" />
          <h1 id="update-gate-title" className="pg-update-title">{u('required.title')}</h1>
          <p className="pg-update-lead">{u('required.lead')}</p>
          <div className="pg-update-card" data-testid="update-gate-card">
            <Versions current={current} next={next} />
            <Notes lines={noteLines(snap.notes)} />
          </div>
          <div className="pg-update-btns">
            <button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.update)} data-testid="update-gate-download"><Download />{u('download')}</button>
          </div>
          <McpPaused />
        </>
      )
      break
    case 'busy': {
      const left = screen.items.filter((row) => !row.done)
      const sendLeft = left.some((row) => row.kind === 'broker_send')
      body = (
        <>
          <Mascot moving={moving} pose="ski" />
          <h1 id="update-gate-title" className="pg-update-title">{screen.waiting ? u('busy.waiting_title') : u('busy.title')}</h1>
          <p className="pg-update-lead">{screen.waiting ? u('busy.waiting_lead') : u('busy.lead', { version: next })}</p>
          <BusyCard rows={screen.items} waiting={screen.waiting} moving={moving} />
          <div className="pg-update-btns">
            {screen.waiting
              ? <button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn pg-update-btn-wait')} aria-disabled={true} data-testid="update-gate-waiting"><span className="pg-update-spin pg-update-spin-sm" aria-hidden="true" />{u('busy.left', { count: left.length })}</button>
              : <button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.waitForBusy)} data-testid="update-gate-wait"><Hourglass />{u('busy.wait')}</button>}
            <button type="button" className={cn(TEXT_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.stopBusyAndUpdate)} data-testid="update-gate-stop">{u('busy.stop')}</button>
          </div>
          <p className="pg-update-warn" data-testid="update-gate-warn"><TriangleAlert aria-hidden="true" />{sendLeft ? u('busy.warn_send') : u('busy.warn_stream')}</p>
        </>
      )
      break
    }
    case 'downloading': {
      const known = screen.total !== null && screen.total > 0
      const percent = known ? Math.min(100, Math.floor((screen.downloaded / screen.total!) * 100)) : 0
      body = (
        <>
          <Mascot moving={moving} pose="ski" />
          <h1 id="update-gate-title" className="pg-update-title">{u('downloading.title', { version: next })}</h1>
          <p className="pg-update-lead">{u('downloading.lead')}</p>
          <div className="pg-update-card">
            <div className="pg-update-sec pg-update-prog" role="progressbar" aria-label={u('downloading.aria')} aria-valuemin={0} aria-valuemax={100}
              aria-valuenow={known ? percent : undefined} aria-busy={known ? undefined : true} data-testid="update-gate-progress">
              <div className="pg-update-prog-top">
                {known
                  ? <><span className="pg-update-pct">{percent}<small>%</small></span><span className="pg-update-mb">{u('downloading.mb', { done: mb(screen.downloaded), total: mb(screen.total!) })}</span></>
                  : <><span className="pg-update-pct pg-update-pct-sm">{u('downloading.so_far', { done: mb(screen.downloaded) })}</span><span className="pg-update-mb">{u('downloading.unknown')}</span></>}
              </div>
              <div className={cn('pg-update-track', !known && 'pg-update-track-indet')}><i style={known ? { width: `${percent}%` } : undefined} /></div>
            </div>
          </div>
          <McpPaused />
        </>
      )
      break
    }
    case 'installed':
      body = (
        <>
          <Mascot moving={moving} hop pose="cheer" />
          <h1 id="update-gate-title" className="pg-update-title">{u('installed.title')}</h1>
          <p className="pg-update-lead">{u('installed.lead', { version: next })}</p>
          <div className={cn('pg-update-card', moving && 'pg-done')}>
            <div className="pg-update-row">
              <span className="pg-update-dot pg-update-dot-ok" aria-hidden="true" />
              <span className="pg-update-row-t">{u('installed.row', { version: next })}</span>
              <span className="pg-update-row-r">{u('installed.signed')}</span>
            </div>
          </div>
          <div className="pg-update-btns">
            <button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.restart)} data-testid="update-gate-restart"><RotateCw />{u('restart')}</button>
          </div>
          <McpPaused />
        </>
      )
      break
    case 'failed': {
      const words = FAIL_WORDS[screen.step]
      const detail = failureDetail(screen, current, snap.required)
      const hint = u('details_hint')
      body = (
        <>
          <Mascot moving={moving} pose="umbrella" />
          <h1 id="update-gate-title" className="pg-update-title">{u(words.title)}</h1>
          <p className="pg-update-lead">{u(words.lead, { current })}</p>
          <div className={cn('pg-update-card', moving && 'pg-fail')} data-testid="update-gate-failed" data-step={screen.step}><Steps failed={screen.step} /></div>
          <div className="pg-update-btns">
            <button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.retry)} data-testid="update-gate-retry"><RefreshCw />{u('retry')}</button>
            <button type="button" className={cn(TEXT_BUTTON, 'pg-update-btn pg-ly-press')} disabled={acting} onClick={act(actions.recheck)} data-testid="update-gate-recheck">{u('recheck')}</button>
          </div>
          <div className="pg-update-links">
            <button type="button" className="pg-update-link" aria-expanded={detailsOpen} aria-controls="update-gate-detail" onClick={() => setDetailsOpen((open) => !open)} data-testid="update-gate-details">{u('details')}<ChevronDown aria-hidden="true" /></button>
          </div>
          {detailsOpen && (
            <div className="pg-update-err" id="update-gate-detail">
              <pre data-testid="update-gate-detail">{detail}</pre>
              <div className="pg-update-err-bar">
                <span>{hint}</span>
                <button type="button" className="pg-update-link" onClick={() => void copyTextToClipboard(detail).then(() => setCopied(true), () => setCopied(false))} data-testid="update-gate-copy"><Copy aria-hidden="true" />{copied ? u('copied') : u('copy')}</button>
              </div>
            </div>
          )}
          <McpPaused />
        </>
      )
      break
    }
  }
  if (body === null) return <></>
  const theme = gateTheme()
  return (
    <div className={cn('pg-workbench pg-layered pg-gate pg-update-gate', props.leaving ? 'pg-gate-leave' : moving && 'pg-gate-in')} {...theme}
      lang={languageTag()} data-testid="update-gate" data-screen={screen.kind} data-hidden={hidden || undefined}>
      <div role="alertdialog" aria-modal="true" aria-labelledby="update-gate-title" className="pg-gate-sheet pg-update-col">{body}</div>
    </div>
  )
}

/** A quiet stand-in for the app on a cold start (the app is not mounted then). */
function Backdrop(): ReactElement {
  return (
    <div aria-hidden="true" className="pg-update-backdrop" data-testid="update-gate-backdrop">
      <span className="pg-update-bd-rail" />
      <div className="pg-update-bd-frame">
        <span className="pg-update-bd-nav" />
        <div className="pg-update-bd-col"><i className="pg-update-bd-tall" /><div className="pg-update-bd-pair"><i /><i /></div><i className="pg-update-bd-mid" /></div>
      </div>
    </div>
  )
}

/** The gate's own boundary: a page that fails still leaves a way to reopen Penguin and update. */
class GateBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } { return { failed: true } }
  componentDidCatch(error: Error, info: ErrorInfo): void { console.error('UpdateGate', error, info.componentStack) }
  render(): ReactNode {
    if (!this.state.failed) return this.props.children
    const theme = gateTheme()
    return (
      <div className="pg-workbench pg-layered pg-gate pg-update-gate" {...theme} data-testid="update-gate-crash">
        <div role="alertdialog" aria-modal="true" aria-labelledby="update-gate-crash-title" className="pg-update-col">
          <h1 id="update-gate-crash-title" className="pg-update-title">{u('crash.title')}</h1>
          <p className="pg-update-lead">{u('crash.lead')}</p>
          <div className="pg-update-btns"><button type="button" className={cn(PRIMARY_BUTTON, 'pg-update-btn')} onClick={() => window.location.reload()}>{u('crash.reload')}</button></div>
        </div>
      </div>
    )
  }
}

/** Wraps the whole window (main.tsx). */
export function UpdateGate(props: { children: ReactNode }): ReactElement {
  const controller = appUpdateController()
  const [snap, setSnap] = useState(controller.snapshot)
  useEffect(() => {
    const off = controller.subscribe(() => setSnap(controller.snapshot()))
    setSnap(controller.snapshot())
    void controller.start()
    return off
  }, [controller])
  const gated = snap.screen.kind !== 'open' && snap.screen.kind !== 'boot'
  const actions: GateActions = {
    update: () => void controller.update(),
    retry: () => void controller.retry(),
    recheck: () => void controller.recheck(),
    waitForBusy: () => void controller.waitForBusy(),
    stopBusyAndUpdate: () => void controller.stopBusyAndUpdate(),
    restart: () => void controller.restart(),
  }
  const page = <GateBoundary><UpdateGatePage snap={snap} actions={actions} /></GateBoundary>
  if (!snap.mountApp) {
    const theme = gateTheme()
    return (
      <div className="pg-workbench pg-layered pg-update-root" {...theme} data-testid="update-gate-root">
        <Backdrop />
        {gated && page}
      </div>
    )
  }
  return (
    <>
      <div className="pg-update-app" inert={gated} aria-hidden={gated || undefined} data-testid="update-gate-app">{props.children}</div>
      {gated && page}
    </>
  )
}
