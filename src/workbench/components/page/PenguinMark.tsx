import type { ReactElement } from 'react'

import { cn } from '../../features/workbench/cn'

/** The Penguin mark, flat in the theme's accent: the rail shows it at the top. */
export function PenguinMark(props: { className?: string }): ReactElement {
  return (
    <svg viewBox="0 0 64 64" className={cn('h-6 w-6 shrink-0', props.className)} aria-hidden="true" focusable="false" data-testid="penguin-mark">
      <rect width="64" height="64" rx="16" fill="var(--color-primary)" />
      <path fillRule="evenodd" d="M21 16h14.5a11.5 11.5 0 0 1 0 23H28v9h-7zm7 7v9h7.5a4.5 4.5 0 0 0 0-9z" fill="var(--color-primary-foreground)" />
    </svg>
  )
}
