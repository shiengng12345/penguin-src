// Signing in to Alibaba Cloud with the company IDaaS (src-tauri aliyun_idaas): the window only reads the state Rust
// keeps and asks it to act. Rust opens the browser, holds the tokens and the temporary credentials; none comes here.
// One shared state for Settings › 连接与凭据, the SLS card and the logs page, kept current from Rust's
// `aliyun-idaas-changed` event and, while a sign-in waits for the browser, asked again every 2 s.
// Plan and mock: docs/upgrade/idaas-aliyun-login-plan-2026-11-30.md, idaas-aliyun-login-mock-2026-11-30.html.
import { useSyncExternalStore } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type IdaasLoginState = 'waiting' | 'done' | 'expired' | 'denied' | 'cancelled' | 'error'

export interface IdaasLogin {
  state: IdaasLoginState
  link: string
  userCode: string
  /** When the link stops working (unix seconds; milliseconds are accepted too). */
  expiresAt: number
  browserOpened: boolean
  error?: string
}

export interface IdaasRole { arn: string; accountName: string; accountId: string; templateName: string; roleName: string }

export type SlsAuthMode = 'idaas' | 'access_key'

export interface IdaasStatus {
  domain: string
  signedIn: boolean
  user?: { name?: string; email?: string }
  selectedRole?: { arn: string; accountName: string; accountId?: string; templateName: string; roleName: string }
  slsAuthMode: SlsAuthMode
  /** When the temporary credentials run out (unix seconds). */
  stsExpiresAt?: number
  login?: IdaasLogin
  /** The selected role's last credential exchange failed: why, as any error (unix seconds). Gone once one works. */
  lastExchangeError?: { code: string; message_zh: string; message_en: string; at: number }
}

/** The error code an SLS call answers with when the IDaaS sign-in has to be done again. */
export const IDAAS_LOGIN_REQUIRED = 'IDAAS_LOGIN_REQUIRED'
export const IDAAS_ROLE_REQUIRED = 'IDAAS_ROLE_REQUIRED'
/** IDaaS (or SLS) refused the role's temporary key, not the sign-in: the error says why; another role or the admin. */
const IDAAS_REFUSALS = new Set(['IDAAS_EXCHANGE_REFUSED', 'IDAAS_ROLE_NOT_AUTHORIZED', 'IDAAS_SCOPE_MISSING', 'IDAAS_SERVER_MISCONFIGURED', 'IDAAS_API_REFUSED', 'IDAAS_STS_REJECTED', 'IDAAS_FEDERATION_FINGERPRINT'])
export const isIdaasRefusal = (code: string | null | undefined): boolean => IDAAS_REFUSALS.has(code ?? '')

export const POLL_MS = 2000

/** A time Rust gave, in milliseconds (seconds and milliseconds both accepted). */
export const toMs = (at: number): number => (at < 1e12 ? at * 1000 : at)

/** An account id shortened as the mock shows it: 5754…4793. */
export const maskAccount = (id: string): string => (id.length > 8 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id)

const hasBackend = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window

let current: IdaasStatus | null = null
let started = false
let poll: ReturnType<typeof setInterval> | null = null
const listeners = new Set<() => void>()

function set(next: IdaasStatus | null): void {
  current = next
  for (const listener of listeners) listener()
  const waiting = next?.login?.state === 'waiting'
  if (waiting && poll === null) poll = setInterval(() => void refreshIdaas().catch(() => undefined), POLL_MS)
  if (!waiting && poll !== null) { clearInterval(poll); poll = null }
}

/** Asks Rust for the state again. */
export async function refreshIdaas(): Promise<IdaasStatus | null> {
  const next = (await invoke<IdaasStatus | null>('aliyun_idaas_status')) ?? null
  set(next)
  return next
}

function start(): void {
  if (started) return
  started = true
  if (hasBackend()) void listen<IdaasStatus>('aliyun-idaas-changed', (event) => set(event.payload ?? null)).catch(() => undefined)
  void refreshIdaas().catch(() => undefined)
}

/** The IDaaS state; null until Rust first answers (or when this build has no IDaaS). */
export function useIdaas(): IdaasStatus | null {
  return useSyncExternalStore((listener) => { start(); listeners.add(listener); return () => listeners.delete(listener) }, () => current, () => current)
}

/** Starts a sign-in: Rust opens the browser when `openBrowser`, otherwise only makes the link. */
export async function startIdaasLogin(openBrowser: boolean): Promise<IdaasLogin> {
  const login = await invoke<IdaasLogin>('aliyun_idaas_start_login', { openBrowser })
  if (current) set({ ...current, login })
  else set({ domain: '', signedIn: false, slsAuthMode: 'idaas', login })
  return login
}

/** 再打开一次: the waiting link again, in the browser (same code, Rust checks the host). */
export async function reopenIdaasLink(): Promise<IdaasLogin> {
  const login = await invoke<IdaasLogin>('aliyun_idaas_open_login_link')
  if (current) set({ ...current, login })
  return login
}

const then = (command: string, args?: Record<string, unknown>) => async (): Promise<void> => { await invoke(command, args); await refreshIdaas() }

export const cancelIdaasLogin = (): Promise<void> => then('aliyun_idaas_cancel_login')()
export const listIdaasRoles = (): Promise<IdaasRole[]> => invoke<IdaasRole[] | null>('aliyun_idaas_list_roles').then((roles) => roles ?? [])
export const selectIdaasRole = (arn: string): Promise<void> => then('aliyun_idaas_select_role', { arn })()
export const setIdaasDomain = (domain: string): Promise<void> => then('aliyun_idaas_set_domain', { domain })()
export const signOutIdaas = (): Promise<void> => then('aliyun_idaas_sign_out')()
export const setSlsAuthMode = (mode: SlsAuthMode): Promise<void> => then('sls_set_auth_mode', { mode })()

/** For tests: as if the page had just loaded. */
export function resetIdaasForTests(): void {
  started = false
  set(null)
}
