// CPU profile (self time, top 15) of one perf-harness page load: node e2e/perf/profile.mjs <dir> '<query>' <selector|jenkins-browse> <count>
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { chromium } from '@playwright/test'
const [dir, query, selector, count] = process.argv.slice(2)
const T = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }
const s = createServer(async (q, r) => { const p = new URL(q.url, 'http://x').pathname; try { const b = await readFile(join(dir, p)); r.writeHead(200, { 'Content-Type': T[extname(p)] ?? 'application/octet-stream' }); r.end(b) } catch { r.writeHead(404); r.end() } })
await new Promise((ok) => s.listen(0, '127.0.0.1', ok))
const b = await chromium.launch({ channel: 'chromium' })
const page = await b.newPage({ viewport: { width: 1440, height: 900 } })
const cdp = await page.context().newCDPSession(page)
await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start')
await page.goto(`http://127.0.0.1:${s.address().port}/e2e/perf/perf-harness.html?${query}`)
if (selector === 'jenkins-browse') await page.getByTestId('jenkins-browse').click({ timeout: 60000 })
else await page.waitForFunction(([sel, n]) => document.querySelectorAll(sel).length >= n, [selector, Number(count)], { timeout: 120000 })
const { profile } = await cdp.send('Profiler.stop')
const self = new Map(); const byId = new Map(profile.nodes.map((n) => [n.id, n]))
const dt = profile.timeDeltas; const counts = new Map()
profile.samples.forEach((id, i) => counts.set(id, (counts.get(id) ?? 0) + (dt[i] ?? 0)))
for (const [id, us] of counts) { const f = byId.get(id).callFrame; const k = `${f.functionName || '(anon)'} ${f.url.split('/').pop()}:${f.lineNumber}:${f.columnNumber}`; self.set(k, (self.get(k) ?? 0) + us) }
console.log([...self].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([k, us]) => `${(us / 1000).toFixed(0)}ms ${k}`).join('\n'))
await b.close(); s.close()
