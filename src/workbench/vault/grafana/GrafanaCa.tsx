// The company certificate Penguin trusts for Grafana (a Grafana behind a certificate the company signed itself). Its
// name, issuer and SHA-256 are shown for the owner to compare; it is set by reading the chain the address presents
// (the owner picks the root, or the last one when the root is not sent, and confirms), by importing a PEM file or
// text, and removed after a question. Used in Ops › Grafana's connection and in Settings › 连接与凭据.
// Motion (../motion.ts), as the connection above it: the chain to confirm and the import form open, the button
// pressed carries a moving light and shakes when it did not go through, and the mark settles once it is trusted.
// Each entrance comes off once it has played.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { ShieldCheck } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, Field, INPUT, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, StatusPill, TEXT_BUTTON, Tile, notify } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { useEntrance, useLeave, useSettle } from '../motion'
import { errorText, grafanaCa, grafanaCaRead, setGrafanaCa, type CertInfo } from '../opsApi'
import { o } from '../ops.strings'
import { Leaving } from '../parts'

type Mode = { kind: 'idle' } | { kind: 'reading' } | { kind: 'chain'; chain: CertInfo[]; pick: number } | { kind: 'import'; pem: string }

/** The certificate to offer first: the root (self-signed) one, else the last one the address sent. */
export const rootOf = (chain: readonly CertInfo[]): number => { const at = chain.findIndex((c) => c.selfSigned); return at >= 0 ? at : chain.length - 1 }

function CertRows(props: { cert: CertInfo; testId: string; /** How it comes in. */ enter?: string }): ReactElement {
  const { cert } = props
  return (
    <div className={props.enter} data-testid={props.testId}>
      <Field label={o('grafana.ca.subject')} value={cert.subject} empty="" copyLabel={o('creds.copy', { what: o('grafana.ca.subject') })} />
      <Field label={o('grafana.ca.issuer')} value={cert.issuer} empty="" copyLabel={o('creds.copy', { what: o('grafana.ca.issuer') })} />
      <Field label={o('grafana.ca.sha')} value={cert.sha256} empty="" copyLabel={o('creds.copy', { what: o('grafana.ca.sha') })} />
    </div>
  )
}

export function GrafanaCa(props: { url: string | null; focus?: boolean }): ReactElement {
  const [trusted, setTrusted] = useState<CertInfo[] | null | undefined>(undefined)
  const [mode, setMode] = useState<Mode>({ kind: 'idle' })
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const head = useRef<HTMLHeadingElement>(null)
  useEffect(() => { grafanaCa().then((found) => setTrusted(found ?? null), () => setTrusted(null)) }, [])
  // Sent here because the certificate is why Grafana cannot be reached: brought into view.
  useEffect(() => { if (props.focus) { head.current?.scrollIntoView?.({ block: 'center' }); head.current?.focus() } }, [props.focus])

  // Reading the chain, and trusting / saving / removing: the button pressed carries a moving light and shakes when
  // it did not go through; when it did, what it brings is the answer and the card's mark settles.
  const [saving, setSaving] = useState(false)
  const readLook = useSettle(mode.kind === 'reading', error !== null)
  const saveLook = useSettle(saving, error !== null)
  const pressed = (look: string): string | false => look !== 'pg-done' && look
  // The chain to confirm and the import form open; back from them, the whole of what stands there swaps in where they
  // were. Read for the first time, the trusted certificate comes in by itself.
  const moved = useEntrance(mode.kind === 'chain' || mode.kind === 'import')
  const firstRead = useEntrance(trusted === undefined)
  const errorIn = useEntrance(error) ? 'pg-message-in' : undefined
  // The question before removing fades out as it closes.
  const { shown: asking, leaving: askLeaving } = useLeave(removing)
  const save = (pem: string | null): void => {
    setError(null)
    setSaving(true)
    setGrafanaCa(pem).then((saved) => {
      setTrusted(saved ?? null)
      setMode({ kind: 'idle' })
      notify('success', o(pem === null ? 'grafana.ca.removed' : 'grafana.ca.saved'))
    }, (failure: unknown) => setError(errorText(failure))).finally(() => setSaving(false))
  }
  const read = (): void => {
    setError(null)
    setMode({ kind: 'reading' })
    grafanaCaRead(props.url).then((chain) => setMode(chain.length > 0 ? { kind: 'chain', chain, pick: rootOf(chain) } : { kind: 'idle' }), (failure: unknown) => { setMode({ kind: 'idle' }); setError(errorText(failure)) })
  }
  const pickFile = (file: File | undefined): void => {
    if (!file) return
    void file.text().then((pem) => setMode({ kind: 'import', pem }), (failure: unknown) => setError(errorText(failure)))
  }

  return (
    <div className="px-4 py-3" data-testid="grafana-ca">
      <div className="flex items-start gap-[11px]">
        <Tile icon={<ShieldCheck />} tone="warn" className={saveLook === 'pg-done' ? 'pg-done' : undefined} />
        <div className="min-w-0 flex-1">
          <h3 ref={head} tabIndex={-1} className="text-[14.5px] font-semibold leading-5 outline-none">{o('grafana.ca.title')}</h3>
          <p className="mt-px text-xs text-muted-foreground">{o('grafana.ca.why')}</p>
        </div>
        {trusted === null && mode.kind === 'idle' && <StatusPill tone={props.focus ? 'bad' : 'neutral'} dot>{o('grafana.ca.none')}</StatusPill>}
      </div>
      {props.focus && <p role="note" className="mt-2 text-xs text-destructive" data-testid="grafana-ca-untrusted">{o('grafana.ca.untrusted')}</p>}
      <div className="mt-2 border-t border-[var(--pg-ly-line-soft)] pt-2">
        {mode.kind === 'chain' ? (
          <div key="chain" className={cn(moved && 'pg-ly-open', 'flex flex-col gap-2')} data-testid="grafana-ca-chain">
            <p className="text-xs text-muted-foreground">{mode.chain.some((c) => c.selfSigned) ? o('grafana.ca.pick', { n: mode.chain.length }) : o('grafana.ca.no_root')}</p>
            <div role="radiogroup" aria-label={o('grafana.ca.title')} className="flex flex-col gap-1.5">
              {mode.chain.map((cert, i) => (
                <button key={cert.sha256} type="button" role="radio" aria-checked={mode.pick === i} onClick={() => setMode({ ...mode, pick: i })} data-testid="grafana-ca-option"
                  className={cn('rounded-control border px-2.5 py-1.5 text-left', mode.pick === i ? 'border-primary bg-[var(--pg-ly-accent-soft)]' : 'border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] hover:border-muted-foreground/50')}>
                  <span className="flex items-center gap-2 text-[13px] font-semibold"><span className="min-w-0 flex-1 break-all">{cert.subject}</span>{cert.selfSigned && <StatusPill tone="ok">{o('grafana.ca.root')}</StatusPill>}</span>
                  <span className="block break-all text-xs text-muted-foreground">{o('grafana.ca.issuer')}：{cert.issuer}</span>
                  <span className="block break-all font-mono text-[11px] text-muted-foreground">{cert.sha256}</span>
                </button>
              ))}
            </div>
            <div className="flex justify-end gap-2">
              <button type="button" className={ROW_BUTTON} onClick={() => setMode({ kind: 'idle' })}>{o('common.cancel')}</button>
              <button type="button" className={cn(ROW_PRIMARY_BUTTON, pressed(saveLook))} disabled={saving} onClick={() => save(mode.chain[mode.pick]!.pem)} data-testid="grafana-ca-trust">{o('grafana.ca.trust')}</button>
            </div>
          </div>
        ) : mode.kind === 'import' ? (
          <form className={cn(moved && 'pg-ly-open', 'flex flex-col gap-2')} onSubmit={(event) => { event.preventDefault(); save(mode.pem.trim()) }} data-testid="grafana-ca-import">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">{o('grafana.ca.pem')}
              <textarea className={cn(INPUT, 'h-28 resize-y bg-card py-1.5 font-mono text-[11.5px]')} spellCheck={false} value={mode.pem} onChange={(event) => setMode({ kind: 'import', pem: event.target.value })} data-testid="grafana-ca-pem" />
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <label className={cn(ROW_BUTTON, 'cursor-pointer')}>{o('grafana.ca.file')}<input type="file" accept=".pem,.crt,.cer" className="sr-only" onChange={(event) => pickFile(event.target.files?.[0])} /></label>
              <span className="flex-1" />
              <button type="button" className={ROW_BUTTON} onClick={() => setMode({ kind: 'idle' })}>{o('common.cancel')}</button>
              <button type="submit" className={cn(ROW_PRIMARY_BUTTON, pressed(saveLook))} disabled={saving || mode.pem.trim() === ''} data-testid="grafana-ca-save">{o('grafana.ca.save')}</button>
            </div>
          </form>
        ) : (
          // Its key only tells it from the chain above (both are a block in the same place).
          <div key="idle" className={moved ? 'pg-swap-in' : undefined}>
            {trusted === undefined ? <p className="pg-ops-wait py-1 text-xs text-muted-foreground">{o('common.loading')}</p>
              : trusted && trusted.map((cert) => <CertRows key={cert.sha256} cert={cert} testId="grafana-ca-trusted" enter={firstRead && !moved ? 'pg-swap-in' : undefined} />)}
            {!props.url && <p className="py-1 text-xs text-muted-foreground">{o('grafana.ca.need_address')}</p>}
            <div className="mt-1 flex flex-wrap items-center gap-2">
              <button type="button" className={cn(ROW_BUTTON, pressed(readLook))} disabled={!props.url || mode.kind === 'reading'} onClick={read} data-testid="grafana-ca-read">{mode.kind === 'reading' ? o('common.loading') : o('grafana.ca.read')}</button>
              <button type="button" className={ROW_BUTTON} onClick={() => setMode({ kind: 'import', pem: '' })} data-testid="grafana-ca-import-open">{o('grafana.ca.import')}</button>
              <span className="flex-1" />
              {/* Not disabled while it saves: it only asks, and it is where the question gives the focus back. */}
              {trusted && <button type="button" className={cn(ROW_DANGER_BUTTON, pressed(saveLook))} onClick={() => setRemoving(true)} data-testid="grafana-ca-remove">{o('grafana.ca.remove')}</button>}
            </div>
          </div>
        )}
        {error !== null && <p role="alert" className={cn(errorIn, 'mt-1.5 text-xs text-destructive')} data-testid="grafana-ca-error">{error}</p>}
      </div>
      {asking && (
        <Leaving leaving={askLeaving}>
          <ConfirmDialog title={o('grafana.ca.remove_title')} onClose={() => setRemoving(false)}
            footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setRemoving(false)}>{o('common.cancel')}</button><button type="button" className={DANGER_BUTTON} onClick={() => { setRemoving(false); save(null) }} data-testid="grafana-ca-remove-confirm">{o('grafana.ca.remove')}</button></>}>
            <p>{o('grafana.ca.remove_warning')}</p>
          </ConfirmDialog>
        </Leaving>
      )}
    </div>
  )
}
