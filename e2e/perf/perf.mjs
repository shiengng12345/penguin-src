// Headless UI performance numbers (Chromium, no desktop app, no network): Vault / Argo CD / Jenkins lists with
// thousands of rows, a Jenkins console of up to 50 MiB, Settings with 1000 sites, and the real app's first render.
//   PERF_OUT_DIR=<dir> pnpm exec vite build --config e2e/perf/vite.perf.config.mjs
//   node e2e/perf/perf.mjs <dir> [out.json]
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { chromium } from '@playwright/test'

const dir = process.argv[2]
const outFile = process.argv[3]
const only = process.env.PERF_ONLY ? new Set(process.env.PERF_ONLY.split(',')) : null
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
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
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

await browser.close()
server.close()
if (outFile) await writeFile(outFile, `${JSON.stringify(results, null, 2)}\n`)
