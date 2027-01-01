import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactElement } from 'react'
import { AlertCircle, CheckCircle2, Clock, Copy, ListTree, MoreHorizontal, Plus, Search } from 'lucide-react'

import { describeStatuses, IDENTITY_HEADER_NAMES, parseSentIdentityHeaders, type ClientCallRecord, type SentIdentityHeaders } from './clientApi'
import { cn } from '../features/workbench/cn'
import { Badge, Button } from '../features/workbench/ui'
import { compactHeaders, isErrorResult, prettyBody, responseBodyText, statusLabel } from './clientDesk'
import { formatGrpcStatusBadgeLabel, hmacRejection, summarizeGrpcStatusResponse } from './clientGrpcStatus'
import { EmptyScene, FindBar, PRIMARY_BUTTON, TEXT_BUTTON, untrustedNodes } from '../components/page'
import { t } from '../lib/i18n'
import { ClientWireDialog } from './ClientWireDialog'

/** What the result says about signing: gRPC only, and only when the call said. */
export function signingState(result: Pick<ClientCallRecord, 'protocol' | 'hmac_enabled' | 'signed'>): 'signed' | 'unsigned' | 'unconfirmed' | null {
  if (result.protocol !== 'GRPC' || result.hmac_enabled === undefined) return null
  if (!result.hmac_enabled) return 'unsigned'
  return result.signed === true ? 'signed' : 'unconfirmed'
}

// The response panel: a status chip ("OK 200") with the duration, the error details for a non-OK gRPC status,
// HEADERS with the three compact lines and "Show all headers (N)", BODY with find and copy, syntax-coloured JSON.
// The response is shown exactly as received, long numbers included (exactJson). The separate transport / RPC /
// business statuses (the business status is only what the body says, never a guess) sit in the chip's tooltip and
// its accessible description; the raw view and the diagnostics copies sit in the body's ⋯ menu.

type TokenType = 'key' | 'string' | 'number' | 'bool' | 'null' | 'punct'

/** The JSON token colours (the syntax tokens follow the theme). */
const TOKEN_CLASSES: Record<TokenType, string> = {
  key: 'text-[var(--syntax-property,#7dd3fc)]',
  string: 'text-[var(--syntax-string)]',
  number: 'text-[var(--syntax-number)]',
  bool: 'text-[var(--syntax-bool)]',
  null: 'text-[var(--syntax-null)]',
  punct: 'text-[var(--syntax-punct)]',
}

/** The JSON tokenizer; anything it does not recognise stays plain text. */
export function tokenizeJson(json: string): Array<{ text: string; type: TokenType | null }> {
  const tokens: Array<{ text: string; type: TokenType | null }> = []
  const re = /("(?:[^"\\]|\\.)*")\s*(?=:)|("(?:[^"\\]|\\.)*")|(true|false)|(null)|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|([{}[\]:,])|(\s+)/g
  let last = 0
  let match: RegExpExecArray | null
  while ((match = re.exec(json)) !== null) {
    if (match.index > last) tokens.push({ text: json.slice(last, match.index), type: null })
    const type: TokenType = match[1] ? 'key' : match[2] ? 'string' : match[3] ? 'bool' : match[4] ? 'null' : match[5] ? 'number' : 'punct'
    tokens.push({ text: match[0], type })
    last = re.lastIndex
  }
  if (last < json.length) tokens.push({ text: json.slice(last), type: null })
  return tokens
}

const SECTION_LABEL = 'text-xs font-semibold text-foreground'

/** How long the floating "Copied" toast stays up. */
const COPIED_FEEDBACK_MS = 1500

/** One key column for the response's and the sent headers; a longer name widens its own row only. */
const HEADER_ROW = 'grid w-full min-w-0 grid-cols-[minmax(24ch,max-content)_minmax(0,1fr)_max-content] items-center gap-3 px-1 py-0.5 text-left font-mono text-xs transition-colors hover:bg-muted/60'

type CopyRow = (text: string, what: string, event: MouseEvent<HTMLElement>) => void

/**
 * The identity headers the call sent (requestId, x-penguin-id, reqId), as a compact "Sent" group under the target's
 * response headers: it is what we sent, not what the target answered. Each value copies on click; "auto" marks a
 * value Penguin added. Names sent with the same value are one row (the others are in the name's tooltip).
 */
export function SentIdentityGroup(props: { sent: SentIdentityHeaders; onCopy: CopyRow }): ReactElement {
  return (
    <div className="mt-1.5 border-t border-dashed border-border pt-1.5" data-testid="client-sent-identity">
      <span className={SECTION_LABEL} id="client-sent-identity-label">{t('resp.sent')}</span>
      <ul className="mt-1 grid gap-y-1" aria-labelledby="client-sent-identity-label">
        {IDENTITY_HEADER_NAMES.filter((key) => props.sent[key] !== null).map((key) => {
          const value = props.sent[key]!
          const source = props.sent.source[key]
          const same = IDENTITY_HEADER_NAMES.filter((name) => props.sent[name] === value && props.sent.source[name] === source)
          if (same[0] !== key) return null
          return (
            <li key={key}>
              <button type="button" title={t('resp.clickCopy')} onClick={(event) => props.onCopy(value, t('resp.sentHeader', { key }), event)} className={HEADER_ROW}>
                <span className="whitespace-nowrap text-foreground" title={same.length > 1 ? same.join(', ') : undefined}>{key}:</span>
                <span className="truncate text-muted-foreground" title={value}>{value}</span>
                {source && <span className="rounded-tip bg-muted px-1.5 font-sans text-xs text-muted-foreground" title={source === 'auto' ? t('resp.addedBy') : t('resp.ownHeader')}>{source}</span>}
              </button>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

export interface ClientResponsePaneProps {
  result: ClientCallRecord | null
  calling: boolean
  /** Resolves to whether the clipboard took it (a refusal is the page's to report). */
  onCopy: (text: string, what: string) => Promise<boolean> | void
  /** The diagnostics copies (shown by the page in a dialog, never here); without it the menu offers Raw only. */
  onDiagnostics?: (part: 'report' | 'grpcurl' | 'mcp') => void
  /** Nothing to call yet (no method chosen): how to start, with the way to a method or a package right here. */
  start?: { packages: number; onAddPackage(): void; onSearch(): void }
}

/**
 * What the body area shows (and Copy copies): Pretty may explain an empty
 * failure; Raw is the target's bytes verbatim, nothing synthesized.
 */
export function responseView(result: Pick<ClientCallRecord, 'body' | 'error' | 'status' | 'status_code'>, view: 'pretty' | 'raw'): string {
  return view === 'raw' ? result.body : prettyBody(responseBodyText(result))
}

export function ClientResponsePane(props: ClientResponsePaneProps): ReactElement {
  const { result } = props
  const [copyToast, setCopyToast] = useState<{ x: number; y: number; nonce: number } | null>(null)
  useEffect(() => {
    if (copyToast === null) return
    const timer = window.setTimeout(() => setCopyToast(null), COPIED_FEEDBACK_MS)
    return () => window.clearTimeout(timer)
  }, [copyToast])
  // Click-to-copy: the value goes to the clipboard and a small "Copied" pops at the click.
  const copyRow: CopyRow = (text, what, event) => {
    // Enter or Space has no pointer position: the toast sits at the row.
    const box = event.currentTarget.getBoundingClientRect()
    const place = event.detail === 0 ? { x: box.left, y: box.top + box.height / 2 } : { x: event.clientX, y: event.clientY }
    void Promise.resolve(props.onCopy(text, what)).then((copied) => {
      if (copied !== false) setCopyToast({ ...place, nonce: Date.now() })
    })
  }
  const [showAll, setShowAll] = useState(false)
  const [view, setView] = useState<'pretty' | 'raw'>('pretty')
  const [searchOpen, setSearchOpen] = useState(false)
  const [copyMenuOpen, setCopyMenuOpen] = useState(false)
  const [wireOpen, setWireOpen] = useState(false)
  const body = useMemo(() => (result ? responseView(result, view) : ''), [result, view])
  const tokens = useMemo(() => (view === 'pretty' && body.length <= 400_000 ? tokenizeJson(body) : [{ text: body, type: null }]), [body, view])
  const bodyRef = useRef<HTMLPreElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const findButton = useRef<HTMLButtonElement>(null)

  if (!result) {
    return (
      <section className="flex min-w-0 flex-1 flex-col items-center justify-center gap-4 overflow-hidden px-6 text-muted-foreground" aria-label={t('resp.response')}>
        {props.calling ? (
          <>
            <div data-pg-round="" className="h-6 w-6 animate-spin rounded-round border-2 border-primary border-t-transparent" aria-hidden="true" />
            <div className="space-y-1 text-center">
              <p className="text-xs">{t('resp.sending')}</p>
              <p className="mt-2 text-xs text-muted-foreground">{t('resp.escCancel')}</p>
            </div>
          </>
        ) : props.start ? (
          <div className="w-full overflow-y-auto text-foreground" data-testid="client-start">
            <EmptyScene compact title={t(props.start.packages === 0 ? 'client.start.noPackagesTitle' : 'client.start.title')} lead={t(props.start.packages === 0 ? 'client.start.noPackagesLead' : 'client.start.lead')}
              steps={[
                ...(props.start.packages === 0 ? [{ title: t('client.start.stepInstall'), text: t('client.start.stepInstallText') }] : []),
                { title: t('client.start.stepMethod'), text: t('client.start.stepMethodText') },
                { title: t('client.start.stepSend'), text: t('client.start.stepSendText') },
              ]}>
              <div className="flex flex-wrap justify-center gap-2">
                {props.start.packages === 0
                  ? <button type="button" className={PRIMARY_BUTTON} onClick={props.start.onAddPackage} data-testid="client-start-install"><Plus aria-hidden="true" />{t('client.start.install')}</button>
                  : <>
                    <button type="button" className={PRIMARY_BUTTON} onClick={props.start.onSearch} data-testid="client-start-search"><Search aria-hidden="true" />{t('client.start.search')}</button>
                    <button type="button" className={TEXT_BUTTON} onClick={props.start.onAddPackage} data-testid="client-start-install"><Plus aria-hidden="true" />{t('client.start.installMore')}</button>
                  </>}
              </div>
            </EmptyScene>
          </div>
        ) : (
          <>
            <div className="flex h-12 w-12 items-center justify-center border-2 border-dashed border-border" aria-hidden="true">
              <Copy className="h-5 w-5 opacity-30" />
            </div>
            <div className="space-y-2 text-center">
              <p className="text-sm font-medium">{t('resp.willAppear')}</p>
            </div>
          </>
        )}
      </section>
    )
  }
  const statuses = describeStatuses(result)
  // The gRPC status is read for gRPC / gRPC-Web only here: an SDK
  // body's `code` field belongs to the SDK's own payload, not to gRPC.
  const grpcStatus = result.protocol === 'SDK' ? null : summarizeGrpcStatusResponse(result)
  const error = isErrorResult(result) || grpcStatus !== null
  const headers = compactHeaders(result.headers, showAll)
  const headerTotal = Object.keys(result.headers ?? {}).length
  const sentIdentity = parseSentIdentityHeaders(result.sent_identity_headers)
  const signing = signingState(result)
  const rejected = hmacRejection(grpcStatus, result.body)
  const callDetails = t('resp.callDetails', { transport: statuses.transport, rpc: statuses.rpc, business: statuses.business })
  // The record's own error line, only when nothing else on screen says it.
  const errorLine = result.error && !grpcStatus && responseBodyText(result) === result.body ? result.error : null

  return (
    <section className="flex min-w-0 flex-1 flex-col overflow-hidden" aria-label={t('resp.response')}>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-card px-4 py-2">
        <div className="flex shrink-0 items-center gap-1.5">
          {error ? <AlertCircle className="h-3.5 w-3.5 text-destructive" aria-hidden="true" /> : <CheckCircle2 className="h-3.5 w-3.5 text-success" aria-hidden="true" />}
          <Badge variant={error ? 'destructive' : 'success'} className="cursor-default whitespace-nowrap text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" data-testid="client-status-chip" data-error={error ? 'true' : undefined} tabIndex={0} title={callDetails} aria-describedby="client-call-details">
            {formatGrpcStatusBadgeLabel(grpcStatus) ?? statusLabel(result)}
          </Badge>
          <dl id="client-call-details" className="sr-only" aria-label={t('resp.callStatuses')}>
            <dt>{t('resp.transport')}</dt><dd data-testid="client-transport-status">{statuses.transport}</dd>
            <dt>RPC</dt><dd data-testid="client-rpc-status">{statuses.rpc}</dd>
            <dt>{t('resp.business')}</dt><dd data-testid="client-business-status">{statuses.business}</dd>
            <dt>{t('resp.ranOn')}</dt><dd>{t('resp.ranOnValue')}</dd>
          </dl>
        </div>
        <div className="flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground" data-testid="client-duration">
          <Clock className="h-3.5 w-3.5" aria-hidden="true" />
          {result.duration_ms}ms
        </div>
        {signing && <Badge variant="outline" className="shrink-0 whitespace-nowrap text-xs font-medium text-muted-foreground" data-testid="client-signing-state" title={t('hmac.resultNote')}>{t(`hmac.result.${signing}`)}</Badge>}
        <Button variant="outline" size="sm" className="ml-auto h-7 shrink-0 gap-1.5 px-2.5 text-xs" onClick={() => setWireOpen(true)} data-testid="client-wire-open">
          <ListTree className="h-3.5 w-3.5" aria-hidden="true" />{t('wire.open')}
        </Button>
      </div>
      {wireOpen && <ClientWireDialog result={result} onClose={() => setWireOpen(false)} onCopy={(text, what) => { void props.onCopy(text, what) }} />}
      {result.body_truncated && <p className="shrink-0 border-b border-border bg-warning/10 px-3 py-1 text-xs text-warning">{t('resp.truncated')}</p>}
      {(result.egress_denied ?? []).length > 0 && <p className="shrink-0 border-b border-border bg-warning/10 px-3 py-1 text-xs text-warning">{t('resp.blocked', { list: (result.egress_denied ?? []).join(', ') })}</p>}
      {grpcStatus && (
        <div className="shrink-0 border-b border-border bg-destructive/5 px-4 py-3" data-testid="client-error-details">
          <div className="flex flex-wrap items-center gap-2">
            <span className={SECTION_LABEL}>{t('resp.errorDetails')}</span>
            <Badge variant="destructive" className="text-xs">{grpcStatus.title}</Badge>
            {grpcStatus.transport && <span className="font-mono text-xs text-muted-foreground">{grpcStatus.transport}</span>}
            {grpcStatus.retryable && <Badge variant="outline" className="text-xs text-muted-foreground">{t('resp.retryable')}</Badge>}
          </div>
          <div className="mt-2 space-y-1 text-xs leading-relaxed">
            {rejected && <p className="font-medium text-foreground" data-testid="client-hmac-rejection">{rejected.explanation}</p>}
            <p className="text-foreground">{grpcStatus.explanation}</p>
            <p className="text-muted-foreground">{grpcStatus.hint}</p>
          </div>
        </div>
      )}
      {errorLine && <p className="shrink-0 truncate border-b border-border bg-destructive/5 px-3 py-1 text-xs text-foreground" title={errorLine}>{errorLine}</p>}

      {(headerTotal > 0 || sentIdentity) && (
        <div className="max-h-[35%] shrink-0 overflow-y-auto border-b border-border bg-card/95 px-4 py-2">
          <div className="mb-1 flex items-center justify-between gap-2">
            <span className={SECTION_LABEL}>{t('resp.headers')}</span>
            {headerTotal > compactHeaders(result.headers, false).length && (
              <button type="button" className="shrink-0 text-xs text-foreground underline-offset-4 hover:underline" onClick={() => setShowAll((current) => !current)}>
                {showAll ? t('resp.hideExtra') : t('resp.showAll', { total: headerTotal })}
              </button>
            )}
          </div>
          {headers.length > 0 && (
            <ul className="grid gap-y-1" aria-label={t('resp.responseHeaders')}>
              {headers.map(([key, value]) => (
                <li key={key}>
                  <button type="button" title={t('resp.clickCopy')} onClick={(event) => copyRow(value, t('resp.header', { key }), event)} className={HEADER_ROW}>
                    <span className="whitespace-nowrap text-foreground">{key}:</span>
                    <span className="truncate text-muted-foreground" title={value}>{value}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sentIdentity && <SentIdentityGroup sent={sentIdentity} onCopy={copyRow} />}
        </div>
      )}
      {copyToast !== null && (
        <div key={copyToast.nonce} className="pointer-events-none fixed z-50 select-none rounded-tip bg-success px-2.5 py-1 text-xs font-semibold text-white shadow-lg" style={{ left: copyToast.x + 12, top: copyToast.y - 28 }} data-testid="client-copy-toast">
          ✓ {t('common.copied')}
        </div>
      )}

      <div className="flex h-10 shrink-0 items-center justify-between border-b border-border px-3 py-1">
        <span className={SECTION_LABEL}>{t('resp.body')}</span>
        <div className="flex items-center gap-1">
          <Button ref={findButton} variant="ghost" size="sm" className={cn('h-8 px-2 text-xs', searchOpen && 'bg-accent text-accent-foreground')} aria-label={t('resp.find')} title={t('resp.find')} aria-pressed={searchOpen} onClick={() => setSearchOpen((open) => !open)}>
            <Search className="h-3.5 w-3.5" />
          </Button>
          <Button variant="ghost" size="sm" className="h-8 px-2 text-xs" aria-label={t('resp.copyResponse')} onClick={() => props.onCopy(body, t('resp.responseBody'))}>
            <Copy className="mr-1 h-3.5 w-3.5" />
            {t('common.copy')}
          </Button>
          <div className="relative">
            <Button variant="ghost" size="sm" className={cn('h-7 px-1.5 text-xs', copyMenuOpen && 'bg-accent')} aria-label={t('resp.diagnostics')} aria-expanded={copyMenuOpen} title={t('resp.diagnosticsTitle')} onClick={() => setCopyMenuOpen((open) => !open)}>
              <MoreHorizontal className="h-3.5 w-3.5" />
            </Button>
            {copyMenuOpen && (
              <div className="rounded-control absolute right-0 top-full z-40 mt-1 flex min-w-[170px] flex-col border border-border bg-popover p-1 text-popover-foreground shadow-md" role="menu" aria-label={t('resp.diagnosticsMenu')} onMouseLeave={() => setCopyMenuOpen(false)}>
                <button type="button" role="menuitemcheckbox" aria-checked={view === 'raw'} className=" px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground" onClick={() => { setView((current) => (current === 'raw' ? 'pretty' : 'raw')); setCopyMenuOpen(false) }}>
                  {view === 'raw' ? '✓ ' : ''}{t('resp.showRaw')}
                </button>
                {props.onDiagnostics && ([['report', t('resp.copyDiagnostics')], ['grpcurl', t('resp.copyGrpcurl')], ['mcp', t('resp.copyMcp')]] as const).map(([part, label]) => (
                  <button key={part} type="button" role="menuitem" className=" px-2 py-1.5 text-left text-xs hover:bg-accent hover:text-accent-foreground" onClick={() => props.onDiagnostics?.(part)}>{label}</button>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
      {searchOpen && <FindBar target={bodyRef} scroller={scrollRef} text={body} onClose={() => { setSearchOpen(false); findButton.current?.focus() }} testId="client-find" />}
      <div ref={scrollRef} className="relative min-h-0 flex-1 overflow-auto bg-background/95 text-foreground" data-testid="client-response-scroll">
        <pre ref={bodyRef} aria-label={t('resp.responseBody')} className="min-w-max whitespace-pre p-3 font-mono text-xs leading-5">
          {tokens.map((token, index) => (token.type ? <span key={index} className={TOKEN_CLASSES[token.type]}>{untrustedNodes(token.text, false)}</span> : untrustedNodes(token.text, false)))}
        </pre>
      </div>

    </section>
  )
}
