// 强制更新 in the window (docs/upgrade/force-update-plan-2026-11-30.md, approved mock 2026-11-30).
// Every release is required: a feed version strictly newer (SemVer) than this build blocks the whole app until the
// person downloads, installs and restarts. When: at start at once, every 30 minutes and on window focus (5 minute
// debounce), on timers only (a clock set back changes nothing). Offline and never seen: the app opens and the check
// retries every 5 minutes; seen before (Rust remembers it in ~/.penguin/update-state.json): the gate stays. A cold
// start never mounts the app behind a gate; found mid-use, the app stays mounted (inert) under it, so requests already
// sent go on. Restart only on the person's click. Debug and test builds never check.
// The rules live here, free of React and Tauri: src/workbench/update/UpdateGate.tsx renders a snapshot, and
// src/workbench/update/updateApi.ts gives the real dependencies (the updater plugin and the app_update_* commands).
import { listWindowBusy, stopWindowBusy, type BusyItem } from './busy'
import { isNewer } from './semver'

export const CHECK_EVERY_MS = 30 * 60_000
export const RETRY_MS = 5 * 60_000
export const FOCUS_DEBOUNCE_MS = 5 * 60_000
/** The longest a cold start waits on the check before opening the app. */
export const COLD_CHECK_MS = 5_000
/** A check with no answer by then counts as failed (the next one is scheduled). */
export const CHECK_TIMEOUT_MS = 60_000
export const BUSY_POLL_MS = 1_000
const PHASE_REPORT_MS = 500

export type DownloadEvent =
  | { event: 'Started'; data: { contentLength?: number } }
  | { event: 'Progress'; data: { chunkLength: number } }
  | { event: 'Finished' }

/** What the updater offers: the plugin's `Update` (download verifies the signature; install replaces the app). */
export interface UpdateHandle {
  version: string
  body?: string | null
  download(onEvent: (event: DownloadEvent) => void): Promise<void>
  install(): Promise<void>
}

/** Rust's view (src-tauri/src/app_update::View). */
export interface UpdateView {
  enabled: boolean
  current: string
  required: string | null
  blocked: boolean
  lastCheckAt: number | null
  lastCheckOk: boolean | null
}

export type CheckReport = { outcome: 'found'; version: string } | { outcome: 'none' } | { outcome: 'failed' }
export type Phase = 'idle' | 'checking' | 'required' | 'busy' | 'downloading' | 'installed' | 'failed'
export type FailStep = 'download' | 'sign' | 'install'

export interface Deps {
  devBuild: boolean
  check(): Promise<UpdateHandle | null>
  state(): Promise<UpdateView>
  record(check: CheckReport): Promise<UpdateView>
  phase(phase: Phase, downloaded?: number | null, total?: number | null): Promise<void>
  busy(): Promise<BusyItem[]>
  stopBusy(): Promise<void>
  restart(): Promise<void>
  /** A clock that never goes back (performance.now). */
  monoNow(): number
  wallNow(): number
  onFocus(listener: () => void): () => void
}

export interface BusyRow extends BusyItem {
  /** Seen running when the wait began, and over now. */
  done: boolean
}

export type Screen =
  | { kind: 'boot' }
  | { kind: 'checking' }
  | { kind: 'open' }
  | { kind: 'required' }
  | { kind: 'busy'; items: BusyRow[]; waiting: boolean }
  | { kind: 'downloading'; downloaded: number; total: number | null }
  | { kind: 'installed' }
  | { kind: 'failed'; step: FailStep; message: string; at: number }

export interface Snapshot {
  enabled: boolean
  current: string | null
  required: string | null
  notes: string | null
  screen: Screen
  /** Whether the app may be (or stay) mounted: never on a cold start that is gated. */
  mountApp: boolean
  checking: boolean
  lastCheckAt: number | null
  lastCheckOk: boolean | null
}

/** Which step failed, by what the updater said: its download also checks the signature (minisign). */
export function failureStep(during: 'download' | 'install', error: unknown): FailStep {
  if (during === 'install') return 'install'
  const text = error instanceof Error ? error.message : String(error)
  return /signature|minisign/i.test(text) ? 'sign' : 'download'
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)) || 'unknown error'

export interface UpdateController {
  start(): Promise<void>
  stop(): void
  snapshot(): Snapshot
  subscribe(listener: () => void): () => void
  checkNow(): Promise<void>
  /** 下载并更新 (and 重试): asks what still runs first. */
  update(): Promise<void>
  retry(): Promise<void>
  recheck(): Promise<void>
  waitForBusy(): Promise<void>
  stopBusyAndUpdate(): Promise<void>
  restart(): Promise<void>
}

export function createUpdateController(deps: Deps): UpdateController {
  let snap: Snapshot = { enabled: false, current: null, required: null, notes: null, screen: { kind: 'boot' }, mountApp: false, checking: false, lastCheckAt: null, lastCheckOk: null }
  const listeners = new Set<() => void>()
  let handle: UpdateHandle | null = null
  let inFlight: Promise<void> | null = null
  let lastCheckStarted = -Infinity
  let timer: ReturnType<typeof setTimeout> | undefined
  let busyTimer: ReturnType<typeof setTimeout> | undefined
  let offFocus: (() => void) | null = null
  let stopped = false
  let started = false
  let reportedPhase: Phase | null = null
  let lastProgressReport = -Infinity

  const set = (patch: Partial<Snapshot>): void => {
    snap = { ...snap, ...patch }
    if (snap.screen.kind === 'open') snap.mountApp = true
    const phase = phaseOf(snap.screen)
    if (phase !== reportedPhase && phase !== 'downloading') {
      reportedPhase = phase
      void deps.phase(phase).catch(() => {})
    }
    for (const listener of listeners) listener()
  }
  const phaseOf = (screen: Screen): Phase => {
    switch (screen.kind) {
      case 'boot': case 'checking': return 'checking'
      case 'open': return 'idle'
      default: return screen.kind
    }
  }
  const learn = (view: UpdateView): void => {
    set({ current: view.current, lastCheckAt: view.lastCheckAt, lastCheckOk: view.lastCheckOk, required: view.blocked ? view.required : null })
  }
  const pausedChecks = (): boolean => snap.screen.kind === 'downloading' || snap.screen.kind === 'installed'

  const schedule = (ms: number): void => {
    if (stopped) return
    clearTimeout(timer)
    timer = setTimeout(() => {
      if (pausedChecks()) schedule(CHECK_EVERY_MS)
      else void runCheck()
    }, ms)
  }

  const withTimeout = <T,>(work: Promise<T>, ms: number): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no answer from the update feed within ${ms / 1000} s`)), ms)
      work.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
    })

  const runCheck = (): Promise<void> => {
    if (inFlight) return inFlight
    lastCheckStarted = deps.monoNow()
    clearTimeout(timer)
    set({ checking: true })
    inFlight = (async () => {
      let ok = true
      try {
        const offered = await withTimeout(deps.check(), CHECK_TIMEOUT_MS)
        const current = snap.current ?? ''
        if (offered && isNewer(offered.version, current)) {
          handle = offered
          learn(await deps.record({ outcome: 'found', version: offered.version }))
          set({ required: offered.version, notes: offered.body?.trim() || null })
          if (snap.screen.kind === 'open' || snap.screen.kind === 'checking' || snap.screen.kind === 'boot') set({ screen: { kind: 'required' } })
        } else {
          handle = null
          learn(await deps.record(offered ? { outcome: 'found', version: offered.version } : { outcome: 'none' }))
          // Up to date, or the release was withdrawn: open (a download already under way is left to finish).
          if (!pausedChecks()) set({ notes: null, screen: { kind: 'open' } })
        }
      } catch {
        ok = false
        const view = await deps.record({ outcome: 'failed' }).catch(() => null)
        if (view) learn(view)
        // Never seen: let through. Seen before (remembered): the gate stays.
        if (snap.screen.kind === 'checking' || snap.screen.kind === 'boot') set({ screen: snap.required ? { kind: 'required' } : { kind: 'open' } })
      } finally {
        inFlight = null
        set({ checking: false })
        schedule(ok ? CHECK_EVERY_MS : RETRY_MS)
      }
    })()
    return inFlight
  }

  const listBusy = async (): Promise<BusyItem[]> => {
    const rust = await deps.busy().catch(() => [] as BusyItem[])
    return [...rust, ...listWindowBusy()].filter((item) => item.count > 0)
  }

  const fail = (step: FailStep, error: unknown): void => {
    set({ screen: { kind: 'failed', step, message: messageOf(error), at: deps.wallNow() } })
  }

  // One download and install at a time, whoever asks (a double click, the wait's poll and 停止 at once).
  let downloading: Promise<void> | null = null
  const download = (): Promise<void> => {
    downloading ??= downloadOnce().finally(() => { downloading = null })
    return downloading
  }
  const downloadOnce = async (): Promise<void> => {
    clearTimeout(busyTimer)
    if (!handle) {
      // Remembered while offline, or a retry after a failure: ask the feed for the package first.
      set({ screen: { kind: 'downloading', downloaded: 0, total: null } })
      await runCheck()
      if (!handle) {
        if (!snap.required) return set({ screen: { kind: 'open' } })
        return fail('download', snap.lastCheckOk === false ? 'cannot reach the update feed (latest.json)' : 'the update feed offers no newer version')
      }
    }
    const offered = handle
    let downloaded = 0
    let total: number | null = null
    set({ screen: { kind: 'downloading', downloaded, total } })
    void deps.phase('downloading', 0, null).catch(() => {})
    const report = (force = false): void => {
      if (snap.screen.kind !== 'downloading') return
      set({ screen: { kind: 'downloading', downloaded, total } })
      const now = deps.monoNow()
      if (force || now - lastProgressReport >= PHASE_REPORT_MS) {
        lastProgressReport = now
        void deps.phase('downloading', downloaded, total).catch(() => {})
      }
    }
    try {
      await offered.download((event) => {
        if (event.event === 'Started') total = event.data.contentLength && event.data.contentLength > 0 ? event.data.contentLength : null
        else if (event.event === 'Progress') downloaded += event.data.chunkLength
        report(event.event !== 'Progress')
      })
    } catch (error) {
      return fail(failureStep('download', error), error)
    }
    try {
      await offered.install()
    } catch (error) {
      return fail('install', error)
    }
    set({ screen: { kind: 'installed' } })
  }

  const busyRows = (items: BusyItem[], before: BusyRow[]): BusyRow[] => {
    const rows: BusyRow[] = items.map((item) => ({ ...item, done: false }))
    for (const old of before) if (!rows.some((r) => r.kind === old.kind)) rows.push({ ...old, done: true })
    return rows
  }

  const update = async (): Promise<void> => {
    const kind = snap.screen.kind
    if (kind !== 'required' && kind !== 'failed') return
    const items = await listBusy()
    if (items.length) return set({ screen: { kind: 'busy', items: busyRows(items, []), waiting: false } })
    await download()
  }

  const waitForBusy = async (): Promise<void> => {
    if (snap.screen.kind !== 'busy') return
    const poll = async (): Promise<void> => {
      if (snap.screen.kind !== 'busy' || stopped) return
      const items = await listBusy()
      if (snap.screen.kind !== 'busy' || downloading) return
      if (!items.length) return download()
      set({ screen: { kind: 'busy', items: busyRows(items, snap.screen.items), waiting: true } })
      busyTimer = setTimeout(() => void poll(), BUSY_POLL_MS)
    }
    set({ screen: { ...snap.screen, waiting: true } })
    busyTimer = setTimeout(() => void poll(), BUSY_POLL_MS)
  }

  const stopBusyAndUpdate = async (): Promise<void> => {
    if (snap.screen.kind !== 'busy') return
    clearTimeout(busyTimer)
    stopWindowBusy()
    await deps.stopBusy().catch(() => {})
    // A Broker send already on its way cannot be called back: it runs on until the restart (the warning says so).
    await download()
  }

  return {
    async start() {
      // One window, one start (a second mount reuses the running one).
      if (started) return
      started = true
      if (deps.devBuild) return set({ enabled: false, screen: { kind: 'open' } })
      const view = await deps.state().catch(() => null)
      // An app that cannot say (an older Rust side) or an off build: no gate.
      if (!view || !view.enabled) return set({ enabled: false, current: view?.current ?? null, screen: { kind: 'open' } })
      set({ enabled: true })
      learn(view)
      set({ screen: view.blocked ? { kind: 'required' } : { kind: 'checking' } })
      offFocus = deps.onFocus(() => {
        if (!pausedChecks() && deps.monoNow() - lastCheckStarted >= FOCUS_DEBOUNCE_MS) void runCheck()
      })
      const first = runCheck()
      if (snap.screen.kind !== 'checking') return first
      await new Promise<void>((resolve) => {
        const cap = setTimeout(resolve, COLD_CHECK_MS)
        void first.finally(() => { clearTimeout(cap); resolve() })
      })
      if (snap.screen.kind === 'checking') set({ screen: { kind: 'open' } })
    },
    stop() {
      stopped = true
      clearTimeout(timer)
      clearTimeout(busyTimer)
      offFocus?.()
    },
    snapshot: () => snap,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    checkNow: () => (snap.enabled && !pausedChecks() ? runCheck() : Promise.resolve()),
    update,
    retry: async () => {
      if (snap.screen.kind === 'failed') await download()
    },
    recheck: async () => {
      if (pausedChecks()) return
      const wasFailed = snap.screen.kind === 'failed'
      await runCheck()
      // A fresh answer that still requires it leaves the failure for the required page (下载并更新 again).
      if (wasFailed && handle && snap.screen.kind === 'failed') set({ screen: { kind: 'required' } })
    },
    waitForBusy,
    stopBusyAndUpdate,
    restart: async () => {
      if (snap.screen.kind === 'installed') await deps.restart()
    },
  }
}
