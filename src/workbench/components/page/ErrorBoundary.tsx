import { Component, useState, type ErrorInfo, type ReactElement, type ReactNode } from 'react'

import { recordErrorLog } from '@/lib/penguin-db'
import { emitErrorLogChanged } from '@/lib/error-log-events'
import { buildVersion, crashDetails, crashErrorClass, crashId, crashRoute, isImportFailure } from '../../lib/crash'
import { copyTextToClipboard } from '../../lib/clipboard'
import { currentWorkbenchTheme } from '../../lib/theme'
import { t } from '../../lib/i18n'
import { PRIMARY_BUTTON, TEXT_BUTTON } from './controls'

interface Failure { id: string; errorClass: string; importFailed: boolean }

/** The one Reload: the person's own click. */
export function PageReloadButton(): ReactElement {
  return <button type="button" data-testid="page-reload" className={PRIMARY_BUTTON} onClick={() => window.location.reload()}>{t('common.reload')}</button>
}

function CrashPage(props: { failure: Failure; fullPage: boolean; onRetry(): void }): ReactElement {
  const { id, errorClass, importFailed } = props.failure
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle')
  const version = buildVersion()
  const copyDetails = (): void => {
    void copyTextToClipboard(crashDetails({ id, version, route: crashRoute(window.location), errorClass })).then(() => setCopy('copied'), () => setCopy('failed'))
  }
  return (
    <div role="alert" data-testid="crash-page" data-theme={props.fullPage ? currentWorkbenchTheme() : undefined} className={props.fullPage ? 'pg-workbench flex min-h-screen w-full items-center justify-center p-4' : 'flex min-h-0 flex-1 items-center justify-center bg-background p-4 text-foreground'}>
      <div className="flex w-full max-w-[480px] flex-col gap-3 rounded-card border border-solid border-border bg-card p-5 text-sm">
        <h2 className="text-base font-semibold">{importFailed ? t('version.ready') : t('crash.title')}</h2>
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
          <dt>{t('crash.id')}</dt><dd className="font-mono" data-testid="crash-id">{id}</dd>
          <dt>{t('crash.version')}</dt><dd className="font-mono" data-testid="crash-version">{version}</dd>
        </dl>
        {copy === 'failed' && <p className="text-[13px] text-destructive">{t('page.noClipboard')}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <button type="button" className={TEXT_BUTTON} onClick={copyDetails}>{copy === 'copied' ? t('common.copied') : t('crash.copy')}</button>
          {/* A failed import stays failed until the page holds the new build. */}
          {!importFailed && <button type="button" className={TEXT_BUTTON} onClick={props.onRetry}>{t('common.retry')}</button>}
          <PageReloadButton />
        </div>
      </div>
    </div>
  )
}

/** No white page: a crash below shows this; Retry renders the children afresh. `fullPage` when nothing of the workbench is around it. */
export class ErrorBoundary extends Component<{ children: ReactNode; fullPage?: boolean }, { failure: Failure | null }> {
  state: { failure: Failure | null } = { failure: null }

  static getDerivedStateFromError(error: unknown): { failure: Failure } {
    return { failure: { id: crashId(), errorClass: crashErrorClass(error), importFailed: isImportFailure(error) } }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    // Into Penguin's error log, like every other crash: the class and the stack, never the page's data.
    const details = JSON.stringify({ componentStack: info.componentStack ?? null, stack: error instanceof Error ? error.stack ?? null : null })
    void recordErrorLog({ source: 'fe', severity: 'error', scope: 'workbench.errorBoundary', message: crashErrorClass(error), details })
      .then(() => emitErrorLogChanged(), () => undefined)
  }

  retry = (): void => this.setState({ failure: null })

  render(): ReactNode {
    if (this.state.failure === null) return this.props.children
    return <CrashPage failure={this.state.failure} fullPage={this.props.fullPage === true} onRetry={this.retry} />
  }
}
