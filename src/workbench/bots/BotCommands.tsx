// 命令 (app bots only): what people in a group may @ this bot to do. One row per command: what is typed, what it does
// (one of Penguin's operations), who may use it and where, 只读 / 要确认, and its switch. Below, what a group sees for
// a command that changes something: the 确认 card first, then the same card as the result.
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Plus, TerminalSquare } from 'lucide-react'

import { EmptyScene, notify, PRIMARY_BUTTON, Sheet, SheetHead, StatusPill, Switch } from '../components/page'
import { cn } from '../features/workbench/cn'
import { errorCode, errorText } from '../vault/opsApi'
import { ProblemNote } from '../vault/parts'
import { botCommands, botCommandSave, opArgo, opJobs, type BotDetail, type Command, type CommandDetail, type Message } from './botsApi'
import { b, opWord } from './bots.strings'
import { BotCommandDrawer } from './BotCommandDrawer'
import { LarkPreview } from './BotSend'
import type { Chats } from './useChats'

const GRID = 'grid grid-cols-[minmax(150px,1fr)_minmax(0,1.7fr)_minmax(0,1.3fr)_88px_56px] items-center gap-3'

/** 构建状态 <任务>, as people type it. */
export function usage(c: Command): string {
  const arg = opJobs(c.op) ? ` ${b('cmd.arg.job')}` : opArgo(c.op) ? ` ${b('cmd.arg.app')}` : ''
  const params = c.op === 'jenkins_build' && c.params.length > 0 ? ` [${c.params.map((p) => `${p}=…`).join(' ')}]` : ''
  return `${c.trigger}${arg}${params}`
}

/** What it does, and on what. */
export function doesWords(c: Command): string {
  const sep = b('cmd.sep')
  const on = opJobs(c.op) ? c.jobs.join(sep) : opArgo(c.op) ? `${c.site ?? ''} · ${c.env ?? ''} · ${c.apps.join(sep)}` : c.op === 'sls_errors' ? [c.logstore, c.service].filter(Boolean).join(' · ') : ''
  return on ? b('cmd.does_on', { what: opWord(c.op), on }) : opWord(c.op)
}

/** Who may use it, and in which chats. */
export function whoWords(c: Command): string {
  const who = c.people.length === 0 ? b('cmd.anyone') : c.people.map((p) => p.name || p.openId).join(b('cmd.sep'))
  const where = c.chats.length === 0 ? b('cmd.all_chats') : c.chats.map((chat) => chat.name || chat.chatId).join(b('cmd.sep'))
  return `${who} · ${where}`
}

/** The 确认 card and the result card a group sees for `c` (sample words; Rust builds the real ones). */
export function sampleCards(c: Command): [Message, Message] {
  const which = c.op === 'jenkins_build' ? 'build' : c.op === 'argocd_sync' ? 'sync' : 'restart'
  const target = (opJobs(c.op) ? c.jobs[0] : c.apps[0]) ?? '…'
  const what = opJobs(c.op) ? b('cmd.sample.job') : b('cmd.sample.app')
  const ask: Message = {
    kind: 'card', color: 'orange', title: b(`cmd.sample.ask.${which}`), // i18n-ignore: a catalog key
    body: [b('cmd.sample.field', { k: what, v: target }), b('cmd.sample.field', { k: b('cmd.sample.who'), v: b('cmd.sample.someone') }), b('cmd.sample.field', { k: b('cmd.sample.until'), v: b('cmd.sample.until_value') })].join('\n'),
    buttons: [{ text: b('cmd.sample.confirm'), url: '' }, { text: b('cmd.sample.cancel'), url: '' }],
  }
  const done: Message = {
    kind: 'card', color: 'green', title: b(`cmd.sample.done.${which}`, { target }), // i18n-ignore: a catalog key
    body: [b('cmd.sample.field', { k: what, v: target }), b('cmd.sample.field', { k: b('cmd.sample.confirmer'), v: b('cmd.sample.someone') })].join('\n'),
    buttons: opJobs(c.op) ? [{ text: b('cmd.sample.open_jenkins'), url: '' }] : [{ text: b('cmd.sample.open_argo'), url: '' }],
  }
  return [ask, done]
}

export function BotCommands(props: { bot: BotDetail; chats: Chats; onChanged?(): void }): ReactElement {
  const { bot } = props
  const [list, setList] = useState<CommandDetail[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [editing, setEditing] = useState<CommandDetail | 'new' | null>(null)
  const load = useCallback(() => { botCommands(bot.id).then((found) => { setList(found); setError(null) }, setError) }, [bot.id])
  useEffect(() => { setList(null); load() }, [load])

  const toggle = async (one: CommandDetail, enabled: boolean): Promise<void> => {
    try {
      await botCommandSave(bot.id, one.id, one.revision, { ...one.command, enabled })
      notify('success', b(enabled ? 'cmd.turned_on' : 'cmd.turned_off', { trigger: one.command.trigger }))
    } catch (failure) {
      notify('error', errorCode(failure) === 'CONFLICT' ? b('cmd.conflict') : errorText(failure))
    }
    load()
    props.onChanged?.()
  }
  const listening = bot.config.kind === 'app' && bot.config.listen
  const write = list?.find((one) => one.writes)
  const add = <button type="button" className={PRIMARY_BUTTON} onClick={() => setEditing('new')} data-testid="cmd-add"><Plus aria-hidden="true" />{b('cmd.add')}</button>

  let body: ReactElement
  if (error !== null && list === null) body = <ProblemNote error={error} onRetry={load} />
  else if (list === null) body = <p className="px-1 py-6 text-sm text-muted-foreground">{b('common.loading')}</p>
  else if (list.length === 0) body = <Sheet testId="cmd-empty"><EmptyScene compact title={b('cmd.empty_title')} lead={b('cmd.empty_lead')}>{add}</EmptyScene></Sheet>
  else {
    body = (
      <Sheet className="mb-0" testId="cmd-table">
        <div className={cn(GRID, 'border-b border-[var(--pg-ly-line-soft)] px-4 py-2 text-xs font-medium text-muted-foreground max-md:hidden')}>
          <span>{b('cmd.col.trigger')}</span><span>{b('cmd.col.does')}</span><span>{b('cmd.col.who')}</span><span>{b('cmd.col.kind')}</span><span>{b('cmd.col.on')}</span>
        </div>
        <ul className="[&>li+li]:border-t [&>li]:border-[var(--pg-ly-line-soft)]">
          {list.map((one) => (
            <li key={one.id} className={cn(GRID, 'px-4 py-2.5 text-[13px] max-md:grid-cols-[minmax(0,1fr)_auto]')} data-testid="cmd-row" data-id={one.id}>
              <button type="button" className="min-w-0 truncate text-left font-mono text-[13px] font-semibold hover:underline" onClick={() => setEditing(one)} data-testid="cmd-edit" title={usage(one.command)}>{usage(one.command)}</button>
              <span className="min-w-0 truncate max-md:hidden" title={doesWords(one.command)}>{doesWords(one.command)}</span>
              <span className="min-w-0 truncate text-muted-foreground max-md:hidden" title={whoWords(one.command)}>{whoWords(one.command)}</span>
              <span className="max-md:hidden"><StatusPill tone={one.writes ? 'warn' : 'info'}>{b(one.writes ? 'cmd.kind.write' : 'cmd.kind.read')}</StatusPill></span>
              <Switch label={b('cmd.enable', { trigger: one.command.trigger })} checked={one.command.enabled} onChange={(on) => void toggle(one, on)} />
            </li>
          ))}
        </ul>
      </Sheet>
    )
  }

  return (
    <div className="flex flex-col gap-3" data-testid="bot-commands">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] text-muted-foreground">{b('cmd.lead')}</p>
          {!listening && <p className="mt-1 text-[13px] text-[var(--pg-ly-warn,#ED6D0C)]" data-testid="cmd-not-listening">{b('cmd.not_listening')}</p>}
        </div>
        {list && list.length > 0 && add}
      </div>
      {body}
      <p className="text-xs leading-[18px] text-muted-foreground">{b('cmd.never')}</p>
      {write && (
        <Sheet className="mb-0" testId="cmd-sample">
          <SheetHead icon={<TerminalSquare />} tone="info" title={b('cmd.sample.title')} sub={b('cmd.sample.lead', { usage: usage(write.command) })} />
          <div className="grid grid-cols-2 items-stretch gap-4 px-4 pb-4 max-lg:grid-cols-1">
            {sampleCards(write.command).map((message, index) => (
              <div key={index} className="flex flex-col gap-2 [&>[data-testid=bot-preview]]:flex-1">
                <span className="text-xs font-medium text-muted-foreground">{b(index === 0 ? 'cmd.sample.first' : 'cmd.sample.then')}</span>
                <LarkPreview message={message} botName={bot.name} />
              </div>
            ))}
          </div>
        </Sheet>
      )}
      {editing !== null && (
        <BotCommandDrawer bot={bot} chats={props.chats} detail={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load(); props.onChanged?.() }} />
      )}
    </div>
  )
}
