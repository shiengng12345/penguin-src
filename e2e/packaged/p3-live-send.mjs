// P3 live proof, no app window: a real send through a TLS + JWT Pulsar, driven only from Rust broker commands
// (tests/broker_credential_real_keychain.rs, its #[ignore]d live test), with the real macOS keychain adapter on a
// keychain FILE of the run's own and a real on-disk SQLite file. Starts the run-scoped secure Pulsar (fixture/
// pulsar.mjs secureBroker), mints a reader and a sender token, runs the test, then removes the container and its
// files, and stops Colima again if this run started it.
//
//   node e2e/packaged/p3-live-send.mjs
import { execFileSync, spawnSync } from 'node:child_process'
import { createPrivateKey, sign } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
// secureBroker sets up its own namespace; the test makes and deletes public/penguin-day5-p3 itself.
process.env.PENGUIN_PACKAGED_E2E_NAMESPACE = 'public/penguin-day5-p3-fixture'
const { secureBroker } = await import('./fixture/pulsar.mjs')

const EVIDENCE = join(REPO, 'docs', 'upgrade', 'day5', 'p3-live-send')
const DIR = join(REPO, 'src-tauri', 'target', 'packaged-e2e', 'secure-pulsar-p3')
const DOCKER_ENV = { ...process.env, DOCKER_HOST: `unix://${join(homedir(), '.colima', 'default', 'docker.sock')}` }
mkdirSync(EVIDENCE, { recursive: true })
const note = (entry) => appendFileSync(join(EVIDENCE, 'evidence.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim()
const colimaRunning = () => { try { run('colima', ['status']); return true } catch { return false } }

let startedColima = false
let broker = null
let status = 1
try {
  if (!colimaRunning()) {
    run('colima', ['start'], { timeout: 600_000 })
    startedColima = true
  }
  note({ step: 'colima', startedColima, runningContainers: run('docker', ['ps', '--format', '{{.Names}}'], { env: DOCKER_ENV }).split('\n').filter(Boolean) })
  broker = await secureBroker(DIR)
  note({ step: 'secure-pulsar', unauthenticatedAdmin: broker.unauthenticated, setup: broker.setup })
  // Signed here with the broker's own key pair (RS256, `sub` = role, as `pulsar tokens create` makes them): a new
  // container would reset Colima's port forward, and a second JVM in the broker's container runs out of memory.
  const key = createPrivateKey({ key: readFileSync(join(DIR, 'private.key')), format: 'der', type: 'pkcs8' })
  const b64 = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
  for (const role of ['day5-reader', 'day5-sender']) {
    const unsigned = `${b64({ alg: 'RS256' })}.${b64({ sub: role })}`
    writeFileSync(join(DIR, `${role}.jwt`), `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`)
  }
  // Admin answers before standalone has made the `public` tenant: wait for it, as the test needs it.
  const tenant = async () => (await fetch('http://127.0.0.1:8081/admin/v2/tenants/public', { headers: { authorization: `Bearer ${broker.token}` } })).status
  let ready = 0
  for (let i = 0; i < 120 && ready !== 200; i += 1) {
    ready = await tenant().catch(() => 0)
    if (ready !== 200) await new Promise((resolve) => setTimeout(resolve, 2000))
  }
  note({ step: 'tenant-public', status: ready })
  if (ready !== 200) {
    note({ step: 'container-log-tail', log: run('docker', ['logs', '--tail', '40', 'penguin-packaged-e2e-pulsar-secure'], { env: DOCKER_ENV }).split('\n').filter((l) => !/jwt|token/i.test(l)) })
    throw new Error('secure Pulsar has no public tenant')
  }
  const test = spawnSync('cargo', ['test', '--offline', '--features', 'packaged-e2e', '--test', 'broker_credential_real_keychain', '--', '--ignored', '--nocapture', '--test-threads=1'],
    { cwd: join(REPO, 'src-tauri'), encoding: 'utf8', env: { ...process.env, PENGUIN_DAY5_SECURE_DIR: DIR }, timeout: 900_000 })
  // The test prints no secret: only handles, statuses and the cleanup answers.
  writeFileSync(join(EVIDENCE, 'cargo-test.log'), `${test.stdout}\n${test.stderr}`)
  status = test.status ?? 1
  note({ step: 'cargo-test', exit: status, summary: (test.stdout.match(/test result:.*$/m) ?? ['none'])[0] })
} finally {
  if (broker) { broker.cleanup(); note({ step: 'secure-pulsar-removed' }) }
  if (startedColima) { run('colima', ['stop'], { timeout: 300_000 }); note({ step: 'colima-stopped' }) }
  note({ step: 'colima-after', running: colimaRunning() })
}
process.exit(status)
