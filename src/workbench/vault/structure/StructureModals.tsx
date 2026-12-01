// 结构对比's centred modals: the base site, site aliases, the 不用补 list, an export's save confirmation, and 重新导入.
import { useState, type ReactElement } from 'react'

import { FIELD_FOCUS, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { o } from '../ops.strings'
import type { StructureMark } from '../opsLocal'
import { StructureModal } from './structureParts'

export function BaseModal(props: { sites: readonly string[]; base: string | null; onPick(site: string): void; onClose(): void }): ReactElement {
  return (
    <StructureModal title={o('structure.base_pick')} onClose={props.onClose} testId="structure-base-modal">
      <p className="st-note">{o('structure.base_lead')}</p>
      <div className="st-base-options" role="radiogroup" aria-label={o('structure.base')}>
        {props.sites.map((site) => (
          <button key={site} type="button" role="radio" aria-checked={site === props.base} className={cn('st-base-opt', site === props.base && 'sel')} data-testid="structure-base-option" onClick={() => props.onPick(site)}>
            <span className="st-radio" aria-hidden="true" /><span className="st-base-code">{site}</span>
          </button>
        ))}
      </div>
    </StructureModal>
  )
}

/** A folder name the engine takes: not empty, no path separator, not hidden. */
const validFolder = (name: string): boolean => name !== '' && name.length <= 200 && !/[/\\]/.test(name) && !name.startsWith('.')

export function AliasModal(props: { aliases: Record<string, string>; onAdd(folder: string, site: string): void; onRemove(folder: string): void; onClose(): void }): ReactElement {
  const [folder, setFolder] = useState('')
  const [site, setSite] = useState('')
  const rows = Object.entries(props.aliases)
  const ok = validFolder(folder.trim()) && site.trim() !== '' && site.trim().length <= 200
  const add = (): void => {
    if (!ok) return
    props.onAdd(folder.trim(), site.trim())
    setFolder(''); setSite('')
  }
  return (
    <StructureModal title={o('structure.alias')} onClose={props.onClose} testId="structure-alias-modal">
      <p className="st-note">{o('structure.alias_note')}</p>
      {rows.length === 0 ? <div className="st-empty-note">{o('structure.alias_empty')}</div> : (
        <div className="st-list">
          {rows.map(([from, to]) => (
            <div key={from} className="st-row" data-testid="structure-alias-row">
              <span className="st-row-key">{from} → {to}<small>{o('structure.alias_row')}</small></span>
              <button type="button" className={ROW_BUTTON} onClick={() => props.onRemove(from)}>{o('structure.alias_remove')}</button>
            </div>
          ))}
        </div>
      )}
      <form className="st-alias-form" onSubmit={(event) => { event.preventDefault(); add() }}>
        <label className="st-field">{o('structure.alias_folder')}<input value={folder} onChange={(event) => setFolder(event.target.value)} autoComplete="off" spellCheck={false} data-testid="structure-alias-folder" className={FIELD_FOCUS} /></label>
        <label className="st-field">{o('structure.alias_site')}<input value={site} onChange={(event) => setSite(event.target.value)} autoComplete="off" spellCheck={false} data-testid="structure-alias-site" className={FIELD_FOCUS} /></label>
        <button type="submit" className={TEXT_BUTTON} disabled={!ok} data-testid="structure-alias-add">{o('structure.alias_add')}</button>
      </form>
    </StructureModal>
  )
}

export function IgnoredModal(props: { marks: readonly StructureMark[]; onRestore(mark: StructureMark): void; onClose(): void }): ReactElement {
  return (
    <StructureModal title={o('structure.ignored')} onClose={props.onClose} testId="structure-ignored-modal">
      {props.marks.length === 0 ? <div className="st-empty-note">{o('structure.ignored_empty')}</div> : (
        <>
          <p className="st-note">{o('structure.ignored_note')}</p>
          <div className="st-list">
            {props.marks.map((mark) => (
              <div key={`${mark.site}|${mark.service}|${(mark.path ?? []).join('.')}|${mark.path ? 1 : 0}`} className="st-row" data-testid="structure-ignored-row">
                <span className="st-row-key">
                  {mark.path ? mark.path.join('.') : o('structure.ignored_whole', { service: mark.service })}
                  <small>{mark.site} · {mark.path ? mark.service : o('structure.ignored_service')}</small>
                </span>
                <button type="button" className={ROW_BUTTON} onClick={() => props.onRestore(mark)}>{o('structure.restore')}</button>
              </div>
            ))}
          </div>
        </>
      )}
    </StructureModal>
  )
}

export interface SaveAsk { kind: 'pdf' | 'md' | 'html' | 'fill'; format: string; name: string; content: string; files?: string }

export function SaveModal(props: { ask: SaveAsk; onSave(): void; onClose(): void }): ReactElement {
  const { ask } = props
  return (
    <StructureModal title={o('structure.save_title')} onClose={props.onClose} testId="structure-save-modal"
      foot={<><button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('structure.cancel')}</button><button type="button" className={PRIMARY_BUTTON} data-testid="structure-save" onClick={props.onSave}>{o('structure.save')}</button></>}>
      <dl className="st-save-grid">
        <dt>{o('structure.save_format')}</dt><dd>{ask.format}</dd>
        <dt>{o('structure.save_name')}</dt><dd className="st-mono">{ask.name}</dd>
        <dt>{o('structure.save_content')}</dt><dd>{ask.content}</dd>
        {ask.files && <><dt>{o('structure.save_files')}</dt><dd className="st-mono">{ask.files}</dd></>}
      </dl>
      <div className="st-save-where">{o(ask.kind === 'pdf' ? 'structure.save_where_pdf' : 'structure.save_where')}</div>
    </StructureModal>
  )
}

export function ImportModal(props: { onPick(zip: boolean): void; onClose(): void }): ReactElement {
  return (
    <StructureModal title={o('structure.reimport')} onClose={props.onClose} testId="structure-import-modal">
      <div className="st-dropzone">
        <p className="st-dropzone-sub">{o('structure.import_lead')}</p>
        <div className="flex flex-wrap justify-center gap-2">
          <button type="button" className={TEXT_BUTTON} onClick={() => props.onPick(false)}>{o('structure.pick_folder')}</button>
          <button type="button" className={TEXT_BUTTON} onClick={() => props.onPick(true)}>{o('structure.pick_zip')}</button>
        </div>
      </div>
    </StructureModal>
  )
}
