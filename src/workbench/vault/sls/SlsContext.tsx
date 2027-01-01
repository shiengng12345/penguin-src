// 前后文: the logs written just before and after one log, by the same machine into the same file (SLS's
// GetContextLogs), in a sheet in the middle of the page. The chosen log is marked; "再往前 / 再往后 10 条" read more.
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react'
import { X } from 'lucide-react'

import { useModalFocus } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useClosing, useListMotion, useSettle } from '../motion'
import { errorText, slsContext, type SlsContext as Context, type SlsLog } from '../opsApi'
import { o } from '../ops.strings'
import { ProblemNote, Quiet } from '../parts'
import { stamp } from './SlsTimePicker'
import { SlsColour } from './slsColour'
import { BAR, tinted, useArrive } from './slsParts'
import { valueText } from './slsState'

const STEP = 10
const MAX = 100

/** Where a log came from, for the sheet's title: its pod, else its host, else its source. */
export function whereOf(log: SlsLog): string {
  const pod = Object.entries(log.fields).find(([key]) => /pod/i.test(key))?.[1]
  return valueText(pod ?? log.tags.__hostname__ ?? log.source ?? '')
}

const lineOf = (log: SlsLog): string => valueText(log.fields.content ?? log.fields.message ?? log.fields.msg) || Object.entries(log.fields).map(([key, value]) => `${key}=${valueText(value)}`).join(' ')
/** A line's name: how far it is from the chosen log (the same line keeps it when more are read). */
const keyOf = (log: SlsLog, at: number): string => `${log.index ?? `n${at}`}`

type Lines = { back: number; forward: number }

export function SlsContextSheet(props: { project: string; logstore: string; log: SlsLog; onClose(): void }): ReactElement {
  const [lines, setLines] = useState<Lines>({ back: STEP, forward: STEP })
  // `asked`: the lines those shown were read with. `failed`: reading further went wrong; the lines shown stay, and what
  // went wrong is said above them.
  const [answer, setAnswer] = useState<{ state: 'loading' } | { state: 'ok'; value: Context; asked: Lines; failed?: unknown } | { state: 'error'; error: unknown }>({ state: 'loading' })
  // Which end is being read further: its button carries the light, then settles (or shakes when the read failed).
  const [more, setMore] = useState<'back' | 'forward' | null>(null)
  const panel = useRef<HTMLElement>(null)
  const chosen = useRef<HTMLDivElement>(null)
  // Closing fades the sheet out (Escape, the scrim, ×); focus goes in, stays in, and back to the log's button.
  const { leaving, close } = useClosing(props.onClose)
  useModalFocus(panel, close)
  useEffect(() => {
    let live = true
    setAnswer((now) => (now.state === 'ok' ? now : { state: 'loading' }))
    slsContext(props.project, props.logstore, props.log, lines.back, lines.forward)
      .then((value) => { if (live) setAnswer({ state: 'ok', value, asked: lines }) })
      .catch((error: unknown) => { if (live) setAnswer((now) => (now.state === 'ok' ? { ...now, failed: error } : { state: 'error', error })) })
      .finally(() => { if (live) setMore(null) })
    return () => { live = false }
  }, [props.project, props.logstore, props.log, lines])
  useEffect(() => { if (answer.state === 'ok') chosen.current?.scrollIntoView?.({ block: 'center' }) }, [answer.state])
  // 再往前: the lines read go above the ones on screen, which stay where they are (the chosen log is the mark).
  const box = useRef<HTMLDivElement>(null)
  const colour = useContext(SlsColour)
  const keepAt = useRef<number | null>(null)
  const onScreen = (): number | null => (box.current && chosen.current ? chosen.current.getBoundingClientRect().top - box.current.getBoundingClientRect().top : null)
  useLayoutEffect(() => {
    const was = keepAt.current
    const now = onScreen()
    keepAt.current = null
    if (was !== null && now !== null && box.current) box.current.scrollTop += now - was
  }, [answer])
  // After reading further failed, a press starts from the lines shown: the same end asks for the same lines again.
  const from = answer.state === 'ok' && answer.failed !== undefined && more === null ? answer.asked : null
  const asked = from ?? lines
  const read = (end: 'back' | 'forward'): void => {
    if (end === 'back') keepAt.current = onScreen()
    setMore(end)
    setLines((now) => { const was = from ?? now; return { ...was, [end]: Math.min(MAX, was[end] + STEP) } })
  }
  // 重试: the same lines asked again (the ones that failed).
  const again = (): void => setLines((now) => ({ ...now }))
  const problem = answer.state === 'error' ? answer.error : answer.state === 'ok' ? answer.failed : undefined
  const failed = problem !== undefined
  const earlierLook = useSettle(more === 'back', failed)
  const laterLook = useSettle(more === 'forward', failed)
  const label = (index: number | undefined): string => (index === 0 || index === undefined ? o('sls.ctx.this') : index > 0 ? `+${index}` : String(index))
  const logs = answer.state === 'ok' ? answer.value.logs : []
  // The lines first read rise one after another; the ones read further pop in among those already there.
  const motion = useListMotion('sls-context', logs.map(keyOf))
  // The same problem again (a press that failed again) does not rise again: its button shakes.
  const problemIn = useArrive(problem === undefined ? null : errorText(problem))
  const title = o('sls.ctx.title', { where: whereOf(props.log) })
  return (
    // Leaving: the whole frame takes no click (one on the page under it would be lost on it) and no focus.
    <div className="fixed inset-0 z-50 grid place-items-center p-6 max-md:p-3" inert={leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]', leaving && 'pg-leave')} onClick={close} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={title} data-testid="sls-context"
        className={cn('pg-sheet-in relative flex h-[min(760px,88vh)] w-[min(820px,100%)] flex-col gap-2.5 rounded-popup border border-[var(--pg-ly-line)] bg-card px-4 py-3.5 shadow-[var(--pg-shadow-popup)]', leaving && 'pg-leave')}>
        <div className="flex items-center gap-2">
          <b className="min-w-0 flex-1 truncate text-[15px]">{title}</b>
          {/* What SLS gave, not what was asked: lines that did not come are not counted. */}
          {answer.state === 'ok' && <span className="text-xs text-muted-foreground" data-testid="sls-context-count">{o('sls.ctx.around', { back: answer.value.backLines, forward: answer.value.forwardLines })}</span>}
          <button type="button" data-pg-close="" className="grid h-8 w-8 place-items-center rounded-control text-muted-foreground hover:bg-[var(--pg-ly-well)]" aria-label={o('sls.ctx.close')} onClick={close} data-testid="sls-context-close"><X className="h-4 w-4" aria-hidden="true" /></button>
        </div>
        <button type="button" className={cn(BAR, 'self-center', earlierLook)} disabled={asked.back >= MAX || answer.state !== 'ok'} onClick={() => read('back')} data-testid="sls-context-earlier">{o('sls.ctx.earlier', { n: STEP })}</button>
        {/* Out of the lines' scroll, so it is seen whichever end was read. */}
        {answer.state === 'ok' && answer.failed !== undefined && <div className={problemIn || undefined}><ProblemNote error={answer.failed} onRetry={again} /></div>}
        <div ref={box} className="min-h-0 flex-1 overflow-y-auto font-mono text-[12px]" data-testid="sls-context-lines">
          {answer.state === 'loading' && <Quiet>{o('common.loading')}</Quiet>}
          {answer.state === 'error' && <div className={problemIn || undefined}><ProblemNote error={answer.error} onRetry={again} /></div>}
          {logs.map((log, i) => {
            const row = motion.row(keyOf(log, i))
            return (
              <div key={keyOf(log, i)} ref={log.index === 0 ? chosen : undefined} data-testid="sls-context-line" data-current={log.index === 0 ? '' : undefined} style={row.style}
                className={cn(row.className, 'mb-0.5 whitespace-pre-wrap break-all rounded-control px-2.5 py-1.5', log.index === 0 && 'bg-[var(--pg-ly-accent-soft)] shadow-[inset_3px_0_0_var(--color-primary)]')}>
                <span className="mr-2 text-muted-foreground">{label(log.index)} · {log.time !== null ? stamp(log.time).slice(11) : ''}</span>
                {tinted(lineOf(log), colour)}
              </div>
            )
          })}
        </div>
        <button type="button" className={cn(BAR, 'self-center', laterLook)} disabled={asked.forward >= MAX || answer.state !== 'ok'} onClick={() => read('forward')} data-testid="sls-context-later">{o('sls.ctx.later', { n: STEP })}</button>
      </section>
    </div>
  )
}
