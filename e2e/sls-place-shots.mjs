// The SLS page opened at one log (docs/upgrade/sls-open-in-place-plan-2026-12-07.md, B), in headless Playwright WebKit
// (the engine of the app's WKWebView, which has no scroll anchoring: Chromium's would hide a jump), from
// e2e/ops-harness.html with e2e/ops-backend-fixture.ts's answers: made-up logs, no desktop app, no network. Shots at 1280
// and 728 wide, light and dark, Chinese (one English, one with reduced motion), and the plan's §6.6 item 6 checks on
// each placed one: the log's row centred in what the list shows (within 8 px; a row near the list's ends as far as the
// list scrolls); no frame painted with the list at its top before that (every frame is recorded); the page and the
// logs section never scrolled; no horizontal scroll; with ⌘F open, the line and its buttons not under the find box.
// Run with a dev server up:  node e2e/sls-place-shots.mjs <baseUrl> <outDir>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webkit } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1437'
const out = process.argv[3] ?? 'docs/upgrade/final/shots'
mkdirSync(out, { recursive: true })

// The fixture's logstore: 250 logs, one every 6 s, log n at SLS_END − 6(n + 1), n = 0 the newest; five in a row share a
// traceId; every 17th is an error. Log 51 (an error) is no. 52 of `*` newest first: page 3, row 12, of 13 pages.
const SLS_END = Date.UTC(2026, 11, 7, 6, 30) / 1000
const STORE = 'payment-service-demo'
const pair = (n) => `${SLS_END - 6 * (n + 1)}|${STORE}-PACK-${Math.floor(n / 50)}|0|MTc5NjYyNjgwMA==|${n % 50}|0`
// As open_link.rs builds an `sls_logs` row's link: the AI's search, its order and page size, the log and its marks.
const link = (n, { query = '*', from = SLS_END - 1800, to = SLS_END } = {}) =>
  `penguin://open/sls?project=demo-logs&logstore=${STORE}&query=${encodeURIComponent(query)}&from=${from}&to=${to}&order=newest&size=20&log=${encodeURIComponent(pair(n))}&mark=operation&mark=httpStatus`

// Before the page's scripts: every invoke (when its answer came), and every frame: the shown list's scroll and whether
// the link's row is drawn.
function record() {
  const calls = []
  const frames = []
  window.__sls = { calls, frames }
  let inner
  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    configurable: true,
    get: () => inner,
    set: (value) => {
      inner = { ...value, invoke: async (cmd, args, options) => {
        const one = { cmd, t: performance.now(), at: Boolean(args?.args?.at) }
        calls.push(one)
        try { return await value.invoke(cmd, args, options) } finally { one.done = performance.now() }
      } }
    },
  })
  const tick = () => {
    const view = [...document.querySelectorAll('[data-testid="sls-view"]')].find((one) => !one.hidden)
    const scroller = view?.querySelector('[data-testid="sls-log-scroller"]')
    const row = view?.querySelector('[data-target]')
    frames.push({ t: performance.now(), top: scroller ? scroller.scrollTop : null, row: row ? row.querySelector('[data-testid="sls-log-n"]')?.textContent ?? '?' : null })
    requestAnimationFrame(tick)
  }
  requestAnimationFrame(tick)
}

// What the page shows now, measured as the plan's checks need it.
function measure() {
  const view = [...document.querySelectorAll('[data-testid="sls-view"]')].find((one) => !one.hidden)
  const scroller = view.querySelector('[data-testid="sls-log-scroller"]')
  const row = view.querySelector('[data-target]')
  const frame = row?.parentElement
  const find = view.querySelector('[data-testid="sls-find"]')
  const room = find ? (matchMedia('(max-width: 767px)').matches ? 64 : 48) : 0
  const sight = scroller.clientHeight - room
  let centred = null
  if (frame) {
    const high = frame.offsetHeight
    const want = high <= sight ? frame.offsetTop - room - (sight - high) / 2 : frame.offsetTop - room - 8
    const most = scroller.scrollHeight - scroller.clientHeight
    const expected = Math.min(Math.max(0, want), most)
    const box = scroller.getBoundingClientRect()
    const r = frame.getBoundingClientRect()
    centred = {
      scrollTop: scroller.scrollTop, expected, clamped: expected !== want, tall: high > sight,
      // From what the list shows (below the find box's room): the row's centre, and its top.
      centreOff: Math.round((r.top + r.height / 2 - (box.top + room + sight / 2)) * 10) / 10,
      topOff: Math.round((r.top - box.top - room) * 10) / 10,
    }
    centred.pass = Math.abs(centred.scrollTop - expected) <= 1 && (centred.clamped || (centred.tall ? Math.abs(centred.topOff - 8) <= 8 : Math.abs(centred.centreOff) <= 8))
  }
  const line = view.querySelector('[data-testid="sls-target-line"]')
  const note = view.querySelector('[data-testid="sls-target-note"]')
  const buttons = [...(line ?? note)?.querySelectorAll('button') ?? []]
  const rect = (el) => { const r = el.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, left: r.left, right: r.right } }
  const over = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
  const root = document.scrollingElement
  return {
    line: line?.innerText.replace(/\s+/g, ' ').trim() ?? null,
    note: note?.innerText.replace(/\s+/g, ' ').trim() ?? null,
    noteTone: note ? (note.className.includes('warn-soft') ? 'warn' : 'info') : null,
    row: row?.querySelector('[data-testid="sls-log-n"]')?.textContent ?? null,
    firstRow: view.querySelector('[data-testid="sls-log-n"]')?.textContent ?? null,
    open: [...view.querySelectorAll('[data-testid="sls-log"]')].map((one) => one.querySelector('[data-testid="sls-log-fields"]') !== null),
    page: view.querySelector('[data-testid^="sls-page-"][aria-current="page"]')?.textContent ?? null,
    tabs: [...document.querySelectorAll('[data-testid="sls-tab"]')].map((one) => one.textContent),
    query: view.querySelector('[data-testid="sls-query"]').value,
    centred,
    scrolled: { page: root.scrollTop, section: view.querySelector('[data-testid="sls-logs"]').scrollTop, window: window.scrollY },
    overflowX: { page: root.scrollWidth - root.clientWidth, line: line ? line.scrollWidth - line.clientWidth : null },
    buttonHeights: buttons.map((one) => Math.round(one.getBoundingClientRect().height)),
    underFind: find && (line ?? note) ? [line ?? note, ...buttons].filter((el) => over(rect(el), rect(find))).length : null,
    animations: view.getAnimations({ subtree: true }).length,
  }
}

const notes = []
const failures = []
const browser = await webkit.launch({ headless: true })

async function open(query, { width, reduced = false }) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, ...(reduced ? { reducedMotion: 'reduce' } : {}) })
  await context.addInitScript(record)
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${base}/e2e/ops-harness.html?system=sls&${query}`, { timeout: 180_000 })
  await page.getByTestId('ops-top-bar').waitFor({ timeout: 180_000 })
  return { context, page, errors }
}

/** Waits for the motion to end, measures, checks and shoots. `since`: an arrival after it (a new list placing the log)
 *  is checked for "no frame at its top"; null: no arrival (回到这条 glides on purpose). */
async function shot(page, errors, name, expect, since = 0, extra = {}) {
  await page.waitForTimeout(1200)
  const facts = await page.evaluate(measure)
  const { calls, frames } = await page.evaluate(() => window.__sls)
  // The first frame drawn with the log's row at its new number (after `since`), the read that placed it, and every such
  // frame drawn before the list was centred.
  const drawn = since === null ? [] : frames.filter((one) => one.t > since && one.row === facts.row)
  const first = drawn[0]
  const placing = calls.filter((one) => one.cmd === 'sls_logs' && one.at && one.done !== undefined && first && one.done <= first.t).at(-1)
  const taken = calls.find((one) => one.cmd === 'open_link_take' && one.done !== undefined)
  const timing = facts.centred && first && since !== null ? {
    answerToFrameMs: placing ? Math.round(first.t - placing.done) : null,
    linkToFrameMs: since === 0 && taken ? Math.round(first.t - taken.done) : null,
    firstFrameTop: first.top,
    framesAtTop: drawn.filter((one) => one.t < (drawn.find((each) => Math.abs(each.top - facts.centred.expected) <= 1)?.t ?? Infinity)).length,
  } : null
  const reads = calls.filter((one) => one.cmd.startsWith('sls_') && !['sls_settings_get', 'sls_projects', 'sls_logstores'].includes(one.cmd)).map((one) => (one.at ? `${one.cmd}+at` : one.cmd))
  const checks = {
    errors: errors.length === 0,
    noScroll: facts.scrolled.page === 0 && facts.scrolled.section === 0 && facts.scrolled.window === 0,
    noOverflowX: facts.overflowX.page <= 0 && (facts.overflowX.line === null || facts.overflowX.line <= 0),
    ...(facts.centred ? { centred: facts.centred.pass } : {}),
    ...(timing ? { noFrameAtTop: timing.framesAtTop === 0 } : {}),
    ...(width(page) < 768 ? { touch44: facts.buttonHeights.every((h) => h >= 44) } : {}),
    ...expect(facts),
  }
  const file = join(out, `${name}.png`)
  await page.screenshot({ path: file })
  const pass = Object.values(checks).every(Boolean)
  if (!pass) failures.push(name)
  notes.push({ name, pass, checks, timing, reads, ...extra, ...facts, errors: [...errors] })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}: ${facts.line ?? facts.note}${timing ? ` | answer→frame ${timing.answerToFrameMs} ms, link→frame ${timing.linkToFrameMs} ms, frames at top ${timing.framesAtTop}` : ''}${pass ? '' : ` | ${JSON.stringify(checks)}`}`)
}
const width = (page) => page.viewportSize().width
// What moves in the logs page right when the line appears (the rows' rise, the line's arrival): the reduced-motion
// check compares this moment, not the still page measured after the motion ended.
const moving = (page) => page.evaluate(() => [...document.querySelectorAll('[data-testid="sls-view"]')].find((one) => !one.hidden).getAnimations({ subtree: true }).length)

const ZH = { placed: 'AI 打开的这条是第 52 条，在第 3 页（共 13 页）', flipped: 'AI 打开的这条是第 199 条，在第 10 页（共 13 页）', related: 'AI 打开的这条是第 2 条，在第 1 页（共 1 页）', idHit: 'AI 打开的这条是第 1 条，在第 1 页（共 1 页）' }
const has = (text) => (facts) => ({ text: (facts.line ?? '').includes(text) })
const othersClosed = (facts) => ({ othersClosed: facts.open.filter(Boolean).length === 1 })

for (const w of [1280, 728]) {
  for (const [theme, tone] of [['penguin', 'light'], ['dark', 'dark']]) {
    const tag = `${w}-${tone}`
    // Placed mid-page with B's line; then the order flipped; then the request's own 分页.
    {
      const { context, page, errors } = await open(`theme=${theme}&link=${encodeURIComponent(link(51))}`, { width: w })
      await page.getByTestId('sls-target-line').waitFor({ timeout: 30_000 })
      const atArrival = await moving(page)
      await shot(page, errors, `sls-placed-${tag}`, (f) => ({ ...has(ZH.placed)(f), ...othersClosed(f), page: f.page === '3', row: f.row === '52', related: f.line.includes('只看同一次请求的日志') }), 0, { movingAtArrival: atArrival })
      // Another page: the line still says where the log is, with 回到这条, which then places it again.
      await page.getByTestId('sls-page-1').click()
      await page.locator('[data-testid="sls-page-1"][aria-current="page"]').waitFor({ timeout: 30_000 })
      await shot(page, errors, `sls-paged-${tag}`, (f) => ({ ...has(ZH.placed)(f), page: f.page === '1', unmarked: f.row === null, firstRow: f.firstRow === '1', back: f.line.includes('回到这条') }), null)
      await page.getByTestId('sls-target-back').click()
      await page.locator('[data-testid="sls-page-3"][aria-current="page"]').waitFor({ timeout: 30_000 })
      await page.waitForTimeout(1200)
      const flipped = await page.evaluate(() => performance.now())
      await page.getByTestId('sls-sort').click()
      await page.getByText(ZH.flipped).waitFor({ timeout: 30_000 })
      await shot(page, errors, `sls-flipped-${tag}`, (f) => ({ ...has(ZH.flipped)(f), ...othersClosed(f), page: f.page === '10', row: f.row === '199' }), flipped)
      const related = await page.evaluate(() => performance.now())
      await page.getByTestId('sls-target-related').click()
      await page.getByText(ZH.related).waitFor({ timeout: 30_000 })
      await shot(page, errors, `sls-related-${tag}`, (f) => ({ ...has(ZH.related)(f), tabs: f.tabs.length === 2 && f.tabs[1] === '同一次请求', query: f.query === '"trace-demo-0010"', noRelated: !f.line.includes('只看同一次请求的日志') }), related)
      await context.close()
    }
    // An id's own search (an sls_find or call_method trace link): its newest hit is row 1 of page 1.
    {
      const { context, page, errors } = await open(`theme=${theme}&link=${encodeURIComponent(link(50, { query: '"trace-demo-0010"' }))}`, { width: w })
      await page.getByTestId('sls-target-line').waitFor({ timeout: 30_000 })
      await shot(page, errors, `sls-idhit-${tag}`, (f) => ({ ...has(ZH.idHit)(f), row: f.row === '1', noRelated: !f.line.includes('只看同一次请求的日志') }))
      await context.close()
    }
    // The plan's four reasons it is not placed (§6.3): a log SLS no longer has (blue, × only), a window that misses the
    // log (blue, 看这条日志), a minute too busy to page through (blue, 看这条日志, the longest words, a number) and SLS not
    // reading it all (amber, 再找一次). `button`: the one before ×.
    for (const [name, query, tone2, words, button] of [
      ['gone', `fail=locate-gone&link=${encodeURIComponent(link(51))}`, 'info', '链接里的那条日志在 SLS 里已经没有了', null],
      ['outside', `link=${encodeURIComponent(link(51, { from: SLS_END - 120 }))}`, 'info', '这条日志的时间是 2026-12-07 14:24:48 MYT', '看这条日志'],
      // A query of its own (over `*` the 前后文 would open by itself, case 34, and cover the note) that lists the log past
      // page 1, as a log too far to reach would be.
      ['too_many', `fail=locate-too_many&link=${encodeURIComponent(link(51, { query: '"trace-demo"' }))}`, 'info', '有超过 2,000 条日志', '看这条日志'],
      ['incomplete', `fail=locate-incomplete&link=${encodeURIComponent(link(51))}`, 'warn', 'SLS 这次没读完', '再找一次'],
    ]) {
      const { context, page, errors } = await open(`theme=${theme}&${query}`, { width: w })
      await page.getByTestId('sls-target-note').waitFor({ timeout: 30_000 })
      await shot(page, errors, `sls-${name}-${tag}`, (f) => ({ note: (f.note ?? '').includes(words), tone: f.noteTone === tone2, firstRow: f.firstRow === '1', allOpen: f.open.every(Boolean), unmarked: f.row === null,
        buttons: f.buttonHeights.length === (button ? 2 : 1) && (button === null || (f.note ?? '').includes(button)) && (button !== null || !(f.note ?? '').includes('看这条日志')) }))
      await context.close()
    }
    // ⌘F open: the line and its buttons are not under the find box; the row centred below it (回到这条).
    {
      const { context, page, errors } = await open(`theme=${theme}&link=${encodeURIComponent(link(51))}`, { width: w })
      await page.getByTestId('sls-target-line').waitFor({ timeout: 30_000 })
      await page.getByTestId('sls-find-open').click()
      await page.getByTestId('sls-find').waitFor()
      await page.getByTestId('sls-target-back').click()
      await shot(page, errors, `sls-find-${tag}`, (f) => ({ notUnderFind: f.underFind === 0 }), null)
      await context.close()
    }
  }
}
// English, at 728.
{
  const { context, page, errors } = await open(`theme=penguin&lang=en&link=${encodeURIComponent(link(51))}`, { width: 728 })
  await page.getByTestId('sls-target-line').waitFor({ timeout: 30_000 })
  await shot(page, errors, 'sls-placed-728-light-en', (f) => ({ text: f.line.includes('The log the AI opened is no. 52, on page 3 of 13'), buttons: f.line.includes('Back to it') && f.line.includes("Only this request's logs") }))
  await context.close()
}
// Reduced motion: the same arrival, nothing moving.
{
  const { context, page, errors } = await open(`theme=penguin&link=${encodeURIComponent(link(51))}`, { width: 1280, reduced: true })
  await page.getByTestId('sls-target-line').waitFor({ timeout: 30_000 })
  const atArrival = await moving(page)
  await shot(page, errors, 'sls-reduced-1280-light', (f) => ({ ...has(ZH.placed)(f), still: atArrival === 0 && f.animations === 0 }), 0, { movingAtArrival: atArrival })
  await context.close()
}

await browser.close()
writeFileSync(join(out, 'sls-place-shots.json'), `${JSON.stringify({ base, engine: 'webkit', shots: notes.length, failures, notes }, null, 2)}\n`)
console.log(`${failures.length === 0 ? 'PASS' : 'FAIL'}: ${notes.length - failures.length}/${notes.length} shots${failures.length ? ` (failed: ${failures.join(', ')})` : ''}`)
process.exitCode = failures.length === 0 ? 0 : 1
