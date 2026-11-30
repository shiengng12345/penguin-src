// The Proto definitions search: a fuzzy match on key names (the characters in
// order, case ignored), over the proto text buildFullProto writes: flat blocks
// of `message X {` / `enum X {`, one `... name = N;` per line, `}`.

/** Where each query character matched in `text`, or null. */
export function fuzzyPositions(query: string, text: string): number[] | null {
  const positions: number[] = []
  const lower = text.toLowerCase()
  let from = 0
  for (const character of query.toLowerCase()) {
    const at = lower.indexOf(character, from)
    if (at < 0) return null
    positions.push(at)
    from = at + 1
  }
  return positions
}

export interface ProtoLine {
  text: string
  /** The name's place in `text` (null: nothing searchable, as `}`). */
  name: { start: number; end: number } | null
}

export interface ProtoBlock {
  header: ProtoLine
  lines: ProtoLine[]
  close: ProtoLine
}

const HEADER = /^\s*(?:message|enum)\s+(\S+)\s*\{\s*$/
const ENTRY = /(\w+)\s*=\s*-?\d+;\s*$/

function named(text: string, pattern: RegExp): ProtoLine {
  const match = pattern.exec(text)
  if (!match) return { text, name: null }
  const start = text.indexOf(match[1]!, match.index)
  return { text, name: { start, end: start + match[1]!.length } }
}

export function parseProtoBlocks(proto: string): ProtoBlock[] {
  const blocks: ProtoBlock[] = []
  let open: ProtoBlock | null = null
  for (const text of proto.split('\n')) {
    if (open === null) {
      if (HEADER.test(text)) open = { header: named(text, HEADER), lines: [], close: { text: '}', name: null } }
    } else if (/^\s*\}\s*$/.test(text)) {
      open.close = { text, name: null }
      blocks.push(open)
      open = null
    } else {
      open.lines.push(named(text, ENTRY))
    }
  }
  return blocks
}

/** One line to show: `marks` are the matched characters' indexes. */
export interface ShownLine { text: string; marks: readonly number[] }

function matched(line: ProtoLine, query: string): ShownLine | null {
  if (line.name === null) return null
  const positions = fuzzyPositions(query, line.text.slice(line.name.start, line.name.end))
  return positions && { text: line.text, marks: positions.map((at) => at + line.name!.start) }
}

const plain = (line: ProtoLine): ShownLine => ({ text: line.text, marks: [] })

/**
 * The matching lines, each inside its message or enum header and closing brace.
 * A block whose own name matches is shown whole: its name asks for its fields.
 */
export function filterProtoBlocks(blocks: readonly ProtoBlock[], query: string): ShownLine[] {
  const shown: ShownLine[] = []
  for (const block of blocks) {
    const header = matched(block.header, query)
    const lines = header ? block.lines.map((line) => matched(line, query) ?? plain(line)) : block.lines.flatMap((line) => matched(line, query) ?? [])
    if (!header && lines.length === 0) continue
    if (shown.length > 0) shown.push({ text: '', marks: [] })
    shown.push(header ?? plain(block.header), ...lines, plain(block.close))
  }
  return shown
}
