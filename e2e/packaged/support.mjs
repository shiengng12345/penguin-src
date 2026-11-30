// Shared steps for the packaged specs: screenshots out of the real WKWebView, the in-page access tier, process
// scans, and the evidence log. The specs run inside the WebdriverIO worker against the embedded WebDriver server
// (tauri-plugin-wdio-webdriver, compiled only into the `packaged-e2e` build).
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PNG } from 'pngjs'

export const OUT = process.env.PENGUIN_PACKAGED_E2E_OUT
export const ROOT = process.env.PENGUIN_PACKAGED_E2E_ROOT
export const DIST = process.env.PENGUIN_PACKAGED_E2E_DIST
if (!OUT || !ROOT || !DIST) throw new Error('run the packaged specs through e2e/packaged/run.mjs')
mkdirSync(join(OUT, 'shots'), { recursive: true })

/** One evidence line (what was checked and what was seen), for the report. */
export function note(step, data) {
  appendFileSync(join(OUT, 'evidence.jsonl'), JSON.stringify({ at: new Date().toISOString(), step, ...data }) + '\n')
}

/** A locked macOS screen paints nothing: a snapshot then shows a stale frame and is no evidence of the page. */
export function screenLocked() {
  const out = execFileSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' })
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)
}

/**
 * The app runs behind the owner's windows and is never activated (src-tauri/src/packaged_e2e_background.rs, with
 * WebKit's window-occlusion detection off), so a covered window must still be a visible, painting page. Nothing here
 * brings the app forward; a hidden page fails the step instead.
 */
export async function pageVisible() {
  const state = await browser.execute(() => document.visibilityState)
  if (state !== 'visible') throw new Error(`the page is ${state}: background mode is not keeping it visible`)
}

/** 2x2 box average: the Retina snapshot down to CSS pixels, with no resampling filter of its own. */
function halve(png) {
  const out = new PNG({ width: png.width >> 1, height: png.height >> 1 })
  for (let y = 0; y < out.height; y += 1) {
    for (let x = 0; x < out.width; x += 1) {
      for (let c = 0; c < 4; c += 1) {
        const at = (yy, xx) => png.data[((y * 2 + yy) * png.width + (x * 2 + xx)) * 4 + c]
        out.data[(y * out.width + x) * 4 + c] = Math.round((at(0, 0) + at(0, 1) + at(1, 0) + at(1, 1)) / 4)
      }
    }
  }
  return out
}

/**
 * The page as the WKWebView paints it. The snapshot covers the web view's frame, which is taller than the page's
 * viewport by the title-bar inset; the viewport (innerWidth × innerHeight CSS px from the top left) is kept.
 * Saves `<name>-raw.png` (device pixels, as taken) and `<name>.png` (CSS pixels, the viewport only).
 */
export async function shot(name) {
  await pageVisible()
  const view = await browser.execute(() => ({ width: innerWidth, height: innerHeight, dpr: devicePixelRatio }))
  const raw = Buffer.from(await browser.takeScreenshot(), 'base64')
  writeFileSync(join(OUT, 'shots', `${name}-raw.png`), raw)
  let png = PNG.sync.read(raw)
  if (view.dpr === 2) png = halve(png)
  else if (view.dpr !== 1) throw new Error(`unexpected devicePixelRatio ${view.dpr}`)
  const cropped = new PNG({ width: view.width, height: view.height })
  PNG.bitblt(png, cropped, 0, 0, view.width, view.height, 0, 0)
  writeFileSync(join(OUT, 'shots', `${name}.png`), PNG.sync.write(cropped))
  note('screenshot', { name, viewport: view, rawSize: `${PNG.sync.read(raw).width}x${PNG.sync.read(raw).height}`, screenLocked: screenLocked(), documentHidden: await browser.execute(() => document.hidden) })
  return join(OUT, 'shots', `${name}.png`)
}

/**
 * Every process's argv (`ps -axww`) and argv+environment (`ps -axeww`, which macOS shows for the user's own
 * processes), searched for each needle. Returns the hits, and the `node -` sidecar lines seen (proof that the scan
 * ran while a call was under way).
 */
export function psScan(label, needles) {
  const argv = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const env = execFileSync('ps', ['-axeww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const ownLines = (text) => text.split('\n').filter((line) => !line.includes(' ps -ax'))
  const hits = {}
  for (const [name, needle] of Object.entries(needles)) {
    hits[name] = { argv: ownLines(argv).filter((line) => line.includes(needle)).length, env: ownLines(env).filter((line) => line.includes(needle)).length }
  }
  const sidecars = ownLines(argv).filter((line) => /\bnode -$/.test(line.trim())).map((line) => line.trim())
  const result = { label, hits, sidecars, processes: ownLines(argv).length }
  note('ps-scan', result)
  return result
}

/** Calls the local servers saw, in order (servers.mjs). */
export function serverCalls() {
  try {
    return readFileSync(join(OUT, 'server-calls.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/**
 * The run's test key and request marker. They travel in a 0600 file in the fixture root, never in an argv or an
 * environment, so the process scans below can look for them everywhere.
 */
export const secrets = () => JSON.parse(readFileSync(join(ROOT, 'e2e-secrets.json'), 'utf8'))

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Clicks through the DOM (the element's own click()), for controls a synthetic pointer cannot reach reliably. */
export async function domClick(selector) {
  const done = await browser.execute((css) => { const el = document.querySelector(css); if (!el) return false; el.click(); return true }, selector)
  if (!done) throw new Error(`no element for ${selector}`)
}

/** Marks the first element a page-side test finds, so WebDriver acts on it as an element (its own click, typing). */
export async function pick(script, ...args) {
  await browser.execute(() => document.querySelectorAll('[data-e2e-pick]').forEach((el) => el.removeAttribute('data-e2e-pick')))
  const found = await browser.execute(script, ...args)
  if (!found) throw new Error(`pick: nothing matched (${args.join(', ')})`)
  return $('[data-e2e-pick="1"]')
}

/** A button (or option / menu item) inside `scope` whose trimmed text or label equals (or starts with) `text`. */
export function buttonIn(scope, text, exact = true) {
  return pick((css, words, whole) => {
    const all = [...document.querySelectorAll(css)].flatMap((root) => [...root.querySelectorAll('button, [role="button"], [role="option"], [role="menuitem"], [role="tab"], a')])
    const found = all.find((el) => { const t = (el.innerText || el.getAttribute('aria-label') || '').trim(); return whole ? t === words : t.startsWith(words) })
    return found ? (found.setAttribute('data-e2e-pick', '1'), true) : false
  }, scope, text, exact)
}

/** Records every Content-Security-Policy violation the page reports, from now until the page reloads. */
export async function recordCsp() {
  await browser.execute(() => {
    if (window.__e2eCsp) return
    window.__e2eCsp = []
    document.addEventListener('securitypolicyviolation', (event) => window.__e2eCsp.push({
      directive: event.effectiveDirective, blocked: String(event.blockedURI).slice(0, 60), source: String(event.sourceFile).slice(0, 80),
    }))
  })
}
export const cspViolations = () => browser.execute(() => window.__e2eCsp ?? [])

/** Opens a hash route the way the address bar would (the app's own hashchange routing). */
export async function route(hash) {
  // A hash into another module first switches modules, and until the switch lands the address is put back to the
  // module on screen, then to the new module's root (PenguinWorkbench useModuleRoute): a deeper path set too early
  // is lost. So set it until it stays.
  let held = 0
  for (let attempt = 0; attempt < 30 && held < 2; attempt += 1) {
    const now = await browser.execute(() => window.location.hash)
    if (now === hash) held += 1
    else { held = 0; await browser.execute((value) => { window.location.hash = value }, hash) }
    await sleep(500)
  }
  if (held < 2) throw new Error(`route ${hash} did not hold`)
}

export const textOf = (css) => browser.execute((selector) => document.querySelector(selector)?.innerText ?? null, css)
