// sls-colour B (approved 2026-11-29): which part of a log gets which colour token, which log is an error row, which
// chip gets which kind. Only tokens (var(--pg-ly-log-*)) or the muted ink are used; no hex.
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { describe, expect, it } from 'vitest'

import { CHIP, chipKind, isBadRow, paint } from './slsColour'

/** The painted pieces as [text, class] (plain text: class ''). */
function pieces(node: ReactNode): Array<[string, string]> {
  const out: Array<[string, string]> = []
  const walk = (n: ReactNode, cls: string): void => {
    if (typeof n === 'string') { if (n) out.push([n, cls]); return }
    if (Array.isArray(n)) { n.forEach((one) => walk(one, cls)); return }
    if (isValidElement(n)) { const el = n as ReactElement<{ className?: string; children?: ReactNode }>; walk(el.props.children, el.props.className ?? cls) }
  }
  walk(node, '')
  return out
}
const classOf = (text: string, word: string): string => pieces(paint(text)).find(([t]) => t === word)?.[1] ?? 'none'

describe('paint (B: levels, statuses and value kinds)', () => {
  it('colours level words: errors red, warnings amber, info blue, debug muted', () => {
    expect(classOf('x ERROR y', 'ERROR')).toContain('--pg-ly-log-bad')
    expect(classOf('x FATAL y', 'FATAL')).toContain('--pg-ly-log-bad')
    expect(classOf('java.io.IOException: x Exception y', 'Exception')).toContain('--pg-ly-log-bad')
    expect(classOf('java.io.IOException: x', 'IOException')).toContain('--pg-ly-log-bad')
    // An apostrophe in prose does not start a string that would swallow a level word.
    expect(classOf("user's request ERROR it's broken", 'ERROR')).toContain('--pg-ly-log-bad')
    expect(classOf('x WARN y', 'WARN')).toContain('--pg-ly-log-warn')
    expect(classOf('[INFO] y', 'INFO')).toContain('--pg-ly-log-info')
    expect(classOf('x DEBUG y', 'DEBUG')).toContain('text-muted-foreground')
  })

  it("reads a lowercase level after a level key (level: 'warn', \"level\":\"error\")", () => {
    expect(classOf("{\n  level: 'warn',\n}", "'warn'")).toContain('--pg-ly-log-warn')
    expect(classOf('{"level":"error","msg":"x"}', '"error"')).toContain('--pg-ly-log-bad')
    // A lowercase word elsewhere is not a level.
    expect(classOf('no error here', 'error')).toBe('none')
  })

  it('colours HTTP statuses: 2xx green, 3xx blue, 4xx amber (a warning), 5xx red', () => {
    const line = (code: number): string => `10.0.0.1 - - [29/Nov/2026:20:29:36 +0800] "GET /a HTTP/1.1" ${code} 512 "-"`
    expect(classOf(line(200), '200')).toContain('--pg-ly-log-ok')
    expect(classOf(line(304), '304')).toContain('--pg-ly-log-info')
    expect(classOf(line(404), '404')).toContain('--pg-ly-log-warn')
    expect(classOf(line(499), '499')).toContain('--pg-ly-log-warn')
    expect(classOf(line(502), '502')).toContain('--pg-ly-log-bad')
    expect(classOf('{"status":503}', '503')).toContain('--pg-ly-log-bad')
  })

  it('colours value kinds; a timestamp inside the text is dimmed, not coloured', () => {
    expect(classOf('from 10.0.12.31:8080 ok', '10.0.12.31:8080')).toContain('--pg-ly-log-ip')
    expect(classOf('GET /api/v1/orders now', '/api/v1/orders')).toContain('--pg-ly-log-path')
    expect(classOf('see https://pay.example.invalid/v1 now', 'https://pay.example.invalid/v1')).toContain('--pg-ly-log-path')
    expect(classOf('took 1204 rows', '1204')).toContain('--pg-ly-log-num')
    expect(classOf('trace 4bf92f3577b34da6a3ce929d0e0e4736 x', '4bf92f3577b34da6a3ce929d0e0e4736')).toContain('--pg-ly-log-trace')
    expect(classOf("say 'hello there' now", "'hello there'")).toContain('--pg-ly-log-str')
    expect(classOf('2026-11-29T20:29:36.784Z ERROR x', '2026-11-29T20:29:36.784Z')).toBe('text-muted-foreground')
    // A duration: the number coloured, its unit dimmer.
    expect(classOf('took 87ms', '87')).toContain('--pg-ly-log-num')
    expect(classOf('took 87ms', 'ms')).toBe('text-muted-foreground')
  })

  it('keeps the text exactly (copy and ⌘F see the same words)', () => {
    const text = `2026-11-29T20:29:36Z ERROR [Pay] 10.0.0.1 "GET /a HTTP/1.1" 502 took 3000ms traceId=9a1f0c2e6b7d4e58 level: 'warn'`
    expect(pieces(paint(text)).map(([t]) => t).join('')).toBe(text)
    expect(paint('plain words only')).toBe('plain words only')
  })

  it('stays fast on a long run of blanks and colours only the first 16 KB of a huge value', () => {
    const blanks = `level:${' '.repeat(80_000)}x`
    const started = performance.now()
    expect(pieces(paint(blanks)).map(([t]) => t).join('')).toBe(blanks)
    expect(performance.now() - started).toBeLessThan(200)
    const huge = Array.from({ length: 20_000 }, (_, i) => `n=${i}`).join(' ')
    const out = pieces(paint(huge))
    expect(out.map(([t]) => t).join('')).toBe(huge)
    expect(out.at(-1)![1]).toBe('')
    expect(out.at(-1)![0].length).toBeGreaterThan(huge.length - 17_000)
  })

  it('gives the same pieces for the same text (memoised: a big page colours each text once)', () => {
    const text = 'x ERROR 10.0.0.1 y'
    expect(paint(text)).toBe(paint(text))
  })

  it('uses only colour tokens, never a written colour', () => {
    const text = `2026-11-29T20:29:36Z ERROR WARN INFO DEBUG 10.0.0.1 "GET /a HTTP/1.1" 502 /p https://x.invalid 'q' 12 3ms 4bf92f3577b34da6a3ce929d0e0e4736`
    for (const [, cls] of pieces(paint(text))) expect(cls).not.toMatch(/#[0-9a-f]{3,8}\b|oklch|rgb\(/i)
    for (const cls of Object.values(CHIP)) expect(cls).not.toMatch(/#[0-9a-f]{3,8}\b|oklch|rgb\(/i)
  })
})

describe('isBadRow (only errors get the red bar)', () => {
  it('is an error for ERROR / FATAL words, a JSON or object error level, or an HTTP 5xx', () => {
    expect(isBadRow({ content: '2026 ERROR [Pay] failed' })).toBe(true)
    expect(isBadRow({ content: '2026 FATAL boot' })).toBe(true)
    expect(isBadRow({ content: '{"level":"error","msg":"x"}' })).toBe(true)
    expect(isBadRow({ content: "{\n  level: 'fatal',\n}" })).toBe(true)
    expect(isBadRow({ content: '10.0.0.1 - - [x] "POST /r HTTP/1.1" 502 157 "-"' })).toBe(true)
    expect(isBadRow({ status: 503 })).toBe(true)
    expect(isBadRow({ body: { level: 'ERROR' } })).toBe(true)
  })
  it('is not for warnings, 4xx, info, or a lowercase "error" in prose', () => {
    expect(isBadRow({ content: '2026 WARN slow' })).toBe(false)
    expect(isBadRow({ content: '10.0.0.1 - - [x] "GET /a HTTP/1.1" 404 64 "-"' })).toBe(false)
    expect(isBadRow({ content: '[INFO] ok', error_count: '0' })).toBe(false)
    expect(isBadRow({ content: 'no error here' })).toBe(false)
  })
})

describe('chipKind (B: a chip coloured by what its value is)', () => {
  it('names the kind from the key', () => {
    expect(chipKind('__source__')).toBe('ip')
    expect(chipKind('_container_ip_')).toBe('ip')
    expect(chipKind('__hostname__')).toBe('host')
    expect(chipKind('_cluster_id_')).toBe('cluster')
    expect(chipKind('_pod_name_')).toBe('pod')
    expect(chipKind('_container_name_')).toBe('pod')
    expect(chipKind('_namespace_')).toBe('ns')
    expect(chipKind('_image_name_')).toBe('image')
    expect(chipKind('_pod_uid_')).toBe('trace')
    expect(chipKind('__receive_time__')).toBeNull()
    expect(chipKind('__topic__')).toBeNull()
  })
})
