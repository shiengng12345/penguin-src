// 请求详情: everything one call put on the wire and got back, as a browser's Network › Headers shows it. Four tabs:
// the request headers (each marked with who added it: you, a default, signing, Penguin itself, or the transport),
// the response headers, the trailers, and an overview. A filter, a raw (plain text) view, and copy. Shown in full, as
// the owner decided for Penguin's own pages (2026-11-24); the AI's copy has its credentials removed in Rust.
import { useMemo, useState, type ReactElement } from 'react'

import type { WireHeader } from '@penguin/core'
import { cn } from '../features/workbench/cn'
import { getDefaultHeadersForProtocol } from '../../lib/store'
import { t } from '../lib/i18n'
import { ClientDialog } from './ClientChrome'
import { IDENTITY_HEADER_NAMES, parseSentIdentityHeaders, type ClientCallRecord } from './clientApi'

export type HeaderSource = 'you' | 'default' | 'signing' | 'auto' | 'transport'
type Tab = 'request' | 'response' | 'trailers' | 'overview'

const SIGNING = ['x-requester-id', 'x-hmac-timestamp', 'x-hmac-signature']
const SOURCE_TONE: Record<HeaderSource, string> = {
  you: 'bg-success/15 text-success',
  default: 'bg-warning/15 text-warning',
  signing: 'bg-[oklch(0.62_0.16_330_/_15%)] text-[oklch(0.55_0.16_330)]',
  auto: 'bg-primary/15 text-primary',
  transport: 'bg-muted text-muted-foreground',
}
const PROTOCOL_TAB: Record<string, 'grpc' | 'grpc-web' | 'sdk'> = { GRPC: 'grpc', GRPC_WEB: 'grpc-web', SDK: 'sdk' }

/** Who put a request header on the wire: the identity header Penguin filled, a signing header, a row the owner typed
 *  (a default when it is one of the protocol's default headers unchanged), else the transport. */
export function headerSource(header: WireHeader, result: Pick<ClientCallRecord, 'request' | 'sent_identity_headers' | 'signed'>, defaults: ReadonlyArray<{ key: string; value: string }>): HeaderSource {
  const name = header.name.toLowerCase()
  const sent = parseSentIdentityHeaders(result.sent_identity_headers)
  const identity = IDENTITY_HEADER_NAMES.find((one) => one.toLowerCase() === name)
  if (identity && sent?.source[identity] === 'auto') return 'auto'
  if (result.signed && SIGNING.includes(name)) return 'signing'
  const typed = Array.isArray(result.request.metadata) ? (result.request.metadata as Array<{ key?: unknown; value?: unknown }>) : []
  const own = typed.find((row) => typeof row.key === 'string' && row.key.toLowerCase() === name)
  if (own || identity) {
    return defaults.some((row) => row.key.toLowerCase() === name && row.value === header.value) ? 'default' : 'you'
  }
  return 'transport'
}

export function ClientWireDialog(props: { result: ClientCallRecord; onClose(): void; onCopy(text: string, what: string): void }): ReactElement {
  const { result } = props
  const wire = result.wire
  const [tab, setTab] = useState<Tab>('request')
  const [filter, setFilter] = useState('')
  const [raw, setRaw] = useState(false)
  const defaults = useMemo(() => getDefaultHeadersForProtocol(PROTOCOL_TAB[result.protocol] ?? 'grpc-web').filter((row) => row.enabled !== false), [result.protocol])
  const lists: Record<Exclude<Tab, 'overview'>, WireHeader[]> = { request: wire?.request ?? [], response: wire?.response ?? [], trailers: wire?.trailers ?? [] }
  const needle = filter.trim().toLowerCase()
  const shown = tab === 'overview' ? [] : lists[tab].filter((h) => !needle || h.name.toLowerCase().includes(needle) || h.value.toLowerCase().includes(needle))
  const text = (list: readonly WireHeader[]): string => list.map((h) => `${h.name}: ${h.value}`).join('\n')
  const overview: Array<['wire.method' | 'wire.url' | 'wire.protocol' | 'wire.status' | 'wire.duration' | 'wire.started', string]> = [
    ['wire.method', wire?.method ?? ''],
    ['wire.url', wire?.url ?? result.target_url],
    ['wire.protocol', result.protocol],
    ['wire.status', `${result.status} (${result.status_code})`],
    ['wire.duration', `${result.duration_ms}ms`],
    ['wire.started', new Date(result.created_at_ms).toLocaleString()],
  ]
  const tabButton = (key: Tab, count?: number): ReactElement => (
    <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)} data-testid={`client-wire-tab-${key}`}
      className={cn('-mb-px border-b-2 px-3 py-1.5 text-xs transition-colors', tab === key ? 'border-primary font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
      {t(`wire.tab.${key}`)}{count !== undefined && <span className="ml-1 tabular-nums text-muted-foreground">({count})</span>}
    </button>
  )
  return (
    <ClientDialog label={t('wire.title')} onClose={props.onClose} sizeClassName="max-h-[calc(100vh-4rem)] w-[min(1000px,calc(100vw-4rem))]">
      <p className="-mt-1 truncate font-mono text-xs text-muted-foreground" title={wire?.url ?? result.target_url} data-testid="client-wire-target">{wire?.method ?? ''} {wire?.url ?? result.target_url}</p>
      {!wire && <p className="rounded-control border border-dashed border-border px-3 py-2 text-xs text-muted-foreground" data-testid="client-wire-none">{t('wire.none')}</p>}
      {wire && (
        <>
          <div role="tablist" aria-label={t('wire.title')} className="flex border-b border-border">
            {tabButton('request', lists.request.length)}{tabButton('response', lists.response.length)}{tabButton('trailers', lists.trailers.length)}{tabButton('overview')}
          </div>
          {tab === 'overview' ? (
            <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-xs" data-testid="client-wire-overview">
              {overview.map(([key, value]) => <div key={key} className="contents"><dt className="text-muted-foreground">{t(key)}</dt><dd className="break-all font-mono">{value}</dd></div>)}
            </dl>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <input type="search" aria-label={t('wire.filter')} value={filter} onChange={(event) => setFilter(event.target.value)} data-testid="client-wire-filter"
                  className="h-8 min-w-0 flex-1 rounded-control border border-border bg-background px-2.5 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring/40" />
                <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <input type="checkbox" checked={raw} onChange={(event) => setRaw(event.target.checked)} data-testid="client-wire-raw" className="h-3.5 w-3.5 accent-[var(--color-primary)]" />{t('wire.raw')}
                </label>
                <button type="button" className="h-8 rounded-control border border-border px-3 text-xs hover:bg-muted" onClick={() => props.onCopy(text(shown), t(`wire.tab.${tab}`))} data-testid="client-wire-copy">{t('wire.copy_all')}</button>
              </div>
              {shown.length === 0 && <p className="py-2 text-xs text-muted-foreground" data-testid="client-wire-empty">{t(needle ? 'wire.no_match' : 'wire.empty')}</p>}
              {raw ? (
                <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-all rounded-control bg-muted/40 p-3 font-mono text-xs" data-testid="client-wire-raw-text">{text(shown)}</pre>
              ) : (
                <ul className="max-h-[55vh] overflow-auto" aria-label={t(`wire.tab.${tab}`)} data-testid="client-wire-list">
                  {shown.map((header, i) => {
                    const source = tab === 'request' ? headerSource(header, result, defaults) : null
                    return (
                      <li key={`${header.name}-${i}`}>
                        <button type="button" title={t('resp.clickCopy')} onClick={() => props.onCopy(header.value, t('resp.header', { key: header.name }))} data-testid="client-wire-header" data-source={source ?? undefined}
                          className="grid w-full grid-cols-[minmax(120px,max-content)_minmax(0,1fr)] gap-3 rounded-tip px-1.5 py-1 text-left font-mono text-xs hover:bg-muted/60">
                          <span className="text-[var(--syntax-property,#7dd3fc)]">{header.name}</span>
                          <span className="break-all">{header.value}{source && <span className={cn('ml-2 whitespace-nowrap rounded-tiny px-1.5 py-px font-sans text-[10.5px]', SOURCE_TONE[source])}>{t(`wire.source.${source}`)}</span>}</span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
              {tab === 'trailers' && result.protocol === 'GRPC_WEB' && <p className="text-xs text-muted-foreground">{t('wire.trailers_in_body')}</p>}
            </>
          )}
        </>
      )}
    </ClientDialog>
  )
}
