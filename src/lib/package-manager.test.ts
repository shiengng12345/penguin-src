import { describe, expect, it, vi } from 'vitest'

// Timing probe for the Client's package-list (re)open: Rust returns every proto's text, the webview parses it all again.
// PENGUIN_TIMING=1 npx vitest run src/lib/package-manager.test.ts
const PACKAGES = 45
const proto = (pkg: number, file: number): string => {
  const messages = Array.from({ length: 20 }, (_, m) =>
    `message Msg${file}_${m} {\n${Array.from({ length: 12 }, (_, f) => `  string field_${f} = ${f + 1};`).join('\n')}\n  repeated Msg${file}_${(m + 1) % 20} next = 20;\n}`).join('\n')
  const rpcs = Array.from({ length: 10 }, (_, r) => `  rpc Call${r}(Msg${file}_${r}) returns (Msg${file}_${r + 1});`).join('\n')
  return `syntax = "proto3";\npackage snsoft.pkg${pkg}.v${file};\n${messages}\nservice Svc${file} {\n${rpcs}\n}\n`
}
const raw = Array.from({ length: PACKAGES }, (_, p) => ({
  name: `@snsoft/pkg${p}-grpc-web`,
  version: '1.2.3',
  protos: Array.from({ length: 4 }, (_, f) => ({ name: `svc${f}.proto`, path: `/x/svc${f}.proto`, content: proto(p, f) })),
}))

let listedNow: typeof raw = raw
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => structuredClone(listedNow)) }))

describe.skipIf(!process.env.PENGUIN_TIMING)('package list (re)open timing', () => {
  it('prints first-open and re-open medians', async () => {
    const { listInstalledPackages } = await import('./package-manager')
    const runs: number[] = []
    for (let i = 0; i < 9; i++) {
      const start = performance.now()
      const listed = await listInstalledPackages('grpc-web')
      runs.push(performance.now() - start)
      expect(listed).toHaveLength(PACKAGES)
      expect(listed[0]!.services).toHaveLength(4)
    }
    const [first, ...rest] = runs
    rest.sort((a, b) => a - b)
    const kb = Math.round(JSON.stringify(raw).length / 1024)
    console.log(`grpc-web: ${PACKAGES} packages, ${kb} KB protos; first ${first!.toFixed(1)} ms, re-open median ${rest[4]!.toFixed(1)} ms`)
  })
})

describe('package list parse cache', () => {
  const one = (content: string, version = '1.0.0') => [{ name: '@snsoft/demo-grpc', version, protos: [{ name: 'a.proto', path: '/a.proto', content }] }]
  const svc = (name: string) => `syntax = "proto3";\npackage demo;\nmessage M { string a = 1; }\nservice ${name} { rpc Go(M) returns (M); }\n`

  it('reuses a parse while the files are unchanged, and re-parses or drops on install, reinstall and removal', async () => {
    const { listInstalledPackages } = await import('./package-manager')
    listedNow = one(svc('First'))
    const first = await listInstalledPackages('grpc')
    expect((await listInstalledPackages('grpc'))[0]).toEqual(first[0])

    listedNow = one(svc('Second'))
    const reinstalled = await listInstalledPackages('grpc')
    expect(reinstalled[0]!.services[0]!.name).toBe('Second')

    listedNow = one(svc('Second'), '2.0.0')
    expect((await listInstalledPackages('grpc'))[0]!.version).toBe('2.0.0')

    listedNow = []
    expect(await listInstalledPackages('grpc')).toEqual([])
    listedNow = one(svc('Second'), '2.0.0')
    expect((await listInstalledPackages('grpc'))[0]).not.toBe(reinstalled[0])
  })

  it('hands every call its own copy, so a caller changing a result leaves later refreshes untouched', async () => {
    const { listInstalledPackages } = await import('./package-manager')
    listedNow = one(svc('Kept'), '3.0.0')
    const first = await listInstalledPackages('grpc')
    first[0]!.services.length = 0
    first[0]!.protoFiles.push('poison.proto')
    const again = await listInstalledPackages('grpc')
    expect(again[0]!.services.map((s) => s.name)).toEqual(['Kept'])
    expect(again[0]!.protoFiles).toEqual(['a.proto'])
  })
})
