// The network check in the UI: Rust probes every configured intranet address (Vault and Argo CD per site × env,
// Jenkins, Grafana, the owner's extras) every few seconds and sends its table here. Nothing is blocked globally: the
// rail's pill shows the count, an Ops module whose own address is down shows a card instead of its page.
import { useEffect, useState, type ReactElement } from 'react'
import { cn } from '../features/workbench/cn'
import { a } from './ai.strings'
import { networkOpenAnyway, networkRecheck, networkStatus, onNetwork, type NetCheck, type NetModule, type NetReason, type NetState, type NetworkStatus } from './aiApi'

/** Every mounted hook: a recheck's answer reaches them at once, before (or without) Rust's event. */
const hooks = new Set<(status: NetworkStatus) => void>()

/** Checks every address now (up to about 5 s); every view gets the answer. */
export async function recheckNetwork(): Promise<NetworkStatus> {
  const status = await networkRecheck()
  if (status) hooks.forEach((hook) => hook(status))
  return status
}

/** 仍然打开 on a row's card: Rust lets the AI through for that row for this outage; every view gets the new table. */
export async function openAnyway(check: NetCheck): Promise<void> {
  const status = await networkOpenAnyway(check).catch(() => null)
  if (status) hooks.forEach((hook) => hook(status))
}

/** The check's table, kept current from Rust's events. `null` until the first answer (or without Tauri). */
export function useNetworkStatus(): NetworkStatus | null {
  const [status, setStatus] = useState<NetworkStatus | null>(null)
  useEffect(() => {
    let alive = true
    hooks.add(setStatus)
    const stop = onNetwork((next) => { if (alive) setStatus(next) })
    // The first call also starts the check and the AI bridge in Rust.
    void networkStatus().then((first) => { if (alive && first) setStatus((current) => current ?? first) }).catch(() => {})
    return () => { alive = false; hooks.delete(setStatus); void stop.then((off) => off()).catch(() => {}) }
  }, [])
  return status
}

const same = (one: string | null, other: string | null): boolean => (one ?? '').toLowerCase() === (other ?? '').toLowerCase()

/** The row a module at a place reads. Vault / Argo CD: the row of that site × env; Jenkins / Grafana / the platform:
 *  their one row. */
export function checkFor(status: NetworkStatus | null, module: NetModule, place: { site: string; env: string } | null): NetCheck | undefined {
  if (!status) return undefined
  if (module === 'jenkins' || module === 'grafana' || module === 'platform') return status.checks.find((check) => check.module === module && check.site === null)
  if (!place) return undefined
  return status.checks.find((check) => check.module === module && same(check.site, place.site) && same(check.env, place.env))
}

/** The modules with a row down, once each, in table order. */
export function downModules(status: NetworkStatus): NetModule[] {
  return [...new Set(status.checks.filter((check) => check.state === 'down').map((check) => check.module))]
}

export function reasonText(reason: NetReason): string {
  switch (reason.kind) {
    case 'dns': return a('net.reason_dns')
    case 'timeout': return a('net.reason_timeout', { seconds: reason.seconds })
    case 'refused': return a('net.reason_refused')
    case 'error': return a('net.reason_error', { detail: reason.detail })
  }
}

export function answeredText(latencyMs: number | null): string {
  return a('net.answered', { seconds: Math.max(0.1, Math.round((latencyMs ?? 0) / 100) / 10) })
}

const NAMES: Record<Exclude<NetModule, 'extra' | 'platform'>, string> = { vault: 'Vault', argocd: 'Argo CD', jenkins: 'Jenkins', grafana: 'Grafana' } // i18n-ignore: product names

export function moduleName(module: NetModule): string {
  return module === 'extra' ? a('net.module_extra') : module === 'platform' ? a('net.module_platform') : NAMES[module]
}

/** `CP · UAT`, or "all sites" for a row every site shares. */
export function placeText(check: Pick<NetCheck, 'site' | 'env'>): string {
  return check.site ? [check.site, check.env].filter(Boolean).join(' · ') : a('net.place_all')
}

/** How the network looks as one word (the connections page's scene). */
export function networkLink(status: NetworkStatus | null): 'checking' | 'open' | 'partial' | 'blocked' {
  // No round has landed yet (just started): nothing is known, even with no rows.
  if (!status || status.lastRoundAt === null) return 'checking'
  if (status.total === 0 || status.up === status.total) return 'open'
  if (status.up === 0 && status.checks.every((check) => check.state === 'down')) return 'blocked'
  if (status.checks.some((check) => check.state === 'down')) return 'partial'
  return 'checking'
}

/** One status light: green up, red down, grey otherwise (checking, not checked, unknown). */
export function NetDot(props: { state: NetState | 'not_checked' | null; className?: string; title?: string; testId?: string }): ReactElement {
  // The status colours (RULES.md): good green, error red, not set grey. Its size comes with `className` where it differs.
  const color = props.state === 'up' ? 'bg-[var(--pg-ok)]' : props.state === 'down' ? 'bg-[var(--pg-err)]' : 'bg-[var(--pg-off)]'
  return (
    <span aria-hidden={props.title ? undefined : 'true'} role={props.title ? 'img' : undefined} aria-label={props.title} title={props.title}
      className={cn('inline-block h-2 w-2 shrink-0 rounded-round', color, props.className)} data-state={props.state ?? 'unknown'} data-testid={props.testId} />
  )
}
