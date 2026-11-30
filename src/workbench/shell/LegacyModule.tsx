import type { ReactElement, ReactNode } from 'react'

import { useAppStore } from '@/lib/store'

// A Penguin module that is not a workbench page (yet) inside the workbench frame: it carries Penguin's own theme
// (its `data-theme` matches index.css's palettes) and legacy.css puts back everything it would otherwise inherit
// from the workbench, so its inside looks exactly as it did. The workbench's scoped rules, tooltips, button focus
// and link guard all stop at `.penguin-legacy`.

// The frame's lang follows the workbench language; a legacy module keeps the document's, as it always had.
const documentLanguage = (): string => document.documentElement.lang

/** One module, filling the content area. */
export function LegacyModule(props: { module: string; children: ReactNode }): ReactElement {
  const theme = useAppStore((state) => state.theme)
  return (
    <div className="penguin-legacy relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden" data-theme={theme} lang={documentLanguage()} data-legacy-module={props.module} data-testid="legacy-module">
      {props.children}
    </div>
  )
}

/** Penguin's own dialogs, toasts and notices: no box of their own (they are fixed-position), the same legacy look. */
export function LegacyLayer(props: { children: ReactNode }): ReactElement {
  const theme = useAppStore((state) => state.theme)
  return <div className="penguin-legacy contents" data-theme={theme} lang={documentLanguage()} data-testid="legacy-layer">{props.children}</div>
}
