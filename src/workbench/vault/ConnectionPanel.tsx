// One system's connection (Vault or Argo CD of a site × environment, or the one Jenkins): its address, user name and
// token or password shown in full, its last known state, and an edit-in-place form. The same panel is used by
// Settings › 连接与凭据 and by the Vault module where a system is not set up yet, so it can be set up right there.
// Values are stored by Rust (`secret_store`) and shown as stored: the owner's decision of 2026-11-24. No AI tool
// returns one.
import { useEffect, useRef, useState, type KeyboardEvent, type ReactElement, type RefObject } from 'react'
import { ChartLine, Landmark, Plus, Rocket, ScrollText, Sparkle, Wrench } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, Field, INPUT, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, Segmented, StatusPill, TEXT_BUTTON, Tile, notify, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import type { EndpointStatus } from '../sites/sitesApi'
import { useEntrance, useLeave, useSettle } from './motion'
import { checkSystem, clearCredential, errorCode, errorText, setCredential, type CredentialStatus, type OpsSystem, type Place, type SecretKind } from './opsApi'
import { o, type OpsKey } from './ops.strings'

const PLAIN_HTTP = /^http:\/\//i
/** Product names: the same in every language. */
export const SYSTEM_NAME: Record<OpsSystem, string> = { vault: 'Vault', argocd: 'Argo CD', jenkins: 'Jenkins', grafana: 'Grafana', sls: 'SLS' } // i18n-ignore: product names
const SYSTEM_ICON: Record<OpsSystem, ReactElement> = { vault: <Landmark />, argocd: <Rocket />, jenkins: <Wrench />, grafana: <ChartLine />, sls: <ScrollText /> }
export const systemIcon = (system: OpsSystem): ReactElement => SYSTEM_ICON[system]
/** Each system keeps one colour wherever it is drawn, so a glance tells them apart. */
export const SYSTEM_TONE: Record<OpsSystem, LayerTone> = { vault: 'accent', argocd: 'violet', jenkins: 'info', grafana: 'warn', sls: 'ok' }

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
  if (!held.set) return { kind: 'missing', tone: 'warn', word: o(system === 'vault' || system === 'grafana' ? 'creds.cell_no_token' : 'creds.cell_no_account') }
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
  // A form that closes hands focus back to the panel's button. After a save or a clear that button may be swapped
  // by what is read next (修改 ↔ 加…): focus follows it through that one read, then is the owner's again.
  const refocus = useRef<false | 'now' | 'after-read'>(false)
  const heldSeen = useRef(held)
  useEffect(() => {
    if (refocus.current && !editing) {
      if (document.activeElement !== editButton.current) editButton.current?.focus()
      if (refocus.current === 'now' || heldSeen.current !== held) refocus.current = false
    }
    heldSeen.current = held
  })
  const open = (): void => {
    setDraft({ url: url ?? '', username: stored?.username ?? '', secret: stored?.secret ?? '', kind: stored?.kind ?? 'token' })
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

  const latest = checked && (!props.status || checked.checkedAt >= props.status.checkedAt) ? checked : props.status
  const state = panelState(system, url, held, latest)
  const name = SYSTEM_NAME[system]
  const secretLabel = system === 'vault' || (system === 'grafana' && kind === 'token') ? o('creds.token') : system === 'jenkins' && kind === 'token' ? o('creds.kind_token') : o('creds.password')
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
      props.onChanged()
      // An emptied token or password means "remove it": asked first, like 清除.
      if (secret === '' && stored) { setClearing(true); return }
      notify('success', o('creds.saved'))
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

  // Nothing here yet: one dashed button that opens the form.
  if (state.kind === 'none' && !editing) {
    return (
      <button ref={editButton} type="button" onClick={open} disabled={held === undefined} data-testid={`${props.testId}-add`}
        className={cn('flex items-center justify-center gap-2 rounded-control border border-dashed border-border text-sm text-muted-foreground transition-colors hover:bg-[var(--pg-ly-well)] hover:text-foreground disabled:opacity-60', props.bare ? 'm-4 min-h-[92px] w-[calc(100%-2rem)]' : 'h-full min-h-[44px] w-full')}>
        <Plus className="h-4 w-4" aria-hidden="true" />{o('creds.add_system', { system: name })}
      </button>
    )
  }

  const frame = props.bare ? ''
    : cn('h-full min-w-0 rounded-control border px-2.5 pb-1.5 pt-2 transition-colors',
      editing ? 'border-primary/50 bg-[var(--pg-ly-accent-soft)]/40' : state.tone === 'bad' ? 'border-destructive/30 bg-[var(--pg-ly-bad-soft)]/50' : state.tone === 'warn' ? 'border-[var(--pg-ly-warn-ink)]/30 bg-[var(--pg-ly-warn-soft)]/50' : 'border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)]')
  return (
    <div className={frame} data-testid={props.testId} data-state={state.kind} onBlur={(event) => { if (event.relatedTarget) refocus.current = false }}>
      <div className={cn('flex flex-wrap items-center', props.bare ? 'min-h-[56px] gap-x-[11px] gap-y-2 px-4 py-3' : 'mb-0.5 min-h-[28px] gap-2')}>
        <Tile icon={SYSTEM_ICON[system]} tone={SYSTEM_TONE[system]} size={props.bare ? 'md' : 'sm'} className={cn(!props.bare && 'bg-card', saveLook === 'pg-done' && 'pg-done')} />
        <div className="min-w-0">
          <b className={props.bare ? 'block text-[14.5px] font-semibold leading-5' : 'text-sm'}>{name}</b>
          {props.sub !== undefined && <div className="mt-px text-xs text-muted-foreground">{props.sub}</div>}
        </div>
        {!props.bare && <StatusPill tone={state.tone} live={state.kind === 'ok'} dot={state.kind !== 'ok'} testId={`${props.testId}-state`}>{state.word}</StatusPill>}
        <span className="flex-1" />
        {props.bare && <StatusPill tone={state.tone} live={state.kind === 'ok'} dot={state.kind !== 'ok'} testId={`${props.testId}-state`}>{state.word}</StatusPill>}
        {/* Not before what is stored has been read: a form opened empty would read as "remove the credential". */}
        {!editing && <PanelActions testing={checking} sparked={sparked} failed={testLook === 'pg-fail'} canTest={stored !== null && url !== null} canEdit={held !== undefined} onTest={test} onEdit={open} editRef={editButton} long={props.bare} />}
      </div>
      <div className={props.bare ? 'border-t border-[var(--pg-ly-line-soft)] px-4 pb-3 pt-2' : undefined}>
      {editing ? (
        <form className={cn('flex flex-col gap-2 py-1.5', formIn && openedHere && 'pg-ly-open')} onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escape} data-testid={`${props.testId}-form`}>
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">{o('creds.address')}
            <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} autoFocus spellCheck={false} autoComplete="off" value={draft.url} onChange={(event) => setDraft({ ...draft, url: event.target.value })} />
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
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">{secretLabel}
            <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} spellCheck={false} autoComplete="off" value={draft.secret} onChange={(event) => setDraft({ ...draft, secret: event.target.value })} />
          </label>
          {error !== null && <p role="alert" className="text-xs text-destructive" data-testid={`${props.testId}-error`}>{error}</p>}
          <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-2">
            {stored && <button type="button" className={ROW_DANGER_BUTTON} onClick={() => setClearing(true)}>{o('creds.clear_cred')}</button>}
            <span className="flex-1" />
            <button type="button" className={ROW_BUTTON} onClick={() => close()}>{o('common.cancel')}</button>
            <button type="submit" className={cn(ROW_PRIMARY_BUTTON, saveLook !== 'pg-done' && saveLook)} data-testid={`${props.testId}-save`} disabled={busy || (draft.secret.trim() !== '' && needsUser && draft.username.trim() === '')}>{o('creds.save')}</button>
          </div>
        </form>
      ) : (
        // After 保存 or 取消 the rows come back with the same swap the form arrived with (they hold no fixed popups).
        <div className={cn(formIn && 'pg-swap-in')}>
          {state.kind === 'orphan' && <p role="note" className="py-1 text-xs text-[var(--pg-ly-warn-ink)]" data-testid={`${props.testId}-orphan`}>{o('creds.orphan_warning')}</p>}
          {checkError !== null && <p role="status" className="py-1 text-xs text-destructive" data-testid={`${props.testId}-check`}>{checkError}</p>}
          <Field label={o('creds.address')} value={url} empty={o('creds.not_set')} link copyLabel={o('creds.copy', { what: o('creds.address') })} testId={`${props.testId}-address`} />
          {needsUser && <Field label={o('creds.username')} value={stored?.username} empty={o('creds.not_set')} copyLabel={o('creds.copy', { what: o('creds.username') })} testId={`${props.testId}-username`} />}
          <Field label={secretLabel} value={stored?.secret} empty={held === 'unknown' ? o('creds.read_failed') : o('creds.not_set')} copyLabel={o('creds.copy', { what: secretLabel })} testId={`${props.testId}-secret`} tall={!needsUser}>
            {held === 'unknown' && <button type="button" className={ROW_BUTTON} onClick={props.onChanged}>{o('common.retry')}</button>}
          </Field>
        </div>
      )}
      </div>
      {clearShown.shown && (
        <ConfirmDialog leaving={clearShown.leaving} title={o('creds.clear_title', { label: name })} onClose={() => setClearing(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setClearing(false)}>{o('common.cancel')}</button><button type="button" className={DANGER_BUTTON} onClick={clear} data-testid="creds-clear-confirm">{o('creds.clear_confirm')}</button></>}>
          <p>{o('creds.clear_warning', { label: name })}</p>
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
