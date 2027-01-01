// Settings › AI 与安全 › Lark 登录: status only (owner-approved mock, 2026-11-28; the 允许名单 card is 「谁能用」 now:
// only Lark's availability range). No input anywhere, no app id, no secret: the app is sealed into the build. Two rows
// of two equal cards under the scene head, then the rule. The only actions: 现在确认一次 / 重试, 退出登录, 重新登录.
import { useState, type ReactElement, type ReactNode } from 'react'
import { Check, Clock, Info, Lock, LogOut, Package, Pause, RefreshCw, ShieldCheck, UsersRound, UserRoundCheck, WifiOff, CircleCheck, ExternalLink } from 'lucide-react'

import { ConfirmDialog, PRIMARY_BUTTON, ROW_BUTTON, Sheet, SheetHead, StatusPill, TEXT_BUTTON, type LayerTone } from '../components/page'
import { cn } from '../features/workbench/cn'
import { formatDate } from '../lib/i18n'
import { Avatar } from './LoginGate'
import { beginLogin, recheckLogin, signOut, useLarkLogin, type FieldValue, type LoginStatus } from './loginApi'
import { ago, l, until, useLoginLanguage, type LoginKey } from './login.strings'

const SCOPE_LABELS: Record<string, LoginKey> = {
  offline_access: 'scopes.offline_access',
  'contact:contact.base:readonly': 'scopes.contact_base',
  'contact:user.base:readonly': 'scopes.user_base',
  'contact:user.email:readonly': 'scopes.email',
  'contact:user.phone:readonly': 'scopes.phone',
  'contact:user.employee:readonly': 'scopes.employee',
  'contact:user.department:readonly': 'scopes.department',
  'contact:user.department_path:readonly': 'scopes.department_path',
}

function Row(props: { label: string; children: ReactNode; mark?: ReactNode; testId?: string }): ReactElement {
  return (
    <div className="grid min-h-[34px] grid-cols-[92px_minmax(0,1fr)_auto] items-center gap-2.5 border-t border-[var(--pg-ly-line-soft)] px-4 py-[7px] text-[13px] max-md:grid-cols-[74px_minmax(0,1fr)_auto]" data-testid={props.testId}>
      <span className="text-muted-foreground">{props.label}</span>
      <span className="min-w-0 break-words">{props.children}</span>
      <span className="text-muted-foreground [&>svg]:h-4 [&>svg]:w-4">{props.mark}</span>
    </div>
  )
}

const Sub = (props: { children: ReactNode }): ReactElement => <small className="ml-1 text-xs text-muted-foreground">{props.children}</small>

/** A card field: its value, or why there is none. */
function Value(props: { field: FieldValue; sensitive?: boolean; empty?: ReactNode }): ReactElement {
  const f = props.field
  if (f.state === 'value') return <span>{f.value}{props.sensitive && <Sub>{l('account.sensitive')}</Sub>}</span>
  const [word, sub]: [LoginKey, LoginKey] = f.state === 'scope_missing' ? ['account.scope_missing', 'account.scope_missing_sub'] : f.state === 'hidden' ? ['account.hidden', 'account.hidden_sub'] : ['account.empty', 'account.empty_sub']
  return <span className="text-muted-foreground" data-state={f.state}>{props.empty ?? l(word)}<Sub>{l(sub)}</Sub></span>
}

function Pair(props: { children: ReactNode }): ReactElement {
  return <div className="mb-3.5 grid grid-cols-2 items-stretch gap-3.5 max-lg:grid-cols-1">{props.children}</div>
}

function Card(props: { label: string; icon: ReactNode; tone: LayerTone; sub: string; pill: ReactNode; children: ReactNode; foot: ReactNode; testId: string }): ReactElement {
  return (
    <Sheet label={props.label} className="mb-0 flex h-full flex-col" testId={props.testId}>
      <SheetHead icon={props.icon} tone={props.tone} title={props.label} sub={props.sub}>{props.pill}</SheetHead>
      <div className="flex-1">{props.children}</div>
      <div className="flex min-h-[52px] flex-wrap items-center gap-2 border-t border-[var(--pg-ly-line-soft)] px-4 py-2.5 text-xs text-muted-foreground">{props.foot}</div>
    </Sheet>
  )
}

function Rule(props: { icon: ReactNode; ok?: boolean; title: string; children: string }): ReactElement {
  return (
    <li className="flex items-start gap-2.5">
      <span aria-hidden="true" className={cn('mt-0.5 shrink-0 [&>svg]:h-4 [&>svg]:w-4', props.ok ? 'text-[var(--pg-ly-ok-ink)]' : 'text-muted-foreground')}>{props.icon}</span>
      <span><b className="font-semibold">{props.title}</b>{props.children}</span>
    </li>
  )
}

function Hero(props: { status: LoginStatus; now: number }): ReactElement {
  const { status, now } = props
  const identity = status.identity
  const grace = status.phase === 'grace'
  const name = identity ? `${identity.name ?? ''}${identity.enName ? `（${identity.enName}）` : ''}` : ''
  const hours = status.validUntil ? Math.max(0, Math.round((status.validUntil - now) / 3_600_000)) : 0
  const tone = grace ? 'text-[var(--pg-ly-warn-ink)]' : 'text-[var(--pg-ly-ok-ink)]'
  return (
    <section className="pg-ly-sheet mb-3.5 flex items-center gap-6 px-6 py-5 max-md:flex-col max-md:items-start max-md:gap-4 max-md:px-4" aria-label={l('settings.label')} data-testid="lark-settings-hero" data-phase={status.phase}>
      <div className={cn('relative grid h-[112px] w-[112px] shrink-0 place-items-center', tone)} aria-hidden="true">
        {[1, 2, 3].map((ring) => <span key={ring} className="pg-ly-ring" data-n={ring} data-live={grace ? undefined : ''} />)}
        <Avatar src={identity?.avatar ?? null} name={identity?.name ?? null} className="relative h-[84px] w-[84px] text-[30px] shadow-[0_0_0_4px_var(--pg-ly-sheet),0_0_0_7px_currentColor]" />
        <span className={cn('absolute bottom-3 right-3 grid h-7 w-7 place-items-center rounded-round border-[3px] border-[var(--pg-ly-sheet)] text-white', grace ? 'bg-warning' : 'bg-success')}>{grace ? <WifiOff className="h-3.5 w-3.5" /> : <Check className="h-3.5 w-3.5" strokeWidth={3} />}</span>
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-xs text-muted-foreground">{l('settings.label')}</div>
        <h1 className={cn('pg-ly-display text-[26px] font-bold leading-tight', tone)} data-testid="lark-settings-status">{l(grace ? 'settings.grace' : 'settings.signed_in')}</h1>
        <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-foreground">
          <span>{identity && (grace
            ? l('settings.grace_line', { name, time: formatDate(new Date(identity.verifiedAt), { timeStyle: 'short' }), hours })
            : `${l('settings.line', { name, ago: ago(identity.verifiedAt, now) })}${identity.missingScopes.length > 0 ? ` · ${l('settings.missing_line', { count: identity.missingScopes.length })}` : ''}`)}</span>
          {status.nextCheckAt && (
            <span className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="lark-settings-next">
              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
              {grace ? l('settings.retry_next', { time: until(status.nextCheckAt, now) }) : l('settings.next', { time: formatDate(new Date(status.nextCheckAt), { timeStyle: 'short' }) })}
            </span>
          )}
        </p>
      </div>
    </section>
  )
}

export function LarkLoginSection(props: { now?: number } = {}): ReactElement {
  useLoginLanguage()
  const status = useLarkLogin()
  const now = props.now ?? Date.now()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = (action: () => Promise<void>) => async (): Promise<void> => {
    setBusy(true); setError(null)
    try { await action() } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)) } finally { setBusy(false) }
  }
  if (!status || !status.identity) {
    return <p className="text-sm text-muted-foreground" data-testid="lark-settings-none">{l('settings.not_set_up')}</p>
  }
  const identity = status.identity
  const p = identity.profile
  const grace = status.phase === 'grace'
  const missing = new Set(identity.missingScopes)
  const granted = identity.scope.split(/\s+/).filter(Boolean)
  const added = granted.includes(status.addedByLark)
  const department = p.department.state === 'empty' && p.departmentIds.length > 0
    ? <span className="text-muted-foreground">{l('account.no_dept_name')}<Sub>{p.departmentIds.join(', ')}</Sub></span>
    : <Value field={p.department} />
  return (
    <div data-testid="lark-settings">
      <Hero status={status} now={now} />
      <Pair>
        <Card label={l('account.title')} icon={<UserRoundCheck />} tone="neutral" sub={l('account.sub')} testId="lark-settings-account"
          pill={<StatusPill tone={grace ? 'warn' : 'ok'} dot>{l(grace ? 'account.unreachable' : 'account.confirmed')}</StatusPill>}
          foot={<>
            <button type="button" className={cn(TEXT_BUTTON, 'h-8')} disabled={busy} onClick={() => void run(recheckLogin)()} data-testid="lark-settings-recheck"><RefreshCw />{l(grace ? 'gate.retry_now' : 'account.recheck')}</button>
            <span className="flex-1" />
            <button type="button" className={cn(TEXT_BUTTON, 'h-8')} disabled={busy} onClick={() => setConfirming(true)} data-testid="lark-settings-sign-out"><LogOut />{l('account.sign_out')}</button>
          </>}>
          <Row label={l('account.name')}>{identity.name}{identity.enName && <Sub>{identity.enName}</Sub>}</Row>
          <Row label={l('account.email')}><Value field={p.email} /></Row>
          <Row label={l('account.mobile')}><Value field={p.mobile} sensitive /></Row>
          <Row label={l('account.employee_no')}><Value field={p.employeeNo} /></Row>
          <Row label={l('account.department')}>{department}</Row>
          <Row label={l('account.job_title')}><Value field={p.jobTitle} /></Row>
          <Row label={l('account.manager')}><Value field={p.manager} /></Row>
          <Row label={l('account.tenant')}>{l('account.locked')}<Sub>{l('account.locked_sub', { tail: status.tenantTail ?? '' })}</Sub></Row>
          <Row label={l('account.verified')}>{formatDate(new Date(identity.verifiedAt), { dateStyle: 'medium', timeStyle: 'short' })}
            {p.contactCode != null && p.fetchedAt != null && <Sub>{l('account.contact_code', { time: formatDate(new Date(p.fetchedAt), { timeStyle: 'short' }), code: p.contactCode })}</Sub>}</Row>
        </Card>
        <Card label={l('app.title')} icon={<Package />} tone="neutral" sub={l('app.sub')} testId="lark-settings-app"
          pill={<StatusPill tone="ok" dot>{l('app.built_in')}</StatusPill>} foot={<span>{l('app.foot')}</span>}>
          <Row label={l('app.brand')}>Lark<Sub>larksuite.com</Sub></Row>
          <Row label={l('app.app')}>{l('app.app_value')}<Sub>{l('app.app_sub')}</Sub></Row>
          <Row label={l('app.secret')} mark={<Lock />}>{l('app.secret_value')}<Sub>{l('app.secret_sub')}</Sub></Row>
          <Row label={l('app.rotate')}>{l('app.rotate_value')}</Row>
          <Row label={l('app.fill')}>{l('app.fill_value')}</Row>
        </Card>
      </Pair>
      <Pair>
        <Card label={l('scopes.title')} icon={<ShieldCheck />} tone="neutral" sub={l('scopes.sub', { count: status.requestedScopes.length })} testId="lark-settings-scopes"
          pill={missing.size > 0 ? <StatusPill tone="warn" dot>{l('scopes.missing', { count: missing.size })}</StatusPill> : <StatusPill tone="ok" dot>{l('scopes.all', { count: status.requestedScopes.length })}</StatusPill>}
          foot={missing.size > 0
            ? <><span>{l('scopes.foot_missing')}</span><span className="flex-1" /><button type="button" className={cn(TEXT_BUTTON, 'h-8')} disabled={busy} onClick={() => void run(beginLogin)()} data-testid="lark-settings-sign-in-again"><ExternalLink />{l('scopes.sign_in_again')}</button></>
            : <span>{l('scopes.foot')}</span>}>
          {status.requestedScopes.map((scope) => (
            <Row key={scope} label={SCOPE_LABELS[scope] ? l(SCOPE_LABELS[scope]!) : scope} testId={`lark-scope-${scope}`}
              mark={missing.has(scope) ? <StatusPill tone="neutral">{l('scopes.not_given')}</StatusPill> : <Check className="text-[var(--pg-ly-ok-ink)]" />}>
              <span className={cn('break-all font-mono text-[12.5px]', missing.has(scope) && 'text-muted-foreground')}>{scope}</span>
            </Row>
          ))}
          {added && (
            <Row label={l('scopes.added')} mark={<Check className="text-[var(--pg-ly-ok-ink)]" />}>
              <span className="break-all font-mono text-[12.5px]">{status.addedByLark}</span><Sub>{l('scopes.added_sub')}</Sub>
            </Row>
          )}
          {identity.statusMessage && (
            <div className="mx-4 my-2.5 rounded-control bg-[var(--pg-ly-well)] px-3 py-2 text-xs" data-testid="lark-settings-status-message">
              <b>{l('scopes.message')}</b><span className="text-muted-foreground">{l('scopes.message_sub')}</span><br />{identity.statusMessage}
            </div>
          )}
        </Card>
        <Card label={l('who.title')} icon={<UsersRound />} tone="neutral" sub={l('who.sub')} testId="lark-settings-who"
          pill={<StatusPill tone="info" dot>{l('who.pill')}</StatusPill>} foot={<span>{l('who.change_value')}</span>}>
          <Row label={l('who.rule')}>{l('who.rule_value')}<Sub>{l('who.rule_sub')}</Sub></Row>
          <Row label={l('who.change')}>{l('who.change_value')}</Row>
          <Row label={l('who.removed')}>{l('who.removed_value')}<Sub>{l('who.removed_sub')}</Sub></Row>
          <Row label={l('who.app')}>{l('who.app_value')}<Sub>{l('who.app_sub')}</Sub></Row>
          <div className="mx-4 my-3 flex items-start gap-2 rounded-control bg-[var(--pg-ly-well)] px-3 py-2.5 text-xs text-muted-foreground"><Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />{l('who.note')}</div>
        </Card>
      </Pair>
      <Sheet label={l('rules.title')} testId="lark-settings-rules">
        <SheetHead icon={<ShieldCheck />} tone="neutral" title={l('rules.title')} />
        <ul className="flex flex-col gap-2 px-4 pb-4 text-sm">
          <Rule icon={<CircleCheck />} ok title={l('rules.authorized')}>{l('rules.authorized_text')}</Rule>
          <Rule icon={<CircleCheck />} ok title={l('rules.tenant')}>{l('rules.tenant_text')}</Rule>
          <Rule icon={<CircleCheck />} ok title={l('rules.scopes')}>{l('rules.scopes_text')}</Rule>
          <Rule icon={<UsersRound />} title={l('rules.who')}>{l('rules.who_text')}</Rule>
          <Rule icon={<Clock />} title={l('rules.recheck')}>{l('rules.recheck_text')}</Rule>
          <Rule icon={<Pause />} title={l('rules.locked')}>{l('rules.locked_text')}</Rule>
          <Rule icon={<Info />} title={l('rules.honest')}>{l('rules.honest_text')}</Rule>
        </ul>
      </Sheet>
      {error && <p role="alert" className="mb-3 rounded-control bg-destructive/10 px-3 py-2 text-sm text-destructive" data-testid="lark-settings-error">{error}</p>}
      {confirming && <SignOutConfirm onClose={() => setConfirming(false)} />}
    </div>
  )
}

/** 退出 Lark 登录？ — the one popup (centred, never a drawer). */
export function SignOutConfirm(props: { onClose(): void }): ReactElement {
  useLoginLanguage()
  const [busy, setBusy] = useState(false)
  const out = async (): Promise<void> => {
    setBusy(true)
    try { await signOut() } finally { setBusy(false); props.onClose() }
  }
  return (
    <ConfirmDialog title={l('confirm.title')} onClose={props.onClose}
      footer={<>
        <button type="button" className={ROW_BUTTON} onClick={props.onClose}>{l('confirm.cancel')}</button>
        <button type="button" className={cn(PRIMARY_BUTTON, 'h-7 bg-destructive text-xs hover:bg-destructive/85')} disabled={busy} onClick={() => void out()} data-testid="lark-sign-out-confirm">{l('confirm.ok')}</button>
      </>}>
      <p>{l('confirm.body')}</p>
      <p className="text-muted-foreground">{l('confirm.body2')}</p>
    </ConfirmDialog>
  )
}
