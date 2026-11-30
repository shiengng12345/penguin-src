// The 机器人 module's Tauri commands (src-tauri/src/bots/commands.rs). `bot_list`, `bot_history` and `bot_send` are
// also AI tools and take one `args` object; the others are the owner's alone and take named arguments. Errors are the
// bridge's one shape (`OpsError`, shown with `errorText`). Credentials come back in full: the owner's page shows them.
import { invoke } from '@tauri-apps/api/core'

import type { AnyMessage } from './card/cardApi'
import { docWords } from './card/cardModel'

export type BotKind = 'webhook' | 'app'
export type Platform = 'lark' | 'feishu'
export type CardColor = 'blue' | 'green' | 'orange' | 'red' | 'grey'
export const CARD_COLORS: readonly CardColor[] = ['blue', 'green', 'orange', 'red', 'grey']
export const MAX_BUTTONS = 5

export interface BridgeFailure { code: string; message_zh: string; message_en: string; retryable: boolean }
/** `ms`: how long Lark took to answer (none: nothing was asked of Lark). */
export interface LastTest { at: number; ok: boolean; error: BridgeFailure | null; ms?: number | null }

export interface BotSummary {
  id: string
  name: string
  kind: BotKind
  platform: Platform | null
  listen: boolean
  revision: number
  lastTest: LastTest | null
  updatedAt: number
  /** Messages it sent today (Malaysia time), counted in Rust over all kept history. */
  today: Tally
  /** Its newest sent message (none: never sent one). */
  lastSent: LastSent | null
}

export interface Tally { sent: number; failed: number; unknown: number }
export interface LastSent { at: number; summary: string; title: string | null; status: 'sent' | 'failed' | 'unknown' }

export type BotConfig =
  | { kind: 'webhook'; url: string; secret: string | null; keyword: string | null }
  | { kind: 'app'; platform: Platform; appId: string; appSecret: string; listen: boolean }

export interface BotDetail { id: string; name: string; config: BotConfig; revision: number; createdAt: number; updatedAt: number; lastTest: LastTest | null }
export interface Draft { name: string; config: BotConfig }

/** One step of an inbound command (or of a connection gap: `down`, `up`, `stopped`). */
export interface HistoryStep { step: string; at: number; who?: string; note?: string }

export type HistoryStatus =
  | 'sent' | 'failed' | 'unknown'
  | 'waiting' | 'running' | 'done' | 'refused' | 'cancelled' | 'expired'
  | 'open' | 'closed'

export interface HistoryEntry {
  id: number
  botId: string
  at: number
  /** `out`: a message sent; `in`: an @command; `gap`: the long connection was down. */
  direction: 'out' | 'in' | 'gap'
  /** `webhook`, `chat:<chat_id>`, `user:<open_id>` (or `listen` for a gap). */
  destination: string
  summary: string
  status: HistoryStatus
  error: BridgeFailure | null
  messageId: string | null
  /** `in`: who @'d the bot (an open_id). */
  actor?: string | null
  steps?: HistoryStep[]
  /** `out`: the message as the group saw it (a card's title and colour, its body or a text's words); none on older lines. */
  title?: string | null
  body?: string | null
  color?: CardColor | null
  /** Who caused it (none: saved before Penguin kept it, 来源未知); `sourceDetail`: the AI client or the Grafana rule. */
  source?: HistorySource | null
  sourceDetail?: string | null
}

export type HistorySource = 'owner' | 'retry' | 'ai' | 'grafana' | 'command' | 'listen'
/** The sources 动态 filters by (a gap's `listen` is not a send). */
export const HISTORY_SOURCES = ['owner', 'retry', 'ai', 'grafana', 'command', 'unknown'] as const

/** 动态's filters, applied in Rust over every kept line (bot_history's own arguments). */
export interface HistoryFilter {
  direction?: 'out' | 'in'
  problem?: boolean
  destination?: string
  since?: number
  source?: (typeof HISTORY_SOURCES)[number]
  query?: string
}

/** What a chat command does: one of Penguin's operations, nothing else. */
export type CommandOp = 'jenkins_status' | 'jenkins_build' | 'argocd_status' | 'argocd_sync' | 'argocd_restart' | 'grafana_alerts' | 'sls_errors' | 'help'
export const COMMAND_OPS: readonly CommandOp[] = ['jenkins_status', 'jenkins_build', 'argocd_status', 'argocd_sync', 'argocd_restart', 'grafana_alerts', 'sls_errors', 'help']
export const WRITE_OPS: readonly CommandOp[] = ['jenkins_build', 'argocd_sync', 'argocd_restart']
export const opWrites = (op: CommandOp): boolean => WRITE_OPS.includes(op)
export const opJobs = (op: CommandOp): boolean => op === 'jenkins_status' || op === 'jenkins_build'
export const opArgo = (op: CommandOp): boolean => op === 'argocd_status' || op === 'argocd_sync' || op === 'argocd_restart'

export interface Person { openId: string; name: string }
export interface ChatRef { chatId: string; name: string }

export interface Command {
  trigger: string
  op: CommandOp
  jobs: string[]
  params: string[]
  site: string | null
  env: string | null
  apps: string[]
  hours: number | null
  project: string | null
  logstore: string | null
  service: string | null
  minutes: number | null
  /** Empty: anyone in its chats. */
  people: Person[]
  /** Empty: every chat the bot is in (read commands only). */
  chats: ChatRef[]
  enabled: boolean
}

export interface CommandDetail { id: string; botId: string; command: Command; revision: number; createdAt: number; updatedAt: number; writes: boolean }

export interface ListenStatus {
  on: boolean
  state: 'off' | 'connecting' | 'connected' | 'waiting' | 'failed'
  since: number | null
  error: BridgeFailure | null
  gaps: HistoryEntry[]
}

export interface Member { openId: string; name: string }
export interface MemberPage { items: Member[]; pageToken: string | null; hasMore: boolean }

export interface Target { kind: 'chat' | 'user'; id: string }
export interface CardButton { text: string; url: string }
export type Message = { kind: 'text'; text: string } | { kind: 'card'; title: string; color: CardColor; body: string; buttons: CardButton[] }
export interface SendResult { status: 'sent' | 'failed' | 'unknown'; messageId: string | null; error: BridgeFailure | null }

export interface Profile { name: string; avatarUrl: string | null; openId: string | null }
export interface TestResult { status: 'ok' | 'failed'; checked: 'address' | 'credentials'; profile: Profile | null; error: BridgeFailure | null }
export interface Chat { chatId: string; name: string; avatarUrl: string | null }
/** `readAt`: when Lark was read (ms); Rust keeps a page 5 minutes. */
export interface ChatPage { items: Chat[]; pageToken: string | null; hasMore: boolean; readAt?: number }

export interface Template { id: string; name: string; kind: 'text' | 'card' | 'blocks'; body: Record<string, unknown>; createdAt: number; updatedAt: number }
export interface TemplateDraft { id?: string; name: string; kind: 'text' | 'card' | 'blocks'; body: Record<string, unknown> }

export const HISTORY_PAGE = 50

export const botList = (): Promise<BotSummary[]> => invoke('bot_list', { args: {} })
export const botHistory = (id: string, filter: HistoryFilter = {}, before?: number): Promise<HistoryEntry[]> =>
  invoke('bot_history', { args: { id, limit: HISTORY_PAGE, ...filter, ...(before === undefined ? {} : { before }) } })
/** `retry`: sent again with 重试 (its history line says so). */
export const botSend = (id: string, target: Target | null, message: AnyMessage, retry = false): Promise<SendResult> =>
  invoke('bot_send', { args: { id, ...(target ? { target } : {}), message }, ...(retry ? { retry } : {}) })

export const botGet = (id: string): Promise<BotDetail> => invoke('bot_get', { id })
export const botCreate = (draft: Draft): Promise<BotDetail> => invoke('bot_create', { draft })
export const botUpdate = (id: string, revision: number, draft: Draft): Promise<BotDetail> => invoke('bot_update', { id, revision, draft })
export const botDelete = (id: string, revision: number): Promise<void> => invoke('bot_delete', { id, revision })
export const botTest = (id: string): Promise<TestResult> => invoke('bot_test', { id })
export const botTestSend = (id: string, text: string): Promise<SendResult> => invoke('bot_test_send', { id, text })
export const botProfile = (id: string): Promise<Profile> => invoke('bot_profile', { id })
/** `fresh`: 刷新, read Lark even when Rust holds a page read in the last 5 minutes. */
export const botChats = (id: string, pageToken?: string, fresh = false): Promise<ChatPage> => invoke('bot_chats', { id, ...(pageToken ? { pageToken } : {}), ...(fresh ? { fresh } : {}) })
export const botCommands = (botId: string): Promise<CommandDetail[]> => invoke('bot_commands_list', { botId })
/** Adds (`id` null) or replaces the command at `revision`. */
export const botCommandSave = (botId: string, id: string | null, revision: number | null, command: Command): Promise<CommandDetail> => invoke('bot_command_save', { botId, id, revision, command })
export const botCommandDelete = (id: string, revision: number): Promise<void> => invoke('bot_command_delete', { id, revision })
export const botListenSet = (id: string, revision: number, on: boolean): Promise<BotDetail> => invoke('bot_listen_set', { id, revision, on })
export const botListenStatus = (id: string): Promise<ListenStatus> => invoke('bot_listen_status', { id })
export const botChatMembers = (id: string, chatId: string, pageToken?: string): Promise<MemberPage> => invoke('bot_chat_members', { id, chatId, ...(pageToken ? { pageToken } : {}) })
export const botTemplates = (): Promise<Template[]> => invoke('bot_templates_list')
export const botTemplateSave = (template: TemplateDraft): Promise<Template> => invoke('bot_template_save', { template })
export const botTemplateDelete = (id: string): Promise<void> => invoke('bot_template_delete', { id })

/** The words a person or Lark sees: what a keyword-gated webhook checks for its keyword. */
export function messageWords(message: AnyMessage): string {
  if (message.kind === 'blocks') return [message.doc.header.title, message.doc.header.subtitle, ...message.doc.header.tags.map((t) => t.text), docWords(message.doc)].join('\n')
  return message.kind === 'text' ? message.text : [message.title, message.body, ...message.buttons.map((b) => b.text)].join('\n')
}
