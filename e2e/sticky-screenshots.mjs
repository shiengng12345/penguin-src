// Pinned search and filter bars (owner 2026-12-06): each surface at the top and scrolled down, 1280 and 728 px wide
// (some also at 900x600, the smallest window Penguin allows), from the harness pages with made-up data. No app window,
// no network (anything not served by the dev server is refused and listed). With a dev server up
// (node_modules/.bin/vite --config e2e/identical/vite.config.mjs --port 1471 --host 127.0.0.1):
//   node e2e/sticky-screenshots.mjs http://127.0.0.1:1471 <outDir>          ONLY=name,name picks scenes;
//   SIZES=900x600,1280x800 shoots them at those window sizes instead; BROWSER=webkit runs it in Playwright's WebKit
//   (the engine of the app's own window); THEME=dark|light|penguin. A WebKit or themed run prefixes its files.
// It is the gate: a scene passes when the page was scrolled past the bar's own place and the bar is still in sight,
// drawn over what scrolls under it, opaque, not lying over what follows it, nothing in it cut off, the page no wider
// than the window, the page told how far down the bar reaches (--pg-reach) and never padded at its top, a click in the
// bar's own text box leaving the page where it is (12-07), keys typed there (`typing`) leaving a find's page where it is
// and a filter's bar pinned with what it filters starting right under it, the same when one of the bar's filter choices
// is clicked (`clicking`; both shot as -typed / -clicked), no page error, and every check the scene makes holds (a jump
// lands below the bar, a failed save is said in the bar, a popup stays inside the window...). One scene that does not
// pass: exit code 1.
// Ops, Settings, REST, the KB and the Client's proto popup come from the harness pages in e2e/sticky/ (made-up
// fixtures, sites SA and SB); the Broker and the Client from the real App (e2e/final-design-harness.html). Rows a
// fixture lacks (a long history, many jobs, a structure report) are added here, at the invoke boundary, so no harness or
// source file changes.
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium, webkit } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1471'
// Shots go outside the repo unless a folder is given.
const out = process.argv[3] ?? join(tmpdir(), 'penguin-sticky-shots')
mkdirSync(out, { recursive: true })
const ONLY = process.env.ONLY?.split(',')
const SIZES = process.env.SIZES?.split(',').map((size) => size.split('x').map(Number))
const THEME = process.env.THEME
const ENGINE = process.env.BROWSER === 'webkit' ? 'webkit' : 'chromium'
// A WebKit or a themed run: its shots and record are named apart from the plain Chromium run's.
const RUN = [ENGINE === 'webkit' ? 'webkit' : '', THEME ?? ''].filter(Boolean).join('-')
const browser = ENGINE === 'webkit' ? await webkit.launch() : await chromium.launch({ channel: 'chromium', headless: true })
const notes = []

// ---------------------------------------------------------------------------------------------------------------
// More rows than the fixtures hold, given at the invoke boundary (runs in the page before any of its scripts).
function patchBackend(more) {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i))
  const ago = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString()
  const after = {
    argocd_app: (d) => (more.history ? { ...d, history: many(more.history, (i) => ({ id: more.history - i, revision: (0xabc1234 + i * 7919).toString(16).padStart(10, '0'), deployedAt: ago(60 * 24 * (i + 1)), repo: '', path: `qat/${d.name}` })) } : d),
    argocd_logs: (rows) => (more.logs ? many(more.logs, (i) => rows[i % rows.length]) : rows),
    jenkins_list_jobs: (rows) => (more.jobs ? [...rows, ...many(more.jobs, (i) => `team-${String(i + 1).padStart(2, '0')}`).flatMap((folder) => [
      { name: folder, fullName: folder, kind: 'folder', status: 'unknown', depth: 0 },
      { name: `${folder}-api-deploy`, fullName: `${folder}/${folder}-api-deploy`, kind: 'job', status: 'success', depth: 1 },
      { name: `${folder}-web-deploy`, fullName: `${folder}/${folder}-web-deploy`, kind: 'job', status: 'failed', depth: 1 },
    ])] : rows),
    // The real App: the forced first-run sheet (what's new, the MCP intro) has been seen, so the page under it shows.
    db_list_app_values: (values) => (more.introSeen ? { ...values, 'penguin-mcp-intro-seen': '1' } : values),
    settings_import_preview_text: (p) => (more.items ? { ...p, items: [...p.items, ...many(more.items, (i) => ({ ...p.items[i % 3], id: `${p.items[i % 3].id}#${i}`, label: `${p.items[i % 3].label} ${i + 1}` }))] } : p),
  }
  const instead = {
    ...(more.packages ? { registry_search_packages: () => many(more.packages, (i) => {
      const name = `@demo/service-${String(i + 1).padStart(2, '0')}-${i % 2 ? 'grpc-web' : 'grpc'}`
      return { name, latest_version: '8.25.0', newest_version: '8.25.0-20261120093000', description: null, tags: ['master'], versions: ['8.25.0-20261120093000'], dist_tags: { latest: '8.25.0', master: '8.25.0-20261120093000' } }
    }) } : {}),
    ...(more.structure ? { config_structure_pick: () => '/Users/demo/exports/vault-keys', config_structure_report: () => more.structure } : {}),
  }
  // For the scenes' own checks: the box that scrolls `el`.
  window.__scrollBox = (el) => { let box = el?.parentElement; while (box && !(/(auto|scroll)/.test(getComputedStyle(box).overflowY) && box.scrollHeight > box.clientHeight + 1)) box = box.parentElement; return box ?? null }
  let real
  const patch = (internals) => {
    const was = internals.invoke.bind(internals)
    const own = async (cmd, args, options) => {
      // A scene has this command fail from now on (a save refused, an ask with no answer): window.__refuse = { cmd: why }.
      if (window.__refuse?.[cmd]) throw window.__refuse[cmd]
      return instead[cmd] ? structuredClone(instead[cmd](args)) : after[cmd] ? after[cmd](await was(cmd, args, options)) : was(cmd, args, options)
    }
    // `bridge`: the page is the real App, and what it asks (all but its own app storage and plugins) is answered by the
    // module harness open in another tab (its richer fixtures), else by the page's own backend.
    internals.invoke = async (cmd, args, options) => {
      if (more.bridge && !cmd.startsWith('db_') && !cmd.startsWith('plugin:')) {
        const said = await window.__stickyBridge(cmd, args ?? {})
        if (said.ok) return after[cmd] ? after[cmd](said.value) : said.value
        if (!said.missing) throw said.error
      }
      return own(cmd, args, options)
    }
    return internals
  }
  Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, enumerable: true, get: () => real, set: (value) => { real = value && typeof value.invoke === 'function' ? patch(value) : value } })
}

// A 结构对比 report in the engine's shape (src/workbench/vault/structure/fixtures/fakeReport.ts), long enough to scroll:
// against SA, SC lacks keys in twelve made-up services. Invented names only.
function structureReport() {
  const services = ['orders', 'billing', 'notices', 'wallet', 'ledger', 'member', 'risk', 'gateway', 'report', 'settle', 'audit', 'search']
  const keys = ['ALPHA_URL', 'BETA_TOKEN', 'GAMMA_KEY', 'DELTA_ENABLED', 'RETRY_LIMIT', 'RETRY_DELAY_MS', 'CACHE_TTL', 'QUEUE_NAME']
  const gap = (service, n) => ({ service, wholeService: false, keyCount: n, items: keys.slice(0, n).map((key) => ({ path: [key], wholeBlock: false, keyCount: 1 })), fill: Object.fromEntries(keys.slice(0, n).map((key) => [key, ''])) })
  const missing = services.map((service, i) => gap(service, 5 + (i % 4)))
  const total = missing.reduce((sum, one) => sum + one.keyCount, 0)
  return {
    layout: 'sites', sites: ['SC', 'SA', 'SB'], namespaces: ['main'], base: 'SA', baseChosen: true, baseNote: null, renameHints: [],
    reports: [{
      namespace: 'main', sites: ['SC', 'SA', 'SB'], basePresent: true,
      keyCounts: services.map((service) => ({ service, counts: { SC: 3, SA: 10, SB: 8 } })), totals: { SC: 36, SA: 120, SB: 96 },
      siteReports: [
        { site: 'SC', missingTotal: total, missing, ignoredTotal: 0, extraTotal: 0, extra: [], idKeyed: [] },
        { site: 'SB', missingTotal: 12, missing: [gap('orders', 6), gap('notices', 6)], ignoredTotal: 0, extraTotal: 0, extra: [], idKeyed: [] },
      ],
      nearDuplicates: [], shapeDifferences: [],
    }],
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Where the bar is and what is over it (runs in the page). `to`: 'top' puts the scroll box at its start (or `topAt` at
// its top); 'down' scrolls `by` px past the bar's own place (a box the bar is not in: `by` px down).
function step(arg) {
  const q = (sel) => document.querySelector(sel)
  const el = q(arg.bar)
  if (!el) return { error: `no ${arg.bar}` }
  const scrolls = (n) => /(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 1
  let box = (arg.scrollers ?? []).map(q).find((n) => n && scrolls(n)) ?? null
  if (!box) { box = el.parentElement; while (box && !scrolls(box)) box = box.parentElement }
  if (!box) return { error: 'nothing scrolls around the bar' }
  const inside = box.contains(el)
  const rect = (n) => { const r = n.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) } }
  const max = box.scrollHeight - box.clientHeight
  if (arg.to === 'top') {
    box.scrollTop = 0
    // Narrow, a list sits over the page the bar is on: the page's own top (`topAt`) is where it starts.
    const at = arg.topAt && innerWidth < 768 ? q(arg.topAt) : null
    if (at) box.scrollTop = Math.max(0, at.getBoundingClientRect().top - box.getBoundingClientRect().top)
  } else if (arg.to === 'down') {
    box.scrollTop = Math.min(max, inside ? Math.max(arg.natural, 0) + arg.by : arg.by)
  }
  const r = el.getBoundingClientRect()
  const b = box.getBoundingClientRect()
  // What is painted over the bar: at three places across it, the thing hit is the bar or inside it.
  const seen = { top: Math.max(r.top, 0), bottom: Math.min(r.bottom, innerHeight) }
  const hits = [0.08, 0.5, 0.92].map((f) => document.elementFromPoint(Math.min(Math.max(r.left + r.width * f, 1), innerWidth - 2), Math.min(seen.top + 14, (seen.top + seen.bottom) / 2)))
  const onTop = hits.every((hit) => hit !== null && el.contains(hit))
  // Opaque: its own fill hides what scrolls under it.
  const fill = getComputedStyle(el).backgroundColor
  const alpha = /rgba?\(/.test(fill) ? (fill.startsWith('rgba') ? Number(fill.slice(5, -1).split(',')[3]) : 1) : (fill === 'transparent' ? 0 : 1)
  // Cut off: something in the bar reaches past what clips it (the window, or a box that hides its overflow).
  let clipLeft = 0
  let clipRight = innerWidth
  for (let up = el.parentElement; up; up = up.parentElement) {
    const look = getComputedStyle(up)
    if (look.overflowX !== 'visible') { const u = up.getBoundingClientRect(); clipLeft = Math.max(clipLeft, u.left); clipRight = Math.min(clipRight, u.right) }
    if (look.position === 'fixed') break // a dialog: the window clips it, not the page behind it
  }
  const cut = [...el.querySelectorAll('button, input, select, a, label, [role], p, h1, h2, h3, span')].filter((one) => {
    const c = one.getBoundingClientRect()
    return c.width > 0 && c.height > 0 && (c.right > clipRight + 1 || c.left < clipLeft - 1)
  }).slice(0, 6).map((one) => `${one.tagName.toLowerCase()}${one.dataset.testid ? `[${one.dataset.testid}]` : ''} "${(one.textContent ?? '').trim().slice(0, 24)}" ${Math.round(one.getBoundingClientRect().left)}–${Math.round(one.getBoundingClientRect().right)}`)
  return {
    scroller: `${box.tagName.toLowerCase()}${box.dataset.testid ? `[${box.dataset.testid}]` : ''}`, inside, scrollTop: Math.round(box.scrollTop), room: Math.round(max),
    natural: Math.round(r.top - b.top + box.scrollTop), bar: rect(el), box: rect(box), onTop, fill, alpha, cut, clip: [Math.round(clipLeft), Math.round(clipRight)],
    // What follows the bar, the first box drawn after it (a layout can hide the next one): at the page's start the bar
    // must not lie over its first row.
    next: (() => { let n = el.nextElementSibling; while (n && !n.getClientRects().length) n = n.nextElementSibling; return n ? rect(n) : null })(),
    // Controls after the bar that reach up under it where the page lays it out (a narrow 44 px button in a shorter row):
    // no scrolling brings them out from under it.
    under: arg.to === 'top' && inside ? [...box.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
      .filter((n) => !el.contains(n) && (el.compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING) && n.getClientRects().length > 0)
      .filter((n) => { const c = n.getBoundingClientRect(); return c.top < r.bottom - 0.5 && c.bottom > r.top && c.right > r.left && c.left < r.right })
      .slice(0, 4).map((n) => n.dataset.testid ?? n.getAttribute('aria-label') ?? n.tagName.toLowerCase()) : [],
    pageWider: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    also: (arg.also ?? []).map((sel) => { const n = q(sel); return n ? { sel, ...rect(n) } : { sel, missing: true } }),
  }
}

/** Pinned: after the scroll the bar is still in its box's sight and did not go up with the content (in a box it is not
 *  in: it did not move). A bar that is not pinned goes up by all the page scrolled; a pinned one stops at the top. When
 *  the page cannot scroll well past where the bar was laid out, the two look the same, and that is not a pass. */
function verdict(top, down) {
  if (down.error || top.error) return { pinned: false, why: down.error ?? top.error }
  const moved = down.scrollTop - top.scrollTop
  if (moved <= 0) return { pinned: false, why: 'the page did not scroll (nothing to scroll past)' }
  const behind = down.inside ? down.bar.top - (top.bar.top - moved) : 0
  const still = down.inside ? behind >= 20 && down.bar.bottom > down.box.top + 4 && down.bar.top >= down.box.top - 40 && down.bar.top < down.box.bottom : Math.abs(down.bar.top - top.bar.top) <= 1
  const why = still ? {} : { why: down.inside && behind < 20 ? 'the bar went up with the content (not pinned, or the page too short to tell)' : 'the bar left with the content' }
  return { pinned: still, moved, barTop: `${top.bar.top}->${down.bar.top}`, ...why }
}

// ---------------------------------------------------------------------------------------------------------------
// What a scene checks (each runs in the page): { ok, ...what was measured }.
/** `next` (else what follows the bar: the first box drawn after it) starts in sight right under the bar: not behind it,
 *  not above the view. */
const startsUnder = (page, bar, next) => page.evaluate(([bar, next]) => {
  const el = document.querySelector(bar)
  let after = next ? document.querySelector(next) : el?.nextElementSibling
  while (!next && after && !after.getClientRects().length) after = after.nextElementSibling
  if (!el || !after) return { ok: false, why: 'missing' }
  const [b, n] = [el.getBoundingClientRect(), after.getBoundingClientRect()]
  return { ok: n.top >= b.bottom - 1 && n.top < innerHeight - 20, barBottom: Math.round(b.bottom), top: Math.round(n.top) }
}, [bar, next ?? null])
/** The `index`th `sel` starts at or below the foot of `bar`, in the window: a jump did not leave it behind the bar. */
const below = (page, bar, sel, index = 0) => page.evaluate(([bar, sel, index]) => {
  const [b, t] = [document.querySelector(bar), document.querySelectorAll(sel)[index]]
  if (!b || !t) return { ok: false, why: 'missing' }
  const [r, s] = [b.getBoundingClientRect(), t.getBoundingClientRect()]
  return { ok: s.top >= r.bottom - 1 && s.top < innerHeight - 20, barBottom: Math.round(r.bottom), top: Math.round(s.top) }
}, [bar, sel, index])
/** `sel` is drawn inside the window with nothing over its middle. */
const inSight = (page, sel) => page.evaluate((sel) => {
  const el = document.querySelector(sel)
  const r = el?.getBoundingClientRect()
  const hit = r && r.height > 0 ? document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) : null
  return { ok: !!hit && el.contains(hit) && r.top >= 0 && r.bottom <= innerHeight, top: r ? Math.round(r.top) : null, bottom: r ? Math.round(r.bottom) : null }
}, sel)
/** What is jumped or found to, or takes the keyboard's focus, lands below the pinned bars: the page is told how far
 *  down the bar held at its top reaches (--pg-reach: BELOW_PINS and keyboard focus use it), and it is not padded at its
 *  top (12-07: a padded page scrolled whenever the bar's own text box was clicked or typed in). */
const reachCovers = (page, bar) => page.evaluate((bar) => {
  const el = document.querySelector(bar)
  const box = el && window.__scrollBox(el)
  if (!el || !box) return { ok: false, why: 'missing' }
  const reach = parseFloat(box.style.getPropertyValue('--pg-reach')) || 0
  const padding = getComputedStyle(box).scrollPaddingTop
  const foot = el.getBoundingClientRect().bottom - box.getBoundingClientRect().top
  return { ok: reach >= foot - 1 && /^(auto|0px)$/.test(padding), reach, padding, foot: Math.round(foot) }
}, bar)
/** A real click in the bar's own text box (if it has one) leaves the page where it is. */
const clickStays = async (page, bar) => {
  const at = await page.evaluate((bar) => {
    const pin = document.querySelector(bar)
    const field = pin?.querySelector('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea')
    const r = field?.getBoundingClientRect()
    return r && r.width > 0 ? { x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2, before: window.__scrollBox(pin).scrollTop } : null
  }, bar)
  if (!at) return undefined
  await page.mouse.click(at.x, at.y)
  await page.waitForTimeout(500)
  const after = await page.evaluate((bar) => { const top = window.__scrollBox(document.querySelector(bar)).scrollTop; document.activeElement?.blur?.(); return top }, bar)
  return { ok: Math.abs(after - at.before) <= 1, before: Math.round(at.before), after: Math.round(after) }
}
/** Keys typed in the bar's own text box with the page scrolled past the bar (12-07). `still`: the page does not move.
 *  Otherwise what the box filters is read again from its start: after every key the bar is where the page holds it,
 *  what follows it starts right under it (WebKit took the structure report to its top on the first key; a list grown
 *  short pushed its bar up over its first rows), or the page is at its end and the bar was laid out lower. The box is
 *  emptied and the page put back after. */
const typedStays = async (page, bar, word, still, shoot) => {
  const at = await page.evaluate((bar) => {
    const pin = document.querySelector(bar)
    const field = pin?.querySelector('input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea')
    const r = field?.getBoundingClientRect()
    if (!r || r.width === 0) return null
    // The box it scrolls in, kept: a filtered page may stop scrolling.
    const box = window.__scrollBox(pin)
    window.__typing = { pin, box }
    return { x: r.left + Math.min(20, r.width / 2), y: r.top + r.height / 2, from: box.scrollTop, held: parseFloat(getComputedStyle(box).paddingTop) + parseFloat(getComputedStyle(pin).top) }
  }, bar)
  if (!at) return { ok: false, why: 'no text box in the bar' }
  await page.mouse.click(at.x, at.y)
  await page.waitForTimeout(300)
  const keys = []
  for (const ch of word) {
    await page.keyboard.type(ch)
    await page.waitForTimeout(500)
    keys.push(await page.evaluate(() => {
      const { pin, box } = window.__typing
      let next = pin.nextElementSibling
      while (next && !next.getClientRects().length) next = next.nextElementSibling
      const r = pin.getBoundingClientRect()
      return { st: Math.round(box.scrollTop), max: Math.round(box.scrollHeight - box.clientHeight), barAt: Math.round(r.top - box.getBoundingClientRect().top - box.clientTop), gap: next ? Math.round(next.getBoundingClientRect().top - r.bottom) : null }
    }))
  }
  await shoot('typed')
  // What was typed only (a question already in the KB's box stays for the scene's next steps).
  for (let i = 0; i < word.length; i++) await page.keyboard.press('Backspace')
  await page.waitForTimeout(500)
  await page.evaluate((y) => { document.activeElement?.blur?.(); window.__typing.box.scrollTop = y }, at.from)
  await page.waitForTimeout(300)
  const held = Math.round(at.held)
  const fine = (k) => (still ? Math.abs(k.st - at.from) <= 1
    : k.gap !== null && (Math.abs(k.barAt - held) <= 1 ? Math.abs(k.gap) <= 1 : k.barAt > held && k.st >= k.max - 1 && k.gap >= -1))
  return { ok: keys.every(fine), from: Math.round(at.from), held, keys }
}
/** The bar's second filter choice clicked with the page scrolled past the bar (12-07): as for a key typed in a filter,
 *  the bar is where the page holds it with what follows it right under it (its own gap at most), or the page is at its
 *  end and the bar was laid out lower (the Argo map's status filter took the page to its top: the map keeps its height
 *  for its cards' slide only a render later). The first choice is clicked again and the page put back after. */
const clickedStays = async (page, bar, shoot) => {
  const choices = page.locator(`${bar} [role="radio"]:not([disabled])`)
  if ((await choices.count()) < 2) return { ok: false, why: 'fewer than two choices in the bar' }
  const at = await page.evaluate((bar) => {
    const pin = document.querySelector(bar)
    const box = window.__scrollBox(pin)
    window.__clicking = { pin, box }
    return { from: box.scrollTop, held: parseFloat(getComputedStyle(box).paddingTop) + parseFloat(getComputedStyle(pin).top) }
  }, bar)
  const click = async (one) => { const r = await one.boundingBox(); await page.mouse.click(r.x + r.width / 2, r.y + r.height / 2); await page.waitForTimeout(800) }
  await click(choices.nth(1))
  const after = await page.evaluate(() => {
    const { pin, box } = window.__clicking
    let next = pin.nextElementSibling
    while (next && !next.getClientRects().length) next = next.nextElementSibling
    const r = pin.getBoundingClientRect()
    return { st: Math.round(box.scrollTop), max: Math.round(box.scrollHeight - box.clientHeight), barAt: Math.round(r.top - box.getBoundingClientRect().top - box.clientTop), gap: next ? Math.round(next.getBoundingClientRect().top - r.bottom) : null }
  })
  await shoot('clicked')
  await click(choices.nth(0))
  await page.evaluate((y) => { document.activeElement?.blur?.(); window.__clicking.box.scrollTop = y }, at.from)
  await page.waitForTimeout(300)
  const held = Math.round(at.held)
  const ok = after.gap !== null && (Math.abs(after.barAt - held) <= 1 ? after.gap >= -1 && after.gap <= 24 : after.barAt > held && after.st >= after.max - 1 && after.gap >= -1)
  return { ok, from: Math.round(at.from), held, ...after }
}
/** Shift+Tab from a control just under the pinned bar: the control it moves to (under the bar, or above the view) is
 *  brought out below the bar. WebKit with Alt (its Tab alone skips buttons unless a system setting asks for them). */
const shiftTabComesOut = async (page, bar) => {
  const ready = await page.evaluate((bar) => {
    const pin = document.querySelector(bar)
    const box = pin && window.__scrollBox(pin)
    if (!box) return false
    const foot = pin.getBoundingClientRect().bottom
    const tabbable = [...box.querySelectorAll('button, input, select, textarea, a[href]')].filter((one) => !pin.contains(one) && !one.disabled && one.tabIndex >= 0 && one.getClientRects().length > 0)
    // Far enough below the bar's foot that the control before it is not in the bar.
    const el = tabbable.find((one, i) => i > 2 && one.getBoundingClientRect().top > foot + 160)
    if (!el) return false
    el.focus({ preventScroll: true })
    box.scrollTop += el.getBoundingClientRect().top - foot - 4
    window.__tabFrom = el
    return true
  }, bar)
  if (!ready) return { ok: false, why: 'no control to step from' }
  await page.waitForTimeout(300)
  await page.keyboard.press(ENGINE === 'webkit' ? 'Alt+Shift+Tab' : 'Shift+Tab')
  await page.waitForTimeout(700)
  return page.evaluate((bar) => {
    const pin = document.querySelector(bar)
    const el = document.activeElement
    const r = el.getBoundingClientRect()
    const foot = pin.getBoundingClientRect().bottom
    return { ok: el !== window.__tabFrom && el !== document.body && (pin.contains(el) || r.top >= foot - 1), foot: Math.round(foot), top: Math.round(r.top), to: `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 20)}"` }
  }, bar)
}
/** The popup `sel` is in lies inside the window, top and bottom. */
const popupInWindow = (page, sel) => page.evaluate((sel) => {
  const r = document.querySelector(sel)?.closest('[role="dialog"]')?.getBoundingClientRect()
  return { ok: !!r && r.top >= -1 && r.bottom <= innerHeight + 1, top: r ? Math.round(r.top) : null, bottom: r ? Math.round(r.bottom) : null }
}, sel)
/** A `then` from named checks: each `{ ok }` is a check, and is kept in the record. */
const checked = (found) => ({ checks: Object.fromEntries(Object.entries(found).map(([name, one]) => [name, one?.ok === true])), ...found })

async function scene(name, address, o) {
  if (ONLY && !ONLY.includes(name)) return
  const url = !THEME ? address : /[?&]theme=/.test(address) ? address.replace(/([?&]theme=)[^&#]*/, `$1${THEME}`) : address.replace(/(#|$)/, `${address.includes('?') ? '&' : '?'}theme=${THEME}$1`)
  for (const [width, height] of (SIZES ?? o.sizes ?? [[1280, 800], [728, 800]])) {
    const page = await browser.newPage({ viewport: { width, height } })
    page.setDefaultTimeout(12_000)
    const errors = []
    const refused = []
    page.on('pageerror', (error) => errors.push(error.message.slice(0, 200)))
    await page.route((to) => !to.href.startsWith(base) && to.protocol !== 'data:' && to.protocol !== 'blob:', (route) => {
      refused.push(route.request().url().slice(0, 120))
      return route.abort()
    })
    await page.addInitScript(patchBackend, o.more ?? {})
    let server = null
    if (o.bridgeFrom) {
      server = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      await server.goto(`${base}${o.bridgeFrom}`)
      await server.getByTestId('workbench').waitFor()
      await server.waitForTimeout(1500)
      await page.exposeFunction('__stickyBridge', (cmd, args) => server.evaluate(async ([c, a]) => {
        try { return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(c, a) } }
        catch (error) { return error instanceof Error ? { ok: false, missing: error.message.includes('no stand-in'), error: error.message } : { ok: false, missing: false, error } }
      }, [cmd, args]))
    }
    const tag = `${RUN ? `${RUN}-` : ''}${name}-${SIZES || o.sizes ? `${width}x${height}` : width}`
    const shoot = async (suffix) => { await page.screenshot({ path: join(out, `${tag}-${suffix}.png`) }) }
    const arg = { bar: o.bar, scrollers: o.scrollers, also: o.also, topAt: o.topAt, by: o.by ?? 700 }
    try {
      await page.goto(`${base}${url}`)
      await page.waitForTimeout(900)
      await o.ready(page, width)
      await page.waitForTimeout(800)
      const top = await page.evaluate(step, { ...arg, to: 'top' })
      await page.waitForTimeout(500)
      await shoot('top')
      const down = await page.evaluate(step, { ...arg, to: 'down', natural: top.natural ?? 0 })
      await page.waitForTimeout(600)
      await shoot('scrolled')
      const said = verdict(top, down)
      // Held at the top of its box: the page is told the bar's foot, and a click in the bar does not move it (measured
      // now, before `then`).
      const reach = down.inside && said.pinned && !o.leaves ? await reachCovers(page, o.bar) : undefined
      const click = down.inside && said.pinned && !o.leaves ? await clickStays(page, o.bar) : undefined
      // `typing`: [word, 'still' (the page does not move) or 'filter'].
      const typed = o.typing && down.inside && said.pinned && !o.leaves ? await typedStays(page, o.bar, o.typing[0], o.typing[1] === 'still', shoot) : undefined
      // `clicking`: the bar's filter choices (role radio) clicked from there too.
      const clicked = o.clicking && down.inside && said.pinned && !o.leaves ? await clickedStays(page, o.bar, shoot) : undefined
      const extra = o.then ? await o.then(page, { shoot, width, height, arg }) : undefined
      const missing = await page.evaluate(() => [...(window.__missing ?? [])])
      // How much of its box the pinned rows take, down to the bar's foot.
      const share = down.inside ? Math.round(((down.bar.bottom - down.box.top) / (down.box.bottom - down.box.top)) * 100) / 100 : undefined
      const checks = {
        // `leaves`: a form meant to go with its page (pinned, it would take the room its results need): it moved up by
        // exactly what the page scrolled.
        ...(o.leaves ? { leaves: down.inside && down.scrollTop > top.scrollTop && Math.abs((top.bar.top - down.bar.top) - (down.scrollTop - top.scrollTop)) <= 1 }
          // `fits`: a page that never scrolls the bar out of sight (its content scrolls in a pane of its own): the bar is
          // in sight with the page at its end.
          : { ...(o.fits ? { inSight: down.bar.top >= down.box.top - 1 && down.bar.bottom <= down.box.bottom } : { pinned: said.pinned }), onTop: down.onTop === true, opaque: !down.inside || down.alpha === 1, restClear: !top.inside || ((!top.next || top.next.top >= top.bar.bottom - 1) && top.under.length === 0),
            ...(reach ? { reachCovers: reach.ok } : {}), ...(click ? { clickStays: click.ok } : {}), ...(typed ? { typedStays: typed.ok } : {}), ...(clicked ? { clickedStays: clicked.ok } : {}), ...(o.maxShare && share !== undefined ? { share: share <= o.maxShare } : {}) }),
        notCut: down.cut?.length === 0, notWider: down.pageWider <= 0, noPageError: errors.length === 0, ...extra?.checks,
      }
      const failedChecks = Object.keys(checks).filter((one) => !checks[one])
      notes.push({ shot: tag, engine: ENGINE, page: url, window: [width, height], ok: failedChecks.length === 0, failedChecks, ...said, share, reach, click, typed, clicked, bar: o.bar, top, scrolled: down, extra, errors, refused: [...new Set(refused)], missing })
    } catch (error) {
      await shoot('FAILED').catch(() => {})
      notes.push({ shot: tag, engine: ENGINE, page: url, window: [width, height], ok: false, pinned: false, failed: String(error).slice(0, 400), errors, refused: [...new Set(refused)] })
    }
    await page.close()
    await server?.close()
  }
}

// ---------------------------------------------------------------------------------------------------------------
const H = '/e2e/sticky/harness.html'
const APP = '/e2e/final-design-harness.html?theme=penguin'
const ARGO = `${H}?s=ops-argo&big=1`
const argoTab = (index) => async (page) => {
  await page.getByTestId('argo-app-bar').waitFor()
  await page.locator('[data-testid="argo-tabs"] [role="tab"]').nth(index).click()
  await page.waitForTimeout(700)
}
const ARGO_PINS = ['[data-testid="argo-app-bar"]']
const LIST_FIND = (list) => `[data-testid="${list}"] [data-testid="list-find"]`
const LIST_ROWS = (list) => `[data-testid="${list}"] > div:last-child`
/** Shift+Tab out from under the bar. */
const keyboard = (bar) => async (page) => checked({ shiftTab: await shiftTabComesOut(page, bar) })

// Argo CD, the app list: wide, the rows scroll in their own box under the search; narrow, the search pins to the page.
await scene('argo-list', ARGO, { ready: async (p) => { await p.getByTestId('argo-app-bar').waitFor() }, bar: LIST_FIND('argo-list'), scrollers: [LIST_ROWS('argo-list')], by: 400, typing: ['ap', 'filter'] })
// The filter open: it scrolls with the rows (pinned with the search, it took most of a narrow window).
await scene('argo-list-filter', ARGO, { ready: async (p) => { await p.getByTestId('argo-app-bar').waitFor(); await p.getByTestId('argo-filter-button').click(); await p.getByTestId('argo-filter').waitFor() },
  bar: LIST_FIND('argo-list'), scrollers: [LIST_ROWS('argo-list')], by: 400, maxShare: 0.4, typing: ['ap', 'filter'] })

// Argo CD, the map (the owner's case): top, scrolled, then a word typed into the pinned find whose matches are far down.
const mapScene = {
  ready: async (p) => { await argoTab(1)(p); await p.getByTestId('argo-map-tools').waitFor() }, bar: '[data-testid="argo-map-tools"]', also: ARGO_PINS, topAt: '[data-testid="argo-app-bar"]', maxShare: 0.4, clicking: true,
  then: async (p, { shoot, arg }) => {
    const tab = await shiftTabComesOut(p, arg.bar)
    // A workload's − stays an 18 px square on its card's edge at every width (narrow, page.css's 44 px touch size made
    // it a box over the card's status strip; the 44 px stays as the button's own, unpainted box).
    const fold = await p.evaluate(() => {
      const b = document.querySelector('[data-testid="argo-map-fold"]')
      // The square drawn: the button's own box when it has nothing inside (as before 12-07).
      const square = b && (b.firstElementChild ?? b).getBoundingClientRect()
      if (!b || !square) return { ok: false, why: 'no fold button' }
      const box = b.getBoundingClientRect()
      const edge = b.parentElement.getBoundingClientRect().right
      const mid = (r) => r.left + r.width / 2
      return { ok: Math.round(square.width) === 18 && Math.round(square.height) === 18 && Math.abs(mid(square) - edge) <= 1 && Math.abs(mid(box) - edge) <= 1,
        square: Math.round(square.width), box: Math.round(box.width), edge: Math.round(edge) }
    })
    const match = () => p.evaluate((bar) => {
      const card = document.querySelector('[data-testid="argo-map-node"][data-find="current"]')
      const tools = document.querySelector(bar).getBoundingClientRect()
      const c = card?.getBoundingClientRect()
      const inSight = c ? c.top >= tools.bottom - 1 && c.bottom <= innerHeight + 1 : false
      return { ok: inSight, count: document.querySelector('[data-testid="argo-map-find-count"]')?.textContent ?? null, name: card?.textContent?.slice(0, 60) ?? null,
        card: c ? { top: Math.round(c.top), bottom: Math.round(c.bottom) } : null, toolsBottom: Math.round(tools.bottom), underTheBar: c ? c.top < tools.bottom - 1 : null }
    }, arg.bar)
    await p.getByTestId('argo-map-find-input').fill('notify')
    await p.waitForTimeout(1600)
    await shoot('find')
    const first = await match()
    // On to the last match (the farthest down), by the pinned bar's own next button.
    const total = Number((first.count ?? '').split('/')[1] ?? 1)
    for (let i = 1; i < total; i++) { await p.getByTestId('argo-map-find-next').click(); await p.waitForTimeout(500) }
    await p.waitForTimeout(1200)
    await shoot('find-last')
    return checked({ shiftTab: tab, fold, findFirst: first, findLast: await match() })
  },
}
await scene('argo-map', ARGO, { ...mapScene, sizes: [[1280, 800], [728, 800], [900, 600]] })
// The same in the real App's frame (its rail), fed the module harness's fixtures: the default window and the smallest
// one Penguin allows (tauri.conf.json: 1280x800, minimum 900x600).
await scene('argo-map-app', `${APP}&backend=ops&module=vault&system=argocd&site=SA&env=QAT`, { ...mapScene, sizes: [[1280, 800], [900, 600]], more: { introSeen: true, bridge: true }, bridgeFrom: ARGO })

// Argo CD: the tabs scroll away with the page (12-07: the owner asked for search and filter bars, not the tab row).
await scene('argo-tabs', ARGO, { ready: async (p) => { await argoTab(1)(p); await p.getByTestId('argo-map-tools').waitFor() }, bar: '[data-testid="argo-tabs"]', leaves: true, also: ['[data-testid="argo-app-bar"]'], topAt: '[data-testid="argo-app-bar"]' })

// Argo CD, 日志: the pod picker, the find and the options pin under the tabs; the lines scroll in their own pane, which
// fits in what is in sight under the pinned rows (scrolled to the page's end, its top is not under them). The page
// itself scrolls less than the tools' own place, so they are checked in sight at its end, not pinned.
const logsScene = { more: { logs: 240 }, ready: async (p) => { await argoTab(5)(p); await p.getByTestId('argo-log-line').first().waitFor() }, bar: '[data-testid="argo-logs-tools"]', also: [...ARGO_PINS, '[data-testid="argo-logs-lines"]'], topAt: '[data-testid="argo-app-bar"]', fits: true, by: 5000,
  then: async (p, { shoot }) => {
    const lines = await p.evaluate(() => {
      const pane = document.querySelector('[data-testid="argo-logs-lines"]')
      const tools = document.querySelector('[data-testid="argo-logs-tools"]')
      const box = window.__scrollBox(tools)
      box.scrollTop = box.scrollHeight
      pane.scrollTop = 0
      const [l, t] = [pane.getBoundingClientRect(), tools.getBoundingClientRect()]
      return { ok: l.top >= t.bottom - 1 && l.bottom <= innerHeight + 1, paneTop: Math.round(l.top), paneBottom: Math.round(l.bottom), toolsBottom: Math.round(t.bottom), lines: pane.querySelectorAll('[data-testid="argo-log-line"]').length }
    })
    await p.waitForTimeout(400)
    await shoot('scrolled-lines-up')
    return checked({ linesClear: lines })
  } }
await scene('argo-logs', ARGO, logsScene)
// The same in the real App's frame at the smallest window Penguin allows.
await scene('argo-logs-app', `${APP}&backend=ops&module=vault&system=argocd&site=SA&env=QAT`, { ...logsScene, sizes: [[900, 600]], more: { logs: 240, introSeen: true, bridge: true }, bridgeFrom: ARGO })
// Argo CD, 历史: no bar of its own; the app's bar stays.
await scene('argo-history', ARGO, { more: { history: 60 }, ready: async (p) => { await argoTab(4)(p); await p.getByTestId('argo-history').waitFor() }, bar: '[data-testid="argo-app-bar"]', topAt: '[data-testid="argo-app-bar"]' })

// Jenkins, the job list (浏览全部 lands its folders below the search), and the same with a word in the search. The
// harness opens a job, so 浏览全部 (on the page with no job) is not there: its own scroll is run instead.
const JENKINS = `${H}?s=ops-jenkins`
// Narrow, with a job open, the list is folded.
const jobList = async (p) => { const other = p.getByTestId('jenkins-other-job'); await other.waitFor({ state: 'attached' }); if (await other.isVisible()) await other.click(); await p.getByTestId('jenkins-folders').waitFor() }
await scene('jenkins-list', JENKINS, { more: { jobs: 30 }, ready: async (p) => { await jobList(p); await p.waitForTimeout(600) }, bar: LIST_FIND('jenkins-list'), scrollers: [LIST_ROWS('jenkins-list')], by: 400, typing: ['te', 'filter'],
  then: async (p, { shoot }) => {
    await p.evaluate(() => document.querySelector('[data-testid="jenkins-folders"]').scrollIntoView({ block: 'start' }))
    await p.waitForTimeout(600)
    await shoot('browse')
    return checked({ browseBelowFind: await below(p, LIST_FIND('jenkins-list'), '[data-testid="jenkins-folders"]') })
  } })
await scene('jenkins-list-find', JENKINS, { more: { jobs: 30 }, ready: async (p) => { await jobList(p); await p.locator('[data-testid="jenkins-list"] input[type="search"]').fill('deploy'); await p.getByTestId('jenkins-job-row').nth(20).waitFor() },
  bar: LIST_FIND('jenkins-list'), scrollers: [LIST_ROWS('jenkins-list')], by: 400 })

// Ops › Vault › 结构对比: the key search and the view switch. A service chip (卷册) and a contents entry (文档) jump to a
// section whose head lands below the band; the contents list sticks below it too.
await scene('structure', `${H}?s=ops-vault`, { more: { structure: structureReport() },
  ready: async (p) => { await p.getByTestId('vault-structure-open').click(); await p.getByTestId('structure-pick-folder').click(); await p.getByTestId('structure-report').waitFor() }, bar: '.st-toolband', typing: ['RE', 'filter'],
  then: async (p, { shoot }) => {
    // An early one: the page has the room to bring it right under the band (a late one stops at the page's end).
    await p.locator('.vol-chip').nth(2).click()
    await p.waitForTimeout(1400)
    await shoot('jump')
    const chip = await below(p, '.st-toolband', '.vol-sec', 2)
    await p.locator('[data-testid="structure-look"] [role="radio"]').nth(3).click()
    await p.getByTestId('structure-doc').waitFor()
    await p.waitForTimeout(900)
    // The contents list shows in a wide report only.
    if (!(await p.locator('.dc-toc').isVisible())) return checked({ chipJump: chip })
    await p.locator('.dc-toc button').nth(4).click()
    await p.waitForTimeout(1400)
    await shoot('doc-jump')
    return checked({ chipJump: chip, contentsJump: await below(p, '.st-toolband', '.dc-sec', 4), contentsClear: await below(p, '.st-toolband', '.dc-toc') })
  } })

// 结构对比 scrolled down, the band pinned: the 基准站点 popup opened there lies inside the window, over the page.
await scene('structure-popup', `${H}?s=ops-vault`, { more: { structure: structureReport() },
  ready: async (p) => { await p.getByTestId('vault-structure-open').click(); await p.getByTestId('structure-pick-folder').click(); await p.getByTestId('structure-report').waitFor() }, bar: '.st-toolband',
  then: async (p, { shoot }) => {
    // Its button is at the report's top: clicked where it is, so the page stays scrolled down.
    await p.evaluate(() => document.querySelector('[data-testid="structure-base"]').click())
    await p.getByTestId('structure-base-modal').waitFor()
    await p.waitForTimeout(700)
    await shoot('popup')
    return checked({ popupInWindow: await popupInWindow(p, '[data-testid="structure-base-modal"]'), popupOnTop: await inSight(p, '[data-testid="structure-base-modal"]') })
  } })

// Settings › 连接与凭据: the 站点 × 环境 card's head with its filter (it pins while a place needs attention).
await scene('settings-connections', `${H}?s=connections`, { ready: async (p) => { await p.getByTestId('creds-places').waitFor(); await p.waitForTimeout(600) }, bar: '[data-testid="creds-places"] > header', clicking: true })
// Agent 任务 is hidden in the app (agentTasks/shown.ts; the harness shows it): its report's findings filter.
await scene('agents-report', `${H}?s=ops-agents&run=done`, { ready: async (p) => { await p.getByTestId('agents-report').waitFor(); await p.waitForTimeout(600) }, bar: '[data-testid="agents-report"] > header', by: 150, clicking: true,
  sizes: [[1280, 800], [728, 800], [900, 600]],
  // A filter chosen with the findings scrolled under the bar: they are read again from their first (narrow, the cards).
  then: async (p, { shoot }) => {
    const choice = await p.locator('[data-testid="agents-report"] > header [role="radio"]').nth(1).boundingBox()
    await p.mouse.click(choice.x + choice.width / 2, choice.y + choice.height / 2)
    await p.waitForTimeout(700)
    await shoot('filtered')
    const filteredFromStart = await startsUnder(p, '[data-testid="agents-report"] > header')
    // The module's popups (parts.tsx): inside the window however long the form, which scrolls inside them.
    await p.goto(`${base}${H}?s=ops-agents${THEME ? `&theme=${THEME}` : ''}`)
    await p.getByTestId('agents-pane').waitFor()
    await p.locator('[data-testid="agents-new-btn"]:visible').click()
    await p.getByTestId('agents-new').waitFor(); await p.waitForTimeout(600)
    await shoot('popup-new')
    const newInWindow = await popupInWindow(p, '[data-testid="agents-new"]')
    await p.keyboard.press('Escape'); await p.waitForTimeout(500)
    await p.getByTestId('agents-tpl-builtin-patrol').getByRole('button', { name: '看 / 改' }).click()
    await p.getByTestId('agents-editor').waitFor(); await p.waitForTimeout(600)
    await shoot('popup-editor')
    return checked({ filteredFromStart, newInWindow, editorInWindow: await popupInWindow(p, '[data-testid="agents-editor"]') })
  } })

// Settings › 数据: the import comparison's filter and bulk choices.
await scene('settings-import', `${H}?s=data`, { more: { items: 36 },
  ready: async (p) => {
    await p.getByTestId('settings-import-paste').click()
    await p.getByTestId('settings-import-paste-panel').locator('.cm-content').click()
    await p.keyboard.insertText('{"kind":"penguin-settings","version":3}')
    await p.getByTestId('settings-import-paste-check').click()
    await p.getByTestId('settings-import-compare-tools').waitFor()
  }, bar: '[data-testid="settings-import-compare-tools"]', clicking: true })

// Broker › a Pulsar › 搜索消息 (the real App): one scrolling page. The form (a whole form, not a bar) goes up with it,
// and the results have all of the page's height.
const QAT = 'b1111111-1111-4111-8111-111111111111'
const ORDERS = 'persistent://shop/orders/created'
const found = (entry) => ['found', {
  evidence: [{ topic: `${ORDERS}-partition-0`, ledger_id: 8, entry_id: entry, batch_index: null, basis: entry % 2 ? 'BODY_CONTAINS' : 'PROPERTY_EXACT', property: entry % 2 ? null : 'orderId', size: 42 }],
  message: { topic: `${ORDERS}-partition-0`, ledger_id: 8, entry_id: entry, batch_index: null, publish_time_ms: 1762300000000 + entry * 1000, producer_name: 'orders-api', key: `order-${entry}`,
    properties: [{ key: 'orderId', value: 'canary-order-0123456789' }], size: 42, body: { kind: 'json', value: {}, text: '{"order":"canary-order-0123456789"}' }, limit: null },
}]
const SEARCH_FRAMES = [
  ['opened', { request_id: '00000000-0000-4000-8000-000000000000', operation_id: 'broker.search.open', bodies: true, ends_at_ms: 1762300060000, messages_per_second: 50 }],
  ...Array.from({ length: 24 }, (_, i) => found(i + 1)),
  ['search_end', { reason: 'SEARCH_COMPLETED', from_ms: 1762300000000, to_ms: 1762303600000, found: 24, read: 420, not_scanned: 0, bytes_read: 40960, finding: 'READ_COMPLETE',
    partitions: [{ topic: `${ORDERS}-partition-0`, start: { ledger_id: 8, entry_id: 0 }, end: { ledger_id: 8, entry_id: 419 }, first_read: { ledger_id: 8, entry_id: 0 }, last_read: { ledger_id: 8, entry_id: 419 },
      first_publish_ms: 1762300000000, last_publish_ms: 1762300900000, read: 420, not_scanned: 0, outside_window: 0, stop: 'REACHED_END', read_proven: true }], not_found_words: 'in English' }],
]
await scene('broker-search', `${APP}&backend=broker&module=broker#broker/topic/${QAT}/${encodeURIComponent(ORDERS)}/state`, { more: { introSeen: true }, sizes: [[1280, 800], [728, 800], [900, 600]], leaves: true,
  ready: async (p) => {
    // The topic is opened in this session first (its State view reads it): a search reads only opened topics.
    await p.getByTestId('broker-state-tile').first().waitFor()
    await p.evaluate((id) => { window.location.hash = `#broker/pulsar/${id}/search` }, QAT)
    await p.getByTestId('broker-search-form').waitFor()
    await p.getByTestId('broker-search-topic').first().fill(ORDERS)
    await p.getByTestId('broker-search-value').fill('canary-order-0123456789')
    await p.getByTestId('broker-search-start').click()
    await p.getByTestId('broker-search-status').waitFor()
    await p.waitForFunction(() => (window.readerStub?.search.length ?? 0) > 0)
    await p.evaluate((frames) => { const channel = window.readerStub.search.at(-1); for (const [event, data] of frames) channel.onmessage({ event, data: JSON.stringify(data) }); channel.onmessage(null) }, SEARCH_FRAMES)
    await p.getByTestId('broker-search-found').nth(20).waitFor()
  }, bar: '[data-testid="broker-search-form"]', scrollers: ['[data-testid="broker-search"]'], by: 600,
  then: async (p) => checked({ resultsRoom: await p.evaluate(() => {
    const box = document.querySelector('[data-testid="broker-search"]').getBoundingClientRect()
    return { ok: box.height >= innerHeight * 0.7, height: Math.round(box.height) }
  }) }) })

// Client › 安装包 (the real App): the filters pin whenever the dialog's body scrolls (narrow, or short); wide and tall,
// the results scroll in their own box.
const installer = { more: { packages: 40, introSeen: true }, bar: '[data-testid="client-installer-filters"]', typing: ['se', 'filter'],
  ready: async (p) => {
    await p.getByTestId('client-page').waitFor()
    await p.waitForTimeout(800)
    const start = p.getByTestId('client-start-install')
    if (await start.count() > 0 && await start.first().isVisible()) await start.first().click()
    else await p.keyboard.press('ControlOrMeta+s')
    await p.getByTestId('client-package-installer').waitFor()
    await p.getByTestId('client-package-row').nth(20).waitFor()
  } }
await scene('client-installer', `${APP}&backend=client&module=client`, { ...installer, scrollers: ['[data-testid="client-package-installer"] [role="list"]'], by: 500 })
// Wide and short (the smallest window Penguin allows): the dialog's own body scrolls too, and the filters stay.
await scene('client-installer-body', `${APP}&backend=client&module=client`, { ...installer, sizes: [[900, 600]], by: 300 })

// The pages the first STICKY shots covered, now under the same checks.
await scene('grafana', `${H}?s=ops-grafana&big=1`, { ready: async (p) => { await p.getByTestId('grafana-panels').waitFor() }, bar: '[data-testid="grafana-picker"]' })
// The pointer on a chart scrolled half under the pinned picker: its readout (the chart's top right) stays under the
// picker, which is drawn over it.
await scene('grafana-readout', `${H}?s=ops-grafana&big=1`, { ready: async (p) => { await p.getByTestId('grafana-panels').waitFor() }, bar: '[data-testid="grafana-picker"]',
  then: async (p, { shoot }) => {
    const at = await p.evaluate(() => {
      const pin = document.querySelector('[data-testid="grafana-picker"]')
      const box = window.__scrollBox(pin)
      const foot = pin.getBoundingClientRect().bottom
      const chart = [...document.querySelectorAll('[data-testid="grafana-panels"] [role="img"]')].find((one) => one.getBoundingClientRect().top > foot + 10)
      if (!chart) return null
      // Its top 30 under the picker.
      box.scrollTop += chart.getBoundingClientRect().top - foot + 30
      const r = chart.getBoundingClientRect()
      return { x: r.left + r.width / 2, y: Math.max(foot + 20, r.top + r.height / 2) }
    })
    if (!at) return checked({ readoutUnder: { ok: false, why: 'no chart below the picker' } })
    await p.waitForTimeout(500)
    await p.mouse.move(at.x - 40, at.y, { steps: 2 })
    await p.mouse.move(at.x, at.y, { steps: 4 })
    await p.waitForTimeout(600)
    await shoot('readout')
    const readoutUnder = await p.evaluate(() => {
      const pin = document.querySelector('[data-testid="grafana-picker"]')
      const read = document.querySelector('[data-testid="grafana-chart-readout"]')
      if (!read) return { ok: false, why: 'no readout' }
      const [b, r] = [pin.getBoundingClientRect(), read.getBoundingClientRect()]
      const hit = document.elementFromPoint(r.left + r.width / 2, Math.max(r.top + 2, b.top + 2))
      return { ok: r.top < b.bottom && pin.contains(hit), readoutTop: Math.round(r.top), barBottom: Math.round(b.bottom), text: read.textContent.slice(0, 40) }
    })
    // Scrolled back until the readout is half under the picker's edge: the picker covers its top half, the rest shows.
    await p.evaluate(() => {
      const pin = document.querySelector('[data-testid="grafana-picker"]')
      const read = document.querySelector('[data-testid="grafana-chart-readout"]')
      if (!read) return
      const [b, r] = [pin.getBoundingClientRect(), read.getBoundingClientRect()]
      window.__scrollBox(pin).scrollTop -= Math.round(b.bottom - r.height / 2 - r.top)
    })
    await p.mouse.move(at.x + 2, at.y, { steps: 2 })
    await p.waitForTimeout(500)
    await shoot('readout-edge')
    return checked({ readoutUnder, readoutEdge: await p.evaluate(() => {
      const pin = document.querySelector('[data-testid="grafana-picker"]')
      const read = document.querySelector('[data-testid="grafana-chart-readout"]')
      if (!read) return { ok: false, why: 'no readout' }
      const [b, r] = [pin.getBoundingClientRect(), read.getBoundingClientRect()]
      // The readout lets the pointer through: what is hit is what is drawn on top there.
      const x = r.left + r.width / 2
      const over = document.elementFromPoint(x, r.top + 2)
      const seen = document.elementFromPoint(x, r.bottom - 2)
      return { ok: r.top < b.bottom && r.bottom > b.bottom && pin.contains(over) && !pin.contains(seen), readoutTop: Math.round(r.top), readoutBottom: Math.round(r.bottom), barBottom: Math.round(b.bottom) }
    }) })
  } })
// 1280 wide at the smallest height: at 800 the list is too short to scroll past the search.
// The settings page first (its router is then listening), then its 键盘快捷键 section.
await scene('settings-shortcuts', `${H}?s=perms`, { sizes: [[1280, 600], [728, 800]], ready: async (p) => { await p.getByTestId('ai-perm-search').waitFor(); await p.evaluate(() => { location.hash = '#settings/shortcuts' }); await p.getByTestId('shortcut-search').waitFor() },
  bar: '[data-testid="shortcut-search-bar"]', typing: ['se', 'filter'] })
// Settings › AI 权限: a save refused for a row far down the page is said in the pinned bar, in sight.
await scene('ai-permissions', `${H}?s=perms`, { ready: async (p) => { await p.getByTestId('ai-perm-search').waitFor() }, bar: '[data-testid="ai-perm-tools"]', typing: ['re', 'filter'],
  then: async (p, { shoot, arg }) => {
    const tab = await shiftTabComesOut(p, arg.bar)
    await p.evaluate(() => { window.__refuse = { ai_permission_set: 'ALWAYS_ASKS: this operation always asks you first; it cannot be set to Allow' } })
    await p.locator('[data-testid^="ai-perm-switch-"] [role="radio"][aria-checked="false"]').last().click()
    await p.locator('[data-testid="ai-perm-tools"] [role="alert"]').waitFor()
    await p.waitForTimeout(500)
    await shoot('save-refused')
    return checked({ shiftTab: tab, refusedSaid: await inSight(p, '[data-testid="ai-perm-tools"] [role="alert"]') })
  } })
await scene('ai-audit', `${H}?s=audit&big=1`, { ready: async (p) => { await p.getByTestId('ai-audit-day-group').first().waitFor() }, bar: '[data-testid="ai-audit-tools"]', typing: ['ar', 'filter'], then: keyboard('[data-testid="ai-audit-tools"]') })
await scene('settings-sites', `${H}?s=many`, { sizes: [[728, 800]], ready: async (p) => { await p.getByTestId('env-search').waitFor() }, bar: '[data-testid="env-search-bar"]', by: 400, typing: ['pr', 'filter'],
  // Narrow, a site's buttons are 44 tall (page.css): its row grows to them, so Shift+Tab onto one lands below the bar
  // (12-07: they stuck out 4 px above a 36 px row, under the bar).
  then: async (p, { arg }) => checked({ shiftTab: await shiftTabComesOut(p, arg.bar) }) })
await scene('broker-pulsars', `${H}?s=broker-list&big=1`, { ready: async (p) => { await p.getByTestId('broker-pulsar-search').waitFor() }, bar: '[data-testid="broker-pulsar-list"] > header', by: 900, typing: ['qa', 'filter'] })
// REST › 找请求: the popup stays inside the window however long its list, so the list scrolls under the pinned find.
await scene('rest-find', `${H}?s=rest&big=1`, { ready: async (p) => { await p.getByTestId('rest-find-open').click(); await p.getByTestId('rest-find-bar').waitFor() }, bar: '[data-testid="rest-find-bar"]', by: 500, typing: ['or', 'filter'],
  then: async (p) => checked({ popupInWindow: await popupInWindow(p, '[data-testid="rest-find-bar"]') }) })
await scene('client-proto', '/e2e/sticky/proto-harness.html', { ready: async (p) => { await p.getByTestId('client-proto-search').waitFor() }, bar: '[data-testid="client-proto-search"]', by: 500, typing: ['id', 'filter'] })

const name = [...(ONLY ?? []), ...(SIZES ?? []).map((size) => size.join('x'))].join('+')
writeFileSync(join(out, `capture${RUN ? `-${RUN}` : ''}${name ? `-${name}` : ''}.json`), `${JSON.stringify(notes, null, 2)}\n`)
console.log(notes.map((n) => `${n.ok ? 'PASS' : 'FAIL'} ${n.shot} ${n.failed ?? `${n.failedChecks.length ? `[${n.failedChecks.join(',')}] ` : ''}${n.pinned ? 'pinned' : 'not pinned'} ${n.why ?? ''} moved=${n.moved} barTop=${n.barTop} share=${n.share} box=${n.scrolled?.scroller} onTop=${n.scrolled?.onTop} alpha=${n.scrolled?.alpha} cut=${n.scrolled?.cut?.length} wider=${n.scrolled?.pageWider}`}${n.errors?.length ? ` pageErrors=${n.errors.length}` : ''}${n.refused?.length ? ` refused=${n.refused.length}` : ''}${n.missing?.length ? ` missing=${n.missing.join('|')}` : ''}`).join('\n'))
const bad = notes.filter((n) => !n.ok)
console.log(`${notes.length - bad.length} of ${notes.length} passed`)
await browser.close()
if (bad.length > 0) process.exitCode = 1
