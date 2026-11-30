import { useEffect, useRef, type ReactElement } from 'react'
import { CheckCircle2, Info, X, XCircle } from 'lucide-react'

import { ICON_BUTTON } from './controls'
import { dismissNotice, useNotices, type Notice } from './noticeStore'
import { t } from '../../lib/i18n'
import { splitFailure } from '../../lib/failure'

const AUTO_CLOSE_MS = 3000
const ICON = { success: CheckCircle2, error: XCircle, info: Info }
const EDGE = { success: 'bg-success', error: 'bg-destructive', info: 'bg-muted-foreground' }
const ICON_TONE = { success: 'text-success', error: 'text-destructive', info: 'text-muted-foreground' }

/** One toast. Success and info leave by themselves (not while hovered or focused); an error stays until closed. */
function Toast(props: { notice: Notice }): ReactElement {
  const { id, tone, text } = props.notice
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const stop = (): void => clearTimeout(timer.current)
  const start = (): void => {
    stop()
    if (tone !== 'error') timer.current = setTimeout(() => dismissNotice(id), AUTO_CLOSE_MS)
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- one timer per toast
  useEffect(() => { start(); return stop }, [id])
  const Icon = ICON[tone]
  const words = splitFailure(text)
  return (
    <div role={tone === 'error' ? 'alert' : 'status'} data-testid="notification" data-tone={tone}
      onMouseEnter={stop} onMouseLeave={start} onFocus={stop} onBlur={start}
      className={`pg-toast pointer-events-auto relative flex w-fit max-w-full items-start gap-2 overflow-clip rounded-control border border-border bg-card py-2 pl-4 pr-2 text-sm text-foreground shadow-md`}>
      <span className={`absolute inset-y-0 left-0 w-[3px] ${EDGE[tone]}`} aria-hidden="true" />
      <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${ICON_TONE[tone]}`} aria-hidden="true" />
      <p className="min-w-0 flex-1 break-words" title={props.notice.details ?? words.detail}>{words.text}</p>
      <button type="button" aria-label={t('common.dismiss')} className={`${ICON_BUTTON} h-5 w-5`} onClick={() => dismissNotice(id)}><X className="h-3.5 w-3.5" /></button>
    </div>
  )
}

/** Where notify() shows: top right of the page. */
export function Notifications(): ReactElement {
  const notices = useNotices()
  // Gone with the workbench: a signed-out or switched user never sees the last user's result.
  useEffect(() => () => dismissNotice(), [])
  // The polite region is always there, so a status is announced when it lands inside; role="alert" announces itself on insertion.
  return (
    <div className="pointer-events-none fixed right-8 top-24 z-[100] flex w-[400px] max-w-[calc(100vw-4rem)] flex-col items-end gap-2">
      {notices.filter((notice) => notice.tone === 'error').map((notice) => <Toast key={notice.id} notice={notice} />)}
      <div aria-live="polite" className="flex w-full flex-col items-end gap-2">
        {notices.filter((notice) => notice.tone !== 'error').map((notice) => <Toast key={notice.id} notice={notice} />)}
      </div>
    </div>
  )
}
