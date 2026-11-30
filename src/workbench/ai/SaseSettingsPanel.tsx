// Settings › SASE 检查: whether the company intranet answers through SASE, drawn as a live check (the rounds of the
// last minutes, the time to the next one), then what the check is made of: the SASE address ranges (a target counts
// only at an address inside them; none saved, the gate checks nothing), extra hosts to probe, and the rule in three
// lines. Nothing is built in or filled in: ranges and hosts are the owner's. Changes are saved in one go (the bar at
// the bottom) and take effect at the next round (at once: Rust starts one). Penguin only looks: it never controls SASE.
import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { CircleCheck, Globe, Link2, Pause, ShieldCheck, ShieldQuestion, ShieldX, X } from 'lucide-react'

import { INPUT, ROW_BUTTON, ROW_PRIMARY_BUTTON, SaveBar, Sheet, SheetHead, StatusPill, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate } from '../lib/i18n'
import { a, useAiLanguage } from './ai.strings'
import { gateConfig, setGateConfig, type GateConfig, type GateStatus } from './aiApi'
import { useGateStatus } from './SaseGate'
import { jenkinsUrl, useSites } from '../sites/sitesApi'

const PHASE = { open: 'sase.phase.open', blocked: 'sase.phase.blocked', checking: 'sase.phase.checking' } as const
/** Rust blocks after this many rounds in a row without an answer (sase_gate::machine::FAILS_TO_BLOCK). */
const FAILS_TO_BLOCK = 3

const sameList = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((value, index) => value === other[index])

/** How long ago, in the unit a person would say. */
function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 90 ? a('sase.seconds_ago', { count: seconds }) : a('sase.minutes_ago', { count: Math.round(seconds / 60) })
}

/** The last run of rounds without an answer that has ended: when it began and how long it lasted. Misses still going
 *  on at the end are the state itself, not a past outage; a run that began before what is kept has no time to say. */
/** The host of an address ("https://vault.example:8200/x" → "vault.example"), lower-case. */
const hostOf = (url: string | null | undefined): string => {
  if (!url) return ''
  try { return new URL(url).hostname.toLowerCase() } catch { return '' }
}

type TargetGroup = 'vault' | 'argocd' | 'jenkins' | 'other'

/** Each checked address under the system it belongs to, in equal cells: host, its port quieter, then the result. */
function CheckedTargets(props: { targets: GateStatus['targets'] }): ReactElement {
  const sites = useSites().sites
  const [jenkins, setJenkins] = useState('')
  useEffect(() => { jenkinsUrl().then((url) => setJenkins(hostOf(url))).catch(() => undefined) }, [])
  const vault = new Set(sites.flatMap((site) => site.environments.map((one) => hostOf(one.vaultUrl))).filter(Boolean))
  const argo = new Set(sites.flatMap((site) => site.environments.map((one) => hostOf(one.argoUrl))).filter(Boolean))
  const groupOf = (target: string): TargetGroup => {
    const host = target.replace(/:\d+$/, '').toLowerCase()
    return vault.has(host) ? 'vault' : argo.has(host) ? 'argocd' : host === jenkins ? 'jenkins' : 'other'
  }
  const order: TargetGroup[] = ['vault', 'argocd', 'jenkins', 'other']
  const groups = order.map((group) => ({ group, targets: props.targets.filter((t) => groupOf(t.target) === group) })).filter((g) => g.targets.length > 0)
  return (
    <div className="flex flex-col gap-3 px-4 pb-4">
      {groups.map(({ group, targets }) => (
        <div key={group} data-testid={`sase-checked-${group}`}>
          {groups.length > 1 && <p className="mb-1.5 text-xs text-muted-foreground">{a(`sase.group_${group}`)}</p>}
          <ul className="grid grid-cols-2 gap-2 max-md:grid-cols-1 2xl:grid-cols-3">
            {targets.map((target) => {
              const port = /:(\d+)$/.exec(target.target)?.[1]
              const host = port ? target.target.slice(0, -(port.length + 1)) : target.target
              return (
                <li key={target.target} title={target.target} className="flex h-10 min-w-0 items-center gap-2 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] pl-3 pr-1.5 font-mono text-[12.5px]">
                  <span className="min-w-0 flex-1 truncate">{host}{port && <span className="text-muted-foreground">:{port}</span>}</span>
                  <StatusPill tone={target.ok ? 'ok' : 'bad'} dot className="shrink-0 font-sans">{a(target.ok ? 'sase.target_ok' : 'sase.target_fail')}</StatusPill>
                </li>
              )
            })}
          </ul>
        </div>
      ))}
    </div>
  )
}

export function lastOutage(timeline: GateStatus['timeline']): { at: number; seconds: number } | null {
  let index = timeline.length - 1
  while (index >= 0 && !timeline[index]!.ok) index -= 1
  while (index >= 0 && timeline[index]!.ok) index -= 1
  const end = index
  while (index >= 0 && !timeline[index]!.ok) index -= 1
  if (end < 0 || index < 0) return null
  return { at: timeline[index + 1]!.at, seconds: Math.round((timeline[end + 1]!.at - timeline[index + 1]!.at) / 1000) }
}

/** The state as a live check: rings while it is watched, the rounds of the last minutes, the time to the next. */
function Hero(props: { status: GateStatus | null; notSetUp: boolean }): ReactElement {
  const { status } = props
  const phase = status?.phase ?? 'checking'
  const tone = props.notSetUp ? 'text-muted-foreground' : phase === 'open' ? 'text-[var(--pg-ly-ok-ink)]' : phase === 'blocked' ? 'text-destructive' : 'text-muted-foreground'
  const fill = props.notSetUp ? 'bg-muted-foreground/60' : phase === 'open' ? 'bg-success shadow-[0_10px_22px_-8px_var(--color-success)]' : phase === 'blocked' ? 'bg-destructive shadow-[0_10px_22px_-8px_var(--color-destructive)]' : 'bg-muted-foreground/60'
  const Mark = props.notSetUp ? ShieldQuestion : phase === 'blocked' ? ShieldX : ShieldCheck
  const targets = status?.targets ?? []
  const reached = targets.filter((target) => target.ok).length
  const timeline = status?.timeline ?? []
  const outage = lastOutage(timeline)
  const sentence = props.notSetUp ? a('sase.not_set_up')
    : phase === 'checking' ? a('sase.checking_lead')
    : phase === 'blocked' ? a('sase.blocked_lead', { count: status?.failures ?? FAILS_TO_BLOCK })
    : targets.length === 0 ? a('sase.no_targets')
    : reached === targets.length ? a('sase.all_reached', { count: targets.length }) : a('sase.some_reached', { count: targets.length, ok: reached })
  return (
    <section className="pg-ly-sheet mb-3.5 flex items-center gap-6 px-6 py-5 max-md:flex-col max-md:items-start max-md:gap-4 max-md:px-4" aria-label={a('sase.title')} data-testid="sase-settings-hero" data-phase={props.notSetUp ? 'not-set-up' : phase}>
      <div className={cn('relative grid h-[112px] w-[112px] shrink-0 place-items-center', tone)} aria-hidden="true">
        {[1, 2, 3].map((ring) => <span key={ring} className="pg-ly-ring" data-n={ring} data-live={phase === 'open' && !props.notSetUp ? '' : undefined} />)}
        <span className={cn('relative grid h-16 w-16 place-items-center rounded-card text-white', fill, phase === 'blocked' && !props.notSetUp && 'pg-ly-shake')}><Mark className="h-8 w-8" /></span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{a('sase.title')}</div>
        <h1 className={cn('pg-ly-display text-[26px] font-bold leading-tight', tone)} data-testid="sase-settings-status">{props.notSetUp ? a('sase.phase.not_set_up') : a(PHASE[phase])}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground" data-testid={props.notSetUp ? 'sase-settings-not-set-up' : 'sase-settings-lead'} role={props.notSetUp ? 'status' : undefined}>
          <span>{sentence}</span>
          {status && !props.notSetUp && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <svg className="pg-ly-count h-4 w-4" data-live="" viewBox="0 0 18 18" style={{ '--pg-ly-every': `${status.roundEverySeconds}s` } as CSSProperties} aria-hidden="true"><circle cx="9" cy="9" r="7" /><circle cx="9" cy="9" r="7" /></svg>
              {a('sase.every', { seconds: status.roundEverySeconds })}
            </span>
          )}
        </p>
        {timeline.length > 1 && !props.notSetUp && (
          <div className="mt-3" data-testid="sase-settings-history">
            <div className="flex h-6 gap-[2px]" role="img" aria-label={a('sase.history', { ok: timeline.filter((round) => round.ok).length, count: timeline.length })}>
              {timeline.map((round) => <i key={round.at} data-ok={round.ok} title={formatDate(new Date(round.at), { timeStyle: 'medium' })} className={cn('min-w-0 flex-1 rounded-tiny', round.ok ? 'bg-success/75' : 'bg-destructive')} />)}
            </div>
            <div className="mt-1 flex items-center justify-between gap-3 text-[11px] text-muted-foreground">
              <span>{ago(Date.now() - timeline[0]!.at)}</span>
              {outage && <span className="text-destructive" data-testid="sase-settings-outage">{a('sase.outage', { time: formatDate(new Date(outage.at), { timeStyle: 'short' }), seconds: outage.seconds })}</span>}
              <span>{a('sase.now')}</span>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

/** Values the owner keeps as a short list: each a chip that can be taken off, and one field to add another. */
function ChipList(props: { label: string; values: readonly string[]; saved: readonly string[]; onChange(next: string[]): void; mark?(value: string): ReactNode; testId: string }): ReactElement {
  const [draft, setDraft] = useState('')
  const value = draft.trim()
  const taken = props.values.includes(value)
  const add = (): void => {
    if (value === '' || taken) return
    props.onChange([...props.values, value])
    setDraft('')
  }
  const enter = (event: KeyboardEvent<HTMLInputElement>): void => { if (event.key === 'Enter') { event.preventDefault(); add() } }
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pb-4" data-testid={props.testId}>
      {props.values.map((one) => (
        // A chip not saved yet arrives with a small pop, so what the bar below will save is easy to see.
        <span key={one} className={cn('inline-flex h-8 items-center gap-1.5 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] pl-2.5 pr-1 font-mono text-[12.5px]', !props.saved.includes(one) && 'pg-ly-chip border-primary/40 bg-[var(--pg-ly-accent-soft)]')} data-testid={`${props.testId}-chip`}>
          {props.mark?.(one)}{one}
          <button type="button" aria-label={a('sase.remove', { value: one })} className="grid h-6 w-6 place-items-center rounded-tip text-muted-foreground hover:bg-card hover:text-foreground" onClick={() => props.onChange(props.values.filter((other) => other !== one))}><X className="h-3.5 w-3.5" aria-hidden="true" /></button>
        </span>
      ))}
      {/* No hint text inside the field: its name is said to a screen reader, the card above says what goes in. */}
      <input className={cn(INPUT, 'h-8 w-[200px] bg-card font-mono text-[12.5px]')} aria-label={props.label} aria-invalid={taken || undefined} spellCheck={false} autoComplete="off" value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={enter} data-testid={`${props.testId}-input`} />
      <button type="button" className={ROW_BUTTON} disabled={value === '' || taken} onClick={add} data-testid={`${props.testId}-add`}>{a('sase.add')}</button>
    </div>
  )
}

function Rule(props: { icon: ReactNode; tone: LayerTone; title: string; children: ReactNode }): ReactElement {
  return (
    <li className="flex items-start gap-2.5">
      <span aria-hidden="true" className={cn('mt-0.5 shrink-0 [&>svg]:h-4 [&>svg]:w-4', props.tone === 'ok' ? 'text-[var(--pg-ly-ok-ink)]' : 'text-muted-foreground')}>{props.icon}</span>
      <span><b className="font-semibold">{props.title}</b>{props.children}</span>
    </li>
  )
}

export function SaseSettingsPanel(): ReactElement {
  useAiLanguage()
  const [status] = useGateStatus()
  const [config, setConfig] = useState<GateConfig | null>(null)
  const [ranges, setRanges] = useState<string[]>([])
  const [targets, setTargets] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void gateConfig().then((saved) => { setConfig(saved); setRanges(saved.ranges); setTargets(saved.extraTargets) }).catch((failure: unknown) => setError(String(failure)))
  }, [])
  const dirty = config !== null && (!sameList(ranges, config.ranges) || !sameList(targets, config.extraTargets))
  const save = async (): Promise<void> => {
    setBusy(true); setError(null)
    try {
      const next = await setGateConfig({ ranges, extraTargets: targets })
      setConfig(next); setRanges(next.ranges); setTargets(next.extraTargets)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const discard = (): void => { if (config) { setRanges(config.ranges); setTargets(config.extraTargets); setError(null) } }
  const checked = status?.targets ?? []
  return (
    <div data-testid="sase-settings">
      <Hero status={status} notSetUp={config !== null && config.ranges.length === 0} />

      {checked.length > 0 && config !== null && config.ranges.length > 0 && (
        <Sheet label={a('sase.checked')} testId="sase-settings-checked">
          <SheetHead icon={<CircleCheck />} tone="ok" title={a('sase.checked')} sub={a('sase.checked_help')} />
          <CheckedTargets targets={checked} />
        </Sheet>
      )}

      <Sheet label={a('sase.ranges')} testId="sase-settings-ranges-card">
        <SheetHead icon={<Globe />} tone="info" title={a('sase.ranges')} sub={a('sase.ranges_help')} />
        <ChipList label={a('sase.ranges')} values={ranges} saved={config?.ranges ?? []} onChange={setRanges} testId="sase-settings-ranges" />
      </Sheet>

      <Sheet label={a('sase.targets')} testId="sase-settings-targets-card">
        <SheetHead icon={<Link2 />} tone="neutral" title={a('sase.targets')} sub={a('sase.targets_help')} />
        <ChipList label={a('sase.targets')} values={targets} saved={config?.extraTargets ?? []} onChange={setTargets} testId="sase-settings-targets" />
      </Sheet>

      <Sheet label={a('sase.rule')} testId="sase-settings-rule">
        <SheetHead icon={<ShieldCheck />} tone="accent" title={a('sase.rule')} />
        <ul className="flex flex-col gap-2 px-4 pb-4 text-sm">
          <Rule icon={<CircleCheck />} tone="ok" title={a('sase.rule_reach')}>{a('sase.rule_reach_text')}</Rule>
          <Rule icon={<CircleCheck />} tone="ok" title={a('sase.rule_range')}>{a('sase.rule_range_text')}</Rule>
          <Rule icon={<Pause />} tone="neutral" title={a('sase.rule_pause', { count: FAILS_TO_BLOCK })}>{a('sase.rule_pause_text')}</Rule>
        </ul>
      </Sheet>

      {error && <p role="alert" className="mb-3 rounded-control bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="sase-settings-error">{error}</p>}
      <SaveBar show={dirty} label={a('sase.unsaved')}>
        <button type="button" className={cn(ROW_BUTTON, 'border-white/20 bg-transparent text-[var(--pg-ly-code-ink)] hover:bg-white/10')} disabled={busy} onClick={discard}>{a('sase.discard')}</button>
        <button type="button" className={ROW_PRIMARY_BUTTON} disabled={busy || config === null} onClick={() => void save()} data-testid="sase-settings-save">{a('sase.save')}</button>
      </SaveBar>
    </div>
  )
}
