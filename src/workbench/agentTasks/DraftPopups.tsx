// A triage card's draft buttons open Penguin's own confirm popups; the agent never acts (no 回滚 draft: owner
// 2026-11-30). 重跑 Jenkins: the Jenkins page's 用同样参数再跑 of the build that made the pod's image, with what that
// build deployed. Each shows only once checked to work with what the owner already has (see `useDraftReady`).
import { useEffect, useState, type ReactElement } from 'react'

import { RerunDialog } from '../vault/JenkinsTrigger'
import { imageOrigins } from '../vault/originApi'
import { jenkinsBuilds, type JenkinsJobDetail, type Place } from '../vault/opsApi'
import type { Draft } from './api'
import type { DraftReady } from './drafts'
import { a } from './strings'

/** Where a card's drafts act: its place, the app (pod popup, release bar) and the pod's images. */
export interface DraftWhere { place: Place; app?: string; images?: readonly string[] }

/** Builds read back to find the one behind the pod's image (jenkins_builds pages up to 200). */
const JENKINS_LOOK_BACK = 100

interface JenkinsReady { job: string; build: number; detail: JenkinsJobDetail; /** The build's page on Jenkins. */ href: string }
interface Checked { jenkins: JenkinsReady | null }

/** Reads, before a draft shows, whether it can work: the pod image's Jenkins build, its job visible and buildable for the owner's account. */
export function useDraftReady(where: DraftWhere | undefined, drafts: readonly Draft[], wanted: readonly Draft['action'][]): { ready: DraftReady; checked: Checked } {
  const [checked, setChecked] = useState<Checked>({ jenkins: null })
  const want = (action: Draft['action']): boolean => wanted.includes(action) && drafts.some((d) => d.action === action)
  const key = [where?.place.site, where?.place.env, (where?.images ?? []).join(','), want('rerun_jenkins')].join('|')
  useEffect(() => {
    setChecked({ jenkins: null })
    if (!where) return
    let live = true
    if (want('rerun_jenkins') && where.images?.length) {
      imageOrigins(where.place, where.images)
        .then(({ origins }) => {
          const build = origins.find((one) => one.state === 'matched' && one.build)?.build
          if (!build) return
          return jenkinsBuilds(build.job, { limit: JENKINS_LOOK_BACK, deployOf: [build.number] }).then((detail) => { if (live) setChecked({ jenkins: { job: build.job, build: build.number, detail, href: build.url } }) })
        })
        .catch(() => undefined)
    }
    return () => { live = false }
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return {
    // 重跑 Jenkins only with that build's own parameters: a build older than the ones read is not offered.
    ready: { jenkins: checked.jenkins?.detail.buildable === true && checked.jenkins.detail.builds.some((one) => one.number === checked.jenkins!.build) },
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

/** The popup a draft opens (the card checked it can work before showing its button). */
export function DraftPopup(props: { draft: Draft; where: DraftWhere; checked: Checked; onClose(): void }): ReactElement | null {
  const { draft, checked, where } = props
  if (draft.action === 'rerun_jenkins' && checked.jenkins) {
    const { job, build, detail, href } = checked.jenkins
    return <RerunDialog job={job} build={detail.builds.find((one) => one.number === build)!} detail={detail} href={href} onClose={props.onClose} onDone={() => undefined} lead={<JenkinsLead ready={checked.jenkins} where={where} />} />
  }
  return null
}
