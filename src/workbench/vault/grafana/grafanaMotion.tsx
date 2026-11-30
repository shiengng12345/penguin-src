// Grafana's motion pieces, on Ops' one vocabulary (../motion.ts; the classes are in components/page/motion.css).
import type { CSSProperties, ReactElement } from 'react'

import { STAGGER_CAP, type RowMotion } from '../motion'
import { Tick } from '../parts'

/** Row `i` of a list that arrives whole (a preview, a cell of chips a read brought), with the row's own classes: it
 *  rises after the rows above it, the delay capped. Only while its arrival plays (`useEntrance`), and only for a list
 *  put up anew each time it is asked for: one read again by a timer takes `useListMotion`, which marks nothing when
 *  nothing changed. */
export const risen = (i: number, className: string): Required<RowMotion> => ({ className: `pg-rise-item ${className}`, style: { '--pg-i': Math.min(i, STAGGER_CAP - 1) } as CSSProperties })

/** A sentence whose numbers roll in when they change, each by itself. From `still` on it is left alone (how long
 *  something has lasted: a clock moving it is not news). */
export function Rolling(props: { text: string; still?: string }): ReactElement {
  const at = props.still ? props.text.lastIndexOf(props.still) : -1
  const head = at < 0 ? props.text : props.text.slice(0, at)
  return <>{head.split(/(\d+)/).map((part, i) => (i % 2 === 1 ? <Tick key={i} value={part} /> : part))}{at < 0 ? null : props.text.slice(at)}</>
}
