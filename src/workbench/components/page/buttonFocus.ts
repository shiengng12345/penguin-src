/**
 * Safari does not focus a clicked button, so a dialog opened by one has nothing
 * to give focus back to. Capture runs before the click's own handler renders.
 * A button whose mousedown was prevented is keeping focus where it is, on purpose.
 * Only the workbench's buttons: a legacy module keeps the engine's own behaviour.
 */
export function installButtonFocus(root: Document = document): () => void {
  let keepFocus = false
  // Bubbling at the document: React's own handlers have already run.
  const pressed = (event: MouseEvent): void => { keepFocus = event.defaultPrevented }
  const clicked = (event: MouseEvent): void => {
    const button = (event.target as Element | null)?.closest?.('button')
    const owned = button != null && button.closest('.pg-workbench') !== null && button.closest('.penguin-legacy') === null
    if (button && owned && !keepFocus && root.activeElement !== button) button.focus({ preventScroll: true })
    keepFocus = false
  }
  root.addEventListener('mousedown', pressed)
  root.addEventListener('click', clicked, true)
  return () => {
    root.removeEventListener('mousedown', pressed)
    root.removeEventListener('click', clicked, true)
  }
}
