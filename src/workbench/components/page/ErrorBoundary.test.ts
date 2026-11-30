import { createElement, type ReactElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const recorded = vi.hoisted(() => [] as Array<Record<string, unknown>>)
vi.mock('@/lib/penguin-db', () => ({ recordErrorLog: async (entry: Record<string, unknown>) => { recorded.push(entry) } }))

import { crashDetails, crashRoute } from '../../lib/crash'
import { ErrorBoundary, PageReloadButton } from './ErrorBoundary'

function crashed(error: unknown, fullPage = false): { boundary: ErrorBoundary; html: () => string } {
  const boundary = new ErrorBoundary({ children: 'the module', fullPage })
  boundary.state = ErrorBoundary.getDerivedStateFromError(error)
  return { boundary, html: () => renderToStaticMarkup(boundary.render() as ReactElement) }
}

beforeEach(() => { vi.stubGlobal('__APP_VERSION__', 'own'); recorded.length = 0 })
afterEach(() => vi.unstubAllGlobals())

describe('the crash page', () => {
  it('shows a short message, an id, the build, Retry and Reload, and not the error', () => {
    const { html } = crashed(new TypeError('Bearer abc in a message'))
    const page = html()
    expect(page).toContain('This page hit a problem.')
    expect(page).toContain('own')
    expect(page).toMatch(/data-testid="crash-id"[^>]*>[0-9a-f]{12}</)
    expect(page).toContain('>Retry<')
    expect(page).toContain('>Reload<')
    expect(page).toContain('>Copy details<')
    expect(page).not.toContain('Bearer')
  })

  it('a new id each crash', () => {
    expect(crashed(new Error('a')).boundary.state.failure!.id).not.toBe(crashed(new Error('a')).boundary.state.failure!.id)
  })

  it('Retry clears the failure, so the children render afresh', () => {
    const { boundary } = crashed(new Error('a'))
    boundary.setState = vi.fn((change) => { boundary.state = { ...boundary.state, ...(change as object) } })
    boundary.retry()
    expect(boundary.state.failure).toBeNull()
    expect(boundary.render()).toBe('the module')
  })

  it('a failed import leads to Reload, with no Retry that cannot work', () => {
    const page = crashed(new TypeError('Importing a module script failed.')).html()
    expect(page).toContain('A new version of Penguin is ready.')
    expect(page).toContain('data-testid="page-reload"')
    expect(page).not.toContain('>Retry<')
  })

  it('a full-page crash carries the workbench frame and its theme', () => {
    expect(crashed(new Error('a'), true).html()).toMatch(/class="pg-workbench [^"]*"/)
  })

  it('goes into the error log with the class and stack, never the message', async () => {
    const error = new TypeError('Bearer secret')
    crashed(error).boundary.componentDidCatch(error, { componentStack: '\n at Module' })
    await Promise.resolve()
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ source: 'fe', severity: 'error', scope: 'workbench.errorBoundary', message: 'TypeError' })
    expect(String(recorded[0]!.details)).toContain('at Module')
    expect(String(recorded[0]!.message)).not.toContain('secret')
  })
})

describe('Reload', () => {
  it('is always available', () => {
    expect(renderToStaticMarkup(createElement(PageReloadButton))).not.toContain(' disabled=""')
  })
})

describe('crash details', () => {
  it('keep only the route head and the class', () => {
    expect(crashRoute({ pathname: '/', hash: '#broker/c1/topic?token=x' })).toBe('/#broker/c1')
    expect(crashDetails({ id: 'a1', version: '1.0', route: '/#client', errorClass: 'TypeError' })).toBe('id: a1\nversion: 1.0\nroute: /#client\nerror: TypeError')
  })
})
