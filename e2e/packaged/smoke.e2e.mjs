// Background-mode proof (short): the packaged app, behind the owner's windows and never activated, still renders and
// responds. Opens Client, opens Broker, adds a connection to the local Pulsar (namespace from run.mjs, e.g.
// public/penguin-day5-bg), takes one screenshot. Each step records the page's visibility, requestAnimationFrame
// ticks in one second, the window's place in the window server's order, the frontmost app and the Dock state.
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { PNG } from 'pngjs'
import { addConnection } from './broker-form.mjs'
import { note, pageVisible, route, shot, sleep } from './support.mjs'

const HERE = import.meta.dirname
let appPid = null
const moduleShown = () => browser.execute(() => document.querySelector('[data-testid="workbench"]')?.getAttribute('data-module') ?? null)
const sh = (command, args) => execFileSync(command, args, { encoding: 'utf8', timeout: 10_000 }).trim()

async function probe(step) {
  const page = await browser.executeAsync((done) => {
    let frames = 0
    const tick = () => { frames += 1; if (performance.now() - start < 1000) requestAnimationFrame(tick) }
    const start = performance.now()
    requestAnimationFrame(tick)
    setTimeout(() => done({ visibilityState: document.visibilityState, hidden: document.hidden, hasFocus: document.hasFocus(), rafFramesIn1s: frames }), 1100)
  })
  const order = JSON.parse(sh('osascript', ['-l', 'JavaScript', join(HERE, 'window-order.js'), String(appPid)]))
  const frontmost = sh('osascript', ['-e', 'tell application "System Events" to get bundle identifier of first application process whose frontmost is true'])
  const dock = sh('lsappinfo', ['info', '-only', 'ApplicationType', String(appPid)])
  const entry = { step, ...page, window: order, frontmost, lsappinfo: dock }
  note('background-probe', entry)
  expect(page.visibilityState).toBe('visible')
  expect(page.rafFramesIn1s).toBeGreaterThan(10)
  expect(order.onScreen).toBe(true)
  expect(order.overlappingInFront.length).toBeGreaterThan(0)
  expect(frontmost).not.toBe('com.pengvi.packaged-e2e')
  expect(dock).toBe('"ApplicationType"="UIElement"')
  return entry
}

describe('packaged app: background mode', () => {
  before(async () => {
    await browser.waitUntil(() => browser.execute(() => !!document.querySelector('[data-testid="workbench"]')), { timeout: 60_000 })
    appPid = Number(sh('pgrep', ['-f', 'Penguin E2E.app/Contents/MacOS/penguin']).split('\n')[0])
    await pageVisible()
  })

  it('starts behind other windows, visible and painting, with no Dock icon', async () => {
    await probe('launched')
  })

  it('opens Client', async () => {
    await route('#penguin')
    await browser.waitUntil(async () => (await moduleShown()) === 'client', { timeout: 20_000, timeoutMsg: 'Client not shown' })
    await probe('client')
  })

  it('opens Broker and adds a connection to the local Pulsar', async () => {
    await route('#broker')
    await browser.waitUntil(async () => (await moduleShown()) === 'broker', { timeout: 20_000, timeoutMsg: 'Broker not shown' })
    await probe('broker')
    const started = Date.now()
    const result = await addConnection({ name: 'Background smoke', service: 'pulsar://127.0.0.1:6650', admin: 'http://127.0.0.1:8080' })
    note('background-add-connection', { ...result, ms: Date.now() - started })
    expect(result.problem).toBeNull()
    expect(result.after).toMatch(/^#broker\/topics\/[0-9a-f-]{36}$/)
    await probe('connection added')
  })

  it('takes one screenshot, and it is not blank', async () => {
    await sleep(1000)
    const file = await shot('background-smoke')
    const png = PNG.sync.read(readFileSync(file))
    const colours = new Set()
    for (let i = 0; i < png.data.length; i += 4) colours.add((png.data[i] << 16) | (png.data[i + 1] << 8) | png.data[i + 2])
    note('background-shot', { file, width: png.width, height: png.height, distinctColours: colours.size })
    expect(colours.size).toBeGreaterThan(50)
    await probe('after screenshot')
  })
})
