// The reference shots' fixture data, in the shapes Penguin's own backend hands the Client: installed packages as the
// package folders list them (.proto files, SDK .d.ts), environments as Penguin's per-protocol lists in app storage,
// the registry search, the native gRPC / JS-SDK sidecar output, and the HTTP proxy. The gRPC-Web call is answered at
// the adapter's own boundary (the spec serves `src/lib/grpc-web-client.ts`, see client.identical.spec.ts), because
// Penguin's gRPC-Web path needs a real generated package bundle. Every answer that depends on the state is read from
// the spec at call time (`window.__identicalAnswer`), so a state can change it before it sends.
// It is not a live service: every answer here is fixture data.

type InvokeArgs = Record<string, unknown>
type Handler = (command: string, args?: InvokeArgs) => Promise<unknown>
type TauriInternals = { invoke: Handler; transformCallback: () => number; unregisterCallback: () => void; [key: string]: unknown }

/** One environment as the reference holds it: a site / environment pair and its variables. */
export interface PlaceEnv { site: string; environment: string; variables: Array<{ key: string; value: string }> }

export interface IdenticalSetup {
  theme: 'light' | 'dark'
  envs: PlaceEnv[]
  /** The request-signing memory per package (the reference's per-identity signing memory). */
  memory?: Record<string, unknown>
}

/** The answer a call / check / registry read gets (the spec owns it; `window.__identicalAnswer` reads it). */
export interface IdenticalAnswer {
  call: Record<string, unknown> | null
  apiError?: { status: number; error: { code: string; message: string; retryable: boolean } }
  hang?: boolean
  network: Record<string, unknown>
  registry: 'ok' | 'down'
}

declare global {
  interface Window {
    __IDENTICAL_SETUP__?: IdenticalSetup
    __identicalAnswer?: () => Promise<IdenticalAnswer>
    __holdPerformance?: () => void
    __releasePerformance?: () => void
    /** How many registry reads the fixture has answered (a spec waits for one to land). */
    __identicalRegistryAnswers?: number
  }
}

/** What an environment holds for a key kept in the keychain: the same text as SIGNING_KEY_SET
 * (src/workbench/client/requestSigning.ts), which a send needs to name the key (a plain-text key is refused). */
export const KEYCHAIN_HELD = "(set: in this machine's keychain)"

export const ADDRESS = [{ key: 'URL', value: 'http://127.0.0.1:8080' }, { key: 'GRPC_URL', value: 'http://127.0.0.1:8081' }]

/** Penguin has one site (this machine): the reference's CP site keeps its environment names, any other site's
 * environments are named `<site>-<environment>` so both stay distinct. */
export const envName = (site: string, environment: string): string => (site === 'CP' ? environment : `${site}-${environment}`)

export function readSetup(): IdenticalSetup {
  return window.__IDENTICAL_SETUP__ ?? { theme: 'light', envs: [] }
}

// --- packages ------------------------------------------------------------------------------------

const AUTH_PROTO = `syntax = "proto3";
package demo;

enum Channel {
  SMS = 0;
  VOICE = 1;
}

message SendSmsCodeRequest {
  string phone = 1;
  string countryCode = 2;
  Channel channel = 3;
  int32 retry = 4;
}

message SendSmsCodeResponse {
  bool sent = 1;
}

message VerifySmsCodeRequest {
  string phone = 1;
  string code = 2;
}

message VerifySmsCodeResponse {}

service Auth {
  rpc SendSmsCode (SendSmsCodeRequest) returns (SendSmsCodeResponse);
  rpc VerifySmsCode (VerifySmsCodeRequest) returns (VerifySmsCodeResponse);
}
`

const PLAYER_PROTO = `syntax = "proto3";
package demo;

message Balance {
  string currency = 1;
  double amount = 2;
}

message getPlayerProfileRequest {
  string playerId = 1;
  bool includeBalance = 2;
}

message getPlayerProfileResponse {
  string playerId = 1;
  string nickname = 2;
  Balance balance = 3;
}

message listPlayersRequest {
  int32 page = 1;
}

message listPlayersResponse {}

service Player {
  rpc getPlayerProfile (getPlayerProfileRequest) returns (getPlayerProfileResponse);
  rpc listPlayers (listPlayersRequest) returns (listPlayersResponse);
}
`

const SDK_CLASS = `export declare class Player {
    getPlayerProfile(request: GetPlayerProfile): Promise<any>;
    getBalance(request: GetBalance): Promise<any>;
}
`

const SDK_REQUESTS = `export interface GetPlayerProfile {
    playerId: string;
    includeBalance: boolean;
}
export interface GetBalance {
    playerId: string;
}
`

const PACKAGES: Record<string, Array<{ name: string; version: string; protos: Array<{ name: string; path: string; content: string }> }>> = {
  'grpc-web': [{ name: '@snsoft/demo-grpc-web', version: '1.0.0', protos: [
    { name: 'auth.proto', path: 'auth.proto', content: AUTH_PROTO },
    { name: 'player.proto', path: 'player.proto', content: PLAYER_PROTO },
  ] }],
  grpc: [{ name: '@snsoft/demo-grpc', version: '1.0.0', protos: [{ name: 'auth.proto', path: 'auth.proto', content: AUTH_PROTO }] }],
  sdk: [{ name: '@snsoft/js-sdk', version: '1.0.0', protos: [
    { name: 'dist/module/player.d.ts', path: 'dist/module/player.d.ts', content: SDK_CLASS },
    { name: 'dist/module/interfaces/request/player.d.ts', path: 'dist/module/interfaces/request/player.d.ts', content: SDK_REQUESTS },
  ] }],
}

/** The reference registry fixture, as Penguin's registry search answers it. */
export const REGISTRY_NOW = new Date('2026-11-02T09:00:00Z').getTime()
const REGISTRY = [
  { name: '@snsoft/demo-grpc-web', latest_version: '1.0.0', newest_version: '1.1.0-beta.2', description: 'Demo gRPC-Web client', tags: ['develop', 'master'], versions: ['1.1.0-beta.2', '1.0.0', '0.9.0'], dist_tags: { latest: '1.0.0', master: '1.0.0', develop: '1.1.0-beta.2' }, dist_tag_times: { develop: '2026-10-30T08:00:00Z', master: '2026-10-20T08:00:00Z' } },
  { name: '@snsoft/demo-grpc', latest_version: '1.2.0', newest_version: '1.2.0', description: 'Demo native gRPC client', tags: ['master'], versions: ['1.2.0', '1.0.0'], dist_tags: { latest: '1.2.0', master: '1.2.0' } },
  { name: '@snsoft/js-sdk', latest_version: '1.0.0', newest_version: '1.0.0', description: 'Player JS SDK', tags: [], versions: ['1.0.0'], dist_tags: { latest: '1.0.0' } },
  { name: '@snsoft/player-grpc-web', latest_version: '3.4.1', newest_version: '3.4.1', description: null, tags: ['ap-master'], versions: ['3.4.1', '3.4.0'], dist_tags: { latest: '3.4.1', 'ap-master': '3.4.1' } },
]

// --- environments --------------------------------------------------------------------------------

/** The headers a new reference tab starts with, as Penguin's default-header settings for every protocol. */
const REFERENCE_TAB_HEADERS = [
  { key: 'Authorization', value: '', enabled: false },
  { key: 'eId', value: '', enabled: true },
  { key: 'x-env-tag', value: '', enabled: true },
  { key: 'platform-id', value: '', enabled: true },
]
const REFERENCE_DEFAULT_HEADERS = {
  'grpc-web': REFERENCE_TAB_HEADERS, grpc: REFERENCE_TAB_HEADERS, sdk: REFERENCE_TAB_HEADERS,
  rest: [{ key: 'Authorization', value: 'Bearer ', enabled: true }, { key: 'Content-Type', value: 'application/json', enabled: true }],
}

/** The reference environments as Penguin's three per-protocol lists: URL is the web address (gRPC-Web, JS-SDK),
 * GRPC_URL is the gRPC list's URL, every other value goes to every list. */
export function environmentValues(envs: PlaceEnv[]): Record<string, string> {
  const list = (protocol: 'grpc-web' | 'grpc' | 'sdk') => envs.map((env, index) => {
    const variables: Array<{ key: string; value: string }> = []
    for (const { key, value } of env.variables) {
      if (key === 'URL') { if (protocol !== 'grpc') variables.push({ key, value }) }
      else if (key === 'GRPC_URL') { if (protocol === 'grpc') variables.push({ key: 'URL', value }) }
      else variables.push({ key, value })
    }
    return { id: `${protocol}-${index}`, name: envName(env.site, env.environment), color: 'green', variables }
  })
  const values: Record<string, string> = {
    'penguin.workbench.language': 'en',
    // Settings › default headers: the reference tab's own four rows (Authorization unticked and empty).
    'penguin-default-headers': JSON.stringify(REFERENCE_DEFAULT_HEADERS),
    'penguin-grpc-web-environments': JSON.stringify(list('grpc-web')),
    'penguin-grpc-environments': JSON.stringify(list('grpc')),
    'penguin-sdk-environments': JSON.stringify(list('sdk')),
  }
  if (envs.length > 0) {
    values['penguin-grpc-web-active-env'] = 'grpc-web-0'
    values['penguin-grpc-active-env'] = 'grpc-0'
    values['penguin-sdk-active-env'] = 'sdk-0'
  }
  return values
}

// --- calls ---------------------------------------------------------------------------------------

/** What the native gRPC / JS-SDK sidecar prints for a reference call record. */
function sidecarOutput(call: Record<string, unknown>, signed: boolean): { code: number; signal: null; stdout: string; stderr: string } {
  const failed = call.outcome !== 'COMPLETED' || (typeof call.status_code === 'number' && call.status_code !== 0)
  const result: Record<string, unknown> = {
    statusCode: call.status_code ?? 0,
    body: call.body ?? '',
    headers: call.headers ?? {},
  }
  if (failed && call.error) result.error = call.error
  // The child answers signed: true only when Rust handed it a key to sign with (node_sidecar_run's `signing`).
  if (signed) result.signed = true
  return { code: 0, signal: null, stdout: JSON.stringify(result), stderr: '' }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const never = () => new Promise<never>(() => undefined)

async function answer(): Promise<IdenticalAnswer> {
  if (!window.__identicalAnswer) throw new Error('identical fixture: no answer binding')
  return window.__identicalAnswer()
}

/**
 * The network check times its attempts with performance.now(), which live would read as whatever this machine took
 * (a different number every run). Held, the page's performance clock stands still and moves only as the HTTP proxy
 * stand-in answers, by the reference's own attempt times, so the check says the reference's numbers every run.
 */
function holdablePerformance(): { advance: (ms: number) => boolean; attempt: () => number } {
  const live = performance.now.bind(performance)
  let held: number | null = null
  let offset = 0
  let attempts = 0
  performance.now = () => held ?? live() + offset
  window.__holdPerformance = () => { held = live() + offset; attempts = 0 }
  // Released forward, never back: time goes on from where the held clock stood.
  window.__releasePerformance = () => { if (held !== null) offset = Math.max(offset, held - live()); held = null }
  return {
    advance: (ms) => { if (held === null) return false; held += ms; return true },
    attempt: () => (attempts += 1) - 1,
  }
}

export function installIdenticalBackend(setup: IdenticalSetup): void {
  const timing = holdablePerformance()
  const values = new Map(Object.entries(environmentValues(setup.envs)))
  if (setup.memory) values.set('penguin.client.tabs.v3:local:signing', JSON.stringify({ '@snsoft/demo-grpc': setup.memory }))
  const answers: Record<string, (args: InvokeArgs) => unknown> = {
    db_list_app_values: () => Object.fromEntries(values),
    db_get_app_value: (args) => values.get(String(args.key)) ?? null,
    db_set_app_value: (args) => { values.set(String(args.key), String(args.value)); return null },
    db_delete_app_value: (args) => { values.delete(String(args.key)); return null },
    list_installed_packages: (args) => PACKAGES[String(args.protocol)] ?? [],
    get_packages_dir: (args) => `/Users/penguin/.penguin/${String(args.protocol)}`,
    ensure_packages_dir: (args) => `/Users/penguin/.penguin/${String(args.protocol)}`,
    application_child_context: () => null,
    'plugin:shell|execute': () => ({ code: 0, signal: null, stdout: '{"dependencies":{"@grpc/grpc-js":{"version":"1.12.0"},"@grpc/proto-loader":{"version":"0.7.13"}}}', stderr: '' }),
    node_sidecar_run: async (args) => {
      const now = await answer()
      if (now.hang) return never()
      if (!now.call) throw new Error('identical fixture: no call answer')
      await wait(Number(now.call.duration_ms ?? 0))
      return sidecarOutput(now.call, args.signing != null)
    },
    node_sidecar_cancel: () => null,
    // The keychain, as client_signing.rs answers the page: every identity the fixture lists holds its key, a save
    // stores it, and nothing ever returns a key.
    signing_key_status: () => true,
    signing_write_identity: () => null,
    signing_delete: () => null,
    registry_search_packages: async () => {
      if ((await answer()).registry === 'down') throw new Error('registry down')
      window.__identicalRegistryAnswers = (window.__identicalRegistryAnswers ?? 0) + 1
      return REGISTRY
    },
    registry_package_versions: (args) => {
      const found = REGISTRY.find((pkg) => pkg.name === args.name)
      return { versions: found?.versions ?? [], latest: found?.latest_version ?? null, tags: found?.dist_tags ?? {} }
    },
    // The network check measures the target through the proxy: the reference target answers every GET with its
    // download (download_bytes), and an unreachable one with the reference error.
    http_proxy: async () => {
      const network = (await answer()).network
      if (network.reachable !== true) return { status: 0, headers: {}, body: '', body_base64: null, error: String(network.error ?? 'unreachable') }
      // Held: this attempt took the reference's time; the first one also carried the download, at its rate.
      const at = timing.attempt()
      const bytes = Number(network.download_bytes ?? 0)
      const tookMs = at === 0 && typeof network.download_mbps === 'number' ? (bytes * 8) / (network.download_mbps * 1_000_000) * 1000 : Number((network.attempts_ms as number[] | undefined)?.[at] ?? 0)
      timing.advance(tookMs)
      return { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: 'x'.repeat(Number(network.download_bytes ?? 0)), body_base64: null, error: null }
    },
    http_proxy_abort: () => null,
    // The rest of Penguin's start: no saved requests, no config file, prevent sleep off.
    db_list_saved_requests: () => [],
    db_list_history: () => [],
    db_count_history: () => 0,
    db_put_history_entry: () => null,
    db_list_error_log: () => [],
    db_count_error_log_since: () => 0,
    db_record_error_log: () => null,
    read_config: () => '',
    runtime_get_status: () => ({ prevent_sleep: false, platform_supported: true, sources: [], policy: { mode: 'never', auto_conditions: [] } }),
    'plugin:app|version': () => '0.0.0',
    'plugin:event|listen': () => 1,
    'plugin:event|unlisten': () => null,
  }
  const invoke: Handler = async (command, args = {}) => {
    const handler = answers[command]
    if (handler) return handler(args)
    console.warn(`identical fixture: unanswered ${command}`)
    throw new Error(`identical fixture: ${command} is not stood in`)
  }
  const internals: TauriInternals = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => undefined,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  }
  ;(window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = internals
}
