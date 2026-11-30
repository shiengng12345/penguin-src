// The Lark sign-in's Tauri commands (src-tauri/src/lark_login). The window only reads the state Rust keeps and asks
// it to act: Rust opens the sign-in link in the browser after checking its host; the page never builds a Lark URL.
// One shared state for the gate, Settings › Lark 登录 and the account menu, kept current from Rust's `lark-login` event.
import { useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type FieldValue = { state: 'value'; value: string } | { state: 'scope_missing' } | { state: 'empty' } | { state: 'hidden' }

export interface LarkProfile {
  email: FieldValue
  enterpriseEmail: FieldValue
  employeeNo: FieldValue
  mobile: FieldValue
  department: FieldValue
  departmentIds: string[]
  jobTitle: FieldValue
  manager: FieldValue
  fetchedAt: number | null
  contactCode: number | null
}

export interface LarkIdentity {
  name: string | null
  enName: string | null
  avatar: string | null
  scope: string
  missingScopes: string[]
  statusMessage: string | null
  signedInAt: number
  verifiedAt: number
  profile: LarkProfile
}

export type LoginPhase = 'not_set_up' | 'app_unavailable' | 'checking' | 'waiting' | 'signed_in' | 'grace' | 'offline' | 'signed_out'

export interface LoginStatus {
  phase: LoginPhase
  identity: LarkIdentity | null
  tenantTail: string | null
  validUntil: number | null
  nextCheckAt: number | null
  reason: { code: string; larkCode: number | null; scopes: string[]; lastName: string | null } | null
  transientCode: number | null
  flow: { userCode: string; verificationUrl: string; expiresAt: number; interval: number } | null
  requestedScopes: string[]
  addedByLark: string
}

/** Penguin's backend is there (a harness or a test page has none: nothing to guard, Rust's filter is the gate). */
export const hasBackend = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

/** No Penguin backend answered: the page behaves as a build without the sign-in. */
const NONE: LoginStatus = { phase: 'not_set_up', identity: null, tenantTail: null, validUntil: null, nextCheckAt: null, reason: null, transientCode: null, flow: null, requestedScopes: [], addedByLark: '' }

let current: LoginStatus | null = null
let started = false
const listeners = new Set<() => void>()

function set(next: LoginStatus): void {
  current = next
  for (const listener of listeners) listener()
}

/** Penguin did not say the state: the gate stays up (Rust refuses every other command anyway) and asks again. */
const FAILED: LoginStatus = { ...NONE, phase: 'signed_out', reason: { code: 'status_failed', larkCode: null, scopes: [], lastName: null } }
const RETRY_MS = 3000
let asking = false
let retry: ReturnType<typeof setTimeout> | null = null

function ask(): void {
  if (asking) return
  asking = true
  invoke<LoginStatus>('lark_login_status')
    .then((next) => set(next ?? FAILED))
    .catch(() => {
      set(FAILED)
      if (retry === null) retry = setTimeout(() => { retry = null; ask() }, RETRY_MS)
    })
    .finally(() => { asking = false })
}

type Internals = { invoke: (...args: unknown[]) => Promise<unknown>; larkWatched?: boolean }

/** Every command Rust refuses with LOGIN_REQUIRED (the gate closed meanwhile: the grace ran out during a sleep) makes
 *  the page ask for the state again, so the gate shows at once instead of a workbench whose every action fails. */
export function watchRefusals(internals: Internals | undefined): void {
  if (!internals || typeof internals.invoke !== 'function' || internals.larkWatched) return
  const original = internals.invoke.bind(internals)
  try {
    internals.invoke = async (...args: unknown[]): Promise<unknown> => {
      try {
        return await original(...args)
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code
        if (code === 'LOGIN_REQUIRED' || code === 'LOGIN_CHECKING') ask()
        throw error
      }
    }
    internals.larkWatched = true
  } catch {
    // The packaged app's Tauri internals are read-only: the gate then comes up from Rust's `lark-login` event instead.
  }
}

function start(): void {
  if (started) return
  started = true
  if (!hasBackend()) { set(NONE); return }
  void listen<LoginStatus>('lark-login', (event) => set(event.payload)).catch(() => undefined)
  watchRefusals((window as unknown as { __TAURI_INTERNALS__?: Internals }).__TAURI_INTERNALS__)
  ask()
}

/** The sign-in's state; null until Rust first answers. */
export function useLarkLogin(): LoginStatus | null {
  return useSyncExternalStore((listener) => { start(); listeners.add(listener); return () => listeners.delete(listener) }, () => current, () => current)
}

/** Resolves once Rust first says the state (the startup splash's last step). */
export function larkLoginKnown(): Promise<void> {
  start()
  if (current) return Promise.resolve()
  return new Promise((resolve) => {
    const heard = (): void => { listeners.delete(heard); resolve() }
    listeners.add(heard)
  })
}

/** For tests: as if the page had just loaded. */
export function resetLarkLoginForTests(): void {
  started = false
  current = null
}

/** For tests and the screenshot harness: the state as if Rust had said it. */
export function setLarkLoginForTests(next: LoginStatus | null): void {
  started = true
  current = next
  for (const listener of listeners) listener()
}

const act = (command: string) => async (): Promise<void> => { const next = await invoke<LoginStatus | null>(command); if (next) set(next) }

export const beginLogin = act('lark_login_begin')
export const cancelLogin = act('lark_login_cancel')
export const recheckLogin = act('lark_login_recheck')
export const signOut = act('lark_login_sign_out')
export const reopenBrowser = (): Promise<void> => invoke<void>('lark_login_open_browser')

/** Signed in now (the grace included). */
export const signedIn = (status: LoginStatus | null): boolean => status?.phase === 'signed_in' || status?.phase === 'grace'
