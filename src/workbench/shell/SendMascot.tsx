import type { ReactElement } from 'react'

import { ThemedMascotImg } from '@/components/common/ThemedMascotImg'
import { cn } from '../features/workbench/cn'

/** Penguin's old Send button mascot. */
export function SendMascot(props: { className?: string; busy?: boolean }): ReactElement | null {
  return <ThemedMascotImg base="/mascot/penguin/send.png" alt="" draggable={false} data-testid="send-mascot" className={cn('w-auto', props.busy && 'animate-bounce motion-reduce:animate-none', props.className)} />
}
