// The new look's real pages (ui-premium build plan S1), in headless Playwright WebKit (the engine of the app's
// WKWebView, as the design mocks were shot), from e2e/final-design-harness.html with made-up data
// (e2e/premium-fixture.ts; Settings pages and REST answered by the sticky harness's fixtures through a bridge tab, as
// e2e/sticky-screenshots.mjs does). No app window, no network: anything not served by the dev server, data: or blob: is
// refused and listed. The macOS window frame is drawn around each picture from src-tauri/tauri.conf.json (standard
// title bar: a 32 pt bar composed above; overlay: the three lights laid over the page), never by the app.
// Run with a dev server up (ui-premium/tools/shoot-real.sh does it):
//   node e2e/premium-shots.mjs <baseUrl> <shotsDir>
// Env: SET=before (the old frame: no layout, files in <shotsDir>/before/); ONLY=page,page; LAYOUTS=tako,avren;
// THEMES=light,dark,penguin; SIZES=1512x949,1280x800,980x600. Files <dir>/<page>-<theme>-<w>.png, facts per shot in
// <dir>/notes-real.json (merged with an earlier run's). A shot with a page error, a refused request, a command no fixture
// answers, or a marker that never came: exit code 1 (the picture is still written).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { webkit } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1493'
const root = process.argv[3] ?? '/Volumes/SSD/penguin-platform-work/ui-premium/build/shots'
const BEFORE = process.env.SET === 'before'
const list = (name, fallback) => process.env[name]?.split(',').filter(Boolean) ?? fallback
const ONLY = process.env.ONLY?.split(',').filter(Boolean)
const LAYOUTS = BEFORE ? [null] : list('LAYOUTS', ['tako', 'avren'])
const THEMES = list('THEMES', ['light', 'dark', 'penguin'])
const SIZES = list('SIZES', ['1512x949', '1280x800', '980x600']).map((size) => size.split('x').map(Number))

const H = '/e2e/final-design-harness.html'
const STICKY = '/e2e/sticky/harness.html'
const OPS = (state) => `${H}?backend=ops&data=premium&vault=${state}&module=vault&system=vault&site=SA&env=QAT`
// Another Ops tool at SA · QAT (S5: the Ops frame on every tool).
const TOOL = (system) => `${H}?backend=ops&data=premium&vault=data&module=vault&system=${system}&site=SA&env=QAT`
const LONG = ['payments', 'settlement', 'reconciliation', 'workers', 'payment-gateway-settlement-reconciliation-worker-uat-lane-e']
const JSON_READY = '[data-testid="vault-json"]'
const CONFIRM_READY = '[data-testid="ai-confirm-allow"]:enabled'
// 连接与凭据: the platform's card has read its /me (the sticky stand-in answers after a moment), so it is in the shot (S7).
const PLATFORM_READ = ['[data-testid="creds-platform-read"]']
// `open`: the Vault rows clicked in order (folders, then the secret); `ready`: the state's own marker; `bridge`: the sticky
// harness page that answers the page's commands; `wide`: shot at every size (else 1280 only).
const PAGES = {
  'vault-data': { url: OPS('data'), open: ['admin', 'uat'], ready: JSON_READY, wide: true },
  'vault-empty': { url: OPS('empty'), open: ['admin'], ready: '[data-testid="vault-pick"]', wide: true },
  'vault-error': { url: OPS('error'), open: ['admin', 'uat'], ready: '[data-testid="ops-problem"][data-code="TIMEOUT"]', wide: true },
  'vault-long': { url: OPS('long'), open: LONG, ready: JSON_READY, wide: true },
  connections: { url: `${H}?backend=ops&data=start&module=settings&route=settings/connections`, bridge: `${STICKY}?s=connections&plat=ok&route=full`, ready: '[data-testid="creds-places"]', wait: PLATFORM_READ, wide: true },
  // S7: the same page scrolled to the places (the scene pinned at the top, site heads, env rows with their dots).
  'connections-places': { url: `${H}?backend=ops&data=start&module=settings&route=settings/connections`, bridge: `${STICKY}?s=connections&plat=ok&route=full`, ready: '[data-testid="creds-grid"]', wait: PLATFORM_READ, reveal: '[data-testid="creds-grid"]', wide: true },
  'confirm-vault-create-platform': { url: `${OPS('data')}&confirm=fx:vault-create-platform`, confirm: true, open: ['admin', 'uat'], ready: CONFIRM_READY, wide: true },
  'confirm-values': { url: `${OPS('data')}&confirm=values`, confirm: true, open: ['admin', 'uat'], ready: CONFIRM_READY, wide: true },
  // S8: 小心 + 注意 + 提示 lines and look B's cards (a Pulsar send), and the wide vault_patch layout (two secrets side by side).
  'confirm-danger': { url: `${OPS('data')}&confirm=fx:pulsar-send`, confirm: true, open: ['admin', 'uat'], ready: CONFIRM_READY, wide: true },
  'confirm-patch': { url: `${OPS('data')}&confirm=fx:vault-patch-two`, confirm: true, open: ['admin', 'uat'], ready: CONFIRM_READY, wide: true },
  client: { url: `${H}?backend=client&data=premium&module=client`, ready: '[data-testid="client-page"]' },
  // S5: the Ops frame on each other tool (both layouts, every size), and Ops left for the Client (the sites column and the
  // status bar's Ops facts must go with it: `then` clicks the rail and waits for the Client).
  'ops-argocd': { url: TOOL('argocd'), ready: '[data-testid="argo-list"]', wide: true },
  'ops-jenkins': { url: TOOL('jenkins'), ready: '[data-testid="jenkins-list"]', wide: true },
  'ops-grafana': { url: TOOL('grafana'), ready: '[data-testid="grafana-pane"]', wide: true },
  'ops-sls': { url: TOOL('sls'), ready: '[data-testid="sls-pane"]', wide: true },
  'ops-then-client': { url: `${H}?backend=client&data=premium&vault=data&module=vault&system=vault&site=SA&env=QAT`, open: ['admin', 'uat'], then: { click: '[data-testid="app-sidebar"] a[href="#penguin"]', ready: '[data-testid="client-page"]' }, ready: '[data-testid="client-page"]', wide: true },
  broker: { url: `${H}?backend=broker&data=premium&module=broker`, ready: '[data-testid="broker-pulsar-counts"], [data-testid="broker-pulsars-none"], [data-testid="broker-page-actions"]' },
  rest: { url: `${H}?backend=ops&data=start&module=rest`, bridge: `${STICKY}?s=rest`, ready: '[data-testid="rest-page"]' },
  'settings-appearance': { url: `${H}?backend=ops&data=start&module=settings&route=settings/appearance`, bridge: `${STICKY}?s=appearance`, ready: '[data-testid="settings-appearance"]' },
  // 设置 → 外观 → 布局, scrolled to the layout cards (`reveal`), at every size.
  'settings-layout': { url: `${H}?backend=ops&data=start&module=settings&route=settings/appearance`, bridge: `${STICKY}?s=appearance`, ready: '[data-testid="settings-layout"]', reveal: '[data-testid="settings-layout"]', wide: true },
}

// The window frame as the app ships it.
const WINDOW = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8')).app.windows[0]
const OVERLAY = WINDOW.titleBarStyle === 'Overlay'
const BAR = OVERLAY ? 0 : 32
// Light centres in pt (measured from the owner's screenshot, ±1 pt; Tauri's trafficLightPosition is the first light's
// top-left inset when set).
const LIGHT = 14
const at = WINDOW.trafficLightPosition
const LIGHTS = [0, 1, 2].map((i) => ({ x: (at ? at.x + LIGHT / 2 : 14) + i * 23, y: at ? at.y + LIGHT / 2 : 16 }))
const LIGHT_COLOURS = ['#FF5F57', '#FEBC2E', '#28C840']
const lightsHtml = () => LIGHTS.map((c, i) => `<i style="position:absolute;left:${c.x - LIGHT / 2}px;top:${c.y - LIGHT / 2}px;width:${LIGHT}px;height:${LIGHT}px;border-radius:50%;background:${LIGHT_COLOURS[i]};box-shadow:inset 0 0 0 0.5px rgb(0 0 0 / 18%)"></i>`).join('')

// Before the page's scripts: with `bridge`, what the page asks (but its own app storage and plugins) is answered by the
// sticky harness tab first, else by the page's own backend. (The harness lists every command nothing answers.)
function wire(bridge) {
  window.__missingCmds = []
  let inner
  Object.defineProperty(window, '__TAURI_INTERNALS__', {
    configurable: true, enumerable: true, get: () => inner,
    set: (value) => {
      if (!value || typeof value.invoke !== 'function') { inner = value; return }
      const was = value.invoke.bind(value)
      inner = { ...value, invoke: async (cmd, args, options) => {
        if (bridge && !cmd.startsWith('db_') && !cmd.startsWith('plugin:')) {
          const said = await window.__premiumBridge(cmd, args ?? {})
          if (said.ok) return said.value
          if (!said.missing) throw said.error
        }
        return was(cmd, args, options)
      } }
    },
  })
}

// What the shot shows, measured in the page (RULES.md numbers, the mascot rule, fits, the popup).
function facts() {
  const shown = (el) => el.getClientRects().length > 0 && !el.closest('[hidden], [aria-hidden="true"][inert]')
  const one = (id) => [...document.querySelectorAll(`[data-testid="${id}"]`)].find(shown) ?? null
  const size = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 } }
  const measured = {}
  const missingIds = []
  for (const id of ['shell-rail', 'shell-sites', 'shell-sidebar', 'shell-status-bar', 'module-content', 'page-title', 'vault-list', 'app-icon', 'app-sidebar', 'ops-top-bar']) {
    const el = one(id)
    if (el) measured[id] = size(el); else missingIds.push(id)
  }
  const title = one('page-title')
  if (title) { const s = getComputedStyle(title); measured.titleFont = `${s.fontSize}/${s.fontWeight}` }
  const row = [...document.querySelectorAll('[data-testid="vault-list"] [data-testid$="-row"]')].find(shown)
  if (row) measured.listRowHeight = Math.round(row.getBoundingClientRect().height * 10) / 10
  if (row) measured.listRowFont = getComputedStyle(row).fontSize
  // What holds the focus, and the open row's outline: a ring on a row nobody tabbed to is a bug (S6).
  const active = document.activeElement
  measured.focused = active && active !== document.body ? (active.getAttribute('data-testid') ?? active.tagName.toLowerCase()) : null
  const current = document.querySelector('[data-testid="vault-list"] [aria-current="true"]')
  if (current) { const s = getComputedStyle(current); measured.currentRowLook = `${s.outlineStyle} ${s.outlineWidth} / ${s.boxShadow} / ${s.borderWidth}` }
  // The frame's own rows (RULES.md: rail items 56, sidebar and site rows 30).
  const railTile = [...document.querySelectorAll('[data-testid="shell-rail"] nav a')].find(shown)
  if (railTile) measured.railTileHeight = Math.round(railTile.getBoundingClientRect().height * 10) / 10
  const sideRow = [...document.querySelectorAll('[data-testid="shell-sidebar"] nav a')].find(shown)
  if (sideRow) measured.sidebarRowHeight = Math.round(sideRow.getBoundingClientRect().height * 10) / 10
  const siteRow = [...document.querySelectorAll('[data-testid="sites-env"]')].find(shown)
  if (siteRow) Object.assign(measured, { siteRowHeight: Math.round(siteRow.getBoundingClientRect().height * 10) / 10, siteRowFont: getComputedStyle(siteRow).fontSize })
  // Settings' menu as the frame's second column (S7): its width, row height, title, and the grey block under the current item.
  const settingsNav = one('settings-nav')
  if (settingsNav) {
    measured.settingsNavWidth = Math.round(settingsNav.getBoundingClientRect().width * 10) / 10
    const item = settingsNav.querySelector('a[aria-current="page"]')
    if (item) measured.settingsNavRow = Math.round(item.getBoundingClientRect().height * 10) / 10
    const head = settingsNav.querySelector('h2')
    if (head) { const s = getComputedStyle(head); measured.settingsNavTitle = `${s.fontSize}/${s.fontWeight}` }
    const mark = one('settings-nav-mark')
    measured.settingsNavMark = mark ? getComputedStyle(mark).backgroundColor : null
    if (item && mark) measured.settingsNavMarkOnItem = Math.abs(mark.getBoundingClientRect().top - item.getBoundingClientRect().top) < 1
  }
  // 连接与凭据 scrolled (S7): the pinned scene's bottom and the pinned places head's top must meet (no gap showing rows).
  const scene = one('creds-scene')
  const placesHead = document.querySelector('[data-testid="creds-places"] header.pg-creds-pin')
  if (scene && placesHead) Object.assign(measured, { credsSceneBottom: Math.round(scene.getBoundingClientRect().bottom), credsHeadTop: Math.round(placesHead.getBoundingClientRect().top), credsSceneVar: scene.parentElement?.style.getPropertyValue('--pg-creds-scene') ?? null, credsSceneStuck: scene.hasAttribute('data-stuck') })
  const frame = document.querySelector('.pg-workbench') ?? document.body
  measured.bodyFont = getComputedStyle(frame).fontSize
  // Mascots: <img src> and SVG <image href> from the mascot folders or the penguin picture (allowed: the app icon and
  // one in an empty state).
  const pictures = [...document.querySelectorAll('img[src], image')].filter(shown).map((el) => ({ el, src: el.getAttribute('src') ?? el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? '' }))
  const mascots = pictures.filter(({ src }) => /\/(mascot|mascots|nav)\/|penguin\.(png|svg)/.test(src)).map(({ el, src }) => {
    let empty = !!el.closest('[data-pg-empty], [data-testid="vault-pick"], [data-testid$="-empty"]')
    for (let up = el.parentElement, n = 0; !empty && up && n < 5; up = up.parentElement, n++) empty = !!up.querySelector('[data-testid="empty-steps"]')
    return { src, near: el.closest('[data-testid]')?.getAttribute('data-testid') ?? null, appIcon: !!el.closest('[data-testid="app-icon"]'), empty }
  })
  const others = mascots.filter((m) => !m.appIcon)
  const mascotOk = mascots.filter((m) => m.appIcon).length <= 1 && others.length <= 1 && others.every((m) => m.empty)
  const popupEl = [...document.querySelectorAll('[aria-modal="true"]')].pop()
  const popup = popupEl?.getBoundingClientRect()
  // The popup's look (S8): radius, shadow, title type, pictures inside it, the scrim's colour.
  if (popupEl) {
    const s = getComputedStyle(popupEl)
    const head = popupEl.querySelector('h2, h3')
    Object.assign(measured, { popupRadius: s.borderTopLeftRadius, popupShadow: s.boxShadow !== 'none', popupWidth: Math.round(popup.width), popupPictures: popupEl.querySelectorAll('img, image').length, popupTitle: head ? `${getComputedStyle(head).fontSize}/${getComputedStyle(head).fontWeight}` : null, popupScrim: popupEl.previousElementSibling ? getComputedStyle(popupEl.previousElementSibling).backgroundColor : null })
  }
  const buttons = [...document.querySelectorAll('[data-testid="ai-confirm-reject"], [data-testid="ai-confirm-allow"]')]
  return {
    fits: document.documentElement.scrollWidth <= innerWidth,
    popupClipped: popup ? popup.bottom > innerHeight || popup.top < 0 : null,
    buttonsInWindow: buttons.length ? buttons.every((b) => { const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth }) : null,
    measured, missingIds, mascotCount: mascots.length, mascotOk, mascots,
    // 设置 → 外观 → 布局: which layout card is chosen (must match `?layout=`), and the frame's own layout once S4 draws it.
    // The Ops frame (S5): where the tools are drawn, what the status bar's start says, whether the sites column has rows.
    opsTools: document.querySelector('[data-testid="shell-tools"] [role="tablist"]') ? 'sidebar' : [...document.querySelectorAll('[data-testid="ops-top-bar"] [role="tablist"]')].some(shown) ? 'header' : null,
    statusStart: document.querySelector('[data-testid="status-start"]')?.textContent ?? null,
    sitesRows: document.querySelectorAll('[data-testid="shell-sites"] [data-testid="sites-env"]').length,
    layoutChecked: document.querySelector('[data-testid^="layout-"][aria-checked="true"]')?.getAttribute('data-testid')?.slice(7) ?? null,
    frameLayout: frame.getAttribute('data-layout'),
  }
}

/** Clicks the Vault row named `name` (a folder or a secret) once it is there; a script click, so a popup over the page
 *  does not stop it. */
async function openRow(page, name) {
  // A long name is drawn cut in its middle: its whole name is the MiddleCut's data-text.
  const find = (n) => [...document.querySelectorAll('[data-testid="vault-folder-row"], [data-testid="vault-lane-row"], [data-testid="vault-secret-row"]')]
    .find((el) => { const text = el.querySelector('[data-text]')?.getAttribute('data-text') ?? el.textContent.trim(); return text === n || text === `${n}/` })
  await page.waitForFunction(`(${find})(${JSON.stringify(name)}) !== undefined`, undefined, { timeout: 20_000 })
  // Under a confirm popup the scrim takes the mouse: a script click reaches the row there (S8).
  if (await page.locator('[aria-modal="true"]').count()) { await page.evaluate(`(${find})(${JSON.stringify(name)}).click()`); return }
  // A real mouse click, as the owner does: a script's click() lets the row keep a keyboard focus ring (S6).
  const box = await page.evaluate(`(() => { const r = (${find})(${JSON.stringify(name)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  await page.mouse.click(box.x, box.y)
}

/** Every finite animation finished (at most 4 s), then 200 ms. */
async function settle(page) {
  await page.evaluate(() => Promise.race([
    Promise.all(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity && a.playState !== 'finished').map((a) => a.finished.catch(() => null))),
    new Promise((resolve) => setTimeout(resolve, 4000)),
  ]))
  await page.waitForTimeout(200)
}

const browser = await webkit.launch({ headless: true })
const composer = await (await browser.newContext({ deviceScaleFactor: 2 })).newPage()
const dir = BEFORE ? join(root, 'before') : root
mkdirSync(dir, { recursive: true })
const notesFile = join(dir, 'notes-real.json')
const notes = existsSync(notesFile) ? JSON.parse(readFileSync(notesFile, 'utf8')) : {}
let bad = 0

for (const [name, spec] of Object.entries(PAGES)) {
  if (ONLY && !ONLY.includes(name)) continue
  let server = null
  if (spec.bridge) {
    server = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage()
    await server.goto(`${base}${spec.bridge}`)
    await server.getByTestId('workbench').waitFor()
    await server.waitForTimeout(1500)
  }
  for (const layout of LAYOUTS) for (const theme of THEMES) for (const [width, height] of SIZES) {
    if (!spec.wide && width !== 1280) continue
    const file = `${name}-${theme}-${width}.png`
    const out = layout ? join(dir, layout) : dir
    mkdirSync(out, { recursive: true })
    const context = await browser.newContext({ viewport: { width, height: height - BAR }, deviceScaleFactor: 2, colorScheme: theme === 'dark' ? 'dark' : 'light', locale: 'zh-CN', timezoneId: 'Asia/Shanghai' })
    const page = await context.newPage()
    page.setDefaultTimeout(20_000)
    const errors = []
    const refused = []
    page.on('pageerror', (error) => errors.push(error.message.slice(0, 240)))
    // Where a page error came from (stack, console errors): facts only, not in the pass/fail list.
    const stacks = []
    page.on('pageerror', (error) => stacks.push(String(error.stack ?? '').slice(0, 1500)))
    page.on('console', (message) => { if (message.type() === 'error') stacks.push(message.text().slice(0, 1500)) })
    await page.route((to) => !to.href.startsWith(base) && to.protocol !== 'data:' && to.protocol !== 'blob:', (route) => { refused.push(route.request().url().slice(0, 160)); return route.abort() })
    await page.addInitScript(wire, !!server)
    if (server) {
      await page.exposeFunction('__premiumBridge', (cmd, args) => server.evaluate(async ([c, a]) => {
        try { return { ok: true, value: await window.__TAURI_INTERNALS__.invoke(c, a) } }
        catch (error) { return error instanceof Error ? { ok: false, missing: error.message.includes('no stand-in'), error: error.message } : { ok: false, missing: false, error } }
      }, [cmd, args]))
    }
    const note = { page: name, layout, theme, width, height, file: layout ? `${layout}/${file}` : file, window: OVERLAY ? 'overlay' : 'standard' }
    try {
      await page.goto(`${base}${spec.url}&theme=${theme}${layout ? `&layout=${layout}` : ''}`)
      if (spec.confirm) await page.locator('[data-testid="ai-confirm"]').waitFor()
      for (const row of spec.open ?? []) await openRow(page, row)
      if (spec.then) { await page.locator(JSON_READY).waitFor(); await page.locator(spec.then.click).first().click(); await page.locator(spec.then.ready).first().waitFor() }
      if (spec.confirm) await page.locator(JSON_READY).waitFor({ state: 'attached' })
      await page.locator(spec.ready).first().waitFor()
      for (const more of spec.wait ?? []) await page.locator(more).first().waitFor()
      if (spec.reveal) await page.locator(spec.reveal).first().evaluate((el) => el.scrollIntoView({ block: 'center' }))
      // The pointer off every row before the shot: a hovered row's grey reads as a selection (REVIEW-1 #7).
      await page.mouse.move(1, 1)
      await settle(page)
      // The error is shot as it arrived, not while a read runs again.
      if (name === 'vault-error') note.working = await page.evaluate(() => document.querySelector('[data-testid="ops-problem"]')?.closest('[data-state]')?.getAttribute('data-state') === 'working')
      Object.assign(note, await page.evaluate(facts))
    } catch (error) {
      note.error = String(error.message ?? error).split('\n')[0].slice(0, 300)
      note.errorLog = String(error.message ?? error).slice(0, 2000)
    }
    const shot = await page.screenshot()
    note.missingCmds = [...new Set(await page.evaluate(() => window.__missingCmds ?? []).catch(() => []))]
    note.errors = errors
    if (stacks.length) note.stacks = stacks
    note.refused = refused
    note.ok = !note.error && !errors.length && !refused.length && !note.missingCmds.length && note.working !== true
    if (!note.ok) bad++
    await context.close()
    // The frame: a standard title bar composed above the page, or the lights over it (overlay).
    const dark = theme === 'dark'
    await composer.setViewportSize({ width, height })
    await composer.setContent(`<!doctype html><html><body style="margin:0;width:${width}px;height:${height}px;overflow:hidden;position:relative;background:${dark ? '#1E1E1E' : '#FFFFFF'}">${
      OVERLAY ? '' : `<div style="position:absolute;left:0;top:0;right:0;height:${BAR}px;background:${dark ? '#2B2B2D' : '#EDEBED'};border-bottom:1px solid ${dark ? '#000' : '#D6D4D6'};box-sizing:border-box;font:600 13px -apple-system,'PingFang SC',sans-serif;color:${dark ? '#DCDCDC' : '#4B4B4B'};display:flex;align-items:center;justify-content:center">Penguin</div>`
    }<img src="data:image/png;base64,${shot.toString('base64')}" style="position:absolute;left:0;top:${BAR}px;width:${width}px;height:${height - BAR}px">${lightsHtml()}</body></html>`)
    await composer.waitForFunction(() => [...document.images].every((img) => img.complete))
    await composer.screenshot({ path: join(out, file) })
    notes[note.file] = note
    console.log(`${note.ok ? 'ok ' : 'BAD'} ${note.file}${note.error ? ` — ${note.error}` : ''}${note.missingCmds.length ? ` missing: ${note.missingCmds.join(',')}` : ''}${errors.length ? ` errors: ${errors.join(' | ')}` : ''}${refused.length ? ` refused: ${refused.join(',')}` : ''}`)
  }
  if (server) await server.context().close()
}

await browser.close()
writeFileSync(notesFile, `${JSON.stringify(notes, null, 2)}\n`)
console.log(`${bad} bad shot(s); facts in ${notesFile}`)
process.exit(bad ? 1 : 0)
