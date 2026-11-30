// The owner's accepted deviations of Penguin's Broker from the reference shots, as boxes the pixel check may paint
// out (on both sides, like the manifest's removed[] boxes). ONLY these, and nothing else:
//   1. the rail: the logo mark ("P"), the first module's label ("Client") and Penguin's module order;
//   3. one site, "This machine" (code LOCAL), in place of the organization's sites.
// (2, 4 and 5 of the Client's list, the execution note, the wider Send and Settings › Environments, are not on any
// Broker page.) Boxes are CSS px from the viewport origin, measured on Penguin's page (element bounding boxes).
//
// Most reference pages open under a 34 px "Your sends with an unknown result" banner (the reference fixture holds one
// UNKNOWN send). Penguin reads the same ledger (B2) and shows it on the same pages, so a site box sits 34 px lower on
// both sides there; the banner itself is compared, never masked.

export interface Box { name?: string; x: number; y: number; width: number; height: number }
interface Viewport { width: number; height: number }

/** Reference shots without the banner (their fixture had no sends). */
const NO_BANNER = new Set(['add-pulsar-filled', 'pulsars-list-filtered', 'pulsars-list-page-2', 'pulsars-list-paged'])
const BANNER = 34

const PULSARS = ['pulsars-list', 'pulsars-list-paged', 'pulsars-list-page-2', 'pulsars-list-filtered', 'pulsars-environment-menu', 'pulsars-empty-admin']
const ADD = ['add-pulsar', 'add-pulsar-required', 'add-pulsar-site-menu', 'add-pulsar-environment-menu', 'add-pulsar-filled', 'add-pulsar-advanced', 'add-pulsar-production-note', 'add-pulsar-refused']
const SETTINGS = ['connection-settings', 'connection-settings-stopped']
/** Pages with the Pulsar header ("QAT · This machine" against "QAT"). */
const PULSAR_HEADER = (state: string) => /^(pulsar-entered|pulsar-stopped|pulsar-two-tabs|pulsar-sends-section|more-menu|targets-|topic-|messages-|composer-|variables-|send-|live-|pulsar-search-section)/.test(state)

export function brokerAcceptedBoxes(state: string, viewport: Viewport, where: Box | null): Box[] {
  const right = viewport.width - 1280
  const centre = right / 2
  const banner = NO_BANNER.has(state) ? [0] : [BANNER]
  const both = (name: string, x: number, y: number, width: number, height: number): Box[] => banner.map((dy) => ({ name, x, y: y + dy, width, height }))
  const boxes: Box[] = [
    // 1. Rail: the same three boxes as the Client's (the rail is the same frame on every page).
    { name: 'rail logo mark (P)', x: 30, y: 20, width: 14, height: 14 },
    { name: 'rail first module label (Client)', x: 15, y: 89, width: 44, height: 13 },
    { name: 'rail third slot (Penguin module order)', x: 9, y: 175, width: 56, height: 52 },
  ]
  // 3. One site.
  // The Pulsars table's site column: its one tab, LOCAL against MY.
  if (PULSARS.includes(state)) boxes.push(...both('site tab (LOCAL)', 75, 108, 79, 32))
  // The connection form's Site picker: "This machine" against "MY" (the Environment picker after it is compared).
  if (ADD.includes(state)) boxes.push(...both('site picker (This machine)', 682 + centre, 163, 120, 34))
  if (SETTINGS.includes(state)) boxes.push(...both('site picker (This machine)', 682 + centre, 213, 120, 34))
  // The open Site list: one site.
  if (state === 'add-pulsar-site-menu') boxes.push({ name: 'site list (one site)', x: 683 + centre, y: 234 + BANNER, width: 198, height: 64 })
  // The Pulsar header's place: "QAT · This machine" against "QAT". Both are right-aligned against the same neighbour, so
  // Penguin's longer text box holds the reference's shorter one.
  if (PULSAR_HEADER(state) && where) boxes.push({ ...where, name: 'Pulsar header place (This machine)' })
  return boxes
}
