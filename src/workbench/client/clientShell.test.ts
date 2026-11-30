import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { ClientCallRecord, ClientRequestDefinition } from './clientApi'
import { curlCommand } from './clientDesk'
import { grpcurlCommand } from './clientDiagnostics'

// the copied commands go through a REAL
// shell. The program is swapped for `printf '%s\0'` so the shell prints each
// argument it would have passed: exactly one command, the literals exactly
// as typed, and none of the hostile pieces ever runs.

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function runInShell(command: string, program: string, env: Record<string, string> = {}): { args: string[]; files: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'zc-shell-'))
  dirs.push(dir)
  execFileSync('sh', ['-n', '-c', command])
  expect(command.startsWith(`${program} `)).toBe(true)
  const output = execFileSync('sh', ['-c', `printf '%s\\0' ${command.slice(program.length + 1)}`], {
    cwd: dir,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env },
  })
  return { args: output.toString().split('\0').slice(0, -1), files: readdirSync(dir) }
}

const HOSTILE_BODY = `{"note":"'; touch pwned-body; echo '","sub":"$(touch pwned-sub)","tick":"\`touch pwned-tick\`"}`
const HOSTILE_KEY = 'x"; touch pwned-key; echo "'
const HOSTILE_VALUE = "v'; touch pwned-value; echo '"

describe('Copy as cURL through a real shell', () => {
  it('is one command whose arguments are the literals, with nothing executed', () => {
    const definition: ClientRequestDefinition = {
      protocol: 'grpc-web',
      package: { name: 'p', version: '1' },
      url: "https://h.example/'$(touch pwned-url)",
      service_path: "/a.S/M'`touch pwned-path`",
      body: HOSTILE_BODY,
      metadata: [
        { key: 'x-literal', value: HOSTILE_VALUE, enabled: true },
        { key: HOSTILE_KEY, value: 'tok-1', enabled: true },
      ],
    }
    const command = curlCommand(definition, [])!
    const { args, files } = runInShell(command, 'curl', {})
    expect(files).toEqual([])
    expect(args).toEqual([
      '-X', 'POST', "https://h.example/'$(touch pwned-url)/a.S/M'`touch pwned-path`",
      '-H', 'Content-Type: application/json',
      '-H', `x-literal: ${HOSTILE_VALUE}`,
      '-H', `${HOSTILE_KEY}: tok-1`,
      '-d', HOSTILE_BODY,
    ])
  })
})

describe('Copy grpcurl through a real shell', () => {
  it('is one command whose arguments are the literals, with nothing executed', () => {
    const record = {
      protocol: 'GRPC',
      request: {
        url: 'http://svc.example:9000',
        service_path: "/cms/CMS.S/M'$(touch pwned-path)",
        body: HOSTILE_BODY,
        metadata: [
          { key: 'x-literal', value: HOSTILE_VALUE },
          { key: HOSTILE_KEY, value: 'tok-2' },
        ],
      },
    } as unknown as Pick<ClientCallRecord, 'protocol' | 'request'>
    const command = grpcurlCommand(record)!
    const { args, files } = runInShell(command, 'grpcurl', {})
    expect(files).toEqual([])
    expect(args).toEqual([
      '-plaintext',
      '-H', `x-literal: ${HOSTILE_VALUE}`,
      '-H', `${HOSTILE_KEY}: tok-2`,
      '-d', HOSTILE_BODY,
      'svc.example:9000',
      "cms/CMS.S/M'$(touch pwned-path)",
    ])
  })
})
