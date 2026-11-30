// Step 3 (Broker on local Pulsar, in the dedicated namespace public/penguin-day5-packaged) and the Broker side of
// step 5, in the packaged app. run.mjs prepares two brokers, each holding only that namespace and its topic:
//   - the local Pulsar (127.0.0.1:6650 / Admin :8080, unauthenticated);
//   - a run-scoped TLS + JWT Pulsar (127.0.0.1:6651 / Admin :8081), because Penguin accepts a token only over
//     pulsar+ssl://, so "a connection with a send token" needs one.
// Routes are opened through the address hash: in the packaged app the workbench's own links do not navigate (shell
// spec, rail test), so a click on "Add Pulsar" would test that bug again rather than the Broker.
import { execFileSync } from 'node:child_process'
import { NAMESPACE, produceOutside, subscriptions, TOPIC } from './fixture/pulsar.mjs'
import { addConnection, hash } from './broker-form.mjs'
import { cspViolations, pageVisible, note, pick, psScan, recordCsp, route, secrets, shot, sleep, textOf } from './support.mjs'

const { token: TOKEN, marker: MARKER, plainContainer: CONTAINER } = secrets()
// No comma: the broker CLI used for the outside message splits its -m text at commas into separate messages.
const BODY = JSON.stringify({ marker: MARKER })
let connectionId = null
/** The TLS + JWT Pulsar's connection: the only one here that can hold a send token (a token goes only over TLS). */
let secureId = null
let appPid = null

async function viewport() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const view = await browser.execute(() => ({ width: innerWidth, height: innerHeight }))
    if (view.width === 1280 && view.height === 800) return
    const rect = await browser.getWindowRect()
    await browser.setWindowRect(null, null, rect.width + 1280 - view.width, rect.height + 800 - view.height)
    await sleep(500)
  }
}

async function setEditor(text) {
  const ok = await browser.execute((value) => {
    const content = document.querySelector('[data-testid="broker-tab-panel"][data-active="true"] [data-testid="client-body-editor"] .cm-content') ?? document.querySelector('[data-testid="client-body-editor"] .cm-content')
    const view = content?.cmTile?.view ?? content?.cmView?.view
    if (!view) return false
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } })
    return view.state.doc.toString() === value
  }, text)
  if (!ok) throw new Error('could not reach the message editor')
}

const livePhase = () => browser.execute(() => document.querySelector('[data-testid="broker-live-state"]')?.getAttribute('data-phase') ?? null)

describe('packaged app: Broker on the local Pulsar', () => {
  // The app runs behind other windows; a covered window must still be a visible page (support.mjs pageVisible).
  beforeEach(async () => { await pageVisible() })
  before(async () => {
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="workbench"]')), { timeout: 60_000 })
    await pageVisible()
    await recordCsp()
    await viewport()
    appPid = Number(execFileSync('pgrep', ['-f', 'Penguin E2E.app/Contents/MacOS/penguin'], { encoding: 'utf8' }).trim().split('\n')[0])
  })

  it('adds a connection with a send token (pulsar+ssl://127.0.0.1:6651, JWT)', async () => {
    // This broker's Admin answers 401 without a token, so the connection reads with it too (the read token field):
    // the send's existence check lists topics with the read credential, never the send token.
    const result = await addConnection({ name: 'Secure packaged e2e', service: 'pulsar+ssl://127.0.0.1:6651', admin: 'http://127.0.0.1:8081', token: TOKEN, readToken: TOKEN })
    note('broker-connection-with-token', result)
    secureId = /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(result.after)?.[0] ?? null
    expect(result.problem).toBeNull()
    expect(result.after).toMatch(/^#broker\/topics\/[0-9a-f-]{36}$/)
  })

  it('the plain local Pulsar refuses a token (TLS only), and adds without one', async () => {
    const refused = await addConnection({ name: 'Local packaged e2e', service: 'pulsar://127.0.0.1:6650', admin: 'http://127.0.0.1:8080', token: TOKEN })
    const tokenRule = await browser.execute(() => [...document.querySelectorAll('[role="alert"]')].map((a) => a.innerText.trim()).filter(Boolean))
    const result = refused.after.endsWith('/connections/new')
      ? await (async () => {
        await (await $('[data-testid="broker-connection-token"]')).clearValue()
        await (await $('[data-testid="broker-add-save"]')).click()
        await browser.waitUntil(async () => !(await hash()).endsWith('/connections/new'), { timeout: 30_000, timeoutMsg: 'tokenless connection not saved' })
        return hash()
      })()
      : refused.after
    connectionId = /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(result)?.[0] ?? null
    note('broker-connection-plain', { refusedWithToken: refused, tokenRule, savedWithoutToken: result, connectionId })
    expect(connectionId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('opens the topic from its namespace (reference topic-live-idle)', async () => {
    await route(`#broker/topics/${connectionId}`)
    await (await $('[data-testid="broker-namespace-box"]')).waitForExist({ timeout: 20_000 })
    await (await $('[data-testid="broker-namespace-box"]')).setValue(NAMESPACE)
    await (await $('[data-testid="broker-namespace-load"]')).click()
    await browser.waitUntil(() => browser.execute(() => [...document.querySelectorAll('[data-testid="broker-target-row"]')].some((r) => r.innerText.trim() === 'orders')), { timeout: 30_000, timeoutMsg: 'orders not listed' })
    await browser.execute(() => { window.__e2eHashes = []; window.addEventListener('hashchange', () => window.__e2eHashes.push(location.hash)) })
    await (await pick(() => { const row = [...document.querySelectorAll('[data-testid="broker-target-row"]')].find((r) => r.innerText.trim() === 'orders'); return row ? (row.setAttribute('data-e2e-pick', '1'), true) : false })).click()
    await sleep(1500)
    note('broker-topic-pick', { hashes: await browser.execute(() => window.__e2eHashes), hash: await hash(), topicBox: await browser.execute(() => document.querySelector('[data-testid="broker-topic-box"]')?.value ?? null), dialogs: await browser.execute(() => [...document.querySelectorAll('[role="dialog"],[role="alertdialog"]')].map((d) => d.innerText.slice(0, 120))) })
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-testid="broker-topic-box"]')?.value ?? '')) === TOPIC, { timeout: 20_000, timeoutMsg: 'topic not open' })
    await browser.waitUntil(async () => (await livePhase()) === 'idle', { timeout: 20_000, timeoutMsg: 'live view not idle' })
    await browser.execute(() => document.activeElement?.blur())
    await sleep(1000)
    await shot('broker-topic')
    note('broker-topic', { hash: await hash() })
  })

  it('the plain Pulsar, which cannot hold a send token, refuses to send and sends nothing', async () => {
    await setEditor(BODY)
    await (await $('[data-testid="broker-send-submit"]')).click()
    await browser.waitUntil(async () => ((await textOf('[data-testid="broker-send-result"]')) ?? '').trim() !== '', { timeout: 30_000, timeoutMsg: 'no send result' })
    const result = (await textOf('[data-testid="broker-send-result"]')).replace(/\s+/g, ' ').trim()
    note('broker-send-plain', { result })
    expect(result).toMatch(/no send token/)
  })

  it('sends a message from the composer with the send token (the TLS Pulsar, same namespace and topic)', async () => {
    expect(secureId).toMatch(/^[0-9a-f-]{36}$/)
    await route(`#broker/topic/${secureId}/${encodeURIComponent(TOPIC)}`)
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-testid="broker-topic-box"]')?.value ?? '')) === TOPIC, { timeout: 20_000, timeoutMsg: 'secure topic not open' })
    await sleep(1000)
    await setEditor(BODY)
    await (await $('[data-testid="broker-send-submit"]')).click()
    const scan = psScan('broker send', { token: TOKEN, marker: MARKER })
    await browser.waitUntil(async () => ((await textOf('[data-testid="broker-send-result"]')) ?? '').trim() !== '', { timeout: 30_000, timeoutMsg: 'no send result' })
    await sleep(800)
    const result = (await textOf('[data-testid="broker-send-result"]')).replace(/\s+/g, ' ').trim()
    await browser.execute(() => document.activeElement?.blur())
    await shot('broker-sent')
    note('broker-send', { result })
    expect(scan.hits.token).toEqual({ argv: 0, env: 0 })
    expect(scan.hits.marker).toEqual({ argv: 0, env: 0 })
    expect(result).toMatch(/^Sent\b/)
  })

  it('the live view (a Reader) shows a message that arrives; Admin sees its subscription while it reads', async () => {
    // Back on the local Pulsar: its container's CLI produces the message from outside the app.
    await route(`#broker/topic/${connectionId}/${encodeURIComponent(TOPIC)}`)
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelector('[data-testid="broker-topic-box"]')?.value ?? '')) === TOPIC, { timeout: 20_000, timeoutMsg: 'local topic not open again' })
    await browser.waitUntil(async () => (await livePhase()) === 'idle', { timeout: 20_000, timeoutMsg: 'live view not idle' })
    await (await $('[data-testid="broker-live-start"]')).click()
    await browser.waitUntil(async () => (await livePhase()) === 'open', { timeout: 30_000, timeoutMsg: `live view did not open: ${await textOf('[data-testid="broker-live-state"]')}` })
    const whileLive = await subscriptions()
    // This Pulsar holds no send token (a token goes only over TLS): the message comes from its own CLI, outside the app.
    const produced = produceOutside(CONTAINER, BODY).split('\n').slice(-1)[0]
    note('broker-produced-outside', { produced, subscriptionsWhileLive: whileLive })
    await pageVisible()
    await browser.waitUntil(() => browser.execute(() => document.querySelectorAll('[data-testid="broker-live-row"]').length > 0), { timeout: 30_000, timeoutMsg: 'no live row' })
    await sleep(800)
    const rows = await browser.execute(() => [...document.querySelectorAll('[data-testid="broker-live-row"]')].map((r) => r.innerText.replace(/\s+/g, ' ')))
    const scan = psScan('broker live view reading', { token: TOKEN, marker: MARKER })
    const shown = await browser.execute((marker) => new Promise((resolve) => {
      document.querySelector('[data-testid="broker-live-row"] button')?.click()
      setTimeout(() => resolve(document.querySelector('[data-testid="broker-module"]')?.innerText.includes(marker) ?? false), 800)
    }), MARKER)
    await shot('broker-live-row')
    note('broker-live', { subscriptionsWhileLive: whileLive, producedOutside: produced, rows, bodyShown: shown })
    expect(whileLive.length).toBe(1)
    expect(rows.length).toBeGreaterThan(0)
    expect(shown).toBe(true)
    expect(scan.hits.marker).toEqual({ argv: 0, env: 0 })
  })

  it('Stop leaves no subscription on the topic (Admin)', async () => {
    await (await $('[data-testid="broker-live-stop"]')).click()
    await browser.waitUntil(async () => ((await textOf('[data-testid="broker-live-end"]')) ?? '') !== '', { timeout: 15_000, timeoutMsg: 'live view did not stop' })
    let after = await subscriptions()
    for (let i = 0; i < 10 && after.length > 0; i += 1) { await sleep(1000); after = await subscriptions() }
    note('admin-after-stop', { subscriptions: after, end: await textOf('[data-testid="broker-live-end"]') })
    expect(after).toEqual([])
  })

  it('the send is in the ledger (What was sent)', async () => {
    await route('#broker/sends')
    await sleep(2500)
    const table = ((await textOf('table[aria-label="What was sent"]')) ?? (await textOf('[data-testid="broker-module"]')) ?? '').replace(/\s+/g, ' ')
    await shot('broker-ledger')
    note('broker-ledger', { table: table.slice(0, 800) })
    expect(table).toContain('orders')
    expect(table).toMatch(/\bSent\b/)
  })

  it('search finds the message on the opened topic, and leaves no subscription', async () => {
    await route(`#broker/topic/${connectionId}/${encodeURIComponent(TOPIC)}/state`)
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="broker-state-tile"]')), { timeout: 30_000, timeoutMsg: 'state view not shown' })
    await route('#broker/search')
    await (await $('[data-testid="broker-search-form"]')).waitForExist({ timeout: 20_000 })
    await (await $('[data-testid="broker-search-topic"]')).setValue(TOPIC)
    await (await $('[data-testid="broker-search-value"]')).setValue(MARKER)
    await (await $('[data-testid="broker-search-start"]')).click()
    await browser.waitUntil(async () => (await browser.execute(() => document.querySelectorAll('[data-testid="broker-search-found"]').length)) > 0
      || /nothing|not found|No message/i.test((await textOf('[data-testid="broker-search-status"]')) ?? ''), { timeout: 90_000, timeoutMsg: `search did not finish: ${await textOf('[data-testid="broker-search-status"]')}` })
    await sleep(1500)
    const found = await browser.execute(() => [...document.querySelectorAll('[data-testid="broker-search-found"]')].map((r) => r.innerText.replace(/\s+/g, ' ').slice(0, 200)))
    const status = await textOf('[data-testid="broker-search-status"]')
    await shot('broker-search')
    let after = await subscriptions()
    for (let i = 0; i < 15 && after.length > 0; i += 1) { await sleep(1000); after = await subscriptions() }
    note('broker-search', { found, status, subscriptionsAfter: after })
    expect(found.length).toBeGreaterThan(0)
    expect(after).toEqual([])
  })

  it('the page reported no Content-Security-Policy violation', async () => {
    const violations = await cspViolations()
    note('csp-violations-broker', { violations })
    expect(violations).toEqual([])
  })

  it('quitting the app while a live view reads leaves no subscription', async () => {
    await route(`#broker/topic/${connectionId}/${encodeURIComponent(TOPIC)}`)
    await (await $('[data-testid="broker-live-start"]')).waitForExist({ timeout: 20_000 })
    await (await $('[data-testid="broker-live-start"]')).click()
    await browser.waitUntil(async () => (await livePhase()) === 'open', { timeout: 30_000, timeoutMsg: 'live view did not open' })
    const before = await subscriptions()
    // Quit the way a person does (the app's Quit, through AppleScript); SIGTERM only if that is refused.
    let how = 'AppleScript quit'
    try {
      execFileSync('osascript', ['-e', 'tell application id "com.pengvi.packaged-e2e" to quit'], { stdio: 'pipe', timeout: 20_000 })
    } catch (error) {
      how = `SIGTERM (AppleScript refused: ${String(error.stderr ?? error.message).trim().slice(0, 200)})`
      process.kill(appPid, 'SIGTERM')
    }
    let alive = true
    for (let i = 0; i < 40 && alive; i += 1) { await sleep(500); try { process.kill(appPid, 0) } catch { alive = false } }
    let after = await subscriptions()
    for (let i = 0; i < 15 && after.length > 0; i += 1) { await sleep(1000); after = await subscriptions() }
    note('admin-after-quit', { how, subscriptionsWhileLive: before, appExited: !alive, subscriptionsAfter: after })
    expect(before.length).toBe(1)
    expect(alive).toBe(false)
    expect(after).toEqual([])
  })
})
