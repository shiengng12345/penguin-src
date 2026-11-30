// JSON to YAML for reading a Kubernetes manifest: block style, keys in their order, strings quoted only when YAML
// would read them as something else.
const PLAIN = /^[A-Za-z0-9_./@][A-Za-z0-9_./@ :,=+-]*$/
const SPECIAL = /^(true|false|yes|no|on|off|null|~|-?\d+(\.\d+)?([eE][+-]?\d+)?|0x[0-9a-fA-F]+)$/i

function scalar(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  const text = String(value)
  if (text === '' || !PLAIN.test(text) || SPECIAL.test(text) || /: |\s$|:$/.test(text)) return `'${text.replace(/'/g, "''")}'`
  return text
}

const key = (k: string): string => (PLAIN.test(k) && !SPECIAL.test(k) && !/: |:$/.test(k) ? k : `'${k.replace(/'/g, "''")}'`)

function lines(value: unknown, indent: string): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}[]`]
    return value.flatMap((item) => {
      const inner = lines(item, `${indent}  `)
      if (item !== null && typeof item === 'object' && !(Array.isArray(item) && item.length === 0) && !(Object.keys(item).length === 0)) {
        return [`${indent}- ${inner[0]!.trimStart()}`, ...inner.slice(1)]
      }
      return [`${indent}- ${inner[0]!.trimStart()}`]
    })
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
    if (entries.length === 0) return [`${indent}{}`]
    return entries.flatMap(([k, v]) => {
      if (v !== null && typeof v === 'object' && (Array.isArray(v) ? v.length > 0 : Object.keys(v).length > 0)) {
        return [`${indent}${key(k)}:`, ...lines(v, Array.isArray(v) ? indent : `${indent}  `)]
      }
      if (typeof v === 'string' && v.includes('\n')) return [`${indent}${key(k)}: |`, ...v.replace(/\n$/, '').split('\n').map((l) => `${indent}  ${l}`)]
      return [`${indent}${key(k)}: ${Array.isArray(v) ? '[]' : v !== null && typeof v === 'object' ? '{}' : scalar(v)}`]
    })
  }
  return [`${indent}${scalar(value)}`]
}

export function toYaml(value: unknown): string {
  return lines(value, '').join('\n')
}
