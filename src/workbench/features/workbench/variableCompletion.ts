// `{{` completion for Penguin's request fields: the rows a list offers, and
// the editing rules the plain inputs and the body editor share. Pure: text and offsets (UTF-16, as inputs and
// CodeMirror use) in, decisions out.

export type VariableSource = 'personal' | 'request'

export interface VariableRow {
  name: string
  value: string
  source: VariableSource
  /** Sources this one hides (a request's own value over the environment's). */
  overrides: VariableSource[]
}

export const SOURCE_ORDER: readonly VariableSource[] = ['personal', 'request']

/**
 * One row per name, the value a send uses: the request's own first, then mine (the chosen environment's), names
 * compared without case (as a send does); a blank winner still wins. Shown grouped Personal, This request, each by
 * name. Only a request value marks what it hides.
 */
export function variableRows(sources: Record<VariableSource, ReadonlyArray<{ key: string; value?: string | null }>>): VariableRow[] {
  const winners = new Map<string, VariableRow>()
  for (const source of ['request', 'personal'] as const) {
    for (const variable of sources[source]) {
      const name = variable.key.trim()
      if (!/^\w+$/.test(name)) continue
      const key = name.toLowerCase()
      const won = winners.get(key)
      if (!won) winners.set(key, { name, value: variable.value ?? '', source, overrides: [] })
      else if (won.source === 'request' && !won.overrides.includes(source)) won.overrides.push(source)
    }
  }
  return [...winners.values()].sort((a, b) => SOURCE_ORDER.indexOf(a.source) - SOURCE_ORDER.indexOf(b.source) || a.name.localeCompare(b.name))
}

/** The rows a typed name leaves: names starting with it first, then names containing it; each part in group order. */
export function rankRows(rows: readonly VariableRow[], query: string): VariableRow[] {
  const typed = query.trim().toLowerCase()
  if (typed === '') return [...rows]
  const starts = rows.filter((row) => row.name.toLowerCase().startsWith(typed))
  return [...starts, ...rows.filter((row) => !starts.includes(row) && row.name.toLowerCase().includes(typed))]
}

/** An open tag around the caret: `{{`, a name being typed (letters, digits, `_`) and, if there, its `}}`. */
export interface OpenTag { from: number; to: number; query: string }

/** The tag the caret is in, or null; a caret after the final `}}` is outside it. */
export function tagAt(text: string, caret: number): OpenTag | null {
  const start = text.lastIndexOf('{{', caret - 1)
  if (start < 0 || caret < start + 2 || text[start - 1] === '{') return null
  const before = text.slice(start + 2, caret)
  if (!/^\s*\w*\s*$/.test(before)) return null
  const rest = /^(\s*\w*)\s*\}\}/.exec(text.slice(caret))
  if (rest) {
    const name = (before + rest[1]).trim()
    return /^\w*$/.test(name) ? { from: start, to: caret + rest[0].length, query: name } : null
  }
  return { from: start, to: caret, query: before.trim() }
}

/** The text with the tag holding `name`, spaced as the page writes tags, and the caret just after it. */
export function pickName(text: string, tag: Pick<OpenTag, 'from' | 'to'>, name: string): { text: string; caret: number } {
  const insert = `{{ ${name} }}`
  return { text: text.slice(0, tag.from) + insert + text.slice(tag.to), caret: tag.from + insert.length }
}

/**
 * Typing a second `{` (the one before it a `{`, not a third): what to insert instead of it, so the text reads
 * `{{  }}` with the caret between the spaces. `after` is the text right after the caret (a `}` an editor already
 * paired with the first brace is taken in). Null: type the brace as it is.
 */
export function autoClose(before: string, after: string): { insert: string; caret: number; replaceAfter: number } | null {
  if (!before.endsWith('{') || before.endsWith('{{')) return null
  const paired = after.startsWith('}') && !after.startsWith('}}') ? 1 : 0
  return { insert: '{  }}', caret: 2, replaceAfter: paired }
}

/** The caret just before a generated ` }}`: typing `}` there steps over it. Returns where the caret goes, or null. */
export function stepOver(text: string, caret: number, closer: { from: number; to: number } | null): number | null {
  if (!closer || caret < closer.from || caret > closer.to) return null
  return text.slice(caret, closer.to).trim() === '}}' ? closer.to : null
}

/** A `}` right where a step-over left the caret, after `}}`: the second brace of a person who types both. Taken in, not typed. */
export function secondBrace(text: string, caret: number, stepped: number | null): boolean {
  return stepped === caret && text.slice(caret - 2, caret) === '}}'
}

/** Backspace in an empty generated `{{  }}` (caret between the spaces) removes it whole: the range to delete. */
export function emptyTagAt(text: string, caret: number): { from: number; to: number } | null {
  return text.slice(caret - 3, caret + 3) === '{{  }}' && text[caret - 4] !== '{' ? { from: caret - 3, to: caret + 3 } : null
}

/** The list ends in "+ Add NAME" ("+ New variable" with nothing typed) unless a row already has that exact name. */
export function offersAdd(rows: readonly VariableRow[], query: string): boolean {
  const typed = query.trim().toLowerCase()
  return !rows.some((row) => row.name.toLowerCase() === typed)
}

/**
 * The tag that started at `from` in `before`, found again in `after` (the same text with its tags re-spaced, as a
 * field formats them on blur): the same count of `{{` before it. Null when no such tag is there any more.
 */
export function sameTag(before: string, from: number, after: string): { from: number; to: number } | null {
  const starts = (text: string): number[] => [...text.matchAll(/(?<!\{)\{\{(?!\{)/g)].map((found) => found.index)
  const at = starts(after)[starts(before).indexOf(from)]
  if (at === undefined) return null
  const found = /^\{\{\s*\w*\s*(\}\})?/.exec(after.slice(at))!
  return { from: at, to: at + found[0].length }
}
