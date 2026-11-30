import { describe, expect, it, vi } from 'vitest'

import { clockOf, levelTone, readLine } from './argoLogs'

describe('reading a pod log line', () => {
  it('turns a JSON line into time, level, message and the other fields, leaving out repeated resource attributes', () => {
    const line = JSON.stringify({ resource: { attributes: { 'service.name': 'auth' } }, time: '2026-11-25 17:30:01', level: 'warn', msg: 'slow upstream', service: 'member', took: '1.8 s' })
    expect(readLine(line)).toEqual({ time: '17:30:01', stamp: '2026-11-25 17:30:01', level: 'WARN', message: 'slow upstream', rest: 'service=member took="1.8 s"', source: '' })
  })

  it('finds nested and differently named fields, and leaves plain text alone', () => {
    expect(readLine(JSON.stringify({ body: 'hi', attributes: { severity: 'error' }, '@timestamp': '10:00:00' }))).toMatchObject({ level: 'ERROR', message: 'hi', time: '10:00:00' })
    expect(readLine('plain text line')).toBeNull()
    expect(readLine('{not json')).toBeNull()
    expect(readLine('[1,2]')).toBeNull()
  })

  it('reads the JSON after a process manager\'s prefix, its stream as the level when there is none', () => {
    const line = '18:33:25 2|cms-app   | {"message":"[VaultFetcher] getSecret error\\n","timestamp":"2026-11-25 10:33:25","type":"err","process_id":2}'
    expect(readLine(line)).toEqual({ time: '10:33:25', stamp: '2026-11-25 10:33:25', level: 'STDERR', message: '[VaultFetcher] getSecret error', rest: 'process_id=2', source: '2|cms-app' })
    expect(readLine('2|cms-app | {"message":"ok","type":"out"}')).toMatchObject({ level: '', message: 'ok', rest: '', source: '2|cms-app' })
  })

  it('reads a clock from a time and a tone from a level', () => {
    expect(clockOf('2026-11-25 08:01:02')).toBe('08:01:02')
    // A time with its zone is shown in this computer's zone.
    const utc = '2026-11-25T09:30:01Z'
    expect(clockOf(utc)).toBe(new Date(utc).toLocaleTimeString('en-GB', { hour12: false }))
    expect(['ERROR', 'WARNING', 'INFO', 'DEBUG', ''].map(levelTone)).toEqual(['bad', 'warn', 'info', 'quiet', 'quiet'])
  })

  // This computer's clock at an instant, as the log shows it.
  const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB', { hour12: false })

  it('turns an epoch time (seconds, milliseconds, microseconds or nanoseconds, with or without a fraction) into this computer\'s clock', () => {
    const at = 1795485910400
    for (const time of ['1795485910.4', '1795485910.400123', '1795485910400', '1795485910400.5', '1795485910400000', '1795485910400123', '1795485910400123.5', '1795485910400000000', '1795485910400123456']) {
      expect(clockOf(time)).toBe(clock(at))
    }
    expect(clockOf('1795485910')).toBe(clock(1795485910000))
    // A time stays in its own second: 19 digits are more than a number holds exactly, and rounding them would tip
    // 10.999999999 s over into the next second.
    for (const time of ['1795485910', '1795485910.000', '1795485910000', '1795485910000000', '1795485910000000000']) expect(clockOf(time)).toBe(clock(1795485910000))
    expect(clockOf('1795485910999999999')).toBe(clock(1795485910999))
    expect(clock(at)).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('reads 500 lines with one clock formatter made once, not one per line, and shows the same clock (midnight too)', () => {
    const times = Array.from({ length: 500 }, (_, i) => (i % 2 ? String(1795485910400 + i * 997) : new Date(1795485910400 + i * 997).toISOString()))
    const edges = ['2026-11-25T00:00:00Z', '2026-11-24T16:00:00Z', '2026-11-25T23:59:59.999Z', '1795449600000']
    const want = [...times, ...edges].map((t) => clock(Date.parse(t) || Number(t)))
    const perLine = vi.spyOn(Date.prototype, 'toLocaleTimeString')
    const made = vi.spyOn(Intl, 'DateTimeFormat')
    try {
      expect([...times, ...edges].map(clockOf)).toEqual(want)
      expect(perLine).not.toHaveBeenCalled()
      expect(made.mock.calls.length).toBeLessThanOrEqual(1)
    } finally {
      perLine.mockRestore()
      made.mockRestore()
    }
  })

  it('keeps ISO times as before, and leaves anything else as it is', () => {
    expect(clockOf('2026-11-25 08:01:02')).toBe('08:01:02')
    expect(clockOf('2026-11-25T08:01:02.123')).toBe('08:01:02')
    for (const zoned of ['2026-11-25T09:30:01Z', '2026-11-25T09:30:01.123Z', '2026-11-25T17:30:01+08:00', '2026-11-25T04:30:01-05:00']) expect(clockOf(zoned)).toBe(clock(Date.parse(zoned)))
    for (const junk of ['', 'yesterday', '12345', '17954859104', '179548591040', '17954859104000', '1795485910400000000000', 'id-1795485910400', '1795485910400ms', '-1795485910', '1.7954859104e12']) expect(clockOf(junk)).toBe(junk)
  })

  it('reads an epoch time given as a JSON number or string, and keeps the time as written for a closer look', () => {
    expect(readLine('{"time":1795485910400,"msg":"ms"}')).toMatchObject({ time: clock(1795485910400), stamp: '1795485910400' })
    expect(readLine('{"ts":1795485910,"msg":"s"}')).toMatchObject({ time: clock(1795485910000), stamp: '1795485910' })
    expect(readLine('{"time":"1795485910400123456","msg":"ns"}')).toMatchObject({ time: clock(1795485910400), stamp: '1795485910400123456' })
    expect(readLine('{"msg":"no time"}')).toMatchObject({ time: '', stamp: '' })
  })

  it('reads the owner\'s OpenTelemetry console line: a microsecond timestamp, severityText and body, after a pm2 prefix', () => {
    const otel = { resource: { attributes: { 'service.name': 'payment-internal-app' } }, instrumentationScope: { name: '@example/nestjs-o11y', version: '3.0.1' },
      timestamp: 1795485910400000, severityText: 'INFO', severityNumber: 9, body: '[KAFKA BI] connected', attributes: { context: 'Kafka' } }
    expect(readLine(`9|payment-internal-app | ${JSON.stringify(otel)}`)).toEqual({ time: clock(1795485910400), stamp: '1795485910400000', level: 'INFO', message: '[KAFKA BI] connected',
      rest: 'name=@example/nestjs-o11y version=3.0.1 severityNumber=9 context=Kafka', source: '9|payment-internal-app' })
  })

  it('reads pino\'s numeric levels as their names, which give the level its tone', () => {
    const levels = [10, 20, 30, 40, 50, 60].map((level) => readLine(JSON.stringify({ level, time: 1795485910400, msg: 'm' }))!.level)
    expect(levels).toEqual(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'])
    expect(levels.map(levelTone)).toEqual(['quiet', 'quiet', 'info', 'warn', 'bad', 'bad'])
    expect(readLine('{"level":"50","msg":"m"}')!.level).toBe('ERROR')
    // A number that is not one of pino's, and a named level, stay as they are.
    expect(readLine('{"level":7,"msg":"m"}')!.level).toBe('7')
    expect(readLine('{"level":"warn","msg":"m"}')!.level).toBe('WARN')
  })
})
