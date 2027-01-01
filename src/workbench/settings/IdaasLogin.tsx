// Alibaba Cloud through the company IDaaS: Settings' 「阿里云账号（IDaaS）」 card, the sign-in popup (motion B, as the
// Lark login and terms gates) and the role picker. Owner-approved mock: docs/upgrade/idaas-aliyun-login-mock-2026-11-30.html.
// Every popup is centred, never a side drawer. Rust opens the browser and keeps the tokens; the page shows its state.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronDown, Copy, ExternalLink, RefreshCw } from 'lucide-react'

import { ConfirmDialog, INPUT, PRIMARY_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, SheetRow, SheetRows, StatusPill, TEXT_BUTTON, notify, useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { copyTextToClipboard } from '../lib/clipboard'
import { getLanguage } from '../lib/i18n'
import { errorCode, errorText, isOpsError } from '../vault/opsApi'
import { o, useOpsLanguage } from '../vault/ops.strings'
import { motionWanted } from '../vault/motion'
import { CHOICE, Pop, arrows } from '../vault/sls/slsParts'
import { cancelIdaasLogin, isIdaasRefusal, listIdaasRoles, maskAccount, reopenIdaasLink, selectIdaasRole, setIdaasDomain, signOutIdaas, startIdaasLogin, toMs, useIdaas, type IdaasRole, type IdaasStatus } from './idaasApi'

type Flow = null | 'login' | 'roles' | 'change' | 'switch'

/** The popup's frame: a scrim, the sheet springing in (motion B), Escape closes. Centred in a narrow window too
 *  (`data-pg-popup`: page.css would otherwise fill the screen under 768 px, and takes the sheet's own padding). */
function Popup(props: { label: string; onClose(): void; children: ReactNode; testId: string }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [moving] = useState(motionWanted)
  return (
    <div className={cn('fixed inset-0 z-50 grid place-items-center overflow-auto bg-[var(--pg-scrim)] p-4', moving && 'pg-gate-in')}>
      <section ref={panel} role="dialog" aria-modal="true" data-pg-popup="" aria-label={props.label} data-testid={props.testId}
        className="pg-gate-sheet relative flex w-full max-w-[520px] flex-col overflow-hidden rounded-popup border border-border bg-card text-left shadow-[var(--pg-shadow-popup)]">
        <div className="min-h-0 overflow-y-auto px-[26px] pb-5 pt-[26px]">{props.children}</div>
      </section>
    </div>
  )
}

/** The sign-in waiting for the browser, or why it stopped. */
function LoginPopup(props: { status: IdaasStatus; onCancel(): void; onRetry(openBrowser: boolean): void; onReopen(): void }): ReactElement | null {
  const login = props.status.login
  const [now, setNow] = useState(() => Date.now())
  const [copied, setCopied] = useState(false)
  const waiting = login?.state === 'waiting'
  useEffect(() => {
    if (!waiting) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [waiting])
  if (!login) return null
  const left = Math.max(0, Math.round((toMs(login.expiresAt) - now) / 1000))
  const failed = login.state === 'expired' ? o('idaas.fail.expired') : login.state === 'denied' ? o('idaas.fail.denied') : login.state === 'error' ? o('idaas.fail.error', { error: login.error ?? '?' }) : null
  const copy = (): void => { void copyTextToClipboard(login.link).then(() => setCopied(true)).catch((failure: unknown) => notify('error', errorText(failure))) }
  return (
    <Popup label={o('idaas.wait.title')} onClose={props.onCancel} testId="idaas-login">
      <h3 className="mb-1 text-[19px] font-semibold">{o('idaas.wait.title')}</h3>
      <p className="text-[13px] text-muted-foreground">{login.browserOpened ? o('idaas.wait.lead') : o('idaas.wait.lead_copied')}</p>
      {failed === null ? (
        <div className="mt-4 flex items-center gap-2.5 rounded-card bg-[var(--pg-ly-well)] px-3 py-2.5 text-[13px]" data-testid="idaas-login-waiting">
          <span aria-hidden="true" className="h-4 w-4 shrink-0 animate-spin rounded-round border-[2.5px] border-border border-t-primary motion-reduce:animate-none" />
          {o('idaas.wait.waiting')}
          <span className="ml-auto text-muted-foreground" data-testid="idaas-login-left">{o('idaas.wait.left', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</span>
        </div>
      ) : (
        <div role="alert" className="pg-message-in mt-4 flex flex-wrap items-center gap-2.5 rounded-card bg-[var(--pg-ly-bad-soft)] px-3 py-2.5 text-[13px] text-destructive" data-testid="idaas-login-failed">
          <span className="min-w-0 flex-1">{failed}</span>
          <button type="button" className={ROW_PRIMARY_BUTTON} onClick={() => props.onRetry(login.browserOpened)} data-testid="idaas-login-retry"><RefreshCw className="mr-1 h-3.5 w-3.5" />{o('idaas.fail.retry')}</button>
        </div>
      )}
      {failed === null && (
        <div className="mt-3.5 rounded-card border border-border bg-background/40 px-3 py-2.5">
          <div className="mb-1.5 text-[13px] text-muted-foreground">{o('idaas.wait.fallback')}</div>
          <div className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={login.link} data-testid="idaas-login-link">{login.link}</span>
            <button type="button" className={cn(ROW_BUTTON, 'gap-1')} onClick={copy} data-testid="idaas-login-copy"><Copy className="h-3.5 w-3.5" />{copied ? o('idaas.wait.copied') : o('idaas.wait.copy')}</button>
            <button type="button" className={cn(ROW_BUTTON, 'gap-1')} onClick={props.onReopen} data-testid="idaas-login-reopen"><ExternalLink className="h-3.5 w-3.5" />{o('idaas.wait.reopen')}</button>
          </div>
          <div className="mt-1.5 text-[12.5px] text-muted-foreground">{o('idaas.wait.code')}<b className="font-mono text-foreground" data-testid="idaas-login-code">{login.userCode}</b></div>
        </div>
      )}
      <div className="mt-3.5 flex justify-end"><button type="button" className={TEXT_BUTTON} onClick={props.onCancel} data-testid="idaas-login-cancel">{o('common.cancel')}</button></div>
    </Popup>
  )
}

/** The roles this person really has: none picked but the one in use. `refused`: opened from a refusal's 切换角色, the
 *  role in use (named, not picked: using it again changes nothing). */
function RolePicker(props: { fresh: boolean; current: string | null; refused?: string; onClose(picked: boolean): void }): ReactElement {
  const [roles, setRoles] = useState<IdaasRole[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const switching = props.refused !== undefined
  const [choice, setChoice] = useState<string | null>(switching ? null : props.current)
  const [busy, setBusy] = useState(false)
  const [refusal, setRefusal] = useState<unknown>(null)
  const [moving] = useState(motionWanted)
  useEffect(() => { listIdaasRoles().then(setRoles).catch((failure: unknown) => setFailed(errorText(failure))) }, [])
  // Rust tries the role's temporary key at once: a refusal stays here, in IDaaS's words, and another role can be picked.
  const use = (): void => {
    if (!choice) return
    setBusy(true)
    setFailed(null)
    setRefusal(null)
    selectIdaasRole(choice).then(() => props.onClose(true)).catch((failure: unknown) => { setFailed(errorText(failure)); setRefusal(isIdaasRefusal(errorCode(failure)) ? failure : null); setBusy(false) })
  }
  const title = switching ? o('sls.role.switch') : props.fresh ? o('idaas.roles.title_done') : o('idaas.roles.title')
  return (
    <Popup label={title} onClose={() => props.onClose(false)} testId="idaas-roles">
      <h3 className={cn('mb-1 text-[19px] font-semibold', props.fresh && moving && 'pg-gate-hop')}>{title}</h3>
      <p className="text-[13px] text-muted-foreground" data-testid="idaas-roles-lead">{props.refused !== undefined ? o('sls.role.refused_lead', { role: props.refused }) : o('idaas.roles.lead')}</p>
      <div role="radiogroup" aria-label={title} className="mt-1">
        {roles === null && failed === null && <p className="mt-3 text-[13px] text-muted-foreground">{o('idaas.roles.loading')}</p>}
        {roles?.length === 0 && <p className="mt-3 text-[13px] text-muted-foreground" data-testid="idaas-roles-none">{o('idaas.roles.none')}</p>}
        {roles?.map((role) => {
          const on = role.arn === choice
          return (
            <button key={role.arn} type="button" role="radio" aria-checked={on} onClick={() => setChoice(role.arn)} data-testid="idaas-role-option"
              className={cn('mt-2.5 flex w-full items-center gap-3 rounded-card border-[1.5px] bg-card px-3.5 py-3 text-left transition-colors', on ? 'border-primary bg-[var(--pg-ly-accent-soft)]' : 'border-border hover:border-muted-foreground/40')}>
              <span aria-hidden="true" className={cn('h-[18px] w-[18px] shrink-0 rounded-round border-2 transition-[border-width]', on ? 'border-[5px] border-primary' : 'border-border')} />
              <span className="min-w-0">
                <b className="block text-[14px]">{role.accountName}</b>
                <span className="block text-xs text-muted-foreground">{o('idaas.roles.account', { template: role.templateName, id: maskAccount(role.accountId) })}</span>
              </span>
            </button>
          )
        })}
      </div>
      {failed !== null && <p role="alert" className="pg-message-in mt-3 text-[13px] text-destructive" data-testid="idaas-roles-error">{failed}</p>}
      {refusal !== null && (
        <div className="mt-2 flex flex-wrap gap-2">
          <AdminCopy error={refusal} className={cn(ROW_BUTTON, 'gap-1')} testId="idaas-roles-copy-admin" />
          <button type="button" className={cn(ROW_BUTTON, 'gap-1')} disabled={busy} onClick={use} data-testid="idaas-roles-retry"><RefreshCw className="h-3.5 w-3.5" />{o('common.retry')}</button>
        </div>
      )}
      <div className="mt-3.5 flex justify-end gap-2">
        <button type="button" className={TEXT_BUTTON} onClick={() => props.onClose(false)} data-testid="idaas-roles-later">{o(switching ? 'common.cancel' : 'idaas.roles.later')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={!choice || busy || (switching && choice === props.current)} onClick={use} data-testid="idaas-roles-use">{o(busy ? 'idaas.roles.verifying' : 'idaas.roles.use')}</button>
      </div>
    </Popup>
  )
}

/** 复制给管理员: the text Rust wrote for the admin with a refusal (`details.forAdmin`: what failed, the account and role,
 *  IDaaS's words, the request id, the time; never a token), in the window's language. Nothing when there is none. */
export function AdminCopy(props: { error: unknown; className?: string; testId: string }): ReactElement | null {
  const note = isOpsError(props.error) ? (props.error.details as { forAdmin?: { zh?: string; en?: string } } | undefined)?.forAdmin : undefined
  const text = getLanguage() === 'en' ? note?.en : note?.zh
  if (!text) return null
  const copy = (): void => { void copyTextToClipboard(text).then(() => notify('success', o('idaas.admin_copied')), (failure: unknown) => notify('error', errorText(failure))) }
  return <button type="button" className={props.className} onClick={copy} data-testid={props.testId}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{o('idaas.copy_admin')}</button>
}

/**
 * The sign-in and the role picker, from anywhere (the card, the logs page): `begin` starts a sign-in (with the browser,
 * or copying the link), `changeRole` opens the picker, `switchRole` opens it for a role SLS refused, `popups` is drawn
 * by the caller. `onDone`: signed in (and a role picked or put off), or the role changed.
 */
export function useIdaasLogin(onDone?: () => void): { begin(openBrowser: boolean): Promise<void>; changeRole(): void; switchRole(): void; popups: ReactElement | null } {
  const status = useIdaas()
  const [flow, setFlow] = useState<Flow>(null)
  const state = status?.login?.state
  useEffect(() => {
    if (flow !== 'login') return
    if (state === 'done') setFlow('roles')
    else if (state === 'cancelled') setFlow(null)
  }, [flow, state])
  const begin = async (openBrowser: boolean): Promise<void> => {
    try {
      const login = await startIdaasLogin(openBrowser)
      setFlow('login')
      if (!openBrowser) await copyTextToClipboard(login.link).then(() => notify('success', o('idaas.link_copied')))
    } catch (failure) {
      notify('error', errorText(failure))
    }
  }
  const cancel = (): void => { setFlow(null); void cancelIdaasLogin().catch(() => undefined) }
  let popups: ReactElement | null = null
  if (flow === 'login' && status) popups = <LoginPopup status={status} onCancel={cancel} onRetry={(openBrowser) => void begin(openBrowser)} onReopen={() => void reopenIdaasLink().catch((failure) => notify('error', errorText(failure)))} />
  else if (flow === 'roles' || flow === 'change' || flow === 'switch') {
    const current = status?.selectedRole
    popups = <RolePicker fresh={flow === 'roles'} current={current?.arn ?? null} refused={flow === 'switch' && current ? `${current.accountName} · ${current.templateName}` : undefined}
      onClose={(picked) => { setFlow(null); if (picked || flow === 'roles') onDone?.() }} />
  }
  return { begin, changeRole: () => setFlow('change'), switchRole: () => setFlow('switch'), popups }
}

/** An SLS problem that is an IDaaS one, fixed where it shows: 重新登录 IDaaS (the sign-in popup), 选一个角色 (the picker),
 *  SLS having refused the role with no reason (ROLE_REFUSED), 切换角色 (the same picker, saying so; no role is
 *  verified for it), or IDaaS having refused the role's temporary key (`isIdaasRefusal`: the note says why), 换一个角色.
 *  `onDone`: signed in again / a role picked, e.g. the search runs again with the same query. A switch needs none: the
 *  logs page reads everything again when the role changes (SlsPane). */
export function IdaasFix(props: { code: string; className?: string; onDone?(): void }): ReactElement | null {
  const refused = props.code === 'ROLE_REFUSED'
  const other = isIdaasRefusal(props.code)
  const login = useIdaasLogin(refused ? undefined : props.onDone)
  const trigger = useRef<HTMLButtonElement>(null)
  const role = refused || other || props.code === 'IDAAS_ROLE_REQUIRED'
  if (!role && props.code !== 'IDAAS_LOGIN_REQUIRED') return null
  return (
    <>
      <button ref={trigger} type="button" className={props.className} onClick={() => (refused ? login.switchRole() : role ? login.changeRole() : void login.begin(true))} data-testid={refused ? 'ops-idaas-switch-role' : other ? 'ops-idaas-other-role' : role ? 'ops-idaas-pick-role' : 'ops-idaas-relogin'}>
        {o(refused ? 'sls.role.switch' : other ? 'sls.idaas_refused.button' : role ? 'sls.idaas_role.button' : 'sls.idaas_expired.button')}
      </button>
      {/* As RoleSwitch's dialog: over whatever holds the note (a popover, a sheet), inside the page's own scope. */}
      {login.popups && createPortal(login.popups, trigger.current?.closest<HTMLElement>('.pg-layered, .pg-workbench') ?? document.body)}
    </>
  )
}

/** Present only the roles verified for this SLS action. The selection is made explicitly by the owner; the logs page
 *  reads everything again when the role changes (SlsPane), so nothing is retried from here. `chart`: opened from the
 *  chart's note (the role reads the logs, only their chart is refused), which its lead says. */
export function RoleSwitch(props: { error: unknown; className?: string; chart?: boolean }): ReactElement | null {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const details = isOpsError(props.error) && props.error.code === 'ROLE_DENIED' ? props.error.details as { candidates?: unknown; role?: unknown } | undefined : undefined
  if (!Array.isArray(details?.candidates)) return null
  const roles = details.candidates.filter((c): c is { arn: string; label: string } => typeof c === 'object' && c !== null && typeof c.arn === 'string' && typeof c.label === 'string')
  if (roles.length === 0) return null

  const title = o('sls.role.switch')
  const close = (): void => {
    if (busy) return
    setOpen(false)
    setFailed(null)
  }
  const pick = async (arn: string): Promise<void> => {
    setBusy(true)
    setFailed(null)
    try {
      await selectIdaasRole(arn)
    } catch (failure: unknown) {
      setFailed(errorText(failure))
      return
    } finally {
      setBusy(false)
    }
    setOpen(false)
  }

  return (
    <>
      <button ref={trigger} type="button" className={props.className} aria-haspopup="dialog" onClick={() => setOpen(true)} data-testid="ops-role-switch">{title}</button>
      {/* Out of whatever clips or moves around the button (a popover, a note sliding in), yet inside the page's own
          scope: its colours and its narrow-window rules (page.css) are the page's, in every theme. */}
      {open && createPortal(
        <Popup label={title} onClose={close} testId="ops-role-switch-dialog">
          <h3 className="mb-1 text-[19px] font-semibold">{title}</h3>
          {typeof details.role === 'string' && <p className="text-[13px] text-muted-foreground" data-testid="ops-role-switch-lead">{o(props.chart ? 'sls.role.switch_lead_chart' : 'sls.role.switch_lead', { role: details.role })}</p>}
          <div className="mt-3 flex max-h-[45vh] flex-col gap-2 overflow-auto">
            {roles.map((role) => (
              <button key={role.arn} type="button" className={cn(ROW_BUTTON, 'min-h-8 justify-start whitespace-normal text-left')} disabled={busy}
                onClick={() => void pick(role.arn)} data-testid="ops-role-switch-option">
                {o('sls.role.switch_to', { name: role.label })}
              </button>
            ))}
          </div>
          {failed && <p role="alert" className="mt-3 text-[13px] text-destructive">{failed}</p>}
          <div className="mt-4 flex justify-end">
            <button type="button" className={TEXT_BUTTON} data-pg-close disabled={busy} onClick={close}>{o('common.cancel')}</button>
          </div>
        </Popup>,
        trigger.current?.closest<HTMLElement>('.pg-layered, .pg-workbench') ?? document.body,
      )}
    </>
  )
}

/** Minutes the temporary credentials still have. */
const minutesLeft = (at: number, now: number): number => Math.max(0, Math.ceil((toMs(at) - now) / 60_000))

/** Settings › 连接与凭据: 「阿里云账号（IDaaS）」. */
export function IdaasCard(): ReactElement | null {
  useOpsLanguage()
  const status = useIdaas()
  const { begin, changeRole, popups } = useIdaasLogin()
  const [editing, setEditing] = useState<string | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!status?.signedIn) return
    const timer = setInterval(() => setNow(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [status?.signedIn])
  // No IDaaS in this build (Rust did not answer): no card.
  if (!status) return null
  const expired = !status.signedIn && status.user !== undefined
  const saveDomain = (): void => {
    if (editing === null) return
    setIdaasDomain(editing.trim()).then(() => setEditing(null)).catch((failure: unknown) => notify('error', errorText(failure)))
  }
  const signOut = (): void => { setSigningOut(false); signOutIdaas().catch((failure: unknown) => notify('error', errorText(failure))) }
  const role = status.selectedRole
  return (
    <Sheet label={o('idaas.title')} testId="idaas-card">
      <SheetHead icon={<b className="text-[12px] font-extrabold">ID</b>} tone="neutral" title={o('idaas.title')} sub={status.signedIn ? status.domain : o('idaas.sub')}>
        {status.signedIn
          ? <StatusPill tone="ok" live testId="idaas-badge">{o('idaas.badge_ok')}</StatusPill>
          : <StatusPill tone={expired ? 'warn' : 'neutral'} dot={expired} testId="idaas-badge">{expired ? o('idaas.badge_expired') : o('idaas.badge_none')}</StatusPill>}
      </SheetHead>
      <SheetRows>
        {status.signedIn ? (
          <>
            <SheetRow label={o('idaas.user')} testId="idaas-user"><span className="min-w-0 truncate">{status.user?.name ?? status.user?.email ?? ''}</span></SheetRow>
            <SheetRow label={o('idaas.role')} testId="idaas-role">
              <span className="min-w-0 flex-1 truncate">{role ? <><b>{role.accountName}</b> · {role.templateName}</> : <span className="text-muted-foreground">{o('idaas.role_none')}</span>}</span>
              <button type="button" className={cn(TEXT_BUTTON, 'h-7')} onClick={changeRole} data-testid="idaas-change-role">{o('idaas.change_role')}</button>
            </SheetRow>
            <SheetRow label={o('idaas.sts')} testId="idaas-sts">{status.stsExpiresAt ? o('idaas.sts_left', { n: minutesLeft(status.stsExpiresAt, now) }) : o('idaas.sts_none')}</SheetRow>
            {status.lastExchangeError && (
              <SheetRow label={o('idaas.exchange')} testId="idaas-exchange-error">
                <span className="min-w-0 flex-1 truncate text-destructive" title={errorText(status.lastExchangeError)}>{errorText(status.lastExchangeError)}</span>
              </SheetRow>
            )}
          </>
        ) : (
          <SheetRow label={o('idaas.domain')} testId="idaas-domain">
            {editing === null ? (
              <>
                <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" data-testid="idaas-domain-value">{status.domain || <span className="font-sans text-muted-foreground">{o('idaas.domain_empty')}</span>}</span>
                <button type="button" className={cn(TEXT_BUTTON, 'h-7')} onClick={() => setEditing(status.domain)} data-testid="idaas-domain-edit">{o('idaas.domain_edit')}</button>
              </>
            ) : (
              <form className="flex min-w-0 flex-1 gap-2" onSubmit={(event) => { event.preventDefault(); saveDomain() }} onKeyDown={(event) => { if (event.key === 'Escape') { event.preventDefault(); setEditing(null) } }}>
                <input className={cn(INPUT, 'h-8 bg-card font-mono text-[12.5px]')} autoFocus spellCheck={false} autoComplete="off" aria-label={o('idaas.domain')} value={editing} onChange={(event) => setEditing(event.target.value)} data-testid="idaas-domain-input" />
                <button type="button" className={ROW_BUTTON} onClick={() => setEditing(null)}>{o('common.cancel')}</button>
                <button type="submit" className={ROW_PRIMARY_BUTTON} disabled={editing.trim() === ''} data-testid="idaas-domain-save">{o('creds.save')}</button>
              </form>
            )}
          </SheetRow>
        )}
      </SheetRows>
      <div className="flex flex-wrap items-center gap-2 border-t border-[var(--pg-ly-line-soft)] px-4 py-3">
        {status.signedIn
          ? <button type="button" className={cn(ROW_BUTTON, 'h-9 px-3.5')} onClick={() => setSigningOut(true)} data-testid="idaas-sign-out">{o('idaas.sign_out')}</button>
          : (
            <>
              <button type="button" className={cn(PRIMARY_BUTTON, 'pg-ly-press h-9')} disabled={!status.domain} onClick={() => void begin(true)} data-testid="idaas-browser">{o('idaas.browser')}</button>
              <button type="button" className={cn(ROW_BUTTON, 'pg-ly-press h-9 px-3.5')} disabled={!status.domain} onClick={() => void begin(false)} data-testid="idaas-copy-link">{o('idaas.copy_link')}</button>
              <span className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">{o('idaas.both')}</span>
            </>
          )}
      </div>
      {popups}
      {signingOut && (
        <ConfirmDialog title={o('idaas.sign_out_title')} onClose={() => setSigningOut(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setSigningOut(false)}>{o('common.cancel')}</button><button type="button" className={PRIMARY_BUTTON} onClick={signOut} data-testid="idaas-sign-out-confirm">{o('idaas.sign_out')}</button></>}>
          <p>{o('idaas.sign_out_lead')}</p>
        </ConfirmDialog>
      )}
    </Sheet>
  )
}

/** The logs page's 「角色：Monitoring · SNSoft-Dev ▾」: the role SLS uses now, named as the refusal and the picker name
 *  it; picking another switches to it for every search (the page reads again when the role changes). Narrower under
 *  768 px, so the tabs beside it keep room for a tab and ⌘K (the full name is its title). */
export function IdaasRoleChip(props: { current: { arn: string; accountName: string; templateName: string } }): ReactElement {
  const [open, setOpen] = useState(false)
  const [roles, setRoles] = useState<IdaasRole[] | null>(null)
  const change = (next: boolean): void => {
    setOpen(next)
    if (next) listIdaasRoles().then(setRoles).catch((failure: unknown) => { setOpen(false); notify('error', errorText(failure)) })
  }
  const pick = (arn: string): void => {
    setOpen(false)
    if (arn === props.current.arn) return
    selectIdaasRole(arn).catch((failure: unknown) => notify('error', errorText(failure)))
  }
  const name = `${props.current.accountName} · ${props.current.templateName}`
  return (
    <Pop open={open} onOpenChange={change} testId="sls-role" label={o('sls.role.pick')} title={o('sls.role.auto')} panelClassName="w-[300px] max-w-[90vw]"
      className="flex h-full shrink-0 items-center border-r border-[var(--pg-ly-line-soft)] px-2 hover:bg-card/40"
      trigger={<span className="inline-flex max-w-[200px] items-center gap-1 rounded-round border border-primary bg-[var(--pg-ly-accent-soft)] px-2.5 py-px text-[12px] font-semibold text-[var(--pg-ly-accent-ink)] max-md:max-w-[140px]"><span className="truncate" title={name} data-testid="sls-role-name">{o('sls.role.chip', { name })}</span><ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" /></span>}>
      {roles === null ? <p className="px-2.5 py-1.5 text-[12.5px] text-muted-foreground">{o('idaas.roles.loading')}</p> : roles.map((role) => (
        <button key={role.arn} type="button" data-choice onKeyDown={arrows} aria-current={role.arn === props.current.arn ? 'true' : undefined} onClick={() => pick(role.arn)} data-testid="sls-role-option"
          className={cn(CHOICE, role.arn === props.current.arn && 'bg-[var(--pg-ly-accent-soft)]')}>
          <span className="min-w-0 flex-1 truncate">{role.accountName} <small className="text-muted-foreground">· {role.templateName}</small></span>
        </button>
      ))}
    </Pop>
  )
}
