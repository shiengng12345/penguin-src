import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import { ALL, applyRegex, customOptions, interpolate, parseLabelValues, pickValues, readVariables, references, resolveOrder, type Values } from './grafanaVars'
import { formatValue, limitOf, panelsOf, readFrames, readPanel, stateOf, warns, type Series } from './grafanaRead'
import { resolveVariables } from './grafanaPlan'
import { grafanaQuery, type GrafanaSource } from '../opsApi'

vi.mock('../opsApi', async (original) => ({ ...(await original<typeof import('../opsApi')>()), grafanaQuery: vi.fn() }))

// Shaped like a real dashboard's templating (a datasource, chained label_values, a custom multi with All).
const DASHBOARD = {
  templating: { list: [
    { name: 'datasource', type: 'datasource', label: 'Datasource', query: 'prometheus', regex: '/^gateway-singapore/', current: { value: 'ds1' } },
    { name: 'env', type: 'query', label: 'Env', datasource: { type: 'prometheus', uid: '${datasource}' }, query: { query: 'label_values(info{product=~"a|b"},Env)' }, current: { value: 'PROD' } },
    { name: 'project', type: 'query', datasource: { uid: '${datasource}' }, query: { query: 'label_values(info{Env="$env"},Project)' }, current: { value: 'FPMS' } },
    { name: 'cluster', type: 'query', datasource: { uid: '${datasource}' }, query: { query: 'label_values(info{Project="$project", Env="$env"},instanceName)' }, current: { value: 'db-1' }, hide: 2 },
    { name: 'role', type: 'custom', query: 'Primary, Secondary, Mongos : s-, A\\, B', multi: true, includeAll: true, current: { value: ['$__all'] } },
  ] },
  panels: [
    { id: 2, type: 'timeseries', title: 'IOPS', gridPos: { x: 12, y: 0 } },
    { id: 9, type: 'row', panels: [{ id: 3, type: 'stat', title: 'Lag', gridPos: { x: 0, y: 9 } }] },
    { id: 1, type: 'timeseries', title: 'CPU', gridPos: { x: 0, y: 0 } },
  ],
}

describe('Grafana variables', () => {
  const vars = readVariables(DASHBOARD)

  it('reads each variable with its label, query, datasource and saved value', () => {
    expect(vars.map((v) => [v.name, v.label, v.type])).toEqual([['datasource', 'Datasource', 'datasource'], ['env', 'Env', 'query'], ['project', 'project', 'query'], ['cluster', 'cluster', 'query'], ['role', 'role', 'custom']])
    expect(vars[1]).toMatchObject({ query: 'label_values(info{product=~"a|b"},Env)', datasourceUid: '${datasource}', saved: ['PROD'] })
    expect(vars[3].hidden).toBe(true)
    expect(vars[4]).toMatchObject({ multi: true, includeAll: true, saved: [ALL] })
  })

  it('splits custom options, keeping an escaped comma and naming "text : value"', () => {
    expect(customOptions('Primary, Secondary, Mongos : s-, A\\, B')).toEqual([
      { text: 'Primary', value: 'Primary' }, { text: 'Secondary', value: 'Secondary' }, { text: 'Mongos', value: 's-' }, { text: 'A, B', value: 'A, B' },
    ])
  })

  it('orders variables after the ones they use and reports a cycle', () => {
    expect(resolveOrder([...vars].reverse()).order.map((v) => v.name)).toEqual(['role', 'datasource', 'env', 'project', 'cluster'])
    const cyclic = readVariables({ templating: { list: [{ name: 'a', type: 'query', query: '$b' }, { name: 'b', type: 'query', query: '${a}' }] } })
    expect(resolveOrder(cyclic)).toEqual({ order: [], cyclic: ['a', 'b'] })
    expect(references('x{a="$a", b=~"${b:regex}", c="[[c]]"} [$__rate_interval]')).toEqual(['a', 'b', 'c'])
  })

  it('takes label_values apart, braces and commas inside the selector kept', () => {
    expect(parseLabelValues('label_values(info{product=~"a|b", Env="$env"},Project)')).toEqual({ match: 'info{product=~"a|b", Env="$env"}', label: 'Project' })
    expect(parseLabelValues('label_values(job)')).toEqual({ match: null, label: 'job' })
    expect(parseLabelValues('query_result(up)')).toBeNull()
  })

  it('filters options with the variable regex, flags and named groups included', () => {
    const options = ['gateway-singapore-prod', 'gateway-us', 'arms'].map((v) => ({ text: v, value: v }))
    expect(applyRegex(options, '/^gateway-singapore/').map((o) => o.value)).toEqual(['gateway-singapore-prod'])
    expect(applyRegex(options, '/gateway-(?<text>\\w+)/').map((o) => o.text)).toEqual(['singapore', 'us'])
    expect(applyRegex(options, '/[bad/')).toHaveLength(3)
  })

  // Golden cases (plan.json) that Rust runs too, so both sides take one input: tests.rs ›
  // golden::data_source_regexes_and_the_kubernetes_pod_board_resolve_as_grafana_does asserts the same as here.
  async function goldenCase(name: string): Promise<{ values: Values; readOnly: string[]; asked: string[] }> {
    const { cases } = JSON.parse(readFileSync(path.resolve(process.cwd(), 'src-tauri/src/ops/grafana/testdata/golden/plan.json'), 'utf8')) as { cases: Array<{ name: string; args: unknown[] }> }
    const [board, chosen, sources, span, labels, keep, results = {}] = cases.find((c) => c.name === name)!.args as [unknown, Record<string, string[]>, GrafanaSource[], { from: number; to: number },
      Record<string, string[]>, string[], Record<string, string[]>?]
    const asked: string[] = []
    const found = (table: Record<string, string[]>, key: string): string[] => { if (!table[key]) throw new Error(`not in the case: ${key}`); return table[key] }
    const got = await resolveVariables(readVariables(board), chosen, sources, span, async (uid, label, match) => {
      asked.push(`${uid} ${label} ${match.join('&')}`)
      return found(labels, `${uid}|${label}|${match.join('&')}`)
    }, new Set(keep), async (source, expr) => {
      asked.push(`${source.uid} query_result ${expr}`)
      return found(results, `${source.uid}|${expr}`)
    })
    return { ...got, asked }
  }

  // Grafana only tests a data source's name with the variable's regex: taking a group out left the Kubernetes Pod
  // board's data source with no option, and 19 of its 22 panels queried empty values.
  it('lets a data source variable\'s regex only pick whole names, as Grafana does', async () => {
    const { values, readOnly } = await goldenCase('variables: a data source regex only picks whole names (a capturing and a named group, saved by name)')
    expect(values.ds1).toMatchObject({ values: ['u-uat'], options: [{ text: 'arms-prom-prod', value: 'u-prod' }, { text: 'arms-prom-uat', value: 'u-uat' }] })
    expect(values.ds2).toMatchObject({ values: ['u-kube'], options: [{ text: 'kube-state-uat', value: 'u-kube' }] })
    expect(readOnly).toEqual([])
  })

  // The Kubernetes Pod board's real variable shapes (12-07), names made up: the data source regex is an alternation
  // group and its saved value a uid; account and cluster are query_result() lists of the chosen source (CP UAT
  // 2026-11-29); the hidden kubeDatasource is of a type Grafana has no source of; namespace, node and pod hang off
  // ${datasource}; node and pod are include-all + multi, saved All with allValue .*.
  it('resolves the Kubernetes Pod board as Grafana does, on its saved and on another data source', async () => {
    const asks = (uid: string, account: string, cluster: string, namespace: string): string[] => [
      `${uid} query_result count by(account) (  label_replace(cpu_seconds_total, "account", "$1", "unique_cluster_account", "Resource_(.*)"))`,
      `${uid} query_result count by(unique_cluster_name) (cpu_seconds_total{unique_cluster_account=~"Resource_${account}"})`,
      `${uid} namespace kube_pod_created{unique_cluster_account=~"Resource_${account}", unique_cluster_name=~"${cluster}"}`,
      `${uid} node kube_pod_info{namespace="${namespace}", unique_cluster_account=~"Resource_${account}", unique_cluster_name=~"${cluster}"}`,
      `${uid} pod kube_pod_info{namespace="${namespace}",node=~".*.*"}`,
    ]
    for (const [name, uid, account, cluster, namespace, accounts] of [
      ['the saved data source', 'u-prod', 'Alpha-PROD', 'east-prod-1', 'ns-a', ['Beta-PROD', 'Alpha-PROD', 'Beta-QAT']],
      // Before, the page kept the saved prod account and cluster here and read nothing; Grafana and Rust switch.
      ['the test data source chosen', 'u-test', 'Beta-QAT', 'east-qat-1', 'ns-q', ['Beta-QAT', 'Alpha-QAT']],
    ] as const) {
      const { values, readOnly, asked } = await goldenCase(`variables: Kubernetes Pod board (made-up names), ${name}`)
      expect(values.datasource!.options, name).toEqual([{ text: 'gateway-east-prod', value: 'u-prod' }, { text: 'gateway-east-test', value: 'u-test' }])
      expect(values.account!.options.map((o) => o.value), name).toEqual(accounts)
      expect(['datasource', 'account', 'cluster', 'kubeDatasource', 'namespace', 'node', 'pod'].map((v) => values[v]!.values), name)
        .toEqual([[uid], [account], [cluster], [], [namespace], [ALL], [ALL]])
      expect(readOnly, name).toEqual([])
      expect(asked, name).toEqual(asks(uid, account, cluster, namespace))
    }
  })

  it('reads a query_result() variable as the page does: one instant query through grafana_query', async () => {
    vi.mocked(grafanaQuery).mockResolvedValue({ results: { A: { frames: [
      { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels: { account: 'Beta-PROD' } }] }, data: { values: [[3_600_000], [1]] } },
      { schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels: { account: 'Gamma-PROD' } }] }, data: { values: [[3_600_000], [1]] } },
    ] } } })
    const board = { templating: { list: [
      { name: 'account', type: 'query', datasource: { uid: 'u-prod' }, regex: '/account="(Beta-PROD|Beta-QAT)"/', query: { query: 'query_result(count by(account) (up))' }, current: { value: 'Beta-QAT' } },
    ] } }
    const sources: GrafanaSource[] = [{ uid: 'u-prod', name: 'gateway-east-prod', type: 'prometheus', isDefault: true }]
    // No query_result reader given, as GrafanaPane calls it.
    const { values, readOnly } = await resolveVariables(readVariables(board), {}, sources, { from: 0, to: 3_600_900 }, async () => [])
    expect(grafanaQuery).toHaveBeenCalledWith('3600000', '3600000', [{ refId: 'A', datasource: { uid: 'u-prod', type: 'prometheus' }, expr: 'count by(account) (up)', instant: true, range: false }])
    expect(values.account).toMatchObject({ values: ['Beta-PROD'], options: [{ text: 'Beta-PROD', value: 'Beta-PROD' }] })
    expect(readOnly).toEqual([])
  })

  it('keeps the saved choice while it is an option, else the first; All stays All', () => {
    const options = [{ text: 'UAT', value: 'UAT' }, { text: 'PROD', value: 'PROD' }]
    expect(pickValues(vars[1], options)).toEqual(['PROD'])
    expect(pickValues(vars[1], [{ text: 'DR', value: 'DR' }])).toEqual(['DR'])
    expect(pickValues(vars[4], vars[4].options)).toEqual([ALL])
    expect(pickValues(vars[1], [])).toEqual([])
  })

  it('puts values in a query as Grafana does: one as is, several or All as an escaped alternation, formats on request', () => {
    const values: Values = {
      env: { values: ['PROD'], options: [], allValue: null },
      role: { values: [ALL], options: [{ text: 'Primary', value: 'Primary' }, { text: 'Mongos', value: 's-' }, { text: 'Dot', value: 'a.b' }], allValue: null },
      any: { values: [ALL], options: [], allValue: '.*' },
    }
    expect(interpolate('m{env="$env", role=~"$role"}[$__rate_interval]', values)).toBe('m{env="PROD", role=~"(Primary|s-|a\\\\.b)"}[$__rate_interval]')
    expect(interpolate('x=~"${any}"', values)).toBe('x=~".*"')
    expect(interpolate('${role:pipe} ${role:text} [[env]] $unknown', values)).toBe('Primary|s-|a.b Primary + Mongos + Dot PROD $unknown')
  })
})

describe('Grafana panel numbers', () => {
  const t = (i: number): number => 1_700_000_000_000 + i * 60_000
  const flat = (base: number, n = 30): Series => ({ name: 'a', times: Array.from({ length: n }, (_, i) => t(i)), values: Array.from({ length: n }, (_, i) => base + (i % 2)) })

  it('reads time series and tables out of the query frames, with Grafana\'s names and the first error', () => {
    const data = readFrames({
      A: { frames: [{ schema: { fields: [{ name: 'Time', type: 'time' }, { name: 'cpu', type: 'number', config: { displayNameFromDS: 'Primary(1)' } }] }, data: { values: [[1, 2], [5, null]] } }] },
      B: { error: 'datasource down', frames: [{ schema: { fields: [{ name: 'db', type: 'string' }, { name: 'n', type: 'number' }] }, data: { values: [['x', 'y'], [1, 2]] } }] },
    })
    expect(data.series).toEqual([{ name: 'Primary(1)', times: [1, 2], values: [5, null] }])
    expect(data.tables).toEqual([{ columns: ['db', 'n'], rows: [['x', 1], ['y', 2]] }])
    expect(data.error).toBe('datasource down')
  })

  it('says steady, spike, rising, near and over the way an owner would', () => {
    expect(readPanel([flat(25)], 100).verdict).toBe('steady')
    const spike = flat(25); spike.values[20] = 48
    expect(readPanel([spike], 100)).toMatchObject({ verdict: 'spike', peak: 48, peakAt: t(20) })
    const rising: Series = { name: 'r', times: Array.from({ length: 30 }, (_, i) => t(i)), values: Array.from({ length: 30 }, (_, i) => 20 + i * 1.5) }
    expect(readPanel([rising], 100).verdict).toBe('rising')
    expect(readPanel([flat(88)], 100).verdict).toBe('near')
    expect(readPanel([flat(100)], 100).verdict).toBe('over')
    expect(readPanel([{ name: 'e', times: [], values: [] }], 100).verdict).toBe('nodata')
    // The worst series decides the panel.
    expect(readPanel([flat(20), spike], 100).verdict).toBe('spike')
  })

  it('finds the panel limit from max, thresholds or a percent unit', () => {
    expect(limitOf({ fieldConfig: { defaults: { max: 80 } } })).toBe(80)
    expect(limitOf({ fieldConfig: { defaults: { thresholds: { mode: 'absolute', steps: [{ value: null }, { value: 70 }, { value: 90 }] } } } })).toBe(90)
    expect(limitOf({ fieldConfig: { defaults: { unit: 'percent' } } })).toBe(100)
    expect(limitOf({ fieldConfig: { defaults: { unit: 'percent', thresholds: { mode: 'percentage', steps: [{ value: 80 }] } } } })).toBe(100)
    expect(limitOf({})).toBeNull()
    // A fraction threshold left on a bytes or count panel is no limit (UAT 1.16.0: 483 MB "over 0.65").
    const leftover = (unit: string, expr: string) => ({ fieldConfig: { defaults: { unit, thresholds: { mode: 'absolute', steps: [{ color: 'green' }, { color: '#EAB839', value: 0.65 }, { color: 'red', value: 0.8 }] } } }, targets: [{ expr }] })
    expect(limitOf(leftover('bytes', 'sum(mem) by (c)'))).toBeNull()
    expect(limitOf(leftover('none', 'count(cpu) by (ns, c)'))).toBeNull()
    expect(limitOf(leftover('none', 'sum(irate(cpu[1m]))'))).toBe(0.65)
  })

  it('writes values in the panel unit', () => {
    expect(formatValue(25.43, 'percent')).toEqual({ number: '25.4', unit: '%' })
    expect(formatValue(0.66, 'percentunit')).toEqual({ number: '66', unit: '%' })
    expect(formatValue(1536, 'bytes')).toEqual({ number: '1.5', unit: 'KB' })
    expect(formatValue(2500, 'µs')).toEqual({ number: '2.5', unit: 'ms' })
    expect(formatValue(12, 'reqps')).toEqual({ number: '12', unit: 'reqps' })
  })

  it('lists panels top to bottom, left to right, rows opened up', () => {
    expect(panelsOf(DASHBOARD).map((p) => p.title)).toEqual(['CPU', 'IOPS', 'Lag'])
  })
})

describe('what a panel measures', () => {
  it('knows the common words from a title, the first match winning', async () => {
    const { whatKey } = await import('./grafanaWords')
    const titles = ['CPU', 'IOPS', 'Disk Bandwidth', 'Storage', 'Memory', 'Avg Respond Time', 'Replication Lag', 'Replica count', 'Read Queue', 'Slow Query Count', 'Connections (%)', 'QPS', 'Keys Scan']
    expect(titles.map(whatKey)).toEqual(['cpu', 'iops', 'bandwidth', 'storage', 'memory', 'latency', 'lag', 'replicas', 'queue', 'slow', 'connection', 'qps', null])
  })
})

// CP UAT 2026-11-29: a Ready panel is read through its value mappings (as `judge::state_of` in Rust).
describe('state panels', () => {
  const panel = (options: Record<string, { text: string; color?: string }>, steps: Array<{ color: string; value: number | null }>) => ({ fieldConfig: { defaults: { mappings: [{ type: 'value', options }], thresholds: { mode: 'absolute', steps } } } })
  it('a mapping\'s own colour decides; without one its text does, even on Grafana\'s default green base', () => {
    const coloured = panel({ 0: { text: 'Not Ready', color: 'red' }, 1: { text: 'Ready', color: 'green' } }, [{ color: 'red', value: null }, { color: 'green', value: 1 }])
    expect([stateOf(coloured, 0).bad, stateOf(coloured, 1).bad, stateOf(coloured, 1).ready]).toEqual([true, false, true])
    const plain = panel({ 0: { text: 'Not Ready' }, 1: { text: 'Ready' } }, [{ color: 'green', value: null }, { color: 'red', value: 80 }])
    expect([stateOf(plain, 0).bad, stateOf(plain, 1).bad]).toEqual([true, false])
  })
  it('warm colours warn in every form dashboards keep them', () => {
    expect(['red', 'dark-orange', '#F2495C', '#a00000', 'rgba(245, 54, 54, 0.9)', 'rgba(237, 129, 40, 0.89)'].map(warns)).toEqual([true, true, true, true, true, true])
    expect(['green', '#73BF69', 'rgba(50, 172, 45, 0.97)', 'blue', '#5794F2'].map(warns)).toEqual([false, false, false, false, false])
  })
})
