// Settings › 连接与凭据: which Grafana dashboard a log's 「在 Grafana 打开」 opens, and which of that dashboard's
// variables an app's namespace and name go into. Nothing is preset: the choices come from Grafana (its dashboards,
// then the picked dashboard's variables), and until the owner sets one logs do not offer it.
import { useEffect, useState, type ReactElement } from 'react'

import { Field, INPUT, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, notify } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { SYSTEM_TONE, systemIcon } from '../ConnectionPanel'
import { useEntrance, useSettle } from '../motion'
import { errorText, grafanaArgoLink, grafanaDashboard, grafanaSearch, setGrafanaArgoLink, type GrafanaArgoLink, type GrafanaHit } from '../opsApi'
import { o } from '../ops.strings'
import { readVariables, type GrafanaVar } from './grafanaVars'

const SELECT = cn(INPUT, 'h-8 bg-card text-[12.5px]')
const NAMESPACE = 'namespaceVar' // i18n-ignore: a field name
const NAME = 'nameVar' // i18n-ignore: a field name

export function GrafanaArgoLinkCard(props: { /** Grafana has an address and a token: its dashboards can be listed. */ ready: boolean }): ReactElement {
  const [link, setLink] = useState<GrafanaArgoLink | null | undefined>(undefined)
  const [hits, setHits] = useState<GrafanaHit[] | null>(null)
  const [draft, setDraft] = useState<GrafanaArgoLink | null>(null)
  const [vars, setVars] = useState<GrafanaVar[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => { grafanaArgoLink().then((found) => setLink(found ?? null), () => setLink(null)) }, [])
  useEffect(() => { if (props.ready && (draft || link)) grafanaSearch(undefined, 5000).then(setHits, (failure: unknown) => setError(errorText(failure))) }, [props.ready, draft !== null, link]) // eslint-disable-line react-hooks/exhaustive-deps
  const uid = draft?.dashboardUid ?? ''
  useEffect(() => {
    setVars(null)
    if (!uid) return
    let live = true
    grafanaDashboard(uid).then((found) => { if (live) setVars(readVariables(found.dashboard).filter((v) => v.type !== 'datasource' && v.type !== 'constant')) }, (failure: unknown) => { if (live) setError(errorText(failure)) })
    return () => { live = false }
  }, [uid])

  // Saving (or clearing): the button pressed carries a moving light, and shakes when it did not go through. The form
  // opens like the other connection forms on the page; what was saved then swaps in where the form was. Each entrance
  // comes off once it has played.
  const [saving, setSaving] = useState<null | 'save' | 'clear'>(null)
  const saveLook = useSettle(saving === 'save', error !== null)
  const clearLook = useSettle(saving === 'clear', error !== null)
  const moved = useEntrance(draft !== null)
  const noVarsIn = useEntrance(vars !== null && vars.length === 0) ? 'pg-message-in' : undefined
  const errorIn = useEntrance(error) ? 'pg-message-in' : undefined
  const save = (next: GrafanaArgoLink | null): void => {
    setError(null)
    setSaving(next ? 'save' : 'clear')
    setGrafanaArgoLink(next).then((saved) => { setLink(saved ?? null); setDraft(null); notify('success', o(next ? 'creds.saved' : 'grafana.link.cleared')) }, (failure: unknown) => setError(errorText(failure))).finally(() => setSaving(null))
  }
  const titleOf = (one: string): string => hits?.find((h) => h.uid === one)?.title ?? o('grafana.link.unknown', { uid: one })
  const varSelect = (label: string, key: 'namespaceVar' | 'nameVar'): ReactElement => (
    <label className="flex min-w-[160px] flex-1 flex-col gap-1 text-xs text-muted-foreground">{label}
      <select className={SELECT} value={draft![key]} disabled={!vars || vars.length === 0} onChange={(event) => setDraft({ ...draft!, [key]: event.target.value })} data-testid={`grafana-link-${key}`}>
        <option value="">{o('grafana.link.choose')}</option>
        {(vars ?? []).map((v) => <option key={v.name} value={v.name}>{v.label === v.name ? v.name : `${v.label} (${v.name})`}</option>)}
      </select>
    </label>
  )
  return (
    <Sheet label={o('grafana.link.title')} testId="grafana-link-card">
      <SheetHead icon={systemIcon('argocd')} tone={SYSTEM_TONE.argocd} title={o('grafana.link.title')} sub={o('grafana.link.sub')}>
        {!draft && link !== undefined && <button type="button" className={ROW_BUTTON} disabled={!props.ready} onClick={() => setDraft(link ?? { dashboardUid: '', namespaceVar: '', nameVar: '' })} data-testid="grafana-link-edit">{link ? o('creds.edit') : o('grafana.link.set')}</button>}
      </SheetHead>
      <div className="border-t border-[var(--pg-ly-line-soft)] px-4 pb-3 pt-2">
        {!props.ready && <p className="py-1 text-xs text-muted-foreground">{o('grafana.link.need_grafana')}</p>}
        {draft ? (
          <form className={cn(moved && 'pg-ly-open', 'flex flex-col gap-2 py-1')} onSubmit={(event) => { event.preventDefault(); save(draft) }} data-testid="grafana-link-form">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">{o('grafana.link.dashboard')}
              <select className={SELECT} value={draft.dashboardUid} onChange={(event) => setDraft({ dashboardUid: event.target.value, namespaceVar: '', nameVar: '' })} data-testid="grafana-link-dashboard">
                <option value="">{o('grafana.link.choose')}</option>
                {(hits ?? []).map((h) => <option key={h.uid} value={h.uid}>{h.folderTitle ? `${h.folderTitle} / ${h.title}` : h.title}</option>)}
              </select>
            </label>
            {vars && vars.length === 0 && <p className={cn(noVarsIn, 'text-xs text-[var(--pg-ly-warn-ink)]')}>{o('grafana.link.no_vars')}</p>}
            <div className="flex flex-wrap gap-2">{varSelect(o('grafana.link.namespace'), NAMESPACE)}{varSelect(o('grafana.link.name'), NAME)}</div>
            <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-2">
              {link && <button type="button" className={cn(ROW_DANGER_BUTTON, clearLook !== 'pg-done' && clearLook)} disabled={saving !== null} onClick={() => save(null)} data-testid="grafana-link-clear">{o('grafana.link.clear')}</button>}
              <span className="flex-1" />
              <button type="button" className={ROW_BUTTON} onClick={() => { setDraft(null); setError(null) }}>{o('common.cancel')}</button>
              <button type="submit" className={cn(ROW_PRIMARY_BUTTON, saveLook !== 'pg-done' && saveLook)} disabled={saving !== null || !draft.dashboardUid || !draft.namespaceVar || !draft.nameVar} data-testid="grafana-link-save">{o('creds.save')}</button>
            </div>
          </form>
        ) : link ? (
          <div className={moved ? 'pg-swap-in' : undefined} data-testid="grafana-link-shown">
            <Field wide label={o('grafana.link.dashboard')} value={hits ? titleOf(link.dashboardUid) : link.dashboardUid} empty="" copyLabel={o('creds.copy', { what: o('grafana.link.dashboard') })} />
            <Field wide label={o('grafana.link.namespace')} value={link.namespaceVar} empty="" copyLabel={o('creds.copy', { what: o('grafana.link.namespace') })} />
            <Field wide label={o('grafana.link.name')} value={link.nameVar} empty="" copyLabel={o('creds.copy', { what: o('grafana.link.name') })} />
          </div>
        ) : link === null && <p className={cn('py-1 text-xs text-muted-foreground', moved && 'pg-swap-in')} data-testid="grafana-link-none">{o('grafana.link.none')}</p>}
        {error !== null && <p role="alert" className={cn(errorIn, 'mt-1 text-xs text-destructive')}>{error}</p>}
      </div>
    </Sheet>
  )
}
