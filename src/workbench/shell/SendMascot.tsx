import type { ReactElement } from 'react'
import { Send } from 'lucide-react'

import { cn } from '../features/workbench/cn'

/** The Send button's mark: a line icon (the penguin is only the app icon and one empty state, ui-premium/RULES.md). */
export function SendMascot(props: { className?: string; busy?: boolean }): ReactElement | null {
  return <Send aria-hidden="true" data-testid="send-mascot" className={cn(props.busy && 'animate-bounce motion-reduce:animate-none', props.className)} />
}
