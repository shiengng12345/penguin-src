// 对账单: a card per service; inside, the keys as a ledger of blank lines waiting to be filled, blocks folding.
import { useState, type CSSProperties, type ReactElement, type ReactNode } from 'react'

import { cn } from '../../features/workbench/cn'
import { useEntrance } from '../motion'
import { o } from '../ops.strings'
import { tx } from '../../lib/i18n'
import { Chevron, useSkip, type LayoutProps } from './structureParts'
import { isBlock, type Tree, type ViewService } from './structureView'

/** The capped key list fades at the bottom while more rows are below it. */
const fade = (el: Element | null): void => { el?.classList.toggle('ld-more', el.scrollTop + el.clientHeight < el.scrollHeight - 4) }

const leaves = (tree: Tree): number => Object.values(tree).reduce<number>((n, value) => n + (isBlock(value) ? leaves(value) : 1), 0)

export function StructureLedger(props: LayoutProps): ReactElement {
  const { view, filtering } = props
  const q = props.filter.trim().toLowerCase()
  const { out, skip } = useSkip(props.onSkip)
  const [cards, setCards] = useState<Record<string, boolean>>({})
  const [blocks, setBlocks] = useState<Record<string, boolean>>({})
  const rise = useEntrance(view.site, true)

  const tree = (one: ViewService, node: Tree, prefix: string[], depth: number, count: { k: number }): ReactNode[] => Object.entries(node).map(([name, value]) => {
    const path = [...prefix, name]
    const dotted = path.join('.')
    const id = `${one.id}|${dotted}`
    if (isBlock(value)) {
      const key = `${view.site}|${id}`
      const hit = q !== '' && one.keys.some((k) => k.dotted.startsWith(`${dotted}.`) && k.dotted.toLowerCase().includes(q))
      const shown = hit || (blocks[key] ?? depth < 2)
      return (
        <div key={name} className={cn('ld-grp', shown && 'ld-open', out.has(id) && 'is-out')} data-testid="structure-group">
          <div className="ld-row ld-node">
            <button type="button" className="ld-gtoggle" aria-expanded={shown} onClick={() => setBlocks((now) => ({ ...now, [key]: !shown }))}>
              <Chevron className="ld-chev" /><span className="ld-gname">{name}</span><span className="ld-obj">{'{…}'}</span><span className="ld-gn">{leaves(value)}</span>
            </button>
            {/* While filtering, a block's mark would also take the keys the filter hides. */}
            {!filtering && <button type="button" className="ld-skip" data-testid="structure-skip-group" onClick={() => skip(id, { site: view.site, service: one.service, path })}>{o('structure.skip_key')}</button>}
          </div>
          <div className="ld-gbody" inert={!shown}><div className="ld-gin">{tree(one, value, path, depth + 1, count)}</div></div>
        </div>
      )
    }
    return (
      <div key={name} className={cn('ld-row ld-leaf', q !== '' && dotted.toLowerCase().includes(q) && 'ld-hit', out.has(id) && 'is-out')} style={{ '--k': count.k++ } as CSSProperties} data-testid="structure-key" data-path={dotted}>
        <span className="ld-key" title={dotted}>{name}</span>
        <span className={cn('ld-slot', Array.isArray(value) && 'ld-arr')} />
        {Array.isArray(value) && <span className="ld-arrv">[ ]</span>}
        <button type="button" className="ld-skip" data-testid="structure-skip-key" onClick={() => skip(id, { site: view.site, service: one.service, path })}>{o('structure.skip_key')}</button>
      </div>
    )
  })

  return (
    <div className="lay-ledger" data-testid="structure-ledger">
      {view.services.map((one, i) => {
        const key = `${view.site}|${one.id}`
        // A match stays in sight while filtering.
        const shown = filtering || (cards[key] ?? i === 0)
        const toggle = (): void => setCards((now) => ({ ...now, [key]: !shown }))
        return (
          <article key={one.id} className={cn('ld-card', one.whole && 'ld-whole', shown && 'ld-open', rise && 'ld-in', out.has(one.id) && 'is-out')} style={{ '--i': i } as CSSProperties} data-testid="structure-service" data-service={one.service}>
            <div className="ld-head" onClick={(event) => { if (!(event.target as HTMLElement).closest('.ld-acts, .ld-toggle')) toggle() }}>
              <button type="button" className="ld-toggle" aria-expanded={shown} onClick={toggle}>
                <Chevron className="ld-chev" /><span className="ld-name">{one.label}</span>
                {one.whole && <span className="ld-badge">{o('structure.whole_service')}</span>}
              </button>
              <span className="ld-acts">
                <button type="button" className="ld-act" onClick={() => props.onCopy(one.json, one.label)}>{o('structure.copy')}</button>
                <button type="button" className="ld-act ld-act-skip" data-testid="structure-skip-service" onClick={() => skip(one.id, { site: view.site, service: one.service })}>{o('structure.skip_service')}</button>
              </span>
              <span className="ld-count">{tx('ops.structure.ledger_count', { n: <b>{one.n}</b> })}</span>
            </div>
            <div className="ld-body" inert={!shown} onTransitionEnd={(event) => fade(event.currentTarget.firstElementChild)}>
              {/* Measured after every render too: React's className would drop the class. */}
              <div ref={(el) => fade(el)} onScroll={(event) => fade(event.currentTarget)} className={cn('ld-scroll', shown && rise && 'ld-draw')}><div className="ld-tree">{tree(one, one.tree, [], 0, { k: 0 })}</div></div>
            </div>
          </article>
        )
      })}
    </div>
  )
}
