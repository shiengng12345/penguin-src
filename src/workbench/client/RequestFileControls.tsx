// The request file's two ends on the page, and the offer to install a request's exact package version when it is
// not installed. The install goes through the page's own installer path.
import { Upload } from 'lucide-react'
import { useState, type ChangeEvent, type ReactElement } from 'react'

import { TEXT_BUTTON } from '../components/page'
import type { ClientRequestDefinition } from './clientApi'
import { t } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { ClientDialog } from './ClientChrome'
import type { ClientInstallOutcome } from './ClientPackageInstaller'
import { REQUEST_FILE_MAX_BYTES, readRequestFile, requestFileName, requestFileText, type MissingPackage, type RequestFileRead } from './clientRequestFile'

const REVOKE_AFTER_MS = 30_000

export function downloadRequestFile(definition: ClientRequestDefinition, name: string): void {
  const url = URL.createObjectURL(new Blob([requestFileText(definition, name)], { type: 'application/json' }))
  const link = document.createElement('a')
  link.href = url
  link.download = requestFileName(name)
  link.click()
  window.setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS)
}

function refusal(read: Extract<RequestFileRead, { ok: false }>): string {
  switch (read.reason) {
    case 'tooLarge': return t('requestFile.tooLarge', { kib: REQUEST_FILE_MAX_BYTES / 1024 })
    case 'notJson': return t('requestFile.notJson')
    case 'notRequestFile': return t('requestFile.notRequestFile')
    case 'invalid': return t('requestFile.invalid', { field: read.field ?? '' })
  }
}

/** Open a request file: checked as untrusted input before anything of it is used. */
export function RequestFileInput(props: { onOpen(name: string, definition: ClientRequestDefinition): void; onRefused(message: string): void }): ReactElement {
  const choose = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    // The size first: a large file is never read into the page.
    const read = file.size > REQUEST_FILE_MAX_BYTES ? ({ ok: false, reason: 'tooLarge' } as const) : readRequestFile(await file.text())
    if (read.ok) props.onOpen(read.name, read.definition)
    else props.onRefused(refusal(read))
  }
  return (
    <label className={cn(TEXT_BUTTON, 'cursor-pointer self-start')}>
      <Upload aria-hidden="true" />{t('requestFile.open')}
      <input type="file" accept=".json,application/json" className="sr-only" aria-label={t('requestFile.open')} onChange={(event) => void choose(event)} />
    </label>
  )
}

/** One button installs exactly the version the request names; never another. */
export function MissingPackageOffer(props: { offer: MissingPackage; onInstall(): Promise<ClientInstallOutcome>; onClose(): void }): ReactElement {
  const { offer } = props
  const spec = `${offer.name}@${offer.version}`
  const [state, setState] = useState<{ busy: boolean; message: string | null }>({ busy: false, message: null })
  const install = async (): Promise<void> => {
    setState({ busy: true, message: null })
    const outcome = await props.onInstall()
    if (outcome.ok) props.onClose()
    else setState({ busy: false, message: outcome.message })
  }
  return (
    <ClientDialog label={t('requestFile.missingTitle')} onClose={props.onClose}>
      <div className="flex flex-col gap-3 p-4 text-sm">
        <p>{t('requestFile.missing', { spec })}</p>
        {offer.switchFrom && <p>{t('requestFile.switches', { from: offer.switchFrom.version, to: offer.version })}</p>}
        <button type="button" className={`${TEXT_BUTTON} self-start`} disabled={state.busy} onClick={() => void install()}>{t('requestFile.install', { spec })}</button>
        {state.message && <p role="alert" className="text-destructive">{state.message}</p>}
      </div>
    </ClientDialog>
  )
}
