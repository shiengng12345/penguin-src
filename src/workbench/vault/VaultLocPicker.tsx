// Where one side of the Vault compare reads, picked as the Vault page browses: site·env, then a KV v2 mount, then a
// lane (searchable, each with how many secrets have it, a name's part shared with another lane faint), then the
// secret. Picking only a lane takes the left's secret name when that lane has it. A centred popup, never a drawer.
import { useEffect, useMemo, useState, type ReactElement } from 'react'
import { ChevronRight, FileKey2, Search, Waves } from 'lucide-react'

import { ConfirmDialog, Monogram, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { vaultList, vaultMounts, type Place } from './opsApi'
import { o } from './ops.strings'
import { eachLimited } from './opsLocal'
import { ArrivingProblem, Quiet } from './parts'
import { laneTree, sharedLength } from './vaultLanes'
import type { VaultLoc } from './VaultCompare'

const READS_AT_ONCE = 8
const ROW = 'flex min-h-[36px] w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 text-left text-[13px] leading-[1.3] transition-colors hover:bg-card'
const ROW_ON = 'bg-[var(--pg-ly-accent-soft)] font-semibold shadow-[inset_3px_0_0_var(--color-primary)]'
const LABEL = 'px-2.5 pb-1 pt-2 text-[11.5px] font-semibold text-muted-foreground'

/** A path as the compare names it: the secret (folders) and its lane (the last part). A secret at the top has no lane. */
export function splitPath(path: string): { secret: string; lane: string } {
  const at = path.lastIndexOf('/')
  return at < 0 ? { secret: path, lane: '' } : { secret: path.slice(0, at), lane: path.slice(at + 1) }
}

type Tree = { state: 'loading' } | { state: 'ok'; folders: Record<string, string[]> } | { state: 'error'; error: unknown }

export function VaultLocPicker(props: { side: 'L' | 'R'; places: readonly Place[]; start: VaultLoc; /** The other side's secret name. */ otherSecret: string; otherText: string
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

  useEffect(() => {
    let live = true
    setMounts({ state: 'loading' })
    vaultMounts(place).then((found) => {
      if (!live) return
      const list = found.filter((one) => one.version === '2').map((one) => one.path)
      setMounts({ state: 'ok', list })
      setMount((now) => (list.includes(now) ? now : list[0] ?? ''))
    }, (error: unknown) => { if (live) setMounts({ state: 'error', error }) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey])

  useEffect(() => {
    if (mount === '' || mounts.state !== 'ok') return
    let live = true
    setTree({ state: 'loading' })
    const folders: Record<string, string[]> = {}
    const walk = async (): Promise<void> => {
      let level = ['']
      while (level.length > 0) {
        const inside: string[] = []
        await eachLimited(level, READS_AT_ONCE, async (folder) => {
          const names = await vaultList(place, mount, folder)
          folders[folder] = names
          for (const name of names) if (name.endsWith('/')) inside.push(`${folder}${name}`)
        })
        level = inside
      }
    }
    walk().then(() => { if (live) setTree({ state: 'ok', folders: { ...folders } }) }, (error: unknown) => { if (live) setTree({ state: 'error', error }) })
    return () => { live = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [placeKey, mount, mounts.state])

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
  const path = lane === '' ? secret : secret === '' ? '' : `${secret}/${lane}`
  const laneName = (name: string): ReactElement => {
    const shared = sharedLength(name, lanes)
    return shared === 0 ? <>{name}</> : <><span className="font-normal opacity-55">{name.slice(0, shared)}</span>{name.slice(shared)}</>
  }
  const sideWord = o(props.side === 'L' ? 'compare.left' : 'compare.right')

  return (
    <ConfirmDialog wide title={o('compare.pick_title', { side: sideWord })} onClose={props.onClose}
      footer={<>
        {props.otherText && <span className="mr-auto self-center text-[12.5px] text-muted-foreground max-md:hidden">{props.otherText}</span>}
        <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{o('compare.cancel')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={path === '' || mount === ''} onClick={() => props.onPick({ ...place, mount, path })}>{o('compare.use_this')}</button>
      </>}>
      <div className="flex flex-wrap items-center gap-2 text-[13px]" role="radiogroup" aria-label={o('compare.site_env')}>
        <span className="text-muted-foreground">{o('compare.site_env')}</span>
        {props.places.map((one) => {
          const on = one.site === place.site && one.env === place.env
          return <button key={`${one.site}/${one.env}`} type="button" role="radio" aria-checked={on} onClick={() => { setPlace(one); setLane(''); setSecret('') }}
            className={cn('h-8 rounded-round border px-3 font-medium', on ? 'border-primary bg-[var(--pg-ly-accent-soft)] text-[var(--pg-ly-accent-ink)]' : 'border-border hover:bg-[var(--pg-ly-well)]')}>{one.site}·{one.env}</button>
        })}
      </div>
      {mounts.state === 'error' ? <ArrivingProblem error={mounts.error} place={place} /> : (
        <div className="grid min-h-0 grid-cols-[180px_minmax(0,1fr)_minmax(0,1fr)] gap-3 max-md:grid-cols-1" data-testid="vault-loc-picker">
          <div className="flex flex-col gap-0.5 rounded-card bg-[var(--pg-ly-well)] p-1.5">
            <div className={LABEL}>{o('compare.mounts', { n: mounts.state === 'ok' ? mounts.list.length : 0 })}</div>
            {mounts.state === 'loading' ? <Quiet>{o('common.loading')}</Quiet> : mounts.list.map((name) => (
              <button key={name} type="button" className={cn(ROW, 'break-all font-mono', name === mount && ROW_ON)} onClick={() => { setMount(name); setLane(''); setSecret('') }}>{name}</button>
            ))}
          </div>
          <div className="flex min-h-0 flex-col gap-1.5 rounded-card bg-[var(--pg-ly-well)] p-1.5">
            <label className="flex h-[34px] items-center gap-2 rounded-control border border-input bg-background px-2.5 text-sm">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <input aria-label={o('compare.find_lane')} value={find} onChange={(event) => setFind(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
            </label>
            <div className="max-h-[380px] overflow-y-auto max-md:max-h-none">
              {tree.state === 'loading' ? <Quiet>{o('common.loading')}</Quiet> : tree.state === 'error' ? <ArrivingProblem error={tree.error} place={place} /> : <>
                <div className={LABEL}>{o('compare.lanes', { n: laneRows.length })}</div>
                {laneRows.map((name) => (
                  <button key={name} type="button" data-testid="pick-lane" data-lane={name} className={cn(ROW, name === lane && ROW_ON)} onClick={() => chooseLane(name)}>
                    <Waves className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="min-w-0 break-words">{laneName(name)}</span>
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-xs font-normal tabular-nums text-muted-foreground">{lanes.get(name)!.length}<ChevronRight className="h-3.5 w-3.5" aria-hidden="true" /></span>
                  </button>
                ))}
                {looseRows.map((name) => (
                  <button key={`/${name}`} type="button" className={cn(ROW, lane === '' && secret === name && ROW_ON)} onClick={() => { setLane(''); setSecret(name) }}>
                    <FileKey2 className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="min-w-0 break-words">{name}</span>
                  </button>
                ))}
              </>}
            </div>
          </div>
          <div className="flex min-h-0 flex-col gap-1.5 rounded-card bg-[var(--pg-ly-well)] p-1.5">
            {lane === '' ? <p className="m-auto px-4 py-10 text-center text-[13px] text-muted-foreground">{o('compare.pick_lane_first')}</p> : <>
              <label className="flex h-[34px] items-center gap-2 rounded-control border border-input bg-background px-2.5 text-sm">
                <Search className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <input aria-label={o('compare.find_secret')} value={findSecret} onChange={(event) => setFindSecret(event.target.value)} className="min-w-0 flex-1 bg-transparent outline-none" />
              </label>
              <div className={LABEL}>{o('compare.secrets_in', { lane, n: secrets.length })}</div>
              <div className="max-h-[340px] overflow-y-auto max-md:max-h-none">
                {secrets.map((name) => (
                  <button key={name} type="button" data-testid={`pick-secret-${name}`} className={cn(ROW, name === secret && ROW_ON)} onClick={() => setSecret(name)}>
                    <Monogram name={name.split('/').pop()!.slice(0, 2)} size="xs" /><span className="min-w-0 flex-1 break-words">{name}</span>
                    {name === props.otherSecret && <span className="text-[11.5px] font-normal text-muted-foreground">{o('compare.same_name', { side: o(props.side === 'L' ? 'compare.right' : 'compare.left') })}</span>}
                  </button>
                ))}
              </div>
            </>}
          </div>
        </div>
      )}
    </ConfirmDialog>
  )
}
