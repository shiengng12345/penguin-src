// 交接单: one card, a row per service (biggest first); a row opens in place into its list of keys.
import { useState, type ReactElement } from 'react'

import { cn } from '../../features/workbench/cn'
import { o } from '../ops.strings'
import { useCountUp, useSkip, type LayoutProps } from './structureParts'

export function StructureHandoff(props: LayoutProps): ReactElement {
  const { view, filtering } = props
  const { out, skip } = useSkip(props.onSkip)
  const [open, setOpen] = useState<Record<string, boolean>>({})
  return (
    <section className="lay-handoff" data-testid="structure-handoff">
      <div className="ho-card">
        <header className="ho-head">
          <h2>{o('structure.handoff_title', { site: view.site })}</h2>
          <small>{o('structure.handoff_sub', { n: view.services.length, whole: view.whole })}</small>
        </header>
        <div className="ho-cols" aria-hidden="true">
          <span>{o('structure.handoff_service')}</span><span>{o('structure.handoff_note')}</span><span className="ho-r">{o('structure.handoff_keys')}</span><span />
        </div>
        {view.services.map((one, i) => {
          const id = `${view.site}|${one.id}`
          // A match stays in sight while filtering.
          const shown = filtering || Boolean(open[id])
          return (
            <article key={one.id} className={cn('ho-svc', out.has(one.id) && 'is-out')} data-testid="structure-service" data-service={one.service}>
              <button type="button" className="ho-row" aria-expanded={shown} aria-controls={`ho-p-${i}`} onClick={() => setOpen((now) => ({ ...now, [id]: !shown }))}>
                <span className="ho-name">{one.label}</span>
                {one.whole ? <span className="ho-whole">{o('structure.whole_service')}</span> : <span />}
                <span className="ho-n ho-r"><CountUp n={one.n} /></span>
                <i className="ho-chev" aria-hidden="true" />
              </button>
              <div id={`ho-p-${i}`} className={cn('ho-panel', shown && 'open')} inert={!shown}>
                <div className="ho-inner">
                  <div className="ho-sheet">
                    <div className="ho-khead"><span>{o('structure.handoff_key')}</span><button type="button" data-testid="structure-skip-service" onClick={() => skip(one.id, { site: view.site, service: one.service })}>{o('structure.skip_service')}</button></div>
                    <div className="ho-keys">
                      {one.keys.map((key) => {
                        const keyId = `${one.id}|${key.dotted}`
                        return (
                          <div key={key.dotted} className={cn('ho-key', out.has(keyId) && 'is-out')} data-testid="structure-key" data-path={key.dotted}>
                            <code>{key.path.length > 1 && <span className="hk-pre">{key.path.slice(0, -1).map((seg) => `${seg}.`).join('')}</span>}<b>{key.leaf}</b></code>
                            <button type="button" data-testid="structure-skip-key" onClick={() => skip(keyId, { site: view.site, service: one.service, path: key.path })}>{o('structure.skip_key')}</button>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                </div>
              </div>
            </article>
          )
        })}
        <footer className="ho-foot">{o('structure.handoff_foot')}</footer>
      </div>
    </section>
  )
}

/** A row's count, counting up from 0 when the site is first shown. */
function CountUp(props: { n: number }): ReactElement {
  return <>{useCountUp(props.n, 0)}</>
}
