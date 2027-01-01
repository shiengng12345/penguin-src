// SLS's connection, one for every site, as the owner's mock draws it (docs/upgrade/sls-connection-mock-2026-11-30.html):
// a moving scene (Penguin → company IDaaS → Alibaba Cloud logs) with whether it is connected, the two ways as tiles
// (IDaaS, the default and recommended one; AccessKey, the backup), the way's own card, and the log address. IDaaS: who
// signed in, the role, the temporary credentials' minutes. AccessKey: the ID and secret (or「用本机 SLS 的设置」fills them
// from this computer's other SLS tools); saving finds the region the key has projects in (a choice when there are
// several); the endpoint and an STS token wait under 更多. The same block in Settings › 连接与凭据 and in Ops › 日志. Rust
// keeps the values (the AccessKey bound to the endpoint saved with it); no AI tool returns one.
import { useEffect, useRef, useState, type ReactElement } from 'react'
import { Sparkle } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, Field, INPUT, PRIMARY_BUTTON, ROW_BUTTON, ROW_DANGER_BUTTON, ROW_PRIMARY_BUTTON, TEXT_BUTTON, notify } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import type { EndpointStatus } from '../../sites/sitesApi'
import { panelState, type Held } from '../ConnectionPanel'
import { useEntrance, useLeave, useSettle } from '../motion'
import { checkSystem, clearCredential, errorCode, errorText, setSlsCredential, setSlsSettings, slsLocalKey, slsRegionsFind, type SlsRegion, type SlsSettings } from '../opsApi'
import { tn } from '../../lib/i18n'
import { o } from '../ops.strings'
import { useArrive } from './slsParts'
import { SlsScene, IdaasArt, KeyArt } from './SlsScene'
import { useIdaasLogin } from '../../settings/IdaasLogin'
import { maskAccount, setSlsAuthMode, signOutIdaas, toMs, useIdaas, type SlsAuthMode } from '../../settings/idaasApi'

/** The address the AccessKey is bound to, as Rust derives it. */
export const slsAddress = (settings: SlsSettings | null | undefined): string | null => (settings ? `https://${settings.endpoint}` : null)

interface Draft { endpoint: string; id: string; secret: string; token: string }

export function SlsConnection(props: {
  settings: SlsSettings | null
  held: Held
  /** Saved settings (null: removed). */
  onSettings(next: SlsSettings | null): void
  /** Something was saved, cleared or tested: read it again. */
  onChanged(): void
  onChecked?(status: EndpointStatus | null): void
  startEditing?: boolean
  /** 「去查日志 →」: shown when connected and given. */
  onGoLogs?(): void
  testId: string
}): ReactElement {
  const { settings, held } = props
  const stored = held !== undefined && held !== 'unknown' && held.set ? held : null
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState<Draft>({ endpoint: '', id: '', secret: '', token: '' })
  const [more, setMore] = useState(false)
  // The owner typed an endpoint in this edit: it is used as typed, no region is looked for.
  const [endpointTyped, setEndpointTyped] = useState(false)
  // Several regions found: the owner picks one, then saves again.
  const [regions, setRegions] = useState<SlsRegion[] | null>(null)
  const [choice, setChoice] = useState<string | null>(null)
  const [finding, setFinding] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [checked, setCheckedHere] = useState<EndpointStatus | null>(null)
  const setChecked = (next: EndpointStatus | null): void => { setCheckedHere(next); props.onChecked?.(next) }
  const [checkError, setCheckError] = useState<string | null>(null)
  const [clearing, setClearing] = useState(false)
  // The confirmation fades out when it closes, as the other systems' does (ConnectionPanel). After 保存 or 取消 the rows
  // the form stood in for come back; they do not just appear.
  const clearShown = useLeave(clearing)
  const rowsBack = useEntrance(editing)
  // As the other systems' panel (ConnectionPanel): Save carries a moving light while it runs and shakes when it did not
  // go through; once saved, SLS's mark settles. A test that did not pass shakes its button; one that passed sparkles.
  const [saved, setSaved] = useState(false)
  const saveLook = useSettle(busy, error !== null)
  const [testFailed, setTestFailed] = useState(false)
  const [sparked, setSparked] = useState(false)
  const testLook = useSettle(checking, testFailed)
  // What a press brings (a note, a problem, the regions to pick from, the fields under 更多) arrives; it does not just appear.
  const noteArrive = useArrive(note)
  const errorArrive = useArrive(error)
  const checkArrive = useArrive(checkError)
  const regionsArrive = useArrive(regions)
  const moreArrive = useArrive(more)
  const findingArrive = useArrive(finding)
  const url = slsAddress(settings)
  const state = panelState('sls', url, held, checked)
  // 方式: IDaaS (the default, recommended way) or the AccessKey, kept as the backup. No IDaaS in this build: AccessKey only.
  const idaas = useIdaas()
  const viaIdaas = idaas?.slsAuthMode === 'idaas'
  const idaasReady = viaIdaas && idaas.signedIn && idaas.selectedRole !== undefined
  const { begin, changeRole, popups } = useIdaasLogin(props.onChanged)
  const [signingOut, setSigningOut] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!idaasReady) return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [idaasReady])
  // The log address edited in place (IDaaS: nothing is bound to it; the AccessKey's form edits it with the key).
  const [address, setAddress] = useState<string | null>(null)
  const pickMode = (mode: SlsAuthMode): void => {
    if (mode === idaas?.slsAuthMode) return
    if (mode === 'idaas') setEditing(false)
    setSlsAuthMode(mode).then(props.onChanged).catch((failure: unknown) => notify('error', errorText(failure)))
  }
  const signOut = (): void => { setSigningOut(false); signOutIdaas().then(props.onChanged).catch((failure: unknown) => notify('error', errorText(failure))) }
  const saveAddress = (): void => {
    const endpoint = (address ?? '').trim()
    if (endpoint === '') return
    const region = endpoint === settings?.endpoint ? settings?.region ?? null : /^([a-z0-9-]+)\.log\.aliyuncs\.com$/.exec(endpoint)?.[1] ?? null
    setSlsSettings({ endpoint, region, defaultProject: settings?.defaultProject ?? null })
      .then((next) => { props.onSettings(next); setAddress(null); props.onChanged(); notify('success', o('creds.saved')) })
      .catch((failure: unknown) => notify('error', errorText(failure)))
  }
  const connected = viaIdaas ? idaasReady && settings !== null : state.kind === 'ok' || state.kind === 'saved'
  const small = connected
    ? checked?.status === 'ok' ? o('sls.connect.checked', { time: new Date(checked.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }) : null
    : viaIdaas ? (idaas.signedIn ? null : o('sls.connect.sign_in_first')) : state.kind === 'loading' ? null : state.word
  const role = idaas?.selectedRole
  const stsMinutes = idaas?.stsExpiresAt ? Math.max(0, Math.ceil((toMs(idaas.stsExpiresAt) - now) / 60_000)) : null
  const open = (withMore = false): void => {
    setDraft({ endpoint: settings?.endpoint ?? '', id: stored?.username ?? '', secret: stored?.secret ?? '', token: stored?.securityToken ?? '' })
    setError(null); setNote(null); setMore(withMore); setEndpointTyped(false); setRegions(null); setChoice(null)
    setEditing(true)
  }
  const primed = useRef(false)
  useEffect(() => {
    if (!props.startEditing || primed.current || held === undefined) return
    primed.current = true
    open()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.startEditing, held])
  const set = (key: keyof Draft) => (value: string): void => {
    setDraft((current) => ({ ...current, [key]: value }))
    if (key === 'endpoint') setEndpointTyped(true)
    if (key !== 'endpoint') { setRegions(null); setChoice(null) }
  }
  const importLocal = (): void => {
    setError(null); setNote(null)
    slsLocalKey()
      .then((found) => {
        if (!found) { setNote(o('sls.conn.no_local')); return }
        setDraft((current) => ({ ...current, id: found.accessKeyId, secret: found.accessKeySecret }))
        setRegions(null); setChoice(null)
        setNote(o('sls.conn.imported', { from: found.from }))
      })
      .catch((failure) => setError(errorText(failure)))
  }
  /** The endpoint to save: typed, picked, the one saved when the key did not change, or found from the key. Null: the
   *  owner has a region to pick (or there is none). */
  const endpointFor = async (id: string, secret: string, token: string, changed: boolean): Promise<string | null> => {
    const typed = draft.endpoint.trim()
    if (endpointTyped || (!changed && typed !== '')) return typed
    if (choice) return choice
    if (secret === '') return typed
    setFinding(true)
    try {
      const found = await slsRegionsFind({ accessKeyId: id, accessKeySecret: secret, securityToken: token || null })
      if (found.length === 0) { setError(o('sls.conn.no_region_projects')); return null }
      const same = found.find((one) => one.endpoint === settings?.endpoint)
      if (same || found.length === 1) return (same ?? found[0]!).endpoint
      setRegions(found); setChoice(found[0]!.endpoint)
      return null
    } finally {
      setFinding(false)
    }
  }

  const save = async (): Promise<void> => {
    const id = draft.id.trim()
    const secret = draft.secret.trim()
    const token = draft.token.trim()
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const changed = id !== (stored?.username ?? '') || secret !== (stored?.secret ?? '') || token !== (stored?.securityToken ?? '')
      const endpoint = await endpointFor(id, secret, token, changed)
      if (endpoint === null) return
      const region = regions?.find((one) => one.endpoint === endpoint)?.region ?? (endpoint === settings?.endpoint ? settings?.region ?? null : /^([a-z0-9-]+)\.log\.aliyuncs\.com$/.exec(endpoint)?.[1] ?? null)
      // The settings first, even unchanged: saving them is the owner confirming the endpoint the AccessKey follows.
      const saved = await setSlsSettings(endpoint === '' ? null : { endpoint, region, defaultProject: settings?.defaultProject ?? null })
      props.onSettings(saved)
      setRegions(null); setChoice(null)
      if (secret !== '' && changed) await setSlsCredential(id, secret, token || null, saved?.endpoint ?? null)
      setChecked(null); setCheckError(null)
      props.onChanged()
      if (secret === '' && stored) { setClearing(true); return }
      notify('success', o('creds.saved'))
      setSaved(true)
      setEditing(false)
    } catch (failure) {
      setError(errorText(failure))
      if (errorCode(failure) === 'ADDRESS_CHANGED') props.onChanged()
    } finally {
      setBusy(false)
    }
  }
  const clear = (): void => {
    setClearing(false)
    clearCredential('sls', null)
      .then(() => { setChecked(null); setCheckError(null); notify('success', o('creds.cleared')); props.onChanged(); setEditing(false) })
      .catch((failure) => notify('error', errorText(failure)))
  }
  const test = (): void => {
    setChecking(true)
    setCheckError(null)
    setTestFailed(false)
    checkSystem('sls', null)
      .then((result) => {
        setChecked({ status: result.status, checkedAt: Date.now() } as EndpointStatus)
        if (result.status === 'ok') { setSparked(true); setTimeout(() => setSparked(false), 900); notify('success', o('creds.test_ok')) }
        else { setTestFailed(true); setCheckError(result.error ? errorText(result.error) : null) }
      })
      .catch((failure) => { setTestFailed(true); setCheckError(errorText(failure)) })
      .finally(() => setChecking(false))
  }
  const input = (label: string, key: keyof Draft, testId: string, focus = false): ReactElement => (
    <label className="flex min-w-0 flex-1 flex-col gap-1 text-xs text-muted-foreground">{label}
      <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} autoFocus={focus} spellCheck={false} autoComplete="off" value={draft[key]} onChange={(event) => set(key)(event.target.value)} data-testid={`${props.testId}-${testId}`} />
    </label>
  )

  const ghost = cn(TEXT_BUTTON, 'pg-slsc-lift h-9 border-transparent bg-transparent text-muted-foreground')
  const button = cn(TEXT_BUTTON, 'pg-slsc-lift h-9 bg-card')
  const primary = cn(PRIMARY_BUTTON, 'pg-slsc-lift pri h-9')

  return (
    <div data-testid={props.testId} data-state={state.kind} data-mode={viaIdaas ? 'idaas' : 'access_key'}>
      <div className="pg-slsc">
      <SlsScene viaIdaas={viaIdaas} connected={connected} small={small} testId={props.testId} />

      {idaas && (
        <>
          <div className="pg-slsc-label" id={`${props.testId}-how`}>{o('sls.connect.how')}</div>
          <div className="pg-slsc-tiles" role="radiogroup" aria-labelledby={`${props.testId}-how`} data-testid={`${props.testId}-mode`}>
            <button type="button" role="radio" aria-checked={viaIdaas} className="pg-slsc-tile" onClick={() => pickMode('idaas')} data-testid={`${props.testId}-tile-idaas`}>
              <IdaasArt />
              <span className="min-w-0"><b className="block text-[15px]">{o('sls.connect.tile_idaas')}</b><span className="mt-0.5 block text-[12.5px] text-muted-foreground">{o('sls.connect.tile_idaas_d')}</span></span>
              <span className="pg-slsc-rec">{o('sls.connect.rec')}</span>
              <span aria-hidden="true" className="pg-slsc-radio" />
            </button>
            <button type="button" role="radio" aria-checked={!viaIdaas} className="pg-slsc-tile" onClick={() => pickMode('access_key')} data-testid={`${props.testId}-tile-key`}>
              <KeyArt />
              <span className="min-w-0"><b className="block text-[15px]">AccessKey</b>{/* i18n-ignore: product term */}<span className="mt-0.5 block text-[12.5px] text-muted-foreground">{o('sls.connect.tile_key_d')}</span></span>
              <span aria-hidden="true" className="pg-slsc-radio" />
            </button>
          </div>
        </>
      )}

      {viaIdaas ? (
        idaas.signedIn ? (
          <div className="pg-slsc-card" data-testid={`${props.testId}-idaas`}>
            <div className="pg-slsc-kv">
              <div data-testid={`${props.testId}-idaas-who`}>
                <div className="pg-slsc-k">{o('idaas.user')}</div>
                <div className="pg-slsc-v">{idaas.user?.name ?? idaas.user?.email ?? ''}</div>
                <div className="pg-slsc-s">{idaas.domain}</div>
              </div>
              <div data-testid={`${props.testId}-role`}>
                <div className="pg-slsc-k">{o('sls.conn.role')}</div>
                {role ? (
                  <>
                    <div className="pg-slsc-v">{role.accountName}</div>
                    <div className="pg-slsc-s">{role.accountId ? `${role.templateName} · ${maskAccount(role.accountId)}` : role.templateName}</div>
                  </>
                ) : <div className="pg-slsc-v text-muted-foreground">{o('idaas.role_none')}</div>}
              </div>
              <div data-testid={`${props.testId}-idaas-sts`}>
                <div className="pg-slsc-k">{o('idaas.sts')}</div>
                <div className="pg-slsc-ring">
                  <svg viewBox="0 0 38 38" aria-hidden="true">
                    <circle className="track" cx="19" cy="19" r="15" fill="none" strokeWidth="5" />
                    {stsMinutes !== null && <circle className="arc ok-line" cx="19" cy="19" r="15" fill="none" strokeWidth="5" strokeLinecap="round" strokeDasharray="94.2" strokeDashoffset={94.2 * (1 - Math.min(1, stsMinutes / 60))} />}
                  </svg>
                  <div className="min-w-0">
                    <div className="pg-slsc-v m-0">{stsMinutes !== null ? o('sls.connect.minutes', { n: stsMinutes }) : '—'}</div>
                    <div className="pg-slsc-s">{stsMinutes !== null ? o('sls.connect.renew') : o('idaas.sts_none')}</div>
                  </div>
                </div>
              </div>
            </div>
            <div className="pg-slsc-foot">
              <button type="button" className={button} onClick={changeRole} data-testid={`${props.testId}-change-role`}>{o('idaas.change_role')}</button>
              <button type="button" className={ghost} onClick={() => setSigningOut(true)} data-testid={`${props.testId}-sign-out`}>{o('sls.connect.sign_out')}</button>
              {props.onGoLogs && idaasReady && <button type="button" className={cn(primary, 'ml-auto')} onClick={props.onGoLogs} data-testid={`${props.testId}-go-logs`}>{o('sls.connect.go_logs')}</button>}
            </div>
          </div>
        ) : (
          <div className="pg-slsc-card px-[18px] py-[22px] text-center" data-testid={`${props.testId}-idaas-login`}>
            <div className="text-[15px] font-semibold">{o('sls.connect.login_title')}</div>
            <div className="mb-3.5 mt-1 text-[12.5px] text-muted-foreground">{o('sls.connect.login_lead')}</div>
            <div className="flex flex-wrap justify-center gap-2">
              <button type="button" className={primary} disabled={!idaas.domain} onClick={() => void begin(true)} data-testid={`${props.testId}-idaas-browser`}>{o('idaas.browser')}</button>
              <button type="button" className={button} disabled={!idaas.domain} onClick={() => void begin(false)} data-testid={`${props.testId}-idaas-copy-link`}>{o('idaas.copy_link')}</button>
            </div>
          </div>
        )
      ) : (
        <div className="pg-slsc-card" data-testid={`${props.testId}-key`}>
          <div className="px-[18px] pb-3 pt-2">
            {editing ? (
              <form className="pg-ly-open flex flex-col gap-2 py-1.5" onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setEditing(false) } }} data-testid={`${props.testId}-form`}>
                <div className="flex flex-wrap gap-2">{input(o('sls.conn.key_id'), 'id', 'key-id', true)}{input(o('sls.conn.key_secret'), 'secret', 'key-secret')}</div>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press')} onClick={importLocal} data-testid={`${props.testId}-import`}>{o('sls.conn.import')}</button>
                  <button type="button" className={TEXT_BUTTON} aria-expanded={more} onClick={() => setMore(!more)} data-testid={`${props.testId}-more`}>{more ? o('sls.conn.less') : o('sls.conn.more')}</button>
                  {note !== null && <span role="status" className={cn('text-xs text-muted-foreground', noteArrive)} data-testid={`${props.testId}-note`}>{note}</span>}
                </div>
                {more && (
                  <div className={cn('flex flex-col gap-2 rounded-control border border-dashed border-border p-2', moreArrive)}>
                    {input(o('sls.conn.endpoint'), 'endpoint', 'endpoint')}
                    <span className="text-xs text-muted-foreground">{o('sls.conn.endpoint_help')}</span>
                    {input(o('sls.conn.token'), 'token', 'token')}
                  </div>
                )}
                {regions !== null && (
                  <fieldset className={cn('flex flex-col gap-1 text-[13px]', regionsArrive)} data-testid={`${props.testId}-regions`}>
                    <legend className="pb-1 text-xs text-muted-foreground">{o('sls.conn.regions_pick')}</legend>
                    {regions.map((one) => (
                      <label key={one.endpoint} className="flex items-center gap-2">
                        <input type="radio" name={`${props.testId}-region`} checked={choice === one.endpoint} onChange={() => setChoice(one.endpoint)} className="accent-[var(--color-primary)]" data-testid={`${props.testId}-region-${one.region}`} />
                        {tn('ops.sls.conn.region_projects', one.projects, { region: one.region })}
                      </label>
                    ))}
                  </fieldset>
                )}
                {finding && <p role="status" className={cn('text-xs text-muted-foreground', findingArrive)} data-testid={`${props.testId}-finding`}>{o('sls.conn.finding')}</p>}
                {error !== null && <p role="alert" className={cn('text-xs text-destructive', errorArrive)} data-testid={`${props.testId}-error`}>{error}</p>}
                <p className="pg-slsc-warn" data-testid={`${props.testId}-key-warn`}>{o('sls.connect.key_warn')}</p>
                <div className="flex flex-wrap items-center gap-2 border-t border-dashed border-border pt-2">
                  {stored && <button type="button" className={ROW_DANGER_BUTTON} onClick={() => setClearing(true)}>{o('creds.clear_cred')}</button>}
                  <span className="flex-1" />
                  <button type="button" className={ROW_BUTTON} onClick={() => setEditing(false)}>{o('common.cancel')}</button>
                  <button type="submit" className={cn(ROW_PRIMARY_BUTTON, saveLook !== 'pg-done' && saveLook)} disabled={busy || (draft.secret.trim() !== '' && draft.id.trim() === '')} data-testid={`${props.testId}-save`}>{o('creds.save')}</button>
                </div>
              </form>
            ) : (
              <div className={cn(rowsBack && 'pg-swap-in', saved && saveLook === 'pg-done' && 'pg-done')} data-testid={`${props.testId}-rows`}>
                {checkError !== null && <p role="status" className={cn('py-1 text-xs text-destructive', checkArrive)} data-testid={`${props.testId}-check`}>{checkError}</p>}
                <Field wide label={o('sls.conn.key_id')} value={stored?.username} empty={o('creds.not_set')} copyLabel={o('creds.copy', { what: o('sls.conn.key_id') })} testId={`${props.testId}-key-id-value`} />
                <Field wide label={o('sls.conn.key_secret')} value={stored?.secret} empty={held === 'unknown' ? o('creds.read_failed') : o('creds.not_set')} copyLabel={o('creds.copy', { what: o('sls.conn.key_secret') })} testId={`${props.testId}-secret-value`}>
                  {held === 'unknown' && <button type="button" className={ROW_BUTTON} onClick={props.onChanged}>{o('common.retry')}</button>}
                </Field>
                <Field wide label={o('sls.conn.token')} value={stored?.securityToken} empty={o('sls.conn.no_token')} copyLabel={o('creds.copy', { what: o('sls.conn.token') })} />
                <p className="pg-slsc-warn mb-1" data-testid={`${props.testId}-key-warn`}>{o('sls.connect.key_warn')}</p>
              </div>
            )}
          </div>
          {!editing && (
            <div className="pg-slsc-foot">
              {stored !== null && url !== null && (
                <button type="button" className={cn(ghost, 'relative gap-1.5', testLook === 'pg-fail' && 'pg-fail')} disabled={checking} onClick={test} data-testid={`${props.testId}-test`}>
                  {checking && <span aria-hidden="true" className="h-3 w-3 animate-spin rounded-round border-2 border-current border-r-transparent motion-reduce:animate-none" />}
                  {checking ? o('creds.testing') : o('creds.test')}
                  {sparked && <Sparkle aria-hidden="true" className="pg-ly-spark pointer-events-none absolute -right-2 -top-2.5 h-[18px] w-[18px] fill-current text-[var(--pg-ly-gold)]" />}
                </button>
              )}
              {props.onGoLogs && connected && <button type="button" className={button} onClick={props.onGoLogs} data-testid={`${props.testId}-go-logs`}>{o('sls.connect.go_logs')}</button>}
              <button type="button" className={cn(primary, 'ml-auto')} disabled={held === undefined} onClick={() => open()} data-testid={`${props.testId}-edit`}>{state.kind === 'none' ? o('creds.add_system', { system: 'SLS' }) : o('creds.edit')}</button>
            </div>
          )}
        </div>
      )}

      <div>
        <div className="pg-slsc-addr" data-testid={`${props.testId}-addr`}>
          <span className="k">{o('sls.connect.addr')}</span>
          {address === null ? (
            <>
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" data-testid={`${props.testId}-endpoint-value`}>{settings?.endpoint ?? <span className="font-sans text-muted-foreground">{o('creds.not_set')}</span>}</span>
              <button type="button" className={cn(ghost, 'h-8')} disabled={held === undefined} onClick={() => (viaIdaas ? setAddress(settings?.endpoint ?? '') : open(true))} data-testid={`${props.testId}-addr-edit`}>{o('creds.edit')}</button>
            </>
          ) : (
            <form className="flex min-w-0 flex-1 flex-wrap gap-2" onSubmit={(event) => { event.preventDefault(); saveAddress() }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setAddress(null) } }}>
              <input className={cn(INPUT, 'h-8 min-w-[200px] flex-1 bg-card font-mono text-[12.5px]')} autoFocus spellCheck={false} autoComplete="off" aria-label={o('sls.connect.addr')} value={address} onChange={(event) => setAddress(event.target.value)} data-testid={`${props.testId}-addr-input`} />
              <button type="button" className={ROW_BUTTON} onClick={() => setAddress(null)}>{o('common.cancel')}</button>
              <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={address.trim() === ''} data-testid={`${props.testId}-addr-save`}>{o('creds.save')}</button>
            </form>
          )}
        </div>
        <p className="mx-1 mt-3.5 flex items-center gap-2 text-xs text-muted-foreground" data-testid={`${props.testId}-same`}><span aria-hidden="true">ⓘ</span>{o('sls.connect.same')}</p>
      </div>
      </div>

      {popups}
      {signingOut && (
        <ConfirmDialog title={o('idaas.sign_out_title')} onClose={() => setSigningOut(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setSigningOut(false)}>{o('common.cancel')}</button><button type="button" className={PRIMARY_BUTTON} onClick={signOut} data-testid={`${props.testId}-sign-out-confirm`}>{o('sls.connect.sign_out')}</button></>}>
          <p>{o('idaas.sign_out_lead')}</p>
        </ConfirmDialog>
      )}
      {clearShown.shown && (
        <ConfirmDialog leaving={clearShown.leaving} title={o('creds.clear_title', { label: 'SLS' })} onClose={() => setClearing(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setClearing(false)}>{o('common.cancel')}</button><button type="button" className={DANGER_BUTTON} onClick={clear} data-testid="creds-clear-confirm">{o('creds.clear_confirm')}</button></>}>
          <p>{o('creds.clear_warning', { label: 'SLS' })}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
