// The owner's accepted deviations of Penguin's Client from the reference shots, as boxes the pixel check may paint
// out (on both sides, like the manifest's organization-only boxes). ONLY these, and nothing else:
//   1. the rail: the logo mark ("P"), the first module's label ("Client") and Penguin's module order;
//   2. the execution note "localhost means this machine.";
//   3. one site, "This machine" (code LOCAL), in place of the organization's sites;
//   4. the bottom Send / Cancel button is wider, because Share was removed (not stubbed);
//   5. Settings › Environments with one site card and no Owner column.
// (The organization-only boxes from the reference manifests are applied separately, in every comparison.)
// Boxes are CSS px from the viewport origin, measured on the day-2 / day-3 shots (diff images) at both sizes. A box is
// only listed for the states where its element is on screen and not under a dialog or popover, so a mask never hides
// a dialog's own content.

export interface Box { name: string; x: number; y: number; width: number; height: number }
interface Viewport { width: number; height: number }

/** A box at 1280x800, and where it sits at 1440x900 (right-aligned items move 160 px, bottom ones 100 px). */
const at = (viewport: Viewport, name: string, x: number, y: number, width: number, height: number, move: { right?: boolean; bottom?: boolean } = {}): Box => ({
  name,
  x: x + (move.right ? viewport.width - 1280 : 0),
  y: y + (move.bottom ? viewport.height - 800 : 0),
  width,
  height,
})

const INSTALLER = ['installer', 'installer-search', 'installer-product-lines', 'installer-branch-no-match', 'installer-registry-down']
const SETTINGS = ['settings-environments', 'settings-environments-add-personal', 'settings-environments-edit', 'settings-environments-delete-confirm']

/** States where a dialog, a popover or another page covers the execution note (its box would hide their content). */
const NOTE_HIDDEN = new Set([
  ...INSTALLER, ...SETTINGS, 'quick-find-empty', 'quick-find-results', 'quick-find-no-results', 'request-doc', 'request-doc-with-response',
  'shortcuts', 'signing-no-place', 'url-variables-list', 'diagnostics-dialog', 'diagnostics-mcp-call',
  // The note shares its line with the signing note here: the line itself differs, which is not an accepted deviation.
  'signing-note-missing-key',
])
/** States where the site picker is not on screen (Settings is its own window; no site chosen shows the same text). */
const SITE_HIDDEN = new Set([...SETTINGS, 'signing-no-place'])
/** States where the bottom Send button is covered (the installer dialog reaches over it) or not on screen. */
const SEND_HIDDEN = new Set([...INSTALLER, ...SETTINGS, 'shortcuts', 'request-doc', 'request-doc-with-response'])

/** The form or confirm dialog over Settings › Environments, at 1280x800 (same on both sides, measured). */
const SETTINGS_DIALOG: Record<string, Omit<Box, 'name'>> = {
  'settings-environments-add-personal': { x: 260, y: 217, width: 760, height: 366 },
  'settings-environments-edit': { x: 260, y: 217, width: 760, height: 366 },
  'settings-environments-delete-confirm': { x: 420, y: 324, width: 440, height: 152 },
}

/** The parts of a box outside a rectangle (at most four boxes). */
function outside(box: Box, hole: Omit<Box, 'name'>): Box[] {
  const right = box.x + box.width
  const bottom = box.y + box.height
  const top = Math.max(box.y, hole.y)
  const end = Math.min(bottom, hole.y + hole.height)
  if (hole.x >= right || hole.x + hole.width <= box.x || top >= end) return [box]
  const parts: Box[] = []
  if (hole.y > box.y) parts.push({ ...box, height: hole.y - box.y })
  if (end < bottom) parts.push({ ...box, y: end, height: bottom - end })
  if (hole.x > box.x) parts.push({ ...box, y: top, width: hole.x - box.x, height: end - top })
  if (hole.x + hole.width < right) parts.push({ ...box, x: hole.x + hole.width, y: top, width: right - hole.x - hole.width, height: end - top })
  return parts
}

export function acceptedDeviationBoxes(state: string, viewport: Viewport): Box[] {
  const boxes: Box[] = [
    // 1. Rail: the logo glyph (the tile around it is the same), the first label, and the third slot, where Penguin's
    //    order puts REST under Broker (the reference's other slots are organization-only boxes already).
    at(viewport, 'rail logo mark (P)', 30, 20, 14, 14),
    at(viewport, 'rail first module label (Client)', 15, 89, 44, 13),
    at(viewport, 'rail third slot (Penguin module order)', 9, 175, 56, 52),
  ]
  // 2. The execution note line above Headers (its text and the info icon after it).
  if (!NOTE_HIDDEN.has(state)) boxes.push(at(viewport, 'execution note (localhost means this machine)', 325, 105, 332, 20))
  // 3. One site: the site picker's label (top right), "This machine" shown whole (x 984-1062 at 1280) against the
  //    reference's "CP"; the picker box itself, its chevron and its border are compared.
  if (!SITE_HIDDEN.has(state)) boxes.push(at(viewport, 'site picker label (This machine)', 984, 18, 79, 16, { right: true }))
  // 4. The bottom Send (or Cancel while sending), up to the right edge of where Share was (the reference's share box:
  //    x 539 at 1280, x 611 at 1440, 32 wide).
  if (!SEND_HIDDEN.has(state)) boxes.push(at(viewport, 'bottom Send button (Share removed)', 327, 725, viewport.width === 1280 ? 244 : 316, 34, { bottom: true }))
  // 3. One site, where the site list or a site code shows inside the page.
  if (state === 'env-picker-site-open') boxes.push(at(viewport, 'site list (one site)', 963, 44, 204, 214, { right: true }))
  // 5. Settings › Environments (a window centred on the page: 80 px further right at 1440). The site card's title row
  //    (code, name and environment chips: "LOCAL This machine" against the site's), the variable table whose Variable
  //    column takes the Owner column's width (the Owner header and cells are organization-only boxes already), and
  //    everything below the one card, where the reference has its other sites' cards. Not masked: the lead text and the
  //    card's add button, which are worded differently. A form or confirm dialog over the page is kept out of these
  //    boxes, so its own content is always compared.
  if (SETTINGS.includes(state)) {
    const dx = (viewport.width - 1280) / 2
    const page = [
      { name: 'site card title (one site)', x: 108 + dx, y: 162, width: 292, height: 26 },
      // Only the Variable column, between the Owner column's right divider (x 336) and the next one (x 899). It holds
      // the "Variable" header and the names URL / GRPC_URL: the same words as the reference, re-centred in the column
      // that took the Owner column's width. The Owner header and cells are organization-only boxes already.
      { name: 'variable column (no Owner column)', x: 336 + dx, y: 201, width: 563, height: 124 },
      { name: 'other sites\' cards (one site card)', x: 97 + dx, y: 326, width: 1086, height: viewport.height - 17 - 326 },
    ]
    const over = SETTINGS_DIALOG[state]
    const dialog = over ? { ...over, x: over.x + dx, y: over.y + (viewport.height - 800) / 2 } : null
    for (const box of page) boxes.push(...(dialog ? outside(box, dialog) : [box]))
  }
  // The result row from the site code on: "LOCAL" is longer than the reference's "CP", so the environment ("STRESS")
  // and "2 variable(s)" after it are the same words moved right by the code's extra width; nothing else is in the box.
  if (state === 'quick-find-results') boxes.push(viewport.width === 1280 ? at(viewport, 'result row site code (LOCAL)', 233, 337, 210, 14) : at(viewport, 'result row site code (LOCAL)', 314, 349, 208, 14))
  return boxes
}
