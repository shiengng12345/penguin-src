// The AI bridge's Tauri commands (src-tauri/src/ai_bridge, src-tauri/src/sase_gate). The setters exist only here,
// in the app's own UI: no MCP tool reaches them.
import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'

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

export interface ConfirmSummary {
  title: string
  target: string
  operation: string
  payloadPreview: string
  diff: [string, string] | null
  aiReason: string | null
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

export type GatePhase = 'checking' | 'open' | 'blocked'

export interface GateTarget {
  target: string
  dns: { Ok: string[] } | { Err: string }
  addrs: Array<{ addr: string; inRange: boolean; tcp: string }>
  ok: boolean
}

export interface GateStatus {
  phase: GatePhase
  open: boolean
  failures: number
  overrideUntil: number | null
  overrideAvailableAt: number | null
  lastRoundAt: number | null
  saseRunning: boolean | null
  targets: GateTarget[]
  roundEverySeconds: number
  /** The recent rounds, oldest first: when, and whether the intranet answered. */
  timeline: Array<{ at: number; ok: boolean }>
}

export interface GateConfig { ranges: string[]; extraTargets: string[] }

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

export const gateStatus = (): Promise<GateStatus> => invoke<GateStatus>('sase_gate_status')
export const gateRecheck = (): Promise<GateStatus> => invoke<GateStatus>('sase_gate_recheck')
export const gateOverride = (): Promise<GateStatus> => invoke<GateStatus>('sase_gate_override')
export const gateOpenSase = (): Promise<void> => invoke<void>('sase_gate_open_sase')
export const gateDiagnostics = (): Promise<string> => invoke<string>('sase_gate_diagnostics')
export const gateConfig = (): Promise<GateConfig> => invoke<GateConfig>('sase_gate_config_get')
export const setGateConfig = (config: GateConfig): Promise<GateConfig> => invoke<GateConfig>('sase_gate_config_set', { config })

/** Resolves to a no-op when events cannot be heard (no Tauri): the gate then follows its status calls alone. */
export const onGate = (handler: (status: GateStatus) => void): Promise<UnlistenFn> =>
  listen<GateStatus>('sase-gate', (event) => handler(event.payload)).catch(() => () => {})
