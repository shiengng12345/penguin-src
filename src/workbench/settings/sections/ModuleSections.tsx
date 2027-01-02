// Module-only settings. Client › 请求与套件: how a new gRPC-Web request is sent, and the registry interface packages
// are installed from (its address, user name and password shown in full and changed in place). Client › 请求签名:
// every signing identity of every site × environment at a glance, each key in full. Broker › 连接默认值: what a new
// Pulsar connection starts with. Nothing is filled in beforehand, and no field carries hint text.
import { useEffect, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ArrowUpRight, Check, Package, RadioTower } from 'lucide-react'

import { useAppStore } from '@/lib/store'
import { parseRegistryCommand } from '@/lib/registry-command-parse'
import { EmptyScene, Field, INPUT, PRIMARY_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, SaveBar, Segmented, Sheet, SheetHead, StatusPill, Switch, notify, untrustedNodes, CopyId } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import { BUILT_IN_DEFAULTS, connectionDefaults, setConnectionDefaults, validDefaults, type ConnectionDefaults } from '../../broker/connectionFormDefaults'
import { clientApi } from '../../client/penguinClientApi'
import { environmentRows } from '../../client/penguinEnvironments'
import { useEnvironmentLists } from '../../client/siteLists'
import { ErrorNote, SettingsHead } from '../parts'
import { s } from '../settings.strings'
import { settingsRouteHash } from '../settingsRoute'
import { envDotColour } from '../../sites/envColour'

const FIELD = cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')

/** The registry as Rust reads it from ~/.npmrc: the stored values themselves (the owner's decision: shown in full). */
interface RegistryStatus { configured: boolean; username: string | null; registry_url: string | null; password: string | null }
interface RegistryDraft { url: string; username: string; password: string }

/** Why a draft cannot be saved, or null. The same rules as before: http(s) only; no `:` or line break in a credential. */
export function registryProblem(draft: RegistryDraft): 'empty' | 'url' | 'credential' | null {
  const url = draft.url.trim()
  if (url === '' || draft.username === '' || draft.password === '') return 'empty'
  if (!/^https?:\/\//.test(url) || /[\n\r]/.test(url)) return 'url'
  if (/[:\n\r]/.test(draft.username) || /[:\n\r]/.test(draft.password)) return 'credential'
  return null
}

/** 套件仓库: where interface packages are installed from. */
function RegistryCard(): ReactElement {
  // undefined: being read. A status that could not be read is "not set up", as the old page took it.
  const [status, setStatus] = useState<RegistryStatus | undefined>(undefined)
  const [draft, setDraft] = useState<RegistryDraft | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [parsed, setParsed] = useState(false)
  const load = (): Promise<void> => invoke<RegistryStatus>('read_registry_npmrc_status').then(setStatus).catch(() => setStatus({ configured: false, username: null, registry_url: null, password: null }))
  useEffect(() => { void load() }, [])
  const edit = (): void => { setDraft({ url: status?.registry_url ?? '', username: status?.username ?? '', password: status?.password ?? '' }); setError(null); setParsed(false) }
  const close = (): void => { setDraft(null); setError(null); setParsed(false) }
  // A whole `npm config set …` command pasted into the address is taken apart into the three fields.
  const typedUrl = (value: string): void => {
    if (!draft) return
    const command = parseRegistryCommand(value, draft.url.startsWith('https://') ? 'https' : 'http')
    if (command) { setDraft({ url: command.registryUrl, username: command.username, password: command.password }); setParsed(true) }
    else setDraft({ ...draft, url: value })
  }
  const problem = draft ? registryProblem(draft) : null
  const save = async (): Promise<void> => {
    if (!draft || problem !== null) return
    setBusy(true); setError(null)
    try {
      await invoke('write_registry_npmrc', { registryUrl: draft.url.trim(), username: draft.username, password: draft.password })
      await load()
      notify('success', s('registry.saved'))
      close()
    } catch (failure) {
      setError(s('error.save', { reason: failure instanceof Error ? failure.message : String(failure) }))
    } finally { setBusy(false) }
  }
  const escape = (event: KeyboardEvent<HTMLFormElement>): void => { if (event.key === 'Escape') { event.preventDefault(); close() } }
  return (
    <Sheet label={s('registry.title')} testId="registry-card">
      <SheetHead icon={<Package />} tone="neutral" title={s('registry.title')} sub={s('registry.sub')}>
        {status !== undefined && <StatusPill tone={status.configured ? 'ok' : 'neutral'} icon={status.configured ? <Check /> : undefined} dot={!status.configured} testId="registry-state">{s(status.configured ? 'registry.set' : 'registry.not_set')}</StatusPill>}
        {draft === null && <button type="button" className={cn(status?.configured ? ROW_BUTTON : ROW_PRIMARY_BUTTON, 'pg-ly-press')} disabled={status === undefined} onClick={edit}>{s(status?.configured ? 'registry.edit' : 'registry.set_up')}</button>}
      </SheetHead>
      {draft !== null ? (
        <form className="pg-ly-open flex flex-col gap-2.5 border-t border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)] px-4 py-3" onSubmit={(event) => { event.preventDefault(); void save() }} onKeyDown={escape} data-testid="registry-form">
          <label className="flex flex-col gap-1 text-xs text-muted-foreground">{s('registry.address')}
            <input className={FIELD} autoFocus spellCheck={false} autoComplete="off" value={draft.url} onChange={(event) => typedUrl(event.target.value)} />
          </label>
          <div className="grid grid-cols-2 gap-2.5 max-md:grid-cols-1">
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">{s('registry.username')}
              <input className={FIELD} spellCheck={false} autoComplete="off" value={draft.username} onChange={(event) => setDraft({ ...draft, username: event.target.value })} />
            </label>
            {/* Shown as typed: stored values are shown in full on this page. */}
            <label className="flex flex-col gap-1 text-xs text-muted-foreground">{s('registry.password')}
              <input className={FIELD} spellCheck={false} autoComplete="off" value={draft.password} onChange={(event) => setDraft({ ...draft, password: event.target.value })} />
            </label>
          </div>
          {parsed && <p className="text-xs text-[var(--pg-ly-ok-ink)]" data-testid="registry-parsed">{s('registry.parsed')}</p>}
          <p className={cn('text-xs', problem === 'url' || problem === 'credential' ? 'text-destructive' : 'text-muted-foreground')} data-testid="registry-hint">{s(problem === 'url' ? 'registry.bad_url' : problem === 'credential' ? 'registry.bad_credential' : 'registry.hint')}</p>
          {error !== null && <ErrorNote sentence={error} />}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className={ROW_BUTTON} onClick={close} disabled={busy}>{s('common.cancel')}</button>
            <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={busy || problem !== null}>{s('common.save')}</button>
          </div>
        </form>
      ) : status?.configured ? (
        <div className="border-t border-[var(--pg-ly-line-soft)] pb-3 pt-2">
          <Field label={s('registry.address')} value={status.registry_url} empty={s('client.not_filled')} link copyLabel={s('common.copy_what', { what: s('registry.address') })} testId="registry-address" />
          <Field label={s('registry.username')} value={status.username} empty={s('client.not_filled')} copyLabel={s('common.copy_what', { what: s('registry.username') })} testId="registry-username" />
          <Field label={s('registry.password')} value={status.password} empty={s('client.not_filled')} copyLabel={s('common.copy_what', { what: s('registry.password') })} testId="registry-password" />
        </div>
      ) : status !== undefined && <p className="border-t border-[var(--pg-ly-line-soft)] py-3 text-[12.5px] text-muted-foreground" data-testid="registry-none">{s('registry.none')}</p>}
    </Sheet>
  )
}

export function ClientRequestsSection(): ReactElement {
  const transport = useAppStore((state) => state.defaultWebTransport)
  const setTransport = useAppStore((state) => state.setDefaultWebTransport)
  return (
    <div data-testid="settings-client-requests">
      <SettingsHead title={s('nav.client_requests')} lead={s('lead.client_requests')} />
      <Sheet label={s('client_req.transport')} testId="client-transport">
        <SheetHead icon={<ArrowUpRight />} tone="neutral" title={s('client_req.transport')} sub={s('client_req.transport_help')}>
          <Segmented<'grpc-web' | 'connect'> label={s('client_req.transport')} value={transport} onChange={setTransport}
            options={[{ value: 'grpc-web', label: s('client_req.grpc_web') }, { value: 'connect', label: s('client_req.connect') }]} />
        </SheetHead>
      </Sheet>
      <RegistryCard />
    </div>
  )
}

const SERVICE_VARIABLE = /^HMAC_([A-Za-z0-9_]+)_SERVICE$/i

interface Identity { id: string; place: string; alias: string; service: string; keyVariable: string; site: string; env: string }

/** Every site × environment's signing identities: `HMAC_<ALIAS>_SERVICE` and its `HMAC_<ALIAS>_KEY`. */
export function signingIdentities(rows: ReturnType<typeof environmentRows>): Identity[] {
  return rows.flatMap((row) => row.variables.flatMap((variable) => {
    const match = SERVICE_VARIABLE.exec(variable.key.trim())
    if (!match || !row.site_code || !row.environment_code) return []
    const alias = match[1]!.toUpperCase()
    return [{ id: `${row.id}|${alias}`, place: `${row.site_code} / ${row.environment_code}`, alias, service: variable.value, keyVariable: `HMAC_${alias}_KEY`, site: row.site_code, env: row.environment_code }]
  }))
}

/** 请求签名: every identity there is, by site and environment. They are added and changed in 站点与环境, where they live. */
export function ClientSigningSection(): ReactElement {
  const lists = useEnvironmentLists()
  const identities = signingIdentities(environmentRows(lists))
  // undefined: being read. null: none kept, or it could not be read.
  const [keys, setKeys] = useState<Record<string, string | null | undefined>>({})
  const wanted = identities.map((one) => one.id).join(',')
  useEffect(() => {
    let live = true
    setKeys({})
    for (const identity of identities) {
      clientApi.signingKeyValue({ site: identity.site, environment: identity.env }, identity.keyVariable)
        .then((key) => { if (live) setKeys((current) => ({ ...current, [identity.id]: key })) })
        .catch(() => { if (live) setKeys((current) => ({ ...current, [identity.id]: null })) })
    }
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-read when the identities change, not on every render.
  }, [wanted])
  const missing = identities.filter((one) => keys[one.id] === null).length
  const sites = [...new Set(identities.map((one) => one.site))]
  const head = (children?: ReactNode): ReactElement => <SettingsHead title={s('nav.client_signing')} lead={s('lead.client_signing')}>{children}</SettingsHead>
  if (identities.length === 0) {
    return (
      <div data-testid="settings-client-signing">
        {head()}
        <Sheet testId="signing-none">
          <EmptyScene compact title={s('signing.none')} lead={s('signing.none_lead')}>
            <a className={cn(PRIMARY_BUTTON, 'no-underline')} href={settingsRouteHash({ section: 'sites' })}>{s('signing.go_sites')}</a>
          </EmptyScene>
        </Sheet>
      </div>
    )
  }
  return (
    <div data-testid="settings-client-signing">
      {head(
        <div className="flex shrink-0 items-center gap-2 max-md:hidden" data-testid="signing-summary">
          <StatusPill tone="neutral">{s('signing.count', { count: identities.length })}</StatusPill>
          {missing > 0 && <StatusPill tone="warn" dot>{s('signing.missing_count', { count: missing })}</StatusPill>}
        </div>,
      )}
      {sites.map((site) => {
        const ofSite = identities.filter((one) => one.site === site)
        const envs = [...new Set(ofSite.map((one) => one.env))]
        return (
          <Sheet key={site} label={site} testId={`signing-site-${site}`}>
            <header className="flex items-center gap-2.5">
              <h3 className="text-[14.5px] font-semibold">{site}</h3>
              <span className="text-xs text-muted-foreground">{s('signing.count', { count: ofSite.length })}</span>
            </header>
            {envs.map((env) => (
              <section key={env} aria-label={`${site} / ${env}`} data-testid={`signing-env-${site}-${env}`}>
                <div className="flex min-h-[40px] items-center gap-2 border-t border-[var(--pg-ly-line-soft)] py-1 text-sm">
                  <span aria-hidden="true" className="h-[7px] w-[7px] shrink-0 rounded-round" style={{ backgroundColor: envDotColour(env) }} />
                  <b className="flex-1 font-medium">{env}</b>
                  <a className={cn(ROW_BUTTON, 'no-underline')} href={settingsRouteHash({ section: 'sites', site, env })}>{s('signing.edit_there')}</a>
                </div>
                {ofSite.filter((one) => one.env === env).map((one) => {
                  const key = keys[one.id]
                  return (
                    <div key={one.id} className="grid grid-cols-[minmax(0,184px)_minmax(0,1fr)_auto] items-start gap-3 border-t border-[var(--pg-ly-line-soft)] py-2 text-[12.5px] max-md:grid-cols-[minmax(0,104px)_minmax(0,1fr)_auto]" data-testid={`signing-identity-${one.id}`}>
                      <span className="pt-1"><b className="block break-all font-mono font-semibold">{one.service}</b><span className="font-mono text-[11.5px] text-muted-foreground">{one.alias}</span></span>
                      {key === undefined ? <span className="pt-1 text-muted-foreground">…</span>
                        : key ? <bdi className="break-all pt-1 font-mono leading-[1.5]">{untrustedNodes(key, false)}</bdi>
                        : <span className="pt-1 text-[var(--pg-ly-warn-ink)]">{s('signing.key_missing')}</span>}
                      <span className="flex min-h-[26px] items-center">{key ? <CopyId iconOnly value={key} label={s('common.copy_what', { what: s('client.key_of', { alias: one.alias }) })} /> : null}</span>
                    </div>
                  )
                })}
              </section>
            ))}
          </Sheet>
        )
      })}
    </div>
  )
}

const sameDefaults = (one: ConnectionDefaults, other: ConnectionDefaults): boolean => one.tenant === other.tenant && one.namespace === other.namespace && one.timeoutMs === other.timeoutMs && one.tlsVerify === other.tlsVerify

function DefaultRow(props: { label: string; help: string; children: ReactNode }): ReactElement {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,280px)] items-center gap-4 border-t border-[var(--pg-ly-line-soft)] py-2 max-md:grid-cols-1 max-md:gap-2">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-3"><span className="text-sm font-medium">{props.label}</span><span className="text-[12.5px] text-muted-foreground">{props.help}</span></div>
      <div className="flex items-center justify-end gap-2 max-md:justify-start">{props.children}</div>
    </div>
  )
}

export function BrokerDefaultsSection(): ReactElement {
  const [saved, setSaved] = useState<ConnectionDefaults>(() => connectionDefaults())
  const [draft, setDraft] = useState<ConnectionDefaults>(saved)
  const [error, setError] = useState<string | null>(null)
  const valid = validDefaults(draft) !== null
  const dirty = !sameDefaults(draft, saved)
  const save = (): void => {
    try { setConnectionDefaults(draft); setSaved(draft); setError(null); notify('success', s('common.saved')) } catch { setError(s('broker_defaults.invalid')) }
  }
  return (
    <form data-testid="settings-broker-defaults" onSubmit={(event) => { event.preventDefault(); if (valid && dirty) save() }}>
      <SettingsHead title={s('nav.broker_defaults')} lead={s('lead.broker_defaults')} />
      <Sheet label={s('nav.broker_defaults')} testId="broker-defaults-card">
        <SheetHead icon={<RadioTower />} tone="neutral" title={s('broker_defaults.title')} sub={s('broker_defaults.help')}>
          {!sameDefaults(draft, BUILT_IN_DEFAULTS) && <button type="button" className={ROW_BUTTON} onClick={() => setDraft(BUILT_IN_DEFAULTS)} data-testid="broker-defaults-reset">{s('broker_defaults.reset')}</button>}
        </SheetHead>
        <DefaultRow label={s('broker_defaults.tenant')} help={s('broker_defaults.tenant_help')}>
          <input className={cn(FIELD, 'w-full')} aria-label={s('broker_defaults.tenant')} spellCheck={false} autoComplete="off" value={draft.tenant} onChange={(event) => setDraft({ ...draft, tenant: event.target.value })} />
        </DefaultRow>
        <DefaultRow label={s('broker_defaults.namespace')} help={s('broker_defaults.namespace_help')}>
          <input className={cn(FIELD, 'w-full')} aria-label={s('broker_defaults.namespace')} spellCheck={false} autoComplete="off" value={draft.namespace} onChange={(event) => setDraft({ ...draft, namespace: event.target.value })} />
        </DefaultRow>
        <DefaultRow label={s('broker_defaults.timeout')} help={s('broker_defaults.timeout_help')}>
          <input type="number" min={1} max={120} className={cn(FIELD, 'w-24')} aria-label={s('broker_defaults.timeout')} value={Math.round(draft.timeoutMs / 1000)} onChange={(event) => setDraft({ ...draft, timeoutMs: Number(event.target.value) * 1000 })} />
          <span className="text-sm text-muted-foreground">{s('broker_defaults.seconds')}</span>
        </DefaultRow>
        <DefaultRow label={s('broker_defaults.tls_verify')} help={s('broker_defaults.tls_help')}>
          <Switch label={s('broker_defaults.tls_verify')} checked={draft.tlsVerify} onChange={(tlsVerify) => setDraft({ ...draft, tlsVerify })} />
        </DefaultRow>
      </Sheet>
      {(error !== null || !valid) && <div className="mb-3"><ErrorNote sentence={error ?? s('broker_defaults.invalid')} /></div>}
      <SaveBar show={dirty} label={s('broker_defaults.unsaved')}>
        <button type="button" className={cn(ROW_BUTTON, 'border-white/20 bg-transparent text-[var(--pg-ly-code-ink)] hover:bg-white/10')} onClick={() => { setDraft(saved); setError(null) }}>{s('broker_defaults.discard')}</button>
        <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={!valid} data-testid="broker-defaults-save">{s('common.save')}</button>
      </SaveBar>
    </form>
  )
}
