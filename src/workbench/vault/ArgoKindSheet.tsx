// One kind of the app's fine resources (its ConfigMaps, Secrets…) in a centred sheet: the list on the left (newest
// first, found by name), and on the right the one picked, as the node sheet shows it (summary, live manifest, events).
// Owner 2026-12-01, mock A2: picking another one swaps the right side, nothing closes.
import { useRef, useState, type ReactElement } from 'react'
import { Search, X } from 'lucide-react'

import { useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import type { ArgoAction } from './ArgoActions'
import { ArgoNodeDrawer } from './ArgoNodeDrawer'
import { keyOf } from './argoTree'
import { useClosing } from './motion'
import type { ArgoAppDetail, ArgoTreeNode, Place } from './opsApi'
import { o } from './ops.strings'
import { ago, useNow } from './parts'

const LINES = <svg viewBox="0 0 16 16" aria-hidden="true" className="h-4 w-4"><path d="M3 3.5h10M3 6.5h10M3 9.5h7M3 12.5h5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" /></svg>

const newestFirst = (a: ArgoTreeNode, b: ArgoTreeNode): number => (Date.parse(b.createdAt ?? '') || 0) - (Date.parse(a.createdAt ?? '') || 0) || a.name.localeCompare(b.name)

export function ArgoKindSheet(props: { place: Place; app: ArgoAppDetail; kind: string; nodes: ArgoTreeNode[]; at: string | null
  working: ReadonlySet<string>; ended: ReadonlyMap<string, 'pg-done' | 'pg-fail'>; onAct(action: ArgoAction, node: ArgoTreeNode): void; onClose(): void }): ReactElement {
  const now = useNow()
  const [find, setFind] = useState('')
  const [picked, setPicked] = useState<string | null>(props.at)
  const closing = useClosing(props.onClose)
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, closing.close)
  const all = [...props.nodes].sort(newestFirst)
  const q = find.trim().toLowerCase()
  const shown = q ? all.filter((n) => n.name.toLowerCase().includes(q)) : all
  // One gone on a re-read (or none picked yet): the first one is shown.
  const node = all.find((n) => keyOf(n) === picked) ?? all[0] ?? null
  const spaces = [...new Set(all.map((n) => n.namespace).filter(Boolean))]
  const title = o('argo.map.group', { n: all.length, kind: props.kind })
  const step = (by: number): void => {
    const at = shown.findIndex((n) => node && keyOf(n) === keyOf(node))
    const next = shown[Math.min(shown.length - 1, Math.max(0, at + by))]
    if (next) { setPicked(keyOf(next)); document.querySelector<HTMLElement>(`[data-kind-row="${CSS.escape(keyOf(next))}"]`)?.focus() }
  }
  return (
    <div className="fixed inset-0 z-40 grid place-items-center p-6 max-md:p-3" data-testid="argo-kind-sheet">
      <div className={cn('pg-scrim-in absolute inset-0 bg-black/30', closing.leaving && 'pg-leave')} onClick={closing.close} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={title} inert={closing.leaving}
        className={cn('pg-sheet-in relative flex h-[min(960px,92vh,calc(100vh-48px))] w-[min(1280px,94vw,calc(100vw-48px))] flex-col overflow-hidden rounded-card border border-[var(--pg-ly-line)] bg-card shadow-[0_30px_70px_-24px_rgb(0_0_0_/_60%)]', closing.leaving && 'pg-leave')}>
        <header className="flex items-center gap-3 border-b border-[var(--pg-ly-line)] px-5 py-3.5">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-primary/12 text-primary">{LINES}</span>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-[15px] font-semibold">{title}</h2>
            <p className="truncate text-xs text-muted-foreground">{[props.app.name, `${props.place.site} ${props.place.env}`, spaces.length === 1 ? o('argo.kind.in_ns', { ns: spaces[0]! }) : null].filter(Boolean).join(' · ')}</p>
          </div>
          <button type="button" data-pg-close="" aria-label={o('argo.node.close')} onClick={closing.close} className="rounded-control p-1 text-muted-foreground hover:bg-[var(--pg-ly-well)] hover:text-foreground"><X className="h-4 w-4" /></button>
        </header>
        <div className="grid min-h-0 flex-1 grid-cols-[272px_minmax(0,1fr)] max-md:grid-cols-[200px_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col border-r border-[var(--pg-ly-line)]">
            <label className="m-3 flex h-8 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line)] bg-background px-2.5 focus-within:border-ring">
              <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input type="search" value={find} onChange={(event) => setFind(event.target.value)} aria-label={o('argo.kind.find')} data-testid="argo-kind-find"
                className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none" />
            </label>
            <ul className="min-h-0 flex-1 overflow-y-auto border-t border-[var(--pg-ly-line)]" aria-label={title} data-testid="argo-kind-list"
              onKeyDown={(event) => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); step(event.key === 'ArrowDown' ? 1 : -1) } }}>
              {shown.length === 0 && <li className="px-4 py-3 text-[12.5px] text-muted-foreground" data-testid="argo-kind-none">{o('argo.kind.none', { q: find.trim() })}</li>}
              {shown.map((n) => {
                const on = node !== null && keyOf(n) === keyOf(node)
                return (
                  <li key={keyOf(n)}>
                    <button type="button" aria-current={on || undefined} onClick={() => setPicked(keyOf(n))} data-kind-row={keyOf(n)} data-testid="argo-kind-row"
                      className={cn('relative flex w-full items-center gap-2 border-b border-[var(--pg-ly-line)] px-4 py-2 text-left outline-none transition-colors focus-visible:bg-[var(--pg-ly-well)]',
                        on ? 'bg-primary/10 before:absolute before:inset-y-0 before:left-0 before:w-[3px] before:bg-primary' : 'hover:bg-[var(--pg-ly-well)]')}>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium" title={n.name}>{n.name}</span>
                        {n.createdAt && <span className="block text-[11.5px] text-muted-foreground">{ago(n.createdAt, now)}</span>}
                      </span>
                      <span className="h-2 w-2 shrink-0 rounded-round bg-success" aria-hidden="true" />
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
          <div className="flex min-h-0 flex-col">
            {node && <ArgoNodeDrawer key={keyOf(node)} embedded place={props.place} app={props.app.name} node={node}
              managed={props.app.resources.find((r) => r.kind === node.kind && r.name === node.name && r.group === node.group && r.namespace === node.namespace) ?? null}
              owner={null} workload={node} pods={[]} trouble={false} working={props.working.has(keyOf(node))} ended={props.ended.get(keyOf(node))} onAct={props.onAct} onClose={closing.close} />}
          </div>
        </div>
      </section>
    </div>
  )
}
