// A stand-in desktop backend for the Vault module (Vault, Argo CD, Jenkins, SLS) in a plain browser, used by
// e2e/ops-harness.html for its screenshots. It answers the module's Tauri commands from fixed data so the real panes
// run end to end. Every name, address and value here is made-up fixture data (example.invalid hosts), not a secret.
// `fail=sase` answers every Vault / Argo CD call with the NETWORK_DOWN refusal Rust gives while that address is down;
// `fail=locate-<why>` answers SLS's `sls_logs` with `at` as a log not placed for that reason.
// `link`: an "open in Penguin" link, handed out once by open_link_take, as the app hands a cold start's link.
// `rerun` picks what 用同样参数再跑 of a build finds (see `jenkinsFixture`).

import { PLACES } from '../src/test/capability-fixtures'

type InvokeArgs = Record<string, unknown>
type Handler = (command: string, args?: InvokeArgs) => Promise<unknown>
type TauriInternals = { invoke: Handler; transformCallback: () => number; unregisterCallback: () => void; [key: string]: unknown }

const envOf = (env: string, vault: string | null, argo: string | null, vaultStatus: string | null, argoStatus: string | null) => ({
  env, vaultUrl: vault, argoUrl: argo, pulsars: [],
  vaultStatus: vaultStatus ? { status: vaultStatus, checkedAt: Date.now() - 60_000 } : null,
  argoStatus: argoStatus ? { status: argoStatus, checkedAt: Date.now() - 60_000 } : null,
})
const SITES = [
  { key: 'CP', environments: [
    envOf('QAT', 'http://cp-vault-qat.example.invalid', 'http://cp-argocd-qat.example.invalid', 'ok', 'ok'),
    envOf('UAT', 'http://cp-vault-uat.example.invalid', 'http://cp-argocd-uat.example.invalid', 'ok', 'ok'),
  ] },
  { key: 'NP', environments: [
    envOf('QAT', 'http://np-vault-qat.example.invalid', 'http://np-argocd-qat.example.invalid', 'ok', 'credentials_rejected'),
    envOf('UAT', 'http://np-vault-uat.example.invalid', null, 'ok', null),
  ] },
  { key: 'ZP', environments: [envOf('UAT', 'http://zp-vault-uat.example.invalid', null, 'ok', null)] },
  { key: 'CP1', environments: [envOf('UAT', null, null, null, null)] },
]

const TREE: Record<string, string[]> = {
  '': ['admin/', 'auth/', 'captcha/', 'ccms/', 'common/'],
  'admin/': ['uat', 'uat-st'],
  'auth/': ['uat', 'uat-st', 'uat-swim', 'uat-swim-ai-manual-kyc'],
  'captcha/': ['uat'],
  'ccms/': ['uat', 'uat-swim'],
  'common/': ['uat'],
}

const SECRETS: Record<string, Record<string, Record<string, unknown>>> = {
  CP: {
    'auth/uat': { DB_HOST: 'pg-cp-uat.internal:5432', DB_USER: 'auth_svc', JWT_ISSUER: 'fpms-cp-uat', PASSKEY_ORIGIN: 'https://cp-uat.example.invalid', PASSKEY_RP_ID: 'cp-uat.example.invalid', SMS_PROVIDER: 'twilio', TOKEN_TTL_SECONDS: 3600 },
    'auth/uat-swim-ai-manual-kyc': { DB_HOST: 'pg-cp-uat.internal:5432', DB_USER: 'auth_svc', KYC_MODE: 'ai-manual', KYC_QUEUE: 'kyc-ai-manual', SMS_PROVIDER: 'twilio' },
  },
  NP: {
    'auth/uat': { DB_HOST: 'pg-np-uat.internal:5432', DB_USER: 'auth_svc', JWT_ISSUER: 'fpms-np-uat', LEGACY_SMS_GATEWAY: 'smsgw.np.internal', SMS_PROVIDER: 'twilio', TOKEN_TTL_SECONDS: 3600 },
  },
}

const secretOf = (site: string, path: string) => {
  const data = SECRETS[site]?.[path] ?? SECRETS.CP![path] ?? { VALUE: 'example' }
  return { path, data, version: site === 'NP' ? 9 : 12, createdTime: new Date(Date.now() - 3 * 86_400_000).toISOString(), deleted: false, destroyed: false }
}

const verdict = (level: string, zh: string, en: string) => ({ level, zh, en })
const APPS = [
  { name: 'fpms-nt-ccms', project: 'fpms', namespace: 'fpms-qat', health: 'Degraded', sync: 'Synced', operation: null, revision: '9f3c2a1', autoSync: false,
    verdict: verdict('problem', 'ccms-rollout 拉不到镜像（ImagePullBackOff），2 个 Pod 起不来。', 'ccms-rollout cannot pull its image (ImagePullBackOff); 2 pods are down.') },
  { name: 'fpms-nt-auth', project: 'fpms', namespace: 'fpms-qat', health: 'Healthy', sync: 'OutOfSync', operation: null, revision: '4b1d8e0', autoSync: false,
    verdict: verdict('busy', '和 Git 不一致：1 个资源待同步。', 'Out of sync with Git: 1 resource to sync.') },
  ...['fpms-nt-admin', 'fpms-nt-captcha', 'fpms-nt-common', 'fpms-nt-journey', 'fpms-nt-livechat'].map((name) => ({
    name, project: 'fpms', namespace: 'fpms-qat', health: 'Healthy', sync: 'Synced', operation: null, revision: '4b1d8e0', autoSync: true, verdict: verdict('ok', '正常', 'Healthy'),
  })),
]

const appDetail = (name: string) => {
  const app = APPS.find((one) => one.name === name) ?? APPS[0]!
  const bad = app.health === 'Degraded'
  return {
    ...app, repo: 'git@git.example.invalid:fpms/deploy.git', path: `qat/${name}`, targetRevision: 'main', operationMessage: null, operationFinishedAt: null, conditions: [],
    resources: bad
      ? [
          { group: 'argoproj.io', kind: 'Rollout', namespace: 'fpms-qat', name: 'ccms-rollout', health: 'Degraded', message: 'ImagePullBackOff：registry.example.invalid/fpms/ccms:3.4.1 拒绝访问', sync: 'Synced' },
          { group: '', kind: 'Service', namespace: 'fpms-qat', name: 'ccms', health: 'Healthy', message: '', sync: 'Synced' },
          { group: '', kind: 'ConfigMap', namespace: 'fpms-qat', name: 'ccms-config', health: '', message: '', sync: 'Synced' },
        ]
      : [{ group: '', kind: 'ConfigMap', namespace: 'fpms-qat', name: `${name}-config`, health: '', message: '', sync: app.sync }],
    pods: bad ? [{ name: 'ccms-rollout-7bc87f7656-k2x9p', namespace: 'fpms-qat', health: 'Degraded' }, { name: 'ccms-rollout-7bc87f7656-q8w1m', namespace: 'fpms-qat', health: 'Degraded' }] : [],
    history: [
      { id: 42, revision: '9f3c2a1d', deployedAt: new Date(Date.now() - 40 * 60_000).toISOString(), repo: '', path: `qat/${name}` },
      { id: 41, revision: '4b1d8e07', deployedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), repo: '', path: `qat/${name}` },
      { id: 40, revision: '1a2b3c4d', deployedAt: new Date(Date.now() - 6 * 86_400_000).toISOString(), repo: '', path: `qat/${name}` },
    ],
  }
}

const JOBS = [
  { name: 'FPMS_NT', fullName: 'FPMS_NT', kind: 'folder', status: 'unknown', depth: 0 },
  { name: 'player-service-deploy', fullName: 'FPMS_NT/player-service-deploy', kind: 'job', status: 'failed', depth: 1 },
  { name: 'payment-deploy', fullName: 'FPMS_NT/payment-deploy', kind: 'job', status: 'success', depth: 1 },
  { name: 'admin-grpc-web', fullName: 'FPMS_NT/admin-grpc-web', kind: 'job', status: 'building', depth: 1 },
  { name: 'FLINK', fullName: 'FLINK', kind: 'folder', status: 'unknown', depth: 0 },
  { name: 'flink-job-sync', fullName: 'FLINK/flink-job-sync', kind: 'job', status: 'success', depth: 1 },
  { name: 'FRONTEND', fullName: 'FRONTEND', kind: 'folder', status: 'unknown', depth: 0 },
]

// Jenkins: the job's parameters as the page reads them, and what its builds ran with (#241 itself a rerun of #238, by
// Jenkins' own Rebuild). `rerun`: same (every value as it was), mixed (a password, a list not read, a hidden value worked
// out again, a parameter added since and one removed), blocked (a choice no longer offered, an empty required value),
// file (a file parameter), failed (the check gets no answer). A build started shows on the next read, by its queue item.
const jenkinsParam = (name: string, kind: string, patch: Record<string, unknown> = {}) => ({ name, kind, description: '', default: '', choices: [], multiple: false, ...patch })
const JENKINS_PARAMS = [
  jenkinsParam('SITE', 'StringParameterDefinition', { default: 'CP' }),
  jenkinsParam('ENV', 'ChoiceParameterDefinition', { default: 'QAT', choices: ['QAT', 'UAT'] }),
  jenkinsParam('BRANCH', 'StringParameterDefinition', { default: 'main' }),
  jenkinsParam('SERVICES', 'ExtendedChoiceParameterDefinition', { default: 'player-service', choices: ['player-service', 'wallet', 'payment'], multiple: true }),
  jenkinsParam('VERSION', 'StringParameterDefinition', { required: true }),
  jenkinsParam('USE_DOCKER_CACHE', 'BooleanParameterDefinition', { default: 'true' }),
  jenkinsParam('RELEASE_NOTES', 'TextParameterDefinition', { multiline: true }),
]
const RAN: Record<string, string> = { SITE: 'CP', ENV: 'QAT', BRANCH: 'main', SERVICES: 'player-service,wallet', VERSION: '3.4.1', USE_DOCKER_CACHE: 'true', RELEASE_NOTES: 'Fix the login timeout\nRetry the wallet sync' }

function jenkinsFixture(mode: string | null) {
  const params = mode === 'mixed'
    ? [...JENKINS_PARAMS, jenkinsParam('DEPLOY_PASSWORD', 'PasswordParameterDefinition'), jenkinsParam('NAMESPACE', 'CascadeChoiceParameter', { default: null, multiple: null, control: 'unknown', choicesWhy: 'timeout' }),
        jenkinsParam('IMAGE_TAG', 'DynamicReferenceParameter', { default: 'player-service-3.4.1-d4e5f6', control: 'hidden' }), jenkinsParam('SKIP_TESTS', 'BooleanParameterDefinition', { default: 'false' })]
    : mode === 'file' ? [...JENKINS_PARAMS, jenkinsParam('UPLOAD', 'FileParameterDefinition')] : JENKINS_PARAMS
  const ran: Record<string, string> = mode === 'mixed' ? { ...RAN, NAMESPACE: 'lane-b', IMAGE_TAG: 'player-service-3.4.1-a1b2c3', OLD_FLAG: 'true' }
    : mode === 'blocked' ? { ...RAN, SERVICES: 'player-service,old-svc', VERSION: '' } : RAN
  const same = (name: string) => ({ name, state: 'same', old: ran[name], send: ran[name] })
  const kept = JENKINS_PARAMS.map((p) => p.name)
  const rows = mode === 'mixed'
    ? [...kept.map(same), { name: 'DEPLOY_PASSWORD', state: 'password' }, { name: 'NAMESPACE', state: 'unread', old: 'lane-b', send: 'lane-b', why: 'timeout' },
        { name: 'IMAGE_TAG', state: 'hidden', old: ran.IMAGE_TAG, send: 'player-service-3.4.1-d4e5f6' }, { name: 'SKIP_TESTS', state: 'added', send: 'false' }, { name: 'OLD_FLAG', state: 'removed', old: 'true' }]
    : mode === 'blocked' ? kept.map((name) => (name === 'VERSION' ? { name, state: 'required', old: '' } : name === 'SERVICES' ? { name, state: 'stale', old: ran.SERVICES, gone: ['old-svc'] } : same(name)))
      : mode === 'file' ? [...kept.map(same), { name: 'UPLOAD', state: 'file' }] : kept.map(same)
  return { params, ran, rows, blocked: mode === 'blocked' || mode === 'file' }
}

const CONSOLE = [
  'Started by user albertKok',
  '14:02:11 Building player-service 3.4.1',
  '14:03:40 Tests run: 212, Failures: 0',
  '14:04:02 Pushing image registry.example.invalid/fpms-nt/player-service:3.4.1',
  '14:04:05 denied: requested access to the resource is denied',
  '14:04:05 Finished: FAILURE',
  '',
].join('\n')

// SLS: one project; its logstore payment-service-demo holds 250 logs, one every 6 s over the 25 minutes before SLS_END,
// read as Rust answers them: in [from, to), newest first unless reverse is false, offset and line honoured.
const SLS_PROJECT = 'demo-logs'
const SLS_END = Date.UTC(2026, 11, 7, 6, 30) / 1000 // 14:30 MYT
const SLS_OPS = ['receivePlayerTransfer', 'queryBalance', 'createOrder', 'refundOrder']
// n = 0 is the newest. Five logs in a row share a traceId (one request); every 17th is an error, every 7th a warning.
const slsLog = (store: string, n: number) => {
  const level = n % 17 === 0 ? 'ERROR' : n % 7 === 0 ? 'WARN' : 'INFO'
  const body = { level, operation: SLS_OPS[n % SLS_OPS.length], httpStatus: level === 'ERROR' ? 500 : 200, traceId: `trace-demo-${String(Math.floor(n / 5)).padStart(4, '0')}`, message: level === 'ERROR' ? 'wallet did not answer within 3000 ms' : `handled request ${n}` }
  return { time: SLS_END - 6 * (n + 1), source: `10.0.${n % 4}.${10 + (n % 9)}`, topic: '', packId: `${store}-PACK-${Math.floor(n / 50)}`, packMeta: `0|MTc5NjYyNjgwMA==|${n % 50}|0`, tags: { __hostname__: `${store}-${n % 3}` }, fields: { content: JSON.stringify(body) } }
}
type SlsFixtureLog = ReturnType<typeof slsLog>
const SLS_LOGS: Record<string, SlsFixtureLog[]> = {
  'payment-service-demo': Array.from({ length: 250 }, (_, n) => slsLog('payment-service-demo', n)),
  'risk-engine-demo': Array.from({ length: 12 }, (_, n) => slsLog('risk-engine-demo', n * 20)),
}
const levelOf = (log: SlsFixtureLog): string => (JSON.parse(log.fields.content) as { level: string }).level
// shortcut: knows *, `level: X`, a quoted phrase and plain words (the search part only); add forms when a shot needs them.
function slsFound(a: InvokeArgs): SlsFixtureLog[] {
  const search = String(a.query ?? '').split('|')[0]!.trim()
  const level = /^level\s*:\s*(\w+)$/i.exec(search)?.[1]?.toUpperCase()
  const words = (/^"(.+)"$/.exec(search)?.[1] ?? search).toLowerCase()
  return (SLS_LOGS[String(a.logstore)] ?? []).filter((log) => log.time >= Number(a.from) && log.time < Number(a.to)
    && (search === '' || search === '*' || (level ? levelOf(log) === level : log.fields.content.toLowerCase().includes(words))))
}

export function installOpsFixtureBackend(fail: string | null, rerun: string | null = null, link: string | null = null): void {
  const values = new Map<string, string>()
  const jenkins = jenkinsFixture(rerun)
  let started = false
  const builds = () => [
    ...(started ? [{ number: 242, result: null, building: true, timestamp: Date.now() - 8_000, durationMs: 0, by: 'albertKok', parameters: jenkins.ran, queueId: 9001, rerunOf: { build: 241, source: 'penguin' } }] : []),
    { number: 241, result: 'FAILURE', building: false, timestamp: Date.now() - 3 * 60_000, durationMs: 134_000, by: 'albertKok', parameters: jenkins.ran, queueId: 8841, rerunOf: { build: 238, source: 'jenkins' } },
    { number: 238, result: 'SUCCESS', building: false, timestamp: Date.now() - 86_400_000, durationMs: 192_000, by: 'albertKok', parameters: { ...jenkins.ran, VERSION: '3.4.0' }, queueId: 8790 },
    { number: 233, result: 'SUCCESS', building: false, timestamp: Date.now() - 3 * 86_400_000, durationMs: 185_000, by: 'albertKok', parameters: { ...jenkins.ran, VERSION: '3.3.9' }, queueId: 8702 },
  ]
  const refuse = () => { throw { code: 'NETWORK_DOWN', message_zh: 'Vault（CP · QAT）现在连不上：等了 2.5 秒没有回应。', message_en: 'Vault (CP · QAT) cannot be reached right now: no answer within 2.5 s.', retryable: true } }
  const notHere = (command: string) => { throw new Error(`ops fixture backend: ${command} is not stood in`) }
  let linkLeft = link
  const op = (args: InvokeArgs): InvokeArgs => (args.args ?? {}) as InvokeArgs
  const answers: Record<string, (args: InvokeArgs) => unknown> = {
    db_list_app_values: () => Object.fromEntries(values),
    db_get_app_value: (args) => values.get(String(args.key)) ?? null,
    db_set_app_value: (args) => { values.set(String(args.key), String(args.value)); return null },
    db_delete_app_value: (args) => { values.delete(String(args.key)); return null },
    sites_list: () => SITES,
    // Every place here is direct: Rust's answer for an all-direct place (the Vault and Argo CD pages read it first).
    ops_capabilities: (args) => ({ ...PLACES.direct, site: String(args.site), env: String(args.env) }),
    jenkins_url_get: () => 'http://jenkins.example.invalid',
    ai_permissions_list: () => [
      { module: 'vault', op: 'read_value', default: 'deny', needsSite: true, perm: 'deny', invalid: false, overrides: [], tools: ['vault_read'] },
      { module: 'vault', op: 'reveal_values', default: 'ask', needsSite: true, perm: 'ask', invalid: false, overrides: [], tools: ['vault_read_values'] },
      { module: 'vault', op: 'write_value', default: 'deny', needsSite: true, perm: 'deny', invalid: false, overrides: [], tools: ['vault_write'] },
    ],
    vault_mounts: () => (fail === 'sase' ? refuse() : [{ path: 'FPMS-NT-V2', version: '2' }]),
    vault_list: (args) => (fail === 'sase' ? refuse() : TREE[String(op(args).path ?? '')] ?? []),
    vault_read: (args) => (fail === 'sase' ? refuse() : secretOf(String(op(args).site), String(op(args).path))),
    vault_versions: (args) => ({ path: op(args).path, currentVersion: 12, updatedTime: null, versions: [12, 11, 10].map((version) => ({ version, createdTime: new Date(Date.now() - (13 - version) * 86_400_000).toISOString(), deletionTime: null, destroyed: false })) }),
    argocd_list_apps: () => (fail === 'sase' ? refuse() : APPS),
    argocd_app: (args) => appDetail(String(op(args).app)),
    argocd_diff: () => [{ group: '', kind: 'ConfigMap', namespace: 'fpms-qat', name: 'auth-config', live: JSON.stringify({ data: { LOG_LEVEL: 'info', TOKEN_TTL_SECONDS: '1800' } }, null, 2), target: JSON.stringify({ data: { LOG_LEVEL: 'info', TOKEN_TTL_SECONDS: '3600' } }, null, 2) }],
    argocd_history: (args) => appDetail(String(op(args).app)).history,
    argocd_logs: () => [{ content: 'Back-off pulling image "registry.example.invalid/fpms/ccms:3.4.1"', time: '' }],
    jenkins_list_jobs: () => JOBS,
    jenkins_builds: (args) => {
      const job = { fullName: op(args).job, buildable: true, lastParameters: jenkins.ran, parameters: jenkins.params, builds: builds() }
      if (op(args).rerun_of === undefined) return job
      if (rerun === 'failed') throw { code: 'TIMEOUT', message_zh: 'Jenkins 20 秒内没有回应。', message_en: 'Jenkins did not answer within 20 s.', retryable: true }
      return { ...job, rerun: { fromBuild: op(args).rerun_of, blocked: jenkins.blocked, rows: jenkins.rows } }
    },
    jenkins_trigger: (args) => { started = true; return { queueId: 9001, job: op(args).job, fromBuild: op(args).from_build ?? null, notCopied: [], changed: [] } },
    jenkins_console: (args) => (Number(op(args).start ?? 0) === 0 ? { text: CONSOLE, next: CONSOLE.length, more: false } : { text: '', next: CONSOLE.length, more: false }),
    jenkins_queue: () => [],
    // SLS signs in with an AccessKey here; the other systems' credential state stays unknown, as before.
    ops_credential_status: (args) => (args.system === 'sls' ? { set: true, username: 'fixture-access-key-id', kind: 'token', secret: null, securityToken: null } : notHere('ops_credential_status')),
    sls_settings_get: () => ({ endpoint: 'ap-southeast-1.log.example.invalid', region: 'ap-southeast-1', defaultProject: SLS_PROJECT }),
    sls_projects: () => ({ total: 1, projects: [{ name: SLS_PROJECT, description: '', region: 'ap-southeast-1', status: 'Normal' }] }),
    sls_logstores: () => ({ total: Object.keys(SLS_LOGS).length, logstores: Object.keys(SLS_LOGS) }),
    sls_index: () => ({ fullText: true, fields: [{ name: 'content', type: 'json', alias: null, jsonKeys: ['level', 'operation', 'traceId', 'message'].map((name) => ({ name, type: 'text', alias: null, jsonKeys: [] })) }] }),
    sls_histogram: (args) => {
      const a = op(args), from = Number(a.from), to = Number(a.to), found = slsFound(a)
      const step = Math.max(1, Math.ceil((to - from) / 30))
      const spans = Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => [from + i * step, Math.min(from + (i + 1) * step, to)] as const)
      const inside = spans.map(([start, end]) => found.filter((log) => log.time >= start && log.time < end))
      const levels = inside.map((logs) => ({ bad: logs.filter((log) => levelOf(log) === 'ERROR').length, warn: logs.filter((log) => levelOf(log) === 'WARN').length }))
      return {
        buckets: spans.map(([start, end], i) => ({ from: start, to: end, count: inside[i]!.length, complete: true })), total: found.length, complete: true,
        ...(a.by_level ? { levels: { by: 'level', buckets: levels, bad: levels.reduce((n, one) => n + one.bad, 0), warn: levels.reduce((n, one) => n + one.warn, 0), complete: true } } : {}),
      }
    },
    sls_logs: (args) => {
      const a = op(args), found = slsFound(a), line = Number(a.line ?? 100)
      const listed = a.reverse === false ? [...found].reverse() : found
      const page = (offset: number) => { const logs = listed.slice(offset, offset + line); return { logs, count: logs.length, complete: true, processedRows: found.length, elapsedMs: 12 } }
      const at = a.at as { time: number; pack_id: string; pack_meta: string } | undefined
      if (!at) return page(Number(a.offset ?? 0))
      // `at` (sls::insight::locate): the page of `line` that holds the log and where it is, else page 1 and why not.
      // `fail=locate-<why>` answers that reason, with the number its words name.
      const not = (why: string) => ({ ...page(0), located: { found: false, why, ...({ too_many: { read: 2000 }, too_deep: { before: 1_234_567 }, timeout: { seconds: 20 } } as Record<string, object>)[why] } })
      const forced = /^locate-(\w+)$/.exec(fail ?? '')?.[1]
      if (forced) return not(forced)
      if (String(a.query ?? '').includes('|')) return not('analytic')
      if (at.time < Number(a.from) || at.time >= Number(a.to)) return not('outside_window')
      const same = (log: SlsFixtureLog): boolean => log.packId === at.pack_id && log.packMeta === at.pack_meta
      const i = listed.findIndex(same)
      if (i < 0) return not((SLS_LOGS[String(a.logstore)] ?? []).some(same) ? 'not_in_search' : 'gone')
      const n = Math.floor(i / line) + 1
      return { ...page((n - 1) * line), located: { found: true, offset: i, page: n, row: i % line } }
    },
    // GetContextLogs: in the order written (oldest first), index 0 the log; a pair SLS does not have is a QUERY_ERROR.
    sls_context: (args) => {
      const a = op(args), all = [...(SLS_LOGS[String(a.logstore)] ?? [])].reverse()
      const at = all.findIndex((log) => log.packId === a.pack_id && log.packMeta === a.pack_meta)
      if (at < 0) throw { code: 'QUERY_ERROR', message_zh: 'SLS 里没有这条日志。', message_en: 'SLS has no such log.', retryable: false }
      const start = Math.max(0, at - Number(a.back_lines)), logs = all.slice(start, at + Number(a.forward_lines) + 1)
      return { logs: logs.map((log, i) => ({ ...log, index: start + i - at })), backLines: at - start, forwardLines: logs.length - 1 - (at - start), complete: true }
    },
    open_link_take: () => { const out = linkLeft ? [{ link: linkLeft, source: 'ai' }] : []; linkLeft = null; return out },
    // The Client's package list loads at start in every module.
    list_installed_packages: () => [],
    'plugin:event|listen': () => 1,
    'plugin:event|unlisten': () => null,
  }
  const invoke: Handler = async (command, args = {}) => {
    const answer = answers[command]
    if (answer) return answer(args)
    return notHere(command)
  }
  const internals: TauriInternals = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => undefined,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  }
  ;(window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = internals
}
