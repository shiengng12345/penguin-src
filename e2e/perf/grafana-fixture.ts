// A made-up Grafana for e2e/perf (`?system=grafana`), so the real Grafana page runs end to end in a plain browser:
// a dashboard laid out like FPMS Payment V3 (its recorded panel ids, types, grid places and target counts: 25 SLS
// panels, 4 stat + 21 timeseries, 46 targets, no variables), one laid out like Masskara JVM (13 Prometheus panels,
// 17 targets, a constant and 2 chained label_values variables), one with the Kubernetes Pod board's variables (two
// query_result() lists the page reads through grafana_query before any card asks), and a fixed delay for every
// command, taken from the measured timings (kb-phase1/gate/GRAFSPEED/live-timings.md,
// plan-step-timings-2026-12-07.tsv). Every name, uid, address, query and value here is made up (example.invalid,
// 192.0.2.x); nothing is a secret.

type Args = Record<string, unknown>

export const GRAFANA_URL = 'https://grafana.example.invalid'
export const V3_UID = 'perf-sls-v3'
export const JVM_UID = 'perf-prom-jvm'
export const K8S_UID = 'perf-prom-k8s'
const SLS = { type: 'aliyun-log-service-datasource', uid: 'sls-fixture' }
const PROM = { type: 'prometheus', uid: 'prom-fixture' }
/** The K8s board's two Prometheus sources (its data source variable's regex picks them by name). */
const K8S_PROM = 'k8s-fixture-prod'

// --- delays (ms) -------------------------------------------------------------------------------------------------
// Each SLS panel's SQL time, by card (the page's order): lognormal quantiles (median 1497 ms, sigma 0.37) spanning
// exactly the measured 0.7-3.2 s (708 / 3226 ms single queries), spread over the cards as k*7 mod 25. Mean 1.6 s:
// the measured ~1.5-1.7 s per SLS panel. Run through Rust's buffered(4) they would take 11.8 s (measured 10.9-12.2 s).
const SLS_MS = [700, 1233, 1613, 2232, 1004, 1389, 1817, 3200, 1180, 1553, 2100, 932, 1337, 1743, 2661, 1125, 1497, 1992, 842, 1285, 1676, 2405, 1067, 1442, 1899]
// Prometheus panels: ~0.3-0.4 s each (live-timings #31/#32), quantiles of median 350 ms, sigma 0.15, as k*5 mod 13.
const PROM_MS = [268, 340, 399, 307, 360, 456, 330, 384, 292, 350, 419, 319, 371]
/** The fixed part of every command; `grafana_query` adds its panel's time to the data source list Rust reads first. */
export const DELAY_MS: Record<string, number> = {
  grafana_alerts: 60,
  grafana_search: 300,
  grafana_datasources: 110,
  grafana_dashboard: 150,
  grafana_label_values: 94,
  // Rust GETs /api/datasources before every panel query (ops/grafana/mod.rs:510): 59-168 ms measured.
  grafana_query: 110,
  // No place is known, so the check does not go out (coverage.rs).
  grafana_coverage: 5,
}
/** A query_result() list: one instant Prometheus query through `grafana_query`. Not measured: its data source read plus
 *  a label lookup's time. */
const LIST_MS = DELAY_MS.grafana_query! + DELAY_MS.grafana_label_values!
/** Rust's whole-dashboard read (grafana_dashboard_read), as measured: V3 10.9 s, Masskara JVM 1.67-1.77 s (the K8s
 *  board: taken as the JVM one, not measured). */
const READ_MS: Record<string, number> = { [V3_UID]: 10_900, [JVM_UID]: 1_700, [K8S_UID]: 1_700 }
/** `?board=jvm`: the owner picked one host on the JVM-shaped board (a value, not All), so a host Grafana lists later
 *  changes no card's query (plan 5.2, P0-1). */
export const JVM_CHOSEN = { host: ['192.0.2.11:8080'] }

// --- the dashboards ----------------------------------------------------------------------------------------------
// [id, type, x, y, w, targets, unit] in Grafana's order; rows (ids 1, 6, 17) hold nothing, as in V3.
const V3_SHAPE: Array<[number, string, number, number, number, number, string]> = [
  [2, 'stat', 0, 1, 6, 1, 'reqps'], [3, 'stat', 6, 1, 6, 1, 'reqps'], [4, 'stat', 12, 1, 6, 1, 'ms'], [5, 'stat', 18, 1, 6, 1, 'percent'],
  [7, 'timeseries', 0, 7, 12, 1, 'reqps'], [8, 'timeseries', 12, 7, 12, 3, 'ms'], [9, 'timeseries', 0, 15, 12, 3, 'ms'], [10, 'timeseries', 12, 15, 12, 1, 'reqps'],
  [11, 'timeseries', 0, 23, 12, 2, 'ms'], [12, 'timeseries', 12, 23, 12, 3, 'ms'], [13, 'timeseries', 0, 31, 12, 2, 'ms'], [14, 'timeseries', 12, 31, 12, 3, 'ms'],
  [15, 'timeseries', 0, 39, 12, 3, 'ms'], [16, 'timeseries', 12, 39, 12, 2, 'short'], [18, 'timeseries', 0, 48, 12, 1, 'reqps'], [19, 'timeseries', 12, 48, 12, 3, 'ms'],
  [20, 'timeseries', 0, 56, 12, 2, 'ms'], [21, 'timeseries', 12, 56, 12, 1, 'short'], [22, 'timeseries', 0, 64, 12, 3, 'ms'], [23, 'timeseries', 12, 64, 12, 1, 'short'],
  [24, 'timeseries', 0, 72, 12, 2, 'ms'], [25, 'timeseries', 12, 72, 12, 1, 'short'], [26, 'timeseries', 0, 80, 12, 1, 'ms'], [27, 'timeseries', 12, 80, 12, 1, 'ms'],
  [28, 'timeseries', 0, 88, 24, 3, 'ms'],
]
const TAGS = [['P50', '0.5'], ['P95', '0.95'], ['MAX', '1']]
const custom = (bars: boolean) => ({ axisBorderShow: false, axisCenteredZero: false, axisColorMode: 'text', axisLabel: '', axisPlacement: 'auto', barAlignment: 0, barWidthFactor: 0.6, drawStyle: bars ? 'bars' : 'line', fillOpacity: bars ? 80 : 10, gradientMode: 'none', hideFrom: { legend: false, tooltip: false, viz: false }, insertNulls: false, lineInterpolation: 'linear', lineWidth: 1, pointSize: 5, scaleDistribution: { type: 'linear' }, showPoints: 'auto', spanNulls: false, stacking: { group: 'A', mode: bars ? 'normal' : 'none' }, thresholdsStyle: { mode: 'off' } })
const thresholds = { mode: 'absolute', steps: [{ color: 'green' }, { color: 'red', value: 80 }] }

function slsPanel([id, type, x, y, w, targets, unit]: (typeof V3_SHAPE)[number]): Record<string, unknown> {
  const event = `perf_p${id}`
  const stat = type === 'stat'
  return {
    datasource: SLS, description: `Made-up ${event} event, per minute`, id, type, title: `Fixture panel ${id} (${unit})`, pluginVersion: '12.0.2',
    gridPos: { h: stat ? 5 : 8, w, x, y },
    fieldConfig: { defaults: { ...(stat ? { decimals: 2 } : { color: { mode: 'palette-classic' }, custom: custom(unit === 'reqps' || unit === 'short') }), mappings: [], thresholds, unit, ...(unit === 'percent' ? { max: 100, min: 0 } : {}) }, overrides: [] },
    options: stat
      ? { colorMode: 'value', graphMode: 'area', justifyMode: 'auto', orientation: 'auto', percentChangeColorMode: 'standard', reduceOptions: { calcs: ['mean'], fields: '', values: false }, showPercentChange: false, textMode: 'value', wideLayout: true }
      : { legend: { calcs: ['mean', 'max'], displayMode: 'table', placement: 'bottom', showLegend: true }, tooltip: { hideZeros: false, mode: 'multi', sort: 'desc' } },
    targets: Array.from({ length: targets }, (_, t) => ({
      datasource: SLS, logstore: 'platform-fixture', refId: String.fromCharCode(65 + t), xcol: 't', ycol: '#:#v',
      query: `monitor_metrics and ${event} | select __time__ - __time__ % 60 as t, '${TAGS[t]![0]}' as tag, approx_percentile(cast(json_extract_scalar(attributes,'$.value') as double), ${TAGS[t]![1]}) as v from log where json_extract_scalar(attributes,'$.name') = '${event}' group by t, tag order by t limit all`,
    })),
  }
}
const row = (id: number, y: number, title: string) => ({ collapsed: false, gridPos: { h: 1, w: 24, x: 0, y }, id, panels: [], title, type: 'row' })
const V3_BOARD = {
  annotations: { list: [] }, editable: true, id: 9001, links: [], preload: false, refresh: '1m', schemaVersion: 41, tags: ['fixture', 'sls'], templating: { list: [] },
  time: { from: 'now-6h', to: 'now' }, timezone: 'browser', title: 'Fixture SLS board (V3 shape)', uid: V3_UID, version: 2,
  panels: [row(1, 0, 'Overview'), ...V3_SHAPE.slice(0, 4).map(slsPanel), row(6, 6, 'Top-up'), ...V3_SHAPE.slice(4, 14).map(slsPanel), row(17, 47, 'Withdrawal'), ...V3_SHAPE.slice(14).map(slsPanel)],
}

// Masskara JVM's shape: 13 timeseries, 17 targets (4 panels with 2), cluster constant, service and host label_values.
const JVM_IDS = [2, 3, 4, 5, 6, 7, 9, 10, 12, 13, 14, 16, 17]
const JVM_BOARD = {
  annotations: { list: [] }, editable: true, id: 9002, links: [], schemaVersion: 41, tags: ['fixture', 'jvm'], time: { from: 'now-3h', to: 'now' }, title: 'Fixture JVM board', uid: JVM_UID, version: 7,
  templating: { list: [
    { name: 'cluster', type: 'constant', hide: 2, query: 'fixture-cluster', current: { text: 'fixture-cluster', value: 'fixture-cluster' }, options: [{ text: 'fixture-cluster', value: 'fixture-cluster', selected: true }] },
    { name: 'service', label: 'Service', type: 'query', datasource: PROM, query: 'label_values(jvm_info{cluster="$cluster"}, service)', current: { text: 'jvm-fixture-server', value: 'jvm-fixture-server' } },
    { name: 'host', label: 'Host', type: 'query', datasource: PROM, includeAll: true, multi: true, query: 'label_values(jvm_info{cluster="$cluster", service="$service"}, host)', current: { text: 'All', value: '$__all' } },
  ] },
  panels: JVM_IDS.map((id, i) => ({
    datasource: PROM, id, type: 'timeseries', title: `Fixture JVM panel ${id}`, gridPos: { h: 8, w: 12, x: (i % 2) * 12, y: Math.floor(i / 2) * 8 },
    fieldConfig: { defaults: { color: { mode: 'palette-classic' }, custom: custom(false), mappings: [], thresholds, unit: i % 3 === 0 ? 'bytes' : 'short' }, overrides: [] },
    targets: Array.from({ length: i < 4 ? 2 : 1 }, (_, t) => ({ datasource: PROM, refId: String.fromCharCode(65 + t), expr: `jvm_fixture_${id}_${t}{cluster="$cluster", service="$service", host=~"$host", perf="perf_p${id}"}`, legendFormat: '{{host}}' })),
  })),
}
// The Kubernetes Pod board's variables (the shapes tests.rs and grafana.test.ts take, names made up): the data source
// regex is a group and the saved value a uid; account and cluster are query_result() lists of the chosen source; the
// hidden kubeDatasource is of a type no source has; namespace, node and pod are label_values, node and pod include-all
// + multi, saved All with allValue .*. 8 Prometheus panels on all of them.
const K8S_DS = { type: 'prometheus', uid: '${datasource}' }
const K8S_IDS = [2, 3, 4, 5, 6, 7, 8, 9]
const K8S_BOARD = {
  annotations: { list: [] }, editable: true, id: 9003, links: [], schemaVersion: 41, tags: ['fixture', 'k8s'], time: { from: 'now-3h', to: 'now' }, title: 'Fixture K8s board', uid: K8S_UID, version: 3,
  templating: { list: [
    { name: 'datasource', type: 'datasource', query: 'prometheus', regex: '/^k8s-east-(prod|test)/', includeAll: false, current: { text: 'k8s-east-prod', value: K8S_PROM } },
    { name: 'account', type: 'query', datasource: K8S_DS, regex: '/account="(Alpha-PROD|Beta-PROD|Beta-QAT)"/', current: { text: 'Alpha-PROD', value: 'Alpha-PROD' },
      query: { qryType: 3, query: 'query_result(count by(account) (  label_replace(cpu_seconds_total, "account", "$1", "unique_cluster_account", "Resource_(.*)")))' } },
    { name: 'cluster', type: 'query', datasource: K8S_DS, regex: '/unique_cluster_name="([^"]+)"/', current: { text: 'east-prod-1', value: 'east-prod-1' },
      query: { qryType: 3, query: 'query_result(count by(unique_cluster_name) (cpu_seconds_total{unique_cluster_account=~"Resource_$account"}))' } },
    { name: 'kubeDatasource', type: 'datasource', query: 'aliyun-kubernetes-datasource', regex: '/^k8s-c0ffee/', hide: 2, includeAll: false, current: { text: '', value: '' } },
    { name: 'namespace', type: 'query', datasource: K8S_DS, regex: '', includeAll: false, current: { text: 'ns-a', value: 'ns-a' },
      query: { qryType: 1, query: 'label_values(kube_pod_created{unique_cluster_account=~"Resource_$account", unique_cluster_name=~"$cluster"},namespace)' } },
    { name: 'node', type: 'query', datasource: K8S_DS, regex: '', includeAll: true, multi: true, allValue: '.*', current: { text: 'All', value: '$__all' },
      query: { qryType: 1, query: 'label_values(kube_pod_info{namespace="$namespace", unique_cluster_account=~"Resource_$account", unique_cluster_name=~"$cluster"},node)' } },
    { name: 'pod', type: 'query', datasource: K8S_DS, regex: '', includeAll: true, multi: true, allValue: '.*', current: { text: ['All'], value: ['$__all'] },
      query: { query: 'label_values(kube_pod_info{namespace="$namespace",node=~"${node}.*"}, pod)' } },
  ] },
  panels: K8S_IDS.map((id, i) => ({
    datasource: K8S_DS, id, type: 'timeseries', title: `Fixture K8s panel ${id}`, gridPos: { h: 8, w: 12, x: (i % 2) * 12, y: Math.floor(i / 2) * 8 },
    fieldConfig: { defaults: { color: { mode: 'palette-classic' }, custom: custom(false), mappings: [], thresholds, unit: 'short' }, overrides: [] },
    // Account and cluster first: a card's logged text keeps only the first 160 characters.
    targets: [{ datasource: K8S_DS, refId: 'A', legendFormat: '{{pod}}',
      expr: `sum by(pod) (rate(container_cpu_usage_seconds_total{unique_cluster_account=~"Resource_$account", unique_cluster_name=~"$cluster", namespace="$namespace", node=~"$node", pod=~"$pod", perf="perf_p${id}"}[5m]))` }],
  })),
}
const BOARDS: Record<string, Record<string, unknown>> = { [V3_UID]: V3_BOARD, [JVM_UID]: JVM_BOARD, [K8S_UID]: K8S_BOARD }
const FOLDERS: Record<string, [string, string]> = { [V3_UID]: ['Fixture payments', 'fold-pay'], [JVM_UID]: ['Fixture JVM', 'fold-jvm'], [K8S_UID]: ['Fixture K8s', 'fold-k8s'] }

/** Cards in the page's order (top to bottom, left to right) for each board: its panel ids. */
const CARD_IDS: Record<string, number[]> = { [V3_UID]: V3_SHAPE.map((p) => p[0]), [JVM_UID]: JVM_IDS, [K8S_UID]: K8S_IDS }
const panelMs = (uid: string, id: number): number => (uid === V3_UID ? SLS_MS : PROM_MS)[CARD_IDS[uid]!.indexOf(id)] ?? 500

// --- what each command answers --------------------------------------------------------------------------------------
const SOURCES = [
  { uid: SLS.uid, name: 'sls-fixture-platform', type: SLS.type, isDefault: false },
  { uid: PROM.uid, name: 'prometheus-fixture', type: 'prometheus', isDefault: true },
  { uid: K8S_PROM, name: 'k8s-east-prod', type: 'prometheus', isDefault: false },
  { uid: 'k8s-fixture-test', name: 'k8s-east-test', type: 'prometheus', isDefault: false },
  // 73 more, as the measured list has 77.
  ...Array.from({ length: 73 }, (_, i) => ({ uid: `ds-fixture-${String(i).padStart(2, '0')}`, name: `fixture-source-${i}`, type: ['aliyun-log-service-datasource', 'prometheus', 'loki', 'mysql', 'alertmanager'][i % 5]!, isDefault: false })),
]
const HITS = [
  { uid: V3_UID, title: V3_BOARD.title, folderTitle: FOLDERS[V3_UID]![0], tags: ['fixture'], url: `/d/${V3_UID}` },
  { uid: JVM_UID, title: JVM_BOARD.title, folderTitle: FOLDERS[JVM_UID]![0], tags: ['fixture'], url: `/d/${JVM_UID}` },
  { uid: K8S_UID, title: K8S_BOARD.title, folderTitle: FOLDERS[K8S_UID]![0], tags: ['fixture'], url: `/d/${K8S_UID}` },
  // ~400 dashboards, as measured (101 KB).
  ...Array.from({ length: 397 }, (_, i) => ({ uid: `perf-board-${i}`, title: `Fixture board ${i}`, folderTitle: `Fixture folder ${i % 23}`, tags: [], url: `/d/perf-board-${i}` })),
]
// The K8s board's lists, keyed as grafanaParity.test.ts / grafana.test.ts key them ("uid|expr" for a query_result()
// list, "uid|label|match" for label values); a key not here fails, as there, and the page keeps the saved value.
const K8S_SERIES: Record<string, Array<Record<string, string>>> = {
  [`${K8S_PROM}|count by(account) (  label_replace(cpu_seconds_total, "account", "$1", "unique_cluster_account", "Resource_(.*)"))`]:
    [{ account: 'Beta-PROD' }, { account: 'Alpha-PROD' }, { account: 'Beta-QAT' }, { account: 'Gamma-PROD' }],
  [`${K8S_PROM}|count by(unique_cluster_name) (cpu_seconds_total{unique_cluster_account=~"Resource_Alpha-PROD"})`]: [{ unique_cluster_name: 'east-prod-1' }, { unique_cluster_name: 'east-prod-2' }],
}
const K8S_LABELS: Record<string, string[]> = {
  [`${K8S_PROM}|namespace|kube_pod_created{unique_cluster_account=~"Resource_Alpha-PROD", unique_cluster_name=~"east-prod-1"}`]: ['ns-a', 'ns-b'],
  [`${K8S_PROM}|node|kube_pod_info{namespace="ns-a", unique_cluster_account=~"Resource_Alpha-PROD", unique_cluster_name=~"east-prod-1"}`]: ['node-1', 'node-2'],
  [`${K8S_PROM}|pod|kube_pod_info{namespace="ns-a",node=~".*.*"}`]: ['pod-1', 'pod-2'],
}
const notListed = (what: string): never => { throw { code: 'SERVER_ERROR', message_zh: `夹具里没有：${what}`, message_en: `Not in the fixture: ${what}`, retryable: false } }
const ALERTS = Array.from({ length: 5 }, (_, i) => ({
  fingerprint: `fixture-alert-${i}`, name: `DatasourceError fixture ${i}`, alertname: 'DatasourceError', folder: 'Fixture alerts', severity: 'critical', summary: null, description: null,
  error: 'fixture data source failed', startsAt: '2026-09-14T02:00:00Z', updatedAt: '2026-12-07T06:00:00Z', silenced: false, dashboardUid: null, panelId: null, ruleUid: `fixture-rule-${i}`,
}))

/** The panel a `grafana_query` is for, from the `perf_p<id>` its queries carry; null for anything else. */
export function panelOf(command: string, args: Args): number | null {
  if (command !== 'grafana_query') return null
  const first = (((args.args ?? {}) as Args).queries as Array<Record<string, unknown>> | undefined)?.[0]
  const found = /perf_p(\d+)/.exec(String(first?.query ?? first?.expr ?? ''))
  return found ? Number(found[1]) : null
}
const boardOf = (args: Args): string => String(((args.args ?? {}) as Args).uid ?? '')
/** The board a `grafana_query` is for: the boards share panel ids, not data sources. */
export function boardOfQuery(args: Args): string {
  const first = (((args.args ?? {}) as Args).queries as Array<Record<string, unknown>> | undefined)?.[0]
  const uid = String((first?.datasource as { uid?: unknown } | undefined)?.uid)
  return uid === PROM.uid ? JVM_UID : uid.startsWith('k8s-fixture-') ? K8S_UID : V3_UID
}
/** A query_result() list (grafanaPlan.ts `grafanaQueryResult`): one instant query, no card's. */
const listing = (args: Args): Record<string, unknown> | null => {
  const first = (((args.args ?? {}) as Args).queries as Array<Record<string, unknown>> | undefined)?.[0]
  return first?.instant === true ? first : null
}

/** How many SLS / Prometheus queries a call stands for: a card's targets, or every target of a whole-dashboard read. */
export function queriesIn(command: string, args: Args): number {
  if (command === 'grafana_query') return ((((args.args ?? {}) as Args).queries as unknown[] | undefined) ?? []).length
  if (command !== 'grafana_dashboard_read') return 0
  return ((BOARDS[boardOf(args)]?.panels ?? []) as Array<{ targets?: unknown[] }>).reduce((sum, p) => sum + (p.targets?.length ?? 0), 0)
}

/** How long `command` takes, as measured. */
export function delayOf(command: string, args: Args): number {
  if (command === 'grafana_dashboard_read') return READ_MS[boardOf(args)] ?? 1_000
  const panel = panelOf(command, args)
  if (panel !== null) return DELAY_MS.grafana_query! + panelMs(boardOfQuery(args), panel)
  if (command === 'grafana_query' && listing(args)) return LIST_MS
  return DELAY_MS[command] ?? 0
}

// A made-up series: a level with a slow wave and a deterministic wiggle, one point a minute over the window.
function frame(tag: string, from: number, to: number, base: number): Record<string, unknown> {
  const start = Math.floor(from / 60_000) * 60_000
  const times: number[] = []
  for (let t = start; t <= to && times.length < 600; t += 60_000) times.push(t)
  const values = times.map((_, i) => Math.round((base * (1 + 0.15 * Math.sin(i / 9) + 0.05 * (((i * 7919) % 13) / 13))) * 100) / 100)
  return { schema: { refId: tag, fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels: { tag } }] }, data: { values: [times, values] } }
}

function query(args: Args): unknown {
  const a = (args.args ?? {}) as Args
  const from = Number(a.from), to = Number(a.to)
  const list = listing(args)
  if (list) {
    // As grafana.test.ts answers a query_result() read: one frame per series, its labels on the value, one point.
    const key = `${String((list.datasource as { uid?: unknown } | undefined)?.uid)}|${String(list.expr)}`
    const series = K8S_SERIES[key] ?? notListed(key)
    return { results: { A: { status: 200, frames: series.map((labels) => ({ schema: { refId: 'A', fields: [{ name: 'Time', type: 'time' }, { name: 'Value', type: 'number', labels }] }, data: { values: [[to], [1]] } })) } } }
  }
  const queries = (a.queries ?? []) as Array<Record<string, unknown>>
  const panel = panelOf('grafana_query', args) ?? 0
  const results: Record<string, unknown> = {}
  queries.forEach((q, i) => { results[String(q.refId)] = { status: 200, frames: [frame(TAGS[i % 3]![0]!, from, to, 40 + panel * 3 + i * 25)] } })
  return { results }
}

function judged(uid: string): unknown {
  const ids = CARD_IDS[uid]!
  const board = BOARDS[uid] as { panels: Array<Record<string, unknown>>; title: string }
  const panels = ids.map((id, k) => {
    const p = board.panels.find((one) => one.id === id)!
    const unit = (p.fieldConfig as { defaults: { unit: string } }).defaults.unit
    // About a third steady, the rest worth a look (measured V3: 8 steady, 17 watch).
    const verdict = k % 3 === 0 ? 'steady' : k % 3 === 1 ? 'spike' : 'rising'
    const typical = 40 + id * 3
    return { id, title: p.title, type: p.type, state: 'ok', verdict, unit, typical, peak: typical * 1.6, latest: typical * 1.1, peakAt: '2026-12-07T05:00:00Z', limit: null, error: null, errorKind: null,
      sentence: `${String(p.title)}: ${verdict} around ${typical} ${unit}.`, what: null, notes: [] }
  })
  return {
    panels, summary: { zh: `${panels.length} 个面板`, en: `${panels.length} panels`, total: panels.length },
    memory: null, completeness: { complete: true, read: panels.length, total: panels.length, skipped: [], zh: `全部读完：${panels.length}/${panels.length} 个面板` },
    dashboard: { uid, title: board.title }, variables: [], coverage: null, window: {},
  }
}

/** Every command the Grafana page (and the Ops page around it) sends, answered from the data above. */
export const GRAFANA_ANSWERS: Record<string, (args: Args) => unknown> = {
  grafana_url_get: () => GRAFANA_URL,
  ops_credential_status: () => ({ set: true, username: null, kind: 'token', secret: null }),
  grafana_alerts: () => ALERTS,
  grafana_search: () => HITS,
  grafana_datasources: () => SOURCES,
  grafana_dashboard: (args) => {
    const uid = boardOf(args)
    if (!BOARDS[uid]) throw { code: 'NOT_FOUND', message_zh: '没有这个看板', message_en: 'No such dashboard', retryable: false }
    return { dashboard: BOARDS[uid], folderTitle: FOLDERS[uid]![0], folderUid: FOLDERS[uid]![1] }
  },
  grafana_label_values: (args) => {
    const a = (args.args ?? {}) as Args
    if (String(a.datasource_uid).startsWith('k8s-fixture-')) {
      const key = `${String(a.datasource_uid)}|${String(a.label)}|${((a.match ?? []) as string[]).join('&')}`
      return K8S_LABELS[key] ?? notListed(key)
    }
    return String(a.label) === 'service' ? ['jvm-fixture-server', 'jvm-fixture-worker'] : ['192.0.2.11:8080', '192.0.2.12:8080']
  },
  grafana_query: query,
  grafana_dashboard_read: (args) => judged(boardOf(args)),
  grafana_coverage: () => ({ place: null, datasources: [], slsQueries: [] }),
}

/** What a page that opened `uid` before keeps in opsCache (opsCache.ts keys): the same answers the commands give now.
 *  `?cache=1` writes them before the app starts, as after a restart (they live in app storage). The JVM board's resolved
 *  variables are added by the harness, which resolves them with the page's own code. */
export function revisitCache(uid: string = V3_UID): Record<string, unknown> {
  return {
    [`grafana:alerts:${GRAFANA_URL}`]: ALERTS,
    [`grafana:hits:${GRAFANA_URL}`]: HITS,
    [`grafana:sources:${GRAFANA_URL}`]: SOURCES,
    [`grafana:board:${GRAFANA_URL}:${uid}`]: { dashboard: BOARDS[uid], folderTitle: FOLDERS[uid]![0], folderUid: FOLDERS[uid]![1] },
    // V3 has no variables: nothing chosen, nothing resolved.
    ...(uid === V3_UID ? { [`grafana:vars:${GRAFANA_URL}:${V3_UID}:{}`]: { values: {}, readOnly: [] } } : {}),
  }
}
