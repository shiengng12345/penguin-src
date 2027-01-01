// 卷册: a ribbon of the services (biggest first, a bar for their size) over an accordion of them; inside, the keys in
// cards by top-level block, or the 补齐 JSON as source.
import { useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'
import { motionWanted, useEntrance } from '../motion'
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import { Chevron, useSkip, type LayoutProps } from './structureParts'
import type { ViewKey, ViewService } from './structureView'

const TOKEN = /("(?:[^"\\]|\\.)*")(\s*:)?|([{}[\],:])/g

/** One line of JSON, names, texts and punctuation coloured. */
function jsonLine(line: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  for (const m of line.matchAll(TOKEN)) {
    out.push(line.slice(last, m.index))
    if (m[1]) out.push(m[2] ? <span key={m.index}><span className="vol-ck">{m[1]}</span><span className="vol-cp">{m[2]}</span></span> : <span key={m.index} className="vol-cs">{m[1]}</span>)
    else out.push(<span key={m.index} className="vol-cp">{m[3]}</span>)
    last = m.index + m[0].length
  }
  out.push(line.slice(last))
  return out
}

function groupsOf(service: ViewService): Array<{ name: string; keys: ViewKey[] }> {
  const map = new Map<string, ViewKey[]>()
  for (const key of service.keys) map.set(key.group, [...(map.get(key.group) ?? []), key])
  const top = map.get('')
  return [...(top ? [{ name: '', keys: top }] : []), ...[...map].filter(([name]) => name !== '').map(([name, keys]) => ({ name, keys }))]
}

export function StructureVolume(props: LayoutProps): ReactElement {
  const { view, filtering } = props
  const { out, skip } = useSkip(props.onSkip)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  const [mode, setMode] = useState<Record<string, 'tree' | 'json'>>({})
  const [sweep, setSweep] = useState<string | null>(null)
  const stagger = useEntrance(view.site, true)
  const sections = useRef(new Map<string, HTMLElement>())
  const id = (one: ViewService): string => `${view.site}|${one.id}`
  const isOpen = (one: ViewService, i: number): boolean => filtering || (open[id(one)] ?? i === 0)
  const max = Math.max(1, ...view.services.map((one) => one.n))
  const every = view.services.every((one, i) => isOpen(one, i))
  const mark = (path?: string[]) => (one: ViewService) => ({ site: view.site, service: one.service, ...(path ? { path } : {}) })
  const delay = (ms: number): CSSProperties | undefined => (stagger ? { animationDelay: `${ms}ms` } : undefined)

  const jump = (one: ViewService, i: number): void => {
    if (!isOpen(one, i)) setOpen((now) => ({ ...now, [id(one)]: true }))
    sections.current.get(one.id)?.scrollIntoView?.({ behavior: motionWanted() ? 'smooth' : 'auto', block: 'start' })
    setSweep(null)
    requestAnimationFrame(() => setSweep(one.id))
  }

  return (
    <div className="lay-volume" data-testid="structure-volume">
      <div className="vol-top">
        <span className="vol-sum">{o('structure.services_keys', { services: view.services.length, n: view.total })}</span>
        <button type="button" className="vol-all" onClick={() => setOpen(Object.fromEntries(view.services.map((one) => [id(one), !every])))}>
          {o(every ? 'structure.collapse_all' : 'structure.expand_all')}
        </button>
      </div>
      <nav className="vol-ribbon" aria-label={o('structure.ribbon_aria')}>
        {view.services.map((one, i) => (
          <button key={one.id} type="button" className={cn('vol-chip', one.whole && 'is-whole', isOpen(one, i) && 'is-open', !stagger && 'is-still')} style={delay(Math.min(i * 18, 240))} onClick={() => jump(one, i)}>
            {one.whole && <span className="vol-dot" aria-hidden="true" />}
            <span className="vol-chip-name">{one.label}</span><span className="vol-chip-n">{one.n}</span>
            <span className="vol-chip-bar" style={{ width: `${Math.max(10, Math.round((one.n / max) * 100))}%` }} />
          </button>
        ))}
      </nav>
      <div className="vol-list">
        {view.services.map((one, i) => {
          const shown = isOpen(one, i)
          const look = mode[id(one)] ?? 'tree'
          const toggle = (): void => setOpen((now) => ({ ...now, [id(one)]: !shown }))
          const groups = groupsOf(one)
          return (
            <section key={one.id} ref={(el) => { if (el) sections.current.set(one.id, el); else sections.current.delete(one.id) }} data-testid="structure-service" data-service={one.service}
              className={cn('vol-sec', one.whole && 'is-whole', shown && 'is-open', sweep === one.id && 'is-sweep', out.has(one.id) && 'is-out', !stagger && 'is-still')} style={delay(Math.min(i * 30, 360))}>
              <div className="vol-head" role="button" tabIndex={0} aria-expanded={shown} onClick={(event) => { if (!(event.target as HTMLElement).closest('.vol-acts')) toggle() }}
                onKeyDown={(event) => { if ((event.key === 'Enter' || event.key === ' ') && event.target === event.currentTarget) { event.preventDefault(); toggle() } }}>
                <Chevron className="vol-chev" />
                <span className="vol-rank">{String(i + 1).padStart(2, '0')}</span>
                <span className="vol-name">{one.label}</span>
                {one.whole && <span className="vol-tag">{o('structure.whole_service')}</span>}
                <span className="vol-spacer" />
                <span className="vol-meter" aria-hidden="true"><span style={{ width: `${Math.max(8, Math.round((one.n / max) * 100))}%` }} /></span>
                <span className="vol-n">{tn('ops.structure.items', one.n)}</span>
                <span className="vol-acts">
                  <button type="button" className="vol-btn" onClick={() => props.onCopy(one.json, one.label)}>{o('structure.copy')}</button>
                  <button type="button" className="vol-btn is-danger" data-testid="structure-skip-service" onClick={() => skip(one.id, mark()(one))}>{o('structure.skip_service')}</button>
                </span>
              </div>
              <div className="vol-collapse">
                <div className="vol-inner" inert={!shown}>
                  <div className="vol-body">
                    <div className="vol-seg" role="group" aria-label={o('structure.view_aria')}>
                      <button type="button" aria-pressed={look === 'tree'} onClick={() => setMode((now) => ({ ...now, [id(one)]: 'tree' }))}>{o('structure.view_tree')}</button>
                      <button type="button" aria-pressed={look === 'json'} onClick={() => setMode((now) => ({ ...now, [id(one)]: 'json' }))}>{o('structure.view_json')}</button>
                    </div>
                    {(look === 'json'
                      ? <pre className="vol-json">{JSON.stringify(one.tree, null, 2).split('\n').map((line, n) => <span key={n} className="vol-line"><span className="vol-ln">{n + 1}</span>{jsonLine(line)}{'\n'}</span>)}</pre>
                      : (
                        <div className="vol-grid">
                          {groups.map((group) => {
                            const groupKey = `${one.id}|${group.name}`
                            return (
                              <div key={group.name} className={cn('vol-card', (group.keys.length > 8 || groups.length === 1) && 'is-full', out.has(groupKey) && 'is-out')} data-testid="structure-group">
                                <div className="vol-card-head">
                                  <span className={cn('vol-card-name', !group.name && 'is-root')}>{group.name || o('structure.top_keys')}</span>
                                  <span className="vol-card-n">{tn('ops.structure.items', group.keys.length)}</span>
                                  {/* While filtering, a block's mark would also take the keys the filter hides. */}
                                  {group.name && !filtering && <button type="button" className="vol-skip" data-testid="structure-skip-group" onClick={() => skip(groupKey, mark([group.name])(one))}>{o('structure.skip_group')}</button>}
                                </div>
                                {group.keys.map((key) => {
                                  const rel = group.name ? key.path.slice(1) : key.path
                                  const keyId = `${one.id}|${key.dotted}`
                                  return (
                                    <div key={key.dotted} className={cn('vol-key', out.has(keyId) && 'is-out')} data-testid="structure-key" data-path={key.dotted}>
                                      <span className="vol-kname"><span className="vol-kpar">{rel.slice(0, -1).map((seg) => `${seg}.`).join('')}</span><span className="vol-kleaf">{key.leaf}</span></span>
                                      <span className={cn('vol-pill', key.kind !== 'string' && 'is-arr')}>{key.kind === 'list' ? '[]' : key.kind === 'object' ? '{}' : '""'}</span>
                                      <button type="button" className="vol-skip" data-testid="structure-skip-key" onClick={() => skip(keyId, mark(key.path)(one))}>{o('structure.skip_key')}</button>
                                    </div>
                                  )
                                })}
                              </div>
                            )
                          })}
                        </div>
                      ))}
                  </div>
                </div>
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}
