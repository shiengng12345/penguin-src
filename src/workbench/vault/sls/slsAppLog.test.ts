import { describe, expect, it } from 'vitest'

import { appLogOf, BATCH_MAX_BYTES, batchIn, clockOf, momentOf } from './slsAppLog'
import { Batch, jsonIn, plainOf, Unpacked } from './slsJson'
import shapes from './fixtures/appLogs.json'
import loose from './fixtures/looseLogs.json'

/** The `message` string pm2 wrote. */
const messageOf = (content: string): string => (JSON.parse(content.slice(content.indexOf('{'))) as { message: string }).message

describe('batchIn: several application logs in one SLS log (pm2 JSON mode)', () => {
  it('splits the auth-app log into its logs, in order, the RPC log with its own line breaks staying one', () => {
    const logs = batchIn(messageOf(shapes.pm2Batch))!
    expect(logs).toHaveLength(6)
    expect(logs.map((one) => appLogOf(one)!.levelName)).toEqual(['35', 'INFO', 'WARN', '35', 'WARN', 'INFO'])
    expect(appLogOf(logs[0])!.clock).toBe('11:43:31.226')
    expect(appLogOf(logs[0])!.text).toBe('[LoginConfigCacheManager] Cached login config data')
    expect(appLogOf(logs[1])!.text.startsWith('[MKT] {"provider":"unknown"')).toBe(true)
    expect(appLogOf(logs[5])!.text).toContain('\nrequestBody: {"phone":"63****0000"')
    expect(appLogOf(logs[0])!.trace).toBe('0123456789abcdef0123456789abcdef')
  })

  it('keeps a log whose msg is pretty-printed JSON (its line breaks are inside the string) as one', () => {
    const logs = batchIn(messageOf(shapes.pm2BatchPrettyMsg))!
    expect(logs.map((one) => appLogOf(one)!.levelName)).toEqual(['INFO', 'WARN'])
    expect(appLogOf(logs[0])!.text).toContain('"content-length": [')
  })

  it('leaves one log in a message alone: it is a JSON string the object view already opens', () => {
    const message = (jsonIn(shapes.pm2OneInMessage)!.value as Record<string, unknown>).message
    expect(message).toBeInstanceOf(Unpacked)
    expect(appLogOf((message as Unpacked).value)).toMatchObject({ levelName: 'ERROR', tone: 'bad', clock: '15:01:02.132' })
  })

  it('unpacks a log\'s msg that Node\'s util.inspect wrote, as the AI side does (applog.rs app_logs_json)', () => {
    const batch = (jsonIn(shapes.pm2BatchInspectMsg)!.value as Record<string, unknown>).message
    expect(batch).toBeInstanceOf(Batch)
    const msg = ((batch as Batch).logs[0] as Record<string, unknown>).msg
    expect(msg).toMatchObject({ kind: 'inspect' })
    const owner = (loose as unknown as { cases: Array<{ id: string; expect: { json: unknown } | null }> }).cases.find((one) => one.id === 'screenshot/inspect')!
    expect(plainOf(msg)).toEqual(owner.expect!.json)
    expect(appLogOf((batch as Batch).logs[0])).toMatchObject({ levelName: 'ERROR', text: 'Unknown error' })
  })

  it('reads a log with no time by what its unpacked msg says', () => {
    const [one] = (jsonIn(JSON.stringify({ message: '{"level":50,"msg":"{ message: \'Unknown error\', code: 7 }"}\n{"level":30,"msg":"ok"}' }))!.value as { message: Batch }).message.logs
    expect(appLogOf(one)).toMatchObject({ at: null, clock: '', levelName: 'ERROR', text: 'Unknown error' })
  })

  it.each(Object.entries(shapes.notBatch))('does not split %s', (_name, text) => {
    expect(batchIn(text)).toBeNull()
  })

  it('does not split a string longer than the limit', () => {
    const line = JSON.stringify({ level: 30, time: 1796108457445, msg: 'x'.repeat(1000) })
    const big = Array.from({ length: Math.ceil(BATCH_MAX_BYTES / line.length) + 1 }, () => line).join('\n')
    expect(batchIn(big)).toBeNull()
    expect(batchIn(`${line}\r\n\r\n${line}\r\n`)).toHaveLength(2)
  })

  it('keeps the digits of a long number', () => {
    const [one] = batchIn('{"level":30,"time":1796108457445,"id":12345678901234567890}\n{"level":30,"time":1796108457445}')!
    expect(String((one!.id as { text: string }).text)).toBe('12345678901234567890')
  })
})

describe('appLogOf: one application log, before or after the services log one line a log', () => {
  it('reads pino after the pm2 label and bare, the same way', () => {
    const pm2 = appLogOf(jsonIn(shapes.afterFixPm2Text)!.value)!
    expect(jsonIn(shapes.afterFixPm2Text)!.label).toBe('15:00:58 2|settlementServer')
    expect(pm2).toMatchObject({ clock: '15:00:57.445', level: '30', levelName: 'INFO', tone: 'info', text: 'Refreshed LIMIT_CONCURRENT_CALL_FUNCTIONS cache with 14 functions', trace: null })
    expect(appLogOf(jsonIn(shapes.afterFixBare)!.value)).toMatchObject({ levelName: '35', tone: 'plain', clock: '15:01:01.259' })
  })

  it('reads winston (a level by name, an ISO time) and OpenTelemetry (severityText, a time in microseconds)', () => {
    expect(appLogOf(JSON.parse(shapes.winston))).toMatchObject({ levelName: 'ERROR', tone: 'bad', clock: '15:01:02.857', text: 'connect ECONNREFUSED' })
    expect(appLogOf(shapes.otel)).toMatchObject({ levelName: 'INFO', tone: 'info', clock: '11:43:31.307', trace: '0123456789abcdef0123456789abcdef' })
  })

  it('maps the levels, keeps one it does not know as written, and is not a log without a level', () => {
    const tone = (level: unknown): string | undefined => appLogOf({ level, msg: 'x' })?.tone
    expect([10, 20, 30, 40, 50, 60, 35, 'warning', 'CRITICAL', 'custom'].map(tone)).toEqual(['quiet', 'quiet', 'info', 'warn', 'bad', 'bad', 'plain', 'warn', 'bad', 'plain'])
    expect(appLogOf({ level: 'custom', msg: 'x' })!.levelName).toBe('custom')
    expect(appLogOf({ msg: 'no level' })).toBeNull()
    expect(appLogOf({ level: 30 })).toBeNull()
    // pm2's own wrapper is not an application log.
    expect(appLogOf(jsonIn(shapes.pm2Batch)!.value)).toBeNull()
  })

  it('reads a time in any unit, and MYT whatever the zone', () => {
    expect([1796108457, 1796108457445, '1796108457445000', 1796108457445000000, '2026-12-01T07:00:57.445Z', 42, 'soon'].map(momentOf))
      .toEqual([1796108457000, 1796108457445, 1796108457445, 1796108457445, 1796108457445, null, null])
    expect(clockOf(Date.UTC(2026, 11, 1, 16, 0, 0, 7))).toBe('00:00:00.007')
  })
})

describe('speed', () => {
  it('reads a page of 100 batched logs quickly', () => {
    const message = messageOf(shapes.pm2Batch)
    const started = performance.now()
    for (let i = 0; i < 100; i++) batchIn(message)!.forEach(appLogOf)
    const ms = performance.now() - started
    console.info(`100 batched logs: ${ms.toFixed(1)} ms`)
    expect(ms).toBeLessThan(200)
  })
})
