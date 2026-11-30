#!/usr/bin/env node
// Packaged end-to-end run, in the real macOS WKWebView:
//   node e2e/packaged/run.mjs [client|broker|all|smoke]
// smoke: the short background-mode proof (smoke.e2e.mjs) against the local Pulsar only.
// Needs the debug bundle built with the test-only feature (build.mjs). Builds the run's private fixture home
// (fixture/fixture-home.mjs), starts the local servers for the Client phase, the dedicated Pulsar namespace for the
// Broker phase, drives the app with WebdriverIO (wdio.conf.mjs), then removes everything it made. Evidence goes to
// docs/upgrade/day5/packaged-e2e/.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupFixtureHome, createFixtureHome, grpcModulesOf } from './fixture/fixture-home.mjs'
import { startClientServers } from './fixture/servers.mjs'
import { brokerEnvironment, secureBroker } from './fixture/pulsar.mjs'
import { STOP_FILE } from './focus-guard.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = join(HERE, '..', '..')
export const APP = join(REPO, 'src-tauri', 'target', 'packaged-e2e', 'debug', 'bundle', 'macos', 'Penguin E2E.app')
// PENGUIN_PACKAGED_E2E_EVIDENCE: another evidence folder, so a later run does not mix with an earlier one's.
const OUT = process.env.PENGUIN_PACKAGED_E2E_EVIDENCE ?? join(REPO, 'docs', 'upgrade', 'day5', 'packaged-e2e')
const phase = process.argv[2] ?? 'all'
if (!['client', 'broker', 'all', 'smoke'].includes(phase)) throw new Error('usage: run.mjs [client|broker|all|smoke]')
// A focus violation (focus-guard.mjs) stops every later packaged run until a person has looked and removed the file.
if (existsSync(STOP_FILE)) throw new Error(`packaged runs are stopped: the test app once came to the front (${STOP_FILE})`)
if (!existsSync(join(APP, 'Contents', 'MacOS', 'penguin'))) throw new Error(`build the app first: node e2e/packaged/build.mjs (${APP})`)

// Asynchronous on purpose: the local servers run in this process and must keep answering while the specs run.
/** Whether the macOS session's screen is locked: a locked screen stops all painting (no frames, stale snapshots). */
function screenLocked() {
  const out = spawnSync('ioreg', ['-n', 'Root', '-d1', '-a'], { encoding: 'utf8' }).stdout ?? ''
  return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out)
}
const lockLog = (phase, when) => appendFileSync(join(OUT, 'screen-lock.jsonl'), JSON.stringify({ at: new Date().toISOString(), phase, when, screenLocked: screenLocked() }) + '\n')

function wdio(spec, env) {
  return new Promise((resolve) => {
    if (existsSync(STOP_FILE)) return resolve(3) // the guard stopped packaged runs: never launch the app again
    const child = spawn('pnpm', ['exec', 'wdio', 'run', join(HERE, 'wdio.conf.mjs'), '--spec', join(HERE, spec)], {
      cwd: REPO, stdio: 'inherit', env: { ...process.env, ...env },
    })
    child.on('exit', (code) => resolve(code ?? 1))
  })
}

// An idle Mac turns its display off after `displaysleep` minutes without locking the screen; WebKit then reports the
// page hidden and slows its timers to about one a second, which made typing ~1.5 s a key and timed tests out (the
// day-5 review-fixes runs). Wake the display, then keep it on for exactly this run's lifetime.
spawnSync('caffeinate', ['-u', '-t', '2'])
spawn('caffeinate', ['-d', '-w', String(process.pid)], { stdio: 'ignore', detached: true }).unref()

if (phase === 'all' || phase === 'client') rmSync(join(OUT, 'shots'), { recursive: true, force: true })
mkdirSync(OUT, { recursive: true })
const home = await createFixtureHome()
const secrets = { key: randomBytes(32).toString('hex'), marker: `pe2e-${randomBytes(6).toString('hex')}`, token: `pe2e-send-token-${randomBytes(8).toString('hex')}` }
writeFileSync(join(home.root, 'e2e-secrets.json'), JSON.stringify(secrets), { mode: 0o600 })
const env = {
  BROKER_PHASE_E_NATIVE_FIXTURE_ROOT: home.root,
  PENGUIN_PACKAGED_E2E_ROOT: home.root,
  PENGUIN_PACKAGED_E2E_OUT: OUT,
  PENGUIN_PACKAGED_E2E_DIST: join(REPO, 'dist'),
  PENGUIN_PACKAGED_E2E_APP: join(APP, 'Contents', 'MacOS', 'penguin'),
}
console.log(JSON.stringify({ fixtureRoot: home.root, out: OUT, phase }))

// The owner works on this Mac during the run: the guard records the frontmost app before the app starts and every
// second after, and kills the test app if it ever comes to the front.
const guard = spawn(process.execPath, [join(HERE, 'focus-guard.mjs'), OUT, String(process.pid)], { stdio: 'ignore' })
await new Promise((resolve) => setTimeout(resolve, 1500))
const results = {}
try {
  if (phase === 'smoke') {
    const broker = await brokerEnvironment(OUT)
    try {
      results.smoke = await wdio('smoke.e2e.mjs', { ...env, PENGUIN_PACKAGED_E2E_NAMESPACE: broker.namespace })
    } finally {
      await broker.cleanup()
    }
  }
  if (phase === 'all' || phase === 'client') {
    const servers = await startClientServers({ grpcModules: grpcModulesOf(home.root), evidenceDir: OUT, keys: { admin: [secrets.key] } })
    try {
      lockLog('client', 'start')
      results.client = await wdio('client.e2e.mjs', env)
      lockLog('client', 'end')
    } finally {
      await servers.stop()
    }
  }
  if (phase === 'all' || phase === 'broker') {
    const broker = await brokerEnvironment(OUT)
    let secure = null
    try {
      secure = await secureBroker(join(REPO, 'src-tauri', 'target', 'packaged-e2e', 'secure-pulsar'))
      writeFileSync(join(OUT, 'secure-pulsar.json'), JSON.stringify({ unauthenticatedAdminStatus: secure.unauthenticated, namespaceTopicSetup: secure.setup }, null, 2))
      // The secure broker's token is the send token: it travels to the spec in the private secrets file only.
      writeFileSync(join(home.root, 'e2e-secrets.json'), JSON.stringify({ ...secrets, token: secure.token, plainContainer: broker.container }), { mode: 0o600 })
      lockLog('broker', 'start')
      results.broker = await wdio('broker.e2e.mjs', { ...env, PENGUIN_PACKAGED_E2E_NAMESPACE: broker.namespace })
      lockLog('broker', 'end')
    } finally {
      secure?.cleanup()
      await broker.cleanup()
    }
  }
} finally {
  const keychain = spawnSync('security', ['dump-keychain', join(home.root, 'packaged-e2e.keychain-db')], { encoding: 'utf8' })
  writeFileSync(join(OUT, 'keychain-file-dump.txt'), `$ security dump-keychain <fixture root>/packaged-e2e.keychain-db  (attributes only, no -d)\nexit ${keychain.status}\n${keychain.stdout}${keychain.stderr}`)
  const list = spawnSync('security', ['list-keychains', '-d', 'user'], { encoding: 'utf8' })
  writeFileSync(join(OUT, 'keychain-search-list.txt'), `$ security list-keychains -d user  (after the run, before cleanup)\n${list.stdout}`)
  cleanupFixtureHome(home.root)
  guard.kill()
}
if (existsSync(STOP_FILE)) results.focusGuard = 3
console.log(JSON.stringify({ results }))
process.exit(Object.values(results).some((code) => code !== 0) ? 1 : 0)
