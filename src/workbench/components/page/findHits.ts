// What a find's list says of each place found: the line it stands on, the keys it is under, and its text.
import { tn } from '../../lib/i18n'
import type { FindHit } from './FindDrop'

const KEY = /^\s*"((?:[^"\\]|\\.)*)"\s*:\s?/
const indentOf = (line: string): number => line.length - line.trimStart().length

/** `{ 9 items }`: a block said by how much it holds. */
export const blockText = (open: string, count: number): string => `${open} ${tn('json.preview_list', count)} ${open === '[' ? ']' : '}'}`

/** Line `i` of a pretty-printed JSON text, by its indents (a text being edited need not parse). A text that is not
 *  pretty-printed gives its line alone. */
export function jsonHit(lines: readonly string[], i: number): FindHit {
  const line = lines[i] ?? ''
  const key = KEY.exec(line)
  const path = key ? [key[1]!] : []
  const own = indentOf(line)
  for (let k = i - 1, depth = own; k >= 0 && depth > 0; k--) {
    const above = lines[k]!
    if (above.trim() === '' || indentOf(above) >= depth) continue
    depth = indentOf(above)
    const holder = KEY.exec(above)
    if (holder) path.unshift(holder[1]!)
  }
  const text = (key ? line.slice(key[0].length) : line).trim().replace(/,$/, '')
  if (text !== '{' && text !== '[') return { at: i + 1, path, text }
  let count = 0
  let inner = -1
  for (let k = i + 1; k < lines.length; k++) {
    const below = lines[k]!
    if (below.trim() === '') continue
    const indent = indentOf(below)
    if (indent <= own) break
    if (inner < 0) inner = indent
    if (indent === inner && !/^\s*[}\]]/.test(below)) count++
  }
  return { at: i + 1, path, text: blockText(text, count), unlit: true }
}

/** The line each offset of `text` stands on (0-based), from where each line starts. */
export function lineStarts(text: string): number[] {
  const starts = [0]
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1)
  return starts
}
export function lineAt(starts: readonly number[], offset: number): number {
  let low = 0
  let high = starts.length - 1
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (starts[middle]! <= offset) low = middle
    else high = middle - 1
  }
  return low
}
