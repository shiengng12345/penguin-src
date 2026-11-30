// A triage card's draft buttons open Penguin's own confirm popups; the agent never acts (no 回滚 draft: owner
// 2026-11-30). 重跑 Jenkins: the Jenkins page's build form, with the parameters of the build that made the pod's image and
// what that build deployed. 发到飞书群: pick one of the bots already set up (and a chat it is in), then the bots page's
// own 确认发送. Each shows only once checked to work with what the owner already has (see `useDraftReady`).
import { useEffect, useState, type ReactElement } from 'react'

import { FilterSelect, notify } from '../components/page'
import { getLanguage } from '../lib/i18n'
import { BotConfirm } from '../bots/BotConfirm'
import { LarkPreview } from '../bots/BotSend'
import { BotPopup } from '../bots/parts'
import { botGet, botList, botSend, type BotDetail, type BotSummary, type Message, type Target as BotTarget } from '../bots/botsApi'
import { useChats } from '../bots/useChats'
import '../bots/bots.css'
import { TriggerDialog, startingParams } from '../vault/JenkinsTrigger'
import { imageOrigins } from '../vault/originApi'
import { jenkinsBuilds, type JenkinsJobDetail, type Place } from '../vault/opsApi'
import type { Draft, Run } from './api'
import type { DraftReady } from './drafts'
import { triageCard } from './drafts'
import { a } from './strings'

/** Where a card's drafts act: its place, the app (pod popup, release bar) and the pod's images. */
export interface DraftWhere { place: Place; app?: string; images?: readonly string[] }

/** Builds read back to find the one behind the pod's image (jenkins_builds pages up to 200). */
const JENKINS_LOOK_BACK = 100

interface JenkinsReady { job: string; build: number; detail: JenkinsJobDetail }
interface Checked { jenkins: JenkinsReady | null; bots: BotSummary[] }

/** Reads, before a draft shows, whether it can work: the pod image's Jenkins build, its job visible and buildable for the owner's account; any bot set up. */
export function useDraftReady(where: DraftWhere | undefined, drafts: readonly Draft[], wanted: readonly Draft['action'][]): { ready: DraftReady; checked: Checked } {
  const [checked, setChecked] = useState<Checked>({ jenkins: null, bots: [] })
  const want = (action: Draft['action']): boolean => wanted.includes(action) && drafts.some((d) => d.action === action)
  const key = [where?.place.site, where?.place.env, (where?.images ?? []).join(','), want('rerun_jenkins'), want('send_lark')].join('|')
  useEffect(() => {
    setChecked({ jenkins: null, bots: [] })
    if (!where) return
    let live = true
    const put = (part: Partial<Checked>): void => { if (live) setChecked((now) => ({ ...now, ...part })) }
    if (want('rerun_jenkins') && where.images?.length) {
      imageOrigins(where.place, where.images)
        .then(({ origins }) => {
          const build = origins.find((one) => one.state === 'matched' && one.build)?.build
          if (!build) return
          return jenkinsBuilds(build.job, { limit: JENKINS_LOOK_BACK, deployOf: [build.number] }).then((detail) => put({ jenkins: { job: build.job, build: build.number, detail } }))
        })
        .catch(() => undefined)
    }
    if (want('send_lark')) botList().then((bots) => put({ bots }), () => undefined)
    return () => { live = false }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return {
    // 重跑 Jenkins only with that build's own parameters: a build older than the ones read is not offered.
    ready: { jenkins: checked.jenkins?.detail.buildable === true && checked.jenkins.detail.builds.some((one) => one.number === checked.jenkins!.build), bots: checked.bots.length > 0 },
    checked,
  }
}

function JenkinsLead(props: { ready: JenkinsReady; where: DraftWhere }): ReactElement {
  const { job, build, detail } = props.ready
  const deploy = detail.deploys?.[String(build)]?.deploy
  return (
    <div className="flex flex-col gap-1 rounded-control border border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] px-3 py-2 text-[13px]" data-testid="draft-jenkins-lead">
      <b>{a('jenkins.lead', { n: build, job })}</b>
      {deploy ? <>
        <span className="text-muted-foreground">{a('jenkins.affects', { n: build })}</span>
        {deploy.services.length > 0 && <span className="break-all">{a('jenkins.services', { list: deploy.services.join(', ') })}</span>}
        {deploy.images.length > 0 && <span className="break-all font-mono text-[12px]">{a('jenkins.images', { list: deploy.images.join(', ') })}</span>}
        {deploy.gitops_repo && <span className="break-all">{a('jenkins.gitops', { repo: [deploy.gitops_repo, deploy.gitops_branch].filter(Boolean).join(' @ ') })}</span>}
      </> : <span className="text-muted-foreground">{a('jenkins.no_deploy')}</span>}
      <span className="text-muted-foreground">{a('jenkins.where', { place: `${props.where.place.site} · ${props.where.place.env}`, app: props.where.app ?? '-' })}</span>
    </div>
  )
}

function failureWord(error: { message_zh: string; message_en: string } | null | undefined): string {
  return error ? (getLanguage() === 'en' ? error.message_en : error.message_zh) : ''
}

/** 发到飞书群: one of the bots already set up, a chat it is in (a webhook bot: its own group), the card as it will look;
 *  then the bots page's 确认发送, where only 确认发送 sends. */
function LarkSendDraft(props: { bots: BotSummary[]; message: Message; onClose(): void }): ReactElement {
  const [botId, setBotId] = useState(props.bots[0]!.id)
  const [chatId, setChatId] = useState('')
  const [detail, setDetail] = useState<BotDetail | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const bot = props.bots.find((one) => one.id === botId) ?? props.bots[0]!
  const chats = useChats(bot.kind === 'app' ? bot.id : null)
  useEffect(() => {
    let live = true
    setChatId(''); setDetail(null)
    botGet(botId).then((got) => { if (live) setDetail(got) }, () => undefined)
    return () => { live = false }
  }, [botId])
  useEffect(() => { if (!chatId && chats.items[0]) setChatId(chats.items[0].chatId) }, [chats.items, chatId])
  const target: BotTarget | null = bot.kind === 'app' ? (chatId ? { kind: 'chat', id: chatId } : null) : null
  const canGo = detail !== null && (bot.kind === 'webhook' || target !== null)
  const go = (): void => {
    if (busy) return
    setBusy(true)
    botSend(bot.id, target, props.message).then((result) => {
      if (result.status === 'sent') { notify('success', a('send.sent')); props.onClose() }
      else if (result.status === 'unknown') { notify('info', a('send.unknown')); props.onClose() }
      else notify('error', a('send.failed', { why: failureWord(result.error) }))
    }).catch((failure: unknown) => notify('error', a('send.failed', { why: failureWord(failure as never) || String(failure) }))).finally(() => setBusy(false))
  }
  // The bots page's popups take their colours from its root (`.pg-bots`): the same root here, laid out as nothing.
  if (confirming && detail) return <div className="pg-bots contents"><BotConfirm bot={detail} chats={chats} target={target} message={props.message} busy={busy} onBack={() => setConfirming(false)} onGo={go} /></div>
  return (
    <div className="pg-bots contents">
    <BotPopup title={a('send.title')} onClose={props.onClose} testId="draft-lark">
      <div className="flex flex-col gap-3 text-sm">
        <label className="flex flex-col gap-1"><span className="text-xs text-muted-foreground">{a('send.bot')}</span>
          <FilterSelect label={a('send.bot')} value={botId} className="h-[34px] w-full" onChange={setBotId} options={props.bots.map((one) => ({ value: one.id, label: one.name }))} />
        </label>
        <div className="flex flex-col gap-1"><span className="text-xs text-muted-foreground">{a('send.chat')}</span>
          {bot.kind === 'webhook' ? <span>{a('send.own_group')}</span>
            : chats.items.length > 0 ? <FilterSelect label={a('send.chat')} value={chatId} className="h-[34px] w-full" onChange={setChatId} options={chats.items.map((chat) => ({ value: chat.chatId, label: chat.name }))} />
              : <span className="text-muted-foreground">{chats.loading ? a('send.chats_loading') : a('send.no_chats')}</span>}
        </div>
        <p className="pg-bot-label">{a('send.looks')}</p>
        <LarkPreview message={props.message} botName={bot.name} />
      </div>
      <div className="pg-bot-pop-foot">
        <span className="sp" />
        <button type="button" className="pg-bot-b" onClick={props.onClose}>{a('p.cancel')}</button>
        <button type="button" className="pg-bot-b" data-pri="" disabled={!canGo} onClick={() => setConfirming(true)} data-testid="draft-lark-next">{a('send.next')}</button>
      </div>
    </BotPopup>
    </div>
  )
}

/** The popup a draft opens (the card checked it can work before showing its button). */
export function DraftPopup(props: { draft: Draft; run: Run; where: DraftWhere; checked: Checked; onClose(): void }): ReactElement | null {
  const { draft, checked, where } = props
  if (draft.action === 'rerun_jenkins' && checked.jenkins) {
    const { job, build, detail } = checked.jenkins
    const used = detail.builds.find((one) => one.number === build)!.parameters
    return <TriggerDialog job={job} detail={detail} start={{ ...startingParams(detail), ...used }} onClose={props.onClose} onDone={() => undefined} lead={<JenkinsLead ready={checked.jenkins} where={where} />} />
  }
  if (draft.action === 'send_lark' && checked.bots.length > 0) return <LarkSendDraft bots={checked.bots} message={triageCard(props.run)} onClose={props.onClose} />
  return null
}
