// Where one side of the Vault compare reads, picked as the Vault page browses: site·env, then a KV v2 mount, then a
// lane (searchable, each with how many secrets have it, a name's part shared with another lane faint), then the
// secret. Picking only a lane takes the left's secret name when that lane has it. A centred popup, never a drawer.
// At a place whose Vault is read through the platform the mount is not walked whole (the platform counts its reads):
// it is browsed a folder at a time, each read when it is opened.
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { ArrowLeft, ChevronRight, FileKey2, Folder, Search, Waves } from 'lucide-react'

import { ConfirmDialog, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { envDotColour } from '../sites/envColour'
import { guarded, through, useCapabilities } from './capabilities'
import { vaultList, vaultMounts, type Place, type VaultMount } from './opsApi'
import { o } from './ops.strings'
import { eachLimited } from './opsLocal'
import { ArrivingProblem, Quiet } from './parts'
import { laneTree, sharedLength } from './vaultLanes'
import type { VaultLoc } from './VaultCompare'

const READS_AT_ONCE = 8
const ROW = 'flex min-h-8 w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-[13px] leading-[1.3] transition-colors hover:bg-[var(--pg-hover)]'
const ROW_ON = 'bg-[var(--pg-sel)] font-semibold hover:bg-[var(--pg-sel)]'
const LABEL = 'px-2.5 pb-1 pt-2 text-[12px] font-medium text-[var(--pg-ink-3)]'
const FIND = 'flex h-[30px] items-center gap-2 rounded-control border border-solid border-border bg-background px-2.5 text-[13px]'
const ICON = 'h-3.5 w-3.5 shrink-0 text-[var(--pg-ink-3)]'

/** A path as the compare names it: the secret (folders) and its lane (the last part). A secret at the top has no lane. */
export function splitPath(path: string): { secret: string; lane: string } {
  const at = path.lastIndexOf('/')
  return at < 0 ? { secret: path, lane: '' } : { secret: path.slice(0, at), lane: path.slice(at + 1) }
}

type Tree = { state: 'loading' } | { state: 'ok'; folders: Record<string, string[]> } | { state: 'error'; error: unknown }

export function VaultLocPicker(props: { side: 'L' | 'R'; places: readonly Place[]; start: VaultLoc; /** The other side's secret name. */ otherSecret: string; otherText: string
  /** In place of 「选左/右边的 secret」 (a caller that is not the compare). */ title?: string
  /** In place of 「对比这个」. */ pickLabel?: string
  onPick(loc: VaultLoc): void; onClose(): void }): ReactElement {
  const [place, setPlace] = useState<Place>({ site: props.start.site, env: props.start.env })
  const [mounts, setMounts] = useState<{ state: 'loading' } | { state: 'ok'; list: string[] } | { state: 'error'; error: unknown }>({ state: 'loading' })
  const [mount, setMount] = useState(props.start.mount)
  const [tree, setTree] = useState<Tree>({ state: 'loading' })
  const [lane, setLane] = useState(splitPath(props.start.path).lane)
  const [secret, setSecret] = useState(props.start.path === '' ? '' : splitPath(props.start.path).secret)
  const [find, setFind] = useState('')
  const [findSecret, setFindSecret] = useState('')
  const placeKey = `${place.site}/${place.env}`
  // What can be done at the place picked: nothing is read before it is known. By folder (through the platform): the
  // folder open ('' the mount's top, else ending in '/') and the secret picked in it.
  const read = useCapabilities(place)
  const caps = read === undefined || 'failed' in read ? null : read
  const byFolder = through(caps, 'vault_list')
  const [dir, setDir] = useState(() => props.start.path.slice(0, props.start.path.lastIndexOf('/') + 1))
  const [name, setName] = useState(() => props.start.path.slice(props.start.path.lastIndexOf('/') + 1))
  const restart = (): void => { setLane(''); setSecret(''); setDir(''); setName('') }

  useEffect(() => {
    if (read === undefined) return
    let live = true
    setMounts({ state: 'loading' })
    void ('failed' in read ? Promise.reject<VaultMount[]>(read.failed) : guarded(read, 'vault_mounts', undefined, () => vaultMounts(place))).then((found) => {
      if (!live) return
      const list = found.filter((one) => one.version === '2').map((one) => one.path)
      setMounts({ state: 'ok', list })
      setMount((now) => (list.includes(now) ? now : list[0] ?? ''))
    }, (error: unknown) => { if (live) setMounts({ state: 'error', error }) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, read])

  useEffect(() => {
    // Only once what can be done at this place is known: by folder or whole, it is that place's answer that says.
    if (read === undefined || mount === '' || mounts.state !== 'ok') return
    let live = true
    setTree({ state: 'loading' })
    const folders: Record<string, string[]> = {}
    const walk = async (): Promise<void> => {
      // By folder: the top, and the folder it opens on.
      let level = byFolder && dir !== '' ? ['', dir] : ['']
      // A walk left behind (another place or mount picked) stops at its next level.
      while (live && level.length > 0) {
        const inside: string[] = []
        await eachLimited(level, READS_AT_ONCE, async (folder) => {
          const names = await guarded(caps, 'vault_list', undefined, () => vaultList(place, mount, folder))
          folders[folder] = names
          for (const one of names) if (one.endsWith('/')) inside.push(`${folder}${one}`)
        })
        level = byFolder ? [] : inside
      }
    }
    walk().then(() => { if (live) setTree({ state: 'ok', folders: { ...folders } }) }, (error: unknown) => { if (live) setTree({ state: 'error', error }) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, mount, mounts.state, caps])
  /** By folder: `next` opens, read the first time. */
  const openDir = (next: string): void => {
    setDir(next); setName(''); setFind(''); setFindSecret('')
    if (tree.state !== 'ok' || next in tree.folders) return
    guarded(caps, 'vault_list', undefined, () => vaultList(place, mount, next)).then(
      (names) => setTree((now) => (now.state === 'ok' ? { state: 'ok', folders: { ...now.folders, [next]: names } } : now)),
      (error: unknown) => setTree({ state: 'error', error }))
  }
  const here = tree.state === 'ok' ? tree.folders[dir] : undefined

  const { lanes, loose } = useMemo(() => laneTree((folder) => (tree.state === 'ok' ? tree.folders[folder] : undefined)), [tree])
  const fits = (text: string, query: string): boolean => text.toLowerCase().includes(query.trim().toLowerCase())
  const laneRows = [...lanes.keys()].filter((name) => fits(name, find))
  const looseRows = loose.filter((name) => fits(name, find))
  const secrets = (lanes.get(lane) ?? []).filter((name) => fits(name, findSecret))
  const chooseLane = (next: string): void => {
    setLane(next)
    setFindSecret('')
    const held = lanes.get(next) ?? []
    // Only a lane picked: the other side's secret name, when this lane has it.
    setSecret(held.includes(props.otherSecret) ? props.otherSecret : held.length === 1 ? held[0]! : '')
  }
  const path = byFolder ? (name === '' ? '' : `${dir}${name}`) : lane === '' ? secret : secret === '' ? '' : `${secret}/${lane}`
  const laneName = (name: string): ReactElement => {
    const shared = sharedLength(name, lanes)
    return shared === 0 ? <>{name}</> : <><span className="font-normal opacity-55">{name.slice(0, shared)}</span>{name.slice(shared)}</>
  }
  const sideWord = o(props.side === 'L' ? 'compare.left' : 'compare.right')

  return (
    <ConfirmDialog wide title={props.title ?? o('compare.pick_title', { side: sideWord })} onClose={props.onClose}
      footer={<>
        {props.otherText && <span className="mr-auto self-center text-[12.5px] text-muted-foreground max-md:hidden">{props.otherText}</span>}
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('compare.cancel')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={path === '' || mount === ''} onClick={() => props.onPick({ ...place, mount, path })}>{props.pickLabel ?? o('compare.use_this')}</button>
      </>}>
      <div className="flex flex-wrap items-center gap-2 text-[13px]" role="radiogroup" aria-label={o('compare.site_env')}>
        <span className="text-muted-foreground">{o('compare.site_env')}</span>
        {props.places.map((one) => {
          const on = one.site === place.site && one.env === place.env
          return <button key={`${one.site}/${one.env}`} type="button" role="radio" aria-checked={on} onClick={() => { if (!on) { setPlace(one); setMounts({ state: 'loading' }); restart() } }}
            className={cn('inline-flex h-[30px] items-center gap-1.5 rounded-control border border-solid px-2.5 font-medium transition-colors', on ? 'border-transparent bg-[var(--pg-sel)] text-foreground' : 'border-border text-muted-foreground hover:bg-[var(--pg-hover)] hover:text-foreground')}>
            <span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={{ backgroundColor: envDotColour(one.env) }} />{one.site}·{one.env}</button>
        })}
      </div>
      {mounts.state === 'error' ? <ArrivingProblem error={mounts.error} place={place} /> : (
        <div className="grid min-h-0 grid-cols-[180px_minmax(0,1fr)_minmax(0,1fr)] gap-3 max-md:grid-cols-1" data-testid="vault-loc-picker">
          <div className="flex flex-col gap-0.5 rounded-card border border-solid border-border p-1.5">
            <div className={LABEL}>{o('compare.mounts', { n: mounts.state === 'ok' ? mounts.list.length : 0 })}</div>
            {mounts.state === 'loading' ? <Quiet>{o('common.loading')}</Quiet> : mounts.list.map((name) => (
              <button key={name} type="button" className={cn(ROW, 'break-all font-mono', name === mount && ROW_ON)} onClick={() => { setMount(name); restart() }}>{name}</button>
            ))}
          </div>
          {byFolder ? <>
            <div className="flex min-h-0 flex-col gap-1.5 rounded-card border border-solid border-border p-1.5" data-testid="pick-folders">
              <label className={FIND}>
                <Search className={ICON} aria-hidden="true" />
                <input aria-label={o('compare.find_folder')} value={find} onChange={(event) => setFind(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
              </label>
              <div className="max-h-[380px] overflow-y-auto max-md:max-h-none">
                {tree.state === 'error' ? <ArrivingProblem error={tree.error} place={place} /> : here === undefined ? <Quiet>{o('common.loading')}</Quiet> : <>
                  {dir !== '' && (
                    <button type="button" data-testid="pick-folder-up" className={ROW} onClick={() => openDir(dir.slice(0, dir.slice(0, -1).lastIndexOf('/') + 1))}>
                      <ArrowLeft className={ICON} aria-hidden="true" /><span className="min-w-0 flex-1 break-all font-mono">{dir}</span>
                      <span className="shrink-0 text-xs font-medium text-muted-foreground">{o('vault.folder_up')}</span>
                    </button>
                  )}
                  <div className={LABEL}>{o('compare.folders', { n: here.filter((one) => one.endsWith('/') && fits(one, find)).length })}</div>
                  {here.filter((one) => one.endsWith('/') && fits(one, find)).map((one) => (
                    <button key={one} type="button" data-testid="pick-folder" data-folder={one} className={ROW} onClick={() => openDir(`${dir}${one}`)}>
                      <Folder className={ICON} aria-hidden="true" /><span className="min-w-0 break-words">{one.slice(0, -1)}</span>
                      <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                    </button>
                  ))}
                </>}
              </div>
            </div>
            <div className="flex min-h-0 flex-col gap-1.5 rounded-card border border-solid border-border p-1.5" data-testid="pick-secrets">
              <label className={FIND}>
                <Search className={ICON} aria-hidden="true" />
                <input aria-label={o('compare.find_secret')} value={findSecret} onChange={(event) => setFindSecret(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
              </label>
              <div className={LABEL}>{o('compare.secrets_here', { n: (here ?? []).filter((one) => !one.endsWith('/') && fits(one, findSecret)).length })}</div>
              <div className="max-h-[340px] overflow-y-auto max-md:max-h-none">
                {(here ?? []).filter((one) => !one.endsWith('/') && fits(one, findSecret)).map((one) => (
                  <button key={one} type="button" data-testid={`pick-secret-${one}`} className={cn(ROW, one === name && ROW_ON)} onClick={() => setName(one)}>
                    <FileKey2 className={ICON} aria-hidden="true" /><span className="min-w-0 flex-1 break-words">{one}</span>
                  </button>
                ))}
              </div>
            </div>
          </> : <>
          <div className="flex min-h-0 flex-col gap-1.5 rounded-card border border-solid border-border p-1.5">
            <label className={FIND}>
              <Search className={ICON} aria-hidden="true" />
              <input aria-label={o('compare.find_lane')} value={find} onChange={(event) => setFind(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
            </label>
            <div className="max-h-[380px] overflow-y-auto max-md:max-h-none">
              {tree.state === 'loading' ? <Quiet>{o('common.loading')}</Quiet> : tree.state === 'error' ? <ArrivingProblem error={tree.error} place={place} /> : <>
                <div className={LABEL}>{o('compare.lanes', { n: laneRows.length })}</div>
                {laneRows.map((name) => (
                  <button key={name} type="button" data-testid="pick-lane" data-lane={name} className={cn(ROW, name === lane && ROW_ON)} onClick={() => chooseLane(name)}>
                    <Waves className={ICON} aria-hidden="true" /><span className="min-w-0 break-words">{laneName(name)}</span>
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground">{lanes.get(name)!.length}<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></span>
                  </button>
                ))}
                {looseRows.map((name) => (
                  <button key={`/${name}`} type="button" className={cn(ROW, lane === '' && secret === name && ROW_ON)} onClick={() => { setLane(''); setSecret(name) }}>
                    <FileKey2 className={ICON} aria-hidden="true" /><span className="min-w-0 break-words">{name}</span>
                  </button>
                ))}
              </>}
            </div>
          </div>
          <div className="flex min-h-0 flex-col gap-1.5 rounded-card border border-solid border-border p-1.5">
            {lane === '' ? <p className="m-auto px-4 py-10 text-center text-[13px] text-muted-foreground">{o('compare.pick_lane_first')}</p> : <>
              <label className={FIND}>
                <Search className={ICON} aria-hidden="true" />
                <input aria-label={o('compare.find_secret')} value={findSecret} onChange={(event) => setFindSecret(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
              </label>
              <div className={LABEL}>{o('compare.secrets_in', { lane, n: secrets.length })}</div>
              <div className="max-h-[340px] overflow-y-auto max-md:max-h-none">
                {secrets.map((name) => (
                  <button key={name} type="button" data-testid={`pick-secret-${name}`} className={cn(ROW, name === secret && ROW_ON)} onClick={() => setSecret(name)}>
                    <FileKey2 className={ICON} aria-hidden="true" /><span className="min-w-0 flex-1 break-words">{name}</span>
                    {name === props.otherSecret && <span className="text-[11.5px] font-normal text-muted-foreground">{o('compare.same_name', { side: o(props.side === 'L' ? 'compare.right' : 'compare.left') })}</span>}
                  </button>
                ))}
              </div>
            </>}
          </div>
          </>}
        </div>
      )}
    </ConfirmDialog>
  )
}
