// The Grafana page (TypeScript) and Penguin's AI tools (Rust, src-tauri/src/ops/grafana/read.rs) read dashboards with
// the same rules. Both run every case of the shared golden fixtures (src-tauri/src/ops/grafana/testdata/golden) and
// must give the expected answer, so neither side can change alone. The expected answers are this code's: after a
// deliberate change, `UPDATE_GOLDEN=1 npx vitest run src/workbench/vault/grafana/grafanaParity` writes them again,
// and the Rust test then shows whether Rust still agrees.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { applyRegex, customOptions, interpolate, parseLabelValues, pickValues, readVariables, references, resolveOrder, type Values } from './grafanaVars'
import { formatValue, limitOf, panelsOf, readFrames, readPanel, type Series } from './grafanaRead'
import { whatKey } from './grafanaWords'
import { planPanel, queryResultTexts, resolveVariables, severityOf } from './grafanaPlan'
import type { GrafanaSource } from '../opsApi'

const DIR = path.resolve(process.cwd(), 'src-tauri/src/ops/grafana/testdata/golden')

interface Case { name: string; fn: string; args: unknown[]; expected?: unknown }

type Fn = (...args: never[]) => unknown | Promise<unknown>

// Each fixture `fn` and how its answer is written (plain JSON: ids for panels, names for an order).
const FUNCTIONS: Record<string, Fn> = {
  customOptions: (query: string) => customOptions(query),
  readVariables: (dashboard: unknown) => readVariables(dashboard),
  references: (source: string) => references(source),
  resolveOrder: (dashboard: unknown) => { const { order, cyclic } = resolveOrder(readVariables(dashboard)); return { order: order.map((v) => v.name), cyclic } },
  parseLabelValues: (query: string) => parseLabelValues(query),
  applyRegex: (options: Array<{ text: string; value: string }>, regex: string | null) => applyRegex(options, regex),
  pickValues: (dashboard: unknown, index: number, options: Array<{ text: string; value: string }>, chosen: string[] | null) =>
    pickValues(readVariables(dashboard)[index], options, chosen ?? undefined),
  interpolate: (source: string, values: Values) => interpolate(source, values),
  readFrames: (results: never) => readFrames(results),
  limitOf: (panel: unknown) => limitOf(panel),
  readPanel: (series: Series[], limit: number | null) => readPanel(series, limit),
  formatValue: (value: number, unit: string | null) => formatValue(value, unit),
  panelsOf: (dashboard: unknown) => panelsOf(dashboard).map((p) => p.id ?? null),
  whatKey: (title: string) => whatKey(title),
  severityOf: (raw: string | null) => severityOf(raw),
  planPanel: (panel: Record<string, unknown>, values: Values, sources: GrafanaSource[], span: { from: number; to: number }) => planPanel(panel, values, sources, span),
  // labels: "uid|label|match&match" → values; results: "uid|expr" → query_result() series; null or missing: the call fails.
  resolveVariables: (dashboard: unknown, chosen: Record<string, string[]>, sources: GrafanaSource[], span: { from: number; to: number }, labels: Record<string, string[] | null>, keep: string[],
    results: Record<string, string[] | null> = {}) =>
    resolveVariables(readVariables(dashboard), chosen, sources, span, async (uid, label, match) => {
      const found = labels[`${uid}|${label}|${match.join('&')}`]
      if (!found) throw new Error('no such label values')
      return found
    }, new Set(keep), async (source, expr) => {
      const found = results[`${source.uid}|${expr}`]
      if (!found) throw new Error('no such query_result')
      return found
    }),
  queryResultTexts: (answer: unknown) => queryResultTexts(answer),
}

const files = readdirSync(DIR).filter((f) => f.endsWith('.json')).sort()

describe('Grafana golden fixtures (shared with Rust)', () => {
  it('has fixtures, each naming a function both sides run', () => {
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const cases = JSON.parse(readFileSync(path.join(DIR, file), 'utf8')) as { cases: Case[] }
      for (const c of cases.cases) expect(Object.keys(FUNCTIONS), `${file}: ${c.name}`).toContain(c.fn)
    }
  })

  for (const file of files) {
    it(`${file}: every case gives its expected answer`, async () => {
      const at = path.join(DIR, file)
      const fixture = JSON.parse(readFileSync(at, 'utf8')) as { _doc?: string; cases: Case[] }
      const update = process.env.UPDATE_GOLDEN === '1'
      for (const c of fixture.cases) {
        // JSON.parse/stringify: an answer as both sides see it (undefined fields dropped).
        const got = JSON.parse(JSON.stringify((await FUNCTIONS[c.fn](...(c.args as never[]))) ?? null)) as unknown
        if (update) c.expected = got
        else expect(got, `${file}: ${c.name}`).toEqual(c.expected)
      }
      if (update) writeFileSync(at, `${JSON.stringify(fixture, null, 2)}\n`)
    })
  }
})
