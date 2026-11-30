// 「看日志（SLS）」 on an Argo CD pod (approved 2026-11-29, docs/upgrade/final/mockups/pod-logs-2026-11-29): opens Ops ›
// 日志 at this pod. Where it goes (logstore, the field that has values, the window) comes from Rust's sls_pod_logs, read
// once on the first hover, focus or click. Only opens a page: nothing is written.
import { useRef, useState, type ReactElement } from 'react'
import { ScrollText } from 'lucide-react'

import { ConfirmDialog, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { openLink } from '../openLink'
import { settingsRouteHash } from '../settings/settingsRoute'
import { errorText, podLogs, type Place, type PodLogs } from './opsApi'
import { o } from './ops.strings'

const FRESH_MS = 60_000

type Found = { state: 'idle' | 'loading' } | { state: 'done'; value: PodLogs } | { state: 'error'; error: unknown }

export function PodLogsButton(props: { place: Place; pod: string; service?: string; startedAt: string | null; gone: boolean }): ReactElement {
  const [found, setFound] = useState<Found>({ state: 'idle' })
  const [missing, setMissing] = useState(false)
  const reading = useRef<{ at: number; answer: Promise<PodLogs> } | null>(null)
  const place = `${props.place.site} · ${props.place.env}`
  // The window ends now: an answer older than a minute is read again (a hover long before the click).
  const read = (): Promise<PodLogs> => {
    if (!reading.current || Date.now() - reading.current.at > FRESH_MS) {
      reading.current = { at: Date.now(), answer: podLogs(props.place, { name: props.pod, service: props.service, startedAt: props.startedAt, gone: props.gone }) }
    }
    setFound((now) => (now.state === 'idle' ? { state: 'loading' } : now))
    return reading.current.answer.then((value) => { setFound({ state: 'done', value }); return value }, (error: unknown) => { setFound({ state: 'error', error }); reading.current = null; throw error })
  }
  const open = (): void => {
    void read().then((value) => (value.state === 'ok' ? openLink(value.link, 'link') : setMissing(true)), () => undefined)
  }
  const value = found.state === 'done' ? found.value : null
  return (
    <span className="group relative inline-flex" onMouseEnter={() => { void read().catch(() => undefined) }}>
      <button type="button" data-testid="argo-node-sls-logs" onClick={open} onFocus={() => { void read().catch(() => undefined) }}
        className="inline-flex min-w-0 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-muted-foreground/60 hover:text-foreground focus-visible:text-foreground">
        <ScrollText className="h-3.5 w-3.5" /><span className="truncate">{o('argo.sls_logs.button')}</span>
      </button>
      {/* Says before the click where it goes; on hover or keyboard focus. */}
      <span role="tooltip" data-testid="argo-node-sls-logs-hint"
        className="pointer-events-none absolute left-0 top-[calc(100%+6px)] z-20 w-[min(380px,calc(100vw-48px))] rounded-card border border-[var(--pg-ly-line)] bg-card px-3 py-2.5 text-[12px] leading-[1.6] opacity-0 shadow-[0_14px_34px_-14px_rgb(0_0_0_/_45%)] transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
        {value?.state === 'ok' ? <>
          <span className="block font-semibold text-foreground">{o('argo.sls_logs.title')}</span>
          <span className="mt-1 grid grid-cols-[52px_minmax(0,1fr)] gap-x-2 gap-y-0.5 text-muted-foreground">
            <span>{o('argo.sls_logs.place')}</span><span className="text-foreground">{place}</span>
            <span>{o('argo.sls_logs.logstore')}</span><span className="truncate font-mono text-foreground">{value.logstore}</span>
            <span>{o('argo.sls_logs.find')}</span><span className="break-all font-mono text-foreground">{value.query}</span>
            <span>{o('argo.sls_logs.time')}</span><span className="text-foreground">{value.window}</span>
          </span>
          {value.gone
            ? <span className="mt-1.5 block text-warning" data-testid="argo-node-sls-logs-gone">{o('argo.sls_logs.gone')}</span>
            : <span className="mt-1.5 block text-muted-foreground">{o('argo.sls_logs.within')}</span>}
          {value.hits === 0 && <span className="mt-1 block text-muted-foreground">{o('argo.sls_logs.no_hits')}</span>}
        </> : value?.state === 'no_logstore' ? <>
          <span className="block font-semibold text-foreground">{o('argo.sls_logs.missing_title', { place })}</span>
          <span className="mt-1 block text-muted-foreground">{o('argo.sls_logs.missing_hint')}</span>
        </> : found.state === 'error' ? <span className={cn('block text-destructive')}>{o('argo.sls_logs.failed', { why: errorText(found.error) })}</span>
          : <span className="block text-muted-foreground">{o('argo.sls_logs.finding')}</span>}
      </span>
      {missing && (
        <ConfirmDialog title={o('argo.sls_logs.missing_title', { place })} onClose={() => setMissing(false)}
          footer={<>
            <button type="button" className={TEXT_BUTTON} onClick={() => setMissing(false)}>{o('argo.node.close')}</button>
            <button type="button" className={PRIMARY_BUTTON} data-testid="argo-node-sls-logs-settings"
              onClick={() => { location.hash = settingsRouteHash({ section: 'sites', site: props.place.site, env: props.place.env }) }}>{o('argo.sls_logs.settings')}</button>
          </>}>
          <div data-testid="argo-node-sls-logs-missing">
            <p className="leading-[1.65]">{o('argo.sls_logs.missing_why', { place })}</p>
            <p className="mt-2 leading-[1.65] text-muted-foreground">{o('argo.sls_logs.missing_how', { site: props.place.site, env: props.place.env })}</p>
            <p className="mt-2 break-all rounded-tip bg-[var(--pg-ly-well)] px-2.5 py-1.5 font-mono text-[12px]">{props.pod}</p>
          </div>
        </ConfirmDialog>
      )}
    </span>
  )
}
