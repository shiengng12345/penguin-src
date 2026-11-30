import { useEffect, useSyncExternalStore, type ReactElement } from 'react'

import { ConfirmDialog } from './ConfirmDialog'
import { DANGER_BUTTON, TEXT_BUTTON } from './controls'
import { t } from '../../lib/i18n'

// Leaving a page with unsaved changes asks first. The shell consults this before it switches modules, and a
// module's own router before it follows a route change. The question is the workbench's own dialog: the
// engine's `window.confirm` is unreliable inside the desktop webview.

type Guard = () => boolean | Promise<boolean>
const guards = new Set<Guard>()

/** Asked once, however many pages are dirty: every guard asks the same question. */
export async function navigationAllowed(): Promise<boolean> {
  const [first] = guards
  return first === undefined || first()
}

/** A dirty page's guard, until the returned function removes it. Others stay. */
export function addNavigationGuard(check: Guard): () => void {
  guards.add(check)
  return () => { guards.delete(check) }
}

// The one open question, if any: its answer settles every caller waiting on it.
let asking: { settle(leave: boolean): void; promise: Promise<boolean> } | null = null
const listeners = new Set<() => void>()
const publish = (): void => { for (const listener of listeners) listener() }

/** Ask "leave without saving?" in the workbench's dialog; a second ask while one is open shares its answer. */
export function askToDiscard(): Promise<boolean> {
  if (asking) return asking.promise
  let settle: (leave: boolean) => void = () => undefined
  const promise = new Promise<boolean>((resolve) => { settle = resolve })
  asking = { promise, settle: (leave) => { asking = null; publish(); settle(leave) } }
  publish()
  return promise
}

/** Mounted once, inside the workbench: the dialog `askToDiscard` opens. */
export function UnsavedChangesDialog(): ReactElement | null {
  const open = useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => asking !== null, () => false)
  if (!open) return null
  const answer = (leave: boolean): void => asking?.settle(leave)
  return (
    <ConfirmDialog
      title={t('kit.unsavedTitle')}
      onClose={() => answer(false)}
      footer={(
        <>
          <button type="button" className={TEXT_BUTTON} data-testid="unsaved-stay" onClick={() => answer(false)}>{t('kit.unsavedStay')}</button>
          <button type="button" className={DANGER_BUTTON} data-testid="unsaved-leave" onClick={() => answer(true)}>{t('kit.unsavedLeave')}</button>
        </>
      )}
    >
      <p data-testid="unsaved-dialog">{t('kit.unsaved')}</p>
    </ConfirmDialog>
  )
}

/** While `dirty`: closing or reloading the page asks first; moving inside the app does not. */
export function useLeavePagePrompt(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) return
    const unload = (event: BeforeUnloadEvent): void => { event.preventDefault() }
    window.addEventListener('beforeunload', unload)
    return () => window.removeEventListener('beforeunload', unload)
  }, [dirty])
}

/** While `dirty`: leaving (a route or module change, or closing the window) asks first. */
export function useUnsavedPrompt(dirty: boolean): void {
  useLeavePagePrompt(dirty)
  useEffect(() => {
    if (!dirty) return
    return addNavigationGuard(askToDiscard)
  }, [dirty])
}
