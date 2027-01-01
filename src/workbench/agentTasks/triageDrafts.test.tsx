import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauri = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: Record<string, unknown> }>,
  answer: (_cmd: string, _args: Record<string, unknown>): unknown => undefined,
}))
vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown> = {}) => {
    tauri.calls.push({ cmd, args })
    const got = await tauri.answer(cmd, args)
    return got ?? (cmd === 'db_list_app_values' ? {} : cmd.startsWith('db_list_') ? [] : undefined)
  }),
}))

import type { Draft, Run } from './api'
import { RunPage } from './RunPage'
import { TriageCard } from './Triage'
import { POD_DRAFTS } from './words'

const drafts: Draft[] = ['rollback', 'restart_pod', 'rerun_jenkins', 'send_lark'].map((action) => ({ action: action as Draft['action'], label: '', reason: '' }))
const run = {
  id: 'r1', templateId: 'builtin-pod', templateName: 'Pod 为什么挂', site: 'CP', env: 'UAT', target: { kind: 'pod', name: 'gw-7c9-x', detail: 'gw' }, agent: 'claude', origin: 'pod',
  status: 'done', startedAt: 0, maxMinutes: 3, maxToolCalls: 30, usage: { ms: 60_000, toolCalls: 12 }, denied: 0,
  report: { summary: '探针失败', findings: [{ key: 'k', severity: 'P1', module: 'argocd', title: '探针超时', certainty: 'likely', suggestion: '', evidence: [{ text: '事件 Unhealthy' }] }], incomplete: [], drafts, parsed: true },
} as unknown as Run
const triage = { run, detailEvents: { run, events: [] }, error: null, start: vi.fn(), busy: false }
const where = { place: { site: 'CP', env: 'UAT' }, app: 'gw', images: ['reg/gw:main-406'] }

const ORIGIN = { image: 'reg/gw:main-406', state: 'matched', zh: '', en: '', build: { job: 'team/gw-deploy', number: 406, url: 'https://jenkins.example.invalid/job/406', result: 'SUCCESS', startedAt: 0, durationMs: 1 } }
const JOB = (buildable: boolean) => ({
  fullName: 'team/gw-deploy', buildable, parameters: [{ name: 'BRANCH', kind: 'StringParameterDefinition', description: '', default: 'main', choices: [], multiple: false },
    { name: 'NAMESPACE', kind: 'CascadeChoiceParameter', description: '', default: null, choices: [], multiple: null, control: 'unknown' }],
  lastParameters: { BRANCH: 'dev' }, builds: [{ number: 406, result: 'SUCCESS', building: false, timestamp: 0, durationMs: 1, by: null, parameters: { BRANCH: 'release/1.4', NAMESPACE: 'lane-b' } }],
  deploys: { 406: { deploy: { images: ['reg/gw:main-406'], manifests: [], gitops_repo: 'ops/gitops', gitops_branch: 'uat', gitops_commit: null, app_repo: null, app_commit: null, steps: [], services: ['gw'] } } },
})

const RERUN = { fromBuild: 406, blocked: false, rows: [{ name: 'BRANCH', state: 'same', old: 'release/1.4', send: 'release/1.4' }, { name: 'NAMESPACE', state: 'unread', old: 'lane-b', send: 'lane-b', why: 'timeout' }] }

function answer(opts: { buildable?: boolean; history?: number }) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    switch (cmd) {
      case 'jenkins_image_origin': return { origins: [ORIGIN], utcOffsetMinutes: 480 }
      // With rerun_of: what a rerun of that build sends (NAMESPACE's list not read: sent as it was).
      case 'jenkins_builds': return { ...JOB(opts.buildable ?? true), ...(args.args as Record<string, unknown>).rerun_of === 406 ? { rerun: RERUN } : {} }
      case 'jenkins_trigger': return { queueId: 77, job: 'team/gw-deploy', fromBuild: 406, notCopied: [], changed: [] }
      case 'argocd_app': return { name: 'gw', autoSync: false, history: Array.from({ length: opts.history ?? 2 }, (_, i) => ({ id: 10 - i, revision: `abc${i}def`, deployedAt: '2026-11-29T06:00:00Z' })), resources: [] }
      default: void args; return undefined
    }
  }
}

const card = (onDraft = vi.fn()) => render(<TriageCard kind="pod" target={{ site: 'CP', env: 'UAT', name: 'gw-7c9-x' }} triage={triage} drafts={POD_DRAFTS} paged={['restart_pod']} onDraft={onDraft} where={where} />)
const writes = () => tauri.calls.map((c) => c.cmd).filter((cmd) => /_(trigger|rollback|send|restart|sync)(_|$)/.test(cmd))

beforeEach(() => { tauri.calls = [] })
afterEach(cleanup)

describe("a triage card's drafts", () => {
  it('shows each only once checked: the job visible and buildable; never 回滚, never 发到飞书群 (the bots are gone)', async () => {
    tauri.answer = answer({})
    card()
    for (const action of ['restart_pod', 'rerun_jenkins']) expect(await screen.findByTestId(`triage-draft-${action}`)).toBeTruthy()
    expect(screen.queryByTestId('triage-draft-rollback')).toBeNull()
    // The run's report still names send_lark (one saved by an older build): it is never offered.
    expect(screen.queryByTestId('triage-draft-send_lark')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('hides what would only fail: a job not buildable', async () => {
    tauri.answer = answer({ buildable: false, history: 1 })
    card()
    await screen.findByTestId('triage-draft-restart_pod')
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    for (const action of ['rollback', 'rerun_jenkins']) expect(screen.queryByTestId(`triage-draft-${action}`)).toBeNull()
  })

  it('no 重跑 Jenkins when the build behind the image is older than the builds read (its parameters are unknown)', async () => {
    const old = answer({})
    tauri.answer = (cmd, args) => (cmd === 'jenkins_image_origin' ? { origins: [{ ...ORIGIN, build: { ...ORIGIN.build, number: 12 } }], utcOffsetMinutes: 480 } : old(cmd, args))
    card()
    await screen.findByTestId('triage-draft-restart_pod')
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.queryByTestId('triage-draft-rerun_jenkins')).toBeNull()
  })

  it('重跑 Jenkins opens 用同样参数再跑 for the build behind the image with what it deployed; 先改一下 opens the form with its values', async () => {
    tauri.answer = answer({})
    card()
    fireEvent.click(await screen.findByTestId('triage-draft-rerun_jenkins'))
    const lead = await screen.findByTestId('draft-jenkins-lead')
    expect(screen.getByTestId('jenkins-rerun-dialog').contains(lead)).toBe(true)
    expect(lead.textContent).toContain('#406')
    expect(lead.textContent).toContain('team/gw-deploy')
    expect(lead.textContent).toContain('ops/gitops')
    // Checked against the job as it is now, for that build.
    await waitFor(() => expect(screen.getAllByTestId('jenkins-rerun-param').map((row) => row.dataset.state)).toEqual(['same', 'unread']))
    expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds' && (c.args.args as Record<string, unknown>).rerun_of === 406)).toBe(true)
    fireEvent.click(screen.getByTestId('jenkins-rerun-edit'))
    expect(((await screen.findByTestId('jenkins-param-BRANCH')).querySelector('input') as HTMLInputElement).value).toBe('release/1.4')
    expect(screen.getByTestId('draft-jenkins-lead')).toBeTruthy()
    // Its Active Choices lists are read for that build's values, not the job's defaults.
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds' && (c.args.args as Record<string, unknown>).page_choices === true
      && JSON.stringify((c.args.args as Record<string, unknown>).choice_values) === JSON.stringify({ BRANCH: 'release/1.4', NAMESPACE: 'lane-b' }))).toBe(true))
    expect(writes()).toEqual([])
  })

  it('its 开始 sends the job and the build number only (Penguin copies the values itself)', async () => {
    tauri.answer = answer({})
    card()
    fireEvent.click(await screen.findByTestId('triage-draft-rerun_jenkins'))
    await waitFor(() => expect((screen.getByTestId('jenkins-rerun-start') as HTMLButtonElement).disabled).toBe(false))
    expect(writes()).toEqual([])
    fireEvent.click(screen.getByTestId('jenkins-rerun-start'))
    await waitFor(() => expect(writes()).toEqual(['jenkins_trigger']))
    expect(tauri.calls.find((c) => c.cmd === 'jenkins_trigger')!.args).toEqual({ args: { job: 'team/gw-deploy', parameters: {}, from_build: 406 } })
    await waitFor(() => expect(screen.queryByTestId('jenkins-rerun-dialog')).toBeNull())
  })

  it('重启 Pod opens the page\'s own popup', async () => {
    tauri.answer = answer({})
    const onDraft = vi.fn()
    card(onDraft)
    fireEvent.click(await screen.findByTestId('triage-draft-restart_pod'))
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ action: 'restart_pod' }))
  })
})

describe("a run's proposed actions", () => {
  // A run saved by an older build can still hold a 发到飞书群 draft (send_lark); this build has no words for it.
  const page = (list: Draft[]) => {
    tauri.answer = (cmd) => (cmd === 'agent_task_run' ? { run: { ...run, report: { ...run.report!, drafts: list } }, events: [] } : undefined)
    render(<RunPage id="r1" name={(one) => one.templateName} onBack={vi.fn()} onAgain={vi.fn()} onDeleted={vi.fn()} />)
  }

  it('lists the ones this build knows and leaves out send_lark', async () => {
    page(drafts)
    const box = (await screen.findByText('Proposed actions (drafts only)')).closest('section')!
    expect([...box.querySelectorAll('li b')].map((word) => word.textContent)).toEqual(['Roll back to the previous version', 'Restart this pod', 'Re-run Jenkins'])
  })

  it('shows no box at all when send_lark was the only one', async () => {
    page(drafts.filter((d) => d.action === ('send_lark' as Draft['action'])))
    await screen.findByTestId('agents-report')
    expect(screen.queryByText('Proposed actions (drafts only)')).toBeNull()
  })
})
