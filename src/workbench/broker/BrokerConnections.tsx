// One Pulsar's settings, and the parts the Pulsar pages share (the list, Add Pulsar). In the layered look of
// Settings: what is stored is shown as text, in full, with an explicit 修改 / 更换; nothing is typed over a hint.
// A token is shown as it is stored (the owner's decision of 2026-11-24); no AI tool returns one.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { Archive, ArrowLeft, Cable, EyeOff, KeyRound, OctagonPause, Plus, RadioTower, Send, Sparkle, X } from 'lucide-react'

import { brokerApi, type BrokerConnection, type BrokerTokenPurpose } from './brokerApi'
import {
  ConfirmDialog, DANGER_BUTTON, Field, FormMessage, INPUT, LAYERED, Monogram, PRIMARY_BUTTON, ROW_BUTTON, ROW_DANGER_BUTTON,
  ROW_PRIMARY_BUTTON, Segmented, Sheet, SheetHead, StatusPill, TEXT_BUTTON, Tag, Tile, notify, useAction, useEntity, useUnsavedPrompt, type LayerTone,
} from '../components/page'
import { cn } from '../features/workbench/cn'
import { t } from '../lib/i18n'
import { maskRules, type MaskRow } from './brokerLogic'
import { BrokerProblem, reasonWords } from './BrokerParts'
import { connectionHref, pulsarsHref } from './brokerRoutes'
import { adminUrlCannotBeGuessed, fieldsOfConnection, inputOfFields, isComplete, type ConnectionFields } from './connectionForm'
import { placeName, placeOf, placeOfValue, placeValue } from './pulsarPlace'
import { settingsRouteHash } from '../settings/settingsRoute'
import { NO_ENVIRONMENT_LISTS, siteListsOf } from '../client/siteLists'
import { SiteEnvironmentPicker } from '../client/SiteEnvironmentPicker'
import { bindPulsar, isPulsarProblem, useSites } from '../sites/sitesApi'
import { statusWord } from '../sites/statusWord'

/** One Pulsar's settings. */
export function BrokerConnections(props: { id: string }): ReactElement {
  return <Settings key={props.id} id={props.id} />
}

// --- what the Pulsar pages share ----------------------------------------------------------------

/** The canvas every Pulsar page of this look lies on. `centred`: one thing in the middle (nothing here yet). */
export function BrokerCanvas(props: { children: ReactNode; testId: string; centred?: boolean }): ReactElement {
  return (
    <div className={cn(LAYERED, 'pg-ly-canvas flex min-h-0 flex-1 flex-col overflow-y-auto')} data-testid={props.testId}>
      {props.centred ? props.children : <div className="mx-auto w-full max-w-[980px] px-7 pb-10 pt-6 max-md:px-4">{props.children}</div>}
    </div>
  )
}

/** The way back to every Pulsar, above a page's head. */
export function BackToPulsars(): ReactElement {
  return (
    <a className="mb-3 inline-flex items-center gap-1 text-[13px] text-muted-foreground no-underline hover:text-foreground" data-testid="broker-back" href={pulsarsHref()}>
      <ArrowLeft className="h-4 w-4" aria-hidden="true" />{t('broker.pulsar.title')}
    </a>
  )
}

/** How a Pulsar's last connection test stands. */
export type PulsarHealth = 'ok' | 'bad' | 'unchecked'
export const pulsarHealth = (connection: BrokerConnection): PulsarHealth =>
  isPulsarProblem(connection.last_status) ? 'bad' : connection.last_status === 'ok' ? 'ok' : 'unchecked'

/** What a Pulsar says in a word (archived, else what its last connection test said), and the colour of its mark:
 *  a stopped one that has no problem is marked as stopped. */
export function pulsarState(connection: BrokerConnection): { tone: LayerTone; word: string; live: boolean; mark: LayerTone } {
  if (connection.status === 'ARCHIVED') return { tone: 'neutral', word: t('broker.connection.archived'), live: false, mark: 'neutral' }
  const health = pulsarHealth(connection)
  const tone: LayerTone = health === 'bad' ? 'bad' : health === 'ok' ? 'ok' : 'neutral'
  return { tone, word: statusWord(health === 'unchecked' ? null : connection.last_status), live: health === 'ok', mark: health !== 'bad' && connection.stopped_at_ms !== null ? 'warn' : tone }
}

export function ArchiveDialog(props: {
  connection: BrokerConnection
  onClose(): void
  onDone(): void
}): ReactElement {
  const { connection } = props
  const archive = useAction(() => brokerApi.archiveConnection({}, connection.id, connection.version), {
    success: () => t('broker.connection.archivedDone', { name: connection.name }),
    onDone: () => props.onDone(),
  })
  const footer = (
    <>
      <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{t('common.cancel')}</button>
      <button type="button" className={DANGER_BUTTON} disabled={archive.busy} onClick={() => void archive.run()}>
        {t('broker.connection.archive')}
      </button>
    </>
  )
  return (
    <ConfirmDialog
      title={t('broker.connection.archiveTitle', { name: connection.name })}
      onClose={props.onClose}
      footer={footer}
    >
      <p>{t('broker.connection.archiveHelp')}</p>
      {archive.error !== null && <FormMessage error>{reasonWords(archive.error)}</FormMessage>}
    </ConfirmDialog>
  )
}

/** Stop or resume sending, one click. There is no form to hold a refusal, so it is a notice. */
export function useSendingSwitch(done: () => void) {
  const change = useAction(
    (connection: BrokerConnection, stop: boolean) => stop
      ? brokerApi.stopConnection({}, connection.id)
      : brokerApi.resumeConnection({}, connection.id),
    {
      success: (row) => row.stopped_at_ms !== null
        ? t('broker.connection.stoppedDone', { name: row.name })
        : t('broker.connection.resumedDone', { name: row.name }),
      onDone: () => done(),
      onError: (message) => notify('error', reasonWords(message)),
    },
  )
  return change.run
}

const FORM_INPUT = cn(INPUT, 'h-9 bg-card')
/** A token's box: all of it shows, wrapped. A token holds no space, so none is kept, and Enter saves. */
export const TOKEN_BOX = cn(INPUT, 'h-auto min-h-[74px] resize-y break-all bg-card py-2 font-mono text-[12.5px] leading-[1.5]')
export const tokenTyped = (text: string): string => text.replace(/\s+/g, '')
export const submitOnEnter = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
  if (event.key !== 'Enter') return
  event.preventDefault()
  event.currentTarget.form?.requestSubmit()
}
const FORM_LABEL = 'flex min-w-0 flex-col gap-1 text-xs text-muted-foreground'
const HINT = 'text-xs leading-[1.45] text-muted-foreground'

/** A field of a form: its name above it, and under it what is wrong with it or one line about it. Nothing is
 *  written inside an empty box. */
export function FormRow(props: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string }): ReactElement {
  return (
    <label className={cn(FORM_LABEL, props.className)}>
      {props.label}
      {props.children}
      {props.error ? <span role="alert" className="text-xs text-destructive">{props.error}</span> : props.hint !== undefined && <span className={HINT}>{props.hint}</span>}
    </label>
  )
}

/**
 * What a Pulsar is asked for: a name, its address, its admin address, and the site × environment of the owner's it
 * belongs to. `place` is a `placeValue`; with no site yet the form says where one is added, and works without.
 */
export function ConnectionFormFields(props: {
  fields: ConnectionFields
  onChange(fields: ConnectionFields): void
  place: string
  onPlace(place: string): void
  touched: boolean
}): ReactElement {
  const { fields, touched } = props
  const { sites } = useSites()
  const lists = useMemo(() => siteListsOf(NO_ENVIRONMENT_LISTS, sites), [sites])
  const chosen = placeOfValue(props.place)
  const set = (change: Partial<ConnectionFields>): void => props.onChange({ ...fields, ...change })
  const need = (value: string): string | null => (touched && value.trim() === '' ? t('broker.connection.required') : null)
  return (
    <div className="grid gap-x-4 gap-y-3 md:grid-cols-2">
      <FormRow label={t('broker.connection.name')} error={need(fields.name)}>
        <input className={FORM_INPUT} data-testid="broker-connection-name" autoFocus value={fields.name} aria-invalid={need(fields.name) !== null}
          onChange={(event) => set({ name: event.target.value })} autoComplete="off" />
      </FormRow>
      <div className={FORM_LABEL} data-testid="broker-connection-place">
        <span id="broker-connection-place-label">{t('broker.connection.place')}</span>
        {lists.pairs.length > 0
          ? <SiteEnvironmentPicker lists={lists} label={t('broker.connection.placeLabel')} none={t('broker.connection.notBound')} value={{ site: chosen?.site ?? '', environment: chosen?.env ?? '' }} onChange={(next) => props.onPlace(next.site === '' ? '' : placeValue({ site: next.site, env: next.environment }))} className="h-9 w-full" />
          : (
            <span className="flex h-9 items-center gap-1.5 text-[13px] text-muted-foreground" data-testid="broker-connection-no-places">
              {t('broker.connection.noPlaces')}
              <a className="font-semibold text-foreground underline-offset-2 hover:underline" href={settingsRouteHash({ section: 'sites' })}>{t('broker.connection.addPlace')}</a>
            </span>
          )}
      </div>
      <FormRow label={t('broker.connection.serviceUrl')} error={need(fields.serviceUrl)} hint={t('broker.connection.serviceHelp')}>
        <input className={cn(FORM_INPUT, 'font-mono text-[12.5px]')} data-testid="broker-connection-service" value={fields.serviceUrl} aria-invalid={need(fields.serviceUrl) !== null}
          onChange={(event) => set({ serviceUrl: event.target.value })} autoComplete="off" spellCheck={false} />
      </FormRow>
      <FormRow label={t('broker.connection.adminUrl')}
        hint={fields.adminUrl === '' && adminUrlCannotBeGuessed(fields.serviceUrl) ? <span data-testid="broker-admin-unknown">{t('broker.connection.adminUnknown')}</span> : t('broker.connection.adminHelp')}>
        <input className={cn(FORM_INPUT, 'font-mono text-[12.5px]')} data-testid="broker-connection-admin" value={fields.adminUrl}
          onChange={(event) => set({ adminUrl: event.target.value })} autoComplete="off" spellCheck={false} />
      </FormRow>
    </div>
  )
}

/** The masking rules as chips: one is added below them and taken away by its own button. */
export function MaskEditor(props: { rows: readonly MaskRow[]; onChange(rows: MaskRow[]): void; disabled?: boolean }): ReactElement {
  const { rows } = props
  const [kind, setKind] = useState<MaskRow['kind']>('contains')
  const [key, setKey] = useState('')
  const word = (one: MaskRow['kind']): string => t(one === 'exact' ? 'broker.connection.maskExact' : 'broker.connection.maskContains')
  const typed = key.trim()
  const add = (): void => {
    if (typed === '' || rows.some((row) => row.kind === kind && row.key === typed)) return
    props.onChange([...rows, { kind, key: typed }])
    setKey('')
  }
  return (
    <div data-testid="broker-masks">
      {rows.length === 0
        ? <p className="text-[12.5px] text-muted-foreground" data-testid="broker-no-masks">{t('broker.connection.noMasks')}</p>
        : (
          <ul className="flex list-none flex-wrap gap-1.5 p-0">
            {rows.map((row, index) => (
              <li key={`${row.kind}:${row.key}`} className={cn('pg-ly-chip inline-flex h-7 items-center gap-1.5 rounded-round border border-[var(--pg-ly-line)] bg-[var(--pg-ly-well)] pl-2.5 text-[12.5px]', props.disabled ? 'pr-2.5' : 'pr-1')} data-testid="broker-mask">
                <span className="text-muted-foreground">{word(row.kind)}</span>
                <bdi className="font-mono">{row.key}</bdi>
                {!props.disabled && (
                  <button type="button" aria-label={t('broker.connection.removeMask', { n: index + 1 })} onClick={() => props.onChange(rows.filter((_, at) => at !== index))}
                    className="inline-flex h-5 w-5 items-center justify-center rounded-round text-muted-foreground hover:bg-card hover:text-destructive focus-visible:outline-2 focus-visible:outline-ring">
                    <X className="h-3 w-3" aria-hidden="true" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      {!props.disabled && (
        // Not a <form>: on Add Pulsar it sits beside the page's own save, and Enter here adds a rule, nothing else.
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Segmented<MaskRow['kind']> label={t('broker.connection.maskKindNew')} value={kind} onChange={setKind}
            options={[{ value: 'contains', label: word('contains') }, { value: 'exact', label: word('exact') }]} />
          <input className={cn(INPUT, 'h-8 w-56 bg-card font-mono text-[12.5px]')} aria-label={t('broker.connection.maskKeyNew')} data-testid="broker-mask-key" value={key}
            onChange={(event) => setKey(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); add() } }} autoComplete="off" spellCheck={false} />
          <button type="button" className={cn(ROW_BUTTON, 'h-8 gap-1.5')} disabled={typed === ''} onClick={add} data-testid="broker-mask-add">
            <Plus className="h-3.5 w-3.5" aria-hidden="true" />{t('broker.connection.addMask')}
          </button>
        </div>
      )}
    </div>
  )
}

// --- one Pulsar's settings ------------------------------------------------------------------------

function Settings(props: { id: string }): ReactElement {
  const { id } = props
  const [entity, reload] = useEntity<BrokerConnection>(async (signal) => {
    const result = await brokerApi.getConnection({ signal }, id)
    if (result.ok) return { state: 'found', row: result.data }
    return result.status === 404 ? { state: 'missing' } : { state: 'error', message: result.message, details: result.details }
  }, id)
  if (entity.state === 'found') return <Loaded connection={entity.row} reload={reload} />
  return (
    <BrokerCanvas testId="broker-connection-form">
      <BackToPulsars />
      {entity.state === 'missing' && <BrokerProblem message={t('broker.pulsar.gone')} />}
      {entity.state === 'error' && <BrokerProblem message={entity.message} details={entity.details} onRetry={reload} />}
    </BrokerCanvas>
  )
}

function Loaded(props: { connection: BrokerConnection; reload(): void }): ReactElement {
  const { connection, reload } = props
  const { sites } = useSites()
  const place = placeOf(sites, connection.id)
  const archived = connection.status === 'ARCHIVED'
  const stopped = connection.stopped_at_ms !== null
  const state = pulsarState(connection)
  const [archiving, setArchiving] = useState(false)
  const setSending = useSendingSwitch(reload)
  const masks = useAction(
    (rows: MaskRow[]) => brokerApi.updateConnection({}, connection.id, connection.version, { ...inputOfFields(fieldsOfConnection(connection), connection.environment), mask_rules: maskRules(rows) }),
    { success: () => t('broker.connection.masksSaved'), onDone: () => reload() },
  )
  return (
    <BrokerCanvas testId="broker-connection-form">
      <BackToPulsars />
      <header className="mb-[18px] flex flex-wrap items-center gap-4">
        <Tile icon={<RadioTower />} tone={state.mark} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="pg-ly-display break-words text-2xl font-bold leading-tight" data-testid="broker-connection-title">{connection.name}</h1>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <StatusPill tone={state.tone} live={state.live} dot testId="broker-connection-state">{state.word}</StatusPill>
            {!archived && stopped && <StatusPill tone="warn" dot>{t('broker.stopped')}</StatusPill>}
            {!archived && <Tag tone={connection.read_only ? 'neutral' : 'accent'}>{t(connection.read_only ? 'broker.pulsar.readOnly' : 'broker.pulsar.canSend')}</Tag>}
            {place !== null && <span className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground"><Monogram name={place.site} size="xs" />{placeName(place)}</span>}
          </div>
        </div>
        {!archived && <a className={cn(PRIMARY_BUTTON, 'pg-ly-press shrink-0 no-underline')} href={connectionHref(connection.id)} data-testid="broker-connection-open">{t('broker.pulsar.open')}</a>}
      </header>
      {archived && <p role="status" className="pg-ly-sheet mb-3.5 px-4 py-3 text-[13px] text-muted-foreground" data-testid="broker-connection-archived">{t('broker.connection.archivedNote')}</p>}
      <ConnectionCard connection={connection} place={placeValue(place)} reload={reload} locked={archived} />
      <Sheet label={t('broker.connection.tokens')} testId="broker-token-card">
        <SheetHead icon={<KeyRound />} tone="neutral" title={t('broker.connection.tokens')} sub={t('broker.token.note')} />
        <TokenRow connection={connection} purpose="send" label={t('broker.token.send')} help={t('broker.token.sendHelp')} version={connection.send_token_version} locked={archived} onSet={reload} />
        <TokenRow connection={connection} purpose="read" label={t('broker.token.read')} help={t('broker.token.readHelp')} version={connection.read_token_version} locked={archived} onSet={reload} />
      </Sheet>
      <Sheet label={t('broker.connection.masks')} testId="broker-mask-card">
        <SheetHead icon={<EyeOff />} tone="neutral" title={t('broker.connection.masks')} sub={t('broker.connection.masksHelp')} />
        <div className="border-t border-[var(--pg-ly-line-soft)] px-4 py-3">
          <MaskEditor rows={fieldsOfConnection(connection).masks} disabled={archived || masks.busy} onChange={(rows) => { void masks.run(rows) }} />
          {masks.error !== null && <div className="pt-2"><FormMessage error>{reasonWords(masks.error)}</FormMessage></div>}
        </div>
      </Sheet>
      {!archived && (
        <Sheet label={t('broker.connection.sending')} testId="broker-connection-controls">
          <SheetHead icon={stopped ? <OctagonPause /> : <Send />} tone={stopped ? 'warn' : 'ok'} title={t('broker.connection.sending')}
            sub={<span data-testid="broker-connection-sending-note">{stopped ? t('broker.connection.stoppedNote') : t('broker.connection.runningNote')}</span>}>
            <StatusPill tone={stopped ? 'warn' : 'ok'} live={!stopped} dot={stopped} testId="broker-connection-sending">{stopped ? t('broker.stopped') : t('broker.connection.sendingOn')}</StatusPill>
            <button type="button" className={cn(stopped ? ROW_PRIMARY_BUTTON : ROW_BUTTON, 'pg-ly-press')} onClick={() => void setSending(connection, !stopped)}>
              {stopped ? t('broker.connection.resume') : t('broker.connection.stop')}
            </button>
          </SheetHead>
          <div className="flex flex-wrap items-center gap-3 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-[12.5px] text-muted-foreground">
            <span className="min-w-0 flex-1 basis-[280px]">{t('broker.connection.archiveLine')}</span>
            <button type="button" className={cn(ROW_DANGER_BUTTON, 'gap-1.5')} onClick={() => setArchiving(true)}>
              <Archive className="h-3.5 w-3.5" aria-hidden="true" />{t('broker.connection.archive')}
            </button>
          </div>
        </Sheet>
      )}
      {archiving && (
        <ArchiveDialog
          connection={connection}
          onClose={() => setArchiving(false)}
          onDone={() => { setArchiving(false); reload() }}
        />
      )}
    </BrokerCanvas>
  )
}

/** The connection itself: shown as stored, tested against the Pulsar on request, and changed in a form that opens in place. */
function ConnectionCard(props: { connection: BrokerConnection; place: string; reload(): void; locked: boolean }): ReactElement {
  const { connection } = props
  const saved = fieldsOfConnection(connection)
  const [editing, setEditing] = useState(false)
  const [fields, setFields] = useState(saved)
  const [place, setPlace] = useState(props.place)
  const [touched, setTouched] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [sparked, setSparked] = useState(false)
  const [placeError, setPlaceError] = useState<string | null>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  useEffect(() => { if (refocus.current && !editing) { refocus.current = false; editButton.current?.focus() } })
  const dirty = editing && (JSON.stringify(inputOfFields(fields, connection.environment)) !== JSON.stringify(inputOfFields(saved, connection.environment)) || place !== props.place)
  useUnsavedPrompt(dirty)
  const update = useAction(() => brokerApi.updateConnection({}, connection.id, connection.version, inputOfFields(fields, connection.environment)))
  const open = (): void => { setFields(saved); setPlace(props.place); setTouched(false); setPlaceError(null); setEditing(true) }
  const close = (): void => { refocus.current = true; setEditing(false) }
  const save = async (): Promise<void> => {
    setTouched(true)
    setPlaceError(null)
    if (!isComplete(inputOfFields(fields, connection.environment))) return
    if (await update.run() === undefined) return
    if (place !== props.place) {
      try { await bindPulsar(connection.id, placeOfValue(place)) } catch (error) { setPlaceError(error instanceof Error ? error.message : String(error)); props.reload(); return }
    }
    notify('success', t('broker.connection.savedDone', { name: fields.name.trim() }))
    close()
    props.reload()
  }
  const test = (): void => {
    setTesting(true)
    setTestError(null)
    void brokerApi.testConnection({}, connection.id).then((result) => {
      if (result.ok) { setSparked(true); setTimeout(() => setSparked(false), 900); notify('success', t('broker.connection.testOk')) }
      else setTestError(reasonWords(result.message, result.code))
      setTesting(false)
      props.reload()
    })
  }
  const escape = (event: KeyboardEvent<HTMLFormElement>): void => { if (event.key === 'Escape') { event.preventDefault(); close() } }
  const copy = (what: string): string => t('broker.connection.copy', { what })
  return (
    <Sheet label={t('broker.connection.where')} testId="broker-connection-card">
      <SheetHead icon={<Cable />} tone="neutral" title={t('broker.connection.where')}>
        {!props.locked && !editing && (
          <>
            <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press relative gap-1.5')} disabled={testing} onClick={test} data-testid="broker-connection-test">
              {testing && <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-round border-2 border-current border-r-transparent motion-reduce:animate-none" />}
              {testing ? t('broker.connection.testing') : t('broker.connection.test')}
              {sparked && <Sparkle aria-hidden="true" className="pg-ly-spark pointer-events-none absolute -right-2 -top-2.5 h-[18px] w-[18px] fill-current text-[var(--pg-ly-gold)]" />}
            </button>
            <button ref={editButton} type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={open} data-testid="broker-connection-edit">{t('broker.connection.edit')}</button>
          </>
        )}
      </SheetHead>
      <div className="border-t border-[var(--pg-ly-line-soft)] px-4 pb-3 pt-2">
        {editing ? (
          <form className="pg-ly-open flex flex-col gap-3 py-1.5" onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escape} data-testid="broker-connection-edit-form">
            <ConnectionFormFields fields={fields} onChange={setFields} place={place} onPlace={setPlace} touched={touched} />
            {update.error !== null && <FormMessage error>{reasonWords(update.error, typeof update.details?.code === 'string' ? update.details.code : null)}</FormMessage>}
            {placeError !== null && <FormMessage error>{placeError}</FormMessage>}
            <div className="flex items-center justify-end gap-2 border-t border-dashed border-border pt-2.5">
              <button type="button" className={ROW_BUTTON} onClick={close}>{t('common.cancel')}</button>
              <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={update.busy} data-testid="broker-connection-save">{t('broker.connection.save')}</button>
            </div>
          </form>
        ) : (
          <>
            {testError !== null && <p role="status" className="py-1 text-xs text-destructive" data-testid="broker-connection-test-error">{testError}</p>}
            <Field wide label={t('broker.connection.name')} value={connection.name} empty={t('broker.connection.notSet')} copyLabel={copy(t('broker.connection.name'))} testId="broker-connection-shown-name" />
            <Field wide label={t('broker.connection.serviceUrl')} value={connection.service_url} empty={t('broker.connection.notSet')} link copyLabel={copy(t('broker.connection.serviceUrl'))} testId="broker-connection-shown-service" />
            <Field wide label={t('broker.connection.adminLabel')} value={connection.admin_url} empty={t('broker.connection.notSet')} link copyLabel={copy(t('broker.connection.adminLabel'))} testId="broker-connection-shown-admin" />
            <Field wide label={t('broker.connection.placeLabel')} value={props.place === '' ? null : placeName(placeOfValue(props.place)!)} empty={t('broker.connection.notBound')} copyLabel={copy(t('broker.connection.placeLabel'))} testId="broker-connection-shown-place" />
          </>
        )}
      </div>
    </Sheet>
  )
}

const UNREADABLE = Symbol('unreadable')

/** One token: shown in full as it is stored, with the one way to change it. Typed and shown as text, never as dots. */
function TokenRow(props: {
  connection: BrokerConnection
  purpose: BrokerTokenPurpose
  label: string
  help: string
  version: number
  locked: boolean
  onSet(): void
}): ReactElement {
  const { connection, label, purpose, version } = props
  /** undefined: being read; null: none stored. */
  const [stored, setStored] = useState<string | null | typeof UNREADABLE | undefined>(undefined)
  const [tick, setTick] = useState(0)
  useEffect(() => {
    if (version === 0) { setStored(null); return }
    let live = true
    void brokerApi.tokenValue({}, connection.id, purpose).then((result) => { if (live) setStored(result.ok && result.data !== null ? result.data : UNREADABLE) })
    return () => { live = false }
  }, [connection.id, purpose, version, tick])
  const value = typeof stored === 'string' ? stored : null
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const typed = draft.trim()
  const set = useAction(() => brokerApi.setToken({}, connection.id, purpose, typed), {
    success: () => t('broker.token.saved', { purpose: label }),
    onDone: () => { setEditing(false); setDraft(''); props.onSet() },
  })
  const open = (): void => { setDraft(value ?? ''); setEditing(true) }
  return (
    <div className="border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5" data-testid={`broker-token-${purpose}`}>
      {editing ? (
        <form className="pg-ly-open flex flex-col gap-2" onSubmit={(event) => { event.preventDefault(); void set.run() }}
          onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setEditing(false) } }} data-testid={`broker-token-${purpose}-form`}>
          <FormRow label={label} hint={props.help}>
            {/* Shown as typed: a stored token is shown in full on this page. */}
            <textarea className={TOKEN_BOX} rows={3} autoFocus aria-label={t('broker.token.newValue', { purpose: label })} value={draft}
              onChange={(event) => setDraft(tokenTyped(event.target.value))} onKeyDown={submitOnEnter} autoComplete="off" spellCheck={false} />
          </FormRow>
          {set.error !== null && <FormMessage error>{reasonWords(set.error, typeof set.details?.code === 'string' ? set.details.code : null)}</FormMessage>}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className={ROW_BUTTON} onClick={() => setEditing(false)}>{t('common.cancel')}</button>
            <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={set.busy || typed === '' || typed === value}>{t('broker.connection.save')}</button>
          </div>
        </form>
      ) : (
        <>
          <Field wide label={label} value={value} copyLabel={t('broker.connection.copy', { what: label })} testId={`broker-token-${purpose}-value`}
            empty={stored === undefined ? '…' : stored === UNREADABLE ? t('broker.token.unreadable') : t('broker.token.notSet')}>
            {version > 0 && <Tag>{t('broker.token.setVersion', { version })}</Tag>}
            {stored === UNREADABLE && <button type="button" className={ROW_BUTTON} onClick={() => setTick((now) => now + 1)}>{t('common.retry')}</button>}
            {/* Not before what is stored has been read: the form opens on the token as it is. */}
            {!props.locked && <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={stored === undefined} onClick={open}>{version > 0 ? t('broker.token.replace') : t('broker.token.set')}</button>}
          </Field>
          <p className="pl-[128px] text-xs leading-[1.45] text-muted-foreground max-md:pl-0">{props.help}</p>
        </>
      )}
    </div>
  )
}
