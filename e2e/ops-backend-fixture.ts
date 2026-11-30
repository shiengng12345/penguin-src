// A stand-in desktop backend for the Vault module (Vault, Argo CD, Jenkins) in a plain browser, used by
// e2e/ops-harness.html for its screenshots. It answers the module's Tauri commands from fixed data so the real panes
// run end to end. Every name, address and value here is made-up fixture data (example.invalid hosts), not a secret.
// `fail=sase` answers every Vault / Argo CD call with the "turn on SASE" refusal Rust gives when SASE is off.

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

const CONSOLE = [
  'Started by user albertKok',
  '14:02:11 Building player-service 3.4.1',
  '14:03:40 Tests run: 212, Failures: 0',
  '14:04:02 Pushing image registry.example.invalid/fpms-nt/player-service:3.4.1',
  '14:04:05 denied: requested access to the resource is denied',
  '14:04:05 Finished: FAILURE',
  '',
].join('\n')

export function installOpsFixtureBackend(fail: string | null): void {
  const values = new Map<string, string>()
  const refuse = () => { throw { code: 'SASE_REQUIRED', message_zh: '连不上公司内网：请先打开 SASE 并连接。', message_en: 'The company network is not reachable: turn on SASE and connect.', retryable: true } }
  const op = (args: InvokeArgs): InvokeArgs => (args.args ?? {}) as InvokeArgs
  const answers: Record<string, (args: InvokeArgs) => unknown> = {
    db_list_app_values: () => Object.fromEntries(values),
    db_get_app_value: (args) => values.get(String(args.key)) ?? null,
    db_set_app_value: (args) => { values.set(String(args.key), String(args.value)); return null },
    db_delete_app_value: (args) => { values.delete(String(args.key)); return null },
    sites_list: () => SITES,
    jenkins_url_get: () => 'http://jenkins.example.invalid',
    ai_permissions_list: () => [
      { module: 'vault', op: 'read_value', default: 'deny', needsSite: true, perm: 'deny', invalid: false, overrides: [], tools: ['vault_read'] },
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
    jenkins_builds: (args) => ({
      fullName: op(args).job, buildable: true, lastParameters: { SITE: 'CP', ENV: 'QAT', BRANCH: 'main' },
      parameters: [
        { name: 'SITE', kind: 'StringParameterDefinition', description: '', default: 'CP', choices: [] },
        { name: 'ENV', kind: 'ChoiceParameterDefinition', description: '', default: 'QAT', choices: ['QAT', 'UAT'] },
        { name: 'BRANCH', kind: 'StringParameterDefinition', description: '', default: 'main', choices: [] },
      ],
      builds: [
        { number: 241, result: 'FAILURE', building: false, timestamp: Date.now() - 3 * 60_000, durationMs: 134_000, by: 'albertKok' },
        { number: 238, result: 'SUCCESS', building: false, timestamp: Date.now() - 86_400_000, durationMs: 192_000, by: 'albertKok' },
        { number: 233, result: 'SUCCESS', building: false, timestamp: Date.now() - 3 * 86_400_000, durationMs: 185_000, by: 'albertKok' },
      ],
    }),
    jenkins_console: (args) => (Number(op(args).start ?? 0) === 0 ? { text: CONSOLE, next: CONSOLE.length, more: false } : { text: '', next: CONSOLE.length, more: false }),
    jenkins_queue: () => [],
    // The Client's package list loads at start in every module.
    list_installed_packages: () => [],
    'plugin:event|listen': () => 1,
    'plugin:event|unlisten': () => null,
  }
  const invoke: Handler = async (command, args = {}) => {
    const answer = answers[command]
    if (answer) return answer(args)
    throw new Error(`ops fixture backend: ${command} is not stood in`)
  }
  const internals: TauriInternals = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => undefined,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  }
  ;(window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = internals
}
