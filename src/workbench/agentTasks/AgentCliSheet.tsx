// Settings › AI 接入: the agent CLIs that can run Agent 任务 on this Mac — installed (where), version, signed in (their
// own status commands; no login file is read), whether they can run tasks, and which one runs by default. Being wired
// to Penguin's MCP is the cards above it (mcp_status), not repeated here.
import { type ReactElement } from 'react'
import { Bot, Check, Copy, RefreshCw, X } from 'lucide-react'

import { ROW_BUTTON, Sheet, SheetHead, StatusPill, TONE_TEXT } from '../components/page'
import { cn } from '../features/workbench/cn'
import { setDefaultAgent, type AgentStatus } from './api'
import { useCli } from './hooks'
import { AGENT_NAME, AgentMark, LINE, MONO } from './parts'
import { a, useAgentTasksLanguage } from './strings'
import { agentTasksShown } from './shown'

function Yes(props: { v: boolean | null | undefined; yes: string; no: string }): ReactElement {
  if (props.v === null || props.v === undefined) return <span className="text-muted-foreground">—</span>
  return props.v ? <span className={cn('inline-flex items-center gap-1', TONE_TEXT.ok)}><Check className="h-3.5 w-3.5" aria-hidden="true" />{props.yes}</span>
    : <span className={cn('inline-flex items-center gap-1', TONE_TEXT.bad)}><X className="h-3.5 w-3.5" aria-hidden="true" />{props.no}</span>
}

function Card(props: { s: AgentStatus; isDefault: boolean; onDefault(): void }): ReactElement {
  const { s } = props
  const installed = Boolean(s.path)
  return (
    <div className="flex min-h-[236px] flex-col rounded-control border border-[var(--pg-ly-line-soft)] bg-[var(--pg-ly-well)]" data-testid={`ai-agent-${s.agent}`}>
      <div className="flex items-center gap-2.5 px-3.5 py-3">
        <AgentMark agent={s.agent} size={34} dim={!installed} />
        <span className="min-w-0 flex-1"><b className="block text-sm">{AGENT_NAME[s.agent]}</b><span className="text-xs text-muted-foreground">{s.version ? a('cli.version', { v: s.version }) : a('cli.not_installed')}</span></span>
        <StatusPill tone={s.canRun ? 'ok' : installed && s.signedIn === false ? 'bad' : 'neutral'} dot>{a(s.canRun ? 'cli.can_run' : installed && s.signedIn === false ? 'cli.needs_you' : 'cli.cannot_run')}</StatusPill>
      </div>
      <div className={cn('flex flex-col border-t px-3.5 py-1 text-[13px] [&>div]:flex [&>div]:min-h-[30px] [&>div]:items-center [&>div]:gap-2 [&>div>span:first-child]:w-[84px] [&>div>span:first-child]:shrink-0 [&>div>span:first-child]:text-muted-foreground', LINE)}>
        <div><span>{a('cli.installed')}</span>{installed ? <span className={cn(MONO, 'min-w-0 truncate')} title={s.path ?? ''}>{s.path}</span> : <Yes v={false} yes="" no={a('cli.not_installed')} />}</div>
        <div><span>{a('cli.signed_in')}</span>{installed ? <Yes v={s.signedIn} yes={a('cli.signed_in_yes')} no={a('cli.signed_in_no')} /> : <span className="text-muted-foreground">—</span>}</div>
        <div><span>{a('cli.tasks')}</span>{installed ? <Yes v={s.canRun} yes={a('cli.can_run')} no={a(s.agent === 'gemini' ? 'cli.gemini_later' : 'cli.cannot_run')} /> : <span className="text-muted-foreground">—</span>}</div>
      </div>
      {s.signInCommand && (
        <div className="mx-3.5 mb-2 flex items-center gap-2 rounded-control bg-[var(--pg-ly-code)] px-3 py-1.5 font-mono text-[12.5px] text-[var(--pg-ly-code-ink)]">
          <span className="flex-1">{s.signInCommand}</span>
          <button type="button" aria-label={a('cli.copy_command')} onClick={() => void navigator.clipboard?.writeText(s.signInCommand ?? '')}><Copy className="h-3.5 w-3.5 opacity-70" aria-hidden="true" /></button>
        </div>
      )}
      <div className={cn('mt-auto flex flex-wrap items-center gap-2 border-t px-3.5 py-2', LINE)}>
        {s.canRun && (props.isDefault ? <StatusPill tone="accent">{a('cli.is_default')}</StatusPill> : <button type="button" className={ROW_BUTTON} onClick={props.onDefault}>{a('cli.make_default')}</button>)}
      </div>
    </div>
  )
}

export function AgentCliSheet(): ReactElement | null {
  return agentTasksShown() ? <ShownAgentCliSheet /> : null
}

function ShownAgentCliSheet(): ReactElement {
  useAgentTasksLanguage()
  const { cli, checking, recheck } = useCli()
  const runnable = cli?.agents.filter((s) => s.canRun).length ?? 0
  const fallback = cli?.agents.find((s) => s.canRun)?.agent
  return (
    <Sheet label={a('cli.title')} testId="ai-agents">
      <SheetHead icon={<Bot />} tone="neutral" title={a('cli.title')} sub={cli ? a('cli.summary', { n: runnable }) : a('cli.checking')}>
        <button type="button" className={cn(ROW_BUTTON, 'gap-1')} disabled={checking} onClick={recheck}><RefreshCw className={cn('h-3 w-3', checking && 'animate-spin motion-reduce:animate-none')} aria-hidden="true" />{a('cli.recheck')}</button>
      </SheetHead>
      <div className="grid grid-cols-3 gap-2.5 px-4 pb-3 max-md:grid-cols-1">
        {(cli?.agents ?? []).map((s) => <Card key={s.agent} s={s} isDefault={(cli?.defaultAgent ?? fallback) === s.agent} onDefault={() => void setDefaultAgent(s.agent).then(recheck)} />)}
      </div>
      <p className="px-4 pb-4 text-xs text-muted-foreground">{a('cli.rules')}</p>
    </Sheet>
  )
}
