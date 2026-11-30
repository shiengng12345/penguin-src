// 添加机器人 / 修改: a centred popup in three steps (docs/upgrade/mocks/bot-add.html). ① the kind, two cards with what
// each can and cannot do; ② its fields, all empty (nothing is preset): a group bot's address is checked as it is typed
// (the same rule as the backend's `webhook_url`), its security settings fold away; ③ a real test: a group bot sends
// one test message (as 「发一条测试消息」 does), an app bot asks Lark for itself with its ID and Secret. The bot is
// saved before the test: a failed test can go back to fix it (the same bot is changed) or keep it as it is.
import { useEffect, useRef, useState, type CSSProperties, type ReactElement } from 'react'
import { ChevronRight, Lightbulb, Lock, MessagesSquare, Monitor } from 'lucide-react'

import { cn } from '../features/workbench/cn'
import { errorText } from '../vault/opsApi'
import { botCreate, botTest, botTestSend, botUpdate, type BotDetail, type BotKind, type Draft, type Platform } from './botsApi'
import { b } from './bots.strings'
import { testText } from './BotCreds'
import { BotPopup, LarkCard, saveError } from './parts'

const HOSTS = { 'open.larksuite.com': 'lark', 'open.feishu.cn': 'feishu' } as const

/** A Lark / Feishu group bot address, by the backend's rule (`bots::webhook_url`): https, exactly a Lark or Feishu
 *  open host, `/open-apis/bot/v2/hook/<token>` and nothing else. Which of the two it is; null: not one. */
export function webhookPlatform(raw: string): Platform | null {
  const text = raw.trim()
  if (text.length > 512 || /[\s\\\p{Cc}?#@]/u.test(text) || !/^https:\/\//i.test(text)) return null
  let url: URL
  try { url = new URL(text) } catch { return null }
  const host = HOSTS[url.hostname as keyof typeof HOSTS]
  if (url.protocol !== 'https:' || !host || url.port !== '' || url.username !== '' || url.password !== '') return null
  const parts = url.pathname.split('/').slice(1)
  const token = parts[4] ?? ''
  const ok = parts.length === 5 && parts[0] === 'open-apis' && parts[1] === 'bot' && parts[2] === 'v2' && parts[3] === 'hook' && /^[A-Za-z0-9_-]{8,128}$/.test(token)
  return ok ? host : null
}

/** How long the spark takes to cross: the result is said when it lands (at once where motion is reduced). */
const flight = (): number => (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: no-preference)').matches ? 1150 : 0)

type Test = { s: 'run' } | { s: 'ok'; sub: string; card: boolean } | { s: 'fail'; why: string }

function Field(props: { label: string; id: string; help?: string; children: ReactElement }): ReactElement {
  return (
    <div className="pg-bot-field">
      <label htmlFor={props.id}>{props.label}</label>
      {props.children}
      {props.help && <small>{props.help}</small>}
    </div>
  )
}

function Input(props: { id: string; value: string; onChange(value: string): void; mono?: boolean; testId: string; onBlur?(): void; onPaste?(): void }): ReactElement {
  return <input id={props.id} type="text" value={props.value} onChange={(event) => props.onChange(event.target.value)} onBlur={props.onBlur} onPaste={props.onPaste}
    data-mono={props.mono ? '' : undefined} data-testid={props.testId} spellCheck={false} autoComplete="off" />
}

const CONFETTI = ['var(--bot-accent)', 'var(--bot-ok)', '#f5b942', '#e86fb0']

export function BotForm(props: { bot?: BotDetail; onClose(): void; onSaved(bot: BotDetail): void }): ReactElement {
  const editing = props.bot
  const saved0 = editing?.config
  const [step, setStep] = useState<1 | 2 | 3>(editing ? 2 : 1)
  const [back, setBack] = useState(false)
  const [kind, setKind] = useState<BotKind | null>(saved0?.kind ?? null)
  const [name, setName] = useState(editing?.name ?? '')
  const [url, setUrl] = useState(saved0?.kind === 'webhook' ? saved0.url : '')
  const [urlSeen, setUrlSeen] = useState(saved0?.kind === 'webhook')
  const [secret, setSecret] = useState(saved0?.kind === 'webhook' ? saved0.secret ?? '' : '')
  const [keyword, setKeyword] = useState(saved0?.kind === 'webhook' ? saved0.keyword ?? '' : '')
  const [more, setMore] = useState(saved0?.kind === 'webhook' && Boolean(saved0.secret || saved0.keyword))
  const [platform, setPlatform] = useState<Platform | ''>(saved0?.kind === 'app' ? saved0.platform : '')
  const [appId, setAppId] = useState(saved0?.kind === 'app' ? saved0.appId : '')
  const [appSecret, setAppSecret] = useState(saved0?.kind === 'app' ? saved0.appSecret : '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // The bot as saved in this popup: a second try after 回去改 changes it, never adds another.
  const [saved, setSaved] = useState<BotDetail | null>(editing ?? null)
  const [test, setTest] = useState<Test>({ s: 'run' })
  const live = useRef(true)
  useEffect(() => () => { live.current = false }, [])

  const host = webhookPlatform(url)
  const urlState = url.trim() === '' ? undefined : host ? 'good' : urlSeen ? 'bad' : undefined
  const go = (next: 1 | 2 | 3, backwards = false): void => { setBack(backwards); setStep(next); setError(null) }
  const ready = kind === 'webhook' ? host !== null && name.trim() !== '' && !busy : kind === 'app' && !busy

  const runTest = async (bot: BotDetail): Promise<void> => {
    setTest({ s: 'run' })
    const landed = new Promise((done) => setTimeout(done, flight()))
    let outcome: Test
    try {
      if (bot.config.kind === 'webhook') {
        const result = await botTestSend(bot.id, testText(bot.config.keyword))
        outcome = result.status === 'sent' ? { s: 'ok', sub: b('add.ok_webhook'), card: true }
          : { s: 'fail', why: result.status === 'unknown' ? b('send.unknown') : result.error ? errorText(result.error) : b('send.failed') }
      } else {
        const result = await botTest(bot.id)
        outcome = result.status === 'ok' ? { s: 'ok', sub: result.profile?.name ? b('add.ok_app_named', { name: result.profile.name }) : b('test.ok_note'), card: false }
          : { s: 'fail', why: result.error ? errorText(result.error) : b('test.failed') }
      }
    } catch (failure) { outcome = { s: 'fail', why: errorText(failure) } }
    await landed
    if (live.current) setTest(outcome)
  }

  const save = async (): Promise<void> => {
    if (kind === null) return
    if (kind === 'app' && platform === '') { setError(b('drawer.pick_platform')); return }
    const draft: Draft = {
      name,
      config: kind === 'webhook'
        ? { kind, url: url.trim(), secret: secret.trim() || null, keyword: keyword.trim() || null }
        : { kind, platform: platform as Platform, appId, appSecret, listen: saved?.config.kind === 'app' ? saved.config.listen : false },
    }
    setBusy(true); setError(null)
    let bot: BotDetail
    try {
      bot = saved ? await botUpdate(saved.id, saved.revision, draft) : await botCreate(draft)
    } catch (failure) {
      setError(saveError(failure)); setBusy(false)
      return
    }
    setBusy(false)
    setSaved(bot)
    props.onSaved(bot)
    go(3)
    void runTest(bot)
  }

  const title = editing ? b('drawer.edit_title', { name: editing.name }) : b('drawer.add_title')
  const steps = editing ? null : (
    <div className="pg-bot-steps" aria-hidden="true">{[1, 2, 3].map((n) => <b key={n} data-done={n <= step ? '' : undefined} />)}</div>
  )
  const foot = (primary: ReactElement): ReactElement => (
    <div className="pg-bot-pop-foot">
      {!editing && <button type="button" className="pg-bot-b" onClick={() => go(1, true)} data-testid="bot-form-back">{b('add.back')}</button>}
      <span className="sp" />
      {primary}
    </div>
  )
  const kindCard = (value: BotKind): ReactElement => (
    <button type="button" className="pg-bot-kindcard" onClick={() => { setKind(value); go(2) }} data-testid={`bot-kind-${value}`}>
      <div className="art" aria-hidden="true">
        <svg viewBox="0 0 150 60">
          <rect className="pg-bot-art-node" x="4" y="18" width="30" height="24" rx="7" />
          <text className="pg-bot-art-lbl" x="4" y="56">Penguin</text>
          {value === 'webhook' ? <>
            <path className="pg-bot-art-flow" d="M36 30H112" />
            <rect className="pg-bot-art-node" x="114" y="18" width="30" height="24" rx="7" />
            <text className="pg-bot-art-lbl" x="114" y="56">{b('add.one_group')}</text>
          </> : <>
            <path className="pg-bot-art-flow" d="M36 30C70 30 80 10 112 10M36 30H112M36 30C70 30 80 50 112 50" />
            <rect className="pg-bot-art-node" x="114" y="2" width="30" height="16" rx="5" />
            <rect className="pg-bot-art-node" x="114" y="22" width="30" height="16" rx="5" />
            <rect className="pg-bot-art-node" x="114" y="42" width="30" height="16" rx="5" />
          </>}
          <circle className="pg-bot-art-dot" cx="38" cy="30" r="4" />
        </svg>
      </div>
      <h3>{b(value === 'webhook' ? 'kind.webhook' : 'kind.app')}</h3>
      <p>{b(value === 'webhook' ? 'add.webhook_lead' : 'add.app_lead')}</p>
      <ul>
        {value === 'webhook'
          ? <><li>{b('add.webhook_pro1')}</li><li>{b('add.webhook_pro2')}</li><li data-no="">{b('add.webhook_con')}</li></>
          : <><li>{b('add.app_pro1')}</li><li>{b('add.app_pro2')}</li><li data-no="">{b('add.app_con')}</li></>}
      </ul>
    </button>
  )

  let view: ReactElement
  if (step === 1) {
    view = (
      <section className="pg-bot-view" data-back={back ? '' : undefined} key="1" data-testid="bot-form-step-1">
        <p className="pg-bot-lead">{b('add.pick_lead')}</p>
        <div className="pg-bot-kinds" role="group" aria-label={b('drawer.kind')}>{kindCard('webhook')}{kindCard('app')}</div>
      </section>
    )
  } else if (step === 2 && kind === 'webhook') {
    view = (
      <section className="pg-bot-view" data-back={back ? '' : undefined} key="2w" data-testid="bot-form-step-2">
        <Field label={b('add.url')} id="bot-url" help={b('add.url_help')}>
          <div className="pg-bot-inp" data-v={urlState}>
            <Input id="bot-url" value={url} onChange={setUrl} onBlur={() => setUrlSeen(true)} onPaste={() => setUrlSeen(true)} mono testId="bot-url" />
            <span className="pg-bot-chip" data-testid="bot-url-ok" aria-hidden={host === null}>{host === 'feishu' ? b('add.feishu_ok') : b('add.lark_ok')}</span>
          </div>
        </Field>
        {urlState === 'bad' && <p className="pg-bot-msg -mt-2 mb-3" role="alert" data-testid="bot-url-error">{b('add.url_bad')}</p>}
        <Field label={b('drawer.name')} id="bot-name" help={b('add.name_help')}>
          <div className="pg-bot-inp"><Input id="bot-name" value={name} onChange={setName} testId="bot-name" /></div>
        </Field>
        <div className="pg-bot-more" data-open={more ? '' : undefined}>
          <button type="button" aria-expanded={more} onClick={() => setMore(!more)} data-testid="bot-security"><ChevronRight aria-hidden="true" />{b('add.security')}<span>{b('add.security_note')}</span></button>
          <div className="body"><div inert={!more}>
            <p className="pg-bot-why"><Lock aria-hidden="true" /><span>{b('add.security_why')}</span></p>
            <Field label={b('field.secret')} id="bot-secret" help={b('field.secret_explain')}>
              <div className="pg-bot-inp"><Input id="bot-secret" value={secret} onChange={setSecret} mono testId="bot-secret" /></div>
            </Field>
            <Field label={b('field.keyword')} id="bot-keyword" help={b('field.keyword_explain')}>
              <div className="pg-bot-inp"><Input id="bot-keyword" value={keyword} onChange={setKeyword} testId="bot-keyword" /></div>
            </Field>
          </div></div>
        </div>
        {error && <p className="pg-bot-msg mb-2" role="alert">{error}</p>}
        {foot(<button type="button" className="pg-bot-b" data-pri="" disabled={!ready} onClick={() => void save()} data-testid="bot-save">{busy ? b('drawer.saving') : editing ? b('drawer.save_test') : b('add.test_add')}</button>)}
      </section>
    )
  } else if (step === 2) {
    view = (
      <section className="pg-bot-view" data-back={back ? '' : undefined} key="2a" data-testid="bot-form-step-2">
        <div className="pg-bot-field">
          <span className="label">{b('drawer.platform')}</span>
          <div className="pg-bot-platform self-start" role="radiogroup" aria-label={b('drawer.platform')}>
            {(['lark', 'feishu'] as const).map((one) => (
              <label key={one}><input type="radio" name="bot-platform" value={one} checked={platform === one} onChange={() => setPlatform(one)} />{one === 'lark' ? b('platform.lark_long') : b('platform.feishu')}</label>
            ))}
          </div>
        </div>
        <Field label={b('field.app_id')} id="bot-app-id" help={b('add.app_id_help')}><div className="pg-bot-inp"><Input id="bot-app-id" value={appId} onChange={setAppId} mono testId="bot-app-id" /></div></Field>
        <Field label={b('field.app_secret')} id="bot-app-secret" help={b('add.app_secret_help')}><div className="pg-bot-inp"><Input id="bot-app-secret" value={appSecret} onChange={setAppSecret} mono testId="bot-app-secret" /></div></Field>
        <Field label={b('drawer.name')} id="bot-name" help={b('drawer.name_help')}><div className="pg-bot-inp"><Input id="bot-name" value={name} onChange={setName} testId="bot-name" /></div></Field>
        <p className="pg-bot-why"><Lightbulb aria-hidden="true" /><span>{b('add.app_note')}</span></p>
        {error && <p className="pg-bot-msg mb-2" role="alert">{error}</p>}
        {foot(<button type="button" className="pg-bot-b" data-pri="" disabled={!ready} onClick={() => void save()} data-testid="bot-save">{busy ? b('drawer.saving') : editing ? b('drawer.save_test') : b('add.test_add')}</button>)}
      </section>
    )
  } else {
    const webhook = saved?.config.kind === 'webhook'
    const testWords = webhook ? testText(saved?.config.kind === 'webhook' ? saved.config.keyword : null) : ''
    view = (
      <section className="pg-bot-view" key="3" data-testid="bot-form-step-3">
        <div className="pg-bot-test" data-s={test.s} data-testid="bot-form-test">
          <div className="pg-bot-lane" aria-hidden="true">
            <div className="pg-bot-end" data-side="l"><div className="ic"><Monitor /></div><span>Penguin</span></div>
            <div className="wire" /><div className="pg-bot-spark" />
            <div className="pg-bot-end" data-side="r"><div className="ic"><MessagesSquare /></div><span>{webhook ? saved?.name : kind === 'app' && platform === 'feishu' ? b('platform.feishu') : b('platform.lark')}</span></div>
            {test.s === 'ok' && (
              <div className="pg-bot-confetti">
                {Array.from({ length: 14 }, (_, i) => {
                  const angle = (i / 14) * Math.PI * 2
                  const far = 34 + (i % 4) * 9
                  return <i key={i} style={{ '--x': `${Math.round(Math.cos(angle) * far)}px`, '--y': `${Math.round(Math.sin(angle) * far - 10)}px`, background: CONFETTI[i % 4], animationDelay: `${(i * 37) % 80}ms` } as CSSProperties} />
                })}
              </div>
            )}
          </div>
          <p className="pg-bot-status" role="status">{test.s === 'run' ? (webhook ? b('add.testing_webhook') : b('add.testing_app')) : test.s === 'ok' ? b('add.ok') : b('add.fail')}</p>
          <p className="pg-bot-sub">{test.s === 'run' ? (webhook ? b('add.look_in_group') : b('add.asking_lark')) : test.s === 'ok' ? test.sub : test.why}</p>
          {test.s === 'ok' && test.card && <LarkCard body={testWords} testId="bot-form-card" />}
        </div>
        <div className={cn('pg-bot-pop-foot', test.s === 'run' && 'invisible')}>
          {test.s === 'fail' && <button type="button" className="pg-bot-b" onClick={() => { setUrlSeen(true); go(2, true) }} data-testid="bot-form-fix">{b('add.fix')}</button>}
          <span className="sp" />
          <button type="button" className="pg-bot-b" data-pri="" onClick={props.onClose} data-testid="bot-form-done">{test.s === 'fail' ? b('add.keep') : b('add.done')}</button>
        </div>
      </section>
    )
  }

  return <BotPopup title={title} onClose={props.onClose} testId="bot-drawer" under={steps}>{view}</BotPopup>
}
