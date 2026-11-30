// 新增命令 / 修改命令: a centred popup. A new command starts empty and off (nothing preset). What it does is
// picked from Penguin's fixed list of operations; a write (Jenkins build, Argo CD sync / restart) is always 要确认 and
// needs the chats it may be used in. Any configured environment may be picked, whatever its name.
import { useEffect, useState, type ReactElement } from 'react'
import { Trash2, X } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, FormField, FormMessage, INPUT, notify, PRIMARY_BUTTON, QUIET_DANGER_BUTTON, Segmented, StatusPill, Switch, TEXT_BUTTON } from '../components/page'
import { cn } from '../features/workbench/cn'
import { useSites } from '../sites/sitesApi'
import { errorCode, errorText } from '../vault/opsApi'
import {
  botChatMembers, botCommandDelete, botCommandSave, COMMAND_OPS, opArgo, opJobs, opWrites,
  type BotDetail, type Command, type CommandDetail, type CommandOp, type Member,
} from './botsApi'
import { b, opHelp, opWord } from './bots.strings'
import { BotPopup } from './parts'
import type { Chats } from './useChats'

const FIELD = cn(INPUT, 'rounded-control bg-card')
const CHIP = 'inline-flex h-7 items-center gap-1 rounded-round border px-3 text-xs font-medium transition-colors'
export const HOURS = [1, 4, 24] as const
export const MINUTES = [15, 60, 240] as const

export function emptyCommand(): Command {
  return { trigger: '', op: 'jenkins_status', jobs: [], params: [], site: null, env: null, apps: [], hours: null, project: null, logstore: null, service: null, minutes: null, people: [], chats: [], enabled: false }
}

/** The command as the backend keeps it: the fields its operation does not use emptied. */
function shaped(c: Command): Command {
  const blank = emptyCommand()
  return {
    ...blank,
    trigger: c.trigger,
    op: c.op,
    enabled: c.enabled,
    people: c.people,
    chats: c.chats,
    ...(opJobs(c.op) ? { jobs: c.jobs } : {}),
    ...(c.op === 'jenkins_build' ? { params: c.params } : {}),
    ...(opArgo(c.op) ? { site: c.site, env: c.env, apps: c.apps } : {}),
    ...(c.op === 'grafana_alerts' ? { hours: c.hours } : {}),
    ...(c.op === 'sls_errors' ? { project: c.project || null, logstore: c.logstore || null, service: c.service || null, minutes: c.minutes } : {}),
  }
}

function Chip(props: { on: boolean; onClick(): void; children: string; testId?: string }): ReactElement {
  return (
    <button type="button" role="checkbox" aria-checked={props.on} onClick={props.onClick} data-testid={props.testId}
      className={cn(CHIP, props.on ? 'border-primary bg-[var(--pg-ly-accent-soft)] text-foreground' : 'border-[var(--pg-ly-line)] text-muted-foreground hover:text-foreground')}>
      {props.children}
    </button>
  )
}

/** A list the owner types into, one item at a time (jobs, apps, parameter names). */
function Items(props: { label: string; help: string; items: string[]; onChange(items: string[]): void; testId: string }): ReactElement {
  const [text, setText] = useState('')
  const add = (): void => {
    const item = text.trim()
    if (item && !props.items.includes(item)) props.onChange([...props.items, item])
    setText('')
  }
  return (
    <div className="flex flex-col gap-1.5" data-testid={props.testId}>
      <span className="text-sm font-medium">{props.label}</span>
      {props.items.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {props.items.map((item) => (
            <span key={item} className={cn(CHIP, 'border-primary bg-[var(--pg-ly-accent-soft)]')} data-testid={`${props.testId}-item`}>
              {item}
              <button type="button" aria-label={b('cmd.drawer.remove', { what: item })} onClick={() => props.onChange(props.items.filter((one) => one !== item))} className="text-muted-foreground hover:text-foreground"><X className="h-3 w-3" /></button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <input type="text" className={cn(FIELD, 'max-w-[300px]')} aria-label={props.label} value={text} onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); add() } }} data-testid={`${props.testId}-input`} spellCheck={false} autoComplete="off" />
        <button type="button" className={TEXT_BUTTON} disabled={!text.trim()} onClick={add} data-testid={`${props.testId}-add`}>{b('cmd.drawer.add')}</button>
      </div>
      <span className="text-xs leading-[18px] text-muted-foreground">{props.help}</span>
    </div>
  )
}

export function BotCommandDrawer(props: { bot: BotDetail; chats: Chats; detail?: CommandDetail; onClose(): void; onSaved(): void }): ReactElement {
  const [c, setC] = useState<Command>(() => props.detail?.command ?? emptyCommand())
  const set = (patch: Partial<Command>): void => setC((now) => ({ ...now, ...patch }))
  const { sites } = useSites()
  const [members, setMembers] = useState<{ chatId: string; items: Member[] } | null>(null)
  const [memberChat, setMemberChat] = useState('')
  const [openId, setOpenId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const title = props.detail ? b('cmd.drawer.edit', { trigger: props.detail.command.trigger }) : b('cmd.drawer.add_title')
  const writes = opWrites(c.op)
  const site = sites.find((one) => one.key === c.site)

  useEffect(() => {
    if (!memberChat) return
    let live = true
    botChatMembers(props.bot.id, memberChat).then((page) => { if (live) setMembers({ chatId: memberChat, items: page.items }) }, (failure: unknown) => { if (live) setError(errorText(failure)) })
    return () => { live = false }
  }, [memberChat, props.bot.id])

  const toggleChat = (chatId: string, name: string): void => set({ chats: c.chats.some((one) => one.chatId === chatId) ? c.chats.filter((one) => one.chatId !== chatId) : [...c.chats, { chatId, name }] })
  const togglePerson = (person: Member): void => set({ people: c.people.some((one) => one.openId === person.openId) ? c.people.filter((one) => one.openId !== person.openId) : [...c.people, { openId: person.openId, name: person.name }] })
  const addOpenId = (): void => {
    const id = openId.trim()
    if (id && !c.people.some((one) => one.openId === id)) set({ people: [...c.people, { openId: id, name: '' }] })
    setOpenId('')
  }
  const [who, setWho] = useState<'anyone' | 'people'>(c.people.length > 0 ? 'people' : 'anyone')

  const save = async (): Promise<void> => {
    setBusy(true); setError(null)
    try {
      await botCommandSave(props.bot.id, props.detail?.id ?? null, props.detail?.revision ?? null, shaped({ ...c, people: who === 'anyone' ? [] : c.people }))
      notify('success', b('cmd.saved'))
      props.onSaved()
    } catch (failure) {
      setError(errorCode(failure) === 'CONFLICT' ? b('cmd.conflict') : errorText(failure))
    } finally {
      setBusy(false)
    }
  }
  const remove = async (): Promise<void> => {
    if (!props.detail) return
    try {
      await botCommandDelete(props.detail.id, props.detail.revision)
      notify('success', b('cmd.deleted'))
      props.onSaved()
    } catch (failure) {
      setRemoving(false)
      setError(errorCode(failure) === 'CONFLICT' ? b('cmd.conflict') : errorText(failure))
    }
  }
  const missing = !c.trigger.trim() ? b('cmd.drawer.need_trigger') : writes && c.chats.length === 0 ? b('cmd.drawer.need_chats') : null

  return (
    <BotPopup title={title} onClose={props.onClose} testId="cmd-drawer" wide>
        <div className="flex flex-col gap-4 pt-2">
          <FormField label={b('cmd.drawer.trigger')} help={b('cmd.drawer.trigger_help')}>
            <input type="text" className={FIELD} value={c.trigger} onChange={(event) => set({ trigger: event.target.value })} data-testid="cmd-trigger" spellCheck={false} autoComplete="off" />
          </FormField>
          <FormField label={b('cmd.drawer.op')}>
            <select className={FIELD} value={c.op} onChange={(event) => set({ op: event.target.value as CommandOp })} data-testid="cmd-op">
              {COMMAND_OPS.map((op) => <option key={op} value={op}>{opWord(op)}{opWrites(op) ? ` · ${b('cmd.kind.write')}` : ''}</option>)}
            </select>
          </FormField>
          <p className="-mt-2 flex items-center gap-2 text-xs text-muted-foreground" data-testid="cmd-op-help">
            <StatusPill tone={writes ? 'warn' : 'info'}>{b(writes ? 'cmd.kind.write' : 'cmd.kind.read')}</StatusPill>{opHelp(c.op)}
          </p>

          {opJobs(c.op) && <Items label={b('cmd.drawer.jobs')} help={b(c.op === 'jenkins_build' ? 'cmd.drawer.jobs_build_help' : 'cmd.drawer.jobs_help')} items={c.jobs} onChange={(jobs) => set({ jobs })} testId="cmd-jobs" />}
          {c.op === 'jenkins_build' && <Items label={b('cmd.drawer.params')} help={b('cmd.drawer.params_help')} items={c.params} onChange={(params) => set({ params })} testId="cmd-params" />}
          {opArgo(c.op) && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <FormField label={b('cmd.drawer.site')}>
                  <select className={FIELD} value={c.site ?? ''} onChange={(event) => set({ site: event.target.value || null, env: null })} data-testid="cmd-site">
                    <option value="" disabled>{b('cmd.drawer.site_pick')}</option>
                    {sites.map((one) => <option key={one.key} value={one.key}>{one.key}</option>)}
                  </select>
                </FormField>
                <FormField label={b('cmd.drawer.env')}>
                  <select className={FIELD} value={c.env ?? ''} onChange={(event) => set({ env: event.target.value || null })} data-testid="cmd-env">
                    <option value="" disabled>{b('cmd.drawer.env_pick')}</option>
                    {(site?.environments ?? []).map((one) => <option key={one.env} value={one.env}>{one.env}</option>)}
                  </select>
                </FormField>
              </div>
              <Items label={b('cmd.drawer.apps')} help={b('cmd.drawer.apps_help')} items={c.apps} onChange={(apps) => set({ apps })} testId="cmd-apps" />
            </>
          )}
          {c.op === 'grafana_alerts' && (
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium">{b('cmd.drawer.hours')}</span>
              <Segmented<string> label={b('cmd.drawer.hours')} value={c.hours === null ? '' : String(c.hours)} onChange={(value) => set({ hours: Number(value) })} testId="cmd-hours" className="self-start"
                options={HOURS.map((n) => ({ value: String(n), label: b('cmd.drawer.hours_n', { n }) }))} />
            </div>
          )}
          {c.op === 'sls_errors' && (
            <>
              <div className="grid grid-cols-2 gap-3">
                <FormField label={b('cmd.drawer.logstore')}>
                  <input type="text" className={FIELD} value={c.logstore ?? ''} onChange={(event) => set({ logstore: event.target.value })} data-testid="cmd-logstore" spellCheck={false} autoComplete="off" />
                </FormField>
                <FormField label={b('cmd.drawer.project')} help={b('cmd.drawer.project_help')}>
                  <input type="text" className={FIELD} value={c.project ?? ''} onChange={(event) => set({ project: event.target.value })} data-testid="cmd-project" spellCheck={false} autoComplete="off" />
                </FormField>
              </div>
              <FormField label={b('cmd.drawer.service')} help={b('cmd.drawer.service_help')}>
                <input type="text" className={FIELD} value={c.service ?? ''} onChange={(event) => set({ service: event.target.value })} data-testid="cmd-service" spellCheck={false} autoComplete="off" />
              </FormField>
              <div className="flex flex-col gap-1.5">
                <span className="text-sm font-medium">{b('cmd.drawer.minutes')}</span>
                <Segmented<string> label={b('cmd.drawer.minutes')} value={c.minutes === null ? '' : String(c.minutes)} onChange={(value) => set({ minutes: Number(value) })} testId="cmd-minutes" className="self-start"
                  options={MINUTES.map((n) => ({ value: String(n), label: b('cmd.drawer.minutes_n', { n }) }))} />
              </div>
            </>
          )}

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">{b('cmd.drawer.chats')}</span>
            <div className="flex flex-wrap gap-2" role="group" aria-label={b('cmd.drawer.chats')} data-testid="cmd-chats">
              {!writes && <Chip on={c.chats.length === 0} onClick={() => set({ chats: [] })} testId="cmd-chat-all">{b('cmd.all_chats')}</Chip>}
              {props.chats.items.map((chat) => <Chip key={chat.chatId} on={c.chats.some((one) => one.chatId === chat.chatId)} onClick={() => toggleChat(chat.chatId, chat.name)} testId={`cmd-chat-${chat.chatId}`}>{chat.name}</Chip>)}
              {c.chats.filter((one) => !props.chats.items.some((chat) => chat.chatId === one.chatId)).map((one) => <Chip key={one.chatId} on onClick={() => toggleChat(one.chatId, one.name)}>{one.name || one.chatId}</Chip>)}
            </div>
            <span className="text-xs text-muted-foreground">{b(writes ? 'cmd.drawer.chats_write_help' : 'cmd.drawer.chats_help')}</span>
          </div>

          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium">{b('cmd.drawer.who')}</span>
            <Segmented<'anyone' | 'people'> label={b('cmd.drawer.who')} value={who} onChange={setWho} testId="cmd-who" className="self-start"
              options={[{ value: 'anyone', label: b('cmd.drawer.who_anyone') }, { value: 'people', label: b('cmd.drawer.who_people') }]} />
            {who === 'people' && (
              <div className="flex flex-col gap-2 rounded-card border border-[var(--pg-ly-line-soft)] px-3.5 py-3" data-testid="cmd-people">
                <span className="text-xs font-medium text-muted-foreground">{c.people.length > 0 ? b('cmd.drawer.picked_n', { n: c.people.length }) : b('cmd.drawer.picked_none')}</span>
                {c.people.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {c.people.map((person) => <Chip key={person.openId} on onClick={() => togglePerson(person)} testId="cmd-person">{person.name || person.openId}</Chip>)}
                  </div>
                )}
                <FormField label={b('cmd.drawer.members_of')}>
                  <select className={FIELD} value={memberChat} onChange={(event) => setMemberChat(event.target.value)} data-testid="cmd-member-chat">
                    <option value="" disabled>{b('cmd.drawer.members_pick')}</option>
                    {props.chats.items.map((chat) => <option key={chat.chatId} value={chat.chatId}>{chat.name}</option>)}
                  </select>
                </FormField>
                {members && members.chatId === memberChat && (
                  <div className="flex flex-wrap gap-2" data-testid="cmd-members">
                    {members.items.map((member) => <Chip key={member.openId} on={c.people.some((one) => one.openId === member.openId)} onClick={() => togglePerson(member)} testId={`cmd-member-${member.openId}`}>{member.name || member.openId}</Chip>)}
                  </div>
                )}
                <span className="text-sm font-medium">{b('cmd.drawer.open_id')}</span>
                <div className="-mt-1 flex gap-2">
                  <input type="text" className={cn(FIELD, 'max-w-[300px]')} aria-label={b('cmd.drawer.open_id')} value={openId} onChange={(event) => setOpenId(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addOpenId() } }} data-testid="cmd-open-id" spellCheck={false} autoComplete="off" />
                  <button type="button" className={TEXT_BUTTON} disabled={!openId.trim()} onClick={addOpenId} data-testid="cmd-open-id-add">{b('cmd.drawer.add')}</button>
                </div>
                <span className="text-xs text-muted-foreground">{b('cmd.drawer.who_help')}</span>
              </div>
            )}
          </div>

          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1"><span className="block text-sm font-medium">{b('cmd.drawer.enabled')}</span><span className="text-xs text-muted-foreground">{b('cmd.drawer.enabled_help')}</span></div>
            <Switch label={b('cmd.drawer.enabled')} checked={c.enabled} onChange={(enabled) => set({ enabled })} />
          </div>
          <p className="rounded-card bg-[var(--pg-ly-well)] px-3.5 py-2.5 text-xs leading-[18px] text-muted-foreground">{b('cmd.never')}</p>
          {error && <FormMessage error>{error}</FormMessage>}
        </div>
        <footer className="pg-bot-pop-foot">
          {props.detail && <button type="button" className={QUIET_DANGER_BUTTON} onClick={() => setRemoving(true)} data-testid="cmd-delete"><Trash2 aria-hidden="true" />{b('cmd.drawer.delete')}</button>}
          <span className="flex-1" />
          {missing && <span className="text-xs text-muted-foreground" data-testid="cmd-missing">{missing}</span>}
          <button type="button" className={TEXT_BUTTON} onClick={props.onClose}>{b('drawer.cancel')}</button>
          <button type="button" className={PRIMARY_BUTTON} disabled={busy || missing !== null} onClick={() => void save()} data-testid="cmd-save">{b('cmd.drawer.save')}</button>
        </footer>
      {removing && props.detail && (
        <ConfirmDialog title={b('cmd.drawer.delete_title', { trigger: props.detail.command.trigger })} onClose={() => setRemoving(false)}
          footer={<><button type="button" className={TEXT_BUTTON} onClick={() => setRemoving(false)}>{b('drawer.cancel')}</button><button type="button" className={DANGER_BUTTON} onClick={() => void remove()} data-testid="cmd-delete-confirm">{b('cmd.drawer.delete')}</button></>}>
          <p>{b('cmd.drawer.delete_lead')}</p>
        </ConfirmDialog>
      )}
    </BotPopup>
  )
}
