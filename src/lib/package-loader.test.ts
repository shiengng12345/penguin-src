import { describe, expect, it } from 'vitest'

import { packageRoute, servedByTauri } from './package-loader'

describe('loading a package bundle', () => {
  it('uses the app route only when Tauri serves the page', () => {
    expect(servedByTauri(new URL('tauri://localhost/#penguin') as unknown as Location)).toBe(true)
    expect(servedByTauri(new URL('http://tauri.localhost/') as unknown as Location)).toBe(true)
    expect(servedByTauri(new URL('http://localhost:1430/') as unknown as Location)).toBe(false)
  })

  it('names the package in the shape package_assets.rs reads (scope kept as a path segment)', () => {
    expect(packageRoute('grpc-web', '@snsoft/demo-grpc-web')).toBe('/__penguin-package/grpc-web/%40snsoft/demo-grpc-web.js')
    expect(packageRoute('sdk', 'plain')).toBe('/__penguin-package/sdk/plain.js')
  })
})
