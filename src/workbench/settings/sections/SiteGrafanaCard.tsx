// Settings › 站点与环境 › <site> › <env>: the 「Grafana」 card (P4, owner-approved 2026-11-29), under 「SLS 日志」. The
// label = value pairs that mean this place in Grafana's data (all must hold, exact values only). Empty until the owner
// fills it (no preset, no hint text in the inputs): where it is empty, the Grafana page and the AI say "not known"
// instead of guessing. 填写 / 修改 opens a centred popup; 检查一下 asks each data source (grafana_coverage, read only);
// saving checks once by itself and leaves the result on the card (owner #11). The AI adds labels, never removes.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { LineChart, Plus, Trash2, X } from 'lucide-react'

import { BELOW_PINS, ICON_BUTTON, INPUT, PRIMARY_BUTTON, ROW_BUTTON, Sheet, SheetHead, Tag, TEXT_BUTTON, useModalFocus, type LayerTone } from '../../components/page'
import { mytTime } from '../../broker/BrokerParts'
import { cn } from '../../features/workbench/cn'
import { getLanguage } from '../../lib/i18n'
import { setSiteGrafana, type GrafanaLabel, type Site, type SiteEnv } from '../../sites/sitesApi'
import { useLeave } from '../../vault/motion'
import { grafanaCoverage, takeGrafanaCardWish, type Coverage, type CoverageSource } from '../../vault/originApi'
import { ErrorNote, saveFailed } from '../parts'
import { redactedDetail } from '../redact'
import { s } from '../settings.strings'

const LINE = 'flex min-h-[44px] items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-1.5 text-[12.5px]'
const STATE_TONE: Record<CoverageSource['state'], LayerTone> = { covered: 'ok', not_covered: 'neutral', by_logstore: 'info', down: 'bad', unknown: 'neutral' }
const pairs = (labels: readonly GrafanaLabel[]): string => labels.map((l) => `${l.name}=${l.value}`).join(getLanguage() === 'en' ? ', ' : '、')

function why(one: CoverageSource, labels: readonly GrafanaLabel[]): string {
  if (one.state === 'covered') return s('grafana_block.why_covered', { labels: pairs(labels) })
  if (one.state === 'not_covered') return s('grafana_block.why_not', { labels: pairs(labels) })
  if (one.state === 'by_logstore') return s('grafana_block.why_logstore')
  if (one.state === 'down') return s('grafana_block.why_down', { reason: one.reason ?? '' })
  return getLanguage() === 'en' ? one.en : one.zh
}

/** What a check found, each data source on its line. */
function Checked(props: { result: Coverage; labels: readonly GrafanaLabel[]; className?: string }): ReactElement {
  return (
    <div className={cn('text-[12.5px]', props.className)} data-testid="site-grafana-check">
      <p className="mb-1.5 font-semibold">{s('grafana_block.checked')} {props.result.checkedAt && <span className="font-normal text-muted-foreground">{mytTime(props.result.checkedAt).slice(5, 16) + mytTime(props.result.checkedAt).slice(19)}</span>}</p>
      {props.result.datasources.length === 0 ? <p className="text-muted-foreground">{s('grafana_block.no_sources')}</p> : (
        <ul className="flex flex-col gap-1">
          {props.result.datasources.map((one) => (
            <li key={one.uid} className="flex flex-wrap items-center gap-2" data-testid="site-grafana-check-row" data-state={one.state}>
              <Tag tone={STATE_TONE[one.state]}>{s(`grafana_block.state_${one.state}`)}</Tag>
              <span className="break-all font-mono">{one.name}</span>
              <span className="min-w-0 text-muted-foreground">{why(one, props.labels)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

export function SiteGrafanaCard(props: { site: Site; env: SiteEnv }): ReactElement {
  const labels = props.env.grafanaLabels ?? []
  const place = `${props.site.key} · ${props.env.env}`
  const at = { site: props.site.key, env: props.env.env }
  const [editing, setEditing] = useState(false)
  const popupLeave = useLeave(editing)
  const [checked, setChecked] = useState<Coverage | null>(null)
  const [error, setError] = useState<unknown>(null)
  const card = useRef<HTMLDivElement>(null)
  // Opened from the Grafana page's 「看 … 怎么认」: brought into view.
  useEffect(() => { if (takeGrafanaCardWish()) card.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }) }, [])
  // Another environment's card: nothing of this one's check stays.
  useEffect(() => { setChecked(null); setError(null) }, [at.site, at.env])
  const saved = (next: GrafanaLabel[]): void => {
    setEditing(false)
    setChecked(null)
    setError(null)
    if (next.length === 0) return
    // Saved: checked once by itself (read only), the result left on the card.
    grafanaCoverage({ site: at.site, env: at.env }).then(setChecked, (failure: unknown) => setError(failure))
  }
  return (
    <div ref={card} className={BELOW_PINS}>
      <Sheet label={s('grafana_block.title')} testId="site-grafana">
        <SheetHead icon={<LineChart />} tone="neutral" title={s('grafana_block.title')} sub={labels.length > 0 ? s('grafana_block.count', { count: labels.length, place }) : undefined}>
          <button type="button" className={ROW_BUTTON} onClick={() => setEditing(true)} data-testid="site-grafana-edit">{s(labels.length > 0 ? 'grafana_block.change' : 'grafana_block.fill')}</button>
        </SheetHead>
        {labels.length === 0 ? (
          <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3 text-[12.5px] leading-[1.6] text-muted-foreground" data-testid="site-grafana-empty">{s('grafana_block.empty', { place })}</p>
        ) : <>
          {labels.map((one) => (
            <div key={one.name} className={LINE} data-testid="site-grafana-row">
              <b className="break-all font-mono font-semibold">{one.name}</b><span className="text-muted-foreground">=</span><span className="break-all font-mono">{one.value}</span>
            </div>
          ))}
          {checked && <Checked result={checked} labels={labels} className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5" />}
          <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-xs text-muted-foreground">{s('grafana_block.sls_note')}</p>
        </>}
        {/* Saved; only the check after it failed. */}
        {error !== null && <div className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3"><ErrorNote sentence={s('grafana_block.check_failed', { reason: redactedDetail(error, 160) })} /></div>}
        {popupLeave.shown && <GrafanaLabelsPopup place={place} at={at} start={labels} leaving={popupLeave.leaving} onClose={() => setEditing(false)} onSaved={saved} />}
      </Sheet>
    </div>
  )
}

const blank = (): GrafanaLabel => ({ name: '', value: '' })
const isCheck = (e: unknown): e is { check: unknown } => typeof e === 'object' && e !== null && 'check' in e

function GrafanaLabelsPopup(props: { place: string; at: { site: string; env: string }; start: readonly GrafanaLabel[]; leaving: boolean; onClose(): void; onSaved(labels: GrafanaLabel[]): void }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [rows, setRows] = useState<GrafanaLabel[]>(props.start.length > 0 ? props.start.map((one) => ({ ...one })) : [blank()])
  const [checked, setChecked] = useState<Coverage | null>(null)
  const [busy, setBusy] = useState<'check' | 'save' | null>(null)
  const [error, setError] = useState<unknown>(null)
  const set = (i: number, patch: Partial<GrafanaLabel>): void => { setRows((now) => now.map((one, at) => (at === i ? { ...one, ...patch } : one))); setChecked(null) }
  // A row left wholly blank is no row; a half-filled one stops 保存 and 检查一下.
  const filled = rows.map((one) => ({ name: one.name.trim(), value: one.value.trim() })).filter((one) => one.name || one.value)
  const complete = filled.every((one) => one.name && one.value)
  const canSave = complete && (filled.length > 0 || props.start.length > 0)
  const check = (): void => {
    setBusy('check'); setError(null)
    grafanaCoverage({ site: props.at.site, env: props.at.env, labels: filled }).then(setChecked, (failure: unknown) => setError({ check: failure })).finally(() => setBusy(null))
  }
  const save = (): void => {
    setBusy('save'); setError(null)
    setSiteGrafana(props.at, filled).then(() => props.onSaved(filled), (failure: unknown) => { setError(failure); setBusy(null) })
  }
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-6 max-md:p-3" inert={props.leaving}>
      <div className={cn('pg-scrim-in absolute inset-0 bg-[var(--pg-scrim)]', props.leaving && 'pg-leave')} onClick={props.onClose} aria-hidden="true" />
      <section ref={panel} role="dialog" aria-modal="true" aria-label={s('grafana_block.popup_title', { place: props.place })} data-pop-panel data-testid="site-grafana-popup"
        className={cn('pg-sheet-in relative flex max-h-[min(640px,90vh)] w-[min(560px,100%)] flex-col overflow-y-auto rounded-popup border border-[var(--pg-ly-line)] bg-card shadow-[var(--pg-shadow-popup)]', props.leaving && 'pg-leave')}>
        <div className="flex flex-col gap-3 px-4 pb-3.5 pt-3.5 max-md:px-3">
          <div className="flex items-center gap-2">
            <b className="min-w-0 flex-1 text-[15px]">{s('grafana_block.popup_title', { place: props.place })}</b>
            <button type="button" data-pg-close="" className={ICON_BUTTON} aria-label={s('grafana_block.close')} onClick={props.onClose}><X className="h-4 w-4" aria-hidden="true" /></button>
          </div>
          <p className="text-[12.5px] leading-[1.6] text-muted-foreground">{s('grafana_block.popup_lead', { place: props.place })}</p>
          <div className="grid grid-cols-[minmax(0,1fr)_14px_minmax(0,1fr)_32px] items-center gap-x-2 gap-y-2" data-testid="site-grafana-rows">
            <span className="text-xs text-muted-foreground">{s('grafana_block.name')}</span><span /><span className="text-xs text-muted-foreground">{s('grafana_block.value')}</span><span />
            {rows.map((one, i) => (
              <Row key={i} one={one} i={i} set={set} remove={() => { setRows((now) => (now.length > 1 ? now.filter((_, at) => at !== i) : [blank()])); setChecked(null) }} />
            ))}
          </div>
          <button type="button" className={cn(ROW_BUTTON, 'self-start gap-1')} onClick={() => setRows((now) => [...now, blank()])} data-testid="site-grafana-add-row"><Plus className="h-3.5 w-3.5" aria-hidden="true" />{s('grafana_block.add_row')}</button>
          {checked && <Checked result={checked} labels={filled} className="rounded-card bg-[var(--pg-ly-well)] px-3 py-2.5" />}
          {error !== null && <ErrorNote sentence={isCheck(error) ? s('grafana_block.check_error', { reason: redactedDetail(error.check, 160) }) : saveFailed(error)} />}
          <div className="flex items-center gap-2 border-t border-[var(--pg-ly-line-soft)] pt-3">
            <button type="button" className={TEXT_BUTTON} disabled={busy !== null || !complete || filled.length === 0} onClick={check} data-testid="site-grafana-check-now">{s(busy === 'check' ? 'grafana_block.checking' : 'grafana_block.check')}</button>
            <span className="flex-1" />
            <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{s('grafana_block.cancel')}</button>
            <button type="button" className={PRIMARY_BUTTON} disabled={busy !== null || !canSave} onClick={save} data-testid="site-grafana-save">{s('grafana_block.save')}</button>
          </div>
        </div>
      </section>
    </div>
  )
}

function Row(props: { one: GrafanaLabel; i: number; set(i: number, patch: Partial<GrafanaLabel>): void; remove(): void }): ReactElement {
  const n = props.i + 1
  return <>
    <input aria-label={s('grafana_block.name_n', { n })} value={props.one.name} onChange={(e) => props.set(props.i, { name: e.target.value })} className={cn(INPUT, 'rounded-control font-mono')} data-testid="site-grafana-name" />
    <span className="text-center text-muted-foreground">=</span>
    <input aria-label={s('grafana_block.value_n', { n })} value={props.one.value} onChange={(e) => props.set(props.i, { value: e.target.value })} className={cn(INPUT, 'rounded-control font-mono')} data-testid="site-grafana-value" />
    <button type="button" className={cn(ICON_BUTTON, 'h-8 w-8')} aria-label={s('grafana_block.remove_n', { n })} onClick={props.remove} data-testid="site-grafana-remove"><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></button>
  </>
}
