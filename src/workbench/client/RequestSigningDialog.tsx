// Turning HMAC on, for the tab's site and environment: pick one of its signing identities, or add
// one. An identity is two values of that pair, so sending, previews and MCP all resolve it the same
// way. What the form saves goes through the adapter (penguinClientApi.ts): the service name into the
// pair's values, the key into Penguin's store on this machine. A stored key is shown in full, as every stored value
// is (the owner's decision of 2026-11-24). With no site and environment chosen there is nowhere to keep a key.
import { useEffect, useState, type FormEvent, type ReactElement, type ReactNode } from 'react'
import { Plus } from 'lucide-react'

import { ConfirmDialog, INPUT, PRIMARY_BUTTON, TEXT_BUTTON } from '../components/page'
import type { ClientEnvironment, ClientRequestDefinition } from './clientApi'
import { ClientEnvironmentPicker } from './ClientEnvironmentPicker'
import { pairListed, type SiteLists } from './siteLists'
import { useSites } from '../sites/sitesApi'
import { settingsRouteHash } from '../settings/settingsRoute'
import { t } from '../lib/i18n'
import { cn } from '../features/workbench/cn'
import { Dropdown } from '../features/workbench/Dropdown'
import { identityNames, requestIdentityId, signingIdentities, signingPlace, TYPED_IDENTITY, validKeyText, validService, type PackageSigning, type SigningIdentity, type SigningNames, type SigningPlace } from './requestSigningForm'

const MONO_INPUT = `${INPUT} font-mono text-[13px]`

export interface RequestSigningDialogProps {
  definition: Pick<ClientRequestDefinition, 'signing_service' | 'signing_key'>
  environments: ClientEnvironment[]
  /** The tab's choice: `SITE/ENV`, or empty. */
  selected: string
  /** Writes one identity for the pair: the service, and a new key when one was typed. False when refused (the reason is already shown). */
  onWriteIdentity(place: SigningPlace, names: SigningNames, service: string, key: string | null): Promise<boolean>
  onSave(signing: PackageSigning): void
  onClose(): void
  /** Whether the keychain holds the pair's key for this variable: a value that says "set" with no key behind it is missing. */
  keySet?(place: SigningPlace, keyName: string): Promise<boolean>
  /** The stored key itself, shown in full beside its name; null when it cannot be read. */
  keyValue?(place: SigningPlace, keyName: string): Promise<string | null>
  /** With both, the environment row is a site · environment picker: a pick switches the tab's pair right here. */
  lists?: SiteLists
  onPickEnvironment?(choice: string): void
}

function Row(props: { label: string; children: ReactNode }): ReactElement {
  return (
    <div className="grid min-h-[34px] grid-cols-[88px_minmax(0,1fr)] items-center gap-x-2">
      <span className="text-[13px] text-muted-foreground">{props.label}</span>
      {props.children}
    </div>
  )
}

function StateWord(props: { identity: SigningIdentity }): ReactElement {
  const { service, key } = props.identity
  const word = !key ? t('hmac.missingKey') : !service ? t('hmac.missingService') : t('hmac.ready')
  return <span className={cn('shrink-0 text-[11px]', key && service ? 'text-muted-foreground' : 'text-warning')}>{word}</span>
}

export function RequestSigningDialog(props: RequestSigningDialogProps): ReactElement {
  const sites = useSites()
  const found = signingPlace(props.environments, props.selected)
  // A pair removed in Settings: the picker shows none (ClientEnvironmentPicker), so the form offers nothing for it either.
  const place = found && props.lists && sites.loaded && sites.error === null && !pairListed(props.lists, found.pair) ? null : found
  const listed = place ? signingIdentities(props.definition, place, props.environments) : []
  // Keys the values say are set but the keychain does not hold (lower-case names), once asked.
  const [absent, setAbsent] = useState<ReadonlySet<string>>(() => new Set())
  const asked = listed.filter((identity) => identity.key !== null && identity.id !== TYPED_IDENTITY).map((identity) => identity.names.key)
  const askedKey = `${place?.label ?? ''}|${asked.join('|')}`
  useEffect(() => {
    const keySet = props.keySet
    if (!place || !keySet || asked.length === 0) return
    let live = true
    // An unreadable keychain is not a missing key: the send says why it cannot sign.
    void Promise.all(asked.map(async (name) => [name, await keySet(place, name).catch(() => true)] as const))
      .then((answers) => { if (live) setAbsent(new Set(answers.filter(([, set]) => !set).map(([name]) => name.toLowerCase()))) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- askedKey stands for the place and the names asked
  }, [askedKey])
  const identities = listed.map((identity) => (identity.key !== null && absent.has(identity.names.key.toLowerCase()) ? { ...identity, key: null } : identity))
  const [choice, setChoice] = useState<string | null>(() => requestIdentityId(props.definition))
  const [adding, setAdding] = useState(() => place !== null && identities.length === 0)
  const [serviceText, setServiceText] = useState<string | null>(null)
  const [keyText, setKeyText] = useState('')
  const [replacing, setReplacing] = useState(false)
  const [busy, setBusy] = useState(false)
  // The adapter threw instead of answering false (an IPC or keychain error): said here, the form stays as typed.
  const [writeFailed, setWriteFailed] = useState(false)
  // Another pair picked here: the form starts over on what that pair holds.
  const [shownFor, setShownFor] = useState(props.selected)
  if (shownFor !== props.selected) {
    setShownFor(props.selected)
    setChoice(requestIdentityId(props.definition))
    setAdding(place !== null && listed.length === 0)
    setServiceText(null)
    setKeyText('')
    setReplacing(false)
  }

  const reset = (): void => {
    setServiceText(null)
    setKeyText('')
    setReplacing(false)
  }
  const chosen = place ? identities.find((identity) => identity.id === choice) ?? null : null
  const current = adding ? null : chosen
  const typed = current?.id === TYPED_IDENTITY
  const service = serviceText ?? (current?.service || (current?.canEditService ? current.suggestedService : '') || '')
  const savedKey = replacing ? null : current?.key ?? null
  // The stored key of the identity on show, read when it is shown: until then (or unreadable) the row says it is set.
  const [shownKey, setShownKey] = useState<{ of: string; value: string } | null>(null)
  const keyOf = savedKey !== null && place && current && current.id !== TYPED_IDENTITY ? `${place.label}|${current.names.key}` : null
  useEffect(() => {
    const keyValue = props.keyValue
    if (keyOf === null || !place || !current || !keyValue) return
    let live = true
    void keyValue(place, current.names.key).then((value) => { if (live && value) setShownKey({ of: keyOf, value }) }).catch(() => undefined)
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyOf stands for the place and the key's name
  }, [keyOf])
  const canEditService = adding || current?.canEditService === true
  const canEditKey = adding || current?.canEditKey === true
  const names = adding ? identityNames(service) : current?.names
  const taken = adding && validService(service) && identities.some((identity) => identity.names.service.toLowerCase() === names?.service.toLowerCase() && (identity.service !== '' || identity.key !== null))
  const serviceProblem = service !== '' && !validService(service) ? t('hmac.serviceBad') : taken ? t('hmac.taken') : null
  const keyProblem = keyText !== '' && !validKeyText(keyText) ? t('hmac.keyBad') : null
  const ready = !busy && place !== null && (typed || (validService(service) && !taken && keyProblem === null && (keyText !== '' || savedKey !== null)))

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (!ready || !place) return
    // Keeps what it holds: a new tab for the package takes this setting.
    if (typed) return props.onSave({ hmac_enabled: true, ...(props.definition.signing_service === undefined ? {} : { signing_service: props.definition.signing_service }), ...(props.definition.signing_key === undefined ? {} : { signing_key: props.definition.signing_key }) })
    const pair = names!
    if (adding || keyText !== '' || service !== (current?.service ?? '')) {
      setBusy(true); setWriteFailed(false)
      let written = false
      try { written = await props.onWriteIdentity(place, pair, service, keyText === '' ? null : keyText) } catch { setWriteFailed(true) } finally { setBusy(false) }
      if (!written) return
      setKeyText('')
    }
    props.onSave({ hmac_enabled: true, signing_service: `{{ ${pair.service} }}`, signing_key: { variable: `{{ ${pair.key} }}` } })
  }

  // Why it cannot be completed here.
  // No site at all (nothing is preset): the picker would be empty, so the way to add one is offered instead.
  const noSites = sites.loaded && sites.error === null && sites.sites.length === 0
  const reason: ReactNode = place ? null : noSites
    ? <>{t('hmac.noSites')} <a className="text-primary hover:underline" href={settingsRouteHash({ section: 'sites' })} onClick={props.onClose} data-testid="client-hmac-go-sites">{t('hmac.goSites')}</a></>
    : t('hmac.choosePlace')
  const options = identities.map((identity) => ({ value: identity.id, label: identity.label, trailing: <StateWord identity={identity} /> }))

  return (
    <ConfirmDialog title={t('hmac.formTitle')} onClose={props.onClose} footer={<>
      <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{t('common.cancel')}</button>
      <button type="submit" form="client-hmac-form" className={PRIMARY_BUTTON} disabled={!ready}>{t('hmac.save')}</button>
    </>}>
      <form id="client-hmac-form" className="flex flex-col gap-2" onSubmit={(event) => void save(event)}>
        <Row label={t('hmac.environment')}>
          {props.lists && props.onPickEnvironment
            ? <ClientEnvironmentPicker lists={props.lists} value={props.selected} onChange={props.onPickEnvironment} testId="client-hmac-place" className="h-[34px]" />
            : <span className="truncate text-sm font-medium" data-testid="client-hmac-environment" title={place?.label}>{place ? place.label : t('env.none')}</span>}
        </Row>
        {place && (
          <Row label={t('hmac.pick')}>
            <div className="flex min-w-0 gap-1.5">
              <Dropdown label={t('hmac.pick')} listLabel={t('hmac.pick')} searchLabel={t('hmac.search')} options={options} value={adding ? '' : choice ?? ''}
                className="h-[34px] min-w-0 flex-1" triggerClassName="text-sm" menuWidth={310}
                createFromSearch={{ label: (text) => t('hmac.createNamed', { name: text }), onCreate: (text) => { reset(); setAdding(true); setServiceText(text) } }}
                onChange={(id) => { setChoice(id); setAdding(false); reset() }}>
                {adding
                  ? <span className="truncate">{t('hmac.newService')}</span>
                  : current
                    ? <><span className="truncate">{current.label}</span><StateWord identity={current} /></>
                    : <span className="truncate text-muted-foreground">{t('hmac.choose')}</span>}
              </Dropdown>
              <button type="button" aria-label={t('hmac.add')} title={t('hmac.add')} aria-pressed={adding} className={cn(TEXT_BUTTON, 'w-[34px] shrink-0 px-0', adding && 'bg-accent')}
                onClick={() => { setAdding(!adding); reset() }}>
                <Plus aria-hidden="true" />
              </button>
            </div>
          </Row>
        )}
        {reason !== null && <p className="text-center text-[13px] text-muted-foreground" data-testid="client-hmac-blocked">{reason}</p>}
        {place && (adding || current) && (
          <>
            <Row label={t('hmac.service')}>
              {canEditService
                ? <input className={MONO_INPUT} aria-label={t('hmac.service')} aria-invalid={serviceProblem !== null} autoFocus={adding} spellCheck={false} autoCorrect="off" value={service} onChange={(event) => setServiceText(event.target.value)} />
                : <span className="truncate font-mono text-[13px]" data-testid="client-hmac-service" title={service}>{service}</span>}
            </Row>
            {serviceProblem !== null && <p role="alert" className="pg-message-in text-xs leading-[18px] text-destructive pl-24">{serviceProblem}</p>}
            <Row label={t('hmac.key')}>
              {savedKey !== null
                ? (
                  <span className="flex min-w-0 items-center justify-between gap-2">
                    {shownKey !== null && shownKey.of === keyOf
                      ? <bdi className="min-w-0 break-all py-1 font-mono text-[12.5px] leading-[1.45]" data-testid="client-hmac-key-state">{shownKey.value}</bdi>
                      : <span className="truncate text-sm" data-testid="client-hmac-key-state">{t('hmac.keySet')}</span>}
                    {canEditKey && !typed && <button type="button" className={TEXT_BUTTON} onClick={() => setReplacing(true)}>{t('hmac.replace')}</button>}
                  </span>
                )
                : (
                  // Plain text while typing, by the owner's rule. What it must be is said under the box, never inside it.
                  <input className={MONO_INPUT} aria-label={t('hmac.key')} aria-invalid={keyProblem !== null} type="text" autoComplete="off" spellCheck={false} autoCorrect="off" disabled={!canEditKey} value={keyText}
                    onChange={(event) => setKeyText(event.target.value.trim().toLowerCase())} />
                )}
            </Row>
            {keyProblem !== null && <p role="alert" className="pg-message-in text-xs leading-[18px] text-destructive pl-24">{keyProblem}</p>}
            {savedKey === null && keyProblem === null && keyText === '' && <p className="pl-24 text-[11px] leading-[14px] text-muted-foreground" data-testid="client-hmac-key-hint">{canEditKey ? t('hmac.keyPlaceholder') : t('hmac.missingKey')}</p>}
            {writeFailed && <p role="alert" className="pg-message-in text-xs leading-[18px] text-destructive pl-24" data-testid="client-hmac-write-failed">{t('hmac.writeFailed')}</p>}
            {canEditKey && savedKey === null && <p className="text-[11px] leading-[14px] text-muted-foreground pl-24" data-testid="client-hmac-own-note">{t('hmac.ownValueNote', { place: place.label })}</p>}
          </>
        )}
      </form>
    </ConfirmDialog>
  )
}
