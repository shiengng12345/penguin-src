// The words for Agent 任务's codes (severity, certainty, compare, status, drafts, targets, built-in templates, errors):
// one catalog key per code, so no key is built from text at run time.
import type { Certainty, Compare, Draft, RunStatus, Severity, Template } from './api'
import type { Outcome } from './model'
import { a, type AgentTasksKey } from './strings'

const SEV: Record<Severity, AgentTasksKey> = { P0: 'sev.p0', P1: 'sev.p1', P2: 'sev.p2', P3: 'sev.p3' }
const CERT: Record<Certainty, AgentTasksKey> = { confirmed: 'cert.confirmed', likely: 'cert.likely', insufficient: 'cert.insufficient' }
const CMP: Record<Compare, AgentTasksKey> = { new: 'cmp.new', still: 'cmp.still', fixed: 'cmp.fixed' }
const STATUS: Record<RunStatus, AgentTasksKey> = { running: 'status.running', done: 'status.done', partial: 'status.partial', failed: 'status.failed', stopped: 'status.stopped' }
const DRAFT: Record<Draft['action'], AgentTasksKey> = { rollback: 'draft.rollback', restart_pod: 'draft.restart_pod', rerun_jenkins: 'draft.rerun_jenkins' }
const TARGET: Record<string, AgentTasksKey> = { none: 'target.none', app: 'target.app', pod: 'target.pod', alert: 'target.alert' }
const TITLE: Record<Outcome, AgentTasksKey> = { running: 'triage.title.running', found: 'triage.title.found', clear: 'triage.title.clear', partial: 'triage.title.partial', stopped: 'triage.title.stopped', failed: 'triage.title.failed' }
const TEMPLATE: Record<string, [AgentTasksKey, AgentTasksKey]> = {
  patrol: ['tpl.patrol.name', 'tpl.patrol.lead'], alert: ['tpl.alert.name', 'tpl.alert.lead'], pod: ['tpl.pod.name', 'tpl.pod.lead'], release: ['tpl.release.name', 'tpl.release.lead'],
}
// The Rust error codes the pages word (src-tauri/src/agent_tasks).
const ERROR: Record<string, AgentTasksKey> = {
  NOT_READY: 'error.not_ready', BUSY: 'error.busy', NO_LAUNCHER: 'error.no_launcher', INVALID: 'error.invalid', SECRET_IN_TEMPLATE: 'error.secret_in_template', // i18n-ignore: codes
  TOO_MANY_TEMPLATES: 'error.too_many_templates', BUILTIN: 'error.builtin', // i18n-ignore: codes
}

export const sevWord = (s: Severity): string => a(SEV[s])
export const certWord = (c: Certainty): string => a(CERT[c])
export const cmpWord = (c: Compare): string => a(CMP[c])
export const statusWord = (s: RunStatus): string => a(STATUS[s])
export const draftWord = (d: Draft['action']): string => a(DRAFT[d])
/** A draft this build has words for: a run saved by an older build may hold one it no longer offers (send_lark). */
export const knownDraft = (d: Draft): boolean => Object.prototype.hasOwnProperty.call(DRAFT, d.action)
export const targetWord = (kind: string): string => a(TARGET[kind] ?? 'target.none')
export const outcomeTitle = (o: Outcome): string => a(TITLE[o])
export const templateName = (t: Template): string => (t.builtin && TEMPLATE[t.kind] ? a(TEMPLATE[t.kind]![0]) : t.name)
export const templateLead = (t: Template): string => (t.builtin && TEMPLATE[t.kind] ? a(TEMPLATE[t.kind]![1]) : t.instructions)
/** A known error code's sentence, or `null`. */
export const errorWord = (code: string): string | null => (ERROR[code] ? a(ERROR[code]!) : null)

/** The drafts each in-page card can open (the confirm popups that page has). */
// No 回滚 draft anywhere (owner 2026-11-30: no rollback in the UI).
export const POD_DRAFTS: Draft['action'][] = ['restart_pod', 'rerun_jenkins'] // i18n-ignore: codes
/** The pod popup opens these itself (restart). */
export const POD_PAGED: Draft['action'][] = ['restart_pod'] // i18n-ignore: codes
