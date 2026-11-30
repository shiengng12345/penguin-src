// The Client's calls on Penguin's own code, with only the Tauri and sidecar boundary stood in: `invoke` (packages,
// package folders, app storage, the HTTP proxy, the registry), the shell plugin (npm, the gRPC dependency check) and
// the Node sidecar runner. Everything between (package-manager, the core gRPC / SDK clients, the store, the
// environment persistence) is Penguin's real code. gRPC-Web is the one exception: its client loads the package's
// bundle as a module (a blob URL), which jsdom cannot import, so its Penguin shim is stood in and its input checked.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>,
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
}))
const shell = vi.hoisted(() => ({
  created: [] as Array<{ name: string; args: string[] }>,
  outcome: (_name: string, _args: string[]): { code: number; stdout: string } => ({ code: 0, stdout: '' }),
}))
const sidecar = vi.hoisted(() => ({
  scripts: [] as Array<{ script: string; input: string | undefined; signing?: unknown }>,
  answer: async (_input: string | undefined, _signal?: AbortSignal): Promise<{ stdout: string; stderr: string; code: number }> => ({ stdout: '', stderr: '', code: 0 }),
}))
const web = vi.hoisted(() => ({ calls: [] as Array<{ kind: string; params: Record<string, unknown> }> }))

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    tauri.calls.push({ cmd, args })
    const handler = tauri.handlers[cmd]
    if (handler) return handler(args)
    if (cmd === 'db_list_app_values') return {}
    if (cmd === 'application_child_context') return null
    // Penguin's store reads its saved requests and history at start: none here.
    if (cmd.startsWith('db_list_')) return []
    if (cmd.startsWith('db_count_')) return 0
    if (cmd.startsWith('db_')) return null
    throw new Error(`no stand-in for ${cmd}`)
  }),
}))
vi.mock('@tauri-apps/api/event', () => ({ listen: vi.fn(async () => () => undefined) }))
vi.mock('@tauri-apps/plugin-shell', () => ({
  Command: {
    create: (name: string, args: string[]) => {
      shell.created.push({ name, args })
      const listeners: Record<string, Array<(value: never) => void>> = {}
      const on = (event: string) => (callback: (value: never) => void) => { (listeners[event] ??= []).push(callback) }
      return {
        stdout: { on: (_event: string, callback: (data: string) => void) => on('stdout')(callback as never) },
        stderr: { on: (_event: string, callback: (data: string) => void) => on('stderr')(callback as never) },
        on: (event: string, callback: (value: never) => void) => on(event)(callback),
        execute: async () => ({ ...shell.outcome(name, args), stderr: '' }),
        spawn: async () => {
          const { code, stdout } = shell.outcome(name, args)
          setTimeout(() => {
            for (const callback of listeners.stdout ?? []) callback(stdout as never)
            for (const callback of listeners.close ?? []) callback({ code } as never)
          }, 0)
          return { kill: async () => undefined }
        },
      }
    },
  },
}))
vi.mock('@/lib/sidecar', () => ({
  NODE_PATH_SETUP: 'true',
  runNodeScript: vi.fn(async (kind: string, input: string, signal?: AbortSignal, options: { signing?: unknown } = {}) => {
    sidecar.scripts.push({ script: kind, input, ...(options.signing === undefined ? {} : { signing: options.signing }) })
    return sidecar.answer(input, signal)
  }),
}))
vi.mock('@/lib/grpc-web-client', () => ({
  callGrpcWeb: vi.fn(async (params: Record<string, unknown>) => {
    web.calls.push({ kind: 'grpc-web', params })
    return { status: 'OK', statusCode: 200, body: '{"id":"7","big":18446744073709551615}', headers: { 'x-penguin-http-status': '200' }, duration: 4 }
  }),
  callConnect: vi.fn(async (params: Record<string, unknown>) => {
    web.calls.push({ kind: 'connect', params })
    return { status: 'OK', statusCode: 200, body: '{}', headers: {}, duration: 2 }
  }),
}))

import { ENVIRONMENT_VALUE_KEYS } from '@/lib/persistence-keys'
import { useAppStore } from '@/lib/store'
import { emptyDefinition } from './clientTabs'
import type { ClientRequestDefinition } from './clientApi'
import { prettyBody } from './clientDesk'
import { clientApi, hostScope, installLogSummary, registryErrorCode, resetRegistryRead, sentMetadata, targetUrl, unresolvedHeaders } from './penguinClientApi'
import { plainError } from './clientErrors'
import { SIGNING_KEY_SET } from './requestSigning'
import { publishSites, resetSitesForTests } from '../sites/sitesApi'

const PROTO = `syntax = "proto3";
package demo.v1;
service Greeter { rpc SayHello (HelloRequest) returns (HelloReply); }
message HelloRequest { string name = 1; int64 id = 2; }
message HelloReply { string message = 1; }
`

const sidecarStdout = (body: string): string => JSON.stringify({ statusCode: 0, body, headers: { 'grpc-status': '0' } })

beforeEach(() => {
  tauri.handlers = {}
  tauri.calls = []
  shell.created = []
  shell.outcome = () => ({ code: 0, stdout: '' })
  sidecar.scripts = []
  sidecar.answer = async () => ({ stdout: '', stderr: '', code: 0 })
  web.calls = []
  resetRegistryRead()
  useAppStore.setState({
    grpcWebPackages: [], grpcPackages: [], sdkPackages: [],
    grpcWebEnvironments: [{ id: 'w', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'URL', value: 'https://qat.example.com' }, { key: 'TAG', value: 'web-tag' }] }],
    sdkEnvironments: [{ id: 's', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'URL', value: 'https://sdk.example.com' }] }],
    grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'URL', value: 'qat.internal:50051' }, { key: 'TAG', value: 'grpc-tag' }] }],
    grpcWebActiveEnvId: 'w', grpcActiveEnvId: 'g', sdkActiveEnvId: null,
  })
})


const definition = (protocol: ClientRequestDefinition['protocol'], change: Partial<ClientRequestDefinition> = {}): ClientRequestDefinition => ({
  ...emptyDefinition(protocol),
  package: { name: protocol === 'sdk' ? '@snsoft/js-sdk' : `@snsoft/demo-${protocol}`, version: '1.0.0' },
  ...change,
})

describe('packages', () => {
  it('lists every protocol\'s installed packages through list_installed_packages, keeps them in Penguin\'s store, and describes them as Penguin parsed them', async () => {
    tauri.handlers.list_installed_packages = ({ protocol }) => (protocol === 'grpc'
      ? [{ name: '@snsoft/demo-grpc', version: '1.2.3', protos: [{ name: 'demo.proto', path: '/x/demo.proto', content: PROTO }] }]
      : [])
    const listed = await clientApi.listPackages()
    expect(listed).toEqual({ ok: true, status: 200, data: [{ protocol: 'grpc', package: { name: '@snsoft/demo-grpc', version: '1.2.3' } }] })
    expect(tauri.calls.filter((call) => call.cmd === 'list_installed_packages').map((call) => call.args.protocol).sort()).toEqual(['grpc', 'grpc-web', 'sdk'])
    expect(useAppStore.getState().grpcPackages.map((pkg) => pkg.name)).toEqual(['@snsoft/demo-grpc'])
    const described = await clientApi.describePackage('grpc', { name: '@snsoft/demo-grpc', version: '1.2.3' })
    expect(described.ok && described.data[0]!.methods.map((method) => method.fullName)).toEqual(['demo.v1.Greeter.SayHello'])
    expect(described.ok && described.data[0]!.methods[0]!.requestFields.map((field) => [field.name, field.type])).toEqual([['name', 'string'], ['id', 'int64']])
    expect(await clientApi.describePackage('grpc', { name: '@snsoft/demo-grpc', version: '9.9.9' })).toMatchObject({ ok: false, code: 'NOT_INSTALLED' })
  })

  it('a failed listing is a refusal the page can show', async () => {
    tauri.handlers.list_installed_packages = () => { throw new Error('packages dir missing') }
    expect(await clientApi.listPackages()).toMatchObject({ ok: false, code: 'PACKAGES_UNREADABLE', message: 'packages dir missing' })
  })

  it('installs through Penguin\'s npm install into the package\'s protocol folder, and reads the version it got', async () => {
    let installed = false
    let asked: Record<string, unknown> = {}
    tauri.handlers.list_installed_packages = ({ protocol }) => (protocol === 'grpc-web' && installed ? [{ name: '@snsoft/player-grpc-web', version: '8.25.0', protos: [] }] : [])
    // npm runs in Rust (the same command the AI's install_package tool uses).
    tauri.handlers.client_package_install = (args) => {
      asked = args
      installed = true
      return { ok: true, exitCode: 0, output: 'added 1 package', attempts: 1, dir: '/home/.penguin/grpc-web' }
    }
    const result = await clientApi.installPackage('@snsoft/player-grpc-web', 'master')
    expect(result).toEqual({ ok: true, status: 200, data: { selection: { package_name: '@snsoft/player-grpc-web', protocol: 'grpc-web', version: '8.25.0' } } })
    expect(asked).toEqual({ protocol: 'grpc-web', packageSpec: '@snsoft/player-grpc-web@master' })
  })

  it('a failed install says what npm said, never a made-up success', async () => {
    tauri.handlers.list_installed_packages = () => []
    tauri.handlers.client_package_install = () => ({ ok: false, exitCode: 1, output: 'npm error code E404', attempts: 1, dir: '/home/.penguin/grpc' })
    const result = await clientApi.installPackage('@snsoft/player-grpc', '1.0.0')
    expect(result).toMatchObject({ ok: false, code: 'INSTALL_FAILED' })
    expect(!result.ok && result.message).toContain('npm error code E404')
    expect(await clientApi.installPackage('not-a-client-package', '1.0.0')).toMatchObject({ ok: false, code: 'NOT_A_CLIENT_PACKAGE' })
  })

  it('uninstalls through the app\'s npm uninstall in the protocol\'s folder', async () => {
    let asked: Record<string, unknown> = {}
    tauri.handlers.list_installed_packages = () => []
    tauri.handlers.client_package_uninstall = (args) => { asked = args; return { ok: true, exitCode: 0, output: 'removed 1 package', attempts: 1, dir: '/home/.penguin/sdk' } }
    expect(await clientApi.uninstallPackage('sdk', '@snsoft/js-sdk')).toEqual({ ok: true, status: 200, data: { removed: true } })
    expect(asked).toEqual({ protocol: 'sdk', packageName: '@snsoft/js-sdk' })
    tauri.handlers.client_package_uninstall = () => { throw new Error('Invalid package name: x') }
    expect(await clientApi.uninstallPackage('sdk', '@snsoft/js-sdk')).toMatchObject({ ok: false, code: 'UNINSTALL_FAILED' })
  })

  it('summarizes an install log before Penguin\'s own advice', () => {
    expect(installLogSummary(['Installing x...', 'npm error 404', 'Installation failed (exit code 1)', '', 'Common causes:', '  • Network'])).toBe('Installing x... npm error 404 Installation failed (exit code 1)')
  })
})

describe('the registry', () => {
  const registry = [{ name: '@snsoft/player-grpc', latest_version: '1.0.0', newest_version: '1.0.1', description: null, tags: ['feature-x'], versions: ['1.0.1', '1.0.0'], dist_tags: { latest: '1.0.0', 'feature-x': '1.0.1' } }]

  // First: Penguin's registry search keeps its last list in memory for the run, and nothing is read yet here.
  it('a read that fails with nothing kept is said by its kind', async () => {
    tauri.handlers.registry_search_packages = () => { throw new Error('HTTP 401 Unauthorized') }
    expect(await clientApi.packageRegistry()).toMatchObject({ ok: false, code: 'REGISTRY_UNAVAILABLE', message: expect.stringContaining('401') })
    expect(registryErrorCode('HTTP 401 Unauthorized')).toBe('unauthorized')
    expect(registryErrorCode('403 Forbidden')).toBe('forbidden')
    expect(registryErrorCode('429 rate limit')).toBe('rate_limited')
    expect(registryErrorCode('getaddrinfo ENOTFOUND')).toBe('unavailable')
  })

  it('reads registry_search_packages, and a refresh reads it again', async () => {
    let reads = 0
    tauri.handlers.registry_search_packages = () => { reads += 1; return registry }
    const first = await clientApi.packageRegistry()
    expect(first).toMatchObject({ ok: true, data: { packages: [{ name: '@snsoft/player-grpc', versions: ['1.0.1', '1.0.0'], dist_tags: { 'feature-x': '1.0.1' } }], stale: false, errors: [] } })
    expect(first.ok && first.data.freshAsOf).toBeGreaterThan(0)
    await clientApi.packageRegistry()
    expect(reads).toBe(1)
    await clientApi.packageRegistry(true)
    await vi.waitFor(() => expect(reads).toBe(2))
  })

  it('shows the cached list at once while a live read runs, marked refreshing', async () => {
    let release: (list: unknown) => void = () => undefined
    tauri.handlers.registry_search_packages = () => new Promise((resolve) => { release = resolve })
    tauri.handlers.db_get_app_value = ({ key }) => (key === 'registry:pkg-list:v5' ? JSON.stringify({ list: registry }) : null)
    const cached = await clientApi.packageRegistry()
    expect(cached).toMatchObject({ ok: true, data: { stale: true, refreshing: true } })
    release(registry)
    await vi.waitFor(async () => expect(await clientApi.packageRegistry()).toMatchObject({ ok: true, data: { stale: false, refreshing: false } }))
  })

  it('a registry that refuses is said as unavailable: the disk cache never stands in for it', async () => {
    tauri.handlers.registry_search_packages = () => { throw new Error('registry down') }
    tauri.handlers.db_get_app_value = ({ key }) => (key === 'registry:pkg-list:v5' ? JSON.stringify({ list: registry }) : null)
    expect(await clientApi.packageRegistry()).toMatchObject({ ok: false, code: 'REGISTRY_UNAVAILABLE', message: 'registry down', retryable: true })
    // Asked again (the dialog's Retry): still the refusal, never the kept list.
    expect(await clientApi.packageRegistry()).toMatchObject({ ok: false, code: 'REGISTRY_UNAVAILABLE' })
  })

  it('once a live list was read, a refresh the registry refuses is said beside that list', async () => {
    let down = false
    tauri.handlers.registry_search_packages = () => { if (down) throw new Error('HTTP 403 Forbidden'); return registry }
    expect(await clientApi.packageRegistry()).toMatchObject({ ok: true, data: { stale: false } })
    down = true
    await clientApi.packageRegistry(true)
    await vi.waitFor(async () => expect(await clientApi.packageRegistry()).toMatchObject({ ok: true, data: { stale: true, packages: [{ name: '@snsoft/player-grpc' }], errors: [{ name: 'registry', code: 'forbidden' }] } }))
  })

})

describe('environments are Penguin\'s own lists', () => {
  it('reads one row per environment name on the one site', async () => {
    const rows = await clientApi.listEnvironments()
    expect(rows.ok && rows.data.map((row) => [row.id, row.variables])).toEqual([
      ['CP/QAT', [{ key: 'URL', value: 'https://qat.example.com' }, { key: 'TAG', value: 'web-tag' }, { key: 'SDK_URL', value: 'https://sdk.example.com' }, { key: 'GRPC_URL', value: 'qat.internal:50051' }]],
    ])
  })

  it('a save writes the lists it touches into the store and Penguin\'s app storage, keeping each list\'s active environment', async () => {
    const [row] = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data
    const next = row!.variables.map((variable) => (variable.key === 'GRPC_URL' ? { ...variable, value: 'qat.internal:6000' } : variable))
    const saved = await clientApi.updateEnvironment(row!.id, row!.version, row!.color, next)
    expect(saved.ok).toBe(true)
    expect(useAppStore.getState().grpcEnvironments[0]!.variables).toEqual([{ key: 'URL', value: 'qat.internal:6000' }, { key: 'TAG', value: 'grpc-tag' }])
    expect(useAppStore.getState().grpcWebEnvironments[0]!.variables).toEqual([{ key: 'URL', value: 'https://qat.example.com' }, { key: 'TAG', value: 'web-tag' }])
    expect(useAppStore.getState().grpcActiveEnvId).toBe('g')
    await vi.waitFor(() => expect(tauri.calls.some((call) => call.cmd === 'db_set_app_value' && call.args.key === ENVIRONMENT_VALUE_KEYS.grpc && String(call.args.value).includes('qat.internal:6000'))).toBe(true))
    // The row changed since: a save on the old version is refused, never written over.
    expect(await clientApi.updateEnvironment(row!.id, row!.version, row!.color, row!.variables)).toMatchObject({ ok: false, code: 'CONFLICT' })
  })

  it('editing URL keeps a different JS-SDK URL; a value save with the row\'s colour recolours no list', async () => {
    useAppStore.setState({ sdkEnvironments: [{ id: 's', name: 'QAT', color: 'red', site: 'CP', variables: [{ key: 'URL', value: 'https://sdk.example.com' }] }] })
    const [row] = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data
    expect(row!.color).toBe('blue')
    const next = row!.variables.map((variable) => (variable.key === 'URL' ? { ...variable, value: 'https://new.example.com' } : variable))
    expect((await clientApi.updateEnvironment(row!.id, row!.version, row!.color, [...next, { key: 'NEW', value: 'n' }])).ok).toBe(true)
    const state = useAppStore.getState()
    expect(state.grpcWebEnvironments[0]!.variables).toContainEqual({ key: 'URL', value: 'https://new.example.com' })
    expect(state.sdkEnvironments[0]).toEqual({ id: 's', name: 'QAT', color: 'red', site: 'CP', variables: [{ key: 'URL', value: 'https://sdk.example.com' }, { key: 'NEW', value: 'n' }] })
    // A colour the person changed is written.
    const [after] = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; variables: Array<{ key: string; value: string }> }> }).data
    expect((await clientApi.updateEnvironment(after!.id, after!.version, 'green', after!.variables)).ok).toBe(true)
    expect(useAppStore.getState().sdkEnvironments[0]!.color).toBe('green')
  })

  it('a delete takes the environment out of every list and clears an active pick that pointed at it', async () => {
    expect(await clientApi.deleteEnvironment('CP/QAT')).toEqual({ ok: true, status: 200, data: { deleted: true } })
    expect(useAppStore.getState().grpcWebEnvironments).toEqual([])
    expect(useAppStore.getState().grpcActiveEnvId).toBeNull()
    expect(await clientApi.deleteEnvironment('CP/GONE')).toMatchObject({ ok: false, code: 'NOT_FOUND' })
  })
})

describe('a call', () => {
  const input = (protocol: ClientRequestDefinition['protocol'], change: Partial<ClientRequestDefinition> = {}) => ({ definition: definition(protocol, change), site: 'CP', environment: 'QAT', call_id: `call-${protocol}` })

  const ids = (id: string) => [{ key: 'requestId', value: id, enabled: true }, { key: 'x-penguin-id', value: id, enabled: true }, { key: 'reqId', value: id, enabled: true }]
  const sentOf = (...args: Parameters<typeof sentMetadata>) => {
    const result = sentMetadata(...args)
    if (!result.ok) throw new Error(result.message)
    return result.data
  }

  it('sends the enabled headers with values filled in, and adds requestId / x-penguin-id / reqId with one fresh id', () => {
    const { metadata, sent } = sentOf(definition('grpc', {
      metadata: [{ key: 'Authorization', value: 'Bearer abc', enabled: false }, { key: 'x-env-tag', value: '{{ TAG }}', enabled: true }, { key: ' ', value: 'x', enabled: true }],
    }), [{ key: 'TAG', value: 'qat' }], () => 'penguin-1')
    expect(metadata).toEqual([{ key: 'x-env-tag', value: 'qat', enabled: true }, ...ids('penguin-1')])
    expect(sent).toEqual({ requestId: 'penguin-1', 'x-penguin-id': 'penguin-1', reqId: 'penguin-1', source: { requestId: 'auto', 'x-penguin-id': 'auto', reqId: 'auto' } })
  })

  it('keeps a typed identity header as written and copies it to the missing ones (requestId, then x-penguin-id, then reqId)', () => {
    const fresh = () => { throw new Error('no fresh id when one is typed') }
    const { metadata, sent } = sentOf(definition('grpc', { metadata: [{ key: 'X-Penguin-Id', value: 'mine', enabled: true }, { key: 'reqId', value: 'r', enabled: true }] }), [], fresh)
    expect(metadata).toEqual([{ key: 'X-Penguin-Id', value: 'mine', enabled: true }, { key: 'reqId', value: 'r', enabled: true }, { key: 'requestId', value: 'mine', enabled: true }])
    expect(sent.source).toEqual({ requestId: 'auto', 'x-penguin-id': 'user', reqId: 'user' })
    // An empty identity row is dropped and filled like a missing one.
    expect(sentOf(definition('grpc', { metadata: [{ key: 'requestId', value: '', enabled: true }] }), [], () => 'f').metadata).toEqual(ids('f'))
  })

  it('refuses two enabled rows naming the same identity header', () => {
    const result = sentMetadata(definition('grpc', { metadata: [{ key: 'reqId', value: 'a', enabled: true }, { key: 'x', value: '1', enabled: true }, { key: 'REQID', value: 'b', enabled: true }] }), [], () => 'f')
    expect(result.ok).toBe(false)
    expect(!result.ok && result.message).toContain('rows 1, 3')
  })

  it('applies Penguin\'s send rules: a header whose {{VAR}} has no value and an Authorization with no credential are not sent', () => {
    const metadata = [
      { key: 'x-env-tag', value: '{{X_ENV_TAG}}', enabled: true },
      { key: 'platform-id', value: '{{ PLATFORM }}-web', enabled: true },
      { key: 'Authorization', value: 'Bearer ', enabled: true },
      { key: 'authorization', value: '', enabled: true },
      { key: 'eId', value: '', enabled: true },
      { key: 'x-kept', value: '{{ TAG }}', enabled: true },
    ]
    const { metadata: sent } = sentOf(definition('grpc-web', { metadata }), [{ key: 'TAG', value: 'qat' }], () => 'penguin-1')
    // An empty value that is not Authorization still goes, as in Penguin's send path.
    expect(sent).toEqual([{ key: 'eId', value: '', enabled: true }, { key: 'x-kept', value: 'qat', enabled: true }, ...ids('penguin-1')])
    expect(unresolvedHeaders(definition('grpc-web', { metadata }), [{ key: 'TAG', value: 'qat' }])).toEqual(['x-env-tag', 'platform-id'])
    // With the values present, both go and Authorization goes with its credential.
    const filled = sentOf(definition('grpc-web', { metadata: [...metadata.slice(0, 2), { key: 'Authorization', value: 'Bearer {{ TOKEN }}', enabled: true }] }), [{ key: 'X_ENV_TAG', value: 'qat' }, { key: 'PLATFORM', value: 'p' }, { key: 'TOKEN', value: 't' }], () => 'id').metadata
    expect(filled.map(({ key, value }) => [key, value])).toEqual([['x-env-tag', 'qat'], ['platform-id', 'p-web'], ['Authorization', 'Bearer t'], ['requestId', 'id'], ['x-penguin-id', 'id'], ['reqId', 'id']])
  })

  it('writes Penguin\'s request history with the answer, as its send path does; a cancel keeps no answer', async () => {
    useAppStore.setState({ history: [], historyTotal: 0, grpcPackages: [{ name: '@snsoft/demo-grpc', version: '1.0.0', protoFiles: [], services: [{ name: 'Greeter', fullName: 'demo.v1.Greeter', methods: [{ name: 'SayHello', fullName: 'demo.v1.Greeter.SayHello', requestType: 'HelloRequest', responseType: 'HelloReply', requestFields: [], responseFields: [] }] }] }] })
    tauri.handlers.ensure_packages_dir = () => '/g'
    tauri.handlers.get_packages_dir = () => '/g'
    shell.outcome = () => ({ code: 0, stdout: '{"dependencies":{"@grpc/grpc-js":{},"@grpc/proto-loader":{}}}' })
    sidecar.answer = async () => ({ stdout: sidecarStdout('{"message":"hi"}'), stderr: '', code: 0 })
    const result = await clientApi.execute(input('grpc', {
      url: '{{ GRPC_URL }}', service_path: '/demo/demo.v1.Greeter/SayHello', method_full_name: 'demo.v1.Greeter.SayHello', body: '{"name":"{{ TAG }}"}',
      metadata: [{ key: 'x-env-tag', value: '{{ TAG }}', enabled: true }, { key: 'x-missing', value: '{{ NOPE }}', enabled: true }],
    }))
    expect(result.ok).toBe(true)
    const [entry] = useAppStore.getState().history
    const sentId = JSON.parse(sidecar.scripts[0]!.input!).metadata['x-penguin-id']
    expect(entry).toMatchObject({
      protocol: 'grpc', methodFullName: 'demo.v1.Greeter.SayHello', serviceName: 'demo.v1.Greeter', packageName: '@snsoft/demo-grpc',
      url: '{{ GRPC_URL }}', requestBody: '{"name":"{{ TAG }}"}', selectedMethod: { fullName: 'demo.v1.Greeter.SayHello' },
      metadata: [{ key: 'x-env-tag', value: 'grpc-tag', enabled: true }, ...ids(sentId)],
      response: { status: 'OK', body: '{"message":"hi"}', headers: { 'x-penguin-id': sentId } },
    })
    // It reaches Penguin's history table, which the history panel and MCP search_request_history read.
    await vi.waitFor(() => expect(tauri.calls.some((call) => call.cmd === 'db_put_history_entry' && (call.args.entry as { id: string }).id === entry!.id)).toBe(true))
    // A failure keeps its error; a cancel keeps no answer.
    tauri.handlers.get_packages_dir = () => { throw new Error('no packages dir') }
    await clientApi.execute(input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm' }))
    expect(useAppStore.getState().history[0]).toMatchObject({ protocol: 'sdk', packageName: '@snsoft/js-sdk', response: { status: 'ERROR', error: 'no packages dir' } })
    tauri.handlers.get_packages_dir = () => '/s'
    sidecar.answer = (_input, signal) => new Promise((_resolve, reject) => { signal?.addEventListener('abort', () => reject(new DOMException('Request cancelled', 'AbortError'))) })
    const running = clientApi.execute({ ...input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm' }), call_id: 'history-cancel' })
    await vi.waitFor(() => expect(sidecar.scripts).toHaveLength(2))
    await clientApi.cancel('history-cancel')
    await running
    expect(useAppStore.getState().history).toHaveLength(3)
    expect(useAppStore.getState().history[0]!.response).toBeUndefined()
  })

  it('native gRPC goes through the Node sidecar with the gRPC list\'s address and values, and long numbers stay exact', async () => {
    tauri.handlers.ensure_packages_dir = () => '/home/.penguin/grpc'
    tauri.handlers.get_packages_dir = () => '/home/.penguin/grpc'
    shell.outcome = () => ({ code: 0, stdout: '{"dependencies":{"@grpc/grpc-js":{},"@grpc/proto-loader":{}}}' })
    sidecar.answer = async () => ({ stdout: sidecarStdout('{"id":18446744073709551615,"ratio":0.123456789012345678901234567890}'), stderr: '', code: 0 })
    const result = await clientApi.execute(input('grpc', {
      url: '{{ GRPC_URL }}', service_path: '/demo/demo.v1.Greeter/SayHello', method_full_name: 'demo.v1.Greeter.SayHello',
      body: '{"id":18446744073709551615,"name":"{{ TAG }}"}', metadata: [{ key: 'x-env-tag', value: '{{ TAG }}', enabled: true }],
    }))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    const record = result.data
    expect(record).toMatchObject({ call_id: 'call-grpc', protocol: 'GRPC', outcome: 'COMPLETED', status: 'OK', target_url: 'qat.internal:50051', hmac_enabled: false, signed: false })
    expect(record.body).toContain('18446744073709551615')
    expect(prettyBody(record.body)).toContain('"id": 18446744073709551615')
    expect(prettyBody(record.body)).toContain('0.123456789012345678901234567890')
    // What went to the sidecar: the gRPC list's TAG, the body as written (its long number untouched), a fresh id.
    const sent = JSON.parse(sidecar.scripts[0]!.input!)
    expect(sent.url).toBe('qat.internal:50051')
    expect(sent.body).toBe('{"id":18446744073709551615,"name":"grpc-tag"}')
    expect(sent.metadata['x-env-tag']).toBe('grpc-tag')
    expect(sent.metadata['x-penguin-id']).toMatch(/^penguin-/)
    // The id goes on the wire, and the record names it as the call's own (the pane's Sent group), as the reference
    // server records its identity headers.
    const id = sent.metadata['x-penguin-id']
    expect([sent.metadata.requestId, sent.metadata.reqId]).toEqual([id, id])
    expect(record.sent_identity_headers).toEqual({ requestId: id, 'x-penguin-id': id, reqId: id, source: { requestId: 'auto', 'x-penguin-id': 'auto', reqId: 'auto' } })
    // The record keeps the request as typed and filled in: the service path as its operation, the typed headers only.
    expect(record.operation).toBe('/demo/demo.v1.Greeter/SayHello')
    // The status code exactly as the client reported it (native gRPC says 0 for OK).
    expect(record.status_code).toBe(0)
    expect(record.request).toEqual({ url: 'qat.internal:50051', service_path: '/demo/demo.v1.Greeter/SayHello', body: '{"id":18446744073709551615,"name":"grpc-tag"}', metadata: [{ key: 'x-env-tag', value: 'grpc-tag' }] })
  })

  it('a native gRPC error status is a completed call with its status, not a failure of the call', async () => {
    tauri.handlers.ensure_packages_dir = () => '/g'
    tauri.handlers.get_packages_dir = () => '/g'
    shell.outcome = () => ({ code: 0, stdout: '{"dependencies":{"@grpc/grpc-js":{},"@grpc/proto-loader":{}}}' })
    sidecar.answer = async () => ({ stdout: JSON.stringify({ error: 'NOT_FOUND', statusCode: 5, body: '{"code":5,"details":"no such player"}', headers: {} }), stderr: '', code: 0 })
    const result = await clientApi.execute(input('grpc', { url: 'h:1', service_path: '/demo/demo.v1.Greeter/SayHello' }))
    expect(result.ok && result.data).toMatchObject({ outcome: 'COMPLETED', status: 'gRPC 5', status_code: 5 })
  })

  it('JS-SDK goes through the Node sidecar with the SDK list\'s address, by service and method name', async () => {
    tauri.handlers.get_packages_dir = () => '/home/.penguin/sdk'
    sidecar.answer = async () => ({ stdout: `sdk log line\n${JSON.stringify({ statusCode: 200, body: '{"player":{"id":"1"}}', headers: {} })}\n`, stderr: '', code: 0 })
    const result = await clientApi.execute(input('sdk', { url: '{{ URL }}', service_name: 'Player', method_name: 'getProfile', body: '{}' }))
    expect(result.ok && result.data).toMatchObject({ protocol: 'SDK', outcome: 'COMPLETED', status: 'OK', status_code: 200, operation: 'Player.getProfile', target_url: 'https://sdk.example.com', body: '{"player":{"id":"1"}}' })
    const sent = JSON.parse(sidecar.scripts[0]!.input!)
    expect([sent.url, sent.serviceName, sent.methodName, sent.packagesDir]).toEqual(['https://sdk.example.com', 'Player', 'getProfile', '/home/.penguin/sdk'])
  })

  it('gRPC-Web goes through Penguin\'s proxied client; Connect through its Connect client', async () => {
    const result = await clientApi.execute(input('grpc-web', { url: '{{ URL }}', service_path: '/demo/demo.v1.Greeter/SayHello', metadata: [{ key: 'x-env-tag', value: '{{ TAG }}', enabled: true }, { key: 'x-hmac-signature', value: 'typed-sig', enabled: true }] }))
    // A typed signature goes out as typed, and the record never keeps it in clear.
    expect((web.calls[0]!.params.metadata as Array<{ key: string; value: string }>).find((entry) => entry.key === 'x-hmac-signature')?.value).toBe('typed-sig')
    expect(result.ok && result.data.request.metadata).toEqual([{ key: 'x-env-tag', value: 'web-tag' }, { key: 'x-hmac-signature', value: '[REDACTED]' }])
    expect(web.calls[0]).toMatchObject({ kind: 'grpc-web', params: { url: 'https://qat.example.com', servicePath: '/demo/demo.v1.Greeter/SayHello', packageName: '@snsoft/demo-grpc-web' } })
    expect((web.calls[0]!.params.metadata as Array<{ key: string; value: string }>).find((entry) => entry.key === 'x-env-tag')?.value).toBe('web-tag')
    // The status code is the client's own, as the reference server keeps it: 200 for a gRPC-Web OK.
    expect(result.ok && result.data).toMatchObject({ protocol: 'GRPC_WEB', outcome: 'COMPLETED', status: 'OK', status_code: 200, operation: '/demo/demo.v1.Greeter/SayHello', headers: { 'x-penguin-http-status': '200' }, request: { transport: 'grpc-web' } })
    expect(result.ok && result.data.body).toContain('18446744073709551615')
    await clientApi.execute(input('grpc-web', { url: 'https://h', service_path: '/demo.v1.Greeter/SayHello', transport: 'connect' }))
    expect(web.calls[1]).toMatchObject({ kind: 'connect', params: { url: 'https://h', servicePath: '/demo.v1.Greeter/SayHello' } })
  })

  it('a cancel kills the call; a timeout says so', async () => {
    tauri.handlers.get_packages_dir = () => '/s'
    sidecar.answer = (_input, signal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('Request cancelled', 'AbortError')))
    })
    const running = clientApi.execute({ ...input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm' }), call_id: 'to-cancel' })
    await vi.waitFor(() => expect(sidecar.scripts).toHaveLength(1))
    expect(await clientApi.cancel('to-cancel')).toEqual({ ok: true, status: 200, data: { cancel_requested: true } })
    expect((await running).ok && (await running as { data: { outcome: string } }).data.outcome).toBe('CANCELLED')
    expect(await clientApi.cancel('to-cancel')).toMatchObject({ ok: false, code: 'NOT_RUNNING' })
    const slow = await clientApi.execute({ ...input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm', timeout_ms: 5 }), call_id: 'slow' })
    // A timeout is said in the reference runtime's words: TIMEOUT, code 0, the target may still have it.
    const timeoutWords = 'The call did not finish within its timeout; the target may still have received it.'
    expect(slow.ok && slow.data).toMatchObject({ outcome: 'TIMED_OUT', status: 'TIMEOUT', status_code: 0, error: timeoutWords, body: '' })
    const kept = useAppStore.getState().history[0]!
    expect(kept.response).toMatchObject({ status: 'TIMEOUT', statusCode: 0, error: timeoutWords })
  })

  it('a gRPC-Web request its client refuses before anything is sent is a refusal, not a call result', async () => {
    const { callGrpcWeb } = await import('@/lib/grpc-web-client')
    vi.mocked(callGrpcWeb).mockResolvedValueOnce({ status: 'ERROR', statusCode: 0, body: '', headers: { 'x-penguin-fetch-called': 'false' }, duration: 0, error: 'Invalid JSON request body' })
    const refused = await clientApi.execute(input('grpc-web', { url: 'https://h', service_path: '/demo/demo.v1.Greeter/SayHello', body: '{' }))
    expect(refused).toEqual({ ok: false, status: 0, code: 'VALIDATION_FAILED', message: 'Invalid JSON request body', retryable: false })
    // A failure after the request left (the target did not answer) is still a failed call with its record.
    vi.mocked(callGrpcWeb).mockResolvedValueOnce({ status: 'ERROR', statusCode: 0, body: '', headers: { 'x-penguin-fetch-called': 'true' }, duration: 3, error: 'connection refused' })
    const failed = await clientApi.execute(input('grpc-web', { url: 'https://h', service_path: '/demo/demo.v1.Greeter/SayHello' }))
    expect(failed.ok && failed.data).toMatchObject({ outcome: 'FAILED', status: 'ERROR', error: 'connection refused' })
  })

  it('signing on with gRPC-Web or the JS-SDK is refused, not sent unsigned', async () => {
    const web = await clientApi.execute(input('grpc-web', { url: 'https://h', service_path: '/x', hmac_enabled: true }))
    expect(web).toMatchObject({ ok: false, code: 'SIGNING_GRPC_ONLY' })
    const sdk = await clientApi.execute(input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm', hmac_enabled: true }))
    expect(sdk).toMatchObject({ ok: false, code: 'SIGNING_GRPC_ONLY' })
    expect(sidecar.scripts).toHaveLength(0)
    expect(web.ok || web.message).toBe('grpc-web')
  })

  const signedGrpc = (change: Partial<ClientRequestDefinition> = {}) => input('grpc', {
    url: '{{ GRPC_URL }}', service_path: '/demo/demo.v1.Greeter/SayHello', hmac_enabled: true,
    signing_service: '{{ HMAC_PAYMENT_SERVICE }}', signing_key: { variable: '{{ HMAC_PAYMENT_KEY }}' }, ...change,
  })
  const withIdentity = (key: string, lists: Array<'grpc' | 'grpc-web'> = ['grpc']) => {
    const identity = [{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: key }]
    const state = useAppStore.getState()
    if (lists.includes('grpc')) useAppStore.setState({ grpcEnvironments: state.grpcEnvironments.map((env) => ({ ...env, variables: [...env.variables, ...identity] })) })
    if (lists.includes('grpc-web')) useAppStore.setState({ grpcWebEnvironments: state.grpcWebEnvironments.map((env) => ({ ...env, variables: [...env.variables, ...identity] })) })
  }
  const readyForGrpc = () => {
    tauri.handlers.ensure_packages_dir = () => '/g'
    tauri.handlers.get_packages_dir = () => '/g'
    shell.outcome = () => ({ code: 0, stdout: '{"dependencies":{"@grpc/grpc-js":{},"@grpc/proto-loader":{}}}' })
  }

  it('a signed native gRPC call names its key for Rust (environment and variable), never the key, and the record says signed', async () => {
    readyForGrpc()
    withIdentity(SIGNING_KEY_SET)
    sidecar.answer = async () => ({ stdout: JSON.stringify({ statusCode: 0, body: '{}', headers: {}, signed: true }), stderr: '', code: 0 })
    const result = await clientApi.execute(signedGrpc())
    expect(sidecar.scripts).toHaveLength(1)
    expect(sidecar.scripts[0]!.signing).toEqual({ service: 'payment', envId: 'g', variable: 'HMAC_PAYMENT_KEY' })
    const sent = JSON.parse(sidecar.scripts[0]!.input!)
    expect(sent.signing).toBeUndefined()
    expect(Object.keys(sent.metadata)).not.toContain('x-hmac-signature')
    expect(result.ok && result.data).toMatchObject({ outcome: 'COMPLETED', hmac_enabled: true, signed: true })
    // An answer the sidecar did not sign is never called signed.
    sidecar.answer = async () => ({ stdout: JSON.stringify({ statusCode: 0, body: '{}', headers: {} }), stderr: '', code: 0 })
    const unsigned = await clientApi.execute(signedGrpc())
    expect(unsigned.ok && unsigned.data).toMatchObject({ hmac_enabled: true, signed: false })
  })

  it('the key is the selected environment\'s, gRPC\'s list first; an environment that has none names none', async () => {
    readyForGrpc()
    sidecar.answer = async () => ({ stdout: sidecarStdout('{}'), stderr: '', code: 0 })
    withIdentity(SIGNING_KEY_SET, ['grpc-web'])
    await clientApi.execute(signedGrpc())
    expect(sidecar.scripts[0]!.signing).toEqual({ service: 'payment', envId: 'w', variable: 'HMAC_PAYMENT_KEY' })
    useAppStore.setState({ grpcWebEnvironments: useAppStore.getState().grpcWebEnvironments.map((env) => ({ ...env, variables: env.variables.filter((v) => !v.key.startsWith('HMAC_')) })) })
    await clientApi.execute(signedGrpc({ signing_service: 'payment' }))
    // Rust refuses this one with "this environment does not define the signing key's variable".
    expect(sidecar.scripts[1]!.signing).toEqual({ service: 'payment', envId: null, variable: 'HMAC_PAYMENT_KEY' })
  })

  it('refuses before anything starts: a request variable standing in for the identity, a blank key, a key kept in clear', async () => {
    readyForGrpc()
    withIdentity(SIGNING_KEY_SET)
    const own = await clientApi.execute(signedGrpc({ variables: [{ key: 'HMAC_PAYMENT_KEY', value: 'a'.repeat(64) }] }))
    expect(own).toMatchObject({ ok: false, code: 'SIGNING_REFUSED', message: "a signing identity comes from the selected environment, not from the request's own variables; nothing was sent" })
    const ownKey = await clientApi.execute(signedGrpc({ signing_key: { variable: '{{ MY_KEY }}' }, variables: [{ key: 'MY_KEY', value: 'x' }] }))
    expect(ownKey).toMatchObject({ ok: false, code: 'SIGNING_REFUSED', message: "the signing key comes from the selected environment's values, not from the request's own variables; nothing was sent" })
    useAppStore.setState({ grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: '' }] }] })
    expect(await clientApi.execute(signedGrpc())).toMatchObject({ ok: false, code: 'SIGNING_REFUSED', message: expect.stringContaining('blank value') })
    useAppStore.setState({ grpcEnvironments: [{ id: 'g', name: 'QAT', color: 'blue', site: 'CP', variables: [{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: 'b'.repeat(64) }] }] })
    const clear = await clientApi.execute(signedGrpc())
    expect(clear).toMatchObject({ ok: false, code: 'SIGNING_REFUSED', message: expect.stringContaining('plain text') })
    expect(JSON.stringify(clear)).not.toContain('b'.repeat(64))
    expect(sidecar.scripts).toHaveLength(0)
  })

  it('Rust\'s refusal of a signed call is the call\'s failure, said in its words', async () => {
    readyForGrpc()
    withIdentity(SIGNING_KEY_SET)
    const { runNodeScript } = await import('@/lib/sidecar')
    vi.mocked(runNodeScript).mockRejectedValueOnce(new Error("HMAC is on but this machine's keychain holds no signing key for this environment: set the key again in the HMAC form; nothing was sent"))
    const result = await clientApi.execute(signedGrpc())
    expect(result.ok && result.data).toMatchObject({ outcome: 'FAILED', status: 'ERROR', signed: false, error: expect.stringContaining('keychain holds no signing key') })
  })

  it('a call that cannot start fails with its reason, as a record', async () => {
    tauri.handlers.get_packages_dir = () => { throw new Error('no packages dir') }
    const result = await clientApi.execute(input('sdk', { url: 'https://h', service_name: 'S', method_name: 'm' }))
    expect(result.ok && result.data).toMatchObject({ outcome: 'FAILED', status: 'ERROR', error: 'no packages dir' })
  })
})

describe('the network check', () => {
  it('times three requests to the target through Penguin\'s HTTP proxy', async () => {
    tauri.handlers.http_proxy = () => ({ status: 404, headers: {}, body: 'x'.repeat(262144), body_base64: '', error: null })
    const result = await clientApi.networkCheck({ definition: definition('grpc-web', { url: '{{ URL }}' }), site: 'CP', environment: 'QAT' })
    // One download is reported (the first answer's bytes), not the three answers added up.
    expect(result.ok && result.data).toMatchObject({ url: 'https://qat.example.com/', target: 'qat.example.com', scope: null, reachable: true, attempts: 3, download_bytes: 262144, error: null })
    expect(result.ok && result.data.attempts_ms).toHaveLength(3)
    // The latency is the fastest attempt.
    expect(result.ok && result.data.latency_ms).toBe(result.ok ? Math.min(...result.data.attempts_ms) : null)
    expect(tauri.calls.filter((call) => call.cmd === 'http_proxy').map((call) => (call.args.req as { url: string }).url)).toEqual(Array(3).fill('https://qat.example.com/'))
  })

  it('an unreachable target says why; a bare host:port is plain HTTP', async () => {
    tauri.handlers.http_proxy = () => ({ status: 0, headers: {}, body: '', body_base64: '', error: 'connection refused' })
    const result = await clientApi.networkCheck({ definition: definition('grpc', { url: '127.0.0.1:50051' }) })
    expect(result.ok && result.data).toMatchObject({ target: '127.0.0.1:50051', scope: 'LOOPBACK', reachable: false, latency_ms: null, error: 'connection refused' })
  })

  it('reads the address scope without a lookup', () => {
    expect(hostScope('localhost')).toBe('LOOPBACK')
    expect(hostScope('10.1.2.3')).toBe('PRIVATE')
    expect(hostScope('172.20.0.1')).toBe('PRIVATE')
    expect(hostScope('192.168.1.1')).toBe('PRIVATE')
    expect(hostScope('8.8.8.8')).toBe('PUBLIC')
    expect(hostScope('[::1]')).toBe('LOOPBACK')
    expect(hostScope('example.com')).toBeNull()
    expect(targetUrl('host:50051')?.toString()).toBe('http://host:50051/')
    expect(targetUrl('https://h/x')?.toString()).toBe('https://h/x')
    expect(targetUrl('{{ URL }}')).toBeNull()
  })
})

describe('signing keys', () => {
  const KEY = '0123456789abcdef'.repeat(4)
  const allValues = () => JSON.stringify([useAppStore.getState().grpcWebEnvironments, useAppStore.getState().sdkEnvironments, useAppStore.getState().grpcEnvironments])
  const persisted = () => tauri.calls.filter((call) => call.cmd === 'db_set_app_value').map((call) => JSON.stringify(call.args)).join('\n')
  const keychain = new Map<string, string>()
  beforeEach(() => {
    keychain.clear()
    tauri.handlers.signing_write_identity = ({ request }) => {
      // Rust's write: every key for every environment, or none.
      const { envIds, keys } = request as { envIds: string[]; keys: Array<{ variable: string; key: string }> }
      if (keys.some(({ key }) => !/^[0-9a-f]{64}$/.test(key))) throw new Error('the signing key must be 64 lowercase hex characters')
      for (const { variable, key } of keys) for (const id of envIds) keychain.set(`${id}/${variable.toLowerCase()}`, key)
      return null
    }
    tauri.handlers.signing_key_status = ({ envId, variable }) => keychain.has(`${envId as string}/${(variable as string).toLowerCase()}`)
    tauri.handlers.signing_delete = ({ envId, variable }) => { keychain.delete(`${envId as string}/${(variable as string).toLowerCase()}`); return null }
  })

  it('saving an identity sends the key once to the keychain for every list of the environment; the values keep only its "set" mark', async () => {
    const saved = await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_PAYMENT_SERVICE', key: 'HMAC_PAYMENT_KEY' }, 'payment', KEY)
    expect(saved.ok).toBe(true)
    const writes = tauri.calls.filter((call) => call.cmd === 'signing_write_identity')
    expect(writes).toEqual([{ cmd: 'signing_write_identity', args: { request: { envIds: ['w', 's', 'g'], service: 'payment', keys: [{ variable: 'HMAC_PAYMENT_KEY', key: KEY }] } } }])
    for (const env of [...useAppStore.getState().grpcWebEnvironments, ...useAppStore.getState().sdkEnvironments, ...useAppStore.getState().grpcEnvironments]) {
      expect(env.variables).toEqual(expect.arrayContaining([{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: SIGNING_KEY_SET }]))
    }
    expect(allValues()).not.toContain(KEY)
    expect(persisted()).not.toContain(KEY)
    expect(await clientApi.signingKeySet({ site: 'CP', environment: 'QAT' }, 'HMAC_PAYMENT_KEY')).toBe(true)
    // The keychain lost it (removed by hand): the mark alone is not a key.
    keychain.clear()
    expect(await clientApi.signingKeySet({ site: 'CP', environment: 'QAT' }, 'HMAC_PAYMENT_KEY')).toBe(false)
  })

  it('a key the keychain refuses writes nothing; a service name alone needs no key', async () => {
    const before = allValues()
    const refused = await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_X_SERVICE', key: 'HMAC_X_KEY' }, 'x', 'NOT-HEX')
    expect(refused).toMatchObject({ ok: false, code: 'SIGNING_KEY_REFUSED', message: 'the signing key must be 64 lowercase hex characters' })
    expect(allValues()).toBe(before)
    const serviceOnly = await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_X_SERVICE', key: 'HMAC_X_KEY' }, 'x', null)
    expect(serviceOnly.ok && serviceOnly.data.variables).toEqual(expect.arrayContaining([{ key: 'HMAC_X_SERVICE', value: 'x' }]))
    expect(serviceOnly.ok && serviceOnly.data.variables.some((variable) => variable.key === 'HMAC_X_KEY')).toBe(false)
    expect(tauri.calls.filter((call) => call.cmd === 'signing_write_identity')).toHaveLength(1)
  })

  it("the caller's last check right before the keychain write can still stop the key", async () => {
    const before = allValues()
    const stopped = await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_X_SERVICE', key: 'HMAC_X_KEY' }, 'x', KEY, () => 'the address moved')
    expect(stopped).toMatchObject({ ok: false, code: 'SIGNING_KEY_REFUSED', message: 'the address moved' })
    expect(tauri.calls.filter((call) => call.cmd === 'signing_write_identity')).toHaveLength(0)
    expect(allValues()).toBe(before)
  })

  it('a site environment with no Client values yet gets its rows first, then the key in the keychain', async () => {
    publishSites([{ key: 'CP', environments: [{ env: 'UAT', vaultUrl: null, argoUrl: null, pulsars: [], vaultStatus: null, argoStatus: null }] }])
    try {
      const saved = await clientApi.saveSigningIdentity({ site: 'CP', environment: 'UAT' }, { service: 'HMAC_PAYMENT_SERVICE', key: 'HMAC_PAYMENT_KEY' }, 'payment', KEY)
      expect(saved.ok && saved.data.variables).toEqual(expect.arrayContaining([{ key: 'HMAC_PAYMENT_SERVICE', value: 'payment' }, { key: 'HMAC_PAYMENT_KEY', value: SIGNING_KEY_SET }]))
      const writes = tauri.calls.filter((call) => call.cmd === 'signing_write_identity')
      const envIds = (writes[0]!.args.request as { envIds: string[] }).envIds
      const created = [...useAppStore.getState().grpcWebEnvironments, ...useAppStore.getState().sdkEnvironments, ...useAppStore.getState().grpcEnvironments].filter((env) => env.name === 'UAT')
      expect(envIds.length).toBeGreaterThan(0)
      expect(envIds.sort()).toEqual(created.map((env) => env.id).sort())
      for (const id of envIds) expect(keychain.get(`${id}/hmac_payment_key`)).toBe(KEY)
      expect(allValues()).not.toContain(KEY)
    } finally {
      resetSitesForTests()
    }
  })

  it('a tab whose site × environment was removed says so in plain words, never a bare SITE/ENV', async () => {
    const gone = await clientApi.saveSigningIdentity({ site: 'LOCAL', environment: 'QAT' }, { service: 'HMAC_X_SERVICE', key: 'HMAC_X_KEY' }, 'x', KEY)
    expect(gone).toMatchObject({ ok: false, code: 'NOT_FOUND' })
    const said = plainError(gone as { code: string; message: string })
    expect(said).toBe('The environment this tab used, LOCAL · QAT, no longer exists. Choose an environment first.')
    expect(said).not.toMatch(/^LOCAL\/QAT/)
    expect(await clientApi.createEnvironment({ site: 'LOCAL', environment: 'QAT' }, 'green', [{ key: 'A', value: '1' }])).toMatchObject({ ok: false, message: said })
    expect(tauri.calls.some((call) => call.cmd === 'signing_write_identity')).toBe(false)
  })

  it('a key typed as a value in the environment editor goes to the keychain, never into the lists', async () => {
    const row = (await clientApi.listEnvironments()).ok ? (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data[0]! : null
    const updated = await clientApi.updateEnvironment(row!.id, row!.version, row!.color, [...row!.variables, { key: 'HMAC_PAYMENT_KEY', value: KEY }])
    expect(updated.ok && updated.data.variables).toEqual(expect.arrayContaining([{ key: 'HMAC_PAYMENT_KEY', value: SIGNING_KEY_SET }]))
    expect(keychain.get('g/hmac_payment_key')).toBe(KEY)
    expect(allValues()).not.toContain(KEY)
    expect(persisted()).not.toContain(KEY)
    // An invalid key is refused, and nothing is written.
    const fresh = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data[0]!
    const bad = await clientApi.updateEnvironment(fresh.id, fresh.version, fresh.color, fresh.variables.map((v) => (v.key === 'HMAC_PAYMENT_KEY' ? { ...v, value: 'short' } : v)))
    expect(bad).toMatchObject({ ok: false, code: 'SIGNING_KEY_REFUSED' })
    expect(allValues()).toContain(SIGNING_KEY_SET)
  })

  it('several keys typed in one save go to the keychain in one write: a refused one leaves every key as it was', async () => {
    const row = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data[0]!
    const before = allValues()
    const refused = await clientApi.updateEnvironment(row.id, row.version, row.color, [...row.variables, { key: 'HMAC_A_KEY', value: KEY }, { key: 'HMAC_B_KEY', value: 'short' }])
    expect(refused).toMatchObject({ ok: false, code: 'SIGNING_KEY_REFUSED' })
    expect(keychain.size).toBe(0)
    expect(allValues()).toBe(before)
    const writes = tauri.calls.filter((call) => call.cmd === 'signing_write_identity')
    expect(writes).toHaveLength(1)
    expect((writes[0]!.args.request as { keys: unknown[] }).keys).toEqual([{ variable: 'HMAC_A_KEY', key: KEY }, { variable: 'HMAC_B_KEY', key: 'short' }])
  })

  it('removing a key variable, or the environment, takes the key out of the keychain', async () => {
    await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_PAYMENT_SERVICE', key: 'HMAC_PAYMENT_KEY' }, 'payment', KEY)
    expect(keychain.size).toBe(3)
    const row = (await clientApi.listEnvironments() as { data: Array<{ id: string; version: number; color: string; variables: Array<{ key: string; value: string }> }> }).data[0]!
    await clientApi.updateEnvironment(row.id, row.version, row.color, row.variables.filter((variable) => variable.key !== 'HMAC_PAYMENT_KEY'))
    expect(keychain.size).toBe(0)
    expect(tauri.calls.filter((call) => call.cmd === 'signing_delete').map((call) => call.args).sort((a, b) => String(a.envId).localeCompare(String(b.envId))))
      .toEqual([{ envId: 'g', variable: 'HMAC_PAYMENT_KEY' }, { envId: 's', variable: 'HMAC_PAYMENT_KEY' }, { envId: 'w', variable: 'HMAC_PAYMENT_KEY' }])
    await clientApi.saveSigningIdentity({ site: 'CP', environment: 'QAT' }, { service: 'HMAC_PAYMENT_SERVICE', key: 'HMAC_PAYMENT_KEY' }, 'payment', KEY)
    expect(keychain.size).toBe(3)
    await clientApi.deleteEnvironment('CP/QAT')
    expect(keychain.size).toBe(0)
  })
})
