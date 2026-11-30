#!/usr/bin/env node
// Pixel comparison of the packaged app's shots (real WKWebView, CSS-pixel viewport crops from support.mjs `shot`)
// against the reference shots of the same state, size (1280x800) and theme (light), with the identical harness's
// own measure: pixelmatch at threshold 0.1, the two images padded to the larger size, and its pass line of 0.1 %.
// Nothing is masked: the numbers include the accepted deviations and every difference of engine and font rendering.
//   node e2e/packaged/compare.mjs   → docs/upgrade/day5/packaged-e2e/pixel/{summary.json,summary.md,diff-*.png}
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const OUT = process.env.PENGUIN_PACKAGED_E2E_EVIDENCE ?? join(REPO, 'docs', 'upgrade', 'day5', 'packaged-e2e')
const REFERENCE = join(REPO, 'docs', 'upgrade', 'reference')
const THRESHOLD_RATIO = 0.001

/** Packaged shot → the reference state it is the same screen as (area/state), and what differs by content. */
export const PAIRS = [
  { shot: 'client-empty-grpc-web', area: 'client', state: 'empty-grpc-web', note: 'same state' },
  { shot: 'client-empty-grpc', area: 'client', state: 'empty-grpc', note: 'same state' },
  { shot: 'client-grpc-web-response', area: 'client', state: 'response-success', note: 'gRPC-Web OK response through the proxy (real body and duration; the Sent group shows 3 rows, owner decision 2026-11-23 c) against the reference OK' },
  { shot: 'client-grpc-response', area: 'client', state: 'response-success', note: 'native gRPC OK response (real body {"sent": true}, real duration) against the reference gRPC-Web OK response' },
  { shot: 'client-signed-response', area: 'client', state: 'signing-on-signed-response', note: 'signed native gRPC OK response' },
  { shot: 'broker-topic', area: 'broker', state: 'topic-live-idle', note: 'topic page with the composer, before a send; real namespace/topic names' },
  { shot: 'broker-sent', area: 'broker', state: 'send-sent', note: 'after a real send' },
]

function compare(actualFile, referenceFile) {
  const actual = PNG.sync.read(readFileSync(actualFile))
  const reference = PNG.sync.read(readFileSync(referenceFile))
  const width = Math.max(actual.width, reference.width)
  const height = Math.max(actual.height, reference.height)
  const pad = (png) => {
    if (png.width === width && png.height === height) return png
    const out = new PNG({ width, height })
    PNG.bitblt(png, out, 0, 0, png.width, png.height, 0, 0)
    return out
  }
  const diff = new PNG({ width, height })
  const pixels = pixelmatch(pad(reference).data, pad(actual).data, diff.data, width, height, { threshold: 0.1 })
  return { diff, pixels, total: width * height, actualSize: `${actual.width}x${actual.height}`, referenceSize: `${reference.width}x${reference.height}` }
}

// The last screenshot note per shot: one taken while the screen was locked (or the page hidden) shows a stale frame.
const lastShot = {}
try {
  for (const line of readFileSync(join(OUT, 'evidence.jsonl'), 'utf8').trim().split('\n')) {
    const entry = JSON.parse(line)
    if (entry.step === 'screenshot') lastShot[entry.name] = entry
  }
} catch { /* no evidence yet */ }

const rows = []
mkdirSync(join(OUT, 'pixel'), { recursive: true })
for (const pair of PAIRS) {
  const actual = join(OUT, 'shots', `${pair.shot}.png`)
  for (const browser of ['webkit', 'chromium']) {
    const reference = join(REFERENCE, pair.area, `${pair.state}-light-1280x800-${browser}.png`)
    if (!existsSync(actual)) { rows.push({ ...pair, browser, missing: 'packaged shot not taken' }); continue }
    if (!existsSync(reference)) { rows.push({ ...pair, browser, missing: 'no reference shot' }); continue }
    const taken = lastShot[pair.shot]
    if (taken?.screenLocked || taken?.documentHidden) { rows.push({ ...pair, browser, missing: 'taken while the screen was locked / page hidden: stale frame, not compared' }); continue }
    const result = compare(actual, reference)
    const diffFile = join('pixel', `diff-${pair.shot}-vs-${pair.state}-${browser}.png`)
    writeFileSync(join(OUT, diffFile), PNG.sync.write(result.diff))
    rows.push({ ...pair, browser, actualSize: result.actualSize, referenceSize: result.referenceSize, diffPixels: result.pixels,
      totalPixels: result.total, diffPercent: Number(((result.pixels / result.total) * 100).toFixed(3)), pass: result.pixels / result.total <= THRESHOLD_RATIO, diffFile })
  }
}
writeFileSync(join(OUT, 'pixel', 'summary.json'), JSON.stringify(rows, null, 2))
const md = ['| Packaged shot | Reference state | Browser of reference | Sizes (packaged / reference) | Diff pixels | Diff % | ≤ 0.1 % | Note |', '|---|---|---|---|---|---|---|---|']
for (const row of rows) {
  md.push(row.missing
    ? `| ${row.shot} | ${row.area}/${row.state} | ${row.browser} | — | — | — | — | ${row.missing} |`
    : `| ${row.shot} | ${row.area}/${row.state} | ${row.browser} | ${row.actualSize} / ${row.referenceSize} | ${row.diffPixels} | ${row.diffPercent} | ${row.pass ? 'yes' : 'no'} | ${row.note} |`)
}
writeFileSync(join(OUT, 'pixel', 'summary.md'), md.join('\n') + '\n')
console.log(md.join('\n'))
