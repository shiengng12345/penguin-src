// The one tooltip: any element with data-tip, or a native title (held back while shown, so there is never a second one).
// Only inside the workbench, and never inside a legacy module: those keep the system's own title tooltips.
const SHOW = ':is([data-tip], [title])'

/** The titled element the tip is for, if the workbench owns where the pointer or focus is. */
function owned(target: Element, element: Element | null | undefined): Element | null {
  if (!element || typeof target.closest !== 'function') return null
  return target.closest('.penguin-legacy') === null && element.closest('.pg-workbench') !== null ? element : null
}

let tip: HTMLElement | null = null
let held: { element: Element; title: string } | null = null

function hide(): void {
  tip?.remove()
  tip = null
  // React may have written a newer title while it was held: that one stays.
  if (held) { if (!held.element.hasAttribute('title')) held.element.setAttribute('title', held.title); held = null }
}

function show(element: Element): void {
  hide()
  const title = element.getAttribute('title')
  const words = element.getAttribute('data-tip') ?? title
  if (!words) return
  if (title !== null) { held = { element, title }; element.removeAttribute('title') }
  tip = document.createElement('div')
  tip.className = 'pg-tooltip'
  tip.setAttribute('role', 'tooltip')
  tip.setAttribute('data-state', 'open')
  tip.textContent = words
  // Inside the workbench, so it reads that theme's tokens.
  ;(element.closest('.pg-workbench') ?? document.body).appendChild(tip)
  const box = element.getBoundingClientRect()
  const { offsetWidth: width, offsetHeight: height } = tip
  tip.style.setProperty('--pg-tip-x', String(Math.max(8, Math.min(window.innerWidth - width - 8, box.left + box.width / 2 - width / 2))))
  tip.style.setProperty('--pg-tip-y', String(box.top - height - 8 < 8 ? box.bottom + 8 : box.top - height - 8))
}

/** Installs once; returns the uninstall (tests). */
export function installTooltips(root: Document = document): () => void {
  const over = (event: Event): void => {
    const element = owned(event.target as Element, (event.target as Element).closest?.(SHOW) ?? (held && (event.target as Element).closest?.('*') === held.element ? held.element : null))
    if (element === null) { hide(); return }
    if (held?.element !== element) show(element)
  }
  const focusIn = (event: Event): void => {
    const target = event.target as Element
    const element = owned(target, target.closest?.(SHOW))
    // A field being typed in under a titled wrapper: the tip would cover what is typed.
    if (element && target.matches(':focus-visible') && (element === target || !target.matches('input, textarea'))) show(element); else hide()
  }
  const escape = (event: KeyboardEvent): void => { if (event.key === 'Escape') hide() }
  root.addEventListener('pointerover', over)
  root.addEventListener('focusin', focusIn)
  root.addEventListener('focusout', hide)
  root.addEventListener('scroll', hide, true)
  root.addEventListener('pointerdown', hide, true)
  root.addEventListener('keydown', escape)
  return () => {
    hide()
    root.removeEventListener('pointerover', over)
    root.removeEventListener('focusin', focusIn)
    root.removeEventListener('focusout', hide)
    root.removeEventListener('scroll', hide, true)
    root.removeEventListener('pointerdown', hide, true)
    root.removeEventListener('keydown', escape)
  }
}
