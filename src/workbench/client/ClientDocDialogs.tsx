// Proto definitions (with a key-name search) and Request as Doc.
import { Fragment, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { Check, Copy, FileText, ImageIcon, Search } from 'lucide-react'

import { INPUT, usePinned } from '../components/page'
import type { ClientMethod } from './clientApi'
import { cn } from '../features/workbench/cn'
import { Button } from '../features/workbench/ui'
import { ClientDialog } from './ClientChrome'
import { copyImageToClipboard, copyTextToClipboard, imageClipboardProblem } from './clientClipboard'
import { DocTooLongForImage, renderDocImage } from './clientDocImage'
import { buildDocText, buildFullProto, namePieces, urlPieces, type RequestDocModel } from './clientImportDoc'
import { filterProtoBlocks, parseProtoBlocks, type ShownLine } from './clientProtoSearch'
import { t } from '../lib/i18n'

const PROTO_PRE = 'rounded-control max-h-[50vh] w-full shrink-0 overflow-auto whitespace-pre border border-border p-3 font-mono text-xs leading-5'

function Marked({ line }: { line: ShownLine }): ReactNode {
  if (line.marks.length === 0) return line.text
  const parts: ReactNode[] = []
  let from = 0
  for (const at of line.marks) {
    if (at > from) parts.push(line.text.slice(from, at))
    parts.push(<mark key={at} className=" bg-warning/30 text-inherit">{line.text[at]}</mark>)
    from = at + 1
  }
  parts.push(line.text.slice(from))
  return parts
}

export function ProtoDefinitionsDialog(props: { method: ClientMethod | null; onClose(): void }): ReactElement {
  const { method } = props
  const [query, setQuery] = useState('')
  // Typing stays first: the list follows when the browser has a moment.
  const wanted = useDeferredValue(query.trim())
  const search = usePinned<HTMLDivElement>(wanted)
  const request = useMemo(() => (method ? buildFullProto(method.requestType, method.requestFields) : ''), [method])
  const response = useMemo(() => (method ? buildFullProto(method.responseType, method.responseFields) : ''), [method])
  const requestBlocks = useMemo(() => parseProtoBlocks(request), [request])
  const responseBlocks = useMemo(() => parseProtoBlocks(response), [response])
  const shownRequest = useMemo(() => (wanted ? filterProtoBlocks(requestBlocks, wanted) : null), [requestBlocks, wanted])
  const shownResponse = useMemo(() => (wanted ? filterProtoBlocks(responseBlocks, wanted) : null), [responseBlocks, wanted])
  const pre = (label: string, full: string, shown: ShownLine[] | null): ReactElement | null => {
    if (shown === null) return <pre aria-label={label} className={PROTO_PRE}>{full || t('doc.noSchema')}</pre>
    if (shown.length === 0) return null
    return <pre aria-label={label} className={PROTO_PRE}>{shown.map((line, index) => <div key={index}><Marked line={line} />{line.text === '' ? ' ' : null}</div>)}</pre>
  }
  return (
    <ClientDialog label={t('doc.protoTitle')} wide onClose={props.onClose}>
      {method ? (
        <>
          <p className="text-xs"><code className="font-mono">{method.fullName}</code> ({method.requestType} → {method.responseType})</p>
          {/* Pinned at the top of the dialog as the messages scroll under it (owner 2026-12-06); -top-4 undoes its padding. */}
          <div ref={search} className="sticky -top-4 z-10 -mx-4 -my-2 shrink-0 bg-popover px-4 py-2" data-testid="client-proto-search">
          <label className="relative flex items-center">
            <Search className="pointer-events-none absolute left-3 h-4 w-4 text-muted-foreground" aria-hidden="true" />
            <input className={cn(INPUT, 'pl-9')} aria-label={t('doc.searchKeys')} autoFocus spellCheck={false} autoComplete="off" value={query} onChange={(event) => setQuery(event.target.value)} />
          </label>
          </div>
          {pre(t('doc.requestMessage'), request, shownRequest)}
          {pre(t('doc.responseMessage'), response, shownResponse)}
          {shownRequest?.length === 0 && shownResponse?.length === 0 && <p className="text-xs text-muted-foreground" role="status" data-testid="client-proto-no-matches">{t('doc.noMatches')}</p>}
        </>
      ) : <p className="text-xs text-muted-foreground">{t('doc.pickMethod')}</p>}
    </ClientDialog>
  )
}

// Each piece stays whole and moves to the next line as a block; only one wider than the line itself breaks inside, so nothing hides behind a sideways scroll.
function DocValue(props: { pieces: string[] }): ReactElement {
  return (
    <span className="min-w-0 select-all font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]">
      {props.pieces.map((piece, index) => <Fragment key={index}>{index > 0 && <wbr />}<span className="inline-block max-w-full">{piece}</span></Fragment>)}
    </span>
  )
}

function DocGroup(props: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-sm text-muted-foreground">{props.label}</span>
      {props.children}
    </div>
  )
}

function DocUrlRow(props: { label: string; value: string }): ReactElement {
  return (
    <div className="grid grid-cols-[88px_minmax(0,1fr)] items-baseline gap-2">
      <span className="text-sm text-muted-foreground">{props.label}</span>
      <DocValue pieces={urlPieces(props.value)} />
    </div>
  )
}

function DocSection(props: { title: string; children: ReactNode }): ReactElement {
  return (
    <section className="flex min-w-0 flex-col gap-2 border-t border-border pt-3 first:border-t-0 first:pt-0" aria-label={props.title}>
      <h3 className="text-sm font-medium text-foreground">{props.title}</h3>
      {props.children}
    </section>
  )
}

function DocEmpty(props: { children: ReactNode }): ReactElement {
  return <span className="text-sm text-muted-foreground">{props.children}</span>
}

function DocHeaders(props: { rows: Array<[string, string]> }): ReactElement {
  return (
    <div className="flex flex-col gap-1 font-mono text-xs leading-5">
      {props.rows.map(([key, value], index) => (
        <div key={index} className="[overflow-wrap:anywhere]">
          <span className="font-medium text-foreground">{key}:</span>{' '}
          <span className="select-all text-foreground">{value}</span>
        </div>
      ))}
    </div>
  )
}

// No method picked: the heading without a dangling dash.

const DOC_PRE = 'select-all whitespace-pre-wrap font-mono text-xs leading-5 text-foreground [overflow-wrap:anywhere]'
// This dialog only: as much of the screen as it can use, one column when two would be too narrow to read.
const DOC_SIZE = 'h-[min(960px,calc(100dvh-48px))] w-[min(1280px,calc(100vw-48px))] max-[1199px]:h-[min(960px,calc(100dvh-32px))] max-[1199px]:w-[calc(100vw-32px)]'
const SUCCESS = 'border-success bg-success text-success-foreground hover:bg-success hover:text-success-foreground'
const COPIED_FEEDBACK_MS = 1500

export function RequestDocDialog(props: { model: RequestDocModel; onClose(): void }): ReactElement {
  const { model } = props
  const [copied, setCopied] = useState<'text' | 'image' | null>(null)
  const [problem, setProblem] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const succeeded = (what: 'text' | 'image'): void => {
    setProblem(null)
    setCopied(what)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(null), COPIED_FEEDBACK_MS)
  }
  const failed = (message: string): void => {
    setCopied(null)
    setProblem(message)
  }
  const copyText = async (): Promise<void> => {
    try {
      await copyTextToClipboard(buildDocText(model))
      succeeded('text')
    } catch (error) {
      failed(error instanceof Error ? error.message : t('doc.nothingCopied'))
    }
  }
  const copyImage = async (): Promise<void> => {
    const blocked = imageClipboardProblem()
    if (blocked) return failed(blocked)
    const dark = document.querySelector('.pg-workbench')?.getAttribute('data-theme') === 'dark'
    try {
      await copyImageToClipboard(renderDocImage(model, dark))
      succeeded('image')
    } catch (error) {
      failed(error instanceof DocTooLongForImage ? t('doc.tooLong') : t('doc.imageRefused'))
    }
  }
  const actions = (
    <>
      <Button size="sm" variant="outline" className={cn('h-8 transition-all', copied === 'image' && SUCCESS)} onClick={() => void copyImage()}>
        {copied === 'image' ? <><Check className="mr-1 h-3.5 w-3.5" />{t('doc.copied')}</> : <><ImageIcon className="mr-1 h-3.5 w-3.5" />{t('doc.copyImage')}</>}
      </Button>
      <Button size="sm" className={cn('h-8 transition-all', copied === 'text' && SUCCESS)} onClick={() => void copyText()}>
        {copied === 'text' ? <><Check className="mr-1 h-3.5 w-3.5" />{t('doc.copied')}</> : <><Copy className="mr-1 h-3.5 w-3.5" />{t('doc.copyText')}</>}
      </Button>
    </>
  )
  return (
    <ClientDialog label={t('doc.title')} sizeClassName={DOC_SIZE} icon={<FileText className="h-4 w-4 text-muted-foreground" aria-hidden="true" />} actions={actions} onClose={props.onClose}>
      {problem && <p role="alert" className="sticky top-0 z-10 -mx-4 -mt-4 border-b border-border bg-popover px-4 py-2 text-xs text-destructive" data-testid="client-doc-copy-problem">{problem}</p>}
      <div className="flex min-w-0 flex-col gap-3" aria-label={t('doc.document')} data-testid="client-request-doc">
        <DocSection title={t('doc.info')}>
          <div className="grid grid-cols-[minmax(0,0.6fr)_minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1.6fr)] gap-x-6 gap-y-2 max-[1199px]:grid-cols-2 max-sm:grid-cols-1">
            <DocGroup label={t('doc.protocol')}><span className="select-all text-sm text-foreground">{model.protocol}</span></DocGroup>
            <DocGroup label={t('doc.package')}><DocValue pieces={namePieces(model.packageLabel === '@' ? '' : model.packageLabel)} /></DocGroup>
            <DocGroup label={t('doc.service')}><DocValue pieces={namePieces(model.serviceShort)} /></DocGroup>
            <DocGroup label={t('doc.method')}><DocValue pieces={namePieces(model.method)} /></DocGroup>
          </div>
        </DocSection>
        <DocSection title="URL">
          <DocUrlRow label={t('doc.template')} value={model.template} />
          {model.template !== model.resolved && <DocUrlRow label={t('doc.resolved')} value={model.resolved} />}
          <DocUrlRow label={t('doc.path')} value={model.path} />
          <DocUrlRow label={t('doc.fullUrl')} value={model.fullUrl} />
        </DocSection>
        <div className="grid grid-cols-2 gap-x-6 border-t border-border pt-3 max-[1199px]:grid-cols-1" data-testid="client-doc-columns">
          <div className="flex min-w-0 flex-col gap-3">
            <DocSection title={t('doc.headers')}>
              {model.headers.length > 0 ? <DocHeaders rows={model.headers.map(({ key, value }) => [key, value])} /> : <DocEmpty>{t('doc.none')}</DocEmpty>}
            </DocSection>
            <DocSection title={t('doc.requestBody')}><pre className={DOC_PRE}>{model.requestBody}</pre></DocSection>
          </div>
          <div className="flex min-w-0 flex-col gap-3 min-[1200px]:border-l min-[1200px]:border-border min-[1200px]:pl-6 max-[1199px]:mt-3 max-[1199px]:border-t max-[1199px]:border-border max-[1199px]:pt-3">
            {model.response ? (
              <DocSection title={`${t('doc.actualResponse')} — ${model.response.title}`}>
                <pre className={DOC_PRE} data-testid="client-doc-response">{model.response.body}</pre>
              </DocSection>
            ) : (
              <DocSection title={t('doc.actualResponse')}><DocEmpty>{t('doc.sendToSee')}</DocEmpty></DocSection>
            )}
          </div>
        </div>
      </div>
    </ClientDialog>
  )
}
