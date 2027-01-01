// One system's connection (Vault or Argo CD of a site × environment, or the one Jenkins, Grafana or 平台): its address,
// user name and token or password shown in full, its last known state, and an edit-in-place form. The same panel is used by
// Settings › 连接与凭据 and by the Vault module where a system is not set up yet, so it can be set up right there.
// Values are stored by Rust (`secret_store`) and shown as stored: the owner's decision of 2026-11-24. No AI tool
// returns one.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode, type RefObject } from 'react'
import { ChartLine, Globe, Landmark, Plus, Rocket, ScrollText, Sparkle, TriangleAlert, Wrench } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, Field, INPUT, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, Segmented, StatusPill, TEXT_BUTTON, Tile, notify, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import type { EndpointStatus } from '../sites/sitesApi'
import { useEntrance, useLeave, useSettle } from './motion'
import { checkSystem, clearCredential, errorCode, errorText, setCredential, type CredentialStatus, type OpsSystem, type Place, type SecretKind } from './opsApi'
import { o, type OpsKey } from './ops.strings'

const PLAIN_HTTP = /^http:\/\//i
/** Product names: the same in every language. */
export const SYSTEM_NAME: Record<Exclude<OpsSystem, 'platform'>, string> = { vault: 'Vault', argocd: 'Argo CD', jenkins: 'Jenkins', grafana: 'Grafana', sls: 'SLS' } // i18n-ignore: product names
/** A system's name in the page's language: 平台 is a word, the others are product names. */
export const systemName = (system: OpsSystem): string => (system === 'platform' ? o('creds.plat_name') : SYSTEM_NAME[system])
const SYSTEM_ICON: Record<OpsSystem, ReactElement> = { vault: <Landmark />, argocd: <Rocket />, jenkins: <Wrench />, grafana: <ChartLine />, sls: <ScrollText />, platform: <Globe /> }
export const systemIcon = (system: OpsSystem): ReactElement => SYSTEM_ICON[system]
/** A system's mark: grey for every one (RULES.md: colour only says a state or an environment), its icon tells them apart. */
export const SYSTEM_TONE: Record<OpsSystem, LayerTone> = { vault: 'neutral', argocd: 'neutral', jenkins: 'neutral', grafana: 'neutral', sls: 'neutral', platform: 'neutral' }

/** A stored credential, 'unknown' when the store would not say, undefined while it is being read. */
export type Held = CredentialStatus | 'unknown' | undefined

export type PanelKind = 'none' | 'orphan' | 'missing' | 'unknown' | 'loading' | 'ok' | 'problem' | 'saved'
export interface PanelState { kind: PanelKind; tone: LayerTone; word: string }

const PROBLEM_WORDS: Record<string, OpsKey> = { credentials_rejected: 'creds.cell_rejected', unreachable: 'creds.cell_unreachable', sase_off: 'creds.cell_sase' }

/** What a connection says in a few words, from its address, what is stored for it, and the last check. */
export function panelState(system: OpsSystem, url: string | null, held: Held, status: EndpointStatus | null): PanelState {
  const set = held !== undefined && held !== 'unknown' && held.set
  if (url === null) return set ? { kind: 'orphan', tone: 'warn', word: o('creds.cell_orphan') } : { kind: 'none', tone: 'neutral', word: o('creds.cell_none') }
  if (held === undefined) return { kind: 'loading', tone: 'neutral', word: '…' }
  if (held === 'unknown') return { kind: 'unknown', tone: 'bad', word: o('creds.cell_unknown') }
  if (!held.set) return { kind: 'missing', tone: 'warn', word: o(system === 'vault' || system === 'grafana' || system === 'platform' ? 'creds.cell_no_token' : 'creds.cell_no_account') }
  if (status?.status === 'ok') return { kind: 'ok', tone: 'ok', word: o('creds.cell_ok') }
  if (status) return { kind: 'problem', tone: 'bad', word: o(PROBLEM_WORDS[status.status] ?? 'creds.cell_error') }
  return { kind: 'saved', tone: 'neutral', word: o('creds.cell_saved') }
}

/** A state that wants the owner's attention. */
export const needsAttention = (state: PanelState): boolean => state.kind === 'orphan' || state.kind === 'missing' || state.kind === 'unknown' || state.kind === 'problem'

interface Draft { url: string; username: string; secret: string; kind: SecretKind }

export interface ConnectionPanelProps {
  system: OpsSystem
  /** null: Jenkins or Grafana, the one for every site. */
  place: Place | null
  url: string | null
  status: EndpointStatus | null
  held: Held
  /** Saves the address (null removes it). Saving it unchanged confirms it: the credential follows it. */
  onSaveAddress(next: string | null): Promise<unknown>
  /** Something was saved, cleared or checked: read it again. */
  onChanged(): void
  /** A check made here, or none any more (the credential changed). Jenkins' last check is kept nowhere else. */
  onChecked?(status: EndpointStatus | null): void
  /** Opens as a form (a link that names this connection, or a place that asks for it to be set up). */
  startEditing?: boolean
  /** In a card of its own (Jenkins): no frame around the panel, and its head is the card's head. */
  bare?: boolean
  /** One line under the name (in a card of its own). */
  sub?: string
  /** Nothing saved yet: what is shown instead of the dashed add button (`open` opens the form; `ref` goes on what
   *  calls it, so a form closed with nothing saved hands focus back to it). */
  empty?(open: () => void, ref: RefObject<HTMLButtonElement | null>): ReactNode
  /** Said instead of the state's own word (the 平台令牌 running out; 直连已连接 where the platform's part stopped). */
  pill?: { tone: LayerTone; word: string; icon?: ReactNode; live?: boolean }
  /** A button beside 修改 that opens the form with the focus in an empty 新令牌 field (换令牌): a paste is the new token
   *  alone, never added to the old one. */
  renew?: string
  /** Asked from elsewhere (the token strip's 换令牌, from any page): each new number opens the form once what is stored is
   *  known, in the 新令牌 field when a token is stored. */
  renewAsked?: number
  /** That ask was handled: the form opened, or was open already and is left as it is (what is half typed stays). Said
   *  back so the page lets the ask go, and a panel drawn again later does not open by itself. */
  onRenewed?(): void
  /** The form opened or closed (the token strip steps aside while the 平台 form is open). */
  onEditing?(editing: boolean): void
  /** After a save went through and before it is said: reads what follows from it; its sentence replaces 「已保存」. */
  onSaved?(): Promise<string>
  /** Shown under the stored values (what Penguin read with them). */
  children?: ReactNode
  /** A place's Vault or Argo CD that can go through the platform: the row that says and chooses how (PlatformRoute's
   *  RouteRow), under the stored values. With no direct connection it is the panel: the row, 「未添加直连」 and the
   *  button that adds one (`through`: the system goes through the platform there, said in the head; `stopped`: what
   *  stopped it, said there instead). */
  route?: { row: ReactNode; through: boolean; stopped?: string }
  testId: string
}

export function ConnectionPanel(props: ConnectionPanelProps): ReactElement {
  const { system, place, url, held } = props
  const stored = held !== undefined && held !== 'unknown' && held.set ? held : null
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>({ url: '', username: '', secret: '', kind: 'token' })
  // Jenkins and Grafana take an API token or a password; the kind shown is the form's while it is open.
  const hasKind = system === 'jenkins' || system === 'grafana'
  const kind = editing ? draft.kind : stored?.kind ?? 'token'
  // Vault takes a token alone, Grafana a token alone or an account; Argo CD and Jenkins an account.
  const needsUser = system === 'argocd' || system === 'jenkins' || (system === 'grafana' && kind === 'password')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  /** The last check made here: Jenkins has no stored one. The newer of this and the stored one is shown. */
  const [checked, setCheckedHere] = useState<EndpointStatus | null>(null)
  const setChecked = (next: EndpointStatus | null): void => { setCheckedHere(next); props.onChecked?.(next) }
  const [checkError, setCheckError] = useState<string | null>(null)
  const [sparked, setSparked] = useState(false)
  // Save carries a moving light while it runs and shakes when it did not go through; once through, the system's mark
  // settles. A test that did not pass shakes its button (one that passed already sparkles).
  const saveLook = useSettle(busy, error !== null)
  const [testFailed, setTestFailed] = useState(false)
  const testLook = useSettle(checking, testFailed)
  const [clearing, setClearing] = useState(false)
  // The confirmation fades out when it closes.
  const clearShown = useLeave(clearing)
  // A form opened by 修改 drops open; one the page asked for is there with the page (the page's swap is its arrival).
  const [openedHere, setOpenedHere] = useState(false)
  const formIn = useEntrance(editing)
  const editButton = useRef<HTMLButtonElement>(null)
  const renewButton = useRef<HTMLButtonElement>(null)
  // The field the form opens in: the address, or the secret when it was opened to replace that (换令牌).
  const [secretFirst, setSecretFirst] = useState(false)
  // A form that closes hands focus back to the panel's button. After a save or a clear that button may be swapped
  // by what is read next (修改 ↔ 加…): focus follows it through that one read, then is the owner's again.
  const refocus = useRef<false | 'now' | 'after-read'>(false)
  const heldSeen = useRef(held)
  useEffect(() => {
    if (refocus.current && !editing) {
      // Back to the button that opened the form; 换令牌 is gone once the new token is read, and 修改 takes it.
      const back = (secretFirst && renewButton.current) || editButton.current
      if (document.activeElement !== back) back?.focus()
      if (refocus.current === 'now' || heldSeen.current !== held) refocus.current = false
    }
    heldSeen.current = held
  })
  const open = (secret = false): void => {
    setDraft({ url: url ?? '', username: stored?.username ?? '', secret: secret ? '' : stored?.secret ?? '', kind: stored?.kind ?? 'token' })
    setSecretFirst(secret)
    setError(null)
    setEditing(true)
    setOpenedHere(true)
  }
  // A form asked for from outside opens once what is stored is known: opened empty, saving it would remove the address.
  const primed = useRef(false)
  useEffect(() => {
    if (!props.startEditing || primed.current || held === undefined) return
    primed.current = true
    open()
    setOpenedHere(false)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.startEditing, held])
  const known = held !== undefined
  useEffect(() => {
    if (!props.renewAsked || !known) return
    if (!editing) open(stored !== null)
    props.onRenewed?.()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.renewAsked, known])
  const { onEditing } = props
  useEffect(() => {
    if (!editing || !onEditing) return
    onEditing(true)
    return () => onEditing(false)
  }, [editing, onEditing])

  const latest = checked && (!props.status || checked.checkedAt >= props.status.checkedAt) ? checked : props.status
  const state = panelState(system, url, held, latest)
  const name = systemName(system)
  const secretLabel = system === 'platform' ? o('creds.plat_token') : system === 'vault' || (system === 'grafana' && kind === 'token') ? o('creds.token') : system === 'jenkins' && kind === 'token' ? o('creds.kind_token') : o('creds.password')
  const close = (focus: 'now' | 'after-read' = 'now'): void => { refocus.current = focus; setEditing(false); setError(null) }
  const escape = (event: KeyboardEvent<HTMLFormElement>): void => { if (event.key === 'Escape') { event.preventDefault(); close() } }

  const save = async (): Promise<void> => {
    const next = draft.url.trim() === '' ? null : draft.url.trim()
    const secret = draft.secret.trim()
    const username = needsUser ? draft.username.trim() : null
    setBusy(true)
    setError(null)
    try {
      // The address first, even unchanged: saving it is the owner confirming it, and the credential follows it.
      await props.onSaveAddress(next)
      const changed = secret !== (stored?.secret ?? '') || (needsUser && username !== (stored?.username ?? '')) || (hasKind && draft.kind !== (stored?.kind ?? 'token'))
      if (secret !== '' && changed) await setCredential(system, place, username, secret, system === 'argocd' ? 'password' : hasKind ? draft.kind : 'token', next)
      setChecked(null); setCheckError(null)
      // An emptied token or password means "remove it": asked first, like 清除.
      if (secret === '' && stored) { props.onChanged(); setClearing(true); return }
      // Read before the page is: what it then reads again already holds what followed from the save.
      const said = props.onSaved ? await props.onSaved() : o('creds.saved')
      props.onChanged()
      notify('success', said)
      close('after-read')
    } catch (failure) {
      setError(errorText(failure))
      // The address moved while the form was open (the AI can move it): read again, for the owner to see.
      if (errorCode(failure) === 'ADDRESS_CHANGED') props.onChanged()
    } finally {
      setBusy(false)
    }
  }
  const clear = (): void => {
    setClearing(false)
    clearCredential(system, place)
      .then(() => { setChecked(null); setCheckError(null); notify('success', o('creds.cleared')); props.onChanged(); close('after-read') })
      .catch((failure) => notify('error', errorText(failure)))
  }
  const test = (): void => {
    setChecking(true)
    setCheckError(null)
    setTestFailed(false)
    checkSystem(system, place)
      .then((result) => {
        setChecked({ status: result.status, checkedAt: Date.now() } as EndpointStatus)
        if (result.status === 'ok') { setSparked(true); setTimeout(() => setSparked(false), 900); notify('success', o('creds.test_ok')) }
        else { setTestFailed(true); setCheckError(result.error ? errorText(result.error) : null) }
        props.onChanged()
      })
      .catch((failure) => { setTestFailed(true); setCheckError(errorText(failure)) })
      .finally(() => setChecking(false))
  }

  // Nothing here yet: one dashed button that opens the form, or what the card draws for it.
  if (state.kind === 'none' && !editing) {
    if (props.empty) return <>{props.empty(() => open(), editButton)}</>
    // No direct connection, and the platform reaches it: said as it is, with the way to add one.
    if (props.route) {
      return (
        <div className="flex h-full min-w-0 flex-col rounded-control border border-[var(--pg-ly-line)] px-2.5 pb-1.5 pt-2" data-testid={props.testId} data-state="none">
          <div className="flex min-h-[28px] flex-wrap items-center gap-2">
            <Tile icon={SYSTEM_ICON[system]} tone={SYSTEM_TONE[system]} size="sm" className="bg-card" />
            <b className="text-sm">{name}</b>
            {props.route.stopped !== undefined
              ? <StatusPill tone="bad" icon={<TriangleAlert />} testId={`${props.testId}-state`}>{props.route.stopped}</StatusPill>
              : props.route.through && <StatusPill tone="info" icon={SYSTEM_ICON.platform} testId={`${props.testId}-state`}>{o('creds.route_platform')}</StatusPill>}
          </div>
          {props.route.row}
          <div className="mt-auto flex items-center gap-2 pt-1.5 text-xs text-muted-foreground">
            <span className="flex-1" data-testid={`${props.testId}-no-direct`}>{o('creds.no_direct')}</span>
            {/* Not before what is stored has been read: a form opened empty would read as "remove the credential". */}
            {held !== undefined && <button ref={editButton} type="button" className={cn(ROW_BUTTON, 'pg-ly-press gap-1.5')} onClick={() => open()} data-testid={`${props.testId}-add`}><Plus className="h-3.5 w-3.5" aria-hidden="true" />{o('creds.add_system', { system: name })}</button>}
          </div>
        </div>
      )
    }
    return (
      <button ref={editButton} type="button" onClick={() => open()} disabled={held === undefined} data-testid={`${props.testId}-add`}
        className={cn('flex items-center justify-center gap-2 rounded-control border border-dashed border-border text-sm text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-60', props.bare ? 'm-4 min-h-[92px] w-[calc(100%-2rem)]' : 'h-full min-h-[44px] w-full')}>
        <Plus className="h-4 w-4" aria-hidden="true" />{o('creds.add_system', { system: name })}
      </button>
    )
  }

  const pill = props.pill
    ? <StatusPill tone={props.pill.tone} icon={props.pill.icon} live={props.pill.live} dot={props.pill.icon === undefined} testId={`${props.testId}-state`}>{props.pill.word}</StatusPill>
    : <StatusPill tone={state.tone} live={state.kind === 'ok'} dot={state.kind !== 'ok'} testId={`${props.testId}-state`}>{state.word}</StatusPill>
  const frame = props.bare ? ''
    : cn('h-full min-w-0 rounded-control border px-2.5 pb-1.5 pt-2 transition-colors',
      editing ? 'border-[var(--pg-ink-3)]' : state.tone === 'bad' ? 'border-destructive/30 bg-[var(--pg-ly-bad-soft)]/50' : state.tone === 'warn' ? 'border-[var(--pg-ly-warn-ink)]/30 bg-[var(--pg-ly-warn-soft)]/50' : 'border-[var(--pg-ly-line)]')
  return (
    <div className={frame} data-testid={props.testId} data-state={state.kind} onBlur={(event) => { if (event.relatedTarget) refocus.current = false }}>
      <div className={cn('flex flex-wrap items-center', props.bare ? 'min-h-[56px] gap-x-[11px] gap-y-2 px-4 py-3' : 'mb-0.5 min-h-[28px] gap-2')}>
        <Tile icon={SYSTEM_ICON[system]} tone={SYSTEM_TONE[system]} size={props.bare ? 'md' : 'sm'} className={cn(!props.bare && 'bg-card', saveLook === 'pg-done' && 'pg-done')} />
        <div className="min-w-0">
          <b className={props.bare ? 'block text-[14.5px] font-semibold leading-5' : 'text-sm'}>{name}</b>
          {props.sub !== undefined && <div className="mt-px text-xs text-muted-foreground">{props.sub}</div>}
        </div>
        {!props.bare && pill}
        <span className="flex-1" />
        {props.bare && pill}
        {!editing && props.renew !== undefined && stored && (
          <button ref={renewButton} type="button" className={cn(ROW_PRIMARY_BUTTON, 'pg-ly-press')} onClick={() => open(true)} data-testid={`${props.testId}-renew`}>{props.renew}</button>
        )}
        {/* Not before what is stored has been read: a form opened empty would read as "remove the credential". */}
        {!editing && <PanelActions testing={checking} sparked={sparked} failed={testLook === 'pg-fail'} canTest={stored !== null && url !== null} canEdit={held !== undefined} onTest={test} onEdit={() => open()} editRef={editButton} long={props.bare} />}
      </div>
      <div className={props.bare ? 'border-t border-[var(--pg-ly-line-soft)] px-4 pb-3 pt-2' : undefined}>
      {editing ? (
        <form className={cn('flex flex-col gap-2 py-1.5', formIn && openedHere && 'pg-ly-open')} onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escape} data-testid={`${props.testId}-form`}>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">{o('creds.address')}
            <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} autoFocus={!secretFirst} spellCheck={false} autoComplete="off" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
          </label>
          {PLAIN_HTTP.test(draft.url.trim()) && <span className="text-xs text-[var(--pg-ly-warn-ink)]">{o('creds.plain_http')}</span>}
          <div className="flex flex-wrap items-end gap-2">
            {needsUser && (
              <label className="flex min-w-[130px] flex-1 flex-col gap-1 text-xs text-muted-foreground">{o('creds.username')}
                <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} spellCheck={false} autoComplete="off" value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} />
              </label>
            )}
            {hasKind && (
              <Segmented label={o('creds.kind')} value={draft.kind} onChange={(kind) => setDraft({ ...draft, kind })}
                options={[{ value: 'token', label: o('creds.kind_token') }, { value: 'password', label: o('creds.kind_password') }]} />
            )}
          </div>
          {/* Shown as typed: stored values are shown in full on this page. */}
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">{secretFirst ? o('creds.new_token') : secretLabel}
            <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} autoFocus={secretFirst} spellCheck={false} autoComplete="off" value={draft.secret} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} />
          </label>
          {error !== null && <p role="alert" className="text-xs text-destructive" data-testid={`${props.testId}-error`}>{error}</p>}
          <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-2">
            {stored && <button type="button" className={ROW_DANGER_BUTTON} onClick={() => setClearing(true)}>{o('creds.clear_cred')}</button>}
            <span className="flex-1" />
            <button type="button" className={ROW_BUTTON} onClick={() => close()}>{o('common.cancel')}</button>
            <button type="submit" className={cn(ROW_PRIMARY_BUTTON, saveLook !== 'pg-done' && saveLook)} data-testid={`${props.testId}-save`} disabled={busy || (secretFirst && draft.secret.trim() === '') || (draft.secret.trim() !== '' && needsUser && draft.username.trim() === '')}>{o('creds.save')}</button>
          </div>
        </form>
      ) : (
        // After 保存 or 取消 the rows come back with the same swap the form arrived with (they hold no fixed popups).
        <div className={cn(formIn && 'pg-swap-in')}>
          {state.kind === 'orphan' && <p role="note" className="py-1 text-xs text-[var(--pg-ly-warn-ink)]" data-testid={`${props.testId}-orphan`}>{o('creds.orphan_warning')}</p>}
          {checkError !== null && <p role="status" className="py-1 text-xs text-destructive" data-testid={`${props.testId}-check`}>{checkError}</p>}
          <Field label={o('creds.address')} value={url} empty={o('creds.not_set')} link copyLabel={o('creds.copy', { what: o('creds.address') })} testId={`${props.testId}-address`} />
          {needsUser && <Field label={o('creds.username')} value={stored?.username} empty={o('creds.not_set')} copyLabel={o('creds.copy', { what: o('creds.username') })} testId={`${props.testId}-username`} />}
          <Field label={secretLabel} value={stored?.secret} empty={held === 'unknown' ? o('creds.read_failed') : o('creds.not_set')} copyLabel={o('creds.copy', { what: secretLabel })} testId={`${props.testId}-secret`} tall={!needsUser && !props.bare}>
            {held === 'unknown' && <button type="button" className={ROW_BUTTON} onClick={props.onChanged}>{o('common.retry')}</button>}
          </Field>
          {props.children}
          {props.route?.row}
        </div>
      )}
      </div>
      {clearShown.shown && (
        <ConfirmDialog leaving={clearShown.leaving} title={o('creds.clear_title', { label: name })} onClose={() => setClearing(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setClearing(false)}>{o('common.cancel')}</button><button type="button" className={DANGER_BUTTON} onClick={clear} data-testid="creds-clear-confirm">{o('creds.clear_confirm')}</button></>}>
          <p>{o('creds.clear_warning', { label: name })}</p>
          {/* With the platform's go every place's link to it and way through it (Rust takes them back to direct). */}
          {system === 'platform' && <p>{o('creds.plat_clear_links')}</p>}
        </ConfirmDialog>
      )}
    </div>
  )
}

function PanelActions(props: { testing: boolean; sparked: boolean; /** The test just did not pass: its button shakes. */ failed?: boolean; canTest: boolean; canEdit: boolean; onTest(): void; onEdit(): void; editRef: RefObject<HTMLButtonElement | null>; long?: boolean }): ReactElement {
  return (
    <>
      {props.canTest && (
        <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press relative gap-1.5', props.failed && 'pg-fail')} disabled={props.testing} onClick={props.onTest}>
          {props.testing && <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-round border-2 border-current border-r-transparent motion-reduce:animate-none" />}
          {props.testing ? o('creds.testing') : props.long ? o('creds.test') : o('creds.test_short')}
          {props.sparked && <Sparkle aria-hidden="true" className="pg-ly-spark pointer-events-none absolute -right-2 -top-2.5 h-[18px] w-[18px] fill-current text-[var(--pg-ly-gold)]" />}
        </button>
      )}
      <button ref={props.editRef} type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} disabled={!props.canEdit} onClick={props.onEdit}>{o('creds.edit')}</button>
    </>
  )
}
