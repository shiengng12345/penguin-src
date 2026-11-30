// Add Pulsar as the owner approved it (pulsar-connect-v1, 2026-11-27): one paste box that tells the addresses and the
// token apart, an optional look for a Pulsar on this computer, a real five-gate test from Rust, the owner's own site
// and environment (or none, said on purpose), then 「添加并进入」. Masking rules are set in the Pulsar's own settings.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type TextareaHTMLAttributes } from 'react'

import { go, notify, useAction, useUnsavedPrompt } from '../components/page'
import { t, tx } from '../lib/i18n'
import { bindPulsar, findSite, useSites } from '../sites/sitesApi'
import { brokerApi, type BrokerConnectionInput } from './brokerApi'
import { BackToPulsars, BrokerCanvas, tokenTyped } from './BrokerConnections'
import { reasonWords } from './BrokerParts'
import { connectionHref } from './brokerRoutes'
import { connectionDefaults } from './connectionFormDefaults'
import { PulsarGates } from './PulsarGates'
import { breakable, checkDraft, findLocal, hostPort, THROUGH, type DraftCheck } from './pulsarCheck'
import { adminProblem, choose, expiryOf, guessAdminUrls, isAdminUrl, pulsarHost, readPaste, serviceProblem, tokenFacts, type PasteKind } from './pulsarPaste'
import './pulsarConnect.css'

/** Where the admin address came from: typed, guessed from the service host, or found on this computer. */
type AdminFrom = '' | 'you' | 'guess' | 'local'
/** What the paste box recognised. `extra`: more pieces of a kind already taken (the first of each kind is used). */
type Heard = { kind: 'got'; what: PasteKind[]; extra: number } | { kind: 'none' } | null
/** What the look on this computer answered (said under its own button). */
type Local = { kind: 'looking' } | { kind: 'found'; service: boolean; admin: boolean; tried: string[] } | { kind: 'failed'; reason: string } | null
/** The site chosen, NONE for "not bound" on purpose, or null for not chosen yet. */
const NONE = '\u0000none'

const SLOT_OF: Record<PasteKind, string> = { service: 'pulsar-slot-service', admin: 'pulsar-slot-admin', token: 'pulsar-slot-token', readToken: 'pulsar-slot-token' }
const label = (kind: PasteKind): string => (kind === 'readToken' ? t('broker.connect.readTokenAria') : t(`broker.connect.${kind}` as 'broker.connect.service'))
const SERVICE_PROBLEM = { scheme: 'broker.connect.serviceBad', list: 'broker.connect.serviceList', path: 'broker.connect.serviceHost', port: 'broker.connect.servicePort', host: 'broker.connect.serviceHost' } as const
const ADMIN_PROBLEM = { scheme: 'broker.connect.adminBad', list: 'broker.connect.serviceList', path: 'broker.connect.adminPath', port: 'broker.connect.servicePort', host: 'broker.connect.serviceHost' } as const
// No Web Animations (a test DOM) counts as reduced motion: nothing waits for a motion that is not drawn.
const still = (): boolean => typeof Element.prototype.animate !== 'function' || (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches)

export function BrokerAddPulsar(): ReactElement {
  const sites = useSites()
  const [service, setService] = useState('')
  const [admin, setAdmin] = useState('')
  const [adminFrom, setAdminFrom] = useState<AdminFrom>('')
  /** The guess a test found answering, for the service address it was found with. */
  const [foundGuess, setFoundGuess] = useState<{ service: string; admin: string } | null>(null)
  const [token, setToken] = useState('')
  const [readToken, setReadToken] = useState('')
  const [readOpen, setReadOpen] = useState(false)
  const [name, setName] = useState('')
  const [site, setSite] = useState<string | null>(null)
  const [env, setEnv] = useState<string | null>(null)
  const [heard, setHeard] = useState<Heard>(null)
  const [local, setLocal] = useState<Local>(null)
  const [needPlace, setNeedPlace] = useState(false)
  const [testing, setTesting] = useState(false)
  const [result, setResult] = useState<DraftCheck | null>(null)
  const [settled, setSettled] = useState(false)
  const [testError, setTestError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [leaving, setLeaving] = useState<string | null>(null)
  const [landed, setLanded] = useState<Partial<Record<PasteKind, true>>>({})
  const form = useRef<HTMLElement>(null)
  const bind = useRef<HTMLDivElement>(null)
  const testRun = useRef(0)

  const host = pulsarHost(service)
  const guesses = guessAdminUrls(service)
  const foundNow = foundGuess !== null && foundGuess.service === service
  // The admin address follows the service host until the owner types one (or one was found on this computer): the
  // first guess, or the one a test found answering.
  const adminShown = adminFrom === 'you' || adminFrom === 'local' ? admin : foundNow ? foundGuess.admin : guesses[0] ?? ''
  const adminFromShown: AdminFrom = adminFrom === 'you' || adminFrom === 'local' ? adminFrom : host === null ? '' : 'guess'
  const typed = service !== '' || admin !== '' || token !== '' || readToken !== '' || name !== ''
  useUnsavedPrompt(leaving === null && typed)
  // Going in waits for the zoom into the deck (none when motion is reduced).
  useEffect(() => {
    if (leaving === null) return
    const timer = setTimeout(() => go(leaving), still() ? 0 : 650)
    return () => clearTimeout(timer)
  }, [leaving])

  /** Anything that changes what would be tested forgets the last answer. */
  const changed = (): void => { testRun.current += 1; setResult(null); setSettled(false); setTesting(false); setTestError(null) }

  function land(kind: PasteKind, from: HTMLElement | null): void {
    setLanded((now) => ({ ...now, [kind]: true }))
    const slot = document.querySelector<HTMLElement>(`[data-testid="${SLOT_OF[kind]}"]`)
    // The slot's highlight plays again on every landing, without remounting the slot (focus and an open section stay).
    if (slot !== null && slot.classList.contains('got')) { slot.classList.remove('got'); void slot.offsetWidth; slot.classList.add('got') }
    const box = form.current
    if (from === null || slot === null || box === null || still()) return
    const a = box.getBoundingClientRect(), f = from.getBoundingClientRect(), s = slot.getBoundingClientRect()
    const chip = document.createElement('div')
    chip.className = 'pc-fly'
    chip.textContent = label(kind)
    box.append(chip)
    const at = (x: number, y: number): string => `translate(${x}px,${y}px)` // i18n-ignore: a CSS transform
    const to = at(s.left - a.left + 40, s.top - a.top + 8)
    chip.animate([{ transform: at(f.left - a.left + 14, f.top - a.top + 10) }, { transform: to, opacity: 1, offset: .8 }, { transform: to, opacity: 0 }], { duration: 520, easing: 'cubic-bezier(.5,0,.2,1)' }).onfinish = () => chip.remove()
  }

  function take(text: string, from: HTMLElement | null): void {
    // One piece of each kind is used (the first, or a JWT over an opaque string); the others are said, never swapped in.
    const found = readPaste(text)
    const first = choose(found)
    setHeard(first.size > 0 ? { kind: 'got', what: [...first.keys()], extra: found.length - first.size } : text.trim() ? { kind: 'none' } : null)
    if (first.size === 0) return
    for (const [kind, value] of first) {
      if (kind === 'service') { setService(value.trim()); if (adminFrom === 'local') setAdminFrom('') }
      if (kind === 'admin') { setAdmin(value); setAdminFrom('you') }
      if (kind === 'token') setToken(tokenTyped(value))
      if (kind === 'readToken') { setReadToken(tokenTyped(value)); setReadOpen(true) }
      land(kind, from)
    }
    changed()
  }

  async function lookLocally(button: HTMLElement): Promise<void> {
    setLocal({ kind: 'looking' })
    try {
      const found = await findLocal()
      setLocal({ kind: 'found', service: found.serviceUrl !== null, admin: found.adminUrl !== null, tried: found.tried })
      if (found.serviceUrl !== null) { setService(found.serviceUrl); land('service', button) }
      if (found.adminUrl !== null) { setAdmin(found.adminUrl); setAdminFrom('local'); land('admin', button) }
      if (found.serviceUrl !== null || found.adminUrl !== null) changed()
    } catch (error) {
      setLocal({ kind: 'failed', reason: error instanceof Error ? error.message : String(error) })
    }
  }

  async function test(): Promise<void> {
    if (host === null) return
    const mine = ++testRun.current
    setResult(null)
    setSettled(false)
    setTestError(null)
    setTesting(true)
    // The timeout and certificate check the saved connection will use, so the test tests what is saved.
    const { timeoutMs, tlsVerify } = connectionDefaults()
    // A guess: the other guesses are tried after it, in order, while it does not answer. A typed one is tried alone.
    const guessing = adminFromShown === 'guess'
    const adminFallbacks = guessing ? guesses.filter((url) => url !== adminShown) : []
    try {
      const answer = await checkDraft({ serviceUrl: service.trim(), adminUrl: adminShown.trim(), adminFallbacks, token, readToken, timeoutMs, tlsVerify })
      if (testRun.current !== mine) return
      setResult(answer)
      // A test that reached the admin address has the word on a guess: the one that answered is filled in and kept
      // while the service address stays; none answering, what an earlier test found is taken back.
      if (guessing && answer.stages.some((stage) => stage.key === 'tenants')) setFoundGuess(answer.adminAnswered ? { service, admin: answer.adminUrl } : null)
    } catch (error) {
      if (testRun.current === mine) setTestError(error instanceof Error ? error.message : String(error))
    } finally {
      if (testRun.current === mine) setTesting(false)
    }
  }

  const sitesList = sites.sites
  const chosenSite = site === null || site === NONE ? undefined : findSite(sitesList, site)
  const bound = site === NONE || (chosenSite !== undefined && env !== null)
  // A single token the test showed cannot send is kept as the read token only: read-only, as the button says.
  const sendRefused = result?.canSend === false && token !== '' && readToken === ''
  const readOnlySave = sendRefused || (token === '' && readToken !== '')
  const create = useAction((input: BrokerConnectionInput) => brokerApi.createConnection({}, input, sendRefused ? { send: '', read: token } : { send: token, read: readToken }), {
    onDone: (connection) => {
      // Before anything is awaited: a second press while the place is bound adds nothing.
      setAdding(true)
      const place = chosenSite !== undefined && env !== null ? { site: chosenSite.key, env } : null
      // The Pulsar is stored whatever happens to its place: a place that could not be bound is said, and set in its settings.
      const binding = place === null ? Promise.resolve() : bindPulsar(connection.id, place).then(() => undefined, (error: unknown) => notify('error', error instanceof Error ? error.message : String(error)))
      void binding.then(() => {
        notify('success', t('broker.pulsar.added', { name: connection.name }))
        setLeaving(connectionHref(connection.id))
      })
    },
  })

  const adminOk = isAdminUrl(adminShown)
  const ready = host !== null && adminOk
  const passed = result !== null && THROUGH.has(result.outcome)
  const driving = result !== null && !settled
  const add = (): void => {
    if (!ready || adding) return
    if (!bound) {
      setNeedPlace(true)
      bind.current?.scrollIntoView?.({ behavior: still() ? 'auto' : 'smooth', block: 'center' })
      // Said, not only shown: the note is an alert, and focus goes to the first place to pick.
      bind.current?.querySelector<HTMLButtonElement>('.pc-chip')?.focus({ preventScroll: true })
      return
    }
    void create.run({ name: name.trim() || host.host, environment: 'unknown', service_url: service.trim(), admin_url: adminShown.trim(), mask_rules: [] })
  }

  const facts = useMemo(() => (token === '' ? null : tokenFacts(token)), [token])
  const expiry = facts?.expiresAt == null ? null : expiryOf(facts.expiresAt, Date.now())
  const tags = chosenSite !== undefined && env !== null ? [chosenSite.key, env] : []
  const missing = host === null ? t('broker.connect.missService') : !adminOk ? t('broker.connect.missAdmin') : !bound ? t('broker.connect.missPlace') : passed ? '' : t('broker.connect.ready')
  // Only a test that reached the admin address can say whether a guess answered; one that stopped before it (or none
  // since) leaves the word with a guess found answering for this service address.
  const reachedAdmin = result !== null && result.stages.some((stage) => stage.key === 'tenants')
  const adminConfirmed = reachedAdmin ? result.adminAnswered : foundNow
  const adminRefused = reachedAdmin && !adminConfirmed
  const adminSlot = !adminOk ? (adminShown ? ' err' : '') : adminFromShown === 'guess' && !adminConfirmed ? (adminRefused ? ' err' : ' warn') : ' has'
  const adminNote = !adminShown ? (host === null ? t('broker.connect.adminWait') : '') : !adminOk ? null
    : adminFromShown === 'local' ? t('broker.connect.adminLocal') : adminFromShown === 'guess' ? (adminConfirmed ? t('broker.connect.adminFound') : adminRefused ? t('broker.connect.adminGuessNo') : t(guesses.length > 1 ? 'broker.connect.adminGuessThen' : 'broker.connect.adminGuess')) : t('broker.connect.adminYours')
  const problem = serviceProblem(service)
  // What each gate will look at, from what is typed now.
  const plan = [
    host === null ? t('broker.connect.gw.host') : breakable(hostPort(host.host, host.port)),
    host === null ? t('broker.connect.gw.tls') : host.tls ? t('broker.connect.encrypted') : t('broker.connect.planPlain'),
    token === '' && readToken === '' ? (host === null ? t('broker.connect.gw.login') : t('broker.connect.planNoToken')) : facts?.subject ? t('broker.connect.subject', { who: facts.subject }) : t('broker.connect.planToken'),
    adminShown === '' ? t('broker.connect.gw.tenants') : breakable(adminShown),
    t('broker.connect.gw.access'),
  ]

  return (
    <BrokerCanvas testId="broker-connection-form" centred>
      <div className="mx-auto w-full max-w-[1340px] px-5 pb-10 pt-4 max-md:px-3">
        <main className="pg-pc pc" data-testid="broker-add-pulsar-page">
          <header className="pc-top"><BackToPulsars /><h1>{t('broker.pulsar.add')}</h1></header>

          <PulsarGates
            host={host}
            hasToken={token !== '' || readToken !== ''}
            plate={host === null ? null : { name: name.trim() || host.host, tags }}
            idle={host === null ? t('broker.connect.idleEmpty') : ready ? t('broker.connect.idleReady') : t('broker.connect.idleAdmin')}
            plan={plan}
            running={testing}
            result={result}
            failed={testError}
            leaving={leaving !== null}
            onSettled={() => setSettled(true)}
          />

          <section className="pc-form" ref={form} style={{ position: 'relative' }}>
            <h2>{t('broker.connect.pasteTitle')}</h2>
            <p className="sub">{t('broker.connect.pasteSub')}</p>
            <div className="pc-paste">
              <span>{t('broker.connect.pasteHere')}</span>
              <textarea
                data-testid="pulsar-paste" spellCheck={false} autoComplete="off" aria-label={t('broker.connect.pasteAria')} defaultValue=""
                onPaste={(event) => { event.preventDefault(); take(event.clipboardData.getData('text'), event.currentTarget) }}
                onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); take(event.currentTarget.value, event.currentTarget); event.currentTarget.value = '' } }}
              />
              <kbd>⌘V</kbd>
            </div>
            <HeardLine heard={heard} />
            <p className="pc-local">
              {t('broker.connect.localAsk')}
              <button type="button" data-testid="pulsar-find-local" disabled={local?.kind === 'looking'} onClick={(event) => { void lookLocally(event.currentTarget) }}>{t('broker.connect.localButton')}</button>
              <span>{t('broker.connect.localNote')}</span>
            </p>
            <LocalLine local={local} />

            <div className="pc-slots">
              <div className={`pc-slot${host !== null ? ' has' : service ? ' err' : ''}${landed.service ? ' got' : ''}`} data-testid="pulsar-slot-service">
                <i className="dot" />
                <label htmlFor="pc-service">{t('broker.connect.service')} <span>{t('broker.connect.serviceHint')}</span></label>
                {/* Every field shows its whole value as typed (owner's rule): a long one wraps, never cut. */}
                <Grow id="pc-service" data-testid="broker-connection-service" value={service}
                  onChange={(event) => { setService(event.target.value.trim()); if (adminFrom === 'local') setAdminFrom(''); changed() }} />
                <div className="pc-facts">
                  {host !== null && <>
                    <span>{tx('broker.connect.host', { host: <b>{host.host}</b> })}</span>
                    <span>{tx('broker.connect.port', { port: <b>{host.port}</b> })}</span>
                    <span className={host.tls ? 'g' : 'w'}>{host.tls ? t('broker.connect.encrypted') : t('broker.connect.plain')}</span>
                  </>}
                  {problem !== null && <span className="e">{t(SERVICE_PROBLEM[problem])}</span>}
                </div>
              </div>
              <div className={`pc-slot${adminSlot}${landed.admin ? ' got' : ''}`} data-testid="pulsar-slot-admin">
                <i className="dot" />
                <label htmlFor="pc-admin">{t('broker.connect.admin')} <span>{t('broker.connect.adminHint')}</span></label>
                {/* Emptied, it goes back to the guess from the service host. */}
                <Grow id="pc-admin" data-testid="broker-connection-admin" value={adminShown}
                  onChange={(event) => { const value = event.target.value.trim(); setAdmin(value); setAdminFrom(value ? 'you' : ''); changed() }} />
                <div className="pc-facts" data-testid="pulsar-admin-note">
                  {adminNote === null ? <span className="e">{t(ADMIN_PROBLEM[adminProblem(adminShown) ?? 'scheme'])}</span>
                    : adminNote !== '' && <span className={adminFromShown === 'guess' && !adminConfirmed ? (adminRefused ? 'e' : 'w') : adminFromShown === 'you' || adminFromShown === '' ? '' : 'g'}>{adminNote}</span>}
                </div>
              </div>
              <div className={`pc-slot${token === '' ? '' : expiry?.tone === 'bad' ? ' err' : ' has'}${landed.token || landed.readToken ? ' got' : ''}`} data-testid="pulsar-slot-token">
                <i className="dot" />
                <label htmlFor="pc-token">{t('broker.connect.token')} <span>{t('broker.connect.tokenHint')}</span></label>
                {/* Shown in full as typed (owner's rule): never a password box. */}
                <Grow id="pc-token" className="tok" data-testid="broker-connection-token" value={token}
                  onChange={(event) => { setToken(tokenTyped(event.target.value)); changed() }} />
                <div className="pc-facts" data-testid="pulsar-token-facts">
                  {token === '' ? (readToken !== '' ? <span className="w">{t('broker.connect.tokenReadOnly')}</span> : host !== null && <span>{t('broker.connect.tokenNone')}</span>)
                    : facts === null ? <span>{t('broker.connect.notJwt')}</span>
                    : <>
                      <span>{tx('broker.connect.subject', { who: <b>{facts.subject ?? t('broker.connect.noSubject')}</b> })}</span>
                      <span className={expiry === null ? '' : expiry.tone === 'bad' ? 'e' : expiry.tone === 'warn' ? 'w' : 'g'}>
                        {expiry === null ? t('broker.connect.neverExpires') : expiry.when === 'ago' ? t('broker.connect.expiredAgo', { days: expiry.days }) : expiry.when === 'today' ? t('broker.connect.expiresToday') : t('broker.connect.expiresIn', { days: expiry.days })}
                      </span>
                    </>}
                </div>
                {/* Open while the owner has it open or it holds a token: emptying it never snaps it shut. */}
                <details className="pc-rt" open={readOpen || readToken !== ''} onToggle={(event) => setReadOpen(event.currentTarget.open)}>
                  <summary>{t('broker.connect.readTokenOpen')}</summary>
                  <Grow className="tok" data-testid="broker-connection-read-token" aria-label={t('broker.connect.readTokenAria')} value={readToken}
                    onChange={(event) => { setReadToken(tokenTyped(event.target.value)); setReadOpen(true); changed() }} />
                  <p>{t('broker.connect.readTokenNote')}</p>
                </details>
              </div>
            </div>

            <div className={`pc-bind${needPlace && !bound ? ' need' : ''}`} ref={bind} data-testid="pulsar-bind">
              <h2>{t('broker.connect.bindTitle')}</h2>
              <div className="pc-rowc">
                <span>{t('broker.connect.site')}</span>
                {sitesList.map((one) => (
                  <button key={one.key} type="button" className="pc-chip" aria-pressed={chosenSite?.key === one.key} data-testid={`pulsar-site-${one.key}`}
                    onClick={() => { setSite(one.key); setEnv(null) }}>{one.key}</button>
                ))}
                <button type="button" className="pc-chip none" aria-pressed={site === NONE} data-testid="pulsar-site-none" onClick={() => { setSite(NONE); setEnv(null) }}>{t('broker.connect.noBind')}</button>
              </div>
              <div className={`pc-rowc${chosenSite === undefined ? ' off' : ''}`}>
                <span>{t('broker.connect.env')}</span>
                {chosenSite?.environments.map((one) => (
                  <button key={one.env} type="button" className="pc-chip" aria-pressed={env === one.env} data-testid={`pulsar-env-${one.env}`} onClick={() => setEnv(one.env)}>{one.env}</button>
                ))}
              </div>
              <p className={`pc-src${needPlace && !bound ? ' need' : ''}`} role={needPlace && !bound ? 'alert' : undefined} data-testid="pulsar-bind-note">
                {needPlace && !bound ? t('broker.connect.bindNeed')
                  : sites.loaded && sitesList.length === 0 ? t('broker.connect.noSites')
                  : chosenSite !== undefined && chosenSite.environments.length === 0 ? t('broker.connect.noEnvs')
                  : t('broker.connect.bindSource')}
              </p>
            </div>
            <div className="pc-namef">
              <label htmlFor="pc-name">{t('broker.connect.name')} <span>{host === null ? t('broker.connect.nameHint') : t('broker.connect.nameHost', { host: host.host })}</span></label>
              <input id="pc-name" data-testid="broker-connection-name" autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />
            </div>

            <div className="pc-acts">
              <span className="miss" data-testid="pulsar-missing">{missing}</span>
              <button type="button" className={`pc-btn${passed ? '' : ' pri'}`} data-testid="pulsar-test" disabled={!ready || testing || driving} onClick={() => { void test() }}>
                {testing || driving ? t('broker.connect.testing') : result !== null || testError !== null ? t('broker.connect.retest') : t('broker.connect.test')}
              </button>
              <button type="button" className={`pc-btn${passed ? ' pri' : ''}`} data-testid="broker-add-save" disabled={!ready || create.busy || adding} onClick={add}>
                {adding ? t('broker.connect.adding') : readOnlySave ? t('broker.connect.addReadOnly') : t('broker.pulsar.addAction')}
              </button>
              {create.error !== null && <span className="err" data-testid="broker-add-problem">{reasonWords(create.error, typeof create.details?.code === 'string' ? create.details.code : null)}</span>}
            </div>
          </section>
        </main>
      </div>
    </BrokerCanvas>
  )
}

/** A one-line field that grows to show its whole value; Enter adds no line. */
function Grow(props: TextareaHTMLAttributes<HTMLTextAreaElement> & { value: string; 'data-testid'?: string }): ReactElement {
  const box = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (el === null) return
    const fit = (): void => {
      el.style.height = 'auto'
      // Not laid out (inside a closed section, or a test DOM): one line, until it is.
      // i18n-ignore: a CSS length
      if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
    }
    fit()
    if (typeof ResizeObserver === 'undefined') return
    const watch = new ResizeObserver(fit)
    watch.observe(el)
    return () => watch.disconnect()
  }, [props.value])
  return (
    <textarea {...props} ref={box} rows={1} spellCheck={false} autoComplete="off" className={`pc-grow${props.className ? ` ${props.className}` : ''}`}
      onKeyDown={(event) => { if (event.key === 'Enter') event.preventDefault(); props.onKeyDown?.(event) }} />
  )
}

function HeardLine(props: { heard: Heard }): ReactElement {
  const heard = props.heard
  if (heard?.kind === 'got') {
    const sep = t('broker.connect.listSep')
    return (
      <p className="pc-heard" role="status" data-testid="pulsar-heard">
        {tx('broker.connect.heard', { what: <>{heard.what.map((kind, i) => <span key={kind}>{i > 0 ? sep : ''}<b>{label(kind)}</b></span>)}</> })}
        {heard.extra > 0 && <small>{t('broker.connect.heardExtra', { count: heard.extra })}</small>}
      </p>
    )
  }
  if (heard?.kind === 'none') return <p className="pc-heard no" role="status" data-testid="pulsar-heard">{t('broker.connect.heardNone')}</p>
  return <p className="pc-heard" role="status" data-testid="pulsar-heard" />
}

/** The look on this computer's answer, under the button that asked. */
function LocalLine(props: { local: Local }): ReactElement {
  const local = props.local
  const sep = t('broker.connect.listSep')
  if (local === null) return <p className="pc-lheard" role="status" data-testid="pulsar-local-heard" />
  if (local.kind === 'looking') return <p className="pc-lheard" role="status" data-testid="pulsar-local-heard">{t('broker.connect.localLooking')}</p>
  if (local.kind === 'failed') return <p className="pc-lheard no" role="status" data-testid="pulsar-local-heard">{t('broker.connect.localFailed', { reason: local.reason })}</p>
  if (!local.service && !local.admin) {
    return (
      <p className="pc-lheard miss" role="status" data-testid="pulsar-local-heard">
        {t('broker.connect.localNone', { tried: local.tried.join(sep) })}<small>{t('broker.connect.localNoneFix')}</small>
      </p>
    )
  }
  const [service, admin] = local.tried.map((at) => at.slice(at.lastIndexOf(':') + 1))
  if (local.service && local.admin) return <p className="pc-lheard" role="status" data-testid="pulsar-local-heard">{tx('broker.connect.localFound', { service: <b>{service}</b>, admin: <b>{admin}</b> })}</p>
  return <p className="pc-lheard" role="status" data-testid="pulsar-local-heard">{t(local.service ? 'broker.connect.localServiceOnly' : 'broker.connect.localAdminOnly')}</p>
}
