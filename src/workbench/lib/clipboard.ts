// A page on plain http (not localhost) has no clipboard API: text still copies through the older command.

/** Resolves when the text is on the clipboard, rejects with a sentence otherwise. */
export async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return
    } catch {
      // The older command below may still be allowed.
    }
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  const active = document.activeElement as HTMLElement | null
  const host = active?.closest('[role="dialog"]') ?? document.body
  host.appendChild(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } catch {
    copied = false
  }
  area.remove()
  active?.focus()
  if (!copied) throw new Error('The browser blocked the clipboard, so nothing was copied.')
}
