import { t } from '../lib/i18n'
// Copying for Request as Doc. A page on plain http (not localhost) has no
// clipboard API: text still copies through the older command; an image cannot.

export { copyTextToClipboard } from '../lib/clipboard'

/** Why an image cannot be copied here, or null if it can be tried. */
export function imageClipboardProblem(): string | null {
  if (!window.isSecureContext) return t('doc.imageNeedsHttps')
  if (!navigator.clipboard?.write || typeof ClipboardItem === 'undefined') return t('doc.browserNoImage')
  return null
}

/** The image is made inside the click, as Safari requires: the item takes the promise. */
export async function copyImageToClipboard(image: Promise<Blob>): Promise<void> {
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': image })])
}
