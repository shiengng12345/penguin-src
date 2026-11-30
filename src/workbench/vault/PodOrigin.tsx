// A Pod's 「来源」 (P1, owner-approved 2026-11-29): under 概要's rows, above 清单, one block per image. Matched: the
// Jenkins build, branch, build time (from the image name, MYT), app repo + commit (from the build log), the previous
// deploy, and three GitHub web pages (commit / compare / code then), each through the ask-before-leaving dialog. No
// build: a yellow note, branch and time only (owner #2: no branch-commits button). Not visible: a grey note naming the
// Jenkins folder (a Jenkins permission, not a Penguin error).
import { useEffect, useState, type ReactElement, type ReactNode } from 'react'
import { AlertTriangle, ExternalLink, FileCode2, GitBranch, GitCommitHorizontal } from 'lucide-react'

import { askToLeave, Tag } from '../components/page'
import { mytTime } from '../broker/BrokerParts'
import { cn } from '../features/workbench/cn'
import { getLanguage } from '../lib/i18n'
import { imageOrigins, type ImageOrigin } from './originApi'
import { o } from './ops.strings'
import { ProblemNote } from './parts'
import type { Place } from './opsApi'

type Loaded = { state: 'loading' } | { state: 'ok'; value: ImageOrigin[] } | { state: 'error'; error: unknown }

function Line(props: { label: string; children: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="contents" data-testid={props.testId}>
      <dt className="border-b border-[var(--pg-ly-line)] py-2.5 pr-3 text-xs text-muted-foreground">{props.label}</dt>
      <dd className="flex min-h-[41px] min-w-0 flex-wrap items-center gap-x-2 gap-y-1 break-all border-b border-[var(--pg-ly-line)] py-2 text-sm">{props.children}</dd>
    </div>
  )
}

function WebLink(props: { href: string; children: ReactNode; testId?: string }): ReactElement {
  return (
    <button type="button" onClick={() => askToLeave(props.href)} title={props.href} data-testid={props.testId}
      className="inline-flex items-center gap-1 text-primary underline-offset-2 hover:underline">{props.children}<ExternalLink className="h-3 w-3" aria-hidden="true" /></button>
  )
}

function Action(props: { href: string; icon: ReactNode; children: ReactNode; testId: string }): ReactElement {
  return (
    <button type="button" onClick={() => askToLeave(props.href)} title={props.href} data-testid={props.testId}
      className="inline-flex min-w-0 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] bg-card px-2.5 py-1.5 text-[12.5px] font-medium text-foreground transition-colors hover:border-muted-foreground/60 [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground">
      {props.icon}<span className="truncate">{props.children}</span><ExternalLink className="!h-3 !w-3" aria-hidden="true" />
    </button>
  )
}

const mono = (text: string): ReactElement => <span className="font-mono text-[12.5px]">{text}</span>
const short = (sha: string): string => sha.slice(0, 7)
const clock = (ms: number): string => mytTime(ms).slice(11)
/** `2026-11-24 16:02 MYT`. */
const withoutSeconds = (shown: string): string => shown.slice(0, 16) + shown.slice(19)

function took(ms: number): string {
  const s = Math.round(ms / 1000)
  return s >= 60 ? o('origin.took_min', { m: Math.floor(s / 60), s: s % 60 }) : o('origin.took_sec', { s })
}

function Note(props: { tone: 'warn' | 'neutral'; title: string; children: ReactNode; testId: string }): ReactElement {
  return (
    <div role="note" data-testid={props.testId}
      className={cn('mb-1 flex items-start gap-2.5 rounded-card border px-3 py-2.5 text-[13px]', props.tone === 'warn' ? 'border-warning/40 bg-warning/10' : 'border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)]')}>
      <AlertTriangle className={cn('mt-0.5 h-4 w-4 shrink-0', props.tone === 'warn' ? 'text-warning' : 'text-muted-foreground')} aria-hidden="true" />
      <div className="min-w-0"><b>{props.title}</b><p className="mt-0.5 text-[12.5px] text-muted-foreground">{props.children}</p></div>
    </div>
  )
}

const GRID = 'grid grid-cols-[minmax(104px,max-content)_minmax(0,1fr)]'

function One(props: { one: ImageOrigin }): ReactElement {
  const { one } = props
  const tagRows = one.branch !== undefined && one.builtAt !== undefined ? <>
    <Line label={o('origin.branch')}><GitBranch className="h-3.5 w-3.5 text-muted-foreground" aria-hidden="true" />{mono(one.branch)}</Line>
    <Line label={o('origin.built')}>{mytTime(one.builtAt)}<span className="text-xs text-muted-foreground">{o('origin.from_name')}</span></Line>
  </> : null
  let body: ReactNode
  if (one.state === 'matched' && one.build) {
    const b = one.build
    body = <>
      <dl className={GRID} data-testid="origin-rows">
        <Line label={o('origin.build')} testId="origin-build">
          <WebLink href={b.url} testId="origin-build-link">{mono(b.job)} <b>#{b.number}</b></WebLink>
          <Tag tone={b.result === 'SUCCESS' ? 'ok' : b.result === 'BUILDING' ? 'info' : 'bad'}>{o(`origin.result_${b.result === 'SUCCESS' || b.result === 'BUILDING' ? b.result.toLowerCase() : 'other'}` as never)}</Tag>
          <span className="text-xs text-muted-foreground">{o('origin.started', { at: clock(b.startedAt), took: took(b.durationMs) })}</span>
        </Line>
        {tagRows}
        <Line label={o('origin.code')} testId="origin-git">
          {one.code ? <>
            {mono(one.code.repo)}
            <span className="inline-flex items-center gap-1 rounded-tip bg-[var(--pg-ly-well)] px-2 py-0.5 font-mono text-xs"><GitCommitHorizontal className="h-3 w-3" aria-hidden="true" />{short(one.code.commit)}</span>
            <span className="text-xs text-muted-foreground">{o('origin.from_log')}</span>
          </> : <span className="text-muted-foreground">{o('origin.no_code')}</span>}
        </Line>
        {one.previous && <Line label={o('origin.previous')} testId="origin-previous">
          <WebLink href={one.previous.url}><b>#{one.previous.number}</b></WebLink>
          {one.previous.commit && mono(short(one.previous.commit))}
          <span className="text-xs text-muted-foreground">{withoutSeconds(mytTime(one.previous.startedAt))}</span>
        </Line>}
      </dl>
      {one.links && <>
        <div className="mt-3 flex flex-wrap gap-2" data-testid="origin-actions">
          <Action href={one.links.commit} icon={<GitCommitHorizontal />} testId="origin-commit">{o('origin.see_commit')}</Action>
          {one.links.compare && <Action href={one.links.compare} icon={<GitBranch />} testId="origin-compare">{o('origin.see_compare')}</Action>}
          <Action href={one.links.tree} icon={<FileCode2 />} testId="origin-tree">{o('origin.see_tree')}</Action>
        </div>
        <p className="mt-2 text-xs leading-[1.6] text-muted-foreground">{o('origin.links_note')}</p>
      </>}
    </>
  } else if (one.state === 'none') {
    body = <>
      <Note tone="warn" title={o('origin.none_title')} testId="origin-none">
        {one.searched ? o('origin.none_text', { from: clock(one.searched.from).slice(0, 5), to: clock(one.searched.to).slice(0, 5), name: one.name ?? one.image }) : null}
      </Note>
      <dl className={GRID}>{tagRows}</dl>
    </>
  } else if (one.state === 'denied') {
    body = <>
      <Note tone="neutral" title={o('origin.denied_title')} testId="origin-denied">{o('origin.denied_text', { folder: one.deniedFolder ?? '' })}</Note>
      <dl className={GRID}>{tagRows}</dl>
    </>
  } else {
    body = <p className="text-[12.5px] text-muted-foreground" data-testid="origin-unknown">{getLanguage() === 'en' ? one.en : one.zh}</p>
  }
  return (
    <section aria-label={o('origin.title')} className="mt-6 flex shrink-0 flex-col gap-2" data-testid="argo-node-origin" data-state={one.state}>
      <h3 className="flex flex-wrap items-center gap-2 text-[13px] font-semibold">{o('origin.title')}<span className="break-all font-mono text-[11.5px] font-normal text-muted-foreground">{one.name ?? one.image.split('/').pop()}</span></h3>
      {body}
    </section>
  )
}

/** Every image of the Pod, one block each (owner #4), read once per Pod and images. */
export function PodOrigin(props: { place: Place; images: readonly string[] }): ReactElement | null {
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' })
  // One block per distinct image (two containers of one image are one origin).
  const key = [...new Set(props.images)].join('\n')
  useEffect(() => {
    if (!key) return
    let live = true
    setLoaded({ state: 'loading' })
    imageOrigins(props.place, key.split('\n')).then((answer) => { if (live) setLoaded({ state: 'ok', value: answer?.origins ?? [] }) }, (error: unknown) => { if (live) setLoaded({ state: 'error', error }) })
    return () => { live = false }
  }, [props.place, key])
  if (!key) return null
  if (loaded.state !== 'ok') {
    return (
      <section aria-label={o('origin.title')} className="mt-6 flex shrink-0 flex-col gap-2" data-testid="argo-node-origin" data-state={loaded.state}>
        <h3 className="text-[13px] font-semibold">{o('origin.title')}</h3>
        {loaded.state === 'loading' ? <p className="text-sm text-muted-foreground">{o('origin.reading')}</p> : <ProblemNote error={loaded.error} place={props.place} />}
      </section>
    )
  }
  return <>{loaded.value.map((one) => <One key={one.image} one={one} />)}</>
}
