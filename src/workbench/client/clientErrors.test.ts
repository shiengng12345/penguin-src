import { describe, expect, it } from 'vitest'

import { errorDetails, pickFirst, plainError, plainInstallError } from './clientErrors'

describe('plainError', () => {
  it('says what to do for what normal use can trigger', () => {
    expect(pickFirst()).toBe('Pick a package and a method first.')
    expect(plainError({ code: 'NETWORK_ERROR', message: 'x' })).toMatch(/^Could not reach the target/)
    expect(plainError({ code: 'SIGNING_GRPC_ONLY', message: 'grpc-web' })).toMatch(/native gRPC only/)
    expect(plainError({ code: 'BAD_URL', message: 'x' })).toMatch(/^The URL is not a valid/)
  })

  it('falls back to the call\'s own sentence, never the code', () => {
    expect(plainError({ code: 'INSTALL_FAILED', message: 'npm error code E404' })).toBe('Npm error code E404.')
    expect(plainError({ code: 'PACKAGES_UNREADABLE', message: 'The packages folder is missing.' })).toBe('The packages folder is missing.')
    expect(plainError({ code: 'X', message: '' })).toBe('The request failed (X).')
  })

  it('a refused install is a sentence, never the code', () => {
    expect(plainInstallError({ code: 'RESOURCE_UNAVAILABLE', message: 'not found' })).toBe('The package, or something it depends on, could not be found.')
    expect(plainInstallError({ code: 'INSTALL_FAILED', message: 'Installation failed (exit code 1)' })).toBe('Installation failed (exit code 1).')
  })

  it('keeps the code for the details', () => {
    expect(errorDetails({ code: 'CONFLICT', message: 'm' })).toBe('CONFLICT: m')
  })
})
