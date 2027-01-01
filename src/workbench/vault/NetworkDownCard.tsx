// What an Ops module shows instead of its page while the network check finds its own address down: centred, flat, no
// mascot (an error is not an empty page): what cannot be reached and why, 再试一次 (check now), 复制诊断, and 仍然打开
// for when the check is wrong. It goes by itself once the address answers; everything else in Penguin keeps working.
import { useState, type ReactElement } from 'react'

import { RotateCw } from 'lucide-react'

import { cn } from '../features/workbench/cn'
import { PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { copyTextToClipboard } from '../lib/clipboard'
import { a, useAiLanguage } from '../ai/ai.strings'
import { networkDiagnostics, type NetCheck } from '../ai/aiApi'
import { moduleName, placeText, reasonText, recheckNetwork } from '../ai/network'
import { useSettle } from './motion'
import { ErrorBlock } from './parts'

export function NetworkDownCard(props: { check: NetCheck; onOpenAnyway(): void }): ReactElement {
  useAiLanguage()
  const { check } = props
  const [doing, setDoing] = useState<'retry' | 'copy' | null>(null)
  const [failed, setFailed] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const retryMotion = useSettle(doing === 'retry', failed)
  const run = async (what: 'retry' | 'copy', action: () => Promise<void>): Promise<void> => {
    setDoing(what); setFailed(false); setNote(null)
    try { await action() } catch (error) { setFailed(true); setNote(error instanceof Error ? error.message : String(error)) } finally { setDoing(null) }
  }
  const title = a(check.site ? 'net.card_title' : 'net.card_title_shared', { module: moduleName(check.module), place: placeText(check) })
  return (
    <main className="flex min-h-0 min-w-0 flex-1 overflow-y-auto p-6 max-md:p-4" data-testid="network-down-card" data-module={check.module}>
      <ErrorBlock title={title} titleId="network-down-title" className="pg-sheet-in">
        <p className="text-[13px] leading-[1.5] text-muted-foreground">{a('net.card_lead', { reason: check.reason ? reasonText(check.reason) : a('net.no_answer') })}</p>
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <button type="button" className={cn(PRIMARY_BUTTON, retryMotion)} disabled={doing !== null} data-testid="network-card-retry"
            onClick={() => void run('retry', async () => { await recheckNetwork() })}><RotateCw aria-hidden="true" />{doing === 'retry' ? a('net.checking_now') : a('net.card_retry')}</button>
          <button type="button" className={TEXT_BUTTON} disabled={doing !== null} data-testid="network-card-copy"
            onClick={() => void run('copy', async () => { await copyTextToClipboard(await networkDiagnostics()); setNote(a('net.copied')) })}>{a('net.copy')}</button>
        </div>
        <button type="button" className="mt-3 text-[13px] font-medium text-foreground underline underline-offset-2" onClick={props.onOpenAnyway} data-testid="network-card-open-anyway">{a('net.card_open_anyway')}</button>
        {note && <p role="status" className="pg-message-in mt-2 text-[12.5px] text-muted-foreground">{note}</p>}
      </ErrorBlock>
    </main>
  )
}
