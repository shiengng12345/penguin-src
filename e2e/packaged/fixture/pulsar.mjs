// The local Pulsar for the Broker phase. It may hold real business topics, so the run writes only inside its own
// namespace, public/penguin-day5-packaged, and deletes it afterwards. If this run had to start Colima or the Pulsar
// container, it stops them again. Admin REST is on 127.0.0.1:8080, the binary protocol on 127.0.0.1:6650.
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const ADMIN = 'http://127.0.0.1:8080'
// PENGUIN_PACKAGED_E2E_NAMESPACE: another dedicated namespace (the background smoke uses public/penguin-day5-bg).
export const NAMESPACE = process.env.PENGUIN_PACKAGED_E2E_NAMESPACE ?? 'public/penguin-day5-packaged'
export const TOPIC = `persistent://${NAMESPACE}/orders`
const DOCKER_ENV = { ...process.env, DOCKER_HOST: `unix://${join(homedir(), '.colima', 'default', 'docker.sock')}` }

const run = (command, args, options = {}) => execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', ...options }).trim()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export async function admin(method, path, body) {
  const response = await fetch(`${ADMIN}${path}`, { method, signal: AbortSignal.timeout(15_000),
    ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}) })
  const text = await response.text()
  return { status: response.status, body: text ? (() => { try { return JSON.parse(text) } catch { return text } })() : null }
}

/** The topic's subscriptions as Admin reports them (a Reader shows as a non-durable subscription while it reads). */
export async function subscriptions() {
  const stats = await admin('GET', `/admin/v2/persistent/${NAMESPACE}/orders/stats`)
  if (stats.status !== 200) throw new Error(`stats ${stats.status}: ${JSON.stringify(stats.body)}`)
  return Object.keys(stats.body.subscriptions ?? {})
}

export async function brokerEnvironment(evidenceDir) {
  const log = (entry) => appendFileSync(join(evidenceDir, 'pulsar-environment.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n')
  let startedColima = false
  let startedContainer = null
  const colimaRunning = () => { try { run('colima', ['status']); return true } catch { return false } }
  if (!colimaRunning()) {
    run('colima', ['start'], { timeout: 600_000 })
    startedColima = true
  }
  const containers = run('docker', ['ps', '-a', '--format', '{{.Names}}\t{{.Image}}\t{{.State}}'], { env: DOCKER_ENV }).split('\n').map((line) => line.split('\t'))
  // The plain local Pulsar (127.0.0.1:6650 / :8080, unauthenticated); its image may show only as an id.
  const pulsar = containers.find(([name]) => /pulsar/.test(name) && !/secure|tls/.test(name))
  if (!pulsar) throw new Error(`no Pulsar container: ${JSON.stringify(containers)}`)
  if (pulsar[2] !== 'running') {
    run('docker', ['start', pulsar[0]], { env: DOCKER_ENV })
    startedContainer = pulsar[0]
  }
  log({ startedColima, container: pulsar[0], image: pulsar[1], wasRunning: pulsar[2] === 'running' })
  for (let i = 0; ; i += 1) {
    try { if ((await admin('GET', '/admin/v2/clusters')).status === 200) break } catch { /* not up yet */ }
    if (i > 120) throw new Error('Pulsar Admin did not come up')
    await sleep(2000)
  }
  const version = await fetch(`${ADMIN}/admin/v2/brokers/version`).then((r) => r.text()).catch(() => 'unknown')
  const namespacesBefore = (await admin('GET', '/admin/v2/namespaces/public')).body
  if (Array.isArray(namespacesBefore) && namespacesBefore.includes(NAMESPACE)) {
    // A leftover of an earlier run of this suite (its own namespace only).
    for (const topic of (await admin('GET', `/admin/v2/namespaces/${NAMESPACE}/topics`)).body ?? []) {
      log({ removedLeftoverTopic: topic, result: await admin('DELETE', `/admin/v2/persistent/${topic.replace('persistent://', '')}?force=true`) })
    }
    log({ removedLeftover: NAMESPACE, result: await admin('DELETE', `/admin/v2/namespaces/${NAMESPACE}`) })
  }
  log({ version, namespacesBefore, createNamespace: await admin('PUT', `/admin/v2/namespaces/${NAMESPACE}`) })
  // The standalone broker deletes a topic idle for 60 s; this namespace keeps its topic for the run.
  log({ keepIdleTopics: await admin('POST', `/admin/v2/namespaces/${NAMESPACE}/inactiveTopicPolicies`,
    { deleteWhileInactive: false, maxInactiveDurationSeconds: 3600, inactiveTopicDeleteMode: 'delete_when_no_subscriptions' }) })
  log({ createTopic: await admin('PUT', `/admin/v2/persistent/${NAMESPACE}/orders`) })

  return {
    namespace: NAMESPACE,
    container: pulsar[0],
    async cleanup() {
      try {
        log({ subscriptionsAtCleanup: await subscriptions().catch((e) => String(e)) })
        log({ deleteTopic: await admin('DELETE', `/admin/v2/persistent/${NAMESPACE}/orders?force=true`) })
        // This broker refuses forced namespace deletion; the namespace is empty once its one topic is gone.
        log({ deleteNamespace: await admin('DELETE', `/admin/v2/namespaces/${NAMESPACE}`) })
        log({ namespacesAfter: (await admin('GET', '/admin/v2/namespaces/public')).body })
      } finally {
        if (startedContainer) log({ stopContainer: run('docker', ['stop', startedContainer], { env: DOCKER_ENV }) })
        if (startedColima) { run('colima', ['stop'], { timeout: 300_000 }); log({ stoppedColima: true }) }
      }
    },
  }
}

/**
 * A message from outside the app (the broker's own CLI inside the container), for the live view and search to find
 * while the app cannot send one (see the report). Its body is the run's marker.
 */
export function produceOutside(container, body) {
  // The CLI splits `-m` on commas by default and batches: a JSON body with a comma would become two non-JSON
  // messages in one batched entry, which search counts as "bodies not scanned". One message,
  // one entry: a newline separator (JSON.stringify never writes one) and no batching.
  if (body.includes('\n')) throw new Error('the outside body must be one line')
  const out = run('docker', ['exec', container, 'bin/pulsar-client', 'produce', TOPIC, '-m', body, '-s', '\n', '--disable-batching'], { env: DOCKER_ENV, timeout: 120_000 })
  if (!/\b1 messages successfully produced/.test(out)) throw new Error(`expected exactly one message produced: ${out.split('\n').at(-1)}`)
  return out
}

/**
 * A run-scoped TLS + JWT Pulsar (the infra/broker/docker-compose.secure.yml profile, rebuilt here so nothing under
 * infra/ is written): its own CA, broker certificate and token key pair under the e2e target directory (Colima
 * mounts only the home directory), container `penguin-packaged-e2e-pulsar-secure` on 127.0.0.1:6651 (TLS) and
 * 127.0.0.1:8081 (Admin). It holds only the dedicated namespace. Removed with its files by cleanup().
 */
export async function secureBroker(dir) {
  const image = 'apachepulsar/pulsar@sha256:cd5d4a64a32c0770d5d2dbb526169a70081605bbec4b59b73471b68d0a451fb4'
  const name = 'penguin-packaged-e2e-pulsar-secure'
  const { mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const ssl = (args) => run('openssl', args, { cwd: dir })
  ssl(['genrsa', '-out', 'ca.key.pem', '2048'])
  ssl(['req', '-x509', '-new', '-nodes', '-key', 'ca.key.pem', '-sha256', '-days', '2', '-subj', '/CN=Penguin Packaged E2E Test CA', '-out', 'ca.cert.pem'])
  ssl(['genrsa', '-out', 'broker.key.pem', '2048'])
  ssl(['req', '-new', '-key', 'broker.key.pem', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'extendedKeyUsage=serverAuth', '-out', 'broker.csr.pem'])
  ssl(['x509', '-req', '-in', 'broker.csr.pem', '-CA', 'ca.cert.pem', '-CAkey', 'ca.key.pem', '-CAcreateserial', '-sha256', '-days', '2', '-copy_extensions', 'copy', '-out', 'broker.cert.pem'])
  ssl(['pkcs8', '-topk8', '-nocrypt', '-inform', 'PEM', '-in', 'broker.key.pem', '-outform', 'PEM', '-out', 'broker.key-pk8.pem'])
  run('docker', ['run', '--rm', '-v', `${dir}:/keys`, image, 'bin/pulsar', 'tokens', 'create-key-pair', '--output-private-key', '/keys/private.key', '--output-public-key', '/keys/public.key'], { env: DOCKER_ENV, timeout: 180_000 })
  const token = run('docker', ['run', '--rm', '-v', `${dir}:/keys`, image, 'bin/pulsar', 'tokens', 'create', '--private-key', 'file:///keys/private.key', '--subject', 'admin'], { env: DOCKER_ENV, timeout: 180_000 }).split('\n').at(-1)
  writeFileSync(`${dir}/admin.jwt`, token)
  run('chmod', ['-R', 'a+r', dir])
  const env = {
    authenticationEnabled: 'true', authorizationEnabled: 'true', superUserRoles: 'admin',
    authenticationProviders: 'org.apache.pulsar.broker.authentication.AuthenticationProviderToken', tokenPublicKey: 'file:///pulsar/secure/public.key',
    brokerClientAuthenticationPlugin: 'org.apache.pulsar.client.impl.auth.AuthenticationToken', brokerClientAuthenticationParameters: 'file:///pulsar/secure/admin.jwt',
    allowAutoTopicCreation: 'false', brokerServicePortTls: '6651', tlsCertificateFilePath: '/pulsar/secure/broker.cert.pem',
    tlsKeyFilePath: '/pulsar/secure/broker.key-pk8.pem', tlsAllowInsecureConnection: 'false', tlsRequireTrustedClientCertOnConnect: 'false',
  }
  run('docker', ['rm', '-f', name], { env: DOCKER_ENV })
  run('docker', ['run', '-d', '--name', name, '-v', `${dir}:/pulsar/secure:ro`, '-p', '127.0.0.1:8081:8080', '-p', '127.0.0.1:6651:6651',
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `PULSAR_PREFIX_${key}=${value}`]), image,
    'bash', '-c', 'bin/apply-config-from-env.py conf/standalone.conf && exec bin/pulsar standalone --no-functions-worker'], { env: DOCKER_ENV })
  const call = (method, path, body) => fetch(`http://127.0.0.1:8081${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) }).then((r) => r.status)
  for (let i = 0; ; i += 1) {
    try { if ((await call('GET', '/admin/v2/clusters')) === 200) break } catch { /* not up yet */ }
    if (i > 120) throw new Error('secure Pulsar did not come up')
    await sleep(2000)
  }
  const unauthenticated = (await fetch('http://127.0.0.1:8081/admin/v2/clusters')).status
  const setup = [await call('PUT', `/admin/v2/namespaces/${NAMESPACE}`), await call('POST', `/admin/v2/namespaces/${NAMESPACE}/inactiveTopicPolicies`,
    { deleteWhileInactive: false, maxInactiveDurationSeconds: 3600, inactiveTopicDeleteMode: 'delete_when_no_subscriptions' }), await call('PUT', `/admin/v2/persistent/${NAMESPACE}/orders`)]
  return {
    token, unauthenticated, setup,
    cleanup() {
      run('docker', ['rm', '-f', name], { env: DOCKER_ENV })
      rmSync(dir, { recursive: true, force: true })
    },
  }
}
