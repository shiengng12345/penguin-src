// One small mark per Argo CD state, drawn for Penguin (not Argo CD's own icons). Health marks are filled, sync
// marks are outlined, so the two never read as the same thing.
import type { ReactElement } from 'react'

import { cn } from '../features/workbench/cn'

// Argo CD's own state names (wire values). i18n-ignore
export const HEALTH_STATES = ['Degraded', 'Progressing', 'Missing', 'Suspended', 'Unknown', 'Healthy'] as const
// i18n-ignore
export const SYNC_STATES = ['OutOfSync', 'Synced'] as const

const TONE: Record<string, string> = {
  Healthy: 'text-success', Progressing: 'text-sky-500', Degraded: 'text-destructive', Suspended: 'text-violet-400',
  Missing: 'text-warning', Unknown: 'text-muted-foreground', Synced: 'text-success', OutOfSync: 'text-warning',
}

export function ArgoStateIcon(props: { state: string; label?: string; className?: string }): ReactElement {
  const { state } = props
  const inner = 'var(--color-card)'
  const mark = state === 'Healthy' ? <><circle cx="8" cy="8" r="6" fill="currentColor" /><path d="M5 8.2l2 2 4-4.2" stroke={inner} strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></>
    : state === 'Progressing' ? <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="2" fill="none" strokeDasharray="24 10" strokeLinecap="round" />
      : state === 'Degraded' ? <><circle cx="8" cy="8" r="6" fill="currentColor" /><path d="M8 4.6v4.2M8 11.2v.2" stroke={inner} strokeWidth="1.8" strokeLinecap="round" /></>
        : state === 'Suspended' ? <><circle cx="8" cy="8" r="6" fill="currentColor" /><path d="M6.4 5.6v4.8M9.6 5.6v4.8" stroke={inner} strokeWidth="1.6" strokeLinecap="round" /></>
          : state === 'Missing' ? <circle cx="8" cy="8" r="5.3" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2.4 2.2" fill="none" />
            : state === 'Synced' ? <><circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" fill="none" /><path d="M5.3 8.2l1.8 1.8 3.6-3.8" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></>
              : state === 'OutOfSync' ? <><circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.6" fill="none" /><path d="M8 10.8V5.4M5.6 7.6L8 5.2l2.4 2.4" stroke="currentColor" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" /></>
                : <><circle cx="8" cy="8" r="6" fill="currentColor" /><path d="M6.3 6.4a1.8 1.8 0 113 1.3c-.7.4-1.3.8-1.3 1.6M8 11.3v.1" stroke={inner} strokeWidth="1.5" fill="none" strokeLinecap="round" /></>
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" className={cn('shrink-0', TONE[state] ?? TONE.Unknown, props.className)}
      role={props.label ? 'img' : undefined} aria-label={props.label} aria-hidden={props.label ? undefined : true} data-state={state}>{mark}</svg>
  )
}
