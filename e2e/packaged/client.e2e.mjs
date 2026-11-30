// Steps 1 (shell), 2 (Client calls), 4 (u64) and 5 (process scan) in the packaged app, in the real WKWebView.
// run.mjs starts the local servers (fixture/servers.mjs) before this spec and stops them after.
import { installNumbersPackage } from './fixture/fixture-home.mjs'
import { buttonIn, cspViolations, pageVisible, note, pick, psScan, recordCsp, ROOT, route, secrets, serverCalls, shot, sleep, textOf } from './support.mjs'

const { key: KEY, marker: MARKER } = secrets()
const MODULES = ['client', 'broker', 'rest', 'vault', 'settings']
const HASH = { client: '#penguin', broker: '#broker', rest: '#rest', vault: '#vault', settings: '#settings' }
const TREE = 'ul[aria-label="Services and methods"]'
const BAR = '[data-testid="client-url-bar"]'

const moduleShown = () => browser.execute(() => document.querySelector('[data-testid="workbench"]')?.getAttribute('data-module') ?? null)
const chip = () => browser.execute(() => document.querySelector('[data-testid="client-status-chip"]')?.textContent?.trim() ?? '')
const responseText = () => textOf('[aria-label="Response"]')

async function clientLoaded() {
  await browser.waitUntil(async () => /Penguin loaded/.test((await textOf('[data-testid="client-page"] [role="status"]')) ?? ''),
    { timeout: 60_000, timeoutMsg: 'the Client never said it loaded' })
}

/** The viewport the reference shots were taken at (1280 × 800 CSS px): the window's frame adds the title bar. */
async function referenceViewport() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const view = await browser.execute(() => ({ width: innerWidth, height: innerHeight }))
    if (view.width === 1280 && view.height === 800) return
    const rect = await browser.getWindowRect()
    await browser.setWindowRect(null, null, rect.width + 1280 - view.width, rect.height + 800 - view.height)
    await sleep(500)
  }
  throw new Error('could not size the viewport to 1280x800')
}

async function chooseMethod(pkg, service, method) {
  await browser.waitUntil(() => browser.execute((css, p) => [...document.querySelectorAll(`${css} button`)].some((b) => b.innerText.trim().startsWith(p)), TREE, pkg), { timeout: 30_000, timeoutMsg: `package ${pkg} not in the tree` })
  const hasMethod = () => browser.execute((css, m) => [...document.querySelectorAll(`${css} button`)].some((b) => b.innerText.trim() === m), TREE, method)
  if (!(await hasMethod())) {
    await (await buttonIn(TREE, pkg, false)).click()
    await (await pick((css, s) => { const el = document.querySelector(`${css} [title="${s}"]`); return el ? (el.setAttribute('data-e2e-pick', '1'), true) : false }, TREE, service)).click()
  }
  await browser.waitUntil(hasMethod, { timeout: 10_000, timeoutMsg: `${method} not shown` })
  await (await buttonIn(TREE, method)).click()
  await browser.waitUntil(async () => ((await textOf(BAR)) ?? '').includes(`/${service}/${method}`), { timeout: 10_000, timeoutMsg: `${method} not on the tab` })
}

/** The process scan, again every 150 ms (each one recorded) until the call's sidecar is up: it can start after 700 ms. */
async function scanWithSidecar(label, needles) {
  let scan = psScan(label, needles)
  for (let attempt = 0; attempt < 10 && scan.sidecars.length === 0; attempt += 1) {
    await sleep(150)
    scan = psScan(label, needles)
  }
  return scan
}

/** The tab bar's "Cycle protocol" button (⌘E), until the URL bar names `label`. */
// By its label: the workbench tooltip (tooltip.ts) holds a hovered button's title away while it shows, and the pointer
// stays on this button after a click.
async function protocol(label) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const words = ((await textOf(BAR)) ?? '').trim().split(/\s+/)
    if (words[0] === label) return
    await (await pick(() => { const el = document.querySelector('button[aria-label="Cycle protocol"]'); return el ? (el.setAttribute('data-e2e-pick', '1'), true) : false })).click()
    await sleep(500)
  }
  throw new Error(`protocol ${label} not reached`)
}

/** Types an address into the URL bar's own field. */
async function setUrl(text) {
  const field = await $(`${BAR} input[aria-label="URL"]`)
  await field.click()
  await field.clearValue()
  await field.setValue(text)
  await browser.keys('Escape')
  await browser.execute(() => document.activeElement?.blur())
  await browser.waitUntil(async () => (await field.getValue()) === text, { timeout: 5_000, timeoutMsg: 'URL not set' })
}

/** Sets the request body through the editor's own view (one CodeMirror transaction, as typing makes). */
async function setBody(text) {
  const ok = await browser.execute((value) => {
    const content = document.querySelector('[data-testid="client-body-editor"] .cm-content')
    const view = content?.cmTile?.view ?? content?.cmView?.view
    if (!view) return false
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
    return view.state.doc.toString() === value
  }, text)
  if (!ok) throw new Error('could not reach the body editor')
}

const send = async () => (await buttonIn(BAR, 'Send')).click()
async function settled(timeout = 30_000) {
  await browser.waitUntil(async () => { const now = await chip(); return now !== '' && !/Sending/i.test(now) }, { timeout, timeoutMsg: 'the call never settled' })
  return chip()
}

describe('packaged app: shell', () => {
  // The app runs behind other windows; a covered window must still be a visible page (support.mjs pageVisible).
  beforeEach(async () => { await pageVisible() })
  before(async () => {
    await clientLoaded()
    await pageVisible()
    await recordCsp()
    await referenceViewport()
  })

  it('a rail entry, clicked, opens its module', async () => {
    const results = {}
    for (const module of ['rest', 'broker', 'client']) {
      await browser.execute(() => {
        window.__e2eClick = null
        document.addEventListener('click', (event) => { setTimeout(() => { window.__e2eClick = { defaultPrevented: event.defaultPrevented } }, 0) }, { capture: true, once: true })
      })
      await (await $(`[data-testid="app-sidebar"] a[href="${HASH[module]}"]`)).click()
      await sleep(1500)
      results[module] = { shown: await moduleShown(), hash: await browser.execute(() => location.hash), click: await browser.execute(() => window.__e2eClick), href: await browser.execute(() => location.href) }
    }
    note('rail-click', { results })
    for (const module of ['rest', 'broker', 'client']) expect(results[module].shown).toBe(module)
  })

  it('every module opens (routed by its hash) and renders, with no crash page', async () => {
    const seen = {}
    for (const module of MODULES) {
      await route(HASH[module])
      await browser.waitUntil(async () => (await moduleShown()) === module, { timeout: 15_000, timeoutMsg: `${module} did not open` })
      await sleep(1500)
      seen[module] = await browser.execute(() => ({
        hash: location.hash,
        crash: !!document.querySelector('[data-testid="crash-page"]'),
        text: (document.querySelector('[data-testid="module-content"]')?.innerText ?? '').replace(/\s+/g, ' ').slice(0, 160),
      }))
      await shot(`shell-${module}`)
    }
    note('shell-modules', { seen })
    for (const module of MODULES) {
      expect(seen[module].crash).toBe(false)
      expect(seen[module].text.length).toBeGreaterThan(0)
    }
  })

  it('Vault: the native Vault / Argo CD / Jenkins module, with no embedded web page', async () => {
    await route('#vault')
    await browser.waitUntil(async () => (await moduleShown()) === 'vault')
    await (await $('[data-testid="ops-top-bar"]')).waitForExist({ timeout: 10_000 })
    const shown = await browser.execute(() => ({
      systems: [...document.querySelectorAll('[data-testid^="ops-system-"]')].map((tab) => tab.textContent),
      frames: document.querySelectorAll('iframe, webview').length,
    }))
    // The inline webview command is gone with the old Vault: asking for it is refused.
    const inline = await browser.executeAsync((done) => { window.__TAURI_INTERNALS__.invoke('inline_webview_list').then(() => done('answered'), () => done('refused')) })
    note('vault-native', { ...shown, inline })
    expect(shown.systems).toEqual(['Vault', 'Argo CD', 'Jenkins'])
    expect(shown.frames).toBe(0)
    expect(inline).toBe('refused')
  })
})

describe('packaged app: Client', () => {
  // The app runs behind other windows; a covered window must still be a visible page (support.mjs pageVisible).
  beforeEach(async () => { await pageVisible() })
  before(async () => {
    await route('#penguin')
    await clientLoaded()
    await referenceViewport()
    await browser.execute(() => document.activeElement?.blur())
    await sleep(1000)
  })

  it('empty gRPC-Web and native gRPC tabs (references empty-grpc-web, empty-grpc)', async () => {
    await shot('client-empty-grpc-web')
    await protocol('GRPC')
    await browser.execute(() => document.activeElement?.blur())
    await sleep(800)
    await shot('client-empty-grpc')
    await protocol('GRPC-WEB')
    await browser.execute(() => document.activeElement?.blur())
  })

  it('gRPC-Web call through Penguin\'s proxy to the local gRPC-Web endpoint', async () => {
    const before = serverCalls().length
    try {
      await chooseMethod('demo-grpc-web', 'demo.Auth', 'SendSmsCode')
    } catch (error) {
      // What the tree showed, and whether the package route answers a module, for the report.
      note('grpc-web-tree', {
        tree: ((await textOf(TREE)) ?? '').slice(0, 600),
        routeImport: await browser.executeAsync((done) => { import('/__penguin-package/grpc-web/%40snsoft/demo-grpc-web.js?load=probe').then((m) => done({ ok: true, exports: Object.keys(m).slice(0, 20) }), (e) => done({ ok: false, error: String(e) })) }),
      })
      throw error
    }
    await setBody(JSON.stringify({ phone: MARKER, countryCode: 'MY', channel: 'SMS', retry: 2 }, null, 2))
    await send()
    await sleep(600)
    const scan = psScan('grpc-web call', { marker: MARKER })
    const outcome = await settled()
    await browser.execute(() => document.activeElement?.blur())
    await sleep(500)
    await shot('client-grpc-web-response')
    const text = (await responseText()) ?? ''
    const calls = serverCalls().slice(before).filter((call) => call.server === 'grpc-web')
    note('grpc-web-call', { chip: outcome, responseExcerpt: text.slice(0, 500), serverCalls: calls, csp: await cspViolations() })
    expect(scan.hits.marker).toEqual({ argv: 0, env: 0 })
    expect(outcome).toMatch(/^OK/)
    expect(calls.length).toBe(1)
    expect(calls[0].path).toBe('/demo/demo.Auth/SendSmsCode')
    expect(Buffer.from(calls[0].bodyHex, 'hex').toString('latin1')).toContain(MARKER)
    // Penguin's proxy (Rust reqwest) made the request, not the WebView: a WebView fetch would carry an Origin.
    expect(calls[0].headers.origin).toBeUndefined()
    expect(text).toContain('"sent": true')
  })

  it('a real native gRPC unary call', async () => {
    await route('#penguin')
    await protocol('GRPC')
    await chooseMethod('demo-grpc', 'demo.Auth', 'SendSmsCode')
    // A gRPC tab's {{ URL }} is the web address in the Client; the native address is {{ GRPC_URL }}.
    await setUrl('{{ GRPC_URL }}')
    await setBody(JSON.stringify({ phone: MARKER, countryCode: 'MY', channel: 'SMS', retry: 2 }, null, 2))
    const before = serverCalls().length
    await send()
    await sleep(700)
    const scan = await scanWithSidecar('native gRPC call (unsigned)', { marker: MARKER })
    const outcome = await settled()
    await browser.execute(() => document.activeElement?.blur())
    await sleep(500)
    await shot('client-grpc-response')
    const calls = serverCalls().slice(before).filter((call) => call.server === 'grpc')
    const text = (await responseText()) ?? ''
    note('grpc-native-call', { chip: outcome, responseExcerpt: text.slice(0, 400), serverCalls: calls })
    expect(outcome).toMatch(/^OK/)
    expect(text).toContain('"sent": true')
    expect(calls.length).toBe(1)
    expect(Buffer.from(calls[0].bodyHex, 'hex').toString('latin1')).toContain(MARKER)
    expect(calls[0].verify).toBeNull()
    expect(scan.sidecars.length).toBeGreaterThan(0)
    expect(scan.hits.marker).toEqual({ argv: 0, env: 0 })
  })

  it('native gRPC with HMAC signing: key saved through the dialog into the run\'s keychain, the server verifies the SPEC signature', async () => {
    await (await $('[role="switch"][aria-label="Sign this request with HMAC"]')).click()
    const dialog = '[role="dialog"][aria-label="Request signing"]'
    await browser.waitUntil(() => browser.execute((css) => !!document.querySelector(css), dialog), { timeout: 10_000, timeoutMsg: `no signing dialog: switch ${JSON.stringify(await browser.execute(() => document.querySelector('[role="switch"][aria-label="Sign this request with HMAC"]')?.outerHTML?.slice(0, 200)))}` })
    note('client-signing-dialog', await browser.execute((css) => ({ hidden: document.hidden, text: document.querySelector(css)?.innerText.slice(0, 600) ?? null }), dialog))
    await (await $(`${dialog} input[aria-label="Service name"]`)).setValue('admin')
    await (await $(`${dialog} input[aria-label="Secret key"]`)).setValue(KEY)
    await (await buttonIn(dialog, 'Save and turn on')).click()
    await browser.waitUntil(() => browser.execute(() => document.querySelector('[role="switch"][aria-label="Sign this request with HMAC"]')?.getAttribute('aria-checked') === 'true'), { timeout: 15_000, timeoutMsg: 'signing did not turn on' })
    // The key never comes back into the page once saved.
    const keyInPage = await browser.execute((key) => document.documentElement.outerHTML.includes(key), KEY)

    const before = serverCalls().length
    await send()
    await sleep(700)
    const scan = await scanWithSidecar('native gRPC call (signed)', { key: KEY, marker: MARKER })
    const outcome = await settled()
    const signing = await textOf('[data-testid="client-signing-state"]')
    await browser.execute(() => document.activeElement?.blur())
    await sleep(500)
    await shot('client-signed-response')
    const calls = serverCalls().slice(before).filter((call) => call.server === 'grpc')
    note('grpc-native-signed-call', { chip: outcome, signing, keyInPage, serverCalls: calls })
    expect(outcome).toMatch(/^OK/)
    expect(signing).toBe('Signed')
    expect(keyInPage).toBe(false)
    expect(calls.length).toBe(1)
    expect(calls[0].headerNames).toEqual(expect.arrayContaining(['x-hmac-signature', 'x-hmac-timestamp', 'x-requester-id']))
    expect(calls[0].verify).toEqual({ ok: true, requesterId: 'admin' })
    expect(scan.sidecars.length).toBeGreaterThan(0)
    expect(scan.hits.key).toEqual({ argv: 0, env: 0 })
    expect(scan.hits.marker).toEqual({ argv: 0, env: 0 })
  })

  it('u64 max and i64 min from a native gRPC response are shown exactly', async () => {
    installNumbersPackage(ROOT)
    // The package list is read at start: a reload shows a package added on disk (the tab is kept).
    await browser.execute(() => location.reload())
    await clientLoaded()
    await recordCsp()
    await chooseMethod('e2e-numbers-grpc', 'e2enum.Numbers', 'Max')
    await setBody('{}')
    await send()
    const outcome = await settled()
    const text = (await responseText()) ?? ''
    await browser.execute(() => document.activeElement?.blur())
    await sleep(500)
    await shot('client-u64')
    note('u64', { chip: outcome, responseExcerpt: text.slice(0, 500), serverCalls: serverCalls().filter((call) => call.method === 'Max') })
    expect(outcome).toMatch(/^OK/)
    expect(text).toContain('"value": "18446744073709551615"')
    expect(text).toContain('"smallest": "-9223372036854775808"')
    expect(text).not.toContain('18446744073709552000')
  })

  it('the page reported no Content-Security-Policy violation', async () => {
    const violations = await cspViolations()
    note('csp-violations-client', { violations })
    expect(violations).toEqual([])
  })
})
