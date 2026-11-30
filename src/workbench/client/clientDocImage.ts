// Request as Doc's Copy Image: the canvas drawing (RequestDocDialog
// handleCopyImage), ported without a library. The drawing is the whole
// document, whatever the dialog has scrolled to.
import type { RequestDocModel } from './clientImportDoc'

const W = 700
const PAD_X = 24
const LINE_H = 18
const SECTION_GAP = 10
const FONT = "12px ui-monospace, 'SF Mono', Menlo, monospace"
const FONT_BOLD = "bold 12px ui-monospace, 'SF Mono', Menlo, monospace"
const SECTION_FONT = 'bold 10px ui-sans-serif, -apple-system, BlinkMacSystemFont, sans-serif'
const SCALE = 2
/** Browsers draw nothing on a taller canvas (Safari's limit is the lowest). */
const MAX_CANVAS_PX = 16_384
/** Below this the text cannot be read: the document is too long for an image. */
const MIN_SCALE = 0.75
/** More characters than any line can hold, so a very long line stays cheap to measure. */
const MEASURE_WINDOW = 400

/** The image in this theme's tokens, read from the page; a canvas takes any CSS colour. Without a page (tests): their light values. */
function tokenPalette(): { bg: string; fg: string; muted: string; sectionBg: string; border: string } {
  const root = typeof document === 'undefined' ? null : document.querySelector('.pg-workbench')
  const read = (name: string, otherwise: string): string => (root ? getComputedStyle(root).getPropertyValue(name).trim() : '') || otherwise
  return { bg: read('--color-card', '#ffffff'), fg: read('--color-foreground', '#171717'), muted: read('--color-muted-foreground', '#737373'), sectionBg: read('--color-muted', '#f5f5f5'), border: read('--color-border', '#e5e5e5') }
}

export interface DocImageSection { title: string; lines: string[] }

export function docImageSections(model: RequestDocModel): DocImageSection[] {
  const sections: DocImageSection[] = [
    { title: 'INFO', lines: [`Protocol:   ${model.protocol}`, `Package:    ${model.packageLabel}`, `Service:    ${model.serviceShort}`, `Method:     ${model.method}`] },
    { title: 'URL', lines: [`Template:   ${model.template}`, ...(model.template !== model.resolved ? [`Resolved:   ${model.resolved}`] : []), `Path:       ${model.path}`, `Full URL:   ${model.fullUrl}`] },
    { title: 'HEADERS', lines: model.headers.length > 0 ? model.headers.map(({ key, value }) => `${key}: ${value}`) : ['(none)'] },
    { title: 'REQUEST BODY', lines: model.requestBody.split('\n') },
  ]
  if (model.response) sections.push({ title: `RESPONSE — ${model.response.title}`, lines: model.response.body.split('\n') })
  return sections
}

/** `width(text)` in the current font. */
export type MeasureText = (text: string, font: string) => number

/** Cut a line to the width: the first piece may start further right, nothing is dropped. */
export function wrapDocLine(text: string, firstWidth: number, restWidth: number, measure: MeasureText): string[] {
  if (text.length <= MEASURE_WINDOW && measure(text, FONT) <= firstWidth) return [text]
  const pieces: string[] = []
  let from = 0
  while (from < text.length) {
    const width = pieces.length === 0 ? firstWidth : restWidth
    const window = text.slice(from, from + MEASURE_WINDOW)
    let low = 1
    let high = window.length
    while (low < high) {
      const middle = Math.ceil((low + high) / 2)
      if (measure(window.slice(0, middle), FONT) <= width) low = middle
      else high = middle - 1
    }
    pieces.push(window.slice(0, low))
    from += low
  }
  return pieces
}

interface Segment { text: string; x: number; font: string; color: 'fg' | 'accent' }

/** The layout: a short `key: value` line has a bold accent key; long values wrap under it. */
export function docImageLines(lines: readonly string[], measure: MeasureText): Segment[][] {
  const maxWidth = W - PAD_X * 2
  const drawn: Segment[][] = []
  for (const line of lines) {
    const colon = line.indexOf(':')
    const keyed = colon > 0 && colon < 16 && !line.startsWith(' ') && !line.startsWith('{') && !line.startsWith('[') && !line.startsWith('}')
    if (keyed) {
      const label = line.slice(0, colon + 1)
      const valueX = PAD_X + measure(label, FONT_BOLD) + 4
      const pieces = wrapDocLine(line.slice(colon + 1).trimStart(), maxWidth - valueX + PAD_X, maxWidth, measure)
      drawn.push([{ text: label, x: PAD_X, font: FONT_BOLD, color: 'accent' }, { text: pieces[0] ?? '', x: valueX, font: FONT, color: 'fg' }])
      for (const piece of pieces.slice(1)) drawn.push([{ text: piece, x: PAD_X + 12, font: FONT, color: 'fg' }])
    } else if (line === '') {
      drawn.push([])
    } else {
      for (const piece of wrapDocLine(line, maxWidth, maxWidth, measure)) drawn.push([{ text: piece, x: PAD_X, font: FONT, color: 'fg' }])
    }
  }
  return drawn
}

export class DocTooLongForImage extends Error {}

/** The scale that keeps the canvas inside the browsers' limit; too small to read is refused. */
export function docImageScale(height: number): number {
  const scale = Math.min(SCALE, MAX_CANVAS_PX / height)
  if (scale < MIN_SCALE) throw new DocTooLongForImage()
  return scale
}

/** The whole document as a PNG. */
export function renderDocImage(model: RequestDocModel, _dark: boolean): Promise<Blob> {
  const palette = tokenPalette()
  // The product's accent, read from where it is defined.
  const accent = getComputedStyle(document.querySelector('.pg-workbench') ?? document.documentElement).getPropertyValue('--color-primary').trim() || palette.fg
  const measuring = document.createElement('canvas').getContext('2d')
  if (!measuring) return Promise.reject(new Error('no canvas'))
  const measure: MeasureText = (text, font) => {
    measuring.font = font
    return measuring.measureText(text).width
  }
  const sections = docImageSections(model).map((section) => ({ title: section.title, drawn: docImageLines(section.lines, measure) }))
  const height = sections.reduce((total, section) => total + 28 + section.drawn.length * LINE_H + SECTION_GAP, 28)
  const scale = docImageScale(height)
  const canvas = document.createElement('canvas')
  canvas.width = Math.ceil(W * scale)
  canvas.height = Math.ceil(height * scale)
  const context = canvas.getContext('2d')
  if (!context) return Promise.reject(new Error('no canvas'))
  context.scale(scale, scale)
  context.fillStyle = palette.bg
  context.fillRect(0, 0, W, height)
  context.strokeStyle = palette.border
  context.lineWidth = 1
  context.strokeRect(0.5, 0.5, W - 1, height - 1)
  let y = 20
  for (const section of sections) {
    context.fillStyle = palette.sectionBg
    context.fillRect(0, y, W, 24)
    context.strokeStyle = palette.border
    context.beginPath()
    context.moveTo(0, y)
    context.lineTo(W, y)
    context.moveTo(0, y + 24)
    context.lineTo(W, y + 24)
    context.stroke()
    context.fillStyle = palette.muted
    context.font = SECTION_FONT
    context.fillText(section.title, PAD_X, y + 16)
    y += 28
    for (const line of section.drawn) {
      for (const segment of line) {
        context.font = segment.font
        context.fillStyle = segment.color === 'accent' ? accent : palette.fg
        context.fillText(segment.text, segment.x, y + 13)
      }
      y += LINE_H
    }
    y += SECTION_GAP
  }
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no image'))), 'image/png')
  })
}
