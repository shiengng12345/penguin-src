import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { expect, test, type Locator, type Page } from '@playwright/test'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

import { brokerAcceptedBoxes, type Box } from './broker-accepted-deviations'
import { CLICKS, DEFAULT_FIXTURE, MANY_PULSARS, ORDERS, PAYMENTS, QAT, UAT, viewOutcome, type BrokerFixture } from './broker-fixture'
import { scopeOf } from './broker-scope'
import { PENGUIN_ID, rowOfReference, type LedgerRow } from './broker-sends-fixture'

// Pixel check of Penguin's Broker (B1, browse) against the owner-confirmed reference shots
// (docs/upgrade/reference/broker: the PNGs and manifest.json, which lists every state, its steps, the fixture and the
// recorded exchanges, and the boxes of what Penguin removes). Each in-scope state (broker-scope.ts) is reached the
// reference's way (its broker.states.ts steps, with Penguin's one site where a step picks a site) on the real App in
// the Broker harness (broker-harness.tsx), fed the manifest's data at Penguin's Broker command boundary
// (broker-fixture.ts). Conditions as captured: a fresh page per theme with the theme, a fixed clock (fixedNow) and
// seeded randomness pinned before load; 1280x800 shot first, then resized to 1440x900 (an open popup re-opened);
// settled the same way (mouse at the corner, success toasts waited out, fonts, two frames); caret, CodeMirror cursor
// and scrollbars hidden. Each shot is compared twice with pixelmatch (threshold 0.1): raw, with the manifest's
// removed[] boxes (and only those) painted out on both sides, and accepted, with the owner's accepted deviations
// (broker-accepted-deviations.ts) painted out as well.
// Output: docs/upgrade/day3/pixel-broker/<state>/{penguin,diff,diff-accepted}-<variant>.png, numbers-<variant>.json;
// summary.md by summarize-broker.ts. Run: pnpm exec playwright test -c e2e/identical/playwright.broker.config.ts

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const REFERENCE = join(ROOT, 'docs', 'upgrade', 'reference', 'broker')
export const OUT = process.env['IDENTICAL_BROKER_OUT'] ?? join(ROOT, 'docs', 'upgrade', 'day3', 'pixel-broker') // a later run's folder: IDENTICAL_BROKER_OUT
export const THRESHOLD_RATIO = 0.001
const VIEWPORTS = [{ width: 1280, height: 800 }, { width: 1440, height: 900 }] as const
const MASK = [255, 0, 255, 255] as const
/** The live view's first retry after a stream goes (liveSession retryDelay). */
const RETRY_MS = 1_000

interface Removed { id: string; category: string; boxes: Record<string, Box[]> }
interface ManifestState { name: string; section: string; removed: Removed[]; fixture: { options: { sends?: Array<Record<string, unknown>> }; data: Record<string, any> } }
const MANIFEST = JSON.parse(readFileSync(join(REFERENCE, 'manifest.json'), 'utf8')) as {
  conditions: { fixedNow: number; randomSeed: number }; states: ManifestState[]; defaults: { sends: Array<Record<string, unknown>> }
}
/** The ledger the reference page had (its state's `options.sends`, else the defaults), as Penguin's rows. */
/** The frames a live or search state's reference page was said (its manifest `fixture.data`), said here unchanged. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dataOf = (name: string): Record<string, any> => MANIFEST.states.find((one) => one.name === name)!.fixture.data
const referenceSends = (name: string): LedgerRow[] =>
  (MANIFEST.states.find((one) => one.name === name)?.fixture.options.sends ?? MANIFEST.defaults.sends).map(rowOfReference)

// ---------------------------------------------------------------------------------------------------------------
// The states, as the manifest's steps describe them.

interface State {
  name: string
  route: string
  fixture?: Partial<BrokerFixture>
  steps?: (page: Page) => Promise<void>
  /** Re-done after the resize when the shot shows an open popup. */
  popup?: (page: Page) => Promise<void>
  /**
   * The page's clock is held once the state is reached and run exactly to the page's own first retry (1 s): both
   * reference shots show that retry under way (connecting again, with the missed notice). Real time made it a race,
   * so a run showed the retry at one size and "Trying again" or a later retry at the other.
   */
  holdTimers?: boolean
}

const enc = encodeURIComponent
const topicPage = (topic: string, tab?: string, connectionId = QAT): string => `#broker/topic/${connectionId}/${enc(topic)}${tab ? `/${tab}` : ''}`

async function choose(page: Page, trigger: Locator, option: string): Promise<void> {
  await trigger.click()
  await page.getByRole('listbox').getByRole('option', { name: option, exact: true }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
}
async function openPopup(trigger: Locator, page: Page): Promise<void> {
  if (await page.getByRole('listbox').isVisible().catch(() => false)) return
  await trigger.click()
  await expect(page.getByRole('listbox')).toBeVisible()
}
// The connection form's Site / Environment picker (the Client's picker); Penguin's one site is "This machine".
const siteButton = (page: Page) => page.getByTestId('broker-connection-place-site').getByRole('button').first()
const environmentButton = (page: Page) => page.getByTestId('broker-connection-place-environment').getByRole('button').first()
const chooseSite = (page: Page) => choose(page, siteButton(page), 'This machine')
const observeChoice = (page: Page): Locator => page.getByTestId('broker-observe').getByRole('button', { name: /^Observe: ?/ })
const showChoice = (page: Page): Locator => page.getByRole('button', { name: /^Show: / })
// The composer, as the reference's steps reach it (broker.states.ts `body`, `submit`, `openOptions`, `modeChoice`).
const body = (page: Page): Locator => page.getByTestId('client-body-editor').locator('.cm-content')
const submit = (page: Page) => page.getByTestId('broker-send-submit').click()
const openOptions = (page: Page) => page.getByTestId('broker-options').locator('summary').click()
const modeChoice = (page: Page): Locator => page.getByRole('button', { name: /^How to write the message: ?/ })
/** The reference's ledger rows (c1111 sent, c2222 UNKNOWN) under Penguin's ids, which are their keys. */
const SENT_ROW = PENGUIN_ID['c1111111-1111-4111-8111-111111111111']!
const UNKNOWN_ROW = PENGUIN_ID['c2222222-2222-4222-8222-222222222222']!
/**
 * The reference's UNKNOWN answer named its fixture's existing UNKNOWN row; Penguin's names the key it was sent under,
 * so the ledger it starts from is the reference's without that row: after the press, the one UNKNOWN is this send.
 */
const ONLY_SENT = (): LedgerRow[] => referenceSends('send-unknown').filter((row) => row.requestId === SENT_ROW)
const shownBody = (page: Page) => page.locator('[data-testid="broker-tab-panel"][data-active="true"]').getByTestId('client-body-editor').locator('.cm-content')

// ── B3 helpers: the reference's live and search frames (frontend/e2e/support/brokerLive.ts and broker-search.spec.ts),
// with the producer named as the rest of this fixture names it.
type Said = [string, unknown] | null | string
/** Says frames through the newest (or the `at`th) Channel of a live view or a search, as Rust would. A string is a
 *  message frame's raw data line; `null` ends the body. */
async function say(page: Page, kind: 'live' | 'search', frames: Said[], at?: number): Promise<void> {
  await expect.poll(() => page.evaluate((k) => window.readerStub![k].length, kind)).toBeGreaterThan(at ?? 0)
  await page.evaluate(([k, all, which]) => {
    const list = window.readerStub![k]
    const channel = which === null ? list.at(-1)! : list[which]!
    for (const one of all) channel.onmessage(one === null ? null : typeof one === 'string' ? { event: 'message', data: one } : { event: one[0], data: JSON.stringify(one[1]) })
  }, [kind, frames, at ?? null] as const)
}
const LIVE_OPENED = { request_id: '019a0000-0000-7000-8000-000000000001', operation_id: 'broker.topic.live', bodies: true, ends_at_ms: 1_793_500_000_000, messages_per_second: 200 }
const LIVE_MESSAGE = { topic: ORDERS, ledger_id: 118, entry_id: 7, batch_index: null, publish_time_ms: 1_793_500_000_000, producer_name: 'penguin-qat-1', key: null, properties: [], size: 96, body: { kind: 'json', value: { a: 1 }, text: '{"a":1}' }, limit: null }
const liveMessage = (over: Record<string, unknown>): [string, unknown] => ['message', { ...LIVE_MESSAGE, ...over }]
const LIVE_STATS = { received: 1, sent: 1, dropped: 0, skipped: 0, gaps: 0, bytes_sent: 10, queued: 0, received_per_second: 1, sent_per_second: 1 }
async function liveStart(page: Page): Promise<void> {
  await page.getByTestId('broker-live-start').click()
  await say(page, 'live', [['opened', LIVE_OPENED]])
  await expect(page.getByTestId('broker-live-state')).toHaveAttribute('data-phase', 'open')
}
async function liveRows(page: Page): Promise<void> {
  // live-row-open is "as live-rows": live-rows' messages and stats.
  const { messages, stats } = dataOf('live-rows') as { messages: Array<Record<string, unknown>>; stats: unknown }
  await say(page, 'live', messages.map(liveMessage))
  await expect(page.getByTestId('broker-live-row')).toHaveCount(messages.length)
  await say(page, 'live', [['stats', stats]])
}
const liveEnded = (name: string, words: string, holdTimers = false): State => ({
  name, route: topicPage(ORDERS), holdTimers,
  steps: async (page) => {
    await liveStart(page)
    // Held before the stream ends, so its retry cannot run before the first shot.
    if (holdTimers) await holdNow(page)
    await say(page, 'live', [['closing', dataOf(name)['closing']]])
    await expect(page.getByTestId('broker-live-end')).toContainText(words)
  },
})
const SEARCH_VALUE = 'canary-order-0123456789'
/** The topic is open in this session (its State view read it), then the Search page. */
async function toSearch(page: Page): Promise<void> {
  await expect(page.getByTestId('broker-state-tile').first()).toBeVisible()
  await page.evaluate(() => { window.location.hash = '#broker/search' })
  await expect(page.getByTestId('broker-search-form')).toBeVisible()
}
const searchState = (name: string, after?: (page: Page) => Promise<void>): State => ({
  name, route: topicPage(ORDERS, 'state'),
  steps: async (page) => {
    await toSearch(page)
    await page.getByTestId('broker-search-topic').first().fill(ORDERS)
    await page.getByTestId('broker-search-value').fill(SEARCH_VALUE)
    await page.getByTestId('broker-search-start').click()
    await expect(page.getByTestId('broker-search-status')).toBeVisible()
    await say(page, 'search', dataOf(name)['frames'])
    await after?.(page)
  },
})

const STATES: State[] = [
  // ── Pulsars table ───────────────────────────────────────────────────────────────────────────────────────────
  // The reference lists site MY's rows (QAT, UAT); its BR-QAT row is on another organization site, not on this machine.
  { name: 'pulsars-list', route: '#broker', steps: async (page) => { await expect(page.getByRole('row', { name: /QAT/ }).first()).toBeVisible() } },
  { name: 'pulsars-list-paged', route: '#broker', fixture: { connections: MANY_PULSARS }, steps: async (page) => { await expect(page.getByRole('row', { name: /pulsar-00/ })).toBeVisible() } },
  { name: 'pulsars-list-page-2', route: '#broker', fixture: { connections: MANY_PULSARS },
    steps: async (page) => { await page.getByRole('button', { name: 'Next page' }).click(); await expect(page.getByRole('row', { name: /pulsar-20/ })).toBeVisible() } },
  { name: 'pulsars-list-filtered', route: '#broker', fixture: { connections: MANY_PULSARS },
    steps: async (page) => { await page.getByLabel('Find a Pulsar').fill('pulsar-44'); await expect(page.getByRole('row', { name: /pulsar-00/ })).toHaveCount(0) } },
  { name: 'pulsars-environment-menu', route: '#broker', popup: (page) => openPopup(page.getByRole('button', { name: /environment/i }).first(), page) },
  { name: 'pulsars-empty-admin', route: '#broker', fixture: { connections: [] }, // Reached when the table says it is empty (Penguin's sentence differs from the reference's: a pixel difference).
    steps: async (page) => { await expect(page.getByTestId('broker-module')).toContainText(/No Pulsars? yet/) } },

  // ── Add connection ──────────────────────────────────────────────────────────────────────────────────────────
  { name: 'add-pulsar', route: '#broker/connections/new', steps: async (page) => { await expect(page.getByTestId('broker-connection-name')).toBeVisible() } },
  { name: 'add-pulsar-required', route: '#broker/connections/new',
    steps: async (page) => { await page.getByTestId('broker-add-save').click(); await expect(page.getByText('This is required.').first()).toBeVisible() } },
  { name: 'add-pulsar-site-menu', route: '#broker/connections/new', popup: (page) => openPopup(siteButton(page), page) },
  { name: 'add-pulsar-environment-menu', route: '#broker/connections/new', steps: chooseSite, popup: (page) => openPopup(environmentButton(page), page) },
  { name: 'add-pulsar-filled', route: '#broker/connections/new',
    steps: async (page) => {
      await page.getByTestId('broker-connection-name').fill('Brazil QAT')
      await chooseSite(page)
      await choose(page, environmentButton(page), 'QAT')
      await page.getByTestId('broker-connection-service').fill('pulsar://broker.qat:6650')
      await expect(page.getByTestId('broker-connection-admin')).toHaveValue('http://broker.qat:8080')
      await page.getByTestId('broker-connection-token').fill('the-token')
    } },
  { name: 'add-pulsar-advanced', route: '#broker/connections/new',
    steps: async (page) => {
      await page.getByTestId('broker-connection-advanced').locator('summary').click()
      await expect(page.getByTestId('broker-connection-read-token')).toBeVisible()
      await page.getByRole('button', { name: 'Add rule' }).click()
      await page.getByLabel('Rule 1 key name').fill('password')
      await page.getByRole('button', { name: 'Add rule' }).click()
      await choose(page, page.getByRole('button', { name: 'Rule 2 match' }), 'Exact')
      await page.getByLabel('Rule 2 key name').fill('ssn')
    } },
  // The reference's organization environments LIVE (production) and PROD; Penguin's production kind is "Production".
  { name: 'add-pulsar-production-note', route: '#broker/connections/new',
    steps: async (page) => {
      await chooseSite(page)
      await choose(page, environmentButton(page), 'Production')
      await expect(page.getByTestId('broker-production-note')).toBeVisible()
    } },
  { name: 'add-pulsar-refused', route: '#broker/connections/new', fixture: { connectionConflict: 'a connection with this name already exists' },
    steps: async (page) => {
      await page.getByTestId('broker-connection-name').fill('QAT')
      await chooseSite(page)
      await choose(page, environmentButton(page), 'QAT')
      await page.getByTestId('broker-connection-service').fill('pulsar://x:6650')
      await page.getByTestId('broker-connection-token').fill('token-value')
      await page.getByTestId('broker-add-save').click()
      await expect(page.getByText(/already exists/i).first()).toBeVisible()
    } },

  // ── Connection settings ─────────────────────────────────────────────────────────────────────────────────────
  { name: 'connection-settings', route: `#broker/pulsar/${QAT}/settings`, steps: async (page) => { await expect(page.getByTestId('broker-connection-form')).toBeVisible() } },
  { name: 'connection-settings-stopped', route: `#broker/pulsar/${UAT}/settings`, steps: async (page) => { await expect(page.getByTestId('broker-connection-sending')).toContainText('Sending is stopped') } },

  // ── A Pulsar's page ─────────────────────────────────────────────────────────────────────────────────────────
  { name: 'pulsar-entered', route: `#broker/topics/${QAT}`, steps: async (page) => { await expect(page.getByTestId('broker-target-row').first()).toBeVisible() } },
  { name: 'pulsar-stopped', route: `#broker/topics/${UAT}`, steps: async (page) => { await expect(page.getByTestId('broker-pulsar').getByTestId('broker-stopped').first()).toBeVisible() } },
  { name: 'pulsar-unavailable', route: '#broker/topics/f0000000-0000-4000-8000-000000000000', steps: async (page) => { await expect(page.getByTestId('broker-unavailable')).toContainText('You cannot open this Pulsar') } },
  { name: 'more-menu', route: `#broker/topics/${QAT}`, popup: (page) => openPopup(page.getByRole('button', { name: 'More', exact: true }), page) },
  { name: 'pulsar-two-tabs', route: topicPage(ORDERS),
    steps: async (page) => {
      const shown = page.locator('[data-testid="broker-tab-panel"][data-active="true"]')
      await shownBody(page).fill('{"first":1}')
      await page.getByTestId('broker-tab-strip').getByRole('button', { name: 'New tab' }).click()
      await shown.getByTestId('broker-target-row').filter({ hasText: 'payment-settled' }).click()
      await expect(shown.getByTestId('broker-topic-box')).toHaveValue(PAYMENTS)
      await shownBody(page).fill('{"second":2}')
    } },

  // ── Topic list ──────────────────────────────────────────────────────────────────────────────────────────────
  { name: 'targets-find', route: `#broker/topics/${QAT}`,
    steps: async (page) => { await page.getByTestId('broker-targets-find').fill('pymstld'); await expect(page.getByTestId('broker-target-row').first()).toContainText('payment-settled') } },
  { name: 'targets-show-menu', route: `#broker/topics/${QAT}`, popup: (page) => openPopup(showChoice(page), page) },
  { name: 'targets-namespace-loaded', route: `#broker/topics/${UAT}`,
    fixture: { topics: { ...DEFAULT_FIXTURE.topics, 'public/preview': ['persistent://public/preview/alpha', 'persistent://public/preview/beta', 'persistent://public/preview/gamma'] } },
    steps: async (page) => {
      await page.getByTestId('broker-namespace-box').fill('public/preview')
      await page.getByTestId('broker-namespace-load').click()
      await expect(page.getByTestId('broker-targets')).toContainText('gamma')
    } },
  { name: 'targets-namespace-refused', route: `#broker/topics/${UAT}`,
    fixture: { topics: { ...DEFAULT_FIXTURE.topics, 'public/preview': 'Pulsar refused this read: the read token has no right on this topic, or the topic, its namespace or tenant does not exist' } },
    steps: async (page) => {
      await page.getByTestId('broker-namespace-box').fill('public/preview')
      await expect(page.getByTestId('broker-topics-problem')).toContainText('public/preview')
    } },
  { name: 'targets-open-topic', route: `#broker/topics/${QAT}`,
    steps: async (page) => {
      await page.getByTestId('broker-topic-box').fill('persistent://anything/at/all')
      await page.getByTestId('broker-topic-box').press('Enter')
      await expect(page.getByTestId('broker-send-submit')).toBeVisible()
    } },

  // ── Topic details ───────────────────────────────────────────────────────────────────────────────────────────
  { name: 'topic-live-idle', route: topicPage(ORDERS), steps: async (page) => { await expect(page.getByTestId('broker-live-state')).toHaveAttribute('data-phase', 'idle') } },
  { name: 'topic-observe-menu', route: topicPage(ORDERS), popup: (page) => openPopup(observeChoice(page), page) },
  { name: 'topic-state', route: topicPage(ORDERS, 'state'), steps: async (page) => { await expect(page.getByTestId('broker-state-tile').first()).toBeVisible() } },
  { name: 'topic-state-tables', route: topicPage(ORDERS, 'state'),
    steps: async (page) => {
      await page.getByRole('table', { name: 'Subscriptions' }).scrollIntoViewIfNeeded()
      await expect(page.getByRole('table', { name: 'Subscriptions' })).toBeVisible()
    } },
  { name: 'topic-state-unsupported', route: topicPage(ORDERS, 'state'), fixture: { state: 'unsupported' },
    // Reached when the state is shown; how many values Penguin marks unsupported is the comparison's business.
    steps: async (page) => { await expect(page.getByTestId('broker-state-panel')).toBeVisible(); await expect(page.getByRole('group', { name: 'Summary' })).toBeVisible() } },
  { name: 'topic-state-partitioned', route: topicPage(ORDERS, 'state'), fixture: { state: 'partitioned' },
    steps: async (page) => { await expect(page.getByTestId('broker-partitions')).toContainText('pick a partition') } },
  // The reference's AUTHORIZATION_DENIED names an untrusted origin through its admin_detail; Penguin's broker refusal
  // (FORBIDDEN) carries no address, and the page says FORBIDDEN in its own sentence: the reason is reached, its words are a pixel difference.
  { name: 'topic-state-refused-admin', route: topicPage(ORDERS, 'state'), fixture: { state: { refused: "the connection's address rules refused this; an Admin can see the address it names" } },
    steps: async (page) => { await expect(page.getByTestId('broker-reason')).toBeVisible() } },
  { name: 'topic-stopped', route: topicPage(CLICKS, 'state', UAT), steps: async (page) => { await expect(page.getByTestId('broker-send-stopped')).toContainText('UAT is stopped') } },

  // ── Messages view ───────────────────────────────────────────────────────────────────────────────────────────
  { name: 'messages-browse', route: topicPage(ORDERS, 'messages'), steps: async (page) => { await expect(page.getByTestId('broker-view-look')).toBeVisible() } },
  { name: 'messages-examine', route: topicPage(ORDERS, 'messages'),
    steps: async (page) => { await page.getByTestId('broker-view-look').click(); await page.getByTestId('broker-message').first().scrollIntoViewIfNeeded(); await expect(page.getByTestId('broker-message').first()).toBeVisible() } },
  { name: 'messages-hex', route: topicPage(ORDERS, 'messages'),
    steps: async (page) => {
      await page.getByTestId('broker-view-look').click()
      await page.getByTestId('broker-opaque').getByRole('button', { name: 'Show hexadecimal' }).click()
      await expect(page.getByTestId('broker-opaque')).toContainText('deadbeef')
    } },
  { name: 'messages-withheld', route: topicPage(ORDERS, 'messages'), fixture: { view: 'withheld' },
    steps: async (page) => { await page.getByTestId('broker-view-look').click(); await page.getByTestId('broker-opaque-withheld').scrollIntoViewIfNeeded(); await expect(page.getByTestId('broker-opaque-withheld')).toBeVisible() } },
  { name: 'messages-ledger-mode', route: topicPage(ORDERS, 'messages'),
    steps: async (page) => {
      await page.getByRole('radio', { name: 'By ledger and entry' }).check()
      await page.getByTestId('broker-view-look').click()
      await expect(page.getByTestId('broker-workspace').getByRole('alert')).toContainText('whole numbers')
    } },
  { name: 'messages-ledger-result', route: topicPage(ORDERS, 'messages'),
    steps: async (page) => {
      await page.getByRole('radio', { name: 'By ledger and entry' }).check()
      await page.getByLabel('Ledger', { exact: true }).fill('118')
      await page.getByLabel('Entry', { exact: true }).fill('0')
      await page.getByTestId('broker-view-look').click()
      await page.getByTestId('broker-message').first().scrollIntoViewIfNeeded()
      await expect(page.getByTestId('broker-message').first()).toBeVisible()
    } },
  { name: 'messages-peek-mode', route: topicPage(ORDERS, 'messages'),
    steps: async (page) => {
      await page.getByRole('radio', { name: 'Peek' }).check()
      await page.getByTestId('broker-view-look').click()
      await expect(page.getByTestId('broker-workspace').getByRole('alert')).toContainText("subscription's name")
    } },
  { name: 'messages-peek-no-subscription', route: topicPage(ORDERS, 'messages'), fixture: { view: viewOutcome({ result: 'NO_SUCH_SUBSCRIPTION', subscription: 'billing' }) },
    steps: async (page) => {
      await page.getByRole('radio', { name: 'Peek' }).check()
      await page.getByLabel(/^Subscription/).fill('billing')
      await page.getByLabel('Position').fill('2')
      await page.getByTestId('broker-view-look').click()
      await page.getByTestId('broker-view-outcome').scrollIntoViewIfNeeded()
      await expect(page.getByTestId('broker-view-outcome')).toContainText('no subscription named billing')
    } },
  { name: 'messages-partitioned', route: topicPage(ORDERS, 'messages'), fixture: { view: viewOutcome({ result: 'EXPAND_BY_PARTITION', partitions: [`${ORDERS}-partition-0`], partitions_total: 1 }) },
    steps: async (page) => { await page.getByTestId('broker-view-look').click(); await page.getByTestId('broker-partitions').scrollIntoViewIfNeeded(); await expect(page.getByTestId('broker-partitions')).toBeVisible() } },
  { name: 'messages-nothing', route: topicPage(ORDERS, 'messages'), fixture: { view: viewOutcome({}) },
    steps: async (page) => { await page.getByTestId('broker-view-look').click(); await page.getByTestId('broker-view-outcome').scrollIntoViewIfNeeded(); await expect(page.getByTestId('broker-view-outcome')).toContainText('No message at this place') } },
  // ── B3: the live view and search, on Penguin's Readers (src-tauri/src/broker/live), frames said through their
  // Channel as the reference's stream stub said them. Start runs the open rule first (as Look does); a search reads
  // only topics opened in this session, so its states first open the topic (its State view) and then go to Search.
  { name: 'live-opening', route: topicPage(ORDERS),
    steps: async (page) => { await page.getByTestId('broker-live-start').click(); await expect(page.getByTestId('broker-live-state')).toHaveAttribute('data-phase', 'opening') } },
  { name: 'live-open-empty', route: topicPage(ORDERS),
    steps: async (page) => { await liveStart(page); await expect(page.getByTestId('broker-live-state')).toContainText('Nothing has come in') } },
  { name: 'live-rows', route: topicPage(ORDERS), steps: async (page) => { await liveStart(page); await liveRows(page) } },
  { name: 'live-row-open', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page); await liveRows(page)
      await page.getByTestId('broker-live-row').nth(1).getByRole('button').first().click()
      await expect(page.getByTestId('broker-live-detail').first()).toBeVisible()
    } },
  { name: 'live-paused', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page)
      const { first, then, stats } = dataOf('live-paused')
      // The first stats frame (sent 1) is in the reference's steps, not its data.
      await say(page, 'live', [liveMessage(first), ['stats', { ...LIVE_STATS, sent: 1 }]])
      await page.getByTestId('broker-live-pause').click()
      await say(page, 'live', [liveMessage(then), ['stats', stats]])
      await expect(page.getByTestId('broker-live-facts')).toContainText('2 more arrived')
    } },
  { name: 'live-stopped', route: topicPage(ORDERS),
    steps: async (page) => { await liveStart(page); await page.getByTestId('broker-live-stop').click(); await expect(page.getByTestId('broker-live-end')).toContainText('You stopped watching') } },
  liveEnded('live-ended-duration', 'reached its time limit'),
  liveEnded('live-ended-slow-client', 'read too slowly'),
  liveEnded('live-ended-reader-not-found', 'The topic is not there'),
  liveEnded('live-ended-server-closing', 'The server is restarting', true),
  { name: 'live-reconnecting', route: topicPage(ORDERS), holdTimers: true,
    steps: async (page) => { await liveStart(page); await holdNow(page); await say(page, 'live', [null]); await expect(page.getByTestId('broker-live-state')).toContainText('Trying again') } },
  { name: 'live-reconnected', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page); await say(page, 'live', [null])
      await say(page, 'live', [['opened', LIVE_OPENED]], 1)
      await expect(page.getByTestId('broker-live-notice')).toContainText('whatever passed meanwhile is missed')
    } },
  { name: 'live-gaps', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page)
      await say(page, 'live', [['gap', dataOf('live-gaps')['gap']], ['skipped', dataOf('live-gaps')['skipped']]])
      await expect(page.getByTestId('broker-live-notice')).toHaveCount(2)
    } },
  { name: 'live-burst', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page)
      await say(page, 'live', Array.from({ length: 250 }, (_, at) => liveMessage({ key: `burst-${at}` })))
      await expect(page.getByTestId('broker-live-row')).toHaveCount(200)
    } },
  { name: 'live-bad-frame', route: topicPage(ORDERS),
    steps: async (page) => { await liveStart(page); await say(page, 'live', ['{oops']); await expect(page.getByTestId('broker-live-state')).toHaveAttribute('data-phase', 'ended') } },
  { name: 'live-rate-limited', route: topicPage(ORDERS),
    steps: async (page) => {
      await page.evaluate(() => { window.readerStub!.refuse = { code: 'TOO_MANY_READERS', message: 'you already have as many live readers open as one person may', retryable: true } })
      await page.getByTestId('broker-live-start').click()
      await expect(page.getByTestId('broker-live-end')).toContainText('Too many people are watching')
    } },
  { name: 'live-build-message', route: topicPage(ORDERS),
    steps: async (page) => {
      await liveStart(page)
      await say(page, 'live', [liveMessage(dataOf('live-build-message')['message'])])
      await page.getByTestId('broker-live-row').getByRole('button').first().click()
      await page.getByTestId('broker-live-build').click()
      await expect(page.getByTestId('client-body-editor')).toContainText('9007199254740993')
    } },
  { name: 'pulsar-search-section', route: `#broker/topics/${QAT}`,
    steps: async (page) => {
      await page.getByRole('button', { name: 'More', exact: true }).click()
      await page.getByRole('option', { name: 'Search messages' }).click()
      await expect(page.getByTestId('broker-search-form')).toBeVisible()
    } },
  { name: 'search-form', route: topicPage(ORDERS, 'state'), steps: async (page) => { await toSearch(page) } },
  { name: 'search-form-problem', route: topicPage(ORDERS, 'state'),
    steps: async (page) => { await toSearch(page); await page.getByTestId('broker-search-start').click(); await expect(page.getByTestId('broker-search-form')).toContainText('one to three different topics') } },
  { name: 'search-three-topics', route: topicPage(ORDERS, 'state'),
    steps: async (page) => {
      await toSearch(page)
      await page.getByTestId('broker-search-topic').first().fill(ORDERS)
      for (let added = 0; added < 2; added += 1) await page.getByTestId('broker-search-add-topic').click()
      await expect(page.getByTestId('broker-search-topic')).toHaveCount(3)
    } },
  searchState('search-waiting'),
  searchState('search-progress', async (page) => { await expect(page.getByTestId('broker-search-status')).toContainText('500 messages') }),
  searchState('search-found', async (page) => {
    await expect(page.getByTestId('broker-search-found')).toHaveCount(2)
    await page.getByTestId('broker-search-found').first().getByText('Message', { exact: true }).click()
  }),
  searchState('search-done-found', async (page) => { await expect(page.getByTestId('broker-search-status')).toContainText('Found 2 in 42 messages') }),
  searchState('search-nothing', async (page) => { await expect(page.getByTestId('broker-search-status')).toContainText('saw none') }),
  searchState('search-not-proven', async (page) => { await expect(page.getByTestId('broker-search-scan')).toContainText('Not proven') }),
  searchState('search-stopped', async (page) => { await page.getByTestId('broker-search-stop').click(); await expect(page.getByTestId('broker-search-status')).toContainText('You stopped it') }),
  searchState('search-pinned', async (page) => {
    await page.getByTestId('broker-search-found').first().getByTestId('broker-search-pin').click()
    await expect(page.getByTestId('broker-pinned')).toContainText('118:7')
    await page.getByTestId('broker-pinned').scrollIntoViewIfNeeded()
  }),
  { name: 'search-refused', route: topicPage(ORDERS, 'state'),
    steps: async (page) => {
      await toSearch(page)
      await page.evaluate(() => { window.readerStub!.refuse = { code: 'TOO_MANY_SEARCHES', message: 'you already have a search running', retryable: true } })
      await page.getByTestId('broker-search-topic').first().fill(ORDERS)
      await page.getByTestId('broker-search-value').fill(SEARCH_VALUE)
      await page.getByTestId('broker-search-start').click()
      await expect(page.getByTestId('broker-search').getByRole('alert')).toContainText('search running')
    } },

  // ── B2: More > What was sent ────────────────────────────────────────────────────────────────────────────────
  { name: 'pulsar-sends-section', route: `#broker/pulsar/${QAT}/sends`, steps: async (page) => { await expect(page.getByTestId('broker-more-sends')).toBeVisible() } },

  // ── B2: Composer ────────────────────────────────────────────────────────────────────────────────────────────
  { name: 'composer-options', route: topicPage(ORDERS), steps: async (page) => { await openOptions(page); await page.getByLabel('Message key').fill('order-77') } },
  { name: 'composer-properties', route: topicPage(ORDERS),
    steps: async (page) => {
      await page.getByRole('button', { name: 'Add property' }).click()
      await page.getByRole('button', { name: 'Add property' }).click()
      await page.getByLabel('Property 1 name').fill('on')
      await page.getByLabel('Property 1 value').fill('yes')
      await page.getByLabel('Property 2 name').fill('off')
      await page.getByLabel('Property 2 value').fill('no')
      await page.getByLabel('Send property 2').uncheck()
      await page.getByRole('button', { name: 'Generate traceparent' }).click()
    } },
  { name: 'composer-json-formatted', route: topicPage(ORDERS),
    steps: async (page) => {
      await body(page).fill('{"id":7,"items":[{"sku":"A-1","qty":2}],"note":"hello"}')
      await page.getByRole('button', { name: 'Format' }).click()
      await expect(page.getByTestId('client-body-editor')).toContainText('"id": 7')
    } },
  { name: 'composer-bad-json', route: topicPage(ORDERS),
    steps: async (page) => { await body(page).fill('{nope'); await submit(page); await expect(page.getByTestId('broker-workspace').getByRole('alert')).toContainText('not valid JSON') } },
  { name: 'composer-mode-menu', route: topicPage(ORDERS), popup: (page) => openPopup(modeChoice(page), page) },
  { name: 'composer-text', route: topicPage(ORDERS), steps: async (page) => { await choose(page, modeChoice(page), 'Text'); await page.getByLabel('Body').fill('plain words') } },
  { name: 'composer-property-needs-name', route: topicPage(ORDERS),
    steps: async (page) => {
      await page.getByRole('button', { name: 'Add property' }).click()
      await submit(page)
      await expect(page.getByTestId('broker-workspace').getByRole('alert')).toContainText('Every property needs a name')
    } },
  { name: 'composer-advanced', route: topicPage(ORDERS),
    steps: async (page) => { await page.getByTestId('broker-send-advanced').locator('summary').click(); await expect(page.getByTestId('broker-idempotency')).toBeVisible() } },
  { name: 'composer-declared-schema', route: topicPage(ORDERS),
    steps: async (page) => {
      await openOptions(page)
      const schema = page.getByTestId('broker-declared-schema')
      if (!(await schema.isVisible())) await page.getByTestId('broker-send-advanced').locator('summary').click()
      await choose(page, schema.getByRole('button', { name: 'Declared schema' }), 'JSON')
      await submit(page)
      await expect(page.getByTestId('broker-send-panel').getByRole('alert')).toContainText('schema definition')
    } },
  { name: 'composer-use-latest', route: topicPage(ORDERS),
    steps: async (page) => {
      await page.getByTestId('broker-use-latest').click()
      await expect(page.getByTestId('client-body-editor')).toContainText('visible-order-note-7f3')
      await submit(page)
      await expect(page.getByTestId('broker-workspace').getByRole('alert')).toContainText('Replace every ***')
    } },

  // ── B2: Variables ───────────────────────────────────────────────────────────────────────────────────────────
  { name: 'variables-unfilled', route: topicPage(ORDERS),
    steps: async (page) => {
      await body(page).fill('{"who":"{{ PLAYER }}","note":"x {{ NOTE }}"}')
      await expect(page.getByTestId('broker-variable-name')).toHaveText(['PLAYER', 'NOTE'])
      await submit(page)
      await expect(page.getByTestId('broker-send-panel').getByRole('alert')).toContainText('PLAYER, NOTE')
    } },
  { name: 'variables-filled', route: topicPage(ORDERS),
    steps: async (page) => {
      await body(page).fill('{"who":"{{ PLAYER }}","note":"x {{ NOTE }}"}')
      await page.getByRole('textbox', { name: 'Value of PLAYER' }).fill('p-1')
      await page.getByRole('textbox', { name: 'Value of NOTE' }).fill('hello')
    } },

  // ── B2: Send (Penguin's prepare, then execute) ──────────────────────────────────────────────────────────────
  { name: 'send-sent', route: topicPage(ORDERS), steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result')).toContainText('Sent') } },
  // The reference's identity property `requestId` is an ordinary property in Penguin (its one identity is x-penguin-id).
  { name: 'send-receipt-details', route: topicPage(ORDERS),
    steps: async (page) => {
      await page.getByRole('button', { name: 'Add property' }).click()
      await page.getByLabel('Property 1 name').fill('requestId')
      await page.getByLabel('Property 1 value').fill('mine-1')
      await submit(page)
      await page.getByTestId('broker-receipt-details').locator('summary').click()
      await expect(page.getByTestId('broker-identity')).toContainText('x-penguin-id')
    } },
  { name: 'send-flight-waiting', route: topicPage(ORDERS), fixture: { send: { kind: 'held' } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-panel').getByTestId('broker-flight-words')).toHaveAttribute('data-place', 'middle') } },
  // NO_SEND_TOKEN is Penguin's produceCredentialMissing (prepare refuses a JWT connection without its send token).
  { name: 'send-refused', route: topicPage(ORDERS),
    fixture: { send: { kind: 'refused', code: 'produceCredentialMissing', message: 'A separate Produce credential is required; the Observe credential is never reused.' } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result')).toContainText('Refused') } },
  // The reference's queue closing is a broker connection that failed before any receipt (binary.rs Connect).
  { name: 'send-not-sent', route: topicPage(ORDERS),
    fixture: { send: { kind: 'notSent', code: 'internal', message: 'The broker connection failed before a receipt was available.' } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result')).toContainText('Not sent') } },
  { name: 'send-replayed', route: topicPage(ORDERS), fixture: { send: { kind: 'replayed', row: SENT_ROW } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result')).toContainText('Nothing went out again') } },
  { name: 'send-lost-answer', route: topicPage(ORDERS), fixture: { send: { kind: 'lost' } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result').getByRole('alert')).toContainText('did not get an answer') } },
  // Penguin never creates a topic by sending to it: a missing topic is refused (topicNotFound), with no "send anyway".
  { name: 'send-topic-missing', route: topicPage(ORDERS),
    fixture: { send: { kind: 'refused', code: 'topicNotFound', message: 'The selected topic was not returned by the current Admin REST observation.' } },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-send-result')).toContainText('does not exist yet') } },
  { name: 'send-unknown', route: topicPage(ORDERS), fixture: { send: { kind: 'unknown' }, sends: ONLY_SENT() },
    steps: async (page) => { await submit(page); await expect(page.getByTestId('broker-unknown')).toContainText('The result is unknown') } },
  { name: 'send-unknown-resolve-dialog', route: topicPage(ORDERS), fixture: { send: { kind: 'unknown' }, sends: ONLY_SENT() },
    steps: async (page) => {
      await submit(page)
      await page.getByTestId('broker-unknown').getByRole('button', { name: 'Resolve' }).click()
      await page.getByRole('dialog', { name: 'Resolve this send' }).getByRole('radio', { name: /Abandoned/ }).check()
    } },
  { name: 'send-unknown-decided', route: topicPage(ORDERS), fixture: { send: { kind: 'unknown' }, sends: ONLY_SENT() },
    steps: async (page) => {
      await submit(page)
      await page.getByTestId('broker-unknown').getByRole('button', { name: 'Resolve' }).click()
      const dialog = page.getByRole('dialog', { name: 'Resolve this send' })
      await dialog.getByRole('radio', { name: /Abandoned/ }).check()
      await dialog.getByRole('button', { name: 'Save decision' }).click()
      await expect(page.getByTestId('broker-decided')).toContainText('Abandoned')
    } },
  { name: 'send-stopped', route: topicPage(CLICKS, undefined, UAT), steps: async (page) => { await expect(page.getByTestId('broker-send-submit')).toBeDisabled() } },

  // ── B2: Sends ledger (no resend) ────────────────────────────────────────────────────────────────────────────
  { name: 'sends-list', route: '#broker/sends', steps: async (page) => { await expect(page.getByRole('table', { name: 'What was sent' })).toContainText('Unknown') } },
  { name: 'sends-state-menu', route: '#broker/sends', popup: (page) => openPopup(page.getByRole('button', { name: 'State', exact: true }), page) },
  { name: 'sends-filtered-unknown', route: '#broker/sends',
    steps: async (page) => { await choose(page, page.getByRole('button', { name: 'State', exact: true }), 'Unknown'); await expect(page.getByRole('table', { name: 'What was sent' }).getByRole('row')).toHaveCount(2) } },
  { name: 'sends-detail-unknown', route: `#broker/sends/${UNKNOWN_ROW}`, steps: async (page) => { await expect(page.getByTestId('broker-send-detail')).toBeVisible() } },
  { name: 'sends-detail-sent', route: `#broker/sends/${SENT_ROW}`, steps: async (page) => { await expect(page.getByRole('region', { name: 'Receipt' })).toBeVisible() } },
  { name: 'sends-detail-missing', route: '#broker/sends/c9999999-9999-4999-8999-999999999999',
    steps: async (page) => { await expect(page.getByTestId('broker-module')).toContainText('It may have been removed') } },
  { name: 'sends-empty', route: '#broker/sends', steps: async (page) => { await expect(page.getByRole('table', { name: 'What was sent' })).toContainText('Nothing has been sent yet') } },
]

// Every manifest state is either reached here or listed as not yet / removed, and nothing here is out of scope.
const reached = new Set(STATES.map((state) => state.name))
for (const entry of MANIFEST.states) {
  const scope = scopeOf(entry)
  if (scope.kind === 'compared' && !reached.has(entry.name)) throw new Error(`broker state ${entry.name} is in scope but has no Penguin reach`)
  if (scope.kind !== 'compared' && reached.has(entry.name)) throw new Error(`broker state ${entry.name} is ${scope.kind} but is reached`)
}

// ---------------------------------------------------------------------------------------------------------------
// Shoot and compare.

/** CodeMirror draws its own blinking cursor; scrollbars are hidden in every reference shot. */
const SHOT_STYLE = '.cm-cursorLayer, .cm-dropCursor { visibility: hidden !important; } * { scrollbar-width: none; }'

export interface ShotNumbers {
  state: string; browser: string; theme: string; size: string
  reached: boolean; reachError: string | null
  width: number; height: number; referenceWidth: number; referenceHeight: number
  diffPixels: number; totalPixels: number; diffPercent: number; masks: number; pass: boolean
  acceptedDiffPixels: number; acceptedDiffPercent: number; acceptedMasks: number; acceptedPass: boolean
  /** Where the header place is masked, its text checked instead (null: it reads as it should, or it is not masked). */
  headerPlaceError: string | null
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

/** The reference's pin(): theme, clock and seeded randomness before the page loads. */
async function pin(page: Page, theme: 'light' | 'dark', fixture: BrokerFixture): Promise<void> {
  await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' })
  await page.clock.setFixedTime(new Date(MANIFEST.conditions.fixedNow))
  await page.addInitScript(({ seed, data }) => {
    (window as unknown as { __BROKER_FIXTURE__: unknown }).__BROKER_FIXTURE__ = data
    let s = seed >>> 0
    const next = (): number => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s }
    const fill = <T extends ArrayBufferView | null>(array: T): T => {
      if (array) { const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength); for (let i = 0; i < bytes.length; i += 1) bytes[i] = next() & 255 }
      return array
    }
    Object.defineProperty(crypto, 'getRandomValues', { value: fill, configurable: true })
    Object.defineProperty(crypto, 'randomUUID', {
      configurable: true,
      value: () => {
        const b = fill(new Uint8Array(16))
        b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80
        const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
        return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
      },
    })
    Math.random = () => next() / 4_294_967_296
  }, { seed: MANIFEST.conditions.randomSeed, data: fixture })
}

/**
 * Pauses the page's clock at its own now. Its Date is fixed (pin), so its now is found as the first moment that is not
 * in its past, 25 ms at a time: nothing due later than that fires.
 */
async function holdNow(page: Page): Promise<void> {
  for (let ahead = 0; ; ahead += 25) {
    try { await page.clock.pauseAt(new Date(MANIFEST.conditions.fixedNow + ahead)); return } catch (error) { if (ahead > 120_000 || !String(error).includes('past')) throw error }
  }
}

async function settle(page: Page, held = false): Promise<void> {
  const size = page.viewportSize()!
  await page.mouse.move(size.width - 2, size.height - 2)
  await expect(page.locator('[data-testid="notification"]:not([data-tone="error"])')).toHaveCount(0, { timeout: 10_000 }).catch(() => undefined)
  // A held page clock runs no requestAnimationFrame: fonts, then real time for React and the paint.
  await page.evaluate(async (held) => {
    await document.fonts.ready
    if (!held) await new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))
  }, held)
  await page.waitForTimeout(held ? 500 : 250)
}

/**
 * The accepted header mask hides the environment name with the site, so the text is checked instead: the environment
 * the reference shows for this Pulsar (its fixture row's); no site follows while the Pulsar is bound to none.
 */
async function headerPlaceError(page: Page, connections: BrokerFixture['connections']): Promise<string | null> {
  const name = (await page.getByTestId('broker-pulsar-name').textContent())?.trim()
  const row = connections.find((connection) => connection.name === name)
  const want = row === undefined ? null : row.environment.toUpperCase()
  const got = (await page.getByTestId('broker-pulsar-where').textContent())?.trim()
  return want !== null && got === want ? null : `header place reads "${got}", the Pulsar "${name}" wants "${want}"`
}

/** An element's box at capture time, widened to whole pixels; null when it is not on screen. */
async function boxOf(locator: Locator): Promise<Box | null> {
  const box = await locator.boundingBox({ timeout: 1_000 }).catch(() => null)
  if (!box || box.width <= 0 || box.height <= 0) return null
  const x = Math.floor(box.x); const y = Math.floor(box.y)
  return { x, y, width: Math.ceil(box.x + box.width) - x, height: Math.ceil(box.y + box.height) - y }
}

// eslint-disable-next-line no-control-regex -- the colour codes of an expect() message
const firstLines = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/\u001b\[[0-9;]*m/g, '').split('\n').slice(0, 6).join(' | ')

for (const state of STATES) {
  for (const theme of ['light', 'dark'] as const) {
    test(`broker ${state.name} ${theme}`, async ({ page }, info) => {
      const browser = info.project.name
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      const unanswered = new Set<string>()
      page.on('console', (message) => { const found = /identical fixture: unanswered (\S+)/.exec(message.text()); if (found) unanswered.add(found[1]!) })
      await page.setViewportSize(VIEWPORTS[0])
      if (state.holdTimers) await page.clock.install({ time: new Date(MANIFEST.conditions.fixedNow) })
      await pin(page, theme, { ...DEFAULT_FIXTURE, sends: referenceSends(state.name), ...state.fixture })
      let reachError: string | null = null
      try {
        await page.goto(`/e2e/identical/broker-harness.html?theme=${theme}${state.route}`)
        await page.getByTestId('broker-module').waitFor({ timeout: 30_000 })
        await state.steps?.(page)
        await state.popup?.(page)
      } catch (error) {
        reachError = firstLines(error)
      }
      const dir = join(OUT, state.name)
      mkdirSync(dir, { recursive: true })
      const manifestState = MANIFEST.states.find((one) => one.name === state.name)!
      for (const viewport of VIEWPORTS) {
        if (page.viewportSize()!.width !== viewport.width) {
          await page.setViewportSize(viewport)
          // The reference's second shot, after its resize: the page's own first retry, under way.
          if (state.holdTimers && reachError === null) {
            await page.clock.runFor(RETRY_MS)
            await expect(page.getByTestId('broker-live-notice')).toContainText('whatever passed meanwhile is missed').catch((error: unknown) => { reachError = firstLines(error) })
          }
          if (reachError === null) { try { await state.popup?.(page) } catch (error) { reachError = firstLines(error) } }
        }
        await settle(page, state.holdTimers === true)
        const size = `${viewport.width}x${viewport.height}`
        const variant = `${theme}-${size}-${browser}`
        const boxes = manifestState.removed.flatMap((removed) => removed.boxes[variant] ?? [])
        const accepted = brokerAcceptedBoxes(state.name, viewport, await boxOf(page.getByTestId('broker-pulsar-where')))
        const placeError = accepted.some((box) => box.name?.startsWith('Pulsar header place') === true)
          ? await headerPlaceError(page, (state.fixture?.connections ?? DEFAULT_FIXTURE.connections))
          : null
        const actual = await page.screenshot({ animations: 'disabled', caret: 'hide', style: SHOT_STYLE })
        writeFileSync(join(dir, `penguin-${variant}.png`), actual)
        const reference = join(REFERENCE, `${state.name}-${variant}.png`)
        const result = compare(actual, reference, boxes)
        const masked = compare(actual, reference, [...boxes, ...accepted])
        writeFileSync(join(dir, `diff-${variant}.png`), PNG.sync.write(result.diff))
        writeFileSync(join(dir, `diff-accepted-${variant}.png`), PNG.sync.write(masked.diff))
        const total = Math.max(result.width, result.refWidth) * Math.max(result.height, result.refHeight)
        const numbers: ShotNumbers = {
          state: state.name, browser, theme, size, reached: reachError === null, reachError,
          width: result.width, height: result.height, referenceWidth: result.refWidth, referenceHeight: result.refHeight,
          diffPixels: result.pixels, totalPixels: total, diffPercent: (result.pixels / total) * 100, masks: boxes.length,
          pass: reachError === null && result.pixels / total <= THRESHOLD_RATIO,
          acceptedDiffPixels: masked.pixels, acceptedDiffPercent: (masked.pixels / total) * 100, acceptedMasks: accepted.length,
          acceptedPass: reachError === null && placeError === null && masked.pixels / total <= THRESHOLD_RATIO,
          headerPlaceError: placeError,
        }
        writeFileSync(join(dir, `numbers-${variant}.json`), `${JSON.stringify({ ...numbers, pageErrors: errors, unansweredCommands: [...unanswered] }, null, 2)}\n`)
      }
    })
  }
}
