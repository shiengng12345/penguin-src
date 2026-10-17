// A virtualiser's viewport rect with a fixed fallback for a 0x0 measurement.
//
// @tanstack/react-virtual reads the scroll element's offsetWidth/offsetHeight
// the instant the ref attaches; jsdom always reports 0, and a genuinely
// collapsed container in a real browser (display: none, a zero-height flex
// parent, a closed panel) does too. A 0px-tall viewport legitimately renders
// zero rows, so a 0x0 measurement is replaced by `fallback` and every real,
// non-zero measurement passes through unmodified. Only how many rows are
// mounted is affected, never which rows exist or can be scrolled to.
import { observeElementRect, type Rect } from "@tanstack/react-virtual";

export function observeRectWithFallback(fallback: Rect): typeof observeElementRect {
  return (instance, cb) => observeElementRect(instance, (rect) => { cb(rect.width > 0 && rect.height > 0 ? rect : fallback); });
}
