// 概要 › 听 @ 命令 (app bots only): the switch, and how the long connection is doing now. Only while Penguin runs:
// closed means nothing is heard. A gap (the connection was down) is listed: @s in it were never heard. One App ID is
// listened to in one place only; another program using the same app would take some of its @s.
import { useCallback, useEffect, useState, type ReactElement } from 'react'
import { Radio } from 'lucide-react'

import { notify, Sheet, SheetHead, StatusPill, Switch, type LayerTone } from '../components/page'
import { errorText } from '../vault/opsApi'
import { botListenSet, botListenStatus, type BotDetail, type HistoryEntry, type ListenStatus } from './botsApi'
import { b } from './bots.strings'
import { mytHm, saveError } from './parts'

/** Every few seconds while the page is open: the connection may drop or come back at any time. */
const REFRESH_MS = 5000

const hm = mytHm

const STATE: Record<ListenStatus['state'], { tone: LayerTone; word: 'listen.state.off' | 'listen.state.connecting' | 'listen.state.connected' | 'listen.state.waiting' | 'listen.state.failed' }> = {
  off: { tone: 'neutral', word: 'listen.state.off' },
  connecting: { tone: 'info', word: 'listen.state.connecting' },
  connected: { tone: 'ok', word: 'listen.state.connected' },
  waiting: { tone: 'warn', word: 'listen.state.waiting' },
  failed: { tone: 'bad', word: 'listen.state.failed' },
}

/** A gap in words: 10:15–10:40（电脑睡着）, or 10:15 起，还没连上. */
export function gapWords(gap: HistoryEntry): string {
  const steps = gap.steps ?? []
  const down = steps.find((step) => step.step === 'down')
  const back = steps.find((step) => step.step !== 'down')
  const from = hm(down?.at ?? gap.at)
  const why = down?.note ? b('listen.gap_why', { why: down.note }) : ''
  return back ? `${b('listen.gap_range', { from, to: hm(back.at) })}${why}` : `${b('listen.gap_open', { from })}${why}`
}

function Row(props: { label: string; children: ReactElement | string; testId?: string }): ReactElement {
  return (
    <div className="grid grid-cols-[96px_minmax(0,1fr)] items-start gap-3 border-t border-[var(--pg-ly-line-soft)] py-2.5 text-[13px] first:border-t-0" data-testid={props.testId}>
      <span className="text-muted-foreground">{props.label}</span>
      <span className="min-w-0">{props.children}</span>
    </div>
  )
}

export function BotListen(props: { bot: BotDetail; onChanged(): void }): ReactElement {
  const { bot } = props
  const on = bot.config.kind === 'app' && bot.config.listen
  const [status, setStatus] = useState<ListenStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => { botListenStatus(bot.id).then(setStatus, () => setStatus(null)) }, [bot.id])
  useEffect(() => {
    load()
    if (!on) return
    const timer = window.setInterval(load, REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [load, on, bot.revision])

  const toggle = async (next: boolean): Promise<void> => {
    setBusy(true)
    try {
      await botListenSet(bot.id, bot.revision, next)
      notify('success', b(next ? 'listen.turned_on' : 'listen.turned_off'))
    } catch (error) {
      notify('error', saveError(error))
    }
    setBusy(false)
    props.onChanged()
    load()
  }

  const state = status?.state ?? (on ? 'connecting' : 'off')
  const now = (): ReactElement => {
    if (state === 'connected' && status?.since) return <span><StatusPill tone="ok" dot>{b(STATE.connected.word)}</StatusPill> <span className="ml-1 text-muted-foreground">{b('listen.since', { at: hm(status.since) })}</span></span>
    return (
      <span className="flex flex-col gap-1">
        <span><StatusPill tone={STATE[state].tone} dot={state !== 'off'}>{b(STATE[state].word)}</StatusPill></span>
        {status?.error && <span className="text-xs text-muted-foreground">{errorText(status.error)}</span>}
      </span>
    )
  }
  const gaps = status?.gaps ?? []
  return (
    <Sheet testId="bot-listen">
      <SheetHead icon={<Radio />} tone="accent" title={b('listen.title')} sub={b('listen.lead')}>
        <Switch label={b('listen.title')} checked={on} onChange={(next) => void toggle(next)} disabled={busy} />
      </SheetHead>
      <div className="px-4 pb-3">
        <Row label={b('listen.now')} testId="bot-listen-state">{now()}</Row>
        <Row label={b('listen.gaps')} testId="bot-listen-gaps">
          {gaps.length === 0
            ? <span className="text-muted-foreground">{b('listen.no_gaps')}</span>
            : <span className="flex flex-col gap-0.5">{gaps.map((gap) => <span key={gap.id} data-testid="bot-listen-gap">{gapWords(gap)} <span className="text-muted-foreground">· {b('listen.gap_lost')}</span></span>)}</span>}
        </Row>
        <Row label={b('listen.one_app')}>{b('listen.one_app_lead')}</Row>
        <Row label={b('listen.setup')}>{b('listen.setup_lead')}</Row>
      </div>
    </Sheet>
  )
}
