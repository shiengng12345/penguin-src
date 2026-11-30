// 告警推送's Tauri commands (src-tauri/src/ops/grafana/push/commands.rs): the owner's alone, with named arguments.
// Rules are standing authority to send, so no AI tool changes one; the AI only reads them (grafana_push_rules_read).
import { invoke } from '@tauri-apps/api/core'

import type { OpsError } from '../opsApi'

export type PushSeverity = 'critical' | 'warning' | 'info' | 'other'
export const PUSH_SEVERITIES: readonly PushSeverity[] = ['critical', 'warning', 'info', 'other']
export const RENOTIFY_HOURS = [0, 1, 4, 12, 24] as const

export interface PushMatcher { key: string; op: '=' | '=~'; value: string }
export interface PushQuiet { start: string; end: string }

/** A rule as the form sends it and Rust keeps it. Nothing is preset: the drawer starts empty. */
export interface PushRule {
  name: string
  enabled: boolean
  mode: 'new' | 'ongoing'
  severities: PushSeverity[]
  folders: string[]
  matchers: PushMatcher[]
  includeBroken: boolean
  botId: string
  chatId: string | null
  chatName: string | null
  quiet: PushQuiet | null
  renotifyHours: number
  sendResolved: boolean
  /** A card template the alerts go as (absent: the built-in card). */
  card?: PushCard | null
}

/** The alert's fields a template variable can take (Rust: push/card.rs FIELDS). */
export const ALERT_FIELDS = ['title', 'name', 'severity', 'status', 'summary', 'started', 'lasted', 'folder', 'rule', 'link'] as const
export type AlertField = (typeof ALERT_FIELDS)[number]
/** `vars`: variable name → alert field. */
export interface PushCard { templateId: string; vars: Record<string, string> }

export interface PushRuleDetail { id: string; rule: PushRule; revision: number; createdAt: number; updatedAt: number }
export interface PushRuleView extends PushRuleDetail { botName: string | null; botKind: 'webhook' | 'app' | null; /** The bot hears its cards' buttons (已知道, 静音 1 小时). */ botListens: boolean; sentToday: number }

/** `acked` / `muted`: 已知道 / 静音 1 小时 pressed on a card (only Penguin's sending changed). */
export interface PushLogEntry { id: number; at: number; alert: string; outcome: 'sent' | 'failed' | 'unknown' | 'held' | 'acked' | 'muted'; error: OpsError | null }

export type PushVerdict = 'send' | 'sent' | 'quiet' | 'remind' | 'old' | 'broken' | 'silenced'
export interface PushPreviewItem { fingerprint: string; name: string; severity: PushSeverity; folder: string | null; startsAt: string; verdict: PushVerdict }

export interface DigestAlert { fingerprint: string; name: string; severity: PushSeverity; startsAt: string }
export interface DigestOffer { ruleId: string; ruleName: string; quiet: boolean; alerts: DigestAlert[] }
export interface DigestSent { ruleId: string; outcome: 'sent' | 'failed' | 'unknown' | 'held' }

export interface PushSendResult { status: 'sent' | 'failed' | 'unknown'; messageId: string | null; error: OpsError | null }

export const pushRules = (): Promise<PushRuleView[]> => invoke('grafana_push_rules_list')
export const pushRuleGet = (id: string): Promise<PushRuleDetail> => invoke('grafana_push_rules_get', { id })
/** Creates (`id` null) or replaces the rule at `revision`. */
export const pushRuleSave = (id: string | null, revision: number | null, rule: PushRule): Promise<PushRuleDetail> => invoke('grafana_push_rules_save', { id, revision, rule })
export const pushRuleDelete = (id: string, revision: number): Promise<void> => invoke('grafana_push_rules_delete', { id, revision })
export const pushPreview = (id: string | null, rule: PushRule): Promise<PushPreviewItem[]> => invoke('grafana_push_rules_preview', { id, rule })
export const pushTestSend = (rule: PushRule): Promise<PushSendResult> => invoke('grafana_push_rules_test_send', { rule })
export const pushLog = (id: string): Promise<PushLogEntry[]> => invoke('grafana_push_rules_log', { id })
export const pushDigestPending = (): Promise<DigestOffer[]> => invoke('grafana_push_rules_digest_pending')
/** The answer to 你不在时: the rules to send for (none: 不用了). */
export const pushDigestSend = (ruleIds: string[]): Promise<DigestSent[]> => invoke('grafana_push_rules_digest_send', { ruleIds })
