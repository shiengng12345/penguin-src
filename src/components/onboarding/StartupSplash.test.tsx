// The welcome splash: once per version, a bar that follows the start's real steps within 1.8–6 s, skippable after the
// minimum, then gone with the app underneath untouched; reduced motion keeps the stripes still.
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => false, invoke: vi.fn(async () => null) }))

import { deletePersistedValue, getPersistedValue } from '@/lib/app-persistence'
import { APP_VALUE_KEYS } from '@/lib/persistence-keys'
import { setLanguage } from '@/workbench/lib/i18n'
import { SPLASH_MAX_MS, SPLASH_MIN_MS, StartupSplash, shouldShowStartupSplash, splashGoal } from './StartupSplash'

const percent = (): number => Number(screen.getByTestId('startup-splash-percent').textContent!.replace('%', ''))
const width = (): number => parseFloat(screen.getByTestId('startup-splash-fill').style.width)
// One act per tick, so the timers each render's effects set are there for the next tick.
async function advance(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 50) await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(50, left)) })
}

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

function mount(steps: Promise<unknown>[]) {
  return render(<StartupSplash version="2.0.0" steps={steps}><button data-testid="the-app">app</button></StartupSplash>)
}

beforeEach(() => {
  vi.useFakeTimers()
  setLanguage('zh')
  deletePersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('shouldShowStartupSplash', () => {
  it('every launch of a release build shows it', () => {
    expect(shouldShowStartupSplash('2.0.0', null)).toBe(true)
    expect(shouldShowStartupSplash('2.0.0', '1.16.0')).toBe(true)
    expect(shouldShowStartupSplash('2.0.0', '2.0.0')).toBe(true) // every launch
    expect(shouldShowStartupSplash('', null)).toBe(false)
  })
})

describe('splashGoal', () => {
  it('never full before the minimum, real progress after, creeps while stuck, full at the maximum', () => {
    expect(splashGoal(SPLASH_MIN_MS / 2, 4, 4)).toBeCloseTo(0.5)
    expect(splashGoal(SPLASH_MIN_MS, 4, 4)).toBe(1)
    expect(splashGoal(3000, 2, 4)).toBe(0.5)
    expect(splashGoal(3000, 0, 4)).toBeCloseTo(0.485)
    expect(splashGoal(SPLASH_MAX_MS, 0, 4)).toBe(1)
  })
})

describe('StartupSplash', () => {
  it('shown once: the bar and number climb with the steps, 准备好了！ at 100 %, then gone and remembered', async () => {
    const slow = deferred()
    mount([Promise.resolve(), Promise.resolve(), slow.promise, Promise.resolve()])
    expect(screen.getByTestId('startup-splash-text').textContent).toBe('正在启动中…')
    expect(percent()).toBe(0)
    await advance(500)
    const early = percent()
    expect(early).toBeGreaterThan(0)
    expect(Math.abs(width() - early)).toBeLessThanOrEqual(0.5)
    await advance(2000)
    // Three of four steps done: about 75 %, not finished.
    expect(percent()).toBeGreaterThanOrEqual(70)
    expect(percent()).toBeLessThan(100)
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(percent()))
    slow.resolve()
    await advance(700)
    expect(percent()).toBe(100)
    expect(width()).toBe(100)
    expect(screen.getByTestId('startup-splash-text').textContent).toBe('准备好了！')
    expect(getPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion)).toBeNull()
    await advance(1000)
    expect(screen.queryByTestId('startup-splash')).toBeNull()
    expect(getPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion)).toBe('2.0.0')
    expect(shouldShowStartupSplash('2.0.0', getPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion))).toBe(true)
    // The app was there all along and is usable now.
    expect(screen.getByTestId('the-app').closest('[inert]')).toBeNull()
  })

  it('the app underneath is inert while the splash shows', () => {
    mount([Promise.resolve()])
    expect(screen.getByTestId('the-app').closest('[inert]')).not.toBeNull()
  })

  it('finishes at the maximum even when a step never ends', async () => {
    mount([new Promise(() => {})])
    await advance(SPLASH_MAX_MS - 500)
    expect(percent()).toBeLessThan(100)
    await advance(1000)
    expect(percent()).toBe(100)
    await advance(1000)
    expect(screen.queryByTestId('startup-splash')).toBeNull()
  })

  it('a click or Enter skips only after the minimum', async () => {
    mount([new Promise(() => {})])
    await advance(500)
    fireEvent.click(screen.getByTestId('startup-splash'))
    fireEvent.keyDown(window, { key: 'Enter' })
    expect(screen.getByTestId('startup-splash').getAttribute('data-phase')).toBe('loading')
    await advance(SPLASH_MIN_MS)
    fireEvent.keyDown(window, { key: ' ' })
    expect(screen.getByTestId('startup-splash').getAttribute('data-phase')).toBe('leaving')
    expect(getPersistedValue(APP_VALUE_KEYS.startupSplashSeenVersion)).toBe('2.0.0')
    await advance(400)
    expect(screen.queryByTestId('startup-splash')).toBeNull()
  })

  it('motion: stripes and scale-out only when motion is wanted', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('reduce'), media: query, addEventListener() {}, removeEventListener() {} }))
    const reduced = mount([Promise.resolve()])
    expect(screen.getByTestId('startup-splash').hasAttribute('data-moving')).toBe(false)
    reduced.unmount()
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
    mount([Promise.resolve()])
    expect(screen.getByTestId('startup-splash').hasAttribute('data-moving')).toBe(true)
  })
})
