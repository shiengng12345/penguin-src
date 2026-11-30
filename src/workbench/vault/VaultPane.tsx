// Vault for one site × environment: on the left a lane is picked, then one of the namespaces that have it; the
// chosen secret as JSON on the right, values in full. Editing uses the Client's body editor; every save goes
// through the side-by-side review (VaultReview). Versions can be read, deleted, restored or destroyed.
// Writing and reviewing a change happen in a sheet centred over the page; what moves here is in motion.ts.
import { useCallback, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactElement } from 'react'
import { ArrowLeft, ChevronRight, FileKey2, Plus, Search, ShieldCheck, Waves } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, EmptyScene, FilterSelect, INPUT, LAYERED, Monogram, PRIMARY_BUTTON, ROW_BUTTON, TEXT_BUTTON, Tag, Tile, notify } from '../components/page'
import { BodyEditor, formatJson } from '../features/workbench/BodyEditor'
import { cn } from '../features/workbench/cn'
import { listPermissions, type CapabilityRow, type Perm } from '../ai/aiApi'
import { tx } from '../lib/i18n'
import { setVaultDefaultMount } from '../sites/sitesApi'
import { JsonViewer } from '../components/json/JsonViewer'
import { pathOf, setAt, withPending, type Json, type PendingEdit } from '../components/json/jsonLines'
import { useEntrance, useListMotion, useSettle } from './motion'
import {
  errorText, vaultDelete, vaultDestroy, vaultList, vaultMounts, vaultRead, vaultUndelete, vaultVersions,
  type Place, type VaultSecret, type VaultVersions,
} from './opsApi'
import { o, type OpsKey } from './ops.strings'
import { cached, keep } from './opsCache'
import { eachLimited, readLocal, writeLocal } from './opsLocal'
import { useStaleSignal } from './paneState'
import { laneTree, sharedLength } from './vaultLanes'
import { ago, ArrivingProblem, DetailHeader, GroupLabel, LINK, ListColumn, OpenInBrowser, Quiet, RefreshButton, Skeleton, Tick, useNow } from './parts'
import { Arrives, KeptDialog, useHeld, VaultReview, VaultSheet } from './VaultReview'
import { fieldDiff, hasChanges, parseSecret, pretty, type Fields } from './vaultJson'

type Entries = { state: 'loading' } | { state: 'ok'; names: string[] } | { state: 'error'; error: unknown }
/** What a place showed last: its KV mounts, the mount open, and every folder's key and folder names (never a value). */
interface VaultSeen { mounts: string[]; mount: string; tree: Record<string, string[]> }

/** Only folders still reachable from the top: a folder deleted since is dropped. */
export function reachable(tree: Record<string, Entries>): Record<string, Entries> {
  const out: Record<string, Entries> = {}
  const walk = (folder: string): void => {
    const entries = tree[folder]
    if (!entries) return
    out[folder] = entries
    if (entries.state === 'ok') for (const name of entries.names) if (name.endsWith('/')) walk(`${folder}${name}`)
  }
  walk('')
  return out
}

/** The sheet over the page ('show': none). */
type View =
  | { kind: 'show' }
  | { kind: 'edit'; text: string }
  | { kind: 'review'; after: Fields }
  | { kind: 'new'; path: string; text: string }
  | { kind: 'review-new'; path: string; after: Fields }

type Inline = Map<string, PendingEdit>
const applyEdits = (data: Fields, edits: Inline): Fields => [...edits.values()].reduce<Json>((at, one) => setAt(at, one.at, one.value), data as Json) as Fields

/** Service folders read together when a mount opens (lanes are found across them). */
const FOLDER_READS_AT_ONCE = 8
const NO_COUNTS: ReadonlyMap<string, number> = new Map()
/** A secret has no Client `{{variables}}`: nothing to show on hover. */
const noVariable = (): string => ''
/** A secret at the mount's top among the lanes' rows: no lane's name has a slash. */
const looseKey = (name: string): string => `/${name}`
/** Nothing in the editor that closing would lose: the JSON says what `from` says. */
const untouched = (text: string, from: Fields): boolean => { const parsed = parseSecret(text); return parsed.ok && !hasChanges(fieldDiff(from, parsed.data)) }

/** The AI's reach over this site's values, from the permission table (nearest override first). */
export function aiReach(rows: readonly CapabilityRow[], place: Place): { read: Perm; write: Perm } {
  const perm = (op: string): Perm => {
    const row = rows.find((one) => one.module === 'vault' && one.op === op)
    if (!row) return 'deny'
    const same = (a: string | null, b: string) => (a ?? '').toLowerCase() === b.toLowerCase()
    return row.overrides.find((one) => same(one.site, place.site) && one.env !== null && same(one.env, place.env))?.perm
      ?? row.overrides.find((one) => same(one.site, place.site) && one.env === null)?.perm
      ?? row.perm
  }
  return { read: perm('read_value'), write: perm('write_value') }
}

/** The AI's permission rows as read last: a secret's note shows them in its first frame and reads them again behind
 *  (a read that fails keeps them, so a note shown stays). */
let permissionsSeen: CapabilityRow[] | null = null
const readPermissions = (): Promise<CapabilityRow[] | null> => listPermissions().then((rows) => (permissionsSeen = rows), () => permissionsSeen)

function AiNote(props: { place: Place }): ReactElement | null {
  const [rows, setRows] = useState(permissionsSeen)
  useEffect(() => { void readPermissions().then(setRows) }, [])
  if (rows === null) return null
  const reach = aiReach(rows, props.place)
  const sentence = reach.read === 'deny' && reach.write === 'deny' ? o('vault.ai_names_only')
    : reach.write === 'deny' ? (reach.read === 'allow' ? o('vault.ai_reads') : o('vault.ai_reads_ask'))
      : o('vault.ai_reads_writes')
  return (
    // No motion of its own: it is there in the secret's first frame (the rows read before) and arrives with it (a
    // second swap-in inside the first would rise twice).
    <div className="pg-ly-sheet flex items-center gap-3 px-4 py-2.5 text-[13px]" data-testid="vault-ai-note">
      <Tile icon={<ShieldCheck />} tone="accent" />
      <span className="min-w-0 flex-1">{sentence}</span>
      <a className={cn(ROW_BUTTON, 'no-underline')} href="#settings/ai-permissions">{o('vault.change_ai')}</a>
    </div>
  )
}

/** The mount a place opens on: the first of `choices` (a link's, the owner's default, the one picked here last, the one
 *  shown here last) that Vault lists, else the first it lists (nothing preset). Before Vault answers (`listed` null),
 *  or when it lists none, the first choice there is. */
export function startMount(listed: readonly string[] | null, choices: ReadonlyArray<string | null | undefined>): string {
  const given = choices.filter((one): one is string => Boolean(one))
  if (listed === null || listed.length === 0) return given[0] ?? ''
  return given.find((one) => listed.includes(one)) ?? listed[0]!
}

export function VaultPane(props: { place: Place; vaultUrl: string | null; /** The owner's default mount here (Settings' sites list). */ defaultMount?: string | null; onCompare(path: string, mount: string): void; onChecked?(): void; /** A link's mount and path, opened once. */ open?: { mount?: string; path?: string } | null }): ReactElement {
  const { place } = props
  // What this place showed last, at once (key names only); Vault is read again behind it.
  const [seen] = useState(() => cached<VaultSeen>(`vault:${place.site}/${place.env}`)?.value)
  const placeId = `${place.site}/${place.env}`
  // The default as it is now: a default set or cleared while the page is open moves only its mark, never the page.
  const defaultMount = useRef(props.defaultMount)
  defaultMount.current = props.defaultMount
  const opening = (): Array<string | null | undefined> => [props.open?.mount, defaultMount.current, readLocal().vaultMount?.[placeId], seen?.mount]
  const [mount, setMountHere] = useState(() => startMount(seen?.mounts ?? null, opening()))
  // A mount the person picked here stays while Vault lists it.
  const picked = useRef(false)
  const setMount = (next: string): void => { picked.current = true; setMountHere(next); writeLocal((local) => ({ ...local, vaultMount: { ...local.vaultMount, [placeId]: next } })) }
  // null: Vault has not answered yet.
  const [mounts, setMounts] = useState<string[] | null>(seen?.mounts ?? null)
  const [fresh, setFresh] = useState(seen === undefined)
  useStaleSignal(!fresh)
  const [mountsError, setMountsError] = useState<unknown>(null)
  const [mountDraft, setMountDraft] = useState('')
  const [tree, setTree] = useState<Record<string, Entries>>(() => (seen && mount === seen.mount ? Object.fromEntries(Object.entries(seen.tree).map(([folder, names]) => [folder, { state: 'ok', names }])) : {}))
  const [find, setFind] = useState('')
  const [lane, setLane] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [secret, setSecret] = useState<{ state: 'idle' } | { state: 'loading' } | { state: 'ok'; value: VaultSecret | null } | { state: 'error'; error: unknown }>({ state: 'idle' })
  const [view, setView] = useState<View>({ kind: 'show' })
  // Values changed in place on the secret shown, not saved yet (the review saves them); another read starts clean.
  const [inline, setInline] = useState<Inline>(new Map())
  const shownSecret = secret.state === 'ok' && secret.value ? `${secret.value.path}@${secret.value.version}` : ''
  useEffect(() => { setInline(new Map()) }, [shownSecret])
  // One value per edit: the viewer keeps its folds and selection while nothing changed.
  const shownValue = useMemo(() => applyEdits((secret.state === 'ok' && secret.value?.data) || {}, inline) as Json, [secret, inline])
  // The secret's versions, in its place: a sheet opened over them (+) leaves them standing behind it.
  const [versionsOpen, setVersionsOpen] = useState(false)
  // Reads of the whole list running (a refresh, a retry of its folders): a lane's count changes once, when they end.
  const [reads, setReads] = useState(0)
  const placeKey = `${place.site}/${place.env}`
  // A save went through and its new version is being read: that secret's card carries a moving light, then its version
  // number settles (a ring and a settle across a card this wide would lurch).
  const [landing, setLanding] = useState({ path: '', busy: false })
  const landLook = useSettle(landing.busy)
  // The secret's note on what the AI may do is read before the first pick, so it is there in that secret's first frame.
  useEffect(() => { void readPermissions() }, [])

  // A mount or place left behind: what it still answers is dropped.
  const reading = useRef(0)
  // Reads that failed, counted: a refresh that added to them shakes its button.
  const failures = useRef(0)
  /** `mine`: the read it is part of (one for a mount or place left behind asks nothing more). */
  const load = useCallback(async (folder: string, mine: number): Promise<string[]> => {
    if (mount === '' || mine !== reading.current) return []
    // A folder already shown (its names, or why it could not be read) stays shown while it is read again.
    setTree((now) => ({ ...now, [folder]: now[folder] ?? { state: 'loading' } }))
    try {
      const names = await vaultList(place, mount, folder)
      if (mine !== reading.current) return []
      setTree((now) => ({ ...now, [folder]: { state: 'ok', names } }))
      return names
    } catch (error) {
      if (mine === reading.current) { failures.current += 1; setTree((now) => ({ ...now, [folder]: { state: 'error', error } })) }
      return []
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, mount])

  /** These folders and every folder inside them: lanes are found across namespaces. */
  const loadFolders = useCallback(async (folders: readonly string[], mine: number): Promise<void> => {
    let level = folders
    while (level.length > 0) {
      const inside: string[] = []
      await eachLimited(level, FOLDER_READS_AT_ONCE, async (folder) => {
        for (const name of await load(folder, mine)) if (name.endsWith('/')) inside.push(`${folder}${name}`)
      })
      level = inside
    }
  }, [load])
  /** Gives whether every folder was read (the refresh button settles or shakes on it). */
  const loadAll = useCallback(async (): Promise<boolean> => {
    if (mount === '') return true
    const mine = reading.current
    const failedBefore = failures.current
    setReads((n) => n + 1)
    try {
      const top = await load('', mine)
      props.onChecked?.()
      await loadFolders(top.filter((name) => name.endsWith('/')), mine)
      if (mine !== reading.current) return true
      setTree((now) => {
        const kept = reachable(now)
        const names: Record<string, string[]> = {}
        for (const [folder, entries] of Object.entries(kept)) if (entries.state === 'ok') names[folder] = entries.names
        keep(`vault:${placeKey}`, { mounts: mountsRef.current ?? [], mount, tree: names } satisfies VaultSeen)
        return kept
      })
      setFresh(true)
      return failures.current === failedBefore
    } finally {
      // One for a mount left behind was no longer counted (the new mount's count started over).
      if (mine === reading.current) setReads((n) => n - 1)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load, loadFolders, mount])

  const mountsRef = useRef(mounts)
  mountsRef.current = mounts
  // Gives whether the mounts were listed; what is shown (a problem) stays until the answer.
  const readMounts = useCallback((): Promise<boolean> => vaultMounts(place).then((found) => {
    const kv2 = found.filter((one) => one.version === '2').map((one) => one.path)
    setMountsError(null)
    setMounts(kv2)
    setMountHere((now) => ((picked.current && kv2.includes(now)) || kv2.length === 0 ? now : startMount(kv2, opening())))
    return true
  }).catch((error: unknown) => { setMounts([]); setMountsError(error); return false }),
  // eslint-disable-next-line react-hooks/exhaustive-deps
  [placeKey])

  useEffect(() => {
    void readMounts()
  }, [readMounts])

  // The first read keeps what this place showed last; another mount starts empty.
  const first = useRef(true)
  useEffect(() => {
    reading.current += 1
    const keepShown = first.current && seen !== undefined && mount === seen.mount
    first.current = false
    if (!keepShown) setTree({})
    setLane(''); setFind(''); setSelected(null); setSecret({ state: 'idle' }); setView({ kind: 'show' }); setVersionsOpen(false); setReads(0)
    if (mount === '') setFresh(true)
    void loadAll()
    return () => { reading.current += 1 }
  }, [loadAll])

  // The secret asked last, and its version: `secretAgain` asks the same again.
  const asked = useRef<{ path: string; version?: number } | null>(null)
  /** `keep`: what is shown stays while it is read again (after a save, a retry), in place of the loading shape. Gives
   *  whether it was read. */
  const openSecret = useCallback(async (path: string, version?: number, keep = false): Promise<boolean> => {
    asked.current = { path, version }
    setSelected(path)
    setView({ kind: 'show' })
    setVersionsOpen(false)
    if (!keep) setSecret({ state: 'loading' })
    try {
      setSecret({ state: 'ok', value: await vaultRead(place, mount, path, version) })
      return true
    } catch (error) {
      setSecret({ state: 'error', error })
      return false
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, mount])
  /** The secret asked last read again, as a network problem reads by itself: only the read, so a sheet open over the
   *  page stays (openSecret closes it), and an answer that comes after another secret was asked is dropped. */
  const secretAgain = (): Promise<boolean> => {
    const mine = asked.current
    if (mine === null) return Promise.resolve(false)
    return vaultRead(place, mount, mine.path, mine.version).then(
      (value) => { if (asked.current === mine) setSecret({ state: 'ok', value }); return true },
      (error: unknown) => { if (asked.current === mine) setSecret({ state: 'error', error }); return false })
  }

  // A link's path, once its mount shows: a secret is opened as a click opens it, a folder is found in the list.
  const linked = useRef(false)
  useEffect(() => {
    const path = props.open?.path
    if (linked.current || !path || mount === '' || (props.open?.mount && mount !== props.open.mount)) return
    linked.current = true
    if (path.endsWith('/')) setFind(path)
    else void openSecret(path.replace(/^\/+/, ''))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mount, openSecret])

  const root = tree['']
  const { lanes, loose } = useMemo(() => laneTree((folder) => { const entries = tree[folder]; return entries?.state === 'ok' ? entries.names : undefined }), [tree])
  const busy = Object.values(tree).some((entries) => entries.state === 'loading')
  // Folders known again are not 'loading' while they are read again: a whole read still runs.
  const settling = busy || reads > 0
  const failed = Object.entries(tree).filter(([folder, entries]) => folder !== '' && entries.state === 'error')
  // A lane that is gone (deleted, then read again) is left for the list of lanes.
  const namespaces = lane === '' ? undefined : lanes.get(lane)
  const entered = lane !== '' && (namespaces !== undefined || busy)
  const fits = (text: string): boolean => text.toLowerCase().includes(find.trim().toLowerCase())
  const enter = (next: string): void => { setLane(next); setFind('') }
  const laneName = (name: string): ReactElement => {
    const shared = sharedLength(name, lanes)
    return shared === 0 ? <>{name}</> : <><span className="font-normal text-muted-foreground">{name.slice(0, shared)}</span>{name.slice(shared)}</>
  }
  const rowClass = (on: boolean): string => cn('flex min-h-[38px] w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-[13px] leading-[1.3] transition-colors',
    on ? 'bg-[var(--pg-ly-accent-soft)] font-semibold shadow-[inset_3px_0_0_var(--color-primary)]' : 'hover:bg-card/70')
  const LANE_MARK = <Waves className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
  const looseRows = loose.filter(fits)
  const laneRows = [...lanes.keys()].filter(fits)
  const namespaceRows = (namespaces ?? []).filter(fits)
  // The list is on screen once its mount's top was read, holds something, and its folders were read whole: its rows then
  // rise together, none found by a later folder popping in among them (until then the rows' shape stays, unseen when
  // the read is quick). A big mount shows it after the first round of folders, so there is something to pick while the
  // rest are read (a lane they find pops in). Read again (a refresh) it stays; restored from what this place showed last
  // it is there at once.
  const readable = mount !== '' && root?.state === 'ok' && root.names.length > 0
  const answered = Object.entries(tree).filter(([folder, entries]) => folder !== '' && entries.state !== 'loading').length
  const [listUp, setListUp] = useState(false)
  const listShown = readable && (listUp || !settling || answered >= FOLDER_READS_AT_ONCE)
  if (listUp !== listShown) setListUp(listShown)
  // The rows rise once per list (a mount's lanes, or one lane's namespaces), and again when the list comes back after
  // something else stood in its place (no id while it is away). Typing in the search moves nothing (a row it hid is
  // not new when it comes back); a row found by a later read pops in.
  const marks = useListMotion(listShown ? `${placeKey}|${mount}|${entered ? lane : ''}` : '',
    entered ? namespaceRows : [...laneRows, ...looseRows.map(looseKey)], undefined,
    entered ? namespaces ?? [] : [...lanes.keys(), ...loose.map(looseKey)])
  // A group's label rises with the first row under it: a list replaced shows no label before its rows.
  const groupLabel = (first: string | undefined, text: string): ReactElement => {
    // Only a row that rises has a step (one new on a refresh pops alone).
    const rise = first === undefined ? undefined : marks.row(first)
    const up = rise?.style ? rise : undefined
    return <div className={up?.className} style={up?.style}><GroupLabel>{text}</GroupLabel></div>
  }
  // The lanes' counts as the last whole read left them: while folders are read again a count would climb by the frame,
  // so it changes (and rolls) once, when no read runs any more. None while the list is away (it arrives anew).
  const counts = useMemo(() => new Map([...lanes].map(([name, held]) => [name, held.length])), [lanes])
  const [wholeCounts, setWholeCounts] = useState(NO_COUNTS)
  const steady = !listShown ? NO_COUNTS : settling ? wholeCounts : counts
  if (wholeCounts !== steady) setWholeCounts(steady)
  // The lane picked arrives with its namespaces.
  const laneIn = useEntrance(lane)

  const places = entered
    ? (
      <div key="namespaces" className="flex flex-col gap-0.5 px-1" data-testid="vault-namespaces">
        <button type="button" onClick={() => enter('')} data-testid="vault-lane-back" title={o('vault.change_lane')}
          className={cn(laneIn && 'pg-swap-in', 'pg-ly-press mb-1 flex w-full items-center gap-2.5 rounded-card border border-[var(--pg-ly-line)] bg-card px-2.5 py-2 text-left transition-colors hover:border-primary')}>
          <ArrowLeft className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] text-muted-foreground">{o('vault.lane')}</span>
            <strong className="block break-words text-[14px] leading-[1.3]">{lane}</strong>
          </span>
          <span className="shrink-0 text-xs font-semibold text-primary">{o('vault.change_lane')}</span>
        </button>
        {groupLabel(namespaceRows[0], o('vault.namespaces_n', { n: namespaceRows.length }))}
        {namespaceRows.map((name) => {
          const path = `${name}/${lane}`
          const rise = marks.row(name)
          return (
            <button key={name} type="button" style={rise.style} className={cn(rowClass(selected === path), rise.className)} aria-current={selected === path ? 'true' : undefined} onClick={() => void openSecret(path)} data-testid="vault-secret-row">
              <Monogram name={name.slice(0, 2)} size="xs" /><span className="min-w-0 break-words">{name}</span>
            </button>
          )
        })}
        {namespaceRows.length === 0 && !busy && <Arrives><Quiet>{o('vault.nothing_found')}</Quiet></Arrives>}
      </div>
    )
    : (
      <div key="lanes" className="flex flex-col gap-0.5 px-1" data-testid="vault-lanes">
        {(laneRows.length > 0 || looseRows.length === 0) && groupLabel(laneRows[0], o('vault.lanes_n', { n: laneRows.length }))}
        {laneRows.map((name) => {
          // The lane of the secret that is open.
          const on = selected !== null && selected.includes('/') && selected.endsWith(`/${name}`)
          const rise = marks.row(name)
          const live = lanes.get(name)!.length
          // A lane new to this read shows its count as it climbs, and rolls none: the lane itself is new.
          const count = steady.get(name)
          return (
            <button key={name} type="button" style={rise.style} className={cn(rowClass(on), rise.className)} onClick={() => enter(name)} data-testid="vault-lane-row">
              {LANE_MARK}<span className="min-w-0 break-words">{laneName(name)}</span>
              <span className="ml-auto flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground" title={o('vault.namespaces_n', { n: count ?? live })}>
                {count === undefined ? live : <Tick value={count} />}<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </button>
          )
        })}
        {laneRows.length === 0 && looseRows.length === 0 && !busy && <Arrives><Quiet>{o('vault.nothing_found')}</Quiet></Arrives>}
        {looseRows.length > 0 && groupLabel(looseKey(looseRows[0]!), o('vault.loose'))}
        {looseRows.map((name) => {
          const rise = marks.row(looseKey(name))
          return (
            <button key={name} type="button" style={rise.style} className={cn(rowClass(selected === name), rise.className)} aria-current={selected === name ? 'true' : undefined} onClick={() => void openSecret(name)} data-testid="vault-secret-row">
              <FileKey2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="min-w-0 break-words">{name}</span>
            </button>
          )
        })}
      </div>
    )

  // Under the picker's list: the mount open made this place's default, or the default removed (where it is the mount
  // open, or one Vault no longer lists). The list closes, so a second click never undoes the first.
  const saveDefault = (next: string | null): void => {
    void setVaultDefaultMount(place, next).then(
      () => notify('success', next === null ? o('vault.mount_default_cleared') : o('vault.mount_default_saved', { mount: next })),
      (error: unknown) => notify('error', errorText(error)))
  }
  const defaultFooter = (close: () => void): ReactElement => {
    const chosen = props.defaultMount ?? null
    // Its words line up with the mounts' names (after the tick's column).
    const action = 'w-full truncate rounded-tip py-1.5 pl-[30px] pr-2 text-left text-xs text-primary transition-colors hover:bg-accent focus-visible:bg-accent focus-visible:outline-none'
    return (
      <div className="border-t border-border p-1" data-testid="vault-mount-default">
        {mount !== chosen && <button type="button" className={action} onClick={() => { close(); saveDefault(mount) }} data-testid="vault-mount-default-set">{o('vault.mount_default_set', { mount })}</button>}
        {chosen !== null && (mount === chosen || !(mounts ?? []).includes(chosen)) && (
          <button type="button" className={action} onClick={() => { close(); saveDefault(null) }} data-testid="vault-mount-default-clear">{o('vault.mount_default_clear', { mount: chosen })}</button>
        )}
      </div>
    )
  }
  // The mount's form and picker arrive with Vault's answer; restored from what this place showed last they are there.
  const formIn = useEntrance(mounts !== null && mounts.length === 0)
  const pickerIn = useEntrance(mounts !== null && mounts.length > 1)
  /** These folders read again; gives whether every one was read. */
  const readAgain = async (folders: readonly string[]): Promise<boolean> => {
    const before = failures.current
    const mine = reading.current
    setReads((n) => n + 1)
    try { await loadFolders(folders, mine) } finally { if (mine === reading.current) setReads((n) => n - 1) }
    return failures.current === before
  }
  const list = (
    <ListColumn testId="vault-list" title={o('vault.list_title', { site: place.site })} detail={mount ? `${place.env}，${mount}` : place.env}
      find={{ value: find, label: o(entered ? 'vault.find_namespace' : 'vault.find_lane'), onChange: setFind }}
      action={<div className="flex items-center gap-1">
        <button type="button" className="inline-flex h-7 w-7 items-center justify-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground" aria-label={o('vault.new')} title={o('vault.new')} disabled={mount === ''}
          onClick={() => setView({ kind: 'new', path: selected ? selected.slice(0, selected.lastIndexOf('/') + 1) : '', text: '{\n  \n}' })}><Plus className="h-4 w-4" aria-hidden="true" /></button>
        <RefreshButton onClick={loadAll} busy={busy} />
      </div>}>
      {mounts?.length === 0 && (
        // No mount could be listed (none, or not allowed to list): the person names one.
        <form className={cn(formIn && 'pg-swap-in', 'flex gap-2 px-3 pb-1')} onSubmit={(event) => { event.preventDefault(); setMount(mountDraft.trim()) }} data-testid="vault-mount-form">
          <input aria-label={o('vault.mount_type')} className="h-7 min-w-0 flex-1 rounded-control border border-input bg-card px-1.5 font-mono text-xs" spellCheck={false} autoComplete="off"
            value={mountDraft} onChange={(event) => setMountDraft(event.target.value)} data-testid="vault-mount-input" />
          <button type="submit" className={TEXT_BUTTON} disabled={mountDraft.trim() === '' || mountDraft.trim() === mount}>{o('vault.mount_open')}</button>
        </form>
      )}
      {mounts !== null && mounts.length > 1 && (
        <div className={cn(pickerIn && 'pg-swap-in', 'px-1 pb-1')} data-testid="vault-mount"><FilterSelect label={o('vault.mount')} value={mount} className="h-8 w-full" onChange={setMount} footer={defaultFooter}
          // The list is in a portal, out of the page's layered scope: the tag brings its own (LAYERED).
          options={mounts.map((one) => ({ value: one, label: one, trailing: one === props.defaultMount ? <Tag tone="accent" className={LAYERED}>{o('vault.mount_default')}</Tag> : undefined }))} /></div>
      )}
      {/* A wait that ends within a moment is never seen. */}
      {mount === '' ? (mounts === null ? <Skeleton kind="rows" className="pg-ops-wait" />
        : mountsError !== null ? <div className="px-3 pt-2"><ArrivingProblem error={mountsError} place={place} onRetry={readMounts} /></div>
          : <Arrives><Quiet testId="vault-no-mount">{o('vault.no_mount')}</Quiet></Arrives>)
        : root?.state === 'error' ? <div className="px-3 pt-2"><ArrivingProblem error={root.error} place={place} onRetry={loadAll} /></div>
        : root?.state === 'ok' && root.names.length === 0 ? <Arrives><Quiet>{o('vault.empty_mount')}</Quiet></Arrives>
          : !listShown ? <Skeleton kind="rows" className="pg-ops-wait" />
            : <>
              {failed.length > 0 && (
                // The sentence and the note arrive side by side (one inside the other would rise twice).
                <div className="px-1 pb-1" data-testid="vault-folders-failed">
                  <Arrives><p className="px-2 pb-1 text-xs text-muted-foreground">{o('vault.folders_failed', { n: failed.length })}</p></Arrives>
                  <ArrivingProblem error={(failed[0]![1] as { error: unknown }).error} place={place} onRetry={() => readAgain(failed.map(([folder]) => folder))} />
                </div>
              )}
              {places}
              {busy && <div className="pg-ops-wait"><Quiet>{o('common.loading')}</Quiet></div>}
            </>}
    </ListColumn>
  )

  const browserHref = (path: string | null): string | null => (props.vaultUrl ? `${props.vaultUrl.replace(/\/$/, '')}/ui/vault/secrets/${encodeURIComponent(mount)}/kv/${path ? encodeURIComponent(path) : 'list'}` : null)

  // The page behind: the secret picked, as it is online. A change is written and reviewed in the sheet over it.
  const value = secret.state === 'ok' ? secret.value : null
  // The hint steps with the list (a lane, then a namespace) and comes back in place of a secret: each time it arrives.
  // The first came with the page.
  const hintIn = useEntrance(selected === null ? `pick|${entered ? lane : ''}` : 'secret')
  // A secret arrives in place of what stood there (its loading shape, a problem, another secret); read again in place
  // (a save) it stands, and coming back to the module replays nothing.
  const secretIn = useEntrance(secret.state)
  // The save landing on this secret: the moving light on its card while its new version is read, the end on the number.
  const landed = value !== null && value.path === landing.path
  let detail: ReactElement
  if (selected === null) {
    detail = (
      <div key={entered ? lane : ''} className={hintIn ? 'pg-swap-in' : undefined}>
        <EmptyScene testId="vault-pick" title={o(entered ? 'vault.pick_namespace_title' : 'vault.pick_title')} lead={o(entered ? 'vault.pick_namespace' : 'vault.pick', { site: place.site, env: place.env })}
          steps={[{ title: o('vault.step_lane'), text: o('vault.step_lane_text') }, { title: o('vault.step_namespace'), text: o('vault.step_namespace_text') }, { title: o('vault.step_secret'), text: o('vault.step_secret_text') }]}>
          <button type="button" className={PRIMARY_BUTTON} data-testid="vault-pick-find" onClick={() => {
            const box = document.querySelector<HTMLInputElement>('[data-testid="vault-list"] input[type="search"]')
            box?.focus()
          }}><Search aria-hidden="true" />{o(entered ? 'vault.find_namespace' : 'vault.find_lane')}</button>
        </EmptyScene>
      </div>
    )
  } else if (secret.state === 'loading' || secret.state === 'idle') {
    detail = <Skeleton kind="detail" className="pg-ops-wait" />
  } else if (secret.state === 'error') {
    detail = <ArrivingProblem error={secret.error} place={place} onRetry={() => openSecret(selected, undefined, true)} onAutoRetry={secretAgain} />
  } else if (value === null) {
    detail = <Arrives><Quiet>{o('vault.gone')}</Quiet></Arrives>
  } else if (versionsOpen) {
    detail = <Versions place={place} mount={mount} path={value.path} onOpen={(version) => void openSecret(value.path, version)} onBack={() => void openSecret(value.path)} />
  } else {
    const data = value.data ?? {}
    detail = (
      <section className={cn('flex flex-col gap-4', secretIn && 'pg-swap-in')} data-testid="vault-secret">
        <DetailHeader system="vault" title={value.path}
          where={tx('ops.vault.where', { path: `${mount}/${value.path}`, n: <span className={cn('inline-block rounded-tiny', landed && !landing.busy && landLook)} data-testid="vault-version"><Tick value={value.version} /></span>, when: ago(value.createdTime, Date.now()) })}
          actions={<>
            <OpenInBrowser href={browserHref(value.path)} />
            <button type="button" className={TEXT_BUTTON} onClick={() => setVersionsOpen(true)}>{o('vault.versions')}</button>
            <button type="button" className={TEXT_BUTTON} onClick={() => props.onCompare(value.path, mount)} data-testid="vault-compare-open">{o('vault.compare')}</button>
            <button type="button" className={TEXT_BUTTON} onClick={() => void navigator.clipboard?.writeText(pretty(data)).then(() => notify('success', o('common.copied')))}>{o('vault.copy_json')}</button>
            <button type="button" className={PRIMARY_BUTTON} disabled={value.data === null} onClick={() => setView({ kind: 'edit', text: pretty(data) })} data-testid="vault-edit">{o('vault.edit')}</button>
          </>}
        />
        {value.data === null
          ? <Quiet>{value.destroyed ? o('vault.destroyed') : o('vault.deleted')}</Quiet>
          // The card stays as a save lands: the new version's text fades in on it.
          : <>
            <JsonViewer key={value.path} value={shownValue} label={value.path} testId="vault-json" className={landed && landing.busy ? landLook : undefined}
              onEdit={(at, next) => setInline((now) => withPending(now, { at, value: next }))} edited={new Set([...inline.values()].map((one) => pathOf(one.at)))}
              status={<span>{o('vault.json_status', { n: Object.keys(data).length, v: value.version })}</span>} />
            {inline.size > 0 && (
              <Arrives className="flex flex-wrap items-center gap-3 rounded-card border border-warning/40 bg-warning/10 px-4 py-3 text-sm" testId="vault-inline-pending">
                <span className="min-w-0 flex-1"><strong>{o('vault.inline_pending', { n: inline.size })}</strong>{[...inline.values()].map((one) => pathOf(one.at)).join('、')}</span>
                <button type="button" className={TEXT_BUTTON} onClick={() => setInline(new Map())}>{o('compare.undo')}</button>
                <button type="button" className={PRIMARY_BUTTON} onClick={() => setView({ kind: 'review', after: applyEdits(data, inline) })}>{o('compare.review_save')}</button>
              </Arrives>
            )}
          </>}
        <AiNote place={place} />
      </section>
    )
  }

  // The sheet: Escape and a click outside step back without losing anything (from the review to the editor, from an
  // untouched editor out); an editor with changes stays until 放弃 or the review.
  const closeSheet = (): void => setView({ kind: 'show' })
  let sheet: { step: string; label: string; body: ReactElement; onDismiss(): void } | null = null
  if (view.kind === 'new') {
    // A new secret's path opens as its folder ('' or ending in '/'): a name typed after it is something to lose.
    sheet = { step: view.kind, label: o('vault.new'), onDismiss: () => { if (untouched(view.text, {}) && (view.path === '' || view.path.endsWith('/'))) closeSheet() },
      body: <NewSecret place={place} mount={mount} path={view.path} text={view.text} onChange={(path, text) => setView({ kind: 'new', path, text })}
        onReview={(path, after) => setView({ kind: 'review-new', path, after })} onCancel={closeSheet} /> }
  } else if (view.kind === 'review-new') {
    const back = (): void => setView({ kind: 'new', path: view.path, text: pretty(view.after) })
    sheet = { step: view.kind, label: o('vault.review_title'), onDismiss: back,
      body: <VaultReview place={place} mount={mount} path={view.path} before={null} after={view.after} baseVersion={0} onBack={back} onDiscard={closeSheet}
        onSaved={(version) => { notify('success', o('vault.saved', { n: version })); void loadAll(); void openSecret(view.path); enter(view.path.includes('/') ? view.path.slice(view.path.lastIndexOf('/') + 1) : '') }} /> }
  } else if (value && view.kind === 'edit') {
    sheet = { step: view.kind, label: o('vault.editing', { name: value.path.split('/').pop() ?? '' }), onDismiss: () => { if (untouched(view.text, value.data ?? {})) closeSheet() },
      body: <EditSecret place={place} mount={mount} secret={value} text={view.text} onChange={(text) => setView({ kind: 'edit', text })}
        onReview={(after) => setView({ kind: 'review', after })} onCancel={closeSheet} /> }
  } else if (value && view.kind === 'review') {
    const back = (): void => setView({ kind: 'edit', text: pretty(view.after) })
    sheet = { step: view.kind, label: o('vault.review_title'), onDismiss: back,
      body: <VaultReview place={place} mount={mount} path={value.path} before={value.data ?? {}} after={view.after} baseVersion={value.version} onBack={back} onDiscard={closeSheet}
        // What is shown stays while the new version is read: no loading shape between the two.
        onSaved={(version) => {
          notify('success', o('vault.saved', { n: version }))
          setLanding({ path: value.path, busy: true })
          void openSecret(value.path, undefined, true).finally(() => setLanding({ path: value.path, busy: false }))
        }} /> }
  }
  const { held, leaving } = useHeld(sheet)

  return (
    // Narrow, the list sits over the detail and the two scroll as one page: the detail is not a thin strip under the list.
    <div className="flex min-h-0 min-w-0 flex-1 max-md:flex-col max-md:overflow-y-auto">
      {list}
      <main className="pg-ly-canvas min-h-0 min-w-0 flex-1 overflow-y-auto px-8 py-6 max-md:min-h-full max-md:flex-none max-md:overflow-visible max-md:px-4">{detail}</main>
      {held && <VaultSheet label={held.label} step={held.step} leaving={leaving} onDismiss={held.onDismiss}>{held.body}</VaultSheet>}
    </div>
  )
}

function Validity(props: { text: string; base?: Fields }): ReactElement {
  const parsed = parseSecret(props.text)
  if (!parsed.ok) return <span className="text-destructive" data-testid="vault-json-invalid">{parsed.error === 'object' ? o('vault.must_be_object') : o('vault.invalid_json', { reason: parsed.error })}</span>
  return <span className="text-success" data-testid="vault-json-valid">{o('vault.valid_json', { n: Object.keys(parsed.data).length })}</span>
}

/** The editor keeps the Tab and Escape it used (Tab indents; Escape closed its own search or selection): the sheet never
 *  hears those. One it left alone is the sheet's: Escape steps out, and after Escape, Tab leaves the editor. Tab on the
 *  frame itself (Shift+Tab came back out to it) goes on into the editor, the stop after it. */
const editorKeys = (event: KeyboardEvent<HTMLDivElement>): void => {
  if (event.key === 'Tab' && !event.shiftKey && event.target === event.currentTarget) {
    event.preventDefault()
    event.currentTarget.querySelector<HTMLElement>('.cm-content')?.focus()
  }
  if ((event.key === 'Escape' || event.key === 'Tab') && event.defaultPrevented) event.stopPropagation()
}
/** Tab reaches the editor through its frame: the sheet steps through buttons and fields, and the editor is neither.
 *  Focus coming back out of the editor (Shift+Tab) stays on the frame, so the next Shift+Tab goes on before it. */
const intoEditor = (event: FocusEvent<HTMLDivElement>): void => {
  if (event.target === event.currentTarget && !event.currentTarget.contains(event.relatedTarget as Node | null)) event.currentTarget.querySelector<HTMLElement>('.cm-content')?.focus()
}
const EDITOR_FRAME = 'flex min-h-[240px] flex-1 flex-col rounded-card border border-border bg-card'

function EditSecret(props: { place: Place; mount: string; secret: VaultSecret; text: string; onChange(text: string): void; onReview(after: Fields): void; onCancel(): void }): ReactElement {
  const parsed = parseSecret(props.text)
  const changed = parsed.ok && hasChanges(fieldDiff(props.secret.data ?? {}, parsed.data))
  const frame = useRef<HTMLDivElement>(null)
  // The sheet opens ready to type in.
  useEffect(() => { frame.current?.focus() }, [])
  return (
    <section className="flex flex-1 flex-col gap-3" data-testid="vault-editor">
      <DetailHeader title={o('vault.editing', { name: props.secret.path.split('/').pop() ?? '' })}
        where={o('vault.based_on', { site: props.place.site, env: props.place.env, n: props.secret.version })}
        actions={<>
          <button type="button" className={TEXT_BUTTON} onClick={props.onCancel}>{o('vault.discard')}</button>
          <button type="button" className={PRIMARY_BUTTON} disabled={!changed} onClick={() => parsed.ok && props.onReview(parsed.data)} data-testid="vault-review-open">{o('vault.review')}</button>
        </>}
      />
      <div className="flex items-center gap-3 text-xs">
        <button type="button" className={TEXT_BUTTON} onClick={() => { try { props.onChange(formatJson(props.text)) } catch { /* the line below says why */ } }}>{o('vault.format')}</button>
        <Validity text={props.text} />
      </div>
      <div ref={frame} tabIndex={0} onFocus={intoEditor} onKeyDown={editorKeys} className={EDITOR_FRAME}>
        <BodyEditor key={props.secret.path} label={o('vault.editor_label')} valueOf={noVariable} value={props.text} onChange={props.onChange} />
      </div>
      <p className="text-xs text-muted-foreground">{o('vault.edit_note')}</p>
    </section>
  )
}

function NewSecret(props: { place: Place; mount: string; path: string; text: string; onChange(path: string, text: string): void; onReview(path: string, after: Fields): void; onCancel(): void }): ReactElement {
  const parsed = parseSecret(props.text)
  const pathOk = /^[^/\s][^\s]*[^/\s]$|^[^/\s]$/.test(props.path) && !props.path.split('/').some((part) => part === '' || part === '.' || part === '..')
  return (
    <section className="flex flex-1 flex-col gap-3" data-testid="vault-new">
      <DetailHeader title={o('vault.new')} where={`${props.place.site}，${props.place.env}，${props.mount}`}
        actions={<>
          <button type="button" className={TEXT_BUTTON} onClick={props.onCancel}>{o('vault.discard')}</button>
          <button type="button" className={PRIMARY_BUTTON} disabled={!pathOk || !parsed.ok} onClick={() => parsed.ok && props.onReview(props.path, parsed.data)}>{o('vault.review')}</button>
        </>}
      />
      <label className="flex flex-col gap-1 text-sm">
        <span className="text-muted-foreground">{o('vault.new_path')}</span>
        {/* The sheet opens on the first thing to fill in. */}
        <input autoFocus className={cn(INPUT, 'font-mono')} value={props.path} spellCheck={false} onChange={(event) => props.onChange(event.target.value, props.text)} />
      </label>
      <div className="flex items-center gap-3 text-xs"><Validity text={props.text} /></div>
      <div tabIndex={0} onFocus={intoEditor} onKeyDown={editorKeys} className={EDITOR_FRAME}>
        <BodyEditor label={o('vault.editor_label')} valueOf={noVariable} value={props.text} onChange={(text) => props.onChange(props.path, text)} />
      </div>
    </section>
  )
}

type Asking = { action: 'delete' | 'undelete' | 'destroy'; version: number }

function Versions(props: { place: Place; mount: string; path: string; onOpen(version: number): void; onBack(): void }): ReactElement {
  const [versions, setVersions] = useState<VaultVersions | null | undefined>(undefined)
  const [error, setError] = useState<unknown>(null)
  const [asking, setAsking] = useState<Asking | null>(null)
  // The version an action works on: its row (and the button pressed) carries a moving light until the list was read
  // again, then its number settles, or shakes when Vault refused (a ring and a settle across a row this wide would lurch).
  const [acted, setActed] = useState({ version: 0, busy: false, failed: false })
  const look = useSettle(acted.busy, acted.failed)
  const now = useNow()
  // It arrives once; a question asked here stays asked while the page is out of sight, as no modal (KeptDialog).
  const arrived = useEntrance(null, true)
  // Gives whether the versions were read; a problem stays said while they are read again.
  const reload = useCallback((): Promise<boolean> => vaultVersions(props.place, props.mount, props.path)
    .then((found) => { setVersions(found); setError(null); return true }, (failure: unknown) => { setError(failure); return false }),
  [props.place, props.mount, props.path])
  useEffect(() => { void reload() }, [reload])
  const act = async (): Promise<void> => {
    if (!asking || acted.busy) return
    const { action, version } = asking
    const run = action === 'delete' ? vaultDelete : action === 'undelete' ? vaultUndelete : vaultDestroy
    setActed({ version, busy: true, failed: false })
    let failed = false
    try {
      await run(props.place, props.mount, props.path, [version])
      notify('success', o(`vault.done_${action}` as OpsKey, { n: version }))
      setAsking(null)
      await reload()
    } catch (failure) {
      failed = true
      notify('error', errorText(failure))
      setAsking(null)
    }
    setActed({ version, busy: false, failed })
  }
  const listed = versions?.versions ?? []
  const rows = useListMotion(`${props.place.site}/${props.place.env}|${props.mount}|${props.path}`, listed.map((one) => String(one.version)))
  // The question fades out when it closes, still asking what it asked.
  const { held: asked, leaving } = useHeld(asking)
  return (
    <>
      <section className={cn('flex flex-col gap-4', arrived && 'pg-swap-in')} data-testid="vault-versions">
        <DetailHeader title={o('vault.versions_of', { name: props.path })} where={`${props.place.site}，${props.place.env}，${props.mount}`}
          actions={<button type="button" className={TEXT_BUTTON} onClick={props.onBack}>{o('common.back')}</button>} />
        {error !== null && <ArrivingProblem error={error} place={props.place} onRetry={reload} />}
        {versions === undefined ? error === null && <div className="pg-ops-wait"><Quiet>{o('common.loading')}</Quiet></div>
          : versions === null ? <Arrives><Quiet>{o('vault.gone')}</Quiet></Arrives> : (
          <ul className="divide-y divide-border rounded-card border border-border bg-card">
            {listed.map((one) => {
              const rise = rows.row(String(one.version))
              const mine = one.version === acted.version
              return (
                <li key={one.version} style={rise.style} data-testid="vault-version-row" className={cn('flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm', rise.className, mine && acted.busy && look)}>
                  <strong className="w-16 tabular-nums"><span className={cn('inline-block rounded-tiny', mine && !acted.busy && look)} data-testid="vault-version-mark">#{one.version}</span></strong>
                  <span className="text-muted-foreground">{ago(one.createdTime, now)}</span>
                  {one.version === versions.currentVersion && <span className="rounded-control bg-primary/10 px-1.5 text-xs text-primary">{o('vault.current')}</span>}
                  {one.destroyed ? <span className="text-xs text-destructive">{o('vault.destroyed_short')}</span> : one.deletionTime ? <span className="text-xs text-warning">{o('vault.deleted_short')}</span> : null}
                  <span className="ml-auto flex gap-3">
                    {!one.destroyed && !one.deletionTime && <button type="button" className={LINK} onClick={() => props.onOpen(one.version)}>{o('vault.view')}</button>}
                    {!one.destroyed && !one.deletionTime && <button type="button" className={LINK} onClick={() => setAsking({ action: 'delete', version: one.version })}>{o('vault.delete')}</button>}
                    {!one.destroyed && one.deletionTime && <button type="button" className={LINK} onClick={() => setAsking({ action: 'undelete', version: one.version })}>{o('vault.undelete')}</button>}
                    {!one.destroyed && <button type="button" className="text-destructive underline-offset-2 hover:underline" onClick={() => setAsking({ action: 'destroy', version: one.version })}>{o('vault.destroy')}</button>}
                  </span>
                </li>
              )
            })}
          </ul>
        )}
      </section>
      {/* Beside the section, not in it: a popup inside something that is still rising would be placed against it. */}
      {asked && (
        <KeptDialog leaving={leaving}>
          <ConfirmDialog title={o(`vault.ask_${asked.action}` as OpsKey, { n: asked.version })} onClose={() => setAsking(null)}
            footer={<>
              <button type="button" className={TEXT_BUTTON} onClick={() => setAsking(null)}>{o('common.cancel')}</button>
              {/* i18n-ignore: catalog keys */}
              <button type="button" className={cn(asked.action === 'destroy' ? DANGER_BUTTON : PRIMARY_BUTTON, look)} disabled={acted.busy} onClick={() => void act()} data-testid="vault-version-confirm">{o(`vault.${asked.action}` as OpsKey)}</button>
            </>}>
            {/* i18n-ignore: catalog keys */}
            <p className="text-sm">{o(`vault.ask_${asked.action}_text` as OpsKey, { path: props.path, n: asked.version })}</p>
          </ConfirmDialog>
        </KeptDialog>
      )}
    </>
  )
}
