// Headless UI performance numbers (Chromium, no desktop app, no network): Vault / Argo CD / Jenkins lists with
// thousands of rows, a Jenkins console of up to 50 MiB, Settings with 1000 sites, the real app's first render, and
// the Grafana page opening a slow SLS board (PERF_ONLY=grafana for those alone).
//   PERF_OUT_DIR=<dir> pnpm exec vite build --config e2e/perf/vite.perf.config.mjs
//   node e2e/perf/perf.mjs <dir> [out.json]
// PERF_WINDOW=1920x1200 (default 1440x900), PERF_CROWD=<% per other SLS query running> (Grafana), PERF_MATCH=<part of
// a scenario name>, PERF_SKIP=<parts, comma separated>.
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { chromium } from '@playwright/test'

const dir = process.argv[2]
const outFile = process.argv[3]
const only = process.env.PERF_ONLY ? new Set(process.env.PERF_ONLY.split(',')) : null
const skip = (process.env.PERF_SKIP ?? '').split(',').filter(Boolean)
const [WIDTH, HEIGHT] = (process.env.PERF_WINDOW ?? '1440x900').split('x').map(Number)
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.json': 'application/json' }
const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^(\.\.[/\\])+/, '')
  try {
    const body = await readFile(join(dir, path === '/' ? 'index.html' : path))
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream' })
    res.end(body)
  } catch { res.writeHead(404); res.end() }
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const browser = await chromium.launch({ channel: 'chromium', headless: true })
const results = []

const LONGTASKS = () => {
  window.__longtasks = []
  new PerformanceObserver((list) => { for (const e of list.getEntries()) window.__longtasks.push(e.duration) }).observe({ type: 'longtask', buffered: true })
}

async function open(url) {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } })
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  page.on('crash', () => errors.push('PAGE CRASHED'))
  await page.addInitScript(LONGTASKS)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const t0 = Date.now()
  await page.goto(`${base}${url}`)
  return { page, cdp, errors, t0 }
}

async function metrics(page, cdp) {
  const { metrics: m } = await cdp.send('Performance.getMetrics')
  const get = (n) => m.find((x) => x.name === n)?.value ?? 0
  const lt = await page.evaluate(() => window.__longtasks ?? [])
  return {
    heapMB: +(get('JSHeapUsedSize') / 1048576).toFixed(1), domNodes: get('Nodes'),
    scriptMs: Math.round(get('ScriptDuration') * 1000), layoutMs: Math.round(get('LayoutDuration') * 1000),
    longTasks: lt.length, longTaskTotalMs: Math.round(lt.reduce((a, b) => a + b, 0)), longestTaskMs: Math.round(Math.max(0, ...lt)),
    perf: await page.evaluate(() => window.__perf ? { calls: window.__perf.calls, maxInFlight: window.__perf.maxInFlight, maxInFlightBy: window.__perf.maxInFlightBy } : null),
  }
}

const settle = (page) => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))

async function scenario(name, fn) {
  if (only && !only.has(name.split(':')[0])) return
  if (process.env.PERF_MATCH && !name.includes(process.env.PERF_MATCH)) return
  if (skip.some((part) => name.includes(part))) return
  try {
    const r = await fn()
    results.push({ name, ...r })
  } catch (e) { results.push({ name, failed: String(e).slice(0, 300) }) }
  console.log(JSON.stringify(results.at(-1)))
}

// --- startup: the real production bundle (dist index.html), no backend -------------------------------------
await scenario('startup', async () => {
  const { page, cdp, errors, t0 } = await open('/index.html')
  const js = []
  page.on('response', async (r) => { if (r.url().endsWith('.js')) js.push(r.url()) })
  await page.waitForSelector('nav, [role="navigation"], button', { timeout: 30000 })
  const first = Date.now() - t0
  await page.waitForLoadState('networkidle')
  await settle(page)
  const paint = await page.evaluate(() => Object.fromEntries(performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)])))
  const nav = await page.evaluate(() => { const n = performance.getEntriesByType('navigation')[0]; return { domContentLoaded: Math.round(n.domContentLoadedEventEnd), load: Math.round(n.loadEventEnd) } })
  const res = await page.evaluate(() => performance.getEntriesByType('resource').filter((e) => e.name.endsWith('.js')).map((e) => ({ name: e.name.split('/').pop(), kb: Math.round(e.decodedBodySize / 1024) })))
  const r = { firstInteractiveElementMs: first, ...paint, ...nav, jsFiles: res.length, jsKB: res.reduce((a, b) => a + b.kb, 0), biggest: res.sort((a, b) => b.kb - a.kb).slice(0, 6), ...(await metrics(page, cdp)), errors: errors.slice(0, 3) }
  await page.close()
  return r
})

// --- Vault: N secrets in N/10 service folders -----------------------------------------------------------------
for (const [rows, latency] of [[1000, 0], [1000, 30], [3000, 30]]) {
  await scenario(`vault:${rows}rows:${latency}ms`, async () => {
    const { page, cdp, errors, t0 } = await open(`/e2e/perf/perf-harness.html?module=vault&system=vault&rows=${rows}&latencyMs=${latency}`)
    const folders = rows / 10
    await page.waitForFunction((n) => window.__perf && (window.__perf.byCommand.vault_list ?? 0) >= n + 1 && window.__perf.inFlight === 0, folders, { timeout: 120000 })
    await settle(page)
    const loadedMs = Date.now() - t0
    const before = await metrics(page, cdp)
    const shown = await page.locator('[data-testid="vault-lane-row"]').count()
    const t1 = Date.now()
    await page.getByTestId('vault-lane-row').first().click()
    await settle(page)
    const laneFilterMs = Date.now() - t1
    const r = { loadedMs, rowsShown: shown, rowsAfterLane: await page.locator('[data-testid="vault-secret-row"]').count(), laneFilterMs, ...before, errors: errors.slice(0, 3) }
    await page.close()
    return r
  })
}

// --- Argo CD and Jenkins lists ----------------------------------------------------------------------------------
for (const rows of [1000, 5000]) {
  await scenario(`argocd:${rows}`, async () => {
    const { page, cdp, errors, t0 } = await open(`/e2e/perf/perf-harness.html?module=vault&system=argocd&rows=${rows}`)
    await page.waitForFunction((n) => document.querySelectorAll('[data-testid="argo-app-row"]').length >= n, rows, { timeout: 120000 })
    await settle(page)
    const r = { loadedMs: Date.now() - t0, rows: await page.locator('[data-testid="argo-app-row"]').count(), ...(await metrics(page, cdp)), errors: errors.slice(0, 3) }
    await page.close()
    return r
  })
  await scenario(`jenkins-tree:${rows}`, async () => {
    const { page, cdp, errors, t0 } = await open(`/e2e/perf/perf-harness.html?module=vault&system=jenkins&rows=${rows}`)
    await page.getByTestId('jenkins-browse').click({ timeout: 60000 })
    await settle(page)
    const opened = Date.now() - t0
    // Open every folder: the whole tree on screen.
    const t1 = Date.now()
    const folders = await page.locator('button:has-text("FOLDER_")').count()
    for (let i = 0; i < Math.min(folders, 20); i++) await page.locator('button:has-text("FOLDER_")').nth(i).click()
    await settle(page)
    const r = { loadedMs: opened, open20FoldersMs: Date.now() - t1, folders, ...(await metrics(page, cdp)), errors: errors.slice(0, 3) }
    await page.close()
    return r
  })
}

// --- Jenkins console ----------------------------------------------------------------------------------------------
for (const mb of [5, 20, 50]) {
  await scenario(`console:${mb}MiB`, async () => {
    const { page, cdp, errors, t0 } = await open(`/e2e/perf/perf-harness.html?module=vault&system=jenkins&rows=100&consoleMb=${mb}`)
    // Nothing opens until a build is picked.
    await page.getByTestId('jenkins-build-row').first().click()
    await page.getByTestId('jenkins-console').waitFor({ timeout: 60000 })
    const pieces = Math.ceil((mb * 1024 * 1024) / (4 * 1024 * 1024))
    const samples = []
    let done = false
    const deadline = Date.now() + 180000
    while (!done && Date.now() < deadline && !errors.includes('PAGE CRASHED')) {
      await page.waitForTimeout(1000)
      try {
        const m = await metrics(page, cdp)
        samples.push({ t: Date.now() - t0, heapMB: m.heapMB, domNodes: m.domNodes })
        done = await page.evaluate((n) => (window.__perf.byCommand.jenkins_console ?? 0) >= n && window.__perf.inFlight === 0, pieces)
      } catch (e) { errors.push(String(e).slice(0, 120)); break }
    }
    await settle(page).catch(() => {})
    const lines = await page.locator('[data-testid="jenkins-console"] [data-line]').count().catch(() => -1)
    const t1 = Date.now()
    await page.getByTestId('jenkins-first-error').click({ timeout: 30000 }).catch((e) => errors.push('first-error: ' + String(e).slice(0, 80)))
    await settle(page).catch(() => {})
    const r = { allPiecesMs: Date.now() - t0, pieces, lines, firstErrorJumpMs: Date.now() - t1, ...(await metrics(page, cdp).catch(() => ({}))), peakHeapMB: Math.max(0, ...samples.map((s) => s.heapMB)), errors: errors.slice(0, 4) }
    await page.close().catch(() => {})
    return r
  })
}

// --- Settings: 6 / 250 / 1000 sites x 4 environments, AI audit (10 000 rows, paged), AI permissions ------------------------------------------
for (const [section, marker, sites] of [['sites', 'site-list', 6], ['sites', 'site-list', 250], ['sites', 'site-list', 1000], ['ai-audit', 'ai-audit-row', 6], ['ai-permissions', 'ai-permissions', 6]]) {
  await scenario(`settings-${section}:${sites}sites`, async () => {
    const { page, cdp, errors, t0 } = await open(`/e2e/perf/perf-harness.html?module=settings&rows=1000&sites=${sites}#settings/${section}`)
    await page.getByTestId(marker).first().waitFor({ timeout: 60000 })
    await settle(page)
    const r = { loadedMs: Date.now() - t0, siteRows: await page.locator('[data-testid="site-list"] > *').count(), auditRows: await page.locator('[data-testid="ai-audit-row"]').count(), ...(await metrics(page, cdp)), errors: errors.slice(0, 3) }
    await page.close()
    return r
  })
}

// --- Grafana: the real page on a made-up V3-shaped SLS board (25 cards) and a JVM-shaped Prometheus one, every
// command after its measured delay (e2e/perf/grafana-fixture.ts). Times in ms from the page's first Grafana read.
// PERF_WINDOW and PERF_CROWD name each Grafana scenario (`grafana:cold [1920x1200 c1.7]`; round 1's plain names when
// neither is set). `cardsPerScreen`: how many of the board's cards the window shows; `must*`: the plan's two
// must-reproduce checks (5.2, P0-1).
const CROWD = process.env.PERF_CROWD ?? ''
const CONFIG = process.env.PERF_WINDOW || CROWD ? ` [${WIDTH}x${HEIGHT}${CROWD ? ` c${CROWD}` : ''}]` : ''
const GRAFANA = `/e2e/perf/perf-harness.html?module=vault&system=grafana${CROWD ? `&crowd=${CROWD}` : ''}`
const SLS_BOARD = 'perf-sls-v3'
const JVM_BOARD = 'perf-prom-jvm'
const V3_TITLE = 'Fixture SLS board (V3 shape)'
const JVM_TITLE = 'Fixture JVM board'
const DATA_READS = new Set(['grafana_alerts', 'grafana_search', 'grafana_datasources', 'grafana_dashboard', 'grafana_label_values', 'grafana_query', 'grafana_dashboard_read'])
/** What a card waits on: its board, the variables and its own query (not the whole-dashboard read, alerts or lists). */
const CARD_READS = ['grafana_dashboard', 'grafana_label_values', 'grafana_query']
const grafanaNow = (page) => page.evaluate(() => window.__grafana())
// Until none of `reads` has been running, started or ended for `quiet` ms.
const grafanaIdle = (page, quiet = 1000, reads = [...DATA_READS]) => page.waitForFunction(([quiet, reads]) => {
  const g = window.__grafana?.()
  const log = (g?.log ?? []).filter((c) => reads.includes(c.cmd))
  return g && g.t0 !== null && log.length > 0 && log.every((c) => c.end !== undefined) && g.now - Math.max(...log.map((c) => c.end)) >= quiet
}, [quiet, reads], { timeout: 60000, polling: 100 })
const isJvm = (title) => title.startsWith('Fixture JVM panel')
const panelId = (title) => Number(/panel (\d+)/.exec(title)?.[1])
const queriesOf = (g, title) => g.log.filter((c) => c.cmd === 'grafana_query' && c.panel === panelId(title) && (c.board === JVM_BOARD) === isJvm(title))
const ms = (t, from) => (t === null || t === undefined ? null : Math.round(t - from))
const count = (g, cmd) => g.log.filter((c) => c.cmd === cmd).length
const earliest = (xs) => (xs.length ? Math.min(...xs) : null)
/** A query sent before its board's variables were resolved: a `$name` left in it (V3's `$.value` paths are not one). */
const unresolved = (c) => /\$\{?[A-Za-z]/.test(c.text ?? '')
// What every Grafana scenario says about the board in view: when its cards first held data, and what was read.
function grafanaBoard(g, visible, from = g.t0) {
  const titles = g.cards
  const drawn = visible.map((t) => g.content[t]).filter((t) => t !== undefined)
  return {
    cards: titles.length, visibleCards: visible.length,
    firstChartMs: ms(g.firstChart, from), firstPanelMs: drawn.length ? ms(Math.min(...drawn), from) : null,
    visiblePanelsMs: drawn.length === visible.length && drawn.length ? ms(Math.max(...drawn), from) : null,
    topLineMs: ms(g.topLine, from),
    calls: Object.fromEntries([...DATA_READS].map((cmd) => [cmd, count(g, cmd)])),
    dashboardReads: count(g, 'grafana_dashboard_read'),
    queriesPerVisibleCard: visible.map((t) => queriesOf(g, t).length),
    offscreenCardsQueried: titles.filter((t) => !visible.includes(t) && queriesOf(g, t).length > 0).length,
    maxQueriesInFlight: g.maxInFlightBy.grafana_query ?? 0,
    panels: titles.map((t) => ({ id: panelId(t), queries: queriesOf(g, t).map((c) => [ms(c.start, from), ms(c.end, from)]), drawnMs: ms(g.content[t], from), visible: visible.includes(t) })),
  }
}
// The most grafana_query calls running at once from `from` on (one ending as another starts is not two at once).
function maxRunning(log, from = -Infinity) {
  const edges = log.filter((c) => c.cmd === 'grafana_query' && (c.end ?? Infinity) > from).flatMap((c) => [[Math.max(c.start, from), 1], [c.end ?? Infinity, -1]])
  let now = 0
  let most = 0
  for (const [, step] of edges.sort((a, b) => a[0] - b[0] || a[1] - b[1])) { now += step; most = Math.max(most, now) }
  return most
}
// When `title`'s card was first put up / first held its data at or after `at` (a board opened again puts up new cards).
const firstEvent = (g, kind, title, at) => earliest(g.events.filter(([k, n, t]) => k === kind && n === title && t >= at).map(([, , t]) => t))
// The first of `titles` to hold data after `at`, and the last (null until every one has).
function heldAfter(g, titles, at) {
  const times = titles.map((title) => firstEvent(g, 'data', title, at))
  return { first: earliest(times.filter((t) => t !== null)), all: titles.length > 0 && times.every((t) => t !== null) ? Math.max(...times) : null }
}
// When every one of `titles` holds the answer to the newest question it asked (its last query's end); null while not.
function current(g, titles) {
  const ends = titles.map((title) => Math.max(...queriesOf(g, title).map((c) => c.end ?? Infinity)))
  return ends.length > 0 && ends.every(Number.isFinite) ? Math.max(...ends) : null
}
// When the top line stopped saying "还有 N 张图" for the cards put up at `up` (at once if it no longer said so then).
function lineDone(g, up) {
  if (up === null) return null
  const was = g.line.filter(([, t]) => t <= up).at(-1)
  return was && !was[0] ? up : g.line.find(([more, t]) => !more && t > up)?.[1] ?? null
}
// Picks a dashboard as the owner does (opens the picker, types the title, clicks it), inside the page: a few frames
// each, not Playwright's ~0.3 s per action on a loaded Mac, so three fit in a second. Returns the click's page time.
const pick = (page, title) => page.evaluate(async (title) => {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve))
  const find = async (selector, test = () => true) => {
    for (let i = 0; i < 120; i++) { const found = [...document.querySelectorAll(selector)].find(test); if (found) return found; await frame() }
    throw new Error(`not on the page: ${selector}`)
  }
  document.querySelector('[data-testid="grafana-dashboard"]').click()
  const box = await find('[data-testid="grafana-dashboard-find"]')
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, title)
  box.dispatchEvent(new Event('input', { bubbles: true }))
  ;(await find('[data-testid="grafana-dashboard-option"]', (one) => one.textContent.includes(title))).click()
  return window.__grafana().picks.at(-1)
}, title)
// Clicks an Ops tab inside the page (no Playwright wait between moves).
const tab = (page, id) => page.evaluate((id) => document.querySelector(`[data-testid="${id}"]`).click(), id)
// The plan's must-reproduce checks on today's code: no card off screen is asked; a reopen asks the first
// min(6, visible) visible cards at least twice and any other visible card once, with 3-4 whole-dashboard reads.
function musts(name, b) {
  const out = { mustNoReadAhead: b.offscreenCardsQueried === 0 }
  if (name !== 'grafana:reopen') return out
  const per = b.queriesPerVisibleCard
  const k = Math.min(6, per.length)
  return { ...out, mustReopen: k > 0 && per.slice(0, k).every((n) => n >= 2) && per.slice(k).every((n) => n === 1) && b.dashboardReads >= 3 && b.dashboardReads <= 4 }
}
// The crowding at work (a self-check): the first SLS query to end ran beside every SLS query started before its end.
function paceCheck(g) {
  const sls = g.log.filter((c) => c.cmd === 'grafana_query' && c.board === SLS_BOARD && c.end !== undefined)
  if (sls.length === 0) return {}
  const first = sls.reduce((a, b) => (b.end < a.end ? b : a))
  const beside = sls.filter((c) => c.start < first.end).length
  return { paceSeen: +((first.end - first.start) / first.base).toFixed(3), paceModel: +(1 + (Number(CROWD || 0) / 100) * (beside - 1)).toFixed(3) }
}

// Cold: nothing remembered. Reopen: opsCache holds what an earlier visit kept (also after a restart). `-vars`: the
// JVM-shaped board (2 label variables, one host chosen); its reopen finds Grafana listing one host more than remembered.
for (const [name, query] of [['grafana:cold', ''], ['grafana:reopen', '&cache=1'], ['grafana:cold-vars', '&board=jvm'], ['grafana:reopen-vars', '&board=jvm&cache=1']]) {
  await scenario(name + CONFIG, async () => {
    const { page, errors } = await open(GRAFANA + query)
    await grafanaIdle(page)
    const g = await grafanaNow(page)
    if (maxRunning(g.log) !== (g.maxInFlightBy.grafana_query ?? 0)) throw new Error('the call log and the page counter disagree on queries at once')
    const board = grafanaBoard(g, g.visible)
    const labels = g.log.filter((c) => c.cmd === 'grafana_label_values')
    const r = {
      bootMs: Math.round(g.t0), cardsPerScreen: g.visible.length, ...board, ...musts(name, board),
      // Different questions each visible card asked (1: every extra ask was the same question again).
      questionsPerVisibleCard: g.visible.map((t) => new Set(queriesOf(g, t).map((c) => c.text)).size),
      // The cards first asked on the remembered values (before Grafana's fresh lists came), then on the fresh ones.
      ...(name.endsWith('-vars') ? { firstQueryMs: ms(earliest(g.log.filter((c) => c.cmd === 'grafana_query').map((c) => c.start)), g.t0), varsReadyMs: labels.length ? ms(Math.max(...labels.map((c) => c.end)), g.t0) : null, labelValues: labels.length } : {}),
      ...(name === 'grafana:cold' ? paceCheck(g) : {}),
      errors: errors.slice(0, 3),
    }
    await page.close()
    return r
  })
}

// A board with the Kubernetes Pod board's variables (since the Rust patch's grafanaPlan.ts): the page lists account and
// cluster with query_result() instant queries through grafana_query (no card's: no panel), then reads 3 label lists,
// and only then do the cards ask. The fixture answers both as grafana.test.ts / grafanaParity.test.ts do.
await scenario(`grafana:cold-k8s${CONFIG}`, async () => {
  const { page, errors } = await open(`${GRAFANA}&board=k8s`)
  await grafanaIdle(page)
  const g = await grafanaNow(page)
  const lists = g.log.filter((c) => c.cmd === 'grafana_query' && c.panel === null)
  const asks = g.log.filter((c) => c.cmd === 'grafana_query' && c.panel !== null)
  const varReads = [...lists, ...g.log.filter((c) => c.cmd === 'grafana_label_values')]
  const board = grafanaBoard(g, g.visible)
  const r = {
    bootMs: Math.round(g.t0), cardsPerScreen: g.visible.length, ...board, ...musts('grafana:cold-k8s', board),
    queryResultLists: lists.length, labelValues: count(g, 'grafana_label_values'), failedVariableReads: varReads.filter((c) => c.failed).length,
    varsReadyMs: varReads.length ? ms(Math.max(...varReads.map((c) => c.end)), g.t0) : null,
    firstCardQueryMs: ms(earliest(asks.map((c) => c.start)), g.t0), cardQueries: asks.length, cardQueriesUnresolved: asks.filter(unresolved).length,
    // Asked with the account and cluster the lists gave (the page read the fixture's frames, as it reads Grafana's).
    cardQueriesOnListedValues: asks.filter((c) => c.text.includes('Resource_Alpha-PROD"') && c.text.includes('"east-prod-1"')).length,
    errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

// Scroll one screen 3 s after the page opened: how long the cards that come into view wait for their data.
await scenario(`grafana:scroll${CONFIG}`, async () => {
  const { page, errors } = await open(GRAFANA)
  await page.waitForFunction(() => { const g = window.__grafana?.(); return g && g.t0 !== null && g.now - g.t0 >= 3000 }, null, { timeout: 60000, polling: 10 })
  const s = await page.evaluate(() => window.__grafanaScroll())
  const fresh = s.after.filter((t) => !s.before.includes(t))
  await page.waitForFunction((titles) => titles.every((t) => window.__grafana().content[t] !== undefined), fresh, { timeout: 60000, polling: 50 })
  const g = await grafanaNow(page)
  const waits = fresh.map((t) => Math.max(0, g.content[t] - s.at))
  const offscreen = g.cards.filter((t) => !s.before.includes(t) && queriesOf(g, t).some((c) => c.start < s.at)).length
  const r = {
    scrollAtMs: ms(s.at, g.t0), cardsPerScreen: s.before.length, cardsBefore: s.before.length, cardsComingIntoView: fresh.length,
    alreadyDrawn: fresh.filter((t) => s.drawn.includes(t)).length,
    queriedBeforeScroll: fresh.filter((t) => queriesOf(g, t).some((c) => c.start < s.at)).length,
    offscreenQueriedBeforeScroll: offscreen, mustNoReadAhead: offscreen === 0,
    firstNewPanelMs: waits.length ? Math.round(Math.min(...waits)) : null, allNewPanelsMs: waits.length ? Math.round(Math.max(...waits)) : null,
    maxQueriesInFlight: g.maxInFlightBy.grafana_query ?? 0, errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

// Switch to the JVM board halfway through reading V3: its cards on screen and one screen further down asked for, all
// six of the page's slots taken. Measures how long the new board waits on the old board's queries.
await scenario(`grafana:switch${CONFIG}`, async () => {
  const { page, errors } = await open(GRAFANA)
  await page.waitForFunction(() => (window.__grafana?.()?.cards.length ?? 0) > 0, null, { timeout: 60000, polling: 10 })
  await page.evaluate(() => window.__grafanaScroll())
  await page.waitForFunction(() => window.__grafana().log.filter((c) => c.cmd === 'grafana_query' && c.end === undefined).length >= 6, null, { timeout: 60000, polling: 10 })
  await page.getByTestId('grafana-dashboard').click()
  await page.getByTestId('grafana-dashboard-find').fill(JVM_TITLE)
  await page.getByTestId('grafana-dashboard-option').filter({ hasText: JVM_TITLE }).first().click()
  await page.waitForFunction(() => { const g = window.__grafana(); return g.cards.length > 0 && g.cards.every((t) => t.startsWith('Fixture JVM panel')) }, null, { timeout: 60000, polling: 20 })
  await grafanaIdle(page)
  const g = await grafanaNow(page)
  const at = g.switchAt
  const v3 = g.log.filter((c) => c.cmd === 'grafana_query' && c.board !== JVM_BOARD)
  const jvm = g.log.filter((c) => c.cmd === 'grafana_query' && c.board === JVM_BOARD)
  const cardsAt = Math.min(...g.cards.map((t) => g.shown[t]))
  const firstAsk = jvm.length ? Math.min(...jvm.map((c) => c.start)) : null
  const labels = g.log.filter((c) => c.cmd === 'grafana_label_values' && c.start >= at)
  const varsReady = labels.length ? Math.max(...labels.map((c) => c.end)) : null
  const firstResolved = earliest(jvm.filter((c) => !unresolved(c)).map((c) => c.start))
  const r = {
    switchAtMs: ms(at, g.t0), v3QueriesRunningAtSwitch: v3.filter((c) => c.start <= at && c.end > at).length,
    v3QueriesStartedAfterSwitch: v3.filter((c) => c.start > at).length,
    jvmCardsMs: ms(cardsAt, at), jvmFirstQueryWaitMs: ms(firstAsk, cardsAt),
    lastOldQueryEndMs: ms(Math.max(...v3.filter((c) => c.start <= at).map((c) => c.end)), at),
    ...Object.fromEntries(Object.entries(grafanaBoard(g, g.visible, at)).filter(([k]) => ['visibleCards', 'firstPanelMs', 'visiblePanelsMs', 'queriesPerVisibleCard'].includes(k)).map(([k, v]) => [`jvm_${k}`, v])),
    labelValues: count(g, 'grafana_label_values'),
    cardsPerScreen: g.visible.length,
    // The first query with the new board's variable values: after the pick, and after those values were read.
    jvmVarsReadyMs: ms(varsReady, at), jvmFirstResolvedQueryMs: ms(firstResolved, at), jvmFirstResolvedAfterVarsMs: varsReady === null ? null : ms(firstResolved, varsReady),
    jvmUnresolvedQueries: jvm.filter(unresolved).length, maxQueriesInFlight: g.maxInFlightBy.grafana_query ?? 0,
    // What the first JVM card on screen asked, in order (variables resolved or not).
    jvmFirstCardAsked: jvm.filter((c) => c.panel === panelId(g.visible[0] ?? '')).map((c) => [ms(c.start, at), c.text]),
    errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

// Three dashboard switches within 1 s (V3 -> JVM -> V3 -> JVM) while V3 holds all six slots, as in `switch`.
await scenario(`grafana:switch3${CONFIG}`, async () => {
  const { page, errors } = await open(GRAFANA)
  await page.waitForFunction(() => (window.__grafana?.()?.cards.length ?? 0) > 0, null, { timeout: 60000, polling: 10 })
  await page.evaluate(() => window.__grafanaScroll())
  await page.waitForFunction(() => window.__grafana().log.filter((c) => c.cmd === 'grafana_query' && c.end === undefined).length >= 6, null, { timeout: 60000, polling: 10 })
  const picks = []
  for (const [i, title] of [JVM_TITLE, V3_TITLE, JVM_TITLE].entries()) {
    if (i > 0) await page.waitForTimeout(300)
    picks.push(await pick(page, title))
  }
  await page.waitForFunction(() => { const g = window.__grafana(); return g.cards.length > 0 && g.cards.every((t) => t.startsWith('Fixture JVM panel')) }, null, { timeout: 60000, polling: 20 })
  await grafanaIdle(page, 1000, CARD_READS)
  const g = await grafanaNow(page)
  const [first, , last] = picks
  const queries = g.log.filter((c) => c.cmd === 'grafana_query')
  const held = heldAfter(g, g.visible, last)
  const r = {
    cardsPerScreen: g.visible.length, picksMs: picks.map((t) => ms(t, first)), pickWindowMs: ms(last, first), within1s: last - first <= 1000,
    v3QueriesRunningAtFirstPick: queries.filter((c) => c.board === SLS_BOARD && c.start <= first && c.end > first).length,
    v3QueriesAfterFirstPick: queries.filter((c) => c.board === SLS_BOARD && c.start > first).length,
    jvmQueriesAfterFirstPick: queries.filter((c) => c.board === JVM_BOARD && c.start > first).length,
    maxQueriesInFlight: g.maxInFlightBy.grafana_query ?? 0, maxQueriesInFlightAfterFirstPick: maxRunning(g.log, first),
    // The board left on screen (JVM), from the last pick.
    jvmFirstResolvedQueryMs: ms(earliest(queries.filter((c) => c.board === JVM_BOARD && c.start >= last && !unresolved(c)).map((c) => c.start)), last),
    jvmUnresolvedQueries: queries.filter((c) => c.board === JVM_BOARD && unresolved(c)).length,
    jvm_firstPanelMs: ms(held.first, last), jvm_visiblePanelsMs: ms(held.all, last), jvm_visibleCurrentMs: ms(current(g, g.visible), last),
    jvm_queriesPerVisibleCard: g.visible.map((t) => queriesOf(g, t).filter((c) => c.start > first).length),
    lastOldQueryEndMs: ms(Math.max(...queries.filter((c) => c.start < last).map((c) => c.end)), last),
    dashboardReadsAfterFirstPick: g.log.filter((c) => c.cmd === 'grafana_dashboard_read' && c.start > first).length,
    labelValues: count(g, 'grafana_label_values'),
    errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

// Away to another Ops page and back, 3 times within 2 s: the Grafana page stays mounted (hidden) and reads what is on
// screen again each time it is shown. How many queries run at once, and when the cards hold the newest answer.
await scenario(`grafana:away3${CONFIG}`, async () => {
  // Few Jenkins jobs: the other page costs little to show.
  const { page, errors } = await open(`${GRAFANA}&rows=20`)
  await page.waitForFunction(() => { const g = window.__grafana?.(); return g && g.visible.length > 0 && g.log.filter((c) => c.cmd === 'grafana_query').length >= g.visible.length }, null, { timeout: 60000, polling: 10 })
  for (let i = 0; i < 3; i++) {
    await tab(page, 'ops-system-jenkins')
    await page.waitForTimeout(200)
    await tab(page, 'ops-system-grafana')
    await page.waitForTimeout(300)
  }
  await grafanaIdle(page, 1000, CARD_READS)
  const g = await grafanaNow(page)
  const away = g.tabs.filter(([tab]) => tab === 'ops-system-jenkins').map(([, t]) => t)
  const back = g.tabs.filter(([tab]) => tab === 'ops-system-grafana').map(([, t]) => t)
  const r = {
    cardsPerScreen: g.visible.length, returns: back.length, awayWindowMs: ms(back.at(-1), away[0]), within2s: back.at(-1) - away[0] <= 2000,
    maxQueriesInFlight: g.maxInFlightBy.grafana_query ?? 0, maxQueriesInFlightAfterFirstAway: maxRunning(g.log, away[0]),
    queriesPerVisibleCard: g.visible.map((t) => queriesOf(g, t).length),
    queriesAfterFirstAway: g.log.filter((c) => c.cmd === 'grafana_query' && c.start >= away[0]).length,
    visibleCurrentMs: ms(current(g, g.visible), back.at(-1)),
    offscreenCardsQueried: g.cards.filter((t) => !g.visible.includes(t) && queriesOf(g, t).length > 0).length,
    dashboardReads: count(g, 'grafana_dashboard_read'), alertReads: count(g, 'grafana_alerts'),
    errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

// Back to a board seen earlier in the same session (for F6): V3 until its cards on screen held data, the JVM board
// until its did (and `away` ms more: revisit-later, over a minute, so last time's charts are marked old), then V3 again.
// Times from picking V3 again. F6's gate: last time's charts up under 0.3 s (`visiblePanelsMs`), and every card on
// screen holding its new answer within one query time of its question going out (`freshVisibleMs` <= `oneQueryMs`).
for (const [name, away] of [['grafana:revisit', 0], ['grafana:revisit-later', 65000]]) {
  await scenario(`${name}${CONFIG}`, async () => {
    const { page, errors } = await open(GRAFANA)
    await page.waitForFunction(() => { const g = window.__grafana?.(); return g && g.visible.length > 0 && g.visible.every((t) => g.content[t] !== undefined) }, null, { timeout: 60000, polling: 20 })
    // revisit-later: V3's whole read landed first (its top line done), so it is over a minute old on the way back and
    // the top line is marked too (review 12-08: picked at ~2.6 s, the read landed ~11 s, only ~57 s old at the return).
    if (away > 0) await page.waitForFunction(() => window.__grafana().topLine !== null, null, { timeout: 60000, polling: 50 })
    const left = await pick(page, JVM_TITLE)
    await page.waitForFunction(() => { const g = window.__grafana(); return g.cards.length > 0 && g.cards.every((t) => t.startsWith('Fixture JVM panel')) && g.visible.every((t) => g.content[t] !== undefined) }, null, { timeout: 60000, polling: 20 })
    if (away > 0) await page.waitForTimeout(away)
    const back = await pick(page, V3_TITLE)
    // V3's cards up again, each one on screen holding data, then its new answer, and the top line done for them.
    await page.waitForFunction((at) => {
      const g = window.__grafana()
      const v3 = g.cards.length > 0 && g.cards.every((t) => !t.startsWith('Fixture JVM panel'))
      const seen = (kind) => (title) => g.events.some(([k, name, t]) => k === kind && name === title && t >= at)
      // Since the Argo change 「还有 N 张图没读」 has its own span (perf-harness.tsx, watchGrafana).
      const counts = document.querySelector('[data-testid="grafana-verdict-unread"], [data-testid="grafana-verdict-counts"]')?.textContent ?? ''
      return v3 && g.visible.length > 0 && g.visible.every(seen('data')) && g.visible.every(seen('fresh')) && !/还有 \d+ 张图|\d+ more charts|\d+ charts not read/.test(counts)
    }, back, { timeout: 60000, polling: 50 })
    // revisit-later: also until the top line's mark goes (the new whole read landed), at most 30 s.
    if (away > 0) await page.waitForFunction(() => window.__grafana().aged.at(-1)?.[1] === false, null, { timeout: 30000, polling: 50 }).catch(() => errors.push('line mark still on after 30 s'))
    const g = await grafanaNow(page)
    const held = heldAfter(g, g.visible, back)
    const fresh = g.visible.map((t) => firstEvent(g, 'fresh', t, back))
    const up = earliest(g.events.filter(([kind, title, t]) => kind === 'shown' && t >= back && !isJvm(title)).map(([, , t]) => t))
    const asked = g.visible.flatMap((t) => queriesOf(g, t).filter((c) => c.start >= back).slice(0, 1))
    const firstAsk = earliest(asked.map((c) => c.start))
    const longest = asked.length ? Math.max(...asked.map((c) => (c.end ?? Infinity) - c.start)) : 0
    // The marks right after last time's charts were up, and when the top line's went.
    const atUp = g.aged.filter(([, , t]) => t <= (held.all ?? up) + 1).at(-1) ?? [0, false]
    const lineOn = g.aged.find(([, line, t]) => line && t >= back)
    const r = {
      cardsPerScreen: g.visible.length, leftForMs: ms(back, left),
      cardsMs: ms(up, back), firstPanelMs: ms(held.first, back), visiblePanelsMs: ms(held.all, back), topLineMs: ms(lineDone(g, up), back),
      // Cards on screen first holding last time's answer (its new one came later).
      keptVisibleCards: g.visible.filter((t) => (firstEvent(g, 'fresh', t, back) ?? Infinity) > (firstEvent(g, 'data', t, back) ?? Infinity)).length,
      freshVisibleMs: fresh.every((t) => t !== null) ? ms(Math.max(...fresh), back) : null,
      visibleAskedAfterBack: asked.length, firstVisibleAskMs: ms(firstAsk, back), longestVisibleQueryMs: Math.round(longest),
      oneQueryMs: asked.length ? Math.round(firstAsk - back + longest) : ms(held.all, back),
      markedCardsAtUp: atUp[0], lineMarkedAtUp: atUp[1], lineOnMs: lineOn ? ms(lineOn[2], back) : null,
      // F6's gates per run: the top line marked with last time's charts, under 0.3 s; every card on screen replaced
      // within one query time, one frame (17 ms) of tolerance. Not applicable when nothing on screen asked.
      lineAtOnce: away > 0 ? atUp[1] === true && lineOn !== undefined && ms(lineOn[2], back) < 300 : null,
      freshWithinOneQuery: asked.length && fresh.every((t) => t !== null) ? ms(Math.max(...fresh), back) <= Math.round(firstAsk - back + longest) + 17 : null,
      wholeReadVars: g.log.filter((c) => c.cmd === 'grafana_dashboard_read' && c.start >= back).map((c) => `${c.board} ${c.text ?? ''}`),
      lineMarkGoneMs: lineOn ? ms(g.aged.find(([, line, t]) => !line && t > lineOn[2])?.[2], back) : null,
      queriesPerVisibleCard: g.visible.map((t) => queriesOf(g, t).filter((c) => c.start >= back).length),
      queriesAfterBack: g.log.filter((c) => c.cmd === 'grafana_query' && c.start >= back).length,
      dashboardReadsAfterBack: g.log.filter((c) => c.cmd === 'grafana_dashboard_read' && c.start >= back).length,
      boardReadsAfterBack: g.log.filter((c) => c.cmd === 'grafana_dashboard' && c.start >= back).length,
      errors: errors.slice(0, 3),
    }
    await page.close()
    return r
  })
}

// Two minutes open, nothing touched: queries in each 30 s around one beat of the page's refresh.
await scenario(`grafana:steady${CONFIG}`, async () => {
  const { page, errors } = await open(GRAFANA)
  await page.waitForFunction(() => { const g = window.__grafana?.(); return g && g.t0 !== null && g.now - g.t0 >= 135000 }, null, { timeout: 200000, polling: 500 })
  await grafanaIdle(page)
  const g = await grafanaNow(page)
  // [15, 45) s ... [105, 135) s each hold one beat (30, 60, 90, 120 s); the one at 120 s also reads the whole dashboard
  // again, so the four are one 2-minute cycle. The opening [0, 15) s is counted apart.
  const windows = [15, 45, 75, 105].map((from) => g.log.filter((c) => c.start - g.t0 >= from * 1000 && c.start - g.t0 < (from + 30) * 1000))
  const sum = (xs) => xs.reduce((a, b) => a + b, 0)
  const per = (cmd) => windows.map((w) => w.filter((c) => c.cmd === cmd).length)
  // SLS queries: a card's targets, and every target of a whole-dashboard read.
  const sls = windows.map((w) => sum(w.filter((c) => c.cmd === 'grafana_query' || c.cmd === 'grafana_dashboard_read').map((c) => c.n ?? 0)))
  const opening = g.log.filter((c) => c.start - g.t0 < 15000)
  const board = grafanaBoard(g, g.visible)
  const r = {
    cardsPerScreen: g.visible.length, ranMs: ms(g.now, g.t0),
    openingQueries: opening.filter((c) => c.cmd === 'grafana_query').length, openingDashboardReads: opening.filter((c) => c.cmd === 'grafana_dashboard_read').length,
    queriesPer30s: per('grafana_query'), slsQueriesPer30s: sls, dashboardReadsPer30s: per('grafana_dashboard_read'),
    avgQueriesPer30s: sum(per('grafana_query')) / 4, avgSlsQueriesPer30s: sum(sls) / 4,
    offscreenCardsQueried: board.offscreenCardsQueried, ...musts('grafana:steady', board),
    errors: errors.slice(0, 3),
  }
  await page.close()
  return r
})

await browser.close()
server.close()
if (outFile) await writeFile(outFile, `${JSON.stringify(results, null, 2)}\n`)
