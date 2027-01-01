// The 补齐清单 as a document: every site compared with the base, each service's 补齐 JSON (the object only; the owner asked for no key list). The same markup
// is printed (PDF) from the page and saved as a self-contained HTML file; no script, no outside address.
import type { ReactElement } from 'react'

import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import type { StructureMark } from '../opsLocal'
import type { StructureReport } from './structureApi'
import { otherSites, siteView } from './structureView'

export function StructureDocument(props: { report: StructureReport; marks: readonly StructureMark[] }): ReactElement {
  const { report } = props
  const views = otherSites(report).map((site) => siteView(report, site, props.marks))
  return (
    <article className="sd-doc">
      <h1>{o('structure.document_title', { base: report.base })}</h1>
      <p className="sd-meta">{o('structure.document_meta', { sites: views.map((view) => `${view.site} ${view.total}`).join(' · '), base: report.base })}</p>
      <p className="sd-meta">{o('structure.doc_values')}</p>
      {views.map((view) => (
        <section key={view.site} className="sd-site">
          <h2>{view.total === 0 ? o('structure.document_none', { site: view.site }) : o('structure.document_site', { site: view.site, n: view.total, services: view.services.length })}</h2>
          {view.services.map((one) => (
            <section key={one.id} className="sd-service">
              <h3>{one.label}{one.whole && <span className="sd-whole">{o('structure.whole_service')}</span>}<span className="sd-n">{tn('ops.structure.doc_keys', one.n)}</span></h3>
              <pre>{one.json}</pre>
            </section>
          ))}
        </section>
      ))}
    </article>
  )
}
