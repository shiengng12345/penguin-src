// 告警推送's card: the built-in alert card, or one of the owner's card templates (卡片积木, an old card, or a starter)
// with each {{variable}} mapped to a field of the alert. Rust checks the mapping on save and falls back to the
// built-in card if the template is later deleted (src-tauri/src/ops/grafana/push/card.rs).
import { useEffect, useState, type ReactElement } from 'react'
import { invoke } from '@tauri-apps/api/core'

import { cn } from '../../features/workbench/cn'
import { INPUT } from '../../components/page'
import { o } from '../ops.strings'
import { ALERT_FIELDS, type AlertField, type PushCard } from './grafanaPushApi'

const FIELD = cn(INPUT, 'rounded-control bg-card')

interface Listed { id: string; name: string; kind: 'text' | 'card' | 'blocks'; variables: string[]; starter: boolean }

/** A variable named like a field (or a usual alias) starts mapped to it. */
const ALIASES: Record<string, AlertField> = { alert: 'name', level: 'severity', sev: 'severity', state: 'status', time: 'started', start: 'started', duration: 'lasted', url: 'link' }
export function guess(variable: string): AlertField | undefined {
  const name = variable.toLowerCase()
  return (ALERT_FIELDS as readonly string[]).includes(name) ? (name as AlertField) : ALIASES[name]
}

export function GrafanaPushCard(props: { value: PushCard | null; onChange(value: PushCard | null): void }): ReactElement {
  const [templates, setTemplates] = useState<Listed[] | null>(null)
  useEffect(() => {
    invoke<Listed[]>('bot_list_templates', { args: {} }).then((all) => setTemplates((Array.isArray(all) ? all : []).filter((one) => one.kind !== 'text')), () => setTemplates([]))
  }, [])
  const chosen = templates?.find((one) => one.id === props.value?.templateId) ?? null
  const pick = (id: string): void => {
    if (id === '') { props.onChange(null); return }
    const template = templates?.find((one) => one.id === id)
    const vars: Record<string, string> = {}
    for (const name of template?.variables ?? []) { const field = guess(name); if (field) vars[name] = field }
    props.onChange({ templateId: id, vars })
  }
  const map = (name: string, field: string): void => {
    if (!props.value) return
    const vars = { ...props.value.vars }
    if (field === '') delete vars[name]
    else vars[name] = field
    props.onChange({ ...props.value, vars })
  }
  return (
    <div className="flex flex-col gap-2" data-testid="push-card-pick">
      <select className={FIELD} aria-label={o('grafana.push.card.template')} value={props.value?.templateId ?? ''} onChange={(event) => pick(event.target.value)} data-testid="push-card-template">
        <option value="">{o('grafana.push.card.built_in')}</option>
        {(templates ?? []).map((one) => <option key={one.id} value={one.id}>{one.starter ? o('grafana.push.card.starter', { name: one.name }) : one.name}</option>)}
        {props.value && !chosen && templates !== null && <option value={props.value.templateId}>{o('grafana.push.card.gone')}</option>}
      </select>
      {props.value && chosen && chosen.variables.length > 0 && (
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5" data-testid="push-card-vars">
          <span className="text-xs text-muted-foreground">{o('grafana.push.card.variable')}</span>
          <span className="text-xs text-muted-foreground">{o('grafana.push.card.field')}</span>
          {chosen.variables.map((name) => (
            <div key={name} className="contents">
              <code className="truncate text-xs">{`{{${name}}}`}</code>
              <select className={FIELD} aria-label={o('grafana.push.card.field_for', { name })} value={props.value?.vars[name] ?? ''} onChange={(event) => map(name, event.target.value)} data-testid={`push-card-var-${name}`}>
                <option value="" disabled>{o('grafana.push.card.pick')}</option>
                {ALERT_FIELDS.map((field) => <option key={field} value={field}>{o(`grafana.push.card.f.${field}`) /* i18n-ignore: a catalog key */}</option>)}
              </select>
            </div>
          ))}
        </div>
      )}
      {props.value && <span className="text-xs text-muted-foreground">{o('grafana.push.card.fallback')}</span>}
    </div>
  )
}
