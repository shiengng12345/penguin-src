// 「按字段修改」's pure parts: field paths as vault_patch writes them, what is at one now, the arguments a form makes,
// and the lines of a field before and after (added ones marked). The change itself is Rust's (ops/vault/patch.rs).
import type { Step } from '../components/json/jsonLines'

export type PatchOp = 'add' | 'set' | 'append'
export type ValueFrom = 'type' | 'generate' | 'copy'
export interface Spot { mount: string; path: string; field: string }
export interface PatchForm {
  op: PatchOp
  from: ValueFrom
  typed: string
  /** The field the value is copied from (`from: 'copy'`). */
  copy: Spot | null
  /** 同时写入另一处. */
  second: Spot | null
}

const PLAIN_KEY = /^[A-Za-z_$][\w$-]*$/
/** `A.b[0]`, a key with dots or brackets as `["a.b"]` (vault_patch's grammar). */
export const fieldPath = (at: readonly Step[]): string => at.reduce<string>((path, step) => (typeof step === 'number' ? `${path}[${step}]`
  : PLAIN_KEY.test(step) ? (path ? `${path}.${step}` : step) : `${path}[${JSON.stringify(step)}]`), '')

/** The steps of a field path; null when it is not one. */
export function steps(path: string): Step[] | null {
  const out: Step[] = []
  let at = 0
  while (at < path.length) {
    if (path[at] === '[') {
      const quoted = /^\["(?:[^"\\]|\\.)*"\]/.exec(path.slice(at))
      const index = /^\[(0|[1-9]\d*)\]/.exec(path.slice(at))
      if (quoted) { out.push(JSON.parse(quoted[0].slice(1, -1)) as string); at += quoted[0].length }
      else if (index) { out.push(Number(index[1])); at += index[0].length }
      else return null
    } else {
      if (out.length > 0) { if (path[at] !== '.') return null; at += 1 }
      const name = /^[^.[\]]+/.exec(path.slice(at))
      if (!name) return null
      out.push(name[0]); at += name[0].length
    }
  }
  return out.length > 0 && typeof out[0] === 'string' ? out : null
}

/** What is at `path` in a secret now, stepping into JSON held as text once (as vault_patch does). */
export function valueAt(data: unknown, path: readonly Step[]): { found: boolean; value?: unknown } {
  let v = data
  let opened = false
  for (const step of path) {
    if (typeof v === 'string' && !opened && /^\s*[[{]/.test(v)) {
      try { v = JSON.parse(v) } catch { return { found: false } }
      opened = true
    }
    if (typeof step === 'number' ? !Array.isArray(v) || step >= v.length : v === null || typeof v !== 'object' || Array.isArray(v) || !Object.hasOwn(v, step)) return { found: false }
    v = (v as Record<string | number, unknown>)[step]
  }
  return { found: true, value: v }
}

/** The op a field suggests: a list takes an item at its end, a value is changed, a missing field is added. */
export const suggestedOp = (now: { found: boolean; value?: unknown }): PatchOp => (!now.found ? 'add' : Array.isArray(now.value) ? 'append' : 'set')

/** The value typed, as the field holds it: a number or true/false stays one when the field is one. A number that would
 *  not be written exactly as typed (`12345678901234567890`, `1.50`) stays text, so nothing is rounded on the way. */
export function typedValue(text: string, now: unknown): unknown {
  if (typeof now === 'number' || typeof now === 'boolean') {
    try { const parsed: unknown = JSON.parse(text); if (typeof parsed === typeof now && JSON.stringify(parsed) === text) return parsed } catch { /* kept as text */ }
  }
  return text
}

/** A field as a person reads it: its last two steps, `ccms 的 keys` (the full path stays in the breadcrumb). */
export function fieldWords(field: string, of: (parent: string, name: string) => string): string {
  const at = steps(field)
  if (!at) return field
  const word = (step: Step): string => (typeof step === 'number' ? `[${step}]` : step)
  return at.length < 2 ? word(at[0]!) : of(word(at[at.length - 2]!), word(at[at.length - 1]!))
}

const SOURCE = 'value'

/** vault_patch's arguments for the form: this secret first, then the other place; null while something is missing. */
export function patchArgs(place: { site: string; env: string }, here: Spot, form: PatchForm, now: unknown): Record<string, unknown> | null {
  if (!steps(here.field) || (form.second && (!form.second.path || !steps(form.second.field)))) return null
  if (form.from === 'type' && form.typed === '') return null
  if (form.from === 'copy' && (!form.copy?.path || !steps(form.copy.field))) return null
  const given = form.from === 'type' ? { value: typedValue(form.typed, now) } : { source: SOURCE }
  const op = (field: string) => ({ op: form.op, path: field, ...given, ...(form.op === 'set' ? {} : { createParents: true }) })
  const sources = form.from === 'generate' ? [{ id: SOURCE, generate: { bytes: 32, encoding: 'hex' } }]
    : form.from === 'copy' ? [{ id: SOURCE, copyFrom: { mount: form.copy!.mount, path: form.copy!.path, field: form.copy!.field } }] : []
  const targets = [here, ...(form.second ? [form.second] : [])].map((spot) => ({ mount: spot.mount, path: spot.path, ops: [op(spot.field)] }))
  return { site: place.site, env: place.env, mount: here.mount, sources, targets }
}

/** The version a copied value was read at, from a plan source's origin (`copied:value@v5`). */
export const copiedVersion = (origin: string | undefined): number | null => { const m = /@v(\d+)$/.exec(origin ?? ''); return m ? Number(m[1]) : null }

export type LineMark = 'same' | 'add' | 'old'
export interface Line { text: string; mark: LineMark }
export type Shown = Line | { gap: number }

// A list's last item gains a comma when one is appended: that line has not changed.
export const bare = (line: string): string => line.replace(/,\s*$/, '')

/** The lines of a field before and after: lines only after are `add`, lines only before `old`. */
export function lineDiff(before: string | null, after: string | null): { before: Line[]; after: Line[]; near: { before: number[]; after: number[] } } {
  const a = before === null ? [] : before.split('\n')
  const b = after === null ? [] : after.split('\n')
  let head = 0
  while (head < a.length && head < b.length && bare(a[head]!) === bare(b[head]!)) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && bare(a[a.length - 1 - tail]!) === bare(b[b.length - 1 - tail]!)) tail += 1
  const midA = a.slice(head, a.length - tail)
  const midB = b.slice(head, b.length - tail)
  // The middle is small (a few edits): the longest common lines in it.
  const keep = Array.from({ length: midA.length + 1 }, () => new Array<number>(midB.length + 1).fill(0))
  for (let i = midA.length - 1; i >= 0; i -= 1) for (let j = midB.length - 1; j >= 0; j -= 1) {
    keep[i]![j] = bare(midA[i]!) === bare(midB[j]!) ? keep[i + 1]![j + 1]! + 1 : Math.max(keep[i + 1]![j]!, keep[i]![j + 1]!)
  }
  const outA: Line[] = a.slice(0, head).map((text) => ({ text, mark: 'same' }))
  const outB: Line[] = b.slice(0, head).map((text) => ({ text, mark: 'same' }))
  let i = 0
  let j = 0
  // Where each side changed: an added line counts on the other side where it goes in.
  const near = { before: [] as number[], after: [] as number[] }
  while (i < midA.length || j < midB.length) {
    if (i < midA.length && j < midB.length && bare(midA[i]!) === bare(midB[j]!)) { outA.push({ text: midA[i++]!, mark: 'same' }); outB.push({ text: midB[j++]!, mark: 'same' }) }
    else if (j < midB.length && (i >= midA.length || keep[i]![j + 1]! >= keep[i + 1]![j]!)) { near.before.push(outA.length); near.after.push(outB.length); outB.push({ text: midB[j++]!, mark: 'add' }) }
    else { near.after.push(outB.length); near.before.push(outA.length); outA.push({ text: midA[i++]!, mark: 'old' }) }
  }
  for (const text of a.slice(a.length - tail)) outA.push({ text, mark: 'same' })
  for (const text of b.slice(b.length - tail)) outB.push({ text, mark: 'same' })
  return { before: outA, after: outB, near }
}

/** The lines near the changes at `hits` (`around` on each side); the rest folded into a count. No change: all of it. */
export function excerpt(lines: readonly Line[], hits: readonly number[], around: number): Shown[] {
  if (hits.length === 0) return [...lines]
  const near = (i: number): boolean => hits.some((hit) => Math.abs(hit - i) <= around)
  const out: Shown[] = []
  lines.forEach((line, i) => {
    if (near(i)) out.push(line)
    else { const last = out[out.length - 1]; if (last && 'gap' in last) last.gap += 1; else out.push({ gap: 1 }) }
  })
  return out
}
