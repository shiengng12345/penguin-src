// What Rust says about the card being built (botCardPreview, asked 250 ms after the last change): the filled card JSON,
// its size against the bot's limit, the variables and every warning. The page never decides on its own whether a card
// may go: a blocking warning locks 预览并发送; a secret-like one asks for an extra tick in 确认发送.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { AlertTriangle, CheckCircle2, Copy } from 'lucide-react'

import { notify } from '../../components/page'
import { getLanguage } from '../../lib/i18n'
import { errorText } from '../../vault/opsApi'
import { b } from '../bots.strings'
import { BotPopup } from '../parts'
import { botCardPreview, type CardDoc, type CardPreview as Preview, type CardWarning } from './cardApi'
import { LarkChat, LarkJsonCard } from './larkView'
import { currentWorkbenchTheme, workbenchThemeFor } from '../../lib/theme'

export const PREVIEW_DEBOUNCE_MS = 250
const DESKTOP = 'desktop' as const // i18n-ignore: a view name
/** Warnings that stop a send (secret_like asks for a tick instead). */
export const BLOCKING: ReadonlySet<CardWarning['code']> = new Set(['invalid', 'missing_vars', 'bad_url', 'keyword_missing', 'too_large', 'unfilled_braces'])
export const blocking = (preview: Preview): boolean => preview.warnings.some((w) => BLOCKING.has(w.code))
export const warningText = (w: CardWarning): string => (getLanguage() === 'zh' ? w.zh : w.en)

/** The inputs a preview was made for: a preview only counts while they are still the card's. */
export const previewKey = (doc: CardDoc, values: Record<string, string>, botId: string): string => JSON.stringify([doc, values, botId])

export interface PreviewState { preview: Preview | null; key: string | null; error: string | null }

/** Rust's preview of the card, asked again 250 ms after each change; an answer for older inputs is dropped. */
export function useCardPreview(doc: CardDoc | null, values: Record<string, string>, botId: string): PreviewState {
  const [state, setState] = useState<PreviewState>({ preview: null, key: null, error: null })
  const key = doc ? previewKey(doc, values, botId) : null
  const latest = useRef(key)
  latest.current = key
  useEffect(() => {
    if (!doc || key === null) return
    const timer = setTimeout(() => {
      botCardPreview(doc, values, botId).then(
        (preview) => { if (latest.current === key) setState({ preview: preview ?? null, key, error: null }) },
        (error: unknown) => { if (latest.current === key) setState({ preview: null, key, error: errorText(error) }) },
      )
    }, PREVIEW_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [key]) // eslint-disable-line react-hooks/exhaustive-deps
  return state
}

const kb = (bytes: number): string => (bytes / 1000).toFixed(1)

/** 大小 3.3 KB / 30 KB and what Rust warns of, under the canvas. */
export function CardChecks(props: { state: PreviewState; fresh: boolean }): ReactElement {
  const { preview, error } = props.state
  if (error) return <div className="pg-cb-checks" data-testid="card-checks"><span className="bad"><AlertTriangle aria-hidden="true" />{error}</span></div>
  if (!preview) return <div className="pg-cb-checks" data-testid="card-checks"><span className="muted">{b('card.checking')}</span></div>
  const share = Math.min(1, preview.bytes / preview.limit)
  return (
    <div className="pg-cb-checks" data-testid="card-checks" data-stale={props.fresh ? undefined : ''}>
      <span className="size" data-testid="card-size">
        {b('card.size', { kb: kb(preview.bytes), limit: preview.limit / 1000 })}
        <i className="meter" role="meter" aria-label={b('card.size_label')} aria-valuemin={0} aria-valuemax={preview.limit} aria-valuenow={preview.bytes}><i style={{ width: `${share * 100}%` }} data-over={share >= 1 ? '' : undefined} /></i>
      </span>
      {preview.warnings.length === 0
        ? <span className="ok"><CheckCircle2 aria-hidden="true" />{preview.variables.length ? b('card.all_vars', { n: preview.variables.length }) : b('card.all_ok')}</span>
        : preview.warnings.map((w, index) => (
          <span key={index} className={BLOCKING.has(w.code) ? 'bad' : 'warn'} data-code={w.code} data-testid="card-warning"><AlertTriangle aria-hidden="true" />{warningText(w)}</span>
        ))}
    </div>
  )
}

/** The card as the group sees it, from Rust's compiled JSON. */
export function CardPreview(props: { card: Record<string, unknown>; botName: string; wide?: boolean; testId?: string }): ReactElement {
  return (
    <LarkChat botName={props.botName} device={DESKTOP} dark={workbenchThemeFor(currentWorkbenchTheme()) === 'dark'} wide={props.wide ?? true} testId={props.testId ?? 'card-preview'}>
      <LarkJsonCard card={props.card} />
    </LarkChat>
  )
}

/** 查看生成的 JSON: what Penguin sends to Lark, copyable. */
export function CardJsonDialog(props: { card: Record<string, unknown>; onClose(): void }): ReactElement {
  const text = JSON.stringify(props.card, null, 2)
  const copy = (): void => {
    navigator.clipboard?.writeText(text).then(() => notify('success', b('card.json_copied')), (error: unknown) => notify('error', errorText(error)))
  }
  return (
    <BotPopup title={b('card.json_title')} onClose={props.onClose} testId="card-json" wide>
      <p className="pg-bot-small">{b('card.json_lead')}</p>
      <pre className="pg-cb-json" data-testid="card-json-text">{text}</pre>
      <div className="pg-bot-pop-foot">
        <span className="sp" />
        <button type="button" className="pg-bot-b inline-flex items-center gap-1.5" onClick={copy} data-testid="card-json-copy"><Copy className="h-3.5 w-3.5" aria-hidden="true" />{b('card.json_copy')}</button>
      </div>
    </BotPopup>
  )
}
