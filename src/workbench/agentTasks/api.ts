// Agent 任务's Tauri commands (src-tauri/src/agent_tasks/commands.rs). Listing runs and reading one run are the same
// Rust functions the AI tools agent_tasks_list / agent_task_report run; starting, stopping, templates and deleting
// are the owner's alone (no AI tool).
import { invoke } from '@tauri-apps/api/core'

export type Agent = 'claude' | 'codex' | 'gemini'
export type RunStatus = 'running' | 'done' | 'partial' | 'failed' | 'stopped'
export type Severity = 'P0' | 'P1' | 'P2' | 'P3'
export type Certainty = 'confirmed' | 'likely' | 'insufficient'
export type Compare = 'new' | 'still' | 'fixed'
export type TargetKind = 'none' | 'alert' | 'pod' | 'app'

export interface Template {
  id: string
  name: string
  builtin: boolean
  kind: string
  instructions: string
  target: TargetKind
  tools: string[]
  maxMinutes: number
  maxToolCalls: number
  updatedAt: number
}

export interface Target { kind: string; name: string; detail: string }

export interface Evidence { text: string; requestId?: string | null; link?: string | null }
export interface Finding { key: string; severity: Severity; module: string; title: string; evidence: Evidence[]; certainty: Certainty; suggestion: string; compare?: Compare | null }
export interface Draft { action: 'rollback' | 'restart_pod' | 'rerun_jenkins' | 'send_lark'; label: string; reason: string; /** The app / job the agent named (the popup reads it again). */ target?: string }
export interface Report { summary: string; findings: Finding[]; incomplete: string[]; drafts: Draft[]; startedAt?: string | null; parsed: boolean; previousRun?: string | null }

export interface Usage { ms: number; toolCalls: number; turns?: number | null; costUsd?: number | null; inputTokens?: number | null; outputTokens?: number | null }

export interface Run {
  id: string
  templateId: string
  templateName: string
  site: string
  env: string
  target?: Target | null
  agent: Agent
  origin: string
  status: RunStatus
  startedAt: number
  endedAt?: number | null
  maxMinutes: number
  maxToolCalls: number
  usage: Usage
  denied: number
  report?: Report | null
  error?: string | null
  errorDetail?: string | null
}

export type AgentEvent =
  | { kind: 'step'; id: string; tool: string; args: unknown }
  | { kind: 'stepDone'; id: string; ok: boolean; text: string }
  | { kind: 'denied'; id?: string | null; tool: string }
  | { kind: 'said'; text: string }
  | { kind: 'final'; text: string }
  | { kind: 'usage'; turns?: number | null; ms?: number | null; costUsd?: number | null; inputTokens?: number | null; outputTokens?: number | null }
  | { kind: 'failed'; message: string }
  | { kind: 'raw'; line: string }

export interface Stamped { seq: number; at: number; event: AgentEvent }
export interface RunDetail { run: Run; events: Stamped[] }

export interface AgentStatus { agent: Agent; path?: string | null; version?: string | null; signedIn?: boolean | null; canRun: boolean; signInCommand?: string | null }
export interface CliStatus { agents: AgentStatus[]; defaultAgent?: Agent | null; launcher: boolean }

export interface StartRequest { templateId: string; site: string; env: string; target?: Target | null; agent?: Agent | null; origin?: string }

export const startRun = (request: StartRequest): Promise<Run> => invoke<Run>('agent_task_start', { request })
export const stopRun = (id: string): Promise<boolean> => invoke<boolean>('agent_task_stop', { id })
export const listRuns = (filter: { templateId?: string; site?: string; env?: string; limit?: number } = {}): Promise<Run[]> => invoke<Run[]>('agent_task_runs', { filter })
export const readRun = (id: string): Promise<RunDetail> => invoke<RunDetail>('agent_task_run', { id })
export const deleteRun = (id: string): Promise<boolean> => invoke<boolean>('agent_task_run_delete', { id })
export const listTemplates = (): Promise<Template[]> => invoke<Template[]>('agent_task_templates')
export const saveTemplate = (template: Template): Promise<Template> => invoke<Template>('agent_task_template_save', { template })
export const deleteTemplate = (id: string): Promise<boolean> => invoke<boolean>('agent_task_template_delete', { id })
export const readOnlyTools = (): Promise<string[]> => invoke<string[]>('agent_task_tools')
export const cliStatus = (): Promise<CliStatus> => invoke<CliStatus>('agent_cli_status')
export const setDefaultAgent = (agent: Agent): Promise<void> => invoke<void>('agent_default_set', { agent })

/** The Rust error text's code (`NOT_READY`, `BUSY`, `INVALID: target`, …). */
export function errorCode(error: unknown): string {
  const text = typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
  return text.split(':')[0]!.trim()
}
