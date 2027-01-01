// The cards of one site × environment in Settings › 站点与环境: 地址与变量 (one address per protocol, then the other
// Client variables), 请求签名 (each identity's service name and key), REST 变量 (only the projects that have some here) and the bound Pulsars.
// Every stored value is shown in full with a copy button (the owner's decision of 2026-11-24) and edited in place.
// Nothing is filled in beforehand: an empty field is empty, and there is no example text in any of them.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { ArrowUpRight, Link2, PenLine, Plus, RadioTower, X } from 'lucide-react'
import type { BrokerConnection as PenguinConnection } from '@penguin/broker-contracts'

import { resolveSecretPlain } from '@/components/rest/rest-keychain'
import { restVariablesFor, saveRestVariables } from '@/components/rest/rest-storage'
import { CopyId, FilterSelect, ICON_BUTTON, INPUT, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, StatusPill, Tag, TEXT_BUTTON, notify, untrustedNodes, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { addPulsarHref } from '../../broker/brokerRoutes'
import { clientApi, environmentLists } from '../../client/penguinClientApi'
import { environmentRows, listedFor, rowIdOf } from '../../client/penguinEnvironments'
import { SIGNING_KEY_SET, isSigningKeyVariable } from '../../client/requestSigning'
import { bindPulsar, isPulsarProblem, type Site, type SiteEnv } from '../../sites/sitesApi'
import { t } from '../../lib/i18n'
import { ErrorNote, VariablesEditor, saveFailed, type Pair } from '../parts'
import { s } from '../settings.strings'
import { statusWord } from '../../sites/statusWord'

// The three addresses the Client names (client/penguinEnvironments): one per protocol.
const ADDRESSES: ReadonlyArray<{ variable: string; protocol: string; tone: LayerTone }> = [
  { variable: 'URL', protocol: 'gRPC-Web', tone: 'info' }, // i18n-ignore: protocol names
  { variable: 'GRPC_URL', protocol: 'gRPC', tone: 'accent' },
  { variable: 'SDK_URL', protocol: 'JS-SDK', tone: 'violet' },
]
const isAddress = (name: string): boolean => ADDRESSES.some((one) => one.variable === name.trim().toUpperCase())
/** `HMAC_<ALIAS>_SERVICE` and `HMAC_<ALIAS>_KEY`: one signing identity. */
const SIGNING = /^HMAC_([A-Za-z0-9_]+)_(SERVICE|KEY)$/i
const ALIAS = /^[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*$/
const isSigning = (name: string): boolean => SIGNING.test(name.trim())
const same = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

export { statusWord }

type SeenRow = { id: string; version: number; color: string }

/** The row as it was when an editor opened: a save keeps its colour and is refused when it changed since. */
export function seenClientRow(site: string, env: string): SeenRow | null {
  const lists = environmentLists()
  const listed = listedFor(lists, { site, environment: env })
  const row = listed ? environmentRows(lists).find((one) => one.id === rowIdOf(listed)) : undefined
  return row ? { id: row.id, version: row.version, color: row.color } : null
}

export async function saveClientValues(site: string, env: string, seen: SeenRow | null, rows: Pair[]): Promise<void> {
  const result = seen
    ? await clientApi.updateEnvironment(seen.id, seen.version, seen.color, rows)
    : await clientApi.createEnvironment({ site, environment: env }, 'green', rows)
  if (!result.ok) throw new Error(result.code === 'CONFLICT' ? t('error.CONFLICT') : result.message)
}

/** `values` with some names set (or dropped, when empty); every other name stays as it is and where it is. */
export function withValues(values: readonly Pair[], changes: readonly Pair[]): Pair[] {
  const next = values.map((one) => ({ ...one }))
  for (const change of changes) {
    const at = next.findIndex((one) => same(one.key, change.key))
    const value = change.value.trim()
    if (value === '') { if (at >= 0) next.splice(at, 1) }
    else if (at >= 0) next[at] = { key: next[at]!.key, value }
    else next.push({ key: change.key, value })
  }
  return next
}

export interface Identity { alias: string; service: string; serviceVariable: string; keyVariable: string; hasKey: boolean }

/** The signing identities among an environment's values, in the order their first variable appears. */
export function identitiesOf(values: readonly Pair[]): Identity[] {
  const found = new Map<string, Identity>()
  for (const { key, value } of values) {
    const match = SIGNING.exec(key.trim())
    if (!match) continue
    const alias = match[1]!.toUpperCase()
    const one = found.get(alias) ?? { alias, service: '', serviceVariable: `HMAC_${alias}_SERVICE`, keyVariable: `HMAC_${alias}_KEY`, hasKey: false }
    if (match[2]!.toUpperCase() === 'SERVICE') { one.service = value; one.serviceVariable = key.trim() }
    else { one.keyVariable = key.trim(); one.hasKey = value !== '' }
    found.set(alias, one)
  }
  return [...found.values()]
}

/** undefined: being read. null: none is kept, or it could not be read. */
type Stored = Record<string, string | null | undefined>

/** The stored keys behind this environment's key variables (the lists hold only a marker), read again after a save. */
function useSigningKeys(site: string, env: string, values: readonly Pair[], saved: number): Stored {
  const [keys, setKeys] = useState<Stored>({})
  const held = values.filter((one) => isSigningKeyVariable(one.key) && one.value === SIGNING_KEY_SET).map((one) => one.key)
  const wanted = held.join('\n')
  useEffect(() => {
    let live = true
    setKeys({})
    for (const variable of held) {
      clientApi.signingKeyValue({ site, environment: env }, variable)
        .then((key) => { if (live) setKeys((current) => ({ ...current, [variable]: key })) })
        .catch(() => { if (live) setKeys((current) => ({ ...current, [variable]: null })) })
    }
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` is the list of names; `saved` re-reads after a save.
  }, [site, env, wanted, saved])
  return keys
}

/** A value as the page shows it: a key variable shows the stored key, not the marker the lists hold. */
const shownValue = (pair: Pair, keys: Stored): string | null | undefined => (isSigningKeyVariable(pair.key) && pair.value === SIGNING_KEY_SET ? keys[pair.key] : pair.value)

/** Esc in a form is its 取消. */
const escapes = (cancel: () => void) => (event: KeyboardEvent<HTMLElement>): void => {
  if (event.key === 'Escape') { event.preventDefault(); cancel() }
}

/** A card of the environment: its mark, its name, one line under it, its one action, then its rows. */
function Card(props: { icon: ReactNode; tone: LayerTone; title: string; sub?: ReactNode; action?: ReactNode; children?: ReactNode; testId: string }): ReactElement {
  return (
    <Sheet label={props.title} testId={props.testId}>
      <SheetHead icon={props.icon} tone={props.tone} title={props.title} sub={props.sub}>{props.action}</SheetHead>
      {props.children}
    </Sheet>
  )
}

const LINE = 'grid grid-cols-[minmax(0,184px)_minmax(0,1fr)_auto] items-start gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-2 text-[12.5px] max-md:grid-cols-[minmax(0,104px)_minmax(0,1fr)_auto]'

/** One named value: its name, the value in full (it wraps, it is never cut), then a copy button or what belongs at its
 *  end. `what`: what the copy button says it copies. */
function ValueLine(props: { name: ReactNode; what: string; value: string | null | undefined; empty: string; end?: ReactNode; note?: ReactNode; testId?: string }): ReactElement {
  const has = props.value != null && props.value !== ''
  return (
    <div className={LINE} data-testid={props.testId}>
      <span className="break-all pt-1 font-mono text-muted-foreground">{props.name}</span>
      {props.value === undefined ? <span className="pt-1 text-muted-foreground">…</span>
        : has ? <span className="min-w-0 pt-1"><bdi className="break-all font-mono leading-[1.5]">{untrustedNodes(props.value!, false)}</bdi>{props.note}</span>
        : <span className="pt-1 text-muted-foreground">{props.empty}</span>}
      <span className="flex min-h-[26px] items-center gap-1.5">{has && <CopyId iconOnly value={props.value!} label={s('common.copy_what', { what: props.what })} />}{props.end}</span>
    </div>
  )
}

const Quiet = (props: { children: ReactNode; testId?: string }): ReactElement => <p className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3 text-[12.5px] text-muted-foreground" data-testid={props.testId}>{props.children}</p>
const FORM = 'pg-ly-open flex flex-col gap-2.5 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-3'
const FIELD = cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')

function FormFoot(props: { busy: boolean; canSave?: boolean; onCancel(): void; children?: ReactNode }): ReactElement {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {props.children}
      <span className="flex-1" />
      <button type="button" className={ROW_BUTTON} onClick={props.onCancel} disabled={props.busy}>{s('common.cancel')}</button>
      <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={props.busy || props.canSave === false}>{s('common.save')}</button>
    </div>
  )
}

/** What the Client cards share: the values, the stored keys, and one save that writes the whole row. */
interface ClientProps { site: string; env: string; values: readonly Pair[]; keys: Stored; onSaved(): void }

/** An editor's save: the row as it was seen when the editor opened, written whole, then said. */
function useClientSave(props: ClientProps): { open(): void; busy: boolean; error: unknown; save(rows: Pair[]): Promise<boolean> } {
  const [seen, setSeen] = useState<SeenRow | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  return {
    open: () => { setSeen(seenClientRow(props.site, props.env)); setError(null) },
    busy, error,
    save: async (rows) => {
      setBusy(true); setError(null)
      try { await saveClientValues(props.site, props.env, seen, rows); props.onSaved(); notify('success', s('common.saved')); return true }
      catch (failure) { setError(failure); return false }
      finally { setBusy(false) }
    },
  }
}

/** A heading inside a card: 默认地址, 其他. */
const Part = (props: { children: ReactNode; testId?: string }): ReactElement => <div className="border-t border-[var(--pg-ly-line-soft)] px-4 pb-1 pt-2.5 text-[11.5px] font-semibold text-muted-foreground" data-testid={props.testId}>{props.children}</div>

/** The address's variable and its protocol, side by side (they wrap under each other when the column is narrow). */
const AddressName = (props: { variable: string; protocol: string; tone: LayerTone }): ReactElement => (
  <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">{props.variable}<Tag tone={props.tone} className="font-sans">{props.protocol}</Tag></span>
)

/**
 * 地址与变量: 默认地址 (the address of each protocol, its variable beside its protocol, filled in or not), then 其他 (every
 * value that is neither an address nor part of a signing identity). One 编辑 opens both; one 保存 writes the row once.
 */
function AddressesCard(props: ClientProps & { missing: boolean }): ReactElement {
  // The row as it was when the editor opened (null: none yet); undefined while the editor is closed.
  const [seen, setSeen] = useState<SeenRow | null | undefined>(undefined)
  const [draft, setDraft] = useState<Record<string, string>>({})
  // Opened by 加一个地址或变量: 其他 starts with an empty row to fill.
  const [adding, setAdding] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  // That empty row gets the caret.
  useEffect(() => {
    if (seen !== undefined && adding) Array.from(form.current?.querySelectorAll<HTMLInputElement>('[data-testid="variables-editor"] input') ?? []).at(-2)?.focus()
  }, [seen, adding])
  const valueOf = (variable: string): string => props.values.find((one) => same(one.key, variable))?.value ?? ''
  const others = props.values.filter((one) => !isAddress(one.key) && !isSigning(one.key))
  // An older setup's key variable (`<前缀>_HMAC_KEY`) is listed in 其他, and shows the stored key like any other value;
  // not editable before it has been read: a field opened empty would read as "remove this key".
  const ready = others.every((one) => shownValue(one, props.keys) !== undefined)
  const edit = (add: boolean): void => {
    setDraft(Object.fromEntries(ADDRESSES.map((one) => [one.variable, valueOf(one.variable)])))
    setAdding(add)
    setSeen(seenClientRow(props.site, props.env))
  }
  const close = (): void => setSeen(undefined)
  const save = async (rows: Pair[]): Promise<void> => {
    const names = new Set<string>()
    for (const row of rows) {
      if (isAddress(row.key) || isSigning(row.key)) throw new Error(s('client.name_reserved', { key: row.key }))
      if (names.has(row.key.toLowerCase())) throw new Error(s('rest.duplicate', { key: row.key }))
      names.add(row.key.toLowerCase())
    }
    const kept = (row: Pair): Pair => {
      const before = others.find((one) => same(one.key, row.key))
      const held = before !== undefined && before.value === SIGNING_KEY_SET && isSigningKeyVariable(row.key)
      // A key left as it was shown stays where it is kept (so does one that could not be read and was left empty).
      return held && (row.value === props.keys[before.key] || (row.value === '' && props.keys[before.key] == null)) ? { key: row.key, value: SIGNING_KEY_SET } : row
    }
    const rest = [...props.values.filter((one) => isAddress(one.key) || isSigning(one.key)), ...rows.map(kept)]
    // An emptied address is dropped; every other address keeps its place. A failure is thrown to the editor, which says it.
    await saveClientValues(props.site, props.env, seen ?? null, withValues(rest, ADDRESSES.map((one) => ({ key: one.variable, value: draft[one.variable] ?? '' }))))
    props.onSaved(); close(); notify('success', s('common.saved'))
  }
  const web = valueOf('URL')
  return (
    <Card icon={<ArrowUpRight />} tone="neutral" title={s('client.addresses')} sub={s('client.addresses_sub')} testId="client-addresses"
      action={seen === undefined && <button type="button" className={ROW_BUTTON} disabled={!ready} onClick={() => edit(false)}>{s('common.edit')}</button>}>
      {seen !== undefined ? (
        <form ref={form} className="pg-ly-open bg-[var(--pg-ly-well)]" onSubmit={(event) => event.preventDefault()} onKeyDown={escapes(close)} data-testid="client-addresses-form">
          <Part>{s('client.defaults')}</Part>
          <div className="flex flex-col gap-2 px-4 pb-3 pt-1">
            {ADDRESSES.map((one, index) => (
              <label key={one.variable} className="grid grid-cols-[minmax(0,168px)_minmax(0,1fr)] items-center gap-3 font-mono text-xs text-muted-foreground max-md:grid-cols-[minmax(0,104px)_minmax(0,1fr)]">
                <AddressName {...one} />
                <input className={FIELD} aria-label={s('client.address_of', { protocol: one.protocol })} autoFocus={!adding && index === 0} spellCheck={false} autoComplete="off" value={draft[one.variable] ?? ''} onChange={(event) => setDraft({ ...draft, [one.variable]: event.target.value })} />
              </label>
            ))}
          </div>
          <Part>{s('client.others_head')}</Part>
          <div className="px-4 pb-3 pt-1">
            <VariablesEditor label={s('client.others')} initial={[...others.map((one) => ({ key: one.key, value: shownValue(one, props.keys) ?? '' })), ...(adding ? [{ key: '', value: '' }] : [])]} onSave={save} onCancel={close} />
          </div>
        </form>
      ) : (
        <>
          <Part testId="client-addresses-defaults">{s('client.defaults')}</Part>
          {ADDRESSES.map((one) => {
            const value = valueOf(one.variable)
            // The JS-SDK calls the web address when it has none of its own.
            const shared = one.variable === 'SDK_URL' && value === '' && web !== ''
            return (
              <ValueLine key={one.variable} testId={`client-address-${one.variable}`} what={s('client.address_of', { protocol: one.protocol })} name={<AddressName {...one} />} value={shared ? web : value} empty={s('client.not_filled')}
                note={shared && <span className="ml-2 whitespace-nowrap text-xs text-muted-foreground">{s('client.sdk_same')}</span>}
                end={value === '' && !shared && <button type="button" className={props.missing && one.variable === 'URL' ? ROW_PRIMARY_BUTTON : ROW_BUTTON} disabled={!ready} onClick={() => edit(false)}>{s('client.fill')}</button>} />
            )
          })}
          <Part testId="client-addresses-others">{s('client.others_head')}</Part>
          {others.length === 0 ? <Quiet testId="client-others-none">{s('client.others_none')}</Quiet>
            : others.map((one) => <ValueLine key={one.key} name={one.key} what={one.key} value={shownValue(one, props.keys)} empty={s(one.value === SIGNING_KEY_SET ? 'client.key_unreadable' : 'client.not_filled')} testId={`client-value-${one.key}`} />)}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5">
            <button type="button" className={ROW_BUTTON} disabled={!ready} onClick={() => edit(true)} data-testid="client-add-row"><Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />{s('client.add_row')}</button>
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">{s('client.vars_hint')}</span>
          </div>
        </>
      )}
    </Card>
  )
}

interface IdentityRow { id: number; alias: string; service: string; key: string; from: Identity | null }

/** 请求签名: each identity's service name and its key, in full. An identity is `HMAC_<别名>_SERVICE` and `HMAC_<别名>_KEY`. */
function SigningCard(props: ClientProps): ReactElement {
  const identities = identitiesOf(props.values)
  const [rows, setRows] = useState<IdentityRow[] | null>(null)
  const saving = useClientSave(props)
  const keyOf = (one: Identity): string | null | undefined => (one.hasKey ? shownValue({ key: one.keyVariable, value: props.values.find((pair) => same(pair.key, one.keyVariable))?.value ?? '' }, props.keys) : null)
  // Not before every stored key has been read: a key field opened empty would read as "remove this key".
  const ready = identities.every((one) => keyOf(one) !== undefined)
  const edit = (add: boolean): void => {
    saving.open()
    const current = identities.map((one, id) => ({ id, alias: one.alias, service: one.service, key: keyOf(one) ?? '', from: one }))
    setRows(add || current.length === 0 ? [...current, { id: current.length, alias: '', service: '', key: '', from: null }] : current)
  }
  const set = (id: number, patch: Partial<IdentityRow>): void => setRows((current) => current!.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const filled = (rows ?? []).filter((row) => row.alias.trim() !== '' || row.service.trim() !== '' || row.key.trim() !== '')
  const aliases = filled.map((row) => row.alias.trim().toUpperCase())
  const valid = filled.every((row) => ALIAS.test(row.alias.trim()) && row.service.trim() !== '') && new Set(aliases).size === aliases.length
  const save = async (): Promise<void> => {
    if (!valid) return
    const next: Pair[] = props.values.filter((one) => !isSigning(one.key)).map((one) => ({ ...one }))
    for (const row of filled) {
      const alias = row.alias.trim().toUpperCase()
      const kept = row.from !== null && row.from.alias === alias ? row.from : null
      next.push({ key: kept?.serviceVariable ?? `HMAC_${alias}_SERVICE`, value: row.service.trim() })
      const key = row.key.trim()
      const stored = kept ? keyOf(kept) : null
      // The same key under the same name stays where it is kept (so does one that could not be read: an empty field
      // is not a removal then); anything else typed is the key to keep from now on.
      if (kept?.hasKey && (key === stored || (key === '' && stored == null))) next.push({ key: kept.keyVariable, value: SIGNING_KEY_SET })
      else if (key !== '') next.push({ key: kept?.keyVariable ?? `HMAC_${alias}_KEY`, value: key })
    }
    if (await saving.save(next)) setRows(null)
  }
  return (
    <Card icon={<PenLine />} tone="neutral" title={s('client.signing')} sub={identities.length > 0 ? s('client.signing_sub', { count: identities.length }) : undefined} testId="client-signing"
      action={rows === null && (identities.length > 0
        ? <button type="button" className={ROW_BUTTON} disabled={!ready} onClick={() => edit(false)}>{s('common.edit')}</button>
        : <button type="button" className={ROW_BUTTON} onClick={() => edit(true)}>{s('client.signing_add')}</button>)}>
      {rows !== null ? (
        <form className={FORM} onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escapes(() => setRows(null))} data-testid="client-signing-form">
          {rows.map((row, index) => (
            // The key on a line of its own: a 64-character key shows whole.
            <div key={row.id} className="grid grid-cols-[minmax(0,160px)_minmax(0,1fr)_auto] items-end gap-x-2 gap-y-1.5 rounded-control border border-[var(--pg-ly-line)] bg-card/60 p-2.5 max-md:grid-cols-[minmax(0,1fr)_auto]" data-testid="client-signing-row">
              <label className="flex flex-col gap-1 text-xs text-muted-foreground">{s('client.alias')}
                <input className={FIELD} aria-label={`${s('client.alias')} ${index + 1}`} autoFocus={row.from === null && index === rows.length - 1} spellCheck={false} autoComplete="off" value={row.alias} aria-invalid={row.alias.trim() !== '' && !ALIAS.test(row.alias.trim())} onChange={(event) => set(row.id, { alias: event.target.value })} />
              </label>
              <label className="flex flex-col gap-1 text-xs text-muted-foreground max-md:col-start-1">{s('client.service')}
                <input className={FIELD} aria-label={`${s('client.service')} ${index + 1}`} spellCheck={false} autoComplete="off" value={row.service} onChange={(event) => set(row.id, { service: event.target.value })} />
              </label>
              <button type="button" className={cn(ICON_BUTTON, 'max-md:col-start-2 max-md:row-start-1')} aria-label={`${s('common.remove')} ${index + 1}`} onClick={() => setRows(rows.filter((one) => one.id !== row.id))}><X className="h-4 w-4" aria-hidden="true" /></button>
              {/* Shown as typed: stored values are shown in full on this page. */}
              <label className="col-span-2 flex flex-col gap-1 text-xs text-muted-foreground max-md:col-span-1">{s('client.key')}
                <input className={FIELD} aria-label={`${s('client.key')} ${index + 1}`} spellCheck={false} autoComplete="off" value={row.key} onChange={(event) => set(row.id, { key: event.target.value })} />
              </label>
            </div>
          ))}
          <p className={cn('text-xs', valid ? 'text-muted-foreground' : 'text-destructive')} data-testid="client-signing-hint">{s('client.alias_hint')}</p>
          {saving.error !== null && <ErrorNote sentence={saveFailed(saving.error)} />}
          <FormFoot busy={saving.busy} canSave={valid} onCancel={() => setRows(null)}>
            <button type="button" className={ROW_BUTTON} onClick={() => setRows([...rows, { id: Math.max(-1, ...rows.map((row) => row.id)) + 1, alias: '', service: '', key: '', from: null }])}><Plus className="mr-1 h-3.5 w-3.5" aria-hidden="true" />{s('client.signing_add')}</button>
          </FormFoot>
        </form>
      ) : identities.length === 0 ? <Quiet testId="client-signing-none">{s('client.signing_none')}</Quiet>
        : identities.map((one) => {
          const key = keyOf(one)
          return (
            <ValueLine key={one.alias} testId={`client-identity-${one.alias}`} what={s('client.key_of', { alias: one.alias })} value={key} empty={s(one.hasKey ? 'client.key_unreadable' : 'client.no_key')}
              name={<><b className="block font-semibold text-foreground">{one.service === '' ? s('client.no_service') : one.service}</b><span className="text-[11.5px]">{one.alias}</span></>} />
          )
        })}
    </Card>
  )
}

/** The Client's cards of one environment: addresses and variables, then signing identities. */
export function ClientCards(props: { site: string; env: string; values: readonly Pair[] }): ReactElement {
  const [saved, setSaved] = useState(0)
  const keys = useSigningKeys(props.site, props.env, props.values, saved)
  const shared: ClientProps = { ...props, keys, onSaved: () => setSaved((value) => value + 1) }
  return (
    <>
      <AddressesCard {...shared} missing={props.values.length === 0} />
      <SigningCard {...shared} />
    </>
  )
}

type RestProjects = ReturnType<typeof restVariablesFor>

/** The values behind REST's secret variables, by handle (undefined: being read; null: not there or unreadable). */
function useRestSecrets(projects: RestProjects): Stored {
  const [secrets, setSecrets] = useState<Stored>({})
  const handles = projects.flatMap((one) => one.secrets.map((secret) => secret.handleId)).filter((id): id is string => id !== null)
  const wanted = handles.join('\n')
  useEffect(() => {
    let live = true
    setSecrets({})
    for (const id of handles) {
      resolveSecretPlain({ id })
        .then((found) => { if (live) setSecrets((current) => ({ ...current, [id]: found.plaintext === '' ? null : found.plaintext })) })
        .catch(() => { if (live) setSecrets((current) => ({ ...current, [id]: null })) })
    }
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` is the list of handles.
  }, [wanted])
  return secrets
}

/** REST 变量: only the projects that have variables in this environment; 添加变量 picks a project for the others. */
export function RestCard(props: { site: string; env: string; projects: RestProjects; onSaved(): void }): ReactElement {
  const [editing, setEditing] = useState<string | null>(null)
  const [choosing, setChoosing] = useState(false)
  const secrets = useRestSecrets(props.projects)
  const countOf = (one: RestProjects[number]): number => one.variables.length + one.secrets.length
  const shown = props.projects.filter((one) => countOf(one) > 0 || one.project.id === editing)
  const empty = props.projects.filter((one) => countOf(one) === 0)
  const secretOf = (handleId: string | null): string | null | undefined => (handleId === null ? null : secrets[handleId])
  const save = async (project: RestProjects[number], rows: Pair[]): Promise<void> => {
    // Said here in plain words, before REST's own (English) refusals.
    const seen = new Set<string>()
    for (const row of rows) {
      const key = row.key.toLowerCase()
      if (project.secretKeys.some((secret) => secret.toLowerCase() === key)) throw new Error(s('rest.secret_clash', { key: row.key }))
      if (seen.has(key)) throw new Error(s('rest.duplicate', { key: row.key }))
      seen.add(key)
    }
    saveRestVariables(project.project.id, props.site, props.env, rows)
    setEditing(null); props.onSaved()
    notify('success', s('common.saved'))
  }
  const add = (): void => {
    if (empty.length === 1) setEditing(empty[0]!.project.id)
    else setChoosing(true)
  }
  return (
    <Card icon={<Link2 />} tone="neutral" title={s('rest.title')} sub={shown.length > 0 ? s('rest.sub') : undefined} testId="rest-block"
      action={empty.length > 0 && editing === null && !choosing && <button type="button" className={ROW_BUTTON} onClick={add} data-testid="rest-add">{s('common.add_vars')}</button>}>
      {choosing && (
        <div className={cn(FORM, 'flex-row flex-wrap items-center')} data-testid="rest-choose">
          <FilterSelect label={s('rest.add_to')} searchLabel={s('rest.add_to')} value="" className="h-8 w-72"
            options={[{ value: '', label: s('rest.add_to') }, ...empty.map((one) => ({ value: one.project.id, label: one.project.name }))]}
            onChange={(id) => { if (id) { setChoosing(false); setEditing(id) } }} />
          <button type="button" className={TEXT_BUTTON} onClick={() => setChoosing(false)}>{s('common.cancel')}</button>
        </div>
      )}
      {props.projects.length === 0 && <Quiet testId="rest-empty">{s('rest.no_projects')} <a className="whitespace-nowrap text-xs font-semibold text-primary hover:underline" href="#rest" data-testid="rest-open">{s('rest.open')}</a></Quiet>}
      {props.projects.length > 0 && shown.length === 0 && !choosing && <Quiet testId="rest-none-here">{s('rest.none_here')}</Quiet>}
      {shown.map((one) => (
        <div key={one.project.id} data-testid={`rest-project-${one.project.id}`}>
          <div className="flex min-h-[38px] items-center gap-2 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-1.5 text-sm">
            <b className="min-w-0 truncate font-semibold">{one.project.name}</b>
            <span className="whitespace-nowrap text-xs text-muted-foreground">{s('rest.count', { count: countOf(one) })}</span>
            <span className="flex-1" />
            {editing !== one.project.id && <button type="button" className={ROW_BUTTON} onClick={() => { setChoosing(false); setEditing(one.project.id) }}>{s('common.edit')}</button>}
          </div>
          {editing === one.project.id ? (
            <div className={FORM}>
              <VariablesEditor label={one.project.name} initial={one.variables} fixed={one.secrets.map((secret) => ({ key: secret.key, value: secretOf(secret.handleId) ?? '' }))} onSave={(rows) => save(one, rows)} onCancel={() => setEditing(null)} />
              {one.secrets.length > 0 && <p className="text-xs text-muted-foreground">{s('rest.secret_note')}</p>}
            </div>
          ) : (
            <>
              {one.variables.map((variable) => <ValueLine key={variable.key} name={variable.key} what={variable.key} value={variable.value} empty={s('client.not_filled')} />)}
              {one.secrets.map((secret) => <ValueLine key={secret.key} testId="secret-row" name={secret.key} what={secret.key} value={secretOf(secret.handleId)} empty={s('rest.secret_unreadable')} end={<Tag>{s('common.secret')}</Tag>} />)}
            </>
          )}
        </div>
      ))}
    </Card>
  )
}

/** Pulsar 连接: the connections bound to this environment, how each stands, and binding another. */
export function PulsarCard(props: { site: Site; env: SiteEnv; pulsars: readonly PenguinConnection[]; sites: readonly Site[]; missing: boolean }): ReactElement {
  const [choosing, setChoosing] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const placeOf = (id: string): string | null => {
    for (const site of props.sites) for (const env of site.environments) if (env.pulsars.includes(id)) return `${site.key} / ${env.env}`
    return null
  }
  const bound = props.env.pulsars.map((id) => props.pulsars.find((one) => one.id === id)).filter((one): one is PenguinConnection => one !== undefined)
  const run = async (action: () => Promise<unknown>): Promise<void> => {
    try { await action(); setError(null) } catch (failure) { setError(failure) }
  }
  const offered = props.pulsars.filter((one) => !props.env.pulsars.includes(one.id))
  return (
    <Card icon={<RadioTower />} tone="neutral" title={s('pulsar.title')} sub={bound.length > 0 ? s('pulsar.count', { count: bound.length }) : undefined} testId="pulsar-block"
      action={!choosing && <button type="button" className={props.missing ? ROW_PRIMARY_BUTTON : ROW_BUTTON} onClick={() => setChoosing(true)}>{s('pulsar.bind')}</button>}>
      {choosing && (
        <div className={cn(FORM, 'flex-row flex-wrap items-center')}>
          <FilterSelect label={s('pulsar.bind_label')} searchLabel={s('pulsar.choose')} value="" className="h-8 w-72"
            options={[{ value: '', label: s('pulsar.choose') }, ...offered.map((one) => {
              const place = placeOf(one.id)
              return { value: one.id, label: place ? `${one.name} ${s('pulsar.elsewhere', { place })}` : one.name }
            })]}
            onChange={(id) => { if (id) void run(async () => { await bindPulsar(id, { site: props.site.key, env: props.env.env }); setChoosing(false) }) }} />
          <a className="whitespace-nowrap text-xs font-semibold text-primary hover:underline" href={addPulsarHref()}>{s('pulsar.new_one')}</a>
          <button type="button" className={TEXT_BUTTON} onClick={() => setChoosing(false)}>{s('common.cancel')}</button>
        </div>
      )}
      {bound.length === 0 && !choosing && <Quiet testId="pulsar-none">{s('pulsar.none')}</Quiet>}
      {bound.map((one) => {
        const problem = isPulsarProblem(one.lastStatus)
        return (
          <div key={one.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-2 text-sm" data-testid={`pulsar-row-${one.id}`}>
            <b className="shrink-0 font-semibold">{one.name}</b>
            <bdi className="min-w-0 flex-1 break-all font-mono text-[12.5px] text-muted-foreground">{untrustedNodes(one.brokerUrl, false)}</bdi>
            {one.readOnly && <Tag>{s('pulsar.read_only')}</Tag>}
            <StatusPill tone={problem ? 'bad' : one.lastStatus === 'ok' ? 'ok' : 'neutral'} live={one.lastStatus === 'ok'} dot>{statusWord(one.lastStatus)}</StatusPill>
            <button type="button" className={ROW_DANGER_BUTTON} onClick={() => void run(() => bindPulsar(one.id, null))}>{s('pulsar.unbind')}</button>
          </div>
        )
      })}
      {error !== null && <div className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3"><ErrorNote sentence={saveFailed(error)} /></div>}
    </Card>
  )
}
