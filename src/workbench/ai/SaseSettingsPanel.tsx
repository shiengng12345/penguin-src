// Settings › 网络检查: which intranet services Penguin can reach now, drawn as a live check (the rounds of the last
// minutes, the time to the next one), then the addresses checked by themselves (from 连接与凭据), the owner's extra
// addresses, and the rule in three lines. Nothing is built in or filled in: the extras are the owner's. Changes are
// saved in one go (the bar at the bottom) and take effect at the next round (at once: Rust starts one).
import { useEffect, useState, type CSSProperties, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { CircleCheck, Link2, Pause, Radar, ShieldAlert, ShieldCheck, ShieldQuestion, ShieldX, X } from 'lucide-react'

import { INPUT, ROW_BUTTON, ROW_PRIMARY_BUTTON, SaveBar, Sheet, SheetHead, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate } from '../lib/i18n'
import { a, useAiLanguage } from './ai.strings'
import { networkConfig, setNetworkConfig, type NetworkConfig, type NetworkStatus } from './aiApi'
import { moduleName, NetDot, networkLink, placeText, useNetworkStatus } from './network'

const sameList = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((value, index) => value === other[index])

/** How long ago, in the unit a person would say. */
function ago(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 90 ? a('sase.seconds_ago', { count: seconds }) : a('sase.minutes_ago', { count: Math.round(seconds / 60) })
}

/** The last run of rounds that did not reach everything, once it has ended: when it began and how long it lasted.
 *  Misses still going on at the end are the state itself, not a past outage; a run that began before what is kept has
 *  no time to say. */
export function lastOutage(timeline: NetworkStatus['timeline']): { at: number; seconds: number } | null {
  let index = timeline.length - 1
  while (index >= 0 && !timeline[index]!.ok) index -= 1
  while (index >= 0 && timeline[index]!.ok) index -= 1
  const end = index
  while (index >= 0 && !timeline[index]!.ok) index -= 1
  if (end < 0 || index < 0) return null
  return { at: timeline[index + 1]!.at, seconds: Math.round((timeline[end + 1]!.at - timeline[index + 1]!.at) / 1000) }
}

/** The state as a live check: rings while everything answers, the rounds of the last minutes, the time to the next. */
function Hero(props: { status: NetworkStatus | null }): ReactElement {
  const { status } = props
  // Before the first round lands there are no rows yet: that is "checking", not "nothing to check".
  const none = status !== null && status.lastRoundAt !== null && status.total === 0
  const first = status === null || status.lastRoundAt === null
  // Red only when nothing answers; some down is a warning, not an outage.
  const link = none ? 'none' : networkLink(status)
  const down = link === 'blocked'
  const partial = link === 'partial'
  const allUp = link === 'open'
  const tone = down ? 'text-destructive' : partial ? 'text-[var(--pg-ly-warn-ink)]' : allUp ? 'text-[var(--pg-ly-ok-ink)]' : 'text-muted-foreground'
  const fill = down ? 'bg-destructive' : partial ? 'bg-warning' : allUp ? 'bg-success' : 'bg-muted-foreground/60'
  const Mark = none || first ? ShieldQuestion : down ? ShieldX : partial ? ShieldAlert : ShieldCheck
  const timeline = status?.timeline ?? []
  const outage = lastOutage(timeline)
  return (
    <section className="pg-ly-sheet mb-3.5 flex items-center gap-6 px-6 py-5 max-md:flex-col max-md:items-start max-md:gap-4 max-md:px-4" aria-label={a('sase.title')} data-testid="sase-settings-hero" data-state={none ? 'none' : down ? 'down' : partial ? 'partial' : allUp ? 'up' : 'checking'}>
      <div className={cn('relative grid h-[112px] w-[112px] shrink-0 place-items-center', tone)} aria-hidden="true">
        {[1, 2, 3].map((ring) => <span key={ring} className="pg-ly-ring" data-n={ring} data-live={allUp ? '' : undefined} />)}
        <span className={cn('relative grid h-16 w-16 place-items-center rounded-card text-white', fill, down && 'pg-ly-shake')}><Mark className="h-8 w-8" /></span>
      </div>
      <div className="min-w-0 flex-1 max-md:self-stretch">
        <div className="text-xs text-muted-foreground">{a('sase.title')}</div>
        <h1 className={cn('pg-ly-display text-[26px] font-bold leading-tight', tone)} data-testid="sase-settings-status">
          {first ? a('net.title_checking') : none ? a('net.hero_none') : a('net.hero', { up: status.up, total: status.total })}
        </h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground" data-testid="sase-settings-lead">
          {none && <span>{a('net.hero_none_help')}</span>}
          {status && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
              <svg className="pg-ly-count h-4 w-4" data-live="" viewBox="0 0 18 18" style={{ '--pg-ly-every': `${status.roundEverySeconds}s` } as CSSProperties} aria-hidden="true"><circle cx="9" cy="9" r="7" /><circle cx="9" cy="9" r="7" /></svg>
              {a('sase.every', { seconds: status.roundEverySeconds })}
            </span>
          )}
        </p>
        {timeline.length > 1 && !none && (
          <div className="mt-3" data-testid="sase-settings-history">
            <div className="flex h-6 gap-[2px]" role="img" aria-label={a('sase.history', { ok: timeline.filter((round) => round.ok).length, count: timeline.length })}>
              {timeline.map((round) => <i key={round.at} data-ok={round.ok} title={`${formatDate(new Date(round.at), { timeStyle: 'medium' })} · ${round.up}/${round.total}`} className={cn('min-w-0 flex-1 rounded-tiny', round.ok ? 'bg-success/75' : 'bg-destructive')} />)}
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
  const status = useNetworkStatus()
  const [config, setConfig] = useState<NetworkConfig | null>(null)
  const [targets, setTargets] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    void networkConfig().then((saved) => { setConfig(saved); setTargets(saved.extraTargets) }).catch((failure: unknown) => setError(String(failure)))
  }, [])
  const dirty = config !== null && !sameList(targets, config.extraTargets)
  const save = async (): Promise<void> => {
    setBusy(true); setError(null)
    try {
      const next = await setNetworkConfig({ extraTargets: targets })
      setConfig(next); setTargets(next.extraTargets)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  const discard = (): void => { if (config) { setTargets(config.extraTargets); setError(null) } }
  const auto = status?.checks.filter((check) => check.module !== 'extra') ?? []
  const extraState = (value: string): ReactNode => {
    const check = status?.checks.find((one) => one.module === 'extra' && one.extra === value)
    return check ? <NetDot state={check.state} /> : null
  }
  return (
    <div data-testid="sase-settings">
      <Hero status={status} />

      {auto.length > 0 && (
        <Sheet label={a('sase.checked')} testId="sase-settings-auto">
          <SheetHead icon={<Radar />} tone="neutral" title={a('sase.checked')} sub={a('sase.checked_help')} />
          <ul className="flex flex-wrap gap-2 px-4 pb-4">
            {auto.map((check) => (
              <li key={`${check.module}|${check.site ?? ''}|${check.env ?? ''}|${check.target}`} title={check.target} data-state={check.state} data-testid="sase-settings-auto-chip"
                className="inline-flex h-8 items-center gap-[7px] rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-2.5 text-[11.5px] font-semibold text-muted-foreground">
                <span>{moduleName(check.module)} · {placeText(check)}</span>
                <NetDot state={check.state} />
              </li>
            ))}
          </ul>
        </Sheet>
      )}

      <Sheet label={a('sase.targets')} testId="sase-settings-targets-card">
        <SheetHead icon={<Link2 />} tone="neutral" title={a('sase.targets')} sub={a('sase.targets_help', { seconds: status?.roundEverySeconds ?? 5 })} />
        <ChipList label={a('sase.targets')} values={targets} saved={config?.extraTargets ?? []} onChange={setTargets} mark={extraState} testId="sase-settings-targets" />
      </Sheet>

      <Sheet label={a('sase.rule')} testId="sase-settings-rule">
        <SheetHead icon={<ShieldCheck />} tone="neutral" title={a('sase.rule')} />
        <ul className="flex flex-col gap-2 px-4 pb-4 text-sm">
          <Rule icon={<CircleCheck />} tone="ok" title={a('sase.rule_reach')}>{a('sase.rule_reach_text')}</Rule>
          <Rule icon={<CircleCheck />} tone="ok" title={a('sase.rule_count', { count: status?.failsToDown ?? 3 })}>{a('sase.rule_count_text')}</Rule>
          <Rule icon={<Pause />} tone="neutral" title={a('sase.rule_pause')}>{a('sase.rule_pause_text')}</Rule>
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
