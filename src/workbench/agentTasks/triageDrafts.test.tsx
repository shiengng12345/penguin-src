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

function answer(opts: { buildable?: boolean; bots?: boolean; history?: number }) {
  return (cmd: string, args: Record<string, unknown>): unknown => {
    switch (cmd) {
      case 'jenkins_image_origin': return { origins: [ORIGIN], utcOffsetMinutes: 480 }
      case 'jenkins_builds': return JOB(opts.buildable ?? true)
      case 'argocd_app': return { name: 'gw', autoSync: false, history: Array.from({ length: opts.history ?? 2 }, (_, i) => ({ id: 10 - i, revision: `abc${i}def`, deployedAt: '2026-11-29T06:00:00Z' })), resources: [] }
      case 'bot_list': return opts.bots === false ? [] : [{ id: 'b1', name: '值班机器人', kind: 'app', platform: 'lark', listen: false, revision: 1, lastTest: null, updatedAt: 0, today: { sent: 0, failed: 0, unknown: 0 }, lastSent: null }]
      case 'bot_get': return { id: 'b1', name: '值班机器人', config: { kind: 'app', platform: 'lark', appId: 'cli_x', appSecret: 's', listen: false }, revision: 1, createdAt: 0, updatedAt: 0, lastTest: null }
      case 'bot_chats': return { items: [{ chatId: 'oc_ops', name: '运维群', avatarUrl: null }], pageToken: null, hasMore: false }
      case 'bot_chat_members': return { items: [], pageToken: null, hasMore: false }
      case 'bot_send': return { status: 'sent', messageId: 'om_1', error: null }
      default: void args; return undefined
    }
  }
}

const card = (onDraft = vi.fn()) => render(<TriageCard kind="pod" target={{ site: 'CP', env: 'UAT', name: 'gw-7c9-x' }} triage={triage} drafts={POD_DRAFTS} paged={['restart_pod']} onDraft={onDraft} where={where} />)
const writes = () => tauri.calls.map((c) => c.cmd).filter((cmd) => /_(trigger|rollback|send|restart|sync)(_|$)/.test(cmd))

beforeEach(() => { tauri.calls = [] })
afterEach(cleanup)

describe("a triage card's drafts", () => {
  it('shows each only once checked: the job visible and buildable, a bot set up; never 回滚', async () => {
    tauri.answer = answer({})
    card()
    for (const action of ['restart_pod', 'rerun_jenkins', 'send_lark']) expect(await screen.findByTestId(`triage-draft-${action}`)).toBeTruthy()
    expect(screen.queryByTestId('triage-draft-rollback')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('hides what would only fail: a job not buildable, no bot', async () => {
    tauri.answer = answer({ buildable: false, bots: false, history: 1 })
    card()
    await screen.findByTestId('triage-draft-restart_pod')
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    for (const action of ['rollback', 'rerun_jenkins', 'send_lark']) expect(screen.queryByTestId(`triage-draft-${action}`)).toBeNull()
  })

  it('no 重跑 Jenkins when the build behind the image is older than the builds read (its parameters are unknown)', async () => {
    const old = answer({})
    tauri.answer = (cmd, args) => (cmd === 'jenkins_image_origin' ? { origins: [{ ...ORIGIN, build: { ...ORIGIN.build, number: 12 } }], utcOffsetMinutes: 480 } : old(cmd, args))
    card()
    await screen.findByTestId('triage-draft-send_lark')
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds')).toBe(true))
    await act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    expect(screen.queryByTestId('triage-draft-rerun_jenkins')).toBeNull()
  })

  it('重跑 Jenkins opens the build form with the parameters of the build behind the image, and what it deployed', async () => {
    tauri.answer = answer({})
    card()
    fireEvent.click(await screen.findByTestId('triage-draft-rerun_jenkins'))
    const lead = await screen.findByTestId('draft-jenkins-lead')
    expect(lead.textContent).toContain('#406')
    expect(lead.textContent).toContain('team/gw-deploy')
    expect(lead.textContent).toContain('ops/gitops')
    expect((screen.getByTestId('jenkins-param-BRANCH').querySelector('input') as HTMLInputElement).value).toBe('release/1.4')
    // Its Active Choices lists are read for that build's values, not the job's defaults.
    await waitFor(() => expect(tauri.calls.some((c) => c.cmd === 'jenkins_builds' && (c.args.args as Record<string, unknown>).page_choices === true
      && JSON.stringify((c.args.args as Record<string, unknown>).choice_values) === JSON.stringify({ BRANCH: 'release/1.4', NAMESPACE: 'lane-b' }))).toBe(true))
    expect(writes()).toEqual([])
  })

  it('发到飞书群 picks a bot and a chat, shows the card, and sends only on 确认发送', async () => {
    tauri.answer = answer({})
    card()
    fireEvent.click(await screen.findByTestId('triage-draft-send_lark'))
    await screen.findByTestId('draft-lark')
    expect(screen.getByTestId('draft-lark').textContent).toContain('探针超时')
    await waitFor(() => expect((screen.getByTestId('draft-lark-next') as HTMLButtonElement).disabled).toBe(false))
    fireEvent.click(screen.getByTestId('draft-lark-next'))
    await screen.findByTestId('bot-confirm')
    expect(writes()).toEqual([])
    fireEvent.click(screen.getByTestId('bot-confirm-go'))
    await waitFor(() => expect(writes()).toEqual(['bot_send']))
    const sent = tauri.calls.find((c) => c.cmd === 'bot_send')!.args
    expect(JSON.stringify(sent)).toContain('oc_ops')
    expect(JSON.stringify(sent)).toContain('探针超时')
  })

  it('重启 Pod opens the page\'s own popup', async () => {
    tauri.answer = answer({})
    const onDraft = vi.fn()
    card(onDraft)
    fireEvent.click(await screen.findByTestId('triage-draft-restart_pod'))
    expect(onDraft).toHaveBeenCalledWith(expect.objectContaining({ action: 'restart_pod' }))
  })
})
