// 卡片积木: the card builder's block model, as Rust keeps it (src-tauri/src/bots/blocks.rs). Rust is the one
// implementation: it checks, fills {{variables}}, compiles to Lark card JSON 1.0, measures and warns (`botCardPreview`);
// the page only edits the model and draws it.
import { invoke } from '@tauri-apps/api/core'

import type { Message, Template } from '../botsApi'

/** Lark's official header colours (nothing else is offered). */
export const HEADER_COLORS = ['blue', 'wathet', 'turquoise', 'green', 'yellow', 'orange', 'red', 'carmine', 'violet', 'purple', 'indigo', 'grey', 'default'] as const
export type HeaderColor = (typeof HEADER_COLORS)[number]
export const TAG_COLORS = ['neutral', 'blue', 'turquoise', 'lime', 'orange', 'violet', 'indigo', 'wathet', 'green', 'yellow', 'red', 'purple', 'carmine'] as const
export type TagColor = (typeof TAG_COLORS)[number]
/** Lark markdown `<font color=…>` in card JSON 1.0 takes these only. */
export const TEXT_COLORS = ['green', 'red', 'grey'] as const

export const MAX_BLOCKS = 50
export const MAX_TAGS = 3
export const MAX_FIELDS = 10
export const MAX_LINK_BUTTONS = 5

export type Align = 'left' | 'center' | 'right'
export type ButtonStyle = 'primary' | 'default' | 'danger'

export interface Tag { text: string; color: TagColor }
export interface Header { title: string; subtitle: string; color: HeaderColor; tags: Tag[] }
export interface Field { key: string; value: string }
export interface LinkButton { text: string; url: string; style: ButtonStyle }
/** `weight`: 1–5, the column's share of the width. */
export interface Column { weight: number; blocks: Block[] }

/** One block; `id` is the page's handle (Lark never sees it): ascii letters, digits, _ and -, at most 32. */
export type Block =
  | { type: 'markdown'; id: string; text: string; align: Align }
  | { type: 'columns'; id: string; columns: Column[] }
  | { type: 'fields'; id: string; fields: Field[]; short: boolean }
  | { type: 'buttons'; id: string; buttons: LinkButton[] }
  | { type: 'divider'; id: string }
  | { type: 'note'; id: string; text: string }
export type BlockType = Block['type']

/** `wide`: 宽屏; `atAll`: @所有人 at the top (group bots only). */
export interface CardDoc { header: Header; blocks: Block[]; wide: boolean; atAll: boolean }

/** A `blocks` template's body. */
export interface BlocksBody { doc: CardDoc; examples: Record<string, string> }

export interface CardWarning { code: 'missing_vars' | 'bad_url' | 'keyword_missing' | 'too_large' | 'secret_like' | 'unfilled_braces' | 'invalid'; zh: string; en: string }

export interface CardPreview {
  /** The Lark card JSON 1.0, filled. */
  card: Record<string, unknown>
  bytes: number
  /** 20000 for a group bot (signature included), 30000 for an app bot. */
  limit: number
  variables: string[]
  missing: string[]
  warnings: CardWarning[]
  summary: string
  words: string
}

/** The message a builder card sends (Rust fills `values` and refuses any {{variable}} left). */
export type BlocksMessage = { kind: 'blocks'; doc: CardDoc; values: Record<string, string>; templateId?: string }
export type AnyMessage = Message | BlocksMessage

export const botCardPreview = (doc: CardDoc, values: Record<string, string>, botId?: string): Promise<CardPreview> =>
  invoke('bot_card_preview', { args: { doc, values, ...(botId ? { botId } : {}) } })
/** The four starters (告警, 发布通知, 值班日报, 故障通告): kind `blocks`, not saved until the owner saves one. */
export const botCardStarters = (): Promise<Template[]> => invoke('bot_card_starters')
/** An old card (or a raw card JSON) as blocks; `dropped`: parts blocks cannot hold. Text: null. */
export const botCardConvert = (message: AnyMessage): Promise<{ doc: CardDoc; dropped: number } | null> => invoke('bot_card_convert', { message })
/** A sent card line, back as blocks (再用这张): `exact` false when only its old title and words were kept; text: null. */
export interface SentCard { doc: CardDoc; values: Record<string, string>; templateId: string | null; exact: boolean }
export const botSentCard = (historyId: number): Promise<SentCard | null> => invoke('bot_card_from_history', { historyId })
