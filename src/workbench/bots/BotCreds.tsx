// 凭据: a centred popup with what the bot sends with, in full (the owner's decision: nothing is masked), each with a
// copy button and, where the name alone says little (签名密钥, 关键词), one plain line on what it is. Below: what
// this kind of bot can reach, an app bot's chats, and 测试连接 / 发一条测试消息 / 修改 / 删除.
import { useEffect, useState, type ReactElement } from 'react'
import { RefreshCw } from 'lucide-react'

import { CopyId, notify } from '../components/page'
import { errorText } from '../vault/opsApi'
import { ProblemNote } from '../vault/parts'
import { botProfile, botTest, botTestSend, type BotDetail, type Profile } from './botsApi'
import { b } from './bots.strings'
import { BotPopup, TestDot } from './parts'
import type { Chats } from './useChats'

type Probe = { state: 'testing' } | { state: 'ok'; text: string } | { state: 'bad'; text: string } | null

/** The words of a webhook test message: Lark refuses one without the bot's keyword, so it carries it. */
export const testText = (keyword: string | null): string => (keyword ? `${b('test.send_text')} · ${keyword}` : b('test.send_text'))

function Cred(props: { label: string; value: string | null; explain?: string; testId: string }): ReactElement {
  const has = props.value !== null && props.value !== ''
  return (
    <div>
      <dt>{props.label}{has && <CopyId iconOnly value={props.value!} label={b('act.copy', { what: props.label })} />}</dt>
      <dd data-testid={props.testId} data-empty={has ? undefined : ''}>{has ? props.value : b('field.not_set')}</dd>
      {props.explain && <span className="explain">{props.explain}</span>}
    </div>
  )
}

export function BotCreds(props: { bot: BotDetail; chats: Chats; onClose(): void; onChanged(): void; onEdit(): void; onDelete(): void }): ReactElement {
  const { bot, chats } = props
  const config = bot.config
  const [profile, setProfile] = useState<Profile | { error: unknown } | null>(null)
  const [probe, setProbe] = useState<Probe>(null)
  useEffect(() => {
    setProfile(null)
    if (config.kind !== 'app') return
    let live = true
    botProfile(bot.id).then((found) => { if (live) setProfile(found) }).catch((error: unknown) => { if (live) setProfile({ error }) })
    return () => { live = false }
  }, [bot.id, config.kind, bot.revision])

  const test = async (): Promise<void> => {
    setProbe({ state: 'testing' })
    try {
      const result = await botTest(bot.id)
      if (result.status === 'ok') setProbe({ state: 'ok', text: result.checked === 'address' ? b('test.address_ok') : b('test.ok_note') })
      else setProbe({ state: 'bad', text: result.error ? errorText(result.error) : b('test.failed') })
    } catch (error) { setProbe({ state: 'bad', text: errorText(error) }) }
    props.onChanged()
  }
  const testSend = async (): Promise<void> => {
    setProbe({ state: 'testing' })
    try {
      const result = await botTestSend(bot.id, testText(config.kind === 'webhook' ? config.keyword : null))
      if (result.status === 'sent') { setProbe({ state: 'ok', text: b('test.send_ok') }); notify('success', b('test.send_ok')) }
      else setProbe({ state: 'bad', text: result.status === 'unknown' ? b('send.unknown') : result.error ? errorText(result.error) : b('send.failed') })
    } catch (error) { setProbe({ state: 'bad', text: errorText(error) }) }
    props.onChanged()
  }

  return (
    <BotPopup title={b('creds.title')} onClose={props.onClose} testId="bot-credentials">
      <p className="text-[13px] text-muted-foreground">{b('creds.lead', { name: bot.name })}</p>
      <dl className="pg-bot-creds">
        {config.kind === 'app' ? (
          <>
            <Cred label={b('field.platform')} value={config.platform === 'feishu' ? b('platform.feishu') : b('platform.lark_long')} testId="bot-platform-value" />
            <Cred label={b('field.app_id')} value={config.appId} testId="bot-app-id-value" />
            <Cred label={b('field.app_secret')} value={config.appSecret} testId="bot-app-secret-value" />
            <div>
              <dt>{b('field.lark_name')}</dt>
              <dd data-testid="bot-lark-name" data-empty={profile && 'name' in profile ? undefined : ''}>{profile === null ? b('common.loading') : 'name' in profile ? profile.name : b('field.lark_name_unknown')}</dd>
            </div>
          </>
        ) : (
          <>
            <Cred label={b('field.url')} value={config.url} testId="bot-url-value" />
            <Cred label={b('field.secret')} value={config.secret} explain={b('field.secret_explain')} testId="bot-secret-value" />
            <Cred label={b('field.keyword')} value={config.keyword} explain={b('field.keyword_explain')} testId="bot-keyword-value" />
          </>
        )}
      </dl>
      {config.kind === 'webhook'
        ? <p className="pg-bot-rule" data-testid="bot-own-group">{b('own.lead')}</p>
        : (
          <div className="pg-bot-rule" data-testid="bot-chats">
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1">{chats.items.length > 0 ? b('chats.title_n', { n: chats.items.length }) : b('chats.title')}</span>
              <button type="button" className="pg-bot-tbtn inline-flex items-center gap-1" onClick={chats.refresh} disabled={chats.loading} data-testid="bot-chats-refresh"><RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />{b('chats.refresh')}</button>
            </div>
            {chats.error !== null && <ProblemNote error={chats.error} onRetry={chats.refresh} onAutoRetry={chats.again} />}
            {chats.error === null && chats.items.length === 0 && <p className="mt-1 text-xs text-muted-foreground">{chats.loading ? b('common.loading') : b('chats.none')}</p>}
            {chats.items.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-1.5">
                {chats.items.map((chat) => <li key={chat.chatId} className="rounded-round bg-[var(--pg-ly-well)] px-2.5 py-0.5 text-xs" title={chat.chatId} data-testid="bot-chat">{chat.name}</li>)}
              </ul>
            )}
            {chats.hasMore && <button type="button" className="pg-bot-tbtn mt-2" onClick={chats.more} disabled={chats.loading} data-testid="bot-chats-more">{b('chats.more')}</button>}
            <p className="mt-2 text-xs text-muted-foreground">{b('chats.hint')}</p>
          </div>
        )}
      <div className="pg-bot-pop-foot">
        <button type="button" className="pg-bot-b" onClick={() => void test()} disabled={probe?.state === 'testing'} data-testid="bot-test">{b('test.go')}</button>
        {config.kind === 'webhook' && <button type="button" className="pg-bot-b" onClick={() => void testSend()} disabled={probe?.state === 'testing'} data-testid="bot-test-send">{b('test.send')}</button>}
        <button type="button" className="pg-bot-b" onClick={props.onEdit} data-testid="bot-edit">{b('act.edit')}</button>
        <button type="button" className="pg-bot-danger" onClick={props.onDelete} data-testid="bot-delete">{b('act.delete_bot')}</button>
      </div>
      <p className="pg-bot-probe" aria-live="polite" data-testid="bot-probe" data-tone={probe?.state === 'bad' ? 'bad' : undefined}>
        {probe === null && bot.lastTest !== null && <><TestDot last={bot.lastTest} />{b('creds.last_test', { at: new Date(bot.lastTest.at).toLocaleString(), how: bot.lastTest.ok ? b('test.ok') : bot.lastTest.error ? errorText(bot.lastTest.error) : b('test.failed') })}</>}
        {probe?.state === 'testing' && b('test.testing')}
        {probe !== null && probe.state !== 'testing' && <><span className="pg-bot-dot" data-h={probe.state === 'ok' ? 'ok' : 'bad'} />{probe.text}</>}
      </p>
    </BotPopup>
  )
}
