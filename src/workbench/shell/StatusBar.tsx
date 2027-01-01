// The one status bar under every module (ui-premium/RULES.md): 28 high, quiet words. The module shown fills its start
// (where you are, how it is reached) and end (counts, hints) through the frame's slots; then the network and 快捷键.
import type { ReactElement } from 'react'
import { Keyboard } from 'lucide-react'

import { NetworkPill } from '../ai/NetworkPopup'
import { t } from '../lib/i18n'

export function StatusBar(props: { onOpenShortcuts(): void; startRef(el: HTMLElement | null): void; endRef(el: HTMLElement | null): void }): ReactElement {
  return (
    <footer data-testid="shell-status-bar" aria-label={t('shell.statusBar')}
      className="flex h-[var(--pg-foot-h)] min-w-0 shrink-0 items-center gap-3.5 overflow-hidden whitespace-nowrap border-t border-solid border-border bg-[var(--pg-main)] px-4 text-[12px] text-muted-foreground">
      <div ref={props.startRef} className="flex min-w-0 shrink items-center gap-3.5 overflow-hidden empty:hidden" data-testid="status-start" />
      {/* The end gives way first: a page's facts shrink before the place they belong to (S6). */}
      <div ref={props.endRef} className="flex min-w-0 shrink-[50] items-center gap-3.5 overflow-hidden empty:hidden" data-testid="status-end" />
      <span className="min-w-2 flex-1" />
      <NetworkPill />
      <button type="button" onClick={props.onOpenShortcuts} data-testid="status-shortcuts" title={t('shell.shortcuts')}
        className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-tip px-1.5 text-[12px] text-muted-foreground transition-colors hover:bg-[var(--pg-hover)] hover:text-foreground">
        <Keyboard aria-hidden="true" className="h-3.5 w-3.5 text-[var(--pg-ink-3)]" />{t('shell.shortcuts')}<kbd className="font-mono text-[10.5px] text-[var(--pg-ink-3)]">⌘/</kbd>
      </button>
    </footer>
  )
}
