import { useEffect, useId, useState, type KeyboardEvent } from 'react'

/** The next row: from nothing (-1) to an end, and round at the ends. -1 when there are no rows. */
export function wrapIndex(active: number, count: number, step: 1 | -1): number {
  if (count === 0) return -1
  if (active < 0) return step === 1 ? 0 : count - 1
  return (active + step + count) % count
}

/** A row chosen from the keyboard must be on screen; the nearest edge, so the list does not jump. */
export function scrollOptionIntoView(id: string): void {
  document.getElementById(id)?.scrollIntoView?.({ block: 'nearest' })
}

/**
 * A search field over a list (combobox + listbox): focus stays in the field,
 * Up and Down move the highlight and wrap, Enter picks, Escape leaves, hover
 * moves the highlight. The first row is highlighted whenever `resetKey` changes.
 */
export function useComboList(args: { count: number; resetKey: unknown; onPick: (index: number) => void; onEscape: () => void; /** -1: no row highlighted until an arrow key. */ first?: 0 | -1 }) {
  const id = useId()
  const [stored, setActive] = useState<number>(args.first ?? 0)
  useEffect(() => setActive(args.first ?? 0), [args.resetKey, args.first])
  const active = args.count === 0 ? -1 : Math.min(stored, args.count - 1)
  const optionId = (index: number): string => `${id}-option-${index}`
  useEffect(() => { if (active >= 0) scrollOptionIntoView(optionId(active)) })
  /** A list key from a field that is not an <input> (the body editor): true when the list took it. */
  const press = (key: string): boolean => {
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      setActive(wrapIndex(active, args.count, key === 'ArrowDown' ? 1 : -1))
      return true
    }
    if (key === 'Enter' && active >= 0) {
      args.onPick(active)
      return true
    }
    if (key === 'Escape') {
      args.onEscape()
      return true
    }
    return false
  }
  return {
    active,
    press,
    inputProps: {
      role: 'combobox' as const,
      'aria-expanded': args.count > 0,
      'aria-controls': id,
      'aria-autocomplete': 'list' as const,
      'aria-activedescendant': active >= 0 ? optionId(active) : undefined,
      onKeyDown: (event: KeyboardEvent<HTMLInputElement>): void => {
        // Enter that ends an IME composition is the typing, not a choice.
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') event.stopPropagation()
        if (press(event.key) && event.key !== 'Escape') event.preventDefault()
      },
    },
    listProps: { id, role: 'listbox' as const },
    optionProps: (index: number) => ({
      id: optionId(index),
      role: 'option' as const,
      'aria-selected': index === active,
      // Moved, not entered: a row scrolling under a still pointer must not take the highlight.
      onMouseMove: () => { if (index !== active) setActive(index) },
      // Focus stays in the field.
      onMouseDown: (event: { preventDefault(): void }) => event.preventDefault(),
      onClick: () => args.onPick(index),
    }),
  }
}
