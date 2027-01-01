// Screenshots of the Vault review sheet (e2e/vault-review-harness.html) in headless Chromium: side by side, then changes
// only, at 1440x900 light and dark and 900x600 light. No desktop app, no network. Run with a dev server up
// (e2e/vault-review.vite.config.mjs):
//   node e2e/vault-review-shots.mjs <baseUrl> <outDir> [tag] [case]
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1483'
const out = process.argv[3] ?? 'docs/upgrade/final/shots'
const tag = process.argv[4] ?? 'after'
// The harness's ?case= (owner unless said); any other case is named in the file names.
const kase = process.argv[5] ?? 'owner'
const named = kase === 'owner' ? tag : `${tag}-${kase}`
mkdirSync(out, { recursive: true })
const notes = []
const browser = await chromium.launch({ channel: 'chromium' })

/** What a pane shows: its marked lines, the lit characters, and how far it is scrolled sideways. */
const paneFacts = (page, testId) => page.getByTestId(testId).evaluate((host) => ({
  marked: [...host.querySelectorAll('[data-mark]')].map((el) => `${el.dataset.mark}: ${el.textContent.trim()}`),
  chars: [...host.querySelectorAll('[data-char]')].map((el) => el.textContent),
  scrollLeft: host.querySelector('.cm-scroller')?.scrollLeft ?? null,
}))

for (const [theme, width, height] of [['light', 1440, 900], ['dark', 1440, 900], ['light', 900, 600]]) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${base}/e2e/vault-review-harness.html?theme=${theme}&case=${kase}`)
  await page.getByTestId('vault-review').waitFor()
  for (const mode of ['side', 'changes']) {
    if (mode === 'changes') await page.getByRole('button', { name: 'Changes only' }).click()
    // The sheet's entrance (and a view's crossfade) and the first change brought into view.
    await page.waitForTimeout(1200)
    const name = `${named}-${mode}-${theme}-${width}x${height}.png`
    await page.screenshot({ path: join(out, name) })
    notes.push({ name, errors: [...errors], counts: await page.getByTestId('vault-diff-counts').innerText(),
      left: await paneFacts(page, 'vault-review-left'), right: await paneFacts(page, 'vault-review-right') })
  }
  await page.close()
}

await browser.close()
writeFileSync(join(out, `${named}-shots.json`), `${JSON.stringify(notes, null, 2)}\n`)
console.log(JSON.stringify(notes, null, 2))
if (notes.some((one) => one.errors.length > 0)) process.exit(1)
