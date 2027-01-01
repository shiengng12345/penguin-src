// Screenshots of the Vault module (Vault, Argo CD, Jenkins) in headless Chromium, from e2e/ops-harness.html with
// fixture data: no desktop app window, no network. Run with a dev server up:
//   node e2e/ops-screenshots.mjs <baseUrl> <outDir>
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1437'
const out = process.argv[3] ?? 'docs/upgrade/final/shots'
mkdirSync(out, { recursive: true })
const notes = []

const browser = await chromium.launch({ channel: 'chromium' })

async function open(query) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(`${base}/e2e/ops-harness.html?${query}`)
  await page.getByTestId('ops-top-bar').waitFor()
  return { page, errors }
}

async function shot(page, errors, name, facts = {}) {
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(out, `ops-${name}.png`) })
  notes.push({ name, errors: [...errors], ...facts })
}

// Vault: a lane secret as JSON, values in full.
{
  const { page, errors } = await open('system=vault&site=CP&env=UAT')
  await page.getByTestId('vault-lane-row').first().click()
  await page.getByTestId('vault-secret-row').nth(1).click()
  await page.getByTestId('vault-json').waitFor()
  await shot(page, errors, 'vault-json', { json: await page.getByTestId('vault-json').innerText() })

  // Edit in the Client body editor, then the side-by-side review.
  await page.getByTestId('vault-edit').click()
  await page.getByTestId('vault-editor').locator('.cm-content').click()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.insertText(JSON.stringify({ DB_HOST: 'pg-cp-uat.internal:5432', DB_USER: 'auth_svc', JWT_ISSUER: 'fpms-cp-uat', PASSKEY_ORIGIN: 'https://cp-uat2.example.invalid', PASSKEY_RP_ID: 'cp-uat.example.invalid', SMS_PROVIDER: 'twilio', TOKEN_TTL_SECONDS: 7200, OTP_LENGTH: 6 }, null, 2))
  await shot(page, errors, 'vault-edit')
  await page.getByTestId('vault-review-open').click()
  await page.getByTestId('vault-review').waitFor()
  await shot(page, errors, 'vault-review', { counts: await page.getByTestId('vault-diff-counts').innerText() })

  // Compare CP and NP on the same namespace, copy one key over, then the missing config object.
  await page.getByRole('button', { name: /^(放弃|Discard)$/ }).first().click()
  await page.getByTestId('vault-compare-open').click()
  await page.getByTestId('vault-compare-grid').waitFor()
  await page.getByTestId('vault-copy-key').first().click()
  await shot(page, errors, 'vault-compare', { rows: await page.getByTestId('vault-compare-row').count() })
  await page.getByTestId('vault-missing-open').click()
  await page.getByTestId('vault-missing').waitFor()
  await shot(page, errors, 'vault-missing', { object: await page.getByTestId('vault-missing-json').innerText() })
  await page.close()
}

// Vault whose address the network check finds down: one sentence and the way out.
{
  const { page, errors } = await open('system=vault&site=CP&env=UAT&fail=sase')
  await page.getByTestId('ops-problem').first().waitFor()
  await shot(page, errors, 'vault-sase-off')
  await page.close()
}

// Argo CD: problem apps first, the bar, problem resources; then the diff.
{
  const { page, errors } = await open('system=argocd&site=CP&env=QAT')
  await page.getByTestId('argo-app-bar').waitFor()
  await shot(page, errors, 'argo')
  await page.getByTestId('argo-app-row').nth(1).click()
  await page.getByTestId('argo-app-bar').waitFor()
  await page.getByRole('tab', { name: 'Diff' }).click()
  await page.getByTestId('argo-diff').waitFor()
  await shot(page, errors, 'argo-diff')
  await page.close()
}

// Jenkins: favourites and recent, builds, the console with the first error marked; then trigger.
{
  const { page, errors } = await open('system=jenkins')
  // Nothing opens until a build is picked.
  await page.getByTestId('jenkins-build-row').first().click()
  await page.getByTestId('jenkins-console').waitFor()
  await page.getByTestId('jenkins-first-error').click()
  // The sites list stays on Jenkins too (D5): 1 = drawn, 0 = gone.
  await shot(page, errors, 'jenkins', { sitesList: await page.getByTestId('ops-place').count() })
  await page.getByTestId('jenkins-trigger').click()
  await page.getByTestId('jenkins-params').waitFor()
  await shot(page, errors, 'jenkins-trigger')
  await page.close()
}

await browser.close()
writeFileSync(join(out, 'ops-screenshots.json'), `${JSON.stringify(notes, null, 2)}\n`)
console.log(JSON.stringify(notes, null, 2))
