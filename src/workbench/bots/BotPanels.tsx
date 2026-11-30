// Two of a bot page's tabs. Grafana 告警: the 告警推送 rules that send through this bot (read here; a rule is edited in
// Ops › Grafana › 告警推送, where it lives). 模板: the owner's message templates (shared by every bot): use one in the
// composer, or delete it.
import { useState, type ReactElement } from 'react'
import { Bell, LayoutTemplate } from 'lucide-react'

import { ConfirmDialog, DANGER_BUTTON, EmptyScene, notify, TEXT_BUTTON } from '../components/page'
import { errorText } from '../vault/opsApi'
import type { PushRuleView } from '../vault/grafana/grafanaPushApi'
import { botTemplateDelete, type CardButton, type CardColor, type Template } from './botsApi'
import { b } from './bots.strings'
import { LarkPreview } from './BotSend'
import type { AnyMessage, BlocksBody } from './card/cardApi'

export function BotGrafana(props: { rules: readonly PushRuleView[]; app: boolean }): ReactElement {
  return (
    <div className="pg-bot-panel pg-bot-swap" role="tabpanel" data-testid="bot-grafana">
      <p className="pg-bot-lead">{b('grafana.where')}</p>
      {props.rules.length === 0 ? (
        <EmptyScene title={b('grafana.none_title')} lead={b('grafana.none')} />
      ) : (
        <ul className="pg-bot-rules">
          {props.rules.map((rule) => (
            <li key={rule.id} data-testid="bot-grafana-rule" data-off={rule.rule.enabled ? undefined : ''}>
              <Bell aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <b>{rule.rule.name}</b>
                <span className="sub">{b('grafana.to', { where: props.app ? rule.rule.chatName ?? rule.rule.chatId ?? '' : b('home.own_group') })}</span>
              </span>
              <span className="pg-bot-pill" data-tone={rule.rule.enabled ? 'ok' : 'none'}>{!rule.rule.enabled ? b('grafana.off') : rule.sentToday > 0 ? b('grafana.today', { n: rule.sentToday }) : b('grafana.on')}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** A template as the message it makes (its {{variables}} as written and unfilled: examples are test values only). */
export function templateMessage(template: Template): AnyMessage {
  if (template.kind === 'blocks') { const body = template.body as unknown as BlocksBody; return { kind: 'blocks', doc: body.doc, values: {} } }
  const data = template.body as { text?: string; title?: string; color?: CardColor; body?: string; buttons?: CardButton[] }
  return template.kind === 'text' ? { kind: 'text', text: data.text ?? '' } : { kind: 'card', title: data.title ?? '', color: data.color ?? 'blue', body: data.body ?? '', buttons: data.buttons ?? [] }
}

export function BotTemplates(props: { botName: string; templates: readonly Template[]; onUse(template: Template): void; onChanged(): void }): ReactElement {
  const [removing, setRemoving] = useState<Template | null>(null)
  const remove = async (template: Template): Promise<void> => {
    try { await botTemplateDelete(template.id); notify('success', b('tpl.deleted')) } catch (error) { notify('error', errorText(error)) }
    setRemoving(null)
    props.onChanged()
  }
  return (
    <div className="pg-bot-panel pg-bot-swap" role="tabpanel" data-testid="bot-templates-tab">
      {props.templates.length === 0 ? (
        <EmptyScene title={b('tpl.none_title')} lead={b('tpl.none')} />
      ) : (
        <ul className="pg-bot-tpls">
          {props.templates.map((template) => (
            <li key={template.id} data-testid="bot-template">
              <div className="flex items-center gap-2">
                <LayoutTemplate aria-hidden="true" />
                <b className="min-w-0 flex-1 truncate">{template.name}</b>
                <button type="button" className="pg-bot-tbtn" onClick={() => props.onUse(template)} aria-label={b('tpl.apply', { name: template.name })}>{b('tpl.use')}</button>
                <button type="button" className="pg-bot-tbtn" data-tone="bad" onClick={() => setRemoving(template)} aria-label={b('tpl.delete', { name: template.name })}>{b('tpl.delete_short')}</button>
              </div>
              <LarkPreview message={templateMessage(template)} botName={props.botName} />
            </li>
          ))}
        </ul>
      )}
      {removing && (
        <ConfirmDialog title={b('tpl.delete_title', { name: removing.name })} onClose={() => setRemoving(null)} footer={<>
          <button type="button" className={TEXT_BUTTON} onClick={() => setRemoving(null)}>{b('drawer.cancel')}</button>
          <button type="button" className={DANGER_BUTTON} onClick={() => void remove(removing)} data-testid="bot-template-delete-go">{b('tpl.delete_go')}</button>
        </>}>
          <p>{b('tpl.delete_lead')}</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
