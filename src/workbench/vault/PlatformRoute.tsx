// Settings › 连接与凭据: how one place's Vault or Argo CD is reached. In the system's panel one row (a 直连 / 经过平台
// switch, a block per operation, one caption); under the pair, opened from that row, the operations by name. Every
// number and every item is Rust's answer (`ops_capabilities`): nothing here knows the table. An operation is named by
// the catalogs (`ops.cap.<id>`, the id being Rust's row).
import { type ReactElement, type ReactNode } from 'react'
import { ChevronDown, Eye, Globe } from 'lucide-react'

import { FOCUS, ROW_BUTTON, Segmented } from '../components/page'
import { cn } from '../features/workbench/cn'
import { tn, tOr, type PluralKey } from '../lib/i18n'
import { settingsRouteHash } from '../settings/settingsRoute'
import type { PlatformLink, PlatformWay } from '../sites/sitesApi'
import { SYSTEM_NAME, systemIcon } from './ConnectionPanel'
import { errorText, tokenRefused, type Capabilities, type CapabilityRow, type OpsError, type SystemCapabilities } from './opsApi'
import { o, type OpsKey } from './ops.strings'
import { LINK } from './parts'
import { linkName } from './PlatformCard'
import './platform.css'

export type PlaceSystem = 'vault' | 'argocd'

/** Where an operation stands at a place. `stopped`: the platform would do it, and cannot now (its token ran out, was
 *  refused, or was never read): Rust's sentence says which. */
export type RouteGroup = 'platform' | 'denied' | 'stopped' | 'direct' | 'no_direct'
/** In the order they are drawn and said. */
const GROUPS: readonly RouteGroup[] = ['platform', 'denied', 'stopped', 'direct', 'no_direct']
const COUNTED: Record<RouteGroup, PluralKey> = { platform: 'ops.creds.route_n_platform', denied: 'ops.creds.route_n_denied', stopped: 'ops.creds.route_n_stopped', direct: 'ops.creds.route_n_direct', no_direct: 'ops.creds.route_n_no_direct' }
const TITLED: Record<RouteGroup, OpsKey> = { platform: 'creds.route_platform', denied: 'creds.route_col_denied', stopped: 'creds.route_col_stopped', direct: 'creds.route_col_direct', no_direct: 'creds.no_direct' }

/** From Rust's row alone: the way it goes, or why it goes no way. */
export const groupOf = (row: CapabilityRow): RouteGroup =>
  row.via !== 'none' ? row.via : row.why?.code === 'NO_DIRECT' ? 'no_direct' : row.why?.code === 'PLATFORM_NOT_ALLOWED' ? 'denied' : 'stopped'

/** A system's operations by where they stand, in the order drawn; a group with none is left out. */
export const groupsOf = (caps: SystemCapabilities): Array<{ group: RouteGroup; rows: CapabilityRow[] }> =>
  GROUPS.map((group) => ({ group, rows: caps.rows.filter((row) => groupOf(row) === group) })).filter((one) => one.rows.length > 0)

/** How many of a system's operations stand in `group`. */
export const countOf = (caps: SystemCapabilities, group: RouteGroup): number => caps.rows.filter((row) => groupOf(row) === group).length

/** Rust's row as the catalogs key it: the operation, and which part of it when it has parts. */
export const capId = (row: CapabilityRow): string => (row.of === 'any' ? row.op : `${row.op}.${row.of}`)
/** The operation in the page's language; one the catalogs do not know yet is shown by its id. */
export const capName = (row: CapabilityRow): string => tOr(`ops.cap.${capId(row)}`, capId(row), { kinds: (row.kinds ?? []).join(' / ') })

const Key = (props: { group: RouteGroup }): ReactElement => <i aria-hidden="true" className="pg-rt-key" data-group={props.group} />

/** 平台只给看 at a place: something there goes through the platform, and all that does may only be viewed. */
export function viewOnlyAt(caps: Capabilities): boolean {
  const through = [caps.vault, caps.argocd].filter((system) => system.route === 'platform')
  return through.length > 0 && through.every((system) => system.viewOnly)
}

/** What Rust answered for a place's system, or that it could not (`failed`: what it said instead). */
export type RouteRead = SystemCapabilities | { failed: unknown }

const failed = (read: RouteRead): read is { failed: unknown } => 'failed' in read

/** The row in a system's panel. `onRoute` (absent: nothing to choose between, a place with no direct connection that
 *  goes through the platform) takes the other way; `refused`: why Rust would refuse the other way (said in place of
 *  the switch); `read` (absent: a way chosen that nothing can take yet, the direct one with no direct connection) is
 *  what the blocks and the caption say; `onDetails` (absent: every operation goes the one way) opens the names under
 *  the pair. */
export function RouteRow(props: { system: PlaceSystem; read?: RouteRead; route: PlatformWay; onRoute?(way: PlatformWay): void; refused?: OpsError; open?: boolean; onDetails?(): void; onRetry(): void; testId: string }): ReactElement {
  const { read } = props
  const dot = (way: PlatformWay): ReactNode => (
    <span className="inline-flex items-center gap-1.5"><i aria-hidden="true" className={cn('h-[7px] w-[7px] rounded-round', props.route !== way ? 'bg-muted-foreground/40' : way === 'direct' ? 'bg-success' : 'bg-[var(--pg-ly-info)]')} />{o(way === 'direct' ? 'creds.route_direct' : 'creds.route_platform')}</span>
  )
  const groups = read === undefined || failed(read) ? [] : groupsOf(read)
  const caption = groups.length === 1 && groups[0]!.group === 'direct'
    ? <span>{o('creds.route_all_direct', { n: groups[0]!.rows.length })}</span>
    : groups.map(({ group, rows }) => <span key={group} className="inline-flex items-center gap-[5px] whitespace-nowrap"><Key group={group} />{tn(COUNTED[group], rows.length)}</span>)
  const meter = (
    <>
      <span aria-hidden="true" className="pg-rt-blocks">{groups.flatMap(({ group, rows }) => rows.map((row) => <i key={capId(row)} data-group={group} />))}</span>
      <span className="flex items-center gap-2" data-testid={`${props.testId}-caption`}>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-0.5">{caption}</span>
        {props.onDetails && <ChevronDown aria-hidden="true" className={cn('h-[13px] w-[13px] shrink-0 transition-transform motion-reduce:transition-none', props.open && 'rotate-180')} />}
      </span>
    </>
  )
  // Beside the switch where there is room for the blocks to be told apart, under it in a narrow panel.
  const box = 'flex min-w-0 flex-1 basis-48 flex-col gap-[5px] rounded-control px-1.5 py-1 text-left text-xs text-muted-foreground'
  return (
    <div className="mt-1.5 flex flex-wrap items-center gap-2.5 border-t border-dashed border-border pb-0.5 pt-2" data-testid={props.testId} data-route={props.route}>
      {props.onRoute && (
        <Segmented<PlatformWay> label={o('creds.route')} value={props.route} onChange={(way) => { if (way !== props.route) props.onRoute!(way) }} testId={`${props.testId}-switch`}
          options={[{ value: 'direct', label: dot('direct') }, { value: 'platform', label: dot('platform') }]} />
      )}
      {props.refused && <p role="note" className="w-full text-xs text-muted-foreground" data-testid={`${props.testId}-refused`}>{o('creds.route_refused', { why: errorText(props.refused) })}</p>}
      {read === undefined ? null : failed(read) ? (
        <p role="status" className="flex min-w-0 flex-1 items-center gap-2 text-xs text-destructive" data-testid={`${props.testId}-failed`}>
          <span className="min-w-0 flex-1">{errorText(read.failed)}</span>
          <button type="button" className={ROW_BUTTON} onClick={props.onRetry}>{o('common.retry')}</button>
        </p>
      ) : props.onDetails ? (
        <button type="button" aria-expanded={props.open === true} title={o('creds.route_details', { system: SYSTEM_NAME[props.system] })} onClick={props.onDetails}
          className={cn(box, FOCUS, 'transition-colors hover:bg-card')} data-testid={`${props.testId}-meter`}>{meter}</button>
      ) : <div className={box} data-testid={`${props.testId}-meter`}>{meter}</div>}
    </div>
  )
}

/** A system's operations by name, each under where it stands: full width under the pair of panels. What has stopped
 *  says why (Rust's sentence), with 换令牌 when a new token is the way out. */
export function RouteDetails(props: { system: PlaceSystem; caps: SystemCapabilities; testId: string }): ReactElement {
  const groups = groupsOf(props.caps)
  const why = groups.find((one) => one.group === 'stopped')?.rows[0]?.why
  return (
    <section aria-label={o('creds.route_details', { system: SYSTEM_NAME[props.system] })} data-testid={props.testId} data-system={props.system}
      className="pg-rt-details pg-ly-open mt-2 rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-3 pb-2.5 pt-2">
      <h4 className="mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:text-muted-foreground">{systemIcon(props.system)}{o('creds.route_details', { system: SYSTEM_NAME[props.system] })}</h4>
      {why && (
        <p role="note" className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-destructive" data-testid={`${props.testId}-why`}>
          <span className="min-w-0 flex-1">{errorText(why)}</span>
          {tokenRefused(why) && <a className={LINK} href={settingsRouteHash({ section: 'connections', platform: true })} data-testid={`${props.testId}-renew`}>{o('creds.plat_renew')}</a>}
        </p>
      )}
      {/* Each group as wide as its share of the names: a short group stays narrow, so the long ones spread into columns
          and no box stands tall and mostly empty. Side by side they keep one height. */}
      <div className="flex gap-2 max-md:flex-col">
        {groups.map(({ group, rows }) => (
          <div key={group} style={{ flexGrow: rows.length }} className="min-w-[148px] basis-0 rounded-control border border-[var(--pg-ly-line-soft)] bg-card px-3 pb-[7px] pt-2 max-md:basis-auto" data-testid={`${props.testId}-${group}`}>
            <h5 className="mb-[3px] flex items-center gap-1.5 text-[11.5px] font-semibold"><Key group={group} />{o(TITLED[group])}</h5>
            <ul className="columns-[128px] gap-3.5 text-xs leading-[1.75] text-muted-foreground">
              {rows.map((row) => <li key={capId(row)} className="break-inside-avoid">{capName(row)}</li>)}
            </ul>
          </div>
        ))}
      </div>
    </section>
  )
}

/** A place's 平台环境, a button that opens the list. With no `onPick` (no /me of the saved token to list them from) the
 *  link is only said: a button that could not open anything is not drawn. */
export function LinkButton(props: { link: PlatformLink | null; onPick?: () => void; testId: string }): ReactElement {
  const linked = 'inline-flex h-6 min-w-0 items-center gap-1.5 rounded-tip border border-[color-mix(in_oklab,var(--pg-ly-info)_35%,transparent)] bg-[var(--pg-ly-info-soft)] px-2 font-mono text-[11.5px] font-medium text-[var(--pg-ly-info)]'
  if (props.link && !props.onPick) {
    return <span data-testid={props.testId} data-linked="" aria-label={`${o('creds.plat_envs')} ${linkName(props.link)}`} className={linked}><Globe aria-hidden="true" className="h-3 w-3 shrink-0" /><bdi className="truncate">{linkName(props.link)}</bdi></span>
  }
  return props.link ? (
    <button type="button" onClick={props.onPick} aria-label={`${o('creds.plat_envs')} ${linkName(props.link)}`} data-testid={props.testId} data-linked=""
      className={cn(FOCUS, 'pg-ly-press transition-colors hover:border-[var(--pg-ly-info)]', linked)}>
      <Globe aria-hidden="true" className="h-3 w-3 shrink-0" /><bdi className="truncate">{linkName(props.link)}</bdi><ChevronDown aria-hidden="true" className="h-3 w-3 shrink-0" />
    </button>
  ) : (
    <button type="button" onClick={props.onPick} data-testid={props.testId}
      className={cn(FOCUS, 'pg-ly-press inline-flex h-6 items-center gap-1.5 whitespace-nowrap rounded-tip border border-dashed border-border px-2 text-xs text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground')}>
      <Globe aria-hidden="true" className="h-3 w-3 shrink-0" />{o('creds.plat_pick')}
    </button>
  )
}

/** One sentence for a place the platform only lets be viewed: said once, over both systems. */
export function ViewOnlyNote(props: { testId: string }): ReactElement {
  return (
    <p role="note" data-testid={props.testId} className="mb-2 flex items-center gap-2 rounded-control bg-[var(--pg-ly-info-soft)] px-2.5 py-1.5 text-xs text-[var(--pg-ly-info)] [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0">
      <Eye aria-hidden="true" /><span><b>{o('creds.plat_view_only')}</b>{' · '}{o('creds.plat_view_only_note')}</span>
    </p>
  )
}
