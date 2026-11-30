// Alibaba Cloud through the company IDaaS: Settings' 「阿里云账号（IDaaS）」 card, the sign-in popup (motion B, as the
// Lark and SASE gates) and the role picker. Owner-approved mock: docs/upgrade/idaas-aliyun-login-mock-2026-11-30.html.
// Every popup is centred, never a side drawer. Rust opens the browser and keeps the tokens; the page shows its state.
import { useEffect, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, Copy, ExternalLink, RefreshCw } from 'lucide-react'

import { ConfirmDialog, INPUT, PRIMARY_BUTTON, ROW_BUTTON, ROW_PRIMARY_BUTTON, Sheet, SheetHead, SheetRow, SheetRows, StatusPill, TEXT_BUTTON, notify, useModalFocus } from '../components/page'
import { cn } from '../features/workbench/cn'
import { copyTextToClipboard } from '../lib/clipboard'
import { errorText } from '../vault/opsApi'
import { o, useOpsLanguage } from '../vault/ops.strings'
import { motionWanted } from '../vault/motion'
import { CHOICE, Pop, arrows } from '../vault/sls/slsParts'
import { cancelIdaasLogin, listIdaasRoles, maskAccount, reopenIdaasLink, selectIdaasRole, setIdaasDomain, signOutIdaas, startIdaasLogin, toMs, useIdaas, type IdaasRole, type IdaasStatus } from './idaasApi'

type Flow = null | 'login' | 'roles' | 'change'

/** The popup's frame: a scrim, the sheet springing in (motion B), Escape closes. */
function Popup(props: { label: string; onClose(): void; children: ReactNode; testId: string }): ReactElement {
  const panel = useRef<HTMLElement>(null)
  useModalFocus(panel, props.onClose)
  const [moving] = useState(motionWanted)
  return (
    <div className={cn('fixed inset-0 z-50 grid place-items-center overflow-auto bg-black/40 p-4', moving && 'pg-gate-in')}>
      <section ref={panel} role="dialog" aria-modal="true" aria-label={props.label} data-testid={props.testId}
        className="pg-gate-sheet relative w-full max-w-[520px] rounded-card bg-card px-[26px] pb-5 pt-[26px] text-left shadow-[0_30px_70px_rgb(0_0_0_/_25%)]">
        {props.children}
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

/** The roles this person really has: none picked but the one in use. */
function RolePicker(props: { fresh: boolean; current: string | null; onClose(picked: boolean): void }): ReactElement {
  const [roles, setRoles] = useState<IdaasRole[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [choice, setChoice] = useState<string | null>(props.current)
  const [busy, setBusy] = useState(false)
  const [moving] = useState(motionWanted)
  useEffect(() => { listIdaasRoles().then(setRoles).catch((failure: unknown) => setFailed(errorText(failure))) }, [])
  const use = (): void => {
    if (!choice) return
    setBusy(true)
    selectIdaasRole(choice).then(() => props.onClose(true)).catch((failure: unknown) => { setFailed(errorText(failure)); setBusy(false) })
  }
  const title = props.fresh ? o('idaas.roles.title_done') : o('idaas.roles.title')
  return (
    <Popup label={title} onClose={() => props.onClose(false)} testId="idaas-roles">
      <h3 className={cn('mb-1 text-[19px] font-semibold', props.fresh && moving && 'pg-gate-hop')}>{title}</h3>
      <p className="text-[13px] text-muted-foreground">{o('idaas.roles.lead')}</p>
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
      <div className="mt-3.5 flex justify-end gap-2">
        <button type="button" className={TEXT_BUTTON} onClick={() => props.onClose(false)} data-testid="idaas-roles-later">{o('idaas.roles.later')}</button>
        <button type="button" className={PRIMARY_BUTTON} disabled={!choice || busy} onClick={use} data-testid="idaas-roles-use">{o('idaas.roles.use')}</button>
      </div>
    </Popup>
  )
}

/**
 * The sign-in and the role picker, from anywhere (the card, the logs page): `begin` starts a sign-in (with the browser,
 * or copying the link), `changeRole` opens the picker, `popups` is drawn by the caller. `onDone`: signed in (and a role
 * picked or put off), or the role changed.
 */
export function useIdaasLogin(onDone?: () => void): { begin(openBrowser: boolean): Promise<void>; changeRole(): void; popups: ReactElement | null } {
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
  else if (flow === 'roles' || flow === 'change') {
    popups = <RolePicker fresh={flow === 'roles'} current={status?.selectedRole?.arn ?? null} onClose={(picked) => { setFlow(null); if (picked || flow === 'roles') onDone?.() }} />
  }
  return { begin, changeRole: () => setFlow('change'), popups }
}

/** An SLS problem that is an IDaaS one, fixed where it shows: 重新登录 IDaaS (the sign-in popup) or 选一个角色 (the picker).
 *  `onDone`: signed in again / a role picked, e.g. the search runs again with the same query. */
export function IdaasFix(props: { code: string; className?: string; onDone?(): void }): ReactElement | null {
  const login = useIdaasLogin(props.onDone)
  const role = props.code === 'IDAAS_ROLE_REQUIRED'
  if (!role && props.code !== 'IDAAS_LOGIN_REQUIRED') return null
  return (
    <>
      <button type="button" className={props.className} onClick={() => (role ? login.changeRole() : void login.begin(true))} data-testid={role ? 'ops-idaas-pick-role' : 'ops-idaas-relogin'}>
        {o(role ? 'sls.idaas_role.button' : 'sls.idaas_expired.button')}
      </button>
      {login.popups}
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
      <SheetHead icon={<b className="text-[12px] font-extrabold">ID</b>} tone="info" title={o('idaas.title')} sub={status.signedIn ? status.domain : o('idaas.sub')}>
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

/** The logs page's 「角色：Monitoring ▾」: the role SLS uses now; picking another switches to it for every search. */
export function IdaasRoleChip(props: { current: { arn: string; accountName: string }; onSwitched(): void }): ReactElement {
  const [open, setOpen] = useState(false)
  const [roles, setRoles] = useState<IdaasRole[] | null>(null)
  const change = (next: boolean): void => {
    setOpen(next)
    if (next) listIdaasRoles().then(setRoles).catch((failure: unknown) => { setOpen(false); notify('error', errorText(failure)) })
  }
  const pick = (arn: string): void => {
    setOpen(false)
    if (arn === props.current.arn) return
    selectIdaasRole(arn).then(props.onSwitched).catch((failure: unknown) => notify('error', errorText(failure)))
  }
  return (
    <Pop open={open} onOpenChange={change} testId="sls-role" label={o('sls.role.pick')} title={o('sls.role.auto')} panelClassName="w-[300px] max-w-[90vw]"
      className="flex h-full shrink-0 items-center border-r border-[var(--pg-ly-line-soft)] px-2 hover:bg-card/40"
      trigger={<span className="inline-flex max-w-[200px] items-center gap-1 rounded-round border border-primary bg-[var(--pg-ly-accent-soft)] px-2.5 py-px text-[12px] font-semibold text-[var(--pg-ly-accent-ink)]"><span className="truncate" data-testid="sls-role-name">{o('sls.role.chip', { name: props.current.accountName })}</span><ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" /></span>}>
      {roles === null ? <p className="px-2.5 py-1.5 text-[12.5px] text-muted-foreground">{o('idaas.roles.loading')}</p> : roles.map((role) => (
        <button key={role.arn} type="button" data-choice onKeyDown={arrows} aria-current={role.arn === props.current.arn ? 'true' : undefined} onClick={() => pick(role.arn)} data-testid="sls-role-option"
          className={cn(CHOICE, role.arn === props.current.arn && 'bg-[var(--pg-ly-accent-soft)]')}>
          <span className="min-w-0 flex-1 truncate">{role.accountName} <small className="text-muted-foreground">· {role.templateName}</small></span>
        </button>
      ))}
    </Pop>
  )
}
