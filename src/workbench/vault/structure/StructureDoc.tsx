// 文档: one document column, a heading per service over its 补齐 JSON as a code block (line numbers, blocks that fold,
// 不用补 on each key), with a table of contents beside it on a wide page.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'
import { motionWanted, useEntrance } from '../motion'
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import { useSkip, type LayoutProps } from './structureParts'
import type { ViewService } from './structureView'

/** Taller than this many lines, a block shows that much and a handle opens the rest. */
const LONG_LINES = 21

const Tri = (): ReactElement => <svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M2 3.2h6L5 7.2z" fill="currentColor" /></svg>

interface CodeProps { service: ViewService; folds: ReadonlySet<string>; onFold(path: string): void; q: string; out: ReadonlySet<string>; onSkip(path: string[]): void }

/** The same text as JSON.stringify(tree, null, 2), one line per row, each block folding. */
function codeLines(props: CodeProps): { nodes: ReactNode; count: number } {
  let no = 0
  const line = (depth: number, body: ReactNode, extra: { toggle?: ReactNode; className?: string; shut?: boolean; path?: string } = {}): ReactElement => {
    const n = ++no
    return (
      <div key={`l${n}`} className={cn('ln', extra.className)} data-shut={extra.shut || undefined} data-path={extra.path} data-testid={extra.path ? 'structure-key' : undefined}>
        <span className="no">{n}</span><span className="tw">{extra.toggle}</span><span className="tx">{'  '.repeat(depth)}{body}</span>
      </div>
    )
  }
  const walk = (value: unknown, name: string | null, path: string[], depth: number, last: boolean): ReactNode[] => {
    const label = name === null ? null : <><span className="k">{JSON.stringify(name)}</span><span className="p">: </span></>
    const comma = last ? null : <span className="p">,</span>
    if (typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length > 0) {
      const id = path.length === 0 ? '$' : path.join('.')
      const shut = props.folds.has(id)
      const entries = Object.entries(value)
      const toggle = <button type="button" className="tg" aria-label={o('structure.doc_fold')} aria-expanded={!shut} onClick={() => props.onFold(id)}><Tri /></button>
      const open = line(depth, <>{label}<span className="p">{'{'}</span><button type="button" tabIndex={-1} className="ell" onClick={() => props.onFold(id)}>{'…}'}</button><span className="fc">{comma}</span></>, { toggle, shut })
      return [open, (
        <div key={`g${no}`} className={cn('grp', shut && 'shut')}>
          <div className="in" inert={shut}>
            {entries.flatMap(([key, inner], i) => walk(inner, key, [...path, key], depth + 1, i === entries.length - 1))}
            {line(depth, <><span className="p">{'}'}</span>{comma}</>)}
          </div>
        </div>
      )]
    }
    const dotted = path.join('.')
    const shown = Array.isArray(value) ? '[]' : typeof value === 'object' && value !== null ? '{}' : JSON.stringify(value)
    const hit = props.q !== '' && dotted.toLowerCase().includes(props.q)
    const outKey = `${props.service.id}|${dotted}`
    return [line(depth, <>{label}<span className={typeof value === 'string' ? 's' : 'p'}>{shown}</span>{comma}<button type="button" className="ig" data-testid="structure-skip-key" onClick={() => props.onSkip(path)}>{o('structure.skip_key')}</button></>,
      { className: cn(hit && 'hit', props.out.has(outKey) && 'out'), path: dotted })]
  }
  const nodes = walk(props.service.tree, null, [], 0, true)
  return { nodes, count: no }
}

function Block(props: { service: ViewService; q: string; out: ReadonlySet<string>; onSkip(path: string[]): void; onCopy(): void }): ReactElement {
  const [folds, setFolds] = useState<ReadonlySet<string>>(new Set())
  const [wrap, setWrap] = useState(false)
  const [shut, setShut] = useState(false)
  const [full, setFull] = useState(false)
  const [copied, setCopied] = useState(false)
  const timer = useRef(0)
  const fold = (id: string): void => setFolds((now) => { const next = new Set(now); if (next.has(id)) next.delete(id); else next.add(id); return next })
  const { nodes, count } = codeLines({ service: props.service, folds, onFold: fold, q: props.q, out: props.out, onSkip: props.onSkip })
  const long = count > LONG_LINES
  return (
    <div className={cn('cb', wrap && 'wrap', shut && 'shut', long && 'long', full && 'open')}>
      <div className="cb-hd">
        <button type="button" className="cb-name" aria-expanded={!shut} onClick={() => setShut(!shut)}><Tri /><span>{props.service.service}.json</span>{/* i18n-ignore: a file name */}</button>
        <span className="cb-sp" />
        <span className="cb-lang">JSON</span>
        <button type="button" className="cb-btn" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>{o('structure.doc_wrap')}</button>
        <button type="button" className={cn('cb-btn', copied && 'done')} onClick={() => {
          props.onCopy(); setCopied(true); window.clearTimeout(timer.current); timer.current = window.setTimeout(() => setCopied(false), 1400)
        }}>{o(copied ? 'structure.doc_copied' : 'structure.copy')}</button>
      </div>
      <div className="cb-body">
        <div className="cb-in" inert={shut}>
          <div className={cn('cb-sc', long && !full && 'is-capped')}><div className="cb-lines">{nodes}</div></div>
          {long && <button type="button" className="cb-handle" aria-label={o(full ? 'structure.doc_collapse' : 'structure.doc_expand')} aria-expanded={full} onClick={() => setFull(!full)} />}
        </div>
      </div>
    </div>
  )
}

export function StructureDoc(props: LayoutProps): ReactElement {
  const { view } = props
  const q = props.filter.trim().toLowerCase()
  const { out, skip } = useSkip(props.onSkip)
  const rise = useEntrance(view.site, true)
  const sections = useRef(new Map<string, HTMLElement>())
  // 目录 marks the section being read: the one crossing the band near the top of the window.
  const [current, setCurrent] = useState<string | null>(null)
  const ids = view.services.map((one) => one.id).join('\u0000')
  useEffect(() => {
    if (typeof IntersectionObserver === 'undefined') return
    const watch = new IntersectionObserver((seen) => {
      for (const one of seen) if (one.isIntersecting) setCurrent((one.target as HTMLElement).dataset.id ?? null)
    }, { rootMargin: '-15% 0px -70% 0px' })
    for (const el of sections.current.values()) watch.observe(el)
    return () => watch.disconnect()
  }, [ids])
  return (
    <div className="lay-doc" data-testid="structure-doc">
      <div className="dc-wrap">
        <article className="dc-doc">
          <header className={cn('dc-head', rise && 'rise')}>
            <h1 className="dc-t">{o('structure.doc_title', { site: view.site, base: view.base })}</h1>
            <div className="dc-meta">
              <span>{tn('ops.structure.doc_services', view.services.length)}</span><span>{tn('ops.structure.doc_keys', view.total)}</span>
              {view.whole > 0 && <span>{o('structure.fact_whole', { n: view.whole })}</span>}
              <span>{o('structure.doc_values')}</span>
            </div>
          </header>
          {view.services.map((one, i) => (
            <section key={one.id} ref={(el) => { if (el) sections.current.set(one.id, el); else sections.current.delete(one.id) }} data-testid="structure-service" data-service={one.service} data-id={one.id}
              className={cn('dc-sec', rise && 'rise', out.has(one.id) && 'out')} style={rise ? { animationDelay: `${Math.min(i + 1, 10) * 45}ms` } : undefined}>
              <div className="dc-sec-in">
                <h2 className="dc-h">
                  <span className="dc-name">{one.label}</span>
                  {one.whole && <span className="dc-whole">{o('structure.whole_service')}</span>}
                  <span className="dc-n">{tn('ops.structure.doc_keys', one.n)}</span>
                  <button type="button" className="dc-skip" data-testid="structure-skip-service" onClick={() => skip(one.id, { site: view.site, service: one.service })}>{o('structure.skip_service')}</button>
                </h2>
                <Block service={one} q={q} out={out} onSkip={(path) => skip(`${one.id}|${path.join('.')}`, { site: view.site, service: one.service, path })} onCopy={() => props.onCopy(one.json, one.label)} />
              </div>
            </section>
          ))}
        </article>
        <nav className="dc-toc" aria-label={o('structure.doc_toc')}>
          <div className="dc-toc-t">{o('structure.doc_toc')}</div>
          {view.services.map((one) => (
            <button key={one.id} type="button" className={cn(current === one.id && 'on')} aria-current={current === one.id ? 'location' : undefined} onClick={() => sections.current.get(one.id)?.scrollIntoView?.({ behavior: motionWanted() ? 'smooth' : 'auto', block: 'start' })}>
              <span>{one.label}</span><b className={cn(one.whole && 'w')}>{one.n}</b>
            </button>
          ))}
        </nav>
      </div>
    </div>
  )
}
