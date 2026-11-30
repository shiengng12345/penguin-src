import { describe, expect, it } from 'vitest'

import { toYaml } from './yaml'

describe('toYaml', () => {
  it('writes a manifest in block style, quoting only what YAML would misread', () => {
    const manifest = {
      apiVersion: 'v1', kind: 'Pod',
      metadata: { name: 'auth-8446cb9fb7-zsk88', labels: { 'topology.kubernetes.io/zone': 'ap-southeast-1b' }, annotations: { restartedAt: '2026-11-25T09:30:32Z' }, empty: {} },
      spec: { containers: [{ name: 'auth', env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'DEBUG', value: 'true' }, { name: 'PORT', value: '8080' }], ports: [] }] },
      status: { ready: true, restarts: 0, message: 'a: b', note: null, script: 'line one\nline two\n' },
    }
    expect(toYaml(manifest)).toBe([
      'apiVersion: v1',
      'kind: Pod',
      'metadata:',
      '  name: auth-8446cb9fb7-zsk88',
      '  labels:',
      '    topology.kubernetes.io/zone: ap-southeast-1b',
      '  annotations:',
      '    restartedAt: 2026-11-25T09:30:32Z',
      '  empty: {}',
      'spec:',
      '  containers:',
      '  - name: auth',
      '    env:',
      '    - name: NODE_ENV',
      '      value: production',
      '    - name: DEBUG',
      "      value: 'true'",
      '    - name: PORT',
      "      value: '8080'",
      '    ports: []',
      'status:',
      '  ready: true',
      '  restarts: 0',
      "  message: 'a: b'",
      '  note: null',
      '  script: |',
      '    line one',
      '    line two',
    ].join('\n'))
  })

  it('writes lists of plain values and empty strings', () => {
    expect(toYaml({ args: ['--port', '8080', ''], x: '' })).toBe(["args:", "- '--port'", "- '8080'", "- ''", "x: ''"].join('\n'))
  })
})
