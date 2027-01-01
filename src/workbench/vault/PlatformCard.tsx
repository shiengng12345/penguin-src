// Settings › 连接与凭据 › 平台: one address and one 平台令牌 that can serve the Vault and Argo CD of many environments.
// It is the same `ConnectionPanel` as Jenkins' (the form, the values in full, 测试连接, 清除凭据); under the values it
// shows what Rust read from the platform's `/me` (`platform_state`): how long the token lives, what it may do, and the
// 平台环境 it reaches, the list in a centred popup (the same popup picks one for a place: `EnvList` with `pick`). Rust
// keeps that answer without the token and reads it again only when asked (each read costs one of the token's reads).
// The token's state (有效 / 快过期了 / 已过期 / 被拒绝) is Rust's (`PlatformState.token`); the ring counts the days `/me` gives.
import { useState, useSyncExternalStore, type CSSProperties, type ReactElement, type ReactNode } from 'react'
import { Check, ChevronRight, Clock, Eye, Plus, TriangleAlert } from 'lucide-react'

import { ConfirmDialog, FOCUS, PRIMARY_BUTTON, QUIET_DANGER_BUTTON, ROW_BUTTON, Sheet, SheetHead, StatusPill, Tag, TEXT_BUTTON, Tile, TONE_TEXT, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate, tn, tOr, type KeysUnder, type PluralKey } from '../lib/i18n'
import type { PlatformLink } from '../sites/sitesApi'
import { ConnectionPanel, SYSTEM_NAME, SYSTEM_TONE, systemIcon, systemName, type ConnectionPanelProps, type Held } from './ConnectionPanel'
import { useLeave } from './motion'
import { errorText, setPlatformUrl, tokenRefused, type PlatformMe, type PlatformState, type TokenState } from './opsApi'
import { o, type OpsKey } from './ops.strings'
import { Tick } from './parts'

/** The ring's circle (r = 20 in a 52 box). */
const RING = 2 * Math.PI * 20
// shortcut: /me says when the token ends, not how long it was made for, so the ring is out of 90 days (the longest
// token the platform makes); fill it from the token's real life once /me gives one.
const LONGEST_DAYS = 90
/** Past this many 平台环境 a tick would be thinner than the gaps between them: they join into one bar. */
const TICKS_APART = 30

/** A token Penguin has a `/me` for, as Rust judges it. */
type Life = 'valid' | 'expiring' | 'expired' | 'rejected'
const LIFE_TONE: Record<Life, LayerTone> = { valid: 'ok', expiring: 'warn', expired: 'bad', rejected: 'bad' }
const LIFE_WORD: Record<Life, OpsKey> = { valid: 'creds.plat_life_ok', expiring: 'creds.plat_life_soon', expired: 'creds.plat_life_dead', rejected: 'creds.plat_life_refused' }
/** Rust's state of the token; with a `/me` kept it is one of the four (`me.state`, the clock's, only stands in). */
const lifeOf = (token: TokenState, me: PlatformMe): Life => (token === 'valid' || token === 'expiring' || token === 'expired' || token === 'rejected' ? token : me.state)
/** Expired or refused: everything that goes through the platform has stopped, and only a new token helps. */
export const tokenStopped = (token: TokenState): boolean => token === 'expired' || token === 'rejected'

/** The last day counts hours (Rust counts days up: the last day is 1). */
const inHours = (me: PlatformMe): boolean => me.state !== 'expired' && me.daysLeft <= 1

/** How long a token that is running out has left, in one of three sentences: days, hours on the last day (counted:
 *  1 hour, 2 hours), under an hour. */
export const leftIn = (me: PlatformMe, [days, hours, underHour]: readonly [OpsKey, KeysUnder<'ops.', PluralKey>, OpsKey]): string =>
  (!inHours(me) ? o(days, { n: me.daysLeft }) : me.hoursLeft > 0 ? tn(`ops.${hours}`, me.hoursLeft) : o(underHour))

/** The panel's word for the card: 还没加 with nothing saved, the token's end when it is near or past, its refusal. */
export function pillOf(state: PlatformState): ConnectionPanelProps['pill'] {
  if (state.address === null && !state.tokenSaved) return { tone: 'neutral', word: o('creds.plat_none') }
  if (state.token === 'expired') return { tone: 'bad', word: o('creds.plat_pill_dead'), icon: <TriangleAlert /> }
  if (state.token === 'rejected') return { tone: 'bad', word: o('creds.plat_pill_refused'), icon: <TriangleAlert /> }
  if (state.token !== 'expiring' || !state.me) return undefined
  return { tone: 'warn', word: leftIn(state.me, ['creds.plat_pill_soon', 'creds.plat_pill_soon_hours', 'creds.plat_pill_soon_under_hour']), icon: <Clock /> }
}

// The 平台 form is open somewhere (the token strip steps aside meanwhile, as the approved mock does).
let formOpen = false
const formListeners = new Set<() => void>()
const setFormOpen = (open: boolean): void => { formOpen = open; for (const listener of formListeners) listener() }
export const usePlatformFormOpen = (): boolean =>
  useSyncExternalStore((listener) => { formListeners.add(listener); return () => { formListeners.delete(listener) } }, () => formOpen, () => false)

export interface PlatformCardProps {
  /** undefined: not read yet; 'failed': it could not be read (never shown as "nothing saved": saving there would replace it). */
  state: PlatformState | undefined | 'failed'
  held: Held
  onRetry(): void
  /** After a save: reads `/me` for the new address or token and says what it read. */
  onSaved(): Promise<string>
  onChanged(): void
  /** The token strip's 换令牌 asked (a new number each time): the form opens in the 新令牌 field. */
  renewAsked?: number
  /** That ask was handled (the form opened, or was open already). */
  onRenewed?(): void
}

export function PlatformCard(props: PlatformCardProps): ReactElement {
  const { state } = props
  const name = systemName('platform')
  return (
    <Sheet label={name} testId="creds-platform-card">
      {state === 'failed' ? (
        <div className="flex items-center gap-3 px-4 py-4 text-sm" data-testid="platform-state-failed">
          <Tile icon={systemIcon('platform')} tone={SYSTEM_TONE.platform} />
          <span className="flex-1 text-destructive">{o('creds.address_read_failed')}</span>
          <button type="button" className={PRIMARY_BUTTON} onClick={props.onRetry}>{o('common.retry')}</button>
        </div>
      ) : state !== undefined && (
        <ConnectionPanel bare system="platform" place={null} url={state.address} status={state.status} held={props.held} sub={o('creds.plat_sub')}
          pill={pillOf(state)} renew={state.token === 'expiring' || tokenStopped(state.token) ? o('creds.plat_renew') : undefined} renewAsked={props.renewAsked} onRenewed={props.onRenewed} onEditing={setFormOpen}
          empty={(open, ref) => (
            <>
              <SheetHead icon={systemIcon('platform')} tone={SYSTEM_TONE.platform} title={name} sub={o('creds.plat_sub')}>
                <StatusPill dot testId="creds-platform-state">{o('creds.plat_none')}</StatusPill>
              </SheetHead>
              <EmptyStrip>
                <button ref={ref} type="button" className={PRIMARY_BUTTON} disabled={props.held === undefined} onClick={open} data-testid="creds-platform-add">
                  <Plus aria-hidden="true" />{o('creds.plat_add')}
                </button>
              </EmptyStrip>
            </>
          )}
          onSaveAddress={setPlatformUrl} onSaved={props.onSaved} onChanged={props.onChanged} testId="creds-platform">
          {state.address !== null && state.tokenSaved && <PlatformRead state={state} />}
        </ConnectionPanel>
      )}
    </Sheet>
  )
}

/** Nothing saved yet (the approved mock's strip, new look): what the platform is for, the three steps (in a row where
 *  there is room), and 添加平台 right there. No penguin: the page around it has data (RULES.md, mascot only twice). */
function EmptyStrip(props: { children: ReactNode }): ReactElement {
  const steps = [o('creds.plat_step1'), o('creds.plat_step2'), o('creds.plat_step3')]
  return (
    <div className="@container border-t border-[var(--pg-ly-line-soft)] px-[18px] pb-4 pt-3" data-testid="creds-platform-empty">
      <div className="flex items-center gap-[18px]">
        <div className="min-w-0 flex-1">
          <h3 className="text-[14.5px] font-[650] leading-tight">{o('creds.plat_empty_title')}</h3>
          <p className="mt-[3px] text-[13px] text-muted-foreground">{o('creds.plat_empty_lead')}</p>
          <ol className="my-2.5 grid gap-2 @[40rem]:grid-cols-3">
            {steps.map((step, i) => (
              <li key={i} style={{ '--pg-i': i } as CSSProperties} className="pg-rise-item flex min-h-10 items-center gap-2 rounded-control border border-[var(--pg-ly-line)] px-2.5 py-1.5 text-[12.5px] text-muted-foreground">
                <span aria-hidden="true" className="grid h-5 w-5 shrink-0 place-items-center rounded-round border border-[var(--pg-ly-line)] text-[11px] font-semibold text-foreground">{i + 1}</span>{step}
              </li>
            ))}
          </ol>
          {props.children}
        </div>
      </div>
    </div>
  )
}

/** What Penguin read from the platform with the saved token, or why it has not. After a failed read the tiles are what
 *  was read last time, and say so. */
function PlatformRead(props: { state: PlatformState }): ReactElement {
  const { me, error, token } = props.state
  const [listing, setListing] = useState(false)
  const list = useLeave(listing)
  const last = error !== null || tokenStopped(token)
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid="creds-platform-read">
      {/* A token that no longer works is said by the pill, the ring and the note: no read error beside them. */}
      {error && !(me !== null && tokenRefused(error)) && <p role="status" className="text-xs text-destructive" data-testid="creds-platform-read-error">{o('creds.plat_read_failed', { why: errorText(error) })}</p>}
      {me === null ? (
        !error && <p className="text-xs text-muted-foreground" data-testid="creds-platform-unread">{o('creds.plat_unread')}</p>
      ) : (
        <>
          <div className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"><Eye className="h-3 w-3" aria-hidden="true" />{o('creds.plat_read_title')}</div>
          {/* Three side by side where they fit; two, the list under them, in a narrower window; one under the other at phone width. */}
          <div className="@container">
            <div className="grid gap-2.5 @[34rem]:grid-cols-2 @[50rem]:grid-cols-3" data-testid="creds-platform-tiles">
              <LifeTile me={me} life={lifeOf(token, me)} />
              <RightsTile me={me} last={last} />
              <EnvsTile me={me} last={last} onList={() => setListing(true)} />
            </div>
          </div>
          <Note life={lifeOf(token, me)} />
        </>
      )}
      {list.shown && me && <EnvList me={me} token={token} leaving={list.leaving} onClose={() => setListing(false)} />}
    </div>
  )
}

function TileBox(props: { title: string; testId: string; className?: string; children: ReactNode }): ReactElement {
  return (
    <section aria-label={props.title} data-testid={props.testId} className={cn('flex min-w-0 flex-col gap-1.5 rounded-card border border-[var(--pg-ly-line)] px-3 pb-2.5 pt-2', props.className)}>
      <h4 className="text-[11.5px] font-semibold text-muted-foreground">{props.title}</h4>
      {props.children}
    </section>
  )
}

/** 令牌有效期: a ring with the days left inside (hours on the last day), the word for its state, and the date. A token
 *  the platform refused keeps its days (the date still stands) in the colour of what stopped. */
function LifeTile(props: { me: PlatformMe; life: Life }): ReactElement {
  const { me, life } = props
  const expired = me.state === 'expired'
  const hours = inHours(me)
  const fill = expired ? 0 : Math.min(1, me.daysLeft / LONGEST_DAYS)
  const tone = LIFE_TONE[life]
  const date = formatDate(new Date(me.expiresAt), { dateStyle: 'medium' })
  return (
    <TileBox title={o('creds.plat_life')} testId="creds-platform-life">
      <div className="flex flex-1 items-center gap-3">
        <span className={cn('relative grid h-[76px] w-[76px] shrink-0 place-items-center', TONE_TEXT[tone])} data-testid="creds-platform-ring" data-fill={fill.toFixed(2)}>
          <svg viewBox="0 0 52 52" aria-hidden="true" className="absolute inset-0 h-full w-full -rotate-90">
            <circle cx="26" cy="26" r="20" fill="none" strokeWidth="4" className={expired ? 'stroke-[var(--pg-ly-bad-soft)]' : 'stroke-[var(--pg-ly-line)]'} />
            {/* A new token's days fill it from where the old one stood: the ring answers the 换令牌. */}
            {fill > 0 && <circle cx="26" cy="26" r="20" fill="none" strokeWidth="4" strokeLinecap="round" strokeDasharray={RING} strokeDashoffset={RING * (1 - fill)}
              className="stroke-current transition-[stroke-dashoffset] duration-700 ease-out motion-reduce:transition-none" />}
          </svg>
          <span className="pg-ly-display relative flex flex-col items-center leading-none">
            {/* The last hour is "<1", never 0. */}
            <b className="text-[23px]"><Tick value={!hours ? me.daysLeft : me.hoursLeft > 0 ? me.hoursLeft : '<1'} /></b>
            <small className="mt-[3px] text-[10.5px] font-semibold opacity-75">{tn(hours ? 'ops.creds.plat_hours' : 'ops.creds.plat_days', !hours ? me.daysLeft : Math.max(1, me.hoursLeft))}</small>
          </span>
        </span>
        <div className="min-w-0">
          <div className={cn('text-sm font-semibold', TONE_TEXT[tone])} data-testid="creds-platform-life-word">{o(LIFE_WORD[life])}</div>
          <div className="mt-0.5 text-[11.5px] text-muted-foreground">{o(expired ? 'creds.plat_expired_on' : 'creds.plat_expires_on', { date })}</div>
        </div>
      </div>
    </TileBox>
  )
}

/** 令牌能做什么: Argo CD and Vault, 能查看 / 能操作 as `/me` says. `last` (past its end, or the last read failed): what it
 *  could do the last time. */
function RightsTile(props: { me: PlatformMe; last: boolean }): ReactElement {
  const can = (word: string): ReactElement => (
    <span className={cn('inline-flex items-center gap-[3px] whitespace-nowrap text-xs font-semibold', props.last ? 'text-muted-foreground' : TONE_TEXT.ok)}>
      <Check className="h-3 w-3" strokeWidth={2.4} aria-hidden="true" />{word}
    </span>
  )
  return (
    <TileBox title={o(props.last ? 'creds.plat_rights_last' : 'creds.plat_rights')} testId="creds-platform-rights">
      <div className="flex flex-1 flex-col justify-center gap-1.5">
        {props.me.systems.map(({ system, canView, canChange }) => (
          <div key={system} className="flex items-center gap-2 text-[12.5px]" data-testid={`creds-platform-can-${system}`}>
            <Tile icon={systemIcon(system)} size="sm" className="bg-card" />
            <b className="min-w-0 flex-1">{SYSTEM_NAME[system]}</b>
            {canView && can(o('creds.plat_view'))}
            {canChange && can(o('creds.plat_operate'))}
            {!canView && !canChange && <span className="text-xs text-muted-foreground">{o('creds.plat_no_access')}</span>}
          </div>
        ))}
      </div>
      <p className="text-[11.5px] text-muted-foreground">{o('creds.plat_operate_note')}</p>
    </TileBox>
  )
}

/** One tick per 平台环境, the usable ones first and filled. */
function Ticks(props: { usable: number; all: number; className?: string }): ReactElement {
  return (
    <span aria-hidden="true" className={cn('flex', props.all <= TICKS_APART && 'gap-[3px]', props.className)} data-testid="creds-platform-ticks">
      {Array.from({ length: props.all }, (_, i) => <i key={i} className={cn('h-2 min-w-0 flex-1 rounded-tiny', i < props.usable ? 'bg-success' : 'shadow-[inset_0_0_0_1px_var(--pg-ly-line)]')} />)}
    </span>
  )
}

const usableOf = (me: PlatformMe): number => me.environments.filter((env) => env.usable).length

/** 平台环境: how many the token may use of how many it sees, and the button that lists them. */
function EnvsTile(props: { me: PlatformMe; last: boolean; onList(): void }): ReactElement {
  const all = props.me.environments.length
  const usable = usableOf(props.me)
  return (
    <TileBox title={o(props.last ? 'creds.plat_envs_last' : 'creds.plat_envs')} testId="creds-platform-envs" className="@[34rem]:col-span-2 @[50rem]:col-span-1">
      <div className="flex flex-1 flex-col justify-center gap-1.5">
        <div className="text-[12.5px] text-muted-foreground" data-testid="creds-platform-usable">
          <b className="pg-ly-display mr-0.5 text-[22px] leading-none text-foreground"><Tick value={usable} /></b> {o('creds.plat_envs_of', { all })}
        </div>
        <Ticks usable={usable} all={all} />
      </div>
      {all > 0 && (
        <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press gap-1 self-start [&>svg]:h-3.5 [&>svg]:w-3.5')} onClick={props.onList} data-testid="creds-platform-list">
          {tn('ops.creds.plat_envs_show', all)}<ChevronRight aria-hidden="true" />
        </button>
      )}
    </TileBox>
  )
}

/** One sentence under the tiles: what saving did not change, what to do about the token's end, or what has stopped. */
function Note(props: { life: Life }): ReactElement {
  const stopped = tokenStopped(props.life)
  const soon = props.life === 'expiring'
  return (
    <p role="note" data-testid="creds-platform-note" className={cn('flex items-center gap-2 rounded-control px-2.5 py-[7px] text-xs [&>svg]:h-3.5 [&>svg]:w-3.5 [&>svg]:shrink-0',
      stopped ? 'bg-[var(--pg-ly-bad-soft)] text-destructive' : soon ? 'bg-[var(--pg-ly-warn-soft)] text-[var(--pg-ly-warn-ink)]' : 'bg-[var(--pg-ly-well)] text-muted-foreground')}>
      {stopped ? <TriangleAlert aria-hidden="true" /> : soon ? <Clock aria-hidden="true" /> : <Check aria-hidden="true" />}
      {o(stopped ? 'creds.plat_note_dead' : soon ? 'creds.plat_note_soon' : 'creds.plat_note_ok')}
    </p>
  )
}

/** A feature of a 平台环境 in plain words; one Penguin has no words for yet is shown as the platform names it. */
const featureWord = (feature: string): string => tOr(`ops.creds.plat_f_${feature}`, feature)

/** `site / project / env`, as a 平台环境 is written everywhere. */
export const linkName = (link: PlatformLink): string => `${link.site} / ${link.project} / ${link.env}`
const sameLink = (a: PlatformLink, b: PlatformLink | null): boolean => b !== null && a.site === b.site && a.project === b.project && a.env === b.env

/** Choosing a 平台环境 for a place: the place (as shown), the one it is linked to now, and what a choice does. */
export interface EnvPick { place: string; linked: PlatformLink | null; onPick(link: PlatformLink): void; onUnlink(): void }

/** Every 平台环境 the token sees, as `site / project / env` with what it may do there; 没有权限 where nothing. With
 *  `pick` the usable ones are choices for a place (Penguin never guesses one), and a linked place can be unlinked.
 *  `token`: a token that stopped lists what was read last, and says so. */
export function EnvList(props: { me: PlatformMe; token?: TokenState; leaving: boolean; onClose(): void; pick?: EnvPick }): ReactElement {
  const { me, pick } = props
  const all = me.environments.length
  const usable = usableOf(me)
  const row = 'grid items-center gap-x-2 gap-y-1 rounded-control border border-[var(--pg-ly-line-soft)] px-2.5 py-1.5 @[44rem]:grid-cols-[minmax(12rem,1fr)_auto]'
  return (
    <ConfirmDialog wide popup leaving={props.leaving} title={o(pick ? 'creds.plat_pick' : 'creds.plat_envs')} onClose={props.onClose}
      footer={pick ? (
        <>
          {pick.linked && <button type="button" className={QUIET_DANGER_BUTTON} onClick={pick.onUnlink} data-testid="platform-picker-unlink">{o('creds.plat_unlink')}</button>}
          <span className="flex-1" />
          <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('common.cancel')}</button>
        </>
      ) : <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('common.close')}</button>}>
      {/* While the token has stopped, the list is the one read last, and says so, the picker's too (MOCK-LESSONS 4). */}
      {pick && <p className="text-xs text-muted-foreground">{o('creds.plat_pick_sub', { place: pick.place })}</p>}
      {(!pick || (props.token !== undefined && tokenStopped(props.token))) && <p className="text-xs text-muted-foreground" data-testid="creds-platform-list-sub">{tn(props.token === 'expired' ? 'ops.creds.plat_list_sub_last' : props.token === 'rejected' ? 'ops.creds.plat_list_sub_refused' : 'ops.creds.plat_list_sub', all)}</p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <Ticks usable={usable} all={all} className="min-w-[8rem] flex-1" />
        <span>{o('creds.plat_n_usable', { n: usable })}</span>
        {usable < all && <span>{o('creds.plat_n_denied', { n: all - usable })}</span>}
      </div>
      {/* Wide, the words sit right of every name; narrower, under every name: never mixed row by row. */}
      <ul className="@container grid gap-1.5" data-testid="creds-platform-env-list">
        {me.environments.map((env) => {
          const name = <bdi className="min-w-0 font-mono text-xs [overflow-wrap:anywhere]">{linkName(env)}</bdi>
          const words = (
            <span className="flex flex-wrap gap-1 @[44rem]:justify-end">
              {env.usable
                ? env.features.map((feature) => <Tag key={feature} tone="info">{featureWord(feature)}</Tag>)
                : <Tag>{o('creds.plat_no_access')}</Tag>}
            </span>
          )
          const chosen = pick !== undefined && sameLink(env, pick.linked)
          return (
            <li key={`${env.site}/${env.project}/${env.env}`}>
              {/* One the token may use nowhere is listed, never a choice. */}
              {pick && env.usable ? (
                <button type="button" aria-pressed={chosen} onClick={() => pick.onPick({ site: env.site, project: env.project, env: env.env })}
                  className={cn(row, FOCUS, 'pg-ly-press w-full text-left transition-colors hover:bg-[var(--pg-ly-well)]', chosen && 'border-transparent bg-[var(--pg-sel)]')}>
                  {name}{words}
                </button>
              ) : <div className={cn(row, !env.usable && 'text-muted-foreground')}>{name}{words}</div>}
            </li>
          )
        })}
      </ul>
    </ConfirmDialog>
  )
}
