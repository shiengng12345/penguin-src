// The new-look screenshots' data (e2e/premium-shots.mjs, `?data=premium` on e2e/final-design-harness.html): the made-up
// content the design mocks show (ui-premium/data.json, values copied in; nothing here reads the notes folder), answered
// at the Tauri command boundary in the shapes Rust answers them. Sites SA (QAT, UAT, STRESS), CP (QAT, UAT), AP (QAT,
// nothing set); SA · QAT has Vault 经过平台. Hosts are *.example.invalid only; no company or person names, no production.
// Argo CD, Jenkins and Grafana answer made-up apps, jobs and dashboards (the Ops frame's shots).
// `state`: the Vault page's case — data (admin/uat open), empty (nothing picked), error (reading a secret times out),
// long (long folder and secret names, 40 keys).
import { PLACES } from '../src/test/capability-fixtures'

export type PremiumState = 'data' | 'empty' | 'error' | 'long'
type Args = Record<string, unknown>

const CHECKED = Date.UTC(2026, 11, 30, 2, 0)
const status = (word: string) => ({ status: word, checkedAt: CHECKED })
const direct = (site: string, env: string) => {
  const host = `${site}-${env}`.toLowerCase()
  return { env, vaultUrl: `https://vault.${host}.example.invalid`, argoUrl: `https://argocd.${host}.example.invalid`, pulsars: [], vaultStatus: status('ok'), argoStatus: status('ok') }
}
export const PREMIUM_SITES = [
  { key: 'SA', environments: [
    { env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null, vaultMount: 'secret',
      platform: { site: 'sa', project: 'sa-pay', env: 'qat' }, vaultRoute: 'platform', argoRoute: 'platform' },
    direct('SA', 'UAT'), direct('SA', 'STRESS'),
  ] },
  { key: 'CP', environments: [direct('CP', 'QAT'), direct('CP', 'UAT')] },
  { key: 'AP', environments: [{ env: 'QAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] },
]

const SECRET = {
  DB_HOST: 'pg.sa-qat.example.invalid:5432',
  DB_USER: 'payment_app',
  DB_PASSWORD: 'fixture-db-Passw0rd',
  REDIS_URL: 'redis://redis.sa-qat.example.invalid:6379/2',
  KAFKA_BROKERS: 'kafka-1.sa-qat.example.invalid:9092,kafka-2.sa-qat.example.invalid:9092',
  FEATURE_FLAGS: { newCheckout: true, retries: 3, settlementWindowMinutes: 15 },
}
const LONG_FOLDER = 'payments/settlement/reconciliation/workers/'
const LONG_NAME = 'payment-gateway-settlement-reconciliation-worker-uat-lane-e'
// 34 made-up keys after the six above (data.json `vault.long.extraKeys`).
const PARTS = ['SETTLEMENT', 'RECONCILIATION', 'PAYOUT', 'LEDGER', 'WEBHOOK', 'RETRY', 'BATCH']
const LONG_SECRET = {
  ...SECRET,
  ...Object.fromEntries(Array.from({ length: 34 }, (_, i) => {
    const key = `${PARTS[i % PARTS.length]}_WORKER_${String(i + 1).padStart(2, '0')}_${i % 3 === 0 ? 'ENDPOINT' : i % 3 === 1 ? 'TIMEOUT_MS' : 'QUEUE'}`
    const value = i % 3 === 0 ? `https://worker-${i + 1}.sa-qat.example.invalid/v2/${PARTS[i % PARTS.length]!.toLowerCase()}` : i % 3 === 1 ? 1500 + i * 250 : `queue.${PARTS[i % PARTS.length]!.toLowerCase()}.lane-e.${i + 1}`
    return [key, value]
  })),
}

const TREE: Record<string, string[]> = {
  '': ['admin/', 'auth/', 'common/', 'payments/'],
  'admin/': ['uat', 'uat-st', 'uat-lane-a', 'uat-lane-b', 'uat-lane-d', LONG_NAME],
  'auth/': ['uat'],
  'common/': ['uat'],
  'payments/': ['settlement/'],
  'payments/settlement/': ['reconciliation/'],
  'payments/settlement/reconciliation/': ['workers/'],
  [LONG_FOLDER]: [LONG_NAME, 'uat'],
}
const TIMEOUT = { code: 'TIMEOUT', message_zh: '平台没有回应：等了 10 秒（vault.sa-qat.example.invalid）', message_en: 'The platform did not answer within 10 s (vault.sa-qat.example.invalid).', retryable: true }

const upRow = (module: string, site: string | null, env: string | null, target: string) =>
  ({ module, site, env, extra: null, target, state: 'up', ok: true, latencyMs: 96, reason: null, fails: 0, downSince: null, checkedAt: Date.now(), openedAnyway: false })
/** The network check: 10 of 10 up. */
function network() {
  const checks = [
    upRow('platform', null, null, 'platform.example.invalid:443'), upRow('jenkins', null, null, 'jenkins.example.invalid:443'), upRow('grafana', null, null, 'grafana.example.invalid:443'),
    ...['UAT', 'STRESS'].flatMap((env) => [upRow('vault', 'SA', env, `vault.sa-${env.toLowerCase()}.example.invalid:443`), upRow('argocd', 'SA', env, `argocd.sa-${env.toLowerCase()}.example.invalid:443`)]),
    upRow('vault', 'CP', 'QAT', 'vault.cp-qat.example.invalid:443'), upRow('vault', 'CP', 'UAT', 'vault.cp-uat.example.invalid:443'), upRow('argocd', 'CP', 'QAT', 'argocd.cp-qat.example.invalid:443'),
  ]
  return { lastRoundAt: Date.now(), roundEverySeconds: 5, failsToDown: 3, up: checks.length, total: checks.length, checks, timeline: [] }
}

/** The platform as Rust's `platform_state` answers it: an address, a token read 5 minutes ago with 29 days left. */
function platform() {
  const features = ['argocd_read', 'argocd_logs', 'argocd_events', 'argocd_env', 'argocd_restart', 'vault_read', 'vault_edit']
  return {
    address: 'https://platform.example.invalid', tokenSaved: true, token: 'valid', routed: true, checkedAt: Date.now() - 5 * 60_000, error: null,
    status: { status: 'ok', checkedAt: Date.now() - 5 * 60_000 },
    me: {
      expiresAt: new Date(Date.now() + 29 * 86_400_000).toISOString(), daysLeft: 29, hoursLeft: 29 * 24, state: 'valid',
      systems: [{ system: 'argocd', canView: true, canChange: true }, { system: 'vault', canView: true, canChange: true }],
      environments: [{ site: 'sa', project: 'sa-pay', env: 'qat', features, usable: true }],
    },
  }
}

const op = (args: Args): Args => (args.args ?? {}) as Args

// The other Ops tools (S5 shots): made-up apps, jobs and dashboards with neutral names.
const verdict = (level: 'problem' | 'busy' | 'ok', zh: string, en: string) => ({ level, zh, en })
const app = (name: string, health: string, sync: string, v = verdict('ok', '正常运行。', 'Running normally.')) =>
  ({ name, project: 'sa-pay', namespace: 'sa-qat', health, sync, operation: null, revision: '4e1d9a2', autoSync: true, verdict: v })
const APPS = [
  app('payment-api', 'Healthy', 'Synced'),
  app('settlement-worker', 'Degraded', 'Synced', verdict('problem', 'settlement-worker 拉不到镜像（ImagePullBackOff），1 个 Pod 起不来。', 'settlement-worker cannot pull its image (ImagePullBackOff); 1 pod is down.')),
  app('ledger-service', 'Healthy', 'OutOfSync', verdict('busy', '和 Git 不一致：1 个资源待同步。', 'Out of sync with Git: 1 resource to sync.')),
  app('webhook-gateway', 'Healthy', 'Synced'),
  app('risk-engine', 'Progressing', 'Synced', verdict('busy', '正在滚动更新：2 个 Pod 里 1 个已就绪。', 'Rolling out: 1 of 2 pods ready.')),
]
/** An app's page: one Deployment with two pods and a Service, made-up names (Argo CD's tree, names and states only). */
const node = (uid: string, kind: string, name: string, health: string, parents: string[], extra: Record<string, unknown> = {}) => ({
  uid, group: kind === 'Deployment' || kind === 'ReplicaSet' ? 'apps' : '', kind, namespace: 'sa-qat', name, health, message: '', reason: null, parents,
  createdAt: '2026-12-28T08:40:00Z', revision: kind === 'ReplicaSet' ? '7' : null, version: 'v1', images: kind === 'Pod' ? ['registry.example.invalid/sa/app:1.8.2'] : [],
  nodeName: kind === 'Pod' ? 'node-a' : null, containers: kind === 'Pod' ? '1/1' : null, workloadState: null, ...extra })
const appDetail = (name: string) => {
  const one = APPS.find((app) => app.name === name) ?? APPS[0]!
  return {
    ...structuredClone(one), repo: 'https://git.example.invalid/deploy.git', path: `qat/${one.name}`, targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
    resources: [
      { group: 'apps', kind: 'Deployment', namespace: 'sa-qat', name: one.name, health: one.health, message: '', sync: one.sync },
      { group: '', kind: 'Service', namespace: 'sa-qat', name: one.name, health: 'Healthy', message: '', sync: 'Synced' },
    ],
    pods: [{ name: `${one.name}-7d9f-a1`, namespace: 'sa-qat', health: 'Healthy' }, { name: `${one.name}-7d9f-b2`, namespace: 'sa-qat', health: 'Healthy' }],
    tree: [
      node('d1', 'Deployment', one.name, one.health, []), node('s1', 'Service', one.name, 'Healthy', []),
      node('r1', 'ReplicaSet', `${one.name}-7d9f`, 'Healthy', ['d1']),
      node('p1', 'Pod', `${one.name}-7d9f-a1`, 'Healthy', ['r1']), node('p2', 'Pod', `${one.name}-7d9f-b2`, 'Healthy', ['r1']),
    ],
    history: [{ id: 7, revision: '4e1d9a2', deployedAt: '2026-12-29T03:00:00Z', repo: '', path: `qat/${one.name}` }],
    nextStep: null, blocking: [],
  }
}
const job = (fullName: string, kind: 'folder' | 'job', status: string) => ({ name: fullName.split('/').pop()!, fullName, kind, status, depth: fullName.split('/').length - 1 })
const JOBS = [
  job('payments', 'folder', 'unknown'), job('payments/payment-api-deploy', 'job', 'success'), job('payments/settlement-worker-deploy', 'job', 'failed'),
  job('payments/ledger-service-deploy', 'job', 'building'), job('platform', 'folder', 'unknown'), job('platform/webhook-gateway-deploy', 'job', 'success'),
]
const hit = (uid: string, title: string, folderTitle: string) => ({ uid, title, folderTitle, tags: [], url: `/d/${uid}` })
const DASHBOARDS = [hit('pay-api', 'payment-api 概览', 'payments'), hit('settle', 'settlement-worker 队列', 'payments'), hit('k8s-pods', 'Pod 资源', 'platform'), hit('ledger', 'ledger-service 延迟', 'payments')]
const HELD = (system: string) => (system === 'vault' || system === 'argocd'
  // No direct credential saved for a Vault / Argo CD place here (SA · QAT goes 经过平台).
  ? { set: false, username: null, kind: null, secret: null }
  : { set: true, username: system === 'sls' ? 'fixture-access-key-id' : 'ops-reader', kind: 'token', secret: 'fixture-token-0000', securityToken: null })

/** The answers for one Vault state, to layer over a fixture backend's (they win). */
export function premiumAnswers(state: PremiumState): Record<string, (args: Args) => unknown> {
  return {
    sites_list: () => structuredClone(PREMIUM_SITES),
    ops_capabilities: (args) => ({ ...(String(args.site) === 'SA' && String(args.env) === 'QAT' ? PLACES.platformOnly : PLACES.direct), site: String(args.site), env: String(args.env) }),
    platform_state: () => platform(),
    sase_gate_status: () => network(),
    sase_gate_recheck: () => network(),
    vault_mounts: () => [{ path: 'secret', version: '2' }],
    vault_list: (args) => TREE[String(op(args).path ?? '')] ?? [],
    vault_read: (args) => {
      if (state === 'error') throw TIMEOUT
      const path = String(op(args).path)
      const data = path === 'admin/uat' ? SECRET : path === `${LONG_FOLDER}${LONG_NAME}` || path === `admin/${LONG_NAME}` ? LONG_SECRET : { VALUE: 'fixture-value' }
      return { path, data: structuredClone(data), version: 12, createdTime: '2026-12-28T08:42:00Z', deleted: false, destroyed: false }
    },
    ops_credential_status: (args) => HELD(String(args.system)),
    argocd_list_apps: () => structuredClone(APPS),
    argocd_app: (args) => appDetail(String(op(args).app)),
    jenkins_list_jobs: () => structuredClone(JOBS),
    jenkins_queue: () => [],
    // Agent 任务: no run yet (Argo CD's and Grafana's 排查 cards ask for the last ones).
    agent_task_runs: () => [],
    grafana_alerts: () => [],
    grafana_search: () => structuredClone(DASHBOARDS),
    grafana_datasources: () => [{ uid: 'prom', name: 'Prometheus', type: 'prometheus', isDefault: true }],
    grafana_argo_link_get: () => null,
    vault_versions: (args) => ({
      path: op(args).path, currentVersion: 12, updatedTime: null,
      versions: [['2026-12-28T08:42:00Z', 12], ['2026-12-21T03:10:00Z', 11], ['2026-12-09T06:55:00Z', 10]].map(([createdTime, version]) => ({ version, createdTime, deletionTime: null, destroyed: false })),
    }),
  }
}

/** What the App asks at start that no fixture backend answers (`?data=start` or `premium`): neutral answers, used only
 *  when nothing else answers, so every remaining unanswered command is one a page really needs. `sitesList`: the place's
 *  own `sites_list` (Rust's `sites_recheck` answers the same list). */
export function premiumStartAnswers(sitesList: () => Promise<unknown>): Record<string, (args: Args) => unknown> {
  const probed = Date.UTC(2026, 11, 30, 2, 0)
  return {
    runtime_get_status: () => ({ prevent_sleep: false, platform_supported: true, sources: [], policy: { mode: 'never', auto_conditions: [] } }),
    db_count_error_log_since: () => 0, db_count_history: () => 0, db_list_history: () => [], db_list_saved_requests: () => [],
    // No sign-in in this build (as loginApi's NONE): the gate sits outside App anyway.
    lark_login_status: () => ({ phase: 'not_set_up', identity: null, tenantTail: null, validUntil: null, nextCheckAt: null, reason: null, transientCode: null, flow: null, requestedScopes: [], addedByLark: '' }),
    settings_ai_ready: () => null,
    read_config: () => '',
    sites_recheck: () => sitesList(),
    open_link_take: () => [],
    registry_search_packages: () => [],
    ops_credential_status: (args) => HELD(String(args.system)),
    grafana_url_get: () => 'https://grafana.example.invalid',
    // Ops asks these while it is kept behind another module (a Client shot that starts on Ops).
    jenkins_url_get: () => 'https://jenkins.example.invalid',
    sls_settings_get: () => null,
    aliyun_idaas_status: () => null,
    broker_test_connection: () => ({ source: 'pulsar-admin-rest', observedAt: new Date(probed).toISOString(), freshnessMs: 0, warnings: [], data: {
      probedAt: probed, brokerVersion: '4.2.4', clusters: ['standalone'], endpoints: {}, canPeek: true, peekRequiresSubscription: false, peekOnPartitionedAllowed: false,
      batchFrameSeen: false, binaryProtocolReachable: true, webSocketEnabled: true, canProduce: false, canProduceProbed: false, canWrite: false, canWriteProbed: false,
      discoveryStatus: 'healthy', hasMetrics: true, warnings: [], source: 'pulsar-admin-rest' } }),
  }
}

/** App storage as the fixtures keep it, without a production environment (no PROD row, AGENT-RULES). */
export function premiumAppValues(values: Record<string, string>): Record<string, string> {
  const out = { ...values }
  for (const key of ['penguin-grpc-web-environments', 'penguin-grpc-environments']) {
    const list = out[key] ? (JSON.parse(out[key]!) as Array<{ name: string; site?: string }>) : null
    if (list) out[key] = JSON.stringify(list.filter((one) => one.name.toUpperCase() !== 'PROD'))
  }
  return out
}

/** An answer with the fixtures' package scope swapped for a neutral one (no company names in the shots). */
export function premiumScrub<T>(answer: T): T {
  if (typeof answer === 'string') return (answer.includes('@snsoft/') ? answer.replaceAll('@snsoft/', '@demo/') : answer) as T
  if (answer === null || typeof answer !== 'object') return answer
  const text = JSON.stringify(answer)
  return text.includes('@snsoft/') ? (JSON.parse(text.replaceAll('@snsoft/', '@demo/')) as T) : answer
}
