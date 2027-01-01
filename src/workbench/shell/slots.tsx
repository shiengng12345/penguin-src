// The frame's slots: places in the left side and the status bar that the module shown fills (Ops' sites list, its
// tools, its facts). The frame owns the elements, a module portals into them; the module keeps its own state.
import { createContext, useContext, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

import type { AppLayout } from '@/lib/theme'

export type ShellSlotName = 'sites' | 'tools' | 'statusStart' | 'statusEnd'

/** The slots' elements, and the layout they sit in (a module draws its tools differently beside Avren's sidebar). */
export type ShellSlotTargets = Record<ShellSlotName, HTMLElement | null> & { layout?: AppLayout }

const Slots = createContext<ShellSlotTargets | null>(null)

export const ShellSlotsProvider = Slots.Provider

/** Inside the frame (which draws the one status bar, the network and 快捷键)? */
export const useInShell = (): boolean => useContext(Slots) !== null

/** The frame's layout; outside a frame, the default (2 · Tako). */
export const useShellLayout = (): AppLayout => useContext(Slots)?.layout ?? 'tako'

/**
 * `children` drawn in the frame's slot `name`. A module kept mounted while another shows passes `active={false}`, and
 * then nothing is drawn (the slot belongs to the module on screen). Without a frame (a unit test, a harness), the
 * children stay where they are.
 */
export function ShellSlot(props: { name: ShellSlotName; active?: boolean; children: ReactNode }): ReactElement | null {
  const slots = useContext(Slots)
  if (props.active === false) return null
  if (!slots) return <>{props.children}</>
  const target = slots[props.name]
  return target ? createPortal(props.children, target) : null
}
