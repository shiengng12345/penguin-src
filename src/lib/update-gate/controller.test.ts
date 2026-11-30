// 强制更新's rules in the window (docs/upgrade/force-update-plan-2026-11-30.md), with a fake updater, a fake clock and a
// fake Rust state (the remembered requirement): nothing here reaches the network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createUpdateController, failureStep, type Deps, type DownloadEvent, type UpdateHandle, type UpdateView } from './controller'
import { holdBusy } from './busy'
import { isNewer } from './semver'

interface Fake {
  deps: Deps
  view: UpdateView
  remote: { version: string; body?: string } | null
  offline: boolean
  checks: number
  downloads: number
  installs: number
  restarts: number
  phases: string[]
  rustBusy: Array<{ kind: string; count: number; oldestSeconds: number | null }>
  stopped: number
  downloadFails: Error | null
  installFails: Error | null
  hangDownload: boolean
  focus(): void
}

/** The Rust side's rule, as src-tauri/src/app_update decides it. */
function fake(start: Partial<UpdateView> = {}): Fake {
  let mono = 0
  let focusListener: (() => void) | null = null
  const f: Fake = {
    view: { enabled: true, current: '1.16.0', required: null, blocked: false, lastCheckAt: null, lastCheckOk: null, ...start },
    remote: null, offline: false, checks: 0, downloads: 0, installs: 0, restarts: 0, phases: [], rustBusy: [], stopped: 0,
    downloadFails: null, installFails: null, hangDownload: false,
    focus: () => focusListener?.(),
    deps: undefined as unknown as Deps,
  }
  const handle = (version: string, body?: string): UpdateHandle => ({
    version, body,
    download: async (onEvent: (event: DownloadEvent) => void) => {
      f.downloads += 1
      if (f.hangDownload) return new Promise<void>(() => {})
      onEvent({ event: 'Started', data: { contentLength: 100 } })
      onEvent({ event: 'Progress', data: { chunkLength: 40 } })
      if (f.downloadFails) throw f.downloadFails
      onEvent({ event: 'Progress', data: { chunkLength: 60 } })
      onEvent({ event: 'Finished' })
    },
    install: async () => {
      f.installs += 1
      if (f.installFails) throw f.installFails
    },
  })
  f.deps = {
    devBuild: false,
    check: async () => {
      f.checks += 1
      if (f.offline) throw new Error('error sending request for url (https://github.com/...): connection refused')
      // The updater offers only what its own comparison calls newer; the controller checks again (SemVer).
      return f.remote ? handle(f.remote.version, f.remote.body) : null
    },
    state: async () => ({ ...f.view }),
    record: async (check) => {
      if (check.outcome === 'found') f.view.required = isNewer(check.version, f.view.current) ? check.version : null
      if (check.outcome === 'none') f.view.required = null
      f.view.blocked = f.view.required !== null
      f.view.lastCheckOk = check.outcome !== 'failed'
      f.view.lastCheckAt = 1
      return { ...f.view }
    },
    phase: async (phase) => { f.phases.push(phase) },
    busy: async () => f.rustBusy.map((b) => ({ ...b })),
    stopBusy: async () => { f.stopped += 1; f.rustBusy = f.rustBusy.filter((b) => b.kind === 'broker_send') },
    restart: async () => { f.restarts += 1 },
    monoNow: () => mono,
    wallNow: () => Date.now(),
    onFocus: (listener) => { focusListener = listener; return () => { focusListener = null } },
  }
  // The monotonic clock moves with tick() (below), never with the wall clock.
  setMono = (ms) => { mono = ms }
  return f
}
let setMono: (ms: number) => void = () => {}

async function tick(ms: number): Promise<void> {
  const step = 1_000
  let done = 0
  do {
    const by = Math.min(step, ms - done)
    await vi.advanceTimersByTimeAsync(by)
    done += by
    setMono(Date.now() - base)
  } while (done < ms)
}
let base = 0

beforeEach(() => {
  vi.useFakeTimers()
  base = Date.now()
  setMono(0)
})
afterEach(() => {
  vi.useRealTimers()
})

describe('the update gate', () => {
  it('a newer version blocks at once on a cold start, and the app is never mounted', async () => {
    const f = fake()
    f.remote = { version: '1.17.0', body: '- Broker: filter sends\n- SLS: faster' }
    const c = createUpdateController(f.deps)
    void c.start()
    await tick(0)
    expect(c.snapshot().screen.kind).toBe('required')
    expect(c.snapshot().mountApp).toBe(false)
    expect(c.snapshot().required).toBe('1.17.0')
    expect(c.snapshot().notes).toContain('Broker')
    expect(f.view.required).toBe('1.17.0')
    expect(f.phases).toContain('required')
  })

  it('the same or an older version lets the app open', async () => {
    for (const version of ['1.16.0', '1.15.9', '1.16.0-rc.1']) {
      const f = fake()
      f.remote = { version }
      const c = createUpdateController(f.deps)
      await c.start()
      expect(c.snapshot().screen.kind, version).toBe('open')
      expect(c.snapshot().mountApp).toBe(true)
      expect(f.view.required).toBe(null)
    }
  })

  it('cold start shows checking, at most 5 s, then lets the app open when GitHub does not answer', async () => {
    const f = fake()
    f.deps.check = () => new Promise(() => {})
    const c = createUpdateController(f.deps)
    void c.start()
    await tick(0)
    expect(c.snapshot().screen.kind).toBe('checking')
    await tick(4_000)
    expect(c.snapshot().screen.kind).toBe('checking')
    await tick(1_500)
    expect(c.snapshot().screen.kind).toBe('open')
    expect(c.snapshot().mountApp).toBe(true)
  })

  it('offline and never seen: lets through, retries every 5 minutes, and blocks when the retry finds one', async () => {
    const f = fake()
    f.offline = true
    const c = createUpdateController(f.deps)
    await c.start()
    expect(c.snapshot().screen.kind).toBe('open')
    expect(f.view.lastCheckOk).toBe(false)
    expect(f.checks).toBe(1)
    await tick(5 * 60_000)
    expect(f.checks).toBe(2)
    f.offline = false
    f.remote = { version: '1.17.0' }
    await tick(5 * 60_000)
    expect(f.checks).toBe(3)
    expect(c.snapshot().screen.kind).toBe('required')
    // Found mid-use: the app stays mounted under the gate (its requests go on).
    expect(c.snapshot().mountApp).toBe(true)
  })

  it('offline but seen before: the gate stays across a restart', async () => {
    const f = fake({ required: '1.17.0', blocked: true, lastCheckOk: true })
    f.offline = true
    const c = createUpdateController(f.deps)
    void c.start()
    await tick(0)
    expect(c.snapshot().screen.kind).toBe('required')
    await tick(10_000)
    expect(c.snapshot().screen.kind).toBe('required')
    expect(c.snapshot().mountApp).toBe(false)
    expect(c.snapshot().required).toBe('1.17.0')
  })

  it('a withdrawn release clears the gate on the next successful check', async () => {
    const f = fake({ required: '1.17.0', blocked: true })
    f.remote = { version: '1.17.0' }
    const c = createUpdateController(f.deps)
    await c.start()
    expect(c.snapshot().screen.kind).toBe('required')
    f.remote = null
    await tick(30 * 60_000)
    expect(c.snapshot().screen.kind).toBe('open')
    expect(f.view.required).toBe(null)
  })

  it('checks every 30 minutes and on focus with a 5 minute debounce', async () => {
    const f = fake()
    const c = createUpdateController(f.deps)
    await c.start()
    expect(f.checks).toBe(1)
    f.focus()
    await tick(0)
    expect(f.checks).toBe(1)
    await tick(5 * 60_000)
    f.focus()
    await tick(0)
    expect(f.checks).toBe(2)
    await tick(30 * 60_000)
    expect(f.checks).toBe(3)
  })

  it('a clock set back still checks: the schedule never reads the wall clock', async () => {
    const f = fake()
    const c = createUpdateController(f.deps)
    await c.start()
    vi.setSystemTime(new Date('2001-01-01T00:00:00Z'))
    base = Date.now()
    setMono(30 * 60_000)
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(f.checks).toBe(2)
  })

  it('downloads with progress, installs, and restarts only on the click', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    expect(c.snapshot().screen.kind).toBe('installed')
    expect(f.downloads).toBe(1)
    expect(f.installs).toBe(1)
    expect(f.restarts).toBe(0)
    await tick(60 * 60_000)
    expect(f.restarts).toBe(0)
    await c.restart()
    expect(f.restarts).toBe(1)
    expect(f.phases).toEqual(expect.arrayContaining(['downloading', 'installed']))
  })

  it('shows the download as it runs; size unknown stays indeterminate', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    const c = createUpdateController(f.deps)
    await c.start()
    f.deps.check = async () => ({
      version: '1.17.0',
      download: async (onEvent) => { onEvent({ event: 'Started', data: {} }); onEvent({ event: 'Progress', data: { chunkLength: 2048 } }); await new Promise(() => {}) },
      install: async () => {},
    })
    await c.recheck()
    void c.update()
    await tick(0)
    const screen = c.snapshot().screen
    expect(screen.kind).toBe('downloading')
    if (screen.kind === 'downloading') {
      expect(screen.downloaded).toBe(2048)
      expect(screen.total).toBe(null)
    }
  })

  it('an interrupted download, a bad signature or a failed install stay in the gate with retry', async () => {
    const cases: Array<[Error, 'download' | 'sign' | 'install', boolean]> = [
      [new Error('error decoding response body: connection reset by peer'), 'download', false],
      [new Error('The signature verification failed'), 'sign', false],
      [new Error('Failed to install package'), 'install', true],
    ]
    for (const [error, step, atInstall] of cases) {
      const f = fake()
      f.remote = { version: '1.17.0' }
      if (atInstall) f.installFails = error
      else f.downloadFails = error
      const c = createUpdateController(f.deps)
      await c.start()
      await c.update()
      const screen = c.snapshot().screen
      expect(screen.kind, step).toBe('failed')
      if (screen.kind === 'failed') {
        expect(screen.step).toBe(step)
        expect(screen.message).toContain(error.message)
      }
      expect(c.snapshot().mountApp).toBe(false)
      expect(f.phases).toContain('failed')
      // 重试 goes again from the download.
      f.downloadFails = null
      f.installFails = null
      await c.retry()
      expect(c.snapshot().screen.kind, step).toBe('installed')
      expect(f.restarts).toBe(0)
    }
  })

  it('failure steps are told apart by what the updater said', () => {
    expect(failureStep('download', new Error('The signature was created with a different key than the one provided'))).toBe('sign')
    expect(failureStep('download', new Error('Invalid encoding in minisign data'))).toBe('sign')
    expect(failureStep('download', new Error('request timed out'))).toBe('download')
    expect(failureStep('install', new Error('permission denied'))).toBe('install')
  })

  it('remembered while offline: 下载并更新 asks the feed first and says so when it cannot', async () => {
    const f = fake({ required: '1.17.0', blocked: true })
    f.offline = true
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    const screen = c.snapshot().screen
    expect(screen.kind).toBe('failed')
    if (screen.kind === 'failed') expect(screen.step).toBe('download')
    f.offline = false
    f.remote = { version: '1.17.0' }
    await c.retry()
    expect(c.snapshot().screen.kind).toBe('installed')
  })

  it('work still running: waits for it, then goes on by itself', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    f.rustBusy = [{ kind: 'broker_send', count: 1, oldestSeconds: 12 }]
    const release = holdBusy('jenkins_follow', () => {})
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    let screen = c.snapshot().screen
    expect(screen.kind).toBe('busy')
    if (screen.kind === 'busy') expect(screen.items.map((i) => i.kind).sort()).toEqual(['broker_send', 'jenkins_follow'])
    expect(f.downloads).toBe(0)
    void c.waitForBusy()
    await tick(1_000)
    f.rustBusy = []
    await tick(1_000)
    screen = c.snapshot().screen
    expect(screen.kind).toBe('busy')
    if (screen.kind === 'busy') {
      expect(screen.waiting).toBe(true)
      expect(screen.items.find((i) => i.kind === 'broker_send')?.done).toBe(true)
      expect(screen.items.find((i) => i.kind === 'jenkins_follow')?.done).toBe(false)
    }
    release()
    await tick(1_000)
    expect(c.snapshot().screen.kind).toBe('installed')
    expect(f.downloads).toBe(1)
  })

  it('work still running: 停止它们并更新 stops what can stop and updates', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    f.rustBusy = [{ kind: 'broker_live', count: 2, oldestSeconds: null }]
    let jenkinsStopped = 0
    holdBusy('jenkins_follow', () => { jenkinsStopped += 1 })
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    expect(c.snapshot().screen.kind).toBe('busy')
    await c.stopBusyAndUpdate()
    expect(f.stopped).toBe(1)
    expect(jenkinsStopped).toBe(1)
    expect(c.snapshot().screen.kind).toBe('installed')
  })

  it('dev builds and off builds never check', async () => {
    const dev = fake()
    dev.deps.devBuild = true
    const c = createUpdateController(dev.deps)
    await c.start()
    expect(c.snapshot().screen.kind).toBe('open')
    expect(c.snapshot().enabled).toBe(false)
    await tick(60 * 60_000)
    expect(dev.checks).toBe(0)
    const off = fake({ enabled: false })
    const d = createUpdateController(off.deps)
    await d.start()
    await tick(60 * 60_000)
    expect(off.checks).toBe(0)
    expect(d.snapshot().mountApp).toBe(true)
  })

  it('立即检查 runs at once, and the last result is kept for the settings card', async () => {
    const f = fake()
    f.offline = true
    const c = createUpdateController(f.deps)
    await c.start()
    expect(c.snapshot().lastCheckOk).toBe(false)
    f.offline = false
    await c.checkNow()
    expect(f.checks).toBe(2)
    expect(c.snapshot().lastCheckOk).toBe(true)
  })

  it('no check runs while downloading or installed', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    const checks = f.checks
    await tick(2 * 60 * 60_000)
    expect(f.checks).toBe(checks)
    expect(c.snapshot().screen.kind).toBe('installed')
  })

  it('a stop clicked twice, or while the wait poll is running, downloads and installs once', async () => {
    const f = fake()
    f.remote = { version: '1.17.0' }
    f.rustBusy = [{ kind: 'broker_live', count: 1, oldestSeconds: null }]
    const waiting: Array<() => void> = []
    const release = (): void => { f.rustBusy = []; waiting.splice(0).forEach((resolve) => resolve()) }
    f.deps.stopBusy = () => new Promise<void>((resolve) => { waiting.push(resolve) })
    const c = createUpdateController(f.deps)
    await c.start()
    await c.update()
    void c.waitForBusy()
    const one = c.stopBusyAndUpdate()
    const two = c.stopBusyAndUpdate()
    f.rustBusy = []
    await tick(1_000)
    release()
    await Promise.all([one, two])
    await tick(1_000)
    expect(f.downloads).toBe(1)
    expect(f.installs).toBe(1)
    expect(c.snapshot().screen.kind).toBe('installed')
  })
})
