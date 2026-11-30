// Settings › 连接与凭据 › Jenkins: the time zone image tags are read in (owner 2026-11-29 #5). Penguin's pipelines write
// a build's start time into the image tag in Jenkins' own clock; a Pod's 「来源」 reads it in this zone. UTC+8 until
// changed (the shared Jenkins' clock as seen). Shown as text with 修改, as every saved value.
import { useEffect, useState, type ReactElement } from 'react'

import { ROW_BUTTON } from '../components/page'
import { jenkinsTagOffset, setJenkinsTagOffset } from '../sites/sitesApi'
import { o } from './ops.strings'
import { errorText } from './opsApi'

const DEFAULT = 480
// Every zone in use: whole hours, and the half / three-quarter hours some countries keep.
const ZONES = [...Array.from({ length: 27 }, (_, i) => (i - 12) * 60), -570, -210, 210, 270, 330, 345, 390, 525, 570, 630, 765].sort((a, b) => a - b)

export const zoneWord = (minutes: number): string => {
  const sign = minutes < 0 ? '-' : '+'
  const m = Math.abs(minutes)
  return `UTC${sign}${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}` // i18n-ignore: a time zone's name
}

export function JenkinsClock(): ReactElement {
  const [offset, setOffset] = useState<number | null>(null)
  const [unread, setUnread] = useState(false)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { jenkinsTagOffset().then(setOffset, () => setUnread(true)) }, [])
  const pick = (value: number): void => {
    setError(null)
    setJenkinsTagOffset(value).then((saved) => { setOffset(saved); setEditing(false) }, (e: unknown) => setError(errorText(e)))
  }
  if (unread) return <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-xs text-destructive" data-testid="jenkins-clock-failed">{o('creds.jenkins_clock_unread')}</p>
  if (offset === null) return <></>
  return (
    <div className="flex min-h-[44px] flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-2 text-[12.5px]" data-testid="jenkins-clock">
      <span className="text-muted-foreground">{o('creds.jenkins_clock')}</span>
      {editing ? (
        <select aria-label={o('creds.jenkins_clock')} value={offset} onChange={(e) => pick(Number(e.target.value))} className="h-8 rounded-control border border-input bg-transparent px-2 text-[12.5px]" data-testid="jenkins-clock-pick">
          {ZONES.map((z) => <option key={z} value={z}>{zoneWord(z)}</option>)}
        </select>
      ) : <b className="font-mono" data-testid="jenkins-clock-value">{zoneWord(offset)}</b>}
      {!editing && offset === DEFAULT && <span className="text-muted-foreground">{o('creds.jenkins_clock_default')}</span>}
      <span className="flex-1" />
      <button type="button" className={ROW_BUTTON} onClick={() => setEditing(!editing)} data-testid="jenkins-clock-edit">{o(editing ? 'creds.jenkins_clock_done' : 'creds.jenkins_clock_change')}</button>
      <p className="basis-full text-xs text-muted-foreground">{error ?? o('creds.jenkins_clock_note')}</p>
    </div>
  )
}
