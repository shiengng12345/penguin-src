// 结构对比 (补齐清单): SRE's keys-only Vault export, picked as a folder or .zip, read by the engine
// (src-tauri/src/config_structure) against the base site the owner picks, and shown as what each other site must add.
// Works offline, with no Vault connection. Nothing about an export is kept: only the base site, the aliases, the
// 不用补 marks and the 样子 (opsLocal `structure`), and the path picked, in memory, until Penguin closes.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { createPortal } from 'react-dom'
import { renderToStaticMarkup } from 'react-dom/server'
import { Ban, Copy, Download, Folder, ListChecks, Search, Upload, X } from 'lucide-react'

import { EmptyScene, notify, PRIMARY_BUTTON, Segmented, TEXT_BUTTON, usePinned } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { copyTextToClipboard } from '../../lib/clipboard'
import { languageTag, tn } from '../../lib/i18n'
import { motionWanted, useEntrance } from '../motion'
import { o, useOpsLanguage, type OpsKey } from '../ops.strings'
import { STRUCTURE_LOOKS, STRUCTURE_SETTINGS_EVENT, structureSettings, writeStructureLocal, type StructureLook, type StructureMark } from '../opsLocal'
import { errorCode, errorOf, loadReport, pickExport, printReport, saveFill, saveText, type StructureReport, type StructureRequest } from './structureApi'
import { StructureDoc } from './StructureDoc'
import { StructureDocument } from './StructureDocument'
import docCss from './structureDocument.css?raw'
import { StructureHandoff } from './StructureHandoff'
import { StructureLedger } from './StructureLedger'
import { AliasModal, BaseModal, IgnoredModal, ImportModal, SaveModal, type SaveAsk } from './StructureModals'
import { useCountUp, type LayoutProps } from './structureParts'
import { StructureVolume } from './StructureVolume'
import { findingCards, findingsOf, otherSites, sameMark, siteView, sreText, structureMarkdown, type FindingCard } from './structureView'
import './structure.css'
import './structureDocument.css'

/** The export picked last: memory only (gone when Penguin closes), so leaving the page and coming back reloads it. */
let lastPath: string | null = null
export const resetStructurePageForTests = (): void => { lastPath = null }

const LAYOUTS: Record<StructureLook, (props: LayoutProps) => ReactElement> = { volume: StructureVolume, handoff: StructureHandoff, ledger: StructureLedger, doc: StructureDoc }
const LOOK_LABEL: Record<StructureLook, OpsKey> = { volume: 'structure.look_volume', handoff: 'structure.look_handoff', ledger: 'structure.look_ledger', doc: 'structure.look_doc' }
type ExportKind = SaveAsk['kind']
const EXPORTS: Array<{ kind: ExportKind; name: OpsKey; what: OpsKey }> = [
  { kind: 'pdf', name: 'structure.export_pdf', what: 'structure.export_pdf_what' },
  { kind: 'md', name: 'structure.export_md', what: 'structure.export_md_what' },
  { kind: 'html', name: 'structure.export_html', what: 'structure.export_html_what' },
  { kind: 'fill', name: 'structure.export_fill', what: 'structure.export_fill_what' },
]
/** 其他发现 lists at most this many of each kind; the exports carry every one. */
const FINDINGS_SHOWN = 30

const escapeHtml = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

interface Toast { id: number; text: string; undo?: () => void }

export function StructurePage(): ReactElement {
  useOpsLanguage()
  const [settings, setSettings] = useState(structureSettings)
  useEffect(() => {
    const read = (): void => setSettings(structureSettings())
    window.addEventListener(STRUCTURE_SETTINGS_EVENT, read)
    return () => window.removeEventListener(STRUCTURE_SETTINGS_EVENT, read)
  }, [])
  const [path, setPath] = useState(lastPath)
  const [nonce, setNonce] = useState(0)
  const [report, setReport] = useState<StructureReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [siteChoice, setSiteChoice] = useState<string | null>(null)
  const [filter, setFilter] = useState('')
  const [modal, setModal] = useState<'base' | 'alias' | 'ignored' | 'import' | null>(null)
  const [ask, setAsk] = useState<SaveAsk | null>(null)
  const [menu, setMenu] = useState(false)
  const [findings, setFindings] = useState(false)
  const [dropped, setDropped] = useState(false)
  const [toast, setToast] = useState<Toast | null>(null)
  const [bump, setBump] = useState(0)
  const runs = useRef(0)

  // Read again whenever what the engine is given changes (a mark, the base, an alias, a new pick); the last report
  // stays on screen meanwhile. A base no longer in the export (UNKNOWN_BASE) is asked for again, never guessed.
  const given = JSON.stringify([settings.base, settings.aliases, settings.ignored])
  useEffect(() => {
    if (path === null) return
    const run = ++runs.current
    const req: StructureRequest = { path, base: settings.base ?? undefined, aliases: settings.aliases, ignored: settings.ignored }
    setLoading(true)
    loadReport(req)
      .catch((e: unknown) => (errorCode(e) === 'UNKNOWN_BASE' && req.base !== undefined ? loadReport({ ...req, base: undefined }) : Promise.reject(e)))
      .then((next) => { if (run === runs.current) { setReport(next); setError(null) } })
      .catch((e: unknown) => { if (run === runs.current) { setReport(null); setError(errorOf(e)) } })
      .finally(() => { if (run === runs.current) setLoading(false) })
    // `given` stands for the settings the engine takes (their identity changes on every read).
  }, [path, nonce, given])

  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(null), toast.undo ? 6000 : 2400)
    return () => window.clearTimeout(timer)
  }, [toast])

  const pick = async (zip: boolean): Promise<void> => {
    setModal(null); setDropped(false)
    try {
      const chosen = await pickExport(zip)
      if (!chosen) return
      lastPath = chosen
      setPath(chosen); setNonce((n) => n + 1); setSiteChoice(null); setFilter('')
    } catch (e) { notify('error', errorOf(e)) }
  }

  const marks = settings.ignored
  const others = useMemo(() => (report ? otherSites(report) : []), [report])
  const site = siteChoice !== null && others.includes(siteChoice) ? siteChoice : others[0] ?? null
  const full = useMemo(() => (report && site ? siteView(report, site, marks) : null), [report, site, marks])
  const view = useMemo(() => (report && site && filter.trim() ? siteView(report, site, marks, filter) : full), [report, site, marks, filter, full])
  const counts = useMemo(() => Object.fromEntries(others.map((one) => [one, report ? siteView(report, one, marks).total : 0])), [others, report, marks])
  const hero = useCountUp(full?.total ?? 0)
  const look = settings.layout
  const band = usePinned<HTMLElement>(filter, look)
  const swap = useEntrance(`${look}|${site ?? ''}`)
  const pill = useEntrance(bump)
  const chosen = report?.baseChosen === true

  const addMark = (mark: StructureMark): void => {
    if (marks.some((one) => sameMark(one, mark))) return
    const label = view?.services.find((one) => one.service === mark.service)?.label ?? mark.service
    writeStructureLocal((now) => ({ ...now, ignored: [...(now.ignored ?? []), mark] }))
    setBump((n) => n + 1)
    setToast({ id: Date.now(), text: o('structure.skipped_toast', { what: mark.path ? `${label} · ${mark.path.join('.')}` : o('structure.skipped_service', { service: label }) }), undo: () => removeMark(mark) })
  }
  const removeMark = (mark: StructureMark): void => {
    writeStructureLocal((now) => ({ ...now, ignored: (now.ignored ?? []).filter((one) => !sameMark(one, mark)) }))
    setBump((n) => n + 1)
  }
  const copy = (text: string, what: string): void => {
    copyTextToClipboard(text).then(() => notify('success', o('structure.copied', { what })), () => notify('error', o('structure.copy_failed')))
  }

  const request = (): StructureRequest => ({ path: path ?? '', base: chosen && report ? report.base : undefined, aliases: settings.aliases, ignored: marks })
  const reportName = (): string => o('structure.file_report', { base: report?.base ?? '' })
  const askSave = (kind: ExportKind): void => {
    setMenu(false)
    if (!report || !site || !full) return
    const spec = EXPORTS.find((one) => one.kind === kind)!
    // Only the marks this save leaves out: this site's for 补齐文件, the compared sites' for the others.
    const left = (n: number): string => (n > 0 ? o('structure.save_content_ignored', { n }) : '')
    if (kind === 'fill') {
      const names = full.services.map((one) => `${one.service}.json`)
      setAsk({ kind, format: `${o(spec.name)} · ${o('structure.export_fill_long')}`, name: `${o('structure.file_fill', { base: report.base, site })}/`,
        content: o('structure.save_content_site', { site, n: full.total, services: full.services.length }) + left(marks.filter((one) => one.site === site).length),
        files: names.length > 3 ? o('structure.save_files_more', { files: names.slice(0, 3).join(', '), n: names.length }) : names.join(', ') })
      return
    }
    const list = others.map((one) => `${one} ${counts[one] ?? 0}`).join(' · ')
    setAsk({ kind, format: `${o(spec.name)} · ${o(spec.what)}`, name: `${reportName()}.${kind}`, content: o('structure.save_content_all', { list, base: report.base }) + left(marks.filter((one) => others.includes(one.site)).length) })
  }
  const save = async (): Promise<void> => {
    const kind = ask?.kind
    setAsk(null)
    if (!kind || !report || !site) return
    try {
      if (kind === 'pdf') { await printReport(); return }
      if (kind === 'fill') {
        const saved = await saveFill(request(), site, o('structure.file_fill', { base: report.base, site }))
        if (saved) notify('success', o('structure.saved_fill', { files: saved.files, dir: saved.dir }))
        return
      }
      const title = reportName()
      const text = kind === 'md' ? structureMarkdown(report, marks)
        // i18n-ignore: the HTML file's own markup
        : `<!doctype html><html lang="${languageTag()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>${docCss}</style></head><body>${renderToStaticMarkup(<StructureDocument report={report} marks={marks} />)}</body></html>`
      const saved = await saveText(`${title}.${kind}`, kind, text)
      if (saved) notify('success', o('structure.saved', { path: saved }))
    } catch (e) { notify('error', errorOf(e)) }
  }

  useEffect(() => {
    if (!menu) return
    const away = (event: MouseEvent): void => { if (!(event.target as HTMLElement).closest('.st-menu-anchor')) setMenu(false) }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') setMenu(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
  }, [menu])

  const hints = (report?.renameHints ?? []).filter((hint) => settings.aliases[hint.folder] === undefined)
  const Layout = LAYOUTS[look]
  const found = report && site ? findingsOf(report, site) : null
  const cards = found && report && site ? findingCards(found, site, report.base) : []

  const pickers = (
    <div className="flex flex-wrap justify-center gap-2">
      <button type="button" className={PRIMARY_BUTTON} data-testid="structure-pick-folder" onClick={() => void pick(false)}><Folder aria-hidden="true" />{o('structure.pick_folder')}</button>
      <button type="button" className={TEXT_BUTTON} data-testid="structure-pick-zip" onClick={() => void pick(true)}>{o('structure.pick_zip')}</button>
    </div>
  )

  let main: ReactElement
  if (!report && error) {
    main = (
      <section className="st-folio st-error" role="alert" data-testid="structure-error">
        <h2>{o('structure.error_title')}</h2>
        <p>{error}</p>
        {pickers}
      </section>
    )
  } else if (!report && path !== null) {
    main = <div className="st-loading" role="status" data-testid="structure-loading">{o('structure.loading')}</div>
  } else if (!report || !site || !full || !view) {
    main = (
      <div className="st-empty" data-testid="structure-empty">
        <EmptyScene title={o('structure.empty_title')} lead={o('structure.empty_lead')}
          steps={[{ title: o('structure.step_1'), text: o('structure.step_1_text') }, { title: o('structure.step_2'), text: o('structure.step_2_text') }, { title: o('structure.step_3'), text: o('structure.step_3_text') }]}>
          {report && others.length === 0 ? <p className="st-note">{o('structure.one_site')}</p> : pickers}
        </EmptyScene>
      </div>
    )
  } else {
    main = (
      <main className="st-folio" data-testid="structure-report">
        <section className="st-masthead">
          <div className="st-masthead-top">
            <div className="st-compare-rail">
              <button type="button" className="st-base-trigger" data-testid="structure-base" onClick={() => setModal('base')}>
                <span className="st-base-label">{o('structure.base')}</span>
                <span className={cn('st-base-code', !chosen && 'is-unchosen')}>{chosen ? report.base : o('structure.base_unchosen')}</span>
                <svg width="13" height="13" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
              </button>
              {chosen && <>
                <span className="st-rail-arrow" aria-hidden="true">→</span>
                <Segmented label={o('structure.sites_aria')} value={site} onChange={(next) => { setSiteChoice(next) }} testId="structure-sites"
                  options={others.map((one) => ({ value: one, label: <span className="st-site-tab"><span className="st-mono">{one}</span><span className={cn('st-site-n', one === site && 'is-on')}>{counts[one]}</span></span> }))} />
              </>}
            </div>
            {chosen && (
              <div className="st-primary-actions">
                <button type="button" className={TEXT_BUTTON} data-testid="structure-copy-sre" onClick={() => copy(sreText(full), tn('ops.structure.copied_sre', full.total, { site }))}><Copy aria-hidden="true" />{o('structure.copy_sre')}</button>
                <div className="st-menu-anchor">
                  <button type="button" className={PRIMARY_BUTTON} aria-haspopup="menu" aria-expanded={menu} data-testid="structure-export" onClick={() => setMenu(!menu)}><Download aria-hidden="true" />{o('structure.export')}</button>
                  {menu && (
                    <div className="st-menu pg-pop-in" role="menu" data-testid="structure-export-menu">
                      {EXPORTS.map((one) => (
                        <div key={one.kind} className={cn(one.kind === 'fill' && 'st-menu-sep')}>
                          <button type="button" role="menuitem" data-testid={`structure-export-${one.kind}`} onClick={() => askSave(one.kind)}><span>{o(one.name)}</span><em>{o(one.what)}</em></button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
          {hints.map((hint) => (
            <div key={`${hint.folder}|${hint.maybeSite}`} className="st-hint" data-testid="structure-rename-hint">
              <span>{o('structure.hint_rename', { folder: hint.folder, site: hint.maybeSite })}</span>
              <button type="button" className="st-mini" onClick={() => writeStructureLocal((now) => ({ ...now, aliases: { ...(now.aliases ?? {}), [hint.folder]: hint.maybeSite } }))}>{o('structure.hint_set_alias')}</button>
            </div>
          ))}
          {chosen ? (
            <div className="st-hero">
              <div className="st-hero-wrap"><span className="st-hero-number" data-testid="structure-total">{hero}</span><span className="st-hero-unit">{o('structure.hero_unit')}</span></div>
              <div className="st-facts">
                <span>{tn('ops.structure.fact_services', full.services.length)}</span>
                {full.whole > 0 && <><span className="st-divider" /><span className="st-fact-whole"><span className="st-dot" />{o('structure.fact_whole', { n: full.whole })}</span></>}
                <span className="st-divider" /><span>{o('structure.fact_base')} <span className="st-mono st-strong">{report.base}</span></span>
              </div>
            </div>
          ) : (
            <div className="st-base-prompt" data-testid="structure-base-prompt">
              <h2>{o('structure.base_prompt_title')}</h2>
              <p>{o('structure.base_prompt', { n: report.sites.length })}</p>
              <div className="flex flex-wrap gap-2">
                {report.sites.map((one) => <button key={one} type="button" className={TEXT_BUTTON} data-testid="structure-base-choice" onClick={() => writeStructureLocal((now) => ({ ...now, base: one }))}><span className="st-mono">{one}</span></button>)}
              </div>
            </div>
          )}
        </section>
        {chosen && <>
          <section ref={band} className="st-toolband">
            <div className="st-search">
              <label className="st-search-label" htmlFor="structure-filter"><Search aria-hidden="true" />{o('structure.filter')}</label>
              <div className="st-search-box">
                <input id="structure-filter" type="text" value={filter} onChange={(event) => setFilter(event.target.value)} autoComplete="off" spellCheck={false} data-testid="structure-filter" />
                <button type="button" className={cn('st-search-clear', filter && 'on')} aria-label={o('structure.filter_clear')} tabIndex={filter ? 0 : -1} onClick={() => setFilter('')}><X aria-hidden="true" /></button>
              </div>
            </div>
            <div className="st-look">
              <span className="st-look-caption" aria-hidden="true">{o('structure.look')}</span>
              <Segmented label={o('structure.look')} value={look} testId="structure-look" onChange={(next) => writeStructureLocal((now) => ({ ...now, layout: next }))}
                options={STRUCTURE_LOOKS.map((one) => ({ value: one, label: o(LOOK_LABEL[one]) }))} />
            </div>
          </section>
          <section className={cn('st-stage', loading && 'is-loading')} data-look={look}>
            <div key={`${look}|${site}`} className={cn(swap && 'pg-swap-fade')}>
              {view.services.length === 0
                ? (
                  <div className="st-stage-empty" data-testid="structure-stage-empty">
                    <strong>{filter.trim() ? o('structure.no_match') : o('structure.nothing_missing', { site })}</strong>
                    {filter.trim() ? o('structure.no_match_text') : o('structure.nothing_missing_text', { base: report.base })}
                  </div>
                )
                : <Layout view={view} filter={filter} filtering={filter.trim() !== ''} onSkip={addMark} onCopy={copy} />}
            </div>
          </section>
        </>}
      </main>
    )
  }

  return (
    <div className="pg-structure" data-testid="structure-page"
      onDragOver={(event) => { event.preventDefault() }}
      onDrop={(event) => { event.preventDefault(); setDropped(true) }}>
      <header className="st-desk-bar">
        <div className="st-brand">
          <span className="st-brand-mark" aria-hidden="true"><ListChecks /></span>
          <span className="st-brand-title">{o('structure.title')}</span>
          <span className="st-brand-sep" aria-hidden="true" />
          <span className="st-brand-meta">{o('structure.meta')}</span>
        </div>
        <div className="st-desk-actions">
          <button type="button" className="st-desk-btn" data-testid="structure-alias" onClick={() => setModal('alias')}><Folder aria-hidden="true" />{o('structure.alias')}</button>
          <button type="button" className="st-desk-btn" data-testid="structure-ignored" onClick={() => setModal('ignored')}>
            <Ban aria-hidden="true" />{o('structure.ignored')}<span className={cn('st-count-pill', marks.length > 0 && 'has', pill && motionWanted() && 'bump')} data-testid="structure-ignored-count">{marks.length}</span>
          </button>
          <button type="button" className="st-desk-btn" data-testid="structure-reimport" onClick={() => setModal('import')}><Upload aria-hidden="true" />{o('structure.reimport')}</button>
        </div>
      </header>
      {dropped && <p className="st-drop-note pg-pop-in" role="status" data-testid="structure-drop-note">{o('structure.drop_use_picker')}</p>}
      {main}
      {report && found && chosen && (
        <section className={cn('st-findings', findings && 'open')} data-testid="structure-findings">
          <button type="button" className="st-findings-toggle" aria-expanded={findings} onClick={() => setFindings(!findings)}>
            <span className="st-findings-left">
              <svg className="st-findings-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18l6-6-6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
              <span className="st-findings-title">{o('structure.findings')}</span>
            </span>
            <span className="st-findings-summary">
              <span>{o('structure.findings_extra')} <strong>{found.extraTotal}</strong></span>
              <span>{o('structure.findings_near')} <strong>{tn('ops.structure.findings_groups', found.near.length)}</strong></span>
            </span>
          </button>
          <div className="st-findings-collapse">
            <div className="st-findings-inner" inert={!findings}>
              <div className="st-findings-body">
                {cards.map((card) => <Finding key={card.title} card={card} />)}
              </div>
            </div>
          </div>
        </section>
      )}
      {modal === 'base' && report && <BaseModal sites={report.sites} base={chosen ? report.base : null} onClose={() => setModal(null)}
        onPick={(one) => { setModal(null); setSiteChoice(null); writeStructureLocal((now) => ({ ...now, base: one })) }} />}
      {modal === 'alias' && <AliasModal aliases={settings.aliases} onClose={() => setModal(null)}
        onAdd={(folder, to) => writeStructureLocal((now) => ({ ...now, aliases: { ...(now.aliases ?? {}), [folder]: to } }))}
        onRemove={(folder) => writeStructureLocal((now) => ({ ...now, aliases: Object.fromEntries(Object.entries(now.aliases ?? {}).filter(([from]) => from !== folder)) }))} />}
      {modal === 'ignored' && <IgnoredModal marks={marks} onRestore={removeMark} onClose={() => setModal(null)} />}
      {modal === 'import' && <ImportModal onPick={(zip) => void pick(zip)} onClose={() => setModal(null)} />}
      {ask && <SaveModal ask={ask} onSave={() => void save()} onClose={() => setAsk(null)} />}
      {toast && (
        <div key={toast.id} className="st-toast pg-toast" role="status" data-testid="structure-toast">
          <span className="st-toast-msg">{toast.text}</span>
          {toast.undo && <button type="button" className="st-toast-undo" data-testid="structure-undo" onClick={() => { const undo = toast.undo; setToast(null); undo?.() }}>{o('structure.undo')}</button>}
        </div>
      )}
      {/* What 导出 › PDF prints: shown only on paper (structure.css hides the app then). */}
      {report && chosen && createPortal(<div className="pg-structure-print"><StructureDocument report={report} marks={marks} /></div>, document.body)}
    </div>
  )
}

function Finding(props: { card: FindingCard }): ReactElement {
  const { card } = props
  return (
    <div className="st-finding" data-testid="structure-finding">
      <div className="st-finding-head"><h3>{card.title}</h3><span className="st-finding-num">{card.count}</span></div>
      <p className="st-finding-desc">{card.desc}</p>
      {card.items.length === 0 ? <p className="st-finding-desc">{o('structure.findings_none')}</p> : (
        <div className="st-finding-list">
          {card.items.slice(0, FINDINGS_SHOWN).map((item, i) => <div key={i} className="st-finding-item"><span className="st-finding-key">{item.key}</span><span className="st-finding-site">{item.side}</span></div>)}
        </div>
      )}
      {card.items.length > FINDINGS_SHOWN && <div className="st-finding-more">{o('structure.findings_more', { n: card.items.length - FINDINGS_SHOWN })}</div>}
    </div>
  )
}
