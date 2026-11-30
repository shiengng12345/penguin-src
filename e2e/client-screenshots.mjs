// Screenshots of the Client workbench in the shell harness with the fixture backend: the empty state (a fresh tab)
// and one response state (a native gRPC call answered by the fixture sidecar), in Chromium and WebKit, light and dark.
// Run with the dev server up: `node e2e/client-screenshots.mjs <baseUrl> <outDir>`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium, webkit } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1437'
const out = process.argv[3] ?? 'docs/upgrade/day2/screenshots'
mkdirSync(out, { recursive: true })
const notes = []

async function shoot(engine, name, theme) {
  // The full Chromium build (the 'chromium' channel), as the shell's screenshots used.
  const browser = await engine.launch(engine === chromium ? { channel: 'chromium' } : {})
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${base}/e2e/workbench-shell-harness.html?module=client&backend=fixture&theme=${theme}`)
  await page.getByTestId('client-page').waitFor()
  // The packages are listed and the tabs restored: the status line says Penguin loaded.
  await page.getByText('Penguin loaded.', { exact: false }).first().waitFor()
  await page.waitForTimeout(400)
  const engineName = engine.name()
  await page.screenshot({ path: join(out, `${engineName}-${name}-client-empty.png`) })
  const empty = await page.evaluate(() => ({
    tabs: document.querySelectorAll('[data-testid="client-tab-bar"] [role="tab"]').length,
    site: document.querySelector('[data-testid="client-place-site"]')?.textContent?.trim() ?? null,
    environment: document.querySelector('[data-testid="client-place-environment"]')?.textContent?.trim() ?? null,
  }))

  // One response: native gRPC on QAT, GetPlayerProfile, sent through the adapter to the fixture sidecar.
  await page.getByRole('button', { name: 'Cycle protocol' }).click()
  await page.getByText('player-grpc', { exact: true }).click()
  await page.getByRole('button', { name: 'PlayerService' }).click()
  await page.getByRole('button', { name: 'GetPlayerProfile' }).click()
  await page.getByLabel('URL', { exact: true }).fill('{{ GRPC_URL }}')
  await page.getByTestId('client-url-bar').getByRole('button', { name: 'Send' }).click()
  try {
    await page.getByTestId('client-status-chip').waitFor({ timeout: 15_000 })
  } catch (error) {
    await page.screenshot({ path: join(out, `${engineName}-${name}-client-response-FAILED.png`) })
    throw error
  }
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(out, `${engineName}-${name}-client-response.png`) })
  const response = await page.evaluate(() => ({
    chip: document.querySelector('[data-testid="client-status-chip"]')?.textContent ?? null,
    body: document.querySelector('[data-testid="client-response-scroll"] pre')?.textContent ?? '',
    sent: document.querySelector('[data-testid="client-sent-identity"]')?.textContent ?? null,
  }))
  notes.push({ engine: engineName, theme, empty, chip: response.chip, longIdExact: response.body.includes('18446744073709551615'), decimalExact: response.body.includes('1234.5000000000000001'), sent: response.sent, errors })
  await browser.close()
}

for (const engine of [chromium, webkit]) {
  for (const [name, theme] of [['penguin', 'penguin'], ['dark', 'dark']]) await shoot(engine, name, theme)
}
writeFileSync(join(out, 'screenshots.json'), `${JSON.stringify(notes, null, 2)}\n`)
console.log(JSON.stringify(notes, null, 2))
