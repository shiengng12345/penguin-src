// Final design check: headless Chromium shots (1440x900) of every screen with an approved mock, in the light and the
// penguin theme, from e2e/final-design-harness.html. No desktop app window, no network. With a dev server up
// (pnpm exec vite --config e2e/identical/vite.config.mjs --port 1447):
//   node e2e/final-design-screenshots.mjs http://127.0.0.1:1447 docs/upgrade/final/shots
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1447'
const out = process.argv[3] ?? 'docs/upgrade/final/shots'
mkdirSync(out, { recursive: true })
const notes = []
const browser = await chromium.launch({ channel: 'chromium' })

async function run(theme, name, query, steps) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const [q, hash] = query.split('#')
  const file = join(out, `final-${theme}-${name}.png`)
  try {
    await page.goto(`${base}/e2e/final-design-harness.html?theme=${theme}&${q}${hash ? `#${hash}` : ''}`)
    await page.waitForTimeout(800)
    const facts = (await steps(page)) ?? {}
    await page.waitForTimeout(400)
    await page.screenshot({ path: file })
    notes.push({ theme, name, ok: true, errors, ...facts })
  } catch (error) {
    await page.screenshot({ path: file.replace('.png', '-FAILED.png') }).catch(() => {})
    notes.push({ theme, name, ok: false, error: String(error).slice(0, 300), errors })
  }
  await page.close()
}

const text = (page, id) => page.getByTestId(id).first().innerText().catch(() => null)

for (const theme of ['light', 'penguin']) {
  await run(theme, 'client', 'backend=client&module=client', async (p) => { await p.getByTestId('client-page').waitFor(); await p.waitForTimeout(800) })
  await run(theme, 'broker', 'backend=broker&module=broker', async (p) => { await p.waitForTimeout(1500) })
  await run(theme, 'rest', 'backend=ops&module=rest', async (p) => { await p.waitForTimeout(1500) })

  // Vault: browse, edit, review (diff), key compare with one → copy, the missing-config object.
  await run(theme, 'vault-browse', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
    await p.getByTestId('vault-lane-row').first().click()
    await p.getByTestId('vault-secret-row').nth(1).click()
    await p.getByTestId('vault-json').waitFor()
  })
  await run(theme, 'vault-site-picker', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
    await p.getByTestId('vault-lane-row').first().click()
    await p.getByTestId('ops-place').click()
  })
  const editTo = async (p) => {
    await p.getByTestId('vault-lane-row').first().click()
    await p.getByTestId('vault-secret-row').nth(1).click()
    await p.getByTestId('vault-json').waitFor()
    await p.getByTestId('vault-edit').click()
    await p.getByTestId('vault-editor').locator('.cm-content').click()
    await p.keyboard.press('ControlOrMeta+a')
    await p.keyboard.insertText(JSON.stringify({ DB_HOST: 'pg-cp-uat.internal:5432', DB_USER: 'auth_svc', JWT_ISSUER: 'fpms-cp-uat', PASSKEY_ORIGIN: 'https://cp-uat2.example.invalid', PASSKEY_RP_ID: 'cp-uat.example.invalid', SMS_PROVIDER: 'twilio', TOKEN_TTL_SECONDS: 7200, OTP_LENGTH: 6 }, null, 2))
  }
  await run(theme, 'vault-edit', 'module=vault&system=vault&site=CP&env=UAT', editTo)
  await run(theme, 'vault-diff', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
    await editTo(p)
    await p.getByTestId('vault-review-open').click()
    await p.getByTestId('vault-review').waitFor()
    return { counts: await text(p, 'vault-diff-counts') }
  })
  const compare = async (p) => {
    await p.getByTestId('vault-lane-row').first().click()
    await p.getByTestId('vault-secret-row').nth(1).click()
    await p.getByTestId('vault-json').waitFor()
    await p.getByTestId('vault-compare-open').click()
    await p.getByTestId('vault-compare-grid').waitFor()
  }
  await run(theme, 'vault-compare', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
    await compare(p)
    await p.getByTestId('vault-copy-key').first().click()
    return { rows: await p.getByTestId('vault-compare-row').count(), arrows: await p.getByTestId('vault-copy-key').count() }
  })
  await run(theme, 'vault-missing', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
    await compare(p)
    await p.getByTestId('vault-missing-open').click()
    await p.getByTestId('vault-missing').waitFor()
    return { object: await text(p, 'vault-missing-json') }
  })

  await run(theme, 'argocd', 'module=vault&system=argocd&site=CP&env=QAT', async (p) => { await p.getByTestId('argo-verdict').waitFor() })
  await run(theme, 'jenkins', 'module=vault&system=jenkins', async (p) => {
    // Nothing opens until a build is picked.
    await p.getByTestId('jenkins-build-row').first().click()
    await p.getByTestId('jenkins-console').waitFor()
    return { sitePicker: await p.getByTestId('ops-place').count() }
  })
  await run(theme, 'settings-sites', 'module=vault', async (p) => { await p.evaluate(() => { location.hash = '#settings/sites' }); await p.getByTestId('site-list').waitFor() })
  await run(theme, 'ai-permissions', 'module=vault', async (p) => { await p.evaluate(() => { location.hash = '#settings/sites' }); await p.getByTestId('site-list').waitFor(); await p.getByTestId('settings-nav-ai-permissions').click(); await p.getByTestId('ai-permissions').waitFor() })
  await run(theme, 'confirm', 'module=vault&system=argocd&site=CP&env=QAT&confirm=1', async (p) => {
    await p.getByTestId('argo-verdict').waitFor()
    await p.getByRole('alertdialog').or(p.getByRole('dialog')).first().waitFor()
  })
  await run(theme, 'sase-gate', 'module=vault&system=argocd&site=CP&env=QAT&gate=blocked', async (p) => { await p.getByTestId('sase-gate').waitFor() })
}

// The Vault page's "更改 AI 权限" link (#settings/ai-permissions) followed from the module: where does it land?
await run('light', 'vault-change-ai-link', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
  await p.getByTestId('vault-lane-row').first().click()
  await p.getByTestId('vault-secret-row').nth(1).click()
  await p.getByTestId('vault-json').waitFor()
  await p.getByRole('link', { name: /更改 AI 权限/ }).click()
  await p.waitForTimeout(1500)
  return { hash: await p.evaluate(() => location.hash), permissionsShown: await p.getByTestId('ai-permissions').count() }
})

await browser.close()
writeFileSync(join(out, 'final-screenshots.json'), `${JSON.stringify(notes, null, 2)}\n`)
console.log(JSON.stringify(notes.map(({ theme, name, ok, error, errors }) => ({ theme, name, ok, error, errors: errors.length ? errors : undefined }))))
