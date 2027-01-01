// The AI bridge's Tauri commands (src-tauri/src/ai_bridge; src-tauri/src/sase_gate: the network check). The setters exist only here,
// in the app's own UI: no MCP tool reaches them.
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

import type { Json, KeyOrder, Step } from '../components/json/jsonLines'

export type Perm = 'deny' | 'ask' | 'allow'

export interface PermOverride { site: string; env: string | null; perm: Perm }

export interface CapabilityRow {
  module: string
  op: string
  default: Perm
  needsSite: boolean
  perm: Perm
  invalid: boolean
  overrides: PermOverride[]
  tools: string[]
}

export interface LocalizedText { zh: string; en: string }

/** One value in the readable view. `change`: before/after of one edited item (null: it did not exist / it goes). */
export type ReadableValue =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'bool'; value: boolean }
  | { kind: 'link'; url: string; text: string | null }
  | { kind: 'change'; before: string | null; after: string | null }

export interface ReadableRow {
  label: LocalizedText
  /** The argument's own name (FPMS_NT_SERVICES), shown small under the label. */
  rawKey: string | null
  value: ReadableValue
  change: 'add' | 'change' | 'remove' | null
  /** `penguin`: a fact Penguin knows itself (a saved connection's name), not something the AI said. */
  source: 'ai' | 'penguin'
}

/** `note`: one line under the rows, in both languages (a row's value is one text for both). */
export interface ReadableSection { title: LocalizedText; rows: ReadableRow[]; note?: LocalizedText }

/** One secret a vault_patch writes (Rust's `readable::SecretCard`): its whole JSON now and after the write, keys in the
 *  order Vault keeps them (sorted at every level). JSON.parse puts integer-like keys ("10", "2") first in a JS object:
 *  for such objects Rust sends Vault's order in `beforeOrder` / `afterOrder`, and the popup draws by it.
 *  shortcut: whole numbers past 2^53 are rounded by JSON.parse; Rust warns about such numbers. */
export interface SecretCard {
  mount: string
  path: string
  /** The version read; a write makes `base + 1`. */
  base: number
  /** Something is written to this secret. */
  writes: boolean
  before: Json
  after: Json
  /** What the JSON cannot show (a value already there, a field holding JSON as text). */
  notes: LocalizedText[]
  /** Fields holding JSON as text to open for reading, each as its steps (JSON.parse keeps the text's own order, which
   *  Vault keeps too). Rust lists only those that then still read exactly as stored. */
  opened?: Step[][]
  /** Where each `set` writes: kept open and marked, also when the value reads the same as now. */
  sets?: Step[][]
  /** Objects of `before` / `after` whose keys a JS object would hold in another order than Vault's: their steps from
   *  the root and all their keys in Vault's order (absent when none). */
  beforeOrder?: KeyOrder[]
  afterOrder?: KeyOrder[]
}

export type WarningLevel = 'info' | 'warn' | 'danger'

/** The request in plain words, built by Rust for the capabilities it knows (src-tauri/src/ai_bridge). */
export interface Readable {
  headline: LocalizedText
  /** `derivedFrom`: where the site and env were read from when the call has none of its own ("SITE / ENV_TYPE"). */
  place: { site: string | null; env: string | null; derivedFrom: string | null } | null
  badge: LocalizedText | null
  sections: ReadableSection[]
  warnings: Array<{ level: WarningLevel; text: LocalizedText }>
  /** The reason card's title when it is not the AI's own word (a change through the platform: 原因). */
  reasonTitle?: LocalizedText
  /** vault_patch: one card per secret, drawn on the first screen in place of the strip. */
  cards?: SecretCard[]
  /** One quiet line under the cards. */
  note?: LocalizedText
}

/** One of the first screen's three cells (Rust's `readable::Fact`). */
export interface Fact {
  label: LocalizedText
  value: LocalizedText
  sub: LocalizedText | null
  /** `nobody`: nothing was found (「看不出」), no one's word: no tag. */
  source: 'ai' | 'penguin' | 'nobody'
}

/** The first screen: 环境 / 服务·对象 / 动作 and what the call is (Rust's `readable::facts`, the one rule for every tool). */
export interface Facts {
  /** The call in one sentence, without the place (the 环境 cell has it). */
  sentence: LocalizedText
  /** Site and env as chips; empty: the 环境 cell shows `place.value`. */
  chips: string[]
  place: Fact
  object: Fact
  action: Fact
  /** Changes (old → new), lists, bodies, the branch: shown on the first screen. */
  strip: ReadableRow[]
}

export interface ConfirmSummary {
  title: string
  target: string
  operation: string
  payloadPreview: string
  diff: [string, string] | null
  aiReason: string | null
  /** Absent from older builds: the dialog then humanises `payloadPreview` itself. */
  readable?: Readable | null
  /** Added by Rust for every request it shows; absent: the dialog has no fact cells. */
  facts?: Facts | null
}

export interface ConfirmRequest {
  id: string
  client: string
  tool: string
  capability: string
  site: string | null
  env: string | null
  summary: ConfirmSummary
  timeoutSeconds: number
  /** Rust offers "don't ask again for 1 hour" only for operations that are not Deny by default, not destructive, and do not always ask (an AI send). */
  canRemember: boolean
}

export interface AuditEntry {
  id: number
  at: number
  client: string
  tool: string
  capability: string
  site: string | null
  env: string | null
  title: string
  target: string
  operation: string
  payloadShape: string
  aiReason: string | null
  decision: string
  outcome: string | null
  errorCode: string | null
  durationMs: number | null
}

export interface AuditPage { entries: AuditEntry[]; limit: number; offset: number; total: number }

/** `kind`: only calls stopped before they ran (`refused`), or only those that ran, or were called wrongly, and failed. */
export interface AuditQuery { limit?: number; offset?: number; problemsOnly?: boolean; kind?: 'refused' | 'failed'; module?: string; text?: string }

/** One day of the log as counts: what became of the calls, and how many fell in each hour (`problems`: not gone through). */
export interface AuditSummary { total: number; done: number; rejected: number; blocked: number; failed: number; hours: Array<{ total: number; problems: number }> }

// The network check (src-tauri/src/sase_gate): every configured intranet address, checked every few seconds.
export type NetModule = 'vault' | 'argocd' | 'jenkins' | 'grafana' | 'platform' | 'extra'
export type NetState = 'up' | 'down' | 'checking'
export type NetReason =
  | { kind: 'dns'; detail: string }
  | { kind: 'timeout'; seconds: number }
  | { kind: 'refused' }
  | { kind: 'error'; detail: string }

export interface NetCheck {
  module: NetModule
  /** null: one for every site (Jenkins, Grafana, an extra address). */
  site: string | null
  env: string | null
  /** module 'extra': the address as the owner typed it in Settings; null otherwise. */
  extra: string | null
  /** host:port */
  target: string
  state: NetState
  /** The last round's own result; null before the first round. */
  ok: boolean | null
  latencyMs: number | null
  reason: NetReason | null
  /** Failed rounds in a row. */
  fails: number
  /** Wall-clock ms it turned down; set only while state is 'down'. */
  downSince: number | null
  checkedAt: number | null
  /** The user pressed 仍然打开 for this outage: the AI is not refused for this row until it answers or a new outage starts. */
  openedAnyway: boolean
}

export interface NetworkRound { at: number; ok: boolean; up: number; total: number }

export interface NetworkStatus {
  lastRoundAt: number | null
  roundEverySeconds: number
  /** Failed rounds in a row before a service counts as down (3). */
  failsToDown: number
  /** checks with state 'up' / all checks. */
  up: number
  total: number
  checks: NetCheck[]
  /** The recent rounds, oldest first. */
  timeline: NetworkRound[]
}

export interface NetworkConfig { extraTargets: string[] }

export const listPermissions = (): Promise<CapabilityRow[]> => invoke<CapabilityRow[]>('ai_permissions_list')

export const setPermission = (module: string, op: string, perm: Perm, site: string | null = null, env: string | null = null): Promise<void> =>
  invoke<void>('ai_permission_set', { module, op, site, env, perm })

export const resetPermission = (module: string, op: string, site: string | null = null, env: string | null = null): Promise<void> =>
  invoke<void>('ai_permission_reset', { module, op, site, env })

export const listAudit = (query: AuditQuery): Promise<AuditPage> => invoke<AuditPage>('ai_audit_list', { query })
/** `since`: the day's start on this computer's clock, in milliseconds. */
export const auditSummary = (since: number): Promise<AuditSummary> => invoke<AuditSummary>('ai_audit_summary', { since })

/** The dialog is mounted: returns requests already waiting. */
export const confirmReady = (): Promise<ConfirmRequest[]> => invoke<ConfirmRequest[]>('ai_confirm_ready')

export const respondConfirm = (id: string, approve: boolean, rememberHour: boolean): Promise<boolean> =>
  invoke<boolean>('ai_confirm_respond', { id, approve, rememberHour })

export const onConfirm = (handler: (request: ConfirmRequest) => void): Promise<UnlistenFn> =>
  listen<ConfirmRequest>('ai-confirm', (event) => handler(event.payload))

export const onConfirmWithdrawn = (handler: (id: string) => void): Promise<UnlistenFn> =>
  listen<string>('ai-confirm-withdrawn', (event) => handler(event.payload))

/** The first call also starts the check and the AI bridge in Rust. */
export const networkStatus = (): Promise<NetworkStatus> => invoke<NetworkStatus>('sase_gate_status')
export const networkRecheck = (): Promise<NetworkStatus> => invoke<NetworkStatus>('sase_gate_recheck')
/** 仍然打开 on a row's card: the AI is let through for that row while this outage (its downSince) lasts. */
export const networkOpenAnyway = (check: Pick<NetCheck, 'module' | 'site' | 'env' | 'downSince'>): Promise<NetworkStatus> =>
  invoke<NetworkStatus>('sase_gate_open_anyway', { module: check.module, site: check.site, env: check.env, downSince: check.downSince })
export const networkDiagnostics = (): Promise<string> => invoke<string>('sase_gate_diagnostics')
export const networkConfig = (): Promise<NetworkConfig> => invoke<NetworkConfig>('sase_gate_config_get')
export const setNetworkConfig = (config: NetworkConfig): Promise<NetworkConfig> => invoke<NetworkConfig>('sase_gate_config_set', { config })
/** Resolves to a no-op when events cannot be heard (no Tauri). */
export const onNetwork = (handler: (status: NetworkStatus) => void): Promise<UnlistenFn> =>
  listen<NetworkStatus>('network-check', (event) => handler(event.payload)).catch(() => () => {})
