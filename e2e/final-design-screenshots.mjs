// Final design check: headless Chromium shots (1440x900) of every screen with an approved mock, in the light and the
// penguin theme, from e2e/final-design-harness.html. No desktop app window, no network. With a dev server up
// (pnpm exec vite --config e2e/identical/vite.config.mjs --port 1447):
//   node e2e/final-design-screenshots.mjs http://127.0.0.1:1447 docs/upgrade/final/shots [rerun|values]
// `rerun` takes only Jenkins' 用同样参数再跑 shots: 1280x800 and 728x900, dark and light, `{screen}-{1280|728}-{theme}.png`.
// `values` takes only the card of 读取 Vault 的值 (an AI reads chosen Vault values): 1440x900 and 900x600, light and
// dark, once in English, and its end at 900x600, `{screen}-{1440|900}-{theme}.png`.
// `facts` takes the AI confirm popup in look A (one sentence, 环境 / 服务·对象 / 动作) for the operations of the 12-24
// brief, from Rust's golden fixtures: 1440x900 light and dark in Chinese; the Argo restart also in English and at
// 900x600; the tallest cards at 900x600 too; one with 详情 open, one with the 1-hour box ticked; a REST send (its whole
// address) and a Jenkins receipt (a used idempotency key: no 1-hour box) at both sizes.
// `facts-{fixture}[-en|-more|-remember]-{1440|900}-{theme}.png`.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from '@playwright/test'

const base = process.argv[2] ?? 'http://127.0.0.1:1447'
const out = process.argv[3] ?? 'docs/upgrade/final/shots'
const only = process.argv[4] ?? null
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

if (!only) for (const theme of ['light', 'penguin']) {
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
    // The place is a list that is always there (no dropdown to open): pick another environment from it.
    const other = p.locator('[data-testid="ops-place"] [data-testid="sites-env"][aria-selected="false"]').first()
    const picked = `${await other.getAttribute('data-site')} · ${await other.getAttribute('data-env')}`
    await other.click()
    return { picked, chosen: await p.locator('[data-testid="ops-place"] [data-testid="sites-env"][aria-selected="true"]').count() }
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

  await run(theme, 'argocd', 'module=vault&system=argocd&site=CP&env=QAT', async (p) => { await p.getByTestId('argo-app-bar').waitFor() })
  await run(theme, 'jenkins', 'module=vault&system=jenkins', async (p) => {
    // Nothing opens until a build is picked.
    await p.getByTestId('jenkins-build-row').first().click()
    await p.getByTestId('jenkins-console').waitFor()
    // The sites list stays on Jenkins too (D5): 1 = drawn, 0 = gone.
    return { sitesList: await p.getByTestId('ops-place').count() }
  })
  await run(theme, 'settings-sites', 'module=vault', async (p) => { await p.evaluate(() => { location.hash = '#settings/sites' }); await p.getByTestId('site-list').waitFor() })
  await run(theme, 'ai-permissions', 'module=vault', async (p) => { await p.evaluate(() => { location.hash = '#settings/sites' }); await p.getByTestId('site-list').waitFor(); await p.getByTestId('settings-nav-ai-permissions').click(); await p.getByTestId('ai-permissions').waitFor() })
  await run(theme, 'confirm', 'module=vault&system=argocd&site=CP&env=QAT&confirm=1', async (p) => {
    await p.getByTestId('argo-app-bar').waitFor()
    await p.getByRole('alertdialog').or(p.getByRole('dialog')).first().waitFor()
  })
  await run(theme, 'network-popup', 'module=vault&system=argocd&site=CP&env=UAT&net=down', async (p) => { await p.getByTestId('network-pill').click(); await p.getByTestId('network-table').waitFor() })
  await run(theme, 'network-card', 'module=vault&system=jenkins&net=down', async (p) => { await p.getByTestId('network-down-card').waitFor() })
}

// The Vault page's "更改 AI 权限" link (#settings/ai-permissions) followed from the module: where does it land?
if (!only) await run('light', 'vault-change-ai-link', 'module=vault&system=vault&site=CP&env=UAT', async (p) => {
  await p.getByTestId('vault-lane-row').first().click()
  await p.getByTestId('vault-secret-row').nth(1).click()
  await p.getByTestId('vault-json').waitFor()
  await p.getByRole('link', { name: /更改 AI 权限/ }).click()
  await p.waitForTimeout(1500)
  return { hash: await p.evaluate(() => location.hash), permissionsShown: await p.getByTestId('ai-permissions').count() }
})

// 用同样参数再跑 (Jenkins), on build #241 of the job the page opens on. `opened` is how long the popup took from the
// click to its first frame (a performance mark in the page); `fits` (728 wide), whether the page scrolls sideways.
async function rerunShot(screen, query, steps, { sizes = [[1280, 800], [728, 900]], themes = ['dark', 'light'], place = 'module=vault&system=jenkins' } = {}) {
  for (const theme of themes) {
    for (const [width, height] of sizes) {
      const page = await browser.newPage({ viewport: { width, height } })
      page.setDefaultTimeout(15_000)
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      const file = join(out, `${screen}-${width}-${theme}.png`)
      try {
        await page.goto(`${base}/e2e/final-design-harness.html?theme=${theme}&${place}&${query}`)
        const facts = (await steps(page)) ?? {}
        await page.waitForTimeout(500)
        if (width < 1000) facts.fits = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
        await page.screenshot({ path: file })
        notes.push({ theme, name: screen, width, ok: true, errors, ...facts })
      } catch (error) {
        await page.screenshot({ path: file.replace('.png', '-FAILED.png') }).catch(() => {})
        notes.push({ theme, name: screen, width, ok: false, error: String(error).slice(0, 300), errors })
      }
      await page.close()
    }
  }
}
const row = (p, n) => p.locator(`[data-testid="jenkins-build-row"][aria-label^="#${n} "]`)
const popup = async (p) => {
  await row(p, 241).hover()
  const opened = await p.evaluate(() => new Promise((resolve) => {
    const shown = () => document.querySelector('[data-testid="jenkins-rerun-dialog"]')
    const start = performance.now()
    const watch = new MutationObserver(() => { if (shown()) { watch.disconnect(); requestAnimationFrame(() => resolve(Math.round(performance.now() - start))) } })
    watch.observe(document.body, { childList: true, subtree: true })
    document.querySelector('[data-testid="jenkins-build-row"][aria-label^="#241 "]').parentElement.querySelector('[data-testid="jenkins-rerun-row"]').click()
  }))
  return { opened }
}
// In the open popup or form, the lowest contrast (WCAG) of the amber and red words on what lies behind them and where
// it is, as they are (`warnInk`, `badInk`) and as the plain status colours were (`warnWas`, `badWas`); null where none.
const inks = (p) => p.evaluate(() => {
  const paint = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
  const rgb = (css) => { paint.fillStyle = '#010203'; paint.fillStyle = css; paint.clearRect(0, 0, 1, 1); paint.fillRect(0, 0, 1, 1); const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data; return a ? [r, g, b] : null }
  const lum = ([r, g, b]) => [r, g, b].map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0)
  const behind = (el) => { for (let at = el; at; at = at.parentElement) { const c = rgb(getComputedStyle(at).backgroundColor); if (c) return c } return [255, 255, 255] }
  const ratio = (el) => { const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(behind(el))]; return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) }
  const was = (el, css) => { const probe = el.appendChild(document.createElement('span')); probe.style.color = css; const r = ratio(probe); probe.remove(); return r }
  const low = (selector, f) => {
    const all = [...document.querySelectorAll(`[aria-modal="true"] ${selector}`)].map((el) => [Math.round(f(el) * 100) / 100, el.textContent.trim().slice(0, 30)])
    return all.length ? all.reduce((a, b) => (b[0] < a[0] ? b : a)) : null
  }
  return { warnInk: low('[class*="pg-ly-warn-ink"]', ratio), warnWas: low('[class*="pg-ly-warn-ink"]', (el) => was(el, 'var(--color-warning)')),
    badInk: low('[class*="pg-ly-bad-ink"]', ratio), badWas: low('[class*="pg-ly-bad-ink"]', (el) => was(el, 'var(--color-destructive)')) }
})
const checked = async (p) => {
  const facts = await popup(p)
  await p.waitForFunction(() => !document.querySelector('[data-testid="jenkins-rerun-summary"]')?.className.includes('pg-working'))
  return { ...facts, summary: await text(p, 'jenkins-rerun-summary'), ...await inks(p) }
}
if (!only || only === 'rerun') {
  await rerunShot('row-hover', 'rerun=same', async (p) => { await row(p, 241).hover() })
  await rerunShot('console-button', 'rerun=same', async (p) => { await row(p, 241).click(); await p.getByTestId('jenkins-rerun').waitFor() })
  for (const mode of ['same', 'mixed', 'blocked', 'file']) await rerunShot(`popup-${mode}`, `rerun=${mode}`, checked)
  await rerunShot('popup-failed', 'rerun=failed', async (p) => { const facts = await popup(p); await p.getByTestId('jenkins-rerun-problem').waitFor(); return facts })
  await rerunShot('edit-form', 'rerun=same', async (p) => {
    await checked(p)
    await p.getByTestId('jenkins-rerun-edit').click()
    await p.getByTestId('jenkins-params').waitFor()
    await p.getByTestId('jenkins-param-VERSION').locator('input').fill('3.4.2')
  })
  await rerunShot('new-row', 'rerun=same', async (p) => {
    await checked(p)
    await p.getByTestId('jenkins-rerun-start').click()
    await row(p, 242).waitFor()
    return { row: await row(p, 242).innerText() }
  })
  await rerunShot('ai-card', 'rerun=same&confirm=rerun', async (p) => { await p.getByTestId('ai-confirm-title').waitFor() })
  // By keyboard only: 再跑 on the row, Enter; 先改一下, Enter. The field to fix holds the cursor (`activeIsVersion`).
  await rerunShot('blocked-form', 'rerun=blocked', async (p) => {
    await row(p, 241).locator('..').getByTestId('jenkins-rerun-row').focus()
    await p.keyboard.press('Enter')
    await p.waitForFunction(() => document.querySelector('[data-testid="jenkins-rerun-summary"]')?.className.includes('pg-working') === false)
    await p.getByTestId('jenkins-rerun-edit').focus()
    await p.keyboard.press('Enter')
    await p.getByTestId('jenkins-params').waitFor()
    await p.waitForTimeout(400)
    // The toast naming the picks Jenkins no longer has leaves the form's 刷新 and × free (`toastClear`; null: no toast).
    const toastClear = await p.evaluate(() => {
      const toast = document.querySelector('[data-testid="notification"]')?.getBoundingClientRect()
      const form = [...document.querySelectorAll('[aria-modal="true"]')].pop()
      const buttons = [form.querySelector('[data-testid="jenkins-form-refresh"]'), form.querySelector('[data-pg-close]')].map((b) => b.getBoundingClientRect())
      return toast ? buttons.every((b) => toast.bottom <= b.top || toast.top >= b.bottom || toast.right <= b.left || toast.left >= b.right) : null
    })
    return { activeIsVersion: await p.evaluate(() => document.activeElement?.id === 'jenkins-param-input-VERSION'), toastClear, ...await inks(p) }
  })
  // The plain 构建 form, a centred popup at 728 too (plan §1.2 item 8).
  await rerunShot('build-form', 'rerun=same', async (p) => { await p.getByTestId('jenkins-trigger').click(); await p.getByTestId('jenkins-params').waitFor() })
}

// 读取 Vault 的值: the card Rust writes when an AI asks to read chosen Vault values (never a value on it).
// `title` and `never` (asked every time: no "1 hour" box) are the words on screen. Shot once its buttons have armed
// (750 ms), so they look the same in every picture.
if (!only || only === 'values') {
  const at = { sizes: [[1440, 900], [900, 600]], themes: ['light', 'dark'], place: 'module=vault&system=vault&site=CP&env=UAT' }
  const card = async (p) => { await p.locator('[data-testid="ai-confirm-allow"]:enabled').waitFor(); return { title: await text(p, 'ai-confirm-title'), never: await text(p, 'ai-confirm-never') } }
  await rerunShot('values-card', 'confirm=values', card, at)
  await rerunShot('values-card-en', 'confirm=values&lang=en', card, { ...at, sizes: [[1440, 900]], themes: ['light'] })
  // The smallest window shows the card's start; its end (the key names) is one scroll down.
  await rerunShot('values-card-end', 'confirm=values', async (p) => { const facts = await card(p); await p.getByTestId('ai-confirm-body').evaluate((body) => body.scrollTo(0, body.scrollHeight)); return facts }, { ...at, sizes: [[900, 600]] })
}

// The confirm popup's first screen, look A. `sentence`, `place`, `object`, `action`: the words on screen; `strip`: the
// rows under the cells; `loud`: the 注意/小心 lines outside 详情; `fits`: no sideways scroll; `clipped`: whether the popup
// runs past the window (its own scroller takes the rest).
if (!only || only === 'facts') {
  const at = { sizes: [[1440, 900]], themes: ['light', 'dark'], place: 'module=vault&system=vault&site=CP&env=UAT' }
  const card = async (p) => {
    await p.locator('[data-testid="ai-confirm-allow"]:enabled').waitFor()
    return {
      sentence: await text(p, 'ai-confirm-title'), place: await text(p, 'ai-confirm-fact-place'), object: await text(p, 'ai-confirm-fact-object'),
      action: await text(p, 'ai-confirm-fact-action'), strip: await text(p, 'ai-confirm-strip'),
      loud: await p.evaluate(() => [...document.querySelectorAll('[data-testid="ai-confirm-warning"]')].filter((el) => !el.closest('[data-testid="ai-confirm-more"]')).length),
      clipped: await p.evaluate(() => { const box = document.querySelector('[aria-modal="true"]')?.getBoundingClientRect(); return box ? box.bottom > innerHeight || box.top < 0 : null }),
      fits: await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
    }
  }
  for (const name of ['argocd-restart', 'argocd-sync', 'jenkins-trigger-branch', 'vault-patch', 'vault-create', 'vault-read-values', 'pulsar-send']) {
    await rerunShot(`facts-${name}`, `confirm=fx:${name}`, card, at)
  }
  await rerunShot('facts-argocd-restart-en', 'confirm=fx:argocd-restart&lang=en', card, at)
  await rerunShot('facts-argocd-restart', 'confirm=fx:argocd-restart', card, { ...at, sizes: [[900, 600]] })
  // The tallest first screens at the smallest window (REVIEW-2 S5): Pulsar (two notices and a body), a Vault create
  // (760 wide), a 1000-character job (the header is bounded), the Jenkins rerun (every parameter); `buttons`: both
  // buttons inside the window.
  // `loudSeen`: how many of the `loud` lines sit between header and footer without scrolling (RECHECK-A A2); `cut`: the
  // cells whose text does not fit their box (a value scrolls in its cell only past 6 lines, RECHECK-A A1); `remember`:
  // whether the 1-hour box is drawn.
  const sized = async (p) => ({
    ...await card(p),
    buttons: await p.evaluate(() => [...document.querySelectorAll('[data-testid="ai-confirm-reject"], [data-testid="ai-confirm-allow"]')].every((b) => { const r = b.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight })),
    loudSeen: await p.evaluate(() => {
      const box = (s) => document.querySelector(`[data-testid="ai-confirm"] ${s}`).getBoundingClientRect()
      const [top, bottom] = [box('header').bottom, Math.min(box('footer').top, innerHeight)]
      return [...document.querySelectorAll('[data-testid="ai-confirm-warning"]')].filter((el) => !el.closest('[data-testid="ai-confirm-more"]')).filter((el) => { const r = el.getBoundingClientRect(); return r.top >= top - 1 && r.bottom <= bottom + 1 }).length
    }),
    cut: await p.evaluate(() => [...document.querySelectorAll('[data-testid="ai-confirm-title"], [data-testid^="ai-confirm-fact-"][data-testid$="-value"], [data-testid="ai-confirm-derived"], [data-testid="ai-confirm-object-sub"], [data-testid="ai-confirm-badge"]')].filter((el) => el.scrollHeight > el.clientHeight + 1).map((el) => el.getAttribute('data-testid'))),
    remember: await p.locator('[data-testid="ai-confirm-remember"]').count() > 0,
    // A cut value says so (RECHECK-KP K3): the cells with a fade and 「…展开」 under them.
    shows: await p.evaluate(() => [...document.querySelectorAll('[data-testid^="ai-confirm-fact-"][data-testid$="-whole"]')].map((el) => [el.getAttribute('data-testid'), el.textContent, !!document.querySelector(`[data-testid="${el.getAttribute('data-testid').replace(/-whole$/, '-fade')}"]`)])),
  })
  for (const name of ['pulsar-send', 'vault-create', 'jenkins-abort-long', 'jenkins-rerun', 'rest-send', 'jenkins-receipt']) await rerunShot(`facts-${name}`, `confirm=fx:${name}`, sized, { ...at, sizes: [[900, 600]] })
  for (const name of ['jenkins-abort-long', 'rest-send', 'jenkins-receipt']) await rerunShot(`facts-${name}`, `confirm=fx:${name}`, sized, at)
  // 「…展开」 pressed: the whole job name in place, scrolling in its cell, the buttons still in the window (RECHECK-KP K3).
  await rerunShot('facts-jenkins-abort-long-whole', 'confirm=fx:jenkins-abort-long', async (p) => {
    const facts = await sized(p)
    await p.locator('[data-testid^="ai-confirm-fact-"][data-testid$="-whole"]').first().click()
    await p.waitForTimeout(300)
    return { ...facts, ...await sized(p), expanded: await p.locator('[aria-expanded="true"][data-testid$="-whole"]').count() }
  }, { ...at, sizes: [[900, 600]] })
  // The 1-hour box ticked: what it covers shows on the first screen, Allow says so (REVIEW-1 S6).
  await rerunShot('facts-jenkins-trigger-branch-remember', 'confirm=fx:jenkins-trigger-branch', async (p) => {
    const facts = await card(p)
    await p.getByTestId('ai-confirm-remember').check()
    await p.waitForTimeout(300)
    return { ...facts, allow: await text(p, 'ai-confirm-allow'), scope: await text(p, 'ai-confirm-scope') }
  }, { ...at, themes: ['light'] })
  await rerunShot('facts-argocd-restart-more', 'confirm=fx:argocd-restart', async (p) => {
    const facts = await card(p)
    await p.getByTestId('ai-confirm-more').locator('summary').first().click()
    await p.waitForTimeout(300)
    return { ...facts, open: await p.getByTestId('ai-confirm-more').evaluate((el) => el.open) }
  }, { ...at, themes: ['light'] })
}

await browser.close()
writeFileSync(join(out, 'final-screenshots.json'), `${JSON.stringify(notes, null, 2)}\n`)
console.log(JSON.stringify(notes.map(({ theme, name, ok, error, errors }) => ({ theme, name, ok, error, errors: errors.length ? errors : undefined }))))
