// Vault 对比 (approved 2026-11-29, direction A): two secrets, each at its own site·env, mount and path, in one JSON
// diff editor aligned by key (components/json/JsonDiff). Each side's location is one slim path bar that opens the
// picker. Copying to the other side waits there, marked 没保存 (a value can be typed again first), and is saved through
// the usual review as a NEW version: copies only add or replace values, never remove a key. The AI compares through
// vault_compare_keys (names and statuses only) and never writes from here. Each side asks what can be done at its own
// place (capabilities.ts): nothing is copied to a side that cannot be written there. A side whose values the platform
// hid (`masked`) is not compared at all (PLAN D7, as the AI's vault_compare_keys refuses it): `*******` says nothing.
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { ArrowLeft, ArrowLeftRight, ArrowRight, ChevronDown, ChevronUp, Clock, Copy, MoreHorizontal, Waves } from 'lucide-react'

import { getPersistedValue, setPersistedValue } from '@/lib/app-persistence'
import { PRIMARY_BUTTON, TEXT_BUTTON, notify } from '../components/page'
import { JsonDiff, type Copied } from '../components/json/JsonDiff'
import { across, alignJson, keepsKeys, kindChanges, onlyRuns, pathOf, putIn, setAt, setAtOwned, withPending, withPendingAll, type Json, type PendingEdit, type Side, type Step } from '../components/json/jsonLines'
import { cn } from '../features/workbench/cn'
import { allowed, guarded, useCapabilities } from './capabilities'
import { vaultRead, type Place, type VaultSecret } from './opsApi'
import { tn } from '../lib/i18n'
import { o } from './ops.strings'
import { ArrivingProblem, Quiet } from './parts'
import { useHeld, VaultReview, VaultSheet } from './VaultReview'
import { splitPath, VaultLocPicker } from './VaultLocPicker'
import { missingObject, pretty, type Fields } from './vaultJson'

export interface VaultLoc extends Place { mount: string; path: string }
type Read = { state: 'loading' } | { state: 'ok'; secret: VaultSecret | null } | { state: 'error'; error: unknown }
type Pending = Map<string, PendingEdit>

export const RECENT_KEY = 'penguin.vault.compare.recent'
const RECENT_MAX = 10
type Recent = { left: VaultLoc; right: VaultLoc; at: number }
const locKey = (loc: VaultLoc): string => `${loc.site}/${loc.env}|${loc.mount}|${loc.path}`
const chosen = (loc: VaultLoc): boolean => loc.site !== '' && loc.env !== '' && loc.mount !== '' && loc.path !== ''
function readRecent(): Recent[] {
  try { const list = JSON.parse(getPersistedValue(RECENT_KEY) ?? '[]') as Recent[]; return Array.isArray(list) ? list : [] } catch { return [] }
}
function remember(left: VaultLoc, right: VaultLoc): void {
  const id = `${locKey(left)}>${locKey(right)}`
  setPersistedValue(RECENT_KEY, JSON.stringify([{ left, right, at: Date.now() }, ...readRecent().filter((one) => `${locKey(one.left)}>${locKey(one.right)}` !== id)].slice(0, RECENT_MAX)))
}
/** A Vault time in MYT, to the minute. */
const myt = (iso: string | null): string => (iso ? `${new Date(Date.parse(iso) + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ')} MYT` : '') // i18n-ignore: the zone's name, as every page writes it

const dataOf = (read: Read): Fields => (read.state === 'ok' ? read.secret?.data ?? {} : {})
// A key copied in follows `like`'s order (the side it came from): its row stays where it was drawn.
const applied = (base: Fields, pending: Pending, like?: Fields): Fields => [...pending.values()].reduce<Json>((data, one) => setAt(data, one.at, one.value, like as Json | undefined), base as Json) as Fields

/** `items` (each already at its path on this side) added to what waits on a side whose stored data is `base`, each put
 *  in where a list goes on past its place (`lone`, putIn). Applied once: one working copy takes every item in turn
 *  (setAtOwned), and only if that would drop a key of `base` is each item tried alone as before, the ones that would
 *  refused (final review perf-compare-copy-all-cubic: copying all of a 3,000-key side applied every waiting edit twice
 *  per item). */
export function copyInto(base: Fields, pending: Pending, items: readonly PendingEdit[], lone: ReadonlySet<string>): { next: Pending; refused: number } {
  const owned = new WeakSet<object>()
  let work = applied(base, pending) as Json
  const edits = items.map((item) => {
    const one = putIn(work, item, lone)
    work = setAtOwned(work, one.at, one.value, owned)
    return one
  })
  // A copy only adds or replaces values: one that would drop a key there (another shape) is not made.
  if (keepsKeys(base as Json, work)) return { next: withPendingAll(pending, edits), refused: 0 }
  let next = pending
  let refused = 0
  for (const item of items) {
    const tried = withPending(next, putIn(applied(base, next) as Json, item, lone))
    if (keepsKeys(base as Json, applied(base, tried) as Json)) next = tried
    else refused += 1
  }
  return { next, refused }
}

/** A side's whole location as one path; any part opens the picker. */
function LocBar(props: { side: Side; loc: VaultLoc; read?: Read; onPick(): void; meta?: boolean; testId?: string }): ReactElement {
  const { loc } = props
  const { secret, lane } = splitPath(loc.path)
  const part = 'min-w-0 rounded-tiny px-1 py-0.5 hover:bg-[var(--pg-ly-accent-soft)]'
  const slash = <span className="opacity-40" aria-hidden="true">/</span>
  const word = o(props.side === 'L' ? 'compare.left' : 'compare.right')
  const found = props.read?.state === 'ok' ? props.read.secret : undefined
  return (
    <div className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-[13px]" data-testid={props.testId ?? `loc-${props.side}`}>
      <span className={cn('inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-tiny text-[11px] font-bold text-white', props.side === 'L' ? 'bg-[var(--vc-del-bar)]' : 'bg-[var(--vc-add-bar)]')} aria-hidden="true">{o(props.side === 'L' ? 'compare.badge_left' : 'compare.badge_right')}</span>
      {!chosen(loc) ? (
        <button type="button" className="flex items-center gap-1 rounded-tiny px-1 py-0.5 font-medium text-primary hover:bg-[var(--pg-ly-accent-soft)]" onClick={props.onPick}>
          {o('compare.pick_side', { side: word })}<ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      ) : (
        <button type="button" aria-label={o('compare.change_side', { side: word })} onClick={props.onPick} className="flex min-w-0 flex-1 flex-wrap items-center gap-x-0.5 text-left font-mono">
          <span className={part}>{loc.site}·{loc.env}</span>{slash}<span className={part}>{loc.mount}</span>{slash}
          {lane !== '' && <><span className={cn(part, 'inline-flex items-center gap-1')}><Waves className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />{lane}</span>{slash}</>}
          <span className={cn(part, 'font-semibold')}>{secret}</span>
          <ChevronDown className="ml-0.5 h-3.5 w-3.5 opacity-60" aria-hidden="true" />
        </button>
      )}
      {props.meta !== false && found !== undefined && (
        <span className="vc-muted ml-auto shrink-0 whitespace-nowrap text-[11.5px]">{found === null ? o('compare.no_secret') : found.createdTime === null ? `v${found.version}` : `v${found.version} · ${myt(found.createdTime)}`}</span>
      )}
    </div>
  )
}

export function VaultCompare(props: { places: readonly Place[]; left: VaultLoc; right: VaultLoc; onLocs(left: VaultLoc, right: VaultLoc): void }): ReactElement {
  const { left, right } = props
  const [reads, setReads] = useState<Record<Side, Read>>({ L: { state: 'loading' }, R: { state: 'loading' } })
  const [pending, setPending] = useState<Record<Side, Pending>>({ L: new Map(), R: new Map() })
  const [picking, setPicking] = useState<Side | null>(null)
  const [reviewing, setReviewing] = useState<Side | null>(null)
  const [more, setMore] = useState(false)
  // The ⋯ menu closes on Escape and on a click outside it; opened, its first item has the focus.
  useEffect(() => {
    if (!more) return
    const away = (event: MouseEvent): void => { if (!(event.target as Element | null)?.closest?.('[data-more]')) setMore(false) }
    const key = (event: KeyboardEvent): void => { if (event.key === 'Escape') setMore(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', key)
    document.querySelector<HTMLElement>('[data-testid="more-menu"] [role="menuitem"]:not(:disabled)')?.focus()
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', key) }
  }, [more])
  const [foldAll, setFoldAll] = useState(0)
  const ready = chosen(left) && chosen(right)
  const key = `${locKey(left)}>${locKey(right)}`
  // What is compared now: an answer about what was compared before is dropped.
  const comparing = useRef(key)
  comparing.current = key
  // What can be done at each side's own place: a side is read once that is known, and never where it cannot be.
  const [again, setAgain] = useState(0)
  const capsL = useCapabilities(chosen(left) ? left : null, again)
  const capsR = useCapabilities(chosen(right) ? right : null, again)
  const readSide = (side: Side): Promise<boolean> => {
    const asked = key
    const loc = side === 'L' ? left : right
    const caps = side === 'L' ? capsL : capsR
    const read = caps === undefined || 'failed' in caps ? Promise.reject<VaultSecret | null>(caps?.failed) : guarded(caps, 'vault_read', undefined, () => vaultRead(loc, loc.mount, loc.path))
    return read.then(
      (secret) => { if (comparing.current === asked) setReads((now) => ({ ...now, [side]: { state: 'ok', secret } })); return true },
      (error: unknown) => { if (comparing.current === asked) setReads((now) => ({ ...now, [side]: { state: 'error', error } })); return false })
  }
  useEffect(() => {
    if (!ready || capsL === undefined || capsR === undefined) return
    setReads({ L: { state: 'loading' }, R: { state: 'loading' } })
    setPending({ L: new Map(), R: new Map() })
    setReviewing(null)
    void Promise.all([readSide('L'), readSide('R')])
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, capsL, capsR])
  /** A side read again; where what can be done at its place could not be read, that first (the sides follow it). */
  const retrySide = (side: Side): Promise<boolean> => {
    const caps = side === 'L' ? capsL : capsR
    if (caps === undefined || !('failed' in caps)) return readSide(side)
    setAgain((n) => n + 1)
    return Promise.resolve(false)
  }
  const both = reads.L.state === 'ok' && reads.R.state === 'ok'
  // The sides whose values the platform hid: with one, nothing is compared.
  const maskedSides = (['L', 'R'] as const).filter((side) => { const read = reads[side]; return read.state === 'ok' && read.secret?.masked === true })
  // A side can take a copy (and its save) where a write of what is there is done: an existing secret, or a new one.
  const writable = (side: Side): boolean => {
    const caps = side === 'L' ? capsL : capsR
    const read = reads[side]
    return caps !== undefined && !('failed' in caps) && read.state === 'ok' && allowed(caps, 'vault_write', read.secret ? 'existing' : 'new')
  }
  const locked = { L: !writable('L'), R: !writable('R') }
  useEffect(() => { if (ready && both) remember(left, right) }, [ready, both, key]) // eslint-disable-line react-hooks/exhaustive-deps

  const base = useMemo(() => ({ L: dataOf(reads.L), R: dataOf(reads.R) }), [reads])
  const after = useMemo(() => ({ L: applied(base.L, pending.L, base.R), R: applied(base.R, pending.R, base.L) }), [base, pending])
  const sideWord = (side: Side): string => o(side === 'L' ? 'compare.left' : 'compare.right')
  const pendingPaths = useMemo(() => ({ L: new Set([...pending.L.values()].map((one) => pathOf(one.at))), R: new Set([...pending.R.values()].map((one) => pathOf(one.at))) }), [pending])
  /** `items` at their paths on the other side (`own`: on `to` itself, an edit). */
  const copyAcross = (to: Side, items: Copied, own = false): void => {
    const from: Side = to === 'L' ? 'R' : 'L'
    // A value of another kind at one place stands on both sides alone, and is replaced, not put in beside (recheck S1).
    const pairs = alignJson(after.L as Json, after.R as Json)
    const kinds = kindChanges(pairs)
    // Each path where `to` has it: a list's entry may stand across from one at another place there (recheck K2).
    const there = across(pairs)?.[to] ?? ((at: Step[]) => at)
    const lone = new Set(pairs.flatMap((p) => (p[to] ? [] : [JSON.stringify(there(p[from]!.at))])).filter((id) => !kinds.has(id)))
    const { next, refused } = copyInto(base[to], pending[to], own ? items : items.map((item) => ({ at: there(item.at), value: item.value })), lone)
    if (refused > 0) notify('error', tn('ops.compare.would_drop', refused, { side: sideWord(to) }))
    setPending((now) => ({ ...now, [to]: next }))
  }
  const edit = (side: Side, at: Step[], value: Json): void => copyAcross(side, [{ at, value }], true)
  const runs = useMemo(() => {
    const pairs = alignJson(after.L as Json, after.R as Json)
    return { L: onlyRuns(pairs, 'L').flatMap((run) => run.items), R: onlyRuns(pairs, 'R').flatMap((run) => run.items) }
  }, [after])
  const copyJson = (side: Side): void => { void navigator.clipboard?.writeText(pretty(after[side])).then(() => notify('success', o('common.copied'))) }

  const differs = [left.site !== right.site || left.env !== right.env ? o('compare.part_place') : '', left.mount !== right.mount ? o('compare.part_mount') : '',
    splitPath(left.path).lane !== splitPath(right.path).lane ? o('compare.part_lane') : '', splitPath(left.path).secret !== splitPath(right.path).secret ? o('compare.part_secret') : ''].filter(Boolean)
  const status = differs.length === 0 ? o('compare.same_place') : o('compare.differs', { parts: differs.join(o('compare.part_join')) })

  const reviewSide = reviewing
  const reviewLoc = reviewSide === 'L' ? left : right
  const reviewRead = reviewSide ? reads[reviewSide] : undefined
  // What can be done at the reviewed side's own place (a side is reviewed only once that was read).
  const reviewCaps = reviewSide === 'L' ? capsL : capsR
  const review = useHeld(reviewSide && reviewRead?.state === 'ok' ? (
    <VaultReview place={reviewLoc} caps={reviewCaps === undefined || 'failed' in reviewCaps ? null : reviewCaps} mount={reviewLoc.mount} path={reviewLoc.path} before={reviewRead.secret?.data ?? null} after={after[reviewSide]} baseVersion={reviewRead.secret?.version ?? 0}
      onBack={() => setReviewing(null)} onDiscard={() => { setPending((now) => ({ ...now, [reviewSide]: new Map() })); setReviewing(null) }}
      onSaved={(version) => {
        notify('success', o('vault.saved', { n: version }))
        setReviewing(null)
        setPending((now) => ({ ...now, [reviewSide]: new Map() }))
        void readSide(reviewSide)
      }} />
  ) : null)

  const pickerStart = (side: Side): VaultLoc => {
    const mine = side === 'L' ? left : right
    const theirs = side === 'L' ? right : left
    return chosen(mine) ? mine : { site: theirs.site || props.places[0]?.site || '', env: theirs.env || props.places[0]?.env || '', mount: theirs.mount, path: '' }
  }
  const heads: [ReactElement, ReactElement] = [
    <LocBar key="L" side="L" loc={left} read={ready ? reads.L : undefined} onPick={() => setPicking('L')} />,
    <LocBar key="R" side="R" loc={right} read={ready ? reads.R : undefined} onPick={() => setPicking('R')} />,
  ]
  const recent = readRecent()
  const recentRows = (inMenu: boolean): ReactElement[] => recent.map((one, i) => (
    <div key={i} role={inMenu ? 'menuitem' : 'button'} tabIndex={0} data-testid="recent-compare"
      onClick={() => { setMore(false); props.onLocs(one.left, one.right) }} onKeyDown={(event) => { if ((event.key === 'Enter' || event.key === ' ') && !event.nativeEvent.isComposing) { event.preventDefault(); setMore(false); props.onLocs(one.left, one.right) } }}
      className="vc-bd flex w-full cursor-pointer flex-wrap items-center gap-x-2 gap-y-0.5 border-b px-1 py-1 text-left last:border-b-0 hover:bg-[var(--vc-head)]">
      <LocBar side="L" loc={one.left} meta={false} onPick={() => undefined} testId="recent-L" /><ArrowLeftRight className="vc-muted h-3.5 w-3.5" aria-hidden="true" />
      <LocBar side="R" loc={one.right} meta={false} onPick={() => undefined} testId="recent-R" />
      <span className="vc-muted ml-auto pr-2 text-[11.5px]">{myt(new Date(one.at).toISOString())}</span>
    </div>
  ))
  const menuItem = (icon: ReactElement, label: string, onClick: () => void, hint?: string, disabled?: boolean): ReactElement => (
    <button type="button" role="menuitem" disabled={disabled} onClick={() => { setMore(false); onClick() }}
      className="flex w-full items-center gap-2.5 rounded-tip px-2.5 py-2 text-left text-[13px] hover:bg-[var(--pg-ly-accent-soft)] disabled:opacity-50">
      <span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4" aria-hidden="true">{icon}</span><span className="min-w-0 flex-1">{label}</span>{hint && <span className="text-[11.5px] text-muted-foreground">{hint}</span>}
    </button>
  )
  const toolbarEnd = (
    <>
      <button type="button" title={o('compare.swap')} aria-label={o('compare.swap')} onClick={() => props.onLocs(right, left)} className="inline-flex h-8 items-center rounded-control px-2 hover:bg-[var(--pg-ly-well)]"><ArrowLeftRight className="h-4 w-4" /></button>
      <button type="button" data-more="" aria-label={o('compare.more')} aria-expanded={more} onClick={() => setMore(!more)} className={cn('inline-flex h-8 items-center rounded-control px-2 hover:bg-[var(--pg-ly-well)]', more && 'bg-[var(--pg-sel)]')}><MoreHorizontal className="h-4 w-4" /></button>
      {more && (
        <div role="menu" data-more="" aria-label={o('compare.more')} className="pg-scrim-in absolute right-0 top-[calc(100%+6px)] z-30 w-[330px] rounded-card border border-border bg-card p-1 shadow-[var(--pg-ly-shadow-pop)]" data-testid="more-menu">
          {!locked.R && menuItem(<ArrowRight />, o('compare.all_to_right'), () => copyAcross('R', runs.L), String(runs.L.length), runs.L.length === 0)}
          {!locked.L && menuItem(<ArrowLeft />, o('compare.all_to_left'), () => copyAcross('L', runs.R), String(runs.R.length), runs.R.length === 0)}
          {!(locked.L && locked.R) && <div className="my-1 h-px bg-border" />}
          {menuItem(<Copy />, o('compare.copy_json_left'), () => copyJson('L'))}
          {menuItem(<Copy />, o('compare.copy_json_right'), () => copyJson('R'))}
          {menuItem(<Copy />, o('compare.copy_missing'), () => { void navigator.clipboard?.writeText(pretty(missingObject(after.L, after.R, 'empty', 'all', new Set()))).then(() => notify('success', o('common.copied'))) })}
          {menuItem(<ChevronUp />, o('compare.fold_all'), () => setFoldAll((n) => n + 1))}
          {recent.length > 0 && <><div className="my-1 h-px bg-border" /><div className="flex items-center gap-1.5 px-2.5 pb-1 pt-1.5 text-[11.5px] font-semibold text-muted-foreground"><Clock className="h-3.5 w-3.5" aria-hidden="true" />{o('compare.recent')}</div>
            <div className="vc-ed max-h-[260px] overflow-y-auto rounded-control border">{recentRows(true)}</div></>}
        </div>
      )}
    </>
  )
  const pendingBar = (['L', 'R'] as const).filter((side) => pending[side].size > 0).map((side) => (
    <div key={side} className="vc-bd flex flex-wrap items-center gap-3 border-t bg-[var(--vc-add-bg)] px-3 py-2 font-sans text-[13px]" data-testid="vault-compare-pending">
      <span className="min-w-0 flex-1"><strong>{o('compare.pending', { side: sideWord(side), n: pending[side].size })}</strong>{o('compare.pending_list', { paths: [...pending[side].values()].map((one) => one.at.map((step) => (typeof step === 'number' ? `[${step}]` : step)).join(' › ')).join('、') })}</span>
      <button type="button" className={TEXT_BUTTON} onClick={() => setPending((now) => ({ ...now, [side]: new Map() }))}>{o('compare.undo')}</button>
      <button type="button" className={PRIMARY_BUTTON} onClick={() => setReviewing(side)}>{o('compare.review_save')}</button>
    </div>
  ))

  let body: ReactElement
  if (!ready) {
    body = (
      <div className="flex w-full flex-col gap-3">
        <h2 className="text-[16px] font-semibold">{o('compare.title')}</h2>
        <div className="vc-ed flex min-h-[420px] flex-col overflow-hidden rounded-card border shadow-[var(--pg-ly-shadow)]">
          <div className="vc-head vc-bd grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] divide-x divide-[var(--vc-line)] border-b max-md:grid-cols-1 max-md:divide-x-0 max-md:divide-y">{heads}</div>
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 overflow-y-auto p-6">
            <p className="vc-muted text-center text-[14px]">{o('compare.pick_both')}</p>
            {recent.length > 0 && (
              <div className="w-full max-w-[760px]">
                <div className="vc-muted mb-2 flex items-center gap-1.5 text-[12.5px] font-semibold"><Clock className="h-3.5 w-3.5" aria-hidden="true" />{o('compare.recent')}</div>
                <div className="vc-bd overflow-hidden rounded-control border">{recentRows(false)}</div>
              </div>
            )}
          </div>
        </div>
      </div>
    )
  } else if (reads.L.state === 'error' || reads.R.state === 'error') {
    body = <div className="flex flex-col gap-3">{(['L', 'R'] as const).map((side) => { const read = reads[side]; return read.state === 'error' ? <ArrivingProblem key={side} error={read.error} place={side === 'L' ? left : right} onRetry={() => retrySide(side)} /> : null })}</div>
  } else if (!both) {
    body = <div className="pg-ops-wait"><Quiet>{o('common.loading')}</Quiet></div>
  } else if (maskedSides.length > 0) {
    body = (
      <div className="flex min-h-0 w-full flex-1 flex-col gap-3" data-testid="vault-compare-masked">
        <h2 className="text-[16px] font-semibold">{o('compare.title')}</h2>
        <div className="vc-ed flex flex-col overflow-hidden rounded-card border shadow-[var(--pg-ly-shadow)]">
          <div className="vc-head vc-bd grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] divide-x divide-[var(--vc-line)] border-b max-md:grid-cols-1 max-md:divide-x-0 max-md:divide-y">{heads}</div>
          <p role="note" className="bg-warning/10 px-3 py-3 font-sans text-[13px]" data-testid="vault-compare-masked-note">
            {maskedSides.length === 2 ? o('compare.masked_both') : o('compare.masked_one', { side: sideWord(maskedSides[0]!) })}
          </p>
        </div>
      </div>
    )
  } else {
    body = <JsonDiff left={after.L as Json} right={after.R as Json} heads={heads} title={o('compare.title')} pending={pendingPaths} onCopyAcross={copyAcross} onEdit={edit} locked={locked}
      toolbarEnd={toolbarEnd} status={status} footer={pendingBar.length > 0 ? <>{pendingBar}</> : undefined} foldAll={foldAll} />
  }

  return (
    <section className="flex min-h-0 w-full flex-1 flex-col" data-testid="vault-compare">
      {body}
      {picking && (
        <VaultLocPicker side={picking} places={props.places} start={pickerStart(picking)} otherSecret={splitPath((picking === 'L' ? right : left).path).secret}
          otherText={chosen(picking === 'L' ? right : left) ? o('compare.other_is', { side: sideWord(picking === 'L' ? 'R' : 'L'), where: `${(picking === 'L' ? right : left).site}·${(picking === 'L' ? right : left).env} / ${(picking === 'L' ? right : left).mount} / ${(picking === 'L' ? right : left).path}` }) : ''}
          onClose={() => setPicking(null)}
          onPick={(loc) => { setPicking(null); if (picking === 'L') props.onLocs(loc, right); else props.onLocs(left, loc) }} />
      )}
      {review.held && <VaultSheet label={o('vault.review_title')} leaving={review.leaving} onDismiss={() => setReviewing(null)}>{review.held}</VaultSheet>}
    </section>
  )
}
