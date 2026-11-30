import { useEffect, useState, type RefObject } from 'react'

// A modal's keyboard focus: Tab and
// Shift+Tab stay inside the dialog, and closing it gives focus back to what
// had it before (the button or shortcut that opened it).

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** The next index when Tab (or Shift+Tab) leaves `index` among `count` stops; wraps. */
export function nextFocusIndex(count: number, index: number, backwards: boolean): number {
  if (count <= 0) return -1
  if (index < 0) return backwards ? count - 1 : 0
  return (index + (backwards ? count - 1 : 1)) % count
}

export function useDialogFocus(container: RefObject<HTMLElement | null>): void {
  // Read during the first render, before an autoFocus inside the dialog moves it.
  const [opener] = useState(() => (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement ? document.activeElement : null))
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const root = container.current
      if (event.key !== 'Tab' || !root) return
      const stops = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => element.offsetParent !== null || element === document.activeElement)
      if (stops.length === 0) return
      // Every Tab is moved here, in DOM order: WebKit's own Tab skips buttons
      // and would leave the dialog from its last field.
      const index = stops.indexOf(document.activeElement as HTMLElement)
      event.preventDefault()
      stops[nextFocusIndex(stops.length, index, event.shiftKey)]?.focus()
    }
    document.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('keydown', onKey, true)
      if (opener && opener.isConnected) opener.focus()
    }
  }, [container, opener])
}
