// How each step of a finished build went (服务清单更新 / Argo 刷新 / 构建收尾, and any other stage that failed) and the
// services it covered, as Rust read them from the console (jenkins_builds deploy_of: the same answer the AI gets).
import type { ReactElement } from 'react'
import { Check, X } from 'lucide-react'
import { cn } from '../features/workbench/cn'
import type { JenkinsDeploy } from './opsApi'
import { duration } from './parts'
import { o } from './ops.strings'

export function JenkinsSteps(props: { deploy: JenkinsDeploy }): ReactElement | null {
  const { steps, services, children = [], timing } = props.deploy
  if (steps.length === 0 && services.length === 0 && children.length === 0 && !timing) return null
  // Each time on its own: what Jenkins does not say is 未知 (a stage that did not run says so).
  const known = (ms: number | null): string => (ms === null ? o('jenkins.time_unknown') : duration(ms))
  const stageTimes = timing?.stages.map((s) => `${s.name} ${s.duration_ms === null && s.status === 'NOT_EXECUTED' ? o('jenkins.time_skipped') : known(s.duration_ms)}`).join(o('jenkins.services_sep'))
  // Another stage that failed goes by its own name, as the console names it.
  const label = { manifests: o('jenkins.step.manifests'), argo_refresh: o('jenkins.step.argo_refresh'), finish: o('jenkins.step.finish'), other: o('jenkins.step.other') }
  return (
    <div className="border-b border-white/[0.08] px-3.5 py-2 text-xs" data-testid="jenkins-steps">
      {steps.map((step) => (
        <div key={step.name} className="flex items-start gap-2 py-0.5" data-testid="jenkins-step" data-ok={step.ok}>
          {step.ok ? <Check className="mt-px h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" /> : <X className="mt-px h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden="true" />}
          <span className="shrink-0 font-semibold text-white">{step.kind === 'stage' ? step.name : label[step.kind]}</span>
          <span className={cn('shrink-0', step.ok ? 'text-success' : 'text-destructive')}>{step.ok ? o('jenkins.step_ok') : o('jenkins.step_failed')}</span>
          {step.reason && <span className="min-w-0 break-all font-mono text-[#c0c4cc]">{step.reason}</span>}
        </div>
      ))}
      {services.length > 0 && <p className="pt-1 text-[#9aa0aa]" data-testid="jenkins-services">{o('jenkins.services', { n: services.length, list: services.join(o('jenkins.services_sep')) })}</p>}
      {children.map((child, i) => (
        <p key={`${child.job}#${child.number ?? i}`} className="pt-1 text-[#9aa0aa]" data-testid="jenkins-child">
          {child.number !== null && child.result !== null ? o('jenkins.child_done', { job: child.job, n: child.number, result: child.result })
            : child.number !== null ? o('jenkins.child_started', { job: child.job, n: child.number }) : o('jenkins.child_requested', { job: child.job })}
        </p>
      ))}
      {timing && <p className="pt-1 tabular-nums text-[#9aa0aa]" data-testid="jenkins-timing">
        {o('jenkins.timing', { total: known(timing.total_ms), queue: known(timing.queue_ms), stages: stageTimes || o('jenkins.time_unknown') })}
      </p>}
    </div>
  )
}
