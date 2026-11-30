// A stand-in desktop backend for the Client in a plain browser (`?backend=fixture` on the shell harness). It answers
// the Tauri commands the Client's own code calls (app storage, the package folders, the native gRPC dependency check,
// the Node sidecar, the registry search, the HTTP proxy) from fixed data, so the real page, adapter, store and core
// clients run end to end. It is not a live service: every answer here is fixture data.

type InvokeArgs = Record<string, unknown>
type Handler = (command: string, args?: InvokeArgs) => Promise<unknown>

/** The global the Tauri API reads (the Broker harness declares its type for the e2e build). */
type TauriInternals = { invoke: Handler; transformCallback: () => number; unregisterCallback: () => void; [key: string]: unknown }

const PLAYER_PROTO = `syntax = "proto3";
package player.v1;

service PlayerService {
  rpc GetPlayerProfile (GetPlayerProfileRequest) returns (GetPlayerProfileResponse);
  rpc ListRecentGames (ListRecentGamesRequest) returns (ListRecentGamesResponse);
}

message GetPlayerProfileRequest {
  int64 player_id = 1;
  string locale = 2;
}

message GetPlayerProfileResponse {
  int64 player_id = 1;
  string nickname = 2;
  string tier = 3;
  double balance = 4;
}

message ListRecentGamesRequest {
  int64 player_id = 1;
  int32 limit = 2;
}

message ListRecentGamesResponse {
  repeated string game_ids = 1;
}
`

const env = (id: string, name: string, color: string, variables: Record<string, string>) =>
  ({ id, name, color, site: 'CP', variables: Object.entries(variables).map(([key, value]) => ({ key, value })) })

/** The one site the person added, holding the environments above. */
const SITES = [{ key: 'CP', environments: ['QAT', 'UAT', 'PROD'].map((name) => ({ env: name, vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null })) }]

/** Penguin's own environment lists and their active picks, as its app storage holds them. */
export const FIXTURE_APP_VALUES: Record<string, string> = {
  'penguin-grpc-web-environments': JSON.stringify([
    env('w-qat', 'QAT', 'green', { URL: 'https://player-qat.example.com', 'x-env-tag': 'qat', 'platform-id': '550' }),
    env('w-uat', 'UAT', 'blue', { URL: 'https://player-uat.example.com', 'x-env-tag': 'uat', 'platform-id': '550' }),
    env('w-prod', 'PROD', 'red', { URL: 'https://player.example.com', 'x-env-tag': 'prod', 'platform-id': '550' }),
  ]),
  'penguin-grpc-environments': JSON.stringify([
    env('g-qat', 'QAT', 'green', { URL: 'player.qat.internal:50051', 'x-env-tag': 'qat', 'platform-id': '550' }),
    env('g-uat', 'UAT', 'blue', { URL: 'player.uat.internal:50051', 'x-env-tag': 'uat', 'platform-id': '550' }),
  ]),
  'penguin-grpc-web-active-env': 'w-qat',
  'penguin-grpc-active-env': 'g-qat',
}

const PACKAGES: Record<string, Array<{ name: string; version: string; protos: Array<{ name: string; path: string; content: string }> }>> = {
  grpc: [{ name: '@snsoft/player-grpc', version: '8.25.0-20261120093000', protos: [{ name: 'player.proto', path: 'player.proto', content: PLAYER_PROTO }] }],
  'grpc-web': [{ name: '@snsoft/player-grpc-web', version: '8.25.0-20261120093000', protos: [{ name: 'player.proto', path: 'player.proto', content: PLAYER_PROTO }] }],
  sdk: [],
}

const REGISTRY = [
  { name: '@snsoft/player-grpc', latest_version: '8.25.0', newest_version: '8.25.0-20261120093000', description: null, tags: ['master'], versions: ['8.25.0-20261120093000'], dist_tags: { latest: '8.25.0', master: '8.25.0-20261120093000' } },
  { name: '@snsoft/player-grpc-web', latest_version: '8.25.0', newest_version: '8.25.0-20261120093000', description: null, tags: ['master'], versions: ['8.25.0-20261120093000'], dist_tags: { latest: '8.25.0', master: '8.25.0-20261120093000' } },
]

/** What the native gRPC sidecar answers: a body whose 64-bit ids are past a browser number, written as received. */
const SIDECAR_BODY = '{\n  "playerId": 18446744073709551615,\n  "nickname": "penguin_qat_01",\n  "tier": "GOLD",\n  "balance": 1234.5000000000000001\n}'

export function installClientFixtureBackend(): void {
  const values = new Map(Object.entries(FIXTURE_APP_VALUES))
  const answers: Record<string, (args: InvokeArgs) => unknown> = {
    db_list_app_values: () => Object.fromEntries(values),
    sites_list: () => SITES,
    db_get_app_value: (args) => values.get(String(args.key)) ?? null,
    db_set_app_value: (args) => { values.set(String(args.key), String(args.value)); return null },
    db_delete_app_value: (args) => { values.delete(String(args.key)); return null },
    list_installed_packages: (args) => PACKAGES[String(args.protocol)] ?? [],
    get_packages_dir: (args) => `/Users/penguin/.penguin/${String(args.protocol)}`,
    ensure_packages_dir: (args) => `/Users/penguin/.penguin/${String(args.protocol)}`,
    application_child_context: () => null,
    'plugin:shell|execute': () => ({ code: 0, signal: null, stdout: '{"dependencies":{"@grpc/grpc-js":{"version":"1.12.0"},"@grpc/proto-loader":{"version":"0.7.13"}}}', stderr: '' }),
    node_sidecar_run: () => new Promise((resolve) => setTimeout(() => resolve({
      code: 0, signal: null, stderr: '',
      stdout: JSON.stringify({ statusCode: 0, body: SIDECAR_BODY, headers: { 'content-type': 'application/grpc', 'grpc-status': '0', 'x-penguin-http-status': '200', 'x-penguin-http-version': 'HTTP/2.0' } }),
    }), 180)),
    registry_search_packages: () => REGISTRY,
    http_proxy: () => ({ status: 200, headers: { 'content-type': 'text/plain' }, body: 'ok', body_base64: '', error: null }),
    'plugin:event|listen': () => 1,
    'plugin:event|unlisten': () => null,
  }
  const invoke: Handler = async (command, args = {}) => {
    const answer = answers[command]
    if (answer) return answer(args)
    throw new Error(`fixture backend: ${command} is not stood in`)
  }
  const internals: TauriInternals = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => undefined,
    metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
  }
  ;(window as unknown as { __TAURI_INTERNALS__: TauriInternals }).__TAURI_INTERNALS__ = internals
}
