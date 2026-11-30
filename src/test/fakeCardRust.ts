// A stand-in for Rust's card commands in page tests (src-tauri/src/bots/blocks.rs is the real one): enough of
// bot_card_preview (fill, compile to JSON 1.0, variables, missing, a few warnings) and bot_card_convert to drive the
// builder. Tests never reach Rust or Lark.
type Json = Record<string, unknown>
type Block = Json & { type: string; id: string }

const VAR = /\{\{\s*([A-Za-z_][A-Za-z0-9_.-]{0,63})\s*\}\}/g

function vars(value: unknown): string[] {
  const out: string[] = []
  for (const m of JSON.stringify(value).matchAll(VAR)) if (!out.includes(m[1]!)) out.push(m[1]!)
  return out
}

function fill(value: unknown, values: Record<string, string>): unknown {
  if (typeof value === 'string') return value.replace(VAR, (whole, name: string) => values[name] ?? whole)
  if (Array.isArray(value)) return value.map((one) => fill(one, values))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, values)]))
  return value
}

function element(block: Block): Json {
  switch (block.type) {
    case 'markdown': return { tag: 'markdown', content: block.text }
    case 'note': return { tag: 'note', elements: [{ tag: 'lark_md', content: block.text }] }
    case 'divider': return { tag: 'hr' }
    case 'fields': return { tag: 'div', fields: (block.fields as Array<{ key: string; value: string }>).map((f) => ({ is_short: block.short, text: { tag: 'lark_md', content: `**${f.key}**\n${f.value}` } })) }
    case 'buttons': return { tag: 'action', actions: (block.buttons as Array<{ text: string; url: string; style: string }>).map((b) => ({ tag: 'button', text: { tag: 'plain_text', content: b.text }, type: b.style, url: b.url })) }
    default: return { tag: 'column_set', columns: (block.columns as Array<{ weight: number; blocks: Block[] }>).map((c) => ({ tag: 'column', weight: c.weight, elements: c.blocks.map(element) })) }
  }
}

export interface FakeOptions { keyword?: string; secretWord?: string }

export function fakePreview(args: { doc: Json; values: Record<string, string> }, options: FakeOptions = {}): Json {
  // An empty (or blank) value counts as missing, as in Rust.
  const given = Object.fromEntries(Object.entries(args.values).filter(([, v]) => v.trim() !== ''))
  const doc = fill(args.doc, given) as { header: { title: string; color: string; subtitle: string; tags?: Array<{ text: string; color: string }> }; blocks: Block[] }
  const header: Json = { template: doc.header.color, title: { tag: 'plain_text', content: doc.header.title } }
  if (doc.header.subtitle) header.subtitle = { tag: 'plain_text', content: doc.header.subtitle }
  if (doc.header.tags?.length) header.text_tag_list = doc.header.tags.map((t) => ({ tag: 'text_tag', text: { tag: 'plain_text', content: t.text }, color: t.color }))
  const card = { config: { wide_screen_mode: true }, header, elements: doc.blocks.map(element) }
  const missing = vars(doc)
  const words = JSON.stringify(doc)
  const warnings: Json[] = []
  if (!doc.header.title.trim()) warnings.push({ code: 'invalid', zh: '卡片要有标题', en: 'A card needs a title' })
  if (missing.length) warnings.push({ code: 'missing_vars', zh: `还有变量没填：${missing.join('、')}`, en: `Variables not filled: ${missing.join(', ')}` })
  if (options.keyword && !words.includes(options.keyword)) warnings.push({ code: 'keyword_missing', zh: `这个群机器人要求看得见的文字里有「${options.keyword}」`, en: 'keyword' })
  if (options.secretWord && words.includes(options.secretWord)) warnings.push({ code: 'secret_like', zh: '好像有不该发的东西', en: 'Looks like a secret' })
  if (/\{\{(?!\s*[A-Za-z_][A-Za-z0-9_.-]{0,63}\s*\}\})/.test(JSON.stringify(doc))) warnings.push({ code: 'unfilled_braces', zh: '有没写完的 {{', en: 'A {{ is left unclosed' })
  const bytes = JSON.stringify(card).length
  return { card, bytes, limit: 30000, variables: vars(args.doc), missing, warnings, summary: `Card · ${doc.header.title}`, words }
}

/** Rust's from_message for an old card: title / colour / body / buttons as blocks. */
export function fakeConvert(args: { message: Json }): Json | null {
  const m = args.message as { kind: string; title?: string; color?: string; body?: string; buttons?: Array<{ text: string; url: string }> }
  if (m.kind === 'text') return null
  const blocks: Json[] = []
  if (m.body?.trim()) blocks.push({ type: 'markdown', id: 'b1', text: m.body, align: 'left' })
  if (m.buttons?.length) blocks.push({ type: 'buttons', id: 'b2', buttons: m.buttons.map((b, i) => ({ ...b, style: i === 0 ? 'primary' : 'default' })) })
  return { doc: { header: { title: m.title ?? '', subtitle: '', color: m.color ?? 'blue', tags: [] }, blocks, wide: true, atAll: false }, dropped: 0 }
}
