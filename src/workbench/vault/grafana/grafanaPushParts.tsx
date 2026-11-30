// 告警推送's shared pieces: the words for a severity, a verdict and an outcome, the sample card a group would see,
// and the preview list (what a rule would send now). Used by the rules page and the edit drawer.
import type { ReactElement } from 'react'

import { StatusPill, type LayerTone } from '../../components/page'
import { cn } from '../../features/workbench/cn'
import type { Message } from '../../bots/botsApi'
import { useEntrance } from '../motion'
import { errorText } from '../opsApi'
import { o } from '../ops.strings'
import { ago } from '../parts'
import { risen } from './grafanaMotion'
import type { PushLogEntry, PushPreviewItem, PushRule, PushSeverity, PushVerdict } from './grafanaPushApi'

// The catalog's words for a severity, a verdict and an outcome. i18n-ignore: catalog keys
export const sevWord = (severity: PushSeverity): string => o(`grafana.sev.${severity}`) // i18n-ignore: a catalog key
export const verdictWord = (verdict: PushVerdict): string => o(`grafana.push.verdict.${verdict}`) // i18n-ignore: a catalog key
export const outcomeWord = (outcome: PushLogEntry['outcome']): string => o(`grafana.push.outcome.${outcome}`) // i18n-ignore: a catalog key
export const VERDICT_TONE: Record<PushVerdict, LayerTone> = { send: 'ok', sent: 'info', quiet: 'warn', remind: 'info', old: 'neutral', broken: 'neutral', silenced: 'neutral' }
export const OUTCOME_TONE: Record<PushLogEntry['outcome'], LayerTone> = { sent: 'ok', failed: 'bad', unknown: 'warn', held: 'neutral', acked: 'info', muted: 'neutral' }
export const SEV_DOT: Record<PushSeverity, string> = { critical: 'text-destructive', warning: 'text-[var(--pg-ly-warn,#ED6D0C)]', info: 'text-[#3370FF]', other: 'text-muted-foreground' }
// Lark's header colour by severity, as the Rust card sets it.
export const SEV_COLOR = { critical: 'red', warning: 'orange', info: 'blue', other: 'grey' } as const

/** The card a group sees for one alert of `rule`, with sample words (Rust builds the real one). `listens`: the bot
 *  hears its cards' buttons, so the card has 已知道 and 静音 1 小时 (they change only Penguin's sending). */
export function sampleCard(rule: PushRule, listens = false): Message {
  const severity = rule.severities[0] ?? 'critical'
  const folder = rule.folders[0] ?? o('grafana.push.sample_folder_value')
  const body = `${o('grafana.push.sample_line')}\n\n${o('grafana.push.sample_start')}  ${o('grafana.push.sample_start_value')}\n${o('grafana.push.sample_folder')}  ${folder}\n${o('grafana.push.sample_rule')}  ${rule.name}`
  return {
    kind: 'card',
    title: `${sevWord(severity)} · ${o('grafana.push.sample_name')}`,
    color: SEV_COLOR[severity],
    body: listens ? `${body}\n\n${o('grafana.push.only_penguin')}` : body,
    buttons: [
      { text: o('grafana.push.open_grafana'), url: 'https://grafana' },
      ...(listens ? [{ text: o('grafana.push.ack'), url: '' }, { text: o('grafana.push.mute'), url: '' }] : []),
    ],
  }
}

const PREVIEW_ROW = 'flex items-center gap-2.5 border-t border-[var(--pg-ly-line-soft)] py-2 text-[13px] first:border-t-0'

/** What the chosen rule would send now (a preview: sends nothing). Asked for, so it arrives: its rows rise one after
 *  another (the list is put up anew each time it is asked for), and a preview that failed comes in too. Off once played. */
export function PreviewList(props: { items: PushPreviewItem[] | null; error?: unknown; now: number }): ReactElement {
  const arrived = useEntrance(props.items ?? props.error ?? null)
  if (props.error !== undefined) return <p className={cn(arrived && 'pg-swap-in', 'py-3 text-sm text-destructive')} role="alert">{errorText(props.error)}</p>
  if (props.items === null) return <p className="pg-ops-wait py-3 text-sm text-muted-foreground">{o('grafana.push.preview_loading')}</p>
  if (props.items.length === 0) return <p className={cn(arrived && 'pg-swap-in', 'py-3 text-sm text-muted-foreground')} data-testid="push-preview-none">{o('grafana.push.preview_none')}</p>
  return (
    <ul className="flex flex-col" data-testid="push-preview-list">
      {props.items.map((item, i) => (
        <li key={item.fingerprint} {...(arrived ? risen(i, PREVIEW_ROW) : { className: PREVIEW_ROW })} data-testid="push-preview-item" data-verdict={item.verdict}>
          <span aria-hidden="true" className={SEV_DOT[item.severity]}>●</span>
          <span className="min-w-0 flex-1 truncate"><b>{item.name}</b> <span className="text-muted-foreground">· {o('grafana.push.preview_age', { sev: sevWord(item.severity), age: ago(item.startsAt, props.now) })}</span></span>
          <StatusPill tone={VERDICT_TONE[item.verdict]}>{verdictWord(item.verdict)}</StatusPill>
        </li>
      ))}
    </ul>
  )
}

