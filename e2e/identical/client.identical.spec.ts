import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test, type Page } from '@playwright/test'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

import { acceptedDeviationBoxes } from './accepted-deviations'
import { ADDRESS, envName, KEYCHAIN_HELD, type IdenticalAnswer, type IdenticalSetup, type PlaceEnv } from './fixture'

// Pixel check of Penguin's Client against the reference shots (docs/upgrade/reference/client: the PNGs and
// manifest.json, which lists every state, how it was reached, the fixture data and the organization-only boxes).
// Each state is reached here the same way, on the real App in the identical harness (harness.tsx), fed the same
// fixture data through Penguin's backend shapes (fixture.ts) and, for gRPC-Web, at the adapter's call boundary.
// Same viewports, themes, browsers, language, locale, time zone, frozen clock, animations off and fonts loaded.
// Each shot is compared twice with pixelmatch: raw, after the manifest's organization-only boxes (and only those)
// are painted out on both sides, and accepted, after the owner's accepted deviations (accepted-deviations.ts) are
// painted out as well. Output per state: docs/upgrade/day3/pixel-review/<state>/{penguin,diff,diff-accepted}-<variant>.png
// and numbers-<variant>.json; summary.md is written by summarize.ts (global teardown).
// Run: pnpm exec playwright test -c e2e/identical/playwright.config.ts

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const REFERENCE = join(ROOT, 'docs', 'upgrade', 'reference', 'client')
export const OUT = process.env['IDENTICAL_CLIENT_OUT'] ?? join(ROOT, 'docs', 'upgrade', 'day3', 'pixel-review') // a later run's folder: IDENTICAL_CLIENT_OUT
export const THRESHOLD_RATIO = 0.001
const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 1440, height: 900 }]
const NOW = new Date('2026-11-02T09:00:00Z')
const MASK = [255, 0, 255, 255] as const

interface Box { name: string; x: number; y: number; width: number; height: number }
interface ManifestState { name: string; removedInPenguin: string | null; images: Record<string, { theme: string; viewport: string; browser: string; orgOnly: Box[] }> }
const MANIFEST = JSON.parse(readFileSync(join(REFERENCE, 'manifest.json'), 'utf8')) as { states: ManifestState[] }

// ---------------------------------------------------------------------------------------------------------------
// Fixtures: the reference fixture data (manifest `api` and `steps`), with the source product's header prefix as
// Penguin's own (`x-penguin-*`).

const KEY = 'ab'.repeat(32)
const own = (pair: string, more: Array<{ key: string; value: string }> = []): PlaceEnv => {
  const [site, environment] = pair.split('/') as [string, string]
  return { site, environment, variables: [...ADDRESS, ...more] }
}
// An identity as Penguin stores it: the service name, and the key's marker (the key itself is in the keychain).
const identity = (service: string) => [{ key: `HMAC_${service.toUpperCase()}_SERVICE`, value: service }, { key: `HMAC_${service.toUpperCase()}_KEY`, value: KEYCHAIN_HELD }]
const DEFAULT_OWN = [own('CP/QAT'), own('CP/UAT'), own('CP/STRESS')]

const NETWORK_OK = { url: 'http://127.0.0.1:8080', target: '127.0.0.1:8080', scope: 'LOOPBACK', reachable: true, attempts_ms: [3, 2, 2], attempts: 3, latency_ms: 2, download_bytes: 262144, download_mbps: 812.4, error: null }
/** The reference failed check's target, as the tab's environment address (Penguin works the target out of it). */
const UNREACHABLE_ADDRESS = 'http://10.9.9.9:8080'
const NETWORK_FAIL = { url: UNREACHABLE_ADDRESS, target: '10.9.9.9:8080', scope: 'PRIVATE', reachable: false, attempts_ms: [], attempts: 3, latency_ms: null, download_bytes: 0, download_mbps: null, error: 'connect ETIMEDOUT 10.9.9.9:8080' }

type Call = Record<string, unknown>
const BASE_CALL: Call = {
  protocol: 'GRPC_WEB', package_name: '@snsoft/demo-grpc-web', package_version: '1.0.0', target_url: 'http://127.0.0.1:8080', operation: '/demo/demo.Auth/SendSmsCode', request: {},
  outcome: 'COMPLETED', status: 'OK', status_code: 0, error: null, body_truncated: false, duration_ms: 42, created_at_ms: NOW.getTime(),
}
const PLAYER_BODY = JSON.stringify({ baseResponse: { status: 'STATUS_SUCCESS', message: '' }, data: { playerId: 'p-1', nickname: 'player-1', vip: true, balance: { currency: 'MYR', amount: 1037.5 }, tags: ['vip', 'kyc-ok'], lastLoginAt: null } })
const SUCCESS: Call = { ...BASE_CALL, body: PLAYER_BODY, headers: { 'x-penguin-http-status': '200', 'content-type': 'application/grpc-web+proto', 'grpc-status': '0' } }
const MANY_HEADERS: Call = {
  ...BASE_CALL,
  body: JSON.stringify({ baseResponse: { status: 'STATUS_SUCCESS' }, data: { players: Array.from({ length: 40 }, (_, i) => ({ playerId: `p-${i + 1}`, nickname: `player-${i + 1}`, balance: { currency: 'MYR', amount: 1000 + i * 37.5 }, tags: ['vip', 'kyc-ok'] })) } }),
  headers: {
    'x-penguin-http-status': '200', 'x-penguin-http-version': 'HTTP/2.0', 'x-penguin-id': 'penguin-00000000-0000-4000-8000-000000000042',
    'content-type': 'application/grpc-web+proto', 'x-penguin-content-type': 'application/grpc-web+proto', 'x-penguin-content-length': '18234',
    'x-penguin-grpc-status': '0', 'x-penguin-response-bytes': '18234', 'x-penguin-request-url': 'https://players.example.test/player.Player/getPlayerProfile',
    'x-penguin-protocol': 'grpc-web+proto', 'grpc-status': '0', server: 'envoy',
  },
}
const FAILED_GRPC: Call = { ...BASE_CALL, protocol: 'GRPC', status: 'gRPC 12', status_code: 12, error: '12 UNIMPLEMENTED: Received HTTP status code 404', body: JSON.stringify({ code: 12, details: 'Received HTTP status code 404', metadata: {} }), headers: {} }
const UNAVAILABLE: Call = { ...BASE_CALL, outcome: 'FAILED', status: 'UNAVAILABLE', status_code: 14, error: '14 UNAVAILABLE: No connection established. Last error: connect ECONNREFUSED 127.0.0.1:8080', body: '', headers: {} }
const TIMED_OUT: Call = { ...BASE_CALL, outcome: 'TIMED_OUT', status: 'DEADLINE_EXCEEDED', status_code: 4, error: 'Deadline exceeded after 20000 ms', body: '', headers: {}, duration_ms: 20000 }
const SDK_SUCCESS: Call = { ...BASE_CALL, protocol: 'SDK', package_name: '@snsoft/js-sdk', operation: 'Player.getPlayerProfile', body: PLAYER_BODY, headers: {} }
const SIGNED: Call = { ...BASE_CALL, protocol: 'GRPC', package_name: '@snsoft/demo-grpc', body: JSON.stringify({ sent: true }), headers: {}, hmac_enabled: true, signed: true }
const BUSINESS_ERROR: Call = { ...BASE_CALL, body: JSON.stringify({ baseResponse: { status: 'STATUS_INVALID_PARAMETER', message: 'phone must be E.164' }, data: null }), headers: { 'x-penguin-http-status': '200' } }
// 300 lines; "APP" twice, "app" once, "appId apps" every 50 lines.
const FIND_BODY = JSON.stringify(Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`line${i}`, i === 10 || i === 290 ? 'APP' : i === 150 ? 'app' : i % 50 === 0 ? 'appId apps' : 'value'])))

const REQUEST_FILE = {
  format: 'penguin-request', version: 1, name: 'Send a code',
  definition: { protocol: 'grpc', package: { name: '@snsoft/demo-grpc', version: '1.2.0' }, url: 'http://localhost:50051', service_path: '/demo/demo.Auth/SendSmsCode', method_full_name: 'demo.Auth.SendSmsCode', body: '{"phone":"1"}', metadata: [{ key: 'x-env-tag', value: 'file', enabled: true }] },
}

// ---------------------------------------------------------------------------------------------------------------
// The gRPC-Web call, answered where the adapter hands it to Penguin's client (src/lib/grpc-web-client.ts), in the
// shape Penguin's client returns: COMPLETED is OK, a failed outcome is Penguin's ERROR, a hang waits for the abort
// (the adapter's own timeout or cancel).
const GRPC_WEB_CLIENT = `
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function call(params, signal) {
  const now = await window.__identicalAnswer()
  if (now.hang || now.call?.outcome === 'TIMED_OUT') {
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new DOMException('Request cancelled', 'AbortError'))))
  }
  // A request refused before anything is sent, as Penguin's proxy shim reports it: no fetch was made.
  if (now.apiError) return { status: 'ERROR', statusCode: 0, body: '', headers: { 'x-penguin-fetch-called': 'false' }, duration: 0, error: now.apiError.error.message }
  const record = now.call
  await wait(record.duration_ms)
  if (record.outcome !== 'COMPLETED') return { status: 'ERROR', statusCode: record.status_code, body: record.body, headers: record.headers, duration: record.duration_ms, error: record.error ?? undefined }
  return { status: 'OK', statusCode: 200, body: record.body, headers: record.headers, duration: record.duration_ms }
}
export const callGrpcWeb = call
export const callConnect = call
`

// ---------------------------------------------------------------------------------------------------------------
// The page.

interface Options { own?: PlaceEnv[]; memory?: Record<string, unknown> }

async function open(page: Page, options: Options = {}): Promise<IdenticalAnswer> {
  const answer: IdenticalAnswer = { call: SUCCESS, network: NETWORK_OK, registry: 'ok' }
  await page.exposeBinding('__identicalAnswer', () => answer)
  await page.route((url) => url.pathname === '/src/lib/grpc-web-client.ts', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: GRPC_WEB_CLIENT }))
  const setup: IdenticalSetup = { theme: 'light', envs: options.own ?? DEFAULT_OWN, ...(options.memory ? { memory: options.memory } : {}) }
  await page.addInitScript((value) => { (window as unknown as { __IDENTICAL_SETUP__: unknown }).__IDENTICAL_SETUP__ = value }, setup)
  await page.clock.install({ time: NOW })
  await page.goto('/e2e/identical/harness.html')
  await expect(page.getByTestId('client-page').getByRole('status')).toContainText('Penguin loaded', { timeout: 30_000 })
  return answer
}

const chip = (page: Page) => page.getByTestId('client-protocol-chip')
async function protocol(page: Page, label: 'GRPC-WEB' | 'GRPC' | 'SDK'): Promise<void> {
  const want = label === 'GRPC-WEB' ? /GRPC-WEB/ : new RegExp(`^${label}$`)
  for (let attempt = 0; attempt < 3 && !want.test((await chip(page).innerText()).trim()); attempt += 1) await page.keyboard.press('ControlOrMeta+e')
  await expect(chip(page)).toHaveText(want)
}
const tree = (page: Page) => page.getByRole('list', { name: 'Services and methods' })
async function expand(page: Page, pkg: RegExp, service: string): Promise<void> {
  await tree(page).getByRole('button', { name: pkg }).first().click()
  await tree(page).getByTitle(service).click()
}
async function pick(page: Page, pkg: RegExp, service: string, name: string): Promise<void> {
  await expand(page, pkg, service)
  await tree(page).getByRole('button', { name, exact: true }).click()
}
const grpcWebMethod = (page: Page) => pick(page, /^demo-grpc-web\b/, 'demo.Auth', 'SendSmsCode')
async function grpcMethod(page: Page): Promise<void> { await protocol(page, 'GRPC'); await pick(page, /^demo-grpc\b/, 'demo.Auth', 'SendSmsCode') }
async function sdkMethod(page: Page): Promise<void> { await protocol(page, 'SDK'); await pick(page, /^js-sdk\b/, 'Player', 'getPlayerProfile') }
const sendButton = (page: Page) => page.getByTestId('client-url-bar').getByRole('button', { name: 'Send', exact: true })
async function send(page: Page, chipText?: string | RegExp): Promise<void> {
  await sendButton(page).click()
  if (chipText) await expect(page.getByTestId('client-status-chip')).toHaveText(chipText, { timeout: 15_000 })
  else await expect(page.getByTestId('client-transport-status').or(page.getByTestId('client-status-chip')).first()).toBeVisible({ timeout: 15_000 })
}
const dialog = (page: Page, name: string | RegExp) => page.getByRole('dialog', { name })
const hmac = (page: Page) => page.getByRole('switch', { name: 'Sign this request with HMAC' })
const signing = (page: Page) => dialog(page, 'Request signing')
/** The tab's site, then its environment. Penguin has one site, "This machine"; see envName for the environment. */
async function choosePlace(page: Page, site: string, environment: string): Promise<void> {
  await page.getByTestId('client-place-site').getByRole('button').first().click()
  await page.getByRole('option', { name: 'This machine', exact: true }).click()
  await page.getByTestId('client-place-environment').getByRole('button').first().click()
  await page.getByRole('option', { name: envName(site, environment), exact: true }).click()
}

// ---------------------------------------------------------------------------------------------------------------
// The states, as the manifest's steps describe them.

interface State {
  name: string
  options?: Options
  keepMouse?: boolean
  reach(page: Page, answer: IdenticalAnswer): Promise<void>
}

const SIGNING_ENVS = [own('CP/QAT', [...identity('admin'), ...identity('cashier'), { key: 'HMAC_REPORT_SERVICE', value: 'report' }]), own('CP/UAT')]
const SIGNING_MEMORY = { hmac_enabled: true, signing_service: '{{ HMAC_ADMIN_SERVICE }}', signing_key: { variable: '{{ HMAC_ADMIN_KEY }}' } }

async function installerOpen(page: Page): Promise<void> {
  await page.keyboard.press('ControlOrMeta+s')
  await expect(page.getByTestId('client-package-result-count')).toHaveText(/^\d+ results?$/)
  // The reference's list was its server's one answer, so its shots show the refresh idle. Penguin can show its kept
  // list first while the registry read runs ("Updating"); wait for that read to land, as the reference's had. A
  // missing mark alone proves nothing (it may not have shown yet): the fixture's answer must have been given first.
  await expect.poll(() => page.evaluate(() => window.__identicalRegistryAnswers ?? 0), { timeout: 10_000 }).toBeGreaterThan(0)
  await expect(page.getByTestId('client-package-refreshing')).toHaveCount(0, { timeout: 10_000 })
}
const installerHeading = (page: Page) => page.getByTestId('client-package-installer').getByRole('heading', { name: 'Install packages' }).click()
async function diagnosticsMenu(page: Page, item: string | RegExp): Promise<void> {
  await page.getByLabel('Response', { exact: true }).getByRole('button', { name: 'Diagnostics', exact: true }).click()
  await page.getByRole('menuitem', { name: item }).click()
}

const STATES: State[] = [
  { name: 'empty-grpc-web', reach: async (page) => { await protocol(page, 'GRPC-WEB') } },
  { name: 'empty-grpc', reach: async (page) => { await protocol(page, 'GRPC') } },
  { name: 'empty-sdk', reach: async (page) => { await protocol(page, 'SDK') } },
  { name: 'tree-expanded', reach: async (page) => { await expand(page, /^demo-grpc-web\b/, 'demo.Auth'); await expect(tree(page).getByRole('button', { name: 'SendSmsCode', exact: true })).toBeVisible() } },
  { name: 'method-selected-grpc-web', reach: async (page) => { await grpcWebMethod(page) } },
  { name: 'method-selected-grpc', reach: async (page) => { await grpcMethod(page) } },
  { name: 'method-selected-sdk', reach: async (page) => { await sdkMethod(page) } },
  { name: 'transport-connect', reach: async (page) => { await grpcWebMethod(page); await page.getByTestId('client-transport-flip').click(); await expect(page.getByTestId('client-transport-flip')).toContainText(/connect/i) } },
  { name: 'headers-menu-open', keepMouse: true, reach: async (page) => { await grpcWebMethod(page); await page.getByRole('button', { name: 'More header options' }).click(); await expect(page.getByRole('menu', { name: 'Header options' })).toBeVisible() } },
  { name: 'headers-filled', reach: async (page) => {
    await grpcWebMethod(page)
    await page.getByRole('button', { name: 'Add metadata' }).click()
    const keys = page.getByLabel(/^Metadata key \d+$/)
    const values = page.getByLabel(/^Metadata value \d+$/)
    const last = (await keys.count()) - 1
    await keys.nth(last).fill('x-trace-id')
    await values.nth(last).fill('trace-42')
    await values.first().fill('Bearer demo-token')
    await page.getByRole('checkbox').first().check()
  } },
  { name: 'body-editor-filled', reach: async (page) => { await grpcWebMethod(page); await page.getByLabel('Request body').fill(JSON.stringify({ phone: '+60123456789', countryCode: 'MY', channel: 'SMS', retry: 2, tags: ['vip', 'new'], active: true, note: null }, null, 2)); await page.mouse.click(2, 2) } },
  { name: 'body-editor-issues', reach: async (page) => { await grpcWebMethod(page); await page.getByLabel('Request body').fill('{\n  "phone": 60123,\n  "unknownField": true,\n  "retry": "two"\n}'); await page.mouse.click(2, 2) } },
  { name: 'body-editor-invalid-json', reach: async (page) => { await grpcWebMethod(page); await page.getByLabel('Request body').fill('{\n  "phone": \n'); await page.waitForTimeout(800); await page.mouse.click(2, 2) } },
  { name: 'url-variables-list', keepMouse: true, reach: async (page) => { const url = page.getByRole('combobox', { name: 'URL' }); await url.fill(''); await url.pressSequentially('{{'); await expect(page.getByTestId('variable-list')).toBeVisible() } },
  { name: 'response-sending', reach: async (page, answer) => { answer.hang = true; await grpcWebMethod(page); await sendButton(page).click(); await expect(page.getByTestId('client-url-bar').getByRole('button', { name: /Sending/ })).toBeVisible() } },
  { name: 'response-success', reach: async (page) => { await grpcWebMethod(page); await send(page, /^OK/) } },
  { name: 'response-business-error', reach: async (page, answer) => { answer.call = BUSINESS_ERROR; await grpcWebMethod(page); await send(page) } },
  { name: 'response-headers', reach: async (page, answer) => { answer.call = MANY_HEADERS; await grpcWebMethod(page); await send(page, /^OK/); await expect(page.getByLabel('Response headers').getByRole('listitem')).toHaveCount(3) } },
  { name: 'response-headers-all', reach: async (page, answer) => { answer.call = MANY_HEADERS; await grpcWebMethod(page); await send(page, /^OK/); await page.getByRole('button', { name: /^Show all headers \(\d+\)$/ }).click() } },
  { name: 'response-failed-grpc-status', reach: async (page, answer) => { answer.call = FAILED_GRPC; await grpcMethod(page); await send(page, 'gRPC UNIMPLEMENTED (12)'); await expect(page.getByTestId('client-error-details')).toBeVisible() } },
  { name: 'response-error-unavailable', reach: async (page, answer) => { answer.call = UNAVAILABLE; await grpcWebMethod(page); await send(page) } },
  // The reference answered TIMED_OUT outright; Penguin times a call out itself at the tab's timeout (30 000 ms, the
  // reference tab's own timeout_ms and its app's default): run the clock to it.
  { name: 'response-timed-out', reach: async (page, answer) => { answer.call = TIMED_OUT; await grpcWebMethod(page); await sendButton(page).click(); await page.clock.runFor(30_000); await expect(page.getByTestId('client-transport-status').or(page.getByTestId('client-status-chip')).first()).toBeVisible({ timeout: 15_000 }) } },
  { name: 'response-call-refused', reach: async (page, answer) => {
    answer.apiError = { status: 400, error: { code: 'VALIDATION_FAILED', message: 'the request body is not valid JSON for demo.Auth.SendSmsCode', retryable: false } }
    await grpcWebMethod(page); await sendButton(page).click(); await page.waitForTimeout(600)
  } },
  { name: 'response-sdk-success', reach: async (page, answer) => { answer.call = SDK_SUCCESS; await sdkMethod(page); await send(page) } },
  { name: 'response-find', reach: async (page, answer) => {
    answer.call = { ...SUCCESS, body: FIND_BODY }
    await grpcWebMethod(page); await send(page, /^OK/)
    const response = page.getByLabel('Response', { exact: true })
    await response.getByRole('button', { name: 'Find in response' }).click()
    await response.getByLabel('Find in response text').fill('APP')
    await response.getByRole('button', { name: 'Match case' }).click()
    await response.getByLabel('Find in response text').press('Enter')
    await expect(response.getByTestId('client-find-count')).toHaveText('2 of 2')
  } },
  { name: 'response-menu-open', keepMouse: true, reach: async (page) => { await grpcWebMethod(page); await send(page, /^OK/); await page.getByLabel('Response', { exact: true }).getByRole('button', { name: 'Diagnostics', exact: true }).click(); await expect(page.getByRole('menu').first()).toBeVisible() } },
  { name: 'diagnostics-dialog', reach: async (page) => {
    await page.addInitScript(() => { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => undefined } }) })
    await grpcWebMethod(page); await send(page, /^OK/)
    await diagnosticsMenu(page, 'Copy diagnostics')
    await expect(dialog(page, 'Diagnostics').getByLabel('Diagnostics report')).toBeVisible()
  } },
  { name: 'diagnostics-mcp-call', reach: async (page) => { await grpcWebMethod(page); await send(page, /^OK/); await diagnosticsMenu(page, 'Copy MCP call'); await expect(dialog(page, 'MCP call')).toBeVisible() } },
  { name: 'diagnostics-grpcurl', reach: async (page, answer) => { answer.call = SIGNED; await grpcMethod(page); await send(page); await diagnosticsMenu(page, /grpcurl/i); await expect(dialog(page, 'grpcurl command')).toBeVisible() } },
  // Request signing (gRPC).
  { name: 'signing-new', reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click(); await expect(signing(page)).toBeVisible() } },
  { name: 'signing-invalid', reach: async (page) => {
    await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click()
    await signing(page).getByLabel('Service name', { exact: true }).fill('two words')
    await signing(page).getByLabel('Secret key', { exact: true }).fill('NOT-HEX')
    await expect(signing(page).getByRole('alert')).toHaveCount(2)
  } },
  { name: 'signing-ready', reach: async (page) => {
    await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click()
    await signing(page).getByLabel('Service name', { exact: true }).fill('admin')
    await signing(page).getByLabel('Secret key', { exact: true }).fill(KEY)
    await expect(signing(page).getByRole('button', { name: 'Save and turn on' })).toBeEnabled()
  } },
  { name: 'signing-service-list', keepMouse: true, options: { own: SIGNING_ENVS },
    reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click(); await signing(page).getByRole('button', { name: 'Service', exact: true }).click(); await expect(page.getByRole('option')).toHaveCount(3) } },
  { name: 'signing-picked', options: { own: SIGNING_ENVS },
    reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click(); await signing(page).getByRole('button', { name: 'Service', exact: true }).click(); await page.getByRole('option', { name: /^admin/ }).click(); await expect(signing(page).getByTestId('client-hmac-key-state')).toHaveText('Set') } },
  { name: 'signing-replace', options: { own: [own('CP/QAT', [...identity('admin')]), own('CP/UAT')] },
    reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click(); await signing(page).getByRole('button', { name: 'Service', exact: true }).click(); await page.getByRole('option', { name: /^admin/ }).click(); await signing(page).getByRole('button', { name: 'Replace', exact: true }).click(); await expect(signing(page).getByLabel('Secret key', { exact: true })).toHaveValue('') } },
  { name: 'signing-missing-key', options: { own: [own('CP/QAT', [...identity('admin'), { key: 'HMAC_REPORT_SERVICE', value: 'report' }]), own('CP/UAT')] },
    reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await hmac(page).click(); await signing(page).getByRole('button', { name: 'Service', exact: true }).click(); await page.getByRole('option', { name: /^report/ }).click(); await expect(signing(page).getByRole('button', { name: 'Save and turn on' })).toBeDisabled() } },
  { name: 'signing-no-place', reach: async (page) => {
    await grpcMethod(page)
    await page.getByTestId('client-place-site').getByRole('button').first().click()
    await page.getByRole('option', { name: 'Choose a site', exact: true }).click()
    await hmac(page).click()
    await expect(signing(page).getByTestId('client-hmac-blocked')).toBeVisible()
  } },
  { name: 'signing-on-signed-response', options: { own: [own('CP/QAT', identity('admin')), own('CP/UAT')], memory: SIGNING_MEMORY },
    reach: async (page, answer) => { answer.call = SIGNED; await grpcMethod(page); await choosePlace(page, 'CP', 'QAT'); await expect(hmac(page)).toHaveAttribute('aria-checked', 'true'); await send(page); await expect(page.getByTestId('client-signing-state')).toHaveText('Signed') } },
  { name: 'signing-note-missing-key', options: { own: [own('CP/QAT', identity('admin')), own('NP/QAT', [{ key: 'HMAC_ADMIN_SERVICE', value: 'admin' }])], memory: SIGNING_MEMORY },
    reach: async (page) => { await grpcMethod(page); await choosePlace(page, 'NP', 'QAT'); await expect(page.getByTestId('client-hmac-note')).toBeVisible() } },
  // Package installer.
  { name: 'installer', reach: async (page) => { await installerOpen(page); await installerHeading(page) } },
  { name: 'installer-search', reach: async (page) => {
    await installerOpen(page)
    await page.getByTestId('client-package-installer').getByLabel('Search packages', { exact: true }).fill('grpc')
    await page.waitForTimeout(300)
    await installerHeading(page)
  } },
  { name: 'installer-product-lines', keepMouse: true, reach: async (page) => {
    await installerOpen(page)
    await page.getByTestId('client-package-installer').getByRole('button', { name: 'Show product lines' }).click()
    await expect(page.getByRole('listbox', { name: /./ }).first()).toBeVisible()
  } },
  { name: 'installer-branch-no-match', reach: async (page) => {
    await installerOpen(page)
    await page.getByTestId('client-package-installer').getByLabel('Search branches', { exact: true }).fill('grpc')
    await page.waitForTimeout(300)
    await installerHeading(page)
  } },
  { name: 'installer-registry-down', reach: async (page, answer) => { answer.registry = 'down'; await page.keyboard.press('ControlOrMeta+s'); await expect(page.getByTestId('client-package-installer')).toBeVisible(); await page.waitForTimeout(800); await installerHeading(page) } },
  // Import.
  { name: 'import-empty', reach: async (page) => { await page.keyboard.press('ControlOrMeta+Shift+i'); await expect(dialog(page, 'Import from cURL or grpcurl')).toBeVisible(); await dialog(page, 'Import from cURL or grpcurl').getByLabel('cURL command or grpcurl command').blur() } },
  { name: 'import-curl-parsed', reach: async (page) => {
    await page.keyboard.press('ControlOrMeta+Shift+i')
    const box = dialog(page, 'Import from cURL or grpcurl')
    await box.getByLabel('cURL command or grpcurl command').fill(`curl -X POST 'http://127.0.0.1:8080/demo/demo.Auth/SendSmsCode' -H 'Content-Type: application/json' -H 'x-env-tag: qat' -H 'Authorization: Bearer demo-token' -d '{"phone":"+60123456789","channel":"SMS"}'`)
    await box.getByRole('button', { name: 'Parse' }).click()
    await expect(box.getByLabel('Parsed cURL')).toBeVisible()
  } },
  { name: 'import-grpcurl-parsed', reach: async (page) => {
    await page.keyboard.press('ControlOrMeta+Shift+i')
    const box = dialog(page, 'Import from cURL or grpcurl')
    await box.getByLabel('cURL command or grpcurl command').fill(`grpcurl -plaintext -H 'x-env-tag: from-grpcurl' -d '{"phone":"1"}' localhost:50051 demo.Auth/SendSmsCode`)
    await box.getByRole('button', { name: 'Parse' }).click()
    await expect(box.getByLabel('Parsed cURL')).toContainText('http://localhost:50051/demo.Auth/SendSmsCode')
  } },
  { name: 'import-package-offer', reach: async (page) => {
    await page.keyboard.press('ControlOrMeta+Shift+i')
    await dialog(page, 'Import from cURL or grpcurl').getByLabel('Open a request file').setInputFiles({ name: 'request.penguin.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(REQUEST_FILE)) })
    await expect(dialog(page, 'Package version needed')).toBeVisible()
  } },
  // Documents.
  { name: 'request-doc', reach: async (page) => { await grpcWebMethod(page); await page.keyboard.press('ControlOrMeta+d'); await expect(dialog(page, 'Request Documentation')).toBeVisible() } },
  { name: 'request-doc-with-response', reach: async (page) => { await grpcWebMethod(page); await send(page, /^OK/); await page.keyboard.press('ControlOrMeta+d'); await expect(page.getByTestId('client-doc-response')).toBeVisible() } },
  { name: 'proto-dialog', reach: async (page) => { await grpcWebMethod(page); await page.keyboard.press('ControlOrMeta+p'); await expect(dialog(page, 'Proto definitions')).toBeVisible(); await page.getByLabel('Search key names').blur() } },
  { name: 'proto-dialog-search', reach: async (page) => { await grpcWebMethod(page); await page.keyboard.press('ControlOrMeta+p'); await page.getByLabel('Search key names').fill('phone'); await page.getByLabel('Search key names').blur() } },
  { name: 'proto-dialog-no-matches', reach: async (page) => { await grpcWebMethod(page); await page.keyboard.press('ControlOrMeta+p'); await page.getByLabel('Search key names').fill('zzz'); await expect(page.getByTestId('client-proto-no-matches')).toBeVisible(); await page.getByLabel('Search key names').blur() } },
  // Network check.
  // The check's attempt times are held to the reference's (fixture.ts, holdablePerformance): the same numbers every run.
  { name: 'network-check', reach: async (page) => {
    await grpcWebMethod(page)
    await page.evaluate(() => window.__holdPerformance?.())
    await page.keyboard.press('ControlOrMeta+i')
    await expect(page.getByTestId('client-network-reachable')).toHaveText(/yes/i)
    await page.evaluate(() => window.__releasePerformance?.())
  } },
  { name: 'network-check-failed', options: { own: [{ ...own('CP/QAT'), variables: [{ key: 'URL', value: UNREACHABLE_ADDRESS }, ADDRESS[1]!] }, own('CP/UAT'), own('CP/STRESS')] }, reach: async (page, answer) => { answer.network = NETWORK_FAIL; await grpcWebMethod(page); await page.keyboard.press('ControlOrMeta+i'); await expect(page.getByTestId('client-network-reachable')).toHaveText(/no/i) } },
  // Overlays.
  { name: 'shortcuts', reach: async (page) => { await page.getByLabel('Penguin status bar').getByRole('button', { name: /Shortcuts/ }).click(); await expect(dialog(page, 'Keyboard shortcuts')).toBeVisible() } },
  { name: 'quick-find-empty', reach: async (page) => { await page.keyboard.press('ControlOrMeta+f'); await expect(page.getByRole('combobox', { name: 'Search Penguin' })).toBeVisible(); await page.waitForTimeout(500) } },
  { name: 'quick-find-results', reach: async (page) => { await page.keyboard.press('ControlOrMeta+f'); await page.getByRole('combobox', { name: 'Search Penguin' }).fill('s'); await expect(page.getByRole('listbox', { name: 'Search results' }).getByRole('option').first()).toBeVisible() } },
  { name: 'quick-find-no-results', reach: async (page) => { await page.keyboard.press('ControlOrMeta+f'); await page.getByRole('combobox', { name: 'Search Penguin' }).fill('zzzz'); await page.waitForTimeout(400) } },
  { name: 'env-picker-site-open', keepMouse: true, reach: async (page) => { await page.getByTestId('client-place-site').getByRole('button').first().click(); await expect(page.getByRole('listbox').first()).toBeVisible() } },
  { name: 'env-picker-environment-open', keepMouse: true, reach: async (page) => { await page.getByTestId('client-place-environment').getByRole('button').first().click(); await expect(page.getByRole('listbox').first()).toBeVisible() } },
  // Tabs.
  { name: 'tabs-several', reach: async (page) => {
    await grpcWebMethod(page)
    const bar = page.getByTestId('client-tab-bar')
    const newTab = async () => { const before = await bar.getByRole('tab').count(); await page.keyboard.press('Alt+n'); if ((await bar.getByRole('tab').count()) === before) await page.keyboard.press('ControlOrMeta+n'); await expect(bar.getByRole('tab')).toHaveCount(before + 1) }
    await newTab(); await grpcMethod(page)
    await newTab(); await sdkMethod(page)
    await newTab(); await protocol(page, 'GRPC-WEB'); await pick(page, /^demo-grpc-web\b/, 'demo.Player', 'getPlayerProfile')
    await bar.getByRole('tab').nth(1).click()
  } },
  { name: 'tab-context-menu', keepMouse: true, reach: async (page) => {
    await grpcWebMethod(page)
    await page.keyboard.press('Alt+n')
    const bar = page.getByTestId('client-tab-bar')
    await expect(bar.getByRole('tab')).toHaveCount(2)
    await bar.getByRole('tab').first().click({ button: 'right' })
    await expect(page.getByRole('menu').first()).toBeVisible()
  } },
  // Settings window.
  { name: 'settings-environments', reach: async (page) => { await page.getByTestId('client-settings-open').click(); await expect(page.getByTestId('environments-page')).toBeVisible(); await expect(page.getByTestId('environments-row').first()).toBeVisible() } },
  { name: 'settings-environments-add-personal', reach: async (page) => {
    await page.getByTestId('client-settings-open').click()
    await page.getByTestId('environments-site').first().getByTestId('environments-add-personal').click()
    await expect(page.getByTestId('environments-form')).toBeVisible()
  } },
  { name: 'settings-environments-edit', reach: async (page) => {
    await page.getByTestId('client-settings-open').click()
    await page.getByTestId('environments-row').first().getByTestId('environments-edit').click()
    await expect(page.getByTestId('environments-form')).toBeVisible()
  } },
  { name: 'settings-environments-delete-confirm', reach: async (page) => {
    await page.getByTestId('client-settings-open').click()
    await page.getByTestId('environments-row').first().getByTestId('environments-delete').click()
    await expect(page.getByTestId('environments-delete-confirm')).toBeVisible()
  } },
]

// ---------------------------------------------------------------------------------------------------------------
// Compare.

export interface ShotNumbers {
  state: string; browser: string; theme: string; size: string
  reached: boolean; reachError: string | null
  width: number; height: number; referenceWidth: number; referenceHeight: number
  diffPixels: number; totalPixels: number; diffPercent: number; masks: number; pass: boolean
  /** The same shot with the accepted deviations painted out too. */
  acceptedDiffPixels: number; acceptedDiffPercent: number; acceptedMasks: number; acceptedPass: boolean
}

function paint(png: PNG, boxes: Box[]): void {
  for (const box of boxes) {
    for (let y = Math.max(0, box.y); y < Math.min(png.height, box.y + box.height); y += 1) {
      for (let x = Math.max(0, box.x); x < Math.min(png.width, box.x + box.width); x += 1) {
        const i = (y * png.width + x) * 4
        png.data[i] = MASK[0]; png.data[i + 1] = MASK[1]; png.data[i + 2] = MASK[2]; png.data[i + 3] = MASK[3]
      }
    }
  }
}

function compare(actualBuffer: Buffer, referenceFile: string, boxes: Box[]): { diff: PNG; pixels: number; width: number; height: number; refWidth: number; refHeight: number } {
  const actual = PNG.sync.read(actualBuffer)
  const reference = PNG.sync.read(readFileSync(referenceFile))
  const width = Math.max(actual.width, reference.width)
  const height = Math.max(actual.height, reference.height)
  // A size difference counts every pixel outside the shared area as different.
  const pad = (png: PNG): PNG => {
    if (png.width === width && png.height === height) return png
    const out = new PNG({ width, height })
    out.data.fill(0)
    PNG.bitblt(png, out, 0, 0, png.width, png.height, 0, 0)
    return out
  }
  const a = pad(actual)
  const r = pad(reference)
  paint(a, boxes); paint(r, boxes)
  const diff = new PNG({ width, height })
  const pixels = pixelmatch(r.data, a.data, diff.data, width, height, { threshold: 0.1 })
  return { diff, pixels, width: actual.width, height: actual.height, refWidth: reference.width, refHeight: reference.height }
}

const known = new Set(STATES.map((state) => state.name))
for (const entry of MANIFEST.states) {
  if (!entry.removedInPenguin && !known.has(entry.name)) throw new Error(`manifest state ${entry.name} has no Penguin reach`)
}

for (const state of STATES) {
  for (const viewport of VIEWPORTS) {
    test(`client ${state.name} ${viewport.width}x${viewport.height}`, async ({ page }, info) => {
      const browser = info.project.name
      const size = `${viewport.width}x${viewport.height}`
      await page.setViewportSize(viewport)
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      const unanswered = new Set<string>()
      page.on('console', (message) => { const found = /identical fixture: unanswered (\S+)/.exec(message.text()); if (found) unanswered.add(found[1]!) })
      const answer = await open(page, state.options)
      let reachError: string | null = null
      try {
        await state.reach(page, answer)
      } catch (error) {
        reachError = (error instanceof Error ? error.message : String(error)).split('\n').slice(0, 6).join(' | ')
      }
      if (!state.keepMouse) await page.mouse.move(viewport.width - 2, viewport.height - 2)
      await page.waitForTimeout(300)
      // The page clock flows until here; a pause target read a moment ago can already be past under load, so retry.
      for (let ahead = 10; ; ahead *= 4) {
        try { await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + ahead)); break } catch (error) { if (ahead > 10_000 || !String(error).includes('past')) throw error }
      }
      const dir = join(OUT, state.name)
      mkdirSync(dir, { recursive: true })
      const manifestState = MANIFEST.states.find((one) => one.name === state.name)
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme })
        await page.evaluate((chosen) => (window as unknown as { __identicalTheme?: (t: string) => void }).__identicalTheme?.(chosen), theme)
        await page.evaluate(async () => { await document.fonts.ready })
        await page.waitForTimeout(300)
        const variant = `${theme}-${size}-${browser}`
        const file = `${state.name}-${variant}.png`
        const boxes = manifestState?.images[file]?.orgOnly ?? []
        const accepted = acceptedDeviationBoxes(state.name, viewport)
        const actual = await page.screenshot({ animations: 'disabled', caret: 'hide' })
        writeFileSync(join(dir, `penguin-${variant}.png`), actual)
        const result = compare(actual, join(REFERENCE, file), boxes)
        const masked = compare(actual, join(REFERENCE, file), [...boxes, ...accepted])
        writeFileSync(join(dir, `diff-${variant}.png`), PNG.sync.write(result.diff))
        writeFileSync(join(dir, `diff-accepted-${variant}.png`), PNG.sync.write(masked.diff))
        const total = Math.max(result.width, result.refWidth) * Math.max(result.height, result.refHeight)
        const numbers: ShotNumbers = {
          state: state.name, browser, theme, size, reached: reachError === null, reachError,
          width: result.width, height: result.height, referenceWidth: result.refWidth, referenceHeight: result.refHeight,
          diffPixels: result.pixels, totalPixels: total, diffPercent: (result.pixels / total) * 100, masks: boxes.length,
          pass: reachError === null && result.pixels / total <= THRESHOLD_RATIO,
          acceptedDiffPixels: masked.pixels, acceptedDiffPercent: (masked.pixels / total) * 100, acceptedMasks: accepted.length,
          acceptedPass: reachError === null && masked.pixels / total <= THRESHOLD_RATIO,
        }
        writeFileSync(join(dir, `numbers-${variant}.json`), `${JSON.stringify({ ...numbers, pageErrors: errors, unansweredCommands: [...unanswered] }, null, 2)}\n`)
      }
    })
  }
}
